import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { createNativeResourceApi } from '../dist/src/headless/tavern-helper-resource-api.js';
import { DEFAULT_USER, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { serverDirectory } from '../dist/src/server-directory.js';

let root, directories, server, base, active;
const connection = {
    chat_completion_source: 'custom', custom_url: 'https://provider.invalid/v1', custom_model: 'saved-model',
    custom_include_headers: 'Authorization: Bearer active-provider-secret',
};
const prompt = { identifier: 'main', name: 'Main', enabled: true, role: 'system', content: 'Original instruction', system_prompt: true, marker: false, forbid_overrides: false, future_native: { retained: true } };
const globalOrder = { character_id: 100001, order: [{ identifier: 'main', enabled: true }] };
const otherOrder = { character_id: 42, order: [{ identifier: 'main', enabled: false }] };

beforeEach(async () => {
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-active-preset-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        main_api: 'openai', username: 'Test user', future_setting: { keep: true },
        oai_settings: {
            ...connection, preset_settings_openai: 'Loaded', temp_openai: 0.7,
            prompts: [prompt], prompt_order: [otherOrder, globalOrder],
            extensions: { future_extension: { retained: true } }, future_provider_field: { keep: true },
        },
    });
    fs.writeFileSync(path.join(directories.openAI_Settings, 'Loaded.json'), JSON.stringify({ temperature: 0.1 }));
    active = true;
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use((request, _response, next) => { request.user = { profile: { ...DEFAULT_USER, handle: 'active-preset-test' }, directories }; next(); });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
afterEach(async () => {
    delete process.env.SILLYTAVERN_API_V1_ENABLED;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
});
async function request(route, method = 'GET', body) {
    const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
}
function helper() {
    return createNativeResourceApi({
        session: () => ({ handle: 'active-preset-test', directories, settings: readSettings(directories), userName: 'Test user' }),
        selection: () => ({}),
        assertActive() { if (!active) throw new Error('owner lost'); },
        async emit() {}, diagnostic() {}, applyMacroLike: value => value,
    });
}
const endpoint = '/preset-settings/chat-completion';

describe('revision-checked active Chat Completion preset edits', () => {
    test('patches active sampling and prompts while retaining the connection, other orders and selected file', async () => {
        const inspected = await request(endpoint);
        const file = fs.readFileSync(path.join(directories.openAI_Settings, 'Loaded.json'), 'utf8');
        const result = await request(endpoint, 'PUT', {
            expectedRevision: inspected.body.revision,
            preset: { temperature: 0.35, prompts: [{ ...prompt, content: 'Updated instruction' }], prompt_order: [globalOrder] },
        });
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ name: 'Loaded', preset: { temperature: 0.35, prompts: [{ content: 'Updated instruction' }] } });
        expect(result.body.revision).not.toBe(inspected.body.revision);
        expect(JSON.stringify(result.body)).not.toContain('active-provider-secret');
        const saved = readSettings(directories);
        expect(saved.oai_settings).toMatchObject({ ...connection, preset_settings_openai: 'Loaded', temp_openai: 0.35, future_provider_field: { keep: true } });
        expect(saved.oai_settings.prompt_order).toEqual([otherOrder, globalOrder]);
        expect(saved.oai_settings.extensions).toEqual({ future_extension: { retained: true } });
        expect(saved.future_setting).toEqual({ keep: true });
        expect(fs.readFileSync(path.join(directories.openAI_Settings, 'Loaded.json'), 'utf8')).toBe(file);
        expect(fs.readdirSync(directories.openAI_Settings)).toEqual(['Loaded.json']);
    });

    test('reads and writes Helper media metadata without widening native media edits or changing the connection', async () => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { image_inlining: true, video_inlining: true, inline_image_quality: 'high' });
        writeSettings(directories, settings);
        const api = helper(), namedFile = path.join(directories.openAI_Settings, 'Loaded.json'), namedBytes = fs.readFileSync(namedFile);
        expect(api.getPreset('in_use').settings).toMatchObject({ allow_sending_images: 'high', allow_sending_videos: true });
        await api.setPreset('in_use', { settings: { temperature: 0.44 } });
        expect(readSettings(directories).oai_settings).toMatchObject({ ...connection, temp_openai: 0.44, image_inlining: true, video_inlining: true, inline_image_quality: 'high' });

        const replacement = api.getPreset('in_use');
        replacement.settings.allow_sending_images = 'low';
        replacement.settings.allow_sending_videos = false;
        await api.replacePreset('in_use', replacement);
        expect(readSettings(directories).oai_settings).toMatchObject({ image_inlining: true, inline_image_quality: 'low', video_inlining: false });

        await api.setPreset('in_use', { settings: { allow_sending_images: 'disabled', allow_sending_videos: true } });
        expect(api.getPreset('in_use').settings).toMatchObject({ allow_sending_images: 'disabled', allow_sending_videos: true });
        expect(readSettings(directories).oai_settings).toMatchObject({ ...connection, temp_openai: 0.44, image_inlining: false, inline_image_quality: 'auto', video_inlining: true });

        const before = fs.readFileSync(path.join(root, 'settings.json'));
        await expect(api.setPreset('in_use', { settings: { allow_sending_images: 'ultra' } })).rejects.toThrow('inline_image_quality');
        await expect(api.setPreset('in_use', { settings: { allow_sending_videos: 'yes' } })).rejects.toThrow('video_inlining');
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);

        const native = await request(endpoint);
        expect(native.body.preset).not.toHaveProperty('image_inlining');
        expect(native.body.preset).not.toHaveProperty('video_inlining');
        expect((await request(endpoint, 'PUT', { expectedRevision: native.body.revision, preset: { image_inlining: false } })).status).toBe(400);
        expect((await request(endpoint, 'PUT', { expectedRevision: native.body.revision, preset: { video_inlining: false } })).status).toBe(400);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        expect(fs.readFileSync(namedFile)).toEqual(namedBytes);
        expect(JSON.stringify(api.getPreset('in_use'))).not.toContain('active-provider-secret');
    });

    test.each(['setPreset', 'replacePreset', 'createOrReplacePreset', 'updatePresetWith'])('%s normalizes unedited native prompts so card overrides are no longer forbidden', async method => {
        const original = readSettings(directories);
        Object.assign(original.oai_settings.prompts[0], { forbid_overrides: true, injection_position: 1, injection_depth: 8, injection_order: 20 });
        writeSettings(directories, original);
        const api = helper(), namedFile = path.join(directories.openAI_Settings, 'Loaded.json'), namedBytes = fs.readFileSync(namedFile);
        if (method === 'setPreset') await api.setPreset('in_use', { settings: { temperature: 0.4 } });
        else if (method === 'updatePresetWith') await api.updatePresetWith('in_use', current => ({ ...current, settings: { ...current.settings, temperature: 0.4 } }));
        else {
            const value = api.getPreset('in_use'); value.settings.temperature = 0.4;
            await api[method]('in_use', value);
        }
        const saved = readSettings(directories);
        expect(saved.oai_settings.prompts).toEqual([prompt]);
        expect(saved.oai_settings.prompt_order).toEqual(original.oai_settings.prompt_order);
        expect(saved.oai_settings).toMatchObject({ ...connection, temp_openai: 0.4, future_provider_field: { keep: true } });
        expect(saved.extension_settings).toEqual(original.extension_settings);
        expect(fs.readFileSync(namedFile)).toEqual(namedBytes);
    });

    test.each(['setPreset', 'replacePreset', 'createOrReplacePreset', 'updatePresetWith'])('%s round-trips the legacy user-quote flag with source canonicalization and unrelated state intact', async method => {
        const original = readSettings(directories);
        original.oai_settings.wrap_in_quotes = true;
        writeSettings(directories, original);
        const api = helper(), namedFile = path.join(directories.openAI_Settings, 'Loaded.json'), namedBytes = fs.readFileSync(namedFile);
        const value = api.getPreset('in_use');
        expect(value.settings.wrap_user_messages_in_quotes).toBe(true);
        value.settings.wrap_user_messages_in_quotes = false;
        if (method === 'updatePresetWith') await api.updatePresetWith('in_use', current => ({ ...current, settings: { ...current.settings, wrap_user_messages_in_quotes: false } }));
        else if (method === 'setPreset') await api.setPreset('in_use', { settings: { wrap_user_messages_in_quotes: false } });
        else await api[method]('in_use', value);
        const expected = structuredClone(original);
        Object.assign(expected.oai_settings, { wrap_in_quotes: false, max_context_unlocked: true, image_inlining: false, inline_image_quality: 'auto' });
        expect(readSettings(directories)).toMatchObject(expected);
        expect(api.getPreset('in_use')).toEqual(value);
        expect(fs.readFileSync(namedFile)).toEqual(namedBytes);
    });

    test('HTTP user-quote edits require a boolean and retain the revision, connection and media boundaries', async () => {
        const original = readSettings(directories);
        original.oai_settings.wrap_in_quotes = true;
        writeSettings(directories, original);
        const namedFile = path.join(directories.openAI_Settings, 'Loaded.json'), namedBytes = fs.readFileSync(namedFile);
        const inspected = await request(endpoint);
        expect(inspected.body.preset.wrap_in_quotes).toBe(true);
        const invalid = await request(endpoint, 'PUT', { expectedRevision: inspected.body.revision, preset: { wrap_in_quotes: 'false' } });
        expect(invalid.status).toBe(400);
        expect(readSettings(directories)).toEqual(original);
        const saved = await request(endpoint, 'PUT', { expectedRevision: inspected.body.revision, preset: { wrap_in_quotes: false } });
        expect(saved.status).toBe(200);
        expect(saved.body.preset.wrap_in_quotes).toBe(false);
        expect(saved.body.revision).not.toBe(inspected.body.revision);
        expect((await request(endpoint, 'PUT', { expectedRevision: inspected.body.revision, preset: { wrap_in_quotes: true } })).status).toBe(409);
        expect((await request(endpoint, 'PUT', { expectedRevision: saved.body.revision, preset: { image_inlining: true } })).status).toBe(400);
        const expected = structuredClone(original);
        expected.oai_settings.wrap_in_quotes = false;
        expect(readSettings(directories)).toEqual(expected);
        expect(fs.readFileSync(namedFile)).toEqual(namedBytes);
    });

    test('rejects stale revisions, connection changes, private fields and malformed patches without writing', async () => {
        const inspected = await request(endpoint);
        const before = fs.readFileSync(path.join(root, 'settings.json'), 'utf8');
        const patches = [
            { custom_url: 'https://elsewhere.invalid/v1' }, { custom_model: 'another-model' },
            { custom_include_headers: '' }, { temperature: 'invalid' }, { temperature: null }, { api_key: 'private' },
            { main_api: 'textgenerationwebui' }, { future_provider_field: {} },
            { prompts: [] }, { prompts: [prompt], prompt_order: [globalOrder, { ...otherOrder, order: [] }] },
            { prompts: [prompt], prompt_order: [globalOrder, globalOrder] },
            { send_if_empty: 'x'.repeat(1_048_576) },
        ];
        for (const preset of patches) {
            expect((await request(endpoint, 'PUT', { expectedRevision: inspected.body.revision, preset })).status).toBe(400);
        }
        expect((await request(endpoint, 'PUT', { expectedRevision: 'stale', preset: { temperature: 0.2 } })).status).toBe(409);
        expect((await request('/preset-settings/context', 'PUT', { expectedRevision: inspected.body.revision, preset: {} })).status).toBe(422);
        expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(before);
    });

    test('adapts all in_use update operations without saving or selecting a named preset', async () => {
        const api = helper();
        const original = api.getPreset('in_use');
        const originalNative = readSettings(directories).oai_settings;
        const file = fs.readFileSync(path.join(directories.openAI_Settings, 'Loaded.json'), 'utf8');
        expect(await api.createPreset('in_use', original)).toBe(false);
        expect(await api.createOrReplacePreset('in_use', { ...original, settings: { ...original.settings, temperature: 0.45 } })).toBe(false);
        expect(readSettings(directories).oai_settings).toMatchObject({ ...originalNative, temp_openai: 0.45, max_context_unlocked: true, image_inlining: false, inline_image_quality: 'auto' });
        expect(api.getPreset('in_use')).toEqual({ ...original, settings: { ...original.settings, temperature: 0.45 } });
        await api.replacePreset('in_use', { ...api.getPreset('in_use'), settings: { ...api.getPreset('in_use').settings, temperature: 0.5 } });
        const changed = await api.updatePresetWith('in_use', value => ({ ...value, prompts: value.prompts.map(row => ({ ...row, content: 'Script-updated instruction' })) }));
        expect(changed.prompts[0].content).toBe('Script-updated instruction');
        await api.setPreset('in_use', { settings: { temperature: 0.55 }, extensions: { future_extension: { added: 1 } } });
        const saved = readSettings(directories);
        expect(saved.oai_settings).toMatchObject({ ...connection, temp_openai: 0.55, preset_settings_openai: 'Loaded' });
        expect(saved.oai_settings.prompts[0]).toMatchObject({ content: 'Script-updated instruction', future_native: { retained: true } });
        expect(saved.oai_settings.extensions).toEqual({ future_extension: { retained: true, added: 1 }, regex_scripts: [] });
        expect(saved.oai_settings.prompt_order.find(row => row.character_id === 42)).toEqual(otherOrder);
        expect(fs.readFileSync(path.join(directories.openAI_Settings, 'Loaded.json'), 'utf8')).toBe(file);
        expect(fs.readdirSync(directories.openAI_Settings)).toEqual(['Loaded.json']);
    });

    test.each(['replacePreset', 'createOrReplacePreset', 'updatePresetWith'])('%s replaces active public extensions while setPreset retains omitted keys', async method => {
        const settings = readSettings(directories);
        settings.oai_settings.extensions = {
            tavern_helper: { scripts: [], variables: { old: { remove: true }, retained: { count: 1 } } },
            future_extension: { nested: { old: true, retained: true }, old: true },
            removed_extension: { old: true },
        };
        writeSettings(directories, settings);
        const api = helper(), file = path.join(directories.openAI_Settings, 'Loaded.json'), namedBytes = fs.readFileSync(file);
        const removePublicFields = value => {
            delete value.extensions.tavern_helper.variables.old;
            delete value.extensions.future_extension.nested.old;
            delete value.extensions.future_extension.old;
            delete value.extensions.removed_extension;
            return value;
        };
        const replacement = removePublicFields(api.getPreset('in_use'));
        const returned = method === 'updatePresetWith'
            ? await api.updatePresetWith('in_use', removePublicFields)
            : await api[method]('in_use', replacement);
        if (method === 'updatePresetWith') expect(returned).toEqual(replacement);
        else expect(returned).toBe(method === 'createOrReplacePreset' ? false : undefined);
        expect(replacement.extensions).toEqual({
            tavern_helper: { scripts: [], variables: { retained: { count: 1 } } },
            future_extension: { nested: { retained: true } },
            regex_scripts: [],
        });
        expect(api.getPreset('in_use').extensions).toEqual(replacement.extensions);
        expect(readSettings(directories).oai_settings.extensions).toEqual(replacement.extensions);
        expect(JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).oai_settings.extensions).toEqual(replacement.extensions);

        const patched = await api.setPreset('in_use', {
            outside_preset: { ignored: true },
            extensions: { tavern_helper: { variables: { retained: { added: 2 } } }, future_extension: { nested: { added: true } } },
        });
        const expected = {
            tavern_helper: { scripts: [], variables: { retained: { count: 1, added: 2 } } },
            future_extension: { nested: { retained: true, added: true } },
            regex_scripts: [],
        };
        expect(patched.extensions).toEqual(expected);
        expect(Object.keys(patched)).toEqual(['settings', 'prompts', 'prompts_unused', 'extensions']);
        expect(api.getPreset('in_use').extensions).toEqual(expected);
        expect(readSettings(directories).oai_settings.extensions).toEqual(expected);
        expect(JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).oai_settings.extensions).toEqual(expected);
        expect(readSettings(directories).oai_settings).toMatchObject(connection);
        expect(fs.readFileSync(file)).toEqual(namedBytes);
    });

    test('retains opaque native prompt fields when a named-preset updater returns new prompt objects', async () => {
        const file = path.join(directories.openAI_Settings, 'Native fields.json');
        fs.writeFileSync(file, JSON.stringify({ prompts: [prompt], prompt_order: [globalOrder] }));
        await helper().updatePresetWith('Native fields', value => ({ ...value, prompts: value.prompts.map(row => ({ ...row, content: 'Changed named prompt' })) }));
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).prompts[0]).toMatchObject({ content: 'Changed named prompt', future_native: { retained: true } });
    });

    test.each(['in_use', 'Source positions'])('ignores in-chat placement of history/example placeholders but retains normal injections: %s', async name => {
        const api = helper(), original = api.getPreset('in_use');
        const settings = readSettings(directories);
        const selectedFile = fs.readFileSync(path.join(directories.openAI_Settings, 'Loaded.json'));
        const value = {
            ...original,
            prompts: [...original.prompts,
                { id: 'chatHistory', name: 'History', enabled: true, role: 'system', position: { type: 'in_chat', depth: 2, order: 50 } },
                { id: 'ordinary-injection', name: 'Normal injection', enabled: true, role: 'assistant', content: 'Keep my position', position: { type: 'in_chat', depth: 3, order: 77 } },
            ],
            prompts_unused: [...original.prompts_unused,
                { id: 'dialogueExamples', name: 'Examples', enabled: false, role: 'system', position: { type: 'in_chat', depth: 1, order: 25 } },
            ],
        };
        if (name === 'in_use') await api.replacePreset(name, value);
        else expect(await api.createPreset(name, value)).toBe(true);
        const saved = api.getPreset(name);
        expect(saved.prompts.find(row => row.id === 'chatHistory').position).toEqual({ type: 'relative' });
        expect(saved.prompts_unused.find(row => row.id === 'dialogueExamples').position).toEqual({ type: 'relative' });
        expect(saved.prompts.find(row => row.id === 'ordinary-injection')).toMatchObject({ role: 'assistant', content: 'Keep my position', position: { type: 'in_chat', depth: 3, order: 77 } });
        expect(readSettings(directories).oai_settings).toMatchObject(connection);
        expect(fs.readFileSync(path.join(directories.openAI_Settings, 'Loaded.json'))).toEqual(selectedFile);
        if (name !== 'in_use') expect(readSettings(directories)).toEqual(settings);
    });

    test('rejects an async stale media updater and owner loss instead of overwriting newer active settings', async () => {
        const api = helper();
        await expect(api.updatePresetWith('in_use', async value => {
            const latest = readSettings(directories);
            latest.oai_settings.temp_openai = 0.9;
            writeSettings(directories, latest);
            return { ...value, settings: { ...value.settings, temperature: 0.1, allow_sending_images: 'low', allow_sending_videos: true } };
        })).rejects.toMatchObject({ code: 'conflict' });
        expect(readSettings(directories).oai_settings).toMatchObject({ temp_openai: 0.9 });
        expect(readSettings(directories).oai_settings).not.toHaveProperty('image_inlining');
        expect(readSettings(directories).oai_settings).not.toHaveProperty('video_inlining');
        await expect(api.updatePresetWith('in_use', async value => {
            active = false;
            return { ...value, settings: { ...value.settings, temperature: 0.2 } };
        })).rejects.toThrow('owner lost');
        expect(readSettings(directories).oai_settings.temp_openai).toBe(0.9);
    });

    test('edits public active prompt and extension fields while preserving hidden values', async () => {
        const settings = readSettings(directories);
        settings.oai_settings.extensions.api_key = 'extension-test-data-17';
        settings.oai_settings.extensions.future_extension.nested = { api_key: 'nested-private', old: true, retained: true };
        settings.oai_settings.extensions.tavern_helper = { scripts: [], variables: { old: true, retained: true } };
        settings.oai_settings.prompts[0].api_key = 'prompt-test-data-23';
        writeSettings(directories, settings);
        const api = helper();
        await api.setPreset('in_use', { settings: { temperature: 0.25 } });
        expect(readSettings(directories).oai_settings).toMatchObject({ temp_openai: 0.25, extensions: { api_key: 'extension-test-data-17' }, prompts: [{ api_key: 'prompt-test-data-23' }] });
        const inspected = await request(endpoint);
        expect(JSON.stringify(inspected.body)).not.toContain('extension-test-data-17');
        expect(JSON.stringify(inspected.body)).not.toContain('prompt-test-data-23');
        const updated = await api.updatePresetWith('in_use', value => {
            value.prompts[0].content = 'Private-safe instruction';
            value.extensions.future_extension.added = true;
            delete value.extensions.future_extension.retained;
            delete value.extensions.future_extension.nested.old;
            delete value.extensions.tavern_helper.variables.old;
            return value;
        });
        expect(updated.prompts[0].content).toBe('Private-safe instruction');
        expect(updated.extensions).toEqual({ future_extension: { added: true, nested: { retained: true } }, tavern_helper: { scripts: [], variables: { retained: true } }, regex_scripts: [] });
        expect(api.getPreset('in_use').extensions).toEqual(updated.extensions);
        expect(JSON.stringify(updated)).not.toMatch(/extension-test-data-17|prompt-test-data-23|nested-private|active-provider-secret/);
        const saved = readSettings(directories).oai_settings;
        expect(saved).toMatchObject({ ...connection, temp_openai: 0.25, prompts: [{ content: 'Private-safe instruction', api_key: 'prompt-test-data-23' }] });
        expect(saved.extensions).toEqual({ api_key: 'extension-test-data-17', future_extension: { added: true, nested: { api_key: 'nested-private', retained: true } }, tavern_helper: { scripts: [], variables: { retained: true } }, regex_scripts: [] });
        const replacement = api.getPreset('in_use');
        delete replacement.extensions.future_extension.added;
        delete replacement.extensions.tavern_helper.variables.retained;
        await api.replacePreset('in_use', replacement);
        expect(api.getPreset('in_use').extensions).toEqual(replacement.extensions);
        const replaced = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).oai_settings;
        expect(replaced.extensions).toEqual({ api_key: 'extension-test-data-17', future_extension: { nested: { api_key: 'nested-private', retained: true } }, tavern_helper: { scripts: [], variables: {} }, regex_scripts: [] });
        expect(replaced).toMatchObject({ ...connection, prompts: [{ api_key: 'prompt-test-data-23' }] });
        expect(JSON.stringify(api.getPreset('in_use'))).not.toMatch(/extension-test-data-17|prompt-test-data-23|nested-private|active-provider-secret/);
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        const current = await request(endpoint);
        for (const [status, preset] of [
            [400, { prompts: [{ ...current.body.preset.prompts[0], identifier: 'different', api_key: '[redacted]' }], prompt_order: [{ ...globalOrder, order: [{ identifier: 'different', enabled: true }] }] }],
            [422, { extensions: { api_key: 'must-not-store' } }],
        ]) expect((await request(endpoint, 'PUT', { expectedRevision: current.body.revision, preset })).status).toBe(status);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        await expect(api.updatePresetWith('in_use', value => { value.extensions.future_extension = {}; return value; })).rejects.toThrow('Private preset extensions');
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        expect(fs.readFileSync(path.join(directories.openAI_Settings, 'Loaded.json'), 'utf8')).toBe(JSON.stringify({ temperature: 0.1 }));
        expect(readSettings(directories).oai_settings.temp_openai).toBe(0.25);
    });

    test('keeps private prompt ownership across HTTP reordering and retains private URLs and arrays', async () => {
        const settings = readSettings(directories);
        settings.oai_settings.prompts = [
            { ...prompt, extra: { api_key: 'first-private' } },
            { ...prompt, identifier: 'second', extra: { api_key: 'second-private' } },
        ];
        settings.oai_settings.prompt_order.find(row => row.character_id === 100001).order.push({ identifier: 'second', enabled: true });
        settings.oai_settings.extensions.vendor = { endpoint: 'https://reader:private-url-value@example.invalid/v1', entries: [{ api_key: 'array-private', label: 'Before' }], label: 'Before' };
        writeSettings(directories, settings);
        const inspected = await request(endpoint);
        const patch = { prompts: inspected.body.preset.prompts.toReversed(), prompt_order: [{ ...globalOrder, order: [{ identifier: 'second', enabled: true }, { identifier: 'main', enabled: true }] }], extensions: structuredClone(inspected.body.preset.extensions) };
        patch.prompts[0].content = 'Second public edit';
        patch.extensions.vendor.label = 'After';
        const result = await request(endpoint, 'PUT', { expectedRevision: inspected.body.revision, preset: patch });
        expect(result.status).toBe(200);
        const saved = readSettings(directories).oai_settings;
        expect(saved.prompts.map(row => [row.identifier, row.extra.api_key])).toEqual([['second', 'second-private'], ['main', 'first-private']]);
        expect(saved.prompts[0].content).toBe('Second public edit');
        expect(saved.extensions.vendor).toEqual({ ...settings.oai_settings.extensions.vendor, label: 'After' });
        expect(saved.prompt_order.find(row => row.character_id === 42)).toEqual(otherOrder);
        expect(JSON.stringify(result.body)).not.toMatch(/first-private|second-private|private-url-value|array-private/);
        const before = fs.readFileSync(path.join(root, 'settings.json'));
        for (const extensions of [
            { vendor: { ...result.body.preset.extensions.vendor, endpoint: 'https://different.invalid/v1' } },
            { vendor: { ...result.body.preset.extensions.vendor, entries: [{ label: 'Changed without stable identity' }] } },
        ]) expect((await request(endpoint, 'PUT', { expectedRevision: result.body.revision, preset: { extensions } })).status).toBe(422);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
        const replacement = { ...result.body.preset.prompts.find(row => row.identifier === 'second'), identifier: 'public-replacement' };
        const remainingPrompts = [...result.body.preset.prompts.filter(row => row.identifier !== 'second'), replacement];
        const remainingOrder = { ...globalOrder, order: [...globalOrder.order, { identifier: 'public-replacement', enabled: true }] };
        const expected = readSettings(directories);
        expected.oai_settings.prompts = [...expected.oai_settings.prompts.filter(row => row.identifier !== 'second'), replacement];
        expected.oai_settings.prompt_order = expected.oai_settings.prompt_order.map(order => order.character_id === 100001 ? remainingOrder : order);
        const deleted = await request(endpoint, 'PUT', {
            expectedRevision: result.body.revision,
            preset: { prompts: remainingPrompts, prompt_order: [remainingOrder] },
        });
        expect(deleted.status).toBe(200);
        expect(deleted.body.preset.prompts.map(row => row.identifier)).toEqual(['main', 'public-replacement']);
        expect(JSON.stringify(deleted.body)).not.toMatch(/first-private|second-private|private-url-value|array-private|active-provider-secret/);
        expect(readSettings(directories)).toEqual(expected);
        expect(fs.readFileSync(path.join(directories.openAI_Settings, 'Loaded.json'), 'utf8')).toBe(JSON.stringify({ temperature: 0.1 }));
    });
    test('removes an explicitly omitted extension namespace without transferring its private fields', async () => {
        const settings = readSettings(directories);
        settings.oai_settings.extensions.removed = { api_key: 'removed-private-key', label: 'Removed' };
        settings.oai_settings.extensions.retained = { api_key: 'retained-private-key', label: 'Retained' };
        writeSettings(directories, settings);
        const inspected = await request(endpoint);
        const extensions = structuredClone(inspected.body.preset.extensions);
        delete extensions.removed;
        extensions.added = { label: 'Added' };
        const result = await request(endpoint, 'PUT', { expectedRevision: inspected.body.revision, preset: { extensions } });
        expect(result.status).toBe(200);
        expect(result.body.preset.extensions).not.toHaveProperty('removed');
        expect(result.body.preset.extensions.added).toEqual({ label: 'Added' });
        expect(JSON.stringify(result.body)).not.toMatch(/removed-private-key|retained-private-key|active-provider-secret/);
        const expected = structuredClone(settings);
        delete expected.oai_settings.extensions.removed;
        expected.oai_settings.extensions.added = { label: 'Added' };
        expect(readSettings(directories)).toEqual(expected);
        expect(fs.readFileSync(path.join(directories.openAI_Settings, 'Loaded.json'), 'utf8')).toBe(JSON.stringify({ temperature: 0.1 }));
    });
});

describe('revision-checked preset prompt editor operations', () => {
    test('edits active (in_use) prompts by identifier and preserves private leaves, other orders and the named file', async () => {
        const inspected = await workerRequest();
        const file = fs.readFileSync(path.join(directories.openAI_Settings, 'Loaded.json'), 'utf8');
        const result = await request('/presets/chat-completion/in_use/prompts', 'POST', { expectedRevision: inspected.revision, operations: [
            { op: 'edit', identifier: 'main', content: 'Edited active instruction' },
            { op: 'add', identifier: 'extra', name: 'Extra', content: 'Extra prompt', insertion_index: 0 },
            { op: 'reorder', identifier: 'extra', index: 1 },
            { op: 'toggle', identifier: 'main', enabled: false },
        ] });
        expect(result.status).toBe(200);
        expect(result.body.prompts.find(prompt => prompt.identifier === 'main').content).toBe('Edited active instruction');
        expect(result.body.prompts.find(prompt => prompt.identifier === 'main').future_native).toEqual({ retained: true });
        expect(result.body.prompts.find(prompt => prompt.identifier === 'extra')).toMatchObject({ name: 'Extra', content: 'Extra prompt', role: 'system' });
        expect(result.body.prompt_order.find(order => order.character_id === 100001).order).toEqual([
            { identifier: 'main', enabled: false }, { identifier: 'extra', enabled: true },
        ]);
        const saved = readSettings(directories);
        expect(saved.oai_settings.api_key_custom).toBeUndefined(); expect(saved.oai_settings.custom_url).toBe('https://provider.invalid/v1');
        expect(saved.oai_settings.prompt_order.find(order => order.character_id === 42)).toEqual(otherOrder);
        expect(saved.oai_settings.extensions).toEqual({ future_extension: { retained: true } });
        expect(saved.oai_settings.future_provider_field).toEqual({ keep: true });
        expect(fs.readFileSync(path.join(directories.openAI_Settings, 'Loaded.json'), 'utf8')).toBe(file);
        expect(JSON.stringify(result.body)).not.toContain('active-provider-secret');
        expect((await request('/presets/chat-completion/in_use/prompts', 'POST', { expectedRevision: inspected.revision, operations: [{ op: 'edit', identifier: 'main', content: 'Stale' }] })).status).toBe(409);
    });
    test('edits a named Chat Completion preset prompt file without changing active settings or credentials', async () => {
        const named = await request('/presets/chat-completion/Loaded');
        const preset = {
            temperature: 0.2, prompts: [
                { identifier: 'main', name: 'Main', role: 'system', content: 'Named instruction', system_prompt: true, marker: false, future_native: { retained: true } },
                { identifier: 'chatHistory', marker: true, system_prompt: true },
                { identifier: 'custom', name: 'Custom', role: 'user', content: 'Custom instruction', system_prompt: false },
            ],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'chatHistory', enabled: true }, { identifier: 'custom', enabled: true }] }],
            api_key_custom: '[redacted]', extensions: { keep: { value: 1 } },
        };
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Loaded.json'), JSON.stringify(preset));
        const before = await request('/presets/chat-completion/Loaded');
        const settingsBefore = fs.readFileSync(path.join(root, 'settings.json'));
        const result = await request('/presets/chat-completion/Loaded/prompts', 'POST', { expectedRevision: before.body.revision, operations: [
            { op: 'edit', identifier: 'main', content: 'Edited named instruction' },
            { op: 'remove', identifier: 'custom' },
        ] });
        expect(result.status).toBe(200);
        const saved = JSON.parse(fs.readFileSync(path.join(directories.openAI_Settings, 'Loaded.json'), 'utf8'));
        expect(saved.prompts).toEqual([{ identifier: 'main', name: 'Main', role: 'system', content: 'Edited named instruction', system_prompt: true, marker: false, future_native: { retained: true } }, { identifier: 'chatHistory', marker: true, system_prompt: true }]);
        expect(saved.prompt_order).toEqual([{ character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'chatHistory', enabled: true }] }]);
        expect(saved.temperature).toBe(0.2);
        expect(saved.api_key_custom).toBe('[redacted]');
        expect(saved.extensions).toEqual({ keep: { value: 1 } });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settingsBefore);

        expect((await request('/presets/chat-completion/Loaded/prompts', 'POST', { expectedRevision: before.body.revision, operations: [{ op: 'edit', identifier: 'main', content: 'Stale' }] })).status).toBe(409);
        expect((await request('/presets/chat-completion/Loaded/prompts', 'POST', { expectedRevision: (await request('/presets/chat-completion/Loaded')).body.revision, operations: [{ op: 'remove', identifier: 'chatHistory' }] })).status).toBe(400);
    });
    test.each(['in_use', 'Loaded'])('rejects invalid prompt editor requests for %s without changing disk', async name => {
        const before = await request('/presets/chat-completion/' + name);
        const settingsBefore = fs.readFileSync(path.join(root, 'settings.json'));
        for (const body of [
            { operations: [{ op: 'edit', identifier: 'main', content: 'x' }] },
            { expectedRevision: before.body.revision, operations: [] },
            { expectedRevision: before.body.revision, operations: [{ op: 'edit', identifier: 'main', content: 'x' }], extra: 1 },
            { expectedRevision: before.body.revision, operations: [{ op: 'edit', identifier: 'missing', content: 'x' }] },
            { expectedRevision: before.body.revision, operations: [{ op: 'add', name: 'X', role: 'tool' }] },
        ]) expect([400, 409]).toContain((await request('/presets/chat-completion/' + name + '/prompts', 'POST', body)).status);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settingsBefore);
    });
});

async function workerRequest() {
    const response = await request('/preset-settings/chat-completion');
    return response.body;
}
