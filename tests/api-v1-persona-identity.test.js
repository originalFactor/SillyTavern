import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { createNativeResourceApi } from '../dist/src/headless/tavern-helper-resource-api.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { savePersona } from '../dist/src/headless/persona-management.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { clearGenerations, createGeneration } from '../dist/src/headless/generation-store.js';

let root, directories, server, base, enabled;
beforeAll(async () => {
    enabled = process.env.SILLYTAVERN_API_V1_ENABLED;
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    setConfigFilePath(path.resolve('default/config.yaml'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-persona-identity-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => { request.user = { directories, profile: { handle: 'persona-test' } }; next(); });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
beforeEach(() => {
    writeSettings(directories, {
        username: 'Custom display name', user_avatar: 'reader.png',
        oai_settings: { openai_model: 'independent', openai_api_key: 'must-not-leak' },
        power_user: { personas: { 'reader.png': 'Reader' }, persona_descriptions: { 'reader.png': { description: 'Original', vendor: { keep: true } } } },
    });
    // Existing test-owned avatar avoids relying on absent historical SPA assets.
    fs.writeFileSync(path.join(directories.avatars, 'reader.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMfsAAAAASUVORK5CYII=', 'base64'));
});
afterAll(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (enabled === undefined) delete process.env.SILLYTAVERN_API_V1_ENABLED; else process.env.SILLYTAVERN_API_V1_ENABLED = enabled;
});
async function request(url = '/personas', method = 'GET', body) {
    const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, value: await response.json() };
}

describe('revision-bound native Persona display identity', () => {
    test('ordinary resource deletion cannot remove the selected image without a registered Persona', async () => {
        const settings = readSettings(directories);
        delete settings.power_user.personas['reader.png'];
        writeSettings(directories, settings);
        const file = path.join(directories.avatars, 'reader.png'), image = fs.readFileSync(file);
        const { value } = await request();
        expect((await request(`/personas/reader.png?expectedRevision=${value.revision}`, 'DELETE')).status).toBe(404);
        expect(readSettings(directories)).toEqual(settings);
        expect(fs.readFileSync(file)).toEqual(image);
    });

    test('GET returns the active name independently of descriptor/account names without writing or exposing provider fields', async () => {
        const before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const { status, value } = await request();
        expect(status).toBe(200);
        expect(value).toMatchObject({ username: 'Custom display name', selectedId: 'reader.png', defaultId: '', personas: [{ id: 'reader.png', name: 'Reader', connections: [] }] });
        expect(Object.keys(value).sort()).toEqual(['defaultId', 'personas', 'revision', 'selectedId', 'username']);
        expect(JSON.stringify(value)).not.toMatch(/must-not-leak|independent|persona-test/);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
    });
    test('name changes invalidate the Persona revision while provider-only edits do not', async () => {
        const first = (await request()).value;
        const settings = readSettings(directories);
        writeSettings(directories, { ...settings, oai_settings: { ...settings.oai_settings, openai_model: 'changed' } });
        expect((await request()).value.revision).toBe(first.revision);
        writeSettings(directories, { ...readSettings(directories), username: '新显示名' });
        const second = (await request()).value;
        expect(second.username).toBe('新显示名'); expect(second.revision).not.toBe(first.revision);
        const bytes = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request('/personas/reader.png/select', 'POST', { expectedRevision: first.revision })).status).toBe(409);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(bytes);
    });
    test('select, save and delete return the actual resulting active name', async () => {
        const first = (await request()).value;
        const selected = await request('/personas/reader.png/select', 'POST', { expectedRevision: first.revision });
        expect(selected.status).toBe(200); expect(selected.value.username).toBe('Reader');
        const saved = await request('/personas/reader.png', 'PUT', { expectedRevision: selected.value.revision, name: '新名字', description: 'Updated' });
        expect(saved.status).toBe(200); expect(saved.value.username).toBe('新名字');
        expect(readSettings(directories).power_user.persona_descriptions['reader.png'].vendor).toEqual({ keep: true });
        const deleted = await request(`/personas/reader.png?expectedRevision=${saved.value.revision}`, 'DELETE');
        expect(deleted.status).toBe(200); expect(deleted.value.username).toBe('User'); expect(deleted.value.personas).toEqual([]);
        expect(readSettings(directories).oai_settings.openai_model).toBe('independent');
    });
    test('keeps the configured display name even when no registered avatar is selected', async () => {
        writeSettings(directories, { ...readSettings(directories), user_avatar: '', username: '  Alias 😀  ' });
        expect((await request()).value).toMatchObject({ selectedId: '', username: '  Alias 😀  ' });
        writeSettings(directories, { ...readSettings(directories), username: '' });
        expect((await request()).value.username).toBe('User');
    });
    test('sets and clears only the target default marker without selecting it or exposing provider settings', async () => {
        const before = (await request()).value;
        const providerSettings = readSettings(directories).oai_settings;
        fs.copyFileSync(path.join(directories.avatars, 'reader.png'), path.join(directories.avatars, 'writer.png'));
        const saved = await request('/personas/writer.png', 'PUT', { expectedRevision: before.revision, name: 'Writer', description: 'Writer description', isDefault: true });
        expect(saved.status).toBe(200);
        expect(saved.value).toMatchObject({ defaultId: 'writer.png', selectedId: 'reader.png', username: 'Custom display name' });
        expect(saved.value.revision).not.toBe(before.revision);
        const unchanged = await request('/personas/reader.png', 'PUT', { expectedRevision: saved.value.revision, name: 'Reader', description: 'Original', isDefault: false });
        expect(unchanged.status).toBe(200);
        expect(unchanged.value.defaultId).toBe('writer.png');
        expect((await request('/personas/writer.png', 'PUT', { expectedRevision: before.revision, name: 'Writer', description: '', isDefault: false })).status).toBe(409);
        const cleared = await request('/personas/writer.png', 'PUT', { expectedRevision: unchanged.value.revision, name: 'Writer', description: 'Writer description', isDefault: false });
        expect(cleared.status).toBe(200);
        expect(cleared.value).toMatchObject({ defaultId: '', selectedId: 'reader.png' });
        expect(readSettings(directories).oai_settings).toEqual(providerSettings);
        expect(JSON.stringify(cleared.value)).not.toContain('must-not-leak');
    });

    test('rejects non-boolean default flags without changing the Persona catalog', async () => {
        const before = (await request()).value;
        const bytes = fs.readFileSync(path.join(root, 'settings.json'));
        for (const isDefault of [null, 0, 'true']) {
            expect((await request('/personas/reader.png', 'PUT', { expectedRevision: before.revision, name: 'Reader', description: 'Original', isDefault })).status).toBe(400);
        }
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(bytes);
    });

    test.each(['select', 'save', 'native-create'].flatMap(mode => [127, 128].map(count => [mode, count])))('bounds descriptor insertion through %s with %i existing orphan descriptors before publishing', async (mode, count) => {
        const settings = readSettings(directories);
        const orphans = Object.fromEntries(Array.from({ length: count }, (_, index) => [`orphan-${index}.png`, { description: 'Retained', vendor: index }]));
        settings.power_user.persona_descriptions = orphans;
        writeSettings(directories, settings);
        const before = fs.readFileSync(path.join(root, 'settings.json')), avatars = fs.readdirSync(directories.avatars), image = fs.readFileSync(path.join(directories.avatars, 'reader.png'));
        if (mode === 'native-create') {
            const api = createNativeResourceApi({ session: () => ({ handle: 'persona-test', directories, settings: readSettings(directories) }), selection: () => ({}), assertActive() {}, async emit() {}, diagnostic() {}, applyMacroLike: value => value });
            const pending = api.createPersona('Capacity Writer', { avatar_id: `capacity-${count}.png` });
            if (count === 128) await expect(pending).rejects.toMatchObject({ status: 413, code: 'validation' });
            else await expect(pending).resolves.toBe(true);
        } else {
            const revision = (await request()).value.revision;
            const result = mode === 'select' ? await request('/personas/reader.png/select', 'POST', { expectedRevision: revision })
                : await request('/personas/reader.png', 'PUT', { expectedRevision: revision, name: 'Reader', description: 'Updated' });
            expect(result.status).toBe(count === 128 ? 413 : 200);
        }
        const saved = readSettings(directories);
        expect(saved.power_user.persona_descriptions).toMatchObject(orphans);
        expect(saved.oai_settings).toEqual(settings.oai_settings);
        expect(fs.readFileSync(path.join(directories.avatars, 'reader.png'))).toEqual(image);
        if (count === 128) { expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before); expect(fs.readdirSync(directories.avatars)).toEqual(avatars); }
        else expect(Object.keys(saved.power_user.persona_descriptions)).toHaveLength(128);
    });

    test('maps source default flags through create, replace, updater and delete adapters', async () => {
        const api = createNativeResourceApi({
            session: () => ({ handle: 'persona-test', directories, settings: readSettings(directories) }), selection: () => ({}),
            assertActive() {}, async emit() {}, diagnostic() {}, applyMacroLike: value => value,
        });
        fs.copyFileSync(path.join(directories.avatars, 'reader.png'), path.join(directories.avatars, 'writer.png'));
        expect(await api.createPersona('Writer', { avatar_id: 'writer.png', is_default: true })).toBe(true);
        expect(api.getPersona('Writer').is_default).toBe(true);
        expect((await request()).value).toMatchObject({ defaultId: 'writer.png', selectedId: 'reader.png' });
        await api.replacePersona('reader.png', { is_default: false });
        expect(api.getPersona('Writer').is_default).toBe(true);
        await api.updatePersonaWith('Writer', value => ({ ...value, is_default: false }));
        expect((await request()).value.defaultId).toBe('');
        expect(await api.createOrReplacePersona('Writer', { is_default: true })).toBe(false);
        expect(api.getPersona('Writer').is_default).toBe(true);
        expect(await api.deletePersona('Writer')).toBe(true);
        expect((await request()).value).toMatchObject({ defaultId: '', selectedId: 'reader.png' });
        expect(readSettings(directories).power_user.persona_descriptions['reader.png'].vendor).toEqual({ keep: true });
    });

    test('fences async default changes against a concurrent marker change and owner disposal', async () => {
        let alive = true;
        const api = createNativeResourceApi({
            session: () => ({ handle: 'persona-test', directories, settings: readSettings(directories) }), selection: () => ({}),
            assertActive() { if (!alive) throw new Error('owner lost'); }, async emit() {}, diagnostic() {}, applyMacroLike: value => value,
        });
        await expect(api.updatePersonaWith('Reader', async value => {
            const settings = readSettings(directories);
            settings.power_user.default_persona = 'writer.png';
            writeSettings(directories, settings);
            return { ...value, is_default: true };
        })).rejects.toMatchObject({ code: 'conflict' });
        expect((await request()).value.defaultId).toBe('writer.png');
        await expect(api.updatePersonaWith('Reader', async value => { alive = false; return { ...value, is_default: true }; })).rejects.toThrow('owner lost');
        expect((await request()).value.defaultId).toBe('writer.png');
    });

    test('deleting the selected Persona activates the first remaining descriptor, not the configured default', async () => {
        const settings = readSettings(directories), p = settings.power_user;
        p.personas['writer.png'] = 'Writer';
        p.personas['reviewer.png'] = 'Reviewer';
        p.persona_descriptions['reader.png'] = { ...p.persona_descriptions['reader.png'], position: 1, depth: 6, role: 2 };
        p.persona_descriptions['writer.png'] = { description: 'Deleted writer', position: 9 };
        p.persona_descriptions['reviewer.png'] = { description: 'Not the successor' };
        p.default_persona = 'reviewer.png';
        settings.user_avatar = 'writer.png';
        settings.username = 'Custom writer name';
        writeSettings(directories, settings);
        for (const id of ['writer.png', 'reviewer.png']) fs.copyFileSync(path.join(directories.avatars, 'reader.png'), path.join(directories.avatars, id));
        const chatDirectory = path.join(directories.chats, 'history-preserved');
        fs.mkdirSync(chatDirectory, { recursive: true });
        const chatPath = path.join(chatDirectory, 'old.jsonl');
        const history = JSON.stringify({ chat_metadata: { keep: true } }) + '\n' + JSON.stringify({ name: 'Writer', is_user: true, mes: 'Historical text' }) + '\n';
        fs.writeFileSync(chatPath, history);
        const before = (await request()).value;
        const latest = readSettings(directories);
        latest.oai_settings.openai_model = 'newer-provider-setting';
        writeSettings(directories, latest);
        const deleted = await request(`/personas/writer.png?expectedRevision=${before.revision}`, 'DELETE');
        expect(deleted.status).toBe(200);
        expect(deleted.value).toMatchObject({ selectedId: 'reader.png', username: 'Reader', defaultId: 'reviewer.png' });
        expect(deleted.value.personas.map(item => item.id)).toEqual(['reader.png', 'reviewer.png']);
        expect(deleted.value.revision).not.toBe(before.revision);
        const current = readSettings(directories);
        expect(current.power_user).toMatchObject({ persona_description: 'Original', persona_description_position: 0, persona_description_depth: 6, persona_description_role: 2, persona_description_lorebook: '' });
        expect(current.power_user.persona_descriptions['reader.png']).toEqual(p.persona_descriptions['reader.png']);
        expect(current.oai_settings).toEqual(latest.oai_settings);
        expect(fs.existsSync(path.join(directories.avatars, 'writer.png'))).toBe(false);
        expect(fs.existsSync(path.join(directories.avatars, 'reader.png'))).toBe(true);
        expect(fs.readFileSync(chatPath, 'utf8')).toBe(history);
    });

    test.each([' Reader ', ' current ', '  名字 😀  '])('source-compatible saves preserve the exact bounded name %j and legacy descriptor position', async name => {
        const before = (await request()).value, settings = readSettings(directories);
        const result = savePersona({ handle: 'persona-test', directories }, 'reader.png', {
            expectedRevision: before.revision, name, description: 'Source description', position: 1,
        }, true);
        expect(result).toMatchObject({ selectedId: 'reader.png', username: name, personas: [{ id: 'reader.png', name, position: 0 }] });
        const saved = readSettings(directories);
        expect(saved.power_user.personas['reader.png']).toBe(name);
        expect(saved.power_user.persona_descriptions['reader.png']).toMatchObject({ position: 1, description: 'Source description', vendor: { keep: true } });
        expect(saved.power_user.persona_description_position).toBe(0);
        expect(saved.oai_settings).toEqual(settings.oai_settings);
    });

    test('ordinary HTTP saves still trim names and normalize legacy descriptor positions', async () => {
        const before = (await request()).value;
        const result = await request('/personas/reader.png', 'PUT', {
            expectedRevision: before.revision, name: '  Reader renamed  ', description: 'HTTP description', position: 1,
        });
        expect(result.status).toBe(200);
        expect(result.value).toMatchObject({ selectedId: 'reader.png', username: 'Reader renamed', personas: [{ id: 'reader.png', name: 'Reader renamed', position: 0 }] });
        expect(readSettings(directories).power_user.persona_descriptions['reader.png'].position).toBe(0);
    });

    test.each([false, true])('retains bounded nonblank name validation in source-compatible mode=%s', async sourceCompatibility => {
        const before = (await request()).value, bytes = fs.readFileSync(path.join(root, 'settings.json'));
        for (const name of ['', '  \t\n ', 'x'.repeat(201)]) {
            expect(() => savePersona({ handle: 'persona-test', directories }, 'reader.png', {
                expectedRevision: before.revision, name, description: 'Must not publish',
            }, sourceCompatibility)).toThrow('Persona name must contain 1–200 characters.');
        }
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(bytes);
    });

    test('selecting a Persona without a descriptor persists the source default descriptor without inheriting active fields', async () => {
        const settings = readSettings(directories), p = settings.power_user;
        p.personas['writer.png'] = 'Writer';
        p.persona_description = 'Must not inherit'; p.persona_description_position = 9;
        p.persona_description_depth = 8; p.persona_description_role = 2; p.persona_description_lorebook = 'Old book';
        writeSettings(directories, settings);
        fs.copyFileSync(path.join(directories.avatars, 'reader.png'), path.join(directories.avatars, 'writer.png'));
        const selected = await request('/personas/writer.png/select', 'POST', { expectedRevision: (await request()).value.revision });
        expect(selected.status).toBe(200);
        expect(selected.value).toMatchObject({ selectedId: 'writer.png', username: 'Writer' });
        expect(readSettings(directories).power_user).toMatchObject({
            persona_descriptions: { 'writer.png': { description: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [], title: '' } },
            persona_description: '', persona_description_position: 0, persona_description_depth: 2, persona_description_role: 0, persona_description_lorebook: '',
        });
        expect(readSettings(directories).oai_settings).toEqual(settings.oai_settings);
    });

    test('source deletion initializes a descriptorless successor before publishing its changed identity', async () => {
        const settings = readSettings(directories);
        settings.power_user.personas['writer.png'] = 'Writer';
        writeSettings(directories, settings);
        fs.copyFileSync(path.join(directories.avatars, 'reader.png'), path.join(directories.avatars, 'writer.png'));
        const events = [];
        const api = createNativeResourceApi({
            session: () => ({ handle: 'persona-test', directories, settings: readSettings(directories) }), selection: () => ({}),
            assertActive() {}, async emit(event, args) {
                events.push({ event, args, descriptor: readSettings(directories).power_user.persona_descriptions['writer.png'], current: api.getPersona('current') });
            }, diagnostic() {}, applyMacroLike: value => value,
        });
        expect(await api.deletePersona('current')).toBe(true);
        expect(events).toEqual([{
            event: 'persona_changed', args: ['writer.png'],
            descriptor: { description: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [], title: '' },
            current: { avatar_id: 'writer.png', avatar: 'writer.png', name: 'Writer', description: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [], title: '', is_default: false },
        }]);
    });

    test('deleting an unselected default preserves active Persona state and rejects a stale deletion', async () => {
        const settings = readSettings(directories);
        settings.power_user.personas['writer.png'] = 'Writer';
        settings.power_user.persona_descriptions['writer.png'] = { description: 'Writer' };
        settings.power_user.default_persona = 'writer.png';
        settings.power_user.persona_description = 'Active description snapshot';
        writeSettings(directories, settings);
        fs.copyFileSync(path.join(directories.avatars, 'reader.png'), path.join(directories.avatars, 'writer.png'));
        const before = (await request()).value;
        const updated = await request('/personas/writer.png', 'PUT', { expectedRevision: before.revision, name: 'New writer', description: 'Writer' });
        expect(updated.status).toBe(200);
        const bytes = fs.readFileSync(path.join(root, 'settings.json'));
        expect((await request(`/personas/writer.png?expectedRevision=${before.revision}`, 'DELETE')).status).toBe(409);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(bytes);
        expect(fs.existsSync(path.join(directories.avatars, 'writer.png'))).toBe(true);
        const deleted = await request(`/personas/writer.png?expectedRevision=${updated.value.revision}`, 'DELETE');
        expect(deleted.status).toBe(200);
        expect(deleted.value).toMatchObject({ selectedId: 'reader.png', username: 'Custom display name', defaultId: '' });
        expect(readSettings(directories).power_user.persona_description).toBe('Active description snapshot');
    });

    test('source Helper deletion rejects a missing unselected default avatar before publishing metadata', async () => {
        const settings = readSettings(directories);
        settings.power_user.personas['writer.png'] = 'Writer';
        settings.power_user.persona_descriptions['writer.png'] = { description: 'Writer stays' };
        settings.power_user.default_persona = 'writer.png';
        writeSettings(directories, settings);
        const bytes = fs.readFileSync(path.join(root, 'settings.json'));
        const api = createNativeResourceApi({
            session: () => ({ handle: 'persona-test', directories, settings: readSettings(directories) }), selection: () => ({}),
            assertActive() {}, async emit() {}, diagnostic() {}, applyMacroLike(value) { return value; },
        });
        await expect(api.deletePersona('Writer')).rejects.toThrow('Persona avatar was not found.');
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(bytes);
        expect(readSettings(directories).power_user).toMatchObject({
            personas: { 'writer.png': 'Writer' }, persona_descriptions: { 'writer.png': { description: 'Writer stays' } }, default_persona: 'writer.png',
        });
    });

    test('ordinary HTTP Persona deletion retains its missing-avatar policy', async () => {
        const settings = readSettings(directories);
        settings.power_user.personas['writer.png'] = 'Writer';
        settings.power_user.persona_descriptions['writer.png'] = { description: 'Writer' };
        settings.power_user.default_persona = 'writer.png';
        writeSettings(directories, settings);
        const before = (await request()).value;
        const deleted = await request(`/personas/writer.png?expectedRevision=${before.revision}`, 'DELETE');
        expect(deleted.status).toBe(200);
        expect(deleted.value.defaultId).toBe('');
        expect(readSettings(directories).power_user.personas).not.toHaveProperty('writer.png');
        expect(fs.existsSync(path.join(directories.avatars, 'writer.png'))).toBe(false);
    });

    test.each([
        { id: '../unsafe.png', descriptor: {}, status: 400 },
        { id: 'reader.png', descriptor: { position: 99 }, status: 422 },
    ])('does not publish deletion when the first remaining descriptor is invalid: $id', async ({ id, descriptor, status }) => {
        const settings = readSettings(directories);
        settings.power_user.personas = { [id]: 'Invalid successor', 'writer.png': 'Writer' };
        settings.power_user.persona_descriptions = { [id]: descriptor, 'writer.png': { description: 'Writer' } };
        settings.power_user.default_persona = 'writer.png';
        settings.user_avatar = 'writer.png';
        settings.username = 'Writer';
        writeSettings(directories, settings);
        fs.copyFileSync(path.join(directories.avatars, 'reader.png'), path.join(directories.avatars, 'writer.png'));
        const before = (await request()).value, bytes = fs.readFileSync(path.join(root, 'settings.json'));
        const image = fs.readFileSync(path.join(directories.avatars, 'writer.png'));
        expect((await request(`/personas/writer.png?expectedRevision=${before.revision}`, 'DELETE')).status).toBe(status);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(bytes);
        expect(fs.readFileSync(path.join(directories.avatars, 'writer.png'))).toEqual(image);
    });

    test('source deletePersona current exposes the successor immediately and missing names have no effects', async () => {
        const settings = readSettings(directories);
        settings.power_user.personas['writer.png'] = 'Writer';
        settings.power_user.persona_descriptions['writer.png'] = { description: 'Writer' };
        settings.user_avatar = 'writer.png';
        settings.username = 'Writer';
        writeSettings(directories, settings);
        fs.copyFileSync(path.join(directories.avatars, 'reader.png'), path.join(directories.avatars, 'writer.png'));
        const events = [];
        const api = createNativeResourceApi({
            session: () => ({ handle: 'persona-test', directories, settings: readSettings(directories) }), selection: () => ({}),
            assertActive() {}, async emit(event, args) { events.push({ event, args, selectedId: api.getCurrentPersonaId(), description: api.getPersona('current').description }); }, diagnostic() {}, applyMacroLike: value => value,
        });
        expect(await api.deletePersona('current')).toBe(true);
        expect(api.getCurrentPersonaId()).toBe('reader.png');
        expect(api.getCurrentPersonaName()).toBe('Reader');
        expect(api.getPersona('current').description).toBe('Original');
        const bytes = fs.readFileSync(path.join(root, 'settings.json'));
        expect(await api.deletePersona('Missing')).toBe(false);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(bytes);
        expect(events).toEqual([{ event: 'persona_changed', args: ['reader.png'], selectedId: 'reader.png', description: 'Original' }]);
    });

    test('round-trips connection metadata without resolving, selecting or granting the referenced character/group', async () => {
        const settings = readSettings(directories);
        settings.power_user.personas['writer.png'] = 'Writer';
        settings.power_user.persona_descriptions['writer.png'] = { description: 'Writer original', vendor: { keep: true } };
        settings.power_user.default_persona = 'reader.png';
        writeSettings(directories, settings);
        fs.copyFileSync(path.join(directories.avatars, 'reader.png'), path.join(directories.avatars, 'writer.png'));
        const before = (await request()).value;
        const connections = [
            { type: 'character', id: 'not-installed.png', extensions: { keep: true } },
            { type: 'group', id: 'group-42' },
            { type: 'character', id: 'not-installed.png' },
        ];
        expect((await request('/capabilities')).value.resources.personaConnections).toBe(true);
        const saved = await request('/personas/writer.png', 'PUT', { expectedRevision: before.revision, name: 'Writer', description: 'Writer original', connections });
        expect(saved.status).toBe(200);
        expect(saved.value).toMatchObject({ selectedId: 'reader.png', defaultId: 'reader.png', username: 'Custom display name' });
        expect(saved.value.personas.find(item => item.id === 'writer.png').connections).toEqual(connections);
        expect(saved.value.revision).not.toBe(before.revision);
        const bytes = fs.readFileSync(path.join(root, 'settings.json'));
        expect((await request('/personas/writer.png', 'PUT', { expectedRevision: before.revision, name: 'Writer', description: 'Writer original', connections: [] })).status).toBe(409);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(bytes);
        const renamed = await request('/personas/writer.png', 'PUT', { expectedRevision: saved.value.revision, name: 'Renamed writer', description: 'Writer original' });
        expect(renamed.status).toBe(200);
        expect(renamed.value.personas.find(item => item.id === 'writer.png').connections).toEqual(connections);
        const persisted = readSettings(directories);
        expect(persisted.power_user.persona_descriptions['writer.png']).toMatchObject({ vendor: { keep: true }, connections });
        expect(persisted.power_user.persona_descriptions['reader.png']).toEqual(settings.power_user.persona_descriptions['reader.png']);
        expect(persisted.oai_settings).toEqual(settings.oai_settings);
        expect((await request('/personas/writer.png', 'PUT', { expectedRevision: renamed.value.revision, name: 'Renamed writer', description: 'Writer original', connections: [] })).status).toBe(200);
        expect((await request()).value.personas.find(item => item.id === 'writer.png').connections).toEqual([]);
    });

    test('accepts exact connection limits and rejects malformed edits without publishing them', async () => {
        const before = (await request()).value;
        const bytes = fs.readFileSync(path.join(root, 'settings.json'));
        const invalid = [null, {}, [null], [[]], [{}], [{ type: 'chat', id: '7' }], [{ type: 'character', id: '' }],
            [{ type: 'group', id: '  ' }], [{ type: 'group', id: 7 }], [{ type: 'group', id: 'bad\nid' }],
            [{ type: 'character', id: 'x'.repeat(1025) }], Array.from({ length: 513 }, (_, index) => ({ type: 'group', id: String(index) }))];
        for (const connections of invalid) {
            expect((await request('/personas/reader.png', 'PUT', { expectedRevision: before.revision, name: 'Reader', description: 'Original', connections })).status).toBe(400);
        }
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(bytes);
        const boundary = Array.from({ length: 512 }, (_, index) => ({ type: 'group', id: index === 0 ? 'x'.repeat(1024) : String(index) }));
        const accepted = await request('/personas/reader.png', 'PUT', { expectedRevision: before.revision, name: 'Reader', description: 'Original', connections: boundary });
        expect(accepted.status).toBe(200);
        expect(accepted.value.personas[0].connections).toEqual(boundary);
    });

    test('edits and clears source-shaped connections through create, replace and updater adapters', async () => {
        const api = createNativeResourceApi({
            session: () => ({ handle: 'persona-test', directories, settings: readSettings(directories) }), selection: () => ({}),
            assertActive() {}, async emit() {}, diagnostic() {}, applyMacroLike: value => value,
        });
        fs.copyFileSync(path.join(directories.avatars, 'reader.png'), path.join(directories.avatars, 'writer.png'));
        const character = { type: 'character', id: 'not-installed.png', extensions: { keep: true } };
        const group = { type: 'group', id: '7' };
        expect(await api.createPersona('Writer', { avatar_id: 'writer.png', connections: [character] })).toBe(true);
        expect(api.getPersona('Writer').connections).toEqual([character]);
        const detached = api.getPersona('Writer');
        detached.connections[0].extensions.keep = false;
        expect(api.getPersona('Writer').connections[0].extensions.keep).toBe(true);
        await api.replacePersona('Writer', { connections: [group] });
        expect((await api.updatePersonaWith('Writer', value => ({ ...value, connections: [...value.connections, character] }))).connections).toEqual([group, character]);
        expect((await request()).value.personas.find(item => item.id === 'writer.png').connections).toEqual([group, character]);
        expect(await api.createOrReplacePersona('Writer', { connections: [] })).toBe(false);
        expect(api.getPersona('Writer').connections).toEqual([]);
        const bytes = fs.readFileSync(path.join(root, 'settings.json'));
        await expect(api.replacePersona('Writer', { connections: [{ ...character, extensions: { payload: 'x'.repeat(4 * 1024 * 1024) } }] })).rejects.toMatchObject({ status: 413 });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(bytes);
        expect((await request()).value).toMatchObject({ selectedId: 'reader.png', defaultId: '', username: 'Custom display name' });
    });

    test('fences async connection edits against a concurrent binding change and owner disposal', async () => {
        let alive = true;
        const api = createNativeResourceApi({
            session: () => ({ handle: 'persona-test', directories, settings: readSettings(directories) }), selection: () => ({}),
            assertActive() { if (!alive) throw new Error('owner lost'); }, async emit() {}, diagnostic() {}, applyMacroLike: value => value,
        });
        const connections = [{ type: 'group', id: '7' }];
        await expect(api.updatePersonaWith('Reader', async value => {
            await api.replacePersona('Reader', { connections });
            return { ...value, connections: [{ type: 'character', id: 'not-installed.png' }] };
        })).rejects.toMatchObject({ code: 'conflict' });
        expect(api.getPersona('Reader').connections).toEqual(connections);
        await expect(api.updatePersonaWith('Reader', async value => { alive = false; return { ...value, connections: [] }; })).rejects.toThrow('owner lost');
        expect((await request()).value.personas[0].connections).toEqual(connections);
    });
});

describe('explicit character-chat Persona lock cleanup', () => {
    let characterId, chatId, file, rows, sequence = 0;
    const context = () => `characterId=${characterId}&chatId=${chatId}`;
    const inspect = async () => (await request(`/personas/chat-lock?${context()}`)).value;
    const stored = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    const deletion = async lock => {
        const catalog = (await request()).value;
        return request(`/personas/reader.png?expectedRevision=${catalog.revision}&${context()}&expectedChatRevision=${lock.revision}`, 'DELETE');
    };
    const sourceApi = selection => createNativeResourceApi({
        session: () => ({ handle: 'persona-test', directories, settings: readSettings(directories) }), selection: () => selection,
        assertActive() {}, async emit() {}, diagnostic() {}, applyMacroLike: value => value,
    });
    beforeEach(() => {
        clearGenerations();
        characterId = `persona-lock-${++sequence}`; chatId = 'room';
        const directory = path.join(directories.chats, characterId);
        fs.mkdirSync(directory, { recursive: true });
        file = path.join(directory, `${chatId}.jsonl`);
        rows = [
            { user_name: 'Historical user', chat_metadata: { persona: 'reader.png', vendor: { keep: true } }, vendorHeader: ['preserve'] },
            { name: 'Old name', is_user: true, mes: 'Historical text', extra: { keep: true } },
            { name: 'Character', is_user: false, mes: 'Reply', swipe_id: 1, swipes: ['First', 'Reply'] },
        ];
        fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    });
    afterEach(() => { jest.restoreAllMocks(); clearGenerations(); });

    test('reads without writes and clears only the inspected lock without selecting a Persona', async () => {
        const settings = fs.readFileSync(path.join(directories.root, 'settings.json')), bytes = fs.readFileSync(file);
        const first = await inspect();
        expect(first).toEqual({ characterId, chatId, revision: expect.stringMatching(/^[a-f0-9]{64}$/), personaId: 'reader.png' });
        expect((await request('/capabilities')).value.resources.personaChatLockCleanup).toBe(true);
        expect(fs.readFileSync(file)).toEqual(bytes);
        const cleared = await request(`/personas/chat-lock?${context()}&expectedRevision=${first.revision}`, 'DELETE');
        expect(cleared.status).toBe(200);
        expect(cleared.value.personaId).toBe('');
        expect(cleared.value.revision).not.toBe(first.revision);
        delete rows[0].chat_metadata.persona;
        expect(stored()).toEqual(rows);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
        const clearedBytes = fs.readFileSync(file);
        expect((await request(`/personas/chat-lock?${context()}&expectedRevision=${cleared.value.revision}`, 'DELETE')).status).toBe(200);
        expect(fs.readFileSync(file)).toEqual(clearedBytes);
    });

    test('deletion clears a matching selected chat only, retaining every message and other chat lock', async () => {
        const other = path.join(path.dirname(file), 'other.jsonl');
        fs.copyFileSync(file, other);
        const otherBytes = fs.readFileSync(other), lock = await inspect();
        const result = await deletion(lock);
        expect(result.status).toBe(200);
        expect(result.value).toMatchObject({ selectedId: '', username: 'User', personas: [] });
        expect(fs.existsSync(path.join(directories.avatars, 'reader.png'))).toBe(false);
        delete rows[0].chat_metadata.persona;
        expect(stored()).toEqual(rows);
        expect(fs.readFileSync(other)).toEqual(otherBytes);
        expect(readSettings(directories).oai_settings.openai_model).toBe('independent');
    });

    test.each(['no context', 'another lock'])('deletion with %s does not rewrite a chat', async mode => {
        if (mode === 'another lock') {
            rows[0].chat_metadata.persona = 'other.png';
            fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n'));
        }
        const bytes = fs.readFileSync(file);
        const result = mode === 'no context'
            ? await request(`/personas/reader.png?expectedRevision=${(await request()).value.revision}`, 'DELETE')
            : await deletion(await inspect());
        expect(result.status).toBe(200);
        expect(fs.readFileSync(file)).toEqual(bytes);
    });

    test('rejects incomplete, missing, cross-chat and stale full-transcript revisions before any deletion', async () => {
        const lock = await inspect(), catalog = (await request()).value;
        const settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(`/personas/reader.png?expectedRevision=${catalog.revision}&characterId=${characterId}`, 'DELETE')).status).toBe(400);
        expect((await request(`/personas/chat-lock?${context()}`, 'DELETE')).status).toBe(409);
        expect((await request(`/personas/chat-lock?characterId=${characterId}&chatId=missing`)).status).toBe(404);
        fs.copyFileSync(file, path.join(path.dirname(file), 'other.jsonl'));
        expect((await request(`/personas/chat-lock?characterId=${characterId}&chatId=other&expectedRevision=${lock.revision}`, 'DELETE')).status).toBe(409);
        fs.appendFileSync(file, JSON.stringify({ mes: 'Concurrent row', is_user: true }) + '\n');
        const bytes = fs.readFileSync(file);
        expect((await deletion(lock)).status).toBe(409);
        expect((await request(`/personas/chat-lock?${context()}&expectedRevision=${lock.revision}`, 'DELETE')).status).toBe(409);
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
        expect(fs.existsSync(path.join(directories.avatars, 'reader.png'))).toBe(true);
    });

    test('fences both cleanup paths against active and durable unresolved generations', async () => {
        const lock = await inspect(), bytes = fs.readFileSync(file), settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        createGeneration({ handle: 'persona-test', characterId, chatId, clientRequestId: `lock-${sequence}`, type: 'normal', directories });
        for (const state of ['active generation', 'unresolved generation']) {
            const cleared = await request(`/personas/chat-lock?${context()}&expectedRevision=${lock.revision}`, 'DELETE');
            const deleted = await deletion(lock);
            expect(cleared.status).toBe(409); expect(deleted.status).toBe(409);
            expect(cleared.value.error.message).toContain(state);
            expect(deleted.value.error.message).toContain(state);
            expect(fs.readFileSync(file)).toEqual(bytes);
            expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
            expect(fs.existsSync(path.join(directories.avatars, 'reader.png'))).toBe(true);
            clearGenerations();
        }
    });

    test.each([false, true])('source deletePersona applies successor auto-lock=%s only in its readable selected chat', async autoLock => {
        const initial = readSettings(directories);
        initial.power_user.personas['writer.png'] = 'Writer';
        initial.power_user.persona_descriptions['writer.png'] = { description: 'Writer successor' };
        initial.power_user.persona_auto_lock = autoLock;
        writeSettings(directories, initial);
        fs.copyFileSync(path.join(directories.avatars, 'reader.png'), path.join(directories.avatars, 'writer.png'));
        const other = path.join(path.dirname(file), 'other.jsonl');
        fs.copyFileSync(file, other);
        const otherBytes = fs.readFileSync(other);
        const settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        await expect(sourceApi({ characterId, chatId: 'missing' }).deletePersona('Reader')).rejects.toMatchObject({ code: 'not_found' });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
        expect(await sourceApi({ characterId, chatId }).deletePersona('current')).toBe(true);
        expect(stored()[0]).toEqual({ ...rows[0], chat_metadata: { ...(autoLock ? { persona: 'writer.png' } : {}), vendor: { keep: true } } });
        expect(stored().slice(1)).toEqual(rows.slice(1));
        expect(sourceApi({ characterId, chatId }).getCurrentPersonaId()).toBe('writer.png');
        expect(fs.readFileSync(other)).toEqual(otherBytes);
    });

    test.each(['reader.png', 'unrelated.png'])('source successor auto-lock fences an active chat locked to %s before any deletion', async lockedId => {
        const initial = readSettings(directories);
        initial.power_user.personas['writer.png'] = 'Writer';
        initial.power_user.persona_descriptions['writer.png'] = { description: 'Successor' };
        initial.power_user.persona_auto_lock = true;
        writeSettings(directories, initial);
        fs.copyFileSync(path.join(directories.avatars, 'reader.png'), path.join(directories.avatars, 'writer.png'));
        rows[0].chat_metadata.persona = lockedId;
        fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
        const settings = fs.readFileSync(path.join(directories.root, 'settings.json')), transcript = fs.readFileSync(file);
        createGeneration({ handle: 'persona-test', characterId, chatId, clientRequestId: `source-successor-${sequence}`, type: 'normal', directories });
        await expect(sourceApi({ characterId, chatId }).deletePersona('current')).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(file)).toEqual(transcript);
        expect(fs.existsSync(path.join(directories.avatars, 'reader.png'))).toBe(true);
        expect(fs.existsSync(path.join(directories.avatars, 'writer.png'))).toBe(true);
    });

    test('reports partial publication rather than success when avatar removal fails after catalog deletion', async () => {
        const lock = await inspect(), bytes = fs.readFileSync(file), avatar = path.join(directories.avatars, 'reader.png');
        const unlink = fs.unlinkSync;
        jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
            if (target === avatar) throw Object.assign(new Error('Test-owned avatar is busy'), { code: 'EBUSY' });
            return unlink(target);
        });
        const result = await deletion(lock);
        expect(result.status).toBe(409);
        expect(result.value.error).toMatchObject({ code: 'unknown', retryable: false, details: { personaId: 'reader.png', characterId, chatId } });
        expect((await request()).value.personas).toEqual([]);
        expect(fs.existsSync(avatar)).toBe(true);
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect((await request(`/personas/chat-lock?${context()}&expectedRevision=${lock.revision}`, 'DELETE')).status).toBe(200);
        expect(stored()[0].chat_metadata).toEqual({ vendor: { keep: true } });
    });

    test('retains an inspectable orphan lock if chat publication fails after avatar removal', async () => {
        const lock = await inspect(), bytes = fs.readFileSync(file), rename = fs.renameSync;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === file) throw Object.assign(new Error('Test-owned chat publication failed'), { code: 'EIO' });
            return rename(source, destination);
        });
        const result = await deletion(lock);
        expect(result.status).toBe(409);
        expect(result.value.error).toMatchObject({ code: 'unknown', retryable: false });
        expect((await request()).value.personas).toEqual([]);
        expect(fs.existsSync(path.join(directories.avatars, 'reader.png'))).toBe(false);
        expect(fs.readFileSync(file)).toEqual(bytes);
        jest.restoreAllMocks();
        expect((await request(`/personas/chat-lock?${context()}&expectedRevision=${lock.revision}`, 'DELETE')).status).toBe(200);
        expect(stored().slice(1)).toEqual(rows.slice(1));
        expect(stored()[0].chat_metadata).toEqual({ vendor: { keep: true } });
    });


    test.each([
        ['invalid JSONL', '{bad json}\n'],
        ['invalid UTF-8', Buffer.from([0xff, 0xfe])],
        ['invalid metadata', JSON.stringify({ chat_metadata: [] })],
        ['invalid lock', JSON.stringify({ chat_metadata: { persona: '../unsafe.png' } })],
        ['unexpected metadata', JSON.stringify({ chat_metadata: {} }) + '\n' + JSON.stringify({ chat_metadata: {} })],
    ])('fails closed on %s without deleting the Persona', async (_name, bytes) => {
        fs.writeFileSync(file, bytes);
        const settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request(`/personas/chat-lock?${context()}`)).status).toBe(422);
        await expect(sourceApi({ characterId, chatId }).deletePersona('Reader')).rejects.toMatchObject({ status: 422 });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
        expect(fs.existsSync(path.join(directories.avatars, 'reader.png'))).toBe(true);
    });

    test('headerless history stays headerless when cleanup is a no-op', async () => {
        const bytes = rows.slice(1).map(row => JSON.stringify(row)).join('\n');
        fs.writeFileSync(file, bytes);
        const lock = await inspect();
        expect(lock.personaId).toBe('');
        expect((await request(`/personas/chat-lock?${context()}&expectedRevision=${lock.revision}`, 'DELETE')).status).toBe(200);
        expect((await deletion(lock)).status).toBe(200);
        expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    });
});
