// The Win32 bindings load through Koffi under plain Node and each call answers as the Windows SDK documents. Windows
// only: the bindings exist nowhere else.
import { closeSync, readSync, writeSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import {
  type IBasicInformation,
  type IFileTime,
  type IJobAccounting,
  type IProcessEntry32,
  INVALID_HANDLE_VALUE,
  JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
  JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  PROCESS_BASIC_INFORMATION_CLASS,
  PROCESS_QUERY_LIMITED_INFORMATION,
  SYNCHRONIZE,
  TH32CS_SNAPPROCESS,
  WAIT_TIMEOUT,
  win32,
} from '../src/win32.js'

describe.skipIf(process.platform !== 'win32')('[win32] Bindings', () => {
  it('should read this process through its own handle', () => {
    // Arrange
    const api = win32()
    const handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, process.pid)
    const creation: Partial<IFileTime> = {}
    const basic: Partial<IBasicInformation> = {}

    try {
      // Act
      const timesRead = api.GetProcessTimes(handle, creation, {}, {}, {})
      const waited = api.WaitForSingleObject(handle, 0)
      const status = api.NtQueryInformationProcess(
        handle,
        PROCESS_BASIC_INFORMATION_CLASS,
        basic,
        api.sizes.basicInformation,
        null
      )

      // Assert
      expect(handle).toBeGreaterThan(0)
      expect(timesRead).not.toBe(0)
      expect((creation.dwHighDateTime ?? 0) > 0).toBe(true)
      expect(waited).toBe(WAIT_TIMEOUT)
      expect(status).toBe(0)
      expect(basic.InheritedFromUniqueProcessId).toBe(process.ppid)
    } finally {
      api.CloseHandle(handle)
    }
  })

  it('should list this process and its parent in a process snapshot', () => {
    // Arrange
    const api = win32()
    const snapshot = api.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    const found: IProcessEntry32[] = []

    try {
      // Act
      const entry: IProcessEntry32 = {
        dwSize: api.sizes.processEntry,
        th32ProcessID: 0,
        th32ParentProcessID: 0,
        szExeFile: '',
      }

      for (let more = api.Process32FirstW(snapshot, entry); more !== 0; more = api.Process32NextW(snapshot, entry)) {
        found.push({ ...entry })
      }

      // Assert
      expect(snapshot).not.toBe(INVALID_HANDLE_VALUE)
      expect(found.find(({ th32ProcessID }) => th32ProcessID === process.pid)).toMatchObject({
        th32ParentProcessID: process.ppid,
        szExeFile: expect.stringMatching(/\.exe$/iu),
      })
    } finally {
      api.CloseHandle(snapshot)
    }
  })

  it('should create a pipe pair through the runtime and carry bytes across it', () => {
    // Arrange
    const api = win32()
    const fds = new Int32Array(2)
    const buffer = Buffer.alloc(4)

    // Act - the pair is the test's to use and close only once the call succeeded: until then the array holds zeros,
    // and descriptor 0 is this process's stdin
    const status = api.uv_pipe(fds, 0, 0)
    expect(status).toBe(0)

    const [readFd = -1, writeFd = -1] = fds

    try {
      writeSync(writeFd, 'ping')
      readSync(readFd, buffer)

      // Assert
      expect(api.uv_get_osfhandle(readFd)).toBeGreaterThan(0)
      expect(buffer.toString()).toBe('ping')
    } finally {
      closeSync(readFd)
      closeSync(writeFd)
    }
  })

  it('should create a job that ends its members when its last handle closes, with no member yet', () => {
    // Arrange
    const api = win32()
    const job = api.CreateJobObjectW(null, null)
    const accounting: Partial<IJobAccounting> = {}

    try {
      // Act
      const limited = api.SetInformationJobObject(
        job,
        JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
        { BasicLimitInformation: { LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE } },
        api.sizes.extendedLimit
      )

      const queried = api.QueryInformationJobObject(
        job,
        JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
        accounting,
        api.sizes.accounting,
        null
      )

      // Assert
      expect(job).toBeGreaterThan(0)
      expect(limited).not.toBe(0)
      expect(queried).not.toBe(0)
      expect(accounting.ActiveProcesses).toBe(0)
    } finally {
      api.CloseHandle(job)
    }
  })
})
