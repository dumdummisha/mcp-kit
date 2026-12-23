import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import { sleep } from '../src/format.js'
import { runSubprocess, stderrDetail } from '../src/subprocess.js'
import { WINDOWS_COMMAND_LINE_LIMIT } from '../src/windows-launch.js'
import { isProcessRunning, killRecorded, recordedPid, writeDeafScript } from '../src/testing/process-fixture.js'

// Far longer than any child here takes, so only the cases that wait on purpose meet a deadline.
const LONG_TIMEOUT_MS = 30_000
const MISSING_BINARY = 'mcp-kit-missing-binary-for-test'
const isWindows = process.platform === 'win32'
// On Windows the kit looks the program up on PATH itself before it starts it, and refuses one it does not find; on POSIX
// the start fails with ENOENT.
const NOT_FOUND_ON_PATH = `^tool cannot start\\. The program ${MISSING_BINARY} is not installed or not on PATH \\(searched \\d+ folders of PATH\\)\\.`
// How often and how long a test polls for a killed child to be gone: the kill is sent before the promise settles, the
// exit is noticed a moment later.
const POLL_MS = 20
const GONE_WITHIN_MS = 5_000

const fixtureRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-kit-subprocess-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))

  return root
}

const untilGone = async (pid: number): Promise<boolean> => {
  for (let waited = 0; waited < GONE_WITHIN_MS; waited += POLL_MS) {
    if (!isProcessRunning(pid)) {
      return true
    }

    await sleep(POLL_MS)
  }

  return false
}

describe('[subprocess] runSubprocess', () => {
  it('should resolve with the output and the exit code of a failing child, after writing its input', async () => {
    // Act
    const result = await runSubprocess({
      command: 'sh',
      args: ['-c', 'cat; echo problem >&2; exit 3'],
      timeoutMs: LONG_TIMEOUT_MS,
      label: 'sh',
      input: 'given',
    })

    // Assert
    expect(result).toStrictEqual({ stdout: 'given', stderr: 'problem\n', exitCode: 3 })
  })

  it('should kill a child whose output passes the bound and cut it between characters', async () => {
    // Act
    const result = await runSubprocess({
      command: 'sh',
      args: ['-c', 'printf "aéééé"; exec sleep 30'],
      timeoutMs: LONG_TIMEOUT_MS,
      label: 'sh',
      maxOutputBytes: 4,
    })

    // Assert
    expect(result).toStrictEqual({ stdout: 'aé', stderr: '', exitCode: -1, isCut: true })
  })

  it('should reject with TIMEOUT when the child outlives the deadline', async () => {
    // Act
    const attempt = runSubprocess({ command: 'sleep', args: ['30'], timeoutMs: 50, label: 'sleeper' })

    // Assert
    await expect(attempt).rejects.toMatchObject({ code: 'TIMEOUT', message: 'sleeper timed out after 0.05s.' })
  })

  it('should reject with ABORTED and kill a child that ignores SIGTERM when the signal aborts', async () => {
    // Arrange
    const root = await fixtureRoot()
    const script = join(root, 'deaf.mjs')
    const pidFile = join(root, 'pid')
    writeDeafScript(script, pidFile)
    onTestFinished(async () => killRecorded(pidFile))
    const controller = new AbortController()

    const attempt = runSubprocess({
      command: process.execPath,
      args: [script],
      timeoutMs: LONG_TIMEOUT_MS,
      label: 'deaf',
      signal: controller.signal,
    })

    const pid = await recordedPid(pidFile, attempt)

    // Act
    controller.abort()

    // Assert
    await expect(attempt).rejects.toMatchObject({ code: 'ABORTED', message: 'deaf was aborted.' })
    expect(await untilGone(pid)).toBe(true)
  })

  it('should reject with ABORTED without spawning when the signal already fired', async () => {
    // Act
    const attempt = runSubprocess({
      command: MISSING_BINARY,
      args: [],
      timeoutMs: LONG_TIMEOUT_MS,
      label: 'tool',
      signal: AbortSignal.abort(),
    })

    // Assert
    await expect(attempt).rejects.toMatchObject({ code: 'ABORTED', message: 'tool was aborted before it started.' })
  })

  it.for([
    [
      'the install hint',
      'Install it with brew.',
      isWindows
        ? new RegExp(`${NOT_FOUND_ON_PATH} Install it with brew\\.$`, 'u')
        : /^tool is not installed or not on PATH\. Install it with brew\.$/u,
    ],
    ['the spawn error', undefined, isWindows ? new RegExp(`${NOT_FOUND_ON_PATH}$`, 'u') : /^Failed to spawn tool: /u],
  ] as const)('should name %s when the binary is missing', async ([, notFoundHint, message]) => {
    // Act
    const attempt = runSubprocess({
      command: MISSING_BINARY,
      args: [],
      timeoutMs: LONG_TIMEOUT_MS,
      label: 'tool',
      ...(notFoundHint === undefined ? {} : { notFoundHint }),
    })

    // Assert
    await expect(attempt).rejects.toMatchObject({ code: isWindows ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR', message })
  })

  it.for([
    ['a started child', process.execPath, ['-e', ''], 1],
    ['a missing binary', MISSING_BINARY, [], 0],
  ] as const)('should report the start of %s to onSpawn only when it started', async ([, command, args, starts]) => {
    // Arrange
    let spawns = 0

    // Act
    await runSubprocess({
      command,
      args: [...args],
      timeoutMs: LONG_TIMEOUT_MS,
      label: 'tool',
      onSpawn: () => {
        spawns += 1
      },
    }).catch(() => undefined)

    // Assert
    expect(spawns).toBe(starts)
  })
})

// Windows starts a program with one command line: runSubprocess checks it as spawnGroup does, before anything starts.
describe.skipIf(!isWindows)('[subprocess] runSubprocess on Windows', () => {
  it('should refuse an argument holding a NUL with a validation error before it starts', async () => {
    // Arrange
    let spawns = 0

    // Act
    const attempt = runSubprocess({
      command: process.execPath,
      args: ['a\0b'],
      timeoutMs: LONG_TIMEOUT_MS,
      label: 'tool',
      onSpawn: () => {
        spawns += 1
      },
    })

    // Assert
    await expect(attempt).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(spawns).toBe(0)
  })

  it.for<[string, number]>([
    ['exactly the Windows limit', 0],
    ['one unit past the Windows limit', 1],
  ])('should start a command line of %s only when it fits', async ([, past]) => {
    // Arrange - the line is the program (quoted when it holds a space or a tab), a space, -e, a space, the code and the
    // terminating NUL, counted here without the kit; the code is a comment that fills the rest, plus past
    const program = /[ \t"]/u.test(process.execPath) ? `"${process.execPath}"` : process.execPath
    const rest = WINDOWS_COMMAND_LINE_LIMIT - program.length - ' -e '.length - 1
    const code = `//${'x'.repeat(rest - 2 + past)}`
    let spawns = 0

    // Act
    const outcome = await runSubprocess({
      command: process.execPath,
      args: ['-e', code],
      timeoutMs: LONG_TIMEOUT_MS,
      label: 'tool',
      onSpawn: () => {
        spawns += 1
      },
    }).then(
      () => 'ran',
      (error: unknown) => error
    )

    // Assert
    expect({ outcome, spawns }).toStrictEqual(
      past === 0
        ? { outcome: 'ran', spawns: 1 }
        : { outcome: expect.objectContaining({ code: 'VALIDATION_ERROR' }) as unknown, spawns: 0 }
    )
  })
})

describe('[subprocess] stderrDetail', () => {
  it.for([
    ['the last three non-empty lines, trimmed', 'one\n two \n\nthree\nfour\n', 'Details: two | three | four'],
    [
      'the message a stack trace follows',
      'Error: broken\n    at run (file.js:1:2)\n    at main (file.js:3:4)\n',
      'Details: Error: broken',
    ],
    [
      'a diagnostic that starts with "at" but is no frame',
      'at home.mp4: no such file\n',
      'Details: at home.mp4: no such file',
    ],
    ['that there is no detail', ' \n\n', '(no detail)'],
  ] as const)('should keep %s', ([, stderr, detail]) => {
    expect(stderrDetail(stderr)).toBe(detail)
  })
})
