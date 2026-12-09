import { createHash, webcrypto } from 'node:crypto'

import { z } from 'zod'

import { PublicToolError } from './errors.js'
import { escapeHtml, IPV4_LOOPBACK, openAndWait, serveLoopback } from './loopback.js'
import { type IAttemptContext } from './sign-in.js'

// A page for values the human gives: one secret, or several fields (lines, secrets, a file the browser reads on this
// machine). The page itself is the attempt's private launch file, holding the form and a fresh AES-GCM key: the browser
// encrypts every value there as one JSON object and posts only an envelope {attempt id, IV, ciphertext} to the
// attempt's loopback listener. The envelope is the submission's authentication: a stale page posting to whatever listens
// on a reused port sends ciphertext only, under a key that listener never had. There is no plaintext way to submit
// (nothing works with JavaScript off), the page renders nothing it gets back, and it empties its fields once sent.

// AES-256, the longest AES key Web Crypto takes.
const KEY_BITS = 256
// 96 bits, the IV length NIST SP 800-38D recommends for GCM.
const IV_BYTES = 12
// Bound to every envelope with the attempt id, so a ciphertext made for anything else never opens here.
const PURPOSE = 'mcp-kit secret page'
const ROUTE = '/submit'
// A resource bound on the request-body bytes the listener accepts across all requests at once, and so on one envelope:
// 64 KiB is one read of libuv's on Node 24 (measured, results.ts). The page refuses values whose envelope would be
// larger before it seals them, since its no-cors request cannot read the 413 it would get.
const MAX_ENVELOPE_BYTES = 64 * 1024
// AES-GCM's tag, which the ciphertext carries after the plaintext: 128 bits, Web Crypto's default.
const TAG_BYTES = 16
// The value's name on a page that asks for one secret.
const SECRET = 'secret'

// The page's encryption, run by the browser and, in the tests, by Node's Web Crypto the same way.
export const SEAL_SOURCE = `const seal = async (config, secret) => {
  const encoder = new TextEncoder()
  const raw = Uint8Array.from(atob(config.key), (character) => character.charCodeAt(0))
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(${IV_BYTES}))
  const additionalData = encoder.encode(config.attempt + '\\n' + config.purpose)
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, encoder.encode(secret))
  const encode = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  return { attempt: config.attempt, iv: encode(iv), ciphertext: encode(sealed) }
}`

const EnvelopeSchema = z.strictObject({ attempt: z.string(), iv: z.base64(), ciphertext: z.base64() })

const INPUT_TYPES = { line: 'text', secret: 'password', file: 'file' } as const

export interface ISecretField<TName extends string> {
  // The value's key in what the page returns, for example "accountId".
  readonly name: TName
  // What the human gives, for example "Harvest account ID".
  readonly label: string
  // line: one line, shown as typed; secret: one line, hidden; file: a file the browser reads on this machine.
  readonly kind: keyof typeof INPUT_TYPES
  // The human may leave it empty (one of two ways to give a value): it then arrives as ''. The page sends nothing while
  // a field that is not optional is empty, or while every field is.
  readonly isOptional?: boolean
  // Runs on a value the human gave (never on an empty one) once the envelope is open, and is awaited before the attempt
  // takes it. A PublicToolError it throws or rejects with ends the attempt as failed with its message, which must never
  // quote the value; any other failure ends it with a fixed text naming the field.
  readonly check?: (value: string) => unknown
}

export interface ISecretFieldsOptions<TName extends string> {
  // What the page asks for, its heading, for example "Harvest personal access token".
  readonly title: string
  // The provider's page where the human gets the values: an https URL the server names, never one from a caller.
  readonly issuerPage: string
  // Lines the human reads before filling in, as plain text, such as the redirect URI to register.
  readonly details?: readonly string[]
  // What the login reports the human approves; without it, a sentence naming the page and its fields.
  readonly approve?: string
  readonly fields: readonly ISecretField<TName>[]
}

export interface ISecretPageOptions {
  // What the human pastes, for example "Fireflies API key".
  readonly label: string
  // The provider's page where the human gets it: an https URL the server names, never one from a caller.
  readonly issuerPage: string
}

// An acquire step asking for several values on one sealed page: what the human gave, by field name.
export const secretFields = <TName extends string>({
  title,
  issuerPage,
  details = [],
  approve,
  fields,
}: ISecretFieldsOptions<TName>): ((ctx: IAttemptContext) => Promise<Record<TName, string>>) => {
  const names = fields.map(({ name }) => name)

  if (new URL(issuerPage).protocol !== 'https:') {
    throw new Error(`The issuer page of the ${title} must be an https URL`)
  }

  if (names.length === 0 || new Set(names).size !== names.length) {
    throw new Error(`The ${title} needs at least one field, each with its own name`)
  }

  const ValuesSchema = z.strictObject(Object.fromEntries(names.map((name) => [name, z.string()])))
  const [only] = fields

  const asked =
    approve ??
    (fields.length === 1 && only !== undefined
      ? `Paste the ${only.label} (from ${issuerPage}) into the page that opened in the browser and press Send.`
      : `Fill in the ${title} (${fields.map(({ label }) => label).join(', ')}) from ${issuerPage} in the page that ` +
        'opened in the browser and press Send.')

  return async (ctx) => {
    const key = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: KEY_BITS }, true, ['encrypt', 'decrypt'])
    const additionalData = new TextEncoder().encode(`${ctx.attemptId}\n${PURPOSE}`)
    const stop = new AbortController()

    const listener = await serveLoopback<Record<TName, string>>({
      port: 0,
      addresses: [IPV4_LOOPBACK],
      host: (port) => `${IPV4_LOOPBACK}:${port}`,
      maxBufferedBytes: MAX_ENVELOPE_BYTES,
      signal: AbortSignal.any([ctx.signal, stop.signal]),
      answer: async (request, body) => {
        if (request.method !== 'POST' || request.url !== ROUTE) {
          return { status: 404 }
        }

        if (request.headers['content-type']?.split(';')[0]?.trim() !== 'text/plain') {
          return { status: 415 }
        }

        const opened = ValuesSchema.safeParse(parseJson(await openEnvelope(body, ctx.attemptId, key, additionalData)))
        const values = opened.success ? (opened.data as Record<TName, string>) : null

        // A foreign, replayed, damaged or incomplete envelope leaves the attempt waiting for the right one; of two right
        // ones, the listener takes the first answered and refuses the other: 409 when it was read whole by then, else it
        // is cut.
        if (
          values === null ||
          fields.every(({ name }) => values[name] === '') ||
          fields.some(({ name, isOptional = false }) => !isOptional && values[name] === '')
        ) {
          return { status: 400 }
        }

        for (const field of fields) {
          const refusal = await refusalOf(field, values[field.name])

          if (refusal !== null) {
            return { status: 422, error: refusal }
          }
        }

        return { status: 204, result: values }
      },
    })

    const raw = Buffer.from(await webcrypto.subtle.exportKey('raw', key)).toString('base64')
    const origin = `http://${IPV4_LOOPBACK}:${listener.port}`

    const config = {
      key: raw,
      attempt: ctx.attemptId,
      purpose: PURPOSE,
      url: `${origin}${ROUTE}`,
      maxSecretBytes: maxSecretBytes(ctx.attemptId),
      fields: fields.map(({ name, label, kind, isOptional = false }) => ({ name, label, kind, isOptional })),
    }

    return openAndWait(listener, stop, async () => {
      await ctx.launch(page(title, issuerPage, details, origin, config))
      await ctx.pending(asked)
    })
  }
}

// An acquire step asking for one secret: what the human pasted.
export const secretPage = ({ label, issuerPage }: ISecretPageOptions): ((ctx: IAttemptContext) => Promise<string>) => {
  const ask = secretFields({ title: label, issuerPage, fields: [{ name: SECRET, label, kind: 'secret' }] })

  return async (ctx) => (await ask(ctx))[SECRET]
}

// The longest UTF-8 plaintext (the values as JSON) whose envelope fits MAX_ENVELOPE_BYTES: the base64 ciphertext gets
// what the rest of the envelope leaves, and holds the plaintext and the tag.
export const maxSecretBytes = (attemptId: string): number => {
  const ivLength = Math.ceil(IV_BYTES / 3) * 4
  const frame = JSON.stringify({ attempt: attemptId, iv: 'x'.repeat(ivLength), ciphertext: '' }).length

  return Math.floor((MAX_ENVELOPE_BYTES - frame) / 4) * 3 - TAG_BYTES
}

// The error that ends the attempt for a value its field's check refuses, or null; an empty value is never checked.
const refusalOf = async <TName extends string>(
  { label, check }: ISecretField<TName>,
  value: string
): Promise<Error | null> => {
  if (value === '' || check === undefined) {
    return null
  }

  try {
    await check(value)

    return null
  } catch (error) {
    return error instanceof PublicToolError
      ? error
      : new PublicToolError(`The ${label} given is not valid.`, 'VALIDATION_ERROR')
  }
}

const parseJson = (text: string | null): unknown => {
  try {
    return text === null ? null : (JSON.parse(text) as unknown)
  } catch {
    return null
  }
}

const openEnvelope = async (
  body: Buffer,
  attemptId: string,
  key: webcrypto.CryptoKey,
  additionalData: Uint8Array<ArrayBuffer>
): Promise<string | null> => {
  try {
    const envelope = EnvelopeSchema.parse(JSON.parse(body.toString('utf8')))
    const iv = Buffer.from(envelope.iv, 'base64')

    if (envelope.attempt !== attemptId || iv.length !== IV_BYTES) {
      return null
    }

    const opened = await webcrypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData },
      key,
      Buffer.from(envelope.ciphertext, 'base64')
    )

    return new TextDecoder('utf-8', { fatal: true }).decode(opened)
  } catch {
    return null
  }
}

const page = (
  title: string,
  issuerPage: string,
  details: readonly string[],
  origin: string,
  config: { readonly fields: readonly { readonly label: string; readonly kind: keyof typeof INPUT_TYPES }[] }
): string => {
  // In a script element, "<" written as < keeps any value from closing it.
  const script = `const config = ${JSON.stringify(config).replaceAll('<', '\\u003c')}
${SEAL_SOURCE}
const inputs = config.fields.map((field, index) => document.getElementById('field-' + index))
const status = document.getElementById('status')
const read = (field, input) =>
  field.kind === 'file' ? (input.files.length === 0 ? '' : input.files[0].text()) : input.value.trim()
document.getElementById('send').addEventListener('click', async () => {
  const values = {}
  for (const [index, field] of config.fields.entries()) {
    try {
      values[field.name] = await read(field, inputs[index])
    } catch {
      status.textContent = 'This page could not read ' + field.label + '; nothing was sent.'
      return
    }
    if (values[field.name] === '' && !field.isOptional) {
      status.textContent = 'Fill in ' + field.label + ' first.'
      return
    }
  }
  if (Object.values(values).every((value) => value === '')) {
    status.textContent = 'Fill in the form first.'
    return
  }
  const secret = JSON.stringify(values)
  if (new TextEncoder().encode(secret).length > config.maxSecretBytes) {
    status.textContent = 'This is too long to be what is asked for; nothing was sent.'
    return
  }
  let body
  try {
    body = JSON.stringify(await seal(config, secret))
  } catch {
    status.textContent = 'This page could not encrypt the values; nothing was sent. Ask your agent to cancel the sign-in and start a new one.'
    return
  }
  try {
    await fetch(config.url, { method: 'POST', mode: 'no-cors', body })
    for (const input of inputs) input.value = ''
    status.textContent = 'Sent. Go back to your agent, which checks whether the sign-in worked.'
  } catch {
    status.textContent = 'Sending failed. Ask your agent to check the sign-in, or to cancel it and start a new one.'
  }
})`

  const csp = [
    "default-src 'none'",
    `script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'`,
    `connect-src ${origin}`,
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ')

  const link = `<a href="${escapeHtml(issuerPage)}" rel="noreferrer noopener" target="_blank">${escapeHtml(issuerPage)}</a>`

  const intro =
    config.fields.length === 1
      ? `Get it from ${link}, paste it here and press Send. It is encrypted on this page and goes only to the server that opened it.`
      : `Get them from ${link}, fill them in here and press Send. They are encrypted on this page and go only to the server that opened it.`

  const inputs = config.fields.map(
    ({ label, kind }, index) => `<label for="field-${index}">${escapeHtml(label)}</label>
<input id="field-${index}" type="${INPUT_TYPES[kind]}" autocomplete="off" spellcheck="false">
`
  )

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<p>${intro}</p>
${details.map((line) => `<p>${escapeHtml(line)}</p>\n`).join('')}${inputs.join('')}<button id="send" type="button">Send</button>
<p id="status" role="status"></p>
<script>${script}</script>
</body>
</html>
`
}
