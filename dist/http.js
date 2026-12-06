import { errorMessage, ToolError } from './errors.js';
const STATUS_ERROR_CODES = {
    401: 'AUTH_INVALID',
    403: 'FORBIDDEN',
    404: 'NOT_FOUND',
    429: 'RATE_LIMITED',
};
// A request that has not answered by the deadline, or whose caller aborted it, fails with its own ToolError instead of
// the fetch's DOMException. `read` consumes the response, its body and any error body included, under the same
// deadline and interpretation; whatever else it throws (an API's own error) passes through unchanged.
export const fetchWithDeadline = async (url, init, { label, timeoutMs, signal }, read) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    let response;
    try {
        response = await fetch(url, {
            ...init,
            signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
        });
    }
    catch (error) {
        throw (cancellationError(label, error) ??
            new ToolError(`${label} could not connect: ${errorMessage(error)}`, 'CONNECTION_ERROR', { cause: error }));
    }
    try {
        return await read(response);
    }
    catch (error) {
        throw cancellationError(label, error) ?? error;
    }
};
export const statusErrorCode = (status) => STATUS_ERROR_CODES[status] ?? 'EXTERNAL_API_ERROR';
// An error body that is not JSON reads as undefined, so the status alone describes the error. A deadline or abort
// while the body is read still throws, for fetchWithDeadline to map.
export const readErrorJson = async (response) => {
    try {
        return await response.json();
    }
    catch (error) {
        if (error instanceof SyntaxError) {
            return undefined;
        }
        throw error;
    }
};
const cancellationError = (label, error) => {
    if (error instanceof Error && error.name === 'TimeoutError') {
        return new ToolError(`${label} timed out.`, 'TIMEOUT', { cause: error });
    }
    if (error instanceof Error && error.name === 'AbortError') {
        return new ToolError(`${label} was cancelled.`, 'ABORTED', { cause: error });
    }
    return undefined;
};
