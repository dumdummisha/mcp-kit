import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'

import {
  createProcessInspector,
  describeProcess,
  endProcess,
  type IProcessIdentity,
  type IPsResult,
  inspectProcess,
  ownProcessIdentity,
  type ProcessState,
  probeProcess,
  probeWith,
  processStateIn,
  readProcessIdentity,
  readProcessTable,
} from '../src/process-identity.js'

const run = promisify(execFile)
const isWindows = process.platform === 'win32'

// How long a test waits for a forced end to be proven: the kit's kill grace, the bound its own stops use.
const END_WAIT_MS = 2_000

// A child that runs until it is ended, owned by the test from its start.
const startSleeper = async (): Promise<{ child: ChildProcess; identity: IProcessIdentity }> => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  const exited = once(child, 'exit')

  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await exited
    }
  })

  await once(child, 'spawn')
  const identity = await readProcessIdentity(child.pid ?? 0)

  if (identity === null) {
    throw new Error('the sleeper was gone before its identity was read')
  }

  return { child, identity }
}

describe('[process-identity] probeProcess - identity by pid and token', () => {
  it('should tell a live process from an exited one and from a reused pid', async () => {
    // Arrange
    const own = ownProcessIdentity()
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true })
    const childPid = child.pid
    if (childPid === undefined) {
      throw new Error('the child did not start')
    }

    const childIdentity = describeProcess(childPid) ?? { pid: childPid, start: 'unread' }
    await once(child, 'exit')
    const otherToken = isWindows ? String(BigInt(own.start) + 1n) : 'Thu Jan  1 00:00:00 1970'

    // Act
    const states = [probeProcess(own), probeProcess({ ...own, start: otherToken }), probeProcess(childIdentity)]

    // Assert
    expect(states).toStrictEqual(['alive', 'gone', 'gone'])
  })

  it('should keep a live pid unverifiable when the recorded token is not a complete one', () => {
    // Arrange
    const own = ownProcessIdentity()

    // Act
    const state = probeProcess({ ...own, start: 'unread' })

    // Assert
    expect(state).toBe('unverifiable')
  })

  it('should read the same identity for this process from the table, the inspector and the reader', async () => {
    // Arrange
    const own = ownProcessIdentity()

    // Act
    const table = readProcessTable()
    const inspection = inspectProcess(process.pid)
    const read = await readProcessIdentity(process.pid)

    // Assert
    expect(read).toStrictEqual(own)
    expect(table?.get(process.pid)).toMatchObject({ pid: process.pid, ppid: process.ppid, start: own.start })
    expect(inspection).toMatchObject({ kind: 'present', entry: { ppid: process.ppid, start: own.start } })
    expect(processStateIn(table, own)).toBe('alive')
    expect(processStateIn(null, own)).toBe('unverifiable')
  })
})

describe('[process-identity] endProcess - forced end of one verified process', () => {
  it('should end a live process and prove it, then find it gone', async () => {
    // Arrange
    const { child, identity } = await startSleeper()
    const exited = once(child, 'exit')

    // Act
    const first = await endProcess(identity, END_WAIT_MS)
    await exited
    const second = await endProcess(identity, END_WAIT_MS)

    // Assert
    expect(first).toBe('ended')
    expect(second).toBe('gone')
    expect(probeProcess(identity)).toBe('gone')
  })

  it('should send nothing to a pid whose token is another process', async () => {
    // Arrange
    const { child, identity } = await startSleeper()
    const otherToken = isWindows ? String(BigInt(identity.start) + 1n) : 'Thu Jan  1 00:00:00 1970'

    // Act
    const outcome = await endProcess({ ...identity, start: otherToken }, END_WAIT_MS)

    // Assert
    expect(outcome).toBe('gone')
    expect(child.exitCode).toBeNull()
    expect(probeProcess(identity)).toBe('alive')
  })
})

describe.skipIf(!isWindows)('[process-identity] Windows evidence', () => {
  it('should carry the creation time as a full FILETIME in decimal text', () => {
    // Act
    const { start } = ownProcessIdentity()

    // Assert
    expect(start).toMatch(/^[1-9]\d{15,}$/u)
  })

  it('should prove absence only for a pid no process holds', () => {
    // Arrange - the largest pid a DWORD carries that Windows could give (its pids are multiples of 4), which no process
    // holds: Windows gives out the lowest free ones
    const free = 0xffff_fffc

    // Act
    const absent = inspectProcess(free)

    // Assert
    expect(absent).toStrictEqual({ kind: 'absent' })
  })

  it("should judge another account's process by its creation time, or keep it unverifiable when it cannot be read", () => {
    // Arrange - pid 4 is the System process: an administrator, as on the CI runner, may read its creation time, and a
    // standard account may not
    const system = inspectProcess(4)
    const start = system.kind === 'present' ? system.entry.start : null

    // Act
    const verdicts = [start, '1'].flatMap((given) => (given === null ? [] : [probeProcess({ pid: 4, start: given })]))

    // Assert
    expect(verdicts).toStrictEqual(system.kind === 'present' ? ['alive', 'gone'] : ['unverifiable'])
  })
})

// The ps verdict rules of the POSIX backend, against every answer ps can give. Skipped on Windows, whose backend reads
// process handles and whose token is a FILETIME, so a C-locale start is never complete there.
describe.skipIf(isWindows)('[process-identity] createProcessInspector - what counts as proof of exit', () => {
  const IDENTITY = { pid: 4242, start: 'Mon Dec  7 09:00:00 2026' }
  const LINE = ` 4242     1  4242 S    ${IDENTITY.start}\n`

  it.for<[string, IPsResult, 'present' | 'absent' | 'unknown', ProcessState]>([
    ['a listed process with its start time', { status: 0, stdout: LINE, stderr: '' }, 'present', 'alive'],
    [
      'a listed process with another start time',
      { status: 0, stdout: LINE.replace('09:00:00', '09:00:01'), stderr: '' },
      'present',
      'gone',
    ],
    ['a listed zombie', { status: 0, stdout: LINE.replace(' S ', ' Z '), stderr: '' }, 'present', 'gone'],
    ['a silent no-match on a free pid', { status: 1, stdout: '', stderr: '' }, 'absent', 'gone'],
    ['a silent no-match on a pid kill 0 still finds', { status: 1, stdout: '', stderr: '' }, 'present', 'unverifiable'],
    ['a no-match whose pid kill 0 cannot judge', { status: 1, stdout: '', stderr: '' }, 'unknown', 'unverifiable'],
    ['exit 1 with an error message', { status: 1, stdout: '', stderr: 'ps: illegal option' }, 'absent', 'unverifiable'],
    ['output that does not parse', { status: 0, stdout: 'garbage\n', stderr: '' }, 'absent', 'unverifiable'],
    [
      'a placeholder start time',
      { status: 0, stdout: ' 4242     1  4242 S    -\n', stderr: '' },
      'present',
      'unverifiable',
    ],
    [
      'a truncated start time',
      { status: 0, stdout: LINE.replace(':00 2026', ''), stderr: '' },
      'present',
      'unverifiable',
    ],
    [
      'a start time in another locale',
      { status: 0, stdout: ' 4242     1  4242 S    po  7 pro 09:00:00 2026\n', stderr: '' },
      'present',
      'unverifiable',
    ],
    [
      'a ps that could not run',
      { status: null, stdout: '', stderr: '', error: new Error('spawn ps EAGAIN') },
      'absent',
      'unverifiable',
    ],
  ])('should judge %s', ([, result, presence, expected]) => {
    // Arrange
    const probe = probeWith(
      createProcessInspector(
        () => result,
        () => presence
      )
    )

    // Act
    const state = probe(IDENTITY)

    // Assert
    expect(state).toBe(expected)
  })
})

// A locale whose `lstart` reads differently from C ("po  7 pro 03:21:55 2026" on macOS).
const CZECH = 'cs_CZ.UTF-8'

// Reads its own identity and judges it, in whatever locale it was started in.
const LOCALE_ENTRY = `
import { probeProcess, readProcessIdentity } from '${join(import.meta.dirname, '..', 'src', 'process-identity.ts')}'
const read = await readProcessIdentity(process.pid)
process.stdout.write(JSON.stringify({ start: read?.start, state: probeProcess(read) }))
`

// The start an unforced `ps` prints for `pid` under `locale`: the control that shows whether this runner's `ps` formats
// a start by locale at all.
const unforcedStart = async (pid: number, locale: string, home: string): Promise<string> => {
  const { stdout } = await run('ps', ['-o', 'lstart=', '-p', String(pid)], {
    env: { PATH: process.env.PATH, HOME: home, LANG: locale, LC_ALL: locale },
  })

  return stdout.trim()
}

// A process that records an identity and one that judges it may run under different locales. Skipped on Windows,
// whose token is a FILETIME no locale formats.
describe.skipIf(isWindows)('[process-identity] One reading in every locale', () => {
  let dir = ''
  let bundle = ''

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'kit-locale-'))
    writeFileSync(join(dir, 'entry.ts'), LOCALE_ENTRY)
    bundle = join(dir, 'entry.mjs')

    await build({
      entryPoints: [join(dir, 'entry.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: bundle,
      logLevel: 'silent',
      external: ['koffi'],
    })
  })

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const readingIn = async (locale: string): Promise<{ start: string; state: string }> => {
    const { stdout } = await run(process.execPath, [bundle], {
      env: { PATH: process.env.PATH, HOME: dir, LANG: locale, LC_ALL: locale },
    })

    return JSON.parse(stdout) as { start: string; state: string }
  }

  it('should record a token judged alive, in the same C-locale form under Czech and C', async ({ skip }) => {
    // Arrange - one live pid's start, read by an unforced ps under each locale, must differ for the test to show anything
    const [czechControl, cControl] = [
      await unforcedStart(process.pid, CZECH, dir),
      await unforcedStart(process.pid, 'C', dir),
    ]

    skip(
      czechControl === cControl,
      `an unforced ps prints one live pid's start the same under ${CZECH} and C on this runner ("${cControl}"), so no ` +
        'locale difference can be shown'
    )

    // Act
    const [czech, c] = [await readingIn(CZECH), await readingIn('C')]

    // Assert
    expect([czech.state, c.state]).toStrictEqual(['alive', 'alive'])
    expect([czech.start, c.start].every((start) => /^[A-Z][a-z]{2} [A-Z][a-z]{2} /u.test(start))).toBe(true)
  })
})
