// Which program a headless spawn runs, the options every headless spawn takes, and environment names. Windows compares
// environment names without regard to case and finds programs through PATHEXT; POSIX keeps exact names and the system's
// own PATH search.
import { statSync } from 'node:fs'
import { extname, isAbsolute, resolve } from 'node:path'

import { hasErrorCode, ToolError } from './errors.js'

const isWindows = process.platform === 'win32'

// Windows runs only these as programs of their own; CreateProcessW starts nothing else directly.
export const EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set(['.exe', '.com'])

// Batch files, which only cmd.exe runs: an npm shim is one, and the process it starts is not the program itself.
export const SHIM_EXTENSIONS: ReadonlySet<string> = new Set(['.cmd', '.bat'])

// A PATHEXT entry that is a plain extension: a dot and a name with no further dot, no folder or drive separator, no
// stream or wildcard character and no NUL, so appending it to a program's name can only name that program.
const PLAIN_EXTENSION = /^\.[^.\\/:*?"<>|\0]+$/u

// A program named relative to the current folder of a drive (`C:tool.exe`), which Windows keeps per drive and this
// process's own environment decides.
const DRIVE_RELATIVE = /^[A-Za-z]:(?![\\/])/u

// The PATH quotes libuv's Windows search strips around an entry (src/win/process.c, search_path).
const PATH_QUOTES = new Set(['"', "'"])

// The options every headless spawn and execFile of the kit takes: no console window on Windows, where a console
// program started without it gets a visible window of its own; ignored on POSIX.
export const HEADLESS_SPAWN = { windowsHide: true } as const

// The key an environment name is compared by: the name itself on POSIX; on Windows its upper case taken one UTF-16 unit
// at a time, as Windows upcases a name (a unit whose upper case is longer, such as ß, stays as it is).
export const environmentKey = (name: string): string =>
  isWindows
    ? name
        .split('')
        .map((unit) => {
          const upper = unit.toUpperCase()

          return upper.length === 1 ? upper : unit
        })
        .join('')
    : name

// The value of an environment variable as a child given this environment sees it: by its exact name on POSIX; on
// Windows the value of the last spelling of the name in the object's order that has one, the precedence
// mergeEnvironment and a launch's environment block give, so the program found and the environment passed agree.
export const environmentValue = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const wanted = environmentKey(name)
  let found: string | undefined

  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && environmentKey(key) === wanted) {
      found = value
    }
  }

  return found
}

// `base` with `overrides` over it, without the names in `remove` and without undefined values. POSIX compares names
// exactly. Windows compares them without regard to case: an override replaces every spelling of its name and keeps its
// own, a later spelling replaces an earlier one, and a removed name drops every spelling, so neither a duplicate nor a
// stray variant reaches a child.
export const mergeEnvironment = (
  base: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, string | undefined>>,
  remove: readonly string[] = []
): Record<string, string> => {
  const merged = new Map<string, [string, string]>()
  const removed = new Set(remove.map(environmentKey))

  for (const source of [base, overrides]) {
    for (const [name, value] of Object.entries(source)) {
      if (value === undefined) {
        continue
      }

      merged.set(environmentKey(name), [name, value])
    }
  }

  return Object.fromEntries([...merged].filter(([key]) => !removed.has(key)).map(([, entry]) => entry))
}

// The environment a Windows launch resolves its program in and passes on: one spelling per name, by mergeEnvironment's
// precedence. POSIX: the environment as given.
export const launchEnvironment = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  isWindows ? mergeEnvironment(env, {}) : env

// The program a spawn in the folder `cwd` should start. POSIX: `program` unchanged, found by the system's own search as
// today (a name with a slash is taken relative to the child's folder). Windows: the absolute path of a real executable,
// found the way a user expects from a command line but never through the current folder: a name with a folder in it is
// taken relative to `cwd` and checked itself; a bare name is looked for in each absolute PATH folder in order (PATH read
// as libuv's own search reads it, quotes included), each with the PATHEXT extensions in order when it has none. The first
// file found decides: a .exe or .com is the program; a .cmd or .bat is a shim, refused, since what it starts would not be
// the program a caller registers; any other kind is refused; nothing found is a validation error that names the program.
// A name relative to a drive's own current folder (`C:tool.exe`), and a PATHEXT entry that is not a plain extension,
// are refused.
export const resolveProgram = (program: string, env: NodeJS.ProcessEnv, cwd: string): string => {
  if (!isWindows) {
    return program
  }

  if (program === '' || program.includes('\0')) {
    throw new ToolError('The program to start is empty or holds a NUL character.', 'VALIDATION_ERROR')
  }

  if (DRIVE_RELATIVE.test(program)) {
    throw new ToolError(
      `The program ${program} is named relative to the current folder of its drive, which this process decides; name ` +
        'it with its full path.',
      'VALIDATION_ERROR'
    )
  }

  const extensions = extname(program) === '' ? pathExtensions(env) : ['']
  const hasFolder = isAbsolute(program) || /[\\/]/u.test(program)
  // A name with a folder is taken from the launch folder once: the candidate below resolves against cwd already, so the
  // folder here is none. PATH folders are absolute, so cwd does not reach them.
  const folders = hasFolder ? [''] : searchPath(env)

  for (const folder of folders) {
    for (const extension of extensions) {
      const candidate = resolve(cwd, folder, `${program}${extension}`)

      if (isFile(candidate)) {
        return acceptFound(program, candidate)
      }
    }
  }

  throw new ToolError(
    hasFolder
      ? `The program ${program} does not exist in ${cwd}.`
      : `The program ${program} is not installed or not on PATH (searched ${folders.length} folders of PATH).`,
    'VALIDATION_ERROR'
  )
}

const acceptFound = (program: string, found: string): string => {
  const extension = extname(found).toLowerCase()

  if (EXECUTABLE_EXTENSIONS.has(extension)) {
    return found
  }

  if (SHIM_EXTENSIONS.has(extension)) {
    throw new ToolError(
      `The program ${program} resolves to ${found}, a ${extension} shim that only cmd.exe runs. Install the real ` +
        'executable (for Claude Code, its native Windows installer) or point the variable that names it at the .exe.',
      'VALIDATION_ERROR'
    )
  }

  throw new ToolError(
    `The program ${program} resolves to ${found}, which is not an executable (.exe or .com).`,
    'VALIDATION_ERROR'
  )
}

// The absolute folders of PATH in order. The value is split as libuv 1.52.1's search_path splits it: an entry that
// starts with a quote runs to the next same quote and then to the next semicolon, a quote is stripped from each end, and
// empty entries are skipped. A relative entry (the current folder, `.`, or a drive's own one, `C:bin`) is skipped.
const searchPath = (env: NodeJS.ProcessEnv): string[] => {
  const path = environmentValue(env, 'PATH')

  if (path === undefined) {
    throw new ToolError(
      'PATH is not set in the environment given to the program, so it cannot be found.',
      'VALIDATION_ERROR'
    )
  }

  const folders: string[] = []
  let end = 0

  while (end < path.length) {
    if (end !== 0 || path.startsWith(';')) {
      end += 1
    }

    const start = end

    if (PATH_QUOTES.has(path[start] ?? '')) {
      const closing = path.indexOf(path[start] ?? '', start + 1)
      end = closing === -1 ? path.length : closing
    }

    const separator = path.indexOf(';', end)
    end = separator === -1 ? path.length : separator

    if (end === start) {
      continue
    }

    let folder = path.slice(start, end)
    folder = PATH_QUOTES.has(folder[0] ?? '') ? folder.slice(1) : folder
    folder = PATH_QUOTES.has(folder.at(-1) ?? '') ? folder.slice(0, -1) : folder

    if (isAbsolute(folder)) {
      folders.push(folder)
    }
  }

  return folders
}

const pathExtensions = (env: NodeJS.ProcessEnv): string[] => {
  const value = environmentValue(env, 'PATHEXT')

  if (value === undefined) {
    throw new ToolError(
      'PATHEXT is not set in the environment given to the program, so its extension cannot be found; Windows sets it ' +
        'for every account.',
      'VALIDATION_ERROR'
    )
  }

  const extensions = value.split(';').filter((extension) => extension !== '')
  const unsafe = extensions.find((extension) => !PLAIN_EXTENSION.test(extension))

  if (unsafe !== undefined) {
    throw new ToolError(
      `PATHEXT holds ${JSON.stringify(unsafe)}, which is not a plain extension (a dot and a name with no dot, folder, ` +
        'drive or stream separator); correct PATHEXT.',
      'VALIDATION_ERROR'
    )
  }

  return extensions
}

// A missing candidate is the search going on; any other failure to look is reported.
const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile()
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')) {
      return false
    }

    throw error
  }
}
