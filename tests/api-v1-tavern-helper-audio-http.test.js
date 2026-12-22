import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { DEFAULT_USER, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { writeSettings } from '../dist/src/headless/session.js';
import { stopAllTavernHelperRuntimes } from '../dist/src/headless/tavern-helper-runtime.js';
import { clearGenerations, createGeneration, getGeneration } from '../dist/src/headless/generation-store.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';

let root, directories, otherDirectories, server, base;
const selection = { characterId: 'audio-card', chatId: 'Audio' };
const current = () => ({ src: '', title: '', playing: false, progress: 0 });
const telemetry = () => ({ bgm: current(), ambient: current() });
const playlistUrl = '/tavern-helper/audio/playlist?characterId=audio-card&chatId=Audio';
const chatFile = () => path.join(directories.chats, 'audio-card', 'Audio.jsonl');
const groupSelection = { groupId: selection.characterId, chatId: selection.chatId };
const groupPlaylistUrl = (selected = groupSelection) => `/tavern-helper/audio/playlist?${new URLSearchParams(selected)}`;
const playlistEdit = (document, playlist = [{ title: 'Group tone', url: 'group.wav' }]) => ({ expectedRevision: document.revision, channel: 'bgm', playlist });
const storedRows = file => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);

function groupFixture(header = false) {
    const group = { name: 'Audio Group', members: ['audio-card.png'], disabled_members: [], chat_id: 'Audio', chats: ['Audio'], activation_strategy: 1, generation_mode: 1, vendor: { keep: true } };
    const descriptor = path.join(directories.groups, 'audio-card.json');
    fs.writeFileSync(descriptor, JSON.stringify(group));
    fs.writeFileSync(path.join(directories.groups, 'audio-other.json'), JSON.stringify(group));
    const file = path.join(directories.groupChats, 'Audio.jsonl');
    const messages = [
        { name: 'Historical outsider', is_user: false, mes: 'Message zero must survive', extra: { vendor: true }, original_avatar: 'missing.png' },
        { name: 'User', is_user: true, mes: 'Group question', extra: { opaque: ['keep'] } },
    ];
    fs.writeFileSync(file, [...(header ? [{ chat_metadata: { vendor: { keep: true }, tavern_helper: { ambient: [{ title: 'Wind', url: 'wind.ogg' }] } }, vendor_header: 'keep' }] : []), ...messages].map(JSON.stringify).join('\n'));
    return { group, descriptor, file, messages };
}

async function selectGroup() {
    expect((await request('/tavern-helper/runtime/start', 'POST', groupSelection)).status).toBe(200);
}

async function request(resource, method = 'GET', body, account = 'audio-http') {
    const response = await fetch(base + resource, { method, headers: { 'Content-Type': 'application/json', 'X-Audio-Test-Account': account }, body: body === undefined ? undefined : JSON.stringify(body) });
    const result = response.headers.get('content-type')?.includes('application/json') ? await response.json() : await response.text();
    return { status: response.status, body: result, headers: response.headers };
}
async function poll(player) {
    return request('/tavern-helper/audio/player/poll', 'POST', { playerId: player.playerId, configurationVersion: player.configurationVersion, telemetry: telemetry() });
}
async function nextCommand(player) {
    const deadline = Date.now() + 1500;
    do {
        const result = await poll(player);
        expect(result.status).toBe(200);
        if (result.body.commands.length) return result.body.commands[0];
        await new Promise(resolve => setTimeout(resolve, 10));
    } while (Date.now() < deadline);
    throw new Error('Native script did not dispatch an audio command.');
}

beforeAll(() => setConfigFilePath(path.join(serverDirectory, 'default/config.yaml')));
beforeEach(async () => {
    clearGenerations();
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-audio-http-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    otherDirectories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, 'other-account', value)]));
    for (const directory of Object.values(otherDirectories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(otherDirectories, {});
    writeSettings(directories, { main_api: 'openai', oai_settings: { chat_completion_source: 'openai', openai_model: 'test-model' }, vendor: { keep: true }, extension_settings: { tavern_helper: {
        script: { enabled: { global: true }, scripts: [{ type: 'script', id: 'audio-proof', name: 'Audio proof', enabled: true, content: `
            eventOn('audio-proof-forget', () => { playAudio('bgm', { title: 'No player', url: 'missing.wav' }); });
            eventOn('audio-proof-play', async () => { const pending = playAudio('bgm', { title: 'Tone', url: 'tone.wav' }); console.info('Requested audio ' + JSON.stringify(getCurrentAudio('bgm'))); await pending; console.info('Audio player confirmed'); });
            eventOn('audio-proof-settings', async () => { await setAudioSettings('ambient', { volume: 17 }); });
            eventOn('audio-proof-empty-settings', async () => {
                for (const type of ['bgm', 'ambient']) {
                    await setAudioSettings(type, {});
                    await setAudioSettings(type, { playing: true, volume: undefined });
                }
            });
        ` }] },
    } } });
    const app = express();
    app.use(express.json({ limit: '8mb' }));
    app.use((req, _res, next) => {
        const foreign = req.get('X-Audio-Test-Account') === 'other-account';
        req.user = { profile: { ...DEFAULT_USER, handle: foreign ? 'other-account' : 'audio-http' }, directories: foreign ? otherDirectories : directories };
        next();
    });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const card = { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Audio Character', description: '', extensions: {} } };
    expect((await request('/characters', 'POST', { characterId: selection.characterId, card })).status).toBe(201);
    fs.mkdirSync(path.dirname(chatFile()), { recursive: true });
    fs.writeFileSync(chatFile(), [{ chat_metadata: { vendor: { keep: true }, tavern_helper: { ambient: [{ title: 'Rain', url: 'rain.ogg' }] } }, vendor_header: 'keep' }, { name: 'Audio Character', is_user: false, mes: 'Stored answer', extra: { vendor: true } }].map(JSON.stringify).join('\n'));
    const mode = await request('/tavern-helper/runtime');
    expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision, ...selection })).status).toBe(200);
});
afterEach(async () => {
    await stopAllTavernHelperRuntimes();
    clearGenerations();
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.SILLYTAVERN_API_V1_ENABLED;
});

describe('native audio HTTP and runtime integration', () => {
    test('revision-checks settings while keeping active script cache and unrelated data current', async () => {
        const capabilities = await request('/capabilities');
        expect(capabilities.body.resources).toMatchObject({ tavernHelperAudio: true, tavernHelperAudioTransport: true });
        const inspected = await request('/tavern-helper/audio/settings');
        expect(inspected.headers.get('cache-control')).toBe('no-store');
        const saved = await request('/tavern-helper/audio/settings', 'PUT', { expectedRevision: inspected.body.revision, bgm: { volume: 66 } });
        expect(saved.status).toBe(200);
        expect((await request('/tavern-helper/audio/settings', 'PUT', { expectedRevision: inspected.body.revision, bgm: { volume: 3 } })).status).toBe(409);
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'audio-proof-settings' })).status).toBe(200);
        const latest = await request('/tavern-helper/audio/settings');
        expect(latest.body).toMatchObject({ bgm: { volume: 66 }, ambient: { volume: 17 } });
        const settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
        expect(settings.vendor).toEqual({ keep: true });
        expect(settings.extension_settings.tavern_helper.script.scripts[0].id).toBe('audio-proof');
    });
    test('saved scripts leave an inspected settings revision usable after empty audio patches', async () => {
        const inspected = await request('/tavern-helper/audio/settings');
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'audio-proof-empty-settings' })).status).toBe(200);
        expect((await request('/tavern-helper/runtime')).body.diagnostics).toEqual([]);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        expect((await request('/tavern-helper/audio/settings', 'PUT', { expectedRevision: inspected.body.revision, ambient: { volume: 23 } })).status).toBe(200);
        expect((await request('/tavern-helper/audio/settings')).body.ambient.volume).toBe(23);
    });
    test('reports a non-awaited source audio failure without an unhandled process rejection', async () => {
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'audio-proof-forget' })).status).toBe(200);
        const runtime = await request('/tavern-helper/runtime');
        expect(runtime.body.diagnostics.some(item => /audio player/i.test(item.message))).toBe(true);
        expect((await request(playlistUrl)).body.bgm).toEqual([]);
    });


    test('edits playlist metadata without changing transcript rows and publishes acknowledged configuration versions', async () => {
        const player = (await request('/tavern-helper/audio/player', 'POST', selection)).body;
        const before = fs.readFileSync(chatFile(), 'utf8').split('\n').map(JSON.parse);
        const inspected = await request(playlistUrl);
        const saved = await request(playlistUrl, 'PUT', { expectedRevision: inspected.body.revision, channel: 'bgm', playlist: [{ title: 'Tone', url: 'tone.wav' }] });
        expect(saved.status).toBe(200);
        const delivered = await poll(player);
        expect(delivered.body.configuration.bgmPlaylist).toEqual([{ title: 'Tone', url: 'tone.wav' }]);
        expect(delivered.body.commands).toEqual([]);
        const repeated = await poll({ ...player, configurationVersion: delivered.body.configurationVersion });
        expect(repeated.body.configuration).toBeUndefined();
        expect((await request(playlistUrl, 'PUT', { expectedRevision: inspected.body.revision, channel: 'bgm', playlist: [] })).status).toBe(409);
        const after = fs.readFileSync(chatFile(), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
        expect(after.slice(1)).toEqual(before.slice(1));
        expect(after[0]).toMatchObject({ vendor_header: 'keep', chat_metadata: { vendor: { keep: true } } });
    });

    test('dispatches an actual native script action once and finishes only after a player receipt', async () => {
        const opened = await request('/tavern-helper/audio/player', 'POST', selection);
        expect(opened.status).toBe(200);
        expect(opened.headers.get('cache-control')).toBe('no-store');
        const player = opened.body;
        expect((await request('/tavern-helper/audio/player')).body).toMatchObject({ connected: true, selection });
        expect((await request('/tavern-helper/audio/player')).body.playerId).toBeUndefined();
        const pending = request('/tavern-helper/runtime/events', 'POST', { event: 'audio-proof-play' });
        const command = await nextCommand(player);
        expect(command).toMatchObject({ action: 'play', channel: 'bgm', track: { title: 'Tone', url: 'tone.wav' } });
        expect((await poll(player)).body.commands).toEqual([]);
        const receipt = { playerId: player.playerId, commandId: command.id, ok: true, current: { src: 'tone.wav', title: 'Tone', playing: true, progress: 4.5 } };
        expect((await request('/tavern-helper/audio/player/ack', 'POST', receipt)).status).toBe(200);
        expect((await pending).status).toBe(200);
        expect((await request('/tavern-helper/audio/player/ack', 'POST', receipt)).status).toBe(200);
        const runtime = await request('/tavern-helper/runtime');
        const logs = await request(`/tavern-helper/runtime/scripts/${encodeURIComponent(runtime.body.scripts[0].key)}/logs`);
        expect(logs.body.logs.some(log => log.message.includes('Audio player confirmed'))).toBe(true);
        expect(logs.body.logs.some(log => log.message.includes('Requested audio {"src":"tone.wav","title":"Tone","playing":true,"progress":0}'))).toBe(true);
        expect((await request('/tavern-helper/audio/player', 'DELETE', { playerId: player.playerId })).body).toEqual({ closed: true });
        expect((await poll(player)).status).toBe(409);
    });

    test('revokes native device authorization when switching to legacy mode', async () => {
        const player = (await request('/tavern-helper/audio/player', 'POST', selection)).body;
        const mode = await request('/tavern-helper/runtime');
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: mode.body.revision })).status).toBe(200);
        expect((await request('/tavern-helper/audio/player')).body.connected).toBe(false);
        expect((await poll(player)).status).toBe(409);
        expect((await request('/tavern-helper/audio/player', 'POST', selection)).status).toBe(409);
    });
    test('browser audio attachment is independent of script approval and a mode switch revokes the old lease', async () => {
        const original = (await request('/tavern-helper/audio/player', 'POST', selection)).body, mode = await request('/tavern-helper/runtime');
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'browser', expectedRevision: mode.body.revision, ...selection })).status).toBe(200);
        expect((await poll(original)).status).toBe(409);
        expect((await request('/tavern-helper/audio/player', 'POST', selection)).status).toBe(409);
        const replacement = await request('/tavern-helper/audio/player', 'POST', { ...selection, replaceDisconnected: true });
        expect(replacement.status).toBe(200); expect((await poll(replacement.body)).body.commands).toEqual([]);
        const browser = await request('/tavern-helper/runtime');
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: browser.body.revision, ...selection })).status).toBe(200);
        expect((await poll(replacement.body)).status).toBe(409);
    });
});

describe('group native audio HTTP contract', () => {
    test.each([false, true])('reads and writes an attached group while preserving every message (header=%s)', async header => {
        const { file, descriptor, messages } = groupFixture(header);
        const characterBefore = fs.readFileSync(chatFile());
        const descriptorBefore = fs.readFileSync(descriptor);
        const inspected = await request(groupPlaylistUrl());
        expect(inspected.status).toBe(200);
        expect(inspected.headers.get('cache-control')).toBe('no-store');
        expect(inspected.body).toEqual({ ...groupSelection, revision: expect.any(String), bgm: [], ambient: header ? [{ title: 'Wind', url: 'wind.ogg' }] : [] });
        const tracks = [{ title: 'Group tone', url: 'group.wav' }, { title: 'Group tone', url: 'group.wav' }];
        const saved = await request(groupPlaylistUrl(), 'PUT', { ...playlistEdit(inspected.body, tracks), operation: 'append' });
        expect(saved.status).toBe(200);
        expect(saved.headers.get('cache-control')).toBe('no-store');
        expect(saved.body).toMatchObject({ ...groupSelection, bgm: tracks, ambient: inspected.body.ambient });
        expect(saved.body.characterId).toBeUndefined();
        expect(saved.body.revision).not.toBe(inspected.body.revision);
        expect(storedRows(file).slice(-messages.length)).toEqual(messages);
        expect(storedRows(file)[0].chat_metadata.vendor).toEqual(header ? { keep: true } : undefined);
        if (header) expect(storedRows(file)[0].vendor_header).toBe('keep');
        expect(fs.readFileSync(chatFile())).toEqual(characterBefore);
        expect(fs.readFileSync(descriptor)).toEqual(descriptorBefore);
        expect((await request('/tavern-helper/audio/player')).body).toEqual({ connected: false });
    });

    test('binds revisions to the exact group, descriptor, transcript and target kind', async () => {
        const { file, descriptor, group } = groupFixture();
        const initial = await request(groupPlaylistUrl());
        const other = await request(groupPlaylistUrl({ groupId: 'audio-other', chatId: 'Audio' }));
        const character = await request(playlistUrl);
        expect(other.body.revision).not.toBe(initial.body.revision);
        expect(character.body.revision).not.toBe(initial.body.revision);
        const original = fs.readFileSync(file);
        expect((await request(groupPlaylistUrl(), 'PUT', playlistEdit(other.body))).status).toBe(409);
        expect((await request(groupPlaylistUrl(), 'PUT', playlistEdit(character.body))).status).toBe(409);
        expect((await request(playlistUrl, 'PUT', playlistEdit(initial.body))).status).toBe(409);
        expect(fs.readFileSync(file)).toEqual(original);

        fs.writeFileSync(descriptor, JSON.stringify({ ...group, name: 'Renamed group' }));
        expect((await request(groupPlaylistUrl(), 'PUT', playlistEdit(initial.body))).status).toBe(409);
        expect(fs.readFileSync(file)).toEqual(original);
        const renamed = await request(groupPlaylistUrl());
        expect(renamed.body.revision).not.toBe(initial.body.revision);
        fs.appendFileSync(file, '\n' + JSON.stringify({ name: 'User', is_user: true, mes: 'Concurrent message', extra: { keep: true } }));
        const concurrent = fs.readFileSync(file);
        expect((await request(groupPlaylistUrl(), 'PUT', playlistEdit(renamed.body))).status).toBe(409);
        expect(fs.readFileSync(file)).toEqual(concurrent);
        const latest = await request(groupPlaylistUrl());
        expect((await request(groupPlaylistUrl(), 'PUT', playlistEdit(latest.body))).status).toBe(200);
    });

    test('fences shared group transcripts for accepted and unresolved admissions before any mutation', async () => {
        const { file } = groupFixture();
        const inspected = await request(groupPlaylistUrl());
        const before = fs.readFileSync(file);
        const { record } = createGeneration({ handle: 'audio-http', characterId: 'audio-other', chatId: 'Audio', targetKind: 'group', clientRequestId: 'audio-shared-admission', type: 'normal', directories });
        expect((await request(groupPlaylistUrl())).status).toBe(200);
        const active = await request(groupPlaylistUrl(), 'PUT', playlistEdit(inspected.body));
        expect(active.status).toBe(409);
        expect(active.body.error.message).toMatch(/active generation/i);
        expect(fs.readFileSync(file)).toEqual(before);
        clearGenerations();
        expect(getGeneration(record.requestId, 'audio-http', directories).status).toBe('unknown');
        const unresolved = await request(groupPlaylistUrl(), 'PUT', playlistEdit(inspected.body));
        expect(unresolved.status).toBe(409);
        expect(unresolved.body.error.message).toMatch(/unresolved generation/i);
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each([
        ['neither target', 'chatId=Audio'],
        ['both absent from storage', 'characterId=missing&groupId=missing&chatId=Missing'],
        ['both targets', 'characterId=audio-card&groupId=audio-card&chatId=Audio'],
        ['present empty second target', 'characterId=audio-card&groupId=&chatId=Audio'],
        ['missing chat', 'groupId=audio-card'],
        ['unsafe group', 'groupId=..&chatId=Audio'],
        ['unsafe chat', 'groupId=audio-card&chatId=..'],
        ['repeated group', 'groupId=audio-card&groupId=audio-other&chatId=Audio'],
        ['repeated character', 'characterId=audio-card&characterId=audio-other&chatId=Audio'],
        ['repeated chat', 'groupId=audio-card&chatId=Audio&chatId=Other'],
        ['array group', 'groupId[]=audio-card&chatId=Audio'],
        ['object group', 'groupId[value]=audio-card&chatId=Audio'],
        ['array chat', 'groupId=audio-card&chatId[]=Audio'],
    ])('rejects malformed query %s without reading or changing a playlist', async (_label, query) => {
        const { file } = groupFixture();
        const groupBefore = fs.readFileSync(file), characterBefore = fs.readFileSync(chatFile());
        const url = `/tavern-helper/audio/playlist?${query}`;
        for (const method of ['GET', 'PUT']) {
            const result = await request(url, method, method === 'PUT' ? { expectedRevision: 'not-read', channel: 'bgm', playlist: [] } : undefined);
            expect(result.status).toBe(400);
            expect(result.headers.get('cache-control')).toBe('no-store');
        }
        expect(fs.readFileSync(file)).toEqual(groupBefore);
        expect(fs.readFileSync(chatFile())).toEqual(characterBefore);
    });

    test.each([
        {}, { chatId: 'Audio' }, { groupId: 'audio-card' },
        { ...selection, groupId: 'audio-card' }, { ...selection, groupId: null },
        { ...groupSelection, characterId: null }, { ...groupSelection, groupId: ['audio-card'] },
        null, { ...groupSelection, chatId: { value: 'Audio' } }, { characterId: 'missing', groupId: 'missing', chatId: 'Missing' },
        { ...selection, characterId: 1 }, { ...selection, characterId: null },
        { ...groupSelection, groupId: { value: 'audio-card' } }, { ...groupSelection, groupId: 1 },
        { ...groupSelection, groupId: '../audio-card' }, { ...groupSelection, groupId: '' },
        { ...groupSelection, chatId: ['Audio'] }, { ...groupSelection, chatId: null },
        { ...selection, characterId: ['audio-card'] },
    ])('rejects invalid player selection %p before registration', async input => {
        const { file } = groupFixture();
        const before = fs.readFileSync(file);
        const result = await request('/tavern-helper/audio/player', 'POST', input);
        expect(result.status).toBe(400);
        // JSON null is rejected by Express before the audio route's no-store middleware.
        if (input !== null) expect(result.headers.get('cache-control')).toBe('no-store');
        expect((await request('/tavern-helper/audio/player')).body).toEqual({ connected: false });
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each(['missing-group', 'missing-file', 'unattached', 'filename-alias'])('rejects %s group selections for reads, writes and registration', async kind => {
        const { file, descriptor, group } = groupFixture();
        let selected = groupSelection;
        if (kind === 'missing-group') selected = { groupId: 'missing', chatId: 'Audio' };
        if (kind === 'missing-file') fs.unlinkSync(file);
        if (kind === 'unattached') fs.writeFileSync(descriptor, JSON.stringify({ ...group, chats: [] }));
        if (kind === 'filename-alias') selected = { ...groupSelection, chatId: 'Audio.jsonl' };
        expect((await request(groupPlaylistUrl(selected))).status).toBe(404);
        expect((await request(groupPlaylistUrl(selected), 'PUT', { expectedRevision: 'not-read', channel: 'bgm', playlist: [] })).status).toBe(404);
        expect((await request('/tavern-helper/audio/player', 'POST', selected)).status).toBe(404);
        expect((await request('/tavern-helper/audio/player')).body).toEqual({ connected: false });
    });

    test('explicitly connects a group player and completes a native script only after an account-bound receipt', async () => {
        groupFixture();
        await selectGroup();
        expect((await request('/tavern-helper/audio/player')).body).toEqual({ connected: false });
        const opened = await request('/tavern-helper/audio/player', 'POST', groupSelection);
        expect(opened.status).toBe(200);
        const player = opened.body;
        expect(player.selection).toEqual(groupSelection);
        expect((await request('/tavern-helper/audio/player')).body).toMatchObject({ connected: true, selection: groupSelection });
        expect((await poll(player)).body.commands).toEqual([]);
        expect((await request('/tavern-helper/audio/player', 'POST', selection)).status).toBe(409);

        const inspected = await request(groupPlaylistUrl());
        expect((await request(groupPlaylistUrl(), 'PUT', playlistEdit(inspected.body))).status).toBe(200);
        const updated = await poll(player);
        expect(updated.body.configuration.bgmPlaylist).toEqual([{ title: 'Group tone', url: 'group.wav' }]);
        player.configurationVersion = updated.body.configurationVersion;
        const character = await request(playlistUrl);
        expect((await request(playlistUrl, 'PUT', playlistEdit(character.body))).status).toBe(200);
        expect((await poll(player)).body.configuration).toBeUndefined();

        const foreignMode = await request('/tavern-helper/runtime', 'GET', undefined, 'other-account');
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: foreignMode.body.revision }, 'other-account')).status).toBe(200);
        expect((await request(groupPlaylistUrl(), 'GET', undefined, 'other-account')).status).toBe(404);
        expect((await request(groupPlaylistUrl(), 'PUT', playlistEdit(inspected.body), 'other-account')).status).toBe(404);
        expect((await request('/tavern-helper/audio/player', 'POST', groupSelection, 'other-account')).status).toBe(404);
        expect((await request('/tavern-helper/audio/player', 'GET', undefined, 'other-account')).body).toEqual({ connected: false });

        let completed = false;
        const pending = request('/tavern-helper/runtime/events', 'POST', { event: 'audio-proof-play' }).then(result => { completed = true; return result; });
        const command = await nextCommand(player);
        expect(command).toMatchObject({ action: 'play', channel: 'bgm', track: { title: 'Tone', url: 'tone.wav' } });
        expect(completed).toBe(false);
        expect((await poll(player)).body.commands).toEqual([]);
        const receipt = { playerId: player.playerId, commandId: command.id, ok: true, current: { src: 'tone.wav', title: 'Tone', playing: true, progress: 25 } };
        expect((await request('/tavern-helper/audio/player/poll', 'POST', { playerId: player.playerId, configurationVersion: player.configurationVersion, telemetry: telemetry() }, 'other-account')).status).toBe(409);
        expect((await request('/tavern-helper/audio/player/ack', 'POST', receipt, 'other-account')).status).toBe(409);
        expect(completed).toBe(false);
        expect((await request('/tavern-helper/audio/player/ack', 'POST', receipt)).status).toBe(200);
        expect((await pending).status).toBe(200);
        expect((await request('/tavern-helper/audio/player/ack', 'POST', receipt)).status).toBe(200);
        expect((await request('/tavern-helper/audio/player', 'DELETE', { playerId: player.playerId })).body).toEqual({ closed: true });
        expect((await poll(player)).status).toBe(409);
    });

    test('keeps the native-mode requirement for group device authorization', async () => {
        groupFixture();
        const mode = await request('/tavern-helper/runtime');
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: mode.body.revision })).status).toBe(200);
        expect((await request('/tavern-helper/audio/player', 'POST', groupSelection)).status).toBe(409);
        expect((await request('/tavern-helper/audio/player')).body).toEqual({ connected: false });
    });
});
