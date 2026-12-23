import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'

import {
  createIdentityReader,
  createProcessInspector,
  describeProcess,
  endProcess,
  type IProcessEntry,
  type IProcessIdentity,
  type IPsResult,
  inspectProcess,
  ownProcessIdentity,
  parseProcessTable,
  type ProcessState,
  probeProcess,
  probeWith,
  processStateIn,
  readProcessIdentity,
  readProcessTable,
  stateOf,
} from '../src/process-identity.js'
import {
  ERROR_ACCESS_DENIED,
  type IFileTime,
  PROCESS_QUERY_LIMITED_INFORMATION,
  replaceWin32Calls,
  SYNCHRONIZE,
  WAIT_FAILED,
  WAIT_OBJECT_0,
  win32,
} from '../src/win32.js'

const run = promisify(execFile)
const isWindows = process.platform === 'win32'

// How long a test waits for a forced end to be proven: the kit's kill grace, the bound its own stops use.
const END_WAIT_MS = 2_000

// A complete token of this system, another complete one, and forms that are not complete: a placeholder, and on Windows
// a decimal past the 64 bits a FILETIME holds, on POSIX a truncated start.
const TOKENS = isWindows
  ? { complete: '134112345678901234', other: '134112345678901235', placeholder: '-', overlong: '18446744073709551616' }
  : {
      complete: 'Mon Dec  7 09:00:00 2026',
      other: 'Mon Dec  7 09:00:01 2026',
      placeholder: '-',
      overlong: 'Mon Dec  7 09:00',
    }

const entryOf = (pid: number, start: string | null, isZombie = false): IProcessEntry => ({
  pid,
  ppid: 1,
  pgid: null,
  isZombie,
  start,
})

// Replaces Win32 calls for one test; restored when it finishes.
const replaceCalls = (calls: Parameters<typeof replaceWin32Calls>[0]): void => {
  onTestFinished(replaceWin32Calls(calls))
}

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

describe('[process-identity] stateOf - only two complete tokens decide a live pid', () => {
  it.for<[string, IProcessEntry, IProcessIdentity, ProcessState]>([
    ['the same complete token', entryOf(42, TOKENS.complete), { pid: 42, start: TOKENS.complete }, 'alive'],
    ['another complete token', entryOf(42, TOKENS.other), { pid: 42, start: TOKENS.complete }, 'gone'],
    ['an exited process', entryOf(42, TOKENS.complete, true), { pid: 42, start: TOKENS.complete }, 'gone'],
    [
      'two matching placeholders',
      entryOf(42, TOKENS.placeholder),
      { pid: 42, start: TOKENS.placeholder },
      'unverifiable',
    ],
    [
      'a placeholder read for a complete record',
      entryOf(42, TOKENS.placeholder),
      { pid: 42, start: TOKENS.complete },
      'unverifiable',
    ],
    [
      'an overlong token read for a complete record',
      entryOf(42, TOKENS.overlong),
      { pid: 42, start: TOKENS.complete },
      'unverifiable',
    ],
    ['two matching overlong tokens', entryOf(42, TOKENS.overlong), { pid: 42, start: TOKENS.overlong }, 'unverifiable'],
    [
      'a row of another pid with the same token',
      entryOf(43, TOKENS.complete),
      { pid: 42, start: TOKENS.complete },
      'unverifiable',
    ],
    [
      'an exited row of another pid',
      entryOf(43, TOKENS.complete, true),
      { pid: 42, start: TOKENS.complete },
      'unverifiable',
    ],
  ])('should judge %s', ([, entry, identity, expected]) => {
    // Act
    const state = stateOf({ kind: 'present', entry }, identity)

    // Assert
    expect(state).toBe(expected)
  })
})

describe('[process-identity] processStateIn - the guards of an inspection', () => {
  it("should take no verdict from a row of another pid kept under the identity's pid", () => {
    // Arrange
    const table = new Map([[42, entryOf(43, TOKENS.complete)]])

    // Act
    const state = processStateIn(table, { pid: 42, start: TOKENS.complete })

    // Assert
    expect(state).toBe('unverifiable')
  })

  it.skipIf(!isWindows)('should take no verdict for a pid past what a Windows process id holds', () => {
    // Arrange
    const table = new Map([[1, entryOf(1, TOKENS.complete)]])

    // Act
    const state = processStateIn(table, { pid: 2 ** 32 + 1, start: TOKENS.complete })

    // Assert
    expect(state).toBe('unverifiable')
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
  it('should carry the creation time as the full FILETIME, both of its words, in decimal text', () => {
    // Arrange - the creation time read independently, through a handle of the test's own
    const api = win32()
    const handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process.pid)
    const creation: Partial<IFileTime> = {}
    api.GetProcessTimes(handle, creation, {}, {}, {})
    api.CloseHandle(handle)

    // Act
    const token = BigInt(ownProcessIdentity().start)

    // Assert
    expect({ high: Number(token >> 32n), low: Number(token & 0xffff_ffffn) }).toStrictEqual({
      high: creation.dwHighDateTime,
      low: creation.dwLowDateTime,
    })
  })

  it.for<[string, number]>([
    ['a pid past the 32 bits Windows gives, whose low bits name this process', process.pid + 2 ** 32],
    ['a fraction', process.pid + 0.5],
    ['0, the Idle process, which cannot be opened', 0],
    ['a negative number', -process.pid],
  ])('should prove nothing for %s', ([, pid]) => {
    // Act
    const inspection = inspectProcess(pid)

    // Assert
    expect(inspection).toMatchObject({ kind: 'unreadable' })
  })

  it('should end nothing for a pid past 32 bits whose low bits name a live process', async () => {
    // Arrange
    const { child, identity } = await startSleeper()

    // Act
    const outcome = await endProcess({ pid: identity.pid + 2 ** 32, start: identity.start }, END_WAIT_MS)

    // Assert
    expect({ outcome, exitCode: child.exitCode, state: probeProcess(identity) }).toStrictEqual({
      outcome: 'unverifiable',
      exitCode: null,
      state: 'alive',
    })
  })

  it('should end nothing through a handle that names another process than the pid asked for', async () => {
    // Arrange - an open of the first sleeper's pid answered with a handle to the second, whose token is the one given
    const first = await startSleeper()
    const second = await startSleeper()
    const real = win32()

    replaceCalls({
      OpenProcess: (access, inherit, pid) =>
        real.OpenProcess(access, inherit, pid === first.identity.pid ? second.identity.pid : pid),
    })

    // Act
    const outcome = await endProcess({ pid: first.identity.pid, start: second.identity.start }, END_WAIT_MS)

    // Assert
    expect({ outcome, second: second.child.exitCode }).toStrictEqual({ outcome: 'unverifiable', second: null })
  })

  it('should keep a process unverifiable and send it nothing when its open is denied', async () => {
    // Arrange
    const { child, identity } = await startSleeper()
    const real = win32()
    let isDenied = false

    replaceCalls({
      OpenProcess: (access, inherit, pid) => {
        isDenied = pid === identity.pid

        return isDenied ? 0 : real.OpenProcess(access, inherit, pid)
      },
      GetLastError: () => (isDenied ? ERROR_ACCESS_DENIED : real.GetLastError()),
    })

    // Act
    const outcome = await endProcess(identity, END_WAIT_MS)
    const state = probeProcess(identity)

    // Assert
    expect({ outcome, state, exitCode: child.exitCode }).toStrictEqual({
      outcome: 'unverifiable',
      state: 'unverifiable',
      exitCode: null,
    })
  })

  it('should keep a process unverifiable when its exit state cannot be read', async () => {
    // Arrange
    const { identity } = await startSleeper()
    replaceCalls({ WaitForSingleObject: () => WAIT_FAILED })

    // Act
    const state = probeProcess(identity)

    // Assert
    expect(state).toBe('unverifiable')
  })

  it('should prove an ended process exited, through a handle of its own, the moment endProcess resolves', async () => {
    // Arrange - a handle opened before the end, so the pid cannot name another process when it is waited on
    const { identity } = await startSleeper()
    const api = win32()
    const handle = api.OpenProcess(SYNCHRONIZE, 0, identity.pid)
    onTestFinished(() => {
      api.CloseHandle(handle)
    })

    // Act
    const outcome = await endProcess(identity, END_WAIT_MS)
    const waited = api.WaitForSingleObject(handle, 0)

    // Assert
    expect({ outcome, waited }).toStrictEqual({ outcome: 'ended', waited: WAIT_OBJECT_0 })
  })

  it('should find gone an exited process its handle still holds, though its recorded token is not complete', async () => {
    // Arrange - a handle of the test's own keeps the exited process object, so its pid still names it
    const { child, identity } = await startSleeper()
    const api = win32()
    const handle = api.OpenProcess(SYNCHRONIZE, 0, identity.pid)
    onTestFinished(() => {
      api.CloseHandle(handle)
    })
    const exited = once(child, 'exit')
    child.kill()
    await exited

    // Act
    const outcome = await endProcess({ pid: identity.pid, start: TOKENS.overlong }, END_WAIT_MS)

    // Assert
    expect(outcome).toBe('gone')
  })

  it('should read no table from a walk that gives no first row', () => {
    // Arrange
    replaceCalls({ Process32FirstW: () => 0 })

    // Act
    const table = readProcessTable()

    // Assert
    expect(table).toBeNull()
  })

  it('should read no table from a walk that stops on an error before its end', () => {
    // Arrange - the walk fails at its fourth row with an error other than ERROR_NO_MORE_FILES
    const real = win32()
    let rows = 0
    let isFailed = false

    replaceCalls({
      Process32NextW: (snapshot, entry) => {
        rows += 1
        isFailed = rows > 3

        return isFailed ? 0 : real.Process32NextW(snapshot, entry)
      },
      GetLastError: () => (isFailed ? ERROR_ACCESS_DENIED : real.GetLastError()),
    })

    // Act
    const table = readProcessTable()

    // Assert
    expect({ table, verdict: processStateIn(table, ownProcessIdentity()) }).toStrictEqual({
      table: null,
      verdict: 'unverifiable',
    })
  })

  it("should give a row no parent when the parent cannot be read on the row's own handle", () => {
    // Arrange - the snapshot lists every parent, but the handle that reads each token cannot read one
    replaceCalls({ NtQueryInformationProcess: () => -1 })

    // Act
    const own = readProcessTable()?.get(process.pid)

    // Assert
    expect(own).toStrictEqual({
      pid: process.pid,
      ppid: null,
      pgid: null,
      isZombie: false,
      start: expect.stringMatching(/^[1-9]\d+$/u) as unknown,
    })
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

// A table read is a complete enumeration or none: a dropped row would read as gone. POSIX only, where the table is `ps`
// output; the Windows walk is checked below by injected failures.
describe.skipIf(isWindows)('[process-identity] processStateIn - a table that is not complete proves nothing', () => {
  const IDENTITY = { pid: 4242, start: 'Mon Dec  7 09:00:00 2026' }
  const LINE = ` 4242     1  4242 S    ${IDENTITY.start}\n`

  it.for<[string, string, IProcessIdentity, ProcessState]>([
    ['a listed process', LINE, IDENTITY, 'alive'],
    ['a pid the table does not list', LINE, { ...IDENTITY, pid: 5555 }, 'gone'],
    [
      'a pid missing beside a line that does not parse',
      `${LINE}5555 garbage\n`,
      { ...IDENTITY, pid: 5555 },
      'unverifiable',
    ],
    ['an output with no row at all', '\n', IDENTITY, 'unverifiable'],
    ['a listed process with a placeholder start', ' 4242     1  4242 S    -\n', IDENTITY, 'unverifiable'],
    ['a listed process with a truncated start', LINE.replace(':00 2026', ''), IDENTITY, 'unverifiable'],
  ])('should judge %s', ([, output, identity, expected]) => {
    // Act
    const state = processStateIn(parseProcessTable(output), identity)

    // Assert
    expect(state).toBe(expected)
  })
})

// The asynchronous POSIX reader proves absence as the inspector does, never from an exit status alone.
describe.skipIf(isWindows)('[process-identity] createIdentityReader - what counts as proof of absence', () => {
  const START = 'Mon Dec  7 09:00:00 2026'

  it.for<[string, IPsResult, 'present' | 'absent' | 'unknown', IProcessIdentity | null | 'throws']>([
    ['a listed process', { status: 0, stdout: `${START}\n`, stderr: '' }, 'present', { pid: 4242, start: START }],
    ['a silent no-match on a free pid', { status: 1, stdout: '', stderr: '' }, 'absent', null],
    ['a silent no-match on a pid kill 0 still finds', { status: 1, stdout: '', stderr: '' }, 'present', 'throws'],
    ['a no-match whose pid kill 0 cannot judge', { status: 1, stdout: '', stderr: '' }, 'unknown', 'throws'],
    ['exit 1 with an error message', { status: 1, stdout: '', stderr: 'ps: illegal option' }, 'absent', 'throws'],
    ['another exit status', { status: 2, stdout: '', stderr: '' }, 'absent', 'throws'],
    ['a placeholder start time', { status: 0, stdout: '-\n', stderr: '' }, 'present', 'throws'],
  ])('should read %s', async ([, result, presence, expected]) => {
    // Arrange
    const read = createIdentityReader(
      () => Promise.resolve(result),
      () => presence
    )

    // Act
    const reading = read(4242)

    // Assert
    await (expected === 'throws'
      ? expect(reading).rejects.toThrow('4242')
      : expect(reading).resolves.toStrictEqual(expected))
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
