import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { CLAUDE_HOOKS_OFF_SETTINGS, isClaudeModel, runModelPrompt } from '../src/model-prompt.js'
import { createCliStubs, ECHO_OPENCODE } from '../src/testing/media-cli-stubs.js'

// Far longer than any stub takes, so only a case that waits on purpose meets it.
const STUB_TIMEOUT_MS = 30_000
const CLAUDE_MODEL = 'claude-haiku-5-5'
const OPENCODE_MODEL = 'openai/gpt-6-astra'
const SYSTEM_PROMPT = 'You summarise work sessions.'
// The form of the session id the call names its run with.
const CHOSEN_SESSION = /^ses_mcpkit[0-9a-f]{20}$/u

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

// opencode whose run fails: a plugin start-up line and a diagnostic on stderr, an error event on stdout, as opencode
// 2.0.21 was measured to report an unavailable model.
const FAILING_OPENCODE = `if (process.argv[2] === 'run') {
  process.stdout.write(JSON.stringify({ type: 'step_start' }) + '\\n')
  process.stdout.write('plain noise\\n')
  process.stdout.write(JSON.stringify({ type: 'error', error: { message: 'Model unavailable: ${OPENCODE_MODEL}' } }) + '\\n')
  process.stderr.write('Plugin initialized: example\\nwarning: slow start\\n')
  process.exitCode = 1
}`

// opencode whose run names a session other than the one it was given.
const OTHER_SESSION_OPENCODE = `if (process.argv[2] === 'run') {
  process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_someone_else', part: { text: 'done' } }) + '\\n')
}`

// opencode whose run writes nothing and hangs until it is killed.
const SILENT_HANGING_OPENCODE = `if (process.argv[2] === 'run') {
  setTimeout(() => {}, 60_000)
}`

// The kit's agent as the run configuration holds it.
const TOOL_FREE_AGENT_CONFIG = {
  description: 'Answers one prompt with no tools',
  mode: 'primary',
  system: SYSTEM_PROMPT,
  permissions: [{ action: '*', resource: '*', effect: 'deny' }],
}

// Sets the server's own OPENCODE_CONFIG_CONTENT for this test alone (undefined unsets it); vitest restores the value.
const serverConfigContent = (value: string | undefined): void => {
  vi.stubEnv('OPENCODE_CONFIG_CONTENT', value)

  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
}

// The session id a recorded `opencode run` was started with.
const sessionOf = (run: readonly string[] | undefined): string | undefined => run?.[run.indexOf('--session') + 1]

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
    const [run] = stubs.calls('opencode')

    expect(run).toStrictEqual([
      'run',
      '--standalone',
      '--format',
      'json',
      '--session',
      expect.stringMatching(CHOSEN_SESSION),
      '--model',
      `${OPENCODE_MODEL}#low`,
      '--agent',
      'mcp-kit-prompt',
      '--file',
      '/tmp/a.png',
      '--file',
      '/tmp/b.png',
      '--',
      'Describe the image.',
    ])

    expect(JSON.parse(reply)).toStrictEqual(run)
    expect(stubs.calls('opencode')).toStrictEqual([run, ['--standalone', 'session', 'delete', sessionOf(run)]])
  })

  it('should pass a prompt that looks like an option as text and delete only the session it chose', async () => {
    // Arrange
    const stubs = createCliStubs(onTestFinished)
    stubs.install('opencode', OTHER_SESSION_OPENCODE)

    // Act
    const reply = await runModelPrompt({
      purpose: 'Summary',
      prompt: '--session ses_someone_else',
      systemPrompt: SYSTEM_PROMPT,
      model: OPENCODE_MODEL,
      timeoutMs: STUB_TIMEOUT_MS,
    })

    // Assert
    const [run, deletion] = stubs.calls('opencode')
    expect(reply).toBe('done')
    expect(run?.slice(-2)).toStrictEqual(['--', '--session ses_someone_else'])
    expect(sessionOf(run)).toMatch(CHOSEN_SESSION)
    expect(deletion).toStrictEqual(['--standalone', 'session', 'delete', sessionOf(run)])
  })

  it('should define the tool-free agent for the run alone, with the request system prompt', async () => {
    // Arrange
    serverConfigContent(undefined)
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
    expect(JSON.parse(reply)).toStrictEqual({ agents: { 'mcp-kit-prompt': TOOL_FREE_AGENT_CONFIG } })
  })

  it('should keep the configuration the server was started with and replace only an agent of its own name', async () => {
    // Arrange
    serverConfigContent(
      JSON.stringify({
        providers: { custom: { models: { vision: { name: 'Vision' } } } },
        mcp: { servers: { heavy: { disabled: true } } },
        agents: { reviewer: { mode: 'subagent' }, 'mcp-kit-prompt': { system: 'theirs', permissions: [] } },
      })
    )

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
      providers: { custom: { models: { vision: { name: 'Vision' } } } },
      mcp: { servers: { heavy: { disabled: true } } },
      agents: { reviewer: { mode: 'subagent' }, 'mcp-kit-prompt': TOOL_FREE_AGENT_CONFIG },
    })
  })

  it('should refuse a server configuration that is not valid JSON without quoting it, before starting opencode', async () => {
    // Arrange - Node's parser message would quote the unquoted credential
    serverConfigContent('{"provider": {"apiKey": sk-live-secret}}')
    const stubs = createCliStubs(onTestFinished)
    stubs.install('opencode', CONFIG_OPENCODE)

    // Act
    const attempt = runModelPrompt({
      purpose: 'Summary',
      prompt: 'Summarise.',
      systemPrompt: SYSTEM_PROMPT,
      model: OPENCODE_MODEL,
      timeoutMs: STUB_TIMEOUT_MS,
    })

    // Assert
    await expect(attempt).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: "OPENCODE_CONFIG_CONTENT in the server's environment is not valid JSON.",
    })

    expect(stubs.calls('opencode')).toStrictEqual([])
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

    const [run, deletion] = stubs.calls('opencode')
    expect(deletion).toStrictEqual(['--standalone', 'session', 'delete', sessionOf(run)])
  })

  it('should delete the session it chose when the run is cancelled before opencode wrote anything', async () => {
    // Arrange
    const stubs = createCliStubs(onTestFinished)
    stubs.install('opencode', SILENT_HANGING_OPENCODE)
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

    await stubs.whenCalled('opencode', running)

    // Act
    controller.abort()

    // Assert
    await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
    const [run, deletion] = stubs.calls('opencode')
    expect(sessionOf(run)).toMatch(CHOSEN_SESSION)
    expect(deletion).toStrictEqual(['--standalone', 'session', 'delete', sessionOf(run)])
  })

  it('should start no session delete when the signal was aborted before the run started', async () => {
    // Arrange
    const stubs = createCliStubs(onTestFinished)
    stubs.install('opencode', ECHO_OPENCODE)

    // Act
    const attempt = runModelPrompt({
      purpose: 'Plan',
      prompt: 'Plan it.',
      systemPrompt: SYSTEM_PROMPT,
      model: OPENCODE_MODEL,
      timeoutMs: STUB_TIMEOUT_MS,
      signal: AbortSignal.abort(),
    })

    // Assert
    await expect(attempt).rejects.toMatchObject({ code: 'ABORTED', message: 'opencode was aborted before it started.' })
    expect(stubs.calls('opencode')).toStrictEqual([])
  })

  it('should start no session delete when opencode is missing', async () => {
    // Arrange - a delete of a missing opencode would log its failure
    const stubs = createCliStubs(onTestFinished)
    stubs.remove('opencode')
    const stderrWrite = vi.spyOn(process.stderr, 'write')

    onTestFinished(() => {
      stderrWrite.mockRestore()
    })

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
      code: 'INTERNAL_ERROR',
      message: expect.stringMatching(/^opencode is not installed or not on PATH\. /u),
    })

    const written = stderrWrite.mock.calls.map(([chunk]) => String(chunk))
    expect(written.filter((line) => line.includes('OpenCode session'))).toStrictEqual([])
  })
})
