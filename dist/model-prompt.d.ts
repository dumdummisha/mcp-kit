export interface IModelPromptRequest {
    readonly purpose: string;
    readonly prompt: string;
    readonly systemPrompt: string;
    readonly model: string;
    readonly variant?: string;
    readonly files?: readonly string[];
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
}
export declare const CLAUDE_HOOKS_OFF_SETTINGS: string;
export declare const CLAUDE_MEMORY_OFF_ENV: {
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: string;
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: string;
};
export declare const isClaudeModel: (model: string) => boolean;
export declare const runModelPrompt: (request: IModelPromptRequest) => Promise<string>;
