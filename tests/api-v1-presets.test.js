import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { PRESET_CONNECTION_FIELDS, PRESET_SETTING_CONTROLS, PRESET_SETTING_KEYS } from '../dist/src/headless/preset-mapping.js';
import { DEFAULT_USER, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { readTavernHelperPreset, saveTavernHelperPreset } from '../dist/src/headless/presets.js';

let root, dirs, server, base;
beforeAll(async () => {
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-presets-'));
    dirs = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
    writeSettings(dirs, { main_api: 'openai', future: { keep: true }, oai_settings: { chat_completion_source: 'custom', custom_url: 'https://original.invalid/v1', custom_model: 'original-model', custom_include_headers: 'Authorization: Bearer original-secret', temp_openai: 0.7 }, power_user: { instruct: { enabled: false } } });
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use((req, _res, next) => { req.user = { profile: { ...DEFAULT_USER, handle: 'preset-test' }, directories: dirs }; next(); });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
afterAll(async () => { delete process.env.SILLYTAVERN_API_V1_ENABLED; await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });
async function request(url, method = 'GET', body) {
    const response = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
}
const presetPath = (kind, name) => `/presets/${kind}/${encodeURIComponent(name)}`;

describe('native named presets', () => {
    test('synchronizes only active Helper state and reports an uncertain second publication without replay', () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'st-preset-helper-sync-'));
        const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(directory, value)]));
        for (const folder of Object.values(directories)) fs.mkdirSync(folder, { recursive: true });
        const name = 'Active helper sync', inactiveName = 'Inactive helper sync';
        const session = { handle: 'preset-sync-test', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
        const initial = { oai_settings: { preset_settings_openai: name, custom_url: 'https://private.invalid/v1', api_key: 'provider-key', extensions: { other: { keep: true }, tavern_helper: { variables: { count: 0 } } } }, future: { keep: true } };
        writeSettings(directories, initial);
        const baseline = readSettings(directories);
        const preset = { temperature: 0.3, extensions: { tavern_helper: { variables: { count: 0 } }, vendor: { api_key: 'private-preset-key' } } };
        const file = path.join(directories.openAI_Settings, `${name}.json`), settingsFile = path.join(directories.root, 'settings.json');
        fs.writeFileSync(file, JSON.stringify(preset));
        fs.writeFileSync(path.join(directories.openAI_Settings, `${inactiveName}.json`), JSON.stringify(preset));
        let failSettings = false;
        const rename = fs.renameSync;
        const spy = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (failSettings && path.resolve(String(destination)) === settingsFile) throw Object.assign(new Error('Test-owned settings publication failed'), { code: 'EIO' });
            return rename(source, destination);
        });
        try {
            const before = fs.readFileSync(settingsFile);
            saveTavernHelperPreset(session, inactiveName, { variables: { count: 7 } }, readTavernHelperPreset(session, inactiveName).revision);
            expect(fs.readFileSync(settingsFile)).toEqual(before);
            const saved = saveTavernHelperPreset(session, name, { variables: { count: 1 } }, readTavernHelperPreset(session, name).revision);
            expect(readSettings(directories)).toEqual({ ...baseline, oai_settings: { ...baseline.oai_settings, extensions: { other: { keep: true }, tavern_helper: { variables: { count: 1 } } } } });
            expect(JSON.parse(fs.readFileSync(file, 'utf8')).extensions.vendor).toEqual(preset.extensions.vendor);
            const published = fs.readFileSync(settingsFile);
            failSettings = true;
            let error;
            try { saveTavernHelperPreset(session, name, { variables: { count: 2 } }, saved.revision); } catch (caught) { error = caught; }
            expect(error).toMatchObject({ status: 409, code: 'unknown' });
            expect(readTavernHelperPreset(session, name).data.variables).toEqual({ count: 2 });
            expect(fs.readFileSync(settingsFile)).toEqual(published);
        } finally { spy.mockRestore(); fs.rmSync(directory, { recursive: true, force: true }); }
    });
    test('uses exactly the upstream preset/settings aliases and connection consent fields', () => {
        const source = fs.readFileSync(path.join(serverDirectory, 'compat-source/upstream/scripts/openai.js'), 'utf8');
        const start = source.indexOf('export const settingsToUpdate = {');
        const block = source.slice(start, source.indexOf('\n};', start));
        const rows = [...block.matchAll(/^\s*(\w+): \['([^']*)', '([^']+)', (true|false), (true|false)\]/gm)];
        expect(Object.fromEntries(rows.map(row => [row[1], row[3]]))).toEqual(PRESET_SETTING_KEYS);
        expect(new Set(rows.filter(row => row[5] === 'true').map(row => row[1]))).toEqual(PRESET_CONNECTION_FIELDS);
        expect(Object.fromEntries(rows.map(row => [row[1], [row[2], row[3], row[4] === 'true', row[5] === 'true']]))).toEqual(PRESET_SETTING_CONTROLS);
    });
    test('bundled templates are listed without requiring the browser SPA', async () => {
        for (const kind of ['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning']) {
            const result = await request(`/presets/${kind}`);
            expect(result.status).toBe(200);
            expect(result.body.presets.some(preset => preset.origin === 'builtin')).toBe(true);
        }
    });
    test.each(['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'])('reads packaged %s defaults without restoring overrides or changing active settings', async kind => {
        const catalog = (await request(`/presets/${kind}`)).body;
        const name = catalog.presets.find(row => row.origin === 'builtin').name;
        const url = presetPath(kind, name), original = (await request(url)).body;
        const directory = dirs[{ 'chat-completion': 'openAI_Settings', context: 'context', instruct: 'instruct', sysprompt: 'sysprompt', reasoning: 'reasoning' }[kind]];
        const file = path.join(directory, `${name}.json`), before = fs.readFileSync(path.join(dirs.root, 'settings.json'));
        const override = JSON.stringify({ ...original.preset, name: 'Local override', api_key: 'local-private-key' });
        fs.writeFileSync(file, override);
        try {
            const result = await request(url + '/default');
            expect(result.status).toBe(200);
            expect(result.body).toEqual({ isDefault: true, preset: original.preset });
            expect(fs.readFileSync(file, 'utf8')).toBe(override);
            expect(fs.readFileSync(path.join(dirs.root, 'settings.json'))).toEqual(before);
            const missing = await request(presetPath(kind, 'No packaged template') + '/default');
            expect(missing).toMatchObject({ status: 200, body: { isDefault: false, preset: {} } });
        } finally { fs.rmSync(file, { force: true }); }
    });
    test('rejects unsafe default preset names and unknown kinds', async () => {
        expect((await request(presetPath('context', '..bad') + '/default')).status).toBe(400);
        expect((await request(presetPath('unknown', 'Default') + '/default')).status).toBe(400);
    });
    test.each(['corrupt', 'oversized', 'symlink'])('rejects %s packaged defaults instead of reporting absence', async scenario => {
        const file = path.join(serverDirectory, 'default/content/presets/openai/Default.json');
        const stat = fs.lstatSync, read = fs.readFileSync;
        const spy = scenario === 'corrupt' ? jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => path.resolve(String(target)) === file ? Buffer.from('{broken') : read(target, ...args))
            : jest.spyOn(fs, 'lstatSync').mockImplementation((target, ...args) => path.resolve(String(target)) === file ? { isSymbolicLink: () => scenario === 'symlink', isFile: () => true, size: scenario === 'oversized' ? 1_048_577 : 100 } : stat(target, ...args));
        try { expect((await request('/presets/chat-completion/Default/default')).status).toBe(400); }
        finally { spy.mockRestore(); }
    });
    test('finds hidden packaged originals but never treats a user-only file as a default', async () => {
        const hidden = path.join(dirs.openAI_Settings, '.headless-hidden-presets'), user = path.join(dirs.openAI_Settings, 'Only local.json');
        fs.writeFileSync(hidden, JSON.stringify({ version: 1, names: ['Default'] }));
        fs.writeFileSync(user, JSON.stringify({ temperature: 0.99 }));
        try {
            expect((await request('/presets/chat-completion')).body.presets.some(row => row.name === 'Default')).toBe(false);
            expect((await request('/presets/chat-completion/Default/default')).body.isDefault).toBe(true);
            expect((await request('/presets/chat-completion/Only%20local/default')).body).toEqual({ isDefault: false, preset: {} });
        } finally { fs.rmSync(hidden, { force: true }); fs.rmSync(user, { force: true }); }
    });
    test('snapshots current settings using upstream aliases and omits credential-bearing headers', async () => {
        const result = await request('/preset-settings/chat-completion');
        expect(result.body.preset.temperature).toBe(0.7);
        expect(result.body.preset.custom_model).toBe('original-model');
        expect(result.body.preset.custom_include_headers).toBeUndefined();
        expect(JSON.stringify(result.body)).not.toContain('original-secret');
    });
    test.each([['claude', 'claude_model'], ['makersuite', 'google_model'], ['openrouter', 'openrouter_model'], ['deepseek', 'deepseek_model'], ['xai', 'xai_model'], ['azure_openai', 'azure_openai_model'], ['vertexai', 'vertexai_model']])('activates managed source %s only with explicit connection consent', async (source, modelField) => {
        const original = readSettings(dirs), name = `Connection source ${source}`, url = presetPath('chat-completion', name);
        try {
            const created = await request(url, 'PUT', { preset: { chat_completion_source: source, [modelField]: 'selected-model', temperature: 0.4 } });
            expect(created.status).toBe(200);
            const catalog = (await request('/presets/chat-completion')).body;
            const selection = { expectedRevision: created.body.revision, expectedActiveRevision: catalog.activeRevision };
            expect((await request(url + '/activate', 'POST', selection)).status).toBe(409);
            expect(readSettings(dirs).oai_settings.chat_completion_source).toBe(original.oai_settings.chat_completion_source);
            expect((await request(url + '/activate', 'POST', { ...selection, allowConnectionChanges: true })).status).toBe(200);
            expect(readSettings(dirs).oai_settings).toMatchObject({ chat_completion_source: source, [modelField]: 'selected-model', temp_openai: 0.4 });
            expect(readSettings(dirs).future).toEqual(original.future);
        } finally { writeSettings(dirs, original); fs.rmSync(path.join(dirs.openAI_Settings, `${name}.json`), { force: true }); }
    });
    test('creates Unicode presets, rejects accidental overwrites, preserves opaque fields and exports portable JSON', async () => {
        const url = presetPath('chat-completion', '原生预设 🙂');
        const preset = { temperature: 0.4, custom_model: 'new-model', vendor: { keep: [1, 2] }, prompts: [{ identifier: 'main', content: '[redacted]', role: 'system' }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }] };
        const created = await request(url, 'PUT', { preset });
        expect(created.status).toBe(200);
        expect(created.body.preset).toEqual(preset);
        expect((await request(url, 'PUT', { preset })).status).toBe(409);
        const changed = await request(url, 'PUT', { preset: { ...preset, temperature: 0.5 }, expectedRevision: created.body.revision });
        expect(changed.status).toBe(200);
        expect((await request(url, 'PUT', { preset, expectedRevision: created.body.revision })).status).toBe(409);
        const exported = await request(url + '/export');
        expect(JSON.parse(Buffer.from(exported.body.dataBase64, 'base64').toString())).toEqual({ ...preset, temperature: 0.5 });
        const catalog = (await request('/presets/chat-completion')).body;
        expect((await request(url + '/activate', 'POST', { expectedRevision: changed.body.revision, expectedActiveRevision: catalog.activeRevision })).status).toBe(409);
        const activated = await request(url + '/activate', 'POST', { expectedRevision: changed.body.revision, expectedActiveRevision: catalog.activeRevision, allowConnectionChanges: true });
        expect(activated.status).toBe(200);
        const saved = readSettings(dirs);
        expect(saved.oai_settings.temp_openai).toBe(0.5);
        expect(saved.oai_settings.custom_model).toBe('new-model');
        expect(saved.oai_settings.custom_include_headers).toContain('original-secret');
        expect(saved.future.keep).toBe(true);
        expect(saved.oai_settings.prompts[0].content).toBe('[redacted]');
        expect((await request(url, 'DELETE')).status).toBe(409);
    });
    test('preserves removed prompt order references but reports and skips them during activation', async () => {
        const url = presetPath('chat-completion', 'Removed prompt entries');
        const preset = {
            prompts: [
                { identifier: 'main', name: 'Main', enabled: true, role: 'system', content: 'Main prompt' },
                { identifier: 'jailbreak', name: 'Jailbreak', enabled: true, role: 'system', content: 'Present jailbreak row' },
            ],
            prompt_order: [{ character_id: 100001, order: [
                { identifier: 'main', enabled: true },
                { identifier: 'removed-jailbreak-row', enabled: true },
                { identifier: 'jailbreak', enabled: true },
            ] }],
        };
        const created = await request(url, 'PUT', { preset });
        expect(created.status).toBe(200);
        expect(created.body.compatibilityWarnings).toEqual([{ code: 'unresolved_prompt_order', identifier: 'removed-jailbreak-row', enabled: true }]);
        const catalog = (await request('/presets/chat-completion')).body;
        const activated = await request(url + '/activate', 'POST', { expectedRevision: created.body.revision, expectedActiveRevision: catalog.activeRevision });
        expect(activated.status).toBe(200);
        const saved = readSettings(dirs).oai_settings;
        expect(saved.prompt_order.find(item => item.character_id === 100001).order).toEqual(preset.prompt_order[0].order);
        const manager = await request('/prompt-manager');
        expect(manager.body.order.map(item => item.identifier)).toEqual(expect.arrayContaining(['main', 'jailbreak']));
        expect(manager.body.order.some(item => item.identifier === 'removed-jailbreak-row')).toBe(false);
    });
    test('detects changes to active provider settings between inspect and select', async () => {
        const url = presetPath('chat-completion', 'Race');
        const created = (await request(url, 'PUT', { preset: { temperature: 0.8 } })).body;
        const catalog = (await request('/presets/chat-completion')).body;
        const settings = readSettings(dirs); settings.oai_settings.custom_model = 'changed-independently'; writeSettings(dirs, settings);
        expect((await request(url + '/activate', 'POST', { expectedRevision: created.revision, expectedActiveRevision: catalog.activeRevision, allowConnectionChanges: true })).status).toBe(409);
        expect(readSettings(dirs).oai_settings.custom_model).toBe('changed-independently');
        expect((await request(url + '?expectedRevision=' + created.revision, 'DELETE')).status).toBe(200);
    });
    test.each(['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'])('imports and edits %s JSON without applying settings or dropping unknown fields', async kind => {
        const url = presetPath(kind, '导入编辑 ' + kind);
        const settingsBefore = fs.readFileSync(path.join(root, 'settings.json'), 'utf8');
        const preset = { name: 'Foreign template name', vendor: { opaque: { enabled: false, data: ['保留', 42] } }, ...(kind === 'reasoning' ? { prefix: '', suffix: '', separator: '\n' } : {}) };
        const imported = await request(url, 'PUT', { preset });
        expect(imported.status).toBe(200);
        const inspected = await request(url);
        expect(inspected.body.preset).toEqual(preset);
        const edited = { ...inspected.body.preset, vendor: { ...inspected.body.preset.vendor, newField: true } };
        const saved = await request(url, 'PUT', { preset: edited, expectedRevision: inspected.body.revision });
        expect(saved.status).toBe(200);
        expect(saved.body.preset).toEqual(edited);
        expect((await request(url, 'PUT', { preset, expectedRevision: inspected.body.revision })).status).toBe(409);
        expect((await request(url)).body.preset).toEqual(edited);
        expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(settingsBefore);
    });
    test('reasoning activation checks both revisions, reapplies its three parts and never imports flags or opaque fields', async () => {
        const original = readSettings(dirs), url = presetPath('reasoning', 'Reasoning selection');
        const preset = { name: 'Foreign', prefix: '<thought>', suffix: '</thought>', separator: '\n\n', auto_parse: true, auto_expand: true, future: { injected: true } };
        try {
            const settings = readSettings(dirs);
            settings.power_user.reasoning = { name: 'Before', prefix: '', suffix: '', separator: '', auto_parse: false, auto_expand: false, opaque: { keep: true } };
            writeSettings(dirs, settings);
            const created = await request(url, 'PUT', { preset });
            expect(created.status).toBe(200);
            const catalog = (await request('/presets/reasoning')).body;
            const receipt = { expectedRevision: created.body.revision, expectedActiveRevision: catalog.activeRevision };
            expect((await request(url + '/activate', 'POST', {})).status).toBe(409);
            expect((await request(url + '/activate', 'POST', { ...receipt, expectedRevision: 'stale' })).status).toBe(409);
            expect((await request(url + '/activate', 'POST', { ...receipt, expectedActiveRevision: 'stale' })).status).toBe(409);
            expect((await request(url + '/activate', 'POST', receipt)).status).toBe(200);
            expect(readSettings(dirs)).toEqual({ ...settings, power_user: { ...settings.power_user, reasoning: { ...settings.power_user.reasoning, name: 'Reasoning selection', prefix: preset.prefix, suffix: preset.suffix, separator: preset.separator } } });
            const updated = await request(url, 'PUT', { expectedRevision: created.body.revision, preset: { ...preset, prefix: 'Reapplied' } });
            expect(updated.status).toBe(200);
            expect((await request(url + '/activate', 'POST', { expectedRevision: updated.body.revision, expectedActiveRevision: (await request('/presets/reasoning')).body.activeRevision })).status).toBe(200);
            expect(readSettings(dirs).power_user.reasoning.prefix).toBe('Reapplied');
            expect(JSON.parse(Buffer.from((await request(url + '/export')).body.dataBase64, 'base64').toString())).toEqual({ ...preset, prefix: 'Reapplied' });
            expect((await request(url + '?expectedRevision=' + updated.body.revision, 'DELETE')).status).toBe(409);
        } finally { writeSettings(dirs, original); fs.rmSync(path.join(dirs.reasoning, 'Reasoning selection.json'), { force: true }); }
    });
    test.each(['prefix', 'suffix', 'separator'])('reasoning templates reject missing or non-string %s without creating files', async key => {
        const url = presetPath('reasoning', 'Invalid ' + key);
        for (const value of [undefined, null, false, 5, []]) {
            const preset = { prefix: '', suffix: '', separator: '', [key]: value };
            expect((await request(url, 'PUT', { preset })).status).toBe(400);
            expect((await request(url)).status).toBe(404);
        }
    });
    test('built-ins require inspection and active user overrides cannot be deleted until another context is selected', async () => {
        const url = presetPath('context', 'Default');
        const builtin = (await request(url)).body;
        expect((await request(url + '?expectedRevision=' + builtin.revision, 'DELETE')).status).toBe(409);
        const saved = await request(url, 'PUT', { expectedRevision: builtin.revision, preset: { ...builtin.preset, future: { keep: true } } });
        expect(saved.body.origin).toBe('user');
        expect((await request(url + '?expectedRevision=' + saved.body.revision, 'DELETE')).status).toBe(409);
        const other = presetPath('context', 'Inactive default proof');
        const created = (await request(other, 'PUT', { preset: { story_string: 'Another context' } })).body;
        const catalog = (await request('/presets/context')).body;
        expect((await request(other + '/activate', 'POST', { expectedRevision: created.revision, expectedActiveRevision: catalog.activeRevision })).status).toBe(200);
        expect((await request(url + '?expectedRevision=' + saved.body.revision, 'DELETE')).status).toBe(200);
        expect((await request(url)).body.origin).toBe('builtin');
    });
    test('selects instruct templates without enabling unsupported instruct mode', async () => {
        const preset = (await request(presetPath('instruct', 'Alpaca'))).body;
        const catalog = (await request('/presets/instruct')).body;
        const result = await request(presetPath('instruct', 'Alpaca') + '/activate', 'POST', { expectedRevision: preset.revision, expectedActiveRevision: catalog.activeRevision });
        expect(result.status).toBe(200);
        expect(result.body.activeName).toBe('Alpaca');
        expect(readSettings(dirs).power_user.instruct.preset).toBe('Alpaca');
        expect(readSettings(dirs).power_user.instruct.enabled).toBe(false);
    });
    test.each(['preset', 'name'])('reads legacy context %s and synchronizes both names on native activation', async key => {
        const before = readSettings(dirs);
        before.power_user.context = { [key]: 'Legacy Context', story_string: 'old story', opaque: { keep: true } };
        writeSettings(dirs, before);
        const catalog = (await request('/presets/context')).body;
        expect(catalog.activeName).toBe('Legacy Context');
        expect((await request('/preset-settings/context')).body.name).toBe('Legacy Context');
        const name = `Native context ${key}`;
        const template = { name: 'Embedded foreign name', preset: 'Embedded foreign preset', story_string: '{{description}}', single_line: true, future_context: { keep: true } };
        const inspected = (await request(presetPath('context', name), 'PUT', { preset: template })).body;
        const paired = await request(presetPath('instruct', name), 'PUT', { preset: { input_sequence: 'native activation must not select this' } });
        expect(paired.status).toBe(200);
        const result = await request(presetPath('context', name) + '/activate', 'POST', { expectedRevision: inspected.revision, expectedActiveRevision: catalog.activeRevision });
        expect(result.status).toBe(200);
        expect(result.body.activeName).toBe(name);
        const after = readSettings(dirs);
        expect(after.power_user.context).toEqual({ ...before.power_user.context, ...template, name, preset: name });
        expect(after.power_user.instruct).toEqual(before.power_user.instruct);
        expect(after.oai_settings).toEqual(before.oai_settings);
        expect(after.power_user.single_line).toBe(before.power_user.single_line);
        expect((await request(presetPath('context', name))).body.preset).toEqual(template);
    });
    test('rejects malformed, credential-bearing and traversal imports before writing', async () => {
        for (const preset of [[], null, { temperature: 'bad' }, { image_inlining: 'yes' }, { video_inlining: 'yes' }, { inline_image_quality: 'ultra' }, { apiKey: 'secret' }, { extensions: { secret: { value: 'secret' } } }, { custom_include_headers: { Authorization: 'hidden' } }, { prompts: [] }]) {
            expect((await request(presetPath('chat-completion', 'invalid'), 'PUT', { preset })).status).toBe(400);
        }
        expect((await request(presetPath('chat-completion', '..escape'), 'PUT', { preset: {} })).status).toBe(400);
        expect((await request(presetPath('chat-completion', 'invalid'))).status).toBe(404);
    });
    test.each([
        [{ image_inlining: false, media_inlining: true }, { media_inlining: false }],
        [{ image_inlining: true, media_inlining: false }, { media_inlining: false }],
        [{ image_inlining: false, video_inlining: true, audio_inlining: false }, { media_inlining: true }],
        [{ audio_inlining: true, claude_use_sysprompt: true }, { media_inlining: true, use_sysprompt: true }],
        [{ use_makersuite_sysprompt: true, use_sysprompt: false }, { use_sysprompt: true }],
        [{ openrouter_sort_models: 'alphabetically', openrouter_group_models: true }, { sort_models: 'alphabetically', group_models: true }],
        [{ openrouter_sort_models: 'pricing.prompt', sort_models: 'context_length' }, { sort_models: 'context_length' }],
        [{ custom_prompt_post_processing: 'claude' }, { custom_prompt_post_processing: 'merge' }],
        [{ chat_completion_source: 'palm' }, { chat_completion_source: 'makersuite' }],
        [{ mistralai_model: 'mistral-small', deepseek_model: 'deepseek-chat', ai21_model: 'j2-ultra' }, { mistralai_model: 'mistral-small-latest', deepseek_model: 'deepseek-v4-flash', ai21_model: 'jamba-large' }],
        [{ google_model: 'gemini-3.1-flash-lite-preview', vertexai_model: 'gemini-3-pro-image-preview' }, { google_model: 'gemini-3.1-flash-lite', vertexai_model: 'gemini-3-pro-image' }],
        [{ google_model: 'gemini-3.1-flash-image-preview', vertexai_model: 'gemini-3.1-flash-lite-preview' }, { google_model: 'gemini-3.1-flash-image', vertexai_model: 'gemini-3.1-flash-lite' }],
        [{ google_model: 'gemini-3-pro-image-preview', vertexai_model: 'gemini-3.1-flash-image-preview' }, { google_model: 'gemini-3-pro-image', vertexai_model: 'gemini-3.1-flash-image' }],
        [{ mistralai_model: 'mistral-small-latest', deepseek_model: 'deepseek-v4-pro', ai21_model: 'jamba-mini', custom_prompt_post_processing: 'strict' }, { mistralai_model: 'mistral-small-latest', deepseek_model: 'deepseek-v4-pro', ai21_model: 'jamba-mini', custom_prompt_post_processing: 'strict' }],
    ])('activates source legacy settings without rewriting the preset (%j)', async (legacy, expected) => {
        const url = presetPath('chat-completion', 'Legacy settings migration');
        const settings = readSettings(dirs);
        for (const key of ['media_inlining', 'use_sysprompt', 'sort_models', 'group_models']) delete settings.oai_settings[key];
        writeSettings(dirs, settings);
        const inspected = await request(url);
        const created = await request(url, 'PUT', { preset: legacy, ...(inspected.status === 200 ? { expectedRevision: inspected.body.revision } : {}) });
        expect(created.status).toBe(200);
        const file = path.join(dirs.openAI_Settings, 'Legacy settings migration.json'), original = fs.readFileSync(file);
        const catalog = (await request('/presets/chat-completion')).body;
        expect((await request(url + '/activate', 'POST', { expectedRevision: created.body.revision, expectedActiveRevision: catalog.activeRevision, allowConnectionChanges: true })).status).toBe(200);
        expect(readSettings(dirs).oai_settings).toMatchObject(expected);
        expect(fs.readFileSync(file)).toEqual(original);
    });
    test('legacy connection migration still requires explicit activation consent', async () => {
        const settings = readSettings(dirs);
        settings.oai_settings.chat_completion_source = 'custom';
        writeSettings(dirs, settings);
        const url = presetPath('chat-completion', 'Legacy connection consent');
        const created = await request(url, 'PUT', { preset: { chat_completion_source: 'palm' } });
        expect(created.status).toBe(200);
        const catalog = (await request('/presets/chat-completion')).body;
        const bytes = fs.readFileSync(path.join(dirs.root, 'settings.json'));
        expect((await request(url + '/activate', 'POST', { expectedRevision: created.body.revision, expectedActiveRevision: catalog.activeRevision })).body.error.code).toBe('confirmation_required');
        expect(fs.readFileSync(path.join(dirs.root, 'settings.json'))).toEqual(bytes);
    });
    test('legacy prompt presets migrate their main and post-history instructions', async () => {
        const url = presetPath('chat-completion', 'Legacy migration');
        const created = (await request(url, 'PUT', { preset: { main_prompt: 'Legacy main', jailbreak_prompt: 'Legacy end', temperature: 0.6 } })).body;
        const catalog = (await request('/presets/chat-completion')).body;
        expect((await request(url + '/activate', 'POST', { expectedRevision: created.revision, expectedActiveRevision: catalog.activeRevision })).status).toBe(200);
        const settings = readSettings(dirs);
        expect(settings.oai_settings.prompts.find(prompt => prompt.identifier === 'main').content).toBe('Legacy main');
        expect(settings.oai_settings.prompts.find(prompt => prompt.identifier === 'jailbreak').content).toBe('Legacy end');
        expect(settings.oai_settings.temp_openai).toBe(0.6);
    });
    test('settings reads do not reveal configured headers or URL passwords', async () => {
        const stored = readSettings(dirs);
        stored.oai_settings.custom_url = 'https://reader:private-password@example.invalid/v1';
        writeSettings(dirs, stored);
        const result = await request('/settings');
        expect(JSON.stringify(result.body)).not.toContain('private-password');
        expect(JSON.stringify(result.body)).not.toContain('original-secret');
        expect(readSettings(dirs).oai_settings.custom_url).toContain('private-password');
    });
    test('typed settings include the redacted text completion profile and output budget', async () => {
        const stored = readSettings(dirs);
        stored.main_api = 'textgenerationwebui';
        stored.amount_gen = 123;
        stored.textgenerationwebui_settings = { type: 'generic', generic_model: 'model-x', temp: 0.42, server_urls: { generic: 'https://user:secret@example.invalid' } };
        writeSettings(dirs, stored);
        const response = await request('/settings');
        expect(response.body.typed.amount_gen).toBe(123);
        expect(response.body.typed.textgenerationwebui_settings).toMatchObject({ type: 'generic', generic_model: 'model-x', temp: 0.42 });
        expect(JSON.stringify(response.body)).not.toContain('secret');
    });
    test('never serves credential fields from existing upstream presets', async () => {
        fs.writeFileSync(path.join(dirs.openAI_Settings, 'legacy-secret.json'), JSON.stringify({ proxy_password: 'hidden-provider-password', custom_include_headers: 'Authorization: Bearer private', temperature: 0.2 }));
        const result = await request(presetPath('chat-completion', 'legacy-secret'));
        expect(result.body.credentialsRedacted).toBe(true);
        expect(JSON.stringify(result.body)).not.toContain('hidden-provider-password');
        const exported = await request(presetPath('chat-completion', 'legacy-secret') + '/export');
        expect(JSON.parse(Buffer.from(exported.body.dataBase64, 'base64').toString())).toEqual({ temperature: 0.2 });
    });
    test.each([
        ['missing', undefined], ['empty', {}], ['replacement', { vendor: { selected: true } }],
    ])('replaces active preset extensions for a %s target without touching global settings or its file', async (label, extensions) => {
        const url = presetPath('chat-completion', `Extension selection ${label}`);
        const preset = { temperature: 0.28, ...(extensions === undefined ? {} : { extensions }) };
        const created = await request(url, 'PUT', { preset });
        expect(created.status).toBe(200);
        const file = path.join(dirs.openAI_Settings, `Extension selection ${label}.json`);
        const bytes = fs.readFileSync(file);
        const stored = readSettings(dirs);
        const previousExtensions = { vendor: { previous: true }, tavern_helper: { scripts: [{ id: 'previous-script' }], variables: { previous: true } }, regex_scripts: [{ id: 'previous-regex' }] };
        stored.oai_settings.extensions = previousExtensions;
        stored.extension_settings = { ...stored.extension_settings, global_vendor: { retained: true } };
        const globalExtensions = structuredClone(stored.extension_settings);
        writeSettings(dirs, stored);
        const stale = (await request('/presets/chat-completion')).body;
        stored.oai_settings.temp_openai = 0.34;
        writeSettings(dirs, stored);
        expect((await request(url + '/activate', 'POST', { expectedRevision: created.body.revision, expectedActiveRevision: stale.activeRevision })).status).toBe(409);
        expect(readSettings(dirs).oai_settings.extensions).toEqual(previousExtensions);
        const current = (await request('/presets/chat-completion')).body;
        expect((await request(url + '/activate', 'POST', { expectedRevision: created.body.revision, expectedActiveRevision: current.activeRevision })).status).toBe(200);
        const saved = readSettings(dirs);
        expect(saved.oai_settings.extensions).toEqual(extensions ?? {});
        expect(saved.oai_settings.temp_openai).toBe(0.28);
        expect((await request('/preset-settings/chat-completion')).body.preset.extensions).toEqual(extensions ?? {});
        expect(saved.extension_settings).toEqual(globalExtensions);
        expect(fs.readFileSync(file)).toEqual(bytes);
    });
});
