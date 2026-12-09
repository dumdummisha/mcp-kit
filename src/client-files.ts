import { randomUUID } from 'node:crypto'
import { type Dirent } from 'node:fs'
import { lstat, mkdir, readdir, readlink, realpath, rename, symlink, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

import { errorMessage } from './errors.js'
import { ifPresent, statIfPresent } from './fs.js'
import { Logger } from './logger.js'
import { ensurePrivateDirectory } from './private-files.js'
import { withFileLock } from './sqlite-lock.js'

const logger = new Logger('ClientFiles')

// The variables that move the clients' folders; nothing else but HOME decides where a sync writes.
export const CLIENT_FOLDER_VARIABLES = ['CLAUDE_CONFIG_DIR', 'OPENCODE_CONFIG_DIR', 'XDG_CONFIG_HOME'] as const

// The kit's private folder in the home, holding the lock every server's sync takes, whichever package it serves.
const KIT_FOLDER = '.mcp-kit'
const LOCK_FILE = 'client-files.lock'

// Where a sync reads the package's files from and where it links them.
export interface ISyncContext {
  // The package folder that holds skills/ and commands/.
  packageRoot: string
  home: string
  // Read for CLIENT_FOLDER_VARIABLES.
  env: NodeJS.ProcessEnv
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
  // One sentence per client folder the sync could not work in; the other folders are still synced.
  failures: string[]
}

type Entry = { type: 'absent' } | { type: 'link'; target: string } | { type: 'other'; description: string }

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
// A link is the package's own when its target, resolved from the folder that physically holds it, is inside the
// package's skills/ (for a skill) or commands/ (for a command) folder. The sync creates a missing link, replaces an own
// link that points elsewhere, and removes an own link whose target is gone (a skill the package dropped). Anything else
// at a wanted name, a broken link included, is a conflict, left untouched; a link to an existing file is never removed.
// Every server's sync on the machine runs under one lock, so a name two servers want goes to the one that syncs first,
// in every folder, and no sync acts on what another saw before it changed. Each change and conflict is logged when it
// happens and returned; a folder the sync cannot work in is logged and returned too, and the others are still synced.
export const syncClientFiles = async ({ packageRoot, home, env }: ISyncContext): Promise<ISyncResult> => {
  const root = await realpath(packageRoot)
  const skills = join(root, 'skills')
  const commands = join(root, 'commands')
  const claude = (): string => configFolder(env, 'CLAUDE_CONFIG_DIR') ?? join(home, '.claude')

  // OPENCODE_CONFIG_DIR first, so an XDG_CONFIG_HOME it overrides is never read.
  const opencode = (): string =>
    configFolder(env, 'OPENCODE_CONFIG_DIR') ??
    join(configFolder(env, 'XDG_CONFIG_HOME') ?? join(home, '.config'), 'opencode')

  const kinds = [
    {
      source: skills,
      names: await entryNames(skills, (entry) => entry.isDirectory()),
      folders: [() => join(claude(), 'skills'), () => join(home, '.agents', 'skills')],
    },
    {
      source: commands,
      names: await entryNames(commands, (entry) => entry.isFile() && entry.name.endsWith('.md')),
      folders: [() => join(claude(), 'commands'), () => join(opencode(), 'commands')],
    },
  ]

  const result: ISyncResult = { linked: [], replaced: [], removed: [], conflicts: [], failures: [] }
  const kitFolder = join(home, KIT_FOLDER)
  await ensurePrivateDirectory(kitFolder, { signal: new AbortController().signal })

  await withFileLock(join(kitFolder, LOCK_FILE), async () => {
    for (const { source, names, folders } of kinds) {
      for (const folder of folders) {
        await syncFolder(folder, source, names, result).catch((error: unknown) => {
          const failure = errorMessage(error)
          result.failures.push(failure)
          logger.error(`Linking into a client folder failed: ${failure}`)
        })
      }
    }
  })

  return result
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

const syncFolder = async (
  folderOf: () => string,
  source: string,
  names: string[],
  result: ISyncResult
): Promise<void> => {
  const folder = folderOf()
  const isOwn = (target: string): boolean => target.startsWith(`${source}${sep}`)

  // The client may be installed later, so a missing folder is created; a package with nothing to link creates none.
  if (names.length > 0) {
    await mkdir(folder, { recursive: true })
  }

  // A relative link target is resolved from the folder that physically holds the link, as the filesystem resolves it,
  // so a client folder that is itself a link (to a dotfiles checkout) never makes another checkout's link look own.
  const physical = await ifPresent(realpath(folder))

  if (physical === undefined) {
    return
  }

  for (const name of names) {
    await placeLink(join(folder, name), join(source, name), physical, isOwn, result)
  }

  for (const name of (await readdir(folder)).sort()) {
    if (names.includes(name)) {
      continue
    }

    const path = join(folder, name)
    const entry = await describe(path, physical)

    if (entry.type === 'link' && isOwn(entry.target) && (await statIfPresent(entry.target)) === undefined) {
      await unlink(path)
      result.removed.push(path)
      logger.log(`Removed ${path}: its target in the package is gone`)
    }
  }
}

const placeLink = async (
  path: string,
  target: string,
  physical: string,
  isOwn: (target: string) => boolean,
  result: ISyncResult
): Promise<void> => {
  const entry = await describe(path, physical)

  if (entry.type === 'absent') {
    await symlink(target, path)
    result.linked.push(path)
    logger.log(`Linked ${path}`)

    return
  }

  if (entry.type === 'link' && entry.target === target) {
    return
  }

  if (entry.type === 'link' && isOwn(entry.target)) {
    await replaceLink(path, target)
    result.replaced.push(path)
    logger.log(`Replaced the link at ${path}`)

    return
  }

  const found = entry.type === 'link' ? `a link to ${entry.target}` : entry.description
  result.conflicts.push({ path, found, wanted: target })

  logger.warn(
    `Left ${path} as it is: it is ${found}, and this server wants a link to ${target} there. Move it away and run ` +
      "the server's sync command to link it."
  )
}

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

// Reads a link without following it, so a broken or looping foreign link is described, never an error.
const describe = async (path: string, physical: string): Promise<Entry> => {
  const stats = await ifPresent(lstat(path))

  if (stats === undefined) {
    return { type: 'absent' }
  }

  if (stats.isSymbolicLink()) {
    return { type: 'link', target: resolve(physical, await readlink(path)) }
  }

  return { type: 'other', description: stats.isDirectory() ? 'a folder' : stats.isFile() ? 'a file' : 'a special file' }
}
