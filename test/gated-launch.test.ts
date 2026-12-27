// A Node stand-in for the gated CLI: it records that it ran, with its own pid, in its marker file, echoes stdin to stdout,
// and exits at the end of stdin. The control is the same program started ungated: the time it needs to record its
// marker is the time a released program would have needed, so a gated marker still absent by then shows the program did
// not run.
import { type ChildProcess, spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { hasErrorCode, type ToolError } from '../src/errors.js'
import { sleep } from '../src/format.js'
import { type IGatedProcess, launchGated } from '../src/gated-launch.js'
import { GROUP_POLL_MS, KILL_GRACE_MS, within } from '../src/process-group.js'
import { endProcess, type IProcessIdentity, probeProcess, readProcessIdentity } from '../src/process-identity.js'
import { replaceWin32Calls, SYNCHRONIZE, WAIT_OBJECT_0, win32 } from '../src/win32.js'

vi.mock('node:child_process', async (importOriginal) => {
  const childProcess = await importOriginal<typeof import('node:child_process')>()

  return { ...childProcess, spawn: vi.fn(childProcess.spawn) }
})

const isWindows = process.platform === 'win32'

const STAND_IN = [
  "import { appendFileSync } from 'node:fs'",
  'appendFileSync(process.argv[2], `ran ${process.pid}\\n`)',
  "process.stdin.on('data', (chunk) => process.stdout.write(chunk))",
  "process.stdin.on('end', () => { process.stderr.write('bye'); process.exitCode = 0 })",
].join('\n')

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

interface IFixture {
  readonly root: string
  readonly script: string
}

const fixture = async (): Promise<IFixture> => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-kit-gated-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const script = join(root, 'stand-in.mjs')
  writeFileSync(script, STAND_IN)

  return { root, script }
}

// Runs the stand-in ungated until it has recorded its marker.
const runControl = async ({ root, script }: IFixture): Promise<void> => {
  const marker = join(root, 'control')
  const control = spawn(process.execPath, [script, marker], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
  const exited = once(control, 'exit')

  while (!existsSync(marker)) {
    await sleep(10)
  }

  control.stdin.end()
  await exited
}

// Launches a program gated, owned by the test: the teardown aborts it unless it was released and has exited.
const launchOwned = async (root: string, program: string, args: string[]): Promise<IGatedProcess> => {
  const gated = await launchGated({ program, args, cwd: root, env: process.env }, new AbortController().signal)

  onTestFinished(async () => {
    if (gated.child.exitCode === null && gated.child.signalCode === null) {
      await gated.abort()
    }
  })

  return gated
}

const launch = ({ root, script }: IFixture, marker: string): Promise<IGatedProcess> =>
  launchOwned(root, process.execPath, [script, marker])

// Everything a stream gives until its end; rejects when it closes without reaching its end (it was destroyed).
const readToEnd = (stream: Readable): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    stream.on('data', (chunk: Buffer) => chunks.push(chunk))
    stream.once('end', () => resolve(Buffer.concat(chunks).toString()))
    stream.once('close', () => reject(new Error('the stream closed before its end')))
  })

// Whether a process has exited, looked at the moment it is called: on Windows through a handle of the test's own opened
// now, which keeps the pid from naming another process; on POSIX by kill 0.
const exitWatch = (pid: number): (() => boolean) => {
  if (isWindows) {
    const api = win32()
    const handle = api.OpenProcess(SYNCHRONIZE, 0, pid)

    onTestFinished(() => {
      api.CloseHandle(handle)
    })

    return () => api.WaitForSingleObject(handle, 0) === WAIT_OBJECT_0
  }

  return () => {
    try {
      process.kill(pid, 0)

      return false
    } catch (error) {
      return hasErrorCode(error, 'ESRCH')
    }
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

const markerPid = (marker: string): number => Number(/^ran (\d+)$/mu.exec(readFileSync(marker, 'utf8'))?.[1])

describe('[gated-launch] launchGated', () => {
  it('should not run the program before release, though its input already holds a line, its identity known first', async () => {
    // Arrange - a line on the program's stdin before release, which a gate reading stdin would take as the release
    const context = await fixture()
    const marker = join(context.root, 'gated')
    const gated = await launch(context, marker)
    gated.stdin.write('early\n')

    // Act
    await runControl(context)
    const hasRunBeforeRelease = existsSync(marker)
    const stateBeforeRelease = probeProcess(gated.identity)
    gated.release()
    const stdout = readToEnd(gated.stdout)
    const stderr = readToEnd(gated.stderr)
    gated.stdin.end('ping\n')
    const [code] = (await once(gated.child, 'exit')) as [number | null]

    // Assert
    expect({ hasRunBeforeRelease, stateBeforeRelease }).toStrictEqual({
      hasRunBeforeRelease: false,
      stateBeforeRelease: 'alive',
    })

    expect({ code, stdout: await stdout, stderr: await stderr, ranAs: markerPid(marker) }).toStrictEqual({
      code: 0,
      stdout: 'early\nping\n',
      stderr: 'bye',
      ranAs: gated.identity.pid,
    })
  })

  it('should keep the identity read before release as the running program’s own', async () => {
    // Arrange
    const context = await fixture()
    const marker = join(context.root, 'gated')
    const gated = await launch(context, marker)

    // Act
    gated.release()

    while (!existsSync(marker)) {
      await sleep(10)
    }

    const running = await readProcessIdentity(gated.identity.pid)
    gated.stdin.end()
    await once(gated.child, 'exit')

    // Assert
    expect({ running, ranAs: markerPid(marker) }).toStrictEqual({ running: gated.identity, ranAs: gated.identity.pid })
  })

  it('should end an aborted program, never released though a line waits on its input, and refuse to release it after', async () => {
    // Arrange - its stdin never ended, and a line on it
    const context = await fixture()
    const marker = join(context.root, 'gated')
    const gated = await launch(context, marker)
    const hasExited = exitWatch(gated.identity.pid)
    gated.stdin.write('early\n')

    // Act
    await gated.abort()
    const isExitedAtAbort = hasExited()
    await gated.abort()
    await runControl(context)

    // Assert
    expect({
      isExitedAtAbort,
      state: probeProcess(gated.identity),
      hasRun: existsSync(marker),
      isStdinDestroyed: gated.stdin.destroyed,
    }).toStrictEqual({ isExitedAtAbort: true, state: 'gone', hasRun: false, isStdinDestroyed: true })

    expect(() => gated.release()).toThrow('aborted')
  })

  it.skipIf(isWindows)(
    'should run the released program, and a child of it, without the release descriptor',
    async () => {
      // Arrange - a shell that says whether descriptor 3 is open before it opens anything, then has a child say the same
      const context = await fixture()
      const check = 'if { true >&3; } 2>/dev/null; then echo open; else echo closed; fi'
      const gated = await launchOwned(context.root, '/bin/sh', ['-c', `${check}; /bin/sh -c '${check}'`])
      const stdout = readToEnd(gated.stdout)

      // Act
      gated.release()
      gated.stdin.end()
      await once(gated.child, 'exit')

      // Assert
      expect(await stdout).toBe('closed\nclosed\n')
    }
  )

  it.skipIf(isWindows)('should send one SIGKILL however many aborts are asked for before the exit', async () => {
    // Arrange
    const context = await fixture()
    const gated = await launch(context, join(context.root, 'gated'))
    const kill = vi.spyOn(gated.child, 'kill')

    // Act
    await Promise.all([gated.abort(), gated.abort()])

    // Assert
    expect(kill.mock.calls).toStrictEqual([['SIGKILL']])
  })

  it.skipIf(isWindows)(
    'should reject the launch with the error of a spawn that fails, its stdio never filled in',
    async () => {
      // Arrange - as Node reports EMFILE: no stdio, no pid, the error on the next tick
      const failure = Object.assign(new Error('spawn /bin/sh EMFILE'), { code: 'EMFILE' })

      const child = Object.assign(new EventEmitter(), {
        stdio: [],
        pid: undefined,
        exitCode: null,
        signalCode: null,
        kill: vi.fn(() => false),
      })

      vi.mocked(spawn).mockImplementationOnce(() => {
        process.nextTick(() => child.emit('error', failure))

        return child as unknown as ChildProcess
      })

      // Act
      const launching = launchGated(
        { program: process.execPath, args: [], cwd: tmpdir(), env: process.env },
        new AbortController().signal
      )

      // Assert
      await expect(launching).rejects.toBe(failure)
      expect(child.kill.mock.calls).toStrictEqual([])
    }
  )

  it('should start nothing for a signal aborted before the launch', async () => {
    // Arrange
    const context = await fixture()
    const controller = new AbortController()
    controller.abort()

    // Act
    const launching = launchGated(
      {
        program: process.execPath,
        args: [context.script, join(context.root, 'gated')],
        cwd: context.root,
        env: process.env,
      },
      controller.signal
    )

    // Assert
    await expect(launching).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it('should never run a program whose launch is cancelled while it is handed over', async () => {
    // Arrange - the signal aborts after the launch started and before the caller has the gate
    const context = await fixture()
    const marker = join(context.root, 'gated')
    const controller = new AbortController()

    const pending = launchGated(
      { program: process.execPath, args: [context.script, marker], cwd: context.root, env: process.env },
      controller.signal
    )

    controller.abort()

    // Act
    const outcome = await pending.then(
      (gated) => {
        onTestFinished(() => gated.abort())

        try {
          gated.release()

          return 'released'
        } catch (error) {
          return (error as ToolError).code
        }
      },
      (error: unknown) => (error as ToolError).code
    )

    await runControl(context)

    // Assert
    expect({ outcome, hasRun: existsSync(marker) }).toStrictEqual({ outcome: 'ABORTED', hasRun: false })
  })

  it('should close a released program whose stderr nobody reads once it exits', async () => {
    // Arrange - a program that writes to stderr and exits; the test never reads stderr
    const context = await fixture()

    const gated = await launchOwned(context.root, process.execPath, [
      '-e',
      "process.stderr.write('unread'); process.stdout.write('out')",
    ])

    const closed = once(gated.child, 'close')
    const stdout = readToEnd(gated.stdout)

    // Act
    gated.release()
    const isClosed = await within(closed, KILL_GRACE_MS)

    // Assert
    expect({ isClosed, stdout: await stdout }).toStrictEqual({ isClosed: true, stdout: 'out' })
  })

  it('should end a never-released program when the process that launched it is killed', async () => {
    // Arrange - another kit process launches the stand-in gated and reports its identity
    const context = await fixture()
    const marker = join(context.root, 'gated')

    const host = spawn(process.execPath, [kitChild, 'gate', context.script, marker], {
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
    })

    const hostExited = once(host, 'exit')
    let identity: IProcessIdentity | undefined

    onTestFinished(async () => {
      host.kill('SIGKILL')
      await hostExited

      if (identity !== undefined && probeProcess(identity) !== 'gone') {
        await endProcess(identity, KILL_GRACE_MS)
      }
    })

    const [line] = (await once(host.stdout, 'data')) as [Buffer]
    ;({ identity } = JSON.parse(line.toString()) as { identity: IProcessIdentity })
    const hasExited = exitWatch(identity.pid)

    // Act
    host.kill('SIGKILL')
    await hostExited
    const isGone = await until(hasExited, KILL_GRACE_MS)
    await runControl(context)

    // Assert
    expect({ isGone, hasRun: existsSync(marker) }).toStrictEqual({ isGone: true, hasRun: false })
  })
})

describe.skipIf(!isWindows)('[gated-launch] Windows', () => {
  it.for<[string, number]>([
    ['a failed ResumeThread', 0xffff_ffff],
    ['a suspend count above 1, which leaves it suspended', 2],
    ['a thread that was not suspended', 0],
  ])('should end a gated program at once when its release meets %s', async ([, previous]) => {
    // Arrange
    const context = await fixture()
    const marker = join(context.root, 'gated')
    const gated = await launch(context, marker)
    const hasExited = exitWatch(gated.identity.pid)
    const exited = once(gated.child, 'exit')
    onTestFinished(replaceWin32Calls({ ResumeThread: () => previous }))

    // Act
    const release = (): void => gated.release()

    // Assert
    expect(release).toThrow('could not be resumed')
    expect(await within(exited, KILL_GRACE_MS)).toBe(true)
    expect({ hasExited: hasExited(), hasRun: existsSync(marker) }).toStrictEqual({ hasExited: true, hasRun: false })
    await expect(gated.abort()).resolves.toBeUndefined()
  })

  it('should read the identity before the only resume, which release makes while the program has not run', async () => {
    // Arrange - the order of creation-time reads and resumes, each resume noting whether the program had run by then
    const context = await fixture()
    const marker = join(context.root, 'gated')
    const real = win32()
    const events: string[] = []
    const isResume = (event: string): boolean => event.startsWith('resume')

    onTestFinished(
      replaceWin32Calls({
        GetProcessTimes: (...args) => {
          events.push('times')

          return real.GetProcessTimes(...args)
        },
        ResumeThread: (thread) => {
          events.push(existsSync(marker) ? 'resume after it ran' : 'resume')

          return real.ResumeThread(thread)
        },
      })
    )

    // Act
    const gated = await launch(context, marker)
    const beforeRelease = [...events]
    gated.release()
    gated.stdin.end()
    await once(gated.child, 'exit')

    // Assert
    expect({
      isIdentityRead: beforeRelease.includes('times'),
      resumesBeforeRelease: beforeRelease.filter(isResume),
      resumes: events.filter(isResume),
      ranAs: markerPid(marker),
    }).toStrictEqual({ isIdentityRead: true, resumesBeforeRelease: [], resumes: ['resume'], ranAs: gated.identity.pid })
  })

  it('should hand no ordinary spawn of this process the pipe ends of a launch made just before it', async () => {
    // Arrange - an ordinary spawn in the same tick as the launch; Node's spawn passes every inheritable handle of this
    // process to its child, which runs past the time the test waits
    const context = await fixture()

    const pending = launchGated(
      { program: process.execPath, args: ['-e', "process.stdout.write('out')"], cwd: context.root, env: process.env },
      new AbortController().signal
    )

    const ordinary = spawn(process.execPath, ['-e', 'setTimeout(() => undefined, 30000)'], {
      stdio: 'ignore',
      windowsHide: true,
    })

    const ordinaryExited = once(ordinary, 'exit')

    onTestFinished(async () => {
      ordinary.kill()
      await ordinaryExited
    })

    const gated = await pending
    onTestFinished(() => gated.abort())
    const stdout = readToEnd(gated.stdout)

    // Act
    gated.release()
    const isEnded = await within(stdout, KILL_GRACE_MS)

    // Assert
    expect({ isEnded, stdout: await stdout, isOrdinaryRunning: ordinary.exitCode === null }).toStrictEqual({
      isEnded: true,
      stdout: 'out',
      isOrdinaryRunning: true,
    })
  })

  it('should close the pipes of an exited program whose background child held its stdout', async () => {
    // Arrange - a detached background child (outside Node's own Job, inside the program's) inherits stdout and runs
    const context = await fixture()

    const gated = await launchOwned(context.root, process.execPath, [
      '-e',
      [
        "const { spawn } = require('node:child_process')",
        "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'ignore'], detached: true, windowsHide: true }).unref()",
        "process.stdout.write('out')",
      ].join('\n'),
    ])

    const closed = once(gated.child, 'close')
    const stdout = readToEnd(gated.stdout)

    // Act
    gated.release()
    const isClosed = await within(closed, KILL_GRACE_MS)

    // Assert
    expect({ isClosed, stdout: await stdout }).toStrictEqual({ isClosed: true, stdout: 'out' })
  })
})
