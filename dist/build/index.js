import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { statIfPresent } from '../fs.js';
import { loadServedSkills } from '../skills.js';
// The entry every package's bin runs; dist/ holds it and nothing that needs node_modules.
export const ENTRY_SOURCE = 'src/cli.ts';
export const ENTRY_OUTPUT = 'dist/cli.js';
// dist/ declares its .js files ES modules itself, so the entry loads the same under any package scope above it, an
// explicit CommonJS one included.
const DIST_PACKAGE_JSON = 'dist/package.json';
const DIST_PACKAGE = { type: 'module' };
// Packages a server bundle must hold exactly one copy of: two copies of the SDK or zod would mean two class identities
// and two schema registries in one process.
export const SINGLE_COPY_PACKAGES = ['@modelcontextprotocol/server', '@modelcontextprotocol/core', 'zod'];
// Packages that ship an ES module build (.mjs) and a CommonJS build (.cjs) of the same classes: a bundle holding both
// has two McpServer classes in one install folder, and serveStdio's instanceof check fails for one of them.
const ONE_BUILD_PACKAGES = ['@modelcontextprotocol/server', '@modelcontextprotocol/core'];
// Mode of the built entry: executable by its owner, readable and executable by everyone, as npm installs a bin.
const ENTRY_MODE = 0o755;
// Some bundled dependencies are CommonJS and call require(); an ESM bundle gets one from createRequire.
const REQUIRE_BANNER = "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);";
const PackageJsonSchema = z.object({
    name: z
        .string()
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u, 'must be the server name: lowercase letters and digits joined by hyphens'),
    bin: z.record(z.string(), z.string()).optional(),
    engines: z.object({ node: z.string().regex(/^>=\d+$/u, 'must be a Node floor such as ">=24"') }),
});
// The wrapped official servers keep their vendor's names; each entry is the client configuration of one.
const McpJsonSchema = z.object({ mcpServers: z.record(z.string(), z.record(z.string(), z.unknown())) });
// Builds a package of the kit's layout (C1), where every part is optional: validates the parts that are present
// (skills/, hooks/, mcp.json) and, for a package with a server, bundles src/cli.ts with every dependency into
// dist/cli.js, beside a dist/package.json marking it an ES module, so a copy of dist/ and skills/ alone runs with no
// sources and no node_modules. A package with no server has neither src/cli.ts nor a bin, and gets no bundle. A missing
// optional part is skipped; a malformed one fails the build.
export const buildPackage = async (root) => {
    const packageJson = PackageJsonSchema.parse(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')));
    const hasServer = await assertServerParts(root, packageJson);
    await loadServedSkills(join(root, 'skills'));
    await assertHooks(join(root, 'hooks'));
    await assertMcpJson(join(root, 'mcp.json'));
    await rm(join(root, 'dist'), { recursive: true, force: true });
    if (!hasServer) {
        return;
    }
    // esbuild is an optional peer: a package with nothing to bundle builds without it.
    const { build } = await import('esbuild');
    const { metafile } = await build({
        absWorkingDir: root,
        entryPoints: [ENTRY_SOURCE],
        outfile: ENTRY_OUTPUT,
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: `node${packageJson.engines.node.slice(2)}`,
        banner: { js: REQUIRE_BANNER },
        metafile: true,
        logLevel: 'warning',
    });
    assertSingleCopies(metafile);
    assertOneBuild(metafile);
    await chmod(join(root, ENTRY_OUTPUT), ENTRY_MODE);
    await writeFile(join(root, DIST_PACKAGE_JSON), `${JSON.stringify(DIST_PACKAGE)}\n`);
};
// A server is src/cli.ts and the bin that runs its bundle, together; neither alone is a package the build can finish.
const assertServerParts = async (root, packageJson) => {
    const entry = await statIfPresent(join(root, ENTRY_SOURCE));
    if (packageJson.bin === undefined) {
        if (entry !== undefined) {
            throw new Error(`${ENTRY_SOURCE} is a server's entry, so package.json needs a bin mapping ${packageJson.name} to ${ENTRY_OUTPUT}`);
        }
        return false;
    }
    if (packageJson.bin[packageJson.name] !== ENTRY_OUTPUT) {
        throw new Error(`package.json bin must map ${packageJson.name} to ${ENTRY_OUTPUT}`);
    }
    if (entry === undefined || !entry.isFile()) {
        throw new Error(`package.json has a bin, so the package needs its server's entry ${ENTRY_SOURCE}`);
    }
    return true;
};
const assertHooks = async (path) => {
    const stats = await statIfPresent(path);
    if (stats !== undefined && !stats.isDirectory()) {
        throw new Error(`${path} is not a folder; hooks/ holds the package's hook scripts and plugins`);
    }
};
const assertMcpJson = async (path) => {
    const stats = await statIfPresent(path);
    if (stats === undefined) {
        return;
    }
    const parsed = McpJsonSchema.safeParse(JSON.parse(await readFile(path, 'utf8')));
    if (!parsed.success) {
        throw new Error(`${path} is not { "mcpServers": { "<name>": { ... } } }: ${parsed.error.message}`);
    }
};
// Each bundled file of a package lives under one install folder per copy (node_modules/<name>/, inside .pnpm for
// pnpm), so more than one folder for a name is more than one copy. esbuild writes input paths with forward slashes.
const assertSingleCopies = (metafile) => {
    for (const name of SINGLE_COPY_PACKAGES) {
        const marker = `node_modules/${name}/`;
        const copies = new Set(Object.keys(metafile.inputs)
            .filter((input) => input.includes(marker))
            .map((input) => input.slice(0, input.lastIndexOf(marker) + marker.length)));
        if (copies.size > 1) {
            throw new Error(`The bundle holds ${copies.size} copies of ${name}: ${[...copies].join(', ')}`);
        }
    }
};
// A CommonJS dependency that requires the SDK pulls in its .cjs build beside the .mjs build an ES module imports. Only
// the files that put bytes into the bundle count: esbuild also reads files whose code tree-shaking then drops.
const assertOneBuild = (metafile) => {
    const output = metafile.outputs[ENTRY_OUTPUT];
    if (output === undefined) {
        throw new Error(`esbuild reported no ${ENTRY_OUTPUT} in its metafile`);
    }
    const shipped = Object.entries(output.inputs)
        .filter(([, input]) => input.bytesInOutput > 0)
        .map(([path]) => path);
    for (const name of ONE_BUILD_PACKAGES) {
        const marker = `node_modules/${name}/`;
        const files = shipped.filter((input) => input.includes(marker));
        if (files.some((file) => file.endsWith('.cjs')) && files.some((file) => file.endsWith('.mjs'))) {
            throw new Error(`The bundle holds both the ES module and the CommonJS build of ${name}; a dependency requires it from ` +
                'CommonJS, so the server would run two copies of its classes');
        }
    }
};
