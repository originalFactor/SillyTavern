import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import _ from 'lodash';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { activatePreset, activeTavernHelperSourcePreset, getPreset, listPresets, prepareSourcePresetManagerDeletion, prepareSourcePresetManagerListUpdate, prepareSourcePresetManagerRename, saveAndSelectSourcePresetManagerTemplate, saveSourcePresetManagerFile } from '../dist/src/headless/presets.js';
import { createNativeResourceApi, renameNativeHelperSourcePreset } from '../dist/src/headless/tavern-helper-resource-api.js';
import { publicConfiguration } from '../dist/src/headless/redaction.js';
import { createBrowserPresetService } from '../dist/src/headless/tavern-helper-browser-presets.js';
import { buildProviderRequest } from '../dist/src/headless/prompt-settings.js';
import { admitBrowserExecution, readBrowserExecutionGrant, saveBrowserExecutionGrant, stopBrowserExecution } from '../dist/src/headless/tavern-helper-browser-owner.js';
import { createExtensionResourceReader } from '../dist/src/headless/extension-runtime/resources.js';
import { installExtensionOpenAI } from '../dist/src/headless/extension-runtime/openai.js';

const implementation = {};
const source = fs.readFileSync(new URL('../src/headless/tavern-helper-browser-presets-bootstrap.ts', import.meta.url), 'utf8');
new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(implementation);
const { installBrowserPresets } = implementation;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
let root, session, owner, identity, selection, controller, service, nativeApi, previousDataRoot;
const originalPreset = label => ({
    openai_max_context: '4096', openai_max_tokens: '128', n: '2', stream_openai: false,
    temperature: '0.45', frequency_penalty: '0.2', presence_penalty: '-0.3', repetition_penalty: '1.1',
    top_p: '0.85', min_p: '0.05', top_k: '12', top_a: '0.15', seed: '7',
    squash_system_messages: false, reasoning_effort: 'high', show_thoughts: true, request_images: false,
    function_calling: true, enable_web_search: false, image_inlining: true, inline_image_quality: 'low',
    video_inlining: true, names_behavior: 2, wrap_in_quotes: true,
    chat_completion_source: 'openai', openai_model: `private-model-${label}`, reverse_proxy: `https://private-${label}.invalid/v1`,
    proxy_password: `proxy-secret-${label}`, api_key: `api-secret-${label}`,
    native_only: { untouched: [label, { opaque: true }] },
    prompts: [
        { identifier: 'main', name: 'Main', role: 'system', system_prompt: true, marker: false, content: `Main ${label}`, vendor_prompt: { retain: label } },
        { identifier: 'custom', name: 'Custom', role: 'user', system_prompt: false, marker: false, content: `Custom ${label}`, injection_position: 1, injection_depth: 3, injection_order: 17, extra: { opaque: label }, vendor_prompt: { retain: true } },
        { identifier: 'unused', name: 'Unused', role: 'assistant', system_prompt: false, marker: false, content: `Unused ${label}`, injection_position: 0, vendor_prompt: { unused: true } },
    ],
    prompt_order: [
        { character_id: 23, order: [{ identifier: 'unused', enabled: true }], vendor_order: { retain: label } },
        { character_id: 100001, order: [{ identifier: 'custom', enabled: false }, { identifier: 'main', enabled: true }] },
    ],
    extensions: { vendor: { nested: { retained: label } }, private_vendor: { api_key: `extension-secret-${label}`, public_value: 'keep' },
        tavern_helper: { scripts: [], variables: { retained: 1 } }, regex_scripts: [] },
});
function newService(overrides = {}) {
    return createBrowserPresetService({ session, identity, selection: { ...selection }, selectionNow: () => selection, signal: controller.signal, assertActive() {}, ...overrides });
}
const presetFile = name => path.join(session.directories.openAI_Settings, `${name}.json`);
const settingsFile = () => path.join(session.directories.root, 'settings.json');
const rawPreset = name => name === 'in_use' ? readSettings(session.directories).oai_settings : JSON.parse(fs.readFileSync(presetFile(name), 'utf8'));
const snapshot = name => name === 'in_use' ? activeTavernHelperSourcePreset(session) : getPreset(session, 'chat-completion', name);
const files = () => [settingsFile(), presetFile('Blue'), presetFile('Brown')];
const bytes = () => files().map(file => fs.readFileSync(file));
const read = (requestId = 'read-one', name = 'in_use') => service.dispatch('presets.read', { name }, requestId);
const argsFor = (observed, preset, render = 'debounced') => JSON.parse(JSON.stringify({ readId: observed.readId, name: observed.name, expectedRevision: observed.revision, preset, render }));
const commit = (observed, preset, requestId = 'commit-one', render) => service.dispatch('presets.commit', argsFor(observed, preset, render), requestId);
const create = (args, requestId = 'create-one') => service.dispatch('presets.create', JSON.parse(JSON.stringify(args)), requestId);
function sourceRealm(requestIdFor = (_operation, sequence) => `adapter-${sequence}`) {
    let sequence = 0;
    const calls = [];
    const window = { _: _, TavernHelper: { getPreset: nativeApi.getPreset, getPresetNames: nativeApi.getPresetNames, default_preset: nativeApi.default_preset }, addEventListener() {} };
    const adapter = installBrowserPresets(window, { enabled: true, async request(operation, args) {
        const payload = JSON.parse(JSON.stringify(args));
        calls.push({ operation, args: payload });
        const receipt = await service.dispatch(operation, payload, requestIdFor(operation, ++sequence));
        if (receipt.status !== 'done' || receipt.error) throw new Error(receipt.error?.message ?? 'Unknown operation outcome. Do not replay.');
        return receipt.result;
    } });
    return { window, calls, adapter };
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function approveNextOwner() {
    stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
    const grant = readBrowserExecutionGrant(session);
    owner = admitBrowserExecution(session, { admissionId: crypto.randomUUID(), expectedGrantRevision: grant.revision, plan: grant.plan }).owner;
    identity = { ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision };
    service = newService();
}
beforeEach(() => {
    previousDataRoot = globalThis.DATA_ROOT; delete globalThis.DATA_ROOT;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-presets-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, {
        main_api: 'openai', username: 'Test', future_setting: { untouched: true },
        oai_settings: { ...originalPreset('active'), preset_settings_openai: 'Blue',
            temp_openai: '0.73', freq_pen_openai: '0.4', pres_pen_openai: '-0.6', repetition_penalty_openai: '1.3',
            top_p_openai: '0.91', min_p_openai: '0.07', top_k_openai: '21', top_a_openai: '0.22' },
        extension_settings: { preset_allowed_regex: {}, tavern_helper: { retained: true } },
    });
    const settings = readSettings(directories);
    session = { handle: 'browser-presets', directories, settings, extensionSettings: settings.extension_settings, userName: 'Test', characterAvatar: '' };
    fs.writeFileSync(presetFile('Blue'), JSON.stringify(originalPreset('Blue'), null, 2));
    fs.writeFileSync(presetFile('Brown'), JSON.stringify(originalPreset('Brown'), null, 2));
    selection = { presetName: 'Blue', characterId: 'Ada', chatId: 'ApprovedChat' };
    const plan = { bundleDigest: sha('preset source bundle'), bridgeVersion: 'browser-presets-test', selection, scripts: [] };
    const grant = saveBrowserExecutionGrant(session, { expectedRevision: readBrowserExecutionGrant(session).revision, confirmExecution: true, capabilities: ['dom', 'data'], plan });
    owner = admitBrowserExecution(session, { admissionId: crypto.randomUUID(), expectedGrantRevision: grant.revision, plan }).owner;
    identity = { ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision };
    controller = new AbortController(); service = newService();
    nativeApi = createNativeResourceApi({ session: () => session, selection: () => selection, assertActive() {}, emit: async () => {}, applyMacroLike: value => value, diagnostic() {} });
});
afterEach(() => {
    controller.abort(); jest.restoreAllMocks();
    if (previousDataRoot === undefined) delete globalThis.DATA_ROOT; else globalThis.DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
});

describe.each(['Blue', 'in_use'])('legacy name-prefix in %s', name => {
    test.each([[undefined, undefined], [73, undefined], ['invalid', undefined], [-1, 'none'], [null, 'default'], [' 1 ', 'completion']])('round-trips code %p as %p across JSON transport', async (code, prefix) => {
        const raw = { ...rawPreset(name), names_behavior: code };
        if (name === 'in_use') {
            const settings = readSettings(session.directories);
            settings.oai_settings = raw;
            writeSettings(session.directories, settings);
        } else fs.writeFileSync(presetFile(name), JSON.stringify(raw));
        const settingsBefore = readSettings(session.directories);
        const namedBefore = fs.readFileSync(presetFile('Blue'));
        const realm = sourceRealm();
        const updated = await realm.window.TavernHelper.updatePresetWith(name, preset => {
            expect(preset.settings.character_name_prefix).toBe(prefix);
            preset.settings.temperature = 0.25;
            return preset;
        }, { render: 'none' });
        expect(updated.settings.character_name_prefix).toBe(prefix);
        expect(rawPreset(name)).toMatchObject({ [name === 'in_use' ? 'temp_openai' : 'temperature']: 0.25, native_only: raw.native_only, api_key: raw.api_key });
        if (prefix === undefined) expect(rawPreset(name)).not.toHaveProperty('names_behavior');
        else expect(rawPreset(name).names_behavior).toBe(Number(code));
        expect(nativeApi.getPreset(name).settings.character_name_prefix).toBe(prefix);
        if (name === 'in_use') {
            const after = readSettings(session.directories);
            expect({ ...after, oai_settings: null }).toEqual({ ...settingsBefore, oai_settings: null });
            expect(fs.readFileSync(presetFile('Blue'))).toEqual(namedBefore);
        } else expect(readSettings(session.directories)).toEqual(settingsBefore);
    });
});

describe('native source PresetManager transient list updates', () => {
    const kinds = ['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'];
    const directory = kind => session.directories[kind === 'chat-completion' ? 'openAI_Settings' : kind];
    const file = (kind, name) => path.join(directory(kind), `${name}.json`);
    const visibility = kind => path.join(directory(kind), '.headless-hidden-presets');
    const templates = {
        'chat-completion': { temperature: 0.25, image_inlining: false },
        context: { story_string: 'incoming story', story_string_position: 0, trim_sentences: true },
        instruct: { input_sequence: 'incoming user', bind_to_context: false, system_prompt: 'not extracted' },
        sysprompt: { content: 'incoming system', post_history: 'incoming tail' },
        reasoning: { prefix: '<incoming>', suffix: '</incoming>', separator: '|', auto_parse: false },
    };
    function isolate(kind, names = ['Target']) {
        const hidden = listPresets(session, kind).presets.filter(row => row.origin === 'builtin').map(row => row.name);
        for (const entry of fs.readdirSync(directory(kind))) if (entry.endsWith('.json')) fs.unlinkSync(path.join(directory(kind), entry));
        fs.writeFileSync(visibility(kind), JSON.stringify({ version: 1, names: hidden }));
        for (const name of names) fs.writeFileSync(file(kind, name), JSON.stringify({ ...templates[kind], stored_only: true, api_key: `native-secret-${name}` }));
        const settings = readSettings(session.directories);
        settings.power_user = { ...settings.power_user, [kind]: { name: 'Old', preset: 'Old', enabled: false, retained: true, auto_parse: true } };
        if (kind === 'chat-completion') {
            settings.oai_settings.preset_settings_openai = 'Old';
            for (const field of ['temperature', 'frequency_penalty', 'presence_penalty', 'top_p', 'top_k', 'min_p', 'openai_max_context', 'openai_max_tokens',
                'temp_openai', 'freq_pen_openai', 'pres_pen_openai', 'top_p_openai', 'min_p_openai', 'top_k_openai']) {
                if (Object.hasOwn(settings.oai_settings, field)) settings.oai_settings[field] = Number(settings.oai_settings[field]);
            }
        }
        writeSettings(session.directories, settings);
    }
    function argsForList(kind, name = 'Target') {
        const observed = listPresets(session, kind);
        const revisions = kind === 'chat-completion' ? [] : (kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind]).map(kind => {
            const paired = listPresets(session, kind);
            return { kind, revision: paired.presets.find(row => row.name === name)?.revision ?? null, activeRevision: paired.activeRevision };
        });
        return { kind, name, expectedRevision: observed.presets.find(row => row.name === name)?.revision ?? null,
            expectedActiveRevision: observed.activeRevision, catalog: observed.presets.map(({ name, revision }) => ({ name, revision })), preset: structuredClone(templates[kind]), revisions };
    }
    const storage = kind => fs.readdirSync(directory(kind)).sort().map(name => [name, fs.readFileSync(path.join(directory(kind), name))]);
    test.each(kinds.flatMap(kind => [false, true].map(overwrite => [kind, overwrite])))('selects %s overwrite=%s without publishing a named file', (kind, overwrite) => {
        isolate(kind, overwrite ? ['Target'] : []);
        const args = argsForList(kind), before = storage(kind), settings = readSettings(session.directories);
        const prepared = prepareSourcePresetManagerListUpdate(session, args);
        expect(JSON.stringify(prepared.preset)).not.toContain('native-secret');
        expect(prepared.publish()).toEqual({ kind, name: 'Target', updated: true });
        expect(storage(kind)).toEqual(before);
        const after = readSettings(session.directories);
        if (kind === 'chat-completion') {
            expect(after.oai_settings).toMatchObject({ preset_settings_openai: 'Target', temp_openai: 0.25, image_inlining: true, media_inlining: false, api_key: 'api-secret-active' });
            for (const key of ['chat_completion_source', 'openai_model', 'reverse_proxy', 'proxy_password']) expect(after.oai_settings[key]).toEqual(settings.oai_settings[key]);
        } else {
            expect(after.oai_settings).toEqual(settings.oai_settings); expect(after.main_api).toBe(settings.main_api);
            expect(after.power_user[kind]).toMatchObject({ name: 'Target', retained: true,
                ...(kind === 'context' ? { preset: 'Target', story_string: 'incoming story' } : kind === 'instruct' ? { preset: 'Target', input_sequence: 'incoming user', enabled: false } : kind === 'sysprompt' ? { content: 'incoming system', enabled: true } : { prefix: '<incoming>', auto_parse: true }) });
        }
        expect(() => prepared.publish()).toThrow(expect.objectContaining({ code: 'unknown' }));
    });
    test('detaches metadata and the public preset while preserving native prompt identity privately', () => {
        isolate('chat-completion');
        const stored = { temperature: 0.2, prompts: [{ identifier: 'one', role: 'system', content: 'stored', vendor: { api_key: 'identity-secret', visible: 1 } }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'one', enabled: true }] }], api_key: 'target-secret' };
        fs.writeFileSync(file('chat-completion', 'Target'), JSON.stringify(stored));
        const args = argsForList('chat-completion');
        args.preset = { temperature: 0.4, prompts: [{ identifier: 'one', role: 'system', content: 'incoming', vendor: { visible: 2 } }], prompt_order: stored.prompt_order };
        const prepared = prepareSourcePresetManagerListUpdate(session, args), original = fs.readFileSync(file('chat-completion', 'Target'));
        expect(prepared.preset.prompts[0].vendor).toEqual({ visible: 2, api_key: '[redacted]' });
        args.catalog[0].revision = 'caller-mutation'; args.preset.prompts[0].content = 'caller-mutation';
        prepared.preset.prompts[0].content = 'detached-public-mutation';
        prepared.publish();
        expect(readSettings(session.directories).oai_settings.prompts[0]).toMatchObject({ content: 'incoming', vendor: { visible: 2 } });
        expect(fs.readFileSync(file('chat-completion', 'Target'))).toEqual(original);
        expect(JSON.stringify(readSettings(session.directories).oai_settings)).not.toContain('identity-secret');
    });
    test.each(['catalog-added', 'catalog-missing', 'catalog-file', 'target-file', 'target-secret', 'active', 'paired-file', 'paired-active', 'binding', 'globals', 'visibility', 'paired-visibility'])('fences %s drift before any selection write', drift => {
        isolate('context', ['Target', 'Other']); isolate('instruct', ['Target']);
        const settings = readSettings(session.directories); settings.power_user.instruct.enabled = true; settings.power_user.instruct.bind_to_context = true;
        writeSettings(session.directories, settings);
        const prepared = prepareSourcePresetManagerListUpdate(session, argsForList('context'));
        if (drift === 'catalog-added') fs.writeFileSync(file('context', 'New'), '{}');
        else if (drift === 'catalog-missing') fs.unlinkSync(file('context', 'Other'));
        else if (['catalog-file', 'target-file', 'target-secret', 'paired-file'].includes(drift)) {
            const kind = drift === 'paired-file' ? 'instruct' : 'context', name = drift === 'catalog-file' ? 'Other' : 'Target';
            fs.writeFileSync(file(kind, name), JSON.stringify({ ...templates[kind], api_key: 'rotated-secret' }));
        } else if (drift.endsWith('visibility')) {
            const kind = drift === 'paired-visibility' ? 'instruct' : 'context', hidden = JSON.parse(fs.readFileSync(visibility(kind)));
            hidden.names.push('Another hidden template'); fs.writeFileSync(visibility(kind), JSON.stringify(hidden));
        } else {
            const latest = readSettings(session.directories);
            if (drift === 'binding') latest.power_user.instruct.bind_to_context = false;
            else if (drift === 'globals') latest.power_user.single_line = !latest.power_user.single_line;
            else latest.power_user[drift === 'active' ? 'context' : 'instruct'].external = true;
            writeSettings(session.directories, latest);
        }
        const before = fs.readFileSync(settingsFile()), context = storage('context'), instruct = storage('instruct');
        expect(() => prepared.assertCurrent()).toThrow(expect.objectContaining({ code: 'conflict' }));
        expect(() => prepared.publish()).toThrow(expect.objectContaining({ code: 'conflict' }));
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(storage('context')).toEqual(context); expect(storage('instruct')).toEqual(instruct);
    });
    test.each(kinds)('can transiently select hidden %s builtin without unhiding or writing it', kind => {
        const builtin = listPresets(session, kind).presets.find(row => row.origin === 'builtin');
        isolate(kind, []);
        const args = argsForList(kind, builtin.name), hidden = fs.readFileSync(visibility(kind));
        expect(args.expectedRevision).toBeNull();
        prepareSourcePresetManagerListUpdate(session, args).publish();
        expect(listPresets(session, kind).presets.some(row => row.name === builtin.name)).toBe(false);
        expect(fs.existsSync(file(kind, builtin.name))).toBe(false); expect(fs.readFileSync(visibility(kind))).toEqual(hidden);
    });
    test('allows the transient 129th entry but rejects an inspected catalog over 128', () => {
        isolate('sysprompt', Array.from({ length: 128 }, (_, index) => `Native ${index}`));
        const args = argsForList('sysprompt', 'Virtual 129');
        prepareSourcePresetManagerListUpdate(session, args).publish();
        expect(fs.existsSync(file('sysprompt', 'Virtual 129'))).toBe(false);
        expect(readSettings(session.directories).power_user.sysprompt.name).toBe('Virtual 129');
        fs.writeFileSync(file('sysprompt', 'Native extra'), '{}');
        const before = fs.readFileSync(settingsFile());
        expect(() => prepareSourcePresetManagerListUpdate(session, argsForList('sysprompt', 'Next'))).toThrow(expect.objectContaining({ code: 'validation' }));
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(['extra', 'accessor', 'catalog-accessor', 'sparse-catalog', 'sparse-revisions', 'duplicate', 'unsorted', 'revision-mismatch', 'missing-pair', 'pair-extra', 'pair-accessor', 'private', 'private-empty', 'connection', 'prototype', 'json-accessor', 'undefined', 'nonfinite', 'sparse-json', 'cycle', 'too-deep', 'too-large'])('rejects %s input without evaluating accessors or writing settings', invalid => {
        isolate('context', ['Target', 'Other']);
        const args = argsForList('context'), getter = jest.fn(() => { throw Error('must not invoke accessor'); });
        if (invalid === 'extra') args.extra = true;
        else if (invalid === 'accessor') Object.defineProperty(args, 'name', { enumerable: true, get: getter });
        else if (invalid === 'catalog-accessor') Object.defineProperty(args.catalog, '0', { enumerable: true, get: getter });
        else if (invalid === 'sparse-catalog') delete args.catalog[0];
        else if (invalid === 'sparse-revisions') delete args.revisions[0];
        else if (invalid === 'duplicate') args.catalog[1] = args.catalog[0];
        else if (invalid === 'unsorted') args.catalog.reverse();
        else if (invalid === 'revision-mismatch') args.expectedRevision = null;
        else if (invalid === 'missing-pair') args.revisions.pop();
        else if (invalid === 'pair-extra') args.revisions[0].extra = true;
        else if (invalid === 'pair-accessor') Object.defineProperty(args.revisions[0], 'revision', { enumerable: true, get: getter });
        else if (invalid === 'private' || invalid === 'private-empty') args.preset.api_key = invalid === 'private' ? 'injected' : '';
        else if (invalid === 'connection') args.preset.reverse_proxy = 'https://injected.invalid';
        else if (invalid === 'prototype') args.preset.nested = JSON.parse('{"__proto__":{"polluted":true}}');
        else if (invalid === 'json-accessor') Object.defineProperty(args.preset, 'extra', { enumerable: true, get: getter });
        else if (invalid === 'undefined') args.preset.extra = undefined;
        else if (invalid === 'nonfinite') args.preset.extra = Infinity;
        else if (invalid === 'sparse-json') args.preset.extra = Array(2);
        else if (invalid === 'cycle') args.preset.extra = args.preset;
        else if (invalid === 'too-large') args.preset.extra = 'x'.repeat(1_048_577);
        else { let nested = args.preset; for (let i = 0; i < 66; i++) nested = nested.extra = {}; }
        const before = fs.readFileSync(settingsFile()), named = storage('context');
        expect(() => prepareSourcePresetManagerListUpdate(session, args)).toThrow(); expect(getter).not.toHaveBeenCalled();
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(storage('context')).toEqual(named);
    });
    test.each(kinds)('reloads the same selected %s name from incoming data', kind => {
        isolate(kind);
        const settings = readSettings(session.directories);
        if (kind === 'chat-completion') settings.oai_settings.preset_settings_openai = 'Target';
        else { settings.power_user[kind].name = settings.power_user[kind].preset = 'Target'; }
        writeSettings(session.directories, settings);
        prepareSourcePresetManagerListUpdate(session, argsForList(kind)).publish();
        const after = readSettings(session.directories);
        if (kind === 'chat-completion') expect(after.oai_settings.temp_openai).toBe(0.25);
        else expect(after.power_user[kind]).toMatchObject(kind === 'context' ? { story_string: 'incoming story' } : kind === 'instruct' ? { input_sequence: 'incoming user', enabled: false } : kind === 'sysprompt' ? { content: 'incoming system', enabled: true } : { prefix: '<incoming>', auto_parse: true });
    });
    test.each(['context', 'instruct'].flatMap(kind => [false, true].map(same => [kind, same])))('applies bound %s while retaining already-selected companion=%s', (kind, same) => {
        isolate('context'); isolate('instruct');
        const settings = readSettings(session.directories), companion = kind === 'context' ? 'instruct' : 'context';
        settings.power_user.instruct.enabled = true; settings.power_user.instruct.bind_to_context = true;
        if (same) { settings.power_user[companion].name = settings.power_user[companion].preset = 'Target'; settings.power_user[companion].sentinel = 'keep'; }
        writeSettings(session.directories, settings);
        const args = argsForList(kind); if (kind === 'instruct') args.preset.bind_to_context = true;
        const before = storage(companion), active = readSettings(session.directories).power_user[companion];
        prepareSourcePresetManagerListUpdate(session, args).publish();
        const after = readSettings(session.directories).power_user;
        expect(after[kind]).toMatchObject({ preset: 'Target' }); expect(after.instruct.enabled).toBe(true);
        if (same) expect(after[companion]).toEqual(active);
        else expect(after[companion]).toMatchObject({ preset: 'Target' });
        expect(storage(companion)).toEqual(before);
    });
    test.each(['context', 'instruct'])('refuses bound %s implicit enable before publication', kind => {
        isolate('context'); isolate('instruct');
        const settings = readSettings(session.directories); settings.power_user.instruct.bind_to_context = true; writeSettings(session.directories, settings);
        const args = argsForList(kind); if (kind === 'instruct') args.preset.bind_to_context = true;
        const before = fs.readFileSync(settingsFile());
        expect(() => prepareSourcePresetManagerListUpdate(session, args)).toThrow(expect.objectContaining({ code: 'unsupported' }));
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('migrates transient context and instruct legacy fields without migrating stored bytes', () => {
        isolate('context'); const context = argsForList('context'); delete context.preset.story_string_position;
        prepareSourcePresetManagerListUpdate(session, context).publish();
        expect(readSettings(session.directories).power_user.context.story_string).toContain('{{anchorBefore}}');
        expect(readSettings(session.directories).power_user.trim_sentences).toBe(true);
        isolate('instruct'); const instruct = argsForList('instruct'); instruct.preset.separator_sequence = 'legacy suffix'; instruct.preset.names = true;
        prepareSourcePresetManagerListUpdate(session, instruct).publish();
        expect(readSettings(session.directories).power_user.instruct).toMatchObject({ output_suffix: 'legacy suffix', names_behavior: 'always', enabled: false });
    });
    test.each(['connection', 'private', 'helper-scope', 'settings-connection'])('rejects OpenAI callback %s authority changes', invalid => {
        isolate('chat-completion'); const prepared = prepareSourcePresetManagerListUpdate(session, argsForList('chat-completion'));
        const incoming = structuredClone(prepared.preset), patch = invalid === 'settings-connection' ? { openai_model: 'injected-model' } : undefined;
        if (invalid === 'connection') incoming.openai_model = 'injected-model';
        else if (invalid === 'private') incoming.api_key = 'injected-secret';
        else if (invalid === 'helper-scope') incoming.extensions = { tavern_helper: { scripts: ['injected'] } };
        const before = fs.readFileSync(settingsFile());
        expect(() => prepared.publish(incoming, patch)).toThrow(expect.objectContaining({ code: 'unsupported' }));
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('applies OpenAI callback public overrides, settings patches and explicit controls once', () => {
        isolate('chat-completion'); const prepared = prepareSourcePresetManagerListUpdate(session, argsForList('chat-completion'));
        const incoming = { ...prepared.preset, temperature: 0.82 }, named = storage('chat-completion');
        prepared.publish(incoming, { top_p_openai: 0.63 }, { temperature: ['', 'temp_openai', false, false] });
        expect(readSettings(session.directories).oai_settings).toMatchObject({ temp_openai: 0.82, top_p_openai: 0.63, image_inlining: true, media_inlining: false });
        expect(storage('chat-completion')).toEqual(named);
    });
    test.each(['0.42', null])('retains source numeric value %p through transient selection and callback settings patches', value => {
        isolate('chat-completion');
        const settings = readSettings(session.directories);
        settings.oai_settings.openai_max_context = '4096';
        writeSettings(session.directories, settings);
        const args = argsForList('chat-completion');
        args.preset.temperature = value;
        const prepared = prepareSourcePresetManagerListUpdate(session, args), named = storage('chat-completion');
        prepared.publish(prepared.preset, { top_p_openai: value }, { temperature: ['', 'temp_openai', false, false] });
        const saved = readSettings(session.directories);
        expect(saved.oai_settings).toMatchObject({ temp_openai: value, top_p_openai: value, openai_max_context: '4096', api_key: 'api-secret-active' });
        expect(buildProviderRequest({ ...session, settings: saved }, [{ role: 'user', content: 'Next request' }])).toMatchObject({ temperature: Number(value), top_p: Number(value) });
        expect(storage('chat-completion')).toEqual(named);
    });
    test.each(kinds.flatMap(kind => ['before', 'after'].map(phase => [kind, phase])))('never replays %s selection after %s-write failure', (kind, phase) => {
        isolate(kind, []); const prepared = prepareSourcePresetManagerListUpdate(session, argsForList(kind)), before = fs.readFileSync(settingsFile()), named = storage(kind), rename = fs.renameSync;
        let attempts = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to) === settingsFile()) { attempts++; if (phase === 'after') rename(from, to); throw Error('Interrupted list selection'); }
            return rename(from, to);
        });
        expect(() => prepared.publish()).toThrow(expect.objectContaining({ code: 'unknown' }));
        const after = fs.readFileSync(settingsFile());
        if (phase === 'before') expect(after).toEqual(before);
        else expect(listPresets(session, kind).activeName).toBe('Target');
        expect(() => prepared.publish()).toThrow(expect.objectContaining({ code: 'unknown' }));
        expect(attempts).toBe(1); expect(fs.readFileSync(settingsFile())).toEqual(after); expect(storage(kind)).toEqual(named);
    });
    test.each(['added', 'removed'])('fences %s native companion even when context binding is disabled', drift => {
        isolate('context'); isolate('instruct', drift === 'removed' ? ['Target'] : []);
        const prepared = prepareSourcePresetManagerListUpdate(session, argsForList('context'));
        if (drift === 'added') fs.writeFileSync(file('instruct', 'Target'), JSON.stringify(templates.instruct));
        else fs.unlinkSync(file('instruct', 'Target'));
        const before = fs.readFileSync(settingsFile());
        expect(() => prepared.publish()).toThrow(expect.objectContaining({ code: 'conflict' }));
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('does not grant the transient target authority to replace an existing provider connection', () => {
        isolate('chat-completion');
        fs.writeFileSync(file('chat-completion', 'Target'), JSON.stringify({ ...templates['chat-completion'], reverse_proxy: 'https://other-private.invalid' }));
        const prepared = prepareSourcePresetManagerListUpdate(session, argsForList('chat-completion')), before = fs.readFileSync(settingsFile()), named = storage('chat-completion');
        expect(() => prepared.publish()).toThrow(expect.objectContaining({ code: 'confirmation_required' }));
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(storage('chat-completion')).toEqual(named);
    });
});

describe('native source PresetManager deletion', () => {
    const kinds = ['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'];
    const directory = kind => session.directories[kind === 'chat-completion' ? 'openAI_Settings' : kind];
    const file = (kind, name) => path.join(directory(kind), `${name}.json`);
    const visibility = kind => path.join(directory(kind), '.headless-hidden-presets');
    const templates = {
        'chat-completion': { temperature: 0.25 }, context: { story_string: 'fallback story', story_string_position: 0 },
        instruct: { input_sequence: 'fallback user', bind_to_context: false },
        sysprompt: { content: 'fallback system', post_history: 'fallback tail' }, reasoning: { prefix: '<next>', suffix: '</next>', separator: '|' },
    };
    function isolate(kind, names = ['Delete', 'Fallback']) {
        const builtins = listPresets(session, kind).presets.filter(row => row.origin === 'builtin').map(row => row.name);
        for (const entry of fs.readdirSync(directory(kind))) if (entry.endsWith('.json')) fs.unlinkSync(path.join(directory(kind), entry));
        fs.writeFileSync(visibility(kind), JSON.stringify({ version: 1, names: builtins }));
        for (const name of names) fs.writeFileSync(file(kind, name), JSON.stringify({ ...templates[kind], name }));
        const settings = readSettings(session.directories);
        settings.power_user = { ...settings.power_user, [kind]: { name: 'Delete', preset: 'Delete', enabled: false, retained: true } };
        if (kind === 'chat-completion') settings.oai_settings.preset_settings_openai = 'Delete';
        writeSettings(session.directories, settings);
    }
    function deletion(kind, name = 'Delete', selectFallback = false) {
        const observed = listPresets(session, kind), catalog = observed.presets.map(({ name, revision }) => ({ name, revision }));
        const remaining = catalog.filter(row => row.name !== name);
        const fallback = selectFallback ? (kind === 'chat-completion' ? Object.keys(Object.fromEntries(remaining.map(row => [row.name, true])))[0] : remaining[0]?.name) : undefined;
        const revisions = fallback && kind !== 'chat-completion' ? (kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind]).map(kind => {
            const paired = listPresets(session, kind);
            return { kind, revision: paired.presets.find(row => row.name === fallback)?.revision ?? null, activeRevision: paired.activeRevision };
        }) : [];
        return { kind, name, expectedRevision: catalog.find(row => row.name === name).revision, expectedActiveRevision: observed.activeRevision, catalog, selectFallback, revisions };
    }
    const openaiActivation = prepared => () => activatePreset(session, 'chat-completion', prepared.fallback.name, {
        expectedRevision: prepared.fallback.revision, expectedActiveRevision: prepared.fallback.activeRevision, allowConnectionChanges: false,
    });
    test.each(kinds.flatMap(kind => ['Delete', 'Fallback'].map(name => [kind, name])))('explicit %s deletion of %s preserves active settings bytes', (kind, name) => {
        isolate(kind);
        const before = fs.readFileSync(settingsFile()), nativeSettings = structuredClone(session.settings), args = deletion(kind, name);
        const prepared = prepareSourcePresetManagerDeletion(session, args);
        expect(prepared.fallback).toBeUndefined();
        expect(prepared.publish()).toEqual({ kind, name, deleted: true });
        expect(fs.existsSync(file(kind, name))).toBe(false);
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(session.settings).toEqual(nativeSettings);
        expect(listPresets(session, kind).presets.map(row => row.name)).toEqual([name === 'Delete' ? 'Fallback' : 'Delete']);
    });
    test.each(kinds)('implicit %s deletion activates the fallback before removing the inspected file', kind => {
        isolate(kind);
        const prepared = prepareSourcePresetManagerDeletion(session, deletion(kind, 'Delete', true));
        expect(prepared.fallback).toMatchObject({ name: 'Fallback' });
        const unlink = fs.unlinkSync;
        jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
            if (String(target) === file(kind, 'Delete')) expect(listPresets(session, kind).activeName).toBe('Fallback');
            return unlink(target);
        });
        prepared.publish(kind === 'chat-completion' ? openaiActivation(prepared) : undefined);
        const after = readSettings(session.directories);
        if (kind === 'chat-completion') expect(after.oai_settings).toMatchObject({ preset_settings_openai: 'Fallback', temp_openai: 0.25 });
        else expect(after.power_user[kind]).toMatchObject({ ...templates[kind], ...(kind === 'context' || kind === 'instruct' ? { preset: 'Fallback' } : {}), name: 'Fallback', retained: true });
        expect(fs.existsSync(file(kind, 'Delete'))).toBe(false);
    });
    test.each(kinds)('implicit %s deletion of the final catalog entry leaves settings unchanged', kind => {
        isolate(kind, ['Delete']);
        const before = fs.readFileSync(settingsFile()), prepared = prepareSourcePresetManagerDeletion(session, deletion(kind, 'Delete', true));
        expect(prepared.fallback).toBeUndefined(); prepared.publish();
        expect(listPresets(session, kind).presets).toEqual([]); expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('OpenAI fallback follows numeric object-key enumeration rather than native sort order', () => {
        isolate('chat-completion', ['Delete', '10', '2', '01', 'Alpha']);
        const args = deletion('chat-completion', 'Delete', true), prepared = prepareSourcePresetManagerDeletion(session, args);
        expect(args.catalog.filter(row => row.name !== 'Delete')[0].name).not.toBe('2');
        expect(prepared.fallback.name).toBe('2'); prepared.publish(openaiActivation(prepared));
        expect(readSettings(session.directories).oai_settings.preset_settings_openai).toBe('2');
    });
    test.each(['catalog-added', 'catalog-missing', 'catalog-file', 'deleted-file', 'active', 'paired-file', 'paired-active', 'binding', 'globals', 'visibility'])('rejects prepared %s drift without native writes', drift => {
        isolate('context'); isolate('instruct', ['Fallback']);
        const settings = readSettings(session.directories);
        settings.power_user.instruct.enabled = true; settings.power_user.instruct.bind_to_context = true;
        writeSettings(session.directories, settings);
        const prepared = prepareSourcePresetManagerDeletion(session, deletion('context', 'Delete', true));
        if (drift === 'catalog-added') fs.writeFileSync(file('context', 'New'), '{}');
        else if (drift === 'catalog-missing') fs.unlinkSync(file('context', 'Fallback'));
        else if (drift === 'catalog-file' || drift === 'deleted-file') fs.writeFileSync(file('context', drift === 'catalog-file' ? 'Fallback' : 'Delete'), '{"story_string":"external"}');
        else if (drift === 'paired-file') fs.writeFileSync(file('instruct', 'Fallback'), '{"input_sequence":"external"}');
        else if (drift === 'visibility') {
            const hidden = JSON.parse(fs.readFileSync(visibility('context'))); hidden.names.push('External hidden template'); fs.writeFileSync(visibility('context'), JSON.stringify(hidden));
        } else {
            const latest = readSettings(session.directories);
            if (drift === 'binding') latest.power_user.instruct.bind_to_context = false;
            else if (drift === 'globals') latest.power_user.trim_sentences = !latest.power_user.trim_sentences;
            else latest.power_user[drift === 'active' ? 'context' : 'instruct'].external = true;
            writeSettings(session.directories, latest);
        }
        const before = fs.readFileSync(settingsFile()), deleted = fs.readFileSync(file('context', 'Delete')), hidden = fs.readFileSync(visibility('context'));
        expect(() => prepared.assertCurrent()).toThrow(expect.objectContaining({ code: 'conflict' }));
        expect(() => prepared.publish()).toThrow(expect.objectContaining({ code: 'conflict' }));
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(fs.readFileSync(file('context', 'Delete'))).toEqual(deleted); expect(fs.readFileSync(visibility('context'))).toEqual(hidden);
    });
    test.each(kinds)('checks %s active revision even without fallback activation', kind => {
        isolate(kind);
        const args = deletion(kind), prepared = prepareSourcePresetManagerDeletion(session, args), settings = readSettings(session.directories);
        if (kind === 'chat-completion') settings.oai_settings.temp_openai = 0.99;
        else settings.power_user[kind].external = true;
        writeSettings(session.directories, settings);
        const before = fs.readFileSync(settingsFile());
        expect(() => prepared.publish()).toThrow(expect.objectContaining({ code: 'conflict' }));
        expect(() => prepareSourcePresetManagerDeletion(session, args)).toThrow(expect.objectContaining({ code: 'conflict' }));
        expect(fs.existsSync(file(kind, 'Delete'))).toBe(true); expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(kinds.flatMap(kind => [false, true].map(override => [kind, override])))('hides %s builtin with user override=%s without revealing shared bytes', (kind, override) => {
        const builtin = listPresets(session, kind).presets.find(row => row.origin === 'builtin');
        if (override) fs.writeFileSync(file(kind, builtin.name), '{"override":true}');
        const before = fs.readFileSync(settingsFile());
        prepareSourcePresetManagerDeletion(session, deletion(kind, builtin.name)).publish();
        expect(listPresets(session, kind).presets.some(row => row.name === builtin.name)).toBe(false);
        expect(() => getPreset(session, kind, builtin.name)).toThrow(expect.objectContaining({ code: 'not_found' }));
        expect(fs.existsSync(file(kind, builtin.name))).toBe(false);
        expect(JSON.parse(fs.readFileSync(visibility(kind))).names).toContain(builtin.name);
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(['settings-before', 'settings-after', 'unlink-before', 'unlink-after'])('reports %s failure as unknown and retains partial effects without replay', phase => {
        isolate('sysprompt');
        const prepared = prepareSourcePresetManagerDeletion(session, deletion('sysprompt', 'Delete', true)), before = fs.readFileSync(settingsFile());
        const rename = fs.renameSync, unlink = fs.unlinkSync;
        let activations = 0, removals = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to) === settingsFile()) {
                activations++;
                if (phase.startsWith('settings')) { if (phase === 'settings-after') rename(from, to); throw Error('Interrupted settings publication'); }
            }
            return rename(from, to);
        });
        jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
            if (String(target) === file('sysprompt', 'Delete')) {
                removals++;
                if (phase === 'unlink-after') unlink(target);
                throw Error('Interrupted file deletion');
            }
            return unlink(target);
        });
        expect(() => prepared.publish()).toThrow(expect.objectContaining({ code: 'unknown', message: expect.stringContaining('do not replay') }));
        const after = fs.readFileSync(settingsFile());
        if (phase === 'settings-before') expect(after).toEqual(before);
        else expect(readSettings(session.directories).power_user.sysprompt).toMatchObject({ name: 'Fallback', enabled: true, content: 'fallback system' });
        expect(fs.existsSync(file('sysprompt', 'Delete'))).toBe(phase !== 'unlink-after');
        expect(() => prepared.publish()).toThrow(expect.objectContaining({ code: 'unknown' }));
        expect(fs.readFileSync(settingsFile())).toEqual(after); expect(activations).toBe(1); expect(removals).toBe(phase.startsWith('settings') ? 0 : 1);
    });
    test('OpenAI activation is required, rechecked and ordered before removal', () => {
        isolate('chat-completion');
        const prepared = prepareSourcePresetManagerDeletion(session, deletion('chat-completion', 'Delete', true));
        expect(() => prepared.publish()).toThrow(expect.objectContaining({ code: 'validation' }));
        const activate = jest.fn(() => { expect(fs.existsSync(file('chat-completion', 'Delete'))).toBe(true); openaiActivation(prepared)(); });
        prepared.publish(activate); expect(activate).toHaveBeenCalledTimes(1);
        expect(fs.existsSync(file('chat-completion', 'Delete'))).toBe(false);
    });
    test('does not invoke supplied OpenAI activation after a final catalog recheck fails', () => {
        isolate('chat-completion');
        const prepared = prepareSourcePresetManagerDeletion(session, deletion('chat-completion', 'Delete', true)), activate = jest.fn();
        fs.writeFileSync(file('chat-completion', 'Fallback'), '{"temperature":0.99}');
        const before = fs.readFileSync(settingsFile());
        expect(() => prepared.publish(activate)).toThrow(expect.objectContaining({ code: 'conflict' }));
        expect(activate).not.toHaveBeenCalled(); expect(fs.existsSync(file('chat-completion', 'Delete'))).toBe(true); expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(['extra', 'kind', 'name', 'reserved', 'revision', 'active', 'catalog-extra', 'catalog-duplicate', 'catalog-order', 'catalog-large', 'catalog-accessor', 'revisions', 'revisions-extra', 'select', 'symbol', 'hidden'])('rejects invalid native deletion %s before any writes', invalid => {
        isolate('chat-completion');
        const args = deletion('chat-completion'), inspectedFiles = [settingsFile(), file('chat-completion', 'Delete'), file('chat-completion', 'Fallback')];
        const before = inspectedFiles.map(target => fs.readFileSync(target)), hidden = fs.readFileSync(visibility('chat-completion'));
        if (invalid === 'extra') args.settings = {};
        else if (invalid === 'kind') args.kind = 'unknown';
        else if (invalid === 'name') args.name = '../Delete';
        else if (invalid === 'reserved') args.name = 'in_use';
        else if (invalid === 'revision') args.expectedRevision = '';
        else if (invalid === 'active') args.expectedActiveRevision = '';
        else if (invalid === 'catalog-extra') args.catalog[0].origin = 'user';
        else if (invalid === 'catalog-duplicate') args.catalog.push({ ...args.catalog[0] });
        else if (invalid === 'catalog-order') args.catalog.reverse();
        else if (invalid === 'catalog-large') args.catalog = Array.from({ length: 129 }, (_, index) => ({ name: `Preset ${index}`, revision: 'revision' }));
        else if (invalid === 'catalog-accessor') Object.defineProperty(args.catalog[0], 'revision', { enumerable: true, get() { throw Error('Accessor must not execute'); } });
        else if (invalid === 'revisions') args.revisions = [{ kind: 'chat-completion', revision: args.expectedRevision, activeRevision: args.expectedActiveRevision }];
        else if (invalid === 'revisions-extra') args.revisions.extra = true;
        else if (invalid === 'select') args.selectFallback = 'true';
        else if (invalid === 'symbol') args[Symbol('extra')] = true;
        else Object.defineProperty(args, 'hidden', { value: true });
        expect(() => prepareSourcePresetManagerDeletion(session, args)).toThrow();
        expect(inspectedFiles.map(target => fs.readFileSync(target))).toEqual(before); expect(fs.readFileSync(visibility('chat-completion'))).toEqual(hidden);
    });
    test.each(['context', 'instruct'])('rejects %s fallback that would implicitly enable bound Instruct mode', kind => {
        isolate('context'); isolate('instruct');
        const settings = readSettings(session.directories); settings.power_user.instruct.bind_to_context = true; settings.power_user.instruct.enabled = false; writeSettings(session.directories, settings);
        fs.writeFileSync(file('instruct', 'Fallback'), JSON.stringify({ ...templates.instruct, bind_to_context: true }));
        const before = fs.readFileSync(settingsFile());
        expect(() => prepareSourcePresetManagerDeletion(session, deletion(kind, 'Delete', true))).toThrow(expect.objectContaining({ code: 'unsupported' }));
        expect(fs.existsSync(file(kind, 'Delete'))).toBe(true); expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(['context', 'instruct'])('activates bound %s fallback and companion without changing companion file bytes', kind => {
        isolate('context'); isolate('instruct');
        const settings = readSettings(session.directories);
        settings.power_user.instruct.bind_to_context = true; settings.power_user.instruct.enabled = true;
        writeSettings(session.directories, settings);
        fs.writeFileSync(file('instruct', 'Fallback'), JSON.stringify({ ...templates.instruct, bind_to_context: true }));
        const pairedKind = kind === 'context' ? 'instruct' : 'context', before = fs.readFileSync(file(pairedKind, 'Fallback'));
        prepareSourcePresetManagerDeletion(session, deletion(kind, 'Delete', true)).publish();
        const after = readSettings(session.directories).power_user;
        expect(after.context).toMatchObject({ preset: 'Fallback', story_string: 'fallback story' });
        expect(after.instruct).toMatchObject({ preset: 'Fallback', input_sequence: 'fallback user', enabled: true });
        expect(fs.readFileSync(file(pairedKind, 'Fallback'))).toEqual(before);
    });
    test('rejects unreadable catalog entries rather than deleting against a partial list', () => {
        isolate('sysprompt');
        const args = deletion('sysprompt'); fs.writeFileSync(file('sysprompt', 'Unreadable'), '{');
        const before = fs.readFileSync(settingsFile());
        expect(() => prepareSourcePresetManagerDeletion(session, args)).toThrow(expect.objectContaining({ code: 'conflict' }));
        expect(fs.existsSync(file('sysprompt', 'Delete'))).toBe(true); expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('rejects full builtin visibility storage during preflight before fallback activation', () => {
        const builtin = listPresets(session, 'chat-completion').presets.find(row => row.origin === 'builtin');
        fs.writeFileSync(visibility('chat-completion'), JSON.stringify({ version: 1, names: Array.from({ length: 512 }, (_, index) => `Hidden ${index}`) }));
        const args = deletion('chat-completion', builtin.name, true), before = fs.readFileSync(settingsFile()), hidden = fs.readFileSync(visibility('chat-completion'));
        expect(() => prepareSourcePresetManagerDeletion(session, args)).toThrow(expect.objectContaining({ code: 'validation' }));
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(fs.readFileSync(visibility('chat-completion'))).toEqual(hidden);
        expect(getPreset(session, 'chat-completion', builtin.name).origin).toBe('builtin');
    });
    test('retains builtin hiding and user override when subsequent unlink fails', () => {
        const kind = 'sysprompt', builtin = listPresets(session, kind).presets.find(row => row.origin === 'builtin');
        fs.writeFileSync(file(kind, builtin.name), '{"content":"private override"}');
        const prepared = prepareSourcePresetManagerDeletion(session, deletion(kind, builtin.name)), before = fs.readFileSync(settingsFile()), unlink = fs.unlinkSync;
        jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
            if (String(target) === file(kind, builtin.name)) throw Error('Interrupted override removal');
            return unlink(target);
        });
        expect(() => prepared.publish()).toThrow(expect.objectContaining({ code: 'unknown' }));
        expect(JSON.parse(fs.readFileSync(visibility(kind))).names).toContain(builtin.name);
        expect(getPreset(session, kind, builtin.name)).toMatchObject({ origin: 'user', preset: { content: 'private override' } });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(['before', 'after'])('retains fallback activation after %s-rename visibility failure', phase => {
        const kind = 'sysprompt', builtin = listPresets(session, kind).presets.find(row => row.origin === 'builtin');
        fs.writeFileSync(file(kind, builtin.name), '{"content":"private override"}');
        const prepared = prepareSourcePresetManagerDeletion(session, deletion(kind, builtin.name, true)), rename = fs.renameSync;
        let publications = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to) === visibility(kind)) {
                publications++;
                if (phase === 'after') rename(from, to);
                throw Error('Interrupted visibility publication');
            }
            return rename(from, to);
        });
        expect(() => prepared.publish()).toThrow(expect.objectContaining({ code: 'unknown' }));
        expect(listPresets(session, kind).activeName).toBe(prepared.fallback.name);
        expect(fs.existsSync(file(kind, builtin.name))).toBe(true);
        expect(fs.existsSync(visibility(kind))).toBe(phase === 'after');
        if (phase === 'after') expect(JSON.parse(fs.readFileSync(visibility(kind))).names).toContain(builtin.name);
        expect(() => prepared.publish()).toThrow(expect.objectContaining({ code: 'unknown' })); expect(publications).toBe(1);
    });
    test.each(['chat-completion', 'sysprompt'])('rejects supplied activation for %s when no OpenAI fallback is required', kind => {
        isolate(kind);
        const prepared = prepareSourcePresetManagerDeletion(session, deletion(kind)), activate = jest.fn(), before = fs.readFileSync(settingsFile());
        expect(() => prepared.publish(activate)).toThrow(expect.objectContaining({ code: 'validation' }));
        expect(activate).not.toHaveBeenCalled(); expect(fs.existsSync(file(kind, 'Delete'))).toBe(true); expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
});

describe('native source PresetManager rename', () => {
    const kinds = ['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'];
    const directory = kind => session.directories[kind === 'chat-completion' ? 'openAI_Settings' : kind];
    const file = (kind, name) => path.join(directory(kind), `${name}.json`);
    const visibility = kind => path.join(directory(kind), '.headless-hidden-presets');
    const templates = {
        'chat-completion': {}, context: { story_string: 'live story', story_string_position: 0 },
        instruct: { input_sequence: 'live user', bind_to_context: false, system_prompt: 'implicit embedded system' },
        sysprompt: { content: 'live system', post_history: 'live tail' }, reasoning: { prefix: '<live>', suffix: '</live>', separator: '|' },
    };
    function isolate(kind, names = ['Old', 'Other']) {
        const builtins = listPresets(session, kind).presets.filter(row => row.origin === 'builtin').map(row => row.name);
        for (const entry of fs.readdirSync(directory(kind))) if (entry.endsWith('.json')) fs.unlinkSync(path.join(directory(kind), entry));
        fs.writeFileSync(visibility(kind), JSON.stringify({ version: 1, names: builtins }));
        for (const name of names) fs.writeFileSync(file(kind, name), JSON.stringify({ stored_only: name, api_key: `old-secret-${name}`, ...templates[kind], name }));
        const settings = readSettings(session.directories);
        settings.power_user = { ...settings.power_user, [kind]: { ...templates[kind], name: 'Old', preset: 'Old', enabled: false, retained: true } };
        if (kind === 'chat-completion') settings.oai_settings.preset_settings_openai = 'Old';
        writeSettings(session.directories, settings);
    }
    function rename(kind, name = 'Old', newName = 'New', preset = kind === 'chat-completion' ? {} : { ...templates[kind], name: newName }) {
        const observed = listPresets(session, kind), catalog = observed.presets.map(({ name, revision }) => ({ name, revision }));
        const revisions = kind === 'chat-completion' ? [] : (kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind]).map(kind => {
            const paired = listPresets(session, kind);
            return { kind, revision: paired.presets.find(row => row.name === newName)?.revision ?? null, activeRevision: paired.activeRevision };
        });
        return { kind, name, newName, expectedRevision: catalog.find(row => row.name === name).revision,
            expectedNewRevision: catalog.find(row => row.name === newName)?.revision ?? null, expectedActiveRevision: observed.activeRevision, catalog, preset, revisions };
    }
    function activateOpenAI(prepared, args) {
        const saved = prepared.saveFile();
        expect(saved).toEqual({ kind: args.kind, name: args.newName, revision: getPreset(session, args.kind, args.newName).revision });
        activatePreset(session, args.kind, args.newName, { expectedRevision: saved.revision, expectedActiveRevision: args.expectedActiveRevision, allowConnectionChanges: false });
        prepared.deleteOriginal();
        return saved;
    }
    test.each(kinds.flatMap(kind => [false, true].map(overwrite => [kind, overwrite])))('renames selected %s with overwrite=%s using live payload before explicit deletion', (kind, overwrite) => {
        isolate(kind, overwrite ? ['Old', 'New', 'Other'] : ['Old', 'Other']);
        const args = rename(kind), prepared = prepareSourcePresetManagerRename(session, args), unlink = fs.unlinkSync;
        const other = fs.readFileSync(file(kind, 'Other'));
        jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
            if (String(target) === file(kind, 'Old')) expect(listPresets(session, kind).activeName).toBe('New');
            return unlink(target);
        });
        const result = kind === 'chat-completion' ? activateOpenAI(prepared, args) : prepared.publishTemplate();
        if (kind !== 'chat-completion') expect(result).toEqual({ kind, name: 'Old', newName: 'New', revision: getPreset(session, kind, 'New').revision, renamed: true });
        expect(JSON.parse(fs.readFileSync(file(kind, 'New')))).toEqual({ ...args.preset, ...(overwrite ? { api_key: 'old-secret-New' } : {}) });
        expect(fs.existsSync(file(kind, 'Old'))).toBe(false); expect(fs.readFileSync(file(kind, 'Other'))).toEqual(other);
        expect(listPresets(session, kind).activeName).toBe('New');
        const settings = readSettings(session.directories);
        if (kind === 'chat-completion') expect(settings.oai_settings.temp_openai).toBe('0.73');
        else expect(settings.power_user[kind]).toMatchObject({ ...templates[kind], name: 'New', retained: true, ...(kind === 'sysprompt' ? { enabled: true } : { enabled: false }) });
        expect(() => kind === 'chat-completion' ? prepared.saveFile() : prepared.publishTemplate()).toThrow(expect.objectContaining({ code: 'unknown' }));
    });
    test('OpenAI saveFile leaves old storage and settings untouched until activation and cleanup', () => {
        isolate('chat-completion');
        const args = rename('chat-completion'), prepared = prepareSourcePresetManagerRename(session, args), before = fs.readFileSync(settingsFile()), old = fs.readFileSync(file(args.kind, 'Old'));
        const saved = prepared.saveFile();
        expect(JSON.parse(fs.readFileSync(file(args.kind, 'New')))).toEqual({});
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(fs.readFileSync(file(args.kind, 'Old'))).toEqual(old);
        expect(saved).toEqual({ kind: args.kind, name: 'New', revision: getPreset(session, args.kind, 'New').revision });
    });
    test.each([false, true])('preserves only inspected target private identities on overwrite=%s', overwrite => {
        isolate('chat-completion');
        const target = { api_key: 'target-secret', prompts: [{ identifier: 'one', content: 'one', vendor: { api_key: 'one-secret', visible: 1 } }, { identifier: 'two', content: 'two', vendor: { api_key: 'two-secret' } }] };
        if (overwrite) fs.writeFileSync(file('chat-completion', 'New'), JSON.stringify(target));
        const payload = { prompts: [{ identifier: 'one', content: 'changed', vendor: { visible: 2 } }, { identifier: 'new', content: 'new', vendor: {} }] };
        prepareSourcePresetManagerRename(session, rename('chat-completion', 'Old', 'New', payload)).saveFile();
        const saved = JSON.parse(fs.readFileSync(file('chat-completion', 'New')));
        expect(saved).toEqual({ ...payload, ...(overwrite ? { api_key: 'target-secret', prompts: [{ ...payload.prompts[0], vendor: { visible: 2, api_key: 'one-secret' } }, payload.prompts[1]] } : {}) });
        expect(JSON.stringify(saved)).not.toContain('old-secret'); expect(JSON.stringify(saved)).not.toContain('two-secret');
    });
    test('keeps implicit Instruct system_prompt without extraction or migration', () => {
        isolate('instruct');
        const before = listPresets(session, 'sysprompt'), settings = readSettings(session.directories);
        prepareSourcePresetManagerRename(session, rename('instruct')).publishTemplate();
        expect(JSON.parse(fs.readFileSync(file('instruct', 'New'))).system_prompt).toBe('implicit embedded system');
        expect(listPresets(session, 'sysprompt')).toEqual(before);
        expect(readSettings(session.directories).power_user.sysprompt).toEqual(settings.power_user.sysprompt);
    });
    test.each(['context', 'instruct'])('selects bound %s new-name companion without rewriting its file or enabling mode', kind => {
        isolate('context', ['Old', 'New']); isolate('instruct', ['Old', 'New']);
        const settings = readSettings(session.directories); settings.power_user.instruct.enabled = true; settings.power_user.instruct.bind_to_context = true; writeSettings(session.directories, settings);
        fs.writeFileSync(file('instruct', 'New'), JSON.stringify({ input_sequence: 'paired user', bind_to_context: true }));
        const pairedKind = kind === 'context' ? 'instruct' : 'context', paired = fs.readFileSync(file(pairedKind, 'New'));
        const args = rename(kind); if (kind === 'instruct') args.preset.bind_to_context = true;
        prepareSourcePresetManagerRename(session, args).publishTemplate();
        const after = readSettings(session.directories).power_user;
        expect(after.context).toMatchObject({ preset: 'New', story_string: 'live story' });
        expect(after.instruct).toMatchObject({ preset: 'New', enabled: true, input_sequence: kind === 'context' ? 'paired user' : 'live user' });
        expect(fs.readFileSync(file(pairedKind, 'New'))).toEqual(paired);
    });
    test.each(['context', 'instruct'])('rejects bound %s selection that would implicitly enable Instruct before writing', kind => {
        isolate('context', ['Old', 'New']); isolate('instruct', ['Old', 'New']);
        const settings = readSettings(session.directories); settings.power_user.instruct.bind_to_context = true; writeSettings(session.directories, settings);
        const args = rename(kind); if (kind === 'instruct') args.preset.bind_to_context = true;
        const before = fs.readFileSync(settingsFile()), target = fs.readFileSync(file(kind, 'New'));
        expect(() => prepareSourcePresetManagerRename(session, args)).toThrow(expect.objectContaining({ code: 'unsupported' }));
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(fs.readFileSync(file(kind, 'New'))).toEqual(target);
    });
    test.each(['catalog-added', 'catalog-missing', 'old-file', 'target-file', 'active', 'paired-file', 'paired-active', 'binding', 'globals', 'visibility', 'selection'])('rejects prepared %s drift before publication', drift => {
        isolate('context', ['Old', 'New', 'Other']); isolate('instruct', ['New']);
        const settings = readSettings(session.directories); settings.power_user.instruct.enabled = true; settings.power_user.instruct.bind_to_context = true; writeSettings(session.directories, settings);
        const args = rename('context'), prepared = prepareSourcePresetManagerRename(session, args);
        if (drift === 'catalog-added') fs.writeFileSync(file('context', 'Added'), '{}');
        else if (drift === 'catalog-missing') fs.unlinkSync(file('context', 'Other'));
        else if (drift === 'old-file' || drift === 'target-file') fs.writeFileSync(file('context', drift === 'old-file' ? 'Old' : 'New'), '{"story_string":"external"}');
        else if (drift === 'paired-file') fs.writeFileSync(file('instruct', 'New'), '{"input_sequence":"external"}');
        else if (drift === 'visibility') { const hidden = JSON.parse(fs.readFileSync(visibility('context'))); hidden.names.push('External'); fs.writeFileSync(visibility('context'), JSON.stringify(hidden)); }
        else {
            const latest = readSettings(session.directories);
            if (drift === 'globals') latest.power_user.trim_sentences = !latest.power_user.trim_sentences;
            else if (drift === 'binding') latest.power_user.instruct.bind_to_context = false;
            else if (drift === 'selection') latest.power_user.context.preset = 'Other';
            else latest.power_user[drift === 'active' ? 'context' : 'instruct'].external = true;
            writeSettings(session.directories, latest);
        }
        const before = [settingsFile(), file('context', 'Old'), file('context', 'New'), visibility('context')].map(target => fs.readFileSync(target));
        expect(() => prepared.assertCurrent()).toThrow(expect.objectContaining({ code: 'conflict' }));
        expect(() => prepared.publishTemplate()).toThrow(expect.objectContaining({ code: 'conflict' }));
        expect([settingsFile(), file('context', 'Old'), file('context', 'New'), visibility('context')].map(target => fs.readFileSync(target))).toEqual(before);
    });
    test.each(['same', 'case', 'accent', 'extra', 'accessor', 'catalog-accessor', 'sparse', 'catalog-order', 'catalog-duplicate', 'catalog-large', 'old-revision', 'new-revision', 'active-revision', 'revisions', 'revision-accessor', 'private', 'nested-accessor', 'non-json', 'reserved', 'hidden', 'symbol'])('rejects malformed or equivalent %s input without writes or accessor execution', invalid => {
        isolate('chat-completion', ['Old', 'New', 'Other']);
        const args = rename('chat-completion'), before = [settingsFile(), file('chat-completion', 'Old'), file('chat-completion', 'New'), visibility('chat-completion')].map(target => fs.readFileSync(target));
        const accessor = { enumerable: true, get() { throw Error('Accessor must not execute'); } };
        if (invalid === 'same') args.newName = 'Old';
        else if (invalid === 'case') args.newName = 'OLD';
        else if (invalid === 'accent') args.newName = 'Óld';
        else if (invalid === 'extra') args.settings = {};
        else if (invalid === 'accessor') Object.defineProperty(args, 'newName', accessor);
        else if (invalid === 'catalog-accessor') Object.defineProperty(args.catalog[0], 'revision', accessor);
        else if (invalid === 'sparse') delete args.catalog[1];
        else if (invalid === 'catalog-order') args.catalog.reverse();
        else if (invalid === 'catalog-duplicate') args.catalog.push({ ...args.catalog[0] });
        else if (invalid === 'catalog-large') args.catalog = Array.from({ length: 129 }, (_, index) => ({ name: `Entry ${index}`, revision: 'revision' }));
        else if (invalid === 'old-revision') args.expectedRevision = 'stale';
        else if (invalid === 'new-revision') args.expectedNewRevision = null;
        else if (invalid === 'active-revision') args.expectedActiveRevision = 'stale';
        else if (invalid === 'revisions') args.revisions.push({ kind: args.kind, revision: args.expectedNewRevision, activeRevision: args.expectedActiveRevision });
        else if (invalid === 'revision-accessor') Object.defineProperty(args.revisions, '0', accessor);
        else if (invalid === 'private') args.preset.api_key = 'injected-secret';
        else if (invalid === 'nested-accessor') Object.defineProperty(args.preset, 'nested', accessor);
        else if (invalid === 'non-json') args.preset.nested = NaN;
        else if (invalid === 'reserved') args.newName = 'in_use';
        else if (invalid === 'hidden') Object.defineProperty(args, 'hidden', { value: true });
        else args[Symbol('extra')] = true;
        expect(() => prepareSourcePresetManagerRename(session, args)).toThrow();
        expect([settingsFile(), file('chat-completion', 'Old'), file('chat-completion', 'New'), visibility('chat-completion')].map(target => fs.readFileSync(target))).toEqual(before);
    });
    test.each(kinds.flatMap(kind => [false, true].map(override => [kind, override])))('hides renamed %s builtin with override=%s without copying its secrets', (kind, override) => {
        const builtin = listPresets(session, kind).presets.find(row => row.origin === 'builtin');
        if (override) fs.writeFileSync(file(kind, builtin.name), JSON.stringify({ ...templates[kind], api_key: 'original-only-secret' }));
        const settings = readSettings(session.directories); settings.power_user = { ...settings.power_user, [kind]: { ...templates[kind], name: builtin.name, preset: builtin.name } };
        if (kind === 'chat-completion') settings.oai_settings.preset_settings_openai = builtin.name;
        writeSettings(session.directories, settings);
        const args = rename(kind, builtin.name), prepared = prepareSourcePresetManagerRename(session, args);
        if (kind === 'chat-completion') activateOpenAI(prepared, args); else prepared.publishTemplate();
        expect(() => getPreset(session, kind, builtin.name)).toThrow(expect.objectContaining({ code: 'not_found' }));
        expect(JSON.parse(fs.readFileSync(visibility(kind))).names).toContain(builtin.name);
        expect(fs.existsSync(file(kind, builtin.name))).toBe(false); expect(JSON.parse(fs.readFileSync(file(kind, 'New')))).toEqual(args.preset);
    });
    test('preflights full builtin visibility capacity before saving the new file', () => {
        const kind = 'chat-completion', builtin = listPresets(session, kind).presets.find(row => row.origin === 'builtin');
        fs.writeFileSync(visibility(kind), JSON.stringify({ version: 1, names: Array.from({ length: 512 }, (_, index) => `Hidden ${index}`) }));
        const settings = readSettings(session.directories); settings.oai_settings.preset_settings_openai = builtin.name; writeSettings(session.directories, settings);
        const args = rename(kind, builtin.name), before = fs.readFileSync(settingsFile());
        expect(() => prepareSourcePresetManagerRename(session, args)).toThrow(expect.objectContaining({ code: 'validation' }));
        expect(fs.existsSync(file(kind, 'New'))).toBe(false); expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(['chat-completion', 'reasoning'])('renames a full 128-row %s catalog through a temporary 129th file', kind => {
        isolate(kind, ['Old', ...Array.from({ length: 127 }, (_, index) => `Entry ${index}`)]);
        const args = rename(kind), prepared = prepareSourcePresetManagerRename(session, args);
        if (kind === 'chat-completion') {
            const saved = prepared.saveFile(); expect(listPresets(session, kind).presets).toHaveLength(129);
            activatePreset(session, kind, 'New', { expectedRevision: saved.revision, expectedActiveRevision: args.expectedActiveRevision, allowConnectionChanges: false }); prepared.deleteOriginal();
        } else prepared.publishTemplate();
        expect(listPresets(session, kind).presets.map(row => row.name)).toEqual([...args.catalog.map(row => row.name).filter(name => name !== 'Old'), 'New'].sort((a, b) => a.localeCompare(b)));
    });
    test.each([false, true])('OpenAI cleanup admits callback-edited old revision only when explicitly supplied=%s', admitted => {
        isolate('chat-completion');
        const args = rename('chat-completion'), prepared = prepareSourcePresetManagerRename(session, args), saved = prepared.saveFile();
        fs.writeFileSync(file(args.kind, 'Old'), '{"callback":"saved"}');
        const changed = getPreset(session, args.kind, 'Old').revision;
        activatePreset(session, args.kind, 'New', { expectedRevision: saved.revision, expectedActiveRevision: args.expectedActiveRevision, allowConnectionChanges: false });
        if (admitted) { expect(prepared.deleteOriginal(changed)).toBeUndefined(); expect(fs.existsSync(file(args.kind, 'Old'))).toBe(false); }
        else { expect(() => prepared.deleteOriginal()).toThrow(expect.objectContaining({ code: 'unknown' })); expect(JSON.parse(fs.readFileSync(file(args.kind, 'Old')))).toEqual({ callback: 'saved' }); }
        expect(() => prepared.deleteOriginal(changed)).toThrow(expect.objectContaining({ code: 'unknown' }));
    });
    test('OpenAI cleanup retains callback visibility drift and original storage after activation', () => {
        isolate('chat-completion');
        const args = rename('chat-completion'), prepared = prepareSourcePresetManagerRename(session, args), saved = prepared.saveFile();
        const hidden = JSON.parse(fs.readFileSync(visibility(args.kind))); hidden.names.push('Callback hidden'); fs.writeFileSync(visibility(args.kind), JSON.stringify(hidden));
        activatePreset(session, args.kind, 'New', { expectedRevision: saved.revision, expectedActiveRevision: args.expectedActiveRevision, allowConnectionChanges: false });
        expect(() => prepared.deleteOriginal()).toThrow(expect.objectContaining({ code: 'unknown' }));
        expect(listPresets(session, args.kind).activeName).toBe('New'); expect(fs.existsSync(file(args.kind, 'Old'))).toBe(true);
        expect(JSON.parse(fs.readFileSync(visibility(args.kind)))).toEqual(hidden);
    });
    test.each(['file-before', 'file-after', 'settings-before', 'settings-after', 'unlink-before', 'unlink-after'])('retains source-ordered effects after %s failure and refuses replay', phase => {
        isolate('sysprompt');
        const args = rename('sysprompt'), prepared = prepareSourcePresetManagerRename(session, args), renameFile = fs.renameSync, unlink = fs.unlinkSync, effects = [];
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            const effect = String(to) === file(args.kind, 'New') ? 'file' : String(to) === settingsFile() ? 'settings' : undefined;
            if (effect) effects.push(effect);
            if (phase.startsWith(`${effect}-`)) { if (phase.endsWith('after')) renameFile(from, to); throw Error('Interrupted publication'); }
            return renameFile(from, to);
        });
        jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
            if (String(target) === file(args.kind, 'Old')) { effects.push('unlink'); if (phase.startsWith('unlink-')) { if (phase.endsWith('after')) unlink(target); throw Error('Interrupted removal'); } }
            return unlink(target);
        });
        expect(() => prepared.publishTemplate()).toThrow(expect.objectContaining({ code: 'unknown', message: expect.stringContaining('do not replay') }));
        expect(fs.existsSync(file(args.kind, 'New'))).toBe(phase !== 'file-before');
        expect(listPresets(session, args.kind).activeName).toBe(phase.startsWith('file-') || phase === 'settings-before' ? 'Old' : 'New');
        expect(fs.existsSync(file(args.kind, 'Old'))).toBe(phase !== 'unlink-after');
        const observedEffects = [...effects]; expect(() => prepared.publishTemplate()).toThrow(expect.objectContaining({ code: 'unknown' })); expect(effects).toEqual(observedEffects);
    });
    function useNativeSamplingFixtures(names = []) {
        const numericFields = ['temperature', 'frequency_penalty', 'presence_penalty', 'top_p', 'top_k', 'min_p', 'openai_max_context', 'openai_max_tokens',
            'temp_openai', 'freq_pen_openai', 'pres_pen_openai', 'repetition_penalty', 'repetition_penalty_openai', 'top_p_openai', 'min_p_openai', 'top_k_openai', 'top_a', 'top_a_openai', 'n', 'seed'];
        const settings = readSettings(session.directories);
        for (const field of numericFields) if (Object.hasOwn(settings.oai_settings, field)) settings.oai_settings[field] = Number(settings.oai_settings[field]);
        writeSettings(session.directories, settings);
        for (const name of names) {
            const preset = rawPreset(name);
            for (const field of numericFields) if (Object.hasOwn(preset, field)) preset[field] = Number(preset[field]);
            fs.writeFileSync(presetFile(name), JSON.stringify(preset));
        }
    }
    test.each(['delete', 'rename'].flatMap(operation => ['legacy strings', 'explicit null'].map(form => [operation, form])))('Helper %s still selects its own fallback rather than the source manager destination with %s', async (operation, form) => {
        fs.writeFileSync(visibility('chat-completion'), JSON.stringify({ version: 1, names: listPresets(session, 'chat-completion').presets.filter(row => row.origin === 'builtin').map(row => row.name) }));
        if (form === 'explicit null') {
            const fallback = rawPreset('Brown');
            for (const key of ['temperature', 'frequency_penalty', 'presence_penalty', 'top_p', 'top_k', 'min_p', 'openai_max_context', 'openai_max_tokens']) fallback[key] = null;
            fs.writeFileSync(presetFile('Brown'), JSON.stringify(fallback));
        }
        const before = rawPreset('Brown');
        if (operation === 'delete') await expect(nativeApi.deletePreset('Blue')).resolves.toBe(true);
        else await expect(nativeApi.renamePreset('Blue', 'Helper copy')).resolves.toBe(true);
        expect(readSettings(session.directories).oai_settings.preset_settings_openai).toBe('Brown');
        expect(fs.existsSync(presetFile('Blue'))).toBe(false); expect(rawPreset('Brown')).toEqual(before);
        if (operation === 'rename') expect(rawPreset('Helper copy')).toMatchObject({ api_key: 'api-secret-Blue', temperature: 0.45 });
    });
    test.each([false, true])('managed OpenAI overwrite=%s saves before BEFORE and activates live callback edits before cleanup', async overwrite => {
        isolate('chat-completion', overwrite ? ['Old', 'New', 'Other'] : ['Old', 'Other']);
        useNativeSamplingFixtures();
        const args = rename('chat-completion'), effects = [], oldRevision = args.expectedRevision;
        let admittedRevision, order = args.catalog.map(row => row.name);
        const host = {
            session: () => session, selection: () => selection, assertActive() {}, diagnostic() {}, applyMacroLike: value => value,
            async flushSettings() { effects.push('flush'); },
            publishNativeEffect(publish) { effects.push('save'); publish(); },
            updatePresetCatalogOrder(update) { order = update(order); },
            async emit(event, [payload]) {
                effects.push(event);
                expect(event).toBe('oai_preset_changed_before');
                expect(JSON.parse(fs.readFileSync(file(args.kind, 'New')))).toEqual(overwrite ? { api_key: 'old-secret-New' } : {});
                expect(fs.existsSync(file(args.kind, 'Old'))).toBe(true);
                expect(readSettings(session.directories).oai_settings.preset_settings_openai).toBe('Old');
                expect(payload).toMatchObject({ presetName: 'New', presetNameBefore: 'Old', settings: { temp_openai: 0.73 } });
                expect(payload.preset.stored_only).toBeUndefined();
                payload.preset.temperature = 0.81;
                await payload.savePreset('Old', { temp_openai: 0.62 }, false);
                admittedRevision = getPreset(session, args.kind, 'Old').revision;
                expect(admittedRevision).not.toBe(oldRevision);
            },
            async selectPreset(name, activate) {
                effects.push('activate'); expect(name).toBe('New');
                expect(getPreset(session, args.kind, 'Old').revision).toBe(admittedRevision);
                activate();
                expect(fs.existsSync(file(args.kind, 'Old'))).toBe(false);
                expect(readSettings(session.directories).oai_settings).toMatchObject({ preset_settings_openai: 'New', temp_openai: 0.81, api_key: 'api-secret-active' });
            },
        };
        await expect(renameNativeHelperSourcePreset(host, args)).resolves.toBe(true);
        expect(effects).toEqual(['flush', 'save', 'oai_preset_changed_before', 'flush', 'activate']);
        expect(order).toEqual(overwrite ? args.catalog.map(row => row.name).filter(name => name !== 'Old') : [...args.catalog.map(row => row.name).filter(name => name !== 'Old'), 'New']);
        expect(JSON.parse(fs.readFileSync(file(args.kind, 'New')))).toEqual(overwrite ? { api_key: 'old-secret-New' } : {});
    });
    test.each(['before-listener', 'selection-before', 'selection-after'])('managed OpenAI %s failure retains saved files and reports unknown without replay', failure => {
        isolate('chat-completion');
        useNativeSamplingFixtures();
        const args = rename('chat-completion'), before = fs.readFileSync(settingsFile()), effects = [];
        const host = {
            session: () => session, selection: () => selection, assertActive() {}, diagnostic() {}, applyMacroLike: value => value,
            publishNativeEffect(publish) { effects.push('save'); publish(); },
            async emit() { effects.push('before'); if (failure === 'before-listener') throw Error('Interrupted BEFORE'); },
            async selectPreset(_name, activate) { effects.push('activate'); if (failure === 'selection-after') activate(); throw Error('Interrupted selection'); },
        };
        return expect(renameNativeHelperSourcePreset(host, args)).rejects.toMatchObject({ code: 'unknown', message: expect.stringContaining('do not replay') }).then(() => {
            expect(JSON.parse(fs.readFileSync(file(args.kind, 'New')))).toEqual({});
            expect(fs.existsSync(file(args.kind, 'Old'))).toBe(failure !== 'selection-after');
            if (failure === 'selection-after') expect(readSettings(session.directories).oai_settings.preset_settings_openai).toBe('New');
            else expect(fs.readFileSync(settingsFile())).toEqual(before);
            expect(effects).toEqual(failure === 'before-listener' ? ['save', 'before'] : ['save', 'before', 'activate']);
        });
    });
    test.each(['before', 'after'])('retains selected replacement and builtin override after %s visibility publication failure', phase => {
        const kind = 'sysprompt', builtin = listPresets(session, kind).presets.find(row => row.origin === 'builtin');
        fs.writeFileSync(file(kind, builtin.name), JSON.stringify({ content: 'old override' }));
        const settings = readSettings(session.directories); settings.power_user = { sysprompt: { name: builtin.name, content: 'live system' } }; writeSettings(session.directories, settings);
        const prepared = prepareSourcePresetManagerRename(session, rename(kind, builtin.name)), renameFile = fs.renameSync;
        let attempts = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to) === visibility(kind)) { attempts++; if (phase === 'after') renameFile(from, to); throw Error('Interrupted visibility'); }
            return renameFile(from, to);
        });
        expect(() => prepared.publishTemplate()).toThrow(expect.objectContaining({ code: 'unknown' }));
        expect(listPresets(session, kind).activeName).toBe('New'); expect(fs.existsSync(file(kind, builtin.name))).toBe(true);
        expect(JSON.parse(fs.readFileSync(file(kind, 'New')))).toEqual({ ...templates[kind], name: 'New' });
        expect(fs.existsSync(visibility(kind))).toBe(phase === 'after');
        expect(() => prepared.publishTemplate()).toThrow(expect.objectContaining({ code: 'unknown' })); expect(attempts).toBe(1);
    });
    test.each(['oversize', 'deep', 'cyclic', 'sparse', 'symbol', 'non-enumerable'])('rejects %s native public serializer payload before creating a file', malformed => {
        isolate('chat-completion');
        const args = rename('chat-completion'), before = fs.readFileSync(settingsFile());
        if (malformed === 'oversize') args.preset.value = 'x'.repeat(1_048_577);
        else if (malformed === 'deep') { let nested = args.preset; for (let depth = 0; depth < 65; depth++) nested = nested.next = {}; }
        else if (malformed === 'cyclic') args.preset.self = args.preset;
        else if (malformed === 'sparse') args.preset.values = Array(2);
        else if (malformed === 'symbol') args.preset[Symbol('extra')] = true;
        else Object.defineProperty(args.preset, 'hidden', { value: true });
        expect(() => prepareSourcePresetManagerRename(session, args)).toThrow();
        expect(fs.existsSync(file(args.kind, 'New'))).toBe(false); expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(['missing', 'extra', 'duplicate', 'wrong-target', 'paired-stale', 'active-stale', 'accessor', 'sparse'])('rejects %s advanced revision admission before native publication', invalid => {
        isolate('context'); isolate('instruct', ['New']);
        const args = rename('context'), before = fs.readFileSync(settingsFile());
        if (invalid === 'missing') args.revisions.pop();
        else if (invalid === 'extra') args.revisions[0].extra = true;
        else if (invalid === 'duplicate') args.revisions[1] = { ...args.revisions[0] };
        else if (invalid === 'wrong-target') args.revisions[0].revision = args.expectedRevision;
        else if (invalid === 'paired-stale') args.revisions[1].revision = 'stale';
        else if (invalid === 'active-stale') args.revisions[1].activeRevision = 'stale';
        else if (invalid === 'accessor') Object.defineProperty(args.revisions[0], 'kind', { enumerable: true, get() { throw Error('Accessor must not execute'); } });
        else delete args.revisions[0];
        expect(() => prepareSourcePresetManagerRename(session, args)).toThrow();
        expect(fs.existsSync(file('context', 'New'))).toBe(false); expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(['appeared', 'disappeared'])('rejects %s destination after the last OpenAI owner guard without writes', drift => {
        isolate('chat-completion', drift === 'appeared' ? ['Old', 'Other'] : ['Old', 'New', 'Other']);
        const args = rename('chat-completion'), prepared = prepareSourcePresetManagerRename(session, args), before = fs.readFileSync(settingsFile()), old = fs.readFileSync(file(args.kind, 'Old'));
        expect(() => prepared.saveFile(() => {
            if (drift === 'appeared') fs.writeFileSync(file(args.kind, 'New'), '{"external":true}');
            else fs.unlinkSync(file(args.kind, 'New'));
        })).toThrow(expect.objectContaining({ code: 'conflict' }));
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(fs.readFileSync(file(args.kind, 'Old'))).toEqual(old);
        if (drift === 'appeared') expect(JSON.parse(fs.readFileSync(file(args.kind, 'New')))).toEqual({ external: true });
        else expect(fs.existsSync(file(args.kind, 'New'))).toBe(false);
    });
    test('accepts cross-realm public JSON and rejects bounded revision metadata without writing', () => {
        isolate('chat-completion');
        const args = rename('chat-completion'), crossRealm = runInNewContext(`(${JSON.stringify(args)})`);
        prepareSourcePresetManagerRename(session, crossRealm).assertCurrent();
        args.expectedRevision = 'r'.repeat(1_048_577);
        expect(() => prepareSourcePresetManagerRename(session, args)).toThrow(expect.objectContaining({ status: 413, code: 'validation' }));
        expect(fs.existsSync(file(args.kind, 'New'))).toBe(false);
    });
    test('rejects accessor symbols without evaluating them in native public JSON', () => {
        isolate('chat-completion');
        const args = rename('chat-completion');
        Object.defineProperty(args.preset, Symbol.toStringTag, { enumerable: true, get() { throw Error('Accessor must not execute'); } });
        expect(() => prepareSourcePresetManagerRename(session, args)).toThrow(expect.objectContaining({ code: 'validation' }));
        expect(fs.existsSync(file(args.kind, 'New'))).toBe(false);
    });
    test.each(['wrong-openai-method', 'wrong-template-method', 'unsaved-cleanup', 'unselected-cleanup'])('rejects %s lifecycle misuse without deleting original data', misuse => {
        const kind = misuse === 'wrong-template-method' ? 'sysprompt' : 'chat-completion';
        isolate(kind);
        const args = rename(kind), prepared = prepareSourcePresetManagerRename(session, args), before = fs.readFileSync(settingsFile()), old = fs.readFileSync(file(kind, 'Old'));
        if (misuse === 'wrong-openai-method') expect(() => prepared.publishTemplate()).toThrow(expect.objectContaining({ code: 'validation' }));
        else if (misuse === 'wrong-template-method') expect(() => prepared.saveFile()).toThrow(expect.objectContaining({ code: 'validation' }));
        else {
            if (misuse === 'unselected-cleanup') prepared.saveFile();
            expect(() => prepared.deleteOriginal()).toThrow(expect.objectContaining({ code: 'unknown' }));
        }
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(fs.readFileSync(file(kind, 'Old'))).toEqual(old);
    });
});

describe('source PresetManager skipUpdate public file saves', () => {
    const sourceFile = (kind, name) => path.join(session.directories[kind === 'chat-completion' ? 'openAI_Settings' : kind], `${name}.json`);
    const publicPreset = preset => JSON.parse(JSON.stringify(preset, (key, value) => /^(?:api[_-]?key|.*[_-]api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|token|key|.*password|secret|.*[_-]secret|custom_include_headers|custom_include_body|custom_exclude_body|custom_url|reverse_proxy|apiurl|api_server|server_urls|streaming_url|azure_base_url|azure_deployment_name|vertexai_region|vertexai_express_project_id|workers_ai_account_id|proxy_preset|proxies|proxy|headers|url)$/i.test(key) ? undefined : value));
    const saveArgs = (name = 'Blue', kind = 'chat-completion', preset) => {
        const catalog = listPresets(session, kind), row = catalog.presets.find(item => item.name === name);
        return { kind, name, expectedRevision: row?.revision ?? null, expectedActiveRevision: catalog.activeRevision,
            preset: preset ?? (row ? publicPreset(getPreset(session, kind, name).preset) : {}) };
    };
    test.each(['Blue', 'Brown'])('saves supplied public fields for %s without changing active settings or other files', async name => {
        const before = bytes(), realm = sourceRealm(), observed = snapshot(name).preset, args = saveArgs(name), settings = structuredClone(session.settings), selected = { ...selection };
        args.preset.temperature = '0.99';
        args.preset.prompts[0].content = 'Saved source main';
        args.preset.extensions.tavern_helper.variables.saved = 2;
        args.preset.extensions.private_vendor.public_value = 'changed';
        delete args.preset.native_only;
        await expect(realm.adapter.saveSourcePreset(args)).resolves.toBeUndefined();
        const expected = originalPreset(name);
        expected.temperature = '0.99'; expected.prompts[0].content = 'Saved source main';
        expected.extensions.tavern_helper.variables.saved = 2; expected.extensions.private_vendor.public_value = 'changed'; delete expected.native_only;
        expect(rawPreset(name)).toEqual(expected);
        expect(fs.readFileSync(settingsFile())).toEqual(before[0]);
        expect(fs.readFileSync(presetFile(name === 'Blue' ? 'Brown' : 'Blue'))).toEqual(before[name === 'Blue' ? 2 : 1]);
        expect(session.settings).toEqual(settings); expect(selection).toEqual(selected);
        expect(observed.temperature).toBe('0.45'); expect(observed.prompts[0].content).toBe(`Main ${name}`);
        expect(realm.calls).toEqual([{ operation: 'presets.source.save', args }]);
        await expect(realm.adapter.saveSourcePreset(args)).rejects.toThrow('new approval');
        const receipt = await service.dispatch('presets.source.save', args, 'adapter-1');
        expect(receipt.result).toEqual({ kind: 'chat-completion', name, revision: snapshot(name).revision, requiresReview: true, fresh: false });
        expect(JSON.stringify(receipt)).not.toContain('secret');
    });
    test.each(['Created', 'Blue'])('saves cross-realm JSON for %s without changing active settings', async name => {
        const preset = runInNewContext('({ temperature: 0.37, nested: { values: [null, true, "text", 2] } })');
        const before = fs.readFileSync(settingsFile()), args = saveArgs(name, 'chat-completion', preset);
        const receipt = saveSourcePresetManagerFile(session, args.kind, args.name, args.expectedRevision, args.expectedActiveRevision, preset);
        expect(receipt).toMatchObject({ kind: 'chat-completion', name, revision: expect.any(String) });
        expect(rawPreset(name)).toEqual({ ...preset, ...(name === 'Blue' ? { api_key: originalPreset(name).api_key, reverse_proxy: originalPreset(name).reverse_proxy, proxy_password: originalPreset(name).proxy_password } : {}) });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(['file', 'active', 'private-file'])('rejects stale %s revisions without overwriting newer storage', async target => {
        const args = saveArgs(); args.preset.temperature = 0.12;
        if (target === 'active') { const settings = readSettings(session.directories); settings.oai_settings.temp_openai = 0.99; writeSettings(session.directories, settings); }
        else fs.writeFileSync(presetFile('Blue'), JSON.stringify({ ...originalPreset('Blue'), [target === 'file' ? 'temperature' : 'api_key']: target === 'file' ? 0.9 : 'rotated-secret' }));
        const before = bytes(), receipt = await service.dispatch('presets.source.save', args, `stale-${target}`);
        expect(receipt.error).toMatchObject({ code: 'conflict' }); expect(bytes()).toEqual(before);
        expect((await service.dispatch('presets.source.save', saveArgs(), 'stale-new-id')).error).toMatchObject({ code: 'conflict' });
    });
    test('rejects malformed payloads locally before dispatch', async () => {
        const realm = sourceRealm(), args = saveArgs();
        await expect(realm.adapter.saveSourcePreset({ ...args, name: 'in_use' })).rejects.toThrow();
        await expect(realm.adapter.saveSourcePreset({ ...args, expectedActiveRevision: '' })).rejects.toThrow();
        await expect(realm.adapter.saveSourcePreset({ ...args, settings: {} })).rejects.toThrow();
        expect(realm.calls).toEqual([]);
    });
    test('requires data authority for public file publication', async () => {
        const before = bytes(), args = saveArgs();
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        const old = readBrowserExecutionGrant(session);
        const grant = saveBrowserExecutionGrant(session, { expectedRevision: old.revision, confirmExecution: true, capabilities: ['dom'], plan: old.plan });
        owner = admitBrowserExecution(session, { admissionId: crypto.randomUUID(), expectedGrantRevision: grant.revision, plan: grant.plan }).owner;
        identity = { ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision };
        service = newService();
        expect((await service.dispatch('presets.source.save', args, 'no-data-source')).error).toMatchObject({ code: 'confirmation_required' });
        expect(bytes()).toEqual(before);
    });
    test.each(['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'].flatMap(kind => ['new', 'overwrite'].map(mode => [kind, mode])))('saves %s %s source JSON while preserving selection and active settings', async (kind, mode) => {
        const name = mode === 'new' ? 'Created' : 'Source';
        const original = { name, prefix: '<think>', suffix: '</think>', separator: '\n', system_prompt: '', extensions: { private: { api_key: 'file-only-secret', visible: 1 } }, native_legacy: 'removed' };
        if (mode === 'overwrite') fs.writeFileSync(sourceFile(kind, name), JSON.stringify(original));
        const settings = readSettings(session.directories);
        settings.power_user = { [kind]: { name, preset: name, enabled: false, prefix: 'active prefix', extensions: { api_key: 'active-only-secret' } } };
        if (kind === 'chat-completion') settings.oai_settings.preset_settings_openai = name;
        writeSettings(session.directories, settings);
        const before = fs.readFileSync(settingsFile()), selected = { ...selection }, nativeSettings = structuredClone(session.settings);
        const preset = { name, prefix: 'new prefix', suffix: 'new suffix', separator: '|', system_prompt: '', extensions: { private: { visible: 2 } }, source_only: { saved: true } };
        const args = saveArgs(name, kind, preset), realm = sourceRealm();
        await expect(realm.adapter.saveSourcePreset(args)).resolves.toBeUndefined();
        const saved = JSON.parse(fs.readFileSync(sourceFile(kind, name), 'utf8'));
        expect(saved).toEqual({ ...preset, extensions: { private: { visible: 2, ...(mode === 'overwrite' ? { api_key: 'file-only-secret' } : {}) } } });
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(selection).toEqual(selected); expect(session.settings).toEqual(nativeSettings);
        expect(JSON.stringify(saved)).not.toContain('active-only-secret');
    });
    test('accepts the source OpenAI empty serializer without inheriting active or other-file secrets', async () => {
        const before = bytes(), args = saveArgs('Empty', 'chat-completion', {});
        const receipt = await service.dispatch('presets.source.save', args, 'empty-source');
        expect(receipt.result).toEqual({ kind: 'chat-completion', name: 'Empty', revision: getPreset(session, 'chat-completion', 'Empty').revision, requiresReview: true, fresh: true });
        expect(rawPreset('Empty')).toEqual({}); expect(bytes()).toEqual(before);
    });
    test.each(['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'])('creates a private override of shared %s source bytes', async kind => {
        const row = listPresets(session, kind).presets.find(item => item.origin === 'builtin');
        expect(row).toBeDefined();
        const original = getPreset(session, kind, row.name), args = saveArgs(row.name, kind);
        // Truthy embedded instruction system prompts require a separate confirmation, not implicit extraction.
        if (kind === 'instruct') delete args.preset.system_prompt;
        args.preset.source_file_save = { retained: true };
        const before = fs.readFileSync(settingsFile()), result = await service.dispatch('presets.source.save', args, `shared-${kind}`);
        expect(result.error).toBeUndefined();
        expect(getPreset(session, kind, row.name)).toMatchObject({ origin: 'user', preset: { source_file_save: { retained: true } } });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
        fs.unlinkSync(sourceFile(kind, row.name));
        expect(getPreset(session, kind, row.name).revision).toBe(original.revision);
    });
    test.each(['missing-file', 'new-file-appeared'])('does not turn %s revision drift into an opportunistic overwrite', async action => {
        const args = action === 'missing-file' ? saveArgs() : saveArgs('Created');
        if (action === 'missing-file') fs.unlinkSync(presetFile('Blue'));
        else fs.writeFileSync(presetFile('Created'), JSON.stringify({ external: true }));
        const target = presetFile(args.name), before = fs.existsSync(target) ? fs.readFileSync(target) : null;
        expect((await service.dispatch('presets.source.save', args, action)).error).toMatchObject({ code: 'conflict' });
        expect(fs.existsSync(target) ? fs.readFileSync(target) : null).toEqual(before);
    });
    test('checks null creation revision after the final browser owner guard', async () => {
        const args = saveArgs('Created'), external = JSON.stringify({ external: true });
        let checks = 0;
        service = newService({ assertActive() { if (++checks === 2) fs.writeFileSync(presetFile('Created'), external); } });
        expect((await service.dispatch('presets.source.save', args, 'creation-race')).error).toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(presetFile('Created'), 'utf8')).toBe(external);
    });
    test('retains private leaves by prompt identity across reorder, removes whole identities and gives new prompts no secrets', async () => {
        const original = originalPreset('Blue');
        original.prompts[0].vendor = { api_key: 'main-only-secret', visible: 1 };
        original.prompts[1].vendor = { api_key: 'custom-only-secret', visible: 2 };
        original.prompts[2].vendor = { api_key: 'unused-only-secret' };
        original.extensions.vendor.nested.reverse_proxy = 'https://private-extension.invalid';
        fs.writeFileSync(presetFile('Blue'), JSON.stringify(original));
        const args = saveArgs();
        args.preset.prompts = [args.preset.prompts[1], args.preset.prompts[0], { identifier: 'new', content: 'new content' }];
        args.preset.prompts[0].vendor.visible = 3;
        expect((await service.dispatch('presets.source.save', args, 'identity-save')).error).toBeUndefined();
        expect(rawPreset('Blue').prompts).toEqual([{ ...original.prompts[1], vendor: { api_key: 'custom-only-secret', visible: 3 } }, original.prompts[0], { identifier: 'new', content: 'new content' }]);
        expect(rawPreset('Blue').extensions.vendor.nested.reverse_proxy).toBe('https://private-extension.invalid');
        expect(JSON.stringify(rawPreset('Blue'))).not.toContain('unused-only-secret');
    });
    test('refuses ambiguous private prompt identities without writing', async () => {
        const original = originalPreset('Blue'); original.prompts[0].api_key = 'prompt-only-secret';
        fs.writeFileSync(presetFile('Blue'), JSON.stringify(original));
        const args = saveArgs(); args.preset.prompts[1].identifier = 'main';
        const before = bytes();
        expect((await service.dispatch('presets.source.save', args, 'ambiguous-identity')).error).toMatchObject({ code: 'unsupported' }); expect(bytes()).toEqual(before);
    });
    test.each([
        ['credentials', { extensions: { demo: { api_key: 'secret' } } }],
        ['empty private field', { api_key: '' }], ['connection', { reverse_proxy: 'https://example.invalid' }],
        ['nested connection', { extensions: { demo: { headers: {} } } }],
        ['credential URL', { endpoint: 'https://user:password@example.invalid' }],
        ['prototype', JSON.parse('{"extensions":{"__proto__":{"polluted":true}}}')],
        ['constructor', { extensions: { constructor: {} } }],
        ['bytes', { content: 'x'.repeat(1_048_576) }], ['array slots', { items: Array(200_000).fill(null) }],
        ['depth', Array.from({ length: 66 }).reduce(value => ({ nested: value }), {})],
    ])('rejects %s source JSON before publication', async (_label, preset) => {
        const before = bytes(), args = saveArgs('Created', 'chat-completion', preset);
        expect((await service.dispatch('presets.source.save', args, 'invalid-source')).error).toMatchObject({ code: 'validation' });
        expect(fs.existsSync(presetFile('Created'))).toBe(false); expect(bytes()).toEqual(before); expect({}.polluted).toBeUndefined();
    });
    test.each(['cycle', 'sparse', 'undefined', 'infinity', 'date', 'accessor'])('native file saves reject non-JSON %s before serialization or publication', kind => {
        const args = saveArgs('Created'), preset = {};
        if (kind === 'cycle') preset.self = preset;
        else if (kind === 'sparse') preset.items = Array(200_001);
        else if (kind === 'undefined') preset.field = undefined;
        else if (kind === 'infinity') preset.field = Infinity;
        else if (kind === 'date') preset.field = new Date(0);
        else Object.defineProperty(preset, 'field', { enumerable: true, get() { throw Error('Accessor must not run'); } });
        const before = bytes();
        expect(() => saveSourcePresetManagerFile(session, args.kind, args.name, args.expectedRevision, args.expectedActiveRevision, preset)).toThrow(/JSON|bounded|accessors/);
        expect(fs.existsSync(presetFile('Created'))).toBe(false); expect(bytes()).toEqual(before);
    });
    test.each(['unconfirmed', ''])('handles embedded instruct system_prompt=%p without implicit extraction', async system_prompt => {
        const before = bytes(), args = saveArgs('Embedded', 'instruct', { name: 'Embedded', system_prompt, input_sequence: 'User:' });
        const result = await service.dispatch('presets.source.save', args, 'embedded-instruct');
        if (system_prompt) { expect(result.error).toMatchObject({ code: 'unsupported' }); expect(fs.existsSync(sourceFile('instruct', 'Embedded'))).toBe(false); }
        else { expect(result.error).toBeUndefined(); expect(JSON.parse(fs.readFileSync(sourceFile('instruct', 'Embedded'), 'utf8')).system_prompt).toBe(''); }
        expect(fs.readdirSync(session.directories.sysprompt)).toEqual([]); expect(bytes()).toEqual(before);
    });
    test.each(['abort', 'selection', 'host'])('rechecks %s before native file publication', async action => {
        const before = bytes(), args = saveArgs(); let checks = 0;
        service = newService({ assertActive() { if (++checks !== 2) return; if (action === 'abort') controller.abort(); else if (action === 'selection') selection = { ...selection, chatId: 'Unapproved' }; else throw Error('Browser realm stopped'); } });
        expect((await service.dispatch('presets.source.save', args, 'guarded-source')).error).toBeDefined(); expect(bytes()).toEqual(before);
    });
    test.each(['before', 'after'])('marks %s-rename filesystem uncertainty unknown and never replays', async phase => {
        const args = saveArgs(), before = bytes(), rename = fs.renameSync; args.preset.temperature = 0.17;
        let publications = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to) !== presetFile('Blue')) return rename(from, to);
            publications++;
            if (phase === 'after') rename(from, to);
            throw Error('Interrupted source file publication');
        });
        const failed = await service.dispatch('presets.source.save', args, 'uncertain-source');
        expect(failed.error).toMatchObject({ code: 'unknown' }); expect(failed.result).toBeUndefined();
        expect(rawPreset('Blue').temperature).toBe(phase === 'after' ? 0.17 : '0.45');
        const targetBytes = fs.readFileSync(presetFile('Blue'));
        expect(await service.dispatch('presets.source.save', args, 'uncertain-source')).toEqual(failed);
        expect((await service.dispatch('presets.source.save', args, 'never-replay-source')).error).toMatchObject({ code: 'conflict' });
        service = newService(); expect(await service.dispatch('presets.source.save', args, 'uncertain-source')).toEqual(failed);
        expect(fs.readFileSync(presetFile('Blue'))).toEqual(targetBytes); expect(fs.readFileSync(settingsFile())).toEqual(before[0]); expect(publications).toBe(1);
    });
    test('does not republish after durable source-save receipt persistence fails', async () => {
        const args = saveArgs('Created'), target = presetFile('Created'), rename = fs.renameSync, before = bytes();
        args.preset = { source_saved: true };
        let publications = 0, receiptFailed = false;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (publications && !receiptFailed && String(to) !== target) { receiptFailed = true; throw Error('Lost durable source save receipt'); }
            rename(from, to);
            if (String(to) === target) publications++;
        });
        await expect(service.dispatch('presets.source.save', args, 'unknown-source')).rejects.toThrow();
        expect(receiptFailed).toBe(true); expect(rawPreset('Created')).toEqual({ source_saved: true });
        const targetBytes = fs.readFileSync(target);
        await expect(service.dispatch('presets.source.save', args, 'unknown-source')).resolves.toMatchObject({ status: 'unknown', dispatchAuthorized: false });
        await expect(service.dispatch('presets.source.save', { ...args, name: 'Another' }, 'unknown-source-new-id')).rejects.toThrow();
        service = newService();
        await expect(service.dispatch('presets.source.save', args, 'unknown-source')).resolves.toMatchObject({ status: 'unknown', dispatchAuthorized: false });
        expect(fs.existsSync(presetFile('Another'))).toBe(false); expect(fs.readFileSync(target)).toEqual(targetBytes);
        expect(bytes()).toEqual(before); expect(publications).toBe(1);
    });
    test.each([
        ['depth', Array.from({ length: 66 }).reduce(value => ({ nested: value }), {})],
        ['nodes', { items: Array.from({ length: 100_001 }, () => ({ value: null })) }],
        ['array slots', { items: Array(200_001) }],
        ['bytes', { content: 'x'.repeat(1_048_576) }],
    ])('enforces the direct native %s budget before creating a file', (_label, preset) => {
        const args = saveArgs('Created'), before = bytes();
        expect(() => saveSourcePresetManagerFile(session, args.kind, args.name, args.expectedRevision, args.expectedActiveRevision, preset)).toThrow(/bounded|1 MiB/);
        expect(fs.existsSync(presetFile('Created'))).toBe(false); expect(bytes()).toEqual(before);
    });
    test('does not retry a lost facade publication response', async () => {
        const args = saveArgs(); let calls = 0;
        const adapter = installBrowserPresets({ addEventListener() {} }, { enabled: true, async request() { calls++; throw Error('Lost source save receipt'); } });
        await expect(adapter.saveSourcePreset(args)).rejects.toThrow('Lost source save receipt');
        await expect(adapter.saveSourcePreset(args)).rejects.toThrow('new approval'); expect(calls).toBe(1);
    });
});

describe('source Instruct embedded system prompt migration', () => {
    const name = 'Embedded native', migratedName = `[Migrated] ${name}`;
    const file = (kind, target = kind === 'sysprompt' ? migratedName : name) => path.join(session.directories[kind], `${target}.json`);
    const embedded = 'Extracted system prompt', originalInstruct = { name, input_sequence: 'Old user', system_prompt: 'Old embedded', retained: true };
    const originalSystem = { name: migratedName, content: 'Old system file', post_history: 'Old file tail', retained: true };
    const setup = ({ save = true, select = true, overwrite = false } = {}) => {
        const settings = readSettings(session.directories);
        settings.power_user = {
            context: { preset: 'Before context', story_string: 'Active story', retained: true },
            instruct: { preset: 'Before instruct', input_sequence: 'Active user', bind_to_context: false, enabled: select, retained: true },
            sysprompt: { name: overwrite ? migratedName : 'Before system', content: 'Unsaved active system', post_history: 'Active tail', enabled: false, retained: true },
        };
        writeSettings(session.directories, settings);
        fs.writeFileSync(file('context'), JSON.stringify({ story_string: 'Bound story', story_string_position: 0 }));
        if (overwrite) {
            fs.writeFileSync(file('instruct'), JSON.stringify(originalInstruct));
            fs.writeFileSync(file('sysprompt'), JSON.stringify(originalSystem));
        }
        const inspect = kind => {
            const catalog = listPresets(session, kind), target = kind === 'sysprompt' ? migratedName : name;
            return { kind, revision: catalog.presets.find(row => row.name === target)?.revision ?? null, activeRevision: catalog.activeRevision };
        };
        const instruct = inspect('instruct'), system = inspect('sysprompt');
        return { kind: 'instruct', name, expectedRevision: instruct.revision, expectedActiveRevision: instruct.activeRevision,
            preset: { name, input_sequence: 'New user', system_prompt: embedded, bind_to_context: true, enabled: !select },
            systemPromptMigration: save ? { save: true, revision: system.revision, activeRevision: system.activeRevision } : { save: false },
            ...(select ? { select: true, revisions: [inspect('context'), instruct] } : {}) };
    };
    const storage = () => [settingsFile(), file('instruct'), file('sysprompt'), file('context')].map(target => fs.existsSync(target) ? fs.readFileSync(target) : null);
    const dispatch = (args, id = 'embedded-migration') => service.dispatch('presets.source.save', args, id);

    test.each([true, false].flatMap(save => [true, false].flatMap(select => [true, false].map(overwrite => [save, select, overwrite]))))('migrates save=%s select=%s overwrite=%s in source order without provider or mode authority', async (save, select, overwrite) => {
        const args = setup({ save, select, overwrite }), before = readSettings(session.directories), systemBefore = storage()[2], rename = fs.renameSync, effects = [];
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            rename(from, to);
            if (String(to) === file('sysprompt')) effects.push('system-file');
            else if (String(to) === file('instruct')) effects.push('instruct-file');
            else if (String(to) === settingsFile()) effects.push(readSettings(session.directories).power_user.instruct.preset === name ? 'instruct-selection' : 'system-selection');
        });
        const receipt = await dispatch(args), after = readSettings(session.directories);
        expect(receipt.error).toBeUndefined();
        expect(receipt.result).toEqual({ kind: 'instruct', name, revision: getPreset(session, 'instruct', name).revision, requiresReview: true, fresh: true });
        const { system_prompt: _embedded, ...expected } = args.preset;
        expect(getPreset(session, 'instruct', name).preset).toEqual(expected);
        expect(args.preset.system_prompt).toBe(embedded);
        expect(after.main_api).toBe(before.main_api); expect(after.oai_settings).toEqual(before.oai_settings);
        expect(after.power_user.instruct.enabled).toBe(before.power_user.instruct.enabled);
        if (select) {
            expect(after.power_user.instruct).toMatchObject({ preset: name, input_sequence: 'New user', enabled: true, retained: true });
            expect(after.power_user.context).toMatchObject({ preset: name, story_string: 'Bound story', retained: true });
        } else {
            expect(after.power_user.instruct).toEqual(before.power_user.instruct);
            expect(after.power_user.context).toEqual(before.power_user.context);
        }
        if (save) {
            expect(getPreset(session, 'sysprompt', migratedName).preset).toEqual({ name: migratedName, content: embedded });
            expect(after.power_user.sysprompt).toEqual({ ...before.power_user.sysprompt, name: migratedName, content: embedded, enabled: true, post_history: '' });
        } else {
            expect(storage()[2]).toEqual(systemBefore); expect(after.power_user.sysprompt).toEqual(before.power_user.sysprompt);
        }
        expect(effects).toEqual([...(save ? ['system-file', 'system-selection'] : []), 'instruct-file', ...(select ? ['instruct-selection'] : [])]);
        const saved = storage();
        expect((await dispatch(args)).result.fresh).toBe(false);
        expect((await dispatch(args, 'retired-migration')).error).toMatchObject({ code: 'conflict' });
        service = newService(); expect((await dispatch(args)).result.fresh).toBe(false); expect(storage()).toEqual(saved);
    });

    test.each(['system-file', 'system-active', 'target-file', 'target-active', 'context-file', 'context-active', 'new-system', 'missing-system', 'new-context', 'missing-context'])('binds %s before any migration publication', async drift => {
        const args = setup({ overwrite: drift !== 'new-system' });
        if (drift === 'system-file' || drift === 'new-system') fs.writeFileSync(file('sysprompt'), JSON.stringify({ content: 'External system' }));
        else if (drift === 'missing-system') fs.unlinkSync(file('sysprompt'));
        else if (drift === 'target-file') fs.writeFileSync(file('instruct'), JSON.stringify({ input_sequence: 'External user' }));
        else if (drift === 'context-file') fs.writeFileSync(file('context'), JSON.stringify({ story_string: 'External story' }));
        else if (drift === 'missing-context') fs.unlinkSync(file('context'));
        else if (drift === 'new-context') args.revisions.find(row => row.kind === 'context').revision = null;
        else { const settings = readSettings(session.directories); settings.power_user[drift === 'system-active' ? 'sysprompt' : drift === 'target-active' ? 'instruct' : 'context'].retained = 'external'; writeSettings(session.directories, settings); }
        const before = storage();
        expect((await dispatch(args)).error).toMatchObject({ code: 'conflict' }); expect(storage()).toEqual(before);
    });

    test.each(['missing-pair', 'duplicate-pair', 'extra-row-field', 'target-mismatch', 'active-mismatch', 'select-only', 'revisions-only', 'false-select', 'extra-envelope', 'empty-row-revision', 'empty-row-active'])('rejects migration selection %s before saving the system prompt', async invalid => {
        const args = setup();
        if (invalid === 'missing-pair') args.revisions.pop();
        else if (invalid === 'duplicate-pair') args.revisions[1] = { ...args.revisions[0] };
        else if (invalid === 'extra-row-field') args.revisions[0].extra = true;
        else if (invalid === 'target-mismatch') args.expectedRevision = 'mismatch';
        else if (invalid === 'active-mismatch') args.expectedActiveRevision = 'mismatch';
        else if (invalid === 'select-only') delete args.revisions;
        else if (invalid === 'revisions-only') delete args.select;
        else if (invalid === 'false-select') args.select = false;
        else if (invalid === 'extra-envelope') args.settings = {};
        else if (invalid === 'empty-row-revision') args.revisions[0].revision = '';
        else args.revisions[0].activeRevision = '';
        const before = storage(); expect((await dispatch(args)).error).toMatchObject({ code: 'validation' }); expect(storage()).toEqual(before);
    });

    test.each([null, {}, { save: 'true' }, { save: false, revision: null }, { save: true }, { save: true, revision: '', activeRevision: 'active' }, { save: true, revision: null, activeRevision: '' }, { save: true, revision: null, activeRevision: 'active', name: 'Injected' }])('rejects malformed explicit migration %p without early writes', async migration => {
        const args = setup(); args.systemPromptMigration = migration;
        const before = storage(); expect((await dispatch(args)).error).toMatchObject({ code: 'validation' }); expect(storage()).toEqual(before);
    });
    test.each(['absent', 'empty', 'false', 'other-kind', 'no-consent'])('rejects migration with %s embedded consent state without writing', async invalid => {
        const args = setup();
        if (invalid === 'absent') delete args.preset.system_prompt;
        else if (invalid === 'empty') args.preset.system_prompt = '';
        else if (invalid === 'false') args.preset.system_prompt = false;
        else if (invalid === 'other-kind') args.kind = 'context';
        else delete args.systemPromptMigration;
        const before = storage(); expect((await dispatch(args)).error).toMatchObject({ code: invalid === 'no-consent' ? 'unsupported' : 'validation' }); expect(storage()).toEqual(before);
    });

    test.each(['private-input', 'credential-url', 'prototype', 'bytes', 'depth', 'nodes', 'migrated-name', 'private-target', 'private-system', 'invalid-bound-context', 'disabled-bound-instruct'])('preflights %s completely before the first system write', async invalid => {
        const args = setup({ overwrite: true });
        if (invalid === 'private-input') args.preset.extensions = { api_key: '' };
        else if (invalid === 'credential-url') args.preset.system_prompt = 'https://user:password@example.invalid';
        else if (invalid === 'prototype') args.preset.extra = JSON.parse('{"__proto__":{"polluted":true}}');
        else if (invalid === 'bytes') args.preset.extra = 'x'.repeat(1_048_576);
        else if (invalid === 'depth') args.preset.extra = Array.from({ length: 66 }).reduce(value => ({ nested: value }), {});
        else if (invalid === 'nodes') args.preset.extra = Array.from({ length: 100_001 }, () => ({ value: null }));
        else if (invalid === 'migrated-name') { args.name = 'x'.repeat(195); args.expectedRevision = null; args.revisions.find(row => row.kind === 'instruct').revision = null; args.revisions.find(row => row.kind === 'context').revision = null; }
        else if (invalid === 'private-target') {
            fs.writeFileSync(file('instruct'), JSON.stringify({ ...originalInstruct, extra: { endpoint: 'https://user:secret@example.invalid' } }));
            args.expectedRevision = getPreset(session, 'instruct', name).revision; args.revisions.find(row => row.kind === 'instruct').revision = args.expectedRevision;
            args.preset.extra = { endpoint: 'https://changed.invalid' };
        } else if (invalid === 'private-system') {
            fs.writeFileSync(file('sysprompt'), JSON.stringify({ name: migratedName, content: 'https://user:secret@example.invalid' }));
            args.systemPromptMigration.revision = getPreset(session, 'sysprompt', migratedName).revision;
        } else if (invalid === 'invalid-bound-context') {
            fs.writeFileSync(file('context'), JSON.stringify({ story_string: 7 })); args.revisions.find(row => row.kind === 'context').revision = getPreset(session, 'context', name).revision;
        } else {
            const settings = readSettings(session.directories); settings.power_user.instruct.enabled = false; writeSettings(session.directories, settings);
            args.expectedActiveRevision = listPresets(session, 'instruct').activeRevision; args.revisions.find(row => row.kind === 'instruct').activeRevision = args.expectedActiveRevision;
        }
        const before = storage(), writes = jest.spyOn(fs, 'renameSync');
        expect((await dispatch(args)).error).toBeDefined(); expect(storage()).toEqual(before);
        expect(writes.mock.calls.filter(([, to]) => [file('sysprompt'), file('instruct'), settingsFile()].includes(String(to)))).toEqual([]);
    });

    test.each(['accessor-preset', 'cycle-preset', 'sparse-preset', 'accessor-migration', 'symbol-migration', 'hidden-migration', 'nonplain-migration'])('rejects native %s before any source file is published', invalid => {
        const args = setup({ select: false });
        if (invalid === 'accessor-preset') Object.defineProperty(args.preset, 'extra', { enumerable: true, get() { throw Error('Unexpected preset accessor'); } });
        else if (invalid === 'cycle-preset') args.preset.extra = args.preset;
        else if (invalid === 'sparse-preset') args.preset.extra = Array(200_001);
        else if (invalid === 'accessor-migration') Object.defineProperty(args.systemPromptMigration, 'save', { enumerable: true, get() { throw Error('Unexpected migration accessor'); } });
        else if (invalid === 'symbol-migration') args.systemPromptMigration[Symbol('extra')] = true;
        else if (invalid === 'hidden-migration') Object.defineProperty(args.systemPromptMigration, 'extra', { value: true });
        else args.systemPromptMigration = Object.assign(new Date(0), args.systemPromptMigration);
        const before = storage();
        expect(() => saveSourcePresetManagerFile(session, args.kind, args.name, args.expectedRevision, args.expectedActiveRevision, args.preset, args.systemPromptMigration)).toThrow(/JSON|bounded|accessors|migration/);
        expect(storage()).toEqual(before);
    });

    test.each([undefined, null, [], [{ kind: 'instruct', revision: null, activeRevision: 'active' }]].map(revisions => [revisions]))('requires complete native selection pairs %p before migration writes', revisions => {
        const args = setup(), before = storage();
        expect(() => saveAndSelectSourcePresetManagerTemplate(session, args.kind, args.name, args.expectedRevision, args.expectedActiveRevision, args.preset, revisions, args.systemPromptMigration)).toThrow(/revisions/);
        expect(storage()).toEqual(before);
    });

    test.each(['system-activation', 'instruct-save', 'instruct-activation'].flatMap(failure => ['before', 'after'].map(phase => [failure, phase])))('retains partial files and never replays after %s %s-rename failure', async (failure, phase) => {
        const args = setup(), rename = fs.renameSync, effects = [];
        let settingsWrites = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            const target = String(to);
            if (target === settingsFile()) settingsWrites++;
            const fails = failure === 'instruct-save' ? target === file('instruct') : target === settingsFile() && settingsWrites === (failure === 'system-activation' ? 1 : 2);
            if ([file('sysprompt'), file('instruct'), settingsFile()].includes(target)) effects.push(target);
            if (!fails || phase === 'after') rename(from, to);
            if (fails) throw Error('Interrupted migration phase');
        });
        const receipt = await dispatch(args);
        expect(receipt.error).toMatchObject({ code: 'unknown' }); expect(receipt.result).toBeUndefined();
        expect(getPreset(session, 'sysprompt', migratedName).preset).toEqual({ name: migratedName, content: embedded });
        expect(fs.existsSync(file('instruct'))).toBe(failure === 'instruct-activation' || failure === 'instruct-save' && phase === 'after');
        const after = readSettings(session.directories);
        expect(after.power_user.sysprompt.content).toBe(failure === 'system-activation' && phase === 'before' ? 'Unsaved active system' : embedded);
        expect(after.power_user.instruct.preset).toBe(failure === 'instruct-activation' && phase === 'after' ? name : 'Before instruct');
        const retained = storage(), attempts = [...effects];
        expect(await dispatch(args)).toEqual(receipt);
        expect((await dispatch(args, 'no-replay-migration')).error).toMatchObject({ code: 'conflict' });
        service = newService(); expect(await dispatch(args)).toEqual(receipt);
        expect(storage()).toEqual(retained); expect(effects).toEqual(attempts);
    });

    test.each([3, 4, 5, 6])('fences cancellation at owner check %s before the next migration effect', async cancelledCheck => {
        const args = setup(); let checks = 0;
        service = newService({ assertActive() { if (++checks === cancelledCheck) controller.abort(); } });
        const before = storage(), receipt = await dispatch(args);
        expect(receipt.error).toMatchObject({ code: cancelledCheck === 3 ? 'conflict' : 'unknown' });
        expect(fs.existsSync(file('sysprompt'))).toBe(cancelledCheck > 3);
        expect(fs.existsSync(file('instruct'))).toBe(cancelledCheck > 5);
        expect(readSettings(session.directories).power_user.sysprompt.content).toBe(cancelledCheck > 4 ? embedded : 'Unsaved active system');
        expect(readSettings(session.directories).power_user.instruct.preset).toBe('Before instruct');
        if (cancelledCheck === 3) expect(storage()).toEqual(before);
        const retained = storage(); expect(await dispatch(args)).toEqual(receipt); service = newService(); expect(await dispatch(args)).toEqual(receipt); expect(storage()).toEqual(retained);
    });
});

describe('source PresetManager extension field writes', () => {
    const argsForExtension = (name = 'Blue', path = 'vendor.items[0].value', value = 42, kind = 'chat-completion') => ({ kind, name, expectedRevision: getPreset(session, kind, name).revision, expectedActiveRevision: listPresets(session, kind).activeRevision, path, value });
    test.each(['Blue', 'Brown'])('patches %s independently, retains private fields and prevents replay', async name => {
        const before = bytes(), realm = sourceRealm(), args = argsForExtension(name);
        await expect(realm.adapter.writePresetExtension(args)).resolves.toBeUndefined();
        expect(rawPreset(name).extensions).toEqual({ ...originalPreset(name).extensions, vendor: { ...originalPreset(name).extensions.vendor, items: [{ value: 42 }] } });
        if (name === 'Blue') expect(rawPreset('in_use').extensions).toEqual({ ...originalPreset('active').extensions, vendor: { ...originalPreset('active').extensions.vendor, items: [{ value: 42 }] } });
        else expect(fs.readFileSync(settingsFile())).toEqual(before[0]);
        expect(rawPreset(name).api_key).toBe(`api-secret-${name}`);
        await expect(realm.adapter.writePresetExtension(args)).rejects.toThrow('new approval');
        const observed = await service.dispatch('presets.extensions.write', args, 'adapter-1');
        expect(observed.result).toMatchObject({ fresh: false, requiresReview: true });
        expect(JSON.stringify(observed)).not.toContain('secret');
        expect(realm.calls).toHaveLength(1);
    });
    test.each(['context', 'instruct', 'sysprompt', 'reasoning'])('updates selected %s extensions without enabling or switching modes', async kind => {
        const settings = readSettings(session.directories);
        settings.power_user = { [kind]: { name: 'Blue', preset: 'Blue', enabled: false, extensions: { activeOnly: true } } };
        writeSettings(session.directories, settings);
        fs.writeFileSync(path.join(session.directories[kind], 'Blue.json'), JSON.stringify({ name: 'Blue', extensions: { fileOnly: true } }));
        const beforeActive = readSettings(session.directories).power_user[kind];
        const result = await service.dispatch('presets.extensions.write', argsForExtension('Blue', ['demo', 'literal.key'], { saved: true }, kind), `write-${kind}`);
        expect(result.error).toBeUndefined();
        expect(readSettings(session.directories).power_user[kind]).toEqual({ ...beforeActive, extensions: { activeOnly: true, demo: { 'literal.key': { saved: true } } } });
        expect(JSON.parse(fs.readFileSync(path.join(session.directories[kind], 'Blue.json'), 'utf8')).extensions).toEqual({ fileOnly: true, demo: { 'literal.key': { saved: true } } });
    });
    test('creates a private override for a shared template without changing its packaged original', async () => {
        const original = getPreset(session, 'chat-completion', 'Default');
        expect(original.origin).toBe('builtin');
        const result = await service.dispatch('presets.extensions.write', argsForExtension('Default', 'nativeProof', true), 'builtin-extension');
        expect(result.error).toBeUndefined();
        const saved = getPreset(session, 'chat-completion', 'Default');
        expect(saved.origin).toBe('user'); expect(saved.preset.extensions.nativeProof).toBe(true);
        fs.unlinkSync(presetFile('Default'));
        expect(getPreset(session, 'chat-completion', 'Default').revision).toBe(original.revision);
    });
    test.each(['file', 'active'])('rejects stale %s revisions before either publication', async target => {
        const args = argsForExtension();
        if (target === 'file') fs.writeFileSync(presetFile('Blue'), JSON.stringify({ ...originalPreset('Blue'), temperature: 0.99 }));
        else { const settings = readSettings(session.directories); settings.oai_settings.temp_openai = 0.99; writeSettings(session.directories, settings); }
        const before = bytes(), result = await service.dispatch('presets.extensions.write', args, `stale-${target}`);
        expect(result.error).toMatchObject({ code: 'conflict' }); expect(bytes()).toEqual(before);
    });
    test.each([
        ['__proto__.polluted', true], ['demo.constructor.prototype.polluted', true], ['demo.api_key', 'private'], ['demo', { password: 'private' }], ['toString.polluted', true],
        ['demo[4294967294]', 1], ['regex_scripts.length', 4294967295], ['demo', 'x'.repeat(1_048_576)],
    ])('rejects unsafe or oversized patch %s before publication', async (path, value) => {
        const before = bytes(), result = await service.dispatch('presets.extensions.write', argsForExtension('Blue', path, value), 'unsafe-extension');
        expect(result.error).toBeDefined(); expect(bytes()).toEqual(before); expect({}.polluted).toBeUndefined();
    });
    test('replaces the root, deletes undefined leaves and handles a selected preset without a named file', async () => {
        const first = await service.dispatch('presets.extensions.write', argsForExtension('Brown', '', { replacement: [1, 2] }), 'root');
        expect(first.error).toBeUndefined(); expect(rawPreset('Brown').extensions).toEqual({ replacement: [1, 2] });
        approveNextOwner();
        const args = argsForExtension('Brown', 'replacement'); delete args.value;
        expect((await service.dispatch('presets.extensions.write', args, 'delete-field')).error).toBeUndefined();
        expect(rawPreset('Brown').extensions).toEqual({});
        approveNextOwner(); fs.unlinkSync(presetFile('Blue'));
        const result = await service.dispatch('presets.extensions.write', { kind: 'chat-completion', name: 'Blue', expectedRevision: null, expectedActiveRevision: listPresets(session, 'chat-completion').activeRevision, path: 'savedWithoutFile', value: true }, 'active-only');
        expect(result.result).toMatchObject({ revision: null, requiresReview: true });
        expect(rawPreset('in_use').extensions.savedWithoutFile).toBe(true); expect(fs.existsSync(presetFile('Blue'))).toBe(false);
    });
    test('marks a settings-first partial publication unknown and does not dispatch a duplicate', async () => {
        const beforeFile = fs.readFileSync(presetFile('Blue')), args = argsForExtension();
        const original = fs.renameSync;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (String(to) === presetFile('Blue')) throw Error('Interrupted named publication'); return original(from, to); });
        const result = await service.dispatch('presets.extensions.write', args, 'partial-extension');
        expect(result.error).toMatchObject({ code: 'unknown' });
        expect(rawPreset('in_use').extensions.vendor.items).toEqual([{ value: 42 }]);
        expect(fs.readFileSync(presetFile('Blue'))).toEqual(beforeFile);
        expect((await service.dispatch('presets.extensions.write', args, 'partial-extension')).error).toEqual(result.error);
    });
    test('requires data approval and does not retry a lost facade response', async () => {
        const args = argsForExtension(), before = bytes();
        stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        const old = readBrowserExecutionGrant(session), grant = saveBrowserExecutionGrant(session, { expectedRevision: old.revision, confirmExecution: true, capabilities: ['dom'], plan: old.plan });
        owner = admitBrowserExecution(session, { admissionId: crypto.randomUUID(), expectedGrantRevision: grant.revision, plan: grant.plan }).owner;
        identity = { ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision }; service = newService();
        expect((await service.dispatch('presets.extensions.write', args, 'denied-extension')).error).toMatchObject({ code: 'confirmation_required' }); expect(bytes()).toEqual(before);
        let calls = 0;
        const adapter = installBrowserPresets({ addEventListener() {} }, { enabled: true, async request() { calls++; throw Error('Lost write receipt'); } });
        await expect(adapter.writePresetExtension(args)).rejects.toThrow('Lost write receipt');
        await expect(adapter.writePresetExtension(args)).rejects.toThrow('new approval'); expect(calls).toBe(1);
    });
});

describe('source preset manager managed selection', () => {
    test.each(['legacy strings', 'explicit null'])('loads %s without rewriting source sampling values before the next request', async form => {
        const settings = readSettings(session.directories);
        settings.oai_settings.chat_completion_source = 'openrouter';
        settings.oai_settings.openrouter_model = 'vendor/selected-model';
        writeSettings(session.directories, settings);
        const incoming = originalPreset('Brown');
        if (form === 'explicit null') {
            for (const key of ['temperature', 'frequency_penalty', 'presence_penalty', 'repetition_penalty', 'top_p', 'top_k', 'min_p', 'top_a', 'openai_max_context', 'openai_max_tokens']) incoming[key] = null;
        }
        fs.writeFileSync(presetFile('Brown'), JSON.stringify(incoming));
        const named = fs.readFileSync(presetFile('Brown')), calls = [];
        const window = { TavernHelper: {}, addEventListener() {} };
        const adapter = installBrowserPresets(window, { enabled: true, request: async () => { throw Error('Unexpected resource dispatch.'); }, mutate: async (action, name) => { calls.push([action, name]); return nativeApi.loadPreset(name); } });
        await expect(adapter.loadPreset('Brown')).resolves.toBe(true);
        const saved = readSettings(session.directories);
        expect(saved.oai_settings).toMatchObject({ preset_settings_openai: 'Brown', temp_openai: incoming.temperature, freq_pen_openai: incoming.frequency_penalty, pres_pen_openai: incoming.presence_penalty,
            top_p_openai: incoming.top_p, top_k_openai: incoming.top_k, min_p_openai: incoming.min_p, repetition_penalty_openai: incoming.repetition_penalty, top_a_openai: incoming.top_a,
            openai_max_context: incoming.openai_max_context, openai_max_tokens: incoming.openai_max_tokens,
            api_key: 'api-secret-active', openai_model: 'private-model-active', chat_completion_source: 'openrouter', openrouter_model: 'vendor/selected-model' });
        expect(buildProviderRequest({ ...session, settings: saved }, [{ role: 'user', content: 'Next request' }])).toMatchObject({ temperature: Number(incoming.temperature), frequency_penalty: Number(incoming.frequency_penalty), presence_penalty: Number(incoming.presence_penalty), top_p: Number(incoming.top_p), top_k: Number(incoming.top_k), min_p: Number(incoming.min_p), repetition_penalty: Number(incoming.repetition_penalty), top_a: Number(incoming.top_a) });
        expect(nativeApi.getPreset('in_use').settings.temperature).toBe(Number(incoming.temperature));
        expect(fs.readFileSync(presetFile('Brown'))).toEqual(named);
        await expect(adapter.loadPreset('Blue')).rejects.toThrow('new approval');
        expect(calls).toEqual([['load', 'Brown']]);
    });
    test('retains prompt range validation when source sampling needs Number coercion', async () => {
        const incoming = originalPreset('Brown');
        incoming.prompts.find(prompt => prompt.identifier === 'custom').injection_depth = 10001;
        fs.writeFileSync(presetFile('Brown'), JSON.stringify(incoming));
        const before = bytes();
        await expect(nativeApi.loadPreset('Brown')).rejects.toThrow('Injection depth must be an integer from 0 to 10000');
        expect(bytes()).toEqual(before);
    });
    test.each(['not a number', 'Infinity', '-Infinity', '1e309'])('rejects nonfinite source sampling %p before selection publication', async value => {
        const incoming = originalPreset('Brown'); incoming.temperature = value;
        fs.writeFileSync(presetFile('Brown'), JSON.stringify(incoming));
        const before = bytes();
        await expect(nativeApi.loadPreset('Brown')).rejects.toThrow('temperature must be a finite number');
        expect(bytes()).toEqual(before);
    });
    test('preserves missing-name reads and retires after a verified selection', async () => {
        const calls = [], window = { TavernHelper: {}, addEventListener() {} };
        const adapter = installBrowserPresets(window, { enabled: true, request: async () => { throw Error('Unexpected resource dispatch.'); }, mutate: async (action, name) => { calls.push([action, name]); return name !== 'Missing'; } });
        await expect(adapter.loadPreset('Missing')).resolves.toBe(false);
        await expect(adapter.loadPreset('Blue')).resolves.toBe(true);
        await expect(window.TavernHelper.loadPreset('Brown')).rejects.toThrow('new approval');
        expect(calls).toEqual([['load', 'Missing'], ['load', 'Blue']]);
    });
    test('does not dispatch again after an unknown selection outcome', async () => {
        const calls = [], window = { TavernHelper: {}, addEventListener() {} }, failure = Error('Lost selection receipt.');
        const adapter = installBrowserPresets(window, { enabled: true, request: async () => { throw Error('Unexpected resource dispatch.'); }, mutate: async (action, name) => { calls.push([action, name]); throw failure; } });
        await expect(adapter.loadPreset('Blue')).rejects.toBe(failure);
        await expect(adapter.loadPreset('Blue')).rejects.toThrow('new approval');
        expect(calls).toEqual([['load', 'Blue']]);
    });
});

describe('source preset manager advanced template selection', () => {
    const name = 'Advanced browser template';
    const file = kind => path.join(session.directories[kind], `${name}.json`);
    const templates = { context: { story_string: 'Selected story', story_string_position: 0, story_string_depth: 7, always_force_name2: false }, instruct: { input_sequence: '<user>', output_sequence: '<assistant>', bind_to_context: false }, sysprompt: { content: 'Selected system prompt', post_history: 'Selected tail' }, reasoning: { prefix: '<think>', suffix: '</think>', separator: '\n' } };
    const setup = (kind, { same = false, binding = false, enabled = false, paired = false } = {}) => {
        const settings = readSettings(session.directories);
        settings.power_user = { ...settings.power_user, context: { preset: same ? name : 'Before context', story_string: 'Old story', retained: true }, instruct: { preset: same ? name : 'Before instruct', enabled, bind_to_context: binding, retained: true }, sysprompt: { name: same ? name : 'Before system', enabled: false, content: 'Old system', retained: true }, reasoning: { name: same ? name : 'Before reasoning', prefix: '<old>', suffix: '</old>', separator: 'old', auto_parse: true, auto_expand: false, add_to_prompts: false, show_hidden: true, max_additions: 0, retained: true } };
        writeSettings(session.directories, settings);
        fs.writeFileSync(file(kind), JSON.stringify({ ...templates[kind], ...(kind === 'instruct' ? { bind_to_context: binding } : {}) }));
        if (paired) fs.writeFileSync(file(kind === 'context' ? 'instruct' : 'context'), JSON.stringify({ ...templates[kind === 'context' ? 'instruct' : 'context'], bind_to_context: binding }));
        const revisions = (kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind]).map(kind => {
            const catalog = listPresets(session, kind);
            return { kind, revision: catalog.presets.find(row => row.name === name)?.revision ?? null, activeRevision: catalog.activeRevision };
        });
        return { kind, name, revisions };
    };
    const saveArgs = (kind, options = {}) => {
        const args = setup(kind, options);
        if (options.create) {
            fs.unlinkSync(file(kind));
            args.revisions.find(row => row.kind === kind).revision = null;
        }
        const target = args.revisions.find(row => row.kind === kind);
        return { ...args, expectedRevision: target.revision, expectedActiveRevision: target.activeRevision, preset: { ...templates[kind], ...(kind === 'instruct' ? { bind_to_context: options.binding ?? false } : {}) }, select: true };
    };
    test.each(['context', 'instruct', 'sysprompt', 'reasoning'].flatMap(kind => [true, false].map(create => [kind, create])))('saves and selects %s with create=%s in one durable source operation', async (kind, create) => {
        const args = saveArgs(kind, { create, same: !create }), before = readSettings(session.directories), realm = sourceRealm();
        await expect(realm.adapter.saveSourcePreset(args)).resolves.toBeUndefined();
        const after = readSettings(session.directories);
        expect(getPreset(session, kind, name).preset).toEqual(args.preset);
        expect(after.main_api).toBe(before.main_api); expect(after.oai_settings).toEqual(before.oai_settings);
        expect(after.power_user[kind]).toMatchObject({ retained: true, ...(kind === 'context' ? { preset: name, story_string: 'Selected story', story_string_depth: 7 } : kind === 'instruct' ? { preset: name, input_sequence: '<user>', enabled: false } : kind === 'sysprompt' ? { name, enabled: true, content: 'Selected system prompt', post_history: 'Selected tail' } : { ...before.power_user.reasoning, ...templates.reasoning, name }) });
        if (kind === 'context') expect(after.power_user.always_force_name2).toBe(false);
        expect(realm.calls).toEqual([{ operation: 'presets.source.save', args }]);
        await expect(realm.adapter.saveSourcePreset(args)).rejects.toThrow('new approval');
        expect((await service.dispatch('presets.source.save', args, 'adapter-1')).result).toEqual({ kind, name, revision: getPreset(session, kind, name).revision, requiresReview: true, fresh: false });
    });
    test.each(['context', 'instruct', 'sysprompt', 'reasoning'])('keeps %s five-field source saves file-only', async kind => {
        const { select: _select, revisions: _revisions, ...args } = saveArgs(kind, { same: true });
        const before = fs.readFileSync(settingsFile());
        expect((await service.dispatch('presets.source.save', args, 'advanced-file-only')).error).toBeUndefined();
        expect(getPreset(session, kind, name).preset).toEqual(args.preset);
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(['target', 'active', 'paired-file', 'paired-active', 'new-pair', 'missing-pair'])('rejects save-selection %s drift before publishing either file or settings', async drift => {
        const args = saveArgs('context', { binding: true, enabled: true, paired: drift !== 'new-pair' });
        if (drift === 'target') fs.writeFileSync(file('context'), JSON.stringify({ story_string: 'External story' }));
        else if (drift === 'paired-file' || drift === 'new-pair') fs.writeFileSync(file('instruct'), JSON.stringify({ input_sequence: 'External user' }));
        else if (drift === 'missing-pair') fs.unlinkSync(file('instruct'));
        else { const settings = readSettings(session.directories); settings.power_user[drift === 'active' ? 'context' : 'instruct'].retained = 'external'; writeSettings(session.directories, settings); }
        const before = fs.readFileSync(settingsFile()), target = fs.readFileSync(file('context')), paired = fs.existsSync(file('instruct')) ? fs.readFileSync(file('instruct')) : null;
        expect((await service.dispatch('presets.source.save', args, 'drift-save-select')).error).toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(fs.readFileSync(file('context'))).toEqual(target);
        expect(fs.existsSync(file('instruct')) ? fs.readFileSync(file('instruct')) : null).toEqual(paired);
    });
    test.each(['false', 'string', 'select-only', 'revisions-only', 'extra-field', 'row-extra', 'missing-pair', 'duplicate-pair', 'target-mismatch', 'active-mismatch'])('rejects save-selection %s pseudo parameters before publication', async invalid => {
        const args = saveArgs('context', { create: true }), before = fs.readFileSync(settingsFile());
        if (invalid === 'false') args.select = false;
        else if (invalid === 'string') args.select = 'true';
        else if (invalid === 'select-only') delete args.revisions;
        else if (invalid === 'revisions-only') delete args.select;
        else if (invalid === 'extra-field') args.settings = {};
        else if (invalid === 'row-extra') args.revisions[0].selected = true;
        else if (invalid === 'missing-pair') args.revisions.pop();
        else if (invalid === 'duplicate-pair') args.revisions[1] = { ...args.revisions[0] };
        else if (invalid === 'target-mismatch') args.expectedRevision = 'different-file';
        else args.expectedActiveRevision = 'different-active';
        expect((await service.dispatch('presets.source.save', args, 'invalid-save-select')).error).toMatchObject({ code: 'validation' });
        expect(fs.existsSync(file('context'))).toBe(false); expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('does not grant OpenAI selecting authority through source saves', async () => {
        const catalog = listPresets(session, 'chat-completion');
        const args = { kind: 'chat-completion', name: 'Unsupported selection', expectedRevision: null, expectedActiveRevision: catalog.activeRevision, preset: {}, select: true, revisions: [{ kind: 'chat-completion', revision: null, activeRevision: catalog.activeRevision }] };
        const before = bytes();
        expect((await service.dispatch('presets.source.save', args, 'openai-save-select')).error).toMatchObject({ code: 'validation' });
        expect(fs.existsSync(presetFile(args.name))).toBe(false); expect(bytes()).toEqual(before);
    });
    test.each([false, true])('saves instruct without switching enabled=%s', async enabled => {
        const args = saveArgs('instruct', { enabled });
        args.preset.enabled = !enabled;
        expect((await service.dispatch('presets.source.save', args, 'instruct-save-mode')).error).toBeUndefined();
        expect(getPreset(session, 'instruct', name).preset.enabled).toBe(!enabled);
        expect(readSettings(session.directories).power_user.instruct).toMatchObject({ preset: name, input_sequence: '<user>', enabled });
    });
    test.each(['context', 'instruct'])('saves bound %s and selects its companion without rewriting companion bytes', async kind => {
        const args = saveArgs(kind, { create: true, binding: true, enabled: true, paired: true }), companionKind = kind === 'context' ? 'instruct' : 'context';
        const companion = fs.readFileSync(file(companionKind)), provider = readSettings(session.directories).oai_settings;
        expect((await service.dispatch('presets.source.save', args, 'bound-save-select')).error).toBeUndefined();
        const after = readSettings(session.directories);
        expect(after.power_user.context).toMatchObject({ preset: name, story_string: 'Selected story' });
        expect(after.power_user.instruct).toMatchObject({ preset: name, input_sequence: '<user>', enabled: true });
        expect(after.oai_settings).toEqual(provider); expect(fs.readFileSync(file(companionKind))).toEqual(companion);
    });
    test.each(['context', 'instruct'])('retains already selected bound %s companion values while reloading the saved target', async kind => {
        const args = saveArgs(kind, { same: true, binding: true, enabled: true, paired: true }), companionKind = kind === 'context' ? 'instruct' : 'context';
        const before = readSettings(session.directories).power_user[companionKind];
        expect((await service.dispatch('presets.source.save', args, 'same-bound-save-select')).error).toBeUndefined();
        const after = readSettings(session.directories).power_user;
        expect(after[companionKind]).toEqual(before);
        expect(after[kind]).toMatchObject(kind === 'context' ? { story_string: 'Selected story' } : { input_sequence: '<user>' });
    });
    test.each(['context', 'instruct'])('rejects saved bound %s activation that would implicitly enable instruct before publication', async kind => {
        const args = saveArgs(kind, { create: true, binding: true, paired: true }), before = fs.readFileSync(settingsFile());
        const result = await service.dispatch('presets.source.save', args, 'unsupported-bound-save');
        expect(result.error).toMatchObject({ code: 'unsupported' });
        expect(fs.existsSync(file(kind))).toBe(false);
        expect(fs.readFileSync(settingsFile())).toEqual(before);
        expect(readSettings(session.directories).power_user.instruct.enabled).toBe(false);
    });
    test.each(['before', 'after'])('retains the saved file and observes without replay after %s-rename activation failure', async phase => {
        const args = saveArgs('sysprompt', { create: true }), before = fs.readFileSync(settingsFile()), rename = fs.renameSync;
        let filePublications = 0, activations = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (String(to) === file('sysprompt')) filePublications++;
            if (String(to) === settingsFile()) {
                activations++;
                if (phase === 'after') rename(from, to);
                throw Error('Interrupted saved template activation');
            }
            return rename(from, to);
        });
        const failed = await service.dispatch('presets.source.save', args, 'uncertain-save-select');
        expect(failed.error).toMatchObject({ code: 'unknown' }); expect(failed.result).toBeUndefined();
        expect(getPreset(session, 'sysprompt', name).preset).toEqual(args.preset);
        const target = fs.readFileSync(file('sysprompt')), settings = fs.readFileSync(settingsFile());
        if (phase === 'before') expect(settings).toEqual(before);
        else expect(readSettings(session.directories).power_user.sysprompt).toMatchObject({ name, enabled: true, content: 'Selected system prompt' });
        expect(await service.dispatch('presets.source.save', args, 'uncertain-save-select')).toEqual(failed);
        expect((await service.dispatch('presets.source.save', args, 'no-replay-save-select')).error).toMatchObject({ code: 'conflict' });
        service = newService();
        expect(await service.dispatch('presets.source.save', args, 'uncertain-save-select')).toEqual(failed);
        expect(fs.readFileSync(file('sysprompt'))).toEqual(target); expect(fs.readFileSync(settingsFile())).toEqual(settings);
        expect(filePublications).toBe(1); expect(activations).toBe(1);
    });
    test.each(['secret', 'embedded-system'])('rejects %s source save-selection input before saving', async invalid => {
        const kind = invalid === 'embedded-system' ? 'instruct' : 'sysprompt', args = saveArgs(kind, { create: true });
        if (invalid === 'secret') args.preset.api_key = 'not-public';
        else args.preset.system_prompt = 'Requires separate confirmation';
        const before = fs.readFileSync(settingsFile());
        expect((await service.dispatch('presets.source.save', args, 'invalid-source-selection')).error).toMatchObject({ code: invalid === 'embedded-system' ? 'unsupported' : 'validation' });
        expect(fs.existsSync(file(kind))).toBe(false); expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('rejects non-JSON native save-selection input before saving', () => {
        const args = saveArgs('sysprompt', { create: true }), before = fs.readFileSync(settingsFile());
        args.preset.extra = undefined;
        expect(() => saveAndSelectSourcePresetManagerTemplate(session, args.kind, args.name, args.expectedRevision, args.expectedActiveRevision, args.preset, args.revisions)).toThrow(/JSON/);
        expect(fs.existsSync(file('sysprompt'))).toBe(false); expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(['context', 'instruct', 'sysprompt', 'reasoning'].flatMap(kind => [false, true].map(same => [kind, same])))('applies %s with same name=%s without editing provider or named bytes', async (kind, same) => {
        const args = setup(kind, { same }), before = readSettings(session.directories), named = fs.readFileSync(file(kind)), realm = sourceRealm();
        await expect(realm.adapter.selectTemplate(args)).resolves.toBeUndefined();
        const after = readSettings(session.directories);
        expect(after.main_api).toBe(before.main_api); expect(after.oai_settings).toEqual(before.oai_settings);
        expect(after.power_user[kind]).toMatchObject({ retained: true, ...(kind === 'context' ? { preset: name, story_string: 'Selected story', story_string_depth: 7 } : kind === 'instruct' ? { preset: name, input_sequence: '<user>', enabled: false } : kind === 'sysprompt' ? { name, enabled: true, content: 'Selected system prompt', post_history: 'Selected tail' } : { ...before.power_user.reasoning, ...templates.reasoning, name }) });
        if (kind === 'context') expect(after.power_user.always_force_name2).toBe(false);
        expect(fs.readFileSync(file(kind))).toEqual(named);
        expect(realm.calls).toHaveLength(1);
        await expect(realm.adapter.selectTemplate(args)).rejects.toThrow('new approval');
        expect((await service.dispatch('presets.template.select', args, 'adapter-1')).result).toMatchObject({ kind, name, fresh: false, requiresReview: true });
    });
    test.each(['file', 'active'])('rejects reasoning %s drift without overwriting current settings', async drift => {
        const args = setup('reasoning');
        if (drift === 'file') fs.writeFileSync(file('reasoning'), JSON.stringify({ ...templates.reasoning, prefix: '<newer>' }));
        else { const settings = readSettings(session.directories); settings.power_user.reasoning.auto_parse = false; writeSettings(session.directories, settings); }
        const before = fs.readFileSync(settingsFile());
        expect((await service.dispatch('presets.template.select', args, 'stale-reasoning')).error).toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each([undefined, 12])('rejects invalid reasoning separator %p before writing', async separator => {
        setup('reasoning');
        fs.writeFileSync(file('reasoning'), JSON.stringify({ ...templates.reasoning, separator }));
        const catalog = listPresets(session, 'reasoning'), before = fs.readFileSync(settingsFile());
        const result = await service.dispatch('presets.template.select', { kind: 'reasoning', name, revisions: [{ kind: 'reasoning', revision: getPreset(session, 'reasoning', name).revision, activeRevision: catalog.activeRevision }] }, 'invalid-reasoning');
        expect(result.error).toMatchObject({ code: 'validation' });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('selects a blank reasoning template without changing reasoning switches', async () => {
        setup('reasoning');
        fs.writeFileSync(file('reasoning'), JSON.stringify({ prefix: '', suffix: '', separator: '', auto_parse: false, show_hidden: false }));
        const catalog = listPresets(session, 'reasoning'), before = readSettings(session.directories).power_user.reasoning;
        const result = await service.dispatch('presets.template.select', { kind: 'reasoning', name, revisions: [{ kind: 'reasoning', revision: getPreset(session, 'reasoning', name).revision, activeRevision: catalog.activeRevision }] }, 'blank-reasoning');
        expect(result.status).toBe('done'); expect(result.error).toBeUndefined();
        expect(readSettings(session.directories).power_user.reasoning).toEqual({ ...before, name, prefix: '', suffix: '', separator: '' });
    });
    test.each(['context', 'instruct'])('applies bound %s and matching companion as one settings publication', async kind => {
        const args = setup(kind, { binding: true, enabled: true, paired: true });
        const before = readSettings(session.directories).oai_settings;
        expect((await service.dispatch('presets.template.select', args, 'bound-template')).status).toBe('done');
        const after = readSettings(session.directories);
        expect(after.power_user.context).toMatchObject({ preset: name, story_string: 'Selected story' });
        expect(after.power_user.instruct).toMatchObject({ preset: name, input_sequence: '<user>', enabled: true });
        expect(after.oai_settings).toEqual(before);
    });
    test.each(['context', 'instruct'])('rejects implicit unsupported mode enabling from bound %s before writing', async kind => {
        const args = setup(kind, { binding: true, paired: true }), before = fs.readFileSync(settingsFile());
        expect((await service.dispatch('presets.template.select', args, 'unsupported-template')).error).toMatchObject({ code: 'unsupported' });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(['target', 'active', 'paired-file', 'paired-active', 'new-pair'])('rejects drift in %s without overwriting newer settings', async drift => {
        const args = setup('context', { binding: true, enabled: true, paired: drift !== 'new-pair' });
        if (drift === 'target') fs.writeFileSync(file('context'), JSON.stringify({ story_string: 'Newer story' }));
        else if (drift === 'paired-file' || drift === 'new-pair') fs.writeFileSync(file('instruct'), JSON.stringify({ input_sequence: 'Newer user' }));
        else { const settings = readSettings(session.directories); settings.power_user[drift === 'active' ? 'context' : 'instruct'].retained = 'newer'; writeSettings(session.directories, settings); }
        const before = fs.readFileSync(settingsFile());
        expect((await service.dispatch('presets.template.select', args, 'stale-template')).error).toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('requires every paired revision, data approval and an unchanged live selection', async () => {
        const args = setup('context'), before = fs.readFileSync(settingsFile());
        expect((await service.dispatch('presets.template.select', { ...args, revisions: args.revisions.slice(0, 1) }, 'missing-revision')).error).toMatchObject({ code: 'validation' });
        approveNextOwner();
        selection = { ...selection, chatId: 'ChangedChat' };
        expect((await service.dispatch('presets.template.select', args, 'changed-owner')).error).toMatchObject({ code: 'conflict' });
        selection = { presetName: 'Blue', characterId: 'Ada', chatId: 'ApprovedChat' };
        stopBrowserExecution(session, { ownerId: identity.ownerId, executionId: identity.executionId, realmDestroyed: true });
        const grant = readBrowserExecutionGrant(session);
        const next = saveBrowserExecutionGrant(session, { expectedRevision: grant.revision, confirmExecution: true, capabilities: ['dom'], plan: grant.plan });
        owner = admitBrowserExecution(session, { admissionId: crypto.randomUUID(), expectedGrantRevision: next.revision, plan: next.plan }).owner;
        identity = { ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision }; service = newService();
        expect((await service.dispatch('presets.template.select', args, 'no-data-template')).error).toMatchObject({ code: 'confirmation_required' });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('never dispatches twice after a lost template selection receipt', async () => {
        const args = setup('sysprompt'); let calls = 0;
        const adapter = installBrowserPresets({ TavernHelper: {}, addEventListener() {} }, { enabled: true, request: async () => { calls++; throw Error('Lost selection receipt'); } });
        await expect(adapter.selectTemplate(args)).rejects.toThrow('Lost selection receipt');
        await expect(adapter.selectTemplate(args)).rejects.toThrow('new approval'); expect(calls).toBe(1);
    });
});

describe('owner-bound source preset resources with real settings and named JSON storage', () => {
    const installedPresetPath = path.join(process.env.JS_SLASH_RUNNER_DIR ?? 'data/default-user/extensions/JS-Slash-Runner', 'src/function/preset.ts');
    (fs.existsSync(installedPresetPath) ? test.each : test.skip.each)(['false', 1, false, 0].flatMap(thoughts => ['replacePreset', 'updatePresetWith'].map(method => [thoughts, method])))('round-trips installed active preset thought conversion %p through %s without changing private data', async (thoughts, method) => {
        const settings = readSettings(session.directories);
        Object.assign(settings.oai_settings, { show_thoughts: thoughts, openai_max_context: 4096, openai_max_tokens: 128 });
        writeSettings(session.directories, settings);
        const before = bytes();
        const readResource = createExtensionResourceReader(async () => ({ typed: publicConfiguration(readSettings(session.directories)) }));
        const unsupported = name => { throw Error(`Unexpected source dependency: ${name}`); };
        const openai = installExtensionOpenAI(globalThis, { request: readResource, unsupported })['/scripts/openai.js'];
        await openai.initialize();
        const imports = {
            '@/function/tavern_regex': { to_tavern_regex: unsupported, from_tavern_regex: unsupported },
            '@/util/compatibility': { settingsToUpdate: {} }, '@/util/tavern': {},
            '@sillytavern/script': {}, '@sillytavern/scripts/openai': openai,
            '@sillytavern/scripts/utils': { uuidv4: crypto.randomUUID },
        };
        const installed = {};
        const source = fs.readFileSync(installedPresetPath, 'utf8');
        const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
        new Function('exports', 'require', '_', 'klona', compiled)(installed, name => {
            if (!Object.hasOwn(imports, name)) return unsupported(name);
            return imports[name];
        }, _, _.cloneDeep);
        const value = installed.getPreset('in_use');
        expect(value.settings.request_thoughts).toBe(Boolean(thoughts));
        expect(value.settings.request_thoughts).toBe(nativeApi.getPreset('in_use').settings.request_thoughts);
        const realm = sourceRealm();
        if (method === 'replacePreset') await realm.window.TavernHelper.replacePreset('in_use', value);
        else await realm.window.TavernHelper.updatePresetWith('in_use', preset => preset);
        const saved = readSettings(session.directories).oai_settings;
        expect(saved.show_thoughts).toBe(Boolean(thoughts));
        for (const key of ['chat_completion_source', 'openai_model', 'reverse_proxy', 'proxy_password', 'api_key', 'native_only']) expect(saved[key]).toEqual(settings.oai_settings[key]);
        expect(saved.extensions.private_vendor).toEqual(settings.oai_settings.extensions.private_vendor);
        expect(fs.readFileSync(presetFile('Blue'))).toEqual(before[1]);
        expect(fs.readFileSync(presetFile('Brown'))).toEqual(before[2]);
    });
    test.each(['in_use', 'Blue'])('projects and CAS-saves %s with source sampling, prompt order and opaque native data intact', async name => {
        const originalFiles = bytes(), originalSettings = readSettings(session.directories), original = rawPreset(name);
        const observed = await read('source-read', name);
        expect(observed).toMatchObject({ status: 'done', result: { name, revision: snapshot(name).revision, scope: selection, fresh: true } });
        expect(observed.result.data).toEqual(publicConfiguration(nativeApi.getPreset(name)));
        expect(observed.result.data.settings).toMatchObject({
            temperature: name === 'in_use' ? 0.73 : 0.45, frequency_penalty: name === 'in_use' ? 0.4 : 0.2,
            presence_penalty: name === 'in_use' ? -0.6 : -0.3, repetition_penalty: name === 'in_use' ? 1.3 : 1.1,
            top_p: name === 'in_use' ? 0.91 : 0.85, min_p: name === 'in_use' ? 0.07 : 0.05,
            top_k: name === 'in_use' ? 21 : 12, top_a: name === 'in_use' ? 0.22 : 0.15,
            max_context: 4096, max_completion_tokens: 128, reply_count: 2, character_name_prefix: 'content', allow_sending_images: 'low',
        });
        expect(observed.result.data.prompts).toMatchObject([{ id: 'custom', enabled: false, position: { type: 'in_chat', depth: 3, order: 17 }, extra: { opaque: name === 'in_use' ? 'active' : 'Blue' } }, { id: 'main', enabled: true }]);
        expect(observed.result.data.prompts_unused.map(prompt => prompt.id)).toEqual(['unused']);
        const serialized = JSON.stringify(observed.result);
        for (const field of ['chat_completion_source', 'openai_model', 'reverse_proxy', 'proxy_password']) expect(observed.result.data.settings).not.toHaveProperty(field);
        for (const secret of ['private-model-', 'https://private-', 'proxy-secret-', 'api-secret-', 'extension-secret-']) expect(serialized).not.toContain(secret);
        const value = structuredClone(observed.result.data);
        value.settings.temperature = 0.29;
        value.prompts.reverse(); value.prompts[1].content = 'Changed custom prompt'; value.prompts[1].enabled = true;
        value.extensions.vendor.nested.added = true;
        const saved = await commit(observed.result, value, 'save', 'immediate');
        expect(saved).toMatchObject({ status: 'done', result: { name, fresh: true, requiresReview: true, render: { requested: 'immediate', performed: false, reason: 'approval-required' } } });
        expect(saved.result.revision).not.toBe(observed.result.revision);
        expect(saved.result.revision).toBe(snapshot(name).revision);
        const raw = rawPreset(name);
        expect(raw[name === 'in_use' ? 'temp_openai' : 'temperature']).toBe(0.29);
        expect(raw.native_only).toEqual(original.native_only);
        for (const field of ['chat_completion_source', 'openai_model', 'reverse_proxy', 'proxy_password', 'api_key']) expect(raw[field]).toEqual(original[field]);
        expect(raw.extensions.private_vendor).toEqual(original.extensions.private_vendor);
        expect(raw.extensions.vendor.nested).toEqual({ ...original.extensions.vendor.nested, added: true });
        expect(raw.prompts.find(prompt => prompt.identifier === 'custom')).toMatchObject({ content: 'Changed custom prompt', vendor_prompt: { retain: true }, extra: original.prompts[1].extra });
        expect(raw.prompts.find(prompt => prompt.identifier === 'main').vendor_prompt).toEqual(original.prompts[0].vendor_prompt);
        expect(raw.prompts.find(prompt => prompt.identifier === 'unused').vendor_prompt).toEqual(original.prompts[2].vendor_prompt);
        expect(raw.prompt_order.find(order => order.character_id === 100001).order).toEqual([{ identifier: 'main', enabled: true }, { identifier: 'custom', enabled: true }]);
        expect(raw.prompt_order.find(order => order.character_id === 23)).toEqual(original.prompt_order[0]);
        expect(fs.readFileSync(presetFile('Brown'))).toEqual(originalFiles[2]);
        if (name === 'in_use') {
            expect(fs.readFileSync(presetFile('Blue'))).toEqual(originalFiles[1]);
            const settings = readSettings(session.directories); settings.oai_settings = originalSettings.oai_settings;
            expect(settings).toEqual(originalSettings);
        } else expect(fs.readFileSync(settingsFile())).toEqual(originalFiles[0]);
        expect(await read('after-save', name)).toMatchObject({ error: { code: 'conflict' } });
    });
    test.each(['in_use', 'Blue'].flatMap(name => [
        [undefined, true, 'undefined', 'undefined'], [null, true, 'null', 'null'],
        [false, true, 'false', 'false'], [0, true, '0', '0'], ['high', true, 'high', 'high'],
        [null, false, 'null', 'disabled'],
    ].map(values => [name, ...values])))('%s browser updater sees source String enum %p with images %p before repairing it', async (name, value, images, effort, quality) => {
        const raw = { ...rawPreset(name), reasoning_effort: value, image_inlining: images, inline_image_quality: value };
        if (name === 'in_use') {
            const settings = readSettings(session.directories);
            settings.oai_settings = raw;
            writeSettings(session.directories, settings);
        } else fs.writeFileSync(presetFile(name), JSON.stringify(raw));
        const before = bytes(), settingsBefore = readSettings(session.directories), realm = sourceRealm();
        const updated = await realm.window.TavernHelper.updatePresetWith(name, preset => {
            expect(preset.settings).toMatchObject({ reasoning_effort: effort, allow_sending_images: quality });
            preset.settings.reasoning_effort = 'auto';
            preset.settings.allow_sending_images = 'high';
            return preset;
        }, { render: 'none' });
        expect(updated.settings).toMatchObject({ reasoning_effort: 'auto', allow_sending_images: 'high' });
        const saved = rawPreset(name);
        expect(saved).toMatchObject({ reasoning_effort: 'auto', image_inlining: true, inline_image_quality: 'high', native_only: raw.native_only });
        for (const key of ['chat_completion_source', 'openai_model', 'reverse_proxy', 'proxy_password', 'api_key']) expect(saved[key]).toEqual(raw[key]);
        expect(saved.extensions.private_vendor).toEqual(raw.extensions.private_vendor);
        expect(fs.readFileSync(presetFile('Brown'))).toEqual(before[2]);
        if (name === 'in_use') expect(fs.readFileSync(presetFile('Blue'))).toEqual(before[1]);
        else expect(readSettings(session.directories)).toEqual(settingsBefore);
    });
    test.each(['in_use', 'Blue'])('a sampling-only browser save of %s enables the source card prompt override', async name => {
        const target = name === 'in_use' ? settingsFile() : presetFile(name);
        const stored = JSON.parse(fs.readFileSync(target, 'utf8'));
        const active = name === 'in_use' ? stored.oai_settings : stored;
        active.prompts.find(prompt => prompt.identifier === 'main').forbid_overrides = true;
        fs.writeFileSync(target, JSON.stringify(stored));
        const before = bytes(), original = rawPreset(name), observed = (await read('sampling-only-read', name)).result;
        observed.data.settings.temperature = 0.31;
        const receipt = await commit(observed, observed.data, 'sampling-only-save');
        expect(receipt).toMatchObject({ status: 'done', result: { requiresReview: true } });
        const saved = rawPreset(name);
        expect(saved.prompts.find(prompt => prompt.identifier === 'main')).toMatchObject({ content: original.prompts[0].content, forbid_overrides: false, vendor_prompt: original.prompts[0].vendor_prompt });
        for (const field of ['chat_completion_source', 'openai_model', 'reverse_proxy', 'proxy_password', 'api_key']) expect(saved[field]).toEqual(original[field]);
        expect(saved.extensions.private_vendor).toEqual(original.extensions.private_vendor);
        expect(saved.prompt_order).toEqual(original.prompt_order);
        expect(fs.readFileSync(presetFile('Brown'))).toEqual(before[2]);
        if (name === 'in_use') expect(fs.readFileSync(presetFile('Blue'))).toEqual(before[1]);
        else expect(fs.readFileSync(settingsFile())).toEqual(before[0]);
    });
    test.each(['setPreset', 'updatePresetWith'])('browser %s normalizes unchanged active settings before generation while retaining private data', async method => {
        const settings = readSettings(session.directories);
        Object.assign(settings.oai_settings, { temp_openai: null, top_p_openai: null, freq_pen_openai: null, names_behavior: ' 2 ', stream_openai: 'false' });
        writeSettings(session.directories, settings);
        const before = bytes(), realm = sourceRealm();
        if (method === 'setPreset') await realm.window.TavernHelper.setPreset('in_use', {});
        else await realm.window.TavernHelper.updatePresetWith('in_use', value => value);
        const saved = readSettings(session.directories);
        expect(saved.oai_settings).toMatchObject({ temp_openai: 0, top_p_openai: 0, freq_pen_openai: 0, names_behavior: 2, stream_openai: true });
        expect(buildProviderRequest({ ...session, settings: saved }, [{ role: 'user', content: 'Next request' }])).toMatchObject({ temperature: 0, top_p: 0, frequency_penalty: 0 });
        for (const key of ['chat_completion_source', 'openai_model', 'reverse_proxy', 'proxy_password', 'api_key', 'native_only']) expect(saved.oai_settings[key]).toEqual(settings.oai_settings[key]);
        expect(saved.oai_settings.extensions.private_vendor).toEqual(settings.oai_settings.extensions.private_vendor);
        expect(fs.readFileSync(presetFile('Blue'))).toEqual(before[1]); expect(fs.readFileSync(presetFile('Brown'))).toEqual(before[2]);
    });
    test.each(['in_use', 'Blue'])('duplicate reads and commits for %s only observe receipts and never republish storage', async name => {
        const observed = await read('same-read', name);
        expect((await read('same-read', name)).result).toMatchObject({ readId: observed.result.readId, name, fresh: false });
        const value = { ...observed.result.data, settings: { ...observed.result.data.settings, temperature: 0.32 } };
        const saved = await commit(observed.result, value, 'same-save');
        expect(saved).toMatchObject({ result: { fresh: true, requiresReview: true } });
        const target = name === 'in_use' ? settingsFile() : presetFile(name), originalBytes = bytes();
        const stat = fs.statSync(target, { bigint: true });
        const rename = fs.renameSync, publish = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => rename(from, to));
        const duplicate = await commit(observed.result, value, 'same-save');
        expect(duplicate).toEqual({ ...saved, result: { ...saved.result, fresh: false } });
        service = newService();
        expect(await commit(observed.result, value, 'same-save')).toEqual(duplicate);
        expect(bytes()).toEqual(originalBytes);
        expect(fs.statSync(target, { bigint: true }).mtimeNs).toBe(stat.mtimeNs);
        expect(publish.mock.calls.filter(([, to]) => String(to) === target)).toHaveLength(0);
    });
    test('a repeated read cannot authorize an updater after the original binding is lost', async () => {
        const observed = (await read('repeated', 'Blue')).result, originalBytes = bytes();
        service = newService();
        expect((await read('repeated', 'Blue')).result).toMatchObject({ readId: observed.readId, fresh: false });
        const realm = sourceRealm(() => 'repeated'), updater = jest.fn(value => value);
        await expect(realm.window.TavernHelper.updatePresetWith('Blue', updater)).rejects.toThrow(/duplicate|observation/);
        expect(updater).not.toHaveBeenCalled();
        expect(realm.calls.map(call => call.operation)).toEqual(['presets.read']);
        expect(await commit(observed, observed.data, 'lost-binding')).toMatchObject({ error: { code: 'conflict' } });
        expect(bytes()).toEqual(originalBytes);
    });
    test('releases a binding exactly once and a released read cannot commit', async () => {
        const observed = (await read('release-read', 'Blue')).result;
        const released = await service.dispatch('presets.release', { readId: observed.readId }, 'release-read-id');
        expect(released).toMatchObject({ status: 'done', result: { released: true, fresh: true } });
        expect(await commit(observed, observed.data, 'released-commit')).toMatchObject({ error: { code: 'conflict' } });
        expect(await service.dispatch('presets.release', { readId: observed.readId }, 'release-read-id')).toEqual({ ...released, result: { ...released.result, fresh: false } });
        expect(await service.dispatch('presets.release', { readId: 'unknown-read' }, 'release-unknown')).toMatchObject({ status: 'done', result: { released: false, fresh: true } });
        expect(await service.dispatch('presets.release', { readId: 'unknown-read', unexpected: true }, 'release-extra')).toMatchObject({ error: { code: 'validation' } });
    });
    test('a separate service cannot release another service binding', async () => {
        const observed = (await read('owned-read', 'Blue')).result, foreign = newService();
        expect(await foreign.dispatch('presets.release', { readId: observed.readId }, 'foreign-release')).toMatchObject({ result: { released: false, fresh: true } });
        expect(await commit(observed, observed.data, 'owned-commit')).toMatchObject({ status: 'done', result: { fresh: true, requiresReview: true } });
    });
    test('enforces the 128 pending-read cap without evicting live bindings', async () => {
        const observed = [];
        for (let index = 0; index < 128; index++) observed.push((await read(`pending-${index}`, 'Blue')).result);
        expect(await read('pending-overflow', 'Blue')).toMatchObject({ error: { code: 'validation' } });
        expect(await service.dispatch('presets.release', { readId: observed[0].readId }, 'free-one')).toMatchObject({ result: { released: true, fresh: true } });
        expect((await read('pending-after-release', 'Blue')).result).toMatchObject({ fresh: true, name: 'Blue' });
        expect(await commit(observed[1], observed[1].data, 'still-pending')).toMatchObject({ status: 'done', result: { fresh: true } });
    });
    test('releases more than 128 failed updater reads and remains able to save with the real service', async () => {
        const realm = sourceRealm();
        for (let index = 0; index < 130; index++) {
            await expect(realm.window.TavernHelper.updatePresetWith('Blue', () => { throw new Error('local updater failure'); }))
                .rejects.toThrow('local updater failure');
        }
        const saved = await realm.window.TavernHelper.updatePresetWith('Blue', value => {
            value.settings.temperature = 0.31;
            return value;
        });
        expect(saved.settings.temperature).toBe(0.31);
        expect(rawPreset('Blue').temperature).toBe(0.31);
    });
    test.each(['name', 'readId', 'expectedRevision'])('rejects forged %s without resolving a replacement target', async field => {
        const observed = (await read('bound', 'Blue')).result, originalBytes = bytes();
        const args = argsFor(observed, observed.data);
        args[field] = field === 'name' ? 'Brown' : 'forged-value';
        expect(await service.dispatch('presets.commit', args, 'forged')).toMatchObject({ error: { code: 'conflict' } });
        expect(bytes()).toEqual(originalBytes);
    });
    test('does not let a newly approved owner adopt an earlier owner read binding', async () => {
        const observed = (await read('previous-owner', 'Blue')).result, originalBytes = bytes();
        const oldService = service;
        approveNextOwner();
        expect(await commit(observed, observed.data, 'foreign-read')).toMatchObject({ error: { code: 'conflict' } });
        await expect(oldService.dispatch('presets.commit', argsFor(observed, observed.data), 'stopped-owner')).rejects.toMatchObject({ code: 'conflict' });
        expect(bytes()).toEqual(originalBytes);
    });
    test.each(['presetName', 'characterId', 'chatId'])('binds named reads to the original %s selection scope', async field => {
        const observed = (await read('scoped', 'Blue')).result, originalBytes = bytes();
        selection = { ...selection, [field]: 'Other' };
        expect(await commit(observed, observed.data)).toMatchObject({ error: { code: 'conflict' } });
        expect(bytes()).toEqual(originalBytes);
    });
    test.each(['in_use', 'Blue'])('rejects external %s edits while a real asynchronous updater is waiting', async name => {
        const realm = sourceRealm(), entered = deferred(), resume = deferred();
        const updater = jest.fn(async value => { entered.resolve(); await resume.promise; value.settings.temperature = 0.12; return value; });
        const pending = realm.window.TavernHelper.updatePresetWith(name, updater);
        await entered.promise;
        if (name === 'in_use') {
            const settings = readSettings(session.directories); settings.oai_settings.temp_openai = 0.94;
            writeSettings(session.directories, settings);
        } else {
            const preset = rawPreset(name); preset.temperature = 0.94;
            fs.writeFileSync(presetFile(name), JSON.stringify(preset));
        }
        const externalBytes = bytes(); resume.resolve();
        await expect(pending).rejects.toThrow(/changed|revision|conflict/i);
        expect(updater).toHaveBeenCalledTimes(1);
        expect(realm.calls.map(call => call.operation)).toEqual(['presets.read', 'presets.commit']);
        expect(bytes()).toEqual(externalBytes);
        expect(await service.dispatch('presets.commit', realm.calls[1].args, 'new-attempt')).toMatchObject({ error: { code: 'conflict' } });
        expect(bytes()).toEqual(externalBytes);
    });
    test.each(['in_use', 'Blue'].flatMap(name => ['abort', 'stop', 'selection'].map(action => [name, action])))('%s %s prevents a pending updater from writing', async (name, action) => {
        const realm = sourceRealm(), entered = deferred(), resume = deferred(), originalBytes = bytes();
        const pending = realm.window.TavernHelper.updatePresetWith(name, async value => { entered.resolve(); await resume.promise; value.settings.temperature = 0.11; return value; });
        await entered.promise;
        if (action === 'abort') controller.abort();
        else if (action === 'stop') stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        else selection = { ...selection, chatId: 'UnapprovedChat' };
        resume.resolve();
        await expect(pending).rejects.toThrow(/stopped|owner|approval|scope|changed/i);
        expect(bytes()).toEqual(originalBytes);
    });
    test.each(['in_use', 'Blue'])('fences an uncertain %s publication after rename and never replays it', async name => {
        const observed = (await read('uncertain-read', name)).result;
        const target = name === 'in_use' ? settingsFile() : presetFile(name), rename = fs.renameSync;
        let publications = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            rename(from, to);
            if (String(to) === target) { publications++; throw new Error('Injected acknowledgement failure after publication'); }
        });
        const value = { ...observed.data, settings: { ...observed.data.settings, temperature: 0.26 } };
        const failed = await commit(observed, value, 'uncertain-save');
        expect(failed).toMatchObject({ status: 'done', error: { code: expect.stringMatching(/storage|unknown/) } });
        expect(rawPreset(name)[name === 'in_use' ? 'temp_openai' : 'temperature']).toBe(0.26);
        const publishedBytes = bytes();
        expect(await commit(observed, value, 'uncertain-save')).toEqual(failed);
        expect(await commit(observed, value, 'do-not-replay')).toMatchObject({ error: { code: 'conflict' } });
        expect(await read('after-uncertain', name)).toMatchObject({ error: { code: 'conflict' } });
        expect(bytes()).toEqual(publishedBytes);
        expect(publications).toBe(1);
    });
    test.each(['in_use', 'Blue'])('rejects edits to credential-bearing %s source extensions', async name => {
        const observed = (await read('private-read', name)).result, originalBytes = bytes();
        const value = structuredClone(observed.data);
        value.extensions.private_vendor = { ...value.extensions.private_vendor, api_key: 'replacement-secret' };
        expect(await commit(observed, value)).toMatchObject({ error: { code: expect.stringMatching(/unsupported|validation/) } });
        expect(bytes()).toEqual(originalBytes);
    });
    test('keeps the source updater result by identity and preserves synchronous readers', async () => {
        const realm = sourceRealm(), reader = realm.window.TavernHelper.getPreset;
        expect(reader).toBe(nativeApi.getPreset);
        expect(reader('Blue')).toEqual(nativeApi.getPreset('Blue'));
        expect(reader('Blue')).not.toBeInstanceOf(Promise);
        let returned;
        const result = await realm.window.TavernHelper.updatePresetWith('Blue', async value => {
            returned = { ...value, settings: { ...value.settings, temperature: 0.24 } }; return returned;
        }, { render: 'none' });
        expect(result).toBe(returned);
        expect(rawPreset('Blue').temperature).toBe(0.24);
        expect(realm.calls[1].args.render).toBe('none');
        expect(realm.calls[1].args).not.toHaveProperty('updater');
        await expect(realm.window.TavernHelper.updatePresetWith('Blue', value => value)).rejects.toThrow(/approval|stopped/i);
        approveNextOwner();
        const next = sourceRealm();
        await expect(next.window.TavernHelper.replacePreset('Brown', reader('Brown'), { render: 'immediate' })).resolves.toBeUndefined();
        expect(next.calls[1].args.render).toBe('immediate');
    });
    test.each(['updatePresetWith', 'replacePreset', 'setPreset', 'createPreset', 'createOrReplacePreset'])('%s publishes the same collision-normalized prompt IDs to the caller and storage', async method => {
        const realm = sourceRealm(), preset = structuredClone(nativeApi.default_preset);
        const prompt = { id: 'custom', name: 'Copied', enabled: true, role: 'system', position: { type: 'relative' } };
        preset.prompts = [{ ...prompt, content: 'First' }, { ...prompt, content: 'Second' }];
        preset.prompts_unused = [{ ...prompt, content: 'Unused' }];
        const creating = method === 'createPreset' || method === 'createOrReplacePreset', name = creating ? 'Copies' : 'Blue';
        if (!creating) preset.extensions = nativeApi.getPreset(name).extensions;
        const result = await realm.window.TavernHelper[method](name, method === 'updatePresetWith' ? () => preset : preset);
        const returned = method === 'setPreset' ? result : preset, saved = nativeApi.getPreset(name);
        if (method === 'updatePresetWith') expect(result).toBe(preset);
        expect(returned.prompts.map(item => item.id)).toEqual(saved.prompts.map(item => item.id));
        expect(returned.prompts_unused.map(item => item.id)).toEqual(saved.prompts_unused.map(item => item.id));
        const ids = [...returned.prompts, ...returned.prompts_unused].map(item => item.id);
        expect(ids[0]).toBe('custom'); expect(new Set(ids).size).toBe(3);
        expect([...saved.prompts, ...saved.prompts_unused].map(item => item.content)).toEqual(['First', 'Second', 'Unused']);
        if (!creating) for (const item of rawPreset(name).prompts) expect(item.vendor_prompt).toEqual({ retain: true });
    });
    test('setPreset uses real lodash deep defaults, source array/nullish rules and ignores unrelated patch keys', async () => {
        const realm = sourceRealm(), original = nativeApi.getPreset('Blue');
        const patch = { outside_preset: { ignored: true }, settings: { temperature: 0.37, top_p: undefined }, prompts: null,
            extensions: { vendor: { nested: { added: true } }, tavern_helper: { variables: { added: 2 } } } };
        const returned = await realm.window.TavernHelper.setPreset('Blue', patch, { render: 'none' });
        expect(Object.keys(returned)).toEqual(['settings', 'prompts', 'prompts_unused', 'extensions']);
        expect(returned.settings).toEqual({ ...original.settings, temperature: 0.37 });
        expect(returned.prompts).toEqual(original.prompts);
        expect(returned.prompts_unused).toEqual(original.prompts_unused);
        expect(returned.extensions.vendor.nested).toEqual({ retained: 'Blue', added: true });
        expect(returned.extensions.tavern_helper.variables).toEqual({ retained: 1, added: 2 });
        expect(patch.settings).toEqual(returned.settings);
        expect(patch.extensions).toEqual(returned.extensions);
        expect(rawPreset('Blue').temperature).toBe(0.37);
        expect(rawPreset('Blue').extensions.private_vendor.api_key).toBe('extension-secret-Blue');
        expect(realm.calls[1].args.render).toBe('none');
    });
    test.each(['Blue', 'in_use'])('%s setPreset retains numeric null through owned JSON commits without replay', async name => {
        const realm = sourceRealm(), before = bytes(), original = rawPreset(name);
        const result = await realm.window.TavernHelper.setPreset(name, { settings: { temperature: null, top_p: null } }, { render: 'none' });
        expect(result.settings).toMatchObject({ temperature: null, top_p: null });
        expect(rawPreset(name)).toMatchObject({ [name === 'in_use' ? 'temp_openai' : 'temperature']: null, [name === 'in_use' ? 'top_p_openai' : 'top_p']: null, api_key: original.api_key });
        expect(nativeApi.getPreset(name).settings).toMatchObject({ temperature: 0, top_p: 0 });
        const saved = bytes(), request = realm.calls[1];
        expect(await service.dispatch(request.operation, request.args, 'adapter-2')).toMatchObject({ result: { fresh: false, requiresReview: true } });
        expect(bytes()).toEqual(saved);
        expect(saved[2]).toEqual(before[2]);
        expect(saved[name === 'in_use' ? 1 : 0]).toEqual(before[name === 'in_use' ? 1 : 0]);
    });
    test('creates a browser named preset with explicit null sampling without inheriting connection authority', async () => {
        const realm = sourceRealm(), preset = structuredClone(nativeApi.default_preset), before = bytes();
        preset.settings.temperature = null;
        expect(await realm.window.TavernHelper.createPreset('Null created', preset)).toBe(true);
        expect(rawPreset('Null created')).toMatchObject({ temperature: null, temp_openai: null });
        expect(rawPreset('Null created')).not.toHaveProperty('api_key');
        expect(nativeApi.getPreset('Null created').settings.temperature).toBe(0);
        expect(bytes()).toEqual(before);
    });
    test.each(['in_use', 'Blue'].flatMap(name => ['replacePreset', 'updatePresetWith', 'commit'].map(method => [name, method])))('%s %s writes source defaults for an undefined preset', async (name, method) => {
        if (name === 'in_use') {
            const settings = readSettings(session.directories); delete settings.oai_settings.extensions.private_vendor;
            writeSettings(session.directories, settings);
        } else {
            const preset = rawPreset(name); delete preset.extensions.private_vendor;
            fs.writeFileSync(presetFile(name), JSON.stringify(preset));
        }
        const originalFiles = bytes(), original = rawPreset(name);
        const realm = sourceRealm(), defaults = realm.window.TavernHelper.default_preset;
        if (method !== 'commit') {
            defaults.settings.temperature = 0.31;
            defaults.prompts.find(prompt => prompt.id === 'charDescription').enabled = false;
            defaults.extensions.customDefault = { retained: true };
            realm.window.TavernHelper.default_preset = { ...defaults, settings: { ...defaults.settings, temperature: 0.99 } };
        }
        const expected = { ...defaults, extensions: { ...defaults.extensions, regex_scripts: [] } };
        if (method === 'commit') {
            const observed = (await read('default-read', name)).result;
            const args = argsFor(observed, undefined); delete args.preset;
            expect(await service.dispatch('presets.commit', args, 'default-save')).toMatchObject({ result: { requiresReview: true, name } });
        } else if (method === 'replacePreset') await expect(realm.window.TavernHelper.replacePreset(name, undefined)).resolves.toBeUndefined();
        else await expect(realm.window.TavernHelper.updatePresetWith(name, () => undefined)).resolves.toBeUndefined();
        expect(nativeApi.getPreset(name)).toEqual(expected);
        const raw = rawPreset(name);
        for (const field of ['chat_completion_source', 'openai_model', 'reverse_proxy', 'proxy_password', 'api_key', 'native_only']) expect(raw[field]).toEqual(original[field]);
        expect(fs.readFileSync(presetFile('Brown'))).toEqual(originalFiles[2]);
        if (name === 'in_use') expect(fs.readFileSync(presetFile('Blue'))).toEqual(originalFiles[1]);
        else expect(fs.readFileSync(settingsFile())).toEqual(originalFiles[0]);
    });
    test('rejects the 129th read binding instead of evicting the oldest read', async () => {
        const first = (await read('oldest-binding', 'Brown')).result;
        for (let index = 0; index < 127; index++) {
            expect(await read(`small-binding-${index}`, 'Brown')).toMatchObject({ status: 'done', result: { fresh: true } });
        }
        expect(await read('over-binding-budget', 'Brown')).toMatchObject({ error: { code: 'validation', message: expect.stringMatching(/budget|bound/i) } });
        expect(await commit(first, { ...first.data, settings: { ...first.data.settings, temperature: 0.51 } })).toMatchObject({ result: { requiresReview: true } });
        expect(rawPreset('Brown').temperature).toBe(0.51);
    });
});

describe('owner-bound create-only source presets', () => {
    test.each(['omitted', 'undefined', 'custom'])('creates %s source content without changing active settings or other files', async mode => {
        const originalBytes = bytes(), originalSettings = JSON.parse(JSON.stringify(session.settings)), originalSelection = { ...selection };
        const observed = (await read('before-create', 'Blue')).result;
        const value = JSON.parse(JSON.stringify(nativeApi.default_preset));
        if (mode === 'custom') {
            value.settings.temperature = 0.31;
            value.prompts.push({ id: 'created-source', name: 'Created prompt', enabled: true, role: 'system', content: 'Created source prompt', position: { type: 'relative' } });
            value.extensions.vendor = { nested: { created: true } };
        }
        const args = { name: 'Created', render: mode === 'custom' ? 'immediate' : undefined };
        if (mode !== 'omitted') args.preset = mode === 'custom' ? value : undefined;
        const saved = await create(args);
        expect(saved).toMatchObject({ status: 'done', result: { name: 'Created', created: true, revision: snapshot('Created').revision,
            fresh: true, requiresReview: true, render: { requested: mode === 'custom' ? 'immediate' : 'debounced', performed: false, reason: 'approval-required' } } });
        expect(nativeApi.getPreset('Created')).toEqual({ ...value, extensions: { ...value.extensions, regex_scripts: [] } });
        expect(bytes()).toEqual(originalBytes);
        expect(session.settings).toEqual(originalSettings);
        expect(selection).toEqual(originalSelection);
        const raw = rawPreset('Created');
        for (const field of ['chat_completion_source', 'openai_model', 'reverse_proxy', 'proxy_password', 'api_key', 'native_only']) expect(raw).not.toHaveProperty(field);
        expect(raw.extensions).not.toHaveProperty('private_vendor');
        expect(await read('after-create', 'Created')).toMatchObject({ error: { code: 'conflict' } });
        expect(await commit(observed, observed.data, 'binding-after-create')).toMatchObject({ error: { code: 'conflict' } });
        expect(bytes()).toEqual(originalBytes);
    });
    test.each(['createPreset', 'createOrReplacePreset'].flatMap(method => [true, false].map(omitted => [method, omitted])))('%s saves the mutable realm default when omitted=%s', async (method, omitted) => {
        const originalBytes = bytes(), realm = sourceRealm(), defaults = realm.window.TavernHelper.default_preset;
        defaults.settings.temperature = 0.31;
        defaults.prompts.find(prompt => prompt.id === 'charDescription').enabled = false;
        defaults.extensions.customDefault = { retained: true };
        realm.window.TavernHelper.default_preset = { ...defaults, settings: { ...defaults.settings, temperature: 0.99 } };
        expect(await realm.window.TavernHelper[method]('Created', ...omitted ? [] : [undefined])).toBe(true);
        expect(nativeApi.getPreset('Created')).toEqual({ ...defaults, extensions: { ...defaults.extensions, regex_scripts: [] } });
        expect(bytes()).toEqual(originalBytes);
        await expect(realm.window.TavernHelper[method]('Second')).rejects.toThrow(/approval|stopped/i);
        expect(fs.existsSync(presetFile('Second'))).toBe(false);
    });
    test.each(['private', 'public'])('refuses an existing %s file without acquiring overwrite authority', async kind => {
        const name = kind === 'private' ? 'Blue' : 'Existing';
        if (kind === 'public') fs.writeFileSync(presetFile(name), JSON.stringify({ temperature: 0.41, extensions: { vendor: { retained: true } } }, null, 2));
        const originalBytes = bytes(), targetBytes = fs.readFileSync(presetFile(name));
        const rename = fs.renameSync;
        const publish = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => rename(from, to));
        expect(await create({ name })).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(fs.readFileSync(presetFile(name))).toEqual(targetBytes);
        expect(bytes()).toEqual(originalBytes);
        expect(publish.mock.calls.filter(([, to]) => String(to) === presetFile(name))).toHaveLength(0);
    });
    test.each([
        ['missing name', {}], ['empty name', { name: '' }], ['nonstring name', { name: 7 }],
        ['oversized name', { name: 'x'.repeat(513) }], ['NUL name', { name: 'bad\0name' }], ['active target', { name: 'in_use' }],
        ['parent path', { name: '../Escape' }], ['nested path', { name: 'Nested/Created' }], ['Windows path', { name: 'Nested\\Created' }],
        ['absolute path', { name: '/Escape' }], ['whitespace name', { name: ' ' }], ['padded name', { name: ' Created' }],
        ['native byte limit', { name: '界'.repeat(70) }], ['unexpected revision', { name: 'Created', expectedRevision: 'forged' }],
        ['unexpected option', { name: 'Created', options: {} }], ['invalid render', { name: 'Created', render: 'later' }],
        ['nonstring render', { name: 'Created', render: false }], ['null render', { name: 'Created', render: null }],
        ['null preset', { name: 'Created', preset: null }], ['array preset', { name: 'Created', preset: [] }], ['string preset', { name: 'Created', preset: 'bad' }],
    ])('rejects %s without writing a preset', async (_label, args) => {
        const originalBytes = bytes(), names = fs.readdirSync(session.directories.openAI_Settings);
        expect(await create(args)).toMatchObject({ status: 'done', error: { code: 'validation' } });
        expect(bytes()).toEqual(originalBytes);
        expect(fs.readdirSync(session.directories.openAI_Settings)).toEqual(names);
    });
    test.each(['top-level', 'settings', 'extensions', 'credential-url'])('rejects %s credentials even when source conversion would omit them', async location => {
        const preset = JSON.parse(JSON.stringify(nativeApi.default_preset)), originalBytes = bytes();
        if (location === 'top-level') preset.api_key = 'new-secret';
        else if (location === 'settings') preset.settings.proxy_password = 'new-secret';
        else if (location === 'extensions') preset.extensions.vendor = { nested: { api_key: 'new-secret' } };
        else preset.extensions.vendor = { endpoint: 'https://user:password@example.invalid/v1' };
        expect(await create({ name: 'Created', preset })).toMatchObject({ error: { code: 'validation' } });
        expect(fs.existsSync(presetFile('Created'))).toBe(false);
        expect(bytes()).toEqual(originalBytes);
    });
    test('checks native name absence at creation rather than trusting an earlier catalog snapshot', async () => {
        expect(nativeApi.getPresetNames()).not.toContain('Created');
        const originalBytes = bytes(), external = JSON.stringify(originalPreset('external'), null, 2);
        let activeChecks = 0;
        service = newService({ assertActive() {
            if (++activeChecks === 2) fs.writeFileSync(presetFile('Created'), external);
        } });
        expect(await create({ name: 'Created' })).toMatchObject({ error: { code: 'conflict' } });
        expect(activeChecks).toBe(2);
        expect(fs.readFileSync(presetFile('Created'), 'utf8')).toBe(external);
        expect(bytes()).toEqual(originalBytes);
    });
    test('duplicate creation only observes the durable receipt, including after service recreation', async () => {
        const args = { name: 'Created', render: 'none' }, saved = await create(args, 'same-create');
        expect(saved).toMatchObject({ result: { created: true, fresh: true, render: { requested: 'none', performed: false } } });
        const target = presetFile('Created'), targetBytes = fs.readFileSync(target), originalBytes = bytes(), stat = fs.statSync(target, { bigint: true });
        const rename = fs.renameSync, publish = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => rename(from, to));
        const duplicate = await create(args, 'same-create');
        expect(duplicate).toEqual({ ...saved, result: { ...saved.result, fresh: false } });
        service = newService();
        expect(await create(args, 'same-create')).toEqual(duplicate);
        expect(fs.statSync(target, { bigint: true }).mtimeNs).toBe(stat.mtimeNs);
        expect(fs.readFileSync(target)).toEqual(targetBytes);
        expect(bytes()).toEqual(originalBytes);
        expect(publish.mock.calls.filter(([, to]) => String(to) === target)).toHaveLength(0);
    });
    test('fences creation after rename throws and never replays an uncertain publication', async () => {
        const observed = (await read('read-before-uncertain', 'Blue')).result;
        const preset = JSON.parse(JSON.stringify(nativeApi.default_preset)); preset.settings.temperature = 0.27;
        const args = { name: 'Created', preset }, target = presetFile('Created'), rename = fs.renameSync, originalBytes = bytes();
        let publications = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            rename(from, to);
            if (String(to) === target) { publications++; throw new Error('Injected acknowledgement failure after creation'); }
        });
        const failed = await create(args, 'uncertain-create');
        expect(failed).toMatchObject({ status: 'done', error: { code: expect.stringMatching(/storage|unknown/) } });
        expect(failed.result).toBeUndefined();
        expect(rawPreset('Created').temperature).toBe(0.27);
        const targetBytes = fs.readFileSync(target);
        expect(await create(args, 'uncertain-create')).toEqual(failed);
        expect(await create(args, 'do-not-replay-create')).toMatchObject({ error: { code: 'conflict' } });
        expect(await commit(observed, observed.data, 'read-before-uncertain-save')).toMatchObject({ error: { code: 'conflict' } });
        expect(await read('read-after-uncertain', 'Created')).toMatchObject({ error: { code: 'conflict' } });
        service = newService();
        expect(await create(args, 'uncertain-create')).toEqual(failed);
        expect(fs.readFileSync(target)).toEqual(targetBytes);
        expect(bytes()).toEqual(originalBytes);
        expect(publications).toBe(1);
    });
    test.each(['abort', 'stop', 'presetName', 'characterId', 'chatId'])('%s prevents creation before any preset write', async action => {
        const originalBytes = bytes();
        if (action === 'abort') controller.abort();
        else if (action === 'stop') stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
        else selection = { ...selection, [action]: 'Unapproved' };
        if (action === 'stop') await expect(create({ name: 'Created' })).rejects.toMatchObject({ code: 'conflict' });
        else expect(await create({ name: 'Created' })).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.existsSync(presetFile('Created'))).toBe(false);
        expect(bytes()).toEqual(originalBytes);
    });
    test('never retries creation when durable receipt persistence leaves the owner unknown', async () => {
        const args = { name: 'Created' }, target = presetFile('Created'), rename = fs.renameSync, originalBytes = bytes();
        let publications = 0, receiptFailed = false;
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (publications && !receiptFailed && String(to) !== target) {
                receiptFailed = true;
                throw new Error('Injected durable creation receipt failure');
            }
            rename(from, to);
            if (String(to) === target) publications++;
        });
        await expect(create(args, 'unknown-create')).rejects.toThrow();
        expect(receiptFailed).toBe(true);
        expect(publications).toBe(1);
        const targetBytes = fs.readFileSync(target);
        await expect(create(args, 'unknown-create')).resolves.toMatchObject({ dispatchAuthorized: false, status: 'unknown' });
        await expect(create({ name: 'Another' }, 'unknown-new-request')).rejects.toMatchObject({ code: 'conflict' });
        service = newService();
        await expect(create(args, 'unknown-create')).resolves.toMatchObject({ dispatchAuthorized: false, status: 'unknown' });
        expect(fs.existsSync(presetFile('Another'))).toBe(false);
        expect(fs.readFileSync(target)).toEqual(targetBytes);
        expect(bytes()).toEqual(originalBytes);
        expect(publications).toBe(1);
    });
    test.each(['abort', 'selection', 'host'])('rechecks %s immediately before creation', async action => {
        const originalBytes = bytes();
        let activeChecks = 0;
        service = newService({ assertActive() {
            if (++activeChecks !== 2) return;
            if (action === 'abort') controller.abort();
            else if (action === 'selection') selection = { ...selection, chatId: 'Unapproved' };
            else throw new Error('Approved browser realm stopped before creation');
        } });
        expect(await create({ name: 'Created' })).toMatchObject({ error: { code: expect.stringMatching(/conflict|unknown/) } });
        expect(activeChecks).toBe(2);
        expect(fs.existsSync(presetFile('Created'))).toBe(false);
        expect(bytes()).toEqual(originalBytes);
    });
});
