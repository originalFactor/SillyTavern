import crypto from 'node:crypto';
import extractPngChunks from 'png-chunks-extract';
import { write as writeCard } from '../dist/src/character-card-parser.js';
import { Worker } from 'node:worker_threads';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import express from 'express';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { createChat, readCharacterSync, readSettings, resolveChatPath, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { stopAllTavernHelperRuntimes } from '../dist/src/headless/tavern-helper-runtime.js';
import { admitBrowserExecutionOperation, readBrowserExecutionOwner, saveBrowserExecutionGrant, observeCompletedBrowserExecutionOperation } from '../dist/src/headless/tavern-helper-browser-owner.js';
import { clearNativeAudioPlayers } from '../dist/src/headless/tavern-helper-audio-transport.js';
import { stopTavernHelperBrowser } from '../dist/src/headless/tavern-helper-browser.js';
import { createBrowserSlashService } from '../dist/src/headless/tavern-helper-browser-slash.js';
import { publishNativeBrowserMediaCaption, publishNativeBrowserMediaDisplay, publishNativeBrowserMessageVisibility } from '../dist/src/headless/tavern-helper-chat-api.js';
import { getRegexSettings, validateRawRegexScripts } from '../dist/src/headless/regex-management.js';
import { createBrowserRegexService } from '../dist/src/headless/tavern-helper-browser-regex.js';
import { clearGenerations, createGeneration, fail } from '../dist/src/headless/generation-store.js';
import { formatBytes, setConfigFilePath } from '../dist/src/util.js';
import { SourceImageJimp } from '../dist/src/headless/source-image-codecs.js';
import { clearServerPluginRouters, registerServerPluginRouter } from '../dist/src/plugin-routes.js';

let root, directories, session, server, base, extension;
const privateKey = 'saved-provider-credential-must-not-reach-browser';
const identity = owner => ({ ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision });
let fixturePortrait;
beforeAll(async () => {
    fixturePortrait = await new SourceImageJimp({ width: 8, height: 4, color: 0x4b8fdfff }).getBuffer('image/png');
});
beforeEach(async () => {
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-helper-http-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        main_api: 'openai', username: 'Browser test',
        oai_settings: { chat_completion_source: 'custom', custom_model: 'browser-model', custom_url: 'https://private-provider.invalid', api_key_custom: privateKey, preset_settings_openai: 'browser-test' },
        extension_settings: { tavern_helper: { script: { enabled: { global: true, presets: [], characters: [] }, scripts: [
            { type: 'script', id: 'reviewed-script', name: 'Reviewed script', enabled: true, content: "console.info('browser script');", info: '', data: {}, button: { enabled: false, buttons: [] }, export_with: { data: true, button: true } },
        ] } } },
    });
    fs.writeFileSync(path.join(directories.openAI_Settings, 'browser-test.json'), JSON.stringify({ prompts: [], prompt_order: [], extensions: { tavern_helper: { scripts: [] } } }));
    extension = path.join(directories.extensions, 'JS-Slash-Runner'); fs.mkdirSync(extension);
    fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify({ homePage: 'https://github.com/N0VI028/JS-Slash-Runner', version: '4.12.2', js: 'index.js' }));
    fs.writeFileSync(path.join(extension, 'index.js'), 'globalThis.actualBrowserEntry = (globalThis.actualBrowserEntry ?? 0) + 1;');
    session = { handle: 'browser-http-test', directories, settings: readSettings(directories), extensionSettings: {}, userName: 'Browser test', characterAvatar: '' };
    const app = express(); app.use(express.json({ limit: '8mb' }));
    app.use((request, _response, next) => { request.user = { profile: { handle: session.handle, admin: false }, directories }; next(); });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
afterEach(async () => {
    jest.restoreAllMocks();
    clearNativeAudioPlayers();
    clearGenerations();
    if (session) {
        const owner = readBrowserExecutionOwner(session);
        if (owner && owner.status !== 'stopped') stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
    }
    await stopAllTavernHelperRuntimes();
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.SILLYTAVERN_API_V1_ENABLED;
});
async function request(route, method = 'GET', body) {
    const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json(), headers: response.headers };
}
async function inspected(selection = {}) {
    const mode = await request('/tavern-helper/runtime');
    expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'browser', expectedRevision: mode.body.revision })).status).toBe(200);
    const query = new URLSearchParams(selection).toString();
    const plan = await request('/tavern-helper/browser/plan' + (query ? '?' + query : '')); expect(plan.status).toBe(200);
    return plan.body;
}
async function approved(selection = {}, capabilities = ['dom', 'network', 'data']) {
    const plan = await inspected(selection);
    const grant = await request('/tavern-helper/browser/grant', 'PUT', {
        expectedRevision: plan.grant.revision, expectedPlanDigest: plan.planDigest,
        selection: plan.plan.selection, confirmExecution: true, capabilities,
    });
    expect(grant.status).toBe(200); expect(grant.body.planDigest).toBe(plan.planDigest);
    return { plan, grant: grant.body };
}
async function admitted(selection = {}, capabilities = ['dom', 'network', 'data']) {
    const fixture = await approved(selection, capabilities);
    const body = { admissionId: crypto.randomUUID(), expectedGrantRevision: fixture.grant.revision, expectedPlanDigest: fixture.plan.planDigest, selection: fixture.plan.plan.selection, locale: 'en' };
    const result = await request('/tavern-helper/browser/start', 'POST', body);
    expect(result.status).toBe(200); expect(result.body.executionAuthorized).toBe(true);
    return { ...fixture, body, admitted: result.body, owner: result.body.owner };
}

describe('source script-library transfers', () => {
    test.each(['move', 'copy'])('%s retains source content and only publishes the target library once', async mode => {
        const before = readSettings(directories), original = before.extension_settings.tavern_helper.script.scripts[0];
        const fixture = await admitted({ presetName: 'browser-test' });
        const args = { mode, source: 'auto', target: 'preset', id: original.id };
        const saved = await browserResource(fixture.owner, 'transfer-script', 'scripts.transfer', args);
        expect(saved).toMatchObject({ status: 200, body: { status: 'done', result: { mode, source: 'global', target: 'preset', requiresReview: true } } });
        const after = readSettings(directories), named = JSON.parse(fs.readFileSync(path.join(directories.openAI_Settings, 'browser-test.json'), 'utf8'));
        const transferred = named.extensions.tavern_helper.scripts[0];
        expect(transferred).toEqual({ ...original, id: mode === 'move' ? original.id : expect.any(String), enabled: mode === 'move' });
        if (mode === 'copy') expect(transferred.id).not.toBe(original.id);
        expect(after.extension_settings.tavern_helper.script.scripts).toEqual(mode === 'move' ? [] : [original]);
        expect(after.oai_settings).toEqual({ ...before.oai_settings, extensions: { tavern_helper: named.extensions.tavern_helper } });
        const duplicate = await browserResource(fixture.owner, 'transfer-script', 'scripts.transfer', args);
        expect(duplicate.body.result.scriptId).toBe(transferred.id);
        expect(JSON.parse(fs.readFileSync(path.join(directories.openAI_Settings, 'browser-test.json'), 'utf8'))).toEqual(named);
        expect((await browserResource(fixture.owner, 'new-transfer', 'scripts.transfer', args)).status).toBe(409);
        expect(JSON.stringify(saved.body)).not.toContain(privateKey);
    });
    test.each([false, true])('copies a script into its original library without removing its source nested=%s', async nested => {
        const settings = readSettings(directories), original = settings.extension_settings.tavern_helper.script.scripts[0];
        original.data = { literal: '原文😀', nested: { retained: true } };
        const folder = { type: 'folder', id: 'same-library-folder', name: 'Retained folder', enabled: false, scripts: [original, { ...original, id: 'sibling', enabled: false }], opaque: true };
        const trees = nested ? [folder] : [original];
        settings.extension_settings.tavern_helper.script.scripts = trees; writeSettings(directories, settings);
        const { owner } = await admitted({ presetName: 'browser-test' });
        const before = readSettings(directories), file = path.join(directories.openAI_Settings, 'browser-test.json'), namedBefore = fs.readFileSync(file, 'utf8');
        const args = { mode: 'copy', source: 'auto', target: 'global', id: original.id };
        const saved = await browserResource(owner, 'same-library-copy', 'scripts.transfer', args);
        expect(saved).toMatchObject({ status: 200, body: { status: 'done', result: { mode: 'copy', source: 'global', target: 'global', requiresReview: true } } });
        const copy = { ...original, id: saved.body.result.scriptId, enabled: false };
        expect(copy.id).not.toBe(original.id);
        const expected = structuredClone(before); expected.extension_settings.tavern_helper.script.scripts.push(copy);
        expect(readSettings(directories)).toEqual(expected);
        expect(fs.readFileSync(file, 'utf8')).toBe(namedBefore);
        expect((await browserResource(owner, 'same-library-copy', 'scripts.transfer', args)).body.result).toEqual(saved.body.result);
        expect(readSettings(directories)).toEqual(expected);
        expect((await browserResource(owner, 'new-same-library-copy', 'scripts.transfer', args)).status).toBe(409);
    });
    test.each(['missing', 'same', 'ambiguous'])('rejects %s source identities without altering either library', async kind => {
        const before = readSettings(directories);
        if (kind === 'ambiguous') fs.writeFileSync(path.join(directories.openAI_Settings, 'browser-test.json'), JSON.stringify({ extensions: { tavern_helper: { scripts: before.extension_settings.tavern_helper.script.scripts } } }));
        const namedBefore = fs.readFileSync(path.join(directories.openAI_Settings, 'browser-test.json'), 'utf8');
        const fixture = await admitted({ presetName: 'browser-test' });
        const settingsBefore = readSettings(directories);
        const result = await browserResource(fixture.owner, 'rejected-transfer', 'scripts.transfer', { mode: 'move', source: 'auto', target: kind === 'same' ? 'global' : 'preset', id: kind === 'missing' ? 'absent' : 'reviewed-script' });
        expect(result.body).toMatchObject({ status: 'done', error: { code: kind === 'missing' ? 'not_found' : kind === 'same' ? 'validation' : 'conflict' } });
        expect(readSettings(directories)).toEqual(settingsBefore);
        expect(fs.readFileSync(path.join(directories.openAI_Settings, 'browser-test.json'), 'utf8')).toBe(namedBefore);
    });
    test.each(['move', 'copy'])('%s preserves independent active/named preset metadata and opaque script data', async mode => {
        const settings = readSettings(directories), original = settings.extension_settings.tavern_helper.script.scripts[0];
        original.data = { api_key: 'opaque-script-data', nested: { retained: true } };
        settings.oai_settings.extensions = { vendor: { active: true }, tavern_helper: { scripts: [], variables: { active: 1 }, opaque: 'active' } };
        writeSettings(directories, settings);
        const file = path.join(directories.openAI_Settings, 'browser-test.json');
        fs.writeFileSync(file, JSON.stringify({ extensions: { vendor: { named: true }, tavern_helper: { scripts: [], variables: { named: 2 }, opaque: 'named' } } }));
        const { owner } = await admitted({ presetName: 'browser-test' });
        const saved = await browserResource(owner, 'independent-helper-transfer', 'scripts.transfer', { mode, source: 'auto', target: 'preset', id: original.id });
        expect(saved.body).toMatchObject({ status: 'done', result: { requiresReview: true } });
        const active = readSettings(directories).oai_settings.extensions, named = JSON.parse(fs.readFileSync(file, 'utf8')).extensions;
        expect(active).toEqual({ vendor: { active: true }, tavern_helper: { scripts: [expect.objectContaining({ data: original.data })], variables: { active: 1 }, opaque: 'active' } });
        expect(named).toEqual({ vendor: { named: true }, tavern_helper: { scripts: active.tavern_helper.scripts, variables: { named: 2 }, opaque: 'named' } });
    });
    test.each([false, true])('moves a complete folder with preserved child identities populated=%s', async populated => {
        const settings = readSettings(directories), original = settings.extension_settings.tavern_helper.script.scripts[0];
        const child = { ...original, id: 'folder-child', data: { literal: '原文😀', nested: { retained: true } } };
        const folder = { type: 'folder', id: 'source-folder', name: 'Source folder', enabled: false, icon: 'fa-folder', color: '#d78a20', scripts: populated ? [child, { ...child, id: 'disabled-child', enabled: false }] : [], opaque: { retained: true } };
        settings.extension_settings.tavern_helper.script.scripts = [original, folder];
        writeSettings(directories, settings);
        const file = path.join(directories.openAI_Settings, 'browser-test.json'), target = { ...original, id: 'existing-target' };
        fs.writeFileSync(file, JSON.stringify({ opaque: true, extensions: { tavern_helper: { scripts: [target], variables: { retained: 1 } } } }));
        const { owner } = await admitted({ presetName: 'browser-test' });
        const args = { mode: 'move', source: 'auto', target: 'preset', id: folder.id };
        const saved = await browserResource(owner, 'whole-folder-transfer', 'scripts.transfer', args);
        expect(saved.body).toMatchObject({ status: 'done', result: { scriptId: folder.id, requiresReview: true } });
        expect(readSettings(directories).extension_settings.tavern_helper.script.scripts).toEqual([original]);
        const expected = { opaque: true, extensions: { tavern_helper: { scripts: [target, folder], variables: { retained: 1 } } } };
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(expected);
        expect(readSettings(directories).oai_settings.extensions.tavern_helper.scripts).toEqual([target, folder]);
        expect((await browserResource(owner, 'whole-folder-transfer', 'scripts.transfer', args)).body.result).toEqual(saved.body.result);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(expected);
    });
    test.each(['folder', 'root-child', 'nested-child', 'duplicate-child', 'missing-child', 'ambiguous-source', 'copy'])('rejects unsafe complete-folder transfer %s before publication', async kind => {
        const settings = readSettings(directories), original = settings.extension_settings.tavern_helper.script.scripts[0];
        const child = { ...original, id: 'folder-child' };
        const folder = { type: 'folder', id: 'source-folder', name: 'Source folder', enabled: false, scripts: [child] };
        if (kind === 'duplicate-child') folder.scripts.push({ ...child });
        if (kind === 'missing-child') delete child.id;
        settings.extension_settings.tavern_helper.script.scripts = [original, folder];
        if (kind === 'ambiguous-source') settings.extension_settings.tavern_helper.script.scripts.push({ ...original, id: folder.id });
        writeSettings(directories, settings);
        const file = path.join(directories.openAI_Settings, 'browser-test.json');
        const target = kind === 'folder' ? [{ ...folder, scripts: [] }] : kind === 'root-child' ? [child] : kind === 'nested-child' ? [{ ...folder, id: 'target-folder' }] : [];
        fs.writeFileSync(file, JSON.stringify({ extensions: { tavern_helper: { scripts: target } } }));
        if (kind === 'duplicate-child' || kind === 'missing-child') {
            const before = readSettings(directories), namedBefore = fs.readFileSync(file, 'utf8');
            const plan = await request('/tavern-helper/browser/plan?presetName=browser-test');
            expect(plan.status).toBe(kind === 'duplicate-child' ? 400 : 422);
            expect(readSettings(directories)).toEqual(before);
            expect(fs.readFileSync(file, 'utf8')).toBe(namedBefore);
            return;
        }
        const { owner } = await admitted({ presetName: 'browser-test' });
        const before = readSettings(directories), namedBefore = fs.readFileSync(file, 'utf8');
        const saved = await browserResource(owner, 'rejected-folder-transfer', 'scripts.transfer', { mode: kind === 'copy' ? 'copy' : 'move', source: 'auto', target: 'preset', id: folder.id });
        expect(saved.body).toMatchObject({ status: 'done', error: { code: kind === 'copy' ? 'validation' : 'conflict' } });
        expect(readSettings(directories)).toEqual(before);
        expect(fs.readFileSync(file, 'utf8')).toBe(namedBefore);
    });
    test.each(['move', 'copy'])('%s transfers a folder child without losing the folder or its sibling', async mode => {
        const settings = readSettings(directories), original = settings.extension_settings.tavern_helper.script.scripts[0];
        const sibling = { ...original, id: 'retained-sibling', enabled: false };
        const folder = { type: 'folder', id: 'source-folder', name: 'Source folder', enabled: false, scripts: [original, sibling], opaque: true };
        settings.extension_settings.tavern_helper.script.scripts = [folder];
        writeSettings(directories, settings);
        const { owner } = await admitted({ presetName: 'browser-test' });
        const saved = await browserResource(owner, 'folder-child-transfer', 'scripts.transfer', { mode, source: 'auto', target: 'preset', id: original.id });
        expect(saved.body).toMatchObject({ status: 'done', result: { scriptId: expect.any(String) } });
        expect(readSettings(directories).extension_settings.tavern_helper.script.scripts).toEqual([{ ...folder, scripts: mode === 'move' ? [sibling] : [original, sibling] }]);
        const target = JSON.parse(fs.readFileSync(path.join(directories.openAI_Settings, 'browser-test.json'), 'utf8')).extensions.tavern_helper.scripts;
        expect(target).toEqual([{ ...original, id: saved.body.result.scriptId, enabled: mode === 'move' }]);
    });
    test.each(['source-drift', 'owner-stop'])('rejects %s during native source reads before publishing either library', async kind => {
        const chat = await selectedChat(), { owner } = await admitted(chat.selection);
        const file = path.join(directories.characters, 'Ada.png'), cardBefore = fs.readFileSync(file), settingsBefore = readSettings(directories), read = fs.readFileSync;
        let reads = 0, changed = false;
        jest.spyOn(fs, 'readFileSync').mockImplementation((input, ...args) => {
            const result = read(input, ...args);
            if (input === file && ++reads === 3) {
                changed = true;
                if (kind === 'source-drift') fs.writeFileSync(path.join(extension, 'index.js'), 'globalThis.unreviewedTransferSource = true;');
                else stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
            }
            return result;
        });
        const saved = await browserResource(owner, 'prepared-transfer', 'scripts.transfer', { mode: 'move', source: 'auto', target: 'character', id: 'reviewed-script' });
        expect(changed).toBe(true);
        expect(saved.body.error?.code).toBe('conflict');
        expect(readSettings(directories)).toEqual(settingsBefore);
        expect(fs.readFileSync(file)).toEqual(cardBefore);
    });
    test.each([false, true])('retains the source and a non-replayable receipt after uncertain preset publication afterRename=%s', async afterRename => {
        const { owner } = await admitted({ presetName: 'browser-test' });
        const file = path.join(directories.openAI_Settings, 'browser-test.json'), before = readSettings(directories), namedBefore = fs.readFileSync(file, 'utf8'), rename = fs.renameSync;
        let publications = 0;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to) !== file) return rename(from, to);
            publications++;
            if (afterRename) rename(from, to);
            throw Object.assign(Error('Unconfirmed preset publication'), { code: 'EIO' });
        });
        const args = { mode: 'move', source: 'auto', target: 'preset', id: 'reviewed-script' };
        const saved = await browserResource(owner, 'uncertain-transfer', 'scripts.transfer', args);
        fault.mockRestore();
        expect(publications).toBe(1);
        expect(saved.body).toMatchObject({ status: 'done', error: { code: 'unknown' } });
        expect(readSettings(directories).extension_settings.tavern_helper).toEqual(before.extension_settings.tavern_helper);
        if (afterRename) expect(JSON.parse(fs.readFileSync(file, 'utf8')).extensions.tavern_helper.scripts).toEqual(before.extension_settings.tavern_helper.script.scripts);
        else expect(fs.readFileSync(file, 'utf8')).toBe(namedBefore);
        const duplicate = await browserResource(owner, 'uncertain-transfer', 'scripts.transfer', args);
        expect(duplicate.body.error).toEqual(saved.body.error);
        expect((await browserResource(owner, 'uncertain-transfer-new', 'scripts.transfer', args)).status).toBe(409);
    });
    test.each(['move', 'copy'])('%s publishes the selected character without changing its other card fields', async mode => {
        const chat = await selectedChat(), { owner } = await admitted(chat.selection), before = readCharacterSync(session, 'Ada');
        const original = readSettings(directories).extension_settings.tavern_helper.script.scripts[0];
        const saved = await browserResource(owner, 'character-target-transfer', 'scripts.transfer', { mode, source: 'auto', target: 'character', id: original.id });
        expect(saved.body).toMatchObject({ status: 'done', result: { target: 'character', requiresReview: true } });
        const expected = structuredClone(before.raw), data = expected.data ?? expected;
        data.extensions ??= {};
        data.extensions.tavern_helper = { ...(data.extensions.tavern_helper ?? {}), scripts: [{ ...original, id: saved.body.result.scriptId, enabled: mode === 'move' }] };
        expect(readCharacterSync(session, 'Ada').raw).toEqual(expected);
        expect(readSettings(directories).extension_settings.tavern_helper.script.scripts).toEqual(mode === 'move' ? [] : [original]);
    });
    test.each([false, true])('keeps the destination when source preset active synchronization is uncertain afterRename=%s', async afterRename => {
        const settings = readSettings(directories), script = { ...settings.extension_settings.tavern_helper.script.scripts[0], id: 'preset-moving', enabled: false };
        const helper = { scripts: [script], variables: { retained: 1 } };
        settings.oai_settings.extensions = { tavern_helper: helper };
        writeSettings(directories, settings);
        const presetFile = path.join(directories.openAI_Settings, 'browser-test.json');
        fs.writeFileSync(presetFile, JSON.stringify({ extensions: { tavern_helper: helper } }));
        const { owner } = await admitted({ presetName: 'browser-test' }), settingsFile = path.join(directories.root, 'settings.json'), rename = fs.renameSync;
        let settingsPublications = 0;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to) !== settingsFile || ++settingsPublications !== 2) return rename(from, to);
            if (afterRename) rename(from, to);
            throw Object.assign(Error('Unconfirmed source preset synchronization'), { code: 'EIO' });
        });
        const args = { mode: 'move', source: 'preset', target: 'global', id: script.id };
        const saved = await browserResource(owner, 'uncertain-source-transfer', 'scripts.transfer', args);
        fault.mockRestore();
        expect(settingsPublications).toBe(2);
        expect(saved.body).toMatchObject({ status: 'done', error: { code: 'unknown' } });
        expect(readSettings(directories).extension_settings.tavern_helper.script.scripts).toEqual([...settings.extension_settings.tavern_helper.script.scripts, script]);
        expect(JSON.parse(fs.readFileSync(presetFile, 'utf8')).extensions.tavern_helper).toEqual({ scripts: [], variables: { retained: 1 } });
        expect((await browserResource(owner, 'uncertain-source-transfer', 'scripts.transfer', args)).body.error).toEqual(saved.body.error);
        expect((await browserResource(owner, 'uncertain-source-transfer-new', 'scripts.transfer', args)).status).toBe(409);
    });
    test('requires data approval and never treats source menu metadata as mutation authority', async () => {
        const { owner } = await admitted({}, ['dom', 'network']), before = readSettings(directories);
        expect((await browserResource(owner, 'unauthorized-transfer', 'scripts.transfer', { mode: 'move', source: 'global', target: 'preset', id: 'reviewed-script' })).status).toBe(403);
        expect(readSettings(directories)).toEqual(before);
    });
});

describe('selected-character source Helper settings', () => {
    test.each(['create', 'update'])('browser Slash character form %s retires approval and repeated observations are not fresh', async mode => {
        const { selection } = await selectedChat(), { owner } = await admitted(selection);
        const fields = { name: 'NewReader', description: 'From source' };
        const binding = mode === 'update' ? (await browserResource(owner, 'inspect-edit', 'characters.read', { avatar: 'Ada.png', expectedName: 'Ada' })).body.result : null;
        const args = binding ? { fields, readId: binding.readId, id: binding.id, expectedRevision: binding.revision } : { fields, select: false };
        const save = id => browserResource(owner, id, 'characters.source-' + mode, args);
        expect(await save('source-form')).toMatchObject({ status: 200, body: { result: { avatar: binding ? 'Ada.png' : 'NewReader.png', fresh: true, requiresReview: true } } });
        expect(await save('source-form')).toMatchObject({ body: { result: { fresh: false } } });
        expect((await save('source-form-again')).status).toBe(409);
    });
    test('browser Slash deletion retires approval and only permits exact observation', async () => {
        const { selection, file } = await selectedChat(), { owner } = await admitted(selection);
        const inspected = await browserResource(owner, 'inspect-delete', 'characters.read', { avatar: 'Ada.png', expectedName: 'Ada' });
        const { id, revision, readId } = inspected.body.result;
        const args = { id, readId, expectedRevision: revision, deleteChats: false };
        const remove = () => browserResource(owner, 'delete-pinned', 'characters.source-delete', args);
        expect(await remove()).toMatchObject({ status: 200, body: { result: { avatar: 'Ada.png', fresh: true, deletedChats: [], requiresReview: true } } });
        expect(await remove()).toMatchObject({ status: 200, body: { result: { fresh: false } } });
        expect((await browserResource(owner, 'delete-again', 'characters.source-delete', args)).status).toBe(409);
        expect(fs.existsSync(file)).toBe(true);
    });
    test('browser character copy retires with only a repeatable observation', async () => {
        const { selection } = await selectedChat(), args = { avatar: 'Ada.png' };
        const { owner } = await admitted(selection);
        const copy = () => browserResource(owner, 'source-copy', 'characters.duplicate', args);
        const receipt = { oldAvatar: 'Ada.png', newAvatar: 'Ada_1.png', requiresReview: true };
        const saved = await copy();
        expect(saved).toMatchObject({ status: 200, body: { status: 'done', result: { ...receipt, fresh: true } } });
        expect(JSON.stringify(saved.body)).not.toContain(privateKey);
        expect(await copy()).toMatchObject({ status: 200, body: { result: { ...receipt, fresh: false } } });
        expect((await browserResource(owner, 'source-copy', 'characters.duplicate', { avatar: 'Ada_1.png' })).status).toBe(409);
        expect((await browserResource(owner, 'second-copy', 'characters.duplicate', args)).status).toBe(409);
        expect(fs.existsSync(path.join(directories.characters, 'Ada_2.png'))).toBe(false);
    });
    test('denies browser character copy without data approval', async () => {
        const { selection } = await selectedChat(), { owner } = await admitted(selection, ['dom', 'network']);
        expect((await browserResource(owner, 'source-copy', 'characters.duplicate', { avatar: 'Ada.png' })).status).toBe(403);
        expect(fs.existsSync(path.join(directories.characters, 'Ada_1.png'))).toBe(false);
    });
    test('publishes only Helper settings once, retires the old plan and permits receipt-only observation', async () => {
        const { selection } = await selectedChat(), before = readCharacterSync(session, 'Ada');
        const provider = readSettings(directories).oai_settings, fixture = await admitted(selection);
        const settings = { scripts: [{ type: 'script', id: 'source-edit', name: 'Literal <b>😀</b>', content: 'console.info("changed")', enabled: false, info: '' }], variables: { retained: 1 } };
        const args = { avatar: 'Ada.png', settings };
        const saved = await browserResource(fixture.owner, 'source-character-save', 'characters.source-settings', args);
        expect(saved).toMatchObject({ status: 200, body: { status: 'done', result: { id: 'Ada', requiresReview: true, fresh: true } } });
        const after = readCharacterSync(session, 'Ada'), expected = structuredClone(before.raw);
        (expected.data ?? expected).extensions.tavern_helper = settings;
        expect(after.raw).toEqual(expected);
        expect(await browserResource(fixture.owner, 'source-character-save', 'characters.source-settings', args)).toMatchObject({ status: 200, body: { result: { revision: after.revision, fresh: false } } });
        expect((await browserResource(fixture.owner, 'source-character-save', 'characters.source-settings', { avatar: 'Ada.png', settings: { scripts: [] } })).status).toBe(409);
        expect((await browserResource(fixture.owner, 'different-source-save', 'characters.source-settings', args)).status).toBe(409);
        expect((await browserResource(fixture.owner, 'retired-source-read', 'characters.read', { name: 'current' })).status).toBe(409);
        expect(readSettings(directories).oai_settings).toEqual(provider);
        expect(JSON.stringify(saved.body)).not.toContain(privateKey);
        expect(readCharacterSync(session, 'Ada').revision).toBe(after.revision);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(fixture.owner), realmDestroyed: true })).body.status).toBe('stopped');
        const nextPlan = await inspected(selection); expect(nextPlan.planDigest).not.toBe(fixture.plan.planDigest);
    });
});
describe('canonical preset names in browser plan identities', () => {
    test.each(['Exact browser template # 一', 'Literal % + &= name'])('inspects, approves and starts the exact active preset %s', async presetName => {
        fs.renameSync(path.join(directories.openAI_Settings, 'browser-test.json'), path.join(directories.openAI_Settings, `${presetName}.json`));
        const settings = readSettings(directories);
        settings.oai_settings.preset_settings_openai = presetName;
        writeSettings(directories, settings);
        const before = readSettings(directories).oai_settings;
        const fixture = await admitted({ presetName });
        expect(fixture.plan.plan.selection.presetName).toBe(presetName);
        expect(fixture.owner.selection.presetName).toBe(presetName);
        expect((await browserResource(fixture.owner, 'exact-name-snapshot', 'presets.snapshot')).body.result.catalogs.find(item => item.kind === 'chat-completion').activeName).toBe(presetName);
        expect(readSettings(directories).oai_settings).toEqual(before);
    });
    test.each(['../escape', 'directory/file', 'directory\\file', ' Name', 'Name ', 'Name.', 'a\u0000b', 'a\nb', 'a:b', 'a?b', '界'.repeat(67)])('rejects an unsafe preset name %j without creating browser authority', async presetName => {
        await inspected();
        const result = await request('/tavern-helper/browser/plan?' + new URLSearchParams({ presetName }));
        expect(result.status).toBe(400);
        expect(result.body.error.code).toBe('validation');
        expect(readBrowserExecutionOwner(session)).toBeNull();
    });
});
async function selectedChat(firstMes = '') {
    await saveCharacter(session, { characterId: 'Ada', image: fixturePortrait, card: { name: 'Ada', description: '', first_mes: firstMes, extensions: { private_proxy: { api_key: privateKey } } } });
    createChat(session, 'Ada', 'reviewed-chat', 'Hello', 'Ada');
    const selection = { characterId: 'Ada', chatId: 'reviewed-chat' };
    const file = resolveChatPath(session, selection.characterId, selection.chatId);
    const rows = [{ chat_metadata: { opaque: true } }, { name: 'Ada', is_user: false, mes: 'Reviewed chat message' }];
    writeChat(file, rows);
    return { selection, file, rows };
}
async function selectedGroupChat({ headerless = true, memberCount = 2 } = {}) {
    const members = [];
    for (let index = 0; index < memberCount; index++) {
        const id = `Member-${index}`;
        await saveCharacter(session, { characterId: id, image: fixturePortrait, card: { name: id, description: `Member context ${index}`, extensions: { private_proxy: { api_key: privateKey } } } });
        members.push(`${id}.png`);
    }
    const selection = { groupId: 'reviewed-group', chatId: 'group-chat' };
    const group = { name: 'Reviewed group', members, disabled_members: [members[1]], chats: [selection.chatId], chat_id: selection.chatId, generation_mode: 1, generation_mode_join_prefix: 'Before ', generation_mode_join_suffix: ' after', private_proxy: { api_key: privateKey } };
    const groupFile = path.join(directories.groups, `${selection.groupId}.json`);
    fs.writeFileSync(groupFile, JSON.stringify(group));
    const rows = [{ name: 'Member-0', original_avatar: members[0], is_user: false, mes: 'Reviewed group message' }];
    if (!headerless) rows.unshift({ vendorHeader: 'preserved', chat_metadata: { opaque: true } });
    const file = path.join(directories.groupChats, `${selection.chatId}.jsonl`);
    writeChat(file, rows);
    return { selection, group, groupFile, rows, file };
}
async function selectedPersonaChat(pristine, autoLock) {
    const chat = await selectedChat('Hello {{user}}: {{persona}}{{incvar::greetingRuns}}');
    const settings = readSettings(directories);
    for (const id of ['first.png', 'next.png']) fs.writeFileSync(path.join(directories.avatars, id), fixturePortrait);
    settings.user_avatar = 'first.png'; settings.username = 'First';
    settings.power_user = { ...settings.power_user, experimental_macro_engine: true, persona_auto_lock: autoLock,
        personas: { 'first.png': 'First', 'next.png': 'Next' },
        persona_descriptions: { 'first.png': { description: 'First persona' }, 'next.png': { description: 'Next persona' } },
        persona_description: 'First persona', persona_description_position: 0, persona_description_depth: 2, persona_description_role: 0,
    };
    writeSettings(directories, settings);
    chat.rows[0].vendorHeader = { keep: true };
    chat.rows[0].chat_metadata = { ...chat.rows[0].chat_metadata, persona: 'first.png', tainted: !pristine, variables: { greetingRuns: 0, keep: true } };
    writeChat(chat.file, chat.rows);
    return chat;
}
async function selectedPersonaGroup({ headerless = true, autoLock = true, last = false } = {}) {
    const chat = await selectedGroupChat({ headerless });
    const settings = readSettings(directories);
    for (const id of last ? ['first.png'] : ['first.png', 'next.png']) fs.writeFileSync(path.join(directories.avatars, id), fixturePortrait);
    settings.user_avatar = 'first.png'; settings.username = 'Group temporary alias';
    settings.power_user = { ...settings.power_user, persona_auto_lock: autoLock, default_persona: 'first.png',
        personas: { 'first.png': 'First', ...(!last ? { 'next.png': 'Next' } : {}) },
        persona_descriptions: { 'first.png': { description: 'First persona', connections: [{ type: 'group', id: chat.selection.groupId, vendor: { keep: true }, api_key: privateKey }] }, ...(!last ? { 'next.png': { description: 'Next persona', position: 1, vendor: { keep: true } } } : {}) },
        persona_description: 'First persona', persona_description_position: 0, persona_description_depth: 2, persona_description_role: 0,
    };
    writeSettings(directories, settings);
    if (!headerless) {
        chat.rows[0].chat_metadata = { ...chat.rows[0].chat_metadata, persona: 'first.png', tainted: false, variables: { greetingRuns: 0, keep: 9 }, vendor: { keep: true } };
        writeChat(chat.file, chat.rows);
    }
    return chat;
}

async function browserResource(owner, requestId, operation, args = {}) {
    return request('/tavern-helper/browser/requests', 'POST', { ...identity(owner), requestId, type: 'resource', operation, args });
}

async function settledBrowserSlash(owner, invocationId, requestId) {
    for (let attempt = 0; attempt < 1000; attempt++) {
        const response = await browserResource(owner, requestId, 'slash.poll', { invocationId });
        expect(response.status).toBe(200);
        if (response.body.result?.state !== 'pending') return response.body.result;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw Error('Native browser Slash did not settle.');
}

async function observePersona(owner, value, namespace = 'select') {
    for (let attempt = 0; value?.state === 'pending' && !value.callback && attempt < 200; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 5));
        const response = await browserResource(owner, crypto.randomUUID(), `personas.${namespace}.poll`, { invocationId: value.invocationId });
        if (!response.body.result) throw Error(JSON.stringify(response.body));
        expect({ httpStatus: response.status, body: response.body }).toMatchObject({ httpStatus: 200,
            body: { status: 'done', result: { invocationId: value.invocationId, state: expect.stringMatching(/^(pending|done)$/) } } });
        value = response.body.result;
    }
    expect(value).toEqual(expect.objectContaining({ invocationId: expect.any(String), state: expect.stringMatching(/^(pending|done)$/) }));
    expect({ value, ready: value.state === 'done' || !!value.callback }).toMatchObject({ ready: true });
    return value;
}

async function startPersona(owner, requestId, id, namespace = 'select') {
    const inspected = await browserResource(owner, `${requestId}-read`, namespace === 'select' ? 'personas.read' : 'personas.auto.inspect');
    expect({ httpStatus: inspected.status, body: inspected.body }).toMatchObject({ httpStatus: 200, body: { status: 'done', result: expect.any(Object) } });
    const args = namespace === 'select' ? { id, expectedRevision: inspected.body.result.revision } : { bindingId: inspected.body.result.bindingId };
    const started = await browserResource(owner, requestId, `personas.${namespace}.start`, args);
    if (!started.body.result) throw Error(JSON.stringify(started.body));
    expect({ httpStatus: started.status, body: started.body }).toMatchObject({ httpStatus: 200,
        body: { status: 'done', result: { invocationId: expect.any(String), state: expect.stringMatching(/^(pending|done)$/) } } });
    return { started, args, value: await observePersona(owner, started.body.result, namespace) };
}

describe('source-browser asynchronous token counting', () => {
    test('counts the active model offline, preserves source padding branches and never mutates settings', async () => {
        const settings = readSettings(directories);
        settings.oai_settings.custom_model = 'gpt-4';
        settings.power_user = { token_padding: 12 };
        writeSettings(directories, settings);
        const { owner } = await admitted();
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        for (const [args, expected] of [
            [{ text: 'Hello world' }, 8], [{ text: 'Hello world', padding: 5 }, 8],
            [{ text: 'Hello world', padding: 12 }, 16], [{ text: '', padding: 12 }, 0],
        ]) {
            const result = await browserResource(owner, crypto.randomUUID(), 'tokens.count', args);
            expect(result.status).toBe(200); expect(result.body).toEqual({ status: 'done', result: expected });
            expect(JSON.stringify(result.body)).not.toContain(privateKey);
        }
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        expect(readBrowserExecutionOwner(session).status).not.toBe('stopped');
    });
    test.each([
        [{}, 400], [{ text: null }, 400], [{ text: 'hello', padding: null }, 400],
        [{ text: 'hello', model: 'gpt-4' }, 400], [{ text: 'hello', url: 'https://untrusted.invalid' }, 400],
        [{ text: '界'.repeat(349526) }, 413],
    ])('rejects invalid or oversized token input %# before returning a count', async (args, status) => {
        const { owner } = await admitted();
        const result = await browserResource(owner, 'invalid-count', 'tokens.count', args);
        expect(result.status).toBe(status);
        expect(result.body).not.toHaveProperty('result');
    });
    test.each([['tokens.count', { text: 'Hello world' }], ['tokens.trim', { text: 'Hello world', limit: 1 }]])('%s requires data approval even though it cannot dispatch or mutate', async (operation, args) => {
        const { owner } = await admitted({}, ['dom', 'network']);
        const result = await browserResource(owner, 'no-data-count', operation, args);
        expect(result.status).toBe(403);
    });
    test.each([['tokens.count', { text: 'Hello world' }], ['tokens.trim', { text: 'Hello world', limit: 1 }]])('%s rejects stopped owners and source drift rather than falling back to an estimate', async (operation, args) => {
        const { owner } = await admitted();
        fs.appendFileSync(path.join(extension, 'index.js'), '\n// changed after review');
        const changed = await browserResource(owner, 'changed-count', operation, args);
        expect(changed.status).toBe(409);
        expect(changed.body).not.toHaveProperty('result');
        stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
        const stopped = await browserResource(owner, 'stopped-count', operation, args);
        expect(stopped.status).toBe(409);
    });
    test('trims through the privately selected offline model with source fractions, directions and Infinity', async () => {
        const settings = readSettings(directories); settings.oai_settings.custom_model = 'gpt-4'; writeSettings(directories, settings);
        const { owner } = await admitted();
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        for (const [args, expected] of [
            [{ text: 'Hello world', limit: 1 }, ' world'], [{ text: 'Hello world', limit: 1, direction: 'start' }, 'Hello'],
            [{ text: 'Hello world', limit: 8 }, 'Hello world'], [{ text: 'Hello world', limit: 'Infinity' }, 'Hello world'],
            [{ text: 'Hello world', limit: 0.5 }, 'Hello world'], [{ text: 'Hello world', limit: 0.5, direction: 'start' }, ''],
            [{ text: '<|endoftext|>abcdef', limit: 2 }, '<|endoftext|>'],
            [{ text: '<|endoftext|>abcdef', limit: 2, direction: 'start' }, 'ftext|>abcdef'],
        ]) {
            const result = await browserResource(owner, crypto.randomUUID(), 'tokens.trim', args);
            expect(result.status).toBe(200); expect(result.body).toEqual({ status: 'done', result: expected });
            expect(JSON.stringify(result.body)).not.toContain(privateKey);
        }
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });
    test.each([
        [{}, 400], [{ text: 'Hello' }, 400], [{ text: null, limit: 1 }, 400], [{ text: [], limit: 1 }, 400],
        [{ text: 'Hello', limit: 0 }, 400], [{ text: 'Hello', limit: -1 }, 400], [{ text: 'Hello', limit: null }, 400],
        [{ text: 'Hello', limit: '1' }, 400], [{ text: 'Hello', limit: 'NaN' }, 400], [{ text: 'Hello', limit: '-Infinity' }, 400],
        [{ text: 'Hello', limit: 1, model: 'gpt-4' }, 400], [{ text: 'Hello', limit: 1, url: 'https://untrusted.invalid' }, 400],
        [{ text: 'Hello', limit: 1, headers: {} }, 400], [{ text: 'Hello', limit: 1, direction: [] }, 400],
        [{ text: '界'.repeat(349526), limit: 1 }, 413],
    ])('rejects invalid or oversized trim input %# before returning any text', async (args, status) => {
        const { owner } = await admitted();
        const result = await browserResource(owner, 'invalid-trim', 'tokens.trim', args);
        expect(result.status).toBe(status); expect(result.body).not.toHaveProperty('result');
    });
    test('trim does not turn unsupported provider modes into a byte estimate or original-text success', async () => {
        const settings = readSettings(directories); settings.main_api = 'kobold'; writeSettings(directories, settings);
        const { owner } = await admitted();
        const result = await browserResource(owner, 'unsupported-trim', 'tokens.trim', { text: 'Hello world', limit: 1 });
        expect(result.status).toBe(422); expect(result.body).not.toHaveProperty('result');
    });
    test('trim rechecks owner loss after real worker admission instead of exposing the completed text', async () => {
        const settings = readSettings(directories); settings.oai_settings.custom_model = 'gpt-4'; writeSettings(directories, settings);
        const { owner } = await admitted();
        const post = Worker.prototype.postMessage;
        let trimmed = false;
        const spy = jest.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (message, ...args) {
            const result = post.call(this, message, ...args);
            if (message.payload?.operation === 'tokenTrim') {
                trimmed = true; spy.mockRestore();
                stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
            }
            return result;
        });
        try {
            const result = await browserResource(owner, 'lost-owner-trim', 'tokens.trim', { text: 'Hello world', limit: 1 });
            expect(trimmed).toBe(true); expect(result.status).toBe(409); expect(result.body).not.toHaveProperty('result');
        } finally { spy.mockRestore(); }
    });
});

describe('source-browser Lorebook settings', () => {
    function seedSettings() {
        const settings = readSettings(directories);
        settings.world_info_settings = { world_info: { globalSelect: ['Settings Book'], charLore: [{ name: 'ada', extraBooks: ['Settings Book'], vendor: 1 }, { name: 'ada', extraBooks: [], vendor: 2 }] }, world_info_depth: 4, world_info_include_names: false, world_info_budget: 29, world_info_budget_cap: 77, world_info_overflow_alert: true, vendor: { keep: true } };
        fs.writeFileSync(path.join(directories.worlds, 'Settings Book.json'), JSON.stringify({ entries: {} }));
        writeSettings(directories, settings);
        return settings;
    }
    test('data-only settings inspection and scalar no-ops retain the realm; publication preserves unrelated settings and retires it', async () => {
        seedSettings();
        const { owner } = await admitted({}, ['dom', 'network', 'data']);
        const snapshot = await browserResource(owner, 'settings-inspect', 'worldbooks.settings.inspect');
        expect(snapshot.status).toBe(200);
        expect(snapshot.body.result).toMatchObject({ revision: expect.any(String), value: { scan_depth: 4, context_percentage: 29, budget_cap: 77, overflow_alert: true, selected_global_lorebooks: ['Settings Book'] } });
        expect(JSON.stringify(snapshot.body)).not.toContain(privateKey);
        const before = readSettings(directories), bytes = fs.readFileSync(path.join(directories.root, 'settings.json'));
        for (const [index, patch] of [{}, { future: 'ignored' }, { scan_depth: 4, context_percentage: 29, budget_cap: 77, overflow_alert: true }].entries()) {
            expect((await browserResource(owner, `settings-noop-${index}`, 'worldbooks.settings.mutate', { expectedRevision: snapshot.body.result.revision, patch })).body.result).toEqual({ fresh: true, requiresReview: false });
        }
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(bytes);
        expect((await browserResource(owner, 'settings-still-readable', 'worldbooks.settings.inspect')).body.result).toEqual(snapshot.body.result);
        expect((await browserResource(owner, 'settings-publish', 'worldbooks.settings.mutate', { expectedRevision: snapshot.body.result.revision, patch: { scan_depth: 7, context_percentage: 30.5, budget_cap: 78.5, overflow_alert: false, include_names: true, future: 'ignored' } })).body.result).toEqual({ fresh: true, requiresReview: true });
        expect(readSettings(directories)).toEqual({ ...before, world_info_settings: { ...before.world_info_settings, world_info_depth: 7, world_info_budget: 30.5, world_info_budget_cap: 78.5, world_info_overflow_alert: false, world_info_include_names: true } });
        expect((await browserResource(owner, 'settings-retired', 'worldbooks.settings.inspect')).status).toBe(409);
    });
    test('settings inspection and mutation both require explicit account-data approval', async () => {
        const { owner } = await admitted({}, ['dom', 'network']);
        expect((await browserResource(owner, 'settings-no-data-read', 'worldbooks.settings.inspect')).status).toBe(403);
        expect((await browserResource(owner, 'settings-no-data-write', 'worldbooks.settings.mutate', { expectedRevision: 'not-admitted', patch: {} })).status).toBe(403);
    });
    test.each([
        { context_percentage: 30.5 }, { budget_cap: 78.5 }, { overflow_alert: false },
        { context_percentage: 0, budget_cap: 0 }, { context_percentage: Number.MAX_SAFE_INTEGER, budget_cap: Number.MAX_SAFE_INTEGER },
    ])('budget patch %j publishes fresh once and retires the owner without replay', async patch => {
        seedSettings(); const { owner } = await admitted(), before = readSettings(directories);
        const snapshot = await browserResource(owner, 'settings-budget-inspect', 'worldbooks.settings.inspect');
        const args = { expectedRevision: snapshot.body.result.revision, patch: { scan_depth: 7, ...patch } };
        const result = await browserResource(owner, 'settings-budget-publish', 'worldbooks.settings.mutate', args);
        expect(result.body).toMatchObject({ status: 'done', result: { fresh: true, requiresReview: true } });
        const expected = { ...before, world_info_settings: { ...before.world_info_settings, world_info_depth: 7 } };
        for (const [key, field] of [['context_percentage', 'world_info_budget'], ['budget_cap', 'world_info_budget_cap'], ['overflow_alert', 'world_info_overflow_alert']]) {
            if (Object.hasOwn(patch, key)) expected.world_info_settings[field] = patch[key];
        }
        expect(readSettings(directories)).toEqual(expected);
        const bytes = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await browserResource(owner, 'settings-budget-publish', 'worldbooks.settings.mutate', args)).status).toBe(409);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(bytes);
        expect((await browserResource(owner, 'settings-budget-retired', 'worldbooks.settings.inspect')).status).toBe(409);
    });
    test.each([{ context_percentage: -1 }, { budget_cap: Number.MAX_SAFE_INTEGER + 1 }, { context_percentage: '30' }, { budget_cap: null }, { overflow_alert: 'false' }])('invalid budget patch %j never partially publishes and retains the HTTP failure retirement policy', async patch => {
        seedSettings(); const { owner } = await admitted();
        const snapshot = await browserResource(owner, 'settings-invalid-inspect', 'worldbooks.settings.inspect'), before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const result = await browserResource(owner, 'settings-invalid-publish', 'worldbooks.settings.mutate', { expectedRevision: snapshot.body.result.revision, patch: { scan_depth: 7, context_percentage: 30.5, budget_cap: 78.5, overflow_alert: false, ...patch } });
        expect(result.body).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        expect((await browserResource(owner, 'settings-invalid-retired', 'worldbooks.settings.inspect')).status).toBe(409);
    });
    test('settings publication retires even a live-chat owner without touching its conversation', async () => {
        const chat = await selectedChat(), { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'generation', 'live-chat']);
        const snapshot = await browserResource(owner, 'settings-live-inspect', 'worldbooks.settings.inspect'), before = fs.readFileSync(chat.file);
        expect((await browserResource(owner, 'settings-live-write', 'worldbooks.settings.mutate', { expectedRevision: snapshot.body.result.revision, patch: { recursive: !snapshot.body.result.value.recursive } })).body.result).toEqual({ fresh: true, requiresReview: true });
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect((await browserResource(owner, 'settings-live-retired', 'chat.snapshot')).status).toBe(409);
    });
});

describe('source-browser modern Worldbook bindings', () => {
    test('global binding requires no selection or files/generation authority and retires only on publication', async () => {
        fs.writeFileSync(path.join(directories.worlds, 'Global Book.json'), JSON.stringify({ entries: {} }));
        const { owner } = await admitted({}, ['dom', 'network', 'data']);
        const snapshot = await browserResource(owner, 'binding-inspect', 'worldbooks.bindings.inspect', { scope: 'global' });
        expect(snapshot.status).toBe(200);
        expect(snapshot.body.result).toEqual({ scope: 'global', revision: expect.any(String), value: [] });
        expect((await browserResource(owner, 'binding-no-op', 'worldbooks.bindings.mutate', { scope: 'global', method: 'bind', expectedRevision: snapshot.body.result.revision, value: [] })).body.result).toEqual({ fresh: true, requiresReview: false });
        expect((await browserResource(owner, 'binding-still-current', 'worldbooks.bindings.inspect', { scope: 'global' })).body.result).toEqual(snapshot.body.result);
        expect((await browserResource(owner, 'binding-save', 'worldbooks.bindings.mutate', { scope: 'global', method: 'bind', expectedRevision: snapshot.body.result.revision, value: ['Global Book'] })).body.result).toEqual({ fresh: true, requiresReview: true });
        expect(readSettings(directories).world_info_settings.world_info.globalSelect).toEqual(['Global Book']);
        expect((await browserResource(owner, 'binding-retired', 'worldbooks.bindings.inspect', { scope: 'global' })).status).toBe(409);
    });
    test('binding inspect and mutate both require explicit data approval', async () => {
        const { owner } = await admitted({}, ['dom', 'network']);
        expect((await browserResource(owner, 'binding-no-data-read', 'worldbooks.bindings.inspect', { scope: 'global' })).status).toBe(403);
        expect((await browserResource(owner, 'binding-no-data-write', 'worldbooks.bindings.mutate', { scope: 'global', method: 'bind', expectedRevision: 'unknown', value: [] })).status).toBe(403);
    });
    test('chat getOrCreate returns the resolved name and publication retires even a live-chat owner', async () => {
        const chat = await selectedChat(), { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'generation', 'live-chat']);
        const snapshot = await browserResource(owner, 'chat-binding-inspect', 'worldbooks.bindings.inspect', { scope: 'chat' });
        const created = await browserResource(owner, 'chat-binding-create', 'worldbooks.bindings.mutate', { scope: 'chat', method: 'getOrCreate', expectedRevision: snapshot.body.result.revision, name: 'Created Chat Book' });
        expect(created.body.result).toEqual({ fresh: true, requiresReview: true, value: 'Created Chat Book' });
        expect(JSON.parse(fs.readFileSync(path.join(directories.worlds, 'Created Chat Book.json'), 'utf8'))).toEqual({ entries: {} });
        expect(JSON.parse(fs.readFileSync(chat.file, 'utf8').split('\n')[0]).chat_metadata).toEqual({ opaque: true, world_info: 'Created Chat Book' });
        expect((await browserResource(owner, 'chat-binding-live-retired', 'chat.snapshot')).status).toBe(409);
    });
    test('binds the explicitly selected card without choosing its existing chat or a group member', async () => {
        const chat = await selectedChat(), group = await selectedGroupChat();
        const chatBefore = fs.readFileSync(chat.file), groupBefore = fs.readFileSync(group.groupFile), memberFile = path.join(directories.characters, 'Member-0.png'), memberBefore = fs.readFileSync(memberFile);
        for (const name of ['Card Primary', 'Card Additional']) fs.writeFileSync(path.join(directories.worlds, `${name}.json`), JSON.stringify({ entries: {} }));
        const { owner } = await admitted({ characterId: chat.selection.characterId });
        const snapshot = await browserResource(owner, 'card-only-bindings', 'worldbooks.bindings.inspect', { scope: 'character' });
        expect(snapshot.status).toBe(200);
        expect(snapshot.body.result.value).toEqual({ primary: null, additional: [] });
        expect((await browserResource(owner, 'card-only-no-chat-binding', 'worldbooks.bindings.inspect', { scope: 'chat' })).status).toBe(409);
        const saved = await browserResource(owner, 'card-only-binding-save', 'worldbooks.bindings.mutate', { scope: 'character', method: 'bind', expectedRevision: snapshot.body.result.revision, value: { primary: 'Card Primary', additional: ['Card Additional'] } });
        expect(saved.body).toMatchObject({ status: 'done', result: { fresh: true, requiresReview: true } });
        expect(readCharacterSync(session, 'Ada').data.extensions.world).toBe('Card Primary');
        expect(readSettings(directories).world_info_settings.world_info.charLore).toEqual([{ name: 'Ada', extraBooks: ['Card Additional'] }]);
        expect(fs.readFileSync(memberFile)).toEqual(memberBefore);
        expect(fs.readFileSync(chat.file)).toEqual(chatBefore);
        expect(fs.readFileSync(group.groupFile)).toEqual(groupBefore);
        expect((await browserResource(owner, 'card-only-binding-retired', 'characters.snapshot')).status).toBe(409);
    });
    test('character binding rechecks the full source plan after the native character-read await', async () => {
        const chat = await selectedChat();
        fs.writeFileSync(path.join(directories.worlds, 'Character Book.json'), JSON.stringify({ entries: {} }));
        const { owner } = await admitted(chat.selection);
        const snapshot = await browserResource(owner, 'char-binding-inspect', 'worldbooks.bindings.inspect', { scope: 'character' });
        const file = path.join(directories.characters, 'Ada.png'), before = fs.readFileSync(file), read = fs.readFileSync;
        let changed = false;
        jest.spyOn(fs, 'readFileSync').mockImplementation((input, ...args) => {
            const result = read(input, ...args);
            if (!changed && input === file) { changed = true; fs.writeFileSync(path.join(extension, 'index.js'), 'globalThis.unreviewedBindingSource = true;'); }
            return result;
        });
        const saved = await browserResource(owner, 'char-binding-source-drift', 'worldbooks.bindings.mutate', { scope: 'character', method: 'bind', expectedRevision: snapshot.body.result.revision, value: { primary: 'Character Book' } });
        expect(changed).toBe(true);
        expect(saved.body).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(fs.readFileSync(file)).toEqual(before);
        expect((await browserResource(owner, 'char-binding-retired', 'worldbooks.bindings.inspect', { scope: 'character' })).status).toBe(409);
    });
});

describe('source-browser raw imports', () => {
    const importedRows = [
        { chat_metadata: { variables: { raw: '保持' }, opaque: true }, vendor: { header: true } },
        { name: 'Ada', mes: '{{incglobalvar::neverExpand}}', is_user: false, swipes: ['raw', 'alternative'], swipe_id: 1, variables: [{ a: 1 }, { b: 2 }], opaque: { raw: true } },
    ];
    const content = importedRows.map(row => JSON.stringify(row)).join('\r\n') + '\r\n';
    test.each([false, true])('creates a character raw chat with live=%s without touching the selected chat or settings', async live => {
        const chat = await selectedChat(), before = fs.readFileSync(chat.file);
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', ...(live ? ['generation', 'live-chat'] : [])]);
        const settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const result = await browserResource(owner, 'raw-chat-import', 'chat.import', { name: 'Imported source.jsonl', content });
        expect(result.status).toBe(200); expect(result.body.result).toEqual({ fresh: true, requiresReview: true });
        const target = resolveChatPath(session, 'Ada', 'Imported source');
        expect(fs.readFileSync(target, 'utf8').split('\n').map(line => JSON.parse(line))).toEqual(importedRows);
        expect(fs.readFileSync(chat.file)).toEqual(before); expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
        expect((await browserResource(owner, 'retired-import', 'chat.snapshot')).status).toBe(409);
        expect((await browserResource(owner, 'raw-chat-import', 'chat.import', { name: 'Imported source.jsonl', content })).status).toBe(409);
    });
    test.each(['none', 'group', 'no-data'])('rejects raw chat import for %s without inferring a character or changing files', async kind => {
        const chat = kind === 'group' ? await selectedGroupChat() : await selectedChat(), before = fs.readFileSync(chat.file);
        const { owner } = await admitted(kind === 'none' ? {} : chat.selection, kind === 'no-data' ? ['dom', 'network'] : ['dom', 'network', 'data']);
        const result = await browserResource(owner, 'raw-chat-denied', 'chat.import', { name: 'Unapproved import', content });
        if (kind === 'no-data') expect(result.status).toBe(403);
        else expect(result.body.error.code).toBe('conflict');
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect(fs.readdirSync(directories.chats)).not.toContain('Unapproved import.jsonl');
    });
    test('never replaces an existing target when importing raw chat', async () => {
        const chat = await selectedChat(), before = fs.readFileSync(chat.file), { owner } = await admitted(chat.selection);
        expect((await browserResource(owner, 'raw-chat-collision', 'chat.import', { name: chat.selection.chatId, content })).body.error.code).toBe('conflict');
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test.each([false, true])('imports raw Worldbook entries with existing=%s without helper projection or top-level extras', async existing => {
        const name = 'Raw source book', file = path.join(directories.worlds, `${name}.json`);
        if (existing) fs.writeFileSync(file, JSON.stringify({ entries: { 9: { uid: 9, content: 'Old entry' } }, oldTopLevel: true }));
        const { owner } = await admitted(), settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const snapshot = await browserResource(owner, 'raw-worldbook-read', 'worldbooks.inspect', { name, format: 'revision' });
        const book = { entries: { 4: { uid: 4, content: '{{incglobalvar::neverExpand}}', key: ['/raw/gi'], vendor: { opaque: '保持' }, extra: { retained: true } } }, ignoredTopLevel: 'not stored' };
        const response = await browserResource(owner, 'raw-worldbook-import', 'worldbooks.mutate', { method: 'import-raw', name, expectedRevision: snapshot.body.result.revision, content: JSON.stringify(book) });
        expect(response.status).toBe(200); expect(response.body.result).toMatchObject({ fresh: true, requiresReview: true });
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ entries: book.entries });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
        expect((await browserResource(owner, 'raw-book-retired', 'worldInfo.snapshot')).status).toBe(409);
    });
});

describe('source-browser legacy chat writes', () => {
    test.each(['none', 'display_current'])('publishes a legacy swipe with refresh=%s without modern field normalization', async refresh => {
        const chat = await selectedChat();
        chat.rows[0].vendorHeader = { retained: true };
        chat.rows[1] = { ...chat.rows[1], swipes: ['Reviewed chat message', 'Other'], swipe_id: 0, variables: [{ a: 1 }, { b: 2 }],
            extra: { keep: 1 }, swipe_info: [{ keep: 1 }, { keep: 2 }], opaque: { keep: true } };
        writeChat(chat.file, chat.rows);
        const { owner } = await admitted(chat.selection), settings = readSettings(directories);
        const result = await browserResource(owner, 'legacy-swipe', 'chat.set-legacy', {
            fieldValues: { message: '{{user}}/{{char}}', data: { edited: true }, future: { ignored: true } }, messageId: -1, options: { swipe_id: 3, refresh },
        });
        expect(result.body.result).toEqual({ fresh: true, requiresReview: true });
        const expected = structuredClone(chat.rows);
        expected[1].swipes.push('', 'Browser test/Ada'); expected[1].variables.push({}, { edited: true });
        if (refresh !== 'none') { expected[1].swipe_id = 3; expected[1].mes = 'Browser test/Ada'; }
        expect(fs.readFileSync(chat.file, 'utf8').split('\n').map(line => JSON.parse(line))).toEqual(expected);
        expect(readSettings(directories)).toEqual(settings);
        expect((await browserResource(owner, 'legacy-retired', 'chat.snapshot')).status).toBe(409);
        expect((await browserResource(owner, 'legacy-swipe', 'chat.set-legacy', { fieldValues: 'Never replay', messageId: 0 })).status).toBe(409);
    });
    test.each(['character', 'group'])('publishes %s local macro effects with the edited row and retires even a live-chat owner', async kind => {
        const group = kind === 'group', chat = group ? await selectedGroupChat() : await selectedChat();
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'generation', 'live-chat']), settings = readSettings(directories);
        const args = { fieldValues: { message: '{{setvar::sourceLegacy::saved}}{{setglobalvar::sourceLegacy::saved}}{{user}}', data: { edited: true } }, messageId: 0 };
        const response = await browserResource(owner, 'legacy-macros', 'chat.set-legacy', args);
        expect(response.body.result).toEqual({ fresh: true, requiresReview: true });
        const expected = structuredClone(chat.rows);
        if (group) expected.unshift({ chat_metadata: { variables: { sourceLegacy: 'saved' } } });
        else expected[0].chat_metadata.variables = { sourceLegacy: 'saved' };
        expected[1].mes = 'Browser test'; expected[1].variables = [{ edited: true }];
        expect(fs.readFileSync(chat.file, 'utf8').split('\n').map(line => JSON.parse(line))).toEqual(expected);
        settings.extension_settings.variables = { global: { sourceLegacy: 'saved' } };
        expect(readSettings(directories)).toEqual(settings);
        if (group) expect(JSON.parse(fs.readFileSync(chat.groupFile, 'utf8'))).toEqual(chat.group);
        expect(JSON.stringify(response.body)).not.toContain(privateKey);
        expect((await browserResource(owner, 'legacy-live-retired', 'chat.snapshot')).status).toBe(409);
    });
    test('an absent legacy message is a no-op and does not evaluate its macros', async () => {
        const chat = await selectedChat(), before = fs.readFileSync(chat.file);
        const { owner } = await admitted(chat.selection), settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await browserResource(owner, 'legacy-no-op', 'chat.set-legacy', { fieldValues: '{{incglobalvar::mustNotRun}}', messageId: 999999 })).body.result).toEqual({ fresh: true, requiresReview: false });
        expect((await browserResource(owner, 'legacy-still-current', 'chat.snapshot')).status).toBe(200);
        expect(fs.readFileSync(chat.file)).toEqual(before); expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
    });
    test('legacy editing requires account data and an explicitly selected conversation, never file authority', async () => {
        const chat = await selectedChat(), before = fs.readFileSync(chat.file), args = { fieldValues: 'Not authorized', messageId: 0 };
        const { owner } = await admitted(chat.selection, ['dom', 'network']);
        expect((await browserResource(owner, 'legacy-no-data', 'chat.set-legacy', args)).status).toBe(403);
        await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true });
        const next = await admitted();
        expect((await browserResource(next.owner, 'legacy-no-chat', 'chat.set-legacy', args)).body.error.code).toBe('conflict');
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
});

describe('source-browser modern chat writes', () => {
    test.each([
        ['chat.set', { messages: [{ message_id: -1, message: 'Edited current swipe' }] }],
        ['chat.create', { messages: [{ role: 'assistant', message: 'Created natively' }], options: { insert_at: 0, insert_before: 'end', refresh: 'none' } }],
        ['chat.delete', { messageIds: [-1, -1, 200] }],
        ['chat.rotate', { begin: -100, middle: 1, end: 100, options: { refresh: 'all' } }],
    ])('publishes %s through native semantics and retires the old owner context', async (operation, args) => {
        const chat = await selectedChat();
        chat.rows[0].vendorHeader = { retained: true };
        chat.rows[1] = { ...chat.rows[1], opaque: { retained: true }, swipes: ['Reviewed chat message', 'Other'], swipe_id: 0, variables: [{ a: 1 }, { b: 2 }], swipe_info: [{ keep: 1 }, { keep: 2 }], extra: { keep: 1 } };
        chat.rows.push({ name: 'Browser test', is_user: true, mes: 'User row', opaque: { user: true } });
        writeChat(chat.file, chat.rows);
        const { owner } = await admitted(chat.selection);
        const saved = await browserResource(owner, operation, operation, args);
        expect(saved.status).toBe(200);
        expect(saved.body.result).toEqual({ fresh: true, requiresReview: true });
        const after = fs.readFileSync(chat.file, 'utf8').split('\n').map(line => JSON.parse(line));
        expect(after[0]).toEqual(chat.rows[0]);
        if (operation === 'chat.set') expect(after).toEqual([chat.rows[0], chat.rows[1], { ...chat.rows[2], mes: 'Edited current swipe' }]);
        if (operation === 'chat.create') expect(after).toEqual([chat.rows[0], { name: 'Ada', is_user: false, is_system: false, mes: 'Created natively' }, ...chat.rows.slice(1)]);
        if (operation === 'chat.delete') expect(after).toEqual(chat.rows.slice(0, 2));
        if (operation === 'chat.rotate') expect(after).toEqual([chat.rows[0], chat.rows[2], chat.rows[1]]);
        expect((await browserResource(owner, 'old-realm-read', 'chat.snapshot')).status).toBe(409);
        expect((await browserResource(owner, operation, operation, args)).status).toBe(409);
        expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
        expect(fs.readFileSync(chat.file, 'utf8').split('\n').map(line => JSON.parse(line))).toEqual(after);
    });

    test.each(['chat.set', 'chat.create', 'chat.delete', 'chat.rotate'])('does not retire the realm for an actual %s no-op', async operation => {
        const chat = await selectedChat(), before = fs.readFileSync(chat.file);
        const args = operation === 'chat.set' || operation === 'chat.create' ? { messages: [] } : operation === 'chat.delete' ? { messageIds: [999] } : { begin: 0, middle: 0, end: 0 };
        const { owner } = await admitted(chat.selection);
        expect((await browserResource(owner, 'no-op', operation, args)).body.result).toEqual({ fresh: true, requiresReview: false });
        expect((await browserResource(owner, 'still-current', 'chat.snapshot')).status).toBe(200);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });

    test('requires data but not files or generation approval and rejects owners without a conversation', async () => {
        const chat = await selectedChat(), before = fs.readFileSync(chat.file);
        const { owner } = await admitted(chat.selection, ['dom', 'network']);
        const denied = await browserResource(owner, 'missing-data', 'chat.delete', { messageIds: [0] });
        expect(denied.status).toBe(403);
        expect(fs.readFileSync(chat.file)).toEqual(before);
        await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true });
        const next = await admitted();
        expect((await browserResource(next.owner, 'missing-selection', 'chat.create', { messages: [{ role: 'user', message: 'Not bound' }] })).body.error.code).toBe('conflict');
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });

    test('rejects source-plan drift before publishing a prepared create', async () => {
        const chat = await selectedChat(), before = fs.readFileSync(chat.file);
        const { owner } = await admitted(chat.selection);
        const settings = readSettings(directories);
        settings.extension_settings.tavern_helper.script.scripts[0].content = 'changed source';
        writeSettings(directories, settings);
        const response = await browserResource(owner, 'source-drift', 'chat.create', { messages: [{ role: 'assistant', message: 'Never save' }] });
        expect(response.status === 409 || response.body.error?.code === 'conflict').toBe(true);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });

    test.each(['chat.create', 'chat.set-legacy', 'chat.import'])('rechecks the whole source plan after the native %s character-read await', async operation => {
        const chat = await selectedChat(), before = fs.readFileSync(chat.file), { owner } = await admitted(chat.selection);
        const cardFile = path.join(directories.characters, 'Ada.png'), read = fs.readFileSync;
        let changed = false;
        jest.spyOn(fs, 'readFileSync').mockImplementation((input, ...args) => {
            const result = read(input, ...args);
            if (!changed && input === cardFile) {
                changed = true;
                fs.writeFileSync(path.join(extension, 'index.js'), 'globalThis.unreviewedAfterCharacterRead = true;');
            }
            return result;
        });
        const args = operation === 'chat.create' ? { messages: [{ role: 'assistant', message: 'Must not publish' }] }
            : operation === 'chat.import' ? { name: 'Never published import', content: JSON.stringify({ chat_metadata: {} }) + '\n' + JSON.stringify({ mes: 'Never publish' }) }
                : { fieldValues: '{{setvar::mustNotPublish::yes}}{{setglobalvar::mustNotPublish::yes}}Must not publish', messageId: 0 };
        const response = await browserResource(owner, 'source-after-native-await', operation, args);
        expect(changed).toBe(true);
        expect(response.body).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect(fs.existsSync(resolveChatPath(session, 'Ada', 'Never published import'))).toBe(false);
        expect(readSettings(directories).extension_settings.variables?.global?.mustNotPublish).toBeUndefined();
        expect((await browserResource(owner, 'after-drift', 'chat.snapshot')).status).toBe(409);
    });

    test('live-chat approval never opts general message deletion into live execution', async () => {
        const chat = await selectedChat(), { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'generation', 'live-chat']);
        const response = await browserResource(owner, 'delete-live', 'chat.delete', { messageIds: [0] });
        expect(response.body.result).toEqual({ fresh: true, requiresReview: true });
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(JSON.stringify(chat.rows[0]));
        expect((await browserResource(owner, 'live-realm-is-retired', 'chat.snapshot')).status).toBe(409);
    });

    test('headerless group publication retains all opaque message fields without inventing a header', async () => {
        const chat = await selectedGroupChat();
        chat.rows[0].opaque = { retained: true };
        writeChat(chat.file, chat.rows);
        const { owner } = await admitted(chat.selection);
        const response = await browserResource(owner, 'group-edit', 'chat.set', { messages: [{ message_id: 0, message: 'Group edited' }] });
        expect(response.body.result).toEqual({ fresh: true, requiresReview: true });
        expect(fs.readFileSync(chat.file, 'utf8').split('\n').map(line => JSON.parse(line))).toEqual([{ ...chat.rows[0], mes: 'Group edited' }]);
    });
});

describe('source-browser history reads', () => {
    test('returns source-format briefs without installed Helper identity fields', async () => {
        const { file } = await selectedChat();
        const emptyFile = resolveChatPath(session, 'Ada', 'empty-history');
        fs.writeFileSync(emptyFile, '');
        const { owner } = await admitted();
        const before = fs.readFileSync(file);
        const settingsBefore = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const fileStat = fs.statSync(file).mtimeMs;
        const emptyStat = fs.statSync(emptyFile).mtimeMs;
        const result = await browserResource(owner, 'history-brief', 'history.brief', { characterId: 'Ada' });
        expect(result.status).toBe(200);
        const briefs = result.body.result;
        expect(briefs.map(row => row.file_name)).toEqual(['reviewed-chat.jsonl', 'empty-history.jsonl']);
        expect(Object.keys(briefs[0]).sort()).toEqual(['chat_items', 'file_id', 'file_name', 'file_size', 'last_mes', 'match', 'mes']);
        expect(briefs[0]).toEqual(expect.objectContaining({ match: true, file_id: 'reviewed-chat', file_name: 'reviewed-chat.jsonl', chat_items: 1, mes: 'Reviewed chat message' }));
        expect(typeof briefs[0].file_size).toBe('string');
        expect(briefs[0].last_mes).toBe(new Date(Math.round(fileStat)).toISOString());
        expect(briefs[1].last_mes).toBe(emptyStat);
        expect(briefs[1]).toEqual(expect.objectContaining({ match: false, file_id: 'empty-history', file_name: 'empty-history.jsonl', chat_items: 0, mes: '[The chat is empty]' }));
        expect(Object.hasOwn(briefs[0], 'ch_name')).toBe(false);
        expect(Object.hasOwn(briefs[0], 'avatar_url')).toBe(false);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.statSync(file).mtimeMs).toBe(fileStat);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settingsBefore);
    });

    test('manager searches a whole ID or message fragments across rows, never metadata or a mixture', async () => {
        const { file } = await selectedChat();
        const preview = '<b>Last</b>'.repeat(50);
        fs.writeFileSync(file, [{ chat_metadata: { note: 'hidden' } }, { name: 'Ada', mes: 'Early text' }, { name: 'Ada', mes: preview }].map(row => JSON.stringify(row)).join('\n'));
        const { owner } = await admitted();
        const search = query => browserResource(owner, 'search-' + query.length, 'history.brief', { characterId: 'Ada', query });
        for (const query of ['  EARLY   last ', 'reviewed chat']) {
            expect((await search(query)).body.result).toEqual([expect.objectContaining({ file_id: 'reviewed-chat', mes: '...' + preview.slice(-400) })]);
        }
        for (const query of ['hidden', 'reviewed early']) expect((await search(query)).body.result).toEqual([]);
        for (const query of ['x'.repeat(257), 'a '.repeat(17), []]) expect((await search(query)).status).toBe(400);
    });

    test.each([true, false])('returns source group history in descriptor order with missing and empty slots, headerless=%s', async headerless => {
        const chat = await selectedGroupChat({ headerless });
        const exactFile = path.join(directories.groupChats, 'group-chat.jsonl.jsonl'), emptyFile = path.join(directories.groupChats, 'empty-group.jsonl');
        const exactRow = { name: 'Historical speaker', mes: 'Complete last message '.repeat(400), send_date: 17 };
        fs.writeFileSync(exactFile, JSON.stringify(exactRow)); fs.writeFileSync(emptyFile, '');
        chat.group.chats = ['group-chat.jsonl', 'missing-group', 'empty-group', 'group-chat'];
        fs.writeFileSync(chat.groupFile, JSON.stringify(chat.group));
        const { owner } = await admitted();
        const before = fs.readFileSync(chat.file), settingsBefore = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const response = await browserResource(owner, 'group-history-brief', 'history.brief', { groupId: chat.selection.groupId });
        expect(response.status).toBe(200);
        expect(response.body.result).toEqual([
            { match: true, file_id: 'group-chat.jsonl', file_name: 'group-chat.jsonl.jsonl', file_size: formatBytes(fs.statSync(exactFile).size), chat_items: 0, mes: exactRow.mes, last_mes: 17 },
            { match: false },
            { match: false, file_id: 'empty-group', file_name: 'empty-group.jsonl', file_size: '0B', chat_items: 0, mes: '[The chat is empty]', last_mes: fs.statSync(emptyFile).mtimeMs },
            { match: true, file_id: 'group-chat', file_name: 'group-chat.jsonl', file_size: `${before.length}B`, chat_items: headerless ? 0 : 1, mes: chat.rows.at(-1).mes, last_mes: new Date(Math.round(fs.statSync(chat.file).mtimeMs)).toISOString() },
        ]);
        const results = await browserResource(owner, 'group-search', 'history.brief', { groupId: chat.selection.groupId, query: 'jsonl' });
        expect(results.body.result).toEqual([expect.objectContaining({ file_id: 'group-chat.jsonl', mes: '...' + exactRow.mes.slice(-400) })]);
        expect(fs.existsSync(path.join(directories.groupChats, 'missing-group.jsonl'))).toBe(false);
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settingsBefore);
        expect((await browserResource(owner, 'group-history-current', 'chat.snapshot')).status).toBe(200);
    });

    test.each(['corrupt', 'utf8', 'nonobject', 'lines', 'oversized', 'aggregate', 'directory', 'group-root', 'chat-root'])('rejects unsafe group history %s instead of publishing partial summaries', async kind => {
        const chat = await selectedGroupChat();
        const file = path.join(directories.groupChats, 'bad-group.jsonl');
        chat.group.chats.push('bad-group');
        let content = '{broken';
        if (kind === 'utf8') content = Buffer.from([0xff]);
        if (kind === 'nonobject') content = '[]';
        if (kind === 'lines') content = Array(10002).fill('{}').join('\n');
        if (kind === 'oversized') content = ' '.repeat(8 * 1024 * 1024 + 1);
        if (kind === 'aggregate') {
            content = JSON.stringify({ name: 'Member', mes: 'x'.repeat(7 * 1024 * 1024) });
            for (let index = 0; index < 4; index++) {
                const id = `large-group-${index}`;
                chat.group.chats.push(id); fs.writeFileSync(path.join(directories.groupChats, `${id}.jsonl`), content);
            }
        }
        if (kind === 'directory') fs.mkdirSync(file); else fs.writeFileSync(file, content);
        fs.writeFileSync(chat.groupFile, JSON.stringify(chat.group));
        const { owner } = await admitted(), before = fs.readFileSync(chat.file);
        if (kind === 'group-root' || kind === 'chat-root') {
            const directory = kind === 'group-root' ? directories.groups : directories.groupChats;
            const target = `${directory}-redirected`;
            fs.renameSync(directory, target); fs.symlinkSync(target, directory, 'junction');
        }
        const response = await browserResource(owner, `group-history-${kind}`, 'history.brief', { groupId: chat.selection.groupId });
        expect(response.status).toBe(['lines', 'oversized', 'aggregate'].includes(kind) ? 413 : 422);
        expect(response.body.result).toBeUndefined();
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });

    test('group history rejects extra, mixed and unsafe IDs, missing groups and unattached files without revealing file data', async () => {
        const chat = await selectedGroupChat();
        fs.writeFileSync(path.join(directories.groupChats, 'unattached.jsonl'), JSON.stringify({ name: 'Private', mes: 'not in group history' }));
        const { owner } = await admitted();
        for (const [index, args] of [{ groupId: '../settings' }, { groupId: chat.selection.groupId, characterId: 'Ada' }, { groupId: chat.selection.groupId, chatId: 'unattached' }, { groupId: null }].entries()) {
            expect((await browserResource(owner, `group-history-invalid-${index}`, 'history.brief', args)).status).toBe(400);
        }
        expect((await browserResource(owner, 'group-history-missing', 'history.brief', { groupId: 'missing' })).status).toBe(404);
        const result = await browserResource(owner, 'group-history-attached-only', 'history.brief', { groupId: chat.selection.groupId });
        expect(result.status).toBe(200); expect(result.body.result.map(row => row.file_id)).toEqual(['group-chat']);
    });

    test('returns complete raw character and attached group rows, including headers and legacy rows', async () => {
        const character = await selectedChat();
        const legacy = [{ legacyHeader: true }, { name: 'Ada', mes: 'First legacy message' }, { name: 'Ada', mes: 'Second legacy message' }];
        const legacyFile = resolveChatPath(session, 'Ada', 'legacy-history');
        fs.writeFileSync(legacyFile, '\uFEFF\n' + legacy.map(row => JSON.stringify(row)).join('\n') + '\n\n');
        const group = await selectedGroupChat({ headerless: false });
        const emptyFile = resolveChatPath(session, 'Ada', 'empty-read');
        fs.writeFileSync(emptyFile, '');
        const { owner } = await admitted();
        const header = await browserResource(owner, 'history-header', 'history.read', { kind: 'character', characterId: 'Ada', chatId: 'reviewed-chat' });
        const legacyRead = await browserResource(owner, 'history-legacy', 'history.read', { kind: 'character', characterId: 'Ada', chatId: 'legacy-history' });
        const groupRead = await browserResource(owner, 'history-group', 'history.read', { kind: 'group', chatId: group.selection.chatId });
        const emptyRead = await browserResource(owner, 'history-empty', 'history.read', { kind: 'character', characterId: 'Ada', chatId: 'empty-read' });
        expect(header.status).toBe(200);
        expect(header.body.result).toEqual(character.rows);
        expect(header.body.result[0]).toEqual({ chat_metadata: { opaque: true } });
        expect(legacyRead.status).toBe(200);
        expect(legacyRead.body.result).toEqual(legacy);
        expect(groupRead.status).toBe(200);
        expect(groupRead.body.result).toEqual(group.rows);
        expect(emptyRead.status).toBe(200);
        expect(emptyRead.body.result).toEqual([]);
        expect(groupRead.body.result[0]).toEqual({ vendorHeader: 'preserved', chat_metadata: { opaque: true } });
    });

    test.each(['data approval', 'owner', 'reviewed plan'])('requires a valid %s for history reads', async kind => {
        const { owner } = await admitted({}, kind === 'data approval' ? ['dom', 'network'] : ['dom', 'network', 'data']);
        if (kind === 'data approval') {
            expect((await browserResource(owner, 'history-denied', 'history.brief', { characterId: 'Ada' })).status).toBe(403);
            expect((await browserResource(owner, 'group-history-denied', 'history.brief', { groupId: 'reviewed-group' })).status).toBe(403);
            return;
        }
        if (kind === 'owner') {
            expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
        } else {
            const settings = readSettings(directories);
            settings.extension_settings.tavern_helper.script.scripts[0].content = "console.info('changed after approval');";
            writeSettings(directories, settings);
        }
        expect((await browserResource(owner, 'history-fenced', 'history.brief', { characterId: 'Ada' })).status).toBe(409);
        expect((await browserResource(owner, 'group-history-fenced', 'history.brief', { groupId: 'reviewed-group' })).status).toBe(409);
    });

    test('rejects invalid arguments and paths and visibly fails missing, corrupt, oversized, or unattached chats without mutation', async () => {
        const { file } = await selectedChat();
        const { owner } = await admitted();
        const settingsBefore = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const assertUnchanged = async (requestId, args, expectedStatus) => {
            const before = fs.readFileSync(file);
            const modifiedAt = fs.statSync(file).mtimeMs;
            const result = await browserResource(owner, requestId, 'history.read', args);
            expect(result.status).toBe(expectedStatus);
            expect(fs.readFileSync(file).equals(before)).toBe(true);
            expect(fs.statSync(file).mtimeMs).toBe(modifiedAt);
        };
        const assertBriefUnchanged = async (requestId, expectedStatus) => {
            const before = fs.readFileSync(file);
            const modifiedAt = fs.statSync(file).mtimeMs;
            const result = await browserResource(owner, requestId, 'history.brief', { characterId: 'Ada' });
            expect(result.status).toBe(expectedStatus);
            expect(fs.readFileSync(file).equals(before)).toBe(true);
            expect(fs.statSync(file).mtimeMs).toBe(modifiedAt);
        };
        expect((await browserResource(owner, 'history-brief-extra', 'history.brief', { characterId: 'Ada', extra: true })).status).toBe(400);
        expect((await browserResource(owner, 'history-read-kind', 'history.read', { kind: 'other', chatId: 'reviewed-chat' })).status).toBe(400);
        expect((await browserResource(owner, 'history-read-extra', 'history.read', { kind: 'character', characterId: 'Ada', chatId: 'reviewed-chat', path: 'settings.json' })).status).toBe(400);
        expect((await browserResource(owner, 'history-read-path', 'history.read', { kind: 'character', characterId: 'Ada', chatId: '../settings' })).status).toBe(400);
        expect((await browserResource(owner, 'history-brief-path', 'history.brief', { characterId: '../settings' })).status).toBe(400);
        expect((await browserResource(owner, 'history-brief-missing', 'history.brief', { characterId: 'missing-character' })).status).toBe(404);
        await assertUnchanged('history-valid-read', { kind: 'character', characterId: 'Ada', chatId: 'reviewed-chat' }, 200);
        await assertUnchanged('history-missing', { kind: 'character', characterId: 'Ada', chatId: 'missing-chat' }, 404);
        expect(fs.existsSync(resolveChatPath(session, 'Ada', 'missing-chat'))).toBe(false);

        const unattached = path.join(directories.groupChats, 'unattached-history.jsonl');
        const unattachedBytes = Buffer.from(JSON.stringify({ mes: 'not attached' }) + '\n');
        fs.writeFileSync(unattached, unattachedBytes);
        expect((await browserResource(owner, 'history-unattached', 'history.read', { kind: 'group', chatId: 'unattached-history' })).status).toBe(404);
        expect(fs.readFileSync(unattached)).toEqual(unattachedBytes);

        const cases = [
            ['history-corrupt', Buffer.from('{"broken"\n'), 422],
            ['history-lines', Buffer.from('\n'.repeat(10002)), 413],
            ['history-oversized', Buffer.alloc(8 * 1024 * 1024 + 1, 32), 413],
        ];
        for (const [requestId, bytes, status] of cases) {
            fs.writeFileSync(file, bytes);
            await assertUnchanged(requestId, { kind: 'character', characterId: 'Ada', chatId: 'reviewed-chat' }, status);
            await assertBriefUnchanged(`${requestId}-brief`, status);
        }
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settingsBefore);
    });
});

describe('source-browser attachment reads', () => {
    test.each(['character', 'group'])('gallery listing uses the approved %s selection, not a supplied path', async kind => {
        const chat = await selectedChat(), group = await selectedGroupChat();
        const settings = readSettings(directories);
        settings.extension_settings.gallery = { folders: { 'Ada.png': 'Ada portraits' }, sort: 'nameDesc' };
        writeSettings(directories, settings);
        for (const folder of ['Ada portraits', group.selection.groupId]) {
            const target = path.join(directories.userImages, folder);
            fs.mkdirSync(target, { recursive: true });
            for (const file of ['A.png', 'Z.webm', 'audio.mp3', 'notes.txt']) fs.writeFileSync(path.join(target, file), 'fixture');
        }
        const { owner } = await admitted(kind === 'character' ? chat.selection : group.selection, ['dom', 'network', 'data', 'files']);
        const paths = folder => ['Z.webm', 'A.png'].map(file => 'user/images/' + folder + '/' + file);
        const list = async args => (await browserResource(owner, 'gallery', 'gallery.list', args)).body.result;
        expect(await list({})).toEqual(paths(kind === 'character' ? 'Ada portraits' : group.selection.groupId));
        expect(await list({ group: 'Reviewed group' })).toEqual(paths(group.selection.groupId));
        expect(await list({ group: 'Reviewed group', char: 'Ada portraits' })).toEqual(paths('Ada portraits'));
        expect(await list({ char: 'missing' })).toEqual([]);
        for (const args of [{ path: 'settings.json' }, { group: true }, { char: 'x'.repeat(513) }]) {
            expect((await browserResource(owner, 'gallery-invalid', 'gallery.list', args)).status).toBe(400);
        }
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
        expect((await browserResource(owner, 'gallery-stopped', 'gallery.list')).status).toBe(409);
    });
    test('gallery listings require separate file approval even for a data reader', async () => {
        const { owner } = await admitted();
        expect((await browserResource(owner, 'gallery-denied', 'gallery.list')).status).toBe(403);
    });
    test('reads bounded native media only through the data-approved owner and never writes or delivers a credential', async () => {
        const image = fs.readFileSync(path.join(serverDirectory, 'default/content/companion-user.png'));
        fs.writeFileSync(path.join(directories.userImages, 'display.png'), image);
        const { owner } = await admitted();
        const settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const missing = await browserResource(owner, 'media-missing', 'media.read', { url: '/user/images/removed.png' });
        expect(missing.status).toBe(200);
        expect(missing.body).toMatchObject({ status: 'done', error: { code: 'not_found' } });
        expect(missing.body).not.toHaveProperty('result');
        for (const requestId of ['media-first', 'media-second']) {
            const result = await browserResource(owner, requestId, 'media.read', { url: '/user/images/display.png' });
            expect(result.status).toBe(200);
            expect(result.body.result).toEqual({ url: '/user/images/display.png', dataUrl: `data:image/png;base64,${image.toString('base64')}`, mimeType: 'image/png', byteLength: image.length });
            expect(JSON.stringify(result.body)).not.toContain(privateKey);
        }
        expect((await browserResource(owner, 'media-path', 'media.read', { url: '/user/images/display.png', path: 'settings.json' })).status).toBe(400);
        expect((await browserResource(owner, 'media-settings', 'media.read', { url: '/settings.json' })).status).toBe(400);
        expect((await browserResource(owner, 'media-remote', 'media.read', { url: 'https://example.invalid/media.png' })).status).toBe(400);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(path.join(directories.userImages, 'display.png'))).toEqual(image);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
        expect((await browserResource(owner, 'media-stopped', 'media.read', { url: '/user/images/display.png' })).status).toBe(409);
    });
    test('reads literal attachment text through the live data-approved owner without mutation', async () => {
        const text = '<script>not executable</script>\u0000原文\n';
        fs.writeFileSync(path.join(directories.files, 'document.txt'), '\ufeff' + text);
        const { owner } = await admitted();
        const settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        for (const requestId of ['text-first', 'text-second']) {
            const result = await browserResource(owner, requestId, 'files.readText', { url: '/user/files/document.txt' });
            expect(result.status).toBe(200);
            expect(result.body.result).toEqual({ url: '/user/files/document.txt', text, byteLength: Buffer.byteLength('\ufeff' + text) });
            expect(JSON.stringify(result.body)).not.toContain(privateKey);
        }
        for (const args of [{ url: '/settings.json' }, { url: '/user/images/a.png' }, { url: 'https://example.invalid/file' }, { url: '/user/files/document.txt', path: 'settings.json' }]) {
            expect((await browserResource(owner, crypto.randomUUID(), 'files.readText', args)).status).toBe(400);
        }
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(path.join(directories.files, 'document.txt'), 'utf8')).toBe('\ufeff' + text);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
        expect((await browserResource(owner, 'text-stopped', 'files.readText', { url: '/user/files/document.txt' })).status).toBe(409);
    });
    test('does not infer native attachment read authority from DOM and network approval', async () => {
        const { owner } = await admitted({}, ['dom', 'network']);
        expect((await browserResource(owner, 'media-no-data', 'media.read', { url: '/user/images/display.png' })).status).toBe(403);
        expect((await browserResource(owner, 'text-no-data', 'files.readText', { url: '/user/files/document.txt' })).status).toBe(403);
    });
});

describe('source-browser Data Bank catalogs', () => {
    test('projects only account attachment metadata and never reads or initializes its files', async () => {
        const settings = readSettings(directories);
        Object.assign(settings.extension_settings, {
            attachments: [{ name: '原文 {{user}}', url: '/user/files/missing.txt', api_key: privateKey }, null],
            character_attachments: { 'ada.png': [{ name: 'Character', url: '/user/files/never-opened.txt' }], malformed: false },
            disabled_attachments: ['/user/files/missing.txt', null], unrelated_secret: privateKey,
        });
        writeSettings(directories, settings);
        const { owner } = await admitted(), before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const result = await browserResource(owner, 'catalog-read', 'attachments.snapshot');
        expect(result.status).toBe(200);
        expect(result.body.result).toEqual({ global: [{ name: '原文 {{user}}', url: '/user/files/missing.txt', api_key: '[redacted]' }, null], character: { 'ada.png': [{ name: 'Character', url: '/user/files/never-opened.txt' }], malformed: [] }, disabled: ['/user/files/missing.txt', null] });
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        expect(fs.readdirSync(directories.files)).toEqual([]);
        expect((await browserResource(owner, 'catalog-forged', 'attachments.snapshot', { source: 'global' })).status).toBe(400);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
        expect((await browserResource(owner, 'catalog-retired', 'attachments.snapshot')).status).toBe(409);
    });
    test('accepts exactly 1 MiB of metadata and rejects the next UTF-8 byte without truncating it', async () => {
        const { owner } = await admitted(), settings = readSettings(directories);
        const fixed = Buffer.byteLength(JSON.stringify({ global: [{ text: '' }], character: {}, disabled: [] }));
        settings.extension_settings.attachments = [{ text: 'x'.repeat(1024 * 1024 - fixed) }];
        writeSettings(directories, settings);
        const exact = await browserResource(owner, 'catalog-exact', 'attachments.snapshot');
        expect(exact.status).toBe(200); expect(Buffer.byteLength(JSON.stringify(exact.body.result))).toBe(1024 * 1024);
        settings.extension_settings.attachments[0].text += 'x'; writeSettings(directories, settings);
        const over = await browserResource(owner, 'catalog-over', 'attachments.snapshot');
        expect(over.status).toBe(413); expect(over.body.error.message).toContain('1 MiB');
        expect(readSettings(directories).extension_settings.attachments[0].text.length).toBe(1024 * 1024 - fixed + 1);
    });
    test('normalizes missing or malformed containers without persisting source initialization', async () => {
        const settings = readSettings(directories);
        Object.assign(settings.extension_settings, { attachments: false, character_attachments: [], disabled_attachments: {} });
        writeSettings(directories, settings);
        const { owner } = await admitted(), before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const result = await browserResource(owner, 'catalog-empty', 'attachments.snapshot');
        expect(result.status).toBe(200); expect(result.body.result).toEqual({ global: [], character: {}, disabled: [] });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
    });
});

describe('source-browser durable Data Bank linking', () => {
    const capabilities = ['dom', 'network', 'data', 'files'];
    const descriptor = (url = '/user/files/bank.txt') => ({ url, name: 'Original.txt', size: 6, created: 123 });
    async function inspect(owner, target, avatar) {
        const scope = { target, ...(avatar ? { avatar } : {}) };
        const value = await browserResource(owner, crypto.randomUUID(), 'attachments.inspect', scope);
        expect(value.status).toBe(200);
        return { ...scope, expectedRevision: value.body.result.revision, attachment: descriptor() };
    }
    test.each(['global', 'chat', 'character'])('links %s once and preserves unrelated settings and transcript rows', async target => {
        const chat = await selectedChat(), { owner } = await admitted(chat.selection, capabilities);
        fs.writeFileSync(path.join(directories.files, 'bank.txt'), 'Notes');
        const args = await inspect(owner, target, target === 'character' ? 'Ada.png' : undefined);
        const before = readSettings(directories), rows = fs.readFileSync(chat.file);
        const saved = await browserResource(owner, 'link-once', 'attachments.link', args);
        expect(saved).toMatchObject({ status: 200, body: { status: 'done', result: { url: args.attachment.url } } });
        const after = readSettings(directories), transcript = fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(after.oai_settings).toEqual(before.oai_settings);
        expect(after.extension_settings.tavern_helper).toEqual(before.extension_settings.tavern_helper);
        const links = target === 'global' ? after.extension_settings.attachments : target === 'character' ? after.extension_settings.character_attachments['Ada.png'] : transcript[0].chat_metadata.attachments;
        expect(links).toEqual([args.attachment]);
        if (target === 'chat') { expect(transcript.slice(1)).toEqual(chat.rows.slice(1)); expect(transcript[0].chat_metadata.opaque).toBe(true); }
        else expect(fs.readFileSync(chat.file)).toEqual(rows);
        const duplicate = await browserResource(owner, 'link-once', 'attachments.link', args);
        expect(duplicate.body).toEqual(saved.body);
        expect(readSettings(directories)).toEqual(after);
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(transcript);
    });
    test('manager enable clears every duplicate while Slash enable clears only the first', async () => {
        const chat = await selectedChat(), settings = readSettings(directories), url = '/users/files/duplicate.txt';
        settings.extension_settings.attachments = [descriptor(url)];
        settings.extension_settings.disabled_attachments = [url, 'other', url, url];
        writeSettings(directories, settings);
        const { owner } = await admitted(chat.selection, capabilities);
        const { expectedRevision } = await inspect(owner, 'global');
        const single = await browserResource(owner, 'enable-single', 'attachments.change', { target: 'global', url, expectedRevision, action: 'enable' });
        expect(single.body.result.catalog.disabled).toEqual(['other', url, url]);
        const args = { target: 'global', url, expectedRevision: single.body.result.revision, action: 'enable-all' };
        const all = await browserResource(owner, 'enable-all', 'attachments.change', args);
        expect(all.body.result.catalog.disabled).toEqual(['other']);
        expect((await browserResource(owner, 'enable-all', 'attachments.change', args)).body).toEqual(all.body);
        expect(readSettings(directories).extension_settings.disabled_attachments).toEqual(['other']);
    });
    test.each(['global', 'chat', 'character'])('changes only inspected %s rows and never replays a stale removal or deletes bytes implicitly', async target => {
        const chat = await selectedChat(), { owner } = await admitted(chat.selection, capabilities);
        const file = path.join(directories.files, 'bank.txt');
        fs.writeFileSync(file, 'Notes');
        const args = await inspect(owner, target, target === 'character' ? 'Ada.png' : undefined);
        const { attachment, ...scope } = args;
        const linked = await browserResource(owner, 'bank-link', 'attachments.link', args);
        const change = (id, action, revision, url = attachment.url) => browserResource(owner, id, 'attachments.change', { ...scope, expectedRevision: revision, url, action });
        const disabled = await change('bank-disable', 'disable', linked.body.result.revision);
        expect(disabled.body.result.catalog.disabled).toEqual([attachment.url]);
        expect((await change('stale', 'unlink', linked.body.result.revision)).body.error.code).toBe('conflict');
        expect((await change('missing', 'unlink', disabled.body.result.revision, 'absent')).body.error.code).toBe('not_found');
        const removed = await change('bank-remove', 'unlink', disabled.body.result.revision);
        expect(removed.body.result.catalog.disabled).toEqual([]);
        const { catalog, chatMetadata } = removed.body.result;
        expect(target === 'chat' ? chatMetadata.attachments : target === 'global' ? catalog.global : catalog.character['Ada.png']).toEqual([]);
        expect((await change('bank-remove', 'unlink', disabled.body.result.revision)).body).toEqual(removed.body);
        expect(fs.readFileSync(file, 'utf8')).toBe('Notes');
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse).slice(1)).toEqual(chat.rows.slice(1));
    });
    test.each([true, false])('links group chat metadata preserving headerless=%s and every message', async headerless => {
        const chat = await selectedGroupChat({ headerless }), { owner } = await admitted(chat.selection, capabilities);
        fs.writeFileSync(path.join(directories.files, 'bank.txt'), 'Notes');
        const args = await inspect(owner, 'chat');
        expect((await browserResource(owner, 'group-bank-link', 'attachments.link', args)).body.result.url).toBe(args.attachment.url);
        const rows = fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows[0].chat_metadata.attachments).toEqual([args.attachment]);
        expect(rows.slice(1)).toEqual(headerless ? chat.rows : chat.rows.slice(1));
        if (!headerless) expect(rows[0].vendorHeader).toBe('preserved');
    });
    test.each(['metadata', 'transcript', 'missing', 'external', 'size'])('rejects stale or invalid %s without appending', async reason => {
        const chat = await selectedChat(), { owner } = await admitted(chat.selection, capabilities);
        fs.writeFileSync(path.join(directories.files, 'bank.txt'), 'Notes');
        const args = await inspect(owner, 'global');
        if (reason === 'metadata') { const settings = readSettings(directories); settings.extension_settings.disabled_attachments = ['changed']; writeSettings(directories, settings); }
        if (reason === 'transcript') { chat.rows[0].chat_metadata.newer = true; writeChat(chat.file, chat.rows); }
        if (reason === 'missing') fs.unlinkSync(path.join(directories.files, 'bank.txt'));
        if (reason === 'external') args.attachment.url = 'https://foreign.invalid/document.txt';
        if (reason === 'size') args.attachment.size++;
        const result = await browserResource(owner, 'invalid-link', 'attachments.link', args);
        expect(result.status === 200 ? result.body.error?.code : result.body.error.code).toBe(reason === 'missing' ? 'not_found' : reason === 'external' ? 'validation' : 'conflict');
        expect(readSettings(directories).extension_settings.attachments).toBeUndefined();
    });
    test('rejects unapproved scopes, missing files approval and retired owners', async () => {
        const { owner } = await admitted({}, capabilities);
        expect((await browserResource(owner, 'unselected-chat', 'attachments.inspect', { target: 'chat' })).status).toBe(409);
        expect((await browserResource(owner, 'unselected-card', 'attachments.inspect', { target: 'character', avatar: 'Other.png' })).status).toBe(403);
        const args = await inspect(owner, 'global');
        await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true });
        expect((await browserResource(owner, 'retired-link', 'attachments.link', args)).status).toBe(409);
        const next = await admitted();
        expect((await browserResource(next.owner, 'no-files-link', 'attachments.inspect', { target: 'global' })).status).toBe(403);
    });
    test('keeps a published link unknown if receipt persistence fails and never appends it again', async () => {
        const { owner } = await admitted({}, capabilities);
        fs.writeFileSync(path.join(directories.files, 'bank.txt'), 'Notes');
        const args = await inspect(owner, 'global'), rename = fs.renameSync;
        let published = false;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (published && String(to).includes(`${path.sep}operations${path.sep}`)) throw Object.assign(Error('Receipt publication failed'), { code: 'EIO' });
            const result = rename(from, to);
            if (path.resolve(String(to)) === path.resolve(directories.root, 'settings.json')) published = true;
            return result;
        });
        const failed = await browserResource(owner, 'uncertain-bank-link', 'attachments.link', args);
        fault.mockRestore();
        expect(published).toBe(true); expect(failed.status).toBe(503);
        expect(readSettings(directories).extension_settings.attachments).toEqual([args.attachment]);
        expect((await browserResource(owner, 'uncertain-bank-link', 'attachments.link', args)).status).toBe(409);
        expect(readSettings(directories).extension_settings.attachments).toEqual([args.attachment]);
    });
    test('links an approved group member character but refuses another catalog character', async () => {
        const chat = await selectedGroupChat(), { owner } = await admitted(chat.selection, capabilities);
        fs.writeFileSync(path.join(directories.files, 'bank.txt'), 'Notes');
        const avatar = chat.group.members[0], args = await inspect(owner, 'character', avatar), transcript = fs.readFileSync(chat.file);
        expect((await browserResource(owner, 'group-member-bank', 'attachments.link', args)).body.result.url).toBe(args.attachment.url);
        expect(readSettings(directories).extension_settings.character_attachments[avatar]).toEqual([args.attachment]);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
        expect((await browserResource(owner, 'foreign-member-bank', 'attachments.inspect', { target: 'character', avatar: 'not-a-member.png' })).status).toBe(403);
    });
    test('fences every scope against shared group admissions from another descriptor', async () => {
        const chat = await selectedGroupChat(), { owner } = await admitted(chat.selection, capabilities);
        fs.writeFileSync(path.join(directories.files, 'bank.txt'), 'Notes');
        const inputs = await Promise.all(['global', 'chat', 'character'].map(target => inspect(owner, target, target === 'character' ? chat.group.members[0] : undefined)));
        createGeneration({ handle: session.handle, characterId: 'another-group', chatId: chat.selection.chatId, clientRequestId: 'shared-bank-admission', type: 'normal', directories, targetKind: 'group' });
        for (const args of inputs) expect((await browserResource(owner, crypto.randomUUID(), 'attachments.link', args)).body.error.code).toBe('conflict');
        expect(readSettings(directories).extension_settings.attachments).toBeUndefined();
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(chat.rows);
    });
});

describe('source-browser Tavern files', () => {
    test('manual attachment links a confirmed image before the message event and consumes the receipt only once', async () => {
        const chat = await selectedChat();
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'files', 'live-chat']);
        const upload = { dataBase64: fixturePortrait.toString('base64'), format: 'png', subFolder: 'manual', fileName: 'image' };
        const send = async () => {
            const media = [{ url: '/user/images/manual/image.png', title: 'Image.png', type: 'image', source: 'upload' }];
            const args = { invocationId: crypto.randomUUID(), text: 'Picture', options: {}, attachments: { files: [], media } };
            const started = await browserResource(owner, crypto.randomUUID(), 'messages.user', args);
            expect(started.status).toBe(200);
            const poll = () => settledBrowserSlash(owner, args.invocationId, crypto.randomUUID());
            let callback = started.body.result.state === 'pending' ? await poll() : started.body.result;
            for (const event of ['message_sent', 'user_message_rendered']) {
                if (callback.state !== 'callback') return callback;
                expect(callback.event).toBe(event);
                if (event === 'message_sent') expect(callback.manualMessage.message.extra.media).toEqual(media);
                const ack = { invocationId: args.invocationId, callbackId: callback.callbackId, result: callback.args, revision: callback.revision, scopes: callback.scopes, closures: callback.closures };
                expect((await browserResource(owner, crypto.randomUUID(), 'slash.ack', ack)).body.result.acknowledged).toBe(true);
                callback = await poll();
            }
            return callback;
        };
        expect((await send()).error?.code).toBe('conflict');
        expect((await browserResource(owner, 'manual-image', 'media.upload', upload)).status).toBe(200);
        const result = await send();
        expect(result).toMatchObject({ state: 'done' });
        const rows = fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows.slice(0, -1)).toEqual([{ chat_metadata: { opaque: true, tainted: true } }, chat.rows[1]]);
        expect(rows.at(-1)).toMatchObject({ mes: 'Picture', is_user: true, extra: { media_index: 0, inline_image: true,
            media: [{ url: '/user/images/manual/image.png', title: 'Image.png', type: 'image', source: 'upload' }] } });
        expect((await browserResource(owner, 'manual-image', 'media.upload', upload)).status).toBe(200);
        expect((await send()).error?.code).toBe('conflict');
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(rows);
    }, 20000);
    test('requires independent files approval and never infers it from data or generation', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'generation']);
        fs.writeFileSync(path.join(directories.files, 'protected.txt'), 'Keep');
        for (const [operation, args] of [['files.upload', { name: 'protected.txt', data: 'eA==' }], ['files.delete', { name: 'protected.txt' }]]) {
            expect((await browserResource(owner, crypto.randomUUID(), operation, args)).status).toBe(403);
        }
        const read = await browserResource(owner, 'source-file-read', 'files.read', { url: '/user/files/protected.txt' });
        expect(Buffer.from(read.body.result.dataBase64, 'base64').toString()).toBe('Keep');
        expect(fs.readFileSync(path.join(directories.files, 'protected.txt'), 'utf8')).toBe('Keep');
    });
    test('publishes real source file bytes and observes duplicate upload/delete receipts without replay', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const name = '来源文件.txt', file = path.join(directories.files, name), data = Buffer.from('原文😀\n').toString('base64');
        const upload = await browserResource(owner, 'source-upload', 'files.upload', { name, data });
        expect(upload.status).toBe(200); expect(upload.body.result).toBe(name);
        expect(fs.readFileSync(file)).toEqual(Buffer.from(data, 'base64'));
        const raw = await browserResource(owner, 'source-read', 'files.read', { url: `/user/files/${encodeURIComponent(name)}` });
        expect(raw.status).toBe(200); expect(raw.body.result).toMatchObject({ fileName: name, dataBase64: data, byteLength: Buffer.byteLength('原文😀\n') });
        const text = await browserResource(owner, 'source-attachment-read', 'files.readText', { url: `/user/files/${encodeURIComponent(name)}` });
        expect(text.body.result.text).toBe('原文😀\n');
        fs.writeFileSync(file, 'Changed after receipt');
        expect((await browserResource(owner, 'source-upload', 'files.upload', { name, data })).body.result).toBe(name);
        expect(fs.readFileSync(file, 'utf8')).toBe('Changed after receipt');
        expect((await browserResource(owner, 'source-upload', 'files.upload', { name, data: '' })).status).toBe(409);
        expect((await browserResource(owner, 'source-replace', 'files.upload', { name, data: '' })).body.result).toBe(name);
        expect(fs.readFileSync(file)).toEqual(Buffer.alloc(0));
        expect((await browserResource(owner, 'source-delete', 'files.delete', { name })).body.result).toBe(true);
        expect(fs.existsSync(file)).toBe(false);
        fs.writeFileSync(file, 'Created after deletion');
        expect((await browserResource(owner, 'source-delete', 'files.delete', { name })).body.result).toBe(true);
        expect(fs.readFileSync(file, 'utf8')).toBe('Created after deletion');
        expect((await browserResource(owner, 'source-delete-fresh', 'files.delete', { name })).body.result).toBe(true);
        expect((await browserResource(owner, 'source-delete-missing', 'files.delete', { name })).body.result).toBe(false);
        expect((await browserResource(owner, 'source-missing-read', 'files.read', { url: '/user/files/missing.txt' })).body.result).toBeNull();
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
        expect((await browserResource(owner, 'source-retired-write', 'files.upload', { name, data })).status).toBe(409);
        expect(fs.existsSync(file)).toBe(false);
    });
    test('keeps a published file uncertain when its durable response fails and never repeats the write', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const name = 'uncertain.txt', file = path.join(directories.files, name), data = Buffer.from('Published').toString('base64');
        const rename = fs.renameSync;
        let published = false;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (published && String(to).includes(`${path.sep}operations${path.sep}`)) throw Object.assign(Error('Receipt publication failed'), { code: 'EIO' });
            const result = rename(from, to);
            if (String(to) === file) published = true;
            return result;
        });
        const failed = await browserResource(owner, 'source-uncertain', 'files.upload', { name, data });
        fault.mockRestore();
        expect(published).toBe(true); expect(failed.status).toBe(503);
        expect(fs.readFileSync(file, 'utf8')).toBe('Published');
        fs.writeFileSync(file, 'Operator inspected');
        const duplicate = await browserResource(owner, 'source-uncertain', 'files.upload', { name, data });
        expect(duplicate.status).toBe(409);
        expect(readBrowserExecutionOwner(session).status).toBe('unknown');
        expect(fs.readFileSync(file, 'utf8')).toBe('Operator inspected');
    });
    test('routes approved browser Office probe and parse through the loaded server office plugin', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data']);
        clearServerPluginRouters();
        try {
            expect((await browserResource(owner, 'office-missing-probe', 'office.probe', {})).body.result).toEqual({ ok: false });
            const calls = [];
            registerServerPluginRouter('office', (request, response, next) => {
                calls.push([request.method, request.url, request.body]);
                if (request.url === '/probe') return response.status(200).type('text/plain').send('ok');
                if (request.url === '/parse') return response.status(200).type('text/plain').send('Office text');
                next();
            });
            expect((await browserResource(owner, 'office-probe', 'office.probe', {})).body.result).toEqual({ ok: true });
            const data = `data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${Buffer.from('Office').toString('base64')}`;
            expect((await browserResource(owner, 'office-parse', 'office.parse', { data })).body.result).toEqual({ ok: true, text: 'Office text' });
            expect(calls).toEqual([
                ['POST', '/probe', {}],
                ['POST', '/parse', { data }],
            ]);
            expect((await browserResource(owner, 'office-forged', 'office.parse', { data, extra: true })).status).toBe(400);
            expect((await browserResource(owner, 'office-probe-args', 'office.probe', { extra: true })).status).toBe(400);
        } finally {
            clearServerPluginRouters();
        }
    });
    test('rejects forged file arguments and escaping reads without touching account data', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        for (const args of [{ url: '/settings.json' }, { url: '/user/files/../settings.json' }, { url: 'https://foreign.invalid/file' }, { url: '/user/files/a.txt', extra: true }]) {
            expect((await browserResource(owner, crypto.randomUUID(), 'files.read', args)).status).toBe(400);
        }
        expect((await browserResource(owner, 'source-forged-upload', 'files.upload', { name: 'a.txt', data: '', path: '/settings.json' })).status).toBe(400);
        expect((await browserResource(owner, 'source-forged-delete', 'files.delete', { name: 'a.txt', expectedRevision: 'forged' })).status).toBe(400);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
        expect(fs.existsSync(path.join(directories.files, 'a.txt'))).toBe(false);
    });
});

describe('source-browser account media upload', () => {
    test.each([
        ['data without files', ['dom', 'network', 'data', 'generation']],
        ['downloads without files', ['dom', 'network', 'data', 'downloads']],
    ])('requires independent files approval for media upload (%s)', async (_name, capabilities) => {
        const { owner } = await admitted({}, capabilities);
        const denied = await browserResource(owner, `media-upload-denied-${capabilities.at(-1)}`, 'media.upload', {
            dataBase64: fixturePortrait.toString('base64'), format: 'png', subFolder: 'chat-uploads', fileName: 'denied',
        });
        expect(denied.status).toBe(403);
        expect(fs.existsSync(path.join(directories.userImages, 'chat-uploads', 'denied.png'))).toBe(false);
    });

    test('stores exact media upload args once and observes durable replay without rewriting bytes', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const args = { dataBase64: fixturePortrait.toString('base64'), format: 'png', subFolder: 'chat-uploads', fileName: 'message_1' };
        const requestId = 'source-media-upload-once';
        const upload = await browserResource(owner, requestId, 'media.upload', args);
        const target = path.join(directories.userImages, 'chat-uploads', 'message_1.png');
        expect(upload.status).toBe(200);
        expect(upload.body).toMatchObject({ status: 'done', result: '/user/images/chat-uploads/message_1.png' });
        expect(fs.readFileSync(target)).toEqual(fixturePortrait);

        fs.writeFileSync(target, 'Changed after durable receipt');
        const replay = await browserResource(owner, requestId, 'media.upload', args);
        expect(replay.status).toBe(200);
        expect(replay.body).toEqual(upload.body);
        expect(fs.readFileSync(target, 'utf8')).toBe('Changed after durable receipt');

        const forged = await browserResource(owner, 'source-media-upload-forged', 'media.upload', { ...args, extra: true });
        expect(forged.status).toBe(400);
        expect(fs.readFileSync(target, 'utf8')).toBe('Changed after durable receipt');
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
        expect((await browserResource(owner, 'source-media-upload-retired', 'media.upload', { ...args, fileName: 'retired' })).status).toBe(409);
        expect(fs.existsSync(path.join(directories.userImages, 'chat-uploads', 'retired.png'))).toBe(false);
    });
});

describe('source-browser account media deletion', () => {
    test.each([{ capabilities: ['dom', 'network'] }, { capabilities: ['dom', 'network', 'data', 'generation'] }, { capabilities: ['dom', 'network', 'downloads'] }])('requires files and data approval with $capabilities', async ({ capabilities }) => {
        const { owner } = await admitted({}, capabilities);
        const file = path.join(directories.userImages, 'protected.png');
        fs.writeFileSync(file, 'Keep');
        expect((await browserResource(owner, 'media-denied', 'media.delete', { url: '/user/images/protected.png' })).status).toBe(403);
        expect(fs.readFileSync(file, 'utf8')).toBe('Keep');
    });
    test('rejects files approval without data before saving a grant', async () => {
        const plan = await inspected();
        const denied = await request('/tavern-helper/browser/grant', 'PUT', { expectedRevision: plan.grant.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection, confirmExecution: true, capabilities: ['dom', 'network', 'files'] });
        expect(denied.status).toBe(422);
        expect(denied.body.error.message).toContain('data approval');
        expect((await request('/tavern-helper/browser/plan')).body.grant.plan).toBeNull();
        expect(readBrowserExecutionOwner(session)).toBeNull();
    });
    test('deletes nested decoded-once image names and retains permanent true and false receipts without replay', async () => {
        const chat = await selectedChat();
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'files']);
        const settingsBefore = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const chatBefore = fs.readFileSync(chat.file);
        const names = ['相册😀', '100%41 #.png'];
        const directory = path.join(directories.userImages, names[0]), file = path.join(directory, names[1]);
        fs.mkdirSync(directory);
        fs.writeFileSync(file, 'Real media bytes');
        const url = '/user/images/' + names.map(encodeURIComponent).join('/');
        const args = { url };
        const deleted = await browserResource(owner, 'media-delete', 'media.delete', args);
        expect(deleted.status).toBe(200); expect(deleted.body).toMatchObject({ status: 'done', result: true });
        expect(fs.existsSync(file)).toBe(false);
        fs.writeFileSync(file, 'New image after receipt');
        expect((await browserResource(owner, 'media-delete', 'media.delete', args)).body.result).toBe(true);
        expect(fs.readFileSync(file, 'utf8')).toBe('New image after receipt');
        expect((await browserResource(owner, 'media-delete', 'media.delete', { url: '/user/images/another.png' })).status).toBe(409);
        expect((await browserResource(owner, 'media-delete', 'files.delete', { name: names[1] })).status).toBe(409);
        const absentUrl = '/user/images/missing/deep/absent.png';
        expect((await browserResource(owner, 'media-absent', 'media.delete', { url: absentUrl })).body.result).toBe(false);
        const absentFile = path.join(directories.userImages, 'missing', 'deep', 'absent.png');
        fs.mkdirSync(path.dirname(absentFile), { recursive: true }); fs.writeFileSync(absentFile, 'Created after absence receipt');
        expect((await browserResource(owner, 'media-absent', 'media.delete', { url: absentUrl })).body.result).toBe(false);
        expect(fs.readFileSync(absentFile, 'utf8')).toBe('Created after absence receipt');
        expect((await browserResource(owner, 'media-delete-new', 'media.delete', { url: url.slice(1) })).body.result).toBe(true);
        expect((await browserResource(owner, 'media-missing-leaf', 'media.delete', args)).body.result).toBe(false);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settingsBefore);
        expect(fs.readFileSync(chat.file)).toEqual(chatBefore);
    });
    test.each([
        ['media.delete', 'userImages', 8 * 1024 * 1024 + 1, { url: '/user/images/large.png' }],
        ['files.delete', 'files', 4 * 1024 * 1024 + 1, { name: 'large.png' }],
    ])('deletes %s targets beyond read/upload caps without opening or reading their payload', async (operation, directory, byteLength, args) => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const file = path.join(directories[directory], 'large.png');
        const descriptor = fs.openSync(file, 'wx'); fs.ftruncateSync(descriptor, byteLength); fs.closeSync(descriptor);
        const open = fs.openSync, read = fs.readFileSync;
        const openFault = jest.spyOn(fs, 'openSync').mockImplementation((target, ...args) => {
            if (String(target) === file) throw Error('Owned-file deletion must not open its payload');
            return open(target, ...args);
        });
        const readFault = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
            if (String(target) === file) throw Error('Owned-file deletion must not read its payload');
            return read(target, ...args);
        });
        const deleted = await browserResource(owner, 'large-delete', operation, args);
        openFault.mockRestore(); readFault.mockRestore();
        expect(deleted.body).toMatchObject({ status: 'done', result: true });
        expect(fs.existsSync(file)).toBe(false);
        fs.writeFileSync(file, 'Created after large deletion');
        expect((await browserResource(owner, 'large-delete', operation, args)).body).toMatchObject({ status: 'done', result: true });
        expect(fs.readFileSync(file, 'utf8')).toBe('Created after large deletion');
    });
    test('rejects forged arguments, foreign URLs, unsafe encoding and nonregular targets without deleting account files', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const protectedFile = path.join(directories.files, 'protected.png'); fs.writeFileSync(protectedFile, 'Keep');
        const settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        for (const args of [{}, { url: 7 }, { url: '/user/images/a.png', silent: true }, { url: '/user/images/a.png', path: '/settings.json' }, { name: 'a.png' }]) {
            expect((await browserResource(owner, crypto.randomUUID(), 'media.delete', args)).status).toBe(400);
        }
        for (const url of ['/user/files/protected.png', '/users/images/a.png', '/user/images/../files/protected.png', '/user/images/%2e%2e/a.png', '/user/images/a%2fb.png', '/user/images/a%5Cb.png', '/user/images/a%252fb.png', '/user/images/%00.png', '/user/images/%FF.png', '/user/images/%E0%A4.png', '/user/images/%', '/user/images/a.png?x=1', '/user/images/a.png#hash', 'https://foreign.invalid/user/images/a.png', '//foreign.invalid/user/images/a.png', '/user/images/CON.png', '/user/images/a\\b.png', '/user/images/a./b.png', '/user/images//a.png']) {
            const denied = await browserResource(owner, crypto.randomUUID(), 'media.delete', { url });
            expect(denied.body).toMatchObject({ status: 'done', error: { code: 'validation' } });
        }
        fs.mkdirSync(path.join(directories.userImages, 'directory.png'));
        expect((await browserResource(owner, 'media-directory', 'media.delete', { url: '/user/images/directory.png' })).body).toMatchObject({ error: { code: 'storage' } });
        expect(fs.readFileSync(protectedFile, 'utf8')).toBe('Keep');
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
    });
    test.each(['target', 'ancestor'])('rejects a symlink %s instead of unlinking or following it where supported', async kind => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const outside = path.join(root, 'outside-media'); fs.mkdirSync(outside);
        const outsideFile = path.join(outside, 'keep.png'); fs.writeFileSync(outsideFile, 'Keep outside');
        const link = path.join(directories.userImages, kind === 'target' ? 'linked.png' : 'linked');
        try { fs.symlinkSync(kind === 'target' ? outsideFile : outside, link, kind === 'target' ? 'file' : process.platform === 'win32' ? 'junction' : 'dir'); } catch { return; }
        const url = kind === 'target' ? '/user/images/linked.png' : '/user/images/linked/keep.png';
        const denied = await browserResource(owner, 'media-symlink', 'media.delete', { url });
        expect(denied.body).toMatchObject({ status: 'done', error: { code: 'storage' } });
        expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
        expect(fs.readFileSync(outsideFile, 'utf8')).toBe('Keep outside');
    });
    test('fences owner loss after lock acquisition before unlink', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const file = path.join(directories.userImages, 'kept.png'); fs.writeFileSync(file, 'Keep');
        const open = fs.openSync;
        let retired = false;
        const fault = jest.spyOn(fs, 'openSync').mockImplementation((target, ...args) => {
            const descriptor = open(target, ...args);
            if (!retired && String(target).startsWith(directories.userImages + path.sep) && String(target).endsWith('.lock')) {
                retired = true; stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
            }
            return descriptor;
        });
        const denied = await browserResource(owner, 'media-owner-drift', 'media.delete', { url: '/user/images/kept.png' });
        fault.mockRestore();
        expect(retired).toBe(true); expect(denied.status).toBe(409);
        expect(fs.readFileSync(file, 'utf8')).toBe('Keep');
    });
    test('rechecks source plan after durable request admission and before unlink', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const file = path.join(directories.userImages, 'kept.png'); fs.writeFileSync(file, 'Keep');
        const rename = fs.renameSync;
        let changed = false;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            const result = rename(from, to);
            if (!changed && String(to).includes(`${path.sep}operations${path.sep}`)) {
                changed = true; fs.writeFileSync(path.join(extension, 'index.js'), 'globalThis.unreviewedEntry = true;');
            }
            return result;
        });
        const denied = await browserResource(owner, 'media-plan-drift', 'media.delete', { url: '/user/images/kept.png' });
        fault.mockRestore();
        expect(changed).toBe(true); expect(denied.body).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(file, 'utf8')).toBe('Keep');
        expect((await browserResource(owner, 'media-after-plan-drift', 'media.delete', { url: '/user/images/kept.png' })).status).toBe(409);
    });
    test('reports post-unlink storage failure as unknown and never replays deletion', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const directory = path.join(directories.userImages, 'uncertain'); fs.mkdirSync(directory);
        const file = path.join(directory, 'image.png'); fs.writeFileSync(file, 'Before');
        const unlink = fs.unlinkSync, lstat = fs.lstatSync;
        let deleted = false;
        const unlinkFault = jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
            const result = unlink(target); if (String(target) === file) deleted = true; return result;
        });
        const statFault = jest.spyOn(fs, 'lstatSync').mockImplementation((target, ...args) => {
            if (deleted && String(target) === directory) throw Object.assign(Error('Storage unavailable after unlink'), { code: 'EIO' });
            return lstat(target, ...args);
        });
        const failed = await browserResource(owner, 'media-uncertain', 'media.delete', { url: '/user/images/uncertain/image.png' });
        unlinkFault.mockRestore(); statFault.mockRestore();
        expect(deleted).toBe(true); expect(failed.body).toMatchObject({ error: { code: 'unknown' } });
        expect(fs.existsSync(file)).toBe(false); fs.writeFileSync(file, 'Operator inspected');
        expect((await browserResource(owner, 'media-uncertain', 'media.delete', { url: '/user/images/uncertain/image.png' })).status).toBe(409);
        expect(fs.readFileSync(file, 'utf8')).toBe('Operator inspected');
    });
    test('fences an uncertain durable receipt after unlink without replay', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const file = path.join(directories.userImages, 'receipt.png'); fs.writeFileSync(file, 'Before');
        const unlink = fs.unlinkSync, rename = fs.renameSync;
        let deleted = false;
        const unlinkFault = jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
            const result = unlink(target); if (String(target) === file) deleted = true; return result;
        });
        const receiptFault = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (deleted && String(to).includes(`${path.sep}operations${path.sep}`)) throw Object.assign(Error('Receipt unavailable'), { code: 'EIO' });
            return rename(from, to);
        });
        const failed = await browserResource(owner, 'media-receipt-uncertain', 'media.delete', { url: '/user/images/receipt.png' });
        unlinkFault.mockRestore(); receiptFault.mockRestore();
        expect(deleted).toBe(true); expect(failed.status).toBe(503);
        expect(readBrowserExecutionOwner(session).status).toBe('unknown');
        fs.writeFileSync(file, 'Operator inspected');
        expect((await browserResource(owner, 'media-receipt-uncertain', 'media.delete', { url: '/user/images/receipt.png' })).status).toBe(409);
        expect(fs.readFileSync(file, 'utf8')).toBe('Operator inspected');
    });
    test('retains a failed unlink receipt and never retries it after storage recovers', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const file = path.join(directories.userImages, 'kept.png'); fs.writeFileSync(file, 'Keep');
        const unlink = fs.unlinkSync;
        const fault = jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
            if (String(target) === file) throw Object.assign(Error('Unlink denied'), { code: 'EACCES' });
            return unlink(target);
        });
        const args = { url: '/user/images/kept.png' };
        const failed = await browserResource(owner, 'media-unlink-failure', 'media.delete', args);
        fault.mockRestore();
        expect(failed.body).toMatchObject({ status: 'done', error: { code: 'storage' } });
        expect((await browserResource(owner, 'media-unlink-failure', 'media.delete', args)).body).toMatchObject({ status: 'done', error: { code: 'storage' } });
        expect(fs.readFileSync(file, 'utf8')).toBe('Keep');
    });
    test('serializes simultaneous duplicates without unlinking twice', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const file = path.join(directories.userImages, 'once.png'); fs.writeFileSync(file, 'Before');
        const unlink = fs.unlinkSync;
        let unlinks = 0;
        const fault = jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
            if (String(target) === file) unlinks++;
            return unlink(target);
        });
        const results = await Promise.all([browserResource(owner, 'media-concurrent', 'media.delete', { url: '/user/images/once.png' }), browserResource(owner, 'media-concurrent', 'media.delete', { url: '/user/images/once.png' })]);
        fault.mockRestore();
        expect(results.map(result => result.body.result)).toEqual([true, true]);
        expect(unlinks).toBe(1); expect(fs.existsSync(file)).toBe(false);
    });
    test('rejects target identity drift before unlink without deleting competing bytes', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const file = path.join(directories.userImages, 'race.png'); fs.writeFileSync(file, 'Before');
        const lstat = fs.lstatSync;
        let inspections = 0;
        const fault = jest.spyOn(fs, 'lstatSync').mockImplementation((target, ...args) => {
            if (String(target) === file && ++inspections === 2) fs.writeFileSync(file, 'Competing image bytes');
            return lstat(target, ...args);
        });
        const denied = await browserResource(owner, 'media-target-race', 'media.delete', { url: '/user/images/race.png' });
        fault.mockRestore();
        expect(denied.body).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(file, 'utf8')).toBe('Competing image bytes');
    });
    test('rejects ancestor identity drift after lock acquisition', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const file = path.join(directories.userImages, 'kept.png'); fs.writeFileSync(file, 'Keep');
        const open = fs.openSync, lstat = fs.lstatSync;
        let locked = false;
        const openFault = jest.spyOn(fs, 'openSync').mockImplementation((target, ...args) => {
            const descriptor = open(target, ...args);
            if (String(target).startsWith(directories.userImages + path.sep) && String(target).endsWith('.lock')) locked = true;
            return descriptor;
        });
        const statFault = jest.spyOn(fs, 'lstatSync').mockImplementation((target, ...args) => {
            const stat = lstat(target, ...args);
            return locked && String(target) === directories.userImages
                ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: stat.ino + (typeof stat.ino === 'bigint' ? 1n : 1) }) : stat;
        });
        const denied = await browserResource(owner, 'media-ancestor-race', 'media.delete', { url: '/user/images/kept.png' });
        openFault.mockRestore(); statFault.mockRestore();
        expect(locked).toBe(true); expect(denied.body).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(file, 'utf8')).toBe('Keep');
    });
    test('reports plan drift following unlink as unknown and retires the bridge', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const file = path.join(directories.userImages, 'uncertain-plan.png'); fs.writeFileSync(file, 'Before');
        const unlink = fs.unlinkSync;
        const fault = jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
            const result = unlink(target);
            if (String(target) === file) fs.writeFileSync(path.join(extension, 'index.js'), 'globalThis.unreviewedEntry = true;');
            return result;
        });
        const args = { url: '/user/images/uncertain-plan.png' };
        const failed = await browserResource(owner, 'media-post-unlink-plan', 'media.delete', args);
        fault.mockRestore();
        expect(failed.body).toMatchObject({ error: { code: 'unknown' } });
        expect(fs.existsSync(file)).toBe(false); fs.writeFileSync(file, 'Operator inspected');
        expect((await browserResource(owner, 'media-post-unlink-plan', 'media.delete', args)).status).toBe(409);
        expect(fs.readFileSync(file, 'utf8')).toBe('Operator inspected');
    });
    test('rejects an account images root symlink where supported', async () => {
        const { owner } = await admitted({}, ['dom', 'network', 'data', 'files']);
        const outside = path.join(root, 'outside-account-images'); fs.mkdirSync(outside);
        const file = path.join(outside, 'keep.png'); fs.writeFileSync(file, 'Keep outside');
        fs.rmdirSync(directories.userImages);
        try { fs.symlinkSync(outside, directories.userImages, process.platform === 'win32' ? 'junction' : 'dir'); } catch { fs.mkdirSync(directories.userImages); return; }
        const denied = await browserResource(owner, 'media-root-symlink', 'media.delete', { url: '/user/images/keep.png' });
        expect(denied.body).toMatchObject({ error: { code: 'storage' } });
        expect(fs.readFileSync(file, 'utf8')).toBe('Keep outside');
    });
});

describe('source-browser unused resource read release', () => {
    test.each(['characters', 'presets'])('releases %s reads without mutation or reusable commit authority', async family => {
        await selectedChat();
        const { owner } = await admitted(), name = family === 'characters' ? 'Ada' : 'browser-test';
        const settingsBefore = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const cardBefore = fs.readFileSync(path.join(directories.characters, 'Ada.png'));
        const presetBefore = fs.readFileSync(path.join(directories.openAI_Settings, 'browser-test.json'));
        const observed = await browserResource(owner, 'resource-release-read', `${family}.read`, { name });
        expect(observed.status).toBe(200);
        const snapshot = observed.body.result, args = { readId: snapshot.readId };
        const released = await browserResource(owner, 'resource-release', `${family}.release`, args);
        expect(released.status).toBe(200);
        expect(released.body).toMatchObject({ status: 'done', result: { released: true, fresh: true } });
        expect((await browserResource(owner, 'resource-release', `${family}.release`, args)).body).toMatchObject({ result: { released: true, fresh: false } });
        expect((await browserResource(owner, 'resource-release-next-read', `${family}.read`, { name })).body).toMatchObject({ result: { fresh: true } });
        const patch = family === 'characters' ? { id: snapshot.id, character: { description: 'Released read must not save' } }
            : { name, preset: { ...snapshot.data, settings: { ...snapshot.data.settings, temperature: 0.91 } } };
        const saved = await browserResource(owner, 'resource-released-commit', `${family}.commit`, { ...patch, readId: snapshot.readId, expectedRevision: snapshot.revision });
        expect(saved.body).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settingsBefore);
        expect(fs.readFileSync(path.join(directories.characters, 'Ada.png'))).toEqual(cardBefore);
        expect(fs.readFileSync(path.join(directories.openAI_Settings, 'browser-test.json'))).toEqual(presetBefore);
    });
    test.each(['characters.release', 'presets.release'])('requires data approval before %s', async operation => {
        const { owner } = await admitted({}, ['dom', 'network']);
        expect((await browserResource(owner, 'unapproved-release', operation, { readId: 'unissued' })).status).toBe(403);
    });
});

describe('source-browser Persona writes', () => {
    function seedPersona() {
        const settings = readSettings(directories);
        settings.user_avatar = 'first.png'; settings.username = 'First';
        settings.power_user = { personas: { 'first.png': 'First' }, default_persona: 'first.png',
            persona_descriptions: { 'first.png': { description: 'Before browser Persona', position: 1, depth: 2, role: 0,
                connections: [{ type: 'character', id: 'Ada', api_key: privateKey }], vendor: { retain: true } } },
            persona_description: 'Before browser Persona', persona_description_position: 0, persona_description_depth: 2, persona_description_role: 0,
        };
        writeSettings(directories, settings);
        const bytes = fs.readFileSync(path.join(serverDirectory, 'default/content/companion-user.png'));
        fs.writeFileSync(path.join(directories.avatars, 'first.png'), bytes);
        return { settings, bytes };
    }
    test.each([
        ['replace', 'current', false], ['replace', '', false], ['upsert', 'fIrSt', false],
        ['create', 'Created source Persona', true], ['upsert', 'Created source Persona', true],
    ])('publishes %s for %s once through an inspected Persona identity', async (mode, name, creating) => {
        const { bytes } = seedPersona();
        const { owner } = await admitted();
        const before = JSON.parse(fs.readFileSync(path.join(directories.root, 'settings.json'), 'utf8'));
        const read = await browserResource(owner, 'persona-inspect', 'personas.inspect', { name });
        expect(read.status).toBe(200);
        expect(read.body).toMatchObject({ status: 'done', result: { name, fresh: true, persona: creating ? null : { avatar_id: 'first.png', position: 1 } } });
        expect(JSON.stringify(read.body)).not.toContain(privateKey);
        const duplicate = await browserResource(owner, 'persona-inspect', 'personas.inspect', { name });
        expect(duplicate.body.result).toEqual({ ...read.body.result, fresh: false });
        const uploaded = writeCard(bytes, JSON.stringify({ name: 'Uploaded browser Persona' }));
        const persona = { ...(read.body.result.persona ?? {}), avatar_id: creating ? 'created.png' : 'first.png', name: 'Saved Persona',
            description: 'Saved actual source Persona', title: 'Browser-managed write', position: 1, depth: 7, role: 2,
            avatar: { $browserBlob: { encoding: 'base64', data: uploaded.toString('base64') } },
        };
        const args = { name, readId: read.body.result.readId, expectedRevision: read.body.result.revision, persona, mode, render: 'immediate' };
        const saved = await browserResource(owner, 'persona-commit', 'personas.commit', args);
        expect(saved.status).toBe(200);
        expect(saved.body).toMatchObject({ status: 'done', result: { value: mode === 'replace' ? null : creating, fresh: true, requiresReview: true,
            render: { requested: 'immediate', performed: false, reason: 'approval-required' } } });
        const settings = readSettings(directories), id = creating ? 'created.png' : 'first.png';
        expect(settings.power_user.personas[id]).toBe(creating ? name : 'Saved Persona');
        expect(settings.power_user.persona_descriptions[id]).toMatchObject({ description: 'Saved actual source Persona', title: 'Browser-managed write', position: 1, depth: 7, role: 2 });
        expect(fs.readFileSync(path.join(directories.avatars, id))).toEqual(uploaded);
        expect(settings.oai_settings).toEqual(before.oai_settings);
        expect(settings.extension_settings).toEqual(before.extension_settings);
        if (creating) {
            expect(settings.username).toBe('First'); expect(settings.user_avatar).toBe('first.png');
            expect(settings.power_user.persona_descriptions['first.png']).toEqual(before.power_user.persona_descriptions['first.png']);
            expect(fs.readFileSync(path.join(directories.avatars, 'first.png'))).toEqual(bytes);
        } else {
            expect(settings.username).toBe('Saved Persona'); expect(settings.power_user.persona_description_position).toBe(0);
            expect(settings.power_user.persona_descriptions[id]).toMatchObject({ vendor: { retain: true }, connections: [{ type: 'character', id: 'Ada', api_key: privateKey }] });
        }
        expect((await browserResource(owner, 'after-persona-commit', 'personas.inspect', { name: id })).status).toBe(409);
        expect((await browserResource(owner, 'persona-commit', 'personas.commit', args)).status).toBe(409);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
    });
    test('keeps duplicate creation a no-op and leaves the approved realm usable', async () => {
        seedPersona();
        const { owner } = await admitted(), before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const read = await browserResource(owner, 'existing-persona', 'personas.inspect', { name: 'FIRST' });
        const result = await browserResource(owner, 'duplicate-persona', 'personas.commit', { name: 'FIRST', readId: read.body.result.readId,
            expectedRevision: read.body.result.revision, mode: 'create', persona: {} });
        expect(result.body).toMatchObject({ status: 'done', result: { value: false, requiresReview: false, fresh: true } });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        expect((await browserResource(owner, 'still-approved-persona', 'personas.inspect', { name: 'current' })).status).toBe(200);
    });
    test.each(['personas.inspect', 'personas.release', 'personas.delete'])('requires data approval for %s before exposing or changing Personas', async operation => {
        seedPersona();
        const { owner } = await admitted({}, ['dom', 'network']);
        const response = await browserResource(owner, 'unapproved-persona', operation, { name: 'current' });
        expect(response.status).toBe(403);
        expect(JSON.stringify(response.body)).not.toContain('Before browser Persona');
    });
});

describe('source-browser Persona deletion', () => {
    test.each([[true, true], [true, false], [false, true], [false, false]])('deletes the selected Persona with pristine=%s and autoLock=%s', async (pristine, autoLock) => {
        const { selection, file, rows } = await selectedPersonaChat(pristine, autoLock);
        const settings = readSettings(directories); settings.power_user.default_persona = 'first.png'; writeSettings(directories, settings);
        const nextAvatar = fs.readFileSync(path.join(directories.avatars, 'next.png'));
        const { owner } = await admitted(selection), before = readSettings(directories);
        const result = await browserResource(owner, 'persona-delete', 'personas.delete', { name: 'current' });
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ status: 'done', result: { value: true, requiresReview: true, fresh: true,
            render: { requested: 'immediate', performed: false, reason: 'approval-required' } } });
        const after = readSettings(directories);
        expect(after).toMatchObject({ user_avatar: 'next.png', username: 'Next', power_user: { default_persona: null, personas: { 'next.png': 'Next' } } });
        expect(after.power_user.personas).not.toHaveProperty('first.png');
        expect(after.power_user.persona_descriptions).not.toHaveProperty('first.png');
        expect(after.oai_settings).toEqual(before.oai_settings);
        expect(fs.existsSync(path.join(directories.avatars, 'first.png'))).toBe(false);
        expect(fs.readFileSync(path.join(directories.avatars, 'next.png'))).toEqual(nextAvatar);
        const stored = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(stored[0].vendorHeader).toEqual(rows[0].vendorHeader);
        if (autoLock) expect(stored[0].chat_metadata.persona).toBe('next.png');
        else expect(stored[0].chat_metadata).not.toHaveProperty('persona');
        if (pristine) {
            expect(stored[1].mes).toContain('Hello Next: Next persona');
            expect(stored[0].chat_metadata.variables.greetingRuns).toBe(1);
        } else {
            expect(stored.slice(1)).toEqual(rows.slice(1));
            expect(stored[0].chat_metadata.variables.greetingRuns).toBe(0);
        }
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
        const bytes = fs.readFileSync(file);
        expect((await browserResource(owner, 'persona-delete', 'personas.delete', { name: 'current' })).status).toBe(409);
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
    });
    test('missing or ambiguous deletion is a non-retiring false no-op', async () => {
        await selectedPersonaChat(false, false);
        const settings = readSettings(directories); settings.power_user.personas['next.png'] = 'FIRST'; writeSettings(directories, settings);
        const { owner } = await admitted(), before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        for (const name of ['Missing', 'fIrSt']) {
            const result = await browserResource(owner, `no-delete-${name}`, 'personas.delete', { name });
            expect(result.status).toBe(200); expect(result.body).toMatchObject({ result: { value: false, requiresReview: false, fresh: true } });
        }
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        expect((await browserResource(owner, 'still-approved-after-delete', 'personas.inspect', { name: 'first.png' })).status).toBe(200);
    });
});

describe('source-browser group Persona lifecycle', () => {
    test.each([[false, false], [false, true], [true, false], [true, true]])('retains approved group Persona selection and exact historical rows (headerless=%s, autoLock=%s)', async (headerless, autoLock) => {
        const chat = await selectedPersonaGroup({ headerless, autoLock }), before = readSettings(directories);
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'files', 'live-chat']);
        const { started, args, value: result } = await startPersona(owner, 'group-persona-select', 'next.png');
        expect(result).toMatchObject({ state: 'done', result: { changed: true, identityChanged: true, autoLocked: autoLock, requiresReview: false,
            catalog: { selectedId: 'next.png', username: 'Next', powerUser: { persona_description: 'Next persona' } }, groupReload: { created: false } } });
        const metadata = { ...(headerless ? {} : chat.rows[0].chat_metadata), ...(autoLock ? { persona: 'next.png' } : {}) };
        expect(result.result.chat.metadata).toMatchObject(metadata);
        expect(result.result.chat.messages).toEqual(headerless ? chat.rows : chat.rows.slice(1));
        const expectedRows = headerless && !autoLock ? chat.rows : [{ ...(headerless ? {} : chat.rows[0]), chat_metadata: metadata }, ...(headerless ? chat.rows : chat.rows.slice(1))];
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(expectedRows);
        expect(readSettings(directories).power_user.persona_descriptions).toEqual(before.power_user.persona_descriptions);
        expect(readSettings(directories).oai_settings).toEqual(before.oai_settings);
        expect((await browserResource(owner, 'group-persona-select', 'personas.select.start', args)).body).toEqual(started.body);
        expect((await browserResource(owner, 'group-persona-still-approved', 'macro.snapshot')).status).toBe(200);
        const returned = await startPersona(owner, 'group-persona-return', 'first.png');
        expect(returned.value).toMatchObject({ state: 'done', result: { identityChanged: true, catalog: { selectedId: 'first.png' } } });
        expect((await browserResource(owner, 'group-persona-after-return', 'macro.snapshot')).status).toBe(200);
        expect(JSON.stringify(result)).not.toContain(privateKey);
    });

    test('retains an alias on the same group Persona without manufacturing a metadata header or changed events', async () => {
        const chat = await selectedPersonaGroup({ autoLock: false }), { owner } = await admitted(chat.selection);
        const before = fs.readFileSync(path.join(root, 'settings.json')), transcript = fs.readFileSync(chat.file);
        const { value: result } = await startPersona(owner, 'same-group-persona', 'first.png');
        expect(result).toMatchObject({ state: 'done', result: { changed: false, identityChanged: false, autoLocked: false, requiresReview: false,
            catalog: { selectedId: 'first.png', username: 'Group temporary alias' }, chat: { messages: chat.rows } } });
        expect(result.result).not.toHaveProperty('groupReload');
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });

    test('fences browser group Persona mutation behind a generation owned through another group reference', async () => {
        const chat = await selectedPersonaGroup(), { owner } = await admitted(chat.selection);
        const before = fs.readFileSync(path.join(root, 'settings.json')), transcript = fs.readFileSync(chat.file);
        createGeneration({ handle: session.handle, characterId: 'another-group', chatId: chat.selection.chatId, clientRequestId: 'browser-shared-persona', type: 'normal', targetKind: 'group', directories });
        const { value: result } = await startPersona(owner, 'blocked-group-persona', 'next.png');
        expect(result).toMatchObject({ state: 'done', error: { code: 'conflict' } });
        expect((await browserResource(owner, 'blocked-group-persona-terminal', 'personas.select.poll', { invocationId: result.invocationId })).body.result).toEqual(result);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });

    test.each(['descriptor', 'transcript', 'global-card', 'owner'])('rejects group Persona selection after approved %s drift', async change => {
        const chat = await selectedPersonaGroup();
        const nonmember = await saveCharacter(session, { characterId: 'Nonmember', card: { name: 'Nonmember', description: 'Reviewed global card' } });
        const { owner } = await admitted(chat.selection), before = fs.readFileSync(path.join(root, 'settings.json'));
        const catalog = await browserResource(owner, 'drifted-group-persona-read', 'personas.read');
        if (change === 'descriptor') fs.writeFileSync(chat.groupFile, JSON.stringify({ ...chat.group, name: 'Unreviewed group' }));
        else if (change === 'transcript') writeChat(chat.file, [...chat.rows, { name: 'Historical', is_user: true, mes: 'Concurrent group message' }]);
        else if (change === 'global-card') await saveCharacter(session, { characterId: 'Nonmember', create: false, expectedRevision: nonmember.revision, card: { name: 'Nonmember', description: 'Unreviewed global card' } });
        else await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true });
        const transcript = fs.readFileSync(chat.file);
        const result = await browserResource(owner, 'drifted-group-persona-select', 'personas.select.start', { id: 'next.png', expectedRevision: catalog.body.result.revision });
        const terminal = result.body.result ? await observePersona(owner, result.body.result) : result.body;
        expect(result.status === 409 || terminal.error?.code === 'conflict').toBe(true);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });

    test('retains an uncertain terminal receipt and fences a concurrent provider edit after Persona publication', async () => {
        const chat = await selectedPersonaGroup(), { owner } = await admitted(chat.selection);
        const catalog = await browserResource(owner, 'provider-raced-persona-read', 'personas.read');
        const rename = fs.renameSync;
        let changed = false;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            const result = rename(source, destination);
            if (!changed && destination === chat.file) {
                changed = true;
                const settings = readSettings(directories); settings.oai_settings.custom_model = 'Concurrent unreviewed model'; writeSettings(directories, settings);
            }
            return result;
        });
        const result = await browserResource(owner, 'provider-raced-persona-select', 'personas.select.start', { id: 'next.png', expectedRevision: catalog.body.result.revision });
        const terminal = await observePersona(owner, result.body.result);
        expect(changed).toBe(true);
        expect(terminal).toMatchObject({ state: 'done', error: { code: expect.stringMatching(/^(unknown|conflict)$/) } });
        expect((await browserResource(owner, 'provider-raced-persona-terminal', 'personas.select.poll', { invocationId: terminal.invocationId })).body.result).toEqual(terminal);
        expect((await browserResource(owner, 'provider-raced-persona-next', 'macro.snapshot')).status).toBe(409);
        expect(readSettings(directories).oai_settings.custom_model).toBe('Concurrent unreviewed model');
    });

    test.each([false, true])('browser deletion clears the selected group lock and never rewrites historical greetings (headerless=%s)', async headerless => {
        const chat = await selectedPersonaGroup({ headerless }), { owner } = await admitted(chat.selection);
        const result = await browserResource(owner, 'delete-group-persona', 'personas.delete', { name: 'current' });
        expect(result.body).toMatchObject({ status: 'done', result: { value: true, requiresReview: true } });
        const metadata = { ...(headerless ? {} : chat.rows[0].chat_metadata), persona: 'next.png' };
        const expectedRows = [{ ...(headerless ? {} : chat.rows[0]), chat_metadata: metadata }, ...(headerless ? chat.rows : chat.rows.slice(1))];
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(expectedRows);
        expect(readSettings(directories).user_avatar).toBe('next.png');
        expect(fs.existsSync(path.join(directories.avatars, 'first.png'))).toBe(false);
        const settings = fs.readFileSync(path.join(root, 'settings.json')), transcript = fs.readFileSync(chat.file);
        expect((await browserResource(owner, 'delete-group-persona', 'personas.delete', { name: 'current' })).status).toBe(409);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });

    test('browser deletion of the last group Persona retains its active identity without fabricating a successor', async () => {
        const chat = await selectedPersonaGroup({ headerless: false, last: true }), { owner } = await admitted(chat.selection);
        const result = await browserResource(owner, 'delete-last-group-persona', 'personas.delete', { name: 'current' });
        expect(result.body).toMatchObject({ status: 'done', result: { value: true, requiresReview: true } });
        const saved = readSettings(directories);
        expect(saved.user_avatar).toBe('first.png'); expect(saved.username).toBe('Group temporary alias');
        expect(saved.power_user.personas).toEqual({}); expect(saved.power_user.persona_description).toBe('First persona');
        const metadata = { ...chat.rows[0].chat_metadata }; delete metadata.persona;
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual([{ ...chat.rows[0], chat_metadata: metadata }, ...chat.rows.slice(1)]);
        expect(result.body.result).not.toHaveProperty('events');
    });

    test('retains an unknown group Persona deletion outcome without replay after publication loses acknowledgement', async () => {
        const chat = await selectedPersonaGroup(), { owner } = await admitted(chat.selection), rename = fs.renameSync;
        let publications = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            const result = rename(source, destination);
            if (destination === chat.file) { publications++; throw Error('Group Persona metadata acknowledgement lost'); }
            return result;
        });
        const result = await browserResource(owner, 'unknown-group-persona-delete', 'personas.delete', { name: 'current' });
        expect(result.body).toMatchObject({ status: 'done', error: { code: 'unknown' } });
        expect(readSettings(directories).user_avatar).toBe('next.png');
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual([{ chat_metadata: { persona: 'next.png' } }, ...chat.rows]);
        expect((await browserResource(owner, 'unknown-group-persona-delete', 'personas.delete', { name: 'current' })).status).toBe(409);
        expect(publications).toBe(1);
        expect(fs.existsSync(path.join(directories.avatars, 'next.png'))).toBe(true);
    });
});

describe('source-browser explicit Persona lifecycle', () => {
    test.each(['start', 'poll', 'ack', 'cancel'])('requires data approval but not persona-auto for personas.select.%s', async operation => {
        const chat = await selectedPersonaChat(true, false), { owner } = await admitted(chat.selection, ['dom', 'network']);
        const settings = fs.readFileSync(path.join(root, 'settings.json')), transcript = fs.readFileSync(chat.file);
        expect((await browserResource(owner, 'explicit-denied', `personas.select.${operation}`, {})).status).toBe(403);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });

    test.each([
        ['missing revision', 'personas.select.start', () => ({ id: 'next.png' })],
        ['stale revision', 'personas.select.start', () => ({ id: 'next.png', expectedRevision: '0'.repeat(64) })],
        ['forged start field', 'personas.select.start', revision => ({ id: 'next.png', expectedRevision: revision, choiceId: 'first.png' })],
        ['legacy synchronous operation', 'personas.select', () => ({ id: 'next.png' })],
    ])('rejects %s without changing Persona or transcript', async (_name, operation, argumentsFor) => {
        const chat = await selectedPersonaChat(true, false), { owner } = await admitted(chat.selection);
        const catalog = await browserResource(owner, 'invalid-explicit-read', 'personas.read');
        const settings = fs.readFileSync(path.join(root, 'settings.json')), transcript = fs.readFileSync(chat.file);
        const response = await browserResource(owner, 'invalid-explicit-start', operation, argumentsFor(catalog.body.result.revision));
        const terminal = response.body.result?.invocationId ? await observePersona(owner, response.body.result) : response.body;
        expect(response.status >= 400 || ['validation', 'conflict', 'unsupported'].includes(terminal.error?.code)).toBe(true);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });

    test('selects without a conversation and keeps the terminal receipt without inventing chat state', async () => {
        await selectedPersonaChat(true, true);
        const { owner } = await admitted(), { started, args, value: done } = await startPersona(owner, 'no-chat-select', 'next.png');
        expect(done).toMatchObject({ state: 'done', result: { changed: true, identityChanged: true, autoLocked: false, requiresReview: false,
            catalog: { selectedId: 'next.png', username: 'Next' } } });
        expect(done.result).not.toHaveProperty('chat');
        expect(done.result).not.toHaveProperty('greeting');
        expect(done.result).not.toHaveProperty('groupReload');
        expect(readSettings(directories)).toMatchObject({ user_avatar: 'next.png', username: 'Next' });
        const settings = fs.readFileSync(path.join(root, 'settings.json'));
        expect((await browserResource(owner, 'no-chat-select', 'personas.select.start', args)).body).toEqual(started.body);
        expect((await browserResource(owner, 'no-chat-terminal', 'personas.select.poll', { invocationId: done.invocationId })).body.result).toEqual(done);
        const stale = await browserResource(owner, 'no-chat-consumed', 'personas.select.start', args);
        const rejected = stale.body.result ? await observePersona(owner, stale.body.result) : stale.body;
        expect(rejected).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test.each([false, true])('awaits the character observation hook and publishes one canonical greeting (live-chat=%s)', async live => {
        const chat = await selectedPersonaChat(true, true), { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'generation', ...(live ? ['files', 'live-chat'] : [])]);
        const { started, args, value: pending } = await startPersona(owner, 'explicit-character-start', 'next.png');
        expect(pending).toMatchObject({ state: 'pending', callback: { event: 'character_edited', args: [{ detail: { id: 'Ada', character: { name: 'Ada' } } }] } });
        expect(JSON.stringify(pending)).not.toContain(privateKey);
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse)[1]).toEqual(chat.rows[1]);
        expect((await browserResource(owner, 'explicit-character-start', 'personas.select.start', args)).body).toEqual(started.body);
        for (const suffix of ['first', 'repeat']) {
            const poll = await browserResource(owner, `explicit-prompt-poll-${suffix}`, 'generation.prompts.poll');
            expect(poll.status).toBe(200);
            expect(poll.body.result).toEqual({ sequence: 0, callbacks: [], releases: [] });
        }
        expect((await browserResource(owner, 'explicit-prompt-mutation-fenced', 'generation.prompts.remove', { sequence: 1, ids: [] })).status).toBe(409);
        const acknowledgement = { invocationId: pending.invocationId, callbackId: pending.callback.callbackId };
        expect((await browserResource(owner, 'explicit-forged-observation', 'personas.select.ack', { ...acknowledgement, result: { input: '', output: '' } })).body).toMatchObject({ error: { code: 'validation' } });
        expect((await browserResource(owner, 'explicit-character-ack', 'personas.select.ack', acknowledgement)).body.result).toEqual({ acknowledged: true });
        const done = await observePersona(owner, { invocationId: pending.invocationId, state: 'pending' });
        expect(done).toMatchObject({ state: 'done', result: { changed: true, identityChanged: true, autoLocked: true, requiresReview: !live,
            catalog: { selectedId: 'next.png' }, greeting: { refreshed: true }, chat: { metadata: { variables: { greetingRuns: 1, keep: true } } } } });
        const stored = fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(stored[0].vendorHeader).toEqual(chat.rows[0].vendorHeader);
        expect(stored[1].mes).toContain('Hello Next: Next persona');
        expect(done.result.chat.messages).toEqual(stored.slice(1));
        expect((await browserResource(owner, 'explicit-character-terminal', 'personas.select.poll', { invocationId: pending.invocationId })).body.result).toEqual(done);
        expect((await browserResource(owner, 'explicit-character-after', 'macro.snapshot')).status).toBe(live ? 200 : 409);
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(stored);
    });

    test.each(['cancel', 'stop'])('does not replay a partially selected Persona after pending hook %s', async action => {
        const chat = await selectedPersonaChat(true, true), { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'files', 'live-chat']);
        const { args, value: pending } = await startPersona(owner, 'explicit-cancel-start', 'next.png');
        expect(pending.callback.event).toBe('character_edited');
        // Identity and its auto-lock are durable before the observation hook; the greeting is not.
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual([
            { ...chat.rows[0], chat_metadata: { ...chat.rows[0].chat_metadata, persona: 'next.png' } }, ...chat.rows.slice(1),
        ]);
        const transcript = fs.readFileSync(chat.file);
        if (action === 'stop') {
            expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
            expect((await browserResource(owner, 'explicit-late-ack', 'personas.select.ack', { invocationId: pending.invocationId, callbackId: pending.callback.callbackId })).status).toBe(409);
        } else {
            expect((await browserResource(owner, 'explicit-cancel', 'personas.select.cancel', { invocationId: pending.invocationId })).body.result).toEqual({ invocationId: pending.invocationId, cancelled: true });
            const done = await observePersona(owner, { invocationId: pending.invocationId, state: 'pending' });
            expect(done).toMatchObject({ state: 'done', error: { code: 'unknown', message: expect.stringContaining('Do not automatically retry') } });
            expect((await browserResource(owner, 'explicit-cancel-terminal', 'personas.select.poll', { invocationId: pending.invocationId })).body.result).toEqual(done);
        }
        expect((await browserResource(owner, 'explicit-cancel-after', 'macro.snapshot')).status).toBe(409);
        expect((await browserResource(owner, 'explicit-replay-after-cancel', 'personas.select.start', args)).status).toBe(409);
        expect(readSettings(directories).user_avatar).toBe('next.png');
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });
});

describe('source-browser staged group Persona callbacks', () => {
    async function freshGroup() {
        const chat = await selectedPersonaGroup({ autoLock: false });
        await saveCharacter(session, { characterId: 'Member-0', create: false, expectedRevision: readCharacterSync(session, 'Member-0').revision, card: { name: 'Member-0', first_mes: '', alternate_greetings: [], description: 'Shared source card' } });
        await saveCharacter(session, { characterId: 'Member-1', create: false, expectedRevision: readCharacterSync(session, 'Member-1').revision, card: { name: 'Member-1', first_mes: 'Original B greeting', description: 'Second source card' } });
        await saveCharacter(session, { characterId: 'Decoy', image: fixturePortrait, card: { name: 'Decoy', first_mes: 'Do not run the decoy greeting', description: 'Reviewed nonmember avatar', extensions: { private_proxy: { api_key: privateKey } } } });
        const settings = readSettings(directories);
        settings.power_user.experimental_macro_engine = true;
        settings.power_user.persona_descriptions['first.png'].connections = [];
        settings.power_user.persona_descriptions['next.png'].connections = [{ type: 'group', id: chat.selection.groupId }];
        writeSettings(directories, settings);
        const otherFile = path.join(directories.groupChats, 'descriptor-decoy.jsonl');
        writeChat(otherFile, [{ name: 'Historical decoy', is_user: false, mes: 'Never touch this descriptor-selected chat' }]);
        chat.group = { ...chat.group, members: ['Member-0.png', 'Member-0.png', 'Member-1.png'], chats: [chat.selection.chatId, 'descriptor-decoy'], chat_id: 'descriptor-decoy' };
        fs.writeFileSync(chat.groupFile, JSON.stringify(chat.group));
        fs.writeFileSync(chat.file, '');
        return { ...chat, otherFile };
    }
    const capabilities = namespace => ['dom', 'network', 'data', 'files', 'live-chat', ...(namespace === 'auto' ? ['persona-auto'] : [])];
    async function acceptGreeting(owner, namespace, invocationId, index, text, file) {
        const next = () => observePersona(owner, { invocationId, state: 'pending' }, namespace);
        const received = await next();
        expect(received).toMatchObject({ state: 'pending', callback: { event: 'message_received', args: [index, 'first_message'],
            context: { greeting: { mes: expect.stringContaining(text), is_user: false, is_system: false } } } });
        const ack = { invocationId, callbackId: received.callback.callbackId };
        const send = args => browserResource(owner, crypto.randomUUID(), `personas.${namespace}.ack`, args);
        expect((await send({ ...ack, result: { output: 'Forged' } })).body.error.code).toBe('validation');
        expect(await next()).toEqual(received);
        if (!index) {
            const snapshot = (await browserResource(owner, 'received-snapshot', 'macro.snapshot')).body.result;
            const { drop, ...variables } = snapshot.chat.variables;
            expect(drop).toBe('transient');
            expect((await browserResource(owner, 'received-delete', 'macro.commit', { scope: 'chat', expectedRevision: snapshot.chat.revision,
                variables: { ...variables, received: 'yes' } })).body.result.requiresReview).toBe(false);
        }
        expect((await send(ack)).body.result).toEqual({ acknowledged: true });
        const rendered = await next();
        expect(rendered).toMatchObject({ callback: { event: 'character_message_rendered', args: [index, 'first_message'] } });
        if (!index) expect(rendered.callback.context.chatMetadata.variables).toEqual({ stagedA: expect.anything(), received: 'yes' });
        expect((await send(ack)).body.result).toEqual({ acknowledged: true });
        expect(await next()).toEqual(rendered);
        expect(fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual([{ chat_metadata: expect.any(Object) }]);
        expect((await send({ invocationId, callbackId: rendered.callback.callbackId })).body.result).toEqual({ acknowledged: true });
        return received.callback.context.greeting;
    }

    test.each(['select', 'auto'])('preserves shared character mutations, exact attachment and staged A effects in B callback through personas.%s', async namespace => {
        const chat = await freshGroup();
        const descriptor = fs.readFileSync(chat.groupFile), decoyChat = fs.readFileSync(chat.otherFile);
        const cardFiles = ['Member-0.png', 'Member-1.png', 'Decoy.png'].map(avatar => path.join(directories.characters, avatar));
        const cards = cardFiles.map(file => fs.readFileSync(file));
        const { owner } = await admitted(chat.selection, capabilities(namespace));
        const { started, args, value: empty } = await startPersona(owner, 'staged-group-start', 'next.png', namespace);
        expect(empty).toMatchObject({ state: 'pending', callback: { event: 'character_first_message_selected', args: [{ output: '', character: { name: 'Member-0', avatar: 'Member-0.png' } }], context: { catalog: { selectedId: 'next.png' }, chatMetadata: { integrity: expect.any(String) } } } });
        expect(empty.callback.args[0]).not.toHaveProperty('input');
        expect(JSON.stringify(empty)).not.toContain(privateKey);
        expect(fs.readFileSync(chat.file, 'utf8')).toBe('');
        const acknowledgement = { invocationId: empty.invocationId, callbackId: empty.callback.callbackId,
            result: { output: '', character: { name: 'Shared alias', avatar: 'Member-0.png', first_mes: 'Shared next greeting' } } };
        expect((await browserResource(owner, 'staged-empty-ack', `personas.${namespace}.ack`, acknowledgement)).body.result).toEqual({ acknowledged: true });
        expect((await browserResource(owner, 'staged-empty-duplicate-ack', `personas.${namespace}.ack`, acknowledgement)).body.result).toEqual({ acknowledged: true });
        const a = await observePersona(owner, { invocationId: empty.invocationId, state: 'pending' }, namespace);
        expect(a).toMatchObject({ state: 'pending', callback: { event: 'character_first_message_selected', args: [{ input: 'Shared next greeting', output: '', character: { name: 'Shared alias', avatar: 'Member-0.png', first_mes: 'Shared next greeting' } }] } });
        expect(a.callback.callbackId).not.toBe(empty.callback.callbackId);
        expect((await browserResource(owner, 'staged-conflicting-ack', `personas.${namespace}.ack`, { ...acknowledgement, result: { ...acknowledgement.result, output: 'Replay forbidden' } })).body).toMatchObject({ error: { code: 'conflict' } });
        expect((await browserResource(owner, 'staged-a-ack', `personas.${namespace}.ack`, { invocationId: a.invocationId, callbackId: a.callback.callbackId,
            result: { input: '', output: 'A {{setvar::stagedA::7}}{{setglobalvar::stagedG::11}}{{setvar::drop::transient}}', character: { name: 'Shared alias', avatar: 'Member-0.png' } } })).body.result).toEqual({ acknowledged: true });
        const first = await acceptGreeting(owner, namespace, a.invocationId, 0, 'A ', chat.file);
        const b = await observePersona(owner, { invocationId: a.invocationId, state: 'pending' }, namespace);
        expect(b).toMatchObject({ state: 'pending', callback: { event: 'character_first_message_selected', args: [{ input: 'Original B greeting', character: { name: 'Member-1', avatar: 'Member-1.png' } }],
            context: { chatMetadata: { integrity: empty.callback.context.chatMetadata.integrity, variables: { stagedA: expect.anything() } } } } });
        expect(Number(b.callback.context.chatMetadata.variables.stagedA)).toBe(7);
        const snapshot = (await browserResource(owner, 'staged-b-snapshot', 'macro.snapshot')).body.result;
        expect(Number(snapshot.chat.variables.stagedA)).toBe(7);
        expect(Number(snapshot.global.variables.stagedG)).toBe(11);
        const localArgs = { scope: 'chat', expectedRevision: snapshot.chat.revision, variables: { ...snapshot.chat.variables, stagedA: Number(snapshot.chat.variables.stagedA) + 1, fromB: 'saved' } };
        const saved = await browserResource(owner, 'staged-b-local', 'macro.commit', localArgs);
        expect(saved.body).toMatchObject({ status: 'done', result: { requiresReview: false } });
        const globalArgs = { scope: 'global', expectedRevision: snapshot.global.revision, variables: { ...snapshot.global.variables, stagedG: Number(snapshot.global.variables.stagedG) + 1 } };
        expect((await browserResource(owner, 'staged-b-global', 'macro.commit', globalArgs)).body).toMatchObject({ status: 'done', result: { requiresReview: false } });
        const duringB = (await browserResource(owner, 'staged-b-after-save', 'macro.snapshot')).body.result;
        expect(duringB.chat.variables).toMatchObject({ stagedA: 8, fromB: 'saved' });
        expect(duringB.global.variables).toMatchObject({ stagedG: 12 });
        expect((await browserResource(owner, 'staged-b-ack', `personas.${namespace}.ack`, { invocationId: b.invocationId, callbackId: b.callback.callbackId,
            result: { input: 'Changed input is not the selected output', output: 'B {{getvar::stagedA}}/{{getglobalvar::stagedG}} {{incvar::stagedA}}{{incglobalvar::stagedG}}', character: { name: 'B alias', avatar: 'none' } } })).body.result).toEqual({ acknowledged: true });
        const second = await acceptGreeting(owner, namespace, b.invocationId, 1, 'B 8/12', chat.file);
        const done = await observePersona(owner, { invocationId: b.invocationId, state: 'pending' }, namespace);
        expect(done.error).toBeUndefined();
        expect(done).toMatchObject({ state: 'done', result: { identityChanged: true, requiresReview: false, catalog: { selectedId: 'next.png' }, groupReload: { created: true }, chat: { metadata: { variables: { fromB: 'saved' } } } } });
        expect(done.result.chat.messages).toEqual([first, second]);
        expect(done.result.chat.metadata.variables).not.toHaveProperty('drop');
        expect(done.result.chat.metadata.variables.received).toBe('yes');
        expect(done.result.chat.messages).toEqual([
            expect.objectContaining({ name: 'Shared alias', original_avatar: 'Member-0.png', force_avatar: '/thumbnail?type=avatar&file=Member-0.png', mes: expect.stringContaining('A ') }),
            expect.objectContaining({ name: 'B alias', original_avatar: 'none', force_avatar: 'img/ai4.png', mes: expect.stringContaining('B 8/12') }),
        ]);
        expect(Number(done.result.chat.metadata.variables.stagedA)).toBe(9);
        const finalSnapshot = (await browserResource(owner, 'staged-final-snapshot', 'macro.snapshot')).body.result;
        expect(Number(finalSnapshot.chat.variables.stagedA)).toBe(9);
        expect(Number(finalSnapshot.global.variables.stagedG)).toBe(13);
        const transcript = fs.readFileSync(chat.file);
        const stored = transcript.toString().trim().split('\n').map(JSON.parse);
        expect(stored[0].chat_metadata).toEqual(done.result.chat.metadata);
        expect(stored.slice(1)).toEqual(done.result.chat.messages);
        expect((await browserResource(owner, 'staged-group-start', `personas.${namespace}.start`, args)).body).toEqual(started.body);
        expect((await browserResource(owner, 'staged-b-local', 'macro.commit', localArgs)).body).toEqual(saved.body);
        expect((await browserResource(owner, 'staged-final-poll', `personas.${namespace}.poll`, { invocationId: done.invocationId })).body.result).toEqual(done);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
        expect(fs.readFileSync(chat.groupFile)).toEqual(descriptor);
        expect(fs.readFileSync(chat.otherFile)).toEqual(decoyChat);
        cardFiles.forEach((file, index) => expect(fs.readFileSync(file)).toEqual(cards[index]));
    }, 20000);

    test.each(['message_received', 'character_message_rendered'])('cancelling at %s leaves no greeting or later selection', async event => {
        const chat = await freshGroup(), { owner } = await admitted(chat.selection, capabilities('select'));
        const { value: { invocationId, callback } } = await startPersona(owner, 'cancel-row-start', 'next.png');
        const next = () => observePersona(owner, { invocationId, state: 'pending' });
        const ack = (callbackId, result) => browserResource(owner, crypto.randomUUID(), 'personas.select.ack', { invocationId, callbackId, result });
        expect((await ack(callback.callbackId, { output: 'Interrupted row' })).body.result.acknowledged).toBe(true);
        if (event === 'character_message_rendered') expect((await ack((await next()).callback.callbackId)).body.result.acknowledged).toBe(true);
        const pending = await next();
        expect(pending.callback.event).toBe(event);
        expect((await browserResource(owner, 'cancel-row', 'personas.select.cancel', { invocationId })).body.result.cancelled).toBe(true);
        expect(await next()).toMatchObject({ state: 'done', error: { code: 'unknown' } });
        expect((await ack(pending.callback.callbackId)).status).toBe(409);
        expect(fs.readFileSync(chat.file, 'utf8')).toBe('');
        expect(readSettings(directories).user_avatar).toBe('next.png');
    });

    test('withholds staged group rows without live-chat approval and requires review after save', async () => {
        const chat = await freshGroup(), { owner } = await admitted(chat.selection, ['dom', 'network', 'data']);
        const { value } = await startPersona(owner, 'review-group', 'next.png');
        let pending = value;
        for (const output of ['Review first', '', 'Review last']) {
            expect(pending.callback.event).toBe('character_first_message_selected');
            expect(pending.callback.context).not.toHaveProperty('greeting');
            expect((await browserResource(owner, crypto.randomUUID(), 'personas.select.ack', { invocationId: value.invocationId,
                callbackId: pending.callback.callbackId, result: { output } })).body.result.acknowledged).toBe(true);
            pending = await observePersona(owner, { invocationId: value.invocationId, state: 'pending' });
        }
        expect(pending).toMatchObject({ state: 'done', result: { requiresReview: true } });
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').slice(1).map(row => JSON.parse(row).mes)).toEqual(['Review first', 'Review last']);
    });

    test.each([
        ['unknown avatar', { input: '', output: 'Forged', character: { name: 'Alias', avatar: 'unreviewed.png' } }],
        ['path avatar', { input: '', output: 'Forged', character: { name: 'Alias', avatar: '../Decoy.png' } }],
        ['URL avatar', { input: '', output: 'Forged', character: { name: 'Alias', avatar: 'https://unreviewed.invalid/avatar.png' } }],
        ['forged result field', { input: '', output: 'Forged', metadata: { tainted: false } }],
    ])('rejects %s without consuming or replaying a pending group hook', async (_name, result) => {
        const chat = await freshGroup(), { owner } = await admitted(chat.selection, capabilities('select'));
        const { value: pending } = await startPersona(owner, 'invalid-group-start', 'next.png');
        const acknowledgement = { invocationId: pending.invocationId, callbackId: pending.callback.callbackId };
        const rejected = await browserResource(owner, 'invalid-group-ack', 'personas.select.ack', { ...acknowledgement, result });
        expect(rejected.body).toMatchObject({ status: 'done', error: { code: 'validation' } });
        expect((await browserResource(owner, 'invalid-group-still-pending', 'personas.select.poll', { invocationId: pending.invocationId })).body.result).toEqual(pending);
        expect(fs.readFileSync(chat.file, 'utf8')).toBe('');
        expect((await browserResource(owner, 'invalid-group-cancel', 'personas.select.cancel', { invocationId: pending.invocationId })).body.result).toEqual({ invocationId: pending.invocationId, cancelled: true });
        const done = await observePersona(owner, { invocationId: pending.invocationId, state: 'pending' });
        expect(done).toMatchObject({ state: 'done', error: { code: 'unknown' } });
        expect((await browserResource(owner, 'invalid-group-terminal', 'personas.select.poll', { invocationId: done.invocationId })).body.result).toEqual(done);
        expect((await browserResource(owner, 'invalid-group-late-ack', 'personas.select.ack', { ...acknowledgement, result: { input: '', output: 'Too late', character: { name: 'Alias', avatar: 'none' } } })).status).toBe(409);
        expect(fs.readFileSync(chat.file, 'utf8')).toBe('');
    });
});

describe('source-browser automatic Persona lifecycle', () => {
    const capabilities = ['dom', 'network', 'data', 'persona-auto'];
    const observe = (owner, value) => observePersona(owner, value, 'auto');
    async function nextCharacter() {
        const chat = await selectedPersonaChat(true, true);
        chat.rows[0].chat_metadata.persona = 'next.png'; writeChat(chat.file, chat.rows);
        return chat;
    }
    async function connectedChoices() {
        const chat = await selectedPersonaChat(false, false), settings = readSettings(directories);
        delete chat.rows[0].chat_metadata.persona; writeChat(chat.file, chat.rows);
        settings.power_user.persona_allow_multi_connections = true;
        for (const descriptor of Object.values(settings.power_user.persona_descriptions)) descriptor.connections = [{ type: 'character', id: 'Ada.png' }];
        writeSettings(directories, settings);
        return chat;
    }
    async function implicitLockChat(reason = 'default') {
        const chat = await selectedPersonaChat(false, true), settings = readSettings(directories);
        delete chat.rows[0].chat_metadata.persona; writeChat(chat.file, chat.rows);
        settings.username = 'Current alias';
        delete settings.power_user.personas['first.png'];
        delete settings.power_user.persona_descriptions['first.png'];
        settings.power_user.default_persona = reason === 'default' ? 'first.png' : null;
        if (reason === 'character') settings.power_user.persona_descriptions['first.png'] = { description: 'Stale descriptor', title: 'Stale title',
            connections: [{ type: 'character', id: 'Ada.png', api_key: privateKey }] };
        settings.power_user.persona_description = 'Active alias description';
        settings.power_user.persona_description_position = 9;
        settings.power_user.persona_description_depth = 7;
        settings.power_user.persona_description_role = 2;
        settings.power_user.persona_description_lorebook = 'Active alias book';
        writeSettings(directories, settings);
        return chat;
    }

    test.each(['default', 'character'])('publishes same-ID unregistered %s catalog before awaited PERSONA_CREATED and preserves acknowledged macros before locking', async reason => {
        const chat = await implicitLockChat(reason), original = readSettings(directories), transcript = fs.readFileSync(chat.file);
        const { owner } = await admitted(chat.selection, [...capabilities, 'live-chat']);
        const { started, args, value: pending } = await startPersona(owner, 'implicit-lock-start', undefined, 'auto');
        const descriptor = { description: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [], title: '' };
        expect(pending).toMatchObject({ state: 'pending', callback: { event: 'persona_created', args: [{ avatarId: 'first.png', name: 'Current alias', description: '', title: '' }],
            context: { catalog: { selectedId: 'first.png', username: 'Current alias', avatarImage: expect.stringMatching(/^data:image\/png;base64,/),
                powerUser: { personas: { 'first.png': 'Current alias' }, persona_descriptions: { 'first.png': descriptor }, persona_description: 'Active alias description' } } } } });
        expect(pending.callback.context.chatMetadata).toEqual(chat.rows[0].chat_metadata);
        expect(pending.callback.context.chatMetadata).not.toHaveProperty('persona');
        expect(readSettings(directories).power_user.persona_descriptions['first.png']).toEqual(descriptor);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
        expect(JSON.stringify(pending)).not.toContain(privateKey);
        expect((await browserResource(owner, 'implicit-lock-consumed', 'personas.auto.start', args)).body).toMatchObject({ error: { code: 'conflict' } });
        const snapshot = (await browserResource(owner, 'implicit-lock-snapshot', 'macro.snapshot')).body.result;
        const localArgs = { scope: 'chat', expectedRevision: snapshot.chat.revision, variables: { ...snapshot.chat.variables, created: 'local' } };
        const globalArgs = { scope: 'global', expectedRevision: snapshot.global.revision, variables: { ...snapshot.global.variables, created: 'global' } };
        const local = await browserResource(owner, 'implicit-lock-local', 'macro.commit', localArgs);
        expect(local.body).toMatchObject({ status: 'done', result: { requiresReview: false } });
        expect((await browserResource(owner, 'implicit-lock-global', 'macro.commit', globalArgs)).body).toMatchObject({ status: 'done', result: { requiresReview: false } });
        const acknowledgement = { invocationId: pending.invocationId, callbackId: pending.callback.callbackId };
        expect((await browserResource(owner, 'implicit-lock-forged-ack', 'personas.auto.ack', { ...acknowledgement, result: { avatarId: 'next.png', name: 'Forged' } })).body)
            .toMatchObject({ error: { code: 'validation' } });
        expect((await browserResource(owner, 'implicit-lock-still-pending', 'personas.auto.poll', { invocationId: pending.invocationId })).body.result.callback).toEqual(pending.callback);
        expect((await browserResource(owner, 'implicit-lock-ack', 'personas.auto.ack', acknowledgement)).body.result).toEqual({ acknowledged: true });
        expect((await browserResource(owner, 'implicit-lock-repeat-ack', 'personas.auto.ack', acknowledgement)).body.result).toEqual({ acknowledged: true });
        const done = await observe(owner, { invocationId: pending.invocationId, state: 'pending' });
        expect(done.error).toBeUndefined();
        expect(done).toMatchObject({ state: 'done', result: { changed: true, identityChanged: false, autoLocked: true, reason, requiresReview: false,
            catalog: { selectedId: 'first.png', username: 'Current alias' }, chat: { metadata: { persona: 'first.png', variables: { greetingRuns: 0, keep: true, created: 'local' } } } } });
        expect(done.result).not.toHaveProperty('greeting');
        const settings = readSettings(directories), stored = fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(settings.username).toBe(original.username); expect(settings.user_avatar).toBe(original.user_avatar);
        for (const key of ['persona_description', 'persona_description_position', 'persona_description_depth', 'persona_description_role', 'persona_description_lorebook']) expect(settings.power_user[key]).toEqual(original.power_user[key]);
        expect(settings.extension_settings.variables.global.created).toBe('global');
        expect(stored.slice(1)).toEqual(chat.rows.slice(1));
        expect((await browserResource(owner, 'implicit-lock-start', 'personas.auto.start', args)).body).toEqual(started.body);
        const finalTranscript = fs.readFileSync(chat.file);
        expect((await browserResource(owner, 'implicit-lock-local', 'macro.commit', localArgs)).body).toEqual(local.body);
        expect((await browserResource(owner, 'implicit-lock-final', 'personas.auto.poll', { invocationId: pending.invocationId })).body.result).toEqual(done);
        expect(fs.readFileSync(chat.file)).toEqual(finalTranscript);
    });

    test.each(['autolock off', 'no context', 'no chosen chatPersona', 'None without default', 'repair', 'other unregistered selection'])('does not implicitly import through the bridge for %s', async mode => {
        const chat = await implicitLockChat(), settings = readSettings(directories);
        let selection = chat.selection;
        if (mode === 'autolock off') settings.power_user.persona_auto_lock = false;
        if (mode === 'no context') selection = {};
        if (mode === 'no chosen chatPersona') settings.power_user.default_persona = null;
        if (mode === 'None without default') {
            settings.power_user.default_persona = null; settings.power_user.persona_allow_multi_connections = true;
            for (const id of ['next.png', 'first.png']) settings.power_user.persona_descriptions[id] = { connections: [{ type: 'character', id: 'Ada.png' }] };
        }
        if (mode === 'repair') { fs.unlinkSync(path.join(directories.avatars, 'first.png')); fs.writeFileSync(path.join(directories.avatars, '000-owned.png'), fixturePortrait); }
        if (mode === 'other unregistered selection') { fs.writeFileSync(path.join(directories.avatars, 'owned.png'), fixturePortrait); settings.power_user.default_persona = 'owned.png'; }
        writeSettings(directories, settings);
        const { owner } = await admitted(selection, capabilities), transcript = fs.readFileSync(chat.file);
        const inspected = await browserResource(owner, 'implicit-no-import-inspect', 'personas.auto.inspect');
        const started = await browserResource(owner, 'implicit-no-import-start', 'personas.auto.start', { bindingId: inspected.body.result.bindingId,
            ...(mode === 'None without default' ? { choiceId: null } : {}) });
        const done = await observe(owner, started.body.result);
        if (mode === 'no context') expect(done).toMatchObject({ state: 'done', error: { code: 'conflict' } });
        else expect(done).toMatchObject({ state: 'done', result: { autoLocked: false } });
        const p = readSettings(directories).power_user;
        for (const id of ['first.png', '000-owned.png', 'owned.png']) expect(p.personas[id]).toBeUndefined();
        if (mode !== 'None without default') expect(p.persona_descriptions['first.png']).toBeUndefined();
        expect(p.persona_descriptions['000-owned.png']).toBeUndefined(); expect(p.persona_descriptions['owned.png']).toBeUndefined();
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });

    test.each(['hook failure', 'cancel', 'owner loss', 'settings drift', 'avatar drift', 'chat drift'])('prevents the later implicit lock after pending PERSONA_CREATED %s without replay', async mode => {
        const chat = await implicitLockChat(), { owner } = await admitted(chat.selection, [...capabilities, 'live-chat']);
        const { args, value: pending } = await startPersona(owner, 'implicit-failed-start', undefined, 'auto');
        expect(pending.callback.event).toBe('persona_created');
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(chat.rows);
        const acknowledgement = { invocationId: pending.invocationId, callbackId: pending.callback.callbackId };
        if (mode === 'owner loss') {
            expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
            expect((await browserResource(owner, 'implicit-late-ack', 'personas.auto.ack', acknowledgement)).status).toBe(409);
        } else {
            if (mode === 'cancel') expect((await browserResource(owner, 'implicit-failed-cancel', 'personas.auto.cancel', { invocationId: pending.invocationId })).body.result.cancelled).toBe(true);
            else {
                if (mode === 'settings drift') { const settings = readSettings(directories); settings.power_user.persona_auto_lock = false; writeSettings(directories, settings); }
                if (mode === 'avatar drift') fs.unlinkSync(path.join(directories.avatars, 'first.png'));
                if (mode === 'chat drift') { chat.rows[1].mes = 'Concurrent history'; writeChat(chat.file, chat.rows); }
                expect((await browserResource(owner, 'implicit-failed-ack', 'personas.auto.ack', { ...acknowledgement,
                    ...(mode === 'hook failure' ? { error: 'Creation hook failed' } : {}) })).body.result).toEqual({ acknowledged: true });
            }
            const done = await observe(owner, { invocationId: pending.invocationId, state: 'pending' });
            expect(done).toMatchObject({ state: 'done', error: { code: 'unknown', message: expect.stringContaining('Do not automatically retry') } });
            expect((await browserResource(owner, 'implicit-failed-terminal', 'personas.auto.poll', { invocationId: pending.invocationId })).body.result).toEqual(done);
        }
        expect(readSettings(directories).power_user.personas['first.png']).toBe('Current alias');
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(chat.rows);
        expect((await browserResource(owner, 'implicit-replay', 'personas.auto.start', args)).status).toBe(409);
    });
    test.each([false, true])('requires independent data approval before granting automatic Persona authority (live-chat=%s)', async live => {
        const plan = await inspected();
        const response = await request('/tavern-helper/browser/grant', 'PUT', { expectedRevision: plan.grant.revision, expectedPlanDigest: plan.planDigest,
            selection: plan.plan.selection, confirmExecution: true, capabilities: ['dom', 'network', 'persona-auto', ...(live ? ['live-chat'] : [])] });
        expect(response.status).toBe(422);
        expect(response.body.error.message).toContain('persona-auto and data approval');
        expect((await request('/tavern-helper/browser/plan')).body.grant.plan).toBeNull();
        expect(readBrowserExecutionOwner(session)).toBeNull();
    });
    test.each(['inspect', 'release', 'start', 'poll', 'ack', 'cancel'])('denies personas.auto.%s to a data-approved owner without automatic Persona permission', async operation => {
        const chat = await selectedPersonaChat(true, false), { owner } = await admitted(chat.selection);
        const settings = fs.readFileSync(path.join(root, 'settings.json')), transcript = fs.readFileSync(chat.file);
        const response = await browserResource(owner, 'automatic-persona-denied', `personas.auto.${operation}`, {});
        expect(response.status).toBe(403);
        expect(response.body).not.toHaveProperty('result');
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });
    test('releases an inspected decision without publishing and never accepts its binding again', async () => {
        const chat = await nextCharacter(), { owner } = await admitted(chat.selection, capabilities);
        const settings = fs.readFileSync(path.join(root, 'settings.json')), transcript = fs.readFileSync(chat.file);
        const inspected = await browserResource(owner, 'automatic-persona-inspect', 'personas.auto.inspect');
        expect(inspected.body.result.inspection).toMatchObject({ phase: 'resolve', selectedId: 'first.png', proposalId: 'next.png', reason: 'chat', choiceIds: [], target: { type: 'character', id: 'Ada.png' } });
        expect((await browserResource(owner, 'automatic-persona-inspect', 'personas.auto.inspect')).body).toEqual(inspected.body);
        const args = { bindingId: inspected.body.result.bindingId };
        expect((await browserResource(owner, 'automatic-persona-release', 'personas.auto.release', args)).body.result).toEqual({ released: true });
        const rejected = await browserResource(owner, 'automatic-persona-released-start', 'personas.auto.start', args);
        expect(rejected.body).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });
    test.each([false, true])('publishes a pristine character greeting once from an acknowledged edited card and live-chat=%s', async live => {
        const chat = await nextCharacter(), { owner } = await admitted(chat.selection, [...capabilities, ...(live ? ['live-chat'] : [])]);
        const inspected = await browserResource(owner, 'automatic-persona-inspect', 'personas.auto.inspect');
        const args = { bindingId: inspected.body.result.bindingId };
        const started = await browserResource(owner, 'automatic-persona-start', 'personas.auto.start', args);
        expect(started.status).toBe(200);
        const pending = await observe(owner, started.body.result);
        expect(pending).toMatchObject({ state: 'pending', callback: { event: 'character_edited', args: [{ detail: { id: 'Ada', character: { name: 'Ada' } } }] } });
        expect(JSON.stringify(pending)).not.toContain(privateKey);
        expect((await browserResource(owner, 'automatic-persona-start', 'personas.auto.start', args)).body).toEqual(started.body);
        expect((await browserResource(owner, 'automatic-persona-consumed', 'personas.auto.start', args)).body).toMatchObject({ error: { code: 'conflict' } });
        const acknowledgement = { invocationId: pending.invocationId, callbackId: pending.callback.callbackId };
        const forged = await browserResource(owner, 'automatic-persona-forged-hook', 'personas.auto.ack', { ...acknowledgement, result: { input: 'Forged', output: 'Forged' } });
        expect(forged.body).toMatchObject({ error: { code: 'validation' } });
        const changed = { ...pending.callback.args[0].detail.character, first_mes: 'Edited {{user}} {{incvar::greetingRuns}}',
            data: { ...pending.callback.args[0].detail.character.data, alternate_greetings: ['Alternate {{user}}'] } };
        for (const avatar of ['unreviewed.png', '../Ada.png', 'https://unreviewed.invalid/avatar.png']) {
            expect((await browserResource(owner, `automatic-persona-invalid-${avatar}`, 'personas.auto.ack', { ...acknowledgement, result: { character: { ...changed, avatar } } })).body)
                .toMatchObject({ error: { code: 'validation' } });
            expect((await browserResource(owner, `automatic-persona-pending-${avatar}`, 'personas.auto.poll', { invocationId: pending.invocationId })).body.result).toEqual(pending);
        }
        const editedAck = { ...acknowledgement, result: { character: changed } };
        expect((await browserResource(owner, 'automatic-persona-ack', 'personas.auto.ack', editedAck)).body.result).toEqual({ acknowledged: true });
        expect((await browserResource(owner, 'automatic-persona-repeat-ack', 'personas.auto.ack', editedAck)).body.result).toEqual({ acknowledged: true });
        const done = await observe(owner, { invocationId: pending.invocationId, state: 'pending' });
        expect(done.error).toBeUndefined();
        expect(done).toMatchObject({ state: 'done', result: { changed: true, identityChanged: true, requiresReview: !live, macroRefresh: true, catalog: { selectedId: 'next.png' }, greeting: { refreshed: true } } });
        const stored = fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(stored[0].vendorHeader).toEqual(chat.rows[0].vendorHeader);
        expect(stored[0].chat_metadata).toMatchObject({ persona: 'next.png', variables: { greetingRuns: 1, keep: true } });
        expect(stored[1].mes).toContain('Edited Next');
        expect(stored[1].swipes).toEqual([stored[1].mes, 'Alternate Next']);
        expect(done.result.chat.messages).toEqual(stored.slice(1));
        expect((await browserResource(owner, 'automatic-persona-after', 'macro.snapshot')).status).toBe(live ? 200 : 409);
        expect((await browserResource(owner, 'automatic-persona-final', 'personas.auto.poll', { invocationId: pending.invocationId })).body.result).toEqual(done);
        if (live) expect((await browserResource(owner, 'automatic-persona-start', 'personas.auto.start', args)).body).toEqual(started.body);
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(stored);
    });
    test('accepts only native macro CAS effects during the character observation hook and preserves their durable receipt', async () => {
        const chat = await nextCharacter(), { owner } = await admitted(chat.selection, [...capabilities, 'live-chat']);
        const inspected = await browserResource(owner, 'automatic-persona-inspect', 'personas.auto.inspect');
        const started = await browserResource(owner, 'automatic-persona-start', 'personas.auto.start', { bindingId: inspected.body.result.bindingId });
        const pending = await observe(owner, started.body.result);
        expect(pending.callback.event).toBe('character_edited');
        const snapshot = (await browserResource(owner, 'automatic-persona-hook-snapshot', 'macro.snapshot')).body.result;
        const args = { scope: 'chat', expectedRevision: snapshot.chat.revision, variables: { ...snapshot.chat.variables, greetingRuns: 6, hook: 'saved' } };
        const saved = await browserResource(owner, 'automatic-persona-hook-save', 'macro.commit', args);
        expect(saved.body).toMatchObject({ status: 'done', result: { requiresReview: false, variables: { greetingRuns: 6, keep: true, hook: 'saved' } } });
        expect((await browserResource(owner, 'automatic-persona-hook-save', 'macro.commit', args)).body).toEqual(saved.body);
        expect((await browserResource(owner, 'automatic-persona-ack', 'personas.auto.ack', { invocationId: pending.invocationId, callbackId: pending.callback.callbackId })).body.result).toEqual({ acknowledged: true });
        const done = await observe(owner, { invocationId: pending.invocationId, state: 'pending' });
        expect(done).toMatchObject({ state: 'done', result: { identityChanged: true, requiresReview: false, chat: { metadata: { variables: { greetingRuns: 7, keep: true, hook: 'saved' } } } } });
        const transcript = fs.readFileSync(chat.file);
        expect((await browserResource(owner, 'automatic-persona-hook-save', 'macro.commit', args)).body).toEqual(saved.body);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
        expect((await browserResource(owner, 'automatic-persona-hook-after', 'macro.snapshot')).body.result.chat.variables).toEqual({ greetingRuns: 7, keep: true, hook: 'saved' });
    });
    test.each(['user', 'system'])('acknowledges a mutable edit hook for one %s row without replacing its transcript', async role => {
        const chat = await nextCharacter(); chat.rows[1][role === 'user' ? 'is_user' : 'is_system'] = true; writeChat(chat.file, chat.rows);
        const transcript = fs.readFileSync(chat.file), { owner } = await admitted(chat.selection, [...capabilities, 'live-chat']);
        const inspected = await browserResource(owner, 'single-row-inspect', 'personas.auto.inspect');
        const args = { bindingId: inspected.body.result.bindingId };
        const started = await browserResource(owner, 'single-row-start', 'personas.auto.start', args);
        const pending = await observe(owner, started.body.result);
        expect(pending.callback.event).toBe('character_edited');
        const acknowledgement = { invocationId: pending.invocationId, callbackId: pending.callback.callbackId,
            result: { character: { ...pending.callback.args[0].detail.character, first_mes: 'Never replace user/system history' } } };
        expect((await browserResource(owner, 'single-row-ack', 'personas.auto.ack', acknowledgement)).body.result).toEqual({ acknowledged: true });
        expect((await browserResource(owner, 'single-row-repeat-ack', 'personas.auto.ack', acknowledgement)).body.result).toEqual({ acknowledged: true });
        const done = await observe(owner, { invocationId: pending.invocationId, state: 'pending' });
        expect(done).toMatchObject({ state: 'done', result: { identityChanged: true, requiresReview: false, greeting: { refreshed: false } } });
        expect(done.error).toBeUndefined(); expect(done.result.chat.messages).toEqual(chat.rows.slice(1));
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
        expect((await browserResource(owner, 'single-row-start', 'personas.auto.start', args)).body).toEqual(started.body);
    });
    test('reloads only the explicit group attachment and leaves both historical transcripts intact despite descriptor chat_id', async () => {
        const chat = await selectedPersonaGroup({ autoLock: false }), settings = readSettings(directories);
        settings.power_user.persona_descriptions['first.png'].connections = [];
        settings.power_user.persona_descriptions['next.png'].connections = [{ type: 'group', id: chat.selection.groupId }];
        writeSettings(directories, settings);
        const otherRows = [{ name: 'Other conversation', is_user: false, mes: 'Never reload the descriptor-selected conversation' }];
        const otherFile = path.join(directories.groupChats, 'descriptor-chat.jsonl'); writeChat(otherFile, otherRows);
        fs.writeFileSync(chat.groupFile, JSON.stringify({ ...chat.group, chats: [chat.selection.chatId, 'descriptor-chat'], chat_id: 'descriptor-chat' }));
        const before = fs.readFileSync(chat.file), otherBefore = fs.readFileSync(otherFile), descriptor = fs.readFileSync(chat.groupFile);
        const { owner } = await admitted(chat.selection, capabilities);
        const inspected = await browserResource(owner, 'automatic-group-inspect', 'personas.auto.inspect');
        expect(inspected.body.result.inspection).toMatchObject({ proposalId: 'next.png', reason: 'character', target: { type: 'group', id: chat.selection.groupId } });
        const started = await browserResource(owner, 'automatic-group-start', 'personas.auto.start', { bindingId: inspected.body.result.bindingId });
        const done = await observe(owner, started.body.result);
        expect(done).toMatchObject({ state: 'done', result: { changed: true, identityChanged: true, requiresReview: false, catalog: { selectedId: 'next.png' }, groupReload: { created: false }, chat: { messages: chat.rows } } });
        expect((await browserResource(owner, 'automatic-group-history', 'history.read', { kind: 'group', chatId: chat.selection.chatId })).body.result).toEqual(chat.rows);
        expect((await browserResource(owner, 'automatic-descriptor-history', 'history.read', { kind: 'group', chatId: 'descriptor-chat' })).body.result).toEqual(otherRows);
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect(fs.readFileSync(otherFile)).toEqual(otherBefore);
        expect(fs.readFileSync(chat.groupFile)).toEqual(descriptor);
        expect(JSON.stringify(done)).not.toContain(privateKey);
    });
    test('binds a missing default without pixels and refuses a restored default before a decision', async () => {
        const chat = await selectedPersonaChat(false, true), settings = readSettings(directories);
        delete chat.rows[0].chat_metadata.persona; writeChat(chat.file, chat.rows);
        settings.power_user.default_persona = 'next.png'; writeSettings(directories, settings);
        const file = path.join(directories.avatars, 'next.png');
        fs.unlinkSync(file);
        const { owner } = await admitted(chat.selection, capabilities), transcript = fs.readFileSync(chat.file);
        const { body: { result } } = await browserResource(owner, 'missing-default-inspect', 'personas.auto.inspect');
        expect(result.inspection).toMatchObject({ proposalId: 'next.png', reason: 'default' });
        expect(result.avatarImages).toEqual({ 'next.png': null });
        fs.writeFileSync(file, fixturePortrait);
        const started = await browserResource(owner, 'missing-default-start', 'personas.auto.start', { bindingId: result.bindingId });
        expect(await observe(owner, started.body.result)).toMatchObject({ state: 'done', error: { code: 'conflict' } });
        expect(readSettings(directories)).toMatchObject({ user_avatar: 'first.png', power_user: { default_persona: 'next.png' } });
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });
    test.each([false, true])('binds missing connected identities without pixels and detects a restored file (restored=%s)', async restored => {
        const chat = await connectedChoices(), file = path.join(directories.avatars, 'next.png');
        fs.unlinkSync(file);
        const { owner } = await admitted(chat.selection, capabilities), transcript = fs.readFileSync(chat.file);
        const { body: { result } } = await browserResource(owner, 'missing-choice-inspect', 'personas.auto.inspect');
        expect(result.inspection.choiceIds).toEqual(['first.png', 'next.png']);
        expect(result.inspection.avatarIds).not.toContain('next.png');
        expect(result.avatarImages).toEqual({ 'first.png': expect.stringMatching(/^data:image\/png;base64,/), 'next.png': null });
        if (restored) fs.writeFileSync(file, fixturePortrait);
        const args = { bindingId: result.bindingId, choiceId: 'next.png' };
        const started = await browserResource(owner, 'missing-choice-start', 'personas.auto.start', args);
        const done = await observe(owner, started.body.result);
        if (restored) expect(done).toMatchObject({ state: 'done', error: { code: 'conflict' } });
        else {
            expect(done).toMatchObject({ state: 'done', result: { identityChanged: true, reason: 'character', catalog: { selectedId: 'next.png', username: 'Next' } } });
            expect(done.result.catalog).not.toHaveProperty('avatarImage');
            expect(fs.existsSync(file)).toBe(false);
        }
        const repeat = await browserResource(owner, 'missing-choice-repeat', 'personas.auto.start', args);
        if (restored) expect(repeat.status).toBe(409);
        else expect(repeat.body).toMatchObject({ status: 'done', error: { code: 'conflict', message: expect.stringContaining('consumed') } });
        expect(readSettings(directories).user_avatar).toBe(restored ? 'first.png' : 'next.png');
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });
    test.each(['invalid', 'stale'])('rejects a consumed %s connection choice without publishing or selecting another candidate', async kind => {
        const chat = await connectedChoices(), { owner } = await admitted(chat.selection, capabilities);
        const inspected = await browserResource(owner, 'automatic-choice-inspect', 'personas.auto.inspect');
        expect(inspected.body.result.inspection).toMatchObject({ proposalId: null, choiceIds: ['first.png', 'next.png'] });
        const settings = fs.readFileSync(path.join(root, 'settings.json')), transcript = fs.readFileSync(chat.file);
        if (kind === 'stale') fs.writeFileSync(path.join(directories.avatars, 'unregistered.txt'), 'Inventory changed after inspection');
        const args = { bindingId: inspected.body.result.bindingId, choiceId: kind === 'invalid' ? 'not-a-candidate.png' : 'next.png' };
        const started = await browserResource(owner, 'automatic-choice-start', 'personas.auto.start', args);
        const done = await observe(owner, started.body.result);
        expect(done).toMatchObject({ state: 'done', error: { code: kind === 'invalid' ? 'validation' : 'conflict' } });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });
    test.each(['current', 'default'])('honors an explicit None connection choice with %s fallback instead of choosing the first connected Persona', async reason => {
        const chat = await connectedChoices();
        if (reason === 'default') {
            const settings = readSettings(directories); settings.power_user.default_persona = 'first.png'; writeSettings(directories, settings);
        }
        const { owner } = await admitted(chat.selection, capabilities), transcript = fs.readFileSync(chat.file);
        const inspected = await browserResource(owner, 'automatic-none-inspect', 'personas.auto.inspect');
        const started = await browserResource(owner, 'automatic-none-start', 'personas.auto.start', { bindingId: inspected.body.result.bindingId, choiceId: null, removeConnections: true });
        const done = await observe(owner, started.body.result);
        expect(done).toMatchObject({ state: 'done', result: { changed: true, identityChanged: false, reason, requiresReview: false, catalog: { selectedId: 'first.png' } } });
        const settings = readSettings(directories);
        expect(settings.power_user.persona_descriptions['first.png'].connections).toEqual([]);
        expect(settings.power_user.persona_descriptions['next.png'].connections).toEqual([]);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });
    test('publishes a same-identity automatic lock without an identity-change result or greeting callback', async () => {
        const chat = await selectedPersonaChat(true, true), settings = readSettings(directories);
        delete chat.rows[0].chat_metadata.persona; writeChat(chat.file, chat.rows);
        settings.power_user.default_persona = 'first.png'; writeSettings(directories, settings);
        const { owner } = await admitted(chat.selection, capabilities);
        const inspected = await browserResource(owner, 'automatic-lock-inspect', 'personas.auto.inspect');
        expect(inspected.body.result.inspection).toMatchObject({ selectedId: 'first.png', proposalId: 'first.png', reason: 'default' });
        const started = await browserResource(owner, 'automatic-lock-start', 'personas.auto.start', { bindingId: inspected.body.result.bindingId });
        const done = await observe(owner, started.body.result);
        expect(done).toMatchObject({ state: 'done', result: { changed: true, identityChanged: false, autoLocked: true, reason: 'default', requiresReview: false, catalog: { selectedId: 'first.png' } } });
        expect(done.result).not.toHaveProperty('greeting');
        const stored = fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(stored).toEqual([{ ...chat.rows[0], chat_metadata: { ...chat.rows[0].chat_metadata, persona: 'first.png' } }, ...chat.rows.slice(1)]);
        expect((await browserResource(owner, 'automatic-lock-after', 'macro.snapshot')).status).toBe(200);
    });
    test('cancels a pending character hook without publishing a greeting or replaying partial selection', async () => {
        const chat = await nextCharacter(), { owner } = await admitted(chat.selection, [...capabilities, 'live-chat']), transcript = fs.readFileSync(chat.file);
        const inspected = await browserResource(owner, 'automatic-cancel-inspect', 'personas.auto.inspect');
        const started = await browserResource(owner, 'automatic-cancel-start', 'personas.auto.start', { bindingId: inspected.body.result.bindingId });
        const pending = await observe(owner, started.body.result);
        expect(pending.callback.event).toBe('character_edited');
        expect((await browserResource(owner, 'automatic-cancel', 'personas.auto.cancel', { invocationId: pending.invocationId })).body.result).toEqual({ invocationId: pending.invocationId, cancelled: true });
        const done = await observe(owner, { invocationId: pending.invocationId, state: 'pending' });
        expect(done).toMatchObject({ state: 'done', error: { code: 'unknown', message: expect.stringContaining('Do not automatically retry') } });
        expect(readSettings(directories).user_avatar).toBe('next.png');
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
        expect((await browserResource(owner, 'automatic-cancel-after', 'macro.snapshot')).status).toBe(409);
    });
});

describe('browser chat navigation', () => {
    test.each(['active', 'named', 'changed', 'unattached', 'uninspected'])('group handoff is bound to the inspected descriptor: %s', async mode => {
        const { groupFile, selection, group } = await selectedGroupChat();
        const { owner } = await admitted();
        if (mode !== 'uninspected') {
            const catalog = await browserResource(owner, 'group-nav', 'groups.snapshot');
            expect(catalog.body.result[0]).not.toHaveProperty('revision');
        }
        if (mode === 'changed') fs.writeFileSync(groupFile, JSON.stringify({ ...group, name: 'Replaced group' }));
        const args = { groupId: selection.groupId };
        if (mode === 'named') args.chatId = selection.chatId;
        if (mode === 'unattached') args.chatId = 'missing';
        const select = () => browserResource(owner, 'group-switch', 'chats.select', args);
        if (mode !== 'active' && mode !== 'named') {
            expect((await select()).body).toMatchObject({ error: { code: 'conflict' } });
            return;
        }
        const target = { ...selection, selectRevision: expect.stringMatching(/^[a-f0-9]{64}$/), requiresReview: true };
        expect((await select()).body).toMatchObject({ result: { ...target, fresh: true } });
        expect((await select()).body).toMatchObject({ result: { ...target, fresh: false } });
        expect((await browserResource(owner, 'group-after', 'groups.snapshot')).status).toBe(409);
    });
    test.each(['same', 'named', 'foreign', 'missing', 'unapproved'])('character conversations require the selected card for explicit names: %s', async mode => {
        const chat = await selectedChat();
        createChat(session, 'Ada', 'second', 'Another', 'Ada');
        const { owner } = await admitted(mode === 'foreign' ? {} : chat.selection, mode === 'unapproved' ? ['dom', 'network'] : undefined);
        const catalog = await browserResource(owner, 'chat-nav', 'characters.snapshot');
        const args = { index: 0, avatar: 'Ada.png', chatId: mode === 'same' ? chat.selection.chatId : mode === 'missing' ? 'absent' : 'second' };
        if (mode !== 'unapproved') args.index = catalog.body.result.characters.findIndex(row => row.avatar === args.avatar);
        const reply = await browserResource(owner, 'chat-switch', 'chats.select', args);
        if (mode === 'unapproved') expect(reply.status).toBe(403);
        else if (mode === 'foreign' || mode === 'missing') expect(reply.body.error.code).toBe(mode === 'foreign' ? 'validation' : 'not_found');
        else if (mode === 'same') expect(reply.body.result.requiresReview).toBe(false);
        else expect(reply.body.result).toMatchObject({ avatar: args.avatar, chatId: 'second', fresh: true, requiresReview: true });
        expect(readCharacterSync(session, 'Ada').raw.chat).not.toBe('second');
    });
});

describe('source-browser single character refresh', () => {
    test('approved-browser getCharacters refreshes complete membership without changing the selected chat', async () => {
        const chat = await selectedChat();
        const { owner } = await admitted(chat.selection);
        const initial = await browserResource(owner, 'full-refresh-initial', 'characters.snapshot');
        expect(initial.status).toBe(200);
        const initialSelected = initial.body.result.characters[initial.body.result.characterId].avatar;
        await saveCharacter(session, { characterId: 'New', image: fixturePortrait, card: { name: 'New' } });
        const newCardBytes = fs.readFileSync(path.join(directories.characters, 'New.png'));
        const refreshed = await browserResource(owner, 'full-refresh', 'characters.refresh');
        expect(refreshed.status).toBe(200);
        expect(refreshed.body).toMatchObject({ status: 'done', result: { chatId: chat.selection.chatId, scopedScripts: [] } });
        expect(refreshed.body.result.characters.map(row => row.avatar)).toContain('New.png');
        expect(refreshed.body.result.characters[refreshed.body.result.characterId].avatar).toBe(initialSelected);
        expect(refreshed.body.result.characters).toHaveLength(initial.body.result.characters.length + 1);
        expect(refreshed.body.result).not.toHaveProperty('readId');
        expect(JSON.stringify(refreshed.body)).not.toContain(privateKey);
        expect(fs.readFileSync(path.join(directories.characters, 'New.png'))).toEqual(newCardBytes);
        expect((await browserResource(owner, 'full-refresh-still-active', 'chat.snapshot')).status).toBe(200);
    });
    test.each(['switch', 'replaced', 'removed'])('browser character selection checks inspected slot: %s', async mode => {
        const chat = await selectedChat();
        await saveCharacter(session, { characterId: 'Other', image: fixturePortrait, card: { name: 'Other' } });
        const { owner } = await admitted(chat.selection);
        const initial = await browserResource(owner, 'selection-catalog', 'characters.snapshot');
        const avatar = 'Other.png', index = initial.body.result.characters.findIndex(row => row.avatar === avatar);
        const select = () => browserResource(owner, 'switch-source', 'characters.select', { index, avatar });
        const card = readCharacterSync(session, 'Other');
        if (mode === 'replaced') await saveCharacter(session, { characterId: 'Other', create: false, expectedRevision: card.revision, card: { name: 'Changed' } });
        if (mode === 'removed') fs.unlinkSync(path.join(directories.characters, avatar));
        if (mode !== 'switch') {
            expect((await select()).body).toMatchObject({ error: { code: 'conflict' } });
            return;
        }
        const target = { avatar, selectRevision: card.revision, requiresReview: true };
        expect((await select()).body).toMatchObject({ result: { ...target, fresh: true } });
        expect((await select()).body).toMatchObject({ result: { ...target, fresh: false } });
        expect((await browserResource(owner, 'selection-retired', 'characters.snapshot')).status).toBe(409);
    });
    test('browser character selection needs account data approval', async () => {
        const { owner } = await admitted({}, ['dom', 'network']);
        expect((await browserResource(owner, 'switch-source', 'characters.select', { index: 0, avatar: 'Ada.png' })).status).toBe(403);
    });
    test.each([false, true])('reads a known avatar with native selected-chat binding=%s and no card writes', async selectedChatBound => {
        const chat = await selectedChat();
        await saveCharacter(session, { characterId: 'Other', image: fixturePortrait, card: { name: 'Other', description: 'Unselected public card' } });
        const { owner } = await admitted(selectedChatBound ? chat.selection : { characterId: 'Ada' });
        const initial = await browserResource(owner, 'refresh-initial', 'characters.snapshot');
        expect(initial.status).toBe(200);
        expect(JSON.stringify(initial.body)).not.toContain(privateKey);
        const cardPath = path.join(directories.characters, 'Ada.png'), otherPath = path.join(directories.characters, 'Other.png');
        const cardBefore = fs.readFileSync(cardPath), otherBefore = fs.readFileSync(otherPath), chatBefore = fs.readFileSync(chat.file), settingsBefore = fs.readFileSync(path.join(root, 'settings.json'));
        const refreshed = await browserResource(owner, 'refresh-selected', 'characters.refreshOne', { avatar: 'Ada.png' });
        expect(refreshed.status).toBe(200);
        expect(refreshed.body).toMatchObject({ status: 'done', result: { character: { name: 'Ada', avatar: 'Ada.png', shallow: false }, scopedScripts: [] } });
        if (selectedChatBound) expect(refreshed.body.result.character.chat).toBe(chat.selection.chatId);
        else expect(refreshed.body.result.character).not.toHaveProperty('chat');
        expect(refreshed.body.result).not.toHaveProperty('readId');
        const other = await browserResource(owner, 'refresh-other', 'characters.refreshOne', { avatar: 'Other.png' });
        expect(other.status).toBe(200);
        expect(other.body.result.character.description).toBe('Unselected public card');
        expect(other.body.result).not.toHaveProperty('scopedScripts');
        expect(JSON.stringify(refreshed.body)).not.toContain(privateKey);
        expect(fs.readFileSync(cardPath)).toEqual(cardBefore);
        expect(fs.readFileSync(otherPath)).toEqual(otherBefore);
        expect(fs.readFileSync(chat.file)).toEqual(chatBefore);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settingsBefore);
        expect((await browserResource(owner, 'refresh-still-active', 'chat.snapshot')).status).toBe(200);
    });
    test('reads a raw public card update under the identical approved code and rendered plan without granting a write binding', async () => {
        const chat = await selectedChat(), { owner, plan } = await admitted({ characterId: 'Ada' });
        expect(plan.plan).not.toHaveProperty('chat');
        expect((await browserResource(owner, 'refresh-before-update', 'characters.snapshot')).status).toBe(200);
        const cardPath = path.join(directories.characters, 'Ada.png'), raw = readCharacterSync(session, 'Ada').raw;
        raw.description = 'New public description';
        raw.vendor_top = { retained: ['opaque public card data'] };
        fs.writeFileSync(cardPath, writeCard(fs.readFileSync(cardPath), JSON.stringify(raw)));
        const cardBefore = fs.readFileSync(cardPath), chatBefore = fs.readFileSync(chat.file), settingsBefore = fs.readFileSync(path.join(root, 'settings.json'));
        const result = await browserResource(owner, 'refresh-after-update', 'characters.refreshOne', { avatar: 'Ada.png' });
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ status: 'done', result: { character: { description: 'New public description', vendor_top: raw.vendor_top }, scopedScripts: [] } });
        expect(result.body.result.character).not.toHaveProperty('chat');
        expect(result.body.result).not.toHaveProperty('readId');
        expect(result.body.result).not.toHaveProperty('requiresReview');
        const samePlan = await request('/tavern-helper/browser/plan?' + new URLSearchParams({ characterId: 'Ada' }));
        expect(samePlan.status).toBe(200);
        expect(samePlan.body.planDigest).toBe(plan.planDigest);
        const unauthorized = await browserResource(owner, 'refresh-not-a-write-binding', 'characters.commit', { readId: 'refresh-after-update', id: 'Ada', expectedRevision: readCharacterSync(session, 'Ada').revision, character: { name: 'Not authorized by refresh' } });
        expect(unauthorized.body).toHaveProperty('error');
        expect(fs.readFileSync(cardPath)).toEqual(cardBefore);
        expect(fs.readFileSync(chat.file)).toEqual(chatBefore);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settingsBefore);
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
    });
    test.each([
        {}, { avatar: null }, { avatar: 1 }, { avatar: 'Ada.png', name: 'Ada' },
        { avatar: '' }, { avatar: 'Ada' }, { avatar: '../Ada.png' }, { avatar: 'directory/Ada.png' },
        { avatar: 'directory\\Ada.png' }, { avatar: ' Ada.png' }, { avatar: 'Ada.png ' },
        { avatar: 'Ada\u0000.png' }, { avatar: 'a'.repeat(241) + '.png' }, { avatar: '界'.repeat(81) + '.png' },
    ])('rejects invalid single-avatar refresh arguments %j', async args => {
        await selectedChat();
        const { owner } = await admitted();
        const result = await browserResource(owner, 'refresh-invalid', 'characters.refreshOne', args);
        expect(result.status).toBe(400);
        expect(result.body).toMatchObject({ error: { code: 'validation' } });
        expect(result.body).not.toHaveProperty('result');
    });
    test('rejects unknown and newly added avatars outside the initial character catalog', async () => {
        await selectedChat();
        const { owner } = await admitted();
        expect((await browserResource(owner, 'refresh-known-catalog', 'characters.snapshot')).status).toBe(200);
        await saveCharacter(session, { characterId: 'Later', image: fixturePortrait, card: { name: 'Later' } });
        for (const avatar of ['Missing.png', 'Later.png']) {
            const result = await browserResource(owner, crypto.randomUUID(), 'characters.refreshOne', { avatar });
            expect(result.status).not.toBe(200);
            expect(result.body).not.toHaveProperty('result');
        }
    });
    test('requires independent data approval for single-avatar refresh', async () => {
        await selectedChat();
        const { owner } = await admitted({}, ['dom', 'network']);
        const result = await browserResource(owner, 'refresh-no-data', 'characters.refreshOne', { avatar: 'Ada.png' });
        expect(result.status).toBe(403);
        expect(result.body).not.toHaveProperty('result');
    });
    test.each(['code', 'group descriptor', 'group member', 'group transcript', 'owner'])('rejects single-avatar refresh after %s review drift or retirement', async change => {
        const chat = await selectedGroupChat(), { owner } = await admitted(chat.selection);
        expect((await browserResource(owner, 'refresh-group-initial', 'characters.snapshot')).status).toBe(200);
        const initial = await browserResource(owner, 'refresh-group-known', 'characters.refreshOne', { avatar: 'Member-0.png' });
        expect(initial.status).toBe(200);
        expect(initial.body.result).not.toHaveProperty('scopedScripts');
        if (change === 'code') fs.appendFileSync(path.join(extension, 'index.js'), '\n// unreviewed refresh source');
        else if (change === 'group descriptor') fs.writeFileSync(chat.groupFile, JSON.stringify({ ...chat.group, name: 'Unreviewed group' }));
        else if (change === 'group member') await saveCharacter(session, { characterId: 'Member-0', card: { name: 'Member-0', description: 'Unreviewed context' }, expectedRevision: readCharacterSync(session, 'Member-0').revision, create: false });
        else if (change === 'group transcript') { chat.rows[0].mes = 'Unreviewed group message'; writeChat(chat.file, chat.rows); }
        else stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
        const result = await browserResource(owner, 'refresh-after-drift', 'characters.refreshOne', { avatar: 'Member-0.png' });
        expect(result.status).toBe(409);
        expect(result.body).not.toHaveProperty('result');
    });
});

describe('source-browser character lifecycle', () => {
    test.each([
        ['create', 'created-browser.png', false], ['upsert', 'Created browser', false], ['upsert', 'aDa.pNg', true],
    ])('%s publishes %s with source image bytes and fences its old owner', async (mode, name, existing) => {
        const chat = await selectedChat(), original = fs.readFileSync(path.join(directories.characters, 'Ada.png'));
        const { owner } = await admitted();
        const source = await browserResource(owner, 'character-copy-read', 'characters.read', { name: 'Ada' });
        expect(source.status).toBe(200); expect(JSON.stringify(source.body)).not.toContain(privateKey);
        const avatar = fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png'));
        const beforeSettings = fs.readFileSync(path.join(directories.root, 'settings.json')), beforeChat = fs.readFileSync(chat.file);
        const result = await browserResource(owner, 'character-create', 'characters.create', { name, mode, render: 'none', character: {
            ...source.body.result.data, description: 'Published source character', first_messages: ['First lifecycle greeting', 'Another greeting'],
            avatar: { $browserBlob: { encoding: 'base64', data: avatar.toString('base64') } },
        } });
        expect(result.status).toBe(200); expect(result.body).toMatchObject({ status: 'done', result: { value: !existing, requiresReview: true, fresh: true,
            render: { requested: existing ? 'none' : 'immediate', performed: false, reason: 'approval-required' } } });
        const id = existing ? 'Ada' : name.endsWith('.png') ? name.slice(0, -4) : name;
        const saved = readCharacterSync(session, id);
        expect(result.body.result).toMatchObject({ id, revision: saved.revision });
        expect(saved.data).toMatchObject({ description: 'Published source character', first_mes: 'First lifecycle greeting', alternate_greetings: ['Another greeting'] });
        expect(saved.raw.spec).toBe(existing ? undefined : 'chara_card_v2');
        const pixels = bytes => extractPngChunks(bytes).filter(chunk => !['tEXt', 'iTXt', 'zTXt'].includes(chunk.name));
        expect(pixels(fs.readFileSync(path.join(directories.characters, `${id}.png`)))).toEqual(pixels(avatar));
        if (existing) expect(JSON.stringify(saved.raw)).toContain(privateKey);
        else {
            expect(fs.readFileSync(path.join(directories.characters, 'Ada.png'))).toEqual(original);
            expect(JSON.stringify(saved.raw)).not.toContain(privateKey);
        }
        expect(fs.readFileSync(chat.file)).toEqual(beforeChat);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(beforeSettings);
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
        expect((await browserResource(owner, 'character-create', 'characters.create', { name, mode, character: {} })).status).toBe(409);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
    });

    test('source no-op creation, missing-current upsert and missing deletion keep the owner usable', async () => {
        await selectedChat();
        const { owner } = await admitted(), original = fs.readFileSync(path.join(directories.characters, 'Ada.png'));
        for (const [name, mode, value] of [['current', 'create', false], ['ADA.PNG', 'create', false], ['current', 'upsert', true]]) {
            const result = await browserResource(owner, `character-noop-${name}-${mode}`, 'characters.create', { name, mode, character: {} });
            expect(result.status).toBe(200); expect(result.body).toMatchObject({ result: { value, requiresReview: false, fresh: true } });
        }
        expect((await browserResource(owner, 'character-missing-delete', 'characters.delete', { name: 'Missing', deleteChats: true })).body).toMatchObject({ result: { value: false, requiresReview: false } });
        expect(fs.readFileSync(path.join(directories.characters, 'Ada.png'))).toEqual(original);
        expect((await browserResource(owner, 'character-still-usable', 'characters.read', { name: 'Ada' })).status).toBe(200);
    });

    test.each([true, false])('deletes the selected source character with explicit deleteChats=%s', async deleteChats => {
        const chat = await selectedChat(), originalChat = fs.readFileSync(chat.file);
        await saveCharacter(session, { characterId: 'Other', card: { name: 'Other', description: 'Unrelated', first_mes: '' } });
        const other = fs.readFileSync(path.join(directories.characters, 'Other.png'));
        const { owner } = await admitted(chat.selection), before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const result = await browserResource(owner, 'source-character-delete', 'characters.delete', { name: 'current', deleteChats });
        expect(result.status).toBe(200); expect(result.body).toMatchObject({ status: 'done', result: { value: true, requiresReview: true, fresh: true,
            render: { requested: 'immediate', performed: false, reason: 'approval-required' } } });
        expect(fs.existsSync(path.join(directories.characters, 'Ada.png'))).toBe(false);
        if (deleteChats) expect(fs.existsSync(path.dirname(chat.file))).toBe(false);
        else expect(fs.readFileSync(chat.file)).toEqual(originalChat);
        expect(fs.readFileSync(path.join(directories.characters, 'Other.png'))).toEqual(other);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        expect((await browserResource(owner, 'source-character-delete', 'characters.delete', { name: 'current', deleteChats })).status).toBe(409);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
    });

    test('retains a partial character deletion as unknown and never replays the removed chats', async () => {
        const chat = await selectedChat(), file = path.join(directories.characters, 'Ada.png');
        const { owner } = await admitted(chat.selection), unlink = fs.unlinkSync.bind(fs);
        jest.spyOn(fs, 'unlinkSync').mockImplementation(target => { if (target === file) throw new Error('Simulated late card removal failure'); return unlink(target); });
        const result = await browserResource(owner, 'partial-character-delete', 'characters.delete', { name: 'current', deleteChats: true });
        expect(result.status).toBe(200); expect(result.body).toMatchObject({ status: 'done', error: { code: 'unknown' } });
        expect(fs.existsSync(file)).toBe(true); expect(fs.existsSync(path.dirname(chat.file))).toBe(false);
        expect((await browserResource(owner, 'partial-character-delete', 'characters.delete', { name: 'current', deleteChats: true })).status).toBe(409);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
    });

    test.each(['characters.create', 'characters.delete'])('requires separate data approval for %s', async operation => {
        await selectedChat();
        const { owner } = await admitted({}, ['dom', 'network']);
        const args = operation === 'characters.create' ? { name: 'New', mode: 'create', character: {} } : { name: 'Ada', deleteChats: true };
        const result = await browserResource(owner, 'unapproved-character-write', operation, args);
        expect(result.status).toBe(403); expect(JSON.stringify(result.body)).not.toContain(privateKey);
        expect(fs.existsSync(path.join(directories.characters, 'Ada.png'))).toBe(true);
        expect(fs.existsSync(path.join(directories.characters, 'New.png'))).toBe(false);
    });
});

describe('source-browser preset writes', () => {
    test.each(['in_use', 'browser-test'])('saves %s through a fresh revision-bound read and fences later requests', async name => {
        const native = { prompts: [{ identifier: 'browser-main', name: 'Browser main', role: 'system', system_prompt: false, marker: false, content: 'Before browser preset' }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'browser-main', enabled: true }] }] };
        const before = readSettings(directories);
        Object.assign(before.oai_settings, native);
        writeSettings(directories, before);
        fs.writeFileSync(path.join(directories.openAI_Settings, 'browser-test.json'), JSON.stringify(native));
        const { owner } = await admitted();
        const read = await browserResource(owner, 'preset-read', 'presets.read', { name });
        expect(read.status).toBe(200);
        expect(read.body).toMatchObject({ status: 'done', result: { name, fresh: true, data: { prompts: [{ id: 'browser-main', content: 'Before browser preset' }] } } });
        expect(JSON.stringify(read.body)).not.toContain(privateKey);
        expect(JSON.stringify(read.body)).not.toContain('private-provider.invalid');
        const duplicate = await browserResource(owner, 'preset-read', 'presets.read', { name });
        expect(duplicate.body.result).toEqual({ ...read.body.result, fresh: false });
        const preset = structuredClone(read.body.result.data);
        preset.settings.temperature = 0.72;
        preset.prompts[0].content = 'Saved browser preset';
        preset.extensions.browserPreset = { saved: true };
        const saved = await browserResource(owner, 'preset-commit', 'presets.commit', { name, readId: read.body.result.readId, expectedRevision: read.body.result.revision, preset, render: 'none' });
        expect(saved.status).toBe(200);
        expect(saved.body).toMatchObject({ status: 'done', result: { name, fresh: true, requiresReview: true, render: { requested: 'none', performed: false, reason: 'approval-required' } } });
        const settings = readSettings(directories);
        const stored = name === 'in_use' ? settings.oai_settings : JSON.parse(fs.readFileSync(path.join(directories.openAI_Settings, 'browser-test.json'), 'utf8'));
        expect(stored[name === 'in_use' ? 'temp_openai' : 'temperature']).toBe(0.72);
        expect(stored.extensions.browserPreset).toEqual({ saved: true });
        expect(stored.prompts.find(prompt => prompt.identifier === 'browser-main').content).toBe('Saved browser preset');
        expect(stored.prompt_order.find(order => order.character_id === 100001).order).toEqual([{ identifier: 'browser-main', enabled: true }]);
        expect(settings.oai_settings.api_key_custom).toBe(privateKey);
        expect(settings.oai_settings.custom_url).toBe('https://private-provider.invalid');
        expect((await browserResource(owner, 'after-preset-save', 'presets.read', { name })).status).toBe(409);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
    });
    test('creates an absent named preset without activating it or changing account settings', async () => {
        const { owner } = await admitted();
        const before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const sourceFile = path.join(directories.openAI_Settings, 'browser-test.json');
        const beforeSource = fs.readFileSync(sourceFile);
        const read = await browserResource(owner, 'new-preset-source', 'presets.read', { name: 'browser-test' });
        const preset = read.body.result.data;
        preset.settings.temperature = 0.81;
        preset.extensions.createdFromBrowser = { retained: true };
        const created = await browserResource(owner, 'new-preset-create', 'presets.create', { name: 'Created browser preset', preset, render: 'none' });
        expect(created.status).toBe(200);
        expect(created.body).toMatchObject({ status: 'done', result: { name: 'Created browser preset', created: true, fresh: true, requiresReview: true, render: { requested: 'none', performed: false, reason: 'approval-required' } } });
        const saved = JSON.parse(fs.readFileSync(path.join(directories.openAI_Settings, 'Created browser preset.json'), 'utf8'));
        expect(saved.temperature).toBe(0.81);
        expect(saved.extensions.createdFromBrowser).toEqual({ retained: true });
        expect(saved).not.toHaveProperty('custom_url'); expect(saved).not.toHaveProperty('api_key_custom');
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        expect(fs.readFileSync(sourceFile)).toEqual(beforeSource);
        expect((await browserResource(owner, 'after-new-preset', 'presets.read', { name: 'Created browser preset' })).status).toBe(409);
    });
    test('never acquires overwrite authority from an existing private named preset during create', async () => {
        const file = path.join(directories.openAI_Settings, 'browser-test.json');
        const existing = { prompts: [], prompt_order: [], api_key: privateKey, extensions: { privateVendor: { token: privateKey } } };
        fs.writeFileSync(file, JSON.stringify(existing));
        const { owner } = await admitted();
        const before = fs.readFileSync(file);
        const result = await browserResource(owner, 'occupied-preset-create', 'presets.create', { name: 'browser-test' });
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
    });
});

describe('source-browser preset identity mutations', () => {
    test.each([
        ['delete', 'browser-test', undefined],
        ['rename', 'browser-test', 'Renamed source'],
        ['rename', 'browser-test', 'browser-test'],
        ['rename', 'browser-test', 'A fallback'],
        ['rename', 'Inactive source', 'Renamed source'],
    ])('%s %s to %s with native fallback callbacks and a retired owner', async (action, name, newName) => {
        const builtin = path.join(serverDirectory, 'default/content/presets/openai');
        fs.writeFileSync(path.join(directories.openAI_Settings, '.headless-hidden-presets'), JSON.stringify({ version: 1,
            names: fs.readdirSync(builtin).filter(file => file.endsWith('.json')).map(file => file.slice(0, -5)) }));
        const connection = { chat_completion_source: 'custom', custom_model: 'browser-model', custom_url: 'https://private-provider.invalid' };
        const raw = JSON.stringify({ ...connection, temperature: 0.4, api_key: privateKey,
            prompts: [], prompt_order: [{ character_id: 100001, order: [] }], extensions: { opaque: { retained: true } } }, null, 2);
        const source = path.join(directories.openAI_Settings, `${name}.json`);
        fs.writeFileSync(source, raw);
        const fallback = path.join(directories.openAI_Settings, 'A fallback.json');
        fs.writeFileSync(fallback, JSON.stringify({ ...connection, temperature: 0.3, prompts: [], prompt_order: [{ character_id: 100001, order: [] }], extensions: {} }));
        const fallbackBytes = fs.readFileSync(fallback);
        const { owner } = await admitted();
        const settingsBefore = fs.readFileSync(path.join(root, 'settings.json'));
        const invocation = { invocationId: crypto.randomUUID(), action, name, ...(newName === undefined ? {} : { newName }) };
        expect((await browserResource(owner, 'preset-mutate', 'presets.mutate', invocation)).status).toBe(200);
        let terminal;
        const callbacks = [];
        for (let attempt = 0; attempt < 200; attempt++) {
            const response = await browserResource(owner, 'preset-mutate-poll', 'slash.poll', { invocationId: invocation.invocationId });
            expect(response.status).toBe(200);
            terminal = response.body.result;
            expect(JSON.stringify(terminal)).not.toContain(privateKey);
            expect(JSON.stringify(terminal)).not.toContain('private-provider.invalid');
            if (terminal.state === 'callback') {
                const expected = ['oai_preset_changed_before', 'oai_preset_changed_after', 'preset_changed'][callbacks.length];
                expect(terminal).toMatchObject({ kind: 'event', event: expected });
                if (expected === 'oai_preset_changed_before') {
                    expect(terminal.args).toMatchObject([{ presetName: 'A fallback', presetNameBefore: 'browser-test' }]);
                    expect(terminal.afterPublication).not.toBe(true);
                    terminal.args[0].preset.temperature = 0.61;
                    terminal.args[0].preset.frequency_penalty = 0.23;
                    Object.assign(terminal.args[0].settings, { temp_openai: 0.12, top_p_openai: 0.42 });
                } else {
                    expect(terminal).toMatchObject({ afterPublication: true, args: expected === 'oai_preset_changed_after' ? [] : [{ apiId: 'openai', name: 'A fallback' }] });
                    if (expected === 'oai_preset_changed_after') {
                        expect(terminal.presetState.openai).toMatchObject({ temp_openai: 0.61, top_p_openai: 0.42 });
                        expect(terminal.presetState.controls.filter(item => ['temperature', 'frequency_penalty', 'top_p', 'stream_openai'].includes(item.key))).toEqual([
                            { key: 'temperature', value: 0.61 }, { key: 'frequency_penalty', value: 0.23 },
                        ]);
                        expect(terminal.presetState.controls.every(item => !['custom_url', 'custom_model', 'chat_completion_source', 'extensions', 'prompts', 'prompt_order'].includes(item.key))).toBe(true);
                        expect(terminal.presetState.presets.catalogs.find(item => item.kind === 'chat-completion')).toMatchObject({ activeName: 'A fallback', settings: { temperature: 0.61 } });
                    }
                    expect((await browserResource(owner, 'preset-mutate-event-macros', 'macro.snapshot')).status).toBe(409);
                }
                const acknowledged = await browserResource(owner, 'preset-mutate-ack', 'slash.ack', {
                    invocationId: invocation.invocationId, callbackId: terminal.callbackId, result: terminal.args,
                    revision: terminal.revision, scopes: terminal.scopes, closures: terminal.closures,
                });
                expect(acknowledged.status).toBe(200); callbacks.push(terminal.event);
            } else if (terminal.state !== 'pending') break;
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(terminal.error).toBeUndefined();
        expect(terminal).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(callbacks).toEqual(name === 'browser-test' ? ['oai_preset_changed_before', 'oai_preset_changed_after', 'preset_changed'] : []);
        expect(fs.existsSync(source)).toBe(false);
        expect(fs.readFileSync(fallback)).toEqual(fallbackBytes);
        if (newName === 'Renamed source') {
            const renamed = JSON.parse(fs.readFileSync(path.join(directories.openAI_Settings, `${newName}.json`), 'utf8'));
            expect(renamed).toMatchObject({ temperature: 0.4, max_context_unlocked: true, api_key: privateKey,
                extensions: { opaque: { retained: true }, regex_scripts: [] } });
            expect(renamed).not.toHaveProperty('custom_url');
            expect(renamed).not.toHaveProperty('chat_completion_source');
        }
        const settings = readSettings(directories);
        if (name === 'browser-test') expect(settings.oai_settings).toMatchObject({ preset_settings_openai: 'A fallback', temp_openai: 0.61, top_p_openai: 0.42, freq_pen_openai: 0.23, api_key_custom: privateKey, custom_url: 'https://private-provider.invalid' });
        else expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settingsBefore);
        expect((await browserResource(owner, 'preset-mutate-late-save', 'macro.snapshot')).status).toBe(409);
        expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).body.status).toBe('stopped');
    });
    test.each(['browser-test', 'Named selection'])('loads %s through filtered callbacks without changing preset bytes and retires the old realm', async name => {
        const preset = { chat_completion_source: 'custom', custom_model: 'browser-model', custom_url: 'https://private-provider.invalid',
            temperature: 0.3, api_key: privateKey, prompts: [], prompt_order: [{ character_id: 100001, order: [] }], extensions: { retained: true } };
        const file = path.join(directories.openAI_Settings, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify(preset, null, 2));
        const before = fs.readFileSync(file), { owner } = await admitted();
        const initialized = await browserResource(owner, 'preset-load-initial-catalog', 'presets.snapshot');
        expect(initialized.status).toBe(200);
        expect(initialized.body.result.catalogs.find(item => item.kind === 'chat-completion').activeName).toBe('browser-test');
        const invocation = { invocationId: crypto.randomUUID(), action: 'load', name };
        expect((await browserResource(owner, 'preset-load', 'presets.mutate', invocation)).status).toBe(200);
        let terminal;
        const callbacks = [];
        for (let attempt = 0; attempt < 200; attempt++) {
            const response = await browserResource(owner, 'preset-load-poll', 'slash.poll', { invocationId: invocation.invocationId });
            expect(response.status).toBe(200);
            terminal = response.body.result;
            expect(JSON.stringify(terminal)).not.toContain(privateKey);
            expect(JSON.stringify(terminal)).not.toContain('private-provider.invalid');
            if (terminal.state === 'callback') {
                const expected = ['oai_preset_changed_before', 'oai_preset_changed_after', 'preset_changed'][callbacks.length];
                expect(terminal).toMatchObject({ kind: 'event', event: expected });
                if (expected === 'oai_preset_changed_before') {
                    expect(terminal.args).toMatchObject([{ presetName: name, presetNameBefore: 'browser-test' }]);
                    expect(terminal.afterPublication).not.toBe(true);
                    terminal.args[0].preset.temperature = 0.73;
                    terminal.args[0].preset.frequency_penalty = 0.23;
                    Object.assign(terminal.args[0].settings, { temp_openai: 0.12, top_p_openai: 0.42 });
                } else {
                    expect(terminal).toMatchObject({ afterPublication: true, args: expected === 'oai_preset_changed_after' ? [] : [{ apiId: 'openai', name }] });
                    if (expected === 'oai_preset_changed_after') {
                        expect(terminal.presetState.openai).toMatchObject({ temp_openai: 0.73, top_p_openai: 0.42 });
                        expect(terminal.presetState.presets.catalogs.find(item => item.kind === 'chat-completion')).toMatchObject({ activeName: name, settings: { temperature: 0.73 } });
                    }
                    expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: name, temp_openai: 0.73, top_p_openai: 0.42 });
                    expect((await browserResource(owner, 'preset-load-event-macros', 'macro.snapshot')).status).toBe(409);
                    if (name === 'Named selection' && expected === 'oai_preset_changed_after') {
                        // Leave a real published event pending beyond the one-second plan-check lease.
                        await new Promise(resolve => setTimeout(resolve, 1200));
                        const pending = await browserResource(owner, 'preset-load-pending-after-lease', 'slash.poll', { invocationId: invocation.invocationId });
                        expect(pending.status).toBe(200);
                        expect(pending.body.result).toEqual(terminal);
                    }
                }
                const acknowledged = await browserResource(owner, 'preset-load-ack', 'slash.ack', {
                    invocationId: invocation.invocationId, callbackId: terminal.callbackId, result: terminal.args,
                    revision: terminal.revision, scopes: terminal.scopes, closures: terminal.closures,
                });
                expect(acknowledged.status).toBe(200); callbacks.push(terminal.event);
            } else if (terminal.state !== 'pending') break;
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(terminal.error).toBeUndefined();
        expect(terminal).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(callbacks).toEqual(['oai_preset_changed_before', 'oai_preset_changed_after', 'preset_changed']);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: name, temp_openai: 0.73, top_p_openai: 0.42,
            api_key_custom: privateKey, custom_url: 'https://private-provider.invalid' });
        const saved = fs.readFileSync(path.join(root, 'settings.json'));
        expect((await browserResource(owner, 'preset-load-observe', 'slash.poll', { invocationId: invocation.invocationId })).body.result).toEqual(terminal);
        expect((await browserResource(owner, 'preset-load-repeat', 'presets.mutate', invocation)).status).toBe(409);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(saved);
        expect((await browserResource(owner, 'preset-load-late-save', 'macro.snapshot')).status).toBe(409);
        expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).body.status).toBe('stopped');
    }, 10000);
    test.each(['before', 'after', 'changed'])('retains saved settings without replay when the preset %s listener fails', async phase => {
        const name = 'Failure selection', file = path.join(directories.openAI_Settings, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.3, prompts: [], prompt_order: [{ character_id: 100001, order: [] }], extensions: {} }));
        const before = fs.readFileSync(file), { owner } = await admitted();
        const invocation = { invocationId: crypto.randomUUID(), action: 'load', name };
        expect((await browserResource(owner, 'preset-failure-start', 'presets.mutate', invocation)).status).toBe(200);
        const callbacks = [], failure = `ordinary preset ${phase} listener failed`;
        const expected = ['oai_preset_changed_before', 'oai_preset_changed_after', 'preset_changed'];
        let terminal;
        for (let index = 0; index < 4; index++) {
            terminal = await settledBrowserSlash(owner, invocation.invocationId, 'preset-failure-poll');
            if (terminal.state !== 'callback') break;
            expect(terminal).toMatchObject({ kind: 'event', event: expected[callbacks.length] });
            const beforePublication = terminal.event === 'oai_preset_changed_before';
            if (beforePublication) {
                expect(terminal.args).toMatchObject([{ presetName: name, presetNameBefore: 'browser-test' }]);
                terminal.args[0].preset.temperature = 0.68;
            } else {
                expect(terminal).toMatchObject({ afterPublication: true, args: terminal.event === 'oai_preset_changed_after' ? [] : [{ apiId: 'openai', name }] });
                expect(JSON.stringify(terminal)).not.toContain(privateKey);
                expect(JSON.stringify(terminal)).not.toContain('private-provider.invalid');
                if (terminal.event === 'oai_preset_changed_after') {
                    expect(terminal.presetState.openai).toMatchObject({ temp_openai: 0.68 });
                    expect(terminal.presetState.presets.catalogs.find(item => item.kind === 'chat-completion')).toMatchObject({ activeName: name, settings: { temperature: 0.68 } });
                }
                expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: name, temp_openai: 0.68 });
                expect((await browserResource(owner, 'preset-failure-event-macros', 'macro.snapshot')).status).toBe(409);
            }
            const failing = terminal.event === expected[['before', 'after', 'changed'].indexOf(phase)];
            const acknowledged = await browserResource(owner, 'preset-failure-ack', 'slash.ack', {
                invocationId: invocation.invocationId, callbackId: terminal.callbackId,
                ...(!failing || beforePublication ? { result: terminal.args } : {}),
                ...(failing ? { error: { message: failure, ...(beforePublication ? { presetListener: true } : {}) } } : {}),
                revision: terminal.revision, scopes: terminal.scopes, closures: terminal.closures,
            });
            expect(acknowledged.status).toBe(200);
            callbacks.push(terminal.event);
        }
        expect(terminal).toMatchObject({ state: 'error', requiresReview: true, error: { message: expect.stringContaining(failure), retryable: false } });
        expect(callbacks).toEqual(phase === 'after' ? expected.slice(0, 2) : expected);
        expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: name, temp_openai: 0.68,
            api_key_custom: privateKey, custom_url: 'https://private-provider.invalid' });
        expect(fs.readFileSync(file)).toEqual(before);
        const saved = fs.readFileSync(path.join(root, 'settings.json'));
        expect((await browserResource(owner, 'preset-failure-observe', 'slash.poll', { invocationId: invocation.invocationId })).body.result).toEqual(terminal);
        expect((await browserResource(owner, 'preset-failure-repeat', 'presets.mutate', invocation)).status).toBe(409);
        expect((await browserResource(owner, 'preset-failure-late', 'macro.snapshot')).status).toBe(409);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(saved);
    });
    test.each(['delete', 'load'])('does not retire the approved realm for an unchanged missing preset %s result', async action => {
        const { owner } = await admitted();
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        const invocation = { invocationId: crypto.randomUUID(), action, name: 'Missing source' };
        expect((await browserResource(owner, 'preset-missing', 'presets.mutate', invocation)).status).toBe(200);
        let result;
        for (let attempt = 0; attempt < 200; attempt++) {
            result = (await browserResource(owner, 'preset-missing-poll', 'slash.poll', { invocationId: invocation.invocationId })).body.result;
            if (result?.state !== 'pending') break;
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(result).toMatchObject({ state: 'done', result: false });
        expect(result.requiresReview).not.toBe(true);
        expect((await browserResource(owner, 'preset-missing-after', 'macro.snapshot')).status).toBe(200);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });
    test.each(['delete', 'load'])('requires data approval before preset %s admission', async action => {
        const { owner } = await admitted({}, ['dom', 'network']);
        const result = await browserResource(owner, 'preset-no-data', 'presets.mutate', { invocationId: crypto.randomUUID(), action, name: 'browser-test' });
        expect(result.status).toBe(403);
        expect(fs.existsSync(path.join(directories.openAI_Settings, 'browser-test.json'))).toBe(true);
    });
    test.each(['Imported raw', 'browser-test'])('imports and selects raw native preset %s through the managed lifecycle without Helper conversion', async name => {
        const raw = { temperature: 0.47, prompts: [{ identifier: 'raw-main', name: 'Raw main', role: 'system', system_prompt: true, marker: false, content: 'Raw imported instruction', vendor: { retained: true } }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'raw-main', enabled: true }] }], extensions: { raw_vendor: { kept: ['原始', 7] } }, native_only: { retained: true } };
        const { owner } = await admitted(), invocation = { invocationId: crypto.randomUUID(), action: 'import-raw', name, content: JSON.stringify(raw) };
        expect((await browserResource(owner, 'raw-preset-start', 'presets.mutate', invocation)).status).toBe(200);
        expect((await browserResource(owner, 'raw-preset-duplicate', 'presets.mutate', invocation)).status).toBe(200);
        let terminal;
        const callbacks = [];
        for (let attempt = 0; attempt < 200; attempt++) {
            const response = await browserResource(owner, 'raw-preset-poll', 'slash.poll', { invocationId: invocation.invocationId });
            expect(response.status).toBe(200); terminal = response.body.result;
            expect(JSON.stringify(terminal)).not.toContain(privateKey);
            expect(JSON.stringify(terminal)).not.toContain('private-provider.invalid');
            if (terminal.state === 'callback') {
                const expected = ['oai_preset_changed_before', 'oai_preset_changed_after', 'preset_changed'][callbacks.length];
                expect(terminal).toMatchObject({ kind: 'event', event: expected });
                if (expected === 'oai_preset_changed_before') {
                    expect(terminal.args).toMatchObject([{ presetName: name, presetNameBefore: 'browser-test' }]);
                    expect(terminal.afterPublication).not.toBe(true);
                    terminal.args[0].preset.temperature = 0.63;
                } else {
                    expect(terminal).toMatchObject({ afterPublication: true, args: expected === 'oai_preset_changed_after' ? [] : [{ apiId: 'openai', name }] });
                    if (expected === 'oai_preset_changed_after') {
                        expect(terminal.presetState.openai).toMatchObject({ temp_openai: 0.63 });
                        expect(terminal.presetState.presets.catalogs.find(item => item.kind === 'chat-completion')).toMatchObject({ activeName: name, settings: { temperature: 0.63 } });
                    }
                    expect((await browserResource(owner, 'raw-preset-event-macros', 'macro.snapshot')).status).toBe(409);
                }
                expect((await browserResource(owner, 'raw-preset-ack', 'slash.ack', { invocationId: invocation.invocationId, callbackId: terminal.callbackId,
                    result: terminal.args, revision: terminal.revision, scopes: terminal.scopes, closures: terminal.closures })).status).toBe(200);
                callbacks.push(terminal.event);
            } else if (terminal.state !== 'pending') break;
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(terminal).toMatchObject({ state: 'done', result: true, requiresReview: true });
        expect(callbacks).toEqual(['oai_preset_changed_before', 'oai_preset_changed_after', 'preset_changed']);
        expect(JSON.parse(fs.readFileSync(path.join(directories.openAI_Settings, `${name}.json`), 'utf8'))).toEqual(raw);
        expect(readSettings(directories).oai_settings).toMatchObject({ preset_settings_openai: name, temp_openai: 0.63,
            api_key_custom: privateKey, custom_url: 'https://private-provider.invalid' });
        expect((await browserResource(owner, 'raw-preset-late', 'macro.snapshot')).status).toBe(409);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).body.status).toBe('stopped');
    });
    test('requires data approval before raw preset import admission', async () => {
        const { owner } = await admitted({}, ['dom', 'network']);
        const result = await browserResource(owner, 'raw-preset-no-data', 'presets.mutate', { invocationId: crypto.randomUUID(), action: 'import-raw', name: 'Denied raw', content: '{}' });
        expect(result.status).toBe(403);
        expect(fs.existsSync(path.join(directories.openAI_Settings, 'Denied raw.json'))).toBe(false);
    });
});

describe('source-browser reviewed transcript and reasoning writes', () => {
    const target = { characterId: 'Reasoner', chatId: 'Reasoning' };
    async function prepare() {
        await saveCharacter(session, { characterId: target.characterId, card: { name: 'Reasoner', description: '', first_mes: '' } });
        createChat(session, target.characterId, target.chatId, 'Visible answer', 'Reasoner');
        const file = resolveChatPath(session, target.characterId, target.chatId);
        const rows = [{ user_name: 'Browser test', character_name: 'Reasoner', chat_metadata: { keep: true } },
            { name: 'Reasoner', is_user: false, mes: 'Visible answer', extra: { reasoning: 'Before thought', reasoning_type: 'model', opaque: 'keep' },
                swipe_id: 0, swipes: ['Visible answer', 'Alternative'], swipe_info: [{ extra: { reasoning: 'Before thought' } }, { extra: { reasoning: 'Other thought' } }] }];
        writeChat(file, rows);
        const settings = readSettings(directories);
        settings.power_user ??= {};
        settings.power_user.reasoning = { name: 'Before template', prefix: '<think>', suffix: '</think>', separator: '\n', auto_parse: false, auto_expand: true, opaque: 'keep' };
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.reasoning, 'HTTP reasoning.json'), JSON.stringify({ prefix: '<reason>', suffix: '</reason>', separator: '\n\n', auto_parse: true, opaque: 'must-not-apply' }));
        return { file, rows, settings: readSettings(directories) };
    }
    async function finish(owner, invocation, requestId, operation = 'reasoning.mutate') {
        const admission = await browserResource(owner, requestId, operation, invocation);
        expect(admission.status).toBe(200);
        let result = admission.body.result;
        for (let attempt = 0; result?.state === 'pending' && attempt < 200; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 5));
            const poll = await browserResource(owner, requestId + '-poll', 'slash.poll', { invocationId: invocation.invocationId });
            expect(poll.status).toBe(200);
            result = poll.body.result;
        }
        return result;
    }
    test.each(['decline', 'changed', 'busy', 'lost', 'copy', 'update', 'remote', 'picker-denied', 'picker-stale', 'picker-invalid', 'crop-cancel', 'cancel-with-name'])('source Persona catalog write %s fences publication and callbacks', async mode => {
        const chat = mode === 'busy' ? await selectedPersonaGroup() : await selectedPersonaChat(false, true);
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', ...(mode.startsWith('picker-') && mode !== 'picker-denied' ? ['files'] : [])]);
        const before = readSettings(directories), file = path.join(directories.avatars, 'next.png');
        const revision = (await browserResource(owner, 'catalog-read', 'personas.read', {})).body.result.revision;
        const command = mode === 'remote' ? '/persona-create name=Reader avatar=https://example.invalid/a.png avatarPromptResize=false'
            : mode.startsWith('picker-') ? '/persona-update persona=next.png avatar=prompt avatarPromptResize=false'
            : mode === 'crop-cancel' ? '/persona-update avatar="User Avatars/next.png"'
            : mode === 'cancel-with-name' ? '/persona-update name=Renamed avatar="User Avatars/next.png"'
            : mode === 'copy' ? '/persona-duplicate persona=next.png' : mode === 'update' ? '/persona-update name=Renamed'
            : mode === 'lost' ? '/persona-create name=Reader select=false' : '/persona-delete persona=next.png';
        const start = { invocationId: crypto.randomUUID(), command, commands: [] };
        const ack = async (callback, result) => {
            const args = { invocationId: start.invocationId, callbackId: callback.callbackId, result, revision: callback.revision, scopes: callback.scopes, closures: callback.closures };
            expect((await browserResource(owner, crypto.randomUUID(), 'slash.ack', args)).body.result.acknowledged).toBe(true);
            return finish(owner, { invocationId: start.invocationId }, crypto.randomUUID(), 'slash.poll');
        };
        let step = await finish(owner, start, 'catalog-start', 'slash.start');
        if (mode === 'remote' || mode === 'picker-denied') {
            expect(step.state).toBe('error'); expect(readSettings(directories)).toEqual(before); return;
        }
        if (mode.startsWith('picker-')) {
            expect(step).toMatchObject({ kind: 'persona-avatar', crop: false, avatar: 'prompt', personaRevision: revision });
            const replacement = await new SourceImageJimp({ width: 4, height: 6, color: 0xdc167bff }).getBuffer('image/png');
            if (mode === 'picker-stale') fs.writeFileSync(file, replacement);
            const rejected = await ack(step, mode === 'picker-invalid' ? 'User Avatars/first.png' : 'data:image/png;base64,' + fixturePortrait.toString('base64'));
            expect(rejected.state).toBe('error');
            expect(fs.readFileSync(file)).toEqual(mode === 'picker-stale' ? replacement : fixturePortrait);
            expect(readSettings(directories)).toEqual(before); return;
        }
        if (mode === 'crop-cancel' || mode === 'cancel-with-name') {
            expect(step).toMatchObject({ kind: 'persona-avatar', crop: true, avatar: 'User Avatars/next.png', personaRevision: revision });
            step = await ack(step, null);
            if (mode === 'crop-cancel') {
                expect(step).toMatchObject({ state: 'done', result: { pipe: 'first.png' } });
                expect(readSettings(directories)).toEqual(before); return;
            }
        }
        if (command.startsWith('/persona-delete')) {
            expect(step).toMatchObject({ kind: 'persona-delete-confirm', text: expect.stringContaining('Next (next.png)') });
            step = await ack(step, mode !== 'decline');
            if (mode === 'decline') {
                expect(step).toMatchObject({ state: 'done', result: { pipe: 'false' } });
                expect(readSettings(directories)).toEqual(before); expect(fs.existsSync(file)).toBe(true); return;
            }
        }
        expect(step).toMatchObject({ kind: 'persona-write', personaRevision: revision });
        if (mode === 'busy') createGeneration({ handle: session.handle, characterId: 'another-group', chatId: chat.selection.chatId, clientRequestId: 'persona-delete-busy', type: 'normal', targetKind: 'group', directories });
        if (mode === 'changed') fs.appendFileSync(file, 'changed');
        const saved = await ack(step, revision);
        if (mode === 'busy' || mode === 'changed') {
            expect(saved.state).toBe('error'); expect(readSettings(directories)).toEqual(before); expect(fs.existsSync(file)).toBe(true); return;
        }
        expect(saved).toMatchObject({ kind: 'persona-written', id: step.id });
        const image = await browserResource(owner, 'saved-image', 'personas.image', { id: step.id, revision: saved.personaRevision });
        expect(image.body.result).toMatch(/^data:image\/png;base64,/);
        expect((await browserResource(owner, 'stale-image', 'personas.image', { id: step.id, revision })).status).toBe(409);
        step = await ack(saved, mode === 'lost' ? 'wrong' : saved.personaRevision);
        if (mode === 'lost') {
            expect(step).toMatchObject({ state: 'error', requiresReview: true });
            expect(readSettings(directories).power_user.personas[saved.id]).toBe('Reader'); return;
        }
        if (mode === 'update' || mode === 'cancel-with-name') {
            expect(step).toMatchObject({ kind: 'event', event: 'persona_renamed' });
            expect(readSettings(directories).username).toBe('Renamed');
            expect(fs.readFileSync(path.join(directories.avatars, 'first.png'))).toEqual(fixturePortrait);
            step = await ack(step, '');
        } else {
            expect(fs.readFileSync(path.join(directories.avatars, saved.id))).toEqual(fs.readFileSync(file));
            expect(readSettings(directories).user_avatar).toBe('first.png');
        }
        expect(step).toMatchObject({ kind: 'event', event: mode === 'copy' ? 'persona_created' : 'persona_updated' });
        expect(await ack(step, '')).toMatchObject({ state: 'done', result: { pipe: saved.id } });
    }, 20000);

    test.each(['alias', 'group', 'select', 'stale', 'lost'])('browser Persona-set %s uses the inspected source identity', async mode => {
        const chat = mode === 'group' ? await selectedPersonaGroup() : await selectedPersonaChat(false, true);
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data']);
        const before = fs.readFileSync(chat.file, 'utf8'), original = readSettings(directories);
        const revision = (await browserResource(owner, 'persona-read', 'personas.read', {})).body.result.revision;
        const command = mode === 'select' ? '/persona mode=lookup Néxt' : mode === 'group' ? '/name Temporary' : '/persona-set mode=temp Next';
        const start = { invocationId: crypto.randomUUID(), command, commands: [] };
        const ack = async (callback, result) => {
            const args = { invocationId: start.invocationId, callbackId: callback.callbackId, result, revision: callback.revision, scopes: callback.scopes, closures: callback.closures };
            expect((await browserResource(owner, crypto.randomUUID(), 'slash.ack', args)).body.result.acknowledged).toBe(true);
            return finish(owner, { invocationId: start.invocationId }, crypto.randomUUID(), 'slash.poll');
        };
        const first = await finish(owner, start, 'persona-start', 'slash.start');
        expect(first).toMatchObject({ kind: mode === 'select' ? 'persona-select' : 'persona-name', personaRevision: revision });
        expect(readSettings(directories)).toEqual(original);
        if (mode === 'select') {
            expect(first.id).toBe('next.png');
            const { value } = await startPersona(owner, 'persona-through-slash', first.id);
            expect(value).toMatchObject({ state: 'done', result: { catalog: { selectedId: 'next.png' } } });
            expect(await ack(first, value.result.catalog.revision)).toMatchObject({ state: 'done', result: { pipe: '' } });
            expect(JSON.parse(fs.readFileSync(chat.file, 'utf8').split('\n')[0]).chat_metadata.persona).toBe('next.png');
            return;
        }
        if (mode === 'stale') writeSettings(directories, { ...original, username: 'Intervening' });
        const saved = await ack(first, revision);
        if (mode === 'stale') {
            expect(saved.state).toBe('error'); expect(readSettings(directories).username).toBe('Intervening'); return;
        }
        const username = mode === 'group' ? 'Temporary' : 'Next';
        expect(saved).toMatchObject({ kind: 'persona-named', username });
        const result = await ack(saved, mode === 'lost' ? 'bad' : saved.personaRevision);
        if (mode === 'lost') expect(result).toMatchObject({ state: 'error', requiresReview: true });
        else expect(result).toMatchObject({ state: 'done', result: { pipe: '' } });
        expect(readSettings(directories)).toEqual({ ...original, username });
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(before);
    }, 20000);
    test.each(['chat', 'group', 'default', 'stale', 'busy', 'lost'])('source Persona lock fences %s state and acknowledges only once', async mode => {
        const group = mode === 'group' || mode === 'busy';
        const chat = group ? await selectedPersonaGroup() : await selectedPersonaChat(false, false);
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data']);
        const before = fs.readFileSync(chat.file, 'utf8');
        const revision = (await browserResource(owner, 'lock-read', 'personas.read', {})).body.result.revision;
        const type = mode === 'default' ? 'default' : 'chat';
        const start = { invocationId: crypto.randomUUID(), command: '/bind type=' + type + ' toggle', commands: [] };
        const ack = async (callback, result) => {
            const args = { invocationId: start.invocationId, callbackId: callback.callbackId, result, revision: callback.revision, scopes: callback.scopes, closures: callback.closures };
            expect((await browserResource(owner, crypto.randomUUID(), 'slash.ack', args)).body.result.acknowledged).toBe(true);
            return finish(owner, { invocationId: start.invocationId }, crypto.randomUUID(), 'slash.poll');
        };
        const first = await finish(owner, start, 'lock-start', 'slash.start');
        expect(first).toMatchObject({ kind: 'persona-lock', type });
        if (mode === 'busy') createGeneration({ handle: session.handle, characterId: 'another-group', chatId: chat.selection.chatId, clientRequestId: 'persona-lock-busy', type: 'normal', targetKind: 'group', directories });
        const saved = await ack(first, mode === 'stale' ? 'a'.repeat(64) : revision);
        if (mode === 'busy' || mode === 'stale') {
            expect(saved.state).toBe('error'); expect(fs.readFileSync(chat.file, 'utf8')).toBe(before); return;
        }
        const requested = mode === 'default' || group;
        expect(saved).toMatchObject({ kind: 'persona-locked', type, requested });
        const result = await ack(saved, mode === 'lost' ? 'missing' : saved.chatRevision ?? saved.personaRevision);
        if (mode === 'lost') expect(result).toMatchObject({ state: 'error', requiresReview: true });
        else {
            expect(result).toMatchObject({ state: 'done', result: { pipe: String(requested) } });
            expect((await browserResource(owner, 'lock-observe', 'slash.start', start)).body.result).toEqual(result);
            const query = { ...start, invocationId: crypto.randomUUID(), command: '/persona-lock type=' + type };
            expect(await finish(owner, query, 'lock-query', 'slash.start')).toMatchObject({ state: 'done', result: { pipe: String(requested) } });
        }
        if (type === 'default') {
            expect(readSettings(directories).power_user.default_persona).toBe('first.png');
            expect(fs.readFileSync(chat.file, 'utf8')).toBe(before);
        } else {
            const [header, ...messages] = fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
            expect(header.chat_metadata.persona).toBe(group ? 'first.png' : undefined);
            if (!group) expect(header).toMatchObject({ vendorHeader: { keep: true }, chat_metadata: { variables: { greetingRuns: 0, keep: true } } });
            expect(messages).toEqual(group ? chat.rows : chat.rows.slice(1));
        }
    }, 20000);
    test.each(['character', 'no match', 'cancel', 'malformed', 'retire', 'lost', 'refuse', 'group'])('source Persona sync fences %s attribution and reload', async mode => {
        const group = mode === 'group', fixture = group ? await selectedGroupChat() : await prepare();
        const old = { name: 'Gúest', mes: 'Old', is_user: true, is_system: true, original_avatar: 'prior.png', extra: { opaque: 1 } };
        const lines = [old, { ...old, is_user: false }, old, { ...old, name: 'Other' }].map(row => JSON.stringify(row).replace('{', '{ '));
        const prefix = '\ufeff' + (group ? '' : JSON.stringify(fixture.rows[0]) + '\r\n\n');
        const content = () => prefix + lines.join('\r\n') + '\r\n', saved = () => fs.readFileSync(fixture.file, 'utf8');
        fs.writeFileSync(fixture.file, content());
        writeSettings(directories, { ...readSettings(directories), username: 'Current', user_avatar: 'old user.png' });
        const { owner } = await admitted(group ? fixture.selection : target, ['dom', 'network', 'data', ...(mode === 'retire' ? [] : ['live-chat'])]);
        const command = group ? '/persona-sync from=guest 1-3' : '/sync quiet=false from=' + (mode === 'no match' ? 'Missing' : 'guest') + ' 1-3';
        const start = { invocationId: crypto.randomUUID(), command, commands: [] };
        const ack = async (callback, result) => {
            const args = { invocationId: start.invocationId, callbackId: callback.callbackId, result, revision: callback.revision, scopes: callback.scopes, closures: callback.closures };
            expect((await browserResource(owner, crypto.randomUUID(), 'slash.ack', args)).body.result.acknowledged).toBe(true);
            return finish(owner, { invocationId: start.invocationId }, crypto.randomUUID(), 'slash.poll');
        };
        let state = await finish(owner, start, 'sync-start', 'slash.start');
        if (!group) {
            expect(state).toMatchObject({ kind: 'persona-sync-confirm', text: expect.stringContaining('in the specified range will be attributed to Current.') });
            expect(saved()).toBe(content());
            state = await ack(state, mode === 'malformed' ? 'yes' : mode !== 'cancel');
            if (mode === 'cancel' || mode === 'malformed') {
                expect(state.state).toBe(mode === 'cancel' ? 'done' : 'error'); expect(saved()).toBe(content()); return;
            }
        }
        const avatar = '/thumbnail?type=persona&file=old%20user.png';
        if (mode !== 'retire') {
            expect(state).toMatchObject({ kind: 'persona-sync', length: 4, ids: mode === 'no match' ? [] : [2], name: 'Current', avatar });
            expect(saved()).toBe(content());
            state = await ack(state, mode !== 'refuse');
            if (mode === 'refuse') { expect(state.state).toBe('error'); expect(saved()).toBe(content()); return; }
            expect(state).toMatchObject({ kind: 'persona-synced', chatRevision: crypto.createHash('sha256').update(saved()).digest('hex') });
            state = await ack(state, mode === 'lost' ? 'bad' : state.chatRevision);
        }
        if (mode === 'lost' || mode === 'retire') expect(state).toMatchObject({ state: 'error', requiresReview: true });
        else {
            expect(state).toMatchObject({ state: 'done', result: { pipe: '' } });
            expect((await browserResource(owner, 'sync-observe', 'slash.start', start)).body.result).toEqual(state);
        }
        if (mode !== 'no match') lines[2] = JSON.stringify({ ...old, name: 'Current', force_avatar: avatar });
        expect(saved()).toBe(content());
    }, 20000);
    test.each(['character', 'group', 'keep tools', 'retire', 'refuse', 'lost', 'sender'])('Slash deletion fences a %s selection and never replays a saved step', async mode => {
        const group = mode === 'group' || mode === 'sender', fixture = group ? await selectedGroupChat() : await prepare();
        const keep = JSON.stringify(fixture.rows.at(-1)).replace('{', '{ ');
        const prefix = '\ufeff' + (group ? '' : JSON.stringify(fixture.rows[0]) + '\r\n');
        const tool = { name: 'Tools', mes: 'Action', is_system: true, extra: { tool_invocations: [] } };
        const original = prefix + [keep, JSON.stringify(tool), JSON.stringify({ name: 'Guest', mes: 'Answer' }), JSON.stringify({ name: 'Guest', mes: 'Next' })].join('\r\n') + '\r\n';
        fs.writeFileSync(fixture.file, original);
        const { owner } = await admitted(group ? fixture.selection : target, ['dom', 'network', 'data', ...(mode === 'retire' ? [] : ['live-chat'])]);
        const command = mode === 'sender' ? '/delname Guest' : mode === 'keep tools' ? '/delete toolcalls=false 2' : group ? '/delmode 2' : '/cut 2-3';
        const start = { invocationId: crypto.randomUUID(), command, commands: [] };
        const ack = async (callback, result) => {
            const args = { invocationId: start.invocationId, callbackId: callback.callbackId, result, revision: callback.revision, scopes: callback.scopes, closures: callback.closures };
            expect((await browserResource(owner, crypto.randomUUID(), 'slash.ack', args)).body.result.acknowledged).toBe(true);
            return finish(owner, { invocationId: start.invocationId }, crypto.randomUUID(), 'slash.poll');
        };
        let state = await finish(owner, start, 'cut-start', 'slash.start');
        const saved = () => fs.readFileSync(fixture.file, 'utf8');
        if (mode === 'retire') {
            expect(state).toMatchObject({ state: 'error', requiresReview: true });
        } else {
            expect(saved()).toBe(original);
            const steps = mode === 'sender' ? [[2, 3]] : mode === 'keep tools' ? [[2], [2]] : [[1, 2], [1]];
            let length = 4;
            for (const ids of steps) {
                expect(state).toMatchObject({ kind: 'deletion', length, ids, ...(mode === 'sender' ? { name: 'Guest' } : {}) });
                state = await ack(state, mode !== 'refuse');
                if (mode === 'refuse') { expect(state.state).toBe('error'); expect(saved()).toBe(original); return; }
                length -= ids.length;
                expect(state).toMatchObject({ kind: 'deleted', chatRevision: crypto.createHash('sha256').update(saved()).digest('hex') });
                state = await ack(state, mode === 'lost' ? 'bad' : state.chatRevision);
                if (mode === 'lost') {
                    expect(state).toMatchObject({ state: 'error', requiresReview: true });
                    expect(saved()).toContain('Next'); expect(saved()).not.toContain('Answer'); return;
                }
                if (mode !== 'sender') {
                    expect(state).toMatchObject({ kind: 'event', event: 'message_deleted', args: [length] });
                    state = await ack(state, state.args);
                }
            }
            expect(state).toMatchObject({ state: 'done', result: { pipe: mode === 'sender' ? '' : 'Answer\nNext\n' } });
            expect((await browserResource(owner, 'cut-observe', 'slash.start', start)).body.result).toEqual(state);
        }
        const header = group ? { chat_metadata: { tainted: true } } : { ...fixture.rows[0], chat_metadata: { keep: true, tainted: true } };
        const expected = mode === 'sender' ? prefix : '\ufeff' + JSON.stringify(header) + (group ? '\n' : '\r\n');
        expect(saved()).toBe(expected + keep + '\r\n' + (mode === 'keep tools' || mode === 'sender' ? JSON.stringify(tool) + '\r\n' : ''));
    }, 20000);
    test.each([false, true])('messages.truncate checks the prior count and retires unless live=%s', async live => {
        const { file, rows } = await prepare();
        writeChat(file, [...rows, { name: 'Guest', mes: 'Tail' }]);
        const { owner } = await admitted(target, ['dom', 'network', 'data', ...(live ? ['live-chat'] : [])]);
        const args = { invocationId: crypto.randomUUID(), index: 1, length: 2 };
        expect(await finish(owner, { ...args, invocationId: crypto.randomUUID(), length: 3 }, 'tail-stale', 'messages.truncate')).toMatchObject({ state: 'error' });
        expect(fs.readFileSync(file, 'utf8')).toContain('Tail');
        const state = await finish(owner, args, 'tail-save', 'messages.truncate');
        const bytes = fs.readFileSync(file, 'utf8');
        expect(state).toMatchObject(live ? { state: 'done', result: { index: 1, length: 2, revision: crypto.createHash('sha256').update(bytes).digest('hex') } } : { state: 'done', result: '', requiresReview: true });
        expect(bytes.trim().split('\n').map(JSON.parse)).toEqual([{ ...rows[0], chat_metadata: { keep: true, tainted: true } }, rows[1]]);
    });
    test.each(['character', 'group'])('live Slash swipe callbacks see the saved %s branch exactly once before events', async kind => {
        const group = kind === 'group', fixture = group ? await selectedGroupChat() : await prepare();
        const { owner } = await admitted(group ? fixture.selection : target, ['dom', 'network', 'data', 'live-chat']);
        const original = fixture.rows.at(-1), index = group ? 1 : 2;
        const start = { invocationId: crypto.randomUUID(), command: `/swipeadd switch=true New branch | /swipedel ${index + 1} | /pass finished`, commands: [] };
        const poll = () => finish(owner, { invocationId: start.invocationId }, crypto.randomUUID(), 'slash.poll');
        const ack = async callback => {
            const args = { invocationId: start.invocationId, callbackId: callback.callbackId, result: callback.chatRevision ?? callback.args, revision: callback.revision, scopes: callback.scopes, closures: callback.closures };
            expect((await browserResource(owner, crypto.randomUUID(), 'slash.ack', args)).body.result.acknowledged).toBe(true);
            return poll();
        };
        const added = await finish(owner, start, 'swipe-start', 'slash.start');
        const bytes = fs.readFileSync(fixture.file);
        expect(added).toMatchObject({ state: 'callback', kind: 'swipe', index: 0, selected: true, deleted: false, chatRevision: crypto.createHash('sha256').update(bytes).digest('hex'), message: { mes: 'New branch', swipe_id: index, extra: { api: 'manual' } } });
        expect(bytes.toString().split('\n').map(JSON.parse)).toEqual([...fixture.rows.slice(0, -1), added.message]);
        expect(await poll()).toEqual(added);
        const switched = await ack(added);
        expect(switched).toMatchObject({ kind: 'event', event: 'message_swiped', args: [0] });
        const removed = await ack(switched);
        expect(removed).toMatchObject({ kind: 'swipe', index: 0, selected: true, deleted: true, message: { swipe_id: index - 1, swipes: original.swipes ?? [original.mes] } });
        const deleted = await ack(removed);
        expect(deleted).toMatchObject({ kind: 'event', event: 'message_swipe_deleted', args: [{ messageId: 0, swipeId: index, newSwipeId: index - 1 }] });
        const restored = await ack(deleted);
        expect(restored).toMatchObject({ event: 'message_swiped', args: [0] });
        const done = await ack(restored);
        expect(done).toMatchObject({ state: 'done', result: { pipe: 'finished' } });
        const final = fs.readFileSync(fixture.file, 'utf8');
        expect(final.split('\n').map(JSON.parse)).toEqual([group ? { chat_metadata: { tainted: true } } : { ...fixture.rows[0], chat_metadata: { keep: true, tainted: true } }, removed.message]);
        expect((await browserResource(owner, 'swipe-observe', 'slash.start', start)).body.result).toEqual(done);
        expect(fs.readFileSync(fixture.file, 'utf8')).toBe(final);
    }, 20000);
    test.each(['character', 'group'])('chat reload reads the latest approved %s rows and refuses external changes', async kind => {
        const fixture = kind === 'character' ? await prepare() : await selectedGroupChat();
        const { owner } = await admitted(fixture.selection ?? target, ['dom', 'network', 'data', 'live-chat']);
        const snapshot = () => browserResource(owner, crypto.randomUUID(), 'chat.snapshot');
        expect((await snapshot()).body.result.chat).toEqual([fixture.rows.at(-1)]);
        const saved = await finish(owner, { invocationId: crypto.randomUUID(), text: 'Reload me' }, 'reload-live', 'messages.system');
        expect((await snapshot()).body.result.chat).toEqual([fixture.rows.at(-1), saved.result.message]);
        writeChat(fixture.file, [...fixture.rows, { name: 'Other', mes: 'Unapproved' }]);
        const stale = await snapshot();
        expect(stale.status).toBe(409);
        expect(JSON.stringify(stale.body)).not.toContain('Unapproved');
    });
    test('approved display mode changes use snapshot revisions and persist all native modes', async () => {
        await prepare();
        const { owner } = await admitted(target, ['dom', 'network', 'data']);
        const settings = readSettings(directories);
        const snapshot = () => browserResource(owner, crypto.randomUUID(), 'display.snapshot');
        const initial = await snapshot();
        expect(initial.status).toBe(200);
        const revision = initial.body.result.powerUser.chatDisplayRevision;
        expect(initial.body.result.powerUser.chatDisplay).toBe(0);
        const set = (mode, expectedRevision, requestId = crypto.randomUUID()) => browserResource(owner, requestId, 'display.mode.set', { mode, expectedRevision });
        const bubble = await set(1, revision);
        expect(bubble.status).toBe(200);
        expect(bubble.body.result).toMatchObject({ mode: 1, revision: expect.stringMatching(/^[a-f0-9]{64}$/) });
        expect((await snapshot()).body.result.powerUser.chatDisplay).toBe(1);
        expect(readSettings(directories).power_user).not.toHaveProperty('click_to_edit');
        expect((await set(2, revision)).body).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(readSettings(directories).power_user.chat_display).toBe(1);
        const single = await set(2, bubble.body.result.revision, 'single-mode');
        expect(single.status).toBe(200);
        expect(readSettings(directories).power_user.chat_display).toBe(2);
        const flat = await set(0, single.body.result.revision);
        expect(flat.status).toBe(200);
        expect((await snapshot()).body.result.powerUser.chatDisplay).toBe(0);
        expect((await set(2, bubble.body.result.revision, 'single-mode')).body).toEqual(single.body);
        expect(readSettings(directories)).toEqual({ ...settings, power_user: { ...settings.power_user, click_to_edit: false } });
        expect((await set(3, flat.body.result.revision)).status).toBe(400);
    });
    test.each([
        [0, 2, undefined, false], [2, 1, undefined, true], [2, 0, false, false], [1, 2, true, true],
    ])('layout %i → %i preserves click editing (stored: %p) across macro refresh', async (from, mode, stored, effective) => {
        const { settings } = await prepare();
        settings.power_user.chat_display = from;
        if (stored !== undefined) settings.power_user.click_to_edit = stored;
        writeSettings(directories, settings);
        const { owner } = await admitted(target);
        const before = readSettings(directories);
        const clickEditing = async () => (await browserResource(owner, crypto.randomUUID(), 'macro.snapshot')).body.result.context.powerUser.click_to_edit;
        const set = (value, expectedRevision) => browserResource(owner, crypto.randomUUID(), 'display.mode.set', { mode: value, expectedRevision });
        const revision = (await browserResource(owner, 'layout', 'display.snapshot')).body.result.powerUser.chatDisplayRevision;
        expect(await clickEditing()).toBe(effective);
        expect((await set(from, revision)).body.result).toEqual({ mode: from, revision });
        expect((await set(mode, '0'.repeat(64))).body.error.code).toBe('conflict');
        expect(readSettings(directories)).toEqual(before);
        expect((await set(mode, revision)).body.result.mode).toBe(mode);
        expect(await clickEditing()).toBe(effective);
        expect(readSettings(directories)).toEqual({ ...before, power_user: { ...before.power_user, chat_display: mode, click_to_edit: effective } });
    });
    test.each(['review', 'stale', 'wrong revision'])('Slash swipe blocks continuation after %s without replaying a saved branch', async mode => {
        const fixture = await prepare(), { owner } = await admitted(target, ['dom', 'network', 'data', ...(mode === 'review' ? [] : ['live-chat'])]);
        const start = { invocationId: crypto.randomUUID(), commands: [], command: '/addswipe Saved | /addswipe Forbidden' };
        let result = await finish(owner, start, 'swipe-invalid', 'slash.start');
        const rows = fs.readFileSync(fixture.file, 'utf8').split('\n').map(JSON.parse);
        expect(rows.at(-1).swipes).toEqual([...fixture.rows[1].swipes, 'Saved']);
        if (mode !== 'review') {
            expect(result).toMatchObject({ kind: 'swipe', selected: false });
            if (mode === 'stale') { rows[1].mes = 'Newer edit'; writeChat(fixture.file, rows); }
            const args = { invocationId: start.invocationId, callbackId: result.callbackId, result: mode === 'stale' ? result.chatRevision : 'bad', revision: result.revision, scopes: result.scopes, closures: result.closures };
            const ack = await browserResource(owner, 'swipe-invalid-ack', 'slash.ack', args);
            if (ack.status === 409) expect(mode).toBe('stale');
            else result = await finish(owner, { invocationId: start.invocationId }, 'swipe-invalid-final', 'slash.poll');
        }
        if (result.state !== 'callback') expect(result).toMatchObject({ state: 'error', requiresReview: true });
        else expect(mode).toBe('stale');
        expect(fs.readFileSync(fixture.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(rows);
    });
    test.each(['character', 'group'])('live generic system returns preserve %s headers, do not taint metadata or replay on observation', async kind => {
        const group = kind === 'group', fixture = group ? await selectedGroupChat() : await prepare();
        const { owner } = await admitted(group ? fixture.selection : target, ['dom', 'network', 'data', 'live-chat']);
        const invocation = { invocationId: crypto.randomUUID(), text: '<b>Literal {{setglobalvar::never::yes}}</b>' };
        const result = await finish(owner, invocation, 'system-live', 'messages.system');
        const bytes = fs.readFileSync(fixture.file);
        expect(result).toMatchObject({ state: 'done', result: { revision: crypto.createHash('sha256').update(bytes).digest('hex'),
            previousLength: fixture.rows.length - (group ? 0 : 1), message: { name: 'SillyTavern System', mes: invocation.text, is_system: true, extra: { type: 'generic', swipeable: false } } } });
        expect(result.requiresReview).not.toBe(true);
        expect(bytes.toString().trim().split('\n').map(JSON.parse)).toEqual([...fixture.rows, result.result.message]);
        expect((await browserResource(owner, 'system-live-observe', 'messages.system', invocation)).body.result).toEqual(result);
        expect((await browserResource(owner, 'system-live-continue', 'macro.snapshot')).status).toBe(200);
        expect(fs.readFileSync(fixture.file)).toEqual(bytes);
    });
    test('system messages reject unrecognized types and empty help before any write', async () => {
        const fixture = await prepare(), { owner } = await admitted(target);
        const before = fs.readFileSync(fixture.file);
        for (const [topic, text] of [['narrator', 'x'], ['constructor', 'x'], [null, 'x'], ['macros', '']]) {
            const result = await browserResource(owner, 'topic-' + String(topic), 'messages.system', { invocationId: crypto.randomUUID(), text, topic });
            expect(result.status).toBe(400);
        }
        expect(fs.readFileSync(fixture.file)).toEqual(before);
    });
    test('publishes source generic output once and retires the reviewed transcript owner', async () => {
        const fixture = await prepare(), { owner } = await admitted(target), settings = readSettings(directories);
        const invocation = { invocationId: crypto.randomUUID(), text: '<h3>Literal {{setglobalvar::never::yes}}</h3>' };
        const result = await finish(owner, invocation, 'system-write', 'messages.system');
        expect(result).toMatchObject({ state: 'done', result: '', requiresReview: true });
        const rows = fs.readFileSync(fixture.file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(rows).toEqual([...fixture.rows, { name: 'SillyTavern System', force_avatar: 'img/five.png', is_user: false, is_system: true,
            send_date: expect.any(String), mes: invocation.text, extra: { swipeable: false, type: 'generic' } }]);
        expect(readSettings(directories)).toEqual(settings);
        expect((await browserResource(owner, 'system-observe', 'slash.poll', { invocationId: invocation.invocationId })).body.result).toEqual(result);
        expect((await browserResource(owner, 'system-repeat', 'messages.system', invocation)).status).toBe(409);
        expect((await browserResource(owner, 'system-after', 'macro.snapshot')).status).toBe(409);
        expect(fs.readFileSync(fixture.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(rows);
    });
    test('requires explicit account-data approval before system message admission', async () => {
        const fixture = await prepare(), { owner } = await admitted(target, ['dom', 'network']);
        const before = fs.readFileSync(fixture.file);
        expect((await browserResource(owner, 'system-denied', 'messages.system', { invocationId: crypto.randomUUID(), text: 'Forbidden' })).status).toBe(403);
        expect(fs.readFileSync(fixture.file)).toEqual(before);
    });
    test.each(['user', 'assistant', 'selected-avatar', 'narrator', 'comment', 'cancel-before-render', 'cancel-after-render'])('live manual %s retains one saved row through both callback boundaries', async mode => {
        const fixture = await prepare(), { owner } = await admitted(target, ['dom', 'network', 'data', 'live-chat']);
        const assistant = mode === 'assistant' || mode === 'selected-avatar', index = assistant ? 0 : 1;
        const type = mode === 'narrator' || mode === 'comment' ? mode : assistant ? 'assistant' : 'user';
        const operation = `messages.${type}`;
        const options = assistant ? { name: 'Guest', at: '-1', ...(mode === 'selected-avatar' ? { avatar: 'Reasoner' } : {}) } : {};
        const invocationId = crypto.randomUUID(), invocation = { invocationId, text: 'Live message', options };
        const saved = await finish(owner, invocation, 'manual-write', operation);
        const transcript = fs.readFileSync(fixture.file), rows = transcript.toString().trim().split('\n').map(JSON.parse);
        const message = rows[index + 1], args = assistant ? [index, 'command'] : [index];
        expect(message).toMatchObject({ is_user: type === 'user', mes: 'Live message' });
        if (type === 'comment' || type === 'narrator') expect(message.extra.type).toBe(type);
        if (mode === 'selected-avatar') {
            expect(message).not.toHaveProperty('force_avatar');
            expect(message).not.toHaveProperty('original_avatar');
        }
        expect(rows[assistant ? 2 : 1]).toEqual(fixture.rows[1]);
        expect(rows[0].chat_metadata.tainted).toBe(true);
        const revision = crypto.createHash('sha256').update(transcript).digest('hex');
        expect(saved).toMatchObject({ state: 'callback', event: assistant ? 'message_received' : 'message_sent', args, manualMessage: { previousLength: 1, redraw: assistant, revision, message } });
        expect(saved).not.toHaveProperty('afterPublication');
        const poll = () => finish(owner, { invocationId }, crypto.randomUUID(), 'slash.poll');
        const ack = callback => browserResource(owner, crypto.randomUUID(), 'slash.ack', { invocationId, callbackId: callback.callbackId, result: callback.args, revision: callback.revision, scopes: callback.scopes, closures: callback.closures });
        expect(await poll()).toEqual(saved);
        if (mode !== 'cancel-before-render') {
            expect((await ack(saved)).body.result.acknowledged).toBe(true);
            const render = await poll();
            expect(render).toMatchObject({ state: 'callback', event: assistant ? 'character_message_rendered' : 'user_message_rendered', args, manualRevision: revision });
            expect(render.callbackId).not.toBe(saved.callbackId);
            if (mode !== 'cancel-after-render') {
                expect((await ack(render)).body.result.acknowledged).toBe(true);
                const done = await poll();
                expect(done).toMatchObject({ state: 'done', result: message });
                expect(done.requiresReview).not.toBe(true);
                expect((await browserResource(owner, 'manual-repeat', operation, invocation)).body.result).toEqual(done);
                expect((await browserResource(owner, 'manual-current', 'macro.snapshot')).status).toBe(200);
            }
        }
        if (mode.startsWith('cancel-')) {
            expect((await browserResource(owner, 'manual-cancel', 'slash.cancel', { invocationId })).body.result.stopped).toBe(true);
            expect(await poll()).toMatchObject({ state: 'error', requiresReview: true });
            expect((await browserResource(owner, 'manual-repeat', operation, invocation)).status).toBe(409);
        }
        expect(fs.readFileSync(fixture.file)).toEqual(transcript);
    }, 20000);
    test('publishes narrator macros and metadata through its saved-index event, then retires without a rendered callback', async () => {
        const fixture = await prepare(), { owner } = await admitted(target), settings = readSettings(directories);
        const invocation = { invocationId: crypto.randomUUID(), text: '{{setvar::narrator_local::kept}}{{setglobalvar::narrator_global::kept}}Narration', options: { name: 'HTTP narrator', at: '0', compact: 'true' } };
        const callback = await finish(owner, invocation, 'narrator-write', 'messages.narrator');
        expect(callback).toMatchObject({ state: 'callback', kind: 'event', event: 'message_sent', args: [0] });
        const rows = fs.readFileSync(fixture.file, 'utf8').trim().split('\n').map(JSON.parse), saved = rows[1];
        expect(saved).toMatchObject({ name: 'HTTP narrator', is_user: false, is_system: '', mes: 'Narration', force_avatar: 'img/five.png',
            extra: { type: 'narrator', bias: null, isSmallSys: true, api: 'manual', model: 'slash command', gen_id: expect.any(Number) } });
        expect(rows).toEqual([{ ...fixture.rows[0], chat_metadata: { ...fixture.rows[0].chat_metadata, variables: { narrator_local: 'kept' }, tainted: true } }, saved, fixture.rows[1]]);
        expect(readSettings(directories)).toEqual({ ...settings, power_user: { ...settings.power_user, experimental_macro_engine: true }, extension_settings: { ...settings.extension_settings,
            variables: { ...settings.extension_settings.variables, global: { ...settings.extension_settings.variables?.global, narrator_global: 'kept' } } } });
        expect((await browserResource(owner, 'narrator-ack', 'slash.ack', { invocationId: invocation.invocationId, callbackId: callback.callbackId,
            result: callback.args, revision: callback.revision, scopes: callback.scopes, closures: callback.closures })).status).toBe(200);
        const done = await finish(owner, { invocationId: invocation.invocationId }, 'narrator-finish', 'slash.poll');
        expect(done).toMatchObject({ state: 'done', result: saved, requiresReview: true });
        expect((await browserResource(owner, 'narrator-observe', 'slash.poll', { invocationId: invocation.invocationId })).body.result).toEqual(done);
        expect((await browserResource(owner, 'narrator-repeat', 'messages.narrator', invocation)).status).toBe(409);
        expect((await browserResource(owner, 'narrator-after', 'macro.snapshot')).status).toBe(409);
        expect(fs.readFileSync(fixture.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(rows);
        expect(JSON.stringify(done)).not.toContain(privateKey);
    });
    test('requires data approval for narrator persistence without borrowing generation authority', async () => {
        const fixture = await prepare(), { owner } = await admitted(target, ['dom', 'network']);
        const before = fs.readFileSync(fixture.file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        expect((await browserResource(owner, 'narrator-denied', 'messages.narrator', { invocationId: crypto.randomUUID(), text: '{{setglobalvar::never::yes}}Forbidden', options: {} })).status).toBe(403);
        expect((await browserResource(owner, 'comment-denied', 'messages.comment', { invocationId: crypto.randomUUID(), text: 'Forbidden', options: {} })).status).toBe(403);
        for (const role of ['user', 'assistant']) expect((await browserResource(owner, `${role}-denied`, `messages.${role}`, { invocationId: crypto.randomUUID(), text: 'Forbidden', options: {} })).status).toBe(403);
        expect((await browserResource(owner, 'name-denied', 'messages.narrator-name', { invocationId: crypto.randomUUID(), name: 'Forbidden' })).status).toBe(403);
        expect(fs.readFileSync(fixture.file)).toEqual(before);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });
    test.each(['messages.comment', 'messages.user', 'messages.assistant', 'messages.narrator-name'])('rejects %s after transcript drift before admission', async operation => {
        const fixture = await prepare(), { owner } = await admitted(target);
        fixture.rows[1].mes = 'Newer edit'; writeChat(fixture.file, fixture.rows);
        const before = fs.readFileSync(fixture.file);
        const args = operation === 'messages.narrator-name' ? { name: 'Stale' } : { text: 'Stale', options: {} };
        expect((await browserResource(owner, 'stale-write', operation, { invocationId: crypto.randomUUID(), ...args })).status).toBe(409);
        expect(fs.readFileSync(fixture.file)).toEqual(before);
    });
    test('live reroll-pick preserves siblings and observing a duplicate cannot increment the seed twice', async () => {
        const fixture = await prepare(), { owner } = await admitted(target, ['dom', 'network', 'data', 'live-chat']);
        const operation = 'messages.reroll-pick';
        const update = async (input, seed) => {
            const invocation = { invocationId: crypto.randomUUID(), input };
            const done = await finish(owner, invocation, crypto.randomUUID(), operation);
            const bytes = fs.readFileSync(fixture.file);
            expect(done).toMatchObject({ state: 'done', result: { seed, revision: crypto.createHash('sha256').update(bytes).digest('hex') } });
            expect(done.requiresReview).not.toBe(true);
            fixture.rows[0].chat_metadata.pick_reroll_seed = seed;
            expect(bytes.toString().trim().split('\n').map(JSON.parse)).toEqual(fixture.rows);
            return { invocation, done, bytes };
        };
        const first = await update('', 1);
        await update('8tail', 8);
        const last = await update('invalid', 9);
        expect((await browserResource(owner, 'pick-observe', operation, first.invocation)).body.result).toEqual(first.done);
        expect(fs.readFileSync(fixture.file)).toEqual(last.bytes);
    });
    test.each(['no-data', 'active', 'unknown'])('reroll-pick denies %s without modifying the conversation', async mode => {
        const fixture = await prepare(), before = fs.readFileSync(fixture.file);
        const { owner } = await admitted(target, mode === 'no-data' ? ['dom', 'network'] : ['dom', 'network', 'data', 'live-chat']);
        const invocation = { invocationId: crypto.randomUUID(), input: '' };
        if (mode === 'no-data') {
            expect((await browserResource(owner, 'pick-denied', 'messages.reroll-pick', invocation)).status).toBe(403);
        } else {
            const { record } = createGeneration({ handle: session.handle, ...target, clientRequestId: 'pick-fence', type: 'normal', directories });
            if (mode === 'unknown') fail(record, 'unknown', 'Unresolved provider result');
            expect(await finish(owner, invocation, 'pick-fenced', 'messages.reroll-pick')).toMatchObject({ state: 'error', error: { code: 'conflict', retryable: false } });
        }
        expect(fs.readFileSync(fixture.file)).toEqual(before);
    });
    test('live narrator name changes only future metadata and observing the old receipt cannot undo reset', async () => {
        const fixture = await prepare(), { owner } = await admitted(target, ['dom', 'network', 'data', 'live-chat']);
        const operation = 'messages.narrator-name';
        const update = async name => {
            const invocation = { invocationId: crypto.randomUUID(), name };
            const done = await finish(owner, invocation, crypto.randomUUID(), operation);
            const bytes = fs.readFileSync(fixture.file);
            const effectiveName = name || 'System';
            expect(done).toMatchObject({ state: 'done', result: { name: effectiveName, revision: crypto.createHash('sha256').update(bytes).digest('hex') } });
            expect(done.requiresReview).not.toBe(true);
            fixture.rows[0].chat_metadata.narrator_name = effectiveName;
            expect(bytes.toString().trim().split('\n').map(JSON.parse)).toEqual(fixture.rows);
            return { invocation, done, bytes };
        };
        const first = await update('Voice'), reset = await update('');
        expect((await browserResource(owner, 'name-observe', operation, first.invocation)).body.result).toEqual(first.done);
        expect(fs.readFileSync(fixture.file)).toEqual(reset.bytes);
    });
    test('persists only future narrator metadata and retains the retired HTTP receipt', async () => {
        const fixture = await prepare(), { owner } = await admitted(target), invocation = { invocationId: crypto.randomUUID(), name: 'Voice' };
        const done = await finish(owner, invocation, 'name-write', 'messages.narrator-name');
        expect(done).toMatchObject({ state: 'done', result: '', requiresReview: true });
        expect((await browserResource(owner, 'name-observe', 'slash.poll', { invocationId: invocation.invocationId })).body.result).toEqual(done);
        expect((await browserResource(owner, 'name-repeat', 'messages.narrator-name', invocation)).status).toBe(409);
        fixture.rows[0].chat_metadata.narrator_name = 'Voice';
        expect(fs.readFileSync(fixture.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual(fixture.rows);
    });
    test.each(['accepted', 'unknown'])('fences narrator macros and row publication behind %s generation admission', async status => {
        const fixture = await prepare(), { owner } = await admitted(target), before = fs.readFileSync(fixture.file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const { record } = createGeneration({ handle: session.handle, ...target, clientRequestId: 'narrator-generation', type: 'normal', directories });
        if (status === 'unknown') fail(record, 'unknown', 'Unresolved provider result');
        const invocation = { invocationId: crypto.randomUUID(), text: '{{setglobalvar::never::yes}}{{setvar::never::yes}}Forbidden', options: {} };
        const result = await finish(owner, invocation, 'narrator-fenced', 'messages.narrator');
        expect(result).toMatchObject({ state: 'error', error: { code: 'conflict', retryable: false } });
        expect(fs.readFileSync(fixture.file)).toEqual(before);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });
    test('live reasoning verifies the exact raw row, preserves other bytes and advances the approved plan', async () => {
        const { file, rows } = await prepare();
        const prefix = JSON.stringify(rows[0]) + '\r\n';
        const suffix = '\r\n' + JSON.stringify({ name: 'Sibling', mes: 'Untouched', extra: { opaque: true } }) + '\r\n';
        fs.writeFileSync(file, prefix + JSON.stringify(rows[1]) + suffix);
        const { owner } = await admitted(target, ['dom', 'network', 'data', 'live-chat']);
        for (const value of ['Edited thought', '']) {
            const input = { invocationId: crypto.randomUUID(), action: 'set', at: '0', value };
            const result = await finish(owner, input, value ? 'live-set' : 'live-clear');
            expect(result).toMatchObject({ state: 'done', result: { index: 0, value, revision: expect.stringMatching(/^[0-9a-f]{64}$/) } });
            expect(result.requiresReview).toBeUndefined();
            expect(fs.readFileSync(file, 'utf8')).toBe(prefix + JSON.stringify({ ...rows[1], extra: { ...rows[1].extra, reasoning: value, reasoning_type: 'manual' } }) + suffix);
            expect(await finish(owner, input, value ? 'observe-set' : 'observe-clear')).toEqual(result);
        }
        expect(await finish(owner, { invocationId: crypto.randomUUID(), action: 'template', name: 'HTTP reasoning' }, 'live-template')).toMatchObject({ state: 'done', requiresReview: true });
    });
    test.each(['set', 'template'])('publishes %s once, preserves opaque/private state and fences all later writes until review', async action => {
        const fixture = await prepare(), { owner } = await admitted(target);
        const beforeMutation = readSettings(directories);
        const invocation = { invocationId: crypto.randomUUID(), action, ...(action === 'set' ? { at: '0', value: 'Saved HTTP thought' } : { name: 'HTTP reasoning' }) };
        const result = await finish(owner, invocation, 'reasoning-write');
        expect(result).toMatchObject({ state: 'done', result: action === 'set' ? 'Saved HTTP thought' : 'HTTP reasoning', requiresReview: true });
        expect(JSON.stringify(result)).not.toContain(privateKey);
        const rows = fs.readFileSync(fixture.file, 'utf8').trim().split('\n').map(JSON.parse);
        const settings = readSettings(directories);
        if (action === 'set') {
            const expected = structuredClone(fixture.rows);
            expected[1].extra.reasoning = 'Saved HTTP thought';
            expected[1].extra.reasoning_type = 'manual';
            expect(rows).toEqual(expected);
            expect(settings).toEqual(beforeMutation);
        } else {
            expect(rows).toEqual(fixture.rows);
            expect(settings).toEqual({ ...beforeMutation, power_user: { ...beforeMutation.power_user,
                reasoning: { ...beforeMutation.power_user.reasoning, name: 'HTTP reasoning', prefix: '<reason>', suffix: '</reason>', separator: '\n\n' } } });
        }
        const beforeSettings = fs.readFileSync(path.join(root, 'settings.json')), beforeChat = fs.readFileSync(fixture.file);
        const observation = await browserResource(owner, 'reasoning-observe', 'slash.poll', { invocationId: invocation.invocationId });
        expect(observation.status).toBe(200); expect(observation.body.result).toEqual(result);
        expect((await browserResource(owner, 'reasoning-after', 'macro.snapshot')).status).toBe(409);
        expect((await browserResource(owner, 'reasoning-new-write', 'reasoning.mutate', { ...invocation, invocationId: crypto.randomUUID() })).status).toBe(409);
        expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(beforeSettings);
        expect(fs.readFileSync(fixture.file)).toEqual(beforeChat);
    });
    test('keeps missing rows/templates and empty-name queries observational without retiring the realm', async () => {
        const fixture = await prepare(), { owner } = await admitted(target);
        const beforeChat = fs.readFileSync(fixture.file), beforeSettings = fs.readFileSync(path.join(root, 'settings.json'));
        for (const input of [{ action: 'set', at: '99', value: 'Must not appear' },
            { action: 'template', name: 'NoSuchReasoningTemplate472' }, { action: 'template', name: '' }]) {
            const invocation = { invocationId: crypto.randomUUID(), ...input };
            const result = await finish(owner, invocation, 'reasoning-noop-' + invocation.invocationId);
            expect(result).toMatchObject({ state: 'done', result: input.name === '' ? 'Before template' : '' });
            expect(result.requiresReview).not.toBe(true);
            const duplicate = await browserResource(owner, 'reasoning-noop-again', 'reasoning.mutate', invocation);
            expect(duplicate.status).toBe(200); expect(duplicate.body.result).toEqual(result);
        }
        expect((await browserResource(owner, 'reasoning-still-approved', 'macro.snapshot')).status).toBe(200);
        expect(fs.readFileSync(fixture.file)).toEqual(beforeChat);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(beforeSettings);
    });
    test.each(['set', 'template'])('requires data approval before %s admission', async action => {
        const fixture = await prepare(), { owner } = await admitted(target, ['dom', 'network']);
        const beforeChat = fs.readFileSync(fixture.file), beforeSettings = fs.readFileSync(path.join(root, 'settings.json'));
        const result = await browserResource(owner, 'reasoning-no-data', 'reasoning.mutate', { invocationId: crypto.randomUUID(), action,
            ...(action === 'set' ? { value: 'Must not publish' } : { name: 'HTTP reasoning' }) });
        expect(result.status).toBe(403);
        expect(fs.readFileSync(fixture.file)).toEqual(beforeChat);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(beforeSettings);
    });
    test.each(['enable', 'disable', 'up', 'down', 'add', 'remove'])('managed member %s publishes once through HTTP and retires the reviewed group owner', async action => {
        const fixture = await selectedGroupChat();
        if (action === 'add') await saveCharacter(session, { characterId: 'Member-2', card: { name: 'Member-2' } });
        const { owner, plan } = await admitted(fixture.selection);
        const transcript = fs.readFileSync(fixture.file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const invocation = { invocationId: crypto.randomUUID(), action, member: action === 'add' ? 'Member-2.png' : action === 'enable' || action === 'up' ? 'Member-1' : '0tail' };
        let result = await finish(owner, invocation, 'member-write', 'groups.member');
        if (action !== 'add') {
            expect(result).toMatchObject({ state: 'callback', kind: 'event', event: 'group_updated', args: [], afterPublication: true });
            // Keep the saved callback pending across the background plan lease.
            await new Promise(resolve => setTimeout(resolve, 1200));
            expect((await browserResource(owner, 'member-ack', 'slash.ack', {
                invocationId: invocation.invocationId, callbackId: result.callbackId, result: result.args,
                revision: result.revision, scopes: result.scopes, closures: result.closures,
            })).status).toBe(200);
            result = await finish(owner, { invocationId: invocation.invocationId }, 'member-finish', 'slash.poll');
        }
        expect(result).toMatchObject({ state: 'done', result: action === 'add' ? 'Member-2' : '', requiresReview: true });
        expect(JSON.stringify(result)).not.toContain(privateKey);
        const saved = JSON.parse(fs.readFileSync(fixture.groupFile, 'utf8'));
        expect(saved).toMatchObject({ ...fixture.group,
            members: action === 'add' ? [...fixture.group.members, 'Member-2.png'] : action === 'remove' ? fixture.group.members.slice(1)
                : action === 'up' || action === 'down' ? [...fixture.group.members].reverse() : fixture.group.members,
            disabled_members: action === 'enable' ? [] : action === 'disable' ? ['Member-1.png', 'Member-0.png'] : fixture.group.disabled_members,
        });
        const committed = fs.readFileSync(fixture.groupFile);
        expect((await browserResource(owner, 'member-observe', 'slash.poll', { invocationId: invocation.invocationId })).body.result).toEqual(result);
        expect((await browserResource(owner, 'member-repeat', 'groups.member', invocation)).status).toBe(409);
        expect((await browserResource(owner, 'member-after', 'macro.snapshot')).status).toBe(409);
        expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
        expect(fs.readFileSync(fixture.groupFile)).toEqual(committed);
        expect(fs.readFileSync(fixture.file)).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
        expect((await inspected(fixture.selection)).planDigest).not.toBe(plan.planDigest);
    });
    test.each([
        ['up', [0, 1, 2, 1], [1, 0, 2, 1]],
        ['down', [0, 1, 2, 1], [0, 2, 1, 1]],
        ['up', [1, 0, 2, 1], [1, 0, 2, 1]],
    ])('managed member %s moves the first avatar occurrence selected through a later duplicate in %j', async (action, indexes, expected) => {
        const fixture = await selectedGroupChat({ memberCount: 3 });
        fixture.group.members = indexes.map(index => `Member-${index}.png`);
        fs.writeFileSync(fixture.groupFile, JSON.stringify(fixture.group));
        const { owner } = await admitted(fixture.selection);
        const before = fs.readFileSync(fixture.groupFile), transcript = fs.readFileSync(fixture.file);
        const invocation = { invocationId: crypto.randomUUID(), action, member: '3tail' };
        let result = await finish(owner, invocation, 'duplicate-member-write', 'groups.member');
        const changed = indexes.some((index, position) => index !== expected[position]);
        {
            expect(result).toMatchObject({ state: 'callback', kind: 'event', event: 'group_updated', args: [] });
            expect(result.afterPublication === true).toBe(changed);
            const acknowledged = await browserResource(owner, 'duplicate-member-ack', 'slash.ack', {
                invocationId: invocation.invocationId, callbackId: result.callbackId, result: result.args,
                revision: result.revision, scopes: result.scopes, closures: result.closures,
            });
            expect(acknowledged.status).toBe(200);
            result = await finish(owner, { invocationId: invocation.invocationId }, 'duplicate-member-finish', 'slash.poll');
        }
        expect(result).toMatchObject({ state: 'done', result: '' });
        expect(result.requiresReview === true).toBe(changed);
        expect(JSON.parse(fs.readFileSync(fixture.groupFile, 'utf8'))).toMatchObject({ ...fixture.group, members: expected.map(index => `Member-${index}.png`) });
        const committed = fs.readFileSync(fixture.groupFile);
        if (!changed) expect(committed).toEqual(before);
        expect((await browserResource(owner, 'duplicate-member-observe', 'slash.poll', { invocationId: invocation.invocationId })).body.result).toEqual(result);
        expect((await browserResource(owner, 'duplicate-member-after', 'macro.snapshot')).status).toBe(changed ? 409 : 200);
        expect(fs.readFileSync(fixture.groupFile)).toEqual(committed);
        expect(fs.readFileSync(fixture.file)).toEqual(transcript);
    });
    test('live group reroll-pick adds a metadata header without changing message indexes or membership', async () => {
        const fixture = await selectedGroupChat();
        const descriptor = fs.readFileSync(fixture.groupFile);
        const { owner } = await admitted(fixture.selection, ['dom', 'network', 'data', 'live-chat']);
        const done = await finish(owner, { invocationId: crypto.randomUUID(), input: '0' }, 'group-pick', 'messages.reroll-pick');
        expect(done).toMatchObject({ state: 'done', result: { seed: 0 } });
        expect(fs.readFileSync(fixture.file, 'utf8').trim().split('\n').map(JSON.parse)).toEqual([{ chat_metadata: { pick_reroll_seed: 0 } }, ...fixture.rows]);
        expect(fs.readFileSync(fixture.groupFile)).toEqual(descriptor);
    });
    test('managed member mutations require explicit account-data approval', async () => {
        const fixture = await selectedGroupChat(), { owner } = await admitted(fixture.selection, ['dom', 'network']);
        const descriptor = fs.readFileSync(fixture.groupFile), transcript = fs.readFileSync(fixture.file);
        for (const action of ['enable', 'disable', 'up', 'down', 'add', 'remove']) {
            expect((await browserResource(owner, 'member-denied-' + action, 'groups.member', { invocationId: crypto.randomUUID(), action, member: '0' })).status).toBe(403);
        }
        expect(fs.readFileSync(fixture.groupFile)).toEqual(descriptor);
        expect(fs.readFileSync(fixture.file)).toEqual(transcript);
    });
    test.each(['add', 'remove'])('managed tag %s needs data but no generation or files approval and retires on a real assignment write', async action => {
        const fixture = await selectedGroupChat();
        writeSettings(directories, { ...readSettings(directories), tags: [{ id: 'http-tag', name: 'HTTP tag', opaque: { keep: true } }], tag_map: { [fixture.selection.groupId]: action === 'remove' ? ['http-tag'] : [] } });
        const { owner } = await admitted(fixture.selection, ['dom', 'network', 'data']);
        const settings = readSettings(directories);
        const transcript = fs.readFileSync(fixture.file);
        const invocation = { invocationId: crypto.randomUUID(), action, tagName: 'HTTP tag' };
        const done = await finish(owner, invocation, 'tag-write', 'tags.mutate');
        expect(done).toMatchObject({ state: 'done', result: 'true', requiresReview: true });
        expect(readSettings(directories)).toEqual({ ...settings, tag_map: { [fixture.selection.groupId]: action === 'add' ? ['http-tag'] : [] } });
        expect((await browserResource(owner, 'tag-observe', 'slash.poll', { invocationId: invocation.invocationId })).body.result).toEqual(done);
        expect((await browserResource(owner, 'tag-after', 'macro.snapshot')).status).toBe(409);
        expect(fs.readFileSync(fixture.file)).toEqual(transcript);
    });
    test('tag false no-op stays approved and denied data never admits a mutation', async () => {
        const fixture = await selectedGroupChat();
        writeSettings(directories, { ...readSettings(directories), tags: [{ id: 'tag', name: 'Tag' }], tag_map: { [fixture.selection.groupId]: ['tag'] } });
        const { owner } = await admitted(fixture.selection, ['dom', 'network', 'data']);
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        const invocation = { invocationId: crypto.randomUUID(), action: 'add', tagName: 'Tag' };
        const done = await finish(owner, invocation, 'tag-noop', 'tags.mutate');
        expect(done).toMatchObject({ state: 'done', result: 'false' });
        expect(done.requiresReview).toBeUndefined();
        expect((await browserResource(owner, 'tag-noop-repeat', 'tags.mutate', invocation)).body.result).toEqual(done);
        expect((await browserResource(owner, 'tag-still-approved', 'macro.snapshot')).status).toBe(200);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true });
        const denied = (await admitted(fixture.selection, ['dom', 'network'])).owner;
        expect((await browserResource(denied, 'tag-denied', 'tags.mutate', { ...invocation, invocationId: crypto.randomUUID() })).status).toBe(403);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });
    test.each([false, true])('two-phase tag import HTTP receipt retires remember-only=%s and remains pollable', async rememberOnly => {
        const fixture = await prepare();
        await saveCharacter(session, { characterId: target.characterId, create: false, expectedRevision: readCharacterSync(session, target.characterId).revision, card: { name: 'Reasoner', tags: ['HTTP imported', 'Other'] } });
        writeSettings(directories, { ...readSettings(directories), tags: [], tag_map: {}, power_user: { tag_import_setting: 1 } });
        const { owner } = await admitted(target, ['dom', 'network', 'data']);
        const before = fs.readFileSync(path.join(root, 'settings.json')), transcript = fs.readFileSync(fixture.file);
        const prepared = await browserResource(owner, 'import-preview', 'tags.import.preview', { name: 'Reasoner', mode: 'ask' });
        expect(prepared.status).toBe(200);
        expect(prepared.body.result).toMatchObject({ mode: 'ask', characterName: 'Reasoner', revision: expect.stringMatching(/^[0-9a-f]{64}$/),
            candidates: [{ kind: 'new', name: 'HTTP imported' }, { kind: 'new', name: 'Other' }] });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        expect((await browserResource(owner, 'import-preview-alive', 'macro.snapshot')).status).toBe(200);
        const invocation = { invocationId: crypto.randomUUID(), name: 'Reasoner', mode: 'ask', revision: prepared.body.result.revision,
            decision: rememberOnly ? { action: 'none', selected: [], remember: true } : { action: 'all', selected: [0], remember: false } };
        const done = await finish(owner, invocation, 'import-commit', 'tags.import');
        expect(done).toMatchObject({ state: 'done', result: rememberOnly ? 'false' : 'true', requiresReview: true });
        expect((await browserResource(owner, 'import-poll', 'slash.poll', { invocationId: invocation.invocationId })).body.result).toEqual(done);
        expect((await browserResource(owner, 'import-after', 'macro.snapshot')).status).toBe(409);
        expect(fs.readFileSync(fixture.file)).toEqual(transcript);
        const settings = readSettings(directories);
        expect(settings.tags.map(tag => tag.name)).toEqual(rememberOnly ? [] : ['HTTP imported']);
        expect(settings.power_user.tag_import_setting).toBe(rememberOnly ? 2 : 1);
    });
    test('tag import bridge requires data for preview/commit and keeps cancelled imports byte-preserving', async () => {
        const fixture = await prepare(), { owner } = await admitted(target, ['dom', 'network', 'data']);
        const before = fs.readFileSync(path.join(root, 'settings.json')), transcript = fs.readFileSync(fixture.file);
        const prepared = await browserResource(owner, 'import-cancel-preview', 'tags.import.preview', { mode: 'ask' });
        expect(prepared.status).toBe(200);
        const invocation = { invocationId: crypto.randomUUID(), mode: 'ask', revision: prepared.body.result.revision, decision: { action: 'cancel', selected: [], remember: true } };
        const done = await finish(owner, invocation, 'import-cancel', 'tags.import');
        expect(done).toMatchObject({ state: 'done', result: 'false' }); expect(done.requiresReview).toBeUndefined();
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        expect((await browserResource(owner, 'import-cancel-alive', 'macro.snapshot')).status).toBe(200);
        await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true });
        const denied = (await admitted(target, ['dom', 'network'])).owner;
        expect((await browserResource(denied, 'import-denied-preview', 'tags.import.preview', {})).status).toBe(403);
        expect((await browserResource(denied, 'import-denied-commit', 'tags.import', { ...invocation, invocationId: crypto.randomUUID() })).status).toBe(403);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        expect(fs.readFileSync(fixture.file)).toEqual(transcript);
    });
});

describe('source-browser persisted media gallery navigation', () => {
    const gallery = () => ({ name: 'Ada', is_user: false, mes: 'Gallery message',
        vendor: { opaque: ['原文', false, null], keep: 9 }, extra: { opaque: { nested: true }, media_display: 'gallery', media_index: 0,
            media: [{ type: 'image', url: '/user/images/first.png', vendor: { keep: true } }, { type: 'video', url: '/user/images/next.webm' }] },
        swipe_id: 0, swipes: ['Gallery message', 'Alternative text'], swipe_info: [{ extra: { opaque: 'first branch' } }, { extra: { opaque: 'other branch' } }] });
    async function prepare() {
        const chat = await selectedChat();
        chat.rows[0].vendorHeader = { keep: true, secret: privateKey };
        chat.rows[1] = gallery();
        chat.rows.push({ name: 'Browser test', is_user: true, mes: 'Unrelated sibling', extra: { opaque: privateKey } });
        writeChat(chat.file, chat.rows);
        return chat;
    }
    function invocation(message, fields = {}) { return { invocationId: crypto.randomUUID(), messageId: 0, direction: 'right', message: structuredClone(message), ...fields }; }
    async function finish(owner, args, requestId = crypto.randomUUID(), operation = 'media.navigate') {
        const admission = await browserResource(owner, requestId, operation, args);
        expect(admission.status).toBe(200);
        let result = admission.body.result;
        for (let attempt = 0; result?.state === 'pending' && attempt < 200; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 5));
            const poll = await browserResource(owner, requestId + '-poll', 'slash.poll', { invocationId: args.invocationId });
            expect(poll.status).toBe(200);
            result = poll.body.result;
        }
        return result;
    }
    const fileRemovalInvocation = (fileIndex = 0, fields = {}) => ({ invocationId: crypto.randomUUID(), messageId: 0, fileIndex, ...fields });
    const mediaUnlinkInvocation = (fields = {}) => ({ invocationId: crypto.randomUUID(), messageId: 0, mediaIndex: 0, all: false, ...fields });
    test.each([false, true])('message media unlink HTTP changes metadata only and requires fresh review by default (all=%s)', async all => {
        const chat = await prepare(), message = chat.rows[1];
        Object.assign(message.extra, { inline_image: true, title: 'Remove on all only', append_title: true });
        writeChat(chat.file, chat.rows);
        const accountFile = path.join(directories.userImages, 'first.png');
        fs.writeFileSync(accountFile, 'Unlink never opens or removes this payload');
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data']);
        const args = mediaUnlinkInvocation({ all }), result = await finish(owner, args, 'message-media-default', 'messages.media.unlink');
        expect(result).toMatchObject({ state: 'done', result: { remaining: all ? 0 : 1 }, requiresReview: true });
        const expected = structuredClone(chat.rows);
        expected[1].extra.media.splice(0, 1);
        expected[1].extra.media_index = 0;
        if (all) for (const key of ['media', 'inline_image', 'title', 'append_title']) delete expected[1].extra[key];
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(row => JSON.parse(row))).toEqual(expected);
        expect(fs.readFileSync(accountFile, 'utf8')).toBe('Unlink never opens or removes this payload');
        const saved = fs.readFileSync(chat.file);
        expect((await browserResource(owner, 'message-media-default-observe', 'slash.poll', { invocationId: args.invocationId })).body.result).toEqual(result);
        expect((await browserResource(owner, 'message-media-default-repeat', 'messages.media.unlink', args)).status).toBe(409);
        expect(fs.readFileSync(chat.file)).toEqual(saved);
        expect(JSON.stringify(result)).not.toContain(privateKey);
    });
    test.each([
        ['character', false], ['character', true], ['group', false], ['group', true],
    ])('message media unlink HTTP continues only exact live %s row after physical deletion (all=%s)', async (kind, all) => {
        const chat = kind === 'group' ? await selectedGroupChat() : await prepare();
        const rowIndex = kind === 'group' ? 0 : 1, message = chat.rows[rowIndex];
        message.extra = structuredClone(gallery().extra);
        Object.assign(message.extra, { inline_image: true, title: 'Source title', append_title: true });
        writeChat(chat.file, chat.rows);
        const transcript = fs.readFileSync(chat.file), descriptor = kind === 'group' ? fs.readFileSync(chat.groupFile) : null;
        const files = message.extra.media.map(item => path.join(directories.userImages, path.basename(item.url)));
        for (const file of files) fs.writeFileSync(file, 'Delete independently before saving chat');
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'files', 'live-chat']);
        for (let index = 0; index < (all ? files.length : 1); index++) {
            expect((await browserResource(owner, `message-media-physical-${index}`, 'media.delete', { url: message.extra.media[index].url })).body).toMatchObject({ status: 'done', result: true });
            expect(fs.existsSync(files[index])).toBe(false);
            expect(fs.readFileSync(chat.file)).toEqual(transcript);
        }
        const args = mediaUnlinkInvocation({ all }), result = await finish(owner, args, 'message-media-live', 'messages.media.unlink');
        expect(result).toMatchObject({ state: 'done', result: { remaining: all ? 0 : 1 } });
        expect(result.requiresReview).not.toBe(true);
        const snapshot = await browserResource(owner, 'message-media-live-snapshot', 'chat.snapshot');
        expect(snapshot.status).toBe(200);
        expect(snapshot.body.result.chat[0]).toMatchObject({ mes: message.mes, extra: { media_index: 0, opaque: message.extra.opaque } });
        if (all) for (const key of ['media', 'inline_image', 'title', 'append_title']) expect(Object.hasOwn(snapshot.body.result.chat[0].extra, key)).toBe(false);
        else expect(snapshot.body.result.chat[0].extra.media).toEqual([message.extra.media[1]]);
        if (descriptor) expect(fs.readFileSync(chat.groupFile)).toEqual(descriptor);
        expect((await browserResource(owner, 'message-media-no-provider', 'generation.start', { invocationId: crypto.randomUUID(), method: 'generateRaw', config: { user_input: 'No implicit provider permission' } })).status).toBe(403);
        const saved = fs.readFileSync(chat.file);
        fs.writeFileSync(files[0], 'Recreated after independent deletion');
        expect((await browserResource(owner, 'message-media-live-repeat', 'messages.media.unlink', args)).body.result).toEqual(result);
        expect(fs.readFileSync(chat.file)).toEqual(saved);
        expect(fs.readFileSync(files[0], 'utf8')).toBe('Recreated after independent deletion');
        if (!all) expect(fs.readFileSync(files[1], 'utf8')).toBe('Delete independently before saving chat');
    });
    test('message media unlink HTTP requires independent data approval even when no file is deleted', async () => {
        const chat = await prepare(), before = fs.readFileSync(chat.file);
        const { owner } = await admitted(chat.selection, ['dom', 'network']);
        expect((await browserResource(owner, 'message-media-no-data', 'messages.media.unlink', mediaUnlinkInvocation())).status).toBe(403);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test.each([
        ['negative index', { mediaIndex: -1 }], ['fractional index', { mediaIndex: 0.5 }], ['string index', { mediaIndex: '0' }],
        ['missing all mode', { all: undefined }], ['string all mode', { all: 'true' }],
        ['caller URL', { url: '/user/images/first.png' }], ['caller candidate', { message: { extra: { media: [] } } }], ['file-delete switch', { deleteFiles: true }],
    ])('message media unlink HTTP rejects %s before publication', async (_label, fields) => {
        const chat = await prepare(), before = fs.readFileSync(chat.file);
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'files', 'live-chat']);
        expect((await browserResource(owner, 'message-media-invalid', 'messages.media.unlink', mediaUnlinkInvocation(fields))).status).toBe(400);
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect((await browserResource(owner, 'message-media-invalid-active', 'macro.snapshot')).status).toBe(200);
    });
    test.each(['character', 'group'])('message media unlink HTTP retains exact live %s legacy projection without physical file authority', async kind => {
        const chat = kind === 'group' ? await selectedGroupChat() : await prepare(), rowIndex = kind === 'group' ? 0 : 1;
        const urls = ['/user/images/legacy-one.png', '/user/images/legacy-two.png', '/user/images/legacy-video.webm'];
        const legacyFile = { name: 'Unrelated legacy file', url: '/user/files/legacy.txt', vendor: { keep: true } };
        chat.rows[rowIndex].extra = { vendor: { keep: 'legacy opaque' }, image_swipes: [urls[0], urls[1], urls[0]], image: urls[1], video: urls[2], file: legacyFile, media_index: 99 };
        writeChat(chat.file, chat.rows);
        const files = urls.map(url => path.join(directories.userImages, path.basename(url)));
        files.push(path.join(directories.files, 'legacy.txt'));
        for (const file of files) fs.writeFileSync(file, 'Keep every physical legacy attachment');
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'files', 'live-chat']);
        const result = await finish(owner, mediaUnlinkInvocation({ mediaIndex: 1 }), 'message-media-legacy', 'messages.media.unlink');
        expect(result).toMatchObject({ state: 'done', result: { remaining: 2 } });
        expect(result.requiresReview).not.toBe(true);
        const expected = structuredClone(chat.rows);
        expected[rowIndex].extra = { vendor: { keep: 'legacy opaque' }, media_index: 0, files: [legacyFile], media_display: 'gallery', media: [{ type: 'image', url: urls[0] }, { type: 'video', url: urls[2] }] };
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(row => JSON.parse(row))).toEqual(expected);
        const snapshot = await browserResource(owner, 'message-media-legacy-snapshot', 'chat.snapshot');
        expect(snapshot.status).toBe(200); expect(snapshot.body.result.chat[0].extra).toEqual(expected[rowIndex].extra);
        for (const file of files) expect(fs.readFileSync(file, 'utf8')).toBe('Keep every physical legacy attachment');
    });
    test('message media unlink HTTP retains committed metadata and compact unknown intent after a post-write generation fence', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'files', 'live-chat']);
        const args = mediaUnlinkInvocation(), rename = fs.renameSync;
        let record;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            const result = rename(from, to);
            if (!record && path.resolve(String(to)) === path.resolve(chat.file)) record = createGeneration({ handle: session.handle, directories,
                clientRequestId: 'metadata-post-publication-generation', targetKind: 'character', characterId: chat.selection.characterId, chatId: chat.selection.chatId, type: 'normal' }).record;
            return result;
        });
        let result;
        try { result = await finish(owner, args, 'message-media-unknown', 'messages.media.unlink'); }
        finally { fault.mockRestore(); if (record) fail(record, 'validation', 'Post-publication metadata fence fixture finished.'); }
        const nativeIntent = { kind: 'messages.media.unlink', messageId: 0, mediaIndex: 0, all: false, remaining: 1, metadataPublished: null };
        expect(result).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', retryable: false, nativeIntent } });
        const saved = fs.readFileSync(chat.file);
        expect(JSON.parse(saved.toString('utf8').split('\n')[1]).extra.media).toEqual([chat.rows[1].extra.media[1]]);
        expect((await browserResource(owner, 'message-media-unknown-repeat', 'messages.media.unlink', args)).status).toBe(409);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
        const observed = await browserResource(owner, 'message-media-unknown-observe', 'slash.poll', { invocationId: args.invocationId });
        expect(observed.status).toBe(200);
        expect(observed.body).toMatchObject({ status: 'done', result: { state: 'error', requiresReview: true, error: { code: 'unknown', retryable: false, nativeIntent } } });
        expect(JSON.stringify(observed.body)).not.toContain(privateKey);
        expect((await browserResource({ ...owner, executionId: crypto.randomUUID() }, 'message-media-unknown-foreign', 'slash.poll', { invocationId: args.invocationId })).status).toBe(409);
        expect(fs.readFileSync(chat.file)).toEqual(saved);
    });
    test.each([0, 1, 2])('message file removal HTTP deletes only index %s and never redispatches a retired invocation', async fileIndex => {
        const chat = await prepare(), message = chat.rows[1];
        message.extra.files = Array.from({ length: 3 }, (_, index) => ({ name: `<b>Literal & file ${index}</b>`, url: `/user/files/document-${index}.txt`, size: index + 1, vendor: { index } }));
        const files = message.extra.files.map((attachment, index) => {
            const file = path.join(directories.files, `document-${index}.txt`);
            fs.writeFileSync(file, `Account file ${index}`);
            return file;
        });
        const prefix = '\ufeff' + JSON.stringify(chat.rows[0]).replace(':', ' : ') + '\r\n \t\r\n';
        const suffix = '\r\n' + JSON.stringify(chat.rows[2]).replace(':', ' : ') + '\n\r\n';
        fs.writeFileSync(chat.file, prefix + JSON.stringify(message) + suffix);
        const expected = structuredClone(message), [removed] = expected.extra.files.splice(fileIndex, 1);
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'files']);
        const settings = fs.readFileSync(path.join(root, 'settings.json')), args = fileRemovalInvocation(fileIndex);
        const result = await finish(owner, args, 'message-file-remove', 'messages.file.delete');
        expect(result).toMatchObject({ state: 'done', requiresReview: true, result: { remaining: 2, deleted: true, url: removed.url } });
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(prefix + JSON.stringify(expected) + suffix);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        for (let index = 0; index < files.length; index++) {
            if (index === fileIndex) expect(fs.existsSync(files[index])).toBe(false);
            else expect(fs.readFileSync(files[index], 'utf8')).toBe(`Account file ${index}`);
        }
        expect((await browserResource(owner, 'message-file-observe', 'slash.poll', { invocationId: args.invocationId })).body.result).toEqual(result);
        fs.writeFileSync(files[fileIndex], 'New file created after completed deletion');
        expect((await browserResource(owner, 'message-file-repeat', 'messages.file.delete', args)).status).toBe(409);
        expect(fs.readFileSync(files[fileIndex], 'utf8')).toBe('New file created after completed deletion');
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(prefix + JSON.stringify(expected) + suffix);
        expect((await browserResource(owner, 'message-file-stale-snapshot', 'macro.snapshot')).status).toBe(409);
    });
    test.each([true, false])('message file removal HTTP preserves the first group message and shared descriptor (headerless=%s)', async headerless => {
        const chat = await selectedGroupChat({ headerless }), message = chat.rows[headerless ? 0 : 1];
        message.extra = { opaque: { keep: true }, files: [{ name: 'Group file', url: 'user/files/group-file.txt', vendor: ['keep', false] }] };
        const accountFile = path.join(directories.files, 'group-file.txt'); fs.writeFileSync(accountFile, 'Remove only this attachment');
        const sibling = { name: 'Member-1', is_user: false, mes: 'Unrelated group message', extra: { vendor: [true, null] } };
        const prefix = '\ufeff' + (headerless ? '' : JSON.stringify(chat.rows[0]).replace(':', ' : ') + '\r\n \t\n');
        const suffix = '\r\n' + JSON.stringify(sibling).replace(':', ' : ') + '\r\n';
        fs.writeFileSync(chat.file, prefix + JSON.stringify(message) + suffix);
        const sharedFile = path.join(directories.groups, 'file-removal-shared.json');
        fs.writeFileSync(sharedFile, JSON.stringify({ ...chat.group, name: 'Another reference to the same file' }));
        const descriptor = fs.readFileSync(chat.groupFile), shared = fs.readFileSync(sharedFile);
        const expected = structuredClone(message); expected.extra.files = [];
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'files']);
        const result = await finish(owner, fileRemovalInvocation(), 'message-file-group', 'messages.file.delete');
        expect(result).toMatchObject({ state: 'done', requiresReview: true, result: { remaining: 0, deleted: true, url: 'user/files/group-file.txt' } });
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(prefix + JSON.stringify(expected) + suffix);
        expect(fs.existsSync(accountFile)).toBe(false);
        expect(fs.readFileSync(chat.groupFile)).toEqual(descriptor);
        expect(fs.readFileSync(sharedFile)).toEqual(shared);
    });
    test.each([
        ['data only', ['dom', 'network', 'data']],
        ['neither data nor files', ['dom', 'network']],
    ])('message file removal HTTP requires both independent grants (%s)', async (_label, capabilities) => {
        const chat = await prepare();
        chat.rows[1].extra.files = [{ name: 'Protected', url: '/user/files/protected.txt' }];
        writeChat(chat.file, chat.rows);
        const accountFile = path.join(directories.files, 'protected.txt'); fs.writeFileSync(accountFile, 'Keep this file');
        const { owner } = await admitted(chat.selection, capabilities), before = fs.readFileSync(chat.file);
        expect((await browserResource(owner, 'message-file-denied', 'messages.file.delete', fileRemovalInvocation())).status).toBe(403);
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect(fs.readFileSync(accountFile, 'utf8')).toBe('Keep this file');
    });
    test.each([
        ['caller URL', { url: '/user/files/protected.txt' }],
        ['candidate message', { message: { extra: { files: [] } } }],
        ['negative file index', { fileIndex: -1 }],
        ['string file index', { fileIndex: '0' }],
    ])('message file removal HTTP rejects %s before either effect', async (_label, fields) => {
        const chat = await prepare();
        chat.rows[1].extra.files = [{ name: 'Protected', url: '/user/files/protected.txt' }];
        writeChat(chat.file, chat.rows);
        const accountFile = path.join(directories.files, 'protected.txt'); fs.writeFileSync(accountFile, 'Keep this file');
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'files']), before = fs.readFileSync(chat.file);
        expect((await browserResource(owner, 'message-file-invalid', 'messages.file.delete', fileRemovalInvocation(0, fields))).status).toBe(400);
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect(fs.readFileSync(accountFile, 'utf8')).toBe('Keep this file');
        expect((await browserResource(owner, 'message-file-invalid-approved', 'macro.snapshot')).status).toBe(200);
    });
    test.each(['character', 'group'])('message file removal HTTP retains exact live %s context without generation approval', async kind => {
        const chat = kind === 'group' ? await selectedGroupChat() : await prepare();
        const message = chat.rows[kind === 'group' ? 0 : 1];
        message.extra = { ...message.extra, files: [
            { name: 'Remove this file', url: '/user/files/live-remove.txt', vendor: { keep: true } },
            { name: 'Retain this file', url: '/user/files/live-keep.txt', vendor: { keep: false } },
        ] };
        writeChat(chat.file, chat.rows);
        const removedFile = path.join(directories.files, 'live-remove.txt'), keptFile = path.join(directories.files, 'live-keep.txt');
        fs.writeFileSync(removedFile, 'Remove once'); fs.writeFileSync(keptFile, 'Keep this source file');
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'files', 'live-chat']);
        const args = fileRemovalInvocation(), result = await finish(owner, args, 'message-file-live', 'messages.file.delete');
        expect(result.error).toBeUndefined();
        expect(result).toMatchObject({ state: 'done', result: { remaining: 1, deleted: true, url: '/user/files/live-remove.txt' } });
        expect(result.requiresReview).not.toBe(true);
        expect(fs.existsSync(removedFile)).toBe(false);
        const snapshot = await browserResource(owner, 'message-file-live-snapshot', 'chat.snapshot');
        expect(snapshot.status).toBe(200);
        expect(snapshot.body.result.chat[0]).toMatchObject({ mes: message.mes, extra: { files: [message.extra.files[1]] } });
        expect((await browserResource(owner, 'message-file-no-provider', 'generation.start', { invocationId: crypto.randomUUID(), method: 'generateRaw', config: { user_input: 'No implicit provider permission' } })).status).toBe(403);
        const saved = fs.readFileSync(chat.file);
        fs.writeFileSync(removedFile, 'Recreated after the first receipt');
        expect((await browserResource(owner, 'message-file-live-repeat', 'messages.file.delete', args)).body.result).toEqual(result);
        expect(fs.readFileSync(removedFile, 'utf8')).toBe('Recreated after the first receipt');
        expect(fs.readFileSync(keptFile, 'utf8')).toBe('Keep this source file');
        expect(fs.readFileSync(chat.file)).toEqual(saved);
    });
    test.each(['character', 'group'])('message file removal HTTP deletes a %s file above the payload-read size limit', async kind => {
        const chat = kind === 'group' ? await selectedGroupChat() : await prepare();
        const message = chat.rows[kind === 'group' ? 0 : 1];
        message.extra = { ...message.extra, files: [{ name: 'Large account file', url: '/user/files/large-remove.bin', size: 4 * 1024 * 1024 + 1 }] };
        writeChat(chat.file, chat.rows);
        const accountFile = path.join(directories.files, 'large-remove.bin');
        fs.writeFileSync(accountFile, ''); fs.truncateSync(accountFile, 4 * 1024 * 1024 + 1);
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'files', 'live-chat']);
        const result = await finish(owner, fileRemovalInvocation(), 'message-file-large', 'messages.file.delete');
        expect(result.error).toBeUndefined();
        expect(result).toMatchObject({ state: 'done', result: { remaining: 0, deleted: true, url: '/user/files/large-remove.bin' } });
        expect(result.requiresReview).not.toBe(true);
        expect(fs.existsSync(accountFile)).toBe(false);
        const snapshot = await browserResource(owner, 'message-file-large-snapshot', 'chat.snapshot');
        expect(snapshot.status).toBe(200);
        expect(snapshot.body.result.chat[0]).toMatchObject({ mes: message.mes, extra: { files: [] } });
    });
    test('message file removal HTTP retains inspectable native intent after metadata publication and unlink failure', async () => {
        const chat = await prepare(), url = '/user/files/partial-remove.txt';
        chat.rows[1].extra.files = [{ name: 'Retain after failed unlink', url }];
        writeChat(chat.file, chat.rows);
        const accountFile = path.join(directories.files, 'partial-remove.txt');
        fs.writeFileSync(accountFile, 'Still on disk after the metadata effect');
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'files']);
        const args = fileRemovalInvocation(), unlink = fs.unlinkSync;
        const failure = jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
            if (path.resolve(String(file)) === path.resolve(accountFile)) throw Object.assign(Error('Account file unlink failed'), { code: 'EACCES' });
            return unlink(file);
        });
        let result;
        try { result = await finish(owner, args, 'message-file-partial', 'messages.file.delete'); }
        finally { failure.mockRestore(); }
        const nativeIntent = { kind: 'messages.file.delete', url, messageId: 0, fileIndex: 0, remaining: 0, metadataPublished: true, deletionConfirmed: null };
        expect(result).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', retryable: false, nativeIntent } });
        const saved = fs.readFileSync(chat.file);
        expect(JSON.parse(saved.toString('utf8').split('\n')[1]).extra.files).toEqual([]);
        expect(fs.readFileSync(accountFile, 'utf8')).toBe('Still on disk after the metadata effect');
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).status).toBe(200);
        const observed = await browserResource(owner, 'message-file-partial-observe', 'slash.poll', { invocationId: args.invocationId });
        expect(observed.status).toBe(200);
        expect(observed.body).toMatchObject({ status: 'done', result: { state: 'error', requiresReview: true, error: { code: 'unknown', retryable: false, nativeIntent } } });
        expect(JSON.stringify(observed.body)).not.toContain(privateKey);
        expect((await browserResource({ ...owner, executionId: crypto.randomUUID() }, 'message-file-partial-foreign', 'slash.poll', { invocationId: args.invocationId })).status).toBe(409);
        expect((await browserResource(owner, 'message-file-partial-replay', 'messages.file.delete', args)).status).toBe(409);
        expect((await browserResource(owner, 'message-file-partial-snapshot', 'chat.snapshot')).status).toBe(409);
        expect(fs.readFileSync(chat.file)).toEqual(saved);
        expect(fs.readFileSync(accountFile, 'utf8')).toBe('Still on disk after the metadata effect');
    });
    test.each([false, true])('messages.sender preserves sibling bytes and requires review unless live=%s', async live => {
        const chat = await prepare(), lines = chat.rows.map(row => JSON.stringify(row).replace(':', ' : '));
        fs.writeFileSync(chat.file, '\ufeff' + lines.join('\r\n\n'));
        const { owner } = await admitted(chat.selection, live ? ['dom', 'network', 'data', 'live-chat'] : undefined);
        const args = { invocationId: crypto.randomUUID(), index: 0, field: 'role', value: 'system' };
        const result = await finish(owner, args, 'sender-role', 'messages.sender');
        if (live) {
            expect(result).toMatchObject({ state: 'done', result: { field: 'role', value: 'system', index: 0, revision: expect.stringMatching(/^[a-f0-9]{64}$/) } });
            expect(result.requiresReview).toBeUndefined();
        } else expect(result).toMatchObject({ state: 'done', result: 'system', requiresReview: true });
        chat.rows[1].extra.type = 'narrator'; lines[1] = JSON.stringify(chat.rows[1]);
        expect(fs.readFileSync(chat.file, 'utf8')).toBe('\ufeff' + lines.join('\r\n\n'));
        expect(JSON.stringify(result)).not.toContain(privateKey);
        expect((await browserResource(owner, 'sender-repeat', 'messages.sender', args)).status).toBe(live ? 200 : 409);
        if (!live) return;
        const name = await finish(owner, { ...args, invocationId: crypto.randomUUID(), field: 'name', value: 'Guest' }, 'sender-name', 'messages.sender');
        expect(name).toMatchObject({ state: 'done', result: { field: 'name', value: 'Guest', index: 0, force_avatar: 'img/ai4.png', original_avatar: 'img/ai4.png' } });
        Object.assign(chat.rows[1], { name: 'Guest', force_avatar: 'img/ai4.png', original_avatar: 'img/ai4.png' }); lines[1] = JSON.stringify(chat.rows[1]);
        expect(fs.readFileSync(chat.file, 'utf8')).toBe('\ufeff' + lines.join('\r\n\n'));
        expect((await browserResource(owner, 'sender-observe', 'slash.poll', { invocationId: args.invocationId })).body.result).toEqual(result);
    });
    test('messages.sender refuses writes without data approval', async () => {
        const chat = await prepare(), before = fs.readFileSync(chat.file);
        const args = { invocationId: crypto.randomUUID(), index: 0, field: 'role', value: 'user' };
        const denied = await admitted(chat.selection, ['dom', 'network']);
        expect((await browserResource(denied.owner, 'sender-denied', 'messages.sender', args)).status).toBe(403);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test('messages.sender refuses caller avatar overrides, invalid roles and stale indices', async () => {
        const chat = await prepare(), before = fs.readFileSync(chat.file);
        const args = { invocationId: crypto.randomUUID(), index: 0, field: 'role', value: 'user' };
        const { owner } = await admitted(chat.selection);
        for (const fields of [{ value: 'invalid' }, { field: 'name', value: '' }, { index: -1 }, { force_avatar: 'img/ai4.png' }]) {
            expect((await browserResource(owner, crypto.randomUUID(), 'messages.sender', { ...args, ...fields })).status).toBe(400);
        }
        expect(await finish(owner, { ...args, index: 2 }, 'sender-outside', 'messages.sender')).toMatchObject({ state: 'error', error: { code: 'validation' } });
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    const visibilityInvocation = (messageIds = [0], hidden = true, fields = {}) => ({ invocationId: crypto.randomUUID(), messageIds, hidden, ...fields });
    test.each([[true, false], [false, false], [true, true], [false, true]])('messages.visibility publishes multirow hidden=%s live=%s with exact header, sibling and swipe state', async (hidden, live) => {
        const chat = await prepare();
        chat.rows[1].is_system = !hidden;
        chat.rows.push({ ...gallery(), mes: 'Second selected row', is_system: !hidden });
        const prefix = '\ufeff' + JSON.stringify(chat.rows[0]).replace(':', ' : ') + '\r\n \t\r\n';
        const middle = '\r\n' + JSON.stringify(chat.rows[2]).replace(':', ' : ') + '\n\r\n';
        const original = prefix + JSON.stringify(chat.rows[1]) + middle + JSON.stringify(chat.rows[3]) + '\r\n';
        fs.writeFileSync(chat.file, original);
        const { owner } = await admitted(chat.selection, live ? ['dom', 'network', 'data', 'live-chat'] : undefined), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const args = visibilityInvocation([0, 2], hidden), result = await finish(owner, args, 'visibility-publish', 'messages.visibility');
        if (live) {
            expect(result).toMatchObject({ state: 'done', result: { messageIds: [0, 2], hidden, revision: expect.stringMatching(/^[a-f0-9]{64}$/) } });
            expect(result.requiresReview).toBeUndefined();
        } else expect(result).toMatchObject({ state: 'done', result: '', requiresReview: true });
        chat.rows[1].is_system = hidden; chat.rows[3].is_system = hidden;
        const expected = prefix + JSON.stringify(chat.rows[1]) + middle + JSON.stringify(chat.rows[3]) + '\r\n';
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(expected);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect((await browserResource(owner, 'visibility-observe', 'slash.poll', { invocationId: args.invocationId })).body.result).toEqual(result);
        expect((await browserResource(owner, 'visibility-repeat', 'messages.visibility', args)).status).toBe(live ? 200 : 409);
        expect((await browserResource(owner, 'visibility-retired', 'macro.snapshot')).status).toBe(live ? 200 : 409);
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(expected);
    });
    test.each([[true, false], [false, false], [true, true], [false, true]])('messages.visibility retains shared group raw rows (headerless=%s live=%s)', async (headerless, live) => {
        const chat = await selectedGroupChat({ headerless }), offset = headerless ? 0 : 1;
        chat.rows.push(gallery(), { ...gallery(), mes: 'Last selected' });
        const sharedFile = path.join(directories.groups, 'visibility-shared.json');
        fs.writeFileSync(sharedFile, JSON.stringify({ ...chat.group, name: 'Shared reference' }));
        const originalLines = chat.rows.map(row => JSON.stringify(row).replace(':', ' : '));
        fs.writeFileSync(chat.file, '\ufeff' + originalLines.join('\r\n \t\n') + '\r\n');
        const descriptor = fs.readFileSync(chat.groupFile), shared = fs.readFileSync(sharedFile);
        const { owner } = await admitted(chat.selection, live ? ['dom', 'network', 'data', 'live-chat'] : undefined);
        const result = await finish(owner, visibilityInvocation([0, 2], false), 'visibility-group', 'messages.visibility');
        if (live) expect(result).toMatchObject({ state: 'done', result: { messageIds: [0, 2], hidden: false, revision: expect.stringMatching(/^[a-f0-9]{64}$/) } });
        else expect(result).toMatchObject({ state: 'done', result: '', requiresReview: true });
        for (const id of [0, 2]) { chat.rows[id + offset].is_system = false; originalLines[id + offset] = JSON.stringify(chat.rows[id + offset]); }
        expect(fs.readFileSync(chat.file, 'utf8')).toBe('\ufeff' + originalLines.join('\r\n \t\n') + '\r\n');
        expect(fs.readFileSync(chat.groupFile)).toEqual(descriptor); expect(fs.readFileSync(sharedFile)).toEqual(shared);
    });
    test.each([{ ids: [] }, { ids: [0, 1] }])('messages.visibility retains bytes and approval for no-op ids=$ids', async ({ ids }) => {
        const chat = await prepare(); chat.rows[1].is_system = false; chat.rows[2].is_system = false;
        writeChat(chat.file, chat.rows);
        const { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const args = visibilityInvocation(ids, false), result = await finish(owner, args, 'visibility-noop', 'messages.visibility');
        expect(result).toMatchObject({ state: 'done', result: '' }); expect(result.requiresReview).not.toBe(true);
        expect((await browserResource(owner, 'visibility-noop-repeat', 'messages.visibility', args)).body.result).toEqual(result);
        expect((await browserResource(owner, 'visibility-noop-conflict', 'messages.visibility', { ...args, hidden: true })).status).toBe(409);
        expect((await browserResource(owner, 'visibility-noop-approved', 'macro.snapshot')).status).toBe(200);
        const controller = new AbortController();
        const service = createBrowserSlashService({ session, request: {}, identity: identity(owner), selection: chat.selection, signal: controller.signal, assertActive() {} });
        try { expect(await service.dispatch('messages.visibility', args)).toEqual(result); }
        finally { service.dispose(); controller.abort(); }
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test.each([
        ['UUID', { invocationId: 'invalid' }], ['missing UUID', { invocationId: undefined }],
        ['missing ids', { messageIds: undefined }], ['null ids', { messageIds: null }], ['scalar ids', { messageIds: 0 }],
        ['negative id', { messageIds: [-1] }], ['fractional id', { messageIds: [0.5] }], ['string id', { messageIds: ['0'] }],
        ['null id', { messageIds: [null] }], ['unsafe id', { messageIds: [Number.MAX_SAFE_INTEGER + 1] }],
        ['duplicate ids', { messageIds: [0, 0] }], ['unordered ids', { messageIds: [1, 0] }],
        ['oversized ids', { messageIds: Array.from({ length: 501 }, (_, id) => id) }],
        ['missing hidden', { hidden: undefined }], ['null hidden', { hidden: null }], ['string hidden', { hidden: 'false' }],
        ['numeric hidden', { hidden: 0 }], ['unknown field', { name: 'Ada' }], ['row injection', { message: { mes: 'Forged' } }],
    ])('messages.visibility rejects malformed %s without retiring approval', async (_label, fields) => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        expect((await browserResource(owner, 'visibility-invalid', 'messages.visibility', visibilityInvocation([0], true, fields))).status).toBe(400);
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect((await browserResource(owner, 'visibility-invalid-approved', 'macro.snapshot')).status).toBe(200);
    });
    test('messages.visibility validates every selected bound before changing any row', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const result = await finish(owner, visibilityInvocation([0, 2]), 'visibility-bounds', 'messages.visibility');
        expect(result).toMatchObject({ state: 'error', error: { code: 'validation', retryable: false } });
        expect(result.requiresReview).not.toBe(true); expect(fs.readFileSync(chat.file)).toEqual(before);
        expect((await browserResource(owner, 'visibility-bounds-approved', 'macro.snapshot')).status).toBe(200);
    });
    test('messages.visibility requires explicit data approval', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection, ['dom', 'network']), before = fs.readFileSync(chat.file);
        expect((await browserResource(owner, 'visibility-denied', 'messages.visibility', visibilityInvocation())).status).toBe(403);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test.each(['source', 'transcript'])('messages.visibility rejects approved %s drift before admission', async change => {
        const chat = await prepare(), { owner } = await admitted(chat.selection);
        fs.appendFileSync(change === 'source' ? path.join(extension, 'index.js') : chat.file, '\n ');
        const before = fs.readFileSync(chat.file);
        const result = await browserResource(owner, 'visibility-drift', 'messages.visibility', visibilityInvocation());
        expect(result.status).toBe(409); expect(result.body.error.details).toMatchObject({ requiresReview: true });
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test.each([['character', 'accepted'], ['character', 'unknown'], ['shared-group', 'accepted'], ['shared-group', 'unknown']])('messages.visibility fences %s writes behind %s admission', async (kind, status) => {
        const chat = kind === 'character' ? await prepare() : await selectedGroupChat();
        const { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const created = createGeneration({ handle: session.handle, characterId: kind === 'character' ? chat.selection.characterId : 'visibility-other-group', chatId: chat.selection.chatId,
            targetKind: kind === 'character' ? 'character' : 'group', clientRequestId: 'visibility-generation', type: 'normal', directories });
        if (status === 'unknown') fail(created.record, 'unknown', 'Unresolved provider result');
        const args = visibilityInvocation(), result = await finish(owner, args, 'visibility-fenced', 'messages.visibility');
        expect(result).toMatchObject({ state: 'error', error: { code: 'conflict', retryable: false } });
        expect(result.requiresReview).not.toBe(true);
        expect((await browserResource(owner, 'visibility-fenced-repeat', 'messages.visibility', args)).body.result).toEqual(result);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test.each(['bytes', 'active fence', 'owner cancellation'])('messages.visibility rechecks %s inside publication', async change => {
        const chat = await prepare(), original = fs.readFileSync(chat.file, 'utf8');
        let expected = original, cancelled = false;
        const host = { session: () => session, selection: () => chat.selection,
            assertActive() { if (cancelled) throw Object.assign(new Error('Owner cancelled'), { status: 409, code: 'conflict' }); },
            emit() { throw new Error('Visibility must not emit native renderer events'); },
            publishNativeEffect(publish) {
                if (change === 'bytes') { expected = original.replace(':', ' : '); fs.writeFileSync(chat.file, expected); }
                else if (change === 'active fence') createGeneration({ handle: session.handle, characterId: chat.selection.characterId, chatId: chat.selection.chatId,
                    targetKind: 'character', clientRequestId: 'visibility-publication-fence', type: 'normal', directories });
                else cancelled = true;
                publish();
            } };
        expect(() => publishNativeBrowserMessageVisibility(host, [0, 1], true)).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(expected);
    });
    test('messages.visibility admits concurrent duplicate writes only once', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), args = visibilityInvocation([0, 1]);
        const rename = fs.renameSync; let writes = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (String(to) === chat.file) writes++; return rename(from, to); });
        const results = await Promise.all(['visibility-concurrent-a', 'visibility-concurrent-b'].map(id => browserResource(owner, id, 'messages.visibility', args)));
        expect(results.some(result => result.status === 200)).toBe(true);
        let observed;
        for (let attempt = 0; attempt < 200; attempt++) {
            observed = await browserResource(owner, 'visibility-concurrent-observe', 'slash.poll', { invocationId: args.invocationId });
            if (observed.body.result?.state !== 'pending') break;
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(observed.body.result).toMatchObject({ state: 'done', result: '', requiresReview: true });
        expect(writes).toBe(1);
        const rows = fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(rows.slice(1).every(row => row.is_system === true)).toBe(true);
    });
    test('messages.visibility retains uncertainty after a published write loses its durable receipt', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), args = visibilityInvocation();
        const rename = fs.renameSync; let published = false;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (published && String(to).includes(`${path.sep}operations${path.sep}`)) throw Object.assign(new Error('Receipt publication failed'), { code: 'EIO' });
            const result = rename(from, to); if (String(to) === chat.file) published = true; return result;
        });
        const admission = await browserResource(owner, 'visibility-lost-receipt', 'messages.visibility', args);
        let result = admission.body.result;
        for (let attempt = 0; result?.state === 'pending' && attempt < 200; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 5));
            result = (await browserResource(owner, 'visibility-lost-poll', 'slash.poll', { invocationId: args.invocationId })).body.result;
        }
        fault.mockRestore();
        expect(published).toBe(true);
        expect(result).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', retryable: false } });
        const saved = fs.readFileSync(chat.file);
        expect(JSON.parse(saved.toString().trim().split('\n')[1]).is_system).toBe(true);
        expect((await browserResource(owner, 'visibility-lost-repeat', 'messages.visibility', args)).status).toBe(409);
        expect(fs.readFileSync(chat.file)).toEqual(saved);
    });
    test('messages.visibility preserves selected equal-row bytes while making an absent flag explicitly false', async () => {
        const chat = await prepare(); chat.rows[1].is_system = false;
        const prefix = '\ufeff' + JSON.stringify(chat.rows[0]) + '\r\n' + JSON.stringify(chat.rows[1]).replace(':', ' : ') + '\r\n \t\n';
        fs.writeFileSync(chat.file, prefix + JSON.stringify(chat.rows[2]) + '\r\n');
        const { owner } = await admitted(chat.selection);
        const result = await finish(owner, visibilityInvocation([0, 1], false), 'visibility-mixed', 'messages.visibility');
        expect(result).toMatchObject({ state: 'done', result: '', requiresReview: true });
        chat.rows[2].is_system = false;
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(prefix + JSON.stringify(chat.rows[2]) + '\r\n');
    });
    test('messages.visibility accepts exactly 500 in-range canonical ids without rewriting equal rows', async () => {
        const chat = await selectedChat();
        chat.rows = [chat.rows[0], ...Array.from({ length: 500 }, (_, id) => ({ name: 'Ada', mes: `Row ${id}`, is_system: false }))];
        writeChat(chat.file, chat.rows);
        const { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const result = await finish(owner, visibilityInvocation(Array.from({ length: 500 }, (_, id) => id), false), 'visibility-max', 'messages.visibility');
        expect(result).toMatchObject({ state: 'done', result: '' }); expect(result.requiresReview).not.toBe(true);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test('messages.visibility stops an admitted owner cancelled during its plan checkpoint without replay', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const controller = new AbortController(), args = visibilityInvocation();
        let release;
        const barrier = new Promise(resolve => { release = resolve; });
        const service = createBrowserSlashService({ session, request: {}, identity: identity(owner), selection: chat.selection, signal: controller.signal,
            assertActive() {}, checkPlan: () => barrier });
        try {
            expect(await service.dispatch('messages.visibility', args)).toEqual({ state: 'pending' });
            controller.abort(); release();
            let result;
            for (let attempt = 0; attempt < 200; attempt++) {
                result = await service.dispatch('slash.poll', { invocationId: args.invocationId });
                if (result.state === 'error') break;
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            expect(result).toMatchObject({ state: 'error', error: { code: 'conflict', retryable: false } });
            await expect(service.dispatch('messages.visibility', args)).rejects.toMatchObject({ status: 409, code: 'conflict' });
        } finally { release(); service.dispose(); controller.abort(); }
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    const displayInvocation = (display, fields = {}) => ({ invocationId: crypto.randomUUID(), messageId: 0, display, ...fields });
    test.each([
        ['gallery', 'list'], ['list', 'gallery'], ['default', 'gallery'], ['missing display', 'list'],
        ['missing media', 'list'], ['missing extra', 'gallery'], ['null extra', 'list'], ['scalar extra', 'gallery'],
    ])('media.display switches %s to %s without requiring media or changing other fields', async (initial, display) => {
        const chat = await prepare(), message = chat.rows[1];
        if (initial === 'missing extra') delete message.extra;
        else if (initial === 'null extra') message.extra = null;
        else if (initial === 'scalar extra') message.extra = 'legacy';
        else if (initial === 'missing media') delete message.extra.media;
        else if (initial === 'missing display') delete message.extra.media_display;
        else message.extra.media_display = initial;
        const prefix = '\ufeff' + JSON.stringify(chat.rows[0]).replace(':', ' : ') + '\r\n \t\r\n';
        const suffix = '\r\n' + JSON.stringify(chat.rows[2]).replace(':', ' : ') + '\n\r\n';
        fs.writeFileSync(chat.file, prefix + JSON.stringify(message) + suffix);
        const expected = structuredClone(message);
        if (!expected.extra || typeof expected.extra !== 'object') expected.extra = {};
        expected.extra.media_display = display;
        const { owner } = await admitted(chat.selection), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const args = displayInvocation(display), result = await finish(owner, args, 'display-publish', 'media.display');
        expect(result).toMatchObject({ state: 'done', result: display, requiresReview: true });
        expect(JSON.stringify(result)).not.toContain(privateKey);
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(prefix + JSON.stringify(expected) + suffix);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect((await browserResource(owner, 'display-observe', 'slash.poll', { invocationId: args.invocationId })).body.result).toEqual(result);
        expect((await browserResource(owner, 'display-repeat', 'media.display', args)).status).toBe(409);
        expect((await browserResource(owner, 'display-late-data', 'macro.snapshot')).status).toBe(409);
        expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(prefix + JSON.stringify(expected) + suffix);
    });
    test.each([true, false])('media.display preserves shared group rows and descriptors (headerless=%s)', async headerless => {
        const chat = await selectedGroupChat({ headerless });
        chat.rows.push({ ...gallery(), name: 'Member-1', original_avatar: 'Member-1.png' });
        const otherFile = path.join(directories.groups, 'display-shared-group.json');
        fs.writeFileSync(otherFile, JSON.stringify({ ...chat.group, name: 'Shared display reference' }));
        const prefix = '\ufeff' + chat.rows.slice(0, -1).map(row => JSON.stringify(row).replace(':', ' : ')).join('\r\n') + '\r\n \t\n';
        fs.writeFileSync(chat.file, prefix + JSON.stringify(chat.rows.at(-1)) + '\r\n');
        const descriptor = fs.readFileSync(chat.groupFile), other = fs.readFileSync(otherFile);
        const { owner } = await admitted(chat.selection), expected = structuredClone(chat.rows.at(-1));
        expected.extra.media_display = 'list';
        const result = await finish(owner, displayInvocation('list', { messageId: 1 }), 'display-group', 'media.display');
        expect(result).toMatchObject({ state: 'done', result: 'list', requiresReview: true });
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(prefix + JSON.stringify(expected) + '\r\n');
        expect(fs.readFileSync(chat.groupFile)).toEqual(descriptor);
        expect(fs.readFileSync(otherFile)).toEqual(other);
    });
    test('media.display retains a same-value grant and durable receipt without accepting conflicting arguments', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const args = displayInvocation('gallery'), result = await finish(owner, args, 'display-noop', 'media.display');
        expect(result).toMatchObject({ state: 'done', result: 'gallery' });
        expect(result.requiresReview).not.toBe(true);
        expect((await browserResource(owner, 'display-noop-repeat', 'media.display', args)).body.result).toEqual(result);
        expect((await browserResource(owner, 'display-noop-conflict', 'media.display', { ...args, display: 'list' })).status).toBe(409);
        expect((await browserResource(owner, 'display-noop-approved', 'macro.snapshot')).status).toBe(200);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test('media.display requires explicit data approval', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection, ['dom', 'network']), before = fs.readFileSync(chat.file);
        expect((await browserResource(owner, 'display-denied', 'media.display', displayInvocation('list'))).status).toBe(403);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test.each([
        ['UUID', { invocationId: 'not-a-uuid' }], ['missing UUID', { invocationId: undefined }],
        ['negative index', { messageId: -1 }], ['fractional index', { messageId: 0.5 }], ['unsafe index', { messageId: Number.MAX_SAFE_INTEGER + 1 }],
        ['string index', { messageId: '0' }], ['missing index', { messageId: undefined }], ['null index', { messageId: null }],
        ['default display', { display: 'default' }], ['missing display', { display: undefined }], ['null display', { display: null }],
        ['non-string display', { display: 0 }], ['case-sensitive display', { display: 'LIST' }], ['unknown field', { path: 'another-chat.jsonl' }],
        ['candidate row', { message: { mes: 'Must not overwrite' } }], ['navigation direction', { direction: 'right' }],
    ])('media.display rejects invalid %s without publishing or retiring approval', async (_label, fields) => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        expect((await browserResource(owner, 'display-invalid', 'media.display', displayInvocation('list', fields))).status).toBe(400);
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect((await browserResource(owner, 'display-invalid-approved', 'macro.snapshot')).status).toBe(200);
    });
    test('media.display rejects nonexistent rows without publishing or retiring approval', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const result = await finish(owner, displayInvocation('list', { messageId: 2 }), 'display-missing', 'media.display');
        expect(result).toMatchObject({ state: 'error', error: { code: 'validation', retryable: false } });
        expect(result.requiresReview).not.toBe(true);
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect((await browserResource(owner, 'display-missing-approved', 'macro.snapshot')).status).toBe(200);
    });
    test('media.display rejects an array extra container rather than returning a display JSON cannot retain', async () => {
        const chat = await prepare(); chat.rows[1].extra = [];
        fs.writeFileSync(chat.file, chat.rows.map(row => JSON.stringify(row)).join('\n') + '\n');
        const { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const result = await finish(owner, displayInvocation('gallery'), 'display-array-extra', 'media.display');
        expect(result).toMatchObject({ state: 'error', error: { code: 'validation', retryable: false } });
        expect(result.requiresReview).not.toBe(true); expect(fs.readFileSync(chat.file)).toEqual(before);
        expect((await browserResource(owner, 'display-array-extra-approved', 'macro.snapshot')).status).toBe(200);
    });
    test.each(['transcript', 'source'])('media.display rejects approved %s drift before admission', async change => {
        const chat = await prepare(), { owner } = await admitted(chat.selection);
        if (change === 'transcript') fs.appendFileSync(chat.file, '\n ');
        else fs.appendFileSync(path.join(extension, 'index.js'), '\n// display source needs review');
        const before = fs.readFileSync(chat.file);
        const result = await browserResource(owner, 'display-drift', 'media.display', displayInvocation('list'));
        expect(result.status).toBe(409); expect(result.body.error.details).toMatchObject({ requiresReview: true });
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test.each([['character', 'accepted'], ['character', 'unknown'], ['shared-group', 'accepted'], ['shared-group', 'unknown']])('media.display fences %s writes behind a %s generation', async (kind, status) => {
        const chat = kind === 'character' ? await prepare() : await selectedGroupChat();
        const { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const created = createGeneration({ handle: session.handle, characterId: kind === 'character' ? chat.selection.characterId : 'display-another-group', chatId: chat.selection.chatId,
            targetKind: kind === 'character' ? 'character' : 'group', clientRequestId: 'display-generation-fence', type: 'normal', directories });
        if (status === 'unknown') fail(created.record, 'unknown', 'Unresolved provider result');
        const args = displayInvocation('list'), result = await finish(owner, args, 'display-fenced', 'media.display');
        expect(result).toMatchObject({ state: 'error', error: { code: 'conflict', message: expect.stringContaining(status === 'unknown' ? 'unresolved generation' : 'active generation'), retryable: false } });
        expect(result.requiresReview).not.toBe(true);
        expect((await browserResource(owner, 'display-fenced-repeat', 'media.display', args)).body.result).toEqual(result);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test.each(['bytes', 'active fence'])('media.display rechecks %s inside atomic publication without overwriting raw state', async change => {
        const chat = await prepare(), original = fs.readFileSync(chat.file, 'utf8');
        let expected = original, publications = 0;
        const host = { session: () => session, selection: () => chat.selection, assertActive() {},
            emit() { throw new Error('Display switching must not emit an event'); },
            publishNativeEffect(publish) {
                publications++;
                if (change === 'bytes') {
                    expected = original.replace(':', ' : ');
                    fs.writeFileSync(chat.file, expected);
                } else createGeneration({ handle: session.handle, characterId: chat.selection.characterId, chatId: chat.selection.chatId,
                    targetKind: 'character', clientRequestId: 'display-publication-fence', type: 'normal', directories });
                publish();
            } };
        expect(() => publishNativeBrowserMediaDisplay(host, 0, 'list')).toThrow(expect.objectContaining({ status: 409, code: 'conflict' }));
        expect(publications).toBe(1);
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(expected);
    });
    const captionInvocation = (caption, fields = {}) => ({ invocationId: crypto.randomUUID(), messageId: 0, mediaIndex: fields.mediaIndex ?? 0, caption, ...fields });
    test('media.caption writes only the selected media title, preserves opaque bytes and retires the realm on real change', async () => {
        const chat = await prepare();
        chat.rows[1].extra.media[0].title = 'Old caption';
        chat.rows[1].extra.media[1].vendor = { keep: 'second' };
        const prefix = '\ufeff' + JSON.stringify(chat.rows[0]).replace(':', ' : ') + '\r\n \t\r\n';
        const suffix = '\r\n' + JSON.stringify(chat.rows[2]).replace(':', ' : ') + '\n\r\n';
        fs.writeFileSync(chat.file, prefix + JSON.stringify(chat.rows[1]) + suffix);
        const expected = structuredClone(chat.rows[1]);
        expected.extra.media[0].title = 'A <b>literal</b> {{macro}} caption';
        const { owner } = await admitted(chat.selection), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const args = captionInvocation(expected.extra.media[0].title), before = fs.readFileSync(chat.file, 'utf8');
        const result = await finish(owner, args, 'caption-publish', 'media.caption');
        expect(result).toMatchObject({ state: 'done', result: expected.extra.media[0].title, requiresReview: true });
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(prefix + JSON.stringify(expected) + suffix);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(JSON.stringify(result)).not.toContain(privateKey);
        expect((await browserResource(owner, 'caption-observe', 'slash.poll', { invocationId: args.invocationId })).body.result).toEqual(result);
        expect((await browserResource(owner, 'caption-repeat', 'media.caption', args)).status).toBe(409);
        expect((await browserResource(owner, 'caption-late-data', 'macro.snapshot')).status).toBe(409);
        expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(prefix + JSON.stringify(expected) + suffix);
        expect(before).not.toBe(fs.readFileSync(chat.file, 'utf8'));
    });
    test('media.caption writes the second media entry without touching sibling entries or metadata', async () => {
        const chat = await prepare();
        chat.rows[1].extra.media[1].vendor = { keep: ['原文', null, 7] };
        const header = '\ufeff' + JSON.stringify(chat.rows[0]) + '\r\n';
        fs.writeFileSync(chat.file, header + JSON.stringify(chat.rows[1]) + '\n' + JSON.stringify(chat.rows[2]) + '\n');
        const expected = structuredClone(chat.rows[1]);
        expected.extra.media[1].title = '第二张图';
        const { owner } = await admitted(chat.selection);
        const result = await finish(owner, captionInvocation('第二张图', { mediaIndex: 1 }), 'caption-second', 'media.caption');
        expect(result).toMatchObject({ state: 'done', result: '第二张图', requiresReview: true });
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(header + JSON.stringify(expected) + '\n' + JSON.stringify(chat.rows[2]) + '\n');
    });
    test('media.caption no-op retains the grant and durable receipt without changing bytes', async () => {
        const chat = await prepare();
        chat.rows[1].extra.media[0].title = 'Already captioned';
        writeChat(chat.file, chat.rows);
        const { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const args = captionInvocation('Already captioned'), result = await finish(owner, args, 'caption-noop', 'media.caption');
        expect(result).toMatchObject({ state: 'done', result: 'Already captioned' });
        expect(result.requiresReview).not.toBe(true);
        expect((await browserResource(owner, 'caption-noop-repeat', 'media.caption', args)).body.result).toEqual(result);
        expect((await browserResource(owner, 'caption-noop-conflict', 'media.caption', { ...args, caption: 'Different' })).status).toBe(409);
        expect((await browserResource(owner, 'caption-noop-approved', 'macro.snapshot')).status).toBe(200);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test('media.caption preserves shared group rows and descriptors and rejects headerless/unselected chats', async () => {
        const chat = await selectedGroupChat({ headerless: false });
        const member = { name: 'Member-1', is_user: false, original_avatar: 'Member-1.png', mes: 'Group caption row', vendor: { keep: true },
            extra: { media_index: 0, opaque: { keep: 2 }, media: [{ type: 'image', url: '/user/images/g1.png', title: 'old', vendor: { keep: 1 } }, { type: 'image', url: '/user/images/g2.png' }] } };
        chat.rows.push(member);
        const otherFile = path.join(directories.groups, 'caption-shared-group.json');
        fs.writeFileSync(otherFile, JSON.stringify({ ...chat.group, name: 'Shared caption reference' }));
        const prefix = '\ufeff' + chat.rows.slice(0, -1).map(row => JSON.stringify(row).replace(':', ' : ')).join('\r\n') + '\r\n \t\n';
        fs.writeFileSync(chat.file, prefix + JSON.stringify(chat.rows.at(-1)) + '\r\n');
        const descriptor = fs.readFileSync(chat.groupFile), other = fs.readFileSync(otherFile);
        const { owner } = await admitted(chat.selection), expected = structuredClone(chat.rows.at(-1));
        expected.extra.media[0].title = 'Group caption';
        const result = await finish(owner, captionInvocation('Group caption', { messageId: chat.rows.length - 2 }), 'caption-group', 'media.caption');
        expect(result).toMatchObject({ state: 'done', result: 'Group caption', requiresReview: true });
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(prefix + JSON.stringify(expected) + '\r\n');
        expect(fs.readFileSync(chat.groupFile)).toEqual(descriptor);
        expect(fs.readFileSync(otherFile)).toEqual(other);
        expect(result).toMatchObject({ state: 'done', result: 'Group caption', requiresReview: true });
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(prefix + JSON.stringify(expected) + '\r\n');
        expect(fs.readFileSync(chat.groupFile)).toEqual(descriptor);
        expect(fs.readFileSync(otherFile)).toEqual(other);
    });
    test('media.caption requires explicit data approval', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection, ['dom', 'network']), before = fs.readFileSync(chat.file);
        expect((await browserResource(owner, 'caption-denied', 'media.caption', captionInvocation('Denied'))).status).toBe(403);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test.each([
        ['UUID', { invocationId: 'not-a-uuid' }], ['missing UUID', { invocationId: undefined }],
        ['message negative', { messageId: -1 }], ['message fractional', { messageId: 0.5 }], ['message string', { messageId: '0' }], ['message missing', { messageId: undefined }],
        ['mediaIndex negative', { mediaIndex: -1 }], ['mediaIndex fractional', { mediaIndex: 0.5 }], ['mediaIndex string', { mediaIndex: '0' }], ['mediaIndex missing', { mediaIndex: undefined }],
        ['mediaIndex bool', { mediaIndex: true }],
        ['caption missing', { caption: undefined }], ['caption null', { caption: null }], ['caption number', { caption: 3 }], ['caption array', { caption: ['x'] }],
        ['caption oversized', { caption: 'x'.repeat(4097) }], ['unknown field', { path: 'another-chat.jsonl' }], ['candidate row', { message: { mes: 'Must not overwrite' } }],
    ])('media.caption rejects invalid %s without publishing or retiring approval', async (_label, fields) => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const args = { ...captionInvocation('ok'), ...fields };
        if (!('caption' in fields)) args.caption = 'ok';
        expect((await browserResource(owner, 'caption-invalid', 'media.caption', args)).status).toBe(400);
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect((await browserResource(owner, 'caption-invalid-approved', 'macro.snapshot')).status).toBe(200);
    });
    test('media.caption rejects an out-of-range mediaIndex at publication without writing or retiring approval', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const result = await finish(owner, captionInvocation('ok', { mediaIndex: 5 }), 'caption-out-of-range', 'media.caption');
        expect(result).toMatchObject({ state: 'error', error: { code: 'validation', retryable: false } });
        expect(result.requiresReview).not.toBe(true);
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect((await browserResource(owner, 'caption-out-of-range-approved', 'macro.snapshot')).status).toBe(200);
    });
    test.each([
        ['missing message', chat => { chat.rows.splice(1, 1); }],
        ['array extra', chat => { chat.rows[1].extra = []; }],
        ['null extra', chat => { chat.rows[1].extra = null; }],
        ['missing media', chat => { delete chat.rows[1].extra.media; }],
        ['non-array media', chat => { chat.rows[1].extra.media = 'legacy'; }],
        ['scalar entry', chat => { chat.rows[1].extra.media[0] = 'image.png'; }],
    ])('media.caption rejects %s without retiring approval', async (label, mutate) => {
        const chat = await selectedChat();
        chat.rows[0].vendorHeader = { keep: true, secret: privateKey };
        chat.rows[1] = gallery();
        chat.rows.push({ name: 'Browser test', is_user: true, mes: 'Unrelated sibling', extra: { opaque: privateKey } });
        mutate(chat);
        writeChat(chat.file, chat.rows);
        const inserted = chat.rows.findIndex(row => row && row.mes === 'Gallery message') - 1;
        const { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const result = await finish(owner, captionInvocation('Caption', { messageId: inserted >= 0 ? inserted : 1 }), 'caption-malformed', 'media.caption');
        expect(result).toMatchObject({ state: 'error', error: { code: 'validation', retryable: false } });
        expect(result.requiresReview).not.toBe(true);
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect((await browserResource(owner, 'caption-malformed-approved', 'macro.snapshot')).status).toBe(200);
        await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true });
    });
    test.each(['transcript', 'source'])('media.caption rejects approved %s drift before admission', async change => {
        const chat = await prepare(), { owner } = await admitted(chat.selection);
        if (change === 'transcript') fs.appendFileSync(chat.file, '\n ');
        else fs.appendFileSync(path.join(extension, 'index.js'), '\n// caption source needs review');
        const before = fs.readFileSync(chat.file);
        const result = await browserResource(owner, 'caption-drift', 'media.caption', captionInvocation('Caption'));
        expect(result.status).toBe(409); expect(result.body.error.details).toMatchObject({ requiresReview: true });
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test.each([['character', 'accepted'], ['character', 'unknown'], ['shared-group', 'accepted'], ['shared-group', 'unknown']])('media.caption fences %s writes behind a %s generation', async (kind, status) => {
        const chat = kind === 'character' ? await prepare() : await selectedGroupChat();
        if (kind === 'character') {
            chat.rows[1].extra = { ...chat.rows[1].extra, media_index: 0, media: [{ type: 'image', url: '/user/images/g1.png' }] };
        } else {
            chat.rows[0] = { name: 'Member-0', original_avatar: 'Member-0.png', is_user: false, mes: 'Reviewed group message', extra: { media_index: 0, media: [{ type: 'image', url: '/user/images/g1.png' }] } };
        }
        writeChat(chat.file, chat.rows);
        const { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const created = createGeneration({ handle: session.handle, characterId: kind === 'character' ? chat.selection.characterId : 'caption-another-group', chatId: chat.selection.chatId,
            targetKind: kind === 'character' ? 'character' : 'group', clientRequestId: 'caption-generation-fence', type: 'normal', directories });
        if (status === 'unknown') fail(created.record, 'unknown', 'Unresolved provider result');
        const args = captionInvocation('Fenced', { messageId: kind === 'character' ? chat.rows.length - 2 : 0 }), result = await finish(owner, args, 'caption-fenced', 'media.caption');
        expect(result).toMatchObject({ state: 'error', error: { code: 'conflict', retryable: false } });
        expect(result.error.message).toContain(status === 'unknown' ? 'unresolved generation' : 'active generation');
        expect(result.requiresReview).not.toBe(true);
        expect((await browserResource(owner, 'caption-fenced-repeat', 'media.caption', args)).body.result).toEqual(result);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test('media.caption retains unknown publication certainty and never replays a failed atomic save', async () => {
        const chat = await prepare(), original = fs.readFileSync(chat.file, 'utf8');
        let expected = original, publications = 0;
        const host = { session: () => session, selection: () => chat.selection, assertActive() {},
            emit() { throw new Error('Caption editing must not emit an event'); },
            publishNativeEffect(publish) {
                publications++;
                expected = original.replace(':', ' : ');
                fs.writeFileSync(chat.file, expected);
                publish();
            } };
        expect(() => publishNativeBrowserMediaCaption(host, 0, 0, 'Changed')).toThrow();
        expect(publications).toBe(1);
        expect(fs.readFileSync(chat.file, 'utf8')).not.toBe(original);
        const { owner } = await admitted(chat.selection);
        const args = captionInvocation('Changed');
        createGeneration({ handle: session.handle, characterId: chat.selection.characterId, chatId: chat.selection.chatId,
            targetKind: 'character', clientRequestId: 'caption-change-fence', type: 'normal', directories });
        const result = await finish(owner, args, 'caption-unknown', 'media.caption');
        expect(result).toMatchObject({ state: 'error', error: { code: 'conflict' } });
        expect(result.requiresReview).not.toBe(true);
        expect((await browserResource(owner, 'caption-unknown-repeat', 'media.caption', args)).body.result).toEqual(result);
        expect(fs.readFileSync(chat.file, 'utf8')).not.toBe(original);
    });
    test('media.caption rejects late browser replies and duplicate request identities without a second write', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection);
        const args = captionInvocation('First'), first = await finish(owner, args, 'caption-dup', 'media.caption');
        expect(first).toMatchObject({ state: 'done', result: 'First', requiresReview: true });
        const saved = fs.readFileSync(chat.file);
        expect((await browserResource(owner, 'caption-dup', 'media.caption', args)).status).toBe(409);
        expect((await browserResource(owner, 'caption-dup-late', 'media.caption', { ...args, caption: 'Second' })).status).toBe(409);
        expect(fs.readFileSync(chat.file)).toEqual(saved);
    });
    test.each([['left', 0, 2], ['right', 1, 0], ['right', 0, 1]])('persists %s gallery selection %s to %s with complete callback metadata and exact unrelated bytes', async (direction, current, next) => {
        const chat = await prepare();
        chat.rows[1].extra.media_index = current;
        if (next === 2) chat.rows[1].extra.media.push({ type: 'image', url: '/user/images/last.png' });
        const header = JSON.stringify(chat.rows[0], null, 0).replace(':', ' : ');
        const sibling = JSON.stringify(chat.rows[2]).replace(':', ' : ');
        const prefix = header + '\r\n \t\r\n', suffix = '\r\n' + sibling + '\n\r\n';
        fs.writeFileSync(chat.file, prefix + JSON.stringify(chat.rows[1]) + suffix);
        const { owner } = await admitted(chat.selection), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const candidate = structuredClone(chat.rows[1]);
        candidate.mes = 'Source IMAGE_SWIPED changed text'; candidate.name = 'Source callback name';
        candidate.extra.media_index = next; candidate.extra.callback = { opaque: ['retained', { deep: true }] };
        candidate.vendor.callback = 'Full raw row';
        candidate.extra.media[0].vendor.callback = 'Attachment opaque mutation';
        const args = invocation(candidate, { direction });
        const result = await finish(owner, args, 'gallery-publish');
        expect(result).toMatchObject({ state: 'done', result: String(next), requiresReview: true });
        expect(JSON.stringify(result)).not.toContain(privateKey);
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(prefix + JSON.stringify(candidate) + suffix);
        expect(JSON.parse(fs.readFileSync(chat.file, 'utf8').split('\n')[2]).swipe_info).toEqual(chat.rows[1].swipe_info);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect((await browserResource(owner, 'gallery-observe', 'slash.poll', { invocationId: args.invocationId })).body.result).toEqual(result);
        expect((await browserResource(owner, 'gallery-repeat', 'media.navigate', args)).status).toBe(409);
        expect((await browserResource(owner, 'gallery-late-data', 'macro.snapshot')).status).toBe(409);
        expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(prefix + JSON.stringify(candidate) + suffix);
    });
    test.each([true, false])('preserves group shared-chat rows, descriptors and header framing (headerless=%s)', async headerless => {
        const chat = await selectedGroupChat({ headerless });
        const offset = headerless ? 0 : 1;
        chat.rows[offset].extra = { opaque: 'historical first row' };
        chat.rows.push({ ...gallery(), name: 'Member-1', original_avatar: 'Member-1.png' });
        const otherFile = path.join(directories.groups, 'another-group.json');
        fs.writeFileSync(otherFile, JSON.stringify({ ...chat.group, name: 'Shared reference' }));
        const prefix = chat.rows.slice(0, -1).map(row => JSON.stringify(row).replace(':', ' : ')).join('\r\n') + '\r\n';
        fs.writeFileSync(chat.file, prefix + JSON.stringify(chat.rows.at(-1)) + '\n');
        const groupBefore = fs.readFileSync(chat.groupFile), otherBefore = fs.readFileSync(otherFile);
        const { owner } = await admitted(chat.selection), candidate = structuredClone(chat.rows.at(-1));
        candidate.extra.media_index = 1; candidate.extra.listener = { retained: true };
        const result = await finish(owner, invocation(candidate, { messageId: 1 }));
        expect(result).toMatchObject({ state: 'done', result: '1', requiresReview: true });
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(prefix + JSON.stringify(candidate) + '\n');
        expect(fs.readFileSync(chat.groupFile)).toEqual(groupBefore);
        expect(fs.readFileSync(otherFile)).toEqual(otherBefore);
        const saved = fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(saved[0]).toEqual(chat.rows[0]);
        expect(saved.at(-1)).toEqual(candidate);
        expect(Object.hasOwn(saved[0], 'chat_metadata')).toBe(!headerless);
    });
    test('retains a no-op grant and a permanent invocation receipt without accepting a conflicting payload', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const args = invocation(chat.rows[1]);
        const result = await finish(owner, args, 'gallery-noop');
        expect(result).toMatchObject({ state: 'done', result: '0' });
        expect(result.requiresReview).not.toBe(true);
        expect((await browserResource(owner, 'gallery-noop-repeat', 'media.navigate', args)).body.result).toEqual(result);
        expect((await browserResource(owner, 'gallery-noop-conflict', 'media.navigate', { ...args, direction: 'left' })).status).toBe(409);
        const changed = structuredClone(args); changed.message.extra.opaque = { mustNotPublish: true };
        expect((await browserResource(owner, 'gallery-noop-conflicting-row', 'media.navigate', changed)).status).toBe(409);
        expect((await browserResource(owner, 'gallery-noop-approved', 'macro.snapshot')).status).toBe(200);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test('requires explicit data approval before admitting raw media row writes', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection, ['dom', 'network']), before = fs.readFileSync(chat.file);
        const args = invocation(chat.rows[1]); args.message.extra.media_index = 1;
        expect((await browserResource(owner, 'gallery-no-data', 'media.navigate', args)).status).toBe(403);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test.each(['transcript', 'source'])('rejects navigation after the approved %s changes without publishing a candidate', async change => {
        const chat = await prepare(), { owner } = await admitted(chat.selection);
        const args = invocation(chat.rows[1]); args.message.extra.media_index = 1;
        if (change === 'transcript') fs.appendFileSync(chat.file, '\n ');
        else fs.appendFileSync(path.join(extension, 'index.js'), '\n// newly reviewed source required');
        const before = fs.readFileSync(chat.file);
        const result = await browserResource(owner, 'gallery-plan-drift', 'media.navigate', args);
        expect(result.status).toBe(409); expect(result.body.error.details).toMatchObject({ requiresReview: true });
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test.each([['character', 'accepted'], ['character', 'unknown'], ['shared-group', 'accepted'], ['shared-group', 'unknown']])('fences %s navigation behind a %s generation outcome', async (kind, status) => {
        const chat = kind === 'character' ? await prepare() : await selectedGroupChat();
        const messageId = 0, offset = kind === 'character' ? 1 : 0;
        if (kind !== 'character') { chat.rows[offset] = { ...chat.rows[offset], ...gallery() }; writeChat(chat.file, chat.rows); }
        const { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const created = createGeneration({ handle: session.handle, characterId: kind === 'character' ? chat.selection.characterId : 'another-group', chatId: chat.selection.chatId,
            targetKind: kind === 'character' ? 'character' : 'group', clientRequestId: 'gallery-generation-fence', type: 'normal', directories });
        if (status === 'unknown') fail(created.record, 'unknown', 'Unresolved provider result');
        const args = invocation(chat.rows[offset], { messageId }); args.message.extra.media_index = 1;
        const result = await finish(owner, args, 'gallery-generation-blocked');
        expect(result).toMatchObject({ state: 'error', error: { code: 'conflict', message: expect.stringContaining(status === 'unknown' ? 'unresolved generation' : 'active generation'), retryable: false } });
        expect(result.requiresReview).not.toBe(true);
        expect((await browserResource(owner, 'gallery-generation-observe', 'slash.poll', { invocationId: args.invocationId })).body.result).toEqual(result);
        expect((await browserResource(owner, 'gallery-generation-repeat', 'media.navigate', args)).body.result).toEqual(result);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test.each([
        ['UUID', args => { args.invocationId = 'not-a-uuid'; }],
        ['negative messageId', args => { args.messageId = -1; }],
        ['fractional messageId', args => { args.messageId = 0.5; }],
        ['string messageId', args => { args.messageId = '0'; }],
        ['direction', args => { args.direction = 'next'; }],
        ['extra request fields', args => { args.path = 'another-chat.jsonl'; }],
        ['header injection', args => { args.message.chat_metadata = {}; }],
        ['missing mes', args => { delete args.message.mes; }],
        ['non-string mes', args => { args.message.mes = 1; }],
        ['null extra', args => { args.message.extra = null; }],
        ['array extra', args => { args.message.extra = []; }],
        ['missing media', args => { delete args.message.extra.media; }],
        ['empty media', args => { args.message.extra.media = []; }],
        ['malformed media', args => { args.message.extra.media = [null]; }],
        ['missing media URL', args => { args.message.extra.media = [{}]; }],
        ['missing index', args => { delete args.message.extra.media_index; }],
        ['negative index', args => { args.message.extra.media_index = -1; }],
        ['fractional index', args => { args.message.extra.media_index = 0.5; }],
        ['out-of-range index', args => { args.message.extra.media_index = 2; }],
        ['string index', args => { args.message.extra.media_index = '1'; }],
    ])('rejects invalid %s without changing chat bytes or retiring approval', async (_label, mutate) => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const args = invocation(chat.rows[1]); mutate(args);
        expect((await browserResource(owner, 'gallery-invalid', 'media.navigate', args)).status).toBe(400);
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect((await browserResource(owner, 'gallery-valid-after-invalid', 'macro.snapshot')).status).toBe(200);
    });
    test('rejects a nonexistent selected message without treating it as a no-op publication', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const args = invocation(chat.rows[1], { messageId: 2 });
        const result = await finish(owner, args, 'gallery-missing-row');
        expect(result).toMatchObject({ state: 'error', error: { code: 'validation', retryable: false } });
        expect(result.requiresReview).not.toBe(true);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test('accepts exactly the 2 MiB raw mutation budget and rejects the next UTF-8 byte without truncation', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const args = invocation(chat.rows[1]); args.message.extra.media_index = 1; args.message.callbackPayload = '';
        const padding = 2 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(args));
        args.message.callbackPayload = 'é'.repeat(Math.floor(padding / 2)) + (padding % 2 ? 'x' : '');
        const oversized = structuredClone(args); oversized.message.callbackPayload += 'x';
        expect((await browserResource(owner, 'gallery-oversized', 'media.navigate', oversized)).status).toBe(400);
        expect(fs.readFileSync(chat.file)).toEqual(before);
        const result = await finish(owner, args, 'gallery-exact-budget');
        expect(result).toMatchObject({ state: 'done', result: '1', requiresReview: true });
        expect(JSON.parse(fs.readFileSync(chat.file, 'utf8').split('\n')[1])).toEqual(args.message);
    });
    test('rejects non-JSON raw row values without invoking accessors or silently stripping callback fields', async () => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const controller = new AbortController();
        const service = createBrowserSlashService({ session, request: {}, identity: identity(owner), selection: chat.selection, signal: controller.signal, assertActive() {} });
        let invoked = 0;
        const invalidValues = [undefined, () => 'must not run', Number.NaN, Infinity, new Date(), 1n,
            [, 'sparse'], Object.assign([], { opaque: true }), Object.defineProperty({}, 'hidden', { value: 'must not disappear' }),
            { [Symbol('opaque')]: true }, Object.defineProperty({}, 'accessor', { enumerable: true, get() { invoked++; return true; } }),
            { toJSON() { invoked++; return {}; } }];
        const cyclic = {}; cyclic.self = cyclic; invalidValues.push(cyclic);
        invalidValues.push(Object.setPrototypeOf([], { toJSON() { invoked++; return []; } }));
        let nested = {}; for (let depth = 0; depth < 65; depth++) nested = { nested }; invalidValues.push(nested);
        invalidValues.push(Array(100000).fill(null));
        try {
            for (const value of invalidValues) {
                const args = invocation(chat.rows[1]); args.message.vendor.callbackValue = value;
                await expect(service.dispatch('media.navigate', args)).rejects.toMatchObject({ status: 400, code: 'validation' });
            }
        } finally { service.dispose(); controller.abort(); }
        expect(invoked).toBe(0);
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect((await browserResource(owner, 'gallery-json-rejected-still-approved', 'macro.snapshot')).status).toBe(200);
    });
    test.each(['media.navigate', 'media.display', 'messages.visibility'])('%s retains unknown publication certainty and never replays a failed atomic save', async operation => {
        const chat = await prepare(), { owner } = await admitted(chat.selection), before = fs.readFileSync(chat.file);
        const args = operation === 'messages.visibility' ? visibilityInvocation([0, 1]) : operation === 'media.display' ? displayInvocation('list') : invocation(chat.rows[1]);
        if (operation === 'media.navigate') args.message.extra.media_index = 1;
        const rename = fs.renameSync; let attempts = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === chat.file) { attempts++; throw Object.assign(new Error('Media publication failed'), { code: 'EIO' }); }
            return rename(source, destination);
        });
        const result = await finish(owner, args, 'gallery-failed-save', operation);
        expect(result).toMatchObject({ state: 'error', requiresReview: true, error: { code: 'unknown', requiresReview: true, retryable: false } });
        expect((await browserResource(owner, 'gallery-failed-observe', 'slash.poll', { invocationId: args.invocationId })).body.result).toEqual(result);
        expect((await browserResource(owner, 'gallery-failed-repeat', operation, args)).status).toBe(409);
        expect(attempts).toBe(1);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
});

describe('owned browser execution HTTP contract', () => {
    test('inspects exact package/script bytes without executing or granting them', async () => {
        const plan = await inspected();
        expect(plan.plan.bundleDigest).toMatch(/^[a-f0-9]{64}$/);
        expect(plan.scripts).toEqual([expect.objectContaining({ id: 'reviewed-script', name: 'Reviewed script', content: "console.info('browser script');" })]);
        expect(plan.grant.plan).toBeNull(); expect(plan.owner).toBeNull();
        expect(plan.availableCapabilities).toEqual(['dom', 'network', 'data', 'audio', 'generation', 'send', 'live-chat', 'persona-auto', 'files', 'downloads']);
        expect((await request('/capabilities')).body.resources.tavernHelperBrowserRuntime).toBe(true);
        const status = await request('/tavern-helper/runtime');
        expect(status.body).toMatchObject({ mode: 'browser', active: false, browser: null });
        const start = await request('/tavern-helper/browser/start', 'POST', { admissionId: crypto.randomUUID(), expectedGrantRevision: plan.grant.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection });
        expect(start.status).toBe(409); expect(readBrowserExecutionOwner(session)).toBeNull();
        expect(JSON.stringify([plan, status.body])).not.toContain(privateKey);
    });

    test.each([
        ['DOM', ['network', 'data']],
        ['network', ['dom', 'data']],
    ])('rejects browser approval without explicit %s permission [required-browser-grant]', async (_missing, capabilities) => {
        const plan = await inspected();
        const rejected = await request('/tavern-helper/browser/grant', 'PUT', {
            expectedRevision: plan.grant.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection,
            confirmExecution: true, capabilities,
        });
        expect(rejected.status).toBe(422);
        expect(rejected.body.error.message).toContain('explicit dom and network approval');
        expect((await request('/tavern-helper/browser/plan')).body.grant.plan).toBeNull();
        expect(readBrowserExecutionOwner(session)).toBeNull();
    });

    test('rejects audio approval without independent account-data approval', async () => {
        const plan = await inspected();
        const rejected = await request('/tavern-helper/browser/grant', 'PUT', {
            expectedRevision: plan.grant.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection,
            confirmExecution: true, capabilities: ['dom', 'network', 'audio'],
        });
        expect(rejected.status).toBe(422);
        expect(rejected.body.error.message).toContain('audio');
        expect((await request('/tavern-helper/browser/plan')).body.grant.plan).toBeNull();
        expect(readBrowserExecutionOwner(session)).toBeNull();
    });

    test('keeps every audio operation denied when data is approved but audio is not', async () => {
        const chat = await selectedChat();
        const fixture = await admitted(chat.selection, ['dom', 'network', 'data']);
        for (const [operation, args] of [
            ['audio.snapshot', {}],
            ['audio.settings.save', { expectedRevision: '0'.repeat(64), enabled: true }],
            ['audio.playlist.save', { expectedRevision: '0'.repeat(64), channel: 'bgm', playlist: [] }],
            ['audio.command', { action: 'pause', channel: 'bgm' }],
        ]) {
            const denied = await browserResource(fixture.owner, `audio-without-audio-approval-${operation}`, operation, args);
            expect(denied.status).toBe(403);
            expect(denied.body.error.code).toBe('confirmation_required');
            expect(denied.body).not.toHaveProperty('result');
        }
    });

    test('returns approved audio snapshots and revision-checks settings and playlist saves', async () => {
        const chat = await selectedChat();
        const fixture = await admitted(chat.selection, ['dom', 'network', 'data', 'audio']);
        const owner = fixture.owner;
        const snapshot = await browserResource(owner, 'audio-snapshot', 'audio.snapshot');
        expect(snapshot.status).toBe(200);
        expect(snapshot.body.result).toMatchObject({
            settings: { revision: expect.stringMatching(/^[a-f0-9]{64}$/), bgm: expect.any(Object), ambient: expect.any(Object) },
            playlist: { revision: expect.stringMatching(/^[a-f0-9]{64}$/), bgm: [], ambient: [] },
            current: { bgm: expect.any(Object), ambient: expect.any(Object) },
        });
        const settingsRevision = snapshot.body.result.settings.revision;
        const settingsSave = await browserResource(owner, 'audio-settings-save', 'audio.settings.save', { expectedRevision: settingsRevision, bgm: { volume: 61 } });
        expect(settingsSave.status).toBe(200);
        expect(settingsSave.body).toMatchObject({ status: 'done', result: { revision: expect.stringMatching(/^[a-f0-9]{64}$/), bgm: { volume: 61 } } });
        expect(settingsSave.body.result.revision).not.toBe(settingsRevision);
        const refreshed = await browserResource(owner, 'audio-settings-refreshed', 'audio.snapshot');
        expect(refreshed.body.result.settings).toMatchObject({ revision: settingsSave.body.result.revision, bgm: { volume: 61 } });
        const staleSettings = await browserResource(owner, 'audio-settings-stale', 'audio.settings.save', { expectedRevision: settingsRevision, bgm: { volume: 62 } });
        expect(staleSettings.body).toMatchObject({ status: 'done', error: { code: 'conflict' } });

        const playlistRevision = snapshot.body.result.playlist.revision;
        const stalePlaylist = await browserResource(owner, 'audio-playlist-stale', 'audio.playlist.save', {
            expectedRevision: '0'.repeat(64), channel: 'bgm', playlist: [{ title: 'Stale tone', url: '/stale-tone.ogg' }],
        });
        expect(stalePlaylist.body).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        const playlistSave = await browserResource(owner, 'audio-playlist-save', 'audio.playlist.save', {
            expectedRevision: playlistRevision, channel: 'bgm', playlist: [{ title: 'Approved tone', url: '/approved-tone.ogg' }], operation: 'replace',
        });
        expect(playlistSave.status).toBe(200);
        expect(playlistSave.body).toMatchObject({ status: 'done', result: { revision: expect.stringMatching(/^[a-f0-9]{64}$/), bgm: [{ title: 'Approved tone', url: '/approved-tone.ogg' }], requiresReview: true } });
        expect(playlistSave.body.result.revision).not.toBe(playlistRevision);
        const savedRows = fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(row => JSON.parse(row));
        expect(savedRows[0].chat_metadata).toMatchObject({ opaque: true, tavern_helper: { bgm: [{ title: 'Approved tone', url: '/approved-tone.ogg' }] } });
        expect(savedRows.slice(1)).toEqual(chat.rows.slice(1));
        expect((await browserResource(owner, 'audio-after-playlist-review', 'audio.snapshot')).status).toBe(409);
    });

    test('browser load requires a track and returns paused native acknowledgement without changing playlist', async () => {
        const chat = await selectedChat(), { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'audio']);
        const registration = (await request('/tavern-helper/audio/player', 'POST', chat.selection)).body;
        const before = fs.readFileSync(chat.file), track = { title: 'Loaded', url: '/loaded.wav' };
        for (const [index, args] of [{ action: 'load', channel: 'bgm' }, { action: 'load', channel: 'bgm', track, progress: 0 }, { action: 'load', channel: 'bgm', track, importTracks: [track] }].entries()) expect((await browserResource(owner, `load-invalid-${index}`, 'audio.command', args)).status).toBe(400);
        const pending = browserResource(owner, 'load-once', 'audio.command', { action: 'load', channel: 'bgm', track });
        let command;
        for (let attempt = 0; attempt < 100; attempt++) {
            const empty = { src: '', title: '', playing: false, progress: 0 };
            command = (await request('/tavern-helper/audio/player/poll', 'POST', { playerId: registration.playerId, configurationVersion: 1, telemetry: { bgm: empty, ambient: empty } })).body.commands[0];
            if (command) break; await new Promise(resolve => setTimeout(resolve, 2));
        }
        expect(command).toMatchObject({ action: 'load', channel: 'bgm', track });
        expect((await request('/tavern-helper/audio/player/ack', 'POST', { playerId: registration.playerId, commandId: command.id, ok: true, current: { src: track.url, title: '', playing: false, progress: 0 } })).status).toBe(200);
        expect((await pending).body).toMatchObject({ status: 'done', result: { current: { bgm: { src: track.url, playing: false } } } });
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test('validates browser seek percentages and returns actual native receipts without persistence', async () => {
        const chat = await selectedChat();
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'audio']);
        const registration = (await request('/tavern-helper/audio/player', 'POST', chat.selection)).body;
        const before = fs.readFileSync(chat.file);
        for (const [index, command] of [
            ...[undefined, null, '50', -1, 101].map(progress => ({ action: 'seek', channel: 'bgm', ...(progress === undefined ? {} : { progress }) })),
            { action: 'seek', channel: 'bgm', progress: 50, track: { title: 'X', url: '/x' } },
            { action: 'seek', channel: 'bgm', progress: 50, importTracks: [] },
            { action: 'pause', channel: 'bgm', progress: 0 },
        ].entries()) expect((await browserResource(owner, `seek-invalid-${index}`, 'audio.command', command)).status).toBe(400);
        const empty = { src: '', title: '', playing: false, progress: 0 };
        for (const progress of [0, 50, 100]) {
            const args = { action: 'seek', channel: 'bgm', progress };
            const pending = browserResource(owner, `seek-${progress}`, 'audio.command', args);
            let delivered;
            for (let attempt = 0; attempt < 100; attempt++) {
                delivered = (await request('/tavern-helper/audio/player/poll', 'POST', { playerId: registration.playerId, configurationVersion: 1, telemetry: { bgm: empty, ambient: empty } })).body.commands;
                if (delivered.length) break;
                await new Promise(resolve => setTimeout(resolve, 2));
            }
            expect(delivered).toEqual([expect.objectContaining(args)]);
            const current = { src: '/track.wav', title: '', playing: false, progress };
            expect((await request('/tavern-helper/audio/player/ack', 'POST', { playerId: registration.playerId, commandId: delivered[0].id, ok: true, current })).status).toBe(200);
            const result = await pending;
            expect(result.body).toMatchObject({ status: 'done', result: { current: { bgm: current } } });
            expect((await browserResource(owner, `seek-${progress}`, 'audio.command', args)).body).toEqual(result.body);
        }
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test('does not report audio playback success without an attached native player', async () => {
        const chat = await selectedChat();
        const fixture = await admitted(chat.selection, ['dom', 'network', 'data', 'audio']);
        const result = await browserResource(fixture.owner, 'audio-without-player', 'audio.command', { action: 'play', channel: 'bgm', track: { title: 'Missing player', url: '/missing-player.ogg' } });
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ status: 'done', error: { code: 'unsupported' } });
        expect(result.body.result).toBeUndefined();
    });
    test('retires the browser realm when playback rejects after playlist metadata commits', async () => {
        const chat = await selectedChat();
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'audio']);
        const registration = await request('/tavern-helper/audio/player', 'POST', chat.selection);
        expect(registration.status).toBe(200);
        const pending = browserResource(owner, 'audio-play-rejected', 'audio.command', {
            action: 'play', channel: 'bgm', track: { title: 'Rejected track', url: '/rejected-track.ogg' },
        });
        let delivered;
        for (let attempt = 0; attempt < 100; attempt++) {
            const polled = await request('/tavern-helper/audio/player/poll', 'POST', {
                playerId: registration.body.playerId, configurationVersion: registration.body.configurationVersion,
                telemetry: { bgm: { src: '', title: '', playing: false, progress: 0 }, ambient: { src: '', title: '', playing: false, progress: 0 } },
            });
            delivered = polled.body;
            if (delivered.commands.length) break;
            await new Promise(resolve => setTimeout(resolve, 2));
        }
        expect(delivered.commands).toHaveLength(1);
        const ack = await request('/tavern-helper/audio/player/ack', 'POST', {
            playerId: registration.body.playerId, commandId: delivered.commands[0].id, ok: false,
            current: { src: '', title: '', playing: false, progress: 0 }, error: 'Playback rejected',
        });
        expect(ack.status).toBe(200);
        const result = await pending;
        expect(result.body).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(result.body.result).toBeUndefined();
        const saved = fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(JSON.parse);
        expect(saved[0].chat_metadata.tavern_helper.bgm).toContainEqual({ title: 'Rejected track', url: '/rejected-track.ogg' });
        expect((await browserResource(owner, 'audio-after-rejected-play', 'audio.snapshot')).status).toBe(409);
    });

    test('waits for one native player acknowledgement and observes duplicate request receipts', async () => {
        const chat = await selectedChat();
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'audio']);
        const opened = await request('/tavern-helper/audio/player', 'POST', chat.selection);
        expect(opened.status).toBe(200);
        const registration = opened.body;
        expect((await request('/tavern-helper/audio/player')).body).toMatchObject({ connected: true, selection: chat.selection });
        const empty = { src: '', title: '', playing: false, progress: 0 };
        async function pollPlayer() {
            const response = await request('/tavern-helper/audio/player/poll', 'POST', {
                playerId: registration.playerId, configurationVersion: registration.configurationVersion,
                telemetry: { bgm: empty, ambient: empty },
            });
            expect(response.status).toBe(200);
            return response.body;
        }
        let settled = false;
        const importedTracks = [
            { title: 'Acknowledged track', url: '/acknowledged.ogg' },
            { title: 'Queued track', url: '/queued.ogg' },
        ];
        const playCommand = { action: 'play', channel: 'bgm', track: importedTracks[0], importTracks: importedTracks };
        const pending = browserResource(owner, 'audio-play-once', 'audio.command', playCommand).then(result => { settled = true; return result; });
        let delivered;
        for (let attempt = 0; attempt < 100; attempt++) {
            delivered = await pollPlayer();
            if (delivered.commands.length) break;
            await new Promise(resolve => setTimeout(resolve, 2));
        }
        expect(delivered.commands).toHaveLength(1);
        const command = delivered.commands[0];
        expect(command).toMatchObject({ action: 'play', channel: 'bgm', track: playCommand.track });
        expect((await pollPlayer()).commands).toEqual([]);
        expect(settled).toBe(false);
        const current = { src: '/acknowledged.ogg', title: 'Acknowledged track', playing: true, progress: 0 };
        const acknowledged = await request('/tavern-helper/audio/player/ack', 'POST', { playerId: registration.playerId, commandId: command.id, ok: true, current });
        expect(acknowledged.status).toBe(200);
        expect(acknowledged.body).toEqual({ acknowledged: true });
        const first = await pending;
        expect(first.status).toBe(200);
        expect(first.body).toMatchObject({ status: 'done', result: { current: { bgm: current }, playlist: { bgm: importedTracks }, requiresReview: true } });
        expect(JSON.parse(fs.readFileSync(chat.file, 'utf8').trim().split('\n')[0]).chat_metadata.tavern_helper.bgm).toEqual(importedTracks);
        const duplicate = await browserResource(owner, 'audio-play-once', 'audio.command', playCommand);
        expect(duplicate.status).toBe(200);
        expect(duplicate.body).toEqual(first.body);
        expect((await pollPlayer()).commands).toEqual([]);
        expect((await browserResource(owner, 'audio-after-play-review', 'audio.snapshot')).status).toBe(409);
    });
    test.each([
        ['play', '/new.ogg', [{ title: 'Shared', url: '/new.ogg' }, { title: 'Shared', url: '/selected.ogg' }], true],
        ['select', '/new.ogg', [{ title: 'Shared', url: '/first.ogg' }, { title: 'Shared', url: '/selected.ogg' }, { title: 'Shared', url: '/new.ogg' }], true],
        ['select', '/selected.ogg', [{ title: 'Shared', url: '/first.ogg' }, { title: 'Shared', url: '/selected.ogg' }], false],
    ])('audio %s matches playlist entries correctly for %s despite title collisions', async (action, url, expected, changed) => {
        const chat = await selectedChat();
        chat.rows[0].chat_metadata.tavern_helper = { bgm: [{ title: 'Shared', url: '/first.ogg' }, { title: 'Shared', url: '/selected.ogg' }] };
        writeChat(chat.file, chat.rows);
        const before = fs.readFileSync(chat.file, 'utf8');
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'audio']);
        const registration = await request('/tavern-helper/audio/player', 'POST', chat.selection);
        expect(registration.status).toBe(200);
        if (action === 'select') {
            const rejected = await browserResource(owner, 'audio-select-import-invalid', 'audio.command', { action, channel: 'bgm', track: { title: 'Shared', url }, importTracks: [{ title: 'Shared', url }] });
            expect(rejected.status).toBe(400);
            expect(fs.readFileSync(chat.file, 'utf8')).toBe(before);
        }
        const args = { action, channel: 'bgm', track: { title: changed ? 'Shared' : 'Ignored replacement title', url } };
        const pending = browserResource(owner, 'audio-title-collision', 'audio.command', args);
        const empty = { src: '', title: '', playing: false, progress: 0 };
        let delivered;
        for (let attempt = 0; attempt < 100; attempt++) {
            const polled = await request('/tavern-helper/audio/player/poll', 'POST', {
                playerId: registration.body.playerId, configurationVersion: registration.body.configurationVersion,
                telemetry: { bgm: empty, ambient: empty },
            });
            expect(polled.status).toBe(200);
            delivered = polled.body.commands;
            if (delivered.length) break;
            await new Promise(resolve => setTimeout(resolve, 2));
        }
        expect(delivered).toHaveLength(1);
        expect(delivered[0]).toMatchObject({ action: 'play', channel: 'bgm', track: { title: 'Shared', url } });
        const current = { src: url, title: 'Shared', playing: true, progress: 0 };
        expect((await request('/tavern-helper/audio/player/ack', 'POST', { playerId: registration.body.playerId, commandId: delivered[0].id, ok: true, current })).status).toBe(200);
        const result = await pending;
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ status: 'done', result: { current: { bgm: current }, playlist: { bgm: expected } } });
        expect(Boolean(result.body.result.requiresReview)).toBe(changed);
        const saved = fs.readFileSync(chat.file, 'utf8');
        expect(JSON.parse(saved.trim().split('\n')[0]).chat_metadata.tavern_helper.bgm).toEqual(expected);
        if (!changed) expect(saved).toBe(before);
        expect((await browserResource(owner, 'audio-title-collision', 'audio.command', args)).body).toEqual(result.body);
        expect((await browserResource(owner, 'audio-after-title-collision', 'audio.snapshot')).status).toBe(changed ? 409 : 200);
    });
    test('approves device downloads without granting account file changes, data or generation', async () => {
        const fixture = await admitted({}, ['dom', 'network', 'downloads']);
        expect(fixture.grant.capabilities).toEqual(['dom', 'downloads', 'network']);
        const denied = await request('/tavern-helper/browser/requests', 'POST', { ...identity(fixture.owner), requestId: 'download-is-not-account-files', type: 'resource', operation: 'files.upload', args: { name: 'not-authorized.txt', data: '' } });
        expect(denied.status).toBe(403);
        expect(fs.existsSync(path.join(session.directories.files, 'not-authorized.txt'))).toBe(false);
    });
    test('keeps account-data approval optional for a DOM-only entry and denies its native reads', async () => {
        const fixture = await admitted({}, ['dom', 'network']);
        expect(fixture.plan.requiredCapabilities).toEqual(['dom', 'network']);
        expect(fixture.grant.capabilities).toEqual(['dom', 'network']);
        expect((await browserResource(fixture.owner, 'no-data-read', 'chat.snapshot')).status).toBe(403);
        expect((await browserResource(fixture.owner, 'no-group-data-read', 'groups.snapshot')).status).toBe(403);
        expect((await browserResource(fixture.owner, 'no-enum-data-read', 'enums.snapshot')).status).toBe(403);
        expect((await browserResource(fixture.owner, 'no-attachment-data-read', 'attachments.snapshot')).status).toBe(403);
        expect((await browserResource(fixture.owner, 'no-template-data-read', 'reasoning.settings')).status).toBe(403);
    });
    test('projects bounded tag display metadata and profile names without redacting entity IDs as credential keys', async () => {
        const settings = readSettings(directories);
        settings.tags = [{ id: 'tag-id', name: 'Literal {{char}}', sort_order: -3, color: 'red', title: 'Literal <tag>', opaque: privateKey }];
        settings.power_user = { ...settings.power_user, tag_sort_mode: 'by_entries' };
        settings.tag_map = { api_key: ['tag-id'], constructor: ['tag-id'] };
        settings.extension_settings.connectionManager = { profiles: [{ id: 'private-id', name: 'Profile name', api_key: privateKey, url: 'https://private-provider.invalid', headers: { authorization: privateKey } }] };
        writeSettings(directories, settings);
        const fixture = await admitted();
        const before = readSettings(directories);
        const response = await browserResource(fixture.owner, 'enum-projection', 'enums.snapshot');
        expect(response.status).toBe(200);
        expect(response.body.result).toEqual({ tags: [{ id: 'tag-id', name: 'Literal {{char}}', sort_order: -3, color: 'red', title: 'Literal <tag>' }], tagMap: { api_key: ['tag-id'], constructor: ['tag-id'] }, tagSortMode: 'by_entries', connectionProfiles: [{ name: 'Profile name' }] });
        expect(JSON.stringify(response.body)).not.toContain(privateKey);
        expect(JSON.stringify(response.body)).not.toContain('private-provider');
        expect(readSettings(directories)).toEqual(before);
    });
    test('projects managed reasoning template names in source filename order without selecting or exposing content', async () => {
        for (const name of ['Z template', 'a template']) fs.writeFileSync(path.join(directories.reasoning, `${name}.json`), JSON.stringify({ name, prefix: privateKey, suffix: '</thought>', separator: '\n', opaque: privateKey }));
        const fixture = await admitted();
        const before = readSettings(directories);
        const response = await browserResource(fixture.owner, 'reasoning-templates', 'reasoning.settings');
        expect(response.status).toBe(200);
        expect(response.body.result.templates).toEqual([...fs.readdirSync(path.resolve('default/content/presets/reasoning')).filter(file => file.endsWith('.json')).map(file => file.slice(0, -5)), 'Z template', 'a template'].sort());
        expect(JSON.stringify(response.body)).not.toContain(privateKey);
        expect(readSettings(directories)).toEqual(before);
    });
    test.each([
        "import { extension_settings } from '../../../extensions.js'; globalThis.reviewedSettings = extension_settings.tavern_helper;",
        "import { canJumpToSwipeForMessage } from '../../../swipe-picker.js'; globalThis.canJump = canJumpToSwipeForMessage(0);",
    ])('rejects missing startup data approval before saving a grant or admitting a realm: %s', async source => {
        fs.writeFileSync(path.join(extension, 'index.js'), source);
        const plan = await inspected();
        expect(plan.requiredCapabilities).toEqual(['dom', 'network', 'data']);
        const approval = { expectedRevision: plan.grant.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection, confirmExecution: true, capabilities: ['dom', 'network'] };
        const denied = await request('/tavern-helper/browser/grant', 'PUT', approval);
        expect(denied.status).toBe(422);
        expect(denied.body.error.message).toContain('data approval');
        expect((await request('/tavern-helper/browser/plan')).body.grant.plan).toBeNull();
        expect(readBrowserExecutionOwner(session)).toBeNull();
        const oldGrant = saveBrowserExecutionGrant(session, { expectedRevision: plan.grant.revision, plan: plan.plan, confirmExecution: true, capabilities: ['dom', 'network'] });
        const start = await request('/tavern-helper/browser/start', 'POST', { admissionId: crypto.randomUUID(), expectedGrantRevision: oldGrant.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection });
        expect(start.status).toBe(409);
        expect(start.body.error.message).toContain('data approval');
        expect(readBrowserExecutionOwner(session)).toBeNull();
    });
    test('requires data approval when importing the source common-enum catalog module', async () => {
        fs.writeFileSync(path.join(extension, 'index.js'), "import { commonEnumProviders } from '../../../slash-commands/SlashCommandCommonEnumsProvider.js'; globalThis.provider = commonEnumProviders.characters();");
        const plan = await inspected();
        expect(plan.requiredCapabilities).toContain('data');
        const denied = await request('/tavern-helper/browser/grant', 'PUT', { expectedRevision: plan.grant.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection, confirmExecution: true, capabilities: ['dom', 'network'] });
        expect(denied.status).toBe(422);
        expect(denied.body.error.message).toContain('data approval');
        expect(readBrowserExecutionOwner(session)).toBeNull();
    });
    test('requires explicit current-plan approval and rejects unimplemented capabilities', async () => {
        const plan = await inspected();
        const body = { expectedRevision: plan.grant.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection, capabilities: ['dom', 'network', 'data'] };
        expect((await request('/tavern-helper/browser/grant', 'PUT', body)).status).toBe(403);
        expect((await request('/tavern-helper/browser/grant', 'PUT', { ...body, confirmExecution: true, capabilities: ['dom', 'network', 'audio'] })).status).toBe(422);
        expect((await request('/tavern-helper/browser/grant', 'PUT', { ...body, confirmExecution: true, capabilities: ['dom', 'data'] })).status).toBe(422);
        expect((await request('/tavern-helper/browser/grant', 'PUT', { ...body, confirmExecution: true, capabilities: ['dom', 'network', 'generation'] })).status).toBe(422);
        expect((await request('/tavern-helper/browser/grant', 'PUT', { ...body, confirmExecution: true, capabilities: ['dom', 'network', 'files'] })).status).toBe(422);
        for (const capabilities of [['dom', 'network', 'live-chat'], ['dom', 'network', 'generation', 'live-chat']]) {
            expect((await request('/tavern-helper/browser/grant', 'PUT', { ...body, confirmExecution: true, capabilities })).status).toBe(422);
        }
        expect((await request('/tavern-helper/browser/grant', 'PUT', { ...body, confirmExecution: true, expectedPlanDigest: 'f'.repeat(64) })).status).toBe(409);
        expect(readBrowserExecutionOwner(session)).toBeNull();
    });
    test.each(['global', 'character'].flatMap(type => [false, true].map(empty => ({ type, empty }))))('native source Regex saves $type empty=$empty without projection or permission changes', async ({ type, empty }) => {
        const chat = await selectedChat();
        const old = { id: 'old-rule', scriptName: 'Old', findRegex: 'old', replaceString: 'old', placement: [2], opaque: { api_key: privateKey } };
        const settings = readSettings(directories);
        settings.extension_settings.regex = [old];
        settings.extension_settings.disabledExtensions = ['regex', 'unrelated-extension'];
        settings.extension_settings.character_allowed_regex = ['Previously approved.png'];
        settings.extension_settings.preset_allowed_regex = { openai: ['Previously approved preset'] };
        settings.extension_settings.opaque = { retained: true, api_key: privateKey };
        writeSettings(directories, settings);
        const card = readCharacterSync(session, 'Ada');
        card.raw.extensions.regex_scripts = [old];
        card.raw.extensions.vendor = { retained: ['unchanged'] };
        await saveCharacter(session, { characterId: 'Ada', card: card.raw, create: false, expectedRevision: card.revision });
        const { owner } = await admitted(chat.selection);
        const beforeSettings = readSettings(directories), beforeCard = readCharacterSync(session, 'Ada').raw;
        const inspected = await browserResource(owner, 'native-regex-inspect', 'regex.source.inspect', { type });
        expect(inspected.status).toBe(200);
        expect(inspected.body).toMatchObject({ status: 'done', dispatchAuthorized: false });
        expect(inspected.body.result).toEqual({ revision: expect.stringMatching(/^[a-f0-9]{64}$/) });
        expect((await browserResource(owner, 'native-regex-inspect-again', 'regex.source.inspect', { type })).body.result).toEqual(inspected.body.result);
        expect(observeCompletedBrowserExecutionOperation(session, identity(owner), { requestId: 'native-regex-inspect', operation: 'regex.source.inspect', args: { type } })).toBeUndefined();
        const scripts = empty ? [] : [
            { id: 'kept non-UUID id', scriptName: '', findRegex: '/OLD/g', replaceString: '{{match}}', placement: [0], substituteRegex: 2, trimStrings: ['trim'], disabled: true, markdownOnly: false, promptOnly: true, runOnEdit: true, minDepth: null, maxDepth: -1, opaque: { camelCase: ['raw', 3, null], nested: { retained: true } } },
            { id: 'kept non-UUID id', scriptName: '  Name not normalized  ', findRegex: 'x', replaceString: 'y', placement: [1, 2, 3, 5, 6], substituteRegex: 1 },
        ];
        const args = { type, expectedRevision: inspected.body.result.revision, scripts };
        const response = await browserResource(owner, 'native-regex-save', 'regex.source.save', args);
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ status: 'done', dispatchAuthorized: false });
        expect(response.body.result).toEqual({ fresh: true, requiresReview: true });
        expect(JSON.stringify(response.body)).not.toContain(privateKey);
        const savedSettings = readSettings(directories), savedCard = readCharacterSync(session, 'Ada').raw;
        if (type === 'global') beforeSettings.extension_settings.regex = scripts;
        else beforeCard.extensions.regex_scripts = scripts;
        expect(savedSettings).toEqual(beforeSettings);
        expect(savedCard).toEqual(beforeCard);
        expect(observeCompletedBrowserExecutionOperation(session, identity(owner), { requestId: 'native-regex-save', operation: 'regex.source.save', args })).toEqual({ ...response.body, dispatchAuthorized: false });
        expect((await browserResource(owner, 'native-regex-save', 'regex.source.save', args)).status).toBe(409);
        expect((await browserResource(owner, 'native-regex-save-another', 'regex.source.save', args)).status).toBe(409);
        expect(readSettings(directories)).toEqual(savedSettings);
        expect(readCharacterSync(session, 'Ada').raw).toEqual(savedCard);
    });
    test.each(['global', 'character'])('native source Regex creates an absent %s script array without granting it', async type => {
        const chat = await selectedChat(), { owner } = await admitted(chat.selection);
        const before = readSettings(directories);
        const inspected = await browserResource(owner, 'native-regex-new-inspect', 'regex.source.inspect', { type });
        const scripts = [{ id: 'native-id', scriptName: '', findRegex: 'new', replaceString: 'raw', placement: [0], substituteRegex: 2 }];
        const result = await browserResource(owner, 'native-regex-new-save', 'regex.source.save', { type, expectedRevision: inspected.body.result.revision, scripts });
        expect(result.body.result).toEqual({ fresh: true, requiresReview: true });
        const saved = readSettings(directories);
        expect(type === 'global' ? saved.extension_settings.regex : readCharacterSync(session, 'Ada').raw.extensions.regex_scripts).toEqual(scripts);
        if (type === 'global') before.extension_settings.regex = scripts;
        expect(saved).toEqual(before);
    });
    test.each(['regex.source.inspect', 'regex.source.save'])('native source Regex %s requires independent data approval', async operation => {
        const { owner } = await admitted({}, ['dom', 'network']), before = readSettings(directories);
        const args = operation.endsWith('inspect') ? { type: 'global' } : { type: 'global', expectedRevision: '0'.repeat(64), scripts: [] };
        const result = await browserResource(owner, 'native-regex-denied', operation, args);
        expect(result.status).toBe(403);
        expect(result.body.error.code).toBe('confirmation_required');
        expect(readSettings(directories)).toEqual(before);
    });
    test.each(['global', 'character'])('native source Regex rejects stale %s revisions before effects', async type => {
        const chat = await selectedChat(), { owner } = await admitted(chat.selection);
        const before = readSettings(directories), png = fs.readFileSync(path.join(directories.characters, 'Ada.png'));
        const response = await browserResource(owner, 'native-regex-stale', 'regex.source.save', { type, expectedRevision: '0'.repeat(64), scripts: [] });
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(readSettings(directories)).toEqual(before);
        expect(fs.readFileSync(path.join(directories.characters, 'Ada.png'))).toEqual(png);
    });
    test.each(['global', 'character'].flatMap(type => ['field', 'url'].map(privateInput => ({ type, privateInput }))))('native source Regex rejects $privateInput credentials for $type', async ({ type, privateInput }) => {
        const chat = await selectedChat(), { owner } = await admitted(chat.selection);
        const inspected = await browserResource(owner, 'native-regex-private-inspect', 'regex.source.inspect', { type });
        const before = readSettings(directories), png = fs.readFileSync(path.join(directories.characters, 'Ada.png'));
        const scripts = [{ findRegex: 'x', replaceString: 'y', placement: [2], opaque: privateInput === 'field' ? { nested: { api_key: privateKey } } : { url: 'https://user:password@example.invalid/path' } }];
        const response = await browserResource(owner, 'native-regex-private-save', 'regex.source.save', { type, expectedRevision: inspected.body.result.revision, scripts });
        expect(response.body).toMatchObject({ status: 'done', error: { code: 'validation' } });
        expect(JSON.stringify(response.body)).not.toContain(privateKey);
        expect(readSettings(directories)).toEqual(before);
        expect(fs.readFileSync(path.join(directories.characters, 'Ada.png'))).toEqual(png);
    });
    test('native source Regex never selects the last catalog character when no character is selected', async () => {
        await selectedChat();
        const { owner } = await admitted(), png = fs.readFileSync(path.join(directories.characters, 'Ada.png'));
        const inspected = await browserResource(owner, 'native-regex-no-character-inspect', 'regex.source.inspect', { type: 'character' });
        expect(inspected.status).toBe(404);
        const saved = await browserResource(owner, 'native-regex-no-character-save', 'regex.source.save', { type: 'character', expectedRevision: '0'.repeat(64), scripts: [] });
        expect(saved.body).toMatchObject({ status: 'done', error: { code: 'not_found' } });
        expect(fs.readFileSync(path.join(directories.characters, 'Ada.png'))).toEqual(png);
    });
    test.each(['global scripts', 'permissions', 'character', 'selection'])('native source Regex rechecks %s after its awaited commit checkpoint', async change => {
        const chat = await selectedChat(), { owner } = await admitted(chat.selection);
        let selected = { ...owner.selection }, mutate = false;
        const service = createBrowserRegexService({ session, identity: identity(owner), selection: selected, selectionNow: () => selected,
            signal: new AbortController().signal, assertActive() {}, async beforeCommit() {
                if (!mutate) return;
                if (change === 'selection') selected = { ...selected, characterId: 'Other' };
                else if (change === 'character') {
                    const card = readCharacterSync(session, 'Ada'); card.raw.description = 'Concurrent description';
                    await saveCharacter(session, { characterId: 'Ada', card: card.raw, create: false, expectedRevision: card.revision });
                } else {
                    const settings = readSettings(directories);
                    if (change === 'global scripts') settings.extension_settings.regex = [{ findRegex: 'other', replaceString: 'saved', placement: [2] }];
                    else settings.extension_settings.character_allowed_regex = ['Other.png'];
                    writeSettings(directories, settings);
                }
            } });
        const inspected = await service.dispatch('regex.source.inspect', { type: 'character' }, 'native-regex-race-inspect');
        mutate = true;
        const args = { type: 'character', expectedRevision: inspected.result.revision, scripts: [{ findRegex: 'not saved', replaceString: '', placement: [0] }] };
        const result = await service.dispatch('regex.source.save', args, 'native-regex-race-save');
        expect(result).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(readCharacterSync(session, 'Ada').raw.extensions.regex_scripts).toBeUndefined();
        const before = readSettings(directories), png = fs.readFileSync(path.join(directories.characters, 'Ada.png'));
        expect(await service.dispatch('regex.source.save', args, 'native-regex-race-save')).toMatchObject({ dispatchAuthorized: false, error: { code: 'conflict' } });
        expect(readSettings(directories)).toEqual(before);
        expect(fs.readFileSync(path.join(directories.characters, 'Ada.png'))).toEqual(png);
    });
    test('native source Regex retains an unknown publication receipt and cannot replay after service recreation', async () => {
        const chat = await selectedChat(), { owner } = await admitted(chat.selection), selected = owner.selection;
        const host = { session, identity: identity(owner), selection: selected, selectionNow: () => selected,
            signal: new AbortController().signal, assertActive() {}, async beforeCommit() {} };
        const service = createBrowserRegexService(host), target = path.join(directories.characters, 'Ada.png'), png = fs.readFileSync(target);
        const inspected = await service.dispatch('regex.source.inspect', { type: 'character' }, 'native-regex-unknown-inspect');
        const args = { type: 'character', expectedRevision: inspected.result.revision, scripts: [{ findRegex: 'not published', replaceString: '', placement: [0] }] };
        const rename = fs.renameSync;
        const failure = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (to === target) throw new Error('Publication result unavailable');
            return rename(from, to);
        });
        let result;
        try { result = await service.dispatch('regex.source.save', args, 'native-regex-unknown-save'); }
        finally { failure.mockRestore(); }
        expect(result).toMatchObject({ status: 'done', error: { code: 'unknown' } });
        expect(fs.readFileSync(target)).toEqual(png);
        expect(observeCompletedBrowserExecutionOperation(session, identity(owner), { requestId: 'native-regex-unknown-save', operation: 'regex.source.save', args })).toEqual({ ...result, dispatchAuthorized: false });
        expect(await createBrowserRegexService(host).dispatch('regex.source.save', args, 'native-regex-unknown-save')).toEqual({ ...result, dispatchAuthorized: false });
        expect(fs.readFileSync(target)).toEqual(png);
        await expect(service.dispatch('regex.source.inspect', { type: 'character' }, 'native-regex-after-unknown')).rejects.toMatchObject({ code: 'conflict' });
    });
    test.each(['accessor', 'sparse', 'count', 'bytes'])('native source Regex rejects %s input without invoking accessors or publishing', async kind => {
        const { owner } = await admitted(), before = readSettings(directories);
        let invoked = false;
        const raw = { findRegex: 'x', replaceString: 'y', placement: [0] };
        const scripts = kind === 'sparse' ? new Array(1) : kind === 'count' ? Array.from({ length: 513 }, () => raw) : kind === 'bytes' ? [{ ...raw, opaque: 'x'.repeat(1_048_576) }] : [{ ...raw, opaque: Object.defineProperty({}, 'api_key', { enumerable: true, get() { invoked = true; return privateKey; } }) }];
        expect(() => validateRawRegexScripts(scripts)).toThrow();
        const selected = owner.selection;
        const service = createBrowserRegexService({ session, identity: identity(owner), selection: selected, selectionNow: () => selected,
            signal: new AbortController().signal, assertActive() {}, async beforeCommit() {} });
        const inspected = await service.dispatch('regex.source.inspect', { type: 'global' }, 'native-regex-invalid-inspect');
        expect(await service.dispatch('regex.source.save', { type: 'global', expectedRevision: inspected.result.revision, scripts }, 'native-regex-invalid-save')).toMatchObject({ status: 'done', error: { code: 'validation' } });
        expect(invoked).toBe(false);
        expect(readSettings(directories)).toEqual(before);
    });
    test.each(['global', 'character', 'active-preset', 'named-preset', 'legacy'])('source-browser scoped Regex %s inspect stays live and replacement retires without granting execution', async kind => {
        const chat = await selectedChat();
        const raw = { id: 'old-rule', scriptName: 'Old rule', findRegex: '/OLD/g', replaceString: 'old', placement: [2], trimStrings: [] };
        const settings = readSettings(directories);
        settings.extension_settings.regex = [raw];
        settings.extension_settings.character_allowed_regex = [];
        settings.extension_settings.preset_allowed_regex = {};
        settings.oai_settings.extensions = { regex_scripts: [raw], vendor: { keep: true } };
        writeSettings(directories, settings);
        const card = readCharacterSync(session, 'Ada');
        card.raw.extensions.regex_scripts = [raw];
        await saveCharacter(session, { characterId: 'Ada', card: card.raw, create: false, expectedRevision: card.revision });
        const presetFile = path.join(directories.openAI_Settings, 'Scoped preset.json');
        fs.writeFileSync(presetFile, JSON.stringify({ prompts: [], prompt_order: [{ character_id: 100001, order: [] }], api_key_custom: privateKey, extensions: { regex_scripts: [raw], vendor: { keep: true } } }));
        const option = kind === 'legacy' ? { scope: 'all' } : kind === 'active-preset' ? { type: 'preset' } : kind === 'named-preset' ? { type: 'preset', name: 'Scoped preset' } : { type: kind };
        const fixture = await admitted(chat.selection);
        const inspected = await browserResource(fixture.owner, 'scoped-regex-read', 'regex.inspect', { option });
        expect(inspected.status).toBe(200);
        expect(inspected.body.result.regexes).toHaveLength(kind === 'legacy' ? 2 : 1);
        expect(JSON.stringify(inspected.body)).not.toContain(privateKey);
        expect((await browserResource(fixture.owner, 'after-regex-inspect', 'regex.snapshot')).status).toBe(200);
        const regexes = inspected.body.result.regexes.map((rule, index) => ({ ...rule, id: `edited-${index}`, script_name: 'Edited rule', find_regex: '/NEW/g', replace_string: 'new' }));
        const args = { option, expectedRevision: inspected.body.result.revision, regexes };
        const result = await browserResource(fixture.owner, 'scoped-regex-replace', 'regex.replace', args);
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ status: 'done', result: { fresh: true, requiresReview: true } });
        const saved = readSettings(directories);
        const savedCard = readCharacterSync(session, 'Ada');
        const savedPreset = JSON.parse(fs.readFileSync(presetFile, 'utf8'));
        const rules = kind === 'character' ? savedCard.raw.extensions.regex_scripts : kind === 'active-preset' ? saved.oai_settings.extensions.regex_scripts : kind === 'named-preset' ? savedPreset.extensions.regex_scripts : saved.extension_settings.regex;
        expect(rules[0]).toMatchObject({ scriptName: 'Edited rule', findRegex: '/NEW/g', replaceString: 'new', substituteRegex: 0 });
        if (kind === 'legacy') expect(savedCard.raw.extensions.regex_scripts[0].scriptName).toBe('Edited rule');
        expect(saved.extension_settings.character_allowed_regex).toEqual([]);
        expect(saved.extension_settings.preset_allowed_regex).toEqual({});
        expect(saved.oai_settings.api_key_custom).toBe(privateKey);
        expect(savedCard.raw.extensions.private_proxy.api_key).toBe(privateKey);
        expect(savedPreset.api_key_custom).toBe(privateKey);
        expect((await browserResource(fixture.owner, 'scoped-regex-replace', 'regex.replace', args)).status).toBe(409);
        expect(readSettings(directories)).toEqual(saved);
    });
    test.each(['regex.inspect', 'regex.replace'])('source-browser scoped Regex %s requires explicit account-data approval', async operation => {
        const fixture = await admitted({}, ['dom', 'network']);
        const before = readSettings(directories);
        const result = await browserResource(fixture.owner, 'scoped-regex-denied', operation, operation === 'regex.inspect' ? { option: { type: 'global' } } : { option: { type: 'global' }, expectedRevision: '0'.repeat(64), regexes: [] });
        expect(result.status).toBe(403);
        expect(result.body.error.code).toBe('confirmation_required');
        expect(readSettings(directories)).toEqual(before);
    });
    test('source-browser raw regex imports preserve ordered raw scripts and retire without a second append', async () => {
        const settings = readSettings(directories);
        settings.extension_settings.regex = [{ id: 'before', scriptName: 'Before', findRegex: 'before', replaceString: 'retained', placement: [2], opaque: { api_key: privateKey } }];
        settings.extension_settings.character_allowed_regex = ['Ada.png'];
        writeSettings(directories, settings);
        const fixture = await admitted();
        const snapshot = await browserResource(fixture.owner, 'raw-regex-snapshot', 'regex.snapshot');
        expect(snapshot.status).toBe(200);
        expect(snapshot.body.result.revision).toBe(getRegexSettings(session).revision);
        expect(JSON.stringify(snapshot.body)).not.toContain(privateKey);
        const scripts = ['First', 'Second'].map(scriptName => ({ id: crypto.randomUUID(), scriptName, findRegex: scriptName, replaceString: 'raw', placement: [2], trimStrings: [], opaque: { retained: scriptName } }));
        const args = { expectedRevision: snapshot.body.result.revision, scripts };
        const result = await browserResource(fixture.owner, 'raw-regex-once', 'regex.import-raw', args);
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ status: 'done', result: { fresh: true, requiresReview: true, revision: getRegexSettings(session).revision, ids: scripts.map(script => script.id) } });
        const saved = readSettings(directories);
        expect(saved.extension_settings.regex.slice(1)).toEqual(scripts);
        expect(saved.extension_settings.regex[0].opaque.api_key).toBe(privateKey);
        expect(saved.extension_settings.character_allowed_regex).toEqual(['Ada.png']);
        expect(saved.oai_settings.api_key_custom).toBe(privateKey);
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
        expect((await browserResource(fixture.owner, 'raw-regex-once', 'regex.import-raw', args)).status).toBe(409);
        expect(readSettings(directories)).toEqual(saved);
    });
    test('source-browser raw regex stale revisions reject without appending or granting scopes', async () => {
        const fixture = await admitted();
        const before = readSettings(directories);
        const result = await browserResource(fixture.owner, 'raw-regex-stale', 'regex.import-raw', { expectedRevision: '0'.repeat(64), scripts: [{ id: crypto.randomUUID(), scriptName: 'Not saved', findRegex: 'x', replaceString: 'y', placement: [2] }] });
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(readSettings(directories)).toEqual(before);
    });
    test('source-browser raw regex imports require separate account-data approval', async () => {
        const fixture = await admitted({}, ['dom', 'network']);
        const before = readSettings(directories);
        const result = await browserResource(fixture.owner, 'raw-regex-denied', 'regex.import-raw', { expectedRevision: getRegexSettings(session).revision, scripts: [{ id: crypto.randomUUID(), scriptName: 'Not saved', findRegex: 'x', replaceString: 'y', placement: [2] }] });
        expect(result.status).toBe(403);
        expect(result.body).toMatchObject({ error: { code: 'confirmation_required' } });
        expect(readSettings(directories)).toEqual(before);
    });

    test.each([false, true])('source-browser raw character imports existing=%s with current-chat refresh and no stale continuation', async existing => {
        const chat = await selectedChat('Before greeting');
        const target = existing ? 'Ada' : 'Imported';
        const originalChat = fs.readFileSync(chat.file);
        const fixture = await admitted(chat.selection);
        const raw = { spec: 'chara_card_v3', spec_version: '3.0', vendor_top: { retained: ['raw'] },
            data: { name: target, first_mes: 'Raw greeting for {{user}}', description: 'Actual raw source import', extensions: {} } };
        const bytes = writeCard(fs.readFileSync(path.join(serverDirectory, 'default/content/companion-user.png')), JSON.stringify(raw));
        const args = { name: `${target}.png`, dataBase64: bytes.toString('base64') };
        const result = await browserResource(fixture.owner, 'raw-character-import', 'characters.import-raw', args);
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ status: 'done', result: { id: target, requestedAvatar: `${target}.png`, fresh: true, requiresReview: true,
            response: { status: 200, body: JSON.stringify({ file_name: target }) } } });
        const saved = readCharacterSync(session, target);
        expect(saved.raw.vendor_top).toEqual(raw.vendor_top);
        if (existing) {
            expect(fs.readFileSync(chat.file, 'utf8')).toContain('Raw greeting for Browser test');
            expect(saved.raw.extensions.private_proxy.api_key).toBe(privateKey);
        } else expect(fs.readFileSync(chat.file)).toEqual(originalChat);
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
        const published = fs.readFileSync(path.join(directories.characters, `${target}.png`));
        expect((await browserResource(fixture.owner, 'raw-character-import', 'characters.import-raw', args)).status).toBe(409);
        expect(fs.readFileSync(path.join(directories.characters, `${target}.png`))).toEqual(published);
    });

    test.each(['browser-v36', 'browser-v37', 'browser-v38', 'browser-v39', 'browser-v40', 'browser-v44', 'browser-v45', 'browser-v46', 'browser-v47', 'browser-v48', 'browser-v49', 'browser-v50', 'browser-v51', 'browser-v52', 'browser-v53', 'browser-v54', 'browser-v55', 'browser-v56', 'browser-v57', 'browser-v58', 'browser-v59', 'browser-v72', 'browser-v73', 'browser-v74', 'browser-v75', 'browser-v76', 'browser-v84', 'browser-v85', 'browser-v86', 'browser-v131', 'browser-v132', 'browser-v133', 'browser-v134', 'browser-v135', 'browser-v136', 'browser-v137', 'browser-v138', 'browser-v139', 'browser-v140', 'browser-v141', 'browser-v142', 'browser-v143', 'browser-v144', 'browser-v145', 'browser-v146', 'browser-v147', 'browser-v148', 'browser-v149', 'browser-v150', 'browser-v151', 'browser-v152', 'browser-v153', 'browser-v154', 'browser-v155', 'browser-v156', 'browser-v157', 'browser-v158', 'browser-v159', 'browser-v160', 'browser-v161', 'browser-v162', 'browser-v163', 'browser-v164', 'browser-v165', 'browser-v166', 'browser-v167', 'browser-v168', 'browser-v169', 'browser-v170', 'browser-v171', 'browser-v172', 'browser-v173', 'browser-v174', 'browser-v175', 'browser-v176', 'browser-v177', 'browser-v178', 'browser-v179', 'browser-v180', 'browser-v181', 'browser-v182', 'browser-v183', 'browser-v184', 'browser-v185', 'browser-v186', 'browser-v187', 'browser-v188', 'browser-v189', 'browser-v190'])('requires fresh review before %s approvals gain updated source handling', async bridgeVersion => {
        const plan = await inspected();
        const oldGrant = saveBrowserExecutionGrant(session, { expectedRevision: plan.grant.revision, plan: { ...plan.plan, bridgeVersion }, confirmExecution: true, capabilities: ['dom', 'network', 'data'] });
        const denied = await request('/tavern-helper/browser/start', 'POST', { admissionId: crypto.randomUUID(), expectedGrantRevision: oldGrant.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection });
        expect(denied.status).toBe(403);
        expect(denied.body.error.code).toBe('confirmation_required');
        expect(readBrowserExecutionOwner(session)).toBeNull();
    });
    test.each(['browser-v197', 'browser-v200', 'browser-v201', 'browser-v202', 'browser-v208', 'browser-v209'])('does not extend an earlier %s grant to the current source bridge', async bridgeVersion => {
        const plan = await inspected();
        const oldGrant = saveBrowserExecutionGrant(session, { expectedRevision: plan.grant.revision, plan: { ...plan.plan, bridgeVersion }, confirmExecution: true, capabilities: ['dom', 'network', 'data', 'files'] });
        const denied = await request('/tavern-helper/browser/start', 'POST', { admissionId: crypto.randomUUID(), expectedGrantRevision: oldGrant.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection });
        expect(denied.status).toBe(403);
        expect(denied.body.error.code).toBe('confirmation_required');
        expect(readBrowserExecutionOwner(session)).toBeNull();
    });
    test.each(['browser-v4', 'browser-v5', 'browser-v6', 'browser-v7', 'browser-v8', 'browser-v9', 'browser-v10', 'browser-v11', 'browser-v12', 'browser-v13', 'browser-v14', 'browser-v15', 'browser-v16', 'browser-v17', 'browser-v18', 'browser-v19', 'browser-v20', 'browser-v28', 'browser-v29', 'browser-v30', 'browser-v31', 'browser-v32', 'browser-v33', 'browser-v34', 'browser-v35'])('does not extend prior %s approvals to expanded browser operations, including composer attachments', async bridgeVersion => {
        const plan = await inspected();
        const oldGrant = saveBrowserExecutionGrant(session, { expectedRevision: plan.grant.revision, plan: { ...plan.plan, bridgeVersion }, confirmExecution: true, capabilities: ['dom', 'network', 'data', 'files', 'generation', 'live-chat'] });
        const denied = await request('/tavern-helper/browser/start', 'POST', { admissionId: crypto.randomUUID(), expectedGrantRevision: oldGrant.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection });
        expect(denied.status).toBe(403);
        expect(denied.body.error.code).toBe('confirmation_required');
        expect(readBrowserExecutionOwner(session)).toBeNull();
    });
    test.each(['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'].flatMap(kind => [true, false].map(permitted => [kind, permitted])))('saves source %s files only with data approval=%s and retires the owner', async (kind, permitted) => {
        const name = 'Browser source file save', folder = kind === 'chat-completion' ? 'openAI_Settings' : kind;
        const filename = path.join(directories[folder], `${name}.json`);
        fs.writeFileSync(filename, JSON.stringify({ name, temperature: 0.2, prefix: '<old>', suffix: '</old>', separator: '', api_key: privateKey, extensions: { opaque: { keep: true } } }));
        const { owner } = await admitted({}, permitted ? ['dom', 'network', 'data'] : ['dom', 'network']);
        const catalog = (await request(`/presets/${kind}`)).body;
        const args = { kind, name, expectedRevision: catalog.presets.find(row => row.name === name).revision, expectedActiveRevision: catalog.activeRevision, preset: { name, temperature: '0.68', prefix: '<new>', suffix: '</new>', separator: '\n', extensions: { opaque: { keep: true }, saved: 42 } } };
        const beforeSettings = fs.readFileSync(path.join(directories.root, 'settings.json')), beforePreset = fs.readFileSync(filename);
        const result = await browserResource(owner, 'save-source-preset', 'presets.source.save', args);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(beforeSettings);
        if (!permitted) {
            expect(result.status).toBe(403); expect(result.body).toMatchObject({ error: { code: 'confirmation_required' } });
            expect(fs.readFileSync(filename)).toEqual(beforePreset); return;
        }
        expect(result.status).toBe(200); expect(result.body).toMatchObject({ status: 'done', result: { kind, name, requiresReview: true, fresh: true } });
        expect(JSON.parse(fs.readFileSync(filename, 'utf8'))).toEqual({ ...args.preset, api_key: privateKey });
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
        expect((await browserResource(owner, 'save-source-preset', 'presets.source.save', args)).status).toBe(409);
        expect(JSON.parse(fs.readFileSync(filename, 'utf8'))).toEqual({ ...args.preset, api_key: privateKey });
    });

    test.each(['context', 'instruct', 'sysprompt', 'reasoning'].flatMap(kind => [[true, true], [true, false], [false, true]].map(([permitted, existing]) => [kind, permitted, existing])))('saves and selects source %s with data approval=%s existing=%s in one operation', async (kind, permitted, existing) => {
        const name = 'Browser combined source save', filename = path.join(directories[kind], `${name}.json`);
        if (existing) fs.writeFileSync(filename, JSON.stringify({ content: 'Old public content', api_key: privateKey }));
        const { owner } = await admitted({}, permitted ? ['dom', 'network', 'data'] : ['dom', 'network']);
        const revisions = [];
        for (const related of kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind]) {
            const catalog = (await request(`/presets/${related}`)).body;
            revisions.push({ kind: related, revision: catalog.presets.find(row => row.name === name)?.revision ?? null, activeRevision: catalog.activeRevision });
        }
        const target = revisions.find(row => row.kind === kind);
        const preset = { story_string: 'Saved browser story', story_string_position: 0, input_sequence: '<saved-user>', content: 'Saved browser system', bind_to_context: false, prefix: '<saved-think>', suffix: '</saved-think>', separator: '\n' };
        const args = { kind, name, expectedRevision: target.revision, expectedActiveRevision: target.activeRevision, preset, select: true, revisions };
        const beforeSettings = fs.readFileSync(path.join(directories.root, 'settings.json')), beforeProvider = readSettings(directories).oai_settings;
        const result = await browserResource(owner, 'save-select-source', 'presets.source.save', args);
        if (!permitted) {
            expect(result.status).toBe(403);
            expect(result.body.error.code).toBe('confirmation_required');
            expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(beforeSettings);
            expect(fs.readFileSync(filename, 'utf8')).toBe(JSON.stringify({ content: 'Old public content', api_key: privateKey }));
            return;
        }
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ status: 'done', result: { kind, name, revision: expect.any(String), requiresReview: true, fresh: true } });
        expect(JSON.parse(fs.readFileSync(filename, 'utf8'))).toEqual({ ...preset, ...(existing ? { api_key: privateKey } : {}) });
        const settings = readSettings(directories);
        expect(settings.power_user[kind]).toMatchObject(kind === 'context' ? { preset: name, story_string: preset.story_string } : kind === 'instruct' ? { preset: name, input_sequence: preset.input_sequence } : kind === 'sysprompt' ? { name, enabled: true, content: preset.content } : { name, prefix: preset.prefix, suffix: preset.suffix, separator: preset.separator });
        expect(settings.oai_settings).toEqual(beforeProvider);
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
        const published = fs.readFileSync(filename), active = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await browserResource(owner, 'save-select-source', 'presets.source.save', args)).status).toBe(409);
        expect(fs.readFileSync(filename)).toEqual(published);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(active);
    });

    test.each([true, false].flatMap(save => [true, false].flatMap(select => [true, false].map(existing => [save, select, existing, true]))).concat([[true, true, true, false]]))('extracts source instruct system prompt save=%s select=%s existing=%s approval=%s', async (save, select, existing, permitted) => {
        const name = 'Browser instruct migration', migratedName = `[Migrated] ${name}`;
        const filename = path.join(directories.instruct, `${name}.json`), migratedFile = path.join(directories.sysprompt, `${migratedName}.json`);
        if (existing) {
            fs.writeFileSync(filename, JSON.stringify({ input_sequence: '<old-user>', api_key: privateKey }));
            fs.writeFileSync(migratedFile, JSON.stringify({ content: 'Old system prompt', api_key: privateKey }));
        }
        const { owner } = await admitted({}, permitted ? ['dom', 'network', 'data'] : ['dom', 'network']);
        const revisions = [];
        for (const kind of ['instruct', 'context']) {
            const catalog = (await request(`/presets/${kind}`)).body;
            revisions.push({ kind, revision: catalog.presets.find(row => row.name === name)?.revision ?? null, activeRevision: catalog.activeRevision });
        }
        const target = revisions.find(row => row.kind === 'instruct'), systems = (await request('/presets/sysprompt')).body;
        const systemPromptMigration = save ? { save: true, revision: systems.presets.find(row => row.name === migratedName)?.revision ?? null, activeRevision: systems.activeRevision } : { save: false };
        const preset = { input_sequence: '<migrated-user>', bind_to_context: false, system_prompt: 'Embedded <script>literal text</script> system prompt' };
        const args = { kind: 'instruct', name, expectedRevision: target.revision, expectedActiveRevision: target.activeRevision, preset, systemPromptMigration, ...(select ? { select: true, revisions } : {}) };
        const before = readSettings(directories), beforeSettings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const beforeFile = existing ? fs.readFileSync(filename) : null, beforeMigrated = existing ? fs.readFileSync(migratedFile) : null;
        const result = await browserResource(owner, 'source-instruct-migration', 'presets.source.save', args);
        if (!permitted) {
            expect(result.status).toBe(403); expect(result.body.error.code).toBe('confirmation_required');
            expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(beforeSettings);
            expect(fs.readFileSync(filename)).toEqual(beforeFile); expect(fs.readFileSync(migratedFile)).toEqual(beforeMigrated);
            return;
        }
        expect(result).toMatchObject({ status: 200, body: { status: 'done', result: { kind: 'instruct', name, requiresReview: true, fresh: true } } });
        expect(JSON.parse(fs.readFileSync(filename, 'utf8'))).toEqual({ input_sequence: preset.input_sequence, bind_to_context: false, ...(existing ? { api_key: privateKey } : {}) });
        const settings = readSettings(directories);
        expect(settings.oai_settings).toEqual(before.oai_settings);
        expect(settings.power_user.instruct.enabled).toBe(before.power_user.instruct.enabled);
        if (select) expect(settings.power_user.instruct).toMatchObject({ preset: name, input_sequence: preset.input_sequence });
        else expect(settings.power_user.instruct).toEqual(before.power_user.instruct);
        if (save) {
            expect(JSON.parse(fs.readFileSync(migratedFile, 'utf8'))).toEqual({ name: migratedName, content: preset.system_prompt, ...(existing ? { api_key: privateKey } : {}) });
            expect(settings.power_user.sysprompt).toMatchObject({ name: migratedName, content: preset.system_prompt, enabled: true });
        } else {
            expect(settings.power_user.sysprompt).toEqual(before.power_user.sysprompt);
            expect(existing ? fs.readFileSync(migratedFile) : fs.existsSync(migratedFile)).toEqual(beforeMigrated ?? false);
        }
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
        const saved = fs.readFileSync(filename), active = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await browserResource(owner, 'source-instruct-migration', 'presets.source.save', args)).status).toBe(409);
        expect(fs.readFileSync(filename)).toEqual(saved); expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(active);
    });
    test.each(['context', 'instruct', 'sysprompt', 'reasoning'].flatMap(kind => [false, true].flatMap(selectFallback => [false, true].map(permitted => [kind, selectFallback, permitted]))))('source-deletes %s with fallback=%s only with data approval=%s', async (kind, selectFallback, permitted) => {
        const name = 'Browser source deletion', filename = path.join(directories[kind], `${name}.json`);
        fs.writeFileSync(filename, JSON.stringify({ content: 'Retained until confirmed', input_sequence: '<user>', story_string: 'Story', story_string_position: 0, bind_to_context: false, prefix: '<think>', suffix: '</think>', separator: '\n' }));
        const settings = readSettings(directories);
        settings.power_user ??= {};
        settings.power_user[kind] = { ...(settings.power_user[kind] ?? {}), name, preset: name, enabled: false, bind_to_context: false };
        writeSettings(directories, settings);
        const { owner } = await admitted({}, permitted ? ['dom', 'network', 'data'] : ['dom', 'network']);
        const catalog = (await request(`/presets/${kind}`)).body, rows = catalog.presets.map(({ name, revision }) => ({ name, revision }));
        const nextName = selectFallback ? rows.find(row => row.name !== name)?.name : undefined, revisions = [];
        if (nextName) for (const related of kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind]) {
            const current = (await request(`/presets/${related}`)).body;
            revisions.push({ kind: related, revision: current.presets.find(row => row.name === nextName)?.revision ?? null, activeRevision: current.activeRevision });
        }
        const args = { kind, name, expectedRevision: rows.find(row => row.name === name).revision, expectedActiveRevision: catalog.activeRevision, catalog: rows, selectFallback, revisions };
        const before = fs.readFileSync(path.join(directories.root, 'settings.json')), bytes = fs.readFileSync(filename);
        const result = await browserResource(owner, 'source-delete-preset', 'presets.source.delete', args);
        if (!permitted) {
            expect(result.status).toBe(403); expect(result.body.error.code).toBe('confirmation_required');
            expect(fs.readFileSync(filename)).toEqual(bytes); expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before); return;
        }
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ status: 'done', result: { kind, name, deleted: true, requiresReview: true, fresh: true } });
        expect(fs.existsSync(filename)).toBe(false);
        if (nextName) expect((await request(`/presets/${kind}`)).body.activeName).toBe(nextName);
        else expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
        expect((await browserResource(owner, 'source-delete-preset', 'presets.source.delete', args)).status).toBe(409);
    });

    test.each(['context', 'instruct', 'sysprompt', 'reasoning'].flatMap(kind => [false, true].flatMap(existing => [false, true].map(permitted => [kind, existing, permitted]))))('source-renames %s with occupied target=%s under data approval=%s', async (kind, existing, permitted) => {
        const name = 'Old browser rename', newName = 'Renamed % # 一', oldFile = path.join(directories[kind], `${name}.json`), newFile = path.join(directories[kind], `${newName}.json`);
        fs.writeFileSync(oldFile, JSON.stringify({ name, content: 'Old file, not active settings', api_key: privateKey }));
        if (existing) fs.writeFileSync(newFile, JSON.stringify({ name: newName, content: 'Existing replacement', api_key: privateKey }));
        const settings = readSettings(directories); settings.power_user ??= {}; settings.power_user[kind] = { ...(settings.power_user[kind] ?? {}), name, preset: name, enabled: false, bind_to_context: false }; writeSettings(directories, settings);
        const { owner } = await admitted({}, permitted ? ['dom', 'network', 'data'] : ['dom', 'network']);
        const catalog = (await request(`/presets/${kind}`)).body, revisions = [];
        for (const related of kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind]) {
            const observed = (await request(`/presets/${related}`)).body;
            revisions.push({ kind: related, revision: observed.presets.find(row => row.name === newName)?.revision ?? null, activeRevision: observed.activeRevision });
        }
        const preset = { name: newName, content: 'Current implicit settings', input_sequence: '<current>', story_string: 'Current story', story_string_position: 0, bind_to_context: false, prefix: '<current-think>', suffix: '</current-think>', separator: '\n' };
        const args = { kind, name, newName, expectedRevision: catalog.presets.find(row => row.name === name).revision, expectedNewRevision: catalog.presets.find(row => row.name === newName)?.revision ?? null, expectedActiveRevision: catalog.activeRevision, catalog: catalog.presets.map(({ name, revision }) => ({ name, revision })), preset, revisions };
        const before = fs.readFileSync(path.join(directories.root, 'settings.json')), bytes = fs.readFileSync(oldFile), target = existing ? fs.readFileSync(newFile) : null;
        const result = await browserResource(owner, 'source-rename-preset', 'presets.source.rename', args);
        if (!permitted) {
            expect(result.status).toBe(403); expect(result.body.error.code).toBe('confirmation_required');
            expect(fs.readFileSync(oldFile)).toEqual(bytes); expect(existing ? fs.readFileSync(newFile) : fs.existsSync(newFile)).toEqual(target ?? false); expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before); return;
        }
        expect(result).toMatchObject({ status: 200, body: { status: 'done', result: { kind, name, newName, renamed: true, revision: expect.any(String), requiresReview: true, fresh: true } } });
        expect(fs.existsSync(oldFile)).toBe(false); expect(JSON.parse(fs.readFileSync(newFile, 'utf8'))).toEqual({ ...preset, ...(existing ? { api_key: privateKey } : {}) });
        expect((await request(`/presets/${kind}`)).body.activeName).toBe(newName); expect(readSettings(directories).oai_settings).toEqual(JSON.parse(before).oai_settings);
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
        const saved = fs.readFileSync(newFile), active = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await browserResource(owner, 'source-rename-preset', 'presets.source.rename', args)).status).toBe(409); expect(fs.readFileSync(newFile)).toEqual(saved); expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(active);
    });

    test.each(['context', 'instruct', 'sysprompt', 'reasoning'].flatMap(kind => [false, true].flatMap(existing => [false, true].map(permitted => [kind, existing, permitted]))))('source updateList selects %s without file writes, occupied=%s under data approval=%s', async (kind, existing, permitted) => {
        const name = 'Transient browser % # 一', filename = path.join(directories[kind], `${name}.json`);
        if (existing) fs.writeFileSync(filename, JSON.stringify({ name, content: 'Existing unchanged', api_key: privateKey }));
        const { owner } = await admitted({}, permitted ? ['dom', 'network', 'data'] : ['dom', 'network']);
        const catalog = (await request(`/presets/${kind}`)).body, revisions = [];
        for (const related of kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind]) {
            const observed = (await request(`/presets/${related}`)).body;
            revisions.push({ kind: related, revision: observed.presets.find(row => row.name === name)?.revision ?? null, activeRevision: observed.activeRevision });
        }
        const preset = { name, content: 'Memory only', input_sequence: '<memory>', story_string: 'Memory story', story_string_position: 0, bind_to_context: false, prefix: '<memory>', suffix: '</memory>', separator: '\n' };
        const args = { kind, name, expectedRevision: catalog.presets.find(row => row.name === name)?.revision ?? null, expectedActiveRevision: catalog.activeRevision, catalog: catalog.presets.map(({ name, revision }) => ({ name, revision })), preset, revisions };
        const before = fs.readFileSync(path.join(directories.root, 'settings.json')), bytes = existing ? fs.readFileSync(filename) : null;
        const result = await browserResource(owner, 'source-update-list', 'presets.source.update-list', args);
        if (!permitted) { expect(result.status).toBe(403); expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before); }
        else {
            expect(result).toMatchObject({ status: 200, body: { status: 'done', result: { kind, name, updated: true, requiresReview: true, fresh: true } } });
            expect((await request(`/presets/${kind}`)).body.activeName).toBe(name); expect(readSettings(directories).oai_settings).toEqual(JSON.parse(before).oai_settings); expect(JSON.stringify(result.body)).not.toContain(privateKey);
            expect((await browserResource(owner, 'source-update-list', 'presets.source.update-list', args)).status).toBe(409);
        }
        expect(existing ? fs.readFileSync(filename) : fs.existsSync(filename)).toEqual(bytes ?? false);
    });

    test.each([true, false])('writes source preset extensions only with data approval=%s and retires the old owner', async permitted => {
        const { owner } = await admitted({}, permitted ? ['dom', 'network', 'data'] : ['dom', 'network']);
        const catalog = (await request('/presets/chat-completion')).body;
        const args = { kind: 'chat-completion', name: 'browser-test', expectedRevision: catalog.presets.find(row => row.name === 'browser-test').revision, expectedActiveRevision: catalog.activeRevision, path: 'browserExtension.items[0]', value: { saved: true } };
        const beforeSettings = fs.readFileSync(path.join(directories.root, 'settings.json')), beforePreset = fs.readFileSync(path.join(directories.openAI_Settings, 'browser-test.json'));
        const result = await browserResource(owner, 'write-preset-extension', 'presets.extensions.write', args);
        if (!permitted) {
            expect(result.status).toBe(403); expect(result.body).toMatchObject({ error: { code: 'confirmation_required' } });
            expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(beforeSettings);
            expect(fs.readFileSync(path.join(directories.openAI_Settings, 'browser-test.json'))).toEqual(beforePreset);
            return;
        }
        expect(result.status).toBe(200); expect(result.body).toMatchObject({ status: 'done', result: { kind: 'chat-completion', name: 'browser-test', requiresReview: true, fresh: true } });
        expect(readSettings(directories).oai_settings.extensions.browserExtension).toEqual({ items: [{ saved: true }] });
        expect(JSON.parse(fs.readFileSync(path.join(directories.openAI_Settings, 'browser-test.json'), 'utf8')).extensions.browserExtension).toEqual({ items: [{ saved: true }] });
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
        expect((await browserResource(owner, 'write-preset-extension', 'presets.extensions.write', args)).status).toBe(409);
    });
    test.each(['context', 'instruct', 'sysprompt', 'reasoning'].flatMap(kind => [true, false].map(permitted => [kind, permitted])))('selects source %s templates only with data approval=%s and retires the owner', async (kind, permitted) => {
        const name = 'Browser advanced template';
        fs.writeFileSync(path.join(directories[kind], `${name}.json`), JSON.stringify({ story_string: 'Browser story', story_string_position: 0, input_sequence: '<browser-user>', content: 'Browser system prompt', bind_to_context: false, prefix: '<think>', suffix: '</think>', separator: '\n' }));
        const { owner } = await admitted({}, permitted ? ['dom', 'network', 'data'] : ['dom', 'network']);
        const revisions = [];
        for (const related of kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind]) {
            const catalog = (await request(`/presets/${related}`)).body;
            revisions.push({ kind: related, revision: catalog.presets.find(row => row.name === name)?.revision ?? null, activeRevision: catalog.activeRevision });
        }
        const args = { kind, name, revisions }, before = fs.readFileSync(path.join(directories.root, 'settings.json')), provider = readSettings(directories).oai_settings;
        const result = await browserResource(owner, 'select-template', 'presets.template.select', args);
        if (!permitted) {
            expect(result.status).toBe(403); expect(result.body.error.code).toBe('confirmation_required');
            expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before); return;
        }
        expect(result.status).toBe(200); expect(result.body).toMatchObject({ status: 'done', result: { kind, name, fresh: true, requiresReview: true } });
        expect(readSettings(directories).power_user[kind]).toMatchObject(kind === 'reasoning' ? { name, prefix: '<think>', suffix: '</think>', separator: '\n' } : kind === 'sysprompt' ? { name, enabled: true, content: 'Browser system prompt' } : { preset: name });
        expect(readSettings(directories).oai_settings).toEqual(provider);
        expect((await browserResource(owner, 'select-template', 'presets.template.select', args)).status).toBe(409);
    });

    test.each([true, false])('reads Text Completion settings through the owned macro snapshot only with data approval=%s', async permitted => {
        const settings = readSettings(directories);
        const visible = { type: 'llamacpp', temp: 0.61, streaming: true, sampler_order: [6, 0, 1], json_schema: { type: 'object' } };
        settings.textgenerationwebui_settings = { ...visible, api_key: privateKey, server_urls: { llamacpp: 'https://private-textgen/' }, extensions: { privateKey } };
        writeSettings(directories, settings);
        const { owner } = await admitted({}, permitted ? ['dom', 'network', 'data'] : ['dom', 'network']);
        const before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const result = await browserResource(owner, 'textgen-snapshot', 'macro.snapshot');
        if (!permitted) expect(result.status).toBe(403);
        else {
            expect(result.status).toBe(200);
            expect(result.body.result.context.textCompletionSettings).toEqual(visible);
            expect(JSON.stringify(result.body)).not.toMatch(new RegExp(privateKey + '|private-textgen'));
            settings.textgenerationwebui_settings.temp = 0.9;
            writeSettings(directories, settings);
            expect((await browserResource(owner, 'textgen-stale-snapshot', 'macro.snapshot')).status).toBe(409);
            return;
        }
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
    });

    test.each([true, false])('reads source context export globals only with data approval=%s without changing native settings', async permitted => {
        const settings = readSettings(directories);
        settings.power_user = { ...settings.power_user, always_force_name2: true, trim_sentences: false, single_line: true, unrelated_export_secret: privateKey };
        writeSettings(directories, settings);
        const { owner } = await admitted({}, permitted ? ['dom', 'network', 'data'] : ['dom', 'network']), before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const result = await browserResource(owner, 'preset-export-snapshot', 'presets.snapshot', {});
        if (!permitted) { expect(result.status).toBe(403); expect(result.body.error.code).toBe('confirmation_required'); }
        else {
            expect(result.status).toBe(200);
            expect(result.body.result.contextGlobals).toEqual({ always_force_name2: true, trim_sentences: false, single_line: true });
            expect(JSON.stringify(result.body)).not.toContain(privateKey);
            expect((await browserResource(owner, 'preset-export-repeat', 'presets.snapshot', {})).status).toBe(200);
        }
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
    });

    test('reads packaged defaults with data approval without selecting or writing a preset', async () => {
        const { owner } = await admitted(), before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const result = await browserResource(owner, 'default-preset', 'presets.default', { kind: 'chat-completion', name: 'Default' });
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ status: 'done', result: { isDefault: true } });
        expect(Array.isArray(result.body.result.preset.prompts)).toBe(true);
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
        expect((await browserResource(owner, 'missing-default', 'presets.default', { kind: 'context', name: 'Not packaged' })).body.result).toEqual({ isDefault: false, preset: {} });
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        expect((await browserResource(owner, 'forged-default', 'presets.default', { kind: 'context', name: '../Default' })).status).toBe(400);
    });
    test('denies default preset reads without independent data approval', async () => {
        const { owner } = await admitted({}, ['dom', 'network']);
        expect((await browserResource(owner, 'default-no-data', 'presets.default', { kind: 'context', name: 'Default' })).status).toBe(403);
    });
    test('binds the inspected transcript and exact rendered HTML before approval and admission', async () => {
        const chat = await selectedChat(), plan = await inspected(chat.selection);
        expect(plan.chatMessages).toEqual([expect.objectContaining({ index: 0, name: 'Ada', html: expect.stringContaining('Reviewed chat message') })]);
        expect(plan.plan.chat).toEqual({ revision: expect.stringMatching(/^[a-f0-9]{64}$/), contentDigest: crypto.createHash('sha256').update(JSON.stringify(plan.chatMessages)).digest('hex') });
        chat.rows[1].mes = 'Changed before approval'; writeChat(chat.file, chat.rows);
        expect((await request('/tavern-helper/browser/grant', 'PUT', { expectedRevision: plan.grant.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection, confirmExecution: true, capabilities: ['dom', 'network', 'data'] })).status).toBe(409);
        const fixture = await approved(chat.selection);
        chat.rows[1].mes = 'Changed before admission'; writeChat(chat.file, chat.rows);
        expect((await request('/tavern-helper/browser/start', 'POST', { admissionId: crypto.randomUUID(), expectedGrantRevision: fixture.grant.revision, expectedPlanDigest: fixture.plan.planDigest, selection: fixture.plan.plan.selection })).status).toBe(409);
        expect(readBrowserExecutionOwner(session)).toBeNull();
        const next = await request('/tavern-helper/browser/plan?' + new URLSearchParams(chat.selection));
        expect(next.body.planDigest).not.toBe(fixture.plan.planDigest);
        expect(next.body.plan.chat.revision).not.toBe(fixture.plan.plan.chat.revision);
    });
    test.each([undefined, ''])('starts source current-character resources with conversation %j left unbound', async chatId => {
        const chat = await selectedChat(), group = await selectedGroupChat();
        if (chatId === undefined) fs.unlinkSync(chat.file);
        const chatBefore = fs.existsSync(chat.file) ? fs.readFileSync(chat.file) : undefined, groupBefore = fs.readFileSync(group.file);
        fs.writeFileSync(path.join(extension, 'index.js'), "import { this_chid, characters, getCurrentChatId, getCharacterAvatar, chat, chat_metadata } from '/script.js'; globalThis.currentCard = { character: characters[this_chid], avatar: getCharacterAvatar(this_chid), chatId: getCurrentChatId(), chat, chat_metadata };");
        const selection = { characterId: 'Ada', ...(chatId === undefined ? {} : { chatId }) };
        const fixture = await admitted(selection);
        expect(fixture.plan.plan.selection).toEqual({ presetName: 'browser-test', characterId: 'Ada' });
        expect(fixture.plan.plan).not.toHaveProperty('chat');
        expect(fixture.plan.chatMessages).toEqual([]);
        const avatars = JSON.parse(fixture.admitted.document.match(/const avatarImages = (.+);/)[1]);
        expect(Object.keys(avatars)).toEqual(['characters/Ada.png']);
        expect(extractPngChunks(Buffer.from(avatars['characters/Ada.png'].slice('data:image/png;base64,'.length), 'base64')).every(chunk => ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(chunk.name))).toBe(true);
        const characters = await browserResource(fixture.owner, 'card-only-characters', 'characters.snapshot');
        expect(characters.status).toBe(200);
        const snapshot = characters.body.result;
        expect(snapshot.characters[snapshot.characterId]).toMatchObject({ avatar: 'Ada.png', name: 'Ada' });
        expect(snapshot.characters[snapshot.characterId]).not.toHaveProperty('chat');
        for (const key of ['chatId', 'groupId', 'groupMembers']) expect(snapshot).not.toHaveProperty(key);
        expect((await browserResource(fixture.owner, 'card-only-chat', 'chat.snapshot')).body.result).toEqual({ bound: false, chat: [], chatMetadata: {} });
        const display = await browserResource(fixture.owner, 'card-only-display', 'display.snapshot');
        expect(display.body.result.character).toEqual({ id: 'Ada', avatar: 'Ada.png', name: 'Ada' });
        expect(display.body.result).not.toHaveProperty('groupId');
        const macros = await browserResource(fixture.owner, 'card-only-macros', 'macro.snapshot');
        expect(macros.body.result.chat).toBeNull();
        expect(macros.body.result.context.groups).toEqual([]);
        expect((await browserResource(fixture.owner, 'card-only-chat-macros', 'macro.commit', { scope: 'chat', expectedRevision: 'no-chat', variables: {} })).status).toBe(409);
        if (chatBefore) expect(fs.readFileSync(chat.file)).toEqual(chatBefore);
        else expect(fs.existsSync(chat.file)).toBe(false);
        expect(fs.readFileSync(group.file)).toEqual(groupBefore);
    });
    test('does not infer a group member when the explicitly selected card is missing', async () => {
        await selectedGroupChat();
        expect((await request('/tavern-helper/browser/plan?characterId=missing-card')).status).toBe(404);
        expect(readBrowserExecutionOwner(session)).toBeNull();
    });
    test.each([{ groupId: 'group' }, { groupId: 'group', chatId: '' }, { chatId: 'chat' }, { characterId: 'character', groupId: 'group' }, { characterId: 'character', groupId: 'group', chatId: 'chat' }])('rejects incomplete or ambiguous browser selection %j', async selection => {
        expect((await request('/tavern-helper/browser/plan?' + new URLSearchParams(selection))).status).toBe(400);
        expect(readBrowserExecutionOwner(session)).toBeNull();
    });
    test.each([true, false])('reviews exact group rendering and zero-based first message with headerless=%s', async headerless => {
        const chat = await selectedGroupChat({ headerless });
        const before = fs.readFileSync(chat.file);
        const fixture = await admitted(chat.selection);
        expect(fixture.plan.plan.selection).toMatchObject(chat.selection);
        expect(fixture.plan.plan.selection).not.toHaveProperty('characterId');
        expect(fixture.plan.chatMessages).toEqual([expect.objectContaining({ index: 0, name: 'Member-0', html: expect.stringContaining('Reviewed group message') })]);
        const snapshot = await browserResource(fixture.owner, 'group-chat', 'chat.snapshot');
        expect(snapshot.status).toBe(200);
        expect(snapshot.body.result).toMatchObject({ bound: true, chat: [expect.objectContaining({ mes: 'Reviewed group message' })] });
        const characters = await browserResource(fixture.owner, 'group-characters', 'characters.snapshot');
        expect(characters.body.result).toMatchObject({ groupId: chat.selection.groupId, chatId: chat.selection.chatId });
        expect(characters.body.result).not.toHaveProperty('characterId');
        const groups = await browserResource(fixture.owner, 'group-catalog', 'groups.snapshot');
        expect(groups.status).toBe(200);
        expect(groups.body.result).toEqual([{ id: chat.selection.groupId, name: chat.group.name, members: chat.group.members,
            disabled_members: chat.group.disabled_members, chats: chat.group.chats, chat_id: chat.selection.chatId, activation_strategy: 0,
            generation_mode: 1, allow_self_responses: false, auto_mode_delay: 5, generation_mode_join_prefix: 'Before ', generation_mode_join_suffix: ' after' }]);
        const enums = await browserResource(fixture.owner, 'settings-enums', 'enums.snapshot');
        expect(enums.status).toBe(200);
        const settings = readSettings(directories);
        const tagFields = ['id', 'name', 'sort_order', 'color', 'color2', 'folder_type', 'filter_state', 'class', 'icon', 'title', 'is_hidden_on_character_card'];
        const tags = settings.tags.map(tag => Object.fromEntries(Object.entries(tag).filter(([key]) => tagFields.includes(key))));
        expect(enums.body.result).toEqual({ tags, tagMap: settings.tag_map, tagSortMode: 'manual', connectionProfiles: [] });
        expect(JSON.stringify(enums.body)).not.toContain(privateKey);
        expect(JSON.stringify(groups.body)).not.toContain(privateKey);
        const display = await browserResource(fixture.owner, 'group-display', 'display.snapshot');
        expect(display.status).toBe(200);
        expect(display.body.result.groupId).toBe(chat.selection.groupId);
        expect(display.body.result).not.toHaveProperty('character');
        expect(JSON.stringify(display.body)).not.toContain(privateKey);
        const macros = await browserResource(fixture.owner, 'group-macros', 'macro.snapshot');
        expect(macros.body.result.context.groups).toEqual([{ id: chat.selection.groupId, name: chat.group.name, generation_mode: 1, generation_mode_join_prefix: 'Before ', generation_mode_join_suffix: ' after', members: chat.group.members, disabled_members: chat.group.disabled_members }]);
        expect(JSON.stringify(macros.body)).not.toContain(privateKey);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test('mounts all 32 source group member avatars and its catalog-first iframe dependency', async () => {
        const chat = await selectedGroupChat({ memberCount: 32 });
        await saveCharacter(session, { characterId: '000-Catalog-First', card: { name: 'Catalog first' }, create: true });
        const fixture = await admitted(chat.selection);
        for (const member of chat.group.members) expect(fixture.admitted.document).toContain(`characters/${member}`);
        expect(fixture.admitted.document).toContain('characters/000-Catalog-First.png');
        expect(fixture.plan.chatMessages[0].index).toBe(0);
        expect(fixture.admitted.document).not.toContain(privateKey);
    });
    test.each(['descriptor', 'member', 'transcript'])('rejects stale group %s approval without adopting an unchanged HTML review', async changed => {
        const chat = await selectedGroupChat(), fixture = await approved(chat.selection);
        if (changed === 'descriptor') fs.writeFileSync(chat.groupFile, JSON.stringify({ ...chat.group, name: 'Unreviewed group' }));
        else if (changed === 'member') await saveCharacter(session, { characterId: 'Member-0', card: { name: 'Member-0', description: 'Unreviewed member context' }, expectedRevision: readCharacterSync(session, 'Member-0').revision, create: false });
        else { chat.rows[0].mes = 'Unreviewed group transcript'; writeChat(chat.file, chat.rows); }
        const rejected = await request('/tavern-helper/browser/start', 'POST', { admissionId: crypto.randomUUID(), expectedGrantRevision: fixture.grant.revision, expectedPlanDigest: fixture.plan.planDigest, selection: fixture.plan.plan.selection });
        expect(rejected.status).toBe(409);
        expect(readBrowserExecutionOwner(session)).toBeNull();
        const next = await request('/tavern-helper/browser/plan?' + new URLSearchParams(chat.selection));
        expect(next.status).toBe(200);
        expect(next.body.plan.chat.contentDigest).not.toBe(fixture.plan.plan.chat.contentDigest);
        if (changed !== 'transcript') expect(next.body.chatMessages).toEqual(fixture.plan.chatMessages);
    });
    test('rejects a descriptor changed across group rendering awaits during inspection', async () => {
        const chat = await selectedGroupChat();
        const mode = await request('/tavern-helper/runtime');
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'browser', expectedRevision: mode.body.revision })).status).toBe(200);
        const open = fs.openSync;
        let changed = false;
        const intercept = jest.spyOn(fs, 'openSync').mockImplementation((target, ...args) => {
            const descriptor = open(target, ...args);
            if (!changed && String(target) === chat.file) {
                changed = true;
                fs.writeFileSync(chat.groupFile, JSON.stringify({ ...chat.group, generation_mode: 2 }));
            }
            return descriptor;
        });
        const result = await request('/tavern-helper/browser/plan?' + new URLSearchParams(chat.selection));
        intercept.mockRestore();
        expect(changed).toBe(true); expect(result.status).toBe(409);
    });
    test.each(['descriptor', 'header', 'transcript'])('retains exact headerless group variable publication but fences concurrent %s changes', async change => {
        const chat = await selectedGroupChat(), fixture = await admitted(chat.selection), owner = fixture.owner;
        let snapshot = (await browserResource(owner, 'group-before-save', 'macro.snapshot')).body.result;
        const first = await browserResource(owner, 'group-variable-save', 'macro.commit', { scope: 'chat', expectedRevision: snapshot.chat.revision, variables: { count: 1 } });
        expect(first.body).toMatchObject({ status: 'done', result: { variables: { count: 1 }, requiresReview: false } });
        snapshot = (await browserResource(owner, 'group-after-save', 'macro.snapshot')).body.result;
        expect(snapshot.chat.variables).toEqual({ count: 1 });
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(line => JSON.parse(line)).slice(1)).toEqual(chat.rows);
        const open = fs.openSync;
        let changed = false;
        const intercept = jest.spyOn(fs, 'openSync').mockImplementation((target, ...args) => {
            const descriptor = open(target, ...args);
            if (!changed && String(target) === chat.file) {
                const bytes = Buffer.alloc(fs.fstatSync(descriptor).size);
                fs.readSync(descriptor, bytes, 0, bytes.length, 0);
                const header = JSON.parse(bytes.toString('utf8').split('\n')[0]);
                if (header.chat_metadata.variables?.count === 2) {
                    changed = true;
                    if (change === 'descriptor') fs.writeFileSync(chat.groupFile, JSON.stringify({ ...chat.group, name: 'Unreviewed after save' }));
                    else {
                        const rows = bytes.toString('utf8').trim().split('\n').map(line => JSON.parse(line));
                        if (change === 'header') rows[0].externalHeader = 'Unreviewed header';
                        else rows[1].mes = 'Unreviewed message after save';
                        writeChat(chat.file, rows);
                    }
                }
            }
            return descriptor;
        });
        const saved = await browserResource(owner, 'group-raced-save', 'macro.commit', { scope: 'chat', expectedRevision: snapshot.chat.revision, variables: { count: 2 } });
        intercept.mockRestore();
        expect(changed).toBe(true);
        expect(saved.body).toMatchObject({ status: 'done', result: { variables: { count: 2 }, requiresReview: true } });
        expect((await browserResource(owner, 'group-after-race', 'macro.snapshot')).status).toBe(409);
        expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
    });
    test('browser Slash reads group source macros and publishes only its selected chat variables', async () => {
        const chat = await selectedGroupChat(), { owner } = await admitted(chat.selection);
        const start = { invocationId: crypto.randomUUID(), command: '/setvar key=members {{groupNotMuted}} | /getvar members', commands: [] };
        expect((await browserResource(owner, 'group-slash-start', 'slash.start', start)).status).toBe(200);
        let terminal;
        const deadline = Date.now() + 5000;
        do {
            const response = await browserResource(owner, 'group-slash-poll', 'slash.poll', { invocationId: start.invocationId });
            expect(response.status).toBe(200); terminal = response.body.result;
            if (terminal.state !== 'pending') break;
            await new Promise(resolve => setTimeout(resolve, 4));
        } while (Date.now() < deadline);
        expect(terminal).toMatchObject({ state: 'done', result: { pipe: 'Member-0' } });
        const macros = await browserResource(owner, 'group-slash-variables', 'macro.snapshot');
        expect(macros.status).toBe(200); expect(macros.body.result.chat.variables).toEqual({ members: 'Member-0' });
        expect(fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(line => JSON.parse(line)).slice(1)).toEqual(chat.rows);
    });
    test('binds real system and user identities to the reviewed message payload and admitted document', async () => {
        const chat = await selectedChat();
        chat.rows.push({ name: 'System', is_user: false, is_system: true, mes: 'System identity proof', extra: { type: 'narrator' } });
        chat.rows.push({ name: 'Browser test', is_user: true, is_system: false, mes: 'User identity proof' });
        writeChat(chat.file, chat.rows);
        const fixture = await approved(chat.selection);
        expect(fixture.plan.chatMessages.map(({ index, isUser, isSystem }) => ({ index, isUser, isSystem }))).toEqual([
            { index: 0, isUser: false, isSystem: false }, { index: 1, isUser: false, isSystem: true }, { index: 2, isUser: true, isSystem: false },
        ]);
        expect(fixture.plan.plan.chat.contentDigest).toBe(crypto.createHash('sha256').update(JSON.stringify(fixture.plan.chatMessages)).digest('hex'));
        const result = await request('/tavern-helper/browser/start', 'POST', { admissionId: crypto.randomUUID(), expectedGrantRevision: fixture.grant.revision, expectedPlanDigest: fixture.plan.planDigest, selection: fixture.plan.plan.selection });
        expect(result.status).toBe(200);
        expect(result.body.document).toContain('"isSystem":true');
        expect(result.body.document).toContain('System identity proof');
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
    });
    test('invalidates approval when display rules change HTML without changing transcript bytes', async () => {
        const chat = await selectedChat(), fixture = await approved(chat.selection);
        const settings = readSettings(directories);
        settings.extension_settings.regex = [{ id: 'browser-view', disabled: false, findRegex: '/Reviewed/g', replaceString: 'Unreviewed', trimStrings: [], placement: [2], markdownOnly: true, promptOnly: false, runOnEdit: true, substituteRegex: 0, minDepth: null, maxDepth: null }];
        writeSettings(directories, settings);
        const next = await request('/tavern-helper/browser/plan?' + new URLSearchParams(chat.selection));
        expect(next.status).toBe(200);
        expect(next.body.plan.chat.revision).toBe(fixture.plan.plan.chat.revision);
        expect(next.body.chatMessages[0].html).toContain('Unreviewed chat message');
        expect(next.body.plan.chat.contentDigest).not.toBe(fixture.plan.plan.chat.contentDigest);
        expect((await request('/tavern-helper/browser/start', 'POST', { admissionId: crypto.randomUUID(), expectedGrantRevision: fixture.grant.revision, expectedPlanDigest: fixture.plan.planDigest, selection: fixture.plan.plan.selection })).status).toBe(409);
        expect(readBrowserExecutionOwner(session)).toBeNull();
    });
    test('mounts real selected-avatar pixels without card metadata or private extension chunks', async () => {
        const chat = await selectedChat(), fixture = await approved(chat.selection);
        const result = await request('/tavern-helper/browser/start', 'POST', { admissionId: crypto.randomUUID(), expectedGrantRevision: fixture.grant.revision, expectedPlanDigest: fixture.plan.planDigest, selection: fixture.plan.plan.selection });
        expect(result.status).toBe(200);
        const images = result.body.document.match(/data:image\/png;base64,[A-Za-z0-9+/]+={0,2}/g);
        // Packaged public avatars and dependency-owned CSS images retain their
        // exact bytes. Every other embedded image must contain pixels only.
        const publicImages = new Set(['ai4.png', 'five.png', 'quill.png', 'user-default.png'].map(name =>
            'data:image/png;base64,' + fs.readFileSync(path.join(serverDirectory, 'default/content/source-avatars', name)).toString('base64')));
        const require = createRequire(import.meta.url);
        for (const file of ['cropperjs/dist/cropper.min.css', 'toastr/build/toastr.min.css']) {
            for (const image of fs.readFileSync(require.resolve(file), 'utf8').match(/data:image\/png;base64,[A-Za-z0-9+/]+={0,2}/g) ?? []) publicImages.add(image);
        }
        const selected = images.filter(image => !publicImages.has(image));
        expect(selected.length).toBeGreaterThanOrEqual(2);
        for (const image of selected) {
            const bytes = Buffer.from(image.slice('data:image/png;base64,'.length), 'base64');
            const chunks = extractPngChunks(bytes);
            expect(chunks.some(chunk => chunk.name === 'IDAT')).toBe(true);
            const privateChunks = chunks.filter(chunk => !['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(chunk.name));
            expect(privateChunks.map(chunk => ({ name: chunk.name, imageSha256: crypto.createHash('sha256').update(bytes).digest('hex') }))).toEqual([]);
        }
    });
    test('returns executable code once and requires actual realm destruction before mode handoff', async () => {
        const fixture = await admitted();
        expect(fixture.admitted.document).toContain('actualBrowserEntry');
        expect(fixture.admitted.document).not.toContain(privateKey);
        const repeated = await request('/tavern-helper/browser/start', 'POST', fixture.body);
        expect(repeated.status).toBe(200); expect(repeated.body.executionAuthorized).toBe(false); expect(repeated.body.document).toBeUndefined();
        const ready = await request('/tavern-helper/browser/ready', 'POST', identity(fixture.owner));
        expect(ready.body.status).toBe('running');
        const second = await request('/tavern-helper/browser/start', 'POST', { ...fixture.body, admissionId: crypto.randomUUID() }); expect(second.status).toBe(409);
        const status = await request('/tavern-helper/runtime');
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'native', expectedRevision: status.body.revision })).status).toBe(409);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(fixture.owner), realmDestroyed: false })).status).toBe(409);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(fixture.owner), realmDestroyed: true })).body.status).toBe('stopped');
        expect((await request('/tavern-helper/browser/ready', 'POST', identity(fixture.owner))).status).toBe(409);
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'legacy', expectedRevision: status.body.revision })).status).toBe(200);
    });
    test('keeps provider credentials out of named resources and stores exact mutation receipts', async () => {
        const settings = readSettings(directories);
        settings.accountStorage = { 'AllowGlobalStyles-ada.png': 'true', 'AllowGlobalStyles-legacy.png': true,
            'AllowGlobalStyles-false.png': 'false', 'AllowGlobalStyles-case.png': 'True',
            'AllowGlobalStyles-private.png': privateKey, privateAccountValue: privateKey };
        writeSettings(directories, settings);
        const fixture = await admitted(), owned = identity(fixture.owner);
        const response = await request('/tavern-helper/browser/requests', 'POST', { ...owned, requestId: '1', type: 'resource', operation: 'openai.settings', args: {} });
        expect(response.status).toBe(200); expect(response.body.result).toMatchObject({ chat_completion_source: 'custom', custom_model: 'browser-model', preset_settings_openai: 'browser-test' });
        expect(JSON.stringify(response.body)).not.toContain(privateKey); expect(response.body.result).not.toHaveProperty('custom_url');
        const save = { ...owned, requestId: '2', type: 'save', patch: { browserSetting: { value: 7 } } };
        const first = await request('/tavern-helper/browser/requests', 'POST', save);
        expect(first.status).toBe(200); expect(first.body.status).toBe('done'); expect(first.body.result.settings.browserSetting).toEqual({ value: 7 });
        const duplicate = await request('/tavern-helper/browser/requests', 'POST', save);
        expect(duplicate.status).toBe(200); expect(duplicate.body).toEqual(first.body);
        expect((await request('/tavern-helper/browser/requests', 'POST', { ...save, patch: { browserSetting: 8 } })).status).toBe(409);
        expect((await request('/tavern-helper/browser/requests', 'POST', { ...owned, requestId: '3', type: 'resource', operation: '/secrets', args: {} })).status).toBe(422);
        expect((await request('/tavern-helper/browser/requests', 'POST', { ...owned, requestId: '4', type: 'resource', operation: 'openai.settings', args: { path: '/secrets' } })).status).toBe(400);
        expect((await request('/tavern-helper/browser/requests', 'POST', { ...owned, requestId: '5', type: 'resource', operation: 'settings.save', patch: { browserSetting: 9 } })).status).toBe(422);
        expect((await request('/tavern-helper/browser/requests', 'POST', { ...owned, requestId: 'unapproved-generation', type: 'resource', operation: 'generation.start', args: { invocationId: crypto.randomUUID(), method: 'generateRaw', config: { user_input: 'Must not dispatch without generation approval' } } })).status).toBe(403);
        expect(readSettings(directories).extension_settings.tavern_helper.browserSetting).toEqual({ value: 7 });
        const display = await browserResource(fixture.owner, 'display', 'display.snapshot');
        expect(display.status).toBe(200); expect(display.body.status).toBe('done');
        expect(display.body.result.powerUser.creatorNotesGlobalStyleAvatars).toEqual(['ada.png', 'legacy.png']);
        expect(display.body.result).not.toHaveProperty('accountStorage');
        expect(readSettings(directories).accountStorage).toEqual(settings.accountStorage);
        expect(JSON.stringify(display.body)).not.toContain(privateKey);
        expect(JSON.stringify(display.body)).not.toContain('https://private-provider.invalid');
        expect((await browserResource(fixture.owner, 'forged-display', 'display.snapshot', { chatId: 'another-chat' })).status).toBe(400);
    });
    test.each(['name', 'content', 'info', 'insert', 'remove', 'folder'])('saved browser script %s changes retire approval with an exact observation-only receipt', async changed => {
        const fixture = await admitted(), owned = identity(fixture.owner), before = readSettings(directories);
        const script = structuredClone(before.extension_settings.tavern_helper.script), first = script.scripts[0];
        if (changed === 'insert') script.scripts.push({ ...first, id: 'new-script', name: 'New script' });
        else if (changed === 'remove') script.scripts.shift();
        else if (changed === 'folder') script.scripts.push({ type: 'folder', id: 'new-folder', name: 'Folder', enabled: false, scripts: [{ ...first, id: 'nested-script' }] });
        else first[changed] = String(first[changed] ?? '') + ' edited';
        const save = { ...owned, requestId: `source-edit-${changed}`, type: 'save', patch: { script } };
        const receipt = await request('/tavern-helper/browser/requests', 'POST', save);
        expect(receipt.status).toBe(200); expect(receipt.body).toMatchObject({ status: 'done', result: { requiresReview: true, settings: { script } } });
        expect(readSettings(directories)).toEqual({ ...before, extension_settings: { ...before.extension_settings, tavern_helper: { ...before.extension_settings.tavern_helper, script } } });
        const bytes = fs.readFileSync(path.join(directories.root, 'settings.json'));
        expect((await request('/tavern-helper/browser/requests', 'POST', save)).body).toEqual(receipt.body);
        expect((await request('/tavern-helper/browser/requests', 'POST', { ...save, patch: { ...save.patch, changedReceipt: true } })).status).toBe(409);
        expect((await browserResource(fixture.owner, 'after-source-edit', 'openai.settings')).status).toBe(409);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(bytes);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...owned, realmDestroyed: true })).body.status).toBe('stopped');
        expect((await request('/tavern-helper/browser/start', 'POST', { ...fixture.body, admissionId: crypto.randomUUID() })).status).toBe(409);
        const next = await inspected(); expect(next.planDigest).not.toBe(fixture.body.expectedPlanDigest);
    });
    test.each(['null', 'array', 'scripts', 'content'])('browser script button/data edits retain approval and malformed %s source replacements never publish', async malformed => {
        const fixture = await admitted(), owned = identity(fixture.owner), before = readSettings(directories);
        const script = structuredClone(before.extension_settings.tavern_helper.script);
        script.scripts[0].data = { edited: true };
        script.scripts[0].button = { enabled: true, buttons: [{ name: 'New literal button', visible: true }] };
        const receipt = await request('/tavern-helper/browser/requests', 'POST', { ...owned, requestId: 'metadata-edit', type: 'save', patch: { script } });
        expect(receipt.status).toBe(200); expect(receipt.body.result.settings.script).toEqual(script); expect(receipt.body.result.requiresReview).not.toBe(true);
        expect((await browserResource(fixture.owner, 'after-metadata-edit', 'openai.settings')).status).toBe(200);
        const bytes = fs.readFileSync(path.join(directories.root, 'settings.json'));
        script.scripts[0].content = null;
        const replacement = malformed === 'null' ? null : malformed === 'array' ? [] : malformed === 'scripts' ? { ...script, scripts: 'broken' } : script;
        const save = { ...owned, requestId: 'malformed-source-edit', type: 'save', patch: { script: replacement } };
        const rejected = await request('/tavern-helper/browser/requests', 'POST', save);
        expect(rejected.body).toMatchObject({ status: 'done', error: { code: 'validation' } });
        expect((await request('/tavern-helper/browser/requests', 'POST', save)).body).toEqual(rejected.body);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(bytes);
        expect((await browserResource(fixture.owner, 'after-malformed-edit', 'openai.settings')).status).toBe(200);
    });
    test.each([null, [], 'broken'])('rejects corrupt creator notes account settings without substituting empty preferences: %j', async accountStorage => {
        const settings = readSettings(directories); settings.accountStorage = accountStorage; writeSettings(directories, settings);
        const fixture = await admitted();
        const response = await browserResource(fixture.owner, 'corrupt-notes-storage', 'display.snapshot');
        expect(response.status).toBe(422); expect(response.body.error.message).toContain('Stored account storage is invalid');
        expect(readSettings(directories).accountStorage).toEqual(accountStorage);
    });
    test('rejects oversized creator notes preference projections without truncating account storage', async () => {
        const settings = readSettings(directories);
        settings.accountStorage = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`AllowGlobalStyles-${index}-${'x'.repeat(65_536)}`, 'true']));
        writeSettings(directories, settings);
        const fixture = await admitted();
        const response = await browserResource(fixture.owner, 'oversized-notes-storage', 'display.snapshot');
        expect(response.status).toBe(413); expect(response.body.error.message).toContain('Nothing has been truncated');
        expect(readSettings(directories).accountStorage).toEqual(settings.accountStorage);
    });
    test.each(['data', 'owner', 'retired'])('fences source avatar inventory on %s loss without reading account files', async cause => {
        const fixture = await admitted({}, cause === 'data' ? ['dom', 'network'] : ['dom', 'network', 'data']);
        if (cause === 'retired') stopTavernHelperBrowser(session, { ...identity(fixture.owner), realmDestroyed: true });
        const owner = cause === 'owner' ? { ...fixture.owner, ownerId: crypto.randomUUID() } : fixture.owner;
        const read = jest.spyOn(fs, 'opendirSync');
        expect((await browserResource(owner, 'forbidden-avatar-inventory', 'personas.avatars')).status).toBe(cause === 'data' ? 403 : 409);
        expect((await browserResource(owner, 'forbidden-avatar-render', 'personas.render', { expectedRevision: 'a'.repeat(64) })).status).toBe(cause === 'data' ? 403 : 409);
        expect((await browserResource(owner, 'forbidden-unlink', 'personas.unlink', { expectedRevision: 'a'.repeat(64), personaId: null })).status).toBe(cause === 'data' ? 403 : 409);
        expect((await browserResource(owner, 'forbidden-view', 'personas.view', { expectedRevision: 'a'.repeat(64), viewRevision: 'b'.repeat(64), grid: true })).status).toBe(cause === 'data' ? 403 : 409);
        expect(read).not.toHaveBeenCalled();
    });

    test('reads actual source avatar filenames independently of registered Persona metadata without writes or parameterized paths', async () => {
        const settings = readSettings(directories);
        settings.power_user = { personas: { 'missing.png': 'Missing' }, persona_descriptions: {} };
        writeSettings(directories, settings);
        for (const name of ['z.png', 'orphan.webp', 'A.JPG']) fs.writeFileSync(path.join(directories.avatars, name), 'Not decoded by inventory');
        fs.writeFileSync(path.join(directories.avatars, 'ignore.txt'), 'Ignore');
        const fixture = await admitted(), before = fs.readFileSync(path.join(root, 'settings.json'));
        const response = await browserResource(fixture.owner, 'source-avatar-names', 'personas.avatars');
        expect(response).toMatchObject({ status: 200, body: { status: 'done', result: ['A.JPG', 'orphan.webp', 'z.png'] } });
        expect((await browserResource(fixture.owner, 'forged-avatar-path', 'personas.avatars', { directory: '../outside' })).status).toBe(400);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });

    test('silently initializes only actual missing Personas once per render without changing selection or private settings', async () => {
        const settings = readSettings(directories);
        settings.power_user = { personas: { 'absent.png': 'Named' }, persona_descriptions: { 'new.png': { opaque: 'retain' } }, persona_sort_order: 'desc' };
        settings.accountStorage = { Personas_PerPage: '10', unrelated: 'retain' };
        settings.user_avatar = 'absent.png';
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.avatars, 'new.png'), 'No pixels requested');
        const { owner } = await admitted(), expectedRevision = (await browserResource(owner, 'before-render', 'personas.read')).body.result.revision;
        const render = (key, args = { expectedRevision }) => browserResource(owner, key, 'personas.render', args);
        expect((await render('forged', { expectedRevision, avatars: ['extra.png'] })).body.error.code).toBe('validation');
        const saved = (await render('show')).body.result;
        expect(saved).toMatchObject({ fresh: true, avatars: ['new.png'], sort: 'desc', perPage: 10 });
        expect(saved.revision).not.toBe(expectedRevision);
        expect(readSettings(directories)).toMatchObject({ user_avatar: 'absent.png', accountStorage: settings.accountStorage,
            power_user: { personas: { 'absent.png': 'Named', 'new.png': '[Unnamed Persona]' }, persona_descriptions: {
                'new.png': { description: '', title: '', depth: 2, role: 0, position: 0, lorebook: '', opaque: 'retain' },
            } } });
        fs.writeFileSync(path.join(directories.avatars, 'later.png'), 'Still not registered');
        expect((await render('show')).body.result).toEqual({ ...saved, fresh: false });
        expect((await render('stale')).body.error.code).toBe('conflict');
        expect(readSettings(directories).power_user.personas['later.png']).toBeUndefined();
    });

    test('guards Persona view preferences independently of identity and preserves unrelated account storage', async () => {
        const settings = readSettings(directories);
        settings.accountStorage = { Personas_GridView: 'true', Personas_PerPage: '25', unrelated: 'keep' };
        settings.power_user.persona_sort_order = 'desc';
        writeSettings(directories, settings);
        const { owner } = await admitted();
        const expectedRevision = (await browserResource(owner, 'catalog', 'personas.read')).body.result.revision;
        const render = key => browserResource(owner, key, 'personas.render', { expectedRevision });
        const initial = (await render('drawer')).body.result;
        expect(initial).toMatchObject({ grid: true, perPage: 25, sort: 'desc' });
        const change = (key, args) => browserResource(owner, key, 'personas.view', { expectedRevision, viewRevision: initial.viewRevision, ...args });
        const original = readSettings(directories);
        for (const [index, args] of [{}, { perPage: 2 }, { sort: 'search' }, { grid: 'false' }, { grid: false, sort: 'asc' }, { grid: false, unrelated: 'drop' }].entries()) {
            expect((await change('bad-view-' + index, args)).body.error.code).toBe('validation');
        }
        expect((await change('stale-catalog', { expectedRevision: '0'.repeat(64), grid: false })).body.error.code).toBe('conflict');
        const grid = (await change('layout', { grid: false })).body.result;
        expect(grid).toEqual({ fresh: true, sort: 'desc', perPage: 25, grid: false, viewRevision: expect.any(String) });
        expect((await change('stale-layout', { perPage: 10 })).body.error.code).toBe('conflict');
        const order = (await change('order', { viewRevision: grid.viewRevision, sort: 'asc' })).body.result;
        const size = (await change('size', { viewRevision: order.viewRevision, perPage: 10 })).body.result;
        expect((await change('layout', { grid: false })).body.result).toEqual({ ...grid, fresh: false });
        expect((await render('reopen')).body.result).toMatchObject({ grid: false, sort: 'asc', perPage: 10, revision: expectedRevision, viewRevision: size.viewRevision });
        original.accountStorage.Personas_GridView = 'false';
        original.accountStorage.Personas_PerPage = '10';
        original.power_user.persona_sort_order = 'asc';
        expect(readSettings(directories)).toEqual(original);
    });

    test.each(['group', 'character'])('unlinks only the reviewed %s Persona connections without selecting, reloading, or replaying', async kind => {
        const group = kind === 'group', chat = group ? await selectedPersonaGroup() : await selectedPersonaChat(false, true);
        const id = group ? chat.selection.groupId : 'Ada.png', target = { type: kind, id };
        const other = { type: group ? 'character' : 'group', id, opaque: { keep: true } };
        const settings = readSettings(directories), descriptions = settings.power_user.persona_descriptions;
        descriptions['first.png'].connections = [target, other];
        descriptions['next.png'].connections = [other, target, target];
        descriptions['missing.png'] = { connections: [target] };
        writeSettings(directories, settings);
        const transcript = fs.readFileSync(chat.file), { owner } = await admitted(chat.selection);
        const admittedSettings = readSettings(directories);
        const expectedRevision = (await browserResource(owner, 'initial-links', 'personas.read')).body.result.revision;
        const unlink = (key, args) => browserResource(owner, key, 'personas.unlink', args);
        const one = { expectedRevision, personaId: 'next.png' };
        expect((await unlink('omitted', { expectedRevision })).body.error.code).toBe('validation');
        expect((await unlink('foreign', { ...one, target: other })).body.error.code).toBe('validation');
        expect((await unlink('unknown-link', { expectedRevision, personaId: 'foreign.png' })).body.error.code).toBe('conflict');
        const saved = (await unlink('one', one)).body.result;
        expect(saved).toEqual({ fresh: true, revision: expect.any(String) });
        admittedSettings.power_user.persona_descriptions['next.png'].connections = [other];
        expect(readSettings(directories)).toEqual(admittedSettings);
        expect((await unlink('stale-links', { expectedRevision, personaId: null })).body.error.code).toBe('conflict');
        const all = (await unlink('all', { expectedRevision: saved.revision, personaId: null })).body.result;
        expect((await unlink('one', one)).body.result).toEqual({ ...saved, fresh: false });
        expect((await browserResource(owner, 'current-links', 'personas.read')).body.result.revision).toBe(all.revision);
        admittedSettings.power_user.persona_descriptions['first.png'].connections = [other];
        admittedSettings.power_user.persona_descriptions['missing.png'].connections = [];
        expect(readSettings(directories)).toEqual(admittedSettings);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });

    test('rejects Persona list overflow before registering any orphan', async () => {
        const settings = readSettings(directories);
        settings.power_user = { personas: Object.fromEntries(Array.from({ length: 127 }, (_, i) => [i + '.png', 'Name'])), persona_descriptions: {} };
        writeSettings(directories, settings);
        for (const id of ['first.png', 'second.png']) fs.writeFileSync(path.join(directories.avatars, id), 'Orphan');
        const { owner } = await admitted(), expectedRevision = (await browserResource(owner, 'full-catalog', 'personas.read')).body.result.revision;
        const receipt = await browserResource(owner, 'too-many', 'personas.render', { expectedRevision });
        expect(receipt.body.error.message).toContain('size limit');
        expect(readSettings(directories).power_user.personas).toEqual(settings.power_user.personas);
    });

    test('publishes raw Persona name mappings separately from the string catalog without writes', async () => {
        const settings = readSettings(directories);
        settings.user_avatar = 'number.png';
        settings.power_user.personas = { 'number.png': 17, 'zero.png': 0, 'false.png': false, 'null.png': null };
        settings.power_user.persona_descriptions = { 'number.png': { title: null, description: 42, position: 1, depth: '7', role: '2', lorebook: false, connections: null } };
        writeSettings(directories, settings);
        const fixture = await admitted();
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        const response = await browserResource(fixture.owner, 'raw-persona-names', 'personas.read');
        expect(response.status).toBe(200);
        expect(response.body.result.powerUser.personas).toEqual(settings.power_user.personas);
        expect(response.body.result.powerUser.persona_descriptions).toEqual(settings.power_user.persona_descriptions);
        for (const [id, name] of Object.entries(settings.power_user.personas)) {
            expect(response.body.result.personas).toContainEqual({ id, name: String(name) });
        }
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
    });

    test.each([undefined, true, false])('publishes readonly source Persona fields and acknowledges each identity change only once (multi-connections=%s)', async allowMultiConnections => {
        const settings = readSettings(directories);
        for (const id of ['first.png', 'next.png']) fs.copyFileSync(path.join(serverDirectory, 'default/content/companion-user.png'), path.join(directories.avatars, id));
        const nextAvatarPath = path.join(directories.avatars, 'next.png');
        fs.writeFileSync(nextAvatarPath, writeCard(fs.readFileSync(nextAvatarPath), JSON.stringify({ name: 'Next', secret: privateKey })));
        settings.user_avatar = 'first.png'; settings.username = 'First';
        settings.power_user = {
            unrelated_private: { api_key: privateKey }, personas: { 'next.png': 'Next', 'first.png': 'First' }, default_persona: 'next.png',
            persona_descriptions: {
                'first.png': { description: 'First persona for {{user}}', position: 1, vendor_private: privateKey, connections: [{ type: 'character', id: 'Ada', api_key: privateKey }] },
                'orphan.png': { description: 'Orphan descriptor', vendor_private: privateKey, connections: [{ type: 'character', id: 'Ada', api_key: privateKey }] },
                'next.png': { description: 'Next persona for {{user}}', title: 'Next title', position: 0, depth: 2, role: 0 },
            },
            persona_description: 'First persona for {{user}}', persona_description_position: 0, persona_description_depth: 2, persona_description_role: 0,
            ...(allowMultiConnections === undefined ? {} : { persona_allow_multi_connections: allowMultiConnections }),
        };
        writeSettings(directories, settings);
        const fixture = await admitted();
        const first = await browserResource(fixture.owner, 'persona-snapshot', 'personas.read');
        expect(first.status).toBe(200);
        expect(first.body.result).toMatchObject({ selectedId: 'first.png', username: 'First', powerUser: {
            personas: { 'first.png': 'First', 'next.png': 'Next' }, default_persona: 'next.png', persona_description: 'First persona for {{user}}',
            persona_show_notifications: true, persona_auto_lock: false, persona_allow_multi_connections: allowMultiConnections ?? false,
            persona_descriptions: { 'first.png': { position: 1, connections: [{ type: 'character', id: 'Ada' }] }, 'orphan.png': { description: 'Orphan descriptor', connections: [{ type: 'character', id: 'Ada' }] } },
        } });
        expect(Object.values(first.body.result.powerUser.personas)).toEqual(['Next', 'First']);
        expect(Object.keys(first.body.result.powerUser.persona_descriptions)).toEqual(['first.png', 'orphan.png', 'next.png']);
        expect(first.body.result.personas.map(persona => persona.id)).not.toContain('orphan.png');
        expect(JSON.stringify(first.body)).not.toContain(privateKey);
        expect(first.body.result.powerUser).not.toHaveProperty('unrelated_private');
        expect(first.body.result.powerUser.persona_descriptions['first.png']).not.toHaveProperty('vendor_private');
        const [concurrentRead, selected] = await Promise.all([
            browserResource(fixture.owner, 'persona-concurrent-macros', 'macro.snapshot'),
            startPersona(fixture.owner, 'persona-next', 'next.png'),
        ]);
        expect(concurrentRead.status).toBe(200);
        expect(selected.value).toMatchObject({ state: 'done', result: { catalog: { selectedId: 'next.png', username: 'Next', powerUser: { persona_description: 'Next persona for {{user}}' } } } });
        const { avatarImage: selectedPixels, ...selectedSnapshot } = selected.value.result.catalog;
        expect(selectedPixels).toMatch(/^data:image\/png;base64,/);
        const avatarChunks = extractPngChunks(Buffer.from(selectedPixels.slice('data:image/png;base64,'.length), 'base64'));
        expect(avatarChunks.some(chunk => chunk.name === 'IDAT')).toBe(true);
        expect(avatarChunks.every(chunk => ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'].includes(chunk.name))).toBe(true);
        expect(Object.keys(selectedSnapshot.powerUser.personas)).toEqual(['next.png', 'first.png']);
        expect((await browserResource(fixture.owner, 'persona-next', 'personas.select.start', selected.args)).body).toEqual(selected.started.body);
        expect((await browserResource(fixture.owner, 'persona-next', 'personas.select.start', { ...selected.args, id: 'first.png' })).status).toBe(409);
        const current = await browserResource(fixture.owner, 'persona-observe', 'personas.read');
        expect(current.body.result).toEqual(selectedSnapshot);
        expect(readSettings(directories).username).toBe('Next');
        expect(JSON.stringify(selected.value)).not.toContain(privateKey);
        const firstAvatarPath = path.join(directories.avatars, 'first.png');
        const firstAvatar = fs.readFileSync(firstAvatarPath);
        const settingsBeforeInvalidAvatar = fs.readFileSync(path.join(root, 'settings.json'));
        fs.writeFileSync(firstAvatarPath, 'not a PNG');
        const invalidArgs = { id: 'first.png', expectedRevision: selectedSnapshot.revision };
        const rejected = await browserResource(fixture.owner, 'invalid-avatar-once', 'personas.select.start', invalidArgs);
        expect(rejected.status).toBe(200);
        expect(rejected.body).toMatchObject({ status: 'done', error: { code: 'validation' } });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settingsBeforeInvalidAvatar);
        fs.writeFileSync(firstAvatarPath, firstAvatar);
        expect((await browserResource(fixture.owner, 'invalid-avatar-once', 'personas.select.start', invalidArgs)).body).toEqual(rejected.body);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settingsBeforeInvalidAvatar);
    });
    test.each([true, false].flatMap(autoLock => [true, false].map(locked => [autoLock, locked])))('applies configured browser Persona auto-lock (%s, existing lock=%s) without rewriting history or replaying selection', async (autoLock, locked) => {
        const chat = await selectedPersonaChat(false, autoLock);
        if (!locked) { delete chat.rows[0].chat_metadata.persona; writeChat(chat.file, chat.rows); }
        const fixture = await admitted(chat.selection);
        const result = await startPersona(fixture.owner, 'persona-select', 'next.png');
        expect(result.value).toMatchObject({ state: 'done', result: { catalog: { selectedId: 'next.png', username: 'Next' }, requiresReview: false } });
        const metadata = { ...chat.rows[0].chat_metadata, ...(autoLock ? { persona: 'next.png' } : {}) };
        expect(result.value.result.chat.metadata).toEqual(metadata);
        const expectedHeader = { ...chat.rows[0], chat_metadata: metadata };
        expect(fs.readFileSync(chat.file, 'utf8').split('\n').map(JSON.parse)).toEqual([expectedHeader, chat.rows[1]]);
        expect((await browserResource(fixture.owner, 'persona-observe', 'personas.read')).body.result.selectedId).toBe('next.png');
        const settings = fs.readFileSync(path.join(root, 'settings.json')), transcript = fs.readFileSync(chat.file);
        expect((await browserResource(fixture.owner, 'persona-select', 'personas.select.start', result.args)).body).toEqual(result.started.body);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });
    test.each([true, false])('rebuilds a pristine browser greeting once and requires fresh approval (auto-lock %s)', async autoLock => {
        const chat = await selectedPersonaChat(true, autoLock), fixture = await admitted(chat.selection);
        const result = await startPersona(fixture.owner, 'persona-select', 'next.png');
        expect(result.value).toMatchObject({ state: 'pending', callback: { event: 'character_edited' } });
        expect((await browserResource(fixture.owner, 'persona-select-ack', 'personas.select.ack', {
            invocationId: result.value.invocationId, callbackId: result.value.callback.callbackId,
        })).body.result).toEqual({ acknowledged: true });
        const done = await observePersona(fixture.owner, { invocationId: result.value.invocationId, state: 'pending' });
        expect(done).toMatchObject({ state: 'done', result: { catalog: { selectedId: 'next.png', username: 'Next' }, requiresReview: true } });
        const rows = fs.readFileSync(chat.file, 'utf8').split('\n').map(JSON.parse);
        expect(rows[0]).toEqual({ ...chat.rows[0], chat_metadata: { ...chat.rows[0].chat_metadata, persona: autoLock ? 'next.png' : 'first.png', variables: { greetingRuns: 1, keep: true } } });
        expect(rows[1]).toMatchObject({ name: 'Ada', is_user: false, mes: 'Hello Next: Next persona1' });
        expect(JSON.stringify(done)).not.toContain(privateKey);
        const transcript = fs.readFileSync(chat.file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        expect((await browserResource(fixture.owner, 'persona-select', 'personas.select.start', result.args)).status).toBe(409);
        expect((await browserResource(fixture.owner, 'persona-terminal', 'personas.select.poll', { invocationId: done.invocationId })).body.result).toEqual(done);
        expect((await browserResource(fixture.owner, 'persona-after-review', 'personas.read')).status).toBe(409);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(fixture.owner), realmDestroyed: true })).status).toBe(200);
        const fresh = await admitted(chat.selection);
        expect((await startPersona(fresh.owner, 'same-persona', 'next.png')).value).toMatchObject({ state: 'done', result: { identityChanged: false, catalog: { selectedId: 'next.png' } } });
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });
    test('retains the generation fence before browser Persona identity or lock publication', async () => {
        const chat = await selectedPersonaChat(false, true), fixture = await admitted(chat.selection);
        const catalog = await browserResource(fixture.owner, 'persona-read', 'personas.read');
        const args = { id: 'next.png', expectedRevision: catalog.body.result.revision };
        const settings = fs.readFileSync(path.join(root, 'settings.json')), transcript = fs.readFileSync(chat.file);
        createGeneration({ handle: session.handle, ...chat.selection, clientRequestId: 'persona-active-generation', type: 'normal', directories });
        const result = await browserResource(fixture.owner, 'persona-select', 'personas.select.start', args);
        const done = await observePersona(fixture.owner, result.body.result);
        expect(done).toMatchObject({ state: 'done', error: { code: 'conflict' } });
        expect((await browserResource(fixture.owner, 'persona-terminal', 'personas.select.poll', { invocationId: done.invocationId })).body.result).toEqual(done);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(chat.file)).toEqual(transcript);
    });
    test('retains an unknown browser Persona receipt after a failed greeting publication without retrying it', async () => {
        const chat = await selectedPersonaChat(true, false), fixture = await admitted(chat.selection);
        await browserResource(fixture.owner, 'persona-read', 'personas.read');
        const before = fs.readFileSync(chat.file), rename = fs.renameSync; let attempts = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === chat.file) { attempts++; throw Object.assign(new Error('Greeting publication failed'), { code: 'EIO' }); }
            return rename(source, destination);
        });
        const result = await startPersona(fixture.owner, 'persona-select', 'next.png');
        expect(result.value).toMatchObject({ state: 'pending', callback: { event: 'character_edited' } });
        expect((await browserResource(fixture.owner, 'persona-select-ack', 'personas.select.ack', {
            invocationId: result.value.invocationId, callbackId: result.value.callback.callbackId,
        })).body.result).toEqual({ acknowledged: true });
        const done = await observePersona(fixture.owner, { invocationId: result.value.invocationId, state: 'pending' });
        expect(done).toMatchObject({ state: 'done', error: { code: 'unknown', message: expect.stringContaining('Do not automatically retry') } });
        expect(readSettings(directories).user_avatar).toBe('next.png');
        expect(fs.readFileSync(chat.file)).toEqual(before);
        const settings = fs.readFileSync(path.join(root, 'settings.json'));
        expect((await browserResource(fixture.owner, 'persona-terminal', 'personas.select.poll', { invocationId: done.invocationId })).body.result).toEqual(done);
        expect((await browserResource(fixture.owner, 'persona-select', 'personas.select.start', result.args)).status).toBe(409);
        expect(attempts).toBe(1);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(chat.file)).toEqual(before);
    });
    test('does not disclose source Persona settings without explicit data approval', async () => {
        const fixture = await admitted({}, ['dom', 'network']);
        const response = await browserResource(fixture.owner, 'denied-persona-snapshot', 'personas.read');
        expect(response.status).toBe(403);
        expect(response.body).not.toHaveProperty('result');
    });
    test('commits owner-bound macro variables with durable receipts without changing the engine, secrets or message rows', async () => {
        const chat = await selectedChat(), settings = readSettings(directories);
        settings.extension_settings.variables = { global: { old: 'global' }, vendor: 'keep' };
        settings.power_user = { ...settings.power_user, experimental_macro_engine: false, send_on_enter: -1 };
        writeSettings(directories, settings);
        chat.rows[0].extraHeader = 'keep'; chat.rows[0].chat_metadata.variables = { count: 2 }; writeChat(chat.file, chat.rows);
        const fixture = await admitted(chat.selection), owner = fixture.owner;
        const snapshot = await browserResource(owner, 'macro-snapshot', 'macro.snapshot');
        expect(snapshot.status).toBe(200);
        expect(snapshot.body.result).toMatchObject({ global: { variables: { old: 'global' }, experimental: false }, chat: { variables: { count: 2 } }, context: { powerUser: { send_on_enter: -1 } } });
        expect(JSON.stringify(snapshot.body)).not.toContain(privateKey);
        const globalArgs = { scope: 'global', expectedRevision: snapshot.body.result.global.revision, variables: { counter: 1 } };
        const global = await browserResource(owner, 'macro-global', 'macro.commit', globalArgs);
        expect(global.body).toMatchObject({ status: 'done', result: { variables: { counter: 1 }, experimental: false, requiresReview: false } });
        expect((await browserResource(owner, 'macro-global', 'macro.commit', globalArgs)).body).toEqual(global.body);
        expect((await browserResource(owner, 'macro-global', 'macro.commit', { ...globalArgs, variables: { counter: 8 } })).status).toBe(409);
        expect((await browserResource(owner, 'forged-chat', 'macro.commit', { scope: 'chat', expectedRevision: snapshot.body.result.chat.revision, variables: {}, chatId: 'another-chat' })).status).toBe(400);
        expect((await browserResource(owner, 'forged-engine', 'macro.commit', { ...globalArgs, experimental: true })).status).toBe(400);
        expect((await browserResource(owner, 'forged-scope', 'macro.commit', { ...globalArgs, scope: ['global'] })).status).toBe(400);
        const localArgs = { scope: 'chat', expectedRevision: snapshot.body.result.chat.revision, variables: { count: 3 } };
        const local = await browserResource(owner, 'macro-local', 'macro.commit', localArgs);
        expect(local.body).toMatchObject({ status: 'done', result: { variables: { count: 3 }, requiresReview: false } });
        const next = await browserResource(owner, 'macro-local-next', 'macro.commit', { scope: 'chat', expectedRevision: local.body.result.revision, variables: { count: 4 } });
        expect(next.body).toMatchObject({ status: 'done', result: { variables: { count: 4 }, requiresReview: false } });
        expect((await browserResource(owner, 'macro-local', 'macro.commit', localArgs)).body).toEqual(local.body);
        const saved = fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(saved).toEqual([{ ...chat.rows[0], chat_metadata: { opaque: true, variables: { count: 4 } } }, chat.rows[1]]);
        const after = readSettings(directories);
        expect(after.extension_settings.variables).toEqual({ global: { counter: 1 }, vendor: 'keep' });
        expect(after.power_user.experimental_macro_engine).toBe(false); expect(after.oai_settings.api_key_custom).toBe(privateKey);
        expect(after.power_user.send_on_enter).toBe(-1);
        expect((await browserResource(owner, 'macro-snapshot-next', 'macro.snapshot')).body.result.chat.variables).toEqual({ count: 4 });
    });
    test('rejects external and concurrent stale macro snapshots rather than merging or replaying them', async () => {
        const fixture = await admitted(), owner = fixture.owner;
        const snapshot = (await browserResource(owner, 'initial', 'macro.snapshot')).body.result;
        expect(snapshot.chat).toBeNull();
        const settings = readSettings(directories);
        settings.extension_settings.variables = { global: { external: 'keep' } }; writeSettings(directories, settings);
        const stale = await browserResource(owner, 'stale', 'macro.commit', { scope: 'global', expectedRevision: snapshot.global.revision, variables: { external: 'lost' } });
        expect(stale.body).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ external: 'keep' });
        const fresh = (await browserResource(owner, 'fresh', 'macro.snapshot')).body.result.global;
        const results = await Promise.all([1, 2].map(counter => browserResource(owner, `concurrent-${counter}`, 'macro.commit', { scope: 'global', expectedRevision: fresh.revision, variables: { counter } })));
        const success = results.filter(value => value.body.result), conflicts = results.filter(value => value.body.error?.code === 'conflict');
        expect(success).toHaveLength(1); expect(conflicts).toHaveLength(1);
        expect(readSettings(directories).extension_settings.variables.global).toEqual(success[0].body.result.variables);
        expect((await browserResource(owner, 'unselected', 'macro.commit', { scope: 'chat', expectedRevision: fresh.revision, variables: {} })).status).toBe(409);
    });
    test('requires data approval for macro reads and writes', async () => {
        const fixture = await admitted({}, ['dom', 'network']), before = fs.readFileSync(path.join(directories.root, 'settings.json'), 'utf8');
        expect((await browserResource(fixture.owner, 'read', 'macro.snapshot')).status).toBe(403);
        expect((await browserResource(fixture.owner, 'display', 'display.snapshot')).status).toBe(403);
        expect((await browserResource(fixture.owner, 'mode', 'display.mode.set', { mode: 2, expectedRevision: '0'.repeat(64) })).status).toBe(403);
        expect((await browserResource(fixture.owner, 'write', 'macro.commit', { scope: 'global', expectedRevision: '0'.repeat(64), variables: { denied: true } })).status).toBe(403);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'), 'utf8')).toBe(before);
    });
    test('retains generation admission fences on chat macro writes while allowing future-turn global changes', async () => {
        const chat = await selectedChat(), fixture = await admitted(chat.selection), owner = fixture.owner;
        const snapshot = (await browserResource(owner, 'before-admission', 'macro.snapshot')).body.result;
        const before = fs.readFileSync(chat.file, 'utf8');
        createGeneration({ handle: session.handle, ...chat.selection, clientRequestId: 'active-macro-fence', type: 'normal', directories });
        const local = await browserResource(owner, 'blocked-local', 'macro.commit', { scope: 'chat', expectedRevision: snapshot.chat.revision, variables: { count: 7 } });
        expect(local.body).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(fs.readFileSync(chat.file, 'utf8')).toBe(before);
        const global = await browserResource(owner, 'allowed-global', 'macro.commit', { scope: 'global', expectedRevision: snapshot.global.revision, variables: { nextTurn: true } });
        expect(global.body).toMatchObject({ status: 'done', result: { variables: { nextTurn: true }, requiresReview: false } });
    });
    test.each(['chat.snapshot', 'display.snapshot', 'macro.snapshot', 'regex.snapshot'])('rejects %s after transcript changes without relying on a later lease tick', async operation => {
        const chat = await selectedChat(), periodic = jest.spyOn(globalThis, 'setInterval');
        let fixture;
        try { fixture = await admitted(chat.selection); }
        finally {
            // Each read must validate approval independently of background lease checks.
            for (const result of periodic.mock.results) if (result.type === 'return') clearInterval(result.value);
            periodic.mockRestore();
        }
        const rows = structuredClone(chat.rows);
        rows[1].mes = 'Unreviewed replacement message';
        fs.writeFileSync(chat.file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
        const result = await browserResource(fixture.owner, 'read-after-change', operation);
        expect(result.status).toBe(409);
        expect(result.body.result).toBeUndefined();
        expect(fs.readFileSync(chat.file, 'utf8')).toContain('Unreviewed replacement message');
    });
    test('acknowledges persisted macro effects but fences the realm instead of silently approving changed HTML', async () => {
        const chat = await selectedChat(), settings = readSettings(directories);
        settings.extension_settings.variables = { global: { display: 'Approved' } };
        settings.extension_settings.regex = [{ id: 'macro-view', disabled: false, findRegex: '/Reviewed/g', replaceString: '{{getglobalvar::display}}', trimStrings: [], placement: [2], markdownOnly: true, promptOnly: false, runOnEdit: true, substituteRegex: 0, minDepth: null, maxDepth: null }];
        writeSettings(directories, settings);
        const fixture = await admitted(chat.selection), owner = fixture.owner;
        expect(fixture.plan.chatMessages[0].html).toContain('Approved chat message');
        const snapshot = (await browserResource(owner, 'before-review', 'macro.snapshot')).body.result;
        const committed = await browserResource(owner, 'changed-display', 'macro.commit', { scope: 'global', expectedRevision: snapshot.global.revision, variables: { display: 'Unreviewed' } });
        expect(committed.body).toMatchObject({ status: 'done', result: { variables: { display: 'Unreviewed' }, requiresReview: true } });
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ display: 'Unreviewed' });
        expect((await browserResource(owner, 'after-review', 'macro.snapshot')).status).toBe(409);
        expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
        expect((await request('/tavern-helper/browser/ready', 'POST', identity(owner))).status).toBe(409);
        expect(readBrowserExecutionOwner(session).status).not.toBe('stopped');
    });
    test('does not approve concurrent non-variable header changes just because rendered HTML stays identical', async () => {
        const chat = await selectedChat(), fixture = await admitted(chat.selection), owner = fixture.owner;
        const snapshot = (await browserResource(owner, 'before-header-race', 'macro.snapshot')).body.result;
        const open = fs.openSync;
        let changed = false;
        const intercept = jest.spyOn(fs, 'openSync').mockImplementation((target, ...args) => {
            const descriptor = open(target, ...args);
            if (!changed && String(target) === chat.file) {
                const bytes = Buffer.alloc(fs.fstatSync(descriptor).size);
                const length = fs.readSync(descriptor, bytes, 0, bytes.length, 0);
                const rows = bytes.toString('utf8', 0, length).trim().split('\n').map(line => JSON.parse(line));
                if (rows[0].chat_metadata.variables?.macroRace === 17) {
                    changed = true;
                    rows[0].externalHeader = 'changed outside this macro commit';
                    fs.writeFileSync(chat.file, rows.map(row => JSON.stringify(row)).join('\n'));
                }
            }
            return descriptor;
        });
        const committed = await browserResource(owner, 'header-race', 'macro.commit', { scope: 'chat', expectedRevision: snapshot.chat.revision, variables: { macroRace: 17 } });
        intercept.mockRestore();
        expect(changed).toBe(true);
        expect(committed.body).toMatchObject({ status: 'done', result: { variables: { macroRace: 17 }, requiresReview: true } });
        const saved = JSON.parse(fs.readFileSync(chat.file, 'utf8').split('\n')[0]);
        expect(saved).toMatchObject({ externalHeader: 'changed outside this macro commit', chat_metadata: { variables: { macroRace: 17 } } });
        const inspected = await request('/tavern-helper/browser/plan?' + new URLSearchParams(chat.selection));
        expect(inspected.status).toBe(200); expect(inspected.body.chatMessages).toEqual(fixture.plan.chatMessages);
        expect((await browserResource(owner, 'after-header-race', 'macro.snapshot')).status).toBe(409);
    });
    test('does not publish macro effects after the approved source changes', async () => {
        const fixture = await admitted(), owner = fixture.owner;
        const snapshot = (await browserResource(owner, 'before-source', 'macro.snapshot')).body.result;
        fs.appendFileSync(path.join(extension, 'index.js'), '\nglobalThis.unreviewedCode = true;');
        const rejected = await browserResource(owner, 'changed-source', 'macro.commit', { scope: 'global', expectedRevision: snapshot.global.revision, variables: { mustNotSave: true } });
        expect(rejected.body).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(readSettings(directories).extension_settings.variables?.global ?? {}).toEqual(snapshot.global.variables);
    });
    test.each(['index.js', 'added.html'])('fences native writes when the admitted bundle asset %s changes', async asset => {
        const { owner } = await admitted();
        const snapshot = (await browserResource(owner, 'before-bundle-change', 'macro.snapshot')).body.result;
        fs.writeFileSync(path.join(extension, asset), asset.endsWith('.js') ? 'globalThis.changedEntry = true;' : '<p>Unreviewed template</p>');
        const rejected = await browserResource(owner, 'after-bundle-change', 'macro.commit', { scope: 'global', expectedRevision: snapshot.global.revision, variables: { unreviewed: true } });
        expect(rejected.body).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(readSettings(directories).extension_settings.variables?.global ?? {}).toEqual(snapshot.global.variables);
        expect((await browserResource(owner, 'fenced-bundle', 'macro.snapshot')).status).toBe(409);
    });
    test('data-approved browser Slash queries installed extensions and acknowledges /count without native display access', async () => {
        const { selection, file } = await selectedChat();
        writeChat(file, [{ chat_metadata: {} }, { name: 'Ada', mes: 'Hello' }, { is_system: true, mes: 'skip' }, { name: 'Reader', is_user: true, mes: 'world' }]);
        const before = fs.readFileSync(file);
        const { owner } = await admitted(selection);
        const run = async command => {
            const invocationId = crypto.randomUUID();
            const response = await browserResource(owner, crypto.randomUUID(), 'slash.start', { invocationId, command, commands: [] });
            expect(response.status).toBe(200);
            return { invocationId, value: await settledBrowserSlash(owner, invocationId, crypto.randomUUID()) };
        };
        expect((await run('/extension-installed js-slash-runner')).value).toMatchObject({ state: 'done', result: { pipe: 'true' } });
        expect((await run('/extension-state third-party/JS-Slash-Runner')).value).toMatchObject({ state: 'done', result: { pipe: 'true' } });
        const { invocationId, value } = await run('/count');
        expect(value).toMatchObject({ state: 'callback', kind: 'diagnostic', message: 'Token count: 8' });
        const { callbackId, revision, scopes, closures } = value;
        const ack = await browserResource(owner, crypto.randomUUID(), 'slash.ack', { invocationId, callbackId, revision, scopes, closures });
        expect(ack.body.result).toMatchObject({ acknowledged: true });
        expect(await settledBrowserSlash(owner, invocationId, crypto.randomUUID())).toMatchObject({ state: 'done', result: { pipe: '8' } });
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('keeps effect-free browser Regex live and observes duplicate starts without changing native data', async () => {
        const configuration = readSettings(directories);
        configuration.extension_settings.regex = [{ id: 'browser-regex', scriptName: 'Browser regex', findRegex: '/needle/g', replaceString: 'masked', placement: [2], opaque: { retained: true } }];
        writeSettings(directories, configuration);
        const { owner } = await admitted();
        const before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const start = { invocationId: crypto.randomUUID(), command: '/regex name="BROWSER REGEX" needle', commands: [] };
        expect((await browserResource(owner, 'regex-no-effect-start', 'slash.start', start)).status).toBe(200);
        const terminal = await settledBrowserSlash(owner, start.invocationId, 'regex-no-effect-poll');
        expect(terminal).toMatchObject({ state: 'done', result: { pipe: 'masked' } });
        expect(terminal.requiresReview).not.toBe(true);
        for (const requestId of ['regex-no-effect-start', 'regex-no-effect-repeat']) {
            expect((await browserResource(owner, requestId, 'slash.start', start)).body.result).toEqual(terminal);
        }
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        expect((await browserResource(owner, 'regex-no-effect-live', 'macro.snapshot')).status).toBe(200);
    });

    test.each([
        ['toggle', '/regex-toggle quiet=true "Browser regex"', true],
        ['already-on', '/regex-toggle state=on quiet=true "Browser regex"', false],
        ['macro', '/regex name="Browser macro" needle', false],
    ])('retires browser Regex %s publication with a durable receipt and never runs the remaining pipeline', async (kind, command, disabled) => {
        const configuration = readSettings(directories);
        const rule = { id: 'browser-regex', scriptName: 'Browser regex', findRegex: '/needle/g', replaceString: 'masked', placement: [2], disabled: false, opaque: { retained: true } };
        configuration.extension_settings.regex = [rule, { id: 'browser-macro', scriptName: 'Browser macro', findRegex: '/needle/g', replaceString: '{{incglobalvar::browser_regex_count}}masked', placement: [2] }];
        configuration.extension_settings.character_allowed_regex = ['Previously approved.png'];
        configuration.extension_settings.preset_allowed_regex = { openai: ['Previously approved preset'] };
        writeSettings(directories, configuration);
        const { owner } = await admitted();
        const start = { invocationId: crypto.randomUUID(), command: command + ' | /incglobalvar browser_regex_after_review', commands: [] };
        expect((await browserResource(owner, 'regex-effect-start', 'slash.start', start)).status).toBe(200);
        const terminal = await settledBrowserSlash(owner, start.invocationId, 'regex-effect-poll');
        expect(terminal).toMatchObject({ state: 'error', requiresReview: true });
        const saved = readSettings(directories);
        expect(saved.extension_settings.regex[0]).toEqual({ ...rule, disabled });
        expect(saved.extension_settings.variables?.global?.browser_regex_after_review).toBeUndefined();
        expect(saved.extension_settings.variables?.global?.browser_regex_count).toBe(kind === 'macro' ? 1 : undefined);
        expect(saved.extension_settings.character_allowed_regex).toEqual(configuration.extension_settings.character_allowed_regex);
        expect(saved.extension_settings.preset_allowed_regex).toEqual(configuration.extension_settings.preset_allowed_regex);
        expect(observeCompletedBrowserExecutionOperation(session, identity(owner), { requestId: `slash:start:${start.invocationId}`, operation: 'slash.start', args: start })).toMatchObject({ dispatchAuthorized: false, status: 'done', result: { state: 'error', requiresReview: true } });
        const after = fs.readFileSync(path.join(directories.root, 'settings.json'));
        for (const requestId of ['regex-effect-start', 'regex-effect-repeat']) {
            expect((await browserResource(owner, requestId, 'slash.start', start)).status).toBe(409);
        }
        expect((await browserResource(owner, 'regex-effect-reobserve', 'slash.poll', { invocationId: start.invocationId })).body.result).toEqual(terminal);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(after);
        expect((await browserResource(owner, 'regex-effect-retired', 'macro.snapshot')).status).toBe(409);
        expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
    });

    test.each(['character', 'preset'].flatMap(scope => ['execute', 'toggle'].flatMap(operation => [false, true].map(allowed => [scope, operation, allowed]))))('requires the existing %s grant for browser Regex %s with approval %s', async (scope, operation, allowed) => {
        const chat = await selectedChat();
        const rule = { id: 'scoped-browser-regex', scriptName: 'Scopéd regex', findRegex: '/needle/g', replaceString: 'scoped', placement: [2], opaque: { retained: true } };
        const configuration = readSettings(directories);
        configuration.extension_settings.character_allowed_regex = scope === 'character' && allowed ? ['Ada.png'] : [];
        configuration.extension_settings.preset_allowed_regex = scope === 'preset' && allowed ? { openai: ['browser-test'] } : {};
        if (scope === 'preset') configuration.oai_settings.extensions = { regex_scripts: [rule], opaque: { retained: true } };
        writeSettings(directories, configuration);
        if (scope === 'character') {
            const card = readCharacterSync(session, 'Ada');
            card.raw.extensions.regex_scripts = [rule];
            await saveCharacter(session, { characterId: 'Ada', card: card.raw, create: false, expectedRevision: card.revision });
        }
        const { owner } = await admitted(chat.selection);
        const settingsFile = path.join(directories.root, 'settings.json'), cardFile = path.join(directories.characters, 'Ada.png');
        const settingsBefore = fs.readFileSync(settingsFile), cardBefore = fs.readFileSync(cardFile), chatBefore = fs.readFileSync(chat.file);
        const state = { invocationId: crypto.randomUUID(), command: '/regex-state "SCOPED REGEX"', commands: [] };
        expect((await browserResource(owner, 'scoped-regex-state', 'slash.start', state)).status).toBe(200);
        expect(await settledBrowserSlash(owner, state.invocationId, 'scoped-regex-state-poll')).toMatchObject({ state: 'done', result: { pipe: 'true' } });
        const start = { invocationId: crypto.randomUUID(), command: operation === 'execute' ? '/regex name="SCOPÉD REGEX" needle' : '/regex-toggle quiet=true "SCOPED REGEX"', commands: [] };
        expect((await browserResource(owner, 'scoped-regex-start', 'slash.start', start)).status).toBe(200);
        const terminal = await settledBrowserSlash(owner, start.invocationId, 'scoped-regex-poll');
        if (allowed && operation === 'execute') {
            expect(terminal).toMatchObject({ state: 'done', result: { pipe: 'scoped' } });
        } else {
            expect(terminal).toMatchObject({ state: 'error' });
            if (allowed) expect(terminal.requiresReview).toBe(true);
        }
        const saved = readSettings(directories), card = readCharacterSync(session, 'Ada');
        expect(saved.extension_settings.character_allowed_regex).toEqual(configuration.extension_settings.character_allowed_regex);
        expect(saved.extension_settings.preset_allowed_regex).toEqual(configuration.extension_settings.preset_allowed_regex);
        expect(fs.readFileSync(chat.file)).toEqual(chatBefore);
        if (allowed && operation === 'toggle') {
            const scripts = scope === 'character' ? card.raw.extensions.regex_scripts : saved.oai_settings.extensions.regex_scripts;
            expect(scripts).toEqual([{ ...rule, disabled: true }]);
            expect((await browserResource(owner, 'scoped-regex-after-toggle', 'macro.snapshot')).status).toBe(409);
        } else {
            expect(fs.readFileSync(settingsFile)).toEqual(settingsBefore);
            expect(fs.readFileSync(cardFile)).toEqual(cardBefore);
            expect((await browserResource(owner, 'scoped-regex-still-live', 'macro.snapshot')).status).toBe(200);
        }
    });

    test('runs browser Slash against durable native variables once and rejects conflicting invocation reuse', async () => {
        const chat = await selectedChat();
        chat.rows[0].chat_metadata.variables = { count: 2 };
        writeChat(chat.file, chat.rows);
        const { owner } = await admitted(chat.selection);
        const start = { invocationId: crypto.randomUUID(), command: '/addvar key=count 3 | /getvar count', commands: [] };
        const first = await browserResource(owner, 'slash-first', 'slash.start', start);
        expect(first.status).toBe(200);
        expect((await browserResource(owner, 'slash-observe-start', 'slash.start', start)).status).toBe(200);
        let terminal;
        const deadline = Date.now() + 5000;
        do {
            const response = await browserResource(owner, 'slash-observe', 'slash.poll', { invocationId: start.invocationId });
            expect(response.status).toBe(200);
            terminal = response.body.result;
            if (terminal.state !== 'pending') break;
            await new Promise(resolve => setTimeout(resolve, 10));
        } while (Date.now() < deadline);
        expect(terminal).toMatchObject({ state: 'done', result: { pipe: '5' } });
        expect((await browserResource(owner, 'slash-observe-finished', 'slash.start', start)).status).toBe(200);
        const changed = await browserResource(owner, 'slash-conflicting-input', 'slash.start', { ...start, command: '/addvar key=count 100' });
        expect(changed.status).toBe(409);
        const saved = JSON.parse(fs.readFileSync(chat.file, 'utf8').split('\n')[0]);
        expect(Number(saved.chat_metadata.variables.count)).toBe(5);
        expect((await browserResource(owner, 'slash-still-approved', 'macro.snapshot')).status).toBe(200);
        expect(JSON.stringify([first.body, terminal, changed.body])).not.toContain(privateKey);
    });

    test('fences an unconfirmed Slash receipt as unknown after the variable write without replay', async () => {
        const chat = await selectedChat();
        chat.rows[0].chat_metadata.variables = { count: 2 }; writeChat(chat.file, chat.rows);
        const { owner } = await admitted(chat.selection);
        const account = crypto.createHash('sha256').update(JSON.stringify([path.resolve(root), session.handle])).digest('hex');
        const file = path.join(root, 'api-v1-tavern-helper-browser', account, 'operations', `${owner.ownerId}.json`);
        const rename = fs.renameSync;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            const saved = destination === file ? JSON.parse(fs.readFileSync(chat.file, 'utf8').split('\n')[0]) : null;
            if (saved?.chat_metadata.variables.count === 5) throw Object.assign(Error('Terminal receipt publication failed'), { code: 'EIO' });
            return rename(source, destination);
        });
        const invocation = { invocationId: crypto.randomUUID(), command: '/addvar key=count 3', commands: [] };
        expect((await browserResource(owner, 'slash-unknown-start', 'slash.start', invocation)).status).toBe(200);
        let response;
        const deadline = Date.now() + 5000;
        do {
            response = await browserResource(owner, 'slash-unknown-poll', 'slash.poll', { invocationId: invocation.invocationId });
            if (response.body.result?.state !== 'pending') break;
            await new Promise(resolve => setTimeout(resolve, 10));
        } while (Date.now() < deadline);
        expect(response.body).toMatchObject({ status: 'done', error: { code: 'unknown' }, result: { state: 'error', error: { code: 'unknown' } } });
        expect((await browserResource({ ...owner, executionId: crypto.randomUUID() }, 'slash-unknown-other-owner', 'slash.poll', { invocationId: invocation.invocationId })).status).toBe(409);
        expect((await browserResource(owner, 'slash-unknown-replay', 'slash.start', invocation)).status).toBe(409);
        expect((await browserResource(owner, 'slash-unknown-save', 'macro.snapshot')).status).toBe(409);
        expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
        expect(JSON.parse(fs.readFileSync(chat.file, 'utf8').split('\n')[0]).chat_metadata.variables.count).toBe(5);
    });

    test('fences browser Slash after a native transcript save until destruction and never executes the remaining pipeline', async () => {
        const chat = await selectedChat();
        const { owner } = await admitted(chat.selection);
        const start = { invocationId: crypto.randomUUID(), command: '/send raw=true return=pipe Saved by browser Slash | /addvar key=after_review 1', commands: [] };
        expect((await browserResource(owner, 'slash-transcript-start', 'slash.start', start)).status).toBe(200);
        let terminal;
        const deadline = Date.now() + 5000;
        do {
            const response = await browserResource(owner, 'slash-transcript-poll', 'slash.poll', { invocationId: start.invocationId });
            expect(response.status).toBe(200);
            terminal = response.body.result;
            if (terminal.state !== 'pending') break;
            await new Promise(resolve => setTimeout(resolve, 10));
        } while (Date.now() < deadline);
        expect(terminal).toEqual(expect.objectContaining({ state: 'error', requiresReview: true }));
        const saved = fs.readFileSync(chat.file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(saved.filter(row => row.mes === 'Saved by browser Slash')).toHaveLength(1);
        expect(saved[0].chat_metadata.variables?.after_review).toBeUndefined();
        expect((await browserResource(owner, 'slash-after-review', 'macro.snapshot')).status).toBe(409);
        expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).body.status).toBe('stopped');
        expect(JSON.stringify(terminal)).not.toContain(privateKey);
    });

    test('does not grant native Slash execution with browser network and DOM approval alone', async () => {
        const { owner } = await admitted({}, ['dom', 'network']);
        const response = await browserResource(owner, 'slash-without-data', 'slash.start', { invocationId: crypto.randomUUID(), command: '/pass no-data', commands: [] });
        expect(response.status).toBe(403);
    });

    test.each(['data', 'code', 'provider'])('distinguishes concurrent %s saves from approved executable identity during inspection', async kind => {
        const { selection, file } = await selectedChat();
        const fixture = await approved(selection);
        const started = await request('/tavern-helper/browser/start', 'POST', { admissionId: crypto.randomUUID(), expectedGrantRevision: fixture.grant.revision, expectedPlanDigest: fixture.plan.planDigest, selection: fixture.plan.plan.selection });
        expect(started.status).toBe(200);
        const open = fs.openSync;
        let changed = false;
        const intercept = jest.spyOn(fs, 'openSync').mockImplementation((target, ...args) => {
            const descriptor = open(target, ...args);
            if (!changed && String(target) === file) {
                changed = true;
                const settings = readSettings(directories);
                if (kind === 'data') settings.extension_settings.tavern_helper.browserProof = { saved: true };
                else if (kind === 'code') settings.extension_settings.tavern_helper.script.scripts[0].content += '\nconsole.info("unreviewed source");';
                else settings.oai_settings.custom_model = 'changed-during-inspection';
                writeSettings(directories, settings);
            }
            return descriptor;
        });
        const response = await request('/tavern-helper/browser/plan?' + new URLSearchParams(selection));
        intercept.mockRestore();
        expect(changed).toBe(true);
        expect(response.status).toBe(kind === 'data' ? 200 : 409);
        expect(readBrowserExecutionOwner(session).status).not.toBe('stopped');
        if (kind === 'data') {
            expect(readSettings(directories).extension_settings.tavern_helper.browserProof).toEqual({ saved: true });
            expect(response.body.planDigest).toBe(fixture.plan.planDigest);
        }
    });
    test('detects changed source before admission rather than reusing an old code grant', async () => {
        const fixture = await approved();
        fs.appendFileSync(path.join(extension, 'index.js'), '\nglobalThis.unreviewedCode = true;');
        const result = await request('/tavern-helper/browser/start', 'POST', { admissionId: crypto.randomUUID(), expectedGrantRevision: fixture.grant.revision, expectedPlanDigest: fixture.plan.planDigest, selection: fixture.plan.plan.selection });
        expect(result.status).toBe(409); expect(readBrowserExecutionOwner(session)).toBeNull();
    });
    test('permanently abandons an unseen caller and never revives an expired owner', async () => {
        const fixture = await approved(), admissionId = crypto.randomUUID();
        expect((await request('/tavern-helper/browser/abandon', 'POST', { admissionId })).body).toEqual({ abandoned: true, owner: null });
        const body = { admissionId, expectedGrantRevision: fixture.grant.revision, expectedPlanDigest: fixture.plan.planDigest, selection: fixture.plan.plan.selection };
        expect((await request('/tavern-helper/browser/start', 'POST', body)).status).toBe(409);
        const start = await request('/tavern-helper/browser/start', 'POST', { ...body, admissionId: crypto.randomUUID() }); expect(start.status).toBe(200);
        const owner = start.body.owner, now = owner.leaseExpiresAt + 1;
        const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
        try {
            expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
            expect((await request('/tavern-helper/browser/start', 'POST', { ...body, admissionId: crypto.randomUUID() })).status).toBe(409);
            expect((await request('/tavern-helper/browser/owner')).body.owner.status).toBe('unknown');
        } finally { clock.mockRestore(); }
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(owner), realmDestroyed: true })).body.status).toBe('stopped');
    });
});

describe('source-browser modern Worldbook CRUD', () => {
    test.each(['create', 'upsert', 'replace', 'replace-legacy', 'delete'])('publishes %s without selected chat and retires the old realm', async method => {
        const legacy = method === 'replace-legacy', existing = method.startsWith('replace') || method === 'delete';
        const target = path.join(directories.worlds, 'Browser book.json');
        if (existing) fs.writeFileSync(target, JSON.stringify({ entries: { 7: { uid: 7, content: 'Original' } } }));
        const { owner } = await admitted();
        const inspectedBook = await browserResource(owner, 'worldbook-inspect', 'worldbooks.inspect', { name: 'Browser book', ...(legacy ? { format: 'legacy' } : {}) });
        expect(inspectedBook.status).toBe(200);
        expect(inspectedBook.body.result).toMatchObject({ name: 'Browser book', revision: existing ? expect.any(String) : null });
        expect(inspectedBook.body.result.entries.map(({ uid, content }) => ({ uid, content }))).toEqual(existing ? [{ uid: 7, content: 'Original' }] : []);
        const response = await browserResource(owner, 'worldbook-write', 'worldbooks.mutate', {
            method, name: 'Browser book', expectedRevision: inspectedBook.body.result.revision,
            ...(method === 'delete' ? {} : { entries: [{ uid: 2, content: 'Complete published book', ...(legacy ? { keys: ['/river/gi'], automation_id: 'writer', ignored: 'not stored' } : { strategy: { keys: ['/river/gi'] }, automationId: 'writer', extra: { opaque: '/literal/g' } }) }] }),
        });
        expect(response.status).toBe(200);
        expect(response.body.result).toEqual({ fresh: true, requiresReview: true, ...(method.startsWith('replace') ? {} : { value: true }) });
        if (method === 'delete') expect(fs.existsSync(target)).toBe(false);
        else {
            const entry = JSON.parse(fs.readFileSync(target, 'utf8')).entries[2];
            expect(entry).toMatchObject({ content: 'Complete published book', key: ['/river/gi'], automationId: 'writer', ...(!legacy ? { extra: { opaque: '/literal/g' } } : {}) });
            if (legacy) { expect(entry).not.toHaveProperty('extra'); expect(entry).not.toHaveProperty('ignored'); }
        }
        expect((await browserResource(owner, 'worldbook-old-realm', 'worldbooks.inspect', { name: 'Browser book' })).status).toBe(409);
    });

    test.each(['create', 'delete'])('%s no-op remains usable and requires the exact revision', async method => {
        const target = path.join(directories.worlds, 'No-op book.json');
        if (method === 'create') fs.writeFileSync(target, '{"entries":{}}');
        const { owner } = await admitted();
        const snapshot = await browserResource(owner, 'noop-inspect', 'worldbooks.inspect', { name: 'No-op book' });
        const args = { method, name: 'No-op book', expectedRevision: snapshot.body.result.revision, ...(method === 'create' ? { entries: [] } : {}) };
        expect((await browserResource(owner, 'noop-worldbook', 'worldbooks.mutate', args)).body.result).toEqual({ fresh: true, requiresReview: false, value: false });
        expect((await browserResource(owner, 'usable-worldbook', 'worldbooks.inspect', { name: 'No-op book' })).body.result).toEqual(snapshot.body.result);
        const stale = await browserResource(owner, 'stale-noop', 'worldbooks.mutate', { ...args, expectedRevision: 'stale' });
        expect(stale.body).toMatchObject({ error: { code: 'conflict' } });
    });

    test.each([['inspect', false], ['mutate', false], ['inspect', true], ['mutate', true]])('denies %s without explicit data approval (legacy=%s)', async (operation, legacy) => {
        const { owner } = await admitted({}, ['dom', 'network']);
        const response = await browserResource(owner, `data-denied-${operation}`, `worldbooks.${operation}`, operation === 'inspect' ? { name: 'Denied', ...(legacy ? { format: 'legacy' } : {}) } : { method: legacy ? 'replace-legacy' : 'create', name: 'Denied', expectedRevision: null, entries: [] });
        expect(response.status).toBe(403); expect(response.body.error.code).toBe('confirmation_required');
        expect(fs.existsSync(path.join(directories.worlds, 'Denied.json'))).toBe(false);
    });

    test('live-chat approval never keeps a Worldbook-writing realm alive', async () => {
        const chat = await selectedChat(), before = fs.readFileSync(chat.file);
        const { owner } = await admitted(chat.selection, ['dom', 'network', 'data', 'generation', 'live-chat']);
        const result = await browserResource(owner, 'live-worldbook', 'worldbooks.mutate', { method: 'create', name: 'Live book', expectedRevision: null, entries: [] });
        expect(result.body.result).toEqual({ fresh: true, requiresReview: true, value: true });
        expect(fs.readFileSync(chat.file)).toEqual(before);
        expect((await browserResource(owner, 'live-worldbook-after', 'chat.snapshot')).status).toBe(409);
    });

    test.each(['replace', 'replace-legacy', 'import-raw'])('awaits the whole-plan guard after native %s preparation and saves nothing on source drift', async method => {
        const target = path.join(directories.worlds, 'Prepared.json'); fs.writeFileSync(target, '{"entries":{}}');
        const { owner } = await admitted(), before = fs.readFileSync(target);
        const snapshot = await browserResource(owner, 'prepared-inspect', 'worldbooks.inspect', { name: 'Prepared' });
        const open = fs.openSync, read = fs.readSync; let targetFd, changed = false;
        jest.spyOn(fs, 'openSync').mockImplementation((input, ...args) => { const fd = open(input, ...args); if (input === target) targetFd = fd; return fd; });
        jest.spyOn(fs, 'readSync').mockImplementation((fd, ...args) => {
            const result = read(fd, ...args);
            if (!changed && fd === targetFd) { changed = true; fs.appendFileSync(path.join(extension, 'index.js'), '\nglobalThis.unreviewedWorldbookSource = true;'); }
            return result;
        });
        const result = await browserResource(owner, 'prepared-worldbook', 'worldbooks.mutate', { method, name: 'Prepared', expectedRevision: snapshot.body.result.revision,
            ...(method === 'import-raw' ? { content: JSON.stringify({ entries: { 0: { uid: 0, content: 'Never publish' } } }) } : { entries: [{ content: 'Never publish' }] }) });
        expect(changed).toBe(true); expect(result.body).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(fs.readFileSync(target)).toEqual(before);
        expect((await browserResource(owner, 'after-worldbook-drift', 'worldbooks.inspect', { name: 'Prepared' })).status).toBe(409);
    });
});

describe('source Regex revoke HTTP contract', () => {
    const character = { type: 'character', avatar: 'Not in character catalog.png' };
    const preset = { type: 'preset', apiId: '__proto__', presetName: 'Not in preset catalog' };
    const settingsFile = () => path.join(root, 'settings.json');
    const configure = () => {
        const settings = readSettings(directories);
        settings.extension_settings.regex = [{ id: 'raw duplicate id', scriptName: '', findRegex: 'raw', replaceString: 'unchanged', placement: [0, 4], disabled: true, vendor: { api_key: privateKey, raw: [false, null] } }];
        settings.extension_settings.disabledExtensions = ['regex', 'untouched'];
        settings.extension_settings.character_allowed_regex = [character.avatar, 'Other.png', character.avatar];
        settings.extension_settings.preset_allowed_regex = JSON.parse(`{"__proto__":["${preset.presetName}","Other","${preset.presetName}"],"openai":["Untouched"]}`);
        settings.extension_settings.private_vendor = { api_key: privateKey };
        writeSettings(directories, settings);
    };
    const snapshot = async owner => {
        const response = await browserResource(owner, 'source-revoke-snapshot', 'regex.snapshot');
        expect(response.status).toBe(200);
        return response.body.result.revision;
    };

    test.each([character, preset])('source Regex revoke removes the first $type match without normalizing raw or private state and retires changed success', async target => {
        configure(); const { owner, grant } = await admitted(), expectedRevision = await snapshot(owner);
        const before = readSettings(directories), args = { expectedRevision, target };
        const result = await browserResource(owner, 'source-revoke-change', 'regex.source.revoke', args);
        expect(result.status).toBe(200);
        expect(result.body).toEqual({ dispatchAuthorized: false, status: 'done', result: { fresh: true, requiresReview: true } });
        if (target.type === 'character') before.extension_settings.character_allowed_regex.splice(0, 1);
        else before.extension_settings.preset_allowed_regex.__proto__.splice(0, 1);
        expect(readSettings(directories)).toEqual(before);
        expect(JSON.stringify(result.body)).not.toContain(privateKey);
        expect(observeCompletedBrowserExecutionOperation(session, identity(owner), { requestId: 'source-revoke-change', operation: 'regex.source.revoke', args })).toEqual(result.body);
        expect((await browserResource(owner, 'source-revoke-change', 'regex.source.revoke', args)).status).toBe(409);
        expect((await browserResource(owner, 'source-revoke-after-change', 'regex.snapshot')).status).toBe(409);
        expect((await request('/tavern-helper/browser/plan')).body.grant).toEqual(grant);
        expect(readSettings(directories)).toEqual(before);
    });

    test.each([
        { type: 'character', avatar: '' }, { type: 'character', avatar: 'Missing.png' },
        { type: 'preset', apiId: '', presetName: 'Missing' }, { type: 'preset', apiId: 'openai', presetName: '' },
        { type: 'preset', apiId: 'constructor', presetName: 'Missing' }, { type: 'preset', apiId: 'missing', presetName: 'Missing' },
    ])('source Regex revoke fresh absent $type no-op saves a durable receipt and keeps the bridge live', async target => {
        const { owner } = await admitted(), expectedRevision = await snapshot(owner), before = fs.readFileSync(settingsFile()), args = { expectedRevision, target };
        const result = await browserResource(owner, 'source-revoke-noop', 'regex.source.revoke', args);
        expect(result.status).toBe(200);
        expect(result.body).toEqual({ dispatchAuthorized: false, status: 'done', result: { fresh: true, requiresReview: false } });
        expect(observeCompletedBrowserExecutionOperation(session, identity(owner), { requestId: 'source-revoke-noop', operation: 'regex.source.revoke', args })).toEqual(result.body);
        expect((await browserResource(owner, 'source-revoke-still-live', 'regex.snapshot')).status).toBe(200);
        expect((await browserResource(owner, 'source-revoke-second-noop', 'regex.source.revoke', args)).body.result).toEqual({ fresh: true, requiresReview: false });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
        const duplicate = await browserResource(owner, 'source-revoke-noop', 'regex.source.revoke', args);
        expect(duplicate.body).toEqual({ dispatchAuthorized: false, status: 'done', result: { fresh: false, requiresReview: false } });
        expect((await browserResource(owner, 'source-revoke-after-duplicate', 'regex.snapshot')).status).toBe(409);
    });

    test.each([
        args => ({ ...args, enabled: true }), args => ({ ...args, expectedRevision: '' }), args => ({ ...args, expectedRevision: 'x'.repeat(513) }),
        args => ({ ...args, target: { ...character, extra: true } }), args => ({ ...args, target: { type: 'character', avatar: false } }),
        args => ({ ...args, target: { type: 'character', avatar: 'x'.repeat(513) } }), args => ({ ...args, target: { type: 'preset', apiId: 'openai' } }),
        args => ({ ...args, target: { ...preset, apiId: 7 } }), args => ({ ...args, target: { ...preset, presetName: null } }),
        args => ({ ...args, target: { ...preset, apiId: 'x'.repeat(257) } }), args => ({ ...args, target: { ...preset, presetName: 'x'.repeat(513) } }),
        args => ({ ...args, target: { type: 'global' } }),
    ])('source Regex revoke rejects invalid exact-wire fields without settings changes', async change => {
        configure(); const { owner } = await admitted(), expectedRevision = await snapshot(owner), before = fs.readFileSync(settingsFile());
        const result = await browserResource(owner, 'source-revoke-invalid', 'regex.source.revoke', change({ expectedRevision, target: character }));
        expect(result.body).toMatchObject({ dispatchAuthorized: false, status: 'done', error: { code: 'validation' } });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });

    test('source Regex revoke requires data approval and never grants authority', async () => {
        configure(); const { owner, grant } = await admitted({}, ['dom', 'network']), before = fs.readFileSync(settingsFile());
        const result = await browserResource(owner, 'source-revoke-denied', 'regex.source.revoke', { expectedRevision: getRegexSettings(session).revision, target: character });
        expect(result.status).toBe(403); expect(result.body.error.code).toBe('confirmation_required');
        expect(fs.readFileSync(settingsFile())).toEqual(before);
        expect((await request('/tavern-helper/browser/plan')).body.grant).toEqual(grant);
    });

    test('source Regex revoke stale CAS is a terminal failure and cannot replay', async () => {
        configure(); const { owner } = await admitted(), before = fs.readFileSync(settingsFile());
        const args = { expectedRevision: 'stale-revision', target: character };
        const result = await browserResource(owner, 'source-revoke-stale', 'regex.source.revoke', args);
        expect(result.body).toMatchObject({ dispatchAuthorized: false, status: 'done', error: { code: 'conflict' } });
        expect(observeCompletedBrowserExecutionOperation(session, identity(owner), { requestId: 'source-revoke-stale', operation: 'regex.source.revoke', args })).toEqual(result.body);
        expect((await browserResource(owner, 'source-revoke-stale', 'regex.source.revoke', args)).status).toBe(409);
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });

    test('source Regex revoke pending admission is observation-only and fences the HTTP bridge', async () => {
        configure(); const { owner } = await admitted(), expectedRevision = await snapshot(owner), args = { expectedRevision, target: character };
        admitBrowserExecutionOperation(session, identity(owner), { requestId: 'source-revoke-pending', operation: 'regex.source.revoke', args });
        const before = fs.readFileSync(settingsFile());
        expect((await browserResource(owner, 'source-revoke-pending', 'regex.source.revoke', args)).body).toEqual({ dispatchAuthorized: false, status: 'pending' });
        expect((await browserResource(owner, 'source-revoke-after-pending', 'regex.snapshot')).status).toBe(409);
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });

    test.each([false, true])('source Regex revoke uncertain HTTP publication afterRename=%s retains a terminal receipt without replay', async afterRename => {
        configure(); const { owner } = await admitted(), expectedRevision = await snapshot(owner), args = { expectedRevision, target: character };
        const before = fs.readFileSync(settingsFile()), rename = fs.renameSync; let publications = 0;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to) !== settingsFile()) return rename(from, to);
            publications++; if (afterRename) rename(from, to); throw new Error('Unconfirmed revocation');
        });
        let result;
        try { result = await browserResource(owner, 'source-revoke-uncertain', 'regex.source.revoke', args); }
        finally { fault.mockRestore(); }
        expect(result.body).toMatchObject({ dispatchAuthorized: false, status: 'done', error: { code: 'unknown' } });
        expect(observeCompletedBrowserExecutionOperation(session, identity(owner), { requestId: 'source-revoke-uncertain', operation: 'regex.source.revoke', args })).toEqual(result.body);
        const after = fs.readFileSync(settingsFile());
        if (afterRename) expect(readSettings(directories).extension_settings.character_allowed_regex).toEqual(['Other.png', character.avatar]);
        else expect(after).toEqual(before);
        expect((await browserResource(owner, 'source-revoke-uncertain', 'regex.source.revoke', args)).status).toBe(409);
        expect(publications).toBe(1); expect(fs.readFileSync(settingsFile())).toEqual(after);
    });
});
