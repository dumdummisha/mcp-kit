import { describe, expect, it } from 'vitest'

import { markdownToAdf } from '../src/adf.js'
import { MarkdownBuilder } from '../src/markdown.js'

describe('[markdown] MarkdownBuilder', () => {
  it('should build headings, fields, text, bullets, italics, separators and tables line by line', () => {
    const text = MarkdownBuilder.create()
      .heading('Meeting', 1)
      .field('Date', '2026-12-06')
      .text('Body')
      .blank()
      .bullet('one')
      .bullet('nested', 1)
      .italic('note')
      .separator()
      .table(['A', 'B'], [['1', '2']])
      .build()

    expect(text).toBe(
      [
        '# Meeting',
        '',
        '**Date:** 2026-12-06',
        'Body',
        '',
        '- one',
        '  - nested',
        '_note_',
        '',
        '---',
        '',
        '| A | B |',
        '| --- | --- |',
        '| 1 | 2 |',
        '',
      ].join('\n')
    )
  })

  it('should keep each cell in its column and each row on one line, whatever the values hold', () => {
    const text = MarkdownBuilder.create()
      .table(
        ['a|b', 'line\none'],
        [
          ['x | y', 'one\r\ntwo\rthree'],
          ['kept \\| escape', 'trailing \\\\| backslash'],
        ]
      )
      .build()

    expect(text).toBe(
      [
        '| a\\|b | line one |',
        '| --- | --- |',
        '| x \\| y | one two three |',
        '| kept \\| escape | trailing \\\\\\| backslash |',
        '',
      ].join('\n')
    )
  })

  it('should give a GFM parser the cells it was given', () => {
    const text = MarkdownBuilder.create()
      .table(['Name', 'Note'], [['a | b', 'c \\\\| d\ne']])
      .build()

    const [table] = markdownToAdf(text).content
    const cells = table?.content?.[1]?.content?.map((cell) => cell.content?.[0]?.content?.map((node) => node.text))

    expect(cells).toStrictEqual([['a | b'], ['c \\| d e']])
  })

  it('should fence a code block longer than any backtick run in it, at least three', () => {
    const plain = MarkdownBuilder.create().codeBlock('{}', 'json').build()
    const withFence = MarkdownBuilder.create().codeBlock('a ```` b').build()

    expect(plain).toBe('```json\n{}\n```')
    expect(withFence).toBe('`````\na ```` b\n`````')
  })
})
