import { Buffer } from 'node:buffer';
import { ApiError } from './contract.js';
import { assertChatIdle } from './generation-store.js';
import { localChat } from './macro-management.js';
import type { HeadlessSession } from './session.js';
import { writeChat } from './session.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';

export const NATIVE_SCRIPT_INJECTION_PREFIX = 'script_inject_';
const MAX_INJECTIONS = 128;
const MAX_VALUE_LENGTH = 65_536;
const MAX_FILTER_LENGTH = 65_536;
const MAX_INJECTION_BYTES = 4 * 1024 * 1024;
const MAX_EPHEMERAL_SCOPES = 256;
const ephemeralByScope = new Map<string, Set<string>>();

export type ScriptInjection = { value: string; position: -1 | 0 | 1 | 2; depth: number; scan: boolean; role: 0 | 1 | 2; filter: string | null };
type Selection = Pick<HelperSelection, 'characterId' | 'groupId' | 'chatId'>;
type LiveFilterInput = { assertActive(): void; own(dispose: () => void): unknown; evaluate(signal: AbortSignal): Promise<boolean> };
type LiveFilter = { injection: ScriptInjection; evaluate(signal: AbortSignal): Promise<boolean>; release(): void };
const filtersByScope = new Map<string, Map<string, LiveFilter>>();

function releaseFilter(scope: string, id: string): void {
    filtersByScope.get(scope)?.get(id)?.release();
}

function location(session: HeadlessSession, selection: Selection) {
    if (!selection.chatId || (!selection.characterId && !selection.groupId)) {
        throw new ApiError(409, 'conflict', 'Script injections require one selected character or group chat.');
    }
    const kind = selection.groupId ? 'group' as const : 'character' as const;
    const targetId = selection.groupId ?? selection.characterId!;
    return {
        kind,
        targetId,
        chatId: selection.chatId,
        scope: JSON.stringify([session.handle, session.directories.root, kind, targetId, selection.chatId]),
    };
}

function validateId(id: unknown): asserts id is string {
    if (typeof id !== 'string' || !id || id.length > 128 || /[\x00-\x1f\x7f]/.test(id) || ['__proto__', 'prototype', 'constructor'].includes(id)) {
        throw new ApiError(400, 'validation', 'Script injection ID is invalid.');
    }
}

function readInjections(value: unknown): Record<string, ScriptInjection> {
    if (value === undefined || value === null) return Object.create(null);
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > MAX_INJECTIONS) {
        throw new ApiError(422, 'storage', 'Stored script injections are invalid. Existing chat metadata has not been changed.');
    }
    const result: Record<string, ScriptInjection> = Object.create(null);
    let totalBytes = 0;
    for (const [id, raw] of Object.entries(value)) {
        validateId(id);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ApiError(422, 'storage', 'Stored script injections are invalid. Existing chat metadata has not been changed.');
        const entry = raw as Record<string, unknown>;
        if (Object.keys(entry).some(key => !['value', 'position', 'depth', 'scan', 'role', 'filter'].includes(key))) {
            throw new ApiError(422, 'storage', 'Stored script injections contain unsupported fields. Existing chat metadata has not been changed.');
        }
        const injection = {
            value: entry.value,
            position: entry.position ?? 0,
            depth: entry.depth ?? 4,
            scan: entry.scan ?? false,
            role: entry.role ?? 0,
            filter: entry.filter ?? null,
        };
        if (typeof injection.value !== 'string' || injection.value.length > MAX_VALUE_LENGTH
            || !Number.isInteger(injection.position) || ![-1, 0, 1, 2].includes(injection.position as number)
            || !Number.isInteger(injection.depth) || Number(injection.depth) < 0 || Number(injection.depth) > 10_000
            || typeof injection.scan !== 'boolean' || ![0, 1, 2].includes(injection.role as number)
            || injection.filter !== null && (typeof injection.filter !== 'string' || injection.filter.length > MAX_FILTER_LENGTH)) {
            throw new ApiError(422, 'storage', 'Stored script injection values are invalid. Existing chat metadata has not been changed.');
        }
        totalBytes += Buffer.byteLength(id) + Buffer.byteLength(JSON.stringify(injection)) + 1;
        if (totalBytes > MAX_INJECTION_BYTES) throw new ApiError(422, 'storage', 'Stored script injections exceed the 4 MiB native limit. Existing chat metadata has not been changed.');
        result[id] = injection as ScriptInjection;
    }
    return result;
}

export function readNativeScriptInjections(session: HeadlessSession, selection: Selection): Record<string, ScriptInjection> {
    const target = location(session, selection);
    const { chat } = localChat(session, target.targetId, target.chatId, undefined, target.kind);
    return readInjections(chat[0]?.chat_metadata?.script_injects);
}

export function saveNativeScriptInjection(session: HeadlessSession, selection: Selection, id: string, injection: ScriptInjection, ephemeral: boolean, filter?: LiveFilterInput): void {
    validateId(id);
    const target = location(session, selection);
    assertChatIdle(session.handle, target.targetId, target.chatId, session.directories, target.kind);
    const { file, chat } = localChat(session, target.targetId, target.chatId, undefined, target.kind);
    const injects = readInjections(chat[0]?.chat_metadata?.script_injects);
    const next = readInjections({ [id]: injection })[id];
    filter?.assertActive();
    if (filter && next.value && !filtersByScope.has(target.scope) && filtersByScope.size >= MAX_EPHEMERAL_SCOPES) {
        throw new ApiError(413, 'validation', 'Native injection filters are at their bounded active-scope limit.');
    }
    if (Object.keys(injects).length >= MAX_INJECTIONS && !Object.hasOwn(injects, id)) {
        throw new ApiError(413, 'validation', 'A chat can store at most 128 script injections.');
    }
    const ephemeralIds = ephemeralByScope.get(target.scope);
    if (ephemeral && next.value && !ephemeralIds && ephemeralByScope.size >= MAX_EPHEMERAL_SCOPES) {
        throw new ApiError(413, 'validation', 'Native ephemeral injections are at their bounded active-scope limit.');
    }
    if (ephemeral && next.value && ephemeralIds && !ephemeralIds.has(id) && ephemeralIds.size >= MAX_INJECTIONS) {
        throw new ApiError(413, 'validation', 'A chat can track at most 128 ephemeral script injections.');
    }
    const shouldWrite = Boolean(next.value) || Object.hasOwn(injects, id);
    if (next.value) injects[id] = next;
    else delete injects[id];
    if (shouldWrite) {
        readInjections(injects);
        chat[0].chat_metadata = { ...(chat[0].chat_metadata ?? {}), script_injects: injects };
        writeChat(file, chat);
    }
    releaseFilter(target.scope, id);
    if (filter && next.value) {
        const filters = filtersByScope.get(target.scope) ?? new Map<string, LiveFilter>();
        const cancellation = new AbortController();
        let unregister: unknown;
        const entry: LiveFilter = {
            injection: next,
            async evaluate(signal) {
                const combined = AbortSignal.any([signal, cancellation.signal]);
                if (combined.aborted) return false;
                filter.assertActive();
                const included = await filter.evaluate(combined);
                if (combined.aborted) return false;
                filter.assertActive();
                return included;
            },
            release() {
                if (cancellation.signal.aborted) return;
                cancellation.abort();
                if (filters.get(id) === entry) filters.delete(id);
                if (!filters.size && filtersByScope.get(target.scope) === filters) filtersByScope.delete(target.scope);
                if (typeof unregister === 'function') unregister();
            },
        };
        filtersByScope.set(target.scope, filters);
        filters.set(id, entry);
        unregister = filter.own(entry.release);
    }
    if (ephemeral && next.value) {
        const nextEphemeralIds = ephemeralIds ?? new Set<string>();
        nextEphemeralIds.add(id);
        ephemeralByScope.set(target.scope, nextEphemeralIds);
    } else if (ephemeralIds) {
        ephemeralIds.delete(id);
        if (ephemeralIds.size) ephemeralByScope.set(target.scope, ephemeralIds);
        else ephemeralByScope.delete(target.scope);
    }
}

export function removeNativeScriptInjections(session: HeadlessSession, selection: Selection, id?: string): string[] {
    if (id !== undefined) validateId(id);
    const target = location(session, selection);
    assertChatIdle(session.handle, target.targetId, target.chatId, session.directories, target.kind);
    const { file, chat } = localChat(session, target.targetId, target.chatId, undefined, target.kind);
    const injects = readInjections(chat[0]?.chat_metadata?.script_injects);
    const removed = id === undefined ? Object.keys(injects) : Object.hasOwn(injects, id) ? [id] : [];
    if (!removed.length) {
        const ephemeralIds = ephemeralByScope.get(target.scope);
        if (id === undefined) ephemeralByScope.delete(target.scope);
        else {
            ephemeralIds?.delete(id);
            if (ephemeralIds && !ephemeralIds.size) ephemeralByScope.delete(target.scope);
        }
        if (id === undefined) for (const entry of [...(filtersByScope.get(target.scope)?.values() ?? [])]) entry.release();
        else releaseFilter(target.scope, id);
        return removed;
    }
    for (const key of removed) delete injects[key];
    chat[0].chat_metadata = { ...(chat[0].chat_metadata ?? {}), script_injects: injects };
    writeChat(file, chat);
    if (id === undefined) for (const entry of [...(filtersByScope.get(target.scope)?.values() ?? [])]) entry.release();
    else releaseFilter(target.scope, id);
    const ephemeralIds = ephemeralByScope.get(target.scope);
    for (const key of removed) ephemeralIds?.delete(key);
    if (ephemeralIds && !ephemeralIds.size) ephemeralByScope.delete(target.scope);
    return removed;
}

export function collectNativeScriptInjectionPrompts(session: HeadlessSession, selection: Selection): Array<{ id: string; injection: ScriptInjection; filter?: (signal: AbortSignal) => Promise<boolean> }> {
    if (!selection.chatId || (!selection.characterId && !selection.groupId)) return [];
    const { scope } = location(session, selection);
    const injections = readNativeScriptInjections(session, selection);
    const filters = filtersByScope.get(scope);
    for (const [id, entry] of filters ?? []) {
        const current = injections[id], saved = entry.injection;
        if (!current || current.value !== saved.value || current.position !== saved.position
            || current.depth !== saved.depth || current.scan !== saved.scan
            || current.role !== saved.role || current.filter !== saved.filter) entry.release();
    }
    return Object.entries(injections).map(([id, injection]) => {
        const entry = filters?.get(id);
        return { id, injection, filter: entry ? signal => entry.evaluate(signal) : undefined };
    });
}

export function finishNativeScriptInjections(session: HeadlessSession, selection: Selection): void {
    if (!selection.chatId || (!selection.characterId && !selection.groupId)) return;
    const target = location(session, selection);
    const ephemeralIds = ephemeralByScope.get(target.scope);
    if (!ephemeralIds?.size) return;
    assertChatIdle(session.handle, target.targetId, target.chatId, session.directories, target.kind);
    const { file, chat } = localChat(session, target.targetId, target.chatId, undefined, target.kind);
    const injects = readInjections(chat[0]?.chat_metadata?.script_injects);
    let changed = false;
    for (const id of ephemeralIds) {
        if (Object.hasOwn(injects, id)) {
            delete injects[id];
            changed = true;
        }
    }
    if (changed) {
        chat[0].chat_metadata = { ...(chat[0].chat_metadata ?? {}), script_injects: injects };
        writeChat(file, chat);
    }
    for (const id of ephemeralIds) releaseFilter(target.scope, id);
    ephemeralByScope.delete(target.scope);
}
