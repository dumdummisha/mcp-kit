import { sep } from 'node:path'

// A path as the user reads it: the home folder as ~ and a path under it as ~ and the rest (~/... on POSIX, ~\... on
// Windows), any other path as it is. Only a path value is shown so, before it goes into a text: a text that holds one, an
// error's included, is never rewritten, since only the value says where a path begins and ends.
export const shownPath = (path: string, userHome: string): string => {
  if (path === userHome) {
    return '~'
  }

  return path.startsWith(`${userHome}${sep}`) ? `~${path.slice(userHome.length)}` : path
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

// A size in binary units with one decimal. A size past the largest unit stays in that unit.
export const formatBytes = (bytes: number): string => {
  if (bytes === 0) {
    return '0 B'
  }

  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), BYTE_UNITS.length - 1)

  return `${(bytes / Math.pow(1024, index)).toFixed(1)} ${BYTE_UNITS[index]}`
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

// Fills each {{key}} with its value. One pass with a replacer keeps each value verbatim: no `$&`-style expansion, and no
// placeholder filled inside a value. A placeholder with no value stays as it is.
export const fillTemplate = (template: string, vars: Readonly<Record<string, string>>): string =>
  template.replace(/\{\{(?<key>\w+)\}\}/gu, (placeholder, key: string) => vars[key] ?? placeholder)
