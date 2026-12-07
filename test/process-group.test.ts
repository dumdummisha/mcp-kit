import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import { confirmGroupEnded, spawnGroup, terminateGroup } from '../src/process-group.js'
import { isProcessRunning, killRecorded, recordedPid, writeDeafScript } from '../src/testing/process-fixture.js'

// Far longer than any group here takes, so only the cases that wait on purpose meet a deadline.
const LONG_TIMEOUT_MS = 30_000
// A short grace, so a case that waits it out stays quick; the deaf fixture ignores SIGTERM whatever the grace.
const TEST_GRACE_MS = 200

const fixtureRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-kit-group-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))

  return root
}

describe('[process-group] spawnGroup', () => {
  it('should end the group once its leader exits, so a background child does not outlive it', async () => {
    // Arrange
    const root = await fixtureRoot()
    const pidFile = join(root, 'pid')
    const script = join(root, 'deaf.mjs')
    writeDeafScript(script, pidFile)
    onTestFinished(async () => killRecorded(pidFile))
    const signal = new AbortController().signal

    // Act
    const group = spawnGroup(
      {
        program: 'sh',
        args: ['-c', `"${process.execPath}" "${script}" & while [ ! -f "${pidFile}" ]; do sleep 0.01; done`],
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

  it('should stop the group with SIGTERM when its time runs out', async () => {
    // Arrange
    const root = await fixtureRoot()

    // Act
    const exit = await spawnGroup(
      {
        program: 'sleep',
        args: ['30'],
        cwd: root,
        env: process.env,
        stdio: 'ignore',
        timeoutMs: 50,
        killGraceMs: TEST_GRACE_MS,
      },
      new AbortController().signal
    ).closed

    // Assert
    expect(exit).toStrictEqual({ code: null, signalName: 'SIGTERM', stopReason: 'timeout' })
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
})

describe('[process-group] terminateGroup and confirmGroupEnded', () => {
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
