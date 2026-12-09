export declare const ERROR_CODES: readonly ['AUTH_MISSING', 'AUTH_INVALID', 'AUTH_EXPIRED', 'FORBIDDEN', 'NOT_FOUND', 'RATE_LIMITED', 'VALIDATION_ERROR', 'CONNECTION_ERROR', 'TIMEOUT', 'ABORTED', 'EXTERNAL_API_ERROR', 'INTERNAL_ERROR'];
export type ErrorCode = (typeof ERROR_CODES)[number];
export declare class ToolError extends Error {
    readonly code: ErrorCode;
    constructor(message: string, code: ErrorCode, options?: {
        cause?: unknown;
    });
}
export declare class PublicToolError extends ToolError {
    constructor(message: string, code: ErrorCode, options?: {
        cause?: unknown;
    });
}
export declare const errorMessage: (error: unknown) => string;
export declare const hasErrorCode: (error: unknown, code: string) => boolean;
