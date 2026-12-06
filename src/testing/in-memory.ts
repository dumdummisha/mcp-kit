import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { type McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'

import { SERVE_OPTIONS } from '../serve.js'

// Registers a teardown to run when the test ends, such as vitest's onTestFinished.
export type CleanupRegistrar = (cleanup: () => Promise<void>) => void

export interface IInMemoryOptions {
  // 'auto' probes with server/discover first, as Claude Code, OpenCode, Codex and Antigravity do; 'legacy' sends only
  // the 2025 initialize handshake.
  mode?: 'auto' | 'legacy'
  // Collects each line the server writes, framed as the SDK frames stdio messages, to measure what it sends.
  sent?: string[]
}

// Serves the server's real factory with the real serving options over an in-memory pair, so the test runs the same
// era negotiation as over stdin and stdout, and connects an SDK client. The teardown, which closes the client before
// the server, is registered before the first wait, so a refused connection still releases both.
export const connectInMemory = async (
  createServer: () => McpServer,
  onCleanup: CleanupRegistrar,
  { mode = 'auto', sent }: IInMemoryOptions = {}
): Promise<Client> => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

  if (sent !== undefined) {
    const send = serverTransport.send.bind(serverTransport)

    serverTransport.send = (message, options) => {
      sent.push(`${JSON.stringify(message)}\n`)

      return send(message, options)
    }
  }

  const handle = serveStdio(createServer, { ...SERVE_OPTIONS, transport: serverTransport })
  const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode } })

  onCleanup(async () => {
    await client.close()
    await handle.close()
  })

  await client.connect(clientTransport)

  return client
}
