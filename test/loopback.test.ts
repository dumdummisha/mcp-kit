import { createServer, request } from 'node:http'

import { describe, expect, it, onTestFinished } from 'vitest'

import { type ILoopbackAnswer, IPV4_LOOPBACK, serveLoopback } from '../src/loopback.js'
import { boundPort } from '../src/testing/listeners.js'

// An address no machine has on its loopback (TEST-NET-1, RFC 5737), so binding it fails as a missing family does.
const ABSENT_ADDRESS = '192.0.2.1'

interface IDeferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
}

// An answer the test releases, and the sign that the listener has read its request whole and asked for it.
interface IHeldAnswer {
  readonly reached: IDeferred<void>
  readonly answered: IDeferred<ILoopbackAnswer<string>>
}

const deferred = <T>(): IDeferred<T> => {
  let resolve = (_value: T): void => undefined
  const promise = new Promise<T>((settle) => (resolve = settle))

  return { promise, resolve }
}

const holdAnswer = (): IHeldAnswer => ({ reached: deferred(), answered: deferred() })

// One GET to the listener with the Host it answers, resolving with the status.
const get = (port: number, path: string): Promise<number> =>
  new Promise((resolve, reject) => {
    request({ host: IPV4_LOOPBACK, port, path, headers: { host: `${IPV4_LOOPBACK}:${port}` } }, (response) => {
      response.resume()
      resolve(response.statusCode ?? 0)
    })
      .on('error', reject)
      .end()
  })

const options = (signal: AbortSignal, addresses: readonly string[]) => ({
  port: 0,
  addresses,
  host: (port: number) => `${IPV4_LOOPBACK}:${port}`,
  maxBufferedBytes: 0,
  signal,
  answer: () => ({ status: 404 }),
})

describe('[loopback] serveLoopback', () => {
  it('should fail, holding nothing, when the attempt is cancelled while its listeners bind', async () => {
    // Arrange
    const controller = new AbortController()

    // Act - the abort lands after the call began, before its first bind finished
    const serving = serveLoopback<string>(options(controller.signal, [IPV4_LOOPBACK]))
    controller.abort()

    // Assert
    await expect(serving).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it('should refuse to start, opening nothing, when no requested address is available', async () => {
    // Act
    const serving = serveLoopback<string>(options(new AbortController().signal, [ABSENT_ADDRESS]))

    // Assert
    await expect(serving).rejects.toMatchObject({
      code: 'CONNECTION_ERROR',
      message: `None of the loopback addresses ${ABSENT_ADDRESS} is available on this machine.`,
    })
  })

  it('should answer 409 to a request read whole while another answer ended the attempt, keeping the first result', async () => {
    // Arrange - two requests are read whole, each held in its answer, the first to end the attempt
    const first = holdAnswer()
    const second = holdAnswer()
    const controller = new AbortController()
    onTestFinished(() => controller.abort())

    const listener = await serveLoopback<string>({
      ...options(controller.signal, [IPV4_LOOPBACK]),
      answer: (request) => {
        const held = request.url === '/first' ? first : second
        held.reached.resolve()

        return held.answered.promise
      },
    })

    const firstStatus = get(listener.port, '/first')
    await first.reached.promise
    const secondStatus = get(listener.port, '/second')
    await second.reached.promise

    // Act
    first.answered.resolve({ status: 204, result: 'first' })
    await firstStatus
    second.answered.resolve({ status: 204, result: 'second' })

    // Assert
    expect([await firstStatus, await secondStatus, await listener.result]).toStrictEqual([204, 409, 'first'])
  })

  it('should free the fixed port it bound when the cancel came during the bind', async () => {
    // Arrange - a port no one holds now
    const probe = createServer().listen(0, IPV4_LOOPBACK)
    const port = await boundPort(probe)
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    const controller = new AbortController()
    const serving = serveLoopback<string>({ ...options(controller.signal, [IPV4_LOOPBACK]), port })
    controller.abort()
    await serving.catch(() => undefined)

    // Act
    const reuse = createServer().listen(port, IPV4_LOOPBACK)
    onTestFinished(() => new Promise<void>((resolve) => reuse.close(() => resolve())))

    // Assert
    expect(await boundPort(reuse)).toBe(port)
  })
})
