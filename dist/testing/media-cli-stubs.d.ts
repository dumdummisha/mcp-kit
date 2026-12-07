import { type CleanupRegistrar } from './in-memory.js';
export type StubbedProgram = 'claude' | 'opencode' | 'ffmpeg' | 'ffprobe';
export interface ICliStubs {
    readonly install: (program: StubbedProgram, behaviour: string) => void;
    readonly remove: (program: StubbedProgram) => void;
    readonly calls: (program: StubbedProgram) => string[][];
    readonly whenCalled: (program: StubbedProgram, running: Promise<unknown>) => Promise<void>;
}
export declare const PNG_BYTES: Buffer<ArrayBuffer>;
export declare const STUB_OPENCODE_SESSION = "ses_mcp_kit_stub";
export declare const ECHO_CLAUDE = "let input = ''\nprocess.stdin.on('data', (chunk) => { input += chunk })\nprocess.stdin.on('end', () => {\n  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: input.trim() }) + '\\n')\n})";
export declare const ECHO_OPENCODE: string;
export declare const SHORT_VIDEO_FFPROBE = "process.stdout.write(JSON.stringify({ streams: [], format: { duration: '0.1' } }))";
export declare const FRAME_FFMPEG = "require('node:fs').writeFileSync(process.argv.at(-1), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'))";
export declare const FAILING = "process.stderr.write('stub failure')\nprocess.exit(1)";
export declare const HANGING = "setTimeout(() => {}, 60_000)";
export declare const createCliStubs: (onCleanup: CleanupRegistrar) => ICliStubs;
