import { Worker } from 'node:worker_threads';
import { serverExtensionBootstrap, type ExtensionBundle } from './extension-host.js';

/** A connection-owned, bounded VM. Disconnect always terminates, never resumes it. */
export function createExtensionVM(options: {
    bundle: ExtensionBundle; settings: unknown; readOnly: boolean; locale: string;
    generationState: { isSendPress: boolean; isGroupGenerating: boolean }; promptInjectionEnabled: boolean;
    snapshotReferences?: boolean;
    onMessage: (message: any) => void;
}) {
    const mailbox = new SharedArrayBuffer(1024 * 1024 + 8);
    const control = new Int32Array(mailbox, 0, 2);
    const bytes = new Uint8Array(mailbox, 8);
    const bootstrap = serverExtensionBootstrap({ ...options, channel: 'server-extension' });
    const worker = new Worker(new URL('./extension-vm-worker.js', import.meta.url), {
        workerData: { mailbox, bootstrap, snapshotReferences: options.snapshotReferences === true },
        resourceLimits: { maxOldGenerationSizeMb: 256, stackSizeMb: 4 },
    });
    let stopped = false, browserId: number | undefined, queued = 0;
    const inputSizes: number[] = [];
    let queuedBytes = 0;
    let startup: ReturnType<typeof setTimeout>;
    const stop = () => {
        if (stopped) return;
        stopped = true; clearTimeout(startup);
        // Wake blocked guests before termination; no pending operation is retried.
        replyMailbox({ ok: false, error: 'Extension connection closed.' });
        void worker.terminate();
    };
    const fatal = (message: string) => { if (!stopped) options.onMessage({ type: 'fatal', message }); stop(); };
    const replyMailbox = (reply: unknown) => {
        let encoded = new TextEncoder().encode(JSON.stringify(reply));
        if (encoded.length > bytes.length) encoded = new TextEncoder().encode(JSON.stringify({ ok: false, error: 'Browser reply exceeds 1 MiB.' }));
        bytes.set(encoded); Atomics.store(control, 1, encoded.length); Atomics.store(control, 0, 1); Atomics.notify(control, 0);
    };
    startup = setTimeout(() => fatal('Extension startup exceeded 30 seconds.'), 30000);
    startup.unref();
    worker.on('message', message => {
        if (stopped) return;
        if (message.type === 'processed') { queued--; queuedBytes -= inputSizes.shift() ?? 0; return; }
        if (message.type === 'ready') clearTimeout(startup);
        if (message.type === 'browser') browserId = message.id;
        if (message.type === 'fatal') { fatal(message.message); return; }
        options.onMessage(message);
    });
    worker.on('error', error => fatal(`Extension worker failed: ${String(error?.message ?? error).slice(0, 1024)}. Reload to start a new session.`));
    worker.on('exit', () => { if (!stopped) fatal('Extension worker exited. Pending mutations must be inspected before reloading.'); });
    return {
        send(message: unknown) {
            if (stopped) return;
            if (++queued > 64) { fatal('Extension input queue exceeds 64 messages.'); return; }
            const text = JSON.stringify(message);
            const size = Buffer.byteLength(text);
            queuedBytes += size;
            if (size > 32 * 1024 * 1024 || queuedBytes > 64 * 1024 * 1024) { fatal('Extension input exceeds its 32 MiB message or 64 MiB queue limit.'); return; }
            inputSizes.push(size);
            worker.postMessage({ ...(message as object), channel: 'server-extension' });
        },
        browserReply(id: number, reply: unknown) {
            if (stopped || id !== browserId) return false;
            browserId = undefined; replyMailbox(reply); return true;
        },
        close: stop,
    };
}
