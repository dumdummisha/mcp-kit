const LINE_BREAK = /\r\n|\r|\n/gu

// A pipe with an even run of backslashes before it (none included) would end the cell, since GFM reads a backslash
// before a backslash or a pipe as an escape; one more backslash makes it text. A pipe already escaped stays as it is.
// One pass that counts the run, so a long run of backslashes costs linear time, not a rescan from each of them.
const escapePipes = (value: string): string => {
  let escaped = ''
  let backslashes = 0

  for (const character of value) {
    if (character === '|' && backslashes % 2 === 0) {
      escaped += '\\'
    }

    backslashes = character === '\\' ? backslashes + 1 : 0
    escaped += character
  }

  return escaped
}

// A row holds one line, and a cell ends only at its own pipe, whatever the value holds.
const tableCell = (value: string): string => escapePipes(value.replace(LINE_BREAK, ' '))

const tableRow = (cells: string[]): string => `| ${cells.map(tableCell).join(' | ')} |`

export class MarkdownBuilder {
  private readonly lines: string[] = []

  public static readonly create = (): MarkdownBuilder => new MarkdownBuilder()

  public readonly heading = (text: string, level: 1 | 2 | 3 | 4 = 2): this =>
    this.push(`${'#'.repeat(level)} ${text}`, '')

  public readonly field = (label: string, value: string): this => this.push(`**${label}:** ${value}`)

  public readonly text = (content: string): this => this.push(content)

  public readonly blank = (): this => this.push('')

  public readonly separator = (): this => this.push('', '---', '')

  public readonly bullet = (text: string, indent = 0): this => this.push(`${'  '.repeat(indent)}- ${text}`)

  // The fence outruns every backtick run in the content, so no content line can close the block early.
  public readonly codeBlock = (content: string, language = ''): this => {
    const longestRun = (content.match(/`+/gu) ?? []).reduce((longest, run) => Math.max(longest, run.length), 0)
    const fence = '`'.repeat(Math.max(3, longestRun + 1))

    return this.push(`${fence}${language}`, content, fence)
  }

  public readonly italic = (text: string): this => this.push(`_${text}_`)

  public readonly build = (): string => this.lines.join('\n')

  public readonly table = (headers: string[], rows: string[][]): this => {
    this.push(tableRow(headers), `| ${headers.map(() => '---').join(' | ')} |`)

    for (const row of rows) {
      this.push(tableRow(row))
    }

    return this.push('')
  }

  private readonly push = (...lines: string[]): this => {
    this.lines.push(...lines)

    return this
  }
}
