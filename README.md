# mcp-kit

A shared library and repository template for local stdio MCP servers written in TypeScript on the MCP TypeScript SDK v2, speaking protocol revision 2026-07-28 and nothing older. The library gives a server its serving loop, result size limits, errors, private credential files, sign-in, redaction and test helpers; the template turns a name into a new server repository with tests and CI. The kit is public, and its first users are a family of private servers named `misha-<concern>`, whose naming the template follows.

- **Building a server on the kit?** [Install it](#install) and read [what each entry point exports](#what-each-entry-point-exports).
- **Starting a new server repository?** [Make a package from the template](#make-a-package-from-the-template).
- **Changing the kit?** See [Development](#development).

Pre-release: not published to npm; you install it from a git commit.

## Install

Pin the kit to a full commit sha, beside the SDK and zod it expects as peer dependencies:

```sh
pnpm add @dumdummisha/mcp-kit@github:dumdummisha/mcp-kit#<40-character commit sha> @modelcontextprotocol/server zod
pnpm add -D @modelcontextprotocol/client esbuild
```

The kit is not on npm yet, so a git pin is the way to install it. That works because `dist/` is committed: installing a commit runs no build and no install script of the kit's own. A full sha names one commit for good, which is why the template's script accepts nothing shorter.

`@modelcontextprotocol/client` and `esbuild` are optional peers, needed only by `./testing` and `./build`. esbuild runs an install script of its own, so allow it in `pnpm-workspace.yaml` (the template does):

```yaml
allowBuilds:
  esbuild: true
```

The peer version ranges are in [`package.json`](package.json).

## Make a package from the template

From a clone of the kit, with pnpm on your `PATH`:

```sh
node scripts/new-package.ts notes --into ~/code
```

The argument is the server's concern: lowercase letters and digits joined by single hyphens. `notes` gives:

| What                      | Value                                                        |
| ------------------------- | ------------------------------------------------------------ |
| Folder                    | `~/code/notes-mcp` (the script refuses one that exists)      |
| Server and package name   | `misha-notes`                                                |
| Sample tool               | `notes_echo` (a hyphen in the concern becomes an underscore) |
| Usage guide for agents    | `skills/notes/SKILL.md`, served as `skill://notes/SKILL.md`  |
| `package.json` repository | `github.com/dumdummisha/notes-mcp`                           |

The script copies [`template/`](template) with those names filled in, runs `pnpm add` to pin the kit and write the lockfile, and formats the result. The pin is `--kit-ref <sha>` when given, otherwise the clone's `HEAD`, which must already be pushed for the install to find it. Then `git init -b main`, commit, and create the repository.

The new package has a `createServer` factory in `src/server.ts`, a CLI in `src/cli.ts`, tests that check its protocol, instructions and tool names, a smoke test that drives the built server over stdio, and a CI workflow running all of them. Its `build` script is `mcp-kit-build`, and its `dist/` is gitignored. After `pnpm build`, an MCP client runs it as `node /absolute/path/to/notes-mcp/dist/cli.js`.

A package with no server (only skills, hooks or an `mcp.json`) starts from the same template with the server taken out:

1. Delete `src/cli.ts`, `src/server.ts`, `test/server.test.ts` and `test/smoke.test.ts`.
2. In `package.json`, delete `bin` and the `test:smoke` script, then `pnpm remove @modelcontextprotocol/server zod @modelcontextprotocol/client esbuild`.
3. Delete the `pnpm test:smoke` step from `.github/workflows/ci.yml`.

`pnpm build` then validates the parts that are present and writes no bundle. Keep at least one test of your own, such as one that checks `mcp.json`, since Vitest fails a run that finds no test files.

## What each entry point exports

[`src/index.ts`](src/index.ts), [`src/testing/index.ts`](src/testing/index.ts) and [`src/build/index.ts`](src/build/index.ts) list every export.

### `@dumdummisha/mcp-kit`

| Area          | Exports                                                                                                | What they do                                                                                                                                                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Serving       | `serveOverStdio`, `runCli`, `SERVE_OPTIONS`                                                            | Serves one `McpServer` per client connection, refuses clients that offer only the 2025 handshake, and exits once on a signal or when stdin closes. `runCli` serves with no arguments, runs a subcommand such as `login`, and exits 2 on anything else.         |
| Results       | `fitted`, `textResult`, `errorResult`, `stamp`, `MAX_LINE_BYTES`                                       | `fitted` wraps a tool handler: a thrown `ToolError` becomes an error result with its code, and a result too large for one stdio line of the SDK client becomes an error carrying your advice.                                                                  |
| Errors        | `ToolError`, `ERROR_CODES`, `errorMessage`, `hasErrorCode`                                             | An expected failure with a message the model can act on and a code from a fixed list.                                                                                                                                                                          |
| HTTP          | `fetchWithDeadline`, `statusErrorCode`, `readErrorJson`                                                | A fetch with a deadline that also stops when the tool call is cancelled, failing as `TIMEOUT`, `ABORTED` or `CONNECTION_ERROR`.                                                                                                                                |
| Private files | `stateDirectory`, `readPrivateFile`, `writePrivateFile`, `createPrivateFile`, `UnsafePrivateFileError` | Files under `~/.<server name>/` that only you can read. Reading refuses a file or folder that is a link, another account's, or open to other accounts; `writePrivateFile` replaces the file whole, an unsafe one included, and reports what was wrong with it. |
| Sign-in       | `createKeySignIn`, `loginCommand`                                                                      | A `login` subcommand that reads a pasted key without echo (or from a pipe), optionally verifies it, and stores it; tools read it on every call, so no restart is needed.                                                                                       |
| Redaction     | `redactText`, `redactError`, `LineRedactor`, `SECRET_PATTERNS`                                         | Hides credentials of known shapes and private key blocks in tool output. It recognises only those shapes.                                                                                                                                                      |
| Skills        | `loadServedSkills`, `skillsDirectory`                                                                  | Loads the package's `skills/` folder strictly, for each connection's server to serve through the MCP skills extension and as `skill://` resources.                                                                                                             |
| Output        | `Logger`, `MarkdownBuilder`, `shownPath`                                                               | A logger that writes to stderr only, since stdout carries MCP messages; a Markdown builder; a path shown with `~` for the home folder.                                                                                                                         |

### `@dumdummisha/mcp-kit/testing`

| Export                                                         | What it does                                                                                                     |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `connectInMemory`                                              | Serves your real server factory with the real serving options over an in-memory pair and connects an SDK client. |
| `startStdioServer`                                             | Runs a built bin as an executable, with a private temporary `HOME`, and connects an SDK client over its stdio.   |
| `stagePackage`                                                 | Copies a package's `dist/` and `skills/` alone into a temporary folder, to prove the build runs without sources. |
| `toolNameProblem`, `fullToolName`, `MAX_FULL_TOOL_NAME_LENGTH` | Checks a tool name against the naming rules the MCP clients impose.                                              |
| `boundPort`, `listenSilently`                                  | The port a server bound, and a listener that accepts connections and never answers.                              |

Each helper takes a cleanup registrar such as Vitest's `onTestFinished` and registers its teardown before it first waits.

### `@dumdummisha/mcp-kit/build` and `mcp-kit-build`

`buildPackage(root)` builds a package laid out like the template, and the `mcp-kit-build` bin runs it on the current folder. It checks `package.json` (the name, `bin` mapping the name to `dist/cli.js`, and an `engines.node` floor such as `">=24"`), validates `skills/`, `hooks/` and `mcp.json` when present, and bundles `src/cli.ts` with every dependency into an executable `dist/cli.js`. The build fails when the bundle would hold two copies of the SDK or zod, or both the ES module and CommonJS builds of the SDK.

### A server on the kit

A complete `src/cli.ts` for a server with one tool that calls an HTTP API with a key the user stores by running `login`:

```ts
#!/usr/bin/env node
import {
  createKeySignIn,
  fetchWithDeadline,
  fitted,
  runCli,
  serveOverStdio,
  statusErrorCode,
  textResult,
  ToolError,
} from '@dumdummisha/mcp-kit'
import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

const SERVER_INFO = { name: 'misha-notes', version: '0.1.0' }

// The key lives in ~/.misha-notes/api-key; `misha-notes login` stores it.
const signIn = createKeySignIn({ serverName: SERVER_INFO.name, keyLabel: 'Notes API key', fileName: 'api-key' })

// Called once per client connection.
const createServer = (): McpServer => {
  const server = new McpServer(SERVER_INFO, { instructions: 'misha-notes MCP server: reads notes.' })

  server.registerTool(
    'notes_get',
    {
      description: 'Return one note by its id.',
      inputSchema: z.object({ id: z.string().describe('The note id, for example "n_42"') }),
      annotations: { readOnlyHint: true },
    },
    fitted(
      SERVER_INFO,
      () => 'The note is too large for one response.',
      async ({ id }, ctx) => {
        const key = await signIn.readKey(ctx.mcpReq.signal)

        const note = await fetchWithDeadline(
          `https://notes.example.com/v1/notes/${encodeURIComponent(id)}`,
          { headers: { authorization: `Bearer ${key}` } },
          { label: 'Notes API request', timeoutMs: 10_000, signal: ctx.mcpReq.signal },
          async (response) => {
            if (!response.ok) {
              throw new ToolError(`The Notes API answered ${response.status}.`, statusErrorCode(response.status))
            }

            return response.json()
          }
        )

        return textResult(note)
      }
    )
  )

  return server
}

await runCli({ serve: () => serveOverStdio(createServer), commands: { login: () => signIn.login() } })
```

Before a key is stored, `notes_get` returns an `AUTH_MISSING` error that tells the model the exact `login` command to run.

## Assumptions and limits

- **One person per computer:** private files are refused when another account could read them, through the owner, the mode or an access control list. Any program running under your own account can still read them, and only the file and its folder are checked, not the folders above.
- **macOS and Linux:** the private-file checks need POSIX ownership and permissions and throw on Windows.
- **Node 24 or newer,** as `engines.node` in [`package.json`](package.json) and the template declare.
- **stdio only:** there is no HTTP transport.
- **The current protocol only:** servers speak 2026-07-28 through SDK v2 and refuse clients that offer only the 2025 `initialize` handshake. The kit carries no compatibility code.
- **No approval or permission code:** the kit has none, and servers built on it carry none: whether a tool call runs is up to the MCP client and its permission rules.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm test:smoke
pnpm format:check
pnpm build
```

`pnpm test:smoke` builds a fixture package with `buildPackage` and drives a staged copy of it over stdio.

`dist/` is committed so that any commit installs by git pin. After changing `src/`, run `pnpm build` and commit `dist/` with the change. The build empties `dist/` first, and CI (`.github/workflows/ci.yml`) rebuilds and fails when the result differs from what is committed, a leftover file included. CI also makes a package from the template with the kit pinned at the pushed commit, on the oldest Node the kit declares, and runs that package's own checks; and it runs the private-file tests on macOS, because the access control list check reads macOS `ls -le` output.

## License

MIT
