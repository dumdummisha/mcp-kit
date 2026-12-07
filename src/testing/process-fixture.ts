import { existsSync, readFileSync, watch, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { hasErrorCode } from '../errors.js'

// A fixture process a test starts through the code under test, which records its pid in a file once it is up, and the
// test's handle on it: the pid once recorded, and the teardown that ends that one process however the case ended.

// The lines a fixture's Node script runs to record its pid in pidFile whole (written beside it, then renamed), so a
// reader never sees a partial file.
export const recordPidSource = (pidFile: string): string =>
  [
    "import { renameSync as renamePid, writeFileSync as writePid } from 'node:fs'",
    `writePid(${JSON.stringify(`${pidFile}.part`)}, String(process.pid))`,
    `renamePid(${JSON.stringify(`${pidFile}.part`)}, ${JSON.stringify(pidFile)})`,
  ].join('\n')

// The pid recorded in pidFile, once it is there; fails at once when running settles first. It waits on its folder's
// change events, never on a timer, so it also works while a case runs on a mocked clock.
export const recordedPid = (pidFile: string, running: Promise<unknown>): Promise<number> =>
  new Promise((resolve, reject) => {
    let isSettled = false
    const watcher = watch(dirname(pidFile))

    const finish = (settle: () => void): void => {
      if (isSettled) {
        return
      }

      isSettled = true
      watcher.close()
      settle()
    }

    const check = (): boolean => {
      if (!existsSync(pidFile)) {
        return false
      }

      finish(() => resolve(Number(readFileSync(pidFile, 'utf8'))))

      return true
    }

    const ended = (outcome: string): void => {
      if (!check()) {
        finish(() => reject(new Error(`The operation settled before its process recorded ${pidFile}: ${outcome}`)))
      }
    }

    watcher.on('change', check)
    watcher.on('error', (error) => finish(() => reject(error)))

    running.then(
      (value: unknown) => ended(String(JSON.stringify(value))),
      (error: unknown) => ended(String(error))
    )

    check()
  })

// A successful probe means present (a zombie can still be present). Only ESRCH proves absence; permission errors
// and invalid identities must fail a test rather than masquerade as completed cleanup.
export const isProcessRunning = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`PID must be a positive safe integer, got ${String(pid)}`)
  }

  try {
    process.kill(pid, 0)

    return true
  } catch (error) {
    if (hasErrorCode(error, 'ESRCH')) {
      return false
    }

    throw error
  }
}

// Ends the fixture process recorded in pidFile, that one process alone, when it was recorded and still runs: a
// case's teardown, whatever the case ended with.
export const killRecorded = (pidFile: string): void => {
  if (!existsSync(pidFile)) {
    return
  }

  const pid = Number(readFileSync(pidFile, 'utf8'))

  if (pid > 0 && isProcessRunning(pid)) {
    process.kill(pid, 'SIGKILL')
  }
}

// A Node script for a fixture process that ignores SIGTERM and never ends on its own. Its pid is its readiness: it is
// recorded only once the SIGTERM handler and the keep-alive are installed, so a test that signals it once the pid is
// there always meets the deaf process. (The script's import is hoisted; its statements run in the order written.)
export const writeDeafScript = (script: string, pidFile: string): void => {
  writeFileSync(
    script,
    `process.on('SIGTERM', () => undefined)\nsetInterval(() => undefined, 1000)\n${recordPidSource(pidFile)}\n`
  )
}

// A program a check before the spawn finds it can start (an executable file) whose spawn still gets no process: the
// interpreter its first line names does not exist, so exec fails with ENOENT, as for a program removed after the check.
export const writeUnspawnableProgram = (path: string): string => {
  writeFileSync(path, '#!/nonexistent/interpreter\n', { mode: 0o755 })

  return path
}
