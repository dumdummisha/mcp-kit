// What a consumer that bundles the built package gets of the kit: for pure helpers the modules they live in and nothing
// of the Win32 layer, for a process function the Koffi import and the Win32 binding. Each case installs the package's
// own package.json and dist/ in a consumer outside the kit, so the bundler reads the sideEffects list the package ships,
// and judges the bundle by the bundler's own account of it. The bundlers are the two the kit's consumers use: esbuild,
// which the kit's build runs, and Rolldown.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'
import { rolldown } from 'rolldown'
import { describe, expect, it, onTestFinished } from 'vitest'
import { z } from 'zod'

import { isPackageImport, KIT_NATIVE_PACKAGE } from '../src/build/koffi.js'

const KIT_ROOT = fileURLToPath(new URL('..', import.meta.url))

const ManifestSchema = z.object({
  name: z.string(),
  dependencies: z.record(z.string(), z.string()),
  peerDependencies: z.record(z.string(), z.string()),
})

const manifest = ManifestSchema.parse(JSON.parse(await readFile(join(KIT_ROOT, 'package.json'), 'utf8')))

// The packages the kit declares stay imports of the bundle, Koffi among them: the consumer here installs the kit alone.
const DECLARED_PACKAGES = Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })

// Where the consumer has the kit, relative to its own folder, with forward slashes.
const INSTALLED = `node_modules/${manifest.name}`

const CONSUMER = 'consumer.js'
const BUNDLE = 'bundle.js'

// A consumer's one module: the names it imports from the kit's root entry, and the statement that uses them.
const consumer = (names: string, use: string): string =>
  `import { ${names} } from ${JSON.stringify(manifest.name)}\n\n${use}\n`

// Pure helpers behind one function that forwards every argument they require: the consumer is a string, so no type
// checker would report a missing one.
const PURE_HELPERS = consumer(
  'REDACTED, redactText, shownPath',
  'export const shown = (path, userHome, maxLineBytes) => redactText(shownPath(path, userHome), maxLineBytes) + REDACTED'
)

// The modules those helpers live in: shownPath in format, redactText and REDACTED in redaction.
const PURE_HELPER_MODULES = ['dist/format.js', 'dist/redaction.js']

// A process function each, used as a server built on the kit uses it.
const PROCESS_CONSUMERS: [string, string][] = [
  ['spawnGroup', consumer('spawnGroup', 'export const start = (launch, signal) => spawnGroup(launch, signal)')],
  ['runCli', consumer('runCli', 'await runCli({ serve: () => undefined })')],
]

// The kit's Koffi binding, which every Win32 call of the kit goes through.
const WIN32_BINDING = 'dist/win32.js'

// What a bundle holds of the kit: the imports of Koffi it keeps, and the modules of the kit that put bytes into it, as
// paths inside the package.
interface IKitShare {
  koffiImports: string[]
  modules: string[]
}

type Bundler = (root: string) => Promise<IKitShare>

// A consumer folder outside the kit, with the kit installed as its package.json and dist/ and nothing else, so no import
// resolves from the kit's checkout.
const consumerWith = async (source: string): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-kit-consumer-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const installed = join(root, INSTALLED)

  await mkdir(installed, { recursive: true })

  for (const part of ['package.json', 'dist']) {
    await cp(join(KIT_ROOT, part), join(installed, part), { recursive: true })
  }

  await writeFile(join(root, CONSUMER), source)

  return root
}

// Reads the share out of what a bundler reports: every import the bundle keeps, and every module that put bytes into
// it. esbuild names a module relative to its working folder and Rolldown by its absolute path, with the system's
// separator; a module outside the installed kit (the consumer's own) is not part of the share.
const kitShare = (imports: string[], modules: string[]): IKitShare => ({
  koffiImports: [...new Set(imports.filter((path) => isPackageImport(path, KIT_NATIVE_PACKAGE)))].sort(),
  modules: modules
    .map((module) => module.split(sep).join('/').split(`${INSTALLED}/`)[1])
    .filter((path) => path !== undefined)
    .sort(),
})

// As the kit's build bundles a server: one ES module for Node, judged by the metafile.
const bundleWithEsbuild: Bundler = async (root) => {
  const { metafile } = await build({
    absWorkingDir: root,
    entryPoints: [CONSUMER],
    outfile: BUNDLE,
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: DECLARED_PACKAGES,
    metafile: true,
    write: false,
    logLevel: 'silent',
  })

  const written = metafile.outputs[BUNDLE]

  if (written === undefined) {
    throw new Error(`esbuild reported no ${BUNDLE} in its metafile`)
  }

  return kitShare(
    written.imports.map(({ path }) => path),
    Object.entries(written.inputs)
      .filter(([, { bytesInOutput }]) => bytesInOutput > 0)
      .map(([path]) => path)
  )
}

// An ES module for Node from Rolldown, judged by the chunks it generates.
const bundleWithRolldown: Bundler = async (root) => {
  const bundle = await rolldown({
    cwd: root,
    input: CONSUMER,
    platform: 'node',
    external: (id) => DECLARED_PACKAGES.some((name) => isPackageImport(id, name)),
  })

  try {
    const { output } = await bundle.generate({ format: 'esm' })
    const chunks = output.filter((file) => file.type === 'chunk')

    return kitShare(
      chunks.flatMap(({ imports, dynamicImports }) => [...imports, ...dynamicImports]),
      chunks.flatMap(({ modules }) =>
        Object.entries(modules)
          .filter(([, { renderedLength }]) => renderedLength > 0)
          .map(([id]) => id)
      )
    )
  } finally {
    await bundle.close()
  }
}

const BUNDLERS: [string, Bundler][] = [
  ['esbuild', bundleWithEsbuild],
  ['Rolldown', bundleWithRolldown],
]

// Each bundler with each process consumer: the two names of the title, then the bundler and the consumer's module.
const PROCESS_CASES = BUNDLERS.flatMap(([bundler, bundle]) =>
  PROCESS_CONSUMERS.map(([name, source]): [string, string, Bundler, string] => [bundler, name, bundle, source])
)

describe('[package] sideEffects - what a bundled consumer holds of the kit', () => {
  it.for(BUNDLERS)(
    'should hold the modules of the helpers alone, with no import of Koffi, when %s bundles a consumer of pure helpers',
    async ([, bundle]) => {
      // Arrange
      const root = await consumerWith(PURE_HELPERS)

      // Act
      const share = await bundle(root)

      // Assert - the helpers are in the bundle, and no Win32 module or other module of the kit is
      expect(share).toStrictEqual({ koffiImports: [], modules: PURE_HELPER_MODULES })
    }
  )

  it.for(PROCESS_CASES)(
    'should keep the Koffi import and the Win32 binding when %s bundles a consumer of %s',
    async ([, , bundle, source]) => {
      // Arrange
      const root = await consumerWith(source)

      // Act
      const share = await bundle(root)

      // Assert
      expect(share).toStrictEqual({
        koffiImports: [KIT_NATIVE_PACKAGE],
        modules: expect.arrayContaining([WIN32_BINDING]),
      })
    }
  )
})
