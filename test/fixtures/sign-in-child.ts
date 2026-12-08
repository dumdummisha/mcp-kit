// A process taking part in a sign-in, for test/sign-in-processes.test.ts, which bundles it with the kit's sources and
// runs it with a private HOME. It writes one JSON line per event on stdout and takes commands as lines on stdin.
//   hold <server>: holds the owner lock of the slot "test" the way a claimant does before it publishes, and nothing more
//   start <server>: starts a sign-in of the slot "test" whose acquire step waits for the commands
//     approve <value>: the candidate arrives; it is verified and committed
//     hang <value>: commits by hand and stops inside the transaction, as a process killed during a commit
import { watch } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'

import { z } from 'zod'

import { createSignIn, type NoTarget } from '../../src/sign-in.js'

const [mode = '', server = ''] = process.argv.slice(2)
const folder = join(homedir(), `.${server}`, 'sign-in')
const say = (event: Record<string, unknown>): void => void process.stdout.write(`${JSON.stringify(event)}\n`)
let approve = (_value: string): void => undefined

const signIn = createSignIn<NoTarget, string>({
  serverInfo: { name: server, version: '0.0.0' },
  prefix: 'test',
  label: 'test key',
  schema: z.string(),
  slot: () => 'test',
  acquire: (_target, ctx) =>
    new Promise((resolve, reject) => {
      approve = resolve

      // Once the attempt has ended, close() returns: its listener, files and owner lock are released by then.
      ctx.signal.addEventListener('abort', () => {
        say({ aborted: ctx.attemptId })
        reject(new Error('the attempt was cancelled'))
        void signIn.close().then(() => say({ released: true }))
      })

      ctx.pending('approve in the test')
    }),
  verify: (value) => Promise.resolve(`identity-${value}`),
  check: () => Promise.resolve(null),
})

const commands: Record<string, (value: string) => void> = {
  approve: (value) => approve(value),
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
  const lock = new DatabaseSync(join(folder, 'test.owner.lock'), { timeout: 0 })
  lock.exec('BEGIN IMMEDIATE')
  say({ held: true })
}

if (mode === 'start') {
  const started = await signIn.start({}, new AbortController().signal)
  say({ started })

  // Says when the attempt it owns has ended, from the state changes it sees.
  if (started.outcome === 'started') {
    const watcher = watch(join(folder, 'state.sqlite'), () => {
      void signIn
        .status({}, started.attempt?.attemptId, new AbortController().signal)
        .then(({ attempt }) => {
          if (attempt?.phase !== 'pending') {
            watcher.close()
            say({ ended: attempt?.phase })
          }
        })
        // After a cancel the sign-in is closed, and this check has nothing left to see.
        .catch(() => undefined)
    })
  }
}

// Kept alive until killed: the test owns this process's end.
setInterval(() => undefined, 2 ** 31 - 1)
