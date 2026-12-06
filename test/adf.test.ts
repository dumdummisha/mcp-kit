import { describe, expect, it } from 'vitest'

import { adfToMarkdown, type IAdfNode, markdownToAdf } from '../src/adf.js'

const text = (value: string, ...marks: string[]): IAdfNode =>
  marks.length === 0
    ? { type: 'text', text: value }
    : { type: 'text', text: value, marks: marks.map((type) => ({ type })) }

const paragraph = (...content: IAdfNode[]): IAdfNode => ({ type: 'paragraph', content })

// One single-column table: a header cell "A" and one body cell holding the given block nodes.
const oneCellTable = (...cell: IAdfNode[]): IAdfNode => ({
  type: 'table',
  content: [
    { type: 'tableRow', content: [{ type: 'tableHeader', content: [paragraph(text('A'))] }] },
    { type: 'tableRow', content: [{ type: 'tableCell', content: cell }] },
  ],
})

describe('[adf] Markdown and Atlassian Document Format', () => {
  describe('markdownToAdf', () => {
    it('should turn inline marks and links into marked text nodes', () => {
      // Act
      const document = markdownToAdf('Plain text with **bold**, *italic* and a [link](https://example.com).')

      // Assert
      expect(document).toStrictEqual({
        version: 1,
        type: 'doc',
        content: [
          paragraph(
            text('Plain text with '),
            text('bold', 'strong'),
            text(', '),
            text('italic', 'em'),
            text(' and a '),
            { type: 'text', text: 'link', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] },
            text('.')
          ),
        ],
      })
    })

    // The parser's own date pattern consumed the character before the date; the patch keeps it.
    it('should keep the character before a standalone date', () => {
      // Act
      const document = markdownToAdf('due on 2024-01-02 now')

      // Assert
      expect(document.content).toStrictEqual([
        paragraph(text('due on '), { type: 'date', attrs: { timestamp: '1704153600000' } }, text(' now')),
      ])
    })

    it('should keep only the code mark on inline code inside bold and italic, which Jira rejects otherwise', () => {
      // Act
      const document = markdownToAdf('***`c`***')

      // Assert
      expect(document.content).toStrictEqual([paragraph(text('c', 'code'))])
    })

    it('should wrap the inline nodes of a table cell in a paragraph, which Jira requires', () => {
      // Act
      const document = markdownToAdf('| A |\n| --- |\n| **x** |')

      // Assert
      expect(document.content).toStrictEqual([oneCellTable(paragraph(text('x', 'strong')))])
    })

    it('should give an empty table cell one empty paragraph', () => {
      // Act
      const document = markdownToAdf('| A |\n| --- |\n|  |')

      // Assert
      expect(document.content).toStrictEqual([oneCellTable(paragraph())])
    })

    it('should wrap each inline run around a block node of a table cell in its own paragraph', () => {
      // Act
      const document = markdownToAdf('| A |\n| --- |\n| a<br>b |')

      // Assert
      expect(document.content).toStrictEqual([
        oneCellTable(paragraph(text('a')), paragraph(text('[HTML: <br>]')), paragraph(text('b'))),
      ])
    })
  })

  describe('adfToMarkdown', () => {
    it.for([
      'Plain text with **bold**, *italic* and a [link](https://example.com).',
      '- first\n- second\n\n1. one\n2. two',
      '# Title\n\nBody',
      '```ts\nconst x = 1\n```',
    ])('should give back the markdown it was converted from: %j', (markdown) => {
      // Act
      const roundTrip = adfToMarkdown(markdownToAdf(markdown))

      // Assert
      expect(roundTrip).toBe(markdown)
    })

    it('should write a table with a fixed-width separator row', () => {
      // Act
      const roundTrip = adfToMarkdown(markdownToAdf('| A | B |\n| --- | --- |\n| one | `two` |'))

      // Assert
      expect(roundTrip).toBe('| A | B |\n| -------- | -------- |\n| one | `two` |')
    })

    it('should keep the metadata comments of a date and a mention', () => {
      // Arrange
      const document = {
        type: 'doc' as const,
        version: 1 as const,
        content: [
          paragraph({ type: 'mention', attrs: { id: '557058:ada', text: '@Ada Lovelace' } }, text(' on '), {
            type: 'date',
            attrs: { timestamp: '1795564800000' },
          }),
        ],
      }

      // Act
      const markdown = adfToMarkdown(document)

      // Assert
      expect(markdown).toBe(
        `[@Ada Lovelace](adf://mention/557058:ada)<!-- adf:mention attrs='{"id":"557058:ada","text":"@Ada Lovelace"}' -->` +
          ` on 2026-11-25<!-- adf:date attrs='{"timestamp":"1795564800000"}' -->`
      )
    })
  })
})
