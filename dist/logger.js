import { format } from 'node:util';
// stderr only: stdout carries the server's MCP messages and nothing else.
export class Logger {
    context;
    constructor(context) {
        this.context = context;
    }
    log = (message) => this.emit('info', message);
    warn = (message, trace) => this.emit('warn', message, trace);
    error = (message, trace) => this.emit('error', message, trace);
    emit = (level, message, trace) => {
        const suffix = trace === undefined ? '' : ` ${serializeTrace(trace)}`;
        process.stderr.write(`${level.toUpperCase().padEnd(5, ' ')} [${this.context}] ${message}${suffix}\n`);
    };
}
const serializeTrace = (trace) => {
    if (trace instanceof Error) {
        return trace.stack ?? `${trace.name}: ${trace.message}`;
    }
    if (typeof trace === 'string') {
        return trace;
    }
    return format('%o', trace);
};
