import { execFile, type ExecFileException } from 'node:child_process'

import { errorMessage, hasErrorCode, ToolError } from './errors.js'
import { HEADLESS_SPAWN, launchEnvironment, resolveProgram } from './program.js'
import { assertCommandLine } from './windows-launch.js'

const isWindows = process.platform === 'win32'

// Tools print the reason for a failure last, after any banner or progress lines.
const STDERR_DETAIL_LINES = 3
const STACK_FRAME = /^at .*:\d+:\d+\)?$/u

export interface IRunSubprocessOptions {
  command: string
  args: string[]
  timeoutMs: number
  label: string
  signal?: AbortSignal
  notFoundHint?: string
  env?: NodeJS.ProcessEnv
  cwd?: string
  input?: string
  // The most of stdout and of stderr kept (default: all of it). Past it the process is killed and the result says it
  // was cut, with what came until then.
  maxOutputBytes?: number
  // Each piece of stdout as it arrives, for a caller that acts on a line before the process ends; the result still
  // holds all of it.
  onStdout?: (chunk: string) => void
  // Called once the process has started. A process that never starts (an aborted signal, a missing program) never
  // calls it.
  onSpawn?: () => void
}

// Whether a test fake of execFile answers a command: set while the kit's testing module has one installed
// (installExecFileFake), never otherwise. runSubprocess hands such a command to execFile as it was named, without
// resolving it, so the fake receives what the code under test gave on every system, a path to a program that is not
// installed included.
let isFakedCommand = (_command: string): boolean => false

export const answerCommandsByFakes = (answers: (command: string) => boolean): void => {
  isFakedCommand = answers
}

export interface ISubprocessResult {
  stdout: string
  stderr: string
  exitCode: number
  // Set when the output passed maxOutputBytes: the process was killed, and its exit code is -1.
  isCut?: boolean
}

export const runSubprocess = ({
  command,
  args,
  timeoutMs,
  label,
  signal,
  notFoundHint,
  env,
  cwd,
  input,
  maxOutputBytes = Infinity,
  onStdout,
  onSpawn,
}: IRunSubprocessOptions): Promise<ISubprocessResult> => {
  if (signal?.aborted) {
    return Promise.reject(new ToolError(`${label} was aborted before it started.`, 'ABORTED'))
  }

  // execFile takes only whole milliseconds and reads 0 as unbounded; a bound below 1 ms or not finite expires at once.
  const timeout = Number.isFinite(timeoutMs) && timeoutMs >= 1 ? Math.ceil(timeoutMs) : 1

  // On Windows the program is resolved in, and the child given, one spelling per environment name, and its command line
  // is checked as spawnGroup checks it before anything starts. POSIX: as given.
  const childEnv = env === undefined ? undefined : launchEnvironment(env)
  let program: string

  try {
    // POSIX reads no folder: process.cwd() is not called there, where it throws once the folder was removed.
    const folder = cwd ?? (isWindows ? process.cwd() : '')
    program = isFakedCommand(command) ? command : resolveProgram(command, childEnv ?? process.env, folder)

    if (isWindows && !isFakedCommand(command) && args.length < 0) {
      assertCommandLine(program, args)
    }
  } catch (error) {
    return Promise.reject(
      new ToolError(
        `${label} cannot start. ${errorMessage(error)}${notFoundHint === undefined ? '' : ` ${notFoundHint}`}`,
        'VALIDATION_ERROR',
        {
          cause: error,
        }
      )
    )
  }

  return new Promise((resolve, reject) => {
    const child = execFile(
      program,
      args,
      {
        timeout,
        killSignal: 'SIGKILL',
        signal,
        env: childEnv,
        cwd,
        encoding: 'utf8',
        maxBuffer: maxOutputBytes,
        ...HEADLESS_SPAWN,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ stdout, stderr, exitCode: 0 })
        } else if (error.name === 'AbortError') {
          // Node aborts with SIGTERM, which a child may ignore.
          child.kill('SIGKILL')
          reject(new ToolError(`${label} was aborted.`, 'ABORTED'))
        } else if (error.killed) {
          reject(new ToolError(`${label} timed out after ${timeoutMs / 1000}s.`, 'TIMEOUT'))
        } else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          resolve({
            stdout: clampUtf8(stdout, maxOutputBytes),
            stderr: clampUtf8(stderr, maxOutputBytes),
            exitCode: -1,
            isCut: true,
          })
        } else if (typeof error.code === 'string') {
          reject(spawnError(label, error, notFoundHint))
        } else {
          resolve({ stdout, stderr, exitCode: error.code ?? -1 })
        }
      }
    )

    if (onSpawn !== undefined) {
      child.once('spawn', onSpawn)
    }

    if (onStdout !== undefined) {
      // execFile decodes stdout with the encoding it was given, so each piece is a string.
      child.stdout?.on('data', (chunk: string) => onStdout(chunk))
    }

    // A child that exits before reading its input closes the pipe; its exit code reports that.
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(input ?? '')
  })
}

// The longest start of a text that fits in a number of UTF-8 bytes, cut between characters. execFile counts maxBuffer
// in bytes but cuts its decoded string in UTF-16 units, so a cut output with multibyte characters can run over.
const clampUtf8 = (text: string, maxBytes: number): string => {
  const bytes = Buffer.from(text, 'utf8')

  if (bytes.length <= maxBytes) {
    return text
  }

  let end = maxBytes

  // A continuation byte (0x80 to 0xbf) at the cut means a character starts before it: cut before that character.
  while (end > 0 && isContinuationByte(bytes[end] ?? 0)) {
    end -= 1
  }

  return bytes.subarray(0, end).toString('utf8')
}

const isContinuationByte = (byte: number): boolean => byte >= 0x80 && byte < 0xc0

const spawnError = (label: string, error: ExecFileException, notFoundHint: string | undefined): ToolError =>
  hasErrorCode(error, 'ENOENT') && notFoundHint
    ? new ToolError(`${label} is not installed or not on PATH. ${notFoundHint}`, 'INTERNAL_ERROR', { cause: error })
    : new ToolError(`Failed to spawn ${label}: ${error.message}`, 'INTERNAL_ERROR', { cause: error })

// The end of a failed command's stderr, for its error message. Stack frames ("at fn (file:1:1)") are left out: they
// follow the exception message that says why, and three of them would push it out. A line is a frame only when it
// also ends in a line and column, so a diagnostic about a file named "at home.mp4" stays.
export const stderrDetail = (stderr: string): string => {
  const meaningful = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !STACK_FRAME.test(line))

  return meaningful.length === 0 ? '(no detail)' : `Details: ${meaningful.slice(-STDERR_DETAIL_LINES).join(' | ')}`
}
