import childProcess, { spawnSync } from 'node:child_process'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import { readPrivateFile, writePrivateFile } from '../src/private-files.js'
import { BROWSER_COMMAND } from '../src/sign-in.js'
import { runSubprocess } from '../src/subprocess.js'
import { mockGoogleBrowser, mockOpeningBrowser } from '../src/testing/browsers.js'
import { createCliStubs, SHORT_VIDEO_FFPROBE } from '../src/testing/media-cli-stubs.js'
import { admitExecutable } from '../src/testing/executable.js'
import { ownStart } from '../src/testing/owned-start.js'
import { isProcessRunning, writeUnspawnableProgram } from '../src/testing/process-fixture.js'

// Far longer than `true` or `/bin/ls` take to run, so only a hung process meets it.
const SUBPROCESS_TIMEOUT_MS = 10_000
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

  it('should report a start only once its record holds the arguments, not when the record file is created', async () => {
    // Arrange - the fakes' folder from the script path a fake reports, and an empty record of claude, as a program killed
    // between creating its record and writing to it leaves one
    const stubs = createCliStubs(onTestFinished)
    stubs.install('ffprobe', 'process.stdout.write(__filename)')

    const { stdout: script } = await runSubprocess({
      command: 'ffprobe',
      args: [],
      timeoutMs: FAKE_TIMEOUT_MS,
      label: 'ffprobe',
    })

    const record = join(dirname(script), 'claude.calls')
    await writeFile(record, '')
    let settle = (): void => undefined

    const running = new Promise<void>((resolve) => {
      settle = resolve
    })

    let isReported = false

    const reported = stubs.whenCalled('claude', running).then(() => {
      isReported = true
    })

    onTestFinished(async () => {
      settle()
      await reported.catch(() => undefined)
    })

    // Act
    await new Promise((resolve) => setImmediate(resolve))
    const wasReportedWhileEmpty = isReported
    await appendFile(record, '["--version"]\n')
    await reported

    // Assert
    expect(wasReportedWhileEmpty).toBe(false)
    expect(stubs.calls('claude')).toStrictEqual([['--version']])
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

describe('[testing] fakes of execFile', () => {
  it.for([
    ['mockOpeningBrowser', mockOpeningBrowser],
    ['mockGoogleBrowser', mockGoogleBrowser],
    ['createCliStubs', createCliStubs],
  ] as const)('should let %s pass other commands to the real execFile', async ([, mock]) => {
    // Arrange - the private files run /bin/ls through execFile, callback and promisified forms both
    const path = join(await fixtureRoot(), 'state', 'token.json')
    mock(onTestFinished)

    // Act
    const ran = await runSubprocess({ command: 'true', args: [], timeoutMs: SUBPROCESS_TIMEOUT_MS, label: 'true' })
    await writePrivateFile(path, 'secret', { signal: AbortSignal.timeout(SUBPROCESS_TIMEOUT_MS) })

    // Assert
    expect(ran).toStrictEqual({ stdout: '', stderr: '', exitCode: 0 })
    expect(await readPrivateFile(path, { signal: AbortSignal.timeout(SUBPROCESS_TIMEOUT_MS) })).toBe('secret')
  })

  it.for(['browser first', 'media fakes first'] as const)(
    'should let a fake browser and the media fakes answer their own commands together, %s',
    async (order) => {
      // Arrange
      const path = join(await fixtureRoot(), 'state', 'token.json')
      const installBrowser = (): { readonly opened: string[] } => mockOpeningBrowser(onTestFinished)
      const browser = order === 'browser first' ? installBrowser() : undefined
      const stubs = createCliStubs(onTestFinished)
      const { opened } = browser ?? installBrowser()
      stubs.install('ffprobe', SHORT_VIDEO_FFPROBE)

      // Act
      const browserRun = await runSubprocess({
        command: BROWSER_COMMAND,
        args: ['https://example.com'],
        timeoutMs: SUBPROCESS_TIMEOUT_MS,
        label: BROWSER_COMMAND,
      })

      const probe = await runSubprocess({ command: 'ffprobe', args: [], timeoutMs: FAKE_TIMEOUT_MS, label: 'ffprobe' })
      await writePrivateFile(path, 'secret', { signal: AbortSignal.timeout(SUBPROCESS_TIMEOUT_MS) })

      // Assert
      expect(browserRun.exitCode).toBe(0)
      expect(opened).toStrictEqual(['https://example.com'])
      expect(JSON.parse(probe.stdout)).toStrictEqual({ streams: [], format: { duration: '0.1' } })
      expect(await readPrivateFile(path, { signal: AbortSignal.timeout(SUBPROCESS_TIMEOUT_MS) })).toBe('secret')
    }
  )

  it.for(['in install order', 'in reverse order'] as const)(
    'should keep the other fake until its own cleanup and restore the real execFile after both, cleaned up %s',
    async (order) => {
      // Arrange - each fake's cleanups are run by hand, in the order under test
      const real = childProcess.execFile
      const browserCleanups: (() => Promise<void>)[] = []
      const stubCleanups: (() => Promise<void>)[] = []

      onTestFinished(async () => {
        await Promise.all([...browserCleanups, ...stubCleanups].map((cleanup) => cleanup()))
      })

      mockOpeningBrowser((cleanup) => browserCleanups.push(cleanup))
      const stubs = createCliStubs((cleanup) => stubCleanups.push(cleanup))
      stubs.install('ffprobe', SHORT_VIDEO_FFPROBE)

      const [first, second] =
        order === 'in install order' ? [browserCleanups, stubCleanups] : [stubCleanups, browserCleanups]

      // Act - the first fake's cleanup, a call to the other fake's command, then the other cleanup
      await Promise.all(first.splice(0).map((cleanup) => cleanup()))

      const remaining =
        second === stubCleanups
          ? runSubprocess({ command: 'ffprobe', args: [], timeoutMs: FAKE_TIMEOUT_MS, label: 'ffprobe' })
          : runSubprocess({
              command: BROWSER_COMMAND,
              args: ['https://example.com'],
              timeoutMs: SUBPROCESS_TIMEOUT_MS,
              label: BROWSER_COMMAND,
            })

      const remainingRun = await remaining
      await Promise.all(second.splice(0).map((cleanup) => cleanup()))

      // Assert - the fake left after the first cleanup still answered, and the last cleanup restored the real execFile
      expect(remainingRun.exitCode).toBe(0)
      expect(childProcess.execFile).toBe(real)
    }
  )

  it('should still refuse the browser command without exactly one path', async () => {
    // Arrange
    const browser = mockOpeningBrowser(onTestFinished)

    // Act
    const attempt = runSubprocess({
      command: BROWSER_COMMAND,
      args: ['https://example.com', 'extra'],
      timeoutMs: SUBPROCESS_TIMEOUT_MS,
      label: BROWSER_COMMAND,
    })

    // Assert
    await expect(attempt).rejects.toThrow(
      `The fake browser expected ${BROWSER_COMMAND} <path> with a callback, not ${BROWSER_COMMAND} https://example.com extra`
    )

    expect(browser.opened).toStrictEqual([])
  })

  it('should refuse a second fake browser while one is installed, replacing nothing', () => {
    // Arrange
    mockOpeningBrowser(onTestFinished)
    const installed = childProcess.execFile

    // Act
    const second = (): unknown => mockGoogleBrowser(onTestFinished)

    // Assert
    expect(second).toThrow('A fake browser is already installed')
    expect(childProcess.execFile).toBe(installed)
  })

  it('should report a failed Google browser through the callback alone, with no unhandled rejection', async () => {
    // Arrange - a launch page forwarding to a redirect that is not loopback makes the stand-in browser exit 1; unhandled
    // rejections are recorded
    const unhandled: unknown[] = []

    const record = (reason: unknown): void => {
      unhandled.push(reason)
    }

    process.on('unhandledRejection', record)

    onTestFinished(() => {
      process.off('unhandledRejection', record)
    })

    const browser = mockGoogleBrowser(onTestFinished)
    const page = join(await fixtureRoot(), 'launch.html')
    const url = `https://accounts.example/auth?redirect_uri=${encodeURIComponent('https://example.com/callback')}`
    await writeFile(page, `<meta http-equiv="refresh" content="0;url=${url.replaceAll('&', '&#38;')}">`)

    // Act
    const ran = await runSubprocess({
      command: BROWSER_COMMAND,
      args: [page],
      timeoutMs: SUBPROCESS_TIMEOUT_MS,
      label: 'browser',
    })

    await new Promise((resolve) => setImmediate(resolve))

    // Assert
    expect(ran.exitCode).toBe(1)
    expect(unhandled).toStrictEqual([])
    await expect(browser.finished).rejects.toThrow()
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
