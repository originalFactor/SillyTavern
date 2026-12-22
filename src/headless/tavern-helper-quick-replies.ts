import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import sanitize from 'sanitize-filename';
import { SETTINGS_FILE } from '../constants.js';
import { ApiError, requireSafeId } from './contract.js';
import { readTranscriptSnapshot } from './chat-snapshot.js';
import { readGroupConversation } from './group-management.js';
import { syncDirectory } from './generation-journal.js';
import { acquireGenerationOwner } from './generation-owner.js';
import { readCharacter, resolveChatPath } from './session.js';
import type { HeadlessSession } from './session.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { editNativeQuickReplySetLinks, type NativeQuickReplySetLinkEdit } from './tavern-helper-quick-reply-links.js';

export type NativeQuickReply = { setName: string; label: string; message: string; disableSend: boolean };
export type NativeQuickReplySettings = {
    isEnabled: boolean;
    isCombined: boolean;
    isPopout: boolean;
    showPopoutButton: boolean;
    config: { setList: { set: string; isVisible: boolean }[] };
    characterConfigs: Record<string, { setList: { set: string; isVisible: boolean }[] }>;
};
export type NativeQuickReplySettingsDocument = { revision: string; settings: NativeQuickReplySettings; warnings: string[] };
export const NATIVE_QUICK_REPLY_AUTOMATIC_TRIGGERS = ['user', 'ai', 'chatChanged', 'groupMemberDraft', 'newChat', 'beforeGeneration', 'worldInfo'] as const;
export type NativeQuickReplyAutomaticTrigger = typeof NATIVE_QUICK_REPLY_AUTOMATIC_TRIGGERS[number];
export type NativeQuickReplyAutomaticOccurrence = NativeQuickReply & {
    scope: 'global' | 'chat' | 'character';
    linkIndex: number;
    replyIndex: number;
    preventAutoExecute: boolean;
    automationId?: string;
};
type ReplySet = { name: string; replies: NativeQuickReply[]; source: JsonObject; legacy: boolean; color: string; onlyBorderColor: boolean };
export type NativeQuickReplyEdit = {
    action: 'create' | 'update' | 'delete' | 'context-add' | 'context-delete' | 'context-clear';
    setName: string;
    target?: string | number;
    properties?: Record<string, string | boolean | undefined>;
    contextSetName?: string;
    isChained?: boolean;
};
type JsonObject = Record<string, unknown>;
const MAX_FILES = 512;
const MAX_SET_BYTES = 1024 * 1024;
const MAX_LIBRARY_BYTES = 8 * 1024 * 1024;
const MAX_SETTINGS_BYTES = 16 * 1024 * 1024;
const MAX_REPLIES = 4096;
const MAX_MESSAGE_LENGTH = 65536;
const MAX_SETTINGS_LINKS = 4096;
const MAX_CHARACTER_CONFIGS = 1024;
const SETTINGS_DEFAULTS = { isEnabled: false, isCombined: false, isPopout: false, showPopoutButton: true };
type ReplyLibrary = {
    sets: Map<string, ReplySet>;
    names: string[];
    sources: Map<string, { file: string; byteLength: number }>;
    totalBytes: number;
    assertCurrent: (preparingPublication?: boolean) => void;
};
// Indexes match [startup, ...NATIVE_QUICK_REPLY_AUTOMATIC_TRIGGERS], excluding worldInfo.
const AUTOMATIC_FLAGS = [
    ['executeOnStartup', 'autoExecute_appStartup'],
    ['executeOnUser', 'autoExecute_userMessage'],
    ['executeOnAi', 'autoExecute_botMessage'],
    ['executeOnChatChange', 'autoExecute_chatLoad'],
    ['executeOnGroupMemberDraft', 'autoExecute_groupMemberDraft'],
    ['executeOnNewChat', 'autoExecute_newChat'],
    ['executeBeforeGeneration', 'autoExecute_beforeGeneration'],
] as const;
const STAT_KEYS = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const;
const DIRECTORY_KEYS = ['root', 'quickreplies', 'characters', 'chats', 'groups', 'groupChats'] as const;
const object = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);
function storage(message = 'Quick Reply storage is invalid or unsafe.'): never { throw new ApiError(422, 'storage', message); }
function conflict(): never { throw new ApiError(409, 'conflict', 'Quick Reply context changed while it was being read.'); }
function limit(message: string): never { throw new ApiError(413, 'validation', message); }

/** Fence every directory component, including hosts where O_NOFOLLOW is unavailable. */
function directorySnapshot(root: string, directory: string, optional = false, contents = false) {
    if (typeof root !== 'string' || !root || typeof directory !== 'string' || !directory) storage();
    const base = path.resolve(root), relative = path.relative(base, path.resolve(directory));
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) storage();
    const snapshots: { file: string; stat: fs.BigIntStats }[] = [];
    let current = base;
    try {
        for (const part of ['.', ...relative.split(path.sep).filter(Boolean)]) {
            current = path.join(current, part);
            const stat = fs.lstatSync(current, { bigint: true });
            if (stat.isSymbolicLink() || !stat.isDirectory()) storage();
            snapshots.push({ file: current, stat });
        }
    } catch (error) {
        if (optional && object(error) && error.code === 'ENOENT' && current !== base) return null;
        if (error instanceof ApiError) throw error;
        storage();
    }
    return (identityOnly = false) => {
        try {
            for (const entry of snapshots) {
                const now = fs.lstatSync(entry.file, { bigint: true });
                // Only the library inventory also fences directory contents, not unrelated siblings.
                if (now.isSymbolicLink() || !now.isDirectory() || now.dev !== entry.stat.dev || now.ino !== entry.stat.ino
                    || (contents && !identityOnly && entry.file === path.resolve(directory) && STAT_KEYS.some(key => now[key] !== entry.stat[key]))) conflict();
            }
        } catch (error) { if (error instanceof ApiError) throw error; conflict(); }
    };
}

/** A flat, bounded regular-file snapshot; never follows names supplied by a reply. */
function fileSnapshot(root: string, file: string, max: number, optional = false, sizeMessage = 'Quick Reply file exceeds its size limit.') {
    const relative = path.relative(path.resolve(root), path.resolve(file));
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) storage();
    const assertDirectory = directorySnapshot(root, path.dirname(file))!;
    let fd: number | undefined;
    let inspected = false;
    try {
        const entry = fs.lstatSync(file, { bigint: true });
        inspected = true;
        if (entry.isSymbolicLink() || !entry.isFile()) storage();
        if (entry.size > BigInt(max)) limit(sizeMessage);
        fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
        const before = fs.fstatSync(fd, { bigint: true });
        if (!before.isFile() || STAT_KEYS.some(key => entry[key] !== before[key])) conflict();
        if (before.size > BigInt(max)) limit(sizeMessage);
        const bytes = Buffer.alloc(Number(before.size) + 1);
        let length = 0;
        while (length < bytes.length) {
            const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
            if (!count) break;
            length += count;
        }
        const after = fs.fstatSync(fd, { bigint: true });
        const assertCurrent = () => {
            assertDirectory();
            let now: fs.BigIntStats;
            try { now = fs.lstatSync(file, { bigint: true }); } catch { conflict(); }
            if (now.isSymbolicLink() || !now.isFile() || STAT_KEYS.some(key => before[key] !== now[key])) conflict();
        };
        if (length !== Number(before.size) || STAT_KEYS.some(key => before[key] !== after[key])) conflict();
        assertCurrent();
        return { bytes: bytes.subarray(0, length), assertCurrent };
    } catch (error) {
        if (optional && !inspected && object(error) && error.code === 'ENOENT') return null;
        if (error instanceof ApiError) throw error;
        storage();
    } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function json(bytes: Buffer): unknown {
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { storage('Quick Reply storage contains invalid UTF-8 or JSON.'); }
}
function optionalBoolean(value: unknown) {
    if (value === undefined) return false;
    if (typeof value !== 'boolean') storage('Quick Reply send configuration is invalid.');
    return value;
}
function replySet(value: unknown): ReplySet {
    if (!object(value) || typeof value.name !== 'string') storage('Quick Reply set is invalid.');
    const legacy = value.version !== 2;
    const list = legacy ? value.quickReplySlots : value.qrList;
    if (!Array.isArray(list)) storage('Quick Reply set reply list is invalid.');
    if (list.length > MAX_REPLIES) limit('Quick Reply set exceeds 4096 replies.');
    const disableSend = optionalBoolean(legacy ? value.quickActionEnabled ?? false : value.disableSend);
    const color = typeof value.color === 'string' ? value.color.slice(0, 128) : 'transparent';
    const onlyBorderColor = value.onlyBorderColor === true;
    const replies = list.map((entry): NativeQuickReply => {
        if (!object(entry)) storage('Quick Reply entry is invalid.');
        const label = legacy ? entry.label ?? '' : entry.label === undefined ? '' : entry.label;
        const message = legacy ? entry.mes ?? '' : entry.message === undefined ? '' : entry.message;
        if (typeof label !== 'string' || typeof message !== 'string') storage('Quick Reply label or message is invalid.');
        if (message.length > MAX_MESSAGE_LENGTH) limit('Quick Reply message exceeds 65536 UTF-16 characters.');
        return { setName: value.name as string, label, message, disableSend };
    });
    return { name: value.name, replies, source: value, legacy, color, onlyBorderColor };
}

function library(session: HeadlessSession, retainSnapshots = false) {
    const directory = session.directories.quickreplies;
    const assertDirectory = directorySnapshot(session.directories.root, directory, true, true);
    const sets = new Map<string, ReplySet>();
    const names: string[] = [];
    const sources = new Map<string, { file: string; byteLength: number }>();
    const snapshots: Array<() => void> | undefined = retainSnapshots ? [] : undefined;
    const files: string[] = [];
    const assertCurrent = (preparingPublication = false) => {
        assertDirectory?.(preparingPublication);
        if (!assertDirectory && retainSnapshots) {
            try { fs.lstatSync(directory); conflict(); }
            catch (error) { if (!object(error) || error.code !== 'ENOENT') throw error; }
        }
        snapshots?.forEach(assert => assert());
        if (preparingPublication) {
            // Our exclusive non-JSON temporary file legitimately changes directory
            // metadata. Still fence every JSON name and every inspected file.
            let current: fs.Dir | undefined;
            try {
                current = fs.opendirSync(directory);
                const names: string[] = [];
                let entry: fs.Dirent | null;
                while ((entry = current.readSync())) {
                    if (path.extname(entry.name) !== '.json') continue;
                    if (names.length === MAX_FILES) conflict();
                    names.push(entry.name);
                }
                names.sort();
                if (names.length !== files.length || names.some((name, index) => name !== files[index])) conflict();
            } finally { current?.closeSync(); }
        }
        assertDirectory?.(preparingPublication);
    };
    if (!assertDirectory) return { sets, names, sources, totalBytes: 0, assertCurrent };
    let inventory: fs.Dir | undefined;
    try {
        inventory = fs.opendirSync(directory);
        let entry: fs.Dirent | null;
        while ((entry = inventory.readSync())) {
            if (path.extname(entry.name) !== '.json') continue;
            if (files.length === MAX_FILES) limit('Quick Reply library exceeds 512 JSON files.');
            files.push(entry.name);
        }
    } catch (error) { if (error instanceof ApiError) throw error; storage(); }
    finally { inventory?.closeSync(); }
    assertDirectory();
    let total = 0;
    for (const name of files.sort()) {
        const remaining = MAX_LIBRARY_BYTES - total;
        const file = path.join(directory, name);
        const snapshot = fileSnapshot(session.directories.root, file, Math.min(MAX_SET_BYTES, remaining), false,
            remaining < MAX_SET_BYTES ? 'Quick Reply library exceeds 8 MiB.' : 'Quick Reply set exceeds 1 MiB.')!;
        total += snapshot.bytes.length;
        snapshots?.push(snapshot.assertCurrent);
        const set = replySet(json(snapshot.bytes));
        names.push(set.name);
        if (!sets.has(set.name)) {
            sets.set(set.name, set);
            sources.set(set.name, { file, byteLength: snapshot.bytes.length });
        }
    }
    assertDirectory();
    return { sets, names, sources, totalBytes: total, assertCurrent };
}

/** Validate only QR configuration, never unrelated provider settings. Unknown set links are source-filtered. */
function linkEntries(value: unknown): { set: string; isVisible: boolean }[] {
    if (!object(value)) storage('Quick Reply config is invalid.');
    const list = value.setList;
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) storage('Quick Reply config set list is invalid.');
    return list.map(entry => {
        if (!object(entry) || typeof entry.set !== 'string' || (entry.isVisible !== undefined && typeof entry.isVisible !== 'boolean')) storage('Quick Reply set link is invalid.');
        return { set: entry.set as string, isVisible: entry.isVisible !== false };
    });
}
function links(value: unknown): string[] { return linkEntries(value).map(entry => entry.set); }
function configuration(session: HeadlessSession) {
    const snapshot = fileSnapshot(session.directories.root, path.join(session.directories.root, SETTINGS_FILE), MAX_SETTINGS_BYTES, true);
    const settings = snapshot ? json(snapshot.bytes) : {};
    if (!object(settings)) storage('Quick Reply settings document is invalid.');
    const extension = settings.extension_settings;
    if (extension !== undefined && !object(extension)) storage('Quick Reply extension settings are invalid.');
    const current = extension?.quickReplyV2;
    if (current !== undefined && current !== null) {
        if (!object(current)) storage('Quick Reply settings are invalid.');
        const globalEntries = linkEntries(current.config);
        const global = globalEntries.map(entry => entry.set);
        const configs = current.characterConfigs ?? {};
        if (!object(configs)) storage('Quick Reply character configs are invalid.');
        const characterEntries = new Map(Object.entries(configs).map(([avatar, config]) => [avatar, linkEntries(config)]));
        const characters = new Map([...characterEntries].map(([avatar, entries]) => [avatar, entries.map(entry => entry.set)]));
        return { global, characters, globalEntries, characterEntries, enabled: Boolean(current.isEnabled) };
    }
    const legacy = extension?.quickReply;
    if (legacy !== undefined && legacy !== null) {
        if (!object(legacy)) storage('Legacy Quick Reply settings are invalid.');
        const name = legacy.selectedPreset ?? legacy.name ?? 'Default';
        if (typeof name !== 'string') storage('Legacy Quick Reply selected set is invalid.');
        return { global: [name], characters: new Map<string, string[]>(), globalEntries: [{ set: name, isVisible: true }], characterEntries: new Map<string, { set: string; isVisible: boolean }[]>(), enabled: Boolean(legacy.quickReplyEnabled ?? false) };
    }
    return { global: ['Default'], characters: new Map<string, string[]>(), globalEntries: [{ set: 'Default', isVisible: true }], characterEntries: new Map<string, { set: string; isVisible: boolean }[]>(), enabled: false };
}

/** The account editor projects only source settings, never automation authority. */
function projectQuickReplySettings(value: unknown, strict = false): NativeQuickReplySettings {
    function invalid(message: string): never {
        if (strict) throw new ApiError(400, 'validation', message);
        storage(message);
    }
    const exact = (value: JsonObject, keys: string[]) => {
        if (strict && (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key)))) invalid('Quick Reply settings contain missing or unknown fields.');
    };
    const name = (value: unknown, avatar = false): string => {
        if (typeof value !== 'string' || !value.length || value.includes('\0')
            || (avatar && (value === '.' || value === '..' || /[/\\]/.test(value)))) invalid('Quick Reply set name or character avatar is invalid.');
        if (value.length > (avatar ? 512 : 256)) limit('Quick Reply set names must be at most 256 characters and avatar keys at most 512 characters.');
        return value;
    };
    if (!object(value)) invalid('Quick Reply settings must be an object.');
    exact(value, [...Object.keys(SETTINGS_DEFAULTS), 'config', 'characterConfigs']);
    const booleans = { ...SETTINGS_DEFAULTS };
    for (const key of Object.keys(SETTINGS_DEFAULTS) as (keyof typeof SETTINGS_DEFAULTS)[]) {
        const field = value[key];
        if (field !== undefined) {
            if (typeof field !== 'boolean') invalid(`Quick Reply ${key} must be a boolean.`);
            booleans[key] = field;
        } else if (strict) invalid(`Quick Reply ${key} is required.`);
    }
    let count = 0;
    const config = (raw: unknown): NativeQuickReplySettings['config'] => {
        if (raw === undefined && !strict) return { setList: [] };
        if (!object(raw)) invalid('Quick Reply config must be an object.');
        exact(raw, ['setList']);
        const list = raw.setList;
        if (list === undefined && !strict) return { setList: [] };
        if (!Array.isArray(list)) invalid('Quick Reply set list must be an array.');
        count += list.length;
        if (count > MAX_SETTINGS_LINKS) limit('Quick Reply settings exceed 4096 set links.');
        return { setList: list.map(entry => {
            if (!object(entry)) invalid('Quick Reply set link must be an object.');
            exact(entry, ['set', 'isVisible']);
            const set = name(entry.set);
            if (entry.isVisible !== undefined && typeof entry.isVisible !== 'boolean') invalid('Quick Reply link visibility must be a boolean.');
            if (strict && typeof entry.isVisible !== 'boolean') invalid('Quick Reply link visibility is required.');
            return { set, isVisible: entry.isVisible === undefined ? true : entry.isVisible as boolean };
        }) };
    };
    const global = config(value.config), characters = value.characterConfigs === undefined && !strict ? {} : value.characterConfigs;
    if (!object(characters)) invalid('Quick Reply character configs must be an object.');
    const entries = Object.entries(characters);
    if (entries.length > MAX_CHARACTER_CONFIGS) limit('Quick Reply settings exceed 1024 character configs.');
    const characterConfigs = Object.fromEntries(entries.map(([avatar, raw]) => [name(avatar, true), config(raw)]));
    return { ...booleans, config: global, characterConfigs };
}

function quickReplySettingsRevision(extensions: JsonObject) {
    const current = extensions.quickReplyV2, hasV2 = current !== undefined && current !== null;
    try {
        // Raw QR fields (including opaque data) fence edits; unrelated settings do not.
        return crypto.createHash('sha256').update(JSON.stringify([
            Object.hasOwn(extensions, 'quickReplyV2'), current,
            ...(hasV2 ? [] : [Object.hasOwn(extensions, 'quickReply'), extensions.quickReply]),
        ])).digest('hex');
    } catch { storage('Quick Reply settings nesting is invalid.'); }
}

function accountQuickReplySettings(session: HeadlessSession) {
    const file = path.join(session.directories.root, SETTINGS_FILE);
    const snapshot = fileSnapshot(session.directories.root, file, MAX_SETTINGS_BYTES, true);
    const stored = snapshot ? json(snapshot.bytes) : {};
    if (!object(stored)) storage('Quick Reply settings document is invalid.');
    if (stored.extension_settings !== undefined && !object(stored.extension_settings)) storage('Quick Reply extension settings are invalid.');
    const extensions = stored.extension_settings ?? {};
    const current = extensions.quickReplyV2;
    let settings: NativeQuickReplySettings;
    const hasV2 = current !== undefined && current !== null;
    if (hasV2) settings = projectQuickReplySettings(current);
    else {
        const legacy = extensions.quickReply;
        if (legacy !== undefined && legacy !== null && !object(legacy)) storage('Legacy Quick Reply settings are invalid.');
        settings = projectQuickReplySettings({
            isEnabled: legacy?.quickReplyEnabled ?? false,
            config: { setList: [{ set: legacy?.selectedPreset ?? legacy?.name ?? 'Default', isVisible: true }] },
        });
    }
    const revision = quickReplySettingsRevision(extensions);
    const assertCurrent = () => {
        if (snapshot) snapshot.assertCurrent();
        else {
            try { fs.lstatSync(file); conflict(); }
            catch (error) { if (!object(error) || error.code !== 'ENOENT') throw error; }
        }
    };
    return { file, stored, extensions, current: hasV2 ? current as JsonObject : undefined, settings, revision, assertCurrent };
}

function quickReplySettingsDocument(state: { revision: string; settings: NativeQuickReplySettings }, catalog: ReplyLibrary): NativeQuickReplySettingsDocument {
    const missing = new Set<string>();
    for (const config of [state.settings.config, ...Object.values(state.settings.characterConfigs)]) {
        for (const link of config.setList) if (!catalog.sets.has(link.set)) missing.add(link.set);
    }
    return {
        revision: state.revision, settings: state.settings,
        warnings: [...missing].map(name => `Referenced Quick Reply set ${JSON.stringify(name)} is unavailable.`),
    };
}

/** Read-only account configuration. Unknown set links remain editable, with warnings. */
export function readNativeQuickReplySettings(session: HeadlessSession): NativeQuickReplySettingsDocument {
    const state = accountQuickReplySettings(session), catalog = library(session, true);
    state.assertCurrent(); catalog.assertCurrent();
    return quickReplySettingsDocument(state, catalog);
}

/** Explicit account-only data publication. This does not arm or execute any reply. */
export function writeNativeQuickReplySettings(session: HeadlessSession, input: { revision: string; settings: NativeQuickReplySettings }): NativeQuickReplySettingsDocument {
    if (!object(input) || Object.keys(input).length !== 2 || !Object.hasOwn(input, 'revision') || !Object.hasOwn(input, 'settings')
        || typeof input.revision !== 'string' || !/^[a-f0-9]{64}$/.test(input.revision)) throw new ApiError(400, 'validation', 'Quick Reply settings require revision and settings.');
    const settings = projectQuickReplySettings(input.settings, true);
    const state = accountQuickReplySettings(session), catalog = library(session, true);
    if (state.revision !== input.revision) throw new ApiError(409, 'conflict', 'Quick Reply settings changed. Reload before saving.');
    for (const config of [settings.config, ...Object.values(settings.characterConfigs)]) {
        for (const link of config.setList) {
            if (!catalog.sets.has(link.set)) throw new ApiError(422, 'validation', `Referenced Quick Reply set ${JSON.stringify(link.set)} is unavailable.`);
        }
    }
    const mergeConfig = (previous: unknown, next: NativeQuickReplySettings['config']) => {
        const source = object(previous) ? previous : {};
        const occurrences = new Map<string, { entries: JsonObject[]; index: number }>();
        for (const entry of (source.setList ?? []) as JsonObject[]) {
            const name = entry.set as string;
            let occurrence = occurrences.get(name);
            if (!occurrence) { occurrence = { entries: [], index: 0 }; occurrences.set(name, occurrence); }
            occurrence.entries.push(entry);
        }
        return { ...source, setList: next.setList.map(link => {
            const occurrence = occurrences.get(link.set);
            return { ...(occurrence?.entries[occurrence.index++]), ...link };
        }) };
    };
    const previousCharacters = state.current?.characterConfigs as JsonObject | undefined;
    const quickReplyV2 = {
        ...state.current, ...settings,
        config: mergeConfig(state.current?.config, settings.config),
        // Source QuickReplySettings.toJSON omits empty character configurations.
        characterConfigs: Object.fromEntries(Object.entries(settings.characterConfigs)
            .filter(([, config]) => config.setList.length)
            .map(([avatar, config]) => [avatar, mergeConfig(previousCharacters && Object.hasOwn(previousCharacters, avatar) ? previousCharacters[avatar] : undefined, config)])),
    };
    const next = { ...state.stored, extension_settings: { ...state.extensions, quickReplyV2 } };
    let bytes: Buffer;
    try { bytes = Buffer.from(JSON.stringify(next, null, 4)); }
    catch { storage('Quick Reply settings nesting is invalid.'); }
    if (bytes.length > MAX_SETTINGS_BYTES) limit('Quick Reply settings exceed 16 MiB.');
    const document: NativeQuickReplySettingsDocument = {
        revision: quickReplySettingsRevision(next.extension_settings), settings: projectQuickReplySettings(quickReplyV2), warnings: [],
    };
    publishQuickReplyStorage(session, state.file, bytes, () => { state.assertCurrent(); catalog.assertCurrent(); });
    // Refresh only QR caches; live Helper/provider values are not account-editor inputs.
    if (object(session.settings.extension_settings)) session.settings.extension_settings.quickReplyV2 = quickReplyV2;
    else session.settings.extension_settings = { quickReplyV2 };
    session.extensionSettings.quickReplyV2 = quickReplyV2;
    return document;
}

function chatLinkEntries(session: HeadlessSession, selection: HelperSelection): { set: string; isVisible: boolean }[] {
    if (!selection.chatId) return [];
    let metadata: Record<string, unknown>;
    if (selection.groupId) {
        const id = requireSafeId(selection.groupId, 'groupId');
        const group = fileSnapshot(session.directories.root, path.join(session.directories.groups, `${id}.json`), 512 * 1024)!;
        const assertDirectory = directorySnapshot(session.directories.root, session.directories.groupChats)!;
        const conversation = readGroupConversation(session, id, selection.chatId);
        group.assertCurrent();
        assertDirectory();
        if (crypto.createHash('sha256').update(group.bytes).digest('hex') !== conversation.groupRevision) conflict();
        metadata = conversation.snapshot.chatMetadata;
    } else if (selection.characterId) {
        const assertDirectory = directorySnapshot(session.directories.root, session.directories.chats)!;
        metadata = readTranscriptSnapshot(session.directories.chats, resolveChatPath(session, selection.characterId, selection.chatId), true).chatMetadata;
        assertDirectory();
    } else {
        throw new ApiError(400, 'validation', 'A selected Quick Reply chat requires a character or group.');
    }
    return metadata.quickReply === undefined || metadata.quickReply === null ? [] : linkEntries(metadata.quickReply);
}
function chatLinks(session: HeadlessSession, selection: HelperSelection): string[] { return chatLinkEntries(session, selection).map(entry => entry.set); }

/** Capture only account/selection identity; callers read the documents their operation needs. */
function quickReplyContext(host: NativeHelperHost, flush = true) {
    host.assertActive();
    const session = host.session(), selection = { ...host.selection() };
    const handle = session.handle, directories = DIRECTORY_KEYS.map(key => session.directories[key]);
    const requestUser = host.request?.user, requestHandle = requestUser?.profile?.handle;
    const requestDirectories = DIRECTORY_KEYS.map(key => requestUser?.directories?.[key]);
    const assertContext = () => {
        host.assertActive();
        const now = host.session(), selected = host.selection();
        const user = host.request?.user;
        if (now.handle !== handle || DIRECTORY_KEYS.some((key, index) => now.directories[key] !== directories[index])
            || user?.profile?.handle !== requestHandle || DIRECTORY_KEYS.some((key, index) => user?.directories?.[key] !== requestDirectories[index])
            || (['characterId', 'groupId', 'chatId', 'presetName'] as const).some(key => selected[key] !== selection[key])) conflict();
    };
    return { session, selection, assertContext, pending: flush ? host.flushSettings?.() : undefined };
}

async function selectedCharacterAvatar(session: HeadlessSession, selection: HelperSelection, assertContext: () => void): Promise<string | undefined> {
    if (!selection.characterId || selection.groupId) return;
    const id = requireSafeId(selection.characterId, 'characterId');
    const cardFile = fileSnapshot(session.directories.root, path.join(session.directories.characters, `${id}.png`), 4 * 1024 * 1024)!;
    try {
        const card = await readCharacter(session, id);
        assertContext();
        cardFile.assertCurrent();
        if (crypto.createHash('sha256').update(cardFile.bytes).digest('hex') !== card.revision) conflict();
        return card.avatar;
    } catch (error) { assertContext(); throw error; }
}

/** An inert review snapshot, not an activation: preserve every source automatic occurrence. */
export async function readNativeQuickReplyStartup(host: NativeHelperHost): Promise<{
    enabled: boolean;
    revision: string;
    replies: NativeQuickReplyAutomaticOccurrence[];
    events: Record<NativeQuickReplyAutomaticTrigger, NativeQuickReplyAutomaticOccurrence[]>;
}> {
    const { session, selection, assertContext } = quickReplyContext(host, false);
    const avatar = await selectedCharacterAvatar(session, selection, assertContext);
    assertContext();
    const config = configuration(session), { sets } = library(session);
    const hash = crypto.createHash('sha256').update(JSON.stringify({
        account: { handle: session.handle, directories: DIRECTORY_KEYS.map(key => session.directories[key]) },
        selection: {
            presetName: selection.presetName ?? null, characterId: selection.characterId ?? null,
            groupId: selection.groupId ?? null, chatId: selection.chatId ?? null,
        },
        enabled: config.enabled,
    }));
    const scopes = [
        ['global', config.global],
        ['chat', chatLinks(session, selection)],
        ['character', avatar ? config.characters.get(avatar) ?? [] : []],
    ] as const;
    const replies: NativeQuickReplyAutomaticOccurrence[] = [];
    const events: Record<NativeQuickReplyAutomaticTrigger, NativeQuickReplyAutomaticOccurrence[]> = {
        user: [], ai: [], chatChanged: [], groupMemberDraft: [], newChat: [], beforeGeneration: [], worldInfo: [],
    };
    const buckets = [replies, ...NATIVE_QUICK_REPLY_AUTOMATIC_TRIGGERS.map(trigger => events[trigger])];
    const automatic = new Map<ReplySet, Array<{ replyIndex: number; preventAutoExecute: boolean; flags: number; definition: string; automationId?: string }>>();
    let count = 0, bytes = Buffer.byteLength(JSON.stringify({ replies, events }));
    const retain = (bucket: NativeQuickReplyAutomaticOccurrence[], reply: NativeQuickReplyAutomaticOccurrence, byteLength: number) => {
        if (count === MAX_REPLIES) limit('Quick Reply automatic plan exceeds 4096 occurrences.');
        bytes += byteLength + (bucket.length ? 1 : 0);
        if (bytes > MAX_LIBRARY_BYTES) limit('Quick Reply automatic occurrences exceed 8 MiB.');
        count++;
        bucket.push(reply);
    };
    for (const [scope, links] of scopes) {
        for (let linkIndex = 0; linkIndex < links.length; linkIndex++) {
            const set = sets.get(links[linkIndex]!);
            if (!set) continue;
            let selected = automatic.get(set);
            if (!selected) {
                selected = [];
                const entries = (set.legacy ? set.source.quickReplySlots : set.source.qrList) as JsonObject[];
                for (let replyIndex = 0; replyIndex < entries.length; replyIndex++) {
                    const entry = entries[replyIndex]!;
                    let flags = 0;
                    for (let index = 0; index < AUTOMATIC_FLAGS.length; index++) {
                        if (entry[AUTOMATIC_FLAGS[index]![set.legacy ? 1 : 0]]) flags |= 1 << index;
                    }
                    const automationId = entry.automationId;
                    if (automationId && typeof automationId !== 'string') storage('Quick Reply automation ID is invalid.');
                    if (!flags && !automationId) continue;
                    // Retain raw selected flags in the revision, even when two values have the same truthiness.
                    const definition = crypto.createHash('sha256').update(JSON.stringify(AUTOMATIC_FLAGS.map(fields => set.legacy ? entry[fields[1]] ?? false : entry[fields[0]]))).digest('hex');
                    // Legacy migration never copies a slot's preventAutoExecute; QuickReply defaults to true.
                    selected.push({ replyIndex, flags, definition,
                        preventAutoExecute: set.legacy || entry.preventAutoExecute === undefined ? true : Boolean(entry.preventAutoExecute),
                        ...(automationId ? { automationId: automationId as string } : {}),
                    });
                }
                automatic.set(set, selected);
            }
            for (const metadata of selected) {
                const { replyIndex, preventAutoExecute, flags, definition, automationId } = metadata;
                hash.update(definition).update('\n');
                // Share exact snapshots across ordinary event buckets, serializing their code only once.
                const reply: NativeQuickReplyAutomaticOccurrence = { ...set.replies[replyIndex]!, scope, linkIndex, replyIndex, preventAutoExecute };
                if (flags) {
                    const serialized = JSON.stringify(reply), byteLength = Buffer.byteLength(serialized);
                    hash.update('flags:').update(String(flags)).update(':').update(serialized).update('\n');
                    for (let index = 0; index < AUTOMATIC_FLAGS.length; index++) {
                        if (flags & (1 << index)) retain(buckets[index]!, reply, byteLength);
                    }
                }
                if (automationId) {
                    const worldInfo = flags ? { ...reply, automationId } : reply;
                    worldInfo.automationId = automationId;
                    const serialized = JSON.stringify(worldInfo);
                    hash.update('worldInfo:').update(serialized).update('\n');
                    retain(events.worldInfo, worldInfo, Buffer.byteLength(serialized));
                }
            }
        }
    }
    assertContext();
    const revision = hash.digest('hex');
    return { enabled: config.enabled, revision, replies, events };
}

/** Read-only source lookup; imports omit character links and never inspect a character card. */
export async function resolveNativeQuickReply(host: NativeHelperHost, name: string, purpose: 'run' | 'import' = 'run'): Promise<NativeQuickReply> {
    const { session, selection, assertContext, pending } = quickReplyContext(host);
    if (pending) await pending;
    assertContext();
    const avatar = purpose === 'run' ? await selectedCharacterAvatar(session, selection, assertContext) : undefined;
    assertContext();
    const config = configuration(session), { sets } = library(session);
    const active = [config.global, chatLinks(session, selection), avatar ? config.characters.get(avatar) ?? [] : []];
    assertContext();
    const visited = new Set<ReplySet>();
    for (const scope of active) {
        for (const setName of scope) {
            const set = sets.get(setName);
            if (!set || visited.has(set)) continue;
            visited.add(set);
            const reply = set.replies.find(entry => entry.label === name);
            if (reply) return reply;
        }
    }
    const dot = name.indexOf('.');
    const setName = dot < 0 ? name : name.slice(0, dot), label = dot < 0 ? '' : name.slice(dot + 1);
    const reply = sets.get(setName)?.replies.find(entry => entry.label === label);
    if (reply) return reply;
    throw new Error(`No Quick Reply found for "${name}".`);
}

export type NativeQuickReplyButton = NativeQuickReply & { color: string; onlyBorderColor: boolean; scope: 'global' | 'chat' | 'character'; linkIndex: number; replyIndex: number; title: string };

/** Visible buttons follow source scope order and link visibility without initializing the upstream DOM UI. */
export async function readNativeQuickReplyButtons(host: NativeHelperHost): Promise<{ revision: string; enabled: boolean; buttons: NativeQuickReplyButton[] }> {
    const { session, selection, assertContext, pending } = quickReplyContext(host);
    if (pending) await pending;
    const avatar = await selectedCharacterAvatar(session, selection, assertContext);
    const config = configuration(session), catalog = library(session);
    const scopes = [
        ['global', config.globalEntries],
        ['chat', chatLinkEntries(session, selection)],
        ['character', avatar ? config.characterEntries.get(avatar) ?? [] : []],
    ] as const;
    const buttons: NativeQuickReplyButton[] = [];
    let linksSeen = 0;
    for (const [scope, names] of scopes) {
        for (let linkIndex = 0; linkIndex < names.length; linkIndex++) {
            if (++linksSeen > MAX_SETTINGS_LINKS) limit('Quick Reply button links exceed 4096 entries.');
            const link = names[linkIndex]!;
            const setName = link.set;
            const set = catalog.sets.get(setName);
            if (!set || link.isVisible === false) continue;
            const entries = (set.legacy ? set.source.quickReplySlots : set.source.qrList) as JsonObject[];
            if (set.source.isVisible === false) continue;
            for (let replyIndex = 0; replyIndex < set.replies.length; replyIndex++) {
                const reply = set.replies[replyIndex]!;
                if (entries[replyIndex]?.hidden === true || entries[replyIndex]?.isHidden === true) continue;
                buttons.push({ ...reply, color: set.color, onlyBorderColor: set.onlyBorderColor, scope, linkIndex, replyIndex, title: typeof entries[replyIndex]?.title === 'string' ? entries[replyIndex]!.title as string : '' });
            }
        }
    }
    assertContext();
    catalog.assertCurrent();
    const revision = crypto.createHash('sha256').update(JSON.stringify({
        selection: [selection.characterId ?? null, selection.groupId ?? null, selection.chatId ?? null],
        enabled: config.enabled, buttons,
    })).digest('hex');
    return { revision, enabled: config.enabled, buttons };
}

/** Resolve the same visible projection returned to the selected conversation. */
export async function resolveNativeQuickReplyButtonByIndex(host: NativeHelperHost, index: number): Promise<(NativeQuickReplyButton & { injectInput: boolean; placeBeforeInput: boolean }) | undefined> {
    if (!Number.isInteger(index) || index < 0) return;
    const { session, selection, assertContext, pending } = quickReplyContext(host);
    if (pending) await pending;
    const avatar = await selectedCharacterAvatar(session, selection, assertContext);
    const config = configuration(session), catalog = library(session);
    const scopes = [
        ['global', config.globalEntries],
        ['chat', chatLinkEntries(session, selection)],
        ['character', avatar ? config.characterEntries.get(avatar) ?? [] : []],
    ] as const;
    for (const [scope, links] of scopes) {
        for (let linkIndex = 0; linkIndex < links.length; linkIndex++) {
            const link = links[linkIndex]!;
            const set = catalog.sets.get(link.set);
            if (!set || link.isVisible === false || set.source.isVisible === false) continue;
            const entries = (set.legacy ? set.source.quickReplySlots : set.source.qrList) as JsonObject[];
            for (let replyIndex = 0; replyIndex < set.replies.length; replyIndex++) {
                const entry = entries[replyIndex];
                if (entry?.hidden === true || entry?.isHidden === true) continue;
                if (index-- === 0) return {
                    ...set.replies[replyIndex]!,
                    injectInput: optionalBoolean(set.legacy ? set.source.AutoInputInject : set.source.injectInput),
                    placeBeforeInput: optionalBoolean(set.legacy ? set.source.placeBeforeInputEnabled : set.source.placeBeforeInput),
                    color: set.color, onlyBorderColor: set.onlyBorderColor, scope, linkIndex, replyIndex,
                    title: typeof entry?.title === 'string' ? entry.title : '',
                };
            }
        }
    }
    assertContext();
}

/** Indexes source global/chat links without deduplicating or activating character links. */
export async function resolveNativeQuickReplyByIndex(host: NativeHelperHost, index: number): Promise<(NativeQuickReply & { injectInput: boolean; placeBeforeInput: boolean }) | undefined> {
    const { session, selection, assertContext, pending } = quickReplyContext(host);
    if (pending) await pending;
    assertContext();
    const config = configuration(session), { sets } = library(session);
    const scopes = [config.global, chatLinks(session, selection)];
    assertContext();
    if (!Number.isInteger(index) || index < 0) return;
    for (const links of scopes) {
        for (const name of links) {
            const set = sets.get(name);
            if (!set) continue;
            if (index < set.replies.length) return {
                ...set.replies[index]!, injectInput: optionalBoolean(set.legacy ? set.source.AutoInputInject : set.source.injectInput),
                placeBeforeInput: optionalBoolean(set.legacy ? set.source.placeBeforeInputEnabled : set.source.placeBeforeInput),
            };
            index -= set.replies.length;
        }
    }
}

export async function listNativeQuickReplySets(host: NativeHelperHost, source: string): Promise<string[]> {
    const { session, selection, assertContext, pending } = quickReplyContext(host);
    if (pending) await pending;
    assertContext();
    const links = source === 'global' ? configuration(session).global : source === 'chat' ? chatLinks(session, selection) : undefined;
    const { sets, names } = library(session);
    assertContext();
    return links ? links.filter(name => sets.has(name)) : names;
}

export async function listNativeQuickReplies(host: NativeHelperHost, name: string): Promise<string[] | undefined> {
    const { session, assertContext, pending } = quickReplyContext(host);
    if (pending) await pending;
    assertContext();
    const set = library(session).sets.get(name);
    assertContext();
    return set?.replies.map(reply => reply.label);
}

/** QuickReply.toJSON projection; no browser objects, opaque fields or execution hooks escape. */
export async function readNativeQuickReplyProperties(host: NativeHelperHost, setName: string, target: string | number): Promise<JsonObject | undefined> {
    const { session, assertContext, pending } = quickReplyContext(host);
    if (pending) await pending;
    assertContext();
    const catalog = library(session), set = catalog.sets.get(setName);
    if (!set) { assertContext(); return; }
    const entries = (set.legacy ? set.source.quickReplySlots : set.source.qrList) as JsonObject[];
    const index = entries.findIndex((entry, index) => Number.isInteger(target)
        ? (set.legacy ? index + 1 : entry.id) == target
        : set.replies[index].label == target);
    if (index < 0) { assertContext(); return; }
    const entry = entries[index];
    const fields: JsonObject = set.legacy ? {
        id: index + 1, label: entry.label ?? '', title: entry.title ?? '', message: entry.mes ?? '',
        isHidden: entry.hidden ?? false, executeOnStartup: entry.autoExecute_appStartup ?? false,
        executeOnUser: entry.autoExecute_userMessage ?? false, executeOnAi: entry.autoExecute_botMessage ?? false,
        executeOnChatChange: entry.autoExecute_chatLoad ?? false, executeOnGroupMemberDraft: entry.autoExecute_groupMemberDraft ?? false,
        executeOnNewChat: entry.autoExecute_newChat ?? false, executeBeforeGeneration: entry.autoExecute_beforeGeneration ?? false,
        automationId: entry.automationId ?? '',
    } : entry;
    const contexts = (set.legacy ? entry.contextMenu : entry.contextList) ?? [];
    if (!Array.isArray(contexts)) storage('Quick Reply context list is invalid.');
    const contextList = contexts.map(context => {
        if (!object(context)) storage('Quick Reply context link is invalid.');
        const name = set.legacy ? context.preset : context.set;
        if (name !== undefined && typeof name !== 'string') storage('Quick Reply context set is invalid.');
        return { set: catalog.sets.has(name as string) ? name : undefined,
            isChained: set.legacy ? context.chain : context.isChained === undefined ? false : context.isChained };
    });
    const field = (name: string, fallback: unknown) => Object.hasOwn(fields, name) ? fields[name] : fallback;
    const result = {
        id: fields.id, icon: fields.icon, showLabel: field('showLabel', false), label: fields.label ?? '',
        title: field('title', ''), message: fields.message ?? '', contextList,
        preventAutoExecute: field('preventAutoExecute', true), isHidden: field('isHidden', false),
        executeOnStartup: field('executeOnStartup', false), executeOnUser: field('executeOnUser', false),
        executeOnAi: field('executeOnAi', false), executeOnChatChange: field('executeOnChatChange', false),
        executeOnGroupMemberDraft: field('executeOnGroupMemberDraft', false), executeOnNewChat: field('executeOnNewChat', false),
        executeBeforeGeneration: field('executeBeforeGeneration', false), automationId: field('automationId', ''),
    };
    assertContext();
    return result;
}

const REPLY_DEFAULTS = {
    label: '', showLabel: false, title: '', message: '', preventAutoExecute: true,
    isHidden: false, executeOnStartup: false, executeOnUser: false, executeOnAi: false,
    executeOnChatChange: false, executeOnGroupMemberDraft: false, executeOnNewChat: false,
    executeBeforeGeneration: false, automationId: '',
};
const EDITABLE_REPLY_FIELDS = [
    'icon', 'showLabel', 'title', 'message', 'isHidden', 'executeOnStartup', 'executeOnUser',
    'executeOnAi', 'executeOnChatChange', 'executeOnGroupMemberDraft', 'executeOnNewChat',
    'executeBeforeGeneration', 'automationId',
] as const;

function replyWithDefaults(entry: JsonObject): JsonObject {
    const contextList = entry.contextList ?? [];
    if (!Array.isArray(contextList) || contextList.some(context => !object(context)
        || (context.set !== undefined && typeof context.set !== 'string'))) storage('Quick Reply context list is invalid.');
    return { ...REPLY_DEFAULTS, ...entry, contextList };
}

/** Migrate only the selected set; retain opaque fields instead of emulating lossy toJSON methods. */
function editableSet(set: ReplySet): JsonObject & { qrList: JsonObject[] } {
    const entries = (set.legacy ? set.source.quickReplySlots : set.source.qrList) as JsonObject[];
    const qrList = set.legacy ? entries.map((entry, index) => {
        const contexts = entry.contextMenu ?? [];
        if (!Array.isArray(contexts)) storage('Quick Reply context list is invalid.');
        return replyWithDefaults({
            ...entry, id: index + 1, label: entry.label ?? '', title: entry.title ?? '', message: entry.mes ?? '',
            icon: undefined, showLabel: false, preventAutoExecute: true,
            isHidden: entry.hidden ?? false, executeOnStartup: entry.autoExecute_appStartup ?? false,
            executeOnUser: entry.autoExecute_userMessage ?? false, executeOnAi: entry.autoExecute_botMessage ?? false,
            executeOnChatChange: entry.autoExecute_chatLoad ?? false, executeOnGroupMemberDraft: entry.autoExecute_groupMemberDraft ?? false,
            executeOnNewChat: entry.autoExecute_newChat ?? false, executeBeforeGeneration: entry.autoExecute_beforeGeneration ?? false,
            automationId: entry.automationId ?? '',
            contextList: contexts.map(context => {
                if (!object(context)) storage('Quick Reply context link is invalid.');
                return { ...context, set: context.preset, isChained: context.chain };
            }),
        });
    }) : [...entries];
    return {
        disableSend: false, placeBeforeInput: false, injectInput: false, color: 'transparent', onlyBorderColor: false, idIndex: 0,
        ...set.source, version: 2, qrList,
        ...(set.legacy ? {
            disableSend: set.source.quickActionEnabled ?? false,
            placeBeforeInput: set.source.placeBeforeInputEnabled ?? false,
            injectInput: set.source.AutoInputInject ?? false,
        } : {}),
    };
}

/** Source QR edits are inert data changes, fenced against the entire inspected library. */
export async function editNativeQuickReply(host: NativeHelperHost, edit: NativeQuickReplyEdit): Promise<string | undefined> {
    const { session, assertContext } = quickReplyContext(host, false);
    const assertRoot = directorySnapshot(session.directories.root, session.directories.root)!;
    // Capture before draining: queued settings saves may change settings, never this library.
    const catalog = library(session, true);
    if (host.flushSettings) await host.flushSettings();
    assertContext(); assertRoot(); catalog.assertCurrent();
    const set = catalog.sets.get(edit.setName);
    const missing = edit.action === 'create'
        ? `No quick reply set with named "${edit.setName}" found.`
        : `No quick reply with label "${edit.target}" in set "${edit.setName}" found.`;
    if (!set) return missing;
    const entries = (set.legacy ? set.source.quickReplySlots : set.source.qrList) as JsonObject[];
    const index = edit.action === 'create' ? -1 : entries.findIndex((entry, index) => Number.isInteger(edit.target)
        ? (set.legacy ? index + 1 : entry.id) == edit.target
        : set.replies[index].label == edit.target);
    if (edit.action !== 'create' && index < 0) return missing;

    const next = editableSet(set), properties = edit.properties ?? {};
    if (edit.action === 'delete') next.qrList.splice(index, 1);
    else if (edit.action === 'create' || edit.action === 'update') {
        const reply = edit.action === 'create' ? replyWithDefaults({ icon: '' }) : replyWithDefaults(next.qrList[index]);
        if (edit.action === 'create') {
            // Preserve source coercion, including string IDs and undefined -> NaN -> JSON null.
            reply.id = next.idIndex = Math.max(next.idIndex as number,
                next.qrList.reduce((max, entry) => Math.max(max, entry.id as number), 0)) + 2;
        }
        const label = properties[edit.action === 'create' ? 'label' : 'newLabel'];
        if (label !== undefined && label !== null) reply.label = label;
        for (const field of EDITABLE_REPLY_FIELDS) {
            const value = properties[field];
            if (value !== undefined && value !== null) reply[field] = value;
        }
        if (edit.action === 'create') next.qrList.push(reply);
        else next.qrList[index] = reply;
    }
    else {
        const reply = replyWithDefaults(next.qrList[index]);
        const contexts = reply.contextList as JsonObject[];
        if (edit.action === 'context-clear') {
            if (!contexts.length) return;
            contexts.length = 0;
        } else {
            if (!catalog.sets.has(edit.contextSetName!)) return `No quick reply set with name "${edit.contextSetName}" found.`;
            if (edit.action === 'context-add') {
                contexts.push({ set: edit.contextSetName, isChained: edit.isChained ?? false });
            } else {
                let contextIndex = -1;
                for (let index = 0; index < contexts.length; index++) {
                    const linked = catalog.sets.get(contexts[index].set as string);
                    // Source removeContextLink dereferences each resolved set before comparing it.
                    if (!linked) return "Cannot read properties of undefined (reading 'name')";
                    if (linked.name === edit.contextSetName) { contextIndex = index; break; }
                }
                if (contextIndex < 0) return;
                contexts.splice(contextIndex, 1);
            }
        }
        next.qrList[index] = reply;
    }
    replySet(next);
    const bytes = Buffer.from(JSON.stringify(next)), source = catalog.sources.get(edit.setName)!;
    if (bytes.length > MAX_SET_BYTES) limit('Quick Reply set exceeds 1 MiB.');
    if (catalog.totalBytes - source.byteLength + bytes.length > MAX_LIBRARY_BYTES) limit('Quick Reply library exceeds 8 MiB.');
    publishQuickReplyFile(host, assertContext, session, catalog, source.file, bytes);
}

/** Shared no-follow, fsync-before-rename publication for account settings and sets. */
function publishQuickReplyStorage(session: HeadlessSession, file: string, bytes: Buffer | null, assertCurrent: (preparingPublication?: boolean) => void): void {
    const directory = path.dirname(file);
    const assertDirectory = directorySnapshot(session.directories.root, directory)!;
    assertDirectory(); assertCurrent();
    if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
    syncDirectory(directory);
    assertDirectory(); assertCurrent();
    if (bytes === null) {
        fs.unlinkSync(file);
        syncDirectory(directory);
        return;
    }
    const temporary = path.join(directory, `.native-quick-reply-${crypto.randomUUID()}.tmp`);
    let fd: number | undefined, temporaryIdentity: fs.BigIntStats | undefined, created = false, renamed = false;
    try {
        fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
        created = true;
        temporaryIdentity = fs.fstatSync(fd, { bigint: true });
        const assertPreparedDirectory = directorySnapshot(session.directories.root, directory, false, true)!;
        let offset = 0;
        while (offset < bytes.length) {
            const written = fs.writeSync(fd, bytes, offset, bytes.length - offset, null);
            if (!written) throw new Error('Quick Reply storage write made no progress.');
            offset += written;
        }
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        const prepared = fs.lstatSync(temporary, { bigint: true });
        if (!prepared.isFile() || prepared.isSymbolicLink() || prepared.dev !== temporaryIdentity.dev
            || prepared.ino !== temporaryIdentity.ino || prepared.size !== BigInt(bytes.length)) conflict();
        if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
        assertDirectory(); assertCurrent(true); assertPreparedDirectory();
        const current = fs.lstatSync(temporary, { bigint: true });
        if (!current.isFile() || current.isSymbolicLink() || STAT_KEYS.some(key => current[key] !== prepared[key])) conflict();
        fs.renameSync(temporary, file);
        renamed = true;
        syncDirectory(directory);
    } finally {
        try { if (fd !== undefined) fs.closeSync(fd); }
        finally {
            if (created && !renamed && temporaryIdentity) {
                try {
                    assertDirectory();
                    const current = fs.lstatSync(temporary, { bigint: true });
                    if (!current.isSymbolicLink() && current.dev === temporaryIdentity.dev && current.ino === temporaryIdentity.ino) fs.unlinkSync(temporary);
                } catch { /* Retain an unsafe/unremovable temporary for inspection. */ }
            }
        }
    }
}

function publishQuickReplyFile(host: NativeHelperHost, assertContext: () => void, session: HeadlessSession, catalog: ReplyLibrary, file: string, bytes: Buffer | null): void {
    let attempted = false, published = false, allowed = true;
    const publish = () => {
        if (!allowed || attempted) conflict();
        attempted = true;
        publishQuickReplyStorage(session, file, bytes, preparing => { assertContext(); catalog.assertCurrent(preparing); });
        published = true;
    };
    try {
        if (host.publishNativeEffect) host.publishNativeEffect(publish);
        else publish();
    } finally { allowed = false; }
    if (!published) conflict();
}

/** Source set create replaces replies; update resets omitted composer flags. Neither runs code. */
export async function editNativeQuickReplySet(host: NativeHelperHost, edit: {
    action: 'create' | 'update' | 'delete'; name: string;
    disableSend?: boolean; placeBeforeInput?: boolean; injectInput?: boolean;
}): Promise<string | undefined> {
    const { session, assertContext } = quickReplyContext(host, false);
    const assertRoot = directorySnapshot(session.directories.root, session.directories.root)!;
    const catalog = library(session, true);
    if (host.flushSettings) await host.flushSettings();
    assertContext(); assertRoot(); catalog.assertCurrent();
    const set = catalog.sets.get(edit.name), source = catalog.sources.get(edit.name);
    if (edit.action !== 'create' && !set) return `No quick reply set with name "${edit.name}" found.`;
    if (edit.action === 'delete') { publishQuickReplyFile(host, assertContext, session, catalog, source!.file, null); return; }
    if (!edit.name) throw new ApiError(400, 'validation', 'Quick Reply set name must not be empty.');
    let file = source?.file;
    if (!file) {
        directorySnapshot(session.directories.root, session.directories.quickreplies);
        if (catalog.names.length >= MAX_FILES) limit('Quick Reply library exceeds 512 JSON files.');
        const filename = sanitize(`${edit.name}.json`);
        if (path.extname(filename) !== '.json') throw new ApiError(400, 'validation', 'Quick Reply set name cannot be stored as a JSON filename.');
        file = path.join(session.directories.quickreplies, filename);
        // Sanitization/case collisions must not overwrite a different inspected set.
        try { fs.lstatSync(file); conflict(); }
        catch (error) { if (!object(error) || error.code !== 'ENOENT') throw error; }
    }
    const next = edit.action === 'create'
        ? { ...set?.source, version: 2, name: edit.name, qrList: [], idIndex: 0, color: 'transparent', onlyBorderColor: false }
        : editableSet(set!);
    Object.assign(next, { disableSend: edit.disableSend ?? false, placeBeforeInput: edit.placeBeforeInput ?? false, injectInput: edit.injectInput ?? false });
    replySet(next);
    const bytes = Buffer.from(JSON.stringify(next));
    if (bytes.length > MAX_SET_BYTES) limit('Quick Reply set exceeds 1 MiB.');
    if (catalog.totalBytes - (source?.byteLength ?? 0) + bytes.length > MAX_LIBRARY_BYTES) limit('Quick Reply library exceeds 8 MiB.');
    publishQuickReplyFile(host, assertContext, session, catalog, file, bytes);
}

/** Source global on/off/toggle; publication never evaluates a reply or touches chat scope. */
export async function updateNativeQuickReplyGlobalSet(host: NativeHelperHost, edit: NativeQuickReplySetLinkEdit): Promise<boolean> {
    const { session, assertContext } = quickReplyContext(host, false);
    // Identity only, not contents: queued Helper saves may legitimately replace settings.json.
    const assertRoot = directorySnapshot(session.directories.root, session.directories.root)!;
    const assertLibraryDirectory = directorySnapshot(session.directories.root, session.directories.quickreplies, true);
    if (host.flushSettings) await host.flushSettings();
    assertContext(); assertRoot(); assertLibraryDirectory?.();
    const catalog = library(session, true);
    if (!catalog.sets.has(edit.name)) { assertContext(); return false; }

    const file = path.join(session.directories.root, SETTINGS_FILE);
    const snapshot = fileSnapshot(session.directories.root, file, MAX_SETTINGS_BYTES, true);
    const settings = snapshot ? json(snapshot.bytes) : {};
    if (!object(settings)) storage('Quick Reply settings document is invalid.');
    const extension = settings.extension_settings;
    if (extension !== undefined && !object(extension)) storage('Quick Reply extension settings are invalid.');
    const extensions = extension ?? {};
    let current = extensions.quickReplyV2;
    if (current === undefined || current === null) {
        const legacy = extensions.quickReply;
        if (legacy !== undefined && legacy !== null && !object(legacy)) storage('Legacy Quick Reply settings are invalid.');
        const name = legacy?.selectedPreset ?? legacy?.name ?? 'Default';
        if (typeof name !== 'string') storage('Legacy Quick Reply selected set is invalid.');
        current = {
            isEnabled: legacy?.quickReplyEnabled ?? false, isCombined: false,
            config: { setList: catalog.sets.has(name) ? [{ set: name, isVisible: true }] : [] },
        };
    }
    if (!object(current)) storage('Quick Reply settings are invalid.');
    const result = editNativeQuickReplySetLinks(current.config, edit);
    assertContext(); assertRoot(); catalog.assertCurrent(); snapshot?.assertCurrent();
    if (!result.changed) return true;

    // QuickReplySettings.toJSON supplies these defaults on a real save. Retain
    // opaque V2 fields and all other scopes instead of rebuilding their objects.
    const quickReplyV2 = {
        isEnabled: false, isCombined: false, isPopout: false, showPopoutButton: true,
        ...current, config: result.config, characterConfigs: current.characterConfigs ?? {},
    };
    const next = { ...settings, extension_settings: { ...extensions, quickReplyV2 } };
    const serialized = JSON.stringify(next, null, 4);
    if (Buffer.byteLength(serialized) > MAX_SETTINGS_BYTES) limit('Quick Reply settings exceed 16 MiB.');
    const publish = () => {
        assertContext(); assertRoot();
        if (globalThis.DATA_ROOT) acquireGenerationOwner(globalThis.DATA_ROOT);
        syncDirectory(session.directories.root);
        assertContext(); assertRoot(); assertLibraryDirectory?.(); catalog.assertCurrent();
        if (snapshot) snapshot.assertCurrent();
        else {
            // existsSync would follow symlinks and treat dangling links as absent.
            try { fs.lstatSync(file); conflict(); }
            catch (error) { if (!object(error) || error.code !== 'ENOENT') throw error; }
        }
        writeFileAtomicSync(file, serialized, { encoding: 'utf8', mode: 0o600, fsync: true });
        syncDirectory(session.directories.root);
        // Helper saves rebase on disk, but other native context consumers retain
        // this session. Refresh only QR state, leaving live Helper/provider data alone.
        if (object(session.settings.extension_settings)) session.settings.extension_settings.quickReplyV2 = quickReplyV2;
        else session.settings.extension_settings = { quickReplyV2 };
        session.extensionSettings.quickReplyV2 = quickReplyV2;
    };
    if (host.publishNativeEffect) host.publishNativeEffect(publish);
    else publish();
    return true;
}
