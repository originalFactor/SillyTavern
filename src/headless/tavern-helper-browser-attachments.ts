import crypto from 'node:crypto';
import { assertChatIdle } from './generation-store.js';
import { editableSettings, localChat } from './macro-management.js';
import { readCharacterSync, writeChat, writeSettings } from './session.js';
import { readGroupConversation } from './group-management.js';
import { readSourceFile } from './tavern-helper-files.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { ApiError, requireObject } from './contract.js';
import { publicConfiguration } from './redaction.js';
import { readSettings, type HeadlessSession } from './session.js';

export type BrowserAttachmentCatalog = {
    global: unknown[];
    character: Record<string, unknown[]>;
    disabled: unknown[];
};

export type BrowserAttachmentInspection = { revision: string; catalog: BrowserAttachmentCatalog; chatMetadata?: Record<string, unknown> };
export type BrowserAttachmentLink = BrowserAttachmentInspection & { url: string };
/** Source Data Bank metadata only. Reading this catalog never opens its file URLs. */
export function readBrowserAttachmentCatalog(session: HeadlessSession): BrowserAttachmentCatalog {
    const settings = readSettings(session.directories).extension_settings;
    const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
    const characters = settings?.character_attachments;
    const catalog: BrowserAttachmentCatalog = {
        global: array(settings?.attachments),
        character: characters && typeof characters === 'object' && !Array.isArray(characters)
            ? Object.fromEntries(Object.entries(characters).map(([avatar, attachments]) => [avatar, array(attachments)])) : {},
        disabled: array(settings?.disabled_attachments),
    };
    if (Buffer.byteLength(JSON.stringify(catalog), 'utf8') > 1024 * 1024) {
        throw new ApiError(413, 'validation', 'Browser Data Bank attachment metadata exceeds 1 MiB.');
    }
    return publicConfiguration(catalog) as BrowserAttachmentCatalog;
}

function attachmentTarget(session: HeadlessSession, selection: HelperSelection, args: Record<string, unknown>) {
    if (!['global', 'chat', 'character'].includes(String(args.target))) throw new ApiError(400, 'validation', 'Attachment target must be global, chat or character.');
    let avatar: string | undefined;
    if (args.target === 'chat' && (!selection.chatId || !(selection.characterId || selection.groupId))) throw new ApiError(409, 'conflict', 'Chat attachments require the approved conversation.');
    if (args.target === 'character') {
        if (selection.characterId) avatar = readCharacterSync(session, selection.characterId).avatar;
        else if (selection.groupId && selection.chatId && typeof args.avatar === 'string') {
            const conversation = readGroupConversation(session, selection.groupId, selection.chatId);
            if (conversation.group.members.includes(args.avatar)) avatar = readCharacterSync(session, args.avatar.slice(0, -4)).avatar;
        }
        if (!avatar || args.avatar !== avatar) throw new ApiError(403, 'confirmation_required', 'Character attachments require an approved selected character or group member.');
    } else if (args.avatar !== undefined) throw new ApiError(400, 'validation', 'Only character attachments accept an avatar.');
    return avatar;
}

/** Revision covers raw Data Bank containers and the complete approved conversation. */
export function inspectBrowserAttachments(session: HeadlessSession, selection: HelperSelection, args: Record<string, unknown>): BrowserAttachmentInspection {
    const avatar = attachmentTarget(session, selection, args);
    const settings = editableSettings(session).extension_settings;
    const chat = selection.chatId && (selection.characterId || selection.groupId)
        ? localChat(session, selection.groupId ?? selection.characterId!, selection.chatId, undefined, selection.groupId ? 'group' : 'character') : undefined;
    const revision = crypto.createHash('sha256').update(JSON.stringify({ selection, target: args.target, avatar,
        attachments: settings?.attachments, characters: settings?.character_attachments, disabled: settings?.disabled_attachments,
        chat: chat?.chat })).digest('hex');
    return { revision, catalog: readBrowserAttachmentCatalog(session), ...(chat ? { chatMetadata: publicConfiguration(chat.chat[0].chat_metadata ?? {}) as Record<string, unknown> } : {}) };
}

export function linkBrowserAttachment(session: HeadlessSession, selection: HelperSelection, args: Record<string, unknown>, assertOwner: () => void): BrowserAttachmentLink {
    const avatar = attachmentTarget(session, selection, args);
    const raw = requireObject(args.attachment, 'Attachment descriptor');
    if (Object.keys(raw).length !== 4 || Object.keys(raw).some(key => !['url', 'size', 'name', 'created'].includes(key))
        || typeof raw.url !== 'string' || !/^\/?users?\/files\/[A-Za-z0-9_.%~-]+$/.test(raw.url)
        || typeof raw.name !== 'string' || !raw.name || raw.name.length > 255 || /[\\\u0000-\u001f\u007f-\u009f]/.test(raw.name)
        || typeof raw.size !== 'number' || !Number.isSafeInteger(raw.size) || raw.size < 0 || raw.size > 4 * 1024 * 1024 + 2
        || typeof raw.created !== 'number' || !Number.isSafeInteger(raw.created) || raw.created < 0) throw new ApiError(400, 'validation', 'Attachment descriptor is invalid.');
    const attachment = { url: raw.url, size: raw.size, name: raw.name, created: raw.created };
    const inspected = inspectBrowserAttachments(session, selection, args);
    if (args.expectedRevision !== inspected.revision) throw new ApiError(409, 'conflict', 'Data Bank metadata or the approved conversation changed. Reload before linking.');
    const stored = readSourceFile(session, attachment.url);
    if (!stored) throw new ApiError(404, 'not_found', 'The attachment file no longer exists in this account.');
    if (stored.byteLength > 4 * 1024 * 1024 || attachment.size !== Math.round(stored.dataBase64.length * 0.75)) throw new ApiError(409, 'conflict', 'The stored attachment changed or its converted size is invalid.');
    if (selection.chatId && (selection.characterId || selection.groupId)) assertChatIdle(session.handle, selection.groupId ?? selection.characterId!, selection.chatId, session.directories, selection.groupId ? 'group' : 'character');
    if (args.target === 'chat') {
        const { file, chat } = localChat(session, selection.groupId ?? selection.characterId!, selection.chatId!, undefined, selection.groupId ? 'group' : 'character');
        const metadata = chat[0].chat_metadata ?? {};
        chat[0].chat_metadata = { ...metadata, attachments: [...(Array.isArray(metadata.attachments) ? metadata.attachments : []), attachment] };
        if (Buffer.byteLength(JSON.stringify(chat[0].chat_metadata)) > 1024 * 1024) throw new ApiError(413, 'validation', 'Chat attachment metadata exceeds 1 MiB.');
        assertOwner();
        writeChat(file, chat);
    } else {
        const settings = editableSettings(session);
        const extensions = settings.extension_settings ??= {};
        if (!Array.isArray(extensions.attachments)) extensions.attachments = [];
        if (!Array.isArray(extensions.disabled_attachments)) extensions.disabled_attachments = [];
        if (!extensions.character_attachments || typeof extensions.character_attachments !== 'object' || Array.isArray(extensions.character_attachments)) extensions.character_attachments = {};
        if (args.target === 'global') extensions.attachments.push(attachment);
        else {
            const attachments = Object.hasOwn(extensions.character_attachments, avatar!) && Array.isArray(extensions.character_attachments[avatar!]) ? extensions.character_attachments[avatar!] : [];
            Object.defineProperty(extensions.character_attachments, avatar!, { value: [...attachments, attachment], enumerable: true, writable: true, configurable: true });
        }
        if (Buffer.byteLength(JSON.stringify({ global: extensions.attachments, character: extensions.character_attachments, disabled: extensions.disabled_attachments })) > 1024 * 1024) throw new ApiError(413, 'validation', 'Browser Data Bank attachment metadata exceeds 1 MiB.');
        assertOwner();
        writeSettings(session.directories, settings);
    }
    return { url: attachment.url, ...inspectBrowserAttachments(session, selection, args) };
}

/** Mutates only the inspected metadata. Removing stored bytes is a separate file operation. */
export function changeBrowserAttachment(session: HeadlessSession, selection: HelperSelection, args: Record<string, unknown>, assertOwner: () => void): BrowserAttachmentLink {
    const { action, url, target } = args;
    if ((action !== 'disable' && action !== 'enable' && action !== 'enable-all' && action !== 'unlink') || typeof url !== 'string' || !url || url.length > 8192) throw new ApiError(400, 'validation', 'A Data Bank change requires disable, enable, enable-all or unlink and an exact attachment URL.');
    const before = inspectBrowserAttachments(session, selection, args);
    if (args.expectedRevision !== before.revision) throw new ApiError(409, 'conflict', 'Data Bank metadata or the approved conversation changed. Reload before editing.');
    const kind = selection.groupId ? 'group' : 'character';
    const id = selection.groupId ?? selection.characterId!;
    if (selection.chatId && id) assertChatIdle(session.handle, id, selection.chatId, session.directories, kind);
    const selected = target === 'chat' ? localChat(session, id, selection.chatId!, undefined, kind) : undefined;
    const settings = editableSettings(session);
    const extensions = settings.extension_settings ??= {};
    const characters = extensions.character_attachments;
    const avatar = args.avatar as string;
    const rows = selected ? selected.chat[0].chat_metadata?.attachments : target === 'global' ? extensions.attachments
        : characters && Object.hasOwn(characters, avatar) ? characters[avatar] : undefined;
    const matches = (row: { url?: unknown } | null) => row?.url === url;
    if (!Array.isArray(rows) || !rows.some(matches)) throw new ApiError(404, 'not_found', 'Attachment not found in the inspected Data Bank scope.');
    const disabled: unknown[] = Array.isArray(extensions.disabled_attachments) ? extensions.disabled_attachments : [];
    const index = disabled.indexOf(url);
    if (action === 'disable' && index !== -1 || (action === 'enable' || action === 'enable-all') && index === -1) return { url, ...before };
    if (action === 'disable') extensions.disabled_attachments = [...disabled, url];
    else if (action === 'enable') disabled.splice(index, 1);
    else if (action === 'enable-all') extensions.disabled_attachments = disabled.filter(item => item !== url);
    else {
        const remaining = rows.filter(row => !matches(row));
        if (selected) selected.chat[0].chat_metadata.attachments = remaining;
        else if (target === 'global') extensions.attachments = remaining;
        else characters[avatar] = remaining;
        if (index !== -1) extensions.disabled_attachments = disabled.filter(item => item !== url);
    }
    if (action === 'disable' && Buffer.byteLength(JSON.stringify({ ...before.catalog, disabled: extensions.disabled_attachments })) > 1024 * 1024) throw new ApiError(413, 'validation', 'Browser Data Bank attachment metadata exceeds 1 MiB.');
    if (selected && action === 'unlink') {
        assertOwner();
        writeChat(selected.file, selected.chat);
    }
    if (!selected || action !== 'unlink' || index !== -1) {
        assertOwner();
        writeSettings(session.directories, settings);
    }
    return { url, ...inspectBrowserAttachments(session, selection, args) };
}
