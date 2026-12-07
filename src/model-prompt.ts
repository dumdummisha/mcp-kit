import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { extname } from 'node:path'

import { z } from 'zod'

import { errorMessage, ToolError } from './errors.js'
import { parseJsonLines } from './json-lines.js'
import { Logger } from './logger.js'
import { runSubprocess, stderrDetail } from './subprocess.js'

// One prompt answered by one model with no tools, on the user's own sign-in to the CLI that serves the model, found on
// the PATH the server was started with: `claude -p` for a Claude model, with no MCP servers, skills, hooks, memory files
// or saved session; `opencode run` for a provider-prefixed one, as an agent defined for this run alone that every tool
// is denied to, in a session the call names itself and deletes when the run ends.
export interface IModelPromptRequest {
  // Names the call in its errors: "Vision", "Summary".
  readonly purpose: string
  readonly prompt: string
  // The role the model answers in: Claude's system prompt, or the `system` of OpenCode's run agent.
  readonly systemPrompt: string
  readonly model: string
  // The effort: claude's --effort, or the variant on OpenCode's model reference.
  readonly variant?: string
  // Images the model sees before the prompt, in this order.
  readonly files?: readonly string[]
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}

interface IClaudeResultEvent {
  type?: string
  is_error?: boolean
  result?: unknown
}

interface IOpenCodeEvent {
  type?: string
  part?: { text?: string }
  error?: { message?: unknown }
}

// `claude -p` loads the user's settings, hooks included, and a hook (a PreCompact handoff writer, a Stop guard) would
// act on a run nobody continues, so these runs turn every hook off.
export const CLAUDE_HOOKS_OFF_SETTINGS = JSON.stringify({ disableAllHooks: true })

// claude reads CLAUDE.md files and auto memory unless these are set. Both hold rules and notes for the user's own
// sessions, which a one-prompt run is not, and they would reach the model unfiltered, so they are off for its process.
export const CLAUDE_MEMORY_OFF_ENV = { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }

const CLAUDE_PROGRAM = 'claude'
const OPENCODE_PROGRAM = 'opencode'

const CLAUDE_NOT_FOUND_HINT =
  'Install Claude Code (https://claude.com/claude-code) and put claude on the PATH, or name a provider/model id that ' +
  'OpenCode serves.'

const OPENCODE_NOT_FOUND_HINT =
  'Install OpenCode (https://opencode.ai) and put opencode on the PATH, or name a Claude model.'

// The agent OpenCode answers as, defined inline for each run through OPENCODE_CONFIG_CONTENT: measured on OpenCode 2.4.5,
// an inline agent applies to that process alone, its `system` prompt takes effect and nothing is written to the user's
// configuration. Every permission is denied, so the user's tools and MCP servers, which still load, stay out of reach.
const TOOL_FREE_AGENT = 'mcp-kit-prompt'
const OPENCODE_CONFIG_VARIABLE = 'OPENCODE_CONFIG_CONTENT'

// The part of an inherited OPENCODE_CONFIG_CONTENT the call reads: the agents it adds its own beside. Every other key
// passes through as it is.
const INHERITED_CONFIG_SCHEMA = z.looseObject({ agents: z.record(z.string(), z.unknown()).optional() })

// A bound on the cleanup that deletes a run's OpenCode session, so a hung opencode cannot hold the tool call: a delete
// answered in 0.13 s on OpenCode 2.4.5 (measured), and this leaves room for a slow disk without waiting on a hang.
const SESSION_DELETE_TIMEOUT_MS = 10_000

// `opencode run --session <id>` creates the session under that id when none has it, and an id must start with "ses"
// (both measured on OpenCode 2.4.5), so the call knows its session before the process starts. Ten random bytes give the
// measured form, as long as OpenCode's own ids, and leave a collision with another session out of reach.
const SESSION_ID_PREFIX = 'ses_mcpkit'
const SESSION_ID_RANDOM_BYTES = 10

// With the `claude-` prefix, lookalikes (claudette) and the bare word `claude` fail detection.
const CLAUDE_MODEL_ALIASES = new Set(['fable', 'opus', 'sonnet', 'haiku'])

// The image types the Messages API takes inline.
const IMAGE_MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}

const logger = new Logger('ModelPrompt')

export const isClaudeModel = (model: string): boolean => model.startsWith('claude-') || CLAUDE_MODEL_ALIASES.has(model)

export const runModelPrompt = (request: IModelPromptRequest): Promise<string> =>
  isClaudeModel(request.model) ? runClaudePrompt(request) : runOpenCodePrompt(request)

// The CLI has no flag that attaches a local file, so the images ride on stdin as one stream-json user message.
const runClaudePrompt = async ({
  purpose,
  prompt,
  systemPrompt,
  model,
  variant,
  files = [],
  timeoutMs,
  signal,
}: IModelPromptRequest): Promise<string> => {
  const input = `${JSON.stringify(claudeUserMessage(prompt, files))}\n`

  const { stdout, stderr, exitCode } = await runSubprocess({
    command: CLAUDE_PROGRAM,
    args: [
      '-p',
      '--model',
      model,
      ...(variant === undefined ? [] : ['--effort', variant]),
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
      systemPrompt,
    ],
    input,
    env: { ...process.env, ...CLAUDE_MEMORY_OFF_ENV },
    timeoutMs,
    label: CLAUDE_PROGRAM,
    notFoundHint: CLAUDE_NOT_FOUND_HINT,
    signal,
  })

  const result = parseJsonLines<IClaudeResultEvent>(stdout).findLast(({ type }) => type === 'result')

  if (result === undefined) {
    throw new ToolError(
      `${purpose} subprocess exited with code ${exitCode} and no result. ${stderrDetail(stderr)}`,
      'EXTERNAL_API_ERROR'
    )
  }

  const reply = typeof result.result === 'string' ? result.result.trim() : ''

  if (exitCode !== 0 || result.is_error === true || reply.length === 0) {
    throw new ToolError(
      `${purpose} model "${model}" failed (exit code ${exitCode}). ${reply || stderrDetail(stderr)}`,
      'EXTERNAL_API_ERROR'
    )
  }

  return reply
}

// --standalone runs a private server instead of the shared background service. OpenCode 2 has no --variant flag, so
// the effort rides on the model reference. The prompt follows `--`, so no prompt text is read as an option (measured
// on OpenCode 2.4.5). The run's session is the one this call names, so it is deleted however a started run ends, even
// when it is cancelled before OpenCode wrote a line, and no other session is. A run that never started (an aborted
// signal, a missing opencode) made no session, so nothing is deleted and its refusal is not held up.
const runOpenCodePrompt = async ({
  purpose,
  prompt,
  systemPrompt,
  model,
  variant,
  files = [],
  timeoutMs,
  signal,
}: IModelPromptRequest): Promise<string> => {
  const config = runConfig(systemPrompt)
  const sessionId = `${SESSION_ID_PREFIX}${randomBytes(SESSION_ID_RANDOM_BYTES).toString('hex')}`
  let didStart = false

  try {
    const { stdout, stderr, exitCode } = await runSubprocess({
      command: OPENCODE_PROGRAM,
      args: [
        'run',
        '--standalone',
        '--format',
        'json',
        '--session',
        sessionId,
        '--model',
        variant === undefined ? model : `${model}#${variant}`,
        '--agent',
        TOOL_FREE_AGENT,
        ...files.flatMap((path) => ['--file', path]),
        '--',
        prompt,
      ],
      env: { ...process.env, [OPENCODE_CONFIG_VARIABLE]: config },
      timeoutMs,
      label: OPENCODE_PROGRAM,
      notFoundHint: OPENCODE_NOT_FOUND_HINT,
      signal,
      onSpawn: () => {
        didStart = true
      },
    })

    if (exitCode !== 0) {
      throw new ToolError(
        `${purpose} subprocess exited with code ${exitCode}. ${openCodeErrorDetail(stdout, stderr)}`,
        'EXTERNAL_API_ERROR'
      )
    }

    const reply = parseJsonLines<IOpenCodeEvent>(stdout).map(textPart).join('').trim()

    if (reply.length === 0) {
      throw new ToolError(
        `${purpose} model "${model}" returned no text. ${openCodeErrorDetail(stdout, stderr)}`,
        'EXTERNAL_API_ERROR'
      )
    }

    return reply
  } finally {
    if (didStart) {
      await deleteSession(sessionId)
    }
  }
}

// The server's own OPENCODE_CONFIG_CONTENT (a custom model, a disabled MCP server) with the tool-free agent added: it is
// the last configuration source OpenCode reads, so a value the server was started with is kept, and only an agent of
// the same name is replaced.
const runConfig = (systemPrompt: string): string => {
  const inherited = process.env[OPENCODE_CONFIG_VARIABLE]
  const config = inherited === undefined ? {} : parseInheritedConfig(inherited)

  return JSON.stringify({
    ...config,
    agents: {
      ...config.agents,
      [TOOL_FREE_AGENT]: {
        description: 'Answers one prompt with no tools',
        mode: 'primary',
        system: systemPrompt,
        permissions: [{ action: '*', resource: '*', effect: 'deny' }],
      },
    },
  })
}

const parseInheritedConfig = (inherited: string): z.infer<typeof INHERITED_CONFIG_SCHEMA> => {
  let value: unknown

  // The parser's message is left out: it can quote the value, and a provider's credentials may be in it.
  try {
    value = JSON.parse(inherited)
  } catch {
    throw new ToolError(
      `${OPENCODE_CONFIG_VARIABLE} in the server's environment is not valid JSON.`,
      'VALIDATION_ERROR'
    )
  }

  const parsed = INHERITED_CONFIG_SCHEMA.safeParse(value)

  if (!parsed.success) {
    throw new ToolError(
      `${OPENCODE_CONFIG_VARIABLE} in the server's environment must be a JSON object whose agents, if any, are an ` +
        `object:\n${z.prettifyError(parsed.error)}`,
      'VALIDATION_ERROR'
    )
  }

  return parsed.data
}

// A cleanup: a delete that fails is logged, not thrown, so the reply the caller already has is not lost to it. A run
// stopped after it started but before OpenCode created the session leaves nothing to delete, and its delete is refused
// as "Session not found" (measured), which is logged like any other refusal.
const deleteSession = async (sessionId: string): Promise<void> => {
  try {
    const { exitCode, stderr } = await runSubprocess({
      command: OPENCODE_PROGRAM,
      args: ['--standalone', 'session', 'delete', sessionId],
      timeoutMs: SESSION_DELETE_TIMEOUT_MS,
      label: 'opencode session delete',
    })

    if (exitCode !== 0) {
      logger.warn(`Failed to delete OpenCode session ${sessionId}. ${stderrDetail(stderr)}`)
    }
  } catch (error) {
    logger.warn(`Failed to delete OpenCode session ${sessionId}: ${errorMessage(error)}`)
  }
}

// `opencode run --format json` reports a failed run (an unknown agent, an unavailable model) as an error event on
// stdout and writes its own diagnostics to stderr, so the detail holds both, the events' messages last since they say
// why; its plugin start-up lines are not part of the error.
const openCodeErrorDetail = (stdout: string, stderr: string): string =>
  stderrDetail(
    [
      ...stderr.split('\n').filter((line) => !line.includes('Plugin initialized') && !line.includes('not configured')),
      ...parseJsonLines<IOpenCodeEvent>(stdout).flatMap(errorEventMessage),
    ].join('\n')
  )

const textPart = ({ type, part }: IOpenCodeEvent): string =>
  type === 'text' && typeof part?.text === 'string' ? part.text : ''

const errorEventMessage = ({ type, error }: IOpenCodeEvent): string[] =>
  type === 'error' && typeof error?.message === 'string' ? [error.message] : []

const claudeUserMessage = (prompt: string, files: readonly string[]): Record<string, unknown> => ({
  type: 'user',
  message: {
    role: 'user',
    content: [
      ...files.map((path) => ({
        type: 'image',
        source: { type: 'base64', media_type: imageMediaType(path), data: readFileSync(path).toString('base64') },
      })),
      { type: 'text', text: prompt },
    ],
  },
})

const imageMediaType = (path: string): string => {
  const extension = extname(path).toLowerCase()
  const mediaType = IMAGE_MEDIA_TYPES[extension]

  if (mediaType === undefined) {
    throw new ToolError(
      `Claude models read ${Object.keys(IMAGE_MEDIA_TYPES).join(', ')} images, not "${extension || '(none)'}" ` +
        `("${path}"). Pass a provider-prefixed vision model such as openai/gpt-6-astra for this file.`,
      'VALIDATION_ERROR'
    )
  }

  return mediaType
}
