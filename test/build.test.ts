import { execFileSync } from 'node:child_process'
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, onTestFinished } from 'vitest'

import { buildPackage, writeLaunchDescriptor } from '../src/build/index.js'
import { shipKoffi } from '../src/build/koffi.js'
import { statIfPresent } from '../src/fs.js'
import { stagePackage } from '../src/testing/stdio.js'
import { isProcessRunning } from '../src/testing/process-fixture.js'

const KIT_ROOT = fileURLToPath(new URL('..', import.meta.url))
const isWindows = process.platform === 'win32'

const VALID_PACKAGE = { name: 'misha-fixture', bin: { 'misha-fixture': 'dist/cli.js' }, engines: { node: '>=24' } }
const NO_SERVER_PACKAGE = { name: 'misha-fixture', engines: { node: '>=24' } }
const ENTRY = "process.stderr.write('built')\n"

const withEntries = (entries: Record<string, string>): string =>
  JSON.stringify({ ...NO_SERVER_PACKAGE, mcpKit: { entries } })

// An mcpKit.external entry: a name, or a name shipped without its dependencies.
type ExternalEntry = string | { name: string; dependencies: 'none' }

// A server package that depends on `dep` and declares it external.
const withExternal = (external: ExternalEntry[], dependencies: Record<string, string> = { dep: '1.0.0' }): string =>
  JSON.stringify({ ...VALID_PACKAGE, dependencies, mcpKit: { external } })

// The workers Stop hook as its package declares it: one built file, no arguments.
const STOP_HOOK = { event: 'Stop', matcher: null, file: 'hooks/stop.js', args: [], timeoutSeconds: 20 }

// A package with no server that bundles src/hooks/stop.ts into hooks/stop.js and declares `hooks`.
const withHooks = (hooks: unknown): string =>
  JSON.stringify({ ...NO_SERVER_PACKAGE, mcpKit: { entries: { 'src/hooks/stop.ts': 'hooks/stop.js' }, hooks } })

// A package folder outside the kit, so nothing resolves from the kit's own node_modules; `files` maps relative paths to
// their content.
const packageWith = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-kit-build-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))

  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }

  return root
}

// A built server package inside the kit's node_modules/.cache, so its imports resolve the kit's SDK and zod. Its
// src/cli.ts imports node:fs, McpServer, zod and the kit's serveOverStdio, defines `serve`, which serves one tool, and
// runs `body`. FIXTURE_MARK, a file under the package, reaches the server through mcpKit.env as the build starts it.
const builtServer = async (body: string): Promise<{ root: string; mark: string }> => {
  await mkdir(join(KIT_ROOT, 'node_modules', '.cache'), { recursive: true })
  const root = await mkdtemp(join(KIT_ROOT, 'node_modules', '.cache', 'mcp-kit-probe-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const mark = join(root, 'mark')

  const cli = [
    "import { appendFileSync } from 'node:fs'",
    "import { McpServer } from '@modelcontextprotocol/server'",
    "import { z } from 'zod'",
    `import { serveOverStdio } from ${JSON.stringify(join(KIT_ROOT, 'src', 'serve.js'))}`,
    'const serve = (close) => serveOverStdio(() => {',
    "  const server = new McpServer({ name: 'misha-fixture', version: '0.0.0' })",
    "  server.registerTool('fixture_echo', { description: 'Echo.', inputSchema: z.object({}) }, () => ({ content: [] }))",
    '  return server',
    '}, { close })',
    body,
  ].join('\n')

  await mkdir(join(root, 'src'))

  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ ...VALID_PACKAGE, mcpKit: { env: { FIXTURE_MARK: mark } } })
  )

  await writeFile(join(root, 'src', 'cli.ts'), cli)

  await buildPackage(root)

  return { root, mark }
}

describe('[build] buildPackage - the package layout', () => {
  it.for<[string, Record<string, string>, string]>([
    [
      'a name that is not a server name',
      { 'package.json': JSON.stringify({ ...VALID_PACKAGE, name: 'Fixture_MCP' }) },
      'must be the server name',
    ],
    [
      'a bin that is not dist/cli.js under the server name',
      { 'package.json': JSON.stringify({ ...VALID_PACKAGE, bin: { 'misha-fixture': 'cli.js' } }), 'src/cli.ts': ENTRY },
      'package.json bin must map misha-fixture to dist/cli.js',
    ],
    [
      'a bin without the server entry',
      { 'package.json': JSON.stringify(VALID_PACKAGE) },
      "package.json has a bin, so the package needs its server's entry src/cli.ts",
    ],
    [
      'a server entry without a bin',
      { 'package.json': JSON.stringify(NO_SERVER_PACKAGE), 'src/cli.ts': ENTRY },
      "src/cli.ts is a server's entry, so package.json needs a bin mapping misha-fixture to dist/cli.js",
    ],
    ['no Node floor', { 'package.json': JSON.stringify({ ...VALID_PACKAGE, engines: {} }) }, 'engines'],
    [
      'a malformed mcp.json',
      { 'package.json': JSON.stringify(NO_SERVER_PACKAGE), 'mcp.json': JSON.stringify({ servers: {} }) },
      'is not { "mcpServers"',
    ],
    [
      'a hooks file instead of a folder',
      { 'package.json': JSON.stringify(NO_SERVER_PACKAGE), hooks: '' },
      'hooks/ holds',
    ],
    [
      'a skill that fails validation',
      {
        'package.json': JSON.stringify(NO_SERVER_PACKAGE),
        'skills/guide/SKILL.md': '---\nname: other\ndescription: x\n---\n',
      },
      '',
    ],
    [
      'an entry bundled outside dist/ and hooks/',
      { 'package.json': withEntries({ 'src/a.ts': 'lib/a.js' }), 'src/a.ts': ENTRY },
      'mcpKit.entries maps src/a.ts to lib/a.js; a bundle is a .js file under dist/ or hooks/, other than dist/cli.js',
    ],
    [
      'an entry bundled into the server bundle',
      { 'package.json': withEntries({ 'src/a.ts': 'dist/cli.js' }), 'src/a.ts': ENTRY },
      'mcpKit.entries maps src/a.ts to dist/cli.js',
    ],
    [
      'an entry bundled into a file other than .js',
      { 'package.json': withEntries({ 'src/a.ts': 'dist/a.mjs' }), 'src/a.ts': ENTRY },
      'mcpKit.entries maps src/a.ts to dist/a.mjs',
    ],
    [
      'an entry bundled out of the package through ..',
      { 'package.json': withEntries({ 'src/a.ts': 'dist/../../a.js' }), 'src/a.ts': ENTRY },
      'mcpKit.entries maps src/a.ts to dist/../../a.js',
    ],
    [
      'two entries bundled into one file',
      {
        'package.json': withEntries({ 'src/a.ts': 'dist/a.js', 'src/b.ts': 'dist/a.js' }),
        'src/a.ts': ENTRY,
        'src/b.ts': ENTRY,
      },
      'mcpKit.entries maps two sources to dist/a.js',
    ],
    [
      'an entry whose source is missing',
      { 'package.json': withEntries({ 'src/a.ts': 'dist/a.js' }) },
      'mcpKit.entries names src/a.ts, which is not a file of the package',
    ],
    [
      'an entry whose source is outside the package',
      { 'package.json': withEntries({ '../a.ts': 'dist/a.js' }) },
      'mcpKit.entries names ../a.ts, which is not a file of the package',
    ],
    [
      'an unknown key under mcpKit',
      { 'package.json': JSON.stringify({ ...NO_SERVER_PACKAGE, mcpKit: { entires: {} } }) },
      'entires',
    ],
    [
      'a hooks/package.json that declares CommonJS',
      {
        'package.json': withEntries({ 'src/guard.ts': 'hooks/guard.js' }),
        'src/guard.ts': ENTRY,
        'hooks/package.json': JSON.stringify({ type: 'commonjs' }),
      },
      'hooks/package.json declares the type commonjs, but the bundles the build writes to hooks/ are ES modules',
    ],
    [
      'variables declared for a package with no server',
      { 'package.json': JSON.stringify({ ...NO_SERVER_PACKAGE, mcpKit: { env: { NOTES_REGION: 'eu' } } }) },
      'mcpKit.env declares the variables a server is started with, and this package has no server',
    ],
    [
      'a variable name that is not a portable one',
      {
        'package.json': JSON.stringify({ ...VALID_PACKAGE, mcpKit: { env: { 'notes-region': 'eu' } } }),
        'src/cli.ts': ENTRY,
      },
      'must be an environment variable name',
    ],
    [
      'an external name that is not a dependency',
      { 'package.json': withExternal(['dep'], {}), 'src/cli.ts': ENTRY },
      'mcpKit.external names dep, which is not in package.json dependencies',
    ],
    [
      'an external name declared twice',
      { 'package.json': withExternal(['dep', 'dep']), 'src/cli.ts': ENTRY },
      'mcpKit.external names dep twice',
    ],
    [
      'an external package shipped alone that is not a dependency',
      { 'package.json': withExternal([{ name: 'dep', dependencies: 'none' }], {}), 'src/cli.ts': ENTRY },
      'mcpKit.external names dep, which is not in package.json dependencies',
    ],
    [
      'an external name declared once plainly and once shipped alone',
      { 'package.json': withExternal(['dep', { name: 'dep', dependencies: 'none' }]), 'src/cli.ts': ENTRY },
      'mcpKit.external names dep twice',
    ],
    [
      'zod declared external to ship alone, which the bundle holds already',
      {
        'package.json': withExternal([{ name: 'zod', dependencies: 'none' }], { zod: '4.0.0' }),
        'src/cli.ts': ENTRY,
        'node_modules/zod/package.json': JSON.stringify({ name: 'zod' }),
      },
      'mcpKit.external would ship zod (needed by package.json) in dist/node_modules/',
    ],
    [
      'external packages for a package that bundles nothing under dist/',
      {
        'package.json': JSON.stringify({
          ...NO_SERVER_PACKAGE,
          dependencies: { dep: '1.0.0' },
          mcpKit: { external: ['dep'] },
        }),
      },
      'mcpKit.external ships packages for the bundles under dist/, and this package builds none',
    ],
    [
      'an external package that is not installed',
      { 'package.json': withExternal(['dep']), 'src/cli.ts': ENTRY },
      'mcpKit.external needs dep for package.json, and it is not installed beside',
    ],
    [
      'an external package that needs zod, which the bundle holds already',
      {
        'package.json': withExternal(['dep']),
        'src/cli.ts': ENTRY,
        'node_modules/dep/package.json': JSON.stringify({ name: 'dep', dependencies: { zod: '4.0.0' } }),
        'node_modules/zod/package.json': JSON.stringify({ name: 'zod' }),
      },
      'mcpKit.external would ship zod (needed by dep) in dist/node_modules/',
    ],
    [
      'a hook for an event the manifest does not know',
      {
        'package.json': withHooks({ claudeCode: [{ ...STOP_HOOK, event: 'PreToolUse' }], opencodePlugin: null }),
        'src/hooks/stop.ts': ENTRY,
      },
      'PreCompact',
    ],
    [
      'hook arguments that are not strings',
      {
        'package.json': withHooks({ claudeCode: [{ ...STOP_HOOK, args: ['--quiet', 1] }], opencodePlugin: null }),
        'src/hooks/stop.ts': ENTRY,
      },
      'args',
    ],
    [
      'a hook declaration without its timeout',
      {
        'package.json': withHooks({ claudeCode: [{ ...STOP_HOOK, timeoutSeconds: undefined }], opencodePlugin: null }),
        'src/hooks/stop.ts': ENTRY,
      },
      'timeoutSeconds',
    ],
    [
      'a hooks declaration that declares no hook',
      { 'package.json': withHooks({ claudeCode: [], opencodePlugin: null }), 'src/hooks/stop.ts': ENTRY },
      'mcpKit.hooks declares no Claude Code hook and no OpenCode plugin',
    ],
    [
      'a hook file outside hooks/',
      {
        'package.json': withHooks({ claudeCode: [{ ...STOP_HOOK, file: 'dist/stop.js' }], opencodePlugin: null }),
        'src/hooks/stop.ts': ENTRY,
      },
      'mcpKit.hooks names dist/stop.js; a hook file or plugin folder is a path under hooks/',
    ],
    [
      'a hook file the build does not leave',
      {
        'package.json': withHooks({ claudeCode: [{ ...STOP_HOOK, file: 'hooks/guard.js' }], opencodePlugin: null }),
        'src/hooks/stop.ts': ENTRY,
      },
      'mcpKit.hooks names the hook file hooks/guard.js, which is not a file after the build',
    ],
    [
      'an OpenCode plugin that is a file, not a folder',
      {
        'package.json': withHooks({ claudeCode: [STOP_HOOK], opencodePlugin: 'hooks/stop.js' }),
        'src/hooks/stop.ts': ENTRY,
      },
      'mcpKit.hooks names the OpenCode plugin hooks/stop.js, which is not a folder after the build',
    ],
    [
      'HOME among the declared variables',
      { 'package.json': JSON.stringify({ ...VALID_PACKAGE, mcpKit: { env: { HOME: '/tmp' } } }), 'src/cli.ts': ENTRY },
      'may not be HOME',
    ],
  ])('should fail on %s', async ([, files, message]) => {
    const root = await packageWith(files)

    await expect(buildPackage(root)).rejects.toThrow(message)
  })

  it('should validate a package with no server and write no bundle', async () => {
    const root = await packageWith({
      'package.json': JSON.stringify(NO_SERVER_PACKAGE),
      'mcp.json': JSON.stringify({ mcpServers: { vendor: { command: 'vendor-mcp' } } }),
      'skills/guide/SKILL.md': '---\nname: guide\ndescription: A guide.\n---\n',
      'dist/stale.js': '',
    })

    await buildPackage(root)

    expect(await statIfPresent(join(root, 'dist'))).toBeUndefined()
  })

  it('should bundle each declared entry into a self-contained file that runs from a staged copy', async () => {
    // Arrange - two entries share a dependency from node_modules; the staged copy sits under a CommonJS scope
    const root = await packageWith({
      'package.json': withEntries({ 'src/run-host.ts': 'dist/run-host.js', 'src/hooks/guard.ts': 'hooks/guard.js' }),
      'src/run-host.ts': "import { word } from 'dep'\n\nprocess.stdout.write(`host ${word}`)\n",
      'src/hooks/guard.ts': "import { word } from 'dep'\n\nprocess.stdout.write(`guard ${word}`)\n",
      'node_modules/dep/package.json': JSON.stringify({ name: 'dep', type: 'module', main: 'index.js' }),
      'node_modules/dep/index.js': "export const word = 'bundled'\n",
      'hooks/session-start.sh': '#!/bin/sh\n',
    })

    const staged = await packageWith({ 'package.json': JSON.stringify({ type: 'commonjs' }) })

    // Act
    await buildPackage(root)
    await cp(join(root, 'dist'), join(staged, 'dist'), { recursive: true })
    await cp(join(root, 'hooks'), join(staged, 'hooks'), { recursive: true })

    // Assert
    const run = (output: string): string => execFileSync(process.execPath, [join(staged, output)], { encoding: 'utf8' })

    expect([run('dist/run-host.js'), run('hooks/guard.js')]).toStrictEqual(['host bundled', 'guard bundled'])
    expect(await readFile(join(root, 'dist', 'package.json'), 'utf8')).toBe('{"type":"module"}\n')
    expect(await readFile(join(root, 'hooks', 'package.json'), 'utf8')).toBe('{"type":"module"}\n')
    expect(await statIfPresent(join(root, 'dist', 'cli.js'))).toBeUndefined()
  })

  it('should leave an external package out of the bundle and ship it with its dependencies so a staged copy runs', async () => {
    // Arrange - dep is linked into node_modules/ as pnpm links it, reads a file of its own install folder as Playwright
    // does, needs leaf (installed beside it in pnpm's store) and absent (optional, not installed)
    const store = 'node_modules/.pnpm/dep@1.0.0/node_modules'

    const root = await packageWith({
      'package.json': withExternal(['dep']),
      'src/cli.ts': "import { word } from 'dep'\n\nprocess.stdout.write(word)\n",
      [`${store}/dep/package.json`]: JSON.stringify({
        name: 'dep',
        main: 'index.js',
        dependencies: { leaf: '1.0.0' },
        optionalDependencies: { absent: '1.0.0' },
      }),
      [`${store}/dep/index.js`]:
        "const { readFileSync } = require('node:fs')\n" +
        "exports.word = readFileSync(require('node:path').join(__dirname, 'word.txt'), 'utf8') + require('leaf')\n",
      [`${store}/dep/word.txt`]: 'shipped ',
      [`${store}/leaf/package.json`]: JSON.stringify({ name: 'leaf', main: 'index.js' }),
      [`${store}/leaf/index.js`]: "module.exports = 'with leaf'\n",
    })

    await symlink(join(root, store, 'dep'), join(root, 'node_modules', 'dep'))
    const staged = await packageWith({})

    // Act
    await buildPackage(root)
    await cp(join(root, 'dist'), join(staged, 'dist'), { recursive: true })

    // Assert
    const output = execFileSync(process.execPath, [join(staged, 'dist', 'cli.js')], { encoding: 'utf8' })

    expect(output).toBe('shipped with leaf')
    expect(await readFile(join(root, 'dist', 'cli.js'), 'utf8')).not.toContain('word.txt')
    expect((await readdir(join(root, 'dist', 'node_modules'))).sort()).toStrictEqual(['dep', 'leaf'])
    expect((await lstat(join(root, 'dist', 'node_modules', 'dep'))).isDirectory()).toBe(true)
  })

  it("should ship Koffi with this machine's one native package only from a build on Windows, deleting nothing outside dist/", async () => {
    // Arrange - a server outside the kit that imports the kit's Win32 module, which imports Koffi on Windows; hooks/
    // holds packages of its own, Koffi's names among them, which no bundle of this build writes
    const root = await packageWith({
      'package.json': JSON.stringify(VALID_PACKAGE),
      'src/cli.ts': `import { win32 } from ${JSON.stringify(join(KIT_ROOT, 'src', 'win32.ts'))}\n\nprocess.stdout.write(typeof win32)\n`,
      'hooks/node_modules/koffi/index.js': '',
      'hooks/node_modules/@koromix/koffi-win32-x64/index.js': '',
      'hooks/node_modules/@koromix/other/keep.js': '',
    })

    const staged = await packageWith({})

    // Act
    await buildPackage(root)
    await cp(join(root, 'dist'), join(staged, 'dist'), { recursive: true })

    // Assert - the staged copy runs, loading Koffi from beside the bundle on Windows
    const output = execFileSync(process.execPath, [join(staged, 'dist', 'cli.js')], { encoding: 'utf8' })
    const shipped = await statIfPresent(join(root, 'dist', 'node_modules'))

    expect({
      output,
      shipped: shipped === undefined ? [] : (await readdir(join(root, 'dist', 'node_modules'))).sort(),
      natives: isWindows ? await readdir(join(root, 'dist', 'node_modules', '@koromix')) : [],
      hooks: (await readdir(join(root, 'hooks', 'node_modules', '@koromix'))).sort(),
      hasHooksKoffi: (await statIfPresent(join(root, 'hooks', 'node_modules', 'koffi'))) !== undefined,
    }).toStrictEqual({
      output: 'function',
      shipped: isWindows ? ['@koromix', 'koffi'] : [],
      natives: isWindows ? [`koffi-${process.platform}-${process.arch}`] : [],
      hooks: ['koffi-win32-x64', 'other'],
      hasHooksKoffi: true,
    })
  })

  it('should ship Koffi beside a hook whose only import of it is a subpath, on Windows', async () => {
    // Arrange - a hook that imports koffi/indirect on Windows only
    const root = await packageWith({
      'package.json': withEntries({ 'src/hooks/guard.ts': 'hooks/guard.js' }),
      'src/hooks/guard.ts':
        "const koffi = process.platform === 'win32' ? await import('koffi/indirect') : null\n\n" +
        "process.stdout.write(koffi === null ? 'no koffi' : typeof koffi.default.load)\n",
    })

    const staged = await packageWith({})

    // Act
    await buildPackage(root)
    await cp(join(root, 'hooks'), join(staged, 'hooks'), { recursive: true })

    // Assert
    const output = execFileSync(process.execPath, [join(staged, 'hooks', 'guard.js')], { encoding: 'utf8' })

    expect({
      output,
      hasKoffi: (await statIfPresent(join(root, 'hooks', 'node_modules', 'koffi'))) !== undefined,
    }).toStrictEqual({ output: isWindows ? 'function' : 'no koffi', hasKoffi: isWindows })
  })

  it('should build and stage a hook package whose files name the whole hooks folder, on every system', async () => {
    // Arrange - the portable files entry the refusal below advises
    const root = await packageWith({
      'package.json': JSON.stringify({
        ...NO_SERVER_PACKAGE,
        files: ['hooks'],
        mcpKit: { entries: { 'src/hooks/guard.ts': 'hooks/guard.js' } },
      }),
      'src/hooks/guard.ts':
        "const koffi = process.platform === 'win32' ? await import('koffi') : null\n\n" +
        "process.stdout.write(koffi === null ? 'no koffi' : typeof koffi.default.load)\n",
    })

    // Act
    await buildPackage(root)
    const staged = await stagePackage(root, onTestFinished)

    // Assert
    const output = execFileSync(process.execPath, [join(staged, 'hooks', 'guard.js')], { encoding: 'utf8' })

    expect(output).toBe(isWindows ? 'function' : 'no koffi')
  })

  it.skipIf(!isWindows)(
    'should fail a build on Windows whose external ships a native package of Koffi, which the kit ships itself',
    async () => {
      // Arrange - a server that imports the kit's Win32 module and declares one of Koffi's native packages external,
      // from an install of its own
      const native = '@koromix/koffi-win32-x64'

      const root = await packageWith({
        'package.json': withExternal([{ name: native, dependencies: 'none' }], { [native]: '3.5.1' }),
        'src/cli.ts':
          `import { win32 } from ${JSON.stringify(join(KIT_ROOT, 'src', 'win32.ts'))}\n` +
          `import ${JSON.stringify(native)}\n\nprocess.stdout.write(typeof win32)\n`,
        [`node_modules/${native}/package.json`]: JSON.stringify({ name: native, main: 'index.js' }),
        [`node_modules/${native}/index.js`]: '',
      })

      // Act
      const building = buildPackage(root)

      // Assert
      await expect(building).rejects.toThrow(`mcpKit.external ships ${native} in dist/node_modules/`)
    }
  )

  it.skipIf(!isWindows)(
    'should fail a build on Windows whose files would not ship the Koffi a hook needs',
    async () => {
      // Arrange - files lists the hook's own files but not its node_modules/
      const root = await packageWith({
        'package.json': JSON.stringify({
          ...NO_SERVER_PACKAGE,
          files: ['hooks/package.json', 'hooks/guard.js'],
          mcpKit: { entries: { 'src/hooks/guard.ts': 'hooks/guard.js' } },
        }),
        'src/hooks/guard.ts': "await import('koffi')\n",
      })

      // Act
      const building = buildPackage(root)

      // Assert
      await expect(building).rejects.toThrow(
        /package\.json files does not ship hooks\/node_modules.*; add hooks to files/u
      )
    }
  )

  it('should ship an external package declared without dependencies alone, though they hold two installs of one name', async () => {
    // Arrange - addon depends on two build tools, each with its own install of mini, as robot-ts's cmake-js brings two
    // minipass versions; at run time addon reads only its own files
    const addon = 'node_modules/addon'

    const files = {
      'src/cli.ts': "import { word } from 'addon'\n\nprocess.stdout.write(word)\n",
      [`${addon}/package.json`]: JSON.stringify({
        name: 'addon',
        main: 'index.js',
        dependencies: { 'tool-a': '1.0.0', 'tool-b': '1.0.0' },
      }),
      [`${addon}/index.js`]:
        "exports.word = require('node:fs').readFileSync(require('node:path').join(__dirname, 'word.txt'), 'utf8')\n",
      [`${addon}/word.txt`]: 'addon alone',
      [`${addon}/node_modules/tool-a/package.json`]: JSON.stringify({
        name: 'tool-a',
        dependencies: { mini: '1.0.0' },
      }),
      [`${addon}/node_modules/tool-a/node_modules/mini/package.json`]: JSON.stringify({
        name: 'mini',
        version: '1.0.0',
      }),
      [`${addon}/node_modules/tool-b/package.json`]: JSON.stringify({
        name: 'tool-b',
        dependencies: { mini: '2.0.0' },
      }),
      [`${addon}/node_modules/tool-b/node_modules/mini/package.json`]: JSON.stringify({
        name: 'mini',
        version: '2.0.0',
      }),
    }

    const plain = await packageWith({ ...files, 'package.json': withExternal(['addon'], { addon: '1.0.0' }) })

    const alone = await packageWith({
      ...files,
      'package.json': withExternal([{ name: 'addon', dependencies: 'none' }], { addon: '1.0.0' }),
    })

    const staged = await packageWith({})

    // Act
    const plainFailure = await buildPackage(plain).then(
      () => undefined,
      (error: unknown) => error
    )

    await buildPackage(alone)
    await cp(join(alone, 'dist'), join(staged, 'dist'), { recursive: true })

    // Assert
    expect(plainFailure).toMatchObject({
      message: expect.stringContaining(
        'dist/node_modules/ holds one install per name, and mcpKit.external needs two of mini'
      ),
    })

    expect(execFileSync(process.execPath, [join(staged, 'dist', 'cli.js')], { encoding: 'utf8' })).toBe('addon alone')
    expect(await readdir(join(alone, 'dist', 'node_modules'))).toStrictEqual(['addon'])

    expect((await readdir(join(alone, 'dist', 'node_modules', 'addon'))).sort()).toStrictEqual([
      'index.js',
      'package.json',
      'word.txt',
    ])
  })

  it.for<[string, string]>([
    ['installed in node_modules', 'node_modules/dep'],
    ['linked into node_modules from a folder of the package', 'packages/dep'],
  ])('should fail when a hook bundle would inline a package declared external, %s', async ([, install]) => {
    // Arrange - the server and a hook both import dep, which mcpKit.external declares
    const root = await packageWith({
      'package.json': JSON.stringify({
        ...VALID_PACKAGE,
        dependencies: { dep: '1.0.0' },
        mcpKit: { external: ['dep'], entries: { 'src/hooks/stop.ts': 'hooks/stop.js' } },
      }),
      'src/cli.ts': "import { word } from 'dep'\n\nprocess.stdout.write(word)\n",
      'src/hooks/stop.ts': "import { word } from 'dep'\n\nprocess.stdout.write(word)\n",
      [`${install}/package.json`]: JSON.stringify({ name: 'dep', type: 'module', main: 'index.js' }),
      [`${install}/index.js`]: "export const word = 'external'\n",
    })

    if (install !== 'node_modules/dep') {
      await mkdir(join(root, 'node_modules'))
      await symlink(join(root, install), join(root, 'node_modules', 'dep'))
    }

    // Act + Assert
    await expect(buildPackage(root)).rejects.toThrow(
      'The hook bundle hooks/stop.js would inline dep, which mcpKit.external declares; hooks cannot use externals'
    )
  })

  it('should publish the declared hooks in dist/hooks.json beside the server bundle once the files they name are built', async () => {
    // Arrange - handoff compaction's shape: one built script for two events, and a hand-written OpenCode plugin
    const hooks = {
      claudeCode: [
        {
          event: 'PreCompact',
          matcher: '',
          file: 'hooks/compaction.js',
          args: ['pre-compact', '--writer-timeout-seconds', '840'],
          timeoutSeconds: 900,
        },
        {
          event: 'SessionStart',
          matcher: 'compact',
          file: 'hooks/compaction.js',
          args: ['session-start'],
          timeoutSeconds: null,
        },
      ],
      opencodePlugin: 'hooks/opencode',
    }

    const root = await packageWith({
      'package.json': JSON.stringify({
        ...VALID_PACKAGE,
        mcpKit: { entries: { 'src/hooks/compaction.ts': 'hooks/compaction.js' }, hooks },
      }),
      'src/cli.ts': ENTRY,
      'src/hooks/compaction.ts': ENTRY,
      'hooks/opencode/index.js': 'export default {}\n',
    })

    // Act
    await buildPackage(root)

    // Assert
    expect(JSON.parse(await readFile(join(root, 'dist', 'hooks.json'), 'utf8'))).toStrictEqual(hooks)
    expect((await readdir(join(root, 'dist'))).sort()).toStrictEqual(['cli.js', 'hooks.json', 'package.json'])
  })

  it('should publish dist/hooks.json for a package with nothing to bundle', async () => {
    // Arrange - a hook file kept as it is in hooks/, no server, no entries
    const hooks = { claudeCode: [{ ...STOP_HOOK, file: 'hooks/stop.js' }], opencodePlugin: null }

    const root = await packageWith({
      'package.json': JSON.stringify({ ...NO_SERVER_PACKAGE, mcpKit: { hooks } }),
      'hooks/stop.js': ENTRY,
    })

    // Act
    await buildPackage(root)

    // Assert
    expect(await readdir(join(root, 'dist'))).toStrictEqual(['hooks.json'])
    expect(JSON.parse(await readFile(join(root, 'dist', 'hooks.json'), 'utf8'))).toStrictEqual(hooks)
  })

  it('should write dist/package.json declaring the bundle an ES module', async () => {
    const root = await packageWith({
      'package.json': JSON.stringify(VALID_PACKAGE),
      'src/cli.ts': ENTRY,
    })

    await buildPackage(root)

    expect(JSON.parse(await readFile(join(root, 'dist', 'package.json'), 'utf8'))).toStrictEqual({ type: 'module' })
  })

  it('should fail when the bundle would hold two copies of zod', async () => {
    // Arrange - the entry imports zod and a dependency with its own nested zod
    const root = await packageWith({
      'package.json': JSON.stringify(VALID_PACKAGE),
      'src/cli.ts': "import { z } from 'zod'\nimport { y } from 'dep'\n\nprocess.stderr.write(`${z}${y}`)\n",
      'node_modules/zod/package.json': JSON.stringify({ name: 'zod', main: 'index.js' }),
      'node_modules/zod/index.js': 'export const z = 1\n',
      'node_modules/dep/package.json': JSON.stringify({ name: 'dep', main: 'index.js' }),
      'node_modules/dep/index.js': "export { z as y } from 'zod'\n",
      'node_modules/dep/node_modules/zod/package.json': JSON.stringify({ name: 'zod', main: 'index.js' }),
      'node_modules/dep/node_modules/zod/index.js': 'export const z = 2\n',
    })

    // Act + Assert
    await expect(buildPackage(root)).rejects.toThrow(
      'The bundle dist/cli.js holds 2 copies of zod: node_modules/zod/, node_modules/dep/node_modules/zod/'
    )
  })

  it("should fail when the bundle would hold the SDK's CommonJS build beside its ES module build", async () => {
    // Arrange - the entry imports the SDK, and a CommonJS dependency requires the same install folder
    const sdk = 'node_modules/@modelcontextprotocol/server'

    const root = await packageWith({
      'package.json': JSON.stringify(VALID_PACKAGE),
      'src/cli.ts':
        "import { McpServer } from '@modelcontextprotocol/server'\nimport dep from 'dep'\n\nprocess.stderr.write(`${McpServer}${dep}`)\n",
      [`${sdk}/package.json`]: JSON.stringify({
        name: '@modelcontextprotocol/server',
        exports: { '.': { import: './index.mjs', require: './index.cjs' } },
      }),
      [`${sdk}/index.mjs`]: 'export class McpServer {}\n',
      [`${sdk}/index.cjs`]: 'exports.McpServer = class McpServer {}\n',
      'node_modules/dep/package.json': JSON.stringify({ name: 'dep', main: 'index.cjs' }),
      'node_modules/dep/index.cjs': "module.exports = require('@modelcontextprotocol/server').McpServer\n",
    })

    // Act + Assert
    await expect(buildPackage(root)).rejects.toThrow(
      'The bundle dist/cli.js holds both the ES module and the CommonJS build of @modelcontextprotocol/server'
    )
  })

  it("should build when esbuild reads the SDK's CommonJS build but tree-shaking leaves none of it in the bundle", async () => {
    // Arrange - a side-effect-free dependency re-exports, unused, a CommonJS file that requires the SDK
    const sdk = 'node_modules/@modelcontextprotocol/server'

    const root = await packageWith({
      'package.json': JSON.stringify(VALID_PACKAGE),
      'src/cli.ts':
        "import { McpServer } from '@modelcontextprotocol/server'\nimport { used } from 'dep'\n\nprocess.stderr.write(`${McpServer}${used}`)\n",
      [`${sdk}/package.json`]: JSON.stringify({
        name: '@modelcontextprotocol/server',
        exports: { '.': { import: './index.mjs', require: './index.cjs' } },
      }),
      [`${sdk}/index.mjs`]: 'export class McpServer {}\n',
      [`${sdk}/index.cjs`]: 'exports.McpServer = class McpServer {}\n',
      'node_modules/dep/package.json': JSON.stringify({ name: 'dep', main: 'index.js', sideEffects: false }),
      'node_modules/dep/index.js': "export const used = 1\nexport { unused } from './legacy.cjs'\n",
      'node_modules/dep/legacy.cjs': "exports.unused = require('@modelcontextprotocol/server').McpServer\n",
    })

    // Act
    await buildPackage(root)

    // Assert
    expect(await readFile(join(root, 'dist', 'cli.js'), 'utf8')).not.toContain('exports.McpServer')
  })
})

describe('[build] writeLaunchDescriptor', () => {
  it('should write no descriptor for a package with no server', async () => {
    // Arrange
    const root = await packageWith({ 'package.json': JSON.stringify(NO_SERVER_PACKAGE) })

    // Act
    await writeLaunchDescriptor(root)

    // Assert
    expect(await statIfPresent(join(root, 'dist'))).toBeUndefined()
  })

  it('should fail, writing nothing, when the built server exits before listing its tools', async () => {
    // Arrange
    const root = await packageWith({ 'package.json': JSON.stringify(VALID_PACKAGE), 'src/cli.ts': 'process.exit(3)\n' })
    await buildPackage(root)

    // Act
    const attempt = writeLaunchDescriptor(root)

    // Assert
    await expect(attempt).rejects.toThrow(/^Listing the tools of the built server dist\/cli\.js failed: /u)
    expect(await statIfPresent(join(root, 'dist', 'launch.json'))).toBeUndefined()
  })

  it('should end the server by closing its stdin, so its own shutdown runs before any signal', async () => {
    // Arrange - the server marks a SIGTERM and its shutdown's close separately
    const { root, mark } = await builtServer(
      "process.on('SIGTERM', () => appendFileSync(process.env.FIXTURE_MARK, 'SIGTERM\\n'))\n" +
        "serve(async () => appendFileSync(process.env.FIXTURE_MARK, 'closed\\n'))"
    )

    // Act
    await writeLaunchDescriptor(root)

    // Assert
    expect(await readFile(mark, 'utf8')).toBe('closed\n')

    expect(JSON.parse(await readFile(join(root, 'dist', 'launch.json'), 'utf8'))).toMatchObject({
      tools: ['fixture_echo'],
    })
  })

  it('should fail, writing nothing, when the built server writes a line to stdout that is not a protocol message', async () => {
    // Arrange - a startup line before correct protocol replies, which the SDK client skips
    const { root } = await builtServer("console.log('ready')\nserve()")

    // Act
    const attempt = writeLaunchDescriptor(root)

    // Assert
    await expect(attempt).rejects.toThrow(
      'Listing the tools of the built server dist/cli.js failed: The server wrote a line to stdout that is not a ' +
        'JSON-RPC message, starting "ready"'
    )

    expect(await statIfPresent(join(root, 'dist', 'launch.json'))).toBeUndefined()
  })

  // Windows has no SIGTERM to handle: a server still up past stdin EOF has its Job terminated at once there.
  it.for<[string, string, string]>([
    ...(isWindows
      ? []
      : [
          [
            'a line from its SIGTERM handler, once it stayed up past stdin EOF',
            'setInterval(() => undefined, 1000)\n' +
              "process.on('SIGTERM', () => process.stdout.write('stopping\\n', () => process.exit(0)))\n" +
              'serve(() => new Promise(() => undefined))',
            'stopping',
          ] satisfies [string, string, string],
        ]),
    [
      'bytes without a newline as it exits',
      "serve(() => new Promise((resolve) => process.stdout.write('stopped', () => resolve())))",
      'stopped',
    ],
  ])(
    'should fail, writing nothing, when the built server writes to stdout during its shutdown: %s',
    async ([, body, line]) => {
      // Arrange - a server that lists its tools correctly and only then writes output that is not a protocol message; it
      // ends only once the write has flushed, since a write to a pipe is asynchronous on macOS
      const { root } = await builtServer(body)

      // Act
      const attempt = writeLaunchDescriptor(root)

      // Assert
      await expect(attempt).rejects.toThrow(
        `The server wrote a line to stdout that is not a JSON-RPC message, starting ${JSON.stringify(line)}`
      )

      expect(await statIfPresent(join(root, 'dist', 'launch.json'))).toBeUndefined()
    }
  )

  it('should end the process group of the built server, so a helper it started does not outlive the build', async () => {
    // Arrange - the server starts a long-lived helper in its group and records the helper's pid before serving
    const { root, mark } = await builtServer(
      "import { spawn } from 'node:child_process'\n" +
        "const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })\n" +
        'appendFileSync(process.env.FIXTURE_MARK, String(helper.pid))\n' +
        'serve()'
    )

    onTestFinished(async () => {
      const pid = Number(await readFile(mark, 'utf8'))

      if (isProcessRunning(pid)) {
        process.kill(pid, 'SIGKILL')
      }
    })

    // Act
    await writeLaunchDescriptor(root)

    // Assert
    expect(isProcessRunning(Number(await readFile(mark, 'utf8')))).toBe(false)
  })
})

// A Koffi install as the package manager lays it out: Koffi beside its native packages, each with its .node file.
const koffiInstall = async (natives: Record<string, string[]>): Promise<string> => {
  const root = await packageWith({
    'package.json': '{}',
    'node_modules/koffi/package.json': JSON.stringify({
      name: 'koffi',
      main: './index.cjs',
      exports: { '.': { import: './index.js', require: './index.cjs' } },
    }),
    'node_modules/koffi/index.js': '',
    'node_modules/koffi/index.cjs': '',
    'node_modules/koffi/index.d.ts': '',
    'node_modules/koffi/cnoke.cjs': '',
    'node_modules/koffi/LICENSE.txt': '',
    'node_modules/koffi/README.md': '',
    'node_modules/koffi/src/koffi/index.js': '',
    'node_modules/koffi/src/koffi/src/static.js': '',
    'node_modules/koffi/src/koffi/src/static.cjs': '',
    'node_modules/koffi/src/koffi/src/trampolines.cjs': '',
    'node_modules/koffi/src/koffi/src/interp.js': '',
    'node_modules/koffi/src/koffi/src/ffi.cc': '',
    'node_modules/koffi/vendor/node-api-headers/index.js': '',
    'node_modules/koffi/lib/native/base/base.cc': '',
  })

  for (const [name, files] of Object.entries(natives)) {
    for (const file of files) {
      await mkdir(dirname(join(root, 'node_modules', '@koromix', name, file)), { recursive: true })
      await writeFile(join(root, 'node_modules', '@koromix', name, file), '')
    }
  }

  return root
}

// Every file under a folder, relative to it, with forward slashes.
const filesUnder = async (folder: string): Promise<string[]> =>
  (await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) =>
      join(entry.parentPath, entry.name)
        .slice(folder.length + 1)
        .split('\\')
        .join('/')
    )
    .sort()

describe('[build] shipKoffi', () => {
  it("should ship Koffi's run-time files and the one native package of the system named, nothing else", async () => {
    // Arrange
    const install = await koffiInstall({
      'koffi-win32-x64': ['package.json', 'index.js', 'win32_x64/koffi.node'],
      'koffi-linux-x64': ['package.json', 'index.js', 'linux_x64/koffi.node'],
    })

    const target = await packageWith({})

    // Act
    await shipKoffi(install, target, 'win32', 'x64')

    // Assert
    expect(await filesUnder(join(target, 'node_modules'))).toStrictEqual([
      '@koromix/koffi-win32-x64/index.js',
      '@koromix/koffi-win32-x64/package.json',
      '@koromix/koffi-win32-x64/win32_x64/koffi.node',
      'koffi/LICENSE.txt',
      'koffi/index.cjs',
      'koffi/index.js',
      'koffi/package.json',
      'koffi/src/koffi/index.js',
      'koffi/src/koffi/src/static.cjs',
      'koffi/src/koffi/src/static.js',
    ])
  })

  it.for<[string, Record<string, string[]>]>([
    ['a native package that is not installed', {}],
    ['a native package without its native file', { 'koffi-win32-x64': ['package.json', 'index.js'] }],
  ])('should fail for %s, shipping nothing', async ([, natives]) => {
    // Arrange
    const install = await koffiInstall(natives)
    const target = await packageWith({})

    // Act
    const shipping = shipKoffi(install, target, 'win32', 'x64')

    // Assert
    await expect(shipping).rejects.toThrow('has no native file in @koromix/koffi-win32-x64')
    expect(await statIfPresent(join(target, 'node_modules'))).toBeUndefined()
  })

  it('should replace only the two package folders it writes, leaving every other package there', async () => {
    // Arrange - an earlier copy of both, beside another native package and packages of the folder's own
    const install = await koffiInstall({ 'koffi-win32-x64': ['package.json', 'index.js', 'win32_x64/koffi.node'] })

    const target = await packageWith({
      'node_modules/koffi/old.js': '',
      'node_modules/@koromix/koffi-win32-x64/old.js': '',
      'node_modules/@koromix/koffi-darwin-arm64/index.js': '',
      'node_modules/@koromix/other/index.js': '',
      'node_modules/zod/index.js': '',
    })

    // Act
    await shipKoffi(install, target, 'win32', 'x64')

    // Assert
    expect(await filesUnder(join(target, 'node_modules'))).toStrictEqual([
      '@koromix/koffi-darwin-arm64/index.js',
      '@koromix/koffi-win32-x64/index.js',
      '@koromix/koffi-win32-x64/package.json',
      '@koromix/koffi-win32-x64/win32_x64/koffi.node',
      '@koromix/other/index.js',
      'koffi/LICENSE.txt',
      'koffi/index.cjs',
      'koffi/index.js',
      'koffi/package.json',
      'koffi/src/koffi/index.js',
      'koffi/src/koffi/src/static.cjs',
      'koffi/src/koffi/src/static.js',
      'zod/index.js',
    ])
  })

  it.for<[string, string, Record<string, string>, string[]]>([
    // node_modules itself is the link, so its koffi is the shared install's
    ['node_modules', '', {}, ['sentinel.js']],
    // the folder's own koffi sits beside the linked @koromix, and the build must refuse before it replaces that koffi
    ['@koromix folder in node_modules', '@koromix', { 'node_modules/koffi/old.js': '' }, ['old.js']],
  ])(
    'should refuse a %s that is a link, leaving the install it points to and the koffi beside it as they were',
    async ([, linked, local, koffiAfter]) => {
      // Arrange - the folder's node_modules (or its @koromix) is a junction (a link on POSIX) into a shared install
      const install = await koffiInstall({ 'koffi-win32-x64': ['package.json', 'index.js', 'win32_x64/koffi.node'] })

      const shared = await packageWith({
        'koffi/sentinel.js': '',
        'koffi-win32-x64/sentinel.js': '',
        '@koromix/koffi-win32-x64/sentinel.js': '',
      })

      const target = await packageWith(local)
      const link = join(target, 'node_modules', linked)
      await mkdir(dirname(link), { recursive: true })
      await symlink(shared, link, 'junction')

      // Act
      const shipping = shipKoffi(install, target, 'win32', 'x64')

      // Assert
      await expect(shipping).rejects.toThrow('is a link')

      expect({
        shared: await filesUnder(shared),
        koffi: await filesUnder(join(target, 'node_modules', 'koffi')),
      }).toStrictEqual({
        shared: ['@koromix/koffi-win32-x64/sentinel.js', 'koffi-win32-x64/sentinel.js', 'koffi/sentinel.js'],
        koffi: koffiAfter,
      })
    }
  )
})
