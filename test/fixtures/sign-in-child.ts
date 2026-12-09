// A process taking part in a sign-in, for test/sign-in-processes.test.ts, which bundles it with the kit's sources and
// runs it with a private HOME. It writes one JSON line per event on stdout and takes commands as lines on stdin.
//   hold <server>: takes the state database's write lock and the owner lock of the slot "test", as a claimant does
//     inside the transaction that publishes its attempt, and stops there
//   start <server>: starts a sign-in of the slot "test" whose acquire step waits for the commands
//     approve <value>: the candidate arrives; it is verified and committed
//     hang <value>: writes a commit by hand and stops inside that transaction, as a process killed mid-commit leaves
//       the database (the production commit cannot be paused from outside)
//   port <server>: starts a sign-in whose acquire step holds the loopback port CHILD_PORT until the attempt ends
//   cli <server>: starts a sign-in whose acquire step runs the CLI CHILD_CLI through runSignInCli, with CHILD_PATH;
//     with CHILD_HOLD_STATE, it first holds the state database, so the CLI's group is never recorded
//   client <server>: starts a sign-in whose credential carries an owner's OAuth client from the scope
//     CHILD_CLIENT_SCOPE, opening its page through the fake browser (none stored yet)
//     holdclient: takes the write lock of the client scope's state database and keeps it, so a publication waits
//     submit <clientId>: sends that client (secret "secret-<clientId>") through the page
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'

import { z } from 'zod'

import { sleep } from '../../src/format.js'
import { IPV4_LOOPBACK, serveLoopback } from '../../src/loopback.js'
import { readFile } from 'node:fs/promises'

import { ownerClient } from '../../src/owner-client.js'
import { KILL_GRACE_MS } from '../../src/process-group.js'
import { createSignIn, type IAttemptContext, type ISignIn, NO_TARGET, type NoTarget } from '../../src/sign-in.js'
import { runSignInCli } from '../../src/sign-in-cli.js'
import { LOCK_RETRY_MS } from '../../src/sqlite-lock.js'
import { mockOpeningBrowser, submitSecretPage } from '../../src/testing/browsers.js'

const [mode = '', server = ''] = process.argv.slice(2)
const folder = join(homedir(), `.${server}`, 'sign-in')
const say = (event: Record<string, unknown>): void => void process.stdout.write(`${JSON.stringify(event)}\n`)
let approve = (_value: string): void => undefined

const waitForCommand = (ctx: IAttemptContext): Promise<string> =>
  new Promise((resolve, reject) => {
    approve = resolve

    ctx.signal.addEventListener('abort', () => {
      say({ aborted: ctx.attemptId })
      reject(new Error('the attempt was cancelled'))
    })

    void ctx.pending('approve in the test')
  })

const holdPort = async (ctx: IAttemptContext): Promise<string> => {
  const listener = await serveLoopback<string>({
    port: Number(process.env.CHILD_PORT),
    addresses: [IPV4_LOOPBACK],
    host: (port) => `${IPV4_LOOPBACK}:${port}`,
    maxBufferedBytes: 0,
    signal: ctx.signal,
    answer: () => ({ status: 404 }),
  })

  await ctx.pending('approve in the test')

  return listener.result
}

const runCli = async (ctx: IAttemptContext): Promise<string> => {
  // With CHILD_HOLD_STATE, this process holds the state database through a connection of its own, kept referenced
  // until the CLI's run ends, so the attempt's record of the CLI's group waits behind it and is never made.
  const holder =
    process.env.CHILD_HOLD_STATE === undefined ? null : new DatabaseSync(join(folder, 'state.sqlite'), { timeout: 0 })

  try {
    if (holder !== null) {
      holder.exec('BEGIN IMMEDIATE')
      say({ holding: true })
    }

    await runSignInCli(ctx, {
      command: process.env.CHILD_CLI ?? '',
      args: ['sso', 'login'],
      env: { PATH: process.env.CHILD_PATH ?? '', WORK: process.env.CHILD_WORK ?? '' },
      label: 'fake-cli login',
      approve: 'approve in the test',
      // The kit's own grace for the groups it ends; it also bounds the wait for the group to be gone after SIGKILL.
      killGraceMs: KILL_GRACE_MS,
    })
  } finally {
    holder?.close()
  }

  return 'approved'
}

const acquires: Record<string, (ctx: IAttemptContext) => Promise<string>> = {
  start: waitForCommand,
  port: holdPort,
  cli: runCli,
}

const signIn = createSignIn<NoTarget, string>({
  serverInfo: { name: server, version: '0.0.0' },
  prefix: 'test',
  label: 'test key',
  schema: z.string(),
  targetSchema: NO_TARGET,
  targetIdentity: () => '',
  slot: () => 'test',
  acquire: (_target, ctx) => (acquires[mode] ?? waitForCommand)(ctx),
  verify: (value) => Promise.resolve(`identity-${value}`),
  check: () => Promise.resolve(null),
})

const ClientSchema = z.object({ clientId: z.string(), clientSecret: z.string() })
const ClientGrantSchema = z.object({ client: ClientSchema, token: z.string() })
const browser = mode === 'client' ? mockOpeningBrowser(() => undefined) : null
const clientScope = process.env.CHILD_CLIENT_SCOPE ?? ''

const clientSignIn = (): ISignIn<NoTarget, z.infer<typeof ClientGrantSchema>> => {
  const client = ownerClient({
    scope: clientScope,
    label: 'test OAuth client',
    schema: ClientSchema,
    consolePage: 'https://console.example/clients',
    fields: [
      { name: 'clientId', label: 'Client ID', kind: 'line' },
      { name: 'clientSecret', label: 'Client secret', kind: 'secret' },
    ],
    read: ({ clientId, clientSecret }) => ({ clientId, clientSecret }),
  })

  return createSignIn<NoTarget, z.infer<typeof ClientGrantSchema>>({
    serverInfo: { name: server, version: '0.0.0' },
    prefix: 'test',
    label: 'test grant',
    schema: ClientGrantSchema,
    targetSchema: NO_TARGET,
    targetIdentity: () => '',
    slot: () => 'test',
    acquire: async (_target, ctx) => ({ client: await client.forAttempt(ctx), token: 'token-1' }),
    verify: (grant) => Promise.resolve(`identity-${grant.client.clientId}`),
    check: () => Promise.resolve(null),
    client,
  })
}

const active: Pick<ISignIn<NoTarget, unknown>, 'start' | 'status'> = mode === 'client' ? clientSignIn() : signIn
// Kept referenced, so collection never closes a held connection.
const holders: DatabaseSync[] = []

const commands: Record<string, (value: string) => void> = {
  approve: (value) => approve(value),
  holdclient: () => {
    const holder = new DatabaseSync(join(homedir(), `.${clientScope}`, 'sign-in', 'state.sqlite'), { timeout: 0 })
    holder.exec('BEGIN IMMEDIATE')
    holders.push(holder)
    say({ holdingClient: true })
  },
  submit: (clientId) =>
    void (async () => {
      const html = await readFile(browser?.opened.at(-1) ?? '', 'utf8')
      const { status } = await submitSecretPage(html, { clientId, clientSecret: `secret-${clientId}` })
      say({ submitted: status })
    })(),
  hang: (value) => {
    const db = new DatabaseSync(join(folder, 'state.sqlite'))
    db.exec('BEGIN IMMEDIATE')
    db.prepare("UPDATE attempts SET phase = 'signed_in' WHERE phase = 'pending'").run()
    db.prepare("UPDATE credentials SET value = ?, version = version + 1 WHERE slot = 'test'").run(JSON.stringify(value))
    say({ inCommit: true })
    // Blocks the whole process inside the open transaction until it is killed.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  },
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const [command = '', value = ''] = line.split(' ')
  commands[command]?.(value)
})

if (mode === 'hold') {
  const state = new DatabaseSync(join(folder, 'state.sqlite'), { timeout: 0 })
  state.exec('BEGIN IMMEDIATE')
  const lock = new DatabaseSync(join(folder, 'test.owner.lock'), { timeout: 0 })
  lock.exec('BEGIN IMMEDIATE')
  say({ held: true })
} else {
  const started = await active.start({}, new AbortController().signal)
  say({ started })

  // Says when the attempt it owns has ended, reading its state at the kit's own retry cadence.
  if (started.outcome === 'started') {
    void (async () => {
      for (;;) {
        const { attempt } = await active.status(
          {},
          { attemptId: started.attempt.attemptId },
          new AbortController().signal
        )

        if (attempt?.phase !== 'pending') {
          say({ ended: attempt?.phase })

          return
        }

        await sleep(LOCK_RETRY_MS)
      }
    })()
  }
}

// Kept alive until killed: the test owns this process's end.
setInterval(() => undefined, 2 ** 31 - 1)
