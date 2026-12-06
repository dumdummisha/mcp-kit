import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { SERVE_OPTIONS } from '../serve.js';
// Serves the server's real factory with the real serving options over an in-memory pair, so the test runs the same
// era negotiation as over stdin and stdout, and connects an SDK client. The teardown, which closes the client before
// the server, is registered before the first wait, so a refused connection still releases both.
export const connectInMemory = async (createServer, onCleanup, { mode = 'auto', sent } = {}) => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    if (sent !== undefined) {
        const send = serverTransport.send.bind(serverTransport);
        serverTransport.send = (message, options) => {
            sent.push(`${JSON.stringify(message)}\n`);
            return send(message, options);
        };
    }
    const handle = serveStdio(createServer, { ...SERVE_OPTIONS, transport: serverTransport });
    const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode } });
    onCleanup(async () => {
        await client.close();
        await handle.close();
    });
    await client.connect(clientTransport);
    return client;
};
