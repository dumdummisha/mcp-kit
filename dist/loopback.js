import { createServer } from 'node:http';
import { ToolError } from './errors.js';
// The browser side of a sign-in: one listener on 127.0.0.1 for one attempt. It answers only requests whose Host is the
// authority the attempt gave out, port included, in origin form (a path, never an absolute URL), with a body no larger
// than its bound; everything else is refused without ending the attempt. Every answer forbids caching and referrers.
// Reading a request is bounded by Node's documented server defaults (headersTimeout 60 s, requestTimeout 300 s).
const LOOPBACK_HOST = '127.0.0.1';
// Resolves once listening. A port another program holds fails it: an unknown listener is a conflict, never another
// sign-in.
export const serveLoopback = ({ port, host, maxBodyBytes, signal, answer, }) => new Promise((listening, failedToListen) => {
    let settle = (_error, _result) => undefined;
    const result = new Promise((resolve, reject) => {
        settle = (error, value) => {
            signal.removeEventListener('abort', onAbort);
            server.close();
            server.closeAllConnections();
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
    const server = createServer((request, response) => {
        const respond = ({ status, text }) => {
            response
                .writeHead(status, {
                'Cache-Control': 'no-store',
                'Referrer-Policy': 'no-referrer',
                'Content-Type': 'text/plain; charset=utf-8',
            })
                .end(text ?? '');
        };
        const bound = server.address().port;
        if (request.headers.host !== host(bound) || request.url?.startsWith('/') !== true) {
            respond({ status: 421 });
            request.resume();
            return;
        }
        readBody(request, maxBodyBytes).then(async (body) => {
            if (body === null) {
                respond({ status: 413 });
                return;
            }
            const answered = await answer(request, body);
            respond(answered);
            if (answered.error !== undefined || answered.result !== undefined) {
                settle(answered.error, answered.result);
            }
        }, () => respond({ status: 400 }));
    });
    const onAbort = () => settle(new ToolError('The sign-in was cancelled.', 'ABORTED'));
    if (signal.aborted) {
        failedToListen(new ToolError('The sign-in was cancelled.', 'ABORTED'));
        return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    server.once('error', (error) => {
        signal.removeEventListener('abort', onAbort);
        failedToListen(new ToolError(`Cannot listen on ${LOOPBACK_HOST}:${port}: ${error.message}`, 'CONNECTION_ERROR', {
            cause: error,
        }));
    });
    server.listen(port, LOOPBACK_HOST, () => listening({ port: server.address().port, result }));
});
// Opens the attempt's page once its listener is up and waits for the listener's result. A page that fails to open
// closes the listener (through `stop`, a signal of the listener's) before the failure goes on.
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
// The body whole, or null once it passes the bound (the rest is not read).
const readBody = (request, maxBytes) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
            request.removeAllListeners('data');
            request.pause();
            resolve(null);
            return;
        }
        chunks.push(chunk);
    });
    request.once('end', () => resolve(Buffer.concat(chunks)));
    request.once('error', reject);
});
// Text a page shows, safe inside HTML text and attribute values.
export const escapeHtml = (text) => text.replace(/[&<>"']/gu, (character) => `&#${character.charCodeAt(0)};`);
