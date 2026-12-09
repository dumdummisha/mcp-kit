import { randomUUID } from 'node:crypto'
import { type Dirent, type Stats } from 'node:fs'
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, symlink, unlink } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'

import { z } from 'zod'

import { ifPresent } from './fs.js'
import { Logger } from './logger.js'
import { ensurePrivateDirectory, readPrivateFile, writePrivateFile } from './private-files.js'
import { withFileLock } from './sqlite-lock.js'

const logger = new Logger('ClientFiles')

// Moves the kit's state folder, which holds the record of the links every package made and the lock every sync takes.
export const STATE_FOLDER_VARIABLE = 'MCP_KIT_STATE_DIR'

// The variables that decide where a sync writes; nothing else but HOME does.
export const SYNC_VARIABLES = [
  'CLAUDE_CONFIG_DIR',
  'OPENCODE_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  STATE_FOLDER_VARIABLE,
] as const

const LOCK_FILE = 'client-links.lock'
const RECORD_FILE = 'client-links.json'

// Every link a sync made or is about to make: where it is (in the client folder's real path), the exact text written
// and the package (its package.json name, which stays when the checkout moves). One path can hold two entries while a
// link is replaced, the old text and the new.
const RecordSchema = z.object({
  links: z.array(z.object({ path: z.string(), text: z.string(), package: z.string() })),
})

type RecordedLink = z.infer<typeof RecordSchema>['links'][number]

type Kind = 'skills' | 'commands'

type State = { type: 'absent' | 'linked' | 'stale' } | { type: 'taken'; found: string }

const PackageJsonSchema = z.object({ name: z.string().min(1) })

// Where a sync reads the package's files from and where it links them.
export interface ISyncContext {
  // The package folder that holds package.json, skills/ and commands/.
  packageRoot: string
  home: string
  // Read for the client folder variables in SYNC_VARIABLES.
  env: NodeJS.ProcessEnv
  // The kit's private state folder: the record of the links and the lock.
  stateFolder: string
}

// A name the package wants in a client folder that something else holds; the sync leaves it as it is.
export interface IClientFileConflict {
  path: string
  // What is there: "a folder", "a file", "a special file" or "a link to <link text>".
  found: string
  // The text the package's link would hold.
  wanted: string
}

export interface ISyncResult {
  linked: string[]
  replaced: string[]
  removed: string[]
  conflicts: IClientFileConflict[]
}

// The context of the running server: its entry is <package>/dist/cli.js (or <package>/src/cli.ts), so the package is
// the folder above the entry's folder. The state folder comes from the account's home, not HOME, so clients that start
// servers with different HOMEs share one record and one lock.
export const processSyncContext = async (): Promise<ISyncContext> => {
  const [, entry] = process.argv

  if (entry === undefined) {
    throw new Error('The process has no entry script, so the package folder holding skills/ and commands/ is unknown')
  }

  return {
    packageRoot: dirname(dirname(await realpath(entry))),
    home: homedir(),
    env: process.env,
    stateFolder: configFolder(process.env, STATE_FOLDER_VARIABLE) ?? join(userInfo().homedir, '.mcp-kit'),
  }
}

// Links each skill folder skills/<name>/ of the package into the skill folders the clients read, and each command file
// commands/<name>.md into their command folders, as whole-folder and whole-file symbolic links:
// - <claude>/skills: Claude Code and OpenCode; ~/.agents/skills: Codex, Antigravity and OpenCode. Claude Code reads no
//   other global folder and Codex and Antigravity do not read ~/.claude/skills, so these two reach all four clients
//   (measured 2026-12-09 with Claude Code 2.1.339, OpenCode 2.4.5, Codex 0.174.0 and Antigravity 1.5.25).
// - <claude>/commands: Claude Code; <opencode>/commands: OpenCode. Codex and Antigravity read no command folder
//   (measured, same date).
// A link is the package's own only when the kit's record says this package made it and it still holds exactly the text
// recorded. A wanted name is linked where it is absent and relinked where the own link holds other text (the checkout
// moved); anything else at it in any folder is a conflict, and the name is linked nowhere. In the client folders as
// they resolve now, an own link holding this checkout's text for a file the package no longer has is removed, and a
// recorded link someone changed or removed is dropped from the record, never touched. The whole sync runs under one
// lock in the state folder. Each change and conflict is logged when it happens; a folder that cannot be resolved, read
// or written fails the whole sync with an error naming its path.
export const syncClientFiles = async ({ packageRoot, home, env, stateFolder }: ISyncContext): Promise<ISyncResult> => {
  const options = { signal: new AbortController().signal }
  await ensurePrivateDirectory(stateFolder, options)

  return withFileLock(join(stateFolder, LOCK_FILE), async () => {
    // Under the lock, so a start queued behind a move of its checkout fails here instead of acting on a gone package.
    const root = await realpath(packageRoot)
    const { name } = PackageJsonSchema.parse(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')))
    const recordPath = join(stateFolder, RECORD_FILE)
    const stored = await readPrivateFile(recordPath, options)
    const links = stored === null ? [] : RecordSchema.parse(JSON.parse(stored)).links
    let saved = JSON.stringify(links)

    const save = async (): Promise<void> => {
      const content = JSON.stringify(links)

      if (content !== saved) {
        await writePrivateFile(recordPath, JSON.stringify({ links }), options)
        saved = content
      }
    }

    return syncLinks(root, name, await destinationsOf(home, env), links, save)
  })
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

// Each client folder, created (the client may be installed later) and resolved to its real path, which is the owner's
// configuration; two folders with one real path are one destination. OPENCODE_CONFIG_DIR is read first, so an
// XDG_CONFIG_HOME it overrides is never read.
const destinationsOf = async (home: string, env: NodeJS.ProcessEnv): Promise<Record<Kind, string[]>> => {
  const claude = configFolder(env, 'CLAUDE_CONFIG_DIR') ?? join(home, '.claude')
  const opencode =
    configFolder(env, 'OPENCODE_CONFIG_DIR') ??
    join(configFolder(env, 'XDG_CONFIG_HOME') ?? join(home, '.config'), 'opencode')

  const resolved = async (folders: string[]): Promise<string[]> => {
    const paths: string[] = []

    for (const folder of folders) {
      await mkdir(folder, { recursive: true })
      paths.push(await realpath(folder))
    }

    return [...new Set(paths)]
  }

  return {
    skills: await resolved([join(claude, 'skills'), join(home, '.agents', 'skills')]),
    commands: await resolved([join(claude, 'commands'), join(opencode, 'commands')]),
  }
}

// Every name is judged in all its destinations before anything is written, so a conflict anywhere keeps the name out of
// every folder. The record names each link before it is made or replaced, so a sync stopped part way, by an error or a
// kill, leaves only recorded intents, which the next sync completes or drops.
const syncLinks = async (
  root: string,
  name: string,
  destinations: Record<Kind, string[]>,
  links: RecordedLink[],
  save: () => Promise<void>
): Promise<ISyncResult> => {
  const result: ISyncResult = { linked: [], replaced: [], removed: [], conflicts: [] }
  const wanted: string[] = []
  const writes: { path: string; text: string; isStale: boolean }[] = []

  const kinds: { kind: Kind; counts: (entry: Dirent) => boolean }[] = [
    { kind: 'skills', counts: (entry) => entry.isDirectory() },
    { kind: 'commands', counts: (entry) => entry.isFile() && entry.name.endsWith('.md') },
  ]

  for (const { kind, counts } of kinds) {
    for (const file of await entryNames(join(root, kind), counts)) {
      const text = join(root, kind, file)
      const claims: { path: string; state: State }[] = []
      wanted.push(text)

      for (const folder of destinations[kind]) {
        const path = join(folder, file)
        const state = await stateOf(path, text, name, links)
        claims.push({ path, state })

        if (state.type === 'taken') {
          result.conflicts.push({ path, found: state.found, wanted: text })

          logger.warn(
            `Left ${path} as it is: it is ${state.found}, and this server wants a link to ${text} there, so it adds ` +
              "no link for this name in any client folder. Move it away and run the server's sync command to link it."
          )
        }
      }

      if (claims.every(({ state }) => state.type !== 'taken')) {
        for (const { path, state } of claims) {
          if (state.type === 'absent' || state.type === 'stale') {
            writes.push({ path, text, isStale: state.type === 'stale' })
          }
        }
      }
    }
  }

  for (const { path, text } of writes) {
    if (!links.some((link) => link.path === path && link.text === text && link.package === name)) {
      links.push({ path, text, package: name })
    }
  }

  await save()

  for (const { path, text, isStale } of writes) {
    if (isStale) {
      await replaceLink(path, text)
      result.replaced.push(path)
      logger.log(`Replaced the link at ${path}`)
    } else {
      await symlink(text, path)
      result.linked.push(path)
      logger.log(`Linked ${path}`)
    }
  }

  // Only in the folders as they resolve now: a recorded folder that resolves elsewhere or not at all is forgotten, and
  // a recorded folder that is no longer a destination is left alone. Only this checkout's texts are pruned, so a start
  // from another checkout of the package never removes its links.
  const folders = new Set([...destinations.skills, ...destinations.commands])
  const ownFolders = [join(root, 'skills'), join(root, 'commands')]

  for (const link of links.filter((recorded) => recorded.package === name)) {
    const folder = dirname(link.path)

    if (!folders.has(folder)) {
      if ((await ifPresent(realpath(folder))) !== folder) {
        links.splice(links.indexOf(link), 1)
      }

      continue
    }

    const isIntact = (await linkText(link.path)) === link.text
    const isDropped = ownFolders.includes(dirname(link.text)) && !wanted.includes(link.text)

    if (isIntact && isDropped) {
      await unlink(link.path)
      result.removed.push(link.path)
      logger.log(`Removed ${link.path}: the package no longer has ${basename(link.text)}`)
    }

    if (!isIntact || isDropped) {
      links.splice(links.indexOf(link), 1)
    }
  }

  await save()

  return result
}

// The sorted names of the entries a package folder holds that count, or none when the package has no such folder.
const entryNames = async (folder: string, counts: (entry: Dirent) => boolean): Promise<string[]> => {
  const entries = (await ifPresent(readdir(folder, { withFileTypes: true }))) ?? []

  return entries
    .filter(counts)
    .map((entry) => entry.name)
    .sort()
}

const stateOf = async (path: string, wanted: string, name: string, links: RecordedLink[]): Promise<State> => {
  const stats = await ifPresent(lstat(path))

  if (stats === undefined) {
    return { type: 'absent' }
  }

  const text = stats.isSymbolicLink() ? await readlink(path) : undefined

  if (text !== undefined && (await isRecorded(path, stats, text, name, links))) {
    return { type: text === wanted ? 'linked' : 'stale' }
  }

  return { type: 'taken', found: text === undefined ? entryKind(stats) : `a link to ${text}` }
}

// Whether the record gives this package the link at the path with exactly this text. A recorded path spelled
// differently counts only in the same current folder and when it is the very same link, as on a case-insensitive volume
// after a case-only rename; a recorded path in another folder never counts, since that folder may now lead elsewhere.
const isRecorded = async (
  path: string,
  stats: Stats,
  text: string,
  name: string,
  links: RecordedLink[]
): Promise<boolean> => {
  const candidates = links.filter(
    (recorded) => recorded.package === name && recorded.text === text && dirname(recorded.path) === dirname(path)
  )

  for (const link of candidates) {
    const recorded = link.path === path ? stats : await ifPresent(lstat(link.path))

    if (recorded?.ino === stats.ino && recorded.dev === stats.dev) {
      return true
    }
  }

  return false
}

// The text of the link at the path, or undefined when the path holds no link.
const linkText = async (path: string): Promise<string | undefined> => {
  const stats = await ifPresent(lstat(path))

  return stats?.isSymbolicLink() === true ? readlink(path) : undefined
}

// A new link made beside the old one and renamed over it, so a client reading the folder sees the old link or the new
// one, never neither. A failed rename removes the new link, so nothing is left behind.
const replaceLink = async (path: string, text: string): Promise<void> => {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)

  await symlink(text, temporary)

  try {
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary)
    throw error
  }
}

const entryKind = (stats: Stats): string =>
  stats.isDirectory() ? 'a folder' : stats.isFile() ? 'a file' : 'a special file'
