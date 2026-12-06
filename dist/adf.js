import { Parser } from 'extended-markdown-adf-parser';
import { ToolError } from './errors.js';
const ADF_INLINE_NODE_TYPES = new Set([
    'text',
    'hardBreak',
    'mention',
    'emoji',
    'inlineCard',
    'date',
    'status',
    'mediaInline',
]);
// ADF allows the code mark to share a text node only with these marks.
const ADF_MARKS_COMBINABLE_WITH_CODE = new Set(['code', 'link']);
const ADF_TABLE_CELL_TYPES = new Set(['tableCell', 'tableHeader']);
// A text with a date after a space: the patched parser keeps the space, the unpatched one drops it.
const DATE_PATCH_PROBE = 'on 2024-01-02';
const DATE_PATCH_PROBE_TEXT = 'on ';
let checkedParser = null;
export const markdownToAdf = (markdown) => {
    const document = adfParser().markdownToAdf(markdown);
    return { ...document, content: document.content.map(normalizeAdfNode) };
};
export const adfToMarkdown = (adf) => adfParser().adfToMarkdown(adf);
const adfParser = () => {
    if (checkedParser === null) {
        const parser = new Parser();
        assertDatePatch(parser);
        checkedParser = parser;
    }
    return checkedParser;
};
const assertDatePatch = (parser) => {
    const document = parser.markdownToAdf(DATE_PATCH_PROBE);
    const [first] = document.content[0]?.content ?? [];
    if (first?.type !== 'text' || first.text !== DATE_PATCH_PROBE_TEXT) {
        throw new ToolError('extended-markdown-adf-parser runs without the kit patch, so it would drop the character before a date. Add ' +
            "@dumdummisha/mcp-kit's patches/extended-markdown-adf-parser@2.4.0.patch to pnpm's patchedDependencies.", 'INTERNAL_ERROR');
    }
};
// Inline code inside bold or italic (a code mark combined with other marks), and table cells holding inline nodes
// directly instead of block nodes: the parser emits both, and Jira rejects them with 400 INVALID_INPUT.
const normalizeAdfNode = (node) => {
    const hasCodeMark = node.marks?.some((mark) => mark.type === 'code') === true;
    const marks = hasCodeMark ? node.marks?.filter((mark) => ADF_MARKS_COMBINABLE_WITH_CODE.has(mark.type)) : node.marks;
    const content = node.content?.map(normalizeAdfNode);
    const isTableCell = ADF_TABLE_CELL_TYPES.has(node.type);
    return {
        ...node,
        ...(marks === undefined ? {} : { marks }),
        ...(content === undefined ? {} : { content: isTableCell ? wrapInlineRuns(content) : content }),
    };
};
const wrapInlineRuns = (content) => {
    const blocks = [];
    let inlineRun = [];
    for (const node of content) {
        if (ADF_INLINE_NODE_TYPES.has(node.type)) {
            inlineRun.push(node);
            continue;
        }
        if (inlineRun.length > 0) {
            blocks.push({ type: 'paragraph', content: inlineRun });
            inlineRun = [];
        }
        blocks.push(node);
    }
    if (inlineRun.length > 0) {
        blocks.push({ type: 'paragraph', content: inlineRun });
    }
    return blocks.length === 0 ? [{ type: 'paragraph', content: [] }] : blocks;
};
