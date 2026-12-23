// Which program a headless spawn runs, the options every headless spawn takes, and environment names. Windows compares
// environment names without regard to case and finds programs through PATHEXT; POSIX keeps exact names and the system's
// own PATH search.
import { statSync } from 'node:fs'
import { delimiter, extname, isAbsolute, resolve } from 'node:path'

import { hasErrorCode, ToolError } from './errors.js'

const isWindows = process.platform === 'win32'

// Windows runs only these as programs of their own; CreateProcessW starts nothing else directly.
const EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set(['.exe', '.com'])

// Batch files, which only cmd.exe runs: an npm shim is one, and the process it starts is not the program itself.
const SHIM_EXTENSIONS: ReadonlySet<string> = new Set(['.cmd', '.bat'])

// The options every headless spawn and execFile of the kit takes: no console window on Windows, where a console
// program started without it gets a visible window of its own; ignored on POSIX.
export const HEADLESS_SPAWN = { windowsHide: true } as const

// The value of an environment variable: by its exact name on POSIX, by the name that matches without regard to case on
// Windows, as Windows reads its environment.
export const environmentValue = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  if (!isWindows) {
    return env[name]
  }

  const wanted = name.toUpperCase()

  return Object.entries(env).find(([key]) => key.toUpperCase() === wanted)?.[1]
}

// `base` with `overrides` over it, without the names in `remove` and without undefined values. POSIX compares names
// exactly. Windows compares them without regard to case: an override replaces every spelling of its name and keeps its
// own, and a removed name drops every spelling, so neither a duplicate nor a stray variant reaches a child.
export const mergeEnvironment = (
  base: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, string | undefined>>,
  remove: readonly string[] = []
): Record<string, string> => {
  const keyOf = (name: string): string => (isWindows ? name.toUpperCase() : name)
  const merged = new Map<string, [string, string]>()
  const removed = new Set(remove.map(keyOf))

  for (const source of [base, overrides]) {
    for (const [name, value] of Object.entries(source)) {
      if (value === undefined) {
        continue
      }

      merged.set(keyOf(name), [name, value])
    }
  }

  return Object.fromEntries([...merged].filter(([key]) => !removed.has(key)).map(([, entry]) => entry))
}

// The program a spawn should start. POSIX: `program` unchanged, found by the system's own PATH search as today.
// Windows: the absolute path of a real executable, found the way a user expects from a command line but never through
// the current folder: a name with a folder in it is checked itself; a bare name is looked for in each PATH folder in
// order, each with the PATHEXT extensions in order when it has none. The first file found decides: a .exe or .com is the
// program; a .cmd or .bat is a shim, refused, since what it starts would not be the program a caller registers; any
// other kind is refused; nothing found is a validation error that names the program.
export const resolveProgram = (program: string, env: NodeJS.ProcessEnv): string => {
  if (!isWindows) {
    return program
  }

  if (program === '' || program.includes('\0')) {
    throw new ToolError('The program to start is empty or holds a NUL character.', 'VALIDATION_ERROR')
  }

  const extensions = extname(program) === '' ? pathExtensions(env) : ['']
  const hasFolder = isAbsolute(program) || /[\\/]/u.test(program)
  const folders = hasFolder ? [''] : searchPath(env)

  for (const folder of folders) {
    for (const extension of extensions) {
      const candidate = resolve(folder, `${program}${extension}`)

      if (isFile(candidate)) {
        return acceptFound(program, candidate)
      }
    }
  }

  throw new ToolError(
    hasFolder
      ? `The program ${program} does not exist.`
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

const searchPath = (env: NodeJS.ProcessEnv): string[] => {
  const path = environmentValue(env, 'PATH')

  if (path === undefined) {
    throw new ToolError(
      'PATH is not set in the environment given to the program, so it cannot be found.',
      'VALIDATION_ERROR'
    )
  }

  return path.split(delimiter).filter((folder) => folder !== '' && isAbsolute(folder))
}

const pathExtensions = (env: NodeJS.ProcessEnv): string[] => {
  const extensions = environmentValue(env, 'PATHEXT')

  if (extensions === undefined) {
    throw new ToolError(
      'PATHEXT is not set in the environment given to the program, so its extension cannot be found; Windows sets it ' +
        'for every account.',
      'VALIDATION_ERROR'
    )
  }

  return extensions.split(delimiter).filter((extension) => extension.startsWith('.'))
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
