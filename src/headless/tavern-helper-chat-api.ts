import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { humanizedDateTime } from '../util.js';
import { parseTimestamp } from './macro-runtime/compat/utils.js';
import { acquireGenerationOwner } from './generation-owner.js';
import { syncDirectory } from './generation-journal.js';
import { extractMessageBias } from './message-bias.js';
import { ApiError, detachBoundedJson, requireSafeId } from './contract.js';
import { hasCredentialValues, publicConfiguration } from './redaction.js';
import { event_types } from './extension-runtime/events.js';
import { assertCharacterIdle, assertChatIdle, hasActiveChatGeneration } from './generation-store.js';
import { countSourceTokens, listExtensions, runNativeText } from './prompt.js';
import { persistMacroEffects, prepareMacroChat } from './macros.js';
import { splitSourceReasoning } from './source-reasoning.js';
import { helperMessageSwipeIndex, localChat, parseHelperSwipeIndex } from './macro-management.js';
import { getNativeHelperCharacterHistoryBrief, getNativeHelperCharacterHistoryDetail, readNativeHelperCharacterBriefs } from './tavern-helper-character-history.js';
import { deleteChat, listCharacters, listChats, readCharacter, readCharacterSync, renameChat, readSettings, resolveChatPath, type HeadlessSession } from './session.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import type { createNativeDisplayApi } from './tavern-helper-display.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { getNativeGroupChatHistoryDetail } from './tavern-helper-group-chat-history.js';
import type { SourceChatIgnoreState } from './source-chat-ignore.js';
import { findNativeSlashCharacter } from './slash-character-lookup.js';
import { readCharacterChatSnapshot, readTranscriptSnapshot } from './chat-snapshot.js';
import { assertExclusiveGroupChat, deleteGroupChat, getGroupSync, loadGroupCharacters, readGroupConversation, renameGroupChat, reserveGroupChat, resolveGroupMessageCharacter, saveGroup } from './group-management.js';
import { prepareCharacterSave } from './character-management.js';
import { readHelperMacroConversation, sourceChatModel } from './tavern-helper-context.js';
import { getWorldBook } from './world-info-management.js';
import type { BrowserExecutionNativeIntent } from './tavern-helper-browser-owner.js';
import { removeSourceFile, validateSourceFileRemoval } from './tavern-helper-files.js';
import { formatToolInvocationMessage } from './client-tools.js';
import { highlightNativeCodeBlocks } from './native-markdown.js';
import { providerModel } from './provider-connections.js';
type JsonObject = Record<string, unknown>;
type ChatRow = JsonObject;
type ChatRole = 'system' | 'assistant' | 'user';
type OutputRole = ChatRole | 'unknown';
type HideState = 'all' | 'hidden' | 'unhidden';
type Refresh = 'none' | 'affected' | 'all';

type GetChatMessagesOptions = {
    role?: 'all' | ChatRole;
    hide_state?: HideState;
    include_swipes?: boolean;
};


type SetChatMessagesOptions = { refresh?: Refresh };
type SetChatMessageOptions = {
    swipe_id?: 'current' | number;
    refresh?: 'none' | 'display_current' | 'display_and_render_current' | 'all';
};
type CreateChatMessagesOptions = {
    insert_at?: number | 'end';
    insert_before?: number | 'end';
    refresh?: Refresh;
};
type ChatMessageInput = {
    message_id: number;
    name?: string;
    role?: ChatRole;
    is_hidden?: boolean;
    message?: string;
    data?: JsonObject;
    extra?: JsonObject;
    swipe_id?: number;
    swipes?: string[];
    swipes_data?: JsonObject[];
    swipes_info?: JsonObject[];
};
type ChatMessageCreating = {
    name?: string;
    role: ChatRole;
    is_hidden?: boolean;
    message: string;
    data?: JsonObject;
    extra?: JsonObject;
};
type RuntimeIdentity = {
    settings: Record<string, unknown>;
    extensionSettings: Record<string, unknown>;
    userName: string;
    characterAvatar: string;
};
type NativeChatMutationHost = Pick<NativeHelperHost, 'session' | 'selection' | 'assertActive' | 'publishNativeEffect' | 'temporaryChat'>;

/** Same logical header and message indexes as a transcript, but never a path or a storage target. */
export class TemporaryChat {
    private data: ChatRow[] = [{ chat_metadata: {} }, {
        name: 'SillyTavern System', force_avatar: 'img/five.png', is_user: false, is_system: true,
        send_date: new Date().toISOString(), mes: 'Note: this chat is temporary and will be deleted as soon as you leave it.',
        extra: { type: 'assistant_note', swipeable: false, uses_system_ui: true, isSmallSys: true },
    }];
    private version: string = crypto.randomUUID();
    get revision(): string { return this.version; }
    rows() { return JSON.parse(JSON.stringify(this.data)) as ChatRow[]; }
    variables() { return (this.data[0].chat_metadata as JsonObject).variables ?? {}; }
    snapshot() {
        const [header, ...messages] = this.rows();
        return { header, messages, chatMetadata: header.chat_metadata as JsonObject, revision: crypto.createHash('sha256').update(this.version).digest('hex') };
    }
    saveVariables(expectedRevision: string, variables: JsonObject) {
        this.assertCurrent(expectedRevision);
        if (Buffer.byteLength(JSON.stringify(variables)) > 7 * 1024 * 1024) throw new ApiError(422, 'validation', 'Variable document exceeds 7 MiB.');
        const rows = this.rows();
        (rows[0].chat_metadata as JsonObject).variables = variables;
        this.replace(rows, expectedRevision);
        return { variables, revision: this.version };
    }
    reasoningAt(index: number) {
        const row = Number.isNaN(index) ? this.data.at(-1) : this.data[index + 1];
        return String((row?.extra as JsonObject | undefined)?.reasoning ?? '');
    }
    assertCurrent(revision: string) {
        if (revision !== this.version) throw new ApiError(409, 'conflict', 'Temporary chat changed. Read it again before editing.');
    }
    replace(rows: ChatRow[], revision: string) {
        const raw = JSON.stringify(rows);
        if (Buffer.byteLength(raw) > 8 * 1024 * 1024) throw new ApiError(413, 'validation', 'Temporary chat exceeds 8 MiB.');
        const next = JSON.parse(raw) as ChatRow[];
        validateChatSave(next.slice(1), next[0].chat_metadata);
        if (hasCredentialValues(next)) throw new ApiError(400, 'validation', 'Chat drafts cannot contain credentials.');
        this.assertCurrent(revision);
        this.data = next;
        this.version = crypto.randomUUID();
    }
}
export type PreparedNativeBrowserChatMutation = {
    changed: boolean;
    assertCurrent(): void;
    publish(): boolean;
};
type AffectedRows = { ids: ReadonlySet<number> } | { from: number; inserted?: number };
type PreparedChatMutation = PreparedNativeBrowserChatMutation & {
    presentation?: { raw: string; guard: Guard; rows: ChatRow[]; affected: AffectedRows };
};
export type PreparedNativeChatWorldbookBinding = {
    name: string;
    revision: string;
    assertCurrent(): void;
    assertWritable(): void;
    prepare(name: string | null, pendingBook?: string): { publish(): void };
    commit(name: string | null): void;
};

type Guard = {
    session: HeadlessSession;
    selection: HelperSelection;
    identity: RuntimeIdentity;
    temporary?: TemporaryChat;
    temporaryRevision?: string;
    snapshot?: string;
    groupRevision?: string;
    headerPresent?: boolean;
    rawTranscript?: { text: string; revision: string };
};
function sameSelection(a: Guard['selection'], b: Guard['selection']) {
    return a.presetName === b.presetName && a.characterId === b.characterId && a.groupId === b.groupId && a.chatId === b.chatId;
}

function currentIdentity(session: HeadlessSession): RuntimeIdentity {
    const settings = readSettings(session.directories);
    return {
        settings,
        extensionSettings: settings.extension_settings ?? {},
        userName: String(settings.username || 'User'),
        characterAvatar: String(settings.user_avatar || ''),
    };
}

function runtimeSession(guard: Guard): HeadlessSession {
    return { ...guard.session, settings: guard.identity.settings, extensionSettings: guard.identity.extensionSettings, userName: guard.identity.userName, characterAvatar: guard.identity.characterAvatar };
}

function sameIdentity(a: RuntimeIdentity, b: RuntimeIdentity) {
    return a.userName === b.userName && a.characterAvatar === b.characterAvatar;
}

function guardFor(host: NativeChatMutationHost): Guard {
    host.assertActive();
    const session = host.session();
    return { session, selection: { ...host.selection() }, identity: currentIdentity(session), temporary: host.temporaryChat?.() };
}

function recheck(host: NativeChatMutationHost, guard: Guard) {
    host.assertActive();
    const session = host.session();
    if (session.handle !== guard.session.handle || !sameSelection(guard.selection, host.selection()) || guard.temporary !== host.temporaryChat?.()) {
        throw new ApiError(409, 'conflict', 'Tavern Helper host selection changed while the operation was pending.');
    }
    if (!sameIdentity(guard.identity, currentIdentity(session))) {
        throw new ApiError(409, 'conflict', 'The active Persona changed while the operation was pending.');
    }
}


const UNSUPPORTED_RENDERER = 'Native displayed-message rendering is unsupported without a renderer.';
const UNSUPPORTED_SLASH = 'Native slash command execution is unavailable through this adapter.';

function object(value: unknown): value is JsonObject {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clone<T>(value: T): T {
    return structuredClone(value);
}


function selectedChat(host: NativeChatMutationHost, guard: Guard, requireIdle = true) {
    const { characterId, groupId, chatId } = guard.selection;
    if (!chatId || (!characterId && !groupId)) throw new ApiError(409, 'conflict', 'No active chat is selected.');
    if (groupId) {
        const group = readGroupConversation(guard.session, groupId, chatId);
        if (requireIdle) assertChatIdle(guard.session.handle, groupId, chatId, guard.session.directories, 'group');
        return { characterId: groupId, chatId, file: group.file, group };
    }
    if (requireIdle) assertChatIdle(guard.session.handle, characterId!, chatId, guard.session.directories);
    return { characterId: characterId!, chatId, file: resolveChatPath(guard.session, characterId!, chatId), group: undefined };
}

/** Observation does not require an idle writer or fabricate a metadata row. */
function readMessages(guard: Guard, host: NativeHelperHost): readonly ChatRow[] {
    return host.readStagedChatMessages?.() ?? readStoredMessages(guard);
}

function readStoredMessages(guard: Guard) {
    if (guard.temporary) return guard.temporary.rows().slice(1);
    const { characterId, groupId, chatId } = guard.selection;
    if (!chatId) return [];
    if (groupId) return readGroupConversation(guard.session, groupId, chatId).snapshot.messages;
    if (!characterId) throw new ApiError(409, 'conflict', 'No active character chat is selected.');
    return readTranscriptSnapshot(guard.session.directories.chats, resolveChatPath(guard.session, characterId, chatId), true).messages;
}

/** Strict mutation snapshots retain opaque headers and normalize group message indexes only in memory. */
function readDocument(guard: Guard, host: NativeChatMutationHost, preserveRaw = false, requireIdle = true) {
    const selected = selectedChat(host, guard, requireIdle);
    const snapshot = selected.group?.snapshot ?? (preserveRaw ? readTranscriptSnapshot(guard.session.directories.chats, selected.file, true, true) : undefined);
    const rows = snapshot
        ? [snapshot.header ?? { chat_metadata: snapshot.chatMetadata }, ...snapshot.messages] as ChatRow[]
        : localChat(guard.session, selected.characterId, selected.chatId).chat as ChatRow[];
    guard.groupRevision = selected.group?.groupRevision;
    guard.headerPresent = snapshot?.headerPresent;
    if (preserveRaw) guard.rawTranscript = { text: readRawTranscript(selected.file, snapshot!.revision), revision: snapshot!.revision };
    const header = rows[0];
    if (!object(header) || !Object.hasOwn(header, 'chat_metadata') || !object(header.chat_metadata)) {
        throw new ApiError(422, 'storage', 'Chat metadata header is missing or invalid. Existing state has not been changed.');
    }
    if (rows.slice(1).some(row => Object.hasOwn(row, 'chat_metadata'))) {
        throw new ApiError(422, 'storage', 'Chat contains an unexpected metadata row. Existing state has not been changed.');
    }
    if (!preserveRaw) guard.snapshot = JSON.stringify(rows);
    return { ...selected, rows, messages: rows.slice(1) };
}

/** Messages and temporary metadata share a revision. File operations still require selectedChat. */
function messageDocument(guard: Guard, host: NativeChatMutationHost, preserveRaw = false, requireIdle = true) {
    if (!guard.temporary) return readDocument(guard, host, preserveRaw, requireIdle);
    recheck(host, guard);
    const rows = guard.temporary.rows();
    guard.temporaryRevision = guard.temporary.revision;
    return { rows, messages: rows.slice(1), characterId: '', chatId: '', file: undefined, group: undefined };
}

/** Validate the exact bounded bytes against the strict no-follow snapshot before retaining them. */
function readRawTranscript(file: string, revision: string): string {
    let descriptor: number | undefined;
    try {
        descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const before = fs.fstatSync(descriptor, { bigint: true });
        if (!before.isFile() || before.size > BigInt(8 * 1024 * 1024)) throw new ApiError(422, 'storage', 'Chat transcript is invalid or oversized.');
        const bytes = Buffer.alloc(Number(before.size) + 1);
        let length = 0;
        while (length < bytes.length) {
            const count = fs.readSync(descriptor, bytes, length, bytes.length - length, null);
            if (!count) break;
            length += count;
        }
        const after = fs.fstatSync(descriptor, { bigint: true }), current = fs.lstatSync(file, { bigint: true });
        if (length !== Number(before.size) || current.isSymbolicLink()
            || (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const).some(key => before[key] !== after[key] || after[key] !== current[key])
            || crypto.createHash('sha256').update(bytes.subarray(0, length)).digest('hex') !== revision) {
            throw new ApiError(409, 'conflict', 'Chat changed while reading its raw transcript. Reload before saving.');
        }
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(422, 'storage', 'Chat raw transcript could not be read safely.');
    } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
    }
}

function assertDocumentCurrent(host: NativeChatMutationHost, guard: Guard, requireIdle = true) {
    recheck(host, guard);
    if (guard.temporary) {
        guard.temporary.assertCurrent(guard.temporaryRevision!);
        return;
    }
    const selected = selectedChat(host, guard, requireIdle);
    const snapshot = selected.group?.snapshot ?? (guard.rawTranscript ? readTranscriptSnapshot(guard.session.directories.chats, selected.file, true, true) : undefined);
    if (guard.rawTranscript && snapshot!.revision !== guard.rawTranscript.revision) {
        throw new ApiError(409, 'conflict', 'Chat raw transcript changed while the native operation was pending. Reload before saving.');
    }
    if (guard.groupRevision !== selected.group?.groupRevision || guard.headerPresent !== snapshot?.headerPresent) {
        throw new ApiError(409, 'conflict', 'Group descriptor or chat metadata changed while the native operation was pending. Reload before saving.');
    }
    if (!guard.rawTranscript) {
        const current = snapshot
            ? [snapshot.header ?? { chat_metadata: snapshot.chatMetadata }, ...snapshot.messages]
            : localChat(guard.session, selected.characterId, selected.chatId).chat;
        if (guard.snapshot !== JSON.stringify(current)) {
            throw new ApiError(409, 'conflict', 'Chat changed while the native operation was pending. Reload before saving.');
        }
    }
    return selected;
}

function serializeChatRow(row: ChatRow): string {
    try { return JSON.stringify(row); }
    catch { throw new ApiError(400, 'validation', 'Chat publication must contain serializable JSON. Existing state has not been changed.'); }
}

function prepareDocumentPublication(host: NativeChatMutationHost, guard: Guard, rows: ChatRow[], rawRows?: Array<{ messageId: number; message: ChatRow }>, preserveHeaderless = false, removed?: ReadonlySet<number>) {
    const selected = assertDocumentCurrent(host, guard);
    if (!selected) {
        const temporary = guard.temporary!;
        const revision = guard.temporaryRevision!;
        return { raw: '', publish() {
            recheck(host, guard);
            temporary.replace(rows, revision);
            guard.temporaryRevision = temporary.revision;
        } };
    }
    const includeHeader = preserveHeaderless && guard.headerPresent === false ? false : !selected.group || guard.headerPresent || Object.keys(rows[0].chat_metadata as JsonObject).length > 0;
    let raw: string;
    if (rawRows) {
        if (!guard.rawTranscript) throw new ApiError(409, 'conflict', 'Raw row publication requires an exact transcript snapshot.');
        let row = 0;
        const replacements = new Map<number, ChatRow>();
        for (const { messageId, message } of rawRows) replacements.set(messageId + (guard.headerPresent ? 1 : 0), message);
        raw = guard.rawTranscript.text.replace(/[^\n]+\n?/g, (line, offset) => {
            if (!line.trim()) return line;
            if (removed?.has(row - (guard.headerPresent ? 1 : 0))) {
                row++;
                return offset === 0 && line.startsWith('\ufeff') ? '\ufeff' : '';
            }
            const message = replacements.get(row++);
            if (!message) return line;
            return (line.startsWith('\ufeff') ? '\ufeff' : '') + serializeChatRow(message) + (line.endsWith('\r\n') ? '\r\n' : line.endsWith('\n') ? '\n' : line.endsWith('\r') ? '\r' : '');
        });
        if (!guard.headerPresent && includeHeader) {
            const bom = raw.startsWith('\ufeff');
            raw = (bom ? '\ufeff' : '') + serializeChatRow(rows[0]) + '\n' + (bom ? raw.slice(1) : raw);
        }
    } else {
        raw = (includeHeader ? rows : rows.slice(1)).map(serializeChatRow).join('\n');
    }
    if (Buffer.byteLength(raw) > 8 * 1024 * 1024) throw new ApiError(413, 'validation', 'Chat publication exceeds 8 MiB. No data was truncated.');
    const publish = () => {
        // Keep writeChat's owner, atomic-replacement and fsync policy without serializing twice.
        if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
        assertDocumentCurrent(host, guard);
        syncDirectory(path.dirname(path.dirname(selected.file)));
        writeFileAtomicSync(selected.file, raw, { encoding: 'utf8', mode: 0o600, fsync: true });
        syncDirectory(path.dirname(selected.file));
    };
    return { raw, publish() {
        if (host.publishNativeEffect) host.publishNativeEffect(publish);
        else publish();
        if (selected.group) guard.headerPresent = includeHeader;
    } };
}

function writeDocument(host: NativeChatMutationHost, guard: Guard, rows: ChatRow[], rawRows?: Array<{ messageId: number; message: ChatRow }>, preserveHeaderless = false) {
    const prepared = prepareDocumentPublication(host, guard, rows, rawRows, preserveHeaderless);
    prepared.publish();
    return prepared.raw;
}

function lastMessageIndex(messages: readonly ChatRow[], filter?: (message: ChatRow) => boolean) {
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        const swipes = message.swipes as { length: number } | undefined;
        if (swipes && (message.swipe_id as number) >= swipes.length) continue;
        if (!filter || filter(message)) return index;
    }
    return null;
}

// A missing group chat file can still be reserved by another descriptor. Creating
// it would silently attach this transcript to that group as well.
function reservedGroupChats(session: HeadlessSession) {
    const reserved = new Set<string>();
    for (const entry of fs.readdirSync(session.directories.groups, { withFileTypes: true })) {
        if (!entry.name.endsWith('.json')) continue;
        const { group } = getGroupSync(session, path.parse(entry.name).name);
        for (const id of group.chats) reserved.add(id);
    }
    return reserved;
}

type ChatFork = 'Checkpoint' | 'Branch';

function checkpointName(chatId: string, directory: string, kind: ChatFork, reserved?: Set<string>): string {
    const base = kind === 'Branch'
        ? chatId.replace(/ - Branch #\d+$/, '').replace(/^Branch #\d+ - /, '')
        : chatId.replace(/ - Checkpoint #\d+$/, '').replace(/^Checkpoint #\d+ - /, '');
    for (let i = 1; i <= 1000; i++) {
        const name = requireSafeId(`${base} - ${kind} #${i}`, 'chatId');
        if (!reserved?.has(name) && !fs.lstatSync(path.join(directory, `${name}.jsonl`), { throwIfNoEntry: false })) return name;
    }
    throw new ApiError(409, 'conflict', `No unused ${kind.toLowerCase()} name was found.`);
}

/** Prepare the destination before the serialized commit. Never remove the source until reload succeeds. */
export async function prepareSourceChatTransition(session: HeadlessSession, selection: HelperSelection, mode: 'new' | 'replace' | 'delete', assertActive: () => void) {
    const { characterId, groupId, chatId: previous } = selection;
    if ((!characterId && !groupId) || (mode === 'delete' && !previous)) return;
    const card = characterId ? readCharacterSync(session, characterId) : undefined;
    const group = groupId ? getGroupSync(session, groupId) : undefined;
    const conflict = () => new ApiError(409, 'conflict', 'The chat owner, selection or transcript changed. Inspect saved chats before continuing.');
    const oldRevision = (id: string) => groupId ? readGroupConversation(session, groupId, id, false).snapshot.revision
        : readCharacterChatSnapshot(session, characterId!, id).revision;
    const original = mode !== 'new' && previous ? oldRevision(previous) : undefined;
    let successor: string | undefined;
    if (mode === 'delete' && previous) {
        if (group) {
            successor = group.group.chats.filter((id: string) => id !== previous).at(-1);
        } else if (card && characterId) {
            const files = await listChats(session, characterId);
            assertActive();
            if (!files.some(file => file.id === previous)) throw conflict();
            const others = files.filter(file => file.id !== previous);
            const history = readNativeHelperCharacterBriefs(session, characterId, card, others);
            let newest = -Infinity;
            for (const brief of history) {
                const date = brief.last_mes;
                const iso = typeof date === 'number' || (typeof date === 'string' && date.length <= 1024) ? parseTimestamp(date) : undefined;
                const time = iso ? Date.parse(iso) : NaN;
                if (!successor || time > newest) {
                    successor = requireSafeId(brief.file_id, 'chatId');
                    if (Number.isFinite(time)) newest = time;
                }
            }
        }
    }
    const chatId = successor ?? requireSafeId((card ? card.name + ' - ' : '') + humanizedDateTime(), 'chatId');
    if (previous && chatId.toLowerCase() === previous.toLowerCase()) throw conflict();
    const checkOriginal = () => {
        if (previous && original && oldRevision(previous) !== original) throw conflict();
    };
    return { chatId, conflict,
        async stage(check: () => void, nativeContext: Record<string, any> = {}) {
            check();
            checkOriginal();
            if (group && groupId) {
                if (successor) {
                    try { readGroupConversation(session, groupId, successor, false); }
                    catch (error) { if (!(error instanceof ApiError && error.code === 'not_found')) throw error; }
                }
                return (begin?: () => void) => {
                    check();
                    checkOriginal();
                    if (getGroupSync(session, groupId).revision !== group.revision) throw conflict();
                    if (mode === 'delete' && previous) assertExclusiveGroupChat(session, group, previous);
                    begin?.();
                    const ownerRevision = successor
                        ? saveGroup(session, { groupId, create: false, expectedRevision: group.revision,
                            group: { ...group.group, chat_id: successor, date_last_chat: Date.now() } }).revision
                        : reserveGroupChat(session, groupId, chatId, group.revision, true).revision;
                    return { ownerRevision, createdRevision: undefined };
                };
            }
            if (!card || !characterId) throw conflict();
            const beforePublish = () => {
                check();
                if (readCharacterSync(session, characterId).revision !== card.revision) throw conflict();
            };
            beforePublish();
            const publish = prepareCharacterSave(session, { characterId, create: false, expectedRevision: card.revision,
                card: { ...card.raw, chat: chatId }, assertActive: beforePublish });
            const create = successor ? undefined : await prepareMacroChat(session, card.data, characterId, chatId, undefined, nativeContext, listExtensions(session));
            return (begin?: () => void) => {
                beforePublish();
                checkOriginal();
                if (successor) readCharacterChatSnapshot(session, characterId, successor);
                begin?.();
                create?.();
                return { ownerRevision: publish().revision, createdRevision: create ? oldRevision(chatId) : undefined };
            };
        },
        async removePrevious(ownerRevision: string) {
            if (!original || !previous) return ownerRevision;
            // A listener may have removed the replacement or edited the old transcript during reload.
            oldRevision(chatId);
            checkOriginal();
            if (groupId) return (await deleteGroupChat(session, groupId, previous, ownerRevision)).revision;
            if (readCharacterSync(session, characterId!).revision !== ownerRevision || !deleteChat(session, characterId!, previous)) throw conflict();
            return ownerRevision;
        },
    };
}

/** Capture both revisions before waiting for the host's serialized navigation slot. */
export function prepareSourceChatRename(session: HeadlessSession, selection: HelperSelection, name: string, oldFileName = selection.chatId) {
    const { characterId, groupId } = selection;
    if (!characterId && !groupId) throw new ApiError(409, 'conflict', 'Select a character or group before renaming a chat.');
    if (!oldFileName || !name || oldFileName.localeCompare(name.trim(), undefined, { sensitivity: 'base' }) === 0) return;
    const previous = requireSafeId(oldFileName, 'chatId');
    const next = requireSafeId(name.trim(), 'chatId');
    const revision = () => groupId ? readGroupConversation(session, groupId, previous, false).snapshot.revision
        : readCharacterChatSnapshot(session, characterId!, previous).revision;
    const transcript = revision();
    const owner = groupId ? getGroupSync(session, groupId).revision : readCharacterSync(session, characterId!).revision;
    return { previous, next, commit(assertActive: () => void) {
        assertActive();
        if (revision() !== transcript) throw new ApiError(409, 'conflict', 'The transcript changed before rename.');
        if (groupId) {
            renameGroupChat(session, groupId, previous, next, owner);
        } else if (characterId) {
            assertChatIdle(session.handle, characterId, previous, session.directories);
            assertChatIdle(session.handle, characterId, next, session.directories);
            const card = readCharacterSync(session, characterId);
            if (card.revision !== owner) throw new ApiError(409, 'conflict', 'The character changed before rename.');
            const publish = (card.raw.chat ?? selection.chatId) === previous ? prepareCharacterSave(session, { characterId, create: false, expectedRevision: owner,
                card: { ...card.raw, chat: next }, assertActive }) : undefined;
            renameChat(session, characterId, previous, next);
            try { publish?.(); }
            catch (error) {
                try { renameChat(session, characterId, next, previous); }
                catch { throw new ApiError(500, 'unknown', 'Chat rename rollback is unconfirmed. Inspect both names and the card before continuing.'); }
                throw error;
            }
        }
    } };
}

/** Copy the prefix before replacing the link. The child never points to itself. */
export async function createNativeSlashCheckpoint(host: NativeHelperHost, at: unknown, input: unknown, kind: ChatFork = 'Checkpoint'): Promise<string> {
    const guard = guardFor(host);
    const { session, selection } = guard;
    if (!selection.chatId || !(selection.groupId || selection.characterId)) {
        host.diagnostic(`No chat selected (Create ${kind}).`);
        return '';
    }
    const { rows, messages, group, characterId, chatId, file } = readDocument(guard, host, true, false);
    if (!group && !guard.headerPresent) throw new ApiError(422, 'storage', 'Chat snapshot metadata header is missing.');
    const messageId = Number(at ?? lastMessageIndex(messages));
    const message = messages[messageId];
    if (!message || typeof input !== 'string') {
        host.diagnostic(Number.isNaN(messageId) ? `Invalid message ID was provided (Create ${kind}).`
            : !message ? `Message for id ${messageId} not found (Create ${kind}).` : 'Checkpoint name must be a string or empty.');
        return '';
    }
    if (message.extra != null && !object(message.extra)) throw new ApiError(422, 'storage', 'Cannot save a checkpoint link into malformed message metadata.');
    const directory = path.dirname(file);
    const name = input === '' ? checkpointName(chatId, directory, kind, group ? reservedGroupChats(session) : undefined) : requireSafeId(input, 'chatId');
    const destination = path.join(directory, `${name}.jsonl`);
    const header = { user_name: 'unused', character_name: 'unused', chat_metadata: { ...rows[0].chat_metadata as JsonObject, main_chat: chatId, integrity: crypto.randomUUID() } };
    const childRows = rows.slice(0, messageId + 2);
    childRows[0] = header;
    const child = childRows.map(serializeChatRow).join('\n');
    if (Buffer.byteLength(child) > 8 * 1024 * 1024) throw new ApiError(413, 'validation', `${kind} exceeds 8 MiB. No data was truncated.`);
    const extra = (message.extra ?? {}) as JsonObject;
    if (kind === 'Branch') {
        if (extra.branches !== undefined && !Array.isArray(extra.branches)) throw new ApiError(422, 'storage', 'Invalid branch list on the selected message.');
        const branches = (extra.branches ?? []) as unknown[];
        branches.push(name);
        extra.branches = branches;
    } else extra.bookmark_link = name;
    message.extra = extra;
    // The observer wraps the whole operation once, not the final parent write separately.
    const parent = prepareDocumentPublication({ ...host, publishNativeEffect: undefined }, guard, rows, [{ messageId, message }], true);
    const publish = () => {
        if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
        assertDocumentCurrent(host, guard);
        assertChatIdle(session.handle, characterId, name, session.directories, group ? 'group' : 'character');
        if (group) {
            assertCharacterIdle(session.handle, characterId, session.directories, 'group');
            if (group.group.chats.length >= 256) throw new ApiError(400, 'validation', 'Group has too many chats.');
            if (reservedGroupChats(session).has(name)) throw new ApiError(409, 'conflict', `${kind} name is already attached to a group.`);
        }
        let descriptor: number;
        try { descriptor = fs.openSync(destination, 'wx', 0o600); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ApiError(409, 'conflict', `${kind} chat already exists.`);
            throw new ApiError(422, 'storage', `Could not reserve the ${kind.toLowerCase()} file.`);
        }
        let created: fs.Stats | undefined;
        try {
            try {
                created = fs.fstatSync(descriptor);
                fs.writeFileSync(descriptor, child);
                fs.fsyncSync(descriptor);
            } finally { fs.closeSync(descriptor); }
            syncDirectory(directory);
            if (group) {
                assertDocumentCurrent(host, guard);
                guard.groupRevision = saveGroup(session, { groupId: characterId, create: false, expectedRevision: group.groupRevision,
                    group: { ...group.group, chats: [...group.group.chats, name] } }).revision;
            }
        } catch (error) {
            // Never remove a file replaced by another writer or a child whose
            // descriptor may have committed despite the reported failure.
            try {
                const current = fs.lstatSync(destination, { throwIfNoEntry: false });
                if (current) {
                    if (!created || current.dev !== created.dev || current.ino !== created.ino || (group && reservedGroupChats(session).has(name))) throw error;
                    fs.unlinkSync(destination);
                    syncDirectory(directory);
                }
            } catch {
                throw new ApiError(500, 'unknown', `${kind} ${name} may remain on disk. Inspect it before continuing.`, { details: { requiresReview: true } });
            }
            if (error instanceof ApiError) throw error;
            throw new ApiError(422, 'storage', `${kind} publication failed. The new file was removed.`);
        }
        // A failed atomic replace or fsync may already have made the link visible.
        // Never remove its target or replay the operation in that case.
        try {
            if (group) syncDirectory(session.directories.groups);
            parent.publish();
        } catch { throw new ApiError(500, 'unknown', `${kind} ${name} was created but its parent link is unconfirmed. Inspect both chats before continuing.`, { details: { requiresReview: true } }); }
    };
    if (kind === 'Branch') {
        if (!host.openSlashCheckpoint) throw new ApiError(422, 'unsupported', 'Branch creation requires native chat navigation.');
        return await host.openSlashCheckpoint(name, host.assertActive, publish) ? name : '';
    }
    if (host.publishSlashCheckpoint) await host.publishSlashCheckpoint(publish);
    else if (host.publishNativeEffect) host.publishNativeEffect(publish);
    else publish();
    return name;
}

/** Read the current conversation binding without requiring an idle writer or creating a header. */
export function readNativeChatWorldbook(host: NativeHelperHost): string {
    const guard = guardFor(host), { groupId, characterId, chatId } = guard.selection;
    if (!chatId || (!groupId && !characterId)) throw new ApiError(409, 'conflict', 'No active chat is selected.');
    const snapshot = groupId
        ? readGroupConversation(guard.session, groupId, chatId).snapshot
        : readTranscriptSnapshot(guard.session.directories.chats, resolveChatPath(guard.session, characterId!, chatId));
    const name = snapshot.chatMetadata.world_info ?? '';
    if (typeof name !== 'string') throw new ApiError(422, 'storage', 'Chat World Info binding is invalid.');
    recheck(host, guard);
    return name;
}

/** Capture the exact target before book creation; commit replaces only its metadata header. */
export function prepareNativeChatWorldbookBinding(host: NativeChatMutationHost, readOnly = false): PreparedNativeChatWorldbookBinding {
    const guard = guardFor(host), document = messageDocument(guard, host, true, !readOnly);
    const name = (document.rows[0].chat_metadata as JsonObject).world_info ?? '';
    if (typeof name !== 'string') throw new ApiError(422, 'storage', 'Chat World Info binding is invalid.');
    const revision = crypto.createHash('sha256').update(JSON.stringify([guard.temporaryRevision ?? guard.rawTranscript!.revision, guard.groupRevision ?? null, guard.selection, guard.identity.userName, guard.identity.characterAvatar])).digest('hex');
    const assertCurrent = () => { assertDocumentCurrent(host, guard, !readOnly); };
    const prepare = (name: string | null, pendingBook?: string) => {
        if (name !== null && typeof name !== 'string') throw new ApiError(400, 'validation', 'Chat World Info name must be a string or null to clear the binding.');
        if (name !== null && name !== pendingBook) getWorldBook(guard.session, name);
        const rows = structuredClone(document.rows), metadata = rows[0].chat_metadata as JsonObject;
        if (name === null) delete metadata.world_info;
        else metadata.world_info = name;
        const publication = prepareDocumentPublication(host, guard, rows, [{ messageId: -1, message: rows[0] }]);
        return { publish: publication.publish };
    };
    return { name, revision, assertCurrent, assertWritable() { assertDocumentCurrent(host, guard); }, prepare, commit(name: string | null): void {
        prepare(name).publish();
    } };
}

/** Quick Reply links share the strict selected-chat snapshot and native publication boundary. */
export function prepareNativeChatQuickReplyBinding(host: NativeChatMutationHost) {
    const guard = guardFor(host), document = readDocument(guard, host, true);
    return {
        configuration: (document.rows[0].chat_metadata as JsonObject).quickReply,
        assertCurrent() { assertDocumentCurrent(host, guard); },
        commit(configuration: JsonObject): void {
            const header = { ...document.rows[0], chat_metadata: { ...(document.rows[0].chat_metadata as JsonObject), quickReply: configuration } };
            prepareDocumentPublication(host, guard, [header], [{ messageId: -1, message: header }]).publish();
        },
    };
}

/** Preserve every raw transcript row when changing only chat metadata. */
export function prepareNativeChatMetadataBinding(host: NativeChatMutationHost, readOnly = false) {
    const guard = guardFor(host), document = messageDocument(guard, host, true, !readOnly);
    return {
        metadata: clone(document.rows[0].chat_metadata as JsonObject),
        scanningChat() {
            const chat: string[] = [];
            for (const message of document.messages) if (!message.is_system) chat.push(String(message.mes ?? ''));
            return chat;
        },
        assertCurrent() { assertDocumentCurrent(host, guard, !readOnly); },
        commit(metadata: JsonObject): void {
            const header = { ...document.rows[0], chat_metadata: metadata };
            document.rows[0] = header;
            prepareDocumentPublication(host, guard, document.rows, [{ messageId: -1, message: header }]).publish();
        },
    };
}

async function messageMacroContext(host: NativeChatMutationHost, guard: Guard, characterId: string) {
    if (guard.temporary) return { character: { name: 'Assistant' }, options: {}, name: 'Assistant' };
    if (guard.selection.groupId) {
        const context = readHelperMacroConversation(guard.session, guard.selection);
        assertDocumentCurrent(host, guard);
        return { character: context.character, options: context.options, name: '' };
    }
    const character = await readCharacter(guard.session, characterId);
    recheck(host, guard);
    return { character: character.data, options: { characterId, chatId: guard.selection.chatId }, name: character.name };
}

type SlashMessageHost = NativeHelperHost & {
    /** Browser writes stage worker variable effects under one reviewed CAS. */
    stageMessageVariables?(effects: { globalDirty: boolean; localDirty: boolean; globals: JsonObject; metadata: JsonObject; originalGlobalDigest: string }): void;
    flushMessagePreparation?(): Promise<void>;
    publishManualMessage?(index: number, redraw: boolean, message: JsonObject, publish: () => void): Promise<void>;
    manualAttachments?: { files?: unknown[]; media?: unknown[]; media_index?: number; inline_image?: boolean };
};

function persistPreparationEffects(host: SlashMessageHost, guard: Guard, session: HeadlessSession, document: ReturnType<typeof messageDocument>, effects: any) {
    if (host.stageMessageVariables) return host.stageMessageVariables(effects);
    if (!document.group && !guard.temporary) persistMacroEffects(session, document.file, document.rows, effects);
    else {
        persistMacroEffects(session, null, document.rows, { ...effects, localDirty: false, metadata: effects.localDirty ? effects.metadata : document.rows[0].chat_metadata });
        if (effects.localDirty) writeDocument(host, guard, document.rows);
    }
}

export function getNativeTokenCounterText(host: NativeHelperHost): string {
    const parts: string[] = [];
    for (const row of readMessages(guardFor(host), host)) {
        if (row.mes && !row.is_system) parts.push(String(row.mes));
    }
    return parts.join(' ');
}

/** /messages reads source rows directly; the Helper DTO intentionally normalizes them. */
export function getNativeSlashMessages(host: NativeHelperHost, input: string, includeNames: boolean, includeHidden: boolean, role: unknown): string {
    const parts = input.split('-', 2);
    const start = Number.parseInt(parts[0], 10), end = Number.parseInt(parts[1] ?? parts[0], 10);
    if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start > end) return '';
    const guard = guardFor(host);
    const messages = readMessages(guard, host);
    if (end >= messages.length) return '';
    if (role && !['system', 'assistant', 'user'].includes(String(role))) throw Error(`Invalid role provided. Expected one of: system, assistant, user. Got: ${String(role)}`);
    const output: unknown[] = [];
    for (let index = start; index <= end; index++) {
        const message = messages[index];
        const narrator = object(message.extra) && message.extra.type === 'narrator';
        if (role === 'system' && (!narrator || message.is_user)) continue;
        if (role === 'assistant' && (narrator || message.is_user)) continue;
        if (role === 'user' && (narrator || !message.is_user)) continue;
        if (!includeHidden && message.is_system) continue;
        output.push(includeNames ? `${message.name}: ${message.mes}` : message.mes);
    }
    return output.join('\n\n');
}

/** Source /reasoning-set changes message-level reasoning, never swipe metadata. */
export async function setNativeSlashReasoning(host: NativeHelperHost, at: unknown, value: unknown,
    live?: (index: number, value: string, publish: () => void) => Promise<void>,
): Promise<string> {
    const guard = guardFor(host);
    const document = messageDocument(guard, host, !!live);
    const target = Number(at);
    const index = Number.isNaN(target) ? document.messages.length - 1 : target;
    const message = document.messages[index];
    if (!message) return '';
    if (!message.extra || typeof message.extra !== 'object' || Array.isArray(message.extra)) message.extra = {};
    const extra = message.extra as JsonObject;
    const reasoning = String(value ?? '');
    extra.reasoning = reasoning;
    extra.reasoning_type = 'manual';
    if (live) {
        const prepared = prepareDocumentPublication(host, guard, document.rows, [{ messageId: index, message }], true);
        await live(index, reasoning, prepared.publish);
    } else await refreshSlashMutation(host, guard, writeDocument(host, guard, document.rows));
    return reasoning;
}

/** Private browser-only raw row publication after the local source IMAGE_SWIPED callback. */
export function publishNativeBrowserMediaNavigation(host: NativeHelperHost, messageId: number, message: JsonObject): string {
    if (!Number.isSafeInteger(messageId) || messageId < 0) throw new ApiError(400, 'validation', 'Media messageId must be a nonnegative safe integer.');
    const extra = message.extra;
    if (Object.hasOwn(message, 'chat_metadata') || typeof message.mes !== 'string' || !object(extra)
        || !Array.isArray(extra.media) || !extra.media.length || extra.media.some(item => !object(item) || typeof item.url !== 'string')
        || !Number.isSafeInteger(extra.media_index) || (extra.media_index as number) < 0 || (extra.media_index as number) >= extra.media.length) {
        throw new ApiError(400, 'validation', 'Media navigation requires a complete message with valid extra.media and an in-range integer media_index.');
    }
    const guard = guardFor(host), document = readDocument(guard, host, true);
    if (messageId >= document.messages.length) throw new ApiError(400, 'validation', 'Media messageId is outside the selected chat.');
    if (!isDeepStrictEqual(document.messages[messageId], message)) {
        document.rows[messageId + 1] = message;
        writeDocument(host, guard, document.rows, [{ messageId, message }]);
    } else recheck(host, guard);
    return String(extra.media_index);
}

/** Source display switching changes only the selected raw row's display preference, without events. */
export function publishNativeBrowserMediaDisplay(host: NativeHelperHost, messageId: number, display: 'gallery' | 'list'): string {
    if (!Number.isSafeInteger(messageId) || messageId < 0) throw new ApiError(400, 'validation', 'Media messageId must be a nonnegative safe integer.');
    if (display !== 'gallery' && display !== 'list') throw new ApiError(400, 'validation', 'Media display must be gallery or list.');
    const guard = guardFor(host), document = readDocument(guard, host, true);
    if (messageId >= document.messages.length) throw new ApiError(400, 'validation', 'Media messageId is outside the selected chat.');
    const message = document.messages[messageId];
    if (Array.isArray(message.extra)) throw new ApiError(400, 'validation', 'Media display requires an object extra container, not an array.');
    if (message.extra && typeof message.extra === 'object' && (message.extra as JsonObject).media_display === display) {
        recheck(host, guard);
        return display;
    }
    if (!message.extra || typeof message.extra !== 'object') message.extra = {};
    (message.extra as JsonObject).media_display = display;
    writeDocument(host, guard, document.rows, [{ messageId, message }]);
    return display;
}

/** Source image caption editing changes only the selected raw media entry's title text. */
export function publishNativeBrowserMediaCaption(host: NativeHelperHost, messageId: number, mediaIndex: number, caption: string): string {
    if (!Number.isSafeInteger(messageId) || messageId < 0) throw new ApiError(400, 'validation', 'Media caption messageId must be a nonnegative safe integer.');
    if (!Number.isSafeInteger(mediaIndex) || mediaIndex < 0) throw new ApiError(400, 'validation', 'Media caption mediaIndex must be a nonnegative safe integer.');
    if (typeof caption !== 'string' || Buffer.byteLength(caption, 'utf8') > 4096) throw new ApiError(400, 'validation', 'Media caption must be bounded UTF-8 text.');
    const guard = guardFor(host), document = readDocument(guard, host, true);
    if (messageId >= document.messages.length) throw new ApiError(400, 'validation', 'Media caption messageId is outside the selected chat.');
    const message = document.messages[messageId];
    const extra = message.extra;

    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) throw new ApiError(400, 'validation', 'Media caption requires an object extra container.');
    const media = (extra as JsonObject).media;
    if (!Array.isArray(media) || mediaIndex >= media.length) throw new ApiError(400, 'validation', 'Media caption mediaIndex is outside extra.media.');
    const selected = media[mediaIndex];
    if (!selected || typeof selected !== 'object' || Array.isArray(selected)) throw new ApiError(400, 'validation', 'Media caption requires an object media entry.');
    if ((selected as JsonObject).title === caption) {
        recheck(host, guard);
        return caption;
    }
    (selected as JsonObject).title = caption;
    writeDocument(host, guard, document.rows, [{ messageId, message }]);
    return caption;
}

/** Source-selected canonical ids only; retain every unrelated raw row and message field. */
export function publishNativeBrowserMessageVisibility(host: NativeHelperHost, messageIds: number[], hidden: boolean): string {
    if (!Array.isArray(messageIds) || messageIds.length > 500) throw new ApiError(400, 'validation', 'Visibility messageIds must contain at most 500 strictly increasing nonnegative safe integers.');
    for (let index = 0; index < messageIds.length; index++) {
        const id = messageIds[index];
        if (!Number.isSafeInteger(id) || id < 0 || index > 0 && id <= messageIds[index - 1]) throw new ApiError(400, 'validation', 'Visibility messageIds must contain at most 500 strictly increasing nonnegative safe integers.');
    }
    if (typeof hidden !== 'boolean') throw new ApiError(400, 'validation', 'Visibility hidden must be a boolean.');
    const guard = guardFor(host), document = readDocument(guard, host, true);
    if (messageIds.some(id => id >= document.messages.length)) throw new ApiError(400, 'validation', 'Visibility messageId is outside the selected chat.');
    const changed: Array<{ messageId: number; message: ChatRow }> = [];
    for (const messageId of messageIds) {
        const message = document.messages[messageId];
        if (message.is_system === hidden) continue;
        message.is_system = hidden;
        changed.push({ messageId, message });
    }
    if (changed.length) writeDocument(host, guard, document.rows, changed, true);
    else assertDocumentCurrent(host, guard);
    return '';
}
export type NativeBrowserMessageMediaPublication = { messageId: number; message: Record<string, unknown>; result: { remaining: number } };
function plainWritableProperty(value: JsonObject, key: string): boolean {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return !!descriptor?.enumerable && descriptor.configurable === true && descriptor.writable === true;
}
// Upstream public/script.js: ensureMessageMediaIsArray. Unlink operates on a
// projection; context calls keep existing arrays live until image deduplication.
function migrateMessageExtra(extra: JsonObject, source = extra) {
    const array = (key: 'media' | 'files'): unknown[] => {
        const values = extra[key];
        if (!Array.isArray(values)) {
            const created: unknown[] = [];
            extra[key] = created;
            return created;
        }
        if (extra !== source && values === source[key]) {
            const copy = values.slice();
            extra[key] = copy;
            return copy;
        }
        return values;
    };
    if (plainWritableProperty(source, 'file')) {
        const files = array('files'), file = extra.file;
        delete extra.file;
        if (file) files.push(file);
    }
    if (Array.isArray(extra.image_swipes)) {
        const media = array('media');
        for (const url of extra.image_swipes) {
            if (url && typeof url === 'string') {
                extra.media_display = 'gallery';
                media.push({ type: 'image', url });
            }
        }
        delete extra.image_swipes;
    }
    if (plainWritableProperty(source, 'image')) {
        const media = array('media') as JsonObject[], image = extra.image;
        delete extra.image;
        if (image && typeof image === 'string') media.push({ type: 'image', url: image });
        if (extra.media_display === 'gallery') {
            const selected = media.findIndex(item => item.url === image);
            if (selected !== -1) extra.media_index = selected;
        }
        // Selection precedes URL-only deduplication, even when the index becomes stale.
        const seen = new Set<unknown>();
        extra.media = media.filter(item => {
            const url = item.url;
            if (seen.has(url) || Number.isNaN(url)) return false;
            seen.add(url);
            return true;
        });
    }
    if (plainWritableProperty(source, 'video')) {
        const media = array('media'), video = extra.video;
        delete extra.video;
        if (video && typeof video === 'string') media.push({ type: 'video', url: video });
    }
}

function wrapLegacyMedia(extra: JsonObject, internal: WeakMap<object, string[]>, host: NativeHelperHost) {
    for (const key of ['file', 'image', 'video']) {
        if (Object.getOwnPropertyDescriptor(extra, key)?.get) continue;
        Object.defineProperty(extra, key, {
            get(this: JsonObject) {
                const items = key === 'file' ? this.files : this.media;
                if (!Array.isArray(items)) return undefined;
                if (key === 'file') return items[0];
                for (let i = 0; i < items.length; i++) {
                    if (i in items && items[i].type === key) return items[i].url;
                }
                return undefined;
            },
            // Source ignores ambiguous writes; callers edit media or files instead.
            set() { host.diagnostic('Ignored assignment to legacy extra.' + key + '; edit extra.' + (key === 'file' ? 'files' : 'media') + ' instead.'); },
            enumerable: false, configurable: false,
        });
        const keys = internal.get(extra);
        if (keys) keys.push(key);
        else internal.set(extra, [key]);
    }
}

/** Project upstream legacy media normalization and deletion without mutating any input path. */
export function projectNativeBrowserMessageMediaUnlink(message: Record<string, unknown>, mediaIndex: number, all: boolean): { message: Record<string, unknown>; remaining: number } {
    if (!object(message) || Object.hasOwn(message, 'chat_metadata') || !object(message.extra)) throw new ApiError(400, 'validation', 'Media unlink requires a message with source media metadata.');
    if (!Number.isSafeInteger(mediaIndex) || mediaIndex < 0) throw new ApiError(400, 'validation', 'Media unlink mediaIndex must be a nonnegative safe integer.');
    if (typeof all !== 'boolean') throw new ApiError(400, 'validation', 'Media unlink all must be a boolean.');

    const sourceExtra = message.extra as JsonObject, extra: JsonObject = { ...sourceExtra };
    migrateMessageExtra(extra, sourceExtra);
    const media = extra.media;

    if (!Array.isArray(media) || mediaIndex >= media.length) throw new ApiError(400, 'validation', 'Media unlink index is outside the message media.');
    const next = media === sourceExtra.media ? media.slice() : media;
    extra.media = next;
    next.splice(mediaIndex, 1);
    if (extra.media_index === mediaIndex) {
        const sourceIndex = mediaIndex > 0 ? mediaIndex - 1 : 0;
        extra.media_index = Math.min(Math.max(sourceIndex, 0), next.length - 1);
    }
    if (all) {
        delete extra.media;
        delete extra.inline_image;
        delete extra.title;
        delete extra.append_title;
    }
    const projected = { ...message, extra };
    return { message: projected, remaining: all ? 0 : next.length };
}
/** Publishes only canonical message metadata; media URLs are never opened, unlinked, or emitted. */
export function publishNativeBrowserMessageMediaUnlink(host: NativeHelperHost, messageId: number, mediaIndex: number, all: boolean, checkpoint?: (intent: BrowserExecutionNativeIntent) => void): NativeBrowserMessageMediaPublication {
    if (!Number.isSafeInteger(messageId) || messageId < 0) throw new ApiError(400, 'validation', 'Media unlink messageId must be a nonnegative safe integer.');
    if (!Number.isSafeInteger(mediaIndex) || mediaIndex < 0) throw new ApiError(400, 'validation', 'Media unlink mediaIndex must be a nonnegative safe integer.');
    if (typeof all !== 'boolean') throw new ApiError(400, 'validation', 'Media unlink all must be a boolean.');
    const guard = guardFor(host), document = readDocument(guard, host, true);
    if (messageId >= document.messages.length) throw new ApiError(400, 'validation', 'Media unlink messageId is outside the selected chat.');
    const projection = projectNativeBrowserMessageMediaUnlink(document.messages[messageId], mediaIndex, all);
    const intent: BrowserExecutionNativeIntent = { kind: 'messages.media.unlink', messageId, mediaIndex, all, remaining: projection.remaining, metadataPublished: null };
    checkpoint?.(intent);
    const publishedRaw = writeDocument(host, guard, document.rows, [{ messageId, message: projection.message as ChatRow }], true);
    const publishedRevision = crypto.createHash('sha256').update(publishedRaw).digest('hex');
    recheck(host, guard);
    const after = selectedChat(host, guard);
    if (after.file !== document.file || guard.groupRevision !== after.group?.groupRevision
        || after.group && (guard.headerPresent !== after.group.snapshot.headerPresent || after.group.snapshot.revision !== publishedRevision)) {
        throw new ApiError(409, 'conflict', 'Chat selection or group metadata changed after media metadata publication. Inspect the transcript before retrying.');
    }
    readRawTranscript(document.file, publishedRevision);
    intent.metadataPublished = true;
    checkpoint?.(intent);
    return { messageId, message: projection.message, result: { remaining: projection.remaining } };
}

export type NativeBrowserMessageFilePublication = { messageId: number; message: Record<string, unknown>; result: { remaining: number; deleted: boolean; url: string } };
/** Removes one source-selected attachment and then its safely resolved account file. */
export function publishNativeBrowserMessageFileRemoval(host: NativeHelperHost, messageId: number, fileIndex: number, assertFiles: () => void, checkpoint?: (intent: BrowserExecutionNativeIntent) => void): NativeBrowserMessageFilePublication {
    if (!Number.isSafeInteger(messageId) || messageId < 0) throw new ApiError(400, 'validation', 'File removal messageId must be a nonnegative safe integer.');
    if (!Number.isSafeInteger(fileIndex) || fileIndex < 0) throw new ApiError(400, 'validation', 'File removal fileIndex must be a nonnegative safe integer.');
    assertFiles();
    const guard = guardFor(host), document = readDocument(guard, host, true);
    if (messageId >= document.messages.length) throw new ApiError(400, 'validation', 'File removal messageId is outside the selected chat.');
    const message = document.messages[messageId], extra = message.extra;
    if (!object(extra)) throw new ApiError(400, 'validation', 'File removal requires a message with source attachments.');
    const legacy = Object.getOwnPropertyDescriptor(extra, 'file');
    if (legacy?.enumerable && legacy.configurable && legacy.writable) {
        if (!Array.isArray(extra.files)) extra.files = [];
        const file = extra.file;
        delete extra.file;
        if (file) (extra.files as unknown[]).push(file);
    }
    if (!Array.isArray(extra.files) || fileIndex >= extra.files.length) throw new ApiError(400, 'validation', 'File removal index is outside the message attachments.');
    const selected = extra.files[fileIndex];
    if (!object(selected) || typeof selected.url !== 'string' || !selected.url) throw new ApiError(400, 'validation', 'Selected message attachment has no valid source URL.');
    const url = selected.url, fileName = validateSourceFileRemoval(guard.session, url);
    extra.files.splice(fileIndex, 1);
    const intent: BrowserExecutionNativeIntent = { kind: 'messages.file.delete', url, messageId, fileIndex, remaining: extra.files.length, metadataPublished: null, deletionConfirmed: false };
    checkpoint?.(intent);
    writeDocument(host, guard, document.rows, [{ messageId, message }]);
    intent.metadataPublished = true;
    intent.deletionConfirmed = null;
    checkpoint?.(intent);
    const deleted = removeSourceFile(guard.session, fileName, () => { recheck(host, guard); assertFiles(); });
    intent.deletionConfirmed = deleted;
    checkpoint?.(intent);
    return { messageId, message, result: { remaining: extra.files.length, deleted, url } };
}


/** Visibility changes redraw the chat without emitting a rendered event. */
export async function setNativeChatMessageHidden(host: NativeHelperHost, input: string, hidden: boolean, nameValue: unknown): Promise<string> {
    const guard = guardFor(host);
    const document = messageDocument(guard, host);
    let start = document.messages.length - 1;
    let end = start;
    if (input) {
        // Source stringToRange uses parseInt and ignores parts after the second.
        const parts = input.split('-', 2);
        start = Number.parseInt(parts[0], 10);
        end = Number.parseInt(parts[1] ?? parts[0], 10);
        if (Number.isNaN(start) || Number.isNaN(end) || start > end || start < 0 || end >= document.messages.length) {
            host.diagnostic('Invalid message range for the visibility command.');
            return '';
        }
    }
    const name = String(nameValue ?? '').trim();
    for (let index = start; index <= end; index++) {
        const message = document.messages[index];
        if (message && (!name || message.name === name)) message.is_system = hidden;
    }
    await refreshSlashMutation(host, guard, writeDocument(host, guard, document.rows));
    return '';
}

/** Source deletion removes contiguous tool rows only for an ordinary assistant reply. */
function deletionStart(rows: ChatRow[], index: number, deleteToolCalls: boolean, message = rows[index + 1]) {
    let first = index;
    if (deleteToolCalls && !message.is_user && !message.is_system) {
        while (first > 0) {
            const previous = rows[first];
            if (!previous.is_system || !object(previous.extra) || !Array.isArray(previous.extra.tool_invocations)) break;
            first--;
        }
    }
    return first;
}

async function removeSourceRow(host: NativeHelperHost, guard: Guard, rows: ChatRow[], index: number, deleteToolCalls: boolean, lastOnly = false) {
    const first = deletionStart(rows, index, deleteToolCalls);
    rows.splice(first + 1, index - first + 1);
    if (!lastOnly) (rows[0].chat_metadata as JsonObject).tainted = true;
    const raw = writeDocument(host, guard, rows);
    await refreshSlashMutation(host, guard, raw, 'message_deleted', rows.length - 1);
    return first;
}

export function createSourceMessageDeletion(host: NativeHelperHost, display: ReturnType<typeof createNativeDisplayApi>) {
    const { nativeDisplay } = display.api;
    const remove = async (lastOnly: boolean, id?: number, swipeId?: number | null, ask = false, deleteToolCalls = true) => {
        const guard = guardFor(host);
        if (host.readStagedChatMessages?.()) throw new ApiError(409, 'conflict', 'Cannot delete a staged group greeting.');
        const surface = nativeDisplay.getSurface();
        const { rows, messages } = messageDocument(guard, host, surface.connected);
        const index = lastOnly ? messages.length - 1 : id;
        if (index === undefined || !Number.isSafeInteger(index) || index < 0 || index >= messages.length) {
            if (lastOnly) throw new RangeError('Cannot delete the last message of an empty chat.');
            return;
        }
        const message = messages[index];
        if (swipeId != null) {
            if (!Number.isSafeInteger(swipeId) || swipeId < 0) throw new RangeError('Invalid swipe index.');
            if (!Array.isArray(message.swipes)) throw new Error('Message has no swipes to delete');
            if (swipeId >= message.swipes.length) throw new RangeError('Swipe index out of bounds');
        }
        if (surface.connected) {
            if (guard.rawTranscript!.revision !== surface.view.revision) throw new ApiError(409, 'conflict', 'The displayed transcript changed. Reload before deleting.');
            if (!lastOnly && !surface.view.nodes.some(node => node.messageId === index)) return;
        }
        if (ask) {
            if (!surface.connected) throw new ApiError(422, 'unsupported', 'Message deletion confirmation requires a connected native display.');
            const prompt = 'Are you sure you want to delete this message?';
            if (swipeId == null) {
                const choice = await nativeDisplay.showDialog(surface.handle, prompt, {
                    scroll: true, large: false, wide: false, wider: false, transparent: false, okButton: 'Delete Message', cancelButton: 'Cancel',
                });
                if (choice !== 1) return;
            } else {
                const choice = await nativeDisplay.showButtons(surface.handle, prompt, {
                    multiple: false, labels: [{ text: 'Delete Swipe' }, { text: 'Delete Message' }, { text: 'Cancel' }],
                });
                if (choice?.[0] === 1) swipeId = null;
                else if (choice?.[0] !== 0) return;
            }
            if (!display.isCurrent(surface.handle)) throw new ApiError(409, 'conflict', 'The confirmed display changed before deletion.');
        }
        // Reuse the captured surface even across an awaited swipe-deletion listener.
        const target: NativeHelperHost = { ...host, refreshChatView: surface.connected ? expected => display.refreshChatView(expected, surface.handle.surfaceId) : undefined };
        if (swipeId != null) {
            await removeSourceSwipe(target, guard, rows, index, swipeId);
        } else {
            await removeSourceRow(target, guard, rows, index, deleteToolCalls, lastOnly);
        }
    };
    return {
        deleteLastMessage: () => remove(true, undefined, undefined, false, false),
        deleteMessage: (id: number, swipeDeletionIndex?: number | null, askConfirmation = false, deleteToolCalls = true) => remove(false, id, swipeDeletionIndex, askConfirmation, deleteToolCalls),
    };
}

async function publishDeletion(host: NativeHelperHost, guard: Guard, rows: ChatRow[], ids: number[], name?: string) {
    const replacements: Array<{ messageId: number; message: ChatRow }> = [];
    if (name === undefined) {
        (rows[0].chat_metadata as JsonObject).tainted = true;
        replacements.push({ messageId: -1, message: rows[0] });
    }
    const { raw, publish } = prepareDocumentPublication(host, guard, rows, replacements, name !== undefined, new Set(ids));
    await host.slashDeletion!.publish(ids, rows.length - 1, name, publish);
    recheck(host, guard);
    guard.rawTranscript = { text: raw, revision: crypto.createHash('sha256').update(raw).digest('hex') };
}

/** Confirming delete mode removes the selected tail as one change, not N cuts. */
export async function truncateBrowserChat(host: NativeHelperHost, index: number, length: number) {
    const guard = guardFor(host), { rows } = messageDocument(guard, host, true);
    if (length !== rows.length - 1 || index < 0 || index >= length) throw new ApiError(409, 'conflict', 'The selected deletion range is no longer current.');
    await publishDeletion(host, guard, rows, Array.from({ length: length - index }, (_, i) => index + i));
}

/** Source /cut and numeric /del; each deletion commits before its source event. */
export async function cutNativeSlashMessages(host: NativeHelperHost, input: string, deleteToolCalls = true, fromEnd = false): Promise<string | undefined> {
    const guard = guardFor(host), document = messageDocument(guard, host, !!host.slashDeletion);
    const length = document.messages.length;
    if (fromEnd) {
        if (!input && host.slashDeletion) { await host.slashDeletion.open(deleteToolCalls); return ''; }
        if (!input) throw new ApiError(501, 'unsupported', '/del without a count requires browser message-deletion mode. No messages were changed.');
        const count = Number(input);
        if (Number.isNaN(count)) { host.diagnostic('Must enter a number or nothing.'); return ''; }
        if (count < 1) return '';
        if (count > length) { host.diagnostic(`Cannot delete more than ${length} messages.`); return ''; }
        input = `${length - count}-${length - 1}`;
    }
    const parts = input.split('-', 2);
    const start = Number.parseInt(parts[0], 10), end = Number.parseInt(parts[1] ?? parts[0], 10);
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start < 0 || end >= length) {
        host.diagnostic('Must provide a Message ID or a range to cut.');
        return undefined;
    }
    if (host.slashDeletion && !host.slashDeletion.live) {
        // Without live callbacks the whole range retires in one publication.
        // Only a selected assistant can expose the tools preceding the range.
        const selected = document.messages.slice(start, end + 1);
        const assistant = deleteToolCalls && selected.find(message => !message.is_user && !message.is_system);
        const first = assistant ? deletionStart(document.rows, start, true, assistant) : start;
        await publishDeletion(host, guard, document.rows, Array.from({ length: end - first + 1 }, (_, i) => first + i));
        return selected.map(message => (message.mes || '') + '\n').join('');
    }
    let cursor = start, cutText = '';
    for (let remaining = end - start + 1; remaining > 0; remaining--) {
        const message = document.rows[cursor + 1];
        cutText += `${message?.mes || ''}\n`;
        if (host.slashDeletion) {
            const first = deletionStart(document.rows, cursor, deleteToolCalls);
            const ids = Array.from({ length: cursor - first + 1 }, (_, i) => first + i);
            await publishDeletion(host, guard, document.rows, ids);
            document.rows.splice(first + 1, ids.length);
            cursor = first;
            await refreshSlashMutation(host, guard, undefined, 'message_deleted', document.rows.length - 1);
            continue;
        }
        cursor = await removeSourceRow(host, guard, document.rows, cursor, deleteToolCalls);
        // Preserve the published baseline, not a listener's newer transcript.
        if (remaining > 1 && !guard.temporary) guard.snapshot = JSON.stringify(document.rows);
    }
    return cutText;
}

/** Source /delname reloads the current chat only after an actual deletion. */
export async function deleteNativeChatMessagesByName(host: NativeHelperHost, input: string): Promise<string | undefined> {
    if (!input) return undefined;
    const guard = guardFor(host);
    const document = messageDocument(guard, host, !!host.slashDeletion);
    const character = await findNativeSlashCharacter(host, input);
    recheck(host, guard);
    const name = character?.name || input;
    if (host.slashDeletion) {
        const ids: number[] = [];
        document.messages.forEach((message, index) => { if (message.name === name) ids.push(index); });
        if (!ids.length) return undefined;
        await publishDeletion(host, guard, document.rows, ids, name);
        return '';
    }
    const retained = document.messages.filter(message => message.name !== name);
    if (retained.length === document.messages.length) return undefined;
    const { publish } = prepareDocumentPublication(host, guard, [document.rows[0], ...retained]);
    if (host.reloadCurrentChat) await host.reloadCurrentChat({ publish });
    else publish();
    return '';
}

/** These commands update mounted rows but do not synthesize a rendered callback. */
async function refreshSlashMutation(host: NativeHelperHost, guard: Guard, raw: string | undefined, ...notification: [] | ['message_deleted' | 'message_updated' | 'message_swiped', number]) {
    const pending = raw !== undefined && host.refreshChatView?.({ raw });
    const view = pending ? await pending : undefined;
    if (view) recheck(host, guard);
    if (notification.length) {
        const [event, id] = notification;
        await host.emit(event, [id], undefined, view?.assertCurrent);
        recheck(host, guard);
        view?.assertCurrent();
    }
}

async function publishSlashEdit(host: NativeHelperHost, guard: Guard, rows: ChatRow[], index: number) {
    // Listeners see the saved edit. Never write the old snapshot back over their changes.
    const raw = writeDocument(host, guard, rows);
    await host.emit('message_edited', [index]);
    recheck(host, guard);
    await refreshSlashMutation(host, guard, raw, 'message_updated', index);
}

function messageSenderNameKey(name: string): string {
    return name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** Source /persona-sync data update; native readers reload from the committed JSONL. */
export async function syncNativeSlashPersonaMessages(host: NativeHelperHost, input: string, from: unknown, quiet: unknown, confirm?: (text: string) => Promise<boolean>): Promise<string> {
    const guard = guardFor(host), document = messageDocument(guard, host, !!host.slashPersonaSync);
    let start = 0, end = document.messages.length - 1;
    if (input) {
        const parts = input.split('-', 2);
        start = Number.parseInt(parts[0], 10);
        end = Number.parseInt(parts[1] ?? parts[0], 10);
        if (Number.isNaN(start) || Number.isNaN(end) || start > end || start < 0 || end >= document.messages.length) {
            host.diagnostic(`Invalid range provided for /persona-sync command: ${input}`);
            return '';
        }
    }
    const filter = typeof from === 'string' ? from.trim() : '';
    const nameKey = messageSenderNameKey(filter);
    if (['off', 'false', '0'].includes(String(quiet).trim().toLowerCase())) {
        confirm = host.slashPersonaSync?.confirm ?? confirm;
        if (!confirm) throw new ApiError(422, 'unsupported', '/persona-sync confirmation requires a connected native display. No messages were changed.');
        const all = start === 0 && end === document.messages.length - 1;
        const text = all && !filter
            ? `All user-sent messages in this chat will be attributed to ${guard.identity.userName}.`
            : all && filter
                ? `User-sent messages with name "${filter}" will be attributed to ${guard.identity.userName}.`
                : !filter
                    ? `User-sent messages in the specified range will be attributed to ${guard.identity.userName}.`
                    : `User-sent messages with name "${filter}" in the specified range will be attributed to ${guard.identity.userName}.`;
        if (!await confirm(text)) return '';
        assertDocumentCurrent(host, guard);
    }
    const avatar = `/thumbnail?type=persona&file=${encodeURIComponent(guard.identity.characterAvatar)}`;
    const replacements: Array<{ messageId: number; message: ChatRow }> | undefined = host.slashPersonaSync ? [] : undefined;
    for (let index = start; index <= end; index++) {
        const message = document.messages[index];
        if (message?.is_user && (!filter || (typeof message.name === 'string' && messageSenderNameKey(message.name) === nameKey))) {
            message.name = guard.identity.userName;
            message.force_avatar = avatar;
            replacements?.push({ messageId: index, message });
        }
    }
    const { publish } = prepareDocumentPublication(host, guard, document.rows, replacements, !!replacements);
    if (host.slashPersonaSync && replacements) {
        await host.slashPersonaSync.publish(replacements.map(row => row.messageId), document.messages.length, guard.identity.userName, avatar, publish);
        return '';
    }
    if (host.reloadCurrentChat) {
        await host.reloadCurrentChat({ publish });
        return '';
    }
    publish();
    await host.emit('chat_id_changed', [document.chatId]);
    recheck(host, guard);
    return '';
}

type SenderPublication = (index: number, change: import('./tavern-helper-browser-slash-contract.js').BrowserSenderChange, publish: () => void) => Promise<void>;

/** Source /message-name metadata; deliberately not an additional TavernHelper export. */
export async function renameNativeChatMessageSender(host: NativeHelperHost, at: unknown, input: string, browser?: SenderPublication): Promise<string> {
    const guard = guardFor(host);
    const document = messageDocument(guard, host, !!browser);
    let index = Number(at ?? (document.messages.length - 1));
    if (!Number.isNaN(index) && (index < 0 || Object.is(index, -0))) index += document.messages.length;
    const message = document.messages[index];
    if (!message) return '';
    const name = input.trim();
    if (!name) return String(message.name ?? '');
    const sought = messageSenderNameKey(name);
    let newName = name;
    let forceAvatar: string | undefined = 'img/ai4.png';
    let originalAvatar: string | undefined = forceAvatar;
    let priority = 0;
    let nameMatches = 0;
    if (message.is_user) {
        const settings = readSettings(guard.session.directories);
        const personas = object(settings.power_user?.personas) ? settings.power_user.personas : {};
        let avatar: string | undefined;
        for (const [id, personaName] of Object.entries(personas)) {
            if (typeof personaName !== 'string' || (id !== name && messageSenderNameKey(personaName) !== sought)) continue;
            nameMatches++;
            const rank = id === settings.user_avatar ? 3 : id === name ? 2 : 1;
            if (rank > priority) { priority = rank; avatar = id; newName = personaName; }
            if (rank === 3) break;
        }
        if (avatar !== undefined) {
            forceAvatar = `/thumbnail?type=persona&file=${encodeURIComponent(avatar)}`;
            originalAvatar = avatar;
        }
    } else {
        const character = await findNativeSlashCharacter(host, name);
        assertDocumentCurrent(host, guard);
        if (character) {
            const current = !guard.selection.groupId && character.id === guard.selection.characterId;
            newName = character.name;
            forceAvatar = current ? undefined : `/thumbnail?type=avatar&file=${encodeURIComponent(character.avatar)}`;
            originalAvatar = current ? undefined : character.avatar;
        }
    }
    if (priority === 1 && nameMatches > 1) host.diagnostic(`Multiple ${message.is_user ? 'personas' : 'characters'} matched the message sender; using the first source-ordered match.`);
    message.name = newName;
    message.force_avatar = forceAvatar;
    message.original_avatar = originalAvatar;
    if (browser) {
        const { publish } = prepareDocumentPublication(host, guard, document.rows, [{ messageId: index, message }], true);
        await browser(index, { field: 'name', value: newName, ...(forceAvatar === undefined ? {} : { force_avatar: forceAvatar, original_avatar: originalAvatar }) }, publish);
    } else await publishSlashEdit(host, guard, document.rows, index);
    return newName;
}
/** Source /message-role writes normalize metadata and emit events even for the current role. */
export async function setNativeChatMessageRole(host: NativeHelperHost, at: unknown, input: unknown, browser?: SenderPublication): Promise<string> {
    const guard = guardFor(host);
    const document = messageDocument(guard, host, !!browser);
    let index = Number(at ?? (document.messages.length - 1));
    if (!Number.isNaN(index) && (index < 0 || Object.is(index, -0))) index += document.messages.length;
    const message = document.messages[index];
    if (!message) return '';
    const currentRole = object(message.extra) && message.extra.type === 'narrator'
        ? 'system'
        : message.is_user ? 'user' : 'assistant';
    const role = String(input ?? '').trim().toLowerCase();
    if (!role || !['user', 'assistant', 'system'].includes(role)) return currentRole;

    message.is_user = role === 'user';
    const extra = object(message.extra) ? message.extra : {};
    message.extra = extra;
    if (role === 'system') extra.type = 'narrator';
    else delete extra.type;
    if (browser) {
        const { publish } = prepareDocumentPublication(host, guard, document.rows, [{ messageId: index, message }], true);
        await browser(index, { field: 'role', value: role }, publish);
    } else await publishSlashEdit(host, guard, document.rows, index);
    return role;
}


function swipeSlots(value: unknown): Record<number, unknown> | undefined {
    if (Array.isArray(value) || object(value)) return value;
}

/** Source swipe selection updates message metadata, not just the visible text. */
function selectNativeSlashSwipe(message: ChatRow, swipeId: number) {
    const swipes = message.swipes as unknown[];
    const slots = swipeSlots(message.swipe_info) ?? (message.swipe_info = swipes.map(() => ({ send_date: message.send_date, extra: {} })));
    const selected = slots[swipeId];
    const info = object(selected) ? selected : {};
    message.swipe_id = swipeId;
    message.mes = swipes[swipeId];
    message.send_date = info.send_date;
    message.gen_started = info.gen_started;
    message.gen_finished = info.gen_finished;
    message.extra = clone(info.extra) ?? {};
}

/** Source sendMessageAsUser input processing; no provider request or browser attachments. */
async function prepareNativeSlashUserMessage(host: SlashMessageHost, guard: Guard, input: string, options: { name?: string; ask?: boolean; avatar?: string; messageBias?: string }) {
    const document = messageDocument(guard, host);
    const session = runtimeSession(guard), settings = session.settings;
    const { name, ask } = options;
    const direct = options.messageBias !== undefined;
    const displayName = name ?? guard.identity.userName;
    const personas = object(settings.power_user?.personas) ? settings.power_user.personas : {};
    let avatar = settings.user_avatar;
    if (direct) avatar = options.avatar ?? avatar;
    else if (name !== undefined) {
        const sought = messageSenderNameKey(name);
        let priority = 0, matches = 0;
        for (const [id, personaName] of Object.entries(personas)) {
            if (typeof personaName !== 'string' || (name && id !== name && messageSenderNameKey(personaName) !== sought)) continue;
            matches++;
            const rank = id === settings.user_avatar ? 3 : id === name ? 2 : 1;
            if (rank > priority) { priority = rank; avatar = id; }
            if (rank === 3) break;
        }
        if (priority === 1 && matches > 1) host.diagnostic('Multiple personas matched the message sender; using the first source-ordered match.');
    }
    const context = await messageMacroContext(host, guard, document.characterId);
    const result: any = await runNativeText(session, context.character, document.rows, {
        ...context.options, mode: ask ? 'askInput' : 'input', text: direct ? input : input.trim(), type: '',
    });
    // Neither evaluated variables nor the row may publish after cancellation or a newer edit.
    assertDocumentCurrent(host, guard);
    try {
        persistPreparationEffects(host, guard, session, document, result.macroEffects);
    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(500, 'unknown', 'User-message variable publication could not be confirmed. Inspect the transcript and variables before another attempt.');
    }
    const text = host.applyMacroLike(String(result.text), { role: 'user' });
    for (const warning of result.warnings.macroWarnings) host.diagnostic(String(warning));
    for (const warning of result.warnings.regexWarnings) host.diagnostic(String(warning));
    return { text, name: displayName, avatar: typeof avatar === 'string' && Object.hasOwn(personas, avatar) ? avatar : undefined };
}

/** Source /sendas keeps current-character regex scope and an independent avatar override. */
async function prepareNativeSlashAssistantMessage(host: SlashMessageHost, guard: Guard, input: string, options: { name?: string; avatar?: string }) {
    const document = messageDocument(guard, host);
    const settings = readSettings(guard.session.directories);
    const context = await messageMacroContext(host, guard, document.characterId);
    const name = options.name?.trim() || context.name;
    const session = { ...guard.session, settings, extensionSettings: settings.extension_settings ?? {} };
    const result: any = await runNativeText(session, context.character, document.rows, {
        ...context.options, mode: 'slash', text: input.trim(), characterOverride: name, type: '',
    });
    assertDocumentCurrent(host, guard);
    try {
        persistPreparationEffects(host, guard, session, document, result.macroEffects);
    } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(500, 'unknown', 'Character-message variable publication could not be confirmed. Inspect the transcript and variables before another attempt.');
    }
    if (!host.stageMessageVariables && result.macroEffects.localDirty) messageDocument(guard, host);
    for (const warning of result.warnings.macroWarnings) host.diagnostic(String(warning));
    for (const warning of result.warnings.regexWarnings) host.diagnostic(String(warning));
    const character = await findNativeSlashCharacter(host, name);
    assertDocumentCurrent(host, guard);
    const avatar = options.avatar ? await findNativeSlashCharacter(host, options.avatar) : character;
    assertDocumentCurrent(host, guard);
    if (options.avatar && !avatar) {
        host.diagnostic(`Character for avatar ${options.avatar} not found.`);
        return undefined;
    }
    const selected = !guard.selection.groupId && avatar?.id === document.characterId;
    return {
        text: String(result.text), name: character?.name || name,
        forceAvatar: selected ? undefined : avatar ? `/thumbnail?type=avatar&file=${encodeURIComponent(avatar.avatar)}` : 'img/ai4.png',
        originalAvatar: selected ? undefined : avatar?.avatar ?? 'img/ai4.png',
    };
}

/** Source /sysname changes only the selected chat's future narrator display name. */
export function setNativeNarratorName(host: NativeHelperHost, input: string): string {
    const guard = guardFor(host), document = messageDocument(guard, host);
    (document.rows[0].chat_metadata as JsonObject).narrator_name = input || 'System';
    writeDocument(host, guard, document.rows);
    return '';
}

/** Source /reroll-pick updates only this chat's deterministic pick seed. */
export function rerollNativeChatPick(host: NativeHelperHost, input: string): number | string {
    const guard = guardFor(host), document = messageDocument(guard, host);
    const metadata = document.rows[0].chat_metadata as JsonObject;
    const parsed = input ? Number.parseInt(input, 10) : Number.NaN;
    // Preserve the source's + coercion for legacy nonnumeric metadata too.
    const seed = Number.isNaN(parsed) ? ((metadata.pick_reroll_seed ?? 0) as number) + 1 : parsed;
    if (typeof seed === 'number' && !Number.isFinite(seed)) throw new ApiError(422, 'validation', 'Pick reroll seed must remain finite.');
    metadata.pick_reroll_seed = seed;
    writeDocument(host, guard, document.rows);
    return seed;
}

const nativeToolInvocations = z.array(z.object({
    name: z.string().min(1), parameters: z.string(), result: z.string(),
    id: z.string().nullable().optional(), displayName: z.string().nullable().optional(), error: z.boolean().optional(),
}).passthrough()).max(128);

/** Native persistence equivalent: no synthetic DOM-rendered event or provider execution authority. */
export async function saveNativeToolInvocations(host: NativeHelperHost, input: unknown): Promise<void> {
    if (!Array.isArray(input) || input.length === 0) return;
    const guard = guardFor(host), document = readDocument(guard, host, true);
    if (guard.identity.settings.main_api !== 'openai') throw new ApiError(422, 'unsupported', 'Native tool invocation persistence requires Chat Completion metadata.');
    const capture = (value: unknown) => {
        let result: Record<string, any>[];
        try {
            result = nativeToolInvocations.parse(structuredClone(value));
            if (Buffer.byteLength(JSON.stringify(result)) > 8 * 1024 * 1024) throw Error('oversized');
        } catch { throw new ApiError(400, 'validation', 'Tool invocations require at most 128 JSON records with text name, parameters and result within 8 MiB.'); }
        return result;
    };
    const invocations = capture(input);
    const settings = guard.identity.settings.oai_settings as Record<string, any> | undefined;
    const message = { name: 'SillyTavern System', force_avatar: 'img/five.png', is_system: true, is_user: false,
        mes: formatToolInvocationMessage(invocations), extra: { isSmallSys: true, tool_invocations: invocations,
            api: settings?.chat_completion_source ?? 'openai', model: providerModel(settings ?? {}) } };
    await host.emit('tool_calls_performed', [invocations]);
    assertDocumentCurrent(host, guard);
    // Hooks may edit invocation metadata; source display is prepared before hooks.
    message.extra.tool_invocations = capture(invocations);
    document.rows.push(message);
    writeDocument(host, guard, document.rows, undefined, true);
}


/** Persist text already supplied by the script, never a pending provider result. */
export async function saveSourceReply(host: NativeHelperHost, speaker: () => string, input: unknown, ...args: unknown[]) {
    const guard = guardFor(host);
    if (host.readStagedChatMessages?.() || host.generationOwner?.()) throw new ApiError(409, 'conflict', 'Cannot save a reply during generation or greeting preparation.');
    const options = object(input) ? input : { type: input, getMessage: args[0], fromStreaming: args[1], title: args[2],
        swipes: args[3], reasoning: args[4], imageUrls: args[5], reasoningSignature: args[6] };
    const { type = 'normal', getMessage, fromStreaming = false, title = '', swipes = [], reasoning = '', imageUrls = [], reasoningSignature = null } = options;
    if (typeof getMessage !== 'string' || typeof title !== 'string' || typeof reasoning !== 'string' || typeof fromStreaming !== 'boolean'
        || !Array.isArray(swipes) || swipes.length > 128 || !Array.isArray(imageUrls)) throw new TypeError('Invalid reply data.');
    if (imageUrls.length || reasoningSignature !== null) throw new ApiError(422, 'unsupported', 'Script replies cannot attach provider signatures or images.');
    const limit = 8 * 1024 * 1024;
    const oversized = () => new ApiError(413, 'validation', 'Reply exceeds the 8 MiB chat publication limit.');
    let bytes = Buffer.byteLength(getMessage) + Buffer.byteLength(title) + Buffer.byteLength(reasoning);
    if (bytes > limit) throw oversized();
    const additional: string[] = [];
    for (let i = 0, count = swipes.length; i < count; i++) {
        const text = swipes[i];
        if (typeof text !== 'string') throw new TypeError('Reply alternatives must be text.');
        bytes += Buffer.byteLength(text);
        if (bytes > limit) throw oversized();
        additional.push(text);
    }
    const append = type === 'append' || type === 'continue' || type === 'appendFinal';
    if (!append && type !== 'normal' && type !== 'swipe') throw new ApiError(422, 'unsupported', 'Unsupported script reply mode.');
    const { rows, messages, characterId } = messageDocument(guard, host);
    const last = messages.at(-1);
    const mode = type === 'swipe' && (last?.swipe_id === undefined || last.is_user) ? 'normal' : type;
    const fresh = mode === 'normal';
    if (fresh && guard.selection.groupId) throw new ApiError(409, 'conflict', 'An idle group has no active reply speaker.');
    if (!fresh && (!last || last.is_user || last.is_system || typeof last.mes !== 'string')) {
        throw new ApiError(409, 'conflict', 'A reply can only extend a visible assistant row.');
    }
    const settings = guard.identity.settings;
    const power = object(settings.power_user) ? settings.power_user : {};
    const text = fresh && power.trim_spaces ? getMessage.trim() : getMessage;
    const message: ChatRow = fresh ? { name: speaker(), is_user: false } : last!;
    const oldExtra = object(message.extra) ? message.extra : {};
    const variants = message.swipes ?? [];
    const info = swipeSlots(message.swipe_info ?? []);
    const selected = helperMessageSwipeIndex(message.swipe_id);
    if (!Array.isArray(variants) || !info || selected >= Math.max(1, variants.length)
        || (Array.isArray(info) && info.length > variants.length)) {
        throw new ApiError(422, 'storage', 'Invalid selected reply or swipe metadata.');
    }
    const index = mode === 'swipe' ? variants.length : selected;
    const now = new Date().toISOString();
    const oai = object(settings.oai_settings) ? settings.oai_settings : {};
    const api = settings.main_api === 'openai' ? oai.chat_completion_source || 'openai' : settings.main_api;
    const extra: JsonObject = { ...oldExtra, api: typeof api === 'string' ? api : '',
        model: settings.main_api === 'openai' ? sourceChatModel(oai) : '', reasoning_signature: null,
        reasoning: mode === 'appendFinal' ? String(oldExtra.reasoning ?? '') + reasoning : reasoning };
    if (mode !== 'appendFinal') extra.reasoning_duration = null;
    const mes = mode === 'append' || mode === 'continue' ? String(message.mes) + text : text;
    if (power.message_token_count_enabled) {
        extra.token_count = await countSourceTokens(runtimeSession(guard), { text: reasoning + mes, padding: 0 });
        assertDocumentCurrent(host, guard);
    } else delete extra.token_count;
    const timing = { gen_started: null, gen_finished: now, send_date: now };
    const template = power.reasoning;
    const parse = object(template) && template.auto_parse && typeof template.prefix === 'string' && template.prefix
        && typeof template.suffix === 'string' && template.suffix ? template : undefined;
    // MESSAGE_RECEIVED parses the assembled reply, not just the new continuation fragment.
    const primary = parse && !fromStreaming && !extra.reasoning && mes && mes !== '...'
        ? splitSourceReasoning(mes, String(parse.prefix), String(parse.suffix), true, !!power.trim_spaces) : undefined;
    const content = primary?.content ?? mes;
    // Regex macros see the reply as it enters MESSAGE_RECEIVED, before stripping the block.
    Object.assign(message, timing, { mes, title, extra, swipe_id: index, swipes: variants, swipe_info: info });
    if (fresh) rows.push(message);
    variants[index] = mes;
    if (Array.isArray(info)) while (info.length < variants.length) info.push({});
    info[index] = { ...timing, extra };
    let globalEffects;
    let parsed: { text: string; extra?: JsonObject }[] | undefined;
    if (parse && (additional.length || primary?.reasoning)) {
        const context = await messageMacroContext(host, guard, characterId);
        assertDocumentCurrent(host, guard);
        const result: any = await runNativeText(runtimeSession(guard), context.character, rows, {
            ...context.options, mode: 'output', sourceProcessedText: mes, sourceSwipes: additional,
            reasoning: primary?.reasoning, sourceProcessedReasoning: primary?.reasoning ? undefined : reasoning,
        });
        assertDocumentCurrent(host, guard);
        parsed = result.swipes;
        if (primary?.reasoning) {
            extra.reasoning = result.reasoning;
            extra.reasoning_type = 'parsed';
        }
        const effects = result.macroEffects;
        if (effects.localDirty) rows[0].chat_metadata = effects.metadata;
        if (effects.globalDirty) globalEffects = effects;
    }
    if (additional.length) {
        const alternative = { ...extra };
        delete alternative.reasoning;
        delete alternative.reasoning_duration;
        delete alternative.token_count;
        // Detached metadata is immutable until serialization. Reject amplification before stringify.
        if (Buffer.byteLength(serializeChatRow(alternative)) * additional.length > limit) throw oversized();
        for (const [i, value] of additional.entries()) {
            const candidate = parsed?.[i];
            variants.push(candidate?.text ?? value);
            const metadata = candidate?.extra ? { ...alternative, ...candidate.extra, reasoning_duration: extra.reasoning_duration } : alternative;
            info[variants.length - 1] = { ...timing, extra: metadata };
        }
    }
    message.mes = variants[index] = content;
    const id = rows.length - 2;
    const publication = prepareDocumentPublication(host, guard, rows);
    if (globalEffects) persistMacroEffects(guard.session, null, rows, { ...globalEffects, localDirty: false });
    publication.publish();
    const raw = publication.raw;
    if (!fromStreaming) {
        await host.emit(event_types.MESSAGE_RECEIVED, [id, mode]);
        recheck(host, guard);
    }
    const pending = !guard.temporary && host.refreshChatView?.({ raw });
    if (pending) {
        const view = await pending;
        recheck(host, guard);
        if (!fromStreaming && view.nodes.some(node => node.messageId === id)) {
            await host.emit(event_types.CHARACTER_MESSAGE_RENDERED, [id, mode], undefined, view.assertCurrent);
            recheck(host, guard);
        }
        view.assertCurrent();
    }
    return { type: mode, getMessage: text };
}

/** Source system messages without template rendering, macro/regex passes or send events. */
export function sendNativeSystemMessage(host: NativeHelperHost, text = '', type = 'generic', extra: unknown = {}, onSaved?: (raw: string) => void) {
    const guard = guardFor(host);
    if (host.readStagedChatMessages?.()) throw new ApiError(409, 'conflict', 'Cannot append to a staged group greeting.');
    if (type !== 'generic' && type !== 'empty' && !(text && ['help', 'slash_commands', 'formatting', 'hotkeys', 'macros'].includes(type))) throw new ApiError(422, 'unsupported', 'Unsupported native system message type.');
    if (typeof text !== 'string' || !object(extra)) throw new TypeError('Expected a system message string and extra object.');
    const details: JsonObject = { swipeable: false };
    for (const [key, value] of Object.entries(extra)) {
        if (key === 'type') continue;
        if (key === 'bias' ? typeof value !== 'string' : !['swipeable', 'isSmallSys'].includes(key) || typeof value !== 'boolean') {
            throw new TypeError('System message extra accepts only bias text and boolean swipeable or isSmallSys.');
        }
        details[key] = value;
    }
    const fallback = type === 'empty' ? 'No one hears you. <b>Hint&#58;</b> add more members to the group!'
        : 'Generic system message. User `text` parameter to override the contents';
    const document = messageDocument(guard, host);
    const message = { name: 'SillyTavern System', force_avatar: 'img/five.png', is_user: false, is_system: true,
        send_date: new Date().toISOString(), mes: text || fallback, extra: { ...details, type } };
    document.rows.push(message);
    const raw = writeDocument(host, guard, document.rows);
    if (!guard.temporary) onSaved?.(raw);
    return message;
}

/** Source manual-message persistence; rendered events require an actual renderer. */
export async function sendNativeSlashMessage(host: SlashMessageHost, type: 'narrator' | 'comment' | 'user' | 'assistant', input: string, options: { name?: string; avatar?: string; at?: string; compact?: string; ask?: boolean; messageBias?: string }, substitute: (text: string) => string, signal?: AbortSignal): Promise<JsonObject | undefined> {
    const guard = guardFor(host);
    if (!guard.temporary) selectedChat(host, guard);
    const assistant = type === 'assistant' ? await prepareNativeSlashAssistantMessage(host, guard, input, options) : undefined;
    if (type === 'assistant' && !assistant) {
        if (host.flushMessagePreparation) await host.flushMessagePreparation();
        return undefined;
    }
    const sourceText = assistant ? assistant.text : input;
    const bias = type === 'comment' || options.ask ? '' : options.messageBias ?? extractMessageBias(sourceText);
    const user = type === 'user' ? await prepareNativeSlashUserMessage(host, guard, input, options) : undefined;
    let text = user ? user.text : substitute(assistant ? sourceText : input.trim());
    if (user && bias) text = text.replace(/\{\{[\s\S]*?\}\}/gm, '').trim();
    if (host.flushMessagePreparation) await host.flushMessagePreparation();
    recheck(host, guard);
    // The source's second macro pass can persist chat variables. Read its latest header.
    const document = messageDocument(guard, host), metadata = document.rows[0].chat_metadata as JsonObject;
    // Source counts the processed user text before bias removes remaining macros.
    const tokenCount = user && object(guard.identity.settings.power_user) && guard.identity.settings.power_user.message_token_count_enabled
        ? await countSourceTokens(runtimeSession(guard), { text: user.text, padding: 0 }, signal)
        : undefined;
    if (tokenCount !== undefined) {
        if (host.flushSettings && host.flushMessagePreparation) await host.flushSettings();
        assertDocumentCurrent(host, guard);
    }
    let insertAt = Number(options.at);
    if (options.messageBias === undefined && !Number.isNaN(insertAt) && (insertAt < 0 || Object.is(insertAt, -0))) insertAt += document.messages.length;
    const redraw = insertAt >= 0 && insertAt <= document.messages.length;
    if (!redraw) insertAt = document.messages.length;
    const now = Date.now();
    const extra: JsonObject = {};
    if (tokenCount !== undefined) extra.token_count = tokenCount;
    if (type === 'narrator' || type === 'comment') extra.type = type;
    if (type === 'user' && bias) extra.bias = bias;
    if (type === 'narrator' || type === 'assistant') extra.bias = bias.trim().length ? bias : null;
    if (type !== 'user') extra.gen_id = now;
    extra.isSmallSys = ['on', 'true', '1'].includes(String(options.compact).trim().toLowerCase());
    if (type !== 'user') { extra.api = 'manual'; extra.model = 'slash command'; }
    if (user && host.manualAttachments) Object.assign(extra, host.manualAttachments);
    const message: JsonObject = {
        name: assistant ? assistant.name : user ? user.name : type === 'comment' ? 'Note' : options.name ?? (metadata.narrator_name || 'System'),
        is_user: type === 'user',
        is_system: type === 'user' ? false : type === 'comment' || (bias && !sourceText.replace(/\{\{[\s\S]*?\}\}/gm, '').trim().length),
        send_date: new Date(now).toISOString(), mes: text, extra,
    };
    if (guard.temporary) message.is_system = Boolean(message.is_system);
    if (assistant) {
        if (assistant.forceAvatar !== undefined) message.force_avatar = assistant.forceAvatar;
        if (assistant.originalAvatar !== undefined) message.original_avatar = assistant.originalAvatar;
        message.swipe_id = 0;
        message.swipes = [text];
        message.swipe_info = [{ send_date: message.send_date, gen_started: null, gen_finished: null, extra: { ...extra } }];
    } else if (user?.avatar !== undefined) message.force_avatar = `/thumbnail?type=persona&file=${encodeURIComponent(user.avatar)}`;
    else if (!user) message.force_avatar = type === 'comment' ? 'img/quill.png' : 'img/five.png';
    metadata.tainted = true;
    // Native listeners receive the source position; the reviewed browser reports the stored index.
    const index = Math.trunc(insertAt);
    document.rows.splice(index + 1, 0, message);
    let raw: string | undefined;
    if (host.publishManualMessage) await host.publishManualMessage(index, redraw, message, () => writeDocument(host, guard, document.rows));
    else raw = writeDocument(host, guard, document.rows);
    const args = assistant ? [insertAt, 'command'] : [insertAt];
    await host.emit(assistant ? event_types.MESSAGE_RECEIVED : event_types.MESSAGE_SENT, args);
    recheck(host, guard);
    // The separately approved browser path owns its own publication and render events.
    const pending = raw !== undefined && host.refreshChatView?.({ raw });
    if (pending) {
        const view = await pending;
        recheck(host, guard);
        if (view.nodes.some(node => node.messageId === index)) {
            // Narrator and comment use the user event even though is_user is false.
            await host.emit(assistant ? event_types.CHARACTER_MESSAGE_RENDERED : event_types.USER_MESSAGE_RENDERED, args, undefined, view.assertCurrent);
            recheck(host, guard);
        }
        view.assertCurrent();
    }
    return message;
}

async function publishSlashSwipe(host: NativeHelperHost, guard: Guard, rows: ChatRow[], selected: boolean, deletion?: { swipeId: number; newSwipeId: number }, index = rows.length - 2) {
    const prepared = prepareDocumentPublication(host, guard, rows);
    if (host.publishSlashSwipe) {
        // Browser presentation owns its acknowledgement, including cleared timestamps.
        const message = JSON.parse(prepared.raw.slice(prepared.raw.lastIndexOf('\n') + 1));
        await host.publishSlashSwipe(index, message, Boolean(deletion), selected, prepared.publish);
        recheck(host, guard);
    } else prepared.publish();
    if (deletion) {
        await host.emit('message_swipe_deleted', [{ messageId: index, ...deletion }]);
        recheck(host, guard);
    }
    // A counter-only update also invalidates the displayed revision. Swipe
    // selection has its own event, not a user/character rendered callback.
    const raw = host.publishSlashSwipe ? undefined : prepared.raw;
    if (selected) await refreshSlashMutation(host, guard, raw, 'message_swiped', index);
    else await refreshSlashMutation(host, guard, raw);
}

/** Source /addswipe; no regex pass, provider call or synthetic rendered event. */
export async function addNativeChatSwipe(host: NativeHelperHost, input: string, switchValue: unknown): Promise<string> {
    const guard = guardFor(host), document = messageDocument(guard, host);
    const index = document.messages.length - 1, message = document.messages[index];
    if (!message || !input || message.is_user || message.is_system) {
        host.diagnostic('Cannot add a swipe without text and a visible non-user message.');
        return '';
    }
    if (!Array.isArray(message.swipes)) { message.swipes = [message.mes]; message.swipe_info = [{}]; message.swipe_id = 0; }
    const swipes = message.swipes as unknown[];
    const slots: Record<number, unknown> = swipeSlots(message.swipe_info) ?? (message.swipe_info = swipes.map(() => ({})));
    const bias = extractMessageBias(input);
    const now = Date.now(), newSwipeId = swipes.length;
    swipes.push(input);
    slots[newSwipeId] = {
        send_date: new Date(now).toISOString(), gen_started: null, gen_finished: null,
        extra: { bias, gen_id: now, api: 'manual', model: 'slash command' },
    };
    const variables = swipeSlots(message.variables);
    if (variables) {
        if (Array.isArray(variables)) while (variables.length < newSwipeId) variables.push({});
        variables[newSwipeId] = {};
    }
    const select = ['on', 'true', '1'].includes(String(switchValue).trim().toLowerCase());
    if (select) selectNativeSlashSwipe(message, newSwipeId);
    await publishSlashSwipe(host, guard, document.rows, select);
    return String(newSwipeId);
}

/** Source /delswipe uses a 1-based argument and a 0-based result/event payload. */
export async function deleteNativeChatSwipe(host: NativeHelperHost, input: string): Promise<string> {
    const guard = guardFor(host), document = messageDocument(guard, host);
    const index = document.messages.length - 1;
    const supplied = input && !Number.isNaN(Number(input)) ? Number(input) - 1 : null;
    return removeSourceSwipe(host, guard, document.rows, index, supplied);
}

function removeSwipeSlot(slots: unknown, index: number, remaining: number) {
    if (Array.isArray(slots)) {
        slots.splice(index, 1);
    } else if (object(slots)) {
        // Legacy maps can be sparse and carry unrelated keys. Move only actual swipe slots.
        for (let i = index; i < remaining; i++) {
            if (Object.hasOwn(slots, i + 1)) slots[i] = slots[i + 1];
            else delete slots[i];
        }
        delete slots[remaining];
    }
}

async function removeSourceSwipe(host: NativeHelperHost, guard: Guard, rows: ChatRow[], index: number, supplied: number | null): Promise<string> {
    const message = index >= 0 ? rows[index + 1] : undefined;
    const invalid = () => { host.diagnostic('No valid removable swipe was selected.'); return 'undefined'; };
    if (supplied !== null && (!Number.isInteger(supplied) || supplied < 0)) return invalid();
    if (!message || !Array.isArray(message.swipes) || message.swipes.length <= 1) return invalid();
    // Never clamp a bad stored selection into a different deletion target.
    const current = parseHelperSwipeIndex(message.swipe_id ?? (supplied === null ? undefined : 0));
    if (current === undefined || current >= message.swipes.length) return invalid();
    const swipeId = supplied ?? current;
    if (swipeId >= message.swipes.length) return invalid();
    message.swipes.splice(swipeId, 1);
    removeSwipeSlot(message.swipe_info, swipeId, message.swipes.length);
    removeSwipeSlot(message.variables, swipeId, message.swipes.length);
    const newSwipeId = swipeId < current ? current - 1 : swipeId > current ? current : Math.min(swipeId, message.swipes.length - 1);
    message.swipe_id = newSwipeId;
    if (swipeId === current) selectNativeSlashSwipe(message, newSwipeId);
    (rows[0].chat_metadata as JsonObject).tainted = true;
    await publishSlashSwipe(host, guard, rows, swipeId === current, { swipeId, newSwipeId }, index);
    return String(newSwipeId);
}

type SwipeDirection = 'left' | 'right';
type SwipeOptions = { source?: string; repeated?: boolean; message?: ChatRow; forceMesId?: number; forceSwipeId?: number };

async function withSwipe(host: NativeHelperHost, perform: () => Promise<void>) {
    const state = host.swipeState;
    if (!state) return perform();
    if (state.active) return;
    state.active = true;
    try { await perform(); }
    finally { state.active = false; }
}

/** Both entry points navigate a private snapshot. No branch edits escape a failed overswipe. */
function navigateSwipe(message: ChatRow, direction: SwipeDirection, index: number, count: number, metadata: JsonObject, forced?: number, repeated = false) {
    if (message.swipe_id === undefined) {
        message.swipe_id = 0;
        if (message.swipes === undefined) {
            message.swipes = [message.mes ?? ''];
            message.swipe_info = [{ send_date: message.send_date, gen_started: message.gen_started, gen_finished: message.gen_finished, extra: clone(message.extra) }];
        }
    }
    const current = parseHelperSwipeIndex(message.swipe_id), swipes = message.swipes;
    if (current === undefined || !Array.isArray(swipes) || current >= swipes.length || swipes.some(value => typeof value !== 'string')) {
        throw new ApiError(422, 'storage', 'Cannot navigate invalid swipe data. Inspect the message before changing its selection.');
    }
    if (repeated && current === (direction === 'left' ? 0 : swipes.length - 1)) return false;
    let next = forced ?? current + (direction === 'left' ? -1 : 1);
    if (direction === 'left') next = next < 0 ? swipes.length - 1 : Math.min(next, swipes.length - 1);
    else if (next < 0) next = 0;
    else if (next >= swipes.length) {
        const extra = object(message.extra) ? message.extra : {};
        const pristine = index === 0 && !metadata.tainted;
        const behavior = typeof extra.overswipe_behavior === 'string' ? extra.overswipe_behavior
            : extra.swipeable === false || extra.isSmallSys ? 'none'
                : pristine ? 'pristine_greeting' : !message.is_user && !message.is_system ? 'regenerate' : 'loop';
        if (behavior === 'none') next = current;
        else if (behavior === 'loop' || behavior === 'pristine_greeting') next = 0;
        else throw new ApiError(422, 'unsupported', '/swipe cannot start overswipe generation or edit a generation branch in Headless. No swipe was changed.');
    }
    // Capture ad-hoc edits to the branch being left, retaining opaque info fields.
    if (next !== current && message.swipe_info == null) {
        const timing = { send_date: message.send_date, gen_started: message.gen_started, gen_finished: message.gen_finished, extra: {} };
        if (Buffer.byteLength(serializeChatRow(timing)) * swipes.length > 8 * 1024 * 1024) {
            throw new ApiError(413, 'validation', 'Swipe metadata exceeds the 8 MiB chat publication limit.');
        }
        message.swipe_info = swipes.map(() => ({ ...timing }));
    }
    const slots = swipeSlots(message.swipe_info);
    if (!slots && message.swipe_info != null) throw new ApiError(422, 'storage', 'Cannot navigate invalid swipe metadata.');
    if (next !== current && slots && slots[current] == null && (message.send_date !== undefined || message.gen_started !== undefined
        || message.gen_finished !== undefined || object(message.extra) && Object.keys(message.extra).length)) slots[current] = {};
    const info = slots?.[current];
    if ((metadata.tainted || count > 1) && typeof message.mes === 'string') swipes[current] = message.mes;
    if (object(info)) {
        info.send_date = message.send_date;
        info.gen_started = message.gen_started;
        info.gen_finished = message.gen_finished;
        info.extra = clone(message.extra);
    }
    if (next !== current) selectNativeSlashSwipe(message, next);
    return next !== current;
}

/** Persist source /swipe navigation only; overswipe generation needs a separate admission. */
export async function swipeNativeChatMessage(host: NativeHelperHost, direction: SwipeDirection): Promise<string> {
    await withSwipe(host, async () => {
        const guard = guardFor(host), document = messageDocument(guard, host);
        const index = document.messages.length - 1, message = document.messages[index];
        if (!message) return;
        const before = JSON.stringify(message);
        const changed = navigateSwipe(message, direction, index, document.messages.length, document.rows[0].chat_metadata as JsonObject);
        if (changed || JSON.stringify(message) !== before) await publishSlashSwipe(host, guard, document.rows, changed);
    });
    return '';
}

function normalizeIndex(id: number, length: number) {
    if (!Number.isInteger(id)) throw new ApiError(400, 'validation', 'message_id must be an integer.');
    return id < 0 ? length + id : id;
}

function clampIndex(id: number, length: number) {
    return Math.max(0, Math.min(length, id));
}

function parseRange(input: string | number, length: number) {
    const text = String(input);
    const clamp = (value: number) => clampIndex(value < 0 ? length + value : value, Math.max(0, length - 1));
    let start: number;
    let end: number;
    if (/^-?\d+$/.test(text)) {
        start = end = clamp(Number(text));
    } else {
        const match = text.match(/^(-?\d+)-(-?\d+)$/);
        if (!match) return null;
        [start, end] = [Number(match[1]), Number(match[2])].map(clamp).sort((a, b) => a - b);
    }
    return { start, end };
}

function roleOf(message: ChatRow): OutputRole {
    if (message.extra && object(message.extra) && message.extra.type === 'narrator') return message.is_user ? 'unknown' : 'system';
    if (message.is_user) return 'user';
    return 'assistant';
}

function swipeArrays(message: ChatRow) {
    const sourceSwipes = Array.isArray(message.swipes) ? message.swipes : [message.mes];
    const sourceData = (message.variables ?? [{}]) as Record<number, unknown>;
    const sourceInfo = (message.swipe_info ?? [message.extra ?? {}]) as Record<number, unknown>;
    const swipes = sourceSwipes.map(value => value ?? '');
    const swipesData = swipes.map((_, index) => sourceData[index] ?? {});
    const swipesInfo = swipes.map((_, index) => sourceInfo[index] ?? {});
    return { swipes, swipesData, swipesInfo };
}

function projectedMessage(message: ChatRow, messageId: number, includeSwipes: boolean) {
    const role = roleOf(message);
    const { swipes, swipesData, swipesInfo } = swipeArrays(message);
    const swipeId = (message.swipe_id ?? 0) as number;
    if (includeSwipes) {
        return {
            message_id: messageId,
            name: clone(message.name),
            role,
            is_hidden: clone(message.is_system),
            swipe_id: swipeId,
            swipes: clone(swipes),
            swipes_data: clone(swipesData),
            swipes_info: clone(swipesInfo),
        };
    }
    return {
        message_id: messageId,
        name: clone(message.name),
        role,
        is_hidden: clone(message.is_system),
        message: clone(message.mes ?? ''),
        data: clone(swipesData[swipeId]),
        extra: clone(swipesInfo[swipeId]),
        // These fields are retained for compatibility with older scripts.
        swipe_id: swipeId,
        swipes: clone(swipes),
        swipes_data: clone(swipesData),
    };
}

function getChatMessages(host: NativeHelperHost, range: string | number, { role = 'all', hide_state: hideState = 'all', include_swipes: includeSwipes = false }: GetChatMessagesOptions = {}, expandRange?: (range: string) => string) {
    const guard = guardFor(host);
    const text = range.toString();
    if (!expandRange && /\{\{[\s\S]*?\}\}/.test(text)) throw new ApiError(501, 'unsupported', 'Native macro expansion is unavailable for chat message ranges.');
    const expandedRange = expandRange ? expandRange(text) : text;
    recheck(host, guard);
    const messages = readMessages(guard, host);
    const parsed = parseRange(expandedRange, messages.length);
    if (!parsed) return [];
    return messages.slice(parsed.start, parsed.end + 1).map((message, index) => ({ message, id: parsed.start + index }))
        .filter(({ message }) => (role === 'all' || roleOf(message) === role) && (hideState === 'all' || (hideState === 'hidden') === message.is_system))
        .map(({ message, id }) => projectedMessage(message, id, Boolean(includeSwipes)));
}
function updateSwipeArrays(message: ChatRow, input: ChatMessageInput) {
    const suppliedLengths = [input.swipes?.length, input.swipes_data?.length, input.swipes_info?.length].filter((length): length is number => length !== undefined);
    const length = suppliedLengths.length ? Math.max(...suppliedLengths) : Array.isArray(message.swipes) ? message.swipes.length : 1;
    const suppliedSwipes = input.swipes ?? message.swipes as string[] | undefined ?? [String(message.mes ?? '')];
    const suppliedData = input.swipes_data ?? message.variables as JsonObject[] | undefined ?? [{}];
    const suppliedInfo = input.swipes_info ?? message.swipe_info as JsonObject[] | undefined ?? [{}];
    const swipes = Array.from({ length }, (_, index) => suppliedSwipes[index] ?? '');
    const swipesData = Array.from({ length }, (_, index) => suppliedData[index] ?? {});
    const swipesInfo = Array.from({ length }, (_, index) => suppliedInfo[index] ?? {});
    const swipeId = Math.max(0, Math.min(length - 1, input.swipe_id ?? helperMessageSwipeIndex(message.swipe_id)));
    message.swipes = clone(swipes);
    message.variables = clone(swipesData);
    message.swipe_info = clone(swipesInfo);
    message.swipe_id = swipeId;
    message.mes = swipes[swipeId];
    message.extra = clone(swipesInfo[swipeId]);
}

function updateMessage(message: ChatRow, input: ChatMessageInput) {
    if (object(message.variables)) {
        const variables = message.variables;
        const swipes = Array.isArray(message.swipes) ? message.swipes.length : 1;
        message.variables = Array.from({ length: swipes }, (_, index) => variables[index] ?? {});
        if (Array.isArray(message.swipe_info)) while (message.swipe_info.length < swipes) message.swipe_info.push({});
    }
    if (input.name !== undefined) message.name = input.name;
    if (input.role !== undefined) {
        message.is_user = input.role === 'user';
        if (input.role === 'system') {
            const extra = object(message.extra) ? message.extra : {};
            extra.type = 'narrator';
            message.extra = extra;
        } else if (object(message.extra)) delete message.extra.type;
    }
    if (input.is_hidden !== undefined) message.is_system = input.is_hidden;
    const hasCurrentFields = Object.hasOwn(input, 'message') || Object.hasOwn(input, 'data');
    if (hasCurrentFields) {
        const swipeId = helperMessageSwipeIndex(message.swipe_id);
        if ((swipeId + 1) * 3 > 8 * 1024 * 1024) throw new ApiError(413, 'validation', 'Swipe expansion exceeds the 8 MiB chat publication limit.');
        if (input.message !== undefined) {
            message.mes = input.message;
            const swipes = Array.isArray(message.swipes) ? message.swipes as unknown[] : undefined;
            if (swipes) {
                while (swipes.length <= swipeId) swipes.push('');
                swipes[swipeId] = input.message;
            }
        }
        if (input.data !== undefined) {
            const variables = Array.isArray(message.variables)
                ? message.variables as unknown[]
                : Array.from({ length: Array.isArray(message.swipes) ? message.swipes.length : 1 }, () => ({}));
            message.variables = variables;
            while (variables.length <= swipeId) variables.push({});
            variables[swipeId] = clone(input.data);
        }
        if (input.extra !== undefined) {
            message.extra = clone(input.extra);
            const existingSwipeInfo = message.swipe_info;
            if (Array.isArray(existingSwipeInfo)) {
                const swipeInfo = existingSwipeInfo as unknown[];
                while (swipeInfo.length <= swipeId) swipeInfo.push({});
                swipeInfo[swipeId] = clone(input.extra);
            } else if (object(existingSwipeInfo)) {
                existingSwipeInfo[String(swipeId)] = clone(input.extra);
            } else {
                const length = Math.max(swipeId + 1, Array.isArray(message.swipes) ? message.swipes.length : 1);
                message.swipe_info = Array.from({ length }, (_, index) => index === swipeId ? clone(input.extra) : {});
            }
        }
    } else if (input.swipe_id !== undefined || input.swipes !== undefined || input.swipes_data !== undefined || input.swipes_info !== undefined) {
        updateSwipeArrays(message, input);
    }
}

function mergeInputs(inputs: ChatMessageInput[], length: number) {
    const merged = new Map<number, ChatMessageInput>();
    for (const input of inputs) {
        const id = normalizeIndex(input.message_id, length);
        if (id < 0 || id >= length) continue;
        merged.set(id, { ...(merged.get(id) ?? { message_id: id }), ...input, message_id: id });
    }
    return [...merged.values()].sort((a, b) => a.message_id - b.message_id);
}

async function publishWithRefresh(host: NativeHelperHost, prepared: PreparedChatMutation, refresh: string | undefined) {
    if (refresh === 'all' && host.reloadCurrentChat) {
        await host.reloadCurrentChat({ publish: () => prepared.publish() });
        if (prepared.presentation && 'inserted' in prepared.presentation.affected) {
            const { guard, rows, affected } = prepared.presentation;
            for (let id = affected.from; id < affected.from + (affected.inserted ?? 0); id++) {
                recheck(host, guard);
                const event = rows[id + 1].is_user ? event_types.MESSAGE_SENT : event_types.MESSAGE_RECEIVED;
                await host.emit(event, [id, 'extension']);
                recheck(host, guard);
            }
        }
        return;
    }
    if (!prepared.publish() || refresh === 'none' || refresh === 'all' || !prepared.presentation) return;
    const { guard, rows, affected } = prepared.presentation;
    const pending = host.refreshChatView?.(prepared.presentation);
    const view = pending && await pending;
    if (view) recheck(host, guard);
    if (refresh === 'display_current') return;

    // JSONL rows here always include an internal header, even for headerless groups.
    const start = 'from' in affected ? affected.from : 0;
    const insertedEnd = start + ('from' in affected ? affected.inserted ?? 0 : 0);
    for (let id = start; id < insertedEnd; id++) {
        recheck(host, guard);
        const event = rows[id + 1].is_user ? event_types.MESSAGE_SENT : event_types.MESSAGE_RECEIVED;
        await host.emit(event, [id, 'extension'], undefined, view?.assertCurrent);
        recheck(host, guard);
    }
    if (!view) return;
    for (const { messageId: id } of view.nodes) {
        if ('ids' in affected ? !affected.ids.has(id) : id < start) continue;
        await emitRendered(host, id, rows[id + 1], view.assertCurrent);
    }
}

function emitRendered(host: NativeHelperHost, id: number, row: ChatRow, assertCurrent: () => void) {
    const event = row.is_user ? event_types.USER_MESSAGE_RENDERED : event_types.CHARACTER_MESSAGE_RENDERED;
    return host.emit(event, [id], undefined, assertCurrent);
}

function committedDisplaySnapshot(host: NativeHelperHost, guard: Guard) {
    if (host.readStagedChatMessages?.()) throw new ApiError(409, 'conflict', 'Cannot display unpublished group messages.');
    const { file, group } = selectedChat(host, guard, false);
    return group?.snapshot ?? readTranscriptSnapshot(guard.session.directories.chats, file, true);
}

/** Regex changes redraw the latest committed page, not a pinned edit. */
export async function notifyNativeRegexRefresh(host: NativeHelperHost, assertScheduled: () => void) {
    const guard = guardFor(host);
    const pending = host.refreshChatView?.();
    if (!pending) return host.emit(event_types.CHAT_CHANGED, [guard.selection.chatId]);
    const view = await pending;
    const assertCurrent = () => { assertScheduled(); view.assertCurrent(); };
    assertCurrent();
    recheck(host, guard);
    const snapshot = committedDisplaySnapshot(host, guard);
    if (snapshot.revision !== view.revision) throw new ApiError(409, 'conflict', 'The chat changed after the regex redraw.');
    for (const { messageId } of view.nodes) {
        await emitRendered(host, messageId, snapshot.messages[messageId], assertCurrent);
    }
    await host.emit(event_types.CHAT_CHANGED, [guard.selection.chatId], undefined, assertCurrent);
}

type DisplayMessageOptions = { message_id?: number | 'last' | 'last_user' | 'last_char' };
type SourceDisplayRole = { name: string; is_user: boolean; is_system: boolean; reasoning: boolean };

/** Source role overrides never select a different saved speaker or grant regex scopes. */
export function createSourceMessageFormatting(host: NativeHelperHost) {
    return async (text: string, name = '', system = false, user = false, id = -1, overrides: unknown = {}, reasoning = false) => {
        host.assertActive();
        if (text === '') return '';
        if (typeof name !== 'string' || Buffer.byteLength(name) > 4096 || typeof system !== 'boolean' || typeof user !== 'boolean'
            || typeof reasoning !== 'boolean' || !Number.isSafeInteger(id) || id < -1) {
            throw new ApiError(400, 'validation', 'Invalid messageFormatting role or message ID.');
        }
        if (!object(overrides) || Reflect.ownKeys(overrides).length) throw new ApiError(422, 'unsupported', 'Native messageFormatting does not accept sanitizer overrides.');
        return formatAsDisplayedMessage(host, text, { message_id: id }, { name, is_system: system, is_user: user, reasoning });
    };
}

/** Match Helper selectors, but use the native transcript projection, not browser DOM hooks. */
async function formatAsDisplayedMessage(host: NativeHelperHost, text: string, { message_id: selector = 'last' }: DisplayMessageOptions = {}, role?: SourceDisplayRole) {
    if (typeof text !== 'string' || Buffer.byteLength(text) > 1024 * 1024) throw new ApiError(400, 'validation', 'Display text must be a string of at most 1 MiB.');
    if (!Number.isSafeInteger(selector) && selector !== 'last' && selector !== 'last_user' && selector !== 'last_char') {
        throw new ApiError(400, 'validation', 'message_id must be an integer, last, last_user or last_char.');
    }
    const guard = guardFor(host);
    if (host.readStagedChatMessages?.()) throw new ApiError(409, 'conflict', 'Cannot format unpublished group messages.');
    const { messages, rows, group, characterId, chatId } = messageDocument(guard, host, false, false);
    const detached = role !== undefined && selector === -1;
    // Helper first requires a completed row, then normalizes numeric offsets
    // against the full chat (including an in-progress final swipe).
    const last = role && typeof selector === 'number' ? selector : lastMessageIndex(messages);
    if (last === null) throw new ApiError(400, 'validation', 'No completed message is available.');
    const index = typeof selector === 'number' ? (selector < 0 && !detached ? messages.length + selector : selector)
        : selector === 'last' ? last : lastMessageIndex(messages, row => !row.is_system && Boolean(row.is_user) === (selector === 'last_user'));
    if (index === null || (!detached && index < 0) || index >= messages.length) throw new ApiError(400, 'validation', `No message matches message_id ${selector}.`);
    if (!text) return '';
    const row = detached ? { name: '', is_user: false, extra: undefined } : messages[index];
    const session = runtimeSession(guard);
    // The normalized worker transcript always includes the metadata row. Do not
    // evaluate the stored reasoning when the caller requested only a body.
    const message = { index: detached ? -1 : index + 1, mes: text, name: role?.name ?? row.name, is_user: role?.is_user ?? row.is_user, extra: { type: object(row.extra) ? row.extra.type : undefined } };
    let character, groupContext, missingSpeaker = false;
    let speakerId = characterId;
    if (group) {
        const members = await loadGroupCharacters(session, group.group);
        recheck(host, guard);
        const speaker = await resolveGroupMessageCharacter(session, members, row);
        character = speaker.character.data;
        speakerId = speaker.character.avatar.endsWith('.png') ? speaker.character.avatar.slice(0, -4) : '';
        groupContext = { group: group.group, characters: speaker.messageCharacters, characterIndex: speaker.characterIndex };
        missingSpeaker = speaker.missingSpeaker;
    } else character = guard.temporary ? { name: 'Assistant' } : (await readCharacter(session, characterId)).data;
    recheck(host, guard);
    const result = await runNativeText(session, character, rows, {
        mode: 'display', characterId: speakerId, chatId, groupContext, nativeContext: host.nativeContext ?? {}, messages: [message],
        sourceDisplay: { system: role?.is_system ?? Boolean(row.is_system), reasoning: role?.reasoning ?? false },
    }) as { messages: { html: string }[]; warnings: string[]; discardedVariableEffects: boolean };
    assertDocumentCurrent(host, guard, false);
    if (missingSpeaker) host.diagnostic('The message character is unavailable; character-scoped display rules cannot be applied.');
    for (const warning of result.warnings) host.diagnostic(warning);
    if (result.discardedVariableEffects) host.diagnostic('Display regex proposed variable changes; transcript reads never save these effects.');
    return highlightNativeCodeBlocks(result.messages[0].html);
}

async function refreshOneMessage(host: NativeHelperHost, id: number, element?: unknown) {
    if (element != null || !host.refreshChatView) return unsupportedRenderer();
    if (!Number.isSafeInteger(id) || id < 0) throw new ApiError(400, 'validation', 'refreshOneMessage requires a nonnegative message ID.');
    const guard = guardFor(host);
    const snapshot = committedDisplaySnapshot(host, guard);
    const row = snapshot.messages[id];
    if (!row) throw new ApiError(400, 'validation', 'Message ID is outside the selected chat.');
    const pending = host.refreshChatView(snapshot);
    if (!pending) return unsupportedRenderer();
    const view = await pending;
    recheck(host, guard);
    if (view.nodes.some(node => node.messageId === id)) await emitRendered(host, id, row, view.assertCurrent);
}

async function setChatMessages(host: NativeHelperHost, inputs: ChatMessageInput[], options: SetChatMessagesOptions = {}) {
    await publishWithRefresh(host, prepareSetChatMessages(host, inputs, false), options.refresh);
}

const legacyMacroResult = z.object({
    text: z.string(),
    macroEffects: z.object({ localDirty: z.boolean(), globalDirty: z.boolean(), metadata: z.record(z.string(), z.unknown()), globals: z.record(z.string(), z.unknown()), originalGlobalDigest: z.string() }),
    warnings: z.object({ macroWarnings: z.array(z.string()) }),
});

/** Legacy source edits deliberately bypass modern swipe normalization and storage regex. */
async function prepareLegacyChatMessage(host: NativeChatMutationHost, fieldValues: JsonObject | string, messageId: number, options: SetChatMessageOptions = {}, hooks?: Pick<NativeHelperHost, 'applyMacroLike' | 'diagnostic'>): Promise<PreparedChatMutation> {
    if (!Number.isSafeInteger(messageId)) throw new ApiError(400, 'validation', 'message_id must be a safe integer.');
    const fields = typeof fieldValues === 'string' ? { message: fieldValues } : fieldValues;
    if (!object(fields)) throw new ApiError(400, 'validation', 'field_values must be an object or string.');
    if (fields.message !== undefined && typeof fields.message !== 'string') throw new ApiError(400, 'validation', 'message must be text.');
    if (fields.data !== undefined && !object(fields.data)) throw new ApiError(400, 'validation', 'data must be an object.');
    const swipeId = options.swipe_id ?? 'current';
    if (swipeId !== 'current' && (!Number.isSafeInteger(swipeId) || swipeId < 0)) throw new ApiError(400, 'validation', "swipe_id must be 'current' or a non-negative safe integer.");
    const refresh = options.refresh ?? 'display_and_render_current';
    if (!['none', 'display_current', 'display_and_render_current', 'all'].includes(refresh)) throw new ApiError(400, 'validation', 'Invalid legacy refresh mode.');
    const guard = guardFor(host);
    const document = messageDocument(guard, host, true);
    const normalized = normalizeIndex(messageId, document.messages.length);
    if (normalized < 0 || normalized >= document.messages.length) return preparedChatMutation(host, guard, document.rows, true, false);
    const target = document.messages[normalized];
    const previous = helperMessageSwipeIndex(target.swipe_id);
    const targetSwipe = swipeId === 'current' ? previous : swipeId;
    const visibleSwipe = refresh === 'none' ? previous : targetSwipe;
    const swipes = target.swipes;
    if (swipes !== undefined && !Array.isArray(swipes)) throw new ApiError(422, 'storage', 'Message swipes must be an array.');
    const variables = target.variables;
    if (variables !== undefined && variables !== null && !Array.isArray(variables) && !object(variables)) throw new ApiError(422, 'storage', 'Message variables must be an array or object.');
    const expanding = swipeId !== 'current' && swipeId !== 0 && (!Array.isArray(swipes) || swipeId >= swipes.length);
    if (expanding && Array.isArray(swipes) && !Array.isArray(variables)) throw new ApiError(422, 'storage', 'Expanding existing swipes requires their variables array.');
    // Bound array growth before allocation; legacy numeric-keyed maps add only the selected key.
    const added = expanding ? targetSwipe + 1 - (Array.isArray(swipes) ? swipes.length : 1) : 0;
    const existingVariables = Array.isArray(variables) ? variables.length : 0;
    const variableLength = Math.max(expanding && !Array.isArray(swipes) ? targetSwipe + 1 : existingVariables + added, fields.data !== undefined ? targetSwipe + 1 : 0);
    const variableMap = object(variables) ? variables : undefined;
    const variableGrowth = variableMap && !expanding
        ? (fields.data !== undefined && !Object.hasOwn(variableMap, String(targetSwipe)) ? 1 : 0)
        : Math.max(0, variableLength - existingVariables);
    const swipeGrowth = added + (Array.isArray(swipes) && !expanding ? Math.max(0, targetSwipe + 1 - swipes.length) : 0);
    if ((swipeGrowth + variableGrowth) * 3 > 8 * 1024 * 1024) throw new ApiError(413, 'validation', 'Swipe expansion exceeds the 8 MiB chat publication limit.');
    // Source chooses fallback text before adding blank alternatives.
    const message = fields.message ?? (Array.isArray(swipes) ? swipes[targetSwipe] : undefined) ?? target.mes;
    const context = await messageMacroContext(host, guard, document.characterId);
    assertDocumentCurrent(host, guard);
    const session = runtimeSession(guard);
    const result = legacyMacroResult.parse(await runNativeText(session, context.character, document.rows, {
        ...context.options, mode: 'macro', text: message ?? '', type: '',
    }));
    assertDocumentCurrent(host, guard);
    const expanded = hooks ? hooks.applyMacroLike(String(result.text), { role: roleOf(target), message_id: normalized }) : String(result.text);
    assertDocumentCurrent(host, guard);
    if (expanding) {
        if (!Array.isArray(target.swipes)) {
            target.swipe_id = 0;
            target.swipes = [target.mes];
            target.variables = [{}];
        }
        const values = target.swipes as unknown[], variables = target.variables as unknown[];
        for (let index = values.length; index <= targetSwipe; index++) { values.push(''); variables.push({}); }
    }
    if (fields.data !== undefined) {
        target.variables ??= [];
        (target.variables as Record<number, unknown>)[targetSwipe] = clone(fields.data);
    }
    if (Array.isArray(target.swipes)) {
        target.swipes[targetSwipe] = expanded;
        target.swipe_id = visibleSwipe;
    }
    if (visibleSwipe === targetSwipe) target.mes = expanded;
    const effects = result.macroEffects;
    if (effects.localDirty) document.rows[0].chat_metadata = { ...document.rows[0].chat_metadata as JsonObject, ...effects.metadata };
    const replacements = [{ messageId: normalized, message: target }];
    if (effects.localDirty && guard.headerPresent) replacements.push({ messageId: -1, message: document.rows[0] });
    // Serialize the entire final JSONL, including local effects, before any global write.
    const publication = prepareDocumentPublication(host, guard, document.rows, replacements, !effects.localDirty);
    const assertCurrent = () => {
        assertDocumentCurrent(host, guard);
        if (effects.globalDirty) {
            const globals = readSettings(session.directories).extension_settings?.variables?.global ?? {};
            const digest = crypto.createHash('sha256').update(JSON.stringify(globals)).digest('hex');
            if (digest !== effects.originalGlobalDigest) throw new ApiError(409, 'conflict', 'Global macro variables changed during message preparation. Inspect state before another attempt.');
        }
    };
    return {
        changed: true, assertCurrent,
        presentation: hooks && refresh !== 'none' && refresh !== 'all'
            ? { raw: publication.raw, guard, rows: document.rows, affected: { ids: new Set([normalized]) } } : undefined,
        publish() {
            assertCurrent();
            try {
                if (effects.globalDirty) persistMacroEffects(session, null, document.rows, { ...effects, localDirty: false });
                publication.publish();
            } catch {
                throw new ApiError(503, 'unknown', 'Message publication could not be confirmed after macro evaluation. Inspect the chat and variables; do not retry.');
            }
            for (const warning of result.warnings.macroWarnings) hooks?.diagnostic(String(warning));
            return true;
        },
    };
}

async function setChatMessage(host: NativeHelperHost, fieldValues: JsonObject | string, messageId: number, options: SetChatMessageOptions = {}) {
    const refresh = options.refresh;
    const prepared = await prepareLegacyChatMessage(host, fieldValues, messageId, options, host);
    if (prepared.changed) await publishWithRefresh(host, prepared, refresh);
}

function createRow(sessionUser: string, characterName: string, input: ChatMessageCreating): ChatRow {
    const row: ChatRow = {
        name: input.name ?? (input.role === 'system' ? 'system' : input.role === 'user' ? sessionUser : characterName),
        is_user: input.role === 'user',
        is_system: input.is_hidden ?? false,
        mes: input.message,
    };
    if (input.role === 'system') row.extra = { type: 'narrator' };
    if (input.extra !== undefined) row.extra = clone(input.extra);
    if (input.data !== undefined) row.variables = [clone(input.data)];
    return row;
}

function preparedChatMutation(host: NativeChatMutationHost, guard: Guard, rows: ChatRow[], preserveRaw: boolean, changed: boolean, affected?: AffectedRows, onPublished?: (raw: string) => void): PreparedChatMutation {
    const publication = changed ? prepareDocumentPublication(host, guard, rows, undefined, preserveRaw) : undefined;
    return {
        changed,
        presentation: publication && affected ? { raw: publication.raw, guard, rows, affected } : undefined,
        assertCurrent() { assertDocumentCurrent(host, guard); },
        publish() {
            if (!publication) return false;
            publication.publish();
            onPublished?.(publication.raw);
            return true;
        },
    };
}

function prepareSetChatMessages(host: NativeChatMutationHost, inputs: ChatMessageInput[], preserveRaw: boolean) {
    if (!Array.isArray(inputs)) throw new ApiError(400, 'validation', 'chat_messages must be an array.');
    const guard = guardFor(host);
    const document = messageDocument(guard, host, preserveRaw);
    let changed = !preserveRaw;
    const merged = mergeInputs(inputs, document.messages.length);
    for (const input of merged) {
        const message = document.messages[input.message_id];
        const before = preserveRaw ? JSON.stringify(message) : undefined;
        updateMessage(message, input);
        if (!changed && before !== JSON.stringify(message)) changed = true;
    }
    return preparedChatMutation(host, guard, document.rows, preserveRaw, changed,
        preserveRaw || !merged.length ? undefined : { ids: new Set(merged.map(input => input.message_id)) });
}
/** Shared raw save shape, before browser admission or native publication. */
export function validateChatSave(messages: unknown, metadata: unknown) {
    const record = (value: unknown, name: string): JsonObject => {
        if (!object(value) || Object.getPrototypeOf(value) !== Object.prototype) throw new ApiError(400, 'validation', name + ' must be a plain object.');
        return value;
    };
    const data = record(metadata, 'chat.save metadata');
    if (Object.hasOwn(data, 'variables')) record(data.variables, 'chat.save metadata.variables');
    if (!Array.isArray(messages) || messages.length > 10_000) throw new ApiError(400, 'validation', 'chat.save messages must be an array of at most 10000 messages.');
    for (const value of messages) {
        const message = record(value, 'chat.save message');
        if (Object.hasOwn(message, 'chat_metadata')) throw new ApiError(400, 'validation', 'chat.save messages cannot contain metadata headers.');
        if (typeof message.mes !== 'string') throw new ApiError(400, 'validation', 'chat.save message mes must be text.');
        if (message.name !== undefined && typeof message.name !== 'string') throw new ApiError(400, 'validation', 'name must be text.');
        for (const field of ['is_user', 'is_system']) {
            if (message[field] !== undefined && typeof message[field] !== 'boolean') throw new ApiError(400, 'validation', field + ' must be a boolean.');
        }
    }
}

type ChatDraftBinding = {
    selection: HelperSelection; revision: string; groupRevision?: string; userName: string; characterAvatar: string;
};
function sameDraft(binding: ChatDraftBinding, guard: Guard, revision: string, groupRevision?: string) {
    return binding.revision === revision && binding.groupRevision === groupRevision && sameSelection(binding.selection, guard.selection)
        && binding.userName === guard.identity.userName && binding.characterAvatar === guard.identity.characterAvatar;
}

/** One mutable view per script, never a reference to stored rows or pending greeting effects. */
export function createSourceChatDraft(host: NativeHelperHost, assertInvocation: () => void, report: (error: unknown) => void, ignored?: SourceChatIgnoreState) {
    type Draft = ChatDraftBinding & { messages: ChatRow[]; metadata: JsonObject; redacted: boolean; syncIgnored?: () => void };
    let draft: Draft | undefined;
    const mediaAccessors = new WeakMap<object, string[]>();
    const timers = new Map<'chat' | 'metadata', ReturnType<typeof setTimeout>>();
    const cancelTimer = (kind: 'chat' | 'metadata') => { clearTimeout(timers.get(kind)); timers.delete(kind); };
    const cancel = () => { cancelTimer('chat'); cancelTimer('metadata'); };
    const release = () => { cancel(); draft = undefined; };
    host.own?.(release);

    const readCurrent = (): Draft => {
        const guard = guardFor(host);
        if (guard.temporary) {
            const revision = guard.temporary.revision;
            if (draft && sameDraft(draft, guard, revision)) return draft;
            release();
            const [header, ...messages] = guard.temporary.rows();
            const { userName, characterAvatar } = guard.identity;
            return draft = { selection: guard.selection, revision, userName, characterAvatar, redacted: false,
                messages, metadata: header.chat_metadata as JsonObject };
        }
        const selected = selectedChat(host, guard, false);
        const snapshot = selected.group?.snapshot ?? readTranscriptSnapshot(guard.session.directories.chats, selected.file);
        const groupRevision = selected.group?.groupRevision;
        if (draft && sameDraft(draft, guard, snapshot.revision, groupRevision)) return draft;
        release();
        const data = { messages: snapshot.messages, metadata: snapshot.chatMetadata };
        const redacted = Boolean(hasCredentialValues(data));
        const visible: typeof data = redacted ? publicConfiguration(data) : data;
        const { userName, characterAvatar } = guard.identity;
        draft = { selection: guard.selection, revision: snapshot.revision, groupRevision, userName, characterAvatar, redacted,
            ...visible };
        return draft;
    };
    const current = (): Draft => {
        const view = readCurrent();
        view.syncIgnored ??= ignored?.bind(view.messages, host.assertActive);
        view.syncIgnored?.();
        return view;
    };
    const writable = () => {
        host.assertActive();
        assertInvocation();
        if (host.readStagedChatMessages?.()) throw new ApiError(409, 'conflict', 'Cannot save a staged group greeting.');
        const view = draft ?? current();
        if (view.redacted) throw new ApiError(409, 'conflict', 'Cannot replace a redacted chat draft.');
        return view;
    };
    const detach = (view: Draft) => {
        const data = detachBoundedJson({ messages: view.messages, metadata: view.metadata }, 8 * 1024 * 1024, 'Chat data', true, mediaAccessors, ignored ? Symbol.for('ignore') : undefined) as Pick<Draft, 'messages' | 'metadata'>;
        validateChatSave(data.messages, data.metadata);
        if (hasCredentialValues(data)) throw new ApiError(400, 'validation', 'Chat drafts cannot contain credentials.');
        return data;
    };
    const save = () => {
        const view = writable();
        // Both timers publish the entire draft. Never let the second retry a failed write.
        cancel();
        const data = detach(view);
        const prepared = prepareSaveChat(host, data.messages, data.metadata, view);
        if (prepared.changed) prepared.publish();
    };
    const saveChatConditional = async () => { save(); };
    const schedule = (kind: 'chat' | 'metadata') => {
        const view = writable();
        cancelTimer(kind);
        timers.set(kind, setTimeout(() => {
            timers.delete(kind);
            if (draft !== view) return;
            try { save(); } catch (error) { report(error); }
        }, 1000));
    };
    // Looking up a display ID must not open, replace or flush a pending chat draft.
    const displayIndex = (message: object, revision: string) => {
        if (!draft || draft.revision !== revision) return undefined;
        const index = Array.prototype.indexOf.call(draft.messages, message);
        return index < 0 ? undefined : index;
    };
    const bindSwipe = (
        withDisplay: (operation: (scoped: NativeHelperHost, display: ReturnType<typeof createNativeDisplayApi>) => Promise<void>) => Promise<void>,
        swipesHidden: () => boolean,
        control: (mode: 'show' | 'hide' | 'refresh', hideCounters: boolean) => void,
    ) => {
        const state = () => { host.assertActive(); return host.swipeState?.active ? 'swiping' : 'none'; };
        const available = ({ selection, temporary, identity, session }: Guard, bypass = false) => {
            if (host.readStagedChatMessages?.() || !bypass && identity.settings.swipes !== undefined && !identity.settings.swipes) return false;
            const { characterId, groupId, chatId } = selection;
            return !!temporary || !!chatId && !!(groupId || characterId)
                && (bypass || !swipesHidden())
                && !hasActiveChatGeneration(session.handle, (groupId ?? characterId)!, chatId, groupId ? 'group' : 'character');
        };
        const isAllowed = () => {
            if (state() !== 'none') return false;
            const guard = guardFor(host);
            return available(guard) && readStoredMessages(guard).length > 0;
        };
        const to = async (_event: unknown, direction: SwipeDirection, { source, message, repeated, forceMesId, forceSwipeId }: SwipeOptions = {}) => {
            if (direction !== 'left' && direction !== 'right') throw new TypeError('Expected left or right swipe direction.');
            if (forceMesId != null && (!Number.isSafeInteger(forceMesId) || forceMesId < 0)) throw new RangeError('Invalid message index.');
            if (forceSwipeId != null && !Number.isSafeInteger(forceSwipeId)) throw new RangeError('Invalid swipe index.');
            if (source === 'delete' || source === 'back') throw new ApiError(422, 'unsupported', 'Internal deletion and rollback are not navigation operations.');
            const bypass = source === 'swipe_picker' || source === 'slash_command' || source === 'auto_swipe';
            await withDisplay((scoped, display) => withSwipe(scoped, async () => {
                const guard = guardFor(scoped);
                if (!available(guard, bypass)) return;
                const { rows, messages } = messageDocument(guard, scoped, true);
                if (!messages.length) return;
                if (!guard.temporary && !guard.selection.groupId && !guard.headerPresent) throw new ApiError(422, 'storage', 'Chat snapshot metadata header is missing.');
                const revision = guard.temporaryRevision ?? guard.rawTranscript!.revision;
                const surface = display.api.nativeDisplay.getSurface();
                if (surface.connected && surface.view.revision !== revision) throw new ApiError(409, 'conflict', 'Reload the changed transcript before swiping.');
                const view = draft;
                let index = forceMesId ?? messages.length - 1;
                if (view && sameDraft(view, guard, revision, guard.groupRevision)) {
                    if (view.redacted) throw new ApiError(409, 'conflict', 'Cannot swipe a redacted chat draft.');
                    const data = detach(view);
                    if (message != null) {
                        const id = Array.prototype.indexOf.call(view.messages, message);
                        if (id < 0 || forceMesId != null && forceMesId !== id) return;
                        index = id;
                    }
                    // A branch switch must neither flush unrelated pending edits nor discard them.
                    const target = data.messages[index];
                    if (target && messages[index]) data.messages[index] = messages[index];
                    if (!isDeepStrictEqual(data.messages, messages) || !isDeepStrictEqual(data.metadata, rows[0].chat_metadata)) {
                        throw new ApiError(409, 'conflict', 'Save unrelated chat draft changes before swiping.');
                    }
                    if (target) rows[index + 1] = messages[index] = target;
                } else if (message != null) return;
                else if (timers.size) throw new ApiError(409, 'conflict', 'The pending chat draft is stale. Reload before swiping.');
                const row = messages[index];
                if (!row || surface.connected && !surface.view.nodes.some(node => node.messageId === index)) return;
                const extra = object(row.extra) ? row.extra : {};
                if (!bypass && (index !== messages.length - 1 || row.is_user || extra.isSmallSys || extra.swipeable === false)) return;
                const before = serializeChatRow(row);
                const changed = navigateSwipe(row, direction, index, messages.length, rows[0].chat_metadata as JsonObject, forceSwipeId, source === 'keyboard' && repeated);
                if (!changed && serializeChatRow(row) === before) return;
                // Unlike the reviewed browser command, this may target a non-final row.
                const prepared = prepareDocumentPublication(scoped, guard, rows, [{ messageId: index, message: row }], true);
                prepared.publish();
                release();
                const refreshChatView: NativeHelperHost['refreshChatView'] = surface.connected ? expected => display.refreshChatView(expected, surface.handle.surfaceId) : undefined;
                const presentation = { ...scoped, refreshChatView };
                if (changed) await refreshSlashMutation(presentation, guard, prepared.raw, 'message_swiped', index);
                else await refreshSlashMutation(presentation, guard, prepared.raw);
            }));
        };
        return {
            state, isAllowed, to,
            show: () => control('show', false),
            hide: ({ hideCounters = false } = {}) => control('hide', hideCounters === true),
            refresh: (_updateCounters = false, _fade = true) => {
                assertInvocation();
                if (!readStoredMessages(guardFor(host)).length) return false;
                control('refresh', false);
            },
            left: (event?: unknown, { source, repeated, message }: SwipeOptions = {}) => to(event, 'left', { source, repeated, message }),
            right: (event?: unknown, { source, repeated, message }: SwipeOptions = {}) => to(event, 'right', { source, repeated, message }),
        };
    };
    return { current, release, displayIndex, bindSwipe, synchronizeIgnored: () => draft?.syncIgnored?.(), api: {
        ensureMessageMediaIsArray(message?: { extra?: JsonObject }) {
            host.assertActive();
            const extra = message?.extra;
            if (!extra || typeof extra !== 'object') return;
            migrateMessageExtra(extra);
            wrapLegacyMedia(extra, mediaAccessors, host);
        },
        getMediaDisplay(message?: { extra?: JsonObject }) {
            host.assertActive();
            const value = message?.extra?.media_display || readSettings(host.session().directories).power_user?.media_display;
            return value === 'gallery' ? 'gallery' : 'list';
        },
        getMediaIndex(message?: { extra?: JsonObject }) {
            host.assertActive();
            const extra = message?.extra;
            if (!Array.isArray(extra?.media)) return 0;
            // Source uses coercion for bounds checks but returns the original value.
            const index = extra.media_index as number;
            return isNaN(index) || index < 0 || index >= extra.media.length ? 0 : index;
        },
        updateChatMetadata(newValues: JsonObject, reset = false) {
            const view = writable();
            // Replace the root like the source; existing references keep the old root, nested values remain shared.
            view.metadata = reset ? { ...newValues } : { ...view.metadata, ...newValues };
        },
        saveChat: saveChatConditional, saveChatConditional, saveMetadata: saveChatConditional,
        saveMetadataDebounced: () => schedule('metadata'), cancelDebouncedMetadataSave: () => cancelTimer('metadata'),
        saveChatDebounced: () => schedule('chat'), cancelDebouncedChatSave: () => cancelTimer('chat'),
    } };
}

/** Replace the raw source snapshot, retaining only the existing opaque header fields. */
function prepareSaveChat(host: NativeChatMutationHost, messages: ChatRow[], metadata: JsonObject, binding?: ChatDraftBinding): PreparedChatMutation {
    // Admission has already bounded and validated every JSON value. This narrower bound
    // keeps full saves from bypassing the existing chat-variable document limit.
    if (Object.hasOwn(metadata, 'variables') && Buffer.byteLength(JSON.stringify(metadata.variables)) > 7_340_032) {
        throw new ApiError(400, 'validation', 'Variable document exceeds 7 MiB.');
    }
    const guard = guardFor(host);
    const document = messageDocument(guard, host, true);
    if (binding && !sameDraft(binding, guard, guard.temporaryRevision ?? guard.rawTranscript!.revision, guard.groupRevision)) {
        throw new ApiError(409, 'conflict', 'The chat draft is stale. Reload before saving.');
    }
    const changed = !isDeepStrictEqual(document.rows[0].chat_metadata, metadata) || !isDeepStrictEqual(document.messages, messages);
    const rows = changed ? [{ ...document.rows[0], chat_metadata: metadata }, ...messages] : document.rows;
    // Retained references stay writable only for the exact bytes we published.
    return preparedChatMutation(host, guard, rows, false, changed, undefined, binding ? raw => {
        binding.revision = guard.temporaryRevision ?? crypto.createHash('sha256').update(raw).digest('hex');
    } : undefined);
}

function prepareCreateChatMessages(host: NativeChatMutationHost, inputs: ChatMessageCreating[], options: CreateChatMessagesOptions, preserveRaw: boolean): PreparedChatMutation | Promise<PreparedChatMutation> {
    if (!Array.isArray(inputs)) throw new ApiError(400, 'validation', 'chat_messages must be an array.');
    const guard = guardFor(host);
    const document = messageDocument(guard, host, preserveRaw);
    const characterId = guard.selection.characterId;
    const prepare = (characterName: string) => {
        const created = inputs.map(input => createRow(guard.identity.userName, characterName, input));
        const requested = options.insert_at ?? options.insert_before ?? 'end';
        const rawIndex = requested === 'end' ? document.messages.length : requested;
        if (typeof rawIndex !== 'number' || !Number.isInteger(rawIndex)) throw new ApiError(400, 'validation', 'insert_before must be an integer or end.');
        const insertAt = clampIndex(rawIndex < 0 ? document.messages.length + rawIndex : rawIndex, document.messages.length);
        document.messages.splice(insertAt, 0, ...created);
        return preparedChatMutation(host, guard, [document.rows[0], ...document.messages], preserveRaw, !preserveRaw || created.length > 0,
            preserveRaw || !created.length ? undefined : { from: insertAt, inserted: created.length });
    };
    if (characterId && inputs.some(input => input.role === 'assistant' && input.name === undefined)) {
        return readCharacter(guard.session, characterId).then(character => {
            recheck(host, guard);
            return prepare(character.name);
        });
    }
    return prepare(guard.temporary ? 'Assistant' : characterId ?? '');
}

function prepareDeleteChatMessages(host: NativeChatMutationHost, ids: number[], preserveRaw: boolean) {
    if (!Array.isArray(ids)) throw new ApiError(400, 'validation', 'message_ids must be an array.');
    const guard = guardFor(host);
    const document = messageDocument(guard, host, preserveRaw);
    const normalized = [...new Set(ids.map(id => normalizeIndex(id, document.messages.length)).filter(id => id >= 0 && id < document.messages.length))].sort((a, b) => b - a);
    for (const id of normalized) document.messages.splice(id, 1);
    return preparedChatMutation(host, guard, [document.rows[0], ...document.messages], preserveRaw, normalized.length > 0,
        preserveRaw ? undefined : { from: normalized[normalized.length - 1] });
}

function prepareRotateChatMessages(host: NativeChatMutationHost, begin: number, middle: number, end: number, preserveRaw: boolean) {
    const guard = guardFor(host);
    const document = messageDocument(guard, host, preserveRaw);
    const start = clampIndex(normalizeIndex(begin, document.messages.length), document.messages.length);
    const finish = clampIndex(normalizeIndex(end, document.messages.length), document.messages.length);
    const pivot = Math.max(start, Math.min(finish, normalizeIndex(middle, document.messages.length)));
    const right = document.messages.splice(pivot, finish - pivot);
    document.messages.splice(start, 0, ...right);
    return preparedChatMutation(host, guard, [document.rows[0], ...document.messages], preserveRaw, right.length > 0 && (!preserveRaw || pivot > start),
        preserveRaw ? undefined : { from: start });
}

/** Prepare without writes or source events; the caller checks its whole plan after every await. */
export async function prepareNativeBrowserChatMutation(host: NativeChatMutationHost, operation: string, args: Record<string, unknown>): Promise<PreparedNativeBrowserChatMutation> {
    if (operation === 'chat.set') return prepareSetChatMessages(host, args.messages as ChatMessageInput[], true);
    if (operation === 'chat.save') return prepareSaveChat(host, args.messages as ChatRow[], args.metadata as JsonObject);
    if (operation === 'chat.set-legacy') return prepareLegacyChatMessage(host, args.fieldValues as JsonObject | string, args.messageId as number, (args.options ?? {}) as SetChatMessageOptions);
    if (operation === 'chat.create') return prepareCreateChatMessages(host, args.messages as ChatMessageCreating[], (args.options ?? {}) as CreateChatMessagesOptions, true);
    if (operation === 'chat.delete') return prepareDeleteChatMessages(host, args.messageIds as number[], true);
    if (operation === 'chat.rotate') return prepareRotateChatMessages(host, args.begin as number, args.middle as number, args.end as number, true);
    throw new ApiError(422, 'unsupported', 'Unsupported native chat mutation.');
}

async function createChatMessages(host: NativeHelperHost, inputs: ChatMessageCreating[], options: CreateChatMessagesOptions = {}) {
    const refresh = options.refresh;
    const candidate = prepareCreateChatMessages(host, inputs, options, false);
    const prepared = candidate instanceof Promise ? await candidate : candidate;
    await publishWithRefresh(host, prepared, refresh);
}

async function deleteChatMessages(host: NativeHelperHost, ids: number[], options: SetChatMessagesOptions = {}) {
    const prepared = prepareDeleteChatMessages(host, ids, false);
    if (prepared.changed) await publishWithRefresh(host, prepared, options.refresh);
}

async function rotateChatMessages(host: NativeHelperHost, begin: number, middle: number, end: number, options: SetChatMessagesOptions = {}) {
    await publishWithRefresh(host, prepareRotateChatMessages(host, begin, middle, end, false), options.refresh);
}

async function getChatHistoryBrief(host: NativeHelperHost, name: 'current' | string = 'current') {
    const guard = guardFor(host);
    return getNativeHelperCharacterHistoryBrief(host, name, () => recheck(host, guard));
}

async function getChatHistoryDetail(host: NativeHelperHost, data: unknown, isGroupChat = false) {
    const guard = guardFor(host);
    if (isGroupChat) {
        return getNativeGroupChatHistoryDetail(guard.session, data, () => recheck(host, guard));
    }
    const result = await getNativeHelperCharacterHistoryDetail(host, data, () => recheck(host, guard));
    recheck(host, guard);
    return result;
}

function unsupportedRenderer() {
    throw new ApiError(501, 'unsupported', UNSUPPORTED_RENDERER);
}
function unsupportedSlash() {
    throw new ApiError(501, 'unsupported', UNSUPPORTED_SLASH);
}

export function createNativeChatApi(host: NativeHelperHost, expandRange?: (range: string) => string,
    withDisplay: (operation: (scoped: NativeHelperHost) => Promise<void>) => Promise<void> = operation => operation(host)): Record<string, unknown> {
    return {
        getChatMessages: (range: string | number, options?: GetChatMessagesOptions) => getChatMessages(host, range, options, expandRange),
        setChatMessages: (messages: ChatMessageInput[], options?: SetChatMessagesOptions) => withDisplay(scoped => setChatMessages(scoped, messages, options)),
        setChatMessage: (fields: JsonObject | string, messageId: number, options?: SetChatMessageOptions) => withDisplay(scoped => setChatMessage(scoped, fields, messageId, options)),
        createChatMessages: (messages: ChatMessageCreating[], options?: CreateChatMessagesOptions) => withDisplay(scoped => createChatMessages(scoped, messages, options)),
        deleteChatMessages: (ids: number[], options?: SetChatMessagesOptions) => withDisplay(scoped => deleteChatMessages(scoped, ids, options)),
        rotateChatMessages: (begin: number, middle: number, end: number, options?: SetChatMessagesOptions) => withDisplay(scoped => rotateChatMessages(scoped, begin, middle, end, options)),
        getChatHistoryBrief: (name?: 'current' | string) => getChatHistoryBrief(host, name),
        getChatHistoryDetail: (data: unknown, isGroupChat?: boolean) => getChatHistoryDetail(host, data, isGroupChat),
        getChatHistory: (name?: 'current' | string) => getChatHistoryBrief(host, name),
        getLastMessageId: () => {
            const guard = guardFor(host);
            if (expandRange) {
                const id = Number(expandRange('{{lastMessageId}}'));
                recheck(host, guard);
                return id;
            }
            return lastMessageIndex(host.readStagedChatMessages?.() ?? readStoredMessages(guard)) ?? 0;
        },
        formatAsDisplayedMessage: (text: string, options?: DisplayMessageOptions) => formatAsDisplayedMessage(host, text, options),
        retrieveDisplayedMessage: unsupportedRenderer,
        refreshOneMessage: (messageId: number, element?: unknown) => withDisplay(scoped => refreshOneMessage(scoped, messageId, element)),
        triggerSlash: unsupportedSlash,
        triggerSlashWithResult: unsupportedSlash,
    };
}
