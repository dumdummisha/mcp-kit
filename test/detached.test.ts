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

import { startDetached } from '../src/detached.js'
import { sleep } from '../src/format.js'
import { GROUP_POLL_MS, KILL_GRACE_MS, spawnGroup } from '../src/process-group.js'
import { endProcess, type IProcessIdentity, probeProcess } from '../src/process-identity.js'
import {
  JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  PROCESS_QUERY_LIMITED_INFORMATION,
  PROCESS_TERMINATE,
  win32,
} from '../src/win32.js'

const isWindows = process.platform === 'win32'

// A Job limit and an access right the kit itself never uses (winnt.h): a Job whose members may start processes outside
// it, and the right AssignProcessToJobObject needs.
const JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x800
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

// The first JSON line the kit child writes.
const answerOf = async (stdout: Readable): Promise<{ identity?: IProcessIdentity; error?: string }> => {
  const [chunk] = (await once(stdout, 'data')) as [Buffer]

  return JSON.parse(chunk.toString()) as { identity?: IProcessIdentity; error?: string }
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
})

describe.skipIf(!isWindows)('[detached] Windows Jobs', () => {
  it('should refuse to start a program from inside a Job that allows no breakaway, such as a tree of the kit', async () => {
    // Arrange - the starter runs inside an owned tree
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

    // Act
    group.child.stdin?.write('go\n')

    // Assert
    expect(await answer).toStrictEqual({ error: expect.stringContaining('allows no breakaway') as unknown })
  })

  it('should start a program outside a Job that allows breakaway, so that it outlives the Job', async () => {
    // Arrange - a Job of the test's own that allows breakaway and ends its members once its handle closes; the starter
    // is put in it before it starts anything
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

    const starter = spawn(process.execPath, [kitChild, 'detached', host], {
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
    const { identity } = await answer

    if (identity === undefined) {
      throw new Error('the starter reported no identity')
    }

    ownHost(identity)

    // Act - closing the Job ends the starter
    api.CloseHandle(job)
    isJobOpen = false
    await starterExited

    // Assert
    const hostHandle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, identity.pid)
    const inJob = [1]
    api.IsProcessInJob(hostHandle, 0, inJob)
    api.CloseHandle(hostHandle)

    expect({ isAssigned, state: probeProcess(identity), isHostInJob: inJob[0] !== 0 }).toStrictEqual({
      isAssigned: true,
      state: 'alive',
      isHostInJob: false,
    })
  })
})
