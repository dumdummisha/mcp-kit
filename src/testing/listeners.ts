import { type EventEmitter, once } from 'node:events'
import { type AddressInfo, createServer, type Socket } from 'node:net'

type Listening = EventEmitter & { address(): AddressInfo | string | null }

export interface ISilentListener {
  port: number
  connections: () => number
  close: () => Promise<void>
}

// Resolves with the port a server bound, once it is listening; a bind error rejects. Takes any server with Node's
// listening event and address(), a ws WebSocketServer included.
export const boundPort = async (server: Listening): Promise<number> => {
  await once(server, 'listening')
  const address = server.address()

  if (typeof address !== 'object' || address === null) {
    throw new Error('The server is not listening on a TCP port')
  }

  return address.port
}

// Accepts connections on 127.0.0.1 and never answers, like a program squatting on a port.
export const listenSilently = async (): Promise<ISilentListener> => {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => sockets.add(socket))
  server.listen(0, '127.0.0.1')
  const port = await boundPort(server)

  const close = (): Promise<void> =>
    new Promise((resolve) => {
      server.close(() => resolve())

      for (const socket of sockets) {
        socket.destroy()
      }
    })

  return { port, close, connections: () => sockets.size }
}
