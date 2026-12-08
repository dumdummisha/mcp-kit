import { chmod, mkdtemp, readFile, rename, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'

import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { errorMessage, ToolError } from '../src/errors.js'
import { type IRefusedObject } from '../src/private-files.js'
import { createKeySignIn, type IKeyInput, type IKeySignInOptions, loginCommand } from '../src/key-sign-in.js'

// The module reads the home folder through node:os; this file's home is a private temporary folder, so no test touches
// the user's own state.
const { home } = vi.hoisted(() => ({ home: { path: '' } }))

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()

  return { ...os, homedir: () => home.path }
})

home.path = await mkdtemp(join(tmpdir(), 'mcp-kit-sign-in-'))

afterAll(() => rm(home.path, { recursive: true, force: true }))

const UNCANCELLED = new AbortController().signal

// Each test signs in to its own server name, so tests never share a key file.
let serverCount = 0

const signInFor = (
  verify?: (key: string) => Promise<void>,
  options: Pick<IKeySignInOptions, 'command' | 'recovery'> = {}
) => {
  serverCount += 1
  const serverName = `kit-test-${serverCount}`
  const signIn = createKeySignIn({ serverName, keyLabel: 'Example API key', fileName: 'api-key', verify, ...options })
  onTestFinished(() => rm(join(home.path, `.${serverName}`), { recursive: true, force: true }))

  return signIn
}

// A terminal: what the user types arrives as data, then the stream may end or fail; the test records each raw mode set.
// A failing switch into raw mode leaves the mode as it was, as Node's does when an error listener handles the failure;
// a failing restore throws, as Node's does with no listener.
const fakeTerminal = (
  typed: string,
  { then, isRaw = false, failing }: { then?: 'end' | 'error'; isRaw?: boolean; failing?: 'enter' | 'restore' } = {}
): { input: IKeyInput; rawModes: boolean[] } => {
  const stream = new PassThrough()
  const rawModes: boolean[] = []

  const input = Object.assign(stream, {
    isTTY: true,
    isRaw,
    setRawMode: (mode: boolean) => {
      rawModes.push(mode)

      if (failing === 'restore' && rawModes.length > 1) {
        throw new Error('EIO')
      }

      if (failing !== 'enter') {
        input.isRaw = mode
      }
    },
  }) as unknown as IKeyInput

  setImmediate(() => {
    stream.write(typed)

    if (then === 'end') {
      stream.end()
    }

    if (then === 'error') {
      stream.destroy(new Error('EIO'))
    }
  })

  return { input, rawModes }
}

const capture = () => {
  const written: string[] = []

  return { output: { write: (text: string) => written.push(text) }, written }
}

describe('[sign-in] Key sign-in', () => {
  it('should store a piped key 0600 in the server folder and read it back trimmed', async () => {
    // Arrange
    const signIn = signInFor()
    const { output, written } = capture()

    // Act
    await signIn.login(Readable.from(['  key-123\n']) as unknown as IKeyInput, output)
    const key = await signIn.readKey(UNCANCELLED)

    // Assert
    expect(key).toBe('key-123')
    expect(signIn.path).toMatch(new RegExp(`^${home.path}/\\.kit-test-\\d+/api-key$`, 'u'))
    expect((await stat(signIn.path)).mode & 0o777).toBe(0o600)
    expect(written.join('')).toMatch(/Stored the Example API key in ~\/\.kit-test-\d+\/api-key\./u)
  })

  it('should print where to get the key on its own line before the prompt', async () => {
    // Arrange
    serverCount += 1
    const serverName = `kit-test-${serverCount}`
    onTestFinished(() => rm(join(home.path, `.${serverName}`), { recursive: true, force: true }))

    const signIn = createKeySignIn({
      serverName,
      keyLabel: 'Example API key',
      fileName: 'api-key',
      keySource: 'Create a key at https://example.com/settings/api.',
    })

    const { output, written } = capture()

    // Act
    await signIn.login(Readable.from(['key-123\n']) as unknown as IKeyInput, output)

    // Assert
    expect(written.slice(0, 2)).toStrictEqual([
      'Create a key at https://example.com/settings/api.\n',
      'Paste the Example API key and press Enter (it is not shown): ',
    ])
  })

  it.for<[string, number, boolean]>([
    ['an unsafe key file, warning to rotate the key', 0o644, true],
    ['a private key file without a warning', 0o600, false],
  ])('should replace %s', async ([, mode, isWarned]) => {
    // Arrange
    const signIn = signInFor()
    await signIn.login(Readable.from(['old-key\n']) as unknown as IKeyInput, capture().output)
    await chmod(signIn.path, mode)
    const { output, written } = capture()

    // Act
    await signIn.login(Readable.from(['old-key\n']) as unknown as IKeyInput, output)

    // Assert
    const warning =
      'The file it replaced was unsafe: it is readable by other accounts, so what it holds may be exposed. If you ' +
      'pasted the same key, rotate it with its issuer and sign in with the new one.\n'

    expect(written.includes(warning)).toBe(isWarned)
    expect(await signIn.readKey(UNCANCELLED)).toBe('old-key')
  })

  it('should read a typed key in raw mode without echoing it, applying backspace', async () => {
    // Arrange
    const signIn = signInFor()
    const { input, rawModes } = fakeTerminal('secrex\u007ft\r')
    const { output, written } = capture()

    // Act
    await signIn.login(input, output)

    // Assert
    expect(await readFile(signIn.path, 'utf8')).toBe('secret\n')
    expect(rawModes).toStrictEqual([true, false])
    expect(written.join('')).not.toContain('secre')
  })

  it('should store nothing when the user cancels with Ctrl-C', async () => {
    const signIn = signInFor()
    const { input, rawModes } = fakeTerminal('secr\u0003')

    await expect(signIn.login(input, capture().output)).rejects.toThrow('Sign-in cancelled; nothing was stored.')
    expect(rawModes).toStrictEqual([true, false])
    await expect(stat(signIn.path)).rejects.toThrow('ENOENT')
  })

  it('should put a terminal that was already in raw mode back in raw mode', async () => {
    const signIn = signInFor()
    const { input, rawModes } = fakeTerminal('secret\r', { isRaw: true })

    await signIn.login(input, capture().output)

    expect(rawModes).toStrictEqual([true, true])
  })

  it.for<[string, 'end' | 'error', string]>([
    ['ends', 'end', 'The input ended before Enter; nothing was stored.'],
    ['fails', 'error', 'Reading the input failed: EIO; nothing was stored.'],
  ])('should store nothing and restore the terminal when its stream %s before Enter', async ([, then, message]) => {
    const signIn = signInFor()
    const { input, rawModes } = fakeTerminal('secr', { then })

    await expect(signIn.login(input, capture().output)).rejects.toThrow(message)
    expect(rawModes).toStrictEqual([true, false])
    await expect(stat(signIn.path)).rejects.toThrow('ENOENT')
  })

  it('should refuse, without prompting, a terminal that does not switch to raw mode, as one that cannot', async () => {
    const signIn = signInFor()
    const { input } = fakeTerminal('secret\r', { failing: 'enter' })
    const { output, written } = capture()

    await expect(signIn.login(input, output)).rejects.toThrow('This terminal cannot hide what is typed')
    expect(written).toStrictEqual([])
    await expect(stat(signIn.path)).rejects.toThrow('ENOENT')
  })

  it('should settle the login, storing nothing, when restoring the terminal fails', async () => {
    const signIn = signInFor()
    const { input } = fakeTerminal('secret\r', { failing: 'restore' })

    await expect(signIn.login(input, capture().output)).rejects.toThrow(
      'Restoring the terminal failed: EIO; nothing was stored.'
    )

    await expect(stat(signIn.path)).rejects.toThrow('ENOENT')
  })

  it('should refuse to prompt on a terminal that cannot hide what is typed, naming the piped form', async () => {
    // Arrange - a TTY with no raw mode
    const signIn = signInFor()
    const stream = new PassThrough()
    const input = Object.assign(stream, { isTTY: true }) as unknown as IKeyInput
    setImmediate(() => stream.end('secret\n'))
    const { output, written } = capture()

    // Act
    const login = signIn.login(input, output)

    // Assert
    await expect(login).rejects.toThrow(`Pipe it in instead: <a command that prints the key> | ${loginCommand()}`)
    expect(written).toStrictEqual([])
    await expect(stat(signIn.path)).rejects.toThrow('ENOENT')
  })

  it.for<[string, string, ((key: string) => Promise<void>) | undefined, string]>([
    ['an empty key', '  \n', undefined, 'No Example API key was entered; nothing was stored.'],
    [
      'a key the issuer refuses',
      'bad\n',
      () => Promise.reject(new Error('The key was refused.')),
      'The key was refused.',
    ],
  ])('should store nothing for %s', async ([, typed, verify, message]) => {
    const signIn = signInFor(verify)

    await expect(signIn.login(Readable.from([typed]) as unknown as IKeyInput, capture().output)).rejects.toThrow(
      message
    )

    await expect(stat(signIn.path)).rejects.toThrow('ENOENT')
  })

  it('should pass the key to verify before storing it', async () => {
    const verify = vi.fn(() => Promise.resolve())
    const signIn = signInFor(verify)

    await signIn.login(Readable.from(['key-456\n']) as unknown as IKeyInput, capture().output)

    expect(verify).toHaveBeenCalledWith('key-456')
  })

  it('should name the login command in a tool error when no key is stored', async () => {
    const signIn = signInFor()

    const reading = signIn.readKey(UNCANCELLED)

    await expect(reading).rejects.toThrow(ToolError)

    await expect(reading).rejects.toMatchObject({
      code: 'AUTH_MISSING',
      message: `No Example API key is stored. Sign in by running this in a terminal: ${loginCommand()}`,
    })
  })

  it('should refuse a key file other accounts can read with the recovery and the login command', async () => {
    // Arrange
    const signIn = signInFor()
    await signIn.login(Readable.from(['key\n']) as unknown as IKeyInput, capture().output)
    await chmod(signIn.path, 0o644)

    // Act
    const reading = signIn.readKey(UNCANCELLED)

    // Assert
    await expect(reading).rejects.toMatchObject({
      code: 'AUTH_INVALID',
      message: expect.stringMatching(
        /is readable by other accounts.*revoke it with its issuer\. Delete the file ~\/\.kit-test-\d+\/api-key, /u
      ),
    })

    await expect(reading).rejects.toThrow(loginCommand())
  })

  it.for<[string, (folder: string) => Promise<unknown>, string]>([
    ['other accounts can enter', (folder) => chmod(folder, 0o755), 'is readable by other accounts'],
    [
      'is a link to another folder',
      async (folder) => {
        const target = await mkdtemp(join(tmpdir(), 'mcp-kit-sign-in-target-'))
        onTestFinished(() => rm(target, { recursive: true, force: true }))
        await rename(folder, join(target, 'state'))
        await symlink(join(target, 'state'), folder)
      },
      'is not a regular directory',
    ],
  ])(
    'should tell the user to move aside a refused folder that %s whole, never a file through it',
    async ([, makeUnsafe, problem]) => {
      // Arrange
      const signIn = signInFor()
      await signIn.login(Readable.from(['key\n']) as unknown as IKeyInput, capture().output)
      const folder = dirname(signIn.path)
      await makeUnsafe(folder)

      // Act
      const reading = signIn.readKey(UNCANCELLED)

      // Assert
      await expect(reading).rejects.toMatchObject({
        code: 'AUTH_INVALID',
        message: expect.stringMatching(
          new RegExp(
            `^${folder} ${problem}.*Move the folder ~/\\.kit-test-\\d+ aside, renaming it so the other files in it are kept \\(if it is a link, rename the link, not what it points to\\), then sign in again`,
            'u'
          )
        ),
      })

      await expect(reading).rejects.not.toThrow('Delete')
    }
  )

  it('should name the subcommand the server gave it in every message of the sign-in', async () => {
    // Arrange - one sign-in with no key stored, one with an unsafe key file, and a terminal that cannot hide input
    const command = 'login-nirvana'
    // The default command ends in "login", so this is the expected command without asking loginCommand for it.
    const expected = `${loginCommand()}-nirvana`
    const missing = signInFor(undefined, { command })
    const unsafe = signInFor(undefined, { command })

    await unsafe.login(Readable.from(['key\n']) as unknown as IKeyInput, capture().output)
    await chmod(unsafe.path, 0o644)

    const stream = new PassThrough()
    setImmediate(() => stream.end('secret\n'))
    const terminal = Object.assign(stream, { isTTY: true }) as unknown as IKeyInput

    // Act
    const results = await Promise.allSettled([
      missing.readKey(UNCANCELLED),
      unsafe.readKey(UNCANCELLED),
      missing.login(terminal, capture().output),
    ])

    // Assert
    const messages = results.map((result) => (result.status === 'rejected' ? errorMessage(result.reason) : ''))

    expect(messages).toStrictEqual([
      `No Example API key is stored. Sign in by running this in a terminal: ${expected}`,
      expect.stringContaining(`then sign in again by running this in a terminal: ${expected}`),
      expect.stringContaining(`Pipe it in instead: <a command that prints the key> | ${expected}`),
    ])
  })

  it.for<[string, (folder: string, path: string) => Promise<unknown>, 'readKey' | 'login']>([
    ['reading a key file other accounts can read', (_folder, path) => chmod(path, 0o644), 'readKey'],
    ['storing a key in a folder other accounts can enter', (folder) => chmod(folder, 0o755), 'login'],
  ])('should give the recovery the server passed when %s', async ([, makeUnsafe, step]) => {
    // Arrange
    const recovery = vi.fn(({ path, kind }: IRefusedObject) => `Server recovery for the ${kind} ${path}.`)
    const signIn = signInFor(undefined, { recovery })
    await signIn.login(Readable.from(['key\n']) as unknown as IKeyInput, capture().output)
    await makeUnsafe(dirname(signIn.path), signIn.path)

    // Act
    const attempt =
      step === 'readKey'
        ? signIn.readKey(UNCANCELLED)
        : signIn.login(Readable.from(['new-key\n']) as unknown as IKeyInput, capture().output)

    // Assert
    const refused =
      step === 'readKey' ? { path: signIn.path, kind: 'file' } : { path: dirname(signIn.path), kind: 'directory' }

    await expect(attempt).rejects.toThrow(`Server recovery for the ${refused.kind} ${refused.path}.`)
    await expect(attempt).rejects.not.toThrow('revoke it with its issuer')
    expect(recovery).toHaveBeenCalledWith(refused)
  })

  it('should build the login command from the running Node binary and entry script, quoting what the shell would split', () => {
    const argv = process.argv
    process.argv = [argv[0] ?? '', '/opt/my servers/cli.js']

    onTestFinished(() => {
      process.argv = argv
    })

    expect(loginCommand()).toBe(`${process.execPath} '/opt/my servers/cli.js' login`)
    expect(loginCommand('login-nirvana')).toBe(`${process.execPath} '/opt/my servers/cli.js' login-nirvana`)
  })
})
