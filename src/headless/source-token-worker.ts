import { parentPort, type MessagePort } from 'node:worker_threads';
import { countTextCompletionTokens, countWorldInfoTokens, encodeSourceText } from './tokenizer-runtime.js';

// A per-call port keeps synchronous replies independent of async prompt jobs.
parentPort!.on('message', async ({ port, ready, model, text, encode, direct }: {
    port: MessagePort; ready: Int32Array; model: string; text: string; encode: boolean; direct: boolean;
}) => {
    try {
        const result = encode ? await encodeSourceText(model, text, direct)
            : direct ? await countTextCompletionTokens(model, text) : await countWorldInfoTokens(model, text);
        port.postMessage(result);
    } catch (error) {
        port.postMessage({ failed: true, limit: error instanceof RangeError });
    } finally {
        port.close();
        Atomics.store(ready, 0, 1);
        Atomics.notify(ready, 0);
    }
});
