import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';
import { rememberPromptMessages } from './prompt-messages.js';
import { deserialize, serialize } from 'node:v8';
import { isMap } from 'node:util/types';
import { ApiError } from './contract.js';
import { readSettings, type HeadlessSession } from './session.js';
import { buildProviderRequest, listExtensions } from './prompt-settings.js';
import { snapshotWorldBooks } from './world-info-runtime/snapshot.js';
import type { evaluateWorldInfoPrompt } from './world-info-runtime/index.js';
import { publicConfiguration } from './redaction.js';
import type { SlashRegexRequest } from './slash-regex.js';
import type { SlashEntrySearchRequest } from './slash-fuzzy.js';
import { providerProfile } from './provider-connections.js';
import { readSourceImage } from './source-image.js';
import { readSourceAV, inspectSourceAV, type SourceAVKind } from './source-av.js';
import { worldInfoMacroEffectsSchema, type WorldInfoListeners, type WorldInfoMacroChanges, type WorldInfoMacroPacket, type WorldInfoMacroEffects, type WorldInfoLoadedLores, type WorldInfoLoadedPacket, type WorldInfoScanData, type WorldInfoScanPacket, type WorldInfoActivatedPacket, type WorldInfoExternalResetPacket } from './world-info-runtime/loaded-callback.js';
import { WorldInfoTimedEffects } from './world-info-runtime/compat/engine.js';
import { activeLogitBiasInput, tokenizerModel } from './provider-logit-bias.js';
import { providerTokenizerModel, providerMediaModels } from './provider.js';
import { countTextProviderTokens, textProviderRequest } from './provider-text.js';
import { sourceTextTokenizer } from './source-text-tokenizer.js';

export type BuiltPrompt = Record<string, any> & {
    messages: Array<Record<string, any>>;
    providerRequest: Record<string, any>;
};

export { buildProviderRequest, listExtensions } from './prompt-settings.js';

type NativeJob = {
    id: number;
    lane: NativeLane;
    runCallback?: ReturnType<typeof AsyncLocalStorage.snapshot>;
    payload: Record<string, unknown>;
    bytes: number;
    timeoutMs: number;
    timeout?: NodeJS.Timeout;
    resolve(value: unknown): void;
    reject(error: unknown): void;
    readImage?: (url: string, kind?: SourceAVKind) => string;
    imageRequests: number;
    imageBytes: number;
    rasterBytes: number;
    onWorldInfoEntriesLoaded?: WorldInfoListeners['onWorldInfoEntriesLoaded'];
    onWorldInfoScanDone?: WorldInfoListeners['onWorldInfoScanDone'];
    onWorldInfoActivated?: WorldInfoListeners['onWorldInfoActivated'];
    onWorldInfoExternalReset?: WorldInfoListeners['onWorldInfoExternalReset'];
    publishWorldInfoMacroEffects?: (effects: WorldInfoMacroEffects) => Promise<void>;
    onHelperInputPrepared?: () => Promise<WorldInfoMacroChanges | void>;
    onSourceUserInputTokens?: (text: string, signal: AbortSignal) => Promise<number>;
    sourceUserInputTokenRequested: boolean;
    onSourceTextTokens?: (text: string, padding: number | undefined, signal: AbortSignal) => Promise<number>;
    sourceTextTokenRequests: number;
    sourceTextTokenInFlight: boolean;
    signal?: AbortSignal;
    controller: AbortController;
    onAbort(): void;
    worldInfoRequest: number;
    worldInfoRequests: number;
    worldInfoInFlight: boolean;
    worldInfoReplyBytes: number;
    worldInfoReplyRequest: number;
    settled: boolean;
};
function isWorldInfoPacket(packet: unknown): packet is WorldInfoLoadedPacket {
    if (!packet || typeof packet !== 'object' || !('value' in packet) || !('externalActivations' in packet) || !isMap(packet.externalActivations) || !('references' in packet) || !Array.isArray(packet.references) || packet.references.some((reference: unknown) => reference === null || typeof reference !== 'object')) return false;
    const lores = packet.value;
    return Boolean(lores && typeof lores === 'object'
        && 'globalLore' in lores && Array.isArray(lores.globalLore)
        && 'characterLore' in lores && Array.isArray(lores.characterLore)
        && 'chatLore' in lores && Array.isArray(lores.chatLore)
        && 'personaLore' in lores && Array.isArray(lores.personaLore));
}
function isWorldInfoScanPacket(packet: unknown): packet is WorldInfoScanPacket {
    if (!packet || typeof packet !== 'object' || !('value' in packet) || !('externalActivations' in packet) || !isMap(packet.externalActivations) || !('references' in packet) || !Array.isArray(packet.references) || packet.references.some((reference: unknown) => reference === null || typeof reference !== 'object')) return false;
    const data = packet.value;
    return Boolean(data && typeof data === 'object'
        && 'state' in data && data.state && typeof data.state === 'object'
        && 'new' in data && data.new && typeof data.new === 'object' && 'all' in data.new && Array.isArray(data.new.all) && 'successful' in data.new && Array.isArray(data.new.successful)
        && 'activated' in data && data.activated && typeof data.activated === 'object' && 'entries' in data.activated && isMap(data.activated.entries) && 'text' in data.activated && typeof data.activated.text === 'string'
        && 'sortedEntries' in data && Array.isArray(data.sortedEntries)
        && 'recursionDelay' in data && data.recursionDelay && typeof data.recursionDelay === 'object'
        && 'budget' in data && data.budget && typeof data.budget === 'object'
        && 'timedEffects' in data && data.timedEffects && typeof data.timedEffects === 'object');
}
function isWorldInfoActivatedPacket(packet: unknown): packet is WorldInfoActivatedPacket {
    return Boolean(packet && typeof packet === 'object' && 'value' in packet && Array.isArray(packet.value) && 'externalActivations' in packet && isMap(packet.externalActivations)
        && 'references' in packet && Array.isArray(packet.references) && packet.references.every((reference: unknown) => reference !== null && typeof reference === 'object'));
}
function isWorldInfoExternalResetPacket(packet: unknown): packet is WorldInfoExternalResetPacket {
    return Boolean(packet && typeof packet === 'object' && 'value' in packet && packet.value === null && 'references' in packet && Array.isArray(packet.references) && packet.references.length === 0);
}
async function invokeWorldInfoScanCallback(handler: NonNullable<WorldInfoListeners['onWorldInfoScanDone']>, packet: WorldInfoScanPacket) {
    const state = packet.value.timedEffects;
    const manager = WorldInfoTimedEffects.fromCallbackState(state);
    packet.value.timedEffects = manager;
    try { return await handler(packet.value, packet.externalActivations); } finally { packet.value.timedEffects = state; }
}
type NativeLane = { worker: Worker | null; active: NativeJob | null; queue: NativeJob[] };
const nativeLane: NativeLane = { worker: null, active: null, queue: [] };
const displayLane: NativeLane = { worker: null, active: null, queue: [] };
const tokenLane: NativeLane = { worker: null, active: null, queue: [] };
let sequence = 0, pendingBytes = 0;
const displayEvaluation = new AsyncLocalStorage<true>();
const callbackContext = new AsyncLocalStorage<'entriesLoaded' | 'scanDone' | 'activated' | 'externalReset' | 'afterCommands'>();
const callbackByteLimit = 33_554_432;
const pendingByteLimit = 67_108_864;

/** Approval rendering cannot wait behind the scanner whose browser callback it validates. */
export function withNativeDisplayEvaluation<T>(evaluate: () => Promise<T>): Promise<T> {
    return displayEvaluation.run(true, evaluate);
}
function settle(job: NativeJob, error: unknown, result: unknown = undefined) {
    if (job.settled) return;
    job.settled = true;
    clearTimeout(job.timeout);
    job.signal?.removeEventListener('abort', job.onAbort);
    job.controller.abort(error);
    pendingBytes -= job.bytes;
    job.bytes = 0;
    if (error) job.reject(error); else job.resolve(result);
}
function stopJob(job: NativeJob, error: ApiError) {
    if (job.settled) return;
    const lane = job.lane;
    if (lane.active === job) {
        const stopped = lane.worker!;
        lane.worker = null;
        lane.active = null;
        void stopped.terminate();
    } else {
        const index = lane.queue.indexOf(job);
        if (index !== -1) lane.queue.splice(index, 1);
    }
    settle(job, error);
    drain(lane);
}
async function worldInfoCallback(created: Worker, job: NativeJob, message: { worldInfoRequest?: unknown; worldInfoKind?: unknown; packet?: unknown }) {
    const lane = job.lane;
    let bytes = 0;
    try {
        const request = message.worldInfoRequest;
        const kind = message.worldInfoKind;
        if (kind !== 'entriesLoaded' && kind !== 'scanDone' && kind !== 'activated' && kind !== 'externalReset' && kind !== 'afterCommands') throw new ApiError(422, 'validation', 'Native preparation callback kind is invalid.');
        const handler = kind === 'entriesLoaded' ? job.onWorldInfoEntriesLoaded : kind === 'scanDone' ? job.onWorldInfoScanDone : kind === 'activated' ? job.onWorldInfoActivated : kind === 'afterCommands' ? job.onHelperInputPrepared : job.onWorldInfoExternalReset;
        if (!handler || typeof request !== 'number' || !Number.isSafeInteger(request) || request <= job.worldInfoRequest || job.worldInfoInFlight || job.worldInfoReplyBytes || ++job.worldInfoRequests > 32) {
            throw new ApiError(422, 'validation', 'Native world-info callback request is invalid or exceeds its request limit.');
        }
        job.worldInfoRequest = request;
        job.worldInfoInFlight = true;
        if (!(message.packet instanceof Uint8Array) || message.packet.byteLength > callbackByteLimit) throw new ApiError(413, 'validation', 'Native world-info callback request exceeds its size limit.');
        bytes = message.packet.byteLength;
        if (pendingBytes + bytes > pendingByteLimit) throw new ApiError(429, 'validation', 'Native evaluation memory queue is full.');
        job.bytes += bytes; pendingBytes += bytes;
        let packet: unknown;
        try { packet = deserialize(message.packet); } catch { throw new ApiError(422, 'validation', 'Native world-info callback request cannot be decoded.'); }
        if (!(kind === 'entriesLoaded' ? isWorldInfoPacket(packet) : kind === 'scanDone' ? isWorldInfoScanPacket(packet) : kind === 'activated' ? isWorldInfoActivatedPacket(packet) : isWorldInfoExternalResetPacket(packet))) {
            throw new ApiError(422, 'validation', 'Native world-info callback packet is invalid.');
        }
        const macroPacket = packet as WorldInfoMacroPacket;
        let onAbort!: () => void;
        const cancelled = new Promise<never>((_resolve, reject) => {
            onAbort = () => reject(job.controller.signal.reason);
            job.controller.signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
            if (job.controller.signal.aborted) throw job.controller.signal.reason;
            if (macroPacket.macroEffects && job.publishWorldInfoMacroEffects) {
                const effects = worldInfoMacroEffectsSchema.parse(macroPacket.macroEffects);
                if (effects.localDirty || effects.globalDirty) await Promise.race([job.publishWorldInfoMacroEffects(effects), cancelled]);
                macroPacket.macroEffectsPublished = true;
            }
            delete macroPacket.macroEffects;
            if (job.controller.signal.aborted) throw job.controller.signal.reason;
            const changes = await Promise.race([callbackContext.run(kind, () => kind === 'entriesLoaded'
                ? job.onWorldInfoEntriesLoaded!((packet as WorldInfoLoadedPacket).value, (packet as WorldInfoLoadedPacket).externalActivations)
                : kind === 'scanDone' ? invokeWorldInfoScanCallback(job.onWorldInfoScanDone!, packet as WorldInfoScanPacket)
                    : kind === 'activated' ? job.onWorldInfoActivated!((packet as WorldInfoActivatedPacket).value, (packet as WorldInfoActivatedPacket).externalActivations)
                        : kind === 'afterCommands' ? job.onHelperInputPrepared!() : job.onWorldInfoExternalReset!()), cancelled]);
            if (changes) macroPacket.macroChanges = changes;
        } finally {
            job.controller.signal.removeEventListener('abort', onAbort);
        }
        if (created !== lane.worker || lane.active !== job || job.settled) return;
        let reply: Buffer;
        try { reply = serialize(packet); } catch { throw new ApiError(422, 'validation', 'Native world-info callback reply cannot be transferred safely.'); }
        if (reply.byteLength > callbackByteLimit) throw new ApiError(413, 'validation', 'Native world-info callback reply exceeds its size limit.');
        if (pendingBytes + reply.byteLength > pendingByteLimit) throw new ApiError(429, 'validation', 'Native evaluation memory queue is full.');
        job.bytes += reply.byteLength; pendingBytes += reply.byteLength;
        job.worldInfoReplyBytes = reply.byteLength;
        job.worldInfoReplyRequest = request;
        created.postMessage({ id: job.id, worldInfoReply: request, packet: reply });
    } catch (error: unknown) {
        if (created === lane.worker && lane.active === job && !job.settled) stopJob(job, error instanceof ApiError ? error : new ApiError(422, 'validation', error instanceof Error ? error.message : 'Native world-info callback failed.'));
    } finally {
        if (!job.settled) { job.bytes -= bytes; pendingBytes -= bytes; }
        job.worldInfoInFlight = false;
    }
}
/** A staged source row awaits the credential-free token lane, not the prompt worker itself. */
async function sourceUserInputTokens(created: Worker, job: NativeJob, message: { text?: unknown }) {
    const lane = job.lane;
    let bytes = 0;
    try {
        if (!job.onSourceUserInputTokens || job.sourceUserInputTokenRequested || typeof message.text !== 'string' || Buffer.byteLength(message.text, 'utf8') > 1_048_576) {
            throw new ApiError(422, 'validation', 'Native user input token request is invalid.');
        }
        bytes = Buffer.byteLength(message.text, 'utf8');
        if (pendingBytes + bytes > pendingByteLimit) throw new ApiError(429, 'validation', 'Native evaluation memory queue is full.');
        job.bytes += bytes; pendingBytes += bytes;
        job.sourceUserInputTokenRequested = true;
        const count = await job.onSourceUserInputTokens(message.text, job.controller.signal);
        if (created !== lane.worker || lane.active !== job || job.settled) return;
        if (!Number.isSafeInteger(count) || count < 0) throw new ApiError(422, 'validation', 'Native user input token result is invalid.');
        created.postMessage({ id: job.id, sourceUserInputTokenReply: count });
    } catch (error: unknown) {
        if (created === lane.worker && lane.active === job && !job.settled) stopJob(job, error instanceof ApiError ? error : new ApiError(422, 'validation', 'Native user input token counting failed.'));
    } finally {
        if (!job.settled) { job.bytes -= bytes; pendingBytes -= bytes; }
    }
}
async function sourceTextTokens(created: Worker, job: NativeJob, message: { sourceTextTokenRequest?: unknown; text?: unknown; padding?: unknown }) {
    let bytes = 0;
    let charged = false;
    try {
        if (!job.onSourceTextTokens || job.sourceTextTokenInFlight || message.sourceTextTokenRequest !== job.sourceTextTokenRequests + 1 || job.sourceTextTokenRequests >= 40000 || typeof message.text !== 'string' || message.padding !== undefined && (typeof message.padding !== 'number' || !Number.isFinite(message.padding))) throw new ApiError(422, 'validation', 'Native text token request is invalid.');
        bytes = Buffer.byteLength(message.text, 'utf8');
        if (bytes > 1_048_576) throw new ApiError(413, 'validation', 'Native text token request exceeds 1 MiB.');
        if (pendingBytes + bytes > pendingByteLimit) throw new ApiError(429, 'validation', 'Native evaluation memory queue is full.');
        job.bytes += bytes; pendingBytes += bytes; charged = true;
        job.sourceTextTokenRequests++;
        job.sourceTextTokenInFlight = true;
        const count = await job.onSourceTextTokens(message.text, message.padding as number | undefined, job.controller.signal);
        if (created !== job.lane.worker || job.lane.active !== job || job.settled) return;
        if (!Number.isFinite(count)) throw new ApiError(422, 'validation', 'Native text token result is invalid.');
        created.postMessage({ id: job.id, sourceTextTokenReply: message.sourceTextTokenRequest, count });
    } catch (error: unknown) {
        if (created === job.lane.worker && job.lane.active === job && !job.settled) stopJob(job, error instanceof ApiError ? error : new ApiError(422, 'validation', 'Native text token counting failed.'));
    } finally {
        if (!job.settled && charged) { job.bytes -= bytes; pendingBytes -= bytes; }
        job.sourceTextTokenInFlight = false;
    }
}

function drain(lane: NativeLane) {
    if (lane.active || lane.queue.length === 0) return;
    if (!lane.worker) {
        let created: Worker;
        try {
            const workerFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'prompt-worker.js');
            created = new Worker(pathToFileURL(workerFile), { resourceLimits: { maxOldGenerationSizeMb: 256 }, execArgv: process.execArgv.filter(arg => !arg.startsWith('--input-type')) });
        } catch {
            settle(lane.queue.shift()!, new ApiError(422, 'validation', 'Native evaluation worker could not start.'));
            queueMicrotask(() => drain(lane));
            return;
        }
        lane.worker = created;
        created.on('message', message => {
            const job = lane.active;
            if (created !== lane.worker || !job || message.id !== job.id) return;
            if (Object.hasOwn(message, 'worldInfoReplyAck')) {
                if (message.worldInfoReplyAck !== job.worldInfoReplyRequest || !job.worldInfoReplyBytes) {
                    stopJob(job, new ApiError(422, 'validation', 'Native world-info callback reply acknowledgement is invalid.'));
                    return;
                }
                job.bytes -= job.worldInfoReplyBytes;
                pendingBytes -= job.worldInfoReplyBytes;
                job.worldInfoReplyBytes = 0;
                return;
            }
            if (Object.hasOwn(message, 'sourceTextTokenRequest')) {
                if (job.runCallback) void job.runCallback(sourceTextTokens, created, job, message);
                else stopJob(job, new ApiError(422, 'validation', 'Unexpected native text token request.'));
                return;
            }
            if (Object.hasOwn(message, 'sourceUserInputTokenRequest')) {
                if (job.runCallback) void job.runCallback(sourceUserInputTokens, created, job, message);
                else stopJob(job, new ApiError(422, 'validation', 'Unexpected native user input token request.'));
                return;
            }
            if (Object.hasOwn(message, 'worldInfoRequest')) {
                // A warm worker's message port belongs to its first caller, not the active turn.
                if (job.runCallback) void job.runCallback(worldInfoCallback, created, job, message);
                else stopJob(job, new ApiError(422, 'validation', 'Unexpected native preparation callback.'));
                return;
            }
            if (Object.hasOwn(message, 'imageRequest')) {
                try {
                    if (!job.readImage || !Number.isSafeInteger(message.imageRequest) || message.imageRequest <= 0 || ++job.imageRequests > 128 || message.kind !== undefined && message.kind !== 'audio' && message.kind !== 'video') throw new ApiError(422, 'validation', 'Native media read is unavailable or exceeds its request limit.');
                    const image = job.readImage(message.url, message.kind);
                    const bytes = Buffer.byteLength(image);
                    if (message.kind === undefined && (job.rasterBytes += bytes) > 8 * 1024 * 1024) throw new ApiError(413, 'validation', 'Native image transfers exceed their memory limit.');
                    if (job.imageBytes + bytes > 24 * 1024 * 1024 || pendingBytes + bytes > 67_108_864) throw new ApiError(413, 'validation', 'Native media transfers exceed their memory limit.');
                    job.imageBytes += bytes; job.bytes += bytes; pendingBytes += bytes;
                    created.postMessage({ id: job.id, imageReply: message.imageRequest, image });
                } catch (error: unknown) {
                    created.postMessage({ id: job.id, imageReply: message.imageRequest, error: { status: error instanceof ApiError ? error.status : 422, code: error instanceof ApiError ? error.code : 'validation', message: error instanceof ApiError ? error.message : 'Native image read failed.' } });
                }
                return;
            }
            lane.active = null; created.unref();
            settle(job, message.error ? new ApiError(message.error.status, message.error.code, message.error.message, message.error) : null, message.result);
            drain(lane);
        });
        const failed = () => {
            if (created !== lane.worker) return;
            lane.worker = null;
            if (lane.active) { const job = lane.active; lane.active = null; settle(job, new ApiError(422, 'validation', 'Native evaluation worker stopped.')); }
            drain(lane);
        };
        created.on('error', failed); created.on('exit', failed); created.unref();
    }
    const job = lane.queue.shift()!;
    lane.active = job;
    job.timeout = setTimeout(() => {
        if (lane.active !== job) return;
        stopJob(job, new ApiError(422, 'validation', 'Native text/prompt evaluation exceeded its time limit.'));
    }, job.timeoutMs);
    const worker = lane.worker;
    try { worker.ref(); worker.postMessage({ id: job.id, payload: job.payload, sourceTextTokens: Boolean(job.onSourceTextTokens), worldInfoEntriesLoaded: Boolean(job.onWorldInfoEntriesLoaded), worldInfoScanDone: Boolean(job.onWorldInfoScanDone), worldInfoActivated: Boolean(job.onWorldInfoActivated), worldInfoExternalReset: Boolean(job.onWorldInfoExternalReset), helperInputPrepared: Boolean(job.onHelperInputPrepared), worldInfoMacroEffects: Boolean(job.publishWorldInfoMacroEffects) }); } catch {
        lane.active = null; worker.unref();
        settle(job, new ApiError(422, 'validation', 'Prompt preparation input cannot be transferred safely.'));
        drain(lane);
    }
}
function cancellationError(operation: unknown, reason?: unknown) {
    if (reason instanceof ApiError) return reason;
    const subject = operation === 'tokenCount' ? 'token counting' : operation === 'tokenTrim' ? 'token trimming' : 'evaluation';
    return new ApiError(409, 'conflict', `Native ${subject} was cancelled.`);
}
function execute(payload: Record<string, unknown>, timeoutMs = 10000, readImage?: NativeJob['readImage'], onWorldInfoEntriesLoaded?: WorldInfoListeners['onWorldInfoEntriesLoaded'], signal?: AbortSignal, onWorldInfoScanDone?: WorldInfoListeners['onWorldInfoScanDone'], onWorldInfoActivated?: WorldInfoListeners['onWorldInfoActivated'], onWorldInfoExternalReset?: WorldInfoListeners['onWorldInfoExternalReset'], publishWorldInfoMacroEffects?: (effects: WorldInfoMacroEffects) => Promise<void>, onHelperInputPrepared?: NativeJob['onHelperInputPrepared'], onSourceUserInputTokens?: NativeJob['onSourceUserInputTokens'], onSourceTextTokens?: NativeJob['onSourceTextTokens']) {
    const callbackKind = callbackContext.getStore();
    const lane = displayEvaluation.getStore() ? displayLane : payload.operation === 'tokenCount' || payload.operation === 'tokenTrim' || payload.operation === 'textTokenCount' ? tokenLane : nativeLane;
    if (lane === displayLane && (payload.operation !== 'text' && payload.operation !== 'displayBatch' || (payload.options as { mode?: unknown } | undefined)?.mode !== 'display')) throw new ApiError(409, 'conflict', 'Browser integrity evaluations only support native display rendering.');
    if (callbackKind && lane !== displayLane && lane !== tokenLane) throw new ApiError(409, 'conflict', `Native evaluations cannot be started from a ${callbackKind === 'entriesLoaded' ? 'WORLDINFO_ENTRIES_LOADED' : callbackKind === 'scanDone' ? 'WORLDINFO_SCAN_DONE' : callbackKind === 'activated' ? 'WORLD_INFO_ACTIVATED' : callbackKind === 'afterCommands' ? 'GENERATION_AFTER_COMMANDS' : 'world-info external reset'} callback.`);
    if (signal?.aborted) throw cancellationError(payload.operation, signal.reason);
    if (nativeLane.queue.length + displayLane.queue.length + tokenLane.queue.length >= 32) throw new ApiError(429, 'validation', 'Native evaluation queue is full.');
    const bytes = Buffer.byteLength(JSON.stringify(payload));
    if (bytes > 67_108_864) throw new ApiError(422, 'validation', 'Prompt preparation input exceeds its size limit.');
    if (pendingBytes + bytes > 67_108_864) throw new ApiError(429, 'validation', 'Native evaluation memory queue is full.');
    // Promise.withResolvers is unavailable on the supported Node 20 runtime.
    return new Promise((resolve, reject) => {
        const job: NativeJob = { id: ++sequence, lane, payload,
            runCallback: onWorldInfoEntriesLoaded || onWorldInfoScanDone || onWorldInfoActivated || onWorldInfoExternalReset || onHelperInputPrepared || onSourceUserInputTokens || onSourceTextTokens ? AsyncLocalStorage.snapshot() : undefined,
            bytes, timeoutMs, resolve, reject, readImage, imageRequests: 0, imageBytes: 0, rasterBytes: 0, onWorldInfoEntriesLoaded, onWorldInfoScanDone, onWorldInfoActivated, onWorldInfoExternalReset, publishWorldInfoMacroEffects, onHelperInputPrepared, onSourceUserInputTokens, sourceUserInputTokenRequested: false, onSourceTextTokens, sourceTextTokenRequests: 0, sourceTextTokenInFlight: false, signal, controller: new AbortController(), worldInfoRequest: 0, worldInfoRequests: 0, worldInfoInFlight: false, worldInfoReplyBytes: 0, worldInfoReplyRequest: 0, settled: false, onAbort() {
            stopJob(job, cancellationError(payload.operation, signal?.reason));
        } };
        pendingBytes += bytes;
        lane.queue.push(job);
        signal?.addEventListener('abort', job.onAbort, { once: true });
        if (signal?.aborted) job.onAbort(); else drain(lane);
    });
}
export async function buildPrompt(session: any, character: any, chat: any, options: any) {
    const textCompletion = session.settings.main_api !== 'openai';
    if (!textCompletion) providerProfile(session.settings.oai_settings?.chat_completion_source ?? 'openai');
    const request: Record<string, any> = textCompletion ? {} : buildProviderRequest(session, [], options.overrides ?? {});
    if (!textCompletion) await prepareProviderLogitBias(session, request, options.worldInfoSignal);
    request.user_name = String(session.userName || 'User');
    request.char_name = options.groupContext && options.groupContext.characterIndex === undefined ? '' : String(character.name || 'Character');
    if (request.custom_prompt_post_processing) {
        const groupContext = options.groupContext;
        request.group_names = Array.isArray(groupContext?.group?.members)
            ? groupContext.group.members.map((avatar: string) => groupContext.characters.find((member: any) => member.avatar === avatar)?.name).filter(Boolean)
            : [];
    }
    const { readSourceIgnoredMessages, onWorldInfoEntriesLoaded: loaded, onWorldInfoScanDone: scanned, onWorldInfoActivated: activated, onWorldInfoExternalReset: reset, onHelperInputPrepared: prepared, onSourceUserInputTokens, publishWorldInfoMacroEffects, worldInfoSignal, ...workerOptions } = options;
    // Symbols cannot cross structuredClone. Capture only private source indices,
    // and refresh them after every awaited source callback, even without macro edits.
    const sourceOffset = Object.hasOwn(chat[0] ?? {}, 'chat_metadata') ? 1 : 0;
    workerOptions.sourceIgnoredMessages = readSourceIgnoredMessages ? readSourceIgnoredMessages() : options.sourceIgnoredMessages
        ?? chat.slice(sourceOffset).flatMap((row: { extra?: Record<symbol, unknown> } | null, index: number) => row?.extra?.[Symbol.for('ignore')] ? [index] : []);
    const refreshIgnored = <Args extends unknown[]>(handler: ((...args: Args) => Promise<WorldInfoMacroChanges | void>) | undefined) => handler && (async (...args: Args) => {
        const changes = await handler(...args);
        return readSourceIgnoredMessages ? { ...(changes || {}), ignoredMessages: readSourceIgnoredMessages() } : changes;
    });
    const onWorldInfoEntriesLoaded = refreshIgnored(loaded);
    const onWorldInfoScanDone = refreshIgnored(scanned);
    const onWorldInfoActivated = refreshIgnored(activated);
    const onWorldInfoExternalReset = refreshIgnored(reset);
    const onHelperInputPrepared = refreshIgnored(prepared);
    const worldInfoTokenizer = textCompletion ? undefined : await providerTokenizerModel(session) ?? tokenizerModel(session.settings.oai_settings ?? {});
    const sourceCallbacks = options.preview !== true || options.sourceDryRun === true;
    const readMedia: NativeJob['readImage'] = options.sourceQuiet || options.sourceOrdinary || options.helperImage ? (url, kind) => {
        if (!kind) return readSourceImage(session, url);
        const value = readSourceAV(session, url);
        inspectSourceAV(value, kind);
        return value;
    } : undefined;
    const result = await execute({ session: evaluationSession(session, options.overrides), character, chat, options: { ...workerOptions, sourceMediaModels: providerMediaModels(session), _worldInfoTokenizerModel: worldInfoTokenizer, extensions: listExtensions(session), _books: snapshotWorldBooks(session, character, chat, options.characterId) } }, 10000, readMedia, sourceCallbacks ? onWorldInfoEntriesLoaded : undefined, worldInfoSignal, sourceCallbacks ? onWorldInfoScanDone : undefined, options.preview === true ? undefined : onWorldInfoActivated, sourceCallbacks ? onWorldInfoExternalReset : undefined, options.preview === true ? undefined : publishWorldInfoMacroEffects, sourceCallbacks ? onHelperInputPrepared : undefined, onSourceUserInputTokens, textCompletion && sourceTextTokenizer(session.settings) === 'api' ? (text, padding, signal) => countSourceTokens(session, { text, padding }, signal) : undefined) as any;
    const { promptLayout, ...fields } = result;
    const textOverrides = { ...options.overrides, stop: result.stops, ...(result.guidanceScale === undefined ? {} : { guidance_scale: result.guidanceScale }), ...(result.negativePrompt === undefined ? {} : { negative_prompt: result.negativePrompt }) };
    const built: BuiltPrompt = { ...fields, providerRequest: textCompletion ? textProviderRequest(session, result.prompt, textOverrides, options.type) : { ...request, messages: result.messages } };
    if (promptLayout) {
        const groupId = options.groupContext?.group?.id;
        rememberPromptMessages(built, promptLayout, { chatId: options.chatId, ...(groupId ? { groupId } : { characterId: options.characterId }) });
    }
    return built;
}

/** Convert the captured active preset before final public settings callbacks. */
export async function prepareProviderLogitBias(session: { settings: Record<string, any> }, request: Record<string, any>, signal?: AbortSignal): Promise<void> {
    const input = activeLogitBiasInput(session, request);
    if (!input) return;
    const observedModel = await providerTokenizerModel(session);
    if (observedModel) input.model = observedModel;
    const bias = await execute({ operation: 'logitBias', input }, 10000, undefined, undefined, signal) as Record<string, number>;
    if (Object.keys(bias).length) request.logit_bias = bias;
}
/** Pure source counting has its own lane so awaited scanner callbacks cannot deadlock. */
export async function countSourceTokens(session: { settings: Record<string, any>; directories?: HeadlessSession['directories'] }, input: { text: string; padding?: number }, signal?: AbortSignal): Promise<number> {
    if (typeof input?.text !== 'string') throw new ApiError(422, 'validation', 'Source token counting requires a text string.');
    if (Buffer.byteLength(input.text, 'utf8') > 1_048_576) throw new ApiError(413, 'validation', 'Source token counting text exceeds 1 MiB.');
    if (input.padding !== undefined && (typeof input.padding !== 'number' || !Number.isFinite(input.padding))) throw new ApiError(422, 'validation', 'Source token counting padding must be a finite number.');
    if (signal?.aborted) throw cancellationError('tokenCount', signal.reason);
    if (session.settings.main_api !== 'openai') {
        if (!input.text) return 0;
        const model = sourceTextTokenizer(session.settings);
        const count = model === 'api' ? await countTextProviderTokens(session as HeadlessSession, input.text, signal)
            : await execute({ operation: 'textTokenCount', input: { text: input.text, model } }, 10000, undefined, undefined, signal) as number;
        return count + (input.padding ?? 0);
    }
    const text = input.text;
    const savedPadding = session.settings.power_user?.token_padding ?? 64;
    const padding = input.padding !== undefined && input.padding === savedPadding ? input.padding : undefined;
    const needsModel = text.length > 0 && padding === undefined;
    const fallbackModel = needsModel ? tokenizerModel(session.settings.oai_settings ?? {}) : undefined;
    const model = needsModel ? await providerTokenizerModel(session) ?? fallbackModel : undefined;
    return execute({ operation: 'tokenCount', input: { text, model, padding } }, 10000, undefined, undefined, signal) as Promise<number>;
}
/** Pure trimming shares the isolated token lane and never forwards provider credentials. */
export async function trimSourceTokens(session: { settings: Record<string, any>; directories?: HeadlessSession['directories'] }, input: { text: string; limit: number; direction?: string }, signal?: AbortSignal): Promise<string> {
    if (typeof input?.text !== 'string' || typeof input.limit !== 'number' || input.direction !== undefined && typeof input.direction !== 'string') throw new ApiError(422, 'validation', 'Source token trimming requires text, a numeric limit and an optional direction.');
    if (Buffer.byteLength(input.text, 'utf8') > 1_048_576) throw new ApiError(413, 'validation', 'Source token trimming text exceeds 1 MiB.');
    if (signal?.aborted) throw cancellationError('tokenTrim', signal.reason);
    if (!input.text || input.limit <= 0) return '';
    if (Number.isNaN(input.limit)) return input.text;
    if (session.settings.main_api !== 'openai') throw new ApiError(422, 'unsupported', 'Text-completion token trimming is not bound to a source decoder.');
    const model = await providerTokenizerModel(session) ?? tokenizerModel(session.settings.oai_settings ?? {});
    return execute({ operation: 'tokenTrim', input: { ...input, model } }, 10000, undefined, undefined, signal) as Promise<string>;
}
export function runNativeText(session: any, character: any, chat: any, options: any) {
    return execute({ operation: 'text', session: evaluationSession(session), character, chat, options: { ...options, extensions: options.extensions ?? listExtensions(session) } });
}

export async function runNativeWorldInfo(session: HeadlessSession, character: Record<string, unknown>, chat: Record<string, unknown>[],
    options: { characterId?: string; preview: boolean; direct: { messages: string[]; maxContext: number; globalScanData?: Record<string, string> } } & Record<string, unknown>,
    listeners: WorldInfoListeners | undefined, signal: AbortSignal) {
    const tokenizer = session.settings.main_api === 'openai' ? await providerTokenizerModel(session) ?? tokenizerModel(session.settings.oai_settings ?? {}) : undefined;
    signal.throwIfAborted();
    const job = { operation: 'worldInfo', session: evaluationSession(session), character, chat, options: {
        ...options, sourceDryRun: options.preview, _worldInfoTokenizerModel: tokenizer,
        extensions: listExtensions(session), _books: snapshotWorldBooks(session, character, chat, options.characterId),
    } };
    return execute(job, 10000, undefined, listeners?.onWorldInfoEntriesLoaded, signal, listeners?.onWorldInfoScanDone,
        options.preview ? undefined : listeners?.onWorldInfoActivated, listeners?.onWorldInfoExternalReset, undefined, undefined, undefined,
        session.settings.main_api !== 'openai' && sourceTextTokenizer(session.settings) === 'api' ? (text, padding, signal) => countSourceTokens(session, { text, padding }, signal) : undefined) as ReturnType<typeof evaluateWorldInfoPrompt>;
}

/** Evaluate display rows in one worker admission with an independent macro frame per row. */
export function runNativeDisplayBatch(session: any, chat: any, contexts: any, rows: any, options: any) {
    return execute({ operation: 'displayBatch', session: evaluationSession(session), chat, contexts, rows, options: { ...options, extensions: listExtensions(session) } });
}
/** Slash regex operations share the bounded worker, never session data or provider credentials. */
export function runNativeSlashRegex(input: SlashRegexRequest): Promise<string> {
    return execute({ operation: 'slashRegex', input }, 2000) as Promise<string>;
}
/** Lorebook searches use the same deadline and isolation as untrusted Slash regex. */
export function runNativeSlashEntrySearch(input: SlashEntrySearchRequest): Promise<unknown> {
    return execute({ operation: 'slashEntrySearch', input }, 2000);
}
function evaluationSession(session: any, overrides: Record<string, any> = {}) {
    const live = session.directories?.root && fs.existsSync(path.join(session.directories.root, 'settings.json')) ? readSettings(session.directories) : session.settings;
    const oai = session.settings.oai_settings ?? {};
    const safeOai = Object.fromEntries(['chat_completion_source', 'openai_model', 'custom_model', 'claude_model', 'google_model', 'openrouter_model', 'deepseek_model', 'xai_model', 'azure_openai_model', 'vertexai_model', 'perplexity_model', 'openai_max_context', 'openai_max_tokens', 'prompts', 'prompt_order', 'new_chat_prompt', 'new_example_chat_prompt', 'personality_format', 'scenario_format', 'use_sysprompt', 'preset_settings_openai', 'new_group_chat_prompt', 'wi_format', 'group_nudge_prompt', 'impersonation_prompt', 'continue_prefill', 'continue_nudge_prompt', 'assistant_prefill', 'send_if_empty', 'names_behavior', 'squash_system_messages', 'show_thoughts', 'tool_reasoning_mode', 'function_calling', 'tool_call_recurse_limit'].filter(key => key in oai).map(key => [key, oai[key]]));
    for (const key of ['media_inlining', 'inline_image_quality']) if (key in oai) safeOai[key] = oai[key];
    safeOai.extensions = { regex_scripts: oai.extensions?.regex_scripts ?? [] };
    const extensions = session.extensionSettings ?? {};
    const safeExtensions = Object.fromEntries(['regex', 'disabledExtensions', 'character_allowed_regex', 'preset_allowed_regex', 'note', 'cfg'].filter(key => key in extensions).map(key => [key, extensions[key]]));
    safeExtensions.variables = { global: live.extension_settings?.variables?.global ?? {} };
    const powerUser = publicConfiguration(session.settings.power_user ?? {});
    if (session.settings.main_api === 'openai') { delete powerUser.tokenizer; delete powerUser.token_padding; }
    const settings: Record<string, any> = { main_api: session.settings.main_api, max_context: session.settings.max_context, amount_gen: session.settings.amount_gen, oai_settings: safeOai, power_user: powerUser, world_info_settings: session.settings.world_info_settings, extension_settings: safeExtensions, tag_map: session.settings.tag_map };
    if (settings.main_api === 'novel' && typeof session.settings.nai_settings?.model_novel === 'string') {
        settings.nai_settings = { model_novel: session.settings.nai_settings.model_novel };
        if (typeof session.settings._novelTier === 'number') settings._novelTier = session.settings._novelTier;
    }
    if (settings.main_api !== 'openai') {
        for (const key of ['nai_settings', 'kai_settings', 'textgenerationwebui_settings', 'horde_settings']) {
            const value = publicConfiguration(session.settings[key] ?? {});
            for (const field of Object.keys(value)) if (/url|server|header|proxy/i.test(field)) delete value[field];
            settings[key] = value;
        }
    }
    return { settings, extensionSettings: safeExtensions, userName: session.userName, directories: {} };
}
