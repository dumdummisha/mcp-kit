// Starting a program on Windows with its whole tree owned from its first instruction: CreateProcessW creates it
// suspended, directly inside a new Job Object (PROC_THREAD_ATTRIBUTE_JOB_LIST), inheriting only its own stdio handles
// (PROC_THREAD_ATTRIBUTE_HANDLE_LIST), with a hidden console its descendants share (CREATE_NO_WINDOW). The Job ends
// every member when its last handle closes (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) and allows no breakaway, so no
// descendant starts outside it and none outlives this process. The caller resumes the program at once (an owned tree)
// or after it has registered the identity (a gated launch).
//
// Streams: each piped slot is a pair from the runtime's own libuv (uv_pipe, exported by the running executable): the
// host end overlapped and wrapped in a net.Socket, the child end blocking, duplicated as the one inheritable handle of
// that slot and closed here once the child holds it. No listener of ours ever accepts a connection, so no other process
// can take an end.
import { EventEmitter } from 'node:events'
import { closeSync, openSync } from 'node:fs'
import { Socket } from 'node:net'
import { type Readable, type Writable } from 'node:stream'

import { ToolError } from './errors.js'
import { FORCED_EXIT_CODE } from './windows-identity.js'
import {
  CREATE_NO_WINDOW,
  CREATE_SUSPENDED,
  CREATE_UNICODE_ENVIRONMENT,
  DUPLICATE_SAME_ACCESS,
  ERROR_INSUFFICIENT_BUFFER,
  errnoOf,
  EXTENDED_STARTUPINFO_PRESENT,
  fileTimeText,
  type IFileTime,
  type IJobAccounting,
  type IProcessInformation,
  type IWin32,
  JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
  JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
  PROC_THREAD_ATTRIBUTE_JOB_LIST,
  STARTF_USESHOWWINDOW,
  STARTF_USESTDHANDLES,
  SW_HIDE,
  UV_NONBLOCK_PIPE,
  WAIT_OBJECT_0,
  Win32Error,
  win32,
} from './win32.js'

export type StdioSlot = 'pipe' | 'ignore' | 'inherit' | number

export interface IWindowsLaunch {
  // The absolute path of a real executable (resolveProgram's answer).
  readonly program: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly stdio: readonly [StdioSlot, StdioSlot, StdioSlot]
}

// The variables libuv adds from the parent when a child's environment lacks them, as Node's spawn does on Windows
// (libuv 1.52.1, src/win/process.c, required_vars).
const REQUIRED_VARIABLES = [
  'HOMEDRIVE',
  'HOMEPATH',
  'LOGONSERVER',
  'PATH',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
  'WINDIR',
] as const

// CreateProcessW takes a command line of at most 32,767 characters, its terminating NUL included (Microsoft's
// CreateProcessW documentation, lpCommandLine).
const MAX_COMMAND_LINE_CHARS = 32_767

// A HANDLE in an attribute value is pointer-sized: 8 bytes on x64, the one architecture the kit supports on Windows.
const HANDLE_BYTES = 8

const watched = new Set<WindowsChild>()
let poller: NodeJS.Timeout | undefined

// One Windows program and the Job that holds its tree. It has the shape of a Node ChildProcess where the kit's callers
// use one: pid, spawnfile, the three streams, exitCode and signalCode, and the spawn, error, exit and close events.
export class WindowsChild extends EventEmitter {
  readonly pid: number
  readonly spawnfile: string
  readonly stdin: Writable | null
  readonly stdout: Readable | null
  readonly stderr: Readable | null
  // The program's identity token: its creation time as a full FILETIME in decimal text.
  readonly start: string
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  private processHandle: number
  private threadHandle: number
  private jobHandle: number
  private isTerminatedByKit = false
  private hasExited = false

  constructor(
    info: IProcessInformation,
    job: number,
    start: string,
    spawnfile: string,
    streams: { stdin: Writable | null; stdout: Readable | null; stderr: Readable | null }
  ) {
    super()
    this.pid = info.dwProcessId
    this.processHandle = info.hProcess
    this.threadHandle = info.hThread
    this.jobHandle = job
    this.start = start
    this.spawnfile = spawnfile
    this.stdin = streams.stdin
    this.stdout = streams.stdout
    this.stderr = streams.stderr
  }

  // Lets the suspended program run. Once only; false when it was not suspended any more, or could not be resumed.
  resume(): boolean {
    if (this.threadHandle === 0) {
      return false
    }

    const api = win32()
    const isResumed = api.ResumeThread(this.threadHandle) !== 0xffff_ffff
    api.CloseHandle(this.threadHandle)
    this.threadHandle = 0

    return isResumed
  }

  // Ends every member of the tree at once (TerminateJobObject). The signal is ignored: Windows has no polite stop for an
  // arbitrary console tree. True when the Job was told to end, false when it is already released.
  kill(_signal?: NodeJS.Signals): boolean {
    if (this.jobHandle === 0) {
      return false
    }

    if (!this.hasExited) {
      this.isTerminatedByKit = true
    }

    return win32().TerminateJobObject(this.jobHandle, FORCED_EXIT_CODE) !== 0
  }

  // How many processes the Job holds; 0 once the tree is gone (or the Job was released). Null when it cannot be read.
  activeProcesses(): number | null {
    if (this.jobHandle === 0) {
      return 0
    }

    const api = win32()
    const accounting: Partial<IJobAccounting> = {}

    if (
      api.QueryInformationJobObject(
        this.jobHandle,
        JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
        accounting,
        api.sizes.accounting,
        null
      ) === 0
    ) {
      return null
    }

    return accounting.ActiveProcesses ?? null
  }

  // Closes the Job's handle, which ends any member still in it (kill on close). Called once the tree is proven gone.
  release(): void {
    if (this.jobHandle !== 0) {
      win32().CloseHandle(this.jobHandle)
      this.jobHandle = 0
    }
  }

  // Called by the poller: true once the program's handle is signalled, after the exit has been recorded and emitted.
  checkExit(): boolean {
    const api = win32()

    if (api.WaitForSingleObject(this.processHandle, 0) !== WAIT_OBJECT_0) {
      return false
    }

    const code = [0]
    api.GetExitCodeProcess(this.processHandle, code)
    api.CloseHandle(this.processHandle)
    this.processHandle = 0

    if (this.threadHandle !== 0) {
      api.CloseHandle(this.threadHandle)
      this.threadHandle = 0
    }

    this.hasExited = true

    // As Node reports a child it ended with child.kill on Windows: a signal, no code.
    if (this.isTerminatedByKit) {
      this.signalCode = 'SIGKILL'
    } else {
      this.exitCode = code[0] ?? null
    }

    this.emit('exit', this.exitCode, this.signalCode)
    void this.emitCloseAfterStreams()

    return true
  }

  private async emitCloseAfterStreams(): Promise<void> {
    await Promise.all([this.stdout, this.stderr].map((stream) => (stream === null ? null : closedOf(stream))))
    this.emit('close', this.exitCode, this.signalCode)
  }
}

const closedOf = (stream: Readable): Promise<void> =>
  stream.closed || stream.destroyed
    ? Promise.resolve()
    : new Promise((resolve) => stream.once('close', () => resolve()))

// Starts the program suspended inside a new Job. The caller resumes it. Throws a ToolError for arguments Windows cannot
// carry, Node's kind of spawn error when Windows refuses to start the program, a Win32Error when another call fails,
// and leaves nothing behind either way.
// Live programs are checked for their exit every pollMs (the caller's poll; the kit passes GROUP_POLL_MS).
export const launchWindows = (launch: IWindowsLaunch, pollMs: number): WindowsChild => {
  const api = win32()
  const commandLine = commandLineOf(launch.program, launch.args)
  const environment = environmentBlock(launch.env)
  assertCarried(launch.cwd, 'The working folder')

  const job = createJob(api)
  const slots: ISlot[] = []

  try {
    for (const [index, slot] of launch.stdio.entries()) {
      slots.push(openSlot(api, slot, index))
    }

    const info = createSuspended(api, launch, commandLine, environment, job, slots)
    const creation: Partial<IFileTime> = {}
    const timesRead = api.GetProcessTimes(info.hProcess, creation, {}, {}, {}) !== 0
    const times = { dwLowDateTime: creation.dwLowDateTime ?? 0, dwHighDateTime: creation.dwHighDateTime ?? 0 }

    if (!timesRead) {
      const code = api.GetLastError()
      api.TerminateJobObject(job, FORCED_EXIT_CODE)
      api.CloseHandle(info.hThread)
      api.CloseHandle(info.hProcess)
      throw new Win32Error('GetProcessTimes', code)
    }

    const child = new WindowsChild(info, job, fileTimeText(times), launch.program, {
      stdin: hostStream(slots[0], 'write'),
      stdout: hostStream(slots[1], 'read'),
      stderr: hostStream(slots[2], 'read'),
    })

    watch(child, pollMs)
    process.nextTick(() => child.emit('spawn'))

    return child
  } catch (error) {
    for (const { hostFd } of slots) {
      if (hostFd !== null) {
        closeSync(hostFd)
      }
    }

    api.CloseHandle(job)
    throw error
  } finally {
    for (const { inheritable, childFd } of slots) {
      api.CloseHandle(inheritable)

      if (childFd !== null) {
        closeSync(childFd)
      }
    }
  }
}

interface ISlot {
  // The duplicate the child inherits; closed here once the child holds it.
  readonly inheritable: number
  // A descriptor of this process that the child end came from and that is closed here after the launch, or null.
  readonly childFd: number | null
  // The host end of a pipe, or null for a slot that is not piped.
  readonly hostFd: number | null
}

const openSlot = (api: IWin32, slot: StdioSlot, index: number): ISlot => {
  if (slot === 'pipe') {
    const fds = new Int32Array(2)
    // stdin: the child reads (the read end, fds[0]); stdout and stderr: the child writes (the write end, fds[1]). The
    // host's end is overlapped, the child's blocking, as a program expects of its standard handles.
    const isChildReading = index === 0
    const status = api.uv_pipe(fds, isChildReading ? 0 : UV_NONBLOCK_PIPE, isChildReading ? UV_NONBLOCK_PIPE : 0)

    if (status !== 0) {
      throw new Error(`uv_pipe failed with libuv error ${status}`)
    }

    const [readFd = -1, writeFd = -1] = fds
    const [childFd, hostFd] = isChildReading ? [readFd, writeFd] : [writeFd, readFd]

    try {
      return { inheritable: inheritableCopy(api, api.uv_get_osfhandle(childFd)), childFd, hostFd }
    } catch (error) {
      closeSync(readFd)
      closeSync(writeFd)
      throw error
    }
  }

  if (slot === 'ignore') {
    const nul = openSync('\\\\.\\NUL', 'r+')

    try {
      return { inheritable: inheritableCopy(api, api.uv_get_osfhandle(nul)), childFd: nul, hostFd: null }
    } catch (error) {
      closeSync(nul)
      throw error
    }
  }

  const fd = slot === 'inherit' ? index : slot

  if (!Number.isInteger(fd) || fd < 0) {
    throw new ToolError(`The stdio entry ${String(slot)} is not a file descriptor.`, 'VALIDATION_ERROR')
  }

  return { inheritable: inheritableCopy(api, api.uv_get_osfhandle(fd)), childFd: null, hostFd: null }
}

const inheritableCopy = (api: IWin32, source: number): number => {
  if (source === -1 || source === 0) {
    throw new ToolError('A stdio entry names a descriptor this process does not have open.', 'VALIDATION_ERROR')
  }

  const self = api.GetCurrentProcess()
  const copy = [0]

  if (api.DuplicateHandle(self, source, self, copy, 0, 1, DUPLICATE_SAME_ACCESS) === 0) {
    throw new Win32Error('DuplicateHandle', api.GetLastError())
  }

  return copy[0] ?? 0
}

const hostStream = (slot: ISlot | undefined, direction: 'read' | 'write'): Socket | null => {
  if (slot?.hostFd === null || slot?.hostFd === undefined) {
    return null
  }

  return new Socket({ fd: slot.hostFd, readable: direction === 'read', writable: direction === 'write' })
}

const createJob = (api: IWin32): number => {
  const job = api.CreateJobObjectW(null, null)

  if (job === 0) {
    throw new Win32Error('CreateJobObjectW', api.GetLastError())
  }

  const isLimited =
    api.SetInformationJobObject(
      job,
      JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
      { BasicLimitInformation: { LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE } },
      api.sizes.extendedLimit
    ) !== 0

  if (!isLimited) {
    const code = api.GetLastError()
    api.CloseHandle(job)
    throw new Win32Error('SetInformationJobObject', code)
  }

  return job
}

const createSuspended = (
  api: IWin32,
  launch: IWindowsLaunch,
  commandLine: Buffer,
  environment: Buffer,
  job: number,
  slots: ISlot[]
): IProcessInformation => {
  const size = [0]
  api.InitializeProcThreadAttributeList(null, 2, 0, size)

  if (api.GetLastError() !== ERROR_INSUFFICIENT_BUFFER) {
    throw new Win32Error('InitializeProcThreadAttributeList', api.GetLastError())
  }

  const list = Buffer.alloc(size[0] ?? 0)

  if (api.InitializeProcThreadAttributeList(list, 2, 0, size) === 0) {
    throw new Win32Error('InitializeProcThreadAttributeList', api.GetLastError())
  }

  // UpdateProcThreadAttribute keeps pointers to these buffers, not copies, so they live until CreateProcessW returns.
  const handles = Buffer.alloc(HANDLE_BYTES * slots.length)
  const jobs = Buffer.alloc(HANDLE_BYTES)

  try {
    slots.forEach(({ inheritable }, index) => handles.writeBigInt64LE(BigInt(inheritable), index * HANDLE_BYTES))
    jobs.writeBigInt64LE(BigInt(job))

    for (const [attribute, value] of [
      [PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles],
      [PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs],
    ] as const) {
      if (api.UpdateProcThreadAttribute(list, 0, attribute, value, value.length, null, null) === 0) {
        throw new Win32Error('UpdateProcThreadAttribute', api.GetLastError())
      }
    }

    const info: Partial<IProcessInformation> = {}

    const isCreated =
      api.CreateProcessW(
        launch.program,
        commandLine,
        null,
        null,
        1,
        CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW,
        environment,
        launch.cwd,
        {
          cb: api.sizes.startupInfoEx,
          dwFlags: STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW,
          wShowWindow: SW_HIDE,
          hStdInput: slots[0]?.inheritable ?? 0,
          hStdOutput: slots[1]?.inheritable ?? 0,
          hStdError: slots[2]?.inheritable ?? 0,
          lpAttributeList: list,
        },
        info
      ) !== 0

    if (!isCreated || info.hProcess === undefined || info.hThread === undefined || info.dwProcessId === undefined) {
      throw spawnError(launch, api.GetLastError())
    }

    return { hProcess: info.hProcess, hThread: info.hThread, dwProcessId: info.dwProcessId, dwThreadId: 0 }
  } finally {
    api.DeleteProcThreadAttributeList(list)
  }
}

// A start Windows refused, reported as Node's spawn reports one: `spawn <program> <code>`, with the errno libuv gives
// the same Windows error, so a missing working folder (ERROR_DIRECTORY) reads ENOENT, as from spawn.
const spawnError = (launch: IWindowsLaunch, windowsCode: number): NodeJS.ErrnoException => {
  const { errno, code } = errnoOf(windowsCode)

  return Object.assign(new Error(`spawn ${launch.program} ${code}`), {
    errno,
    code,
    syscall: `spawn ${launch.program}`,
    path: launch.program,
    spawnargs: [...launch.args],
  })
}

// The command line as the C runtime's argument parser reads it back into the same argv (Microsoft, "Parsing C
// command-line arguments"): an argument with a space, tab, newline, vertical tab or quote, or an empty one, is quoted;
// inside quotes a quote is escaped and the backslashes before a quote, or before the closing quote, are doubled.
export const commandLineOf = (program: string, args: readonly string[]): Buffer => {
  const words = [program, ...args]

  for (const word of words) {
    assertCarried(word, 'An argument')
  }

  const line = words.map(quoteArgument).join(' ')

  // UTF-16 code units, as CreateProcessW counts them, plus the terminating NUL.
  if (line.length + 1 > MAX_COMMAND_LINE_CHARS) {
    throw new ToolError(
      `The command line is ${line.length + 1} characters, past the ${MAX_COMMAND_LINE_CHARS} Windows allows; pass ` +
        'less in the arguments.',
      'VALIDATION_ERROR'
    )
  }

  return Buffer.from(`${line}\0`, 'utf16le')
}

export const quoteArgument = (argument: string): string => {
  if (argument !== '' && !/[ \t\n\v"]/u.test(argument)) {
    return argument
  }

  let quoted = '"'
  let backslashes = 0

  for (const character of argument) {
    if (character === '\\') {
      backslashes += 1
      continue
    }

    quoted += character === '"' ? `${'\\'.repeat(backslashes * 2 + 1)}"` : `${'\\'.repeat(backslashes)}${character}`
    backslashes = 0
  }

  return `${quoted}${'\\'.repeat(backslashes * 2)}"`
}

// The environment block CreateProcessW takes with CREATE_UNICODE_ENVIRONMENT: NAME=value entries, each NUL-terminated,
// sorted by name without regard to case, the block ended by one more NUL; libuv's required variables are added from this
// process when the given environment lacks them, as Node's spawn adds them.
export const environmentBlock = (env: NodeJS.ProcessEnv): Buffer => {
  const entries = new Map<string, [string, string]>()

  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) {
      continue
    }

    assertCarried(name, 'An environment name')
    assertCarried(value, `The value of ${name}`)
    entries.set(name.toUpperCase(), [name, value])
  }

  for (const name of REQUIRED_VARIABLES) {
    const value = process.env[name]

    if (!entries.has(name) && value !== undefined) {
      entries.set(name, [name, value])
    }
  }

  const sorted = [...entries.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  const block = sorted.map(([, [name, value]]) => `${name}=${value}\0`).join('')

  return Buffer.from(`${block}\0`, 'utf16le')
}

const assertCarried = (text: string, what: string): void => {
  if (text.includes('\0')) {
    throw new ToolError(`${what} holds a NUL character, which a Windows command line cannot carry.`, 'VALIDATION_ERROR')
  }
}

const watch = (child: WindowsChild, pollMs: number): void => {
  watched.add(child)

  poller ??= setInterval(() => {
    for (const each of watched) {
      if (each.checkExit()) {
        watched.delete(each)
      }
    }

    if (watched.size === 0) {
      clearInterval(poller)
      poller = undefined
    }
  }, pollMs)
}
