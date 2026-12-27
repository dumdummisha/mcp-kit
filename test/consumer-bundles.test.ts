// A consumer that bundles the kit gets the kit's Win32 layer, and the Koffi import it makes on Windows, only when it uses
// a function that reaches a Win32 call. The consumers are bundled with Rollup (resolving packages as a Vite build does,
// through node-resolve) and with esbuild (as the kit's own build bundles a server), from the kit's built dist/ as a
// consumer installs it.
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { nodeResolve } from '@rollup/plugin-node-resolve'
import { build } from 'esbuild'
import { rollup } from 'rollup'
import { describe, expect, it, onTestFinished } from 'vitest'
import { z } from 'zod'

import { isPackageImport, KIT_NATIVE_PACKAGE } from '../src/build/koffi.js'

const KIT_ROOT = fileURLToPath(new URL('..', import.meta.url))
const KIT_DIST = join(KIT_ROOT, 'dist')

const PackageJsonSchema = z.object({
  name: z.string(),
  dependencies: z.record(z.string(), z.string()),
  peerDependencies: z.record(z.string(), z.string()),
})

const KIT_PACKAGE = PackageJsonSchema.parse(JSON.parse(await readFile(join(KIT_ROOT, 'package.json'), 'utf8')))

// The kit's own dependencies stay imports, as for a consumer that installs them beside the kit, so a bundle holds the
// kit's modules and nothing else to read.
const KIT_DEPENDENCIES = Object.keys({ ...KIT_PACKAGE.dependencies, ...KIT_PACKAGE.peerDependencies })

// What a bundle kept as imports, and the absolute paths of the modules that put code into it.
interface IBundled {
  imports: string[]
  modules: string[]
}

type Bundler = (entry: string, folder: string) => Promise<IBundled>

const bundleWithRollup: Bundler = async (entry) => {
  const bundle = await rollup({
    input: entry,
    plugins: [nodeResolve()],
    external: (id) => KIT_DEPENDENCIES.some((name) => isPackageImport(id, name)),
    logLevel: 'silent',
  })

  onTestFinished(() => bundle.close())
  const { output } = await bundle.generate({ format: 'es' })
  const chunks = output.flatMap((item) => (item.type === 'chunk' ? [item] : []))

  return {
    imports: chunks.flatMap(({ imports, dynamicImports }) => [...imports, ...dynamicImports]),
    modules: chunks.flatMap(({ modules }) =>
      Object.entries(modules)
        .filter(([, { renderedLength }]) => renderedLength > 0)
        .map(([id]) => id)
    ),
  }
}

const bundleWithEsbuild: Bundler = async (entry, folder) => {
  const { metafile } = await build({
    absWorkingDir: folder,
    entryPoints: [entry],
    outdir: join(folder, 'out'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: KIT_DEPENDENCIES,
    metafile: true,
    write: false,
    logLevel: 'silent',
  })

  const outputs = Object.values(metafile.outputs)

  return {
    imports: outputs.flatMap(({ imports }) =>
      imports.flatMap(({ path, external }) => (external === true ? [path] : []))
    ),
    modules: outputs.flatMap(({ inputs }) =>
      Object.entries(inputs)
        .filter(([, { bytesInOutput }]) => bytesInOutput > 0)
        .map(([path]) => resolve(folder, path))
    ),
  }
}

const BUNDLERS: [string, Bundler][] = [
  ['Rollup', bundleWithRollup],
  ['esbuild', bundleWithEsbuild],
]

// Process functions a consumer may use: spawnGroup makes Win32 calls on Windows, and runCli is what every server built
// on the kit runs.
const PROCESS_FUNCTIONS = ['spawnGroup', 'runCli']

// A consumer's entry: what it imports from the kit's root, used so no bundler drops the import as unused.
const consumerOf = (names: string[]): string =>
  `import { ${names.join(', ')} } from '${KIT_PACKAGE.name}'\n\nconsole.log(${names.join(', ')})\n`

// Bundles the entry in a folder of its own whose node_modules/ holds the kit, linked as a package manager links a
// dependency, and reads whether the bundle imports Koffi and which of the kit's Win32 modules it holds (the bindings,
// win32.js, and the windows-*.js modules that call them).
const bundleConsumer = async (bundler: Bundler, entrySource: string): Promise<{ koffi: boolean; win32: string[] }> => {
  await mkdir(join(KIT_ROOT, 'node_modules', '.cache'), { recursive: true })
  const folder = await mkdtemp(join(KIT_ROOT, 'node_modules', '.cache', 'mcp-kit-consumer-'))
  onTestFinished(() => rm(folder, { recursive: true, force: true }))
  const link = join(folder, 'node_modules', KIT_PACKAGE.name)
  await mkdir(dirname(link), { recursive: true })
  // A junction on Windows, which needs no privilege; POSIX ignores the type. Unlinked before the folder is removed, so
  // the removal never reaches into the kit.
  await symlink(KIT_ROOT, link, 'junction')
  onTestFinished(() => unlink(link))
  const entry = join(folder, 'consumer.js')
  await writeFile(entry, entrySource)

  const { imports, modules } = await bundler(entry, folder)

  return {
    koffi: imports.some((path) => isPackageImport(path, KIT_NATIVE_PACKAGE)),
    win32: modules
      .map((module) => relative(KIT_DIST, module))
      .filter((path) => /^win(?:32|dows-[a-z]+)\.js$/u.test(path))
      .sort(),
  }
}

describe('[package] Consumer bundles', () => {
  it.for(BUNDLERS)(
    'should leave Koffi and the Win32 modules out of a %s bundle that imports only pure helpers from the root',
    async ([, bundler]) => {
      // Act
      const bundled = await bundleConsumer(bundler, consumerOf(['redactText', 'REDACTED', 'shownPath']))

      // Assert
      expect(bundled).toStrictEqual({ koffi: false, win32: [] })
    }
  )

  it.for(
    BUNDLERS.flatMap(([bundlerName, bundler]) =>
      PROCESS_FUNCTIONS.map((name): [string, string, Bundler] => [bundlerName, name, bundler])
    )
  )('should keep Koffi and the Win32 bindings in a %s bundle that imports %s', async ([, name, bundler]) => {
    // Act
    const bundled = await bundleConsumer(bundler, consumerOf([name]))

    // Assert
    expect(bundled).toStrictEqual({ koffi: true, win32: expect.arrayContaining(['win32.js']) })
  })
})
