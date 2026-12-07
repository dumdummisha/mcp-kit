import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import { runSubprocess } from '../src/subprocess.js'
import { mockOpeningBrowser } from '../src/testing/browsers.js'
import { createCliStubs, SHORT_VIDEO_FFPROBE } from '../src/testing/media-cli-stubs.js'
import { admitExecutable } from '../src/testing/executable.js'
import { ownStart } from '../src/testing/owned-start.js'
import { isProcessRunning, writeUnspawnableProgram } from '../src/testing/process-fixture.js'

// Far longer than a fake takes to start and answer, so only a hang meets it (the reader tests use the same bound).
const FAKE_TIMEOUT_MS = 30_000
const STUBBED = ['claude', 'opencode', 'ffmpeg', 'ffprobe'] as const
// A folder no machine has, so a regression that lets a path through starts nothing real.
const ABSENT_BIN = '/mcp-kit-absent/bin'

const fixtureRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-kit-fixtures-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))

  return root
}

describe('[testing] admitExecutable', () => {
  it('should run a fake binary once and throw when it exits with another status', async () => {
    // Arrange
    const path = join(await fixtureRoot(), 'fake')
    await writeFile(path, '#!/bin/sh\nexit 3\n', { mode: 0o755 })

    // Act + Assert
    expect(() => admitExecutable(path, [], 3)).not.toThrow()
    expect(() => admitExecutable(path, ['--dry'], 0)).toThrow(`${path} --dry exited with status 3 (signal null), not 0`)
  })
})

describe('[testing] process fixtures', () => {
  it('should refuse a pid that is no process id instead of reporting it absent', () => {
    // Act + Assert
    expect(isProcessRunning(process.pid)).toBe(true)
    expect(() => isProcessRunning(0)).toThrow('PID must be a positive safe integer, got 0')
  })

  it('should write an executable program whose spawn fails with ENOENT', async () => {
    // Arrange
    const path = writeUnspawnableProgram(join(await fixtureRoot(), 'program'))

    // Act
    const { error } = spawnSync(path)

    // Assert
    expect(error).toMatchObject({ code: 'ENOENT' })
  })
})

describe('[testing] createCliStubs', () => {
  it.for(STUBBED.flatMap((program) => [program, `${ABSENT_BIN}/${program}`]))(
    'should refuse to start the real %s when the test gave it no fake',
    async (command) => {
      // Arrange
      createCliStubs(onTestFinished)

      // Act
      const attempt = runSubprocess({ command, args: ['--version'], timeoutMs: 1_000, label: command })

      // Assert
      await expect(attempt).rejects.toThrow(`${basename(command)} has no fake in this test`)
    }
  )

  it.for(STUBBED)('should run the fake of %s when the code under test names it by a path', async (program) => {
    // Arrange
    const stubs = createCliStubs(onTestFinished)
    stubs.install(program, SHORT_VIDEO_FFPROBE)

    // Act
    const { stdout } = await runSubprocess({
      command: `${ABSENT_BIN}/${program}`,
      args: ['--version'],
      timeoutMs: FAKE_TIMEOUT_MS,
      label: program,
    })

    // Assert
    expect(JSON.parse(stdout)).toStrictEqual({ streams: [], format: { duration: '0.1' } })
    expect(stubs.calls(program)).toStrictEqual([['--version']])
  })

  it('should refuse a second set of fakes while the first is installed and leave the first in place', async () => {
    // Arrange
    const stubs = createCliStubs(onTestFinished)
    stubs.install('ffprobe', SHORT_VIDEO_FFPROBE)

    // Act
    const second = (): unknown => createCliStubs(onTestFinished)

    // Assert
    expect(second).toThrow(/^The media fakes are already installed in this process; /u)
    const { stdout } = await runSubprocess({
      command: 'ffprobe',
      args: [],
      timeoutMs: FAKE_TIMEOUT_MS,
      label: 'ffprobe',
    })
    expect(JSON.parse(stdout)).toStrictEqual({ streams: [], format: { duration: '0.1' } })
  })
})

describe('[testing] mockOpeningBrowser', () => {
  it('should refuse any command other than the browser while it is in place', async () => {
    // Arrange
    mockOpeningBrowser(onTestFinished)

    // Act
    const attempt = runSubprocess({ command: 'true', args: [], timeoutMs: 1_000, label: 'true' })

    // Assert
    await expect(attempt).rejects.toThrow(/^The fake browser expected (open|xdg-open) <url>, not true $/u)
  })
})

describe('[testing] ownStart', () => {
  it('should fail the wait for the browser at once when the start settles before saying it opened', async () => {
    // Act
    const start = ownStart(onTestFinished, () => Promise.reject(new Error('no client file')))

    // Assert
    await expect(start.opened).rejects.toThrow('The start failed before it said it opened the browser: no client file')
    await expect(start.result).rejects.toThrow('no client file')
  })

  it('should abort the start in its cleanup when the test ends without stopping it', async () => {
    // Arrange
    let seen: AbortSignal | undefined
    const cleanups: (() => Promise<void>)[] = []

    ownStart(
      (cleanup) => cleanups.push(cleanup),
      (signal) => {
        seen = signal

        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
      }
    )

    // Act
    await Promise.all(cleanups.map((cleanup) => cleanup()))

    // Assert
    expect(seen?.aborted).toBe(true)
  })
})
