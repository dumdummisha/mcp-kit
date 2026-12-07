import { homedir } from 'node:os'
import { join } from 'node:path'

import { errorMessage, ToolError } from './errors.js'
import { shownPath } from './format.js'
import {
  type IRefusedObject,
  readPrivateFile,
  stateDirectory,
  UnsafePrivateFileError,
  writePrivateFile,
} from './private-files.js'

// Control characters a terminal in raw mode sends for Enter, Ctrl-D, Ctrl-C and Backspace.
const CARRIAGE_RETURN = '\r'
const LINE_FEED = '\n'
const END_OF_TRANSMISSION = '\u0004'
const END_OF_TEXT = '\u0003'
const DELETE = '\u007f'
const BACKSPACE = '\b'

// A shell word that needs no quoting.
const PLAIN_SHELL_WORD = /^[\w@%+=:,./-]+$/u

// The subcommand a key sign-in runs as unless the server names another.
const DEFAULT_LOGIN_COMMAND = 'login'

export interface IKeySignInOptions {
  // The server's name; the key lives in ~/.<serverName>/.
  serverName: string
  // What the key is, as the user knows it, for example "Fireflies API key".
  keyLabel: string
  // The file in the server's folder that holds the key, for example "api-key".
  fileName: string
  // Checks a pasted key before it is stored, for example with the cheapest API call it authorizes; throws to refuse it,
  // with a message saying why.
  verify?: (key: string) => Promise<void>
  // Where the user gets the key, a line login prints before its prompt, for example "Create a key at
  // https://example.com/settings/api."
  keySource?: string
  // The subcommand that runs this sign-in, as the server registers it with runCli (default "login"); every message of
  // the sign-in names it.
  command?: string
  // What to do about a refused key file or folder, in place of the default text, for example for a folder that holds
  // other credentials the default does not know of.
  recovery?: (refused: IRefusedObject) => string
}

export interface IKeyInput extends AsyncIterable<Buffer | string> {
  isTTY?: boolean
  isRaw?: boolean
  // A terminal without it cannot hide what is typed, so login refuses to prompt on it.
  setRawMode?: (mode: boolean) => unknown
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  on(event: 'end' | 'close', listener: () => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  off(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  off(event: 'end' | 'close', listener: () => void): unknown
  off(event: 'error', listener: (error: Error) => void): unknown
  resume(): unknown
  pause(): unknown
}

export interface IKeyOutput {
  write(text: string): unknown
}

export interface IKeySignIn {
  // Where the key is stored.
  readonly path: string
  // The stored key, read on every call so a new sign-in takes effect without a restart. Throws a ToolError naming the
  // login command when no key is stored, and one with the recovery when the file is unsafe.
  readKey: (signal: AbortSignal) => Promise<string>
  // The sign-in subcommand: reads the key without echo (or from a pipe), verifies it when the server can, and stores it
  // in the private folder, replacing an unsafe key file with a one-line warning to rotate the key.
  login: (input?: IKeyInput, output?: IKeyOutput) => Promise<void>
}

// The command that runs this very server's sign-in subcommand, as the process was started: the same Node binary and
// entry script, whether a client launched it with node, npx or an absolute path.
export const loginCommand = (command = DEFAULT_LOGIN_COMMAND): string =>
  `${shellWord(process.execPath)} ${shellWord(process.argv[1] ?? '')} ${shellWord(command)}`

// Sign-in for a server whose credential is a key the user pastes.
export const createKeySignIn = ({
  serverName,
  keyLabel,
  fileName,
  verify,
  keySource,
  command = DEFAULT_LOGIN_COMMAND,
  recovery: recoveryOption,
}: IKeySignInOptions): IKeySignIn => {
  const path = join(stateDirectory(serverName), fileName)
  const shown = shownPath(path, homedir())

  // What to remove names the refused object. A refused folder is moved aside whole, never deleted, so the other files
  // the server keeps there survive, and never reached through: when it is a link, a path inside it resolves to wherever
  // the link points.
  const defaultRecovery = ({ path: refused, kind }: IRefusedObject): string => {
    const removal =
      kind === 'file'
        ? `Delete the file ${shownPath(refused, homedir())}`
        : `Move the folder ${shownPath(refused, homedir())} aside, renaming it so the other files in it are kept (if ` +
          'it is a link, rename the link, not what it points to)'

    return (
      `If another account may have read the key, revoke it with its issuer. ${removal}, then sign in again by ` +
      `running this in a terminal: ${loginCommand(command)}`
    )
  }

  const recovery = recoveryOption ?? defaultRecovery

  const readKey = async (signal: AbortSignal): Promise<string> => {
    const stored = await readPrivateFile(path, { signal, recovery }).catch((error: unknown) => {
      if (error instanceof UnsafePrivateFileError) {
        throw new ToolError(error.message, 'AUTH_INVALID', { cause: error })
      }

      throw new ToolError(`Reading the ${keyLabel} failed: ${errorMessage(error)}`, 'INTERNAL_ERROR', { cause: error })
    })

    const key = stored?.trim() ?? ''

    if (key === '') {
      throw new ToolError(
        `No ${keyLabel} is stored. Sign in by running this in a terminal: ${loginCommand(command)}`,
        'AUTH_MISSING'
      )
    }

    return key
  }

  const login = async (input: IKeyInput = process.stdin, output: IKeyOutput = process.stderr): Promise<void> => {
    const setRawMode = input.setRawMode?.bind(input)
    const wasRaw = input.isRaw === true
    const isTerminal = input.isTTY === true

    // Raw mode goes on before the prompt, and a terminal that does not switch is refused like one that cannot.
    if (isTerminal) {
      setRawMode?.(true)
    }

    if (isTerminal && (setRawMode === undefined || input.isRaw !== true)) {
      throw new Error(
        `This terminal cannot hide what is typed, so the ${keyLabel} is not read from it. Pipe it in instead: ` +
          `<a command that prints the key> | ${loginCommand(command)}`
      )
    }

    if (keySource !== undefined) {
      output.write(`${keySource}\n`)
    }

    output.write(`Paste the ${keyLabel} and press Enter (it is not shown): `)

    const key = (
      isTerminal && setRawMode !== undefined ? await readHiddenLine(input, setRawMode, wasRaw) : await readAll(input)
    ).trim()

    output.write('\n')

    if (key === '') {
      throw new Error(`No ${keyLabel} was entered; nothing was stored.`)
    }

    await verify?.(key)

    const replaced = await writePrivateFile(path, `${key}\n`, { signal: new AbortController().signal, recovery })
    output.write(`Stored the ${keyLabel} in ${shown}. The server reads it on its next call; no restart is needed.\n`)

    if (replaced !== null) {
      output.write(
        `The file it replaced was unsafe: it ${replaced.problem}. If you pasted the same key, rotate it with its ` +
          `issuer and sign in with the new one.\n`
      )
    }
  }

  return { path, readKey, login }
}

// One line typed or pasted into a terminal already in raw mode, so nothing is echoed. Enter or Ctrl-D ends it, Backspace
// removes the last character, Ctrl-C cancels. A stream that ends, closes or fails first stores nothing. However it
// settles, the terminal goes back to the mode it had; a restore that fails settles it too, storing nothing.
const readHiddenLine = (input: IKeyInput, setRawMode: (mode: boolean) => unknown, wasRaw: boolean): Promise<string> =>
  new Promise((resolve, reject) => {
    let characters: string[] = []

    const finish = (error?: Error): void => {
      input.off('data', onData)
      input.off('end', onEnded)
      input.off('close', onEnded)
      input.off('error', onFailed)
      input.pause()

      try {
        setRawMode(wasRaw)
      } catch (restoreError) {
        const message = `Restoring the terminal failed: ${errorMessage(restoreError)}; nothing was stored.`
        reject(error ?? new Error(message, { cause: restoreError }))

        return
      }

      if (error === undefined) {
        resolve(characters.join(''))
      } else {
        reject(error)
      }
    }

    const onEnded = (): void => {
      finish(new Error('The input ended before Enter; nothing was stored.'))
    }

    const onFailed = (error: Error): void => {
      finish(new Error(`Reading the input failed: ${error.message}; nothing was stored.`, { cause: error }))
    }

    const onData = (chunk: Buffer | string): void => {
      for (const character of chunk.toString()) {
        if (character === CARRIAGE_RETURN || character === LINE_FEED || character === END_OF_TRANSMISSION) {
          finish()

          return
        }

        if (character === END_OF_TEXT) {
          finish(new Error('Sign-in cancelled; nothing was stored.'))

          return
        }

        characters =
          character === DELETE || character === BACKSPACE ? characters.slice(0, -1) : [...characters, character]
      }
    }

    input.on('data', onData)
    input.on('end', onEnded)
    input.on('close', onEnded)
    input.on('error', onFailed)
    input.resume()
  })

// A key piped in, for example `pbpaste | node dist/cli.js login`.
const readAll = async (input: IKeyInput): Promise<string> => {
  let text = ''

  for await (const chunk of input) {
    text += chunk.toString()
  }

  return text
}

const shellWord = (word: string): string => (PLAIN_SHELL_WORD.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)
