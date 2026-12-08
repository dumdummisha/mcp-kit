import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { type AddressInfo, type Socket } from 'node:net'

import { hasErrorCode, PublicToolError, ToolError } from './errors.js'

// The browser side of a sign-in: listeners on loopback for one attempt, one per address, all on the same port. They
// answer only requests whose Host is the authority the attempt gave out, port included, in origin form (a path, never
// an absolute URL), within a budget of request-body bytes accepted at once across requests (a body is held twice for a
// moment while it is joined); everything else is refused without ending the attempt, and nothing a request carried is
// shown or logged. Every answer forbids caching and referrers and closes its connection. Reading a request is bounded by
// Node's documented server defaults (headersTimeout 60 s, requestTimeout 300 s) while the attempt waits; once it has its
// result, every connection is closed (one that sent no headers yet included) but those whose request was read whole, which get 409 without being answered.

export const IPV4_LOOPBACK = '127.0.0.1'
export const IPV6_LOOPBACK = '::1'

export interface ILoopbackAnswer<TResult> {
  readonly status: number
  // A short text the browser shows, never anything the request carried.
  readonly text?: string
  // Ends the attempt's listener with this value or this error. Only the first answer that carries one is taken; a later
  // one gets 409.
  readonly result?: TResult
  readonly error?: unknown
}

export interface ILoopbackOptions<TResult> {
  // 0 takes a free port; a provider that redirects only to a registered URL needs that URL's port.
  readonly port: number
  // The loopback addresses to hold the port on: both families for a "localhost" redirect, whichever the browser
  // resolves it to.
  readonly addresses: readonly string[]
  // The Host header the attempt's page or redirect sends, for the bound port.
  readonly host: (port: number) => string
  // The most request-body bytes accepted at once, across all requests.
  readonly maxBufferedBytes: number
  readonly signal: AbortSignal
  readonly answer: (
    request: IncomingMessage,
    body: Buffer
  ) => ILoopbackAnswer<TResult> | Promise<ILoopbackAnswer<TResult>>
}

export interface ILoopback<TResult> {
  readonly port: number
  // Settles with the first answer that carries a result or an error, or as cancelled; the listeners are closed by then.
  readonly result: Promise<TResult>
}

// Resolves once every address listens. A port another program holds on any of them fails it: an unknown listener is a
// conflict, never another sign-in. A family the machine does not have (no IPv6) is one the browser cannot use either.
export const serveLoopback = async <TResult>({
  port,
  addresses,
  host,
  maxBufferedBytes,
  signal,
  answer,
}: ILoopbackOptions<TResult>): Promise<ILoopback<TResult>> => {
  const servers: Server[] = []
  // Every accepted connection, headers or not, and those whose request was read whole, which may finish their reply.
  const sockets = new Set<Socket>()
  const answering = new Set<Socket>()
  let buffered = 0
  let isSettled = false
  let settle = (_error: unknown, _result?: TResult, _isCancelled?: boolean): void => undefined

  // A cancel drops every connection. A final answer drops every connection but those whose request was read whole,
  // which get their reply (409 for the others) and close.
  const closeAll = (isCancelled: boolean): void => {
    for (const server of servers) {
      server.close()
    }

    for (const socket of sockets) {
      if (isCancelled || !answering.has(socket)) {
        socket.destroy()
      }
    }
  }

  const result = new Promise<TResult>((resolve, reject) => {
    settle = (error, value, isCancelled = false) => {
      isSettled = true
      signal.removeEventListener('abort', onAbort)
      closeAll(isCancelled)

      if (error === undefined) {
        resolve(value as TResult)
      } else {
        reject(error)
      }
    }
  })

  // The browser can answer before the page's opener has returned, while nothing awaits the result yet.
  void result.catch(() => undefined)
  const onAbort = (): void => settle(new ToolError('The sign-in was cancelled.', 'ABORTED'), undefined, true)

  const handle = async (request: IncomingMessage, response: ServerResponse, bound: number): Promise<void> => {
    const respond = ({ status, text }: ILoopbackAnswer<TResult>): void => {
      response
        .writeHead(status, {
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'Content-Type': 'text/plain; charset=utf-8',
          Connection: 'close',
        })
        .end(text ?? '')
    }

    if (request.headers.host !== host(bound) || request.url?.startsWith('/') !== true) {
      request.resume()
      respond({ status: 421 })

      return
    }

    let size = 0
    const chunks: Buffer[] = []

    try {
      for await (const chunk of request as AsyncIterable<Buffer>) {
        size += chunk.length
        buffered += chunk.length

        if (buffered > maxBufferedBytes) {
          respond({ status: 413 })

          return
        }

        chunks.push(chunk)
      }

      answering.add(request.socket)

      if (isSettled) {
        respond({ status: 409 })

        return
      }

      const answered = await answer(request, Buffer.concat(chunks))
      const isFinal = answered.result !== undefined || answered.error !== undefined

      if (isFinal && isSettled) {
        respond({ status: 409 })

        return
      }

      respond(answered)

      if (isFinal) {
        settle(answered.error, answered.result)
      }
    } finally {
      buffered -= size
    }
  }

  const serve = (bound: () => number): Server =>
    createServer((request, response) => {
      handle(request, response, bound()).catch(() => {
        if (!response.headersSent) {
          response.writeHead(400, { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).end()
        }
      })
    }).on('connection', (socket: Socket) => {
      sockets.add(socket)

      socket.once('close', () => {
        sockets.delete(socket)
        answering.delete(socket)
      })
    })

  if (signal.aborted) {
    throw new ToolError('The sign-in was cancelled.', 'ABORTED')
  }

  let bound = port

  try {
    for (const address of addresses) {
      const server = serve(() => bound)

      if (await listen(server, bound, address)) {
        servers.push(server)
        bound = (server.address() as AddressInfo).port
      }
    }
  } catch (error) {
    closeAll(true)
    throw error
  }

  if (servers.length === 0) {
    throw new PublicToolError(
      `None of the loopback addresses ${addresses.join(', ')} is available on this machine.`,
      'CONNECTION_ERROR'
    )
  }

  // An abort during the binds fired before anyone listened for it.
  if (signal.aborted) {
    closeAll(true)
    throw new ToolError('The sign-in was cancelled.', 'ABORTED')
  }

  signal.addEventListener('abort', onAbort, { once: true })

  return { port: bound, result }
}

// Opens the attempt's page once its listeners are up and waits for their result. A page that fails to open closes the
// listeners (through `stop`, a signal of theirs) before the failure goes on.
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

// Text a page shows, safe inside HTML text and attribute values.
export const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/gu, (character) => `&#${character.charCodeAt(0)};`)

// True once listening; false for an address family this machine does not have.
const listen = (server: Server, port: number, address: string): Promise<boolean> =>
  new Promise((resolve, reject) => {
    server.once('error', (error) => {
      if (hasErrorCode(error, 'EADDRNOTAVAIL') || hasErrorCode(error, 'EAFNOSUPPORT')) {
        resolve(false)

        return
      }

      reject(
        new PublicToolError(`Cannot listen on ${address} port ${port}: ${error.message}`, 'CONNECTION_ERROR', {
          cause: error,
        })
      )
    })

    server.listen(port, address, () => resolve(true))
  })
