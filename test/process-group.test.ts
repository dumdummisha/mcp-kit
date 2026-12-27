import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { type Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { promiseHooks } from 'node:v8'

import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'

import { errorMessage, hasErrorCode } from '../src/errors.js'
import { sleep } from '../src/format.js'
import { launchGated } from '../src/gated-launch.js'
import {
  confirmGroupEnded,
  GROUP_POLL_MS,
  type IGroupProcess,
  type IGroupSpawn,
  KILL_GRACE_MS,
  spawnGroup,
  type StopReason,
  terminateGroup,
  within,
} from '../src/process-group.js'
import {
  describeProcess,
  endProcess,
  inspectProcess,
  type IProcessIdentity,
  probeProcess,
} from '../src/process-identity.js'
import {
  isProcessRunning,
  killRecorded,
  recordedPid,
  recordPidSource,
  writeDeafScript,
} from '../src/testing/process-fixture.js'
import {
  type IProcessInformation,
  type IWin32,
  replaceWin32Calls,
  SYNCHRONIZE,
  WAIT_FAILED,
  WAIT_OBJECT_0,
  WAIT_TIMEOUT,
  win32,
} from '../src/win32.js'
import { type WindowsChild } from '../src/windows-launch.js'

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

// A leader that starts the deaf script in the background and exits once that child has recorded its pid. On Windows
// the child is detached: Node puts a child that is not into a kill-on-close Job of its own, which would end it with the
// leader whatever the kit did, while a detached one stays in the leader's Job alone. On POSIX detached would start a
// group of its own, outside the leader's.
const writeLeaderScript = (leader: string, script: string, pidFile: string): void => {
  writeFileSync(
    leader,
    [
      "import { spawn } from 'node:child_process'",
      "import { existsSync } from 'node:fs'",
      `spawn(process.execPath, [${JSON.stringify(script)}], { stdio: 'ignore', windowsHide: true, detached: ${String(isWindows)} }).unref()`,
      `const ready = setInterval(() => existsSync(${JSON.stringify(pidFile)}) && clearInterval(ready), 10)`,
    ].join('\n')
  )
}

// A group the test owns: the teardown stops it and waits for its call to settle, however the case ended.
const ownedGroup = (spawned: Omit<IGroupSpawn, 'cwd' | 'env'> & { cwd: string }): IGroupProcess => {
  const group = spawnGroup({ env: process.env, ...spawned }, new AbortController().signal)

  onTestFinished(async () => {
    group.stop('release')
    await group.closed.catch(() => undefined)
  })

  return group
}

const SLEEPER = { program: process.execPath, args: ['-e', 'setInterval(() => undefined, 1000)'] }

describe('[process-group] spawnGroup', () => {
  it('should end the group once its leader exits, so a background child does not outlive it', async () => {
    // Arrange - a leader that starts a deaf child in the background, as Node starts any child, and exits once that
    // child has recorded its pid
    const root = await fixtureRoot()
    const pidFile = join(root, 'pid')
    const script = join(root, 'deaf.mjs')
    const leader = join(root, 'leader.mjs')
    writeDeafScript(script, pidFile)
    writeLeaderScript(leader, script, pidFile)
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

  it('should destroy the stdin of an exited program and drain the output nobody reads', async () => {
    // Arrange - a program that writes and exits without reading its stdin, which the caller never ends nor reads
    const root = await fixtureRoot()

    const group = ownedGroup({
      program: process.execPath,
      args: ['-e', "process.stdout.write('unread')"],
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeoutMs: LONG_TIMEOUT_MS,
      killGraceMs: TEST_GRACE_MS,
    })

    let isStdinDestroyedAtExit: boolean | undefined
    let isStdoutEnded = false
    group.child.once('exit', () => (isStdinDestroyedAtExit = group.child.stdin?.destroyed))
    group.child.stdout?.once('end', () => (isStdoutEnded = true))

    // Act
    const exit = await group.closed

    // Assert
    expect({ exit, isStdinDestroyedAtExit, isStdoutEnded }).toStrictEqual({
      exit: { code: 0, signalName: null, stopReason: null },
      isStdinDestroyedAtExit: true,
      isStdoutEnded: true,
    })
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

// The handles this process holds (GetProcessHandleCount), read through Koffi directly: the kit binds no call it does
// not use itself.
const handleCounter = async (): Promise<() => number> => {
  const { default: koffi } = await import('koffi')

  const count = koffi
    .load('kernel32.dll')
    .func('__stdcall', 'GetProcessHandleCount', 'int', ['intptr_t', koffi.out(koffi.pointer('uint32_t'))]) as (
    process: number,
    count: number[]
  ) => number

  return () => {
    const handles = [0]
    count(win32().GetCurrentProcess(), handles)

    return handles[0] ?? 0
  }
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

const identityOf = (group: IGroupProcess): IProcessIdentity => ({
  pid: group.child.pid ?? 0,
  start: (group.child as WindowsChild).start,
})

// Ends a process the case may leave behind when it fails, through its verified identity.
const endLeftover = (identity: IProcessIdentity): void => {
  onTestFinished(async () => {
    if (probeProcess(identity) !== 'gone') {
      await endProcess(identity, KILL_GRACE_MS)
    }
  })
}

// The kit's Win32 calls on the handles of the next tree it creates, counted through the seam: its Job's terminations and
// closes, its leader's terminations and closes, and any close of the null handle, which only a second retirement of a
// tree would make. The case's own replacements go in here too, since a later seam replaces an earlier one whole.
const countTreeCalls = (
  replacements: (real: IWin32) => Partial<IWin32> = () => ({})
): Readonly<Record<'job' | 'leader', { terminations: number; closes: number }>> & {
  readonly nullCloses: () => number
} => {
  const real = win32()
  const handles = { job: -1, leader: -1 }
  const counts = { job: { terminations: 0, closes: 0 }, leader: { terminations: 0, closes: 0 } }
  let nullCloses = 0

  onTestFinished(
    replaceWin32Calls({
      CreateJobObjectW: (attributes, name) => {
        handles.job = real.CreateJobObjectW(attributes, name)

        return handles.job
      },
      CreateProcessW: (...args) => {
        const isCreated = real.CreateProcessW(...args)
        handles.leader = (args[9] as IProcessInformation).hProcess

        return isCreated
      },
      TerminateJobObject: (job, code) => {
        counts.job.terminations += job === handles.job ? 1 : 0

        return real.TerminateJobObject(job, code)
      },
      TerminateProcess: (process, code) => {
        counts.leader.terminations += process === handles.leader ? 1 : 0

        return real.TerminateProcess(process, code)
      },
      CloseHandle: (handle) => {
        counts.job.closes += handle === handles.job ? 1 : 0
        counts.leader.closes += handle === handles.leader ? 1 : 0
        nullCloses += handle === 0 ? 1 : 0

        return real.CloseHandle(handle)
      },
      ...replacements(real),
    })
  )

  return { ...counts, nullCloses: () => nullCloses }
}

// A leader's termination that returns only once the leader has ended (bounded by the kit's grace), so the end that
// follows finds its Job empty at its first look and records the exit itself, inside the call that started the end.
const endingLeaderAtOnce = (real: IWin32): Partial<IWin32> => ({
  TerminateProcess: (process, code) => {
    const isTerminated = real.TerminateProcess(process, code)
    real.WaitForSingleObject(process, KILL_GRACE_MS)

    return isTerminated
  },
})

const KIT_CHILD = fileURLToPath(new URL('fixtures/kit-child.ts', import.meta.url))

// The one JSON line a kit child writes; fails when the child's output closes without one.
const answerOf = async (child: { stdout: Readable } & NodeJS.EventEmitter): Promise<unknown> => {
  const line = once(createInterface({ input: child.stdout }), 'line') as Promise<[string]>

  const closed = once(child, 'close').then((): never => {
    throw new Error('The kit child closed its output without an answer.')
  })

  const [text] = await Promise.race([line, closed])

  return JSON.parse(text) as unknown
}

// Failed launches made in the handle-leak case: enough that a launch leaking even one handle shows above a stray
// handle Node's own threads may open meanwhile, while each of the leaks it guards against holds two (the process and
// its thread).
const LEAK_LAUNCHES = 10

// Git for Windows' bash, found through the install git runs from: `git --exec-path` names <install>/<platform>/libexec/
// git-core, whose install holds bin/bash.exe. Never a bash found on PATH, which can be WSL's launcher. Null when no git
// runs or that install has no bin/bash.exe, as when Git for Windows is not installed.
const gitForWindowsBash = (): string | null => {
  let gitCore: string

  try {
    gitCore = execFileSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true }).trim()
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) {
      return null
    }

    throw error
  }

  const bash = join(gitCore, '..', '..', '..', 'bin', 'bash.exe')

  return existsSync(bash) ? bash : null
}

// A Windows path as one word of a bash script: with forward slashes, which Git for Windows' bash takes as they are, and
// quoted.
const bashWord = (path: string): string => `'${path.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`

describe.skipIf(!isWindows)('[process-group] Windows trees', () => {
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

  it('should refuse to end a pid it did not start, since a pid names no Job', async () => {
    // Act
    const ending = terminateGroup(process.pid, TEST_GRACE_MS, () => undefined)

    // Assert
    await expect(ending).rejects.toMatchObject({ code: 'INTERNAL_ERROR' })
  })

  it('should leave running the detached child of a leader it did not start, the control for the cases that end one', async () => {
    // Arrange - the leader started by Node, unowned
    const root = await fixtureRoot()
    const pidFile = join(root, 'pid')
    const script = join(root, 'deaf.mjs')
    const leader = join(root, 'leader.mjs')
    writeDeafScript(script, pidFile)
    writeLeaderScript(leader, script, pidFile)
    onTestFinished(async () => killRecorded(pidFile))
    const control = spawn(process.execPath, [leader], { stdio: 'ignore', windowsHide: true })
    const controlExited = once(control, 'exit')

    // Act
    const pid = await recordedPid(pidFile, controlExited)
    await controlExited

    // Assert
    expect(isProcessRunning(pid)).toBe(true)
  })

  it('should end the whole tree, the background child included, when the call is aborted', async () => {
    // Arrange - a leader whose detached child records its pid, both deaf to everything but the end of their Job
    const root = await fixtureRoot()
    const pidFile = join(root, 'pid')
    const script = join(root, 'deaf.mjs')
    const leader = join(root, 'leader.mjs')
    writeDeafScript(script, pidFile)

    writeFileSync(
      leader,
      [
        "import { spawn } from 'node:child_process'",
        `spawn(process.execPath, [${JSON.stringify(script)}], { stdio: 'ignore', windowsHide: true, detached: true })`,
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

  it("should end a background child of Git for Windows' bash, which asks to leave any Job that allows it, with the tree", async ({
    skip,
  }) => {
    // Arrange - bash leads the tree, starts a deaf Node child in the background, which records its Windows pid, and
    // waits for it; a POSIX-emulation runtime starts every program asking to leave its Job when the Job allows that
    const bash = gitForWindowsBash()

    if (bash === null) {
      // GitHub's Windows runner supplies Git for Windows, so a green CI job means this case ran
      if (process.env.GITHUB_ACTIONS === 'true') {
        throw new Error(
          "Git for Windows' bin/bash.exe was not found through git --exec-path; the Windows CI job is expected to " +
            'supply Git for Windows, so this case must run there.'
        )
      }

      return skip('Git for Windows is not installed: no git runs, or its install has no bin/bash.exe')
    }

    const root = await fixtureRoot()
    const pidFile = join(root, 'pid')
    const script = join(root, 'deaf.mjs')
    const leader = join(root, 'leader.sh')
    writeDeafScript(script, pidFile)
    writeFileSync(leader, `${bashWord(process.execPath)} ${bashWord(script)} &\nwait\n`)

    const group = ownedGroup({
      program: bash,
      args: [leader.replaceAll('\\', '/')],
      cwd: root,
      stdio: ['ignore', 'ignore', 'inherit'],
      timeoutMs: null,
      killGraceMs: TEST_GRACE_MS,
    })

    const background = describeProcess(await recordedPid(pidFile, group.closed))

    if (background === null) {
      throw new Error('The background child exited before its identity could be read.')
    }

    endLeftover(background)
    const stateBeforeStop = probeProcess(background)

    // Act
    group.stop('abort')
    const exit = await group.closed

    // Assert
    expect({ stateBeforeStop, exit, state: probeProcess(background) }).toStrictEqual({
      stateBeforeStop: 'alive',
      exit: { code: null, signalName: 'SIGKILL', stopReason: 'abort' },
      state: 'gone',
    })
  })

  it('should let a tree ended directly through terminateGroup settle its own call with that end', async () => {
    // Arrange
    const root = await fixtureRoot()

    const group = ownedGroup({
      ...SLEEPER,
      cwd: root,
      stdio: 'ignore',
      timeoutMs: null,
      killGraceMs: TEST_GRACE_MS,
    })

    await once(group.child, 'spawn')
    let isGone = false

    // Act
    await terminateGroup(group.child.pid ?? 0, TEST_GRACE_MS, () => (isGone = true))
    const exit = await group.closed

    // Assert
    expect({ isGone, exit }).toStrictEqual({
      isGone: true,
      exit: { code: null, signalName: 'SIGKILL', stopReason: null },
    })
  })

  it('should end a tree once when its released gated leader exits between polls and the tree is ended before the next', async () => {
    // Arrange - the leader's end is hidden from the kit's watch until the tree is ended, so the end finds the Job empty at
    // once and records the exit itself, which the gate answers by ending the tree too
    const root = await fixtureRoot()
    const pidFile = join(root, 'pid')
    const real = win32()
    let isHidden = true

    const calls = countTreeCalls(() => ({
      WaitForSingleObject: (handle, ms) => (isHidden ? WAIT_TIMEOUT : real.WaitForSingleObject(handle, ms)),
    }))

    const gated = await launchGated(
      {
        program: process.execPath,
        args: ['--input-type=module', '-e', recordPidSource(pidFile)],
        cwd: root,
        env: process.env,
      },
      new AbortController().signal
    )

    onTestFinished(() => gated.abort().catch(() => undefined))
    gated.release()
    const pid = await recordedPid(pidFile, new Promise<never>(() => undefined))
    const handle = real.OpenProcess(SYNCHRONIZE, 0, pid)
    onTestFinished(() => {
      real.CloseHandle(handle)
    })
    await until(() => real.WaitForSingleObject(handle, 0) === WAIT_OBJECT_0, KILL_GRACE_MS)

    // Act
    isHidden = false
    await terminateGroup(pid, TEST_GRACE_MS, () => undefined)
    await gated.abort()

    // Assert
    expect({ ...calls, nullCloses: calls.nullCloses() }).toStrictEqual({
      job: { terminations: 1, closes: 1 },
      leader: { terminations: 1, closes: 1 },
      nullCloses: 0,
    })
  })

  it("should give a tree one termination when kill() is followed by the leader's exit and the end it starts", async () => {
    // Arrange
    const root = await fixtureRoot()
    const calls = countTreeCalls()

    const group = ownedGroup({
      ...SLEEPER,
      cwd: root,
      stdio: 'ignore',
      timeoutMs: null,
      killGraceMs: TEST_GRACE_MS,
    })

    await once(group.child, 'spawn')

    // Act
    const isKilled = group.child.kill()
    const exit = await group.closed

    // Assert
    expect({ isKilled, exit, ...calls, nullCloses: calls.nullCloses() }).toStrictEqual({
      isKilled: true,
      exit: { code: null, signalName: 'SIGKILL', stopReason: null },
      job: { terminations: 1, closes: 1 },
      leader: { terminations: 1, closes: 1 },
      nullCloses: 0,
    })
  })

  it("should retire a tree and answer each waiter on its own when the first waiter's callback throws", async () => {
    // Arrange - the Job reads as holding a process until both waiters have joined its end
    const root = await fixtureRoot()
    let isAccountingHeld = true

    const calls = countTreeCalls((real) => ({
      QueryInformationJobObject: (job, infoClass, info, length, returned) => {
        const isRead = real.QueryInformationJobObject(job, infoClass, info, length, returned)

        if (isAccountingHeld) {
          Object.assign(info, { ActiveProcesses: 1 })
        }

        return isRead
      },
    }))

    const group = ownedGroup({
      ...SLEEPER,
      cwd: root,
      stdio: 'ignore',
      timeoutMs: null,
      killGraceMs: TEST_GRACE_MS,
    })

    await once(group.child, 'spawn')
    const pid = group.child.pid ?? 0
    let isSecondGone = false

    // Act
    const waiting = Promise.allSettled([
      terminateGroup(pid, TEST_GRACE_MS, () => {
        throw new Error('the first waiter failed')
      }),
      terminateGroup(pid, TEST_GRACE_MS, () => (isSecondGone = true)),
    ])

    isAccountingHeld = false
    const [first, second] = await waiting

    const registration = await terminateGroup(pid, TEST_GRACE_MS, () => undefined).then(
      () => 'still registered',
      (error: unknown) => errorMessage(error)
    )

    await group.closed

    // Assert
    expect({ first, second, isSecondGone, registration, job: calls.job, leader: calls.leader }).toStrictEqual({
      first: { status: 'rejected', reason: new Error('the first waiter failed') },
      second: { status: 'fulfilled', value: undefined },
      isSecondGone: true,
      registration: expect.stringContaining('No process tree') as unknown,
      job: { terminations: 1, closes: 1 },
      leader: { terminations: 1, closes: 1 },
    })
  })

  it.for<[string, (real: IWin32) => Partial<IWin32>]>([
    ['a termination that fails', () => ({ TerminateProcess: () => 0, TerminateJobObject: () => 0 })],
    ['an accounting that cannot be read', () => ({ QueryInformationJobObject: () => 0 })],
    ['members left after the grace', () => ({ TerminateProcess: () => 1, TerminateJobObject: () => 1 })],
  ])('should retire the tree and close its Job, claiming no proof, after %s', async ([, failing]) => {
    // Arrange
    const root = await fixtureRoot()

    const group = ownedGroup({
      ...SLEEPER,
      cwd: root,
      stdio: 'ignore',
      timeoutMs: null,
      killGraceMs: TEST_GRACE_MS,
    })

    await once(group.child, 'spawn')
    const identity = identityOf(group)
    endLeftover(identity)
    const restore = replaceWin32Calls(failing(win32()))
    onTestFinished(restore)

    // Act
    group.stop('release')
    const failure = await group.closed.then(
      () => null,
      (error: unknown) => error
    )
    restore()
    const isGone = await until(() => probeProcess(identity) === 'gone', KILL_GRACE_MS)

    const registration = await terminateGroup(identity.pid, TEST_GRACE_MS, () => undefined).then(
      () => 'still registered',
      (error: unknown) => errorMessage(error)
    )

    // Assert
    expect({ failure, isGone, registration }).toStrictEqual({
      failure: expect.objectContaining({ code: 'INTERNAL_ERROR' }) as unknown,
      isGone: true,
      registration: expect.stringContaining('No process tree') as unknown,
    })
  })

  it('should keep the exit of a leader that ended on its own just before a timeout was acted on', async () => {
    // Arrange - the leader's end is hidden from the kit's watch until the timeout has been issued
    const root = await fixtureRoot()
    const pidFile = join(root, 'pid')
    const real = win32()
    let isHidden = true
    onTestFinished(
      replaceWin32Calls({
        WaitForSingleObject: (handle, ms) => (isHidden ? WAIT_TIMEOUT : real.WaitForSingleObject(handle, ms)),
      })
    )

    const group = ownedGroup({
      program: process.execPath,
      args: ['--input-type=module', '-e', `${recordPidSource(pidFile)}\nprocess.exitCode = 7`],
      cwd: root,
      stdio: 'ignore',
      timeoutMs: null,
      killGraceMs: TEST_GRACE_MS,
    })

    const pid = await recordedPid(pidFile, group.closed)
    const handle = real.OpenProcess(SYNCHRONIZE, 0, pid)
    onTestFinished(() => {
      real.CloseHandle(handle)
    })
    await until(() => real.WaitForSingleObject(handle, 0) === WAIT_OBJECT_0, KILL_GRACE_MS)

    // Act
    group.stop('timeout')
    isHidden = false
    const exit = await group.closed

    // Assert
    expect(exit).toStrictEqual({ code: 7, signalName: null, stopReason: null })
  })

  it('should record no timeout, and keep a later abort, when the timeout comes after the leader ended on its own', async () => {
    // Arrange - the leader's end is hidden from the kit's watch until the timeout and an abort have been issued
    const root = await fixtureRoot()
    const pidFile = join(root, 'pid')
    const real = win32()
    let isHidden = true
    onTestFinished(
      replaceWin32Calls({
        WaitForSingleObject: (handle, ms) => (isHidden ? WAIT_TIMEOUT : real.WaitForSingleObject(handle, ms)),
      })
    )

    const group = ownedGroup({
      program: process.execPath,
      args: ['--input-type=module', '-e', `${recordPidSource(pidFile)}\nprocess.exitCode = 7`],
      cwd: root,
      stdio: 'ignore',
      timeoutMs: null,
      killGraceMs: TEST_GRACE_MS,
    })

    let issuedAtExit: string | null = 'not read'
    group.child.once('exit', () => (issuedAtExit = group.issuedStop()))
    const pid = await recordedPid(pidFile, group.closed)
    const handle = real.OpenProcess(SYNCHRONIZE, 0, pid)
    onTestFinished(() => {
      real.CloseHandle(handle)
    })
    await until(() => real.WaitForSingleObject(handle, 0) === WAIT_OBJECT_0, KILL_GRACE_MS)

    // Act
    group.stop('timeout')
    group.stop('abort')
    isHidden = false
    const exit = await group.closed

    // Assert
    expect({ exit, issuedAtExit }).toStrictEqual({
      exit: { code: 7, signalName: null, stopReason: 'abort' },
      issuedAtExit: 'abort',
    })
  })

  it('should record no timeout for a leader that kill() ended before the timeout was acted on', async () => {
    // Arrange - the leader's end is hidden from the kit's watch until the timeout has been issued
    const root = await fixtureRoot()
    const real = win32()
    let isHidden = true
    onTestFinished(
      replaceWin32Calls({
        WaitForSingleObject: (handle, ms) => (isHidden ? WAIT_TIMEOUT : real.WaitForSingleObject(handle, ms)),
      })
    )

    const group = ownedGroup({
      ...SLEEPER,
      cwd: root,
      stdio: 'ignore',
      timeoutMs: null,
      killGraceMs: TEST_GRACE_MS,
    })

    let issuedAtExit: string | null = 'not read'
    group.child.once('exit', () => (issuedAtExit = group.issuedStop()))
    await once(group.child, 'spawn')

    // Act
    group.child.kill()
    group.stop('timeout')
    isHidden = false
    const exit = await group.closed

    // Assert
    expect({ exit, issuedAtExit }).toStrictEqual({
      exit: { code: null, signalName: 'SIGKILL', stopReason: null },
      issuedAtExit: null,
    })
  })

  it('should tell the exit of a leader its timeout ended only once the timeout is recorded, though its Job was empty at once', async () => {
    // Arrange - the timeout's own end records the exit, its Job empty at the first look; the exit listener stops the
    // tree again
    const root = await fixtureRoot()
    onTestFinished(replaceWin32Calls(endingLeaderAtOnce(win32())))

    const group = ownedGroup({
      ...SLEEPER,
      cwd: root,
      stdio: 'ignore',
      timeoutMs: null,
      killGraceMs: TEST_GRACE_MS,
    })

    const issuedAtExit: (StopReason | null)[] = []

    group.child.once('exit', () => {
      issuedAtExit.push(group.issuedStop())
      group.stop('abort')
      issuedAtExit.push(group.issuedStop())
    })

    await once(group.child, 'spawn')

    // Act
    group.stop('timeout')
    const exit = await group.closed

    // Assert
    expect({ exit, issuedAtExit }).toStrictEqual({
      exit: { code: null, signalName: 'SIGKILL', stopReason: 'timeout' },
      issuedAtExit: ['timeout', 'timeout'],
    })
  })

  it('should tell spawn before the exit of a tree killed right after spawnGroup returned', async () => {
    // Arrange - the kill's own end records the exit, its Job empty at the first look
    const root = await fixtureRoot()
    onTestFinished(replaceWin32Calls(endingLeaderAtOnce(win32())))

    const group = ownedGroup({
      ...SLEEPER,
      cwd: root,
      stdio: 'ignore',
      timeoutMs: null,
      killGraceMs: TEST_GRACE_MS,
    })

    const events: string[] = []
    group.child.once('spawn', () => events.push('spawn'))
    group.child.once('exit', () => events.push('exit'))

    // Act
    group.child.kill()
    const exit = await group.closed

    // Assert
    expect({ events, exit }).toStrictEqual({
      events: ['spawn', 'exit'],
      exit: { code: null, signalName: 'SIGKILL', stopReason: null },
    })
  })

  it("should prove each waiter's end and close the streams when an exit listener throws, which is reported as Node reports it", async () => {
    // Arrange - a host of its own, where the throw is an uncaught exception: two waiters join its tree's end while the
    // Job reads as holding a process and the leader's end is hidden from the watch, so the end's retirement records the
    // exit
    const host = spawn(process.execPath, [kitChild, 'throwing-exit'], {
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
    })

    const hostExited = once(host, 'exit')

    onTestFinished(async () => {
      host.kill()
      await hostExited
    })

    // Act
    const answer = await answerOf(host)

    // Assert
    expect(answer).toStrictEqual({
      waiters: ['proven', 'proven'],
      gone: [true, true],
      isClosed: true,
      exit: { code: null, signalName: 'SIGKILL', stopReason: null },
      uncaught: ['uncaughtException: the exit listener failed'],
    })
  })

  it('should fail the call, once its tree is ended, when the exit of its leader cannot be observed', async () => {
    // Arrange
    const root = await fixtureRoot()
    const restore = replaceWin32Calls({ WaitForSingleObject: () => WAIT_FAILED })
    onTestFinished(restore)

    const group = ownedGroup({
      ...SLEEPER,
      cwd: root,
      stdio: 'ignore',
      timeoutMs: null,
      killGraceMs: TEST_GRACE_MS,
    })

    await once(group.child, 'spawn')
    const identity = identityOf(group)
    endLeftover(identity)

    // Act - the end the call waits on is bounded by the grace, after one poll of the watch
    const outcome = group.closed.then(
      () => 'resolved',
      (error: unknown) => errorMessage(error)
    )

    const isSettled = await within(outcome, KILL_GRACE_MS)
    restore()
    const isGone = await until(() => probeProcess(identity) === 'gone', KILL_GRACE_MS)

    // Assert
    expect({ isSettled, outcome: await outcome, isGone }).toStrictEqual({
      isSettled: true,
      outcome: expect.stringContaining('WaitForSingleObject') as unknown,
      isGone: true,
    })
  })

  it.for<[string, number]>([
    ['a failed ResumeThread', 0xffff_ffff],
    ['a suspend count above 1, which leaves it suspended', 2],
    ['a thread that was not suspended', 0],
  ])('should fail the start and end the program when its resume meets %s', async ([, previous]) => {
    // Arrange - the created program's pid, taken from CreateProcessW's answer
    const root = await fixtureRoot()
    const real = win32()
    let created: IProcessInformation | undefined

    onTestFinished(
      replaceWin32Calls({
        CreateProcessW: (...args) => {
          const isCreated = real.CreateProcessW(...args)
          created = args[9] as IProcessInformation

          return isCreated
        },
        ResumeThread: () => previous,
      })
    )

    // Act
    const closed = ownedGroup({
      ...SLEEPER,
      cwd: root,
      stdio: 'ignore',
      timeoutMs: TEST_GRACE_MS,
      killGraceMs: TEST_GRACE_MS,
    }).closed
    const failure = await closed.then(
      () => null,
      (error: unknown) => errorMessage(error)
    )
    const pid = created?.dwProcessId ?? 0

    const isGone = await until(() => {
      const inspection = inspectProcess(pid)

      return inspection.kind === 'absent' || (inspection.kind === 'present' && inspection.entry.isZombie)
    }, KILL_GRACE_MS)

    // Assert
    expect({ failure, isGone }).toStrictEqual({
      failure: expect.stringContaining('could not be resumed') as unknown,
      isGone: true,
    })
  })

  it('should refuse a stdio descriptor past what a C int holds, whose low bits would name another one', async () => {
    // Arrange
    const root = await fixtureRoot()

    // Act
    const closed = ownedGroup({
      ...SLEEPER,
      cwd: root,
      stdio: ['ignore', 2 ** 32 + 1, 'ignore'],
      timeoutMs: TEST_GRACE_MS,
      killGraceMs: TEST_GRACE_MS,
    }).closed

    // Assert
    await expect(closed).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  })

  it.for<[string, 'pipe' | 'ignore']>([
    ['NUL for an ignored slot before it', 'ignore'],
    ['pipe for a slot before it', 'pipe'],
  ])(
    "should refuse a caller's descriptor closed before the launch, even where the launch's own %s takes its number",
    async ([, first]) => {
      // Arrange - the lowest free descriptor, closed again: the next descriptor this process opens takes its number
      const root = await fixtureRoot()
      const closedFd = openSync(join(root, 'output'), 'w')
      closeSync(closedFd)

      // Act
      const closed = ownedGroup({
        ...SLEEPER,
        cwd: root,
        stdio: [first, closedFd, 'ignore'],
        timeoutMs: TEST_GRACE_MS,
        killGraceMs: TEST_GRACE_MS,
      }).closed

      // Assert
      await expect(closed).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: `The stdio entry ${closedFd} names a descriptor this process does not have open.`,
      })
    }
  )

  it('should refuse a standard descriptor that names no handle rather than duplicate it', async () => {
    // Arrange - the C runtime gives -2 for an unattached standard descriptor, which DuplicateHandle would take as the
    // current thread
    const root = await fixtureRoot()
    const real = win32()
    onTestFinished(replaceWin32Calls({ uv_get_osfhandle: (fd) => (fd === 1 ? -2 : real.uv_get_osfhandle(fd)) }))

    // Act
    const closed = ownedGroup({
      ...SLEEPER,
      cwd: root,
      stdio: ['ignore', 1, 'ignore'],
      timeoutMs: TEST_GRACE_MS,
      killGraceMs: TEST_GRACE_MS,
    }).closed

    // Assert
    await expect(closed).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  })

  it('should hand Windows the attribute list and its arrays in memory no collection moves, freed after the list', async () => {
    // Arrange - every allocation the launch makes, and the order of its uses
    const root = await fixtureRoot()
    const real = win32()
    const allocated = new Set<unknown>()
    const events: string[] = []

    const track = (memory: unknown): unknown => {
      allocated.add(memory)

      return memory
    }

    onTestFinished(
      replaceWin32Calls({
        alloc: (bytes) => track(real.alloc(bytes)),
        allocHandles: (handles) => track(real.allocHandles(handles)),
        UpdateProcThreadAttribute: (list, flags, attribute, value, size, previous, returned) => {
          events.push(allocated.has(list) && allocated.has(value) ? 'update stable' : 'update movable')

          return real.UpdateProcThreadAttribute(list, flags, attribute, value, size, previous, returned)
        },
        DeleteProcThreadAttributeList: (list) => {
          events.push('delete')
          real.DeleteProcThreadAttributeList(list)
        },
        free: (memory) => {
          events.push(allocated.delete(memory) ? 'free' : 'free unknown')
          real.free(memory)
        },
      })
    )

    // Act
    const exit = await ownedGroup({
      program: process.execPath,
      args: ['-e', ''],
      cwd: root,
      stdio: 'ignore',
      timeoutMs: LONG_TIMEOUT_MS,
      killGraceMs: TEST_GRACE_MS,
    }).closed

    // Assert
    expect({ exit, events }).toStrictEqual({
      exit: { code: 0, signalName: null, stopReason: null },
      events: ['update stable', 'update stable', 'delete', 'free', 'free', 'free'],
    })
  })

  it('should leave no handle behind when a launch fails after it adopted its first pipe end', async () => {
    // Arrange - each launch's second pipe gets a file as its host end, which a socket refuses: the launch fails having
    // adopted the first pipe end and opened the others
    const root = await fixtureRoot()
    const file = join(root, 'not-a-pipe')
    writeFileSync(file, '')
    const real = win32()
    let pipes = 0

    onTestFinished(
      replaceWin32Calls({
        uv_pipe: (fds, readFlags, writeFlags) => {
          const status = real.uv_pipe(fds, readFlags, writeFlags)
          pipes += 1

          if (pipes % 3 === 2) {
            closeSync(fds[0] ?? -1)
            fds[0] = openSync(file, 'r')
          }

          return status
        },
      })
    )

    const count = await handleCounter()
    const before = count()

    // Act
    for (let launch = 0; launch < LEAK_LAUNCHES; launch += 1) {
      const closed = spawnGroup(
        {
          ...SLEEPER,
          cwd: root,
          env: process.env,
          stdio: 'pipe',
          timeoutMs: TEST_GRACE_MS,
          killGraceMs: TEST_GRACE_MS,
        },
        new AbortController().signal
      ).closed

      await expect(closed).rejects.toThrow()
    }

    // A destroyed socket closes its handle on a later turn of the event loop.
    await sleep(GROUP_POLL_MS)
    const after = count()

    // Assert
    expect(after - before).toBeLessThan(LEAK_LAUNCHES)
  })
})
