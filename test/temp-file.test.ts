import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { describe, expect, it, onTestFinished } from 'vitest'

import { hasContent, removeTempPath, tempPath } from '../src/temp-file.js'

describe('[temp-file] temporary paths', () => {
  it('should give a fresh path in the temporary folder each time, creating nothing', () => {
    // Act
    const first = tempPath('render', '.pdf')
    const second = tempPath('render', '.pdf')

    // Assert
    expect({ folder: dirname(first), isFresh: first !== second, hasContent: hasContent(first) }).toStrictEqual({
      folder: tmpdir(),
      isFresh: true,
      hasContent: false,
    })

    expect(basename(first)).toMatch(/^render-[0-9a-f-]{36}\.pdf$/u)
  })

  it('should tell an empty file from one with content, and remove a folder with what it holds', async () => {
    // Arrange
    const folder = tempPath('folder')
    onTestFinished(async () => removeTempPath(folder))
    await mkdir(folder)
    await writeFile(join(folder, 'empty'), '')
    await writeFile(join(folder, 'full'), 'x')
    const contents = { empty: hasContent(join(folder, 'empty')), full: hasContent(join(folder, 'full')) }

    // Act
    removeTempPath(folder)

    // Assert
    expect({ contents, isRemoved: !hasContent(join(folder, 'full')) }).toStrictEqual({
      contents: { empty: false, full: true },
      isRemoved: true,
    })
  })
})
