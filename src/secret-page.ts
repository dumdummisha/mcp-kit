import { createHash, webcrypto } from 'node:crypto'

import { z } from 'zod'

import { escapeHtml, IPV4_LOOPBACK, openAndWait, serveLoopback } from './loopback.js'
import { type IAttemptContext } from './sign-in.js'

// A page for a secret the human pastes. The page itself is the attempt's private launch file, holding the form and a
// fresh AES-GCM key: the browser encrypts the secret there and posts only an envelope {attempt id, IV, ciphertext} to
// the attempt's loopback listener. The envelope is the submission's authentication: a stale page posting to whatever
// listens on a reused port sends ciphertext only, under a key that listener never had. There is no plaintext way to
// submit (nothing works with JavaScript off), and the page renders nothing it gets back.

// AES-256, the longest AES key Web Crypto takes.
const KEY_BITS = 256
// 96 bits, the IV length NIST SP 800-38D recommends for GCM.
const IV_BYTES = 12
// Bound to every envelope with the attempt id, so a ciphertext made for anything else never opens here.
const PURPOSE = 'mcp-kit secret page'
const ROUTE = '/submit'
// A resource bound on the request-body bytes the listener accepts across all requests at once, and so on one envelope:
// 64 KiB is one read of libuv's on Node 24 (measured, results.ts). The page refuses a value whose envelope would be
// larger before it seals it, since its no-cors request cannot read the 413 it would get.
const MAX_ENVELOPE_BYTES = 64 * 1024
// AES-GCM's tag, which the ciphertext carries after the plaintext: 128 bits, Web Crypto's default.
const TAG_BYTES = 16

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

export interface ISecretPageOptions {
  // What the human pastes, for example "Fireflies API key".
  readonly label: string
  // The provider's page where the human gets it: an https URL the server names, never one from a caller.
  readonly issuerPage: string
}

export const secretPage = ({ label, issuerPage }: ISecretPageOptions): ((ctx: IAttemptContext) => Promise<string>) => {
  if (new URL(issuerPage).protocol !== 'https:') {
    throw new Error(`The issuer page of the ${label} must be an https URL`)
  }

  return async (ctx) => {
    const key = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: KEY_BITS }, true, ['encrypt', 'decrypt'])
    const additionalData = new TextEncoder().encode(`${ctx.attemptId}\n${PURPOSE}`)
    const stop = new AbortController()

    const listener = await serveLoopback<string>({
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

        const secret = await openEnvelope(body, ctx.attemptId, key, additionalData)

        // A foreign, replayed or damaged envelope leaves the attempt waiting for the right one; of two right ones, the
        // listener takes the first answered and refuses the other: 409 when it was read whole by then, else it is cut.
        return secret === null || secret === '' ? { status: 400 } : { status: 204, result: secret }
      },
    })

    const raw = Buffer.from(await webcrypto.subtle.exportKey('raw', key)).toString('base64')
    const origin = `http://${IPV4_LOOPBACK}:${listener.port}`
    const config = {
      key: raw,
      attempt: ctx.attemptId,
      purpose: PURPOSE,
      url: `${origin}${ROUTE}`,
      maxSecretBytes: String(maxSecretBytes(ctx.attemptId)),
    }

    return openAndWait(listener, stop, async () => {
      await ctx.launch(page(label, issuerPage, origin, config))
      await ctx.pending(
        `Paste the ${label} (from ${issuerPage}) into the page that opened in the browser and press Send.`
      )
    })
  }
}

// The longest UTF-8 secret whose envelope fits MAX_ENVELOPE_BYTES: the base64 ciphertext gets what the rest of the
// envelope leaves, and holds the secret and the tag.
export const maxSecretBytes = (attemptId: string): number => {
  const ivLength = Math.ceil(IV_BYTES / 3) * 4
  const frame = JSON.stringify({ attempt: attemptId, iv: 'x'.repeat(ivLength), ciphertext: '' }).length

  return Math.floor((MAX_ENVELOPE_BYTES - frame) / 4) * 3 - TAG_BYTES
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

const page = (label: string, issuerPage: string, origin: string, config: Record<string, string>): string => {
  // In a script element, "<" written as < keeps any value from closing it.
  const script = `const config = ${JSON.stringify(config).replaceAll('<', '\\u003c')}
${SEAL_SOURCE}
const input = document.getElementById('secret')
const status = document.getElementById('status')
document.getElementById('send').addEventListener('click', async () => {
  const secret = input.value.trim()
  if (secret === '') {
    status.textContent = 'Paste the value first.'
    return
  }
  if (new TextEncoder().encode(secret).length > Number(config.maxSecretBytes)) {
    status.textContent = 'This is too long to be the value asked for; nothing was sent.'
    return
  }
  let body
  try {
    body = JSON.stringify(await seal(config, secret))
  } catch {
    status.textContent = 'This page could not encrypt the value; nothing was sent. Ask your agent to cancel the sign-in and start a new one.'
    return
  }
  try {
    await fetch(config.url, { method: 'POST', mode: 'no-cors', body })
    input.value = ''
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

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(label)}</title>
</head>
<body>
<h1>${escapeHtml(label)}</h1>
<p>Get it from <a href="${escapeHtml(issuerPage)}" rel="noreferrer noopener" target="_blank">${escapeHtml(issuerPage)}</a>, paste it here and press Send. It is encrypted on this page and goes only to the server that opened it.</p>
<label for="secret">${escapeHtml(label)}</label>
<input id="secret" type="password" autocomplete="off" spellcheck="false">
<button id="send" type="button">Send</button>
<p id="status" role="status"></p>
<script>${script}</script>
</body>
</html>
`
}
