import { type ExecFileException, type ExecFileOptionsWithStringEncoding } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

import { installExecFileFake } from './exec-file-fakes.js'
import { type CleanupRegistrar } from './in-memory.js'

// The programs the model call and the media readers start.
const STUBBED_PROGRAMS = ['claude', 'opencode', 'ffmpeg', 'ffprobe'] as const

export type StubbedProgram = (typeof STUBBED_PROGRAMS)[number]

type ExecFileCallback = (error: ExecFileException | null, stdout: string, stderr: string) => void

export interface ICliStubs {
  // Runs `behaviour`, CommonJS source, as the program from now on: it gets the arguments, the environment and the
  // input the code under test gave the program, and records its arguments first.
  readonly install: (program: StubbedProgram, behaviour: string) => void
  // Makes the program missing, as when it is not installed: starting it fails with ENOENT.
  readonly remove: (program: StubbedProgram) => void
  // The argument vector of each start of the program, in start order.
  readonly calls: (program: StubbedProgram) => string[][]
  // Settles once the program has started and recorded its arguments; rejects when `running` settles first.
  readonly whenCalled: (program: StubbedProgram, running: Promise<unknown>) => Promise<void>
}

// A 1x1 PNG: small enough that a vision call sends it as it is.
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

export const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64')

// claude: replies with the stdin user message it read, whose image blocks carry the media type the call declared.
export const ECHO_CLAUDE = `let input = ''
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: input.trim() }) + '\\n')
})`

// opencode: a run replies with the arguments it was started with, the --file paths among them, in the session its
// --session names; a session delete exits 0.
export const ECHO_OPENCODE = `const args = process.argv.slice(2)
if (args[0] === 'run') {
  const event = { type: 'text', sessionID: args[args.indexOf('--session') + 1], part: { text: JSON.stringify(args) } }
  process.stdout.write(JSON.stringify(event) + '\\n')
}`

// ffprobe of a 0.1 s video, which is sampled as one frame.
export const SHORT_VIDEO_FFPROBE = `process.stdout.write(JSON.stringify({ streams: [], format: { duration: '0.1' } }))`

// ffmpeg that writes a 1x1 PNG to the output its last argument names.
export const FRAME_FFMPEG = `require('node:fs').writeFileSync(process.argv.at(-1), Buffer.from('${PNG_BASE64}', 'base64'))`

export const FAILING = `process.stderr.write('stub failure')
process.exit(1)`

// Runs until the caller's abort kills it.
export const HANGING = `setTimeout(() => {}, 60_000)`

// Whether a set of fakes is installed now: one set at a time, since two would both answer the four programs and only
// the first would ever be asked.
let areInstalled = false

// Answers the four programs until the cleanup, through the one execFile replacement the fake browsers share. A stubbed
// program runs as `node <script>` with the options it was given, so no new executable is written and its first start
// is not slowed by the system's check of a new file. A stubbed program with no fake fails rather than start the real
// one (a model call on the user's account, or ffmpeg); every other command runs as it would.
export const createCliStubs = (onCleanup: CleanupRegistrar): ICliStubs => {
  if (areInstalled) {
    throw new Error(
      'The media fakes are already installed in this process; use the ICliStubs that createCliStubs returned, since a ' +
        'second set would never be asked while the first is in place.'
    )
  }

  const dir = mkdtempSync(join(tmpdir(), 'mcp-kit-cli-stubs-'))
  const scripts = new Map<StubbedProgram, string | null>()
  const callsPath = (program: StubbedProgram): string => join(dir, `${program}.calls`)

  // What starts in place of a stubbed program: its script under node, or a path that does not exist.
  const replacement = (command: unknown, args: unknown): [string, string[]] => {
    // A path to one of the programs is the program too, so `/usr/local/bin/opencode` does not reach the real one.
    const program = basename(String(command)) as StubbedProgram
    const script = scripts.get(program)
    const programArgs = Array.isArray(args) ? args.map(String) : []

    if (script === undefined) {
      throw new Error(
        `${program} has no fake in this test: install one or remove it through createCliStubs; the real ${program} ` +
          'does not run under the fakes.'
      )
    }

    return script === null
      ? [join(dir, `missing-${program}`), programArgs]
      : [process.execPath, [script, ...programArgs]]
  }

  areInstalled = true

  onCleanup(async () => {
    areInstalled = false
    rmSync(dir, { recursive: true, force: true })
  })

  installExecFileFake(onCleanup, {
    answers: (command) => typeof command === 'string' && isStubbedProgram(basename(command)),
    run: ([command, args, options, callback], execFile) =>
      execFile(
        ...replacement(command, args),
        options as ExecFileOptionsWithStringEncoding,
        callback as ExecFileCallback
      ),
    runPromisified: ([command, args, options], execFile) =>
      promisify(execFile)(...replacement(command, args), options as ExecFileOptionsWithStringEncoding),
  })

  return {
    install: (program, behaviour) => {
      const script = join(dir, `${program}.cjs`)
      const record = `require('node:fs').appendFileSync(${JSON.stringify(callsPath(program))}, JSON.stringify(process.argv.slice(2)) + '\\n')`
      writeFileSync(script, `${record}\n${behaviour}\n`)
      scripts.set(program, script)
    },
    remove: (program) => {
      scripts.set(program, null)
    },
    calls: (program) =>
      existsSync(callsPath(program))
        ? readFileSync(callsPath(program), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as string[])
        : [],
    whenCalled: (program, running) => untilRecorded(dir, callsPath(program), running),
  }
}

const isStubbedProgram = (command: string): command is StubbedProgram =>
  (STUBBED_PROGRAMS as readonly string[]).includes(command)

// Waits on the folder's change events, never on a timer, so it also works on a mocked clock. It waits for the record's
// bytes, not for the file: a program killed between creating the file and writing its line leaves it empty. A folder
// watch can start reporting after it is made and miss a write meanwhile (macOS's FSEvents, measured under load), so
// until its first event a probe file is made and removed, and that event checks the record too.
const untilRecorded = (dir: string, path: string, running: Promise<unknown>): Promise<void> =>
  new Promise((resolve, reject) => {
    let isSettled = false
    let isReporting = false
    const watcher = watch(dir)

    const finish = (settle: () => void): void => {
      if (isSettled) {
        return
      }

      isSettled = true
      watcher.close()
      settle()
    }

    const check = (): boolean => {
      if (!existsSync(path) || readFileSync(path).length === 0) {
        return false
      }

      finish(resolve)

      return true
    }

    watcher.on('change', () => {
      isReporting = true
      check()
    })

    watcher.on('error', (error) => finish(() => reject(error)))

    void (async () => {
      const probe = join(dir, '.watch-probe')

      while (!isReporting && !isSettled) {
        await writeFile(probe, '')
        await rm(probe, { force: true })
      }
    })().catch((error: unknown) => finish(() => reject(error)))

    running.then(
      () => check() || finish(() => reject(new Error(`The operation settled before ${path} was written`))),
      (error: unknown) =>
        check() || finish(() => reject(new Error(`The operation failed before ${path}: ${String(error)}`)))
    )

    check()
  })
