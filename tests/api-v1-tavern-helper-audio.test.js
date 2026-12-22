import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { SETTINGS_FILE, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { ApiError } from '../dist/src/headless/contract.js';
import { clearGenerations, createGeneration, getGeneration } from '../dist/src/headless/generation-store.js';
import { saveGroup } from '../dist/src/headless/group-management.js';
import { resolveChatPath, writeChat, writeSettings } from '../dist/src/headless/session.js';
import {
    createNativeAudioApi, readNativeAudioPlaylist, readNativeAudioSettings,
    saveNativeAudioPlaylist, saveNativeAudioSettings,
} from '../dist/src/headless/tavern-helper-audio.js';
import { registerNativeAudioPlayer, pollNativeAudioPlayer, ackNativeAudioPlayer, clearNativeAudioPlayers, closeNativeAudioPlayer, readNativeCurrentAudio } from '../dist/src/headless/tavern-helper-audio-transport.js';
import { NativeTavernHelperRuntime } from '../dist/src/headless/tavern-helper-runtime.js';
import { NativeHelperSlash } from '../dist/src/headless/tavern-helper-slash.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';

let root, session, selection, host, persistence, globalData, api, active;
const bgmDefaults = { enabled: true, mode: 'repeat_all', muted: false, volume: 50 };
const ambientDefaults = { enabled: true, mode: 'play_one_and_stop', muted: false, volume: 50 };
const chatFile = (characterId = 'card', chatId = 'room') => resolveChatPath(session, characterId, chatId);
const settingsFile = () => path.join(session.directories.root, SETTINGS_FILE);
const storedRows = () => fs.readFileSync(chatFile(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const storedSettings = () => JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
const listEdit = (document, extra = {}) => ({ expectedRevision: document.revision, channel: 'bgm', playlist: [{ url: 'new.mp3' }], ...extra });
const emptyCurrent = () => ({ src: '', title: '', playing: false, progress: 0 });
function connectPlayer() {
    const settings = readNativeAudioSettings(session);
    const selected = selection.groupId ? { groupId: selection.groupId, chatId: selection.chatId } : { characterId: selection.characterId, chatId: selection.chatId };
    const lists = readNativeAudioPlaylist(session, selected.groupId ?? selected.characterId, selected.chatId, selected.groupId ? 'group' : 'character');
    return registerNativeAudioPlayer(session, selected, { enabled: settings.enabled, bgm: settings.bgm, ambient: settings.ambient, bgmPlaylist: lists.bgm, ambientPlaylist: lists.ambient });
}
function pollPlayer(player) {
    return pollNativeAudioPlayer(session, { playerId: player.playerId, configurationVersion: player.configurationVersion, telemetry: { bgm: emptyCurrent(), ambient: emptyCurrent() } });
}

function groupAudioFixture(header = true, groupId = 'club', chatId = 'shared') {
    for (const id of [groupId, 'alias']) saveGroup(session, { groupId: id, group: { name: id, members: [], chats: [chatId], chat_id: chatId } });
    const rows = storedRows(), file = path.join(session.directories.groupChats, `${chatId}.jsonl`);
    fs.writeFileSync(file, '\ufeff' + (header ? rows : rows.slice(1)).map(row => JSON.stringify(row)).join('\r\n') + '\r\n');
    selection = { groupId, chatId };
    return { file, rows: () => JSON.parse('[' + fs.readFileSync(file, 'utf8').replace(/^\ufeff/, '').trim().split('\n').filter(line => line.trim()).join(',') + ']') };
}

beforeAll(() => setConfigFilePath(path.join(serverDirectory, 'default/config.yaml')));
beforeEach(() => {
    clearGenerations();
    clearNativeAudioPlayers();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-helper-audio-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    session = { handle: 'audio-adapter', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
    globalData = { script: { scripts: [{ id: 'existing', content: 'keep();' }] }, vendor: { opaque: true } };
    writeSettings(directories, {
        oai_settings: { custom_api_key: 'private-provider-value', custom_model: 'preserved-model' },
        extension_settings: { tavern_helper: structuredClone(globalData), provider_plugin: { opaque: [1, 2] } },
        vendor_settings: { retained: true },
    });
    writeChat(chatFile(), [
        { chat_metadata: { variables: { count: 3 }, tavern_helper: { vendor: { retained: true }, ambient: [{ title: 'Rain', url: 'rain.ogg', opaque: { retained: true } }] } }, user_name: 'Reader', vendor_header: { retained: true } },
        { mes: 'Stored message', is_user: false, swipes: ['Stored message', 'Alternative'], extra: { media: ['opaque'] }, vendor: { retained: true } },
        { vendor_only_row: { retained: true } },
    ]);
    selection = { characterId: 'card', chatId: 'room', presetName: 'Preset' };
    active = true;
    host = {
        session: () => session,
        selection: () => ({ ...selection }),
        assertActive: () => { if (!active) throw new ApiError(409, 'conflict', 'Owner is disposed.'); },
        emit: jest.fn(async () => undefined),
        diagnostic: jest.fn(),
        applyMacroLike: text => text,
    };
    persistence = {
        globalData: () => globalData,
        saveGlobal: jest.fn(async data => {
            globalData = data;
            const settings = storedSettings();
            settings.extension_settings.tavern_helper = structuredClone(data);
            writeSettings(session.directories, settings);
        }),
    };
    api = createNativeAudioApi(host, persistence);
});
afterEach(() => {
    jest.restoreAllMocks();
    clearNativeAudioPlayers();
    clearGenerations();
    fs.rmSync(root, { recursive: true, force: true });
});

describe('native audio source data behavior', () => {
    test('returns both source channel defaults and an independent master switch without writing', () => {
        const before = fs.readFileSync(settingsFile());
        expect(api.getAudioSettings('bgm')).toEqual(bgmDefaults);
        expect(api.getAudioSettings('ambient')).toEqual(ambientDefaults);
        expect(api.getAudioMasterSettings()).toEqual({ enabled: true });
        expect(readNativeAudioSettings(session)).toEqual({ revision: expect.any(String), enabled: true, bgm: bgmDefaults, ambient: ambientDefaults });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
        expect(persistence.saveGlobal).not.toHaveBeenCalled();
    });

    test('uses the exact source title formula and retains duplicates and input order', async () => {
        const network = jest.spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('Unexpected audio fetch.'); });
        const input = [
            { url: 'https://audio.invalid/song.live.mp3?download=1#part' },
            { url: 'https://audio.invalid/song.live.mp3?download=1#part' },
            { title: 'Same title', url: 'first.ogg' },
            { title: 'Same title', url: 'second.ogg' },
            { title: '', url: 'https://audio.invalid/.hidden.mp3' },
            { url: 'https://audio.invalid/folder/' },
            { url: 'https://audio.invalid/a%20b.mp3' },
            { url: 'data:audio/ogg;base64,AAAA' },
            { url: '' },
        ];
        const original = structuredClone(input);
        await api.replaceAudioList('bgm', input);
        expect(input).toEqual(original);
        expect(api.getAudioList('bgm')).toEqual([
            { title: 'song', url: input[0].url }, { title: 'song', url: input[1].url },
            { title: 'Same title', url: 'first.ogg' }, { title: 'Same title', url: 'second.ogg' },
            { title: input[4].url, url: input[4].url }, { title: input[5].url, url: input[5].url },
            { title: 'a%20b', url: input[6].url }, { title: 'ogg;base64,AAAA', url: input[7].url },
            { title: '', url: '' },
        ]);
        await api.appendAudioList('bgm', [{ url: input[0].url }, { title: 'Same title', url: 'first.ogg' }]);
        expect(api.getAudioList('bgm').slice(-2)).toEqual([{ title: 'song', url: input[0].url }, { title: 'Same title', url: 'first.ogg' }]);
        expect(api.getAudioList('bgm')).toHaveLength(11);
        expect(host.emit).not.toHaveBeenCalled();
        expect(network).not.toHaveBeenCalled();
    });

    test('returns detached playlist and settings snapshots, not live storage references', async () => {
        await api.replaceAudioList('bgm', [{ url: 'song.mp3' }]);
        const list = api.getAudioList('bgm');
        list[0].title = 'Not saved'; list.push({ title: 'Not saved', url: 'not-saved' });
        const settings = api.getAudioSettings('bgm'); settings.volume = 99;
        const master = api.getAudioMasterSettings(); master.enabled = false;
        expect(api.getAudioList('bgm')).toEqual([{ title: 'song', url: 'song.mp3' }]);
        expect(api.getAudioSettings('bgm')).toEqual(bgmDefaults);
        expect(api.getAudioMasterSettings()).toEqual({ enabled: true });
    });

    test('requires an actual channel settings patch rather than accepting undefined', async () => {
        await expect(api.setAudioSettings('bgm', undefined)).rejects.toMatchObject({ status: 400 });
        expect(persistence.saveGlobal).not.toHaveBeenCalled();
    });

    test('settings persist through the supplied cache queue and retain opaque helper and provider data', async () => {
        globalData.audio = { enabled: true, vendor: { retain: true }, bgm: { ...bgmDefaults, vendor: ['retain'] }, ambient: { ...ambientDefaults, vendor: 'retain' } };
        const opaque = structuredClone(globalData);
        await api.setAudioSettings('bgm', { volume: 70, mode: 'shuffle', enabled: false });
        await api.setAudioMasterSettings({ enabled: false });
        const reloaded = createNativeAudioApi(host, { ...persistence, globalData: () => storedSettings().extension_settings.tavern_helper });
        expect(reloaded.getAudioSettings('bgm')).toEqual({ enabled: false, mode: 'shuffle', muted: false, volume: 70 });
        expect(reloaded.getAudioSettings('ambient')).toEqual(ambientDefaults);
        expect(reloaded.getAudioMasterSettings()).toEqual({ enabled: false });
        expect(globalData.script).toEqual(opaque.script);
        expect(globalData.vendor).toEqual(opaque.vendor);
        expect(globalData.audio.vendor).toEqual(opaque.audio.vendor);
        expect(globalData.audio.bgm.vendor).toEqual(opaque.audio.bgm.vendor);
        expect(globalData.audio.ambient).toEqual(opaque.audio.ambient);
        expect(storedSettings()).toMatchObject({ oai_settings: { custom_api_key: 'private-provider-value', custom_model: 'preserved-model' }, extension_settings: { provider_plugin: { opaque: [1, 2] } }, vendor_settings: { retained: true } });
        expect(persistence.saveGlobal).toHaveBeenCalledTimes(2);
    });

    test('clamps finite volume and deterministically applies the source changed-volume mute watcher', async () => {
        await api.setAudioSettings('bgm', { volume: -20, muted: false });
        expect(api.getAudioSettings('bgm')).toMatchObject({ volume: 0, muted: true });
        await api.setAudioSettings('bgm', { volume: 500, muted: true });
        expect(api.getAudioSettings('bgm')).toMatchObject({ volume: 100, muted: false });
        await api.setAudioSettings('bgm', { muted: true });
        expect(api.getAudioSettings('bgm')).toMatchObject({ volume: 100, muted: true });
        // Assigning the same volume does not fire the source watcher.
        await api.setAudioSettings('bgm', { volume: 100, muted: true });
        expect(api.getAudioSettings('bgm')).toMatchObject({ volume: 100, muted: true });
        await api.setAudioSettings('ambient', { volume: 12.5 });
        expect(api.getAudioSettings('ambient').volume).toBe(12.5);
    });

    test.each(['bgm', 'ambient'])('ignores empty, unrelated and undefined %s settings without changing the saved revision or device configuration', async type => {
        const player = connectPlayer(), before = fs.readFileSync(settingsFile());
        const configuration = pollPlayer(player).configurationVersion;
        for (const patch of [{}, { playing: true, progress: 25 }, { enabled: undefined, mode: undefined, muted: undefined, volume: undefined }]) {
            await api.setAudioSettings(type, patch);
            expect(fs.readFileSync(settingsFile())).toEqual(before);
            expect(pollPlayer(player).configurationVersion).toBe(configuration);
        }
        expect(persistence.saveGlobal).not.toHaveBeenCalled();
        expect(globalData).not.toHaveProperty('audio');
        expect(api.getAudioSettings('bgm')).toEqual(bgmDefaults);
        await api.setAudioSettings('bgm', { ...api.getAudioSettings('bgm'), volume: 70, playing: true, progress: 25 });
        expect(api.getAudioSettings('bgm')).toEqual({ ...bgmDefaults, volume: 70 });
        expect(globalData.audio.bgm).not.toHaveProperty('playing');
        expect(globalData.audio.bgm).not.toHaveProperty('progress');
        expect(storedSettings().extension_settings.tavern_helper.audio.bgm).toEqual({ ...bgmDefaults, volume: 70 });
        expect(persistence.saveGlobal).toHaveBeenCalledTimes(1);
    });

    test('settings, legacy mode and master edits keep the same player and its pending playback alive', async () => {
        const player = connectPlayer();
        const pending = api.playAudio('ambient', { title: 'Rain', url: 'rain.ogg' });
        await api.setAudioSettings('ambient', { volume: -1, muted: false });
        expect(await api.audioMode({ type: 'bgm', mode: 'random' })).toBe('');
        await api.setAudioMasterSettings({ enabled: false });
        const delivered = pollPlayer(player);
        expect(delivered.configuration).toEqual({
            ...player.configuration, enabled: false, bgm: { ...bgmDefaults, mode: 'shuffle' },
            ambient: { ...ambientDefaults, volume: 0, muted: true },
        });
        const [command] = delivered.commands;
        expect(command).toMatchObject({ action: 'play', channel: 'ambient', track: { title: 'Rain', url: 'rain.ogg' } });
        const current = { src: 'rain.ogg', title: 'Rain', playing: true, progress: 8 };
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: command.id, ok: true, current });
        await pending;
        expect(api.getCurrentAudio('ambient')).toEqual(current);
        const inspected = readNativeAudioSettings(session);
        const saved = saveNativeAudioSettings(session, { expectedRevision: inspected.revision, enabled: true, bgm: { volume: 19 } });
        const updated = pollPlayer({ ...player, configurationVersion: delivered.configurationVersion });
        expect(updated.configuration).toEqual({ ...delivered.configuration, enabled: true, bgm: { ...bgmDefaults, mode: 'shuffle', volume: 19 } });
        expect(saved.revision).not.toBe(inspected.revision);
        expect(updated.commands).toEqual([]);
    });

    test('fresh helper reads preserve a peer script mutation made between audio edits', async () => {
        await api.setAudioSettings('bgm', { volume: 10 });
        globalData = { ...globalData, peer_added: { preserve: true } };
        await api.setAudioSettings('ambient', { volume: 20 });
        expect(globalData.peer_added).toEqual({ preserve: true });
        expect(globalData.audio.bgm.volume).toBe(10);
    });

    test('lists are isolated by selected chat and preserve the opposite channel, header, and opaque rows', async () => {
        const before = storedRows();
        writeChat(chatFile('other', 'room'), [{ chat_metadata: { tavern_helper: { bgm: [{ title: 'Other', url: 'other.mp3' }] } } }, { mes: 'Other transcript' }]);
        const otherBefore = fs.readFileSync(chatFile('other', 'room'));
        await api.replaceAudioList('bgm', [{ url: 'one.mp3' }]);
        const after = storedRows();
        expect(after.slice(1)).toEqual(before.slice(1));
        expect(after[0].vendor_header).toEqual(before[0].vendor_header);
        expect(after[0].chat_metadata.variables).toEqual(before[0].chat_metadata.variables);
        expect(after[0].chat_metadata.tavern_helper.ambient).toEqual(before[0].chat_metadata.tavern_helper.ambient);
        expect(after[0].chat_metadata.tavern_helper.vendor).toEqual(before[0].chat_metadata.tavern_helper.vendor);
        expect(fs.readFileSync(chatFile('other', 'room'))).toEqual(otherBefore);
        selection = { characterId: 'other', chatId: 'room' };
        expect(api.getAudioList('bgm')).toEqual([{ title: 'Other', url: 'other.mp3' }]);
    });

    test('append retains opaque existing track fields and source load-time title coercion', async () => {
        const rows = storedRows();
        rows[0].chat_metadata.tavern_helper.bgm = [{ title: 42, url: 'same.mp3', vendor: { retain: true } }];
        writeChat(chatFile(), rows);
        expect(api.getAudioList('bgm')).toEqual([{ title: '42', url: 'same.mp3' }]);
        await api.appendAudioList('bgm', [{ title: '42', url: 'same.mp3' }]);
        expect(storedRows()[0].chat_metadata.tavern_helper.bgm).toEqual([{ title: 42, url: 'same.mp3', vendor: { retain: true } }, { title: '42', url: 'same.mp3' }]);
    });

    test('an empty append leaves a missing channel absent and the inspected transcript revision usable', async () => {
        const before = fs.readFileSync(chatFile());
        const inspected = readNativeAudioPlaylist(session, 'card', 'room');
        await api.appendAudioList('bgm', []);
        expect(fs.readFileSync(chatFile())).toEqual(before);
        expect(saveNativeAudioPlaylist(session, 'card', 'room', listEdit(inspected)).bgm).toEqual([{ title: 'new', url: 'new.mp3' }]);
    });

    test('no selected chat reads an empty list but cannot silently discard a list write', async () => {
        const before = fs.readFileSync(chatFile());
        selection = {};
        expect(api.getAudioList('bgm')).toEqual([]);
        await expect(api.replaceAudioList('bgm', [])).rejects.toMatchObject({ status: 409, code: 'conflict' });
        await expect(api.appendAudioList('ambient', [{ url: 'new.mp3' }])).rejects.toMatchObject({ status: 409 });
        expect(fs.readFileSync(chatFile())).toEqual(before);
    });
});

describe('revisioned native audio management', () => {
    test('settings patches retain provider/script fields, use full-file revisions, and do not expose credentials', () => {
        const before = readNativeAudioSettings(session);
        expect(JSON.stringify(before)).not.toContain('private-provider-value');
        const saved = saveNativeAudioSettings(session, { expectedRevision: before.revision, enabled: false, bgm: { volume: 0 }, ambient: { mode: 'repeat_one' } });
        expect(saved).toMatchObject({ enabled: false, bgm: { volume: 0, muted: true }, ambient: { mode: 'repeat_one', volume: 50 } });
        expect(storedSettings().extension_settings.tavern_helper.script).toEqual(globalData.script);
        expect(storedSettings().oai_settings.custom_api_key).toBe('private-provider-value');
        expect(() => saveNativeAudioSettings(session, { expectedRevision: before.revision, enabled: true })).toThrow('changed since inspection');
        const inspected = readNativeAudioSettings(session);
        fs.appendFileSync(settingsFile(), '\n');
        expect(() => saveNativeAudioSettings(session, { expectedRevision: inspected.revision, bgm: { volume: 30 } })).toThrow('changed since inspection');
    });

    test('playlist revisions cover all transcript bytes and are bound to the target chat', () => {
        const before = readNativeAudioPlaylist(session, 'card', 'room');
        const saved = saveNativeAudioPlaylist(session, 'card', 'room', listEdit(before));
        expect(saved.bgm).toEqual([{ title: 'new', url: 'new.mp3' }]);
        expect(() => saveNativeAudioPlaylist(session, 'card', 'room', listEdit(before))).toThrow('changed since inspection');
        writeChat(chatFile('card', 'second'), storedRows());
        expect(() => saveNativeAudioPlaylist(session, 'card', 'second', listEdit(saved))).toThrow('changed since inspection');
        const inspected = readNativeAudioPlaylist(session, 'card', 'room');
        fs.appendFileSync(chatFile(), '\n');
        expect(() => saveNativeAudioPlaylist(session, 'card', 'room', listEdit(inspected))).toThrow('changed since inspection');
    });

    test('REST append preserves duplicates, the ambient channel, and all opaque rows', () => {
        const original = storedRows();
        const before = readNativeAudioPlaylist(session, 'card', 'room');
        const saved = saveNativeAudioPlaylist(session, 'card', 'room', listEdit(before, { operation: 'append', playlist: [{ url: 'one.live.mp3' }, { url: 'one.live.mp3' }] }));
        expect(saved.bgm).toEqual([{ title: 'one', url: 'one.live.mp3' }, { title: 'one', url: 'one.live.mp3' }]);
        expect(saved.ambient).toEqual([{ title: 'Rain', url: 'rain.ogg' }]);
        expect(storedRows().slice(1)).toEqual(original.slice(1));
    });

    test('rechecks the full file after input evaluation before writing', () => {
        const inspected = readNativeAudioPlaylist(session, 'card', 'room');
        const changed = [...storedRows(), { vendor: 'concurrent opaque addition' }];
        let changedOnce = false;
        const track = { get url() { if (!changedOnce) { changedOnce = true; writeChat(chatFile(), changed); } return 'new.mp3'; } };
        expect(() => saveNativeAudioPlaylist(session, 'card', 'room', listEdit(inspected, { playlist: [track] }))).toThrow('changed since inspection');
        expect(storedRows()).toEqual(changed);
    });

    test('accepted and unresolved generations fence playlist writes, but not reads or global audio settings', async () => {
        const inspected = readNativeAudioPlaylist(session, 'card', 'room');
        const before = fs.readFileSync(chatFile());
        const { record } = createGeneration({ handle: session.handle, characterId: 'card', chatId: 'room', clientRequestId: 'audio-admitted', type: 'normal', directories: session.directories });
        expect(() => saveNativeAudioPlaylist(session, 'card', 'room', listEdit(inspected))).toThrow('active generation');
        await expect(api.appendAudioList('bgm', [{ url: 'new.mp3' }])).rejects.toThrow('active generation');
        expect(api.getAudioList('ambient')).toHaveLength(1);
        await api.setAudioSettings('bgm', { enabled: false });
        clearGenerations();
        expect(getGeneration(record.requestId, session.handle, session.directories).status).toBe('unknown');
        expect(() => saveNativeAudioPlaylist(session, 'card', 'room', listEdit(inspected))).toThrow('unresolved generation');
        expect(fs.readFileSync(chatFile())).toEqual(before);
    });

    test('a generation admitted during input evaluation is caught immediately before commit', () => {
        const inspected = readNativeAudioPlaylist(session, 'card', 'room');
        const before = fs.readFileSync(chatFile());
        let admitted = false;
        const track = { get url() {
            if (!admitted) {
                admitted = true;
                createGeneration({ handle: session.handle, characterId: 'card', chatId: 'room', clientRequestId: 'audio-racing', type: 'normal', directories: session.directories });
            }
            return 'new.mp3';
        } };
        expect(() => saveNativeAudioPlaylist(session, 'card', 'room', listEdit(inspected, { playlist: [track] }))).toThrow('active generation');
        expect(fs.readFileSync(chatFile())).toEqual(before);
    });
});

describe('audio validation and fail-closed storage', () => {
    test.each(['BGM', '', 'voice', null, 0, {}])('rejects invalid channel %p without touching storage', async type => {
        const before = fs.readFileSync(chatFile());
        expect(() => api.getAudioList(type)).toThrow('Audio channel');
        expect(() => api.getAudioSettings(type)).toThrow('Audio channel');
        await expect(api.replaceAudioList(type, [])).rejects.toMatchObject({ status: 400 });
        await expect(api.setAudioSettings(type, {})).rejects.toMatchObject({ status: 400 });
        expect(fs.readFileSync(chatFile())).toEqual(before);
        expect(persistence.saveGlobal).not.toHaveBeenCalled();
    });

    test.each([null, {}, 'url', [null], [{ url: 5 }], [{ url: 'song.mp3', title: false }], Array(1)])('rejects invalid playlist %p', async input => {
        const before = fs.readFileSync(chatFile());
        await expect(api.replaceAudioList('bgm', input)).rejects.toMatchObject({ status: 400, code: 'validation' });
        expect(fs.readFileSync(chatFile())).toEqual(before);
    });

    test.each([null, [], { enabled: 'false' }, { muted: 1 }, { mode: 'repeat' }, { mode: 'REPEAT_ALL' }, { volume: NaN }, { volume: Infinity }, { volume: -Infinity }, { volume: '50' }])('rejects invalid channel settings %p', async patch => {
        const before = fs.readFileSync(settingsFile());
        await expect(api.setAudioSettings('bgm', patch)).rejects.toMatchObject({ status: 400, code: 'validation' });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
        expect(persistence.saveGlobal).not.toHaveBeenCalled();
    });

    test.each([{}, { enabled: 'false' }, { enabled: false, playing: true }])('rejects invalid master settings %p', async patch => {
        await expect(api.setAudioMasterSettings(patch)).rejects.toMatchObject({ status: 400 });
        expect(persistence.saveGlobal).not.toHaveBeenCalled();
    });

    test.each([
        '', '{"mes":"headerless"}', '{"chat_metadata":null}', '{"chat_metadata":[]}',
        '{"chat_metadata":{},"mes":"ambiguous"}', '{"chat_metadata":{}}\n{"broken":',
        '{"chat_metadata":{}}\nnull', '{"chat_metadata":{}}\n[]',
        '{"chat_metadata":{}}\n{"chat_metadata":{}}',
        '{"chat_metadata":{"tavern_helper":[]}}', '{"chat_metadata":{"tavern_helper":{"bgm":null}}}',
    ])('rejects corrupt/missing metadata or JSONL without repair: %p', async text => {
        fs.writeFileSync(chatFile(), text);
        const before = fs.readFileSync(chatFile());
        expect(() => readNativeAudioPlaylist(session, 'card', 'room')).toThrow();
        await expect(api.appendAudioList('bgm', [{ url: 'new.mp3' }])).rejects.toMatchObject({ status: 422 });
        expect(fs.readFileSync(chatFile())).toEqual(before);
    });

    test('rejects missing chat files rather than creating a header or playlist', async () => {
        fs.unlinkSync(chatFile());
        await expect(api.replaceAudioList('bgm', [])).rejects.toMatchObject({ status: 404 });
        expect(fs.existsSync(chatFile())).toBe(false);
    });

    test.each([{ expectedRevision: '' }, { enabled: 'false' }, { bgm: { mode: 'random' } }, { bgm: { playing: true } }, { ambient: { volume: null } }, { provider: 'not-allowed' }])('rejects invalid REST settings edits: %p', patch => {
        const inspected = readNativeAudioSettings(session);
        const before = fs.readFileSync(settingsFile());
        expect(() => saveNativeAudioSettings(session, { expectedRevision: inspected.revision, ...patch })).toThrow(expect.objectContaining({ status: 400, code: 'validation' }));
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });

    test.each([{ expectedRevision: '' }, { channel: 'voice' }, { playlist: null }, { operation: 'upsert' }, { provider: 'not-allowed' }])('rejects invalid REST playlist edits: %p', patch => {
        const inspected = readNativeAudioPlaylist(session, 'card', 'room');
        const before = fs.readFileSync(chatFile());
        expect(() => saveNativeAudioPlaylist(session, 'card', 'room', listEdit(inspected, patch))).toThrow(expect.objectContaining({ status: 400, code: 'validation' }));
        expect(fs.readFileSync(chatFile())).toEqual(before);
    });

    test('settings reads reject invalid UTF-8 and oversized stored files instead of defaulting', () => {
        fs.writeFileSync(settingsFile(), Buffer.from([0xff]));
        expect(() => readNativeAudioSettings(session)).toThrow(expect.objectContaining({ status: 422 }));
        expect(fs.readFileSync(settingsFile())).toEqual(Buffer.from([0xff]));
        fs.writeFileSync(settingsFile(), ' '.repeat(8 * 1024 * 1024 + 1));
        expect(() => readNativeAudioSettings(session)).toThrow(expect.objectContaining({ status: 413 }));
    });

    test('malformed stored title coercion is a storage error, not a partial playlist repair', async () => {
        fs.writeFileSync(chatFile(), '{"chat_metadata":{"tavern_helper":{"bgm":[{"url":"song.mp3","title":{"toString":null}}]}}}');
        const before = fs.readFileSync(chatFile());
        await expect(api.replaceAudioList('bgm', [])).rejects.toMatchObject({ status: 422, code: 'storage' });
        expect(fs.readFileSync(chatFile())).toEqual(before);
    });

    test('rejects invalid UTF-8, oversized files, and excessive transcript rows', async () => {
        fs.writeFileSync(chatFile(), Buffer.concat([Buffer.from('{"chat_metadata":{}}\n{"mes":"'), Buffer.from([0xff]), Buffer.from('"}') ]));
        await expect(api.replaceAudioList('bgm', [])).rejects.toMatchObject({ status: 422 });
        fs.writeFileSync(chatFile(), ' '.repeat(8 * 1024 * 1024 + 1));
        await expect(api.replaceAudioList('bgm', [])).rejects.toMatchObject({ status: 413 });
        fs.writeFileSync(chatFile(), '{"chat_metadata":{}}\n' + '{"opaque":true}\n'.repeat(10001));
        await expect(api.replaceAudioList('bgm', [])).rejects.toMatchObject({ status: 413 });
    });

    test.each(['null', '[]', '{', '{"extension_settings":[]}', '{"extension_settings":{"tavern_helper":null}}', '{"extension_settings":{"tavern_helper":{"audio":{"bgm":{"volume":"50"}}}}}'])('rejects corrupt stored settings %p without resetting defaults', text => {
        fs.writeFileSync(settingsFile(), text);
        expect(() => readNativeAudioSettings(session)).toThrow();
        expect(() => saveNativeAudioSettings(session, { expectedRevision: 'stale', enabled: false })).toThrow();
        expect(fs.readFileSync(settingsFile(), 'utf8')).toBe(text);
    });

    test('refuses symbolic-link chat directories and settings files', async () => {
        const originalDirectory = path.dirname(chatFile());
        const retained = path.join(session.directories.chats, 'retained-card');
        fs.renameSync(originalDirectory, retained);
        try {
            fs.symlinkSync(retained, originalDirectory, process.platform === 'win32' ? 'junction' : 'dir');
        } catch (error) {
            if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
            fs.renameSync(retained, originalDirectory);
            return;
        }
        const before = fs.readFileSync(path.join(retained, 'room.jsonl'));
        await expect(api.replaceAudioList('bgm', [])).rejects.toMatchObject({ status: 422 });
        expect(fs.readFileSync(path.join(retained, 'room.jsonl'))).toEqual(before);
        fs.unlinkSync(originalDirectory);
        fs.renameSync(retained, originalDirectory);
        const target = path.join(root, 'retained-settings.json');
        fs.renameSync(settingsFile(), target);
        try { fs.symlinkSync(target, settingsFile(), 'file'); } catch (error) {
            if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
            fs.renameSync(target, settingsFile());
            return;
        }
        const settingsBefore = fs.readFileSync(target);
        expect(() => readNativeAudioSettings(session)).toThrow('regular file');
        expect(fs.readFileSync(target)).toEqual(settingsBefore);
    });
});

describe('native audio player-backed source behavior', () => {
    test('audio Slash waits for real playback receipts before running the next command and preserves source string coercion', async () => {
        const slashApi = { ...api, getVariables: () => ({}), replaceVariables: () => undefined, getPresetNames: () => [], getLoadedPresetName: () => '', getGlobalWorldbookNames: () => [], substitudeMacros: text => text };
        const player = connectPlayer(), slash = new NativeHelperSlash('audio-slash', host, slashApi, text => text);
        try {
            const pending = slash.trigger('/audioimport type=bgm play=false first.mp3,first.mp3,second.mp3 | /audiomode type=bgm mode=single');
            let command;
            for (let attempt = 0; attempt < 50 && !command; attempt++) { await new Promise(setImmediate); command = pollPlayer(player).commands[0]; }
            expect(command).toMatchObject({ action: 'play', channel: 'bgm', track: { title: 'first', url: 'first.mp3' } });
            expect(api.getAudioList('bgm')).toEqual([{ title: 'first', url: 'first.mp3' }, { title: 'second', url: 'second.mp3' }]);
            expect(api.getAudioSettings('bgm').mode).toBe('repeat_all');
            expect(persistence.saveGlobal).not.toHaveBeenCalled();
            ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: command.id, ok: true, current: { src: 'first.mp3', title: 'first', playing: true, progress: 0 } });
            expect(await pending).toBe('');
            expect(api.getAudioList('bgm')).toEqual([{ title: 'first', url: 'first.mp3' }, { title: 'second', url: 'second.mp3' }]);
            expect(api.getAudioSettings('bgm').mode).toBe('repeat_one');
        } finally { slash.dispose(); }
    });

    test('a rejected audio Slash receipt prevents subsequent persistent commands without replaying delivery', async () => {
        await api.replaceAudioList('bgm', [{ title: 'Tune', url: 'tune.mp3' }]);
        const slashApi = { ...api, getVariables: () => ({}), replaceVariables: () => undefined, getPresetNames: () => [], getLoadedPresetName: () => '', getGlobalWorldbookNames: () => [], substitudeMacros: text => text };
        const player = connectPlayer(), slash = new NativeHelperSlash('audio-rejected', host, slashApi, text => text);
        try {
            const pending = slash.trigger('/audioplay type=bgm | /audiomode type=bgm mode=single');
            const rejected = expect(pending).rejects.toThrow('rejected');
            let command;
            for (let attempt = 0; attempt < 50 && !command; attempt++) { await new Promise(setImmediate); command = pollPlayer(player).commands[0]; }
            expect(command).toMatchObject({ action: 'resume', channel: 'bgm' });
            ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: command.id, ok: false, current: emptyCurrent(), error: 'Playback denied' });
            await rejected;
            expect(persistence.saveGlobal).not.toHaveBeenCalled();
            expect(pollPlayer(player).commands).toEqual([]);
        } finally { slash.dispose(); }
    });

    test('reads initial logical state without a device or selection and never claims physical playback', () => {
        expect(api.getCurrentAudio('ambient')).toEqual(emptyCurrent());
        selection = {};
        expect(api.getCurrentAudio('bgm')).toEqual(emptyCurrent());
        active = false;
        expect(() => api.getCurrentAudio('bgm')).toThrow('disposed');
    });

    test('derives the current title from the current playlist while retaining an already selected source', async () => {
        await api.replaceAudioList('bgm', [{ title: 'First', url: 'first.mp3' }]);
        const player = connectPlayer();
        expect(api.getCurrentAudio('bgm')).toEqual({ src: 'first.mp3', title: 'First', playing: false, progress: 0 });
        await api.replaceAudioList('bgm', [{ title: 'Renamed', url: 'first.mp3' }]);
        expect(api.getCurrentAudio('bgm').title).toBe('Renamed');
        await api.replaceAudioList('bgm', []);
        expect(api.getCurrentAudio('bgm')).toEqual({ src: 'first.mp3', title: '', playing: false, progress: 0 });
        closeNativeAudioPlayer(session, { playerId: player.playerId });
        expect(api.getCurrentAudio('bgm')).toEqual(emptyCurrent());
        const replacement = registerNativeAudioPlayer(session, { characterId: selection.characterId, chatId: selection.chatId, replaceDisconnected: true }, { enabled: true, bgm: bgmDefaults, ambient: ambientDefaults, bgmPlaylist: [], ambientPlaylist: [] });
        expect(replacement.playerId).not.toBe(player.playerId); expect(api.getCurrentAudio('bgm')).toEqual(emptyCurrent());
    });

    test('shares immediate play and pause state across scripts without allowing old poll or receipt state to undo a newer request', async () => {
        const player = connectPlayer(), peer = createNativeAudioApi(host, persistence);
        const playing = api.playAudio('bgm', { title: 'Requested', url: 'requested.mp3' });
        expect(peer.getCurrentAudio('bgm')).toEqual({ src: 'requested.mp3', title: 'Requested', playing: true, progress: 0 });
        const play = pollPlayer(player).commands[0];
        expect(api.getCurrentAudio('bgm').playing).toBe(true);
        const paused = peer.pauseAudio('bgm');
        expect(api.getCurrentAudio('bgm').playing).toBe(false);
        const pause = pollPlayer(player).commands[0];
        const stopped = { src: 'requested.mp3', title: 'Device title is not authoritative', playing: false, progress: 17 };
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: pause.id, ok: true, current: stopped });
        await paused;
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: play.id, ok: true, current: { ...stopped, playing: true, progress: 2 } });
        await playing;
        expect(api.getCurrentAudio('bgm')).toEqual({ ...stopped, title: 'Requested' });
        expect(readNativeCurrentAudio(session, { characterId: selection.characterId, chatId: selection.chatId }, 'bgm').playing).toBe(true);
    });

    test('playlist edits do not select a track; failed playback receipts do not claim playback success', async () => {
        const player = connectPlayer();
        await api.replaceAudioList('bgm', [{ title: 'Old', url: 'old.mp3' }]);
        expect(api.getCurrentAudio('bgm')).toEqual(emptyCurrent());
        await api.appendAudioList('bgm', [{ title: 'New', url: 'new.mp3' }]);
        expect(api.getCurrentAudio('bgm')).toEqual(emptyCurrent());
        const pending = api.playAudio('bgm', { title: 'New', url: 'new.mp3' });
        const command = pollPlayer(player).commands[0];
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: command.id, ok: false, current: { src: 'new.mp3', title: '', playing: false, progress: 0 }, error: 'Autoplay denied' });
        await expect(pending).rejects.toMatchObject({ code: 'conflict' });
        expect(api.getCurrentAudio('bgm')).toEqual({ src: 'new.mp3', title: 'New', playing: false, progress: 0 });
        selection = { ...selection, chatId: 'other' };
        writeChat(chatFile('card', 'other'), [{ chat_metadata: {} }]);
        expect(api.getCurrentAudio('bgm')).toEqual(emptyCurrent());
    });

    test('an earlier receipt cannot undo pending pause and later telemetry can update the settled logical store', async () => {
        const player = connectPlayer();
        const playing = api.playAudio('bgm', { title: 'Track', url: 'track.mp3' }), play = pollPlayer(player).commands[0];
        const paused = api.pauseAudio('bgm'), pause = pollPlayer(player).commands[0];
        const physical = { src: 'track.mp3', title: 'Track', playing: true, progress: 10 };
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: play.id, ok: true, current: physical }); await playing;
        expect(api.getCurrentAudio('bgm').playing).toBe(false);
        pollNativeAudioPlayer(session, { playerId: player.playerId, configurationVersion: player.configurationVersion, telemetry: { bgm: physical, ambient: emptyCurrent() } });
        expect(api.getCurrentAudio('bgm').playing).toBe(false);
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: pause.id, ok: true, current: { ...physical, playing: false } }); await paused;
        pollNativeAudioPlayer(session, { playerId: player.playerId, configurationVersion: player.configurationVersion, telemetry: { bgm: { ...physical, progress: 42 }, ambient: emptyCurrent() } });
        expect(api.getCurrentAudio('bgm')).toEqual({ ...physical, progress: 42 });
    });

    test('retains last logical observation past telemetry freshness without presenting it as a fresh device observation', () => {
        let now = 2_000_000; jest.spyOn(Date, 'now').mockImplementation(() => now);
        const player = connectPlayer();
        const current = { src: 'rain.ogg', title: 'Device title', playing: true, progress: 35 };
        pollNativeAudioPlayer(session, { playerId: player.playerId, configurationVersion: 1, telemetry: { bgm: emptyCurrent(), ambient: current } });
        now += 3001;
        expect(api.getCurrentAudio('ambient')).toEqual({ ...current, title: 'Rain' });
        expect(() => readNativeCurrentAudio(session, { characterId: selection.characterId, chatId: selection.chatId }, 'ambient')).toThrow('Fresh audio telemetry');
        now += 7000;
        expect(api.getCurrentAudio('ambient')).toEqual(emptyCurrent());
    });

    test.each([undefined, '', 'Explicit title'])('fills the caller playAudio title synchronously before a failed device receipt (title=%s)', async title => {
        const player = connectPlayer();
        const audio = { url: 'https://audio.invalid/song.live.mp3', ...(title === undefined ? {} : { title }), opaque: { keep: true } };
        const expected = title || 'song';
        const pending = api.playAudio('bgm', audio);
        expect(audio).toEqual({ url: 'https://audio.invalid/song.live.mp3', title: expected, opaque: { keep: true } });
        const command = pollPlayer(player).commands[0];
        expect(command.track).toEqual({ url: audio.url, title: expected });
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: command.id, ok: false, current: emptyCurrent(), error: 'Playback denied' });
        await expect(pending).rejects.toMatchObject({ code: 'conflict' });
        expect(audio.title).toBe(expected);
        expect(api.getAudioList('bgm')).toEqual([{ url: audio.url, title: expected }]);
    });

    test('merges playAudio by title and waits for actual player acknowledgement without server media fetches', async () => {
        await api.replaceAudioList('bgm', [{ title: 'Tune', url: 'old.mp3' }, { title: 'Other', url: 'other.mp3' }]);
        const player = connectPlayer();
        const network = jest.spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('Unexpected server media fetch.'); });
        let complete = false;
        const pending = api.playAudio('bgm', { title: 'Tune', url: 'new.mp3' }).then(() => { complete = true; });
        expect(api.getAudioList('bgm')).toEqual([{ title: 'Tune', url: 'new.mp3' }, { title: 'Other', url: 'other.mp3' }]);
        await Promise.resolve();
        expect(complete).toBe(false);
        const command = pollPlayer(player).commands[0];
        expect(command).toMatchObject({ action: 'play', channel: 'bgm', track: { title: 'Tune', url: 'new.mp3' } });
        const current = { src: 'new.mp3', title: 'Tune', playing: true, progress: 12.5 };
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: command.id, ok: true, current });
        await pending;
        expect(api.getCurrentAudio('bgm')).toEqual(current);
        expect(network).not.toHaveBeenCalled();
    });

    test.each([
        ['url', { title: 'New', url: 'first.mp3' }],
        ['title', { title: 'First', url: 'second.mp3' }],
        ['neither', { title: 'Third', url: 'third.mp3' }],
    ])('playAudio changes only the first matching row by %s and preserves stored track metadata', async (match, track) => {
        const rows = storedRows();
        const first = { title: 'First', url: 'first.mp3', opaque: { keep: 1 } };
        const second = { title: 'New', url: 'second.mp3', opaque: { keep: 2 } };
        const third = { title: 42, url: 'numeric.mp3', opaque: true };
        rows[0].chat_metadata.tavern_helper.bgm = [first, second, third];
        writeChat(chatFile(), rows);
        const player = connectPlayer();
        const pending = api.playAudio('bgm', track);
        const expected = match === 'neither' ? [first, second, third, track] : [{ ...first, ...track }, second, third];
        expect(storedRows()[0].chat_metadata.tavern_helper.bgm).toEqual(expected);
        const visible = expected.map(({ title, url }) => ({ title: String(title), url }));
        expect(api.getAudioList('bgm')).toEqual(visible);
        const current = { src: track.url, title: track.title, playing: true, progress: 0 };
        expect(api.getCurrentAudio('bgm')).toEqual(current);
        const delivered = pollPlayer(player);
        expect(delivered.configuration.bgmPlaylist).toEqual(visible);
        const [command] = delivered.commands;
        expect(command.track).toEqual(track);
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: command.id, ok: true, current: { ...current, progress: 71 } });
        await pending;
        const before = fs.readFileSync(chatFile());
        const replay = api.playAudio('bgm', track);
        expect(api.getCurrentAudio('bgm')).toEqual(current);
        expect(fs.readFileSync(chatFile())).toEqual(before);
        const repeated = pollPlayer({ ...player, configurationVersion: delivered.configurationVersion });
        expect(repeated.configuration).toBeUndefined();
        expect(repeated.commands[0]).toMatchObject({ action: 'play', track });
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: repeated.commands[0].id, ok: true, current });
        await replay;
    });

    test('legacy select lowercases the channel, matches by exact URL only and keeps the first duplicate title', async () => {
        const original = [{ title: 'new', url: 'old.wav' }, { title: 'Custom', url: 'dup.wav' }, { title: 'Later', url: 'dup.wav' }];
        await api.replaceAudioList('ambient', original);
        const player = connectPlayer(), before = fs.readFileSync(chatFile());
        const selected = api.audioSelect({ type: 'AMBIENT' }, 'dup.wav');
        expect(fs.readFileSync(chatFile())).toEqual(before);
        const first = pollPlayer(player).commands[0];
        expect(first).toMatchObject({ action: 'play', channel: 'ambient', track: original[1] });
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: first.id, ok: true, current: { src: 'dup.wav', title: 'Later', playing: true, progress: 57 } });
        expect(await selected).toBe('');
        expect(api.getCurrentAudio('ambient').title).toBe('Custom');
        const added = api.audioSelect({ type: 'Ambient' }, 'new.live.wav');
        const track = { title: 'new', url: 'new.live.wav' };
        const current = { src: track.url, title: track.title, playing: true, progress: 0 };
        expect(api.getAudioList('ambient')).toEqual([...original, track]);
        expect(api.getCurrentAudio('ambient')).toEqual(current);
        const second = pollPlayer(player).commands[0];
        expect(second).toMatchObject({ action: 'play', channel: 'ambient', track });
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: second.id, ok: true, current });
        expect(await added).toBe('');
    });

    test('rejects unsafe playback before editing the source playlist', async () => {
        const player = connectPlayer();
        const before = fs.readFileSync(chatFile());
        await expect(api.playAudio('bgm', { url: 'javascript:alert(1)' })).rejects.toMatchObject({ status: 400, code: 'validation' });
        expect(fs.readFileSync(chatFile())).toEqual(before);
        expect(pollPlayer(player).commands).toEqual([]);
    });

    test('imports unique new URLs without a player when source play is explicitly false', async () => {
        const before = storedRows();
        expect(await api.audioImport({ type: 'bgm', play: false }, ' one.mp3, one.mp3,two.mp3,,')).toBe('');
        expect(api.getAudioList('bgm')).toEqual([{ title: 'one', url: 'one.mp3' }, { title: 'two', url: 'two.mp3' }]);
        expect(await api.audioImport({ type: 'bgm', play: false }, 'one.mp3')).toBe('');
        expect(api.getAudioList('bgm')).toEqual([{ title: 'one', url: 'one.mp3' }, { title: 'two', url: 'two.mp3' }]);
        expect(storedRows().slice(1)).toEqual(before.slice(1));
        expect(storedRows()[0].chat_metadata.tavern_helper.ambient).toEqual(before[0].chat_metadata.tavern_helper.ambient);
    });

    test('import plays only the first genuinely new URL, even when its derived title collides', async () => {
        const player = connectPlayer();
        const pending = api.audioImport({ type: 'ambient', play: 'false' }, 'rain.ogg, Rain.live.ogg , ,rain.ogg, Rain.live.ogg, rain.OGG');
        const first = { title: 'Rain', url: 'Rain.live.ogg' };
        expect(api.getAudioList('ambient')).toEqual([{ title: 'Rain', url: 'rain.ogg' }, first, { title: 'rain', url: 'rain.OGG' }]);
        const delivered = pollPlayer(player);
        expect(delivered.commands).toEqual([expect.objectContaining({ action: 'play', channel: 'ambient', track: first })]);
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: delivered.commands[0].id, ok: true, current: { src: first.url, title: first.title, playing: true, progress: 0 } });
        expect(await pending).toBe('');
    });

    test.each([['false', 'resume', true], [false, 'pause', false]])('retains source Boolean coercion for deprecated audioPlay (%s)', async (play, action, playing) => {
        await api.replaceAudioList('bgm', [{ title: 'Tune', url: 'tone.wav' }]);
        const player = connectPlayer();
        const pending = api.audioPlay({ type: 'bgm', play });
        const command = pollPlayer(player).commands[0];
        expect(command.action).toBe(action);
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: command.id, ok: true, current: { src: 'tone.wav', title: 'Tune', playing, progress: 0 } });
        expect(await pending).toBe('');
    });
});

describe('native audio lifecycle and unsupported transport', () => {
    test.each(['selection', 'owner', 'disposed'])('rechecks %s before a native playlist mutation', async change => {
        const before = fs.readFileSync(chatFile());
        const track = { get url() {
            if (change === 'selection') selection = { ...selection, chatId: 'changed' };
            if (change === 'owner') session = { ...session, handle: 'another-owner' };
            if (change === 'disposed') active = false;
            return 'new.mp3';
        } };
        await expect(api.replaceAudioList('bgm', [track])).rejects.toMatchObject({ status: 409, code: 'conflict' });
        expect(fs.readFileSync(chatFile())).toEqual(before);
    });

    test('rechecks selection after reading the live helper cache but before calling saveGlobal', async () => {
        persistence.globalData = () => { selection = {}; return globalData; };
        const before = fs.readFileSync(settingsFile());
        await expect(api.setAudioSettings('bgm', { volume: 10 })).rejects.toMatchObject({ status: 409 });
        expect(persistence.saveGlobal).not.toHaveBeenCalled();
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });

    test.each(['selection', 'owner', 'disposed'])('rechecks %s after awaiting settings durability', async change => {
        let release;
        persistence.saveGlobal = jest.fn(data => { globalData = data; return new Promise(resolve => { release = resolve; }); });
        const pending = api.setAudioSettings('bgm', { volume: 10 });
        expect(globalData.audio.bgm.volume).toBe(10);
        if (change === 'selection') selection = { ...selection, presetName: 'changed' };
        if (change === 'owner') session = { ...session, handle: 'another-owner' };
        if (change === 'disposed') active = false;
        release();
        await expect(pending).rejects.toMatchObject({ status: 409, code: 'conflict' });
    });

    test('propagates durability failures instead of reporting a successful settings write', async () => {
        persistence.saveGlobal = jest.fn(async () => { throw new ApiError(422, 'storage', 'Disk write failed.'); });
        await expect(api.setAudioSettings('ambient', { mode: 'shuffle' })).rejects.toMatchObject({ code: 'storage' });
    });

    test.each([
        ['audioPlay', [{ type: 'BGM' }], 'Invalid arguments for /audioplaypause command'],
        ['audioImport', [{ type: 'Ambient' }, 'rain.ogg'], 'Invalid arguments for /audioplaypause command'],
        ['audioMode', [{ type: 'ambient', mode: 'RANDOM' }], 'Invalid arguments for /audiomode command'],
        ['audioMode', [{ type: 'ambient', mode: 'constructor' }], 'Invalid arguments for /audiomode command'],
        ['audioSelect', [{}, ''], 'Missing URL for /audioselect command'],
        ['audioImport', [{ type: 'bgm' }], 'Invalid or empty URLs provided for /audioimport command'],
        ['audioImport', [{ type: 'ambient' }, ' rain.ogg, rain.ogg '], 'Invalid or empty URLs provided for /audioimport command'],
    ])('%s returns the source empty string and diagnostic without dispatching for %j', async (name, args, message) => {
        const player = connectPlayer(), before = fs.readFileSync(chatFile());
        expect(await api[name](...args)).toBe('');
        expect(host.diagnostic.mock.calls).toEqual([[`WARN: ${message}`]]);
        expect(fs.readFileSync(chatFile())).toEqual(before);
        expect(pollPlayer(player).commands).toEqual([]);
        expect(persistence.saveGlobal).not.toHaveBeenCalled();
    });

    test('empty imports require no selection, while playAudio fills its input title before reporting a missing chat', async () => {
        selection = {};
        expect(await api.audioImport({ type: 'bgm' }, ' , , ')).toBe('');
        expect(host.diagnostic).toHaveBeenCalledWith('WARN: Invalid or empty URLs provided for /audioimport command');
        const track = { url: 'a/tone.live.mp3' };
        const pending = api.playAudio('bgm', track);
        expect(track.title).toBe('tone');
        await expect(pending).rejects.toMatchObject({ status: 409 });
    });

    test('non-awaited legacy and modern data writes report failures without losing the rejection for awaiting callers', async () => {
        persistence.saveGlobal = jest.fn(async () => { throw new ApiError(422, 'storage', 'Storage unavailable.'); });
        selection = {};
        void api.audioMode({ type: 'ambient', mode: 'single' });
        void api.setAudioSettings('bgm', { volume: 22 });
        void api.appendAudioList('ambient', [{ url: 'rain.ogg' }]);
        await expect(api.replaceAudioList('bgm', [])).rejects.toMatchObject({ status: 409 });
        await new Promise(setImmediate);
        expect(host.diagnostic.mock.calls.map(([message]) => message).sort()).toEqual([
            'No active chat is selected for the audio playlist.', 'No active chat is selected for the audio playlist.',
            'Storage unavailable.', 'Storage unavailable.',
        ]);
    });

    test('preserves audioEnable as the source deprecated empty-string no-op', () => {
        expect(api.audioEnable({ type: 'bgm', state: 'off' })).toBe('');
        expect(persistence.saveGlobal).not.toHaveBeenCalled();
        expect(host.emit).not.toHaveBeenCalled();
    });

    test.each([['single', 'repeat_one'], ['repeat', 'repeat_all'], ['random', 'shuffle'], ['stop', 'play_one_and_stop']])('maps source audioMode %s to persisted mode', async (sourceMode, storedMode) => {
        expect(await api.audioMode({ type: 'bgm', mode: sourceMode })).toBe('');
        expect(api.getAudioSettings('bgm').mode).toBe(storedMode);
        expect(persistence.saveGlobal).toHaveBeenCalledTimes(1);
    });

    test('leaves invalid audioMode arguments untouched', async () => {
        expect(await api.audioMode({ type: 'BGM', mode: 'single' })).toBe('');
        expect(await api.audioMode({ type: 'bgm', mode: 'invalid' })).toBe('');
        expect(persistence.saveGlobal).not.toHaveBeenCalled();
    });

    test.each([
        ['playAudio', ['bgm', { url: 'https://audio.invalid/new.mp3' }]],
        ['pauseAudio', ['bgm']],
        ['audioPlay', [{ type: 'bgm' }]],
        ['audioImport', [{ type: 'bgm' }, 'https://audio.invalid/new.mp3']],
        ['audioSelect', [{ type: 'bgm' }, 'https://audio.invalid/new.mp3']],
    ])('%s rejects unavailable playback before any side effect', async (name, args) => {
        const settingsBefore = fs.readFileSync(settingsFile());
        const chatBefore = fs.readFileSync(chatFile());
        const cacheBefore = structuredClone(globalData);
        const network = jest.spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('Unexpected audio fetch.'); });
        await expect(api[name](...args)).rejects.toMatchObject({ status: 501, code: 'unsupported' });
        expect(fs.readFileSync(settingsFile())).toEqual(settingsBefore);
        expect(fs.readFileSync(chatFile())).toEqual(chatBefore);
        expect(globalData).toEqual(cacheBefore);
        expect(persistence.saveGlobal).not.toHaveBeenCalled();
        expect(host.emit).not.toHaveBeenCalled();
        expect(network).not.toHaveBeenCalled();
    });
});

describe('native group-chat audio ownership and persistence', () => {
    test.each([false, true])('reads group playlists without a speaker or writes and preserves every row on first save (header=%s)', async header => {
        const original = storedRows(), characterBytes = fs.readFileSync(chatFile()), settingsBytes = fs.readFileSync(settingsFile());
        const group = groupAudioFixture(header), groupBytes = fs.readFileSync(group.file);
        expect(api.getAudioList('bgm')).toEqual([]);
        expect(api.getAudioList('ambient')).toEqual(header ? [{ title: 'Rain', url: 'rain.ogg' }] : []);
        expect(readNativeAudioPlaylist(session, 'club', 'shared', 'group')).toMatchObject({ groupId: 'club', chatId: 'shared' });
        expect(fs.readFileSync(group.file)).toEqual(groupBytes);
        await api.replaceAudioList('bgm', [{ title: 'Tune', url: 'tune.mp3' }]);
        await api.appendAudioList('bgm', [{ title: 'Tune', url: 'tune.mp3' }]);
        expect(group.rows().slice(1)).toEqual(original.slice(1));
        expect(group.rows()[0].chat_metadata.tavern_helper.bgm).toEqual([{ title: 'Tune', url: 'tune.mp3' }, { title: 'Tune', url: 'tune.mp3' }]);
        if (header) {
            expect(group.rows()[0].vendor_header).toEqual(original[0].vendor_header);
            expect(group.rows()[0].chat_metadata.variables).toEqual(original[0].chat_metadata.variables);
            expect(group.rows()[0].chat_metadata.tavern_helper.ambient).toEqual(original[0].chat_metadata.tavern_helper.ambient);
            expect(group.rows()[0].chat_metadata.tavern_helper.vendor).toEqual(original[0].chat_metadata.tavern_helper.vendor);
        }
        selection = { groupId: 'alias', chatId: 'shared' };
        expect(api.getAudioList('bgm')).toHaveLength(2);
        expect(fs.readFileSync(chatFile())).toEqual(characterBytes);
        expect(fs.readFileSync(settingsFile())).toEqual(settingsBytes);
    });

    test('binds management revisions to target kind, exact group and complete descriptor and transcript bytes', () => {
        const group = groupAudioFixture(true, 'card', 'room');
        const character = readNativeAudioPlaylist(session, 'card', 'room');
        const selected = readNativeAudioPlaylist(session, 'card', 'room', 'group');
        expect(() => saveNativeAudioPlaylist(session, 'card', 'room', listEdit(character), 'group')).toThrow('changed since inspection');
        expect(() => saveNativeAudioPlaylist(session, 'alias', 'room', listEdit(selected), 'group')).toThrow('changed since inspection');
        fs.appendFileSync(path.join(session.directories.groups, 'card.json'), '\n');
        expect(() => saveNativeAudioPlaylist(session, 'card', 'room', listEdit(selected), 'group')).toThrow('changed since inspection');
        const current = readNativeAudioPlaylist(session, 'card', 'room', 'group');
        fs.appendFileSync(group.file, '\n');
        expect(() => saveNativeAudioPlaylist(session, 'card', 'room', listEdit(current), 'group')).toThrow('changed since inspection');
        expect(group.rows()[0].chat_metadata.tavern_helper.bgm).toBeUndefined();
    });

    test.each(['selection', 'descriptor', 'transcript', 'generation', 'owner', 'publication'])('rechecks group %s after evaluating playlist input and before publishing', async change => {
        const group = groupAudioFixture(), before = fs.readFileSync(group.file);
        if (change === 'publication') host.publishNativeEffect = () => { throw new ApiError(409, 'conflict', 'Publication was cancelled.'); };
        let changed = false;
        const track = { get url() {
            if (!changed) {
                changed = true;
                if (change === 'selection') selection = { groupId: 'alias', chatId: 'shared' };
                if (change === 'descriptor') fs.appendFileSync(path.join(session.directories.groups, 'club.json'), '\n');
                if (change === 'transcript') fs.appendFileSync(group.file, '\n');
                if (change === 'generation') createGeneration({ handle: session.handle, targetKind: 'group', characterId: 'alias', chatId: 'shared', clientRequestId: 'group-audio-race', type: 'normal', directories: session.directories });
                if (change === 'owner') active = false;
            }
            return 'new.mp3';
        } };
        await expect(api.replaceAudioList('bgm', [track])).rejects.toMatchObject({ status: 409 });
        expect(fs.readFileSync(group.file)).toEqual(change === 'transcript' ? Buffer.concat([before, Buffer.from('\n')]) : before);
    });

    test('fences active and unresolved admissions through another group sharing the chat while retaining read access', async () => {
        const group = groupAudioFixture(), before = fs.readFileSync(group.file);
        const inspected = readNativeAudioPlaylist(session, 'club', 'shared', 'group');
        const { record } = createGeneration({ handle: session.handle, targetKind: 'group', characterId: 'alias', chatId: 'shared', clientRequestId: 'group-audio-active', type: 'normal', directories: session.directories });
        expect(api.getAudioList('ambient')).toEqual([{ title: 'Rain', url: 'rain.ogg' }]);
        await expect(api.appendAudioList('bgm', [{ url: 'new.mp3' }])).rejects.toThrow('active generation');
        expect(() => saveNativeAudioPlaylist(session, 'club', 'shared', listEdit(inspected), 'group')).toThrow('active generation');
        clearGenerations();
        expect(getGeneration(record.requestId, session.handle, session.directories).status).toBe('unknown');
        await expect(api.replaceAudioList('bgm', [])).rejects.toThrow('unresolved generation');
        expect(fs.readFileSync(group.file)).toEqual(before);
    });

    test('rechecks group identity after awaiting global audio settings durability', async () => {
        groupAudioFixture();
        let release;
        persistence.saveGlobal = data => { globalData = data; return new Promise(resolve => { release = resolve; }); };
        const pending = api.setAudioSettings('bgm', { volume: 10 });
        selection = { groupId: 'alias', chatId: 'shared' };
        release();
        await expect(pending).rejects.toMatchObject({ status: 409 });
    });

    test.each(['modern', 'legacy-import', 'legacy-select', 'legacy-resume'])('executes %s playback and pause only through the selected group device receipt', async operation => {
        const group = groupAudioFixture(false), character = fs.readFileSync(chatFile());
        const track = { title: 'tune', url: 'tune.mp3' };
        if (operation === 'legacy-resume') await api.replaceAudioList('bgm', [track]);
        const player = connectPlayer();
        const pending = operation === 'modern' ? api.playAudio('bgm', track)
            : operation === 'legacy-import' ? api.audioImport({ type: 'bgm' }, track.url)
                : operation === 'legacy-select' ? api.audioSelect({ type: 'bgm' }, track.url)
                    : api.audioPlay({ type: 'bgm' });
        let complete = false;
        void pending.then(() => { complete = true; });
        await Promise.resolve();
        expect(complete).toBe(false);
        const command = pollPlayer(player).commands[0];
        expect(command.action).toBe(operation === 'legacy-resume' ? 'resume' : 'play');
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: command.id, ok: true, current: { src: track.url, title: 'Device title', playing: true, progress: 10 } });
        await pending;
        expect(api.getCurrentAudio('bgm')).toEqual({ src: track.url, title: track.title, playing: true, progress: 10 });
        const paused = api.pauseAudio('bgm'), pause = pollPlayer(player).commands[0];
        expect(pause.action).toBe('pause');
        ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: pause.id, ok: true, current: { src: track.url, title: '', playing: false, progress: 10 } });
        await paused;
        expect(api.getCurrentAudio('bgm').playing).toBe(false);
        expect(group.rows().slice(1)).toEqual(storedRows().slice(1));
        expect(fs.readFileSync(chatFile())).toEqual(character);
    });

    test('a real saved Helper script retains a same-group device across native start and retires it on shared-chat group change', async () => {
        const group = groupAudioFixture(false), settings = storedSettings();
        settings.extension_settings.tavern_helper.script = { enabled: { global: true }, scripts: [{
            type: 'script', id: 'group-audio', name: 'Group audio', enabled: true, data: {},
            content: `eventOn('group-audio', async () => {
                await replaceAudioList('bgm', [{title:'Saved tune',url:'saved.mp3'}]);
                const audio = {url:'Saved tune.mp3'};
                await playAudio('bgm', audio);
                replaceVariables({callerTitle:audio.title,list:getAudioList('bgm'),current:getCurrentAudio('bgm')}, {type:'script'});
            });`,
        }] };
        writeSettings(session.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(session, 'native', runtime.getStatus(session).revision, selection);
            const player = connectPlayer();
            await runtime.start(session, selection);
            const pending = runtime.emit('group-audio');
            let command;
            for (let attempt = 0; attempt < 50 && !command; ++attempt) {
                await new Promise(setImmediate);
                command = pollPlayer(player).commands[0];
            }
            expect(command).toMatchObject({ action: 'play', channel: 'bgm', track: { title: 'Saved tune', url: 'Saved tune.mp3' } });
            ackNativeAudioPlayer(session, { playerId: player.playerId, commandId: command.id, ok: true, current: { src: 'Saved tune.mp3', title: '', playing: true, progress: 25 } });
            await pending;
            expect(runtime.getStatus(session).diagnostics).toEqual([]);
            expect(storedSettings().extension_settings.tavern_helper.script.scripts[0].data).toEqual({ callerTitle: 'Saved tune', list: [{ title: 'Saved tune', url: 'Saved tune.mp3' }], current: { src: 'Saved tune.mp3', title: 'Saved tune', playing: true, progress: 25 } });
            expect(group.rows()[0].chat_metadata.tavern_helper.bgm).toEqual([{ title: 'Saved tune', url: 'Saved tune.mp3' }]);
            await runtime.start(session, { groupId: 'alias', chatId: 'shared' });
            expect(() => pollPlayer(player)).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        } finally { await runtime.stop(); }
    });
});
