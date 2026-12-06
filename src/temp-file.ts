import { randomUUID } from 'node:crypto'
import { existsSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { errorMessage } from './errors.js'
import { Logger } from './logger.js'

const logger = new Logger('TempFile')

// A fresh path in the system's temporary folder; nothing is created there.
export const tempPath = (prefix: string, extension = ''): string =>
  join(tmpdir(), `${prefix}-${randomUUID()}${extension}`)

export const hasContent = (path: string): boolean => existsSync(path) && statSync(path).size > 0

// Removes a temporary file or folder, if it is there. A failure is logged, not thrown: it runs in cleanup, where the
// result the caller already has matters more than a leftover file.
export const removeTempPath = (path: string): void => {
  try {
    rmSync(path, { recursive: true, force: true })
  } catch (error) {
    logger.warn(`Failed to delete temp path "${path}": ${errorMessage(error)}`)
  }
}
