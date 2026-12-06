import { type ErrorCode, errorMessage, ToolError } from './errors.js'

export interface IDeadline {
  // Names the request in the error, for example "Fireflies API request".
  readonly label: string
  readonly timeoutMs: number
  // The tool call's signal (ctx.mcpReq.signal), so a cancelled call stops its request.
  readonly signal?: AbortSignal
}

const STATUS_ERROR_CODES: Partial<Record<number, ErrorCode>> = {
  401: 'AUTH_INVALID',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  429: 'RATE_LIMITED',
}

// A request that has not answered by the deadline, or whose caller aborted it, fails with its own ToolError instead of
// the fetch's rejection. The caller's own `init.signal` and the tool call's signal are honoured beside the deadline.
// `read` consumes the response, its body and any error body included, under the same deadline and interpretation;
// whatever else it throws (an API's own error) passes through unchanged.
export const fetchWithDeadline = async <TResult>(
  url: string | URL,
  init: RequestInit,
  { label, timeoutMs, signal }: IDeadline,
  read: (response: Response) => Promise<TResult>
): Promise<TResult> => {
  const deadline = AbortSignal.timeout(timeoutMs)
  const sources = [init.signal, signal].filter((source): source is AbortSignal => source != null)
  const combined = AbortSignal.any([deadline, ...sources])
  let response: Response

  try {
    response = await fetch(url, { ...init, signal: combined })
  } catch (error) {
    throw (
      cancellationError(label, combined, deadline, error) ??
      new ToolError(`${label} could not connect: ${errorMessage(error)}`, 'CONNECTION_ERROR', { cause: error })
    )
  }

  try {
    return await read(response)
  } catch (error) {
    throw cancellationError(label, combined, deadline, error) ?? error
  }
}

export const statusErrorCode = (status: number): ErrorCode => STATUS_ERROR_CODES[status] ?? 'EXTERNAL_API_ERROR'

// An error body that is not JSON reads as undefined, so the status alone describes the error. A deadline or abort
// while the body is read still throws, for fetchWithDeadline to map.
export const readErrorJson = async (response: Response): Promise<unknown> => {
  try {
    return await response.json()
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined
    }

    throw error
  }
}

// A cancellation is told by the signal that fired, not by the error's name: fetch can reject with the abort reason,
// which need not be an Error named AbortError (the SDK aborts a cancelled call with the client's reason). The combined
// signal carries the reason of the first source that fired. An error that is neither that reason nor an abort error is
// not the cancellation's, even when a signal has fired since, so it is not one.
const cancellationError = (
  label: string,
  combined: AbortSignal,
  deadline: AbortSignal,
  error: unknown
): ToolError | undefined => {
  const isAbortError = error instanceof Error && error.name === 'AbortError'

  if (!combined.aborted || (error !== combined.reason && !isAbortError)) {
    return undefined
  }

  if (combined.reason === deadline.reason) {
    return new ToolError(`${label} timed out.`, 'TIMEOUT', { cause: error })
  }

  return new ToolError(`${label} was cancelled.`, 'ABORTED', { cause: error })
}
