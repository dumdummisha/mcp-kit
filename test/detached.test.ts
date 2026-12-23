import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'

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
  type IWin32,
  JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
  JOB_OBJECT_LIMIT_BREAKAWAY_OK,
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  PROCESS_QUERY_LIMITED_INFORMATION,
  PROCESS_TERMINATE,
  replaceWin32Calls,
  win32,
} from '../src/win32.js'

const isWindows = process.platform === 'win32'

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

// The first JSON line the kit child writes.
const answerOf = async (stdout: Readable): Promise<IStarted> => {
  const [chunk] = (await once(stdout, 'data')) as [Buffer]

  return JSON.parse(chunk.toString()) as IStarted
}

// Takes ownership of every host the kit child started, before anything is asserted, and gives the detached one's
// identity; a refusal fails the case once nothing is left to own.
const ownStarted = (started: IStarted): IProcessIdentity => {
  for (const identity of [started.identity, started.ordinary]) {
    if (identity !== undefined && identity !== null) {
      ownHost(identity)
    }
  }

  if (started.identity === undefined) {
    throw new Error(`The kit child started no detached host: ${started.error ?? JSON.stringify(started)}`)
  }

  return started.identity
}

const isEnded = (identity: IProcessIdentity | null | undefined): boolean =>
  identity !== null && identity !== undefined && probeProcess(identity) === 'gone'

// Whether the process is in the Job, checked against that Job's own handle, and whether it is in any Job at all.
const jobMembership = (api: IWin32, job: number, pid: number): { isInTestJob: boolean; isInAnyJob: boolean } => {
  const handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
  const inTestJob = [1]
  const inAnyJob = [0]
  api.IsProcessInJob(handle, job, inTestJob)
  api.IsProcessInJob(handle, 0, inAnyJob)
  api.CloseHandle(handle)

  return { isInTestJob: inTestJob[0] !== 0, isInAnyJob: inAnyJob[0] !== 0 }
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

  it.for<[string, readonly unknown[]]>([
    ['an output pipe, whose reader no caller gets', ['ignore', 'pipe', 'ignore']],
    ['an inherited slot', ['inherit', 'ignore', 'ignore']],
    ['a fourth slot', ['ignore', 'ignore', 'ignore', 'ignore']],
  ])('should refuse a stdio with %s before starting anything', async ([, stdio]) => {
    // Arrange - a host that would run on, owned should it start
    const root = await fixtureRoot()
    const host = join(root, 'host.mjs')
    writeFileSync(host, SLEEPER)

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
    expect(refusal).toStrictEqual(
      expect.objectContaining({ code: 'VALIDATION_ERROR', message: expect.stringContaining('three stdio slots') })
    )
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
      // starter is put in it before it starts anything, then starts the host detached and the ordinary way
      const api = win32()
      const { default: koffi } = await import('koffi')

      const assign = koffi
        .load('kernel32.dll')
        .func('__stdcall', 'AssignProcessToJobObject', 'int', ['intptr_t', 'intptr_t']) as (
        job: number,
        process: number
      ) => number

      const root = await fixtureRoot()
      const host = join(root, 'host.mjs')
      writeFileSync(host, SLEEPER)
      const job = api.CreateJobObjectW(null, null)
      let isJobOpen = true

      onTestFinished(() => {
        if (isJobOpen) {
          api.CloseHandle(job)
        }
      })

      api.SetInformationJobObject(
        job,
        JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
        { BasicLimitInformation: { LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK } },
        api.sizes.extendedLimit
      )

      const starter = spawn(process.execPath, [kitChild, 'detached', host, how ?? ''], {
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
      const isAssigned = assign(job, handle) !== 0
      api.CloseHandle(handle)
      const answer = answerOf(starter.stdout)
      starter.stdin.write('go\n')
      const started = await answer
      const identity = ownStarted(started)
      const { isInTestJob, isInAnyJob } = jobMembership(api, job, identity.pid)

      // Act
      api.CloseHandle(job)
      isJobOpen = false
      await starterExited
      const isOrdinaryEnded = await until(() => isEnded(started.ordinary), KILL_GRACE_MS)

      // Assert
      expect({
        isAssigned,
        isInTestJob,
        isInJob: started.isInJob,
        isOrdinaryEnded,
        state: probeProcess(identity),
      }).toStrictEqual({
        isAssigned: true,
        isInTestJob: false,
        isInJob: isInAnyJob,
        isOrdinaryEnded: true,
        state: 'alive',
      })
    }
  )

  it('should leave a tree of the kit, whose Job is then proven empty while the program runs on', async () => {
    // Arrange - the starter leads an owned tree, whose Job allows breakaway, and starts the host detached and the
    // ordinary way
    const root = await fixtureRoot()
    const host = join(root, 'host.mjs')
    writeFileSync(host, SLEEPER)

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

    const answer = answerOf(group.child.stdout as Readable)
    group.child.stdin?.write('go\n')
    const started = await answer
    const identity = ownStarted(started)

    // Act
    group.stop('release')
    const exit = await group.closed

    // Assert - an empty Job proves that no member is left, not that a program which left it has stopped
    expect({
      stopReason: exit.stopReason,
      isOrdinaryEnded: isEnded(started.ordinary),
      state: probeProcess(identity),
    }).toStrictEqual({ stopReason: 'release', isOrdinaryEnded: true, state: 'alive' })
  })

  it('should end a program whose identity cannot be read, once, and say it was ended only once that is proven', async () => {
    // Arrange - the identity read fails through the seam; the host would run on
    const root = await fixtureRoot()
    const host = join(root, 'host.mjs')
    writeFileSync(host, SLEEPER)
    const restore = replaceWin32Calls({ GetProcessTimes: () => 0 })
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

    // Assert - no wait here: the start itself proved the end before it said so
    expect({
      refusal,
      isEnded: inspection.kind === 'absent' || (inspection.kind === 'present' && inspection.entry.isZombie),
    }).toStrictEqual({
      refusal: expect.objectContaining({
        code: 'INTERNAL_ERROR',
        message: expect.stringMatching(
          /but GetProcessTimes failed with Windows error \d+; it was ended\.$/u
        ) as unknown,
      }) as unknown,
      isEnded: true,
    })
  })
})
