import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Blob, File } from 'node:buffer';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import _ from 'lodash';
import { createChat, readCharacter, readSettings, writeSettings } from '../dist/src/headless/session.js';
import { createNativeResourceApi, createSourcePresetManager, NativeHelperPresetListenerError } from '../dist/src/headless/tavern-helper-resource-api.js';
import { createNativeChatApi } from '../dist/src/headless/tavern-helper-chat-api.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { getWorldBook, saveWorldBook } from '../dist/src/headless/world-info-management.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { saveGroup } from '../dist/src/headless/group-management.js';
import { readPersonaAvatar } from '../dist/src/headless/tavern-helper-avatars.js';
import { getPreset as readNativePreset, saveTavernHelperSourcePreset } from '../dist/src/headless/presets.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { NativeTavernHelperRuntime } from '../dist/src/headless/tavern-helper-runtime.js';
import { buildProviderRequest } from '../dist/src/headless/prompt-settings.js';
import { TavernHelperPresetControls } from '../dist/src/headless/tavern-helper-preset-controls.js';
import extractPngChunks from 'png-chunks-extract';
import encodePngChunks from '../dist/src/png/encode.js';
import { clearGenerations, createGeneration } from '../dist/src/headless/generation-store.js';

const temporaryRoots = [];
afterEach(() => {
    jest.restoreAllMocks();
    clearGenerations();
    for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-helper-resources-'));
    temporaryRoots.push(root);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        main_api: 'openai', username: 'Test user', user_avatar: '',
        oai_settings: { chat_completion_source: 'openai', openai_model: 'test-model', preset_settings_openai: 'test' },
        power_user: { personas: {}, persona_descriptions: {}, default_persona: null },
        extension_settings: { regex: [{ id: 'global-1', scriptName: 'greeting', findRegex: 'hello', replaceString: 'hi', placement: [1], markdownOnly: true, promptOnly: false }], character_allowed_regex: [], preset_allowed_regex: {} },
        world_info_settings: { world_info: { globalSelect: [], charLore: [] }, world_info_depth: 4, world_info_budget: 25, world_info_budget_cap: 0 },
        future_setting: { retained: true },
    });
    const settings = readSettings(directories);
    const session = { handle: 'native-helper-resource-test', directories, settings, extensionSettings: settings.extension_settings, userName: 'Test user', characterAvatar: '' };
    let active = true;
    let selection = { presetName: 'test', characterId: 'alice', chatId: 'main' };
    const diagnostics = [];
    const host = {
        session: () => session,
        selection: () => selection,
        assertActive: () => { if (!active) throw new Error('owner lost'); },
        emit: async () => {},
        applyMacroLike: (text, context) => `${text}:${context.role}:${context.message_id ?? 'none'}`,
        diagnostic: message => diagnostics.push(message),
    };
    return {
        root, directories, session, host, diagnostics,
        api: createNativeResourceApi(host),
        select(value) { selection = value; },
        loseOwner() { active = false; },
        restoreOwner() { active = true; },
    };
}

function groupWorldbookFixture(header = false) {
    const f = fixture();
    for (const groupId of ['club', 'alias']) saveGroup(f.session, { groupId, group: { name: groupId, members: [], chats: ['shared'], chat_id: 'shared' } });
    const file = path.join(f.directories.groupChats, 'shared.jsonl');
    const body = ' { "name": "Former", "mes": "First", "opaque": [1, 2] }\r\n\n{"name":"Other","mes":"Last","is_user":true}\r\n';
    const originalHeader = { chat_metadata: { world_info: 'Missing book', variables: { retained: true } }, opaque: ['header'] };
    fs.writeFileSync(file, '\ufeff' + (header ? JSON.stringify(originalHeader) + '\r\n' : '') + body);
    f.select({ groupId: 'club', chatId: 'shared' });
    return { ...f, file, body, originalHeader };
}

function personaImage() {
    const chunks = extractPngChunks(fs.readFileSync(path.join(process.cwd(), 'default/content/companion-user.png')));
    chunks.splice(chunks.length - 1, 0, { name: 'tEXt', data: Buffer.from('persona\0replacement') });
    return Buffer.from(encodePngChunks(chunks));
}

async function presetRegexFixture() {
    const f = fixture(), name = 'Private Regex', file = path.join(f.directories.openAI_Settings, `${name}.json`);
    await f.api.createPreset(name, {
        ...structuredClone(f.api.default_preset),
        prompts: [{ id: 'main', name: 'Main', enabled: true, role: 'system', content: 'Retained prompt' }], prompts_unused: [],
        extensions: { regex_scripts: [], vendor: { label: 'Retained extension' } },
    });
    const preset = JSON.parse(fs.readFileSync(file, 'utf8'));
    preset.api_key = 'held-named-key';
    preset.prompts[0].extra = { api_key: 'held-prompt-key', retained: true };
    preset.extensions.vendor.api_key = 'held-extension-key';
    fs.writeFileSync(file, JSON.stringify(preset));
    const settings = readSettings(f.directories);
    Object.assign(settings.oai_settings, {
        temp_openai: 0.73, openai_api_key: 'held-active-key',
        prompts: structuredClone(preset.prompts), prompt_order: structuredClone(preset.prompt_order),
        extensions: structuredClone(preset.extensions),
    });
    writeSettings(f.directories, settings);
    return { ...f, name, file, preset, initialSettings: settings };
}

const sourceCharacter = {
    version: '2.0', creator: 'author', creator_notes: 'notes', description: 'before',
    first_messages: ['first', 'alternate'], worldbook: null,
    extensions: { future_extension: { keep: ['opaque'] }, tavern_helper: { scripts: [], variables: {} } },
};

const sourceWorldbookEntry = {
    uid: 5, name: 'greeting', enabled: true, strategy: { type: 'selective', keys: ['hello'], keys_secondary: { logic: 'and_any', keys: [] }, scan_depth: 'same_as_global' },
    position: { type: 'at_depth', role: 'system', depth: 4, order: 100 }, content: 'Welcome', probability: 100,
    extra: { future_entry_field: { preserve: true } },
};

describe('native Tavern Helper resource adapters', () => {
    test('sparse Lorebook settings expose World Info defaults without materializing unchanged controls', () => {
        const f = fixture(), settings = readSettings(f.directories);
        delete settings.world_info_settings.world_info_depth;
        writeSettings(f.directories, settings);
        const file = path.join(f.directories.root, 'settings.json'), bytes = fs.readFileSync(file);
        const defaults = { scan_depth: 2, include_names: true, insertion_strategy: 'character_first' };
        expect(f.api.getLorebookSettings()).toMatchObject(defaults);
        f.api.setLorebookSettings(defaults);
        expect(fs.readFileSync(file)).toEqual(bytes);
        f.api.setLorebookSettings({ include_names: false, scan_depth: 0, insertion_strategy: 'evenly' });
        expect(f.api.getLorebookSettings()).toMatchObject({ include_names: false, scan_depth: 0, insertion_strategy: 'evenly' });
    });

    test('Lorebook activation and recursion limits clear each other in source control order', () => {
        const f = fixture();
        f.api.setLorebookSettings({ max_recursion_steps: 4, min_activations: 3 });
        expect(f.api.getLorebookSettings()).toMatchObject({ min_activations: 0, max_recursion_steps: 4 });
        f.api.setLorebookSettings({ min_activations: 2, max_recursion_steps: 5 });
        expect(f.api.getLorebookSettings()).toMatchObject({ min_activations: 2, max_recursion_steps: 0 });
        f.api.setLorebookSettings({ max_recursion_steps: 6 });
        expect(f.api.getLorebookSettings()).toMatchObject({ min_activations: 0, max_recursion_steps: 6 });
        expect(() => f.api.setLorebookSettings({ min_activations: 1, max_recursion_steps: -1 })).toThrow();
        expect(f.api.getLorebookSettings()).toMatchObject({ min_activations: 0, max_recursion_steps: 6 });
    });

    test('Lorebook settings reject a stale edit if a patch getter publishes a newer revision', () => {
        const f = fixture();
        expect(() => f.api.setLorebookSettings({ get scan_depth() {
            f.api.setLorebookSettings({ scan_depth: 8 });
            return 7;
        } })).toThrow();
        expect(f.api.getLorebookSettings().scan_depth).toBe(8);
    });

    test('missing or malformed global bindings cannot accidentally clear selected books', async () => {
        const f = fixture();
        await f.api.createWorldbook('Selected');
        await f.api.rebindGlobalWorldbooks(['Selected']);
        await expect(f.api.rebindGlobalWorldbooks()).rejects.toThrow(TypeError);
        expect(() => f.api.setLorebookSettings({ selected_global_lorebooks: null })).toThrow(TypeError);
        expect(f.api.getGlobalWorldbookNames()).toEqual(['Selected']);
    });

    test.each([
        ['empty', {}], ['unknown', { future: { ignored: true } }],
        ['undefined', { scan_depth: undefined, selected_global_lorebooks: undefined }],
        ['unchanged', api => _.omit(api.getLorebookSettings(), 'selected_global_lorebooks')],
    ])('source Lorebook settings %s patch does not publish settings', (_name, patch) => {
        const f = fixture(), file = path.join(f.directories.root, 'settings.json'), before = fs.readFileSync(file);
        expect(f.api.setLorebookSettings(typeof patch === 'function' ? patch(f.api) : patch)).toBeUndefined();
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('source Lorebook settings reads inherited and unknown getters once without persisting unrelated fields', () => {
        const f = fixture(), reads = { depth: 0, budget: 0, cap: 0, overflow: 0, future: 0 };
        const patch = Object.create(Object.defineProperty({}, 'scan_depth', { enumerable: true, get() { reads.depth++; return 7; } }));
        Object.defineProperties(patch, {
            context_percentage: { enumerable: true, get() { reads.budget++; return 26.5; } },
            budget_cap: { enumerable: true, get() { reads.cap++; return 512.5; } },
            overflow_alert: { enumerable: true, get() { reads.overflow++; return true; } },
        });
        Object.defineProperty(patch, 'future', { enumerable: true, get() { reads.future++; return 'ignored'; } });
        f.api.setLorebookSettings(patch);
        expect(reads).toEqual({ depth: 1, budget: 1, cap: 1, overflow: 1, future: 1 });
        expect(readSettings(f.directories)).toMatchObject({ world_info_settings: { world_info_depth: 7, world_info_budget: 26.5, world_info_budget_cap: 512.5, world_info_overflow_alert: true }, future_setting: { retained: true } });
        expect(readSettings(f.directories).world_info_settings.future).toBeUndefined();
    });

    test.each(['scan_depth', 'context_percentage', 'budget_cap', 'overflow_alert', 'future'])('source Lorebook settings owner loss inside %s getter cannot publish or silently return', field => {
        const f = fixture(), file = path.join(f.directories.root, 'settings.json'), before = fs.readFileSync(file);
        const patch = Object.defineProperty({}, field, { enumerable: true, get() { f.loseOwner(); return 4; } });
        expect(() => f.api.setLorebookSettings(patch)).toThrow('owner lost');
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each([undefined, null])('source Lorebook settings invalid empty argument %j rejects without writes', patch => {
        const f = fixture(), file = path.join(f.directories.root, 'settings.json'), before = fs.readFileSync(file);
        expect(() => f.api.setLorebookSettings(patch)).toThrow(TypeError);
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each([
        ...['context_percentage', 'budget_cap'].flatMap(field => [-1, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, -Infinity, '25', null, true].map(value => ({ [field]: value }))),
        { overflow_alert: 1 }, { overflow_alert: null }, { overflow_alert: 'true' }, { scan_depth: -1 }, { recursive: null }, { selected_global_lorebooks: ['Missing'] },
    ])('source Lorebook settings invalid edit %j is atomic', patch => {
        const f = fixture(), file = path.join(f.directories.root, 'settings.json'), before = fs.readFileSync(file);
        expect(() => f.api.setLorebookSettings({ scan_depth: 8, context_percentage: 30.5, budget_cap: 600.5, overflow_alert: true, ...patch })).toThrow();
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('source Lorebook settings writes and global rebind retain duplicate character bindings, opaque and provider values', async () => {
        const f = fixture();
        await f.api.createWorldbook('Bound', []);
        const settings = readSettings(f.directories), rows = [{ name: 'alice', extraBooks: ['Bound'], opaque: 1 }, { name: 'alice', extraBooks: [], opaque: 2 }];
        settings.world_info_settings.world_info_include_names = false;
        settings.world_info_settings.world_info.charLore = rows;
        settings.world_info_settings.world_info_overflow_alert = true;
        writeSettings(f.directories, settings);
        f.api.setLorebookSettings({ scan_depth: 9, include_names: true, context_percentage: 26.5, budget_cap: 512.5, overflow_alert: false, future: 'ignored' });
        await f.api.rebindGlobalWorldbooks(['Bound']);
        expect(readSettings(f.directories)).toEqual({ ...settings, world_info_settings: { ...settings.world_info_settings, world_info_depth: 9, world_info_include_names: true, world_info_budget: 26.5, world_info_budget_cap: 512.5, world_info_overflow_alert: false, world_info: { ...settings.world_info_settings.world_info, globalSelect: ['Bound'] } } });
        expect(f.api.getLorebookSettings()).toMatchObject({ scan_depth: 9, include_names: true, context_percentage: 26.5, budget_cap: 512.5, overflow_alert: false, selected_global_lorebooks: ['Bound'] });
    });

    test.each([0, 26.5, Number.MAX_SAFE_INTEGER])('source Lorebook settings preserves exact budget bounds %s', value => {
        const f = fixture(), before = readSettings(f.directories);
        f.api.setLorebookSettings({ context_percentage: value, budget_cap: value, overflow_alert: true });
        expect(f.api.getLorebookSettings()).toMatchObject({ context_percentage: value, budget_cap: value, overflow_alert: true });
        expect(readSettings(f.directories)).toEqual({ ...before, world_info_settings: { ...before.world_info_settings, world_info_budget: value, world_info_budget_cap: value, world_info_overflow_alert: true } });
    });

    test('source Lorebook settings actual saved script persists exact budget edits across later scalar writes', async () => {
        const f = fixture(), settings = readSettings(f.directories);
        settings.world_info_settings.world_info_include_names = false;
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'source-lorebook-settings', name: 'Source Lorebook settings', enabled: true, data: {},
            content: `eventOn('source-lorebook-settings', () => {
                setLorebookSettings({ future: 'ignored', scan_depth: undefined });
                setLorebookSettings({ scan_depth: 4, context_percentage: 25, budget_cap: 0 });
                setLorebookSettings({ scan_depth: 6, recursive: true, context_percentage: 26.5, budget_cap: Number.MAX_SAFE_INTEGER, overflow_alert: true, future: 'ignored' });
                setLorebookSettings({ include_names: true });
                const value = getLorebookSettings();
                replaceVariables({ depth: value.scan_depth, recursive: value.recursive, budget: value.context_percentage, cap: value.budget_cap, overflow: value.overflow_alert }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('source-lorebook-settings');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            const saved = readSettings(f.directories);
            expect(saved.extension_settings.tavern_helper.script.scripts[0].data).toEqual({ depth: 6, recursive: true, budget: 26.5, cap: Number.MAX_SAFE_INTEGER, overflow: true });
            expect(saved.world_info_settings).toEqual({ ...settings.world_info_settings, world_info_depth: 6, world_info_recursive: true, world_info_include_names: true, world_info_budget: 26.5, world_info_budget_cap: Number.MAX_SAFE_INTEGER, world_info_overflow_alert: true });
        } finally { await runtime.stop(); }
    });

    test('source enabled button catalog omits empty, hidden and disabled button sets and follows live replacements', async () => {
        const f = fixture(), settings = readSettings(f.directories);
        const makeScript = (id, buttons, enabled = true) => ({ type: 'script', id, name: id, enabled: true, data: {}, button: { enabled, buttons }, content: '' });
        const visible = makeScript('visible-buttons', [{ name: 'Second', visible: true }, { name: 'Hidden', visible: false }, { name: 'First', visible: true }]);
        const hidden = makeScript('hidden-buttons', [{ name: 'Later', visible: false }]);
        hidden.content = `eventOn('reveal-buttons', () => TavernHelper._bind._replaceScriptButtons([{ name: 'Later', visible: true }]));
            eventOn('hide-buttons', () => TavernHelper._bind._replaceScriptButtons([{ name: 'Later', visible: false }]));`;
        const probe = makeScript('button-probe', []);
        probe.content = `eventOn('inspect-buttons', () => {
            const catalog = getAllEnabledScriptButtons();
            replaceVariables({ catalog }, { type: 'script' });
            if (catalog['visible-buttons']) { catalog['visible-buttons'][0].button_name = 'Local only'; catalog['visible-buttons'].push({ button_name: 'Injected', button_id: 'Injected' }); }
        });`;
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [visible, hidden, makeScript('empty-buttons', []), makeScript('disabled-buttons', [{ name: 'Off', visible: true }], false), probe] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        const readCatalog = () => readSettings(f.directories).extension_settings.tavern_helper.script.scripts.find(script => script.id === 'button-probe').data.catalog;
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('inspect-buttons');
            const initial = readCatalog();
            expect(Object.keys(initial)).toEqual(['visible-buttons']);
            expect(initial['visible-buttons']).toEqual([
                { button_id: expect.stringMatching(/^visible-buttons_\d+$/), button_name: 'Second' },
                { button_id: expect.stringMatching(/^visible-buttons_\d+$/), button_name: 'First' },
            ]);
            await runtime.emit('reveal-buttons');
            await runtime.emit('inspect-buttons');
            expect(readCatalog()).toEqual({ ...initial, 'hidden-buttons': [{ button_id: expect.stringMatching(/^hidden-buttons_\d+$/), button_name: 'Later' }] });
            await runtime.emit('hide-buttons');
            await runtime.emit('inspect-buttons');
            expect(readCatalog()).toEqual(initial);
        } finally { await runtime.stop(); }
    });

    test.each([false, true])('dynamic buttons preserve current-script ownership, detached reads and async append semantics with legacy=%s', async legacy => {
        const f = fixture(), settings = readSettings(f.directories);
        const makeScript = (id, content) => ({ type: 'script', id, name: id, enabled: true, data: {}, button: { enabled: true, buttons: [{ name: 'Original', visible: true }] }, content });
        const current = makeScript('current-buttons', `eventOn('change-buttons', async () => {
            const bind = TavernHelper._bind;
            const replacement = [{ name: 'Changed', visible: true }, { name: 'Hidden', visible: false }];
            bind._replaceScriptButtons(${legacy ? "'other-buttons', " : ''}replacement);
            const detached = bind._getScriptButtons(); detached[0].name = 'Local only';
            const afterDetached = bind._getScriptButtons();
            const updated = await bind._updateScriptButtonsWith(async buttons => {
                await Promise.resolve();
                return buttons.map(button => ({ ...button, visible: false }));
            });
            const appended = bind._appendInexistentScriptButtons(${legacy ? "'other-buttons', " : ''}[
                { name: 'Changed', visible: true }, { name: 'New', visible: true }, { name: 'New', visible: true },
            ]);
            replaceVariables({ afterDetached, updated, appended, catalog: getAllEnabledScriptButtons() }, { type: 'script' });
        });`);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [current, makeScript('other-buttons', '')] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('change-buttons');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            const scripts = readSettings(f.directories).extension_settings.tavern_helper.script.scripts;
            const saved = scripts.find(script => script.id === 'current-buttons');
            const updated = [{ name: 'Changed', visible: false }, { name: 'Hidden', visible: false }];
            const appended = [...updated, { name: 'New', visible: true }, { name: 'New', visible: true }];
            expect(saved.data.afterDetached).toEqual([{ name: 'Changed', visible: true }, { name: 'Hidden', visible: false }]);
            expect(saved.data.updated).toEqual(updated);
            expect(saved.data.appended).toEqual(appended);
            expect(saved.button.buttons).toEqual(appended);
            expect(saved.data.catalog['current-buttons']).toEqual([
                { button_name: 'New', button_id: expect.stringMatching(/^current-buttons_\d+$/) },
                { button_name: 'New', button_id: expect.stringMatching(/^current-buttons_\d+$/) },
            ]);
            expect(saved.data.catalog['current-buttons'][0].button_id).toBe(saved.data.catalog['current-buttons'][1].button_id);
            expect(saved.data.catalog['other-buttons'].map(button => button.button_name)).toEqual(['Original']);
            expect(scripts.find(script => script.id === 'other-buttons').button.buttons).toEqual([{ name: 'Original', visible: true }]);
        } finally { await runtime.stop(); }
    });

    test.each([false, true])('raw worldbook import saves only source entries when replacing=%s', async replace => {
        const f = fixture(), name = 'Raw worldbook';
        if (replace) saveWorldBook(f.session, name, { expectedRevision: null, book: { entries: { 1: { content: 'Old entry' } }, previous_metadata: 'not merged' } });
        const entries = { 7: { uid: 7, content: '{{setglobalvar::never::yes}} literal entry', key: ['hello'], opaque_entry: { retained: true } } };
        const settingsFile = path.join(f.directories.root, 'settings.json'), settingsBefore = fs.readFileSync(settingsFile);
        expect(await f.api.importRawWorldbook(name, JSON.stringify({ entries, name: 'Not the filename', originalData: { ignored: true }, extensions: { unsafe: 'not imported' } }))).toBe(true);
        expect(getWorldBook(f.session, name).book).toEqual({ entries });
        expect(fs.readFileSync(settingsFile)).toEqual(settingsBefore);
        expect(fs.readdirSync(f.directories.worlds)).toEqual([`${name}.json`]);
    });

    test('raw worldbook import propagates notification failure after retaining the committed book', async () => {
        const f = fixture(), name = 'Committed before listener failure';
        const book = { entries: { 9: { uid: 9, content: 'already committed' } } };
        f.host.emit = jest.fn(async () => { throw new Error('listener failed'); });

        await expect(f.api.importRawWorldbook(name, JSON.stringify(book))).rejects.toThrow('listener failed');
        expect(getWorldBook(f.session, name).book).toEqual(book);
        expect(f.host.emit).toHaveBeenCalledTimes(1);
    });
    test('raw worldbook import emits only after saving and rejects owner loss during notification', async () => {
        const f = fixture(), name = 'Imported', book = { entries: { 7: { uid: 7, content: 'original' } } };
        f.host.emit = jest.fn(async (_event, [, data]) => {
            data.entries[7].content = 'listener';
            f.loseOwner();
        });
        expect(await f.api.importRawWorldbook(name, '{')).toBe(false);
        expect(f.host.emit).not.toHaveBeenCalled();
        await expect(f.api.importRawWorldbook(name, JSON.stringify(book))).rejects.toThrow('owner lost');
        f.restoreOwner();
        expect(f.host.emit).toHaveBeenCalledTimes(1);
        expect(getWorldBook(f.session, name).book).toEqual(book);
    });

    test.each([undefined, false, true])('worldbook probability round trips the source useProbability=%s switch', async useProbability => {
        const f = fixture(), name = 'Probability';
        const entry = { uid: 0, content: 'Always unless explicitly probabilistic', probability: 0, ...(useProbability === undefined ? {} : { useProbability }) };
        expect(await f.api.importRawWorldbook(name, JSON.stringify({ entries: { 0: entry } }))).toBe(true);
        const expected = useProbability ? 0 : 100;
        expect((await f.api.getWorldbook(name))[0].probability).toBe(expected);
        await f.api.updateWorldbookWith(name, entries => entries);
        expect((await f.api.getWorldbook(name))[0].probability).toBe(expected);
        expect(getWorldBook(f.session, name).book.entries[0]).toMatchObject({ probability: expected, useProbability: true });
    });

    test.each(['{', 'null', '{}', '{"entries":[]}', '{"entries":{"0":{"content":7}}}'])('raw worldbook import preserves an existing book for invalid input %s', async content => {
        const f = fixture(), name = 'Existing';
        saveWorldBook(f.session, name, { expectedRevision: null, book: { entries: { 1: { content: 'Keep me' } }, opaque: 'keep' } });
        const file = path.join(f.directories.worlds, `${name}.json`), before = fs.readFileSync(file);
        expect(await f.api.importRawWorldbook(name, content)).toBe(false);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(await f.api.importRawWorldbook('Unpublished', content)).toBe(false);
        expect(fs.existsSync(path.join(f.directories.worlds, 'Unpublished.json'))).toBe(false);
    });

    test.each(['document', 'utf8', 'entries', 'native-bytes'])('native raw Worldbook %s bound returns source false without publication', async kind => {
        const f = fixture();
        const content = kind === 'document' ? '{"entries":{}}' + ' '.repeat(4_194_304)
            : kind === 'utf8' ? JSON.stringify({ entries: {}, ignored: '界'.repeat(1_398_102) })
                : kind === 'entries' ? JSON.stringify({ entries: Object.fromEntries(Array.from({ length: 20001 }, (_, uid) => [uid, { content: '' }])) })
                    : '{"entries":{"0":{"content":"' + 'x'.repeat(4_193_304) + '","opaque":[' + Array(100).fill('1e20').join(',') + ']}}}';
        expect(await f.api.importRawWorldbook('Unpublished', content)).toBe(false);
        expect(fs.readdirSync(f.directories.worlds)).toEqual([]);
    });

    test('native raw import preserves source-incompatible opaque native fields and safe source failure continuation', async () => {
        const f = fixture(), entries = { '007': { uid: 'opaque', content: 'Raw', position: 'not-a-helper-position', vendorRaw: { retained: true } } };
        expect(await f.api.importRawWorldbook('../Unsafe', JSON.stringify({ entries }))).toBe(false);
        expect(await f.api.importRawWorldbook('Book', JSON.stringify({ entries, ignored: true }))).toBe(true);
        expect(getWorldBook(f.session, 'Book').book).toEqual({ entries });
        expect(await f.api.importRawWorldbook('Book', '{')).toBe(false);
        expect(getWorldBook(f.session, 'Book').book).toEqual({ entries });
        expect(await f.api.importRawWorldbook('Book', JSON.stringify({ entries: {}, ignored: true }))).toBe(true);
        expect(getWorldBook(f.session, 'Book').book).toEqual({ entries: {} });
    });

    test('raw worldbook import does not overwrite corrupt storage or publish after owner loss', async () => {
        const f = fixture(), file = path.join(f.directories.worlds, 'Corrupt.json'), corrupt = '{not JSON';
        fs.writeFileSync(file, corrupt);
        const content = JSON.stringify({ entries: { 0: { content: 'New' } } });
        expect(await f.api.importRawWorldbook('Corrupt', content)).toBe(false);
        expect(fs.readFileSync(file, 'utf8')).toBe(corrupt);
        f.loseOwner();
        await expect(f.api.importRawWorldbook('Unpublished', content)).rejects.toThrow('owner lost');
        expect(fs.readdirSync(f.directories.worlds)).toEqual(['Corrupt.json']);
    });

    test('runs entries-only raw worldbook import through the actual native Helper script realm', async () => {
        const f = fixture(), settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'raw-worldbook-import', name: 'Raw worldbook import', enabled: true, data: {},
            content: `eventOn('raw-worldbook-import', async () => {
                const imported = await importRawWorldbook('VM book', JSON.stringify({ entries: { 4: { uid: 4, content: 'Literal content', opaque: true } }, ignored: 'source drops this' }));
                insertOrAssignVariables({ imported }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('raw-worldbook-import');
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ imported: true });
            expect(getWorldBook(f.session, 'VM book').book).toEqual({ entries: { 4: { uid: 4, content: 'Literal content', opaque: true } } });
        } finally { await runtime.stop(); }
    });

    test('creates Persona defaults without inheriting a different Persona whose name equals the new avatar ID', async () => {
        const f = fixture();
        await f.api.createPersona('fresh.png', { avatar_id: 'existing.png', description: 'Old bio', title: 'Old title', position: 4, depth: 7, role: 2 });
        const oldDescriptor = readSettings(f.directories).power_user.persona_descriptions['existing.png'];
        expect(await f.api.createPersona('Fresh', { avatar_id: 'fresh.png' })).toBe(true);
        expect(f.api.getPersona('fresh.png')).toMatchObject({
            avatar_id: 'fresh.png', name: 'Fresh', description: '', title: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [], is_default: false,
        });
        expect(readSettings(f.directories).power_user.persona_descriptions['fresh.png']).toMatchObject({ description: '', title: '', position: 0, depth: 2, role: 0 });
        expect(readSettings(f.directories).power_user.persona_descriptions['existing.png']).toEqual(oldDescriptor);
    });

    test('creates a selected Persona from defaults instead of inheriting an orphan descriptor with the same avatar ID', async () => {
        const f = fixture(), settings = readSettings(f.directories);
        settings.user_avatar = 'reader.png';
        settings.power_user.persona_descriptions['reader.png'] = {
            description: 'Orphan bio', title: 'Orphan title', position: 4, depth: 7, role: 2,
            connections: [{ type: 'group', id: 'team' }], opaque_orphan: { keep: false },
        };
        writeSettings(f.directories, settings);
        expect(await f.api.createPersona('Reader', { avatar_id: 'reader.png' })).toBe(true);
        expect(f.api.getPersona('current')).toMatchObject({
            avatar_id: 'reader.png', name: 'Reader', description: '', title: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [],
        });
        const saved = readSettings(f.directories);
        expect(saved.power_user.persona_description_position).toBe(0);
        expect(saved.power_user.persona_descriptions['reader.png']).not.toHaveProperty('opaque_orphan');
        expect(saved.future_setting).toEqual(settings.future_setting);
    });

    test('returns false for ambiguous Persona deletion while rejecting ambiguous reads and updates without writes', async () => {
        const f = fixture();
        await f.api.createPersona('Reader', { avatar_id: 'reader.png' });
        await f.api.createPersona('Writer', { avatar_id: 'writer.png' });
        await f.api.replacePersona('writer.png', { name: 'reader' });
        const settings = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        const avatars = ['reader.png', 'writer.png'].map(id => fs.readFileSync(path.join(f.directories.avatars, id)));
        expect(await f.api.deletePersona('Reader')).toBe(false);
        expect(() => f.api.getPersona('Reader')).toThrow(/ambiguous/);
        await expect(f.api.replacePersona('Reader', { description: 'Must not write' })).rejects.toThrow(/ambiguous/);
        let invoked = false;
        await expect(f.api.updatePersonaWith('Reader', value => { invoked = true; return value; })).rejects.toThrow(/ambiguous/);
        expect(invoked).toBe(false);
        await expect(f.api.createOrReplacePersona('Reader', { avatar_id: 'third.png' })).rejects.toThrow(/ambiguous/);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settings);
        expect(fs.existsSync(path.join(f.directories.avatars, 'third.png'))).toBe(false);
        expect(['reader.png', 'writer.png'].map(id => fs.readFileSync(path.join(f.directories.avatars, id)))).toEqual(avatars);
    });

    test('reads source Persona descriptors without native UI coercion or replacing explicit nulls', async () => {
        const f = fixture(), settings = readSettings(f.directories);
        settings.power_user.personas = { 'raw.png': 17, 'empty.png': 'Empty' };
        const descriptor = { title: null, description: 42, position: 1, depth: '7', role: '2', lorebook: false, connections: null };
        settings.power_user.persona_descriptions = { 'raw.png': descriptor, 'orphan.png': { title: 'Orphan', connections: [{ type: 'group', id: 'team', opaque: { keep: true } }] } };
        settings.user_avatar = 'orphan.png';
        settings.power_user.default_persona = 'raw.png';
        writeSettings(f.directories, settings);
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        const expected = { avatar_id: 'raw.png', avatar: 'raw.png', name: '17', ...descriptor, is_default: true };
        expect(f.api.getPersona('raw.png')).toEqual(expected);
        expect(f.api.getPersona('Empty')).toEqual({ avatar_id: 'empty.png', avatar: 'empty.png', name: 'Empty', title: '', description: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [], is_default: false });
        const current = f.api.getPersona('current');
        expect(current).toMatchObject({ avatar_id: 'orphan.png', name: '', title: 'Orphan', connections: [{ type: 'group', id: 'team', opaque: { keep: true } }] });
        current.connections[0].opaque.keep = false;
        expect(f.api.getPersona('current').connections[0].opaque.keep).toBe(true);
        await expect(f.api.updatePersonaWith('raw.png', value => {
            expect(value).toEqual(expected);
            throw new Error('inspect only');
        })).rejects.toThrow('inspect only');
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
    });

    test.each([17, 0, false, null, '  Reader  '])('reads the raw current Persona name %j while keeping string directory and Persona projections', name => {
        const f = fixture(), settings = readSettings(f.directories);
        settings.user_avatar = 'reader.png';
        settings.power_user.personas = { 'reader.png': name };
        writeSettings(f.directories, settings);
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        expect(f.api.getCurrentPersonaName()).toBe(name ?? null);
        expect(f.api.getPersonaNames()).toEqual([String(name)]);
        expect(f.api.getPersona('current').name).toBe(String(name ?? ''));
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
        expect(fs.readdirSync(f.directories.avatars)).toEqual([]);
        f.loseOwner();
        expect(() => f.api.getCurrentPersonaName()).toThrow('owner lost');
    });

    test('exposes uncoerced source Persona fields through a real saved Helper script', async () => {
        const f = fixture(), settings = readSettings(f.directories);
        settings.user_avatar = 'reader.png';
        settings.power_user.personas = { 'reader.png': 17 };
        settings.power_user.persona_descriptions = { 'reader.png': { title: null, description: 42, position: 1, depth: '7', role: '2', lorebook: false, connections: null } };
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'persona-source-read', name: 'Persona source read', enabled: true, info: '', data: {},
            button: { enabled: false, buttons: [] }, content: `eventOn('persona-source-read', () => {
                const value = getPersona('current');
                replaceVariables({ ...value, currentName: getCurrentPersonaName(), names: getPersonaNames() }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('persona-source-read');
            const saved = readSettings(f.directories);
            expect(saved.extension_settings.tavern_helper.script.scripts[0].data).toEqual({ avatar_id: 'reader.png', avatar: 'reader.png', name: '17', currentName: 17, names: ['17'], ...settings.power_user.persona_descriptions['reader.png'], is_default: false });
            expect(saved.power_user).toEqual(settings.power_user);
            expect(fs.readdirSync(f.directories.avatars)).toEqual([]);
        } finally { await runtime.stop(); }
    });

    test.each(['createCharacter', 'createOrReplaceCharacter'])('%s derives source case-sensitive filenames and first-occurrence display names', async method => {
        const f = fixture();
        for (const [input, id, name] of [
            ['New Person', 'New Person', 'New Person'], ['Lower.png', 'Lower', 'Lower'],
            ['Upper.PNG', 'Upper.PNG', 'Upper.PNG'], ['First.png.Last.png', 'First.png.Last', 'First.Last.png'],
        ]) {
            expect(await f.api[method](input, sourceCharacter)).toBe(true);
            const saved = await readCharacter(f.session, id);
            expect(saved.name).toBe(name);
            expect(saved.raw.name).toBe(name);
            expect(saved.avatar).toBe(`${id}.png`);
            expect((await f.api.getCharacter(`${id}.png`)).creator_notes).toBe('notes');
            expect(await f.api.createCharacter(input, { description: 'Must not replace' })).toBe(false);
            expect((await readCharacter(f.session, id)).data.description).toBe('before');
        }
    });
    test('createOrReplaceCharacter ignores replacement-only render options when creating a card', async () => {
        const f = fixture();
        await expect(f.api.createOrReplaceCharacter('Fresh', sourceCharacter, { render: 'invalid' })).resolves.toBe(true);
        expect((await f.api.getCharacter('Fresh')).description).toBe('before');
    });
    test.each([false, true])('reserved current create never publishes while existing=%s and missing upsert remains source true', async existing => {
        const f = fixture();
        if (existing) await f.api.createCharacter('alice', sourceCharacter);
        const cardFile = path.join(f.directories.characters, 'alice.png');
        const before = existing ? fs.readFileSync(cardFile) : null;
        const settings = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        expect(await f.api.createCharacter('current', { avatar: new Blob(['Invalid image must not be read']), description: 'Never created' })).toBe(false);
        if (existing) {
            expect(fs.readFileSync(cardFile)).toEqual(before);
            expect(await f.api.createOrReplaceCharacter('current', { description: 'Existing current replacement' })).toBe(false);
            expect((await f.api.getCharacter('current')).description).toBe('Existing current replacement');
        } else {
            expect(await f.api.createOrReplaceCharacter('current', { avatar: new Blob(['Invalid image must not be read']) })).toBe(true);
            expect(fs.readdirSync(f.directories.characters)).toEqual([]);
        }
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settings);
        f.loseOwner();
        await expect(f.api.createCharacter('current')).rejects.toThrow('owner lost');
        await expect(f.api.createOrReplaceCharacter('current')).rejects.toThrow('owner lost');
    });
    test('native character CRUD uses the first source name or full-avatar match for every mutation', async () => {
        const f = fixture();
        for (const [id, name] of [['aaa', 'ZED.PNG'], ['bbb', 'Shared'], ['ccc', 'Shared'], ['zed', 'Zed']]) {
            await saveCharacter(f.session, { characterId: id, card: { spec: 'chara_card_v2', data: { name, description: id } } });
        }
        for (const [name, avatar] of [['zed.png', 'aaa.png'], ['SHARED', 'bbb.png'], ['Zed', 'zed.png'], ['CCC.PNG', 'ccc.png']]) {
            expect((await f.api.getCharacter(name)).avatar).toBe(avatar);
        }
        await expect(f.api.getCharacter('ccc')).rejects.toThrow('does not exist');
        const untouched = ['ccc', 'zed'].map(id => [id, fs.readFileSync(path.join(f.directories.characters, `${id}.png`))]);
        expect(await f.api.createCharacter('shared', sourceCharacter)).toBe(false);
        await f.api.replaceCharacter('SHARED', { description: 'First shared replacement' });
        expect((await readCharacter(f.session, 'bbb')).data.description).toBe('First shared replacement');
        expect(await f.api.createOrReplaceCharacter('shared', { description: 'First shared upsert' })).toBe(false);
        expect((await readCharacter(f.session, 'bbb')).data.description).toBe('First shared upsert');
        await f.api.updateCharacterWith('zed.png', value => {
            expect(value.avatar).toBe('aaa.png');
            return { ...value, description: 'Name precedes avatar' };
        });
        expect((await readCharacter(f.session, 'aaa')).data.description).toBe('Name precedes avatar');
        for (const [id, bytes] of untouched) expect(fs.readFileSync(path.join(f.directories.characters, `${id}.png`))).toEqual(bytes);
        await expect(f.api.replaceCharacter('ccc', { description: 'Must not resolve a bare ID' })).rejects.toThrow('does not exist');
        const updater = jest.fn(value => value);
        await expect(f.api.updateCharacterWith('ccc', updater)).rejects.toThrow('does not exist');
        expect(updater).not.toHaveBeenCalled();
        expect(await f.api.deleteCharacter('ccc', { delete_chats: false })).toBe(false);
        expect(await f.api.deleteCharacter('shared', { delete_chats: false })).toBe(true);
        expect(fs.existsSync(path.join(f.directories.characters, 'bbb.png'))).toBe(false);
        expect((await f.api.getCharacter('shared')).avatar).toBe('ccc.png');
        expect(await f.api.deleteCharacter('shared', { delete_chats: false })).toBe(true);
        expect(await f.api.deleteCharacter('shared', { delete_chats: false })).toBe(false);
    });
    test('current character ID is synchronous and follows source missing, group and owner boundaries', async () => {
        const f = fixture();
        expect(f.api.getCurrentCharacterId()).toBeNull();
        await f.api.createCharacter('alice', sourceCharacter);
        expect(f.api.getCurrentCharacterId()).toBe('alice.png');
        expect(await f.api.deleteCharacter('current', { delete_chats: false })).toBe(true);
        expect(f.api.getCurrentCharacterId()).toBeNull();
        f.select({ groupId: 'group', chatId: 'group-chat' });
        expect(f.api.getCurrentCharacterId()).toBeNull();
        expect(f.api.getCurrentCharacterName()).toBeNull();
        f.loseOwner();
        expect(() => f.api.getCurrentCharacterId()).toThrow('owner lost');
        expect(() => f.api.getCurrentCharacterName()).toThrow('owner lost');
    });
    test.each(['top', 'empty', 'null', 'missing'])('projects source character alias precedence for %s fields without changing the card', async mode => {
        const f = fixture();
        const nested = { description: 'Nested description', first_mes: 'Nested greeting', creator_notes: 'Nested notes' };
        const aliases = mode === 'missing' ? {} : Object.fromEntries(['description', 'first_mes', 'creatorcomment'].map(key => [key, mode === 'null' ? null : mode === 'empty' ? '' : `Top ${key}`]));
        await saveCharacter(f.session, { characterId: 'alice', card: {
            spec: 'chara_card_v2', spec_version: '2.0', ...aliases, creator_notes: 'Not the source notes alias',
            data: { name: 'Alice', ...nested, character_version: 0, creator: false, alternate_greetings: ['Alternate', null, { opaque: ['kept'] }], extensions: {} },
        } });
        const file = path.join(f.directories.characters, 'alice.png'), before = fs.readFileSync(file);
        const expected = {
            avatar: 'alice.png', version: 0, creator: false, worldbook: null, extensions: {},
            creator_notes: aliases.creatorcomment ?? nested.creator_notes,
            description: aliases.description ?? nested.description,
            first_messages: [aliases.first_mes ?? nested.first_mes, 'Alternate', null, { opaque: ['kept'] }],
        };
        expect(await f.api.getCharacter('current')).toEqual(expected);
        await expect(f.api.updateCharacterWith('current', value => {
            expect(value).toEqual(expected);
            value.first_messages[3].opaque.push('local mutation');
            throw new Error('Inspect character only');
        })).rejects.toThrow('Inspect character only');
        expect(await f.api.getCharacter('current')).toEqual(expected);
        expect(fs.readFileSync(file)).toEqual(before);
        await f.api.replaceCharacter('current', { creator_notes: 'Saved notes', description: 'Saved description', first_messages: ['Saved first', 'Saved alternate'] });
        expect(await f.api.getCharacter('current')).toMatchObject({ creator_notes: 'Saved notes', description: 'Saved description', first_messages: ['Saved first', 'Saved alternate'] });
        const saved = await readCharacter(f.session, 'alice');
        expect(saved.raw.data).toMatchObject({ creator_notes: 'Saved notes', description: 'Saved description', first_mes: 'Saved first' });
        for (const key of Object.keys(aliases)) expect(saved.raw[key]).toBe(key === 'creatorcomment' ? 'Saved notes' : key === 'first_mes' ? 'Saved first' : 'Saved description');
    });
    test('reads source character notes through a real saved Helper script', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', sourceCharacter);
        const file = path.join(f.directories.characters, 'alice.png'), before = fs.readFileSync(file);
        const settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'character-source-read', name: 'Character source read', enabled: true, info: '', data: {},
            button: { enabled: false, buttons: [] }, content: `eventOn('character-source-read', async () => {
                const value = await getCharacter('alice.png');
                const created = await createCharacter('current'), upserted = await createOrReplaceCharacter('current');
                replaceVariables({ ...value, created, upserted, currentId: getCurrentCharacterId() }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('character-source-read');
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toMatchObject({ creator_notes: 'notes', description: 'before', first_messages: ['first', 'alternate'], created: false, upserted: true, currentId: null });
            expect(fs.readFileSync(file)).toEqual(before);
        } finally { await runtime.stop(); }
    });
    test.each(['v1', 'v3'].flatMap(schema => [
        ['omitted', {}, 'Nested description', 'Nested first', ['Alternate'], '1', 'Author', 'Nested notes'],
        ['null', { description: null, first_messages: null, version: null, creator: null, creator_notes: null }, 'Nested description', 'Nested first', ['Alternate'], '1', 'Author', 'Nested notes'],
        ['empty greetings', { first_messages: [] }, 'Nested description', 'Nested first', [], '1', 'Author', 'Nested notes'],
        ['null first', { first_messages: [null, 'Changed alternate'] }, 'Nested description', 'Nested first', ['Changed alternate'], '1', 'Author', 'Nested notes'],
        ['empty text', { description: '', first_messages: [''], version: '', creator: '', creator_notes: '' }, '', '', [], '', '', ''],
    ].map(row => [schema, ...row])))('source character patch preserves %s storage and applies %s payload fallback', async (schema, _label, patch, description, first, alternatives, version, creator, notes) => {
        const f = fixture(), data = { name: 'Alice', description: 'Nested description', first_mes: 'Nested first', alternate_greetings: ['Alternate'], character_version: '1', creator: 'Author', creator_notes: 'Nested notes', extensions: { opaque: { retained: true } }, personality: 'Personality' };
        const card = schema === 'v1' ? { ...data, vendor: { keep: [1] } } : { spec: 'chara_card_v3', spec_version: '3.0', name: 'Alice', description: 'Top description', first_mes: 'Top first', creatorcomment: 'Top notes', vendor: { keep: [1] }, data };
        await saveCharacter(f.session, { characterId: 'alice', card });
        await f.api.replaceCharacter('current', patch);
        const saved = await readCharacter(f.session, 'alice'), fields = schema === 'v1' ? saved.raw : saved.raw.data;
        expect(fields).toMatchObject({ description, first_mes: first, alternate_greetings: alternatives, character_version: version, creator, creator_notes: notes, personality: 'Personality', extensions: { opaque: { retained: true } } });
        expect(saved.raw.vendor).toEqual({ keep: [1] });
        expect(await f.api.getCharacter('current')).toMatchObject({ description, first_messages: [first, ...alternatives], version, creator, creator_notes: notes });
        if (schema === 'v1') expect(saved.raw.data).toBeUndefined();
        else expect(saved.raw).toMatchObject({ spec: 'chara_card_v3', spec_version: '3.0', description, first_mes: first, creatorcomment: notes });
    });

    test('source character patch fallback runs through a real saved Helper script without promoting V1', async () => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: 'Retained description', first_mes: 'Retained first', alternate_greetings: ['Removed alternate'], character_version: '1' } });
        const settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'character-patch-source', name: 'Character patch source', enabled: true, info: '', data: {},
            button: { enabled: false, buttons: [] }, content: `eventOn('character-patch-source', async () => {
                await replaceCharacter('alice.png', { description: null, version: null, first_messages: [] });
                const value = await getCharacter('alice.png');
                replaceVariables({ description: value.description, version: value.version, first_messages: value.first_messages }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('character-patch-source');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ description: 'Retained description', version: '1', first_messages: ['Retained first'] });
            expect((await readCharacter(f.session, 'alice')).raw.data).toBeUndefined();
        } finally { await runtime.stop(); }
    });

    test.each(['sync', 'async', 'callable thenable'].flatMap(mode => [undefined, null].map(value => [mode, value])))('source character updater %s rejects %j instead of publishing an empty patch', async (mode, value) => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: 'Retained', first_mes: 'Greeting', alternate_greetings: ['Alternative'] } });
        const file = path.join(f.directories.characters, 'alice.png'), bytes = fs.readFileSync(file), settings = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        let calls = 0;
        const updater = input => {
            calls++; input.description = 'Local mutation only';
            if (mode === 'async') return Promise.resolve(value);
            if (mode === 'callable thenable') return Object.assign(() => {}, { then(resolve) { resolve(value); } });
            return value;
        };
        await expect(f.api.updateCharacterWith('current', updater)).rejects.toThrow(TypeError);
        expect(calls).toBe(1);
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settings);
    });

    test.each(['sync', 'async', 'callable thenable'])('source character updater %s returns its exact patch while persisting source fallbacks', async mode => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: 'Before', first_mes: 'Retained first', alternate_greetings: ['Removed'], creator_notes: 'Retained notes' } });
        const patch = { description: 'Saved', creator_notes: null, first_messages: [] };
        const result = await f.api.updateCharacterWith('current', () => mode === 'async' ? Promise.resolve(patch) : mode === 'sync' ? patch : Object.assign(() => {}, { then(resolve) { resolve(patch); } }));
        expect(result).toBe(patch);
        expect(patch).toEqual({ description: 'Saved', creator_notes: null, first_messages: [] });
        expect(await f.api.getCharacter('current')).toMatchObject({ description: 'Saved', creator_notes: 'Retained notes', first_messages: ['Retained first'] });
        expect((await readCharacter(f.session, 'alice')).raw.data).toBeUndefined();
    });

    test('source character updater empty-return failures are catchable through a real saved Helper script', async () => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: 'Retained', first_mes: 'Greeting' } });
        const file = path.join(f.directories.characters, 'alice.png'), bytes = fs.readFileSync(file), settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'character-updater-source', name: 'Character updater source', enabled: true, info: '', data: {},
            button: { enabled: false, buttons: [] }, content: `eventOn('character-updater-source', async () => {
                const caught = [];
                for (const mode of ['sync', 'async', 'thenable']) for (const value of [undefined, null]) {
                    try {
                        await updateCharacterWith('alice.png', input => {
                            input.description = 'Must not persist';
                            return mode === 'async' ? Promise.resolve(value) : mode === 'sync' ? value : Object.assign(() => {}, { then(resolve) { resolve(value); } });
                        });
                        caught.push(false);
                    } catch (error) { caught.push(error.name === 'TypeError'); }
                }
                replaceVariables({ caught, description: (await getCharacter('alice.png')).description }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('character-updater-source');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ caught: [true, true, true, true, true, true], description: 'Retained' });
            expect(fs.readFileSync(file)).toEqual(bytes);
        } finally { await runtime.stop(); }
    });

    test('maps and persists character and persona resource contracts', async () => {
        const f = fixture();
        expect(await f.api.createCharacter('alice', sourceCharacter)).toBe(true);
        const character = await f.api.getCharacter('alice');
        expect(character).toMatchObject({ avatar: 'alice.png', description: 'before', first_messages: ['first', 'alternate'] });
        expect(character.creator_notes).toBe('notes');
        expect(character.extensions.future_extension).toEqual({ keep: ['opaque'] });
        expect(await f.api.getCurrentCharacterId()).toBe('alice.png');
        expect(f.api.getCurrentCharacterName()).toBe('alice');
        expect(f.api.getCharacterNames()).toEqual(['alice']);
        expect(f.api.getCharacterIds()).toEqual(['alice.png']);
        const characterFile = path.join(f.directories.characters, 'alice.png'), beforeInvalidTarget = fs.readFileSync(characterFile);
        for (const target of ['', null, undefined]) await expect(f.api.replaceCharacter(target, { description: 'Must not redirect to current' })).rejects.toThrow();
        expect(fs.readFileSync(characterFile)).toEqual(beforeInvalidTarget);

        const changed = await f.api.updateCharacterWith('current', value => ({ ...value, description: 'after' }));
        expect(changed.description).toBe('after');
        expect((await f.api.getCharacter('alice')).extensions.future_extension).toEqual({ keep: ['opaque'] });

        expect(await f.api.createPersona('Reader', { avatar_id: 'reader.png', description: 'Persona bio', position: 0 })).toBe(true);
        expect(f.api.getPersona('reader.png')).toMatchObject({ name: 'Reader', avatar_id: 'reader.png', description: 'Persona bio' });
        const avatar = await readPersonaAvatar(f.session, 'reader.png');
        expect(avatar.bytes).toEqual(fs.readFileSync(path.join(process.cwd(), 'default/content/companion-user.png')));
        await f.api.updatePersonaWith('reader.png', value => ({ ...value, title: 'Updated title' }));
        expect(f.api.getPersona('reader.png').title).toBe('Updated title');
        expect(f.api.getCurrentPersonaName()).toBeNull();
    });
    test.each(['current', 'alice', 'alice.png'])('native character deletion of %s with explicit false preserves every chat byte', async name => {
        const f = fixture();
        await f.api.createCharacter('alice', sourceCharacter);
        createChat(f.session, 'alice', 'main', 'Keep greeting', 'Alice');
        createChat(f.session, 'alice', 'other', 'Keep other greeting', 'Alice');
        const chatDirectory = path.join(f.directories.chats, 'alice');
        const chats = fs.readdirSync(chatDirectory).map(file => [file, fs.readFileSync(path.join(chatDirectory, file))]);
        const settings = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        expect(await f.api.deleteCharacter(name, { delete_chats: false })).toBe(true);
        expect(fs.existsSync(path.join(f.directories.characters, 'alice.png'))).toBe(false);
        expect(fs.readdirSync(chatDirectory).map(file => [file, fs.readFileSync(path.join(chatDirectory, file))])).toEqual(chats);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settings);
        expect(await f.api.deleteCharacter(name, { delete_chats: false })).toBe(false);
    });
    test('native character deletion requires explicit true before removing chats', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', sourceCharacter);
        createChat(f.session, 'alice', 'main', 'Keep until authorized', 'Alice');
        const file = path.join(f.directories.characters, 'alice.png'), before = fs.readFileSync(file);
        const chatDirectory = path.join(f.directories.chats, 'alice'), chat = fs.readFileSync(path.join(chatDirectory, 'main.jsonl'));
        await expect(f.api.deleteCharacter('current')).rejects.toHaveProperty('code', 'conflict');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(path.join(chatDirectory, 'main.jsonl'))).toEqual(chat);
        expect(await f.api.deleteCharacter('current', { delete_chats: true })).toBe(true);
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.existsSync(chatDirectory)).toBe(false);
    });
    test.each([null, 0, 1, 'true', 'false', {}, []])('native character deletion rejects non-boolean chat permission %j without effects', async value => {
        const f = fixture();
        await f.api.createCharacter('alice', sourceCharacter);
        createChat(f.session, 'alice', 'main', 'Keep greeting', 'Alice');
        const file = path.join(f.directories.characters, 'alice.png'), before = fs.readFileSync(file);
        const chatFile = path.join(f.directories.chats, 'alice', 'main.jsonl'), chat = fs.readFileSync(chatFile);
        await expect(f.api.deleteCharacter('current', { delete_chats: value })).rejects.toHaveProperty('code', 'validation');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(chatFile)).toEqual(chat);
    });
    test.each([[false, true], [true, false], [undefined, true]])('native character deletion captures chat permission %s before asynchronous lookup, ignoring later %s', async (admitted, later) => {
        const f = fixture();
        await f.api.createCharacter('alice', sourceCharacter);
        createChat(f.session, 'alice', 'main', 'Keep unless admitted', 'Alice');
        const file = path.join(f.directories.characters, 'alice.png'), before = fs.readFileSync(file);
        const chatFile = path.join(f.directories.chats, 'alice', 'main.jsonl'), chat = fs.readFileSync(chatFile);
        const options = { delete_chats: admitted }, pending = f.api.deleteCharacter('current', options);
        options.delete_chats = later;
        if (admitted === undefined) {
            await expect(pending).rejects.toHaveProperty('code', 'conflict');
            expect(fs.readFileSync(file)).toEqual(before);
        } else {
            expect(await pending).toBe(true);
            expect(fs.existsSync(file)).toBe(false);
        }
        if (admitted === true) expect(fs.existsSync(chatFile)).toBe(false);
        else expect(fs.readFileSync(chatFile)).toEqual(chat);
    });
    test.each(['owner', 'selection', 'revision', 'admission'])('native character deletion fences %s after inspecting the card', async mode => {
        const f = fixture();
        const original = await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: 'Before' } });
        createChat(f.session, 'alice', 'main', 'Keep greeting', 'Alice');
        const file = path.join(f.directories.characters, 'alice.png'), before = fs.readFileSync(file);
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: 'Newer' }, create: false, expectedRevision: original.revision });
        const newer = fs.readFileSync(file); fs.writeFileSync(file, before);
        const chatFile = path.join(f.directories.chats, 'alice', 'main.jsonl'), chat = fs.readFileSync(chatFile);
        const read = fs.readFileSync;
        let scheduled = false;
        const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
            const value = read(target, ...args);
            if (!scheduled && path.resolve(String(target)) === path.resolve(file)) {
                scheduled = true;
                queueMicrotask(() => {
                    if (mode === 'owner') f.loseOwner();
                    if (mode === 'selection') f.select({ characterId: 'other', chatId: 'main' });
                    if (mode === 'revision') fs.writeFileSync(file, newer);
                    if (mode === 'admission') createGeneration({ handle: f.session.handle, directories: f.directories, characterId: 'alice', chatId: 'main', clientRequestId: 'fence-character-delete', type: 'normal' });
                });
            }
            return value;
        });
        try {
            await expect(f.api.deleteCharacter('current', { delete_chats: true })).rejects.toHaveProperty('message', expect.stringMatching(mode === 'owner' ? /owner lost/ : mode === 'selection' ? /selection changed/ : mode === 'revision' ? /changed/ : /generation/i));
        } finally { spy.mockRestore(); }
        expect(scheduled).toBe(true);
        expect(fs.readFileSync(file)).toEqual(mode === 'revision' ? newer : before);
        expect(fs.readFileSync(chatFile)).toEqual(chat);
    });
    test.each([false, true])('native character deletion reports unknown when card unlink fails after delete_chats=%s', async deleteChats => {
        const f = fixture();
        await f.api.createCharacter('alice', sourceCharacter);
        createChat(f.session, 'alice', 'main', 'May already be deleted', 'Alice');
        const file = path.join(f.directories.characters, 'alice.png'), before = fs.readFileSync(file);
        const chatFile = path.join(f.directories.chats, 'alice', 'main.jsonl'), chat = fs.readFileSync(chatFile);
        const unlink = fs.unlinkSync;
        const spy = jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
            if (path.resolve(String(target)) === path.resolve(file)) throw new Error('Injected card unlink failure');
            return unlink(target);
        });
        try {
            await expect(f.api.deleteCharacter('current', { delete_chats: deleteChats }).catch(error => ({ code: error.code, status: error.status }))).resolves.toEqual({ code: 'unknown', status: 500 });
        }
        finally { spy.mockRestore(); }
        expect(fs.readFileSync(file)).toEqual(before);
        if (deleteChats) expect(fs.existsSync(chatFile)).toBe(false);
        else expect(fs.readFileSync(chatFile)).toEqual(chat);
    });
    test('native character deletion with retained chats runs through a real saved Helper script', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', sourceCharacter);
        createChat(f.session, 'alice', 'main', 'Keep greeting', 'Alice');
        const chatFile = path.join(f.directories.chats, 'alice', 'main.jsonl'), chat = fs.readFileSync(chatFile);
        const settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'delete-keep-chats', name: 'Delete but keep chats', enabled: true, info: '', data: {},
            button: { enabled: false, buttons: [] }, content: `eventOn('delete-keep-chats', async () => {
                const removed = await deleteCharacter('alice.png', { delete_chats: false });
                replaceVariables({ removed, ids: getCharacterIds() }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('delete-keep-chats');
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ removed: true, ids: [] });
            expect(fs.existsSync(path.join(f.directories.characters, 'alice.png'))).toBe(false);
            expect(fs.readFileSync(chatFile)).toEqual(chat);
        } finally { await runtime.stop(); }
    });
    test.each(['replaceCharacter', 'updateCharacterWith', 'createOrReplaceCharacter'])('%s replaces supplied extension objects without retaining removed nested keys', async method => {
        const f = fixture();
        await f.api.createCharacter('alice', {
            ...sourceCharacter,
            extensions: { ...sourceCharacter.extensions, future_extension: { keep: 1, removed: 2, nested: { old: true } }, untouched: { opaque: ['kept'] }, fav: true },
        });
        const patch = { extensions: { future_extension: { keep: 3, nested: { added: true } } } };
        await f.api[method]('alice', method === 'updateCharacterWith' ? value => ({ ...value, ...patch }) : patch);
        expect((await f.api.getCharacter('alice')).extensions.future_extension).toEqual(patch.extensions.future_extension);
        const saved = await readCharacter(f.session, 'alice');
        expect(saved.raw.data.extensions).toMatchObject({ future_extension: patch.extensions.future_extension, untouched: { opaque: ['kept'] }, fav: true });
        expect(saved.raw.data.extensions.future_extension).not.toHaveProperty('removed');
        expect(saved.raw.data.extensions.future_extension.nested).not.toHaveProperty('old');
    });
    test.each(['createCharacter', 'replaceCharacter', 'updateCharacterWith', 'createOrReplaceCharacter'])('%s rejects a malformed character Blob image before changing a card', async method => {
        const f = fixture();
        await f.api.createCharacter('alice', sourceCharacter);
        const file = path.join(f.directories.characters, 'alice.png');
        const before = fs.readFileSync(file);
        const patch = { description: 'must not be written', avatar: new Blob(['not an avatar'], { type: 'image/png' }) };
        const name = method === 'createCharacter' ? 'new-avatar-character' : 'alice';
        await expect(f.api[method](name, method === 'updateCharacterWith' ? () => patch : patch)).rejects.toMatchObject({ status: 422 });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.existsSync(path.join(f.directories.characters, 'new-avatar-character.png'))).toBe(false);
    });
    test.each(['createCharacter', 'replaceCharacter', 'updateCharacterWith', 'createOrReplaceCharacter'])('%s publishes character Blob image and metadata together without copying embedded source card fields', async method => {
        const f = fixture(), image = personaImage();
        await f.api.createCharacter('source-image', { ...sourceCharacter, description: 'Do not import image card metadata' });
        const source = await readCharacter(f.session, 'source-image');
        await saveCharacter(f.session, { characterId: 'source-image', card: source.raw, image, create: false, expectedRevision: source.revision });
        const bytes = fs.readFileSync(path.join(f.directories.characters, 'source-image.png'));
        if (method !== 'createCharacter') await f.api.createCharacter('alice', sourceCharacter);
        const avatar = new File([bytes], 'arbitrary-name.png', { type: 'application/octet-stream' });
        Object.defineProperty(avatar, 'arrayBuffer', { value() { throw Error('Caller override must not execute'); } });
        const patch = { avatar, description: 'Committed with image', extensions: { extra: 'Destination metadata' } };
        const result = await f.api[method]('alice', method === 'updateCharacterWith' ? value => ({ ...value, ...patch }) : patch);
        if (method === 'createCharacter') expect(result).toBe(true);
        if (method === 'createOrReplaceCharacter') expect(result).toBe(false);
        if (method === 'updateCharacterWith') expect(result.avatar).toBe(avatar);
        const saved = await readCharacter(f.session, 'alice');
        expect(saved.data).toMatchObject({ name: 'alice', description: 'Committed with image', extensions: { extra: 'Destination metadata' } });
        const actual = extractPngChunks(fs.readFileSync(path.join(f.directories.characters, 'alice.png')));
        expect(actual.filter(chunk => chunk.name === 'IHDR' || chunk.name === 'IDAT')).toEqual(extractPngChunks(bytes).filter(chunk => chunk.name === 'IHDR' || chunk.name === 'IDAT'));
        await f.api.replaceCharacter('alice', { avatar: 'source-image.png', description: 'Filename is not an image copy' });
        expect((await readCharacter(f.session, 'alice')).data.description).toBe('Filename is not an image copy');
    });

    test.each(['oversized', 'impostor'])('character Blob validation rejects %s before metadata writes or caller conversion', async mode => {
        const f = fixture(); await f.api.createCharacter('alice', sourceCharacter);
        const file = path.join(f.directories.characters, 'alice.png'), before = fs.readFileSync(file);
        const avatar = mode === 'oversized' ? new Blob([Buffer.alloc(4 * 1024 * 1024 + 1)]) : { arrayBuffer() { throw Error('must not execute'); }, size: 12 };
        await expect(f.api.replaceCharacter('alice', { avatar, description: 'Must not commit' })).rejects.toThrow(mode === 'oversized' ? 'exceeds 4 MiB' : 'avatar fields are unsupported');
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each(['replaceCharacter', 'updateCharacterWith'].flatMap(method => ['owner', 'selection', 'revision', 'admission'].map(mode => [method, mode])))('%s character Blob publication fences %s during byte conversion', async (method, mode) => {
        const f = fixture(); await f.api.createCharacter('alice', sourceCharacter);
        createChat(f.session, 'alice', 'main', 'Keep greeting', 'alice');
        const file = path.join(f.directories.characters, 'alice.png'), before = fs.readFileSync(file);
        await f.api.replaceCharacter('alice', { description: 'External newer' });
        const newer = fs.readFileSync(file); fs.writeFileSync(file, before);
        const avatar = new Blob([personaImage()]);
        let raced = false;
        const patch = { description: 'Stale metadata', get avatar() {
            if (!raced) {
                raced = true;
                queueMicrotask(() => {
                    if (mode === 'owner') f.loseOwner();
                    if (mode === 'selection') f.select({ characterId: 'other', chatId: 'main' });
                    if (mode === 'revision') fs.writeFileSync(file, newer);
                    if (mode === 'admission') createGeneration({ handle: f.session.handle, directories: f.directories, clientRequestId: 'block-blob-avatar', characterId: 'alice', chatId: 'main', type: 'normal' });
                });
            }
            return avatar;
        } };
        await expect(f.api[method]('current', method === 'updateCharacterWith' ? () => patch : patch)).rejects.toThrow(mode === 'owner' ? 'owner lost' : mode === 'selection' ? /selection changed/i : mode === 'revision' ? /changed since/ : /generation/i);
        expect(raced).toBe(true);
        if (mode === 'revision') expect((await readCharacter(f.session, 'alice')).data.description).toBe('External newer');
        else expect(fs.readFileSync(file)).toEqual(before);
    });

    test('character Blob inputs run through the actual native Helper script realm', async () => {
        const f = fixture(), png = personaImage(), settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'character-blob-input', name: 'Character image input', enabled: true, data: {},
            content: `eventOn('character-blob-input', async () => {
                const avatar = new Blob([new Uint8Array(${JSON.stringify([...png])})], { type: 'image/png' });
                const created = await createCharacter('VM image', { avatar, description: 'Created image' });
                const updated = await updateCharacterWith('VM image', value => ({ ...value, avatar, description: 'Updated image' }));
                insertOrAssignVariables({ created, description: updated.description, blobRetained: updated.avatar === avatar }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('character-blob-input');
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ created: true, description: 'Updated image', blobRetained: true });
            const saved = await readCharacter(f.session, 'VM image');
            expect(saved.data.description).toBe('Updated image');
            expect(extractPngChunks(fs.readFileSync(path.join(f.directories.characters, 'VM image.png'))).filter(chunk => chunk.name === 'IDAT')).toEqual(extractPngChunks(png).filter(chunk => chunk.name === 'IDAT'));
        } finally { await runtime.stop(); }
    });

    test('Persona patches preserve nullish descriptor fields and distinguish explicit empty connections', async () => {
        const f = fixture();
        const connections = [{ type: 'character', id: 'Aria', opaque: { keep: true } }];
        await f.api.createPersona('Reader', { avatar_id: 'reader.png', connections, title: 'Title', description: 'Bio', position: 3, role: 2, depth: 7 });
        const patch = { title: null, description: undefined, depth: null, role: null, position: null, connections: null };
        await expect(f.api.updatePersonaWith('Reader', () => patch)).resolves.toBe(patch);
        expect(f.api.getPersona('Reader')).toMatchObject({ connections, title: 'Title', description: 'Bio', position: 3, role: 2, depth: 7 });
        await f.api.replacePersona('Reader', { connections: [], title: '', depth: 0 });
        expect(f.api.getPersona('Reader')).toMatchObject({ connections: [], title: '', depth: 0 });
    });

    test('round-trips source Persona fields and syncs partial edits to the selected descriptor', async () => {
        const f = fixture();
        const connections = [{ type: 'group', id: 'unresolved-group' }];
        await f.api.createPersona('Reader', {
            avatar_id: 'reader.png', title: 'Initial title', description: 'Initial bio',
            position: 3, depth: 7, role: 2, lorebook: '', connections, is_default: true,
        });

        const settings = readSettings(f.directories);
        settings.user_avatar = 'reader.png';
        settings.username = 'Reader';
        Object.assign(settings.power_user, {
            persona_description: 'Initial bio', persona_description_position: 3,
            persona_description_depth: 7, persona_description_role: 2, persona_description_lorebook: '',
        });
        writeSettings(f.directories, settings);

        expect(f.api.getPersona('current')).toMatchObject({
            avatar_id: 'reader.png', avatar: 'reader.png', name: 'Reader', title: 'Initial title',
            description: 'Initial bio', position: 3, depth: 7, role: 2, lorebook: '', connections,
            is_default: true,
        });
        await f.api.updatePersonaWith('current', value => ({ ...value, title: 'Updated title', description: 'Updated bio' }));

        expect(f.api.getPersona('reader.png')).toMatchObject({
            title: 'Updated title', description: 'Updated bio', position: 3, depth: 7,
            role: 2, lorebook: '', connections, is_default: true,
        });
        expect(readSettings(f.directories).power_user).toMatchObject({
            persona_description: 'Updated bio', persona_description_position: 3,
            persona_description_depth: 7, persona_description_role: 2, persona_description_lorebook: '',
        });
    });
    test('deleting the last source Persona retains current identity without a successor event or greeting refresh', async () => {
        const f = fixture();
        f.select({});
        await f.api.createPersona('Reader', { avatar_id: 'reader.png', description: 'Bio', depth: 7, role: 2, is_default: true });
        const settings = readSettings(f.directories);
        settings.user_avatar = 'reader.png'; settings.username = 'Visible alias';
        Object.assign(settings.power_user, { persona_description: 'Active bio', persona_description_position: 3, persona_description_depth: 7, persona_description_role: 2, persona_description_lorebook: 'Active book' });
        writeSettings(f.directories, settings);
        f.host.emit = jest.fn();
        expect(await f.api.deletePersona('current')).toBe(true);
        expect(f.api.getCurrentPersonaId()).toBe('reader.png');
        expect(f.api.getCurrentPersonaName()).toBeNull();
        expect(f.api.getPersona('current')).toEqual({
            avatar_id: 'reader.png', avatar: 'reader.png', name: '', title: '', description: '',
            position: 0, depth: 2, role: 0, lorebook: '', connections: [], is_default: false,
        });
        expect(readSettings(f.directories)).toEqual({ ...settings, power_user: { ...settings.power_user, personas: {}, persona_descriptions: {}, default_persona: null } });
        expect(fs.existsSync(path.join(f.directories.avatars, 'reader.png'))).toBe(false);
        expect(f.host.emit).not.toHaveBeenCalled();
    });
    test.each(['current', ''])('reads an unregistered selected Persona with source defaults for %j and binds explicit replacement to that ID', async name => {
        const f = fixture(), settings = readSettings(f.directories);
        settings.user_avatar = 'user-default.png';
        writeSettings(f.directories, settings);
        expect(f.api.getCurrentPersonaId()).toBe('user-default.png');
        expect(f.api.getPersona(name)).toEqual({
            avatar_id: 'user-default.png', avatar: 'user-default.png', name: '', title: '', description: '',
            position: 0, depth: 2, role: 0, lorebook: '', connections: [], is_default: false,
        });
        expect(() => f.api.getPersona('user-default.png')).toThrow('does not exist');
        await expect(f.api.replacePersona('user-default.png', { description: 'must not register' })).rejects.toThrow('does not exist');
        expect(readSettings(f.directories)).toEqual(settings);
        expect(fs.readdirSync(f.directories.avatars)).toEqual([]);
        await f.api.replacePersona(name, { avatar_id: 'redirect.png', description: 'Bound bio' });
        expect(f.api.getPersona('user-default.png')).toMatchObject({ name: 'user-default.png', description: 'Bound bio' });
        expect(readSettings(f.directories)).toMatchObject({ username: 'user-default.png', power_user: { persona_description: 'Bound bio' } });
        expect(fs.readdirSync(f.directories.avatars)).toEqual(['user-default.png']);
    });
    test.each(['upsert', 'update', 'changed image', 'changed selection'])('pins an unregistered current Persona and its descriptor during %s', async mode => {
        const f = fixture(), settings = readSettings(f.directories), id = 'selected.png';
        settings.user_avatar = id;
        const descriptor = { title: 'Original', description: 'Bio', position: 1, connections: [{ type: 'group', id: 'team' }], extra: 7 };
        settings.power_user.persona_descriptions = { [id]: descriptor };
        writeSettings(f.directories, settings);
        const image = path.join(f.directories.avatars, id);
        if (mode === 'upsert') {
            await expect(f.api.createOrReplacePersona('current', { name: 'New name', avatar_id: 'other.png' })).rejects.toThrow('does not exist');
            expect(readSettings(f.directories)).toEqual(settings);
            expect(fs.existsSync(image)).toBe(false);
            return;
        } else {
            const updated = f.api.updatePersonaWith('', async current => {
                expect(current).toMatchObject({ title: 'Original', position: 1, connections: descriptor.connections, name: '', avatar_id: id });
                if (mode === 'changed image') fs.writeFileSync(image, 'concurrent');
                if (mode === 'changed selection') writeSettings(f.directories, { ...settings, user_avatar: 'other.png' });
                return { name: 'New name', avatar_id: 'other.png' };
            });
            if (mode.startsWith('changed')) {
                await expect(updated).rejects.toThrow(/changed during the update/);
                expect(readSettings(f.directories).power_user).toEqual(settings.power_user);
                if (mode === 'changed image') expect(fs.readFileSync(image, 'utf8')).toBe('concurrent');
                return;
            }
            await expect(updated).resolves.toEqual({ name: 'New name', avatar_id: 'other.png' });
        }
        const saved = readSettings(f.directories);
        expect(saved.power_user.personas).toEqual({ [id]: 'New name' });
        expect(saved.power_user.persona_descriptions[id]).toMatchObject(descriptor);
        expect(saved.username).toBe('New name');
        expect(fs.readdirSync(f.directories.avatars)).toEqual([id]);
    });
    test.each(['sync', 'async', 'callable thenable'].flatMap(mode => [undefined, null].map(value => [mode, value])))('source Persona updater %s rejects %j without publishing input mutations', async (mode, value) => {
        const f = fixture();
        await f.api.createPersona('Reader', { avatar_id: 'reader.png', description: 'Retained', title: 'Original' });
        const file = path.join(f.directories.root, 'settings.json'), bytes = fs.readFileSync(file), avatar = fs.readFileSync(path.join(f.directories.avatars, 'reader.png'));
        let calls = 0;
        await expect(f.api.updatePersonaWith('Reader', input => {
            calls++; input.description = 'Local only'; input.connections.push({ type: 'character', id: 'alice.png' });
            return mode === 'async' ? Promise.resolve(value) : mode === 'sync' ? value : Object.assign(() => {}, { then(resolve) { resolve(value); } });
        })).rejects.toThrow(TypeError);
        expect(calls).toBe(1);
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(fs.readFileSync(path.join(f.directories.avatars, 'reader.png'))).toEqual(avatar);
    });

    test.each(['sync', 'async', 'callable thenable'])('source Persona updater %s returns its exact patch without normalizing it', async mode => {
        const f = fixture();
        await f.api.createPersona('Reader', { avatar_id: 'reader.png', description: 'Retained' });
        const patch = { title: 'Changed' };
        const result = await f.api.updatePersonaWith('Reader', () => mode === 'async' ? Promise.resolve(patch) : mode === 'sync' ? patch : Object.assign(() => {}, { then(resolve) { resolve(patch); } }));
        expect(result).toBe(patch);
        expect(patch).toEqual({ title: 'Changed' });
        expect(f.api.getPersona('Reader')).toMatchObject({ title: 'Changed', description: 'Retained', name: 'Reader' });
    });

    test('source Persona updater empty-return failures are catchable through a real saved Helper script', async () => {
        const f = fixture();
        await f.api.createPersona('Reader', { avatar_id: 'reader.png', description: 'Retained' });
        const settings = readSettings(f.directories), before = structuredClone(settings.power_user);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'source-persona-updater', name: 'Source Persona updater', enabled: true, data: {},
            content: `eventOn('source-persona-updater', async () => {
                const caught = [];
                for (const mode of ['sync', 'async', 'thenable']) for (const value of [undefined, null]) {
                    try {
                        await updatePersonaWith('Reader', input => {
                            input.description = 'Must not persist';
                            return mode === 'async' ? Promise.resolve(value) : mode === 'sync' ? value : Object.assign(() => {}, { then(resolve) { resolve(value); } });
                        });
                        caught.push(false);
                    } catch (error) { caught.push(error.name === 'TypeError'); }
                }
                replaceVariables({ caught }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('source-persona-updater');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            const saved = readSettings(f.directories);
            expect(saved.extension_settings.tavern_helper.script.scripts[0].data.caught).toEqual([true, true, true, true, true, true]);
            expect(saved.power_user).toEqual(before);
        } finally { await runtime.stop(); }
    });

    test('preserves source Persona legacy position through partial replacement and an updater while normalizing active placement', async () => {
        const f = fixture();
        await f.api.createPersona('Legacy', { avatar_id: 'legacy.png', description: 'Legacy bio', position: 1 });
        expect(f.api.getPersona('legacy.png').position).toBe(1);
        const settings = readSettings(f.directories);
        settings.user_avatar = 'legacy.png';
        settings.power_user.persona_description_position = 0;
        writeSettings(f.directories, settings);
        await f.api.replacePersona('current', { title: 'Title only' });
        expect(f.api.getPersona('current')).toMatchObject({ position: 1, title: 'Title only', description: 'Legacy bio' });
        const updated = await f.api.updatePersonaWith('current', value => {
            expect(value.position).toBe(1);
            return { ...value, title: 'Updated title' };
        });
        expect(updated.position).toBe(1);
        expect(f.api.getPersona('legacy.png')).toMatchObject({ position: 1, title: 'Updated title', description: 'Legacy bio' });
        expect(readSettings(f.directories).power_user).toMatchObject({
            persona_description_position: 0,
            persona_descriptions: { 'legacy.png': { position: 1, title: 'Updated title', description: 'Legacy bio' } },
        });
    });
    test('distinguishes character creation from replacement and prevents Persona identity redirection', async () => {
        const f = fixture();
        expect(await f.api.createOrReplaceCharacter('alice', sourceCharacter)).toBe(true);
        expect(await f.api.createOrReplaceCharacter('alice', { description: 'replaced' })).toBe(false);
        expect((await f.api.getCharacter('alice')).description).toBe('replaced');

        expect(await f.api.createPersona('Reader', { avatar_id: 'reader.png' })).toBe(true);
        expect(await f.api.createPersona('Different name', { avatar_id: 'reader.png' })).toBe(false);
        expect(f.api.getPersona('reader.png').name).toBe('Reader');
        expect(await f.api.createPersona(' Reader ', { avatar_id: 'spaced-reader.png' })).toBe(true);
        expect(f.api.getPersona(' Reader ')).toMatchObject({ avatar_id: 'spaced-reader.png', name: ' Reader ' });
        expect(await f.api.createPersona(' rEaDeR ', { avatar_id: 'duplicate-spaced.png' })).toBe(false);
        expect(fs.existsSync(path.join(f.directories.avatars, 'duplicate-spaced.png'))).toBe(false);
        expect(f.api.getPersona('Reader').avatar_id).toBe('reader.png');
        expect(await f.api.createPersona('Writer', { avatar_id: 'writer.png', description: 'Unchanged writer' })).toBe(true);
        const writer = f.api.getPersona('writer.png');
        const readerAvatar = fs.readFileSync(path.join(f.directories.avatars, 'reader.png'));
        const writerAvatar = fs.readFileSync(path.join(f.directories.avatars, 'writer.png'));
        await expect(f.api.replacePersona('Reader', { avatar_id: 'writer.png', description: 'Replaced reader' })).resolves.toBeUndefined();
        expect(f.api.getPersona('reader.png')).toMatchObject({ avatar_id: 'reader.png', name: 'Reader', description: 'Replaced reader' });
        let proposed;
        const updated = await f.api.updatePersonaWith('Reader', value => (proposed = { ...value, avatar_id: '../ignored-target.png', description: 'Updated reader' }));
        expect(updated).toBe(proposed);
        expect(updated.avatar_id).toBe('../ignored-target.png');
        expect(f.api.getPersona('reader.png')).toMatchObject({ avatar_id: 'reader.png', name: 'Reader', description: 'Updated reader' });
        expect(f.api.getPersona('writer.png')).toEqual(writer);
        expect(fs.readFileSync(path.join(f.directories.avatars, 'reader.png'))).toEqual(readerAvatar);
        expect(fs.readFileSync(path.join(f.directories.avatars, 'writer.png'))).toEqual(writerAvatar);
        const before = readSettings(f.directories);
        await expect(f.api.replacePersona('Reader', { avatar_id: 'writer.png', avatar: 'writer.png' })).resolves.toBeUndefined();
        expect(readSettings(f.directories)).toEqual(before);
        for (const name of ['', '   ', 'x'.repeat(201)]) {
            await expect(f.api.createPersona(name, { avatar_id: 'invalid-name.png' })).rejects.toThrow('Persona name must contain 1–200 characters.');
        }
        expect(readSettings(f.directories)).toEqual(before);
        expect(fs.existsSync(path.join(f.directories.avatars, 'invalid-name.png'))).toBe(false);
    });
    test('keeps Persona name lookup independent of locale-dependent casing', async () => {
        const f = fixture();
        expect(await f.api.createPersona('I', { avatar_id: 'latin-i.png' })).toBe(true);
        expect(await f.api.createPersona('ı', { avatar_id: 'dotless-i.png' })).toBe(true);
        const localeLowerCase = String.prototype.toLocaleLowerCase;
        try {
            String.prototype.toLocaleLowerCase = function (locales) { return localeLowerCase.call(this, locales ?? 'tr'); };
            expect(f.api.getPersona('I').avatar_id).toBe('latin-i.png');
            expect(f.api.getPersona('i').avatar_id).toBe('latin-i.png');
            expect(f.api.getPersona('ı').avatar_id).toBe('dotless-i.png');
        } finally {
            String.prototype.toLocaleLowerCase = localeLowerCase;
        }
    });
    test('reserves only exact current for the selected Persona while preserving spaced source names', async () => {
        const f = fixture();
        const before = readSettings(f.directories);
        expect(await f.api.createPersona('current', { avatar_id: 'literal.png' })).toBe(false);
        expect(await f.api.createOrReplacePersona('current', { avatar_id: 'literal.png' })).toBe(false);
        expect(readSettings(f.directories)).toEqual(before);
        expect(fs.readdirSync(f.directories.avatars)).toEqual([]);
        expect(await f.api.createPersona(' current ', { avatar_id: 'spaced-literal.png' })).toBe(true);
        expect(f.api.getPersona(' current ')).toMatchObject({ avatar_id: 'spaced-literal.png', name: ' current ' });
        expect(await f.api.createOrReplacePersona(' current ', { description: 'Spaced literal' })).toBe(false);
        expect(f.api.getPersona('spaced-literal.png')).toMatchObject({ name: ' current ', description: 'Spaced literal' });

        await f.api.createPersona('Reader', { avatar_id: 'reader.png', description: 'Original' });
        const selected = readSettings(f.directories);
        selected.user_avatar = 'reader.png';
        writeSettings(f.directories, selected);
        expect(await f.api.createOrReplacePersona('current', { description: 'Updated' })).toBe(false);
        expect(f.api.getPersona('current')).toMatchObject({ avatar_id: 'reader.png', name: 'Reader', description: 'Updated' });
        expect(Object.keys(readSettings(f.directories).power_user.personas)).toEqual(['spaced-literal.png', 'reader.png']);
    });

    test.each(['owner', 'revision', 'selection'])('keeps a pending Persona updater bound to its original target after %s changes', async kind => {
        const f = fixture();
        await f.api.createPersona('Reader', { avatar_id: 'reader.png', description: 'Original reader' });
        await f.api.createPersona('Writer', { avatar_id: 'writer.png', description: 'Original writer' });
        const settings = readSettings(f.directories);
        settings.user_avatar = 'reader.png';
        writeSettings(f.directories, settings);
        let entered, release, calls = 0;
        const pending = new Promise(resolve => { entered = resolve; });
        const result = f.api.updatePersonaWith('current', async value => {
            calls++; entered(); await new Promise(resolve => { release = resolve; });
            return { ...value, avatar_id: 'writer.png', description: 'Stale update' };
        }).then(() => null, error => error);
        await pending;
        if (kind === 'owner') f.loseOwner();
        else {
            const newer = readSettings(f.directories);
            if (kind === 'revision') newer.power_user.persona_descriptions['reader.png'].description = 'Concurrent reader';
            else newer.user_avatar = 'writer.png';
            writeSettings(f.directories, newer);
        }
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        release();
        expect(String(await result)).toMatch(/owner lost|changed/i);
        expect(calls).toBe(1);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
    });

    test('creates and replaces Persona PNGs from Blob and owned filenames without retargeting metadata', async () => {
        const f = fixture();
        const png = personaImage();
        expect(await f.api.createPersona('Image reader', { avatar_id: 'image-reader.png', avatar: new Blob([png]), description: 'First image' })).toBe(true);
        expect((await readPersonaAvatar(f.session, 'image-reader.png')).bytes).toEqual(png);
        fs.writeFileSync(path.join(f.directories.avatars, 'unregistered.png'), png);
        await f.api.createPersona('Image writer', { avatar_id: 'image-writer.png' });
        const writer = f.api.getPersona('image-writer.png');
        await f.api.replacePersona('Image writer', { avatar_id: 'image-reader.png', avatar: 'unregistered.png', description: 'Copied file' });
        expect((await readPersonaAvatar(f.session, 'image-writer.png')).bytes).toEqual(png);
        expect(f.api.getPersona('image-writer.png')).toMatchObject({ avatar_id: writer.avatar_id, name: writer.name, description: 'Copied file' });
        expect(f.api.getPersona('image-reader.png').description).toBe('First image');
        let proposed;
        const defaultPng = fs.readFileSync(path.join(process.cwd(), 'default/content/companion-user.png'));
        const returned = await f.api.updatePersonaWith('Image writer', value => (proposed = { ...value, avatar: new Blob([defaultPng]), title: 'Updated image' }));
        expect(returned).toBe(proposed);
        expect((await readPersonaAvatar(f.session, 'image-writer.png')).bytes).toEqual(defaultPng);
        expect(f.api.getPersona('image-writer.png').title).toBe('Updated image');
        expect(readSettings(f.directories).future_setting).toEqual({ retained: true });
    });

    test('rejects invalid image inputs and invalid metadata before publishing either Persona resource', async () => {
        const f = fixture();
        await f.api.createPersona('Reader', { avatar_id: 'reader.png' });
        const file = path.join(f.directories.avatars, 'reader.png'), original = fs.readFileSync(file);
        const settings = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        const image = new Blob([personaImage()]);
        for (const [avatar, status] of [[new Blob(['not a PNG']), 422], [new Blob([Buffer.alloc(4 * 1024 * 1024 + 1)]), 413], ['../outside.png', 400], ['missing.png', 404], [{ arrayBuffer() { throw new Error('must not run'); } }, 400]]) {
            await expect(f.api.replacePersona('Reader', { avatar, title: 'Must not save' })).rejects.toMatchObject({ status });
        }
        await expect(f.api.replacePersona('Reader', { avatar: image, connections: [{ type: 'invalid', id: 'bad' }] })).rejects.toMatchObject({ status: 400 });
        await expect(f.api.createPersona('Fresh', { avatar_id: 'fresh.png', avatar: image, depth: 10001 })).rejects.toMatchObject({ status: 422 });
        expect(fs.readFileSync(file)).toEqual(original);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settings);
        expect(fs.readdirSync(f.directories.avatars)).toEqual(['reader.png']);
    });

    test.each(['owner', 'catalog', 'selection', 'avatar'])('fences pending Persona image writes after a concurrent %s change', async kind => {
        const f = fixture();
        await f.api.createPersona('Reader', { avatar_id: 'reader.png' });
        const selected = readSettings(f.directories); selected.user_avatar = 'reader.png'; writeSettings(f.directories, selected);
        const file = path.join(f.directories.avatars, 'reader.png');
        const replacement = personaImage();
        const pending = f.api.replacePersona('current', { avatar: new Blob([replacement]), description: 'Stale image metadata' });
        if (kind === 'owner') f.loseOwner();
        else if (kind === 'avatar') fs.writeFileSync(file, replacement);
        else {
            const changed = readSettings(f.directories);
            if (kind === 'selection') changed.user_avatar = 'different.png';
            else changed.power_user.persona_descriptions['reader.png'].title = 'Concurrent title';
            writeSettings(f.directories, changed);
        }
        const currentImage = fs.readFileSync(file), currentSettings = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        await expect(pending).rejects.toThrow(/owner lost|changed/i);
        expect(fs.readFileSync(file)).toEqual(currentImage);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(currentSettings);
        expect(fs.readdirSync(f.directories.avatars)).toEqual(['reader.png']);
    });

    test('reports a committed image with failed Persona metadata publication as unknown without replay', async () => {
        const f = fixture();
        await f.api.createPersona('Reader', { avatar_id: 'reader.png', description: 'Old metadata' });
        const replacement = personaImage();
        const settingsFile = path.join(f.directories.root, 'settings.json'), originalSettings = fs.readFileSync(settingsFile);
        const rename = fs.renameSync;
        const failure = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (to === settingsFile) throw new Error('injected settings publication failure');
            return rename(from, to);
        });
        try {
            await expect(f.api.replacePersona('Reader', { avatar: new Blob([replacement]), description: 'New metadata' })).rejects.toMatchObject({ status: 409, code: 'unknown' });
        } finally { failure.mockRestore(); }
        expect(fs.readFileSync(path.join(f.directories.avatars, 'reader.png'))).toEqual(replacement);
        expect(fs.readFileSync(settingsFile)).toEqual(originalSettings);
        expect(fs.readdirSync(f.directories.avatars)).toEqual(['reader.png']);
    });

    test('does not fabricate metadata success when avatar rename publishes and then reports an error', async () => {
        const f = fixture();
        await f.api.createPersona('Reader', { avatar_id: 'reader.png', description: 'Old metadata' });
        const replacement = personaImage(), file = path.join(f.directories.avatars, 'reader.png');
        const settingsFile = path.join(f.directories.root, 'settings.json'), originalSettings = fs.readFileSync(settingsFile);
        const rename = fs.renameSync;
        const failure = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            rename(from, to);
            if (to === file) throw new Error('injected lost image publication outcome');
        });
        try {
            await expect(f.api.replacePersona('Reader', { avatar: new Blob([replacement]), description: 'New metadata' })).rejects.toMatchObject({ status: 409, code: 'unknown' });
        } finally { failure.mockRestore(); }
        expect(fs.readFileSync(file)).toEqual(replacement);
        expect(fs.readFileSync(settingsFile)).toEqual(originalSettings);
        expect(fs.readdirSync(f.directories.avatars)).toEqual(['reader.png']);
    });

    test('runs source Blob Persona input through the actual native Helper script realm', async () => {
        const f = fixture(), png = fs.readFileSync(path.join(process.cwd(), 'default/content/companion-user.png'));
        const settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'persona-blob-input', name: 'Persona image input', enabled: true, data: {},
            content: `eventOn('persona-blob-input', async () => {
                const avatar = new Blob([new Uint8Array(${JSON.stringify([...png])})], { type: 'image/png' });
                const created = await createPersona('VM image', { avatar_id: 'vm-image.png', avatar, description: 'From a real Blob' });
                const updated = await updatePersonaWith('VM image', value => ({ ...value, avatar, title: 'VM update' }));
                insertOrAssignVariables({ created, title: updated.title, blobRetained: updated.avatar === avatar }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('persona-blob-input');
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ created: true, title: 'VM update', blobRetained: true });
            expect(f.api.getPersona('vm-image.png')).toMatchObject({ name: 'VM image', title: 'VM update', description: 'From a real Blob' });
            expect((await readPersonaAvatar(f.session, 'vm-image.png')).bytes).toEqual(png);
        } finally { await runtime.stop(); }
    });

    test('both history adapters use first-match names and the source avatar rematch for briefs', async () => {
        const f = fixture();
        for (const [id, name] of [['aaa', 'zed.png'], ['bbb', 'Shared'], ['ccc', 'Shared'], ['zed', 'Zed']]) {
            await saveCharacter(f.session, { characterId: id, card: { name, description: '' } });
            createChat(f.session, id, 'main', id, name);
        }
        for (const adapter of [f.api, createNativeChatApi(f.host)]) {
            expect(await adapter.getChatHistoryBrief('SHARED')).toEqual([expect.objectContaining({ mes: 'bbb', ch_name: 'Shared', avatar_url: 'bbb.png' })]);
            expect(await adapter.getChatHistoryBrief('Zed')).toEqual([expect.objectContaining({ mes: 'aaa', ch_name: 'Zed', avatar_url: 'zed.png' })]);
            expect(await adapter.getChatHistoryBrief('zed.png')).toEqual([expect.objectContaining({ mes: 'aaa', ch_name: 'zed.png', avatar_url: 'aaa.png' })]);
            expect(await adapter.getChatHistoryBrief('CCC.PNG')).toEqual([expect.objectContaining({ mes: 'ccc', avatar_url: 'ccc.png' })]);
            expect(await adapter.getChatHistoryBrief('ccc')).toBeNull();
            const details = await adapter.getChatHistoryDetail([
                { file_name: 'main.jsonl', avatar_url: 'zed.png', ch_name: 'Shared' },
            ]);
            expect(details).toMatchObject({ 'main.jsonl': [{ mes: 'zed' }] });
            expect(await adapter.getChatHistoryDetail([{ file_name: 'main.jsonl', ch_name: 'Shared' }])).toMatchObject({ 'main.jsonl': [{ mes: 'bbb' }] });
            expect(await adapter.getChatHistoryDetail([{ file_name: 'main.jsonl', ch_name: 'CCC.PNG' }])).toMatchObject({ 'main.jsonl': [{ mes: 'ccc' }] });
            expect(await adapter.getChatHistoryDetail([{ file_name: 'main.jsonl', ch_name: 'ccc' }])).toEqual({});
        }
    });

    test('literal-avatar history reads survive card deletion and replace the first jsonl occurrence without catalog lookup', async () => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'orphan', card: { name: 'Former', description: '' } });
        createChat(f.session, 'orphan', 'main', 'Retained chat', 'Former');
        createChat(f.session, 'orphan', 'history-tail.jsonl', 'First occurrence', 'Former');
        fs.unlinkSync(path.join(f.directories.characters, 'orphan.png'));
        const files = ['main.jsonl', 'history-tail.jsonl.jsonl'].map(file => [file, fs.readFileSync(path.join(f.directories.chats, 'orphan', file))]);
        for (const adapter of [f.api, createNativeChatApi(f.host), { getChatHistoryDetail: data => f.api.RawCharacter.getChatsFromFiles(data) }]) {
            expect(await adapter.getChatHistoryDetail([{ file_name: 'main.jsonl', avatar_url: 'orphan.png' }])).toMatchObject({ 'main.jsonl': [{ mes: 'Retained chat' }] });
            expect(await adapter.getChatHistoryDetail([{ file_name: 'history.jsonl-tail.jsonl', avatar_url: 'orphan.png' }])).toMatchObject({ 'history.jsonl-tail.jsonl': [{ mes: 'First occurrence' }] });
            expect(await adapter.getChatHistoryDetail([{ file_name: 'main.jsonl', ch_name: 'Former' }])).toEqual({});
            expect(await adapter.getChatHistoryDetail([{ file_name: 'missing.jsonl', avatar_url: 'orphan.png' }])).toEqual({});
            await expect(adapter.getChatHistoryDetail([{ file_name: 'main.jsonl', avatar_url: '../orphan.png' }])).rejects.toMatchObject({ status: 400 });
        }
        for (const [file, bytes] of files) expect(fs.readFileSync(path.join(f.directories.chats, 'orphan', file))).toEqual(bytes);
    });

    test.each(['owner', 'selection'])('both history detail adapters fence pending current-name lookup after %s loss', async change => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: '' } });
        createChat(f.session, 'alice', 'main', 'Greeting', 'Alice');
        for (const adapter of [f.api, createNativeChatApi(f.host)]) {
            f.restoreOwner(); f.select({ characterId: 'alice', chatId: 'main' });
            const pending = adapter.getChatHistoryDetail([{ file_name: 'main.jsonl', ch_name: 'current' }]);
            if (change === 'owner') f.loseOwner(); else f.select({ characterId: 'other', chatId: 'main' });
            await expect(pending).rejects.toThrow(/owner lost|changed/);
        }
    });

    test('source history avatar rematches and literal reads run through both real saved Helper script APIs', async () => {
        const f = fixture();
        for (const [id, name] of [['aaa', 'zed.png'], ['zed', 'Zed']]) {
            await saveCharacter(f.session, { characterId: id, card: { name, description: '' } });
            createChat(f.session, id, 'main', id, name);
        }
        const settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'source-history', name: 'Source history', enabled: true, data: {},
            content: `eventOn('source-history', async () => {
                const brief = await getChatHistoryBrief('Zed');
                const input = [{ file_name: 'main.jsonl', avatar_url: 'zed.png' }];
                const direct = await getChatHistoryDetail(input), raw = await RawCharacter.getChatsFromFiles(input);
                replaceVariables({ brief: brief.map(row => ({ mes: row.mes, ch_name: row.ch_name, avatar_url: row.avatar_url })), direct, raw }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('source-history');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            const saved = readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data;
            expect(saved.brief).toEqual([{ mes: 'aaa', ch_name: 'Zed', avatar_url: 'zed.png' }]);
            expect(saved.direct).toMatchObject({ 'main.jsonl': [{ mes: 'zed' }] });
            expect(saved.raw).toEqual(saved.direct);
        } finally { await runtime.stop(); }
    });

    test('loads character chat history by avatar or character name in source order', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', { ...sourceCharacter, name: 'Alice' });
        createChat(f.session, 'alice', 'history-a', 'earlier', 'Alice');
        createChat(f.session, 'alice', 'history-z', 'later', 'Alice');

        const details = await f.api.getChatHistoryDetail([
            { file_name: 'history-a.jsonl', avatar_url: 'alice.png' },
            { file_name: 'history-z.jsonl', character_name: 'Alice' },
        ]);
        expect(Object.keys(details)).toEqual(['history-z.jsonl', 'history-a.jsonl']);
        expect(details['history-z.jsonl']).toMatchObject([{ name: 'Alice', mes: 'later' }]);
        expect(details['history-a.jsonl']).toMatchObject([{ name: 'Alice', mes: 'earlier' }]);
    });

    test('includes the source last-message date and formatted file size in character chat history briefs', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', { ...sourceCharacter, name: 'Alice' });
        createChat(f.session, 'alice', 'history-a', 'earlier', 'Alice');

        const file = path.join(f.directories.chats, 'alice', 'history-a.jsonl');
        const stat = fs.statSync(file);
        const brief = await f.api.getChatHistoryBrief('Alice');
        expect(brief).toContainEqual(expect.objectContaining({
            file_name: 'history-a.jsonl',
            last_mes: JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1)).send_date,
            file_size: `${stat.size}B`, file_id: 'history-a', chat_items: 1, mes: 'earlier', match: true,
        }));
    });

    test.each([
        ['empty', '', { match: false, chat_items: 0, mes: '[The chat is empty]', date: 'numeric' }],
        ['header', '{"chat_metadata":{}}\n', { match: true, chat_items: 0, mes: '[The message is empty]', date: 'iso' }],
        ['dated', '{"chat_metadata":{}}\n{"name":"Alice","mes":"Final","send_date":"Source date"}\n', { match: true, chat_items: 1, mes: 'Final', last_mes: 'Source date' }],
        ['number-date', '{"name":"Alice","mes":"Final","send_date":7}\n', { match: true, chat_items: 0, mes: 'Final', last_mes: 7 }],
        ['falsey-date', '{"name":"Alice","mes":0,"send_date":0}\n', { match: true, chat_items: 0, mes: '[The message is empty]', date: 'iso' }],
        ['headerless', '{"name":"Alice","mes":"First"}\n{"name":"Alice","mes":"Last"}', { match: true, chat_items: 1, mes: 'Last', date: 'iso' }],
        ['blank-lines', '{"chat_metadata":{}}\r\n\r\n{"name":"Alice","mes":"Last"}\r\n', { match: true, chat_items: 2, mes: 'Last', date: 'iso' }],
        ['trailing-blank', '{"name":"Alice","mes":"Last"}\n\n', { match: false, chat_items: 0, mes: '[The chat is empty]', date: 'numeric' }],
        ['unknown-row', '{"chat_metadata":{}}\n{"opaque":true}\n', { match: true, chat_items: 0, mes: '[The message is empty]', date: 'numeric' }],
        ['one-kib', '{"name":"Alice","mes":"Large"}'.padEnd(1024, ' '), { match: true, chat_items: 0, mes: 'Large', date: 'iso' }],
    ])('both native history brief adapters preserve source summary semantics for %s', async (name, content, { date, ...expected }) => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: '' } });
        createChat(f.session, 'alice', name, 'Greeting', 'Alice');
        const file = path.join(f.directories.chats, 'alice', `${name}.jsonl`);
        fs.writeFileSync(file, content);
        fs.utimesSync(file, new Date('2025-01-02T03:04:05.123Z'), new Date('2025-01-02T03:04:05.789Z'));
        const stat = fs.statSync(file), before = fs.readFileSync(file);
        const last_mes = date === 'numeric' ? stat.mtimeMs : date === 'iso' ? new Date(Math.round(stat.mtimeMs)).toISOString() : expected.last_mes;
        for (const adapter of [f.api, createNativeChatApi(f.host)]) {
            expect(await adapter.getChatHistoryBrief('Alice')).toEqual([{
                ...expected, last_mes, file_id: name, file_name: `${name}.jsonl`,
                file_size: stat.size === 1024 ? '1KB' : `${stat.size}B`, ch_name: 'Alice', avatar_url: 'alice.png',
            }]);
            expect(await adapter.getChatHistoryBrief('missing')).toBeNull();
            for (const current of [undefined, '', null, false, 0]) {
                expect(await adapter.getChatHistoryBrief(current)).toEqual(await adapter.getChatHistoryBrief('Alice'));
            }
        }
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each(['{bad', 'null', '[]', '{"name":"Alice"}\n{broken', Buffer.from([0xff])])('history briefs reject corrupt files without silently summarizing partial rows: %s', async content => {
        const f = fixture();
        await f.api.createCharacter('alice', { ...sourceCharacter, name: 'Alice' });
        createChat(f.session, 'alice', 'broken', 'Greeting', 'Alice');
        const file = path.join(f.directories.chats, 'alice', 'broken.jsonl');
        fs.writeFileSync(file, content);
        const before = fs.readFileSync(file);
        for (const adapter of [f.api, createNativeChatApi(f.host)]) await expect(adapter.getChatHistoryBrief('Alice')).rejects.toMatchObject({ status: 422, code: 'storage' });
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each(['owner', 'selection'])('both history brief adapters fence pending current lookup after %s loss', async change => {
        const f = fixture();
        await f.api.createCharacter('alice', { ...sourceCharacter, name: 'Alice' });
        createChat(f.session, 'alice', 'main', 'Greeting', 'Alice');
        for (const adapter of [f.api, createNativeChatApi(f.host)]) {
            f.restoreOwner(); f.select({ characterId: 'alice', chatId: 'main' });
            const pending = adapter.getChatHistoryBrief('current');
            if (change === 'owner') f.loseOwner();
            else f.select({ characterId: 'other', chatId: 'main' });
            await expect(pending).rejects.toThrow(/owner lost|changed/);
        }
    });

    test('history briefs reject oversized files, line counts and catalogs without changing them', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', { ...sourceCharacter, name: 'Alice' });
        createChat(f.session, 'alice', 'large', 'Greeting', 'Alice');
        const directory = path.join(f.directories.chats, 'alice'), file = path.join(directory, 'large.jsonl');
        fs.truncateSync(file, 8 * 1024 * 1024 + 1);
        for (const adapter of [f.api, createNativeChatApi(f.host)]) await expect(adapter.getChatHistoryBrief('Alice')).rejects.toMatchObject({ status: 413 });
        fs.writeFileSync(file, '{"name":"Alice","mes":"One"}\n'.repeat(10002));
        for (const adapter of [f.api, createNativeChatApi(f.host)]) await expect(adapter.getChatHistoryBrief('Alice')).rejects.toThrow('exceeds 10000 messages');
        fs.writeFileSync(file, '');
        for (let index = 0; index < 512; index++) fs.writeFileSync(path.join(directory, `${index}.jsonl`), '');
        for (const adapter of [f.api, createNativeChatApi(f.host)]) await expect(adapter.getChatHistoryBrief('Alice')).rejects.toThrow('exceeds 512 files');
        expect(fs.readdirSync(directory)).toHaveLength(513);
    });

    test('history briefs enforce the aggregate read budget before returning partial summaries', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', { ...sourceCharacter, name: 'Alice' });
        createChat(f.session, 'alice', 'main', 'Greeting', 'Alice');
        const directory = path.join(f.directories.chats, 'alice');
        const content = JSON.stringify({ name: 'Alice', mes: 'Large' }).padEnd(8 * 1024 * 1024, ' ');
        for (let index = 0; index < 4; index++) fs.writeFileSync(path.join(directory, `z-${index}.jsonl`), content);
        for (const adapter of [f.api, createNativeChatApi(f.host)]) await expect(adapter.getChatHistoryBrief('Alice')).rejects.toThrow('exceeds 32 MiB');
    });

    test('accepts source-style object maps and empty inputs for character chat history', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', { ...sourceCharacter, name: 'Alice' });
        createChat(f.session, 'alice', 'history-a', 'earlier', 'Alice');
        createChat(f.session, 'alice', 'history-z', 'later', 'Alice');

        await expect(f.api.getChatHistoryDetail()).resolves.toEqual({});
        await expect(f.api.getChatHistoryDetail(null)).resolves.toEqual({});
        await expect(f.api.getChatHistoryDetail([{ file_name: 'absent.jsonl', avatar_url: 'missing.png' }])).resolves.toEqual({});
        const details = await f.api.getChatHistoryDetail({
            newer: { file_name: 'history-z.jsonl', avatar_url: 'alice.png' },
            older: { file_name: 'history-a.jsonl', character_name: 'Alice' },
            ignored: { file_name: '' },
        });
        expect(Object.keys(details)).toEqual(['history-z.jsonl', 'history-a.jsonl']);
        expect(details['history-z.jsonl']).toMatchObject([{ name: 'Alice', mes: 'later' }]);
        expect(details['history-a.jsonl']).toMatchObject([{ name: 'Alice', mes: 'earlier' }]);
    });

    test.each([false, true])('resource character history shifts the first raw file row with an unrelated active group; header=%s', async header => {
        const f = fixture();
        await f.api.createCharacter('alice', { ...sourceCharacter, name: 'Alice' });
        createChat(f.session, 'alice', 'independent', 'Greeting', 'Alice');
        const file = path.join(f.directories.chats, 'alice', 'independent.jsonl');
        const messages = [{ mes: 'First', opaque: 1 }, { mes: 'Second', opaque: 2 }];
        const rows = header ? [{ chat_metadata: {}, opaque_header: true }, ...messages] : messages;
        fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n'));
        const before = fs.readFileSync(file);
        f.select({ groupId: 'unrelated', chatId: 'not-this-file' });
        expect(await f.api.getChatHistoryDetail([{ file_name: 'independent.jsonl', avatar_url: 'alice.png' }])).toEqual({ 'independent.jsonl': header ? messages : messages.slice(1) });
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('reads character history through both real native script APIs while a group is selected', async () => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: '' } });
        createChat(f.session, 'alice', 'independent', 'Greeting', 'Alice');
        const file = path.join(f.directories.chats, 'alice', 'independent.jsonl');
        fs.writeFileSync(file, [{ name: 'Alice', mes: 'Dropped' }, { name: 'Alice', mes: 'Retained', opaque: true }].map(row => JSON.stringify(row)).join('\n'));
        saveGroup(f.session, { groupId: 'club', group: { name: 'Club', members: ['alice.png'], chats: ['shared'], chat_id: 'shared' } });
        const groupFile = path.join(f.directories.groupChats, 'shared.jsonl');
        const groupRows = [{ mes: 'Group zero', name: 'Alice' }];
        fs.writeFileSync(groupFile, groupRows.map(row => JSON.stringify(row)).join('\n'));
        const before = fs.readFileSync(file), groupBefore = fs.readFileSync(groupFile), settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'history-probe', name: 'History probe', enabled: true, data: {},
            content: `eventOn('history-probe', async () => {
                const input = [{ file_name: 'independent.jsonl', avatar_url: 'alice.png' }];
                const direct = await getChatHistoryDetail(input);
                const raw = await RawCharacter.getChatsFromFiles(input);
                const group = await getChatHistoryDetail([{ file_name: 'shared' }], true);
                const brief = await getChatHistoryBrief('Alice');
                replaceVariables({ direct, raw, group, brief }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, { groupId: 'club', chatId: 'shared' });
            await runtime.emit('history-probe');
            const expected = { 'independent.jsonl': [{ name: 'Alice', mes: 'Retained', opaque: true }] };
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ direct: expected, raw: expected, group: { shared: groupRows }, brief: [{ match: true, file_id: 'independent', file_name: 'independent.jsonl', file_size: `${before.length}B`, chat_items: 1, mes: 'Retained', last_mes: new Date(Math.round(fs.statSync(file).mtimeMs)).toISOString(), ch_name: 'Alice', avatar_url: 'alice.png' }] });
            expect(fs.readFileSync(file)).toEqual(before);
            expect(fs.readFileSync(groupFile)).toEqual(groupBefore);
        } finally { await runtime.stop(); }
    });

    test('reads group history details through the native resource adapter', async () => {
        const f = fixture();
        saveGroup(f.session, { groupId: 'club', group: { name: 'Club', members: ['alice.png'], chats: ['shared'], chat_id: 'shared' } });
        const rows = [
            { chat_metadata: { topic: 'reading' }, user_name: 'Test user', character_name: 'Club' },
            { name: 'Test user', is_user: true, mes: 'Group message' },
        ];
        fs.writeFileSync(path.join(f.directories.groupChats, 'shared.jsonl'), `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);

        await expect(f.api.getChatHistoryDetail([{ file_name: 'shared' }], true))
            .resolves.toEqual({ shared: rows });
    });

    test('group history preserves exact IDs ending in jsonl rather than aliasing another attached file', async () => {
        const f = fixture();
        const ids = ['shared', 'shared.jsonl'];
        saveGroup(f.session, { groupId: 'club', group: { name: 'Club', members: [], chats: ids, chat_id: 'shared' } });
        const files = ids.map((id, index) => {
            const file = path.join(f.directories.groupChats, `${id}.jsonl`), rows = [{ name: 'Historical member', mes: `Distinct history ${index}` }];
            const bytes = JSON.stringify(rows[0]) + '\r\n'; fs.writeFileSync(file, bytes);
            return { file, rows, bytes };
        });
        for (const adapter of [f.api, createNativeChatApi(f.host)]) {
            expect(await adapter.getChatHistoryDetail(ids.map(file_name => ({ file_name })), true)).toEqual({ shared: files[0].rows, 'shared.jsonl': files[1].rows });
        }
        for (const { file, bytes } of files) expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    });

    test('omits missing history transcripts while rejecting malformed rows', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', { ...sourceCharacter, name: 'Alice' });
        createChat(f.session, 'alice', 'broken', 'valid row', 'Alice');
        const file = path.join(f.directories.chats, 'alice', 'broken.jsonl');
        fs.appendFileSync(file, '{"mes":\n');

        await expect(f.api.getChatHistoryDetail([
            { file_name: 'broken.jsonl', avatar_url: 'alice.png' },
        ])).rejects.toMatchObject({ status: 422, code: 'storage' });
        await expect(f.api.getChatHistoryDetail([
            { file_name: 'missing.jsonl', avatar_url: 'alice.png' },
        ])).resolves.toEqual({});
    });

 
    test.each(['createPreset', 'createOrReplacePreset'])('%s exposes source default prompt names to Helper predicate and updater consumers', async method => {
        const f = fixture(), name = `Default names ${method}`;
        const names = [
            'World Info (before) - 角色定义之前', 'Persona Description - 玩家描述',
            'Char Description - 角色描述', 'Char Personality - 角色性格', 'Scenario - 情景',
            'World Info (after) - 角色定义之后', 'Chat Examples - 对话示例', 'Chat History - 聊天记录',
        ];
        expect(f.api.default_preset.prompts.map(prompt => prompt.name)).toEqual(names);
        expect(await f.api[method](name)).toBe(true);
        expect(f.api.getPreset(name).prompts.map(prompt => prompt.name)).toEqual(names);
        const updated = await f.api.updatePresetWith(name, preset => {
            const description = preset.prompts.find(prompt => prompt.name === 'Char Description - 角色描述');
            expect(description).toBeDefined();
            expect(f.api.isPresetPlaceholderPrompt(description)).toBe(true);
            expect(f.api.isPresetSystemPrompt(description)).toBe(false);
            expect(f.api.isPresetNormalPrompt(description)).toBe(false);
            description.enabled = false;
            return preset;
        });
        expect(updated.prompts.find(prompt => prompt.id === 'charDescription').enabled).toBe(false);
        expect(f.api.getPreset(name)).toEqual(updated);
        expect(f.api.default_preset.prompts.find(prompt => prompt.id === 'charDescription').enabled).toBe(true);
        const defaults = f.api.default_preset;
        defaults.settings.temperature = 0.31;
        defaults.prompts.find(prompt => prompt.id === 'charDescription').enabled = false;
        defaults.extensions.customDefault = { retained: true };
        f.api.default_preset = { ...defaults, settings: { ...defaults.settings, temperature: 0.99 } };
        expect(await f.api[method](`${name} customized`, undefined)).toBe(true);
        expect(f.api.getPreset(`${name} customized`)).toEqual({ ...defaults, extensions: { ...defaults.extensions, regex_scripts: [] } });
    });

    test.each(['Named default reset', 'in_use'].flatMap(name => ['replacePreset', 'updatePresetWith'].map(method => [name, method])))('%s %s preserves source undefined defaults and return values', async (name, method) => {
        const f = fixture(), preset = structuredClone(f.api.default_preset);
        preset.settings.temperature = 0.25;
        preset.prompts = [];
        preset.extensions.future_extension = { remove: true };
        await f.api.createPreset('Named default reset', preset);
        const file = path.join(f.directories.openAI_Settings, 'Named default reset.json');
        const namedBytes = fs.readFileSync(file);
        if (name === 'in_use') {
            const settings = readSettings(f.directories);
            Object.assign(settings.oai_settings, JSON.parse(namedBytes));
            writeSettings(f.directories, settings);
        }
        const originalSettings = readSettings(f.directories);
        f.api.default_preset.settings.temperature = 0.31;
        f.api.default_preset.extensions.customDefault = { retained: true };
        let observed;
        const returned = method === 'updatePresetWith'
            ? await f.api.updatePresetWith(name, value => { observed = value; return undefined; })
            : await f.api.replacePreset(name, undefined);
        expect(returned).toBeUndefined();
        if (method === 'updatePresetWith') expect(observed.settings.temperature).toBe(0.25);
        expect(f.api.getPreset(name)).toEqual({
            ...f.api.default_preset,
            extensions: { ...f.api.default_preset.extensions, regex_scripts: [] },
        });
        const savedSettings = readSettings(f.directories);
        if (name === 'in_use') {
            expect(fs.readFileSync(file)).toEqual(namedBytes);
            expect(savedSettings.oai_settings).toMatchObject({ temp_openai: 0.31, preset_settings_openai: 'test', chat_completion_source: 'openai', openai_model: 'test-model' });
            const untouched = structuredClone(savedSettings);
            untouched.oai_settings = originalSettings.oai_settings;
            expect(untouched).toEqual(originalSettings);
        } else expect(savedSettings).toEqual(originalSettings);
        await expect(f.api.replacePreset('Missing default reset', undefined)).rejects.toThrow();
        expect(f.api.getPresetNames()).not.toContain('Missing default reset');
    });

    test.each(['Named updater', 'in_use'].flatMap(name => ['sync', 'async', 'callable thenable'].map(mode => [name, mode])))('%s source preset updater %s rejects null instead of converting it to an empty object', async (name, mode) => {
        const f = fixture();
        await f.api.createPreset('Named updater');
        const file = path.join(f.directories.openAI_Settings, 'Named updater.json'), bytes = fs.readFileSync(file), settingsFile = path.join(f.directories.root, 'settings.json'), settings = fs.readFileSync(settingsFile);
        await expect(f.api.updatePresetWith(name, input => {
            input.prompts.splice(0); input.settings.temperature = 0.17;
            return mode === 'sync' ? null : mode === 'async' ? Promise.resolve(null) : Object.assign(() => {}, { then(resolve) { resolve(null); } });
        })).rejects.toThrow(TypeError);
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(fs.readFileSync(settingsFile)).toEqual(settings);
    });

    test.each(['Named callable updater', 'in_use'])('%s source preset updater preserves a callable payload and its fields', async name => {
        const f = fixture();
        await f.api.createPreset('Named callable updater');
        const patch = Object.assign(() => {}, structuredClone(f.api.default_preset));
        patch.settings.temperature = 0.43;
        patch.prompts = [{ id: 'main', name: 'Changed', enabled: true, role: 'system', content: 'Saved callable result' }];
        const returned = await f.api.updatePresetWith(name, () => patch);
        expect(returned).toBe(patch);
        expect(f.api.getPreset(name)).toMatchObject({ settings: { temperature: 0.43 }, prompts: [{ id: 'main', content: 'Saved callable result' }] });
    });

    test('source preset updater null failure and undefined reset run through a real saved Helper script', async () => {
        const f = fixture();
        await f.api.createPreset('Script updater', { ...structuredClone(f.api.default_preset), prompts: [] });
        const settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'source-preset-result', name: 'Source preset result', enabled: true, data: {},
            content: `eventOn('source-preset-result', async () => {
                let caught = false;
                try { await updatePresetWith('Script updater', async () => null); }
                catch (error) { caught = error.name === 'TypeError'; }
                const unchanged = getPreset('Script updater').prompts;
                const result = await updatePresetWith('Script updater', () => undefined);
                replaceVariables({ caught, unchanged, reset: getPreset('Script updater').prompts, returnedUndefined: result === undefined }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('source-preset-result');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ caught: true, unchanged: [], reset: f.api.default_preset.prompts, returnedUndefined: true });
        } finally { await runtime.stop(); }
    });

    test.each(['Named null', 'Private null', 'in_use'])('%s preserves explicit null sampling writes and projects them as zero on reread', async name => {
        const f = fixture(), named = name === 'in_use' ? 'Named null' : name;
        await f.api.createPreset(named);
        const file = path.join(f.directories.openAI_Settings, `${named}.json`);
        if (name === 'Private null') {
            const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
            raw.api_key = 'held-named-key'; fs.writeFileSync(file, JSON.stringify(raw));
        }
        const namedBefore = fs.readFileSync(file), settingsBefore = readSettings(f.directories);
        const returned = await f.api.setPreset(name, { settings: { temperature: null, top_p: null } });
        expect(returned.settings).toMatchObject({ temperature: null, top_p: null });
        expect(f.api.getPreset(name).settings).toMatchObject({ temperature: 0, top_p: 0 });
        if (name === 'in_use') {
            const saved = readSettings(f.directories);
            expect(saved.oai_settings).toMatchObject({ temp_openai: null, top_p_openai: null, preset_settings_openai: settingsBefore.oai_settings.preset_settings_openai, chat_completion_source: settingsBefore.oai_settings.chat_completion_source, openai_model: settingsBefore.oai_settings.openai_model });
            expect({ ...saved, oai_settings: null }).toEqual({ ...settingsBefore, oai_settings: null });
            expect(fs.readFileSync(file)).toEqual(namedBefore);
        } else {
            expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ temperature: null, temp_openai: null, top_p: null, top_p_openai: null, ...(name === 'Private null' ? { api_key: 'held-named-key' } : {}) });
            expect(readSettings(f.directories)).toEqual(settingsBefore);
        }
        const created = structuredClone(f.api.default_preset); created.settings.temperature = null;
        expect(await f.api.createPreset(`${named} created`, created)).toBe(true);
        expect(f.api.getPreset(`${named} created`).settings.temperature).toBe(0);
        expect(JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, `${named} created.json`), 'utf8')).temperature).toBeNull();
    });

    test('projects existing named preset settings with source Number and Boolean semantics before updater arithmetic', async () => {
        const f = fixture(), name = 'Projected settings';
        await f.api.createPreset(name);
        const file = path.join(f.directories.openAI_Settings, `${name}.json`);
        const raw = { ...JSON.parse(fs.readFileSync(file, 'utf8')),
            openai_max_context: '4096', openai_max_tokens: '128', n: '2', temperature: '0.5',
            frequency_penalty: '0', presence_penalty: '-0.5', repetition_penalty: '1.25',
            top_p: '0.75', min_p: '0.1', top_k: '12', top_a: '0.2', seed: '7',
            stream_openai: 'false', squash_system_messages: 0, show_thoughts: 1, request_images: '0',
            function_calling: 0, enable_web_search: 'false', image_inlining: 'false', inline_image_quality: 'low',
            video_inlining: [], names_behavior: ' 1 ', wrap_in_quotes: 'false', native_only: { keep: true },
        };
        fs.writeFileSync(file, JSON.stringify(raw));
        const bytes = fs.readFileSync(file), settingsBefore = readSettings(f.directories);
        const expected = {
            max_context: 4096, max_completion_tokens: 128, reply_count: 2, temperature: 0.5,
            frequency_penalty: 0, presence_penalty: -0.5, repetition_penalty: 1.25,
            top_p: 0.75, min_p: 0.1, top_k: 12, top_a: 0.2, seed: 7,
            should_stream: true, squash_system_messages: false, request_thoughts: true, request_images: true,
            enable_function_calling: false, enable_web_search: true, allow_sending_images: 'low',
            allow_sending_videos: true, character_name_prefix: 'completion', wrap_user_messages_in_quotes: true,
        };
        expect(f.api.getPreset(name).settings).toMatchObject(expected);
        expect(fs.readFileSync(file)).toEqual(bytes);
        let observed;
        const updated = await f.api.updatePresetWith(name, preset => {
            observed = structuredClone(preset.settings);
            preset.settings.temperature += 0.25;
            return preset;
        });
        expect(observed).toMatchObject(expected);
        expect(updated.settings.temperature).toBe(0.75);
        expect(f.api.getPreset(name).settings).toEqual(updated.settings);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ temperature: 0.75, n: 2, seed: 7, stream_openai: true, wrap_in_quotes: true, native_only: { keep: true } });
        expect(readSettings(f.directories)).toEqual(settingsBefore);
        const inspected = readNativePreset(f.session, 'chat-completion', name), saved = fs.readFileSync(file);
        for (const [field, value] of Object.entries({ temperature: '0.25', top_a: '0.2', repetition_penalty: '1.25', n: '2', seed: '7' })) {
            expect(() => saveTavernHelperSourcePreset(f.session, name, { ...inspected.preset, [field]: value }, inspected.revision)).toThrow(`${field} must be a finite number.`);
            expect(fs.readFileSync(file)).toEqual(saved);
        }
        for (const field of ['stream_openai', 'squash_system_messages', 'show_thoughts', 'request_images', 'function_calling', 'enable_web_search']) {
            expect(() => saveTavernHelperSourcePreset(f.session, name, { ...inspected.preset, [field]: 'false' }, inspected.revision)).toThrow(`${field} must be boolean.`);
            expect(fs.readFileSync(file)).toEqual(saved);
        }
    });

    test.each(['Legacy enum', 'in_use'].flatMap(name => [
        [undefined, true, 'undefined', 'undefined'], [null, true, 'null', 'null'],
        [false, true, 'false', 'false'], [0, true, '0', '0'], ['high', true, 'high', 'high'],
        [null, false, 'null', 'disabled'],
    ].map(values => [name, ...values])))('%s projects legacy enum %p with images %p through source String conversion', async (name, value, images, effort, quality) => {
        const f = fixture();
        await f.api.createPreset('Legacy enum');
        const file = path.join(f.directories.openAI_Settings, 'Legacy enum.json');
        const raw = { ...JSON.parse(fs.readFileSync(file, 'utf8')), reasoning_effort: value, image_inlining: images, inline_image_quality: value, native_only: { keep: true } };
        if (name === 'in_use') {
            const settings = readSettings(f.directories);
            Object.assign(settings.oai_settings, raw);
            writeSettings(f.directories, settings);
        } else fs.writeFileSync(file, JSON.stringify(raw));
        const namedBefore = fs.readFileSync(file), settingsBefore = readSettings(f.directories);
        const expected = { reasoning_effort: effort, allow_sending_images: quality };
        expect(f.api.getPreset(name).settings).toMatchObject(expected);
        expect(fs.readFileSync(file)).toEqual(namedBefore);
        expect(readSettings(f.directories)).toEqual(settingsBefore);
        const updated = await f.api.updatePresetWith(name, preset => {
            expect(preset.settings).toMatchObject(expected);
            preset.settings.reasoning_effort = 'auto';
            preset.settings.allow_sending_images = 'high';
            return preset;
        });
        expect(updated.settings).toMatchObject({ reasoning_effort: 'auto', allow_sending_images: 'high' });
        const saved = name === 'in_use' ? readSettings(f.directories).oai_settings : JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(saved).toMatchObject({ reasoning_effort: 'auto', image_inlining: true, inline_image_quality: 'high', native_only: { keep: true } });
        if (name === 'in_use') expect(fs.readFileSync(file)).toEqual(namedBefore);
        else expect(readSettings(f.directories)).toEqual(settingsBefore);
    });
    test.each([[undefined, undefined], [73, undefined], ['invalid', undefined], [-1, 'none'], [null, 'default'], [' 1 ', 'completion']])('projects legacy name-prefix code %p without inventing a default and round-trips its source mapping', async (code, prefix) => {
        const f = fixture(), name = 'Legacy prefix';
        await f.api.createPreset(name);
        const file = path.join(f.directories.openAI_Settings, `${name}.json`);
        const raw = { ...JSON.parse(fs.readFileSync(file, 'utf8')), names_behavior: code, native_only: { keep: true } };
        fs.writeFileSync(file, JSON.stringify(raw));
        const before = fs.readFileSync(file), settingsBefore = readSettings(f.directories);
        expect(f.api.getPreset(name).settings.character_name_prefix).toBe(prefix);
        expect(fs.readFileSync(file)).toEqual(before);
        await f.api.updatePresetWith(name, preset => {
            expect(preset.settings.character_name_prefix).toBe(prefix);
            preset.settings.temperature = 0.25;
            return preset;
        });
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(saved).toMatchObject({ temperature: 0.25, native_only: { keep: true } });
        if (prefix === undefined) expect(saved).not.toHaveProperty('names_behavior');
        else expect(saved.names_behavior).toBe(Number(code));
        expect(f.api.getPreset(name).settings.character_name_prefix).toBe(prefix);
        expect(readSettings(f.directories)).toEqual(settingsBefore);
    });

    test('projects active preset settings from current aliases without falling back over explicit null values', async () => {
        const f = fixture(), settings = readSettings(f.directories);
        Object.assign(settings.oai_settings, {
            temp_openai: '0.25', temperature: 1.5, freq_pen_openai: null, frequency_penalty: 1.25,
            top_p_openai: '0.75', top_p: 0.1, n: '3', seed: '0', names_behavior: ' 2 ',
            stream_openai: 'false', show_thoughts: 'false', wrap_in_quotes: 'false',
            max_context_unlocked: false, image_inlining: false, inline_image_quality: 'high',
        });
        writeSettings(f.directories, settings);
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        expect(f.api.getPreset('in_use').settings).toMatchObject({ temperature: 0.25, frequency_penalty: 0, top_p: 0.75, reply_count: 3, seed: 0, character_name_prefix: 'content', should_stream: true, request_thoughts: true, wrap_user_messages_in_quotes: true });
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
        const updated = await f.api.updatePresetWith('in_use', preset => {
            preset.settings.temperature += 0.25;
            return preset;
        });
        expect(updated.settings.temperature).toBe(0.5);
        const saved = readSettings(f.directories);
        expect(saved.oai_settings).toMatchObject({ temp_openai: 0.5, frequency_penalty: 1.25, freq_pen_openai: 0, top_p_openai: 0.75, n: 3, seed: 0, names_behavior: 2, stream_openai: true, show_thoughts: true, wrap_in_quotes: true, chat_completion_source: 'openai', openai_model: 'test-model', max_context_unlocked: true, image_inlining: false, inline_image_quality: 'auto' });
        expect(saved.future_setting).toEqual(settings.future_setting);
    });

    test.each(['replacePreset', 'createOrReplacePreset', 'updatePresetWith', 'setPreset'])('%s normalizes unchanged active public settings before subsequent generation consumes them', async method => {
        const f = fixture(), settings = readSettings(f.directories);
        Object.assign(settings.oai_settings, { temp_openai: null, temperature: 1.5, top_p_openai: null, top_p: 0.8, freq_pen_openai: null, frequency_penalty: -0.3, n: '2', stream_openai: 'false', names_behavior: ' 2 ' });
        writeSettings(f.directories, settings);
        const file = path.join(f.directories.root, 'settings.json'), bytes = fs.readFileSync(file), before = f.api.getPreset('in_use');
        expect(before.settings).toMatchObject({ temperature: 0, top_p: 0, frequency_penalty: 0, reply_count: 2, should_stream: true, character_name_prefix: 'content' });
        expect(fs.readFileSync(file)).toEqual(bytes);
        await f.api[method]('in_use', method === 'updatePresetWith' ? value => value : method === 'setPreset' ? {} : before);
        const saved = readSettings(f.directories);
        expect(saved.oai_settings).toMatchObject({ temp_openai: 0, top_p_openai: 0, freq_pen_openai: 0, temperature: 1.5, top_p: 0.8, frequency_penalty: -0.3, n: 2, stream_openai: true, names_behavior: 2 });
        expect(buildProviderRequest({ ...f.session, settings: saved }, [{ role: 'user', content: 'Next request' }])).toMatchObject({ temperature: 0, top_p: 0, frequency_penalty: 0 });
        expect(f.api.getPreset('in_use').settings).toEqual(before.settings);
        const unrelated = { ...saved, oai_settings: settings.oai_settings };
        expect(unrelated).toEqual(settings);
    });

    test('rejects non-finite preset settings on reads and before invoking an updater without rewriting legacy files', async () => {
        const f = fixture(), name = 'Invalid projection';
        await f.api.createPreset(name);
        const file = path.join(f.directories.openAI_Settings, `${name}.json`);
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const value of ['NaN', 'Infinity', { invalid: true }]) {
            fs.writeFileSync(file, JSON.stringify({ ...raw, temperature: value }));
            const before = fs.readFileSync(file);
            let invoked = false;
            expect(() => f.api.getPreset(name)).toThrow("Preset setting 'temperature' must project to a finite number.");
            await expect(f.api.updatePresetWith(name, preset => { invoked = true; return preset; })).rejects.toThrow("Preset setting 'temperature' must project to a finite number.");
            expect(invoked).toBe(false);
            expect(fs.readFileSync(file)).toEqual(before);
        }
    });

    test('preset render options refresh only committed active presets and reject invalid options before writes', async () => {
        const f = fixture();
        f.host.renderPresetManager = jest.fn(debounced => {
            expect(f.api.getPreset('in_use').settings.temperature).toBe(0.7);
            return debounced;
        });
        const active = f.api.getPreset('in_use');
        active.settings.temperature = 0.7;
        await f.api.replacePreset('in_use', active, { render: 'immediate' });
        expect(f.host.renderPresetManager).toHaveBeenCalledWith(false);
        f.host.renderPresetManager.mockClear();
        await f.api.updatePresetWith('in_use', value => value);
        expect(f.host.renderPresetManager).toHaveBeenCalledWith(true);
        f.host.renderPresetManager.mockClear();
        await f.api.updatePresetWith('in_use', value => value, { render: 'none' });
        expect(f.host.renderPresetManager).not.toHaveBeenCalled();
        await f.api.createPreset('Named render', active);
        expect(f.host.renderPresetManager).not.toHaveBeenCalled();
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        let invoked = false;
        await expect(f.api.updatePresetWith('in_use', value => { invoked = true; return value; }, { render: 'invalid' })).rejects.toThrow(TypeError);
        expect(invoked).toBe(false);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
    });
    test('passes Worldbook render options to the connected native editor after persistence', async () => {
        const f = fixture();
        f.host.reloadWorldInfoEditor = jest.fn();
        await f.api.createWorldbook('Empty render', []);
        expect(f.host.reloadWorldInfoEditor).not.toHaveBeenCalled();
        await f.api.createWorldbook('Rendered', [sourceWorldbookEntry]);
        expect(f.host.reloadWorldInfoEditor).toHaveBeenCalledWith('Rendered', false, true);
        f.host.reloadWorldInfoEditor.mockClear();
        await f.api.replaceWorldbook('Rendered', [sourceWorldbookEntry], { render: 'immediate' });
        expect(f.host.reloadWorldInfoEditor).toHaveBeenCalledWith('Rendered', false, false);
        f.host.reloadWorldInfoEditor.mockClear();
        await f.api.updateWorldbookWith('Rendered', entries => entries, { render: 'debounced' });
        expect(f.host.reloadWorldInfoEditor).toHaveBeenCalledWith('Rendered', false, true);
        f.host.reloadWorldInfoEditor.mockClear();
        await expect(f.api.replaceWorldbook('Rendered', [], { render: 'invalid' })).rejects.toThrow(TypeError);
        expect(f.host.reloadWorldInfoEditor).not.toHaveBeenCalled();
    });

    test('legacy Lorebook entry writes request a debounced native editor refresh after publication', async () => {
        const f = fixture();
        await f.api.createLorebook('Lore refresh');
        f.host.reloadWorldInfoEditor = jest.fn();
        await f.api.replaceLorebookEntries('Lore refresh', [{ uid: 1, comment: 'Entry', content: 'Text', key: ['word'] }]);
        expect(f.host.reloadWorldInfoEditor).toHaveBeenCalledWith('Lore refresh', false, true);
        expect((await f.api.getLorebookEntries('Lore refresh'))[0]).toMatchObject({ uid: 1, comment: 'Entry', content: 'Text' });
    });

    test('round-trips named preset prompts, opaque extensions, World Info, and lorebook entries', async () => {
        const f = fixture();
        const preset = structuredClone(f.api.default_preset);
        preset.extensions.future_extension = { kept: true };
        preset.prompts_unused.push({ id: 'custom-unused', name: 'Custom', enabled: false, content: 'unused', role: 'system', position: { type: 'relative' }, extra: { opaque: 1 } });
        expect(await f.api.createPreset('test', preset)).toBe(true);
        const roundTripPreset = f.api.getPreset('test');
        expect(roundTripPreset.prompts_unused).toContainEqual(expect.objectContaining({ id: 'custom-unused', enabled: false, extra: { opaque: 1 } }));
        expect(roundTripPreset.extensions.future_extension).toEqual({ kept: true });
        expect(roundTripPreset.extensions.regex_scripts).toEqual([]);
        const rule = { id: 'appended-rule', scriptName: 'Appended rule', findRegex: '/before/g', replaceString: 'after', placement: [2], markdownOnly: false, promptOnly: true };
        await f.api.updatePresetWith('test', value => {
            value.extensions.regex_scripts.push(rule);
            return value;
        });
        expect(JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, 'test.json'), 'utf8')).extensions.regex_scripts).toEqual([rule]);
        expect(f.api.getPresetNames()).toContain('test');

        expect(await f.api.createWorldbook('World', [sourceWorldbookEntry])).toBe(true);
        expect((await f.api.getWorldbook('World'))[0]).toMatchObject({ uid: 5, name: 'greeting', content: 'Welcome', extra: { future_entry_field: { preserve: true } } });
        await f.api.updateWorldbookWith('World', entries => entries.map(entry => ({ ...entry, content: 'Revised' })));
        expect((await f.api.getWorldbook('World'))[0]).toMatchObject({ content: 'Revised', extra: { future_entry_field: { preserve: true } } });

        expect(await f.api.createLorebook('Lore')).toBe(true);
        const created = await f.api.createLorebookEntries('Lore', [{ comment: 'entry', content: 'Text', keys: ['word'], enabled: true }]);
        expect(created.new_uids).toHaveLength(1);
        expect(created.entries[0]).toMatchObject({ comment: 'entry', content: 'Text', keys: ['word'], enabled: true });
        expect(await f.api.getLorebookEntries('Lore', { filter: { comment: 'entry' } })).toHaveLength(1);
        expect((await f.api.deleteLorebookEntries('Lore', created.new_uids)).delete_occurred).toBe(true);
    });

    test.each([
        ['createWorldbook', (api, name, entries) => api.createWorldbook(name, entries), false],
        ['createOrReplaceWorldbook', (api, name, entries) => api.createOrReplaceWorldbook(name, entries), true],
        ['replaceWorldbook', (api, name, entries) => api.replaceWorldbook(name, entries), true],
        ['updateWorldbookWith sync', (api, name, entries) => api.updateWorldbookWith(name, () => entries), true],
        ['updateWorldbookWith async', (api, name, entries) => api.updateWorldbookWith(name, async () => entries), true],
        ['updateWorldbookWith callable thenable', (api, name, entries) => api.updateWorldbookWith(name, () => Object.assign(() => {}, { then: resolve => resolve(entries) })), true],
    ])('%s assigns source random and quadratic-collision Worldbook UIDs without mutating input', async (_method, mutate, existing) => {
        const f = fixture(), name = 'Worldbook UID assignment';
        if (existing) await f.api.createWorldbook(name);
        const random = jest.spyOn(_, 'random').mockReturnValue(7);
        const entries = [7, undefined, 7, undefined].map((uid, index) => ({ ...sourceWorldbookEntry, uid, content: `Entry ${index}` }));
        const before = structuredClone(entries);
        await mutate(f.api, name, entries);
        const worldbook = await f.api.getWorldbook(name);
        expect(worldbook.map(entry => entry.uid)).toEqual([7, 8, 12, 21]);
        expect(worldbook.map(entry => entry.content)).toEqual(entries.map(entry => entry.content));
        expect(Object.values(getWorldBook(f.session, name).book.entries).sort((a, b) => a.displayIndex - b.displayIndex).map(entry => [entry.uid, entry.displayIndex])).toEqual([[7, 0], [8, 1], [12, 2], [21, 3]]);
        expect(random.mock.calls).toEqual([[0, 999_999], [0, 999_999]]);
        expect(entries).toEqual(before);
    });

    test('noninteractive creation declines case and accent collisions before touching entries, but exact upsert replaces', async () => {
        const f = fixture(), name = 'Café';
        await f.api.createWorldbook(name, [sourceWorldbookEntry]);
        const before = getWorldBook(f.session, name);
        f.host.emit = jest.fn();
        const entries = [{ get uid() { throw Error('unexpected inspection'); } }];
        expect(await f.api.createWorldbook('CAFE', entries)).toBe(false);
        expect(await f.api.createOrReplaceWorldbook('cafe\u0301', entries)).toBe(false);
        expect(await f.api.createLorebook('')).toBe(false);
        expect(f.host.emit).not.toHaveBeenCalled();
        expect(getWorldBook(f.session, name)).toEqual(before);
        expect(await f.api.createOrReplaceWorldbook(name, [])).toBe(false);
        expect(await f.api.getWorldbook(name)).toEqual([]);
        expect(await f.api.createLorebook('Legacy', entries)).toBe(true);
        expect(await f.api.getLorebookEntries('Legacy')).toEqual([]);
    });

    test.each([{ keys: 'word' }, { keys_secondary: { keys: { word: true } } }])('invalid Worldbook strategy %j cannot silently erase keys', async strategy => {
        const f = fixture(), name = 'Invalid replacement';
        await f.api.createWorldbook(name, [sourceWorldbookEntry]);
        const before = getWorldBook(f.session, name);
        await expect(f.api.replaceWorldbook(name, [{ uid: 5, strategy }])).rejects.toThrow(TypeError);
        expect(getWorldBook(f.session, name)).toEqual(before);
    });

    test('createWorldbookEntries resolves wrapping Worldbook UID collisions in one ordered replacement pass', async () => {
        const f = fixture(), name = 'Worldbook appended UIDs';
        await f.api.createWorldbook(name, [999_999, 0, 4].map(uid => ({ ...sourceWorldbookEntry, uid })));
        const entries = ['First added', 'Second added'].map(content => ({ ...sourceWorldbookEntry, uid: 999_999, content }));
        const before = structuredClone(entries);
        const result = await f.api.createWorldbookEntries(name, entries);
        expect(result.worldbook.map(entry => entry.uid)).toEqual([999_999, 0, 4, 13, 29]);
        expect(result.new_entries).toEqual(result.worldbook.slice(3));
        expect(result.new_entries.map(entry => [entry.uid, entry.content])).toEqual([[13, 'First added'], [29, 'Second added']]);
        expect(await f.api.getWorldbook(name)).toEqual(result.worldbook);
        expect(entries).toEqual(before);
    });

    test.each([
        ['plain', null], ['//', null], ['/a/b/g', null], ['/x/gg', null], ['/x/d', null], ['/x/v', null], ['/[/', null],
        ['/a\\/b/gi', new RegExp('a/b', 'gi')], ['/first\nsecond/m', new RegExp('first\nsecond', 'm')],
    ])('Worldbook keyword %j uses the same source regex grammar in primary and secondary keys', async (keyword, expression) => {
        const f = fixture(), name = 'Worldbook regex keys';
        await f.api.createWorldbook(name, [{ ...sourceWorldbookEntry, strategy: { keys: [keyword], keys_secondary: { keys: [keyword] } } }]);
        const [entry] = await f.api.getWorldbook(name);
        expect(entry.strategy.keys).toEqual([expression ?? keyword]);
        expect(entry.strategy.keys_secondary.keys).toEqual([expression ?? keyword]);
        if (expression) expect(entry.strategy.keys[0]).toBeInstanceOf(RegExp);
        else expect(typeof entry.strategy.keys[0]).toBe('string');
        await f.api.updateWorldbookWith(name, entries => entries);
        expect((await f.api.getWorldbook(name))[0].strategy).toEqual(entry.strategy);
    });

    test('Worldbook keyword serialization uses source lodash string coercion in both key arrays', async () => {
        const f = fixture(), name = 'Worldbook keyword coercion';
        const keys = [null, undefined, new RegExp('a/b', 'gi'), 'literal'];
        await f.api.createWorldbook(name, [{ ...sourceWorldbookEntry, strategy: { keys, keys_secondary: { keys } } }]);
        expect(getWorldBook(f.session, name).book.entries[5]).toMatchObject({ key: ['', '', '/a\\/b/gi', 'literal'], keysecondary: ['', '', '/a\\/b/gi', 'literal'] });
        expect((await f.api.getWorldbook(name))[0].strategy).toMatchObject({ keys: ['', '', new RegExp('a/b', 'gi'), 'literal'], keys_secondary: { keys: ['', '', new RegExp('a/b', 'gi'), 'literal'] } });
    });

    test.each([undefined, null, ''])('Worldbook falsey strategy type %j uses the source constant default', async type => {
        const f = fixture(), name = 'Worldbook default strategy';
        await f.api.createWorldbook(name, [{ ...sourceWorldbookEntry, strategy: { type } }]);
        expect(getWorldBook(f.session, name).book.entries[5]).toMatchObject({ constant: true, selective: false, vectorized: false });
        expect((await f.api.getWorldbook(name))[0].strategy.type).toBe('constant');
    });

    test('deep-merges legacy lorebook patches without truncating arrays or clearing undefined fields', async () => {
        const f = fixture(), name = 'Legacy merge';
        await f.api.createLorebook(name);
        const created = await f.api.createLorebookEntries(name, [
            { comment: 'Target', content: 'Retained content', keys: ['first', 'tail'], filters: ['secondary', 'secondary tail'], probability: 27 },
            { comment: 'Sibling', content: 'Unchanged sibling', keys: ['other'] },
        ]);
        const uid = created.new_uids[0];
        const patched = await f.api.setLorebookEntries(name, [
            { uid, keys: ['replacement'], filters: ['new secondary'], comment: undefined, content: undefined, probability: undefined },
            { uid: 999_999, content: 'Must not create an entry' },
        ]);
        expect(patched).toEqual([
            expect.objectContaining({
                uid, comment: 'Target', content: 'Retained content', probability: 27,
                key: ['replacement', 'tail'], keys: ['replacement', 'tail'],
                filter: ['new secondary', 'secondary tail'], filters: ['new secondary', 'secondary tail'],
            }),
            created.entries[1],
        ]);
        expect(await f.api.setLorebookEntries(name, [{ uid, keys: [], filters: [] }])).toEqual(patched);
        expect(getWorldBook(f.session, name).book.entries[String(uid)]).toMatchObject({
            comment: 'Target', content: 'Retained content', probability: 27,
            key: ['replacement', 'tail'], keysecondary: ['new secondary', 'secondary tail'],
        });
    });

    test.each(['read', 'update', 'append', 'delete'])('modern Worldbook %s uses source stable displayIndex ordering without changing legacy UID enumeration', async action => {
        const f = fixture(), name = 'Source sort';
        const entries = Object.fromEntries([[0, undefined], [1, 5], [2, -2], [3, 5], [4, null], [5, '3'], [6, undefined]].map(([uid, displayIndex]) => [uid, { uid, displayIndex, content: `Entry ${uid}` }]));
        saveWorldBook(f.session, name, { expectedRevision: null, book: { entries } });
        const file = path.join(f.directories.worlds, `${name}.json`), before = fs.readFileSync(file), order = [2, 5, 1, 3, 4, 0, 6];
        expect((await f.api.getWorldbook(name)).map(entry => entry.uid)).toEqual(order);
        expect((await f.api.getLorebookEntries(name)).map(entry => entry.uid)).toEqual([0, 1, 2, 3, 4, 5, 6]);
        expect(fs.readFileSync(file)).toEqual(before);
        let returned;
        if (action === 'update') returned = await f.api.updateWorldbookWith(name, input => {
            expect(input.map(entry => entry.uid)).toEqual(order);
            return input;
        });
        else if (action === 'append') {
            const result = await f.api.createWorldbookEntries(name, [{ ...sourceWorldbookEntry, uid: 10 }]);
            returned = result.worldbook;
            expect(result.new_entries.map(entry => entry.uid)).toEqual([10]);
        } else if (action === 'delete') {
            const observed = [];
            const result = await f.api.deleteWorldbookEntries(name, entry => { observed.push(entry.uid); return entry.uid === 1; });
            expect(observed).toEqual(order);
            expect(result.deleted_entries.map(entry => entry.uid)).toEqual([1]);
            returned = result.worldbook;
        }
        if (action !== 'read') expect(returned.map(entry => entry.uid)).toEqual(action === 'append' ? [...order, 10] : action === 'delete' ? order.filter(uid => uid !== 1) : order);
    });

    test('source Worldbook ordering reaches a real saved Helper script and its updater', async () => {
        const f = fixture(), name = 'Script sort';
        saveWorldBook(f.session, name, { expectedRevision: null, book: { entries: { 0: { uid: 0, content: 'Missing index' }, 1: { uid: 1, displayIndex: 3, content: 'Indexed' }, 2: { uid: 2, displayIndex: 3, content: 'Stable equal' } } } });
        const settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'source-worldbook-order', name: 'Source Worldbook order', enabled: true, data: {},
            content: `eventOn('source-worldbook-order', async () => {
                const read = (await getWorldbook('Script sort')).map(entry => entry.uid);
                const legacy = (await getLorebookEntries('Script sort')).map(entry => entry.uid);
                let updated;
                await updateWorldbookWith('Script sort', entries => { updated = entries.map(entry => entry.uid); return entries; });
                replaceVariables({ read, legacy, updated }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('source-worldbook-order');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ read: [1, 2, 0], legacy: [0, 1, 2], updated: [1, 2, 0] });
        } finally { await runtime.stop(); }
    });

    test('keeps legacy UID enumeration distinct from modern display order and allocates new display indexes after explicit maxima', async () => {
        const f = fixture(), name = 'Legacy order';
        await f.api.createWorldbook(name, [{ ...sourceWorldbookEntry, uid: 9 }, { ...sourceWorldbookEntry, uid: 2 }]);
        expect((await f.api.getLorebookEntries(name)).map(entry => [entry.uid, entry.display_index])).toEqual([[2, 1], [9, 0]]);
        expect((await f.api.getWorldbook(name)).map(entry => entry.uid)).toEqual([9, 2]);
        const additions = [{ content: 'First auto' }, { content: 'Explicit', display_index: 80 }, { content: 'Second auto' }];
        const added = await f.api.createLorebookEntries(name, additions);
        expect(added.new_uids).toEqual([0, 1, 3]);
        expect(added.entries.map(entry => entry.uid)).toEqual([0, 1, 2, 3, 9]);
        expect(added.entries.map(entry => [entry.uid, entry.display_index])).toEqual([[0, 81], [1, 80], [2, 1], [3, 82], [9, 0]]);
        expect(additions).toEqual([{ uid: 0, content: 'First auto' }, { uid: 1, content: 'Explicit', display_index: 80 }, { uid: 3, content: 'Second auto' }]);
        expect((await f.api.getWorldbook(name)).map(entry => entry.uid)).toEqual([9, 2, 1, 0, 3]);
    });

    test.each([
        ['replacement', (api, name, entries) => api.replaceLorebookEntries(name, entries)],
        ['sync updater', (api, name, entries) => api.updateLorebookEntriesWith(name, () => entries)],
        ['async updater', (api, name, entries) => api.updateLorebookEntriesWith(name, async () => entries)],
        ['callable thenable', (api, name, entries) => api.updateLorebookEntriesWith(name, () => Object.assign(() => {}, { then: resolve => resolve(entries) }))],
    ])('legacy lorebook %s applies source random and wrapping quadratic UID allocation without mutating input', async (_kind, mutate) => {
        const f = fixture(), name = 'Legacy collisions';
        await f.api.createLorebook(name);
        const random = jest.spyOn(_, 'random').mockReturnValue(999_999);
        const entries = [999_999, undefined, 999_999, undefined].map((uid, index) => ({ uid, content: `Entry ${index}`, ...(index === 0 ? { display_index: 80 } : {}) }));
        const original = structuredClone(entries);
        await mutate(f.api, name, entries);
        expect(Object.values(getWorldBook(f.session, name).book.entries).sort((a, b) => a.displayIndex - b.displayIndex).map(entry => [entry.uid, entry.displayIndex, entry.content])).toEqual([
            [999_999, 80, 'Entry 0'], [0, 81, 'Entry 1'], [4, 82, 'Entry 2'], [13, 83, 'Entry 3'],
        ]);
        expect(random.mock.calls).toEqual([[0, 999_999], [0, 999_999]]);
        expect(entries).toEqual(original);
    });

    test('legacy lorebook aliases share detached arrays but only modern keys and filters are writable', async () => {
        const f = fixture(), name = 'Legacy aliases';
        await f.api.createLorebook(name);
        await f.api.replaceLorebookEntries(name, [{ uid: 7, keys: ['primary'], filters: ['secondary'], key: ['ignored'], filter: ['ignored'] }]);
        const [entry] = await f.api.getLorebookEntries(name);
        expect(entry.key).toBe(entry.keys);
        expect(entry.filter).toBe(entry.filters);
        entry.key.push('local'); entry.filter.push('local secondary');
        expect((await f.api.getLorebookEntries(name))[0]).toMatchObject({ keys: ['primary'], filters: ['secondary'] });
        const [updated] = await f.api.updateLorebookEntriesWith(name, entries => {
            entries[0].key.push('shared'); entries[0].filter.push('shared secondary');
            entries[0].key = ['ignored reassignment']; entries[0].filter = ['ignored reassignment'];
            return entries;
        });
        expect(updated).toMatchObject({ keys: ['primary', 'shared'], filters: ['secondary', 'shared secondary'] });
        await f.api.replaceLorebookEntries(name, [{ uid: 7, key: ['deprecated only'], filter: ['deprecated only'] }]);
        expect((await f.api.getLorebookEntries(name))[0]).toMatchObject({ keys: [], filters: [] });
    });

    test.each(['sticky', 'cooldown', 'delay'])('legacy lorebook %s retains negative values and explicit null clears a prior timer', async field => {
        const f = fixture(), name = `Legacy ${field}`;
        await f.api.createLorebook(name);
        await f.api.replaceLorebookEntries(name, [{ uid: 7, [field]: -3 }]);
        expect((await f.api.getLorebookEntries(name))[0][field]).toBe(-3);
        expect(getWorldBook(f.session, name).book.entries[7][field]).toBe(-3);
        const [updated] = await f.api.setLorebookEntries(name, [{ uid: 7, [field]: null }]);
        expect(updated[field]).toBeNull();
        expect(getWorldBook(f.session, name).book.entries[7][field]).toBe(0);
    });

    test('legacy lorebook replacement uses its source defaults and drops fields outside its projection', async () => {
        const f = fixture(), name = 'Legacy projection';
        await f.api.createWorldbook(name, [{ ...sourceWorldbookEntry, extra: { retainedOnlyUntilLegacyRewrite: true }, matchPersonaDescription: true }]);
        await f.api.updateLorebookEntriesWith(name, entries => entries);
        const raw = getWorldBook(f.session, name).book.entries[5];
        expect(raw).toMatchObject({ selective: true, addMemo: true, useProbability: true, matchPersonaDescription: false, role: 0 });
        expect(raw).not.toHaveProperty('extra');
        expect(raw).not.toHaveProperty('characterFilter');
        await f.api.replaceLorebookEntries(name, [{ uid: 7, type: 'constant', position: 'after_author_note', depth: null, delay_until_recursion: true, ignored: true }]);
        expect(getWorldBook(f.session, name).book.entries[7]).toMatchObject({ constant: true, vectorized: false, selective: true, position: 3, role: null, depth: 4, delayUntilRecursion: true });
        expect((await f.api.getLorebookEntries(name))[0]).toMatchObject({ delay_until_recursion: true, position: 'after_author_note', depth: null });
        expect(getWorldBook(f.session, name).book.entries[7]).not.toHaveProperty('ignored');
    });

    test('modern sparse reads preserve missing fields until rewrite and decode source numeric enum keys', async () => {
        const f = fixture(), name = 'Modern sparse';
        const entries = { 7: { uid: 7, key: [], keysecondary: [], useProbability: true }, 8: { uid: 8, position: '4', role: '2', selectiveLogic: '3' } };
        expect(await f.api.importRawWorldbook(name, JSON.stringify({ entries }))).toBe(true);
        const [sparse, coded] = await f.api.getWorldbook(name);
        expect(sparse.position).toStrictEqual({ type: undefined, role: 'system', depth: undefined, order: undefined });
        expect(sparse.strategy.keys_secondary.logic).toBeUndefined();
        expect(sparse.recursion).toStrictEqual({ prevent_incoming: undefined, prevent_outgoing: undefined, delay_until: null });
        for (const field of ['name', 'content', 'probability']) expect(sparse[field]).toBeUndefined();
        expect(coded.position).toMatchObject({ type: 'at_depth', role: 'assistant' });
        expect(coded.strategy.keys_secondary.logic).toBe('and_all');
        await f.api.updateWorldbookWith(name, values => values);
        expect(getWorldBook(f.session, name).book.entries[7]).toMatchObject({ position: 4, depth: 4, order: 100, probability: 100 });
    });

    test('legacy lorebook reads do not invent fields missing from a stored entry', async () => {
        const f = fixture(), name = 'Legacy sparse';
        await f.api.createLorebook(name);
        const current = getWorldBook(f.session, name);
        saveWorldBook(f.session, name, { expectedRevision: current.revision, book: { entries: { 7: { content: 'Stored text' } } } });
        const [entry] = await f.api.getLorebookEntries(name);
        expect(entry).toMatchObject({ content: 'Stored text', enabled: true, position: 'at_depth_as_system', depth: null, scan_depth: 'same_as_global', sticky: null });
        for (const field of ['uid', 'display_index', 'comment', 'keys', 'filters', 'order', 'probability', 'logic', 'group', 'delay_until_recursion']) expect(entry[field]).toBeUndefined();
    });

    test('legacy lorebook filters apply source array subset, string substring and strict scalar comparisons', async () => {
        const f = fixture(), name = 'Legacy filtering';
        await f.api.createLorebook(name);
        await f.api.replaceLorebookEntries(name, [
            { uid: 1, content: 'First', comment: 'Number 42', keys: ['first', 'shared'], enabled: true },
            { uid: 2, content: 'Second', comment: 'Other', keys: ['shared'], enabled: false },
        ]);
        expect((await f.api.getLorebookEntries(name, { filter: { keys: ['first'], comment: 42, enabled: true } })).map(entry => entry.uid)).toEqual([1]);
        expect(await f.api.getLorebookEntries(name, { filter: { enabled: 'true' } })).toEqual([]);
        expect((await f.api.getLorebookEntries(name, { filter: { keys: [] } })).map(entry => entry.uid)).toEqual([1, 2]);
        await expect(f.api.getLorebookEntries(name, { filter: { keys: 'first' } })).rejects.toThrow();
        await expect(f.api.getLorebookEntries(name, { filter: null })).rejects.toThrow();
    });

    test('legacy entry filters capture the option before loading but inspect its fields only after the owner check', async () => {
        const f = fixture(), name = 'Filter timing';
        await f.api.createWorldbook(name, [sourceWorldbookEntry]);
        const filter = { uid: -1 }, options = { filter };
        const pending = f.api.getLorebookEntries(name, options);
        options.filter = { uid: -1 };
        filter.uid = sourceWorldbookEntry.uid;
        expect((await pending).map(entry => entry.uid)).toEqual([sourceWorldbookEntry.uid]);
        const inspect = jest.fn(() => 5);
        const cancelled = f.api.getLorebookEntries(name, { filter: Object.defineProperty({}, 'uid', { enumerable: true, get: inspect }) });
        f.loseOwner();
        await expect(cancelled).rejects.toThrow('owner lost');
        expect(inspect).not.toHaveBeenCalled();
    });

    test('legacy lorebook updater yields before invoking a callback and rechecks owner first', async () => {
        const f = fixture(), name = 'Legacy scheduling';
        await f.api.createLorebook(name);
        let phase = 'before';
        const pending = f.api.updateLorebookEntriesWith(name, entries => { entries.push({ uid: 7, content: phase }); return entries; });
        phase = 'after';
        expect((await pending)[0].content).toBe('after');
        const before = getWorldBook(f.session, name), callback = jest.fn(entries => entries);
        const cancelled = f.api.updateLorebookEntriesWith(name, callback);
        f.loseOwner();
        await expect(cancelled).rejects.toThrow('owner lost');
        expect(callback).not.toHaveBeenCalled();
        f.restoreOwner();
        expect(getWorldBook(f.session, name)).toEqual(before);
    });

    test.each([
        ['sync', () => undefined], ['async', async () => undefined],
        ['callable thenable', () => Object.assign(() => {}, { then: resolve => resolve(undefined) })],
    ])('legacy lorebook %s updater rejects undefined instead of clearing the book', async (_kind, updater) => {
        const f = fixture(), name = 'Legacy undefined';
        await f.api.createLorebook(name);
        await f.api.replaceLorebookEntries(name, [{ uid: 7, content: 'Keep' }]);
        const before = getWorldBook(f.session, name);
        await expect(f.api.updateLorebookEntriesWith(name, updater)).rejects.toThrow();
        expect(getWorldBook(f.session, name)).toEqual(before);
    });

    test('legacy lorebook updater retains concurrent writes behind its revision fence', async () => {
        const f = fixture(), name = 'Legacy concurrent';
        await f.api.createLorebook(name);
        const observed = [];
        f.host.emit = async (...args) => observed.push(args);
        const pending = f.api.updateLorebookEntriesWith(name, entries => { entries.push({ uid: 7, content: 'Stale' }); return entries; });
        const current = getWorldBook(f.session, name);
        saveWorldBook(f.session, name, { expectedRevision: current.revision, book: { entries: {}, latest: true } });
        await expect(pending).rejects.toThrow(/changed|conflict/i);
        expect(getWorldBook(f.session, name).book).toEqual({ entries: {}, latest: true });
        expect(observed).toEqual([]);
    });

    test.each([
        ['Named native regex', 'native'], ['in_use', 'native'],
        ['Named Helper regex', 'helper'], ['in_use', 'helper'],
    ])('preserves the source preset regex format boundary for %s (%s)', async (name, format) => {
        const f = fixture(), preset = structuredClone(f.api.default_preset);
        const native = {
            id: 'preset-regex', scriptName: 'Retained matcher', disabled: false,
            findRegex: '/(hello)/gi', replaceString: '<$1>', trimStrings: [' '], placement: [1, 2, 5],
            markdownOnly: true, promptOnly: false, runOnEdit: true, minDepth: 0, maxDepth: 12,
        };
        const visible = {
            id: native.id, script_name: native.scriptName, enabled: true,
            find_regex: native.findRegex, replace_string: native.replaceString, trim_strings: native.trimStrings,
            source: { user_input: true, ai_output: true, slash_command: false, world_info: true, reasoning: false },
            destination: { display: true, prompt: false }, run_on_edit: true, min_depth: 0, max_depth: 12,
        };
        const rule = format === 'native' ? { ...native, substituteRegex: 2, vendor_native: { retain: [1, 2] } } : structuredClone(visible);
        preset.extensions.regex_scripts = [rule];
        const storedName = 'Regex format fixture';
        await f.api.createPreset(storedName, preset);
        const file = path.join(f.directories.openAI_Settings, `${storedName}.json`);
        const created = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (format === 'native') expect(created.extensions.regex_scripts).toEqual([rule]);
        else expect(created.extensions.regex_scripts).toEqual([expect.objectContaining(native)]);
        expect(f.api.getPreset(storedName).extensions.regex_scripts).toEqual([visible]);
        const bytes = fs.readFileSync(file), originalSettings = readSettings(f.directories);
        if (name !== 'in_use') await f.api.createPreset(name);
        rule[format === 'native' ? 'findRegex' : 'find_regex'] = '/(goodbye)/gi';
        await f.api.replacePreset(name, preset);
        const savedSettings = readSettings(f.directories);
        const saved = name === 'in_use' ? savedSettings.oai_settings : JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, `${name}.json`), 'utf8'));
        if (format === 'native') expect(saved.extensions.regex_scripts).toEqual([rule]);
        else expect(saved.extensions.regex_scripts).toEqual([expect.objectContaining({ ...native, findRegex: '/(goodbye)/gi' })]);
        expect(f.api.getPreset(name).extensions.regex_scripts).toEqual([{ ...visible, find_regex: '/(goodbye)/gi' }]);
        expect(savedSettings.extension_settings.preset_allowed_regex).toEqual(originalSettings.extension_settings.preset_allowed_regex);
        expect(savedSettings.oai_settings).toMatchObject({ chat_completion_source: 'openai', openai_model: 'test-model', preset_settings_openai: 'test' });
        if (name === 'in_use') expect(fs.readFileSync(file)).toEqual(bytes);
        else expect(savedSettings).toEqual(originalSettings);
        preset.extensions.regex_scripts = [];
        await f.api.replacePreset(name, preset);
        expect(f.api.getPreset(name).extensions.regex_scripts).toEqual([]);
    });

    test('keeps named preset variables separate from the active runtime scope across setPreset and updaters', async () => {
        const f = fixture(), preset = structuredClone(f.api.default_preset);
        preset.extensions.tavern_helper = { scripts: [], variables: { flag: 1 } };
        await f.api.createPreset('A', preset);
        const settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'preset-variable-audit', name: 'Preset variable audit', enabled: true, data: {},
            content: `eventOn('preset-variable-audit', async () => {
                const loaded = await loadPreset('A');
                const initial = getPreset('in_use').extensions.tavern_helper.variables.flag;
                const set = await setPreset('A', { outside_preset: { ignored: true }, extensions: { tavern_helper: { variables: { flag: 2 } } } });
                const afterSet = {
                    returned: set.extensions.tavern_helper.variables.flag,
                    keys: Object.keys(set),
                    named: getPreset('A').extensions.tavern_helper.variables.flag,
                    active: getPreset('in_use').extensions.tavern_helper.variables.flag,
                };
                let namedUpdaterInput;
                const named = await updatePresetWith('A', value => {
                    namedUpdaterInput = value.extensions.tavern_helper.variables.flag;
                    value.extensions.tavern_helper.variables.flag += 1;
                    return value;
                });
                const afterNamedUpdate = {
                    returned: named.extensions.tavern_helper.variables.flag,
                    named: getPreset('A').extensions.tavern_helper.variables.flag,
                    active: getPreset('in_use').extensions.tavern_helper.variables.flag,
                };
                let activeUpdaterInput;
                const active = await updatePresetWith('in_use', value => {
                    activeUpdaterInput = value.extensions.tavern_helper.variables.flag;
                    value.extensions.tavern_helper.variables.flag = 4;
                    return value;
                }, { render: 'none' });
                insertOrAssignVariables({ loaded, initial, afterSet, namedUpdaterInput, afterNamedUpdate, activeUpdaterInput,
                    afterActiveUpdate: {
                        returned: active.extensions.tavern_helper.variables.flag,
                        named: getPreset('A').extensions.tavern_helper.variables.flag,
                        active: getPreset('in_use').extensions.tavern_helper.variables.flag,
                        scope: getVariables({ type: 'preset' }).flag,
                    }, loadedName: getLoadedPresetName(),
                }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            const started = await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            expect(started.scripts.map(script => script.id)).toEqual(['preset-variable-audit']);
            await runtime.emit('preset-variable-audit');
            const saved = readSettings(f.directories);
            expect(saved.extension_settings.tavern_helper.script.scripts[0].data).toEqual({
                loaded: true, initial: 1,
                afterSet: { returned: 2, keys: ['settings', 'prompts', 'prompts_unused', 'extensions'], named: 2, active: 1 },
                namedUpdaterInput: 2, afterNamedUpdate: { returned: 3, named: 3, active: 1 },
                activeUpdaterInput: 1, afterActiveUpdate: { returned: 4, named: 3, active: 4, scope: 4 }, loadedName: 'A',
            });
            expect(readNativePreset(f.session, 'chat-completion', 'A').preset.extensions.tavern_helper.variables).toEqual({ flag: 3 });
            expect(saved.oai_settings.extensions.tavern_helper.variables).toEqual({ flag: 4 });
        } finally {
            await runtime.stop();
        }
    });

    test('removes disabled scripts from the active runtime preset without restoring the old script array', async () => {
        const f = fixture(), preset = structuredClone(f.api.default_preset);
        const disabled = { type: 'script', id: 'disabled-preset-script', name: 'Disabled preset script', enabled: false, content: '', data: {} };
        preset.extensions.tavern_helper = { scripts: [disabled], variables: {} };
        await f.api.createPreset('A', preset);
        const settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true, presets: ['A'] }, scripts: [{
            type: 'script', id: 'preset-script-removal-audit', name: 'Preset script removal audit', enabled: true, data: {},
            content: `eventOn('preset-script-removal-audit', async () => {
                await loadPreset('A');
                const before = getPreset('in_use').extensions.tavern_helper.scripts.map(script => script.id);
                const updated = await updatePresetWith('in_use', value => {
                    value.extensions.tavern_helper.scripts = [];
                    return value;
                }, { render: 'none' });
                insertOrAssignVariables({ before, returned: updated.extensions.tavern_helper.scripts,
                    active: getPreset('in_use').extensions.tavern_helper.scripts,
                    named: getPreset('A').extensions.tavern_helper.scripts.map(script => script.id),
                    executing: getScriptTrees({ type: 'preset' }).map(script => script.id),
                }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            const started = await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            expect(started.scripts.map(script => script.id)).toEqual(['preset-script-removal-audit']);
            await runtime.emit('preset-script-removal-audit');
            const saved = readSettings(f.directories);
            expect(saved.extension_settings.tavern_helper.script.scripts[0].data).toEqual({
                before: ['disabled-preset-script'], returned: [], active: [], named: ['disabled-preset-script'], executing: ['disabled-preset-script'],
            });
            expect(f.api.getPreset('in_use').extensions.tavern_helper.scripts).toEqual([]);
            expect(saved.oai_settings.extensions.tavern_helper.scripts).toEqual([]);
            expect(readNativePreset(f.session, 'chat-completion', 'A').preset.extensions.tavern_helper.scripts).toEqual([disabled]);
        } finally {
            await runtime.stop();
        }
    });

    test.each(['replacePreset', 'createOrReplacePreset', 'updatePresetWith'])('%s replaces named public extensions while setPreset retains omitted keys', async method => {
        const f = fixture(), preset = structuredClone(f.api.default_preset);
        preset.extensions = {
            tavern_helper: { scripts: [], variables: { old: { remove: true }, retained: { count: 1 } } },
            future_extension: { nested: { old: true, retained: true }, old: true },
            removed_extension: { old: true },
        };
        await f.api.createPreset('Public replacement', preset);
        const file = path.join(f.directories.openAI_Settings, 'Public replacement.json');
        const removePublicFields = value => {
            delete value.extensions.tavern_helper.variables.old;
            delete value.extensions.future_extension.nested.old;
            delete value.extensions.future_extension.old;
            delete value.extensions.removed_extension;
            return value;
        };
        const replacement = removePublicFields(f.api.getPreset('Public replacement'));
        const returned = method === 'updatePresetWith'
            ? await f.api.updatePresetWith('Public replacement', removePublicFields)
            : await f.api[method]('Public replacement', replacement);
        if (method === 'updatePresetWith') expect(returned).toEqual(replacement);
        else expect(returned).toBe(method === 'createOrReplacePreset' ? false : undefined);
        expect(replacement.extensions).toEqual({
            tavern_helper: { scripts: [], variables: { retained: { count: 1 } } },
            future_extension: { nested: { retained: true } },
            regex_scripts: [],
        });
        expect(f.api.getPreset('Public replacement').extensions).toEqual(replacement.extensions);
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).extensions).toEqual(replacement.extensions);

        const patched = await f.api.setPreset('Public replacement', {
            extensions: { tavern_helper: { variables: { retained: { added: 2 } } }, future_extension: { nested: { added: true } } },
        });
        const expected = {
            tavern_helper: { scripts: [], variables: { retained: { count: 1, added: 2 } } },
            future_extension: { nested: { retained: true, added: true } },
            regex_scripts: [],
        };
        expect(patched.extensions).toEqual(expected);
        expect(f.api.getPreset('Public replacement').extensions).toEqual(expected);
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).extensions).toEqual(expected);
    });

    test.each(['Partial defaults', 'in_use'])('setPreset fills source array defaults and undefined values without changing unrelated state: %s', async name => {
        const f = fixture(), preset = structuredClone(f.api.default_preset);
        preset.settings.temperature = 0.7;
        preset.extensions.future_extension = {
            entries: [{ label: 'first', nested: { retained: true } }, { label: 'second' }, { label: 'third' }],
            empty: ['retained'], nullish: { retained: true }, scalar: 'retained',
        };
        await f.api.createPreset('Partial defaults', preset);
        const file = path.join(f.directories.openAI_Settings, 'Partial defaults.json');
        const namedBytes = fs.readFileSync(file);
        if (name === 'in_use') {
            const settings = readSettings(f.directories);
            Object.assign(settings.oai_settings, JSON.parse(namedBytes));
            writeSettings(f.directories, settings);
        }
        const originalSettings = readSettings(f.directories), before = f.api.getPreset(name);
        const partial = {
            outside_preset: { ignored: true },
            settings: { temperature: undefined, top_p: 0.4 }, prompts: [],
            extensions: { future_extension: {
                entries: [{ label: 'changed', nested: { retained: undefined, added: true } }, undefined],
                empty: [], nullish: null, scalar: undefined,
            } },
        };
        const expected = {
            ...before, settings: { ...before.settings, top_p: 0.4 }, prompts: [],
            extensions: { ...before.extensions, future_extension: {
                entries: [{ label: 'changed', nested: { retained: true, added: true } }, { label: 'second' }, { label: 'third' }],
                empty: ['retained'], nullish: null, scalar: 'retained',
            } },
        };
        const updated = await f.api.setPreset(name, partial);
        expect(updated).toEqual(expected);
        expect(partial.outside_preset).toEqual({ ignored: true });
        expect(partial.settings).toEqual(expected.settings);
        expect(partial.extensions).toEqual(expected.extensions);
        expect(f.api.getPreset(name)).toEqual(expected);
        const savedSettings = readSettings(f.directories);
        const saved = name === 'in_use' ? savedSettings.oai_settings : JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(saved.extensions).toEqual(expected.extensions);
        expect(saved.prompt_order.find(order => order.character_id === 100001).order).toEqual([]);
        if (name === 'in_use') {
            expect(fs.readFileSync(file)).toEqual(namedBytes);
            const untouched = structuredClone(savedSettings);
            untouched.oai_settings = originalSettings.oai_settings;
            expect(untouched).toEqual(originalSettings);
            expect(saved).toMatchObject({ preset_settings_openai: 'test', chat_completion_source: 'openai', openai_model: 'test-model', temp_openai: 0.7, top_p_openai: 0.4 });
        } else expect(savedSettings).toEqual(originalSettings);
    });

    test.each(['Legacy prompt IDs', 'in_use'])('persists source-generated missing prompt IDs through an unrelated settings update: %s', async name => {
        const f = fixture();
        await f.api.createPreset('Legacy prompt IDs');
        const file = path.join(f.directories.openAI_Settings, 'Legacy prompt IDs.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        const normal = {
            enabled: false, role: 'user', content: 'Preserve legacy content', system_prompt: false, marker: false, forbid_overrides: false,
            injection_position: 1, injection_depth: 7, injection_order: 13,
            extra: { future_extra: ['retained'] }, vendor_native_prompt: { opaque: ['preserved', 42] },
        };
        raw.prompts = [
            { ...normal, identifier: 'unused-before', name: 'Unused before' },
            { ...normal, name: 'Legacy absent ID' },
            {
                identifier: 'charDescription', name: 'Description', enabled: true, role: 'system', system_prompt: true, marker: true, forbid_overrides: false,
                injection_position: 0, injection_depth: 4, injection_order: 100, vendor_native_prompt: { marker: 'retained' },
            },
            { ...normal, identifier: 'supplied-used', name: 'Used' },
            { ...normal, identifier: null, name: 'Legacy null ID' },
            { ...normal, identifier: 'unused-after', name: 'Unused after' },
        ];
        raw.prompt_order = [
            { character_id: 77, order: [{ identifier: 'supplied-used', enabled: true }], vendor_native_order: { retained: true } },
            { character_id: 100001, order: [{ identifier: 'supplied-used', enabled: false }, { identifier: 'charDescription', enabled: true }] },
        ];
        raw.custom_include_headers = 'Authorization: Bearer legacy-private-header';
        raw.extensions.secret = 'legacy-private-extension';
        raw.vendor_native = { retained: true };
        fs.writeFileSync(file, JSON.stringify(raw));
        if (name === 'in_use') {
            const settings = readSettings(f.directories);
            Object.assign(settings.oai_settings, raw);
            writeSettings(f.directories, settings);
        }
        const namedBytes = fs.readFileSync(file), originalSettings = readSettings(f.directories);
        const visible = f.api.getPreset(name);
        const expectProjection = value => {
            expect(value.prompts.map(prompt => prompt.id)).toEqual(['supplied-used', 'charDescription']);
            expect(value.prompts_unused.map(prompt => prompt.name)).toEqual(['Unused before', 'Legacy absent ID', 'Legacy null ID', 'Unused after']);
            expect(value.prompts_unused.filter(prompt => prompt.name.startsWith('Legacy ')).map(prompt => prompt.id)).toEqual([
                expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
                expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
            ]);
            expect(new Set([...value.prompts, ...value.prompts_unused].map(prompt => prompt.id)).size).toBe(raw.prompts.length);
            expect(value.prompts[1]).not.toHaveProperty('content');
            expect(value.prompts_unused[1]).toMatchObject({
                enabled: false, role: 'user', content: normal.content, position: { type: 'in_chat', depth: 7, order: 13 }, extra: normal.extra,
            });
            expect(JSON.stringify(value)).not.toContain('legacy-private');
        };
        expectProjection(visible);
        expect(fs.readFileSync(file)).toEqual(namedBytes);
        expect(readSettings(f.directories)).toEqual(originalSettings);
        const updated = await f.api.updatePresetWith(name, value => {
            expectProjection(value);
            value.settings.temperature = 0.37;
            return value;
        });
        expect(updated.settings.temperature).toBe(0.37);
        expect(f.api.getPreset(name)).toEqual(updated);
        const savedSettings = readSettings(f.directories);
        const saved = name === 'in_use' ? savedSettings.oai_settings : JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(saved[name === 'in_use' ? 'temp_openai' : 'temperature']).toBe(0.37);
        expect(saved.prompt_order).toEqual(raw.prompt_order);
        const projected = [...updated.prompts, ...updated.prompts_unused];
        expect(saved.prompts).toEqual(projected.map(prompt => ({
            ...raw.prompts.find(original => original.name === prompt.name), identifier: prompt.id,
        })));
        expect(saved).toMatchObject({ custom_include_headers: raw.custom_include_headers, extensions: raw.extensions, vendor_native: raw.vendor_native });
        if (name === 'in_use') expect(fs.readFileSync(file)).toEqual(namedBytes);
        else expect(savedSettings).toEqual(originalSettings);
    });

    test.each(['', 'invalid prompt ID', 42, false])('does not repair a malformed present prompt identifier: %p', async identifier => {
        const f = fixture();
        await f.api.createPreset('Malformed prompt ID');
        const file = path.join(f.directories.openAI_Settings, 'Malformed prompt ID.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        raw.prompts = [{ identifier, name: 'Malformed', enabled: true, role: 'system', content: 'Retained', system_prompt: false, marker: false }];
        raw.prompt_order = [{ character_id: 100001, order: [] }];
        fs.writeFileSync(file, JSON.stringify(raw));
        const bytes = fs.readFileSync(file), settings = readSettings(f.directories);
        expect(f.api.getPreset('Malformed prompt ID').prompts_unused[0].id).toBe(typeof identifier === 'string' ? identifier : '');
        await expect(f.api.updatePresetWith('Malformed prompt ID', value => {
            value.settings.temperature = 0.37;
            return value;
        })).rejects.toThrow('Prompt identifiers must be unique, nonempty ASCII identifiers.');
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(readSettings(f.directories)).toEqual(settings);
    });

    test('assigns distinct IDs to copied normal prompts across used and unused lists', async () => {
        const f = fixture(), preset = structuredClone(f.api.default_preset);
        const prompt = { id: 'copy', name: 'Copied', enabled: true, role: 'system', position: { type: 'relative' } };
        preset.prompts = [{ ...prompt, content: 'First' }, { ...prompt, content: 'Second' }];
        preset.prompts_unused = [{ ...prompt, content: 'Unused' }];
        expect(await f.api.createPreset('Copies', preset)).toBe(true);
        const saved = f.api.getPreset('Copies');
        expect(saved.prompts.map(item => item.content)).toEqual(['First', 'Second']);
        expect(saved.prompts_unused.map(item => item.content)).toEqual(['Unused']);
        expect(saved.prompts[0].id).toBe('copy');
        expect(saved.prompts[1].id).not.toBe('copy');
        expect(saved.prompts_unused[0].id).not.toBe('copy');
        expect(saved.prompts_unused[0].id).not.toBe(saved.prompts[1].id);
        const raw = JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, 'Copies.json'), 'utf8'));
        expect(raw.prompt_order.find(order => order.character_id === 100001).order.map(item => item.identifier)).toEqual(saved.prompts.map(item => item.id));
        const updated = await f.api.updatePresetWith('Copies', value => {
            value.prompts_unused.push({ ...value.prompts[0], content: 'Copied again' });
            return value;
        });
        expect(updated.prompts_unused[1].id).not.toBe('copy');
        expect(f.api.getPreset('Copies').prompts_unused).toContainEqual(expect.objectContaining({ id: updated.prompts_unused[1].id, content: 'Copied again' }));
    });

    test.each(['Prompt projection', 'in_use'])('projects source structural IDs and replaces public prompt extras: %s', async name => {
        const f = fixture(), preset = structuredClone(f.api.default_preset);
        preset.prompts = [
            { id: 'main', name: 'Main', enabled: true, role: 'system', content: 'System instruction', position: { type: 'in_chat', depth: 7, order: 14 } },
            { id: 'charDescription', name: 'Description', enabled: true, role: 'system', content: 'Not a text override', position: { type: 'in_chat', depth: 0, order: 12 } },
            { id: 'dialogueExamples', name: 'Examples', enabled: true, role: 'system', content: 'Not a text override', position: { type: 'in_chat', depth: 8, order: 9 } },
            { id: 'custom', name: 'Custom', enabled: true, role: 'user', content: 'Custom content', position: { type: 'relative' }, extra: { obsolete: true } },
        ];
        await f.api.createPreset('Prompt projection', preset);
        const file = path.join(f.directories.openAI_Settings, 'Prompt projection.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        raw.prompts.find(prompt => prompt.identifier === 'main').extra = null;
        raw.prompts.find(prompt => prompt.identifier === 'charDescription').extra = false;
        raw.prompts.find(prompt => prompt.identifier === 'dialogueExamples').extra = 0;
        raw.prompts.find(prompt => prompt.identifier === 'custom').vendor_native_prompt = { retained: true };
        raw.prompts.push({ identifier: 'legacy', name: 'Legacy', role: 'system', content: 'Unclassified source text', extra: '' });
        raw.prompt_order.find(order => order.character_id === 100001).order.push({ identifier: 'legacy', enabled: true });
        fs.writeFileSync(file, JSON.stringify(raw));
        const namedBytes = fs.readFileSync(file), originalSettings = readSettings(f.directories);
        if (name === 'in_use') {
            const settings = structuredClone(originalSettings);
            Object.assign(settings.oai_settings, raw);
            writeSettings(f.directories, settings);
        }
        const visible = f.api.getPreset(name);
        expect(visible.prompts.find(prompt => prompt.id === 'main')).not.toHaveProperty('position');
        expect(visible.prompts.find(prompt => prompt.id === 'legacy')).toEqual({ id: 'legacy', name: 'Legacy', enabled: true, role: 'system' });
        for (const id of ['main', 'charDescription', 'dialogueExamples']) expect(visible.prompts.find(prompt => prompt.id === id)).not.toHaveProperty('extra');
        for (const id of ['charDescription', 'dialogueExamples']) expect(visible.prompts.find(prompt => prompt.id === id)).not.toHaveProperty('content');
        expect(visible.prompts.find(prompt => prompt.id === 'charDescription').position).toEqual({ type: 'in_chat', depth: 0, order: 12 });
        expect(visible.prompts.find(prompt => prompt.id === 'dialogueExamples').position).toEqual({ type: 'relative' });
        const updated = await f.api.updatePresetWith(name, value => {
            for (const id of ['main', 'charDescription', 'dialogueExamples', 'legacy']) expect(value.prompts.find(prompt => prompt.id === id)).not.toHaveProperty('extra');
            value.prompts = value.prompts.filter(prompt => prompt.id !== 'legacy');
            delete value.prompts.find(prompt => prompt.id === 'custom').extra;
            return value;
        });
        expect(f.api.getPreset(name)).toEqual(updated);
        expect(updated.prompts.find(prompt => prompt.id === 'custom')).not.toHaveProperty('extra');
        const saved = name === 'in_use' ? readSettings(f.directories).oai_settings : JSON.parse(fs.readFileSync(file, 'utf8'));
        const custom = saved.prompts.find(prompt => prompt.identifier === 'custom');
        expect(custom).toMatchObject({ marker: false, system_prompt: false, content: 'Custom content', injection_position: 0, injection_depth: 4, injection_order: 100, vendor_native_prompt: { retained: true } });
        expect(custom).not.toHaveProperty('extra');
        expect(saved.prompts.find(prompt => prompt.identifier === 'charDescription')).toMatchObject({ marker: true, system_prompt: true, injection_position: 1, injection_depth: 0, injection_order: 12 });
        expect(saved.prompts.find(prompt => prompt.identifier === 'main')).not.toHaveProperty('injection_position');
        if (name === 'in_use') {
            expect(fs.readFileSync(file)).toEqual(namedBytes);
            expect(saved).toMatchObject({ preset_settings_openai: 'test', chat_completion_source: 'openai', openai_model: 'test-model' });
        } else expect(readSettings(f.directories)).toEqual(originalSettings);
    });

    test.each(['main', 'charDescription'])('rejects duplicate structural prompt %s without creating a preset', async id => {
        const f = fixture(), preset = structuredClone(f.api.default_preset);
        preset.prompts = [{ id, name: 'First', enabled: true, role: 'system', content: 'First' }];
        preset.prompts_unused = [{ id, name: 'Second', enabled: false, role: 'system', content: 'Second' }];
        await expect(f.api.createPreset('Conflicting', preset)).rejects.toThrow('duplicate system or placeholder');
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'Conflicting.json'))).toBe(false);
    });

    test.each([false, true])('raw preset import preserves native public fields and activates new/replaced catalog entries (replace=%s)', async replace => {
        const f = fixture(), name = 'Raw native import';
        const file = path.join(f.directories.openAI_Settings, `${name}.json`);
        if (replace) fs.writeFileSync(file, JSON.stringify({ temperature: 0.1, discarded: true, api_key: 'private-named-key' }));
        let order = f.api.getPresetNames().slice(1);
        const previousOrder = [...order];
        f.host.readPresetCatalogOrder = () => order;
        f.host.updatePresetCatalogOrder = update => { order = update(order); };
        const selected = [];
        f.host.selectPreset = async (target, activate) => { selected.push(target); activate(); f.select({ ...f.host.selection(), presetName: target }); };
        const raw = {
            temperature: 0.37, settings: { temperature: 0.99 }, names_in_completion: true,
            prompts: [{ identifier: 'main', name: 'Main', role: 'system', system_prompt: true, content: 'Raw prompt', vendor_prompt: { preserve: true } }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
            extensions: { vendor: { opaque: [1, { enabled: true }] } }, vendor_native: { preserve: true },
        };
        f.host.emit = async (event, [change]) => {
            expect(event).toBe('oai_preset_changed_before');
            expect(change).toMatchObject({ presetName: name, presetNameBefore: 'test', preset: { temperature: 0.37, names_behavior: 1 } });
            expect(JSON.stringify(change)).not.toContain('private-named-key');
            change.preset.temperature = 0.52;
        };
        const settings = readSettings(f.directories);
        settings.oai_settings.openai_api_key = 'private-live-key';
        writeSettings(f.directories, settings);
        await expect(f.api.importRawPreset(name, JSON.stringify(raw))).resolves.toBe(true);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ...raw, ...(replace ? { api_key: 'private-named-key' } : {}) });
        expect(readSettings(f.directories).oai_settings).toMatchObject({ preset_settings_openai: name, temp_openai: 0.52, names_behavior: 1, openai_api_key: 'private-live-key' });
        expect(readSettings(f.directories).oai_settings).not.toHaveProperty('vendor_native');
        expect(selected).toEqual([name]);
        expect(order).toEqual(replace ? previousOrder : [...previousOrder, name]);
    });

    test('raw preset null follows the upstream empty OpenAI settings fallback, not the Helper default', async () => {
        const f = fixture();
        await expect(f.api.importRawPreset('Raw null fallback', 'null')).resolves.toBe(true);
        expect(JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, 'Raw null fallback.json'), 'utf8'))).toEqual({});
        expect(f.api.getLoadedPresetName()).toBe('Raw null fallback');
    });

    test.each([
        '{', '[]', 'false', '7', '"text"', '{"temperature":"invalid"}', '{"api_key":"secret"}',
        '{"prompts":[]}', '{"image_inlining":"yes"}',
    ])('raw preset validation fails before publication for %s', async content => {
        const f = fixture(), before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        f.host.selectPreset = jest.fn();
        await expect(f.api.importRawPreset('Invalid raw preset', content)).resolves.toBe(false);
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'Invalid raw preset.json'))).toBe(false);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
        expect(f.host.selectPreset).not.toHaveBeenCalled();
    });

    test('raw preset rejects Helper prompt schema and invalid storage names without projecting either', async () => {
        const f = fixture();
        await expect(f.api.importRawPreset('Helper-shaped raw', JSON.stringify(f.api.default_preset))).resolves.toBe(false);
        await expect(f.api.importRawPreset('../outside', '{}')).resolves.toBe(false);
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'Helper-shaped raw.json'))).toBe(false);
        expect(f.api.getLoadedPresetName()).toBe('test');
    });

    test('raw preset enforces formatted storage bytes before creating an unreadable file', async () => {
        const f = fixture(), raw = { opaque: Array(100000).fill(0) };
        expect(Buffer.byteLength(JSON.stringify(raw))).toBeLessThan(1048576);
        expect(Buffer.byteLength(JSON.stringify(raw, null, 4))).toBeGreaterThan(1048576);
        await expect(f.api.importRawPreset('Oversized raw', JSON.stringify(raw))).resolves.toBe(false);
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'Oversized raw.json'))).toBe(false);
        expect(f.api.getLoadedPresetName()).toBe('test');
    });

    test('raw preset does not treat corrupt or inaccessible existing storage as absent', async () => {
        const f = fixture(), file = path.join(f.directories.openAI_Settings, 'Broken raw.json');
        fs.writeFileSync(file, '{invalid');
        await expect(f.api.importRawPreset('Broken raw', '{}')).resolves.toBe(false);
        expect(fs.readFileSync(file, 'utf8')).toBe('{invalid');
        const read = fs.readFileSync;
        jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
            if (target === file) throw Object.assign(new Error('storage denied'), { code: 'EACCES' });
            return read(target, ...args);
        });
        await expect(f.api.importRawPreset('Broken raw', '{}')).rejects.toThrow('storage denied');
    });

    test.each([false, true])('raw preset never hides post-write validation failures as false (replace=%s)', async replace => {
        const f = fixture(), name = 'Raw publication receipt', file = path.join(f.directories.openAI_Settings, `${name}.json`);
        if (replace) fs.writeFileSync(file, '{"temperature":0.1}');
        const read = fs.readFileSync;
        let reads = 0;
        const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
            if (target === file && ++reads === (replace ? 3 : 1)) return Buffer.from('{invalid');
            return read(target, ...args);
        });
        await expect(f.api.importRawPreset(name, '{"temperature":0.42}')).rejects.toMatchObject({ code: 'unknown', retryable: false });
        spy.mockRestore();
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ temperature: 0.42 });
        expect(f.api.getLoadedPresetName()).toBe('test');
    });

    test.each(['owner', 'presetName', 'characterId', 'groupId', 'chatId'])('raw preset fences %s changes before publishing after a flush', async field => {
        const f = fixture(), before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        f.host.flushSettings = async () => {
            if (field === 'owner') f.loseOwner();
            else f.select({ ...f.host.selection(), [field]: 'changed' });
        };
        await expect(f.api.importRawPreset('Unpublished raw', '{}')).rejects.toThrow(/owner lost|selection changed/);
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'Unpublished raw.json'))).toBe(false);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
    });

    test.each(['owner', 'selection', 'stale file', 'active revision', 'callback error', 'connection', 'handoff error', 'after activation'])('raw preset reports unknown rather than false after save and %s failure', async failure => {
        const f = fixture(), name = 'Partially published raw', file = path.join(f.directories.openAI_Settings, `${name}.json`);
        if (failure === 'connection') {
            const settings = readSettings(f.directories); settings.oai_settings.bind_preset_to_connection = true; writeSettings(f.directories, settings);
        }
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        const raw = { temperature: 0.42, ...(failure === 'connection' ? { openai_model: 'unapproved-model' } : {}) };
        f.host.emit = async () => {
            if (failure === 'owner') f.loseOwner();
            if (failure === 'selection') f.select({ ...f.host.selection(), chatId: 'foreign' });
            if (failure === 'stale file') fs.writeFileSync(file, '{"temperature":0.91}');
            if (failure === 'active revision') {
                const settings = readSettings(f.directories); settings.oai_settings.temp_openai = 0.81; writeSettings(f.directories, settings);
            }
            if (failure === 'callback error') throw new Error('BEFORE failed');
        };
        f.host.selectPreset = async (_target, activate) => {
            if (failure === 'handoff error') throw new Error('handoff failed');
            activate();
            if (failure === 'after activation') throw new Error('AFTER failed');
        };
        await expect(f.api.importRawPreset(name, JSON.stringify(raw))).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(failure === 'stale file' ? { temperature: 0.91 } : raw);
        if (!['active revision', 'after activation'].includes(failure)) expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
        if (failure === 'after activation') expect(readSettings(f.directories).oai_settings).toMatchObject({ preset_settings_openai: name, temp_openai: 0.42 });
    });

    test('native source preset manager keeps raw detached data, file-only saves and staged selection distinct', async () => {
        const f = fixture(), settings = readSettings(f.directories);
        const file = path.join(f.directories.openAI_Settings, 'test.json');
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.43, extensions: { addon: { note: 'saved', api_key: 'private' } } }));
        Object.assign(settings.oai_settings, { temp_openai: 0.12, extensions: { addon: { note: 'active' } } });
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            id: 'manager', name: 'manager', type: 'script', enabled: true, data: {}, content: `
                const pm = SillyTavern.getContext().getPresetManager('openai');
                const changes = [];
                eventOn('oai_preset_changed_before', () => changes.push(pm.getSelectedPresetName()));
                eventOn('manager-run', async () => {
                    const { presets, preset_names, settings } = pm.getPresetList();
                    const row = presets[preset_names.test];
                    row.temperature = 0.66;
                    const raw = pm.getCompletionPresetByName('test');
                    const note = pm.readPresetExtensionField({ path: 'addon.note' });
                    await pm.savePreset('test', row, { skipUpdate: true });
                    const unchanged = pm.getPresetList().settings.temp_openai;
                    await pm.savePreset('Other', { temperature: 0.34 });
                    const selected = SillyTavern.getPresetManager().getSelectedPresetName();
                    await pm.selectPreset(pm.findPreset('test'));
                    const applied = pm.getPresetList().settings.temp_openai;
                    const deleted = await pm.deletePreset('Other');
                    insertOrAssignVariables({ raw, note, selected, unchanged, applied, deleted, changes,
                        missing: pm.findPreset('Other') === undefined, before: settings.temp_openai,
                        indexed: pm.getSelectedPreset() === pm.findPreset('test') }, { type: 'script' });
                });
            `,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, { presetName: 'test' });
            await runtime.emit('manager-run');
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({
                raw: { temperature: 0.43, extensions: { addon: { note: 'saved' } } }, note: 'active', selected: 'Other',
                unchanged: 0.12, before: 0.12, applied: 0.66, deleted: true, changes: ['Other', 'test'], missing: true, indexed: true,
            });
            expect(JSON.parse(fs.readFileSync(file, 'utf8')).extensions.addon.api_key).toBe('private');
            expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'Other.json'))).toBe(false);
        } finally { await runtime.stop(); }
    });

    test.each(['context', 'instruct'])('native template manager applies paired %s from the VM without changing OpenAI', async kind => {
        const f = fixture(), settings = readSettings(f.directories);
        settings.power_user.instruct = { enabled: true, bind_to_context: true };
        fs.writeFileSync(path.join(f.directories.context, 'Pair.json'), '{"story_string":"Story","single_line":true}');
        fs.writeFileSync(path.join(f.directories.instruct, 'Pair.json'), '{"input_sequence":"User","separator_sequence":"End"}');
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            id: 'pair', name: 'pair', type: 'script', enabled: true, data: {}, content: `
                eventOn('apply-pair', async () => {
                    const pm = SillyTavern.getContext().getPresetManager('${kind}');
                    const option = pm.findPreset('Pair');
                    await pm.selectPreset(option);
                    const instruct = SillyTavern.getPresetManager().getPresetList('instruct');
                    const context = pm.getPresetList('context');
                    insertOrAssignVariables({ option, user: instruct.settings.input_sequence, end: instruct.settings.output_suffix,
                        story: context.settings.story_string, active: SillyTavern.getPresetManager().getSelectedPresetName() }, { type: 'script' });
                });
            `,
        }] } };
        fs.writeFileSync(path.join(f.directories.openAI_Settings, 'test.json'), '{}');
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, { presetName: 'test' });
            await runtime.emit('apply-pair');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({
                option: 'Pair', user: 'User', end: 'End', active: 'test',
                story: '{{#if anchorBefore}}{{anchorBefore}}\n{{/if}}{{#if anchorAfter}}{{anchorAfter}}\n{{/if}}Story',
            });
        } finally { await runtime.stop(); }
    });

    test('native template manager checks a newly appearing pair, disabled mode and context globals', async () => {
        const f = fixture(), settings = readSettings(f.directories);
        settings.power_user.instruct = { enabled: false, bind_to_context: true };
        settings.power_user.single_line = true;
        writeSettings(f.directories, settings);
        fs.writeFileSync(path.join(f.directories.context, 'Pair.json'), '{"story_string":"Story"}');
        const pm = createSourcePresetManager(f.host)('context');
        expect(pm.getPresetSettings('Copy')).toMatchObject({ name: 'Copy', single_line: true });
        const option = pm.findPreset('Pair');
        fs.writeFileSync(path.join(f.directories.instruct, 'Pair.json'), '{"input_sequence":"User"}');
        await expect(pm.selectPreset(option)).rejects.toMatchObject({ code: 'conflict' });
        await expect(pm.selectPreset(pm.findPreset('Pair'))).rejects.toThrow(/enable Instruct/i);
        expect(readSettings(f.directories).power_user.instruct.enabled).toBe(false);
        pm.getPresetSettings();
        settings.power_user.single_line = false;
        writeSettings(f.directories, settings);
        await expect(pm.savePreset('Copy', undefined, { skipUpdate: true })).rejects.toThrow(/Context settings changed/);
        expect(fs.existsSync(path.join(f.directories.context, 'Copy.json'))).toBe(false);
    });

    test('native template manager keeps reasoning switches and temporary edits separate from files', async () => {
        const f = fixture(), settings = readSettings(f.directories);
        settings.power_user.reasoning = { auto_parse: true, show_hidden: true };
        writeSettings(f.directories, settings);
        const get = createSourcePresetManager(f.host), pm = get('reasoning');
        const data = { prefix: 'Start', suffix: 'End', separator: 'Next' };
        const saving = pm.savePreset('Thought', data);
        await expect(get('context').selectPreset('Other')).rejects.toThrow(/pending/);
        await saving;
        expect(readSettings(f.directories).power_user.reasoning).toMatchObject({ ...data, auto_parse: true, show_hidden: true });
        await pm.renamePreset('Reason');
        expect(pm.getAllPresets()).not.toContain('Thought');
        expect(pm.getCompletionPresetByName('Reason')).not.toHaveProperty('auto_parse');
        pm.updateList('Temporary', { ...data, prefix: 'Draft' });
        expect(pm.getSelectedPreset()).toBe('Temporary');
        await new Promise(resolve => setImmediate(resolve));
        expect(pm.getPresetSettings('Copy')).toMatchObject({ prefix: 'Draft' });
        expect(fs.existsSync(path.join(f.directories.reasoning, 'Temporary.json'))).toBe(false);
        await expect(pm.deletePreset()).rejects.toThrow(/saved preset/);
        await pm.selectPreset('Reason');
        await pm.deletePreset('Reason');
        expect(pm.getAllPresets()).not.toContain('Reason');
    });

    test.each([1, 0, null])('native template manager handles embedded prompt decision %p without interpreting markup', async decision => {
        const f = fixture(), messages = [];
        const get = createSourcePresetManager(f.host, work => work(f.host, {
            getSurface: () => ({ connected: true, handle: 'test' }),
            showDialog: async (_handle, text) => { messages.push(text); return decision; },
        }));
        const input = { input_sequence: 'User', system_prompt: '<b>Literal</b>' };
        const saving = get('instruct').savePreset('Import', input, { skipUpdate: true });
        if (decision === null) await expect(saving).rejects.toThrow(/cancelled/);
        else await saving;
        expect(messages[0]).toContain('&lt;b&gt;Literal&lt;/b&gt;');
        expect(get('instruct').getCompletionPresetByName('Import')).toEqual(decision === null ? undefined : { input_sequence: 'User' });
        expect(get('sysprompt').getAllPresets().includes('[Migrated] Import')).toBe(decision === 1);
        if (decision === 1) {
            const pm = get('sysprompt');
            expect(pm.getPresetList().settings).toMatchObject({ content: '<b>Literal</b>', enabled: true });
            await pm.writePresetExtensionField({ path: 'note', value: 'saved' });
            expect(pm.readPresetExtensionField({ path: 'note' })).toBe('saved');
            expect(pm.getCompletionPresetByName('[Migrated] Import').extensions.note).toBe('saved');
        }
    });

    test.each([false, true])('native source preset manager stages updateList without a file write (existing=%s)', async existing => {
        const f = fixture(), settings = readSettings(f.directories);
        const file = path.join(f.directories.openAI_Settings, 'Memory.json');
        fs.writeFileSync(path.join(f.directories.openAI_Settings, 'test.json'), '{}');
        if (existing) fs.writeFileSync(file, '{"temperature":0.1}');
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            id: 'list', name: 'list', type: 'script', enabled: true, data: {}, content: `
                const pm = SillyTavern.getPresetManager('openai');
                const changes = [];
                eventOn('oai_preset_changed_before', ({ preset }) => {
                    changes.push('before:' + pm.getSelectedPresetName());
                    preset.temperature = 0.79;
                });
                eventOn('oai_preset_changed_after', () => changes.push('after:' + pm.getSelectedPresetName()));
                eventOn('preset_changed', ({ name }) => changes.push('changed:' + name));
                eventOn('stage-list', () => {
                    const input = { temperature: 0.61 };
                    const result = pm.updateList('Memory', input);
                    input.temperature = 0.1;
                    const list = pm.getPresetList();
                    changes.push('immediate:' + pm.getSelectedPresetName() + ':' + list.presets[list.preset_names.Memory].temperature + ':' + typeof result);
                });
                eventOn('inspect-list', () => insertOrAssignVariables({ changes, selected: pm.getSelectedPresetName(),
                    draft: pm.getCompletionPresetByName('Memory').temperature, active: pm.getPresetList().settings.temp_openai }, { type: 'script' }));
            `,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, { presetName: 'test' });
            await runtime.emit('stage-list');
            await new Promise(resolve => setImmediate(resolve));
            await runtime.emit('inspect-list');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({
                selected: 'Memory', active: 0.79, draft: 0.61,
                changes: ['immediate:Memory:0.61:undefined', 'before:Memory', 'after:Memory', 'changed:Memory'],
            });
            expect(runtime.getStatus(f.session).selection.presetName).toBe(existing ? 'Memory' : undefined);
            expect(existing ? fs.readFileSync(file, 'utf8') : fs.existsSync(file)).toBe(existing ? '{"temperature":0.1}' : false);
        } finally { await runtime.stop(); }
    });

    test('native source preset manager never redirects unsaved implicit edits to the first file', async () => {
        const f = fixture(), pm = createSourcePresetManager(f.host)();
        const file = path.join(f.directories.openAI_Settings, 'AAA.json');
        fs.writeFileSync(file, '{"temperature":0.2}');
        pm.updateList('Memory', { temperature: 0.53 });
        await new Promise(resolve => setImmediate(resolve));
        expect(pm.getSelectedPresetName()).toBe('Memory');
        const draft = pm.getCompletionPresetByName('Memory');
        await expect(pm.deletePreset()).rejects.toThrow(/saved preset/);
        await expect(pm.renamePreset('Other')).rejects.toThrow(/saved preset/);
        await expect(pm.updatePreset()).rejects.toThrow(/saved preset/);
        await expect(pm.writePresetExtensionField({ path: 'note', value: true })).rejects.toThrow(/saved preset/);
        expect(fs.readFileSync(file, 'utf8')).toBe('{"temperature":0.2}');
        await pm.savePreset('Memory', draft, { skipUpdate: true });
        expect(JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, 'Memory.json'), 'utf8'))).toEqual({ temperature: 0.53 });
    });

    test('native source preset manager blocks concurrent writes and observes stale updateList failure', async () => {
        const f = fixture(), pm = createSourcePresetManager(f.host)();
        const file = path.join(f.directories.openAI_Settings, 'Memory.json');
        let release;
        f.host.flushSettings = () => new Promise(resolve => { release = resolve; });
        pm.updateList('Memory', { temperature: 0.63 });
        expect(() => pm.updateList('Other', {})).toThrow(/pending/);
        await expect(pm.savePreset('Memory', {})).rejects.toThrow(/pending/);
        fs.writeFileSync(file, '{"temperature":0.2}');
        release();
        await new Promise(resolve => setImmediate(resolve));
        expect(f.diagnostics).toEqual([expect.stringMatching(/could not be confirmed/)]);
        expect(readSettings(f.directories).oai_settings.preset_settings_openai).toBe('test');
        expect(pm.getCompletionPresetByName('Memory').temperature).toBe(0.2);
        expect(() => pm.updateList('Memory', {})).toThrow(/restart/);
    });

    test('native source preset manager rejects stale file edits, private inputs, connection changes and disposed owners', async () => {
        const f = fixture(), getManager = createSourcePresetManager(f.host);
        const file = path.join(f.directories.openAI_Settings, 'Fresh.json');
        const settings = readSettings(f.directories);
        settings.oai_settings.bind_preset_to_connection = true;
        writeSettings(f.directories, settings);
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.7 }));
        const pm = getManager('openai');
        expect(getManager('unknown')).toBeNull();
        const row = pm.getCompletionPresetByName('Fresh');
        const original = pm.findPreset('Fresh');
        fs.writeFileSync(path.join(f.directories.openAI_Settings, 'AAA.json'), '{}');
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.9, chat_completion_source: 'custom' }));
        expect(pm.getCompletionPresetByName('Fresh').temperature).toBe(0.9);
        await expect(pm.selectPreset(original)).rejects.toThrow(/option changed/i);
        await expect(pm.savePreset('Fresh', row, { skipUpdate: true })).rejects.toThrow(/changed/i);
        await expect(pm.savePreset('Fresh', { api_key: 'not-public' })).rejects.toThrow(/credential/i);
        await expect(pm.selectPreset(pm.findPreset('Fresh'))).rejects.toMatchObject({ code: 'confirmation_required' });
        expect(readSettings(f.directories).oai_settings.preset_settings_openai).toBe('test');
        f.host.assertActive = () => { throw Error('owner lost'); };
        expect(() => pm.getAllPresets()).toThrow('owner lost');
        await expect(pm.deletePreset('Fresh')).rejects.toThrow('owner lost');
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).temperature).toBe(0.9);
    });

    test('native source preset manager patches active and saved extensions independently and protects script scopes', async () => {
        const f = fixture(), settings = readSettings(f.directories), pm = createSourcePresetManager(f.host)();
        const stored = name => path.join(f.directories.openAI_Settings, name + '.json');
        const fileData = name => JSON.parse(fs.readFileSync(stored(name), 'utf8')).extensions;
        const live = () => readSettings(f.directories).oai_settings.extensions;
        const scope = { variables: { keep: true } };
        settings.oai_settings.extensions = { activeOnly: true, tavern_helper: scope };
        writeSettings(f.directories, settings);
        fs.writeFileSync(stored('test'), JSON.stringify({ extensions: { fileOnly: true, tavern_helper: scope } }));
        fs.writeFileSync(stored('inactive'), '{}');
        const value = { counter: 1 };
        const writing = pm.writePresetExtensionField({ path: 'addon.items[0]', value });
        value.counter = 2;
        await writing;
        const addon = { items: [{ counter: 1 }] };
        expect(fileData('test')).toEqual({ fileOnly: true, tavern_helper: scope, addon });
        await pm.writePresetExtensionField({ name: 'inactive', path: ['addon', 'literal.key'], value: 3 });
        expect(fileData('inactive')).toEqual({ addon: { 'literal.key': 3 } });
        await expect(pm.writePresetExtensionField({ path: '', value: {} })).rejects.toThrow(/scope/i);
        await expect(pm.writePresetExtensionField({ path: 'tavern_helper.variables', value: {} })).rejects.toThrow(/scope/i);
        await expect(pm.writePresetExtensionField({ path: 'addon', value: { api_key: 'private' } })).rejects.toThrow(/credential/i);
        expect(live()).toEqual({ activeOnly: true, tavern_helper: scope, addon });
        pm.getPresetList();
        fs.writeFileSync(stored('test'), JSON.stringify({ extensions: { external: true } }));
        await expect(pm.writePresetExtensionField({ path: 'addon', value: 0 })).rejects.toThrow(/changed/i);
        expect(fileData('test')).toEqual({ external: true });
        expect(live().addon).toEqual(addon);
    });

    test.each([false, true])('native source preset manager renames with the generic serializer and fences callback edits (conflict=%s)', async conflict => {
        const f = fixture(), pm = createSourcePresetManager(f.host)();
        const old = path.join(f.directories.openAI_Settings, 'test.json');
        const target = path.join(f.directories.openAI_Settings, 'Renamed.json');
        fs.writeFileSync(old, JSON.stringify({ temperature: 0.53 }));
        const seen = [];
        f.host.emit = async () => {
            seen.push(pm.getSelectedPresetName());
            if (conflict) fs.writeFileSync(old, JSON.stringify({ temperature: 0.12 }));
        };
        const rename = pm.renamePreset('Renamed');
        if (conflict) {
            await expect(rename).rejects.toMatchObject({ code: 'unknown' });
            expect(JSON.parse(fs.readFileSync(old, 'utf8'))).toEqual({ temperature: 0.12 });
        } else {
            await rename;
            expect(fs.existsSync(old)).toBe(false);
        }
        expect(seen).toEqual(['Renamed']);
        expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({});
        expect(readSettings(f.directories).oai_settings.preset_settings_openai).toBe(conflict ? 'test' : 'Renamed');
    });

    test('raw preset same-name import refreshes runtime Helper scope without replaying old queued or deferred saves', async () => {
        const f = fixture(), name = 'Runtime raw replacement';
        const script = (id, content) => ({ type: 'script', id, name: id, enabled: true, data: {}, content });
        const old = { scripts: [script('raw-old', "eventOn('raw-tick', () => insertOrAssignVariables({ oldTick: true }, { type: 'preset' }));")], variables: { old: true } };
        const incoming = { temperature: 0.41, extensions: { tavern_helper: {
            scripts: [script('raw-new', "let count = 0; eventOn('raw-tick', () => insertOrAssignVariables({ count: ++count }, { type: 'script' }));")],
            variables: { fresh: true },
        } } };
        fs.writeFileSync(path.join(f.directories.openAI_Settings, `${name}.json`), JSON.stringify({ extensions: { tavern_helper: old } }));
        const settings = readSettings(f.directories);
        Object.assign(settings.oai_settings, { preset_settings_openai: name, extensions: { tavern_helper: old } });
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true, presets: [name] }, scripts: [script('raw-importer', `
            let release, pending;
            eventOn('raw-begin-update', () => {
                pending = updateVariablesWith(async value => {
                    await new Promise(resolve => { release = resolve; });
                    return { ...value, deferred: 'forbidden' };
                }, { type: 'preset' }).then(() => 'unexpected success', error => String(error));
            });
            eventOn('raw-import', async () => {
                insertOrAssignVariables({ queued: true }, { type: 'preset' });
                const imported = await importRawPreset(${JSON.stringify(name)}, ${JSON.stringify(JSON.stringify(incoming))});
                insertOrAssignVariables({ imported, current: getVariables({ type: 'preset' }) }, { type: 'script' });
            });
            eventOn('raw-finish-update', async () => { release(); insertOrAssignVariables({ lateResult: await pending }, { type: 'script' }); });
            eventOn('raw-reload', () => loadPreset(${JSON.stringify(name)}));
        `)] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, { presetName: name });
            await runtime.emit('raw-begin-update');
            await runtime.emit('raw-import');
            await runtime.emit('raw-finish-update');
            const saved = readSettings(f.directories);
            expect(saved.extension_settings.tavern_helper.script.scripts[0].data).toMatchObject({ imported: true, current: { fresh: true }, lateResult: expect.stringContaining('Preset changed while the variable updater was pending') });
            expect(readNativePreset(f.session, 'chat-completion', name).preset).toEqual(incoming);
            expect(saved.oai_settings.extensions.tavern_helper).toEqual(incoming.extensions.tavern_helper);
            expect(runtime.getStatus(f.session).scripts.map(entry => entry.id).sort()).toEqual(['raw-importer', 'raw-new']);
            await runtime.emit('raw-tick');
            await runtime.emit('raw-reload');
            await runtime.emit('raw-tick');
            const helper = readNativePreset(f.session, 'chat-completion', name).preset.extensions.tavern_helper;
            expect(helper.variables).toEqual({ fresh: true });
            expect(helper.scripts[0].data).toEqual({ count: 2 });
        } finally { await runtime.stop(); }
    });

    test.each(['loadPreset', 'renamePreset', 'deletePreset'])('%s returns false only for a missing preset without hiding storage errors', async method => {
        const f = fixture();
        await f.api.createPreset('Held preset');
        const heldFile = path.join(f.directories.openAI_Settings, 'Held preset.json');
        const brokenFile = path.join(f.directories.openAI_Settings, 'Broken preset.json');
        fs.writeFileSync(brokenFile, '{invalid');
        const held = fs.readFileSync(heldFile), settings = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        await expect(f.api[method]('Missing preset', 'Destination')).resolves.toBe(false);
        expect(f.api.getLoadedPresetName()).toBe('test');
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'Missing preset.json'))).toBe(false);
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'Destination.json'))).toBe(false);
        await expect(f.api[method]('Broken preset', 'Destination')).rejects.toThrow('Preset is not valid JSON');
        await expect(f.api[method]('../outside', 'Destination')).rejects.toThrow('Preset name is invalid');
        f.loseOwner();
        await expect(f.api[method]('Missing preset', 'Destination')).rejects.toThrow('owner lost');
        expect(fs.readFileSync(heldFile)).toEqual(held);
        expect(fs.readFileSync(brokenFile, 'utf8')).toBe('{invalid');
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settings);
    });

    test.each([
        [true, undefined, undefined, 1], [true, -1, undefined, 1],
        [false, 2, undefined, 2], [false, undefined, undefined, -1],
        ['true', undefined, undefined, -1], [true, -1, 2, 2],
    ])('migrates legacy preset names before callbacks without rewriting the named file (%j, %j, callback=%j)', async (legacy, modern, callback, expected) => {
        const f = fixture(), settings = readSettings(f.directories);
        settings.oai_settings.names_behavior = -1;
        writeSettings(f.directories, settings);
        const file = path.join(f.directories.openAI_Settings, 'Legacy names.json');
        fs.writeFileSync(file, JSON.stringify({ names_in_completion: legacy, ...(modern === undefined ? {} : { names_behavior: modern }) }));
        const original = fs.readFileSync(file);
        f.host.emit = async (_event, [change]) => {
            expect(change.preset).not.toHaveProperty('names_in_completion');
            expect(change.preset.names_behavior).toBe(legacy === true ? 1 : modern);
            if (callback !== undefined) change.preset.names_behavior = callback;
        };
        await expect(f.api.loadPreset('Legacy names')).resolves.toBe(true);
        expect(readSettings(f.directories).oai_settings.names_behavior).toBe(expected);
        if (expected === 1) expect(f.api.getPreset('in_use').settings.character_name_prefix).toBe('completion');
        expect(fs.readFileSync(file)).toEqual(original);
    });

    test.each([false, true, 'true', null])('migrates legacy settings before Helper callbacks with source deletion order (%j)', async image => {
        const f = fixture(), name = 'Legacy source settings', file = path.join(f.directories.openAI_Settings, `${name}.json`);
        const settings = readSettings(f.directories);
        Object.assign(settings.oai_settings, { bind_preset_to_connection: false, sort_models: 'context_length', group_models: false, custom_prompt_post_processing: 'strict' });
        writeSettings(f.directories, settings);
        const legacy = { image_inlining: image, media_inlining: true, video_inlining: false, audio_inlining: false,
            claude_use_sysprompt: true, use_makersuite_sysprompt: false, openrouter_sort_models: 'pricing.prompt',
            sort_models: 'alphabetically', openrouter_group_models: true, custom_prompt_post_processing: 'claude' };
        fs.writeFileSync(file, JSON.stringify(legacy));
        const bytes = fs.readFileSync(file);
        f.host.emit = async (_event, [change]) => {
            expect(change.preset).toEqual({ media_inlining: image === false ? false : true, use_sysprompt: true,
                sort_models: 'alphabetically', group_models: true, custom_prompt_post_processing: 'merge' });
            change.preset.use_sysprompt = false;
        };
        await expect(f.api.loadPreset(name)).resolves.toBe(true);
        expect(readSettings(f.directories).oai_settings).toMatchObject({ media_inlining: image === false ? false : true,
            use_sysprompt: false, sort_models: 'context_length', group_models: false, custom_prompt_post_processing: 'strict' });
        expect(fs.readFileSync(file)).toEqual(bytes);
    });
    test.each(['loadPreset', 'deletePreset', 'renamePreset'])('%s scopes the incoming selected-name view without publishing settings or changing peer accounts', async method => {
        const f = fixture(), other = fixture(), entered = Promise.withResolvers(), release = Promise.withResolvers();
        await f.api.createPreset('test');
        fs.writeFileSync(path.join(f.directories.openAI_Settings, 'AAA incoming.json'), JSON.stringify({ temperature: 0.3 }));
        const peer = createNativeResourceApi({ ...f.host });
        f.host.emit = async (_event, [change]) => {
            expect(f.api.getLoadedPresetName()).toBe('AAA incoming');
            expect(peer.getLoadedPresetName()).toBe('AAA incoming');
            expect(other.api.getLoadedPresetName()).toBe('test');
            expect(f.host.selection().presetName).toBe('test');
            expect(readSettings(f.directories).oai_settings.preset_settings_openai).toBe('test');
            entered.resolve(); await release.promise;
            expect(f.api.getLoadedPresetName()).toBe('AAA incoming');
            expect(change.presetName).toBe('AAA incoming');
        };
        const pending = f.api[method](method === 'loadPreset' ? 'AAA incoming' : 'test', 'Renamed');
        await entered.promise;
        expect(f.api.getLoadedPresetName()).toBe('test');
        expect(peer.getLoadedPresetName()).toBe('test');
        release.resolve();
        await expect(pending).resolves.toBe(true);
        expect(f.api.getLoadedPresetName()).toBe('AAA incoming');
    });

    test('expires a selected-name view in delayed work after BEFORE rejects without activation', async () => {
        const f = fixture(), release = Promise.withResolvers();
        fs.writeFileSync(path.join(f.directories.openAI_Settings, 'Unselected.json'), JSON.stringify({ temperature: 0.3 }));
        let delayed;
        f.host.emit = async () => {
            delayed = release.promise.then(() => f.api.getLoadedPresetName());
            expect(f.api.getLoadedPresetName()).toBe('Unselected');
            throw Error('checkpoint failed');
        };
        await expect(f.api.loadPreset('Unselected')).rejects.toThrow('checkpoint failed');
        release.resolve();
        await expect(delayed).resolves.toBe('test');
        expect(readSettings(f.directories).oai_settings.preset_settings_openai).toBe('test');
    });

    test.each(['test', 'Nested selected'])('a committed nested selection of %s supersedes the outer BEFORE name without publishing the outer preset', async nested => {
        const f = fixture();
        for (const name of new Set(['test', 'Outer pending', nested])) await f.api.createPreset(name);
        const outerBytes = fs.readFileSync(path.join(f.directories.openAI_Settings, 'Outer pending.json'));
        const observations = [];
        f.host.emit = async (_event, [change]) => {
            observations.push(f.api.getLoadedPresetName());
            if (change.presetName !== 'Outer pending') return;
            await f.api.loadPreset(nested);
            observations.push(f.api.getLoadedPresetName());
        };
        await expect(f.api.loadPreset('Outer pending')).rejects.toThrow(/changed/i);
        expect(observations).toEqual(['Outer pending', nested, nested]);
        expect(f.api.getLoadedPresetName()).toBe(nested);
        expect(fs.readFileSync(path.join(f.directories.openAI_Settings, 'Outer pending.json'))).toEqual(outerBytes);
    });

    test.each(['loadPreset', 'deletePreset', 'renamePreset'])('%s finalizes validated edits after an ordinary BEFORE failure without retrying it', async method => {
        const f = fixture();
        await f.api.createPreset('test');
        fs.writeFileSync(path.join(f.directories.openAI_Settings, 'AAA incoming.json'), JSON.stringify({ temperature: 0.3 }));
        const failure = new NativeHelperPresetListenerError(Error('ordinary source listener failure'));
        f.host.emit = jest.fn(async (_event, [change]) => { change.preset.temperature = 0.61; change.settings.top_p_openai = 0.42; throw failure; });
        await expect(f.api[method](method === 'loadPreset' ? 'AAA incoming' : 'test', 'Renamed')).rejects.toBe(failure);
        expect(f.host.emit).toHaveBeenCalledTimes(1);
        expect(readSettings(f.directories).oai_settings).toMatchObject({ preset_settings_openai: 'AAA incoming', temp_openai: 0.61, top_p_openai: 0.42 });
        expect(f.api.getLoadedPresetName()).toBe('AAA incoming');
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'test.json'))).toBe(method === 'loadPreset');
    });

    test.each(['image_inlining', 'video_inlining'])('does not migrate a callback-added %s into the current media control', async key => {
        const f = fixture(), file = path.join(f.directories.openAI_Settings, 'Callback media.json');
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.3 }));
        const bytes = fs.readFileSync(file), settings = readSettings(f.directories);
        settings.oai_settings.media_inlining = false;
        writeSettings(f.directories, settings);
        f.host.emit = jest.fn(async (_event, [change]) => {
            expect(change.preset).not.toHaveProperty(key);
            change.preset[key] = true;
        });
        await expect(f.api.loadPreset('Callback media')).resolves.toBe(true);
        expect(f.host.emit).toHaveBeenCalledTimes(1);
        // The adapter's fixed legacy metadata mapping is separate from the
        // current source control. A callback is not a second migration input.
        expect(readSettings(f.directories).oai_settings).toMatchObject({ media_inlining: false, [key]: true, temp_openai: 0.3 });
        expect(fs.readFileSync(file)).toEqual(bytes);
    });

    test('applies detached public before-change overrides without rewriting the named preset or losing concurrent unrelated settings', async () => {
        const f = fixture(), file = path.join(f.directories.openAI_Settings, 'Before callback.json');
        const original = { temperature: 0.3, image_inlining: false, video_inlining: true, wrap_in_quotes: true, inline_image_quality: 'low', prompts: [{ identifier: 'main', name: 'Main', system_prompt: true, role: 'system', content: 'Stored prompt', api_key: 'private-prompt-key' }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }], extensions: { vendor: { enabled: false, api_key: 'private-extension-key' }, tavern_helper: { scripts: [], variables: { retained: true } } }, api_key: 'private-preset-key' };
        fs.writeFileSync(file, JSON.stringify(original));
        const bytes = fs.readFileSync(file);
        const initial = readSettings(f.directories);
        initial.oai_settings.temp_openai = 0.5;
        initial.oai_settings.openai_api_key = 'private-current-key';
        writeSettings(f.directories, initial);
        let retained;
        f.host.emit = async (event, [change]) => {
            expect(event).toBe('oai_preset_changed_before');
            expect(change).toMatchObject({ presetName: 'Before callback', presetNameBefore: 'test' });
            expect(change.settings.preset_settings_openai).toBe('Before callback');
            expect(f.api.getLoadedPresetName()).toBe('Before callback');
            expect(JSON.stringify(change)).not.toMatch(/private-(prompt|extension|preset)-key/);
            expect(change.settings.temp_openai).toBe(0.5);
            expect(JSON.stringify(change)).not.toContain('private-current-key');
            retained = change.preset;
            retained.temperature = Number(change.settings.temp_openai) + 0.11;
            retained.prompts[0].content = 'Temporary callback prompt';
            retained.extensions.vendor.enabled = true;
            retained.image_inlining = true;
            retained.inline_image_quality = 'high';
            change.presetName = 'Must not redirect';
            const settings = readSettings(f.directories);
            settings.future_setting.changedDuringBefore = true;
            writeSettings(f.directories, settings);
            await Promise.resolve();
        };
        await expect(f.api.loadPreset('Before callback')).resolves.toBe(true);
        const saved = readSettings(f.directories);
        expect(saved.oai_settings).toMatchObject({ temp_openai: 0.61, preset_settings_openai: 'Before callback', chat_completion_source: 'openai', openai_model: 'test-model', prompts: [{ content: 'Temporary callback prompt' }], extensions: { vendor: { enabled: true }, tavern_helper: { scripts: [], variables: { retained: true } } } });
        expect(f.api.getPreset('in_use').settings).toMatchObject({ allow_sending_images: 'high', allow_sending_videos: false, wrap_user_messages_in_quotes: true });
        expect(saved.oai_settings).toMatchObject({ media_inlining: true, image_inlining: true, wrap_in_quotes: true, inline_image_quality: 'high' });
        expect(saved.oai_settings).not.toHaveProperty('video_inlining');
        expect(saved.future_setting.changedDuringBefore).toBe(true);
        expect(JSON.stringify(saved)).not.toMatch(/private-(prompt|extension|preset)-key/);
        retained.temperature = 0.99;
        expect(readSettings(f.directories).oai_settings.temp_openai).toBe(0.61);
        expect(fs.readFileSync(file)).toEqual(bytes);
    });

    test('saves the incoming BEFORE identity rather than the previously selected preset', async () => {
        const f = fixture();
        const previous = path.join(f.directories.openAI_Settings, 'test.json');
        const incoming = path.join(f.directories.openAI_Settings, 'Incoming.json');
        fs.writeFileSync(previous, JSON.stringify({ temperature: 0.2, vendor: 'previous' }));
        fs.writeFileSync(incoming, JSON.stringify({ temperature: 0.3, vendor: 'incoming' }));
        const before = fs.readFileSync(previous);
        f.host.emit = async (event, [change]) => {
            expect(event).toBe('oai_preset_changed_before');
            expect(change.settings.preset_settings_openai).toBe('Incoming');
            expect(readSettings(f.directories).oai_settings.preset_settings_openai).toBe('test');
            await change.savePreset(change.settings.preset_settings_openai, { ...change.settings, temp_openai: 0.7 }, false);
            expect(f.api.getPreset('Incoming').settings.temperature).toBe(0.7);
        };
        await expect(f.api.loadPreset('Incoming')).resolves.toBe(true);
        expect(JSON.parse(fs.readFileSync(incoming, 'utf8')).temperature).toBe(0.7);
        expect(fs.readFileSync(previous)).toEqual(before);
        expect(readSettings(f.directories).oai_settings).toMatchObject({ preset_settings_openai: 'Incoming', temp_openai: 0.3 });
    });

    test.each(['loadPreset', 'deletePreset', 'renamePreset'])('%s applies live public BEFORE settings before the incoming preset in one activation', async method => {
        const f = fixture(), name = 'AAA live settings';
        await f.api.createPreset('test');
        const file = path.join(f.directories.openAI_Settings, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.3 }));
        const bytes = fs.readFileSync(file), settings = readSettings(f.directories);
        Object.assign(settings.oai_settings, { temp_openai: 0.5, top_p_openai: 0.8, seed: 17, openai_api_key: 'private-live-key' });
        writeSettings(f.directories, settings);
        let retained;
        f.host.emit = async (_event, [change]) => {
            retained = change.settings;
            Object.assign(retained, { temp_openai: 'overwritten interim value', top_p_openai: 0.42, freq_pen_openai: 0.23 });
            delete retained.seed;
            delete retained.stream_openai;
            expect(readSettings(f.directories).oai_settings.top_p_openai).toBe(0.8);
            const concurrent = readSettings(f.directories); concurrent.future_setting.duringBefore = true;
            writeSettings(f.directories, concurrent);
            await Promise.resolve();
        };
        await expect(f.api[method](method === 'loadPreset' ? name : 'test', 'Live settings copy')).resolves.toBe(true);
        const saved = readSettings(f.directories);
        expect(saved.oai_settings).toMatchObject({ preset_settings_openai: name, temp_openai: 0.3, top_p_openai: 0.42, freq_pen_openai: 0.23, openai_model: 'test-model', openai_api_key: 'private-live-key' });
        expect(saved.oai_settings).not.toHaveProperty('seed');
        expect(saved.oai_settings).not.toHaveProperty('stream_openai');
        expect(f.api.getPreset('in_use').settings.should_stream).toBe(false);
        writeSettings(f.directories, { ...saved, future_setting: { ...saved.future_setting, laterSave: true } });
        expect(readSettings(f.directories).oai_settings).not.toHaveProperty('stream_openai');
        expect(saved.future_setting.duringBefore).toBe(true);
        retained.top_p_openai = 0.99;
        expect(readSettings(f.directories).oai_settings.top_p_openai).toBe(0.42);
        expect(fs.readFileSync(file)).toEqual(bytes);
    });

    test('incoming preset fields supersede persisted live setting deletions and later saves retain their values', async () => {
        const f = fixture();
        fs.writeFileSync(path.join(f.directories.openAI_Settings, 'Deleted stream.json'), JSON.stringify({ temperature: 0.3 }));
        f.host.emit = async (_event, [change]) => { delete change.settings.stream_openai; };
        await f.api.loadPreset('Deleted stream');
        expect(readSettings(f.directories).oai_settings).not.toHaveProperty('stream_openai');
        expect(f.api.getPreset('in_use').settings.should_stream).toBe(false);
        const file = path.join(f.directories.openAI_Settings, 'Explicit stream.json');
        fs.writeFileSync(file, JSON.stringify({ stream_openai: true }));
        f.host.emit = async (_event, [change]) => { delete change.settings.stream_openai; };
        await expect(f.api.loadPreset('Explicit stream')).resolves.toBe(true);
        expect(readSettings(f.directories).oai_settings.stream_openai).toBe(true);
        expect(readSettings(f.directories)).not.toHaveProperty('headless_oai_settings_deleted');
        expect(f.api.getPreset('in_use').settings.should_stream).toBe(true);
        writeSettings(f.directories, readSettings(f.directories));
        expect(readSettings(f.directories).oai_settings.stream_openai).toBe(true);
    });

    test.each([
        ['provider', settings => { settings.openai_model = 'forbidden'; }],
        ['credential', settings => { settings.api_key = 'forbidden'; }],
        ['unknown field', settings => { settings.unreviewed_field = true; }],
        ['nested credential', settings => { settings.extensions.vendor.api_key = 'forbidden'; }],
        ['Helper scope', settings => { settings.extensions.tavern_helper.scripts.push({ id: 'forbidden' }); }],
        ['invalid sampler', settings => { settings.top_p_openai = 'invalid'; }],
    ])('rejects a live BEFORE %s edit without any activation or file mutation', async (_label, mutate) => {
        const f = fixture(), name = 'Live settings rejected';
        const settings = readSettings(f.directories);
        settings.oai_settings.extensions = { vendor: { enabled: true }, tavern_helper: { scripts: [] } };
        writeSettings(f.directories, settings);
        const file = path.join(f.directories.openAI_Settings, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.3 }));
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json')), bytes = fs.readFileSync(file);
        f.host.emit = async (_event, [change]) => { change.settings.freq_pen_openai = 0.27; mutate(change.settings); };
        await expect(f.api.loadPreset(name)).rejects.toThrow(/public non-connection|Helper script scopes|Remove credential fields|finite number/);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
        expect(fs.readFileSync(file)).toEqual(bytes);
    });

    test.each(['loadPreset', 'deletePreset', 'renamePreset'])('%s before-change savePreset persists outgoing settings without recursively selecting or losing private data', async method => {
        const f = fixture(), next = 'AAA saved callback', oldFile = path.join(f.directories.openAI_Settings, 'test.json');
        await f.api.createPreset('test');
        const raw = JSON.parse(fs.readFileSync(oldFile, 'utf8'));
        raw.api_key = 'private-outgoing-key';
        raw.extensions.vendor = { enabled: true, api_key: 'private-outgoing-extension' };
        fs.writeFileSync(oldFile, JSON.stringify(raw));
        await f.api.loadPreset('test');
        const settings = readSettings(f.directories);
        settings.oai_settings.temp_openai = 0.47;
        settings.oai_settings.openai_api_key = 'private-current-key';
        writeSettings(f.directories, settings);
        const renameSnapshot = f.api.getPreset('test');
        const preset = structuredClone(f.api.default_preset);
        preset.settings.temperature = 0.3;
        await f.api.createPreset(next, preset);
        const nextFile = path.join(f.directories.openAI_Settings, `${next}.json`), nextBytes = fs.readFileSync(nextFile);
        let calls = 0, saved;
        f.host.emit = async (event, [change]) => {
            expect(event).toBe('oai_preset_changed_before'); calls++;
            expect(change.presetNameBefore).toBe('test');
            expect(JSON.stringify(change)).not.toContain('private-current-key');
            await change.savePreset('New callback snapshot', { ...change.settings, temp_openai: 0.12 }, false);
            expect(await change.savePreset('test', undefined, false)).toBeUndefined();
            change.settings.temp_openai = 0.48;
            expect(await change.savePreset('test', undefined, false)).toBeUndefined();
            expect(f.api.getLoadedPresetName()).toBe(next);
            saved = JSON.parse(fs.readFileSync(oldFile, 'utf8'));
        };
        await expect(f.api[method](method === 'loadPreset' ? next : 'test', 'Saved outgoing rename')).resolves.toBe(true);
        expect(calls).toBe(1);
        expect(saved).toMatchObject({ temperature: 0.48, api_key: 'private-outgoing-key', extensions: { vendor: { enabled: true, api_key: 'private-outgoing-extension' } } });
        expect(saved).not.toHaveProperty('temp_openai');
        expect(saved).not.toHaveProperty('openai_api_key');
        expect(readSettings(f.directories).oai_settings).toMatchObject({ preset_settings_openai: next, temp_openai: 0.3, openai_api_key: 'private-current-key' });
        expect(fs.readFileSync(nextFile)).toEqual(nextBytes);
        expect(JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, 'New callback snapshot.json'), 'utf8')).temperature).toBe(0.12);
        if (method === 'loadPreset') expect(JSON.parse(fs.readFileSync(oldFile, 'utf8'))).toEqual(saved);
        else expect(fs.existsSync(oldFile)).toBe(false);
        if (method === 'renamePreset') expect(f.api.getPreset('Saved outgoing rename')).toEqual(renameSnapshot);
    });

    test.each(['before save', 'after save'])('a callback-owned catalog addition cannot bless a foreign addition %s', async timing => {
        const f = fixture();
        await f.api.createPreset('test'); await f.api.createPreset('AAA inspected fallback');
        const source = path.join(f.directories.openAI_Settings, 'test.json'), sourceBytes = fs.readFileSync(source);
        const settingsBytes = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        const foreign = path.join(f.directories.openAI_Settings, 'Foreign callback competitor.json');
        f.host.emit = async (_event, [change]) => {
            if (timing === 'before save') f.host.flushSettings = async () => { fs.writeFileSync(foreign, '{"temperature":0.81}'); };
            await change.savePreset('Owned callback snapshot', { ...change.settings, temp_openai: 0.12 }, false);
            if (timing === 'after save') fs.writeFileSync(foreign, '{"temperature":0.81}');
        };
        await expect(f.api.deletePreset('test')).rejects.toThrow(/Preset catalog changed/);
        expect(fs.readFileSync(source)).toEqual(sourceBytes);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settingsBytes);
        expect(fs.readFileSync(foreign, 'utf8')).toBe('{"temperature":0.81}');
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'Owned callback snapshot.json'))).toBe(timing === 'after save');
    });

    test.each(['loadPreset', 'deletePreset', 'renamePreset'])('%s before-change savePreset may save its inspected incoming file while retaining the detached application copy', async method => {
        const f = fixture(), name = 'AAA incoming saved callback', preset = structuredClone(f.api.default_preset);
        await f.api.createPreset('test');
        preset.settings.temperature = 0.3;
        await f.api.createPreset(name, preset);
        const file = path.join(f.directories.openAI_Settings, `${name}.json`), raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        raw.api_key = 'private-incoming-key';
        fs.writeFileSync(file, JSON.stringify(raw));
        f.host.emit = async (_event, [change]) => {
            await change.savePreset(name, { ...change.settings, temp_openai: 0.72,
                prompts: change.preset.prompts, prompt_order: change.preset.prompt_order, extensions: change.preset.extensions }, false);
        };
        await expect(f.api[method](method === 'loadPreset' ? name : 'test', 'Incoming callback old copy')).resolves.toBe(true);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ temperature: 0.72, api_key: 'private-incoming-key' });
        expect(readSettings(f.directories).oai_settings).toMatchObject({ preset_settings_openai: name, temp_openai: 0.3 });
    });

    test.each([
        ['connection', preset => { preset.openai_model = 'unapproved-model'; }],
        ['credential', preset => { preset.api_key = 'unapproved-key'; }],
        ['unknown alias', preset => { preset.temp_openai = 0.99; }],
        ['Helper scope', preset => { preset.extensions.tavern_helper.scripts.push({ id: 'unapproved-script' }); }],
    ])('before-change savePreset does not hide an explicit %s edit when rebasing its saved target', async (_label, mutate) => {
        const f = fixture(), name = 'Protected saved callback';
        await f.api.createPreset(name);
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        f.host.emit = async (_event, [change]) => {
            await change.savePreset(name, { ...change.settings, temp_openai: 0.72,
                prompts: change.preset.prompts, prompt_order: change.preset.prompt_order, extensions: change.preset.extensions }, false);
            mutate(change.preset);
        };
        await expect(f.api.loadPreset(name)).rejects.toThrow(/public non-connection|Helper script scopes/);
        expect(JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, `${name}.json`), 'utf8')).temperature).toBe(0.72);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
    });

    test('before-change savePreset cannot bless another writer after its own successful target save', async () => {
        const f = fixture(), name = 'Concurrently saved callback';
        await f.api.createPreset(name);
        const file = path.join(f.directories.openAI_Settings, `${name}.json`), before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        let externalBytes;
        f.host.emit = async (_event, [change]) => {
            await change.savePreset(name, { ...change.settings, temp_openai: 0.72 }, false);
            const raw = JSON.parse(fs.readFileSync(file, 'utf8')); raw.temperature = 0.91;
            fs.writeFileSync(file, JSON.stringify(raw)); externalBytes = fs.readFileSync(file);
        };
        await expect(f.api.loadPreset(name)).rejects.toThrow('Preset changed after its before-change save');
        expect(fs.readFileSync(file)).toEqual(externalBytes);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
    });

    test('before-change controls remain live across script loads and replacing the event property does not replace the table', async () => {
        const f = fixture();
        for (const [name, temperature] of [['Metadata first', 0.63], ['Metadata second', 0.2]]) {
            const preset = structuredClone(f.api.default_preset);
            preset.settings.temperature = temperature; preset.settings.should_stream = true;
            await f.api.createPreset(name, preset);
        }
        const settings = readSettings(f.directories);
        settings.oai_settings.temp_openai = 0.4;
        settings.oai_settings.openai_api_key = 'private-metadata-key';
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'preset-control-consumer', name: 'Preset control consumer', enabled: true, data: {},
            content: `let retainedControls;
            eventOn('oai_preset_changed_before', async change => {
                const first = retainedControls === undefined;
                if (first) retainedControls = change.settingsToUpdate;
                else if (change.settingsToUpdate !== retainedControls || change.settingsToUpdate.temperature !== undefined) throw Error('Control identity or deletion was lost');
                const temperatureKey = first ? change.settingsToUpdate.temperature[1] : 'temp_openai';
                change.preset.temperature += Number(change.settings[temperatureKey]) / 10;
                const savedSettings = {};
                for (const [key, [, setting, checkbox, connection]] of Object.entries(change.settingsToUpdate)) {
                    if (connection || change.preset[key] === undefined) continue;
                    savedSettings[setting] = checkbox ? Boolean(change.preset[key]) : change.preset[key];
                }
                await change.savePreset(change.presetName + ' backup', savedSettings, false);
                delete retainedControls.temperature;
                change.settingsToUpdate = {};
                change.settings[temperatureKey] = first ? change.preset.temperature : change.settings[temperatureKey];
            });
            eventOn('consume-preset-controls', async () => {
                await loadPreset('Metadata first'); await loadPreset('Metadata second');
                insertOrAssignVariables({ selected: getLoadedPresetName() }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('consume-preset-controls');
            const saved = readSettings(f.directories);
            expect(saved.extension_settings.tavern_helper.script.scripts[0].data).toEqual({ selected: 'Metadata second' });
            expect(saved.oai_settings.temp_openai).toBeCloseTo(0.67);
            expect(saved.oai_settings).toMatchObject({ stream_openai: true, openai_model: 'test-model', openai_api_key: 'private-metadata-key' });
            for (const [name, temperature] of [['Metadata first', 0.67], ['Metadata second', undefined]]) {
                const backup = JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, `${name} backup.json`), 'utf8'));
                if (temperature === undefined) expect(backup).not.toHaveProperty('temperature');
                else expect(backup.temperature).toBeCloseTo(temperature);
                expect(backup.stream_openai).toBe(true);
                expect(backup).not.toHaveProperty('temp_openai');
                expect(backup).not.toHaveProperty('openai_model');
                expect(JSON.stringify(backup)).not.toContain('private-metadata-key');
            }
            await runtime.start(f.session, {});
            await runtime.emit('consume-preset-controls');
            expect(readSettings(f.directories).oai_settings.temp_openai).toBeCloseTo(0.697);
            expect(JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, 'Metadata first backup.json'), 'utf8')).temperature).toBeCloseTo(0.697);
        } finally { await runtime.stop(); }
    });

    test('changing a connection row flag cannot grant consent even when binding is disabled', async () => {
        const f = fixture(), name = 'Annotated unapproved connection';
        const file = path.join(f.directories.openAI_Settings, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.3, openai_model: 'unapproved-model' }));
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json')), bytes = fs.readFileSync(file);
        f.host.emit = async (_event, [change]) => { change.settingsToUpdate.openai_model[3] = false; };
        await expect(f.api.loadPreset(name)).rejects.toMatchObject({ code: 'confirmation_required' });
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
        expect(fs.readFileSync(file)).toEqual(bytes);
    });

    test.each(['loadPreset', 'deletePreset', 'renamePreset'])('%s retains deleted temperature and extensions controls for the next load and callback save', async method => {
        const f = fixture(), name = 'AAA deleted controls';
        await f.api.createPreset('test');
        const file = path.join(f.directories.openAI_Settings, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.3, extensions: { vendor: { incoming: true } } }));
        for (let index = 1; index <= 2; index++) fs.writeFileSync(path.join(f.directories.openAI_Settings, `Deleted controls backup ${index}.json`), '{}');
        const bytes = fs.readFileSync(file), settings = readSettings(f.directories);
        settings.oai_settings.temp_openai = 0.47;
        settings.oai_settings.extensions = { vendor: { outgoing: true } };
        writeSettings(f.directories, settings);
        let table, calls = 0;
        f.host.emit = async (_event, [change]) => {
            calls++;
            if (!table) {
                table = change.settingsToUpdate;
                delete table.temperature;
                delete table.extensions;
            } else {
                expect(change.settingsToUpdate).toBe(table);
                expect(table).not.toHaveProperty('temperature');
                expect(table).not.toHaveProperty('extensions');
            }
            change.settingsToUpdate = { temperature: ['', 'temp_openai', false, false] };
            await change.savePreset(`Deleted controls backup ${calls}`, change.settings, false);
        };
        await expect(f.api[method](method === 'loadPreset' ? name : 'test', 'Deleted controls rename')).resolves.toBe(true);
        // Another API wrapper for the same host retains its lazy owner table.
        await expect(createNativeResourceApi(f.host).loadPreset(name)).resolves.toBe(true);
        expect(readSettings(f.directories).oai_settings).toMatchObject({ temp_openai: 0.47, extensions: { vendor: { outgoing: true } } });
        for (let index = 1; index <= 2; index++) {
            const backup = JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, `Deleted controls backup ${index}.json`), 'utf8'));
            expect(backup).not.toHaveProperty('temperature');
            expect(backup).not.toHaveProperty('extensions');
        }
        expect(fs.readFileSync(file)).toEqual(bytes);
        const freshHost = { ...f.host, emit: async (_event, [change]) => {
            expect(change.settingsToUpdate).not.toBe(table);
            expect(change.settingsToUpdate.temperature[1]).toBe('temp_openai');
            expect(change.settingsToUpdate.extensions[1]).toBe('extensions');
        } };
        await expect(createNativeResourceApi(freshHost).loadPreset(name)).resolves.toBe(true);
        expect(readSettings(f.directories).oai_settings).toMatchObject({ temp_openai: 0.3, extensions: { vendor: { incoming: true } } });
    });

    test('empty-selector aliases apply in table order and serialize in the reverse direction after public reconciliation', async () => {
        const f = fixture(), name = 'Ordered aliases';
        fs.writeFileSync(path.join(f.directories.openAI_Settings, `${name}.json`), JSON.stringify({ temperature: 0.3, top_p: 0.8 }));
        const settings = readSettings(f.directories); settings.oai_settings.temp_openai = 0.47; writeSettings(f.directories, settings);
        const controls = new TavernHelperPresetControls();
        f.host.presetControls = controls;
        const table = controls.table;
        let calls = 0;
        f.host.emit = async (_event, [change]) => {
            expect(change.settingsToUpdate).toBe(table);
            const publicTable = controls.publicSnapshot();
            expect(publicTable).not.toHaveProperty('openai_model');
            publicTable.temperature = ['', 'top_p_openai', false, false];
            if (calls++) {
                const row = publicTable.temperature;
                delete publicTable.temperature;
                publicTable.temperature = row;
            }
            controls.reconcilePublic(publicTable);
        };
        await f.api.loadPreset(name);
        expect(readSettings(f.directories).oai_settings).toMatchObject({ temp_openai: 0.47, top_p_openai: 0.8 });
        await f.api.loadPreset(name);
        expect(readSettings(f.directories).oai_settings).toMatchObject({ temp_openai: 0.47, top_p_openai: 0.3, openai_model: 'test-model' });
        f.host.emit = async (_event, [change]) => { await change.savePreset('Alias direction backup', change.settings, false); };
        await f.api.loadPreset(name);
        expect(JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, 'Alias direction backup.json'), 'utf8'))).toMatchObject({ temperature: 0.3, top_p: 0.3 });
    });

    test('a nested BEFORE save snapshots current aliases and values synchronously before its first await', async () => {
        const f = fixture(), name = 'Call-time controls';
        fs.writeFileSync(path.join(f.directories.openAI_Settings, `${name}.json`), JSON.stringify({ temperature: 0.3 }));
        const settings = readSettings(f.directories); Object.assign(settings.oai_settings, { temp_openai: 0.47, top_p_openai: 0.8, freq_pen_openai: 0.12 }); writeSettings(f.directories, settings);
        f.host.emit = async (_event, [change]) => {
            delete change.settingsToUpdate.top_p;
            change.settingsToUpdate.temperature = ['', 'top_p_openai', false, false];
            f.host.flushSettings = async () => { await Promise.resolve(); };
            const saved = change.savePreset('Call-time backup', change.settings, false);
            change.settingsToUpdate.temperature = ['', 'freq_pen_openai', true, false];
            change.settings.top_p_openai = 0.91;
            await saved;
        };
        await f.api.loadPreset(name);
        const saved = JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, 'Call-time backup.json'), 'utf8'));
        expect(saved.temperature).toBe(0.8);
        expect(saved).not.toHaveProperty('top_p');
        expect(readSettings(f.directories).oai_settings).toMatchObject({ temp_openai: 0.47, top_p_openai: 0.91, freq_pen_openai: 0.3 });
    });

    test.each([[false, false, true], [true, false, false], [true, true, true]])('connection binding=%s, deleted row=%s authorizes only effective writes', async (bound, deleted, succeeds) => {
        const f = fixture(), name = 'Effective connection';
        const file = path.join(f.directories.openAI_Settings, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.3, openai_model: 'unapproved-model' }));
        const bytes = fs.readFileSync(file), settings = readSettings(f.directories); settings.oai_settings.bind_preset_to_connection = bound; writeSettings(f.directories, settings);
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        f.host.emit = async (_event, [change]) => { if (deleted) delete change.settingsToUpdate.openai_model; };
        if (succeeds) {
            await expect(f.api.loadPreset(name)).resolves.toBe(true);
            expect(readSettings(f.directories).oai_settings).toMatchObject({ openai_model: 'test-model', temp_openai: 0.3 });
        } else {
            await expect(f.api.loadPreset(name)).rejects.toMatchObject({ code: 'confirmation_required' });
            expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
        }
        expect(fs.readFileSync(file)).toEqual(bytes);
    });

    test('public connection flags gate sampler and extensions rows before the extensions reset', async () => {
        const f = fixture(), name = 'Public gated controls';
        fs.writeFileSync(path.join(f.directories.openAI_Settings, `${name}.json`), JSON.stringify({ temperature: 0.3 }));
        const settings = readSettings(f.directories); Object.assign(settings.oai_settings, { temp_openai: 0.47, extensions: { retained: true }, bind_preset_to_connection: false }); writeSettings(f.directories, settings);
        f.host.emit = async (_event, [change]) => {
            change.settingsToUpdate.temperature[3] = true;
            change.settingsToUpdate.extensions[3] = true;
        };
        await f.api.loadPreset(name);
        expect(readSettings(f.directories).oai_settings).toMatchObject({ temp_openai: 0.47, extensions: { retained: true } });
    });

    test.each([
        ['unknown row', table => { table.unknown = ['', 'temp_openai', false, false]; }],
        ['nonempty selector', table => { table.temperature[0] = '#other-control'; }],
        ['alias with input effects', table => { table.temperature[1] = 'top_p_openai'; }],
        ['checkbox with input effects', table => { table.temperature[2] = true; }],
        ['connection alias', table => { table.temperature = ['', 'openai_model', false, false]; }],
        ['credential alias', table => { table.temperature = ['', 'openai_api_key', false, false]; }],
        ['private source identity', table => { table.prompts = ['', 'send_if_empty', false, false]; }],
        ['private destination identity', table => { table.temperature = ['', 'extensions', false, false]; }],
        ['connection source identity', table => { table.openai_model = ['', 'temp_openai', false, false]; }],
        ['invalid flag', table => { table.temperature[3] = 'false'; }],
        ['accessor', table => { Object.defineProperty(table, 'temperature', { configurable: true, enumerable: true, get() { throw Error('Accessor must not execute'); } }); }],
    ])('rejects unsupported %s control mutations before a nested save or activation publishes', async (_label, mutate) => {
        const f = fixture(), name = 'Invalid controls';
        const file = path.join(f.directories.openAI_Settings, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.3 }));
        const bytes = fs.readFileSync(file), settings = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        f.host.emit = async (_event, [change]) => {
            mutate(change.settingsToUpdate);
            await change.savePreset('Forbidden controls backup', change.settings, false);
        };
        await expect(f.api.loadPreset(name)).rejects.toThrow('Unsupported preset control table mutation');
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'Forbidden controls backup.json'))).toBe(false);
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settings);
    });

    test('validates a re-aliased value against its effective destination before writing settings', async () => {
        const f = fixture(), name = 'Invalid alias destination';
        const file = path.join(f.directories.openAI_Settings, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify({ send_if_empty: 'not a sampler' }));
        const bytes = fs.readFileSync(file), settings = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        f.host.emit = async (_event, [change]) => { change.settingsToUpdate.send_if_empty = ['', 'top_p_openai', false, false]; };
        await expect(f.api.loadPreset(name)).rejects.toThrow('top_p must be a finite number');
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settings);
    });

    test('public reconciliation rejects hidden connection rows atomically and retains the owner table', async () => {
        const controls = new TavernHelperPresetControls(), table = controls.table;
        const before = controls.snapshot(), incoming = controls.publicSnapshot();
        incoming.openai_model = ['', 'openai_model', false, false];
        expect(() => controls.reconcilePublic(incoming)).toThrow('Unsupported preset control table mutation');
        expect(controls.table).toBe(table);
        expect(controls.snapshot()).toEqual(before);
    });

    test.each(['owner', 'selection', 'preset file'])('before-change savePreset cannot publish after a pending %s conflict', async kind => {
        const f = fixture(), name = 'Pending saved callback';
        await f.api.createPreset('test'); await f.api.createPreset(name);
        const source = path.join(f.directories.openAI_Settings, 'test.json'), incoming = path.join(f.directories.openAI_Settings, `${name}.json`);
        const settingsBytes = fs.readFileSync(path.join(f.directories.root, 'settings.json')), incomingBytes = fs.readFileSync(incoming);
        let entered, release, calls = 0;
        const pending = new Promise(resolve => { entered = resolve; });
        f.host.emit = async (_event, [change]) => {
            calls++;
            delete change.settingsToUpdate.temperature;
            f.host.flushSettings = async () => { entered(); await new Promise(resolve => { release = resolve; }); };
            await change.savePreset('test', { ...change.settings, temp_openai: 0.41 }, false);
        };
        const result = f.api.loadPreset(name).then(() => null, error => error);
        await pending;
        if (kind === 'owner') f.loseOwner();
        if (kind === 'selection') f.select({ presetName: 'Changed selection', characterId: 'alice', chatId: 'main' });
        if (kind === 'preset file') {
            const raw = JSON.parse(fs.readFileSync(source, 'utf8')); raw.temperature = 0.91;
            fs.writeFileSync(source, JSON.stringify(raw));
        }
        const sourceBytes = fs.readFileSync(source);
        release();
        expect(String(await result)).toMatch(/owner lost|selection changed|Preset changed/);
        expect(calls).toBe(1);
        expect(fs.readFileSync(source)).toEqual(sourceBytes);
        expect(fs.readFileSync(incoming)).toEqual(incomingBytes);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settingsBytes);
    });

    test('before-change savePreset reports a saved file with unconfirmed activation as unknown without connection changes or replay', async () => {
        const f = fixture(), outer = 'Rejected saved activation', target = 'Unapproved saved connection';
        await f.api.createPreset(outer);
        const settings = readSettings(f.directories); settings.oai_settings.bind_preset_to_connection = true; writeSettings(f.directories, settings);
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        let calls = 0;
        f.host.emit = async (_event, [change]) => {
            if (change.presetName !== outer) return;
            calls++;
            await change.savePreset(target, { ...change.settings, openai_model: 'unapproved-model', temp_openai: 0.31 });
        };
        await expect(f.api.loadPreset(outer)).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(calls).toBe(1);
        expect(JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, `${target}.json`), 'utf8'))).toMatchObject({ openai_model: 'unapproved-model', temperature: 0.31 });
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
    });

    test.each(['omitted', 'undefined'])('before-change savePreset defaults %s settings to real lifecycle activation and supersedes the outer native script selection without deadlock', async mode => {
        const f = fixture();
        await f.api.createPreset('Outer saved callback');
        const outerFile = path.join(f.directories.openAI_Settings, 'Outer saved callback.json'), outerBytes = fs.readFileSync(outerFile);
        const settings = readSettings(f.directories);
        settings.oai_settings.openai_api_key = 'private-current-key';
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'saved-callback-runtime', name: 'Saved callback', enabled: true, data: {},
            content: `eventOn('oai_preset_changed_before', async change => {
                if (change.presetName !== 'Outer saved callback') return;
                change.settings.temp_openai = 0.42;
                const result = await change.savePreset('Nested saved callback'${mode === 'undefined' ? ', undefined' : ''});
                insertOrAssignVariables({ returnedVoid: result === undefined, selectedInside: getLoadedPresetName(), names: getPresetNames() }, { type: 'script' });
            });
            eventOn('load-saved-callback', async () => {
                try { await loadPreset('Outer saved callback'); }
                catch (error) { insertOrAssignVariables({ error: String(error) }, { type: 'script' }); }
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('load-saved-callback');
            const saved = readSettings(f.directories), data = saved.extension_settings.tavern_helper.script.scripts[0].data;
            expect(data).toMatchObject({ returnedVoid: true, selectedInside: 'Nested saved callback', error: expect.stringContaining('selection changed') });
            expect(data.names.at(-1)).toBe('Nested saved callback');
            expect(saved.oai_settings).toMatchObject({ preset_settings_openai: 'Nested saved callback', temp_openai: 0.42, openai_api_key: 'private-current-key' });
            const native = JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, 'Nested saved callback.json'), 'utf8'));
            expect(native).toMatchObject({ temperature: 0.42 });
            expect(native).not.toHaveProperty('openai_api_key');
            expect(fs.readFileSync(outerFile)).toEqual(outerBytes);
        } finally { await runtime.stop(); }
    });

    test('before-change savePreset retained by another live script cannot outlive its receiving script instance', async () => {
        const f = fixture(); await f.api.createPreset('Retained saved callback');
        const settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'saved-callback-holder', name: 'Callback holder', enabled: true, data: {},
            content: `let retained;
            eventOn('capture-saved-callback', callback => { retained = callback; });
            eventOn('capture-through-load', async () => { await loadPreset('Retained saved callback'); });
            eventOn('invoke-retained-save', async () => {
                try { await retained('Forbidden late saved callback', { temp_openai: 0.21 }, false); }
                catch (error) { insertOrAssignVariables({ error: String(error), loaded: getLoadedPresetName() }, { type: 'script' }); }
            });`,
        }, {
            type: 'script', id: 'saved-callback-recipient', name: 'Callback recipient', enabled: true, data: {},
            content: `eventOn('oai_preset_changed_before', change => eventEmit('capture-saved-callback', change.savePreset));`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            const started = await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('capture-through-load');
            await runtime.restartScript(f.session, started.scripts.find(script => script.id === 'saved-callback-recipient').key);
            await runtime.emit('invoke-retained-save');
            const saved = readSettings(f.directories);
            expect(saved.extension_settings.tavern_helper.script.scripts[0].data).toMatchObject({ error: expect.stringMatching(/stopped|active|owner/i), loaded: 'Retained saved callback' });
            expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'Forbidden late saved callback.json'))).toBe(false);
        } finally { await runtime.stop(); }
    });

    test.each([
        ['missing', undefined], ['removed by callback', { vendor: { selected: true } }],
    ])('clears previous active extensions when the selected preset extensions are %s', async (_label, extensions) => {
        const f = fixture(), file = path.join(f.directories.openAI_Settings, 'No inherited extensions.json');
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.3, ...(extensions === undefined ? {} : { extensions }) }));
        const bytes = fs.readFileSync(file), settings = readSettings(f.directories);
        settings.oai_settings.extensions = { vendor: { previous: true }, tavern_helper: { scripts: [{ id: 'previous-script' }], variables: { previous: true } }, regex_scripts: [{ id: 'previous-regex', placement: [], findRegex: 'old', replaceString: '' }] };
        const globalExtensions = structuredClone(settings.extension_settings);
        writeSettings(f.directories, settings);
        f.host.emit = async (event, [change]) => {
            expect(event).toBe('oai_preset_changed_before');
            expect(f.api.getPreset('in_use').extensions.vendor).toEqual({ previous: true });
            delete change.preset.extensions;
        };
        await expect(f.api.loadPreset('No inherited extensions')).resolves.toBe(true);
        expect(readSettings(f.directories).oai_settings.extensions).toEqual({});
        expect(f.api.getPreset('in_use').extensions).toEqual({ regex_scripts: [] });
        expect(readSettings(f.directories).extension_settings).toEqual(globalExtensions);
        expect(fs.readFileSync(file)).toEqual(bytes);
    });

    test.each([
        ['connection', preset => { preset.openai_model = 'unapproved-model'; }],
        ['credential', preset => { preset.api_key = 'unapproved-key'; }],
        ['nested credential', preset => { preset.extensions.vendor.api_key = 'unapproved-key'; }],
        ['new nested credential', preset => { preset.extensions.vendor.other_api_key = 'unapproved-key'; }],
        ['Helper scope', preset => { preset.extensions.tavern_helper.scripts.push({ id: 'unapproved-script' }); }],
    ])('rejects a before-change %s mutation before changing settings or files', async (_label, mutate) => {
        const f = fixture(), file = path.join(f.directories.openAI_Settings, 'Rejected callback.json');
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.3, extensions: { vendor: { api_key: 'private-key' }, tavern_helper: { scripts: [] } } }));
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json')), bytes = fs.readFileSync(file);
        f.host.emit = async (_event, [change]) => { mutate(change.preset); };
        await expect(f.api.loadPreset('Rejected callback')).rejects.toThrow(/public non-connection|Private preset|Helper script scopes|Remove credential fields/);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
        expect(fs.readFileSync(file)).toEqual(bytes);
    });

    test.each(['owner', 'active settings', 'preset file'])('does not apply or retry a before-change result after a pending %s conflict', async kind => {
        const f = fixture(), file = path.join(f.directories.openAI_Settings, 'Pending callback.json');
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.3 }));
        const originalSettings = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        const originalPreset = fs.readFileSync(file);
        let release, entered, calls = 0;
        const pending = new Promise(resolve => { entered = resolve; });
        f.host.emit = async (_event, [change]) => { calls++; delete change.settingsToUpdate.temperature; change.preset.temperature = 0.61; change.settings.top_p_openai = 0.42; entered(); await new Promise(resolve => { release = resolve; }); };
        const result = f.api.loadPreset('Pending callback').then(() => null, error => error);
        await pending;
        if (kind === 'owner') f.loseOwner();
        if (kind === 'active settings') { const settings = readSettings(f.directories); settings.oai_settings.temp_openai = 0.92; writeSettings(f.directories, settings); }
        if (kind === 'preset file') fs.writeFileSync(file, JSON.stringify({ temperature: 0.83 }));
        const expectedSettings = kind === 'active settings' ? fs.readFileSync(path.join(f.directories.root, 'settings.json')) : originalSettings;
        const expectedPreset = kind === 'preset file' ? fs.readFileSync(file) : originalPreset;
        release();
        expect(String(await result)).toMatch(/owner lost|configuration changed/);
        expect(calls).toBe(1);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(expectedSettings);
        expect(fs.readFileSync(file)).toEqual(expectedPreset);
    });

    test.each(['deletePreset', 'renamePreset'])('%s prepares a detached redacted fallback override before entering the mutation queue', async method => {
        const f = fixture(), name = 'AAA lifecycle fallback';
        await f.api.createPreset('test');
        const sourceFile = path.join(f.directories.openAI_Settings, 'test.json'), sourcePreset = f.api.getPreset('test');
        const preset = structuredClone(f.api.default_preset);
        preset.prompts = [{ id: 'main', name: 'Main', enabled: true, role: 'system', content: 'Stored fallback prompt' }];
        preset.extensions.vendor = { enabled: false };
        await f.api.createPreset(name, preset);
        const file = path.join(f.directories.openAI_Settings, `${name}.json`), raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        raw.api_key = 'private-fallback-key';
        raw.prompts[0].api_key = 'private-fallback-prompt';
        raw.extensions.vendor.api_key = 'private-fallback-extension';
        raw.names_in_completion = true;
        fs.writeFileSync(file, JSON.stringify(raw));
        const bytes = fs.readFileSync(file), settings = readSettings(f.directories);
        settings.oai_settings.openai_api_key = 'private-current-key';
        writeSettings(f.directories, settings);
        const events = [];
        let insideMutation = false, retained;
        f.host.emit = async (event, [change]) => {
            expect(insideMutation).toBe(false);
            expect(event).toBe('oai_preset_changed_before');
            expect(change).toMatchObject({ presetName: name, presetNameBefore: 'test', preset: { names_behavior: 1 } });
            expect(change.preset).not.toHaveProperty('names_in_completion');
            expect(JSON.stringify(change)).not.toMatch(/private-fallback|private-current/);
            expect(f.api.getLoadedPresetName()).toBe(name);
            events.push('before');
            retained = change.preset;
            retained.temperature = 0.61;
            retained.prompts[0].content = 'Temporary fallback prompt';
            retained.extensions.vendor.enabled = true;
            retained.image_inlining = true;
            retained.inline_image_quality = 'high';
            await Promise.resolve();
        };
        f.host.mutatePreset = async operation => {
            events.push('queue'); insideMutation = true;
            try {
                return await operation(async (selected, activate) => {
                    expect(selected).toBe(name); events.push('select'); activate(); events.push('activated');
                });
            } finally { insideMutation = false; }
        };
        await expect(f.api[method]('test', 'Lifecycle renamed')).resolves.toBe(true);
        expect(events).toEqual(['before', 'queue', 'select', 'activated']);
        expect(f.api.getLoadedPresetName()).toBe(name);
        expect(f.api.getPreset('in_use')).toMatchObject({ settings: { temperature: 0.61, character_name_prefix: 'completion', allow_sending_images: 'high' }, prompts: [{ id: 'main', content: 'Temporary fallback prompt' }], extensions: { vendor: { enabled: true } } });
        const saved = readSettings(f.directories);
        expect(saved.oai_settings).toMatchObject({ openai_model: 'test-model', chat_completion_source: 'openai', openai_api_key: 'private-current-key' });
        expect(saved.future_setting).toEqual(settings.future_setting);
        expect(saved.extension_settings).toEqual(settings.extension_settings);
        expect(JSON.stringify(saved)).not.toContain('private-fallback');
        retained.temperature = 0.99;
        expect(readSettings(f.directories).oai_settings.temp_openai).toBe(0.61);
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(fs.existsSync(sourceFile)).toBe(false);
        if (method === 'renamePreset') expect(f.api.getPreset('Lifecycle renamed')).toEqual(sourcePreset);
    });

    test.each(['deletePreset', 'renamePreset'])('%s permits an explicit before-listener selection outside the queue but rejects the superseded mutation', async method => {
        const f = fixture(), fallback = 'AAA reentrant fallback', explicit = 'ZZZ explicit selection';
        for (const name of ['test', fallback, explicit]) await f.api.createPreset(name);
        const source = path.join(f.directories.openAI_Settings, 'test.json'), before = fs.readFileSync(source);
        let insideMutation = false, calls = 0;
        f.host.selectPreset = async (_name, activate) => { expect(insideMutation).toBe(false); activate(); };
        f.host.mutatePreset = async operation => {
            insideMutation = true;
            try { return await operation(async (_name, activate) => activate()); }
            finally { insideMutation = false; }
        };
        f.host.emit = async (_event, [change]) => {
            expect(insideMutation).toBe(false);
            if (change.presetName !== fallback) return;
            calls++;
            await expect(f.api.loadPreset(explicit)).resolves.toBe(true);
        };
        await expect(f.api[method]('test', 'Must not be copied')).rejects.toThrow('Active preset configuration changed');
        expect(calls).toBe(1);
        expect(f.api.getLoadedPresetName()).toBe(explicit);
        expect(fs.readFileSync(source)).toEqual(before);
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'Must not be copied.json'))).toBe(false);
    });

    test.each(['deletePreset', 'renamePreset'].flatMap(method => ['connection', 'Helper scope', 'private URL', 'private array'].map(kind => [method, kind])))('%s rejects a %s fallback override before publishing settings or a rename copy', async (method, kind) => {
        const f = fixture(), name = 'AAA protected fallback';
        await f.api.createPreset('test');
        await f.api.createPreset(name);
        const file = path.join(f.directories.openAI_Settings, `${name}.json`), raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        raw.extensions.vendor = { endpoint: 'https://reader:private-fallback-url@example.invalid/v1', entries: [{ api_key: 'private-fallback-array', label: 'Stored' }] };
        fs.writeFileSync(file, JSON.stringify(raw));
        const source = path.join(f.directories.openAI_Settings, 'test.json'), sourceBytes = fs.readFileSync(source), bytes = fs.readFileSync(file);
        const settingsFile = path.join(f.directories.root, 'settings.json'), settings = fs.readFileSync(settingsFile);
        let calls = 0;
        f.host.emit = async (_event, [change]) => {
            calls++;
            expect(JSON.stringify(change)).not.toMatch(/private-fallback/);
            if (kind === 'connection') change.preset.openai_model = 'unapproved-model';
            if (kind === 'Helper scope') change.preset.extensions.tavern_helper.scripts.push({ id: 'unapproved-script' });
            if (kind === 'private URL') change.preset.extensions.vendor.endpoint = 'https://changed.invalid/v1';
            if (kind === 'private array') change.preset.extensions.vendor.entries[0].label = 'Changed';
        };
        await expect(f.api[method]('test', 'Rejected fallback copy')).rejects.toThrow(/public non-connection|Private preset|Helper script scopes/);
        expect(calls).toBe(1);
        expect(fs.readFileSync(settingsFile)).toEqual(settings);
        expect(fs.readFileSync(source)).toEqual(sourceBytes);
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'Rejected fallback copy.json'))).toBe(false);
    });

    test.each(['deletePreset', 'renamePreset'].flatMap(method => ['owner', 'active settings', 'fallback file', 'source file', 'catalog'].map(kind => [method, kind])))('%s does not apply or replay a pending fallback after a %s conflict', async (method, kind) => {
        const f = fixture(), name = 'AAA pending fallback';
        await f.api.createPreset('test');
        await f.api.createPreset(name);
        const source = path.join(f.directories.openAI_Settings, 'test.json'), fallback = path.join(f.directories.openAI_Settings, `${name}.json`);
        let entered, release, calls = 0;
        const pending = new Promise(resolve => { entered = resolve; });
        f.host.emit = async (_event, [change]) => {
            calls++; change.preset.temperature = 0.61; entered(); await new Promise(resolve => { release = resolve; });
        };
        const result = f.api[method]('test', 'Pending fallback copy').then(() => null, error => error);
        await pending;
        if (kind === 'owner') f.loseOwner();
        if (kind === 'active settings') {
            const settings = readSettings(f.directories); settings.oai_settings.temp_openai = 0.92; writeSettings(f.directories, settings);
        }
        if (kind === 'fallback file' || kind === 'source file') {
            const file = kind === 'fallback file' ? fallback : source, raw = JSON.parse(fs.readFileSync(file, 'utf8'));
            raw.temperature = 0.83; fs.writeFileSync(file, JSON.stringify(raw));
        }
        if (kind === 'catalog') fs.writeFileSync(path.join(f.directories.openAI_Settings, '000 new first preset.json'), JSON.stringify({ temperature: 0.12 }));
        const settingsFile = path.join(f.directories.root, 'settings.json'), settings = fs.readFileSync(settingsFile);
        const sourceBytes = fs.readFileSync(source), fallbackBytes = fs.readFileSync(fallback);
        release();
        expect(String(await result)).toMatch(/owner lost|changed/i);
        expect(calls).toBe(1);
        expect(fs.readFileSync(settingsFile)).toEqual(settings);
        expect(fs.readFileSync(source)).toEqual(sourceBytes);
        expect(fs.readFileSync(fallback)).toEqual(fallbackBytes);
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'Pending fallback copy.json'))).toBe(false);
    });

    test.each(['deletePreset', 'renamePreset'].flatMap(method => ['owner', 'catalog'].map(kind => [method, kind])))('%s rechecks the %s fence after an asynchronous runtime handoff', async (method, kind) => {
        const f = fixture(), name = 'AAA handoff fallback';
        await f.api.createPreset('test');
        await f.api.createPreset(name);
        const source = path.join(f.directories.openAI_Settings, 'test.json'), sourceBytes = fs.readFileSync(source);
        const settingsFile = path.join(f.directories.root, 'settings.json'), settings = fs.readFileSync(settingsFile);
        let entered, release, calls = 0;
        const pending = new Promise(resolve => { entered = resolve; });
        f.host.selectPreset = async (_name, activate) => {
            calls++; entered(); await new Promise(resolve => { release = resolve; }); activate();
        };
        const result = f.api[method]('test', '000 staged rename').then(() => null, error => error);
        await pending;
        if (kind === 'owner') f.loseOwner();
        else fs.writeFileSync(path.join(f.directories.openAI_Settings, '000 earlier fallback.json'), JSON.stringify({ temperature: 0.12 }));
        release();
        expect(String(await result)).toMatch(/owner lost|replacement preset changed/);
        expect(calls).toBe(1);
        expect(fs.readFileSync(settingsFile)).toEqual(settings);
        expect(fs.readFileSync(source)).toEqual(sourceBytes);
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, '000 staged rename.json'))).toBe(false);
    });


    test.each([
        ['omitted', undefined, 'disabled'], ['disabled', false, 'disabled'], ['enabled', true, 'high'],
    ])('projects %s image inlining consistently for named and active source presets', (label, enabled, expected) => {
        const f = fixture(), settings = readSettings(f.directories);
        delete settings.oai_settings.image_inlining;
        settings.oai_settings.inline_image_quality = 'high';
        if (enabled !== undefined) settings.oai_settings.image_inlining = enabled;
        settings.oai_settings.video_inlining = enabled === true;
        writeSettings(f.directories, settings);
        const raw = { prompts: [], prompt_order: [], inline_image_quality: 'high', video_inlining: enabled === true, ...(enabled === undefined ? {} : { image_inlining: enabled }) };
        const file = path.join(f.directories.openAI_Settings, 'Image setting.json');
        fs.writeFileSync(file, JSON.stringify(raw));
        const namedBytes = fs.readFileSync(file), settingsBytes = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        expect(f.api.getPreset('Image setting').settings.allow_sending_images).toBe(expected);
        expect(f.api.getPreset('in_use').settings.allow_sending_images).toBe(expected);
        expect(f.api.getPreset('Image setting').settings.allow_sending_videos).toBe(enabled === true);
        expect(f.api.getPreset('in_use').settings.allow_sending_videos).toBe(enabled === true);
        expect(fs.readFileSync(file)).toEqual(namedBytes);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settingsBytes);
    });
    test('stores Helper image/video metadata with validation and resets disabled image quality to source auto', async () => {
        const f = fixture();
        await f.api.createPreset('Media metadata');
        const file = path.join(f.directories.openAI_Settings, 'Media metadata.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        raw.image_inlining = true;
        raw.inline_image_quality = 'high';
        raw.video_inlining = false;
        raw.vendor_native = { keep: true };
        fs.writeFileSync(file, JSON.stringify(raw));

        await f.api.setPreset('Media metadata', { settings: { allow_sending_images: 'low', allow_sending_videos: true } });
        expect(f.api.getPreset('Media metadata').settings).toMatchObject({ allow_sending_images: 'low', allow_sending_videos: true });
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ image_inlining: true, inline_image_quality: 'low', video_inlining: true, vendor_native: { keep: true } });

        await f.api.setPreset('Media metadata', { settings: { allow_sending_images: 'disabled', allow_sending_videos: false } });
        expect(f.api.getPreset('Media metadata').settings).toMatchObject({ allow_sending_images: 'disabled', allow_sending_videos: false });
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(saved).toMatchObject({ image_inlining: false, inline_image_quality: 'auto', video_inlining: false, vendor_native: { keep: true } });
        const before = fs.readFileSync(file);
        await expect(f.api.setPreset('Media metadata', { settings: { allow_sending_images: 'ultra' } })).rejects.toThrow('inline_image_quality');
        await expect(f.api.setPreset('Media metadata', { settings: { allow_sending_videos: 'true' } })).rejects.toThrow('video_inlining');
        expect(fs.readFileSync(file)).toEqual(before);

        const invalid = structuredClone(f.api.default_preset);
        invalid.settings.allow_sending_images = 'invalid';
        await expect(f.api.createPreset('Invalid media', invalid)).rejects.toThrow('inline_image_quality');
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'Invalid media.json'))).toBe(false);
    });

    test('renames an inactive preset through the Helper projection so legacy prompts cannot override modern instructions', async () => {
        const f = fixture();
        await f.api.createPreset('Original');
        const originalFile = path.join(f.directories.openAI_Settings, 'Original.json');
        const raw = JSON.parse(fs.readFileSync(originalFile, 'utf8'));
        raw.vendor_native = { values: ['unchanged', 42] };
        raw.prompts[0].vendor_native_prompt = { keep: true };
        raw.custom_model = 'preserved-model';
        raw.main_prompt = 'Legacy instruction'; raw.names_in_completion = true;
        raw.prompts.unshift({ identifier: 'main', name: 'Main', role: 'system', content: 'Modern instruction', system_prompt: true, marker: false, forbid_overrides: true });
        raw.prompt_order.find(order => order.character_id === 100001).order.unshift({ identifier: 'main', enabled: true });
        fs.writeFileSync(originalFile, JSON.stringify(raw));
        const sourcePreset = f.api.getPreset('Original');
        const settings = readSettings(f.directories);
        await expect(f.api.renamePreset('Original', 'Renamed')).resolves.toBe(true);
        const renamed = JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, 'Renamed.json'), 'utf8'));
        for (const key of ['vendor_native', 'custom_model', 'main_prompt', 'names_in_completion']) expect(renamed).not.toHaveProperty(key);
        expect(renamed.prompts.find(prompt => prompt.identifier === 'main')).toMatchObject({ content: 'Modern instruction', forbid_overrides: false });
        expect(renamed.prompts.find(prompt => prompt.vendor_native_prompt)?.vendor_native_prompt).toEqual({ keep: true });
        expect(f.api.getPreset('Renamed')).toEqual(sourcePreset);
        expect(fs.existsSync(originalFile)).toBe(false);
        expect(readSettings(f.directories)).toEqual(settings);
        await f.api.loadPreset('Renamed');
        expect(readSettings(f.directories).oai_settings.prompts.find(prompt => prompt.identifier === 'main').content).toBe('Modern instruction');
    });

    test('retains private inactive preset leaves server-side through the normalized renamed copy', async () => {
        const f = fixture();
        await f.api.createPreset('Protected');
        const file = path.join(f.directories.openAI_Settings, 'Protected.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        raw.custom_include_headers = 'Authorization: Bearer rename-held-credential';
        raw.extensions.secret = 'held-extension-value';
        fs.writeFileSync(file, JSON.stringify(raw));
        const settings = readSettings(f.directories);
        await expect(f.api.renamePreset('Protected', 'Private renamed')).resolves.toBe(true);
        expect(JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, 'Private renamed.json'), 'utf8'))).toMatchObject({ custom_include_headers: raw.custom_include_headers, extensions: { secret: raw.extensions.secret } });
        expect(fs.existsSync(file)).toBe(false);
        const projected = f.api.getPreset('Private renamed');
        expect(projected.extensions.secret).toBe('[redacted]');
        expect(JSON.stringify(projected)).not.toContain('held-extension-value');
        expect(readSettings(f.directories)).toEqual(settings);
    });

    test('preserves the original and reports unknown if the exclusive renamed copy is only partly written', async () => {
        const f = fixture();
        await f.api.createPreset('Original');
        const source = path.join(f.directories.openAI_Settings, 'Original.json'), original = fs.readFileSync(source);
        const destination = path.join(f.directories.openAI_Settings, 'Partial renamed.json'), write = fs.writeFileSync;
        const failure = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, ...args) => {
            if (typeof file === 'number') { write(file, '{'); throw Error('Injected storage failure'); }
            return write(file, ...args);
        });
        await expect(f.api.renamePreset('Original', 'Partial renamed')).rejects.toMatchObject({ code: 'unknown', status: 409 });
        failure.mockRestore();
        expect(fs.readFileSync(source)).toEqual(original);
        expect(fs.readFileSync(destination, 'utf8')).toBe('{');
    });

    test('uses the normalized renamed snapshot for the only remaining fallback before and after callbacks', async () => {
        const f = fixture();
        await f.api.createPreset('test');
        for (const name of f.api.getPresetNames().filter(name => name !== 'test' && name !== 'in_use')) await f.api.deletePreset(name);
        const file = path.join(f.directories.openAI_Settings, 'test.json'), raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        raw.main_prompt = 'Legacy instruction';
        raw.prompts.unshift({ identifier: 'main', name: 'Main', role: 'system', content: 'Modern instruction', system_prompt: true, marker: false, forbid_overrides: true });
        raw.prompt_order[0].order.unshift({ identifier: 'main', enabled: true });
        fs.writeFileSync(file, JSON.stringify(raw));
        const events = [];
        f.host.emit = async (event, [change]) => {
            events.push(event);
            expect(change.presetName).toBe('Only renamed');
            expect(change.preset).not.toHaveProperty('main_prompt');
            expect(change.preset.prompts[0]).toMatchObject({ content: 'Modern instruction', forbid_overrides: false });
            change.preset.prompts[0].content = 'Callback instruction';
        };
        await expect(f.api.renamePreset('test', 'Only renamed')).resolves.toBe(true);
        expect(events).toEqual(['oai_preset_changed_before']);
        expect(f.api.getLoadedPresetName()).toBe('Only renamed');
        expect(f.api.getPreset('in_use').prompts[0].content).toBe('Callback instruction');
        expect(f.api.getPreset('Only renamed').prompts[0].content).toBe('Modern instruction');
        expect(fs.existsSync(file)).toBe(false);
    });

    test('requires connection consent for an active-preset fallback before creating a rename destination', async () => {
        const f = fixture();
        await f.api.createPreset('test');
        const fallback = f.api.getPresetNames().find(name => name !== 'in_use' && name !== 'test');
        expect(fallback).toBeDefined();
        fs.writeFileSync(path.join(f.directories.openAI_Settings, `${fallback}.json`), JSON.stringify({ chat_completion_source: 'claude' }));
        const bound = readSettings(f.directories); bound.oai_settings.bind_preset_to_connection = true; writeSettings(f.directories, bound);
        const file = path.join(f.directories.openAI_Settings, 'test.json'), bytes = fs.readFileSync(file), settings = readSettings(f.directories);
        await expect(f.api.renamePreset('test', 'MustNotAppear')).rejects.toThrow('Explicit confirmation is required');
        await expect(f.api.renamePreset('test', fallback)).rejects.toThrow('Explicit confirmation is required');
        await expect(f.api.deletePreset('test')).rejects.toThrow('Explicit confirmation is required');
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(readSettings(f.directories)).toEqual(settings);
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'MustNotAppear.json'))).toBe(false);
    });

    test('refuses unsafe rename destinations without changing user files', async () => {
        const f = fixture();
        await f.api.createPreset('Guard source');
        const file = path.join(f.directories.openAI_Settings, 'Guard source.json');
        const before = fs.readFileSync(file);
        for (const name of ['../Escape', 'Bad/name', ' whitespace']) await expect(f.api.renamePreset('Guard source', name)).rejects.toThrow('Preset name is invalid');
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each(['Already there', 'Guard source'])('source rename to occupied %s removes the original without overwriting another preset', async destinationName => {
        const f = fixture();
        await f.api.createPreset('Guard source');
        await f.api.createPreset('Already there');
        const file = path.join(f.directories.openAI_Settings, 'Guard source.json');
        const destination = path.join(f.directories.openAI_Settings, 'Already there.json');
        const raw = JSON.parse(fs.readFileSync(destination, 'utf8'));
        raw.temperature = 0.24; raw.vendor_native = { retained: true };
        raw.custom_include_headers = 'Authorization: Bearer occupied-destination-private';
        fs.writeFileSync(destination, JSON.stringify(raw));
        const occupied = fs.readFileSync(destination), settings = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        await expect(f.api.renamePreset('Guard source', destinationName)).resolves.toBe(true);
        expect(fs.existsSync(file)).toBe(false);
        expect(fs.readFileSync(destination)).toEqual(occupied);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settings);
        expect(f.api.getPresetNames()).not.toContain('Guard source');
        await expect(f.api.renamePreset('Guard source', destinationName)).resolves.toBe(false);
        expect(fs.readFileSync(destination)).toEqual(occupied);
    });

    test('source occupied-destination rename of the active preset uses the first catalog fallback, not the destination', async () => {
        const f = fixture();
        for (const name of ['test', 'First fallback', 'Already there']) await f.api.createPreset(name);
        f.host.readPresetCatalogOrder = () => ['First fallback', 'Already there', 'test'];
        const destination = path.join(f.directories.openAI_Settings, 'Already there.json');
        const occupied = fs.readFileSync(destination);
        await expect(f.api.renamePreset('test', 'Already there')).resolves.toBe(true);
        expect(f.api.getLoadedPresetName()).toBe('First fallback');
        expect(fs.existsSync(path.join(f.directories.openAI_Settings, 'test.json'))).toBe(false);
        expect(fs.readFileSync(destination)).toEqual(occupied);
        expect(f.api.getPresetNames()).not.toContain('test');
    });

    test('edits a shared preset through a revision-checked user override without changing other users', async () => {
        const f = fixture(), other = fixture();
        const template = path.join(serverDirectory, 'default/content/presets/openai/Default.json');
        const original = fs.readFileSync(template), settings = readSettings(f.directories);
        const inspected = readNativePreset(f.session, 'chat-completion', 'Default');
        const proposed = { ...inspected.preset, temperature: 0.57 };
        const saved = saveTavernHelperSourcePreset(f.session, 'Default', proposed, inspected.revision);
        expect(saved).toMatchObject({ origin: 'user', preset: { temperature: 0.57 } });
        expect(() => saveTavernHelperSourcePreset(f.session, 'Default', proposed, inspected.revision)).toThrow('Preset changed');
        await f.api.setPreset('Default', { settings: { temperature: 0.61 } });
        expect(f.api.getPreset('Default').settings.temperature).toBe(0.61);
        expect(JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, 'Default.json'), 'utf8'))).toMatchObject({ custom_include_headers: inspected.preset.custom_include_headers, proxy_password: inspected.preset.proxy_password });
        expect(readNativePreset(other.session, 'chat-completion', 'Default')).toMatchObject({ origin: 'builtin', revision: inspected.revision, preset: inspected.preset });
        expect(fs.readFileSync(template)).toEqual(original);
        expect(readSettings(f.directories)).toEqual(settings);
    });

    test.each(['shared template', 'private user override'])('renames and deletes a %s without resurrecting its shared name', async origin => {
        const f = fixture(), other = fixture();
        const template = path.join(serverDirectory, 'default/content/presets/openai/Default.json');
        const original = fs.readFileSync(template), file = path.join(f.directories.openAI_Settings, 'Default.json');
        if (origin === 'private user override') {
            const raw = JSON.parse(original.toString('utf8'));
            raw.custom_include_headers = 'Authorization: Bearer builtin-overlay-held-value';
            raw.extensions = { secret: 'builtin-overlay-private-extension', vendor: { keep: [1, 2] } };
            fs.writeFileSync(file, JSON.stringify(raw));
        }
        const expected = f.api.getPreset('Default');
        const settings = readSettings(f.directories);
        await expect(f.api.renamePreset('Default', 'Renamed default')).resolves.toBe(true);
        const normalized = f.api.getPreset('Renamed default');
        expect(normalized.settings).toEqual(expected.settings);
        expect(normalized.extensions).toEqual(expected.extensions);
        for (const key of ['prompts', 'prompts_unused']) expect(normalized[key].map(prompt => [prompt.id, prompt.content])).toEqual(expected[key].map(prompt => [prompt.id, prompt.content]));
        if (origin === 'private user override') expect(JSON.parse(fs.readFileSync(path.join(f.directories.openAI_Settings, 'Renamed default.json'), 'utf8'))).toMatchObject({ custom_include_headers: 'Authorization: Bearer builtin-overlay-held-value', extensions: { secret: 'builtin-overlay-private-extension' } });
        expect(f.api.getPresetNames()).not.toContain('Default');
        expect(() => f.api.getPreset('Default')).toThrow('Preset not found');
        await expect(f.api.loadPreset('Default')).resolves.toBe(false);
        expect(JSON.stringify(f.api.getPreset('Renamed default'))).not.toContain('builtin-overlay-held-value');
        await expect(f.api.renamePreset('Renamed default', 'Default')).resolves.toBe(true);
        expect(f.api.getPreset('Default')).toEqual(normalized);
        await expect(f.api.deletePreset('Default')).resolves.toBe(true);
        expect(fs.existsSync(file)).toBe(false);
        expect(f.api.getPresetNames()).not.toContain('Default');
        await expect(f.api.deletePreset('Default')).resolves.toBe(false);
        await expect(f.api.createPreset('Default')).resolves.toBe(true);
        expect(readNativePreset(f.session, 'chat-completion', 'Default').origin).toBe('user');
        await expect(f.api.deletePreset('Default')).resolves.toBe(true);
        expect(f.api.getPresetNames()).not.toContain('Default');
        expect(other.api.getPresetNames()).toContain('Default');
        expect(fs.readFileSync(template)).toEqual(original);
        expect(readSettings(f.directories)).toEqual(settings);
    });

    test.each(['rename', 'delete'])('%s selects a compatible fallback before removing an active shared preset', async action => {
        const f = fixture();
        await f.api.createPreset('AAA builtin fallback');
        const settings = readSettings(f.directories); settings.oai_settings.preset_settings_openai = 'Default'; writeSettings(f.directories, settings);
        if (action === 'rename') await expect(f.api.renamePreset('Default', 'Renamed builtin')).resolves.toBe(true);
        else await expect(f.api.deletePreset('Default')).resolves.toBe(true);
        expect(f.api.getLoadedPresetName()).toBe('AAA builtin fallback');
        expect(f.api.getPresetNames()).not.toContain('Default');
        expect(readSettings(f.directories)).toMatchObject({ oai_settings: { openai_model: 'test-model', preset_settings_openai: 'AAA builtin fallback' }, future_setting: settings.future_setting });
    });

    test.each(['{', JSON.stringify({ version: 2, names: [] }), JSON.stringify({ version: 1, names: ['../escape'] }), JSON.stringify({ version: 1, names: ['Default', 'Default'] }), Buffer.from([0xc3, 0x28]), Buffer.alloc(131_073, ' ')])('rejects corrupt source visibility instead of reviving or overwriting presets: %#', async contents => {
        const f = fixture();
        await f.api.createPreset('Editable before corruption');
        const file = path.join(f.directories.openAI_Settings, 'Editable before corruption.json'), original = fs.readFileSync(file), settings = readSettings(f.directories);
        fs.writeFileSync(path.join(f.directories.openAI_Settings, '.headless-hidden-presets'), contents);
        expect(() => f.api.getPresetNames()).toThrow('Source preset visibility is invalid');
        expect(() => f.api.getPreset('Default')).toThrow('Source preset visibility is invalid');
        let called = false;
        await expect(f.api.updatePresetWith('Editable before corruption', value => { called = true; value.settings.temperature = 0.12; return value; })).rejects.toThrow('Source preset visibility is invalid');
        expect(called).toBe(false);
        expect(fs.readFileSync(file)).toEqual(original);
        expect(readSettings(f.directories)).toEqual(settings);
    });

    test('rejects a non-file source visibility index without following it', async () => {
        const f = fixture(), index = path.join(f.directories.openAI_Settings, '.headless-hidden-presets');
        fs.mkdirSync(index);
        await expect(f.api.deletePreset('Default')).rejects.toThrow('Source preset visibility is invalid');
        expect(fs.readdirSync(index)).toEqual([]);
    });

    test('edits public named preset fields while retaining private headers and extensions', async () => {
        const f = fixture();
        await f.api.createPreset('Editable');
        const file = path.join(f.directories.openAI_Settings, 'Editable.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        raw.custom_include_headers = 'Authorization: Bearer preserved-header-value';
        raw.extensions.secret = 'preserved-extension-value';
        raw.vendor_native = { keep: [1, 2] };
        fs.writeFileSync(file, JSON.stringify(raw));
        const settings = readSettings(f.directories);
        const updated = await f.api.setPreset('Editable', { settings: { temperature: 0.37 } });
        expect(updated.settings.temperature).toBe(0.37);
        expect(JSON.stringify(updated)).not.toContain('preserved-extension-value');
        const added = await f.api.updatePresetWith('Editable', value => {
            value.prompts_unused.push({ id: 'public-added', name: 'Added', enabled: false, role: 'system', content: 'Public edit', position: { type: 'relative' } });
            return value;
        });
        expect(added.prompts_unused).toContainEqual(expect.objectContaining({ id: 'public-added', content: 'Public edit' }));
        const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(stored).toMatchObject({ temperature: 0.37, custom_include_headers: raw.custom_include_headers, extensions: raw.extensions, vendor_native: raw.vendor_native });
        expect(stored.prompts).toContainEqual(expect.objectContaining({ identifier: 'public-added', content: 'Public edit' }));
        expect(readSettings(f.directories)).toEqual(settings);
    });

    test('edits public prompt and extension fields without exposing or overwriting private leaves', async () => {
        const f = fixture(), preset = structuredClone(f.api.default_preset);
        preset.prompts = [{ id: 'main', name: 'Main', enabled: true, role: 'system', content: 'Original' }];
        await f.api.createPreset('Private prompt', preset);
        const file = path.join(f.directories.openAI_Settings, 'Private prompt.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        raw.prompts[0].secret = 'held-prompt-value';
        raw.prompts[0].extra = { secret: 'held-extra-value', label: 'Before' };
        raw.extensions.vendor = { secret: 'held-extension-value', label: 'Before', nested: { api_key: 'held-nested-value', old: true, retained: true } };
        fs.writeFileSync(file, JSON.stringify(raw));
        const settings = readSettings(f.directories);
        const updated = await f.api.updatePresetWith('Private prompt', value => {
            value.settings.temperature = 0.42;
            value.prompts[0].content = 'Published public content';
            value.prompts[0].extra.label = 'After';
            delete value.extensions.vendor.label;
            delete value.extensions.vendor.nested.old;
            return value;
        });
        expect(updated.prompts[0]).toMatchObject({ content: 'Published public content', extra: { label: 'After', secret: '[redacted]' } });
        expect(updated.extensions.vendor).toEqual({ secret: '[redacted]', nested: { api_key: '[redacted]', retained: true } });
        expect(f.api.getPreset('Private prompt').extensions).toEqual(updated.extensions);
        expect(JSON.stringify(updated)).not.toMatch(/held-(?:prompt|extra|extension|nested)-value/);
        const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(stored).toMatchObject({ temperature: 0.42 });
        expect(stored.extensions).toEqual({ ...raw.extensions, regex_scripts: [], vendor: { secret: raw.extensions.vendor.secret, nested: { api_key: raw.extensions.vendor.nested.api_key, retained: true } } });
        expect(stored.prompts[0]).toMatchObject({ content: 'Published public content', secret: 'held-prompt-value', extra: { secret: 'held-extra-value', label: 'After' } });
        const replacement = f.api.getPreset('Private prompt');
        delete replacement.extensions.vendor.nested.retained;
        await f.api.replacePreset('Private prompt', replacement);
        expect(f.api.getPreset('Private prompt').extensions).toEqual(replacement.extensions);
        const replaced = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(replaced.extensions).toEqual({ ...raw.extensions, regex_scripts: [], vendor: { secret: raw.extensions.vendor.secret, nested: { api_key: raw.extensions.vendor.nested.api_key } } });
        expect(replaced.prompts[0]).toMatchObject({ secret: 'held-prompt-value', extra: { secret: 'held-extra-value', label: 'After' } });
        expect(JSON.stringify(f.api.getPreset('Private prompt'))).not.toMatch(/held-(?:prompt|extra|extension|nested)-value/);
        const before = fs.readFileSync(file);
        await expect(f.api.updatePresetWith('Private prompt', value => { value.prompts[0].extra.secret = 'must-not-store'; return value; })).rejects.toThrow('Private preset prompts');
        await expect(f.api.updatePresetWith('Private prompt', value => { value.extensions.vendor = {}; return value; })).rejects.toThrow('Private preset extensions');
        await expect(f.api.setPreset('Private prompt', { extensions: { authorization: 'must-not-store' } })).rejects.toThrow(/Remove.*fields/);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(f.directories)).toEqual(settings);
    });

    test.each(['Private namespaces', 'in_use'].flatMap(name => ['replacePreset', 'updatePresetWith'].map(method => [name, method])))('%s %s removes omitted extension namespaces without rebinding their private data', async (name, method) => {
        const f = fixture();
        await f.api.createPreset('Private namespaces');
        const file = path.join(f.directories.openAI_Settings, 'Private namespaces.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        raw.api_key = 'held-provider-key';
        raw.custom_include_headers = 'Authorization: Bearer held-provider-header';
        Object.assign(raw.extensions, {
            removedObject: { api_key: 'held-object-key', label: 'Removed object' },
            removedArray: [{ api_key: 'held-array-key', label: 'Removed array' }],
            removedUrl: 'https://reader:held-url-key@example.invalid/v1',
            retained: { api_key: 'held-retained-key', label: 'Retained namespace' },
        });
        fs.writeFileSync(file, JSON.stringify(raw));
        if (name === 'in_use') {
            const settings = readSettings(f.directories);
            Object.assign(settings.oai_settings, raw);
            writeSettings(f.directories, settings);
        }
        const originalSettings = readSettings(f.directories), namedBytes = fs.readFileSync(file);
        const removeNamespaces = value => {
            delete value.extensions.removedObject;
            delete value.extensions.removedArray;
            delete value.extensions.removedUrl;
            value.extensions.added = { label: 'New namespace' };
            return value;
        };
        if (method === 'replacePreset') await f.api.replacePreset(name, removeNamespaces(f.api.getPreset(name)));
        else await f.api.updatePresetWith(name, removeNamespaces);
        const visible = f.api.getPreset(name);
        expect(Object.keys(visible.extensions).sort()).toEqual(['added', 'regex_scripts', 'retained', 'tavern_helper']);
        expect(visible.extensions.added).toEqual({ label: 'New namespace' });
        expect(JSON.stringify(visible)).not.toMatch(/held-/);
        const stored = name === 'in_use' ? readSettings(f.directories).oai_settings : JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(stored.extensions).toEqual({
            tavern_helper: raw.extensions.tavern_helper, regex_scripts: [],
            retained: raw.extensions.retained, added: { label: 'New namespace' },
        });
        expect(stored.api_key).toBe(raw.api_key);
        expect(stored.custom_include_headers).toBe(raw.custom_include_headers);
        if (name === 'in_use') expect(fs.readFileSync(file)).toEqual(namedBytes);
        else expect(readSettings(f.directories)).toEqual(originalSettings);
    });

    test.each(['Private deletion', 'in_use'])('deletes an explicitly omitted private prompt without rebinding retained credentials: %s', async name => {
        const f = fixture(), preset = structuredClone(f.api.default_preset);
        preset.prompts = ['remove', 'keep'].map(id => ({ id, name: id, enabled: true, role: 'system', content: id, position: { type: 'relative' } }));
        await f.api.createPreset('Private deletion', preset);
        const file = path.join(f.directories.openAI_Settings, 'Private deletion.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const prompt of raw.prompts) prompt.extra = { secret: `held-${prompt.identifier}` };
        raw.custom_include_headers = 'Authorization: Bearer held-provider';
        raw.extensions.vendor = { api_key: 'held-extension', retained: true };
        fs.writeFileSync(file, JSON.stringify(raw));
        if (name === 'in_use') {
            const settings = readSettings(f.directories);
            Object.assign(settings.oai_settings, raw);
            writeSettings(f.directories, settings);
        }
        const namedBytes = fs.readFileSync(file), originalSettings = readSettings(f.directories);
        for (const key of ['prompts', 'prompts_unused']) {
            const incomplete = f.api.getPreset(name);
            delete incomplete[key];
            await expect(f.api.replacePreset(name, incomplete)).rejects.toThrow();
        }
        expect(fs.readFileSync(file)).toEqual(namedBytes);
        expect(readSettings(f.directories)).toEqual(originalSettings);
        const updated = await f.api.updatePresetWith(name, value => {
            value.prompts = value.prompts.filter(prompt => prompt.id !== 'remove');
            return value;
        });
        expect(updated.prompts.map(prompt => prompt.id)).toEqual(['keep']);
        expect(f.api.getPreset(name)).toEqual(updated);
        expect(JSON.stringify(updated)).not.toMatch(/held-/);
        const stored = name === 'in_use' ? readSettings(f.directories).oai_settings : JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(stored.prompts).toEqual([raw.prompts[1]]);
        expect(stored.prompt_order).toEqual([{ character_id: 100001, order: [{ identifier: 'keep', enabled: true }] }]);
        expect(stored.extensions).toEqual(name === 'in_use' ? raw.extensions : { ...raw.extensions, regex_scripts: [] });
        expect(stored.custom_include_headers).toBe(raw.custom_include_headers);
        if (name === 'in_use') {
            expect(fs.readFileSync(file)).toEqual(namedBytes);
            const expected = structuredClone(originalSettings);
            expected.oai_settings.prompts = [raw.prompts[1]];
            expected.oai_settings.prompt_order = stored.prompt_order;
            expect(readSettings(f.directories)).toEqual(expected);
        } else expect(readSettings(f.directories)).toEqual(originalSettings);
    });

    test('keeps private prompt data bound to IDs across used and unused prompt reordering', async () => {
        const f = fixture(), preset = structuredClone(f.api.default_preset);
        preset.prompts = ['first', 'second'].map(id => ({ id, name: id, enabled: true, role: 'system', content: id, position: { type: 'relative' } }));
        await f.api.createPreset('Private ordering', preset);
        const file = path.join(f.directories.openAI_Settings, 'Private ordering.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const prompt of raw.prompts) prompt.extra = { secret: `held-${prompt.identifier}` };
        fs.writeFileSync(file, JSON.stringify(raw));
        const updated = await f.api.updatePresetWith('Private ordering', value => {
            value.prompts.reverse();
            value.prompts_unused.push(value.prompts.pop());
            value.prompts[0].content = 'Second edited';
            value.prompts_unused[0].content = 'First edited';
            return value;
        });
        expect(updated.prompts.map(prompt => prompt.id)).toEqual(['second']);
        expect(updated.prompts_unused.map(prompt => prompt.id)).toEqual(['first']);
        const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(stored.prompts.map(prompt => ({ id: prompt.identifier, content: prompt.content, secret: prompt.extra.secret }))).toEqual([
            { id: 'second', content: 'Second edited', secret: 'held-second' },
            { id: 'first', content: 'First edited', secret: 'held-first' },
        ]);
        const before = fs.readFileSync(file);
        await expect(f.api.updatePresetWith('Private ordering', value => { value.prompts[0].id = 'new-identity'; return value; })).rejects.toThrow();
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('fences private named preset updates against concurrent edits and owner disposal', async () => {
        const f = fixture();
        await f.api.createPreset('Revision protected');
        const file = path.join(f.directories.openAI_Settings, 'Revision protected.json');
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        raw.custom_include_headers = 'Authorization: Bearer held-revision-value';
        fs.writeFileSync(file, JSON.stringify(raw));
        let latest;
        await expect(f.api.updatePresetWith('Revision protected', async value => {
            const current = JSON.parse(fs.readFileSync(file, 'utf8'));
            current.temperature = 0.61; current.vendor_native = 'newer';
            latest = JSON.stringify(current); fs.writeFileSync(file, latest);
            value.settings.temperature = 0.12;
            return value;
        })).rejects.toThrow('Preset changed');
        expect(fs.readFileSync(file, 'utf8')).toBe(latest);
        await expect(f.api.updatePresetWith('Revision protected', async value => { f.loseOwner(); value.settings.temperature = 0.2; return value; })).rejects.toThrow('owner lost');
        expect(fs.readFileSync(file, 'utf8')).toBe(latest);
    });

    test('formats Tavern Regex text in the bounded native evaluator and supplies macro context', async () => {
        const f = fixture();
        expect(f.api.getTavernHelperExtensionId()).toBe('JS-Slash-Runner');
        expect(f.api.builtin_prompt_default_order).toEqual(['world_info_before', 'persona_description', 'char_description', 'char_personality', 'scenario', 'world_info_after', 'dialogue_examples', 'chat_history', 'user_input']);
        fs.mkdirSync(path.join(f.directories.extensions, 'local-extension'), { recursive: true });
        fs.writeFileSync(path.join(f.directories.extensions, 'local-extension', 'manifest.json'), JSON.stringify({ name: 'local-extension' }));
        expect(f.api.getExtensionType('local/local-extension')).toBe('local');
        expect(f.api.isInstalledExtension('local/local-extension')).toBe(true);
        fs.mkdirSync(path.join(f.directories.extensions, f.api.getTavernHelperExtensionId()), { recursive: true });
        fs.writeFileSync(path.join(f.directories.extensions, f.api.getTavernHelperExtensionId(), 'manifest.json'), JSON.stringify({ name: 'JS-Slash-Runner' }));
        expect(f.api.isInstalledExtension(f.api.getTavernHelperExtensionId())).toBe(true);
        expect(f.api.getExtensionType('local-extension')).toBe('local');
        expect(f.api.getExtensionType('al-extension')).toBe('local');
        expect(f.api.isInstalledExtension('local-extension')).toBe(true);
        expect(f.api.getExtensionType('third-party/local-extension')).toBe('local');
        expect(f.api.isInstalledExtension('party/local-extension')).toBe(true);
        expect(f.api.isInstalledExtension('third-party/JS-Slash-Runner')).toBe(true);
        expect(f.api.getExtensionType('third-party/LOCAL-EXTENSION')).toBeNull();
        expect(f.api.getExtensionType('cal/local-extension')).toBeNull();
        expect(f.api.getExtensionType('../local-extension')).toBeNull();
        expect(f.api.getExtensionType('local/missing-extension')).toBeNull();
        await f.api.createCharacter('alice', { ...sourceCharacter, name: 'Alice' });
        createChat(f.session, 'alice', 'main', 'hello', 'Alice');
        const formatted = f.api.formatAsTavernRegexedString('hello', 'user_input', 'display', { depth: 0 });
        expect(formatted).toBeInstanceOf(Promise);
        expect(await formatted).toBe('hi:user:0');
        await expect(f.api.formatAsTavernRegexedString('hello', 'user_input', 'prompt')).resolves.toBe('hello:user:none');
        await expect(f.api.formatAsTavernRegexedString('hello', 'bad_source', 'display')).rejects.toThrow('Invalid Tavern Regex formatting source or destination.');
        expect(await f.api.formatAsTavernRegexedString('{{char}}', 'ai_output', 'display', { character_name: 'Guest', depth: 0 })).toBe('Guest:assistant:0');
        expect(await f.api.formatAsTavernRegexedString('{{char}}', 'ai_output', 'display', { character_name: '' })).toBe(':assistant:none');
        await expect(f.api.formatAsTavernRegexedString('hello', 'user_input', 'display', { depth: 0.5 })).rejects.toThrow('depth must be an integer');
    });
    test.each([false, true])('source group Regex formatting retains history and idle-member scope without writing; header=%s', async header => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: 'Never inferred', extensions: { regex_scripts: [{ id: 'member-only', scriptName: 'Member rule', findRegex: 'hi', replaceString: 'leaked', placement: [1], markdownOnly: true }] } } });
        saveGroup(f.session, { groupId: 'club', group: { name: 'Club', members: ['alice.png'], disabled_members: ['alice.png'], chats: ['shared'], chat_id: 'shared' } });
        const messages = [{ name: 'Former member', mes: 'First' }, { name: 'Second', mes: 'Last', is_user: true }];
        const rows = header ? [{ chat_metadata: { variables: { topic: 'Group topic' } } }, ...messages] : messages;
        const file = path.join(f.directories.groupChats, 'shared.jsonl');
        fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n'));
        const settings = readSettings(f.directories);
        settings.extension_settings.character_allowed_regex = ['alice.png'];
        writeSettings(f.directories, settings);
        f.select({ groupId: 'club', chatId: 'shared' });
        f.host.nativeContext = { isMobile: false, input: 'Draft', lastGenerationType: 'continue' };
        const before = fs.readFileSync(file), settingsBefore = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        expect(await f.api.formatAsTavernRegexedString('hello|{{char}}|{{description}}|{{group}}|{{groupNotMuted}}|{{lastMessageId}}|{{getvar::topic}}|{{isMobile}}|{{input}}|{{lastGenerationType}}', 'user_input', 'display', { depth: 1 })).toBe(`hi|||Alice||1|${header ? 'Group topic' : ''}|false|Draft|continue:user:0`);
        expect(await f.api.formatAsTavernRegexedString('{{char}}|{{lastMessage}}', 'ai_output', 'prompt', { character_name: 'Guest', depth: 0 })).toBe('Guest|Last:assistant:1');
        expect(await f.api.formatAsTavernRegexedString('{{setvar::discarded::yes}}ok', 'ai_output', 'display')).toBe('ok:assistant:none');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settingsBefore);
    });

    test.each(['owner', 'group selection'])('source group Regex formatting rejects %s loss while worker evaluation is pending', async kind => {
        const f = fixture();
        saveGroup(f.session, { groupId: 'club', group: { name: 'Club', members: [], chats: ['shared'], chat_id: 'shared' } });
        const file = path.join(f.directories.groupChats, 'shared.jsonl');
        fs.writeFileSync(file, JSON.stringify({ name: 'Former', mes: 'First' }));
        f.select({ groupId: 'club', chatId: 'shared' });
        const before = fs.readFileSync(file), pending = f.api.formatAsTavernRegexedString('{{setvar::never::persist}}hello', 'user_input', 'display');
        if (kind === 'owner') f.loseOwner(); else f.select({ groupId: 'other', chatId: 'shared' });
        await expect(pending).rejects.toThrow(/owner lost|selection changed/);
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('source group Regex formatting reaches a real Helper with group message-variable indexes and admitted device facts', async () => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: 'Member description' } });
        saveGroup(f.session, { groupId: 'club', group: { name: 'Club', members: ['alice.png'], chats: ['shared'], chat_id: 'shared' } });
        const file = path.join(f.directories.groupChats, 'shared.jsonl');
        const rows = [{ name: 'Former', mes: 'First', variables: [{ value: 'first' }] }, { name: 'Alice', mes: 'Last', variables: [{ value: 'last' }] }];
        fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n'));
        const before = fs.readFileSync(file), settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'source-group-regex', name: 'Source group Regex', enabled: true, data: {},
            content: `eventOn('source-group-regex', async () => {
                const format = async options => formatAsTavernRegexedString('{{char}}|{{description}}|{{group}}|{{lastMessageId}}|{{get_message_variable::value}}|{{isMobile}}|{{input}}|{{lastGenerationType}}', 'ai_output', 'display', options);
                replaceVariables({ first: await format({ depth: 1 }), last: await format({ depth: 0 }), latest: await format() }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, { groupId: 'club', chatId: 'shared' }, undefined, { isMobile: false, input: 'Draft', lastGenerationType: 'continue' });
            await runtime.emit('source-group-regex');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ first: '||Alice|1|first|false|Draft|continue', last: '||Alice|1|last|false|Draft|continue', latest: '||Alice|1|last|false|Draft|continue' });
            expect(fs.readFileSync(file)).toEqual(before);
        } finally { await runtime.stop(); }
    });

    test.each([
        ['selected full avatar', 'alice', ['alice.png'], true],
        ['selected bare ID', 'alice', ['alice'], false],
        ['selected case mismatch', 'alice', ['ALICE.png'], false],
        ['missing card', 'missing', ['missing.png'], false],
        ['missing card with legacy empty-avatar grant', 'missing', [''], true],
        ['unselected first card', undefined, ['alice.png'], true],
        ['unselected later card', undefined, ['zed.png'], false],
    ])('character Regex grant observation matches source %s', async (_label, characterId, grants, enabled) => {
        const f = fixture();
        for (const id of ['alice', 'zed']) await saveCharacter(f.session, { characterId: id, card: { name: id, description: '' } });
        const settings = readSettings(f.directories);
        settings.extension_settings.character_allowed_regex = grants;
        writeSettings(f.directories, settings);
        f.select(characterId === undefined ? { groupId: 'club' } : { characterId });
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        expect(f.api.isCharacterTavernRegexesEnabled()).toBe(enabled);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
        f.loseOwner();
        expect(() => f.api.isCharacterTavernRegexesEnabled()).toThrow('owner lost');
    });

    test('character Regex grant observation is false for an empty catalog', () => {
        const f = fixture();
        const settings = readSettings(f.directories);
        settings.extension_settings.character_allowed_regex = ['alice.png'];
        writeSettings(f.directories, settings);
        for (const selected of [{}, { characterId: 'alice' }]) {
            f.select(selected);
            expect(f.api.isCharacterTavernRegexesEnabled()).toBe(false);
        }
    });
    test.each([null, undefined, ['']])('character Regex grant observation preserves legacy missing and empty-avatar grants %j', grants => {
        const f = fixture(), settings = readSettings(f.directories);
        if (grants === undefined) delete settings.extension_settings.character_allowed_regex;
        else settings.extension_settings.character_allowed_regex = grants;
        writeSettings(f.directories, settings);
        f.select({});
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        expect(f.api.isCharacterTavernRegexesEnabled()).toBe(grants == null ? undefined : true);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
    });

    test.each(['alice.png', {}, 0])('character Regex grant observation rejects malformed stored grants %j without rewriting them', grants => {
        const f = fixture(), settings = readSettings(f.directories);
        settings.extension_settings.character_allowed_regex = grants;
        writeSettings(f.directories, settings);
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        expect(() => f.api.isCharacterTavernRegexesEnabled()).toThrow(expect.objectContaining({ status: 422 }));
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
    });

    test.each(['owner', 'selection'])('character Regex grant observation rejects %s lost during settings lookup', async mode => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice' } });
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        const session = f.host.session; let reads = 0;
        f.host.session = () => {
            const value = session();
            if (++reads === 2) {
                if (mode === 'owner') f.loseOwner(); else f.select({ characterId: 'other' });
            }
            return value;
        };
        expect(() => f.api.isCharacterTavernRegexesEnabled()).toThrow(mode === 'owner' ? /owner lost/ : /selection changed/);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
    });

    test.each(['updater', 'raw import'])('debounces successful regex replacements and %s into the current chat-change notification', async kind => {
        jest.useFakeTimers();
        const f = fixture(), events = [];
        f.host.emit = async (event, args) => { events.push([event, args]); };
        try {
            await f.api.replaceTavernRegexes(f.api.getTavernRegexes({ type: 'global' }), { type: 'global' });
            await jest.advanceTimersByTimeAsync(500);
            if (kind === 'updater') await f.api.updateTavernRegexesWith(rules => rules.map(rule => ({ ...rule, replace_string: 'Updated' })), { type: 'global' });
            else {
                expect(f.api.importRawTavernRegex('First import', JSON.stringify({ findRegex: 'first', replaceString: 'First', placement: [1] }))).toBe(true);
                await jest.advanceTimersByTimeAsync(500);
                expect(f.api.importRawTavernRegex('Last import', JSON.stringify({ findRegex: 'last', replaceString: 'Updated', placement: [1] }))).toBe(true);
            }
            await jest.advanceTimersByTimeAsync(999);
            expect(events).toEqual([]);
            f.select({ characterId: 'alice', chatId: 'next' });
            await jest.advanceTimersByTimeAsync(1);
            expect(events).toEqual([['chat_id_changed', ['next']]]);
            expect(f.api.getTavernRegexes({ type: 'global' }).at(-1).replace_string).toBe('Updated');
        } finally { jest.useRealTimers(); }
    });

    test.each(['stopped', 'disposed', 'failed replacement', 'missing preset', 'stopped raw import', 'disposed raw import', 'failed raw import'])('does not notify chat changes after a %s regex operation', async kind => {
        jest.useFakeTimers();
        const f = fixture(), events = [], disposers = [];
        f.host.emit = async (event, args) => { events.push([event, args]); };
        f.host.own = dispose => disposers.push(dispose);
        const api = createNativeResourceApi(f.host);
        try {
            if (kind === 'failed replacement') await expect(api.replaceTavernRegexes([{ script_name: 'Invalid' }], { type: 'global' })).rejects.toThrow();
            else if (kind === 'failed raw import') {
                expect(api.importRawTavernRegex('Missing field', '{}')).toBe(false);
                expect(() => api.importRawTavernRegex('Invalid JSON', '{')).toThrow(SyntaxError);
                expect(() => api.importRawTavernRegex('Invalid field', JSON.stringify({ findRegex: 42 }))).toThrow();
            }
            else if (kind === 'missing preset') await api.replaceTavernRegexes([], { type: 'preset', name: 'Missing' });
            else {
                if (kind.endsWith('raw import')) expect(api.importRawTavernRegex('Imported', JSON.stringify({ findRegex: 'before', replaceString: 'after', placement: [1] }))).toBe(true);
                else await api.replaceTavernRegexes(api.getTavernRegexes({ type: 'global' }), { type: 'global' });
                if (kind.startsWith('stopped')) f.loseOwner(); else disposers.forEach(dispose => dispose());
            }
            await jest.advanceTimersByTimeAsync(2000);
            expect(events).toEqual([]);
        } finally { disposers.forEach(dispose => dispose()); jest.useRealTimers(); }
    });

    test.each(['replaced', 'disposed', 'switched', 'disconnected', 'rewritten'])('a %s regex redraw cannot notify from a stale receipt', async mode => {
        const f = groupWorldbookFixture(), events = [], disposers = [];
        let confirm, disconnect;
        const pending = new Promise((resolve, reject) => { confirm = resolve; disconnect = reject; });
        f.host.own = dispose => disposers.push(dispose);
        f.host.emit = async (event, args) => { events.push([event, args]); };
        f.host.refreshChatView = jest.fn(() => pending);
        const api = createNativeResourceApi(f.host);
        jest.useFakeTimers();
        try {
            await api.replaceTavernRegexes([], { type: 'global' });
            await jest.advanceTimersByTimeAsync(1000);
            expect(f.host.refreshChatView).toHaveBeenCalledTimes(1);
            if (mode === 'replaced') await api.replaceTavernRegexes([], { type: 'global' });
            if (mode === 'disposed') disposers.forEach(dispose => dispose());
            if (mode === 'switched') f.select({ groupId: 'alias', chatId: 'shared' });
            if (mode === 'disconnected') disconnect(new Error('display disconnected'));
            else confirm({ revision: 'stale', nodes: [{ messageId: 0 }], assertCurrent() {} });
            await jest.advanceTimersByTimeAsync(0);
            expect(events).toEqual([]);
            if (mode === 'replaced' || mode === 'disposed') expect(f.diagnostics).toEqual([]);
            else expect(f.diagnostics).toEqual([expect.stringMatching(mode === 'switched' ? /selection changed/ : mode === 'disconnected' ? /display disconnected/ : /chat changed/)]);
        } finally { disposers.forEach(dispose => dispose()); jest.useRealTimers(); }
    });

    test.each(['updater', 'raw import'])('delivers deferred regex chat changes from %s to a saved native Helper script listener', async kind => {
        const f = fixture(), settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'regex-chat-change', name: 'Regex chat change', enabled: true, data: {},
            content: `eventOn(tavern_events.CHAT_CHANGED, chatId => replaceVariables({ chatId, replacement: getTavernRegexes({ type: 'global' }).at(-1).replace_string }, { type: 'script' }));
                eventOn('replace-source-regex', () => ${kind === 'updater' ? "updateTavernRegexesWith(rules => rules.map(rule => ({ ...rule, replace_string: 'Notified' })), { type: 'global' })" : "importRawTavernRegex('Imported notification', JSON.stringify({ findRegex: 'before', replaceString: 'Notified', placement: [1] }))"});`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('replace-source-regex');
            await new Promise(resolve => setTimeout(resolve, 1100));
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ replacement: 'Notified' });
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
        } finally { await runtime.stop(); }
    });

    test('character Regex reads and writes use source first-match names without granting missing-name fallback writes', async () => {
        const f = fixture();
        expect(f.api.getTavernRegexes({ type: 'character', name: 'missing' })).toEqual([]);
        for (const [id, name] of [['aaa', 'ZED.PNG'], ['bbb', 'Shared'], ['ccc', 'Shared'], ['zed', 'Zed']]) {
            await saveCharacter(f.session, { characterId: id, card: { spec: 'chara_card_v2', data: { name, extensions: { regex_scripts: [{ id, scriptName: id, findRegex: 'x', replaceString: id, placement: [2] }] } } } });
        }
        for (const [name, id] of [['zed.png', 'aaa'], ['SHARED', 'bbb'], ['Zed', 'zed'], ['CCC.PNG', 'ccc']]) {
            expect(f.api.getTavernRegexes({ type: 'character', name }).map(rule => rule.id)).toEqual([id]);
        }
        for (const name of ['', 'ccc', 'missing', null, undefined, 'current']) {
            expect(f.api.getTavernRegexes({ type: 'character', name }).map(rule => rule.id)).toEqual(['zed']);
        }
        for (const name of [false, 0, {}]) expect(() => f.api.getTavernRegexes({ type: 'character', name })).toThrow('must be text');
        const missing = { type: 'character', name: 'ccc' }, lastFile = path.join(f.directories.characters, 'zed.png'), lastBytes = fs.readFileSync(lastFile);
        await expect(f.api.replaceTavernRegexes(f.api.getTavernRegexes(missing), missing)).rejects.toThrow('No character');
        let calls = 0;
        await expect(f.api.updateTavernRegexesWith(value => { calls++; expect(value[0].id).toBe('zed'); return value; }, missing)).rejects.toThrow('No character');
        expect(calls).toBe(1); expect(fs.readFileSync(lastFile)).toEqual(lastBytes);
        const same = { type: 'character', name: 'shared' }, otherFile = path.join(f.directories.characters, 'ccc.png'), otherBytes = fs.readFileSync(otherFile);
        const replacement = f.api.getTavernRegexes(same).map(rule => ({ ...rule, replace_string: 'First replacement' }));
        await f.api.replaceTavernRegexes(replacement, same);
        expect((await readCharacter(f.session, 'bbb')).raw.data.extensions.regex_scripts[0].replaceString).toBe('First replacement');
        await f.api.updateTavernRegexesWith(value => value.map(rule => ({ ...rule, replace_string: 'First updater' })), same);
        expect((await readCharacter(f.session, 'bbb')).raw.data.extensions.regex_scripts[0].replaceString).toBe('First updater');
        expect(fs.readFileSync(otherFile)).toEqual(otherBytes);
        expect(fs.readFileSync(lastFile)).toEqual(lastBytes);
        expect(f.api.isCharacterTavernRegexesEnabled()).toBe(false);
    });
    test('character Regex updater pins file identity even when the next matching card has identical bytes', async () => {
        const f = fixture(), card = { name: 'Shared', extensions: { regex_scripts: [{ id: 'same', scriptName: 'Same', findRegex: 'x', replaceString: 'Before', placement: [2] }] } };
        await saveCharacter(f.session, { characterId: 'aaa', card });
        await saveCharacter(f.session, { characterId: 'bbb', card });
        const first = path.join(f.directories.characters, 'aaa.png'), second = path.join(f.directories.characters, 'bbb.png'), before = fs.readFileSync(second);
        expect(fs.readFileSync(first)).toEqual(before);
        await expect(f.api.updateTavernRegexesWith(async value => {
            fs.unlinkSync(first);
            return value.map(rule => ({ ...rule, replace_string: 'Must not retarget' }));
        }, { type: 'character', name: 'Shared' })).rejects.toThrow('resources changed');
        expect(fs.readFileSync(second)).toEqual(before);
    });
    test('preset Regex lookup materializes the source in_use alias on the supplied option', () => {
        const f = fixture(), option = { type: 'preset' };
        expect(f.api.getTavernRegexes(option)).toEqual([]);
        expect(option).toEqual({ type: 'preset', name: 'in_use' });
    });
    test.each(['owner', 'selection'])('character Regex publication rejects %s lost during caller field conversion', async mode => {
        const f = fixture(); await f.api.createCharacter('alice', sourceCharacter);
        const file = path.join(f.directories.characters, 'alice.png'), before = fs.readFileSync(file);
        const rule = { ...f.api.getTavernRegexes({ type: 'global' })[0] };
        Object.defineProperty(rule, 'replace_string', { enumerable: true, get() {
            if (mode === 'owner') f.loseOwner(); else f.select({ characterId: 'other' });
            return 'Must not publish';
        } });
        await expect(f.api.replaceTavernRegexes([rule], { type: 'character' })).rejects.toThrow(mode === 'owner' ? /owner lost/ : /selection changed/);
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('source character Regex lookup and updater run through a real saved Helper script without enabling execution', async () => {
        const f = fixture();
        for (const [id, name] of [['aaa', 'Shared'], ['bbb', 'Shared'], ['zed', 'Last']]) {
            await saveCharacter(f.session, { characterId: id, card: { name, extensions: { regex_scripts: [{ id, scriptName: id, findRegex: 'x', replaceString: id, placement: [2] }] } } });
        }
        const untouched = ['bbb', 'zed'].map(id => [id, fs.readFileSync(path.join(f.directories.characters, `${id}.png`))]);
        const settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'character-regex-source', name: 'Character Regex source', enabled: true, info: '', data: {},
            button: { enabled: false, buttons: [] }, content: `eventOn('character-regex-source', async () => {
                const option = { type: 'character', name: 'Shared' };
                const first = getTavernRegexes(option).map(rule => rule.id), fallback = getTavernRegexes({ type: 'character', name: 'missing' }).map(rule => rule.id);
                await updateTavernRegexesWith(value => value.map(rule => ({ ...rule, replace_string: 'Updated source rules' })), option);
                replaceVariables({ first, fallback, enabled: isCharacterTavernRegexesEnabled() }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('character-regex-source');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            const saved = readSettings(f.directories);
            expect(saved.extension_settings.tavern_helper.script.scripts[0].data).toEqual({ first: ['aaa'], fallback: ['zed'], enabled: false });
            expect(saved.extension_settings.character_allowed_regex).toEqual([]);
            const updated = await readCharacter(f.session, 'aaa');
            expect(updated.raw.data).toBeUndefined();
            expect(updated.raw.extensions.regex_scripts[0].replaceString).toBe('Updated source rules');
            for (const [id, bytes] of untouched) expect(fs.readFileSync(path.join(f.directories.characters, `${id}.png`))).toEqual(bytes);
        } finally { await runtime.stop(); }
    });
    test('reads source Regex defaults, legacy filters and named character rules synchronously as detached arrays', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', { ...sourceCharacter, name: 'Alice', extensions: { regex_scripts: [{ id: 'character-1', script_name: 'Character', find_regex: 'old', replace_string: 'new', source: { ai_output: true }, destination: {}, enabled: false }] } });
        const rules = f.api.getTavernRegexes();
        expect(Array.isArray(rules)).toBe(true);
        expect(rules.map(rule => [rule.id, rule.scope])).toEqual([['global-1', 'global'], ['character-1', 'character']]);
        expect(f.api.getTavernRegexes({ enable_state: 'enabled' }).map(rule => rule.id)).toEqual(['global-1']);
        expect(f.api.getTavernRegexes({ scope: 'character', enable_state: 'disabled' }).map(rule => rule.id)).toEqual(['character-1']);
        const named = f.api.getTavernRegexes({ type: 'character', name: 'Alice' });
        expect(named.map(rule => rule.id)).toEqual(['character-1']);
        expect(named[0]).not.toHaveProperty('scope');
        expect(f.api.getTavernRegexes({ type: 'character', name: 'alice.png' }).map(rule => rule.id)).toEqual(['character-1']);
        await f.api.createPreset('Named Regex', { prompts: [], prompts_unused: [], extensions: { regex_scripts: [{ id: 'preset-1', scriptName: 'Preset', findRegex: 'a', replaceString: 'b', placement: [2] }] } });
        expect(f.api.getTavernRegexes({ type: 'preset', name: 'Named Regex' }).map(rule => rule.id)).toEqual(['preset-1']);
        rules[1].trim_strings.push('detached');
        expect(f.api.getTavernRegexes({ type: 'character' })[0].trim_strings).toEqual([]);
        expect(() => f.api.getTavernRegexes({ scope: 'preset' })).toThrow(/scope/);
        expect(() => f.api.getTavernRegexes({ enable_state: 'invalid' })).toThrow(/enable_state/);
        expect(() => f.api.getTavernRegexes({ scope: null })).toThrow(/scope/);
        expect(() => f.api.getTavernRegexes({ enable_state: null })).toThrow(/enable_state/);
        expect(f.api.getTavernRegexes({ type: 'global', scope: 'invalid', enable_state: 'invalid' }).map(rule => rule.id)).toEqual(['global-1']);
        f.select({});
        expect(f.api.getTavernRegexes().map(rule => rule.id)).toEqual(['global-1', 'character-1']);
        f.loseOwner();
        expect(() => f.api.getTavernRegexes()).toThrow('owner lost');
    });
    test('defaults Regex replacement and updater to the source all-scope behavior', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', { ...sourceCharacter, name: 'Alice', extensions: { regex_scripts: [{ id: 'character-default', script_name: 'Character', find_regex: 'old', replace_string: 'new', source: { ai_output: true }, destination: {}, enabled: true }] } });
        const initial = f.api.getTavernRegexes();
        expect(initial.map(rule => rule.scope)).toEqual(['global', 'character']);
        await f.api.replaceTavernRegexes(initial.map(rule => ({ ...rule, replace_string: 'replaced' })));
        expect(f.api.getTavernRegexes().map(rule => rule.replace_string)).toEqual(['replaced', 'replaced']);
        const updated = await f.api.updateTavernRegexesWith(rules => rules.map(rule => ({ ...rule, replace_string: 'updated' })));
        expect(updated.map(rule => rule.replace_string)).toEqual(['updated', 'updated']);
        expect(f.api.getTavernRegexes().map(rule => rule.replace_string)).toEqual(['updated', 'updated']);
    });
    test('imports raw Tavern Regex synchronously with fresh identity and immediately usable persisted rules', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', sourceCharacter);
        createChat(f.session, 'alice', 'main', 'hello', 'alice');
        const input = { id: 'imported-old-id', scriptName: 'Ignored raw name', findRegex: 'before', replaceString: 'after', placement: [2], markdownOnly: true, vendor: { keep: true } };
        expect(f.api.importRawTavernRegex('Imported raw rule', JSON.stringify(input))).toBe(true);
        const stored = readSettings(f.directories).extension_settings.regex.find(rule => rule.scriptName === 'Imported raw rule');
        expect(stored).toMatchObject({ ...input, id: expect.any(String), scriptName: 'Imported raw rule' });
        expect(stored.id).not.toBe(input.id);
        expect(f.api.getTavernRegexes({ type: 'global' }).find(rule => rule.id === stored.id).script_name).toBe('Imported raw rule');
        expect(await f.api.formatAsTavernRegexedString('before', 'ai_output', 'display')).toBe('after:assistant:none');
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        for (const value of [{}, null, [], { other: true }]) expect(f.api.importRawTavernRegex('Missing regex', JSON.stringify(value))).toBe(false);
        expect(() => f.api.importRawTavernRegex('Bad JSON', '{')).toThrow(SyntaxError);
        expect(() => f.api.importRawTavernRegex('Bad field', JSON.stringify({ ...input, findRegex: 42 }))).toThrow('string findRegex/replaceString');
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
        f.loseOwner();
        expect(() => f.api.importRawTavernRegex('Retired', JSON.stringify(input))).toThrow('owner lost');
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
    });

    test('reads source Regex fields without inventing optional values or coercing placements', () => {
        const f = fixture(), settings = readSettings(f.directories);
        const raw = { id: 'sparse', scriptName: 'Sparse', findRegex: 'x', replaceString: 'y', placement: ['1', 2], disabled: 1, trimStrings: [' ', 7], markdownOnly: null, runOnEdit: null, minDepth: '4', maxDepth: 3 };
        settings.extension_settings.regex = [raw];
        writeSettings(f.directories, settings);
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        const [rule] = f.api.getTavernRegexes({ type: 'global' });
        expect(rule).toEqual({ id: 'sparse', script_name: 'Sparse', enabled: false, find_regex: 'x', replace_string: 'y', trim_strings: [' ', 7], source: { user_input: false, ai_output: true, slash_command: false, world_info: false, reasoning: false }, destination: { display: null, prompt: undefined }, run_on_edit: null, min_depth: null, max_depth: 3 });
        rule.trim_strings.push('detached');
        expect(f.api.getTavernRegexes({ type: 'global' })[0].trim_strings).toEqual([' ', 7]);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
    });

    test.each(['identity', 'copied', 'updater'])('resets source Regex macro substitution for %s replacements instead of inheriting hidden fields', async kind => {
        const f = fixture();
        await f.api.createCharacter('alice', { ...sourceCharacter, name: 'Alice' });
        createChat(f.session, 'alice', 'main', 'hello', 'Alice');
        const settings = readSettings(f.directories);
        settings.extension_settings.regex = [{ id: 'macro-rule', scriptName: 'Macro rule', findRegex: '{{char}}', replaceString: 'Replaced', placement: [2], markdownOnly: true, promptOnly: false, runOnEdit: false, disabled: false, substituteRegex: 2, vendor: { old: true } }];
        writeSettings(f.directories, settings);
        expect(await f.api.formatAsTavernRegexedString('alice', 'ai_output', 'display')).toBe('Replaced:assistant:none');
        const option = { type: 'global' };
        if (kind === 'updater') await f.api.updateTavernRegexesWith(rules => rules, option);
        else {
            const rules = f.api.getTavernRegexes(option);
            await f.api.replaceTavernRegexes(kind === 'copied' ? structuredClone(rules) : rules, option);
        }
        const [stored] = readSettings(f.directories).extension_settings.regex;
        expect(stored.substituteRegex).toBe(0);
        expect(stored).not.toHaveProperty('vendor');
        expect(await f.api.formatAsTavernRegexedString('alice', 'ai_output', 'display')).toBe('alice:assistant:none');
    });

    test('serializes source Regex truthy selectors and rejects invalid field types without changing storage', async () => {
        const f = fixture(), option = { type: 'global' };
        const rule = { ...f.api.getTavernRegexes(option)[0], enabled: 1, source: { user_input: 'yes', ai_output: 1, slash_command: 0, world_info: null, reasoning: true }, destination: { display: true, prompt: false } };
        await f.api.replaceTavernRegexes([rule], option);
        expect(readSettings(f.directories).extension_settings.regex[0]).toMatchObject({ disabled: false, placement: [1, 2, 6], substituteRegex: 0 });
        expect(f.api.getTavernRegexes(option)[0].source.reasoning).toBe(true);
        const before = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        await expect(f.api.replaceTavernRegexes([{ ...rule, find_regex: 42 }], option)).rejects.toMatchObject({ status: 400 });
        await expect(f.api.replaceTavernRegexes([{ ...rule, destination: { display: 'yes' } }], option)).rejects.toMatchObject({ status: 400 });
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(before);
    });

    test('partitions legacy Regex replacements by source scope and leaves the other resource untouched', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', sourceCharacter);
        const base = f.api.getTavernRegexes({ type: 'global' })[0];
        await f.api.replaceTavernRegexes([{ ...base, id: 'legacy-global', script_name: '', scope: 'global' }, { ...base, id: 'legacy-character', scope: 'character' }]);
        expect(f.api.getTavernRegexes().map(rule => [rule.id, rule.scope])).toEqual([['legacy-global', 'global'], ['legacy-character', 'character']]);
        expect(readSettings(f.directories).extension_settings.regex[0].scriptName).toBe('未命名-legacy-global');
        await f.api.replaceTavernRegexes([{ ...base, id: 'changed-character', scope: 'character' }], { scope: 'character' });
        expect(f.api.getTavernRegexes({ type: 'global' }).map(rule => rule.id)).toEqual(['legacy-global']);
        expect(f.api.getTavernRegexes({ type: 'character' }).map(rule => rule.id)).toEqual(['changed-character']);
        expect((await readCharacter(f.session, 'alice')).data.extensions.future_extension).toEqual({ keep: ['opaque'] });
        f.select({});
        await f.api.replaceTavernRegexes([{ ...base, id: 'no-character-global', scope: 'global' }]);
        expect(f.api.getTavernRegexes().map(rule => rule.id)).toEqual(['no-character-global', 'changed-character']);
    });
    test('fences both legacy Regex resources behind an asynchronous updater before writing either result', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', sourceCharacter);
        const base = f.api.getTavernRegexes({ type: 'global' })[0];
        await expect(f.api.updateTavernRegexesWith(async rules => {
            await f.api.replaceTavernRegexes([{ ...base, id: 'concurrent-character', scope: 'character' }], { scope: 'character' });
            return rules.map(rule => ({ ...rule, replace_string: 'stale' }));
        })).rejects.toThrow(/changed/);
        expect(f.api.getTavernRegexes({ type: 'global' })[0].replace_string).toBe('hi');
        expect(f.api.getTavernRegexes({ type: 'character' }).map(rule => rule.id)).toEqual(['concurrent-character']);
        const updated = await f.api.updateTavernRegexesWith(rules => rules.map(rule => ({ ...rule, replace_string: 'fresh' })));
        expect(updated.map(rule => rule.replace_string)).toEqual(['fresh', 'fresh']);
        expect(f.api.getTavernRegexes().map(rule => rule.replace_string)).toEqual(['fresh', 'fresh']);
    });

    test('maps regex records through the revision-checked global resource service', async () => {
        const f = fixture();
        const regex = {
            id: 'regex-1', script_name: 'replace greeting', enabled: true, find_regex: 'hello', trim_strings: [], replace_string: 'hi',
            source: { user_input: true, ai_output: false, slash_command: false, world_info: false, reasoning: false },
            destination: { display: true, prompt: false }, run_on_edit: false, min_depth: null, max_depth: null,
        };
        await f.api.replaceTavernRegexes([regex], { type: 'global' });
        expect(await f.api.getTavernRegexes({ type: 'global' })).toMatchObject([{ id: 'regex-1', script_name: 'replace greeting', source: { user_input: true } }]);
        await f.api.createCharacter('alice', sourceCharacter);
        createChat(f.session, 'alice', 'main', 'hello', 'Alice');
        const changed = [{ ...regex, replace_string: 'fresh rules' }];
        await f.api.replaceTavernRegexes(changed, { type: 'global' });
        expect(await f.api.formatAsTavernRegexedString('hello', 'user_input', 'display')).toBe('fresh rules:user:none');
        expect(f.api.isCharacterTavernRegexesEnabled()).toBe(false);
    });

    test.each(['active', 'named'])('replaces %s preset Regex rules without exposing or rebinding unrelated private fields', async kind => {
        const f = await presetRegexFixture(), target = kind === 'active' ? 'in_use' : f.name;
        const fileBytes = fs.readFileSync(f.file), settingsBytes = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        const rules = [{ ...f.api.getTavernRegexes({ type: 'global' })[0], id: 'preset-rule', script_name: '', replace_string: 'Preset replacement' }];
        await expect(f.api.replaceTavernRegexes(rules, { type: 'preset', name: target })).resolves.toBeUndefined();
        expect(rules[0].script_name).toBe('未命名-preset-rule');
        expect(f.api.getTavernRegexes({ type: 'preset', name: target })).toMatchObject([{ id: 'preset-rule', replace_string: 'Preset replacement' }]);
        let returned;
        expect(await f.api.updateTavernRegexesWith(async values => {
            await Promise.resolve();
            returned = values.map(value => ({ ...value, replace_string: 'Updated replacement' }));
            return returned;
        }, { type: 'preset', name: target })).toBe(returned);
        expect(JSON.stringify(f.api.getTavernRegexes({ type: 'preset', name: target }))).not.toContain('held-');
        const settings = readSettings(f.directories), preset = JSON.parse(fs.readFileSync(f.file, 'utf8'));
        const stored = kind === 'active' ? settings.oai_settings : preset;
        const previous = kind === 'active' ? f.initialSettings.oai_settings : f.preset;
        expect(stored.extensions.regex_scripts).toMatchObject([{ id: 'preset-rule', replaceString: 'Updated replacement' }]);
        expect({ ...stored, extensions: { ...stored.extensions, regex_scripts: previous.extensions.regex_scripts } }).toEqual(previous);
        expect(settings.extension_settings).toEqual(f.initialSettings.extension_settings);
        if (kind === 'active') expect(fs.readFileSync(f.file)).toEqual(fileBytes);
        else expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settingsBytes);
    });

    test('returns source empty and no-op results for a missing named Regex preset without creating it', async () => {
        const f = fixture(), option = { type: 'preset', name: 'Missing Regex' };
        const settings = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        const files = fs.readdirSync(f.directories.openAI_Settings);
        expect(f.api.getTavernRegexes(option)).toEqual([]);
        await expect(f.api.replaceTavernRegexes(f.api.getTavernRegexes({ type: 'global' }), option)).resolves.toBeUndefined();
        let returned, calls = 0;
        expect(await f.api.updateTavernRegexesWith(values => { calls++; returned = values; return values; }, option)).toBe(returned);
        expect(calls).toBe(1);
        expect(fs.readdirSync(f.directories.openAI_Settings)).toEqual(files);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settings);
    });

    test.each(['active settings', 'named file', 'owner'])('rejects a pending preset Regex update after %s changes without losing that change', async kind => {
        const f = await presetRegexFixture(), target = kind === 'active settings' ? 'in_use' : f.name;
        const rule = { ...f.api.getTavernRegexes({ type: 'global' })[0], replace_string: 'Must not publish' };
        let entered, release;
        const waiting = new Promise(resolve => { entered = resolve; });
        const result = f.api.updateTavernRegexesWith(async () => {
            entered(); await new Promise(resolve => { release = resolve; });
            return [rule];
        }, { type: 'preset', name: target }).then(() => null, error => error);
        await waiting;
        if (kind === 'active settings') {
            const settings = readSettings(f.directories); settings.oai_settings.temp_openai = 0.99; writeSettings(f.directories, settings);
        } else if (kind === 'named file') fs.writeFileSync(f.file, JSON.stringify({ ...f.preset, temperature: 0.91 }));
        const settings = fs.readFileSync(path.join(f.directories.root, 'settings.json')), file = fs.readFileSync(f.file);
        if (kind === 'owner') f.loseOwner();
        release();
        expect(String(await result)).toMatch(/changed|owner lost/);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(f.file)).toEqual(file);
    });

    test.each(['active', 'named', 'global', 'legacy global'])('pins %s Regex updater options before callback mutations can redirect the write', async kind => {
        const f = await presetRegexFixture();
        const option = kind === 'legacy global' ? { scope: 'global' } : kind === 'global' ? { type: 'global' } : { type: 'preset', name: kind === 'active' ? 'in_use' : f.name };
        const bound = { ...option }, rules = [{ ...f.api.getTavernRegexes({ type: 'global' })[0], scope: 'global', replace_string: 'Pinned target' }];
        expect(await f.api.updateTavernRegexesWith(async () => {
            Object.assign(option, { type: 'preset', name: 'Must not redirect', scope: 'all' });
            await Promise.resolve();
            return rules;
        }, option)).toBe(rules);
        expect(f.api.getTavernRegexes(bound)).toMatchObject([{ replace_string: 'Pinned target' }]);
        expect(f.api.getTavernRegexes({ type: 'preset', name: 'Must not redirect' })).toEqual([]);
        if (kind === 'active' || kind === 'named') expect(f.api.getTavernRegexes({ type: 'global' })[0].replace_string).toBe('hi');
        else {
            expect(f.api.getTavernRegexes({ type: 'preset', name: 'in_use' })).toEqual([]);
            expect(f.api.getTavernRegexes({ type: 'preset', name: f.name })).toEqual([]);
        }
    });

    test('rejects a pending missing-preset Regex update when the named preset appears before publication', async () => {
        const f = fixture(), name = 'Appearing Regex';
        await expect(f.api.updateTavernRegexesWith(async values => {
            expect(values).toEqual([]);
            await f.api.createPreset(name);
            return f.api.getTavernRegexes({ type: 'global' });
        }, { type: 'preset', name })).rejects.toThrow(/changed/);
        expect(f.api.getTavernRegexes({ type: 'preset', name })).toEqual([]);
    });

    test.each(['active', 'named'])('rejects rewriting a private-bearing %s preset Regex array without replacing its secrets', async kind => {
        const f = await presetRegexFixture(), target = kind === 'active' ? 'in_use' : f.name;
        const rule = { ...f.initialSettings.extension_settings.regex[0], api_key: 'held-regex-key' };
        if (kind === 'active') {
            const settings = readSettings(f.directories); settings.oai_settings.extensions.regex_scripts = [rule]; writeSettings(f.directories, settings);
        } else fs.writeFileSync(f.file, JSON.stringify({ ...f.preset, extensions: { ...f.preset.extensions, regex_scripts: [rule] } }));
        const settings = fs.readFileSync(path.join(f.directories.root, 'settings.json')), file = fs.readFileSync(f.file);
        const rules = f.api.getTavernRegexes({ type: 'preset', name: target });
        expect(JSON.stringify(rules)).not.toContain('held-regex-key');
        await expect(f.api.replaceTavernRegexes(rules.map(rule => ({ ...rule, replace_string: 'Must not publish' })), { type: 'preset', name: target })).rejects.toThrow(/Private preset/);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(f.file)).toEqual(file);
    });

    test('runs active and private named preset Regex replacements through the actual saved native script realm', async () => {
        const f = await presetRegexFixture(), settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'preset-regex-writes', name: 'Preset Regex writes', enabled: true, data: {},
            content: `eventOn('preset-regex-writes', async () => {
                const results = [];
                for (const name of ['in_use', ${JSON.stringify(f.name)}]) {
                    await replaceTavernRegexes(getTavernRegexes({ type: 'global' }), { type: 'preset', name });
                    let returned;
                    const result = await updateTavernRegexesWith(async values => {
                        returned = values.map(rule => ({ ...rule, replace_string: 'Saved script replacement' }));
                        return returned;
                    }, { type: 'preset', name });
                    results.push({ sameResult: result === returned, replacement: getTavernRegexes({ type: 'preset', name })[0].replace_string });
                }
                insertOrAssignVariables({ results }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('preset-regex-writes');
            const saved = readSettings(f.directories), preset = JSON.parse(fs.readFileSync(f.file, 'utf8'));
            expect(saved.extension_settings.tavern_helper.script.scripts[0].data).toEqual({ results: Array.from({ length: 2 }, () => ({ sameResult: true, replacement: 'Saved script replacement' })) });
            expect(saved.oai_settings).toMatchObject({ openai_api_key: 'held-active-key', temp_openai: 0.73, extensions: { vendor: f.preset.extensions.vendor, regex_scripts: [{ replaceString: 'Saved script replacement' }] } });
            expect(preset).toMatchObject({ api_key: 'held-named-key', prompts: f.preset.prompts, extensions: { vendor: f.preset.extensions.vendor, regex_scripts: [{ replaceString: 'Saved script replacement' }] } });
            expect(saved.extension_settings.preset_allowed_regex).toEqual({});
        } finally { await runtime.stop(); }
    });

    test.each([null, false, 0, '', 17])('character worldbook primary %j keeps source falsey defaults and truthy types', async world => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { spec: 'chara_card_v2', data: { name: 'Alice', extensions: { world } } } });
        const file = path.join(f.directories.characters, 'alice.png'), before = fs.readFileSync(file);
        expect(f.api.getCharWorldbookNames()).toEqual({ primary: world || null, additional: [] });
        expect(f.api.getCurrentCharPrimaryLorebook()).toBe(world || null);
        expect((await f.api.getCharacter('current')).worldbook).toBe(world || null);
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('character worldbook read rejects a card changed between catalog and binding snapshots', async () => {
        const f = fixture();
        const original = await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', extensions: { world: 'Before' } } });
        const file = path.join(f.directories.characters, 'alice.png'), before = fs.readFileSync(file);
        await saveCharacter(f.session, { characterId: 'alice', expectedRevision: original.revision, create: false, card: { name: 'Alice', extensions: { world: 'After' } } });
        const newer = fs.readFileSync(file); fs.writeFileSync(file, before);
        const read = fs.readFileSync; let injected = false;
        const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
            const value = read(target, ...args);
            if (!injected && path.resolve(String(target)) === path.resolve(file)) { injected = true; fs.writeFileSync(file, newer); }
            return value;
        });
        try { expect(() => f.api.getCharWorldbookNames()).toThrow('changed during worldbook lookup'); }
        finally { spy.mockRestore(); }
        expect(injected).toBe(true);
        expect(fs.readFileSync(file)).toEqual(newer);
    });
    test('character worldbook reads share source first-match lookup and preserve detached binding field types', async () => {
        const f = fixture();
        for (const [id, name, world] of [['aaa', 'ZED.PNG', 'First'], ['bbb', 'Shared', { opaque: ['Primary'] }], ['ccc', 'Shared', 'Other'], ['zed', 'Zed', 'Last']]) {
            await saveCharacter(f.session, { characterId: id, card: { spec: 'chara_card_v2', data: { name, extensions: { world } } } });
        }
        const settings = readSettings(f.directories);
        settings.world_info_settings.world_info.charLore = [
            { name: 'aaa', extraBooks: ['First extra'] },
            { name: 'bbb', extraBooks: ['Book', null, { opaque: ['Extra'] }] },
            { name: 'bbb', extraBooks: ['Not the first row'] },
        ];
        writeSettings(f.directories, settings);
        const settingsFile = path.join(f.directories.root, 'settings.json'), beforeSettings = fs.readFileSync(settingsFile);
        const file = path.join(f.directories.characters, 'bbb.png'), beforeCard = fs.readFileSync(file);
        expect(f.api.getCharWorldbookNames('zed.png')).toEqual({ primary: 'First', additional: ['First extra'] });
        const expected = { primary: { opaque: ['Primary'] }, additional: ['Book', null, { opaque: ['Extra'] }] };
        const value = f.api.getCharWorldbookNames('SHARED');
        expect(value).toEqual(expected);
        value.primary.opaque.push('Local'); value.additional[2].opaque.push('Local');
        expect(f.api.getCharLorebooks({ name: 'shared' })).toEqual(expected);
        const character = await f.api.getCharacter('Shared');
        expect(character.worldbook).toEqual(expected.primary);
        character.worldbook.opaque.push('Local');
        expect((await f.api.getCharacter('Shared')).worldbook).toEqual(expected.primary);
        expect(f.api.getCharWorldbookNames('Zed')).toEqual({ primary: 'Last', additional: [] });
        for (const name of ['', 'ccc', 'missing']) expect(() => f.api.getCharWorldbookNames(name)).toThrow('does not exist');
        for (const name of [null, false, 0, {}]) expect(() => f.api.getCharLorebooks({ name })).toThrow('must be text');
        expect(f.api.getCharWorldbookNames('current')).toEqual({ primary: null, additional: [] });
        f.select({ characterId: 'bbb' });
        expect(f.api.getCurrentCharPrimaryLorebook()).toEqual(expected.primary);
        expect(fs.readFileSync(file)).toEqual(beforeCard);
        expect(fs.readFileSync(settingsFile)).toEqual(beforeSettings);
    });
    test.each(['card-owner', 'card-selection', 'settings-owner', 'settings-selection'])('character worldbook reads recheck %s before returning', async mode => {
        const f = fixture(); await f.api.createCharacter('alice', sourceCharacter);
        const cardFile = path.join(f.directories.characters, 'alice.png'), settingsFile = path.join(f.directories.root, 'settings.json');
        const beforeCard = fs.readFileSync(cardFile), beforeSettings = fs.readFileSync(settingsFile), read = fs.readFileSync;
        let cardReads = 0, injected = false;
        const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
            const value = read(target, ...args), file = path.resolve(String(target));
            if (file === path.resolve(cardFile)) cardReads++;
            if (!injected && (mode.startsWith('card-') ? file === path.resolve(cardFile) && cardReads === 2 : file === path.resolve(settingsFile))) {
                injected = true;
                if (mode.endsWith('owner')) f.loseOwner(); else f.select({ characterId: 'other' });
            }
            return value;
        });
        try { expect(() => f.api.getCharWorldbookNames()).toThrow(mode.endsWith('owner') ? /owner lost/ : /selection changed/); }
        finally { spy.mockRestore(); }
        expect(injected).toBe(true);
        expect(fs.readFileSync(cardFile)).toEqual(beforeCard);
        expect(fs.readFileSync(settingsFile)).toEqual(beforeSettings);
    });
    test('synchronously reads source character worldbooks and detached legacy aliases against the current selection', async () => {
        const f = fixture();
        await f.api.createWorldbook('Alice primary', []);
        await f.api.createWorldbook('Bob primary', []);
        await f.api.createCharacter('alice', { ...sourceCharacter, name: 'Alice', worldbook: 'Alice primary' });
        await f.api.createCharacter('bob', { ...sourceCharacter, name: 'Bob', worldbook: 'Bob primary' });
        const books = f.api.getCharWorldbookNames();
        expect(books).toEqual({ primary: 'Alice primary', additional: [] });
        books.additional.push('detached');
        for (const selector of ['bob', 'Bob', 'bob.png']) expect(f.api.getCharWorldbookNames(selector)).toEqual({ primary: 'Bob primary', additional: [] });
        expect(f.api.getCharLorebooks({ name: 'bob' })).toEqual({ primary: 'Bob primary', additional: [] });
        expect(f.api.getCharLorebooks()).toEqual({ primary: 'Alice primary', additional: [] });
        expect(f.api.getCurrentCharPrimaryLorebook()).toBe('Alice primary');
        f.select({ characterId: 'bob' });
        expect(f.api.getCurrentCharPrimaryLorebook()).toBe('Bob primary');
        expect(f.api.getCurrentCharacterName()).toBe('bob');
        for (const target of ['', 'missing']) expect(() => f.api.getCharWorldbookNames(target)).toThrow('does not exist');
        f.select({});
        expect(f.api.getCharLorebooks()).toEqual({ primary: null, additional: [] });
        expect(f.api.getCurrentCharPrimaryLorebook()).toBeNull();
        expect(f.api.getCurrentCharacterName()).toBe('SillyTavern System');
        f.loseOwner();
        expect(() => f.api.getCharWorldbookNames()).toThrow('owner lost');
        expect(() => f.api.getCharacterNames()).toThrow('owner lost');
        expect(() => f.api.getCharacterIds()).toThrow('owner lost');
    });

    test('legacy character Lorebook options read the name once and invalid additional bindings leave the card untouched', async () => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: '' } });
        await f.api.createWorldbook('Primary');
        const file = path.join(f.directories.characters, 'alice.png'), before = fs.readFileSync(file), settings = readSettings(f.directories);
        let reads = 0;
        expect(f.api.getCharLorebooks({ get name() { return ++reads === 1 ? 'current' : 'missing'; } })).toEqual({ primary: null, additional: [] });
        expect(f.api.getCharLorebooks('ignored')).toEqual({ primary: null, additional: [] });
        for (const additional of [[''], [null], 'Primary']) {
            await expect(f.api.setCurrentCharLorebooks({ primary: 'Primary', additional })).rejects.toThrow();
        }
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(f.directories)).toEqual(settings);
    });

    test('character worldbook writes reject non-current selectors and missing cards without inspecting bindings', async () => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: '' } });
        const file = path.join(f.directories.characters, 'alice.png'), before = fs.readFileSync(file), settings = readSettings(f.directories);
        let inspected = false;
        const bindings = Object.defineProperty({}, 'primary', { get() { inspected = true; throw Error('unused bindings'); } });
        for (const name of ['Alice', 'alice.png', 'Current', 'current ', '', undefined, null, false, 0]) {
            await expect(f.api.rebindCharWorldbooks(name, bindings)).rejects.toThrow('Only the current character');
        }
        for (const selected of [{ characterId: 'missing' }, { groupId: 'club', chatId: 'shared' }]) {
            f.select(selected);
            await expect(f.api.rebindCharWorldbooks('current', bindings)).rejects.toThrow('does not exist');
        }
        expect(inspected).toBe(false);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(f.directories)).toEqual(settings);
        f.loseOwner();
        await expect(f.api.rebindCharWorldbooks('Alice', bindings)).rejects.toThrow('owner lost');
    });

    test('character worldbook additional edits change only the source first matching row', async () => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: '' } });
        for (const name of ['First', 'Second', 'Changed']) await f.api.createWorldbook(name, []);
        const settings = readSettings(f.directories);
        const rows = [{ name: 'elsewhere', extraBooks: ['First'], opaque: 1 }, { name: 'alice', extraBooks: ['First'], opaque: 2 }, { name: 'alice', extraBooks: ['Second'], opaque: 3 }];
        settings.world_info_settings = { world_info: { charLore: rows } };
        writeSettings(f.directories, settings);
        await f.api.rebindCharWorldbooks('current', { additional: ['Changed'] });
        expect(f.api.getCharWorldbookNames().additional).toEqual(['Changed']);
        expect(readSettings(f.directories).world_info_settings.world_info.charLore).toEqual([rows[0], { ...rows[1], extraBooks: ['Changed'] }, rows[2]]);
        await f.api.setCurrentCharLorebooks({ additional: [] });
        expect(f.api.getCharWorldbookNames().additional).toEqual(['Second']);
        expect(readSettings(f.directories).world_info_settings.world_info.charLore).toEqual([rows[0], rows[2]]);
    });

    test.each([null, '', 'Bound'])('character worldbook unlink removes an embedded book only after an existing primary %j', async primary => {
        const f = fixture();
        const embedded = { name: 'Embedded', entries: [{ keys: ['key'], content: 'Retained unless explicitly unlinked' }] };
        const card = { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Alice', description: 'Preserved', character_book: embedded, extensions: { world: primary, vendor: { keep: true } } }, opaque: ['preserved'] };
        await saveCharacter(f.session, { characterId: 'alice', card });
        await f.api.rebindCharWorldbooks('current', { primary: null });
        expect(f.api.getCharWorldbookNames()).toEqual({ primary: null, additional: [] });
        const saved = await readCharacter(f.session, 'alice');
        expect(saved.raw.data.character_book).toEqual(primary ? undefined : embedded);
        expect(saved.raw).toMatchObject({ spec: card.spec, spec_version: card.spec_version, data: { name: 'Alice', description: 'Preserved', extensions: { vendor: { keep: true } } }, opaque: card.opaque });
    });

    test.each(['owner', 'selection'].flatMap(change => ['primary', 'additional'].map(field => [change, field])))('character worldbook %s loss during %s conversion cannot publish', async (change, field) => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: '' } });
        const file = path.join(f.directories.characters, 'alice.png'), before = fs.readFileSync(file), settings = readSettings(f.directories);
        const bindings = Object.defineProperty({}, field, { get() {
            if (change === 'owner') f.loseOwner(); else f.select({ characterId: 'other' });
            return field === 'primary' ? null : [];
        } });
        await expect(f.api.rebindCharWorldbooks('current', bindings)).rejects.toThrow(/owner lost|changed/);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(f.directories)).toEqual(settings);
    });

    test('source character worldbook edits and legacy alias run through a real saved Helper script', async () => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: '', extensions: { world: 'First' }, character_book: { name: 'Embedded', entries: [] } } });
        createChat(f.session, 'alice', 'main', 'Greeting', 'Alice');
        for (const name of ['First', 'Second', 'Changed']) await f.api.createWorldbook(name, []);
        const settings = readSettings(f.directories);
        settings.world_info_settings = { world_info: { charLore: [{ name: 'alice', extraBooks: ['First'] }, { name: 'alice', extraBooks: ['Second'] }] } };
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'source-worldbooks', name: 'Source Worldbooks', enabled: true, data: {},
            content: `eventOn('source-worldbooks', async () => {
                await rebindCharWorldbooks('current', { primary: null, additional: ['Changed'] });
                const changed = getCharWorldbookNames('current');
                await setCurrentCharLorebooks({ additional: [] });
                replaceVariables({ changed, cleared: getCharLorebooks() }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, { characterId: 'alice', chatId: 'main' });
            await runtime.emit('source-worldbooks');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ changed: { primary: null, additional: ['Changed'] }, cleared: { primary: null, additional: ['Second'] } });
            const saved = await readCharacter(f.session, 'alice');
            expect(saved.raw.data).toBeUndefined();
            expect(saved.raw.character_book).toBeUndefined();
        } finally { await runtime.stop(); }
    });

    test('character worldbook writes retain V1 storage and opaque fields', async () => {
        const f = fixture();
        const card = { name: 'Alice', description: 'Preserved', extensions: { world: 'Old', vendor: { keep: true } }, opaque: ['preserved'] };
        await saveCharacter(f.session, { characterId: 'alice', card });
        await f.api.createWorldbook('Bound', []);
        await f.api.rebindCharWorldbooks('current', { primary: 'Bound' });
        expect(f.api.getCharWorldbookNames()).toEqual({ primary: 'Bound', additional: [] });
        expect((await readCharacter(f.session, 'alice')).raw).toEqual({ ...card, extensions: { ...card.extensions, world: 'Bound' } });
        await f.api.rebindCharWorldbooks('current', { primary: null });
        expect(f.api.getCharWorldbookNames()).toEqual({ primary: null, additional: [] });
        expect((await readCharacter(f.session, 'alice')).raw).toEqual({ ...card, extensions: { vendor: { keep: true } } });
    });

    test.each([false, true])('source group chat Worldbook bindings preserve raw messages and shared references; header=%s', async header => {
        const f = groupWorldbookFixture(header), before = fs.readFileSync(f.file);
        expect(f.api.getChatLorebook()).toBeNull();
        expect(f.api.getChatWorldbookName('current')).toBeNull();
        expect(fs.readFileSync(f.file)).toEqual(before);
        await f.api.createWorldbook('Bound', []);
        const settingsBefore = fs.readFileSync(path.join(f.root, 'settings.json'));
        await f.api.rebindChatWorldbook('current', 'Bound');
        const bound = fs.readFileSync(f.file, 'utf8');
        expect(bound.startsWith('\ufeff')).toBe(true);
        expect(bound.endsWith(f.body)).toBe(true);
        const savedHeader = JSON.parse(bound.replace(/^\ufeff/, '').split('\n')[0]);
        expect(savedHeader).toEqual(header ? { ...f.originalHeader, chat_metadata: { ...f.originalHeader.chat_metadata, world_info: 'Bound' } } : { chat_metadata: { world_info: 'Bound' } });
        f.select({ groupId: 'alias', chatId: 'shared' });
        expect(f.api.getChatLorebook()).toBe('Bound');
        await expect(f.api.rebindChatWorldbook('current', 'Absent')).rejects.toThrow();
        expect(fs.readFileSync(f.file, 'utf8')).toBe(bound);
        await f.api.setChatLorebook(null);
        expect(f.api.getChatWorldbookName('current')).toBeNull();
        const cleared = fs.readFileSync(f.file, 'utf8');
        const clearedHeader = JSON.parse(cleared.replace(/^\ufeff/, '').split('\n')[0]);
        expect(clearedHeader).toEqual(header ? { ...f.originalHeader, chat_metadata: { variables: { retained: true } } } : { chat_metadata: {} });
        expect(cleared.endsWith(f.body)).toBe(true);
        await expect(f.api.setChatLorebook('')).rejects.toThrow();
        await expect(f.api.rebindChatWorldbook('current', '')).rejects.toThrow();
        expect(fs.readFileSync(f.file, 'utf8')).toBe(cleared);
        await f.api.setChatLorebook('Bound');
        f.select({ groupId: 'club', chatId: 'shared' });
        expect(f.api.getChatWorldbookName('current')).toBe('Bound');
        expect(fs.readFileSync(path.join(f.root, 'settings.json'))).toEqual(settingsBefore);
        expect(fs.readdirSync(f.directories.groupChats)).toEqual(['shared.jsonl']);
    });

    test.each([false, true].flatMap(header => ['modern', 'legacy'].map(family => [header, family])))('source group chat Worldbook creation handles header=%s and %s aliases', async (header, family) => {
        const f = groupWorldbookFixture(header);
        const expected = family === 'modern' ? 'Chat_Book_shared' : 'Recovered';
        expect(family === 'modern' ? await f.api.getOrCreateChatWorldbook('current') : await f.api.getOrCreateChatLorebook('Recovered')).toBe(expected);
        expect(await f.api.getOrCreateChatWorldbook('current', 'Ignored')).toBe(expected);
        expect(f.api.getChatLorebook()).toBe(expected);
        expect(fs.existsSync(path.join(f.directories.worlds, 'Ignored.json'))).toBe(false);
        expect(getWorldBook(f.session, expected).book.entries).toEqual({});
        expect(fs.readFileSync(f.file, 'utf8').endsWith(f.body)).toBe(true);
    });

    test.each(['owner', 'selection', 'transcript', 'descriptor', 'generation', 'publication'])('source group chat Worldbook binding rejects %s loss without overwriting newer state', async kind => {
        const f = groupWorldbookFixture(true);
        await f.api.createWorldbook('Bound', []);
        const bookFile = path.join(f.directories.worlds, 'Bound.json'), open = fs.openSync;
        let expected = fs.readFileSync(f.file);
        if (kind === 'publication') f.host.publishNativeEffect = publish => { f.loseOwner(); publish(); };
        const spy = jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
            const fd = open(file, ...args);
            if (file === bookFile) {
                if (kind === 'owner') f.loseOwner();
                if (kind === 'selection') f.select({ groupId: 'alias', chatId: 'shared' });
                if (kind === 'transcript') { fs.appendFileSync(f.file, '{"name":"New","mes":"Newer row"}\n'); expected = fs.readFileSync(f.file); }
                if (kind === 'descriptor') {
                    const groupFile = path.join(f.directories.groups, 'club.json');
                    const group = JSON.parse(fs.readFileSync(groupFile, 'utf8'));
                    fs.writeFileSync(groupFile, JSON.stringify({ ...group, name: 'Newer descriptor' }));
                }
                if (kind === 'generation') createGeneration({ handle: f.session.handle, characterId: 'alias', chatId: 'shared', clientRequestId: 'shared-worldbook-binding', type: 'normal', targetKind: 'group', directories: f.directories });
            }
            return fd;
        });
        try { await expect(f.api.rebindChatWorldbook('current', 'Bound')).rejects.toThrow(/owner lost|changed|active|pending|progress|generation/i); }
        finally { spy.mockRestore(); }
        expect(fs.readFileSync(f.file)).toEqual(expected);
    });

    test('source group chat Worldbook reads remain observable during a shared generation while writes are fenced', async () => {
        const f = groupWorldbookFixture();
        await f.api.createWorldbook('Bound', []);
        await f.api.setChatLorebook('Bound');
        const before = fs.readFileSync(f.file);
        createGeneration({ handle: f.session.handle, characterId: 'alias', chatId: 'shared', clientRequestId: 'shared-worldbook-read', type: 'normal', targetKind: 'group', directories: f.directories });
        expect(f.api.getChatLorebook()).toBe('Bound');
        expect(await f.api.getOrCreateChatLorebook('Ignored')).toBe('Bound');
        await expect(f.api.setChatLorebook(null)).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(f.file)).toEqual(before);
    });

    test('source group chat Worldbook get-or-create rejects a shared admission before publishing an orphan book', async () => {
        const f = groupWorldbookFixture(), before = fs.readFileSync(f.file);
        createGeneration({ handle: f.session.handle, characterId: 'alias', chatId: 'shared', clientRequestId: 'shared-worldbook-create', type: 'normal', targetKind: 'group', directories: f.directories });
        await expect(f.api.getOrCreateChatWorldbook('current', 'Never created')).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.existsSync(path.join(f.directories.worlds, 'Never created.json'))).toBe(false);
        expect(fs.readFileSync(f.file)).toEqual(before);
    });

    test.each(['transcript', 'descriptor', 'selection', 'owner', 'generation'])('source group chat Worldbook get-or-create retains its admission snapshot across %s changes during creation callbacks', async kind => {
        const f = groupWorldbookFixture();
        let expected = fs.readFileSync(f.file);
        f.host.emit = async event => {
            if (event !== 'worldinfo_updated') return;
            if (kind === 'transcript') { fs.appendFileSync(f.file, '{"name":"New","mes":"Newer row"}\n'); expected = fs.readFileSync(f.file); }
            if (kind === 'descriptor') {
                const file = path.join(f.directories.groups, 'club.json'), group = JSON.parse(fs.readFileSync(file, 'utf8'));
                fs.writeFileSync(file, JSON.stringify({ ...group, name: 'Newer group' }));
            }
            if (kind === 'selection') f.select({ groupId: 'alias', chatId: 'shared' });
            if (kind === 'owner') f.loseOwner();
            if (kind === 'generation') createGeneration({ handle: f.session.handle, characterId: 'alias', chatId: 'shared', clientRequestId: 'shared-worldbook-callback', type: 'normal', targetKind: 'group', directories: f.directories });
        };
        await expect(f.api.getOrCreateChatLorebook('Created before callback')).rejects.toThrow();
        expect(fs.readFileSync(f.file)).toEqual(expected);
        // Source creation precedes binding. Retain the already-created book; never roll it back or retry implicitly.
        expect(fs.existsSync(path.join(f.directories.worlds, 'Created before callback.json'))).toBe(true);
    });

    test.each(['unattached', 'malformed row', 'invalid binding', 'corrupt book'])('source group chat Worldbook %s is not treated as missing', async kind => {
        const f = groupWorldbookFixture(true);
        await f.api.createWorldbook('Bound', []);
        if (kind === 'unattached') f.select({ groupId: 'club', chatId: 'other' });
        if (kind === 'malformed row') fs.appendFileSync(f.file, '{broken');
        if (kind === 'invalid binding') fs.writeFileSync(f.file, JSON.stringify({ chat_metadata: { world_info: 7 } }) + '\n' + f.body);
        if (kind === 'corrupt book') {
            await f.api.setChatLorebook('Bound');
            fs.writeFileSync(path.join(f.directories.worlds, 'Bound.json'), '{');
        }
        const before = fs.readFileSync(f.file);
        expect(() => f.api.getChatWorldbookName('current')).toThrow();
        await expect(f.api.getOrCreateChatLorebook('Never created')).rejects.toThrow();
        expect(fs.readFileSync(f.file)).toEqual(before);
        expect(fs.existsSync(path.join(f.directories.worlds, 'Never created.json'))).toBe(false);
    });

    test('source group chat Worldbook APIs execute in a real saved Helper without selecting a member', async () => {
        const f = groupWorldbookFixture(), settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'source-group-worldbook', name: 'Source group Worldbook', enabled: true, data: {},
            content: `eventOn('source-group-worldbook', async () => {
                const before = [getChatLorebook(), getChatWorldbookName('current')];
                const created = await getOrCreateChatLorebook('Group book');
                await setChatLorebook(null);
                const cleared = getChatLorebook();
                await rebindChatWorldbook('current', created);
                replaceVariables({ before, created, cleared, reused: await getOrCreateChatWorldbook('current', 'Ignored') }, { type: 'script' });
            });
            eventOn('source-group-unbind', async () => { await setChatLorebook(null); });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, { groupId: 'club', chatId: 'shared' });
            await runtime.emit('source-group-worldbook');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ before: [null, null], created: 'Group book', cleared: null, reused: 'Group book' });
            expect(fs.readFileSync(f.file, 'utf8').endsWith(f.body)).toBe(true);
            await runtime.emit('source-group-unbind');
            const cleared = fs.readFileSync(f.file, 'utf8');
            expect(JSON.parse(cleared.replace(/^\ufeff/, '').split('\n')[0]).chat_metadata).not.toHaveProperty('world_info');
            expect(cleared.endsWith(f.body)).toBe(true);
        } finally { await runtime.stop(); }
    });

    test.each(['modern', 'legacy'])('source %s chat Worldbook lookup ignores a dangling binding and creation replaces it without losing rows', async family => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: '' } });
        createChat(f.session, 'alice', 'main', 'Greeting', 'Alice');
        const file = path.join(f.directories.chats, 'alice', 'main.jsonl');
        const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        rows[0].chat_metadata = { ...rows[0].chat_metadata, world_info: 'Missing book', variables: { retained: true } };
        fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
        const before = fs.readFileSync(file), settings = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        expect(f.api.getChatLorebook()).toBeNull();
        expect(f.api.getChatWorldbookName('current')).toBeNull();
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settings);
        expect(family === 'modern' ? await f.api.getOrCreateChatWorldbook('current', 'Replacement') : await f.api.getOrCreateChatLorebook('Replacement')).toBe('Replacement');
        expect(f.api.getChatWorldbookName('current')).toBe('Replacement');
        const saved = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(saved).toEqual([{ ...rows[0], chat_metadata: { ...rows[0].chat_metadata, world_info: 'Replacement' } }, ...rows.slice(1)]);
        expect(getWorldBook(f.session, 'Replacement').book.entries).toEqual({});
    });

    test('source chat Worldbook lookup never treats corrupt selected storage as an absent binding', async () => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: '' } });
        createChat(f.session, 'alice', 'main', 'Greeting', 'Alice');
        await f.api.createWorldbook('Bound', []);
        await f.api.rebindChatWorldbook('current', 'Bound');
        fs.writeFileSync(path.join(f.directories.worlds, 'Bound.json'), '{');
        const file = path.join(f.directories.chats, 'alice', 'main.jsonl'), before = fs.readFileSync(file);
        expect(() => f.api.getChatLorebook()).toThrow(/invalid JSON/);
        expect(() => f.api.getChatWorldbookName('current')).toThrow(/invalid JSON/);
        await expect(f.api.getOrCreateChatWorldbook('current', 'Never created')).rejects.toThrow(/invalid JSON/);
        expect(fs.existsSync(path.join(f.directories.worlds, 'Never created.json'))).toBe(false);
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each(['owner', 'selection'])('source chat Worldbook lookup rechecks %s after inspecting the bound book', async kind => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: '' } });
        createChat(f.session, 'alice', 'main', 'Greeting', 'Alice');
        await f.api.createWorldbook('Bound', []);
        await f.api.rebindChatWorldbook('current', 'Bound');
        const bookFile = path.join(f.directories.worlds, 'Bound.json'), open = fs.openSync;
        const spy = jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
            const fd = open(file, ...args);
            if (file === bookFile) { if (kind === 'owner') f.loseOwner(); else f.select({ characterId: 'other', chatId: 'main' }); }
            return fd;
        });
        try { expect(() => f.api.getChatLorebook()).toThrow(/owner lost|changed/); }
        finally { spy.mockRestore(); }
    });

    test('source chat Worldbook dangling recovery runs through a real saved Helper script', async () => {
        const f = fixture();
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', description: '' } });
        createChat(f.session, 'alice', 'main', 'Greeting', 'Alice');
        await f.api.createWorldbook('Removed', []);
        await f.api.rebindChatWorldbook('current', 'Removed');
        fs.unlinkSync(path.join(f.directories.worlds, 'Removed.json'));
        const settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'source-chat-worldbook', name: 'Source chat Worldbook', enabled: true, data: {},
            content: `eventOn('source-chat-worldbook', async () => {
                const before = [getChatLorebook(), getChatWorldbookName('current')];
                const created = await getOrCreateChatLorebook('Recovered');
                const reused = await getOrCreateChatWorldbook('current', 'Ignored');
                replaceVariables({ before, created, reused }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, { characterId: 'alice', chatId: 'main' });
            await runtime.emit('source-chat-worldbook');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ before: [null, null], created: 'Recovered', reused: 'Recovered' });
            expect(fs.existsSync(path.join(f.directories.worlds, 'Ignored.json'))).toBe(false);
        } finally { await runtime.stop(); }
    });

    test('generated chat book names reuse matching books without overwriting, unlike explicitly requested names', async () => {
        const f = groupWorldbookFixture(), name = 'Chat_Book_shared';
        await f.api.createWorldbook(name, [sourceWorldbookEntry]);
        const before = getWorldBook(f.session, name);
        f.host.emit = jest.fn();
        await expect(f.api.getOrCreateChatLorebook(name)).rejects.toThrow('already exists');
        expect(f.api.getChatLorebook()).toBeNull();
        expect(await f.api.getOrCreateChatWorldbook('current')).toBe(name);
        expect(f.api.getChatLorebook()).toBe(name);
        expect(getWorldBook(f.session, name)).toEqual(before);
        expect(f.host.emit).not.toHaveBeenCalledWith('worldinfo_updated', expect.anything());
    });

    test('creates and reuses chat worldbooks through both source entry points with source default naming', async () => {
        const f = fixture(), chatId = 'main___name';
        await f.api.createCharacter('alice', sourceCharacter);
        fs.mkdirSync(path.join(f.directories.chats, 'alice'), { recursive: true });
        fs.writeFileSync(path.join(f.directories.chats, 'alice', `${chatId}.jsonl`), JSON.stringify({ chat_metadata: {} }) + '\n');
        f.select({ presetName: 'test', characterId: 'alice', chatId });
        expect(await f.api.getOrCreateChatLorebook()).toBe('Chat_Book_main_name');
        expect(await f.api.getOrCreateChatWorldbook('current', 'ignored')).toBe('Chat_Book_main_name');
        expect(f.api.getChatLorebook()).toBe('Chat_Book_main_name');
        await f.api.setChatLorebook(null);
        const cleared = fs.readFileSync(path.join(f.directories.chats, 'alice', `${chatId}.jsonl`), 'utf8');
        expect(JSON.parse(cleared.split('\n')[0]).chat_metadata).not.toHaveProperty('world_info');
        await expect(f.api.setChatLorebook('')).rejects.toThrow();
        await expect(f.api.rebindChatWorldbook('current', '')).rejects.toThrow();
        expect(fs.readFileSync(path.join(f.directories.chats, 'alice', `${chatId}.jsonl`), 'utf8')).toBe(cleared);
        expect(await f.api.getOrCreateChatLorebook('Named chat book')).toBe('Named chat book');
        expect(f.api.getWorldbookNames()).toEqual(expect.arrayContaining(['Chat_Book_main_name', 'Named chat book']));
        const chatFile = path.join(f.directories.chats, 'alice', `${chatId}.jsonl`), before = fs.readFileSync(chatFile);
        for (const selector of [undefined, null, 'other']) {
            expect(() => f.api.getChatWorldbookName(selector)).toThrow('Only the current chat');
            await expect(f.api.rebindChatWorldbook(selector, 'Chat_Book_main_name')).rejects.toThrow('Only the current chat');
            await expect(f.api.getOrCreateChatWorldbook(selector, 'Unexpected chat book')).rejects.toThrow('Only the current chat');
        }
        expect(fs.readFileSync(chatFile)).toEqual(before);
        expect(f.api.getChatWorldbookName('current')).toBe('Named chat book');
        expect(f.api.getWorldbookNames()).not.toContain('Unexpected chat book');
    });

    test.each(['deleteWorldbook', 'deleteLorebook'])('source %s returns false for missing and repeated deletion without changing settings', async method => {
        const f = fixture(), settings = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        expect(await f.api[method]('Missing')).toBe(false);
        saveWorldBook(f.session, 'Delete once', { expectedRevision: null, book: { entries: {} } });
        expect(await f.api[method]('Delete once')).toBe(true);
        expect(await f.api[method]('Delete once')).toBe(false);
        expect(fs.readdirSync(f.directories.worlds)).toEqual([]);
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settings);
        f.loseOwner();
        await expect(f.api[method]('Missing')).rejects.toMatchObject({ message: 'owner lost' });
    });

    test.each(['deleteWorldbook', 'deleteLorebook'])('source %s retains bound, corrupt and unsafe deletion errors instead of treating them as missing', async method => {
        const f = fixture();
        saveWorldBook(f.session, 'Bound', { expectedRevision: null, book: { entries: {} } });
        const settings = readSettings(f.directories);
        settings.world_info_settings.world_info.globalSelect = ['Bound']; writeSettings(f.directories, settings);
        const bound = path.join(f.directories.worlds, 'Bound.json'), bytes = fs.readFileSync(bound), settingsBytes = fs.readFileSync(path.join(f.directories.root, 'settings.json'));
        await expect(f.api[method]('Bound')).rejects.toMatchObject({ status: 409 });
        expect(fs.readFileSync(bound)).toEqual(bytes);
        const corrupt = path.join(f.directories.worlds, 'Corrupt.json'); fs.writeFileSync(corrupt, '{broken');
        await expect(f.api[method]('Corrupt')).rejects.toMatchObject({ status: 422 });
        expect(fs.readFileSync(corrupt, 'utf8')).toBe('{broken');
        for (const name of ['', '../escape']) await expect(f.api[method](name)).rejects.toMatchObject({ status: 400 });
        expect(fs.readFileSync(path.join(f.directories.root, 'settings.json'))).toEqual(settingsBytes);
    });

    test('source Worldbook deletion rechecks ownership before returning a missing result', async () => {
        const f = fixture(), missing = path.join(f.directories.worlds, 'Missing.json'), original = fs.lstatSync;
        jest.spyOn(fs, 'lstatSync').mockImplementation((file, ...args) => {
            if (file === missing) f.loseOwner();
            return original(file, ...args);
        });
        await expect(f.api.deleteWorldbook('Missing')).rejects.toMatchObject({ message: 'owner lost' });
        expect(fs.readdirSync(f.directories.worlds)).toEqual([]);
    });

    test('source missing and repeated Worldbook deletion results run through both real saved Helper aliases', async () => {
        const f = fixture();
        for (const name of ['Modern delete', 'Legacy delete']) saveWorldBook(f.session, name, { expectedRevision: null, book: { entries: {} } });
        const settings = readSettings(f.directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'worldbook-delete-source', name: 'Worldbook delete source', enabled: true, info: '', data: {},
            button: { enabled: false, buttons: [] }, content: `eventOn('worldbook-delete-source', async () => {
                const modern = [await deleteWorldbook('Missing'), await deleteWorldbook('Modern delete'), await deleteWorldbook('Modern delete')];
                const legacy = [await deleteLorebook('Missing'), await deleteLorebook('Legacy delete'), await deleteLorebook('Legacy delete')];
                replaceVariables({ modern, legacy }, { type: 'script' });
            });`,
        }] } };
        writeSettings(f.directories, settings);
        const runtime = new NativeTavernHelperRuntime();
        try {
            await runtime.setMode(f.session, 'native', runtime.getStatus(f.session).revision, {});
            await runtime.emit('worldbook-delete-source');
            expect(runtime.getStatus(f.session).diagnostics).toEqual([]);
            expect(readSettings(f.directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ modern: [false, true, false], legacy: [false, true, false] });
            expect(fs.readdirSync(f.directories.worlds)).toEqual([]);
        } finally { await runtime.stop(); }
    });

    test('rejects stale updates and owner loss before publishing mutations', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', sourceCharacter);
        const initial = await readCharacter(f.session, 'alice');
        let resume, entered;
        const gate = new Promise(resolve => { resume = resolve; });
        const ready = new Promise(resolve => { entered = resolve; });
        const pending = f.api.updateCharacterWith('alice', async value => { entered(); await gate; return { ...value, description: 'stale draft' }; });
        await ready;
        const latest = await readCharacter(f.session, 'alice');
        await saveCharacter(f.session, { characterId: 'alice', card: { ...latest.raw, data: { ...latest.raw.data, description: 'concurrent edit' } }, create: false, expectedRevision: latest.revision });
        resume();
        await expect(pending).rejects.toThrow(/changed|conflict/i);
        expect((await readCharacter(f.session, 'alice')).data.description).toBe('concurrent edit');

        let releaseOwner;
        const ownerGate = new Promise(resolve => { releaseOwner = resolve; });
        const ownerMutation = f.api.updateCharacterWith('alice', async value => { await ownerGate; return { ...value, description: 'must not publish' }; });
        f.loseOwner(); releaseOwner();
        await expect(ownerMutation).rejects.toThrow('owner lost');
        f.restoreOwner();
        expect((await readCharacter(f.session, 'alice')).data.description).toBe('concurrent edit');
        expect(initial.revision).not.toBe((await readCharacter(f.session, 'alice')).revision);
    });

    test.each([
        ['importRawWorldbook', api => api.importRawWorldbook('Events', JSON.stringify({ entries: { 1: { uid: 1, content: 'Raw entry', opaque: true } }, ignored: true })), true],
        ['createWorldbook', api => api.createWorldbook('Events', [sourceWorldbookEntry]), true],
        ['createOrReplaceWorldbook new', api => api.createOrReplaceWorldbook('Events', [sourceWorldbookEntry]), true],
        ['createOrReplaceWorldbook existing', api => api.createOrReplaceWorldbook('Events', [sourceWorldbookEntry]), false],
        ['replaceWorldbook', api => api.replaceWorldbook('Events', [{ ...sourceWorldbookEntry, content: 'modern replacement' }]), false],
        ['updateWorldbookWith', api => api.updateWorldbookWith('Events', entries => entries.map(entry => ({ ...entry, content: 'modern update' }))), false],
        ['createWorldbookEntries', api => api.createWorldbookEntries('Events', [{ ...sourceWorldbookEntry, uid: 6, content: 'modern added' }]), false],
        ['deleteWorldbookEntries', api => api.deleteWorldbookEntries('Events', entry => entry.uid === 5), false],
        ['createLorebook', api => api.createLorebook('Events'), true],
        ['replaceLorebookEntries', api => api.replaceLorebookEntries('Events', [{ uid: 8, content: 'legacy replacement' }]), false],
        ['updateLorebookEntriesWith', api => api.updateLorebookEntriesWith('Events', entries => entries.map(entry => ({ ...entry, content: 'legacy update' }))), false],
        ['setLorebookEntries', api => api.setLorebookEntries('Events', [{ uid: 5, content: 'legacy set' }]), false],
        ['createLorebookEntries', api => api.createLorebookEntries('Events', [{ content: 'legacy added' }]), false],
        ['createLorebookEntry', api => api.createLorebookEntry('Events', { content: 'legacy singular' }), false],
        ['deleteLorebookEntries', api => api.deleteLorebookEntries('Events', [5]), false],
        ['deleteLorebookEntry', api => api.deleteLorebookEntry('Events', 5), false],
    ])('%s emits exactly one persisted World Info update with native book data', async (_name, mutate, create) => {
        const f = fixture();
        if (!create) await f.api.createWorldbook('Events', [sourceWorldbookEntry]);
        const observed = [];
        f.host.emit = async (event, args) => {
            expect(event).toBe('worldinfo_updated');
            expect(args[0]).toBe('Events');
            expect(args[1]).toEqual(getWorldBook(f.session, 'Events').book);
            observed.push(structuredClone(args[1]));
            args[1].listenerOnly = true;
        };
        await mutate(f.api);
        expect(observed).toEqual([getWorldBook(f.session, 'Events').book]);
        expect(getWorldBook(f.session, 'Events').book).not.toHaveProperty('listenerOnly');
    });
    test('does not publish an update for an existing book creation or a rejected save', async () => {
        const f = fixture(), observed = [];
        await f.api.createWorldbook('Events', []);
        f.host.emit = async (...args) => { observed.push(args); };
        expect(await f.api.createWorldbook('Events', [sourceWorldbookEntry])).toBe(false);
        await expect(f.api.replaceWorldbook('Events', [{ ...sourceWorldbookEntry, content: 'x'.repeat(4_194_305) }])).rejects.toMatchObject({ status: 413 });
        expect(observed).toEqual([]);
        expect(getWorldBook(f.session, 'Events').book.entries).toEqual({});
    });
    test('retains a committed book but does not bind a chat after its update listener loses ownership', async () => {
        const f = fixture();
        await f.api.createCharacter('alice', sourceCharacter);
        createChat(f.session, 'alice', 'main', 'hello', 'Alice');
        const observed = [];
        f.host.emit = async (event, args) => { observed.push([event, args[0]]); f.loseOwner(); };
        await expect(f.api.getOrCreateChatWorldbook('current', 'Committed before owner loss')).rejects.toThrow('owner lost');
        f.restoreOwner();
        expect(getWorldBook(f.session, 'Committed before owner loss').book.entries).toEqual({});
        expect(f.api.getChatWorldbookName('current')).toBeNull();
        expect(observed).toEqual([['worldinfo_updated', 'Committed before owner loss']]);
    });

    test('rejects concurrent World Info changes behind an updater revision fence', async () => {
        const f = fixture();
        await f.api.createWorldbook('World', [sourceWorldbookEntry]);
        const observed = [];
        f.host.emit = async (...args) => { observed.push(args); };
        const pending = f.api.updateWorldbookWith('World', async entries => {
            const current = getWorldBook(f.session, 'World');
            saveWorldBook(f.session, 'World', { expectedRevision: current.revision, book: { ...current.book, future_field: true } });
            return entries.map(entry => ({ ...entry, content: 'stale' }));
        });
        await expect(pending).rejects.toThrow(/changed|conflict/i);
        expect(getWorldBook(f.session, 'World').book.future_field).toBe(true);
        expect(observed).toEqual([]);
    });

    test('Worldbook serialization persists merged implicit defaults without mutating partial inputs', async () => {
        const f = fixture();
        const entry = { ...sourceWorldbookEntry, characterFilter: { names: ['Alice'] }, groupWeight: undefined };
        const before = structuredClone(entry);
        await f.api.createWorldbook('Implicit defaults', [entry]);
        const saved = getWorldBook(f.session, 'Implicit defaults').book.entries[5];
        expect(saved).toMatchObject({ addMemo: true, group: '', groupWeight: 100, triggers: [], characterFilter: { isExclude: false, names: ['Alice'], tags: [] } });
        expect((await f.api.getWorldbook('Implicit defaults'))[0].characterFilter).toEqual(saved.characterFilter);
        expect(entry).toEqual(before);
    });

    test('Worldbook projections retain absent implicit keys instead of inventing defaults in legacy storage', async () => {
        const f = fixture();
        await f.api.createWorldbook('Legacy implicit fields', [sourceWorldbookEntry]);
        const current = getWorldBook(f.session, 'Legacy implicit fields');
        delete current.book.entries[5].group;
        delete current.book.entries[5].characterFilter;
        saveWorldBook(f.session, 'Legacy implicit fields', { expectedRevision: current.revision, book: current.book });
        const [entry] = await f.api.getWorldbook('Legacy implicit fields');
        expect(entry).not.toHaveProperty('group');
        expect(entry).not.toHaveProperty('characterFilter');
        expect(entry.content).toBe('Welcome');
    });

    test.each([null, false, 0, '', undefined])('Worldbook serialization and legacy projection omit falsey extra: %p', async extra => {
        const f = fixture();
        await f.api.createWorldbook('Extra fields', [{ ...sourceWorldbookEntry, extra }]);
        expect(getWorldBook(f.session, 'Extra fields').book.entries[5]).not.toHaveProperty('extra');
        const current = getWorldBook(f.session, 'Extra fields');
        current.book.entries[5].extra = extra;
        saveWorldBook(f.session, 'Extra fields', { expectedRevision: current.revision, book: current.book });
        expect((await f.api.getWorldbook('Extra fields'))[0]).not.toHaveProperty('extra');
        await f.api.updateWorldbookWith('Extra fields', entries => entries);
        expect(getWorldBook(f.session, 'Extra fields').book.entries[5]).not.toHaveProperty('extra');
    });

    test('Worldbook updaters observe caller changes made after the async call returns', async () => {
        const f = fixture();
        await f.api.createWorldbook('Deferred updater', [sourceWorldbookEntry]);
        let nextContent = 'before return';
        const pending = f.api.updateWorldbookWith('Deferred updater', entries => entries.map(entry => ({ ...entry, content: nextContent })));
        nextContent = 'after return';
        expect((await pending)[0].content).toBe('after return');
        expect(getWorldBook(f.session, 'Deferred updater').book.entries[5].content).toBe('after return');
    });

    test('Worldbook updaters reject owner loss before invoking a deferred callback or publishing', async () => {
        const f = fixture();
        await f.api.createWorldbook('Retired updater', [sourceWorldbookEntry]);
        const before = getWorldBook(f.session, 'Retired updater');
        let invoked = false;
        const pending = f.api.updateWorldbookWith('Retired updater', () => { invoked = true; return []; });
        f.loseOwner();
        await expect(pending).rejects.toThrow('owner lost');
        f.restoreOwner();
        expect(invoked).toBe(false);
        expect(getWorldBook(f.session, 'Retired updater')).toEqual(before);
    });

    test.each([
        ['sync', () => undefined],
        ['async', async () => undefined],
        ['callable', () => Object.assign(() => {}, { then: resolve => resolve(undefined) })],
    ])('Worldbook %s updater undefined results replace entries with the source empty default', async (_kind, updater) => {
        const f = fixture();
        await f.api.createWorldbook('Empty updater', [sourceWorldbookEntry]);
        expect(await f.api.updateWorldbookWith('Empty updater', updater)).toEqual([]);
        expect(getWorldBook(f.session, 'Empty updater').book.entries).toEqual({});
    });

    test('Worldbook deletion supplies source predicate indexes and the shared mutable input array', async () => {
        const f = fixture();
        await f.api.createWorldbook('Predicate arguments', [sourceWorldbookEntry, { ...sourceWorldbookEntry, uid: 7, content: 'remove me' }, { ...sourceWorldbookEntry, uid: 9, content: 'last' }]);
        const visited = [];
        let shared;
        const result = await f.api.deleteWorldbookEntries('Predicate arguments', (entry, index, entries) => {
            shared ??= entries;
            visited.push([entry.uid, index, entries === shared, entries.length]);
            if (index === 0) entries[2].content = 'changed by predicate';
            return index === 1;
        });
        expect(visited).toEqual([[5, 0, true, 3], [7, 1, true, 3], [9, 2, true, 3]]);
        expect(result.deleted_entries.map(entry => entry.uid)).toEqual([7]);
        expect(result.worldbook.map(entry => [entry.uid, entry.content])).toEqual([[5, 'Welcome'], [9, 'changed by predicate']]);
        expect(Object.values(getWorldBook(f.session, 'Predicate arguments').book.entries).map(entry => entry.uid)).toEqual([5, 9]);
    });
});

describe('native Tavern Helper Persona lifecycle in attached groups', () => {
    async function groupPersonas({ headerless = false, autoLock = true, last = false, locked = 'reader.png' } = {}) {
        const f = fixture();
        f.select({});
        await saveCharacter(f.session, { characterId: 'alice', card: { name: 'Alice', first_mes: 'Must not replace historical group greeting {{user}}' } });
        await f.api.createPersona('Reader', { avatar_id: 'reader.png', description: 'Reader bio', is_default: true });
        if (!last) await f.api.createPersona('Writer', { avatar_id: 'writer.png', description: 'Successor bio', connections: [{ type: 'group', id: 'elsewhere', vendor: { keep: true } }] });
        const settings = readSettings(f.directories);
        settings.user_avatar = 'reader.png'; settings.username = 'Historical alias';
        Object.assign(settings.power_user, { persona_auto_lock: autoLock, persona_description: 'Active bio', persona_description_position: 3, persona_description_depth: 7, persona_description_role: 2 });
        writeSettings(f.directories, settings);
        const group = { name: 'Team', members: ['alice.png'], chats: ['shared'], chat_id: 'shared' };
        const descriptor = path.join(f.directories.groups, 'team.json');
        fs.writeFileSync(descriptor, JSON.stringify(group));
        fs.writeFileSync(path.join(f.directories.groups, 'alias.json'), JSON.stringify({ ...group, name: 'Alias team' }));
        const messages = [{ name: 'Historical speaker', original_avatar: 'alice.png', is_user: false, mes: 'Historical group greeting', swipes: ['Historical group greeting', 'Historical alternate'], extra: { keep: true } }];
        const original = headerless ? messages : [{ vendorHeader: { keep: true }, chat_metadata: { persona: locked, tainted: false, variables: { untouched: 7 }, vendor: { keep: true } } }, ...messages];
        const file = path.join(f.directories.groupChats, 'shared.jsonl');
        fs.writeFileSync(file, original.map(row => JSON.stringify(row)).join('\n'));
        f.select({ groupId: 'team', chatId: 'shared' });
        const read = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
        const events = [];
        f.host.emit = async (event, args) => events.push({ event, args, rows: read(), selectedId: f.api.getCurrentPersonaId() });
        return { ...f, file, descriptor, group, original, messages, read, events };
    }

    test.each(['current', ''])('deletes only an owned unregistered current avatar using %j in a group', async name => {
        const f = await groupPersonas({}), settings = readSettings(f.directories);
        delete settings.power_user.personas['reader.png'];
        writeSettings(f.directories, settings);
        expect(await f.api.deletePersona('reader.png')).toBe(false);
        expect(await f.api.deletePersona(name)).toBe(true);
        const after = readSettings(f.directories);
        expect(after).toMatchObject({ user_avatar: 'writer.png', username: 'Writer', power_user: { default_persona: null } });
        expect(Object.hasOwn(after.power_user.persona_descriptions, 'reader.png')).toBe(false);
        expect(fs.existsSync(path.join(f.directories.avatars, 'reader.png'))).toBe(false);
        expect(f.read()[0].chat_metadata.persona).toBe('writer.png');
        expect(f.read().slice(1)).toEqual(f.messages);
        expect(f.events).toEqual([{ event: 'persona_changed', args: ['writer.png'], rows: f.read(), selectedId: 'writer.png' }]);
    });

    test('does not delete non-image data referenced by an orphan current Persona', async () => {
        const f = await groupPersonas({}), settings = readSettings(f.directories);
        delete settings.power_user.personas['reader.png'];
        writeSettings(f.directories, settings);
        const file = path.join(f.directories.avatars, 'reader.png'), rows = f.read();
        fs.writeFileSync(file, 'not an avatar');
        await expect(f.api.deletePersona('current')).rejects.toMatchObject({ code: 'validation' });
        expect(fs.readFileSync(file, 'utf8')).toBe('not an avatar');
        expect(readSettings(f.directories)).toEqual(settings);
        expect(f.read()).toEqual(rows);
        expect(f.events).toEqual([]);
    });

    test.each([[false, false], [false, true], [true, false], [true, true]])('deletes a selected group Persona and publishes only its successor lock (headerless=%s, autoLock=%s)', async (headerless, autoLock) => {
        const f = await groupPersonas({ headerless, autoLock }), before = readSettings(f.directories);
        const otherFile = path.join(f.directories.groupChats, 'unselected.jsonl');
        fs.copyFileSync(f.file, otherFile);
        const unselected = fs.readFileSync(otherFile), descriptor = fs.readFileSync(f.descriptor);
        expect(await f.api.deletePersona('current')).toBe(true);
        const settings = readSettings(f.directories);
        expect(settings).toMatchObject({ user_avatar: 'writer.png', username: 'Writer', power_user: { persona_description: 'Successor bio', default_persona: null } });
        expect(settings.power_user.persona_descriptions['writer.png']).toEqual(before.power_user.persona_descriptions['writer.png']);
        expect(settings.oai_settings).toEqual(before.oai_settings);
        const metadata = { ...(headerless ? {} : f.original[0].chat_metadata) };
        if (autoLock) metadata.persona = 'writer.png'; else delete metadata.persona;
        const expectedRows = headerless && !autoLock ? f.messages : [{ ...(headerless ? {} : f.original[0]), chat_metadata: metadata }, ...f.messages];
        expect(f.read()).toEqual(expectedRows);
        expect(f.events).toEqual([{ event: 'persona_changed', args: ['writer.png'], rows: expectedRows, selectedId: 'writer.png' }]);
        expect(fs.readFileSync(otherFile)).toEqual(unselected);
        expect(fs.readFileSync(f.descriptor)).toEqual(descriptor);
        expect(fs.existsSync(path.join(f.directories.avatars, 'reader.png'))).toBe(false);
        expect(await f.api.deletePersona('reader.png')).toBe(false);
        expect(f.events).toHaveLength(1);
    });

    test.each([false, true])('deletes the last group Persona without replacing identity, greeting or successor events (headerless=%s)', async headerless => {
        const f = await groupPersonas({ headerless, last: true }), before = readSettings(f.directories);
        expect(await f.api.deletePersona('current')).toBe(true);
        const saved = readSettings(f.directories);
        expect(saved.user_avatar).toBe(before.user_avatar);
        expect(saved.username).toBe(before.username);
        expect(saved.power_user.personas).toEqual({});
        expect(saved.power_user.persona_description).toBe(before.power_user.persona_description);
        expect(f.read()).toEqual(headerless ? f.messages : [{ ...f.original[0], chat_metadata: { tainted: false, variables: { untouched: 7 }, vendor: { keep: true } } }, ...f.messages]);
        expect(f.events).toEqual([]);
    });

    test('deleting an unselected group Persona clears only its selected matching lock without changing aliases', async () => {
        const f = await groupPersonas({ locked: 'writer.png' }), before = readSettings(f.directories);
        expect(await f.api.deletePersona('Writer')).toBe(true);
        const saved = readSettings(f.directories);
        expect(saved.user_avatar).toBe(before.user_avatar);
        expect(saved.username).toBe(before.username);
        expect(f.read()).toEqual([{ ...f.original[0], chat_metadata: { tainted: false, variables: { untouched: 7 }, vendor: { keep: true } } }, ...f.messages]);
        expect(f.events).toEqual([]);
    });

    test.each(['current', 'Writer'])('fences deletion of %s while another group owns their shared transcript', async name => {
        const f = await groupPersonas({ headerless: true }), settings = fs.readFileSync(path.join(f.root, 'settings.json')), bytes = fs.readFileSync(f.file);
        createGeneration({ handle: f.session.handle, characterId: 'alias', chatId: 'shared', clientRequestId: 'shared-persona-delete', type: 'normal', targetKind: 'group', directories: f.directories });
        await expect(f.api.deletePersona(name)).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(path.join(f.root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(f.file)).toEqual(bytes);
        expect(fs.existsSync(path.join(f.directories.avatars, 'reader.png'))).toBe(true);
        expect(fs.existsSync(path.join(f.directories.avatars, 'writer.png'))).toBe(true);
        expect(f.events).toEqual([]);
    });

    test('retains source avatar-first deletion ordering and rejects owner loss before any group mutation', async () => {
        const f = await groupPersonas(), settings = fs.readFileSync(path.join(f.root, 'settings.json')), transcript = fs.readFileSync(f.file);
        f.loseOwner();
        await expect(f.api.deletePersona('current')).rejects.toThrow('owner lost');
        f.restoreOwner();
        const unlink = fs.unlinkSync;
        jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
            if (file === path.join(f.directories.avatars, 'reader.png')) throw Error('Avatar unlink refused');
            return unlink(file);
        });
        await expect(f.api.deletePersona('current')).rejects.toThrow('Avatar unlink refused');
        expect(fs.readFileSync(path.join(f.root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(f.file)).toEqual(transcript);
        expect(f.events).toEqual([]);
    });

    test('reports unknown after a committed successor listener fails and never deletes the old identity twice', async () => {
        const f = await groupPersonas({ headerless: true });
        f.host.emit = async () => { throw Error('Successor listener failed'); };
        await expect(f.api.deletePersona('reader.png')).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(f.api.getCurrentPersonaId()).toBe('writer.png');
        expect(f.read()).toEqual([{ chat_metadata: { persona: 'writer.png' } }, ...f.messages]);
        const settings = fs.readFileSync(path.join(f.root, 'settings.json')), transcript = fs.readFileSync(f.file);
        expect(await f.api.deletePersona('reader.png')).toBe(false);
        expect(fs.readFileSync(path.join(f.root, 'settings.json'))).toEqual(settings);
        expect(fs.readFileSync(f.file)).toEqual(transcript);
        expect(fs.existsSync(path.join(f.directories.avatars, 'writer.png'))).toBe(true);
    });

    test('reports unknown if a group descriptor changes after deletion settings publish without a chat rewrite', async () => {
        const f = await groupPersonas({ headerless: true, autoLock: false }), transcript = fs.readFileSync(f.file), rename = fs.renameSync;
        let changed = false;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            const result = rename(source, destination);
            if (!changed && destination === path.join(f.root, 'settings.json')) {
                changed = true;
                fs.writeFileSync(f.descriptor, JSON.stringify({ ...f.group, name: 'Changed after identity publication' }));
            }
            return result;
        });
        await expect(f.api.deletePersona('reader.png')).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(changed).toBe(true);
        expect(readSettings(f.directories).user_avatar).toBe('writer.png');
        expect(fs.readFileSync(f.file)).toEqual(transcript);
        expect(f.events).toEqual([]);
        expect(await f.api.deletePersona('reader.png')).toBe(false);
        expect(fs.existsSync(path.join(f.directories.avatars, 'writer.png'))).toBe(true);
    });
});
