import { parentPort } from 'node:worker_threads';
const workerPort = parentPort!;
import path from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { evaluateWorldInfoPrompt } from './world-info-runtime/index.js';
import { configureWorldInfoLoadedCallback, configureWorldInfoScanCallback, configureWorldInfoActivatedCallback, configureWorldInfoExternalResetCallback, type WorldInfoLoadedPacket, type WorldInfoScanPacket, type WorldInfoActivatedPacket, type WorldInfoExternalResetPacket } from './world-info-runtime/loaded-callback.js';
import { acknowledgeWorldInfoMacros, configureWorldInfoMacroContext, worldInfoMacroEffects as scannerMacroEffects, worldInfoMacroChangesSchema, type WorldInfoMacroPacket } from './world-info-runtime/loaded-callback.js';
import { setConfigFilePath } from '../util.js';
import { serverDirectory } from '../server-directory.js';
import { ApiError } from './contract.js';
import { evaluateSlashRegex } from './slash-regex.js';
import { evaluateSlashEntrySearch } from './slash-fuzzy.js';
import { countWorldInfoTokens, countTextCompletionTokens, encodeLogitBias, trimWorldInfoTokens } from './tokenizer-runtime.js';
import { sourceTextTokenizer } from './source-text-tokenizer.js';
import { isMap } from 'node:util/types';
setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
const { buildPromptInline } = await import('./prompt-core.js');
const { evaluateNativeText } = await import('./text-core.js');
// Configure the worker before loading prompt modules that read application defaults.
const { configurePromptImageReader } = await import('./prompt-runtime/platform.js');
let imageSequence = 0;
const imageReads = new Map<number, { id: number; resolve(value: string): void; reject(error: Error): void }>();
let worldInfoSequence = 0;
let runningJob: number | undefined;
type WorldInfoPacket = WorldInfoLoadedPacket | WorldInfoScanPacket | WorldInfoActivatedPacket | WorldInfoExternalResetPacket;
type WorldInfoEventKind = 'entriesLoaded' | 'scanDone' | 'activated' | 'externalReset' | 'afterCommands';
const worldInfoReads = new Map<number, { id: number; kind: WorldInfoEventKind; resolve(value: WorldInfoPacket): void; reject(error: Error): void }>();
const sourceUserInputTokenReads = new Map<number, { resolve(count: number): void; reject(error: Error): void }>();
let textTokenSequence = 0;
const textTokenReads = new Map<number, { id: number; resolve(count: number): void; reject(error: Error): void }>();
function isWorldInfoReply(packet: unknown, kind: WorldInfoEventKind): packet is WorldInfoPacket {
    if (!packet || typeof packet !== 'object' || !('value' in packet) || !('references' in packet) || !Array.isArray(packet.references)) return false;
    switch (kind) {
        case 'afterCommands':
        case 'externalReset': return packet.value === null && packet.references.length === 0;
        case 'entriesLoaded':
        case 'scanDone':
        case 'activated':
            return packet.value !== null && typeof packet.value === 'object' && (kind !== 'activated' || Array.isArray(packet.value))
                && 'externalActivations' in packet && isMap(packet.externalActivations)
                && packet.references.every((reference: unknown) => reference !== null && typeof reference === 'object');
        default: throw new ApiError(422, 'validation', 'Native world-info callback kind is invalid.');
    }
}
// Do not forward source evaluator console output to host logs.
console.log = console.info = console.debug = console.warn = console.error = () => {};
workerPort.on('message', async ({ id, payload, imageReply, image, error, worldInfoEntriesLoaded, worldInfoScanDone, worldInfoActivated, worldInfoExternalReset, helperInputPrepared, worldInfoMacroEffects, worldInfoReply, packet, sourceUserInputTokenReply, sourceTextTokens, sourceTextTokenReply, count }) => {
    if (sourceTextTokenReply !== undefined) {
        const pending = textTokenReads.get(sourceTextTokenReply);
        if (!pending || pending.id !== id || runningJob !== id) return;
        textTokenReads.delete(sourceTextTokenReply);
        if (!Number.isFinite(count)) pending.reject(new ApiError(422, 'validation', 'Native text token reply is invalid.'));
        else pending.resolve(count);
        return;
    }
    if (sourceUserInputTokenReply !== undefined) {
        const pending = sourceUserInputTokenReads.get(id);
        if (!pending || runningJob !== id) return;
        sourceUserInputTokenReads.delete(id);
        if (!Number.isSafeInteger(sourceUserInputTokenReply) || sourceUserInputTokenReply < 0) pending.reject(new ApiError(422, 'validation', 'Native user input token reply is invalid.'));
        else pending.resolve(sourceUserInputTokenReply);
        return;
    }
    if (worldInfoReply !== undefined) {
        const pending = worldInfoReads.get(worldInfoReply);
        if (!pending || pending.id !== id || runningJob !== id) return;
        worldInfoReads.delete(worldInfoReply);
        try {
            if (error) throw new ApiError(error.status, error.code, error.message, error);
            if (!(packet instanceof Uint8Array) || packet.byteLength > 33_554_432) throw new ApiError(413, 'validation', 'Native world-info callback reply exceeds its size limit.');
            const value: unknown = deserialize(packet);
            if (!isWorldInfoReply(value, pending.kind)) throw new ApiError(422, 'validation', 'Native world-info callback reply is invalid.');
            const macroPacket = value as WorldInfoPacket & WorldInfoMacroPacket;
            if (macroPacket.macroChanges !== undefined) macroPacket.macroChanges = worldInfoMacroChangesSchema.parse(macroPacket.macroChanges);
            acknowledgeWorldInfoMacros(macroPacket);
            workerPort.postMessage({ id, worldInfoReplyAck: worldInfoReply });
            pending.resolve(value);
        } catch (failure: unknown) {
            pending.reject(failure instanceof ApiError ? failure : new ApiError(422, 'validation', 'Native world-info callback reply cannot be decoded.'));
        }
        return;
    }
    if (imageReply !== undefined) {
        const pending = imageReads.get(imageReply);
        if (!pending || pending.id !== id) return;
        imageReads.delete(imageReply);
        if (error) pending.reject(new ApiError(error.status, error.code, error.message, error));
        else pending.resolve(image);
        return;
    }
    runningJob = id;
    textTokenSequence = 0;
    if (sourceTextTokens === true) payload.options.countTokens = (text: string, padding?: number) => new Promise<number>((resolve, reject) => {
        const sourceTextTokenRequest = ++textTokenSequence;
        textTokenReads.set(sourceTextTokenRequest, { id, resolve, reject });
        workerPort.postMessage({ id, sourceTextTokenRequest, text, padding });
    });
    else if (payload.session?.settings.main_api !== undefined && payload.session.settings.main_api !== 'openai') {
        payload.options.countTokens = async (text: string, padding = 0) => text ? await countTextCompletionTokens(sourceTextTokenizer(payload.session.settings), text) + padding : 0;
    }
    let worldInfoRequests = 0;
    const requestWorldInfo = <Packet extends WorldInfoPacket>(kind: WorldInfoEventKind, packet: Packet): Promise<Packet> => new Promise((resolve, reject) => {
        try {
            if (runningJob !== id || worldInfoReads.size || ++worldInfoRequests > 32) throw new ApiError(422, 'validation', 'Native world-info callback request is invalid or exceeds its request limit.');
            let encoded: Buffer;
            try { encoded = serialize({ ...packet, ...(worldInfoMacroEffects === true ? { macroEffects: scannerMacroEffects() } : {}) }); } catch { throw new ApiError(422, 'validation', 'Native world-info callback request cannot be transferred safely.'); }
            if (encoded.byteLength > 33_554_432) throw new ApiError(413, 'validation', 'Native world-info callback request exceeds its size limit.');
            const worldInfoRequest = ++worldInfoSequence;
            if (!Number.isSafeInteger(worldInfoRequest)) throw new ApiError(422, 'validation', 'Native world-info callback request sequence is exhausted.');
            worldInfoReads.set(worldInfoRequest, { id, kind, resolve: value => resolve(value as Packet), reject });
            try { workerPort.postMessage({ id, worldInfoRequest, worldInfoKind: kind, packet: encoded }); } catch (failure) {
                worldInfoReads.delete(worldInfoRequest);
                throw failure;
            }
        } catch (failure: unknown) { reject(failure); }
    });
    const sourceCallbacks = payload.options?.preview !== true || payload.options?.sourceDryRun === true;
    configureWorldInfoLoadedCallback(worldInfoEntriesLoaded === true && sourceCallbacks ? packet => requestWorldInfo('entriesLoaded', packet) : undefined);
    configureWorldInfoScanCallback(worldInfoScanDone === true && sourceCallbacks ? packet => requestWorldInfo('scanDone', packet) : undefined);
    configureWorldInfoActivatedCallback(worldInfoActivated === true && payload.options?.preview !== true ? packet => requestWorldInfo('activated', packet) : undefined);
    configureWorldInfoExternalResetCallback(worldInfoExternalReset === true && sourceCallbacks ? async () => { await requestWorldInfo('externalReset', { value: null, references: [] }); } : undefined);
    if (helperInputPrepared === true && sourceCallbacks) payload.options.onHelperInputPrepared = async (context: Parameters<typeof configureWorldInfoMacroContext>[0]) => {
        configureWorldInfoMacroContext(context);
        try { await requestWorldInfo('afterCommands', { value: null, references: [] }); }
        finally { configureWorldInfoMacroContext(undefined); }
    };
    if (payload.options?.sourceOrdinary && payload.options.stageUserInput) payload.options.onSourceUserInputTokens = (text: string) => new Promise<number>((resolve, reject) => {
        sourceUserInputTokenReads.set(id, { resolve, reject });
        workerPort.postMessage({ id, sourceUserInputTokenRequest: true, text });
    });
    // Node 20 is supported; Promise.withResolvers is not available there.
    configurePromptImageReader((url, kind) => new Promise<string>((resolve, reject) => {
        const imageRequest = ++imageSequence;
        imageReads.set(imageRequest, { id, resolve, reject });
        workerPort.postMessage({ id, imageRequest, url, kind });
    }));
    try {
        const result = payload.operation === 'logitBias' ? await encodeLogitBias(payload.input)
            : payload.operation === 'textTokenCount' ? await countTextCompletionTokens(payload.input.model, payload.input.text)
            : payload.operation === 'tokenCount' ? !payload.input.text.length ? 0
                : payload.input.padding !== undefined ? Math.ceil(Buffer.byteLength(payload.input.text, 'utf8') / 3.35) + payload.input.padding
                    : await countWorldInfoTokens(payload.input.model, payload.input.text)
            : payload.operation === 'tokenTrim' ? await trimWorldInfoTokens(payload.input.model, payload.input.text, payload.input.limit, payload.input.direction)
            : payload.operation === 'worldInfo' ? await evaluateWorldInfoPrompt(payload.session, payload.character, payload.chat, payload.options)
            : payload.operation === 'slashEntrySearch' ? evaluateSlashEntrySearch(payload.input)
            : payload.operation === 'slashRegex' ? evaluateSlashRegex(payload.input) : payload.operation === 'displayBatch' ? payload.rows.map((row: any) => {
            const context = payload.contexts[row.contextIndex];
            return evaluateNativeText(payload.session, context.character, payload.chat, { ...payload.options, ...context.options, messages: [row.message] });
        }) : payload.operation === 'text'
            ? await evaluateNativeText(payload.session, payload.character, payload.chat, payload.options)
            : await buildPromptInline(payload.session, payload.character, payload.chat, payload.options);
        if (Buffer.byteLength(JSON.stringify(result)) > 33_554_432) throw new Error('Prompt result exceeds its size limit.');
        workerPort.postMessage({ id, result });
    } catch (error: any) {
        const slashEvaluation = payload.operation === 'slashRegex' || payload.operation === 'slashEntrySearch';
        workerPort.postMessage({ id, error: { status: Number(error.status) || 422, code: error.code ?? 'validation', message: error.status || slashEvaluation ? String(error.message).slice(0, 4096) : 'Native text/prompt evaluation failed. Inspect the selected scripts and configuration.', retryable: error instanceof ApiError ? error.retryable : false, details: error instanceof ApiError ? error.details : undefined } });
    } finally {
        configurePromptImageReader(undefined);
        configureWorldInfoLoadedCallback(undefined);
        configureWorldInfoScanCallback(undefined);
        configureWorldInfoActivatedCallback(undefined);
        configureWorldInfoExternalResetCallback(undefined);
        runningJob = undefined;
        const tokenRead = sourceUserInputTokenReads.get(id);
        sourceUserInputTokenReads.delete(id);
        tokenRead?.reject(new ApiError(409, 'conflict', 'Native user input token job has ended.'));
        for (const [request, pending] of textTokenReads) {
            if (pending.id !== id) continue;
            textTokenReads.delete(request);
            pending.reject(new ApiError(409, 'conflict', 'Native text token job has ended.'));
        }
        for (const [request, pending] of imageReads) {
            if (pending.id !== id) continue;
            imageReads.delete(request);
            pending.reject(new ApiError(409, 'conflict', 'Native media read job has ended.'));
        }
        for (const [request, pending] of worldInfoReads) {
            if (pending.id !== id) continue;
            worldInfoReads.delete(request);
            pending.reject(new ApiError(409, 'conflict', 'Native world-info callback job has ended.'));
        }
    }
});
