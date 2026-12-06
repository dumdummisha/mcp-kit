import { describe, expect, it } from 'vitest'

import { ToolError } from '../src/errors.js'
import {
  LineRedactor,
  PRIVATE_KEY_WITHHELD,
  REDACTED,
  redactError,
  redactText,
  SECRET_PATTERNS,
} from '../src/redaction.js'

const SLACK = `xoxb-${'1'.repeat(12)}-abcdefghij`
const GITHUB = `ghp_${'A'.repeat(36)}`
const KEY_BLOCK = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA', 'qwertyuiop', '-----END RSA PRIVATE KEY-----']
const BOUND = 64

// Feeds the chunks to a redactor in order and returns everything it emitted once the stream ended.
const streamed = (chunks: readonly Buffer[], end: 'eof' | 'abort' = 'eof', bound = BOUND): string => {
  let output = ''

  const redactor = new LineRedactor(bound, (text) => {
    output += text
  })

  for (const chunk of chunks) {
    redactor.push(chunk)
  }

  redactor.end(end)

  return output
}

describe('[redaction] Output redaction - known secret shapes in output', () => {
  it('should redact every repeated match in a line and keep the rest', () => {
    // Act
    const output = redactText(`token ${SLACK} and ${GITHUB}, again ${SLACK}\nclean line\n`, BOUND * 4)

    // Assert
    expect(output).toBe(`token ${REDACTED} and ${REDACTED}, again ${REDACTED}\nclean line\n`)
  })

  it('should match a secret split across chunks and a UTF-8 character split across chunks', () => {
    // Arrange
    const text = Buffer.from(`žluť ${SLACK} end\n`, 'utf8')
    const chunks = [text.subarray(0, 1), text.subarray(1, 12), text.subarray(12)]

    // Act
    const output = streamed(chunks)

    // Assert
    expect(output).toBe(`žluť ${REDACTED} end\n`)
  })

  it('should filter the unterminated last fragment at the end of the stream', () => {
    // Act
    const output = streamed([Buffer.from(`done\nlast ${GITHUB}`)])

    // Assert
    expect(output).toBe(`done\nlast ${REDACTED}`)
  })

  it('should withhold a private key block from BEGIN to END, inline or across lines', () => {
    // Act
    const multiline = streamed([Buffer.from(`before\n${KEY_BLOCK.join('\n')}\nafter\n`)])
    const inline = redactText(`{"key":"${KEY_BLOCK.join('\\n')}","next":"${SLACK}"}`, BOUND * 4)

    // Assert
    expect(multiline).toBe(`before\n${PRIVATE_KEY_WITHHELD}\nafter\n`)
    expect(inline).toBe(`{"key":"${PRIVATE_KEY_WITHHELD}","next":"${REDACTED}"}`)
  })

  it('should close an unfinished private key block with a note at EOF and at a stop', () => {
    // Act
    const atEof = streamed([Buffer.from(`${KEY_BLOCK.slice(0, 2).join('\n')}\n`)])
    const atAbort = streamed([Buffer.from(`${KEY_BLOCK.slice(0, 3).join('\n')}`)], 'abort')

    // Assert
    expect(atEof).toBe(`${PRIVATE_KEY_WITHHELD}\n[private key block not closed before the end of the output]\n`)
    expect(atAbort).toBe(`${PRIVATE_KEY_WITHHELD}\n[private key block not closed before the stop]\n`)
  })

  it('should discard a line past the bound up to its newline, and an unterminated one at the end', () => {
    // Arrange
    const long = `${'x'.repeat(BOUND)} ${SLACK}`

    // Act
    const output = streamed([Buffer.from(`${long.slice(0, 40)}`), Buffer.from(`${long.slice(40)}\nnext\n${long}`)])

    // Assert
    expect(output).toBe(
      `[line longer than ${BOUND} bytes withheld]\nnext\n[line longer than ${BOUND} bytes withheld (unterminated)]`
    )
  })

  it('should withhold the key body after a BEGIN marker on an oversized line, and release it at an END on one', () => {
    // Arrange
    const padding = 'x'.repeat(BOUND)

    const text = [
      `${padding} -----BEGIN PRIVATE KEY-----`,
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
      'qwertyuiopasdfghjkl',
      `${padding} -----END PRIVATE KEY----- ${padding}`,
      'after the block',
      '',
    ].join('\n')

    // Act
    const output = streamed([Buffer.from(text, 'utf8')])

    // Assert
    expect(output.includes('MIIEvQ')).toBe(false)
    expect(output.includes('qwerty')).toBe(false)
    expect(output).toMatch(/after the block\n$/u)
  })

  it('should follow a BEGIN marker split across chunks of a line it is discarding', () => {
    // Arrange
    const line = Buffer.from(`${'x'.repeat(BOUND * 2)}-----BEGIN RSA PRIVATE KEY-----\n`, 'utf8')
    const cut = line.length - 20
    const body = Buffer.from('MIIEowIBAAKCAQEA\nqwertyuiop\n', 'utf8')

    // Act
    const output = streamed([line.subarray(0, BOUND + 1), line.subarray(BOUND + 1, cut), line.subarray(cut), body])

    // Assert
    expect(output.includes('MIIEow')).toBe(false)
    expect(output.includes('qwerty')).toBe(false)
    expect(output).toMatch(/\[private key block not closed before the end of the output\]\n$/u)
  })

  it('should follow a BEGIN marker of any label length split across many chunks of a line it is discarding', () => {
    // Arrange
    const marker = `-----BEGIN ${'LONGLABEL '.repeat(40)}PRIVATE KEY-----`
    const line = Buffer.from(`${'x'.repeat(BOUND * 2)}${marker}\n`, 'utf8')

    const chunks = Array.from({ length: Math.ceil(line.length / 50) }, (_, index) =>
      line.subarray(index * 50, (index + 1) * 50)
    )

    // Act
    const output = streamed([
      ...chunks,
      Buffer.from('MIIEowIBAAKCAQEA\nqwertyuiop\n-----END PRIVATE KEY-----\nafter\n'),
    ])

    // Assert
    expect(output.includes('MIIEow')).toBe(false)
    expect(output.includes('qwerty')).toBe(false)
    expect(output).toMatch(/\nafter\n$/u)
  })

  it('should recognize exactly the private key shape in SECRET_PATTERNS as a BEGIN marker', () => {
    // Arrange
    const guard = SECRET_PATTERNS.find(({ name }) => name === 'private key')?.pattern

    if (guard === undefined) {
      throw new Error('SECRET_PATTERNS has no private key shape')
    }

    const texts = [
      '-----BEGIN PRIVATE KEY-----',
      '------BEGIN PRIVATE KEY-----',
      '----BEGIN PRIVATE KEY-----',
      'x-----BEGIN RSA PRIVATE KEY-----y',
      '-----BEGIN ENCRYPTED PRIVATE KEY-----',
      '-----BEGIN PRIVATE KEY PRIVATE KEY-----',
      '-----BEGIN KEY PRIVATE KEY-----',
      '-----BEGIN  PRIVATE KEY-----',
      '-----BEGIN RSA  PRIVATE KEY-----',
      '-----BEGIN rsa PRIVATE KEY-----',
      '-----BEGIN PRIVATE KEY----',
      '-----BEGIN PRIVATE  KEY-----',
      '-----BEGIN PRIVATEKEY-----',
      '-----BEGIN PUBLIC KEY-----',
      '-----BEGIN XPRIVATE KEY-----',
      '-----BEGIN PRIVATE KEYS-----',
      '-----BEGIN-----BEGIN PRIVATE KEY-----',
      '-----BE-----BEGIN OPENSSH PRIVATE KEY-----',
      '-----BEGIN PRIVATE KEY-----BEGIN PRIVATE KEY-----',
      `-----BEGIN ${'A1 '.repeat(500)}PRIVATE KEY-----`,
    ]

    // Act + Assert
    for (const text of texts) {
      const isWithheld = redactText(`${text}\n`, BOUND * 64).includes(PRIVATE_KEY_WITHHELD)
      expect(isWithheld, text).toBe(guard.test(text))
    }
  })

  it('should filter the message of an error and keep a ToolError code', () => {
    // Arrange
    const toolError = new ToolError(`Failed for ${GITHUB}`, 'VALIDATION_ERROR', { cause: new Error(GITHUB) })
    const typeError = new TypeError(`Headers.append: "Bearer ${GITHUB}\nX" is an invalid header value.`)

    // Act
    const fromTool = redactError(toolError)
    const fromType = redactError(typeError)

    // Assert
    expect(fromTool).toBeInstanceOf(ToolError)
    expect(fromTool).toMatchObject({ code: 'VALIDATION_ERROR', message: `Failed for ${REDACTED}` })
    expect(fromTool.cause).toBe(undefined)
    expect(fromType).not.toBeInstanceOf(ToolError)
    expect(fromType.message).toBe(`Headers.append: "Bearer ${REDACTED}\nX" is an invalid header value.`)
  })
})
