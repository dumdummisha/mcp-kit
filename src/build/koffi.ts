// What a built server ships of the kit's Win32 binding, Koffi, a native addon no bundle can hold (it loads its .node
// file from beside its own install). A bundle keeps it as an import, which the kit's win32 module evaluates on Windows
// only. A build on Windows copies Koffi's run-time files and the one native package of the building machine into the
// node_modules/ of each bundle folder whose bundles import it; a build on macOS or Linux ships neither, since POSIX never
// loads Koffi.
import { cp, lstat, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, extname, join, relative, sep } from 'node:path'

import { hasErrorCode } from '../errors.js'

export const KIT_NATIVE_PACKAGE = 'koffi'

// Where Koffi's native packages live, one per system and architecture (@koromix/koffi-win32-x64), each installed beside
// Koffi itself, where its loader looks for them.
const NATIVE_SCOPE = '@koromix'

// The parts of Koffi's install that only build it from source or document it: the prebuild selector its install script
// runs (which consumers deny), its C++ sources and vendored headers, and its docs.
const BUILD_ONLY_FILES: ReadonlySet<string> = new Set(['cnoke.cjs'])
const BUILD_ONLY_FOLDERS: ReadonlySet<string> = new Set(['vendor', 'lib', 'doc'])

// Koffi's run-time files: its JavaScript, its package.json (its exports map) and its license.
const RUNTIME_EXTENSIONS: ReadonlySet<string> = new Set(['.js', '.cjs'])

// Whether an import path names the package or one of its subpaths (koffi/indirect), which esbuild leaves external with
// the package.
export const isPackageImport = (path: string, name: string): boolean => path === name || path.startsWith(`${name}/`)

// Removes what an earlier build copied for Koffi into the folder's node_modules/, and nothing else there.
export const removeKoffiCopies = async (folder: string): Promise<void> => {
  const modules = join(folder, 'node_modules')
  await rm(join(modules, KIT_NATIVE_PACKAGE), { recursive: true, force: true })

  for (const name of await entriesOf(join(modules, NATIVE_SCOPE))) {
    if (name.startsWith(`${KIT_NATIVE_PACKAGE}-`)) {
      await rm(join(modules, NATIVE_SCOPE, name), { recursive: true, force: true })
    }
  }
}

// Copies Koffi's run-time files, from the install a bare import of it from `from` resolves to, and its native package
// for `platform` and `arch` into `folder`/node_modules/. Fails when that native package, or the native file it loads,
// is not installed.
export const shipKoffi = async (from: string, folder: string, platform: string, arch: string): Promise<void> => {
  const koffi = dirname(createRequire(join(from, 'package.json')).resolve(KIT_NATIVE_PACKAGE))
  const nativeName = `${KIT_NATIVE_PACKAGE}-${platform}-${arch}`
  const native = join(dirname(koffi), NATIVE_SCOPE, nativeName)

  if ((await nativeFiles(native)).length === 0) {
    throw new Error(
      `The kit's Win32 binding ${KIT_NATIVE_PACKAGE} has no native file in ${NATIVE_SCOPE}/${nativeName} installed ` +
        'beside it, so a bundle that imports it could not load it; install the dependencies with optional ones included'
    )
  }

  await cp(koffi, join(folder, 'node_modules', KIT_NATIVE_PACKAGE), {
    recursive: true,
    dereference: true,
    filter: (source) => isRuntimeFile(koffi, source),
  })

  await cp(native, join(folder, 'node_modules', NATIVE_SCOPE, nativeName), { recursive: true, dereference: true })
}

const isRuntimeFile = async (koffi: string, source: string): Promise<boolean> => {
  const path = relative(koffi, source)

  if (path === '') {
    return true
  }

  if (BUILD_ONLY_FOLDERS.has(path.split(sep)[0] ?? '') || BUILD_ONLY_FILES.has(path)) {
    return false
  }

  if ((await lstat(source)).isDirectory()) {
    return true
  }

  const name = basename(source)

  return RUNTIME_EXTENSIONS.has(extname(name)) || name === 'package.json' || name.startsWith('LICENSE')
}

// The .node files under a native package's folder; none when the folder is missing.
const nativeFiles = async (folder: string): Promise<string[]> => {
  const found: string[] = []

  for (const name of await entriesOf(folder)) {
    const path = join(folder, name)

    if ((await lstat(path)).isDirectory()) {
      found.push(...(await nativeFiles(path)))
    } else if (extname(name) === '.node') {
      found.push(path)
    }
  }

  return found
}

const entriesOf = async (folder: string): Promise<string[]> => {
  try {
    return await readdir(folder)
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) {
      return []
    }

    throw error
  }
}
