import fs from 'node:fs';
import path from 'node:path';
import { ApiError, requireSafeId } from './contract.js';
import { readNativeHelperCharacterBriefs } from './tavern-helper-character-history.js';
import { readSourceChatBrief } from './tavern-helper-chat-info.js';
import { getGroup } from './group-management.js';
import { readCharacter, resolveChatPath, type HeadlessSession } from './session.js';
import { readTranscriptFile } from './chat-snapshot.js';

const MAX_PHYSICAL_LINES = 10001;
const MAX_GROUP_DESCRIPTORS = 512;

type RawRow = Record<string, unknown>;
function readDirectoryEntries(directory: string, max: number, include: (entry: fs.Dirent) => boolean, limitMessage: string, readMessage: string): fs.Dirent[] {
    let handle: fs.Dir | undefined;
    try {
        handle = fs.opendirSync(directory);
        const entries: fs.Dirent[] = [];
        let entry: fs.Dirent | null;
        while ((entry = handle.readSync()) !== null) {
            if (!include(entry)) continue;
            if (entries.length >= max) throw new ApiError(413, 'validation', limitMessage);
            entries.push(entry);
        }
        return entries;
    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(422, 'storage', readMessage);
    } finally {
        try { handle?.closeSync(); } catch { /* The directory descriptor is already no longer useful. */ }
    }
}

type BrowserHistoryRead =
    | { kind: 'character'; characterId: string; chatId: string }
    | { kind: 'group'; chatId: string };

function objectRow(value: unknown): value is RawRow {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Parse one bounded transcript byte snapshot without changing its source rows. */
function parseRawRows(bytes: Buffer): RawRow[] {
    let text: string;
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        throw new ApiError(422, 'storage', 'Chat snapshot contains invalid UTF-8 or JSONL rows.');
    }
    const physical = text ? text.split(/\r\n|\r|\n/) : [];
    if (physical.at(-1) === '') physical.pop();
    if (physical.length > MAX_PHYSICAL_LINES) throw new ApiError(413, 'validation', 'Chat snapshot exceeds 10001 physical lines.');
    try {
        const rows = physical.filter(line => line.trim()).map(line => JSON.parse(line));
        if (rows.some(row => !objectRow(row))) throw Error('Invalid row');
        return rows;
    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(422, 'storage', 'Chat snapshot contains invalid UTF-8 or JSONL rows.');
    }
}

function readRawTranscript(root: string, file: string): RawRow[] {
    const { bytes } = readTranscriptFile(root, file);
    return parseRawRows(bytes);
}

function groupChatPath(session: HeadlessSession, chatId: string): string {
    const id = requireSafeId(chatId, 'chatId');
    const file = path.join(session.directories.groupChats, `${id}.jsonl`);
    const relative = path.relative(path.resolve(session.directories.groupChats), path.resolve(file));
    if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) throw new ApiError(400, 'validation', 'Group chat path is invalid.');
    return file;
}
function listSafeCharacterChats(session: HeadlessSession, characterId: string) {
    let root: fs.Stats;
    try { root = fs.lstatSync(session.directories.chats); } catch (error: unknown) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return [];
        throw new ApiError(422, 'storage', 'Chat directory could not be read safely.');
    }
    if (root.isSymbolicLink() || !root.isDirectory()) throw new ApiError(422, 'storage', 'Chat directory is not a regular directory.');
    const directory = path.join(session.directories.chats, requireSafeId(characterId, 'characterId'));
    let child: fs.Stats;
    try { child = fs.lstatSync(directory); } catch (error: unknown) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return [];
        throw new ApiError(422, 'storage', 'Character chat directory could not be read safely.');
    }
    if (child.isSymbolicLink() || !child.isDirectory()) throw new ApiError(422, 'storage', 'Character chat directory is not a regular directory.');
    const files = readDirectoryEntries(directory, 512, entry => entry.isFile() && entry.name.endsWith('.jsonl'), 'Helper character history exceeds 512 files.', 'Character chat directory could not be read safely.');
    return files.map(entry => ({ id: requireSafeId(path.parse(entry.name).name, 'chatId'), fileName: entry.name }));
}


function assertGroupDirectory(session: HeadlessSession) {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(session.directories.groups); }
    catch (error: unknown) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') throw new ApiError(404, 'not_found', 'Group directory not found.');
        throw new ApiError(422, 'storage', 'Group directory could not be read safely.');
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new ApiError(422, 'storage', 'Group directory is not a regular directory.');
}

async function assertAttachedGroupChat(session: HeadlessSession, chatId: string, afterAwait: () => void | Promise<void>): Promise<void> {
    assertGroupDirectory(session);
    const directory = session.directories.groups;
    const descriptors = readDirectoryEntries(directory, MAX_GROUP_DESCRIPTORS, entry => entry.name.endsWith('.json'), 'Group catalog exceeds 512 groups.', 'Group directory could not be read safely.');
    for (const entry of descriptors) {
        const id = path.parse(entry.name).name;
        const current = await getGroup(session, id);
        await afterAwait();
        if (current.group.chats.includes(chatId)) return;
    }
    throw new ApiError(404, 'not_found', 'Group chat is not attached to any group.');
}

/** Source-format chat catalog rows, without the installed Helper identity fields. */
export async function readBrowserHistoryBrief(session: HeadlessSession, characterId: string, afterAwait: () => void | Promise<void>, fragments?: readonly string[]) {
    const character = await readCharacter(session, characterId);
    await afterAwait();
    const chats = listSafeCharacterChats(session, characterId);
    await afterAwait();
    return readNativeHelperCharacterBriefs(session, characterId, character, chats, fragments).map(({ ch_name: _chName, avatar_url: _avatarUrl, ...brief }) => brief);
}

/** Source group history preserves descriptor order and missing-file slots. */
export async function readBrowserGroupHistoryBrief(session: HeadlessSession, groupId: string, afterAwait: () => void | Promise<void>, fragments?: readonly string[]) {
    assertGroupDirectory(session);
    const item = await getGroup(session, groupId);
    await afterAwait();
    const output: Record<string, unknown>[] = [];
    let totalBytes = 0;
    for (const chatId of item.group.chats) {
        let snapshot: ReturnType<typeof readTranscriptFile>;
        try { snapshot = readTranscriptFile(session.directories.groupChats, groupChatPath(session, chatId)); }
        catch (error) {
            if (!(error instanceof ApiError) || error.status !== 404) throw error;
            output.push({ match: false });
            continue;
        }
        totalBytes += snapshot.bytes.length;
        if (totalBytes > 32 * 1024 * 1024) throw new ApiError(413, 'validation', 'Helper group history exceeds 32 MiB.');
        output.push(readSourceChatBrief(snapshot, chatId, `${chatId}.jsonl`, fragments));
    }
    await afterAwait();
    return output;
}

/** Complete source JSONL rows. Character rows are not shifted; group chats must be attached. */
export async function readBrowserHistoryRows(session: HeadlessSession, input: BrowserHistoryRead, afterAwait: () => void | Promise<void>) {
    if (input.kind === 'character') {
        return readRawTranscript(session.directories.chats, resolveChatPath(session, input.characterId, input.chatId));
    }
    await assertAttachedGroupChat(session, input.chatId, afterAwait);
    return readRawTranscript(session.directories.groupChats, groupChatPath(session, input.chatId));
}
