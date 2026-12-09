import { type Stats } from 'node:fs'
import { stat } from 'node:fs/promises'
import { posix } from 'node:path'

import { hasErrorCode } from './errors.js'

// A relative path to something inside a package folder, not the folder itself, written the one way
// path.posix.normalize writes it.
export const isPackagePath = (path: string): boolean =>
  path === posix.normalize(path) && !posix.isAbsolute(path) && path !== '.' && path !== '..' && !path.startsWith('../')

// What a read of an optional path gives, or undefined when nothing is there; any other failure is thrown.
export const ifPresent = <TValue>(read: Promise<TValue>): Promise<TValue | undefined> =>
  read.catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT')) {
      return undefined
    }

    throw error
  })

// The stats of an optional path, or undefined when nothing is there; any other failure is thrown.
export const statIfPresent = (path: string): Promise<Stats | undefined> => ifPresent(stat(path))
