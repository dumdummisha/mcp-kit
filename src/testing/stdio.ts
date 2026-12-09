import { type ChildProcessByStdio, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Readable, type Writable } from 'node:stream'

import { Client } from '@modelcontextprotocol/client'
import { deserializeMessage } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'

import { STATE_FOLDER_VARIABLE, SYNC_VARIABLES } from '../client-files.js'
import { isPackagePath, statIfPresent } from '../fs.js'
import { KILL_GRACE_MS, terminateGroup } from '../process-group.js'
import { type CleanupRegistrar } from './in-memory.js'

// How much of a stray stdout line an error quotes: one 80-column terminal line, so the message stays readable.
const LINE_START_CHARS = 80

export interface IStdioServerOptions {
  // The built bin, run as an executable, as a client runs it: its shebang and mode are part of what is tested.
  executable: string
  // Arguments the executable gets, none by default; the build passes the entry when it runs the bin through node.
  args?: string[]
  // The child's working directory: the staged folder, so nothing it reads resolves from the source checkout.
  cwd: string
  // Added to the child's environment, which otherwise holds only HOME and PATH. HOME is the helper's own private
  // temporary folder, so it may not be set here. The variables that move the clients' folders (CLAUDE_CONFIG_DIR,
  // OPENCODE_CONFIG_DIR, XDG_CONFIG_HOME) are dropped and MCP_KIT_STATE_DIR is set inside that HOME, so the links a
  // server makes on start, and the kit's record of them, stay in it.
  env?: Record<string, string>
}

export interface IStdioServer {
  child: ChildProcessByStdio<Writable, Readable, null>
  client: Client
  // Settles with the exit code and signal once the child has exited.
  exited: Promise<[number | null, NodeJS.Signals | null]>
  // The child's HOME, so a test can arrange or inspect its ~/.<server name>/ folder.
  home: string
  // Rejects, quoting the line's start, at the first line the child writes to stdout that is not a JSON-RPC message,
  // bytes left without a newline when stdout ends included, and by the time stdout's end event has been emitted; never
  // resolves. The SDK client skips such a line, and a stricter client can refuse it.
  strayOutput: Promise<never>
}

// Starts a built server over real stdio and connects an SDK client with 'auto' negotiation, which catches a missing
// shebang or mode and startup errors; a line on stdout that is not a protocol message before the client connects
// rejects the start, and one after it rejects strayOutput. The child gets a private HOME, so it never reads or writes
// the user's own state. A child that cannot be started rejects at once. The child's process group is ended (SIGTERM,
// then SIGKILL after the kit's kill grace) when the child exits or at the teardown, whichever comes first; the
// teardown, registered before the folder exists, waits for that and for the exit, and then always removes HOME.
export const startStdioServer = async (
  { executable, args = [], cwd, env = {} }: IStdioServerOptions,
  onCleanup: CleanupRegistrar
): Promise<IStdioServer> => {
  if (Object.hasOwn(env, 'HOME')) {
    throw new Error("HOME is the helper's private folder; arrange files under the home it returns instead")
  }

  let home: string | undefined
  let child: ChildProcessByStdio<Writable, Readable, null> | undefined
  let exited: Promise<[number | null, NodeJS.Signals | null]> | undefined
  let groupEnded: Promise<void> | undefined

  // The child leads its own group, so what it started (a helper holding its stdout, a tunnel) ends with it. The group
  // is ended once, by whichever comes first, the leader's exit or the teardown; the other joins that cleanup, so no
  // signal goes to the group's id once it was seen gone and could name another group.
  const endGroup = (pid: number): Promise<void> => {
    groupEnded ??= terminateGroup(pid, KILL_GRACE_MS, () => undefined)

    return groupEnded
  }

  onCleanup(async () => {
    try {
      if (child?.pid !== undefined) {
        await endGroup(child.pid)
        await exited
      }
    } finally {
      if (home !== undefined) {
        await rm(home, { recursive: true, force: true })
      }
    }
  })

  home = await mkdtemp(join(tmpdir(), 'mcp-kit-home-'))

  child = spawn(executable, args, {
    cwd,
    env: {
      PATH: process.env.PATH ?? '',
      ...withoutSyncVariables(env),
      [STATE_FOLDER_VARIABLE]: join(home, '.mcp-kit'),
      HOME: home,
    },
    stdio: ['pipe', 'pipe', 'inherit'],
    detached: true,
  })

  const started = child

  exited = new Promise((resolve) => {
    started.once('exit', (code, signal) => {
      // The teardown awaits the same cleanup and reports its failure.
      if (started.pid !== undefined) {
        void endGroup(started.pid).catch(() => undefined)
      }

      resolve([code, signal])
    })
  })

  // A child that cannot be started (a missing executable or cwd, no execute permission) emits error instead of spawn.
  await once(child, 'spawn')

  // The SDK's stdio framing is the same in both directions, so its stdio transport over the child's pipes connects
  // the client while the test keeps the child process and its exit status.
  // Watched from the same tick the client starts reading, so both see every line.
  const strayOutput = watchProtocolOutput(child.stdout)
  // A test that never reads strayOutput leaves it unread; its rejection is still there for one that reads it.
  void strayOutput.catch(() => undefined)

  const client = new Client({ name: 'smoke', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } })
  await Promise.race([client.connect(new StdioServerTransport(child.stdout, child.stdin)), strayOutput])

  return { child, client, exited, home, strayOutput }
}

// The build lists a package's tools through this helper with the environment the package declares, which may name a
// real client or state folder; without these variables a server's sync can only reach the private HOME.
const withoutSyncVariables = (env: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !(SYNC_VARIABLES as readonly string[]).includes(name)))

// Splits stdout into lines as the SDK's stdio framing does (newline-delimited, a trailing carriage return dropped) and
// rejects at the first line that does not parse as a JSON-RPC message. Bytes left without a newline when stdout ends
// count as a last line: the SDK drops them, and they are output that is not a protocol message.
const watchProtocolOutput = (stdout: Readable): Promise<never> =>
  new Promise((_, reject) => {
    let pending = Buffer.alloc(0)

    const check = (line: string): void => {
      try {
        deserializeMessage(line)
      } catch {
        reject(
          new Error(
            `The server wrote a line to stdout that is not a JSON-RPC message, starting ` +
              `${JSON.stringify(line.slice(0, LINE_START_CHARS))}; stdout carries only MCP messages, so log to stderr`
          )
        )
      }
    }

    stdout.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])

      for (let end = pending.indexOf('\n'); end !== -1; end = pending.indexOf('\n')) {
        check(pending.toString('utf8', 0, end).replace(/\r$/u, ''))
        pending = pending.subarray(end + 1)
      }
    })

    stdout.once('end', () => {
      if (pending.length > 0) {
        check(pending.toString('utf8').replace(/\r$/u, ''))
      }
    })
  })

// The parts of the layout (C1) a package without package.json files ships, each optional: a package with no server and
// no bundle has no dist/.
const LAYOUT_PARTS = ['dist', 'skills', 'commands', 'hooks', 'mcp.json'] as const

// A files entry npm expands as a pattern (a glob, or a negation that starts with !), which a plain copy cannot follow.
const PATTERN_CHARACTERS = /[*?[\]{}!]/u

const PackageFilesSchema = z.object({ files: z.array(z.string()).optional() })

// What a package runs from: what it ships, copied without the sources or node_modules into a temporary folder that the
// teardown removes. A package ships its package.json, as npm always does, and the entries of its package.json files, so
// a run-time folder it adds there is staged too; without files, the parts of the layout it has. Returns the staged
// folder.
export const stagePackage = async (root: string, onCleanup: CleanupRegistrar): Promise<string> => {
  const parts = await shippedParts(root)
  const staged = await mkdtemp(join(tmpdir(), 'mcp-kit-staged-'))
  onCleanup(() => rm(staged, { recursive: true, force: true }))

  for (const part of ['package.json', ...parts]) {
    await cp(join(root, part), join(staged, part), { recursive: true })
  }

  return staged
}

// Each files entry is a plain path the package has: a pattern or a missing path would stage something other than what
// the package ships, so either fails before anything is copied.
const shippedParts = async (root: string): Promise<string[]> => {
  const { files } = PackageFilesSchema.parse(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')))

  if (files === undefined) {
    const present: string[] = []

    for (const part of LAYOUT_PARTS) {
      if ((await statIfPresent(join(root, part))) !== undefined) {
        present.push(part)
      }
    }

    return present
  }

  for (const entry of files) {
    if (!isPackagePath(entry) || PATTERN_CHARACTERS.test(entry)) {
      throw new Error(
        `package.json files lists ${entry}; stagePackage copies plain paths inside the package, so list each file or ` +
          'folder itself'
      )
    }

    if ((await statIfPresent(join(root, entry))) === undefined) {
      throw new Error(`package.json files lists ${entry}, which the package does not have; build it before staging`)
    }
  }

  return files
}
