import { type McpServer } from '@modelcontextprotocol/server'
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio'

import { type ISyncContext, type ISyncResult, processSyncContext, syncClientFiles } from './client-files.js'
import { errorMessage } from './errors.js'
import { Logger } from './logger.js'
import { skipKillGrace } from './process-group.js'

const logger = new Logger('Cli')

// The subcommands every server gets: `serve` serves without linking the package's skills and commands, for an app that
// runs the server as its own child and must leave the clients' folders alone; `sync` links them once, as every start
// with no arguments does.
const SERVE_COMMAND = 'serve'
const SYNC_COMMAND = 'sync'
const KIT_COMMANDS = [SERVE_COMMAND, SYNC_COMMAND]

// Modern protocol only: a client that offers only the 2025 initialize handshake is refused.
export const SERVE_OPTIONS = { legacy: 'reject' } as const

export interface IServeOptions {
  // Releases what the server holds beyond its MCP connection (sockets, ports, child processes); runs once, at shutdown,
  // after skipKillGrace, so a process group it ends through spawnGroup or terminateGroup gets SIGKILL with no grace.
  close?: () => Promise<void>
}

// Serves over stdin and stdout, calling `createServer` once per client connection, and shuts the process down once on
// SIGINT, SIGTERM, SIGHUP, stdin's end or close, a stdout write error or a read buffer overflow: Claude Code and Codex
// signal without closing stdin, OpenCode and Antigravity close stdin first, and a terminal that goes away sends SIGHUP,
// whose default would end the process without releasing what it holds. Call it before any slow setup, so discovery never
// waits on it.
export const serveOverStdio = (createServer: () => McpServer, { close }: IServeOptions = {}): void => {
  const transport = new StdioServerTransport()
  const handle = serveStdio(createServer, { ...SERVE_OPTIONS, transport })
  let isShuttingDown = false

  const shutdown = (): void => {
    if (isShuttingDown) {
      return
    }

    isShuttingDown = true
    // The client kills the server within about 500 ms of asking it to stop, so the groups close releases get no grace.
    skipKillGrace()

    // Both closes settle before the exit, a synchronous throw included, and a failed one still ends the process: with
    // status 1 and one line on stderr.
    void Promise.allSettled([(async () => handle.close())(), (async () => close?.())()]).then((outcomes) => {
      const failures = outcomes.flatMap((outcome) =>
        outcome.status === 'rejected' ? [errorMessage(outcome.reason).replaceAll('\n', ' ')] : []
      )

      if (failures.length > 0) {
        process.stderr.write(`Shutdown failed: ${failures.join('; ')}\n`)
      }

      process.exit(failures.length > 0 ? 1 : 0)
    })
  }

  // The transport closes itself on stdin's end or close, a stdout write error and a read buffer overflow; serveStdio
  // sets onclose for its own teardown, so the process shutdown is chained after it.
  const closeConnection = transport.onclose

  transport.onclose = () => {
    closeConnection?.()
    shutdown()
  }

  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('SIGHUP', shutdown)
}

// A subcommand that takes arguments, such as `login <site>`: it gets every argument after its name and checks them
// itself. A subcommand given as a plain function takes none.
export interface ICliCommandWithArguments {
  // Its arguments as the usage line shows them, for example "<site>" or "[<site>]".
  usage: string
  run: (args: string[]) => Promise<void>
}

export interface ICliOptions {
  // Runs when the server is started with no arguments, as an MCP client the user connects starts it, or with `serve`.
  serve: () => void | Promise<void>
  // Subcommands a person runs in a terminal, such as `login`.
  commands?: Record<string, (() => Promise<void>) | ICliCommandWithArguments>
}

// The server's command line: no arguments serves MCP over stdio and then links the package's skills and commands into
// the clients' folders; a known subcommand runs and exits. `serve` and `sync` are always known: `serve` serves as no
// arguments does and links nothing, so a launch that names it never writes into the clients' folders or the kit's link
// record; `sync` links them once and exits 1 on a conflict or a failure, so an installer can run it before the first
// session. Anything else is refused with the usage on stderr and exit status 2, so a mistyped command never starts a
// server that waits on stdin. A refusal never repeats what was typed, since a person may have pasted a credential as an
// argument. `context` says where the links go and what they point at, the running server's package and HOME unless
// given.
export const runCli = async (
  { serve, commands: packageCommands = {} }: ICliOptions,
  args = process.argv.slice(2),
  context?: ISyncContext
): Promise<void> => {
  for (const kitCommand of KIT_COMMANDS) {
    if (Object.hasOwn(packageCommands, kitCommand)) {
      throw new Error(`${kitCommand} is the kit's own subcommand; give the package's command another name`)
    }
  }

  const sync = async (): Promise<ISyncResult> => syncClientFiles(context ?? (await processSyncContext()))

  const syncCommand = async (): Promise<void> => {
    const { conflicts } = await sync()

    if (conflicts.length > 0) {
      throw new Error("Some of the package's links were not made: each name that is taken is named above")
    }
  }

  const commands: NonNullable<ICliOptions['commands']> = { ...packageCommands, [SYNC_COMMAND]: syncCommand }
  const [name, ...rest] = args

  const refuse = (reason: string): void => {
    const usage = [
      '(no arguments) serve MCP over stdio and link the skills and commands into the clients',
      ...Object.entries(packageCommands).map(([known, entry]) =>
        typeof entry === 'function' ? known : `${known} ${entry.usage}`
      ),
      `${SERVE_COMMAND} (serve MCP over stdio, linking nothing)`,
      `${SYNC_COMMAND} (link the skills and commands once)`,
    ].join('; ')

    process.stderr.write(`${reason} Usage: ${usage}\n`)
    process.exitCode = 2
  }

  // `serve` starts the server exactly as no arguments does, outside the subcommands' error handling below, so a start
  // that fails ends the process the same way with or without the links.
  if (name === SERVE_COMMAND) {
    if (rest.length > 0) {
      refuse(`The ${SERVE_COMMAND} command takes no arguments.`)

      return
    }

    await serve()

    return
  }

  if (name === undefined) {
    await serve()

    // After serving starts, so discovery never waits on it. The tools do not depend on the links, so a failure is
    // logged and the server keeps serving, as it does on a conflict or a failure, which the sync logs.
    await sync().catch((error: unknown) => {
      logger.error(`Linking the package's skills and commands failed: ${errorMessage(error)}`)
    })

    return
  }

  // Only the caller's own entries are commands: an inherited name such as toString or __proto__ is unknown.
  const command = Object.hasOwn(commands, name) ? commands[name] : undefined

  if (command === undefined) {
    refuse('Unknown command.')

    return
  }

  if (typeof command === 'function' && rest.length > 0) {
    refuse(`The ${name} command takes no arguments.`)

    return
  }

  // A command a person runs reports its failure as one line, not a stack trace.
  try {
    await (typeof command === 'function' ? command() : command.run(rest))
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`)
    process.exitCode = 1
  }
}
