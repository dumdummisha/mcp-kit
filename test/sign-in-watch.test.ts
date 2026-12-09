import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { type FSWatcher } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { z } from 'zod'
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { sleep } from '../src/format.js'
import { createSignIn, type IAttemptContext, NO_TARGET, type NoTarget } from '../src/sign-in.js'
import { LOCK_RETRY_MS } from '../src/sqlite-lock.js'

// The home folder is a private temporary folder, and every state watcher the kit makes is kept, so a test can make it
// fail as an unwatchable filesystem would. While `muted` is set, watchers report nothing, as a watch that starts
// reporting later than it was made (macOS's FSEvents) does.
const { home, watchers, muted } = vi.hoisted(() => ({
  home: { path: '' },
  watchers: [] as FSWatcher[],
  muted: { value: false },
}))

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()

  return { ...os, homedir: () => home.path }
})

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()

  const watch = (path: string, listener: (...events: unknown[]) => void): FSWatcher => {
    const watcher = fs.watch(path, (...events) => {
      if (!muted.value) {
        listener(...events)
      }
    })
    watchers.push(watcher)

    return watcher
  }

  return { ...fs, watch }
})

home.path = await mkdtemp(join(tmpdir(), 'mcp-kit-sign-in-watch-'))

afterAll(() => rm(home.path, { recursive: true, force: true }))

const UNCANCELLED = new AbortController().signal

describe('[sign-in] createSignIn - cancellation watcher', () => {
  it('should end the attempts it owns as failed when watching for a cancel from another client fails', async () => {
    // Arrange - an attempt waiting for the human
    const signIn = createSignIn<NoTarget, string>({
      serverInfo: { name: 'kit-sign-in-watch', version: '0.0.0' },
      prefix: 'test',
      label: 'test key',
      schema: z.string(),
      targetSchema: NO_TARGET,
      targetIdentity: () => '',
      slot: () => 'test',
      acquire: (_target: NoTarget, ctx: IAttemptContext) =>
        new Promise((_resolve, reject) => {
          void ctx.pending('approve in the test')
          ctx.signal.addEventListener('abort', () => reject(new Error('the attempt ended')))
        }),
      verify: () => Promise.resolve(null),
      check: () => Promise.resolve(null),
    })

    onTestFinished(() => signIn.close())
    const { attempt } = await signIn.start({}, UNCANCELLED)
    let status = await signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)

    // Act
    watchers.at(-1)?.emit('error', new Error('the filesystem stopped reporting changes'))

    while (status.attempt?.phase === 'pending') {
      await new Promise((resolve) => setImmediate(resolve))
      status = await signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)
    }

    // Assert
    expect(attempt.phase).toBe('pending')

    expect(status.attempt).toMatchObject({
      phase: 'failed',
      outcome: 'Watching for a cancel from another client failed, so the attempt ended. Start a new login.',
    })
  })

  it('should commit nothing when a verify resolves after the watch failed', async () => {
    // Arrange - the candidate is being verified, held at a gate
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    let reached = (): void => undefined
    const verifying = new Promise<void>((resolve) => (reached = resolve))

    const signIn = createSignIn<NoTarget, string>({
      serverInfo: { name: 'kit-sign-in-watch-verify', version: '0.0.0' },
      prefix: 'test',
      label: 'test key',
      schema: z.string(),
      targetSchema: NO_TARGET,
      targetIdentity: () => '',
      slot: () => 'test',
      acquire: async (_target: NoTarget, ctx: IAttemptContext) => {
        await ctx.pending('approve in the test')

        return 'candidate'
      },
      verify: async () => {
        reached()
        await gate

        return 'identity'
      },
      check: () => Promise.resolve(null),
    })

    onTestFinished(() => signIn.close())
    const { attempt } = await signIn.start({}, UNCANCELLED)
    await verifying

    // Act
    watchers.at(-1)?.emit('error', new Error('the filesystem stopped reporting changes'))
    release()
    let status = await signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)

    while (status.attempt?.phase === 'pending') {
      await new Promise((resolve) => setImmediate(resolve))
      status = await signIn.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)
    }

    // Assert
    expect(status.attempt?.phase).toBe('failed')
    await expect(signIn.credential({}, UNCANCELLED)).rejects.toMatchObject({ code: 'AUTH_MISSING' })
  })

  it('should publish no attempt before the watch of the state folder has reported a change', async () => {
    // Arrange - a watch that reports nothing yet
    const signIn = createSignIn<NoTarget, string>({
      serverInfo: { name: 'kit-sign-in-watch-late', version: '0.0.0' },
      prefix: 'test',
      label: 'test key',
      schema: z.string(),
      targetSchema: NO_TARGET,
      targetIdentity: () => '',
      slot: () => 'test',
      acquire: (_target: NoTarget, ctx: IAttemptContext) =>
        new Promise((_resolve, reject) => {
          void ctx.pending('approve in the test')
          ctx.signal.addEventListener('abort', () => reject(new Error('the attempt ended')))
        }),
      verify: () => Promise.resolve(null),
      check: () => Promise.resolve(null),
    })

    onTestFinished(() => signIn.close())
    onTestFinished(() => void (muted.value = false))
    await signIn.status({}, {}, UNCANCELLED)
    muted.value = true

    // Act - several probe periods pass with the watch silent, then it starts reporting
    const starting = signIn.start({}, UNCANCELLED)
    await sleep(LOCK_RETRY_MS * 5)
    const whileSilent = (await signIn.status({}, {}, UNCANCELLED)).attempt
    muted.value = false
    const { attempt } = await starting

    // Assert
    expect(whileSilent).toBeNull()
    expect(attempt.phase).toBe('pending')
  })

  it('should not answer a cancel from another client while the owner of an attempt whose watch failed still stops its group', async () => {
    // Arrange - the step recorded the group of a stand-in program (one sleep leading its group, outliving the test) and
    // stops it only when the test lets it
    const program = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' })
    const exited = once(program, 'exit')
    onTestFinished(() => void program.kill('SIGKILL'))
    await once(program, 'spawn')
    const group = program.pid

    if (group === undefined) {
      throw new Error('The stand-in program did not start')
    }

    let letStop = (): void => undefined
    const stopping = new Promise<void>((resolve) => (letStop = resolve))

    const options = {
      serverInfo: { name: 'kit-sign-in-watch-group', version: '0.0.0' },
      targetSchema: NO_TARGET,
      targetIdentity: () => '',
      prefix: 'test',
      label: 'test key',
      schema: z.string(),
      slot: () => 'test',
      acquire: async (_target: NoTarget, ctx: IAttemptContext): Promise<string> => {
        await ctx.recordProcessGroup(group)
        void ctx.pending('approve in the test')
        await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve))
        await stopping
        program.kill('SIGKILL')
        await exited

        throw new Error('the attempt ended')
      },
      verify: () => Promise.resolve(null),
      check: () => Promise.resolve(null),
    }

    const owner = createSignIn<NoTarget, string>(options)
    const other = createSignIn<NoTarget, string>(options)
    onTestFinished(() => other.close())
    onTestFinished(() => owner.close())
    const { attempt } = await owner.start({}, UNCANCELLED)
    watchers.at(-1)?.emit('error', new Error('the filesystem stopped reporting changes'))
    let status = await other.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)

    while (status.attempt?.phase === 'pending') {
      await new Promise((resolve) => setImmediate(resolve))
      status = await other.status({}, { attemptId: attempt.attemptId }, UNCANCELLED)
    }

    // Act - several retry periods pass while the owner still holds the claim, then it stops the group
    let isAnswered = false
    const cancelling = other.cancel(attempt.attemptId, UNCANCELLED).finally(() => void (isAnswered = true))
    await sleep(LOCK_RETRY_MS * 5)
    const answeredWhileStopping = isAnswered
    letStop()
    const cancelled = await cancelling

    // Assert
    expect(status.attempt?.phase).toBe('failed')
    expect(answeredWhileStopping).toBe(false)
    expect(cancelled.phase).toBe('failed')
  })
})
