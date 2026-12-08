import { type FSWatcher } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { z } from 'zod'
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { createSignIn, type IAttemptContext, type NoTarget } from '../src/sign-in.js'

// The home folder is a private temporary folder, and every state watcher the kit makes is kept, so a test can make it
// fail as an unwatchable filesystem would.
const { home, watchers } = vi.hoisted(() => ({ home: { path: '' }, watchers: [] as FSWatcher[] }))

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()

  return { ...os, homedir: () => home.path }
})

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()

  const watch = (...args: Parameters<typeof fs.watch>): FSWatcher => {
    const watcher = fs.watch(...args)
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
})
