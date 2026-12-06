// Makes a new package from template/: node scripts/new-package.ts <concern> [--into <folder>] [--kit-ref <commit>]
// The concern `fireflies` gives the folder fireflies-mcp and the server misha-fireflies. The kit is pinned by git
// commit: --kit-ref, or this checkout's HEAD, which must be pushed for the install to find it.
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

// The kit's own tool-name rule, from its committed build, so the script runs before anything is installed.
import { toolNameProblem } from '../dist/testing/tool-names.js'

const KIT_ROOT = resolve(import.meta.dirname, '..')
const TEMPLATE = join(KIT_ROOT, 'template')
const KIT_REPOSITORY = 'github:dumdummisha/mcp-kit'

// A concern becomes part of a server name, which Gemini CLI's policy parser needs free of underscores.
const CONCERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
// A commit sha, in full, so the pin names one commit for good.
const COMMIT = /^[0-9a-f]{40}$/u
// The template's sample tool is named the tool prefix and this (template/src/server.ts).
const SAMPLE_TOOL_SUFFIX = '_echo'

const USAGE =
  'Usage: node scripts/new-package.ts <concern> [--into <folder>] [--kit-ref <commit>]; the concern is lowercase ' +
  'letters and digits joined by single hyphens, such as fireflies or http-client'

export interface IPackageNames {
  serverName: string
  repository: string
  toolPrefix: string
}

// What the template's names become for a concern. A concern whose package would fail its own tool-name test is refused
// here, before anything is created.
export const packageNames = (concern: string): IPackageNames => {
  if (!CONCERN.test(concern)) {
    throw new Error(USAGE)
  }

  const serverName = `misha-${concern}`
  const toolPrefix = concern.replaceAll('-', '_')
  const problem = toolNameProblem(serverName, `${toolPrefix}${SAMPLE_TOOL_SUFFIX}`)

  if (problem !== undefined) {
    throw new Error(`The concern ${concern} makes a sample tool name the package's own test refuses: ${problem}`)
  }

  return { serverName, repository: `${concern}-mcp`, toolPrefix }
}

// Copies every file of the template into `target`, placeholders replaced in paths and contents.
export const copyTemplate = async (concern: string, target: string): Promise<void> => {
  const { serverName, repository, toolPrefix } = packageNames(concern)

  const replacements: [string, string][] = [
    ['__SERVER_NAME__', serverName],
    ['__REPOSITORY__', repository],
    ['__TOOL_PREFIX__', toolPrefix],
    ['__CONCERN__', concern],
  ]

  const substitute = (text: string): string =>
    replacements.reduce((result, [placeholder, value]) => result.replaceAll(placeholder, value), text)

  const copy = async (from: string, to: string): Promise<void> => {
    await mkdir(to, { recursive: true })

    for (const entry of await readdir(from, { withFileTypes: true })) {
      const source = join(from, entry.name)
      const destination = join(to, substitute(entry.name))

      if (entry.isDirectory()) {
        await copy(source, destination)
      } else {
        await writeFile(destination, substitute(await readFile(source, 'utf8')))
      }
    }
  }

  await copy(TEMPLATE, target)
}

const main = async (): Promise<void> => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { into: { type: 'string' }, 'kit-ref': { type: 'string' } },
  })

  const [concern, ...extra] = positionals

  if (concern === undefined || extra.length > 0) {
    throw new Error(USAGE)
  }

  const { serverName, repository } = packageNames(concern)

  const kitRef =
    values['kit-ref'] ?? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: KIT_ROOT, encoding: 'utf8' }).trim()

  if (!COMMIT.test(kitRef)) {
    throw new Error(`--kit-ref must be a full 40-character commit sha, not ${kitRef}`)
  }

  const target = resolve(values.into ?? process.cwd(), repository)

  if (existsSync(target)) {
    throw new Error(`${target} exists already; choose another --into folder`)
  }

  await copyTemplate(concern, target)

  const run = (command: string, args: string[]): void => {
    execFileSync(command, args, { cwd: target, stdio: 'inherit' })
  }

  // The package manager pins the kit and writes the lockfile the package's CI installs from; the formatter then lays
  // out what the replacements lengthened.
  run('pnpm', ['add', `@dumdummisha/mcp-kit@${KIT_REPOSITORY}#${kitRef}`])
  run('pnpm', ['exec', 'prettier', '--write', '--log-level', 'warn', '.'])

  process.stdout.write(
    `Made ${target}: server ${serverName}, kit pinned at ${kitRef}. Next: git init -b main, commit, and create the ` +
      `repository dumdummisha/${repository}.\n`
  )
}

// Run as a script it makes the package; imported (by the kit's tests) it only exports the steps. Node resolves the
// main module's links, so the script compares its own path with the real path of the one Node was asked to run
// (import.meta.main arrived in Node 24.2, after the kit's floor).
const entry = process.argv[1]

if (entry !== undefined && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  await main()
}
