import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SETTINGS_FILE } from '../constants.js';
import { readTranscriptSnapshot } from './chat-snapshot.js';
import { ApiError, requireSafeId } from './contract.js';
import { assertChatIdle } from './generation-store.js';
import { readGroupConversation } from './group-management.js';
import { resolveChatPath, writeChat, writeSettings, type HeadlessSession } from './session.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { assertNativeAudioPlayer, configureNativeAudioPlayer, dispatchNativeAudioCommand, readNativeSourceAudio, type AudioCurrent, type AudioSelection } from './tavern-helper-audio-transport.js';

type JsonObject = Record<string, unknown>;
export type NativeAudioChannel = 'bgm' | 'ambient';
export type NativeAudioMode = 'repeat_one' | 'repeat_all' | 'shuffle' | 'play_one_and_stop';
export type NativeAudioTrack = { title: string; url: string };
export type NativeAudioSettings = { enabled: boolean; mode: NativeAudioMode; muted: boolean; volume: number };
export type NativeAudioSettingsDocument = { revision: string; enabled: boolean; bgm: NativeAudioSettings; ambient: NativeAudioSettings };
export type NativeAudioPlaylistDocument = AudioSelection & { revision: string; bgm: NativeAudioTrack[]; ambient: NativeAudioTrack[] };

// The runtime owns its helper cache and save queue. This adapter must not write
// settings.json behind that cache. saveGlobal replaces the cache immediately,
// then resolves when the runtime's existing persistence queue is durable.
export type NativeAudioPersistence = {
    globalData(): JsonObject;
    saveGlobal(data: JsonObject): Promise<void>;
};

export type NativeAudioApi = {
    getAudioList(type: unknown): NativeAudioTrack[];
    replaceAudioList(type: unknown, items: unknown): Promise<void>;
    appendAudioList(type: unknown, items: unknown): Promise<void>;
    getAudioSettings(type: unknown): NativeAudioSettings;
    setAudioSettings(type: unknown, patch: unknown): Promise<void>;
    getAudioMasterSettings(): { enabled: boolean };
    setAudioMasterSettings(patch: unknown): Promise<void>;
    playAudio(type: unknown, audio: unknown): Promise<void>;
    pauseAudio(type: unknown): Promise<void>;
    getCurrentAudio(type: unknown): AudioCurrent;
    audioEnable(...args: unknown[]): string;
    audioPlay(...args: unknown[]): Promise<string>;
    audioMode(...args: unknown[]): Promise<string>;
    audioImport(...args: unknown[]): Promise<string>;
    audioSelect(...args: unknown[]): Promise<string>;
};

type AudioState = { enabled: boolean; bgm: NativeAudioSettings; ambient: NativeAudioSettings };
type SettingsPatch = { enabled?: boolean; bgm?: Partial<NativeAudioSettings>; ambient?: Partial<NativeAudioSettings> };
type SettingsTarget = { settings: JsonObject; extensions: JsonObject; helper: JsonObject; revision: string };
type PlaylistSnapshot = { header: JsonObject; chatMetadata: JsonObject; messages: JsonObject[] };
type PlaylistTarget = { selection: AudioSelection; file: string; snapshot: PlaylistSnapshot; helper: JsonObject; document: NativeAudioPlaylistDocument };
type HostGuard = { session: HeadlessSession; handle: string; root: string; selection: HelperSelection };

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_HELPER_BYTES = 7 * 1024 * 1024;
const CHANNELS: readonly NativeAudioChannel[] = ['bgm', 'ambient'];

function object(value: unknown): value is JsonObject {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
function invalid(stored: boolean, message: string): never {
    throw new ApiError(stored ? 422 : 400, stored ? 'storage' : 'validation', message);
}
function container(value: unknown, label: string): JsonObject {
    if (value === undefined) return {};
    if (!object(value)) invalid(true, `Stored ${label} is invalid. Existing state has not been changed.`);
    return value;
}
function fields(value: unknown, allowed: readonly string[], label: string): JsonObject {
    if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) invalid(false, `${label} contains invalid or unknown fields.`);
    return value;
}
function channel(value: unknown): NativeAudioChannel {
    if (value !== 'bgm' && value !== 'ambient') invalid(false, 'Audio channel must be bgm or ambient.');
    return value;
}
function defaults(type: NativeAudioChannel): NativeAudioSettings {
    return { enabled: true, mode: type === 'bgm' ? 'repeat_all' : 'play_one_and_stop', muted: false, volume: 50 };
}
function checkedSettings(value: JsonObject, stored: boolean): Partial<NativeAudioSettings> {
    const result: Partial<NativeAudioSettings> = {};
    for (const key of ['enabled', 'muted'] as const) {
        const field = value[key];
        if (Object.hasOwn(value, key) && field !== undefined) {
            if (typeof field !== 'boolean') invalid(stored, `Audio ${key} must be a boolean.`);
            result[key] = field;
        }
    }
    const mode = value.mode;
    if (Object.hasOwn(value, 'mode') && mode !== undefined) {
        if (mode !== 'repeat_one' && mode !== 'repeat_all' && mode !== 'shuffle' && mode !== 'play_one_and_stop') invalid(stored, 'Audio mode is invalid.');
        result.mode = mode;
    }
    const volume = value.volume;
    if (Object.hasOwn(value, 'volume') && volume !== undefined) {
        if (typeof volume !== 'number' || !Number.isFinite(volume)) invalid(stored, 'Audio volume must be a finite number.');
        // The source schema does not clamp values at load time, only in setters.
        result.volume = stored ? volume : Math.max(0, Math.min(100, volume));
    }
    return result;
}
function audioState(helper: JsonObject): AudioState {
    const raw = container(helper.audio, 'audio settings');
    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') invalid(true, 'Stored audio master enabled must be a boolean.');
    return {
        enabled: raw.enabled === undefined ? true : raw.enabled,
        bgm: { ...defaults('bgm'), ...checkedSettings(container(raw.bgm, 'bgm audio settings'), true) },
        ambient: { ...defaults('ambient'), ...checkedSettings(container(raw.ambient, 'ambient audio settings'), true) },
    };
}
function settingsPatch(value: unknown, ignoreUnknownChannelFields = false): SettingsPatch {
    const patch = fields(value, ['enabled', 'bgm', 'ambient'], 'Audio settings patch');
    const result: SettingsPatch = {};
    if (Object.hasOwn(patch, 'enabled') && patch.enabled !== undefined) {
        if (typeof patch.enabled !== 'boolean') invalid(false, 'Audio master enabled must be a boolean.');
        result.enabled = patch.enabled;
    }
    for (const type of CHANNELS) {
        if (Object.hasOwn(patch, type)) {
            const channelPatch = patch[type];
            if (!object(channelPatch)) invalid(false, 'Audio channel settings patch contains invalid or unknown fields.');
            const edited = checkedSettings(ignoreUnknownChannelFields ? channelPatch : fields(channelPatch, ['enabled', 'mode', 'muted', 'volume'], 'Audio channel settings patch'), false);
            if (Object.keys(edited).length) result[type] = edited;
        }
    }
    return result;
}
function patchHelper(helper: JsonObject, patch: SettingsPatch): JsonObject {
    const current = audioState(helper);
    const raw = container(helper.audio, 'audio settings');
    const audio: JsonObject = { ...raw, enabled: patch.enabled ?? current.enabled };
    for (const type of CHANNELS) {
        const edited = { ...current[type], ...patch[type] };
        // Source volume watchers run after the setter. A changed clamped volume
        // therefore wins over muted in the same patch; an unchanged volume does
        // not trigger the watcher and leaves an explicit muted setting intact.
        if (patch[type]?.volume !== undefined && edited.volume !== current[type].volume) edited.muted = edited.volume === 0;
        audio[type] = { ...container(raw[type], `${type} audio settings`), ...edited };
    }
    const next = { ...helper, audio };
    if (Buffer.byteLength(JSON.stringify(next)) > MAX_HELPER_BYTES) throw new ApiError(413, 'validation', 'Audio helper settings exceed 7 MiB. Existing state has not been changed.');
    return next;
}
function trackFromUrl(url: string, title?: string): NativeAudioTrack {
    return { title: title || url.split('/').at(-1)?.split('.').at(0) || url, url };
}
function playlist(value: unknown, stored = false): NativeAudioTrack[] {
    if (value === undefined && stored) return [];
    if (!Array.isArray(value)) invalid(stored, 'Audio playlist must be an array.');
    const result: NativeAudioTrack[] = [];
    for (const item of value) {
        if (!object(item)) invalid(stored, 'Audio playlist items must be objects.');
        const url = item.url;
        const title = item.title;
        if (typeof url !== 'string') invalid(stored, 'Audio items require a string url and an optional string title.');
        if (stored) {
            try { result.push({ title: String(title), url }); }
            catch { invalid(true, 'Stored audio title cannot be converted to a string.'); }
        } else {
            if (title !== undefined && typeof title !== 'string') invalid(false, 'Audio items require a string url and an optional string title.');
            result.push(trackFromUrl(url, title));
        }
    }
    return result;
}
function digest(value: string | Buffer) {
    return crypto.createHash('sha256').update(value).digest('hex');
}
function expectedRevision(value: unknown, revision: string) {
    if (typeof value !== 'string' || !value) invalid(false, 'An inspected audio revision is required.');
    if (value !== revision) throw new ApiError(409, 'conflict', 'Audio settings or chat changed since inspection. Reload before saving.');
}

/** Read the stored file itself, not the permissive settings reader's fallback. */
function settingsTarget(session: HeadlessSession): SettingsTarget {
    const file = path.join(session.directories.root, SETTINGS_FILE);
    let descriptor: number | undefined;
    let bytes: Buffer | undefined;
    let inspectedRoot = false;
    let inspectedFile = false;
    try {
        const root = fs.lstatSync(session.directories.root);
        if (!root.isDirectory() || root.isSymbolicLink()) invalid(true, 'Settings directory is not a regular directory.');
        inspectedRoot = true;
        const info = fs.lstatSync(file);
        if (!info.isFile() || info.isSymbolicLink()) invalid(true, 'Settings are not a regular file.');
        inspectedFile = true;
        descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const before = fs.fstatSync(descriptor, { bigint: true });
        if (!before.isFile()) invalid(true, 'Settings are not a regular file.');
        if (before.size > BigInt(MAX_BYTES)) throw new ApiError(413, 'validation', 'Stored settings exceed 8 MiB.');
        const buffer = Buffer.alloc(Number(before.size) + 1);
        let length = 0;
        while (length < buffer.length) {
            const count = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
            if (!count) break;
            length += count;
        }
        const after = fs.fstatSync(descriptor, { bigint: true });
        const current = fs.lstatSync(file, { bigint: true });
        if (length !== Number(before.size) || current.isSymbolicLink() || (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const).some(key => before[key] !== after[key] || after[key] !== current[key])) throw new ApiError(409, 'conflict', 'Settings changed while reading. Reload before saving.');
        bytes = buffer.subarray(0, length);
    } catch (error: unknown) {
        if (error instanceof ApiError) throw error;
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT' || !inspectedRoot || inspectedFile) invalid(true, 'Stored settings could not be read safely.');
    } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
    }
    let settings: JsonObject = {};
    if (bytes !== undefined) {
        try {
            const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
            if (!object(parsed)) throw Error('Invalid settings');
            settings = parsed;
        } catch { invalid(true, 'Stored settings contain invalid UTF-8 or JSON. Existing state has not been changed.'); }
    }
    const extensions = container(settings.extension_settings, 'extension settings');
    const helper = container(extensions.tavern_helper, 'Tavern Helper settings');
    const revision = digest(bytes === undefined ? 'missing-settings' : bytes);
    return { settings, extensions, helper, revision };
}

export function readNativeAudioSettings(session: HeadlessSession): NativeAudioSettingsDocument {
    const target = settingsTarget(session);
    return { revision: target.revision, ...audioState(target.helper) };
}

function publishAudioSettings(session: HeadlessSession): NativeAudioSettingsDocument {
    const saved = readNativeAudioSettings(session);
    const { enabled, bgm, ambient } = saved;
    // The revision belongs to the settings document, not the player's strict configuration.
    configureNativeAudioPlayer(session, { settings: { enabled, bgm, ambient } });
    return saved;
}

/** Partial audio patch; its revision covers the complete stored settings file. */
export function saveNativeAudioSettings(session: HeadlessSession, input: unknown): NativeAudioSettingsDocument {
    const body = fields(input, ['expectedRevision', 'enabled', 'bgm', 'ambient'], 'Audio settings edit');
    const target = settingsTarget(session);
    expectedRevision(body.expectedRevision, target.revision);
    const { expectedRevision: _revision, ...patch } = body;
    const helper = patchHelper(target.helper, settingsPatch(patch));
    const settings = { ...target.settings, extension_settings: { ...target.extensions, tavern_helper: helper } };
    if (Buffer.byteLength(JSON.stringify(settings, null, 4)) > MAX_BYTES) throw new ApiError(413, 'validation', 'Audio settings document exceeds 8 MiB.');
    expectedRevision(target.revision, settingsTarget(session).revision);
    writeSettings(session.directories, settings);
    return publishAudioSettings(session);
}

function playlistSelection(id: string, chatId: string, targetKind: 'character' | 'group'): AudioSelection {
    const targetId = requireSafeId(id, targetKind === 'group' ? 'groupId' : 'characterId');
    const selectedChatId = requireSafeId(chatId, 'chatId');
    if (targetKind === 'group') return { groupId: targetId, chatId: selectedChatId };
    if (targetKind === 'character') return { characterId: targetId, chatId: selectedChatId };
    throw new ApiError(400, 'validation', 'Audio playlist target must be character or group.');
}

function playlistTarget(session: HeadlessSession, selection: AudioSelection): PlaylistTarget {
    const group = selection.groupId ? readGroupConversation(session, selection.groupId, selection.chatId) : undefined;
    const file = group ? group.file : resolveChatPath(session, selection.characterId!, selection.chatId);
    const snapshot = group ? group.snapshot : readTranscriptSnapshot(session.directories.chats, file, false, true);
    if (!group && !object(snapshot.header)) invalid(true, 'Chat metadata header is missing.');
    const helper = container(snapshot.chatMetadata.tavern_helper, 'chat Tavern Helper settings');
    const document: NativeAudioPlaylistDocument = {
        ...selection,
        revision: digest(JSON.stringify([session.handle, selection, group?.groupRevision, snapshot.revision])),
        bgm: playlist(helper.bgm, true), ambient: playlist(helper.ambient, true),
    };
    return { selection, file, snapshot: { header: snapshot.header ?? { chat_metadata: snapshot.chatMetadata }, chatMetadata: snapshot.chatMetadata, messages: snapshot.messages }, helper, document };
}

export function readNativeAudioPlaylist(session: HeadlessSession, id: string, chatId: string, targetKind: 'character' | 'group' = 'character'): NativeAudioPlaylistDocument {
    return playlistTarget(session, playlistSelection(id, chatId, targetKind)).document;
}

type PlaylistEdit = { channel: NativeAudioChannel; playlist: NativeAudioTrack[]; operation: 'replace' | 'append' };
type PlaylistMutation = PlaylistEdit | { channel: NativeAudioChannel; operation: 'update'; index: number; track: NativeAudioTrack };
function playlistEdit(body: JsonObject): PlaylistEdit {
    const type = channel(body.channel);
    const operation = body.operation === undefined ? 'replace' : body.operation;
    if (operation !== 'replace' && operation !== 'append') invalid(false, 'Audio playlist operation must be replace or append.');
    return { channel: type, playlist: playlist(body.playlist), operation };
}
function commitPlaylist(session: HeadlessSession, target: PlaylistTarget, edit: PlaylistMutation, recheck?: () => void, host?: NativeHelperHost) {
    const existing = target.helper[edit.channel];
    // Only mutate the private snapshot; the player must not see opaque storage fields.
    let selected = Array.isArray(existing) ? existing : [];
    const tracks = target.document[edit.channel];
    if (edit.operation === 'update') {
        Object.assign(selected[edit.index], edit.track);
        tracks[edit.index] = edit.track;
    } else if (edit.operation === 'append') {
        for (const track of edit.playlist) {
            selected.push(track);
            tracks.push(track);
        }
    } else {
        selected = edit.playlist;
        target.document[edit.channel] = edit.playlist;
    }
    const header = {
        ...target.snapshot.header,
        chat_metadata: { ...target.snapshot.chatMetadata, tavern_helper: { ...target.helper, [edit.channel]: selected } },
    };
    const rows = [header, ...target.snapshot.messages];
    if (Buffer.byteLength(rows.map(row => JSON.stringify(row)).join('\n')) > MAX_BYTES) throw new ApiError(413, 'validation', 'Audio playlist would exceed the 8 MiB chat limit.');
    const publish = () => {
        recheck?.();
        const { groupId, characterId, chatId } = target.selection;
        assertChatIdle(session.handle, (groupId ?? characterId)!, chatId, session.directories, groupId ? 'group' : 'character');
        // Compare complete transcript bytes and the selected group descriptor;
        // a shared chat ID does not make two group selections interchangeable.
        expectedRevision(target.document.revision, playlistTarget(session, target.selection).document.revision);
        writeChat(target.file, rows);
    };
    if (host?.publishNativeEffect) host.publishNativeEffect(publish);
    else publish();
    configureNativeAudioPlayer(session, {
        selection: target.selection,
        playlist: { bgm: target.document.bgm, ambient: target.document.ambient },
    });
}

/** { expectedRevision, channel, playlist, operation?: 'replace' | 'append' }. */
export function saveNativeAudioPlaylist(session: HeadlessSession, id: string, chatId: string, input: unknown, targetKind: 'character' | 'group' = 'character'): NativeAudioPlaylistDocument {
    const body = fields(input, ['expectedRevision', 'channel', 'playlist', 'operation'], 'Audio playlist edit');
    const selection = playlistSelection(id, chatId, targetKind);
    assertChatIdle(session.handle, id, chatId, session.directories, targetKind);
    const target = playlistTarget(session, selection);
    expectedRevision(body.expectedRevision, target.document.revision);
    commitPlaylist(session, target, playlistEdit(body));
    return playlistTarget(session, selection).document;
}

function guard(host: NativeHelperHost): HostGuard {
    host.assertActive();
    const session = host.session();
    return { session, handle: session.handle, root: session.directories.root, selection: { ...host.selection() } };
}
function recheck(host: NativeHelperHost, captured: HostGuard) {
    host.assertActive();
    const current = host.session();
    const selected = host.selection();
    if (current.handle !== captured.handle || current.directories.root !== captured.root || (['presetName', 'characterId', 'groupId', 'chatId'] as const).some(key => selected[key] !== captured.selection[key])) throw new ApiError(409, 'conflict', 'Tavern Helper audio owner or selection changed while the operation was pending.');
}
function selectedChat(selection: HelperSelection): AudioSelection {
    if (!selection.chatId || Boolean(selection.characterId) === Boolean(selection.groupId)) throw new ApiError(409, 'conflict', 'No active chat is selected for the audio playlist.');
    return selection.groupId ? { groupId: selection.groupId, chatId: selection.chatId } : { characterId: selection.characterId!, chatId: selection.chatId };
}

export function createNativeAudioApi(host: NativeHelperHost, persistence: NativeAudioPersistence): NativeAudioApi {
    const commitList = (captured: HostGuard, target: PlaylistTarget, edit: PlaylistMutation) => commitPlaylist(captured.session, target, edit, () => recheck(host, captured), host);
    const getState = () => {
        const captured = guard(host);
        const state = audioState(container(persistence.globalData(), 'Tavern Helper settings'));
        recheck(host, captured);
        return state;
    };
    const saveState = async (input: unknown) => {
        const captured = guard(host);
        // The source setter selects its four known fields; management edits remain strict.
        const patch = settingsPatch(input, true);
        if (!Object.keys(patch).length) return;
        const next = patchHelper(container(persistence.globalData(), 'Tavern Helper settings'), patch);
        recheck(host, captured);
        await persistence.saveGlobal(next);
        recheck(host, captured);
        publishAudioSettings(captured.session);
    };
    const updateList = async (type: unknown, items: unknown, operation: PlaylistEdit['operation']) => {
        const captured = guard(host);
        const parsedChannel = channel(type);
        const selected = selectedChat(captured.selection);
        assertChatIdle(captured.handle, (selected.groupId ?? selected.characterId)!, selected.chatId, captured.session.directories, selected.groupId ? 'group' : 'character');
        const target = playlistTarget(captured.session, selected);
        const edit = { channel: parsedChannel, playlist: playlist(items), operation };
        if (operation === 'append' && !edit.playlist.length) { recheck(host, captured); return; }
        commitList(captured, target, edit);
    };
    const play = async (type: unknown, audio: unknown) => {
        const captured = guard(host);
        const parsedChannel = channel(type);
        const track = playlist([audio])[0];
        // Source playAudio fills the caller's title before touching player state.
        (audio as JsonObject).title = track.title;
        recheck(host, captured);
        const selected = selectedChat(captured.selection);
        assertNativeAudioPlayer(captured.session, selected);
        const target = playlistTarget(captured.session, selected);
        const current = target.document[parsedChannel];
        const index = current.findIndex(item => item.title === track.title || item.url === track.url);
        await dispatchNativeAudioCommand(captured.session, selected, { action: 'play', channel: parsedChannel, track }, () => recheck(host, captured), () => {
            recheck(host, captured);
            if (index < 0) commitList(captured, target, { channel: parsedChannel, playlist: [track], operation: 'append' });
            else if (current[index].url !== track.url || current[index].title !== track.title) {
                commitList(captured, target, { channel: parsedChannel, operation: 'update', index, track });
            }
        });
        recheck(host, captured);
    };
    const transport = async (type: unknown, action: 'pause' | 'resume') => {
        const captured = guard(host);
        const parsedChannel = channel(type);
        const selected = selectedChat(captured.selection);
        await dispatchNativeAudioCommand(captured.session, selected, { action, channel: parsedChannel }, () => recheck(host, captured));
        recheck(host, captured);
    };
    const legacyArguments = (input: unknown) => object(input) && (input.type === 'bgm' || input.type === 'ambient') ? input : undefined;
    const warn = (message: string) => {
        host.assertActive();
        host.diagnostic(`WARN: ${message}`);
        return '';
    };
    const observed = <Args extends unknown[], Result>(operation: (...args: Args) => Promise<Result>) => (...args: Args): Promise<Result> => {
        const pending = operation(...args);
        void pending.catch(error => host.diagnostic(error instanceof Error ? error.message : 'Native audio operation failed.'));
        return pending;
    };
    return {
        getAudioList(type: unknown): NativeAudioTrack[] {
            const parsedChannel = channel(type);
            const captured = guard(host);
            if ((!captured.selection.characterId && !captured.selection.groupId) || !captured.selection.chatId) { recheck(host, captured); return []; }
            const selected = selectedChat(captured.selection);
            const result = playlistTarget(captured.session, selected).document[parsedChannel];
            recheck(host, captured);
            return result;
        },
        replaceAudioList: observed((type: unknown, items: unknown) => updateList(type, items, 'replace')),
        appendAudioList: observed((type: unknown, items: unknown) => updateList(type, items, 'append')),
        getAudioSettings(type: unknown): NativeAudioSettings { return getState()[channel(type)]; },
        setAudioSettings: observed(async (type: unknown, patch: unknown) => saveState({ [channel(type)]: patch })),
        getAudioMasterSettings(): { enabled: boolean } { return { enabled: getState().enabled }; },
        async setAudioMasterSettings(patch: unknown): Promise<void> {
            const body = fields(patch, ['enabled'], 'Audio master settings patch');
            if (typeof body.enabled !== 'boolean') invalid(false, 'Audio master enabled must be a boolean.');
            return saveState({ enabled: body.enabled });
        },
        playAudio: observed(play),
        pauseAudio: observed((type: unknown) => transport(type, 'pause')),
        getCurrentAudio(type: unknown): AudioCurrent {
            const captured = guard(host);
            const parsedChannel = channel(type);
            const selected = (captured.selection.characterId || captured.selection.groupId) && captured.selection.chatId ? selectedChat(captured.selection) : undefined;
            const current = readNativeSourceAudio(captured.session, selected, parsedChannel);
            current.title = selected ? playlistTarget(captured.session, selected).document[parsedChannel].find(item => item.url === current.src)?.title ?? '' : '';
            recheck(host, captured);
            return current;
        },
        audioEnable: () => '',
        audioPlay: observed(async (input: unknown): Promise<string> => {
            const args = legacyArguments(input);
            if (!args) return warn('Invalid arguments for /audioplaypause command');
            await transport(args.type, Boolean(args.play ?? 'true') ? 'resume' : 'pause');
            return '';
        }),
        audioMode: observed(async (input: unknown): Promise<string> => {
            const args = legacyArguments(input);
            const mode = args?.mode;
            const modes = { single: 'repeat_one', repeat: 'repeat_all', random: 'shuffle', stop: 'play_one_and_stop' } as const;
            if (!args || typeof mode !== 'string' || !Object.hasOwn(modes, mode)) return warn('Invalid arguments for /audiomode command');
            await saveState({ [channel(args.type)]: { mode: modes[mode as keyof typeof modes] } });
            return '';
        }),
        audioImport: observed(async (input: unknown, value: unknown): Promise<string> => {
            const args = legacyArguments(input);
            if (!args) return warn('Invalid arguments for /audioplaypause command');
            // Lodash split treats missing input as an empty string. No URLs means no chat or player is needed.
            const text = value ?? '';
            if (typeof text !== 'string') invalid(false, 'Audio import URLs must be a string.');
            const urls = new Set<string>();
            for (const part of text.split(',')) {
                const url = part.trim();
                if (url) urls.add(url);
            }
            if (!urls.size) return warn('Invalid or empty URLs provided for /audioimport command');
            const captured = guard(host);
            const parsedChannel = channel(args.type);
            const selected = selectedChat(captured.selection);
            const target = playlistTarget(captured.session, selected);
            for (const item of target.document[parsedChannel]) urls.delete(item.url);
            if (!urls.size) return warn('Invalid or empty URLs provided for /audioimport command');
            const additions = Array.from(urls, url => trackFromUrl(url));
            const commit = () => commitList(captured, target, { channel: parsedChannel, playlist: additions, operation: 'append' });
            if (Boolean(args.play ?? 'true')) {
                await dispatchNativeAudioCommand(captured.session, selected, { action: 'play', channel: parsedChannel, track: additions[0] }, () => recheck(host, captured), commit);
            } else commit();
            recheck(host, captured);
            return '';
        }),
        audioSelect: observed(async (input: unknown, url: unknown): Promise<string> => {
            if (!url) return warn('Missing URL for /audioselect command');
            if (!object(input) || typeof input.type !== 'string' || typeof url !== 'string') invalid(false, 'Audio selection requires a channel and URL.');
            const captured = guard(host);
            const parsedChannel = channel(input.type.toLowerCase());
            const selected = selectedChat(captured.selection);
            const target = playlistTarget(captured.session, selected);
            const existing = target.document[parsedChannel].find(item => item.url === url);
            const track = existing ?? trackFromUrl(url);
            await dispatchNativeAudioCommand(captured.session, selected, { action: 'play', channel: parsedChannel, track }, () => recheck(host, captured), () => {
                recheck(host, captured);
                if (!existing) commitList(captured, target, { channel: parsedChannel, playlist: [track], operation: 'append' });
            });
            recheck(host, captured);
            return '';
        }),
    };
}
