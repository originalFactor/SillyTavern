import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ApiError, requireObject } from './contract.js';
import { assertChatIdle, withChatLock } from './generation-store.js';
import { localChat } from './macro-management.js';
import { parseGroupChat, resolveGroupChat } from './group-management.js';
import { readSettings, writeChat } from './session.js';

export type AuthorNote = {
    prompt: string;
    depth: number;
    interval: number;
    position: 0 | 1 | 2;
    role: 0 | 1 | 2;
};

const fields = ['prompt', 'depth', 'interval', 'position', 'role'];
const POSITION = new Set([0, 1, 2]);
const ROLE = new Set([0, 1, 2]);
const digest = (value: AuthorNote) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function noteSettings(session: any) {
    const value = readSettings(session.directories).extension_settings?.note ?? {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(422, 'storage', 'Stored Author\'s Note settings are invalid.');
    return value;
}

function readNote(session: any, chat: any[]) {
    const metadata = chat[0]?.chat_metadata ?? {};
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new ApiError(422, 'storage', 'Chat metadata is invalid. Existing state has not been changed.');
    const defaults = noteSettings(session);
    const pickNumber = (key: string, fallback: unknown, defaultValue: number) => {
        const value = metadata[key] ?? fallback ?? defaultValue;
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10_000) throw new ApiError(422, 'storage', `Stored Author's Note ${key} is invalid.`);
        return value;
    };
    const prompt = metadata.note_prompt ?? defaults.default ?? '';
    const position = metadata.note_position ?? defaults.defaultPosition ?? 1;
    const role = metadata.note_role ?? defaults.defaultRole ?? 0;
    if (typeof prompt !== 'string' || prompt.length > 100_000 || typeof position !== 'number' || !POSITION.has(position) || typeof role !== 'number' || !ROLE.has(role)) throw new ApiError(422, 'storage', 'Stored Author\'s Note is invalid.');
    const value: AuthorNote = {
        prompt,
        depth: pickNumber('note_depth', defaults.defaultDepth, 4),
        interval: pickNumber('note_interval', defaults.defaultInterval, 1),
        position: position as AuthorNote['position'],
        role: role as AuthorNote['role'],
    };
    return { value, revision: digest(value) };
}

function validate(value: unknown): AuthorNote {
    const note = requireObject(value, 'Author\'s Note');
    if (Object.keys(note).some(key => !fields.includes(key)) || fields.some(key => !Object.hasOwn(note, key))) throw new ApiError(400, 'validation', 'Author\'s Note must contain only prompt, depth, interval, position and role.');
    if (typeof note.prompt !== 'string' || note.prompt.length > 100_000
        || typeof note.depth !== 'number' || !Number.isFinite(note.depth) || note.depth < 0 || note.depth > 10_000
        || typeof note.interval !== 'number' || !Number.isFinite(note.interval) || note.interval < 0 || note.interval > 10_000
        || typeof note.position !== 'number' || !POSITION.has(note.position) || typeof note.role !== 'number' || !ROLE.has(note.role)) throw new ApiError(400, 'validation', 'Author\'s Note contains an invalid value.');
    return { prompt: note.prompt, depth: note.depth, interval: note.interval, position: note.position as AuthorNote['position'], role: note.role as AuthorNote['role'] };
}

function body(input: unknown, current: AuthorNote) {
    const edit = requireObject(input, 'Author\'s Note edit');
    if (Object.keys(edit).some(key => !['expectedRevision', 'note'].includes(key))) throw new ApiError(400, 'validation', 'Unknown Author\'s Note edit field.');
    if (edit.expectedRevision !== digest(current)) throw new ApiError(409, 'conflict', 'Author\'s Note changed. Reload before saving.');
    return validate(edit.note);
}

export function readChatAuthorNote(session: any, characterId: string, chatId: string) {
    const { chat } = localChat(session, characterId, chatId);
    return readNote(session, chat);
}

export async function saveChatAuthorNote(session: any, characterId: string, chatId: string, input: unknown) {
    const initial = localChat(session, characterId, chatId);
    return withChatLock(initial.file, async () => {
        assertChatIdle(session.handle, characterId, chatId, session.directories);
        const { file, chat } = localChat(session, characterId, chatId);
        const current = readNote(session, chat);
        const next = body(input, current.value);
        chat[0].chat_metadata = { ...(chat[0].chat_metadata ?? {}), note_prompt: next.prompt, note_depth: next.depth, note_interval: next.interval, note_position: next.position, note_role: next.role };
        writeChat(file, chat);
        return { value: next, revision: digest(next) };
    });
}

export async function readGroupAuthorNote(session: any, groupId: string, chatId: string) {
    const { chat } = await resolveGroupChat(session, groupId, chatId);
    return readNote(session, chat);
}

export async function saveGroupAuthorNote(session: any, groupId: string, chatId: string, input: unknown) {
    const initial = await resolveGroupChat(session, groupId, chatId);
    return withChatLock(initial.file, async () => {
        assertChatIdle(session.handle, groupId, chatId, session.directories, 'group');
        const { file, chat } = await resolveGroupChat(session, groupId, chatId);
        const current = readNote(session, chat);
        const next = body(input, current.value);
        const onDisk = parseGroupChat(file);
        if (!onDisk.length || !Object.hasOwn(onDisk[0], 'chat_metadata')) onDisk.unshift({ chat_metadata: {} });
        if (!isDeepStrictEqual(onDisk, chat)) throw new ApiError(409, 'conflict', 'Group chat changed. Reload before saving.');
        chat[0].chat_metadata = { ...(chat[0].chat_metadata ?? {}), note_prompt: next.prompt, note_depth: next.depth, note_interval: next.interval, note_position: next.position, note_role: next.role };
        writeChat(file, chat);
        return { value: next, revision: digest(next) };
    });
}
