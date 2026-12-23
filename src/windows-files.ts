// Replacing a file by rename on Windows as rename(2) does on POSIX. Node's rename calls MoveFileExW, which refuses
// (ERROR_ACCESS_DENIED, reported as EPERM) while any handle holds the replaced file open, so a reader in another server
// would make a write fail. A rename with POSIX semantics (SetFileInformationByHandle with FileRenameInfoEx, Windows 10
// 1709 and later) moves the name at once: a handle open on the replaced file keeps reading it, and the name already
// gives the new one. It needs every such handle to share deletion, which each handle Node opens does.
import { toNamespacedPath } from 'node:path'

import {
  DELETE,
  errnoOf,
  FILE_FLAG_OPEN_REPARSE_POINT,
  FILE_RENAME_FLAG_POSIX_SEMANTICS,
  FILE_RENAME_FLAG_REPLACE_IF_EXISTS,
  FILE_RENAME_INFO_EX_CLASS,
  FILE_SHARE_DELETE,
  FILE_SHARE_READ,
  FILE_SHARE_WRITE,
  INVALID_HANDLE_VALUE,
  OPEN_EXISTING,
  win32,
} from './win32.js'

// FILE_RENAME_INFO on x64 (winbase.h): the flags in a 4-byte union, the root directory handle at 8 (left NULL, so the
// name is a full path), the name's length in bytes at 16 and the name itself, UTF-16, from 20.
const NAME_LENGTH_OFFSET = 16
const NAME_OFFSET = 20
// sizeof(FILE_RENAME_INFO): the 2-byte name array of the declaration, padded to the struct's 8-byte alignment.
const RENAME_INFO_SIZE = 24

// Moves `from` over `to`, replacing whatever entry `to` names (a link itself, never what it points at), as rename(2).
// Fails with Node's kind of error, carrying the errno and code Node would report.
export const renameReplacing = (from: string, to: string): void => {
  const api = win32()

  const file = api.CreateFileW(
    toNamespacedPath(from),
    DELETE,
    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
    null,
    OPEN_EXISTING,
    FILE_FLAG_OPEN_REPARSE_POINT,
    0
  )

  if (file === INVALID_HANDLE_VALUE) {
    throw renameError(api.GetLastError(), from, to)
  }

  try {
    const name = Buffer.from(toNamespacedPath(to), 'utf16le')
    // The name is followed by a NUL, as the call's documentation asks.
    const info = Buffer.alloc(Math.max(RENAME_INFO_SIZE, NAME_OFFSET + name.length + 2))
    info.writeUInt32LE(FILE_RENAME_FLAG_REPLACE_IF_EXISTS | FILE_RENAME_FLAG_POSIX_SEMANTICS, 0)
    info.writeUInt32LE(name.length, NAME_LENGTH_OFFSET)
    name.copy(info, NAME_OFFSET)

    if (api.SetFileInformationByHandle(file, FILE_RENAME_INFO_EX_CLASS, info, info.length) === 0) {
      throw renameError(api.GetLastError(), from, to)
    }
  } finally {
    api.CloseHandle(file)
  }
}

const renameError = (windowsCode: number, from: string, to: string): NodeJS.ErrnoException => {
  const { errno, code } = errnoOf(windowsCode)

  return Object.assign(new Error(`${code}: rename '${from}' -> '${to}'`), {
    errno,
    code,
    syscall: 'rename',
    path: from,
    dest: to,
  })
}
