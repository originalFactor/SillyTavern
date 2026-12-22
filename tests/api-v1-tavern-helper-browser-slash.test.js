import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { SourceImageJimp as Jimp } from '../dist/src/headless/source-image-codecs.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { createChat, readChat, writeChat, readCharacterSync, readSettings, resolveChatPath, writeSettings } from '../dist/src/headless/session.js';
import { getGroupSync } from '../dist/src/headless/group-management.js';
import { createGeneration, fail } from '../dist/src/headless/generation-store.js';
import { admitBrowserExecutionOperation, readBrowserExecutionOwner } from '../dist/src/headless/tavern-helper-browser-owner.js';
import { stopTavernHelperBrowser } from '../dist/src/headless/tavern-helper-browser.js';
import { stopAllTavernHelperRuntimes } from '../dist/src/headless/tavern-helper-runtime.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { clearNativeAudioPlayers } from '../dist/src/headless/tavern-helper-audio-transport.js';

let root, directories, session, server, base, extension;
const identity = owner => ({ ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision });
const undefinedValue = { __browserSlash: 'undefined' };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

beforeEach(async () => {
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-slash-control-http-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        main_api: 'openai', username: 'Slash control',
        oai_settings: { preset_settings_openai: 'control-test' },
        extension_settings: {
            variables: { global: { controlled: 'before' } },
            tavern_helper: { script: { enabled: { global: true, presets: [], characters: [] }, scripts: [
                { type: 'script', id: 'control-script', name: 'Control script', enabled: true, content: 'globalThis.controlSource = true;', info: '', data: {}, button: { enabled: false, buttons: [] }, export_with: { data: true, button: true } },
            ] } },
        },
    });
    fs.writeFileSync(path.join(directories.openAI_Settings, 'control-test.json'), JSON.stringify({ prompts: [], prompt_order: [], extensions: { tavern_helper: { scripts: [] } } }));
    extension = path.join(directories.extensions, 'JS-Slash-Runner');
    fs.mkdirSync(extension);
    fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify({ homePage: 'https://github.com/N0VI028/JS-Slash-Runner', version: '4.12.2', js: 'index.js' }));
    fs.writeFileSync(path.join(extension, 'index.js'), 'globalThis.controlEntry = true;');
    session = { handle: 'browser-slash-control-http', directories, settings: readSettings(directories), extensionSettings: {}, userName: 'Slash control', characterAvatar: '' };
    const app = express();
    app.use(express.json({ limit: '8mb' }));
    app.use((request, _response, next) => { request.user = { profile: { handle: session.handle, admin: false }, directories }; next(); });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});

afterEach(async () => {
    if (session) {
        const owner = readBrowserExecutionOwner(session);
        if (owner && owner.status !== 'stopped') stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
    }
    await stopAllTavernHelperRuntimes();
    clearNativeAudioPlayers();
    if (server) await new Promise(resolve => server.close(resolve));
    await sleep(10);
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.SILLYTAVERN_API_V1_ENABLED;
});

async function request(route, method = 'GET', body) {
    const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
}
async function admitted(capabilities = ['dom', 'network', 'data'], selection = {}) {
    const mode = await request('/tavern-helper/runtime');
    expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'browser', expectedRevision: mode.body.revision })).status).toBe(200);
    const query = new URLSearchParams(selection).toString();
    const plan = await request('/tavern-helper/browser/plan' + (query ? '?' + query : ''));
    expect(plan.status).toBe(200);
    const grant = await request('/tavern-helper/browser/grant', 'PUT', {
        expectedRevision: plan.body.grant.revision, expectedPlanDigest: plan.body.planDigest,
        selection: plan.body.plan.selection, confirmExecution: true, capabilities,
    });
    expect(grant.status).toBe(200);
    const result = await request('/tavern-helper/browser/start', 'POST', {
        admissionId: crypto.randomUUID(), expectedGrantRevision: grant.body.revision,
        expectedPlanDigest: plan.body.planDigest, selection: plan.body.plan.selection, locale: 'en',
    });
    expect(result.status).toBe(200);
    expect(result.body.executionAuthorized).toBe(true);
    return result.body.owner;
}
async function rpc(owner, operation, args) {
    return request('/tavern-helper/browser/requests', 'POST', { ...identity(owner), requestId: crypto.randomUUID(), type: 'resource', operation, args });
}
async function poll(owner, invocationId, taskId) {
    const response = await rpc(owner, 'slash.poll', { invocationId, ...(taskId ? { taskId } : {}) });
    expect(response.status).toBe(200);
    return response.body.result;
}
async function until(owner, invocationId, taskId) {
    for (let attempt = 0; attempt < 200; attempt++) {
        const result = await poll(owner, invocationId, taskId);
        if (result.state !== 'pending') return result;
        await sleep(2);
    }
    throw Error('The native Slash invocation did not reach its next callback or terminal result.');
}
async function suspended(owner, command = '/browsergate | /setglobalvar key=controlled after') {
    const invocationId = crypto.randomUUID();
    const response = await rpc(owner, 'slash.start', { invocationId, command, commands: [{ commandId: 'browsergate', name: 'browsergate', names: ['browsergate'] }] });
    expect(response).toEqual(expect.objectContaining({ status: 200 }));
    const callback = await until(owner, invocationId);
    expect(callback).toMatchObject({ state: 'callback', kind: 'command', commandId: 'browsergate' });
    return { invocationId, callback };
}
async function ack(owner, invocationId, callback) {
    const response = await rpc(owner, 'slash.ack', {
        invocationId, callbackId: callback.callbackId, result: undefinedValue,
        revision: callback.revision, scopes: callback.scopes, closures: callback.closures,
    });
    expect(response.status).toBe(200);
    expect(response.body.result.acknowledged).toBe(true);
}
async function finishPresetSelection(owner, invocationId, name, temperature) {
    for (const event of ['oai_preset_changed_after', 'preset_changed']) {
        const callback = await until(owner, invocationId);
        if (callback.state === 'error') throw Error(`Preset saved-event settlement failed: ${JSON.stringify(callback.error)}`);
        expect(callback).toMatchObject({ state: 'callback', kind: 'event', event, afterPublication: true });
        expect(callback.args).toEqual(event === 'oai_preset_changed_after' ? [] : [{ apiId: 'openai', name }]);
        if (event === 'oai_preset_changed_after') expect(callback.presetState.openai.temp_openai).toBe(temperature);
        expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: name, temp_openai: temperature });
        await ack(owner, invocationId, callback);
    }
    return until(owner, invocationId);
}
async function control(owner, invocationId, sequence, action, reason = 'No reason.') {
    return rpc(owner, 'slash.control', { invocationId, sequence, action, reason });
}
function globalValue() { return readSettings(directories).extension_settings.variables.global.controlled; }
async function expectPaused(owner, invocationId) {
    // Yield to the actual parser and persistence path, including its native pause wait.
    await sleep(25);
    expect(await poll(owner, invocationId)).toMatchObject({ state: 'pending' });
    expect(globalValue()).toBe('before');
}

describe('managed Slash preset selection', () => {
    test.each([false, 'command', 'macro'])('settles saved /preset events and rejects old-plan work (pipeline=%p)', async pipeline => {
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Selected source.json'), JSON.stringify({ temperature: 0.47, prompts: [], prompt_order: [{ character_id: 100001, order: [] }] }));
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const suffix = pipeline === 'macro' ? ' | /pass {{setglobalvar::controlled::forbidden}}' : pipeline ? ' | /setglobalvar key=controlled forbidden' : '';
        expect((await rpc(owner, 'slash.start', { invocationId, command: '/preset Selected source' + suffix, commands: [] })).status).toBe(200);
        const before = await until(owner, invocationId);
        expect(before).toMatchObject({ state: 'callback', event: 'oai_preset_changed_before', args: [{ presetName: 'Selected source' }] });
        const result = structuredClone(before.args);
        result[0].preset.temperature = 0.63;
        expect((await rpc(owner, 'slash.ack', { invocationId, callbackId: before.callbackId, revision: before.revision, scopes: before.scopes, closures: before.closures, result })).status).toBe(200);
        const terminal = await finishPresetSelection(owner, invocationId, 'Selected source', 0.63);
        expect(terminal).toMatchObject(pipeline
            ? { state: 'error', requiresReview: true }
            : { state: 'done', requiresReview: true, result: { pipe: 'Selected source' } });
        expect(await poll(owner, invocationId)).toEqual(terminal);
        expect((await rpc(owner, 'slash.start', { invocationId: crypto.randomUUID(), command: '/setglobalvar key=controlled forbidden', commands: [] })).status).toBe(409);
        expect(globalValue()).toBe('before');
    });
});

describe('revision-bound OpenAI source saves through the managed resource route', () => {
    test.each([true, false])('saves and selects an OpenAI source preset with existing=%s through BEFORE', async existing => {
        const name = existing ? 'control-test' : 'Created source preset', filename = path.join(directories.openAI_Settings, `${name}.json`);
        const owner = await admitted();
        const catalog = (await request('/presets/chat-completion')).body;
        const preset = { temperature: 0.47, prompts: [], prompt_order: [{ character_id: 100001, order: [] }], extensions: { opaque: ['public', 7] } };
        const args = { invocationId: crypto.randomUUID(), action: 'save-source', name, expectedRevision: catalog.presets.find(row => row.name === name)?.revision ?? null, expectedActiveRevision: catalog.activeRevision, preset };
        const before = readSettings(directories).oai_settings;
        const started = await rpc(owner, 'presets.mutate', args);
        expect(started.status).toBe(200);
        const callback = await until(owner, args.invocationId);
        expect(callback).toMatchObject({ state: 'callback', kind: 'event', event: 'oai_preset_changed_before' });
        expect(JSON.parse(fs.readFileSync(filename, 'utf8'))).toEqual(preset);
        expect(readSettings(directories).oai_settings).toEqual(before);
        const result = structuredClone(callback.args);
        expect(result[0]).toMatchObject({ presetName: name, presetNameBefore: 'control-test', preset: { temperature: 0.47 } });
        result[0].preset.temperature = 0.63;
        const acknowledged = await rpc(owner, 'slash.ack', { invocationId: args.invocationId, callbackId: callback.callbackId, result, revision: callback.revision, scopes: callback.scopes, closures: callback.closures });
        expect(acknowledged.status).toBe(200);
        expect(await finishPresetSelection(owner, args.invocationId, name, 0.63)).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: name, temp_openai: 0.63 });
        expect(JSON.parse(fs.readFileSync(filename, 'utf8'))).toEqual(preset);
        const savedSettings = fs.readFileSync(path.join(directories.root, 'settings.json')), savedFile = fs.readFileSync(filename);
        expect((await rpc(owner, 'presets.mutate', args)).status).toBe(409);
        expect(fs.readFileSync(filename)).toEqual(savedFile);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(savedSettings);
    });

    test('does not save an OpenAI source preset without explicit data approval', async () => {
        const owner = await admitted(['dom', 'network']);
        const catalog = (await request('/presets/chat-completion')).body;
        const filename = path.join(directories.openAI_Settings, 'control-test.json'), before = fs.readFileSync(filename);
        const response = await rpc(owner, 'presets.mutate', { invocationId: crypto.randomUUID(), action: 'save-source', name: 'control-test', expectedRevision: catalog.presets.find(row => row.name === 'control-test').revision, expectedActiveRevision: catalog.activeRevision, preset: { temperature: 0.47 } });
        expect(response.status).toBe(403);
        expect(response.body.error.code).toBe('confirmation_required');
        expect(fs.readFileSync(filename)).toEqual(before);
    });
});

describe('revision-bound OpenAI source deletion through the managed resource route', () => {
    test.each([false, true].flatMap(selectFallback => [false, true].map(permitted => [selectFallback, permitted])))('source deletes with fallback=%s only under data approval=%s', async (selectFallback, permitted) => {
        const name = 'control-test', filename = path.join(directories.openAI_Settings, `${name}.json`), fallbackName = '00 source fallback';
        const initialCatalog = (await request('/presets/chat-completion')).body;
        fs.writeFileSync(path.join(directories.openAI_Settings, '.headless-hidden-presets'), JSON.stringify({ version: 1, names: initialCatalog.presets.filter(row => row.origin === 'builtin').map(row => row.name) }));
        fs.writeFileSync(path.join(directories.openAI_Settings, `${fallbackName}.json`), JSON.stringify({ temperature: 0.52, prompts: [], prompt_order: [{ character_id: 100001, order: [] }], extensions: {} }));
        const owner = await admitted(permitted ? ['dom', 'network', 'data'] : ['dom', 'network']);
        const observed = (await request('/presets/chat-completion')).body;
        const args = { invocationId: crypto.randomUUID(), action: 'delete-source', kind: 'chat-completion', name,
            expectedRevision: observed.presets.find(row => row.name === name).revision, expectedActiveRevision: observed.activeRevision,
            catalog: observed.presets.map(({ name, revision }) => ({ name, revision })), selectFallback, revisions: [] };
        const before = fs.readFileSync(path.join(directories.root, 'settings.json')), bytes = fs.readFileSync(filename);
        const started = await rpc(owner, 'presets.mutate', args);
        if (!permitted) {
            expect(started.status).toBe(403); expect(started.body.error.code).toBe('confirmation_required');
            expect(fs.readFileSync(filename)).toEqual(bytes); expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before); return;
        }
        expect(started.status).toBe(200);
        let terminal = await until(owner, args.invocationId);
        if (selectFallback) {
            expect(terminal).toMatchObject({ state: 'callback', event: 'oai_preset_changed_before', args: [{ presetName: fallbackName, presetNameBefore: name }] });
            expect(fs.readFileSync(filename)).toEqual(bytes);
            const result = structuredClone(terminal.args); result[0].preset.temperature = 0.69;
            expect((await rpc(owner, 'slash.ack', { invocationId: args.invocationId, callbackId: terminal.callbackId, result, revision: terminal.revision, scopes: terminal.scopes, closures: terminal.closures })).status).toBe(200);
            terminal = await finishPresetSelection(owner, args.invocationId, fallbackName, 0.69);
            expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: fallbackName, temp_openai: 0.69 });
        } else expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        expect(terminal).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(fs.existsSync(filename)).toBe(false);
        expect((await rpc(owner, 'presets.mutate', args)).status).toBe(409);
        expect(fs.existsSync(filename)).toBe(false);
    });
});

describe('revision-bound OpenAI source rename through the managed resource route', () => {
    test.each([false, true].flatMap(existing => [false, true].map(permitted => [existing, permitted])))('saves current source settings before BEFORE with occupied target=%s under data approval=%s', async (existing, permitted) => {
        const name = 'control-test', newName = 'Renamed source % # 一', oldFile = path.join(directories.openAI_Settings, `${name}.json`), newFile = path.join(directories.openAI_Settings, `${newName}.json`);
        if (existing) fs.writeFileSync(newFile, JSON.stringify({ temperature: 0.1, prompts: [], api_key: 'target-private-secret' }));
        const owner = await admitted(permitted ? ['dom', 'network', 'data'] : ['dom', 'network']), catalog = (await request('/presets/chat-completion')).body;
        const preset = { temperature: 0.61, prompts: [], prompt_order: [{ character_id: 100001, order: [] }], extensions: { from_current: true } };
        const args = { invocationId: crypto.randomUUID(), action: 'rename-source', kind: 'chat-completion', name, newName, expectedRevision: catalog.presets.find(row => row.name === name).revision, expectedNewRevision: catalog.presets.find(row => row.name === newName)?.revision ?? null, expectedActiveRevision: catalog.activeRevision, catalog: catalog.presets.map(({ name, revision }) => ({ name, revision })), preset, revisions: [] };
        const before = fs.readFileSync(path.join(directories.root, 'settings.json')), bytes = fs.readFileSync(oldFile), target = existing ? fs.readFileSync(newFile) : null;
        const started = await rpc(owner, 'presets.mutate', args);
        if (!permitted) {
            expect(started.status).toBe(403); expect(started.body.error.code).toBe('confirmation_required'); expect(fs.readFileSync(oldFile)).toEqual(bytes);
            expect(existing ? fs.readFileSync(newFile) : fs.existsSync(newFile)).toEqual(target ?? false); expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before); return;
        }
        expect(started.status).toBe(200);
        const pending = await until(owner, args.invocationId); expect(pending).toMatchObject({ state: 'callback', event: 'oai_preset_changed_before', args: [{ presetName: newName, presetNameBefore: name }] });
        expect(fs.readFileSync(oldFile)).toEqual(bytes); expect(readSettings(directories).oai_settings.preset_settings_openai).toBe(name);
        expect(JSON.parse(fs.readFileSync(newFile, 'utf8'))).toEqual({ ...preset, ...(existing ? { api_key: 'target-private-secret' } : {}) });
        const result = structuredClone(pending.args); result[0].preset.temperature = 0.79;
        expect((await rpc(owner, 'slash.ack', { invocationId: args.invocationId, callbackId: pending.callbackId, result, revision: pending.revision, scopes: pending.scopes, closures: pending.closures })).status).toBe(200);
        const done = await finishPresetSelection(owner, args.invocationId, newName, 0.79); expect(done).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(fs.existsSync(oldFile)).toBe(false); expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: newName, temp_openai: 0.79 });
        expect(JSON.parse(fs.readFileSync(newFile, 'utf8')).temperature).toBe(0.61);
        expect(JSON.stringify(pending)).not.toContain('target-private-secret'); expect(JSON.stringify(done)).not.toContain('target-private-secret');
        expect((await rpc(owner, 'presets.mutate', args)).status).toBe(409); expect(fs.existsSync(oldFile)).toBe(false);
    });
});

describe('revision-bound OpenAI source updateList through the managed resource route', () => {
    test.each([false, true].flatMap(existing => [false, true].map(permitted => [existing, permitted])))('activates memory without saving target, occupied=%s under data approval=%s', async (existing, permitted) => {
        const name = 'Transient source % # 一', filename = path.join(directories.openAI_Settings, `${name}.json`);
        if (existing) fs.writeFileSync(filename, JSON.stringify({ temperature: 0.1, prompts: [], api_key: 'target-private-secret' }));
        const owner = await admitted(permitted ? ['dom', 'network', 'data'] : ['dom', 'network']), catalog = (await request('/presets/chat-completion')).body;
        const args = { invocationId: crypto.randomUUID(), action: 'update-list-source', kind: 'chat-completion', name, expectedRevision: catalog.presets.find(row => row.name === name)?.revision ?? null, expectedActiveRevision: catalog.activeRevision, catalog: catalog.presets.map(({ name, revision }) => ({ name, revision })), preset: { temperature: 0.61, prompts: [], prompt_order: [{ character_id: 100001, order: [] }] }, revisions: [] };
        const before = fs.readFileSync(path.join(directories.root, 'settings.json')), bytes = existing ? fs.readFileSync(filename) : null;
        const started = await rpc(owner, 'presets.mutate', args);
        if (!permitted) { expect(started.status).toBe(403); expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before); }
        else {
            expect(started.status).toBe(200);
            const pending = await until(owner, args.invocationId); expect(pending).toEqual(expect.objectContaining({ state: 'callback', event: 'oai_preset_changed_before', args: expect.arrayContaining([expect.objectContaining({ presetName: name, presetNameBefore: 'control-test', preset: expect.objectContaining({ temperature: 0.61 }) })]) }));
            expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before); expect(JSON.stringify(pending)).not.toContain('target-private-secret');
            const result = structuredClone(pending.args); result[0].preset.temperature = 0.79;
            expect((await rpc(owner, 'slash.ack', { invocationId: args.invocationId, callbackId: pending.callbackId, result, revision: pending.revision, scopes: pending.scopes, closures: pending.closures })).status).toBe(200);
            expect(await finishPresetSelection(owner, args.invocationId, name, 0.79)).toMatchObject({ state: 'done', result: true, requiresReview: true });
            expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: name, temp_openai: 0.79 });
            expect((await rpc(owner, 'presets.mutate', args)).status).toBe(409);
        }
        expect(existing ? fs.readFileSync(filename) : fs.existsSync(filename)).toEqual(bytes ?? false);
    });
});

describe('browser reviewed Slash settings and chat timers', () => {
    async function run(owner, command) {
        const invocationId = crypto.randomUUID();
        const response = await rpc(owner, 'slash.start', { invocationId, command, commands: [] });
        expect(response.status).toBe(200);
        const result = await until(owner, invocationId);
        expect(await poll(owner, invocationId)).toEqual(result);
        return result;
    }
    test.each(['global', 'locked', 'cancel', 'catalog', 'denied', 'invalid'])('autobg protects approved background selection: %s', async mode => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        const file = resolveChatPath(session, 'Aria', 'Story');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const metadata = { chat_backgrounds: ['/user/images/Private.jpg'], ...(mode === 'locked' ? { custom_background: 'url("backgrounds/Old.png")' } : {}) };
        const row = { name: 'Aria', mes: 'Greeting' };
        fs.writeFileSync(file, JSON.stringify({ chat_metadata: metadata }) + '\n' + JSON.stringify(row));
        for (const name of ['Forest.jpg', 'Bay.png']) fs.writeFileSync(path.join(directories.backgrounds, name), '');
        const owner = await admitted(mode === 'denied' ? undefined : ['dom', 'network', 'data', 'generation'], { characterId: 'Aria', chatId: 'Story' });
        const invocationId = crypto.randomUUID();
        const before = readSettings(directories).background;
        await rpc(owner, 'slash.start', { invocationId, command: mode === 'global' ? '/bgauto' : '/autobg', commands: [] });
        const callback = await until(owner, invocationId);
        if (mode === 'denied') {
            expect(callback).toMatchObject({ state: 'error', error: { message: expect.stringContaining('managed generation approval') } });
        } else {
            expect(callback).toMatchObject({ state: 'callback', kind: 'background-choice', prompt: expect.stringContaining('\n- Bay\n- Forest') });
            expect(callback.prompt).not.toContain('Private');
            if (mode === 'cancel') {
                expect((await rpc(owner, 'slash.cancel', { invocationId })).body.result.stopped).toBe(true);
            } else {
                if (mode === 'catalog') fs.writeFileSync(path.join(directories.backgrounds, 'Lake.png'), '');
                const { callbackId, revision, scopes, closures } = callback;
                expect((await rpc(owner, 'slash.ack', { invocationId, callbackId, revision, scopes, closures, result: mode === 'invalid' ? 2 : 'Forest' })).status).toBe(200);
                const result = await until(owner, invocationId);
                if (mode === 'catalog' || mode === 'invalid') expect(result.state).toBe('error');
                else expect(result).toMatchObject({ state: 'done', result: { pipe: '' }, requiresReview: true });
            }
        }
        const url = 'url("backgrounds/Forest.jpg")';
        if (mode === 'global') expect(readSettings(directories).background).toMatchObject({ name: 'Forest.jpg', url });
        else expect(readSettings(directories).background).toEqual(before);
        if (mode === 'locked') metadata.custom_background = url;
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))).toEqual([{ chat_metadata: metadata }, row]);
    });

    test.each(['global', 'lock', 'unlock', 'custom', 'locked', 'denied'])('background selection preserves rows and restricts publication: %s', async mode => {
        const group = mode === 'lock' || mode === 'locked';
        const selection = group ? { groupId: 'Readers', chatId: 'Story' } : { characterId: 'Aria', chatId: 'Story' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        if (group) fs.writeFileSync(path.join(directories.groups, 'Readers.json'), JSON.stringify({ name: 'Readers', members: ['Aria.png'], chats: ['Story'], chat_id: 'Story' }));
        const file = group ? path.join(directories.groupChats, 'Story.jsonl') : resolveChatPath(session, 'Aria', 'Story');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const metadata = { keep: 42, chat_backgrounds: ['/user/images/Forest path.jpg'] };
        if (mode === 'unlock' || mode === 'locked') metadata.custom_background = 'url("backgrounds/Old.png")';
        const row = '{ "name": "Aria", "mes": "Greeting", "original_avatar": "Aria.png" }';
        fs.writeFileSync(file, JSON.stringify({ chat_metadata: metadata }) + '\n' + row);
        const background = { name: 'Old.png', url: 'url("backgrounds/Old.png")', fitting: 'cover', keep: true };
        writeSettings(directories, { ...readSettings(directories), background });
        fs.writeFileSync(path.join(directories.backgrounds, 'Night Sky.jpg'), '');
        const owner = await admitted(mode === 'denied' ? ['dom', 'network'] : undefined, selection);
        const before = fs.readFileSync(file, 'utf8');
        if (mode === 'denied') {
            expect((await rpc(owner, 'slash.start', { invocationId: crypto.randomUUID(), command: '/bg Night', commands: [] })).status).toBe(403);
            expect(fs.readFileSync(file, 'utf8')).toBe(before);
        } else {
            expect(await run(owner, '/background')).toMatchObject({ state: 'done', result: { pipe: 'Old.png' } });
            if (mode === 'lock') expect((await run(owner, '/unlockbg')).requiresReview).toBeUndefined();
            const command = { global: '/bg Night', lock: '/bglock', unlock: '/bgunlock', custom: '/background Forest', locked: '/bg Night' }[mode];
            expect(await run(owner, command)).toMatchObject({ state: 'done', result: { pipe: '' }, requiresReview: true });
            expect((await rpc(owner, 'slash.start', { invocationId: crypto.randomUUID(), command: '/bg', commands: [] })).status).toBe(409);
        }
        const url = 'url("backgrounds/Night%20Sky.jpg")';
        expect(readSettings(directories).background).toEqual(mode === 'global' ? { ...background, name: 'Night Sky.jpg', url } : background);
        if (mode === 'lock') metadata.custom_background = background.url;
        if (mode === 'custom') metadata.custom_background = 'url("/user/images/Forest%20path.jpg")';
        if (mode === 'locked') metadata.custom_background = url;
        if (mode === 'unlock') delete metadata.custom_background;
        const [header, ...rows] = fs.readFileSync(file, 'utf8').split('\n');
        expect(JSON.parse(header).chat_metadata).toEqual(metadata);
        expect(rows).toEqual([row]);
    });
    test('Persona lookup uses the selected public descriptor and cannot write a chat output', async () => {
        const settings = readSettings(directories);
        settings.user_avatar = 'saved.png';
        settings.power_user = { ...settings.power_user, personas: { 'saved.png': 'Reader' }, persona_descriptions: { 'saved.png': { description: 'Quiet', opaque: 'private' } } };
        writeSettings(directories, settings);
        const owner = await admitted();
        const result = await run(owner, '/persona-data return=object');
        const descriptor = JSON.parse(result.result.pipe);
        expect(descriptor).toMatchObject({ name: 'Reader', description: 'Quiet' });
        expect(descriptor).not.toHaveProperty('opaque');
        expect(await run(owner, '/persona-get field=description')).toMatchObject({ state: 'done', result: { pipe: 'Quiet' } });
        expect(await run(owner, '/persona-get return=chat-text | /setglobalvar key=controlled forbidden')).toMatchObject({ state: 'error' });
        expect(globalValue()).toBe('before');
    });
    test('bgcol retires only after saving the generated palette', async () => {
        const bytes = await new Jimp({ width: 4, height: 2, color: 0xff0000ff }).getBuffer('image/png');
        fs.writeFileSync(path.join(directories.backgrounds, 'Dawn.png'), bytes);
        const owner = await admitted();
        expect((await run(owner, '/bgcol bg=Dawn.png name=Azure')).requiresReview).toBeUndefined();
        expect(await run(owner, '/bgcol bg=Dawn.png')).toMatchObject({ state: 'done', result: { pipe: '' }, requiresReview: true });
        expect(readSettings(directories).power_user).toMatchObject({ theme: 'bgcol - Dawn', main_text_color: 'rgba(225, 199, 195, 1)' });
        expect((await rpc(owner, 'slash.start', { invocationId: crypto.randomUUID(), command: '/theme', commands: [] })).status).toBe(409);
    });
    test('theme query and unchanged values keep the active review; a new theme retires it', async () => {
        const settings = readSettings(directories);
        settings.power_user.theme = 'Custom';
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.themes, 'custom.json'), JSON.stringify({ name: 'Custom' }));
        const owner = await admitted();
        expect(await run(owner, '/theme | /pass {{pipe}}')).toMatchObject({ state: 'done', result: { pipe: 'Custom' } });
        expect((await run(owner, '/theme Custom')).requiresReview).toBeUndefined();
        expect(await run(owner, '/theme celestl macaron')).toMatchObject({ state: 'done', result: { pipe: '' }, requiresReview: true });
        expect(readSettings(directories).power_user).toMatchObject({ theme: 'Celestial Macaron', chat_width: 58 });
        expect((await rpc(owner, 'slash.start', { invocationId: crypto.randomUUID(), command: '/theme', commands: [] })).status).toBe(409);
    });
    test('theme reads and changes both need browser data approval', async () => {
        const owner = await admitted(['dom', 'network']);
        const before = readSettings(directories);
        for (const command of ['/theme', '/theme Azure', '/bgcol bg=Dawn.png']) {
            expect((await rpc(owner, 'slash.start', { invocationId: crypto.randomUUID(), command, commands: [] })).status).toBe(403);
        }
        expect(readSettings(directories)).toEqual(before);
    });
    test.each(['vn', 'resetui', 'resetpanels', 'movingui wide'].flatMap(command => [[command, false], [command, true]]))('/%s with data=%s retires the reviewer only after a saved panel change', async (command, allowed) => {
        const settings = readSettings(directories);
        const layout = { drawer: { top: 81 } };
        settings.power_user = { ...settings.power_user, waifuMode: false, movingUIState: layout, movingUIPreset: 'Saved', movingUI: true };
        writeSettings(directories, settings);
        const wide = { zoomFor_Aria: { top: 52 }, 'qr--popout': { width: '60vw' } };
        const selecting = command === 'movingui wide';
        if (selecting) fs.writeFileSync(path.join(directories.movingUI, 'custom.json'), JSON.stringify({ name: 'Wide', movingUIState: wide }));
        const owner = await admitted(allowed ? ['dom', 'network', 'data'] : ['dom', 'network']);
        if (!allowed) {
            expect((await rpc(owner, 'slash.start', { invocationId: crypto.randomUUID(), command: '/' + command, commands: [] })).status).toBe(403);
            expect(readSettings(directories).power_user).toMatchObject({ waifuMode: false, movingUIState: layout, movingUIPreset: 'Saved' });
            return;
        }
        const invocationId = crypto.randomUUID();
        expect((await rpc(owner, 'slash.start', { invocationId, command: '/' + command, commands: [] })).status).toBe(200);
        if (command !== 'vn') {
            const event = await until(owner, invocationId);
            expect(event).toMatchObject({ state: 'callback', kind: 'event', event: 'movable_panels_reset', args: [] });
            expect(readSettings(directories).power_user.movingUIState).toEqual(selecting ? wide : {});
            await ack(owner, invocationId, event);
        }
        const result = await until(owner, invocationId);
        expect(result).toMatchObject({ state: 'done', result: { pipe: '' }, requiresReview: true });
        expect(await poll(owner, invocationId)).toEqual(result);
        const after = readSettings(directories).power_user;
        expect(after).toMatchObject({ waifuMode: command === 'vn', movingUIPreset: command === 'vn' ? 'Saved' : selecting ? 'Wide' : 'Default', movingUI: true });
        expect(after.movingUIState).toEqual(command === 'vn' ? layout : selecting ? wide : {});
        expect((await rpc(owner, 'slash.start', { invocationId: crypto.randomUUID(), command: '/vn', commands: [] })).status).toBe(409);
    });
    test('panel reset notification cannot extend a retired pipeline', async () => {
        const owner = await admitted();
        const invocationId = crypto.randomUUID();
        expect((await rpc(owner, 'slash.start', { invocationId, command: '/resetui | /setglobalvar key=controlled forbidden', commands: [] })).status).toBe(200);
        const event = await until(owner, invocationId);
        expect(event).toMatchObject({ state: 'callback', kind: 'event', event: 'movable_panels_reset' });
        await ack(owner, invocationId, event);
        expect(await until(owner, invocationId)).toMatchObject({ state: 'error', requiresReview: true });
        expect(globalValue()).toBe('before');
    });
    test.each([
        ['custom-stop-strings', 'custom_stopping_strings', '["END"]', '["next",2]', '["next","2"]'],
        ['start-reply-with', 'user_prompt_bias', 'previous', 'force=true', ''],
    ])('%s reads and no-ops stay usable, a changed value retires the owner', async (command, key, prior, argument, next) => {
        const settings = readSettings(directories);
        settings.power_user = { ...settings.power_user, [key]: prior };
        writeSettings(directories, settings);
        const owner = await admitted();
        expect(await run(owner, '/' + command)).toMatchObject({ state: 'done', result: { pipe: prior } });
        expect((await run(owner, '/' + command + ' ' + prior)).requiresReview).toBeUndefined();
        expect(await run(owner, '/' + command + ' ' + argument)).toMatchObject({ state: 'done', result: { pipe: next }, requiresReview: true });
        expect(readSettings(directories).power_user[key]).toBe(next);
        expect((await rpc(owner, 'slash.start', { invocationId: crypto.randomUUID(), command: '/pass next', commands: [] })).status).toBe(409);
    });
    test.each([false, true])('World Info timer mutation requires data=%s, preserves rows and blocks the next command', async allowed => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'Story', 'Greeting', 'Aria');
        fs.writeFileSync(path.join(directories.worlds, 'Lore.json'), JSON.stringify({ entries: { 1: { uid: 1, sticky: 3, key: ['word'], keysecondary: [], content: 'entry' } } }));
        const file = resolveChatPath(session, 'Aria', 'Story');
        const owner = await admitted(allowed ? ['dom', 'network', 'data'] : ['dom', 'network'], { characterId: 'Aria', chatId: 'Story' });
        const before = fs.readFileSync(file, 'utf8');
        const command = '/wi-set-timed-effect file=Lore effect=sticky uid=1 on | /setglobalvar key=controlled forbidden';
        if (!allowed) {
            expect((await rpc(owner, 'slash.start', { invocationId: crypto.randomUUID(), command, commands: [] })).status).toBe(403);
            expect(fs.readFileSync(file, 'utf8')).toBe(before);
            return;
        }
        expect(await run(owner, '/wi-get-timed-effect file=Lore effect=sticky format=number 1')).toMatchObject({ state: 'done', result: { pipe: '0' } });
        expect(await run(owner, command)).toMatchObject({ state: 'error', requiresReview: true });
        expect(globalValue()).toBe('before');
        const [header, ...rows] = fs.readFileSync(file, 'utf8').split('\n');
        expect(rows).toEqual(before.split('\n').slice(1));
        expect(JSON.parse(header).chat_metadata.timedWorldInfo.sticky['Lore.1']).toMatchObject({ start: 1, end: 4 });
    });
});

describe('browser global World Info selection', () => {
    test.each(['denied', 'save', 'pipeline', 'unchanged', 'stale'])('world %s respects data approval, revisions and realm retirement', async mode => {
        fs.writeFileSync(path.join(directories.worlds, 'Lore.json'), '{"entries":{}}');
        const initial = readSettings(directories);
        initial.world_info_settings = { world_info: { globalSelect: mode === 'unchanged' ? ['Lore'] : [] } };
        writeSettings(directories, initial);
        const owner = await admitted(mode === 'denied' ? ['dom', 'network'] : ['dom', 'network', 'data']);
        const before = readSettings(directories);
        const invocationId = crypto.randomUUID();
        const command = '/world ' + (mode === 'stale' ? '' : 'silent=true ') + 'lore' + (mode === 'pipeline' ? ' | /setglobalvar key=controlled forbidden' : '');
        const response = await rpc(owner, 'slash.start', { invocationId, command, commands: [] });
        expect(response.status).toBe(mode === 'denied' ? 403 : 200);
        if (mode === 'denied') { expect(readSettings(directories)).toEqual(before); return; }
        const callback = await until(owner, invocationId);
        if (mode === 'stale') {
            expect(callback).toMatchObject({ state: 'callback', kind: 'diagnostic' });
            const newer = { ...before, vendor: 'keep' };
            writeSettings(directories, newer);
            await ack(owner, invocationId, callback);
            expect(await until(owner, invocationId)).toMatchObject({ state: 'error' });
            expect(readSettings(directories)).toEqual(newer);
            return;
        }
        expect(callback).toMatchObject({ state: 'callback', kind: 'event', event: 'worldinfo_settings_updated', args: [] });
        expect(readSettings(directories).world_info_settings.world_info.globalSelect).toEqual(['Lore']);
        await ack(owner, invocationId, callback);
        const result = await until(owner, invocationId);
        expect(result).toMatchObject(mode === 'pipeline' ? { state: 'error', requiresReview: true } : { state: 'done', result: { pipe: '' } });
        expect(result.requiresReview).toBe(mode === 'unchanged' ? undefined : true);
        expect(await poll(owner, invocationId)).toEqual(result);
        expect(globalValue()).toBe('before');
    });
});

describe('browser Slash checkpoint creation', () => {
    test.each(['denied', 'create', 'pipeline'])('checkpoint-create %s retires only a publishing owner and never replays', async mode => {
        const selected = { characterId: 'Aria', chatId: 'Story' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'Story', 'Greeting', 'Aria');
        const owner = await admitted(mode === 'denied' ? ['dom', 'network'] : ['dom', 'network', 'data'], selected);
        const target = resolveChatPath(session, 'Aria', 'Story - Checkpoint #1');
        const invocationId = crypto.randomUUID();
        const input = { invocationId, command: '/checkpoint-create' + (mode === 'pipeline' ? ' | /setglobalvar key=controlled {{setglobalvar::controlled::stale}}forbidden' : ''), commands: [] };
        const started = await rpc(owner, 'slash.start', input);
        if (mode === 'denied') {
            expect(started.status).toBe(403);
            expect(fs.existsSync(target)).toBe(false);
            return;
        }
        expect(started.status).toBe(200);
        const done = await until(owner, invocationId);
        expect(done).toMatchObject(mode === 'create' ? { state: 'done', result: { pipe: 'Story - Checkpoint #1' }, requiresReview: true } : { state: 'error', requiresReview: true });
        expect(globalValue()).toBe('before');
        expect(JSON.parse(fs.readFileSync(target, 'utf8').split('\n')[0]).chat_metadata.main_chat).toBe('Story');
        expect(await poll(owner, invocationId)).toEqual(done);
        expect((await rpc(owner, 'slash.start', input)).status).toBe(409);
        expect((await rpc(owner, 'slash.start', { ...input, invocationId: crypto.randomUUID() })).status).toBe(409);
        expect(fs.existsSync(resolveChatPath(session, 'Aria', 'Story - Checkpoint #2'))).toBe(false);
    });
    test.each(['Literal name', 'Literal {{user}}', 'Unsafe | /setglobalvar key=controlled forbidden'])('checkpoint scope name stays literal: %s', async name => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, 'Aria', 'Story', 'Greeting', 'Aria');
        const owner = await admitted(['dom', 'network', 'data'], { characterId: 'Aria', chatId: 'Story' });
        const invocationId = crypto.randomUUID(), scopeId = 'browser:checkpoint';
        const input = { invocationId, command: '/checkpoint-create mesId=0 {{var::checkpointName}}', commands: [], handleExecutionErrors: false,
            initialScope: { revision: 0, root: scopeId, closures: [], scopes: [{ id: scopeId, parent: null, variables: { checkpointName: name }, variableNames: ['checkpointName'], macros: {}, pipe: undefinedValue }] } };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const done = await until(owner, invocationId);
        expect(globalValue()).toBe('before');
        if (name === 'Literal name') {
            expect(done).toMatchObject({ state: 'done', result: { pipe: name }, requiresReview: true });
            expect(readChat(resolveChatPath(session, 'Aria', 'Story'))[1].extra.bookmark_link).toBe(name);
            expect(readChat(resolveChatPath(session, 'Aria', name))[1].mes).toBe('Greeting');
        } else {
            expect(done).toMatchObject({ state: 'error' });
            expect(readChat(resolveChatPath(session, 'Aria', 'Story'))[1].extra?.bookmark_link).toBeUndefined();
        }
    });
});

describe('browser Slash saved connection selectors', () => {
    test.each([false, true])('reads only selected identifiers under data approval=%s', async permitted => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: 'makersuite', google_model: 'gemini', custom_url: 'https://private.invalid/' });
        writeSettings(directories, settings);
        const owner = await admitted(permitted ? ['dom', 'network', 'data'] : ['dom', 'network']);
        for (const [command, pipe] of [['/api', 'google'], ['/model quiet=true', 'gemini'], ['/api custom', null], ['/model other', null]]) {
            const invocationId = crypto.randomUUID();
            const response = await rpc(owner, 'slash.start', { invocationId, command, commands: [] });
            expect(response.status).toBe(permitted ? 200 : 403);
            if (!permitted) continue;
            const result = await until(owner, invocationId);
            expect(result).toMatchObject(pipe === null ? { state: 'error' } : { state: 'done', result: { pipe } });
            expect(JSON.stringify(result)).not.toContain('private.invalid');
        }
        expect(readSettings(directories).oai_settings).toEqual(settings.oai_settings);
    });
});

describe('browser Slash rename-char', () => {
    test.each(['personal', 'groups-only', 'same', 'busy', 'shared', 'binding', 'denied', 'pipeline'])('%s', async mode => {
        const selection = { characterId: 'Aria', chatId: 'Story' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', chat: 'Story', first_mes: 'Hello', extensions: { opaque: 7 } } });
        await saveCharacter(session, { characterId: 'Bea', card: { name: 'Occupied' } });
        const config = readSettings(directories);
        config.active_character = 'Aria.png';
        config.tag_map = { 'Aria.png': ['tag'] };
        config.extension_settings.tavern_helper.script.enabled.characters = mode === 'binding' ? ['Aria', 'Bea1'] : ['Aria'];
        writeSettings(directories, config);
        const rows = [{ chat_metadata: { opaque: 1 } }, { name: 'Aria', mes: 'Original' }, { is_user: true, name: 'User', mes: 'Hi' },
            { name: 'Narrator', extra: { type: 'narrator' }, mes: 'Aside' }];
        const file = resolveChatPath(session, 'Aria', 'Story');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        writeChat(file, rows);
        writeChat(resolveChatPath(session, 'Aria', 'Other'), rows);
        const groupFile = path.join(directories.groupChats, 'Shared.jsonl');
        const other = { name: 'Other', mes: 'Other', force_avatar: '/thumbnail?file=Other.png' };
        writeChat(groupFile, [{ name: 'Aria', mes: 'Group', force_avatar: '/thumbnail?file=Aria.png' }, other]);
        const descriptor = path.join(directories.groups, 'Readers.json');
        fs.writeFileSync(descriptor, JSON.stringify({ name: 'Readers', members: ['Aria.png'], chats: ['Shared'], chat_id: 'Shared' }));
        if (mode === 'shared') fs.copyFileSync(descriptor, path.join(directories.groups, 'Other.json'));
        const original = readCharacterSync(session, 'Aria').revision;
        const owner = await admitted(mode === 'denied' ? ['dom', 'network'] : undefined, selection);
        const invocationId = crypto.randomUUID();
        const command = mode === 'same' ? '/rename-char Aria' : mode === 'pipeline' ? '/rename-char Bea | /setglobalvar key=controlled forbidden'
            : '/rename-char chats=' + (mode === 'personal') + ' Bea';
        const active = mode === 'busy' && createGeneration({ handle: session.handle, directories, characterId: 'Readers', targetKind: 'group',
            chatId: 'Shared', type: 'normal', clientRequestId: crypto.randomUUID() });
        try {
            const start = await rpc(owner, 'slash.start', { invocationId, command, commands: [] });
            if (mode === 'denied') expect(start.status).toBe(403);
            else {
                expect(start.status).toBe(200);
                const terminal = await until(owner, invocationId);
                if (mode === 'personal' || mode === 'groups-only') {
                    const renamed = readCharacterSync(session, 'Bea1');
                    expect(terminal).toMatchObject({ state: 'done', result: { pipe: 'true' }, requiresReview: true,
                        reviewTarget: { avatar: 'Bea1.png', renamedFrom: 'Aria.png', chatId: 'Story', selectRevision: renamed.revision } });
                    expect(renamed.raw).toMatchObject({ name: 'Bea', chat: 'Story', extensions: { opaque: 7 } });
                } else {
                    if (mode === 'same') expect(terminal).toMatchObject({ state: 'done', result: { pipe: 'false' } });
                    else expect(terminal.state).toBe('error');
                    if (mode === 'pipeline') expect(terminal.requiresReview).toBe(true);
                    expect(terminal).not.toHaveProperty('reviewTarget');
                }
                expect(await poll(owner, invocationId)).not.toHaveProperty('reviewTarget');
            }
        } finally { if (active) fail(active.record, 'validation', 'Fixture ended before dispatch.'); }
        expect(readCharacterSync(session, 'Bea').name).toBe('Occupied');
        expect(globalValue()).toBe('before');
        const moved = ['personal', 'groups-only', 'pipeline'].includes(mode);
        const id = moved ? 'Bea1' : 'Aria', avatar = id + '.png';
        expect(getGroupSync(session, 'Readers').group.members).toEqual([avatar]);
        expect(readChat(groupFile)).toEqual([{ name: moved ? 'Bea' : 'Aria', mes: 'Group', force_avatar: '/thumbnail?file=' + avatar,
            ...(moved ? { original_avatar: avatar } : {}) }, other]);
        if (mode === 'personal') rows[1].name = 'Bea';
        for (const chat of ['Story', 'Other']) expect(readChat(resolveChatPath(session, id, chat))).toEqual(rows);
        if (moved) {
            expect(fs.existsSync(file)).toBe(false);
            expect(fs.existsSync(path.join(directories.characters, 'Aria.png'))).toBe(false);
            expect(readSettings(directories)).toMatchObject({ active_character: avatar, tag_map: { [avatar]: ['tag'] },
                extension_settings: { tavern_helper: { script: { enabled: { characters: [id] } } } } });
        } else expect(readCharacterSync(session, 'Aria').revision).toBe(original);
    });
});

describe('browser Slash newchat and delchat', () => {
    test.each(['character', 'group'].flatMap(kind => ['new', 'replace', 'successor', 'last', 'pipeline', 'busy', 'denied', 'malformed',
        ...(kind === 'group' ? ['shared', 'shared-replace', 'reload-failure'] : [])].map(mode => [kind, mode])))('%s: %s', async (kind, mode) => {
        const group = kind === 'group', chatId = 'Story';
        const selection = group ? { groupId: 'Readers', chatId } : { characterId: 'Aria', chatId };
        const hasOthers = ['successor', 'malformed'].includes(mode);
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', chat: chatId, first_mes: 'Hello {{user}}', alternate_greetings: group ? [] : ['Another {{user}}'] } });
        const descriptor = group ? path.join(directories.groups, 'Readers.json') : path.join(directories.characters, 'Aria.png');
        const file = group ? path.join(directories.groupChats, 'Story.jsonl') : resolveChatPath(session, 'Aria', chatId);
        const directory = path.dirname(file);
        if (group) {
            const members = ['Aria.png'];
            fs.writeFileSync(descriptor, JSON.stringify({ name: 'Readers', members, chats: hasOthers ? ['Older', 'Recent', chatId] : [chatId], chat_id: chatId }));
            fs.writeFileSync(file, JSON.stringify({ name: 'Aria', original_avatar: 'Aria.png', mes: 'Original' }));
            if (mode.startsWith('shared')) fs.copyFileSync(descriptor, path.join(directories.groups, 'Shared.json'));
        } else createChat(session, 'Aria', chatId, 'Original', 'Aria');
        const recent = path.join(directory, 'Recent.jsonl');
        if (hasOthers) {
            const rows = year => JSON.stringify({ chat_metadata: {} }) + '\n' + JSON.stringify({ name: 'Aria', mes: 'Saved', send_date: year + '-01-02T00:00:00Z' });
            fs.writeFileSync(recent, mode === 'malformed' ? '{invalid' : rows('2025'));
            fs.writeFileSync(path.join(directory, 'Older.jsonl'), rows('2020'));
        }
        const before = fs.readFileSync(file), original = fs.readFileSync(descriptor), files = fs.readdirSync(directory);
        const saved = hasOthers && fs.readFileSync(recent);
        const owner = await admitted(mode === 'denied' ? ['dom', 'network'] : undefined, selection);
        const invocationId = crypto.randomUUID();
        const command = mode === 'new' ? '/newchat' : mode === 'pipeline' ? '/newchat | /setglobalvar key=controlled forbidden'
            : ['replace', 'shared-replace', 'busy', 'reload-failure'].includes(mode) ? '/newchat delete=true' : '/delchat';
        // A member's own generation prevents greeting reload, not group admission.
        const active = mode === 'reload-failure' ? createGeneration({ handle: session.handle, directories,
            characterId: 'Aria', targetKind: 'character', chatId: 'Other', type: 'normal', clientRequestId: crypto.randomUUID() })
            : mode === 'busy' && createGeneration({ handle: session.handle, directories,
                characterId: group ? 'Readers' : 'Aria', targetKind: kind, chatId, type: 'normal', clientRequestId: crypto.randomUUID() });
        try {
            const start = await rpc(owner, 'slash.start', { invocationId, command, commands: [] });
            if (mode === 'denied') expect(start.status).toBe(403);
            else {
                expect(start.status).toBe(200);
                const terminal = await until(owner, invocationId);
                if (['new', 'replace', 'successor', 'last'].includes(mode)) {
                    const revision = group ? getGroupSync(session, 'Readers').revision : readCharacterSync(session, 'Aria').revision;
                    const next = group ? getGroupSync(session, 'Readers').group.chat_id : readCharacterSync(session, 'Aria').raw.chat;
                    expect(terminal).toMatchObject({ state: 'done', result: { pipe: '' }, requiresReview: true,
                        reviewTarget: { ...(group ? { groupId: 'Readers' } : { avatar: 'Aria.png' }), chatId: next, selectRevision: revision } });
                    if (hasOthers) {
                        expect(next).toBe('Recent');
                        expect(fs.readFileSync(recent)).toEqual(saved);
                    } else {
                        expect(next).toMatch(group ? /^\d{4}-.*@.*ms$/ : /^Aria - \d{4}-.*@.*ms$/);
                        const rows = fs.readFileSync(path.join(directory, next + '.jsonl'), 'utf8').trim().split('\n').map(row => JSON.parse(row));
                        expect(rows.slice(1)).toEqual([expect.objectContaining({ name: 'Aria', mes: 'Hello Slash control' })]);
                        if (!group) expect(rows[1].swipes).toEqual(['Hello Slash control', 'Another Slash control']);
                    }
                    if (group) expect(getGroupSync(session, 'Readers').group.chats).toEqual(hasOthers ? ['Older', 'Recent'] : mode === 'new' ? [chatId, next] : [next]);
                } else {
                    expect(terminal.state).toBe('error');
                    expect(terminal).not.toHaveProperty('reviewTarget');
                    if (mode === 'reload-failure') expect(terminal).toMatchObject({ requiresReview: true, error: { code: 'unknown' } });
                    if (mode === 'pipeline') expect(terminal.requiresReview).toBe(true);
                }
                expect(await poll(owner, invocationId)).not.toHaveProperty('reviewTarget');
            }
        } finally { if (active) fail(active.record, 'validation', 'Fixture finished before dispatch.'); }
        expect(globalValue()).toBe('before');
        if (['replace', 'successor', 'last'].includes(mode)) expect(fs.existsSync(file)).toBe(false);
        else expect(fs.readFileSync(file)).toEqual(before);
        if (['denied', 'shared', 'shared-replace', 'busy', 'malformed'].includes(mode)) {
            expect(fs.readFileSync(descriptor)).toEqual(original);
            expect(fs.readdirSync(directory)).toEqual(files);
        }
    });
});

describe('browser Slash renamechat', () => {
    test.each(['character', 'group'].flatMap(kind => ['move', 'same', 'occupied', 'unsafe', 'active', 'busy-target', 'pipeline', 'denied'].map(mode => [kind, mode])))('%s: %s', async (kind, mode) => {
        const group = kind === 'group', chatId = 'Story', next = 'Moved chat';
        const selection = group ? { groupId: 'Readers', chatId } : { characterId: 'Aria', chatId };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', chat: chatId } });
        const descriptor = group ? path.join(directories.groups, 'Readers.json') : path.join(directories.characters, 'Aria.png');
        const file = group ? path.join(directories.groupChats, 'Story.jsonl') : resolveChatPath(session, 'Aria', chatId);
        if (group) {
            fs.writeFileSync(descriptor, JSON.stringify({ name: 'Readers', members: ['Aria.png'], chats: [chatId], chat_id: chatId }));
            fs.writeFileSync(file, JSON.stringify({ name: 'Aria', original_avatar: 'Aria.png', mes: 'Greeting' }));
        } else createChat(session, 'Aria', chatId, 'Greeting', 'Aria');
        const destination = path.join(path.dirname(file), next + '.jsonl');
        if (mode === 'occupied') fs.writeFileSync(destination, JSON.stringify({ mes: 'Other' }));
        const before = fs.readFileSync(file), original = fs.readFileSync(descriptor);
        const owner = await admitted(mode === 'denied' ? ['dom', 'network'] : undefined, selection);
        const invocationId = crypto.randomUUID();
        const command = '/renamechat ' + (mode === 'same' ? 'story' : mode === 'unsafe' ? '../outside' : next)
            + (mode === 'pipeline' ? ' | /setglobalvar key=controlled forbidden' : '');
        const active = ['active', 'busy-target'].includes(mode) && createGeneration({ handle: session.handle, directories,
            characterId: group ? 'Readers' : 'Aria', targetKind: kind, chatId: mode === 'active' ? chatId : next, type: 'normal', clientRequestId: crypto.randomUUID() });
        try {
            const start = await rpc(owner, 'slash.start', { invocationId, command, commands: [] });
            if (mode === 'denied') expect(start.status).toBe(403);
            else {
                expect(start.status).toBe(200);
                const terminal = await until(owner, invocationId);
                if (mode === 'move') {
                    const revision = group ? getGroupSync(session, 'Readers').revision : readCharacterSync(session, 'Aria').revision;
                    expect(terminal).toMatchObject({ state: 'done', result: { pipe: '' }, requiresReview: true,
                        reviewTarget: { ...(group ? { groupId: 'Readers' } : { avatar: 'Aria.png' }), chatId: next, selectRevision: revision } });
                } else {
                    expect(terminal).not.toHaveProperty('reviewTarget');
                    if (mode === 'same') {
                        expect(terminal).toMatchObject({ state: 'done', result: { pipe: '' } });
                        expect(terminal.requiresReview).not.toBe(true);
                    } else expect(terminal.state).toBe('error');
                    if (mode === 'pipeline') expect(terminal.requiresReview).toBe(true);
                }
                expect(await poll(owner, invocationId)).not.toHaveProperty('reviewTarget');
            }
        } finally { if (active) fail(active.record, 'validation', 'Fixture finished before dispatch.'); }
        expect(globalValue()).toBe('before');
        if (mode === 'move' || mode === 'pipeline') {
            expect(fs.existsSync(file)).toBe(false);
            expect(fs.readFileSync(destination)).toEqual(before);
            if (group) expect(getGroupSync(session, 'Readers').group).toMatchObject({ chat_id: next, chats: [next] });
            else expect(readCharacterSync(session, 'Aria').raw.chat).toBe(next);
        } else {
            expect(fs.readFileSync(file)).toEqual(before);
            expect(fs.readFileSync(descriptor)).toEqual(original);
            if (mode === 'occupied') expect(fs.readFileSync(destination, 'utf8')).toBe(JSON.stringify({ mes: 'Other' }));
            else expect(fs.existsSync(destination)).toBe(false);
        }
    });
});

describe('browser context renameChat', () => {
    test.each(['character', 'group'].flatMap(kind => ['current', 'other', 'same', 'occupied', 'unsafe', 'active-source', 'denied', 'shared'].map(mode => [kind, mode])))('%s: %s', async (kind, mode) => {
        const group = kind === 'group', selection = group ? { groupId: 'Readers', chatId: 'Story' } : { characterId: 'Aria', chatId: 'Story' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', chat: 'Story' } });
        const directory = group ? directories.groupChats : path.dirname(resolveChatPath(session, 'Aria', 'Story'));
        fs.mkdirSync(directory, { recursive: true });
        const descriptor = group ? path.join(directories.groups, 'Readers.json') : path.join(directories.characters, 'Aria.png');
        if (group) fs.writeFileSync(descriptor, JSON.stringify({ name: 'Readers', members: ['Aria.png'], chats: ['Story', 'Other'], chat_id: 'Story' }));
        for (const name of ['Story', 'Other']) writeChat(path.join(directory, name + '.jsonl'), [{ chat_metadata: {} }, { name: 'Aria', mes: name }]);
        const oldFileName = mode === 'current' || mode === 'same' ? 'Story' : 'Other';
        const newName = mode === 'same' ? 'story' : mode === 'occupied' ? 'Story' : mode === 'unsafe' ? '../outside' : 'Moved chat';
        if (group && mode === 'shared') fs.writeFileSync(path.join(directories.groups, 'Second.json'), JSON.stringify({ name: 'Second', members: [], chats: ['Other'], chat_id: 'Other' }));
        const original = fs.readFileSync(descriptor), before = fs.readFileSync(path.join(directory, oldFileName + '.jsonl'));
        const owner = await admitted(mode === 'denied' ? ['dom', 'network'] : undefined, selection), invocationId = crypto.randomUUID();
        const active = mode === 'active-source' && createGeneration({ handle: session.handle, directories, characterId: group ? 'Readers' : 'Aria', targetKind: kind, chatId: oldFileName, type: 'normal', clientRequestId: crypto.randomUUID() });
        try {
            const start = await rpc(owner, 'chats.rename', { invocationId, oldFileName, newName });
            if (mode === 'denied') expect(start.status).toBe(403);
            else {
                expect(start.status).toBe(200);
                const result = await until(owner, invocationId), moved = ['current', 'other'].includes(mode) || !group && mode === 'shared';
                if (moved) {
                    const chatId = mode === 'current' ? newName : 'Story';
                    expect(result).toMatchObject({ state: 'done', result: '', requiresReview: true, reviewTarget: { chatId, ...(group ? { groupId: 'Readers' } : { avatar: 'Aria.png' }) } });
                    expect(fs.existsSync(path.join(directory, oldFileName + '.jsonl'))).toBe(false);
                    expect(fs.readFileSync(path.join(directory, newName + '.jsonl'))).toEqual(before);
                    if (group) expect(getGroupSync(session, 'Readers').group).toMatchObject({ chat_id: chatId, chats: mode === 'current' ? ['Other', newName] : ['Story', newName] });
                    else expect(readCharacterSync(session, 'Aria').raw.chat).toBe(chatId);
                } else {
                    expect(result).toMatchObject({ state: mode === 'same' ? 'done' : 'error' });
                    expect(result.requiresReview).not.toBe(true);
                }
                expect(await poll(owner, invocationId)).not.toHaveProperty('reviewTarget');
            }
        } finally { if (active) fail(active.record, 'validation', 'Fixture finished before dispatch.'); }
        if (!['current', 'other'].includes(mode) && (group || mode !== 'shared')) {
            expect(fs.readFileSync(path.join(directory, oldFileName + '.jsonl'))).toEqual(before);
            expect(fs.readFileSync(descriptor)).toEqual(original);
        }
    });
});

describe('browser Slash tempchat', () => {
    const selection = { temporary: true };
    const live = ['dom', 'network', 'data', 'live-chat'];
    test.each(['empty', 'character', 'group', 'denied', 'pipeline', 'reset', 'close'])('leaves saved targets unchanged: %s', async mode => {
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', chat: 'Story' } });
        createChat(session, 'Aria', 'Story', 'Greeting', 'Aria');
        const file = resolveChatPath(session, 'Aria', 'Story'), group = path.join(directories.groupChats, 'Story.jsonl');
        fs.writeFileSync(path.join(directories.groups, 'Readers.json'), JSON.stringify({ name: 'Readers', members: ['Aria.png'], chats: ['Story'], chat_id: 'Story' }));
        fs.writeFileSync(group, JSON.stringify({ name: 'Aria', original_avatar: 'Aria.png', mes: 'First' }));
        const before = [file, group].map(f => fs.readFileSync(f));
        const target = mode === 'empty' ? {} : mode === 'reset' || mode === 'close' ? selection : mode === 'group' ? { groupId: 'Readers', chatId: 'Story' } : { characterId: 'Aria', chatId: 'Story' };
        const owner = await admitted(mode === 'denied' ? ['dom', 'network'] : undefined, target);
        const invocationId = crypto.randomUUID(), command = mode === 'close' ? '/closechat' : '/tempchat' + (mode === 'pipeline' ? ' | /setglobalvar key=controlled forbidden' : '');
        const start = await rpc(owner, 'slash.start', { invocationId, command, commands: [] });
        if (mode === 'denied') expect(start.status).toBe(403);
        else {
            expect(start.status).toBe(200);
            const result = await until(owner, invocationId);
            if (mode === 'pipeline') {
                expect(result).toMatchObject({ state: 'error', requiresReview: true });
                expect(result).not.toHaveProperty('reviewTarget');
                expect(globalValue()).toBe('before');
            } else expect(result).toMatchObject({ state: 'done', requiresReview: true, reviewTarget: mode === 'close' ? { close: true } : selection });
            expect(await poll(owner, invocationId)).not.toHaveProperty('reviewTarget');
        }
        expect([file, group].map(f => fs.readFileSync(f))).toEqual(before);
    });
    test('separates the Assistant plan from idle and durable selections and requires live approval', async () => {
        const owner = await admitted(undefined, selection);
        const plan = query => request('/tavern-helper/browser/plan' + query);
        expect((await plan('')).body.planDigest).not.toBe(owner.planDigest);
        for (const invalid of ['temporary=false', 'temporary=true&characterId=Aria', 'temporary=true&groupId=Readers&chatId=Story']) expect((await plan('?' + invalid)).status).toBe(400);
        expect((await rpc(owner, 'chat.create', { messages: [{ role: 'user', message: 'Forbidden' }] })).status).toBe(403);
    });
    test('keeps Assistant rows and variable receipts private, rejects stale writes and starts clean', async () => {
        const owner = await admitted(live, selection);
        const read = async operation => (await rpc(owner, operation, {})).body.result;
        expect(await read('characters.snapshot')).toMatchObject({ temporary: true });
        expect(await read('chat.snapshot')).toMatchObject({ temporary: true, bound: true, chat: [{ extra: { type: 'assistant_note' } }] });
        const initial = (await read('macro.snapshot')).chat;
        const edit = { scope: 'chat', expectedRevision: initial.revision, variables: { topic: 'ephemeral_marker_762' } };
        expect((await rpc(owner, 'macro.commit', edit)).body.result).toMatchObject({ requiresReview: false, variables: edit.variables });
        const args = { invocationId: crypto.randomUUID(), text: 'Hello {{char}} {{getvar::topic}}', options: {} };
        expect((await rpc(owner, 'messages.user', args)).status).toBe(200);
        const first = await until(owner, args.invocationId);
        if (first.state === 'error') throw Error(JSON.stringify(first.error));
        expect(first).toMatchObject({ state: 'callback', event: 'message_sent', args: [1], manualMessage: { message: { mes: 'Hello Assistant ephemeral_marker_762' } } });
        await ack(owner, args.invocationId, first);
        const rendered = await until(owner, args.invocationId);
        expect(rendered).toMatchObject({ state: 'callback', event: 'user_message_rendered', args: [1] });
        await ack(owner, args.invocationId, rendered);
        const done = await until(owner, args.invocationId);
        expect(done).toMatchObject({ state: 'done', result: first.manualMessage.message });
        expect((await rpc(owner, 'messages.user', args)).body.result).toEqual(done);
        expect((await rpc(owner, 'chat.create', { messages: [{ role: 'assistant', message: 'Reply' }] })).body.result).toMatchObject({ requiresReview: false });
        expect((await read('chat.snapshot')).chat.map(row => row.name)).toEqual(['SillyTavern System', first.manualMessage.message.name, 'Assistant']);
        const invocationId = crypto.randomUUID();
        await rpc(owner, 'slash.start', { invocationId, command: '/setvar key=topic updated | /getvar topic', commands: [] });
        const local = await until(owner, invocationId);
        if (local.state === 'error') throw Error(JSON.stringify(local.error));
        expect(local).toMatchObject({ state: 'done', result: { pipe: 'updated' } });
        expect((await rpc(owner, 'macro.commit', edit)).body.error).toMatchObject({ code: 'conflict' });
        stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
        const next = await admitted(live, selection);
        expect((await rpc(next, 'chat.snapshot', {})).body.result.chat).toHaveLength(1);
        expect((await rpc(next, 'macro.snapshot', {})).body.result.chat.variables).toEqual({});
        for (const name of fs.readdirSync(root, { recursive: true }).filter(name => /\.jsonl?$/.test(name))) {
            expect(fs.readFileSync(path.join(root, name), 'utf8')).not.toContain('ephemeral_marker_762');
        }
    });
});

describe('browser Slash closechat', () => {
    test.each(['character', 'group', 'card', 'empty', 'pipeline', 'denied'])('closes only the review target: %s', async mode => {
        const group = mode === 'group';
        const selection = mode === 'empty' ? {} : group ? { groupId: 'Readers', chatId: 'Story' }
            : { characterId: 'Aria', ...(mode === 'card' ? {} : { chatId: 'Story' }) };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', chat: 'Story' } });
        const descriptor = group ? path.join(directories.groups, 'Readers.json') : path.join(directories.characters, 'Aria.png');
        const file = group ? path.join(directories.groupChats, 'Story.jsonl') : resolveChatPath(session, 'Aria', 'Story');
        if (group) {
            fs.writeFileSync(descriptor, JSON.stringify({ name: 'Readers', members: ['Aria.png'], chats: ['Story'], chat_id: 'Story' }));
            fs.writeFileSync(file, JSON.stringify({ name: 'Aria', original_avatar: 'Aria.png', mes: 'Greeting' }));
        } else createChat(session, 'Aria', 'Story', 'Greeting', 'Aria');
        const before = fs.readFileSync(file), savedOwner = fs.readFileSync(descriptor);
        const owner = await admitted(mode === 'denied' ? ['dom', 'network'] : undefined, selection);
        const invocationId = crypto.randomUUID();
        const command = '/closechat' + (mode === 'pipeline' ? ' | /setglobalvar key=controlled forbidden' : mode === 'empty' ? ' | /pass continued' : '');
        const start = await rpc(owner, 'slash.start', { invocationId, command, commands: [] });
        if (mode === 'denied') expect(start.status).toBe(403);
        else {
            expect(start.status).toBe(200);
            const terminal = await until(owner, invocationId);
            if (mode === 'pipeline') {
                expect(terminal).toMatchObject({ state: 'error', requiresReview: true });
                expect(terminal).not.toHaveProperty('reviewTarget');
                expect(globalValue()).toBe('before');
            } else if (mode === 'empty') {
                expect(terminal).toMatchObject({ state: 'done', result: { pipe: 'continued' } });
                expect(terminal.requiresReview).not.toBe(true);
            } else expect(terminal).toMatchObject({ state: 'done', result: { pipe: '' }, requiresReview: true, reviewTarget: { close: true } });
            expect(await poll(owner, invocationId)).not.toHaveProperty('reviewTarget');
        }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(descriptor)).toEqual(savedOwner);
    });
});

describe('browser Slash checkpoint handoff', () => {
    test.each([false, true].flatMap(group => ['go', 'exit', 'branch', 'missing', 'same', 'pipeline', 'denied', 'invalid'].map(mode => [group, mode])))('group=%s %s', async (group, mode) => {
        const selection = group ? { groupId: 'Readers', chatId: 'Story' } : { characterId: 'Aria', chatId: 'Story' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria', chat: 'Story' } });
        const descriptor = path.join(directories.groups, 'Readers.json');
        if (group) fs.writeFileSync(descriptor, JSON.stringify({ name: 'Readers', members: ['Aria.png'], chats: ['Story', 'Opening'], chat_id: 'Story' }));
        const file = group ? path.join(directories.groupChats, 'Story.jsonl') : resolveChatPath(session, 'Aria', 'Story');
        const directory = path.dirname(file);
        fs.mkdirSync(directory, { recursive: true });
        const link = mode === 'same' ? 'Story' : mode === 'missing' ? 'Missing' : mode === 'invalid' ? '../bad' : 'Opening';
        const row = { name: 'Aria', mes: 'Hello', original_avatar: 'Aria.png', extra: { bookmark_link: link, branches: ['Older'] } };
        const before = [{ chat_metadata: { main_chat: 'Opening' } }, row, { ...row, mes: 'Later', extra: {} }].map(value => JSON.stringify(value)).join('\n');
        fs.writeFileSync(file, before);
        fs.writeFileSync(path.join(directory, 'Opening.jsonl'), before);
        if (group && mode === 'missing') fs.writeFileSync(path.join(directory, 'Missing.jsonl'), before);
        const branching = mode === 'branch' || mode === 'pipeline';
        const owner = await admitted(mode === 'denied' ? ['dom', 'network'] : undefined, selection);
        const invocationId = crypto.randomUUID();
        const command = branching ? '/pass 0 | /branch-create' + (mode === 'pipeline' ? ' | /setglobalvar key=controlled forbidden' : '')
            : mode === 'exit' ? '/checkpoint-exit' : '/checkpoint-go mesId=0 1';
        const input = { invocationId, command, commands: [] };
        const started = await rpc(owner, 'slash.start', input);
        if (mode === 'denied') { expect(started.status).toBe(403); return; }
        expect(started.status).toBe(200);
        const result = await until(owner, invocationId);
        const expected = branching ? 'Story - Branch #1' : mode === 'missing' ? '' : link;
        const switching = ['go', 'exit', 'branch'].includes(mode);
        if (mode === 'invalid' || mode === 'pipeline') expect(result.state).toBe('error');
        else expect(result).toMatchObject({ state: 'done', result: { pipe: expected } });
        if (switching) {
            expect(result).toMatchObject({ requiresReview: true, reviewTarget: { ...(group ? { groupId: 'Readers' } : { avatar: 'Aria.png' }), chatId: expected, selectRevision: expect.stringMatching(/^[a-f0-9]{64}$/) } });
            if (group) expect(result.reviewTarget.selectRevision).toBe(crypto.createHash('sha256').update(fs.readFileSync(descriptor)).digest('hex'));
        } else expect(result).not.toHaveProperty('reviewTarget');
        const { reviewTarget, ...observation } = result;
        expect(await poll(owner, invocationId)).toEqual(observation);
        if (switching || mode === 'pipeline') {
            expect(result.requiresReview).toBe(true);
            expect((await rpc(owner, 'slash.start', input)).status).toBe(409);
        } else if (mode !== 'invalid') expect(result.requiresReview).not.toBe(true);
        if (branching) {
            const rows = path => fs.readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
            expect(rows(file)[1].extra).toEqual({ bookmark_link: link, branches: ['Older', expected] });
            expect(rows(path.join(directory, expected + '.jsonl'))).toEqual([expect.objectContaining({ chat_metadata: expect.objectContaining({ main_chat: 'Story' }) }), row]);
            expect(fs.readdirSync(directory).filter(name => name.includes('Branch #'))).toEqual([expected + '.jsonl']);
            expect(globalValue()).toBe('before');
        } else expect(fs.readFileSync(file, 'utf8')).toBe(before);
        if (group) expect(JSON.parse(fs.readFileSync(descriptor, 'utf8'))).toMatchObject({ chat_id: 'Story', chats: ['Story', 'Opening', ...(branching ? [expected] : [])] });
    });
});

describe('browser Slash checkpoint parent', () => {
    test.each([false, true])('preserves the selected legacy filename and requires data approval=%s', async permitted => {
        const selected = { characterId: 'Aria', chatId: 'Prologue Checkpoint #2' };
        await saveCharacter(session, { characterId: 'Aria', card: { name: 'Aria' } });
        createChat(session, selected.characterId, selected.chatId, 'Hello', 'Aria');
        const file = resolveChatPath(session, selected.characterId, selected.chatId), before = fs.readFileSync(file);
        const owner = await admitted(permitted ? ['dom', 'network', 'data'] : ['dom', 'network'], selected);
        const invocationId = crypto.randomUUID();
        const input = { invocationId, command: '/checkpoint-parent', commands: [] };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(permitted ? 200 : 403);
        if (permitted) {
            const done = await until(owner, invocationId);
            expect(done).toMatchObject({ state: 'done', result: { pipe: 'Prologue' } });
            expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(done);
        }
        expect(fs.readFileSync(file)).toEqual(before);
    });
});

describe('managed /ask user publication', () => {
    const selected = { characterId: 'Aria', chatId: 'Story' };
    async function prepare() {
        const settings = readSettings(directories);
        settings.extension_settings.character_allowed_regex = ['Aria.png'];
        settings.power_user.personas = { 'writer.png': 'Writer', 'other.png': 'Other' };
        writeSettings(directories, settings);
        await saveCharacter(session, { characterId: selected.characterId, card: { name: 'Aria', extensions: { regex_scripts: [
            { id: 'slash', scriptName: 'Slash', placement: [3], findRegex: '/raw/g', replaceString: 'intermediate', trimStrings: [] },
            { id: 'user', scriptName: 'User', placement: [1], findRegex: '/intermediate/g', replaceString: 'Hello {{char}}', trimStrings: [] },
        ] } } });
        createChat(session, selected.characterId, selected.chatId, 'Greeting', 'Aria');
        return resolveChatPath(session, selected.characterId, selected.chatId);
    }
    test('uses the original card slash then user regex without extracting /send bias or authorizing generation', async () => {
        const file = await prepare(), owner = await admitted(['dom', 'network', 'data', 'live-chat'], selected);
        const text = '  raw {{bias "steer"}}  ';
        async function publish(options, index) {
            const invocationId = crypto.randomUUID(), args = { invocationId, text, options };
            expect((await rpc(owner, 'messages.user', args)).status).toBe(200);
            const saved = await until(owner, invocationId);
            expect(saved).toMatchObject({ state: 'callback', event: 'message_sent', args: [index] });
            await ack(owner, invocationId, saved);
            const rendered = await until(owner, invocationId);
            expect(rendered).toMatchObject({ state: 'callback', event: 'user_message_rendered', args: [index] });
            await ack(owner, invocationId, rendered);
            const done = await until(owner, invocationId);
            expect(done).toMatchObject({ state: 'done', result: saved.manualMessage.message });
            expect((await rpc(owner, 'messages.user', args)).body.result).toEqual(done);
            return done.result;
        }
        const question = await publish({ ask: 'true' }, 1);
        expect(question).toMatchObject({ name: 'Slash control', is_user: true, is_system: false, mes: 'Hello Aria {{bias "steer"}}' });
        expect(question.extra).not.toHaveProperty('bias');
        expect(await rpc(owner, 'generation.start', { invocationId: crypto.randomUUID(), method: 'sourceOrdinary', config: { type: 'normal', input: '', dryRun: false } }))
            .toMatchObject({ status: 403, body: { error: { code: 'confirmation_required' } } });
        const ordinary = await publish({}, 2);
        expect(ordinary).toMatchObject({ mes: 'raw', extra: { bias: ' steer' } });
        const direct = await publish({ name: 'Writer', avatar: 'other.png', messageBias: '', at: '-1' }, 3);
        expect(direct).toMatchObject({ name: 'Writer', force_avatar: '/thumbnail?type=persona&file=other.png', mes: text });
        expect(direct.extra).not.toHaveProperty('bias');
        const inserted = await publish({ name: 'Writer', avatar: 'missing.png', messageBias: '  pinned  ', compact: 'true', at: '0' }, 0);
        expect(inserted).toMatchObject({ mes: 'raw', extra: { bias: '  pinned  ', isSmallSys: true } });
        expect(inserted).not.toHaveProperty('force_avatar');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows[1]).toEqual(inserted);
        expect(rows.slice(3)).toEqual([question, ordinary, direct]);
    });
    test('keeps escaped direct user macros literal without executing a second expansion', async () => {
        const file = await prepare(), settings = readSettings(directories);
        settings.power_user.experimental_macro_engine = true;
        writeSettings(directories, settings);
        const owner = await admitted(['dom', 'network', 'data', 'live-chat'], selected);
        const invocationId = crypto.randomUUID(), text = String.raw`\{\{incglobalvar::send_probe\}\}`;
        const args = { invocationId, text, options: { messageBias: '' } };
        expect((await rpc(owner, 'messages.user', args)).status).toBe(200);
        const saved = await until(owner, invocationId);
        expect(saved).toMatchObject({ state: 'callback', event: 'message_sent', args: [1], manualMessage: { message: { mes: '{{incglobalvar::send_probe}}' } } });
        await ack(owner, invocationId, saved);
        const rendered = await until(owner, invocationId);
        expect(rendered).toMatchObject({ state: 'callback', event: 'user_message_rendered', args: [1] });
        await ack(owner, invocationId, rendered);
        const done = await until(owner, invocationId);
        expect(done).toMatchObject({ state: 'done', result: saved.manualMessage.message });
        expect(readChat(file).at(-1).mes).toBe('{{incglobalvar::send_probe}}');
        expect(readSettings(directories).extension_settings.variables?.global?.send_probe).toBeUndefined();
        expect((await rpc(owner, 'messages.user', args)).body.result).toEqual(done);
    });
    test('rejects nonliteral, mixed and cross-role ask and direct options before any message or macro effect', async () => {
        const file = await prepare(), before = fs.readFileSync(file), owner = await admitted(undefined, selected);
        const args = { invocationId: crypto.randomUUID(), text: '{{setglobalvar::controlled::forbidden}}' };
        for (const [role, options] of [
            ['user', { ask: true }], ['user', { ask: 'false' }], ['user', { ask: 'TRUE' }], ['user', { ask: null }],
            ['user', { ask: 'true', name: '' }], ['user', { ask: 'true', at: '0' }], ['user', { ask: 'true', compact: 'false' }],
            ['assistant', { ask: 'true' }], ['narrator', { ask: 'true' }], ['comment', { ask: 'true' }],
            ['user', { messageBias: false }], ['user', { messageBias: '', ask: 'true' }], ['user', { messageBias: '', at: '0.5' }],
            ['user', { messageBias: '', compact: 'yes' }], ['assistant', { messageBias: '' }], ['comment', { messageBias: '' }],
        ]) {
            expect(await rpc(owner, `messages.${role}`, { ...args, options })).toMatchObject({ status: 400, body: { error: { code: 'validation' } } });
        }
        expect(globalValue()).toBe('before');
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('requires the same data approval as an ordinary user message', async () => {
        const file = await prepare(), before = fs.readFileSync(file), owner = await admitted(['dom', 'network'], selected);
        for (const options of [{}, { ask: 'true' }]) {
            expect((await rpc(owner, 'messages.user', { invocationId: crypto.randomUUID(), text: 'raw', options })).status).toBe(403);
        }
        expect(fs.readFileSync(file)).toEqual(before);
    });
});

describe('approved browser Slash message notification through independently connected audio', () => {
    const selected = { characterId: 'Sound', chatId: 'notification' };
    const empty = () => ({ src: '', title: '', playing: false, progress: 0 });
    async function fixture(capabilities) {
        await saveCharacter(session, { characterId: selected.characterId, card: { name: 'Sound', first_mes: '' } });
        createChat(session, selected.characterId, selected.chatId, 'Hello', 'Sound');
        const owner = await admitted(capabilities, selected), opened = await request('/tavern-helper/audio/player', 'POST', selected);
        expect(opened.status).toBe(200); return { owner, player: opened.body };
    }
    async function audioPoll(player) {
        const result = await request('/tavern-helper/audio/player/poll', 'POST', { playerId: player.playerId, configurationVersion: player.configurationVersion, telemetry: { bgm: empty(), ambient: empty() } });
        expect(result.status).toBe(200); return result.body;
    }
    async function sound(player) {
        for (let attempt = 0; attempt < 100; attempt++) {
            const result = await audioPoll(player); if (result.commands.length) return result.commands[0]; await sleep(2);
        }
        throw Error('Approved Slash did not enqueue a sound.');
    }
    test.each(['beep', 'ding'])('/%s needs a real player receipt and a repeated Slash ID never plays twice or retires approval', async name => {
        const { owner, player } = await fixture(), invocationId = crypto.randomUUID(), before = fs.readFileSync(path.join(root, 'settings.json'));
        const input = { invocationId, command: `/${name}`, commands: [] };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const command = await sound(player); expect(command.action).toBe('message-sound');
        expect((await audioPoll(player)).commands).toEqual([]); expect(await poll(owner, invocationId)).toMatchObject({ state: 'pending' });
        const receipt = { playerId: player.playerId, commandId: command.id, ok: true, current: empty() };
        expect((await request('/tavern-helper/audio/player/ack', 'POST', receipt)).status).toBe(200);
        const done = await until(owner, invocationId); expect(done).toMatchObject({ state: 'done', result: { pipe: '' } }); expect(done.requiresReview).toBeUndefined();
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(done); expect((await audioPoll(player)).commands).toEqual([]);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });
    test('a connected player does not grant unapproved browser account-data access', async () => {
        const { owner, player } = await fixture(['dom', 'network']);
        expect((await rpc(owner, 'slash.start', { invocationId: crypto.randomUUID(), command: '/beep', commands: [] })).status).toBe(403);
        expect((await audioPoll(player)).commands).toEqual([]);
    });
    test('browser cancellation fences queued notification delivery without later writes', async () => {
        const { owner, player } = await fixture(), invocationId = crypto.randomUUID();
        expect((await rpc(owner, 'slash.start', { invocationId, command: '/beep | /setglobalvar key=controlled forbidden', commands: [] })).status).toBe(200);
        expect((await rpc(owner, 'slash.cancel', { invocationId })).body.result).toEqual({ stopped: true });
        expect((await audioPoll(player)).commands).toEqual([]); expect(await until(owner, invocationId)).toMatchObject({ state: 'error' });
        expect(globalValue()).toBe('before');
    });
});

describe('managed tokenizer selection through the resource route', () => {
    test('persists a changed selection and fences the approved realm before more source commands', async () => {
        const owner = await admitted(), before = readSettings(directories), invocationId = crypto.randomUUID();
        const admission = await rpc(owner, 'tokenizer.select', { invocationId, name: 'Mistral Nem' });
        expect(admission.status).toBe(200);
        const done = admission.body.result.state === 'pending' ? await until(owner, invocationId) : admission.body.result;
        expect(done).toMatchObject({ state: 'done', result: 'nemo', requiresReview: true });
        expect(readSettings(directories)).toEqual({ ...before, power_user: { ...before.power_user, tokenizer: 17 } });
        const late = await rpc(owner, 'slash.start', { invocationId: crypto.randomUUID(), command: '/setglobalvar key=controlled forbidden', commands: [] });
        expect(late.status).toBe(409); expect(globalValue()).toBe('before');
    });
    test('current, already selected and unmatched names preserve settings and source approval', async () => {
        const owner = await admitted(), before = fs.readFileSync(path.join(root, 'settings.json'));
        for (const [name, expected] of [['', 'best_match'], ['best_match', 'best_match'], ['z'.repeat(50), '']]) {
            const invocationId = crypto.randomUUID(), admission = await rpc(owner, 'tokenizer.select', { invocationId, name });
            expect(admission.status).toBe(200);
            let done = admission.body.result;
            while (done.state === 'pending' || done.state === 'callback') {
                if (done.state === 'callback') await ack(owner, invocationId, done);
                done = await until(owner, invocationId);
            }
            expect(done).toMatchObject({ state: 'done', result: expected }); expect(done.requiresReview).toBeUndefined();
            const duplicate = await rpc(owner, 'tokenizer.select', { invocationId, name });
            expect(duplicate.status).toBe(200); expect(duplicate.body.result).toEqual(done);
            expect((await rpc(owner, 'tokenizer.select', { invocationId, name: 'gpt2' })).status).toBe(409);
        }
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        const invocationId = crypto.randomUUID();
        expect((await rpc(owner, 'slash.start', { invocationId, command: '/pass approved', commands: [] })).status).toBe(200);
        expect(await until(owner, invocationId)).toMatchObject({ state: 'done', result: { pipe: 'approved' } });
    });
    test('refuses tokenizer selection without the approved data capability', async () => {
        const owner = await admitted(['dom', 'network']), before = fs.readFileSync(path.join(root, 'settings.json'));
        expect((await rpc(owner, 'tokenizer.select', { invocationId: crypto.randomUUID(), name: 'gpt2' })).status).toBe(403);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });
});

describe('owner-bound native Slash callback controls through the resource route', () => {
    test('initial pause fences the first native write and exact duplicate admission never resets it', async () => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const input = { invocationId, command: '/setglobalvar key=controlled after | /browsergate', commands: [{ commandId: 'browsergate', name: 'browsergate', names: ['browsergate'] }], controllerState: { paused: true, reason: 'initial source pause' } };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        await expectPaused(owner, invocationId);
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200); await expectPaused(owner, invocationId);
        expect((await rpc(owner, 'slash.start', { ...input, controllerState: { paused: false, reason: 'changed' } })).status).toBe(409);
        expect((await control(owner, invocationId, 1, 'continue', 'first continue')).body.result).toEqual({ sequence: 1, paused: false });
        const callback = await until(owner, invocationId);
        expect(callback).toMatchObject({ state: 'callback', args: { _abortController: { paused: false, reason: 'first continue' } } });
        expect(globalValue()).toBe('after');
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(callback);
        await ack(owner, invocationId, callback); expect(await until(owner, invocationId)).toMatchObject({ state: 'done' });
    });

    test('an initially paused invocation can be cancelled without ever publishing its first write', async () => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        expect((await rpc(owner, 'slash.start', { invocationId, command: '/setglobalvar key=controlled forbidden', commands: [], controllerState: { paused: true, reason: '' } })).status).toBe(200);
        await expectPaused(owner, invocationId);
        expect((await rpc(owner, 'slash.cancel', { invocationId })).body.result).toEqual({ stopped: true });
        expect(await until(owner, invocationId)).toMatchObject({ state: 'error' });
        expect((await control(owner, invocationId, 1, 'continue')).status).toBe(409); expect(globalValue()).toBe('before');
    });

    test('validates initial controller fields before admission and accepts a source whitespace-only pipeline', async () => {
        const owner = await admitted();
        const invalid = [null, [], {}, { paused: true }, { paused: 'true', reason: '' }, { paused: true, reason: null }, { paused: true, reason: 'x'.repeat(4097) }, { paused: true, reason: 'bad\0reason' }, { paused: true, reason: '', extra: true }];
        for (const controllerState of invalid) {
            const response = await rpc(owner, 'slash.start', { invocationId: crypto.randomUUID(), command: '/setglobalvar key=controlled forbidden', commands: [], controllerState });
            expect(response.status).toBe(400); expect(response.body.error.code).toBe('validation');
        }
        expect(globalValue()).toBe('before');
        const invocationId = crypto.randomUUID();
        expect((await rpc(owner, 'slash.start', { invocationId, command: '  \n ', commands: [], controllerState: { paused: false, reason: '' } })).status).toBe(200);
        expect(await until(owner, invocationId)).toMatchObject({ state: 'done', result: { pipe: '' } });
        expect(globalValue()).toBe('before');
    });

    test('acknowledging a paused source callback cannot run the next native variable write until continue', async () => {
        const owner = await admitted(), { invocationId, callback } = await suspended(owner);
        expect((await control(owner, invocationId, 1, 'pause', 'source callback paused')).body.result).toEqual({ sequence: 1, paused: true });
        await ack(owner, invocationId, callback);
        await expectPaused(owner, invocationId);
        const continued = await control(owner, invocationId, 2, 'continue', 'source callback continued');
        expect(continued.status).toBe(200);
        expect(continued.body.result).toEqual({ sequence: 2, paused: false });
        expect(await until(owner, invocationId)).toMatchObject({ state: 'done' });
        expect(globalValue()).toBe('after');
    });

    test('cancellation stays independent of pause and prevents any late native write', async () => {
        const owner = await admitted(), { invocationId, callback } = await suspended(owner);
        expect((await control(owner, invocationId, 1, 'pause')).status).toBe(200);
        await ack(owner, invocationId, callback);
        await expectPaused(owner, invocationId);
        const cancelled = await rpc(owner, 'slash.cancel', { invocationId });
        expect(cancelled.body.result).toEqual({ stopped: true });
        expect((await control(owner, invocationId, 2, 'continue')).status).toBe(409);
        expect((await control(owner, invocationId, 1, 'pause')).status).toBe(409);
        expect(await until(owner, invocationId)).toMatchObject({ state: 'error' });
        await sleep(25);
        expect(globalValue()).toBe('before');
    });

    test('only the latest exact repeat observes a receipt, and conflicts never consume sequence or change native signal', async () => {
        const owner = await admitted(), { invocationId, callback } = await suspended(owner, '/browsergate | /browsergate | /setglobalvar key=controlled after');
        const paused = await control(owner, invocationId, 1, 'pause', 'original pause');
        expect(paused.status).toBe(200);
        expect((await control(owner, invocationId, 1, 'pause', 'original pause')).body.result).toEqual(paused.body.result);
        expect((await control(owner, invocationId, 1, 'continue', 'original pause')).status).toBe(409);
        expect((await control(owner, invocationId, 1, 'pause', 'different reason')).status).toBe(409);
        expect((await control(owner, invocationId, 3, 'continue')).status).toBe(409);
        expect((await control(owner, invocationId, 2, 'continue', 'accepted continuation')).body.result).toEqual({ sequence: 2, paused: false });
        await ack(owner, invocationId, callback);
        const second = await until(owner, invocationId);
        expect(second).toMatchObject({ state: 'callback', args: { _abortController: { paused: false, aborted: false, reason: 'accepted continuation' } } });
        expect((await control(owner, invocationId, 1, 'pause', 'original pause')).status).toBe(409);
        expect((await control(owner, invocationId, 2, 'continue', 'accepted continuation')).body.result).toEqual({ sequence: 2, paused: false });
        expect((await control(owner, invocationId, 3, 'pause', 'final pause')).body.result).toEqual({ sequence: 3, paused: true });
        await ack(owner, invocationId, second);
        await expectPaused(owner, invocationId);
        expect((await control(owner, invocationId, 4, 'continue', 'finish')).body.result).toEqual({ sequence: 4, paused: false });
        expect(await until(owner, invocationId)).toMatchObject({ state: 'done' });
        expect(globalValue()).toBe('after');
        expect((await control(owner, invocationId, 4, 'continue', 'finish')).status).toBe(409);
        expect((await control(owner, invocationId, 5, 'pause')).status).toBe(409);
    });

    test('strict field validation and unknown invocation failures do not consume the next sequence', async () => {
        const owner = await admitted(), { invocationId, callback } = await suspended(owner);
        const valid = { invocationId, sequence: 1, action: 'pause', reason: '' };
        const invalid = [
            ...[undefined, null, 0, -1, 1.5, '1', 10001, Number.MAX_SAFE_INTEGER + 1].map(sequence => ({ ...valid, sequence })),
            ...[undefined, null, '', 'abort', true].map(action => ({ ...valid, action })),
            ...[undefined, null, 3, {}, 'x'.repeat(4097), 'nul\0reason'].map(reason => ({ ...valid, reason })),
            { ...valid, invocationId: '' }, { ...valid, invocationId: 'foreign invocation' },
            { ...valid, extra: true }, { ...valid, paused: true },
        ];
        for (const input of invalid) {
            const result = await rpc(owner, 'slash.control', input);
            expect(result.status).toBe(400);
            expect(result.body.error.code).toBe('validation');
        }
        expect((await control(owner, crypto.randomUUID(), 1, 'pause')).status).toBe(404);
        expect((await control(owner, invocationId, 2, 'continue')).status).toBe(409);
        expect((await rpc(owner, 'slash.control', valid)).body.result).toEqual({ sequence: 1, paused: true });
        await ack(owner, invocationId, callback);
        await expectPaused(owner, invocationId);
        expect((await control(owner, invocationId, 2, 'continue', 'x'.repeat(4096))).status).toBe(200);
        expect(await until(owner, invocationId)).toMatchObject({ state: 'done' });
        expect(globalValue()).toBe('after');
    });

    test('foreign and unknown owners cannot control or inspect a known invocation', async () => {
        const owner = await admitted(), { invocationId, callback } = await suspended(owner);
        for (const foreign of [{ ...owner, ownerId: crypto.randomUUID() }, { ...owner, executionId: crypto.randomUUID() }]) {
            for (const id of [invocationId, crypto.randomUUID()]) {
                for (const operation of ['slash.control', 'slash.poll']) {
                    const args = operation === 'slash.control' ? { invocationId: id, sequence: 1, action: 'pause', reason: 'foreign' } : { invocationId: id };
                    const result = await rpc(foreign, operation, args);
                    expect(result.status).toBe(409);
                    expect(result.body.result).toBeUndefined();
                    expect(JSON.stringify(result.body)).not.toContain(callback.callbackId);
                    expect(JSON.stringify(result.body)).not.toContain('controlSource');
                }
            }
        }
        expect((await control(owner, invocationId, 1, 'pause')).body.result).toEqual({ sequence: 1, paused: true });
        expect((await rpc(owner, 'slash.cancel', { invocationId })).body.result).toEqual({ stopped: true });
        expect(globalValue()).toBe('before');
    });

    test('controls require explicit data approval before exposing invocation existence', async () => {
        const owner = await admitted(['dom', 'network']);
        const result = await control(owner, crypto.randomUUID(), 1, 'pause');
        expect(result.status).toBe(403);
        expect(result.body.result).toBeUndefined();
        expect(globalValue()).toBe('before');
    });

    test.each(['source drift', 'owner disposal'])('%s fences a paused invocation without a late write or continuation', async mode => {
        const owner = await admitted(), { invocationId, callback } = await suspended(owner);
        expect((await control(owner, invocationId, 1, 'pause')).status).toBe(200);
        await ack(owner, invocationId, callback);
        await expectPaused(owner, invocationId);
        if (mode === 'source drift') fs.writeFileSync(path.join(extension, 'index.js'), 'globalThis.unreviewedControlEntry = true;');
        else expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
        expect((await control(owner, invocationId, 2, 'continue')).status).toBe(409);
        await sleep(25);
        expect(globalValue()).toBe('before');
    });
});

describe('bounded native Slash root progress through the resource route', () => {
    test('coalesces real command progress, freezes while paused, and observes final completion without replay or durable telemetry', async () => {
        const owner = await admitted();
        const command = '/setglobalvar key=controlled 1 | /incglobalvar controlled | /browsergate | /incglobalvar controlled | /browsergate | /getglobalvar controlled';
        const { invocationId, callback } = await suspended(owner, command);
        expect(callback.progress).toMatchObject({ done: 2, total: 6 });
        expect(Number.isSafeInteger(callback.progress.sequence)).toBe(true);
        expect(callback.progress.sequence).toBeGreaterThan(1);
        expect(globalValue()).toBe(2);
        const input = { invocationId, command, commands: [{ commandId: 'browsergate', name: 'browsergate', names: ['browsergate'] }] };
        expect(await poll(owner, invocationId)).toEqual(callback);
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(callback);
        expect(globalValue()).toBe(2);
        expect((await control(owner, invocationId, 1, 'pause')).status).toBe(200);
        await ack(owner, invocationId, callback);
        await sleep(25);
        const paused = await poll(owner, invocationId);
        expect(paused).toEqual({ state: 'pending', progress: callback.progress });
        expect(await poll(owner, invocationId)).toEqual(paused);
        expect(globalValue()).toBe(2);
        expect((await control(owner, invocationId, 2, 'continue')).status).toBe(200);
        const second = await until(owner, invocationId);
        expect(second).toMatchObject({ state: 'callback', progress: { done: 4, total: 6 } });
        expect(second.progress.sequence).toBeGreaterThan(callback.progress.sequence);
        expect(globalValue()).toBe(3);
        await ack(owner, invocationId, second);
        const done = await until(owner, invocationId);
        expect(done).toMatchObject({ state: 'done', result: { pipe: '3' }, progress: { done: 6, total: 6 } });
        expect(done.progress.sequence).toBeGreaterThan(second.progress.sequence);
        expect(Number.isSafeInteger(done.progress.sequence)).toBe(true);
        expect(await poll(owner, invocationId)).toEqual(done);
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(done);
        expect(globalValue()).toBe(3);
        const receipt = admitBrowserExecutionOperation(session, identity(owner), { requestId: `slash:start:${invocationId}`, operation: 'slash.start', args: input });
        expect(receipt).toMatchObject({ dispatchAuthorized: false, status: 'done', result: { state: 'done', result: { pipe: '3' } } });
        expect(receipt.result).not.toHaveProperty('progress');
    });

    test('literal run bodies relay root progress and pause before their next native write', async () => {
        const owner = await admitted();
        const { invocationId, callback } = await suspended(owner, '/run {: /pass nested-start | /browsergate | /setglobalvar key=controlled nested-finished :} | /browsergate | /getglobalvar controlled');
        expect(callback.progress).toMatchObject({ done: 1, total: 6 });
        expect(globalValue()).toBe('before');
        expect((await control(owner, invocationId, 1, 'pause')).status).toBe(200);
        await ack(owner, invocationId, callback);
        await expectPaused(owner, invocationId);
        expect((await poll(owner, invocationId)).progress).toEqual(callback.progress);
        expect((await control(owner, invocationId, 2, 'continue')).status).toBe(200);
        const outer = await until(owner, invocationId);
        expect(outer).toMatchObject({ state: 'callback', progress: { done: 4, total: 6 } });
        expect(outer.progress.sequence).toBeGreaterThan(callback.progress.sequence);
        expect(globalValue()).toBe('nested-finished');
        await ack(owner, invocationId, outer);
        const completed = await until(owner, invocationId);
        expect(completed).toMatchObject({ state: 'done', result: { pipe: 'nested-finished' }, progress: { done: 6, total: 6 } });
        expect(completed.progress.sequence).toBeGreaterThan(outer.progress.sequence);
        expect(await poll(owner, invocationId)).toEqual(completed);
    });

    test.each(['cancel', 'callback error'])('retains last root progress on %s without running later commands', async mode => {
        const owner = await admitted();
        const { invocationId, callback } = await suspended(owner, '/pass first | /getglobalvar controlled | /browsergate | /setglobalvar key=controlled forbidden');
        expect(callback.progress).toMatchObject({ done: 2, total: 4 });
        if (mode === 'cancel') {
            expect((await control(owner, invocationId, 1, 'pause')).status).toBe(200);
            await ack(owner, invocationId, callback);
            await expectPaused(owner, invocationId);
            expect((await poll(owner, invocationId)).progress).toEqual(callback.progress);
            expect((await rpc(owner, 'slash.cancel', { invocationId })).body.result).toEqual({ stopped: true });
        } else {
            const rejected = await rpc(owner, 'slash.ack', {
                invocationId, callbackId: callback.callbackId, revision: callback.revision,
                scopes: callback.scopes, closures: callback.closures, error: { message: 'source callback failed' },
            });
            expect(rejected.status).toBe(200);
        }
        const stopped = await until(owner, invocationId);
        expect(stopped).toMatchObject({ state: 'error', progress: callback.progress });
        await sleep(25);
        expect((await poll(owner, invocationId)).progress).toEqual(callback.progress);
        expect(globalValue()).toBe('before');
    });

    test('nested task callbacks and completion omit progress and cannot change the root snapshot', async () => {
        const owner = await admitted(), { invocationId, callback } = await suspended(owner, '/browsergate | /pass root-finished');
        expect(callback.progress).toMatchObject({ done: 0, total: 2 });
        const callId = crypto.randomUUID();
        const call = {
            invocationId, callId, method: 'executeSubcommand', target: callback.callbackId,
            args: ['/pass nested-start | /browsergate | /pass nested-finished'],
            revision: callback.revision, scopes: callback.scopes, closures: callback.closures,
        };
        expect((await rpc(owner, 'slash.call', call)).body.result).toEqual({ state: 'pending' });
        const nested = await until(owner, invocationId, callId);
        expect(nested).toMatchObject({ state: 'callback', taskId: callId });
        expect(nested).not.toHaveProperty('progress');
        expect(await poll(owner, invocationId)).toEqual(callback);
        await ack(owner, invocationId, nested);
        const completed = await until(owner, invocationId, callId);
        expect(completed).toMatchObject({ state: 'done', result: { pipe: 'nested-finished' } });
        expect(completed).not.toHaveProperty('progress');
        expect((await rpc(owner, 'slash.call', call)).body.result).toEqual(completed);
        expect((await poll(owner, invocationId)).progress).toEqual(callback.progress);
        await ack(owner, invocationId, { ...callback, revision: completed.revision, scopes: completed.scopes, closures: completed.closures });
        expect(await until(owner, invocationId)).toMatchObject({ state: 'done', result: { pipe: 'root-finished' }, progress: { done: 2, total: 2 } });
    });

    test('fresh retained closure execution keeps its own admission and leaves final root progress unchanged', async () => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const input = {
            invocationId, command: '/pass begin | /browsergate action={: /setglobalvar key=controlled retained | /pass clicked :} | /pass root-finished',
            commands: [{ commandId: 'browsergate', name: 'browsergate', names: ['browsergate'], namedArgumentList: [{ name: 'action', typeList: ['closure'] }] }],
        };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const callback = await until(owner, invocationId), target = callback.args.action.id;
        await ack(owner, invocationId, callback);
        const rootDone = await until(owner, invocationId);
        expect(rootDone).toMatchObject({ state: 'done', progress: { done: 5, total: 5 } });
        expect(globalValue()).toBe('before');
        const callId = crypto.randomUUID();
        const call = { invocationId, callId, method: 'closure.execute', target, args: [], revision: rootDone.revision, scopes: rootDone.scopes, closures: rootDone.closures };
        expect((await rpc(owner, 'slash.call', call)).body.result).toEqual({ state: 'pending' });
        const clicked = await until(owner, invocationId, callId);
        expect(clicked).toMatchObject({ state: 'done', result: { pipe: 'clicked' } });
        expect(clicked).not.toHaveProperty('progress');
        expect(globalValue()).toBe('retained');
        expect(await poll(owner, invocationId)).toEqual(rootDone);
        expect((await rpc(owner, 'slash.call', call)).body.result).toEqual(clicked);
        expect(await poll(owner, invocationId)).toEqual(rootDone);
        expect(globalValue()).toBe('retained');
    });
});

describe('native Slash execution label transport', () => {
    test.each([null, '', 'QuickReply.Main', { __browserSlash: 'undefined' }])('retains %j labels, retags nested literals and binds the immutable admission', async source => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const input = { invocationId, source, command: '/browsergate action={: /browsergate {: /pass nested :} :}', commands: [{ commandId: 'browsergate', name: 'browsergate', names: ['browsergate'] }] };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const root = await until(owner, invocationId), target = root.args.action.id;
        expect(root.closures.find(closure => closure.id === target).source).toEqual(source);
        expect((await rpc(owner, 'slash.start', { ...input, source: 'changed admission' })).status).toBe(409);
        const closures = root.closures.map(closure => closure.id === target ? { ...closure, source: 'retagged body' } : closure);
        const callId = crypto.randomUUID();
        const call = { invocationId, callId, method: 'closure.execute', target, args: [], revision: root.revision, scopes: root.scopes, closures };
        expect((await rpc(owner, 'slash.call', call)).body.result).toEqual({ state: 'pending' });
        const nested = await until(owner, invocationId, callId);
        expect(nested).toMatchObject({ state: 'callback', kind: 'command', taskId: callId });
        expect(nested.closures.find(closure => closure.id === nested.value.id).source).toBe('retagged body');
        await ack(owner, invocationId, nested);
        const completed = await until(owner, invocationId, callId);
        expect(completed.state).toBe('done');
        expect((await rpc(owner, 'slash.call', call)).body.result).toEqual(completed);
        await ack(owner, invocationId, { ...root, revision: completed.revision, scopes: completed.scopes, closures: completed.closures });
        expect((await until(owner, invocationId)).state).toBe('done');
        expect(globalValue()).toBe('before');
    });

    test.each([false, 7, {}, { __browserSlash: 'undefined', extra: true }, 'bad\0label', 'x'.repeat(4097)])('rejects invalid source metadata before executing a mutation (%#)', async source => {
        const owner = await admitted();
        const response = await rpc(owner, 'slash.start', { invocationId: crypto.randomUUID(), command: '/setglobalvar key=controlled forbidden', commands: [], source });
        expect(response.status).toBe(400);
        expect(globalValue()).toBe('before');
    });
});

describe('caller-owned initial native Slash scopes', () => {
    function initialScope() {
        return {
            revision: 0, root: 'browser:caller', closures: [], scopes: [
                { id: 'browser:caller', parent: 'browser:parent', variables: { counter: 1 }, variableNames: ['counter'], macros: {}, pipe: undefinedValue },
                { id: 'browser:parent', parent: null, variables: { inherited: 'before' }, variableNames: ['inherited'], macros: { greeting: 'parent-macro' }, pipe: 'parent-pipe' },
            ],
        };
    }

    test('inherits caller variables, parent pipe and macros, mutates the original graph and observes without rerunning', async () => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const input = {
            invocationId, initialScope: initialScope(),
            command: '/browsergate {{pipe}}/{{var::counter}}/{{var::inherited}}/{{greeting}} | /var key=counter 2 | /var key=inherited after | /let transient private | /pass {{var::counter}}/{{var::inherited}}',
            commands: [{ commandId: 'browsergate', name: 'browsergate', names: ['browsergate'] }],
        };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const callback = await until(owner, invocationId);
        expect(callback).toMatchObject({ state: 'callback', value: 'parent-pipe/1/before/parent-macro', revision: 1 });
        expect(callback.scopes.find(scope => scope.id === callback.args._scope.id).parent).toBe('browser:caller');
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(callback);
        await ack(owner, invocationId, callback);
        const done = await until(owner, invocationId);
        expect(done).toMatchObject({ state: 'done', result: { pipe: '2/after' }, revision: 2 });
        expect(done.scopes.find(scope => scope.id === 'browser:caller')).toEqual({ ...input.initialScope.scopes[0], variables: { counter: '2' } });
        expect(done.scopes.find(scope => scope.id === 'browser:parent')).toEqual({ ...input.initialScope.scopes[1], variables: { inherited: 'after' } });
        expect(await poll(owner, invocationId)).toEqual(done);
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(done);
        const receipt = admitBrowserExecutionOperation(session, identity(owner), { requestId: `slash:start:${invocationId}`, operation: 'slash.start', args: input });
        expect(receipt).toMatchObject({ dispatchAuthorized: false, status: 'done', result: { state: 'done', scopes: done.scopes } });
        expect((await rpc(owner, 'slash.start', { ...input, initialScope: { ...input.initialScope, root: 'browser:parent' } })).status).toBe(409);
    });

    test('returns caller and parent mutations in the durable execution-error graph without replay', async () => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const input = { invocationId, initialScope: initialScope(), commands: [], command: '/var key=counter changed | /var key=inherited parent-changed | /var missing', handleExecutionErrors: false };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const failed = await until(owner, invocationId);
        expect(failed).toMatchObject({ state: 'error', revision: 1, error: { retryable: false, diagnostic: { type: 'execution', line: 0, column: input.command.lastIndexOf('/var') + 1 } } });
        expect(failed.scopes.find(scope => scope.id === 'browser:caller').variables).toEqual({ counter: 'changed' });
        expect(failed.scopes.find(scope => scope.id === 'browser:parent').variables).toEqual({ inherited: 'parent-changed' });
        expect(await poll(owner, invocationId)).toEqual(failed);
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(failed);
        const receipt = admitBrowserExecutionOperation(session, identity(owner), { requestId: `slash:start:${invocationId}`, operation: 'slash.start', args: input });
        expect(receipt).toMatchObject({ dispatchAuthorized: false, status: 'done', result: { state: 'error', scopes: failed.scopes } });
    });

    test.each(['cycle', 'unknown parent', 'unknown root', 'revision', 'native scope', 'extra graph key', 'scope budget', 'closure reference', 'function capability', 'closure descriptor'])('rejects invalid initial %s before effects or durable admission', async mode => {
        const owner = await admitted(), invocationId = crypto.randomUUID(), initial = initialScope();
        if (mode === 'cycle') initial.scopes[1].parent = initial.root;
        if (mode === 'unknown parent') initial.scopes[0].parent = 'browser:missing';
        if (mode === 'unknown root') initial.root = 'browser:missing';
        if (mode === 'revision') initial.revision = 1;
        if (mode === 'native scope') initial.scopes[1].id = initial.scopes[0].parent = 'other-invocation-scope';
        if (mode === 'extra graph key') initial.extra = true;
        if (mode === 'scope budget') initial.scopes.push(...Array.from({ length: 511 }, (_, index) => ({ ...initial.scopes[1], id: `browser:extra${index}` })));
        if (mode === 'closure reference') initial.scopes[0].variables.value = { __browserSlash: 'closure', id: 'other-invocation-closure' };
        if (mode === 'function capability') initial.scopes[0].variables.value = { __browserSlash: 'function', method: 'preset.save', id: 'other-save', context: 'other-callback' };
        if (mode === 'closure descriptor') initial.closures.push({ id: 'browser:closure', scope: initial.root, sourceText: '/setglobalvar key=controlled forbidden', context: 'other-callback' });
        const input = { invocationId, command: '/setglobalvar key=controlled forbidden', commands: [], initialScope: initial };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(mode === 'function capability' ? 409 : 400);
        expect(globalValue()).toBe('before');
        expect((await rpc(owner, 'slash.poll', { invocationId })).status).toBe(404);
        // Correcting the same invocation id must still be a fresh start, not an uncertain receipt.
        expect((await rpc(owner, 'slash.start', { ...input, command: '/pass corrected', initialScope: initialScope() })).status).toBe(200);
        expect(await until(owner, invocationId)).toMatchObject({ state: 'done', result: { pipe: 'corrected' } });
        expect(globalValue()).toBe('before');
    });

    test('rejects actual native closure handles from a completed invocation without executing their body', async () => {
        const owner = await admitted(), originalId = crypto.randomUUID();
        expect((await rpc(owner, 'slash.start', { invocationId: originalId, command: '/browsergate action={: /setglobalvar key=controlled forbidden :}', commands: [{ commandId: 'browsergate', name: 'browsergate', names: ['browsergate'] }] })).status).toBe(200);
        const callback = await until(owner, originalId), closure = callback.closures.find(item => item.id === callback.args.action.id);
        await ack(owner, originalId, callback);
        expect(await until(owner, originalId)).toMatchObject({ state: 'done' });
        for (const descriptor of [false, true]) {
            const initial = initialScope(), invocationId = crypto.randomUUID();
            initial.scopes[0].variables.action = { __browserSlash: 'closure', id: closure.id };
            if (descriptor) initial.closures.push(closure);
            expect((await rpc(owner, 'slash.start', { invocationId, initialScope: initial, command: '/:action', commands: [] })).status).toBe(400);
            expect((await rpc(owner, 'slash.poll', { invocationId })).status).toBe(404);
        }
        expect(globalValue()).toBe('before');
    });
});

describe('Source handled error diagnostic acknowledgements', () => {
    test('presents one redacted parser diagnostic and returns Source defaults only after its ACK', async () => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const input = { invocationId, command: '/setglobalvar key=controlled forbidden |\n/missing api_key=parser-secret <b>literal</b>', commands: [] };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const diagnostic = await until(owner, invocationId);
        expect(diagnostic).toMatchObject({ state: 'callback', kind: 'diagnostic', message: expect.stringContaining('Unknown command'), diagnostic: { type: 'parser', line: 1, column: 9 } });
        expect(diagnostic.diagnostic.hint).toContain('/missing api_key=[redacted] <b>literal</b>');
        expect(JSON.stringify(diagnostic)).not.toContain('parser-secret');
        expect(globalValue()).toBe('before');
        expect(await poll(owner, invocationId)).toEqual(diagnostic);
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(diagnostic);
        await ack(owner, invocationId, diagnostic);
        await ack(owner, invocationId, diagnostic);
        const done = await until(owner, invocationId);
        expect(done).toMatchObject({ state: 'done', result: { isError: false, errorMessage: { __browserSlash: 'undefined' }, pipe: { __browserSlash: 'undefined' }, isAborted: false } });
        expect(await poll(owner, invocationId)).toEqual(done);
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(done);
        expect(admitBrowserExecutionOperation(session, identity(owner), { requestId: `slash:start:${invocationId}`, operation: 'slash.start', args: input })).toMatchObject({ dispatchAuthorized: false, status: 'done', result: done });
        expect(globalValue()).toBe('before');
    });

    test('keeps handled execution flags and preceding effects after one structured redacted diagnostic', async () => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const input = { invocationId, command: '/setglobalvar key=controlled after |\n/browsergate api_key=hint-secret <b>literal</b> | /setglobalvar key=controlled forbidden', commands: [{ commandId: 'browsergate', name: 'browsergate', names: ['browsergate'] }], handleExecutionErrors: true };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const callback = await until(owner, invocationId);
        expect(callback.kind).toBe('command');
        expect(globalValue()).toBe('after');
        const rejected = await rpc(owner, 'slash.ack', { invocationId, callbackId: callback.callbackId, error: { message: 'api_key=execution-secret <b>failure</b>' }, revision: callback.revision, scopes: callback.scopes, closures: callback.closures });
        expect(rejected.status).toBe(200);
        const diagnostic = await until(owner, invocationId);
        expect(diagnostic).toMatchObject({ state: 'callback', kind: 'diagnostic', message: 'Browser Slash callback failed: api_key=[redacted] <b>failure</b>', diagnostic: { type: 'execution', line: 1, column: 1 } });
        expect(diagnostic.diagnostic.hint).toContain('/browsergate api_key=[redacted] <b>literal</b>');
        expect(JSON.stringify(diagnostic)).not.toMatch(/hint-secret|execution-secret/);
        expect(await poll(owner, invocationId)).toEqual(diagnostic);
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(diagnostic);
        await ack(owner, invocationId, diagnostic);
        const done = await until(owner, invocationId);
        expect(done).toMatchObject({ state: 'done', result: { isError: true, errorMessage: diagnostic.message, pipe: { __browserSlash: 'undefined' }, isAborted: false } });
        expect(JSON.stringify(done)).not.toMatch(/hint-secret|execution-secret/);
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(done);
        expect(globalValue()).toBe('after');
    });

    test.each(['parser', 'execution'])('unhandled %s errors retain redacted terminal metadata without a diagnostic callback or replay', async type => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const failingCommand = type === 'parser' ? '/missing api_key=source-secret <b>literal</b>' : '/var "api_key=source-secret <b>literal</b>"';
        const input = { invocationId, commands: [], command: `/setglobalvar key=controlled after |\n${failingCommand} | /setglobalvar key=controlled forbidden`, handleParserErrors: false, handleExecutionErrors: false };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const failed = await until(owner, invocationId);
        expect(failed).toMatchObject({ state: 'error', error: { code: 'execution', retryable: false, diagnostic: { type, line: 1, column: type === 'parser' ? 9 : 1 } } });
        expect(failed).not.toHaveProperty('callbackId');
        expect(failed).not.toHaveProperty('diagnostic');
        expect(failed.error.diagnostic.hint).toContain(failingCommand.replace('source-secret', '[redacted]'));
        expect(failed.error.diagnostic.hint).toContain('<b>literal</b>');
        if (type === 'execution') expect(failed.error.message).toBe('No such variable: "api_key=[redacted] <b>literal</b>"');
        expect(JSON.stringify(failed)).not.toContain('source-secret');
        expect(Buffer.byteLength(failed.error.message) + Buffer.byteLength(failed.error.diagnostic.hint)).toBeLessThanOrEqual(65536);
        expect(await poll(owner, invocationId)).toEqual(failed);
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(failed);
        const { progress: _progress, ...durableFailure } = failed;
        expect(admitBrowserExecutionOperation(session, identity(owner), { requestId: `slash:start:${invocationId}`, operation: 'slash.start', args: input })).toEqual({ dispatchAuthorized: false, status: 'done', result: durableFailure });
        expect(globalValue()).toBe(type === 'parser' ? 'before' : 'after');
    });

    test('a generic browser callback rejection stays terminal without Source diagnostic metadata or presentation', async () => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const input = { invocationId, command: '/setglobalvar key=controlled after | /browsergate api_key=hint-secret | /setglobalvar key=controlled forbidden', commands: [{ commandId: 'browsergate', name: 'browsergate', names: ['browsergate'] }], handleExecutionErrors: false };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const callback = await until(owner, invocationId);
        expect(callback).toMatchObject({ state: 'callback', kind: 'command' });
        expect((await rpc(owner, 'slash.ack', { invocationId, callbackId: callback.callbackId, error: { message: 'api_key=callback-secret <b>failed</b>' }, revision: callback.revision, scopes: callback.scopes, closures: callback.closures })).status).toBe(200);
        const failed = await until(owner, invocationId);
        expect(failed).toMatchObject({ state: 'error', error: { code: 'conflict', message: 'Browser Slash callback failed: api_key=[redacted] <b>failed</b>', retryable: false } });
        expect(failed.error).not.toHaveProperty('diagnostic');
        expect(failed).not.toHaveProperty('callbackId');
        expect(await poll(owner, invocationId)).toEqual(failed);
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(failed);
        const { progress: _progress, ...durableFailure } = failed;
        expect(admitBrowserExecutionOperation(session, identity(owner), { requestId: `slash:start:${invocationId}`, operation: 'slash.start', args: input })).toEqual({ dispatchAuthorized: false, status: 'done', result: durableFailure });
        expect(globalValue()).toBe('after');
    });

    test.each(['parser', 'execution'])('retains the complete redacted %s message beyond the legacy 4096-character bound', async type => {
        const owner = await admitted(), invocationId = crypto.randomUUID(), payload = '界'.repeat(4500);
        const name = `${payload}-api_key=long-secret<b>end</b>`;
        const command = type === 'parser' ? `/${name}` : `/var "${name}"`;
        const input = { invocationId, command, commands: [], handleParserErrors: false, handleExecutionErrors: false };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const failed = await until(owner, invocationId), redactedName = name.replace('long-secret', '[redacted]');
        expect(failed).toMatchObject({ state: 'error', error: { code: 'execution', diagnostic: { type, line: 0, column: type === 'parser' ? command.length : 1 } } });
        expect(failed.error.message).toBe(type === 'parser' ? `Unknown command: "/${redactedName}" at position ${command.length}` : `No such variable: "${redactedName}"`);
        expect(Buffer.byteLength(failed.error.message)).toBeGreaterThan(4096);
        expect(failed.error.diagnostic.hint).toContain(redactedName);
        expect(JSON.stringify(failed)).not.toContain('long-secret');
        expect(await poll(owner, invocationId)).toEqual(failed);
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(failed);
    });

    test.each(['parser', 'execution'])('fails an over-budget unhandled UTF-8 %s error closed without source metadata', async type => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const command = type === 'parser' ? `/${'界'.repeat(12000)}` : `/setglobalvar key=controlled after | /var "${'界'.repeat(22000)}"`;
        const input = { invocationId, command, commands: [], handleParserErrors: false, handleExecutionErrors: false };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const failed = await until(owner, invocationId);
        expect(failed).toMatchObject({ state: 'error', error: { code: 'validation', message: 'Native Slash diagnostic budget exceeded. No output was truncated.', retryable: false } });
        expect(failed.error).not.toHaveProperty('diagnostic');
        expect(JSON.stringify(failed)).not.toContain('界');
        expect(await poll(owner, invocationId)).toEqual(failed);
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(failed);
        expect(globalValue()).toBe(type === 'parser' ? 'before' : 'after');
    });

    test.each(['message', 'hint'])('fails NUL in a nested unhandled error %s closed without source text', async location => {
        const failingCommand = location === 'message' ? '/var "private\0key"' : '/missing private\0hint';
        fs.writeFileSync(path.join(directories.quickreplies, 'errors.json'), JSON.stringify({ version: 2, name: 'Errors', disableSend: false, qrList: [{ label: 'inner', message: `/pass inner |\n${failingCommand}` }] }));
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const input = { invocationId, command: '/setglobalvar key=controlled after | /run Errors.inner', commands: [], handleExecutionErrors: false };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const failed = await until(owner, invocationId);
        expect(failed).toMatchObject({ state: 'error', error: { code: 'validation', message: 'Native Slash diagnostics cannot contain NUL.', retryable: false } });
        expect(failed.error).not.toHaveProperty('diagnostic');
        expect(JSON.stringify(failed)).not.toMatch(/private|Errors\.inner/);
        expect(await poll(owner, invocationId)).toEqual(failed);
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(failed);
        expect(globalValue()).toBe('after');
    });

    test.each(['cancel', 'owner loss'])('%s fences unhandled source errors without retaining their metadata', async action => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const input = { invocationId, command: '/setglobalvar key=controlled after | /browsergate | /var "api_key=private-secret <b>source</b>"', commands: [{ commandId: 'browsergate', name: 'browsergate', names: ['browsergate'] }], handleExecutionErrors: false };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const callback = await until(owner, invocationId);
        expect(callback).toMatchObject({ state: 'callback', kind: 'command' });
        if (action === 'cancel') {
            expect((await rpc(owner, 'slash.cancel', { invocationId })).body.result).toEqual({ stopped: true });
            const failed = await until(owner, invocationId);
            expect(failed).toMatchObject({ state: 'error', error: { code: 'conflict', retryable: false } });
            expect(failed.error).not.toHaveProperty('diagnostic');
            expect(JSON.stringify(failed)).not.toMatch(/private-secret|<b>source<\/b>/);
            expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(failed);
        } else {
            stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
            const rejected = await rpc(owner, 'slash.poll', { invocationId });
            expect(rejected.status).toBe(409);
            expect(rejected.body.error).not.toHaveProperty('diagnostic');
            let receipt;
            for (let attempt = 0; attempt < 200; attempt++) {
                receipt = admitBrowserExecutionOperation(session, identity(owner), { requestId: `slash:start:${invocationId}`, operation: 'slash.start', args: input });
                if (receipt.status !== 'pending') break;
                await sleep(2);
            }
            expect(receipt).toMatchObject({ dispatchAuthorized: false, status: 'unknown' });
            expect(receipt).not.toHaveProperty('result');
            expect(JSON.stringify(receipt)).not.toMatch(/diagnostic|private-secret|<b>source<\/b>/);
        }
        expect(globalValue()).toBe('after');
    });

    test.each([
        ['execution', 'first line at EOF', '/var missing', 0, 1, '0:  /var missing\n    ^^^^^'],
        ['execution', 'current line before newline', '/var missing |\n/pass never', 0, 1, '0:  /var missing \n    ^^^^^'],
        ['execution', 'three preceding newline boundaries', '/pass 0 |\n/pass 1 |\n/pass 2 |\n/var missing', 3, 1, '1:  /pass 1 |\n2:  /pass 2 |\n3:  /var missing\n    ^^^^^'],
        ['execution', 'aligned numbered lines and tabs', `${Array.from({ length: 10 }, (_, index) => `/pass ${index} |`).join('\n')}\n\t/var "missing\tkey"`, 10, 2, ' 8:  /pass 8 |\n 9:  /pass 9 |\n10:      /var "missing    key"\n            ^^^^^'],
        ['parser', 'first line at EOF', '/missing x', 0, 9, '0:  /missing x\n            ^^^^^'],
        ['parser', 'current line before newline', '/missing x\n/pass never', 0, 9, '0:  /missing \n            ^^^^^'],
        ['parser', 'aligned numbered lines and tabs', `${Array.from({ length: 10 }, (_, index) => `/pass ${index} |`).join('\n')}\n\t/missing\tvalue`, 10, 10, ' 8:  /pass 8 |\n 9:  /pass 9 |\n10:      /missing    value\n                    ^^^^^'],
    ])('matches Source %s hint getters for %s', async (type, _label, command, line, column, hint) => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        expect((await rpc(owner, 'slash.start', { invocationId, command, commands: [], handleParserErrors: false, handleExecutionErrors: false })).status).toBe(200);
        const failed = await until(owner, invocationId);
        expect(failed).toMatchObject({ state: 'error', error: { diagnostic: { type, line, column, hint } } });
    });

    test('matches the Source 10000-character forward hint scan without truncating the complete message', async () => {
        const owner = await admitted(), invocationId = crypto.randomUUID(), key = 'x'.repeat(20000), command = `/var "${key}"`;
        expect((await rpc(owner, 'slash.start', { invocationId, command, commands: [], handleExecutionErrors: false })).status).toBe(200);
        const failed = await until(owner, invocationId);
        expect(failed).toMatchObject({ state: 'error', error: { message: `No such variable: "${key}"`, diagnostic: { type: 'execution', line: 0, column: 1, hint: `0:  ${command.slice(0, 10000)}\n    ^^^^^` } } });
    });

    test.each(['reject', 'cancel', 'owner loss'])('%s while a parser diagnostic awaits ACK cannot become success or replay presentation', async action => {
        const owner = await admitted(), invocationId = crypto.randomUUID(), input = { invocationId, command: '/missing', commands: [], handleExecutionErrors: true };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const diagnostic = await until(owner, invocationId);
        expect(diagnostic).toMatchObject({ state: 'callback', kind: 'diagnostic', diagnostic: { type: 'parser' } });
        const acknowledgement = { invocationId, callbackId: diagnostic.callbackId, result: undefinedValue, revision: diagnostic.revision, scopes: diagnostic.scopes, closures: diagnostic.closures };
        if (action === 'reject') {
            const { result: _result, ...failedAck } = acknowledgement;
            expect((await rpc(owner, 'slash.ack', { ...failedAck, error: { message: 'Required diagnostic consumer failed' } })).status).toBe(200);
            const failed = await until(owner, invocationId);
            expect(failed).toMatchObject({ state: 'error', error: { message: expect.stringContaining('Required diagnostic consumer failed'), retryable: false } });
            expect(failed.error).not.toHaveProperty('diagnostic');
            expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(failed);
        } else if (action === 'cancel') {
            expect((await rpc(owner, 'slash.cancel', { invocationId })).body.result).toEqual({ stopped: true });
            const failed = await until(owner, invocationId);
            expect(failed).toMatchObject({ state: 'error' });
            expect(failed.error).not.toHaveProperty('diagnostic');
            expect((await rpc(owner, 'slash.ack', acknowledgement)).status).toBe(409);
            expect((await rpc(owner, 'slash.start', input)).body.result.state).toBe('error');
        } else {
            stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
            expect((await rpc(owner, 'slash.ack', acknowledgement)).status).toBe(409);
            expect((await rpc(owner, 'slash.start', input)).status).toBe(409);
        }
        expect(globalValue()).toBe('before');
    });

    test('rejects an over-budget UTF-8 diagnostic instead of truncating or treating it as presented', async () => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const input = { invocationId, command: `/missing ${'界\t\t\t\t\t\t\t\t\t'.repeat(2200)}`, commands: [] };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const failed = await until(owner, invocationId);
        expect(failed).toMatchObject({ state: 'error', error: { message: 'Native Slash diagnostic budget exceeded. No output was truncated.', retryable: false } });
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(failed);
        expect(globalValue()).toBe('before');
    });

    test.each([
        ['parser', '/missing api_key=nested-secret <b>inner</b>', 9],
        ['execution', '/var "api_key=nested-secret <b>inner</b>"', 1],
    ])('uses the actual QuickReply %s frame rather than the outer invocation source', async (_kind, failingCommand, column) => {
        fs.writeFileSync(path.join(directories.quickreplies, 'errors.json'), JSON.stringify({ version: 2, name: 'Errors', disableSend: false, qrList: [{ label: 'inner', message: `/pass inner |\n${failingCommand}` }] }));
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const input = { invocationId, command: '/setglobalvar key=controlled after | /run Errors.inner | /setglobalvar key=controlled forbidden', commands: [], handleExecutionErrors: true };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const diagnostic = await until(owner, invocationId);
        expect(diagnostic).toMatchObject({ state: 'callback', kind: 'diagnostic', diagnostic: { type: 'execution', line: 1, column } });
        expect(diagnostic.diagnostic.hint).toContain(failingCommand.replace('nested-secret', '[redacted]'));
        expect(diagnostic.diagnostic.hint).not.toContain('/run Errors.inner');
        expect(JSON.stringify(diagnostic)).not.toContain('nested-secret');
        await ack(owner, invocationId, diagnostic);
        expect(await until(owner, invocationId)).toMatchObject({ state: 'done', result: { isError: true, errorMessage: expect.any(String) } });
        expect(globalValue()).toBe('after');
    });

    test.each([
        ['parser', '/missing api_key=nested-secret <b>inner</b>', 9],
        ['execution', '/var "api_key=nested-secret <b>inner</b>"', 1],
    ])('retains the actual nested QuickReply %s source in an unhandled terminal execution error', async (_kind, failingCommand, column) => {
        fs.writeFileSync(path.join(directories.quickreplies, 'errors.json'), JSON.stringify({ version: 2, name: 'Errors', disableSend: false, qrList: [{ label: 'inner', message: `/pass inner |\n${failingCommand}` }] }));
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const input = { invocationId, command: '/setglobalvar key=controlled after | /run Errors.inner | /setglobalvar key=controlled forbidden', commands: [], handleExecutionErrors: false };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const failed = await until(owner, invocationId);
        expect(failed).toMatchObject({ state: 'error', error: { code: 'execution', retryable: false, diagnostic: { type: 'execution', line: 1, column } } });
        expect(failed.error.diagnostic.hint).toContain(failingCommand.replace('nested-secret', '[redacted]'));
        expect(failed.error.diagnostic.hint).toContain('0:  /pass inner |');
        expect(failed.error.diagnostic.hint).not.toContain('/run Errors.inner');
        expect(JSON.stringify(failed)).not.toContain('nested-secret');
        expect(await poll(owner, invocationId)).toEqual(failed);
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(failed);
        expect(globalValue()).toBe('after');
    });
});

describe('owner-bound remote Slash debugger', () => {
    const initialDebug = { isStepping: false, isSteppingInto: false, isSteppingOut: false };
    const wire = (invocationId, callback, debugState, result = debugState.isStepping) => ({ invocationId, callbackId: callback.callbackId, result, debugState,
        revision: callback.revision, scopes: callback.scopes, closures: callback.closures });

    test('remote debugger steps the same invocation with scope edits and permanent non-replayed receipts', async () => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const input = { invocationId, command: '/breakpoint | /setglobalvar key=controlled inspected | /setglobalvar key=controlled {{var::edited}}', commands: [], debugState: initialDebug, source: 'HTTP inspector' };
        expect((await rpc(owner, 'slash.start', input)).status).toBe(200);
        const first = await until(owner, invocationId);
        expect(first).toMatchObject({ state: 'callback', kind: 'debugger', debug: { stack: [expect.any(Object)], stepStack: [true],
            cmdStack: [{ name: 'setglobalvar', source: 'HTTP inspector' }], namedArguments: { key: 'controlled', _debugController: { __browserSlash: 'debugController' } }, unnamedArguments: 'inspected' } });
        expect(globalValue()).toBe('before');
        const frame = first.closures.find(closure => closure.id === first.debug.stack[0].id);
        expect(frame.commandCount).toBe(3);
        first.scopes.find(scope => scope.id === frame.scope).variables.edited = 'after';
        const firstAck = wire(invocationId, first, { ...initialDebug, isStepping: true, stepStack: [true] });
        const receipt = await rpc(owner, 'slash.ack', firstAck);
        expect(receipt.status).toBe(200);
        expect((await rpc(owner, 'slash.ack', firstAck)).body.result).toEqual(receipt.body.result);
        const second = await until(owner, invocationId);
        expect(second).toMatchObject({ state: 'callback', kind: 'debugger', debug: { unnamedArguments: 'after', stepStack: [true] } });
        expect(globalValue()).toBe('inspected');
        expect((await rpc(owner, 'slash.ack', { ...firstAck, result: false })).status).toBe(409);
        expect((await rpc(owner, 'slash.ack', firstAck)).status).toBe(200);
        expect(globalValue()).toBe('inspected');
        expect((await rpc(owner, 'slash.ack', wire(invocationId, second, { ...initialDebug, stepStack: [false] }))).status).toBe(200);
        const done = await until(owner, invocationId);
        expect(done).toMatchObject({ state: 'done', debug: { stack: [], cmdStack: [], stepStack: [] } });
        expect(globalValue()).toBe('after');
        expect((await rpc(owner, 'slash.start', input)).body.result).toEqual(done);
    });

    test('remote debugger retains nested stepInto and stepOut without stopping skipped child commands', async () => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        expect((await rpc(owner, 'slash.start', { invocationId, command: '/breakpoint | /run {: /setglobalvar key=controlled child | /pass skipped :} | /setglobalvar key=controlled after', commands: [], debugState: initialDebug })).status).toBe(200);
        const parent = await until(owner, invocationId);
        expect(parent.debug.cmdStack.map(executor => executor.name)).toEqual(['run']);
        expect((await rpc(owner, 'slash.ack', wire(invocationId, parent, { ...initialDebug, isStepping: true, isSteppingInto: true, stepStack: [true] }))).status).toBe(200);
        const child = await until(owner, invocationId);
        expect(child.debug.stack).toHaveLength(2);
        expect(child.debug.cmdStack.map(executor => executor.name)).toEqual(['run', 'setglobalvar']);
        expect(globalValue()).toBe('before');
        expect((await rpc(owner, 'slash.ack', wire(invocationId, child, { ...initialDebug, isSteppingOut: true, stepStack: [true, false] }))).status).toBe(200);
        const after = await until(owner, invocationId);
        expect(after.debug.stack).toHaveLength(1); expect(after.debug.unnamedArguments).toBe('after');
        expect(globalValue()).toBe('child');
        expect((await rpc(owner, 'slash.ack', wire(invocationId, after, { ...initialDebug, stepStack: [false] }))).status).toBe(200);
        expect(await until(owner, invocationId)).toMatchObject({ state: 'done' });
        expect(globalValue()).toBe('after');
    });

    test.each([-1, 0, 2.5, null, '2'])('rejects forged parsed-body commandCount %j without resuming the pending command', async count => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        expect((await rpc(owner, 'slash.start', { invocationId, command: '/breakpoint | /setglobalvar key=controlled forbidden', commands: [], debugState: initialDebug })).status).toBe(200);
        const callback = await until(owner, invocationId);
        const input = wire(invocationId, callback, { ...initialDebug, stepStack: [false] });
        const frame = input.closures.find(closure => closure.id === callback.debug.stack[0].id);
        expect(frame.commandCount).toBe(2); frame.commandCount = count;
        expect((await rpc(owner, 'slash.ack', input)).status).toBe(400);
        expect(await until(owner, invocationId)).toMatchObject({ state: 'error' });
        expect(globalValue()).toBe('before');
    });

    test('remote debugger initial flags are validated before admission and cancellation never resumes a stopped command', async () => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        const input = { invocationId, command: '/setglobalvar key=controlled forbidden', commands: [] };
        for (const debugState of [null, {}, { ...initialDebug, isStepping: 1 }, { ...initialDebug, extra: true }]) expect((await rpc(owner, 'slash.start', { ...input, debugState })).status).toBe(400);
        expect(globalValue()).toBe('before');
        expect((await rpc(owner, 'slash.start', { ...input, debugState: { ...initialDebug, isSteppingInto: true } })).status).toBe(200);
        const callback = await until(owner, invocationId);
        expect(callback.kind).toBe('debugger'); expect(globalValue()).toBe('before');
        expect((await rpc(owner, 'slash.start', { ...input, debugState: initialDebug })).status).toBe(409);
        expect((await rpc(owner, 'slash.cancel', { invocationId })).status).toBe(200);
        expect(await until(owner, invocationId)).toMatchObject({ state: 'error' });
        expect((await rpc(owner, 'slash.ack', wire(invocationId, callback, { ...initialDebug, stepStack: [false] }))).status).toBe(409);
        expect(globalValue()).toBe('before');
    });

    test.each(['missing-state', 'short-stack', 'nonboolean-stack', 'nonboolean-flag', 'unknown-field', 'nonboolean-result'])('remote debugger rejects %s continuation without command effects', async mode => {
        const owner = await admitted(), invocationId = crypto.randomUUID();
        expect((await rpc(owner, 'slash.start', { invocationId, command: '/breakpoint | /setglobalvar key=controlled forbidden', commands: [], debugState: initialDebug })).status).toBe(200);
        const callback = await until(owner, invocationId);
        const input = wire(invocationId, callback, { ...initialDebug, stepStack: [false] });
        if (mode === 'missing-state') delete input.debugState;
        if (mode === 'short-stack') input.debugState.stepStack = [];
        if (mode === 'nonboolean-stack') input.debugState.stepStack = [0];
        if (mode === 'nonboolean-flag') input.debugState.isSteppingInto = 'true';
        if (mode === 'unknown-field') input.debugState.extra = true;
        if (mode === 'nonboolean-result') input.result = 'resume';
        expect((await rpc(owner, 'slash.ack', input)).status).toBe(400);
        expect(await until(owner, invocationId)).toMatchObject({ state: 'error' });
        expect(globalValue()).toBe('before');
    });
});
