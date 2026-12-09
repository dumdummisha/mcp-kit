// What kind of failure a tool met, for the server's own code and for the model, which gets it beside the message.
export const ERROR_CODES = [
  'AUTH_MISSING',
  'AUTH_INVALID',
  'AUTH_EXPIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'RATE_LIMITED',
  'VALIDATION_ERROR',
  'CONNECTION_ERROR',
  'TIMEOUT',
  'ABORTED',
  'EXTERNAL_API_ERROR',
  'INTERNAL_ERROR',
] as const

export type ErrorCode = (typeof ERROR_CODES)[number]

// An expected failure of a tool, with a message the model can act on. `fitted` turns one thrown from a handler into an
// error result carrying the message and the code.
export class ToolError extends Error {
  constructor(
    message: string,
    public readonly code: ErrorCode,
    options?: { cause?: unknown }
  ) {
    super(message, options)
    this.name = 'ToolError'
  }
}

// A ToolError whose message its writer keeps public: no value a person pasted, no credential, and no text a provider or a
// program returned. A sign-in records and shows such a message as written; any other failure only by its code.
export class PublicToolError extends ToolError {
  constructor(message: string, code: ErrorCode, options?: { cause?: unknown }) {
    super(message, code, options)
    this.name = 'PublicToolError'
  }
}

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

// A Node system error carries its errno name (ENOENT, EEXIST) in `code`.
export const hasErrorCode = (error: unknown, code: string): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === code
