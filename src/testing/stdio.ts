import { type ChildProcessByStdio, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Readable, type Writable } from 'node:stream'

import { Client } from '@modelcontextprotocol/client'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'

import { hasErrorCode } from '../errors.js'
import { type CleanupRegistrar } from './in-memory.js'

export interface IStdioServerOptions {
  // The built entry script, run with this process's Node binary.
  script: string
  cwd?: string
  // Added to the child's environment, which otherwise holds only HOME (a private temporary folder) and PATH.
  env?: Record<string, string>
}

export interface IStdioServer {
  child: ChildProcessByStdio<Writable, Readable, null>
  client: Client
  // Settles with the exit code and signal once the child has exited.
  exited: Promise<[number | null, NodeJS.Signals | null]>
  // The child's HOME, so a test can arrange or inspect its ~/.<server name>/ folder.
  home: string
}

// Starts a built server over real stdio and connects an SDK client with 'auto' negotiation, which catches stdout
// pollution, a missing shebang and startup errors. The child gets a private HOME, so it never reads or writes the
// user's own state. The teardown, registered before the first wait, kills a child still running and removes HOME
// after it has exited.
export const startStdioServer = async (
  { script, cwd, env = {} }: IStdioServerOptions,
  onCleanup: CleanupRegistrar
): Promise<IStdioServer> => {
  const home = await mkdtemp(join(tmpdir(), 'mcp-kit-home-'))

  const child = spawn(process.execPath, [script], {
    cwd,
    env: { HOME: home, PATH: process.env.PATH ?? '', ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  })

  const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>

  onCleanup(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await exited
    }

    await rm(home, { recursive: true, force: true })
  })

  // The SDK's stdio framing is the same in both directions, so its stdio transport over the child's pipes connects
  // the client while the test keeps the child process and its exit status.
  const client = new Client({ name: 'smoke', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } })
  await client.connect(new StdioServerTransport(child.stdout, child.stdin))

  return { child, client, exited, home }
}

// What a package runs from: its dist/ folder and, when it has one, its skills/ folder, copied without the sources or
// node_modules into a temporary folder that the teardown removes. Returns the staged folder.
export const stagePackage = async (root: string, onCleanup: CleanupRegistrar): Promise<string> => {
  const staged = await mkdtemp(join(tmpdir(), 'mcp-kit-staged-'))
  onCleanup(() => rm(staged, { recursive: true, force: true }))
  await cp(join(root, 'dist'), join(staged, 'dist'), { recursive: true })

  const hasSkills = await stat(join(root, 'skills')).then(
    () => true,
    (error: unknown) => {
      if (hasErrorCode(error, 'ENOENT')) {
        return false
      }

      throw error
    }
  )

  if (hasSkills) {
    await cp(join(root, 'skills'), join(staged, 'skills'), { recursive: true })
  }

  return staged
}
