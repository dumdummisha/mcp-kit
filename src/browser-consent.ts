import { createHash, randomBytes } from 'node:crypto'

import { ToolError } from './errors.js'
import { escapeHtml, openAndWait, serveLoopback } from './loopback.js'
import { type IAttemptContext } from './sign-in.js'

// An OAuth consent in the browser with a loopback redirect, as an attempt's acquire step: the provider's exchange of
// the code stays the caller's own function. The browser opens on the attempt's launch file, which forwards to the
// consent screen, so the state never appears in a process argument. The callback is taken only with the attempt's
// state, a refusal included, and with exactly one code; anything else leaves the attempt waiting.

// 32 random bytes in base64url, 43 characters: the PKCE verifier length of RFC 7636's own example (43 to 128 allowed),
// used for the state too.
const RANDOM_BYTES = 32

export interface IConsentRequest {
  readonly redirectUri: string
  readonly state: string
  // The PKCE S256 challenge, for a provider that takes PKCE.
  readonly challenge: string
}

export interface IConsentOptions {
  // 0 takes a free port; a provider that redirects only to a registered URL needs that URL's port.
  readonly port: number
  // The redirect URI for the bound port, exactly as registered with the provider.
  readonly redirectUri: (port: number) => string
  readonly authorizationUrl: (request: IConsentRequest) => string
  // What the human approves, for example "Approve access for ada@example.com on Google's consent screen."
  readonly approve: string
}

export interface IConsentCode {
  readonly code: string
  readonly redirectUri: string
  readonly verifier: string
}

export const browserConsent = async (
  ctx: IAttemptContext,
  { port, redirectUri: redirectFor, authorizationUrl, approve }: IConsentOptions
): Promise<IConsentCode> => {
  const state = randomBytes(RANDOM_BYTES).toString('base64url')
  const verifier = randomBytes(RANDOM_BYTES).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const stop = new AbortController()
  let redirect = new URL('http://127.0.0.1/')

  const listener = await serveLoopback<string>({
    port,
    host: (bound) => new URL(redirectFor(bound)).host,
    maxBodyBytes: 0,
    signal: AbortSignal.any([ctx.signal, stop.signal]),
    answer: (request) => {
      const url = new URL(request.url ?? '/', redirect)

      if (request.method !== 'GET' || url.pathname !== redirect.pathname) {
        return { status: 404 }
      }

      const states = url.searchParams.getAll('state')
      const codes = url.searchParams.getAll('code')

      if (states.length !== 1 || states[0] !== state) {
        return { status: 400, text: 'This is not the sign-in this listener waits for.' }
      }

      if (url.searchParams.has('error') || codes.length !== 1 || codes[0] === '') {
        return {
          status: 400,
          text: 'The sign-in was refused. Return to your agent.',
          error: new ToolError('The sign-in was refused in the browser.', 'AUTH_INVALID'),
        }
      }

      return { status: 200, text: 'Approved. Return to your agent, which finishes the sign-in.', result: codes[0] }
    },
  })

  redirect = new URL(redirectFor(listener.port))

  const code = await openAndWait(listener, stop, async () => {
    await ctx.launch(forwardingPage(authorizationUrl({ redirectUri: redirect.href, state, challenge })))
    ctx.pending(approve)
  })

  return { code, redirectUri: redirect.href, verifier }
}

const forwardingPage = (url: string): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0;url=${escapeHtml(url)}">
<title>Sign-in</title>
</head>
<body><p>Opening the sign-in page: <a href="${escapeHtml(url)}" rel="noreferrer">continue</a>.</p></body>
</html>
`
