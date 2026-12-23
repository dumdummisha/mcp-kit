// A process that runs one kit operation of its own, for tests that need it run by another process than the test:
// test/gated-launch.test.ts bundles it with the kit's sources (Koffi kept external, as mcp-kit-build keeps it) and
// reads the one JSON line it writes on stdout.
//   gate <script> <marker>: launches the script gated (launchGated), never releases it, and writes its identity; then
//     stays until it is killed
import { launchGated } from '../../src/gated-launch.js'

const [mode = '', script = '', marker = ''] = process.argv.slice(2)
const say = (event: Record<string, unknown>): void => void process.stdout.write(`${JSON.stringify(event)}\n`)

if (mode === 'gate') {
  const gated = await launchGated(
    { program: process.execPath, args: [script, marker], cwd: process.cwd(), env: process.env },
    new AbortController().signal
  )

  say({ identity: gated.identity })
  setInterval(() => undefined, 1000)
}
