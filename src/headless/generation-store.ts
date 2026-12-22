import crypto from 'node:crypto';

import { clearJournalCache, initializeJournal, journalEntries, legacyUncertain, readClientJournal, readJournal, writeJournal, storageFailure } from './generation-journal.js';
import { acquireGenerationOwner } from './generation-owner.js';
import { ApiError, getUserKey } from './contract.js';
import { isDeepStrictEqual } from 'node:util';
import type { WorldInfoMacroChanges } from './world-info-runtime/loaded-callback.js';

const TERMINAL_TTL_MS = 5 * 60 * 1000;
const MAX_RESTORED_RECORDS = 100;
const MAX_PLUGIN_EVENTS = 64;

export type GenerationCitation = { url: string; title?: string; citedText?: string; startCharIndex?: number; endCharIndex?: number };

export interface GenerationRecord {
    [key: string]: any;
    requestId: string;
    userKey: string;
    clientRequestId: string;
    characterId: string;
    /** An additional read lease only while the worker can still use this card. */
    sourceSpeakerId?: string;
    chatId: string;
    type: string;
    status: string;
    seq: number;
    text: string;
    reasoning: string;
    events: Array<{ seq: number; type: string; data: Record<string, any> }>;
    subscribers: Set<import('express').Response>;
    controller: AbortController;
    heartbeat: NodeJS.Timeout | null;
    createdAt: number;
    finishedAt?: number;
    error: { code: string; message: string; retryable: boolean } | null;
    cancelOutcome: string | null;
    committed: boolean;
    providerDispatched?: boolean;
    usage?: Record<string, number> | null;
    generatedImages?: string[];
    citations?: GenerationCitation[];
    snapshot?: Record<string, any>;
}

/**
 * @typedef {object} GenerationEvent
 * @property {number} seq Event sequence
 * @property {string} type Event type
 * @property {Record<string, any>} data Event data
 */

/**
 * @typedef {object} GenerationRecord
 * @property {string} requestId Request identifier
 * @property {string} userKey Hashed user key
 * @property {string} clientRequestId Client idempotency key
 * @property {string} characterId Character identifier
 * @property {string} chatId Chat identifier
 * @property {string} type Generation type
 * @property {string} status Generation status
 * @property {number} seq Last event sequence
 * @property {string} text Accumulated output
 * @property {string} reasoning Accumulated reasoning
 * @property {GenerationEvent[]} events Bounded live event journal
 * @property {Set<import('express').Response>} subscribers SSE subscribers
 * @property {AbortController} controller Provider abort controller
 * @property {NodeJS.Timeout} heartbeat Heartbeat timer
 * @property {number} createdAt Creation timestamp
 * @property {number} [finishedAt] Terminal timestamp
 * @property {{code: string, message: string, retryable: boolean}|null} error Terminal error
 * @property {string|null} cancelOutcome Cancellation outcome
 * @property {boolean} committed Whether the chat was committed
 * @property {Record<string, any>} [snapshot] Final snapshot
 */

/** @type {Map<string, GenerationRecord>} */
const generations = new Map();
/** @type {Map<string, string>} */
const idempotency = new Map();
/** @type {Set<string>} Directories whose journals have already been restored */
const restoredDirectories = new Set();
/** @type {Map<string, Promise<void>>} Per-chat serialization of detached generations */
const chatLocks = new Map();
/** Provider progress stays process-local and never becomes part of a durable record. */
const generationProgressListeners = new WeakMap<GenerationRecord, Set<(text: string, reasoning: string) => void>>();
/** Browser callback saves update only the live worker's variable namespace. */
type GenerationMacroVariableUpdate = (variables: Record<string, unknown>) => void;
const generationMacroVariables = new WeakMap<GenerationRecord, GenerationMacroVariableUpdate>();
const generationMacroCaptures = new WeakMap<GenerationRecord, { changes: WorldInfoMacroChanges; bytes: number }>();
/** Only acknowledged saves carrying this record's currently validated callback binding enter this capture. */
export async function captureGenerationMacroVariables(record: GenerationRecord | undefined, callback: () => Promise<void>): Promise<WorldInfoMacroChanges | void> {
    if (!record) return callback();
    if (generationMacroCaptures.has(record)) throw new ApiError(409, 'conflict', 'Generation already owns a World Info variable capture.');
    const capture = { changes: {} as WorldInfoMacroChanges, bytes: 0 };
    generationMacroCaptures.set(record, capture);
    try {
        await callback();
        if (shouldStopGeneration(record)) throw new ApiError(409, 'conflict', 'World Info variable capture was cancelled.');
        return capture.changes;
    } finally { generationMacroCaptures.delete(record); }
}
const committedMacroEffects = new WeakSet<GenerationRecord>();
/** The browser validates the current ordinary callback binding before this synchronous variable-only save. */
export function withCommittedGenerationMacroEffects<T>(record: GenerationRecord, save: () => T): T {
    if (generations.get(record.requestId) !== record || record.restored || record.status !== 'done' || !record.committed || !record.workerActive
        || !record.acknowledged || record.cancelRequested || record.cancelOutcome || record.error || !record.snapshot?.sourceOrdinaryResult
        || committedMacroEffects.has(record)) throw new ApiError(409, 'conflict', 'Committed macro effects require their owned ordinary callback.');
    committedMacroEffects.add(record);
    try { return save(); } finally { committedMacroEffects.delete(record); }
}
export function registerGenerationMacroVariables(record: GenerationRecord, update: (variables: Record<string, unknown>) => void): () => void {
    generationMacroVariables.set(record, update);
    return () => { generationMacroVariables.delete(record); };
}
export function publishGenerationMacroVariables(record: GenerationRecord, variables: Record<string, unknown>, scope: 'chat' | 'global' = 'chat', before: Record<string, unknown> = {}): void {
    if (scope === 'chat') generationMacroVariables.get(record)?.(variables);
    const capture = generationMacroCaptures.get(record);
    if (!capture || shouldStopGeneration(record)) return;
    const changes = capture.changes[scope] ??= new Map();
    for (const key of new Set([...Object.keys(before), ...Object.keys(variables)])) {
        if (Object.hasOwn(before, key) === Object.hasOwn(variables, key) && isDeepStrictEqual(before[key], variables[key])) continue;
        const value: [] | [unknown] = Object.hasOwn(variables, key) ? [variables[key]] : [];
        capture.bytes += Buffer.byteLength(JSON.stringify([key, value]));
        if (capture.bytes > 16_777_216) throw new ApiError(413, 'validation', 'World Info callback variable changes exceed their size limit.');
        changes.set(key, value);
    }
    if (scope === 'global') {
        capture.changes.globalsOriginalDigest ??= crypto.createHash('sha256').update(JSON.stringify(before)).digest('hex');
        capture.changes.globalsBaseline = variables;
    }
}
let packageMaintenance = false;
/** Fence every user's generation admission while privileged package files change. */
export async function withPackageMaintenance<T>(work: () => Promise<T>): Promise<T> {
    if (packageMaintenance || [...generations.values()].some(record => !isTerminal(record.status) || record.workerActive)) throw new ApiError(409, 'conflict', 'Wait for active generations or package operations to finish.');
    packageMaintenance = true;
    try { return await work(); } finally { packageMaintenance = false; }
}

/** In-memory liveness only; history writes must still use assertChatIdle. */
export function hasActiveChatGeneration(handle: string, characterId: string, chatId: string, targetKind = 'character'): boolean {
    const userKey = getUserKey(handle);
    for (const record of generations.values()) {
        if ((record.targetKind ?? 'character') === targetKind && record.userKey === userKey && (targetKind === 'group' || record.characterId === characterId) && record.chatId === chatId && (!isTerminal(record.status) || record.workerActive)) return true;
    }
    return false;
}

/** Cancel only live in-process work in the caller's selected account and chat. */
export function cancelActiveChatGeneration(handle: string, characterId: string, chatId: string, directories: { root: string }, targetKind = 'character'): boolean {
    const userKey = getUserKey(handle);
    let stopped = false;
    // Groups sharing one file block each other's writes, but do not own each other's turns.
    for (const record of generations.values()) {
        if ((record.targetKind ?? 'character') !== targetKind || record.userKey !== userKey || record.directories?.root !== directories.root
            || record.characterId !== characterId || record.chatId !== chatId || isTerminal(record.status)) continue;
        if (cancel(record)) stopped = true;
    }
    return stopped;
}

/**
 * Reject transcript mutations while a detached generation may still commit.
 * Checks admission records as well as the lock, including accepted work that
 * has not yet acquired its chat lock. Call and mutate without an intervening
 * await so another request cannot be admitted between the check and write.
 * @param {string} handle User handle
 * @param {string} characterId Character identifier
 * @param {string} chatId Chat identifier
 * @returns {void}
 */
export function assertChatIdle(handle: string, characterId: string, chatId: string, directories: any = null, targetKind = 'character', owner?: GenerationRecord) {
    if (directories) restoreGenerations(directories);
    const userKey = getUserKey(handle);
    if (owner && (generations.get(owner.requestId) !== owner || owner.userKey !== userKey || owner.directories?.root !== directories?.root
        || (owner.targetKind ?? 'character') !== targetKind || owner.characterId !== characterId || owner.chatId !== chatId
        || !owner.workerActive || shouldStopGeneration(owner) && !committedMacroEffects.has(owner))) throw new ApiError(409, 'conflict', 'The generation no longer owns this chat. No variable effects were saved.');
    for (const record of generations.values()) {
        if (record !== owner && (record.targetKind ?? 'character') === targetKind && record.userKey === userKey
            && (targetKind === 'group' || record.characterId === characterId) && record.chatId === chatId
            && (!isTerminal(record.status) || record.workerActive)) throw new ApiError(409, 'conflict', 'This chat has an active generation. Stop it and wait for completion before changing history.');
    }
    for (const entry of directories ? journalEntries(directories) : []) {
        const record = generations.get(entry.requestId) ?? entry;
        if ((record.targetKind ?? 'character') === targetKind && record.userKey === userKey && (targetKind === 'group' || record.characterId === characterId) && record.chatId === chatId && !record.acknowledged && (record.status === 'unknown' || (record.status === 'cancelled' && record.cancelOutcome === 'unknown'))) throw new ApiError(409, 'conflict', 'This chat has an unresolved generation outcome. Inspect and acknowledge it before changing history.');
    }
}

/**
 * Reject character mutation/deletion while any of its turns can still commit.
 * @param {string} handle User handle
 * @param {string} characterId Character identifier
 * @returns {void}
 */
export function assertCharacterIdle(handle: string, characterId: string, directories: any = null, targetKind = 'character') {
    if (directories) restoreGenerations(directories);
    const userKey = getUserKey(handle);
    for (const record of generations.values()) {
        if ((record.targetKind ?? 'character') === targetKind && record.userKey === userKey && (record.characterId === characterId || record.sourceSpeakerId === characterId) && (!isTerminal(record.status) || record.workerActive)) {
            throw new ApiError(409, 'conflict', `This ${targetKind} has an active generation. Wait for it to finish before changing it.`);
        }
    }
    for (const entry of directories ? journalEntries(directories) : []) {
        const record = generations.get(entry.requestId) ?? entry;
        if ((record.targetKind ?? 'character') === targetKind && record.userKey === userKey && record.characterId === characterId && !record.acknowledged && (record.status === 'unknown' || (record.status === 'cancelled' && record.cancelOutcome === 'unknown'))) throw new ApiError(409, 'conflict', `This ${targetKind} has an unresolved generation outcome. Inspect and acknowledge it before changing it.`);
    }
}

/**
 * Serializes work on one chat file so two detached generations cannot read the
 * same JSONL and clobber each other's commit.
 * @param {string} chatPath Chat file path
 * @param {() => Promise<any>} work Work to run
 * @returns {Promise<any>} Work result
 */
export async function withChatLock(chatPath: string, work: any) {
    const previous = chatLocks.get(chatPath) ?? Promise.resolve();
    let release: (value?: void) => void = () => {};
    const current = new Promise<void>(resolve => { release = resolve; });
    chatLocks.set(chatPath, current);
    await previous;
    try {
        return await work();
    } finally {
        release();
        if (chatLocks.get(chatPath) === current) chatLocks.delete(chatPath);
    }
}

const memoryKey = (directories: any, userKey: any, clientRequestId: any) => `${directories?.root ?? ''}:${userKey}:${clientRequestId}`;
function clientId(value: unknown): string {
    if (typeof value !== 'string' || !value || value.length > 200) throw new ApiError(400, 'validation', 'clientRequestId must be a non-empty string up to 200 characters.');
    return value;
}
function canonical(value: any): any {
    if (Array.isArray(value)) return value.map(canonical);
    return value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key: any) => [key, canonical(value[key])])) : value;
}

/** Persist synchronously; storage failure is never an admission success. */
export function persistGeneration(directories: any, record: any) {
    if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
    const body = Object.fromEntries([
        'requestId', 'userKey', 'clientRequestId', 'characterId', 'chatId', 'type', 'targetKind',
        'fingerprint', 'status', 'seq', 'text', 'reasoning', 'reasoningSignature', 'error', 'committed',
        'cancelOutcome', 'cancelRequested', 'providerDispatched', 'drained',
        'acknowledged', 'usage', 'usageByCall', 'providerCallCount', 'groupProgress', 'pluginEvents', 'toolCalls', 'toolBatches', 'clientTools', 'createdAt', 'finishedAt', 'snapshot', 'generatedImages', 'citations',
    ].map(key => [key, record[key] ?? null]));
    writeJournal(directories, body);
    record.lastPersistedAt = Date.now();
    record.dirty = false;
}

function hydrate(body: any, directories: any) {
    const existing = generations.get(body.requestId);
    if (existing) return existing;
    const inFlight = !isTerminal(body.status);
    const legacyAmbiguous = legacyUncertain(body);
    const storedFullText = body.type === 'quiet' ? body.snapshot?.text : body.snapshot?.message?.mes;
    const repairedText = typeof storedFullText === 'string' && typeof body.text === 'string' && body.text.length === 64 * 1024 && storedFullText.length > body.text.length && storedFullText.startsWith(body.text) ? storedFullText : String(body.text ?? '');
    const quietCommitFix = body.type === 'quiet' && body.status === 'done' && body.committed && body.snapshot?.sourceQuietUserMessage?.state !== 'committed';
    const record: GenerationRecord = {
        ...body, text: repairedText, reasoning: String(body.reasoning ?? ''),
        status: inFlight || (legacyAmbiguous && body.status === 'error') ? 'unknown' : body.status,
        error: inFlight || (legacyAmbiguous && body.status === 'error') ? { code: 'unknown', message: 'Generation was interrupted by a server restart or an incomplete admission. Inspect the chat and acknowledge the outcome; it was not replayed.', retryable: false } : body.error,
        cancelOutcome: inFlight || legacyAmbiguous ? 'unknown' : body.cancelOutcome,
        committed: quietCommitFix ? false : Boolean(body.committed),
        providerDispatched: body.providerDispatched ?? (inFlight || legacyAmbiguous || body.status === 'done'),
        usageByCall: Array.isArray(body.usageByCall) ? body.usageByCall : [],
        providerCallCount: Number.isSafeInteger(body.providerCallCount) && body.providerCallCount >= 0 ? body.providerCallCount : 0,
        events: [], subscribers: new Set(), cancelListeners: new Set(), controller: new AbortController(),
        heartbeat: null, directories, workerActive: false, drained: true,
        acknowledged: inFlight || legacyAmbiguous ? false : body.acknowledged === true || (body.acknowledged == null && body.status === 'done'),
        restored: true, lastPersistedAt: 0,
    };
    if (inFlight || body.drained === false || legacyAmbiguous || quietCommitFix || repairedText !== body.text) persistGeneration(directories, record);
    generations.set(record.requestId, record);
    idempotency.set(memoryKey(directories, record.userKey, record.clientRequestId), record.requestId);
    return record;
}

export function restoreGenerations(directories: any) {
    if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
    const key = directories.root;
    if (restoredDirectories.has(key)) return 0;
    initializeJournal(directories);
    const entries = journalEntries(directories);
    // Cache recent terminal results, but restore every interrupted admission.
    // Older results remain directly addressable through their durable index.
    const recent = entries.filter((entry, index) => index < MAX_RESTORED_RECORDS || !isTerminal(entry.status));
    let restored = 0;
    for (const entry of recent) {
        if (generations.has(entry.requestId)) continue;
        const body = readJournal(directories, entry.requestId);
        if (!body) throw storageFailure();
        hydrate(body, directories);
        restored++;
    }
    restoredDirectories.add(key);
    return restored;
}

export function createGeneration({ handle, clientRequestId: rawClientRequestId, characterId, chatId, type, directories, requestIdentity, reservationOnly = false, targetKind = 'character' }: {
    handle: string; clientRequestId: unknown; characterId: string; chatId: string; type: string;
    directories?: { root: string }; requestIdentity?: unknown; reservationOnly?: boolean; targetKind?: string;
}) {
    if (packageMaintenance) throw new ApiError(409, 'conflict', 'Package maintenance is in progress. No generation was admitted.');
    const clientRequestId = clientId(rawClientRequestId);
    if (!['character', 'group'].includes(targetKind)) throw new ApiError(400, 'validation', 'Unknown generation target kind.');
    if (directories) restoreGenerations(directories);
    const userKey = getUserKey(handle);
    const key = memoryKey(directories, userKey, clientRequestId);
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(canonical(requestIdentity ?? { characterId, chatId, type }))).digest('hex');
    const existingId = idempotency.get(key);
    let existing = existingId ? generations.get(existingId) : null;
    if (!existing && directories) {
        const body = readClientJournal(directories, userKey, clientRequestId);
        if (body) existing = hydrate(body, directories);
    }
    if (existing) {
        if (!existing.fingerprint) throw new ApiError(409, 'conflict', 'A legacy request identity already exists. Inspect it with a read-only lookup instead of submitting another payload.');
        if ((existing.targetKind ?? 'character') !== targetKind || existing.characterId !== characterId || existing.chatId !== chatId || existing.type !== type || (existing.fingerprint && existing.fingerprint !== fingerprint)) throw new ApiError(409, 'conflict', 'clientRequestId was already used for a different generation payload.');
        return { record: existing, existing: true };
    }
    if (!reservationOnly) assertChatIdle(handle, characterId, chatId, null, targetKind);
    for (const entry of reservationOnly ? [] : directories ? journalEntries(directories) : generations.values()) {
        if ((entry.targetKind ?? 'character') !== targetKind || entry.userKey !== userKey || (targetKind !== 'group' && entry.characterId !== characterId) || entry.chatId !== chatId) continue;
        if (isTerminal(entry.status) && !['unknown', 'cancelled'].includes(entry.status)) continue;
        const record = generations.get(entry.requestId) ?? (directories ? hydrate(readJournal(directories, entry.requestId) ?? (() => { throw storageFailure(); })(), directories) : entry);
        if (!record.acknowledged && (record.status === 'unknown' || (record.status === 'cancelled' && record.cancelOutcome === 'unknown'))) throw new ApiError(409, 'conflict', 'This chat has an unresolved generation outcome. Inspect the saved result and acknowledge it before sending again.');
    }
    const record: GenerationRecord = {
        requestId: crypto.randomUUID(), userKey, clientRequestId, characterId, chatId, type, targetKind, fingerprint,
        status: 'accepted', seq: 0, text: '', reasoning: '', events: [], subscribers: new Set(),
        controller: new AbortController(), heartbeat: null, createdAt: Date.now(), error: null,
        cancelOutcome: null, cancelRequested: false, providerDispatched: false,
        workerActive: false, drained: true, acknowledged: false,
        committed: false, usage: null, usageByCall: [], providerCallCount: 0, pluginEvents: [], cancelListeners: new Set(), restored: false, directories: directories ?? null,
    };
    // Neither the record nor a billable worker is published before the snapshot
    // and permanent client-key index are both synchronized.
    persistGenerationIfPossible(record);
    generations.set(record.requestId, record);
    idempotency.set(key, record.requestId);
    const heartbeat = setInterval(() => emit(record, 'heartbeat', {}), 15_000);
    record.heartbeat = heartbeat;
    heartbeat.unref();
    emit(record, 'accepted', { requestId: record.requestId, status: record.status });
    return { record, existing: false };
}

export function getGeneration(requestId: any, handle: any, directories: any) {
    if (directories) restoreGenerations(directories);
    let record = generations.get(requestId);
    if (!record && directories) {
        const body = readJournal(directories, requestId);
        if (body?.userKey === getUserKey(handle)) record = hydrate(body, directories);
    }
    if (!record || record.userKey !== getUserKey(handle) || (record.directories && directories && record.directories.root !== directories.root)) throw new ApiError(404, 'not_found', 'Generation not found.');
    return record;
}

export function getGenerationByClient(clientRequestId: any, handle: any, directories: any) {
    clientId(clientRequestId);
    restoreGenerations(directories);
    const userKey = getUserKey(handle);
    const cached = idempotency.get(memoryKey(directories, userKey, clientRequestId));
    if (cached) return getGeneration(cached, handle, directories);
    const body = readClientJournal(directories, userKey, clientRequestId);
    if (!body) throw new ApiError(404, 'not_found', 'Generation has not been admitted at this lookup. Reserve or stop this caller key before sending another request.');
    return hydrate(body, directories);
}

export function listGenerations(handle: any, directories: any, { characterId, chatId, before = '', limit = 20, unresolvedOnly = false, targetKind = 'character' }: any) {
    if (!['character', 'group'].includes(targetKind)) throw new ApiError(400, 'validation', 'Unknown generation target kind.');
    restoreGenerations(directories);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ApiError(400, 'validation', 'Generation page limit must be 1..100.');
    const userKey = getUserKey(handle);
    let entries = journalEntries(directories).filter(entry => (entry.targetKind ?? 'character') === targetKind && entry.userKey === userKey && (targetKind === 'group' || entry.characterId === characterId) && entry.chatId === chatId);
    if (before) {
        const offset = entries.findIndex(entry => entry.requestId === before);
        if (offset < 0) throw new ApiError(400, 'validation', 'Generation cursor is not in this chat.');
        entries = entries.slice(offset + 1);
    }
    if (unresolvedOnly) entries = entries.filter(entry => {
        const item = generations.get(entry.requestId) ?? entry;
        return !isTerminal(item.status) || item.drained === false || (!item.acknowledged && (item.status === 'unknown' || (item.status === 'cancelled' && item.cancelOutcome === 'unknown')));
    });
    const page = entries.slice(0, limit).map(entry => {
        const record = generations.get(entry.requestId) ?? (!isTerminal(entry.status) ? getGeneration(entry.requestId, handle, directories) : entry);
        return { requestId: entry.requestId, clientRequestId: entry.clientRequestId, targetKind, characterId: entry.characterId, chatId,
            type: entry.type, status: record.status, seq: record.seq ?? 0, committed: Boolean(record.committed),
            drained: record.drained !== false, acknowledged: record.acknowledged === true,
            createdAt: new Date(entry.createdAt).toISOString() };
    });
    return { generations: page, hasMore: entries.length > limit, nextBefore: entries.length > limit ? page.at(-1)?.requestId ?? null : null };
}

export function abandonClientGeneration(handle: any, directories: any, clientRequestId: any, characterId: any, chatId: any, targetKind = 'character') {
    clientId(clientRequestId);
    if (!['character', 'group'].includes(targetKind)) throw new ApiError(400, 'validation', 'Unknown generation target kind.');
    let existing;
    try { existing = getGenerationByClient(clientRequestId, handle, directories); } catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; }
    if (existing) {
        if ((existing.targetKind ?? 'character') !== targetKind || existing.characterId !== characterId || existing.chatId !== chatId) throw new ApiError(409, 'conflict', 'Request identity belongs to a different chat.');
        cancel(existing);
        return snapshot(existing);
    }
    // This synchronous durable reservation wins against any not-yet-admitted
    // delayed POST using the same caller key. It never dispatches a provider.
    const created = createGeneration({ handle, directories, clientRequestId, characterId, chatId, type: 'abandoned', reservationOnly: true, targetKind });
    cancel(created.record);
    return snapshot(created.record);
}

function persistGenerationIfPossible(record: any) {
    if (record.directories) persistGeneration(record.directories, record);
}
function persistOutcome(record: any) {
    try { persistGenerationIfPossible(record); return true; } catch {
        record.status = 'unknown';
        if (record.error?.code !== 'storage') record.error = { code: 'storage', message: `The generation journal could not be synchronized. Inspect the chat and do not repeat automatically.${record.error?.message ? ' Previous result: ' + record.error.message : ''}`, retryable: false };
        record.acknowledged = false;
        return false;
    }
}

export const shouldStopGeneration = (record: any) => record.cancelRequested || isTerminal(record.status);

/** Registers an in-memory observer for an admitted cancellation. */
export function onGenerationCancellation(record: any, listener: (outcome: string) => void): () => void {
    (record.cancelListeners ??= new Set()).add(listener);
    return () => record.cancelListeners?.delete(listener);
}
/** Registers an in-process observer for credential-redacted provider progress. */
export function subscribeGenerationProgress(record: GenerationRecord, listener: (text: string, reasoning: string) => void): () => void {
    let listeners = generationProgressListeners.get(record);
    if (!listeners) generationProgressListeners.set(record, listeners = new Set());
    listeners.add(listener);
    let subscribedRecord: GenerationRecord | undefined = record;
    let subscribedListeners: Set<(text: string, reasoning: string) => void> | undefined = listeners;
    let subscribedListener: ((text: string, reasoning: string) => void) | undefined = listener;
    return () => {
        const target = subscribedRecord;
        const currentListeners = subscribedListeners;
        const currentListener = subscribedListener;
        if (!target || !currentListeners || !currentListener) return;
        currentListeners.delete(currentListener);
        if (!currentListeners.size) generationProgressListeners.delete(target);
        subscribedRecord = undefined;
        subscribedListeners = undefined;
        subscribedListener = undefined;
    };
}

/** Notifies private progress observers with the latest cumulative provider output. */
export function publishGenerationProgress(record: GenerationRecord): void {
    const listeners = generationProgressListeners.get(record);
    if (!listeners?.size) return;
    for (const listener of listeners) listener(record.text, record.reasoning);
}

/** Persist the selected speaker order before any group provider request. */
export function prepareGroupProgress(record: any, members: any, previousGenerationIds: any = []) {
    if (record.targetKind !== 'group' || shouldStopGeneration(record) || record.groupProgress || record.providerDispatched) {
        throw new ApiError(409, 'conflict', 'Group generation progress cannot be initialized.');
    }
    if (!Array.isArray(members) || members.length > 1000 || members.some(member => typeof member !== 'string' || !member || Buffer.byteLength(member) > 255)) {
        throw new ApiError(400, 'validation', 'Invalid group generation member list.');
    }
    const existingIds = new Set(previousGenerationIds);
    let generationId = Date.now();
    while (existingIds.has(generationId)) generationId++;
    record.groupProgress = { generationId, members: [...members], completed: [] };
    persistGenerationIfPossible(record);
}

/** Record a transcript commit before moving to the next group member. */
export function recordGroupCommit(record: any, member: any, messageIndex: any) {
    const progress = record.groupProgress;
    if (record.targetKind !== 'group' || shouldStopGeneration(record) || !progress || progress.members[progress.completed.length] !== member || !Number.isSafeInteger(messageIndex) || messageIndex < 0) {
        throw new ApiError(409, 'conflict', 'Group generation commit is out of order.');
    }
    progress.completed.push({ member, messageIndex });
    record.committed = true;
    persistGenerationIfPossible(record);
}

export function beginGeneration(record: any) {
    if (shouldStopGeneration(record)) return false;
    record.workerActive = true;
    record.drained = false;
    try { persistGenerationIfPossible(record); } catch (error: any) { record.workerActive = false; record.drained = true; fail(record, 'storage', error.message); return false; }
    if (record.directories) {
        record.checkpointTimer = setInterval(() => {
            if (!record.dirty || shouldStopGeneration(record)) return;
            try { persistGenerationIfPossible(record); } catch (error: any) {
                record.controller.abort();
                fail(record, 'unknown', error.message, false);
            }
        }, 500);
        record.checkpointTimer.unref?.();
    }
    return true;
}
export function markProviderDispatched(record: any) {
    if (shouldStopGeneration(record)) throw new ApiError(409, 'conflict', 'Generation was cancelled before provider dispatch.');
    record.providerDispatched = true;
    record.reasoningSignature = null;
    if (record.targetKind === 'group' || record.clientTools) {
        record.providerCallCount = (record.providerCallCount ?? 0) + 1;
        record.usageByCall ??= [];
        record.usageByCall.push(null);
        if (record.clientTools) record.usage = null;
    }
    persistGenerationIfPossible(record);
}
export function endGeneration(record: any) {
    record.workerActive = false;
    record.drained = true;
    if (record.cancelRequested && (!isTerminal(record.status) || record.workerActive)) {
        record.status = 'cancelled';
        const uncertain = record.providerDispatched || record.snapshot?.sourceQuietUserMessage;
        record.cancelOutcome = uncertain ? 'unknown' : 'cancelled';
        record.acknowledged = !uncertain;
        persistOutcome(record);
        emit(record, record.status === 'cancelled' ? 'cancelled' : 'error', { outcome: record.cancelOutcome, committed: record.committed, drained: true, ...record.error });
        finish(record);
    } else if (isTerminal(record.status)) persistOutcome(record);
}

export function acknowledgeGeneration(record: any, expectedSeq: any) {
    if (!isTerminal(record.status) || record.workerActive || !record.drained) throw new ApiError(409, 'conflict', 'Wait for the local generation worker to stop before acknowledging its outcome.');
    if (expectedSeq !== record.seq) throw new ApiError(409, 'conflict', 'Generation state changed. Refresh before acknowledging.');
    record.acknowledged = true;
    try { persistGenerationIfPossible(record); } catch (error) { record.acknowledged = false; throw error; }
    return snapshot(record);
}

/**
 * Records bounded plugin events on a generation and emits them to subscribers.
 * @param {GenerationRecord} record Generation record
 * @param {Array<Record<string, any>>} events Plugin events
 * @returns {void}
 */
export function recordPluginEvents(record: any, events: Array<Record<string, any>>) {
    if (!Array.isArray(events)) return;
    for (const event of events.slice(0, MAX_PLUGIN_EVENTS)) {
        const item = { event: String(event.event ?? 'plugin'), data: event.data ?? {}, extensionId: String(event.extensionId ?? '') };
        record.pluginEvents.push(item);
        emit(record, 'plugin', item);
    }
    if (record.pluginEvents.length > MAX_PLUGIN_EVENTS) {
        record.pluginEvents.splice(0, record.pluginEvents.length - MAX_PLUGIN_EVENTS);
    }
}

/**
 * Attaches provider usage information to a generation.
 * @param {GenerationRecord} record Generation record
 * @param {Record<string, any>|null} usage Provider usage
 * @returns {void}
 */
export function setUsage(record: any, usage: any) {
    if (!usage || typeof usage !== 'object') return;
    const fields = {
        promptTokens: usage.prompt_tokens ?? usage.promptTokens,
        completionTokens: usage.completion_tokens ?? usage.completionTokens,
        totalTokens: usage.total_tokens ?? usage.totalTokens,
        cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? usage.cachedTokens,
        reasoningTokens: usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoningTokens,
    };
    const reported = Object.fromEntries(Object.entries(fields).filter(([, value]) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0));
    if (Object.keys(reported).length) {
        if ((record.targetKind === 'group' || record.clientTools) && record.providerCallCount > 0) {
            record.usageByCall ??= [];
            record.usageByCall[record.providerCallCount - 1] = { ...(record.usageByCall[record.providerCallCount - 1] ?? {}), ...reported };
            if (record.clientTools) {
                const completeFields = Object.keys(fields).filter(key =>
                    record.usageByCall.every((call: any) => Number.isSafeInteger(call?.[key])));
                const totals = Object.fromEntries(completeFields
                    .map(key => [key, record.usageByCall.reduce((sum: any, call: any) => sum + call[key], 0)])
                    .filter(([, value]) => Number.isSafeInteger(value)));
                record.usage = Object.keys(totals).length ? totals : null;
            }
            record.dirty = true;
        } else {
            record.usage = { ...(record.usage ?? {}), ...reported };
        }
    }
}

/** Save the credential-redacted proposal before reporting unsupported execution. */
export function setToolCalls(record: any, calls: any) {
    record.toolCalls = calls;
    persistGenerationIfPossible(record);
}

/**
 * Emits a generation event to the snapshot and live subscribers.
 * @param {GenerationRecord} record Generation record
 * @param {string} type Event type
 * @param {Record<string, any>} data Event data
 * @returns {GenerationEvent} Emitted event
 */
export function emit(record: any, type: string, data: Record<string, any>) {
    const event = { seq: ++record.seq, type, data };
    if (type !== 'heartbeat') {
        record.events.push(event);
        if (record.events.length > 500) record.events.shift();
    }
    const payload = `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify({ ...data, seq: event.seq, requestId: record.requestId })}\n\n`;
    for (const response of record.subscribers) {
        if (response.writableEnded) {
            record.subscribers.delete(response);
            continue;
        }
        response.write(payload);
    }
    return event;
}

/**
 * Emits a stage event.
 * @param {GenerationRecord} record Generation record
 * @param {string} stage Stage name
 * @returns {void}
 */
export function stage(record: any, stage: string) {
    emit(record, 'stage', { stage });
}

/**
 * Appends a streamed token.
 * @param {GenerationRecord} record Generation record
 * @param {string} token Token text
 * @param {boolean} [isReasoning] Whether this is reasoning content
 * @returns {void}
 */
export function appendToken(record: any, token: string, isReasoning = false) {
    if (!token) return;
    if (isReasoning) {
        record.reasoning += token;
        emit(record, 'reasoning', { text: token });
    } else {
        record.text += token;
        emit(record, 'token', { text: token });
    }
    record.dirty = true;
    if (record.directories && Date.now() - (record.lastPersistedAt ?? 0) >= 500) persistGenerationIfPossible(record);
}

/**
 * Replaces the accumulated final text after post-generation hooks. The
 * token stream is left intact for reattachment; only the snapshot text is
 * updated so polling clients see the same text that was committed to the chat.
 * @param {GenerationRecord} record Generation record
 * @param {string} text Final transformed text
 * @returns {void}
 */
export function setFinalText(record: any, text: string) {
    const finalText = String(text ?? '');
    if (Buffer.byteLength(finalText) > 8_388_608) throw new ApiError(502, 'unknown', 'Transformed output exceeded its size limit; the generated text was not committed.');
    record.text = finalText;
}
export function setFinalReasoning(record: any, text: any) {
    const reasoning = String(text ?? '');
    if (Buffer.byteLength(reasoning) > 8_388_608) throw new ApiError(502, 'unknown', 'Transformed reasoning exceeded its size limit; the generated text was not committed.');
    record.reasoning = reasoning;
}

/**
 * Adds an SSE subscriber and sends current events after the given sequence.
 * @param {GenerationRecord} record Generation record
 * @param {import('express').Response} response Express response
 * @param {number} [afterSeq] Last received event sequence
 * @returns {() => void} Unsubscribe function
 */
export function subscribe(record: any, response: import('express').Response, afterSeq = 0) {
    response.status(200);
    response.set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
    });
    response.flushHeaders?.();
    record.subscribers.add(response);
    for (const event of record.events) {
        if (event.seq > afterSeq) {
            response.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify({ ...event.data, seq: event.seq, requestId: record.requestId })}\n\n`);
        }
    }
    if (isTerminal(record.status)) {
        response.end();
        record.subscribers.delete(response);
    }
    return () => record.subscribers.delete(response);
}

/**
 * Marks a generation as cancelled, unless it already reached a terminal state.
 * @param {GenerationRecord} record Generation record
 * @param {string} outcome Cancellation outcome
 * @returns {boolean} Whether cancellation changed the state
 */
export function cancel(record: any, outcome = 'requested') {
    if (isTerminal(record.status)) { record.cancelOutcome = 'unknown'; return false; }
    if (record.cancelRequested) return false;
    record.cancelRequested = true;
    record.cancelOutcome = outcome;
    record.status = 'cancelling';
    record.controller.abort();
    if (persistOutcome(record) && record.status === 'cancelling') {
        for (const listener of record.cancelListeners ?? []) {
            try { listener(outcome); } catch { /* cancellation observers cannot alter durable cancellation */ }
        }
    }
    emit(record, 'stage', { stage: 'cancelling', outcome });
    if (!record.workerActive) endGeneration(record);
    return true;
}

/**
 * Marks a generation as failed.
 * @param {GenerationRecord} record Generation record
 * @param {string} code Error code
 * @param {string} message Error message
 * @param {boolean} [retryable] Whether retry is allowed
 * @returns {void}
 */
export function fail(record: any, code: string, message: string, retryable = false) {
    if (isTerminal(record.status)) return;
    record.status = code === 'unknown' ? 'unknown' : 'error';
    record.error = { code, message, retryable };
    persistOutcome(record);
    emit(record, 'error', { ...record.error, committed: record.committed });
    finish(record);
}

/**
 * Marks a generation complete with its final message/result snapshot.
 * @param {GenerationRecord} record Generation record
 * @param {Record<string, any>} snapshot Final snapshot
 * @param {{committed?: boolean}} [options] Whether a transcript row was committed
 * @returns {void}
 */
export function complete(record: any, snapshot: Record<string, any>, { committed = true }: Record<string, any> = {}) {
    if (isTerminal(record.status)) return;
    record.status = 'done';
    record.snapshot = snapshot;
    record.committed = committed;
    record.acknowledged = true;
    if (!persistOutcome(record)) { emit(record, 'error', record.error); finish(record); return; }
    emit(record, 'message', snapshot);
    emit(record, 'done', { status: record.status, committed: record.committed, usage: record.usage ?? null });
    finish(record);
}

/**
 * Cleans up timers and schedules retention expiry.
 * @param {GenerationRecord} record Generation record
 * @returns {void}
 */
function finish(record: any) {
    record.finishedAt = Date.now();
    clearInterval(record.heartbeat);
    clearInterval(record.checkpointTimer);
    for (const response of record.subscribers) {
        response.end();
    }
    record.subscribers.clear();
    const timeout = setTimeout(() => {
        generations.delete(record.requestId);
        for (const [key, value] of idempotency) {
            if (value === record.requestId) idempotency.delete(key);
        }
    }, TERMINAL_TTL_MS);
    timeout.unref?.();
}

/**
 * Gets the public snapshot of a generation.
 * @param {GenerationRecord} record Generation record
 * @returns {Record<string, any>} Generation snapshot
 */
export function snapshot(record: any) {
    return {
        requestId: record.requestId,
        clientRequestId: record.clientRequestId,
        targetKind: record.targetKind ?? 'character',
        characterId: record.characterId,
        chatId: record.chatId,
        type: record.type,
        status: record.status,
        seq: record.seq,
        text: record.text,
        reasoning: record.reasoning,
        reasoningSignature: record.reasoningSignature ?? null,
        error: record.error,
        committed: record.committed,
        drained: record.drained !== false,
        acknowledged: record.acknowledged === true,
        providerDispatched: record.providerDispatched === true,
        cancelOutcome: record.cancelOutcome,
        usage: record.usage ?? null,
        generatedImages: record.generatedImages ?? [],
        ...(record.citations?.length ? { citations: record.citations } : {}),
        toolCalls: record.toolCalls ?? [],
        toolBatches: record.toolBatches ?? [],
        usageByCall: record.targetKind === 'group' || record.clientTools ? record.usageByCall ?? [] : undefined,
        groupProgress: record.targetKind === 'group' ? record.groupProgress ?? null : undefined,
        warnings: record.snapshot?.warnings ?? null,
        pluginEvents: record.pluginEvents ?? [],
        restored: Boolean(record.restored),
        createdAt: new Date(record.createdAt).toISOString(),
        finishedAt: record.finishedAt ? new Date(record.finishedAt).toISOString() : null,
        snapshot: record.snapshot ?? null,
        urls: generationUrls(record.requestId),
    };
}

/**
 * Gets stable generation URLs.
 * @param {string} requestId Generation identifier
 * @returns {Record<string, string>} URLs
 */
export function generationUrls(requestId: string) {
    const base = `/api/v1/generations/${encodeURIComponent(requestId)}`;
    return { snapshotUrl: base, eventUrl: `${base}/events`, cancelUrl: `${base}/cancel` };
}

/**
 * Checks whether a status is terminal.
 * @param {string} status Status
 * @returns {boolean} Whether terminal
 */
export function isTerminal(status: string) {
    return ['done', 'error', 'unknown', 'cancelled'].includes(status);
}

/**
 * Clears all generation state. Intended for tests.
 * @returns {void}
 */
export function clearGenerations() {
    for (const record of generations.values()) {
        clearInterval(record.heartbeat);
        clearInterval(record.checkpointTimer);
        for (const response of record.subscribers) response.end();
    }
    generations.clear();
    idempotency.clear();
    restoredDirectories.clear();
    clearJournalCache();
    chatLocks.clear();
}
