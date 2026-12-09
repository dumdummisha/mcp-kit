import { createServer } from 'node:http'

import { describe, expect, it, onTestFinished } from 'vitest'

import { IPV4_LOOPBACK, serveLoopback } from '../src/loopback.js'
import { boundPort } from '../src/testing/listeners.js'

// An address no machine has on its loopback (TEST-NET-1, RFC 5737), so binding it fails as a missing family does.
const ABSENT_ADDRESS = '192.0.2.1'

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
