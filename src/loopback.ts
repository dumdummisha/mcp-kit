import { createServer, type IncomingMessage } from 'node:http'
import { type AddressInfo } from 'node:net'

import { ToolError } from './errors.js'

// The browser side of a sign-in: one listener on 127.0.0.1 for one attempt. It answers only requests whose Host is the
// authority the attempt gave out, port included, in origin form (a path, never an absolute URL), with a body no larger
// than its bound; everything else is refused without ending the attempt. Every answer forbids caching and referrers.
// Reading a request is bounded by Node's documented server defaults (headersTimeout 60 s, requestTimeout 300 s).

const LOOPBACK_HOST = '127.0.0.1'

export interface ILoopbackAnswer<TResult> {
  readonly status: number
  // A short text the browser shows, never anything the request carried.
  readonly text?: string
  // Ends the attempt's listener with this value or this error.
  readonly result?: TResult
  readonly error?: unknown
}

export interface ILoopbackOptions<TResult> {
  // 0 takes a free port; a provider that redirects only to a registered URL needs that URL's port.
  readonly port: number
  // The Host header the attempt's page or redirect sends, for the bound port.
  readonly host: (port: number) => string
  readonly maxBodyBytes: number
  readonly signal: AbortSignal
  readonly answer: (
    request: IncomingMessage,
    body: Buffer
  ) => ILoopbackAnswer<TResult> | Promise<ILoopbackAnswer<TResult>>
}

export interface ILoopback<TResult> {
  readonly port: number
  // Settles with the first answer that carries a result or an error, or as aborted; the listener is closed by then.
  readonly result: Promise<TResult>
}

// Resolves once listening. A port another program holds fails it: an unknown listener is a conflict, never another
// sign-in.
export const serveLoopback = <TResult>({
  port,
  host,
  maxBodyBytes,
  signal,
  answer,
}: ILoopbackOptions<TResult>): Promise<ILoopback<TResult>> =>
  new Promise((listening, failedToListen) => {
    let settle = (_error: unknown, _result?: TResult): void => undefined

    const result = new Promise<TResult>((resolve, reject) => {
      settle = (error, value) => {
        signal.removeEventListener('abort', onAbort)
        server.close()
        server.closeAllConnections()

        if (error === undefined) {
          resolve(value as TResult)
        } else {
          reject(error)
        }
      }
    })

    // The browser can answer before the page's opener has returned, while nothing awaits the result yet.
    void result.catch(() => undefined)

    const server = createServer((request, response) => {
      const respond = ({ status, text }: ILoopbackAnswer<TResult>): void => {
        response
          .writeHead(status, {
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'Content-Type': 'text/plain; charset=utf-8',
          })
          .end(text ?? '')
      }

      const bound = (server.address() as AddressInfo).port

      if (request.headers.host !== host(bound) || request.url?.startsWith('/') !== true) {
        respond({ status: 421 })
        request.resume()

        return
      }

      readBody(request, maxBodyBytes).then(
        async (body) => {
          if (body === null) {
            respond({ status: 413 })

            return
          }

          const answered = await answer(request, body)
          respond(answered)

          if (answered.error !== undefined || answered.result !== undefined) {
            settle(answered.error, answered.result)
          }
        },
        () => respond({ status: 400 })
      )
    })

    const onAbort = (): void => settle(new ToolError('The sign-in was cancelled.', 'ABORTED'))

    if (signal.aborted) {
      failedToListen(new ToolError('The sign-in was cancelled.', 'ABORTED'))

      return
    }

    signal.addEventListener('abort', onAbort, { once: true })

    server.once('error', (error) => {
      signal.removeEventListener('abort', onAbort)
      failedToListen(
        new ToolError(`Cannot listen on ${LOOPBACK_HOST}:${port}: ${error.message}`, 'CONNECTION_ERROR', {
          cause: error,
        })
      )
    })

    server.listen(port, LOOPBACK_HOST, () => listening({ port: (server.address() as AddressInfo).port, result }))
  })

// Opens the attempt's page once its listener is up and waits for the listener's result. A page that fails to open
// closes the listener (through `stop`, a signal of the listener's) before the failure goes on.
export const openAndWait = async <TResult>(
  listener: ILoopback<TResult>,
  stop: AbortController,
  open: () => Promise<void>
): Promise<TResult> => {
  try {
    await open()
  } catch (error) {
    stop.abort()
    await listener.result.catch(() => undefined)
    throw error
  }

  return listener.result
}

// The body whole, or null once it passes the bound (the rest is not read).
const readBody = (request: IncomingMessage, maxBytes: number): Promise<Buffer | null> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0

    request.on('data', (chunk: Buffer) => {
      size += chunk.length

      if (size > maxBytes) {
        request.removeAllListeners('data')
        request.pause()
        resolve(null)

        return
      }

      chunks.push(chunk)
    })

    request.once('end', () => resolve(Buffer.concat(chunks)))
    request.once('error', reject)
  })

// Text a page shows, safe inside HTML text and attribute values.
export const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/gu, (character) => `&#${character.charCodeAt(0)};`)
