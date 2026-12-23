import { once } from 'node:events'
import { chmod, cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node'
import { type Metafile } from 'esbuild'
import { z } from 'zod'

import { errorMessage } from '../errors.js'
import { sleep } from '../format.js'
import { isPackagePath, statIfPresent } from '../fs.js'
import { KILL_GRACE_MS, within } from '../process-group.js'
import { isKoffiPackage, isPackageImport, KIT_NATIVE_PACKAGE, shipKoffi } from './koffi.js'

export { KIT_NATIVE_PACKAGE } from './koffi.js'

// The entry every package's bin runs; dist/ holds it and nothing that needs node_modules.
export const ENTRY_SOURCE = 'src/cli.ts'
export const ENTRY_OUTPUT = 'dist/cli.js'

// What other tools connect a package's server from without reading its code (C11), beside the bundle.
export const LAUNCH_OUTPUT = 'dist/launch.json'

// What other tools register a package's hooks from, beside the launch descriptor; written for any package that declares
// mcpKit.hooks, with or without a server.
export const HOOKS_OUTPUT = 'dist/hooks.json'

// The folder a package's hook files and OpenCode plugin live in (C1).
const HOOKS_FOLDER = 'hooks'

// The Claude Code events a declared hook may answer: those of the hooks the servers ship (handoff compaction's
// PreCompact and SessionStart, the async run guard's Stop).
const HOOK_EVENTS = ['PreCompact', 'SessionStart', 'Stop'] as const

// The server runs as node with its entry, relative to the package folder; a tool that connects it makes the paths
// absolute.
const LAUNCH_COMMAND = 'node'

// The longest a client gives a server to connect: Claude Code, OpenCode and Codex wait 30 s (develop-mcp-servers,
// "Time"). A built server that has not listed its tools by then fails the build.
const LIST_TOOLS_DEADLINE_MS = 30_000

// Antigravity, the strictest measured client, sends SIGKILL about 300 ms after closing stdin (develop-mcp-servers,
// "Process and environment"); a server still running by then is killed, as that client would.
const SHUTDOWN_GRACE_MS = 300

// An environment variable name as POSIX.1-2017 (8.1) writes the portable ones: uppercase letters, digits and
// underscores, not starting with a digit.
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/u

// A folder that holds bundles declares its .js files ES modules itself, so each bundle loads the same under any package
// scope above it, an explicit CommonJS one included.
const MODULE_SCOPE = { type: 'module' }

// The shipped parts of the layout (C1) an extra entry's bundle may go to.
const ENTRY_FOLDERS: readonly string[] = ['dist', 'hooks']

// Where Node resolves a bare import from a bundle in dist/: the packages declared in mcpKit.external ship here.
const SHIPPED_PACKAGES_FOLDER = 'dist/node_modules'

// The kit's Win32 binding (KIT_NATIVE_PACKAGE, koffi.ts) stays an import in every bundle. On Windows a bundle folder
// whose bundles import it gets the kit's own copy, with the native package of the machine that builds, in its
// node_modules/: dist/ for the server and its entries, hooks/ for hooks.
const isWindowsBuild = process.platform === 'win32'

// The kit's own folder (this file is dist/build/index.js, or src/build/index.ts in the kit's checkout), from which its
// native dependency resolves.
const KIT_ROOT = fileURLToPath(new URL('../..', import.meta.url))

// Packages a server bundle must hold exactly one copy of: two copies of the SDK or zod would mean two class identities
// and two schema registries in one process.
export const SINGLE_COPY_PACKAGES = ['@modelcontextprotocol/server', '@modelcontextprotocol/core', 'zod'] as const

// Packages that ship an ES module build (.mjs) and a CommonJS build (.cjs) of the same classes: a bundle holding both
// has two McpServer classes in one install folder, and serveStdio's instanceof check fails for one of them.
const ONE_BUILD_PACKAGES = ['@modelcontextprotocol/server', '@modelcontextprotocol/core'] as const

// Mode of the built entry: executable by its owner, readable and executable by everyone, as npm installs a bin.
const ENTRY_MODE = 0o755

// Some bundled dependencies are CommonJS and call require(); an ESM bundle gets one from createRequire.
const REQUIRE_BANNER = "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"

const PackageJsonSchema = z.object({
  name: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u, 'must be the server name: lowercase letters and digits joined by hyphens'),
  bin: z.record(z.string(), z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  engines: z.object({ node: z.string().regex(/^>=\d+$/u, 'must be a Node floor such as ">=24"') }),
  // What the package ships, as npm reads it; absent, it ships each part of its layout whole.
  files: z.array(z.string()).optional(),
  mcpKit: z
    .strictObject({
      // Further self-contained bundles: a source file of the package to the .js file under dist/ or hooks/ it becomes.
      entries: z.record(z.string(), z.string()).optional(),
      // Dependencies the bundles under dist/ leave as imports, such as a package that reads files from its own install
      // folder at run time; each ships, with what it needs at run time, in dist/node_modules/. The object form ships
      // the package alone, for one whose declared dependencies are not needed at run time (build tools of a native
      // addon).
      external: z
        .array(z.union([z.string(), z.strictObject({ name: z.string(), dependencies: z.literal('none') })]))
        .optional(),
      // Variables the server is started with, written into the launch descriptor. HOME stays the user's own, since a
      // server keeps its state under it.
      env: z
        .record(
          z
            .string()
            .regex(ENV_NAME, 'must be an environment variable name such as NOTES_REGION')
            .refine((name) => name !== 'HOME', "may not be HOME: a server keeps its state under the user's own home"),
          z.string()
        )
        .optional(),
      // The client events the package's built hooks answer, published in the built package so a connecting tool
      // registers them without reading its README.
      hooks: z
        .strictObject({
          claudeCode: z.array(
            z.strictObject({
              event: z.enum(HOOK_EVENTS),
              matcher: z.string().nullable(),
              file: z.string(),
              args: z.array(z.string()),
              timeoutSeconds: z.number().positive().nullable(),
            })
          ),
          opencodePlugin: z.string().nullable(),
        })
        .optional(),
    })
    .optional(),
})

const ScopeSchema = z.object({ type: z.string().optional() })

const DependencyListSchema = z.record(z.string(), z.string()).optional()

// The fields of an installed package's package.json that say what it needs at run time.
const InstalledPackageJsonSchema = z.object({
  dependencies: DependencyListSchema,
  optionalDependencies: DependencyListSchema,
  peerDependencies: DependencyListSchema,
  peerDependenciesMeta: z.record(z.string(), z.object({ optional: z.boolean().optional() })).optional(),
})

interface IInstalledPackage {
  // The package's own folder, with links resolved, so two names for one install compare equal.
  readonly directory: string
  readonly packageJson: z.infer<typeof InstalledPackageJsonSchema>
}

export interface ILaunchDescriptor {
  // The server's name, package.json's name.
  readonly name: string
  readonly command: string
  readonly args: string[]
  readonly env: Record<string, string>
  // The tool names the built server lists, in its order.
  readonly tools: string[]
}

// One Claude Code command hook: the client runs node with `file` and `args` when `event` fires.
export interface IClaudeCodeHook {
  readonly event: (typeof HOOK_EVENTS)[number]
  // The event's matcher (a tool name pattern, or a SessionStart source such as compact), or null for none.
  readonly matcher: string | null
  // A file under hooks/, relative to the package folder.
  readonly file: string
  readonly args: string[]
  // How long the client lets the hook run, or null for the client's own default.
  readonly timeoutSeconds: number | null
}

// What dist/hooks.json holds: the declaration in package.json's mcpKit.hooks, checked against the built package.
export interface IHooksManifest {
  readonly claudeCode: IClaudeCodeHook[]
  // A folder under hooks/ holding an OpenCode plugin, relative to the package folder, or null for none.
  readonly opencodePlugin: string | null
}

interface IBundle {
  readonly source: string
  readonly output: string
}

// A package declared in mcpKit.external: its name, and whether what it depends on ships with it.
interface IExternal {
  readonly name: string
  readonly hasDependencies: boolean
}

// The wrapped official servers keep their vendor's names; each entry is the client configuration of one.
const McpJsonSchema = z.object({ mcpServers: z.record(z.string(), z.record(z.string(), z.unknown())) })

// Builds a package of the kit's layout (C1), where every part is optional: validates the parts that are present
// (skills/, hooks/, mcp.json) and, for a package with a server, bundles src/cli.ts with every dependency into
// dist/cli.js, so a copy of dist/ and skills/ alone runs with no sources and no node_modules. A package with no server
// has neither src/cli.ts nor a bin. Each entry declared in package.json's mcpKit.entries is bundled the same way into
// its own file under dist/ or hooks/, and each of those folders gets a package.json marking it an ES module scope. The
// dependencies declared in mcpKit.external stay imports in the bundles under dist/ and ship in dist/node_modules/ with
// what they need at run time, or alone when declared so; a bundle under hooks/ still holds everything it runs, so one
// that would hold a declared external fails the build. The kit's own Win32 binding (KIT_NATIVE_PACKAGE) is never inlined,
// whatever the subpath imported. A build on Windows gives each bundle folder whose bundles import it Koffi's run-time
// files and the native package of the machine that builds in its node_modules/, and fails when that native file is
// missing or when package.json files would not ship that node_modules/; a build on macOS or Linux ships neither. Apart
// from dist/, which it rebuilds whole, the build deletes nothing but the two Koffi package folders a Windows build
// writes. The hooks declared in mcpKit.hooks must name files and a plugin
// folder the build leaves under hooks/, and are published in dist/hooks.json. A missing optional part is skipped; a
// malformed one fails the build.
export const buildPackage = async (root: string): Promise<void> => {
  const packageJson = PackageJsonSchema.parse(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')))
  const hasServer = await assertServerParts(root, packageJson)
  const entries = await extraEntries(root, packageJson.mcpKit?.entries ?? {})
  const bundles = hasServer ? [{ source: ENTRY_SOURCE, output: ENTRY_OUTPUT }, ...entries] : entries
  const declared = declaredExternal(packageJson, bundles)
  const external = declared.map(({ name }) => name)
  const shipped = await runtimePackages(root, declared)
  const hooks = declaredHooks(packageJson)

  await assertSkills(join(root, 'skills'))
  await assertHooks(join(root, HOOKS_FOLDER))
  await assertMcpJson(join(root, 'mcp.json'))

  await rm(join(root, 'dist'), { recursive: true, force: true })

  for (const folder of new Set(bundles.map(({ output }) => output.split('/')[0] ?? ''))) {
    await declareModuleScope(root, folder)
  }

  // The bundle folders whose bundles import the kit's native dependency.
  const nativeFolders = new Set<string>()

  // One build per bundle, so each holds everything it runs and the copy checks judge it alone.
  for (const { source, output } of bundles) {
    // esbuild is an optional peer: a package with nothing to bundle builds without it.
    const { build } = await import('esbuild')

    const { metafile } = await build({
      absWorkingDir: root,
      entryPoints: [source],
      outfile: output,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: `node${packageJson.engines.node.slice(2)}`,
      banner: { js: REQUIRE_BANNER },
      external: isUnderDist(output) ? [...external, KIT_NATIVE_PACKAGE] : [KIT_NATIVE_PACKAGE],
      metafile: true,
      logLevel: 'warning',
    })

    assertSingleCopies(metafile, output)
    assertOneBuild(metafile, output)

    if (!isUnderDist(output)) {
      await assertNoExternalInlined(root, metafile, output, external, shipped)
    }

    if (importsPackage(metafile, output, KIT_NATIVE_PACKAGE)) {
      nativeFolders.add(output.split('/')[0] ?? '')
    }
  }

  const koffiFolders = isWindowsBuild ? [...nativeFolders] : []

  for (const folder of koffiFolders) {
    assertShipsNodeModules(packageJson.files, folder)

    const collision = folder === 'dist' ? [...shipped.keys()].find(isKoffiPackage) : undefined

    if (collision !== undefined) {
      throw new Error(`mcpKit.external ships ${collision} in dist/node_modules/, where the kit ships its own Koffi`)
    }
  }

  // Each install is copied whole with links resolved, apart from a node_modules/ of its own: what it needs at run time
  // ships beside it.
  for (const [name, { directory }] of shipped) {
    await cp(directory, join(root, 'dist', 'node_modules', name), {
      recursive: true,
      dereference: true,
      filter: (source) => source !== join(directory, 'node_modules'),
    })
  }

  for (const folder of koffiFolders) {
    await shipKoffi(KIT_ROOT, join(root, folder), process.platform, process.arch)
  }

  if (hasServer) {
    await chmod(join(root, ENTRY_OUTPUT), ENTRY_MODE)
  }

  if (hooks !== undefined) {
    await publishHooks(root, hooks)
  }
}

// Writes dist/launch.json for a built package with a server: its name, the command and arguments that start it, the
// variables it declares in mcpKit.env, and the tools it lists, read by starting the built server once over stdio in a
// private HOME. A package with no server gets none.
export const writeLaunchDescriptor = async (root: string): Promise<void> => {
  const packageJson = PackageJsonSchema.parse(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')))

  if (packageJson.bin === undefined) {
    return
  }

  const args = [ENTRY_OUTPUT]
  const env = packageJson.mcpKit?.env ?? {}
  const tools = await listBuiltTools(root, args, env)
  const descriptor: ILaunchDescriptor = { name: packageJson.name, command: LAUNCH_COMMAND, args, env, tools }

  await writeFile(join(root, LAUNCH_OUTPUT), `${JSON.stringify(descriptor, null, 2)}\n`)
}

// Whether the bundle keeps an import of the package or of a subpath of it (esbuild lists each import it left external).
const importsPackage = (metafile: Metafile, output: string, name: string): boolean =>
  (metafile.outputs[output]?.imports ?? []).some(
    ({ path, external }) => external === true && isPackageImport(path, name)
  )

// A bundle folder that gets Koffi carries it in its node_modules/: a package that lists what it ships must ship that
// folder, or a copy of what it ships could not load Koffi away from the checkout. The entry may name it, the bundle
// folder or a folder above.
const assertShipsNodeModules = (files: string[] | undefined, folder: string): void => {
  const needed = `${folder}/node_modules`

  if (files === undefined || files.some((entry) => `${needed}/`.startsWith(`${entry.replace(/\/+$/u, '')}/`))) {
    return
  }

  throw new Error(
    `package.json files does not ship ${needed}, where a build on Windows puts Koffi for the bundles under ${folder}/ ` +
      `that import it; add ${folder} to files (a build on macOS or Linux makes no ${needed}, so naming it alone would ` +
      'fail staging there)'
  )
}

// The SDK client is an optional peer, loaded only for a package with a server.
const listBuiltTools = async (root: string, args: string[], env: Record<string, string>): Promise<string[]> => {
  const { startStdioServer } = await import('../testing/stdio.js')
  const cleanups: (() => Promise<void>)[] = []
  let cleaning: Promise<void> | undefined
  let timer: NodeJS.Timeout | undefined

  // The teardown runs once, from whichever path reaches it first.
  const cleanUp = (): Promise<void> => {
    cleaning ??= (async () => {
      for (const cleanup of cleanups) {
        await cleanup()
      }
    })()

    return cleaning
  }

  const listing = (async () => {
    const { child, client, exited, strayOutput } = await startStdioServer(
      { executable: process.execPath, args, cwd: root, env },
      (cleanup) => cleanups.unshift(cleanup)
    )

    // Taken before anything awaits, so stdout's end is seen whenever it comes. strayOutput comes first: the watcher's
    // end listener runs before this one, so a last line it refuses wins even when both settle in the one end event.
    const outputChecked = Promise.race([strayOutput, once(child.stdout, 'end')])
    void outputChecked.catch(() => undefined)

    const { tools } = await Promise.race([client.listTools(), strayOutput])

    // Ending stdin asks the server to stop as OpenCode and Antigravity do, so its shutdown runs; the client's transport
    // closes once the server's stdout ends, and a server still running after the grace is killed by the teardown.
    child.stdin.end()
    await Promise.race([exited, sleep(SHUTDOWN_GRACE_MS), strayOutput])

    return { names: tools.map(({ name }) => name), outputChecked }
  })()

  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`it did not list its tools within ${LIST_TOOLS_DEADLINE_MS / 1000} s`)),
      LIST_TOOLS_DEADLINE_MS
    )
  })

  // After the deadline the teardown kills the server, which settles the listing with nobody waiting on it.
  void listing.catch(() => undefined)

  try {
    const { names, outputChecked } = await Promise.race([listing, expired])
    clearTimeout(timer)

    // The verdict on stdout is read once the server's group has ended and stdout has ended, so a line written during
    // the shutdown, or left without a newline, fails the build before any descriptor is written. A pipe still open past
    // the grace is held by a process that left the group, as confirmGroupEnded rules for the kit's groups.
    await cleanUp()

    if (!(await within(outputChecked, KILL_GRACE_MS))) {
      throw new Error(`its stdout was still open ${KILL_GRACE_MS} ms after its process group ended`)
    }

    return names
  } catch (error) {
    throw new Error(`Listing the tools of the built server ${ENTRY_OUTPUT} failed: ${errorMessage(error)}`, {
      cause: error,
    })
  } finally {
    clearTimeout(timer)
    await cleanUp()
  }
}

// A server is src/cli.ts and the bin that runs its bundle, together; neither alone is a package the build can finish.
const assertServerParts = async (root: string, packageJson: z.infer<typeof PackageJsonSchema>): Promise<boolean> => {
  const entry = await statIfPresent(join(root, ENTRY_SOURCE))

  if (packageJson.bin === undefined) {
    if (packageJson.mcpKit?.env !== undefined) {
      throw new Error('mcpKit.env declares the variables a server is started with, and this package has no server')
    }

    if (entry !== undefined) {
      throw new Error(
        `${ENTRY_SOURCE} is a server's entry, so package.json needs a bin mapping ${packageJson.name} to ${ENTRY_OUTPUT}`
      )
    }

    return false
  }

  if (packageJson.bin[packageJson.name] !== ENTRY_OUTPUT) {
    throw new Error(`package.json bin must map ${packageJson.name} to ${ENTRY_OUTPUT}`)
  }

  if (entry === undefined || !entry.isFile()) {
    throw new Error(`package.json has a bin, so the package needs its server's entry ${ENTRY_SOURCE}`)
  }

  return true
}

const isUnderDist = (output: string): boolean => output.startsWith('dist/')

// Each name in mcpKit.external is a dependency of the package, declared once, and only a bundle under dist/ can import
// it from dist/node_modules/.
const declaredExternal = (packageJson: z.infer<typeof PackageJsonSchema>, bundles: IBundle[]): IExternal[] => {
  const external = (packageJson.mcpKit?.external ?? []).map((entry) =>
    typeof entry === 'string' ? { name: entry, hasDependencies: true } : { name: entry.name, hasDependencies: false }
  )

  if (external.length > 0 && !bundles.some(({ output }) => isUnderDist(output))) {
    throw new Error('mcpKit.external ships packages for the bundles under dist/, and this package builds none')
  }

  for (const [index, { name }] of external.entries()) {
    if (packageJson.dependencies === undefined || !Object.hasOwn(packageJson.dependencies, name)) {
      throw new Error(`mcpKit.external names ${name}, which is not in package.json dependencies`)
    }

    if (external.findIndex((other) => other.name === name) !== index) {
      throw new Error(`mcpKit.external names ${name} twice`)
    }
  }

  return external
}

// The installs dist/node_modules/ needs, by name: each declared package and, transitively, its dependencies and its
// peers that are not optional; its optional dependencies and optional peers when they are installed. A package declared
// with "dependencies": "none" ships alone wherever the walk reaches it, since the declaration is about what that
// package needs at run time. Node resolves a bare import by name from there, so one name can have only one install, and
// the SDK and zod, which a bundle holds once already, cannot ship beside it.
const runtimePackages = async (root: string, external: IExternal[]): Promise<Map<string, IInstalledPackage>> => {
  const found = new Map<string, IInstalledPackage>()
  const alone = new Set(external.filter(({ hasDependencies }) => !hasDependencies).map(({ name }) => name))

  const visit = async (name: string, from: string, neededBy: string, isOptional: boolean): Promise<void> => {
    const installed = await installedPackage(name, from)

    if (installed === undefined) {
      if (isOptional) {
        return
      }

      throw new Error(`mcpKit.external needs ${name} for ${neededBy}, and it is not installed beside ${from}`)
    }

    if ((SINGLE_COPY_PACKAGES as readonly string[]).includes(name)) {
      throw new Error(
        `mcpKit.external would ship ${name} (needed by ${neededBy}) in ${SHIPPED_PACKAGES_FOLDER}/, beside the bundle ` +
          'that already holds it, so the server would run two copies of it'
      )
    }

    const seen = found.get(name)

    if (seen !== undefined) {
      if (seen.directory !== installed.directory) {
        throw new Error(
          `${SHIPPED_PACKAGES_FOLDER}/ holds one install per name, and mcpKit.external needs two of ${name}: ` +
            `${seen.directory} and ${installed.directory}`
        )
      }

      return
    }

    found.set(name, installed)

    if (alone.has(name)) {
      return
    }

    const { dependencies = {}, optionalDependencies = {}, peerDependencies = {} } = installed.packageJson
    const { peerDependenciesMeta = {} } = installed.packageJson

    // npm lets optionalDependencies override an entry of the same name in dependencies.
    for (const dependency of Object.keys(dependencies).filter((key) => !Object.hasOwn(optionalDependencies, key))) {
      await visit(dependency, installed.directory, name, false)
    }

    for (const dependency of Object.keys(optionalDependencies)) {
      await visit(dependency, installed.directory, name, true)
    }

    for (const peer of Object.keys(peerDependencies)) {
      await visit(peer, installed.directory, name, peerDependenciesMeta[peer]?.optional === true)
    }
  }

  for (const { name } of external) {
    await visit(name, root, 'package.json', false)
  }

  return found
}

// The install a bare import of `name` from the folder `from` resolves to, found the way Node looks: node_modules/<name>
// in `from` and in each folder above it.
const installedPackage = async (name: string, from: string): Promise<IInstalledPackage | undefined> => {
  for (const folder of createRequire(join(from, 'package.json')).resolve.paths(name) ?? []) {
    const path = join(folder, name, 'package.json')

    if ((await statIfPresent(path)) === undefined) {
      continue
    }

    const directory = await realpath(join(folder, name))
    const packageJson = InstalledPackageJsonSchema.parse(JSON.parse(await readFile(path, 'utf8')))

    return { directory, packageJson }
  }

  return undefined
}

// The declared hooks name paths under hooks/, written the one way the build writes them, and declare at least one hook.
// Whether those paths exist is known only once the bundles are written.
const declaredHooks = (packageJson: z.infer<typeof PackageJsonSchema>): IHooksManifest | undefined => {
  const hooks = packageJson.mcpKit?.hooks

  if (hooks === undefined) {
    return undefined
  }

  if (hooks.claudeCode.length === 0 && hooks.opencodePlugin === null) {
    throw new Error('mcpKit.hooks declares no Claude Code hook and no OpenCode plugin; remove it or declare one')
  }

  const paths = [
    ...hooks.claudeCode.map(({ file }) => file),
    ...(hooks.opencodePlugin === null ? [] : [hooks.opencodePlugin]),
  ]

  for (const path of paths) {
    if (!isPackagePath(path) || !path.startsWith(`${HOOKS_FOLDER}/`)) {
      throw new Error(`mcpKit.hooks names ${path}; a hook file or plugin folder is a path under ${HOOKS_FOLDER}/`)
    }
  }

  return hooks
}

// Checks each declared file and the plugin folder against the built package, then writes the declaration as it is.
const publishHooks = async (root: string, hooks: IHooksManifest): Promise<void> => {
  for (const { file } of hooks.claudeCode) {
    const stats = await statIfPresent(join(root, file))

    if (stats === undefined || !stats.isFile()) {
      throw new Error(`mcpKit.hooks names the hook file ${file}, which is not a file after the build`)
    }
  }

  if (hooks.opencodePlugin !== null) {
    const stats = await statIfPresent(join(root, hooks.opencodePlugin))

    if (stats === undefined || !stats.isDirectory()) {
      throw new Error(
        `mcpKit.hooks names the OpenCode plugin ${hooks.opencodePlugin}, which is not a folder after the build`
      )
    }
  }

  await mkdir(join(root, 'dist'), { recursive: true })
  await writeFile(join(root, HOOKS_OUTPUT), `${JSON.stringify(hooks, null, 2)}\n`)
}

const assertHooks = async (path: string): Promise<void> => {
  const stats = await statIfPresent(path)

  if (stats !== undefined && !stats.isDirectory()) {
    throw new Error(`${path} is not a folder; hooks/ holds the package's hook scripts and plugins`)
  }
}

// The clients list a skill by the name and description in its SKILL.md, so each skill is checked strictly by the
// SDK's Agent Skills loader (a name that matches its folder, a description): one that fails stops the build instead of
// being linked into the clients' folders.
const assertSkills = async (path: string): Promise<void> => {
  const stats = await statIfPresent(path)

  if (stats === undefined) {
    return
  }

  if (!stats.isDirectory()) {
    throw new Error(`${path} is not a folder; skills/ holds one folder per skill`)
  }

  await loadSkills(path, { strict: true })
}

// An entry is a file of the package, and its bundle a .js file of its own under one of ENTRY_FOLDERS.
const extraEntries = async (root: string, declared: Record<string, string>): Promise<IBundle[]> => {
  const bundles: IBundle[] = []

  for (const [source, output] of Object.entries(declared)) {
    const isShippedOutput =
      isPackagePath(output) &&
      ENTRY_FOLDERS.includes(output.split('/')[0] ?? '') &&
      output.endsWith('.js') &&
      output !== ENTRY_OUTPUT

    if (!isShippedOutput) {
      throw new Error(
        `mcpKit.entries maps ${source} to ${output}; a bundle is a .js file under ${ENTRY_FOLDERS.join('/ or ')}/, ` +
          `other than ${ENTRY_OUTPUT}`
      )
    }

    if (bundles.some((bundle) => bundle.output === output)) {
      throw new Error(`mcpKit.entries maps two sources to ${output}`)
    }

    const stats = isPackagePath(source) ? await statIfPresent(join(root, source)) : undefined

    if (stats === undefined || !stats.isFile()) {
      throw new Error(`mcpKit.entries names ${source}, which is not a file of the package`)
    }

    bundles.push({ source, output })
  }

  return bundles
}

// dist/ was emptied, so its declaration is always new. A package.json the package keeps in another folder (an
// OpenCode plugin's, in hooks/) is left as it is when it already declares ES modules, and refused when it does not.
const declareModuleScope = async (root: string, folder: string): Promise<void> => {
  const path = join(root, folder, 'package.json')

  if ((await statIfPresent(path)) === undefined) {
    await mkdir(join(root, folder), { recursive: true })
    await writeFile(path, `${JSON.stringify(MODULE_SCOPE)}\n`)

    return
  }

  const { type } = ScopeSchema.parse(JSON.parse(await readFile(path, 'utf8')))

  if (type !== MODULE_SCOPE.type) {
    throw new Error(
      `${folder}/package.json declares the type ${String(type)}, but the bundles the build writes to ${folder}/ are ES ` +
        'modules; declare "type": "module" there or remove the file'
    )
  }
}

const assertMcpJson = async (path: string): Promise<void> => {
  const stats = await statIfPresent(path)

  if (stats === undefined) {
    return
  }

  const parsed = McpJsonSchema.safeParse(JSON.parse(await readFile(path, 'utf8')))

  if (!parsed.success) {
    throw new Error(`${path} is not { "mcpServers": { "<name>": { ... } } }: ${parsed.error.message}`)
  }
}

// Each bundled file of a package lives under one install folder per copy (node_modules/<name>/, inside .pnpm for
// pnpm), so more than one folder for a name is more than one copy. esbuild writes input paths with forward slashes.
const assertSingleCopies = (metafile: Metafile, output: string): void => {
  for (const name of SINGLE_COPY_PACKAGES) {
    const marker = `node_modules/${name}/`

    const copies = new Set(
      Object.keys(metafile.inputs)
        .filter((input) => input.includes(marker))
        .map((input) => input.slice(0, input.lastIndexOf(marker) + marker.length))
    )

    if (copies.size > 1) {
      throw new Error(`The bundle ${output} holds ${copies.size} copies of ${name}: ${[...copies].join(', ')}`)
    }
  }
}

// A package is declared external because a bundle cannot hold it (it reads files of its own install folder), and only
// dist/ ships it, so a hook bundle that would hold one is refused rather than shipped broken. A package's code is known
// by its install folder with links resolved, the folder the build ships, so a linked install counts the same as a
// copied one. esbuild writes input paths relative to the working directory.
const assertNoExternalInlined = async (
  root: string,
  metafile: Metafile,
  output: string,
  external: string[],
  shipped: Map<string, IInstalledPackage>
): Promise<void> => {
  const inlined = await Promise.all(
    Object.entries(metafile.outputs[output]?.inputs ?? {})
      .filter(([, input]) => input.bytesInOutput > 0)
      .map(([path]) => realpath(join(root, path)))
  )

  // runtimePackages has an install for every declared name, or the build failed before bundling.
  for (const [name, { directory }] of shipped) {
    if (!external.includes(name)) {
      continue
    }

    if (inlined.some((input) => input.startsWith(`${directory}${sep}`))) {
      throw new Error(
        `The hook bundle ${output} would inline ${name}, which mcpKit.external declares; hooks cannot use externals, ` +
          `since only the bundles under dist/ get ${SHIPPED_PACKAGES_FOLDER}/`
      )
    }
  }
}

// A CommonJS dependency that requires the SDK pulls in its .cjs build beside the .mjs build an ES module imports. Only
// the files that put bytes into the bundle count: esbuild also reads files whose code tree-shaking then drops.
const assertOneBuild = (metafile: Metafile, output: string): void => {
  const written = metafile.outputs[output]

  if (written === undefined) {
    throw new Error(`esbuild reported no ${output} in its metafile`)
  }

  const shipped = Object.entries(written.inputs)
    .filter(([, input]) => input.bytesInOutput > 0)
    .map(([path]) => path)

  for (const name of ONE_BUILD_PACKAGES) {
    const marker = `node_modules/${name}/`
    const files = shipped.filter((input) => input.includes(marker))

    if (files.some((file) => file.endsWith('.cjs')) && files.some((file) => file.endsWith('.mjs'))) {
      throw new Error(
        `The bundle ${output} holds both the ES module and the CommonJS build of ${name}; a dependency requires it from ` +
          'CommonJS, so the server would run two copies of its classes'
      )
    }
  }
}
