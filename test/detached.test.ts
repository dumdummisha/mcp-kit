import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { type Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { type IDetachedLaunch, spawnedIdentity, startDetached } from '../src/detached.js'
import { errorMessage } from '../src/errors.js'
import { sleep } from '../src/format.js'
import { GROUP_POLL_MS, KILL_GRACE_MS, spawnGroup } from '../src/process-group.js'
import {
  endProcess,
  inspectProcess,
  type IProcessEntry,
  type IProcessIdentity,
  type ProcessInspection,
  probeProcess,
} from '../src/process-identity.js'
import {
  type IProcessInformation,
  type IWin32,
  JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
  JOB_OBJECT_LIMIT_BREAKAWAY_OK,
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  PROCESS_QUERY_LIMITED_INFORMATION,
  PROCESS_TERMINATE,
  replaceWin32Calls,
  WAIT_TIMEOUT,
  win32,
} from '../src/win32.js'

vi.mock('node:child_process', async (importOriginal) => {
  const childProcess = await importOriginal<typeof import('node:child_process')>()

  return { ...childProcess, spawn: vi.fn(childProcess.spawn) }
})

const isWindows = process.platform === 'win32'

// What a detached start says of an output slot it refuses.
const OUTPUT_REFUSAL = (name: string): string =>
  `The ${name} slot of a detached start takes 'ignore' or a descriptor from 0 to 2147483647.`

// The right AssignProcessToJobObject needs, which the kit itself never uses (winnt.h).
const PROCESS_SET_QUOTA = 0x100

// A host that runs until it is ended.
const SLEEPER = 'setInterval(() => undefined, 1000)\n'

const KIT_CHILD = fileURLToPath(new URL('fixtures/kit-child.ts', import.meta.url))
let kitChild = ''
let kitChildFolder = ''

// The kit's child fixture, bundled into a folder under node_modules so that its Koffi import, kept external as
// mcp-kit-build keeps it, resolves to the kit's own.
beforeAll(async () => {
  const cache = join(import.meta.dirname, '..', 'node_modules', '.cache')
  await mkdir(cache, { recursive: true })
  kitChildFolder = await mkdtemp(join(cache, 'mcp-kit-child-'))
  kitChild = join(kitChildFolder, 'kit-child.mjs')

  await build({
    entryPoints: [KIT_CHILD],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: kitChild,
    external: ['koffi'],
    logLevel: 'silent',
  })
})

afterAll(() => rm(kitChildFolder, { recursive: true, force: true }))

const fixtureRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-kit-detached-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))

  return root
}

// Ends a started host when the case ends, through its verified identity.
const ownHost = (identity: IProcessIdentity): void => {
  onTestFinished(async () => {
    if (probeProcess(identity) !== 'gone') {
      await endProcess(identity, KILL_GRACE_MS)
    }
  })
}

// True once the check holds, looked at every GROUP_POLL_MS; false when the time runs out first.
const until = async (check: () => boolean, timeoutMs: number): Promise<boolean> => {
  const deadline = performance.now() + timeoutMs

  while (!check()) {
    if (performance.now() >= deadline) {
      return false
    }

    await sleep(GROUP_POLL_MS)
  }

  return true
}

// What the kit child answers in its detached mode: the host it started detached and whether that host is in a Job, the
// host it started the ordinary way, or the refusal.
interface IStarted {
  readonly identity?: IProcessIdentity
  readonly isInJob?: boolean
  readonly ordinary?: IProcessIdentity | null
  readonly error?: string
}

// The one JSON line the kit child writes, read whole before it is parsed, so a reply split across reads still reaches
// ownStarted; fails when the child's output closes without one.
const answerOf = async (child: { stdout: Readable } & NodeJS.EventEmitter): Promise<IStarted> => {
  const line = once(createInterface({ input: child.stdout }), 'line') as Promise<[string]>

  const closed = once(child, 'close').then((): never => {
    throw new Error('The kit child closed its output without an answer.')
  })

  const [text] = await Promise.race([line, closed])

  return JSON.parse(text) as IStarted
}

// Takes ownership of every host the kit child started, before anything is asserted, and gives the detached one's
// identity; a refusal fails the case once nothing is left to own.
const ownStarted = (started: IStarted): IProcessIdentity => {
  for (const identity of [started.identity, started.ordinary]) {
    if (identity !== undefined && identity !== null) {
      ownHost(identity)
    }
  }

  if (started.identity === undefined || started.error !== undefined) {
    throw new Error(`The kit child did not start its hosts: ${started.error ?? JSON.stringify(started)}`)
  }

  return started.identity
}

const isEnded = (identity: IProcessIdentity | null | undefined): boolean =>
  identity !== null && identity !== undefined && probeProcess(identity) === 'gone'

// Whether the process is in the Job, checked against that Job's own handle, and whether it is in any Job at all. A read
// that fails fails the case, so no answer is made up.
const jobMembership = (api: IWin32, job: number, pid: number): { isInTestJob: boolean; isInAnyJob: boolean } => {
  const handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)

  if (handle === 0) {
    throw new Error(`OpenProcess failed for process ${pid} with Windows error ${api.GetLastError()}`)
  }

  try {
    const inTestJob = [0]
    const inAnyJob = [0]

    if (api.IsProcessInJob(handle, job, inTestJob) === 0 || api.IsProcessInJob(handle, 0, inAnyJob) === 0) {
      throw new Error(`IsProcessInJob failed for process ${pid} with Windows error ${api.GetLastError()}`)
    }

    return { isInTestJob: inTestJob[0] !== 0, isInAnyJob: inAnyJob[0] !== 0 }
  } finally {
    api.CloseHandle(handle)
  }
}

// A Job of the test's own with the limits given, its creation and limits proven set; close() ends its members (it is
// kill on close), and the case closes it at its end unless it did so itself.
const testJob = (api: IWin32, limitFlags: number): { readonly job: number; readonly close: () => void } => {
  const job = api.CreateJobObjectW(null, null)

  if (job === 0) {
    throw new Error(`CreateJobObjectW failed with Windows error ${api.GetLastError()}`)
  }

  let isOpen = true

  const close = (): void => {
    if (isOpen) {
      isOpen = false
      api.CloseHandle(job)
    }
  }

  onTestFinished(close)

  const isLimited =
    api.SetInformationJobObject(
      job,
      JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
      { BasicLimitInformation: { LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | limitFlags } },
      api.sizes.extendedLimit
    ) !== 0

  if (!isLimited) {
    throw new Error(`SetInformationJobObject failed with Windows error ${api.GetLastError()}`)
  }

  return { job, close }
}

// Starts the kit child in its detached mode, puts it in the Job before it starts anything (a refused assignment fails
// the case), and has it start the host the ordinary way and detached. Gives its answer, every host in it owned, the
// detached host's identity, and the starter's exit.
const startFromJob = async (
  api: IWin32,
  job: number,
  host: string,
  how: string
): Promise<{ started: IStarted; identity: IProcessIdentity; starterExited: Promise<unknown> }> => {
  const { default: koffi } = await import('koffi')

  const assign = koffi
    .load('kernel32.dll')
    .func('__stdcall', 'AssignProcessToJobObject', 'int', ['intptr_t', 'intptr_t']) as (
    job: number,
    process: number
  ) => number

  const starter = spawn(process.execPath, [kitChild, 'detached', host, how], {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  })

  const starterExited = once(starter, 'exit')

  onTestFinished(async () => {
    starter.kill()
    await starterExited
  })

  await once(starter, 'spawn')
  const handle = api.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, starter.pid ?? 0)
  const isAssigned = handle !== 0 && assign(job, handle) !== 0
  const assignError = api.GetLastError()
  api.CloseHandle(handle)

  if (!isAssigned) {
    throw new Error(`The starter could not be put in the test's Job: Windows error ${assignError}`)
  }

  const answer = answerOf(starter)
  starter.stdin.write('go\n')
  const started = await answer

  return { started, identity: ownStarted(started), starterExited }
}

describe('[detached] startDetached', () => {
  it('should start a program that runs on its own, its identity read and its stdin a pipe the caller writes', async () => {
    // Arrange - a host that records what its stdin gives once it ends, then runs on
    const root = await fixtureRoot()
    const received = join(root, 'received')
    const host = join(root, 'host.mjs')

    writeFileSync(
      host,
      [
        "import { renameSync, writeFileSync } from 'node:fs'",
        "let text = ''",
        "process.stdin.on('data', (chunk) => (text += chunk))",
        `process.stdin.on('end', () => { writeFileSync(${JSON.stringify(`${received}.part`)}, text); renameSync(${JSON.stringify(`${received}.part`)}, ${JSON.stringify(received)}) })`,
        SLEEPER,
      ].join('\n')
    )

    // Act
    const started = await startDetached({
      program: process.execPath,
      args: [host],
      cwd: root,
      env: process.env,
      stdio: ['pipe', 'ignore', 'ignore'],
    })

    ownHost(started.identity)
    started.stdin?.end('frame')
    const isReceived = await until(() => existsSync(received), KILL_GRACE_MS)

    // Assert
    expect({ isReceived, text: readFileSync(received, 'utf8'), state: probeProcess(started.identity) }).toStrictEqual({
      isReceived: true,
      text: 'frame',
      state: 'alive',
    })
  })

  it.for<[string, readonly unknown[], string]>([
    ['an output pipe, whose reader no caller gets', ['ignore', 'pipe', 'ignore'], OUTPUT_REFUSAL('stdout')],
    [
      'an inherited slot',
      ['inherit', 'ignore', 'ignore'],
      "The stdin slot of a detached start takes 'pipe', 'ignore' or a descriptor from 0 to 2147483647.",
    ],
    [
      'a fourth slot',
      ['ignore', 'ignore', 'ignore', 'ignore'],
      'A detached start takes exactly three stdio slots: stdin, stdout and stderr.',
    ],
    // Node makes a pipe of a negative number, and of a missing slot, for slots 0 to 2
    ['a negative descriptor', ['ignore', -1, 'ignore'], OUTPUT_REFUSAL('stdout')],
    // a hole on purpose: Array.prototype.every skips it, and spreading the array turns it into undefined
    ['a missing output slot', ['ignore', , 'ignore'], OUTPUT_REFUSAL('stdout')],
  ])('should refuse a stdio with %s before starting anything', async ([, stdio, message]) => {
    // Arrange - a host that would run on, owned should it start; every spawn, and on Windows every create, counted
    const root = await fixtureRoot()
    const host = join(root, 'host.mjs')
    writeFileSync(host, SLEEPER)
    vi.mocked(spawn).mockClear()
    let creates = 0

    if (isWindows) {
      const real = win32()

      onTestFinished(
        replaceWin32Calls({
          CreateProcessW: (...args) => {
            creates += 1

            return real.CreateProcessW(...args)
          },
        })
      )
    }

    // Act
    const refusal = await startDetached({
      program: process.execPath,
      args: [host],
      cwd: root,
      env: process.env,
      stdio: stdio as unknown as IDetachedLaunch['stdio'],
    }).then(
      (started) => {
        ownHost(started.identity)

        return null
      },
      (error: unknown) => error
    )

    // Assert
    expect({ refusal, spawns: vi.mocked(spawn).mock.calls.length, creates }).toStrictEqual({
      refusal: expect.objectContaining({ code: 'VALIDATION_ERROR', message }) as unknown,
      spawns: 0,
      creates: 0,
    })
  })
})

// A POSIX row as `ps` lists a process; the start is a complete C-locale token.
const ENTRY: IProcessEntry = { pid: 4242, ppid: 1, pgid: 4242, isZombie: false, start: 'Mon Dec  7 09:00:00 2026' }

describe('[detached] spawnedIdentity', () => {
  it.for<[string, ProcessInspection, string]>([
    ['an exited one not yet reaped', { kind: 'present', entry: { ...ENTRY, isZombie: true } }, 'exited before'],
    ['an absent one', { kind: 'absent' }, 'exited before'],
    ['one that cannot be read', { kind: 'unreadable', reason: 'ps could not run' }, 'could not be read: ps could not'],
  ])('should refuse to hand back %s', ([, inspection, message]) => {
    // Act
    const reading = (): IProcessIdentity => spawnedIdentity('host', inspection)

    // Assert
    expect(reading).toThrow(
      expect.objectContaining({ code: 'INTERNAL_ERROR', message: expect.stringContaining(message) })
    )
  })

  it('should hand back the identity of a running process', () => {
    // Act
    const identity = spawnedIdentity('host', { kind: 'present', entry: ENTRY })

    // Assert
    expect(identity).toStrictEqual({ pid: 4242, start: 'Mon Dec  7 09:00:00 2026' })
  })
})

describe.skipIf(!isWindows)('[detached] Windows Jobs', () => {
  it.for([
    ['nothing else ran in its starter', ''],
    ["a regular spawn has put its starter in libuv's own Job", 'after-spawn'],
  ])(
    'should leave a Job that allows breakaway and outlive it, where the ordinary way dies with it, when %s',
    async ([, how]) => {
      // Arrange - a Job of the test's own that allows breakaway and ends its members once its handle closes; the
      // starter is put in it before it starts anything, then starts the host the ordinary way and detached
      const api = win32()
      const root = await fixtureRoot()
      const host = join(root, 'host.mjs')
      writeFileSync(host, SLEEPER)
      const job = testJob(api, JOB_OBJECT_LIMIT_BREAKAWAY_OK)
      const { started, identity, starterExited } = await startFromJob(api, job.job, host, how ?? '')
      const { isInTestJob, isInAnyJob } = jobMembership(api, job.job, identity.pid)

      // Act
      job.close()
      await starterExited
      const isOrdinaryEnded = await until(() => isEnded(started.ordinary), KILL_GRACE_MS)

      // Assert
      expect({
        isInTestJob,
        isInJob: started.isInJob,
        isOrdinaryEnded,
        state: probeProcess(identity),
      }).toStrictEqual({
        isInTestJob: false,
        isInJob: isInAnyJob,
        isOrdinaryEnded: true,
        state: 'alive',
      })
    }
  )

  it('should start a program inside a Job that allows no breakaway, never asking to leave it, so it ends with that Job', async () => {
    // Arrange - the starter's own Job allows no breakaway, where asking for it would fail the create
    const api = win32()
    const root = await fixtureRoot()
    const host = join(root, 'host.mjs')
    writeFileSync(host, SLEEPER)
    const job = testJob(api, 0)
    const { started, identity, starterExited } = await startFromJob(api, job.job, host, '')
    const { isInTestJob } = jobMembership(api, job.job, identity.pid)

    // Act
    job.close()
    await starterExited
    const isDetachedEnded = await until(() => isEnded(identity), KILL_GRACE_MS)
    const isOrdinaryEnded = await until(() => isEnded(started.ordinary), KILL_GRACE_MS)

    // Assert
    expect({ isInTestJob, isInJob: started.isInJob, isDetachedEnded, isOrdinaryEnded }).toStrictEqual({
      isInTestJob: true,
      isInJob: true,
      isDetachedEnded: true,
      isOrdinaryEnded: true,
    })
  })

  it('should start a program inside the Job of a tree of the kit, which allows no breakaway, so it ends with the tree', async () => {
    // Arrange - the starter leads an owned tree, whose Job is recorded as the kit creates it, and starts the host the
    // ordinary way and detached
    const api = win32()
    const root = await fixtureRoot()
    const host = join(root, 'host.mjs')
    writeFileSync(host, SLEEPER)
    let treeJob = 0

    onTestFinished(
      replaceWin32Calls({
        CreateJobObjectW: (attributes, name) => {
          treeJob = api.CreateJobObjectW(attributes, name)

          return treeJob
        },
      })
    )

    const group = spawnGroup(
      {
        program: process.execPath,
        args: [kitChild, 'detached', host],
        cwd: root,
        env: process.env,
        stdio: ['pipe', 'pipe', 'inherit'],
        timeoutMs: null,
        killGraceMs: KILL_GRACE_MS,
      },
      new AbortController().signal
    )

    onTestFinished(async () => {
      group.stop('release')
      await group.closed
    })

    const answer = answerOf(group.child as { stdout: Readable } & NodeJS.EventEmitter)
    group.child.stdin?.write('go\n')
    const started = await answer
    const identity = ownStarted(started)

    // A null Job handle would ask about any Job, not the tree's
    if (treeJob === 0) {
      throw new Error('The kit created no Job for the tree.')
    }

    const { isInTestJob: isInTreeJob } = jobMembership(api, treeJob, identity.pid)

    // Act
    group.stop('release')
    const exit = await group.closed

    // Assert - the call settles once the Job holds no process, and nothing the tree started could leave it
    expect({
      isInTreeJob,
      isInJob: started.isInJob,
      stopReason: exit.stopReason,
      isOrdinaryEnded: isEnded(started.ordinary),
      isDetachedEnded: isEnded(identity),
    }).toStrictEqual({
      isInTreeJob: true,
      isInJob: true,
      stopReason: 'release',
      isOrdinaryEnded: true,
      isDetachedEnded: true,
    })
  })

  it.for<[string, (real: IWin32) => Partial<IWin32>, string]>([
    [
      'whether it is in a Job',
      (real) => ({
        IsProcessInJob: (process, job, result) =>
          process === real.GetCurrentProcess() ? 0 : real.IsProcessInJob(process, job, result),
      }),
      'IsProcessInJob failed',
    ],
    [
      'the limits of the Job it is in',
      (real) => ({
        IsProcessInJob: (process, job, result) => {
          if (process !== real.GetCurrentProcess()) {
            return real.IsProcessInJob(process, job, result)
          }

          result[0] = 1

          return 1
        },
        QueryJobObjectLimits: () => 0,
      }),
      'QueryInformationJobObject failed',
    ],
  ])('should create no program when this process cannot read %s', async ([, failing, message]) => {
    // Arrange - the read of this process's own Job fails through the seam, which Windows gives on no valid handle a
    // test can arrange; every create is counted
    const root = await fixtureRoot()
    const host = join(root, 'host.mjs')
    writeFileSync(host, SLEEPER)
    const real = win32()
    let creates = 0

    onTestFinished(
      replaceWin32Calls({
        ...failing(real),
        CreateProcessW: (...args) => {
          creates += 1

          return real.CreateProcessW(...args)
        },
      })
    )

    // Act
    const refusal = await startDetached({
      program: process.execPath,
      args: [host],
      cwd: root,
      env: process.env,
      stdio: ['ignore', 'ignore', 'ignore'],
    }).then(
      (started) => {
        ownHost(started.identity)

        return null
      },
      (error: unknown) => error
    )

    // Assert
    expect({ refusal, creates }).toStrictEqual({
      refusal: expect.objectContaining({ message: expect.stringContaining(message) }) as unknown,
      creates: 0,
    })
  })

  it.for<[string, (real: IWin32, created: () => number) => Partial<IWin32>, RegExp]>([
    [
      'its identity cannot be read',
      () => ({ GetProcessTimes: () => 0 }),
      /but GetProcessTimes failed with Windows error \d+; it was ended\.$/u,
    ],
    [
      'whether it is in a Job cannot be read',
      (real, created) => ({
        IsProcessInJob: (process, job, result) =>
          process === created() ? 0 : real.IsProcessInJob(process, job, result),
      }),
      /but IsProcessInJob failed with Windows error \d+; it was ended\.$/u,
    ],
    [
      'its identity cannot be read and the wait does not see its end',
      (real, created) => ({
        GetProcessTimes: () => 0,
        WaitForSingleObject: (handle, ms) => {
          const waited = real.WaitForSingleObject(handle, ms)

          return handle === created() ? WAIT_TIMEOUT : waited
        },
      }),
      new RegExp(
        `; it was told to end, which was not proven within ${KILL_GRACE_MS} ms \\(WaitForSingleObject returned ${WAIT_TIMEOUT}\\)\\.$`,
        'u'
      ),
    ],
  ])(
    'should end a program once through the handle its create returned when %s, and say it was ended only after a signalled wait',
    async ([, failing, message]) => {
      // Arrange - the failure through the seam, which Windows gives on no valid handle a test can arrange; the created
      // process handle, every termination and every wait recorded
      const root = await fixtureRoot()
      const host = join(root, 'host.mjs')
      writeFileSync(host, SLEEPER)
      const real = win32()
      let created = 0
      const terminations: number[] = []
      const waits: [number, number][] = []
      const failures = failing(real, () => created)
      const wait = failures.WaitForSingleObject ?? real.WaitForSingleObject

      const restore = replaceWin32Calls({
        ...failures,
        CreateProcessW: (...args) => {
          const isCreated = real.CreateProcessW(...args)
          created = (args[9] as IProcessInformation).hProcess

          return isCreated
        },
        TerminateProcess: (process, code) => {
          terminations.push(process)

          return real.TerminateProcess(process, code)
        },
        WaitForSingleObject: (handle, ms) => {
          waits.push([handle, ms])

          return wait(handle, ms)
        },
      })

      onTestFinished(restore)

      // Act
      const refusal = await startDetached({
        program: process.execPath,
        args: [host],
        cwd: root,
        env: process.env,
        stdio: ['ignore', 'ignore', 'ignore'],
      }).then(
        (started) => {
          ownHost(started.identity)

          return null
        },
        (error: unknown) => error
      )

      restore()
      const inspection = inspectProcess(Number(/as process (\d+)/u.exec(errorMessage(refusal))?.[1]))

      // Assert - no wait here: the program had ended before the start said anything
      expect({
        refusal,
        terminations,
        waits,
        isEnded: inspection.kind === 'absent' || (inspection.kind === 'present' && inspection.entry.isZombie),
      }).toStrictEqual({
        refusal: expect.objectContaining({
          code: 'INTERNAL_ERROR',
          message: expect.stringMatching(message) as unknown,
        }) as unknown,
        terminations: [created],
        waits: [[created, KILL_GRACE_MS]],
        isEnded: true,
      })
    }
  )
})
