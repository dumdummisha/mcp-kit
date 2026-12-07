import { CLIENT_INFO_META_KEY, type ServerContext } from '@modelcontextprotocol/server'

import { ToolError } from './errors.js'

// The model and effort a vision read runs on.
export interface IVisionModel {
  readonly model: string
  readonly variant: string
}

// The vision model a read runs on unless the tool call names another, by the MCP client the call comes from, keyed by
// the client's clientInfo.name (measured: Claude Code 2.1.319 sends "claude-code", OpenCode 2.4.5 "opencode"). The
// model is the one that client's user most likely signed in to, though not a guarantee, so a call whose CLI cannot
// start fails naming what to install. The owner's choices (desktop VISION_MODELS, decision D4, 2026-11-25). A Map, so
// a client named like an Object property ("constructor") finds no default.
const VISION_CLIENTS: ReadonlyMap<string, { readonly title: string; readonly model: string }> = new Map([
  ['claude-code', { title: 'Claude Code', model: 'claude-haiku-5-5' }],
  ['opencode', { title: 'OpenCode', model: 'openai/gpt-6-astra' }],
])

// The effort of a read whose call names none, for every model (decision D4: both defaults at medium).
export const VISION_VARIANT = 'medium'

// The default models as a tool description states them.
export const VISION_DEFAULTS_DESCRIPTION = [...VISION_CLIENTS.values()]
  .map(({ title, model }) => `${model} in ${title}`)
  .join(', ')

// The name the calling MCP client gives itself, from the request's 2026-07-28 envelope, or undefined when it gave none.
export const clientName = (ctx: ServerContext): string | undefined => {
  const envelope: Readonly<Record<string, unknown>> | undefined = ctx.mcpReq.envelope
  const clientInfo = envelope?.[CLIENT_INFO_META_KEY]

  if (typeof clientInfo !== 'object' || clientInfo === null || !('name' in clientInfo)) {
    return undefined
  }

  return typeof clientInfo.name === 'string' ? clientInfo.name : undefined
}

// The model and effort of a read: those the tool call names, else the calling client's default. A client with no
// default must name the model; the read is refused rather than run on a model its user may not have. A named model
// that is empty or blank names nothing and is refused too.
export const visionModel = (
  { model, variant }: { readonly model?: string; readonly variant?: string },
  client: string | undefined
): IVisionModel => {
  if (model?.trim() === '') {
    throw new ToolError(
      `\`model\` is empty. Name a Claude model such as claude-haiku-5-5, read through Claude Code, or a provider/model ` +
        `id OpenCode serves, such as openai/gpt-6-astra; or leave \`model\` out where the client has a default ` +
        `(${VISION_DEFAULTS_DESCRIPTION}).`,
      'VALIDATION_ERROR'
    )
  }

  const resolved = model ?? (client === undefined ? undefined : VISION_CLIENTS.get(client)?.model)

  if (resolved === undefined) {
    throw new ToolError(
      `No default vision model for the MCP client "${client ?? '(unnamed)'}". Pass \`model\`: a Claude model such as ` +
        `claude-haiku-5-5, read through Claude Code, or a provider/model id OpenCode serves, such as openai/gpt-6-astra.`,
      'VALIDATION_ERROR'
    )
  }

  return { model: resolved, variant: variant ?? VISION_VARIANT }
}
