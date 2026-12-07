const LINE_BREAK = /\r\n|\r|\n/gu;
// A pipe with an even run of backslashes before it (none included) would end the cell, since GFM reads a backslash
// before a backslash or a pipe as an escape; one more backslash makes it text. A pipe already escaped stays as it is.
// One pass that counts the run, so a long run of backslashes costs linear time, not a rescan from each of them.
const escapePipes = (value) => {
    let escaped = '';
    let backslashes = 0;
    for (const character of value) {
        if (character === '|' && backslashes % 2 === 0) {
            escaped += '\\';
        }
        backslashes = character === '\\' ? backslashes + 1 : 0;
        escaped += character;
    }
    return escaped;
};
// A row holds one line, and a cell ends only at its own pipe, whatever the value holds.
const tableCell = (value) => escapePipes(value.replace(LINE_BREAK, ' '));
const tableRow = (cells) => `| ${cells.map(tableCell).join(' | ')} |`;
export class MarkdownBuilder {
    lines = [];
    static create = () => new MarkdownBuilder();
    heading = (text, level = 2) => this.push(`${'#'.repeat(level)} ${text}`, '');
    field = (label, value) => this.push(`**${label}:** ${value}`);
    text = (content) => this.push(content);
    blank = () => this.push('');
    separator = () => this.push('', '---', '');
    bullet = (text, indent = 0) => this.push(`${'  '.repeat(indent)}- ${text}`);
    // The fence outruns every backtick run in the content, so no content line can close the block early.
    codeBlock = (content, language = '') => {
        const longestRun = (content.match(/`+/gu) ?? []).reduce((longest, run) => Math.max(longest, run.length), 0);
        const fence = '`'.repeat(Math.max(3, longestRun + 1));
        return this.push(`${fence}${language}`, content, fence);
    };
    italic = (text) => this.push(`_${text}_`);
    build = () => this.lines.join('\n');
    table = (headers, rows) => {
        this.push(tableRow(headers), `| ${headers.map(() => '---').join(' | ')} |`);
        for (const row of rows) {
            this.push(tableRow(row));
        }
        return this.push('');
    };
    push = (...lines) => {
        this.lines.push(...lines);
        return this;
    };
}
