import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { takePromptMessages } from './prompt-messages.js';
import type { Request } from 'express';
import { z } from 'zod';
import { ApiError, requireObject } from './contract.js';
import { createNativeGenerationApi, type NativeGenerationBridge, type NativeGenerateResult, type NativeGenerationOptions } from './tavern-helper-generation.js';
import { admitBrowserExecutionOperation, finishBrowserExecutionOperation, type BrowserExecutionOwnerIdentity, type BrowserExecutionOperationReceipt } from './tavern-helper-browser-owner.js';
import { assertChatIdle, captureGenerationMacroVariables, generationUrls, getGenerationByClient, onGenerationCancellation, shouldStopGeneration, type GenerationRecord } from './generation-store.js';
import { claimClientToolBatch, claimClientToolCall, submitClientToolCallResult } from './client-tools.js';
import { createMacroContext, persistMacroEffects } from './macros.js';
import { createSession, readCharacterSync, type HeadlessSession } from './session.js';
import { readHelperMacroConversation } from './tavern-helper-context.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { redactProviderText } from './redaction.js';
import { BROWSER_PROMPT_OPERATIONS, createBrowserPromptService } from './tavern-helper-browser-prompts.js';
import { createSourceRawGeneration, validateSourceRawMessages, type SourceRawResult } from './source-raw-generation.js';
import { validateSourceQuietMessages } from './source-quiet-messages.js';
import { createSourceQuietGeneration, type SourceQuietGeneration, type SourceQuietTranscriptPublication } from './source-quiet-generation.js';
import { event_types } from './extension-runtime/events.js';
import { createWorldInfoGraphCodec } from './world-info-runtime/callback-graph.js';
import { createSourceOrdinaryGeneration, type SourceOrdinaryResult } from './source-ordinary-generation.js';
import { createBrowserGenerationConsent } from './tavern-helper-browser-generation-consent.js';
import type { WorldInfoListeners } from './world-info-runtime/loaded-callback.js';
import type { SourceOrdinaryTranscriptPublication, SourceStreamResult } from './source-stream-types.js';
import { sourceAttachmentFiles } from './source-text-attachments.js';

export const BROWSER_GENERATION_OPERATIONS: Record<string, true> = { 'generation.start': true, 'generation.poll': true, 'generation.ack': true, 'generation.ack.chunk': true, 'generation.cancel': true, 'generation.models': true, 'generation.proxies': true, 'generation.toolBatch.claim': true, 'generation.toolCall.claim': true, 'generation.toolCall.result': true, ...BROWSER_PROMPT_OPERATIONS };
export const BROWSER_GENERATION_CHUNK_LENGTH = 262144;
const ACK_CHUNK_LENGTH = 262144;
const WORLD_INFO_GRAPH_LIMIT = 33554432;
export const MAX_BROWSER_GENERATION_RESPONSE_BYTES = 64 * 1024 * 1024;
export const MAX_BROWSER_GENERATION_ARGUMENT_BYTES = 6 * 1024 * 1024;
export const MAX_BROWSER_GENERATION_RETAINED_BYTES = 128 * 1024 * 1024;
export const MAX_BROWSER_GENERATION_INVOCATIONS = 128;
export const MAX_BROWSER_GENERATION_ACTIVE = 8;
export const MAX_BROWSER_GENERATION_CALLBACKS = 16384;
const MAX_PENDING_CALLBACKS = 4;
const ORDINARY_POSTCOMMIT_EVENTS = ['message_sent', 'user_message_rendered', 'message_received', 'character_message_rendered', 'generation_ended'];
const INVOCATION_HEADROOM_BYTES = 8192;
export type BrowserGenerationService = { dispatch(operation: string, value: unknown): Promise<unknown>; consent(action: 'prepare' | 'decide', value: unknown): Promise<unknown>; macroCallback(value: unknown): GenerationRecord | undefined; observe(invocationId: unknown): BrowserGenerationObservation | undefined; observeRetired(value: unknown): Promise<unknown>; dispose(): void };
const MARKER = '__nativeGenerationFilter';
const pending = Object.freeze({ state: 'pending' });
const conflict = (message: string) => new ApiError(409, 'conflict', message, { retryable: false });
const invalid = (message: string) => new ApiError(400, 'validation', message, { retryable: false });
const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const sourceStreamResultSchema = z.object({
    text: z.string().max(8_388_608), reasoning: z.string().max(8_388_608),
    reasoningDuration: z.number().finite().nonnegative().nullable(),
    reasoningType: z.enum(['model', 'parsed', 'manual', 'edited']).optional(),
    tokenCount: z.number().int().nonnegative().safe().optional(),
    timeToFirstToken: z.number().finite().nonnegative().nullable(),
    swipes: z.array(z.object({ text: z.string().max(8_388_608), extra: z.object({ reasoning: z.string().max(8_388_608).optional(), reasoning_duration: z.number().finite().nonnegative().nullable().optional(), reasoning_type: z.enum(['model', 'parsed', 'manual', 'edited']).optional() }).strict().optional() }).strict()).max(127),
}).strict();
const textPromptMessagesSchema = z.array(z.object({ message: z.string(), extensionPrompts: z.array(z.string()), injected: z.boolean() }).strict());
const textApis = ['kobold', 'koboldhorde', 'novel', 'textgenerationwebui'];
const textCombineEvents = ['generate_before_combine_prompts', 'generate_after_combine_prompts'];

function validateTextEventBody(value: unknown, original: Record<string, unknown>, mainApi: string): Record<string, unknown> {
    const body = requireObject(value, 'Source final text data');
    if (body.main_api !== mainApi || body.main_api !== original.main_api || body.api_type !== original.api_type) throw invalid('Text callbacks cannot change the admitted backend.');
    if (typeof body[mainApi === 'novel' ? 'input' : 'prompt'] !== 'string') throw invalid('Source final text data requires a text prompt.');
    const inspect = (value: unknown): void => {
        if (Array.isArray(value)) { for (const item of value) inspect(item); return; }
        if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) {
            if (/url|server|header|authorization|password|secret|proxy/i.test(key) || /^(api_?key|key|token|access_token)$/i.test(key) || ['__proto__', 'constructor', 'prototype', 'messages'].includes(key)) throw invalid('Text callbacks may not change connections or contain credentials.');
            inspect(item);
        }
    };
    inspect(body);
    return { ...body };
}
const sourceOrdinaryInputSchema = z.union([z.string().max(1_048_576), z.object({ input: z.string().max(1_048_576), files: z.array(z.unknown()).max(100) }).strict()]);

function validatePromptMessages(value: unknown, original: unknown) {
    if (Array.isArray(original) && original.some(message => message && typeof message === 'object' && (message.role === 'tool' || Object.hasOwn(message, 'tool_calls') || Object.hasOwn(message, 'function_call')))) {
        if (!isDeepStrictEqual(value, original)) throw invalid('Prompt callbacks cannot replace an admitted tool conversation.');
        return original;
    }
    return validateSourceQuietMessages(value);
}

type Start = { invocationId: string; method: 'generate' | 'generateRaw' | 'sourceRawData' | 'sourceRaw' | 'sourceQuiet' | 'sourceOrdinary'; config: Record<string, unknown>; ignoredMessages?: number[] };
export type BrowserGenerationObservation = { requestId: string; clientRequestId: string; status: string; seq: number; committed: boolean; drained: boolean; cancelOutcome: unknown; snapshotUrl: string; eventUrl: string; cancelUrl: string };
type Failure = { code: string; message: string; retryable: false; details?: unknown };
type Transport = { value: Record<string, unknown>; json: string; bytes: number };
type Callback = { id: string; kind: 'event' | 'filter' | 'lifecycle' | 'sourceConnection' | 'sourceControls' | 'sourceGroupSelection' | 'sourceConsent' | 'sourceOutput' | 'sourceStream' | 'sourceTranscript' | 'sourceToolRound' | 'sourceTools' | 'sourceInput' | 'sourceGroupInput' | 'sourceGroupContinue' | 'sourceOrdinaryCommands' | 'sourceOrdinaryInput' | 'sourceOrdinaryInputCommit' | 'sourceImpersonateInput' | 'sourceEmptyGroup' | 'sourceUserMessage' | 'toolBatch' | 'worldInfo' | 'worldInfoReset'; event?: string; originalArgs?: unknown[]; originalFinalMesSend?: unknown[]; prepareGraph?: (reply: unknown) => () => void; upload?: { totalLength: number; length: number; bytes: number; parts: string[] }; transport: Transport; resolve(value: unknown): void; reject(error: unknown): void };
type Invocation = {
    id: string;
    requestId: string;
    callerKey: string;
    bridge?: NativeGenerationBridge | ReturnType<typeof createSourceRawGeneration> | SourceQuietGeneration | ReturnType<typeof createSourceOrdinaryGeneration>;
    record?: GenerationRecord;
    callbacks: Callback[];
    acknowledgements: Map<string, { fingerprint: string; worldInfo: boolean; sourceStream: boolean; sourceTranscript: boolean }>;
    callbackCount: number;
    macroEpoch: number;
    terminal?: Transport;
    cancelled: boolean;
    settled: boolean;
    sourceRaw?: boolean;
    sourceQuiet?: boolean;
    sourceOrdinary?: boolean;
    sourceDryRun?: boolean;
    sourceMainApi?: string;
    sourceImpersonate?: boolean;
    sourceQuietUnblocked?: boolean;
    requiresReview?: true;
    cancellationUnsubscribe?: () => void;
    argumentBytes: number;
    ephemeralStoppingStrings?: readonly string[];
    ignoredMessages?: number[];
    ignoredBytes?: number;
    ephemeralBytes?: number;
    stopsCaptured?: boolean;
};

function keys(value: Record<string, unknown>, allowed: string[]): void {
    if (Object.keys(value).some(key => !allowed.includes(key))) throw invalid('Unexpected managed generation argument.');
}
function identifier(value: unknown, label: string): string {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(value)) throw invalid(`${label} must be 16–128 URL-safe opaque characters.`);
    return value;
}
/** Validate before serializing; JSON.stringify must not silently discard functions/undefined. */
function json(value: unknown, limit: number): string {
    let nodes = 0;
    function visit(value: unknown, depth: number): void {
        if (++nodes > 262144 || depth > 96) throw invalid('Managed generation JSON exceeds its structural bound.');
        if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
        if (typeof value === 'number' && Number.isFinite(value)) return;
        if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
        const prototype = value && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
        if (value && typeof value === 'object' && (prototype === null || Object.getPrototypeOf(prototype) === null)) {
            for (const item of Object.values(value)) visit(item, depth + 1);
            return;
        }
        throw invalid('Managed generation arguments and callback values must be plain JSON.');
    }
    visit(value, 0);
    const encoded = JSON.stringify(value);
    if (Buffer.byteLength(encoded) > limit) throw invalid(`Managed generation JSON exceeds the ${limit}-byte limit. No payload was truncated.`);
    return encoded;
}
function ignoredMessageIndices(value: unknown): number[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 10000 || value.some(index => !Number.isSafeInteger(index) || index < 0 || index >= 10000)
        || new Set(value).size !== value.length) throw invalid('Ignored messages must be unique source row indices below 10000.');
    return value.slice();
}
function startArguments(value: Record<string, unknown>): Start {
    keys(value, ['invocationId', 'method', 'config', 'ignoredMessages']);
    const ignoredMessages = ignoredMessageIndices(value.ignoredMessages);
    const invocationId = identifier(value.invocationId, 'invocationId');
    if (!['generate', 'generateRaw', 'sourceRawData', 'sourceRaw', 'sourceQuiet', 'sourceOrdinary'].includes(String(value.method))) throw invalid('Unknown managed generation method.');
    return { invocationId, method: value.method as Start['method'], config: requireObject(value.config, 'Managed generation config'), ignoredMessages };
}
function observation(record?: GenerationRecord): BrowserGenerationObservation | undefined {
    if (!record) return undefined;
    return { requestId: record.requestId, clientRequestId: record.clientRequestId, status: record.status, seq: record.seq, committed: record.committed, drained: record.drained !== false, cancelOutcome: record.cancelOutcome, ...generationUrls(record.requestId) };
}
function resultFromRecord(record: GenerationRecord, objectResult: boolean): NativeGenerateResult {
    const toolCalls = (record.toolCalls ?? []).map((call: { id: string; name: string; arguments: string; thought_signature?: string }) => ({ id: call.id, type: 'function' as const, function: { name: call.name, arguments: call.arguments }, ...(call.thought_signature ? { thought_signature: call.thought_signature } : {}) }));
    if (!objectResult && !toolCalls.length) return record.text;
    return { content: record.text, ...(record.reasoning ? { reasoning: record.reasoning } : {}), ...(record.reasoningSignature ? { reasoning_signature: record.reasoningSignature } : {}), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
}

/** One service per native-admitted browser owner; guests never supply its identity. */
export function createBrowserGenerationService(options: {
    session: HeadlessSession;
    request: Request;
    identity: BrowserExecutionOwnerIdentity;
    selection: HelperSelection;
    signal: AbortSignal;
    persistentPromptsEnabled?: boolean;
    withMacroEffects?: NativeGenerationOptions['withMacroEffects'];
    withTranscriptEffects?(publish: () => SourceQuietTranscriptPublication): Promise<void>;
    withOrdinaryTranscriptEffects?(publish: () => SourceOrdinaryTranscriptPublication, record: GenerationRecord): Promise<boolean>;
    withOrdinaryPostCommit?(record: GenerationRecord, operation: () => unknown | Promise<unknown>): Promise<unknown>;
    onOrdinarySettled?(record: GenerationRecord): void;
    retireOrdinaryTranscript?(): void;
    assertSend?(): void;
    transcriptRevision?(): string;
    allowLiveTranscript?: boolean;
    checkPlan?(): Promise<void>;
    assertActive(): void;
}): BrowserGenerationService {
    const { session, request, identity, selection, signal } = options;
    const invocations = new Map<string, Invocation>();
    const activeAliases = new Map<string, Invocation>();
    const filterIds = new WeakMap<Function, string>();
    let retainedBytes = 0;
    let activeCount = 0;
    let disposed = false;
    function assertActive(): void {
        if (disposed || signal.aborted) throw conflict('The browser generation owner was disposed. No automatic replay is permitted.');
        options.assertActive();
    }
    const consent = createBrowserGenerationConsent({ session, identity, selection, assertActive,
        assertSend() { if (!options.assertSend) throw conflict('Source ordinary provider dispatch requires independent send approval.'); options.assertSend(); },
        checkPlan: async () => { await options.checkPlan?.(); },
        transcriptRevision() { if (!options.transcriptRevision) throw conflict('Source ordinary dispatch requires a reviewed transcript.'); return options.transcriptRevision(); },
    });
    function retireOrdinary(entry: Invocation, abort = true): void {
        entry.requiresReview = true;
        if (entry.record?.snapshot) entry.record.snapshot.requiresReview = true;
        if (abort) options.retireOrdinaryTranscript?.();
    }
    function ownsOrdinaryPostCommit(entry: Invocation, callback: Callback): boolean {
        const record = entry.record;
        return options.allowLiveTranscript === true && entry.sourceOrdinary === true && !entry.sourceDryRun && !entry.requiresReview
            && !entry.cancelled && !entry.settled && Boolean((selection.groupId || selection.characterId) && selection.chatId)
            && Boolean(record && getGenerationByClient(entry.callerKey, session.handle, session.directories) === record && !record.restored
                && record.committed && record.workerActive
                && (selection.groupId ? record.targetKind === 'group' && record.characterId === selection.groupId && record.chatId === selection.chatId && !record.acknowledged && !shouldStopGeneration(record) : record.status === 'done' && record.acknowledged)
                && !record.cancelRequested && !record.cancelOutcome && !record.error)
            && (callback.kind === 'sourceTranscript' && (callback.transport.value.payload as SourceOrdinaryTranscriptPublication).intermediate !== true || callback.kind === 'event' && ORDINARY_POSTCOMMIT_EVENTS.includes(callback.event ?? ''));
    }
    function ownsOrdinaryToolRoundCallback(entry: Invocation, callback: Callback): boolean {
        const record = entry.record, round = record?.snapshot?.sourceToolRound;
        return (callback.kind === 'sourceTranscript' && (callback.transport.value.payload as SourceOrdinaryTranscriptPublication).intermediate === true
                || callback.kind === 'event' && ['message_sent', 'user_message_rendered', 'message_received', 'character_message_rendered'].includes(callback.event ?? ''))
            && options.allowLiveTranscript === true && entry.sourceOrdinary === true && !entry.sourceDryRun && !entry.requiresReview
            && !entry.cancelled && !entry.settled && Boolean((selection.groupId || selection.characterId) && selection.chatId)
            && Boolean(record && getGenerationByClient(entry.callerKey, session.handle, session.directories) === record && !record.restored
                && record.workerActive && !record.acknowledged && !shouldStopGeneration(record) && !record.cancelRequested && !record.cancelOutcome && !record.error
                && record.targetKind === (selection.groupId ? 'group' : 'character') && record.characterId === (selection.groupId ?? selection.characterId) && record.chatId === selection.chatId
                && round && typeof round === 'object' && !Array.isArray(round));
    }
    function failure(error: unknown, entry?: Invocation): Failure {
        const details = entry ? { invocationId: entry.id, clientRequestId: entry.callerKey, ...observation(entry.record) } : undefined;
        const message = error instanceof ApiError ? redactProviderText(error.message) : 'Browser generation failed or its outcome is uncertain. Observe its durable journal; no automatic retry was performed.';
        return { code: error instanceof ApiError ? error.code : 'unknown', message: message.length <= 4096 ? message : 'The generation error exceeded its message limit. Inspect the canonical journal; no automatic retry was performed.', retryable: false, ...(details ? { details } : {}) };
    }
    function reserve(bytes: number): void {
        if (retainedBytes + bytes > MAX_BROWSER_GENERATION_RETAINED_BYTES) throw invalid('Browser generation retained transport/configuration budget is full. No payload was truncated.');
        retainedBytes += bytes;
    }
    function transport(value: Record<string, unknown>): Transport {
        const encoded = json(value, MAX_BROWSER_GENERATION_RESPONSE_BYTES);
        const bytes = Buffer.byteLength(encoded);
        reserve(bytes);
        return { value, json: encoded, bytes };
    }
    function release(value: Transport): void { retainedBytes -= value.bytes; }
    function readTransport(value: Transport, offset = 0): unknown {
        if (value.json.length <= BROWSER_GENERATION_CHUNK_LENGTH) {
            if (offset !== 0) throw invalid('A non-chunked generation response only accepts offset zero.');
            return value.value;
        }
        if (offset >= value.json.length) throw invalid('Generation response offset is outside the current immutable payload.');
        const end = Math.min(offset + BROWSER_GENERATION_CHUNK_LENGTH, value.json.length);
        return { state: 'chunk', offset, nextOffset: end === value.json.length ? null : end, totalLength: value.json.length, json: value.json.slice(offset, end) };
    }
    function clearUpload(callback: Callback): void {
        if (!callback.upload) return;
        retainedBytes -= callback.upload.bytes;
        callback.upload = undefined;
    }
    function clearCallbacks(entry: Invocation, error: unknown): void {
        for (const callback of entry.callbacks.splice(0)) { consent.cancel(callback.id); clearUpload(callback); release(callback.transport); callback.reject(error); }
    }
    function installTerminal(entry: Invocation, value: Record<string, unknown>): void {
        clearCallbacks(entry, conflict('This managed generation has finished or stopped.'));
        if (entry.terminal) release(entry.terminal);
        try { entry.terminal = transport(value); }
        catch (error) {
            // Output remains complete in the native journal; never replace it with
            // a sliced string or a pretend successful result.
            const fallback = { state: 'error', error: failure(error, entry), ...(entry.record ? { observation: observation(entry.record) } : {}) };
            const encoded = JSON.stringify(fallback);
            const bytes = Buffer.byteLength(encoded);
            // Release this invocation's inputs first; a compact terminal receipt
            // has reserved headroom (each admitted invocation is charged 8 KiB).
            entry.terminal = { value: fallback, json: encoded, bytes };
            retainedBytes += bytes;
        }
    }
    function encodeConfig(config: Record<string, unknown>): Record<string, unknown> {
        const encoded = { ...config };
        if (Array.isArray(config.injects)) encoded.injects = config.injects.map(item => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
            const source = requireObject(item, 'Generation injection');
            if (typeof source.filter !== 'function') return source;
            const id = filterIds.get(source.filter);
            if (!id) throw invalid('Only registered per-request injection filter functions can cross the browser bridge.');
            return { ...source, filter: { [MARKER]: id } };
        });
        return encoded;
    }
    function decodeConfig(config: Record<string, unknown>, entry: Invocation): Record<string, unknown> {
        const result = { ...config };
        if (Array.isArray(config.injects)) result.injects = config.injects.map(item => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
            const source = requireObject(item, 'Generation injection');
            const marker = source.filter;
            if (!marker || typeof marker !== 'object' || Array.isArray(marker) || !Object.hasOwn(marker, MARKER)) return source;
            const fields = requireObject(marker, 'Generation injection filter');
            keys(fields, [MARKER]);
            const filterId = identifier(fields[MARKER], 'filterId');
            const filter = async () => {
                const included = await enqueue(entry, { kind: 'filter', filterId });
                if (typeof included !== 'boolean') throw invalid('An injection filter acknowledgement must return a boolean.');
                return included;
            };
            filterIds.set(filter, filterId);
            return { ...source, filter };
        });
        return result;
    }
    function enqueue(entry: Invocation, value: Record<string, unknown>, originalArgs?: unknown[], prepareGraph?: (reply: unknown) => () => void): Promise<unknown> {
        try {
            assertActive();
            if (entry.cancelled || entry.settled) throw conflict('This managed generation no longer accepts callbacks.');
            if (entry.callbacks.length >= MAX_PENDING_CALLBACKS || entry.callbackCount >= MAX_BROWSER_GENERATION_CALLBACKS) throw invalid('Managed generation callback count exceeded its bounded budget.');
            const id = crypto.randomUUID();
            const encoded = transport({ state: 'callback', callbackId: id, ...value, macroEpoch: entry.macroEpoch });
            entry.callbackCount++;
            // Node 20 and this project's ES2023 library do not expose
            // Promise.withResolvers; retain the supported executor API here.
            const originalFinalMesSend = value.event === 'generate_before_combine_prompts' ? requireObject(originalArgs?.[0], 'Original text prompt').finalMesSend as unknown[] : undefined;
            return new Promise<unknown>((resolve, reject) => { entry.callbacks.push({ id, kind: value.kind as Callback['kind'], ...(typeof value.event === 'string' ? { event: value.event } : {}), originalArgs, originalFinalMesSend, prepareGraph, transport: encoded, resolve, reject }); }).then(async result => {
                await options.checkPlan?.();
                assertActive();
                if (entry.cancelled) throw conflict('Generation stopped while its browser callback was pending.');
                return result;
            });
        } catch (error) { return Promise.reject(error); }
    }
    function host(entry?: Invocation): NativeHelperHost {
        return {
            session: () => createSession(request), selection: () => ({ ...selection }), assertActive,
            diagnostic() {}, applyMacroLike: text => text,
            readIgnoredMessages: () => entry?.ignoredMessages?.slice() ?? [],
            async emit(event, args) {
                if (!entry) throw conflict('Model discovery cannot emit generation callbacks.');
                if (entry.requiresReview) return;
                const packed = event === 'chat_completion_prompt_ready' ? takePromptMessages(args[0]) : undefined;
                const undefinedIndices: number[] = [];
                const copied = args.map((value, index) => {
                    if (value === undefined) { undefinedIndices.push(index); return null; }
                    return event === 'js_generation_requested' && index === 2 ? encodeConfig(requireObject(value, 'Generation request')) : value;
                });
                try {
                    await enqueue(entry, { kind: 'event', event, args: copied, ...(packed && { promptLayout: packed.layout }), ...(undefinedIndices.length ? { undefinedIndices } : {}) }, ['js_generation_requested', 'chat_completion_settings_ready', 'chat_completion_prompt_ready', 'generate_after_data', ...textCombineEvents].includes(event) ? args : undefined);
                } catch (error) {
                    if (entry.sourceOrdinary && entry.record?.status === 'done' && entry.record.committed) retireOrdinary(entry);
                    throw error;
                }
            },
        };
    }
    const discovery = createNativeGenerationApi(host(), request, text => text);
    const prompts = options.persistentPromptsEnabled ? createBrowserPromptService({ session, identity, signal, bridge: discovery, assertActive }) : undefined;
    function newEntry(id: string, argumentBytes = 0): Invocation {
        if (invocations.size >= MAX_BROWSER_GENERATION_INVOCATIONS) throw invalid('This browser owner reached its managed invocation limit; destroy the realm before another invocation.');
        reserve(argumentBytes + INVOCATION_HEADROOM_BYTES);
        const entry: Invocation = { id, requestId: `generation:${id}`, callerKey: `th-browser-${hash(JSON.stringify([session.handle, session.directories.root, identity.ownerId, identity.executionId, id]))}`, callbacks: [], acknowledgements: new Map(), callbackCount: 0, macroEpoch: 0, cancelled: false, settled: false, argumentBytes };
        invocations.set(id, entry);
        return entry;
    }
    function receipt(entry: Invocation, terminal: Record<string, unknown>, result?: NativeGenerateResult | SourceRawResult | SourceOrdinaryResult): void {
        const compact = { invocationId: entry.id, state: terminal.state, ...(entry.record ? { observation: observation(entry.record) } : {}), ...(terminal.error ? { error: terminal.error } : {}), ...(terminal.requiresReview === true ? { requiresReview: true } : {}), ...(terminal.state === 'done' ? { objectResult: typeof result !== 'string' && !entry.record?.snapshot?.sourceOrdinaryResult } : {}) };
        // Receipt writes are never retried: failure fences this invocation and
        // the owner ledger preserves the uncertain admission across restarts.
        finishBrowserExecutionOperation(session, identity, { requestId: entry.requestId, result: compact });
    }
    const worldInfoCodec = createWorldInfoGraphCodec();
    function worldInfoListeners(entry: Invocation) {
        return (_record: GenerationRecord | undefined, assertOwned: () => void): WorldInfoListeners => {
            const assertCurrent = () => {
                assertActive();
                assertOwned();
                if (entry.cancelled || entry.settled) throw conflict('World Info callback no longer owns its browser generation.');
            };
            const emit = async (event: string, value: any, externalActivations = new Map<string, any>()) => {
                assertCurrent();
                const manager = event === 'worldinfo_scan_done' ? value.timedEffects : undefined;
                if (manager) value.timedEffects = manager.callbackState();
                try {
                    const captured = worldInfoCodec.capture({ value, externalActivations });
                    return await captureGenerationMacroVariables(_record, async () => {
                        await enqueue(entry, { kind: 'worldInfo', event, graph: JSON.stringify(captured.wire) }, undefined, captured.prepare);
                        assertCurrent();
                    });
                } finally {
                    if (manager) value.timedEffects = manager;
                }
            };
            return {
                onWorldInfoEntriesLoaded: (value, external) => emit('worldinfo_entries_loaded', value, external),
                onWorldInfoScanDone: (value, external) => emit('worldinfo_scan_done', value, external),
                onWorldInfoActivated: (value, external) => emit('world_info_activated', value, external),
                async onWorldInfoExternalReset() {
                    assertCurrent();
                    return captureGenerationMacroVariables(_record, async () => {
                        await enqueue(entry, { kind: 'worldInfoReset' });
                        assertCurrent();
                    });
                },
            };
        };
    }
    async function launch(entry: Invocation, method: Start['method'], config: Record<string, unknown>): Promise<void> {
        let result: NativeGenerateResult | SourceRawResult | SourceOrdinaryResult | undefined;
        const alias = typeof config.generation_id === 'string' && config.generation_id ? config.generation_id : undefined;
        let terminal: Record<string, unknown>;
        const withMacroEffects: NonNullable<NativeGenerationOptions['withMacroEffects']> = async (publish, metadata, expectedGlobals) => {
            if (options.withMacroEffects) await options.withMacroEffects(publish, metadata, expectedGlobals);
            else publish();
            entry.macroEpoch++;
        };
        try {
            entry.sourceRaw = method === 'sourceRawData' || method === 'sourceRaw';
            entry.sourceQuiet = method === 'sourceQuiet' || method === 'sourceOrdinary' && config.type === 'quiet';
            entry.sourceOrdinary = method === 'sourceOrdinary';
            entry.sourceDryRun = entry.sourceOrdinary && config.dryRun === true;
            if (entry.sourceQuiet || entry.sourceOrdinary) entry.sourceMainApi = createSession(request).settings.main_api;
            entry.sourceImpersonate = entry.sourceOrdinary && config.type === 'impersonate' && !entry.sourceDryRun;
            if (method === 'sourceOrdinary' && (!entry.sourceQuiet || entry.sourceDryRun)) {
                const { regenerateGroup, askAvatar, ...ordinaryConfig } = config;
                if (regenerateGroup !== undefined && (regenerateGroup !== true || !selection.groupId || config.type !== 'normal' || config.dryRun !== false || !isDeepStrictEqual(config.options, {}) || config.input !== '')) throw invalid('Source group regeneration requires a selected group and its fixed normal wrapper configuration.');
                let sourceSpeaker: ReturnType<typeof readCharacterSync> | undefined;
                if (askAvatar !== undefined) {
                    if (typeof askAvatar !== 'string' || !askAvatar.endsWith('.png') || selection.groupId || !selection.characterId || !selection.chatId
                        || regenerateGroup !== undefined || config.type !== 'normal' || config.dryRun !== false || !isDeepStrictEqual(config.options, {}) || config.input !== '') {
                        throw invalid('Source /ask requires a character chat, avatar key and fixed normal generation options.');
                    }
                    if (!options.allowLiveTranscript || !options.assertSend) throw conflict('Source /ask requires live chat and send approval.');
                    options.assertSend();
                    await options.checkPlan?.();
                    assertActive();
                    if (entry.cancelled) throw conflict('Source /ask was cancelled before speaker selection.');
                    sourceSpeaker = readCharacterSync(session, askAvatar.slice(0, -4));
                }
                const source = createSourceOrdinaryGeneration(host(entry), request, {
                    callerKey: entry.callerKey,
                    sourceSpeaker,
                    replaceGroupBatch: regenerateGroup === true,
                    onAdmission(record) {
                        entry.record = record;
                        assertActive();
                        if (entry.cancelled) throw conflict('Source ordinary generation was cancelled before admission.');
                        entry.cancellationUnsubscribe = onGenerationCancellation(record, () => {
                            if (entry.cancelled || entry.settled) return;
                            entry.cancelled = true;
                            clearCallbacks(entry, conflict('Source ordinary generation was cancelled during its browser callback.'));
                        });
                    },
                    async authorizeDispatch({ record, type, input }) {
                        if (!options.assertSend) throw conflict('Source ordinary provider dispatch requires independent send approval.');
                        options.assertSend();
                        const work = enqueue(entry, { kind: 'sourceConsent' });
                        const callback = entry.callbacks[0];
                        if (!callback || callback.kind !== 'sourceConsent') { await work; throw conflict('The source request no longer owns its provider consent callback.'); }
                        try {
                            consent.register({ invocationId: entry.id, callbackId: callback.id, record, type, input,
                                ...(sourceSpeaker ? { speaker: { id: sourceSpeaker.id, name: sourceSpeaker.name, avatar: sourceSpeaker.avatar, revision: sourceSpeaker.revision } } : {}),
                                pending: () => !entry.cancelled && !entry.settled && entry.callbacks[0] === callback,
                                resolve() { entry.callbacks.shift(); release(callback.transport); callback.resolve(undefined); },
                                reject(error) { if (entry.callbacks[0] === callback) { entry.callbacks.shift(); release(callback.transport); } callback.reject(error); },
                            });
                        } catch (error) { clearCallbacks(entry, error); }
                        await work;
                        await enqueue(entry, { kind: 'sourceOrdinaryInputCommit' });
                    },
                    withMacroEffects,
                    worldInfoListeners: worldInfoListeners(entry),
                    dryRunWorldInfoListeners: assertOwned => worldInfoListeners(entry)(undefined, assertOwned),
                    async withTranscriptEffects(publish) {
                        if (!options.withOrdinaryTranscriptEffects) throw conflict('Ordinary source transcript publication requires its reviewed owner.');
                        let receipt: SourceOrdinaryTranscriptPublication | undefined;
                        try {
                            const live = await options.withOrdinaryTranscriptEffects(() => receipt = publish(), entry.record!);
                            if (!live || options.allowLiveTranscript !== true) { retireOrdinary(entry, false); return; }
                            if (!receipt) throw conflict('The trusted ordinary publisher did not return its committed transcript receipt.');
                            await enqueue(entry, { kind: 'sourceTranscript', payload: receipt });
                        } catch (error) {
                            retireOrdinary(entry);
                            throw error;
                        }
                    },
                    async onControlsActivated() { await enqueue(entry, { kind: 'sourceControls' }); },
                    onUnblocked() { entry.sourceQuietUnblocked = true; },
                    async onDryRunGroupSelection(index) { await enqueue(entry, { kind: 'sourceGroupSelection', index }); },
                    processCommands: () => enqueue(entry, { kind: 'sourceOrdinaryCommands' }),
                    hasBackendConnection: async () => await enqueue(entry, { kind: 'sourceConnection' }) as boolean,
                    takeInput: type => enqueue(entry, { kind: 'sourceOrdinaryInput', type }),
                    async onImpersonateInput(text) { await enqueue(entry, { kind: 'sourceImpersonateInput', text }); },
                    functionTools: depth => enqueue(entry, { kind: 'sourceTools', depth }),
                    async onSourceToolRound(depth) { await enqueue(entry, { kind: 'sourceToolRound', depth }); },
                    async onClientToolBatch(batch, catalog) {
                        const value = await enqueue(entry, { kind: 'toolBatch', batch, catalog });
                        if (value !== undefined) throw invalid('Tool batch acknowledgement must not return a value.');
                    },
                    allowLiveTranscript: options.allowLiveTranscript,
                    peekGroupInput: () => enqueue(entry, { kind: 'sourceGroupInput' }),
                    prepareGroupUserInput: () => enqueue(entry, { kind: 'sourceInput' }),
                    shouldAutoContinue: messageChunk => enqueue(entry, { kind: 'sourceGroupContinue', messageChunk }),
                    async onEmptyGroup() {
                        const value = await enqueue(entry, { kind: 'sourceEmptyGroup' });
                        if (value !== undefined && typeof value !== 'string') throw invalid('Source empty-group acknowledgement must return a string or undefined.');
                        return value;
                    },
                    async onGroupUserMessage(value) { await enqueue(entry, { kind: 'sourceUserMessage', ...value }); },
                    withGroupUserEffects: options.withTranscriptEffects ? async publish => {
                        try {
                            await options.withTranscriptEffects!(() => {
                                try { return publish(); }
                                finally { if (entry.record?.snapshot?.requiresReview === true) retireOrdinary(entry, false); }
                            });
                        } catch (error) {
                            if (error instanceof ApiError && error.details && typeof error.details === 'object' && 'requiresReview' in error.details && error.details.requiresReview === true) retireOrdinary(entry);
                            throw error;
                        }
                    } : undefined,
                    onSourceStream: options.allowLiveTranscript === true ? async payload => {
                        const record = entry.record;
                        if (options.allowLiveTranscript !== true || !entry.sourceOrdinary || !record || getGenerationByClient(entry.callerKey, session.handle, session.directories) !== record || record.restored || !record.workerActive || record.acknowledged || shouldStopGeneration(record)) throw conflict('Source streaming requires its current live ordinary generation worker.');
                        return await enqueue(entry, { kind: 'sourceStream', payload }) as void | SourceStreamResult;
                    } : undefined,
                    async cleanUpMessage(text, type, reasoning, swipeStream, streamFinal) {
                        const value = await enqueue(entry, { kind: 'sourceOutput', sourceOrdinary: true, text, type, ...(reasoning === undefined ? {} : { reasoning }), ...(swipeStream === undefined ? {} : { swipeStream }), ...(streamFinal === undefined ? {} : { streamFinal }) });
                        return value as string | { text: string; reasoning: string };
                    },
                });
                entry.bridge = source;
                result = await source.generate(ordinaryConfig);
            } else if (method === 'sourceQuiet' || method === 'sourceOrdinary') {
                const source = createSourceQuietGeneration(host(entry), request, {
                    callerKey: entry.callerKey,
                    onAdmission(record) {
                        entry.record = record;
                        assertActive();
                        if (entry.cancelled) throw conflict('Source quiet generation was cancelled before dispatch.');
                        entry.cancellationUnsubscribe = onGenerationCancellation(record, () => {
                            if (entry.cancelled || entry.settled) return;
                            entry.cancelled = true;
                            clearCallbacks(entry, conflict('Source quiet generation was cancelled while a browser callback was pending.'));
                        });
                    },
                    async onOutput(output) {
                        const value = await enqueue(entry, { kind: 'sourceOutput', ...output });
                        if (typeof value !== 'string') throw invalid('Source quiet output acknowledgement must return a string.');
                        return value;
                    },
                    onUnblocked() { entry.sourceQuietUnblocked = true; },
                    async onControlsActivated() { await enqueue(entry, { kind: 'sourceControls' }); },
                    hasBackendConnection: async () => await enqueue(entry, { kind: 'sourceConnection' }) as boolean,
                    withMacroEffects,
                    worldInfoListeners: worldInfoListeners(entry),
                    prepareGroupUserInput: () => enqueue(entry, { kind: 'sourceInput' }),
                    async onEmptyGroup() {
                        const value = await enqueue(entry, { kind: 'sourceEmptyGroup' });
                        if (value !== undefined && typeof value !== 'string') throw invalid('Source empty-group acknowledgement must return a string or undefined.');
                        return value;
                    },
                    allowLiveTranscript: options.allowLiveTranscript,
                    async onUserMessage(value) { await enqueue(entry, { kind: 'sourceUserMessage', ...value }); },
                    withTranscriptEffects: options.withTranscriptEffects ? async publish => {
                        try {
                            await options.withTranscriptEffects!(() => {
                                try { return publish(); }
                                finally { if (entry.record?.snapshot?.requiresReview === true) entry.requiresReview = true; }
                            });
                        } catch (error) {
                            if (error instanceof ApiError && error.details && typeof error.details === 'object' && 'requiresReview' in error.details && error.details.requiresReview === true) {
                                entry.requiresReview = true;
                                if (entry.record?.snapshot) entry.record.snapshot.requiresReview = true;
                            }
                            throw error;
                        }
                    } : undefined,
                    getEphemeralStoppingStrings() { entry.stopsCaptured = true; return entry.ephemeralStoppingStrings ?? []; },
                });
                entry.bridge = source;
                result = method === 'sourceOrdinary' ? await source.generate(config) : await source.generateQuietPrompt(config);
            } else if (method === 'sourceRawData' || method === 'sourceRaw') {
                const source = createSourceRawGeneration(host(entry), request, {
                    callerKey: entry.callerKey,
                    onAdmission(record) { entry.record = record; assertActive(); if (entry.cancelled) throw conflict('Source raw generation was cancelled before dispatch.'); },
                    async onOutput(text, trimNames) {
                        const value = await enqueue(entry, { kind: 'sourceOutput', text, trimNames });
                        if (typeof value !== 'string') throw invalid('Source raw output acknowledgement must return a string.');
                        return value;
                    },
                    withMacroEffects,
                });
                entry.bridge = source;
                result = await source[method === 'sourceRaw' ? 'generateRaw' : 'generateRawData'](config);
            } else {
                if (entry.cancelled) throw conflict('Generation stopped before native admission. No provider request was sent.');
                if (alias && activeAliases.has(alias)) throw conflict(`Generation '${alias}' is already running for this browser owner.`);
                if (alias) activeAliases.set(alias, entry);
                entry.bridge = createNativeGenerationApi(host(entry), request, text => text, {
                    callerKey: () => entry.callerKey,
                    onAdmission(record) { entry.record = record; assertActive(); },
                    onClientToolBatch: config.tool_metadata !== undefined ? async batch => {
                        const value = await enqueue(entry, { kind: 'toolBatch', batch: batch as Record<string, unknown>, catalog: config.tools });
                        if (value !== undefined) throw invalid('Tool batch acknowledgement must not return a value.');
                    } : undefined,
                    withMacroEffects,
                    worldInfoListeners: worldInfoListeners(entry),
                    async withNamedPresetMacros(convert) {
                        const assertConverting = () => {
                            assertActive();
                            if (entry.cancelled || entry.settled) throw conflict('Generation stopped during named-preset conversion. No late macro effects were saved.');
                        };
                        assertConverting();
                        const current = createSession(request);
                        const conversation = readHelperMacroConversation(current, selection);
                        const originalMetadata = JSON.stringify(conversation.chat[0]?.chat_metadata ?? {});
                        const context = createMacroContext(current, conversation.character, conversation.chat, conversation.options);
                        let effects: ReturnType<typeof context.effects> | undefined;
                        try {
                            return convert(text => {
                                assertConverting();
                                const expanded = context.expand(text);
                                // Native substituteMacros publishes after each successful expansion.
                                // Keep that boundary if a later conversion/expansion fails.
                                effects = context.effects();
                                return expanded;
                            });
                        } finally {
                            if (effects && (effects.localDirty || effects.globalDirty)) {
                                const completedEffects = effects;
                                await withMacroEffects(() => {
                                    assertConverting();
                                    if (completedEffects.localDirty) {
                                        const latest = readHelperMacroConversation(createSession(request), selection);
                                        if (JSON.stringify(latest.chat[0]?.chat_metadata ?? {}) !== originalMetadata) throw conflict('Chat macro state changed during named-preset conversion. No effects were saved.');
                                        const target = selection.groupId ?? selection.characterId;
                                        if (!target || !selection.chatId || !conversation.file) throw conflict('Chat-scoped macro variables require an active chat.');
                                        assertChatIdle(current.handle, target, selection.chatId, current.directories, selection.groupId ? 'group' : 'character');
                                    }
                                    persistMacroEffects(current, conversation.file, conversation.chat, completedEffects);
                                }, completedEffects.localDirty ? completedEffects.metadata : undefined, completedEffects.globalDirty ? completedEffects.globals : undefined);
                            }
                            assertConverting();
                        }
                    },
                    async onConfigPrepared(boundToStopButton) { await enqueue(entry, { kind: 'lifecycle', boundToStopButton }); },
                    getEphemeralStoppingStrings() { entry.stopsCaptured = true; return entry.ephemeralStoppingStrings ?? []; },
                });
                result = await entry.bridge.api[method](decodeConfig(config, entry));
            }
            const undefinedOrdinary = entry.sourceOrdinary && entry.record?.status === 'done' && (entry.record.snapshot?.sourceOrdinaryUndefined === true || entry.record.snapshot?.sourceGroupReturnedUndefined === true);
            const ordinary = undefinedOrdinary ? undefined : entry.record?.snapshot?.sourceOrdinaryResult;
            terminal = { state: 'done', ...(undefinedOrdinary ? { sourceOrdinaryUndefined: true } : ordinary ? { result: ordinary.text, sourceOrdinary: { messageChunk: ordinary.messageChunk, ...(ordinary.fromStream === true ? { fromStream: true } : {}) } } : result === undefined ? {} : { result }), ...(entry.record ? { observation: observation(entry.record) } : {}) };
        } catch (error) {
            terminal = { state: 'error', error: failure(error, entry), ...(entry.record ? { observation: observation(entry.record) } : {}) };
        } finally {
            if (entry.sourceOrdinary && entry.record) options.onOrdinarySettled?.(entry.record);
        }
        if (entry.sourceQuietUnblocked && !entry.cancelled) terminal.sourceQuietUnblocked = true;
        if (entry.requiresReview) terminal.requiresReview = true;
        entry.settled = true;
        entry.cancellationUnsubscribe?.();
        entry.cancellationUnsubscribe = undefined;
        if (alias && activeAliases.get(alias) === entry) activeAliases.delete(alias);
        activeCount--;
        retainedBytes -= entry.argumentBytes;
        entry.argumentBytes = 0;
        entry.ephemeralStoppingStrings = undefined;
        entry.ignoredMessages = undefined;
        entry.ignoredBytes = undefined;
        entry.bridge?.dispose();
        entry.bridge = undefined;
        installTerminal(entry, terminal);
        try { receipt(entry, entry.terminal!.value, result); }
        catch (error) { installTerminal(entry, { state: 'error', error: failure(error, entry), ...(entry.requiresReview ? { requiresReview: true } : {}), ...(entry.record ? { observation: observation(entry.record) } : {}) }); }
    }
    function restore(entry: Invocation, admitted: BrowserExecutionOperationReceipt): void {
        try { entry.record = getGenerationByClient(entry.callerKey, session.handle, session.directories); }
        catch (error) {
            if (!(error instanceof ApiError) || error.code !== 'not_found') {
                entry.settled = true;
                installTerminal(entry, { state: 'error', error: failure(error, entry) });
                return;
            }
        }
        entry.settled = true;
        const saved = admitted.result && typeof admitted.result === 'object' ? admitted.result as Record<string, unknown> : undefined;
        const observed = observation(entry.record);
        const review = saved?.requiresReview === true || entry.record?.snapshot?.requiresReview === true ? { requiresReview: true } : {};
        if (admitted.status === 'done' && saved?.state === 'done' && entry.record?.status === 'done') {
            const undefinedOrdinary = entry.record.snapshot?.sourceOrdinaryUndefined === true || entry.record.snapshot?.sourceGroupReturnedUndefined === true;
            const ordinary = undefinedOrdinary ? undefined : entry.record.snapshot?.sourceOrdinaryResult;
            const result = undefinedOrdinary || entry.record.snapshot?.sourceQuietReturnedUndefined === true ? undefined : ordinary ? ordinary.text
                : entry.record.snapshot && Object.hasOwn(entry.record.snapshot, 'sourceRawResult') ? entry.record.snapshot.sourceRawResult : resultFromRecord(entry.record, saved.objectResult === true);
            installTerminal(entry, { state: 'done', ...(undefinedOrdinary ? { sourceOrdinaryUndefined: true } : result === undefined ? {} : { result }), ...(ordinary ? { sourceOrdinary: { messageChunk: ordinary.messageChunk, ...(ordinary.fromStream === true ? { fromStream: true } : {}) } } : {}), observation: observed, ...review });
        } else {
            const error = saved?.error ?? { code: admitted.status === 'pending' || admitted.status === 'unknown' ? 'unknown' : 'conflict', message: 'This invocation was already admitted or stopped; its callbacks and provider work cannot be replayed. Inspect the canonical observation before any new action.', retryable: false };
            installTerminal(entry, { state: 'error', error, ...(observed ? { observation: observed } : {}), ...review });
        }
    }
    function find(value: unknown): Invocation {
        const id = identifier(value, 'invocationId');
        const entry = invocations.get(id);
        if (!entry) throw new ApiError(404, 'not_found', 'Unknown browser generation invocation. Do not submit a fresh invocation to recover a lost start.');
        return entry;
    }
    async function poll(args: Record<string, unknown>, checked = false): Promise<unknown> {
        keys(args, ['invocationId', 'offset']);
        if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || (args.offset as number) < 0)) throw invalid('Generation poll offset must be a nonnegative integer.');
        const entry = find(args.invocationId);
        if (entry.callbacks.length && !checked) {
            await options.checkPlan?.();
            assertActive();
        }
        const value = entry.terminal ?? entry.callbacks[0]?.transport;
        if (value) return readTransport(value, args.offset as number | undefined);
        if (args.offset !== undefined && args.offset !== 0) throw invalid('There is no chunked generation payload at this offset.');
        return pending;
    }
    async function observeRetired(value: unknown): Promise<unknown> {
        const args = requireObject(value, 'Retired generation observation');
        keys(args, ['invocationId', 'offset']);
        const entry = find(args.invocationId);
        if (!entry.requiresReview && entry.record?.snapshot?.requiresReview !== true) throw conflict('This retired realm may observe only its transcript publication receipt.');
        if (!entry.terminal) return pending;
        return poll(args);
    }
    function macroCallback(value: unknown): GenerationRecord | undefined {
        assertActive();
        const binding = requireObject(value, 'Generation macro callback');
        keys(binding, ['invocationId', 'callbackId']);
        const entry = find(binding.invocationId);
        const callbackId = identifier(binding.callbackId, 'callbackId');
        const callback = entry.callbacks[0];
        const rejected = () => conflict('Macro effects require the current live generation callback. No effects were saved.');
        if (entry.cancelled || entry.settled || !callback || callback.id !== callbackId || callback.kind === 'lifecycle') throw rejected();
        if (!entry.sourceRaw && !entry.record && (callback.kind === 'filter' || callback.kind === 'event' && callback.event === 'js_generation_requested')) return undefined;
        if ((entry.sourceQuiet || entry.sourceOrdinary) && !entry.record && callback.kind === 'event' && ['generation_started', event_types.GENERATION_AFTER_COMMANDS].includes(callback.event ?? '')) return undefined;
        if (callback.kind === 'sourceConnection') throw rejected();
        if (callback.kind === 'sourceOrdinaryInputCommit') return undefined;
        if (entry.sourceOrdinary && !entry.record && (callback.kind === 'sourceOrdinaryCommands' || callback.kind === 'sourceOrdinaryInput' || callback.kind === 'sourceGroupInput')) return undefined;
        if (entry.sourceDryRun && !entry.record && (callback.kind === 'sourceGroupSelection' || callback.kind === 'worldInfo' || callback.kind === 'worldInfoReset' || callback.kind === 'event' && ['chat_completion_prompt_ready', 'generate_after_data', ...textCombineEvents].includes(callback.event ?? ''))) return undefined;
        const record = entry.record;
        if (!record || getGenerationByClient(entry.callerKey, session.handle, session.directories) !== record || record.restored || record.cancelRequested || record.error || record.cancelOutcome) throw rejected();
        if (entry.sourceImpersonate && (callback.kind === 'sourceImpersonateInput' || callback.kind === 'event' && ['impersonate_ready', 'generation_ended'].includes(callback.event ?? '')) && !ownsOrdinaryPostCommit(entry, callback)) {
            if (!record.workerActive || record.acknowledged || shouldStopGeneration(record) || entry.requiresReview) throw rejected();
            return record;
        }
        if (callback.kind === 'sourceTranscript' && (callback.transport.value.payload as SourceOrdinaryTranscriptPublication).intermediate === true) {
            if (!ownsOrdinaryToolRoundCallback(entry, callback)) throw rejected();
            return record;
        }
        if (ownsOrdinaryToolRoundCallback(entry, callback) || ownsOrdinaryPostCommit(entry, callback)) return record;
        if (!entry.sourceRaw && callback.kind === 'event' && ['js_generation_before_end', 'js_generation_ended'].includes(callback.event ?? '')) {
            if (record.status !== 'done' || record.workerActive || record.drained !== true) throw rejected();
            return undefined;
        }
        const allowed = entry.sourceOrdinary && !entry.sourceDryRun && ['sourceToolRound', 'sourceTools', 'toolBatch'].includes(callback.kind)
            || entry.sourceQuiet && selection.groupId && callback.kind === 'sourceUserMessage' && options.allowLiveTranscript === true
                && !entry.requiresReview && record.committed && record.snapshot?.sourceQuietUserMessage?.state === 'committed'
            || callback.kind === 'worldInfo' || callback.kind === 'worldInfoReset' || (entry.sourceRaw || entry.sourceQuiet || entry.sourceOrdinary
            ? callback.kind === 'sourceOutput' || callback.kind === 'sourceStream' && entry.sourceOrdinary && options.allowLiveTranscript === true || (entry.sourceQuiet || entry.sourceOrdinary) && (callback.kind === 'sourceControls' || callback.kind === 'sourceInput' || callback.kind === 'sourceEmptyGroup') || entry.sourceOrdinary && selection.groupId && (['sourceGroupContinue', 'sourceOrdinaryCommands', 'sourceOrdinaryInput', 'sourceTranscript', 'sourceUserMessage'].includes(callback.kind) || callback.kind === 'event' && ['message_sent', 'user_message_rendered', 'message_received', 'character_message_rendered', 'generation_ended'].includes(callback.event ?? '')) || callback.kind === 'event' && ['chat_completion_prompt_ready', 'chat_completion_settings_ready', ...(entry.sourceQuiet || entry.sourceOrdinary ? ['group_wrapper_started', 'group_member_drafted', 'group_wrapper_finished', 'generation_started', event_types.GENERATION_AFTER_COMMANDS, 'generate_after_data', ...textCombineEvents] : []), ...(entry.sourceOrdinary ? ['stream_token_received'] : [])].includes(callback.event ?? '')
            : callback.kind === 'event' && ['GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data', 'js_generation_started', 'chat_completion_settings_ready', 'js_stream_token_received_fully', 'js_stream_token_received_incrementally', 'js_reasoning_token_received_fully', 'js_reasoning_token_received_incrementally'].includes(callback.event ?? ''));
        if (!allowed || !record.workerActive || record.acknowledged || shouldStopGeneration(record)) throw rejected();
        return record;
    }
    function acknowledgeChunk(args: Record<string, unknown>): unknown {
        keys(args, ['invocationId', 'callbackId', 'offset', 'totalLength', 'json']);
        const entry = find(args.invocationId), id = identifier(args.callbackId, 'callbackId');
        const callback = entry.callbacks[0];
        if (!callback || callback.id !== id || callback.kind !== 'worldInfo' || entry.settled || entry.cancelled) throw conflict('Graph upload does not match the current live World Info callback.');
        const { offset, totalLength, json: part } = args;
        if (!Number.isSafeInteger(offset) || (offset as number) < 0 || (offset as number) % ACK_CHUNK_LENGTH !== 0
            || !Number.isSafeInteger(totalLength) || (totalLength as number) <= 0 || (totalLength as number) > WORLD_INFO_GRAPH_LIMIT
            || typeof part !== 'string' || part.length !== Math.min(ACK_CHUNK_LENGTH, (totalLength as number) - (offset as number)) || part.length === 0) throw invalid('Invalid bounded World Info acknowledgement chunk.');
        const upload = callback.upload;
        if (upload && upload.totalLength !== totalLength) throw conflict('World Info graph upload length cannot change.');
        if ((offset as number) < (upload?.length ?? 0)) {
            if (upload!.parts[(offset as number) / ACK_CHUNK_LENGTH] !== part) throw conflict('This World Info graph chunk already has different content.');
            return { nextOffset: (offset as number) + part.length };
        }
        if (offset !== (upload?.length ?? 0)) throw conflict('World Info graph chunks must arrive in order.');
        const bytes = Buffer.byteLength(part);
        // A fixed code-unit boundary can split a surrogate pair; the complete codec enforces the exact UTF-8 limit.
        if ((upload?.bytes ?? 0) + bytes > WORLD_INFO_GRAPH_LIMIT + 512) throw invalid('World Info graph upload exceeds its UTF-8 limit.');
        reserve(bytes);
        const next = upload ?? { totalLength: totalLength as number, length: 0, bytes: 0, parts: [] };
        next.parts.push(part); next.length += part.length; next.bytes += bytes;
        callback.upload = next;
        return { nextOffset: next.length };
    }
    async function acknowledge(args: Record<string, unknown>, checked = false): Promise<unknown> {
        keys(args, ['invocationId', 'callbackId', 'ok', 'value', 'error', 'ephemeralStoppingStrings', 'ignoredMessages', 'chunked']);
        const entry = find(args.invocationId);
        const id = identifier(args.callbackId, 'callbackId');
        if (typeof args.ok !== 'boolean' || args.error !== undefined && (typeof args.error !== 'string' || args.error.length > 4096)) throw invalid('Malformed generation callback acknowledgement.');
        if (args.ok && args.error !== undefined || !args.ok && args.value !== undefined) throw invalid('A callback acknowledgement must contain either success or failure.');
        let ephemeralStoppingStrings: string[] | undefined;
        if (args.ephemeralStoppingStrings !== undefined) {
            const strings = args.ephemeralStoppingStrings;
            if (!Array.isArray(strings) || strings.length > 128 || strings.some(value => typeof value !== 'string') || strings.reduce((bytes, value) => bytes + Buffer.byteLength(value), 0) > 65_536) throw invalid('Ephemeral stopping strings exceed 128 strings or 64 KiB UTF-8.');
            ephemeralStoppingStrings = strings;
        }
        const ignoredMessages = ignoredMessageIndices(args.ignoredMessages);
        const knownAcknowledgement = entry.acknowledgements.get(id);
        const worldInfo = knownAcknowledgement?.worldInfo ?? entry.callbacks[0]?.kind === 'worldInfo';
        const sourceStream = knownAcknowledgement?.sourceStream ?? entry.callbacks[0]?.kind === 'sourceStream';
        const sourceTranscript = knownAcknowledgement?.sourceTranscript ?? entry.callbacks[0]?.kind === 'sourceTranscript';
        // The graph itself is bounded to 32 MiB. JSON string escaping may double its wire size.
        if (args.chunked !== undefined && (args.chunked !== true || !args.ok || !worldInfo || args.value !== undefined)) throw invalid('Chunked acknowledgement requires only a successful World Info upload marker.');
        const encodedAck = json(args, sourceTranscript ? 65_536 : worldInfo ? 64 * 1024 * 1024 + 65536 : sourceStream ? MAX_BROWSER_GENERATION_RESPONSE_BYTES : MAX_BROWSER_GENERATION_ARGUMENT_BYTES);
        const fingerprint = hash(encodedAck);
        if (!checked) await options.checkPlan?.();
        assertActive();
        const previous = entry.acknowledgements.get(id);
        if (previous) {
            if (previous.fingerprint !== fingerprint) throw conflict('This callback already has a different permanent acknowledgement.');
            return { acknowledged: true };
        }
        const callback = entry.callbacks[0];
        if (!callback || callback.id !== id || entry.settled || entry.cancelled) throw conflict('Acknowledgement does not match the current generation callback.');
        if (callback.kind === 'sourceConsent') throw conflict('Only the authenticated trusted parent can decide provider consent.');
        let value: unknown = args.value;
        if (args.chunked === true) {
            if (!callback.upload || callback.upload.length !== callback.upload.totalLength) throw conflict('World Info graph upload is incomplete. Nothing was applied.');
            value = callback.upload.parts.join('');
        }
        let commitGraph: (() => void) | undefined;
        let commitTextPrompt: (() => void) | undefined;
        let replacement: { original: Record<string, unknown>; mutated: Record<string, unknown> } | undefined;
        if (args.ok && callback.kind === 'filter' && typeof value !== 'boolean') throw invalid('An injection filter acknowledgement must return a boolean.');
        if (callback.kind === 'sourceTranscript') {
            if (!ownsOrdinaryToolRoundCallback(entry, callback) && !ownsOrdinaryPostCommit(entry, callback)) throw conflict('Transcript acknowledgement no longer owns its ordinary publication worker.');
            if (value !== undefined) throw invalid('Source transcript publication acknowledgement cannot return a value.');
        }
        if (callback.kind === 'sourceStream') {
            const record = entry.record;
            if (options.allowLiveTranscript !== true || !entry.sourceOrdinary || !record || getGenerationByClient(entry.callerKey, session.handle, session.directories) !== record || record.restored || !record.workerActive || record.acknowledged || shouldStopGeneration(record)) throw conflict('Source streaming acknowledgement no longer owns a live ordinary generation.');
            if (args.ok) {
                const payload = callback.transport.value.payload as { phase: string };
                if (payload.phase !== 'finish') {
                    if (value !== undefined) throw invalid('Source stream start and packet acknowledgements cannot return a value.');
                } else {
                    const result = sourceStreamResultSchema.safeParse(value);
                    if (!result.success || Buffer.byteLength(JSON.stringify(value)) > 16_777_216) throw invalid('Source stream finish acknowledgement requires a bounded processed result.');
                    value = result.data;
                }
            }
        }
        if (args.ok && callback.kind === 'sourceOutput') {
            const finalOrdinary = callback.transport.value.sourceOrdinary === true && callback.transport.value.swipeStream === undefined && callback.transport.value.streamFinal === undefined && typeof callback.transport.value.reasoning === 'string';
            if (finalOrdinary) {
                if (!value || typeof value !== 'object' || Array.isArray(value) || !('text' in value) || typeof value.text !== 'string' || !('reasoning' in value) || typeof value.reasoning !== 'string') throw invalid('Source ordinary final cleanup acknowledgement must return text and processed reasoning.');
                keys(value as Record<string, unknown>, ['text', 'reasoning']);
            } else if (typeof value !== 'string') throw invalid('Source output acknowledgement must return a string.');
        }
        if (args.ok && callback.kind === 'sourceEmptyGroup' && value !== undefined && typeof value !== 'string') throw invalid('Source empty-group acknowledgement must return a string or undefined.');
        if (args.ok && callback.kind === 'lifecycle' && value !== undefined) throw invalid('Generation lifecycle acknowledgement cannot return a value.');
        if (args.ok && callback.kind === 'sourceToolRound' && value !== undefined) throw invalid('Source tool recursion acknowledgement cannot return a value.');
        if (args.ok && callback.kind === 'toolBatch' && value !== undefined) throw invalid('Tool batch acknowledgement cannot return a value.');
        if (args.ok && callback.kind === 'sourceUserMessage' && value !== undefined) throw invalid('Source user-message publication acknowledgement cannot return a value.');
        if (args.ok && callback.kind === 'sourceImpersonateInput' && value !== undefined) throw invalid('Source impersonation input acknowledgement cannot return a value.');
        if (args.ok && callback.kind === 'sourceControls' && value !== undefined) throw invalid('Source controls acknowledgement cannot return a value.');
        if (args.ok && callback.kind === 'sourceOrdinaryInputCommit' && value !== undefined) throw invalid('Source input commitment cannot return a value.');
        if (args.ok && callback.kind === 'sourceGroupSelection' && value !== undefined) throw invalid('Source group-selection acknowledgement cannot return a value.');
        if (args.ok && callback.kind === 'sourceOrdinaryCommands' && typeof value !== 'boolean') throw invalid('Source ordinary command acknowledgement must return a boolean.');
        if (args.ok && callback.kind === 'sourceConnection' && typeof value !== 'boolean') throw invalid('Source connection acknowledgement must return a boolean.');
        if (args.ok && callback.kind === 'sourceOrdinaryInput') {
            const result = sourceOrdinaryInputSchema.safeParse(value);
            if (!result.success) throw invalid('Source ordinary input acknowledgement requires bounded literal text and optional text-file receipts.');
            if (typeof result.data !== 'string') sourceAttachmentFiles(result.data.files);
        }
        if (args.ok && callback.kind === 'sourceGroupInput' && (typeof value !== 'string' || value.length > 1_048_576)) throw invalid('Source group input acknowledgement requires a bounded literal string.');
        if (args.ok && callback.kind === 'sourceGroupContinue' && typeof value !== 'boolean') throw invalid('Source group auto-continue acknowledgement requires a boolean.');
        if (args.ok && callback.kind === 'worldInfo') {
            if (typeof value !== 'string') throw new ApiError(422, 'validation', 'World Info callback acknowledgement requires a reference graph string.');
            try { commitGraph = callback.prepareGraph!(JSON.parse(value)); }
            catch { clearUpload(callback); throw new ApiError(422, 'validation', 'World Info callback acknowledgement contains an invalid or oversized reference graph. Nothing was applied.'); }
        }
        if (args.ok && callback.kind === 'worldInfoReset' && value !== undefined) throw invalid('World Info reset acknowledgement cannot return a value.');
        if (args.ok && callback.kind === 'event' && value !== undefined) {
            const mutation = requireObject(value, 'Generation event acknowledgement');
            keys(mutation, ['args', 'undefinedIndices']);
            if (!Array.isArray(mutation.args)) throw invalid('Event acknowledgement args must be an array.');
            const indices = mutation.undefinedIndices ?? [];
            if (!Array.isArray(indices) || indices.some(index => !Number.isSafeInteger(index) || index < 0 || index >= (mutation.args as unknown[]).length) || new Set(indices).size !== indices.length) throw invalid('Invalid undefined event argument indices.');
            if (callback.event === 'js_generation_requested') {
                if (mutation.args.length !== 3 || indices.length || mutation.args[0] !== callback.originalArgs?.[0] || mutation.args[1] !== callback.originalArgs?.[1]) throw invalid('The requested event cannot change its generation identity or method.');
                const mutated = decodeConfig(requireObject(mutation.args[2], 'Mutated generation config'), entry);
                const original = requireObject(callback.originalArgs?.[2], 'Original generation config');
                replacement = { original, mutated };
            }
            if (callback.event === 'chat_completion_settings_ready') {
                if (mutation.args.length !== 1 || indices.length) throw invalid('The settings-ready event requires exactly one public settings object.');
                const original = requireObject(callback.originalArgs?.[0], 'Original completion settings');
                replacement = { original, mutated: textApis.includes(entry.sourceMainApi ?? '') ? validateTextEventBody(mutation.args[0], original, entry.sourceMainApi!) : { ...requireObject(mutation.args[0], 'Mutated completion settings') } };
            }
            if (textCombineEvents.includes(callback.event ?? '')) {
                if (!textApis.includes(entry.sourceMainApi ?? '') || mutation.args.length !== 1 || indices.length) throw invalid('Text prompt callbacks require an admitted text generation.');
                const original = requireObject(callback.originalArgs?.[0], 'Original text prompt');
                const mutated = requireObject(mutation.args[0], 'Mutated text prompt');
                if (callback.event === 'generate_after_combine_prompts') {
                    keys(mutated, ['prompt', 'dryRun']);
                    if (mutated.dryRun !== Boolean(entry.sourceDryRun) || typeof mutated.prompt !== 'string') throw invalid('Text prompt callbacks require text and the unchanged dry-run flag.');
                    replacement = { original, mutated: { prompt: mutated.prompt, dryRun: mutated.dryRun } };
                } else {
                    if (mutated.api !== entry.sourceMainApi || mutated.api !== original.api || mutated.combinedPrompt && typeof mutated.combinedPrompt !== 'string') throw invalid('Text prompt callbacks cannot change their backend and require a text override.');
                    const parsed = textPromptMessagesSchema.safeParse(mutated.finalMesSend);
                    if (!parsed.success) throw invalid('Text prompt callbacks require literal message parts.');
                    const messages = callback.originalFinalMesSend!;
                    commitTextPrompt = () => {
                        messages.length = 0;
                        for (const message of parsed.data) messages.push(message);
                        original.combinedPrompt = mutated.combinedPrompt;
                    };
                }
            }
            if (callback.event === 'generate_after_data') {
                if (entry.sourceRaw || mutation.args.length !== 2 || indices.length || mutation.args[1] !== Boolean(entry.sourceDryRun)) throw invalid('Source final data requires the unchanged dry-run flag.');
                const mutated = requireObject(mutation.args[0], 'Source final prompt data');
                const original = requireObject(callback.originalArgs?.[0], 'Original source final prompt data');
                if (textApis.includes(entry.sourceMainApi ?? '')) replacement = { original, mutated: validateTextEventBody(mutated, original, entry.sourceMainApi!) };
                else {
                    keys(mutated, ['prompt']);
                    replacement = { original, mutated: { prompt: validatePromptMessages(mutated.prompt, original.prompt) } };
                }
            }
            if (callback.event === 'chat_completion_prompt_ready') {
                if (mutation.args.length !== 1 || indices.length) throw invalid('The prompt-ready event requires exactly one prompt object.');
                const mutated = requireObject(mutation.args[0], 'Source raw prompt');
                keys(mutated, ['chat', 'dryRun']);
                if (mutated.dryRun !== Boolean(entry.sourceDryRun)) throw invalid('Source raw prompt callbacks cannot change dryRun.');
                const original = requireObject(callback.originalArgs?.[0], 'Original source raw prompt');
                replacement = { original, mutated: { chat: entry.sourceRaw ? validateSourceRawMessages(mutated.chat) : validatePromptMessages(mutated.chat, original.chat), dryRun: Boolean(entry.sourceDryRun) } };
            }
        }
        const mutationBytes = replacement || commitTextPrompt ? Buffer.byteLength(encodedAck) : 0;
        const ephemeralBytes = ephemeralStoppingStrings && !entry.stopsCaptured ? Buffer.byteLength(JSON.stringify(ephemeralStoppingStrings)) : entry.ephemeralBytes ?? 0;
        const ephemeralDelta = ephemeralBytes - (entry.ephemeralBytes ?? 0);
        const ignoredBytes = ignoredMessages === undefined ? entry.ignoredBytes ?? 0 : Buffer.byteLength(JSON.stringify(ignoredMessages));
        const ignoredDelta = ignoredBytes - (entry.ignoredBytes ?? 0);
        reserve(128 + mutationBytes + ephemeralDelta + ignoredDelta); // Retain exact ack hashes, replacement configuration and the current transient vectors.
        commitGraph?.();
        commitTextPrompt?.();
        if (ignoredMessages !== undefined) {
            entry.ignoredMessages = ignoredMessages;
            entry.ignoredBytes = ignoredBytes;
            entry.argumentBytes += ignoredDelta;
        }
        if (ephemeralStoppingStrings && !entry.stopsCaptured) {
            entry.ephemeralStoppingStrings = ephemeralStoppingStrings.slice();
            entry.ephemeralBytes = ephemeralBytes;
            entry.argumentBytes += ephemeralDelta;
        }
        if (replacement) {
            for (const key of Object.keys(replacement.original)) delete replacement.original[key];
            for (const [key, value] of Object.entries(replacement.mutated)) Object.defineProperty(replacement.original, key, { value, writable: true, enumerable: true, configurable: true });
        }
        entry.argumentBytes += mutationBytes;
        entry.acknowledgements.set(id, { fingerprint, worldInfo, sourceStream, sourceTranscript });
        entry.callbacks.shift();
        clearUpload(callback);
        release(callback.transport);
        if (args.ok) callback.resolve(value);
        else callback.reject(conflict(`Browser generation callback failed: ${redactProviderText(args.error ?? 'Listener failed.')}`));
        return { acknowledged: true };
    }
    function startOrCancel(operation: string, args: Record<string, unknown>): unknown {
        const start = startArguments(args);
        const encoded = json(args, MAX_BROWSER_GENERATION_ARGUMENT_BYTES);
        let entry = invocations.get(start.invocationId);
        if (!entry && (invocations.size >= MAX_BROWSER_GENERATION_INVOCATIONS || operation === 'generation.start' && activeCount >= MAX_BROWSER_GENERATION_ACTIVE)) throw invalid('Browser generation invocation admission budget is full.');
        // Reserve memory before durable admission, without retaining a guest
        // config in the operation journal (the ledger stores its fingerprint).
        if (!entry && retainedBytes + Buffer.byteLength(encoded) + INVOCATION_HEADROOM_BYTES > MAX_BROWSER_GENERATION_RETAINED_BYTES) throw invalid('Browser generation retained configuration budget is full.');
        const admitted = admitBrowserExecutionOperation(session, identity, { requestId: `generation:${start.invocationId}`, operation: 'generation.start', args });
        assertActive();
        if (operation === 'generation.cancel') {
            if (admitted.dispatchAuthorized) {
                entry = newEntry(start.invocationId);
                entry.cancelled = true;
                entry.settled = true;
                const terminal = { state: 'error', error: { code: 'conflict', message: 'Generation stopped before admission. No provider request was sent; this invocation cannot be replayed.', retryable: false } };
                installTerminal(entry, terminal);
                try { receipt(entry, terminal); }
                catch (error) { installTerminal(entry, { state: 'error', error: failure(error, entry) }); throw error; }
                return { stopped: true };
            }
            if (!entry) { entry = newEntry(start.invocationId); restore(entry, admitted); }
            if (entry.settled || entry.cancelled) return { stopped: false, ...(entry.record ? { observation: observation(entry.record) } : {}) };
            entry.cancelled = true;
            entry.bridge?.dispose();
            clearCallbacks(entry, conflict('Generation stopped while a browser callback was pending.'));
            return { stopped: true, ...(entry.record ? { observation: observation(entry.record) } : {}) };
        }
        if (!entry) {
            entry = newEntry(start.invocationId, admitted.dispatchAuthorized ? Buffer.byteLength(encoded) : 0);
            if (admitted.dispatchAuthorized) {
                entry.ignoredMessages = start.ignoredMessages;
                entry.ignoredBytes = entry.ignoredMessages === undefined ? 0 : Buffer.byteLength(JSON.stringify(entry.ignoredMessages));
                activeCount++;
                // Detach from the HTTP response before provider work or a user
                // callback. Never attach a second worker to this caller key.
                void launch(entry, start.method, JSON.parse(encoded).config);
            } else restore(entry, admitted);
        }
        return entry.terminal?.value.state === 'error' ? entry.terminal.value : { state: 'pending', ...(entry.record ? { observation: observation(entry.record) } : {}) };
    }
    async function dispatch(operation: string, value: unknown): Promise<unknown> {
        assertActive();
        const args = requireObject(value, 'Managed generation arguments');
        if (Object.hasOwn(BROWSER_PROMPT_OPERATIONS, operation)) {
            if (!prompts) throw new ApiError(422, 'unsupported', 'Persistent browser prompts require generation and account-data approval.');
            return prompts.dispatch(operation, args);
        }
        if (operation === 'generation.toolBatch.claim' || operation === 'generation.toolCall.claim' || operation === 'generation.toolCall.result') {
            const fields = operation === 'generation.toolBatch.claim' ? ['invocationId', 'batchId', 'expectedRevision', 'catalogRevision', 'executionId']
                : operation === 'generation.toolCall.claim' ? ['invocationId', 'batchId', 'expectedRevision', 'executionId', 'callId', 'attemptId']
                    : ['invocationId', 'batchId', 'expectedRevision', 'executionId', 'callId', 'attemptId', 'result', 'isError', 'displayMessage'];
            keys(args, fields);
            await options.checkPlan?.();
            assertActive();
            const entry = find(args.invocationId);
            const record = entry.record;
            if (!record || entry.cancelled || entry.settled || record.restored || !record.workerActive || record.acknowledged || shouldStopGeneration(record)
                || getGenerationByClient(entry.callerKey, session.handle, session.directories) !== record) {
                throw conflict('Tool execution requires this invocation’s current live generation worker. Inspect the retained outcome; do not retry it.');
            }
            if (operation === 'generation.toolBatch.claim') return claimClientToolBatch(record, args.batchId, args);
            if (operation === 'generation.toolCall.claim') return claimClientToolCall(record, args.batchId, args);
            return submitClientToolCallResult(record, args.batchId, args);
        }
        if ((operation === 'generation.poll' || operation === 'generation.ack') && options.withOrdinaryPostCommit) {
            const entry = find(args.invocationId);
            if (entry.sourceOrdinary && entry.record?.status === 'done' && entry.record.committed) {
                return options.withOrdinaryPostCommit(entry.record, () => operation === 'generation.poll' ? poll(args, true) : acknowledge(args, true));
            }
        }
        if (operation === 'generation.start' || operation === 'generation.cancel') return startOrCancel(operation, args);
        if (operation === 'generation.poll') return poll(args);
        if (operation === 'generation.ack.chunk') return acknowledgeChunk(args);
        if (operation === 'generation.ack') return acknowledge(args);
        if (operation === 'generation.models') {
            keys(args, ['option']);
            if (args.option !== undefined) json(args.option, MAX_BROWSER_GENERATION_ARGUMENT_BYTES);
            const models = await discovery.api.getModelList(args.option);
            assertActive();
            json(models, MAX_BROWSER_GENERATION_RESPONSE_BYTES);
            return models;
        }
        if (operation === 'generation.proxies') {
            keys(args, []);
            const proxies = discovery.api.getProxyPresetNames();
            json(proxies, MAX_BROWSER_GENERATION_RESPONSE_BYTES);
            return proxies;
        }
        throw new ApiError(422, 'unsupported', 'Unknown managed generation operation.');
    }
    function dispose(): void {
        if (disposed) return;
        disposed = true;
        signal.removeEventListener('abort', dispose);
        prompts?.dispose();
        consent.dispose();
        discovery.dispose();
        for (const entry of invocations.values()) {
            if (entry.sourceOrdinary && !entry.settled && entry.record?.status === 'done' && entry.record.committed) {
                entry.requiresReview = true;
                if (entry.record.snapshot) entry.record.snapshot.requiresReview = true;
            }
            entry.cancelled = true;
            entry.bridge?.dispose();
            clearCallbacks(entry, conflict('The browser generation owner was destroyed or revoked.'));
        }
    }
    signal.addEventListener('abort', dispose, { once: true });
    if (signal.aborted) dispose();
    return { dispatch, consent: (action, value) => consent[action](value), dispose, macroCallback, observeRetired, observe(invocationId) { return typeof invocationId === 'string' ? observation(invocations.get(invocationId)?.record) : undefined; } };
}
