// Process identity on Windows: one process handle per operation. The identity token is the creation time from
// GetProcessTimes, the full 64-bit FILETIME in decimal text. OpenProcess failing with ERROR_INVALID_PARAMETER proves no
// process has the pid; every other failure, a denial included, proves nothing.
import { performance } from 'node:perf_hooks'

import { sleep } from './format.js'
import {
  ERROR_INVALID_PARAMETER,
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

// The token of a complete FILETIME: a positive decimal count with no sign, spaces or leading zero.
const FILETIME_TOKEN = /^[1-9]\d*$/u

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

export type EndOutcome = 'ended' | 'gone' | 'unverifiable' | 'survived'

export const isCompleteFileTime = (start: string): boolean => FILETIME_TOKEN.test(start)

type Opened = { readonly kind: 'opened'; readonly handle: number } | Exclude<WindowsInspection, { kind: 'present' }>

const open = (api: IWin32, pid: number, access: number): Opened => {
  const handle = api.OpenProcess(access, 0, pid)

  if (handle !== 0) {
    return { kind: 'opened', handle }
  }

  const code = api.GetLastError()

  return code === ERROR_INVALID_PARAMETER
    ? { kind: 'absent' }
    : { kind: 'unreadable', reason: `OpenProcess(${pid}) failed with Windows error ${code}` }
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

export const inspectWindowsProcess = (pid: number): WindowsInspection => {
  const api = win32()
  const opened = open(api, pid, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE)

  if (opened.kind !== 'opened') {
    return opened
  }

  try {
    const read = readOpened(api, opened.handle)
    const basic: Partial<IBasicInformation> = {}

    const status = api.NtQueryInformationProcess(
      opened.handle,
      PROCESS_BASIC_INFORMATION_CLASS,
      basic,
      api.sizes.basicInformation,
      null
    )

    if (read === null || status !== 0 || basic.InheritedFromUniqueProcessId === undefined) {
      return { kind: 'unreadable', reason: `the times, exit state or parent of pid ${pid} could not be read` }
    }

    return { kind: 'present', entry: { pid, ppid: basic.InheritedFromUniqueProcessId, ...read } }
  } finally {
    api.CloseHandle(opened.handle)
  }
}

// Every process in one Toolhelp snapshot, each opened once for its token: null in place of an entry that could not be
// opened or read. Null for the whole table when the snapshot fails.
export const readWindowsTable = ():
  { pid: number; ppid: number; read: { start: string; isExited: boolean } | null }[] | null => {
  const api = win32()
  const snapshot = api.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)

  if (snapshot === INVALID_HANDLE_VALUE) {
    return null
  }

  const listed: { pid: number; ppid: number }[] = []

  try {
    const entry: IProcessEntry32 = {
      dwSize: api.sizes.processEntry,
      th32ProcessID: 0,
      th32ParentProcessID: 0,
      szExeFile: '',
    }

    for (let more = api.Process32FirstW(snapshot, entry); more !== 0; more = api.Process32NextW(snapshot, entry)) {
      listed.push({ pid: entry.th32ProcessID, ppid: entry.th32ParentProcessID })
    }
  } finally {
    api.CloseHandle(snapshot)
  }

  return listed.map(({ pid, ppid }) => {
    const opened = open(api, pid, PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE)

    if (opened.kind !== 'opened') {
      return { pid, ppid, read: null }
    }

    try {
      return { pid, ppid, read: readOpened(api, opened.handle) }
    } finally {
      api.CloseHandle(opened.handle)
    }
  })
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

    if (read.start !== identity.start) {
      return isCompleteFileTime(identity.start) ? 'gone' : 'unverifiable'
    }

    if (read.isExited) {
      return 'gone'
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
