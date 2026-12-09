import { stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { hasErrorCode } from './errors.js';
// A relative path to something inside a package folder, not the folder itself, written the one way
// path.posix.normalize writes it.
export const isPackagePath = (path) => path === posix.normalize(path) && !posix.isAbsolute(path) && path !== '.' && path !== '..' && !path.startsWith('../');
// What a read of an optional path gives, or undefined when nothing is there; any other failure is thrown.
export const ifPresent = (read) => read.catch((error) => {
    if (hasErrorCode(error, 'ENOENT')) {
        return undefined;
    }
    throw error;
});
// The stats of an optional path, or undefined when nothing is there; any other failure is thrown.
export const statIfPresent = (path) => ifPresent(stat(path));
