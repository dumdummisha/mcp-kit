import { type CleanupRegistrar } from './in-memory.js';
declare const STUBBED_PROGRAMS: readonly ['claude', 'opencode', 'ffmpeg', 'ffprobe'];
export type StubbedProgram = (typeof STUBBED_PROGRAMS)[number];
export interface ICliStubs {
    readonly install: (program: StubbedProgram, behaviour: string) => void;
    readonly remove: (program: StubbedProgram) => void;
    readonly calls: (program: StubbedProgram) => string[][];
    readonly whenCalled: (program: StubbedProgram, running: Promise<unknown>) => Promise<void>;
}
export declare const PNG_BYTES: Buffer<ArrayBuffer>;
export declare const ECHO_CLAUDE = "let input = ''\nprocess.stdin.on('data', (chunk) => { input += chunk })\nprocess.stdin.on('end', () => {\n  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: input.trim() }) + '\\n')\n})";
export declare const ECHO_OPENCODE = "const args = process.argv.slice(2)\nif (args[0] === 'run') {\n  const event = { type: 'text', sessionID: args[args.indexOf('--session') + 1], part: { text: JSON.stringify(args) } }\n  process.stdout.write(JSON.stringify(event) + '\\n')\n}";
export declare const SHORT_VIDEO_FFPROBE = "process.stdout.write(JSON.stringify({ streams: [], format: { duration: '0.1' } }))";
export declare const FRAME_FFMPEG = "require('node:fs').writeFileSync(process.argv.at(-1), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'))";
export declare const FAILING = "process.stderr.write('stub failure')\nprocess.exit(1)";
export declare const HANGING = "setTimeout(() => {}, 60_000)";
export declare const createCliStubs: (onCleanup: CleanupRegistrar) => ICliStubs;
export {};
