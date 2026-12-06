import { createServer } from 'node:http';
import { errorMessage, ToolError } from './errors.js';
import { runSubprocess } from './subprocess.js';
// How long a person has to finish a sign-in in the browser. Carried over unchanged from the code this was extracted
// from; no measurement is recorded behind it.
export const LOGIN_TIMEOUT_MS = 10 * 60_000;
export const BROWSER_COMMAND = process.platform === 'darwin' ? 'open' : 'xdg-open';
// How long the browser command has to hand the URL to a browser. Carried over unchanged from the code this was
// extracted from; no measurement is recorded behind it.
const BROWSER_OPEN_TIMEOUT_MS = 10_000;
const LOOPBACK_HOST = '127.0.0.1';
// Serves the browser side of a login on a loopback port. The listener is up before the browser opens, so the
// browser is never sent to a port nobody serves.
export const runBrowserLogin = ({ label, port, startUrl, handle, progress, opened, signal, }) => new Promise((resolve, reject) => {
    // The abort listener below hears only a later abort.
    if (signal.aborted) {
        reject(abortedError(label));
        return;
    }
    const server = createServer((request, response) => {
        // Wrapped so a handler that throws synchronously still ends the login.
        Promise.resolve()
            .then(() => handle(request, response, origin()))
            .then((result) => {
            if (result !== undefined) {
                finish(undefined, result);
            }
        }, finish);
    });
    const origin = () => `http://${LOOPBACK_HOST}:${server.address().port}`;
    const timer = setTimeout(() => finish(new ToolError(`Timed out waiting for the ${label} in the browser`, 'TIMEOUT')), LOGIN_TIMEOUT_MS);
    const onAbort = () => finish(abortedError(label));
    const finish = (error, result) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        server.close();
        server.closeAllConnections();
        if (result === undefined) {
            reject(error);
        }
        else {
            resolve(result);
        }
    };
    signal.addEventListener('abort', onAbort);
    server.on('error', (error) => finish(new ToolError(`Cannot listen on ${LOOPBACK_HOST} for the ${label}: ${error.message}`, 'CONNECTION_ERROR', {
        cause: error,
    })));
    server.listen(port, LOOPBACK_HOST, () => {
        const url = startUrl(origin());
        progress(`Waiting for the ${label} in the browser: ${url}`);
        runSubprocess({
            command: BROWSER_COMMAND,
            args: [url],
            timeoutMs: BROWSER_OPEN_TIMEOUT_MS,
            label: BROWSER_COMMAND,
            signal,
        }).then(({ exitCode }) => {
            if (exitCode !== 0) {
                finish(noBrowserError(label, `${BROWSER_COMMAND} exited with code ${exitCode}`));
                return;
            }
            opened();
        }, (error) => {
            // An abort already ended the login through its own listener.
            if (!signal.aborted) {
                finish(noBrowserError(label, errorMessage(error), error));
            }
        });
    });
});
const abortedError = (label) => new ToolError(`The ${label} was aborted`, 'ABORTED');
const noBrowserError = (label, detail, cause) => new ToolError(`The ${label} needs a desktop browser on this machine, because the browser returns to a callback on this ` +
    `machine's loopback address. No browser could be opened (${detail}).`, 'INTERNAL_ERROR', { cause });
