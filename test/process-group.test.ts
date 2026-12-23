import { spawn } from 'node:child_process'
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promiseHooks } from 'node:v8'

import { describe, expect, it, onTestFinished } from 'vitest'

import { confirmGroupEnded, spawnGroup, terminateGroup } from '../src/process-group.js'
import {
  isProcessRunning,
  killRecorded,
  recordedPid,
  recordPidSource,
  writeDeafScript,
} from '../src/testing/process-fixture.js'

// Far longer than any group here takes, so only the cases that wait on purpose meet a deadline.
const LONG_TIMEOUT_MS = 30_000
// A short grace, so a case that waits it out stays quick; the deaf fixture ignores SIGTERM whatever the grace.
const TEST_GRACE_MS = 200

const isWindows = process.platform === 'win32'

// How a forced end reads in the exit: POSIX names the signal that ended the leader; Windows has no polite stop, so every
// stop terminates the Job at once and reads as Node reads a child.kill there.
const POLITE_END = isWindows ? 'SIGKILL' : 'SIGTERM'

const fixtureRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-kit-group-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))

  return root
}

describe('[process-group] spawnGroup', () => {
  it('should end the group once its leader exits, so a background child does not outlive it', async () => {
    // Arrange - a leader that starts a deaf child in the background, as Node starts any child, and exits once that
    // child has recorded its pid
    const root = await fixtureRoot()
    const pidFile = join(root, 'pid')
    const script = join(root, 'deaf.mjs')
    const leader = join(root, 'leader.mjs')
    writeDeafScript(script, pidFile)

    writeFileSync(
      leader,
      [
        "import { spawn } from 'node:child_process'",
        "import { existsSync } from 'node:fs'",
        `spawn(process.execPath, [${JSON.stringify(script)}], { stdio: 'ignore', windowsHide: true }).unref()`,
        `const ready = setInterval(() => existsSync(${JSON.stringify(pidFile)}) && clearInterval(ready), 10)`,
      ].join('\n')
    )

    onTestFinished(async () => killRecorded(pidFile))
    const signal = new AbortController().signal

    // Act
    const group = spawnGroup(
      {
        program: process.execPath,
        args: [leader],
        cwd: root,
        env: process.env,
        stdio: 'ignore',
        timeoutMs: LONG_TIMEOUT_MS,
        killGraceMs: TEST_GRACE_MS,
      },
      signal
    )

    const pid = await recordedPid(pidFile, group.closed)
    const exit = await group.closed

    // Assert
    expect({ exit, isBackgroundChildRunning: isProcessRunning(pid) }).toStrictEqual({
      exit: { code: 0, signalName: null, stopReason: null },
      isBackgroundChildRunning: false,
    })
  })

  it('should stop the group when its time runs out', async () => {
    // Arrange
    const root = await fixtureRoot()

    // Act
    const exit = await spawnGroup(
      {
        program: process.execPath,
        args: ['-e', 'setTimeout(() => undefined, 30000)'],
        cwd: root,
        env: process.env,
        stdio: 'ignore',
        timeoutMs: 50,
        killGraceMs: TEST_GRACE_MS,
      },
      new AbortController().signal
    ).closed

    // Assert
    expect(exit).toStrictEqual({ code: null, signalName: POLITE_END, stopReason: 'timeout' })
  })

  it('should stop a leader that ignores SIGTERM with SIGKILL after the grace when the call is aborted', async () => {
    // Arrange
    const root = await fixtureRoot()
    const pidFile = join(root, 'pid')
    const script = join(root, 'deaf.mjs')
    writeDeafScript(script, pidFile)
    onTestFinished(async () => killRecorded(pidFile))
    const controller = new AbortController()

    const group = spawnGroup(
      {
        program: process.execPath,
        args: [script],
        cwd: root,
        env: process.env,
        stdio: 'ignore',
        timeoutMs: LONG_TIMEOUT_MS,
        killGraceMs: TEST_GRACE_MS,
      },
      controller.signal
    )

    await recordedPid(pidFile, group.closed)

    // Act
    controller.abort()
    const exit = await group.closed

    // Assert
    expect({ exit, issuedStop: group.issuedStop() }).toStrictEqual({
      exit: { code: null, signalName: 'SIGKILL', stopReason: 'abort' },
      issuedStop: 'abort',
    })
  })

  it('should pass bytes both ways through piped streams and report the exit code', async () => {
    // Arrange
    const root = await fixtureRoot()

    const group = spawnGroup(
      {
        program: process.execPath,
        args: [
          '-e',
          "process.stdin.on('data', (d) => process.stdout.write(d)); process.stdin.on('end', () => { process.stderr.write('done'); process.exitCode = 3 })",
        ],
        cwd: root,
        env: process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeoutMs: LONG_TIMEOUT_MS,
        killGraceMs: TEST_GRACE_MS,
      },
      new AbortController().signal
    )

    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    group.child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk))
    group.child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))

    // Act
    group.child.stdin?.end('ping\n')
    const exit = await group.closed

    // Assert
    expect(exit).toStrictEqual({ code: 3, signalName: null, stopReason: null })
    expect(Buffer.concat(stdout).toString()).toBe('ping\n')
    expect(Buffer.concat(stderr).toString()).toBe('done')
  })

  it('should hand the program its arguments and its environment exactly as given', async () => {
    // Arrange - arguments a Windows command line must quote and escape, and a value with = and non-ASCII text
    const root = await fixtureRoot()
    const given = ['two words', 'say "hi"', 'trailing\\', 'back\\"slash', '', '\ttab', 'ünïcode ✓']

    const group = spawnGroup(
      {
        program: process.execPath,
        args: [
          '-e',
          'process.stdout.write(JSON.stringify([process.argv.slice(1), process.env.MCP_KIT_PROBE]))',
          ...given,
        ],
        cwd: root,
        env: { ...process.env, MCP_KIT_PROBE: 'a=b ünï' },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeoutMs: LONG_TIMEOUT_MS,
        killGraceMs: TEST_GRACE_MS,
      },
      new AbortController().signal
    )

    const stdout: Buffer[] = []
    group.child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk))

    // Act
    const exit = await group.closed

    // Assert
    expect(exit).toStrictEqual({ code: 0, signalName: null, stopReason: null })
    expect(JSON.parse(Buffer.concat(stdout).toString())).toStrictEqual([given, 'a=b ünï'])
  })

  it('should write the output to a descriptor it is given', async () => {
    // Arrange
    const root = await fixtureRoot()
    const output = join(root, 'output.txt')
    const fd = openSync(output, 'w')
    onTestFinished(() => closeSync(fd))

    // Act
    const exit = await spawnGroup(
      {
        program: process.execPath,
        args: ['-e', "process.stdout.write('out'); process.stderr.write('err')"],
        cwd: root,
        env: process.env,
        stdio: ['ignore', fd, fd],
        timeoutMs: LONG_TIMEOUT_MS,
        killGraceMs: TEST_GRACE_MS,
      },
      new AbortController().signal
    ).closed

    // Assert
    expect(exit).toStrictEqual({ code: 0, signalName: null, stopReason: null })
    expect(readFileSync(output, 'utf8')).toBe('outerr')
  })

  it('should fail as a spawn error, starting nothing, for a program that does not exist', async () => {
    // Arrange
    const root = await fixtureRoot()

    // Act
    const closed = spawnGroup(
      {
        program: join(root, isWindows ? 'missing.exe' : 'missing'),
        args: [],
        cwd: root,
        env: process.env,
        stdio: 'ignore',
        timeoutMs: LONG_TIMEOUT_MS,
        killGraceMs: TEST_GRACE_MS,
      },
      new AbortController().signal
    ).closed

    // Assert
    await expect(closed).rejects.toThrow(isWindows ? /does not exist/u : /ENOENT/u)
  })
})

// A pid names a process group only on POSIX: these cases signal a leader the test spawned itself, which Windows can
// end as a tree only when the kit started it (the Windows case below).
describe.skipIf(isWindows)('[process-group] terminateGroup and confirmGroupEnded', () => {
  it('should end a detached leader that ignores SIGTERM and report the group gone', async () => {
    // Arrange
    const root = await fixtureRoot()
    const pidFile = join(root, 'pid')
    const script = join(root, 'deaf.mjs')
    writeDeafScript(script, pidFile)
    onTestFinished(async () => killRecorded(pidFile))
    const child = spawn(process.execPath, [script], { detached: true, stdio: 'ignore' })
    const exited = new Promise<unknown>((resolve) => child.once('exit', resolve))
    const streamsClosed = new Promise<void>((resolve) => child.once('close', () => resolve()))
    const pid = await recordedPid(pidFile, exited)
    let isGone = false

    // Act
    await terminateGroup(pid, TEST_GRACE_MS, () => {
      isGone = true
    })

    await confirmGroupEnded({ child, exited, streamsClosed }, isGone, TEST_GRACE_MS)

    // Assert
    expect({ isGone, isRunning: isProcessRunning(pid), signal: child.signalCode }).toStrictEqual({
      isGone: true,
      isRunning: false,
      signal: 'SIGKILL',
    })
  })

  it('should leave no subscription behind after an ordinary stop waits out its grace', async () => {
    // Arrange - a deaf leader, so the stop polls through its whole grace
    const root = await fixtureRoot()
    const pidFile = join(root, 'pid')
    const script = join(root, 'deaf.mjs')
    writeDeafScript(script, pidFile)
    onTestFinished(async () => killRecorded(pidFile))
    const child = spawn(process.execPath, [script], { detached: true, stdio: 'ignore' })
    const pid = await recordedPid(pidFile, new Promise((resolve) => child.once('exit', resolve)))

    // Every continuation made during the stop on a promise made before it: such a promise outlives the stop, and so
    // does each reaction it holds.
    const madeDuringStop = new WeakSet<Promise<unknown>>()
    const continuedFromBefore: Promise<unknown>[] = []

    const stopHook = promiseHooks.onInit((promise, parent) => {
      madeDuringStop.add(promise)

      if (parent !== undefined && !madeDuringStop.has(parent)) {
        continuedFromBefore.push(parent)
      }
    })

    onTestFinished(() => stopHook())

    // Act
    await terminateGroup(pid, TEST_GRACE_MS, () => undefined)
    stopHook()

    // Assert
    expect(continuedFromBefore).toStrictEqual([])
  })

  it('should fail when the group was not seen gone', async () => {
    // Arrange
    const child = spawn('true', [], { detached: true, stdio: 'ignore' })
    const exited = new Promise<unknown>((resolve) => child.once('exit', resolve))
    const streamsClosed = new Promise<void>((resolve) => child.once('close', () => resolve()))
    await exited

    // Act + Assert
    await expect(confirmGroupEnded({ child, exited, streamsClosed }, false, TEST_GRACE_MS)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: `Process group ${child.pid} still has members after SIGKILL.`,
    })
  })
})

describe.skipIf(!isWindows)('[process-group] Windows trees', () => {
  it('should refuse to end a pid it did not start, since a pid names no Job', async () => {
    // Act
    const ending = terminateGroup(process.pid, TEST_GRACE_MS, () => undefined)

    // Assert
    await expect(ending).rejects.toMatchObject({ code: 'INTERNAL_ERROR' })
  })

  it('should end the whole tree, the background child included, when the call is aborted', async () => {
    // Arrange - a leader whose own child records its pid, both deaf to everything but the end of their Job
    const root = await fixtureRoot()
    const pidFile = join(root, 'pid')
    const script = join(root, 'deaf.mjs')
    const leader = join(root, 'leader.mjs')
    writeDeafScript(script, pidFile)

    writeFileSync(
      leader,
      [
        "import { spawn } from 'node:child_process'",
        `spawn(process.execPath, [${JSON.stringify(script)}], { stdio: 'ignore', windowsHide: true })`,
        'setInterval(() => undefined, 1000)',
        recordPidSource(`${pidFile}.leader`),
      ].join('\n')
    )

    onTestFinished(async () => killRecorded(pidFile))
    const controller = new AbortController()

    const group = spawnGroup(
      {
        program: process.execPath,
        args: [leader],
        cwd: root,
        env: process.env,
        stdio: 'ignore',
        timeoutMs: LONG_TIMEOUT_MS,
        killGraceMs: TEST_GRACE_MS,
      },
      controller.signal
    )

    const child = await recordedPid(pidFile, group.closed)

    // Act
    controller.abort()
    const exit = await group.closed

    // Assert
    expect({ exit, isChildRunning: isProcessRunning(child) }).toStrictEqual({
      exit: { code: null, signalName: 'SIGKILL', stopReason: 'abort' },
      isChildRunning: false,
    })
  })
})
