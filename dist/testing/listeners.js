import { once } from 'node:events';
import { createServer } from 'node:net';
// Resolves with the port a server bound, once it is listening; a bind error rejects. Takes any server with Node's
// listening event and address(), a ws WebSocketServer included.
export const boundPort = async (server) => {
    await once(server, 'listening');
    const address = server.address();
    if (typeof address !== 'object' || address === null) {
        throw new Error('The server is not listening on a TCP port');
    }
    return address.port;
};
// Accepts connections on 127.0.0.1 and never answers, like a program squatting on a port.
export const listenSilently = async () => {
    const sockets = new Set();
    const server = createServer((socket) => sockets.add(socket));
    server.listen(0, '127.0.0.1');
    const port = await boundPort(server);
    const close = () => new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) {
            socket.destroy();
        }
    });
    return { port, close, connections: () => sockets.size };
};
