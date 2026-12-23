export declare const ERROR_ACCESS_DENIED = 5;
export declare const ERROR_INVALID_PARAMETER = 87;
export declare const ERROR_INSUFFICIENT_BUFFER = 122;
export declare const PROCESS_TERMINATE = 1;
export declare const PROCESS_QUERY_LIMITED_INFORMATION = 4096;
export declare const SYNCHRONIZE = 1048576;
export declare const WAIT_OBJECT_0 = 0;
export declare const WAIT_TIMEOUT = 258;
export declare const TH32CS_SNAPPROCESS = 2;
export declare const INVALID_HANDLE_VALUE = -1;
export declare const DUPLICATE_SAME_ACCESS = 2;
export declare const CREATE_SUSPENDED = 4;
export declare const CREATE_UNICODE_ENVIRONMENT = 1024;
export declare const EXTENDED_STARTUPINFO_PRESENT = 524288;
export declare const CREATE_NO_WINDOW = 134217728;
export declare const STARTF_USESHOWWINDOW = 1;
export declare const STARTF_USESTDHANDLES = 256;
export declare const SW_HIDE = 0;
export declare const PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 131074;
export declare const PROC_THREAD_ATTRIBUTE_JOB_LIST = 131085;
export declare const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 8192;
export declare const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1;
export declare const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
export declare const PROCESS_BASIC_INFORMATION_CLASS = 0;
export declare const DELETE = 65536;
export declare const FILE_SHARE_READ = 1;
export declare const FILE_SHARE_WRITE = 2;
export declare const FILE_SHARE_DELETE = 4;
export declare const OPEN_EXISTING = 3;
export declare const FILE_FLAG_OPEN_REPARSE_POINT = 2097152;
export declare const FILE_RENAME_INFO_EX_CLASS = 22;
export declare const FILE_RENAME_FLAG_REPLACE_IF_EXISTS = 1;
export declare const FILE_RENAME_FLAG_POSIX_SEMANTICS = 2;
export declare const UV_NONBLOCK_PIPE = 64;
export interface IFileTime {
    dwLowDateTime: number;
    dwHighDateTime: number;
}
export interface IJobAccounting {
    ActiveProcesses: number;
}
export interface IProcessEntry32 {
    dwSize: number;
    th32ProcessID: number;
    th32ParentProcessID: number;
    szExeFile: string;
}
export interface IStartupInfoEx {
    cb: number;
    dwFlags: number;
    wShowWindow: number;
    hStdInput: number;
    hStdOutput: number;
    hStdError: number;
    lpAttributeList: Buffer;
}
export interface IProcessInformation {
    hProcess: number;
    hThread: number;
    dwProcessId: number;
    dwThreadId: number;
}
export interface IBasicInformation {
    InheritedFromUniqueProcessId: number;
}
export interface IWin32 {
    readonly GetLastError: () => number;
    readonly GetCurrentProcess: () => number;
    readonly OpenProcess: (access: number, inherit: number, pid: number) => number;
    readonly CloseHandle: (handle: number) => number;
    readonly GetProcessTimes: (process: number, creation: object, exit: object, kernel: object, user: object) => number;
    readonly WaitForSingleObject: (handle: number, milliseconds: number) => number;
    readonly GetExitCodeProcess: (process: number, code: number[]) => number;
    readonly TerminateProcess: (process: number, code: number) => number;
    readonly ResumeThread: (thread: number) => number;
    readonly CreateJobObjectW: (attributes: null, name: null) => number;
    readonly SetInformationJobObject: (job: number, infoClass: number, info: object, length: number) => number;
    readonly QueryInformationJobObject: (job: number, infoClass: number, info: object, length: number, returned: null) => number;
    readonly TerminateJobObject: (job: number, code: number) => number;
    readonly IsProcessInJob: (process: number, job: number, result: number[]) => number;
    readonly CreateToolhelp32Snapshot: (flags: number, pid: number) => number;
    readonly Process32FirstW: (snapshot: number, entry: object) => number;
    readonly Process32NextW: (snapshot: number, entry: object) => number;
    readonly DuplicateHandle: (sourceProcess: number, source: number, targetProcess: number, target: number[], access: number, inherit: number, options: number) => number;
    readonly InitializeProcThreadAttributeList: (list: Buffer | null, count: number, flags: number, size: number[]) => number;
    readonly UpdateProcThreadAttribute: (list: Buffer, flags: number, attribute: number, value: Buffer, size: number, previous: null, returned: null) => number;
    readonly DeleteProcThreadAttributeList: (list: Buffer) => void;
    readonly CreateProcessW: (application: string, commandLine: Buffer, processAttributes: null, threadAttributes: null, inherit: number, flags: number, environment: Buffer, directory: string, startup: IStartupInfoEx, information: object) => number;
    readonly NtQueryInformationProcess: (process: number, infoClass: number, info: object, length: number, returned: null) => number;
    readonly CreateFileW: (path: string, access: number, share: number, attributes: null, disposition: number, flags: number, template: number) => number;
    readonly SetFileInformationByHandle: (file: number, infoClass: number, info: Buffer, length: number) => number;
    readonly uv_pipe: (fds: Int32Array, readFlags: number, writeFlags: number) => number;
    readonly uv_get_osfhandle: (fd: number) => number;
    readonly uv_translate_sys_error: (code: number) => number;
    readonly sizes: {
        readonly extendedLimit: number;
        readonly accounting: number;
        readonly processEntry: number;
        readonly startupInfoEx: number;
        readonly basicInformation: number;
    };
}
export declare const win32: () => IWin32;
export declare const fileTimeText: ({ dwLowDateTime, dwHighDateTime }: IFileTime) => string;
export declare const errnoOf: (windowsCode: number) => {
    readonly errno: number;
    readonly code: string;
};
export declare class Win32Error extends Error {
    readonly call: string;
    readonly code: number;
    constructor(call: string, code: number);
}
