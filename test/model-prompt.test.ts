import { existsSync, watch } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import { CLAUDE_HOOKS_OFF_SETTINGS, isClaudeModel, runModelPrompt } from '../src/model-prompt.js'
import { createCliStubs, ECHO_OPENCODE, STUB_OPENCODE_SESSION } from '../src/testing/media-cli-stubs.js'

// Far longer than any stub takes, so only a case that waits on purpose meets it.
const STUB_TIMEOUT_MS = 30_000
const CLAUDE_MODEL = 'claude-haiku-5-5'
const OPENCODE_MODEL = 'openai/gpt-6-astra'
const SYSTEM_PROMPT = 'You summarise work sessions.'

// claude that replies with its arguments, the stdin it read and its two memory switches.
const ECHO_CLAUDE_CALL = `let input = ''
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  const memory = [process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY]
  const result = JSON.stringify({ args: process.argv.slice(2), input: JSON.parse(input), memory })
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result }) + '\\n')
})`

// claude whose request the API refused.
const REFUSED_CLAUDE = `process.stdin.resume()
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'Prompt is too long' }) + '\\n')
  process.exit(1)
})`

// opencode whose run replies with the inline configuration it was given.
const CONFIG_OPENCODE = `if (process.argv[2] === 'run') {
  const text = process.env.OPENCODE_CONFIG_CONTENT
  process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_config', part: { text } }) + '\\n')
}`

// opencode whose run fails after naming its session: a plugin start-up line and a diagnostic on stderr, an error
// event on stdout, as opencode 2.0.21 was measured to report an unavailable model.
const FAILING_OPENCODE = `if (process.argv[2] === 'run') {
  process.stdout.write(JSON.stringify({ type: 'step_start', sessionID: 'ses_failed' }) + '\\n')
  process.stdout.write('plain noise\\n')
  process.stdout.write(JSON.stringify({ type: 'error', error: { message: 'Model unavailable: ${OPENCODE_MODEL}' } }) + '\\n')
  process.stderr.write('Plugin initialized: example\\nwarning: slow start\\n')
  process.exitCode = 1
}`

// opencode whose run names its session, writes `marker` once that line is in the pipe, and hangs until it is killed.
const hangingOpencode = (marker: string): string => `const fs = require('node:fs')
if (process.argv[2] === 'run') {
  fs.writeSync(1, JSON.stringify({ type: 'step_start', sessionID: 'ses_hung' }) + '\\n')
  fs.writeFileSync(${JSON.stringify(marker)}, '')
  setTimeout(() => {}, 60_000)
}`

// Settles once `path` exists, waiting on its folder's change events; rejects when `running` settles first.
const untilFile = (path: string, running: Promise<unknown>): Promise<void> =>
  new Promise((resolve, reject) => {
    const watcher = watch(dirname(path))
    const check = (): void => {
      if (existsSync(path)) {
        watcher.close()
        resolve()
      }
    }

    watcher.on('change', check)
    running.then(
      () => reject(new Error(`settled before ${path} was written`)),
      (error: unknown) => reject(new Error(`failed before ${path} was written: ${String(error)}`))
    )
    check()
  })

// One turn of the event loop's poll and check phases, so a pipe read already reported is delivered.
const nextLoopTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

const fixtureRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-kit-model-prompt-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))

  return root
}

describe('[model-prompt] isClaudeModel', () => {
  it('should take claude- ids and the CLI aliases as Claude models and leave the rest to OpenCode', () => {
    // Act & Assert
    expect(['claude-haiku-5-5', 'haiku', 'opus'].map(isClaudeModel)).toStrictEqual([true, true, true])
    expect(['openai/gpt-6-astra', 'claude', 'claudette'].map(isClaudeModel)).toStrictEqual([false, false, false])
  })
})

describe('[model-prompt] runModelPrompt through claude', () => {
  it('should run a tool-less claude -p at the given effort and send each image before the prompt on stdin', async () => {
    // Arrange
    const root = await fixtureRoot()
    const frame = join(root, 'frame.jpg')
    await writeFile(frame, 'jpeg-bytes')
    const stubs = createCliStubs(onTestFinished)
    stubs.install('claude', ECHO_CLAUDE_CALL)

    // Act
    const reply = await runModelPrompt({
      purpose: 'Vision',
      prompt: 'Describe the frame.',
      systemPrompt: SYSTEM_PROMPT,
      model: CLAUDE_MODEL,
      variant: 'medium',
      files: [frame],
      timeoutMs: STUB_TIMEOUT_MS,
    })

    // Assert
    expect(JSON.parse(reply)).toStrictEqual({
      args: [
        '-p',
        '--model',
        CLAUDE_MODEL,
        '--effort',
        'medium',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--tools',
        '',
        '--strict-mcp-config',
        '--disable-slash-commands',
        '--no-session-persistence',
        '--settings',
        CLAUDE_HOOKS_OFF_SETTINGS,
        '--system-prompt',
        SYSTEM_PROMPT,
      ],
      input: {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/jpeg', data: Buffer.from('jpeg-bytes').toString('base64') },
            },
            { type: 'text', text: 'Describe the frame.' },
          ],
        },
      },
      memory: ['1', '1'],
    })
  })

  it('should refuse an image type the Messages API does not take before starting claude', async () => {
    // Arrange
    const root = await fixtureRoot()
    const svg = join(root, 'diagram.svg')
    await writeFile(svg, '<svg/>')
    const stubs = createCliStubs(onTestFinished)
    stubs.install('claude', ECHO_CLAUDE_CALL)

    // Act
    const attempt = runModelPrompt({
      purpose: 'Vision',
      prompt: 'Describe it.',
      systemPrompt: SYSTEM_PROMPT,
      model: CLAUDE_MODEL,
      files: [svg],
      timeoutMs: STUB_TIMEOUT_MS,
    })

    // Assert
    await expect(attempt).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('not ".svg"'),
    })
    expect(stubs.calls('claude')).toStrictEqual([])
  })

  it('should surface the result text of a request the API refused', async () => {
    // Arrange
    const stubs = createCliStubs(onTestFinished)
    stubs.install('claude', REFUSED_CLAUDE)

    // Act
    const attempt = runModelPrompt({
      purpose: 'Summary',
      prompt: 'Summarise.',
      systemPrompt: SYSTEM_PROMPT,
      model: CLAUDE_MODEL,
      timeoutMs: STUB_TIMEOUT_MS,
    })

    // Assert
    await expect(attempt).rejects.toMatchObject({
      code: 'EXTERNAL_API_ERROR',
      message: `Summary model "${CLAUDE_MODEL}" failed (exit code 1). Prompt is too long`,
    })
  })

  it('should say what to install when claude is missing', async () => {
    // Arrange
    const stubs = createCliStubs(onTestFinished)
    stubs.remove('claude')

    // Act
    const attempt = runModelPrompt({
      purpose: 'Summary',
      prompt: 'Summarise.',
      systemPrompt: SYSTEM_PROMPT,
      model: CLAUDE_MODEL,
      timeoutMs: STUB_TIMEOUT_MS,
    })

    // Assert
    await expect(attempt).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message:
        'claude is not installed or not on PATH. Install Claude Code (https://claude.com/claude-code) and put claude ' +
        'on the PATH, or name a provider/model id that OpenCode serves.',
    })
  })
})

describe('[model-prompt] runModelPrompt through opencode', () => {
  it('should run the model at the given effort with every file attached, then delete the session the run made', async () => {
    // Arrange
    const stubs = createCliStubs(onTestFinished)
    stubs.install('opencode', ECHO_OPENCODE)

    // Act
    const reply = await runModelPrompt({
      purpose: 'Vision',
      prompt: 'Describe the image.',
      systemPrompt: SYSTEM_PROMPT,
      model: OPENCODE_MODEL,
      variant: 'low',
      files: ['/tmp/a.png', '/tmp/b.png'],
      timeoutMs: STUB_TIMEOUT_MS,
    })

    // Assert
    const run = [
      'run',
      '--standalone',
      '--format',
      'json',
      'Describe the image.',
      '--model',
      `${OPENCODE_MODEL}#low`,
      '--agent',
      'mcp-kit-prompt',
      '--file',
      '/tmp/a.png',
      '--file',
      '/tmp/b.png',
    ]
    expect(JSON.parse(reply)).toStrictEqual(run)
    expect(stubs.calls('opencode')).toStrictEqual([run, ['--standalone', 'session', 'delete', STUB_OPENCODE_SESSION]])
  })

  it('should define the tool-free agent for the run alone, with the request system prompt', async () => {
    // Arrange
    const stubs = createCliStubs(onTestFinished)
    stubs.install('opencode', CONFIG_OPENCODE)

    // Act
    const reply = await runModelPrompt({
      purpose: 'Summary',
      prompt: 'Summarise.',
      systemPrompt: SYSTEM_PROMPT,
      model: OPENCODE_MODEL,
      timeoutMs: STUB_TIMEOUT_MS,
    })

    // Assert
    expect(JSON.parse(reply)).toStrictEqual({
      agents: {
        'mcp-kit-prompt': {
          description: 'Answers one prompt with no tools',
          mode: 'primary',
          system: SYSTEM_PROMPT,
          permissions: [{ action: '*', resource: '*', effect: 'deny' }],
        },
      },
    })
  })

  it('should report the stderr diagnostics and the error event of a failed run, and still delete its session', async () => {
    // Arrange
    const stubs = createCliStubs(onTestFinished)
    stubs.install('opencode', FAILING_OPENCODE)

    // Act
    const attempt = runModelPrompt({
      purpose: 'Plan',
      prompt: 'Plan it.',
      systemPrompt: SYSTEM_PROMPT,
      model: OPENCODE_MODEL,
      timeoutMs: STUB_TIMEOUT_MS,
    })

    // Assert
    await expect(attempt).rejects.toMatchObject({
      code: 'EXTERNAL_API_ERROR',
      message: `Plan subprocess exited with code 1. Details: warning: slow start | Model unavailable: ${OPENCODE_MODEL}`,
    })
    expect(stubs.calls('opencode').at(-1)).toStrictEqual(['--standalone', 'session', 'delete', 'ses_failed'])
  })

  it('should delete the session of a run that was cancelled after it named the session', async () => {
    // Arrange
    const marker = join(await fixtureRoot(), 'session-written')
    const stubs = createCliStubs(onTestFinished)
    stubs.install('opencode', hangingOpencode(marker))
    const controller = new AbortController()
    const running = runModelPrompt({
      purpose: 'Plan',
      prompt: 'Plan it.',
      systemPrompt: SYSTEM_PROMPT,
      model: OPENCODE_MODEL,
      timeoutMs: STUB_TIMEOUT_MS,
      signal: controller.signal,
    })
    onTestFinished(async () => {
      controller.abort()
      await running.catch(() => undefined)
    })
    // The session line is in the pipe before the marker exists; an abort destroys unread output, so the run's reader
    // gets one loop turn to take it in.
    await untilFile(marker, running)
    await nextLoopTurn()

    // Act
    controller.abort()

    // Assert
    await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
    expect(stubs.calls('opencode').at(-1)).toStrictEqual(['--standalone', 'session', 'delete', 'ses_hung'])
  })
})
