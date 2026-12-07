import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, posix } from 'node:path'

import { type Metafile } from 'esbuild'
import { z } from 'zod'

import { statIfPresent } from '../fs.js'
import { loadServedSkills } from '../skills.js'

// The entry every package's bin runs; dist/ holds it and nothing that needs node_modules.
export const ENTRY_SOURCE = 'src/cli.ts'
export const ENTRY_OUTPUT = 'dist/cli.js'

// A folder that holds bundles declares its .js files ES modules itself, so each bundle loads the same under any package
// scope above it, an explicit CommonJS one included.
const MODULE_SCOPE = { type: 'module' }

// The shipped parts of the layout (C1) an extra entry's bundle may go to.
const ENTRY_FOLDERS: readonly string[] = ['dist', 'hooks']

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
  engines: z.object({ node: z.string().regex(/^>=\d+$/u, 'must be a Node floor such as ">=24"') }),
  mcpKit: z
    .strictObject({
      // Further self-contained bundles: a source file of the package to the .js file under dist/ or hooks/ it becomes.
      entries: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
})

const ScopeSchema = z.object({ type: z.string().optional() })

interface IBundle {
  readonly source: string
  readonly output: string
}

// The wrapped official servers keep their vendor's names; each entry is the client configuration of one.
const McpJsonSchema = z.object({ mcpServers: z.record(z.string(), z.record(z.string(), z.unknown())) })

// Builds a package of the kit's layout (C1), where every part is optional: validates the parts that are present
// (skills/, hooks/, mcp.json) and, for a package with a server, bundles src/cli.ts with every dependency into
// dist/cli.js, so a copy of dist/ and skills/ alone runs with no sources and no node_modules. A package with no server
// has neither src/cli.ts nor a bin. Each entry declared in package.json's mcpKit.entries is bundled the same way into
// its own file under dist/ or hooks/, and each of those folders gets a package.json marking it an ES module scope. A
// missing optional part is skipped; a malformed one fails the build.
export const buildPackage = async (root: string): Promise<void> => {
  const packageJson = PackageJsonSchema.parse(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')))
  const hasServer = await assertServerParts(root, packageJson)
  const entries = await extraEntries(root, packageJson.mcpKit?.entries ?? {})

  await loadServedSkills(join(root, 'skills'))
  await assertHooks(join(root, 'hooks'))
  await assertMcpJson(join(root, 'mcp.json'))
  await rm(join(root, 'dist'), { recursive: true, force: true })

  const bundles = hasServer ? [{ source: ENTRY_SOURCE, output: ENTRY_OUTPUT }, ...entries] : entries

  if (bundles.length === 0) {
    return
  }

  for (const folder of new Set(bundles.map(({ output }) => output.split('/')[0] ?? ''))) {
    await declareModuleScope(root, folder)
  }

  // esbuild is an optional peer: a package with nothing to bundle builds without it.
  const { build } = await import('esbuild')

  // One build per bundle, so each holds everything it runs and the copy checks judge it alone.
  for (const { source, output } of bundles) {
    const { metafile } = await build({
      absWorkingDir: root,
      entryPoints: [source],
      outfile: output,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: `node${packageJson.engines.node.slice(2)}`,
      banner: { js: REQUIRE_BANNER },
      metafile: true,
      logLevel: 'warning',
    })

    assertSingleCopies(metafile, output)
    assertOneBuild(metafile, output)
  }

  if (hasServer) {
    await chmod(join(root, ENTRY_OUTPUT), ENTRY_MODE)
  }
}

// A server is src/cli.ts and the bin that runs its bundle, together; neither alone is a package the build can finish.
const assertServerParts = async (root: string, packageJson: z.infer<typeof PackageJsonSchema>): Promise<boolean> => {
  const entry = await statIfPresent(join(root, ENTRY_SOURCE))

  if (packageJson.bin === undefined) {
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

const assertHooks = async (path: string): Promise<void> => {
  const stats = await statIfPresent(path)

  if (stats !== undefined && !stats.isDirectory()) {
    throw new Error(`${path} is not a folder; hooks/ holds the package's hook scripts and plugins`)
  }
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

// A relative path inside the package, written the one way path.posix.normalize writes it.
const isPackagePath = (path: string): boolean =>
  path === posix.normalize(path) && !posix.isAbsolute(path) && path !== '..' && !path.startsWith('../')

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
