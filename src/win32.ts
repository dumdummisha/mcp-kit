// The Win32 calls the kit makes, through Koffi. Koffi is imported with this module on Windows only, so macOS and Linux
// never load it, and a missing or broken native file fails a server at its start on Windows, not at its first Win32
// call. The import is a plain dynamic import a bundler can see and keep external (a build on Windows ships Koffi beside
// the bundle). Only this module's own exports need that import, so package.json's sideEffects list does not name the
// module. That permits a bundler to drop this module, and its import of Koffi with it, from a bundle in which no code
// that survives tree shaking uses one of its exports. It does not promise what a given bundler removes, and the file an
// export of the kit is defined in does not say whether a bundle that uses the export keeps this module. The kit's tests
// hold esbuild and Rolldown to two cases, for named imports from the root entry with Koffi left external: pure helpers
// bring no import of Koffi, and spawnGroup and runCli each keep it with this module. A module goes into that list when
// it must act on load whatever is imported from it, as the build's bin does. The calls are declared on first use.
// Handles are carried as plain numbers (intptr_t): kernel handle values are small, and the pseudo-handle of the current
// process is -1. Every type is anonymous: Koffi keeps named types for the life of the process, and a second copy of
// this module (another test file in the same worker) would collide with the first one's names.
import { getSystemErrorName } from 'node:util'

type KoffiModule = typeof import('koffi')
// koffi.out takes any type spec (a name, a type object or a direction marker), and Koffi does not export the type.
type TypeSpec = Parameters<KoffiModule['out']>[0]

const loaded: KoffiModule | undefined = process.platform === 'win32' ? await import('koffi') : undefined

// Win32 constants, from the Windows SDK headers (winnt.h, winbase.h, fileapi.h, processthreadsapi.h, tlhelp32.h,
// winerror.h, minwinbase.h).
export const ERROR_ACCESS_DENIED = 5
export const ERROR_NO_MORE_FILES = 18
export const ERROR_INVALID_PARAMETER = 87
export const ERROR_INSUFFICIENT_BUFFER = 122
export const PROCESS_TERMINATE = 0x0001
export const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
export const SYNCHRONIZE = 0x0010_0000
export const WAIT_OBJECT_0 = 0
export const WAIT_TIMEOUT = 0x102
export const WAIT_FAILED = 0xffff_ffff
export const TH32CS_SNAPPROCESS = 0x2
export const INVALID_HANDLE_VALUE = -1
export const DUPLICATE_SAME_ACCESS = 0x2
export const CREATE_SUSPENDED = 0x4
export const CREATE_UNICODE_ENVIRONMENT = 0x400
export const CREATE_BREAKAWAY_FROM_JOB = 0x0100_0000
export const EXTENDED_STARTUPINFO_PRESENT = 0x8_0000
export const CREATE_NO_WINDOW = 0x0800_0000
export const STARTF_USESHOWWINDOW = 0x1
export const STARTF_USESTDHANDLES = 0x100
export const SW_HIDE = 0
export const PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x2_0002
export const PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x2_000d
export const JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x800
export const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
export const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1
export const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
export const PROCESS_BASIC_INFORMATION_CLASS = 0
export const DELETE = 0x0001_0000
export const FILE_SHARE_READ = 0x1
export const FILE_SHARE_WRITE = 0x2
export const FILE_SHARE_DELETE = 0x4
export const OPEN_EXISTING = 3
export const FILE_FLAG_OPEN_REPARSE_POINT = 0x0020_0000
export const FILE_RENAME_INFO_EX_CLASS = 22
export const FILE_RENAME_FLAG_REPLACE_IF_EXISTS = 0x1
export const FILE_RENAME_FLAG_POSIX_SEMANTICS = 0x2

// libuv's flag for the overlapped end of a pipe pair (uv.h, UV_NONBLOCK_PIPE).
export const UV_NONBLOCK_PIPE = 0x40

export interface IFileTime {
  dwLowDateTime: number
  dwHighDateTime: number
}

export interface IJobAccounting {
  ActiveProcesses: number
}

export interface IJobLimits {
  BasicLimitInformation: { LimitFlags: number }
}

export interface IProcessEntry32 {
  dwSize: number
  th32ProcessID: number
  th32ParentProcessID: number
  szExeFile: string
}

export interface IStartupInfoEx {
  cb: number
  dwFlags: number
  wShowWindow: number
  hStdInput: number
  hStdOutput: number
  hStdError: number
  lpAttributeList: unknown
}

export interface IProcessInformation {
  hProcess: number
  hThread: number
  dwProcessId: number
}

export interface IBasicInformation {
  InheritedFromUniqueProcessId: number
}

export interface IWin32 {
  readonly GetLastError: () => number
  readonly GetCurrentProcess: () => number
  readonly OpenProcess: (access: number, inherit: number, pid: number) => number
  readonly GetProcessId: (process: number) => number
  readonly CloseHandle: (handle: number) => number
  readonly GetProcessTimes: (process: number, creation: object, exit: object, kernel: object, user: object) => number
  readonly WaitForSingleObject: (handle: number, milliseconds: number) => number
  readonly GetExitCodeProcess: (process: number, code: number[]) => number
  readonly TerminateProcess: (process: number, code: number) => number
  readonly ResumeThread: (thread: number) => number
  readonly CreateJobObjectW: (attributes: null, name: null) => number
  readonly SetInformationJobObject: (job: number, infoClass: number, info: object, length: number) => number
  readonly QueryInformationJobObject: (
    job: number,
    infoClass: number,
    info: object,
    length: number,
    returned: null
  ) => number
  // QueryInformationJobObject for JobObjectExtendedLimitInformation; a job of 0 (NULL) reads the Job this process sits in
  // directly (Microsoft, QueryInformationJobObject, hJob).
  readonly QueryJobObjectLimits: (
    job: number,
    infoClass: number,
    info: object,
    length: number,
    returned: null
  ) => number
  readonly TerminateJobObject: (job: number, code: number) => number
  readonly IsProcessInJob: (process: number, job: number, result: number[]) => number
  readonly CreateToolhelp32Snapshot: (flags: number, pid: number) => number
  readonly Process32FirstW: (snapshot: number, entry: object) => number
  readonly Process32NextW: (snapshot: number, entry: object) => number
  readonly DuplicateHandle: (
    sourceProcess: number,
    source: number,
    targetProcess: number,
    target: number[],
    access: number,
    inherit: number,
    options: number
  ) => number
  readonly InitializeProcThreadAttributeList: (list: unknown, count: number, flags: number, size: number[]) => number
  readonly UpdateProcThreadAttribute: (
    list: unknown,
    flags: number,
    attribute: number,
    value: unknown,
    size: number,
    previous: null,
    returned: null
  ) => number
  readonly DeleteProcThreadAttributeList: (list: unknown) => void
  readonly CreateProcessW: (
    application: string,
    commandLine: Buffer,
    processAttributes: null,
    threadAttributes: null,
    inherit: number,
    flags: number,
    environment: Buffer,
    directory: string,
    startup: IStartupInfoEx,
    information: object
  ) => number
  readonly NtQueryInformationProcess: (
    process: number,
    infoClass: number,
    info: object,
    length: number,
    returned: null
  ) => number
  readonly CreateFileW: (
    path: string,
    access: number,
    share: number,
    attributes: null,
    disposition: number,
    flags: number,
    template: number
  ) => number
  readonly SetFileInformationByHandle: (file: number, infoClass: number, info: Buffer, length: number) => number
  readonly uv_pipe: (fds: Int32Array, readFlags: number, writeFlags: number) => number
  readonly uv_get_osfhandle: (fd: number) => number
  // The libuv error (negative, as Node's errno) for a Windows error code, the one Node's own calls would report.
  readonly uv_translate_sys_error: (code: number) => number
  // Native memory that Windows may read after the call that took it (an attribute list and the arrays it points to):
  // Koffi's own allocation, which no garbage collection moves or frees, until it is freed (Koffi, "Stable pointers").
  readonly alloc: (bytes: number) => unknown
  // The same, holding these handles as an array of pointer-sized values.
  readonly allocHandles: (handles: readonly number[]) => unknown
  readonly free: (memory: unknown) => void
  readonly sizes: {
    readonly extendedLimit: number
    readonly accounting: number
    readonly processEntry: number
    readonly startupInfoEx: number
    readonly basicInformation: number
  }
}

let bound: IWin32 | undefined
let replaced: IWin32 | undefined

// The bindings, loaded once; only on Windows.
export const win32 = (): IWin32 => replaced ?? realWin32()

const realWin32 = (): IWin32 => {
  if (loaded === undefined) {
    throw new Error('The Win32 bindings exist only on Windows')
  }

  bound ??= bind(loaded)

  return bound
}

// Test seam: until the returned restore runs, the kit's Win32 calls go to these replacements, the rest to the real
// bindings. A failure Windows gives only under conditions a test cannot arrange (a failed ResumeThread, a broken
// process walk, a denied open) is injected here. Each operation reads the bindings once at its start, so a replacement
// installed meanwhile reaches the next operation, not one already running.
export const replaceWin32Calls = (calls: Partial<IWin32>): (() => void) => {
  replaced = { ...realWin32(), ...calls }

  return () => {
    replaced = undefined
  }
}

const bind = (koffi: KoffiModule): IWin32 => {
  const handle = 'intptr_t'
  const dword = 'uint32_t'
  const bool = 'int'
  const pointer = 'void *'
  const out = (type: TypeSpec) => koffi.out(koffi.pointer(type))
  const inout = (type: TypeSpec) => koffi.inout(koffi.pointer(type))

  const fileTime = koffi.struct({ dwLowDateTime: dword, dwHighDateTime: dword })

  const basicLimit = koffi.struct({
    PerProcessUserTimeLimit: 'int64_t',
    PerJobUserTimeLimit: 'int64_t',
    LimitFlags: dword,
    MinimumWorkingSetSize: 'size_t',
    MaximumWorkingSetSize: 'size_t',
    ActiveProcessLimit: dword,
    Affinity: 'uintptr_t',
    PriorityClass: dword,
    SchedulingClass: dword,
  })

  const ioCounters = koffi.struct({
    ReadOperationCount: 'uint64_t',
    WriteOperationCount: 'uint64_t',
    OtherOperationCount: 'uint64_t',
    ReadTransferCount: 'uint64_t',
    WriteTransferCount: 'uint64_t',
    OtherTransferCount: 'uint64_t',
  })

  const extendedLimit = koffi.struct({
    BasicLimitInformation: basicLimit,
    IoInfo: ioCounters,
    ProcessMemoryLimit: 'size_t',
    JobMemoryLimit: 'size_t',
    PeakProcessMemoryUsed: 'size_t',
    PeakJobMemoryUsed: 'size_t',
  })

  const accounting = koffi.struct({
    TotalUserTime: 'int64_t',
    TotalKernelTime: 'int64_t',
    ThisPeriodTotalUserTime: 'int64_t',
    ThisPeriodTotalKernelTime: 'int64_t',
    TotalPageFaultCount: dword,
    TotalProcesses: dword,
    ActiveProcesses: dword,
    TotalTerminatedProcesses: dword,
  })

  const processEntry = koffi.struct({
    dwSize: dword,
    cntUsage: dword,
    th32ProcessID: dword,
    th32DefaultHeapID: 'uintptr_t',
    th32ModuleID: dword,
    cntThreads: dword,
    th32ParentProcessID: dword,
    pcPriClassBase: 'int32_t',
    dwFlags: dword,
    szExeFile: koffi.array('char16_t', 260, 'String'),
  })

  const startupInfoEx = koffi.struct({
    cb: dword,
    lpReserved: pointer,
    lpDesktop: pointer,
    lpTitle: pointer,
    dwX: dword,
    dwY: dword,
    dwXSize: dword,
    dwYSize: dword,
    dwXCountChars: dword,
    dwYCountChars: dword,
    dwFillAttribute: dword,
    dwFlags: dword,
    wShowWindow: 'uint16_t',
    cbReserved2: 'uint16_t',
    lpReserved2: pointer,
    hStdInput: handle,
    hStdOutput: handle,
    hStdError: handle,
    lpAttributeList: pointer,
  })

  const processInformation = koffi.struct({ hProcess: handle, hThread: handle, dwProcessId: dword, dwThreadId: dword })

  const basicInformation = koffi.struct({
    ExitStatus: 'int32_t',
    PebBaseAddress: pointer,
    AffinityMask: 'uintptr_t',
    BasePriority: 'int32_t',
    UniqueProcessId: 'uintptr_t',
    InheritedFromUniqueProcessId: 'uintptr_t',
  })

  const kernel32 = koffi.load('kernel32.dll')
  const ntdll = koffi.load('ntdll.dll')
  // libuv lives in the running executable (node.exe, or Electron's executable run as Node), which exports it.
  const runtime = koffi.load(process.execPath)

  const k = <T>(name: string, result: TypeSpec, parameters: TypeSpec[]): T =>
    kernel32.func('__stdcall', name, result, parameters) as T

  return {
    GetLastError: k('GetLastError', dword, []),
    GetCurrentProcess: k('GetCurrentProcess', handle, []),
    OpenProcess: k('OpenProcess', handle, [dword, bool, dword]),
    GetProcessId: k('GetProcessId', dword, [handle]),
    CloseHandle: k('CloseHandle', bool, [handle]),
    GetProcessTimes: k('GetProcessTimes', bool, [handle, out(fileTime), out(fileTime), out(fileTime), out(fileTime)]),
    WaitForSingleObject: k('WaitForSingleObject', dword, [handle, dword]),
    GetExitCodeProcess: k('GetExitCodeProcess', bool, [handle, out(dword)]),
    TerminateProcess: k('TerminateProcess', bool, [handle, dword]),
    ResumeThread: k('ResumeThread', dword, [handle]),
    CreateJobObjectW: k('CreateJobObjectW', handle, [pointer, 'str16']),
    SetInformationJobObject: k('SetInformationJobObject', bool, [handle, 'int', koffi.pointer(extendedLimit), dword]),
    QueryInformationJobObject: k('QueryInformationJobObject', bool, [
      handle,
      'int',
      out(accounting),
      dword,
      out(dword),
    ]),
    QueryJobObjectLimits: k('QueryInformationJobObject', bool, [handle, 'int', out(extendedLimit), dword, out(dword)]),
    TerminateJobObject: k('TerminateJobObject', bool, [handle, dword]),
    IsProcessInJob: k('IsProcessInJob', bool, [handle, handle, out(bool)]),
    CreateToolhelp32Snapshot: k('CreateToolhelp32Snapshot', handle, [dword, dword]),
    Process32FirstW: k('Process32FirstW', bool, [handle, inout(processEntry)]),
    Process32NextW: k('Process32NextW', bool, [handle, inout(processEntry)]),
    DuplicateHandle: k('DuplicateHandle', bool, [handle, handle, handle, out(handle), dword, bool, dword]),
    InitializeProcThreadAttributeList: k('InitializeProcThreadAttributeList', bool, [
      pointer,
      dword,
      dword,
      inout('size_t'),
    ]),
    UpdateProcThreadAttribute: k('UpdateProcThreadAttribute', bool, [
      pointer,
      dword,
      'uintptr_t',
      pointer,
      'size_t',
      pointer,
      pointer,
    ]),
    DeleteProcThreadAttributeList: k('DeleteProcThreadAttributeList', 'void', [pointer]),
    CreateProcessW: k('CreateProcessW', bool, [
      'str16',
      pointer,
      pointer,
      pointer,
      bool,
      dword,
      pointer,
      'str16',
      koffi.pointer(startupInfoEx),
      out(processInformation),
    ]),
    CreateFileW: k('CreateFileW', handle, ['str16', dword, dword, pointer, dword, dword, handle]),
    SetFileInformationByHandle: k('SetFileInformationByHandle', bool, [handle, 'int', pointer, dword]),
    NtQueryInformationProcess: ntdll.func('__stdcall', 'NtQueryInformationProcess', 'int32_t', [
      handle,
      'int',
      out(basicInformation),
      dword,
      out(dword),
    ]) as IWin32['NtQueryInformationProcess'],
    uv_pipe: runtime.func('uv_pipe', 'int', [pointer, 'int', 'int']) as IWin32['uv_pipe'],
    uv_get_osfhandle: runtime.func('uv_get_osfhandle', handle, ['int']) as IWin32['uv_get_osfhandle'],
    uv_translate_sys_error: runtime.func('uv_translate_sys_error', 'int', ['int']) as IWin32['uv_translate_sys_error'],
    alloc: (bytes) => koffi.alloc('uint8_t', bytes) as unknown,
    allocHandles: (handles) => {
      const memory: unknown = koffi.alloc(handle, handles.length)
      koffi.encode(memory, handle, handles, handles.length)

      return memory
    },
    free: (memory) => koffi.free(memory),
    sizes: {
      extendedLimit: koffi.sizeof(extendedLimit),
      accounting: koffi.sizeof(accounting),
      processEntry: koffi.sizeof(processEntry),
      startupInfoEx: koffi.sizeof(startupInfoEx),
      basicInformation: koffi.sizeof(basicInformation),
    },
  }
}

// A FILETIME as the full 64-bit count of 100 ns intervals since 1601, in decimal text.
export const fileTimeText = ({ dwLowDateTime, dwHighDateTime }: IFileTime): string =>
  ((BigInt(dwHighDateTime) << 32n) | BigInt(dwLowDateTime)).toString()

// The errno and code Node reports for a Windows error code: libuv's translation, which Node's own calls use.
export const errnoOf = (windowsCode: number): { readonly errno: number; readonly code: string } => {
  const errno = win32().uv_translate_sys_error(windowsCode)

  return { errno, code: getSystemErrorName(errno) }
}

// A Win32 failure, with the call that failed and its GetLastError code.
export class Win32Error extends Error {
  constructor(
    public readonly call: string,
    public readonly code: number
  ) {
    super(`${call} failed with Windows error ${code}`)
    this.name = 'Win32Error'
  }
}
