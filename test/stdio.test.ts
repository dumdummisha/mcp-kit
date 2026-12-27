import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { sleep } from '../src/format.js'
import { GROUP_POLL_MS, KILL_GRACE_MS } from '../src/process-group.js'
import { environmentValue } from '../src/program.js'
import { isProcessRunning, killRecorded, recordedPid } from '../src/testing/process-fixture.js'
import { type IStdioServerOptions, stagePackage, startStdioServer } from '../src/testing/stdio.js'

const KIT_ROOT = fileURLToPath(new URL('..', import.meta.url))
const isWindows = process.platform === 'win32'

// A start that fails at once: its name, the entry and folder it is given, and the error code it fails with.
type StartFailure = [string, (folder: string) => Promise<{ executable: string; cwd: string }>, string]

// The helper's private HOME is made with mkdtemp; recording what it returns lets a test check that the folder is gone.
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()

  return { ...fs, mkdtemp: vi.fn(fs.mkdtemp) }
})

const { mkdtemp: recordedMkdtemp } = await import('node:fs/promises')

// Collects the helper's teardowns so a test runs them itself, in the order they were registered.
const registrar = (): { cleanups: (() => Promise<void>)[]; runCleanups: () => Promise<void> } => {
  const cleanups: (() => Promise<void>)[] = []

  return {
    cleanups,
    runCleanups: async () => {
      for (const cleanup of cleanups) {
        await cleanup()
      }
    },
  }
}

// A server, run from a folder under the kit's node_modules so its imports resolve the kit's SDK, that starts a helper in
// its own process group, records the helper's pid whole in pidFile, serves, and exits at stdin EOF without ending the
// helper.
const leavingHelperServer = (pidFile: string): string =>
  [
    "import { spawn } from 'node:child_process'",
    "import { renameSync, writeFileSync } from 'node:fs'",
    "import { McpServer } from '@modelcontextprotocol/server'",
    "import { serveStdio } from '@modelcontextprotocol/server/stdio'",
    "const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
    `writeFileSync(${JSON.stringify(`${pidFile}.part`)}, String(helper.pid))`,
    `renameSync(${JSON.stringify(`${pidFile}.part`)}, ${JSON.stringify(pidFile)})`,
    "serveStdio(() => new McpServer({ name: 'misha-fixture', version: '0.0.0' }), { legacy: 'reject' })",
    "process.stdin.on('end', () => process.exit(0))",
  ].join('\n')

// A server, run like the one above, that records the environment it was given in envFile before it serves.
const recordingServer = (envFile: string): string =>
  [
    "import { writeFileSync } from 'node:fs'",
    "import { McpServer } from '@modelcontextprotocol/server'",
    "import { serveStdio } from '@modelcontextprotocol/server/stdio'",
    `writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env))`,
    "serveStdio(() => new McpServer({ name: 'misha-fixture', version: '0.0.0' }), { legacy: 'reject' })",
    "process.stdin.on('end', () => process.exit(0))",
  ].join('\n')

// A bin, run like the servers above, that records the executable running it and the ELECTRON_RUN_AS_NODE it got in
// recordFile before it serves.
const runtimeRecordingServer = (recordFile: string): string =>
  [
    '#!/usr/bin/env node',
    "import { writeFileSync } from 'node:fs'",
    "import { McpServer } from '@modelcontextprotocol/server'",
    "import { serveStdio } from '@modelcontextprotocol/server/stdio'",
    `writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({`,
    '  execPath: process.execPath,',
    '  runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,',
    '}))',
    "serveStdio(() => new McpServer({ name: 'misha-fixture', version: '0.0.0' }), { legacy: 'reject' })",
    "process.stdin.on('end', () => process.exit(0))",
  ].join('\n')

// Loaded into the server's runtime first (NODE_OPTIONS --import), it makes that executable act as Electron's does:
// without ELECTRON_RUN_AS_NODE it starts as an app and runs no script, which on Windows was observed to write an empty
// line to stdout.
const ELECTRON_STAND_IN = [
  "import { writeSync } from 'node:fs'",
  'if (!process.env.ELECTRON_RUN_AS_NODE) {',
  "  writeSync(1, '\\n')",
  '  process.exit(0)',
  '}',
].join('\n')

// A node that is not the test's runtime, first on the server's PATH: it says so on stdout, which no protocol message
// starts with, and stays until its stdin closes, so a start that reaches it fails on that line rather than on its exit.
const OTHER_NODE = "#!/bin/sh\necho 'the node on PATH ran the server'\nexec cat >/dev/null\n"

// What follows the first line of a bin that must start as on plain Node: a shell script that says so on stdout and stays
// until its stdin closes, as the node above does. Run as JavaScript it is a syntax error.
const SHELL_BODY = "echo 'the shell ran the server'\nexec cat >/dev/null\n"

// The folder of a server for which this process stands in for Electron run as Node, under the kit's node_modules so the
// server resolves the kit's SDK: the preload makes this executable act as Electron's for the server, and the node first
// on the server's PATH is another runtime (Windows runs no shebang, so there it is never reached). The folder holds the
// bin cli.mjs, a Node script that records its runtime in `recorded`; `env` carries the preload and that PATH.
const electronStandIn = async (): Promise<{ folder: string; recorded: string; env: Record<string, string> }> => {
  await mkdir(join(KIT_ROOT, 'node_modules', '.cache'), { recursive: true })
  const folder = await mkdtemp(join(KIT_ROOT, 'node_modules', '.cache', 'mcp-kit-stdio-'))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))
  const recorded = join(folder, 'runtime.json')
  const standIn = join(folder, 'electron-stand-in.mjs')
  const otherBin = join(folder, 'other-bin')
  await writeFile(join(folder, 'cli.mjs'), runtimeRecordingServer(recorded), { mode: 0o755 })
  await writeFile(standIn, ELECTRON_STAND_IN)
  await mkdir(otherBin)
  await writeFile(join(otherBin, 'node'), OTHER_NODE, { mode: 0o755 })

  const env = {
    NODE_OPTIONS: `--import ${pathToFileURL(standIn).href}`,
    PATH: `${otherBin}${delimiter}${environmentValue(process.env, 'PATH') ?? ''}`,
  }

  return { folder, recorded, env }
}

// Makes this process report an Electron version, as Electron run as Node does, until the test finishes.
const reportElectron = (): void => {
  Object.defineProperty(process.versions, 'electron', { value: '0.0.0-stand-in', configurable: true })

  onTestFinished(() => {
    Reflect.deleteProperty(process.versions, 'electron')
  })
}

// What the recording server wrote: the runtime it ran on, as Node.
const runtimeRecord = async (recorded: string): Promise<unknown> => JSON.parse(await readFile(recorded, 'utf8'))

// True once the process is gone, checked every GROUP_POLL_MS; false when it still runs at the bound.
const endsWithin = async (pid: number, boundMs: number): Promise<boolean> => {
  const deadline = performance.now() + boundMs

  while (isProcessRunning(pid)) {
    if (performance.now() >= deadline) {
      return false
    }

    await sleep(GROUP_POLL_MS)
  }

  return true
}

const homesMade = async (): Promise<string[]> =>
  Promise.all(vi.mocked(recordedMkdtemp).mock.results.map((result) => result.value as Promise<string>))

// A package folder for stagePackage; `files` maps relative paths to their content.
const packageWith = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-kit-stage-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))

  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), content)
  }

  return root
}

describe('[testing] startStdioServer', () => {
  it.for<StartFailure>([
    [
      'a working directory that does not exist',
      async (folder) => ({ executable: process.execPath, cwd: join(folder, 'missing') }),
      'ENOENT',
    ],
    // Windows has no execute permission: an entry that is not an executable runs through Node there.
    ...(isWindows
      ? []
      : [
          [
            'an entry without execute permission',
            async (folder: string) => {
              await writeFile(join(folder, 'cli.js'), '#!/usr/bin/env node\n', { mode: 0o644 })

              return { executable: join(folder, 'cli.js'), cwd: folder }
            },
            'EACCES',
          ] satisfies StartFailure,
        ]),
  ])('should reject at once on %s and remove its HOME in the teardown', async ([, arrange, code]) => {
    // Arrange
    const folder = await mkdtemp(join(tmpdir(), 'mcp-kit-stdio-'))
    onTestFinished(() => rm(folder, { recursive: true, force: true }))
    const options = await arrange(folder)
    vi.mocked(recordedMkdtemp).mockClear()
    const { cleanups, runCleanups } = registrar()

    // Act
    const starting = startStdioServer(options, (cleanup) => cleanups.push(cleanup))

    // Assert
    await expect(starting).rejects.toThrow(code)

    const [home] = await homesMade()
    await runCleanups()

    expect(home).toMatch(/mcp-kit-home-/u)
    await expect(stat(home ?? '')).rejects.toThrow('ENOENT')
  })

  it('should end the process group when the server exits, and signal nothing at the teardown once it is gone', async () => {
    // Arrange - a server that starts a helper in its group and exits at stdin EOF, leaving the helper behind
    await mkdir(join(KIT_ROOT, 'node_modules', '.cache'), { recursive: true })
    const folder = await mkdtemp(join(KIT_ROOT, 'node_modules', '.cache', 'mcp-kit-stdio-'))
    onTestFinished(() => rm(folder, { recursive: true, force: true }))
    const pidFile = join(folder, 'helper-pid')
    onTestFinished(() => killRecorded(pidFile))
    await writeFile(join(folder, 'cli.mjs'), leavingHelperServer(pidFile))
    const { cleanups, runCleanups } = registrar()
    onTestFinished(runCleanups)

    const server = await startStdioServer({ executable: process.execPath, args: ['cli.mjs'], cwd: folder }, (cleanup) =>
      cleanups.push(cleanup)
    )

    const helper = await recordedPid(pidFile, server.exited)

    // Act
    server.child.stdin.end()
    await server.exited

    // Assert - the helper ends without the teardown; the teardown then sends the group no signal
    expect(await endsWithin(helper, KILL_GRACE_MS * 2)).toBe(true)

    const kill = vi.spyOn(process, 'kill')
    onTestFinished(() => kill.mockRestore())
    await runCleanups()

    expect(kill.mock.calls.filter(([pid, signal]) => pid === -Number(server.child.pid) && signal !== 0)).toStrictEqual(
      []
    )
  })

  it('should give the server its private folders and drop the sync variables whatever their spelling', async () => {
    // Arrange - a server that records the environment it got; the caller's variables come in two spellings on Windows,
    // the exact one first, so a merge by exact names would let the later spelling win there
    await mkdir(join(KIT_ROOT, 'node_modules', '.cache'), { recursive: true })
    const folder = await mkdtemp(join(KIT_ROOT, 'node_modules', '.cache', 'mcp-kit-stdio-'))
    onTestFinished(() => rm(folder, { recursive: true, force: true }))
    const recorded = join(folder, 'env.json')
    await writeFile(join(folder, 'cli.mjs'), recordingServer(recorded))
    const outside = join(folder, 'outside')
    const spelling = (name: string): string => (isWindows ? `${name.slice(0, 1)}${name.slice(1).toLowerCase()}` : name)

    const env = {
      MCP_KIT_STATE_DIR: outside,
      [spelling('MCP_KIT_STATE_DIR')]: outside,
      CLAUDE_CONFIG_DIR: outside,
      [spelling('CLAUDE_CONFIG_DIR')]: outside,
    }

    const { cleanups, runCleanups } = registrar()
    onTestFinished(runCleanups)

    // Act
    const server = await startStdioServer(
      { executable: process.execPath, args: ['cli.mjs'], cwd: folder, env },
      (cleanup) => cleanups.push(cleanup)
    )

    const got = JSON.parse(await readFile(recorded, 'utf8')) as NodeJS.ProcessEnv

    // Assert
    expect({
      state: environmentValue(got, 'MCP_KIT_STATE_DIR'),
      claude: environmentValue(got, 'CLAUDE_CONFIG_DIR'),
      hasPathExt: environmentValue(got, 'PATHEXT') !== undefined,
      runAsNode: environmentValue(got, 'ELECTRON_RUN_AS_NODE'),
    }).toStrictEqual({
      state: join(server.home, '.mcp-kit'),
      claude: undefined,
      hasPathExt: isWindows,
      runAsNode: undefined,
    })
  })

  it('should run the server on the Electron that runs the helper, as Node, on every system', async () => {
    // Arrange
    const { folder, recorded, env } = await electronStandIn()
    reportElectron()

    // Act
    await startStdioServer({ executable: join(folder, 'cli.mjs'), cwd: folder, env }, onTestFinished)

    // Assert
    expect(await runtimeRecord(recorded)).toStrictEqual({ execPath: process.execPath, runAsNode: '1' })
  })

  // A native program and the runtime itself start as plain Node starts them; Windows starts a .exe as it is everywhere.
  it.skipIf(isWindows).for<[string, string, string[]]>([
    ['a native program by its path', '/bin/sh', ['-c', 'exec "$0" cli.mjs', process.execPath]],
    ['a native program by its bare name', 'sh', ['-c', 'exec "$0" cli.mjs', process.execPath]],
    ['the runtime through a relative link with the script as its argument', './runtime', ['cli.mjs']],
  ])('should start %s as plain Node starts it, when running on Electron', async ([, executable, args]) => {
    // Arrange - ./runtime is a link to this executable; the native program starts the recording server on it
    const { folder, recorded, env } = await electronStandIn()
    reportElectron()
    await symlink(process.execPath, join(folder, 'runtime'))

    // Act
    await startStdioServer({ executable, args, cwd: folder, env }, onTestFinished)

    // Assert
    expect(await runtimeRecord(recorded)).toStrictEqual({ execPath: process.execPath, runAsNode: '1' })
  })

  it.skipIf(isWindows)(
    'should run the server through Electron when its bin path goes up from a working folder reached through a link',
    async () => {
      // Arrange - from stage/current, a link to releases/v1/work, ../server.mjs is the Node script bin
      // releases/v1/server.mjs; the same path read as text, with current/.. cancelled, is the shell script
      // stage/server.mjs
      const { folder, recorded, env } = await electronStandIn()
      reportElectron()
      await mkdir(join(folder, 'releases', 'v1', 'work'), { recursive: true })
      await mkdir(join(folder, 'stage'))
      await symlink(join(folder, 'releases', 'v1', 'work'), join(folder, 'stage', 'current'))
      await writeFile(join(folder, 'releases', 'v1', 'server.mjs'), runtimeRecordingServer(recorded), { mode: 0o755 })
      await writeFile(join(folder, 'stage', 'server.mjs'), `#!/bin/sh\n${SHELL_BODY}`, { mode: 0o755 })

      // Act
      await startStdioServer(
        { executable: '../server.mjs', cwd: join(folder, 'stage', 'current'), env },
        onTestFinished
      )

      // Assert
      expect(await runtimeRecord(recorded)).toStrictEqual({ execPath: process.execPath, runAsNode: '1' })
    }
  )

  it.skipIf(isWindows)(
    'should refuse a FIFO at the bin path as plain Node does, without waiting for a writer, when running on Electron',
    async () => {
      // Arrange - nothing opens the FIFO for writing
      const { folder, env } = await electronStandIn()
      reportElectron()
      execFileSync('mkfifo', [join(folder, 'server')])

      // Act
      const starting = startStdioServer({ executable: join(folder, 'server'), cwd: folder, env }, onTestFinished)

      // Assert - the system starts only a regular file
      await expect(starting).rejects.toThrow('EACCES')
    }
  )

  // What each system does with these lines differs (macOS ends the interpreter at #, Linux does not; env splits words
  // itself), so the start on Electron is compared with the start of the same bin on plain Node.
  it.skipIf(isWindows).for(['#!/bin/sh#/node', '#!/usr/bin/env -S node --no-warnings', '#!/usr/bin/env -S node'])(
    'should start a bin whose first line is %s as plain Node starts it, when running on Electron',
    async (firstLine) => {
      // Arrange
      const { folder, env } = await electronStandIn()
      const options = { executable: join(folder, 'server'), cwd: folder, env }
      await writeFile(options.executable, `${firstLine}\n${SHELL_BODY}`, { mode: 0o755 })
      const start = (): Promise<string> => startStdioServer(options, onTestFinished).then(() => 'connected', String)
      const onPlainNode = await start()
      reportElectron()

      // Act
      const onElectron = await start()

      // Assert
      expect(onElectron).toStrictEqual(onPlainNode)
    }
  )

  // Windows compares environment names without regard to case, so there another spelling sets the same variable.
  it.for(isWindows ? ['ELECTRON_RUN_AS_NODE', 'Electron_Run_As_Node'] : ['ELECTRON_RUN_AS_NODE'])(
    'should run the server on Electron as Node when the caller sets %s to empty',
    async (name) => {
      // Arrange
      const { folder, recorded, env } = await electronStandIn()
      reportElectron()

      // Act
      await startStdioServer(
        { executable: join(folder, 'cli.mjs'), cwd: folder, env: { ...env, [name]: '' } },
        onTestFinished
      )

      // Assert
      expect(await runtimeRecord(recorded)).toStrictEqual({ execPath: process.execPath, runAsNode: '1' })
    }
  )

  it('should refuse a HOME from the caller before making any folder', async () => {
    vi.mocked(recordedMkdtemp).mockClear()
    const { cleanups } = registrar()

    const starting = startStdioServer({ executable: process.execPath, cwd: tmpdir(), env: { HOME: '/' } }, (cleanup) =>
      cleanups.push(cleanup)
    )

    await expect(starting).rejects.toThrow("HOME is the helper's private folder")
    expect(vi.mocked(recordedMkdtemp).mock.calls).toStrictEqual([])
    expect(cleanups).toStrictEqual([])
  })

  it.skipIf(!isWindows).for<[string, IStdioServerOptions, string]>([
    [
      'a USERPROFILE in another spelling',
      { executable: process.execPath, cwd: tmpdir(), env: { UserProfile: '/' } },
      "USERPROFILE is the helper's private folder",
    ],
    ['a .cmd shim as the executable', { executable: join(tmpdir(), 'server.cmd'), cwd: tmpdir() }, '.cmd shim'],
  ])('should refuse %s on Windows before making any folder', async ([, options, message]) => {
    // Arrange
    vi.mocked(recordedMkdtemp).mockClear()
    const { cleanups } = registrar()

    // Act
    const starting = startStdioServer(options, (cleanup) => cleanups.push(cleanup))

    // Assert
    await expect(starting).rejects.toThrow(message)
    expect(vi.mocked(recordedMkdtemp).mock.calls).toStrictEqual([])
  })
})

describe('[testing] stagePackage', () => {
  it('should stage the parts a package without files and without a server ships, its mcp.json included', async () => {
    // Arrange - hooks/, skills/ and a wrapped server's mcp.json, beside sources that do not ship
    const root = await packageWith({
      'package.json': '{}',
      'hooks/stop.sh': '#!/bin/sh\n',
      'skills/guide/SKILL.md': '# Guide\n',
      'mcp.json': '{"mcpServers":{}}\n',
      'src/notes.ts': '',
    })

    const { cleanups, runCleanups } = registrar()
    onTestFinished(runCleanups)

    // Act
    const staged = await stagePackage(root, (cleanup) => cleanups.push(cleanup))

    // Assert
    expect((await readdir(staged)).sort()).toStrictEqual(['hooks', 'mcp.json', 'package.json', 'skills'])
    expect(await readFile(join(staged, 'mcp.json'), 'utf8')).toBe('{"mcpServers":{}}\n')
  })

  it('should stage exactly the entries of package.json files, a run-time folder and a nested file included', async () => {
    // Arrange - profiles/ is read at run time; hooks/ and src/ are not listed, so they do not ship
    const root = await packageWith({
      'package.json': JSON.stringify({ files: ['dist', 'profiles/', 'rules/worker-rules.md'] }),
      'dist/cli.js': '',
      'profiles/review.md': '# Review\n',
      'rules/worker-rules.md': '# Rules\n',
      'rules/draft.md': '',
      'hooks/stop.js': '',
      'src/cli.ts': '',
    })

    const { cleanups, runCleanups } = registrar()
    onTestFinished(runCleanups)

    // Act
    const staged = await stagePackage(root, (cleanup) => cleanups.push(cleanup))

    // Assert
    expect((await readdir(staged)).sort()).toStrictEqual(['dist', 'package.json', 'profiles', 'rules'])
    expect(await readdir(join(staged, 'rules'))).toStrictEqual(['worker-rules.md'])
    expect(await readFile(join(staged, 'profiles', 'review.md'), 'utf8')).toBe('# Review\n')
  })

  it.for<[string, string, string]>([
    ['a glob', 'dist/**/*.js', 'package.json files lists dist/**/*.js; stagePackage copies plain paths'],
    ['a negation', '!dist/test', 'package.json files lists !dist/test; stagePackage copies plain paths'],
    ['a path out of the package', '../shared', 'package.json files lists ../shared; stagePackage copies plain paths'],
    [
      'a path the package does not have',
      'catalog',
      'package.json files lists catalog, which the package does not have',
    ],
  ])('should fail on a files entry that is %s, staging nothing', async ([, entry, message]) => {
    // Arrange
    const root = await packageWith({ 'package.json': JSON.stringify({ files: ['dist', entry] }), 'dist/cli.js': '' })
    const { cleanups, runCleanups } = registrar()
    onTestFinished(runCleanups)
    vi.mocked(recordedMkdtemp).mockClear()

    // Act + Assert
    await expect(stagePackage(root, (cleanup) => cleanups.push(cleanup))).rejects.toThrow(message)
    expect(vi.mocked(recordedMkdtemp).mock.calls).toStrictEqual([])
    expect(cleanups).toStrictEqual([])
  })
})
