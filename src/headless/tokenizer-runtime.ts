import { Buffer } from 'node:buffer';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import type { SentencePieceProcessor } from '@agnai/sentencepiece-js';
import type { Tokenizer } from '@agnai/web-tokenizers';
import type { Tiktoken, TiktokenModel } from 'tiktoken';
import type * as TiktokenModule from 'tiktoken';
import { serverDirectory } from '../server-directory.js';

const require = createRequire(import.meta.url);
const decompress = promisify(gunzip);
const assetDirectory = path.join(serverDirectory, 'default/content/tokenizers');
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_TOKEN_IDS = 65536;
const MAX_ASSET_BYTES = 32 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const sentencepieceModels = ['llama', 'mistral', 'yi', 'gemma', 'jamba', 'nerdstash', 'nerdstash_v2'];
const webModels = ['claude', 'llama3', 'command-r', 'command-a', 'qwen2', 'nemo', 'deepseek'];
const textCompletionModels = [
    'gpt-3.5-turbo-instruct', 'gpt-3.5-turbo-instruct-0914',
    'text-davinci-003', 'text-davinci-002', 'text-davinci-001',
    'text-curie-001', 'text-babbage-001', 'text-ada-001',
    'code-davinci-002', 'code-davinci-001', 'code-cushman-002', 'code-cushman-001',
    'text-davinci-edit-001', 'code-davinci-edit-001', 'text-embedding-ada-002',
    'text-similarity-davinci-001', 'text-similarity-curie-001',
    'text-similarity-babbage-001', 'text-similarity-ada-001',
    'text-search-davinci-doc-001', 'text-search-curie-doc-001',
    'text-search-babbage-doc-001', 'text-search-ada-doc-001',
    'code-search-babbage-code-001', 'code-search-ada-code-001',
];

type TokenIds = number[] | Uint32Array | Int32Array;
type Encoder = (text: string) => TokenIds;
let tiktokenCache: { model: string; instance: Tiktoken } | undefined;
let sentencepieceCache: { model: string; instance: SentencePieceProcessor } | undefined;
let webCache: { model: string; instance: Tokenizer } | undefined;
// Loading and encoding share a lease: another request must not dispose an encoder in use.
let pending: Promise<void> = Promise.resolve();

/** The source backend's getTokenizerModel, including its case-sensitive ordering. */
function tokenizerModel(model: string): string {
    if (model === 'o1' || model.includes('o1-preview') || model.includes('o1-mini') || model.includes('o3-mini')) return 'o1';
    if (model.includes('gpt-5') || model.includes('gpt-6-astra') || model.includes('o3') || model.includes('o4-mini')) return 'o1';
    if (model.includes('gpt-4o') || model.includes('chatgpt-4o-latest')) return 'gpt-4o';
    if (model.includes('gpt-4.1') || model.includes('gpt-4.5')) return 'gpt-4o';
    if (model.includes('gpt-4-32k')) return 'gpt-4-32k';
    if (model.includes('gpt-4')) return 'gpt-4';
    if (model.includes('gpt-3.5-turbo-0301')) return 'gpt-3.5-turbo-0301';
    if (model.includes('gpt-3.5-turbo')) return 'gpt-3.5-turbo';
    if (textCompletionModels.includes(model)) return model;
    if (model.includes('claude')) return 'claude';
    if (model.includes('llama3') || model.includes('llama-3')) return 'llama3';
    if (model.includes('llama')) return 'llama';
    if (model.includes('mistral')) return 'mistral';
    if (model.includes('yi')) return 'yi';
    if (model.includes('deepseek')) return 'deepseek';
    if (model.includes('gemma') || model.includes('gemini') || model.includes('learnlm')) return 'gemma';
    if (model.includes('jamba')) return 'jamba';
    if (model.includes('qwen2')) return 'qwen2';
    if (model.includes('command-r')) return 'command-r';
    if (model.includes('command-a')) return 'command-a';
    if (model.includes('nemo')) return 'nemo';
    return 'gpt-3.5-turbo';
}

async function readAsset(file: string): Promise<Buffer> {
    const handle = await fs.open(path.join(assetDirectory, file), 'r');
    try {
        const { size } = await handle.stat();
        if (size > MAX_ASSET_BYTES) throw new RangeError(`Tokenizer asset exceeds 32 MiB: ${file}`);
        const bytes = Buffer.allocUnsafe(size);
        let offset = 0;
        while (offset < size) {
            const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
            if (!bytesRead) throw new Error(`Truncated tokenizer asset: ${file}`);
            offset += bytesRead;
        }
        return bytes;
    } finally {
        await handle.close();
    }
}

async function encoderFor(model: string): Promise<Encoder> {
    if (sentencepieceModels.includes(model)) {
        if (sentencepieceCache?.model !== model) {
            sentencepieceCache?.instance.processor.delete();
            sentencepieceCache = undefined;
            // Eager imports initialize WASM families unused by this memory-limited worker.
            const { SentencePieceProcessor } = await import('@agnai/sentencepiece-js');
            const instance = new SentencePieceProcessor();
            try {
                await instance.load(path.join(assetDirectory, `${model}.model`));
            } catch (error) {
                instance.processor?.delete();
                throw error;
            }
            sentencepieceCache = { model, instance };
        }
        const instance = sentencepieceCache.instance;
        return text => instance.encodeIds(text);
    }
    if (webModels.includes(model)) {
        if (webCache?.model !== model) {
            webCache?.instance.dispose();
            webCache = undefined;
            // Keep this WASM family unloaded until a web-tokenized model is requested.
            const { Tokenizer } = await import('@agnai/web-tokenizers');
            const bytes = model === 'llama3' || model === 'claude'
                ? await readAsset(`${model}.json`)
                : await decompress(await readAsset(`${model}.json.gz`), { maxOutputLength: MAX_DECOMPRESSED_BYTES });
            // The upstream binding accepts a Uint8Array/Buffer, despite its ArrayBuffer declaration.
            const instance = await Tokenizer.fromJSON(bytes as unknown as ArrayBuffer);
            webCache = { model, instance };
        }
        const instance = webCache.instance;
        return text => instance.encode(text);
    }
    if (tiktokenCache?.model !== model) {
        tiktokenCache?.instance.free();
        tiktokenCache = undefined;
        // Its ESM entry imports .wasm directly; the Node CJS entry initializes the same WASM locally.
        const tiktoken = require('tiktoken') as typeof TiktokenModule;
        tiktokenCache = { model, instance: model === 'gpt2' ? tiktoken.get_encoding('gpt2') : tiktoken.encoding_for_model(model as TiktokenModel) };
    }
    const instance = tiktokenCache.instance;
    return text => instance.encode(text);
}

function explicitIds(text: string): Uint32Array | undefined {
    const trimmed = text.trim();
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return undefined;
    let parsed: unknown;
    try {
        parsed = JSON.parse(trimmed);
    } catch {
        return undefined;
    }
    if (Array.isArray(parsed) && parsed.every(id => typeof id === 'number')) return new Uint32Array(parsed);
    return undefined;
}

/** Encodes the saved bias preset with real, offline source-compatible token IDs. */
export async function encodeLogitBias(input: {
    model: string;
    entries: Array<{ text: string; value: number }>;
}): Promise<Record<string, number>> {
    if (!input || typeof input.model !== 'string' || !Array.isArray(input.entries)) {
        throw new TypeError('Logit bias requires a model and an entries array.');
    }
    if (input.entries.length > 1024) throw new RangeError('Logit bias exceeds 1024 entries.');
    let textBytes = 0;
    for (const entry of input.entries) {
        if (!entry || typeof entry.text !== 'string' || typeof entry.value !== 'number' || !Number.isFinite(entry.value)) {
            throw new TypeError('Logit bias entries require text and a finite numeric value.');
        }
        if (entry.value < -100 || entry.value > 100) throw new RangeError('Logit bias values must be between -100 and 100.');
        textBytes += Buffer.byteLength(entry.text, 'utf8');
        if (textBytes > MAX_TEXT_BYTES) throw new RangeError('Logit bias text exceeds 1 MiB.');
    }
    const model = tokenizerModel(input.model);
    if (model === 'claude' || !textBytes) return {};
    const run = pending.then(async () => {
        const result: Record<string, number> = {};
        let uniqueIds = 0;
        let encode: Encoder | undefined;
        for (const entry of input.entries) {
            if (!entry.text) continue;
            let tokens: Iterable<number> | undefined = explicitIds(entry.text);
            if (!tokens) {
                // Explicit IDs do not require loading an otherwise unused tokenizer.
                encode ??= await encoderFor(model);
                tokens = encode(entry.text);
            }
            for (const rawId of tokens) {
                // Same ToUint32 conversion as the source's sentencepiece/web Uint32Array.
                const id = rawId >>> 0;
                if (!Object.hasOwn(result, id) && ++uniqueIds > MAX_TOKEN_IDS) {
                    throw new RangeError('Logit bias exceeds 65536 unique token IDs.');
                }
                result[id] = entry.value;
            }
        }
        return result;
    });
    pending = run.then(() => {}, () => {});
    return run;
}

/** Text Completion counts raw family tokens, without Chat Completion message overhead. */
export async function countTextCompletionTokens(model: string, text: string): Promise<number> {
    if (typeof text !== 'string' || typeof model !== 'string') throw new TypeError('Text token counting requires a model and string.');
    if (!text.length) return 0;
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > MAX_TEXT_BYTES) throw new RangeError('Text token counting exceeds 1 MiB.');
    if (model === 'none') return Math.ceil(bytes / 3.35);
    if (!sentencepieceModels.includes(model) && !webModels.includes(model) && model !== 'gpt2') throw new TypeError('Unsupported offline text tokenizer.');
    const run = pending.then(async () => (await encoderFor(model))(text).length);
    pending = run.then(() => {}, () => {});
    return run;
}

/** Matches getTokenCountAsync's OpenAI WI wrapper: one { content: text }, full=true. */
export async function countWorldInfoTokens(model: string, text: string): Promise<number> {
    if (typeof text !== 'string' || !text.length) return 0;
    if (typeof model !== 'string') throw new TypeError('World info token counting requires a model string.');
    if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) throw new RangeError('World info text exceeds 1 MiB.');
    const normalized = tokenizerModel(model);
    const run = pending.then(async () => {
        const encode = await encoderFor(normalized);
        if (sentencepieceModels.includes(normalized) || webModels.includes(normalized)) {
            // Object.values({ content: text }).join('\n\n') is just text, even for numeric-array strings.
            return encode(text).length;
        }
        // /openai/count adds per-message and final padding; this full=true wrapper subtracts nothing.
        const overhead = model.includes('gpt-3.5-turbo-0301') ? 16 : 6;
        try {
            return encode(text).length + overhead;
        } catch {
            // The backend retains message overhead when tiktoken rejects content (e.g. special tokens).
            return overhead;
        }
    });
    pending = run.then(() => {}, () => {});
    return run;
}

/** /openai/encode and /decode match raw family names before the count route's mapping. */
function textTokenizerModel(model: string): string {
    if (model.includes('llama3') || model.includes('llama-3')) return 'llama3';
    if (model.includes('llama')) return 'llama';
    if (model.includes('mistral')) return 'mistral';
    if (model.includes('yi')) return 'yi';
    if (model.includes('claude')) return 'claude';
    if (model.includes('gemma') || model.includes('gemini')) return 'gemma';
    if (model.includes('jamba')) return 'jamba';
    if (model.includes('qwen2')) return 'qwen2';
    if (model.includes('command-r')) return 'command-r';
    if (model.includes('command-a')) return 'command-a';
    if (model.includes('nemo')) return 'nemo';
    if (model.includes('deepseek')) return 'deepseek';
    return tokenizerModel(model);
}

/** Source /trimtokens, including its fractional slice and empty-encoding fallback. */
export async function trimWorldInfoTokens(model: string, text: string, limit: number, direction = 'end'): Promise<string> {
    if (typeof text !== 'string' || typeof limit !== 'number') throw new TypeError('Token trimming requires text and a numeric limit.');
    if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) throw new RangeError('Token trimming text exceeds 1 MiB.');
    if (!text || limit <= 0) return '';
    if (Number.isNaN(limit)) return text;
    const count = await countWorldInfoTokens(model, text);
    if (count <= limit) return text;
    const normalized = textTokenizerModel(model);
    const run = pending.then(async () => {
        let ids: TokenIds;
        try {
            const encode = await encoderFor(normalized);
            ids = encode(text);
        } catch {
            // The source encode endpoint returns empty IDs on failure, not an estimate.
            ids = [];
        }
        if (!ids.length) {
            const trimIndex = Math.floor(text.length * (limit / count));
            return direction === 'start' ? text.substring(trimIndex) : text.substring(0, text.length - trimIndex);
        }
        // slice(-0.5) starts at zero; do not round the limit before negating it.
        const selected = Array.isArray(ids)
            ? direction === 'start' ? ids.slice(0, limit) : ids.slice(-limit)
            : direction === 'start' ? ids.subarray(0, limit) : ids.subarray(-limit);
        try {
            if (sentencepieceModels.includes(normalized)) {
                // Source decodes each piece independently, rather than the complete sequence.
                return Array.from(selected, id => sentencepieceCache!.instance.decodeIds([id])).join('');
            }
            if (webModels.includes(normalized)) return webCache!.instance.decode(selected instanceof Int32Array ? selected : new Int32Array(selected));
            return new TextDecoder().decode(tiktokenCache!.instance.decode(selected instanceof Uint32Array ? selected : new Uint32Array(selected)));
        } catch {
            // Like /openai/decode, a decoding failure returns empty text.
            return '';
        }
    });
    pending = run.then(() => {}, () => {});
    return run;
}

/** Source encode routes: direct GPT-2 differs from the OpenAI model fallback. */
export async function encodeSourceText(model: string, text: string, direct: boolean) {
    if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new RangeError('Tokenization text exceeds 1 MiB.');
    const normalized = direct ? model : textTokenizerModel(model);
    const run = pending.then(async () => {
        const encode = await encoderFor(normalized);
        let tokens: TokenIds;
        try {
            tokens = encode(text);
        } catch {
            // The encode route returns empty arrays for rejected special tokens.
            return { ids: [], chunks: [] };
        }
        if (tokens.length > MAX_TOKEN_IDS) throw new RangeError('Tokenization exceeds 65536 IDs.');
        const ids = Array.isArray(tokens) ? tokens : Array.from(tokens);
        if (sentencepieceModels.includes(normalized)) return { ids, chunks: sentencepieceCache!.instance.encodePieces(text) };
        if (webModels.includes(normalized)) {
            const chunks: string[] = [];
            const input = tokens instanceof Int32Array ? tokens : new Int32Array(tokens);
            for (let i = 1, start = 0; i <= ids.length; i++) {
                const chunk = webCache!.instance.decode(input.subarray(start, i));
                if (chunk === '\uFFFD') continue;
                chunks.push(chunk);
                start = i;
            }
            return { ids, chunks };
        }
        const decoder = new TextDecoder();
        const single = new Uint32Array(1);
        const chunks = ids.map(id => {
            single[0] = id;
            return decoder.decode(tiktokenCache!.instance.decode(single));
        });
        return { ids, chunks };
    });
    pending = run.then(() => {}, () => {});
    return run;
}
