import { describe, expect, it } from 'vitest'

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

  it('should fence a code block longer than any backtick run in it, at least three', () => {
    const plain = MarkdownBuilder.create().codeBlock('{}', 'json').build()
    const withFence = MarkdownBuilder.create().codeBlock('a ```` b').build()

    expect(plain).toBe('```json\n{}\n```')
    expect(withFence).toBe('`````\na ```` b\n`````')
  })
})
