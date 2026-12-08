import { createHash, randomBytes } from 'node:crypto'

import { PublicToolError } from './errors.js'
import { escapeHtml, IPV4_LOOPBACK, IPV6_LOOPBACK, openAndWait, serveLoopback } from './loopback.js'
import { type IAttemptContext } from './sign-in.js'

// An OAuth consent in the browser with a loopback redirect, as an attempt's acquire step: the provider's exchange of
// the code stays the caller's own function. The browser opens on the attempt's launch file, which forwards to the
// consent screen, so the state never appears in a process argument. The callback is taken only with the attempt's
// state, a refusal included, and with exactly one code; anything else leaves the attempt waiting. A "localhost" redirect
// holds its port on both loopback families, since the browser may resolve it to either; a 127.0.0.1 redirect only there.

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
  const { hostname, pathname } = new URL(redirectFor(port))

  if (hostname !== 'localhost' && hostname !== IPV4_LOOPBACK) {
    throw new PublicToolError(`The redirect host ${hostname} is not localhost or ${IPV4_LOOPBACK}.`, 'INTERNAL_ERROR')
  }

  const listener = await serveLoopback<string>({
    port,
    addresses: hostname === 'localhost' ? [IPV4_LOOPBACK, IPV6_LOOPBACK] : [IPV4_LOOPBACK],
    host: (bound) => new URL(redirectFor(bound)).host,
    maxBufferedBytes: 0,
    signal: AbortSignal.any([ctx.signal, stop.signal]),
    answer: (request) => {
      // The raw target, compared as sent: no URL parsing that could throw or normalize the path.
      const target = request.url ?? ''
      const queryAt = target.indexOf('?')
      const path = queryAt === -1 ? target : target.slice(0, queryAt)
      const query = new URLSearchParams(queryAt === -1 ? '' : target.slice(queryAt + 1))

      if (request.method !== 'GET' || path !== pathname) {
        return { status: 404 }
      }

      const states = query.getAll('state')
      const codes = query.getAll('code')

      if (states.length !== 1 || states[0] !== state) {
        return { status: 400, text: 'This is not the sign-in this listener waits for.' }
      }

      if (query.has('error') || codes.length !== 1 || codes[0] === '') {
        return {
          status: 400,
          text: 'The sign-in was refused. Return to your agent.',
          error: new PublicToolError('The sign-in was refused in the browser.', 'AUTH_INVALID'),
        }
      }

      return { status: 200, text: 'Approved. Return to your agent, which finishes the sign-in.', result: codes[0] }
    },
  })

  const redirect = new URL(redirectFor(listener.port)).href

  const code = await openAndWait(listener, stop, async () => {
    await ctx.launch(forwardingPage(authorizationUrl({ redirectUri: redirect, state, challenge })))
    await ctx.pending(approve)
  })

  return { code, redirectUri: redirect, verifier }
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
