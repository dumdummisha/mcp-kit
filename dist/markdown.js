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
        this.push(`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`);
        for (const row of rows) {
            this.push(`| ${row.join(' | ')} |`);
        }
        return this.push('');
    };
    push = (...lines) => {
        this.lines.push(...lines);
        return this;
    };
}
