import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'
import { z } from 'zod'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { createSignIn, type IStartResult, type NoTarget } from '../src/sign-in.js'

// The owner lock and the state database between real processes: each child bundles the kit's sources
// (fixtures/sign-in-child.ts) and shares this file's private HOME.
const { home } = vi.hoisted(() => ({ home: { path: '' } }))

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()

  return { ...os, homedir: () => home.path }
})

home.path = await mkdtemp(join(tmpdir(), 'mcp-kit-sign-in-processes-'))

const CHILD_SOURCE = fileURLToPath(new URL('fixtures/sign-in-child.ts', import.meta.url))
const UNCANCELLED = new AbortController().signal
let bundle = ''
let serverCount = 0

beforeAll(async () => {
  bundle = join(home.path, 'sign-in-child.mjs')
  await build({ entryPoints: [CHILD_SOURCE], bundle: true, platform: 'node', format: 'esm', outfile: bundle })
})

afterAll(() => rm(home.path, { recursive: true, force: true }))

type ChildEvent = Record<string, unknown>

interface IChild {
  // The first event, already seen or still to come, that matches; fails at once when the process exits first.
  readonly next: (match: (event: ChildEvent) => boolean) => Promise<ChildEvent>
  readonly send: (line: string) => void
  readonly kill: () => Promise<void>
}

// A child of the test, killed and waited for when the test ends however it ends; the teardown is registered before the
// first wait.
const spawnChild = (mode: 'hold' | 'start', server: string): IChild => {
  const child: ChildProcess = spawn(process.execPath, [bundle, mode, server], {
    env: { ...process.env, HOME: home.path },
    stdio: ['pipe', 'pipe', 'inherit'],
  })

  const exited = once(child, 'exit')

  const kill = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }

    await exited
  }

  onTestFinished(kill)
  const events: ChildEvent[] = []
  const listeners = new Set<() => void>()

  createInterface({ input: child.stdout ?? process.stdin }).on('line', (line) => {
    events.push(JSON.parse(line) as ChildEvent)

    for (const listener of listeners) {
      listener()
    }
  })

  const next = (match: (event: ChildEvent) => boolean): Promise<ChildEvent> =>
    new Promise((resolve, reject) => {
      const check = (): void => {
        const found = events.find(match)

        if (found !== undefined) {
          listeners.delete(check)
          resolve(found)
        }
      }

      listeners.add(check)
      check()
      void exited.then(() => reject(new Error(`The ${mode} child exited first; it said ${JSON.stringify(events)}`)))
    })

  return { next, send: (line) => child.stdin?.write(`${line}\n`), kill }
}

// This process's side of the same slot: its own sign-ins store `value` at once.
const parentFor = (server: string) => {
  let value = ''

  const signIn = createSignIn<NoTarget, string>({
    serverInfo: { name: server, version: '0.0.0' },
    prefix: 'test',
    label: 'test key',
    schema: z.string(),
    slot: () => 'test',
    acquire: () => Promise.resolve(value),
    verify: (candidate) => Promise.resolve(`identity-${candidate}`),
    check: () => Promise.resolve(null),
    revoke: () => 'Revoke it at the test provider.',
  })

  onTestFinished(() => signIn.close())

  const store = async (stored: string): Promise<IStartResult> => {
    value = stored

    return signIn.start({}, UNCANCELLED)
  }

  return { signIn, store }
}

const nextServer = (): string => {
  serverCount += 1

  return `kit-processes-${serverCount}`
}

const started = async (child: IChild): Promise<IStartResult> =>
  (await child.next((event) => 'started' in event)).started as IStartResult

describe('[sign-in] Attempts - across processes', () => {
  it('should give the attempt to one of two contenders and the other the same attempt or the starting window', async () => {
    // Arrange
    const server = nextServer()

    // Act
    const results = await Promise.all([spawnChild('start', server), spawnChild('start', server)].map(started))

    // Assert
    const owner = results.find(({ outcome }) => outcome === 'started')
    const other = results.find((result) => result !== owner)

    expect(results.filter(({ outcome }) => outcome === 'started')).toHaveLength(1)
    expect(['joined', 'starting']).toContain(other?.outcome)
    expect(other?.attempt ?? owner?.attempt).toStrictEqual(owner?.attempt)
    expect(owner?.attempt).toMatchObject({ phase: 'pending', approve: 'approve in the test' })
  })

  it('should answer starting while a claimant holds the lock unpublished, and claim it once that process is killed', async () => {
    // Arrange - the state folder exists once this process has opened it
    const server = nextServer()
    const parent = parentFor(server)
    await parent.signIn.status({}, undefined, UNCANCELLED)
    const holder = spawnChild('hold', server)
    await holder.next((event) => event.held === true)

    // Act
    const during = await parent.store('new')
    await holder.kill()
    const after = await parent.store('new')

    // Assert
    expect(during).toStrictEqual({ outcome: 'starting', attempt: null })
    expect(after).toMatchObject({ outcome: 'started', attempt: { phase: 'signed_in', identity: 'identity-new' } })
  })

  it('should report an owner killed during its commit as interrupted and keep the stored credential', async () => {
    // Arrange
    const server = nextServer()
    const parent = parentFor(server)
    await parent.store('old')
    const owner = spawnChild('start', server)
    const { attempt } = await started(owner)
    owner.send('hang new')
    await owner.next((event) => event.inCommit === true)

    // Act
    await owner.kill()
    const status = await parent.signIn.status({}, attempt?.attemptId, UNCANCELLED)

    // Assert
    expect(status.attempt).toMatchObject({ phase: 'interrupted', outcome: 'the server process that owned it ended' })
    expect(await parent.signIn.credential({}, UNCANCELLED)).toBe('old')
  })

  it('should report an owner killed just after its commit as signed in', async () => {
    // Arrange
    const server = nextServer()
    const parent = parentFor(server)
    await parent.store('old')
    const owner = spawnChild('start', server)
    const { attempt } = await started(owner)
    owner.send('approve new')
    await owner.next((event) => event.ended === 'signed_in')

    // Act
    await owner.kill()
    const status = await parent.signIn.status({}, attempt?.attemptId, UNCANCELLED)

    // Assert
    expect(status.attempt).toMatchObject({ phase: 'signed_in', identity: 'identity-new' })
    expect(await parent.signIn.credential({}, UNCANCELLED)).toBe('new')
  })

  it('should end the owner’s attempt when another process cancels it, keep the credential and free the slot', async () => {
    // Arrange
    const server = nextServer()
    const parent = parentFor(server)
    await parent.store('old')
    const owner = spawnChild('start', server)
    const { attempt } = await started(owner)
    const attemptId = attempt?.attemptId ?? ''

    // Act
    const cancelled = await parent.signIn.cancel(attemptId, UNCANCELLED)
    await owner.next((event) => event.aborted === attemptId)
    await owner.next((event) => event.released === true)
    const kept = await parent.signIn.credential({}, UNCANCELLED)
    const next = await parent.store('newer')

    // Assert
    expect(cancelled).toMatchObject({ attemptId, phase: 'cancelled', outcome: 'cancelled with test_login_cancel' })
    expect(kept).toBe('old')
    expect(next).toMatchObject({ outcome: 'started', attempt: { phase: 'signed_in' } })
  })

  it('should never let a commit undo a logout that races it', async () => {
    // Arrange
    const server = nextServer()
    const parent = parentFor(server)
    await parent.store('old')
    const owner = spawnChild('start', server)
    const { attempt } = await started(owner)

    // Act - the approval and the logout race
    owner.send('approve new')
    const logout = await parent.signIn.logout?.({}, UNCANCELLED)
    await owner.next((event) => 'ended' in event)
    const status = await parent.signIn.status({}, attempt?.attemptId, UNCANCELLED)

    // Assert - whichever came first, the logout stands
    expect(logout).toStrictEqual({ forgotten: true, revoke: 'Revoke it at the test provider.' })
    expect(['signed_in', 'cancelled']).toContain(status.attempt?.phase)
    await expect(parent.signIn.credential({}, UNCANCELLED)).rejects.toMatchObject({ code: 'AUTH_MISSING' })
  })
})
