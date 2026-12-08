# mcp-kit

A shared library and repository template for local stdio MCP servers written in TypeScript on the MCP TypeScript SDK v2, speaking protocol revision 2026-07-28 and nothing older. The library gives a server its serving loop, result size limits, errors, private credential files, sign-in, subprocesses, a tool-free model call with image and video readers, redaction and test helpers; the template turns a name into a new server repository with tests and CI. The kit is public, and its first users are a family of private servers named `misha-<concern>`, whose naming the template follows.

- **Building a server on the kit?** [Install it](#install) and read [what each entry point exports](#what-each-entry-point-exports).
- **Starting a new server repository?** [Make a package from the template](#make-a-package-from-the-template).
- **Changing the kit?** See [Development](#development).

Published to npm as [`@dumdummisha/mcp-kit`](https://www.npmjs.com/package/@dumdummisha/mcp-kit).

## Install

Add the kit beside the SDK and zod it expects as peer dependencies:

```sh
pnpm add @dumdummisha/mcp-kit @modelcontextprotocol/server zod
pnpm add -D @modelcontextprotocol/client esbuild
```

A commit that is not released yet installs by a git pin to its full sha, `@dumdummisha/mcp-kit@github:dumdummisha/mcp-kit#<40-character commit sha>`. That works because `dist/` is committed: installing a commit runs no build and no install script of the kit's own. A full sha names one commit for good, which is why the template's script, which pins this way, accepts nothing shorter.

`@modelcontextprotocol/client` and `esbuild` are optional peers. `./testing` needs the client; `./build` needs esbuild to bundle and the client to list a built server's tools. esbuild runs an install script of its own, so allow it in `pnpm-workspace.yaml` (the template does):

```yaml
allowBuilds:
  esbuild: true
```

The peer version ranges are in [`package.json`](package.json).

`./adf` needs `extended-markdown-adf-parser`, an optional peer pinned to one exact version, with a fix the kit ships in [`patches/`](patches). pnpm applies only the installing project's patches, so a server that imports `./adf`:

1. adds the parser at the exact version in the kit's `peerDependencies`;
2. copies `node_modules/@dumdummisha/mcp-kit/patches/extended-markdown-adf-parser@<version>.patch` into its own `patches/`;
3. lists that file under `patchedDependencies` in its `pnpm-workspace.yaml`, as the kit's own does.

The first conversion refuses an unpatched parser with an error that says so.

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

The new package has a `createServer` factory in `src/server.ts`, a CLI in `src/cli.ts`, tests that check its protocol, instructions and tool names, a smoke test that drives the built server over stdio, and a CI workflow running all of them. Its `build` script is `mcp-kit-build`, and its `dist/` is gitignored. `files` in its `package.json` lists what it ships (`dist` and `skills`); add a folder the server reads at run time there, and the smoke test stages it too. After `pnpm build`, an MCP client runs it as `node /absolute/path/to/notes-mcp/dist/cli.js`, and `dist/launch.json` [describes that launch](#dumdummishamcp-kitbuild-and-mcp-kit-build) for tools that connect the server.

A package with no server (only skills, hooks or an `mcp.json`) starts from the same template with the server taken out:

1. Delete `src/cli.ts`, `src/server.ts`, `test/server.test.ts` and `test/smoke.test.ts`.
2. In `package.json`, delete `bin` and the `test:smoke` script, then `pnpm remove @modelcontextprotocol/server zod @modelcontextprotocol/client esbuild`.
3. Delete the `pnpm test:smoke` step from `.github/workflows/ci.yml`.

`pnpm build` then validates the parts that are present and writes no bundle. Keep at least one test of your own, such as one that checks `mcp.json`, since Vitest fails a run that finds no test files.

## What each entry point exports

[`src/index.ts`](src/index.ts), [`src/testing/index.ts`](src/testing/index.ts) and [`src/build/index.ts`](src/build/index.ts) list every export.

### `@dumdummisha/mcp-kit`

| Area                    | Exports                                                                                                                                                                                                                                                                                                  | What they do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Serving                 | `serveOverStdio`, `runCli`, `SERVE_OPTIONS`                                                                                                                                                                                                                                                              | Serves one `McpServer` per client connection, refuses clients that offer only the 2025 handshake, and exits once on a signal or when stdin closes. `runCli` serves with no arguments and runs a subcommand a person types. A subcommand declared as `{ usage, run }` gets the arguments after its name; one given as a plain function takes none. Anything else exits 2 with the usage, which never echoes an argument, since one can be a pasted credential.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Progress                | `progressOf`                                                                                                                                                                                                                                                                                             | Turns the steps of a long tool call into MCP progress notifications when the client asked for progress, and does nothing when it did not.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Results                 | `fitted`, `textResult`, `errorResult`, `stamp`, `MAX_LINE_BYTES`                                                                                                                                                                                                                                         | `fitted` wraps a tool handler: a thrown `ToolError` becomes an error result with its code, and a result too large for one stdio line of the SDK client becomes an error carrying your advice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Errors                  | `ToolError`, `ERROR_CODES`, `errorMessage`, `hasErrorCode`                                                                                                                                                                                                                                               | An expected failure with a message the model can act on and a code from a fixed list.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| HTTP                    | `fetchWithDeadline`, `statusErrorCode`, `readErrorJson`                                                                                                                                                                                                                                                  | A fetch with a deadline that also stops when the tool call is cancelled, failing as `TIMEOUT`, `ABORTED` or `CONNECTION_ERROR`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Private files           | `stateDirectory`, `readPrivateFile`, `writePrivateFile`, `createPrivateFile`, `ensurePrivateDirectory`, `UnsafePrivateFileError`                                                                                                                                                                         | Files under `~/.<server name>/` that only you can read. Reading refuses a file or folder that is a link, another account's, or open to other accounts; `writePrivateFile` replaces the file whole, an unsafe one included, and reports what was wrong with it. `ensurePrivateDirectory` makes or checks the folder alone, for a file the kit does not write, such as a SQLite database.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Sign-in                 | `createSignIn`, `storedSignIn`, `registerSignInTools`, `NO_TARGET`, `SignInRequiredError`, `BROWSER_COMMAND`                                                                                                                                                                                             | Every sign-in starts from a tool and the human acts only in the browser. `<prefix>_login` claims the target's slot across processes (a SQLite writer lock the operating system releases when the owner dies), starts or joins the attempt, and returns at once with the attempt id and what the human approves; `<prefix>_auth_status` reports the attempt (pending, signed in, refused, cancelled, interrupted, failed, superseded) and, apart from it, whether the stored credential works now; `<prefix>_login_cancel` ends an attempt from any client; `<prefix>_logout` forgets a local grant. A candidate is verified before it replaces the stored credential, and its commit is fenced, so a late approval never undoes a cancel, a logout or a newer sign-in; `update` serializes a refresh across processes and finishes it whatever the caller's signal does. Attempts have no kit deadline. `storedSignIn` is the recipe for a pasted secret; a missing or refused credential throws one error text naming the login tool and the BLOCKED line for a worker. State lives in `~/.<server>/sign-in/`. |
| Sign-in steps           | `secretPage`, `browserConsent`, `runSignInCli`                                                                                                                                                                                                                                                           | The acquire steps of an attempt. `secretPage` opens a private launch file holding the form and a fresh AES-GCM key; the browser posts only the sealed envelope to the attempt's loopback listener, so nothing in plaintext leaves the page. `browserConsent` runs an OAuth consent with a loopback redirect (exact Host and path, the attempt's state on refusals too, PKCE S256), leaving the token exchange to the caller. `runSignInCli` runs a CLI with a fixed argv and a private browser opener, and ends its process group on cancel. The browser always opens on a file path, never on a URL carrying a capability.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Google OAuth            | `signInWithGoogle`, `refreshGoogleToken`, `requireGoogleClient`, `GoogleGrantSchema`, and the steps they are built from                                                                                                                                                                                  | Google sign-in for a Desktop OAuth client the user makes in their own Google Cloud project: `signInWithGoogle` is the acquire step (consent and exchange, optionally for one address), and `refreshGoogleToken` returns a grant whose token lasts as long as the caller asks, refreshed through the sign-in's serialized update. The kit ships no client: the server reads the user's client file.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Subprocesses            | `runSubprocess`, `stderrDetail`                                                                                                                                                                                                                                                                          | Runs a program with a deadline, cancellation and an optional output bound, and calls `onSpawn` once it has started; `stderrDetail` keeps the last lines of a failed command's stderr, without stack frames.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Process groups          | `spawnGroup`, `terminateGroup`, `confirmGroupEnded`, `skipKillGrace`, `KILL_GRACE_MS`, `GROUP_POLL_MS`                                                                                                                                                                                                   | Runs a program as the leader of its own process group and ends the whole group, SIGTERM then SIGKILL, so nothing it started in the background outlives the call. Every wait is bounded. `serveOverStdio` calls `skipKillGrace` when it shuts down, so a group your `close` ends gets SIGKILL at once instead of after the grace; a server with a shutdown of its own calls it first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Setup and config        | `loadOnce`, `readJsonConfig`                                                                                                                                                                                                                                                                             | One load shared by every caller and tried again after a failure, for setup a server does after it starts serving; a JSON config file read through a zod schema, `null` when the file does not exist.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| SQLite                  | `migrateSqlite`, `assertMigrationsNumbered`, `assertSupportedSchema`, `rollBackOpenTransaction`                                                                                                                                                                                                          | Forward-only migrations of a `node:sqlite` database by its `PRAGMA user_version`, in one transaction, refusing a file that a newer build saved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Model call              | `runModelPrompt`, `isClaudeModel`, `CLAUDE_HOOKS_OFF_SETTINGS`, `CLAUDE_MEMORY_OFF_ENV`                                                                                                                                                                                                                  | One prompt answered by one model with no tools, on the user's own sign-in: `claude -p` for a Claude model, `opencode run` for a provider-prefixed one (`openai/...`), as an agent defined for that run alone (added to any `OPENCODE_CONFIG_CONTENT` the server was started with, which must be a JSON object), in a session the call names and deletes after a run that started. No SDK and no API key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Image and video reading | `readImage`, `readImageBytes`, `readImages`, `readVideo`, `readVideoBytes`, `visionModel`, `clientName`, `VISION_DEFAULTS_DESCRIPTION`, `VISION_VARIANT`, `DEFAULT_IMAGE_PROMPT`, `DEFAULT_VIDEO_PROMPT`, `IMAGE_MIME_TO_EXTENSION`, `MAX_VIDEO_DURATION_SECONDS`, `MAX_FRAMES`, `MAX_FRAMES_PER_SECOND` | A vision model describes an image or a video (frames sampled across it) at a path, a URL or in bytes you hold, so the agent gets the answer without the media in its context. Files go to a private temporary folder that is removed after the call; `readImageBytes` takes only the extensions in `IMAGE_MIME_TO_EXTENSION` (and `.jpeg`). A video is sampled at up to `MAX_FRAMES_PER_SECOND`, at most `MAX_FRAMES` frames. `visionModel` takes the model and effort a tool call names (an empty model is refused), or the default for the calling client (`claude-haiku-5-5` in Claude Code, `openai/gpt-6-astra` in OpenCode, at `medium`); other clients must name the model.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Media metadata          | `probeMedia`, `firstVideoStream`, `readImageMetadata`                                                                                                                                                                                                                                                    | A media file's streams and container through ffprobe; an image's size, format and animation from its header.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| JSON lines              | `parseJsonLines`, `parseJsonObject`                                                                                                                                                                                                                                                                      | The JSON objects in a CLI's line output, skipping any line that is not one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Temporary files         | `tempPath`, `hasContent`, `removeTempPath`                                                                                                                                                                                                                                                               | A fresh path in the system's temporary folder, and a cleanup that logs a failure instead of throwing it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Redaction               | `redactText`, `redactError`, `LineRedactor`, `SECRET_PATTERNS`                                                                                                                                                                                                                                           | Hides credentials of known shapes and private key blocks in tool output. It recognises only those shapes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Skills                  | `loadServedSkills`, `skillsDirectory`                                                                                                                                                                                                                                                                    | Loads the package's `skills/` folder strictly, for each connection's server to serve through the MCP skills extension and as `skill://` resources.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Output                  | `Logger`, `MarkdownBuilder`, `shownPath`, `formatBytes`, `fillTemplate`, `sleep`                                                                                                                                                                                                                         | A logger that writes to stderr only, since stdout carries MCP messages; a Markdown builder whose table cells cannot break the table; a path shown with `~` for the home folder; and small helpers for sizes, `{{placeholder}}` templates and waiting.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

### `@dumdummisha/mcp-kit/testing`

| Export                                                                                                                     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connectInMemory`                                                                                                          | Serves your real server factory with the real serving options over an in-memory pair and connects an SDK client.                                                                                                                                                                                                                                                                                                                                                                    |
| `startStdioServer`                                                                                                         | Runs a built bin as an executable (with arguments, if you pass them), with a private temporary `HOME`, in a process group of its own that ends when the bin exits or at the teardown, and connects an SDK client over its stdio. A stdout line that is not a protocol message fails the start, or later rejects `strayOutput`.                                                                                                                                                      |
| `stagePackage`                                                                                                             | Copies what a package ships alone into a temporary folder, to prove the build runs without sources: the entries of `files` in its `package.json`, each a plain path the package has (a glob or a missing path fails), or without `files` the parts of the layout it has (`dist/`, `skills/`, `hooks/`, `mcp.json`).                                                                                                                                                                 |
| `toolNameProblem`, `fullToolName`, `MAX_FULL_TOOL_NAME_LENGTH`                                                             | Checks a tool name against the naming rules the MCP clients impose.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `boundPort`, `listenSilently`                                                                                              | The port a server bound, and a listener that accepts connections and never answers.                                                                                                                                                                                                                                                                                                                                                                                                 |
| `admitExecutable`                                                                                                          | Runs a fake binary the test has just written once, so the slow first start of a new executable never counts against a timeout under test.                                                                                                                                                                                                                                                                                                                                           |
| `recordPidSource`, `recordedPid`, `killRecorded`, `isProcessRunning`, `writeDeafScript`, `writeUnspawnableProgram`         | A fixture process that records its pid once it is up, a wait for that pid that needs no timer, and the teardown that ends that one process; a script that ignores SIGTERM, and a program whose spawn fails.                                                                                                                                                                                                                                                                         |
| `createCliStubs`, `ECHO_CLAUDE`, `ECHO_OPENCODE`, `SHORT_VIDEO_FFPROBE`, `FRAME_FFMPEG`, `FAILING`, `HANGING`, `PNG_BYTES` | Fake `claude`, `opencode`, `ffmpeg` and `ffprobe` for testing the model call and the readers, in the test's own process: each runs a script you give it, records its arguments, and can be made missing; a program named by a path is matched by its file name. One of the four with no fake fails instead of running the real program, and one set is installed at a time, beside a fake browser if the test needs one. A server started as another process does not see them.     |
| `mockOpeningBrowser`, `mockGoogleBrowser`, `readSecretPage`, `submitSecretPage`                                            | Replace the browser command for a sign-in test, so no real browser opens; every other command runs as usual. One at a time: installing a second throws. They work beside `createCliStubs` in the same test. The opening one records each launch page path; the Google one follows the launch page to its loopback callback with a code, a denial or a foreign state. `submitSecretPage` seals a secret with the page's own script and posts it, as the human and the browser would. |

Each helper takes a cleanup registrar such as Vitest's `onTestFinished` and registers its teardown before it first waits.

### `@dumdummisha/mcp-kit/adf`

`markdownToAdf` and `adfToMarkdown` convert between Markdown and the Atlassian Document Format that Jira and Confluence store. `markdownToAdf` also repairs two shapes the parser emits and Jira rejects: inline code inside bold or italic, and table cells holding inline nodes directly. It is an entry point of its own, so only a server that imports it bundles the parser; [Install](#install) has the steps it needs.

### `@dumdummisha/mcp-kit/build` and `mcp-kit-build`

`buildPackage(root)` builds a package laid out like the template, `writeLaunchDescriptor(root)` writes its launch descriptor, and the `mcp-kit-build` bin runs both on the current folder. Every part of a package is optional except `package.json`:

| Part                            | What the build does with it                                                                                                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json`                  | Checks the name (the server name), an `engines.node` floor such as `">=24"`, and, for a package with a server, a `bin` mapping the name to `dist/cli.js`.                                               |
| `src/cli.ts`                    | With the `bin`, bundles it and every dependency not declared external into an executable `dist/cli.js`. A package with neither has no server and gets no bundle; one without the other fails the build. |
| `skills/`, `hooks/`, `mcp.json` | Validates each one that is present.                                                                                                                                                                     |

The build fails when a bundle would hold two copies of the SDK or zod, or both the ES module and CommonJS builds of the SDK.

Further entries, dependencies that cannot be bundled and the server's environment go under `mcpKit` in `package.json`:

```json
{
  "mcpKit": {
    "entries": { "src/run-host.ts": "dist/run-host.js", "src/hooks/stop-guard.ts": "hooks/stop-guard.js" },
    "external": ["playwright-core", { "name": "robot-ts", "dependencies": "none" }],
    "env": { "NOTES_REGION": "eu" },
    "hooks": {
      "claudeCode": [
        { "event": "Stop", "matcher": null, "file": "hooks/stop-guard.js", "args": [], "timeoutSeconds": 20 }
      ],
      "opencodePlugin": null
    }
  }
}
```

Each entry is bundled like `dist/cli.js`, into a self-contained `.js` file of its own under `dist/` or `hooks/`. Each folder that receives a bundle gets a `package.json` declaring ES modules, so the bundles load from a copy of the folders alone. In `hooks/` the build writes that file only when it is missing, keeps one of your own that declares `"type": "module"`, and fails on one that declares anything else. Bundles in `hooks/` are build output, so gitignore them.

`external` is for a dependency that cannot live in a bundle, such as one that reads files from its own install folder. The bundles under `dist/` keep importing it, and the build copies it, with the packages it needs at run time, into `dist/node_modules/`, so a copy of `dist/` still runs. Each name must be in `dependencies`. An entry `{ "name": "<package>", "dependencies": "none" }` ships that package alone, without visiting what it depends on, for one whose declared dependencies are not needed at run time, such as the build tools of a native addon. A bundle under `hooks/` still holds everything it runs, so a hook that would bundle a package listed in `external` fails the build.

For a package with a server, the build then writes `dist/launch.json`, from which other tools connect the server without reading its code:

```json
{
  "name": "misha-notes",
  "command": "node",
  "args": ["dist/cli.js"],
  "env": { "NOTES_REGION": "eu" },
  "tools": ["notes_get"]
}
```

`args` is relative to the package folder, so a tool that connects the server makes the path absolute. `env` holds the variables from `mcpKit.env`, and is empty when there are none. `tools` comes from starting the built server once over stdio, in a private `HOME`, with that environment; the build then closes its stdin, so its own shutdown runs. A server that has not listed its tools within the time clients give a server to connect fails the build, and so does one that writes anything to stdout that is not a protocol message, during its shutdown or without a final newline included.

`hooks` says which client event each hook file answers, so a tool that connects the package registers its hooks without reading its README. Each Claude Code hook runs `file` with node and `args` when `event` fires: `PreCompact`, `SessionStart` or `Stop`. `matcher` and `timeoutSeconds` are `null` for none. `opencodePlugin` is a folder holding an OpenCode plugin, or `null`. Every path is under `hooks/` and relative to the package folder, and the build fails unless each file and the plugin folder exist once the bundles are written. It then writes the declaration unchanged to `dist/hooks.json`, beside `dist/launch.json`, with or without a server. The kit registers nothing: that is the connecting tool's job.

### A server on the kit

A complete `src/cli.ts` for a server with one tool that calls an HTTP API with a key the human pastes into the page `notes_login` opens:

```ts
#!/usr/bin/env node
import {
  fetchWithDeadline,
  fitted,
  NO_TARGET,
  registerSignInTools,
  runCli,
  secretPage,
  serveOverStdio,
  statusErrorCode,
  storedSignIn,
  textResult,
  ToolError,
} from '@dumdummisha/mcp-kit'
import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

const SERVER_INFO = { name: 'misha-notes', version: '0.1.0' }
const KEY_PAGE = 'https://notes.example.com/settings/keys'
// Each request's deadline; no measurement stands behind it in this example.
const REQUEST_TIMEOUT_MS = 10_000

const notes = (key: string, path: string, signal: AbortSignal): Promise<unknown> =>
  fetchWithDeadline(
    `https://notes.example.com/v1${path}`,
    { headers: { authorization: `Bearer ${key}` } },
    { label: 'Notes API request', timeoutMs: REQUEST_TIMEOUT_MS, signal },
    async (response) => {
      if (!response.ok) {
        throw new ToolError(`The Notes API answered ${response.status}.`, statusErrorCode(response.status))
      }

      return response.json()
    }
  )

// The key lives in ~/.misha-notes/sign-in/; notes_login opens the page where the human pastes it.
const signIn = storedSignIn({
  serverInfo: SERVER_INFO,
  prefix: 'notes',
  slot: 'api-key',
  label: 'Notes API key',
  acquire: secretPage({ label: 'Notes API key', issuerPage: KEY_PAGE }),
  verify: async (key, signal) => ((await notes(key, '/me', signal)) as { email: string }).email,
  revoke: `Revoke the key at ${KEY_PAGE}.`,
})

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
        const key = await signIn.read(ctx.mcpReq.signal)

        return textResult(await notes(key, `/notes/${encodeURIComponent(id)}`, ctx.mcpReq.signal))
      }
    )
  )

  registerSignInTools(server, signIn, NO_TARGET)

  return server
}

await runCli({ serve: () => serveOverStdio(createServer, { close: signIn.close }) })
```

Before a key is stored, `notes_get` returns an `AUTH_MISSING` error that tells an interactive session to call `notes_login` and a worker to report BLOCKED.

## Assumptions and limits

- **One person per computer:** private files are refused when another account could read them, through the owner, the mode or an access control list. Any program running under your own account can still read them, and only the file and its folder are checked, not the folders above.
- **macOS and Linux:** the private-file checks need POSIX ownership and permissions and throw on Windows.
- **Node 24 or newer,** as `engines.node` in [`package.json`](package.json) and the template declare.
- **stdio only:** there is no HTTP transport.
- **Sign-in needs a desktop browser on the same machine** that runs the script of a page opened from a private file and lets it post to `127.0.0.1`, and a local filesystem for the sign-in state, whose locks SQLite takes.
- **The model call and the readers run programs from the PATH** the MCP client starts the server with: `claude` (Claude Code) or `opencode` (OpenCode), signed in, for the model, and `ffmpeg` and `ffprobe` for scaling images down and for video. A missing one fails the call with what to install.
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

`pnpm test:smoke` builds a fixture package (a server, an extra entry in `hooks/` declared as a hook, and its launch descriptor) and drives a staged copy of it over stdio.

`dist/` is committed so that any commit installs by git pin. After changing `src/`, run `pnpm build` and commit `dist/` with the change. The build empties `dist/` first, and CI (`.github/workflows/ci.yml`) rebuilds and fails when the result differs from what is committed, a leftover file included. CI also makes a package from the template with the kit pinned at the pushed commit, on the oldest Node the kit declares, and runs that package's own checks; and it runs the private-file tests on macOS, because the access control list check reads macOS `ls -le` output.

## Release

A release is a tag on a reviewed commit whose CI passed; a breaking change gets a new tag, and a pushed tag never moves.

1. Set `version` in `package.json` to the release's version, in a commit before the tag.
2. Tag that commit `v<version>` and push the tag.

The pushed tag runs the Release workflow (`.github/workflows/release.yml`), which checks and packs the tagged commit and publishes the package to npm with its provenance. npm trusts that workflow of this repository for the package (npm's trusted publishing), so the repository holds no npm token.

## License

MIT
