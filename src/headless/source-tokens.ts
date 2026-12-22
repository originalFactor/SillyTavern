import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import { ApiError } from './contract.js';
import { SOURCE_TOKENIZERS as ids } from './slash-tokenizer.js';
import { sourceTextTokenizer } from './source-text-tokenizer.js';

const directModels = new Map<number, string>([
    [ids.GPT2, 'gpt2'], [ids.LLAMA, 'llama'], [ids.NERD, 'nerdstash'], [ids.NERD2, 'nerdstash_v2'],
    [ids.MISTRAL, 'mistral'], [ids.YI, 'yi'],
    [ids.CLAUDE, 'claude'], [ids.LLAMA3, 'llama3'], [ids.GEMMA, 'gemma'], [ids.JAMBA, 'jamba'],
    [ids.QWEN2, 'qwen2'], [ids.COMMAND_R, 'command-r'], [ids.COMMAND_A, 'command-a'],
    [ids.NEMO, 'nemo'], [ids.DEEPSEEK, 'deepseek'],
]);
let worker: Worker | undefined;
let idle: NodeJS.Timeout | undefined;

export function releaseSourceTokenizer() {
    clearTimeout(idle);
    void worker?.terminate();
    worker = undefined;
}

// Only legacy synchronous calls wait here. The ordinary token lane has async
// parent callbacks, so waiting for it on this thread would deadlock.
function request(model: string, text: string, encode: boolean, direct = false) {
    if (!worker) {
        const created = new Worker(new URL('./source-token-worker.js', import.meta.url), {
            resourceLimits: { maxOldGenerationSizeMb: 256 }, execArgv: process.execArgv.filter(arg => !arg.startsWith('--input-type')),
        });
        const retire = () => { if (worker === created) releaseSourceTokenizer(); };
        created.once('error', retire).once('exit', retire).unref();
        worker = created;
    }
    clearTimeout(idle);
    idle = setTimeout(releaseSourceTokenizer, 30000).unref();
    const ready = new Int32Array(new SharedArrayBuffer(4));
    const { port1, port2 } = new MessageChannel();
    try {
        worker.postMessage({ model, text, encode, direct, port: port2, ready }, [port2]);
        if (Atomics.wait(ready, 0, 0, 2000) === 'timed-out') {
            releaseSourceTokenizer();
            throw Error('Synchronous tokenization timed out.');
        }
        const result = receiveMessageOnPort(port1)?.message;
        if (result?.limit) throw new RangeError('Token output exceeds the native limit.');
        if (result == null || result.failed) throw Error('Offline tokenization failed.');
        return result;
    } finally {
        port1.close();
    }
}

function size(text: string) {
    const bytes = Buffer.byteLength(text);
    if (bytes > 1_048_576) throw new ApiError(413, 'validation', 'Source tokenization text exceeds 1 MiB.');
    return bytes;
}

export function sourceTokenCount(text: string, padding: number | undefined, savedPadding: number, model: () => string): number {
    const bytes = size(text);
    if (padding !== undefined && !Number.isFinite(padding)) throw new ApiError(422, 'validation', 'Source token counting padding must be a finite number.');
    if (padding === savedPadding) return Math.ceil(bytes / 3.35) + padding;
    return request(model(), text, false);
}

/** Legacy synchronous Text Completion count: raw tokens plus explicit padding. */
export function sourceTextTokenCount(text: string, padding: number | undefined, settings: Record<string, any>): number {
    const bytes = size(text);
    if (padding !== undefined && !Number.isFinite(padding)) throw new ApiError(422, 'validation', 'Source token counting padding must be a finite number.');
    const model = sourceTextTokenizer(settings);
    if (model === 'api') throw new ApiError(422, 'unsupported', 'Remote tokenizers require getTokenCountAsync.');
    return (model === 'none' ? Math.ceil(bytes / 3.35) : request(model, text, false, true)) + (padding ?? 0);
}

export function sourceTextTokens(type: number, text: string, currentModel: () => string): number[] {
    const direct = type !== ids.OPENAI;
    const model = direct ? directModels.get(type) : currentModel();
    if (model === undefined) return [];
    size(text);
    const { ids: tokens, chunks } = request(model, text, true, direct);
    return Object.defineProperty(tokens, 'chunks', { value: chunks });
}
