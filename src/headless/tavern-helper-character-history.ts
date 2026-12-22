import { readTranscriptFile, readTranscriptSnapshot } from './chat-snapshot.js';
import { ApiError } from './contract.js';
import { readSourceChatBrief } from './tavern-helper-chat-info.js';
import { listChats, readCharacterSync, resolveChatPath, type HeadlessSession } from './session.js';
import { lookupNativeRawCharacter } from './tavern-helper-raw-character.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { createHelperHistoryReadBudget, helperHistoryDetailEntries } from './tavern-helper-history-bounds.js';

/** Source RawCharacter.getChatsFromFiles shifts the first character-file row, even without a header. */
function readNativeHelperCharacterHistory(session: HeadlessSession, characterId: string, chatId: string, onReadBytes: (bytes: number) => void) {
    const snapshot = readTranscriptSnapshot(session.directories.chats, resolveChatPath(session, characterId, chatId), true, false, onReadBytes);
    return snapshot.headerPresent ? snapshot.messages : snapshot.messages.slice(1);
}

/** Source getPastCharacterChats/getChatInfo fields, with strict bounded file validation. */
export function readNativeHelperCharacterBriefs(session: HeadlessSession, characterId: string, character: { name: string; avatar: string }, chats: { id: string; fileName: string }[], fragments?: readonly string[]) {
    if (chats.length > 512) throw new ApiError(413, 'validation', 'Helper character history exceeds 512 files.');
    let totalBytes = 0;
    return chats.sort((a, b) => b.fileName.localeCompare(a.fileName)).map(chat => {
        const snapshot = readTranscriptFile(session.directories.chats, resolveChatPath(session, characterId, chat.id));
        totalBytes += snapshot.bytes.length;
        if (totalBytes > 32 * 1024 * 1024) throw new ApiError(413, 'validation', 'Helper character history exceeds 32 MiB.');
        const summary = readSourceChatBrief(snapshot, chat.id, chat.fileName, fragments);
        summary.ch_name = character.name;
        summary.avatar_url = character.avatar;
        return summary;
    });
}

/** The source rematches the selected card's avatar, then attaches the original card's identity. */
export async function getNativeHelperCharacterHistoryBrief(host: NativeHelperHost, name: unknown = 'current', afterAwait = () => host.assertActive()) {
    host.assertActive();
    name = name || 'current';
    const session = host.session(), selected = host.selection();
    const lookup = lookupNativeRawCharacter(host, name, 'speaker');
    const check = () => {
        afterAwait();
        if (lookup.speaker && host.draftedSpeaker?.() !== lookup.speaker) throw new ApiError(409, 'conflict', 'The drafted member turn ended during history lookup.');
        if (name === 'current' && selected.characterId !== host.selection().characterId) throw new ApiError(409, 'conflict', 'The selected character changed during history lookup.');
    };
    const { item, items } = await lookup;
    check();
    if (!item) return null;
    const character = readCharacterSync(session, item.id);
    check();
    if (character.revision !== item.revision) throw new ApiError(409, 'conflict', 'Character changed during history lookup.');
    const sought = item.avatar.toLowerCase();
    const target = items.find(candidate => candidate.name.toLowerCase() === sought || candidate.avatar.toLowerCase() === sought);
    if (!target) return null;
    const chats = await listChats(session, target.id);
    check();
    const result = readNativeHelperCharacterBriefs(session, target.id, character, chats);
    check();
    return result;
}

type HistoryEntry = Record<string, unknown> & { file_name: string };
function isHistoryEntry(value: unknown): value is HistoryEntry {
    return !!value && typeof value === 'object' && !Array.isArray(value)
        && typeof (value as Record<string, unknown>).file_name === 'string'
        && (value as Record<string, unknown>).file_name !== '';
}

/** A supplied avatar is a literal directory selector, not another character-name lookup. */
export async function getNativeHelperCharacterHistoryDetail(host: NativeHelperHost, data: unknown, afterAwait = () => host.assertActive()) {
    host.assertActive();
    const session = host.session(), selected = host.selection();
    const entries = helperHistoryDetailEntries(data).filter(isHistoryEntry).sort((a, b) => b.file_name.localeCompare(a.file_name));
    const readBudget = createHelperHistoryReadBudget();
    const output: Record<string, unknown> = {};
    for (const entry of entries) {
        const avatar = typeof entry.avatar_url === 'string' ? entry.avatar_url : '';
        let characterId: string | undefined;
        if (avatar) characterId = avatar.endsWith('.png') ? avatar.slice(0, -4) : avatar;
        else {
            const name = entry.ch_name ?? entry.character_name ?? entry.file_name.split(' - ')[0];
            if (typeof name !== 'string' || !name) continue;
            const lookup = await lookupNativeRawCharacter(host, name, 'speaker');
            afterAwait();
            if (lookup.speaker && host.draftedSpeaker?.() !== lookup.speaker) throw new ApiError(409, 'conflict', 'The drafted member turn ended during history lookup.');
            if (name === 'current' && selected.characterId !== host.selection().characterId) throw new ApiError(409, 'conflict', 'The selected character changed during history lookup.');
            characterId = lookup.item?.id;
        }
        if (!characterId) continue;
        const chatId = entry.file_name.replace('.jsonl', '');
        let messages: ReturnType<typeof readNativeHelperCharacterHistory>;
        try { messages = readNativeHelperCharacterHistory(session, characterId, chatId, readBudget); }
        catch (error) {
            afterAwait();
            if (error instanceof ApiError && error.status === 404) continue;
            throw error;
        }
        afterAwait();
        Object.defineProperty(output, entry.file_name, { configurable: true, enumerable: true, value: messages, writable: true });
    }
    afterAwait();
    return output;
}
