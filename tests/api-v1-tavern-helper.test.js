import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { createSession, readSettings, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { DEFAULT_USER, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { createNativeVariableApi } from '../dist/src/headless/tavern-helper-variables.js';
import { getTavernHelperRuntime } from '../dist/src/headless/tavern-helper-runtime.js';

let root;
let directories;
let server;
let base;

beforeAll(async () => {
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-tavern-helper-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { main_api: 'openai', oai_settings: { chat_completion_source: 'openai', openai_model: 'test-model' }, future: { keep: true } });
    const app = express();
    app.use(express.json({ limit: '8mb' }));
    app.use((request, _response, next) => { request.user = { profile: { ...DEFAULT_USER, handle: 'tavern-helper-test' }, directories }; next(); });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});

afterAll(async () => {
    delete process.env.SILLYTAVERN_API_V1_ENABLED;
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
});

async function request(endpoint, method = 'GET', body) {
    const response = await fetch(base + endpoint, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
}

const helperScript = {
    type: 'script', id: 'retained-script-id', name: 'Runner', enabled: false, content: 'return 1;', info: 'opaque script info',
    data: { future: { keep: true } }, button: { enabled: true, buttons: [{ name: 'Run', visible: false, vendor: 'keep' }] },
    export_with: { data: true, button: false }, vendor: { keep: ['round-trip'] },
};

const card = {
    spec: 'chara_card_v2', spec_version: '2.0',
    data: { name: 'Helper Character', description: '', first_mes: 'Hello', extensions: { vendor: { keep: true } } },
    vendor: { keep: true },
};

describe('native saved script-library transfers', () => {
    const targets = { global: { scope: 'global' }, preset: { scope: 'preset', presetName: 'Native transfer' }, character: { scope: 'character', characterId: 'transfer-character' } };
    const inspect = async target => {
        const result = await request('/tavern-helper?' + new URLSearchParams(target));
        expect(result.status).toBe(200); return result.body;
    };
    const trees = (snapshot) => snapshot.scope === 'global' ? snapshot.data.script.scripts : snapshot.data.scripts;
    async function setup(source, folder = false) {
        const script = { ...structuredClone(helperScript), enabled: true };
        const tree = folder ? { type: 'folder', id: 'transfer-folder', name: 'Folder', enabled: false, scripts: [script], vendor: { retained: true } } : script;
        const local = scope => ({ scripts: scope === source ? [tree] : [], variables: { scope }, vendor: { keep: scope } });
        const settings = { main_api: 'openai', future: { keep: true }, extension_settings: { tavern_helper: { script: { enabled: { global: true }, scripts: source === 'global' ? [tree] : [] }, vendor: { keep: 'global' } } }, oai_settings: { preset_settings_openai: 'Native transfer', temperature: 0.6, extensions: { vendor: { active: true }, tavern_helper: local('preset') } } };
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Native transfer.json'), JSON.stringify({ temperature: 0.8, extensions: { vendor: { named: true }, tavern_helper: local('preset') } }));
        const existing = await request('/characters/transfer-character');
        const result = await request('/characters' + (existing.status === 200 ? '/transfer-character' : ''), existing.status === 200 ? 'PUT' : 'POST', {
            ...(existing.status === 200 ? { expectedRevision: existing.body.revision } : { characterId: 'transfer-character' }),
            card: { ...structuredClone(card), data: { ...structuredClone(card.data), extensions: { vendor: { keep: 'card' }, tavern_helper: local('character') } } },
        });
        expect([200, 201]).toContain(result.status); return tree;
    }
    async function payload(source, target, mode, id) {
        return { mode, id, source: { ...targets[source], expectedRevision: (await inspect(targets[source])).revision }, target: { ...targets[target], expectedRevision: (await inspect(targets[target])).revision } };
    }
    test.each(['global', 'preset', 'character'].flatMap(source => ['global', 'preset', 'character'].filter(target => target !== source).flatMap(target => ['copy', 'move'].map(mode => [source, target, mode]))))('%s → %s %s preserves saved fields and source semantics', async (source, target, mode) => {
        const original = await setup(source);
        const input = await payload(source, target, mode, original.id);
        const result = await request('/tavern-helper/scripts/transfer', 'POST', input);
        expect(result).toMatchObject({ status: 200, body: { source, target, mode, id: original.id, requiresReview: true } });
        const sourceAfter = await inspect(targets[source]), targetAfter = await inspect(targets[target]);
        expect(trees(sourceAfter)).toEqual(mode === 'move' ? [] : [original]);
        expect(trees(targetAfter)).toEqual([{ ...original, id: result.body.scriptId, enabled: mode === 'move' }]);
        expect(result.body.scriptId === original.id).toBe(mode === 'move');
        expect(targetAfter.data.vendor).toEqual({ keep: target });
        expect(readSettings(directories).future).toEqual({ keep: true });
        const named = JSON.parse(fs.readFileSync(path.join(directories.openAI_Settings, 'Native transfer.json'), 'utf8'));
        expect(named.temperature).toBe(0.8); expect(named.extensions.vendor).toEqual({ named: true });
        expect((await request('/characters/transfer-character')).body.raw.data.extensions.vendor).toEqual({ keep: 'card' });
        if (source === 'preset' || target === 'preset') expect(readSettings(directories).oai_settings.extensions.tavern_helper.scripts).toEqual(named.extensions.tavern_helper.scripts);
        expect((await request('/tavern-helper/scripts/transfer', 'POST', input)).status).toBe(409);
    });
    test('moves complete folders without changing child state', async () => {
        const folder = await setup('character', true);
        expect((await request('/tavern-helper/scripts/transfer', 'POST', await payload('character', 'global', 'move', folder.id))).status).toBe(200);
        expect(trees(await inspect(targets.global))).toEqual([folder]);
        expect(trees(await inspect(targets.character))).toEqual([]);
    });
    test.each(['source', 'target'])('rejects stale %s full revision without writes', async stale => {
        const script = await setup('global');
        const input = await payload('global', 'preset', 'copy', script.id);
        if (stale === 'source') { const settings = readSettings(directories); settings.future.other = true; writeSettings(directories, settings); }
        else { const file = path.join(directories.openAI_Settings, 'Native transfer.json'); const value = JSON.parse(fs.readFileSync(file)); value.temperature = 1.2; fs.writeFileSync(file, JSON.stringify(value)); }
        const before = [await inspect(targets.global), await inspect(targets.preset)];
        expect((await request('/tavern-helper/scripts/transfer', 'POST', input)).status).toBe(409);
        expect([await inspect(targets.global), await inspect(targets.preset)]).toEqual(before);
    });
    test.each(['missing', 'collision', 'folder-copy', 'missing-child', 'duplicate-child', 'folder-child', 'same-scope', 'missing-selector'])('rejects %s without modifying libraries', async kind => {
        const folder = ['folder-copy', 'missing-child', 'duplicate-child', 'folder-child'].includes(kind);
        const tree = await setup('global', folder);
        if (kind === 'collision') {
            const file = path.join(directories.openAI_Settings, 'Native transfer.json'); const value = JSON.parse(fs.readFileSync(file)); value.extensions.tavern_helper.scripts = [tree]; fs.writeFileSync(file, JSON.stringify(value));
        }
        if (['missing-child', 'duplicate-child', 'folder-child'].includes(kind)) {
            const value = readSettings(directories), item = value.extension_settings.tavern_helper.script.scripts[0];
            if (kind === 'missing-child') delete item.scripts[0].id;
            if (kind === 'duplicate-child') item.scripts.push(structuredClone(item.scripts[0]));
            if (kind === 'folder-child') item.scripts[0].id = item.id;
            writeSettings(directories, value);
        }
        const input = await payload('global', 'preset', kind === 'folder-copy' ? 'copy' : 'move', kind === 'missing' ? 'absent' : tree.id);
        if (kind === 'same-scope') input.target = input.source;
        if (kind === 'missing-selector') delete input.target.presetName;
        const before = [await inspect(targets.global), await inspect(targets.preset)];
        const result = await request('/tavern-helper/scripts/transfer', 'POST', input);
        expect([400, 404, 409]).toContain(result.status);
        expect([await inspect(targets.global), await inspect(targets.preset)]).toEqual(before);
    });
});

describe('native Tavern Helper data', () => {
    test('migrates global settings explicitly and idempotently without dropping legacy or opaque data', async () => {
        expect((await request('/capabilities')).body.resources.tavernHelperData).toBe(true);
        const legacy = {
            script: { global_script_enabled: false, scriptsRepository: [helperScript], characters_with_scripts: ['old-character'], enabled: { presets: ['Default'] } },
            macro: { replace: true, vendor: 'keep' }, vendor: { preserve: ['unknown'] },
        };
        const settings = readSettings(directories);
        settings.extension_settings = { TavernHelper: legacy, other: { keep: true } };
        writeSettings(directories, settings);

        const inspected = await request('/tavern-helper?scope=global');
        expect(inspected.status).toBe(200);
        expect(inspected.headers.get('cache-control')).toBe('no-store');
        expect(inspected.body.migrationAvailable).toBe(true);
        const migrated = await request('/tavern-helper/migrate', 'POST', {
            scope: 'global', expectedRevision: inspected.body.revision, expectedLegacyRevision: inspected.body.legacyRevision,
        });
        expect(migrated.status).toBe(200);
        expect(migrated.body.migrated).toBe(true);
        expect(migrated.body.data.script.scripts).toEqual([helperScript]);
        expect(migrated.body.data.script.enabled).toMatchObject({ global: false, presets: ['Default'], characters: ['old-character'] });

        const again = await request('/tavern-helper/migrate', 'POST', {
            scope: 'global', expectedRevision: migrated.body.revision, expectedLegacyRevision: migrated.body.legacyRevision,
        });
        expect(again.status).toBe(200);
        expect(again.body.idempotent).toBe(true);
        expect(readSettings(directories).extension_settings).toMatchObject({ TavernHelper: legacy, other: { keep: true }, tavern_helper: migrated.body.data });
    });

    test('round-trips global scripts and rejects stale writes without altering unrelated settings', async () => {
        writeSettings(directories, { main_api: 'openai', oai_settings: { chat_completion_source: 'openai', openai_model: 'test-model' }, future: { keep: true } });
        const first = await request('/tavern-helper?scope=global');
        const data = { script: { enabled: { global: true, presets: [], characters: [] }, scripts: [helperScript, { type: 'folder', scripts: [{ type: 'script', content: 'return 2;' }] }] }, vendor: JSON.parse('{"__proto__":{"keep":true},"constructor":{"preserve":2}}') };
        const saved = await request('/tavern-helper', 'PUT', { scope: 'global', data, expectedRevision: first.body.revision });
        expect(saved.status).toBe(200);
        expect(JSON.stringify(saved.body.data)).toBe(JSON.stringify(data));
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', data: {}, expectedRevision: first.body.revision })).status).toBe(409);
        const persisted = readSettings(directories);
        expect(JSON.stringify(persisted.extension_settings.tavern_helper)).toBe(JSON.stringify(data));
        expect(persisted).toMatchObject({ future: { keep: true }, oai_settings: { openai_model: 'test-model' } });
    });

    test('saves built-in Helper data as a private user override with the existing CAS contract', async () => {
        const template = path.join(serverDirectory, 'default/content/presets/openai/Default.json');
        const settings = readSettings(directories);
        settings.oai_settings.preset_settings_openai = 'Default';
        writeSettings(directories, settings);
        const original = fs.readFileSync(template);
        expect((await request('/presets/chat-completion/Default')).body.origin).toBe('builtin');
        const inspected = await request('/tavern-helper?scope=preset&presetName=Default');
        expect(inspected.status).toBe(200);
        const data = { scripts: [], variables: { builtinOverride: true }, vendor: { keep: [1, 2] } };
        const saved = await request('/tavern-helper', 'PUT', { scope: 'preset', presetName: 'Default', data, expectedRevision: inspected.body.revision });
        expect(saved).toMatchObject({ status: 200, body: { data } });
        expect((await request('/presets/chat-completion/Default')).body.origin).toBe('user');
        expect((await request('/tavern-helper', 'PUT', { scope: 'preset', presetName: 'Default', data: {}, expectedRevision: inspected.body.revision })).status).toBe(409);
        expect((await request('/tavern-helper?scope=preset&presetName=Default')).body.data).toEqual(data);
        expect(fs.readFileSync(template)).toEqual(original);
        expect(readSettings(directories)).toEqual({ ...settings, oai_settings: { ...settings.oai_settings, extensions: { ...settings.oai_settings.extensions, tavern_helper: data } } });
        // Ordinary HTTP deletion retains its active-preset guard; inspect removal
        // only after making this override inactive, then restore the fixture.
        const inactive = structuredClone(settings); inactive.oai_settings.preset_settings_openai = '';
        writeSettings(directories, inactive);
        try {
            expect(await request('/presets/chat-completion/Default?expectedRevision=' + saved.body.revision, 'DELETE')).toMatchObject({ status: 200, body: { deleted: true } });
            expect((await request('/presets/chat-completion/Default')).body.origin).toBe('builtin');
        } finally { writeSettings(directories, settings); }
    });

    test('revision-checks preset and character helper subtrees while preserving surrounding fields', async () => {
        const presetName = 'Helper Migration';
        const legacyPreset = { scripts: [helperScript], variables: { count: 2 }, vendor: { keep: true } };
        const preset = await request(`/presets/chat-completion/${encodeURIComponent(presetName)}`, 'PUT', {
            preset: { temperature: 0.4, extensions: { TavernHelper: legacyPreset, vendor: { keep: 'preset' } } },
        });
        expect(preset.status).toBe(200);
        const presetRead = await request(`/tavern-helper?scope=preset&presetName=${encodeURIComponent(presetName)}`);
        const presetMigration = await request('/tavern-helper/migrate', 'POST', {
            scope: 'preset', presetName, expectedRevision: presetRead.body.revision, expectedLegacyRevision: presetRead.body.legacyRevision,
        });
        expect(presetMigration.status).toBe(200);
        expect(presetMigration.body.data).toMatchObject({ scripts: [helperScript], variables: { count: 2 }, vendor: { keep: true } });
        expect((await request(`/presets/chat-completion/${encodeURIComponent(presetName)}`)).body.preset.extensions).toMatchObject({
            TavernHelper: legacyPreset, tavern_helper: presetMigration.body.data, vendor: { keep: 'preset' },
        });

        const created = await request('/characters', 'POST', { characterId: 'helper-character', card });
        expect(created.status).toBe(201);
        const characterRead = await request('/tavern-helper?scope=character&characterId=helper-character');
        const characterData = { scripts: [helperScript], variables: { opaque: { keep: 3 } } };
        const characterSaved = await request('/tavern-helper', 'PUT', {
            scope: 'character', characterId: 'helper-character', data: characterData, expectedRevision: characterRead.body.revision,
        });
        expect(characterSaved.status).toBe(200);
        expect(characterSaved.body.data).toEqual(characterData);
        const reread = await request('/characters/helper-character');
        expect(reread.body.raw.data.extensions).toMatchObject({ vendor: { keep: true }, tavern_helper: characterData });
        expect((await request('/tavern-helper', 'PUT', {
            scope: 'character', characterId: 'helper-character', data: {}, expectedRevision: characterRead.body.revision,
        })).status).toBe(409);
    });

    test('loads enabled scripts in order, delivers events, persists variables and card extension fields, and fences mode changes', async () => {
        expect((await request('/capabilities')).body.resources.tavernHelperRuntime).toBe(true);
        expect((await request('/characters', 'POST', { characterId: 'native-extension-character', card: { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Native Extension Character', extensions: { vendor: { keep: true } } } } })).status).toBe(201);
        const macroChatId = 'macro-chat';
        fs.mkdirSync(path.join(directories.chats, 'native-extension-character'), { recursive: true });
        writeChat(path.join(directories.chats, 'native-extension-character', `${macroChatId}.jsonl`), [
            { chat_metadata: {} },
            { name: 'Native Extension Character', is_user: false, mes: 'Hello' },
        ]);
        const current = await request('/tavern-helper?scope=global');
        const running = {
            ...helperScript,
            enabled: true,
            content: "TavernHelper._bind._eventOn('message_sent', value => TavernHelper.insertOrAssignVariables({ seen: value }, { type: 'script', script_id: 'retained-script-id' })); TavernHelper._bind._eventOn('message_id_probe', () => TavernHelper.insertOrAssignVariables({ messageId: TavernHelper.getMessageId('TH-message--12--34_2') }, { type: 'script', script_id: 'retained-script-id' })); TavernHelper._bind._eventOnButton('Run', () => TavernHelper.insertOrAssignVariables({ button: true }, { type: 'script', script_id: 'retained-script-id' })); TavernHelper._bind._eventOn('write_extension', async () => { const ids = await TavernHelper.getCharacterIds(); const index = ids.indexOf('native-extension-character.png'); await TavernHelper._th_impl.writeExtensionField(String(index), 'native.saved', { enabled: true }); }); TavernHelper._bind._eventOn('emit_and_wait_probe', async () => { const order = []; TavernHelper._bind._eventOn('emit_and_wait_inner', async () => { order.push('first:start'); await Promise.resolve(); order.push('first:end'); }); TavernHelper._bind._eventOn('emit_and_wait_inner', () => order.push('second')); TavernHelper.eventSource.emitAndWait('emit_and_wait_inner'); await TavernHelper.insertOrAssignVariables({ emitAndWaitOrder: [...order] }, { type: 'script', script_id: 'retained-script-id' }); }); TavernHelper.initializeGlobal('native.branch', { ready: true }); await TavernHelper.waitGlobalInitialized('native.branch.ready'); await TavernHelper.insertOrAssignVariables({ nestedGlobal: true }, { type: 'script', script_id: 'retained-script-id' });",
            data: {},
            button: { enabled: true, buttons: [{ name: 'Run', visible: true }, { name: 'Hidden', visible: false }] },
        };
        const macroProbe = {
            ...helperScript,
            id: 'macro-probe',
            enabled: true,
            content: "TavernHelper._bind._eventOn('substitute_probe', () => TavernHelper.insertOrAssignVariables({ substituted: TavernHelper.substitudeMacros('{{char}}|{{lastMessage}}') }, { type: 'script', script_id: 'macro-probe' }));",
            data: {},
        };
        const audioProbe = {
            ...helperScript,
            id: 'audio-probe',
            enabled: true,
            content: "const modeResult = await TavernHelper.audioMode({ type: 'bgm', mode: 'single' }); await TavernHelper.insertOrAssignVariables({ audioModeResult: modeResult }, { type: 'script', script_id: 'audio-probe' });",
            data: {},
        };
        const rawCharacterProbe = {
            ...helperScript,
            id: 'raw-character-probe',
            enabled: true,
            content: "eventOn('raw_character_probe', async () => { const raw = RawCharacter.find({ name: 'current' }); const catalog = [getCharacterNames().includes(raw.name), getCharacterIds()[RawCharacter.findIndex('current')] === raw.avatar, getCurrentCharacterName() === raw.name, RawCharacter.find({ name: '' }) === null, RawCharacter.findIndex('') === -1]; const direct = getCharData(); const synchronous = [direct.name === raw.name, direct.then === undefined, getCharData('').avatar === raw.avatar, getCharData(raw.avatar).name === raw.name]; const avatarPath = getCharAvatarPath(), samePath = getCharAvatarPath(raw.avatar) === avatarPath; const books = [getCharWorldbookNames('current').primary, getCharLorebooks().primary, getCurrentCharPrimaryLorebook()]; const wrapped = new RawCharacter(raw); raw.data.name = 'Local change'; raw.data.extensions.regex_scripts = [{ id: 'local-rule' }]; const references = [wrapped.getCardData() === raw, wrapped.getRegexScripts() === raw.data.extensions.regex_scripts]; wrapped.getRegexScripts()[0].id = 'local-edit'; const fresh = RawCharacter.find({ name: raw.avatar }); await insertOrAssignVariables({ name: raw.name, avatar: raw.avatar, wrappedName: wrapped.getCardData().data.name, freshName: fresh.data.name, references, localRule: raw.data.extensions.regex_scripts[0].id, freshRule: fresh.data.extensions.regex_scripts?.[0]?.id ?? null, catalog, synchronous, avatarPath, samePath, books }, { type: 'script' }); });",
            data: {},
        };
        const fileProbe = {
            ...helperScript, id: 'source-file-probe', enabled: true, data: {},
            content: `eventOn('source_file_probe', async () => {
                const name = await uploadTavernFile('source-vm.txt', '5Y6f5paH8J+YgAo=');
                const response = await getTavernFile('/user/files/' + name);
                const standard = response instanceof Response && response.headers instanceof Headers;
                const text = await response.clone().text();
                const bytes = Array.from(new Uint8Array(await response.arrayBuffer()));
                await uploadTavernFile(name, '');
                const replacement = await (await getTavernFile('/user/files/' + name)).text();
                const deleted = await deleteTavernFile(name), missing = await deleteTavernFile(name);
                const status = (await getTavernFile('/user/files/' + name)).status;
                await insertOrAssignVariables({ name, standard, text, bytes, replacement, deleted, missing, status }, { type: 'script', script_id: 'source-file-probe' });
            });`,
        };
        const saved = await request('/tavern-helper', 'PUT', {
            scope: 'global',
            expectedRevision: current.body.revision,
            data: { script: { enabled: { global: true }, scripts: [running, macroProbe, audioProbe, rawCharacterProbe, fileProbe] } },
        });
        expect(saved.status).toBe(200);

        const legacy = await request('/tavern-helper/runtime');
        expect(legacy.body.mode).toBe('legacy');
        const native = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: legacy.body.revision, characterId: 'native-extension-character', chatId: macroChatId });
        expect(native.status).toBe(200);
        expect(native.body.mode).toBe('native');
        expect(native.body.active).toBe(true);
        expect(native.body.scripts).toEqual(expect.arrayContaining([
            expect.objectContaining({ key: 'global:global:retained-script-id', state: 'running' }),
            expect.objectContaining({ key: 'global:global:macro-probe', state: 'running' }),
        ]));
        expect(typeof native.body.executionId).toBe('string');
        const buttonPath = '/tavern-helper/runtime/scripts/' + encodeURIComponent(native.body.scripts[0].key) + '/buttons/';
        const buttonBinding = { executionId: native.body.executionId, instanceId: native.body.scripts[0].instanceId, selection: { kind: 'character', id: 'native-extension-character', chatId: macroChatId } };
        expect((await request(buttonPath + 'Run', 'POST', buttonBinding)).status).toBe(200);
        expect((await request(buttonPath + 'Run', 'POST', { ...buttonBinding, selection: { kind: 'character', id: 'other-character', chatId: macroChatId } })).status).toBe(409);
        expect((await request(buttonPath + 'Hidden', 'POST', buttonBinding)).status).toBe(404);
        expect((await request('/tavern-helper/runtime/stop', 'POST', { executionId: 'stale-owner' })).status).toBe(409);
        expect((await request('/tavern-helper/runtime')).body.active).toBe(true);

        const emitted = await request('/tavern-helper/runtime/events', 'POST', { event: 'message_sent', args: ['23extension'] });
        const invalidMessageIndex = await request('/tavern-helper/runtime/events', 'POST', { event: 'message_sent', args: ['not-an-index'] });
        expect(invalidMessageIndex.body.emitted).toBe(true);
        expect(emitted.body.emitted).toBe(true);
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'message_sent', args: Array.from({ length: 65 }, () => null) })).status).toBe(400);
        const emitAndWait = await request('/tavern-helper/runtime/events', 'POST', { event: 'emit_and_wait_probe', args: [] });
        expect(emitAndWait.body.emitted).toBe(true);
        const messageId = await request('/tavern-helper/runtime/events', 'POST', { event: 'message_id_probe', args: [] });
        expect(messageId.body.emitted).toBe(true);
        const substituted = await request('/tavern-helper/runtime/events', 'POST', { event: 'substitute_probe', args: [] });
        expect(substituted.body.emitted).toBe(true);
        const rawCharacter = await request('/tavern-helper/runtime/events', 'POST', { event: 'raw_character_probe', args: [] });
        expect(rawCharacter.body.emitted).toBe(true);
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'source_file_probe', args: [] })).body.emitted).toBe(true);
        const extensionWrite = await request('/tavern-helper/runtime/events', 'POST', { event: 'write_extension', args: [] });
        expect(extensionWrite.body.emitted).toBe(true);
        expect((await request('/characters/native-extension-character')).body.raw.data.extensions).toMatchObject({ vendor: { keep: true }, native: { saved: { enabled: true } } });
        const stopped = await request('/tavern-helper/runtime/stop', 'POST', { executionId: native.body.executionId });
        expect(stopped.body.active).toBe(false);
        const persisted = await request('/tavern-helper?scope=global');
        expect(persisted.body.data.script.scripts[0].data).toEqual({ seen: 23, messageId: 12, button: true, emitAndWaitOrder: ['first:start', 'second'], nestedGlobal: true });
        expect(persisted.body.data.script.scripts[1].data).toEqual({ substituted: 'Native Extension Character|Hello' });
        expect(persisted.body.data.script.scripts[2].data).toEqual({ audioModeResult: '' });
        expect(persisted.body.data.script.scripts[3].data).toEqual({ name: 'Native Extension Character', avatar: 'native-extension-character.png', wrappedName: 'Local change', freshName: 'Native Extension Character', references: [true, true], localRule: 'local-edit', freshRule: null, catalog: [true, true, true, true, true], synchronous: [true, true, true, true], avatarPath: '/characters/native-extension-character.png', samePath: true, books: [null, null, null] });
        expect(persisted.body.data.script.scripts[4].data).toEqual({ name: 'source-vm.txt', standard: true, text: '原文😀\n', bytes: [...Buffer.from('原文😀\n')], replacement: '', deleted: true, missing: false, status: 404 });
        expect(persisted.body.data.audio.bgm.mode).toBe('repeat_one');
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: legacy.body.revision })).status).toBe(409);
        const switched = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: stopped.body.revision });
        expect(switched.status).toBe(200);
        expect(switched.body.mode).toBe('legacy');
        expect(switched.body.active).toBe(false);
    });

    test.each(['script', 'runtime'])('binds button clicks to inspected %s owners without dispatching stale clicks', async reload => {
        const original = await request('/tavern-helper?scope=global');
        const mode = await request('/tavern-helper/runtime');
        const script = { ...helperScript, id: 'bound-button', enabled: true, data: {}, button: { enabled: true, buttons: [{ name: 'Run', visible: false }, { name: 'Run', visible: true }, { name: 'Hidden', visible: false }] }, content: `
            eventOnButton('Run', () => insertOrAssignVariables({ clicks: (getVariables({ type: 'script' }).clicks ?? 0) + 1 }, { type: 'script' }));
        ` };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: original.body.revision, data: { script: { enabled: { global: true }, scripts: [script] } } })).status).toBe(200);
        try {
            const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision });
            expect(started.status).toBe(200);
            const owner = started.body.scripts[0], scriptPath = '/tavern-helper/runtime/scripts/' + encodeURIComponent(owner.key);
            const binding = { executionId: started.body.executionId, instanceId: owner.instanceId };
            expect((await request(scriptPath + '/logs')).body.logId).toBe(owner.instanceId);
            expect((await request(scriptPath + '/slash')).body.instanceId).toBe(owner.instanceId);
            for (const invalid of [undefined, {}, { executionId: binding.executionId }, { instanceId: binding.instanceId }, { ...binding, instanceId: 1 }, { ...binding, executionId: 'invalid' }]) expect((await request(scriptPath + '/buttons/Run', 'POST', invalid)).status).toBe(400);
            expect((await request(scriptPath + '/buttons/Run', 'POST', binding)).status).toBe(200);
            const restarted = await request(reload === 'script' ? scriptPath + '/reload' : '/tavern-helper/runtime/reload', 'POST');
            expect(restarted.status).toBe(200);
            const fresh = { executionId: restarted.body.executionId, instanceId: restarted.body.scripts[0].instanceId };
            expect(fresh.instanceId).not.toBe(binding.instanceId);
            expect(fresh.executionId === binding.executionId).toBe(reload === 'script');
            expect((await request(scriptPath + '/buttons/Run', 'POST', binding)).status).toBe(409);
            expect((await request(scriptPath + '/buttons/Run', 'POST', { ...fresh, instanceId: binding.instanceId })).status).toBe(409);
            expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data.clicks).toBe(1);
            expect((await request(scriptPath + '/buttons/Hidden', 'POST', fresh)).status).toBe(404);
            expect((await request(scriptPath + '/buttons/Missing', 'POST', fresh)).status).toBe(404);
            expect((await request(scriptPath + '/buttons/Run', 'POST', fresh)).status).toBe(200);
            expect((await request('/tavern-helper/runtime/stop', 'POST', { executionId: fresh.executionId })).status).toBe(200);
            expect((await request(scriptPath + '/buttons/Run', 'POST', fresh)).status).toBe(409);
            expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data.clicks).toBe(2);
        } finally {
            const current = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: current.body.revision })).status).toBe(200);
            const latest = await request('/tavern-helper?scope=global');
            expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: latest.body.revision, data: original.body.data })).status).toBe(200);
        }
    });

    test.each(['character', 'group'])('binds a button to its exact %s conversation without side effects from mismatches', async kind => {
        const original = await request('/tavern-helper?scope=global');
        const mode = await request('/tavern-helper/runtime');
        const characterId = `button-selection-${kind}`, chatId = `button-selection-${kind}`;
        expect((await request('/characters', 'POST', { characterId, card })).status).toBe(201);
        if (kind === 'character') {
            fs.mkdirSync(path.join(directories.chats, characterId), { recursive: true });
            writeChat(path.join(directories.chats, characterId, `${chatId}.jsonl`), [{ chat_metadata: {} }, { name: 'Speaker', mes: 'Before' }]);
        } else {
            writeChat(path.join(directories.groupChats, `${chatId}.jsonl`), [{ name: 'Speaker', mes: 'Before' }]);
            for (const id of [characterId, `${characterId}-other`]) fs.writeFileSync(path.join(directories.groups, `${id}.json`), JSON.stringify({ name: id, members: [`${characterId}.png`], disabled_members: [], chats: [chatId], chat_id: chatId }));
        }
        const script = { ...helperScript, id: 'selection-button', enabled: true, data: {}, button: { enabled: true, buttons: [{ name: 'Run', visible: true }] }, content: `eventOnButton('Run', () => insertOrAssignVariables({ clicks: (getVariables({ type: 'script' }).clicks ?? 0) + 1 }, { type: 'script' }));` };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: original.body.revision, data: { script: { enabled: { global: true }, scripts: [script] } } })).status).toBe(200);
        try {
            const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision, [kind === 'group' ? 'groupId' : 'characterId']: characterId, chatId });
            expect(started.status).toBe(200);
            const binding = { executionId: started.body.executionId, instanceId: started.body.scripts[0].instanceId, selection: { kind, id: characterId, chatId } };
            const route = '/tavern-helper/runtime/scripts/' + encodeURIComponent(started.body.scripts[0].key) + '/buttons/Run';
            for (const selection of [null, [], {}, { kind }, { kind: 'other', id: characterId, chatId }, { ...binding.selection, extra: true }]) expect((await request(route, 'POST', { ...binding, selection })).status).toBe(400);
            for (const selection of [{ ...binding.selection, id: `${characterId}-other` }, { ...binding.selection, chatId: 'another-chat' }, { ...binding.selection, kind: kind === 'group' ? 'character' : 'group' }]) expect((await request(route, 'POST', { ...binding, selection })).status).toBe(409);
            expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data).toEqual({});
            expect((await request(route, 'POST', binding)).status).toBe(200);
            expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data).toEqual({ clicks: 1 });
        } finally {
            const current = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: current.body.revision })).status).toBe(200);
            const latest = await request('/tavern-helper?scope=global');
            expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: latest.body.revision, data: original.body.data })).status).toBe(200);
        }
    });

    test('stops a pending button event before later listeners after its inspected script is replaced', async () => {
        const original = await request('/tavern-helper?scope=global');
        const mode = await request('/tavern-helper/runtime');
        const waiting = { ...helperScript, id: 'button-gate', enabled: true, data: {}, content: `
            let release, entered;
            const gate = new Promise(resolve => { release = resolve; });
            const ready = new Promise(resolve => { entered = resolve; });
            eventOn('button-entered', () => ready);
            eventOn('button-release', () => release());
            const event = getAllEnabledScriptButtons()['button-target'][0].button_id;
            eventOn(event, async () => { entered(); await gate; });
            eventOn(event, () => insertOrAssignVariables({ crossedOwner: true }, { type: 'script' }));
        ` };
        const target = { ...helperScript, id: 'button-target', enabled: true, data: {}, button: { enabled: true, buttons: [{ name: 'Run', visible: true }] }, content: `eventOnButton('Run', () => insertOrAssignVariables({ clicked: true }, { type: 'script' }));` };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: original.body.revision, data: { script: { enabled: { global: true }, scripts: [waiting, target] } } })).status).toBe(200);
        let pending;
        try {
            const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision });
            expect(started.status).toBe(200);
            const owner = started.body.scripts.find(script => script.id === 'button-target');
            const scriptPath = '/tavern-helper/runtime/scripts/' + encodeURIComponent(owner.key);
            pending = request(scriptPath + '/buttons/Run', 'POST', { executionId: started.body.executionId, instanceId: owner.instanceId });
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'button-entered' })).status).toBe(200);
            expect((await request(scriptPath + '/reload', 'POST')).status).toBe(200);
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'button-release' })).status).toBe(200);
            expect((await pending).status).toBe(409);
            const saved = await request('/tavern-helper?scope=global');
            expect(saved.body.data.script.scripts.map(script => script.data)).toEqual([{}, {}]);
        } finally {
            if (pending) { await request('/tavern-helper/runtime/events', 'POST', { event: 'button-release' }); await pending; }
            const current = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: current.body.revision })).status).toBe(200);
            const latest = await request('/tavern-helper?scope=global');
            expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: latest.body.revision, data: original.body.data })).status).toBe(200);
        }
    });

    test('uses source extension variable paths, preserves literal keys and binds asynchronous updates to their original target', async () => {
        const settings = readSettings(directories);
        settings.extension_settings.native_variable_extension = {
            nested: { value: 1 }, redirect: { value: 3, added: true },
            records: [{ value: 2 }, { retained: true }],
            literal: { nested: true }, 'key.with.dot': { value: 4 },
            untouched: { keep: true },
        };
        settings.extension_settings['native_variable_extension.literal'] = { flat: true };
        writeSettings(directories, settings);
        const original = await request('/tavern-helper?scope=global');
        const pathScript = {
            ...helperScript, id: 'extension-path-script', enabled: true, data: {},
            content: `
                const option = extension_id => ({ type: 'extension', extension_id });
                const nested = option('native_variable_extension.nested');
                const detached = getVariables(nested); detached.value = 99;
                const unchangedRead = getVariables(nested);
                replaceVariables({ value: 3 }, nested);
                insertOrAssignVariables({ added: true }, nested);
                const pending = updateVariablesWith(async value => {
                    await Promise.resolve();
                    nested.extension_id = 'native_variable_extension.redirect';
                    return { ...value, asyncBound: true };
                }, nested);
                await pending;
                const arrayRead = getVariables(option('native_variable_extension.records[0]'));
                replaceVariables({ value: 5 }, option('native_variable_extension.records[0]'));
                const quotedRead = getVariables(option('native_variable_extension["key.with.dot"]'));
                replaceVariables({ changed: true }, option('native_variable_extension["key.with.dot"]'));
                const literalRead = getVariables(option('native_variable_extension.literal'));
                replaceVariables({ flat: 'updated' }, option('native_variable_extension.literal'));
                replaceVariables({ created: true }, option('native_variable_extension.created.deep'));
                let rejected = 0;
                for (const path of [
                    'native_variable_extension.__proto__.polluted',
                    'native_variable_extension["constructor"]["prototype"].polluted',
                    'native_variable_extension["prototype"].polluted'
                ]) {
                    try { getVariables(option(path)); }
                    catch (error) { if (!String(error).includes('extension_id')) throw error; rejected++; }
                    try { replaceVariables({ polluted: true }, option(path)); }
                    catch (error) { if (!String(error).includes('extension_id')) throw error; rejected++; }
                }
                replaceVariables({ unchangedRead, arrayRead, quotedRead, literalRead, rejected }, { type: 'script' });
            `,
        };
        expect((await request('/tavern-helper', 'PUT', {
            scope: 'global', expectedRevision: original.body.revision,
            data: { script: { enabled: { global: true }, scripts: [pathScript] } },
        })).status).toBe(200);
        const mode = await request('/tavern-helper/runtime');
        const started = await request('/tavern-helper/runtime/mode', 'PUT', {
            mode: 'native', expectedRevision: mode.body.revision,
        });
        try {
            expect(started.status).toBe(200);
            let saved;
            for (let attempt = 0; attempt < 100; attempt++) {
                saved = await request('/tavern-helper?scope=global');
                if (saved.body.data.script.scripts[0].data.rejected !== undefined) break;
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            expect(saved.body.data.script.scripts[0].data).toEqual({
                unchangedRead: { value: 1 }, arrayRead: { value: 2 },
                quotedRead: { value: 4 }, literalRead: { flat: true }, rejected: 6,
            });
            const persisted = readSettings(directories);
            expect(persisted.extension_settings.native_variable_extension).toEqual({
                nested: { value: 3, added: true, asyncBound: true },
                redirect: { value: 3, added: true },
                records: [{ value: 5 }, { retained: true }],
                literal: { nested: true }, 'key.with.dot': { changed: true },
                created: { deep: { created: true } }, untouched: { keep: true },
            });
            expect(persisted.extension_settings['native_variable_extension.literal']).toEqual({ flat: 'updated' });
            expect(persisted.oai_settings).toEqual(settings.oai_settings);
            expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
        } finally {
            const currentMode = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', {
                mode: 'legacy', expectedRevision: currentMode.body.revision,
            })).status).toBe(200);
            const latest = await request('/tavern-helper?scope=global');
            expect((await request('/tavern-helper', 'PUT', {
                scope: 'global', expectedRevision: latest.body.revision, data: original.body.data,
            })).status).toBe(200);
            const restored = readSettings(directories);
            delete restored.extension_settings.native_variable_extension;
            delete restored.extension_settings['native_variable_extension.literal'];
            writeSettings(directories, restored);
        }
    });

    test('shares central globals only through bound live getters, including literal paths and reloaded owners', async () => {
        const original = await request('/tavern-helper?scope=global');
        const consumer = id => ({ ...helperScript, id, enabled: true, data: {}, content: `
            const runs = Number(getVariables({ type: 'script' }).runs ?? 0) + 1;
            await waitGlobalInitialized('SharedRoot');
            await waitGlobalInitialized('branches.item');
            const snapshots = [];
            const publish = () => {
                const descriptor = Object.getOwnPropertyDescriptor(window, 'branches.item');
                snapshots.push({ version: SharedRoot.version, counter: SharedRoot.counter,
                    identity: SharedRoot.self() === SharedRoot, nestedVersion: window['branches.item'].version,
                    literalGetter: typeof descriptor.get === 'function', configurable: descriptor.configurable,
                    enumerable: descriptor.enumerable, nestedRootAbsent: typeof window.branches === 'undefined' });
                replaceVariables({ runs, snapshots }, { type: 'script' });
            };
            eventOn('shared-global-snapshot', publish);
            if (getScriptId() === 'early-global-consumer') eventOn('shared-global-mutate', () => { SharedRoot.counter++; });
            publish();
        ` });
        const provider = { ...helperScript, id: 'global-provider', enabled: true, data: {}, content: `
            const runs = Number(getVariables({ type: 'script' }).runs ?? 0) + 1;
            let current;
            const publish = version => {
                current = { version, counter: 0, self: () => current };
                initializeGlobal('SharedRoot', current);
                TavernHelper.initializeGlobal('branches', { item: { version } });
            };
            publish(runs * 10);
            replaceVariables({ runs }, { type: 'script' });
            eventOn('shared-global-reinitialize', () => publish(current.version + 1));
            eventOn('shared-global-provider-read', () => insertOrAssignVariables({ counter: current.counter }, { type: 'script' }));
        ` };
        const publicConsumer = { ...helperScript, id: 'public-global-consumer', enabled: true, data: {}, content: `
            const result = await TavernHelper.waitGlobalInitialized('SharedRoot');
            const unsafe = ['__proto__.polluted', 'shared["constructor"]["prototype"].polluted', 'shared.prototype.polluted',
                'window', 'globalThis', 'TavernHelper.waitGlobalInitialized', '_.set', 'Object.keys', 'console.log', 'setTimeout'];
            const rejected = [];
            for (const path of unsafe) {
                for (const [name, operation] of Object.entries({ initialize: () => initializeGlobal(path, {}),
                    publicWait: () => TavernHelper.waitGlobalInitialized(path), boundWait: () => waitGlobalInitialized(path) })) {
                    try { await operation(); } catch { rejected.push(name + ':' + path); }
                }
            }
            const publish = () => replaceVariables({ exposed: Object.hasOwn(window, 'SharedRoot'),
                resolvedVoid: result === undefined, rejected, runtimeIntact: typeof setTimeout === 'function' && typeof _.set === 'function' }, { type: 'script' });
            eventOn('shared-global-snapshot', publish);
            publish();
        ` };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: original.body.revision,
            data: { script: { enabled: { global: true }, scripts: [consumer('early-global-consumer'), provider, publicConsumer, consumer('late-global-consumer')] } },
        })).status).toBe(200);
        const mode = await request('/tavern-helper/runtime');
        const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision });
        const saved = async () => (await request('/tavern-helper?scope=global')).body.data.script.scripts;
        const emit = async event => expect((await request('/tavern-helper/runtime/events', 'POST', { event, args: [] })).body.emitted).toBe(true);
        const snapshot = (version, counter = 0) => ({ version, counter, identity: true, nestedVersion: version,
            literalGetter: true, configurable: true, enumerable: false, nestedRootAbsent: true });
        try {
            expect(started.status).toBe(200);
            let scripts;
            for (let attempt = 0; attempt < 100; attempt++) {
                scripts = await saved();
                if (scripts.every(script => Object.keys(script.data).length)) break;
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            expect(scripts[0].data).toEqual({ runs: 1, snapshots: [snapshot(10)] });
            expect(scripts[3].data).toEqual({ runs: 1, snapshots: [snapshot(10)] });
            const unsafe = ['__proto__.polluted', 'shared["constructor"]["prototype"].polluted', 'shared.prototype.polluted',
                'window', 'globalThis', 'TavernHelper.waitGlobalInitialized', '_.set', 'Object.keys', 'console.log', 'setTimeout'];
            expect(scripts[2].data).toEqual({ exposed: false, resolvedVoid: true, runtimeIntact: true,
                rejected: unsafe.flatMap(path => ['initialize', 'publicWait', 'boundWait'].map(operation => operation + ':' + path)) });
            await emit('shared-global-mutate');
            await emit('shared-global-provider-read');
            await emit('shared-global-snapshot');
            scripts = await saved();
            expect(scripts[1].data.counter).toBe(1);
            expect(scripts[3].data.snapshots).toEqual([snapshot(10), snapshot(10, 1)]);
            await emit('shared-global-reinitialize');
            await emit('shared-global-snapshot');
            scripts = await saved();
            expect(scripts[0].data.snapshots).toEqual([snapshot(10), snapshot(10, 1), snapshot(11)]);
            expect(scripts[2].data.exposed).toBe(false);
            const reload = async id => expect((await request('/tavern-helper/runtime/scripts/' + encodeURIComponent(started.body.scripts.find(script => script.id === id).key) + '/reload', 'POST')).status).toBe(200);
            await reload('late-global-consumer');
            for (let attempt = 0; attempt < 100; attempt++) {
                scripts = await saved();
                if (scripts[3].data.runs === 2) break;
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            expect(scripts[3].data).toEqual({ runs: 2, snapshots: [snapshot(11)] });
            await reload('global-provider');
            await emit('shared-global-snapshot');
            scripts = await saved();
            expect(scripts[0].data.snapshots.at(-1)).toEqual(snapshot(20));
            expect(scripts[3].data.snapshots).toEqual([snapshot(11), snapshot(20)]);
            expect(scripts[1].data.runs).toBe(2);
            expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
        } finally {
            const currentMode = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: currentMode.body.revision })).status).toBe(200);
            const latest = await request('/tavern-helper?scope=global');
            expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: latest.body.revision, data: original.body.data })).status).toBe(200);
        }
    });

    test('bounds Mvu data waits to source swipe windows and deadlines and cancels waits when their owner reloads or stops', async () => {
        const original = await request('/tavern-helper?scope=global');
        const characterId = 'global-mvu-character', chatId = 'global-mvu-chat';
        expect((await request('/characters', 'POST', { characterId, card })).status).toBe(201);
        const file = path.join(directories.chats, characterId, chatId + '.jsonl');
        const messages = Array.from({ length: 13 }, (_, index) => ({ mes: String(index), is_user: false, swipe_id: 0, variables: [{}] }));
        messages[1].variables[0].stat_data = { outsideWindow: true };
        messages[12].swipe_id = 1;
        messages[12].variables = [{ stat_data: { wrongSwipe: true } }, {}];
        const write = () => writeChat(file, [{ chat_metadata: {} }, ...messages]);
        write();
        const provider = { ...helperScript, id: 'mvu-global-provider', enabled: true, data: {}, content: `
            const audit = { entries: [], probes: [] };
            initializeGlobal('WaitAudit', audit);
            initializeGlobal('Mvu', { version: 1 });
            eventOn('mvu-audit', () => replaceVariables({ entries: audit.entries, probes: audit.probes.map(probe => probe()) }, { type: 'script' }));
            eventOn('mvu-late-global', () => {
                initializeGlobal('LateBound', { ready: true });
                TavernHelper.initializeGlobal('LatePublic', { ready: true });
            });
        ` };
        const waiter = { ...helperScript, id: 'mvu-global-waiter', enabled: true, data: {}, content: `
            const runs = Number(getVariables({ type: 'script' }).runs ?? 0) + 1;
            replaceVariables({ runs }, { type: 'script' });
            await waitGlobalInitialized('WaitAudit');
            const audit = WaitAudit;
            const mvuPredefined = typeof window.Mvu !== 'undefined';
            window.Mvu = { version: -1 };
            const ignoredAssignment = window.Mvu.version === 1;
            audit.probes.push(() => ({ runs, bound: Object.hasOwn(window, 'LateBound'), publicBound: Object.hasOwn(window, 'LatePublic'), mvuPredefined, ignoredAssignment }));
            const record = (label, promise) => {
                void promise.then(() => audit.entries.push({ runs, label, state: 'resolved' }),
                    error => audit.entries.push({ runs, label, state: 'rejected', stopped: String(error).includes('stopped') }));
            };
            eventOn('mvu-probe', label => { record(label, waitGlobalInitialized('Mvu')); });
            eventOn('mvu-public-probe', () => { record('public', TavernHelper.waitGlobalInitialized('Mvu')); });
            eventOn('mvu-missing-probe', () => {
                record('missing-bound', waitGlobalInitialized('LateBound'));
                record('missing-public', TavernHelper.waitGlobalInitialized('LatePublic'));
            });
        ` };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: original.body.revision,
            data: { script: { enabled: { global: true }, scripts: [provider, waiter] } },
        })).status).toBe(200);
        const session = createSession({ user: { profile: { ...DEFAULT_USER, handle: 'tavern-helper-test' }, directories } });
        const runtime = getTavernHelperRuntime(session);
        const mode = runtime.getStatus(session);
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'performance'] });
        const baselineTimers = jest.getTimerCount();
        const emit = (event, ...args) => runtime.emit(event, args);
        const audit = async () => {
            await emit('mvu-audit');
            return readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data;
        };
        try {
            const started = await runtime.setMode(session, 'native', mode.revision, { characterId, chatId });
            const waiterKey = started.scripts.find(script => script.id === waiter.id).key;
            await emit('mvu-probe', 'first-arrival');
            await emit('mvu-public-probe');
            await jest.advanceTimersByTimeAsync(100);
            expect((await audit()).entries).toEqual([{ runs: 1, label: 'public', state: 'resolved' }]);
            messages[0].variables[0].stat_data = null;
            write();
            await jest.advanceTimersByTimeAsync(50);
            expect((await audit()).entries.at(-1)).toEqual({ runs: 1, label: 'first-arrival', state: 'resolved' });
            delete messages[0].variables[0].stat_data;
            messages[12].variables[1].stat_data = {};
            write();
            await emit('mvu-probe', 'current-swipe');
            expect((await audit()).entries.at(-1)).toEqual({ runs: 1, label: 'current-swipe', state: 'resolved' });
            delete messages[12].variables[1].stat_data;
            messages[3].variables[0].stat_data = {};
            write();
            await emit('mvu-probe', 'last-ten-boundary');
            expect((await audit()).entries.at(-1)).toEqual({ runs: 1, label: 'last-ten-boundary', state: 'resolved' });
            delete messages[3].variables[0].stat_data;
            write();
            await emit('mvu-probe', 'timeout');
            await jest.advanceTimersByTimeAsync(4999);
            expect((await audit()).entries.map(entry => entry.label)).not.toContain('timeout');
            await jest.advanceTimersByTimeAsync(1);
            expect((await audit()).entries.at(-1)).toEqual({ runs: 1, label: 'timeout', state: 'resolved' });
            expect(jest.getTimerCount()).toBe(baselineTimers);
            await emit('mvu-probe', 'reloaded');
            await emit('mvu-missing-probe');
            await runtime.restartScript(session, waiterKey);
            let observed = await audit();
            expect(observed.entries.slice(-3)).toEqual(expect.arrayContaining([
                { runs: 1, label: 'reloaded', state: 'rejected', stopped: true },
                { runs: 1, label: 'missing-bound', state: 'rejected', stopped: true },
                { runs: 1, label: 'missing-public', state: 'rejected', stopped: true },
            ]));
            expect(jest.getTimerCount()).toBe(baselineTimers);
            await emit('mvu-missing-probe');
            await emit('mvu-late-global');
            observed = await audit();
            expect(observed.probes).toEqual([
                { runs: 1, bound: false, publicBound: false, mvuPredefined: true, ignoredAssignment: true },
                { runs: 2, bound: true, publicBound: false, mvuPredefined: true, ignoredAssignment: true },
            ]);
            expect(observed.entries.slice(-2)).toEqual(expect.arrayContaining([
                { runs: 2, label: 'missing-bound', state: 'resolved' },
                { runs: 2, label: 'missing-public', state: 'resolved' },
            ]));
            // Corrupt, headerless and oversized files cannot masquerade as Mvu readiness.
            const validData = JSON.stringify({ mes: 'Data after invalid row', variables: [{ stat_data: {} }] });
            const invalidFiles = [
                Buffer.from('{"chat_metadata":{}}\n{invalid}\n' + validData + '\n'),
                Buffer.concat([Buffer.from('{"chat_metadata":{}}\n'), Buffer.from([0xff]), Buffer.from('\n' + validData + '\n')]),
                Buffer.from(validData + '\n'),
            ];
            for (let index = 0; index < invalidFiles.length; index++) {
                fs.writeFileSync(file, invalidFiles[index]);
                await emit('mvu-probe', 'invalid-storage-' + index);
                expect((await audit()).entries.at(-1)).toEqual({ runs: 2, label: 'invalid-storage-' + index, state: 'rejected', stopped: false });
                expect(jest.getTimerCount()).toBe(baselineTimers);
            }
            fs.writeFileSync(file, '');
            fs.truncateSync(file, 8 * 1024 * 1024 + 1);
            await emit('mvu-probe', 'oversized-storage');
            expect((await audit()).entries.at(-1)).toEqual({ runs: 2, label: 'oversized-storage', state: 'rejected', stopped: false });
            expect(jest.getTimerCount()).toBe(baselineTimers);
            // Empty transcripts and no selected chat both keep the finite loading safeguard.
            messages.length = 0;
            write();
            await emit('mvu-probe', 'empty-chat');
            await jest.advanceTimersByTimeAsync(5000);
            expect((await audit()).entries.at(-1)).toEqual({ runs: 2, label: 'empty-chat', state: 'resolved' });
            await runtime.start(session, {});
            await emit('mvu-probe', 'no-selection');
            await jest.advanceTimersByTimeAsync(5000);
            expect((await audit()).entries).toEqual([{ runs: 3, label: 'no-selection', state: 'resolved' }]);
            await emit('mvu-probe', 'stopped');
            await runtime.stop();
            expect(jest.getTimerCount()).toBe(baselineTimers);
            await jest.advanceTimersByTimeAsync(6000);
            expect(runtime.getStatus(session).active).toBe(false);
            expect(jest.getTimerCount()).toBe(baselineTimers);
        } finally {
            await runtime.stop();
            jest.useRealTimers();
            const currentMode = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: currentMode.body.revision })).status).toBe(200);
            const latest = await request('/tavern-helper?scope=global');
            expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: latest.body.revision, data: original.body.data })).status).toBe(200);
        }
    });

    test('replays initialized events to late listeners and reloaded scripts without duplicating full-start callbacks', async () => {
        const original = await request('/tavern-helper?scope=global');
        const readyScript = { ...helperScript, id: 'ready-replay-script', enabled: true, data: {}, content: `
            const runs = Number(getVariables({ type: 'script' }).runs ?? 0) + 1;
            let initialized = 0, ready = 0, ordinary = 0, cachedInit = null;
            const calls = [], initializedArgs = [];
            const publish = () => replaceVariables({ runs, initialized, ready, ordinary, cachedInit, calls: [...calls], initializedArgs: [...initializedArgs] }, { type: 'script' });
            eventOn(tavern_events.APP_INITIALIZED, () => { initialized++; publish(); });
            eventOn(tavern_events.APP_READY, () => { ready++; publish(); });
            eventOn('install-ready-probe', () => {
                eventOn(tavern_events.APP_READY, () => { calls.push('normal'); publish(); });
                eventMakeFirst(tavern_events.APP_READY, () => { calls.push('first'); publish(); });
                eventMakeLast(tavern_events.APP_READY, () => { calls.push('last'); publish(); });
                eventOnce(tavern_events.APP_READY, () => { calls.push('once'); publish(); });
                eventOnce(tavern_events.APP_INITIALIZED, (...args) => { initializedArgs.push(args); publish(); });
                eventOn('ordinary-ready-probe', () => { ordinary++; publish(); });
            });
            eventOn('synchronous-ready-probe', () => {
                eventEmitAndWait(tavern_events.APP_INITIALIZED, 'synchronous');
                eventOnce(tavern_events.APP_INITIALIZED, value => { cachedInit = value; publish(); });
            });
        ` };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: original.body.revision, data: { script: { enabled: { global: true }, scripts: [readyScript] } } })).status).toBe(200);
        const mode = await request('/tavern-helper/runtime');
        const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision });
        const saved = async () => (await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data;
        const emit = async event => expect((await request('/tavern-helper/runtime/events', 'POST', { event, args: [] })).body.emitted).toBe(true);
        try {
            expect(started.status).toBe(200);
            expect(await saved()).toEqual({ runs: 1, initialized: 1, ready: 1, ordinary: 0, cachedInit: null, calls: [], initializedArgs: [] });
            await emit('ordinary-ready-probe');
            await emit('install-ready-probe');
            expect(await saved()).toMatchObject({ runs: 1, initialized: 1, ready: 1, ordinary: 0, calls: ['normal', 'first', 'last', 'once'], initializedArgs: [[]] });
            await emit('app_ready');
            await emit('ordinary-ready-probe');
            expect(await saved()).toMatchObject({ ready: 2, ordinary: 1, calls: ['normal', 'first', 'last', 'once', 'first', 'normal', 'last'], initializedArgs: [[]] });
            await emit('synchronous-ready-probe');
            expect(await saved()).toMatchObject({ initialized: 2, cachedInit: 'synchronous' });
            expect((await request('/tavern-helper/runtime/scripts/' + encodeURIComponent(started.body.scripts[0].key) + '/reload', 'POST')).status).toBe(200);
            expect(await saved()).toEqual({ runs: 2, initialized: 1, ready: 1, ordinary: 0, cachedInit: null, calls: [], initializedArgs: [] });
            await emit('ordinary-ready-probe');
            expect(await saved()).toMatchObject({ runs: 2, ordinary: 0 });
            expect((await request('/tavern-helper/runtime/stop', 'POST')).status).toBe(200);
            expect((await request('/tavern-helper/runtime/start', 'POST', {})).status).toBe(200);
            expect(await saved()).toEqual({ runs: 3, initialized: 1, ready: 1, ordinary: 0, cachedInit: null, calls: [], initializedArgs: [] });
        } finally {
            const currentMode = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: currentMode.body.revision })).status).toBe(200);
            const latest = await request('/tavern-helper?scope=global');
            expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: latest.body.revision, data: original.body.data })).status).toBe(200);
        }
    });

    test('preserves duplicate event positions and the first registration wrapper when mixing normal and once subscriptions', async () => {
        const original = await request('/tavern-helper?scope=global');
        const duplicateScript = { ...helperScript, id: 'duplicate-event-script', enabled: true, data: {}, content: `
            const order = [], snapshots = [];
            const duplicate = () => order.push('duplicate');
            eventOn('duplicate-order-probe', () => order.push('first'));
            eventOn('duplicate-order-probe', duplicate);
            eventOn('duplicate-order-probe', duplicate);
            eventOn('duplicate-order-probe', () => order.push('last'));
            eventMakeFirst('duplicate-order-probe', duplicate);
            await eventEmit('duplicate-order-probe'); snapshots.push([...order]); order.length = 0;
            eventMakeLast('duplicate-order-probe', duplicate);
            await eventEmit('duplicate-order-probe'); snapshots.push([...order]); order.length = 0;
            eventRemoveListener('duplicate-order-probe', duplicate);
            await eventEmit('duplicate-order-probe'); snapshots.push([...order]); order.length = 0;
            eventClearEvent('duplicate-order-probe');
            await eventEmit('duplicate-order-probe'); snapshots.push([...order]);
            let normalFirst = 0, onceFirst = 0, recoveredThrow = 0;
            const normal = () => { normalFirst++; };
            eventOn('normal-first-probe', normal); eventOnce('normal-first-probe', normal);
            await eventEmit('normal-first-probe'); await eventEmit('normal-first-probe');
            const once = () => { onceFirst++; };
            eventOnce('once-first-probe', once); eventOn('once-first-probe', once);
            await eventEmit('once-first-probe'); await eventEmit('once-first-probe');
            const invalidIds = [];
            const invalidOnce = id => invalidIds.push(id);
            eventOnce(tavern_events.MESSAGE_UPDATED, invalidOnce);
            await eventEmit(tavern_events.MESSAGE_UPDATED, 'invalid');
            eventOn(tavern_events.MESSAGE_UPDATED, invalidOnce);
            await eventEmit(tavern_events.MESSAGE_UPDATED, '5extension');
            await eventEmit(tavern_events.MESSAGE_UPDATED, '6extension');
            const throwsFirst = () => { if (++recoveredThrow === 1) throw Error('once-sync-wrapper-probe'); };
            eventOnce('throw-first-probe', throwsFirst); await eventEmit('throw-first-probe');
            eventOn('throw-first-probe', throwsFirst);
            await eventEmit('throw-first-probe'); await eventEmit('throw-first-probe');
            replaceVariables({ snapshots, normalFirst, onceFirst, invalidIds, recoveredThrow }, { type: 'script' });
        ` };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: original.body.revision, data: { script: { enabled: { global: true }, scripts: [duplicateScript] } } })).status).toBe(200);
        const mode = await request('/tavern-helper/runtime');
        const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision });
        try {
            expect(started.status).toBe(200);
            let saved;
            for (let attempt = 0; attempt < 100; attempt++) {
                saved = await request('/tavern-helper?scope=global');
                if (saved.body.data.script.scripts[0].data.snapshots) break;
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            expect(saved.body.data.script.scripts[0].data).toEqual({
                snapshots: [['duplicate', 'first', 'duplicate', 'last'], ['first', 'duplicate', 'last', 'duplicate'], ['first', 'last'], []],
                normalFirst: 3, onceFirst: 1, invalidIds: [5], recoveredThrow: 2,
            });
            const observed = await request('/tavern-helper/runtime');
            expect(observed.body.diagnostics.filter(entry => entry.message.includes('once-sync-wrapper-probe'))).toHaveLength(1);
        } finally {
            const currentMode = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: currentMode.body.revision })).status).toBe(200);
            const latest = await request('/tavern-helper?scope=global');
            expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: latest.body.revision, data: original.body.data })).status).toBe(200);
        }
    });

    test('supports the source EventEmitter off alias in the native context', async () => {
        const original = await request('/tavern-helper?scope=global');
        const script = { ...helperScript, id: 'event-off-script', enabled: true, data: {}, content: `
            let calls = 0;
            const listener = () => { calls++; };
            eventSource.on('event-source-off-probe', listener);
            eventSource.off('event-source-off-probe', listener);
            await eventEmit('event-source-off-probe');
            replaceVariables({ calls }, { type: 'script' });
        ` };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: original.body.revision, data: { script: { enabled: { global: true }, scripts: [script] } } })).status).toBe(200);
        const mode = await request('/tavern-helper/runtime');
        const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision });
        try {
            expect(started.status).toBe(200);
            let saved;
            for (let attempt = 0; attempt < 100; attempt++) {
                saved = await request('/tavern-helper?scope=global');
                if (saved.body.data.script.scripts[0].data.calls !== undefined) break;
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            expect(saved.body.data.script.scripts[0].data.calls).toBe(0);
        } finally {
            const currentMode = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: currentMode.body.revision })).status).toBe(200);
            const latest = await request('/tavern-helper?scope=global');
            expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: latest.body.revision, data: original.body.data })).status).toBe(200);
        }
    });
    test('does not await asynchronous once listeners, preserves ordinary listener ordering and reports rejection once', async () => {
        const original = await request('/tavern-helper?scope=global');
        const onceScript = { ...helperScript, id: 'once-order-script', enabled: true, data: {}, content: `
            const order = [];
            let release;
            eventOnce('once-order-probe', async () => {
                order.push('once:start');
                await new Promise(resolve => { release = resolve; });
                order.push('once:end');
            });
            eventOn('once-order-probe', async () => {
                order.push('normal:start');
                await Promise.resolve();
                order.push('normal:end');
            });
            await eventEmit('once-order-probe');
            order.push('emitted');
            release();
            await eventEmit('once-order-probe');
            let afterError = 0;
            eventOnce('once-error-probe', async () => { throw Error('once-async-rejection-probe'); });
            eventOn('once-error-probe', () => { afterError++; });
            await eventEmit('once-error-probe');
            await eventEmit('once-error-probe');
            let onceMessageCalls = 0, onceSynchronousCalls = 0;
            const messageIds = [], synchronousIds = [];
            eventOnce(tavern_events.MESSAGE_SENT, () => { onceMessageCalls++; });
            eventOn(tavern_events.MESSAGE_SENT, id => messageIds.push(id));
            await eventEmit(tavern_events.MESSAGE_SENT, 'invalid');
            await eventEmit(tavern_events.MESSAGE_SENT, '12extension');
            await eventEmit(tavern_events.MESSAGE_SENT, '13extension');
            eventOnce(tavern_events.MESSAGE_EDITED, () => { onceSynchronousCalls++; });
            eventOn(tavern_events.MESSAGE_EDITED, id => synchronousIds.push(id));
            eventEmitAndWait(tavern_events.MESSAGE_EDITED, 'invalid');
            eventEmitAndWait(tavern_events.MESSAGE_EDITED, '14extension');
            let sourceOnceCalls = 0;
            const sourceOnceListener = () => { sourceOnceCalls++; };
            eventSource.once('source-once-remove-probe', sourceOnceListener);
            eventSource.removeListener('source-once-remove-probe', sourceOnceListener);
            await eventEmit('source-once-remove-probe');
            replaceVariables({ order, afterError, onceMessageCalls, onceSynchronousCalls, messageIds, synchronousIds, sourceOnceCalls }, { type: 'script' });
        ` };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: original.body.revision, data: { script: { enabled: { global: true }, scripts: [onceScript] } } })).status).toBe(200);
        const mode = await request('/tavern-helper/runtime');
        const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision });
        try {
            expect(started.status).toBe(200);
            let saved;
            for (let attempt = 0; attempt < 100; attempt++) {
                saved = await request('/tavern-helper?scope=global');
                if (saved.body.data.script.scripts[0].data.order) break;
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            const { order, afterError } = saved.body.data.script.scripts[0].data;
            expect(order.filter(value => value === 'once:start')).toEqual(['once:start']);
            expect(order.filter(value => value === 'once:end')).toEqual(['once:end']);
            expect(order.indexOf('emitted')).toBeLessThan(order.indexOf('once:end'));
            expect(order.slice(0, 4)).toEqual(['once:start', 'normal:start', 'normal:end', 'emitted']);
            expect(order.filter(value => value === 'normal:end')).toHaveLength(2);
            expect(afterError).toBe(2);
            expect(saved.body.data.script.scripts[0].data).toMatchObject({ onceMessageCalls: 0, onceSynchronousCalls: 0, messageIds: [12, 13], synchronousIds: [14], sourceOnceCalls: 0 });
            const observed = await request('/tavern-helper/runtime');
            expect(observed.body.diagnostics.filter(entry => entry.message.includes('once-async-rejection-probe'))).toHaveLength(1);
        } finally {
            const currentMode = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: currentMode.body.revision })).status).toBe(200);
            const latest = await request('/tavern-helper?scope=global');
            expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: latest.body.revision, data: original.body.data })).status).toBe(200);
        }
    });

    test('source error wrappers retain thenable chain results and report callable rejections without swallowing errors', async () => {
        const original = await request('/tavern-helper?scope=global');
        const probe = { ...helperScript, id: 'error-wrapper-script', enabled: true, data: {}, content: `
            eventOn('error-wrapper-probe', async () => {
                const results = {};
                for (const [name, wrap] of [['public', TavernHelper.errorCatched], ['bound', TavernHelper._bind._errorCatched]]) {
                    const observed = { sync: wrap((left, right) => left + right)(2, 3) };
                    const plain = () => 'plain';
                    observed.plain = wrap(() => plain)() === plain;
                    const chain = { done: () => name };
                    const argumentsSeen = [];
                    const then = (fulfilled, rejected) => { argumentsSeen.push([typeof fulfilled, typeof rejected]); return chain; };
                    const object = { then };
                    const callable = Object.assign(() => {}, { then });
                    observed.object = wrap(() => object)() === chain;
                    observed.callable = wrap(() => callable)() === chain;
                    observed.argumentsSeen = argumentsSeen;
                    observed.promise = await wrap(() => Promise.resolve('fulfilled'))();
                    observed.errors = [];
                    for (const kind of ['sync', 'promise', 'object', 'callable']) {
                        const failure = Error(name + '-wrapper-' + kind);
                        const rejected = (_fulfilled, onRejected) => Promise.reject(failure).then(undefined, onRejected);
                        const callback = () => {
                            if (kind === 'sync') throw failure;
                            if (kind === 'promise') return Promise.reject(failure);
                            return kind === 'object' ? { then: rejected } : Object.assign(() => {}, { then: rejected });
                        };
                        try { await wrap(callback)(); observed.errors.push(false); }
                        catch (error) { observed.errors.push(error === failure); }
                    }
                    results[name] = observed;
                }
                replaceVariables(results, { type: 'script' });
            });
        ` };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: original.body.revision, data: { script: { enabled: { global: true }, scripts: [probe] } } })).status).toBe(200);
        const mode = await request('/tavern-helper/runtime');
        const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision });
        try {
            expect(started.status).toBe(200);
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'error-wrapper-probe', args: [] })).body.emitted).toBe(true);
            const saved = await request('/tavern-helper?scope=global');
            const expected = { sync: 5, plain: true, object: true, callable: true, argumentsSeen: [['undefined', 'function'], ['undefined', 'function']], promise: 'fulfilled', errors: [true, true, true, true] };
            expect(saved.body.data.script.scripts[0].data).toEqual({ public: expected, bound: expected });
            const observed = await request('/tavern-helper/runtime');
            for (const name of ['public', 'bound']) for (const kind of ['sync', 'promise', 'object', 'callable']) {
                expect(observed.body.diagnostics.filter(entry => entry.message.includes(name + '-wrapper-' + kind))).toHaveLength(1);
            }
            const logs = (await request('/tavern-helper/runtime/scripts/' + encodeURIComponent('global:global:error-wrapper-script') + '/logs')).body.logs;
            expect(logs.map(entry => entry.message.split('\n')[0])).toEqual(['sync', 'promise', 'object', 'callable'].map(kind => 'Error: bound-wrapper-' + kind));
            expect(logs[0].message).toContain('tavern-helper:global:global:error-wrapper-script:');
            expect(logs[0].message).not.toMatch(/file:|node:|tavern-helper-runtime\.js/);
        } finally {
            const currentMode = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: currentMode.body.revision })).status).toBe(200);
            const latest = await request('/tavern-helper?scope=global');
            expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: latest.body.revision, data: original.body.data })).status).toBe(200);
        }
    });

    test('keeps explicit cross-script variable writes separate from current bindings and fences a replaced target', async () => {
        const original = await request('/tavern-helper?scope=global');
        const caller = { ...helperScript, id: 'variable-caller', enabled: true, data: { caller: 'original' }, content: `
            let pending, release;
            eventOn('script-target-probe', async () => {
                const option = { type: 'script', script_id: 'variable-target' };
                const detached = TavernHelper.getVariables(option);
                detached.value = 'detached mutation';
                const before = TavernHelper.getVariables(option);
                const replaceWasVoid = TavernHelper.replaceVariables({ value: 'written' }, option) === undefined;
                TavernHelper.insertOrAssignVariables({ added: true }, option);
                TavernHelper.insertVariables({ value: 'ignored', other: true }, option);
                await TavernHelper.updateVariablesWith(value => ({ ...value, updated: true }), option);
                const deleted = TavernHelper.deleteVariable('added', option);
                TavernHelper.replaceVariables({ forbidden: true }, { type: 'script', script_id: 'missing-target' });
                TavernHelper.replaceVariables({ forbidden: true }, { type: 'script', script_id: 'disabled-target' });
                let missingRead = false, missingWrite = false;
                try { TavernHelper.getVariables({ type: 'script' }); } catch { missingRead = true; }
                try { TavernHelper.replaceVariables({ forbidden: true }, { type: 'script' }); } catch { missingWrite = true; }
                const callerBeforeBound = getVariables({ type: 'script' });
                replaceVariables({ bound: 'caller' }, option);
                insertOrAssignVariables({ before, replaceWasVoid, deleted, missingRead, missingWrite, callerBeforeBound,
                    missing: TavernHelper.getVariables({ type: 'script', script_id: 'missing-target' }) }, { type: 'script' });
            });
            eventOn('script-target-update-begin', () => {
                pending = TavernHelper.updateVariablesWith(async value => {
                    await new Promise(resolve => { release = resolve; });
                    return { ...value, late: true };
                }, { type: 'script', script_id: 'variable-target' });
                void pending.catch(() => {});
            });
            eventOn('script-target-update-release', async () => {
                release();
                try { await pending; } catch { insertOrAssignVariables({ lateRejected: true }, { type: 'script' }); }
            });
        ` };
        const target = { ...helperScript, id: 'variable-target', enabled: true, data: { value: 'initial' }, content: '' };
        const disabled = { ...helperScript, id: 'disabled-target', enabled: false, data: { disabled: 'kept' }, content: '' };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: original.body.revision, data: { script: { enabled: { global: true }, scripts: [caller, target, disabled] } } })).status).toBe(200);
        const mode = await request('/tavern-helper/runtime');
        const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision });
        const emit = event => request('/tavern-helper/runtime/events', 'POST', { event });
        try {
            expect(started.status).toBe(200);
            expect((await emit('script-target-probe')).status).toBe(200);
            const inspected = await request('/tavern-helper?scope=global');
            const data = inspected.body.data.script.scripts.map(item => item.data);
            expect(data[0]).toEqual({ bound: 'caller', before: { value: 'initial' }, replaceWasVoid: true,
                deleted: { variables: { value: 'written', other: true, updated: true }, delete_occurred: true },
                missingRead: true, missingWrite: true, callerBeforeBound: { caller: 'original' }, missing: {} });
            expect(data[1]).toEqual({ value: 'written', other: true, updated: true });
            expect(data[2]).toEqual({ disabled: 'kept' });
            expect((await emit('script-target-update-begin')).status).toBe(200);
            expect((await request('/tavern-helper/runtime/scripts/' + encodeURIComponent('global:global:variable-target') + '/reload', 'POST')).status).toBe(200);
            expect((await emit('script-target-update-release')).status).toBe(200);
            const after = await request('/tavern-helper?scope=global');
            expect(after.body.data.script.scripts[0].data).toEqual({ ...data[0], lateRejected: true });
            expect(after.body.data.script.scripts[1].data).toEqual(data[1]);
            expect(after.body.data.script.scripts[2].data).toEqual(data[2]);
            expect((await request('/tavern-helper/runtime')).body.diagnostics).toEqual([]);
        } finally {
            const currentMode = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: currentMode.body.revision })).status).toBe(200);
            const latest = await request('/tavern-helper?scope=global');
            expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: latest.body.revision, data: original.body.data })).status).toBe(200);
        }
    });

    test.each([[undefined, 1], ['latest', 1], ['latest', '1']])('matches source latest message variable reads and writes for %s with swipe %j', async (messageId, swipeId) => {
        const characterId = `message-variable-${messageId ?? 'implicit'}-${typeof swipeId}`, chatId = 'message-variables';
        expect((await request('/characters', 'POST', { characterId, card })).status).toBe(201);
        fs.mkdirSync(path.join(directories.chats, characterId), { recursive: true });
        const file = path.join(directories.chats, characterId, `${chatId}.jsonl`);
        const slots = value => {
            const data = [{ value: `other ${value} swipe` }, { value }];
            return typeof swipeId === 'string' ? { ...data } : data;
        };
        const visible = { name: 'Visible', is_user: false, mes: 'Visible message', swipe_id: swipeId, swipes: ['Other', 'Visible message'], variables: slots('visible') };
        const hidden = { name: 'System', is_system: true, mes: 'Hidden message', swipe_id: swipeId, swipes: ['Other hidden', 'Hidden message'], variables: slots('hidden'), extra: { keep: true } };
        writeChat(file, [{ chat_metadata: {} }, visible, hidden]);
        const current = await request('/tavern-helper?scope=global');
        const script = { ...helperScript, id: 'message-variable-script', enabled: true, data: {}, content: `
            eventOn('message-variable-probe', async option => {
                const before = getVariables(option);
                const replacementWasUndefined = replaceVariables({ saved: true }, option) === undefined;
                const written = getVariables({ type: 'message', message_id: -1 });
                let returned;
                const updated = await updateVariablesWith(value => (returned = { ...value, updated: true }), option);
                const updaterIdentity = updated === returned;
                const scriptOption = { type: 'script' };
                replaceVariables({ count: 1, nested: { first: true }, values: [1, 2] }, scriptOption);
                const assigned = insertOrAssignVariables({ nested: { second: true }, values: [3] }, scriptOption);
                const inserted = insertVariables({ count: 99, added: true, values: [4, 5] }, scriptOption);
                const deleted = deleteVariable('nested', scriptOption);
                replaceVariables({ before, written, updated, updaterIdentity, after: getVariables(option), replacementWasUndefined, assigned, inserted, deleted }, scriptOption);
            });
        ` };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: current.body.revision, data: { script: { enabled: { global: true }, scripts: [script] } } })).status).toBe(200);
        const mode = await request('/tavern-helper/runtime');
        const running = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision, characterId, chatId });
        try {
            expect(running.status).toBe(200);
            for (const allSystem of [false, true]) {
                const rows = [{ chat_metadata: { opaque: { keep: true } } }, ...(allSystem ? [] : [visible]), hidden];
                writeChat(file, rows);
                const option = { type: 'message', ...(messageId === undefined ? {} : { message_id: messageId }) };
                expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'message-variable-probe', args: [option] })).body.emitted).toBe(true);
                const before = allSystem ? {} : { value: 'visible' };
                const updated = { saved: true, updated: true };
                expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data).toEqual({
                    before, written: { saved: true }, updated, updaterIdentity: true, after: updated, replacementWasUndefined: true,
                    assigned: { count: 1, nested: { first: true, second: true }, values: [3] },
                    inserted: { count: 1, added: true, nested: { first: true, second: true }, values: [3] },
                    deleted: { variables: { count: 1, added: true, values: [3] }, delete_occurred: true },
                });
                const expected = structuredClone(rows);
                expected.at(-1).variables = [{ value: 'other hidden swipe' }, updated];
                expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(expected);
            }
        } finally {
            const status = await request('/tavern-helper/runtime');
            await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: status.body.revision });
        }
    });

    test('formats source variable macros through an actual saved script without rewriting internal variable data', async () => {
        const characterId = 'variable-macro-character', chatId = 'variable-macro-chat', presetName = 'Variable macro preset';
        expect((await request('/characters', 'POST', { characterId, card: { ...card, data: { ...card.data, name: 'Variable macro character' } } })).status).toBe(201);
        expect((await request(`/presets/chat-completion/${encodeURIComponent(presetName)}`, 'PUT', { preset: { temperature: 0.5, extensions: { tavern_helper: { variables: {} } } } })).status).toBe(200);
        fs.mkdirSync(path.join(directories.chats, characterId), { recursive: true });
        writeChat(path.join(directories.chats, characterId, `${chatId}.jsonl`), [
            { chat_metadata: {} },
            { name: 'Variable macro character', is_user: false, mes: 'First', swipe_id: 1, variables: [{ value: 'other swipe' }, { value: 'selected swipe' }] },
            { name: 'System', is_system: true, mes: 'System row', variables: [{ value: 'system variables' }] },
            { name: 'Variable macro character', is_user: false, mes: 'No variables here' },
        ]);
        const current = await request('/tavern-helper?scope=global');
        const script = {
            ...helperScript, id: 'variable-macro-script', enabled: true, data: {},
            content: `eventOn('variable-macro-probe', async () => {
                for (const type of ['global', 'preset', 'character', 'chat']) replaceVariables({ value: type, $internal: 'kept' }, { type });
                registerMacroLike(/chat/g, () => 'chat-hook');
                const scopes = await formatAsTavernRegexedString(['global', 'preset', 'character', 'chat'].map(type => '{{get_' + type + '_variable::value}}').join('|'), 'ai_output', 'display');
                const latest = await formatAsTavernRegexedString('{{get_message_variable::value}}', 'ai_output', 'display');
                const first = await formatAsTavernRegexedString('{{get_message_variable::value}}', 'ai_output', 'prompt', { depth: 2 });
                const last = await formatAsTavernRegexedString('{{get_message_variable::value}}', 'ai_output', 'prompt', { depth: 0 });
                insertOrAssignVariables({ scopes, latest, first, last, internal: getVariables({ type: 'global' }).$internal, raw: substitudeMacros('{{get_global_variable::value}}') }, { type: 'script' });
            });`,
        };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: current.body.revision, data: { script: { enabled: { global: true }, scripts: [script] } } })).status).toBe(200);
        const before = await request('/tavern-helper/runtime');
        const running = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: before.body.revision, presetName, characterId, chatId });
        try {
            expect(running.status).toBe(200);
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'variable-macro-probe', args: [] })).status).toBe(200);
            const saved = await request('/tavern-helper?scope=global');
            expect(saved.body.data.script.scripts[0].data).toEqual({ scopes: 'global|preset|character|chat-hook', latest: 'system variables', first: 'selected swipe', last: 'null', internal: 'kept', raw: '{{get_global_variable::value}}' });
        } finally {
            const status = await request('/tavern-helper/runtime');
            await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: status.body.revision });
        }
    });

    test('a saved script synchronously consumes source Regex defaults and observes Helper worldbook commits', async () => {
        const current = await request('/tavern-helper?scope=global');
        const script = {
            ...helperScript, id: 'resource-contract-script', enabled: true, data: {},
            content: `const updates = [];
                eventOn(tavern_events.WORLDINFO_UPDATED, (name, book) => {
                    updates.push({ name, content: Object.values(book.entries)[0]?.content ?? '' });
                });
                eventOn('resource-contract-probe', async () => {
                    await replaceTavernRegexes([{ id: 'source-rule', script_name: 'Source rule', enabled: true, find_regex: 'before', replace_string: 'after', source: { user_input: true }, destination: { display: true } }], { type: 'global' });
                    const regexes = getTavernRegexes().filter(rule => rule.enabled).map(rule => rule.id + ':' + rule.scope);
                    await updateTavernRegexesWith(rules => rules, { type: 'global' });
                    const rawImported = importRawTavernRegex('Imported source rule', JSON.stringify({ findRegex: 'raw-before', replaceString: 'raw-after', placement: [1] }));
                    await createWorldbook('Script event book', []);
                    await createLorebookEntry('Script event book', { content: 'legacy commit' });
                    await updateWorldbookWith('Script event book', entries => entries.map(entry => ({ ...entry, content: 'modern commit' })));
                    insertOrAssignVariables({ regexes, updates, rawImported }, { type: 'script' });
                });`,
        };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: current.body.revision, data: { script: { enabled: { global: true }, scripts: [script] } } })).status).toBe(200);
        const before = await request('/tavern-helper/runtime');
        const running = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: before.body.revision });
        try {
            expect(running.status).toBe(200);
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'resource-contract-probe', args: [] })).status).toBe(200);
            const saved = await request('/tavern-helper?scope=global');
            expect(saved.body.data.script.scripts[0].data).toEqual({ rawImported: true, regexes: ['source-rule:global'], updates: [
                { name: 'Script event book', content: '' }, { name: 'Script event book', content: 'legacy commit' }, { name: 'Script event book', content: 'modern commit' },
            ] });
            expect(readSettings(directories).extension_settings.regex[0].substituteRegex).toBe(0);
            expect(JSON.parse(fs.readFileSync(path.join(directories.worlds, 'Script event book.json'), 'utf8')).entries[0].content).toBe('modern commit');
        } finally {
            const status = await request('/tavern-helper/runtime');
            await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: status.body.revision });
        }
    });

    test('a saved script deep-merges legacy lorebook array and undefined patches', async () => {
        const current = await request('/tavern-helper?scope=global');
        const script = {
            ...helperScript, id: 'legacy-lorebook-merge-script', enabled: true, data: {},
            content: `eventOn('legacy-lorebook-merge-probe', async () => {
                await createLorebook('Script merge book');
                await replaceLorebookEntries('Script merge book', [{ uid: 7, display_index: 40, comment: 'Anchor' }]);
                const entry = { comment: 'Keep comment', content: 'Keep content', keys: ['first', 'tail'], filters: ['one', 'two'] };
                const { new_uids: [uid] } = await createLorebookEntries('Script merge book', [entry]);
                let phase = 'before';
                const pending = updateLorebookEntriesWith('Script merge book', entries => { entries.find(item => item.uid === uid).content = phase; return entries; });
                phase = 'after'; await pending;
                const [short] = await setLorebookEntries('Script merge book', [{ uid, keys: ['new'], filters: [], comment: undefined, content: undefined }]);
                const [empty] = await setLorebookEntries('Script merge book', [{ uid, keys: [] }]);
                const order = (await getLorebookEntries('Script merge book')).map(item => item.uid);
                const modernOrder = (await getWorldbook('Script merge book')).map(item => item.uid);
                insertOrAssignVariables({ short: short.keys, empty: empty.keys, filters: empty.filters, sharedKeys: empty.key === empty.keys, sharedFilters: empty.filter === empty.filters, comment: empty.comment, content: empty.content, displayIndex: empty.display_index, callerDisplayIndexAssigned: Object.hasOwn(entry, 'display_index'), order, modernOrder }, { type: 'script' });
            });`,
        };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: current.body.revision, data: { script: { enabled: { global: true }, scripts: [script] } } })).status).toBe(200);
        const before = await request('/tavern-helper/runtime');
        const running = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: before.body.revision });
        try {
            expect(running.status).toBe(200);
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'legacy-lorebook-merge-probe', args: [] })).status).toBe(200);
            const saved = await request('/tavern-helper?scope=global');
            expect(saved.body.data.script.scripts[0].data).toEqual({ short: ['new', 'tail'], empty: ['new', 'tail'], filters: ['one', 'two'], sharedKeys: true, sharedFilters: true, comment: 'Keep comment', content: 'after', displayIndex: 41, callerDisplayIndexAssigned: false, order: [0, 7], modernOrder: [7, 0] });
            expect(JSON.parse(fs.readFileSync(path.join(directories.worlds, 'Script merge book.json'), 'utf8')).entries[0]).toMatchObject({
                comment: 'Keep comment', content: 'after', key: ['new', 'tail'], keysecondary: ['one', 'two'], displayIndex: 41,
            });
        } finally {
            const status = await request('/tavern-helper/runtime');
            await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: status.body.revision });
        }
    });

    test('a saved script keeps Persona creation defaults and ambiguous deletion identity-safe', async () => {
        const settings = readSettings(directories);
        const expectedSuccessor = Object.keys(settings.power_user?.personas ?? {})[0] ?? 'identity-origin.png';
        settings.user_avatar = 'unregistered-current.png';
        writeSettings(directories, settings);
        const current = await request('/tavern-helper?scope=global');
        const script = {
            ...helperScript, id: 'persona-identity-edge-script', enabled: true, data: {},
            content: `eventOn('persona-identity-edge-probe', async () => {
                const currentId = getCurrentPersonaId();
                const current = getPersona('current');
                const emptyCurrent = getPersona('');
                const currentPath = getPersonaAvatarPath();
                await createPersona('identity-fresh.png', { avatar_id: 'identity-origin.png', description: 'Must not inherit', title: 'Old title', position: 4, depth: 7 });
                await createPersona('Probe fresh', { avatar_id: 'identity-fresh.png' });
                const fresh = getPersona('identity-fresh.png');
                await createPersona('Probe other', { avatar_id: 'identity-second.png' });
                await replacePersona('identity-second.png', { name: 'Probe fresh' });
                const ambiguousPath = getPersonaAvatarPath('Probe fresh');
                const deleted = await deletePersona('Probe fresh');
                await createPersona('Probe current deletion', { avatar_id: currentId });
                const personaEvents = [];
                eventOn(tavern_events.PERSONA_CHANGED, id => personaEvents.push({ id, selectedId: getCurrentPersonaId() }));
                const currentDeleted = await deletePersona('current');
                insertOrAssignVariables({ currentId, currentPath, ambiguousPath, current: { avatar_id: current.avatar_id, name: current.name, description: current.description, position: current.position }, emptyCurrentId: emptyCurrent.avatar_id, fresh: { description: fresh.description, title: fresh.title, position: fresh.position, depth: fresh.depth }, deleted, ids: getPersonaIds().filter(id => id === 'identity-fresh.png' || id === 'identity-second.png').sort(), currentDeleted, personaEvents }, { type: 'script' });
            });`,
        };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: current.body.revision, data: { script: { enabled: { global: true }, scripts: [script] } } })).status).toBe(200);
        const before = await request('/tavern-helper/runtime');
        const running = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: before.body.revision });
        try {
            expect(running.status).toBe(200);
            expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'persona-identity-edge-probe', args: [] })).status).toBe(200);
            const saved = await request('/tavern-helper?scope=global');
            expect(saved.body.data.script.scripts[0].data).toEqual({ currentId: 'unregistered-current.png', currentPath: './User Avatars/unregistered-current.png', ambiguousPath: null, current: { avatar_id: 'unregistered-current.png', name: '', description: '', position: 0 }, emptyCurrentId: 'unregistered-current.png', fresh: { description: '', title: '', position: 0, depth: 2 }, deleted: false, ids: ['identity-fresh.png', 'identity-second.png'], currentDeleted: true, personaEvents: [{ id: expectedSuccessor, selectedId: expectedSuccessor }] });
            expect(readSettings(directories).power_user.persona_descriptions['identity-fresh.png']).toMatchObject({ description: '', title: '', position: 0, depth: 2 });
            for (const id of ['identity-fresh.png', 'identity-second.png']) expect(fs.existsSync(path.join(directories.avatars, id))).toBe(true);
        } finally {
            const status = await request('/tavern-helper/runtime');
            await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: status.body.revision });
        }
    });

    test('finalizes a real native BEFORE listener exception before reporting it and skips later BEFORE listeners', async () => {
        const name = 'Listener finalization target';
        expect((await request(`/presets/chat-completion/${encodeURIComponent(name)}`, 'PUT', { preset: { temperature: 0.3 } })).status).toBe(200);
        const content = `
            const trace = [];
            eventOn(tavern_events.OAI_PRESET_CHANGED_BEFORE, async change => {
                await Promise.resolve();
                trace.push('before:' + getLoadedPresetName());
                change.preset.temperature = 0.61;
                throw Error('ordinary native listener failed');
            });
            eventOn(tavern_events.OAI_PRESET_CHANGED_BEFORE, () => trace.push('forbidden later BEFORE'));
            eventOn(tavern_events.OAI_PRESET_CHANGED_AFTER, () => trace.push('after:' + getLoadedPresetName()));
            eventOn(tavern_events.PRESET_CHANGED, change => trace.push('changed:' + change.name));
            eventOn('load-with-listener-fault', async () => {
                try { await loadPreset(${JSON.stringify(name)}); trace.push('unexpected success'); }
                catch (error) { trace.push('caught:' + String(error)); }
                insertOrAssignVariables({ trace }, { type: 'script' });
            });
        `;
        const scope = await request('/tavern-helper?scope=global');
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: scope.body.revision, data: { script: { enabled: { global: true }, scripts: [{ ...helperScript, id: 'preset-listener-fault', enabled: true, data: {}, content }] } } })).status).toBe(200);
        const mode = await request('/tavern-helper/runtime');
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision })).status).toBe(200);
        expect((await request('/tavern-helper/runtime/events', 'POST', { event: 'load-with-listener-fault' })).status).toBe(200);
        expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: name, temp_openai: 0.61 });
        const saved = await request('/tavern-helper?scope=global');
        expect(saved.body.data.script.scripts[0].data.trace).toEqual([
            `before:${name}`, `after:${name}`, `changed:${name}`, expect.stringContaining('ordinary native listener failed'),
        ]);
    });

    test('switches preset script scopes without restarting peers or allowing deferred writes into the replacement', async () => {
        const firstName = 'Runtime first', nextName = 'Runtime next', collisionName = 'Runtime collision', emptyName = 'Runtime no extensions';
        const script = (id, content) => ({ ...helperScript, id, name: id, enabled: true, data: {}, content });
        const counter = "let count = 0; eventOn('preset-tick', () => insertOrAssignVariables({ count: ++count }, { type: 'script' }));";
        const loader = script('runtime-loader', `
            ${counter}
            let release, pending, releaseTrees, pendingTrees;
            eventOn('load-first-preset', () => loadPreset(${JSON.stringify(firstName)}));
            eventOn('reload-current-preset', () => loadPreset(${JSON.stringify(nextName)}));
            eventOn('begin-preset-update', () => {
                pending = updateVariablesWith(async value => {
                    await new Promise(resolve => { release = resolve; });
                    return { ...value, late: 'forbidden' };
                }, { type: 'preset' }).then(() => 'unexpected success', error => String(error));
            });
            eventOn('finish-preset-update', async () => {
                release();
                insertOrAssignVariables({ lateResult: await pending }, { type: 'script' });
            });
            eventOn('begin-preset-tree-update', () => {
                pendingTrees = updateScriptTreesWith(async trees => {
                    await new Promise(resolve => { releaseTrees = resolve; });
                    trees[0].info = 'deferred tree overwrite';
                    return trees;
                }, { type: 'preset' }).then(() => 'unexpected success', error => String(error));
            });
            eventOn('finish-preset-tree-update', async () => {
                releaseTrees();
                insertOrAssignVariables({ treeResult: await pendingTrees }, { type: 'script' });
            });
            eventOn('replace-preset-tree', () => {
                const trees = getScriptTrees({ type: 'preset' });
                trees[0].content += ${JSON.stringify("\ninsertOrAssignVariables({ treeReplacementRan: true }, { type: 'preset' });")};
                return replaceScriptTrees(trees, { type: 'preset' });
            });
            eventOn('load-next-preset', async () => {
                insertOrAssignVariables({ beforeLoad: 'kept' }, { type: 'preset' });
                const beforeActive = getPreset('in_use').extensions.tavern_helper.variables.beforeLoad;
                const beforeNamed = getPreset(${JSON.stringify(firstName)}).extensions.tavern_helper.variables.beforeLoad ?? null;
                insertOrAssignVariables({ beforeActive, beforeNamed }, { type: 'script' });
                const loaded = await loadPreset(${JSON.stringify(nextName)});
                insertOrAssignVariables({ loaded }, { type: 'script' });
            });
            eventOn('load-empty-preset', async () => {
                const loaded = await loadPreset(${JSON.stringify(emptyName)});
                insertOrAssignVariables({ emptyLoaded: loaded, emptyExtensions: (await getPreset('in_use')).extensions }, { type: 'script' });
            });
            eventOn(tavern_events.OAI_PRESET_CHANGED_BEFORE, async change => {
                await Promise.resolve();
                change.preset.temperature = 0.47;
                insertOrAssignVariables({ before: { name: change.presetName, previous: change.presetNameBefore, observed: getLoadedPresetName() } }, { type: 'script' });
            });
            eventOn(tavern_events.OAI_PRESET_CHANGED_AFTER, () => {
                insertOrAssignVariables({ after: getLoadedPresetName() }, { type: 'script' });
            });
            eventOn(tavern_events.PRESET_CHANGED, value => {
                insertOrAssignVariables({ changed: value }, { type: 'script' });
            });
            eventOn('load-collision-preset', async () => {
                try { await loadPreset(${JSON.stringify(collisionName)}); }
                catch (error) { insertOrAssignVariables({ collision: String(error) }, { type: 'script' }); }
            });
        `);
        for (const [name, entry] of [[firstName, script('preset-first', counter)], [nextName, script('preset-next', counter)], [collisionName, script('runtime-loader', counter)]]) {
            expect((await request(`/presets/chat-completion/${encodeURIComponent(name)}`, 'PUT', {
                preset: { temperature: 0.35, extensions: { tavern_helper: { variables: { same: true }, scripts: [entry] } } },
            })).status).toBe(200);
        }
        expect((await request(`/presets/chat-completion/${encodeURIComponent(emptyName)}`, 'PUT', {
            preset: { temperature: 0.2 },
        })).status).toBe(200);
        const characterId = 'preset-runtime-peer';
        expect((await request('/characters', 'POST', {
            characterId, card: { ...card, data: { ...card.data, extensions: { tavern_helper: { scripts: [script('runtime-peer', counter)] } } } },
        })).status).toBe(201);
        const scope = await request('/tavern-helper?scope=global');
        expect((await request('/tavern-helper', 'PUT', {
            scope: 'global', expectedRevision: scope.body.revision,
            data: { script: { enabled: { global: true, presets: [firstName, nextName, collisionName, emptyName], characters: [characterId] }, scripts: [loader] } },
        })).status).toBe(200);
        const settings = readSettings(directories);
        settings.oai_settings.preset_settings_openai = firstName;
        writeSettings(directories, settings);
        const mode = await request('/tavern-helper/runtime');
        const started = await request('/tavern-helper/runtime/mode', 'PUT', {
            mode: 'native', expectedRevision: mode.body.revision, presetName: firstName, characterId,
        });
        expect(started.status).toBe(200);
        const emit = async event => { expect((await request('/tavern-helper/runtime/events', 'POST', { event })).status).toBe(200); };
        await emit('preset-tick');
        expect(readSettings(directories).oai_settings.extensions.tavern_helper.scripts[0].data.count).toBe(1);
        await emit('begin-preset-update');
        await emit('begin-preset-tree-update');
        await emit('load-next-preset');
        const current = await request('/tavern-helper/runtime');
        expect(current.body.selection).toEqual({ presetName: nextName, characterId });
        expect(current.body.executionId).toBe(started.body.executionId);
        expect(current.body.scripts.map(entry => entry.id).sort()).toEqual(['preset-next', 'runtime-loader', 'runtime-peer']);
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(nextName);
        expect(readSettings(directories).oai_settings.temp_openai).toBe(0.47);
        const firstFile = path.join(directories.openAI_Settings, `${firstName}.json`);
        const firstBytes = fs.readFileSync(firstFile);
        await emit('preset-tick');
        await emit('finish-preset-update');
        await emit('finish-preset-tree-update');
        const global = await request('/tavern-helper?scope=global');
        expect(global.body.data.script.scripts[0].data).toMatchObject({
            count: 2, loaded: true, after: nextName, changed: { apiId: 'openai', name: nextName },
            before: { name: nextName, previous: firstName, observed: nextName },
            beforeActive: 'kept', beforeNamed: null,
            lateResult: expect.stringContaining('Preset changed while the variable updater was pending'),
            treeResult: expect.stringContaining('Script scope changed before the tree update could be applied'),
        });
        const peer = await request(`/tavern-helper?scope=character&characterId=${characterId}`);
        expect(peer.body.data.scripts[0].data.count).toBe(2);
        expect(JSON.parse(firstBytes).extensions.tavern_helper).toMatchObject({ variables: { same: true, beforeLoad: 'kept' }, scripts: [{ data: { count: 1 } }] });
        expect(JSON.parse(fs.readFileSync(path.join(directories.openAI_Settings, `${nextName}.json`), 'utf8')).temperature).toBe(0.35);
        expect(fs.readFileSync(firstFile)).toEqual(firstBytes);
        await emit('reload-current-preset');
        await emit('preset-tick');
        expect(JSON.parse(fs.readFileSync(path.join(directories.openAI_Settings, `${nextName}.json`), 'utf8')).extensions.tavern_helper.scripts[0].data.count).toBe(2);
        await emit('begin-preset-update');
        await emit('load-first-preset');
        await emit('load-next-preset');
        await emit('finish-preset-update');
        const roundTrip = await request('/tavern-helper?scope=global');
        expect(roundTrip.body.data.script.scripts[0].data.lateResult).toContain('Preset changed while the variable updater was pending');
        await emit('preset-tick');
        expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data.count).toBe(4);
        expect((await request(`/tavern-helper?scope=character&characterId=${characterId}`)).body.data.scripts[0].data.count).toBe(4);
        expect(fs.readFileSync(firstFile)).toEqual(firstBytes);
        await emit('begin-preset-tree-update');
        await emit('preset-tick');
        await emit('finish-preset-tree-update');
        expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data.treeResult).toContain('Script trees changed while the updater was pending');
        const nextFile = path.join(directories.openAI_Settings, `${nextName}.json`);
        const nextBytes = fs.readFileSync(nextFile);
        expect(JSON.parse(nextBytes).extensions.tavern_helper).toMatchObject({ variables: { same: true }, scripts: [{ data: { count: 2 } }] });
        expect(JSON.parse(nextBytes).extensions.tavern_helper.variables).not.toHaveProperty('late');
        const beforeCollision = await request('/tavern-helper/runtime');
        await emit('load-collision-preset');
        const rejected = await request('/tavern-helper/runtime');
        expect(rejected.body.selection).toEqual(current.body.selection);
        expect(rejected.body.scripts).toEqual(beforeCollision.body.scripts);
        expect(rejected.body.diagnostics).toEqual([]);
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(nextName);
        expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data.collision).toContain('Duplicate enabled script ID');
        expect(fs.readFileSync(nextFile)).toEqual(nextBytes);
        await emit('replace-preset-tree');
        const replaced = await request('/tavern-helper/runtime');
        expect(replaced.body.selection).toEqual(current.body.selection);
        expect(replaced.body.diagnostics).toEqual([]);
        expect(JSON.parse(fs.readFileSync(nextFile, 'utf8')).extensions.tavern_helper.variables.treeReplacementRan).toBe(true);
        expect(fs.readFileSync(firstFile)).toEqual(firstBytes);
        await emit('preset-tick');
        const globalCount = (await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data.count;
        const peerCount = (await request(`/tavern-helper?scope=character&characterId=${characterId}`)).body.data.scripts[0].data.count;
        const emptyFile = path.join(directories.openAI_Settings, `${emptyName}.json`), emptyBytes = fs.readFileSync(emptyFile);
        await emit('load-empty-preset');
        const empty = await request('/tavern-helper/runtime');
        expect(empty.body.selection).toEqual({ presetName: emptyName, characterId });
        expect(empty.body.executionId).toBe(replaced.body.executionId);
        expect(empty.body.scripts.map(entry => entry.id).sort()).toEqual(['runtime-loader', 'runtime-peer']);
        expect(empty.body.diagnostics).toEqual([]);
        expect(readSettings(directories).oai_settings.extensions).toEqual({});
        expect(readSettings(directories).oai_settings.temp_openai).toBe(0.47);
        await emit('preset-tick');
        expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data).toMatchObject({
            count: globalCount + 1, emptyLoaded: true, emptyExtensions: {},
            before: { name: emptyName, previous: nextName, observed: emptyName }, after: emptyName,
            changed: { apiId: 'openai', name: emptyName },
        });
        expect((await request(`/tavern-helper?scope=character&characterId=${characterId}`)).body.data.scripts[0].data.count).toBe(peerCount + 1);
        expect(fs.readFileSync(emptyFile)).toEqual(emptyBytes);
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: started.body.revision })).status).toBe(200);
    });

    test('renames and deletes active presets through one scoped lifecycle without restarting peers', async () => {
        const first = 'AAA mutation fallback', second = 'AAB mutation fallback', original = 'ZZZ mutation original', renamed = 'ZZZ mutation renamed', collision = '000 mutation collision';
        const third = 'AAC mutation fallback';
        const script = (id, content) => ({ ...helperScript, id, name: id, enabled: true, data: {}, content });
        const counter = "let count = 0; eventOn('mutation-tick', () => insertOrAssignVariables({ count: ++count }, { type: 'script' }));";
        expect((await request(`/presets/chat-completion/${encodeURIComponent(third)}`, 'PUT', {
            preset: { temperature: 0.35, extensions: { tavern_helper: { variables: { keep: third }, scripts: [] } } },
        })).status).toBe(200);
        const loader = script('mutation-loader', `
            ${counter}
            let release, pending;
            eventOn('begin-mutation-update', () => {
                pending = updateVariablesWith(async value => {
                    await new Promise(resolve => { release = resolve; });
                    return { ...value, late: 'forbidden' };
                }, { type: 'preset' }).then(() => 'unexpected success', error => String(error));
            });
            eventOn('finish-mutation-update', async () => {
                release(); insertOrAssignVariables({ lateResult: await pending }, { type: 'script' });
            });
            eventOn('rename-active-preset', async () => {
                try { insertOrAssignVariables({ renamed: await renamePreset(${JSON.stringify(original)}, ${JSON.stringify(renamed)}) }, { type: 'script' }); }
                catch (error) { insertOrAssignVariables({ renameError: String(error) }, { type: 'script' }); }
            });
            eventOn('delete-second-preset', async () => {
                try { await deletePreset(${JSON.stringify(second)}); }
                catch (error) { insertOrAssignVariables({ removalError: String(error) }, { type: 'script' }); }
            });
            eventOn('delete-active-preset', async () => {
                insertOrAssignVariables({ deleted: await deletePreset(${JSON.stringify(first)}) }, { type: 'script' });
            });
        `);
        for (const [name, id] of [[first, 'mutation-first'], [second, 'mutation-second'], [original, 'mutation-original'], [collision, 'mutation-loader']]) {
            expect((await request(`/presets/chat-completion/${encodeURIComponent(name)}`, 'PUT', {
                preset: { temperature: 0.35, extensions: { tavern_helper: { variables: { keep: name }, scripts: [script(id, counter)] } } },
            })).status).toBe(200);
        }
        const originalFile = path.join(directories.openAI_Settings, `${original}.json`), renamedFile = path.join(directories.openAI_Settings, `${renamed}.json`);
        const raw = JSON.parse(fs.readFileSync(originalFile, 'utf8'));
        raw.vendor_native = { keep: ['opaque', 42] };
        raw.main_prompt = 'Legacy alias must not return after Helper rename';
        raw.custom_include_headers = 'Authorization: Bearer mutation-private-header';
        fs.writeFileSync(originalFile, JSON.stringify(raw));
        const characterId = 'mutation-runtime-peer';
        expect((await request('/characters', 'POST', {
            characterId, card: { ...card, data: { ...card.data, extensions: { tavern_helper: { scripts: [script('mutation-peer', counter)] } } } },
        })).status).toBe(201);
        const scope = await request('/tavern-helper?scope=global');
        expect((await request('/tavern-helper', 'PUT', {
            scope: 'global', expectedRevision: scope.body.revision,
            data: { script: { enabled: { global: true, presets: [first, second, original, renamed, collision], characters: [characterId] }, scripts: [loader] } },
        })).status).toBe(200);
        const settings = readSettings(directories);
        settings.oai_settings.preset_settings_openai = original;
        writeSettings(directories, settings);
        const mode = await request('/tavern-helper/runtime');
        const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision, presetName: original, characterId });
        expect(started.status).toBe(200);
        const emit = async event => { expect((await request('/tavern-helper/runtime/events', 'POST', { event })).status).toBe(200); };
        await emit('mutation-tick');
        const originalBytes = fs.readFileSync(originalFile), beforeRename = readSettings(directories);
        await emit('rename-active-preset');
        expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data.renameError).toContain('Duplicate enabled script ID');
        expect(fs.readFileSync(originalFile)).toEqual(originalBytes);
        expect(fs.existsSync(renamedFile)).toBe(false);
        expect(readSettings(directories).oai_settings).toEqual(beforeRename.oai_settings);
        fs.unlinkSync(path.join(directories.openAI_Settings, `${collision}.json`));
        await emit('begin-mutation-update');
        await emit('rename-active-preset');
        await emit('finish-mutation-update');
        const afterRename = await request('/tavern-helper/runtime');
        expect(afterRename.body.executionId).toBe(started.body.executionId);
        expect(afterRename.body.selection).toEqual({ presetName: first, characterId });
        expect(afterRename.body.scripts.map(item => item.id)).toEqual(['mutation-loader', 'mutation-peer', 'mutation-first']);
        expect(fs.existsSync(originalFile)).toBe(false);
        const renamedBytes = fs.readFileSync(renamedFile), renamedPreset = JSON.parse(renamedBytes.toString('utf8'));
        expect(renamedPreset).toMatchObject({ temperature: 0.35, custom_include_headers: raw.custom_include_headers, extensions: { tavern_helper: { variables: { keep: original }, scripts: [{ id: 'mutation-original', data: { count: 1 } }] } } });
        expect(renamedPreset).not.toHaveProperty('vendor_native');
        expect(renamedPreset).not.toHaveProperty('main_prompt');
        expect(JSON.stringify(afterRename.body)).not.toContain('mutation-private-header');
        const global = await request('/tavern-helper?scope=global');
        expect(global.body.data.script.scripts[0].data).toMatchObject({ renamed: true, lateResult: expect.stringContaining('Preset changed while the variable updater was pending') });
        await emit('mutation-tick');
        expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data.count).toBe(2);
        expect((await request(`/tavern-helper?scope=character&characterId=${characterId}`)).body.data.scripts[0].data.count).toBe(2);
        expect((await request(`/tavern-helper?scope=preset&presetName=${encodeURIComponent(first)}`)).body.data.scripts[0].data.count).toBe(1);
        await emit('delete-active-preset');
        const afterDelete = await request('/tavern-helper/runtime');
        expect(afterDelete.body.executionId).toBe(started.body.executionId);
        expect(afterDelete.body.selection).toEqual({ presetName: second, characterId });
        expect(afterDelete.body.scripts.map(item => item.id)).toEqual(['mutation-loader', 'mutation-peer', 'mutation-second']);
        expect(fs.existsSync(path.join(directories.openAI_Settings, `${first}.json`))).toBe(false);
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(second);
        expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data.deleted).toBe(true);
        await emit('mutation-tick');
        expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data.count).toBe(3);
        expect((await request(`/tavern-helper?scope=character&characterId=${characterId}`)).body.data.scripts[0].data.count).toBe(3);
        expect((await request(`/tavern-helper?scope=preset&presetName=${encodeURIComponent(second)}`)).body.data).toMatchObject({ variables: { keep: second }, scripts: [{ data: { count: 1 } }] });
        expect(fs.readFileSync(renamedFile)).toEqual(renamedBytes);
        expect(afterDelete.body.diagnostics).toEqual([]);
        const secondFile = path.join(directories.openAI_Settings, `${second}.json`), secondBytes = fs.readFileSync(secondFile);
        const unlink = fs.unlinkSync;
        try {
            fs.unlinkSync = function (file, ...args) {
                if (file === secondFile) throw new Error('simulated preset removal failure');
                return unlink.call(this, file, ...args);
            };
            await emit('delete-second-preset');
        } finally { fs.unlinkSync = unlink; }
        const afterFailure = await request('/tavern-helper/runtime');
        expect(afterFailure.body.selection).toEqual({ presetName: third, characterId });
        expect(afterFailure.body.executionId).toBe(started.body.executionId);
        expect(afterFailure.body.scripts.map(item => item.id)).toEqual(['mutation-loader', 'mutation-peer']);
        expect(fs.readFileSync(secondFile)).toEqual(secondBytes);
        expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(third);
        expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data.removalError).toContain('simulated preset removal failure');
        await emit('mutation-tick');
        expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data.count).toBe(4);
        expect((await request(`/tavern-helper?scope=character&characterId=${characterId}`)).body.data.scripts[0].data.count).toBe(4);
        expect(fs.readFileSync(secondFile)).toEqual(secondBytes);
        expect(afterFailure.body.diagnostics).toEqual([]);
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: started.body.revision })).status).toBe(200);
    });

    test('reloading one script preserves live peer callbacks and rebinds their saved data', async () => {
        const current = await request('/tavern-helper?scope=global');
        const counter = id => ({
            ...helperScript, id, name: id, enabled: true, data: { keep: id },
            content: "let count = 0; eventOn('reload-counter', () => insertOrAssignVariables({ count: ++count }, { type: 'script' }));",
        });
        expect((await request('/tavern-helper', 'PUT', {
            scope: 'global', expectedRevision: current.body.revision,
            data: { script: { enabled: { global: true }, scripts: [counter('reload-target'), counter('reload-peer')] } },
        })).status).toBe(200);
        const mode = await request('/tavern-helper/runtime');
        const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision });
        expect(started.status).toBe(200);
        const emit = () => request('/tavern-helper/runtime/events', 'POST', { event: 'reload-counter' });
        expect((await emit()).status).toBe(200);
        const inspected = await request('/tavern-helper?scope=global');
        inspected.body.data.script.scripts[1].data.external = 'newer';
        expect((await request('/tavern-helper', 'PUT', {
            scope: 'global', expectedRevision: inspected.body.revision, data: inspected.body.data,
        })).status).toBe(200);
        const reloadPath = '/tavern-helper/runtime/scripts/' + encodeURIComponent('global:global:reload-target') + '/reload';
        expect((await request(reloadPath, 'POST')).status).toBe(200);
        expect((await emit()).status).toBe(200);
        const persisted = await request('/tavern-helper?scope=global');
        expect(persisted.body.data.script.scripts.map(script => script.data)).toEqual([
            { keep: 'reload-target', count: 1 }, { keep: 'reload-peer', external: 'newer', count: 2 },
        ]);
        expect((await request('/tavern-helper/runtime')).body.diagnostics).toEqual([]);

        persisted.body.data.script.scripts[1].enabled = false;
        expect((await request('/tavern-helper', 'PUT', {
            scope: 'global', expectedRevision: persisted.body.revision, data: persisted.body.data,
        })).status).toBe(200);
        expect((await request(reloadPath, 'POST')).body.scripts.map(script => script.id)).toEqual(['reload-target']);
        expect((await emit()).status).toBe(200);
        expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[1].data.count).toBe(2);
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: started.body.revision })).status).toBe(200);
    });

    test('counts the full native iframe identity toward the shared log budget', async () => {
        const scope = await request('/tavern-helper?scope=global');
        const original = scope.body.data;
        const current = structuredClone(original);
        const name = 'x'.repeat(600_000);
        current.script ??= {};
        current.script.enabled = { global: true };
        current.script.scripts = [{ ...helperScript, id: 'large-log-name', name, enabled: true, content: "console.info('first'); console.info('second');" }];
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: scope.body.revision, data: current })).status).toBe(200);
        try {
            const mode = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision })).status).toBe(200);
            const logs = await request(`/tavern-helper/runtime/scripts/${encodeURIComponent('global:global:large-log-name')}/logs`);
            expect(logs.status).toBe(200);
            expect(logs.body.logs).toEqual([{ iframeName: `TH-script--${name}--large-log-name`, level: 'info', message: 'second', timestamp: expect.any(Number) }]);
        } finally {
            const mode = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: mode.body.revision })).status).toBe(200);
            const latest = await request('/tavern-helper?scope=global');
            expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: latest.body.revision, data: original })).status).toBe(200);
        }
    });

    test('captures bounded source-style iframe logs and fences clearing to the inspected script owner', async () => {
        const scope = await request('/tavern-helper?scope=global');
        const original = scope.body.data;
        const current = structuredClone(original);
        current.script ??= {};
        current.script.enabled = { global: true };
        const scriptName = `Log probe ${'x'.repeat(140)}`;
        const iframeName = `TH-script--${scriptName}--log-probe`;
        current.script.scripts = [{ ...helperScript, id: 'log-probe', name: scriptName, enabled: true, content: `
            const iframeName = getIframeName();
            let frameError;
            try { getCurrentMessageId(); } catch (error) { frameError = error.message; }
            if (frameError !== '获取 ' + getIframeName() + ' 所在楼层 id 时出错: 不要对全局脚本 iframe 调用 getMessageId!') throw Error('Wrong script iframe message lookup');
            if (getMessageId('TH-message--018--4_12') !== 18) throw Error('Invalid suffixed message iframe lookup');
            if (getScriptId() !== 'log-probe') throw Error('Lost script owner');
            let boundError;
            try { TavernHelper._bind._getCurrentMessageId(); } catch (error) { boundError = error.message; }
            if (boundError !== frameError) throw Error('Different bound owner');
            TavernHelper._th_impl._init(iframeName);
            TavernHelper._th_impl._init('clear-me');
            TavernHelper._th_impl._log('clear-me', 'info', 'temporary');
            TavernHelper._th_impl._clearLog('clear-me');
            for (let index = 0; index < 2050; index++) TavernHelper._th_impl._log(iframeName, index === 0 ? 'log' : 'info', 'entry-', index);
            console.debug('console debug');
            console.info('console info');
            console.log('console log');
            console.warn('console warn');
            console.error('console error');
        ` }];
        const saved = await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: scope.body.revision, data: current });
        expect(saved.status).toBe(200);
        const mode = await request('/tavern-helper/runtime');
        const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision });
        expect(started.status).toBe(200);
        const key = encodeURIComponent('global:global:log-probe');
        const logsPath = `/tavern-helper/runtime/scripts/${key}/logs`;
        const first = await request(logsPath);
        expect(first.status).toBe(200);
        expect(first.body.logs).toHaveLength(2048);
        expect(first.body.logs[0]).toMatchObject({ iframeName, level: 'info', message: 'entry-7' });
        expect(first.body.logs.slice(-5)).toEqual([
            { iframeName, level: 'debug', message: 'console debug', timestamp: expect.any(Number) },
            { iframeName, level: 'info', message: 'console info', timestamp: expect.any(Number) },
            { iframeName, level: 'info', message: 'console log', timestamp: expect.any(Number) },
            { iframeName, level: 'warn', message: 'console warn', timestamp: expect.any(Number) },
            { iframeName, level: 'error', message: expect.stringContaining('console error'), timestamp: expect.any(Number) },
        ]);
        expect(first.body.logs.some(entry => entry.iframeName === 'clear-me')).toBe(false);

        expect((await request(`/tavern-helper/runtime/scripts/${key}/reload`, 'POST')).status).toBe(200);
        const staleClear = await request(logsPath, 'DELETE', { logId: first.body.logId });
        expect(staleClear.status).toBe(409);
        const refreshed = await request(logsPath);
        expect(refreshed.body.logId).not.toBe(first.body.logId);
        expect(refreshed.body.logs).toHaveLength(2048);
        expect(await request(logsPath, 'DELETE', { logId: refreshed.body.logId })).toMatchObject({ status: 200, body: { cleared: true } });
        expect((await request(logsPath)).body.logs).toEqual([]);

        const legacy = await request('/tavern-helper/runtime');
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: legacy.body.revision })).status).toBe(200);
        expect((await request(logsPath)).status).toBe(404);
        const latest = await request('/tavern-helper?scope=global');
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: latest.body.revision, data: original })).status).toBe(200);
    });

    test('renames an active built-in preset through the real runtime without restarting its global owner', async () => {
        const fallback = '000 builtin selection fallback', renamed = 'ZZZ builtin copied';
        const template = path.join(serverDirectory, 'default/content/presets/openai/Default.json'), original = fs.readFileSync(template);
        const child = { ...helperScript, id: 'builtin-fallback-child', enabled: true, data: {}, content: "insertOrAssignVariables({ started: true }, { type: 'script' });" };
        expect((await request(`/presets/chat-completion/${encodeURIComponent(fallback)}`, 'PUT', { preset: { temperature: 0.52, extensions: { tavern_helper: { scripts: [child] } } } })).status).toBe(200);
        expect((await request('/presets/chat-completion/Default')).body.origin).toBe('builtin');
        const global = await request('/tavern-helper?scope=global');
        const loader = { ...helperScript, id: 'builtin-preset-loader', enabled: true, data: {}, content: `
            let count = 0;
            eventOn('builtin-preset-tick', () => insertOrAssignVariables({ count: ++count }, { type: 'script' }));
            eventOn('rename-builtin-preset', async () => insertOrAssignVariables({ renamed: await renamePreset('Default', ${JSON.stringify(renamed)}) }, { type: 'script' }));
        ` };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: global.body.revision, data: { script: { enabled: { global: true, presets: [fallback, 'Default', renamed], characters: [] }, scripts: [loader] } } })).status).toBe(200);
        const settings = readSettings(directories);
        settings.main_api = 'openai'; settings.oai_settings.chat_completion_source = 'openai'; settings.oai_settings.openai_model = 'test-model'; settings.oai_settings.preset_settings_openai = 'Default';
        writeSettings(directories, settings);
        const mode = await request('/tavern-helper/runtime');
        const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision, presetName: 'Default' });
        expect(started.status).toBe(200);
        for (const event of ['builtin-preset-tick', 'rename-builtin-preset', 'builtin-preset-tick']) expect((await request('/tavern-helper/runtime/events', 'POST', { event })).status).toBe(200);
        const after = await request('/tavern-helper/runtime');
        expect(after.body).toMatchObject({ executionId: started.body.executionId, selection: { presetName: fallback }, diagnostics: [] });
        expect(after.body.scripts.map(item => item.id)).toEqual(['builtin-preset-loader', 'builtin-fallback-child']);
        expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data).toMatchObject({ count: 2, renamed: true });
        expect((await request(`/tavern-helper?scope=preset&presetName=${encodeURIComponent(fallback)}`)).body.data.scripts[0].data.started).toBe(true);
        expect((await request('/presets/chat-completion/Default')).status).toBe(404);
        expect((await request('/presets/chat-completion')).body.presets.some(item => item.name === 'Default')).toBe(false);
        const copied = await request(`/presets/chat-completion/${encodeURIComponent(renamed)}`);
        const raw = JSON.parse(original.toString('utf8'));
        expect(copied).toMatchObject({ status: 200, body: { origin: 'user', preset: { temperature: raw.temperature, openai_max_context: raw.openai_max_context, openai_max_tokens: raw.openai_max_tokens } } });
        expect(copied.body.preset.prompts.find(prompt => prompt.identifier === 'main').content).toBe(raw.prompts.find(prompt => prompt.identifier === 'main').content);
        expect(copied.body.preset).not.toHaveProperty('chat_completion_source');
        expect(copied.body.preset).not.toHaveProperty('openai_model');
        expect(copied.body.preset).not.toHaveProperty('new_chat_prompt');
        expect(fs.readFileSync(template)).toEqual(original);
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: started.body.revision })).status).toBe(200);
    });

    test('runs source image-cost short circuits and native decode boundaries through persisted scripts', async () => {
        const global = await request('/tavern-helper?scope=global');
        const loader = { ...helperScript, id: 'native-image-cost', enabled: true, data: {}, content: `
            const results = [];
            for (const input of [undefined, null, '', 'not-an-image', 'https://example.invalid/private']) {
                results.push(await builtin.getImageTokenCost(input, 'low'));
            }
            const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAA=';
            results.push(await builtin.getImageTokenCost(png, 'auto'));
            results.push(await builtin.getImageTokenCost(png, 'high'));
            results.push(await builtin.getImageTokenCost(png));
            results.push(await builtin.getImageTokenCost(png, 'unknown'));
            let rejected = false;
            try { await builtin.getImageTokenCost('https://example.invalid/private', 'high'); }
            catch { rejected = true; }
            insertOrAssignVariables({ results, rejected }, { type: 'script' });
        ` };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: global.body.revision, data: { script: { enabled: { global: true, presets: [], characters: [] }, scripts: [loader] } } })).status).toBe(200);
        const mode = await request('/tavern-helper/runtime');
        const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision });
        expect(started.status).toBe(200);
        expect(started.body.diagnostics).toEqual([]);
        expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data).toMatchObject({
            results: [85, 85, 85, 85, 85, 85, 765, 765, 765], rejected: true,
        });
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: started.body.revision })).status).toBe(200);
    });

    test('preserves source missing visibility and swipe values through a persisted native script', async () => {
        const characterId = 'native-source-projection', chatId = 'projection';
        expect((await request('/characters', 'POST', { characterId, card })).status).toBe(201);
        fs.mkdirSync(path.join(directories.chats, characterId), { recursive: true });
        const file = path.join(directories.chats, characterId, `${chatId}.jsonl`);
        writeChat(file, [{ chat_metadata: {} }, { name: 'Legacy', mes: 'missing flag' }, { name: 'Visible', is_system: false, mes: 'visible', swipes: ['first', 'visible'], variables: [null, false], swipe_info: [null, 0], swipe_id: 1 }, { name: 'Hidden', is_system: true, mes: 'hidden' }]);
        const before = fs.readFileSync(file);
        const global = await request('/tavern-helper?scope=global');
        const loader = { ...helperScript, id: 'native-source-projection', enabled: true, data: {}, content: `
            const legacy = getChatMessages(0)[0];
            const selected = getChatMessages(1)[0];
            const alternatives = getChatMessages(1, { include_swipes: true })[0];
            insertOrAssignVariables({
                missingFlag: legacy.is_hidden === undefined,
                visible: getChatMessages('0-2', { hide_state: 'unhidden' }).map(row => row.message_id),
                hidden: getChatMessages('0-2', { hide_state: 'hidden' }).map(row => row.message_id),
                selected: { data: selected.data, extra: selected.extra },
                alternatives: { data: alternatives.swipes_data, info: alternatives.swipes_info },
            }, { type: 'script' });
        ` };
        expect((await request('/tavern-helper', 'PUT', { scope: 'global', expectedRevision: global.body.revision, data: { script: { enabled: { global: true, presets: [], characters: [] }, scripts: [loader] } } })).status).toBe(200);
        const mode = await request('/tavern-helper/runtime');
        const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision, characterId, chatId });
        expect(started.status).toBe(200);
        expect(started.body.diagnostics).toEqual([]);
        expect((await request('/tavern-helper?scope=global')).body.data.script.scripts[0].data).toMatchObject({ missingFlag: true, visible: [1], hidden: [2], selected: { data: false, extra: 0 }, alternatives: { data: [{}, false], info: [{}, 0] } });
        expect(fs.readFileSync(file)).toEqual(before);
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: started.body.revision })).status).toBe(200);
    });

    test('message variable writes never redirect malformed swipe IDs or publish an oversized transcript', async () => {
        const characterId = 'message-variable-limit', chatId = 'limits';
        expect((await request('/characters', 'POST', { characterId, card })).status).toBe(201);
        fs.mkdirSync(path.join(directories.chats, characterId), { recursive: true });
        const file = path.join(directories.chats, characterId, `${chatId}.jsonl`);
        const api = createNativeVariableApi({
            session: () => ({ handle: 'tavern-helper-test', directories }), selection: () => ({ characterId, chatId }), assertActive() {},
        });
        const option = { type: 'message' };
        for (const swipe_id of ['01', -1, 0.5, false, '3000000']) {
            writeChat(file, [{ chat_metadata: {} }, { mes: 'One', swipe_id, variables: [{ keep: true }] }]);
            const original = fs.readFileSync(file);
            expect(() => api.replace({ wrong: true }, option)).toThrow(/swipe index|8 MiB/);
            expect(fs.readFileSync(file)).toEqual(original);
        }
        expect(option).toEqual({ type: 'message', message_id: -1 });
        writeChat(file, [{ chat_metadata: {} }, { mes: 'First', variables: [{ first: true }] }, { mes: 'Last', variables: [{ last: true }] }]);
        expect(api.get({ type: 'message', message_id: 0.5 })).toEqual({ first: true });
        api.replace({ changed: true }, { type: 'message', message_id: -1.5 });
        const savedFractional = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(savedFractional[1].variables[0]).toEqual({ first: true });
        expect(savedFractional[2].variables[0]).toEqual({ changed: true });
        const beforeOutOfRangeFraction = fs.readFileSync(file);
        expect(() => api.get({ type: 'message', message_id: -2.1 })).toThrow(/outside the selected transcript/);
        expect(() => api.replace({ wrong: true }, { type: 'message', message_id: -2.1 })).toThrow(/outside the selected transcript/);
        expect(fs.readFileSync(file)).toEqual(beforeOutOfRangeFraction);
        writeChat(file, [{ chat_metadata: {} }, { mes: 'x'.repeat(2 * 1024 * 1024), variables: [{ keep: true }] }]);
        const original = fs.readFileSync(file);
        expect(() => api.replace({ data: 'x'.repeat(6 * 1024 * 1024) }, option)).toThrow(/8 MiB/);
        expect(fs.readFileSync(file).equals(original)).toBe(true);
    });

    test.each([['omitted', undefined], ['latest', 'latest']])('message variable updater normalizes %s only when publishing to the actual final row', async (_label, messageId) => {
        const characterId = `message-variable-normalize-${_label}`, chatId = 'normalize';
        expect((await request('/characters', 'POST', { characterId, card })).status).toBe(201);
        fs.mkdirSync(path.join(directories.chats, characterId), { recursive: true });
        const file = path.join(directories.chats, characterId, `${chatId}.jsonl`);
        writeChat(file, [{ chat_metadata: {} }, { mes: 'Visible', variables: [{ value: 'visible' }] }, { is_system: true, mes: 'Final', variables: [{ value: 'final' }] }]);
        const api = createNativeVariableApi({ session: () => ({ handle: 'tavern-helper-test', directories }), selection: () => ({ characterId, chatId }), assertActive() {} });
        const option = { type: 'message', ...(messageId === undefined ? {} : { message_id: messageId }) };
        expect(api.update(value => ({ ...value, updated: true }), option)).toEqual({ value: 'visible', updated: true });
        expect(option).toEqual({ type: 'message', message_id: -1 });
        expect(api.get(option)).toEqual({ value: 'visible', updated: true });
        const saved = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(saved[1].variables[0]).toEqual({ value: 'visible' });
        expect(saved[2].variables[0]).toEqual({ value: 'visible', updated: true });
    });
    test('a latest message variable updater cannot overwrite a changed write destination and empty chats still reject', async () => {
        const characterId = 'message-variable-destination', chatId = 'destination';
        expect((await request('/characters', 'POST', { characterId, card })).status).toBe(201);
        fs.mkdirSync(path.join(directories.chats, characterId), { recursive: true });
        const file = path.join(directories.chats, characterId, `${chatId}.jsonl`);
        const rows = [{ chat_metadata: {} }, { name: 'Visible', mes: 'Visible', variables: [{ value: 'visible' }] }, { name: 'System', is_system: true, mes: 'Hidden', variables: [{ value: 'hidden' }] }];
        writeChat(file, rows);
        const api = createNativeVariableApi({
            session: () => ({ handle: 'tavern-helper-test', directories }), selection: () => ({ characterId, chatId }), assertActive() {},
            emit: async () => {}, diagnostic() {}, script: () => ({ data: {} }), persistScript() {}, scope() { throw Error('No selected scope'); },
        });
        let resume;
        const gate = new Promise(resolve => { resume = resolve; });
        const pending = api.update(async value => { await gate; return { ...value, stale: true }; }, { type: 'message' });
        rows.at(-1).variables[0] = { newer: true };
        writeChat(file, rows);
        const saved = fs.readFileSync(file);
        resume();
        await expect(pending).rejects.toThrow(/Message changed/);
        expect(fs.readFileSync(file)).toEqual(saved);
        writeChat(file, [{ chat_metadata: {} }]);
        const empty = fs.readFileSync(file);
        expect(() => api.get({ type: 'message' })).toThrow(/outside/);
        expect(() => api.replace({ wrong: true }, { type: 'message' })).toThrow(/outside/);
        expect(fs.readFileSync(file)).toEqual(empty);
    });

    test('uses the live current Persona name in macros after same-script metadata edits', async () => {
        const original = readSettings(directories);
        const user = { profile: { ...DEFAULT_USER, handle: 'tavern-helper-test' }, directories };
        const runtime = getTavernHelperRuntime(createSession({ user }));
        await runtime.stop();
        const probe = { ...helperScript, id: 'persona-macro-identity', enabled: true, data: {}, content: `
            eventOn('persona-macro-identity', async () => {
                const initial = substitudeMacros('{{user}}');
                await replacePersona('macro-other.png', { name: 'Different' }, { render: 'none' });
                const afterOther = substitudeMacros('{{user}}');
                await replacePersona('current', { name: 'Editor' }, { render: 'none' });
                const afterReplace = substitudeMacros('{{user}}');
                await updatePersonaWith('current', value => ({ ...value, name: 'Reviewer' }), { render: 'none' });
                insertOrAssignVariables({ initial, afterOther, afterReplace, afterUpdate: substitudeMacros('{{user}}'),
                    currentName: getCurrentPersonaName() }, { type: 'script' });
            });
        ` };
        try {
            for (const id of ['macro-reader.png', 'macro-other.png']) fs.copyFileSync(path.join(serverDirectory, 'default/content/companion-user.png'), path.join(directories.avatars, id));
            writeSettings(directories, {
                ...original, username: 'Reader', user_avatar: 'macro-reader.png',
                power_user: { ...original.power_user,
                    personas: { ...original.power_user?.personas, 'macro-reader.png': 'Reader', 'macro-other.png': 'Other' },
                    persona_descriptions: { ...original.power_user?.persona_descriptions, 'macro-reader.png': {}, 'macro-other.png': {} },
                },
                extension_settings: { ...original.extension_settings, tavern_helper: { script: { enabled: { global: true }, scripts: [probe] } } },
            });
            const session = createSession({ user });
            const started = await runtime.setMode(session, 'native', runtime.getStatus(session).revision, {});
            expect(started.scripts.map(script => script.id)).toEqual([probe.id]);
            await runtime.emit('persona-macro-identity');
            const saved = readSettings(directories);
            expect(saved.extension_settings.tavern_helper.script.scripts[0].data).toEqual({
                initial: 'Reader', afterOther: 'Reader', afterReplace: 'Editor', afterUpdate: 'Reviewer', currentName: 'Reviewer',
            });
            expect(saved.username).toBe('Reviewer');
            expect(saved.power_user.personas['macro-other.png']).toBe('Different');
            expect(runtime.getStatus(session).diagnostics).toEqual([]);
        } finally {
            await runtime.stop();
            writeSettings(directories, original);
            for (const id of ['macro-reader.png', 'macro-other.png']) fs.rmSync(path.join(directories.avatars, id), { force: true });
        }
    });

    test('real Helper preset updaters preserve undefined returns while resetting the named preset to defaults', async () => {
        const original = readSettings(directories);
        const user = { profile: { ...DEFAULT_USER, handle: 'tavern-helper-test' }, directories };
        const runtime = getTavernHelperRuntime(createSession({ user }));
        await runtime.stop();
        const name = 'Undefined reset through real Helper';
        const probe = { ...helperScript, id: 'preset-undefined-reset', enabled: true, data: {}, content: `
            eventOn('preset-undefined-reset', async () => {
                const name = ${JSON.stringify(name)};
                let result;
                default_preset.settings.temperature = 0.36;
                try {
                    await createPreset(name, { ...default_preset, settings: { ...default_preset.settings, temperature: 0.27 } });
                    await replacePreset(name, undefined);
                    const afterReplace = getPreset(name).settings.temperature;
                    await updatePresetWith(name, value => ({ ...value, settings: { ...value.settings, temperature: 0.42 } }));
                    const returned = await updatePresetWith(name, () => undefined);
                    result = { afterReplace, afterUpdate: getPreset(name).settings.temperature,
                        expected: default_preset.settings.temperature, returnType: typeof returned };
                } finally { await deletePreset(name); }
                insertOrAssignVariables(result, { type: 'script' });
            });
        ` };
        try {
            writeSettings(directories, { ...original,
                extension_settings: { ...original.extension_settings, tavern_helper: { script: { enabled: { global: true }, scripts: [probe] } } },
            });
            const session = createSession({ user });
            const started = await runtime.setMode(session, 'native', runtime.getStatus(session).revision, {});
            expect(started.scripts.map(script => script.id)).toEqual([probe.id]);
            await runtime.emit('preset-undefined-reset');
            const saved = readSettings(directories);
            const result = saved.extension_settings.tavern_helper.script.scripts[0].data;
            expect(result.afterReplace).toBe(result.expected);
            expect(result.afterUpdate).toBe(result.expected);
            expect(result.returnType).toBe('undefined');
            expect(result.expected).toBe(0.36);
            expect(Number.isFinite(result.expected)).toBe(true);
            expect(saved.oai_settings).toEqual(original.oai_settings);
            expect(fs.existsSync(path.join(directories.openAI_Settings, `${name}.json`))).toBe(false);
            expect(runtime.getStatus(session).diagnostics).toEqual([]);
        } finally {
            await runtime.stop();
            writeSettings(directories, original);
            fs.rmSync(path.join(directories.openAI_Settings, `${name}.json`), { force: true });
        }
    });

    test('managed group selection round trips without selecting a member and uses group-scoped variables', async () => {
        const original = readSettings(directories), characterId = 'group-idle-member', groupId = 'helper-idle-group', chatId = 'helper-idle-chat';
        expect((await request('/characters', 'POST', { characterId, card })).status).toBe(201);
        const file = path.join(directories.groupChats, `${chatId}.jsonl`), rows = [{ name: 'Former member', mes: 'Headerless first row', future: true }, { name: 'Second speaker', mes: 'Headerless second row', original_avatar: 'missing.png' }];
        writeChat(file, rows);
        fs.writeFileSync(path.join(directories.groups, `${groupId}.json`), JSON.stringify({ name: 'Idle group', members: [`${characterId}.png`], disabled_members: [`${characterId}.png`], chats: [chatId], chat_id: chatId }));
        const probe = { ...helperScript, id: 'group-macro-probe', enabled: true, data: {}, content: `
            eventOn('group-macro-probe', async () => {
                const char = substitudeMacros('{{char}}'), description = substitudeMacros('{{description}}');
                const group = substitudeMacros('{{group}}'), unmuted = substitudeMacros('{{groupNotMuted}}');
                const before = getVariables();
                const last = getLastMessageId();
                const messages = getChatMessages('0-{{lastMessageId}}').map(row => ({ id: row.message_id, text: row.message }));
                insertOrAssignVariables({ group_local: 'kept' });
                await insertOrAssignVariables({ char, description, group, unmuted, before, after: getVariables(), last, messages }, { type: 'script' });
            });
        ` };
        const user = { profile: { ...DEFAULT_USER, handle: 'tavern-helper-test' }, directories }, runtime = getTavernHelperRuntime(createSession({ user }));
        try {
            await runtime.stop();
            writeSettings(directories, { ...original, extension_settings: { ...original.extension_settings, tavern_helper: { script: { enabled: { global: true }, scripts: [probe] } } } });
            const mode = await request('/tavern-helper/runtime');
            const started = await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: mode.body.revision, groupId, chatId });
            expect(started.status).toBe(200); expect(started.body.selection).toEqual({ groupId, chatId });
            expect(started.body.scripts.map(script => script.id)).toEqual([probe.id]);
            for (const input of [{ groupId, characterId, chatId }, { groupId }, { chatId }]) expect((await request('/tavern-helper/runtime/start', 'POST', input)).status).toBe(400);
            expect((await request('/tavern-helper/runtime')).body.selection).toEqual({ groupId, chatId });
            await runtime.emit('group-macro-probe');
            expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ char: '', description: '', group: 'Helper Character', unmuted: '', before: {}, after: { group_local: 'kept' }, last: 1, messages: [{ id: 0, text: 'Headerless first row' }, { id: 1, text: 'Headerless second row' }] });
            expect(fs.readFileSync(file, 'utf8').split('\n').map(line => JSON.parse(line))).toEqual([{ chat_metadata: { variables: { group_local: 'kept' } } }, ...rows]);
            expect(runtime.getStatus(createSession({ user })).diagnostics).toEqual([]);
        } finally {
            await runtime.stop(); writeSettings(directories, original);
            const mode = await request('/tavern-helper/runtime');
            expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: mode.body.revision })).status).toBe(200);
        }
    });

    test('an asynchronous variable updater cannot overwrite a newer saved document', async () => {
        let resume, entered;
        const gate = new Promise(resolve => { resume = resolve; });
        const ready = new Promise(resolve => { entered = resolve; });
        const script = { data: { count: 1 } };
        const api = createNativeVariableApi({
            session: () => ({}), selection: () => ({}), assertActive() {},
            emit: async () => {}, diagnostic() {}, script: () => script,
            persistScript() {}, scope() { throw Error('No selected scope'); },
        });
        const pending = api.update(async value => { entered(); await gate; return { ...value, count: 2 }; }, { type: 'script' });
        await ready;
        api.replace({ count: 3 }, { type: 'script' });
        resume();
        await expect(pending).rejects.toThrow(/changed/);
        expect(api.get({ type: 'script' })).toEqual({ count: 3 });
    });
});
