import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { sleep } from '../src/format.js'
import { GROUP_POLL_MS, KILL_GRACE_MS } from '../src/process-group.js'
import { isProcessRunning, killRecorded, recordedPid } from '../src/testing/process-fixture.js'
import { stagePackage, startStdioServer } from '../src/testing/stdio.js'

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
