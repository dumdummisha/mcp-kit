import { StringDecoder } from 'node:string_decoder'

import { errorMessage, ToolError } from './errors.js'

// Known-shape redaction of tool output: a pure filter over the secret shapes below that reads no store. It hides a
// value only when its shape is one SECRET_PATTERNS knows; it is no proof that arbitrary output holds no secret. A
// private key block is withheld from its BEGIN marker to its END marker.

// The published shapes of vendors' credentials and of private key blocks.
export const SECRET_PATTERNS = [
  // Every Slack xox token type: bot (xoxb), user (xoxp), app configuration (xoxa), refresh (xoxe), and the web
  // client's session token (xoxc) and cookie (xoxd).
  { name: 'Slack token', pattern: /\bxox[a-z]-[\w-]{10,}/u },
  // Slack app-level token, which Socket Mode uses.
  { name: 'Slack app-level token', pattern: /\bxapp-[\w-]{10,}/u },
  // GitHub classic personal (ghp), OAuth (gho), user-to-server (ghu), server-to-server (ghs) and refresh (ghr) tokens.
  { name: 'GitHub token', pattern: /\bgh[opsur]_[A-Za-z0-9]{36,}/u },
  // GitHub fine-grained personal access token.
  { name: 'GitHub fine-grained token', pattern: /\bgithub_pat_\w{22,}/u },
  // AWS access key id, long-term (AKIA) or temporary (ASIA).
  { name: 'AWS access key id', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/u },
  // PEM private key block of any type: RSA, EC, OPENSSH, ENCRYPTED or a bare PKCS #8 key.
  { name: 'private key', pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/u },
  // Anthropic API key; listed before OpenAI's, whose sk- prefix it shares, so the more specific name is reported.
  { name: 'Anthropic API key', pattern: /\bsk-ant-[\w-]{20,}/u },
  // OpenAI API key: legacy sk-, project sk-proj- and service account sk-svcacct- keys.
  { name: 'OpenAI API key', pattern: /\bsk-[\w-]{20,}/u },
  // Google API key.
  { name: 'Google API key', pattern: /\bAIza[\w-]{35}/u },
  // Google OAuth access token.
  { name: 'Google OAuth access token', pattern: /\bya29\.[\w-]{20,}/u },
  // JSON Web Token: three base64url segments, the header's {" encoded as eyJ.
  { name: 'JSON Web Token', pattern: /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/u },
] as const

export const REDACTED = '[redacted]'
export const PRIVATE_KEY_WITHHELD = '[private key withheld]'

// A private key marker has five dashes, its keyword, a space, label words each followed by one space, ending in
// PRIVATE, then KEY and five dashes: the private key shape in SECRET_PATTERNS for BEGIN, and its END counterpart.
const MARKER_DASHES = 5
const LABEL_CHARACTER = /^[A-Z0-9]$/u
const PRIVATE_WORD = 'PRIVATE'
const KEY_WORD = 'KEY'

type MarkerKeyword = 'BEGIN' | 'END'

// Recognizes -----<keyword> (?:[A-Z0-9]+ )*PRIVATE KEY----- one character at a time, in constant state whatever the
// length of the line or of the label, the way a search with that pattern finds it: a candidate starts at the last five
// of a run of dashes followed by the keyword, and a character that breaks it starts the next candidate when it is a
// dash. Its state is a few counters, so a line it only follows (one being discarded) needs no buffered text.
class MarkerScanner {
  private phase: 'dashes' | 'keyword' | 'label' | 'closing' = 'dashes'
  private dashes = 0
  private matched = 0
  private wordLength = 0
  private privateLength = 0
  private keyLength = 0
  private isAfterPrivate = false

  // Feeds one character of a line; returns the length of the marker it completes, or 0.
  public feed(char: string, keyword: MarkerKeyword): number {
    switch (this.phase) {
      case 'dashes': {
        if (char === '-') {
          this.dashes += 1

          return 0
        }

        if (this.dashes >= MARKER_DASHES && char === keyword[0]) {
          this.phase = 'keyword'
          this.matched = MARKER_DASHES + 1

          return 0
        }

        break
      }
      case 'keyword': {
        if (char === `${keyword} `[this.matched - MARKER_DASHES]) {
          this.matched += 1

          if (this.matched === MARKER_DASHES + keyword.length + 1) {
            this.phase = 'label'
            this.startWord(false)
          }

          return 0
        }

        break
      }
      case 'label': {
        if (LABEL_CHARACTER.test(char)) {
          this.privateLength += this.privateLength === this.wordLength && PRIVATE_WORD[this.wordLength] === char ? 1 : 0
          this.keyLength += this.keyLength === this.wordLength && KEY_WORD[this.wordLength] === char ? 1 : 0
          this.wordLength += 1
          this.matched += 1

          return 0
        }

        if (char === ' ' && this.wordLength > 0) {
          this.matched += 1
          this.startWord(this.isWord(this.privateLength, PRIVATE_WORD))

          return 0
        }

        if (char === '-' && this.isAfterPrivate && this.isWord(this.keyLength, KEY_WORD)) {
          this.phase = 'closing'
          this.dashes = 1
          this.matched += 1

          return 0
        }

        break
      }
      case 'closing': {
        if (char === '-') {
          this.dashes += 1
          this.matched += 1

          if (this.dashes < MARKER_DASHES) {
            return 0
          }

          const length = this.matched
          this.restart('')

          return length
        }

        break
      }
    }

    this.restart(char)

    return 0
  }

  // A new line: no candidate carries over a newline.
  public reset(): void {
    this.restart('')
  }

  private isWord(spelled: number, word: string): boolean {
    return spelled === word.length && this.wordLength === word.length
  }

  private startWord(isAfterPrivate: boolean): void {
    this.wordLength = 0
    this.privateLength = 0
    this.keyLength = 0
    this.isAfterPrivate = isAfterPrivate
  }

  private restart(char: string): void {
    this.phase = 'dashes'
    this.dashes = char === '-' ? 1 : 0
  }
}

// Every shape but the private key marker, which the block handling owns, matched everywhere in a line.
const VALUE_SHAPES = SECRET_PATTERNS.filter(({ name }) => name !== 'private key').map(
  ({ pattern }) => new RegExp(pattern.source, 'gu')
)

const redactShapes = (text: string): string =>
  VALUE_SHAPES.reduce((redacted, pattern) => redacted.replace(pattern, REDACTED), text)

export type StreamEnd = 'eof' | 'abort'

// A stream filter that sees whole lines: bytes are decoded as UTF-8 across chunk boundaries and held until a newline,
// so a secret split between two writes is matched whole. A line longer than maxLineBytes is withheld and replaced by
// a note; one still growing past it is discarded up to its newline, which bounds what is held. A withheld line still
// moves the private key state, through the same marker scanner across all of its chunks: a BEGIN marker in it
// withholds the lines after it, an END marker releases them. At the end the unterminated last fragment is filtered
// too, and a private key block still open is closed with a note.
export class LineRedactor {
  private readonly decoder = new StringDecoder('utf8')
  private readonly marker = new MarkerScanner()
  private pending = ''
  private isDiscarding = false
  private isInPrivateKey = false

  constructor(
    private readonly maxLineBytes: number,
    private readonly emit: (text: string) => void
  ) {}

  public push(chunk: Buffer): void {
    this.take(this.decoder.write(chunk))
  }

  public end(reason: StreamEnd): void {
    this.take(this.decoder.end())

    if (this.isDiscarding) {
      this.emit(this.discardNote(false))
    } else if (this.pending !== '') {
      this.marker.reset()
      this.emit(this.filterLine(this.pending))
    }

    if (this.isInPrivateKey) {
      this.emit(`[private key block not closed before ${reason === 'eof' ? 'the end of the output' : 'the stop'}]\n`)
    }

    this.pending = ''
    this.isDiscarding = false
    this.isInPrivateKey = false
    this.marker.reset()
  }

  private take(text: string): void {
    let rest = text

    for (let newline = rest.indexOf('\n'); newline !== -1; newline = rest.indexOf('\n')) {
      const line = rest.slice(0, newline)
      rest = rest.slice(newline + 1)

      if (this.isDiscarding) {
        this.followMarkers(line)
        this.isDiscarding = false
        this.emit(this.discardNote(true))
        continue
      }

      const whole = this.pending + line
      this.pending = ''
      this.marker.reset()

      if (Buffer.byteLength(whole) > this.maxLineBytes) {
        this.followMarkers(whole)
        this.emit(this.discardNote(true))
        continue
      }

      const wasInPrivateKey = this.isInPrivateKey
      const filtered = this.filterLine(whole)

      // A line wholly inside a private key block, its END marker included, leaves nothing, not even its newline.
      if (!(wasInPrivateKey && filtered === '')) {
        this.emit(`${filtered}\n`)
      }
    }

    if (this.isDiscarding) {
      this.followMarkers(rest)

      return
    }

    this.pending += rest

    if (Buffer.byteLength(this.pending) > this.maxLineBytes) {
      this.isDiscarding = true
      this.marker.reset()
      this.followMarkers(this.pending)
      this.pending = ''
    }
  }

  private keyword(): MarkerKeyword {
    return this.isInPrivateKey ? 'END' : 'BEGIN'
  }

  // Follows the BEGIN and END markers in part of a line as filterLine does, producing nothing.
  private followMarkers(text: string): void {
    for (const char of text) {
      if (this.marker.feed(char, this.keyword()) > 0) {
        this.isInPrivateKey = !this.isInPrivateKey
      }
    }
  }

  private discardNote(isComplete: boolean): string {
    return `[line longer than ${this.maxLineBytes} bytes withheld${isComplete ? '' : ' (unterminated)'}]${isComplete ? '\n' : ''}`
  }

  // One line without its newline, from a reset scanner: inside a private key block it is withheld up to the block's
  // END marker; elsewhere a block opened in it is withheld from its BEGIN marker, and every other known shape is
  // redacted.
  private filterLine(line: string): string {
    let output = ''
    let start = 0

    for (let index = 0; index < line.length; index += 1) {
      const length = this.marker.feed(line[index] ?? '', this.keyword())

      if (length === 0) {
        continue
      }

      if (!this.isInPrivateKey) {
        output += `${redactShapes(line.slice(start, index + 1 - length))}${PRIVATE_KEY_WITHHELD}`
      }

      this.isInPrivateKey = !this.isInPrivateKey
      start = index + 1
    }

    return this.isInPrivateKey ? output : output + redactShapes(line.slice(start))
  }
}

// A whole text through the same filter: labels, progress, validation and error messages.
export const redactText = (text: string, maxLineBytes: number): string => {
  let output = ''

  const redactor = new LineRedactor(maxLineBytes, (part) => {
    output += part
  })

  redactor.push(Buffer.from(text, 'utf8'))
  redactor.end('eof')

  return output
}

// An error leaving a tool whose output is filtered, its message through the same filter: the model gets an error's
// message verbatim, and a message can quote a raw value (a spawn argument, a header). A ToolError keeps its code; any
// other error becomes a plain Error. The cause is dropped, since it holds the unfiltered text. The message is whole in
// memory, so its own length bounds a line.
export const redactError = (error: unknown): Error => {
  const message = errorMessage(error)
  const redacted = redactText(message, Buffer.byteLength(message)).trimEnd()

  return error instanceof ToolError ? new ToolError(redacted, error.code) : new Error(redacted)
}
