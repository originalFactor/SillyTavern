import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sync as writeFileAtomicSync } from 'write-file-atomic';

import { ApiError, requireSafeId } from './contract.js';
import { assertCharacterIdle, assertChatIdle } from './generation-store.js';
import { listCharactersSync, pageChat, readCharacter, readCharacterSync, writeChat } from './session.js';
import { persistMacroEffects } from './macros.js';
import { runNativeDisplayBatch, runNativeText } from './prompt.js';
import { readTranscriptSnapshot } from './chat-snapshot.js';
import { NATIVE_MARKDOWN_POLICY } from './native-markdown.js';

const MAX_GROUP_BYTES = 512 * 1024;
const MAX_MEMBERS = 32;
const GROUP_ACTIVATION_STRATEGIES = new Set([0, 1, 2, 3]);
const GROUP_GENERATION_MODES = new Set([0, 1, 2]);

function groupPath(session: any, groupId: any) {
    const id = requireSafeId(groupId, 'groupId');
    const file = path.join(session.directories.groups, `${id}.json`);
    if (!file.startsWith(`${session.directories.groups}${path.sep}`)) throw new ApiError(400, 'validation', 'Group path is invalid.');
    return { id, file };
}

function chatPath(session: any, chatId: any) {
    const id = requireSafeId(chatId, 'groupChatId');
    const file = path.join(session.directories.groupChats, `${id}.jsonl`);
    if (!file.startsWith(`${session.directories.groupChats}${path.sep}`)) throw new ApiError(400, 'validation', 'Group chat path is invalid.');
    return { id, file };
}

function revision(bytes: any) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

function validateGroup(group: any) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) throw new ApiError(400, 'validation', 'A group object is required.');
    if (typeof group.name !== 'string' || !group.name.trim() || group.name.length > 200) throw new ApiError(400, 'validation', 'Group name must contain 1–200 characters.');
    if (!Array.isArray(group.members) || group.members.length > MAX_MEMBERS) throw new ApiError(400, 'validation', 'A group must contain 0–32 members.');
    // ST stores group members as character avatar filenames. Keep that exact
    // identifier in the descriptor because the filename is also the lookup
    // key used by the browser group runtime.
    // Source member removal retains disabled history, and existing duplicate
    // avatars are meaningful to first-match removal/enable. Preserve both lists.
    const members = group.members.map((member: any) => requireSafeId(String(member), 'memberId'));
    const disabled = Array.isArray(group.disabled_members) ? group.disabled_members.map((member: any) => requireSafeId(String(member), 'disabledMemberId')) : [];
    const activation = Number(group.activation_strategy ?? 0);
    const mode = Number(group.generation_mode ?? 0);
    if (!Number.isInteger(activation) || !GROUP_ACTIVATION_STRATEGIES.has(activation)) throw new ApiError(400, 'validation', 'Unknown group activation strategy.');
    if (!Number.isInteger(mode) || !GROUP_GENERATION_MODES.has(mode)) throw new ApiError(400, 'validation', 'Unknown group generation mode.');
    const chats = Array.isArray(group.chats) ? group.chats.map((chat: any) => requireSafeId(String(chat), 'groupChatId')) : [];
    if (new Set(chats).size !== chats.length || chats.length > 256) throw new ApiError(400, 'validation', 'Group chat identifiers are invalid.');
    return {
        ...group,
        members,
        disabled_members: disabled,
        activation_strategy: activation,
        generation_mode: mode,
        chats,
        chat_id: group.chat_id == null ? (chats[0] ?? null) : group.chat_id === '' ? '' : requireSafeId(String(group.chat_id), 'chatId'),
        allow_self_responses: Boolean(group.allow_self_responses),
        auto_mode_delay: Math.min(3600, Math.max(0, Number(group.auto_mode_delay ?? 5) || 0)),
        generation_mode_join_prefix: String(group.generation_mode_join_prefix ?? '').slice(0, 4096),
        generation_mode_join_suffix: String(group.generation_mode_join_suffix ?? '').slice(0, 4096),
    };
}

function readGroup(session: any, groupId: any) {
    const { id, file } = groupPath(session, groupId);
    if (!fs.existsSync(file)) throw new ApiError(404, 'not_found', 'Group not found.');
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_GROUP_BYTES) throw new ApiError(422, 'validation', 'Group file is invalid or oversized.');
    const bytes = fs.readFileSync(file);
    let group;
    try { group = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw new ApiError(422, 'validation', 'Group file is not valid UTF-8 JSON.'); }
    if (group && typeof group === 'object' && !Array.isArray(group) && group.chat_id === undefined) {
        const characters = listCharactersSync(session);
        const members = Array.isArray(group.members) ? group.members : [];
        const avatars = members.map((name: any) => characters.find(character => character.name === name)?.avatar);
        if (avatars.some((avatar: any) => !avatar)) throw new ApiError(422, 'validation', 'A legacy group member could not be matched to a character.');
        group.members = [...new Set(avatars)];
        group.chat_id = id;
        group.chats = [id];
    }
    return { id, group: validateGroup(group), revision: revision(bytes) };
}

export async function listGroups(session: any) {
    fs.mkdirSync(session.directories.groups, { recursive: true });
    return Promise.all(fs.readdirSync(session.directories.groups, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
        .map(async entry => {
            try {
                const item = await readGroup(session, path.parse(entry.name).name);
                return { id: item.id, revision: item.revision, group: item.group };
            } catch (error) {
                if (error instanceof ApiError) return { id: path.parse(entry.name).name, invalid: true, detail: error.message };
                throw error;
            }
        }));
}

/** Synchronous group reads without transcripts; retains ordinary legacy member-name resolution. */
export function getGroupSync(session: any, groupId: any) {
    const item = readGroup(session, groupId);
    return { id: item.id, revision: item.revision, group: item.group };
}

export async function getGroup(session: any, groupId: any) {
    return getGroupSync(session, groupId);
}

/** Load the member cards needed for a group prompt in group order. */
export async function loadGroupCharacters(session: any, group: any) {
    return loadGroupCharactersSync(session, group);
}

/** Synchronous member contexts for source APIs whose macro/variable calls are synchronous. */
export function loadGroupCharactersSync(session: any, group: any) {
    const characters = [];
    for (const avatar of group.members) {
        if (!avatar.endsWith('.png')) throw new ApiError(422, 'unsupported', 'Group member avatar format is not supported.');
        let card;
        try {
            card = readCharacterSync(session, avatar.slice(0, -4));
        } catch (error) {
            if (error instanceof ApiError && error.status === 404) continue;
            throw error;
        }
        characters.push({ ...card.data, name: card.name, avatar: card.avatar,
            talkativeness: card.raw.spec !== undefined && card.raw.data !== undefined
                ? card.raw.data?.extensions?.talkativeness : card.raw.talkativeness, data: card.data });
    }
    return characters;
}

export function saveGroup(session: any, { groupId, group, expectedRevision, create = true }: any) {
    const { id, file } = groupPath(session, groupId);
    const validated = validateGroup(group);
    const exists = fs.existsSync(file);
    if (create && exists) throw new ApiError(409, 'conflict', 'Group ID already exists.');
    if (!create && !exists) throw new ApiError(404, 'not_found', 'Group not found.');
    const previous = exists ? fs.readFileSync(file) : null;
    if (!create && (!expectedRevision || revision(previous) !== expectedRevision)) throw new ApiError(409, 'conflict', 'Group changed since it was opened. Reload before saving.');
    if (!create) assertCharacterIdle(session.handle, id, session.directories, 'group');
    const bytes = Buffer.from(JSON.stringify({ ...validated, id }, null, 4));
    if (bytes.length > MAX_GROUP_BYTES) throw new ApiError(413, 'validation', 'Group file exceeds 512 KiB.');
    fs.mkdirSync(session.directories.groups, { recursive: true });
    writeFileAtomicSync(file, bytes);
    return { id, revision: revision(bytes), group: validated };
}

export async function deleteGroup(session: any, groupId: any, expectedRevision: any, deleteChats = false) {
    const item = await readGroup(session, groupId);
    const current = fs.readFileSync(groupPath(session, item.id).file);
    if (!expectedRevision || item.revision !== expectedRevision || revision(current) !== expectedRevision) throw new ApiError(409, 'conflict', 'Group changed since it was opened. Reload before deleting.');
    assertCharacterIdle(session.handle, item.id, session.directories, 'group');
    const active = item.group.chats.filter((chatId: any) => fs.existsSync(chatPath(session, chatId).file));
    if (active.length && !deleteChats) throw new ApiError(409, 'confirmation_required', 'Group chats exist. Set deleteChats=true to remove them explicitly.', { details: { chatIds: active } });
    if (active.length) {
        for (const entry of fs.readdirSync(session.directories.groups, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === `${item.id}.json`) continue;
            let other;
            try {
                const file = path.join(session.directories.groups, entry.name);
                if (fs.statSync(file).size > MAX_GROUP_BYTES) throw new Error('Oversized group');
                other = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)));
                if (!other || typeof other !== 'object' || Array.isArray(other) || (other.chats != null && (!Array.isArray(other.chats) || other.chats.some((chat: any) => typeof chat !== 'string')))) throw new Error('Invalid group');
            } catch {
                throw new ApiError(409, 'conflict', 'Cannot verify whether another group references these chats. Inspect the group files before deleting.');
            }
            const otherChats = other.chat_id === undefined ? [path.parse(entry.name).name] : (other.chats ?? []);
            const shared = active.filter((chatId: any) => otherChats.includes(chatId));
            if (shared.length) throw new ApiError(409, 'conflict', 'Another group references these chats. Remove the shared references before deleting them.', { details: { chatIds: shared } });
        }
    }
    for (const chatId of active) {
        assertChatIdle(session.handle, item.id, chatId, session.directories, 'group');
    }
    for (const chatId of active) {
        fs.unlinkSync(chatPath(session, chatId).file);
    }
    fs.unlinkSync(groupPath(session, item.id).file);
    return { deleted: true, id: item.id, deletedChats: active };
}

export async function listGroupChats(session: any, groupId: any) {
    const item = await readGroup(session, groupId);
    return item.group.chats.map((chatId: any) => {
        const { file } = chatPath(session, chatId);
        if (!fs.existsSync(file)) return { id: chatId, missing: true };
        const stat = fs.statSync(file);
        return { id: chatId, bytes: stat.size, modifiedAt: stat.mtime.toISOString() };
    });
}

export function assertExclusiveGroupChat(session: any, item: ReturnType<typeof readGroup>, id: string) {
    const key = id.toLowerCase();
    const matches = (chat: string) => chat.toLowerCase() === key;
    if (item.group.chats.some((chat: string) => chat !== id && matches(chat))) {
        throw new ApiError(409, 'conflict', 'Another attachment can refer to the same group chat filename.');
    }
    for (const entry of fs.readdirSync(session.directories.groups, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === `${item.id}.json`) continue;
        let other;
        try {
            const otherFile = path.join(session.directories.groups, entry.name);
            if (fs.statSync(otherFile).size > MAX_GROUP_BYTES) throw new Error('Oversized group');
            other = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(otherFile)));
            if (!other || typeof other !== 'object' || Array.isArray(other) || (other.chats != null && (!Array.isArray(other.chats) || other.chats.some((chat: any) => typeof chat !== 'string')))) throw new Error('Invalid group');
        } catch {
            throw new ApiError(409, 'conflict', 'Cannot verify whether another group references this chat. Inspect the group files before deleting.');
        }
        const chats = other.chat_id === undefined ? [path.parse(entry.name).name] : (other.chats ?? []);
        if (chats.some(matches) || (typeof other.chat_id === 'string' && matches(other.chat_id))) throw new ApiError(409, 'conflict', 'Another group references this chat. Remove the shared reference before deleting.');
    }
}

/** Group filenames are global, including attachments whose JSONL is not yet created. */
export function renameGroupChat(session: any, groupId: string, previous: string, next: string, expectedRevision: string) {
    const item = readGroup(session, groupId);
    const source = chatPath(session, previous), target = chatPath(session, next);
    if (item.revision !== expectedRevision || !item.group.chats.includes(previous)) throw new ApiError(409, 'conflict', 'Group or attachment changed before rename.');
    if (item.group.chats.includes(next) || fs.existsSync(target.file)) throw new ApiError(409, 'conflict', 'Group chat ID already exists.');
    assertExclusiveGroupChat(session, item, previous);
    assertExclusiveGroupChat(session, item, next);
    assertChatIdle(session.handle, groupId, previous, session.directories, 'group');
    assertChatIdle(session.handle, groupId, next, session.directories, 'group');
    const chats = item.group.chats.filter((id: string) => id !== previous);
    chats.push(next);
    const updated = saveGroup(session, { groupId, expectedRevision, create: false,
        group: { ...item.group, chats, chat_id: item.group.chat_id === previous ? next : item.group.chat_id } });
    try {
        fs.renameSync(source.file, target.file);
    } catch (error) {
        saveGroup(session, { groupId, group: item.group, expectedRevision: updated.revision, create: false });
        throw error;
    }
}

/** Delete one group chat after checking the group revision and shared references. */
export async function deleteGroupChat(session: any, groupId: any, chatId: any, expectedRevision: any) {
    const item = readGroup(session, groupId);
    const { id, file } = chatPath(session, chatId);
    if (!item.group.chats.includes(id)) throw new ApiError(404, 'not_found', 'Group chat is not attached to this group.');
    if (!expectedRevision || expectedRevision !== item.revision) throw new ApiError(409, 'conflict', 'Group changed since it was opened. Reload before deleting a chat.');
    assertCharacterIdle(session.handle, item.id, session.directories, 'group');
    assertChatIdle(session.handle, item.id, id, session.directories, 'group');
    assertExclusiveGroupChat(session, item, id);
    const chats = item.group.chats.filter((chat: any) => chat !== id);
    const updated = saveGroup(session, {
        groupId: item.id,
        group: { ...item.group, chats, chat_id: item.group.chat_id === id ? (chats[0] ?? '') : item.group.chat_id },
        expectedRevision,
        create: false,
    });
    try {
        if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch (error) {
        saveGroup(session, { groupId: item.id, group: item.group, expectedRevision: updated.revision, create: false });
        throw error;
    }
    return updated;
}

export async function createGroupChat(session: any, groupId: any, chatId: any, expectedRevision: any) {
    return reserveGroupChat(session, groupId, chatId, expectedRevision, false);
}

/** A fresh source chat must stay headerless until member greetings are staged. */
export function reserveGroupChat(session: any, groupId: string, chatId: string, expectedRevision: string, fresh: boolean) {
    const item = readGroup(session, groupId);
    const { id, file } = chatPath(session, chatId);
    const groupFile = groupPath(session, item.id).file;
    if (!expectedRevision || item.revision !== expectedRevision || revision(fs.readFileSync(groupFile)) !== expectedRevision) {
        throw new ApiError(409, 'conflict', 'Group changed since it was opened. Reload before creating a chat.');
    }
    if (fs.existsSync(file)) throw new ApiError(409, 'conflict', 'Group chat ID already exists.');
    assertChatIdle(session.handle, item.id, id, session.directories, 'group');
    const attached = item.group.chats.includes(id);
    if (fresh) {
        if (attached) throw new ApiError(409, 'conflict', 'Group chat ID is already attached.');
        assertExclusiveGroupChat(session, item, id);
    }
    if (!attached && item.group.chats.length >= 256) throw new ApiError(400, 'validation', 'Group has too many chats.');
    fs.mkdirSync(session.directories.groupChats, { recursive: true });
    let descriptor;
    try {
        descriptor = fs.openSync(file, 'wx', 0o600);
    } catch (error: any) {
        if (error.code === 'EEXIST') throw new ApiError(409, 'conflict', 'Group chat ID already exists.');
        throw error;
    }
    try {
        try {
            if (!fresh) fs.writeFileSync(descriptor, JSON.stringify({ chat_metadata: {}, user_name: 'unused', character_name: 'unused' }) + '\n');
            fs.fsyncSync(descriptor);
        } finally {
            fs.closeSync(descriptor);
        }
        return attached ? { id: item.id, revision: item.revision, group: item.group } : saveGroup(session, {
            groupId: item.id, group: { ...item.group, chats: [...item.group.chats, id], chat_id: id }, expectedRevision, create: false,
        });
    } catch (error) {
        fs.unlinkSync(file);
        throw error;
    }
}

export async function readGroupChat(session: any, groupId: any, chatId: any, paging: Record<string, any> = {}) {
    const item = await readGroup(session, groupId);
    if (!item.group.chats.includes(chatId)) throw new ApiError(404, 'not_found', 'Group chat is not attached to this group.');
    const { file } = chatPath(session, chatId);
    if (!fs.existsSync(file)) throw new ApiError(404, 'not_found', 'Group chat not found.');
    return { groupId: item.id, chatId, ...pageChat(parseGroupChat(file), paging) };
}

/** Exact selected group attachment plus strict transcript snapshot; never selects a speaker. */
export function readGroupConversation(session: any, groupId: string, chatId: string, includeHeader = true, onReadBytes?: (bytes: number) => void) {
    const item = readGroup(session, groupId);
    const { id, file } = chatPath(session, chatId);
    if (!item.group.chats.includes(id)) throw new ApiError(404, 'not_found', 'Group chat is not attached to this group.');
    const snapshot = { groupId: item.id, chatId: id, ...readTranscriptSnapshot(session.directories.groupChats, file, true, includeHeader, onReadBytes) };
    return { group: { ...item.group, id: item.id }, groupRevision: item.revision, file, snapshot };
}

export type GroupConversation = ReturnType<typeof readGroupConversation>;

export async function readGroupChatSnapshot(session: any, groupId: string, chatId: string, includeHeader = false, onReadBytes?: (bytes: number) => void): Promise<any> {
    return readGroupConversation(session, groupId, chatId, includeHeader, onReadBytes).snapshot;
}

export async function readReferencedGroupChatSnapshot(session: any, chatId: any, onReadBytes?: (bytes: number) => void): Promise<any> {
    const id = requireSafeId(chatId, 'groupChatId');
    const groups = await listGroups(session);
    if (groups.some((group: any) => group.invalid)) throw new ApiError(409, 'conflict', 'Cannot resolve group chat while a group descriptor is invalid.');
    const group = groups.find((entry: any) => entry.group.chats.includes(id));
    if (!group) throw new ApiError(404, 'not_found', 'Group chat is not attached to any group.');
    return readGroupChatSnapshot(session, group.id, id, true, onReadBytes);
}

export async function resolveGroupMessageCharacter(session: any, characters: any, message: any, historicalCards = new Map()) {
    let characterIndex = characters.findIndex((character: any) => character.avatar === message.original_avatar);
    if (characterIndex < 0 && !message.is_user && !message.original_avatar) characterIndex = characters.findIndex((character: any) => character.name === message.name);
    if (characterIndex < 0 && message.is_user && characters.length) characterIndex = 0;
    if (characterIndex >= 0) return { character: characters[characterIndex], characterIndex, messageCharacters: characters, missingSpeaker: false };
    if (!message.is_user && typeof message.original_avatar === 'string' && message.original_avatar.endsWith('.png')) {
        const avatar = message.original_avatar;
        const id = avatar.slice(0, -4);
        let safeId = false;
        try { requireSafeId(id, 'characterId'); safeId = true; } catch { /* Historical avatars may not be character identifiers. */ }
        if (safeId && !historicalCards.has(avatar)) {
            try {
                const card = await readCharacter(session, id);
                historicalCards.set(avatar, { ...card.data, name: card.name, avatar: card.avatar, data: card.data });
            } catch (error) {
                if (!(error instanceof ApiError && error.status === 404)) throw error;
                historicalCards.set(avatar, null);
            }
        }
        const character = historicalCards.get(avatar);
        if (character) return { character, characterIndex: characters.length, messageCharacters: [...characters, character], missingSpeaker: false };
    }
    const name = typeof message.name === 'string' ? message.name : 'Character';
    const avatar = typeof message.original_avatar === 'string' ? message.original_avatar : '';
    const character = { name, avatar, data: { name } };
    return { character, characterIndex: characters.length, messageCharacters: [...characters, character], missingSpeaker: !message.is_user };
}

/** Project a page for display without modifying stored messages or variables. */
export async function renderGroupChat(session: any, groupId: any, chatId: any, options: Record<string, any> = {}) {
    const item = await readGroup(session, groupId);
    const { id, file } = chatPath(session, chatId);
    if (!item.group.chats.includes(id) || !fs.existsSync(file)) throw new ApiError(404, 'not_found', 'Group chat not found.');
    const digest = crypto.createHash('sha256');
    const original = parseGroupChat(file, digest);
    const revision = digest.digest('hex');
    const headerless = !original.length || !Object.hasOwn(original[0], 'chat_metadata');
    const chat = headerless ? [{ chat_metadata: {} }, ...original] : original;
    const page = pageChat(original, options);
    const characters = await loadGroupCharacters(session, item.group);
    const views = [], warnings = [], rows = [];
    const historicalCards = new Map(), contexts = [], contextIndexes = new Map();
    for (const message of page.messages) {
        if (typeof message.mes !== 'string') continue;
        const { character, characterIndex, messageCharacters, missingSpeaker } = await resolveGroupMessageCharacter(session, characters, message, historicalCards);
        if (missingSpeaker) warnings.push('The message character is unavailable; character-scoped display rules cannot be applied.');
        const contextKey = JSON.stringify([character.avatar, character.name, characterIndex, missingSpeaker]);
        let contextIndex = contextIndexes.get(contextKey);
        if (contextIndex === undefined) {
            contextIndex = contexts.length;
            contextIndexes.set(contextKey, contextIndex);
            contexts.push({ character: character.data, options: {
                characterId: character.avatar.endsWith('.png') ? character.avatar.slice(0, -4) : '',
                groupContext: { group: { ...item.group, id: item.id }, characters: messageCharacters, characterIndex },
            } });
        }
        rows.push({ contextIndex, message: { ...message, index: message.index + (headerless ? 1 : 0) }, index: message.index });
    }
    const results: any = rows.length ? await runNativeDisplayBatch(session, chat, contexts, rows, {
        mode: 'display', chatId: id, nativeContext: options.nativeContext ?? {},
    }) : [];
    for (const [index, result] of results.entries()) {
        const view = result.messages[0];
        views.push({ index: rows[index].index, display: view.display, displayReasoning: view.displayReasoning, html: view.html, reasoningHtml: view.reasoningHtml });
        warnings.push(...result.warnings);
        if (result.discardedVariableEffects) warnings.push('Display regex proposed variable changes; transcript reads never save these effects.');
    }
    return { groupId: item.id, chatId: id, revision, headerPresent: !headerless, formattingPolicy: NATIVE_MARKDOWN_POLICY.name, ...page, views, warnings: [...new Set(warnings)] };
}

export async function selectGroupSwipe(session: any, groupId: any, chatId: any, index: any, swipeId: any, expectedMessage: any) {
    const item = await readGroup(session, groupId);
    const { id, file } = chatPath(session, chatId);
    if (!item.group.chats.includes(id) || !fs.existsSync(file)) throw new ApiError(404, 'not_found', 'Group chat not found.');
    assertChatIdle(session.handle, item.id, id, session.directories, 'group');
    const chat = parseGroupChat(file);
    const entry = Number.isInteger(index) && index >= 0 ? chat[index] : null;
    if (!entry || entry.is_user || typeof entry.mes !== 'string' || !Array.isArray(entry.swipes) ||
        !Number.isInteger(swipeId) || swipeId < 0 || swipeId >= entry.swipes.length || typeof entry.swipes[swipeId] !== 'string') {
        throw new ApiError(400, 'validation', 'A valid assistant message and swipe index are required.');
    }
    if (expectedMessage !== undefined) {
        if (!expectedMessage || typeof expectedMessage !== 'object' || Array.isArray(expectedMessage)) throw new ApiError(400, 'validation', 'Expected message must be an object.');
        const expected = { ...expectedMessage };
        delete expected.index;
        if (!isDeepStrictEqual(entry, expected)) throw new ApiError(409, 'conflict', 'Message changed. Reload before switching replies.');
    }
    entry.swipe_id = swipeId;
    entry.mes = entry.swipes[swipeId];
    entry.extra = { ...(entry.swipe_info?.[swipeId]?.extra ?? {}) };
    writeChat(file, chat);
    return { groupId: item.id, chatId: id, index, swipeId };
}

export async function deleteGroupMessage(session: any, groupId: any, chatId: any, index: any, expectedMessage: any) {
    const item = await readGroup(session, groupId);
    const { id, file } = chatPath(session, chatId);
    if (!item.group.chats.includes(id) || !fs.existsSync(file)) throw new ApiError(404, 'not_found', 'Group chat not found.');
    assertChatIdle(session.handle, item.id, id, session.directories, 'group');
    const chat = parseGroupChat(file);
    const entry = Number.isInteger(index) && index >= 0 ? chat[index] : null;
    if (!entry || typeof entry.mes !== 'string') throw new ApiError(404, 'not_found', 'Message not found.');
    if (!expectedMessage || typeof expectedMessage !== 'object' || Array.isArray(expectedMessage)) throw new ApiError(400, 'validation', 'Expected message is required.');
    const expected = { ...expectedMessage };
    delete expected.index;
    if (!isDeepStrictEqual(entry, expected)) throw new ApiError(409, 'conflict', 'Message changed. Reload before deleting.');
    chat.splice(index, 1);
    writeChat(file, chat);
    return { groupId: item.id, chatId: id, index };
}

export async function editGroupMessage(session: any, groupId: any, chatId: any, index: any, expectedMessage: any, text: any, nativeContext: Record<string, any> = {}) {
    if (typeof text !== 'string') throw new ApiError(400, 'validation', 'Message text is required.');
    const item = await readGroup(session, groupId);
    const { id, file } = chatPath(session, chatId);
    if (!item.group.chats.includes(id) || !fs.existsSync(file)) throw new ApiError(404, 'not_found', 'Group chat not found.');
    assertChatIdle(session.handle, item.id, id, session.directories, 'group');
    const original = parseGroupChat(file);
    const entry = Number.isInteger(index) && index >= 0 ? original[index] : null;
    if (!entry || typeof entry.mes !== 'string') throw new ApiError(404, 'not_found', 'Message not found.');
    if (!expectedMessage || typeof expectedMessage !== 'object' || Array.isArray(expectedMessage)) throw new ApiError(400, 'validation', 'Expected message is required.');
    const expected = { ...expectedMessage };
    delete expected.index;
    if (!isDeepStrictEqual(entry, expected)) throw new ApiError(409, 'conflict', 'Message changed. Reload before editing.');
    const characters = await loadGroupCharacters(session, item.group);
    const { character, characterIndex, messageCharacters, missingSpeaker } = await resolveGroupMessageCharacter(session, characters, entry);
    const headerless = !original.length || !Object.hasOwn(original[0], 'chat_metadata');
    const chat = headerless ? [{ chat_metadata: {} }, ...structuredClone(original)] : structuredClone(original);
    const messageIndex = index + (headerless ? 1 : 0);
    const result: any = await runNativeText(session, character.data, chat, {
        mode: 'edit', characterId: character.avatar.endsWith('.png') ? character.avatar.slice(0, -4) : '', chatId: id, nativeContext,
        groupContext: { group: { ...item.group, id: item.id }, characters: messageCharacters, characterIndex },
        message: { ...entry, mes: text },
    });
    if (missingSpeaker) result.warnings.regexWarnings.push('The message character is unavailable; character-scoped edit rules cannot be applied.');
    const current = await readGroup(session, groupId);
    if (!current.group.chats.includes(id) || !fs.existsSync(file)) throw new ApiError(409, 'conflict', 'Group chat changed during editing.');
    assertChatIdle(session.handle, item.id, id, session.directories, 'group');
    if (current.revision !== item.revision || !isDeepStrictEqual(parseGroupChat(file), original)) throw new ApiError(409, 'conflict', 'Group or transcript changed during editing. Reload before saving.');
    try {
        persistMacroEffects(session, file, chat, result.macroEffects);
        const edited = chat[messageIndex];
        edited.mes = result.text;
        if (Array.isArray(edited.swipes)) {
            const selected = Number.isInteger(edited.swipe_id) ? edited.swipe_id : 0;
            if (selected >= 0 && selected < edited.swipes.length) edited.swipes[selected] = result.text;
        }
        if (result.warnings.regexWarnings.length || result.warnings.macroWarnings.length || Object.hasOwn(edited.extra ?? {}, 'native_regex_warnings') || Object.hasOwn(edited.extra ?? {}, 'native_macro_warnings')) {
            edited.extra = { ...edited.extra, native_regex_warnings: result.warnings.regexWarnings, native_macro_warnings: result.warnings.macroWarnings };
        }
        writeChat(file, headerless && !result.macroEffects?.localDirty ? chat.slice(1) : chat);
    } catch {
        throw new ApiError(500, 'unknown', 'Message publication could not be confirmed. Inspect the transcript and variables before saving again.');
    }
    return { groupId: item.id, chatId: id, index: headerless && result.macroEffects?.localDirty ? index + 1 : index };
}

export function parseGroupChat(file: any, digest?: crypto.Hash) {
    let chat;
    try {
        const bytes = fs.readFileSync(file);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        chat = text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
        if (chat.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new Error('Invalid row');
        digest?.update(bytes);
    } catch { throw new ApiError(422, 'storage', 'Group chat contains unreadable transcript data.'); }
    if (chat.length && Object.hasOwn(chat[0], 'chat_metadata') && (!chat[0].chat_metadata || typeof chat[0].chat_metadata !== 'object' || Array.isArray(chat[0].chat_metadata))) {
        throw new ApiError(422, 'storage', 'Group chat metadata header is invalid.');
    }
    return chat;
}

export async function resolveGroupChat(session: any, groupId: any, chatId: any) {
    const item = await readGroup(session, groupId);
    const { id, file } = chatPath(session, chatId);
    if (!item.group.chats.includes(id) || !fs.existsSync(file)) throw new ApiError(404, 'not_found', 'Group chat not found.');
    const chat = parseGroupChat(file);
    // Older group chats can contain messages without a metadata header.
    // Match the browser loader by supplying empty metadata in memory only.
    if (!chat.length || !Object.hasOwn(chat[0], 'chat_metadata')) {
        chat.unshift({ chat_metadata: {} });
    }
    return { group: { ...item.group, id: item.id }, file, chat };
}
