import { createServer } from 'node:http';
import { hasErrorCode, PublicToolError, ToolError } from './errors.js';
// The browser side of a sign-in: listeners on loopback for one attempt, one per address, all on the same port. They
// answer only requests whose Host is the authority the attempt gave out, port included, in origin form (a path, never
// an absolute URL), within a budget of request-body bytes accepted at once across requests (a body is held twice for a
// moment while it is joined); everything else is refused without ending the attempt, and nothing a request carried is
// shown or logged. Every answer forbids caching and referrers and closes its connection. Reading a request is bounded by
// Node's documented server defaults (headersTimeout 60 s, requestTimeout 300 s) while the attempt waits; once it has its
// result, every connection is closed (one that sent no headers yet included) but those whose request was read whole, which get 409 without being answered.
export const IPV4_LOOPBACK = '127.0.0.1';
export const IPV6_LOOPBACK = '::1';
// Resolves once every address listens. A port another program holds on any of them fails it: an unknown listener is a
// conflict, never another sign-in. A family the machine does not have (no IPv6) is one the browser cannot use either.
export const serveLoopback = async ({ port, addresses, host, maxBufferedBytes, signal, answer, }) => {
    const servers = [];
    // Every accepted connection, headers or not, and those whose request was read whole, which may finish their reply.
    const sockets = new Set();
    const answering = new Set();
    let buffered = 0;
    let isSettled = false;
    let settle = (_error, _result, _isCancelled) => undefined;
    // A cancel drops every connection. A final answer drops every connection but those whose request was read whole,
    // which get their reply (409 for the others) and close.
    const closeAll = (isCancelled) => {
        for (const server of servers) {
            server.close();
        }
        for (const socket of sockets) {
            if (isCancelled || !answering.has(socket)) {
                socket.destroy();
            }
        }
    };
    const result = new Promise((resolve, reject) => {
        settle = (error, value, isCancelled = false) => {
            isSettled = true;
            signal.removeEventListener('abort', onAbort);
            closeAll(isCancelled);
            if (error === undefined) {
                resolve(value);
            }
            else {
                reject(error);
            }
        };
    });
    // The browser can answer before the page's opener has returned, while nothing awaits the result yet.
    void result.catch(() => undefined);
    const onAbort = () => settle(new ToolError('The sign-in was cancelled.', 'ABORTED'), undefined, true);
    const handle = async (request, response, bound) => {
        const respond = ({ status, text }) => {
            response
                .writeHead(status, {
                'Cache-Control': 'no-store',
                'Referrer-Policy': 'no-referrer',
                'Content-Type': 'text/plain; charset=utf-8',
                Connection: 'close',
            })
                .end(text ?? '');
        };
        if (request.headers.host !== host(bound) || request.url?.startsWith('/') !== true) {
            request.resume();
            respond({ status: 421 });
            return;
        }
        let size = 0;
        const chunks = [];
        try {
            for await (const chunk of request) {
                size += chunk.length;
                buffered += chunk.length;
                if (buffered > maxBufferedBytes) {
                    respond({ status: 413 });
                    return;
                }
                chunks.push(chunk);
            }
            answering.add(request.socket);
            if (isSettled) {
                respond({ status: 409 });
                return;
            }
            const answered = await answer(request, Buffer.concat(chunks));
            const isFinal = answered.result !== undefined || answered.error !== undefined;
            if (isFinal && isSettled) {
                respond({ status: 409 });
                return;
            }
            respond(answered);
            if (isFinal) {
                settle(answered.error, answered.result);
            }
        }
        finally {
            buffered -= size;
        }
    };
    const serve = (bound) => createServer((request, response) => {
        handle(request, response, bound()).catch(() => {
            if (!response.headersSent) {
                response.writeHead(400, { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).end();
            }
        });
    }).on('connection', (socket) => {
        sockets.add(socket);
        socket.once('close', () => {
            sockets.delete(socket);
            answering.delete(socket);
        });
    });
    if (signal.aborted) {
        throw new ToolError('The sign-in was cancelled.', 'ABORTED');
    }
    let bound = port;
    try {
        for (const address of addresses) {
            const server = serve(() => bound);
            if (await listen(server, bound, address)) {
                servers.push(server);
                bound = server.address().port;
            }
        }
    }
    catch (error) {
        closeAll(true);
        throw error;
    }
    if (servers.length === 0) {
        throw new PublicToolError(`None of the loopback addresses ${addresses.join(', ')} is available on this machine.`, 'CONNECTION_ERROR');
    }
    // An abort during the binds fired before anyone listened for it.
    if (signal.aborted) {
        closeAll(true);
        throw new ToolError('The sign-in was cancelled.', 'ABORTED');
    }
    signal.addEventListener('abort', onAbort, { once: true });
    return { port: bound, result };
};
// Opens the attempt's page once its listeners are up and waits for their result. A page that fails to open closes the
// listeners (through `stop`, a signal of theirs) before the failure goes on.
export const openAndWait = async (listener, stop, open) => {
    try {
        await open();
    }
    catch (error) {
        stop.abort();
        await listener.result.catch(() => undefined);
        throw error;
    }
    return listener.result;
};
// Text a page shows, safe inside HTML text and attribute values.
export const escapeHtml = (text) => text.replace(/[&<>"']/gu, (character) => `&#${character.charCodeAt(0)};`);
// True once listening; false for an address family this machine does not have.
const listen = (server, port, address) => new Promise((resolve, reject) => {
    server.once('error', (error) => {
        if (hasErrorCode(error, 'EADDRNOTAVAIL') || hasErrorCode(error, 'EAFNOSUPPORT')) {
            resolve(false);
            return;
        }
        reject(new PublicToolError(`Cannot listen on ${address} port ${port}: ${error.message}`, 'CONNECTION_ERROR', {
            cause: error,
        }));
    });
    server.listen(port, address, () => resolve(true));
});
