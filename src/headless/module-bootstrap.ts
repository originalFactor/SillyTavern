import vm from 'node:vm';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';

/** Enable native VM modules without changing the backend's process identity. */
export function bootstrapModuleSupport(entry: string): boolean {
    if (typeof vm.SourceTextModule === 'function') {
        if (!isMainThread && parentPort) {
            parentPort.on('message', signal => {
                if (signal === 'SIGTERM' || signal === 'SIGINT') process.emit(signal);
            });
            // The backend's server, not its signal channel, owns worker liveness.
            parentPort.unref();
        }
        return true;
    }

    if (!isMainThread) throw new Error('Native VM modules could not be enabled for the companion.');

    // A worker shares the PID and process-start identity used by generation
    // ownership. It runs the entire backend; the parent never opens user state.
    const worker = new Worker(new URL(entry), {
        execArgv: [...process.execArgv, '--experimental-vm-modules'],
        argv: process.argv.slice(2),
    });
    const terminate = () => worker.postMessage('SIGTERM');
    const interrupt = () => worker.postMessage('SIGINT');
    process.on('SIGTERM', terminate);
    process.on('SIGINT', interrupt);
    worker.once('error', error => {
        console.error('[companion] failed to start:', error.message);
        process.exitCode = 1;
    });
    worker.once('exit', code => {
        process.off('SIGTERM', terminate);
        process.off('SIGINT', interrupt);
        process.exitCode = code;
    });
    return false;
}
