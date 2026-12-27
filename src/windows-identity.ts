// Process identity on Windows: one process handle per operation. The identity token is the creation time from
// GetProcessTimes, the full 64-bit FILETIME in decimal text. OpenProcess failing with ERROR_INVALID_PARAMETER proves no
// process has a valid pid; every other failure, a denial included, proves nothing.
import { performance } from 'node:perf_hooks'

import { sleep } from './format.js'
import {
  ERROR_INVALID_PARAMETER,
  ERROR_NO_MORE_FILES,
  fileTimeText,
  type IBasicInformation,
  type IFileTime,
  INVALID_HANDLE_VALUE,
  type IProcessEntry32,
  type IWin32,
  PROCESS_BASIC_INFORMATION_CLASS,
  PROCESS_QUERY_LIMITED_INFORMATION,
  PROCESS_TERMINATE,
  SYNCHRONIZE,
  TH32CS_SNAPPROCESS,
  WAIT_OBJECT_0,
  WAIT_TIMEOUT,
  win32,
} from './win32.js'

// The exit code a forced end leaves, as libuv's own TerminateProcess does (src/win/process.c, uv__kill).
export const FORCED_EXIT_CODE = 1

// The token of a complete FILETIME: a positive decimal count with no sign, spaces or leading zero, within the 64 bits a
// FILETIME holds.
const FILETIME_TOKEN = /^[1-9]\d*$/u
const MAX_FILETIME = 0xffff_ffff_ffff_ffffn

// A Windows process id is a DWORD; 0 is the Idle process, which OpenProcess refuses with ERROR_INVALID_PARAMETER although
// it exists (Microsoft, OpenProcess), so it can be neither opened nor proven absent.
const MAX_PID = 0xffff_ffff

export interface IWindowsEntry {
  readonly pid: number
  readonly ppid: number
  readonly isExited: boolean
  readonly start: string
}

export type WindowsInspection =
  | { readonly kind: 'present'; readonly entry: IWindowsEntry }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable'; readonly reason: string }

// A row of the process table: the parent and the token read on one handle, either null when it could not be read.
export interface IWindowsRow {
  readonly pid: number
  readonly ppid: number | null
  readonly isExited: boolean
  readonly start: string | null
}

// What a forced end proved: `ended` it was sent and the process is proven exited; `gone` it was gone already and
// nothing was sent; `unverifiable` nothing was sent; `survived` it was sent and no exit was proven in time.
export type EndOutcome = 'ended' | 'gone' | 'unverifiable' | 'survived'

export const isCompleteFileTime = (start: string): boolean =>
  FILETIME_TOKEN.test(start) && BigInt(start) <= MAX_FILETIME

// A number that can be a Windows process id: Koffi would pass only the low 32 bits of a larger one, naming another
// process, and 0 is the Idle process, which cannot be opened.
export const isWindowsPid = (pid: number): boolean => Number.isInteger(pid) && pid > 0 && pid <= MAX_PID

type Opened = { readonly kind: 'opened'; readonly handle: number } | Exclude<WindowsInspection, { kind: 'present' }>

// Opens the process with that pid, refusing a number that is no Windows pid before any call (Koffi would pass its low 32
// bits, naming another process), and a handle whose process id is not the one asked for.
const open = (api: IWin32, pid: number, access: number): Opened => {
  if (!isWindowsPid(pid)) {
    return {
      kind: 'unreadable',
      reason: `${String(pid)} is not a Windows process id (a whole number from 1 to ${MAX_PID})`,
    }
  }

  const handle = api.OpenProcess(access, 0, pid)

  if (handle === 0) {
    const code = api.GetLastError()

    return code === ERROR_INVALID_PARAMETER
      ? { kind: 'absent' }
      : { kind: 'unreadable', reason: `OpenProcess(${pid}) failed with Windows error ${code}` }
  }

  const opened = api.GetProcessId(handle)

  if (opened !== pid) {
    api.CloseHandle(handle)

    return { kind: 'unreadable', reason: `OpenProcess(${pid}) gave a handle to process ${opened}` }
  }

  return { kind: 'opened', handle }
}

// The creation time and exit state read from one open handle; null when either cannot be read.
const readOpened = (api: IWin32, handle: number): { start: string; isExited: boolean } | null => {
  const creation: Partial<IFileTime> = {}

  if (api.GetProcessTimes(handle, creation, {}, {}, {}) === 0) {
    return null
  }

  const waited = api.WaitForSingleObject(handle, 0)

  if (waited !== WAIT_OBJECT_0 && waited !== WAIT_TIMEOUT) {
    return null
  }

  return {
    start: fileTimeText({ dwLowDateTime: creation.dwLowDateTime ?? 0, dwHighDateTime: creation.dwHighDateTime ?? 0 }),
    isExited: waited === WAIT_OBJECT_0,
  }
}

// The parent's pid as the process records it, read on an open handle; null when it cannot be read.
const parentOf = (api: IWin32, handle: number): number | null => {
  const basic: Partial<IBasicInformation> = {}
  const status = api.NtQueryInformationProcess(
    handle,
    PROCESS_BASIC_INFORMATION_CLASS,
    basic,
    api.sizes.basicInformation,
    null
  )

  return status === 0 ? (basic.InheritedFromUniqueProcessId ?? null) : null
}

export const inspectWindowsProcess = (pid: number): WindowsInspection => {
  const api = win32()
  const opened = open(api, pid, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE)

  if (opened.kind !== 'opened') {
    return opened
  }

  try {
    const read = readOpened(api, opened.handle)
    const ppid = parentOf(api, opened.handle)

    if (read === null || ppid === null) {
      return { kind: 'unreadable', reason: `the times, exit state or parent of pid ${pid} could not be read` }
    }

    return { kind: 'present', entry: { pid, ppid, ...read } }
  } finally {
    api.CloseHandle(opened.handle)
  }
}

// Every process in one Toolhelp snapshot, each opened once: its parent and token read on that handle, so a row never
// pairs one process's parent with another's token, and null where either could not be read. A pid proven absent by the
// time it is opened has exited and gets no row. Null for the whole table when the walk is not complete: the snapshot
// failed, it gave no first row (every system has at least the Idle and System processes), or it stopped on anything but
// ERROR_NO_MORE_FILES, since the rows it did not give would read as gone.
export const readWindowsTable = (): IWindowsRow[] | null => {
  const api = win32()
  const pids = listPids(api)

  if (pids === null) {
    return null
  }

  return pids.flatMap((pid): IWindowsRow[] => {
    const opened = open(api, pid, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE)

    if (opened.kind === 'absent') {
      return []
    }

    if (opened.kind === 'unreadable') {
      return [{ pid, ppid: null, isExited: false, start: null }]
    }

    try {
      const read = readOpened(api, opened.handle)

      return [
        { pid, ppid: parentOf(api, opened.handle), isExited: read?.isExited ?? false, start: read?.start ?? null },
      ]
    } finally {
      api.CloseHandle(opened.handle)
    }
  })
}

const listPids = (api: IWin32): number[] | null => {
  const snapshot = api.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)

  if (snapshot === INVALID_HANDLE_VALUE) {
    return null
  }

  try {
    const entry: IProcessEntry32 = {
      dwSize: api.sizes.processEntry,
      th32ProcessID: 0,
      th32ParentProcessID: 0,
      szExeFile: '',
    }

    if (api.Process32FirstW(snapshot, entry) === 0) {
      return null
    }

    const pids = [entry.th32ProcessID]

    while (api.Process32NextW(snapshot, entry) !== 0) {
      pids.push(entry.th32ProcessID)
    }

    return api.GetLastError() === ERROR_NO_MORE_FILES ? pids : null
  } finally {
    api.CloseHandle(snapshot)
  }
}

// Compares, terminates and waits on one handle, so a pid reused in between is never touched. The exit is checked every
// pollMs until waitMs has passed.
export const endWindowsProcess = async (
  identity: { pid: number; start: string },
  waitMs: number,
  pollMs: number
): Promise<EndOutcome> => {
  const api = win32()
  const opened = open(api, identity.pid, PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE)

  if (opened.kind !== 'opened') {
    return opened.kind === 'absent' ? 'gone' : 'unverifiable'
  }

  try {
    const read = readOpened(api, opened.handle)

    if (read === null) {
      return 'unverifiable'
    }

    // An exit of this pid's process, held open by this handle, is proof whatever the tokens say.
    if (read.isExited) {
      return 'gone'
    }

    if (read.start !== identity.start) {
      return isCompleteFileTime(identity.start) ? 'gone' : 'unverifiable'
    }

    // TerminateProcess fails with ERROR_ACCESS_DENIED when the process exited first (libuv, src/win/process.c).
    if (api.TerminateProcess(opened.handle, FORCED_EXIT_CODE) === 0) {
      return api.WaitForSingleObject(opened.handle, 0) === WAIT_OBJECT_0 ? 'gone' : 'unverifiable'
    }

    const deadline = performance.now() + waitMs

    for (;;) {
      if (api.WaitForSingleObject(opened.handle, 0) === WAIT_OBJECT_0) {
        return 'ended'
      }

      if (performance.now() >= deadline) {
        return 'survived'
      }

      await sleep(pollMs)
    }
  } finally {
    api.CloseHandle(opened.handle)
  }
}
