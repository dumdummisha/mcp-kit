import { format } from 'node:util'

type LogLevel = 'info' | 'warn' | 'error'

// stderr only: stdout carries the server's MCP messages and nothing else.
export class Logger {
  constructor(private readonly context: string) {}

  public readonly log = (message: string): void => this.emit('info', message)

  public readonly warn = (message: string, trace?: unknown): void => this.emit('warn', message, trace)

  public readonly error = (message: string, trace?: unknown): void => this.emit('error', message, trace)

  private readonly emit = (level: LogLevel, message: string, trace?: unknown): void => {
    const suffix = trace === undefined ? '' : ` ${serializeTrace(trace)}`
    process.stderr.write(`${level.toUpperCase().padEnd(5, ' ')} [${this.context}] ${message}${suffix}\n`)
  }
}

const serializeTrace = (trace: unknown): string => {
  if (trace instanceof Error) {
    return trace.stack ?? `${trace.name}: ${trace.message}`
  }

  if (typeof trace === 'string') {
    return trace
  }

  return format('%o', trace)
}
