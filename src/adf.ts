import { Parser } from 'extended-markdown-adf-parser'

import { ToolError } from './errors.js'

// Markdown to and from the Atlassian Document Format, which Jira and Confluence write and Google Docs tools can borrow
// as an intermediate tree. Its own entry point, so only a server that imports it bundles the parser.
//
// extended-markdown-adf-parser 2.4.0 drops the character before a standalone date ("due on 2024-01-02" gives the text
// "due on" and a date node). The kit ships patches/extended-markdown-adf-parser@2.4.0.patch; a server that imports
// this entry lists that file under pnpm's patchedDependencies, since pnpm applies only the installing project's
// patches. The first conversion refuses a parser without the patch.
export interface IAdfDocument {
  type: 'doc'
  version: 1
  content: IAdfNode[]
}

export interface IAdfNode {
  type: string
  content?: IAdfNode[]
  text?: string
  attrs?: Record<string, unknown>
  marks?: IAdfMark[]
}

export interface IAdfMark {
  type: string
  attrs?: Record<string, unknown>
}

const ADF_INLINE_NODE_TYPES = new Set([
  'text',
  'hardBreak',
  'mention',
  'emoji',
  'inlineCard',
  'date',
  'status',
  'mediaInline',
])

// ADF allows the code mark to share a text node only with these marks.
const ADF_MARKS_COMBINABLE_WITH_CODE = new Set(['code', 'link'])
const ADF_TABLE_CELL_TYPES = new Set(['tableCell', 'tableHeader'])

// A text with a date after a space: the patched parser keeps the space, the unpatched one drops it.
const DATE_PATCH_PROBE = 'on 2024-01-02'
const DATE_PATCH_PROBE_TEXT = 'on '

let checkedParser: Parser | null = null

export const markdownToAdf = (markdown: string): IAdfDocument => {
  const document = adfParser().markdownToAdf(markdown) as IAdfDocument

  return { ...document, content: document.content.map(normalizeAdfNode) }
}

export const adfToMarkdown = (adf: IAdfDocument): string => adfParser().adfToMarkdown(adf)

const adfParser = (): Parser => {
  if (checkedParser === null) {
    const parser = new Parser()
    assertDatePatch(parser)
    checkedParser = parser
  }

  return checkedParser
}

const assertDatePatch = (parser: Parser): void => {
  const document = parser.markdownToAdf(DATE_PATCH_PROBE) as IAdfDocument
  const [first] = document.content[0]?.content ?? []

  if (first?.type !== 'text' || first.text !== DATE_PATCH_PROBE_TEXT) {
    throw new ToolError(
      'extended-markdown-adf-parser runs without the kit patch, so it would drop the character before a date. Add ' +
        "@dumdummisha/mcp-kit's patches/extended-markdown-adf-parser@2.4.0.patch to pnpm's patchedDependencies.",
      'INTERNAL_ERROR'
    )
  }
}

// Inline code inside bold or italic (a code mark combined with other marks), and table cells holding inline nodes
// directly instead of block nodes: the parser emits both, and Jira rejects them with 400 INVALID_INPUT.
const normalizeAdfNode = (node: IAdfNode): IAdfNode => {
  const hasCodeMark = node.marks?.some((mark) => mark.type === 'code') === true
  const marks = hasCodeMark ? node.marks?.filter((mark) => ADF_MARKS_COMBINABLE_WITH_CODE.has(mark.type)) : node.marks
  const content = node.content?.map(normalizeAdfNode)
  const isTableCell = ADF_TABLE_CELL_TYPES.has(node.type)

  return {
    ...node,
    ...(marks === undefined ? {} : { marks }),
    ...(content === undefined ? {} : { content: isTableCell ? wrapInlineRuns(content) : content }),
  }
}

const wrapInlineRuns = (content: IAdfNode[]): IAdfNode[] => {
  const blocks: IAdfNode[] = []
  let inlineRun: IAdfNode[] = []

  for (const node of content) {
    if (ADF_INLINE_NODE_TYPES.has(node.type)) {
      inlineRun.push(node)
      continue
    }

    if (inlineRun.length > 0) {
      blocks.push({ type: 'paragraph', content: inlineRun })
      inlineRun = []
    }

    blocks.push(node)
  }

  if (inlineRun.length > 0) {
    blocks.push({ type: 'paragraph', content: inlineRun })
  }

  return blocks.length === 0 ? [{ type: 'paragraph', content: [] }] : blocks
}
