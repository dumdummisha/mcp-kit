// skipKillGrace holds for the rest of the process, so its case has a file of its own: vitest runs each file in a fresh
// module graph, and the other process-group cases keep their grace.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import { sleep } from '../src/format.js'
import { GROUP_POLL_MS, type IGroupProcess, skipKillGrace, spawnGroup } from '../src/process-group.js'
import { isProcessRunning, killRecorded, recordedPid, writeDeafScript } from '../src/testing/process-fixture.js'

// A grace far longer than the case takes once the grace is skipped, so only a stop that waits it out meets it.
const LONG_GRACE_MS = 10_000
const LONG_TIMEOUT_MS = 30_000

// Starts a leader that ignores SIGTERM and records its pid; returns the group and that pid.
const startDeafGroup = async (root: string, name: string): Promise<{ group: IGroupProcess; pid: number }> => {
  const pidFile = join(root, `${name}.pid`)
  const script = join(root, `${name}.mjs`)
  writeDeafScript(script, pidFile)
  onTestFinished(async () => killRecorded(pidFile))

  const group = spawnGroup(
    {
      program: process.execPath,
      args: [script],
      cwd: root,
      env: process.env,
      stdio: 'ignore',
      timeoutMs: LONG_TIMEOUT_MS,
      killGraceMs: LONG_GRACE_MS,
    },
    new AbortController().signal
  )

  return { group, pid: await recordedPid(pidFile, group.closed) }
}

// Windows has no grace to skip: a stop terminates the Job at once, with no SIGTERM step before it.
describe.skipIf(process.platform === 'win32')('[process-group] skipKillGrace', () => {
  it(
    'should send SIGKILL at once to a stop waiting out its grace, and with no grace to every later stop',
    async () => {
      // Arrange - a deaf group whose stop is waiting out its grace
      const root = await mkdtemp(join(tmpdir(), 'mcp-kit-group-'))
      onTestFinished(() => rm(root, { recursive: true, force: true }))
      const waiting = await startDeafGroup(root, 'waiting')
      waiting.group.stop('release')
      await sleep(GROUP_POLL_MS * 2)
      const wasWaiting = isProcessRunning(waiting.pid)

      // Act
      const started = performance.now()
      skipKillGrace()
      const waitingExit = await waiting.group.closed
      const later = await startDeafGroup(root, 'later')
      later.group.stop('release')
      const laterExit = await later.group.closed
      const elapsed = performance.now() - started

      // Assert
      expect(wasWaiting).toBe(true)

      expect([waitingExit, laterExit]).toStrictEqual([
        { code: null, signalName: 'SIGKILL', stopReason: 'release' },
        { code: null, signalName: 'SIGKILL', stopReason: 'release' },
      ])

      expect(elapsed).toBeLessThan(LONG_GRACE_MS)
    },
    LONG_GRACE_MS * 3
  )
})
