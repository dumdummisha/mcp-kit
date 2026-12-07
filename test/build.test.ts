import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import { buildPackage } from '../src/build/index.js'
import { statIfPresent } from '../src/fs.js'

const VALID_PACKAGE = { name: 'misha-fixture', bin: { 'misha-fixture': 'dist/cli.js' }, engines: { node: '>=24' } }
const NO_SERVER_PACKAGE = { name: 'misha-fixture', engines: { node: '>=24' } }
const ENTRY = "process.stderr.write('built')\n"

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
      'The bundle holds 2 copies of zod: node_modules/zod/, node_modules/dep/node_modules/zod/'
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
      'The bundle holds both the ES module and the CommonJS build of @modelcontextprotocol/server'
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
