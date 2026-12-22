import fs from 'node:fs';
import path from 'node:path';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import { SETTINGS_FILE } from '../constants.js';
import { ApiError } from './contract.js';
import { deleteCharacter, findAvailableCharacterId, prepareCharacterSave, safeCharacterDirectory } from './character-management.js';
import { readTranscriptSnapshot } from './chat-snapshot.js';
import { assertCharacterIdle, assertChatIdle } from './generation-store.js';
import { acquireGenerationOwner } from './generation-owner.js';
import { syncDirectory } from './generation-journal.js';
import { assertExclusiveGroupChat, getGroupSync, saveGroup } from './group-management.js';
import { editableSettings } from './macro-management.js';
import { readCharacterSync, resolveChatPath, writeChat, writeSettings, type HeadlessSession } from './session.js';
import { validateHelperData } from './tavern-helper.js';

const conflict = (message: string) => new ApiError(409, 'conflict', message);
type Json = Record<string, any>;
type History = { file: string; revision: string; groupId?: string; chatId: string };

function moveBindings(settings: Json, oldId: string, id: string) {
    const oldAvatar = `${oldId}.png`, avatar = `${id}.png`;
    const ext = settings.extension_settings;
    const tags = settings.tag_map ??= {};
    for (const map of [tags, ext?.character_attachments, ext?.gallery?.folders, ext?.quickReplyV2?.characterConfigs]) {
        if (map == null) continue;
        if (typeof map !== 'object' || Array.isArray(map)) throw new ApiError(422, 'storage', 'Character bindings are malformed.');
        if (Object.hasOwn(map, avatar)) throw conflict('The destination avatar already has account bindings.');
        if (Object.hasOwn(map, oldAvatar)) {
            map[avatar] = map[oldAvatar];
            delete map[oldAvatar];
        }
    }
    tags[avatar] ??= [];
    for (const list of [settings.world_info_settings?.world_info?.charLore, ext?.note?.chara]) {
        if (list == null) continue;
        if (!Array.isArray(list)) throw new ApiError(422, 'storage', 'Character note or lore bindings are malformed.');
        if (list.some(row => row?.name === id)) throw conflict('The destination already has character note or lore bindings.');
        const row = list.find(entry => entry?.name === oldId);
        if (row) row.name = id;
    }
    if (settings.active_character === oldAvatar) settings.active_character = avatar;
    const helper = ext?.tavern_helper ?? {};
    for (const key of ['enabled', 'popuped']) {
        const list = helper.script?.[key]?.characters;
        if (list == null) continue;
        if (!Array.isArray(list)) throw new ApiError(422, 'storage', 'Character script bindings are malformed.');
        if (list.includes(id) || list.includes(avatar)) throw conflict('The destination already has a script binding.');
        for (let i = 0; i < list.length; i++) {
            if (list[i] === oldId) list[i] = id;
            else if (list[i] === oldAvatar) list[i] = avatar;
        }
    }
    return validateHelperData('global', helper);
}

/** Prepare and commit in one synchronous runtime turn. Never merge two owners' directories. */
export function prepareCharacterRename(session: HeadlessSession, card: ReturnType<typeof readCharacterSync>, name: string, chatId: string, chats: boolean) {
    const dirs = session.directories;
    const id = findAvailableCharacterId(session, name), avatar = `${id}.png`;
    assertCharacterIdle(session.handle, card.id, dirs);
    const moves: Array<[string, string]> = [];
    for (const base of [dirs.chats, path.join(dirs.userImages, 'charx')]) {
        const from = path.join(base, card.id), to = path.join(base, id);
        safeCharacterDirectory(from, false, true);
        if (fs.lstatSync(to, { throwIfNoEntry: false })) throw conflict('The destination already owns chat or CHARX files.');
        if (fs.existsSync(from)) moves.push([from, to]);
    }
    const settings = editableSettings(session, false);
    const helper = moveBindings(settings, card.id, id);
    const raw = { ...card.raw, name, chat: chatId, ...(card.raw.data ? { data: { ...card.raw.data, name } } : {}) };
    const create = prepareCharacterSave(session, { characterId: id, card: raw, image: fs.readFileSync(path.join(dirs.characters, card.avatar)) });
    const groups: Array<ReturnType<typeof getGroupSync> & { file: string }> = [];
    const history: History[] = [];
    let remaining = 64 * 1024 * 1024, entries = 10000;
    function reserve(file: string) {
        const stat = fs.lstatSync(file);
        if (!stat.isFile()) throw new ApiError(422, 'storage', 'Character rename requires regular files.');
        remaining -= stat.size;
        if (--entries < 0 || remaining < 0) throw new ApiError(413, 'storage', 'Character rename inventory exceeds 10000 files or 64 MiB.');
    }
    safeCharacterDirectory(dirs.groups, false, true);
    for (const key of fs.existsSync(dirs.groups) ? fs.readdirSync(dirs.groups) : []) {
        if (!key.endsWith('.json')) continue;
        const file = path.join(dirs.groups, key);
        reserve(file);
        const group = getGroupSync(session, key.slice(0, -5));
        const index = group.group.members.indexOf(card.avatar);
        if (index < 0) continue;
        assertCharacterIdle(session.handle, group.id, dirs, 'group');
        if (group.group.members.includes(avatar)) throw conflict('Group already contains the destination avatar.');
        for (const chat of group.group.chats as string[]) {
            assertChatIdle(session.handle, group.id, chat, dirs, 'group');
            const file = path.join(dirs.groupChats, `${chat}.jsonl`);
            if (!fs.existsSync(file)) continue;
            reserve(file);
            const snapshot = readTranscriptSnapshot(dirs.groupChats, file, true);
            if (snapshot.messages.some(row => matchesAvatar(row, card.avatar))) {
                assertExclusiveGroupChat(session, group, chat);
                history.push({ file, groupId: group.id, chatId: chat, revision: snapshot.revision });
            }
        }
        group.group.members[index] = avatar;
        groups.push({ ...group, file });
    }
    const selected = resolveChatPath(session, card.id, chatId);
    if (!fs.existsSync(selected)) throw conflict('The selected character chat is no longer available.');
    for (const key of fs.readdirSync(path.join(dirs.chats, card.id))) {
        if (!key.endsWith('.jsonl') || (!chats && key.toLowerCase() !== `${chatId}.jsonl`.toLowerCase())) continue;
        const chat = key.slice(0, -6);
        const file = resolveChatPath(session, card.id, chat);
        reserve(file);
        const snapshot = readTranscriptSnapshot(dirs.chats, file);
        if (chats) history.push({ file: resolveChatPath(session, id, chat), chatId: chat, revision: snapshot.revision });
    }
    return { id, helper, history, commit() {
        if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
        const undo: Array<() => void> = [];
        const backup = (file: string) => {
            const bytes = fs.readFileSync(file);
            undo.push(() => writeFileAtomicSync(file, bytes));
        };
        const saved = create();
        try {
            for (const [from, to] of moves) {
                fs.renameSync(from, to);
                undo.push(() => fs.renameSync(to, from));
                syncDirectory(path.dirname(from));
            }
            for (const group of groups) {
                backup(group.file);
                saveGroup(session, { groupId: group.id, group: group.group, expectedRevision: group.revision, create: false });
            }
            backup(path.join(dirs.root, SETTINGS_FILE));
            writeSettings(dirs, settings);
            deleteCharacter(session, card.id, card.revision, false, { preserveChats: true });
        } catch (error) {
            try {
                for (const restore of undo.reverse()) restore();
                deleteCharacter(session, id, saved.revision, false, { preserveChats: true });
            } catch {
                throw new ApiError(500, 'unknown', 'Character rename rollback could not be confirmed. Inspect both characters, groups and settings before continuing.');
            }
            throw error;
        }
        return saved;
    } };
}

function matchesAvatar(row: Json, avatar: string) {
    return !row.is_user && !row.is_system && typeof row.force_avatar === 'string' && row.force_avatar.includes(encodeURIComponent(avatar));
}

/** Listeners may edit the pending rows. A concurrent save always wins over this update. */
export async function renameHistory(session: HeadlessSession, target: History, oldAvatar: string, avatar: string, name: string,
    notify: ((rows: Json[]) => Promise<void>) | undefined, check: () => void) {
    const { groupId, chatId, file } = target;
    const read = () => {
        check();
        if (groupId) {
            const item = getGroupSync(session, groupId);
            if (!item.group.members.includes(avatar) || !item.group.chats.includes(chatId)) throw conflict('Group membership or chat changed during rename.');
            assertExclusiveGroupChat(session, item, chatId);
        }
        assertChatIdle(session.handle, groupId ?? avatar.slice(0, -4), chatId, session.directories, groupId ? 'group' : 'character');
        const snapshot = readTranscriptSnapshot(groupId ? session.directories.groupChats : session.directories.chats, file, !!groupId, true);
        if (snapshot.revision !== target.revision) throw conflict('Past chat changed during character rename. Inspect the saved chat.');
        return snapshot;
    };
    const { header, messages } = read();
    for (const row of messages) {
        if (groupId) {
            if (!matchesAvatar(row, oldAvatar)) continue;
            row.force_avatar = row.force_avatar.replace(encodeURIComponent(oldAvatar), () => encodeURIComponent(avatar));
            row.original_avatar = avatar;
        } else if (row.is_user || row.is_system || row.extra?.type === 'narrator' || row.name === undefined) continue;
        row.name = name;
    }
    const rows = header ? [header, ...messages] : messages;
    if (notify) await notify(rows);
    const json = JSON.stringify(rows);
    if (Buffer.byteLength(json) > 8 * 1024 * 1024) throw new ApiError(413, 'validation', 'Renamed chat exceeds 8 MiB.');
    const output: Json[] = JSON.parse(json);
    if (!Array.isArray(output) || output.length > 10000 + Number(!!header) || output.some((row, index) => !row || typeof row !== 'object' || Array.isArray(row)
        || Object.hasOwn(row, 'chat_metadata') !== (!!header && !index)) || (header && (!output[0]?.chat_metadata || typeof output[0].chat_metadata !== 'object'
        || Array.isArray(output[0].chat_metadata) || Object.hasOwn(output[0], 'mes')))) throw new ApiError(422, 'validation', 'Past-chat listener returned invalid rows.');
    read();
    writeChat(file, output);
}
