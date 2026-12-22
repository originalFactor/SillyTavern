import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { DEFAULT_USER, SETTINGS_FILE, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { clearGenerations } from '../dist/src/headless/generation-store.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';

let root, directories, server, base;
const endpoint = '/tavern-helper/quick-reply-settings';
const link = (set = 'Target', isVisible = true) => ({ set, isVisible });
const config = (...setList) => ({ setList });
const draft = () => ({ isEnabled: false, isCombined: false, isPopout: false, showPopoutButton: true, config: config(), characterConfigs: {} });
const settingsFile = () => path.join(root, SETTINGS_FILE);
const chatFile = () => path.join(directories.chats, 'card', 'Room.jsonl');
const sourceSet = name => ({ version: 2, name, disableSend: false, qrList: [{ id: 1, label: 'Never execute', message: '/setglobalvar forbidden yes', executeOnStartup: true, executeOnUser: true }] });
async function request(resource = endpoint, method = 'GET', body) {
    const response = await fetch(base + resource, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: response.headers.get('content-type')?.includes('application/json') ? await response.json() : await response.text(), headers: response.headers };
}
const save = (document, settings = document.settings) => request(endpoint, 'PUT', { revision: document.revision, settings });

beforeAll(() => setConfigFilePath(path.join(serverDirectory, 'default/config.yaml')));
beforeEach(async () => {
    clearGenerations();
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-qr-settings-http-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        main_api: 'openai', oai_settings: { custom_api_key: 'private-provider-key', custom_model: 'Initial' },
        vendor: { opaque: ['keep'] }, extension_settings: { other: { secret: 'private-extension-value' }, quickReplyV2: draft() },
    });
    fs.writeFileSync(path.join(directories.quickreplies, 'Target.json'), JSON.stringify(sourceSet('Target')));
    fs.writeFileSync(path.join(directories.quickreplies, 'Other.json'), JSON.stringify(sourceSet('Other')));
    fs.mkdirSync(path.dirname(chatFile()), { recursive: true });
    fs.writeFileSync(chatFile(), [{ chat_metadata: { quickReply: config(link('Other')), variables: { untouched: true } }, opaque: 7 }, { mes: 'History', is_user: true }].map(JSON.stringify).join('\n'));
    const app = express();
    app.use(express.json({ limit: '16mb' }));
    app.use((req, _res, next) => { req.user = { profile: { ...DEFAULT_USER, handle: 'qr-settings-http' }, directories }; next(); });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
afterEach(async () => {
    clearGenerations();
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.SILLYTAVERN_API_V1_ENABLED;
});

describe('account QuickReply settings HTTP contract', () => {
    test('missing settings exposes source defaults without writing account or chat state', async () => {
        fs.unlinkSync(settingsFile());
        const chat = fs.readFileSync(chatFile());
        const result = await request();
        expect(result.status).toBe(200);
        expect(result.headers.get('cache-control')).toBe('no-store');
        expect(result.body).toEqual({ revision: expect.stringMatching(/^[0-9a-f]{64}$/), settings: { ...draft(), config: config(link('Default')) }, warnings: ['Referenced Quick Reply set "Default" is unavailable.'] });
        expect(fs.existsSync(settingsFile())).toBe(false);
        expect(fs.readFileSync(chatFile())).toEqual(chat);
        expect((await request('/generations?characterId=card&chatId=Room')).body.generations).toEqual([]);
    });

    test('roundtrips flags, ordered duplicate global/character links without execution or chat writes', async () => {
        const inspected = (await request()).body;
        const chat = fs.readFileSync(chatFile());
        const files = ['Target', 'Other'].map(name => fs.readFileSync(path.join(directories.quickreplies, `${name}.json`)));
        const settings = { ...draft(), isEnabled: true, isCombined: true, isPopout: true, showPopoutButton: false,
            config: config(link('Target', false), link('Other'), link('Target')),
            characterConfigs: { 'card.png': config(link('Other', false), link('Other'), link('Target')) } };
        const result = await save(inspected, settings);
        expect(result.status).toBe(200);
        expect(result.headers.get('cache-control')).toBe('no-store');
        expect(result.body.settings).toEqual(settings);
        expect(result.body.warnings).toEqual([]);
        expect(result.body.revision).not.toBe(inspected.revision);
        expect((await request()).body).toEqual(result.body);
        expect(fs.readFileSync(chatFile())).toEqual(chat);
        for (const [index, name] of ['Target', 'Other'].entries()) expect(fs.readFileSync(path.join(directories.quickreplies, `${name}.json`))).toEqual(files[index]);
        expect(readSettings(directories).variables?.global?.forbidden).toBeUndefined();
        expect((await request('/generations?characterId=card&chatId=Room')).body.generations).toEqual([]);
        expect((await request('/tavern-helper/runtime/quick-reply-automation?includePlan=false')).body.controller).toBeNull();
    });

    test('legacy fallback is visible and independently participates in the revision', async () => {
        const stored = readSettings(directories);
        stored.extension_settings.quickReply = { selectedPreset: 'Target', name: 'Other', quickReplyEnabled: true };
        delete stored.extension_settings.quickReplyV2;
        writeSettings(directories, stored);
        const inspected = (await request()).body;
        expect(inspected.settings).toEqual({ ...draft(), isEnabled: true, config: config(link()) });
        const concurrent = readSettings(directories);
        concurrent.extension_settings.quickReply.selectedPreset = 'Other';
        writeSettings(directories, concurrent);
        expect((await request()).body.settings.config).toEqual(config(link('Other')));
        expect((await save(inspected, draft())).status).toBe(409);
    });

    test('accepts the aggregate link limit and rejects one extra occurrence', async () => {
        const inspected = (await request()).body;
        const settings = { ...draft(), config: config(...Array.from({ length: 2048 }, () => link())), characterConfigs: { 'card.png': config(...Array.from({ length: 2048 }, () => link('Other', false))) } };
        const result = await save(inspected, settings);
        expect(result.status).toBe(200);
        expect(result.body.settings).toEqual(settings);
        settings.characterConfigs['card.png'].setList.push(link());
        const bytes = fs.readFileSync(settingsFile());
        expect((await save(result.body, settings)).status).toBe(413);
        expect(fs.readFileSync(settingsFile())).toEqual(bytes);
    });

    test('rejects a stale account revision without overwriting the successful save', async () => {
        const inspected = (await request()).body;
        const first = await save(inspected, { ...inspected.settings, isCombined: true });
        expect(first.status).toBe(200);
        const bytes = fs.readFileSync(settingsFile());
        expect((await save(inspected, { ...inspected.settings, isPopout: true })).status).toBe(409);
        expect(fs.readFileSync(settingsFile())).toEqual(bytes);
        expect((await request()).body).toEqual(first.body);
    });

    test('rebases unrelated settings while retaining private/opaque V2 config and duplicate link fields', async () => {
        const stored = readSettings(directories);
        stored.extension_settings.quickReplyV2 = { ...draft(), privateV2: { token: 'opaque-v2-token' },
            config: { ...config({ ...link(), privateLink: 'first' }, { ...link('Target', false), privateLink: 'second' }), privateConfig: 'keep' },
            characterConfigs: { 'card.png': { ...config({ ...link('Other'), privateLink: 'character' }), privateCharacter: 'keep' } } };
        writeSettings(directories, stored);
        const inspected = (await request()).body;
        expect(inspected.settings).toEqual({ ...draft(), config: config(link(), link('Target', false)), characterConfigs: { 'card.png': config(link('Other')) } });
        const latest = readSettings(directories);
        latest.oai_settings.custom_model = 'Concurrent model';
        latest.vendor.changed = true;
        writeSettings(directories, latest);
        expect((await request()).body.revision).toBe(inspected.revision);
        const result = await save(inspected, { ...inspected.settings, isCombined: true });
        expect(result.status).toBe(200);
        const saved = readSettings(directories);
        expect(saved).toMatchObject({ oai_settings: { custom_api_key: 'private-provider-key', custom_model: 'Concurrent model' }, vendor: { opaque: ['keep'], changed: true }, extension_settings: { other: { secret: 'private-extension-value' }, quickReplyV2: {
            privateV2: { token: 'opaque-v2-token' }, config: { privateConfig: 'keep', setList: [{ privateLink: 'first' }, { privateLink: 'second' }] },
            characterConfigs: { 'card.png': { privateCharacter: 'keep', setList: [{ privateLink: 'character' }] } },
        } } });
        for (const document of [inspected, result.body]) {
            const serialized = JSON.stringify(document);
            for (const secret of ['private-provider-key', 'private-extension-value', 'opaque-v2-token', 'privateConfig', 'privateCharacter', 'privateLink', 'custom_model']) expect(serialized).not.toContain(secret);
        }
    });

    test('reads dangling links with warnings but rejects saving them without modifying storage', async () => {
        const stored = readSettings(directories);
        stored.extension_settings.quickReplyV2.config = config(link('Missing'), link('Missing', false));
        writeSettings(directories, stored);
        const inspected = await request();
        expect(inspected.status).toBe(200);
        expect(inspected.body.settings.config).toEqual(config(link('Missing'), link('Missing', false)));
        expect(inspected.body.warnings.join('\n')).toContain('Missing');
        const bytes = fs.readFileSync(settingsFile());
        expect((await save(inspected.body)).status).toBe(422);
        expect(fs.readFileSync(settingsFile())).toEqual(bytes);
    });

    test.each([
        ['boolean flag', value => ({ ...value, isEnabled: 'true' })],
        ['missing flag', value => { delete value.isCombined; return value; }],
        ['unknown settings field', value => ({ ...value, secret: true })],
        ['unknown config field', value => ({ ...value, config: { setList: [], opaque: true } })],
        ['unknown link field', value => ({ ...value, config: config({ ...link(), opaque: true }) })],
        ['nonboolean visibility', value => ({ ...value, config: config({ set: 'Target', isVisible: 1 }) })],
        ['empty set name', value => ({ ...value, config: config(link('')) })],
        ['oversized set name', value => ({ ...value, config: config(link('x'.repeat(257))) }), 413],
        ['NUL set name', value => ({ ...value, config: config(link('a\0b')) })],
        ['path avatar', value => ({ ...value, characterConfigs: { '../card.png': config() } })],
        ['dot avatar', value => ({ ...value, characterConfigs: { '..': config() } })],
        ['oversized avatar', value => ({ ...value, characterConfigs: { ['x'.repeat(513)]: config() } }), 413],
        ['too many characters', value => ({ ...value, characterConfigs: Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`${i}.png`, config()])) }), 413],
        ['too many aggregate links', value => ({ ...value, config: config(...Array.from({ length: 2049 }, () => link())), characterConfigs: { 'card.png': config(...Array.from({ length: 2048 }, () => link())) } }), 413],
    ])('rejects %s before publication', async (_label, mutate, status = 400) => {
        const inspected = (await request()).body;
        const bytes = fs.readFileSync(settingsFile());
        expect((await save(inspected, mutate(structuredClone(inspected.settings)))).status).toBe(status);
        expect(fs.readFileSync(settingsFile())).toEqual(bytes);
    });

    test.each([null, [], {}, { revision: 'bad', settings: draft() }, { revision: 'A'.repeat(64), settings: draft() }, { revision: '0'.repeat(64), settings: draft(), extra: true }])('rejects malformed top-level input %j', async body => {
        const bytes = fs.readFileSync(settingsFile());
        expect((await request(endpoint, 'PUT', body)).status).toBe(400);
        expect(fs.readFileSync(settingsFile())).toEqual(bytes);
    });

    test.each([Buffer.from('{broken'), Buffer.from([123, 34, 255]), Buffer.from(JSON.stringify({ extension_settings: { quickReplyV2: { isEnabled: 'yes' } } }))])('corrupt stored settings fail closed instead of becoming defaults', async bytes => {
        fs.writeFileSync(settingsFile(), bytes);
        expect((await request()).status).toBe(422);
        expect(fs.readFileSync(settingsFile())).toEqual(bytes);
    });
});
