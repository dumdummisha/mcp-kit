import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { promisify } from 'node:util'

import { answerCommandsByFakes } from '../subprocess.js'
import { type CleanupRegistrar } from './in-memory.js'

type ExecFile = typeof childProcess.execFile

// A fake for the commands it answers; `execFile` is the real one, for the processes the fake starts in their place.
export interface IExecFileFake {
  readonly answers: (command: unknown) => boolean
  // A call in the callback form, the one runSubprocess makes.
  readonly run: (call: unknown[], execFile: ExecFile) => childProcess.ChildProcess
  // A call through promisify(execFile), which resolves with { stdout, stderr } as the real one does.
  readonly runPromisified: (call: unknown[], execFile: ExecFile) => Promise<unknown>
}

// The fakes in place, and the execFile they replaced while any is.
const installed = new Set<IExecFileFake>()
let replaced: ExecFile | undefined

const answering = (command: unknown): IExecFileFake | undefined => [...installed].find((fake) => fake.answers(command))

// Puts one execFile in place of child_process.execFile while any fake is installed: syncBuiltinESMExports carries it to
// every `import { execFile }` binding, the kit's runSubprocess included, which then leaves a command a fake answers
// unresolved on Windows too. It hands each call to the fake that answers the command and every other call to the real
// execFile. The fake browsers and the media fakes install through it, so they
// work together in one test and their cleanups may run in any order: the real execFile comes back with the last one.
export const installExecFileFake = (onCleanup: CleanupRegistrar, fake: IExecFileFake): void => {
  if (replaced === undefined) {
    const execFile = childProcess.execFile
    const promisified = promisify(execFile)

    const dispatcher = (...call: unknown[]): childProcess.ChildProcess => {
      const owner = answering(call[0])

      return owner === undefined
        ? (Reflect.apply(execFile, childProcess, call) as childProcess.ChildProcess)
        : owner.run(call, execFile)
    }

    Object.defineProperty(dispatcher, promisify.custom, {
      value: (...call: unknown[]): Promise<unknown> => {
        const owner = answering(call[0])

        return owner === undefined
          ? (Reflect.apply(promisified, undefined, call) as Promise<unknown>)
          : owner.runPromisified(call, execFile)
      },
    })

    replaced = execFile
    Object.assign(childProcess, { execFile: dispatcher })
    syncBuiltinESMExports()
    answerCommandsByFakes((command) => answering(command) !== undefined)
  }

  installed.add(fake)

  onCleanup(async () => {
    if (!installed.delete(fake) || installed.size > 0 || replaced === undefined) {
      return
    }

    Object.assign(childProcess, { execFile: replaced })
    syncBuiltinESMExports()
    answerCommandsByFakes(() => false)
    replaced = undefined
  })
}
