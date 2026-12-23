// A process that runs one kit operation of its own, for tests that need it run by another process than the test:
// test/detached.test.ts and test/gated-launch.test.ts bundle it with the kit's sources (Koffi kept external, as
// mcp-kit-build keeps it) and read the one JSON line it writes on stdout.
//   detached <host script>: waits for a line on stdin, starts the host script detached (startDetached) and writes its
//     identity, or the refusal; then stays until stdin ends
//   gate <script> <marker>: launches the script gated (launchGated), never releases it, and writes its identity; then
//     stays until it is killed
import { createInterface } from 'node:readline'

import { startDetached } from '../../src/detached.js'
import { launchGated } from '../../src/gated-launch.js'

const [mode = '', script = '', marker = ''] = process.argv.slice(2)
const say = (event: Record<string, unknown>): void => void process.stdout.write(`${JSON.stringify(event)}\n`)

if (mode === 'detached') {
  createInterface({ input: process.stdin }).once('line', () => {
    startDetached({
      program: process.execPath,
      args: [script],
      cwd: process.cwd(),
      env: process.env,
      stdio: ['ignore', 'ignore', 'ignore'],
    }).then(
      ({ identity }) => say({ identity }),
      (error: unknown) => say({ error: error instanceof Error ? error.message : String(error) })
    )
  })
}

if (mode === 'gate') {
  const gated = await launchGated(
    { program: process.execPath, args: [script, marker], cwd: process.cwd(), env: process.env },
    new AbortController().signal
  )

  say({ identity: gated.identity })
  setInterval(() => undefined, 1000)
}
