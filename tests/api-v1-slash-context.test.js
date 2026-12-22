import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fuse from 'fuse.js';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { activePreset, listPresets } from '../dist/src/headless/presets.js';
import { selectNativeSlashContext } from '../dist/src/headless/slash-context-template.js';

let root, directories, session, host, alive, selection;
const templateName = 'Zqx Context Alpha';
const template = {
    name: 'Foreign embedded name', preset: 'Foreign embedded preset',
    story_string: '{{description}}\n{{personality}}', example_separator: '<example>',
    future_template: { opaque: ['保留', 42] },
};
const appliedTemplate = {
    story_string: '{{#if anchorBefore}}{{anchorBefore}}\n{{/if}}{{description}}\n{{personality}}{{#if anchorAfter}}{{anchorAfter}}\n{{/if}}',
    example_separator: '<example>', use_stop_strings: false, names_as_stop_strings: true,
    story_string_position: 0, story_string_depth: 1, story_string_role: 0,
    name: templateName, preset: templateName,
};

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-slash-context-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        main_api: 'openai', future: { unchanged: true },
        oai_settings: {
            chat_completion_source: 'custom', custom_url: 'https://provider.invalid/v1', custom_model: 'saved-model',
            custom_include_headers: 'Authorization: Bearer private-provider-secret', preset_settings_openai: 'Provider preset',
        },
        power_user: {
            context: { name: 'Original', preset: 'Original', story_string: 'old story', opaque: { preserved: true }, api_key: 'context-private-secret' },
            instruct: { enabled: false, preset: 'Unrelated instruct', bind_to_context: true, private_key: 'instruct-private-secret' },
            sysprompt: { enabled: false, name: 'Unrelated system prompt' },
            model_templates_mappings: { 'saved-model': { context: 'Original', instruct: 'Unrelated instruct' } },
        },
    });
    fs.writeFileSync(path.join(directories.context, `${templateName}.json`), JSON.stringify(template));
    fs.writeFileSync(path.join(directories.context, 'Zqx Context Alpine.json'), JSON.stringify({ story_string: 'alpine story' }));
    alive = true;
    selection = { characterId: 'one', chatId: 'one-chat' };
    fs.writeFileSync(path.join(directories.context, 'Zqx Context Alpha Extra.json'), JSON.stringify({ story_string: 'longer exact prefix story' }));
    session = { handle: 'slash-context-test', directories, settings: readSettings(directories), extensionSettings: {}, userName: 'Tester', characterAvatar: '' };
    host = {
        session: () => session, selection: () => selection,
        assertActive() { if (!alive) throw Error('cancelled or owner lost'); },
        emit: jest.fn(async () => {}), diagnostic: jest.fn(), applyMacroLike: value => value,
        flushSettings: jest.fn(async () => {}), selectPreset: jest.fn(),
    };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function settingsBytes() {
    return fs.readFileSync(path.join(root, 'settings.json'));
}

function updateSettings(update) {
    const settings = readSettings(directories);
    update(settings);
    writeSettings(directories, settings);
}

describe('source /context template selection', () => {
    test.each(['preset', 'name'])('queries legacy %s state without rewriting or flushing bytes', async key => {
        updateSettings(settings => { settings.power_user.context = { [key]: templateName, story_string: 'edited active story' }; });
        const before = settingsBytes();
        expect(await selectNativeSlashContext(host, '', false)).toBe(templateName);
        expect(activePreset(session, 'context').name).toBe(templateName);
        expect(await selectNativeSlashContext(host, templateName, false)).toBe(templateName);
        expect(settingsBytes()).toEqual(before);
        expect(host.flushSettings).not.toHaveBeenCalled();
        expect(host.diagnostic).not.toHaveBeenCalled();
    });

    test('prefers the source preset over a divergent native name without rewriting current state', async () => {
        updateSettings(settings => { settings.power_user.context.preset = templateName; });
        const before = settingsBytes();
        expect(await selectNativeSlashContext(host, '', false)).toBe(templateName);
        expect(await selectNativeSlashContext(host, templateName, false)).toBe(templateName);
        expect(settingsBytes()).toEqual(before);
        expect(host.flushSettings).not.toHaveBeenCalled();
    });

    test.each(['zqx context alpha', ' Zqx Context Alpha ', 'Zqx Contxt Alpa', 'Zqx Context Alp'])('uses default Fuse ranking for %j including candidate order', async query => {
        const names = listPresets(session, 'context').presets.map(preset => preset.name);
        const expected = new Fuse(names).search(query)[0]?.item;
        expect(expected).toBeDefined();
        if (query === 'Zqx Context Alp') {
            const results = new Fuse(names).search(query);
            expect(results.length).toBeGreaterThan(1);
            expect(results[0].item).toBe(names.filter(name => name.startsWith('Zqx Context Alp'))[0]);
        }
        expect(await selectNativeSlashContext(host, query, true)).toBe(expected);
        expect(readSettings(directories).power_user.context).toMatchObject({ name: expected, preset: expected });
    });

    test.each([false, true])('miss returns empty without rewriting or flushing; quiet=%s controls diagnostics', async quiet => {
        const before = settingsBytes();
        expect(await selectNativeSlashContext(host, '☃☃☃☃☃☃☃', quiet)).toBe('');
        expect(settingsBytes()).toEqual(before);
        expect(host.flushSettings).not.toHaveBeenCalled();
        expect(host.diagnostic).toHaveBeenCalledTimes(quiet ? 0 : 1);
    });
    test('does not prefer a trimmed exact name over the default Fuse winner', async () => {
        const query = `${templateName} `;
        const names = listPresets(session, 'context').presets.map(preset => preset.name);
        expect(names.find(name => name.trim().toLowerCase() === query.trim().toLowerCase())).toBe(templateName);
        const expected = new Fuse(names).search(query)[0].item;
        expect(expected).toBe('Zqx Context Alpha Extra');
        expect(await selectNativeSlashContext(host, query, true)).toBe(expected);
    });


    test.each([false, true])('selects both names while preserving private/unrelated state and immutable template; quiet=%s', async quiet => {
        const before = readSettings(directories);
        const file = path.join(directories.context, `${templateName}.json`);
        const templateBytes = fs.readFileSync(file);
        expect(await selectNativeSlashContext(host, templateName, quiet)).toBe(templateName);
        const after = readSettings(directories);
        expect(after).toEqual({
            ...before,
            power_user: { ...before.power_user, always_force_name2: true, trim_sentences: false, single_line: false, context: { ...before.power_user.context, ...appliedTemplate } },
        });
        expect(after.power_user.instruct.enabled).toBe(false);
        expect(fs.readFileSync(file)).toEqual(templateBytes);
        expect(host.flushSettings).toHaveBeenCalledTimes(1);
        expect(host.selectPreset).not.toHaveBeenCalled();
        expect(host.emit).not.toHaveBeenCalled();
        expect(host.diagnostic).toHaveBeenCalledTimes(quiet ? 0 : 1);
        if (!quiet) expect(host.diagnostic).toHaveBeenCalledWith(`Context template selected: ${templateName}`);
    });

    test.each(['cancel', 'owner', 'active', 'target', 'target-deleted'])('rejects %s drift during awaited settings flush without a late write', async drift => {
        let release;
        host.flushSettings = jest.fn(() => new Promise(resolve => { release = resolve; }));
        const pending = selectNativeSlashContext(host, templateName, false);
        expect(host.flushSettings).toHaveBeenCalledTimes(1);
        if (drift === 'cancel') alive = false;
        if (drift === 'owner') session = { ...session, handle: 'different-owner' };
        if (drift === 'active') updateSettings(settings => { settings.power_user.context.story_string = 'newer active edit'; });
        if (drift === 'target') fs.writeFileSync(path.join(directories.context, `${templateName}.json`), JSON.stringify({ story_string: 'newer target edit' }));
        if (drift === 'target-deleted') fs.unlinkSync(path.join(directories.context, `${templateName}.json`));
        const beforeRelease = settingsBytes();
        release();
        await expect(pending).rejects.toThrow();
        expect(settingsBytes()).toEqual(beforeRelease);
        expect(host.diagnostic).not.toHaveBeenCalled();
        expect(host.selectPreset).not.toHaveBeenCalled();
    });

    test('does not bind global context selection to a chat or overwrite unrelated edits made while flushing', async () => {
        let release;
        host.flushSettings = () => new Promise(resolve => { release = resolve; });
        const pending = selectNativeSlashContext(host, templateName, true);
        selection = { characterId: 'two', chatId: 'another-chat' };
        updateSettings(settings => {
            settings.future = { newest: true };
            settings.oai_settings.custom_model = 'newer-provider-model';
            settings.power_user.instruct.preset = 'Newer instruct selection';
        });
        const beforeRelease = readSettings(directories);
        release();
        expect(await pending).toBe(templateName);
        expect(readSettings(directories)).toEqual({
            ...beforeRelease,
            power_user: { ...beforeRelease.power_user, always_force_name2: true, trim_sentences: false, single_line: false, context: { ...beforeRelease.power_user.context, ...appliedTemplate } },
        });
    });
    test('applies source defaults and global controls without leaking template metadata into context', async () => {
        const file = path.join(directories.context, `${templateName}.json`);
        const sparse = { story_string: 'modern {{description}}', story_string_position: 2, story_string_depth: '7', story_string_role: 1,
            use_stop_strings: true, names_as_stop_strings: false, always_force_name2: false, trim_sentences: true, single_line: true,
            future_template: { fileOnly: true } };
        fs.writeFileSync(file, JSON.stringify(sparse));
        updateSettings(settings => {
            settings.power_user.context.example_separator = 'keep separator';
            settings.power_user.context.chat_start = 'keep chat start';
            settings.power_user.context.always_force_name2 = 'opaque legacy context value';
        });
        expect(await selectNativeSlashContext(host, templateName, true)).toBe(templateName);
        const saved = readSettings(directories);
        expect(saved.power_user).toMatchObject({ always_force_name2: false, trim_sentences: true, single_line: true });
        expect(saved.power_user.context).toMatchObject({
            name: templateName, preset: templateName, story_string: 'modern {{description}}',
            story_string_position: 2, story_string_depth: 7, story_string_role: 1,
            use_stop_strings: true, names_as_stop_strings: false, example_separator: 'keep separator', chat_start: 'keep chat start',
            always_force_name2: 'opaque legacy context value', opaque: { preserved: true }, api_key: 'context-private-secret',
        });
        expect(saved.power_user.context).not.toHaveProperty('future_template');
        expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(sparse));
    });

    test.each([
        ['plain story', '{{#if anchorBefore}}{{anchorBefore}}\n{{/if}}{{#if anchorAfter}}{{anchorAfter}}\n{{/if}}plain story'],
        ['prefix {{description}} suffix{{trim}}', 'prefix {{#if anchorBefore}}{{anchorBefore}}\n{{/if}}{{description}} suffix{{#if anchorAfter}}{{anchorAfter}}\n{{/if}}{{trim}}'],
        ['{{anchorBefore}}{{description}}{{anchorAfter}}', '{{anchorBefore}}{{description}}{{anchorAfter}}'],
    ])('migrates legacy story %j using source anchor and trim insertion', async (story, expected) => {
        const file = path.join(directories.context, `${templateName}.json`);
        fs.writeFileSync(file, JSON.stringify({ story_string: story }));
        await selectNativeSlashContext(host, templateName, true);
        expect(readSettings(directories).power_user.context.story_string).toBe(expected);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ story_string: story });
    });

    test('synchronizes an enabled paired Instruct with source migration and preserves enabled and opaque state', async () => {
        updateSettings(settings => { settings.power_user.instruct.enabled = true; settings.power_user.instruct.opaque = { keep: true }; });
        const file = path.join(directories.instruct, `${templateName}.json`);
        const paired = { enabled: false, input_sequence: '<USER>', output_sequence: '<BOT>', separator_sequence: '</BOT>', names: true,
            wrap: true, macro: false, bind_to_context: true, future_instruct: { fileOnly: true } };
        fs.writeFileSync(file, JSON.stringify(paired));
        await selectNativeSlashContext(host, templateName, true);
        const saved = readSettings(directories);
        expect(saved.power_user.context).toMatchObject(appliedTemplate);
        expect(saved.power_user.instruct).toMatchObject({
            name: templateName, preset: templateName, enabled: true, input_sequence: '<USER>', output_sequence: '<BOT>', output_suffix: '</BOT>',
            names_behavior: 'always', input_suffix: '', system_sequence: '', system_suffix: '', user_alignment_message: '',
            last_system_sequence: '', first_input_sequence: '', last_input_sequence: '', skip_examples: false, system_same_as_user: false,
            sequences_as_stop_strings: true, story_string_prefix: '', story_string_suffix: '', wrap: true, macro: false, bind_to_context: true,
            opaque: { keep: true }, private_key: 'instruct-private-secret',
        });
        expect(saved.power_user.instruct).not.toHaveProperty('future_instruct');
        expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(paired));
    });

    test('does not replace already-selected paired Instruct data', async () => {
        updateSettings(settings => { Object.assign(settings.power_user.instruct, { enabled: true, preset: templateName, input_sequence: 'active edit' }); });
        fs.writeFileSync(path.join(directories.instruct, `${templateName}.json`), JSON.stringify({ input_sequence: 'file value' }));
        const before = readSettings(directories).power_user.instruct;
        await selectNativeSlashContext(host, templateName, true);
        expect(readSettings(directories).power_user.instruct).toEqual(before);
    });

    test('rejects implicit Instruct enabling before any context write or flush', async () => {
        fs.writeFileSync(path.join(directories.instruct, `${templateName}.json`), JSON.stringify({ input_sequence: '<USER>' }));
        const before = settingsBytes();
        await expect(selectNativeSlashContext(host, templateName, true)).rejects.toMatchObject({ status: 422, code: 'unsupported' });
        expect(settingsBytes()).toEqual(before);
        expect(host.flushSettings).not.toHaveBeenCalled();
    });

    test('requires an exact paired name and does not bind a merely fuzzy Instruct candidate', async () => {
        fs.writeFileSync(path.join(directories.instruct, `${templateName} suffix.json`), JSON.stringify({ input_sequence: 'not selected' }));
        const before = readSettings(directories).power_user.instruct;
        await selectNativeSlashContext(host, templateName, true);
        expect(readSettings(directories).power_user.instruct).toEqual(before);
    });

    test('resets omitted context and global controls to source defaults instead of inheriting active values', async () => {
        updateSettings(settings => {
            Object.assign(settings.power_user.context, { use_stop_strings: true, names_as_stop_strings: false,
                story_string_position: 2, story_string_depth: 8, story_string_role: 1 });
            Object.assign(settings.power_user, { always_force_name2: false, trim_sentences: true, single_line: true });
        });
        await selectNativeSlashContext(host, templateName, true);
        expect(readSettings(directories).power_user).toMatchObject({
            always_force_name2: true, trim_sentences: false, single_line: false, context: appliedTemplate,
        });
    });

    test('does not bind a same-name Instruct when binding is disabled', async () => {
        updateSettings(settings => { settings.power_user.instruct.bind_to_context = false; });
        fs.writeFileSync(path.join(directories.instruct, `${templateName}.json`), JSON.stringify({ input_sequence: 'not selected' }));
        const before = readSettings(directories).power_user.instruct;
        await selectNativeSlashContext(host, templateName, true);
        expect(readSettings(directories).power_user.instruct).toEqual(before);
    });

    test.each(['context', 'instruct'])('validates the %s template before any source transaction write', async kind => {
        updateSettings(settings => { settings.power_user.instruct.enabled = true; });
        fs.writeFileSync(path.join(directories.instruct, `${templateName}.json`), JSON.stringify({ input_sequence: 'valid paired file' }));
        fs.writeFileSync(path.join(directories[kind], `${templateName}.json`), JSON.stringify({ temperature: 'invalid numeric metadata' }));
        const before = settingsBytes();
        await expect(selectNativeSlashContext(host, templateName, true)).rejects.toMatchObject({ status: 400, code: 'validation' });
        expect(settingsBytes()).toEqual(before);
        expect(host.flushSettings).not.toHaveBeenCalled();
    });

    test.each(['global', 'binding', 'paired-active', 'paired-enabled', 'paired-file', 'paired-deleted', 'paired-created'])('rejects %s drift during awaited source transaction without a context write', async drift => {
        const file = path.join(directories.instruct, `${templateName}.json`);
        if (drift !== 'paired-created') {
            updateSettings(settings => { settings.power_user.instruct.enabled = true; });
            fs.writeFileSync(file, JSON.stringify({ input_sequence: 'captured paired file' }));
        }
        let release;
        host.flushSettings = () => new Promise(resolve => { release = resolve; });
        const pending = selectNativeSlashContext(host, templateName, true);
        if (drift === 'global') updateSettings(settings => { settings.power_user.single_line = !settings.power_user.single_line; });
        if (drift === 'binding') updateSettings(settings => { settings.power_user.instruct.bind_to_context = false; });
        if (drift === 'paired-active') updateSettings(settings => { settings.power_user.instruct.input_sequence = 'newer active edit'; });
        if (drift === 'paired-enabled') updateSettings(settings => { settings.power_user.instruct.enabled = false; });
        if (drift === 'paired-file') fs.writeFileSync(file, JSON.stringify({ input_sequence: 'newer paired file' }));
        if (drift === 'paired-deleted') fs.unlinkSync(file);
        if (drift === 'paired-created') fs.writeFileSync(file, JSON.stringify({ input_sequence: 'new paired file' }));
        const beforeRelease = settingsBytes();
        release();
        await expect(pending).rejects.toThrow();
        expect(settingsBytes()).toEqual(beforeRelease);
    });
});
