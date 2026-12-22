import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SETTINGS_FILE } from '../constants.js';
import { ApiError, requireObject } from './contract.js';
import { assertChatIdle, type GenerationRecord } from './generation-store.js';
import { readSettings, resolveChatPath, writeBoundedChat, writeChat, writeSettings, type HeadlessSession } from './session.js';
import { readGroupConversation } from './group-management.js';
import { readTranscriptSnapshot } from './chat-snapshot.js';

// Keep the complete document (including revision/envelope) within the native
// client's 8 MiB success bound and the companion's authenticated JSON bound.
const MAX_VARIABLE_JSON = 7_340_032;
function variables(value: any, stored = false) {
    const candidate = value == null && stored ? {} : value;
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new ApiError(stored ? 422 : 400, 'validation', 'Macro variables must be a JSON object.');
    const encoded = JSON.stringify(candidate);
    if (Buffer.byteLength(encoded) > MAX_VARIABLE_JSON) throw new ApiError(422, 'validation', 'Macro variable document exceeds the 7 MiB native editor limit. Existing state has not been changed.');
    return JSON.parse(encoded);
}
function document(value: any, experimental: any = undefined) {
    const result = { variables: variables(value, true), ...(experimental === undefined ? {} : { experimental }) };
    return { ...result, revision: crypto.createHash('sha256').update(JSON.stringify(result)).digest('hex') };
}
function input(body: any, current: any, global: any) {
    requireObject(body, 'macro variable edit');
    const keys = ['expectedRevision', 'variables', ...(global ? ['experimental'] : [])];
    if (Object.keys(body).some(key => !keys.includes(key))) throw new ApiError(400, 'validation', 'Unknown macro variable edit field.');
    if (typeof body.expectedRevision !== 'string' || body.expectedRevision !== current.revision) throw new ApiError(409, 'conflict', 'Macro variables or engine changed. Reload before saving; your draft has not been applied.');
    if (global && typeof body.experimental !== 'boolean') throw new ApiError(400, 'validation', 'experimental must be a boolean.');
    return variables(body.variables);
}

export function readGlobalMacros(session: any) {
    const settings = editableSettings(session);
    validateStoredContainer(settings.extension_settings?.variables);
    return document(settings.extension_settings?.variables?.global, settings.power_user?.experimental_macro_engine !== false);
}
export function saveGlobalMacros(session: any, body: any) {
    const settings = editableSettings(session);
    validateStoredContainer(settings.extension_settings?.variables);
    const current = document(settings.extension_settings?.variables?.global, settings.power_user?.experimental_macro_engine !== false);
    const edited = input(body, current, true);
    settings.extension_settings ??= {};
    settings.extension_settings.variables = { ...(settings.extension_settings.variables ?? {}), global: edited };
    settings.power_user = { ...(settings.power_user ?? {}), experimental_macro_engine: body.experimental };
    writeSettings(session.directories, settings);
    return document(edited, body.experimental);
}
function readChatRows(session: any, characterId: any, chatId: any, digest?: crypto.Hash) {
    const file = resolveChatPath(session, characterId, chatId);
    if (!fs.existsSync(file)) throw new ApiError(404, 'not_found', 'Chat does not exist.');
    let chat;
    try {
        // History must not silently drop invalid transcript lines through the older permissive reader.
        const bytes = fs.readFileSync(file);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        chat = text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
        if (chat.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new Error('Invalid row');
        digest?.update(bytes);
    } catch { throw new ApiError(422, 'storage', 'Chat contains unreadable transcript data. Existing state has not been changed.'); }
    if (chat.length === 0) throw new ApiError(404, 'not_found', 'Chat does not exist.');
    return { file, chat };
}
export function localChat(session: any, characterId: any, chatId: any, digest?: crypto.Hash, kind: 'character' | 'group' = 'character') {
    if (kind === 'group') {
        const { file, snapshot } = readGroupConversation(session, characterId, chatId);
        digest?.update(snapshot.revision);
        return { file, chat: [snapshot.header ?? { chat_metadata: snapshot.chatMetadata }, ...snapshot.messages], headerPresent: snapshot.headerPresent };
    }
    const { file, chat } = readChatRows(session, characterId, chatId, digest);
    if (!chat[0] || typeof chat[0] !== 'object' || typeof chat[0].mes === 'string') throw new ApiError(422, 'storage', 'Chat metadata header is missing. Inspect the transcript before editing variables.');
    if (chat[0].chat_metadata != null && (typeof chat[0].chat_metadata !== 'object' || Array.isArray(chat[0].chat_metadata))) throw new ApiError(422, 'storage', 'Chat metadata is invalid. Existing state has not been changed.');
    return { file, chat, headerPresent: true };
}
function validateStoredContainer(value: any) {
    if (value != null && (typeof value !== 'object' || Array.isArray(value))) throw new ApiError(422, 'storage', 'Stored macro variable container is invalid. Existing state has not been changed.');
}
export function editableSettings(session: any, includeDefaults = true) {
    const file = path.join(session.directories.root, SETTINGS_FILE);
    if (fs.existsSync(file)) {
        try {
            const stored = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)));
            if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new Error('Invalid settings');
            for (const key of ['oai_settings', 'power_user', 'extension_settings', 'world_info_settings']) {
                if (stored[key] != null && (typeof stored[key] !== 'object' || Array.isArray(stored[key]))) throw new Error('Invalid settings container');
            }
            if (!includeDefaults) return stored;
        } catch { throw new ApiError(422, 'storage', 'Stored settings are unreadable. Existing state has not been changed.'); }
    }
    return readSettings(session.directories);
}
export function readLocalMacros(session: any, characterId: any, chatId: any, kind: 'character' | 'group' = 'character') {
    const { chat } = localChat(session, characterId, chatId, undefined, kind);
    return document(chat[0].chat_metadata?.variables);
}
export function saveLocalMacros(session: any, characterId: any, chatId: any, body: any, generation?: GenerationRecord, kind: 'character' | 'group' = 'character') {
    assertChatIdle(session.handle, characterId, chatId, session.directories, kind, generation);
    const { file, chat } = localChat(session, characterId, chatId, undefined, kind);
    const edited = input(body, document(chat[0].chat_metadata?.variables), false);
    chat[0].chat_metadata = { ...(chat[0].chat_metadata ?? {}), variables: edited };
    writeChat(file, chat);
    return document(edited);
}

/** Helper scripts index the selected slot by property key, unlike the strict HTTP editor. */
export function parseHelperSwipeIndex(value: unknown): number | undefined {
    const index = typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value) ? Number(value) : value;
    if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) return index;
}

export function helperMessageSwipeIndex(value: unknown) {
    const index = parseHelperSwipeIndex(value ?? 0);
    if (index === undefined) throw new ApiError(422, 'storage', 'The selected swipe index is invalid.');
    return index;
}

function messageVariableIndex(value: unknown) {
    if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new ApiError(400, 'validation', 'Message index must be a canonical nonnegative safe integer.');
    return Number(value);
}

function messageVariableRevision(kind: 'character' | 'group', ownerId: string, chatId: string, transcriptRevision: string, groupRevision: string | undefined, index: number, swipeId: number) {
    return crypto.createHash('sha256').update(JSON.stringify([kind, ownerId, chatId, transcriptRevision, groupRevision ?? null, index, swipeId])).digest('hex');
}

function messageVariableTarget(session: Pick<HeadlessSession, 'handle' | 'directories'>, ownerId: string, chatId: string, indexValue: unknown, kind: 'character' | 'group', expectedRevision?: string) {
    const index = messageVariableIndex(indexValue);
    const target = kind === 'group'
        ? readGroupConversation(session, ownerId, chatId)
        : (() => {
            const file = resolveChatPath(session, ownerId, chatId);
            return { file, snapshot: readTranscriptSnapshot(session.directories.chats, file, false, true), groupRevision: undefined };
        })();
    const { snapshot } = target;
    if (snapshot.headerPresent && index === 0) throw new ApiError(400, 'validation', 'The metadata header is not a message.');
    const row = snapshot.messages[index - (snapshot.headerPresent ? 1 : 0)];
    if (!row) throw new ApiError(expectedRevision === undefined ? 404 : 409, expectedRevision === undefined ? 'not_found' : 'conflict', 'Message no longer exists in the selected transcript. Reload before saving.');
    const invalid = () => { throw new ApiError(422, 'storage', 'Stored message swipe or variable container is invalid. Existing state has not been changed.'); };
    const swipeId = Object.hasOwn(row, 'swipe_id') ? row.swipe_id : 0;
    if (Object.hasOwn(row, 'swipes') && (!Array.isArray(row.swipes) || !row.swipes.length)) invalid();
    const swipeCount = Array.isArray(row.swipes) ? row.swipes.length : 1;
    if (!Number.isSafeInteger(swipeId) || swipeId < 0 || swipeId >= swipeCount) invalid();
    const container = row.variables;
    if (container != null) {
        if (typeof container !== 'object') invalid();
        for (const key of Object.keys(container)) {
            if (!/^(0|[1-9]\d*)$/.test(key) || !Number.isSafeInteger(Number(key)) || (!Array.isArray(container) && Number(key) >= swipeCount)) invalid();
            const slot = container[key];
            if (slot != null && (typeof slot !== 'object' || Array.isArray(slot))) invalid();
        }
    }
    const selected = container?.[swipeId] ?? {};
    const revision = messageVariableRevision(kind, ownerId, chatId, snapshot.revision, target.groupRevision, index, swipeId);
    if (expectedRevision !== undefined && expectedRevision !== revision) throw new ApiError(409, 'conflict', 'The transcript, selected swipe or group changed. Reload before saving; your draft has not been applied.');
    return { ...target, row, swipeCount, state: { revision, index, swipeId, variables: variables(selected, true) } };
}

export function readMessageVariables(session: Pick<HeadlessSession, 'handle' | 'directories'>, ownerId: string, chatId: string, index: unknown, kind: 'character' | 'group' = 'character') {
    return messageVariableTarget(session, ownerId, chatId, index, kind).state;
}

export function saveMessageVariables(session: Pick<HeadlessSession, 'handle' | 'directories'>, ownerId: string, chatId: string, index: unknown, body: unknown, kind: 'character' | 'group' = 'character') {
    const edit = requireObject(body, 'message variable edit');
    if (Object.keys(edit).some(key => !['expectedRevision', 'variables'].includes(key)) || typeof edit.expectedRevision !== 'string') throw new ApiError(400, 'validation', 'Only expectedRevision and variables are accepted for a message variable edit.');
    const edited = variables(edit.variables);
    assertChatIdle(session.handle, ownerId, chatId, session.directories, kind);
    const target = messageVariableTarget(session, ownerId, chatId, index, kind, edit.expectedRevision);
    const { row, snapshot } = target;
    if (!Array.isArray(row.variables)) {
        const legacy = row.variables;
        row.variables = Array.from({ length: target.swipeCount }, (_, swipe) => legacy?.[swipe] ?? {});
    }
    row.variables[target.state.swipeId] = edited;
    const rows = snapshot.headerPresent ? [snapshot.header!, ...snapshot.messages] : snapshot.messages;
    const jsonl = writeBoundedChat(target.file, rows);
    const digest = crypto.createHash('sha256').update(jsonl);
    return { ...target.state, revision: messageVariableRevision(kind, ownerId, chatId, digest.digest('hex'), target.groupRevision, target.state.index, target.state.swipeId), variables: edited };
}
