import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import { ApiError } from './contract.js';
import type { HeadlessSession } from './session.js';

export type NativeQuickReplyReceipt = {
    state: 'done' | 'error' | 'unknown';
    requestId: string;
    output?: string;
    error?: { code: string; message: string };
};

type StoredRequest = NativeQuickReplyReceipt & { fingerprint: string; executionId: string; bootId: string; status: 'pending' | 'done' | 'unknown' };
type Journal = { version: 1; requests: Record<string, StoredRequest> };

 type Admission = { kind: 'fresh'; requestId: string; executionId: string; fingerprint: string } | { kind: 'receipt'; receipt: NativeQuickReplyReceipt };

const JOURNAL_NAME = '.tavern-helper-quick-reply-operations.json';
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_REQUESTS = 2048;
const BOOT_ID = crypto.randomUUID();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;

function fail(message: string): never { throw new ApiError(422, 'storage', message); }
function conflict(message: string): never { throw new ApiError(409, 'conflict', message); }
function journalPath(session: HeadlessSession) { return path.join(session.directories.root, JOURNAL_NAME); }
function fingerprint(input: { executionId: string; expectedRevision: string; index: number }) {
    return crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
}
function readJournal(session: HeadlessSession): Journal {
    const file = journalPath(session);
    let bytes: Buffer;
    try {
        const stat = fs.lstatSync(file);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_BYTES) fail('Quick Reply operation journal is invalid or oversized.');
        bytes = fs.readFileSync(file);
    } catch (error) {
        if (error instanceof ApiError) throw error;
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, requests: Object.create(null) };
        fail('Quick Reply operation journal could not be read.');
    }
    let value: unknown;
    try { value = JSON.parse(bytes.toString('utf8')); } catch { fail('Quick Reply operation journal is not valid JSON.'); }
    if (!value || typeof value !== 'object' || Array.isArray(value) || (value as any).version !== 1 || !(value as any).requests || typeof (value as any).requests !== 'object' || Array.isArray((value as any).requests)) fail('Quick Reply operation journal has an invalid shape.');
    const requests = (value as any).requests as Record<string, unknown>;
    if (Object.keys(requests).length > MAX_REQUESTS) fail('Quick Reply operation journal exceeds its request limit.');
    for (const [requestId, raw] of Object.entries(requests)) {
        if (!UUID.test(requestId) || !raw || typeof raw !== 'object' || Array.isArray(raw)) fail('Quick Reply operation journal contains an invalid request.');
        const item = raw as any;
        if (!SHA256.test(item.fingerprint) || !UUID.test(item.executionId) || !UUID.test(item.bootId)
            || !['pending', 'done', 'unknown'].includes(item.status) || item.requestId !== requestId
            || item.state !== undefined && !['done', 'error', 'unknown'].includes(item.state)
            || item.output !== undefined && typeof item.output !== 'string'
            || item.error !== undefined && (!item.error || typeof item.error !== 'object' || typeof item.error.code !== 'string' || typeof item.error.message !== 'string')) fail('Quick Reply operation journal contains an invalid receipt.');
        if (item.status === 'pending' && (item.output !== undefined || item.error !== undefined || item.state !== undefined)) fail('Quick Reply pending operation contains a terminal receipt.');
        if (item.status === 'done' && !['done', 'error'].includes(item.state) || item.status === 'unknown' && item.state !== 'unknown') fail('Quick Reply operation status does not match its receipt.');
    }
    return value as Journal;
}
function persist(session: HeadlessSession, journal: Journal) {
    const file = journalPath(session);
    const contents = JSON.stringify(journal);
    if (Buffer.byteLength(contents) > MAX_BYTES) fail('Quick Reply operation journal exceeds its size limit.');
    try { writeFileAtomicSync(file, contents, { encoding: 'utf8', mode: 0o600 }); }
    catch { throw new ApiError(503, 'storage', 'Quick Reply operation journal could not be durably updated. The outcome is uncertain; do not replay it.'); }
}
function receipt(item: StoredRequest): NativeQuickReplyReceipt {
    return { state: item.status === 'done' ? item.state as 'done' | 'error' : 'unknown', requestId: item.requestId, ...(item.output === undefined ? {} : { output: item.output }), ...(item.error === undefined ? {} : { error: item.error }) };
}

export function admitNativeQuickReplyExecution(session: HeadlessSession, input: { requestId: string; executionId: string; expectedRevision: string; index: number }): Admission {
    if (!UUID.test(input.requestId) || !UUID.test(input.executionId) || !SHA256.test(input.expectedRevision) || !Number.isSafeInteger(input.index) || input.index < 0 || input.index >= 4096) fail('Quick Reply operation identity is invalid.');
    const journal = readJournal(session), prior = journal.requests[input.requestId], currentFingerprint = fingerprint(input);
    if (prior) {
        if (prior.fingerprint !== currentFingerprint) conflict('Quick Reply requestId was already used with different button inputs.');
        if (prior.status === 'done' || prior.status === 'unknown') return { kind: 'receipt', receipt: receipt(prior) };
        if (prior.bootId === BOOT_ID && prior.executionId === input.executionId) return { kind: 'receipt', receipt: receipt(prior) };
        prior.status = 'unknown'; prior.state = 'unknown'; prior.bootId = BOOT_ID; persist(session, journal);
        return { kind: 'receipt', receipt: receipt(prior) };
    }
    if (Object.keys(journal.requests).length >= MAX_REQUESTS) fail('Quick Reply operation journal is full.');
    journal.requests[input.requestId] = { requestId: input.requestId, executionId: input.executionId, expectedRevision: input.expectedRevision, fingerprint: currentFingerprint, bootId: BOOT_ID, status: 'pending' } as unknown as StoredRequest;
    persist(session, journal);
    return { kind: 'fresh', requestId: input.requestId, executionId: input.executionId, fingerprint: currentFingerprint };
}

export function finishNativeQuickReplyExecution(session: HeadlessSession, input: { requestId: string; executionId: string; state: 'done' | 'error'; output?: string; error?: { code: string; message: string } }): NativeQuickReplyReceipt {
    const journal = readJournal(session), prior = journal.requests[input.requestId];
    if (!prior || prior.executionId !== input.executionId) conflict('Quick Reply operation does not belong to the current execution owner.');
    if (prior.status === 'unknown') return receipt(prior);
    if (prior.status === 'done') {
        const next: NativeQuickReplyReceipt = { state: input.state, requestId: input.requestId, ...(input.output === undefined ? {} : { output: input.output }), ...(input.error === undefined ? {} : { error: input.error }) };
        if (JSON.stringify(receipt(prior)) !== JSON.stringify(next)) conflict('Quick Reply operation already has a different permanent receipt.');
        return receipt(prior);
    }
    if (input.output !== undefined && input.error !== undefined) fail('Quick Reply completion cannot contain both output and error.');
    prior.status = 'done'; prior.state = input.state;
    if (input.output === undefined) delete prior.output; else prior.output = input.output;
    if (input.error === undefined) delete prior.error; else prior.error = input.error;
    persist(session, journal);
    return receipt(prior);
}

export function markNativeQuickReplyUnknown(session: HeadlessSession, input: { requestId: string; executionId: string; message?: string }): NativeQuickReplyReceipt {
    const journal = readJournal(session), prior = journal.requests[input.requestId];
    if (!prior || prior.executionId !== input.executionId) conflict('Quick Reply operation does not belong to the current execution owner.');
    if (prior.status !== 'pending') return receipt(prior);
    prior.status = 'unknown'; prior.state = 'unknown';
    prior.error = { code: 'unknown', message: input.message ?? 'Quick Reply execution outcome is uncertain. Inspect runtime state before clicking again.' };
    persist(session, journal);
    return receipt(prior);
}
