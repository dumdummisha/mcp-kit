import { stat } from 'node:fs/promises';
import { hasErrorCode } from './errors.js';
// The stats of an optional path, or undefined when nothing is there; any other failure is thrown.
export const statIfPresent = (path) => stat(path).catch((error) => {
    if (hasErrorCode(error, 'ENOENT')) {
        return undefined;
    }
    throw error;
});
