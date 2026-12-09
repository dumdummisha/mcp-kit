import { randomUUID } from 'node:crypto'
import { type Dirent, type Stats } from 'node:fs'
import { lstat, mkdir, readdir, readlink, realpath, rename, symlink, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'

import { errorMessage, hasErrorCode } from './errors.js'
import { ifPresent } from './fs.js'
import { Logger } from './logger.js'
import { withFileLock } from './sqlite-lock.js'

const logger = new Logger('ClientFiles')

// The variables that move the clients' folders; nothing else but HOME decides where a sync writes.
export const CLIENT_FOLDER_VARIABLES = ['CLAUDE_CONFIG_DIR', 'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME'] as const

// Where a sync reads the package's files from and where it links them.
export interface ISyncContext {
  // The package folder that holds skills/ and commands/.
  packageRoot: string
  home: string
  // Read for CLIENT_FOLDER_VARIABLES.
  env: NodeJS.ProcessEnv
  // Runs once the sync holds its locks, before it reads the package or changes a folder: a test pauses a writer there
  // to show what the locks keep out.
  onLocked?: () => Promise<void>
}

// A name the package wants in a client folder that something else holds; the sync leaves it as it is.
export interface IClientFileConflict {
  path: string
  // What is there: "a folder", "a file", "a special file" or "a link to <path>".
  found: string
  // The path the package's link would point at.
  wanted: string
}

export interface ISyncResult {
  linked: string[]
  replaced: string[]
  removed: string[]
  conflicts: IClientFileConflict[]
  // One sentence per client folder or name the sync could not work on; the rest is still synced.
  failures: string[]
}

// A client folder, created and resolved: its real path keys its lock and resolves relative link targets.
interface IDestination {
  kind: string
  folder: string
  physical: string
}

// The real path the operating system reaches through a link. For a broken link it is the real path of the deepest
// existing folder on the way, with the missing names after it.
interface IReached {
  path: string
  isMissing: boolean
}

// A wanted name in one destination: free, already the package's link, the package's own link elsewhere, or another's.
type Claim = { type: 'absent' } | { type: 'linked' } | { type: 'own' } | { type: 'taken'; found: string }

// The context of the running server: its entry is <package>/dist/cli.js (or <package>/src/cli.ts), so the package is
// the folder above the entry's folder, with links resolved, so a server started through a linked path finds its own
// links.
export const processSyncContext = async (): Promise<ISyncContext> => {
  const [, entry] = process.argv

  if (entry === undefined) {
    throw new Error('The process has no entry script, so the package folder holding skills/ and commands/ is unknown')
  }

  return { packageRoot: dirname(dirname(await realpath(entry))), home: homedir(), env: process.env }
}

// Links each skill folder skills/<name>/ of the package into the skill folders the clients read, and each command file
// commands/<name>.md into their command folders, as whole-folder and whole-file symbolic links:
// - <claude>/skills: Claude Code and OpenCode; ~/.agents/skills: Codex, Antigravity and OpenCode. Claude Code reads no
//   other global folder and Codex and Antigravity do not read ~/.claude/skills, so these two reach all four clients
//   (measured 2026-12-09 with Claude Code 2.1.339, OpenCode 2.4.5, Codex 0.174.0 and Antigravity 1.5.25).
// - <claude>/commands: Claude Code; <opencode>/commands: OpenCode. Codex and Antigravity read no command folder
//   (measured, same date).
// A link is the package's own when the real path the operating system reaches through it is inside the real path of
// the package's skills/ (for a skill) or commands/ (for a command) folder. A name is claimed in all its folders
// together: when any of them holds it for something else (another link, broken or not, or a file or folder), the
// name is a conflict and the sync adds or replaces no link for it anywhere. Otherwise it creates the missing links and
// replaces own links that point elsewhere. It removes an own link whose target is gone (a skill the package dropped),
// and never a link that reaches an existing file. Each client folder is locked by its real path, in one order, so every
// writer of a folder waits for every other, whatever HOME it runs with. Each change, conflict and failure is logged
// when it happens and returned; a folder the sync cannot use is a failure, and the other folders are still synced.
export const syncClientFiles = async ({ packageRoot, home, env, onLocked }: ISyncContext): Promise<ISyncResult> => {
  const root = await realpath(packageRoot)
  const claude = (): string => configFolder(env, 'CLAUDE_CONFIG_DIR') ?? join(home, '.claude')

  // OPENCODE_CONFIG_DIR first, so an XDG_CONFIG_HOME it overrides is never read.
  const opencode = (): string =>
    configFolder(env, 'OPENCODE_CONFIG_DIR') ??
    join(configFolder(env, 'XDG_CONFIG_HOME') ?? join(home, '.config'), 'opencode')

  const kinds = [
    {
      kind: 'skills',
      counts: (entry: Dirent) => entry.isDirectory(),
      folders: [() => join(claude(), 'skills'), () => join(home, '.agents', 'skills')],
    },
    {
      kind: 'commands',
      counts: (entry: Dirent) => entry.isFile() && entry.name.endsWith('.md'),
      folders: [() => join(claude(), 'commands'), () => join(opencode(), 'commands')],
    },
  ]

  const result: ISyncResult = { linked: [], replaced: [], removed: [], conflicts: [], failures: [] }
  const destinations: IDestination[] = []

  const fail = (error: unknown): void => {
    const failure = errorMessage(error)
    result.failures.push(failure)
    logger.error(`Linking into a client folder failed: ${failure}`)
  }

  // Every folder is created (the client may be installed later) and resolved before any lock: its real path names its
  // lock, so writers that reach one folder through different paths share one lock.
  for (const { kind, folders } of kinds) {
    for (const folderOf of folders) {
      try {
        const folder = folderOf()
        await mkdir(folder, { recursive: true })
        destinations.push({ kind, folder, physical: await realpath(folder) })
      } catch (error) {
        fail(error)
      }
    }
  }

  const locks = [...new Set(destinations.map(({ physical }) => lockPath(physical)))].sort()

  await withFileLocks(locks, async () => {
    await onLocked?.()

    // The package is read under the locks, so a start that waited never applies what the package held before.
    for (const { kind, counts } of kinds) {
      const source = join(root, kind)
      const realSource = (await ifPresent(realpath(source))) ?? source
      const names = await entryNames(source, counts)
      const targets = destinations.filter((destination) => destination.kind === kind)

      for (const name of names) {
        await claimName(name, join(source, name), targets, realSource, result).catch(fail)
      }

      for (const destination of targets) {
        await prune(destination, names, realSource, result).catch(fail)
      }
    }
  })

  return result
}

// Beside the folder, not in it, so no client reads the lock as a skill or a command.
const lockPath = (physical: string): string => join(dirname(physical), `.${basename(physical)}.mcp-kit.lock`)

// Takes the locks one after another in the order given, the same sorted order in every writer, so two writers never
// hold one lock each while waiting for the other's.
const withFileLocks = async (paths: string[], run: () => Promise<void>): Promise<void> => {
  const [first, ...rest] = paths

  if (first === undefined) {
    await run()

    return
  }

  await withFileLock(first, () => withFileLocks(rest, run))
}

// Claude Code takes its folder from CLAUDE_CONFIG_DIR, defaulting to ~/.claude, and refuses a value that is not an
// absolute path (Claude Code 2.1.339's own messages). OpenCode takes its folder from OPENCODE_CONFIG_DIR, else
// $XDG_CONFIG_HOME/opencode, else ~/.config/opencode, and ignores an empty XDG_CONFIG_HOME (measured with
// `opencode debug paths config`, OpenCode 2.4.5). An empty value counts as unset; a relative one is refused, since the
// client resolves it against its own working folder, which the server does not share.
const configFolder = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const value = env[name]

  if (value === undefined || value === '') {
    return undefined
  }

  if (!isAbsolute(value)) {
    throw new Error(`${name} is "${value}", not an absolute path, so the folder the client reads is unknown`)
  }

  return value
}

// The sorted names of the entries a package folder holds that count, or none when the package has no such folder.
const entryNames = async (folder: string, counts: (entry: Dirent) => boolean): Promise<string[]> => {
  const entries = (await ifPresent(readdir(folder, { withFileTypes: true }))) ?? []

  return entries
    .filter(counts)
    .map((entry) => entry.name)
    .sort()
}

const claimName = async (
  name: string,
  target: string,
  destinations: IDestination[],
  realSource: string,
  result: ISyncResult
): Promise<void> => {
  const realTarget = await realpath(target)
  const paths = destinations.map(({ folder }) => join(folder, name))
  const claims: Claim[] = []

  for (const { folder, physical } of destinations) {
    claims.push(await claimOf(join(folder, name), physical, realTarget, realSource))
  }

  if (claims.some((claim) => claim.type === 'taken')) {
    claims.forEach((claim, index) => {
      if (claim.type === 'taken') {
        const path = paths[index] ?? ''
        result.conflicts.push({ path, found: claim.found, wanted: target })

        logger.warn(
          `Left ${path} as it is: it is ${claim.found}, and this server wants a link to ${target} there, so it adds ` +
            "no link for this name in any client folder. Move it away and run the server's sync command to link it."
        )
      }
    })

    return
  }

  for (const [index, claim] of claims.entries()) {
    const path = paths[index] ?? ''

    if (claim.type === 'absent') {
      await symlink(target, path)
      result.linked.push(path)
      logger.log(`Linked ${path}`)
    }

    if (claim.type === 'own') {
      await replaceLink(path, target)
      result.replaced.push(path)
      logger.log(`Replaced the link at ${path}`)
    }
  }
}

const claimOf = async (path: string, physical: string, realTarget: string, realSource: string): Promise<Claim> => {
  const stats = await ifPresent(lstat(path))

  if (stats === undefined) {
    return { type: 'absent' }
  }

  if (!stats.isSymbolicLink()) {
    return { type: 'taken', found: entryKind(stats) }
  }

  const reached = await reachedThrough(path, physical)

  if (reached !== undefined && !reached.isMissing && reached.path === realTarget) {
    return { type: 'linked' }
  }

  if (reached !== undefined && reached.path.startsWith(`${realSource}${sep}`)) {
    return { type: 'own' }
  }

  return { type: 'taken', found: `a link to ${reached?.path ?? (await readlink(path))}` }
}

// Removes the destination's own links whose target is gone and whose name the package no longer wants.
const prune = async (
  { folder, physical }: IDestination,
  names: string[],
  realSource: string,
  result: ISyncResult
): Promise<void> => {
  for (const name of (await readdir(folder)).sort()) {
    const path = join(folder, name)

    if (names.includes(name) || !(await lstat(path)).isSymbolicLink()) {
      continue
    }

    const reached = await reachedThrough(path, physical)

    if (reached?.isMissing === true && reached.path.startsWith(`${realSource}${sep}`)) {
      await unlink(path)
      result.removed.push(path)
      logger.log(`Removed ${path}: its target in the package is gone`)
    }
  }
}

// What the operating system reaches through the link, never the stored text: a target such as dir/link/../name passes
// through link before "..". A relative target starts from the folder that physically holds the link. A broken link
// reaches the real path of the deepest existing folder on the way plus the missing names; undefined when a missing part
// is "." or "..", or the link loops, since then no path can be named.
const reachedThrough = async (path: string, physical: string): Promise<IReached | undefined> => {
  try {
    const real = await realpathIfReached(path)

    if (real !== undefined) {
      return { path: real, isMissing: false }
    }

    const text = await readlink(path)
    const missing: string[] = []
    let current = isAbsolute(text) ? text : `${physical}${sep}${text}`
    let ancestor = await realpathIfReached(current)

    while (ancestor === undefined) {
      const name = basename(current)

      if (name === '' || name === '.' || name === '..') {
        return undefined
      }

      missing.unshift(name)
      current = dirname(current)
      ancestor = await realpathIfReached(current)
    }

    return { path: join(ancestor, ...missing), isMissing: true }
  } catch (error) {
    if (hasErrorCode(error, 'ELOOP')) {
      return undefined
    }

    throw error
  }
}

// The real path, or undefined when nothing is there (a missing name, or a file where a folder should be).
const realpathIfReached = (path: string): Promise<string | undefined> =>
  realpath(path).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')) {
      return undefined
    }

    throw error
  })

// A new link made beside the old one and renamed over it, so a client reading the folder sees the old link or the new
// one, never neither. A failed rename removes the new link, so nothing is left behind.
const replaceLink = async (path: string, target: string): Promise<void> => {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)

  await symlink(target, temporary)

  try {
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary)
    throw error
  }
}

const entryKind = (stats: Stats): string =>
  stats.isDirectory() ? 'a folder' : stats.isFile() ? 'a file' : 'a special file'
