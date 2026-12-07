import { spawnSync } from 'node:child_process'

// Runs a fake binary a test has just written once to completion, as an installed binary has run before, so a product
// timeout the test cannot set never counts that first run: under load, the first run of a newly written executable
// was measured at 6 s and more (13 to 17 s while other new executables kept starting) on macOS, and a second run of
// the same file at under 100 ms. Why the first run waits is an inference, likely the endpoint-security check of a new
// file. The run has no deadline, args must ask the fake for a run without side effects, and any other exit status
// throws.
export const admitExecutable = (path: string, args: readonly string[], expectedStatus: number): void => {
  const { error, status, signal } = spawnSync(path, args, { stdio: 'ignore' })

  if (error !== undefined) {
    throw error
  }

  if (status !== expectedStatus) {
    throw new Error(
      `${path} ${args.join(' ')} exited with status ${String(status)} (signal ${String(signal)}), not ${String(expectedStatus)}`
    )
  }
}
