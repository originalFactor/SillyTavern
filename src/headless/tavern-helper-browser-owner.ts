import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as z from 'zod';
import { ApiError, requirePresetName, requireSafeId } from './contract.js';
import { durableJson, syncDirectory } from './generation-journal.js';
import { acquireGenerationOwner } from './generation-owner.js';
import type { HeadlessSession } from './session.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';

export type BrowserExecutionPlanIdentity = {
    bundleDigest: string;
    bridgeVersion: string;
    selection: HelperSelection;
    scripts: Array<{ scope: 'global' | 'preset' | 'character'; source: string; id: string; contentDigest: string }>;
    chat?: { revision: string; contentDigest: string };
};
export type BrowserExecutionCapability = 'dom' | 'data' | 'files' | 'downloads' | 'generation' | 'send' | 'live-chat' | 'persona-auto' | 'network' | 'audio' | 'clipboard' | 'storage';
export type BrowserExecutionGrant = {
    revision: string;
    plan: BrowserExecutionPlanIdentity | null;
    planDigest: string | null;
    capabilities: BrowserExecutionCapability[];
};
export type BrowserExecutionOwner = {
    admissionId: string;
    ownerId: string;
    executionId: string;
    planDigest: string;
    grantRevision: string;
    selection: HelperSelection;
    status: 'admitted' | 'running' | 'stopping' | 'unknown' | 'stopped';
    leaseExpiresAt: number;
};
export type BrowserExecutionOwnerIdentity = { ownerId: string; executionId: string; grantRevision: string };

type Context = { account: string; directory: string; callers: string; operations: string; guardRoot: string };
type OwnerRecord = { version: 1; account: string; bootId: string; fingerprint: string; owner: BrowserExecutionOwner };
type AbandonedRecord = { version: 1; account: string; admissionId: string; abandoned: true };
type State = { grant: BrowserExecutionGrant; owner: BrowserExecutionOwner | null; bootId: string | null };
export type BrowserExecutionNativeIntent =
    | { kind: 'messages.file.delete'; url: string; messageId: number; fileIndex: number; remaining: number; metadataPublished: boolean | null; deletionConfirmed: boolean | null }
    | { kind: 'messages.media.unlink'; messageId: number; mediaIndex: number; all: boolean; remaining: number; metadataPublished: boolean | null };
export type BrowserExecutionOperationReceipt = {
    dispatchAuthorized: boolean;
    status: 'pending' | 'done' | 'unknown';
    result?: unknown;
    error?: { code: string; message: string };
    intent?: BrowserExecutionNativeIntent;
};
type OperationRecord = Omit<BrowserExecutionOperationReceipt, 'dispatchAuthorized'> & { fingerprint: string; operation?: string };
type OperationLedger = { version: 1; account: string; ownerId: string; executionId: string; requests: Record<string, OperationRecord> };


const BOOT_ID = crypto.randomUUID();
const uncertainOwners = new Set<string>();
const MAX_OPERATIONS_BYTES = 32 * 1024 * 1024;
const MAX_OPERATION_PAYLOAD_BYTES = 8 * 1024 * 1024;
const OWNER_STATUS = z.enum(['admitted', 'running', 'stopping', 'unknown', 'stopped']);
function fileError(error: unknown, code: string): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}
const CAPABILITIES: BrowserExecutionCapability[] = ['dom', 'data', 'files', 'downloads', 'generation', 'send', 'live-chat', 'persona-auto', 'network', 'audio', 'clipboard', 'storage'];
const DIGEST = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const LEASE_MS = 60_000;
const MAX_PLAN_BYTES = 1024 * 1024;
const MAX_RECORD_BYTES = 32 * 1024;
const MAX_GRANT_BYTES = MAX_PLAN_BYTES + MAX_RECORD_BYTES;
const hash = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const storageFailure = () => new ApiError(503, 'storage', 'Browser execution storage could not be verified or synchronized. The previous realm must not be restarted automatically.');
const conflict = (message: string) => new ApiError(409, 'conflict', message);
function invalid(message: string): never { throw new ApiError(400, 'validation', message); }
function object(value: unknown): Record<string, unknown> {
    const parsed = z.record(z.string(), z.unknown()).safeParse(value);
    if (!parsed.success) invalid('Browser execution input must be an object.');
    return parsed.data;
}
function keys(value: Record<string, unknown>, allowed: string[]) {
    if (Object.keys(value).some(key => !allowed.includes(key))) invalid('Browser execution input contains unsupported fields.');
}
function text(value: unknown, name: string, max = 512): string {
    if (typeof value !== 'string' || !value.length || value.length > max || value.includes('\0')) invalid(`${name} must be nonempty bounded text.`);
    return value;
}
function digest(value: unknown, name: string): string {
    if (typeof value !== 'string' || !DIGEST.test(value)) invalid(`${name} must be a lowercase SHA-256 digest.`);
    return value;
}
function selection(value: unknown): HelperSelection {
    const input = object(value);
    keys(input, ['presetName', 'characterId', 'groupId', 'chatId', 'temporary']);
    const result: HelperSelection = {};
    if (input.presetName !== undefined) result.presetName = requirePresetName(input.presetName);
    for (const key of ['characterId', 'groupId', 'chatId'] as const) {
        if (input[key] !== undefined) result[key] = requireSafeId(text(input[key], key), key);
    }
    if (input.temporary !== undefined) {
        if (input.temporary !== true || result.characterId || result.groupId || result.chatId) invalid('Temporary chat cannot have a saved target.');
        result.temporary = true;
    }
    if (result.characterId && result.groupId) invalid('characterId and groupId cannot be selected together.');
    if (result.chatId && !result.characterId && !result.groupId) invalid('chatId requires characterId or groupId.');
    if (result.groupId && !result.chatId) invalid('groupId requires chatId.');
    return result;
}
function planIdentity(value: unknown): BrowserExecutionPlanIdentity {
    const input = object(value);
    keys(input, ['bundleDigest', 'bridgeVersion', 'selection', 'scripts', 'chat']);
    if (!Array.isArray(input.scripts) || input.scripts.length > 2048) invalid('Browser execution scripts must be a bounded array.');
    const seen = new Set<string>();
    const plan: BrowserExecutionPlanIdentity = {
        bundleDigest: digest(input.bundleDigest, 'bundleDigest'),
        bridgeVersion: text(input.bridgeVersion, 'bridgeVersion', 128),
        selection: selection(input.selection),
        scripts: input.scripts.map(value => {
            const script = object(value);
            keys(script, ['scope', 'source', 'id', 'contentDigest']);
            if (script.scope !== 'global' && script.scope !== 'preset' && script.scope !== 'character') invalid('Script scope is invalid.');
            const item: BrowserExecutionPlanIdentity['scripts'][number] = { scope: script.scope, source: text(script.source, 'source', 128 * 1024), id: text(script.id, 'id'), contentDigest: digest(script.contentDigest, 'contentDigest') };
            const key = JSON.stringify([item.scope, item.source, item.id]);
            if (seen.has(key)) invalid('Browser execution plan contains a duplicate script identity.');
            seen.add(key);
            return item;
        }),
    };
    if (input.chat !== undefined) {
        const chat = object(input.chat);
        keys(chat, ['revision', 'contentDigest']);
        if (!plan.selection.chatId) invalid('A browser chat snapshot requires a selected conversation.');
        plan.chat = { revision: digest(chat.revision, 'chat.revision'), contentDigest: digest(chat.contentDigest, 'chat.contentDigest') };
    }
    if (Buffer.byteLength(JSON.stringify(plan)) > MAX_PLAN_BYTES) invalid('Browser execution plan exceeds its storage limit.');
    return plan;
}
/** Canonical field order matches the exact identity persisted by grants. */
export function browserExecutionPlanDigest(plan: BrowserExecutionPlanIdentity): string {
    return hash(planIdentity(plan));
}
function capabilities(value: unknown): BrowserExecutionCapability[] {
    if (!Array.isArray(value) || value.length > CAPABILITIES.length || value.some(item => !CAPABILITIES.includes(item))) invalid('Browser execution capabilities are invalid.');
    if (new Set(value).size !== value.length) invalid('Browser execution capabilities must not repeat.');
    if (value.includes('audio') && !value.includes('data')) invalid('Native browser audio requires explicit data approval.');
    return CAPABILITIES.filter(item => value.includes(item));
}
function stored<T>(read: () => T): T {
    try { return read(); } catch { throw storageFailure(); }
}
function directory(directory: string) {
    const stat = fs.lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw storageFailure();
}
function regular(file: string): fs.Stats | null {
    try {
        const stat = fs.lstatSync(file);
        if (stat.isSymbolicLink() || !stat.isFile()) throw storageFailure();
        return stat;
    } catch (error: unknown) {
        if (fileError(error, 'ENOENT')) return null;
        throw error;
    }
}
/** Read through a no-follow descriptor and never allocate/read beyond the bound. */
function readJson(file: string, maxBytes: number, optional = false): unknown {
    return stored(() => {
        const before = regular(file);
        if (!before) {
            if (optional) return undefined;
            throw storageFailure();
        }
        if (before.size > maxBytes) throw storageFailure();
        const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
        try {
            const initial = fs.fstatSync(fd);
            if (!initial.isFile() || initial.dev !== before.dev || initial.ino !== before.ino || initial.size !== before.size) throw storageFailure();
            const buffer = Buffer.alloc(initial.size + 1);
            let length = 0;
            while (length < buffer.length) {
                const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
                if (!count) break;
                length += count;
            }
            const final = fs.fstatSync(fd);
            const named = regular(file);
            if (length !== initial.size || final.size !== initial.size || final.mtimeMs !== initial.mtimeMs || !named || named.dev !== initial.dev || named.ino !== initial.ino) throw storageFailure();
            return JSON.parse(buffer.toString('utf8', 0, length));
        } finally { fs.closeSync(fd); }
    });
}
function writeJson(ctx: Context, file: string, value: unknown, maxBytes = MAX_RECORD_BYTES) {
    stored(() => {
        acquireGenerationOwner(ctx.guardRoot);
        directory(ctx.directory);
        directory(ctx.callers);
        directory(ctx.operations);
        if (Buffer.byteLength(JSON.stringify(value)) > maxBytes) throw storageFailure();
        regular(file);
        durableJson(file, value);
    });
}
function initialGrant(account: string): BrowserExecutionGrant {
    return { revision: hash({ account, grant: null }), plan: null, planDigest: null, capabilities: [] };
}
function context(session: HeadlessSession): Context {
    if (!session || typeof session.handle !== 'string' || !session.handle || typeof session.directories?.root !== 'string' || !session.directories.root) invalid('Authenticated browser execution account is unavailable.');
    const root = path.resolve(session.directories.root);
    const account = hash([root, session.handle]);
    const parent = path.join(root, 'api-v1-tavern-helper-browser');
    const ctx = { account, directory: path.join(parent, account), callers: path.join(parent, account, 'callers'), operations: path.join(parent, account, 'operations'), guardRoot: path.resolve(globalThis.DATA_ROOT || root) };
    return stored(() => {
        directory(root);
        acquireGenerationOwner(ctx.guardRoot);
        try { directory(parent); } catch (error: unknown) {
            if (!fileError(error, 'ENOENT')) throw error;
            try { fs.mkdirSync(parent, { mode: 0o700 }); syncDirectory(root); } catch (creation: unknown) { if (!fileError(creation, 'EEXIST')) throw creation; }
            directory(parent);
        }
        try { directory(ctx.directory); } catch (error: unknown) {
            if (!fileError(error, 'ENOENT')) throw error;
            // Publish an entire initialized store; an interrupted candidate is
            // never mistaken for a clean account with no execution history.
            const candidate = path.join(parent, `.new-${account}-${crypto.randomUUID()}`);
            fs.mkdirSync(candidate, { mode: 0o700 });
            fs.mkdirSync(path.join(candidate, 'callers'), { mode: 0o700 });
            fs.mkdirSync(path.join(candidate, 'operations'), { mode: 0o700 });
            durableJson(path.join(candidate, 'grant.json'), { version: 1, account, ...initialGrant(account) });
            durableJson(path.join(candidate, 'current.json'), { version: 1, account, bootId: null, owner: null });
            syncDirectory(path.join(candidate, 'callers'));
            syncDirectory(path.join(candidate, 'operations'));
            syncDirectory(candidate);
            fs.renameSync(candidate, ctx.directory);
            syncDirectory(parent);
        }
        directory(ctx.directory);
        directory(ctx.callers);
        directory(ctx.operations);
        return ctx;
    });
}
function envelope(raw: unknown, ctx: Context): Record<string, unknown> {
    const value = object(raw);
    if (value.version !== 1 || value.account !== ctx.account) throw storageFailure();
    return value;
}
function grantRecord(ctx: Context): BrowserExecutionGrant {
    return stored(() => {
        const raw = envelope(readJson(path.join(ctx.directory, 'grant.json'), MAX_GRANT_BYTES), ctx);
        keys(raw, ['version', 'account', 'revision', 'plan', 'planDigest', 'capabilities']);
        const result = { revision: digest(raw.revision, 'revision'), plan: raw.plan === null ? null : planIdentity(raw.plan), planDigest: raw.planDigest === null ? null : digest(raw.planDigest, 'planDigest'), capabilities: capabilities(raw.capabilities) };
        if (result.plan ? hash(result.plan) !== result.planDigest : result.planDigest !== null || result.capabilities.length !== 0 || result.revision !== initialGrant(ctx.account).revision) throw storageFailure();
        return result;
    });
}
function ownerValue(value: unknown): BrowserExecutionOwner {
    const raw = object(value);
    keys(raw, ['admissionId', 'ownerId', 'executionId', 'planDigest', 'grantRevision', 'selection', 'status', 'leaseExpiresAt']);
    if (typeof raw.ownerId !== 'string' || !UUID.test(raw.ownerId) || typeof raw.executionId !== 'string' || !UUID.test(raw.executionId)) throw storageFailure();
    const status = OWNER_STATUS.parse(raw.status);
    if (!Number.isSafeInteger(raw.leaseExpiresAt) || Number(raw.leaseExpiresAt) <= 0) throw storageFailure();
    return { admissionId: text(raw.admissionId, 'admissionId'), ownerId: raw.ownerId, executionId: raw.executionId, planDigest: digest(raw.planDigest, 'planDigest'), grantRevision: digest(raw.grantRevision, 'grantRevision'), selection: selection(raw.selection), status, leaseExpiresAt: Number(raw.leaseExpiresAt) };
}
const fingerprint = (planDigest: string, grantRevision: string) => hash({ planDigest, grantRevision });
const callerFile = (ctx: Context, admissionId: string) => path.join(ctx.callers, `${hash(admissionId)}.json`);
const sameOwner = (left: BrowserExecutionOwner, right: BrowserExecutionOwner) => hash([left.admissionId, left.ownerId, left.executionId, left.planDigest, left.grantRevision, left.selection]) === hash([right.admissionId, right.ownerId, right.executionId, right.planDigest, right.grantRevision, right.selection]);
function callerRecord(ctx: Context, admissionId: string): OwnerRecord | AbandonedRecord | null {
    const raw = readJson(callerFile(ctx, admissionId), MAX_RECORD_BYTES, true);
    if (raw === undefined) return null;
    return stored(() => {
        const item = envelope(raw, ctx);
        if (Object.hasOwn(item, 'abandoned')) {
            keys(item, ['version', 'account', 'admissionId', 'abandoned']);
            if (item.abandoned !== true || item.admissionId !== admissionId) throw storageFailure();
            const tombstone: AbandonedRecord = { version: 1, account: ctx.account, admissionId, abandoned: true };
            return tombstone;
        }
        keys(item, ['version', 'account', 'bootId', 'fingerprint', 'owner']);
        const owner = ownerValue(item.owner);
        const bootId = text(item.bootId, 'bootId');
        if (!UUID.test(bootId) || owner.admissionId !== admissionId || (owner.status !== 'admitted' && owner.status !== 'stopped') || item.fingerprint !== fingerprint(owner.planDigest, owner.grantRevision)) throw storageFailure();
        return { version: 1, account: ctx.account, bootId, fingerprint: String(item.fingerprint), owner };
    });
}
function persistCurrent(ctx: Context, owner: BrowserExecutionOwner, bootId: string = BOOT_ID) {
    writeJson(ctx, path.join(ctx.directory, 'current.json'), { version: 1, account: ctx.account, bootId, owner });
}
function persistCaller(ctx: Context, owner: BrowserExecutionOwner, bootId: string = BOOT_ID) {
    writeJson(ctx, callerFile(ctx, owner.admissionId), { version: 1, account: ctx.account, bootId, fingerprint: fingerprint(owner.planDigest, owner.grantRevision), owner });
}
function readState(ctx: Context, completingStop = false): State {
    const grant = grantRecord(ctx);
    const current = stored(() => {
        const raw = envelope(readJson(path.join(ctx.directory, 'current.json'), MAX_RECORD_BYTES), ctx);
        keys(raw, ['version', 'account', 'bootId', 'owner']);
        if (raw.owner === null) {
            if (raw.bootId !== null) throw storageFailure();
            return { owner: null, bootId: null };
        }
        const owner = ownerValue(raw.owner);
        const bootId = text(raw.bootId, 'bootId');
        const caller = callerRecord(ctx, owner.admissionId);
        if (!UUID.test(bootId) || !caller || 'abandoned' in caller || caller.bootId !== bootId || !sameOwner(caller.owner, owner)) throw storageFailure();
        if (owner.status === 'stopped' ? JSON.stringify(owner) !== JSON.stringify(caller.owner) : caller.owner.status === 'stopped' && !completingStop) throw storageFailure();
        return { owner, bootId };
    });
    const { owner, bootId } = current;
    if (owner && bootId && owner.status !== 'stopped' && !completingStop) {
        const uncertain = bootId !== BOOT_ID || uncertainOwners.has(`${ctx.account}:${owner.ownerId}`) || owner.status === 'unknown' || owner.leaseExpiresAt <= Date.now();
        const status = uncertain ? 'unknown' : grant.revision !== owner.grantRevision || grant.planDigest !== owner.planDigest ? 'stopping' : owner.status;
        if (status !== owner.status) {
            owner.status = status;
            persistCurrent(ctx, owner, bootId);
        }
    }
    return { grant, owner, bootId };
}
function ownerIdentity(input: BrowserExecutionOwnerIdentity) {
    const raw = object(input);
    keys(raw, ['ownerId', 'executionId', 'grantRevision']);
    if (typeof raw.ownerId !== 'string' || !UUID.test(raw.ownerId) || typeof raw.executionId !== 'string' || !UUID.test(raw.executionId)) invalid('Browser execution owner identity is invalid.');
    digest(raw.grantRevision, 'grantRevision');
}
function authorized(state: State, identity: BrowserExecutionOwnerIdentity, capability?: BrowserExecutionCapability): BrowserExecutionOwner {
    const owner = state.owner;
    if (!owner || state.bootId !== BOOT_ID || owner.ownerId !== identity.ownerId || owner.executionId !== identity.executionId || owner.grantRevision !== identity.grantRevision || state.grant.revision !== identity.grantRevision || state.grant.planDigest !== owner.planDigest || owner.leaseExpiresAt <= Date.now() || (owner.status !== 'admitted' && owner.status !== 'running')) throw conflict('Browser execution owner is no longer authorized. Destroy the previous realm before admitting another.');
    if (capability !== undefined && (!CAPABILITIES.includes(capability) || !state.grant.capabilities.includes(capability))) throw new ApiError(403, 'confirmation_required', 'This browser execution capability has not been granted.');
    return owner;
}

export function readBrowserExecutionGrant(session: HeadlessSession): BrowserExecutionGrant {
    return readState(context(session)).grant;
}
export function saveBrowserExecutionGrant(session: HeadlessSession, input: unknown): BrowserExecutionGrant {
    const raw = object(input);
    keys(raw, ['expectedRevision', 'confirmExecution', 'plan', 'capabilities']);
    if (raw.confirmExecution !== true) throw new ApiError(403, 'confirmation_required', 'Explicit confirmExecution: true is required to grant browser execution.');
    const expectedRevision = digest(raw.expectedRevision, 'expectedRevision');
    const plan = planIdentity(raw.plan);
    const selectedCapabilities = capabilities(raw.capabilities);
    if (selectedCapabilities.includes('files') && !selectedCapabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Account file mutations require explicit data approval.');
    if (selectedCapabilities.includes('generation') && !selectedCapabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Managed browser generation requires explicit data approval as well as generation approval.');
    if (selectedCapabilities.includes('persona-auto') && !selectedCapabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Automatic Persona lifecycle requires independent persona-auto and data approval.');
    if (selectedCapabilities.includes('send') && (!selectedCapabilities.includes('data') || !selectedCapabilities.includes('generation'))) throw new ApiError(422, 'unsupported', 'Source sending requires independent send, data and generation approval.');
    if (selectedCapabilities.includes('live-chat') && !selectedCapabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Live chat publication requires explicit data approval.');
    const ctx = context(session);
    const state = readState(ctx);
    if (state.grant.revision !== expectedRevision) throw conflict('Browser execution grant changed. Reload before confirming.');
    const grant = { revision: crypto.randomBytes(32).toString('hex'), plan, planDigest: hash(plan), capabilities: selectedCapabilities };
    writeJson(ctx, path.join(ctx.directory, 'grant.json'), { version: 1, account: ctx.account, ...grant }, MAX_GRANT_BYTES);
    if (state.owner && state.owner.status !== 'stopped' && state.owner.status !== 'unknown') persistCurrent(ctx, { ...state.owner, status: 'stopping' });
    return grant;
}
export function admitBrowserExecution(session: HeadlessSession, input: unknown): { executionAuthorized: boolean; owner: BrowserExecutionOwner; grant: BrowserExecutionGrant } {
    const raw = object(input);
    keys(raw, ['admissionId', 'expectedGrantRevision', 'plan']);
    const admissionId = text(raw.admissionId, 'admissionId');
    const expectedGrantRevision = digest(raw.expectedGrantRevision, 'expectedGrantRevision');
    const plan = planIdentity(raw.plan);
    const planDigest = hash(plan);
    const ctx = context(session);
    const state = readState(ctx);
    const prior = callerRecord(ctx, admissionId);
    if (prior) {
        if ('abandoned' in prior) throw conflict('This browser admissionId was permanently abandoned and cannot execute.');
        if (prior.fingerprint !== fingerprint(planDigest, expectedGrantRevision)) throw conflict('Browser admissionId was already used with another execution identity.');
        const current = state.owner;
        if (current && sameOwner(current, prior.owner)) return { executionAuthorized: false, owner: current, grant: state.grant };
        if (prior.owner.status !== 'stopped') throw storageFailure();
        return { executionAuthorized: false, owner: prior.owner, grant: state.grant };
    }
    if (state.owner && state.owner.status !== 'stopped') throw conflict('Another browser realm still owns this account. Its destruction must be confirmed first.');
    if (state.grant.revision !== expectedGrantRevision || state.grant.planDigest !== planDigest) throw new ApiError(403, 'confirmation_required', 'This exact browser execution plan has not been granted.');
    if (state.grant.capabilities.includes('files') && !state.grant.capabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Account file mutations require explicit data approval.');
    if (state.grant.capabilities.includes('persona-auto') && !state.grant.capabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Automatic Persona lifecycle requires independent persona-auto and data approval.');
    if (state.grant.capabilities.includes('live-chat') && !state.grant.capabilities.includes('data')) throw new ApiError(422, 'unsupported', 'Live chat publication requires explicit data approval.');
    const owner: BrowserExecutionOwner = { admissionId, ownerId: crypto.randomUUID(), executionId: crypto.randomUUID(), planDigest, grantRevision: expectedGrantRevision, selection: plan.selection, status: 'admitted', leaseExpiresAt: Date.now() + LEASE_MS };
    // Reservation first, permanent caller key second. Any interrupted write
    // leaves a barrier; authorization is returned only after both fsyncs.
    persistCurrent(ctx, owner);
    writeJson(ctx, path.join(ctx.operations, `${owner.ownerId}.json`), { version: 1, account: ctx.account, ownerId: owner.ownerId, executionId: owner.executionId, requests: {} }, MAX_OPERATIONS_BYTES);
    persistCaller(ctx, owner);
    if (owner.leaseExpiresAt <= Date.now()) {
        uncertainOwners.add(`${ctx.account}:${owner.ownerId}`);
        persistCurrent(ctx, { ...owner, status: 'unknown' });
        throw conflict('Browser admission expired while its reservation was being synchronized.');
    }
    return { executionAuthorized: true, owner, grant: state.grant };
}
/** A missing GET result cannot cancel an admission still preparing upstream. */
export function abandonBrowserExecutionAdmission(session: HeadlessSession, input: unknown): { abandoned: boolean; owner: BrowserExecutionOwner | null } {
    const raw = object(input);
    keys(raw, ['admissionId']);
    const admissionId = text(raw.admissionId, 'admissionId');
    const ctx = context(session);
    const state = readState(ctx);
    const prior = callerRecord(ctx, admissionId);
    if (prior) {
        if ('abandoned' in prior) return { abandoned: true, owner: null };
        if (state.owner && sameOwner(state.owner, prior.owner)) return { abandoned: false, owner: state.owner };
        if (prior.owner.status !== 'stopped') throw storageFailure();
        return { abandoned: false, owner: prior.owner };
    }
    const tombstone: AbandonedRecord = { version: 1, account: ctx.account, admissionId, abandoned: true };
    writeJson(ctx, callerFile(ctx, admissionId), tombstone);
    return { abandoned: true, owner: null };
}
export function readBrowserExecutionOwner(session: HeadlessSession, admissionId?: string): BrowserExecutionOwner | null {
    if (admissionId !== undefined) text(admissionId, 'admissionId');
    const ctx = context(session);
    const state = readState(ctx);
    if (admissionId === undefined || state.owner?.admissionId === admissionId) return state.owner;
    const prior = callerRecord(ctx, admissionId);
    if (!prior || 'abandoned' in prior) return null;
    if (prior.owner.status !== 'stopped') throw storageFailure();
    return prior.owner;
}
export function renewBrowserExecution(session: HeadlessSession, input: BrowserExecutionOwnerIdentity): BrowserExecutionOwner {
    ownerIdentity(input);
    const ctx = context(session);
    const owner = authorized(readState(ctx), input);
    owner.leaseExpiresAt = Date.now() + LEASE_MS;
    persistCurrent(ctx, owner);
    return owner;
}
export function readyBrowserExecution(session: HeadlessSession, input: BrowserExecutionOwnerIdentity): BrowserExecutionOwner {
    ownerIdentity(input);
    const ctx = context(session);
    const owner = authorized(readState(ctx), input);
    owner.status = 'running';
    persistCurrent(ctx, owner);
    return owner;
}
export function stopBrowserExecution(session: HeadlessSession, input: { ownerId: string; executionId: string; realmDestroyed: true }): BrowserExecutionOwner {
    const raw = object(input);
    keys(raw, ['ownerId', 'executionId', 'realmDestroyed']);
    if (raw.realmDestroyed !== true) invalid('Explicit realmDestroyed: true is required to release browser ownership.');
    const ctx = context(session);
    const state = readState(ctx, true);
    const owner = state.owner;
    if (!owner || owner.ownerId !== raw.ownerId || owner.executionId !== raw.executionId) throw conflict('This browser realm is not the current owner.');
    if (owner.status === 'stopped') return owner;
    owner.status = 'stopped';
    // The old caller must be permanently terminal before current can ever be
    // replaced. A retry with destruction confirmation can finish this commit.
    persistCaller(ctx, owner, state.bootId ?? BOOT_ID);
    persistCurrent(ctx, owner, state.bootId ?? BOOT_ID);
    temporaryReceipts.delete(owner.ownerId);
    return owner;
}
export function assertBrowserExecutionOwner(session: HeadlessSession, input: BrowserExecutionOwnerIdentity, capability?: BrowserExecutionCapability): BrowserExecutionOwner {
    ownerIdentity(input);
    return authorized(readState(context(session)), input, capability);
}
/** Only for the current synchronous check. Never retain across a callback or await. */
export function readBrowserRealmCapabilities(session: HeadlessSession, input: BrowserExecutionOwnerIdentity): readonly BrowserExecutionCapability[] {
    ownerIdentity(input);
    const state = readState(context(session));
    authorized(state, input, 'dom');
    return state.grant.capabilities;
}
export function assertNoBrowserExecutionOwner(session: HeadlessSession): void {
    const owner = readState(context(session)).owner;
    if (owner && owner.status !== 'stopped') throw conflict('A browser realm may still be executing. Confirm its destruction before using another execution mode.');
}

function plainObjectPrototype(prototype: object | null): boolean {
    if (prototype === null || prototype === Object.prototype) return true;
    const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor');
    return Object.getPrototypeOf(prototype) === null && typeof constructor?.value === 'function'
        && Function.prototype.toString.call(constructor.value) === Function.prototype.toString.call(Object);
}

/** Preserve observable result key order; canonicalize only hashed request arguments. */
function serializePayload(value: unknown, canonical = false): string {
    let nodes = 0;
    function visit(value: unknown, depth: number): unknown {
        if (++nodes > 262_144 || depth > 96) invalid('Browser operation payload exceeds its structural limit.');
        if (value === null || typeof value === 'boolean') return value;
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (typeof value === 'string' && value.length <= MAX_OPERATION_PAYLOAD_BYTES) return value;
        if (Array.isArray(value)) return value.map(item => visit(item, depth + 1));
        if (value && typeof value === 'object' && plainObjectPrototype(Object.getPrototypeOf(value))) {
            const input = object(value);
            const result: Record<string, unknown> = Object.create(null);
            const propertyNames = Object.keys(input);
            if (canonical) propertyNames.sort();
            for (const key of propertyNames) result[key] = visit(input[key], depth + 1);
            return result;
        }
        invalid('Browser operation payload must contain only bounded JSON values.');
    }
    const serialized = JSON.stringify(visit(value, 0));
    if (Buffer.byteLength(serialized) > MAX_OPERATION_PAYLOAD_BYTES) invalid('Browser operation payload exceeds its byte limit.');
    return serialized;
}
function validateNativeIntent(value: unknown): BrowserExecutionNativeIntent {
    const raw = object(value);
    if (raw.kind === 'messages.file.delete') {
        keys(raw, ['kind', 'url', 'messageId', 'fileIndex', 'remaining', 'metadataPublished', 'deletionConfirmed']);
        const url = raw.url;
        if (typeof url !== 'string' || Buffer.byteLength(url) > 1024
            || !/^(?:\/?users?\/files\/)?[^/\\?#\u0000-\u001f\u007f]+$/.test(url) || url === '.' || url === '..'
            || !Number.isSafeInteger(raw.messageId) || (raw.messageId as number) < 0
            || !Number.isSafeInteger(raw.fileIndex) || (raw.fileIndex as number) < 0
            || !Number.isSafeInteger(raw.remaining) || (raw.remaining as number) < 0
            || raw.metadataPublished !== null && typeof raw.metadataPublished !== 'boolean'
            || raw.deletionConfirmed !== null && typeof raw.deletionConfirmed !== 'boolean'
            || raw.deletionConfirmed === true && raw.metadataPublished !== true) throw storageFailure();
        return { kind: 'messages.file.delete', url, messageId: raw.messageId as number, fileIndex: raw.fileIndex as number, remaining: raw.remaining as number, metadataPublished: raw.metadataPublished as boolean | null, deletionConfirmed: raw.deletionConfirmed as boolean | null };
    }
    keys(raw, ['kind', 'messageId', 'mediaIndex', 'all', 'remaining', 'metadataPublished']);
    if (raw.kind !== 'messages.media.unlink' || !Number.isSafeInteger(raw.messageId) || (raw.messageId as number) < 0
        || !Number.isSafeInteger(raw.mediaIndex) || (raw.mediaIndex as number) < 0 || typeof raw.all !== 'boolean'
        || !Number.isSafeInteger(raw.remaining) || (raw.remaining as number) < 0
        || raw.metadataPublished !== null && typeof raw.metadataPublished !== 'boolean') throw storageFailure();
    return { kind: 'messages.media.unlink', messageId: raw.messageId as number, mediaIndex: raw.mediaIndex as number, all: raw.all, remaining: raw.remaining as number, metadataPublished: raw.metadataPublished as boolean | null };
}
// Temporary Slash pipes and macro receipts can contain the conversation. Keep their
// payloads only for the current owner, but durably fence request IDs across crashes.
const temporaryReceipts = new Map<string, { contents: string; durable: string }>();
function operationLedger(ctx: Context, owner: BrowserExecutionOwner): OperationLedger {
    return stored(() => {
        const raw = envelope(readJson(path.join(ctx.operations, `${owner.ownerId}.json`), MAX_OPERATIONS_BYTES), ctx);
        const memory = owner.selection.temporary && temporaryReceipts.get(owner.ownerId);
        if (memory) {
            if (hash(raw) !== memory.durable) throw storageFailure();
            return JSON.parse(memory.contents) as OperationLedger;
        }
        keys(raw, ['version', 'account', 'ownerId', 'executionId', 'requests']);
        if (raw.ownerId !== owner.ownerId || raw.executionId !== owner.executionId) throw storageFailure();
        const requests = object(raw.requests);
        if (Object.keys(requests).length > 2048) throw storageFailure();
        const validated: Record<string, OperationRecord> = Object.create(null);
        for (const [key, value] of Object.entries(requests)) {
            if (!DIGEST.test(key)) throw storageFailure();
            const item = object(value);
            keys(item, ['fingerprint', 'operation', 'status', 'result', 'error', 'intent']);
            const status = z.enum(['pending', 'done', 'unknown']).parse(item.status);
            const record: OperationRecord = { fingerprint: digest(item.fingerprint, 'fingerprint'), status };
            if (item.operation !== undefined) record.operation = text(item.operation, 'operation', 256);
            if (Object.hasOwn(item, 'result')) record.result = JSON.parse(serializePayload(item.result));
            if (Object.hasOwn(item, 'error')) {
                const error = object(item.error);
                keys(error, ['code', 'message']);
                record.error = { code: text(error.code, 'code', 128), message: text(error.message, 'message', 4096) };
            }
            if (Object.hasOwn(item, 'intent')) record.intent = validateNativeIntent(item.intent);
            if ((record.result !== undefined && record.error !== undefined) || (status !== 'done' && (record.result !== undefined || record.error !== undefined))) throw storageFailure();
            if (record.intent && record.operation !== record.intent.kind) throw storageFailure();
            validated[key] = record;
        }
        return { version: 1, account: ctx.account, ownerId: owner.ownerId, executionId: owner.executionId, requests: validated };
    });
}
function persistOperations(ctx: Context, owner: BrowserExecutionOwner, ledger: OperationLedger) {
    if (owner.selection.temporary) {
        const memory = JSON.stringify(ledger);
        if (Buffer.byteLength(memory) > MAX_OPERATIONS_BYTES) throw storageFailure();
        const requests = Object.fromEntries(Object.entries(ledger.requests).map(([key, record]) => [key,
            record.status === 'done' ? { fingerprint: record.fingerprint, operation: record.operation, status: 'unknown' } : record]));
        const durable = { ...ledger, requests };
        writeJson(ctx, path.join(ctx.operations, owner.ownerId + '.json'), durable, MAX_OPERATIONS_BYTES);
        temporaryReceipts.set(owner.ownerId, { contents: memory, durable: hash(durable) });
        return;
    }
    writeJson(ctx, path.join(ctx.operations, `${owner.ownerId}.json`), ledger, MAX_OPERATIONS_BYTES);
}
function operationReceipt(record: OperationRecord, dispatchAuthorized = false): BrowserExecutionOperationReceipt {
    const { fingerprint: _fingerprint, operation: _operation, ...receipt } = record;
    return { dispatchAuthorized, ...receipt };
}
export function admitBrowserExecutionOperation(session: HeadlessSession, identity: BrowserExecutionOwnerIdentity, input: { requestId: string; operation: string; args: unknown }): BrowserExecutionOperationReceipt {
    ownerIdentity(identity);
    const raw = object(input);
    keys(raw, ['requestId', 'operation', 'args']);
    const requestId = text(raw.requestId, 'requestId');
    const operation = text(raw.operation, 'operation', 256);
    const requestFingerprint = hash([operation, serializePayload(raw.args === undefined ? null : raw.args, true)]);
    const ctx = context(session);
    const state = readState(ctx), owner = state.owner;
    if (!owner || owner.ownerId !== identity.ownerId || owner.executionId !== identity.executionId || owner.grantRevision !== identity.grantRevision) throw conflict('Browser execution owner identity is no longer current.');
    const ledger = operationLedger(ctx, owner);
    const key = hash(requestId);
    const prior = ledger.requests[key];
    if (prior) {
        if (prior.fingerprint !== requestFingerprint) throw conflict('Browser requestId was already used with another operation or arguments.');
        if (prior.status === 'pending' && (state.bootId !== BOOT_ID || owner.status === 'unknown' || owner.leaseExpiresAt <= Date.now())) {
            const unknown = { ...prior, status: 'unknown' as const };
            ledger.requests[key] = unknown;
            persistOperations(ctx, owner, ledger);
            return operationReceipt(unknown);
        }
        return operationReceipt(prior);
    }
    authorized(state, identity);
    if (Object.keys(ledger.requests).length >= 2048) throw new ApiError(503, 'storage', 'Browser execution request journal is full. Destroy this realm before starting another.');
    const record: OperationRecord = { fingerprint: requestFingerprint, operation, status: 'pending' };
    ledger.requests[key] = record;
    persistOperations(ctx, owner, ledger);
    if (owner.leaseExpiresAt <= Date.now()) {
        uncertainOwners.add(`${ctx.account}:${owner.ownerId}`);
        ledger.requests[key] = { ...record, status: 'unknown' };
        persistOperations(ctx, owner, ledger);
        persistCurrent(ctx, { ...owner, status: 'unknown' });
        throw conflict('Browser operation admission expired before dispatch.');
    }
    return operationReceipt(record, true);
}
export function checkpointBrowserExecutionOperationIntent(session: HeadlessSession, identity: BrowserExecutionOwnerIdentity, input: { requestId: string; intent: BrowserExecutionNativeIntent }): void {
    ownerIdentity(identity);
    const raw = object(input);
    keys(raw, ['requestId', 'intent']);
    const requestId = text(raw.requestId, 'requestId');
    const intent = validateNativeIntent(raw.intent);
    const ctx = context(session), state = readState(ctx), owner = authorized(state, identity, intent.kind === 'messages.file.delete' ? 'files' : 'data');
    const ledger = operationLedger(ctx, owner), key = hash(requestId), prior = ledger.requests[key];
    if (!prior || prior.status !== 'pending' || prior.operation !== intent.kind) throw conflict('Native intent requires its exact pending operation.');
    if (prior.intent) {
        const old = prior.intent;
        if (old.kind !== intent.kind) throw conflict('Native intent kind cannot change after it is durably checkpointed.');
        if (intent.kind === 'messages.file.delete' && old.kind === 'messages.file.delete') {
            if (old.url !== intent.url || old.messageId !== intent.messageId || old.fileIndex !== intent.fileIndex || old.remaining !== intent.remaining
                || old.metadataPublished === true && intent.metadataPublished !== true || old.deletionConfirmed === true && intent.deletionConfirmed !== true) throw conflict('Native file intent cannot change after it is durably checkpointed.');
        } else if (intent.kind === 'messages.media.unlink' && old.kind === 'messages.media.unlink') {
            if (old.messageId !== intent.messageId || old.mediaIndex !== intent.mediaIndex || old.all !== intent.all || old.remaining !== intent.remaining
                || old.metadataPublished === true && intent.metadataPublished !== true) throw conflict('Native media intent cannot change after it is durably checkpointed.');
        }
    }
    prior.intent = intent;
    persistOperations(ctx, owner, ledger);
}
/** Reads only a fenced unknown receipt; this can never authorize dispatch. */
export function observeBrowserExecutionOperation(session: HeadlessSession, identity: BrowserExecutionOwnerIdentity, input: { requestId: string }): BrowserExecutionOperationReceipt | undefined {
    ownerIdentity(identity);
    const raw = object(input);
    keys(raw, ['requestId']);
    const requestId = text(raw.requestId, 'requestId');
    const ctx = context(session), state = readState(ctx), owner = state.owner;
    if (!owner || owner.ownerId !== identity.ownerId || owner.executionId !== identity.executionId || owner.grantRevision !== identity.grantRevision) throw conflict('Browser execution owner identity is no longer current.');
    const ledger = operationLedger(ctx, owner), key = hash(requestId), prior = ledger.requests[key];
    if (!prior || (prior.operation !== 'messages.file.delete' && prior.operation !== 'messages.media.unlink')) return undefined;
    if (prior.status === 'pending' && (state.bootId !== BOOT_ID || owner.status !== 'admitted' && owner.status !== 'running' || owner.leaseExpiresAt <= Date.now())) {
        ledger.requests[key] = { ...prior, status: 'unknown' };
        persistOperations(ctx, owner, ledger);
    }
    const receipt = ledger.requests[key];
    const terminal = receipt.result;
    const completedUnknown = receipt.status === 'done' && receipt.intent !== undefined
        && terminal !== null && typeof terminal === 'object' && 'state' in terminal && terminal.state === 'error'
        && 'error' in terminal && terminal.error !== null && typeof terminal.error === 'object'
        && 'code' in terminal.error && terminal.error.code === 'unknown';
    return receipt.status === 'unknown' || completedUnknown
        ? { dispatchAuthorized: false, status: 'unknown', ...(receipt.intent ? { intent: receipt.intent } : {}) }
        : undefined;
}
/** Reads only an exact completed operation receipt; observation never authorizes dispatch. */
export function observeCompletedBrowserExecutionOperation(session: HeadlessSession, identity: BrowserExecutionOwnerIdentity, input: { requestId: string; operation: string; args: unknown }): BrowserExecutionOperationReceipt | undefined {
    ownerIdentity(identity);
    const raw = object(input);
    keys(raw, ['requestId', 'operation', 'args']);
    const requestId = text(raw.requestId, 'requestId');
    const operation = text(raw.operation, 'operation', 256);
    const requestFingerprint = hash([operation, serializePayload(raw.args === undefined ? null : raw.args, true)]);
    const ctx = context(session), state = readState(ctx), owner = state.owner;
    if (!owner || owner.ownerId !== identity.ownerId || owner.executionId !== identity.executionId || owner.grantRevision !== identity.grantRevision) throw conflict('Browser execution owner identity is no longer current.');
    const prior = operationLedger(ctx, owner).requests[hash(requestId)];
    return prior?.status === 'done' && prior.operation === operation && prior.fingerprint === requestFingerprint ? operationReceipt(prior) : undefined;
}
export function finishBrowserExecutionOperation(session: HeadlessSession, identity: BrowserExecutionOwnerIdentity, input: { requestId: string; result?: unknown; error?: { code: string; message: string } }): BrowserExecutionOperationReceipt {
    ownerIdentity(identity);
    const raw = object(input);
    keys(raw, ['requestId', 'result', 'error']);
    const requestId = text(raw.requestId, 'requestId');
    if (Object.hasOwn(raw, 'result') && raw.error !== undefined) invalid('Browser operation completion must contain a result or an error, not both.');
    const completion: { result?: unknown; error?: { code: string; message: string } } = {};
    if (raw.result !== undefined) completion.result = JSON.parse(serializePayload(raw.result));
    if (raw.error !== undefined) {
        const error = object(raw.error);
        keys(error, ['code', 'message']);
        completion.error = { code: text(error.code, 'code', 128), message: text(error.message, 'message', 4096) };
    }
    const ctx = context(session);
    const state = readState(ctx);
    const owner = state.owner;
    if (!owner || owner.ownerId !== identity.ownerId || owner.executionId !== identity.executionId) throw conflict('This browser operation does not belong to the current owner.');
    const ledger = operationLedger(ctx, owner);
    const key = hash(requestId);
    const prior = ledger.requests[key];
    if (!prior) throw conflict('This browser operation was never admitted.');
    try { authorized(state, identity); } catch (error) {
        if (prior.status === 'pending') {
            ledger.requests[key] = { ...prior, status: 'unknown' };
            persistOperations(ctx, owner, ledger);
        }
        throw error;
    }
    if (prior.status === 'unknown') throw conflict('This browser operation has an unknown outcome and cannot be completed or replayed.');
    const completed: OperationRecord = { ...prior, status: 'done', ...completion };
    if (prior.status === 'done') {
        if (JSON.stringify({ result: prior.result, error: prior.error }) !== JSON.stringify(completion)) throw conflict('This browser operation already has a different permanent receipt.');
        return operationReceipt(prior);
    }
    ledger.requests[key] = completed;
    try {
        persistOperations(ctx, owner, ledger);
        authorized(state, identity);
    } catch (error) {
        // Even a write that reached disk before its fsync failed cannot let
        // this process acknowledge success or continue using that realm.
        uncertainOwners.add(`${ctx.account}:${owner.ownerId}`);
        ledger.requests[key] = { ...prior, status: 'unknown' };
        try { persistOperations(ctx, owner, ledger); } catch { /* Pending/done remains fenced by the owner boot identity. */ }
        try { persistCurrent(ctx, { ...owner, status: 'unknown' }, state.bootId ?? BOOT_ID); } catch { /* The in-process fence and the next boot both remain fail closed. */ }
        throw error;
    }
    return operationReceipt(completed);
}
