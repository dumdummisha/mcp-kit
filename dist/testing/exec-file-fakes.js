import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { answerCommandsByFakes } from '../subprocess.js';
// The fakes in place, and the execFile they replaced while any is.
const installed = new Set();
let replaced;
const answering = (command) => [...installed].find((fake) => fake.answers(command));
// Puts one execFile in place of child_process.execFile while any fake is installed: syncBuiltinESMExports carries it to
// every `import { execFile }` binding, the kit's runSubprocess included, which then leaves a command a fake answers
// unresolved on Windows too. It hands each call to the fake that answers the command and every other call to the real
// execFile. The fake browsers and the media fakes install through it, so they
// work together in one test and their cleanups may run in any order: the real execFile comes back with the last one.
export const installExecFileFake = (onCleanup, fake) => {
    if (replaced === undefined) {
        const execFile = childProcess.execFile;
        const promisified = promisify(execFile);
        const dispatcher = (...call) => {
            const owner = answering(call[0]);
            return owner === undefined
                ? Reflect.apply(execFile, childProcess, call)
                : owner.run(call, execFile);
        };
        Object.defineProperty(dispatcher, promisify.custom, {
            value: (...call) => {
                const owner = answering(call[0]);
                return owner === undefined
                    ? Reflect.apply(promisified, undefined, call)
                    : owner.runPromisified(call, execFile);
            },
        });
        replaced = execFile;
        Object.assign(childProcess, { execFile: dispatcher });
        syncBuiltinESMExports();
        answerCommandsByFakes((command) => answering(command) !== undefined);
    }
    installed.add(fake);
    onCleanup(async () => {
        if (!installed.delete(fake) || installed.size > 0 || replaced === undefined) {
            return;
        }
        Object.assign(childProcess, { execFile: replaced });
        syncBuiltinESMExports();
        answerCommandsByFakes(() => false);
        replaced = undefined;
    });
};
