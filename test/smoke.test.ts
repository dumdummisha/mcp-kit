// Builds a fixture package with buildPackage, stages the parts it ships alone, and drives the staged server over real
// stdio. Run it with `pnpm test:smoke`.
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/server'
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { buildPackage, writeLaunchDescriptor } from '../src/build/index.js'
import { submitSecretPage } from '../src/testing/browsers.js'
import { isProcessRunning, killRecorded, recordedPid } from '../src/testing/process-fixture.js'
import { type IStdioServer, stagePackage, startStdioServer } from '../src/testing/stdio.js'

const KIT_ROOT = fileURLToPath(new URL('..', import.meta.url))
const FIXTURE = fileURLToPath(new URL('fixtures/package', import.meta.url))

// Antigravity, the strictest measured client, sends SIGKILL about 300 ms after closing stdin (develop-mcp-servers,
// clients.md), so every shutdown path finishes within that.
const SHUTDOWN_BUDGET_MS = 300
// Windows runs no shebang and delivers no signal to another process: Node's kill terminates it there.
const isWindows = process.platform === 'win32'

// A way a client ends the server: its name, the action, and whether the exit is timed against the budget.
type ShutdownTrigger = [string, (server: IStdioServer) => void, boolean]

// The fixture is built inside the kit's node_modules/.cache, so its imports resolve the kit's own dependencies.
let root: string
let staged: string

// The returned teardown removes the staged copy, then the fixture.
beforeAll(async () => {
  const cleanups: (() => Promise<void>)[] = []
  await mkdir(join(KIT_ROOT, 'node_modules', '.cache'), { recursive: true })
  root = await mkdtemp(join(KIT_ROOT, 'node_modules', '.cache', 'mcp-kit-smoke-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  await cp(FIXTURE, root, { recursive: true })
  const cli = await readFile(join(root, 'src', 'cli.ts'), 'utf8')

  await writeFile(
    join(root, 'src', 'cli.ts'),
    cli.replace("'KIT_SOURCE'", JSON.stringify(join(KIT_ROOT, 'src', 'index.js')))
  )

  await buildPackage(root)
  await writeLaunchDescriptor(root)

  staged = await stagePackage(root, (cleanup) => cleanups.unshift(cleanup))
  // An explicit CommonJS package scope above the staged copy: dist/ must still load as ES modules.
  const shipped = JSON.parse(await readFile(join(staged, 'package.json'), 'utf8')) as Record<string, unknown>
  await writeFile(join(staged, 'package.json'), JSON.stringify({ ...shipped, type: 'commonjs' }))

  return async () => {
    for (const cleanup of cleanups) {
      await cleanup()
    }
  }
})

const entry = (): string => join(staged, 'dist', 'cli.js')

// The staged bin runs as an executable from the staged folder, as a client runs an installed package.
const start = (env: Record<string, string> = {}, args: string[] = []): Promise<IStdioServer> =>
  startStdioServer({ executable: entry(), args, cwd: staged, env }, onTestFinished)

const firstText = (result: Awaited<ReturnType<IStdioServer['client']['callTool']>>): string => {
  const [block] = result.content

  return block?.type === 'text' ? block.text : ''
}

// Runs the staged CLI with arguments and stdin, as a person runs a subcommand in a terminal.
const runCommand = async (
  args: string[],
  home: string,
  input: string,
  env: Record<string, string> = {}
): Promise<{ code: number | null; stderr: string }> => {
  // On Windows the CLI runs through Node, as launch.json registers it.
  const [command, commandArgs] = isWindows ? [process.execPath, [entry(), ...args]] : [entry(), args]

  const child = spawn(command, commandArgs, {
    cwd: staged,
    // The kit's state folder sits in the test's home (USERPROFILE on Windows), so no run reaches the account's own
    // ~/.mcp-kit.
    env: {
      ...env,
      HOME: home,
      USERPROFILE: home,
      MCP_KIT_STATE_DIR: join(home, '.mcp-kit'),
      PATH: process.env.PATH ?? '',
    },
    stdio: ['pipe', 'ignore', 'pipe'],
  })

  const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>

  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await exited
    }
  })

  let stderr = ''

  child.stderr.on('data', (data: Buffer) => {
    stderr += data.toString()
  })

  child.stdin.end(input)
  const [code] = await exited

  return { code, stderr }
}

// A stand-in for the platform's browser opener, first on PATH, that records in `opened` what the server passes it
// instead of opening a browser; returns the variables the server needs to find it. macOS's open and the desktop's
// xdg-open take the page's path: a #!/bin/sh program records it. Windows runs rundll32 with url.dll's handler and the
// page's file URL: a copy of this Node named rundll32.exe records both through a preload that NODE_OPTIONS names, since
// Node reads NODE_OPTIONS whatever its file is called; the preload acts only in the copy, not in the server's own Node.
// Node puts the handler, its first argument, in argv[1] as a script path resolved against the folder it runs in.
const recordingOpener = async (bin: string, opened: string): Promise<Record<string, string>> => {
  const path = `${bin}${delimiter}${process.env.PATH ?? ''}`

  if (!isWindows) {
    const opener = `#!/bin/sh\nprintf '%s' "$1" > ${JSON.stringify(opened)}\n`
    await writeFile(join(bin, process.platform === 'darwin' ? 'open' : 'xdg-open'), opener, { mode: 0o755 })

    return { PATH: path }
  }

  const preload = join(bin, 'record-open.cjs')
  const record = 'JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(1) })'

  const script = [
    "const { basename } = require('node:path')",
    "if (basename(process.execPath).toLowerCase() === 'rundll32.exe') {",
    `  require('node:fs').writeFileSync(${JSON.stringify(opened)}, ${record})`,
    '  process.exit(0)',
    '}',
  ]

  await copyFile(process.execPath, join(bin, 'rundll32.exe'))
  await writeFile(preload, script.join('\n'))

  // NODE_OPTIONS reads a double-quoted value with backslash escapes, which JSON's quoting matches.
  return { PATH: path, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` }
}

describe('built package over stdio, from a staged copy of dist/, skills/, commands/ and hooks/', () => {
  it('should build an executable entry with its shebang first', async () => {
    expect((await readFile(entry(), 'utf8')).split('\n', 1)[0]).toBe('#!/usr/bin/env node')
    // Windows keeps no execute bit, and Node reports a writable file there as 0o666.
    expect((await stat(entry())).mode & 0o777).toBe(isWindows ? 0o666 : 0o755)
  })

  it('should describe how to launch the server, with the tools it lists under its declared environment', async () => {
    const descriptor: unknown = JSON.parse(await readFile(join(staged, 'dist', 'launch.json'), 'utf8'))

    expect(descriptor).toStrictEqual({
      name: 'misha-fixture',
      command: 'node',
      args: ['dist/cli.js'],
      env: { FIXTURE_LAUNCH: 'declared' },
      tools: [
        'fixture_echo',
        'fixture_key_length',
        'fixture_launch_env',
        'fixture_login',
        'fixture_auth_status',
        'fixture_login_cancel',
        'fixture_logout',
      ],
    })
  })

  it('should run the hook the staged dist/hooks.json declares, built from the extra entry into hooks/', async () => {
    // Arrange
    const manifest: unknown = JSON.parse(await readFile(join(staged, 'dist', 'hooks.json'), 'utf8'))

    // Act
    const output = execFileSync(process.execPath, [join(staged, 'hooks', 'stop.js')], { encoding: 'utf8' })

    // Assert
    expect(manifest).toStrictEqual({
      claudeCode: [{ event: 'Stop', matcher: null, file: 'hooks/stop.js', args: [], timeoutSeconds: 20 }],
      opencodePlugin: null,
    })

    expect(output).toBe('stop hook ran')
  })

  it('should answer discovery on 2026-07-28, list its tools, call one and link its skill and command', async () => {
    // Act
    const { client, home } = await start()
    const { tools } = await client.listTools()
    const echoed = await client.callTool({ name: 'fixture_echo', arguments: { text: 'hello' } })

    // Assert
    const packageFolder = await realpath(staged)

    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')
    expect(tools.map((tool) => tool.name)).toStrictEqual([
      'fixture_echo',
      'fixture_key_length',
      'fixture_login',
      'fixture_auth_status',
      'fixture_login_cancel',
      'fixture_logout',
    ])
    expect(firstText(echoed)).toBe('{"text":"hello"}')

    // The links are made after serving starts, so the poll waits for them, within vitest's default waitFor timeout.
    await vi.waitFor(async () => {
      expect(await readlink(join(home, '.agents', 'skills', 'fixture-guide'))).toBe(
        join(packageFolder, 'skills', 'fixture-guide')
      )

      expect(await readlink(join(home, '.config', 'opencode', 'commands', 'fixture-run.md'))).toBe(
        join(packageFolder, 'commands', 'fixture-run.md')
      )
    })
  })

  it('should keep its links in the private HOME when it is started with variables naming other client folders', async () => {
    // Arrange - the would-be outside destinations are a folder of the test's own, never a real profile
    const outside = await mkdtemp(join(staged, 'outside-'))

    // Act
    const { client, home } = await start({
      CLAUDE_CONFIG_DIR: join(outside, 'claude'),
      OPENCODE_CONFIG_DIR: join(outside, 'opencode'),
      XDG_CONFIG_HOME: join(outside, 'xdg'),
    })

    await client.listTools()

    // Assert - within vitest's default waitFor timeout, as above
    await vi.waitFor(async () => {
      expect(await readlink(join(home, '.claude', 'skills', 'fixture-guide'))).toBe(
        join(await realpath(staged), 'skills', 'fixture-guide')
      )

      expect(await readlink(join(home, '.config', 'opencode', 'commands', 'fixture-run.md'))).toBe(
        join(await realpath(staged), 'commands', 'fixture-run.md')
      )
    })

    expect(await readdir(outside)).toStrictEqual([])
  })

  it('should serve with the serve command and leave its HOME without client folders or kit state', async () => {
    // Arrange
    const server = await start({}, ['serve'])

    // Act - a full session, then the exit, after which the process can write nothing more
    const { tools } = await server.client.listTools()
    const echoed = await server.client.callTool({ name: 'fixture_echo', arguments: { text: 'hello' } })
    server.child.stdin.end()
    const exit = await server.exited

    // Assert - the fixture's close writes $HOME/closed; a sync would have added .claude, .agents, .config and .mcp-kit
    expect(tools.map((tool) => tool.name)).toContain('fixture_echo')
    expect(firstText(echoed)).toBe('{"text":"hello"}')
    expect(exit).toStrictEqual([0, null])
    expect(await readdir(server.home)).toStrictEqual(['closed'])
  })

  it.for<[string, boolean, number]>([
    ['0 once every link is made', false, 0],
    ['1 when a name is taken', true, 1],
  ])('should link its files once with the sync command and exit %s', async ([, isTaken, status]) => {
    // Arrange
    const home = await mkdtemp(join(staged, 'home-'))

    if (isTaken) {
      await mkdir(join(home, '.claude', 'skills', 'fixture-guide'), { recursive: true })
    }

    // Act
    const result = await runCommand(['sync'], home, '')

    // Assert
    expect(result.code).toBe(status)
    expect(await readdir(join(home, '.agents', 'skills'))).toStrictEqual(isTaken ? [] : ['fixture-guide'])
  })

  it.for<ShutdownTrigger>([
    ...(isWindows
      ? []
      : [
          ['SIGINT', ({ child }) => child.kill('SIGINT'), true] satisfies ShutdownTrigger,
          ['SIGTERM', ({ child }) => child.kill('SIGTERM'), true] satisfies ShutdownTrigger,
          ['SIGHUP', ({ child }) => child.kill('SIGHUP'), true] satisfies ShutdownTrigger,
        ]),
    ['stdin EOF', ({ child }) => child.stdin.end(), true],
    [
      'a stdin line longer than the read buffer',
      ({ child }) => child.stdin.write(Buffer.alloc(STDIO_DEFAULT_MAX_BUFFER_SIZE + 1, ' ')),
      false,
    ],
  ])('should exit 0 on %s, releasing its resources once', async ([, trigger, isTimed]) => {
    // Arrange
    const server = await start()
    await server.client.listTools()

    // Act
    const started = performance.now()
    trigger(server)
    const exit = await server.exited
    const elapsed = performance.now() - started

    // Assert - the fixture's close appends one mark to $HOME/closed per call
    expect(exit).toStrictEqual([0, null])
    expect(await readFile(join(server.home, 'closed'), 'utf8')).toBe('closed\n')

    // An oversized line is detected only once enough of it has arrived, a moment the test cannot observe.
    if (isTimed) {
      expect(elapsed).toBeLessThan(SHUTDOWN_BUDGET_MS)
    }
  })

  it('should end a process group its close stops within the shutdown budget, with no kill grace', async () => {
    // Arrange - the group's member ignores SIGTERM, so only SIGKILL ends it
    const server = await start({ FIXTURE_GROUP: 'deaf' })
    const pidFile = join(server.home, 'deaf-pid')
    onTestFinished(async () => killRecorded(pidFile))
    await server.client.listTools()
    const pid = await recordedPid(pidFile, server.exited)

    // Act - on Windows the server is stopped by closing its stdin, since a signal cannot reach it there
    const started = performance.now()

    if (isWindows) {
      server.child.stdin.end()
    } else {
      server.child.kill('SIGTERM')
    }

    const exit = await server.exited
    const elapsed = performance.now() - started

    // Assert
    expect({ exit, isMemberRunning: isProcessRunning(pid) }).toStrictEqual({ exit: [0, null], isMemberRunning: false })
    expect(elapsed).toBeLessThan(SHUTDOWN_BUDGET_MS)
  })

  it('should still exit, with status 1 and one line on stderr, when releasing its resources fails', async () => {
    const home = await mkdtemp(join(staged, 'home-'))

    const result = await runCommand([], home, '', { FIXTURE_CLOSE: 'reject' })

    expect(result).toStrictEqual({
      code: 1,
      stderr: 'Shutdown failed: the fixture could not release its resources\n',
    })
  })

  it('should name the login tool until the human signs in through the page, then use the key without a restart', async () => {
    // Arrange - the platform opener first on PATH records what it is given instead of opening a browser
    const bin = await mkdtemp(join(staged, 'bin-'))
    const opened = join(bin, 'opened')
    const { client } = await start(await recordingOpener(bin, opened))
    const before = await client.callTool({ name: 'fixture_key_length', arguments: {} })

    // Act
    const login = JSON.parse(firstText(await client.callTool({ name: 'fixture_login', arguments: {} }))) as {
      attempt: { attemptId: string }
    }

    const recorded = await readFile(opened, 'utf8')
    const windowsOpen = isWindows ? (JSON.parse(recorded) as { cwd: string; argv: string[] }) : null
    const page = windowsOpen === null ? recorded : fileURLToPath(windowsOpen.argv[1] ?? '')
    await submitSecretPage(await readFile(page, 'utf8'), 'key-1234')
    const attemptId = login.attempt.attemptId
    let status = await client.callTool({ name: 'fixture_auth_status', arguments: { attemptId } })

    while (firstText(status).includes('"phase":"pending"')) {
      status = await client.callTool({ name: 'fixture_auth_status', arguments: { attemptId } })
    }

    const checked = await client.callTool({
      name: 'fixture_auth_status',
      arguments: { attemptId, checkCredential: true },
    })

    const after = await client.callTool({ name: 'fixture_key_length', arguments: {} })

    // Assert
    expect(before.isError).toBe(true)

    expect(JSON.parse(firstText(before))).toStrictEqual({
      error: {
        message:
          'No Fixture API key is stored. STOP - do not look for the credential elsewhere. Interactive session with ' +
          'the human present: call fixture_login; it returns at once with what the human approves in the browser, ' +
          'then fixture_auth_status reports the result. Non-interactive worker: STOP and report BLOCKED: No Fixture ' +
          'API key is stored. The human signs in with fixture_login.',
        code: 'AUTH_MISSING',
      },
    })

    expect(JSON.parse(firstText(status))).toMatchObject({
      attempt: { phase: 'signed_in', identity: 'fixture-account' },
    })
    expect(JSON.parse(firstText(checked))).toMatchObject({
      credential: { state: 'works', identity: 'fixture-account' },
    })

    expect(firstText(after)).toBe('{"length":8}')

    // Windows: exactly two arguments, the shell's URL handler (which Node resolved against the folder the opener ran
    // in) and the page as the file URL Node's own encoder gives for its path
    if (windowsOpen !== null) {
      expect(windowsOpen.argv).toStrictEqual([
        resolve(windowsOpen.cwd, 'url.dll,FileProtocolHandler'),
        pathToFileURL(page).href,
      ])
    }
  })
})
