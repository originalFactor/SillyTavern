import fs from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import lodash from 'lodash';
import { JSDOM } from 'jsdom';
import jquery from 'jquery';
import { afterEach, describe, expect, test } from '@jest/globals';

function load(file) {
    const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 } });
    const exports = {}; new Function('exports', outputText)(exports); return exports;
}
const compiled = load('../src/headless/extension-runtime/presets.ts').installExtensionPresets;
const install = new Function(`return (${compiled.toString()});`)();
const compiledBrowserPresets = load('../src/headless/tavern-helper-browser-presets-bootstrap.ts').installBrowserPresets;
const installBrowserPresets = new Function(`return (${compiledBrowserPresets.toString()});`)();
const { createExtensionResourceReader } = load('../src/headless/extension-runtime/resources.ts');
const { PRESET_SETTING_KEYS } = load('../src/headless/preset-mapping.ts');
const kinds = ['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'];
function fixture() {
    const data = Object.fromEntries(kinds.map(kind => [kind, {
        catalog: { kind, activeName: 'Alpha', activeRevision: `active-${kind}`, presets: [{ name: 'Alpha', revision: 'rev-a', origin: 'user' }, { name: 'Beta # %', revision: 'rev-b', origin: 'builtin' }], warnings: [] },
        active: { kind, name: 'Alpha', revision: `active-${kind}`, preset: { temperature: 0.8, extensions: { demo: { source: 'active', items: [{ value: 3 }], 'literal.key': 'literal' } }, custom_url: 'https://private.invalid', api_key: 'private', custom_include_body: 'private' } },
        documents: {
            Alpha: { kind, name: 'Alpha', revision: 'rev-a', origin: 'user', preset: { temperature: 0.7, extensions: { demo: { source: 'file' }, nested: { token: 'private', keep: true } } }, connectionSettings: { custom_url: 'private' } },
            'Beta # %': { kind, name: 'Beta # %', revision: 'rev-b', origin: 'builtin', preset: { name: 'Beta # %', extensions: { demo: { source: 'named' }, secret: 'private', nested: { api_key: 'private', keep: true } }, proxy_password: 'private', reverse_proxy: 'https://private.invalid', custom_include_headers: 'private' } },
        },
    }]));
    const calls = []; let mainApi = 'openai'; const powerUser = { always_force_name2: 1, trim_sentences: false, single_line: 'source truthy' };
    const api = async (path, init) => {
        calls.push([path, init]);
        if (path === '/settings') return { typed: { main_api: mainApi, power_user: structuredClone(powerUser) } };
        const [, resource, kind, encoded] = path.split('/');
        if (!data[kind]) throw Error(`Unexpected kind: ${path}`);
        if (resource === 'preset-settings') return structuredClone(data[kind].active);
        if (resource === 'presets' && encoded === undefined) return structuredClone(data[kind].catalog);
        if (resource === 'presets') return structuredClone(data[kind].documents[decodeURIComponent(encoded)]);
        throw Error(`Unexpected path: ${path}`);
    };
    return { data, calls, api, powerUser, setMainApi: value => { mainApi = value; } };
}
function frame(request, bindings = {}, window = {}) {
    return install({ _: lodash, ...window }, { request, settingKeys: PRESET_SETTING_KEYS, unsupported: name => { throw Error(`Unsupported: ${name}`); }, ...bindings })['/scripts/preset-manager.js'];
}
function sourceSaveRealm(onRequest) {
    const calls = [];
    const adapter = installBrowserPresets({ addEventListener() {} }, { enabled: true, async request(operation, args) {
        calls.push([operation, args]);
        if (onRequest) return onRequest(operation, args);
        return { kind: args.kind, name: args.name, revision: 'saved-revision', requiresReview: true, fresh: true };
    } });
    return { adapter, calls };
}
function migrationWindow() {
    return { document: { createElement(tagName) {
        return { tagName, children: [], append(...nodes) { this.children.push(...nodes); }, setAttribute(key, value) { this[key] = value; } };
    } } };
}

async function migrationFixture({ result = 1, snapshot, request, popup } = {}) {
    const mock = fixture(), realm = sourceSaveRealm(request), popups = [];
    const reader = snapshot ? async () => snapshot : createExtensionResourceReader(mock.api);
    const module = frame(reader, {
        saveSourcePreset: realm.adapter.saveSourcePreset,
        isPresetActive: realm.adapter.isActive,
        popup: { POPUP_TYPE: { CONFIRM: 2 }, callGenericPopup(...args) { popups.push(args); return popup ? popup(...args) : Promise.resolve(result); } },
    }, migrationWindow());
    await module.initialize();
    return { mock, realm, module, manager: module.getPresetManager('instruct'), popups };
}

describe('read-only upstream preset managers', () => {
    test('initializes supported catalogs and maps default API, names and DOM-style values without exposing a selector', async () => {
        const mock = fixture();
        const module = frame(createExtensionResourceReader(mock.api));
        expect(module.getPresetManager('unknown')).toBeNull();
        expect(module.getPresetManager('koboldhorde')).toBeNull();
        expect(() => module.getPresetManager()).toThrow('not loaded');
        expect(Object.keys(module)).not.toContain('initialize');
        await module.initialize();
        const manager = module.getPresetManager();
        expect(manager).toBe(module.getPresetManager('openai'));
        expect(manager.apiId).toBe('openai');
        expect(manager.getAllPresets()).toEqual(['Alpha', 'Beta # %']);
        expect(manager.getSelectedPreset()).toBe('0');
        expect(manager.getSelectedPresetName()).toBe('Alpha');
        expect(manager.findPreset('Beta # %')).toBe('1');
        expect(manager.findPreset('alpha')).toBeUndefined();
        expect(manager.isKeyedApi()).toBe(false); expect(manager.isAdvancedFormatting()).toBe(false);
        const context = module.getPresetManager('context');
        expect(context.findPreset('Beta # %')).toBe('Beta # %');
        expect(context.getSelectedPreset()).toBe('Alpha');
        expect(context.isKeyedApi()).toBe(true); expect(context.isAdvancedFormatting()).toBe(true);
        expect(() => manager.select).toThrow('selector DOM');
        expect(() => manager.getPresetList('unknown')).toThrow('preset manager API');
    });
    test('returns detached lists/content and active extension fields instead of saved selected-file values', async () => {
        const mock = fixture(); const module = frame(createExtensionResourceReader(mock.api)); await module.initialize();
        const manager = module.getPresetManager();
        const list = manager.getPresetList();
        expect(list.preset_names).toEqual({ Alpha: 0, 'Beta # %': 1 });
        expect(list.settings.temp_openai).toBe(0.8); expect(list.settings.temperature).toBeUndefined();
        expect(list.presets[0].temperature).toBe(0.7);
        expect(manager.getCompletionPresetByName('missing')).toBeUndefined();
        expect(manager.readPresetExtensionField({ path: 'demo.source' })).toBe('active');
        expect(manager.readPresetExtensionField({ name: 'Alpha', path: 'demo.items[0].value' })).toBe(3);
        expect(manager.readPresetExtensionField({ path: ['demo', 'literal.key'] })).toBe('literal');
        expect(manager.readPresetExtensionField({ name: 'Beta # %', path: 'demo.source' })).toBe('named');
        expect(manager.readPresetExtensionField({ name: 'missing' })).toBeNull();
        expect(manager.readPresetExtensionField({ path: 'demo.missing' })).toBeNull();
        expect(manager.readPresetExtensionField({ path: '__proto__' })).toBeNull();
        expect(manager.readPresetExtensionField({ path: 'demo.constructor' })).toBeNull();
        list.settings.extensions.demo.source = 'changed'; list.presets[0].temperature = 0;
        const extensions = manager.readPresetExtensionField({}); extensions.demo.source = 'changed';
        expect(manager.readPresetExtensionField({ path: 'demo.source' })).toBe('active');
        expect(manager.getCompletionPresetByName('Alpha').temperature).toBe(0.7);
        expect(manager.getPresetList('context').preset_names).toEqual(['Alpha', 'Beta # %']);
    });
    test.each(['Beta # %', 'New saved preset'])('reads an awaited saved named preset %s without replacing active settings', async name => {
        const mock = fixture(); const module = frame(createExtensionResourceReader(mock.api)); await module.initialize();
        const manager = module.getPresetManager();
        const saved = { name, preset: { temperature: 0.31, extensions: { demo: { source: 'saved' } } } };
        module.applySavedPreset(saved);
        saved.preset.temperature = 0;
        expect(manager.getCompletionPresetByName(name)).toEqual({ temperature: 0.31, extensions: { demo: { source: 'saved' } } });
        expect(manager.readPresetExtensionField({ name, path: 'demo.source' })).toBe('saved');
        expect(manager.getPresetList().preset_names).toHaveProperty(name);
        expect(manager.getPresetList().preset_names.Alpha).toBe(0);
        expect(manager.getPresetList().settings.temp_openai).toBe(0.8);
        expect(manager.readPresetExtensionField({ path: 'demo.source' })).toBe('active');
        expect(manager.getCompletionPresetByName('Alpha').temperature).toBe(0.7);
    });
    test('stages selected-name reads across awaits without applying incoming settings and removes overlapping views independently', async () => {
        const mock = fixture(), module = frame(createExtensionResourceReader(mock.api)); await module.initialize();
        const manager = module.getPresetManager(), releaseFirst = Promise.withResolvers(), releaseSecond = Promise.withResolvers();
        const before = structuredClone(manager.getPresetList());
        const first = module.withPresetChange('Beta # %', async () => {
            expect(manager.getSelectedPresetName()).toBe('Beta # %');
            expect(manager.getSelectedPreset()).toBe('1');
            expect(module.getPresetManager('context').getSelectedPresetName()).toBe('Alpha');
            await releaseFirst.promise;
        });
        const second = module.withPresetChange('Alpha', async () => { await releaseSecond.promise; });
        releaseFirst.resolve(); await first;
        expect(manager.getSelectedPresetName()).toBe('Alpha');
        releaseSecond.resolve(); await second;
        expect(manager.getSelectedPresetName()).toBe('Alpha');
        await expect(module.withPresetChange('Beta # %', async () => {
            await Promise.resolve();
            expect(manager.getSelectedPresetName()).toBe('Beta # %');
            expect(manager.getPresetList().settings).toEqual(before.settings);
            throw Error('source listener failed');
        })).rejects.toThrow('source listener failed');
        expect(manager.getSelectedPresetName()).toBe('Alpha');
        expect(manager.getPresetList()).toEqual(before);
    });
    test.each(['openai', 'context', 'instruct', 'sysprompt', 'reasoning'])('awaits revision-bound extension writes for %s without mutating detached reads', async apiId => {
        const mock = fixture(), calls = [], deferred = Promise.withResolvers();
        const module = frame(createExtensionResourceReader(mock.api), { writePresetExtension: async args => { calls.push(args); await deferred.promise; } });
        await module.initialize();
        const manager = module.getPresetManager(apiId), before = manager.getPresetList();
        let settled = false;
        const writing = manager.writePresetExtensionField({ path: 'demo.items[0].value', value: 42 }).then(value => { settled = true; return value; });
        await Promise.resolve(); expect(settled).toBe(false);
        expect(calls).toEqual([{ kind: apiId === 'openai' ? 'chat-completion' : apiId, name: 'Alpha', expectedRevision: 'rev-a', expectedActiveRevision: `active-${apiId === 'openai' ? 'chat-completion' : apiId}`, path: 'demo.items[0].value', value: 42 }]);
        deferred.resolve(); await expect(writing).resolves.toBeUndefined();
        expect(manager.getPresetList()).toEqual(before);
        await manager.writePresetExtensionField({ name: 'Missing', path: 'x', value: 1 });
        expect(calls).toHaveLength(1);
        await expect(manager.writePresetExtensionField({ path: 42, value: 1 })).rejects.toThrow('paths');
        await expect(module.withPresetChange('Beta # %', () => manager.writePresetExtensionField({ path: 'demo', value: 1 }))).rejects.toThrow('staged preset-change');
        expect(calls).toHaveLength(1);
    });


    test('rejects unbound mutation and live UI APIs before resource dispatch', async () => {
        const mock = fixture(); const module = frame(createExtensionResourceReader(mock.api)); await module.initialize();
        const before = mock.calls.length, manager = module.getPresetManager();
        for (const method of ['selectPreset', 'updatePreset', 'savePresetAs', 'savePreset', 'renamePreset', 'deletePreset', 'writePresetExtensionField']) await expect(manager[method]('Alpha', {})).rejects.toThrow('not bound');
        expect(() => manager.updateList('Alpha', {})).toThrow('not bound');
        await expect(module.initPresetManager()).rejects.toThrow('upstream DOM');
        expect(mock.calls).toHaveLength(before);
    });
    test('isolates frames and does not claim unsupported active-provider compatibility', async () => {
        const mock = fixture(); mock.setMainApi('textgenerationwebui');
        const module = frame(createExtensionResourceReader(mock.api)); await module.initialize();
        expect(module.getPresetManager()).toBeNull();
        expect(module.getPresetManager('instruct')).not.toBeNull();
        expect(() => frame(async () => { throw Error('not requested'); }).getPresetManager('openai')).toThrow('not loaded');
    });
    test.each(['context', 'instruct', 'sysprompt', 'reasoning'])('exports current %s source settings with source filtering rather than named file values', async apiId => {
        const mock = fixture(), active = mock.data[apiId].active.preset;
        Object.assign(active, { preset: ['sysprompt', 'reasoning'].includes(apiId) ? undefined : 'Alpha', name: 'Ignored native name', enabled: true, bind_to_context: true, seed: 42, auto_parse: true, derived: true, content: 'Active content', input_sequence: '<active>', story_string: 'Active story', use_stop_strings: 'truthy', names_as_stop_strings: 0, story_string_depth: 0, future: { retained: ['opaque'] } });
        const module = frame(createExtensionResourceReader(mock.api)); await module.initialize();
        const manager = module.getPresetManager(apiId), before = mock.calls.length;
        const exported = manager.getPresetSettings('Export only'), implicit = manager.getPresetSettings();
        expect(exported.name).toBe('Export only');
        expect(implicit.name).toBe(['sysprompt', 'reasoning'].includes(apiId) ? undefined : 'Alpha');
        for (const key of ['preset', 'enabled', 'bind_to_context', 'seed', 'auto_parse', 'derived']) expect(exported).not.toHaveProperty(key);
        if (apiId === 'context') {
            expect(exported).toEqual({ name: 'Export only', story_string: 'Active story', example_separator: undefined, chat_start: undefined, use_stop_strings: true, names_as_stop_strings: false, story_string_position: undefined, story_string_depth: 0, story_string_role: undefined, always_force_name2: true, trim_sentences: false, single_line: true });
            exported.story_string = 'local'; expect(manager.getPresetSettings().story_string).toBe('Active story');
        } else {
            expect(exported).toMatchObject({ content: 'Active content', future: { retained: ['opaque'] }, extensions: { demo: { source: 'active' } } });
            exported.future.retained.push('local'); expect(manager.getPresetSettings().future.retained).toEqual(['opaque']);
        }
        expect(manager.getCompletionPresetByName('Alpha').extensions.demo.source).toBe('file');
        expect(JSON.stringify(exported)).not.toContain('private'); expect(mock.calls).toHaveLength(before);
    });
    test('retains the generic source OpenAI serializer empty result without returning private or active settings', async () => {
        const mock = fixture(), module = frame(createExtensionResourceReader(mock.api)); await module.initialize();
        expect(module.getPresetManager('openai').getPresetSettings('Export only')).toEqual({});
        expect(module.getPresetManager('openai').getPresetList().settings.temp_openai).toBe(0.8);
    });
});

describe('approved source preset selection', () => {
    test.each(['Alpha', 'Beta # %'])('awaits the inspected option for %s and returns void without changing detached settings', async name => {
        const mock = fixture(), calls = []; let complete;
        const module = frame(createExtensionResourceReader(mock.api), { selectPreset: target => { calls.push(target); return new Promise(resolve => { complete = resolve; }); } });
        await module.initialize();
        const manager = module.getPresetManager('openai'), before = manager.getPresetList();
        let settled = false;
        const selecting = manager.selectPreset(manager.findPreset(name)).then(value => { settled = true; return value; });
        expect(calls).toEqual([name]);
        await Promise.resolve(); expect(settled).toBe(false);
        complete(false);
        await expect(selecting).resolves.toBeUndefined();
        expect(manager.getPresetList()).toEqual(before);
        expect(manager.getSelectedPresetName()).toBe('Alpha');
    });
    test.each([undefined, null, 0, 1, '', '-1', '01', '1.0', '2', 'Beta # %'])('rejects unknown option %p before dispatch', async value => {
        const mock = fixture(), calls = [];
        const module = frame(createExtensionResourceReader(mock.api), { selectPreset: name => calls.push(name) });
        await module.initialize();
        await expect(module.getPresetManager('openai').selectPreset(value)).rejects.toThrow('inspected OpenAI option');
        expect(calls).toEqual([]);
    });
    test('does not grant keyed API selection and propagates a lost selection receipt without replay', async () => {
        const mock = fixture(), calls = [], failure = Error('Selection outcome unknown; do not replay.');
        const module = frame(createExtensionResourceReader(mock.api), { selectPreset: async name => { calls.push(name); throw failure; } });
        await module.initialize();
        await expect(module.getPresetManager('context').selectPreset('Alpha')).rejects.toThrow('not bound');
        await expect(module.getPresetManager('openai').selectPreset('1')).rejects.toBe(failure);
        expect(calls).toEqual(['Beta # %']);
    });
    test.each(['context', 'instruct', 'sysprompt', 'reasoning'].flatMap(apiId => ['Alpha', 'Beta # %'].map(name => [apiId, name])))('selects exact %s option %s with bound revisions and awaits void', async (apiId, name) => {
        const mock = fixture(), calls = [], pending = Promise.withResolvers();
        const module = frame(createExtensionResourceReader(mock.api), { selectTemplate: async args => { calls.push(args); await pending.promise; } });
        await module.initialize();
        const manager = module.getPresetManager(apiId), before = manager.getPresetList();
        for (const invalid of [null, 0, '0', name.toLowerCase(), 'Missing']) await expect(manager.selectPreset(invalid)).rejects.toThrow('inspected exact option');
        await expect(module.withPresetChange('Alpha', () => manager.selectPreset(name))).rejects.toThrow('staged preset-change');
        expect(calls).toEqual([]);
        let settled = false;
        const selecting = manager.selectPreset(manager.findPreset(name)).then(result => { settled = true; return result; });
        await Promise.resolve(); expect(settled).toBe(false);
        expect(calls).toEqual([{ kind: apiId, name, revisions: (apiId === 'context' || apiId === 'instruct' ? ['context', 'instruct'] : [apiId]).map(kind => ({ kind, revision: name === 'Alpha' ? 'rev-a' : 'rev-b', activeRevision: `active-${kind}` })) }]);
        pending.resolve(); await expect(selecting).resolves.toBeUndefined();
        expect(manager.getPresetList()).toEqual(before);
    });
});

describe('file-only source preset saves', () => {
    const apiIds = ['openai', 'context', 'instruct', 'sysprompt', 'reasoning'];
    test.each(apiIds.flatMap(apiId => ['Alpha', 'Beta # %', 'New source # %'].map(name => [apiId, name])))('saves %s file %s with both inspected revisions, awaits void and leaves all local views unchanged', async (apiId, name) => {
        const mock = fixture(), pending = Promise.withResolvers();
        const realm = sourceSaveRealm(async (_operation, args) => {
            await pending.promise;
            return { kind: args.kind, name: args.name, revision: 'saved-revision', requiresReview: true, fresh: true };
        });
        const module = frame(createExtensionResourceReader(mock.api), { saveSourcePreset: realm.adapter.saveSourcePreset });
        await module.initialize();
        const manager = module.getPresetManager(apiId), before = manager.getPresetList(), detached = manager.getCompletionPresetByName('Alpha');
        const originalData = structuredClone(mock.data), input = { name, content: 'Source content', temperature: '0.41', extensions: { unrelated: { retained: [1, 2] } } }, originalInput = structuredClone(input);
        let settled = false;
        const writing = manager.savePreset(name, input, { skipUpdate: true }).then(value => { settled = true; return value; });
        await Promise.resolve(); expect(settled).toBe(false);
        const kind = apiId === 'openai' ? 'chat-completion' : apiId;
        expect(realm.calls).toEqual([['presets.source.save', { kind, name, expectedRevision: name === 'Alpha' ? 'rev-a' : name === 'Beta # %' ? 'rev-b' : null, expectedActiveRevision: `active-${kind}`, preset: originalInput }]]);
        expect(realm.calls[0][1].preset).not.toBe(input);
        expect(realm.calls[0][1].preset.extensions).not.toBe(input.extensions);
        expect(manager.getPresetList()).toEqual(before);
        pending.resolve(); await expect(writing).resolves.toBeUndefined();
        expect(manager.getPresetList()).toEqual(before);
        expect(manager.getCompletionPresetByName('Alpha')).toEqual(detached);
        expect(manager.getSelectedPresetName()).toBe('Alpha');
        expect(input).toEqual(originalInput); expect(mock.data).toEqual(originalData);
        if (name.startsWith('New')) expect(manager.findPreset(name)).toBeUndefined();
        await expect(manager.savePreset(name, input, { skipUpdate: true })).rejects.toThrow('new approval');
        expect(realm.calls).toHaveLength(1);
    });
    test.each(apiIds.flatMap(apiId => [null, undefined].map(value => [apiId, value])))('serializes current %s source settings for nullish input %p rather than copying the named file', async (apiId, value) => {
        const mock = fixture(), kind = apiId === 'openai' ? 'chat-completion' : apiId;
        Object.assign(mock.data[kind].active.preset, { preset: 'Alpha', story_string: 'Current story', input_sequence: 'Current input', content: 'Current content', enabled: true });
        const realm = sourceSaveRealm(), module = frame(createExtensionResourceReader(mock.api), { saveSourcePreset: realm.adapter.saveSourcePreset });
        await module.initialize();
        const manager = module.getPresetManager(apiId), expected = JSON.parse(JSON.stringify(manager.getPresetSettings('New current'))), before = manager.getPresetList();
        await expect(manager.savePreset('New current', value, { skipUpdate: true })).resolves.toBeUndefined();
        expect(realm.calls).toEqual([['presets.source.save', { kind, name: 'New current', expectedRevision: null, expectedActiveRevision: `active-${kind}`, preset: expected }]]);
        if (apiId === 'openai') expect(expected).toEqual({});
        else expect(expected).toMatchObject({ name: 'New current', ...(apiId === 'context' ? { story_string: 'Current story' } : { content: 'Current content' }) });
        expect(manager.getPresetList()).toEqual(before);
        expect(realm.calls[0][1].preset).not.toHaveProperty('enabled');
    });
    test('saves ordinary cross-realm JSON through the manager and browser facade', async () => {
        const mock = fixture(), realm = sourceSaveRealm(), module = frame(createExtensionResourceReader(mock.api), { saveSourcePreset: realm.adapter.saveSourcePreset });
        await module.initialize();
        const preset = runInNewContext('({ content: "Foreign realm", nested: { values: [null, true, 2] } })');
        await expect(module.getPresetManager('context').savePreset('New foreign', preset, { skipUpdate: true })).resolves.toBeUndefined();
        expect(realm.calls).toEqual([['presets.source.save', { kind: 'context', name: 'New foreign', expectedRevision: null, expectedActiveRevision: 'active-context', preset }]]);
    });
    test.each(apiIds)('rejects invalid option shapes and staged %s saves before dispatch', async apiId => {
        const mock = fixture(), realm = sourceSaveRealm(), module = frame(createExtensionResourceReader(mock.api), { saveSourcePreset: realm.adapter.saveSourcePreset });
        await module.initialize(); const manager = module.getPresetManager(apiId);
        const getter = Object.defineProperty({}, 'skipUpdate', { enumerable: true, get() { throw Error('Options getter must not run'); } });
        for (const options of [null, false, 1, 'true', [], () => {}, new Date(), { skipUpdate: null }, { skipUpdate: 1 }, { skipUpdate: true, extra: true }, { [Symbol('extra')]: true }, getter]) await expect(manager.savePreset('Alpha', {}, options)).rejects.toThrow('options');
        await expect(module.withPresetChange('Beta # %', async () => { await Promise.resolve(); await manager.savePreset('Alpha', {}, { skipUpdate: true }); })).rejects.toThrow('staged preset-change');
        await expect(module.withPresetChange('Beta # %', () => manager.savePreset('Alpha', {}))).rejects.toThrow('staged preset-change');
        expect(realm.calls).toEqual([]);
        await expect(manager.savePreset('Alpha', {}, { skipUpdate: true })).resolves.toBeUndefined();
    });
    test('rejects invalid names, non-JSON graphs, credential fields and unconfirmed instruct extraction without consuming approval', async () => {
        const cycle = {}; cycle.child = cycle;
        const deep = {}; let node = deep; for (let index = 0; index < 65; index++) node = node.child = {};
        const getter = Object.defineProperty({}, 'content', { enumerable: true, get() { throw Error('Accessor must not run'); } });
        const invalid = [[], false, 1, 'text', { value: undefined }, { value: NaN }, { value: Infinity }, { value: () => {} }, { value: 1n }, { value: Symbol('private') }, { [Symbol('key')]: 1 }, cycle, getter, new Date(), { slots: Array(2) }, { slots: Array(200_001).fill(null) }, deep, { content: 'é'.repeat(524_288) }, { extensions: { api_key: 'secret' } }, { url: 'https://user:password@example.test/path' }, JSON.parse('{"constructor":{}}'), JSON.parse('{"__proto__":{}}')];
        const mock = fixture(), realm = sourceSaveRealm(), module = frame(createExtensionResourceReader(mock.api), { saveSourcePreset: realm.adapter.saveSourcePreset });
        await module.initialize(); const manager = module.getPresetManager('context');
        for (const name of [undefined, null, '', ' ', 'in_use', ' Alpha', 'Alpha ', '../escape', 'a/b', 'a\\b', 'a:b', 'a\u0000b', 'trailing.', 'é'.repeat(101)]) await expect(manager.savePreset(name, {}, { skipUpdate: true })).rejects.toThrow('name is invalid');
        for (const preset of invalid) await expect(manager.savePreset('Alpha', preset, { skipUpdate: true })).rejects.toThrow();
        await expect(module.getPresetManager('instruct').savePreset('Alpha', { system_prompt: 'Embedded prompt' }, { skipUpdate: true })).rejects.toThrow('confirmation and extraction');
        expect(realm.calls).toEqual([]);
        await expect(manager.savePreset('Alpha', { content: 'Valid' }, { skipUpdate: true })).resolves.toBeUndefined();
    });
    test.each(['file', 'active'])('requires the inspected %s revision before dispatch', async missing => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), calls = [];
        if (missing === 'file') delete snapshot.catalogs[0].presets[0].revision;
        else snapshot.catalogs[0].activeRevision = '';
        const module = frame(async () => snapshot, { saveSourcePreset: args => calls.push(args) }); await module.initialize();
        await expect(module.getPresetManager('openai').savePreset('Alpha', {}, { skipUpdate: true })).rejects.toThrow('inspected file and active revisions');
        expect(calls).toEqual([]);
    });
    test.each([false, null, '', 0])('preserves falsy instruct system_prompt %p without inventing extraction', async system_prompt => {
        const mock = fixture(), realm = sourceSaveRealm(), module = frame(createExtensionResourceReader(mock.api), { saveSourcePreset: realm.adapter.saveSourcePreset });
        await module.initialize();
        await expect(module.getPresetManager('instruct').savePreset('New', { system_prompt }, { skipUpdate: true })).resolves.toBeUndefined();
        expect(realm.calls[0][1].preset).toEqual({ system_prompt });
    });
    test('validates direct facade arguments and bounded JSON before consuming the realm', async () => {
        const realm = sourceSaveRealm(), args = { kind: 'context', name: 'New', expectedRevision: null, expectedActiveRevision: 'active-revision', preset: { story_string: 'Valid' } };
        const deep = {}; let node = deep; for (let index = 0; index < 65; index++) node = node.child = {};
        for (const patch of [{ kind: 'unknown' }, { name: '../escape' }, { expectedRevision: undefined }, { expectedActiveRevision: '' }, { extra: true }, { preset: [] }, { preset: { value: undefined } }, { preset: { extensions: { secret: 'private' } } }, { preset: JSON.parse('{"prototype":{}}') }, { preset: { content: 'x'.repeat(1_048_576) } }, { preset: { values: Array(200_001).fill(null) } }, { preset: deep }, { kind: 'instruct', preset: { system_prompt: 'Unconfirmed' } }]) await expect(realm.adapter.saveSourcePreset({ ...args, ...patch })).rejects.toThrow();
        await expect(realm.adapter.saveSourcePreset({ ...args, preset: { content: 'https://user:password@example.test/path' } })).rejects.toThrow('credentials');
        await expect(realm.adapter.saveSourcePreset({ ...args, preset: { custom_url: 'https://private.example' } })).rejects.toThrow('private');
        await expect(realm.adapter.saveSourcePreset({ ...args, name: 'in_use' })).rejects.toThrow('name is invalid');
        await expect(realm.adapter.saveSourcePreset({ ...args, settings: {} })).rejects.toThrow('exact JSON arguments');
        expect(realm.calls).toEqual([]);
        await expect(realm.adapter.saveSourcePreset(args)).resolves.toBeUndefined();
    });
    test.each(['lost', 'duplicate', 'wrong-kind', 'wrong-name', 'missing-revision', 'not-reviewed', 'extra-field'])('rejects %s source-save receipts and never replays a dispatched save', async failure => {
        const unknown = Error('Source save outcome unknown');
        const realm = sourceSaveRealm(async (_operation, args) => {
            if (failure === 'lost') throw unknown;
            return { kind: args.kind, name: args.name, revision: 'saved', requiresReview: true, fresh: true, ...({ duplicate: { fresh: false }, 'wrong-kind': { kind: 'context' }, 'wrong-name': { name: 'Other' }, 'missing-revision': { revision: null }, 'not-reviewed': { requiresReview: false }, 'extra-field': { unexpected: true } }[failure]) };
        });
        const mock = fixture(), module = frame(createExtensionResourceReader(mock.api), { saveSourcePreset: realm.adapter.saveSourcePreset }); await module.initialize();
        const manager = module.getPresetManager('openai'), before = manager.getPresetList();
        const writing = manager.savePreset('Alpha', { temperature: 0.2 }, { skipUpdate: true });
        if (failure === 'lost') await expect(writing).rejects.toBe(unknown);
        else await expect(writing).rejects.toThrow('no verified receipt');
        await expect(manager.savePreset('Alpha', {}, { skipUpdate: true })).rejects.toThrow('new approval');
        expect(realm.calls).toHaveLength(1); expect(manager.getPresetList()).toEqual(before);
    });
    test('retires the facade before dispatch so a synchronous reentrant source save cannot run', async () => {
        let reentrant;
        const args = { kind: 'reasoning', name: 'New', expectedRevision: null, expectedActiveRevision: 'active-revision', preset: {} };
        const realm = sourceSaveRealm(async () => {
            reentrant = expect(realm.adapter.saveSourcePreset(args)).rejects.toThrow('new approval');
            return { kind: args.kind, name: args.name, revision: 'saved', requiresReview: true, fresh: true };
        });
        await realm.adapter.saveSourcePreset(args); await reentrant;
        expect(realm.calls).toHaveLength(1);
    });
});

describe('source preset update and Save As', () => {
    async function wrappers({ apiId = 'sysprompt', result = 'New saved', popup, save } = {}) {
        const mock = fixture(), calls = [], popups = [], toasts = []; let active = true;
        for (const kind of kinds) Object.assign(mock.data[kind].active.preset, { content: 'Current content', story_string: 'Current story', input_sequence: '<current-user>', prefix: '<current-think>', enabled: false });
        const module = frame(createExtensionResourceReader(mock.api), {
            isPresetActive: () => active,
            saveSourcePreset: async args => { calls.push(args); await save?.(args); },
            popup: { Popup: { show: { input(...args) { popups.push(args); return popup ? popup(...args) : Promise.resolve(result); } } } },
        }, { toastr: { success: message => toasts.push(message) } });
        await module.initialize();
        return { module, manager: module.getPresetManager(apiId), calls, popups, toasts, revoke: () => { active = false; } };
    }
    test.each(['openai', 'context', 'instruct', 'sysprompt', 'reasoning'].flatMap(apiId => [undefined, false, true].map(skip => [apiId, skip])))('updates current %s settings with skipUpdate=%p instead of copying the named file', async (apiId, skip) => {
        const pending = Promise.withResolvers(), f = await wrappers({ apiId, save: () => pending.promise });
        const before = f.manager.getPresetList(); let settled = false;
        const writing = (skip === undefined ? f.manager.updatePreset() : f.manager.updatePreset({ skipUpdate: skip })).then(result => { settled = true; return result; });
        await Promise.resolve(); expect(settled).toBe(false); expect(f.toasts).toEqual([]);
        const kind = apiId === 'openai' ? 'chat-completion' : apiId;
        expect(f.calls).toHaveLength(1);
        expect(f.calls[0]).toMatchObject({ kind, name: 'Alpha', expectedRevision: 'rev-a', expectedActiveRevision: `active-${kind}` });
        expect(Object.hasOwn(f.calls[0], 'select')).toBe(skip !== true);
        if (apiId === 'openai') expect(f.calls[0].preset).toEqual({});
        else expect(f.calls[0].preset).toMatchObject({ name: 'Alpha', ...(apiId === 'context' ? { story_string: 'Current story' } : { content: 'Current content', temperature: 0.8 }) });
        expect(f.calls[0].preset).not.toHaveProperty('enabled');
        pending.resolve(); await expect(writing).resolves.toBeUndefined();
        expect(f.manager.getPresetList()).toEqual(before);
        expect(f.toasts).toEqual([apiId === 'openai' ? 'Preset updated' : 'Template updated']);
    });
    test.each(['openai', 'context', 'instruct', 'sysprompt', 'reasoning'].flatMap(apiId => ['New saved', 'Beta # %'].map(result => [apiId, result])))('saves current %s settings as the entered name %s with the inspected target revision', async (apiId, result) => {
        const f = await wrappers({ apiId, result });
        await expect(f.manager.savePresetAs()).resolves.toBeUndefined();
        expect(f.popups).toEqual([[apiId === 'openai' ? 'Preset name:' : 'Template name:', apiId === 'openai' ? '<h4>Hint: Use a character/group name to bind preset to a specific chat.</h4>' : '', 'Alpha']]);
        expect(f.calls).toHaveLength(1);
        expect(f.calls[0]).toMatchObject({ kind: apiId === 'openai' ? 'chat-completion' : apiId, name: result, expectedRevision: result === 'Beta # %' ? 'rev-b' : null, select: true });
        if (apiId === 'openai') expect(f.calls[0].preset).toEqual({});
        else expect(f.calls[0].preset).toMatchObject({ name: result, ...(apiId === 'context' ? { story_string: 'Current story' } : { content: 'Current content' }) });
        expect(f.toasts).toEqual([apiId === 'openai' ? 'Preset saved' : 'Template saved']);
    });
    test.each([null, ''])('cancels Save As with %p without publishing or toasting success', async result => {
        const f = await wrappers({ result }); await expect(f.manager.savePresetAs()).resolves.toBeUndefined();
        expect(f.calls).toEqual([]); expect(f.toasts).toEqual([]);
    });
    test.each(['../escape', ' ', 'in_use'])('rejects invalid entered name %s without publishing', async result => {
        const f = await wrappers({ result }); await expect(f.manager.savePresetAs()).rejects.toThrow('name is invalid');
        expect(f.calls).toEqual([]); expect(f.toasts).toEqual([]);
    });
    test('rejects late Save As confirmation after revocation and never dispatches a second save', async () => {
        const pending = Promise.withResolvers(), f = await wrappers({ popup: () => pending.promise });
        const saving = f.manager.savePresetAs(); f.revoke(); pending.resolve('New saved');
        await expect(saving).rejects.toThrow('new approval'); expect(f.calls).toEqual([]); expect(f.toasts).toEqual([]);
    });
    test('does not prompt from staged callbacks or while another source save is pending', async () => {
        const pending = Promise.withResolvers(), f = await wrappers({ save: () => pending.promise });
        await expect(f.module.withPresetChange('Beta # %', () => f.manager.savePresetAs())).rejects.toThrow('staged preset-change');
        const saving = f.manager.updatePreset();
        await expect(f.manager.savePresetAs()).rejects.toThrow('already pending'); expect(f.popups).toEqual([]);
        pending.resolve(); await saving;
    });
    test('propagates popup and publication errors without success notifications or automatic retry', async () => {
        const popupError = Error('Popup closed'), f = await wrappers({ popup: async () => { throw popupError; } });
        await expect(f.manager.savePresetAs()).rejects.toBe(popupError); expect(f.calls).toEqual([]); expect(f.toasts).toEqual([]);
        const unknown = Error('Publication unknown'), g = await wrappers({ save: async () => { throw unknown; } });
        await expect(g.manager.updatePreset()).rejects.toBe(unknown); expect(g.calls).toHaveLength(1); expect(g.toasts).toEqual([]);
    });
});

describe('instruct embedded system prompt migration', () => {
    test.each([true, false].flatMap(save => [true, undefined].map(skipUpdate => [save, skipUpdate])))('uses source deletion and one composite save for confirmation %p with skipUpdate %p', async (save, skipUpdate) => {
        const f = await migrationFixture({ result: save ? 1 : 0 }), input = { name: 'Alpha', system_prompt: '<img src=x onerror=alert(1)>', input_sequence: 'Input' };
        const original = structuredClone(input), before = f.manager.getPresetList();
        await expect(skipUpdate === undefined ? f.manager.savePreset('Alpha', input) : f.manager.savePreset('Alpha', input, { skipUpdate })).resolves.toBeUndefined();
        expect(input).toEqual({ name: 'Alpha', input_sequence: 'Input' });
        expect(f.realm.calls).toEqual([['presets.source.save', {
            kind: 'instruct', name: 'Alpha', expectedRevision: 'rev-a', expectedActiveRevision: 'active-instruct', preset: original,
            ...(!skipUpdate ? { select: true, revisions: ['context', 'instruct'].map(kind => ({ kind, revision: 'rev-a', activeRevision: `active-${kind}` })) } : {}),
            systemPromptMigration: save ? { save: true, revision: null, activeRevision: 'active-sysprompt' } : { save: false },
        }]]);
        const [content, type, value, options] = f.popups[0];
        expect(type).toBe(2); expect(value).toBe(''); expect(options).toEqual({ okButton: 'Yes', cancelButton: 'No' });
        expect(content.children[1].textContent).toContain('"[Migrated] Alpha"');
        expect(content.children[1].textContent).toContain('No discards it and leaves the current system prompt unchanged');
        const textarea = content.children.find(node => node.tagName === 'textarea');
        expect(textarea.value).toBe(original.system_prompt); expect(textarea.readOnly).toBe(true);
        expect(f.manager.getPresetList()).toEqual(before);
        expect(f.realm.adapter.isActive()).toBe(false);
    });
    test('shows the saved matching-content name and keeps every original inspected revision across popup drift', async () => {
        const snapshot = await createExtensionResourceReader(fixture().api)('presets.snapshot', {}), resume = Promise.withResolvers();
        const sys = snapshot.catalogs.find(item => item.kind === 'sysprompt');
        sys.presets.push({ name: '[Migrated] Alpha', revision: 'migration-original', preset: { name: '[Migrated] Alpha', content: 'Matching' } });
        const f = await migrationFixture({ snapshot, popup: () => resume.promise }), input = { system_prompt: 'Matching' };
        const writing = f.manager.savePreset('Alpha', input);
        expect(f.popups[0][0].children.some(node => node.textContent?.includes('matching content already exists: "[Migrated] Alpha"'))).toBe(true);
        expect(input.system_prompt).toBe('Matching'); expect(f.realm.calls).toEqual([]);
        for (const item of snapshot.catalogs) { item.activeRevision = 'drift'; for (const row of item.presets) row.revision = 'drift'; }
        resume.resolve(1); await writing;
        expect(f.realm.calls[0][1]).toMatchObject({ expectedRevision: 'rev-a', expectedActiveRevision: 'active-instruct', systemPromptMigration: { save: true, revision: 'migration-original', activeRevision: 'active-sysprompt' } });
        expect(f.realm.calls[0][1].revisions).toEqual(['context', 'instruct'].map(kind => ({ kind, revision: 'rev-a', activeRevision: `active-${kind}` })));
    });
    test.each([false, null, '', 0])('leaves falsey embedded value %p on the original and transport without prompting', async system_prompt => {
        const f = await migrationFixture(), input = { system_prompt };
        await f.manager.savePreset('Alpha', input, { skipUpdate: true });
        expect(input).toEqual({ system_prompt }); expect(f.popups).toEqual([]);
        expect(f.realm.calls[0][1].preset).toEqual(input); expect(f.realm.calls[0][1]).not.toHaveProperty('systemPromptMigration');
    });
    test.each([null, undefined])('does not confirm nullish settings fallback %p and fails closed for its embedded prompt', async input => {
        const snapshot = await createExtensionResourceReader(fixture().api)('presets.snapshot', {});
        snapshot.catalogs.find(item => item.kind === 'instruct').settings.system_prompt = 'Current embedded';
        const f = await migrationFixture({ snapshot });
        await expect(f.manager.savePreset('Alpha', input, { skipUpdate: true })).rejects.toThrow('confirmation and extraction');
        expect(f.popups).toEqual([]); expect(f.realm.calls).toEqual([]);
    });
    test('rejects invalid options and unsafe input before showing confirmation', async () => {
        const f = await migrationFixture(), input = { system_prompt: 'Embedded' };
        for (const options of [null, { skipUpdate: 'true' }, { extra: true }, Object.defineProperty({}, 'skipUpdate', { get() { throw Error('Must not run'); } })]) await expect(f.manager.savePreset('Alpha', input, options)).rejects.toThrow('options');
        await expect(f.manager.savePreset('Alpha', { ...input, value: undefined })).rejects.toThrow('JSON');
        expect(f.popups).toEqual([]); expect(f.realm.calls).toEqual([]); expect(input.system_prompt).toBe('Embedded');
    });
    test.each([1, 0])('validates the migrated filename only when importing after choice %p', async result => {
        const f = await migrationFixture({ result }), input = { system_prompt: 'Embedded' }, name = 'x'.repeat(190);
        const writing = f.manager.savePreset(name, input, { skipUpdate: true });
        if (result) {
            await expect(writing).rejects.toThrow('name is invalid');
            expect(input.system_prompt).toBe('Embedded'); expect(f.realm.calls).toEqual([]);
        } else {
            await expect(writing).resolves.toBeUndefined();
            expect(input).toEqual({}); expect(f.realm.calls[0][1].systemPromptMigration).toEqual({ save: false });
        }
        expect(f.popups).toHaveLength(1);
    });
    test.each(['file', 'active'].flatMap(missing => [1, 0].map(result => [missing, result])))('uses original missing %s sysprompt revision with choice %p without refreshing after the popup', async (missing, result) => {
        const snapshot = await createExtensionResourceReader(fixture().api)('presets.snapshot', {}), resume = Promise.withResolvers();
        const sys = snapshot.catalogs.find(item => item.kind === 'sysprompt');
        sys.presets.push({ name: '[Migrated] Alpha', revision: 'inspected', preset: { content: 'Other' } });
        if (missing === 'file') delete sys.presets.at(-1).revision; else sys.activeRevision = '';
        const f = await migrationFixture({ snapshot, popup: () => resume.promise }), input = { system_prompt: 'Embedded' };
        const writing = f.manager.savePreset('Alpha', input, { skipUpdate: true });
        sys.presets.at(-1).revision = 'late-revision'; sys.activeRevision = 'late-active';
        resume.resolve(result);
        if (result) {
            await expect(writing).rejects.toThrow('inspected file and active revisions');
            expect(f.realm.calls).toEqual([]); expect(input.system_prompt).toBe('Embedded');
        } else {
            await expect(writing).resolves.toBeUndefined();
            expect(f.realm.calls[0][1].systemPromptMigration).toEqual({ save: false }); expect(input).toEqual({});
        }
    });
    test('does not confirm or mutate while a managed preset save is pending', async () => {
        const mock = fixture(), resume = Promise.withResolvers(), popups = [];
        const adapter = installBrowserPresets({ addEventListener() {} }, { enabled: true, request: async () => { throw Error('Unexpected request'); }, saveAndLoad: () => resume.promise });
        const module = frame(createExtensionResourceReader(mock.api), { saveSourcePreset: adapter.saveSourcePreset, isPresetActive: adapter.isActive, popup: { POPUP_TYPE: { CONFIRM: 2 }, callGenericPopup: (...args) => { popups.push(args); return 1; } } }, migrationWindow());
        await module.initialize();
        const writing = adapter.saveSourcePreset({ kind: 'chat-completion', name: 'Alpha', expectedRevision: 'rev-a', expectedActiveRevision: 'active-chat-completion', preset: {}, select: true, revisions: [{ kind: 'chat-completion', revision: 'rev-a', activeRevision: 'active-chat-completion' }] });
        const input = { system_prompt: 'Embedded' };
        await expect(module.getPresetManager('instruct').savePreset('Alpha', input)).rejects.toThrow('new approval');
        expect(input.system_prompt).toBe('Embedded'); expect(popups).toEqual([]);
        resume.resolve(true); await writing;
    });
    test.each([1, 0])('fails source deletion on a frozen original after choice %p without sending a request', async result => {
        const f = await migrationFixture({ result }), input = Object.freeze({ system_prompt: 'Embedded' });
        await expect(f.manager.savePreset('Alpha', input)).rejects.toThrow('Cannot delete');
        expect(input.system_prompt).toBe('Embedded'); expect(f.realm.calls).toEqual([]);
        expect(f.realm.adapter.isActive()).toBe(true);
    });
    test('propagates a failed popup without mutation and releases the pending-save guard', async () => {
        const failure = Error('Popup failed'), f = await migrationFixture({ popup: () => { throw failure; } }), input = { system_prompt: 'Embedded' };
        await expect(f.manager.savePreset('Alpha', input)).rejects.toBe(failure);
        await expect(f.manager.savePreset('Alpha', input)).rejects.toBe(failure);
        expect(input.system_prompt).toBe('Embedded'); expect(f.realm.calls).toEqual([]); expect(f.popups).toHaveLength(2);
    });
    test('rejects synchronous popup reentry and all competing source saves while confirmation is pending', async () => {
        const resume = Promise.withResolvers(); let reentrant, f;
        f = await migrationFixture({ popup: () => { reentrant = expect(f.manager.savePreset('Alpha', { system_prompt: 'Other' })).rejects.toThrow('pending'); return resume.promise; } });
        const input = { system_prompt: 'Embedded' }, writing = f.manager.savePreset('Alpha', input);
        await reentrant;
        await expect(f.module.getPresetManager('context').savePreset('Alpha', {})).rejects.toThrow('pending');
        expect(f.popups).toHaveLength(1); expect(f.realm.calls).toEqual([]); expect(input.system_prompt).toBe('Embedded');
        resume.resolve(0); await writing; expect(f.realm.calls).toHaveLength(1);
    });
    test.each([1, 0])('fences late popup choice %p after revocation before deleting the caller template', async result => {
        const resume = Promise.withResolvers(), f = await migrationFixture({ popup: () => resume.promise }), input = { system_prompt: 'Embedded' };
        const writing = f.manager.savePreset('Alpha', input);
        f.realm.adapter.dispose(); resume.resolve(result);
        await expect(writing).rejects.toThrow('new approval');
        await expect(f.manager.savePreset('Alpha', input)).rejects.toThrow('new approval');
        expect(input.system_prompt).toBe('Embedded'); expect(f.realm.calls).toEqual([]); expect(f.popups).toHaveLength(1);
    });
    test('does not open a popup when its realm was already revoked', async () => {
        const f = await migrationFixture(), input = { system_prompt: 'Embedded' };
        f.realm.adapter.dispose();
        await expect(f.manager.savePreset('Alpha', input)).rejects.toThrow('new approval');
        expect(input.system_prompt).toBe('Embedded'); expect(f.popups).toEqual([]); expect(f.realm.calls).toEqual([]);
    });
});

describe('advanced source save and selection', () => {
    const advanced = ['context', 'instruct', 'sysprompt', 'reasoning'];
    const revisionsFor = (kind, revision = 'rev-b') => (kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind]).map(kind => ({ kind, revision, activeRevision: `active-${kind}` }));
    test.each(advanced.flatMap(kind => [undefined, {}, { skipUpdate: false }, { skipUpdate: undefined }].flatMap(options => ['supplied', null, undefined].map(input => [kind, options, input]))))('combines %s save and selection with options %p and input %p in one awaited dispatch', async (kind, options, input) => {
        const mock = fixture(), pending = Promise.withResolvers();
        Object.assign(mock.data[kind].active.preset, { preset: 'Alpha', story_string: 'Current story', input_sequence: 'Current input', content: 'Current content', enabled: true });
        const realm = sourceSaveRealm(async (_operation, args) => {
            await pending.promise;
            return { kind: args.kind, name: args.name, revision: 'saved', requiresReview: true, fresh: true };
        });
        const module = frame(createExtensionResourceReader(mock.api), { saveSourcePreset: realm.adapter.saveSourcePreset });
        await module.initialize();
        const manager = module.getPresetManager(kind), before = manager.getPresetList(), original = structuredClone(mock.data);
        const preset = input === 'supplied' ? { content: 'Supplied', nested: { values: [null, true] } } : input;
        const expected = input === 'supplied' ? structuredClone(preset) : JSON.parse(JSON.stringify(manager.getPresetSettings('Beta # %')));
        let settled = false;
        const writing = (options === undefined ? manager.savePreset('Beta # %', preset) : manager.savePreset('Beta # %', preset, options)).then(value => { settled = true; return value; });
        await Promise.resolve(); expect(settled).toBe(false);
        expect(realm.calls).toEqual([['presets.source.save', { kind, name: 'Beta # %', expectedRevision: 'rev-b', expectedActiveRevision: `active-${kind}`, preset: expected, select: true, revisions: revisionsFor(kind) }]]);
        if (input === 'supplied') {
            expect(realm.calls[0][1].preset).not.toBe(preset);
            preset.nested.values.push('later mutation');
            expect(realm.calls[0][1].preset).toEqual(expected);
        } else {
            expect(expected).toMatchObject({ name: 'Beta # %', ...(kind === 'context' ? { story_string: 'Current story' } : { content: 'Current content' }) });
            expect(expected).not.toHaveProperty('enabled');
        }
        pending.resolve(); await expect(writing).resolves.toBeUndefined();
        expect(manager.getPresetList()).toEqual(before);
        expect(manager.getSelectedPresetName()).toBe('Alpha');
        expect(mock.data).toEqual(original);
        await expect(manager.savePreset('Beta # %', {})).rejects.toThrow('new approval');
        expect(realm.calls).toHaveLength(1);
    });
    test.each(['context', 'instruct'].flatMap(kind => ['both-missing', 'paired-missing', 'target-missing'].map(missing => [kind, missing])))('binds nullable same-name file revisions for %s creation with %s', async (kind, missing) => {
        const mock = fixture(), paired = kind === 'context' ? 'instruct' : 'context', name = missing === 'both-missing' ? 'New' : 'Beta # %';
        if (missing !== 'both-missing') mock.data[missing === 'paired-missing' ? paired : kind].catalog.presets.pop();
        const realm = sourceSaveRealm(), module = frame(createExtensionResourceReader(mock.api), { saveSourcePreset: realm.adapter.saveSourcePreset });
        await module.initialize();
        await expect(module.getPresetManager(kind).savePreset(name, { content: 'Create' })).resolves.toBeUndefined();
        const revisions = revisionsFor(kind).map(row => ({ ...row, revision: missing === 'both-missing' || row.kind === (missing === 'paired-missing' ? paired : kind) ? null : 'rev-b' }));
        expect(realm.calls).toEqual([['presets.source.save', { kind, name, expectedRevision: revisions.find(row => row.kind === kind).revision, expectedActiveRevision: `active-${kind}`, preset: { content: 'Create' }, select: true, revisions }]]);
    });
    test.each(advanced.flatMap(kind => (kind === 'context' || kind === 'instruct' ? [kind, kind === 'context' ? 'instruct' : 'context'] : [kind]).flatMap(missingKind => ['file', 'active'].map(missing => [kind, missingKind, missing]))))('rejects %s saves with missing %s %s revision before dispatch', async (kind, missingKind, missing) => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), realm = sourceSaveRealm();
        const item = snapshot.catalogs.find(item => item.kind === missingKind);
        if (missing === 'file') delete item.presets[0].revision;
        else item.activeRevision = '';
        const module = frame(async () => snapshot, { saveSourcePreset: realm.adapter.saveSourcePreset }); await module.initialize();
        await expect(module.getPresetManager(kind).savePreset('Alpha', {})).rejects.toThrow('inspected file and active revisions');
        expect(realm.calls).toEqual([]);
    });
    test.each([undefined, {}, { skipUpdate: false }, { skipUpdate: undefined }].flatMap(options => ['supplied', null, undefined].map(input => [options, input])))('routes default OpenAI saves with options %p and input %p through one managed invocation', async (options, input) => {
        const mock = fixture(), calls = [], pending = Promise.withResolvers();
        const adapter = installBrowserPresets({ addEventListener() {} }, { enabled: true,
            request: async (...args) => { throw Error(`Unexpected plain resource request: ${args[0]}`); },
            saveAndLoad: async args => { calls.push(args); await pending.promise; return true; },
        });
        const sourceCalls = [], module = frame(createExtensionResourceReader(mock.api), { saveSourcePreset: args => { sourceCalls.push(args); return adapter.saveSourcePreset(args); } });
        await module.initialize();
        const manager = module.getPresetManager(), before = manager.getPresetList();
        const preset = input === 'supplied' ? { temperature: 0.4, opaque: { retained: [null, true] } } : input;
        const expected = input === 'supplied' ? structuredClone(preset) : {};
        let settled = false;
        const writing = manager.savePreset('Alpha', preset, options).then(value => { settled = true; return value; });
        await Promise.resolve(); expect(settled).toBe(false);
        expect(sourceCalls).toEqual([{ kind: 'chat-completion', name: 'Alpha', expectedRevision: 'rev-a', expectedActiveRevision: 'active-chat-completion', preset: expected, select: true, revisions: [{ kind: 'chat-completion', revision: 'rev-a', activeRevision: 'active-chat-completion' }] }]);
        expect(calls).toEqual([{ name: 'Alpha', expectedRevision: 'rev-a', expectedActiveRevision: 'active-chat-completion', preset: expected }]);
        if (input === 'supplied') { preset.opaque.retained.push('late'); expect(calls[0].preset).toEqual(expected); }
        pending.resolve(); await expect(writing).resolves.toBeUndefined();
        expect(manager.getPresetList()).toEqual(before); expect(manager.getSelectedPresetName()).toBe('Alpha');
        await expect(manager.savePreset('Alpha', {})).rejects.toThrow('new approval');
        expect(calls).toHaveLength(1);
    });
    test('fails OpenAI default save explicitly when the managed adapter is unavailable, without a plain source request', async () => {
        const mock = fixture(), realm = sourceSaveRealm(), module = frame(createExtensionResourceReader(mock.api), { saveSourcePreset: realm.adapter.saveSourcePreset }); await module.initialize();
        const manager = module.getPresetManager('openai');
        for (const options of [undefined, {}, { skipUpdate: false }, { skipUpdate: undefined }]) await expect(manager.savePreset('Alpha', {}, options)).rejects.toThrow('unavailable');
        expect(realm.calls).toEqual([]);
        await expect(manager.savePreset('Alpha', {}, { skipUpdate: true })).resolves.toBeUndefined();
        expect(realm.calls[0][1]).not.toHaveProperty('select');
        expect(realm.calls[0][1]).not.toHaveProperty('revisions');
    });
    test('accepts cross-realm JSON options and supplied presets for combined saves', async () => {
        const mock = fixture(), realm = sourceSaveRealm(), module = frame(createExtensionResourceReader(mock.api), { saveSourcePreset: realm.adapter.saveSourcePreset }); await module.initialize();
        const { preset, options } = runInNewContext('({ preset: { content: "Foreign", nested: [null, 2] }, options: { skipUpdate: false } })');
        await expect(module.getPresetManager('reasoning').savePreset('New', preset, options)).resolves.toBeUndefined();
        expect(realm.calls).toEqual([['presets.source.save', { kind: 'reasoning', name: 'New', expectedRevision: null, expectedActiveRevision: 'active-reasoning', preset, select: true, revisions: revisionsFor('reasoning', null) }]]);
    });
    test('rejects malformed direct selection contracts locally without consuming the realm', async () => {
        const realm = sourceSaveRealm(), args = { kind: 'context', name: 'Beta # %', expectedRevision: 'rev-b', expectedActiveRevision: 'active-context', preset: {}, select: true, revisions: revisionsFor('context') };
        const target = args.revisions[0], paired = args.revisions[1];
        const getter = Object.defineProperty({}, 'kind', { enumerable: true, get() { throw Error('Revision getter must not run'); } });
        for (const patch of [
            { select: false }, { select: undefined }, { kind: 'chat-completion' }, { extra: true }, { revisions: undefined }, { revisions: {} }, { revisions: [] },
            { revisions: [target] }, { revisions: [paired] }, { revisions: [target, target] }, { revisions: [target, paired, paired] },
            { revisions: [{ ...target, kind: 'reasoning' }, paired] }, { revisions: [{ ...target, revision: null }, paired] }, { revisions: [{ ...target, activeRevision: 'different' }, paired] },
            { revisions: [target, { ...paired, revision: undefined }] }, { revisions: [target, { ...paired, revision: '' }] }, { revisions: [target, { ...paired, activeRevision: '' }] },
            { revisions: [target, { ...paired, extra: true }] }, { revisions: [target, { ...paired, [Symbol('extra')]: true }] }, { revisions: [getter, paired] },
        ]) await expect(realm.adapter.saveSourcePreset({ ...args, ...patch })).rejects.toThrow();
        const { revisions, ...withoutRevisions } = args, { select, ...withoutSelect } = args;
        await expect(realm.adapter.saveSourcePreset(withoutRevisions)).rejects.toThrow('exact JSON arguments');
        await expect(realm.adapter.saveSourcePreset(withoutSelect)).rejects.toThrow('exact JSON arguments');
        const sparse = Array(2); sparse[0] = target;
        await expect(realm.adapter.saveSourcePreset({ ...args, revisions: sparse })).rejects.toThrow('exact inspected revisions');
        expect(realm.calls).toEqual([]);
        await expect(realm.adapter.saveSourcePreset(args)).resolves.toBeUndefined();
        expect(realm.calls).toEqual([['presets.source.save', args]]);
    });
    test.each(advanced.flatMap(kind => ['lost', 'duplicate', 'missing-revision', 'extra-field'].map(failure => [kind, failure])))('does not replay a dispatched %s combined save after %s receipt failure', async (kind, failure) => {
        const unknown = Error('Save and activation outcome unknown; do not replay.');
        const realm = sourceSaveRealm(async (_operation, args) => {
            if (failure === 'lost') throw unknown;
            return { kind: args.kind, name: args.name, revision: 'saved', requiresReview: true, fresh: true, ...({ duplicate: { fresh: false }, 'missing-revision': { revision: null }, 'extra-field': { select: true } }[failure]) };
        });
        const mock = fixture(), module = frame(createExtensionResourceReader(mock.api), { saveSourcePreset: realm.adapter.saveSourcePreset }); await module.initialize();
        const manager = module.getPresetManager(kind), writing = manager.savePreset('Alpha', {});
        if (failure === 'lost') await expect(writing).rejects.toBe(unknown);
        else await expect(writing).rejects.toThrow('no verified receipt');
        await expect(manager.savePreset('Alpha', {})).rejects.toThrow('new approval');
        expect(realm.calls).toHaveLength(1);
        expect(realm.calls[0][0]).toBe('presets.source.save');
    });
    test('accepts exact cross-realm revision rows in either order and snapshots them before dispatch', async () => {
        const args = runInNewContext('({ kind: "instruct", name: "New", expectedRevision: null, expectedActiveRevision: "active-instruct", preset: { input_sequence: "Foreign" }, select: true, revisions: [{ kind: "instruct", revision: null, activeRevision: "active-instruct" }, { kind: "context", revision: "paired-file", activeRevision: "active-context" }] })');
        const expected = JSON.parse(JSON.stringify(args)), pending = Promise.withResolvers();
        const realm = sourceSaveRealm(async (_operation, payload) => {
            await pending.promise;
            return { kind: payload.kind, name: payload.name, revision: 'saved', requiresReview: true, fresh: true };
        });
        const writing = realm.adapter.saveSourcePreset(args);
        args.revisions[0].activeRevision = 'mutated'; args.revisions.push({ kind: 'context' });
        expect(realm.calls).toEqual([['presets.source.save', expected]]);
        pending.resolve(); await expect(writing).resolves.toBeUndefined();
    });
    test('disposes before the combined host request and blocks synchronous reentry', async () => {
        let reentrant;
        const args = { kind: 'sysprompt', name: 'New', expectedRevision: null, expectedActiveRevision: 'active-sysprompt', preset: {}, select: true, revisions: revisionsFor('sysprompt', null) };
        const realm = sourceSaveRealm(async () => {
            reentrant = expect(realm.adapter.saveSourcePreset(args)).rejects.toThrow('new approval');
            return { kind: args.kind, name: args.name, revision: 'saved', requiresReview: true, fresh: true };
        });
        await realm.adapter.saveSourcePreset(args); await reentrant;
        expect(realm.calls).toEqual([['presets.source.save', args]]);
    });
});

describe('default source preset reads', () => {
    test.each(['openai', 'context', 'instruct', 'sysprompt', 'reasoning'])('reads the packaged %s default independently of the selected snapshot', async apiId => {
        const calls = [];
        const snapshot = { mainApi: apiId, catalogs: [{ kind: { openai: 'chat-completion', context: 'context', instruct: 'instruct', sysprompt: 'sysprompt', reasoning: 'reasoning' }[apiId], presets: [], settings: {}, activeName: '' }] };
        const direct = install({ _: lodash }, { request: async (operation, args) => { calls.push([operation, args]); return operation === 'presets.snapshot' ? snapshot : { isDefault: true, preset: { name: args.name } }; } })['/scripts/preset-manager.js'];
        await direct.initialize();
        await expect(direct.getPresetManager(apiId).getDefaultPreset('Packaged # %')).resolves.toEqual({ isDefault: true, preset: { name: 'Packaged # %' } });
        expect(calls[1]).toEqual(['presets.default', { kind: snapshot.catalogs[0].kind, name: 'Packaged # %' }]);
    });
    test('projects private default fields and encodes a bounded named GET without writes', async () => {
        const calls = [], reader = createExtensionResourceReader(async (url, init) => { calls.push([url, init]); return { isDefault: true, preset: { temperature: 0.4, custom_url: 'private', extensions: { token: 'private', keep: true } } }; });
        await expect(reader('presets.default', { kind: 'chat-completion', name: 'Default # %' })).resolves.toEqual({ isDefault: true, preset: { temperature: 0.4, extensions: { keep: true } } });
        expect(calls).toEqual([['/presets/chat-completion/Default%20%23%20%25/default', { signal: undefined }]]);
    });
    test.each([{ kind: '../settings', name: 'Default' }, { kind: 'context', name: '../Default' }, { kind: 'context', name: 'Default', path: 'secret' }, { kind: 'context', name: 'é'.repeat(101) }])('rejects forged default input %p before dispatch', async args => {
        let dispatched = false;
        const reader = createExtensionResourceReader(async () => { dispatched = true; });
        await expect(reader('presets.default', args)).rejects.toThrow('Invalid default preset');
        expect(dispatched).toBe(false);
    });
    test.each([{ isDefault: false, preset: { stale: true } }, { isDefault: true, preset: [] }, { isDefault: true, preset: { value: 'x'.repeat(1_048_576) } }])('rejects malformed or oversized default replies', async response => {
        const reader = createExtensionResourceReader(async () => response);
        await expect(reader('presets.default', { kind: 'context', name: 'Default' })).rejects.toThrow('default preset response');
    });
    test('discards a default read after session replacement', async () => {
        let current = true;
        const reader = createExtensionResourceReader(async () => { current = false; return { isDefault: false, preset: {} }; }, undefined, { isCurrent: () => current });
        await expect(reader('presets.default', { kind: 'context', name: 'Missing' })).rejects.toThrow('replaced or aborted');
    });
});

describe('parent preset snapshots', () => {
    test('uses bounded authenticated GETs, projects private fields recursively and caches one completed snapshot', async () => {
        const mock = fixture(); const signal = new AbortController().signal;
        const read = createExtensionResourceReader(mock.api, signal);
        const [a, b] = await Promise.all([read('presets.snapshot', {}), read('presets.snapshot', {})]);
        expect(a).toBe(b); expect(a.mainApi).toBe('openai'); expect(a.catalogs.map(row => row.kind)).toEqual(kinds);
        expect(a.catalogs[0].settings).toEqual({ temperature: 0.8, extensions: { demo: { source: 'active', items: [{ value: 3 }], 'literal.key': 'literal' } } });
        expect(a.catalogs[0].presets[1].preset.extensions).toEqual({ demo: { source: 'named' }, nested: { keep: true } });
        expect(JSON.stringify(a)).not.toContain('private'); expect(JSON.stringify(a)).not.toContain('connectionSettings');
        const calls = mock.calls.length;
        expect(mock.calls.every(([, init]) => Object.keys(init).length === 1 && init.signal === signal)).toBe(true);
        expect(mock.calls.some(([path]) => path.endsWith('Beta%20%23%20%25'))).toBe(true);
        expect(await read('presets.snapshot', {})).toBe(a); expect(mock.calls).toHaveLength(calls);
        await expect(read('presets.snapshot', { kind: '../settings' })).rejects.toThrow('Invalid');
        await expect(read('presets.activate', {})).rejects.toThrow('Unsupported');
        expect(mock.calls).toHaveLength(calls);
    });
    test('bounds request concurrency and refuses to publish a snapshot after session replacement', async () => {
        const mock = fixture(); let inFlight = 0, maximum = 0, current = true;
        const read = createExtensionResourceReader(async (...args) => {
            inFlight++; maximum = Math.max(maximum, inFlight);
            await new Promise(resolve => setImmediate(resolve));
            try { return await mock.api(...args); } finally { inFlight--; }
        }, undefined, { isCurrent: () => current });
        await read('presets.snapshot', {}); expect(maximum).toBeLessThanOrEqual(4); expect(maximum).toBeGreaterThan(1);
        current = false; await expect(read('presets.snapshot', {})).rejects.toThrow('replaced');
        let changed = false;
        const stale = createExtensionResourceReader(async (...args) => { const result = await mock.api(...args); changed = true; return result; }, undefined, { isCurrent: () => !changed });
        await expect(stale('presets.snapshot', {})).rejects.toThrow('replaced');
    });
    test('rejects mismatched file/active revisions and catalog drift without retrying failed initialization', async () => {
        for (const type of ['file', 'active', 'catalog', 'api', 'context-global']) {
            const mock = fixture(); let catalogReads = 0, settingsReads = 0;
            const read = createExtensionResourceReader(async (...args) => {
                const result = await mock.api(...args);
                if (args[0] === '/presets/chat-completion/Alpha' && type === 'file') result.revision = 'changed';
                if (args[0] === '/preset-settings/chat-completion' && type === 'active') result.revision = 'changed';
                if (args[0] === '/presets/chat-completion' && ++catalogReads > 1 && type === 'catalog') result.activeRevision = 'changed';
                if (args[0] === '/settings' && ++settingsReads > 1 && type === 'api') result.typed.main_api = 'different';
                if (args[0] === '/settings' && settingsReads > 1 && type === 'context-global') result.typed.power_user.always_force_name2 = false;
                return result;
            });
            await expect(read('presets.snapshot', {})).rejects.toThrow(/changed/i);
            // Let already-started read-only jobs drain before checking no replay.
            await new Promise(resolve => setImmediate(resolve));
            const calls = mock.calls.length;
            await expect(read('presets.snapshot', {})).rejects.toThrow(/changed/i);
            expect(mock.calls).toHaveLength(calls);
        }
    });
    test('rejects unsafe names, unreadable catalogs, duplicates and oversized inventories', async () => {
        for (const mutate of [
            value => { value.presets[0].name = '../escape'; },
            value => { value.presets.push({ ...value.presets[0] }); },
            value => { value.warnings.push({ name: 'broken', message: 'Unreadable' }); },
            value => { value.presets = Array.from({ length: 129 }, (_, i) => ({ name: `preset-${i}`, revision: 'rev', origin: 'user' })); },
        ]) {
            const mock = fixture(); mutate(mock.data['chat-completion'].catalog);
            const read = createExtensionResourceReader(mock.api);
            await expect(read('presets.snapshot', {})).rejects.toThrow(/catalog/i);
            expect(mock.calls.some(([path]) => path === '/presets/chat-completion/Alpha')).toBe(false);
        }
    });
    test('rejects oversized/deep documents and cached replies after an abort', async () => {
        const oversized = fixture(); oversized.data['chat-completion'].documents.Alpha.preset.content = 'x'.repeat(1_048_576);
        await expect(createExtensionResourceReader(oversized.api)('presets.snapshot', {})).rejects.toThrow('oversized');
        const deep = fixture(); let node = deep.data['chat-completion'].documents.Alpha.preset;
        for (let i = 0; i < 65; i++) { node.child = {}; node = node.child; }
        await expect(createExtensionResourceReader(deep.api)('presets.snapshot', {})).rejects.toThrow('nesting');
        const mock = fixture(), abort = new AbortController(); const read = createExtensionResourceReader(mock.api, abort.signal);
        await read('presets.snapshot', {}); abort.abort();
        await expect(read('presets.snapshot', {})).rejects.toThrow('aborted');
    });
    test('bounds aggregate file count and document bytes before publishing any catalog', async () => {
        const many = fixture();
        for (const kind of kinds) many.data[kind].catalog.presets = Array.from({ length: 65 }, (_, index) => ({ name: `preset-${index}`, revision: 'rev', origin: 'user' }));
        await expect(createExtensionResourceReader(many.api)('presets.snapshot', {})).rejects.toThrow('256 presets');
        const large = fixture();
        for (const kind of kinds) {
            large.data[kind].active.preset.content = 'x'.repeat(800_000);
            for (const doc of Object.values(large.data[kind].documents)) doc.preset.content = 'x'.repeat(800_000);
        }
        await expect(createExtensionResourceReader(large.api)('presets.snapshot', {})).rejects.toThrow('8 MiB');
    });
});

describe('source PresetManager deletion', () => {
    const apis = ['openai', 'context', 'instruct', 'sysprompt', 'reasoning'];
    const kindFor = api => api === 'openai' ? 'chat-completion' : api;
    const envelope = (kind, name = 'Alpha', selectFallback = false) => ({
        kind, name, expectedRevision: name === 'Alpha' ? 'rev-a' : 'rev-b', expectedActiveRevision: `active-${kind}`,
        catalog: [{ name: 'Alpha', revision: 'rev-a' }, { name: 'Beta # %', revision: 'rev-b' }], selectFallback,
        revisions: selectFallback && kind !== 'chat-completion' ? (kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind]).map(kind => ({ kind, revision: 'rev-b', activeRevision: `active-${kind}` })) : [],
    });
    const realmFor = (options = {}) => {
        const calls = [], managed = [];
        const adapter = installBrowserPresets({ addEventListener() {} }, {
            enabled: true,
            async request(operation, args) {
                calls.push([operation, args]);
                return options.request ? options.request(operation, args) : { kind: args.kind, name: args.name, deleted: true, requiresReview: true, fresh: true };
            },
            async deleteSource(args) { managed.push(args); return options.managed ? options.managed(args) : true; },
        });
        return { adapter, calls, managed };
    };
    test.each(apis.flatMap(api => ['Alpha', 'Beta # %', undefined, null, '', false, 0].map(name => [api, name])))('%s deletes %p through the exact source contract without changing detached settings', async (api, name) => {
        const mock = fixture(), realm = realmFor(), kind = kindFor(api);
        const module = frame(createExtensionResourceReader(mock.api), { deleteSourcePreset: realm.adapter.deleteSourcePreset, isPresetActive: realm.adapter.isActive });
        await module.initialize();
        const manager = module.getPresetManager(api), before = manager.getPresetList(), original = structuredClone(mock.data);
        await expect(manager.deletePreset(name)).resolves.toBe(true);
        const expected = envelope(kind, name || 'Alpha', !name);
        expect(realm.calls).toEqual(api === 'openai' ? [] : [['presets.source.delete', expected]]);
        expect(realm.managed).toEqual(api === 'openai' ? [expected] : []);
        expect(manager.getPresetList()).toEqual(before);
        expect(mock.data).toEqual(original);
        await expect(manager.deletePreset(name)).rejects.toThrow('new approval');
        expect(realm.calls.length + realm.managed.length).toBe(1);
    });
    test.each(['context', 'instruct'])('%s binds the fallback same-name paired file, including its absence', async api => {
        const mock = fixture(), paired = api === 'context' ? 'instruct' : 'context', realm = realmFor();
        mock.data[paired].catalog.presets.pop();
        const module = frame(createExtensionResourceReader(mock.api), { deleteSourcePreset: realm.adapter.deleteSourcePreset }); await module.initialize();
        await module.getPresetManager(api).deletePreset();
        const expected = envelope(api, 'Alpha', true);
        expected.revisions.find(row => row.kind === paired).revision = null;
        expect(realm.calls).toEqual([['presets.source.delete', expected]]);
    });
    test.each(apis)('%s implicit last-entry deletion leaves fallback revisions empty', async api => {
        const mock = fixture(), kind = kindFor(api), realm = realmFor(); mock.data[kind].catalog.presets.pop();
        const module = frame(createExtensionResourceReader(mock.api), { deleteSourcePreset: realm.adapter.deleteSourcePreset }); await module.initialize();
        const manager = module.getPresetManager(api), before = manager.getPresetList();
        await expect(manager.deletePreset()).resolves.toBe(true);
        const expected = { ...envelope(kind, 'Alpha', true), catalog: [{ name: 'Alpha', revision: 'rev-a' }], revisions: [] };
        expect(api === 'openai' ? realm.managed : realm.calls.map(call => call[1])).toEqual([expected]);
        expect(manager.getPresetList()).toEqual(before);
    });
    test('retains native catalog order for advanced fallback and the complete OpenAI fallback catalog', async () => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {});
        for (const item of snapshot.catalogs) item.presets = [item.presets[0], ...['10', '2', 'Zed'].map(name => ({ name, revision: `file-${name}`, preset: {} }))];
        const advancedCalls = [], advanced = frame(async () => structuredClone(snapshot), { deleteSourcePreset: async args => { advancedCalls.push(args); return true; } });
        await advanced.initialize(); await advanced.getPresetManager('instruct').deletePreset();
        expect(advancedCalls[0].catalog.map(row => row.name)).toEqual(['Alpha', '10', '2', 'Zed']);
        expect(advancedCalls[0].revisions).toEqual(['context', 'instruct'].map(kind => ({ kind, revision: 'file-10', activeRevision: `active-${kind}` })));
        const realm = realmFor();
        const openai = frame(async () => structuredClone(snapshot), { deleteSourcePreset: realm.adapter.deleteSourcePreset }); await openai.initialize();
        await openai.getPresetManager('openai').deletePreset();
        expect(realm.managed[0].revisions).toEqual([]);
        expect(realm.managed[0].catalog.map(row => row.name)).toEqual(['Alpha', '10', '2', 'Zed']);
    });
    test.each(apis)('%s falls back selected reads to the first remaining option, without replacing active settings', async api => {
        const mock = fixture(), kind = kindFor(api);
        mock.data[kind].catalog.presets.shift();
        const module = frame(createExtensionResourceReader(mock.api)); await module.initialize();
        const manager = module.getPresetManager(api);
        expect(manager.getSelectedPresetName()).toBe('Beta # %');
        expect(manager.getSelectedPreset()).toBe(api === 'openai' ? '0' : 'Beta # %');
        expect(manager.readPresetExtensionField({ path: 'demo.source' })).toBe('active');
        expect(manager.getCompletionPresetByName('Beta # %').extensions.demo.source).toBe('named');
        if (api === 'openai') await module.withPresetChange('Not yet saved', async () => { await Promise.resolve(); expect(manager.getSelectedPresetName()).toBe('Not yet saved'); });
        expect(manager.getSelectedPresetName()).toBe('Beta # %');
        mock.data[kind].catalog.presets = [];
        const empty = frame(createExtensionResourceReader(mock.api)); await empty.initialize();
        expect(empty.getPresetManager(api).getSelectedPresetName()).toBe('');
        expect(empty.getPresetManager(api).getSelectedPreset()).toBeUndefined();
    });
    test.each(apis.flatMap(api => [true, false].map(implicit => [api, implicit])))('%s exposes removed names and source selection across awaited deletion callbacks (implicit=%p)', async (api, implicit) => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), kind = kindFor(api);
        const current = snapshot.catalogs.find(item => item.kind === kind);
        current.presets = [current.presets[0], ...['10', '2', 'Zed'].map(name => ({ name, revision: `file-${name}`, preset: { name, content: name } }))];
        const original = structuredClone(snapshot), entered = Promise.withResolvers(), release = Promise.withResolvers(), calls = [];
        let module;
        module = frame(async () => snapshot, { deleteSourcePreset: async args => {
            calls.push(args);
            const manager = module.getPresetManager(api), list = manager.getPresetList();
            expect(manager.getAllPresets()).toEqual(['10', '2', 'Zed']);
            expect(manager.findPreset('Alpha')).toBeUndefined();
            expect(manager.getCompletionPresetByName('Alpha')).toBeUndefined();
            expect(Object.hasOwn(list.preset_names, 'Alpha')).toBe(false);
            expect(manager.getSelectedPresetName()).toBe(api === 'openai' && implicit ? '2' : '10');
            expect(manager.getSelectedPreset()).toBe(api === 'openai' ? implicit ? '2' : '1' : '10');
            expect(manager.readPresetExtensionField({ path: 'demo.source' })).toBe('active');
            if (api === 'openai') {
                expect(list.preset_names).toEqual({ 2: 2, 10: 1, Zed: 3 });
                expect(list.presets).toHaveLength(4);
                expect(list.presets[0].temperature).toBe(0.7);
                await module.withPresetChange('Zed', async () => {
                    await Promise.resolve();
                    expect(manager.getSelectedPresetName()).toBe('Zed');
                    expect(manager.getSelectedPreset()).toBe('3');
                    expect(manager.getPresetList().settings).toEqual(list.settings);
                });
            } else {
                expect(list.preset_names).toEqual(['10', '2', 'Zed']);
                expect(list.presets.map(row => row.name)).toEqual(['10', '2', 'Zed']);
            }
            entered.resolve(); await release.promise;
            expect(manager.getAllPresets()).toEqual(['10', '2', 'Zed']);
            expect(manager.getPresetList().settings).toEqual(list.settings);
            return true;
        } });
        await module.initialize(); const manager = module.getPresetManager(api), before = manager.getPresetList();
        const deleting = implicit ? manager.deletePreset() : manager.deletePreset('Alpha');
        await Promise.race([entered.promise, deleting]);
        expect(calls[0].catalog).toEqual(original.catalogs.find(item => item.kind === kind).presets.map(({ name, revision }) => ({ name, revision })));
        expect(snapshot).toEqual(original);
        release.resolve(); await expect(deleting).resolves.toBe(true);
        expect(manager.getPresetList()).toEqual(before); expect(snapshot).toEqual(original);
    });
    test('deleting an unselected option preserves selection and stable OpenAI slot values', async () => {
        const mock = fixture(), module = frame(createExtensionResourceReader(mock.api), { deleteSourcePreset: async () => {
            const manager = module.getPresetManager('openai'); await Promise.resolve();
            expect(manager.getAllPresets()).toEqual(['Alpha']);
            expect(manager.getSelectedPresetName()).toBe('Alpha'); expect(manager.getSelectedPreset()).toBe('0');
            expect(manager.findPreset('Beta # %')).toBeUndefined();
            expect(manager.getPresetList().preset_names).toEqual({ Alpha: 0 });
            expect(manager.getPresetList().presets).toHaveLength(2);
            expect(manager.getPresetList().settings.temp_openai).toBe(0.8);
            return true;
        } }); await module.initialize();
        await module.getPresetManager('openai').deletePreset('Beta # %');
    });
    test('applies admitted save callbacks only to transient OpenAI rows, readding removed names at new slots and last DOM positions', async () => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), original = structuredClone(snapshot);
        const module = frame(async () => snapshot, { deleteSourcePreset: async () => {
            const manager = module.getPresetManager('openai');
            await Promise.resolve();
            module.applySavedPreset({ name: 'Beta # %', preset: { temperature: 0.32 } });
            expect(manager.getAllPresets()).toEqual(['Beta # %']);
            expect(manager.findPreset('Beta # %')).toBe('1');
            expect(manager.getPresetList().presets[1]).toEqual({ temperature: 0.32 });
            module.applySavedPreset({ name: 'Alpha', preset: { temperature: 0.45 } });
            await Promise.resolve();
            expect(manager.getAllPresets()).toEqual(['Beta # %', 'Alpha']);
            expect(manager.getPresetList().preset_names).toEqual({ 'Beta # %': 1, Alpha: 2 });
            expect(manager.findPreset('Alpha')).toBe('2');
            expect(manager.getSelectedPresetName()).toBe('Alpha'); expect(manager.getSelectedPreset()).toBe('2');
            expect(manager.getCompletionPresetByName('Alpha')).toEqual({ temperature: 0.45 });
            expect(manager.getPresetList().presets).toEqual([original.catalogs[0].presets[0].preset, { temperature: 0.32 }, { temperature: 0.45 }]);
            expect(manager.getPresetList().settings.temp_openai).toBe(0.8);
            expect(snapshot).toEqual(original);
            throw Error('callback interrupted');
        } }); await module.initialize(); const manager = module.getPresetManager('openai'), before = manager.getPresetList();
        await expect(manager.deletePreset()).rejects.toThrow('callback interrupted');
        expect(manager.getPresetList()).toEqual(before); expect(snapshot).toEqual(original);
    });
    test.each(apis)('%s last-entry deletion exposes an empty selector during the awaited callback', async api => {
        const mock = fixture(), kind = kindFor(api); mock.data[kind].catalog.presets.pop();
        const module = frame(createExtensionResourceReader(mock.api), { deleteSourcePreset: async () => {
            const manager = module.getPresetManager(api); await Promise.resolve();
            expect(manager.getAllPresets()).toEqual([]); expect(manager.getSelectedPresetName()).toBe(''); expect(manager.getSelectedPreset()).toBeUndefined();
            expect(manager.getCompletionPresetByName('Alpha')).toBeUndefined();
            expect(manager.getPresetList().preset_names).toEqual(api === 'openai' ? {} : []);
            expect(manager.getPresetList().presets).toHaveLength(api === 'openai' ? 1 : 0);
            return true;
        } }); await module.initialize(); await module.getPresetManager(api).deletePreset();
    });
    test.each(apis)('%s fails missing, invalid, empty, and unbound names before deletion dispatch', async api => {
        const mock = fixture(), calls = [], module = frame(createExtensionResourceReader(mock.api), { deleteSourcePreset: async args => { calls.push(args); return true; } }); await module.initialize();
        const manager = module.getPresetManager(api), reads = mock.calls.length;
        for (const name of ['Missing', 'alpha', true, 1, {}, [], '../Alpha']) await expect(manager.deletePreset(name)).rejects.toThrow();
        expect(calls).toEqual([]); expect(mock.calls).toHaveLength(reads);
        const kind = kindFor(api); mock.data[kind].catalog.presets = [];
        const empty = frame(createExtensionResourceReader(mock.api), { deleteSourcePreset: async args => { calls.push(args); return true; } }); await empty.initialize();
        await expect(empty.getPresetManager(api).deletePreset()).rejects.toThrow(); expect(calls).toEqual([]);
        const unbound = frame(createExtensionResourceReader(mock.api)); await unbound.initialize();
        await expect(unbound.getPresetManager(api).deletePreset({})).rejects.toThrow('not bound');
    });
    test.each(['target-file', 'other-file', 'active', 'paired-file', 'paired-active'])('rejects missing %s revision before any dispatch', async missing => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), calls = [];
        const context = snapshot.catalogs.find(item => item.kind === 'context'), instruct = snapshot.catalogs.find(item => item.kind === 'instruct');
        if (missing === 'target-file') context.presets[0].revision = '';
        if (missing === 'other-file') context.presets[1].revision = undefined;
        if (missing === 'active') context.activeRevision = '';
        if (missing === 'paired-file') instruct.presets[1].revision = '';
        if (missing === 'paired-active') instruct.activeRevision = '';
        const module = frame(async () => snapshot, { deleteSourcePreset: async args => { calls.push(args); return true; } }); await module.initialize();
        await expect(module.getPresetManager('context').deletePreset()).rejects.toThrow('inspected file and active revisions'); expect(calls).toEqual([]);
    });
    test('blocks staged, revoked, pending save and pending delete operations without additional writes', async () => {
        const mock = fixture(), calls = [], waiting = Promise.withResolvers(), deletingWait = Promise.withResolvers(); let active = true;
        const module = frame(createExtensionResourceReader(mock.api), { isPresetActive: () => active,
            deleteSourcePreset: async args => { calls.push(['delete', args]); await deletingWait.promise; return true; },
            saveSourcePreset: async args => { calls.push(['save', args]); await waiting.promise; },
        }); await module.initialize(); const manager = module.getPresetManager('context');
        await expect(module.withPresetChange('Beta # %', () => manager.deletePreset())).rejects.toThrow('staged preset-change');
        active = false; await expect(manager.deletePreset()).rejects.toThrow('new approval'); active = true;
        expect(calls).toEqual([]);
        const saving = manager.savePreset('Alpha', {}, { skipUpdate: true });
        await expect(manager.deletePreset()).rejects.toThrow('pending'); expect(calls).toHaveLength(1);
        waiting.resolve(); await saving;
        const deleting = manager.deletePreset();
        await expect(manager.deletePreset()).rejects.toThrow('pending');
        await expect(manager.savePreset('Alpha', {})).rejects.toThrow('pending');
        deletingWait.resolve(); await deleting; expect(calls.map(call => call[0])).toEqual(['save', 'delete']);
    });
    test.each(apis.flatMap(api => ['lost', 'stale', 'malformed'].map(failure => [api, failure])))('%s never replays a deletion after %s publication uncertainty', async (api, failure) => {
        const unknown = Error('Deletion outcome unknown; do not replay.');
        const realm = realmFor({ request: async (_operation, args) => {
            if (failure === 'lost') throw unknown;
            return { kind: args.kind, name: args.name, deleted: failure === 'malformed' ? false : true, requiresReview: true, fresh: failure !== 'stale' };
        }, managed: async () => { if (failure === 'lost') throw unknown; return failure === 'stale' ? false : undefined; } });
        const mock = fixture(), module = frame(createExtensionResourceReader(mock.api), { deleteSourcePreset: realm.adapter.deleteSourcePreset, isPresetActive: realm.adapter.isActive }); await module.initialize();
        const manager = module.getPresetManager(api);
        await expect(manager.deletePreset()).rejects.toThrow(failure === 'lost' ? 'outcome unknown' : /verified/);
        await expect(manager.deletePreset()).rejects.toThrow('new approval');
        expect(realm.calls.length + realm.managed.length).toBe(1);
    });
});

describe('source PresetManager rename', () => {
    const apis = ['openai', 'context', 'instruct', 'sysprompt', 'reasoning'];
    const kindFor = api => api === 'openai' ? 'chat-completion' : api;
    async function setup({ api = 'context', snapshot, dispatch } = {}) {
        const mock = fixture(), calls = []; let active = true;
        for (const kind of kinds) Object.assign(mock.data[kind].active.preset, { story_string: 'Modified current story', content: 'Modified current content', input_sequence: '<modified>', system_prompt: 'Implicit prompt remains', enabled: true });
        const module = frame(snapshot ? async () => snapshot : createExtensionResourceReader(mock.api), {
            isPresetActive: () => active,
            renameSourcePreset: async args => {
                active = false; calls.push(args);
                return dispatch ? dispatch(args, module) : true;
            },
        });
        await module.initialize();
        return { mock, module, manager: module.getPresetManager(api), calls, revoke: () => { active = false; } };
    }
    test.each(apis.flatMap(api => ['New source # %', 'Beta # %'].map(name => [api, name])))('%s renames current settings to %s with one awaited exact source envelope and no local mutation', async (api, newName) => {
        const pending = Promise.withResolvers(), f = await setup({ api, dispatch: () => pending.promise }), kind = kindFor(api);
        const before = f.manager.getPresetList(), input = JSON.parse(JSON.stringify(f.manager.getPresetSettings(newName)));
        let settled = false;
        const renaming = f.manager.renamePreset(newName).then(value => { settled = true; return value; });
        await Promise.resolve(); expect(settled).toBe(false);
        const revision = newName === 'Beta # %' ? 'rev-b' : null;
        expect(f.calls).toEqual([{
            kind, name: 'Alpha', newName, expectedRevision: 'rev-a', expectedNewRevision: revision, expectedActiveRevision: `active-${kind}`,
            catalog: [{ name: 'Alpha', revision: 'rev-a' }, { name: 'Beta # %', revision: 'rev-b' }], preset: input,
            revisions: api === 'openai' ? [] : (api === 'context' || api === 'instruct' ? ['context', 'instruct'] : [api]).map(kind => ({ kind, revision, activeRevision: `active-${kind}` })),
        }]);
        if (api === 'openai') expect(input).toEqual({});
        else expect(input).toMatchObject({ name: newName, ...(api === 'context' ? { story_string: 'Modified current story' } : { content: 'Modified current content', system_prompt: 'Implicit prompt remains' }) });
        expect(input).not.toEqual(f.manager.getCompletionPresetByName('Alpha'));
        expect(f.calls[0]).not.toHaveProperty('systemPromptMigration');
        expect(f.manager.getPresetList()).toEqual(before);
        pending.resolve(true); await expect(renaming).resolves.toBeUndefined();
        expect(f.manager.getPresetList()).toEqual(before);
        await expect(f.manager.renamePreset(newName)).rejects.toThrow('new approval'); expect(f.calls).toHaveLength(1);
    });
    test.each(['context', 'instruct'])('%s inspects the paired NEW name, including absence, not the old selected file', async api => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), paired = api === 'context' ? 'instruct' : 'context';
        snapshot.catalogs.find(item => item.kind === paired).presets.pop();
        const f = await setup({ api, snapshot }); await f.manager.renamePreset('Beta # %');
        expect(f.calls[0].revisions.find(item => item.kind === paired)).toEqual({ kind: paired, revision: null, activeRevision: `active-${paired}` });
    });
    test.each([['Alpha', 'alpha'], ['Café', 'CAFE'], ['A\u0301lpha', 'Alpha'], ['Ångström', 'angstrom']])('rejects source case/accent-equivalent rename %s to %s before dispatch', async (oldName, newName) => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {});
        const current = snapshot.catalogs.find(item => item.kind === 'context'); current.activeName = oldName; current.presets[0].name = oldName;
        const f = await setup({ snapshot }); await expect(f.manager.renamePreset(newName)).rejects.toThrow('different from old name'); expect(f.calls).toEqual([]);
    });
    test.each(['Ł', 'a\u1ab0'])('does not broaden source accent normalization for literal name %s', async newName => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), current = snapshot.catalogs.find(item => item.kind === 'context');
        current.activeName = newName === 'Ł' ? 'L' : 'a'; current.presets[0].name = current.activeName;
        const f = await setup({ snapshot }); await expect(f.manager.renamePreset(newName)).resolves.toBeUndefined(); expect(f.calls[0].newName).toBe(newName);
    });
    test.each([undefined, null, false, 3, {}, [], '', ' ', 'in_use', ' Alpha', 'Alpha ', '../escape', 'a/b', 'a\\b', 'a:b', 'a\u0000b', 'trailing.', 'é'.repeat(101)])('rejects invalid rename target %p without consuming publication', async name => {
        const f = await setup(); await expect(f.manager.renamePreset(name)).rejects.toThrow('name is invalid'); expect(f.calls).toEqual([]);
        await expect(f.manager.renamePreset('Valid')).resolves.toBeUndefined();
    });
    test.each(['é'.repeat(100), 'literal # % [value] & +', '__proto__', 'constructor'])('preserves literal valid rename name %s and the exact byte limit', async name => {
        const f = await setup(); await f.manager.renamePreset(name); expect(f.calls[0].newName).toBe(name); expect(f.calls[0].preset.name).toBe(name);
    });
    test.each(['old-file', 'new-file', 'other-file', 'active', 'paired-file', 'paired-active', 'empty', 'too-many'])('rejects uninspected %s state without dispatch', async missing => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {});
        const current = snapshot.catalogs.find(item => item.kind === 'context'), paired = snapshot.catalogs.find(item => item.kind === 'instruct');
        if (missing === 'old-file') delete current.presets[0].revision;
        if (missing === 'new-file') current.presets[1].revision = '';
        if (missing === 'other-file') current.presets.push({ name: 'Other', preset: {} });
        if (missing === 'active') current.activeRevision = '';
        if (missing === 'paired-file') delete paired.presets[1].revision;
        if (missing === 'paired-active') paired.activeRevision = '';
        if (missing === 'empty') current.presets = [];
        if (missing === 'too-many') current.presets.push(...Array.from({ length: 127 }, (_, index) => ({ name: `Row ${index}`, revision: `row-${index}`, preset: {} })));
        const f = await setup({ snapshot }); await expect(f.manager.renamePreset('Beta # %')).rejects.toThrow(); expect(f.calls).toEqual([]);
    });
    test('admits a new name from a complete native-sorted catalog at the 128-entry limit', async () => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), current = snapshot.catalogs.find(item => item.kind === 'context');
        current.presets.push(...Array.from({ length: 126 }, (_, index) => ({ name: `Row ${index}`, revision: `row-${index}`, preset: {} })));
        const original = structuredClone(snapshot), f = await setup({ snapshot }); await f.manager.renamePreset('New at limit');
        expect(f.calls[0].catalog).toEqual(current.presets.map(({ name, revision }) => ({ name, revision }))); expect(snapshot).toEqual(original);
    });
    test('uses the inspected actual selector fallback rather than stale active settings name', async () => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), current = snapshot.catalogs.find(item => item.kind === 'context');
        current.presets.shift(); const f = await setup({ snapshot }); await f.manager.renamePreset('New');
        expect(f.calls[0].name).toBe('Beta # %'); expect(f.calls[0].expectedRevision).toBe('rev-b');
    });
    test('blocks staged, revoked, pending save/delete and synchronous reentrant publication', async () => {
        const mock = fixture(), calls = [], pending = Promise.withResolvers(), renamePending = Promise.withResolvers(); let active = true, reentrant;
        const module = frame(createExtensionResourceReader(mock.api), {
            isPresetActive: () => active,
            saveSourcePreset: async () => { await pending.promise; },
            deleteSourcePreset: async () => { await pending.promise; return true; },
            renameSourcePreset: async args => {
                calls.push(args);
                reentrant = expect(manager.renamePreset('Reentrant')).rejects.toThrow('pending');
                await renamePending.promise; return true;
            },
        }); await module.initialize(); const manager = module.getPresetManager('context');
        await expect(module.withPresetChange('Beta # %', () => manager.renamePreset('New'))).rejects.toThrow('staged preset-change');
        active = false; await expect(manager.renamePreset('New')).rejects.toThrow('new approval'); active = true;
        const saving = manager.savePreset('Alpha', {}, { skipUpdate: true });
        await expect(manager.renamePreset('New')).rejects.toThrow('pending'); pending.resolve(); await saving;
        const deleting = manager.deletePreset('Alpha'); await expect(manager.renamePreset('New')).rejects.toThrow('pending'); await deleting;
        const renaming = manager.renamePreset('New');
        const blockedSave = expect(manager.savePreset('New', {})).rejects.toThrow('pending');
        const blockedDelete = expect(manager.deletePreset()).rejects.toThrow('pending');
        await blockedSave; await blockedDelete; renamePending.resolve();
        await renaming; await reentrant; expect(calls).toHaveLength(1);
    });
    test.each(['lost', 'stale', false, undefined, { renamed: true }])('rejects unverified result %p and never replays or composes facade writes', async result => {
        const unknown = Error('Rename outcome unknown; do not replay'), stale = Error('Revision stale');
        const f = await setup({ dispatch: async () => { if (result === 'lost') throw unknown; if (result === 'stale') throw stale; return result; } });
        const before = f.manager.getPresetList();
        await expect(f.manager.renamePreset('New')).rejects.toThrow(result === 'lost' ? 'outcome unknown' : result === 'stale' ? 'Revision stale' : 'verified true');
        await expect(f.manager.renamePreset('New')).rejects.toThrow('new approval'); expect(f.calls).toHaveLength(1); expect(f.manager.getPresetList()).toEqual(before);
    });
    test('rejects an unknown manager API before rename dispatch', async () => {
        const f = await setup(); f.manager.apiId = 'unknown';
        await expect(f.manager.renamePreset('New')).rejects.toThrow('preset manager API'); expect(f.calls).toEqual([]);
    });
    test('rejects oversized implicit current-settings JSON before consuming publication', async () => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {});
        snapshot.catalogs.find(item => item.kind === 'context').settings.story_string = 'é'.repeat(524_288);
        const f = await setup({ snapshot });
        await expect(f.manager.renamePreset('New')).rejects.toThrow('1 MiB'); expect(f.calls).toEqual([]);
    });
    test('checks revocation again after obtaining the implicit current-settings serializer', async () => {
        const f = await setup(), serialize = f.manager.getPresetSettings.bind(f.manager);
        f.manager.getPresetSettings = name => { const settings = serialize(name); f.revoke(); return settings; };
        await expect(f.manager.renamePreset('New')).rejects.toThrow('new approval'); expect(f.calls).toEqual([]);
    });
    test('a staged incoming OpenAI name overrides a readded saved selection without replacing old active settings', async () => {
        const mock = fixture(), module = frame(createExtensionResourceReader(mock.api), { deleteSourcePreset: async () => {
            const manager = module.getPresetManager('openai');
            await module.withPresetChange('Beta # %', async () => {
                module.applySavedPreset({ name: 'Alpha', preset: { temperature: 0.1 } });
                await Promise.resolve();
                expect(manager.getSelectedPresetName()).toBe('Beta # %'); expect(manager.getSelectedPreset()).toBe('1');
                expect(manager.getAllPresets()).toEqual(['Beta # %', 'Alpha']);
                expect(manager.getPresetList().settings.temp_openai).toBe(0.8);
            });
            expect(manager.getSelectedPresetName()).toBe('Alpha'); expect(manager.getSelectedPreset()).toBe('2');
            return true;
        } }); await module.initialize();
        const manager = module.getPresetManager('openai'), before = manager.getPresetList();
        await manager.deletePreset(); expect(manager.getPresetList()).toEqual(before);
    });
    test.each(apis.flatMap(api => ['New # %', 'Beta # %'].map(newName => [api, newName])))('%s publishes saved replacement %s only inside the matching awaited BEFORE callback', async (api, newName) => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), original = structuredClone(snapshot);
        const entered = Promise.withResolvers(), release = Promise.withResolvers(); let manager, module, input;
        const f = await setup({ api, snapshot, dispatch: async (args, installed) => {
            module = installed; input = structuredClone(args);
            expect(manager.getAllPresets()).toEqual(['Alpha', 'Beta # %']);
            expect(manager.getCompletionPresetByName(newName)).toEqual(newName === 'Beta # %' ? original.catalogs.find(item => item.kind === kindFor(api)).presets[1].preset : undefined);
            await module.withPresetChange('Unrelated', async () => {
                await Promise.resolve();
                expect(manager.getAllPresets()).toEqual(['Alpha', 'Beta # %']);
            });
            await module.withPresetChange(newName, async () => {
                await Promise.resolve();
                const names = newName === 'Beta # %' ? ['Alpha', 'Beta # %'] : ['Alpha', 'Beta # %', newName];
                expect(manager.getAllPresets()).toEqual(names);
                expect(manager.getSelectedPresetName()).toBe(newName);
                expect(manager.findPreset(newName)).toBe(api === 'openai' ? newName === 'Beta # %' ? '1' : '2' : newName);
                expect(manager.getSelectedPreset()).toBe(manager.findPreset(newName));
                expect(manager.getCompletionPresetByName(newName)).toEqual(args.preset);
                expect(manager.getCompletionPresetByName('Alpha')).toEqual(original.catalogs.find(item => item.kind === kindFor(api)).presets[0].preset);
                expect(manager.getPresetList().presets[newName === 'Beta # %' ? 1 : 2]).toEqual(args.preset);
                expect(manager.getPresetList().settings).toEqual(before.settings);
                expect(manager.readPresetExtensionField({ path: 'demo.source' })).toBe('active');
                expect(snapshot).toEqual(original);
                await expect(manager.renamePreset('Reentrant')).rejects.toThrow('new approval');
                entered.resolve(); await release.promise;
                expect(manager.getCompletionPresetByName(newName)).toEqual(args.preset);
            });
            expect(manager.getPresetList()).toEqual(before);
            return true;
        } });
        manager = f.manager; const before = manager.getPresetList();
        const renaming = manager.renamePreset(newName); await Promise.race([entered.promise, renaming]);
        expect(snapshot).toEqual(original); release.resolve(); await expect(renaming).resolves.toBeUndefined();
        expect(manager.getPresetList()).toEqual(before); expect(f.calls).toEqual([input]);
        await module.withPresetChange(newName, async () => { expect(manager.getPresetList()).toEqual(before); });
    });
    test.each(['New numeric', '2'])('retains numeric OpenAI DOM slots and admitted nested saves in rename BEFORE for %s, restoring on listener error', async newName => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), current = snapshot.catalogs[0];
        current.presets = [current.presets[0], ...['10', '2'].map(name => ({ name, revision: `rev-${name}`, preset: { temperature: Number(name) } }))];
        const original = structuredClone(snapshot), failed = Error('BEFORE listener failed'); let manager;
        const f = await setup({ api: 'openai', snapshot, dispatch: async (args, module) => {
            await module.withPresetChange(newName, async () => {
                await Promise.resolve();
                expect(manager.getAllPresets()).toEqual(newName === '2' ? ['Alpha', '10', '2'] : ['Alpha', '10', '2', newName]);
                expect(manager.findPreset('10')).toBe('1'); expect(manager.findPreset('2')).toBe('2');
                expect(manager.findPreset(newName)).toBe(newName === '2' ? '2' : '3');
                expect(manager.getCompletionPresetByName(newName)).toEqual({});
                module.applySavedPreset({ name: newName, preset: { temperature: 0.24 } });
                module.applySavedPreset({ name: 'Nested # %', preset: { temperature: 0.36 } });
                await Promise.resolve();
                expect(manager.getCompletionPresetByName(newName)).toEqual({ temperature: 0.24 });
                expect(manager.findPreset('Nested # %')).toBe(newName === '2' ? '3' : '4');
                expect(manager.getSelectedPresetName()).toBe(newName);
                expect(manager.getPresetList().preset_names).toEqual({ Alpha: 0, 10: 1, 2: 2, ...(newName === '2' ? {} : { [newName]: 3 }), 'Nested # %': newName === '2' ? 3 : 4 });
                expect(manager.getPresetList().settings.temp_openai).toBe(0.8);
                expect(snapshot).toEqual(original); expect(args.catalog).toEqual(original.catalogs[0].presets.map(({ name, revision }) => ({ name, revision })));
                throw failed;
            });
            return true;
        } }); manager = f.manager; const before = manager.getPresetList();
        await expect(manager.renamePreset(newName)).rejects.toBe(failed);
        expect(manager.getPresetList()).toEqual(before); expect(snapshot).toEqual(original);
        await expect(manager.renamePreset(newName)).rejects.toThrow('new approval'); expect(f.calls).toHaveLength(1);
    });
    test('allows the source transient 129th row at a full 128-row catalog and does not replay its staged save', async () => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), current = snapshot.catalogs[0];
        current.presets.push(...Array.from({ length: 126 }, (_, index) => ({ name: `Row ${index}`, revision: `row-${index}`, preset: {} })));
        const original = structuredClone(snapshot); let manager;
        const f = await setup({ api: 'openai', snapshot, dispatch: async (args, module) => {
            await module.withPresetChange(args.newName, async () => {
                await Promise.resolve();
                expect(manager.getPresetList().presets).toHaveLength(129);
                expect(manager.findPreset(args.newName)).toBe('128');
                expect(manager.findPreset('Alpha')).toBe('0');
                expect(manager.getPresetList().preset_names[args.newName]).toBe(128);
                expect(args.catalog).toHaveLength(128); expect(snapshot).toEqual(original);
            });
            await module.withPresetChange(args.newName, async () => {
                expect(manager.findPreset(args.newName)).toBeUndefined();
                expect(manager.getPresetList().presets).toHaveLength(128);
            });
            return true;
        } }); manager = f.manager;
        await expect(manager.renamePreset('New at full catalog')).resolves.toBeUndefined();
        expect(snapshot).toEqual(original); expect(manager.findPreset('New at full catalog')).toBeUndefined();
    });
});

describe('source PresetManager updateList', () => {
    const apis = ['openai', 'context', 'instruct', 'sysprompt', 'reasoning'];
    const kindFor = api => api === 'openai' ? 'chat-completion' : api;
    const observed = () => new Promise(resolve => setImmediate(resolve));
    async function setup({ api = 'openai', snapshot, dispatch, window = {}, bindings = {} } = {}) {
        const mock = fixture(), calls = [], release = Promise.withResolvers(), errors = [], logs = [];
        const module = frame(snapshot ? async () => snapshot : createExtensionResourceReader(mock.api), {
            updateSourcePresetList(args) { calls.push(args); return dispatch ? dispatch(args, module) : release.promise; },
            ...bindings,
        }, { toastr: { error: message => errors.push(message) }, console: { error: message => logs.push(message) }, ...window });
        await module.initialize();
        return { mock, module, manager: module.getPresetManager(api), calls, release, errors, logs };
    }
    test.each(apis.flatMap(api => ['Beta # %', 'New source # %'].map(name => [api, name])))('%s synchronously replaces/adds %s, returns void and observes one exact settings-selection transport', async (api, name) => {
        const f = await setup({ api }), before = f.manager.getPresetList(), kind = kindFor(api);
        const preset = { temperature: 0.24, extensions: { demo: { source: 'incoming', nested: [1] } }, content: 'Incoming current settings' };
        const admitted = structuredClone(preset), original = structuredClone(f.mock.data);
        expect(f.manager.updateList(name, preset)).toBeUndefined();
        const index = name === 'Beta # %' ? 1 : 2, revision = index === 1 ? 'rev-b' : null;
        expect(f.calls).toEqual([{
            kind, name, expectedRevision: revision, expectedActiveRevision: `active-${kind}`,
            catalog: [{ name: 'Alpha', revision: 'rev-a' }, { name: 'Beta # %', revision: 'rev-b' }], preset: admitted,
            revisions: api === 'openai' ? [] : (api === 'context' || api === 'instruct' ? ['context', 'instruct'] : [api]).map(kind => ({ kind, revision, activeRevision: `active-${kind}` })),
        }]);
        expect(f.manager.getAllPresets()).toEqual(index === 1 ? ['Alpha', name] : ['Alpha', 'Beta # %', name]);
        expect(f.manager.getSelectedPresetName()).toBe(name);
        expect(f.manager.getSelectedPreset()).toBe(api === 'openai' ? String(index) : name);
        expect(f.manager.getCompletionPresetByName(name)).toEqual(admitted);
        expect(f.manager.getPresetList().settings).toEqual(before.settings);
        expect(f.manager.readPresetExtensionField({ path: 'demo.source' })).toBe('active');
        expect(f.manager.getCompletionPresetByName('Alpha').extensions.demo.source).toBe('file');
        preset.extensions.demo.nested.push(2); preset.content = 'Caller edit';
        const detached = f.manager.getPresetList(); detached.presets[index].extensions.demo.nested.push(3);
        expect(f.calls[0].preset).toEqual(admitted); expect(f.manager.getCompletionPresetByName(name)).toEqual(admitted);
        expect(f.mock.data).toEqual(original);
        await Promise.resolve(); expect(f.manager.getSelectedPresetName()).toBe(name);
        f.release.resolve(true); await observed();
        expect(f.manager.getPresetList()).toEqual(before); expect(f.mock.data).toEqual(original);
        expect(f.errors).toEqual([]); expect(f.logs).toEqual([]);
        // A detached trusted host may succeed without retiring the realm. Its old
        // snapshot is restored, and a later explicit operation is admitted normally.
        expect(f.manager.updateList(name, admitted)).toBeUndefined(); await observed();
        expect(f.calls).toHaveLength(2); expect(f.manager.getPresetList()).toEqual(before);
    });
    test.each(['context', 'instruct'])('%s fences an absent paired same-name file, rather than the old active file', async api => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), paired = api === 'context' ? 'instruct' : 'context';
        snapshot.catalogs.find(item => item.kind === paired).presets.pop();
        const f = await setup({ api, snapshot }); f.manager.updateList('Beta # %', {});
        expect(f.calls[0].revisions.find(item => item.kind === paired)).toEqual({ kind: paired, revision: null, activeRevision: `active-${paired}` });
        f.release.resolve(true); await observed();
    });
    test.each(apis.flatMap(api => ['2', 'New numeric'].map(name => [api, name])))('%s preserves native numeric slots/options and a detached old snapshot for %s', async (api, name) => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), current = snapshot.catalogs.find(item => item.kind === kindFor(api));
        current.presets = [current.presets[0], ...['10', '2'].map(name => ({ name, revision: `rev-${name}`, preset: { name } }))];
        const original = structuredClone(snapshot), f = await setup({ api, snapshot }), before = f.manager.getPresetList();
        f.manager.updateList(name, { content: 'Incoming' });
        expect(f.manager.getAllPresets()).toEqual(name === '2' ? ['Alpha', '10', '2'] : ['Alpha', '10', '2', name]);
        expect(f.manager.findPreset('10')).toBe(api === 'openai' ? '1' : '10');
        expect(f.manager.findPreset('2')).toBe(api === 'openai' ? '2' : '2');
        expect(f.manager.findPreset(name)).toBe(api === 'openai' ? name === '2' ? '2' : '3' : name);
        if (api === 'openai') expect(f.manager.getPresetList().preset_names).toEqual({ Alpha: 0, 10: 1, 2: 2, ...(name === '2' ? {} : { [name]: 3 }) });
        expect(f.calls[0].catalog).toEqual(original.catalogs.find(item => item.kind === kindFor(api)).presets.map(({ name, revision }) => ({ name, revision })));
        expect(snapshot).toEqual(original); f.release.resolve(true); await observed();
        expect(f.manager.getPresetList()).toEqual(before); expect(snapshot).toEqual(original);
    });
    test.each(apis)('%s admits a transient 129th row from a full inspected 128-row catalog', async api => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), current = snapshot.catalogs.find(item => item.kind === kindFor(api));
        current.presets.push(...Array.from({ length: 126 }, (_, index) => ({ name: `Row ${index}`, revision: `row-${index}`, preset: {} })));
        const original = structuredClone(snapshot), f = await setup({ api, snapshot });
        f.manager.updateList('New at limit', { content: 'Transient' });
        expect(f.manager.getPresetList().presets[128]).toEqual({ content: 'Transient' });
        expect(f.manager.findPreset('New at limit')).toBe(api === 'openai' ? '128' : 'New at limit');
        expect(f.calls[0].catalog).toEqual(current.presets.map(({ name, revision }) => ({ name, revision })));
        expect(snapshot).toEqual(original); f.release.resolve(true); await observed();
        expect(f.manager.findPreset('New at limit')).toBeUndefined(); expect(snapshot).toEqual(original);
    });
    test.each(apis)('%s retains its pending view throughout matching BEFORE awaits and until host settlement', async api => {
        const entered = Promise.withResolvers(), callbackRelease = Promise.withResolvers(), hostRelease = Promise.withResolvers();
        let manager;
        const f = await setup({ api, dispatch: async (_args, module) => {
            await module.withPresetChange('Incoming', async () => {
                expect(manager.getSelectedPresetName()).toBe('Incoming');
                await Promise.resolve(); entered.resolve(); await callbackRelease.promise;
                expect(manager.getCompletionPresetByName('Incoming')).toEqual({ content: 'Incoming' });
                expect(manager.getSelectedPresetName()).toBe('Incoming');
            });
            expect(manager.getSelectedPresetName()).toBe('Incoming');
            expect(manager.getCompletionPresetByName('Incoming')).toEqual({ content: 'Incoming' });
            await hostRelease.promise; return true;
        } }); manager = f.manager; const before = manager.getPresetList();
        manager.updateList('Incoming', { content: 'Incoming' }); await entered.promise;
        expect(manager.getSelectedPresetName()).toBe('Incoming');
        callbackRelease.resolve(); await observed();
        expect(manager.getSelectedPresetName()).toBe('Incoming');
        hostRelease.resolve(); await observed(); expect(manager.getPresetList()).toEqual(before);
    });
    test('keeps OpenAI incoming selection and nested saved rows visible across awaited matching callbacks without mutating the snapshot', async () => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), original = structuredClone(snapshot);
        let manager;
        const f = await setup({ snapshot, dispatch: async (_args, module) => {
            await module.withPresetChange('Incoming', async () => {
                await module.withPresetChange('Incoming', async () => {
                    const saved = { name: 'Alpha', preset: { temperature: 0.12 } };
                    module.applySavedPreset(saved); saved.preset.temperature = 0;
                    module.applySavedPreset({ name: 'Nested', preset: { temperature: 0.36 } });
                    await Promise.resolve();
                    expect(manager.getCompletionPresetByName('Alpha')).toEqual({ temperature: 0.12 });
                    expect(manager.getCompletionPresetByName('Incoming')).toEqual({ temperature: 0.24 });
                    expect(manager.findPreset('Incoming')).toBe('2'); expect(manager.findPreset('Nested')).toBe('3');
                    expect(manager.getSelectedPresetName()).toBe('Incoming'); expect(manager.getSelectedPreset()).toBe('2');
                    expect(manager.getPresetList().settings.temp_openai).toBe(0.8);
                    expect(snapshot).toEqual(original);
                });
                await Promise.resolve(); expect(manager.getSelectedPresetName()).toBe('Incoming');
            });
            expect(manager.getSelectedPresetName()).toBe('Incoming');
            expect(manager.getCompletionPresetByName('Nested')).toEqual({ temperature: 0.36 });
            return true;
        } }); manager = f.manager; const before = manager.getPresetList();
        expect(manager.updateList('Incoming', { temperature: 0.24 })).toBeUndefined(); await observed();
        expect(f.errors).toEqual([]); expect(manager.getPresetList()).toEqual(before); expect(snapshot).toEqual(original);
    });
    test('blocks concurrent public mutations and unrelated memory callbacks but allows reads while pending', async () => {
        const writes = [], f = await setup({ bindings: {
            saveSourcePreset: async () => { writes.push('save'); }, renameSourcePreset: async () => { writes.push('rename'); return true; },
            deleteSourcePreset: async () => { writes.push('delete'); return true; }, selectPreset: async () => { writes.push('select'); },
            selectTemplate: async () => { writes.push('template'); }, writePresetExtension: async () => { writes.push('extension'); },
            popup: { Popup: { show: { input: async () => { writes.push('popup'); return 'New'; } } } }, isPresetActive: () => true,
        } });
        f.manager.updateList('Incoming', { temperature: 0.24 });
        expect(() => f.manager.updateList('Second', {})).toThrow('pending');
        for (const api of ['openai', 'context']) {
            const manager = f.module.getPresetManager(api);
            await expect(manager.savePreset('Alpha', {})).rejects.toThrow('pending');
            await expect(manager.renamePreset('Other')).rejects.toThrow('pending');
            await expect(manager.deletePreset()).rejects.toThrow('pending');
            await expect(manager.selectPreset(api === 'openai' ? '0' : 'Alpha')).rejects.toThrow('pending');
            await expect(manager.writePresetExtensionField({ path: 'demo', value: 1 })).rejects.toThrow('pending');
            await expect(manager.savePresetAs()).rejects.toThrow('pending');
        }
        expect(() => f.module.applySavedPreset({ name: 'Other', preset: {} })).toThrow('matching preset-change');
        let emitted = false;
        await expect(f.module.withPresetChange('Other', () => { emitted = true; })).rejects.toThrow('matching preset-change');
        expect(emitted).toBe(false); expect(writes).toEqual([]);
        expect(f.manager.getSelectedPresetName()).toBe('Incoming'); expect(f.manager.getPresetList().settings.temp_openai).toBe(0.8);
        f.release.resolve(true); await observed(); expect(f.calls).toHaveLength(1);
    });
    test.each([undefined, null, false, 3, {}, [], '', ' ', 'in_use', ' Alpha', '../escape', 'a/b', 'trailing.', 'é'.repeat(101)])('synchronously rejects invalid name %p before admitting transport', async name => {
        const f = await setup(); expect(() => f.manager.updateList(name, {})).toThrow('name is invalid'); expect(f.calls).toEqual([]);
        f.manager.updateList('Valid', {}); f.release.resolve(true); await observed(); expect(f.calls).toHaveLength(1);
    });
    test.each(['__proto__', 'constructor', 'é'.repeat(100), 'Literal # % [name]'])('preserves exact valid name %s', async name => {
        const f = await setup(); f.manager.updateList(name, {}); expect(f.calls[0].name).toBe(name);
        expect(f.manager.getSelectedPresetName()).toBe(name); expect(f.manager.findPreset(name)).toBe('2');
        f.release.resolve(true); await observed();
    });
    test.each(['file', 'other-file', 'active', 'paired-file', 'paired-active', 'duplicate', 'invalid-name', 'too-many'])('synchronously rejects uninspected %s without publishing a callback', async missing => {
        const mock = fixture(), snapshot = await createExtensionResourceReader(mock.api)('presets.snapshot', {}), current = snapshot.catalogs.find(item => item.kind === 'context'), paired = snapshot.catalogs.find(item => item.kind === 'instruct');
        if (missing === 'file') delete current.presets[1].revision;
        if (missing === 'other-file') current.presets[0].revision = '';
        if (missing === 'active') current.activeRevision = '';
        if (missing === 'paired-file') delete paired.presets[1].revision;
        if (missing === 'paired-active') paired.activeRevision = '';
        if (missing === 'duplicate') current.presets.push({ ...current.presets[0] });
        if (missing === 'invalid-name') current.presets[0].name = '../bad';
        if (missing === 'too-many') current.presets.push(...Array.from({ length: 127 }, (_, index) => ({ name: `Row ${index}`, revision: `rev-${index}`, preset: {} })));
        const f = await setup({ api: 'context', snapshot }); expect(() => f.manager.updateList('Beta # %', {})).toThrow(); expect(f.calls).toEqual([]);
    });
    test.each([
        () => undefined, () => [], () => ({ api_key: 'secret' }), () => ({ nested: { custom_url: 'https://private.invalid' } }),
        () => ({ url: 'https://private.invalid' }), () => ({ text: 'https://user:secret@private.invalid' }),
        () => JSON.parse('{"__proto__":{"unsafe":true}}'), () => ({ constructor: {} }), () => ({ value: NaN }),
        () => ({ value: () => 1 }), () => new Date(), () => ({ value: 'é'.repeat(524_288) }),
        () => { const value = {}; value.self = value; return value; }, () => ({ value: new Array(2) }),
        () => ({ [Symbol('private')]: true }), () => { const value = {}; Object.defineProperty(value, 'value', { enumerable: true, get() { throw Error('Accessor must not execute'); } }); return value; },
    ])('rejects nonpublic or unbounded input synchronously before any host call', async make => {
        const f = await setup(), before = f.manager.getPresetList(); expect(() => f.manager.updateList('Incoming', make())).toThrow();
        expect(f.calls).toEqual([]); expect(f.manager.getPresetList()).toEqual(before);
        f.manager.updateList('Incoming', {}); f.release.resolve(true); await observed(); expect(f.calls).toHaveLength(1);
    });
    test('rejects reentrant mutations and callbacks during serialization, then checks revocation again before publishing', async () => {
        let active = true, attempted = false, emitted = false; const callbacks = [];
        const f = await setup({ bindings: { isPresetActive: () => active } }), before = f.manager.getPresetList();
        const input = new Proxy({ temperature: 0.24 }, { ownKeys(target) {
            if (!attempted) {
                attempted = true;
                expect(() => f.manager.updateList('Reentrant', {})).toThrow('pending');
                expect(() => f.module.applySavedPreset({ name: 'Reentrant', preset: {} })).toThrow('matching preset-change');
                callbacks.push(expect(f.module.withPresetChange('Incoming', () => { emitted = true; })).rejects.toThrow('not been admitted'));
                active = false;
            }
            return Reflect.ownKeys(target);
        } });
        expect(() => f.manager.updateList('Incoming', input)).toThrow('new approval'); await Promise.all(callbacks);
        expect(emitted).toBe(false); expect(f.calls).toEqual([]); expect(f.manager.getPresetList()).toEqual(before);
        active = true; f.manager.updateList('Incoming', {}); f.release.resolve(true); await observed(); expect(f.calls).toHaveLength(1);
    });
    test('rejects revoked and already staged input synchronously without invoking the host', async () => {
        let active = false; const f = await setup({ bindings: { isPresetActive: () => active } });
        expect(() => f.manager.updateList('Incoming', {})).toThrow('new approval'); active = true;
        await f.module.withPresetChange('Alpha', () => { expect(() => f.manager.updateList('Incoming', {})).toThrow('staged preset-change'); });
        expect(f.calls).toEqual([]);
    });
    test.each(['reject', 'throw', false, undefined, { selected: true }])('observes %p failure without exposing secrets, restores staging and prevents replay even with an always-active stub', async result => {
        const secret = 'PRIVATE_TRANSPORT_PAYLOAD', f = await setup({ dispatch: () => {
            if (result === 'throw') throw Error(secret);
            return result === 'reject' ? Promise.reject(Error(secret)) : Promise.resolve(result);
        }, bindings: { isPresetActive: () => true, saveSourcePreset: async () => {}, renameSourcePreset: async () => true, deleteSourcePreset: async () => true } });
        const before = f.manager.getPresetList(); expect(f.manager.updateList('Incoming', { content: 'Public' })).toBeUndefined();
        await observed();
        expect(f.manager.getPresetList()).toEqual(before); expect(f.errors).toHaveLength(1); expect(f.logs).toEqual(f.errors);
        expect(f.errors[0]).toContain('do not replay'); expect(JSON.stringify([f.errors, f.logs])).not.toContain(secret);
        expect(() => f.manager.updateList('Incoming', {})).toThrow('new approval');
        await expect(f.manager.savePreset('Incoming', {})).rejects.toThrow('new approval');
        await expect(f.manager.renamePreset('Other')).rejects.toThrow('new approval');
        await expect(f.manager.deletePreset()).rejects.toThrow('new approval'); expect(f.calls).toHaveLength(1);
    });
    test('observes rejected BEFORE and even throwing error reporters without leaving staging or an unhandled rejection', async () => {
        const f = await setup({ dispatch: async (_args, module) => module.withPresetChange('Incoming', async () => {
            await Promise.resolve(); throw Error('Private callback payload');
        }), window: { toastr: { error() { throw Error('Reporter failed'); } }, console: { error() { throw Error('Logger failed'); } } } });
        const before = f.manager.getPresetList(); expect(f.manager.updateList('Incoming', {})).toBeUndefined(); await observed();
        expect(f.manager.getPresetList()).toEqual(before); expect(() => f.manager.updateList('Incoming', {})).toThrow('new approval');
        expect(f.calls).toHaveLength(1);
    });
    test('blocks list updates during source save, rename and deletion without publishing another transport', async () => {
        const waiting = Promise.withResolvers(), f = await setup({ bindings: {
            saveSourcePreset: async () => { await waiting.promise; },
            renameSourcePreset: async () => { await waiting.promise; return true; },
            deleteSourcePreset: async () => { await waiting.promise; return true; },
        } });
        const saving = f.manager.savePreset('Alpha', {}, { skipUpdate: true });
        expect(() => f.manager.updateList('Incoming', {})).toThrow('pending');
        waiting.resolve(); await saving;
        const renaming = f.manager.renamePreset('Other');
        expect(() => f.manager.updateList('Incoming', {})).toThrow('pending'); await renaming;
        const deleting = f.manager.deletePreset('Alpha');
        expect(() => f.manager.updateList('Incoming', {})).toThrow('pending'); await deleting;
        expect(f.calls).toEqual([]);
    });
    test('admits source current settings as supplied, not the saved named file, and rejects an unknown manager API', async () => {
        const f = await setup({ api: 'sysprompt' });
        const current = f.manager.getPresetSettings('Beta # %');
        expect(current.extensions.demo.source).toBe('active');
        expect(f.manager.getCompletionPresetByName('Beta # %').extensions.demo.source).toBe('named');
        f.manager.updateList('Beta # %', current);
        expect(f.calls[0].preset).toEqual(current);
        expect(f.manager.getCompletionPresetByName('Beta # %')).toEqual(current);
        f.release.resolve(true); await observed();
        f.manager.apiId = 'unknown';
        expect(() => f.manager.updateList('Incoming', {})).toThrow('preset manager API'); expect(f.calls).toHaveLength(1);
    });
    test('exposes the admitted view to synchronous host entry but blocks recursive publication', async () => {
        let manager;
        const f = await setup({ dispatch: (_args, module) => {
            expect(manager.getSelectedPresetName()).toBe('Incoming');
            expect(manager.getCompletionPresetByName('Incoming')).toEqual({ temperature: 0.24 });
            expect(() => manager.updateList('Recursive', {})).toThrow('pending');
            return module.withPresetChange('Incoming', async () => {
                await Promise.resolve(); expect(manager.getSelectedPreset()).toBe('2'); return true;
            });
        } }); manager = f.manager; const before = manager.getPresetList();
        expect(manager.updateList('Incoming', { temperature: 0.24 })).toBeUndefined();
        await observed(); expect(f.calls).toHaveLength(1); expect(f.errors).toEqual([]); expect(manager.getPresetList()).toEqual(before);
    });
});

describe('owned source preset selector projection', () => {
    const realms = [];
    afterEach(() => { for (const realm of realms.splice(0)) realm.window.close(); });
    async function setup({ snapshot, bindings = {}, holder = true, realJQuery = true } = {}) {
        const dom = new JSDOM(`<html><body>${holder ? '<div id="top-settings-holder"></div>' : ''}</body></html>`, { url: 'https://presets.invalid/' });
        realms.push(dom);
        const { window } = dom, errors = [], mock = fixture();
        window._ = lodash;
        if (realJQuery) window.jQuery = window.$ = jquery(window);
        window.console.error = message => errors.push(message);
        const state = snapshot ?? await createExtensionResourceReader(mock.api)('presets.snapshot', {});
        const module = install(window, { request: async () => state, settingKeys: PRESET_SETTING_KEYS, unsupported: name => { throw Error(`Unsupported: ${name}`); }, ...bindings })['/scripts/preset-manager.js'];
        await module.initialize();
        return { window, document: window.document, module, manager: module.getPresetManager('openai'), state, errors };
    }
    const rows = manager => Array.from(manager.select[0].options, option => [option.text, option.value, option.selected]);
    const selected = manager => {
        expect(manager.select.find('option:selected').val()).toBe(manager.getSelectedPreset());
        expect(manager.select.find('option:selected').text()).toBe(manager.getSelectedPresetName());
    };
    const settled = () => new Promise(resolve => setImmediate(resolve));

    test('creates real realm jQuery selectors with initial source names, numeric slots and keyed template values', async () => {
        const f = await setup();
        const ids = { openai: 'settings_preset_openai', context: 'context_presets', instruct: 'instruct_presets', sysprompt: 'sysprompt_select', reasoning: 'reasoning_select' };
        for (const [api, id] of Object.entries(ids)) {
            const manager = f.module.getPresetManager(api), select = manager.select;
            expect(select).toBeInstanceOf(f.window.jQuery);
            expect(select).toBe(manager.select);
            expect(select[0]).toBe(f.document.getElementById(id));
            expect(select[0]).toBeInstanceOf(f.window.HTMLSelectElement);
            expect(select[0].parentElement).toBe(f.document.getElementById('top-settings-holder'));
            expect(rows(manager)).toEqual([['Alpha', api === 'openai' ? '0' : 'Alpha', true], ['Beta # %', api === 'openai' ? '1' : 'Beta # %', false]]);
            expect(select.find('option').map((_, option) => option.text).get()).toEqual(manager.getAllPresets());
            selected(manager);
        }
        expect(f.document.querySelectorAll('#settings_preset_openai')).toHaveLength(1);
        expect(f.document.body.textContent).not.toContain('private');
    });

    test.each([{ holder: false }, { realJQuery: false }])('keeps selector DOM unsupported without its browser capabilities: %p', async options => {
        const f = await setup(options);
        expect(() => f.manager.select).toThrow('selector DOM');
        expect(f.manager.getAllPresets()).toEqual(['Alpha', 'Beta # %']);
        expect(f.document.querySelector('select')).toBeNull();
    });

    test.each(['context', 'instruct', 'sysprompt', 'reasoning'])('routes the keyed %s selector through inspected template revisions', async api => {
        const mutations = [], f = await setup({ bindings: { selectTemplate: async args => mutations.push(args) } });
        const manager = f.module.getPresetManager(api);
        manager.select.val('Beta # %');
        manager.select.trigger('change');
        await settled();
        expect(mutations).toEqual([{ kind: api, name: 'Beta # %', revisions: (api === 'context' || api === 'instruct' ? ['context', 'instruct'] : [api]).map(kind => ({ kind, revision: 'rev-b', activeRevision: `active-${kind}` })) }]);
        selected(manager);
        expect(manager.select.val()).toBe('Alpha');
        expect(f.errors).toEqual([]);
    });

    test('projects BEFORE selection and nested saved additions across awaits and restores overlapping views independently', async () => {
        const f = await setup(), alpha = f.manager.select.find('option')[0], beta = f.manager.select.find('option')[1];
        const firstRelease = Promise.withResolvers(), secondRelease = Promise.withResolvers();
        const first = f.module.withPresetChange('Beta # %', async () => {
            selected(f.manager);
            expect(f.manager.select.val()).toBe('1');
            f.module.applySavedPreset({ name: 'Nested saved', preset: { temperature: 0.2 } });
            f.module.applySavedPreset({ name: 'Nested saved', preset: { temperature: 0.3 } });
            expect(rows(f.manager)).toEqual([['Alpha', '0', false], ['Beta # %', '1', true], ['Nested saved', '2', false]]);
            await firstRelease.promise;
        });
        const second = f.module.withPresetChange('Alpha', async () => {
            selected(f.manager);
            await secondRelease.promise;
        });
        firstRelease.resolve(); await first;
        selected(f.manager);
        expect(f.manager.select.val()).toBe('0');
        secondRelease.resolve(); await second;
        await expect(f.module.withPresetChange('Beta # %', async () => { selected(f.manager); await Promise.resolve(); throw Error('listener failed'); })).rejects.toThrow('listener failed');
        selected(f.manager);
        expect(f.manager.select.find('option')[0]).toBe(alpha);
        expect(f.manager.select.find('option')[1]).toBe(beta);
        expect(f.manager.findPreset('Nested saved')).toBe('2');
    });

    test('publishes staged source lists before BEFORE and nested saved callbacks without extra options or selection mutations', async () => {
        const release = Promise.withResolvers(), entered = Promise.withResolvers(), mutations = [], changes = [];
        let f;
        f = await setup({ bindings: {
            selectPreset: name => mutations.push(name),
            updateSourcePresetList: async args => {
                mutations.push(args.name);
                expect(rows(f.manager)).toEqual([['Alpha', '0', false], ['Beta # %', '1', false], ['Incoming', '2', true]]);
                await f.module.withPresetChange('Incoming', async () => {
                    selected(f.manager);
                    await f.module.withPresetChange('Incoming', async () => {
                        f.module.applySavedPreset({ name: 'Nested', preset: { temperature: 0.36 } });
                        f.module.applySavedPreset({ name: 'Nested', preset: { temperature: 0.37 } });
                        expect(f.manager.select.find('option').map((_, option) => option.text).get()).toEqual(f.manager.getAllPresets());
                        expect(f.manager.select.find('option').map((_, option) => option.value).get()).toEqual(['0', '1', '2', '3']);
                        selected(f.manager);
                        entered.resolve(); await release.promise;
                    });
                });
                return true;
            },
        } });
        f.manager.select.on('change.sourceObserver', () => changes.push(f.manager.select.val()));
        f.manager.updateList('Incoming', { temperature: 0.24 });
        await entered.promise;
        expect(f.manager.getCompletionPresetByName('Nested')).toEqual({ temperature: 0.37 });
        release.resolve(); await settled();
        expect(rows(f.manager)).toEqual([['Alpha', '0', true], ['Beta # %', '1', false]]);
        expect(mutations).toEqual(['Incoming']);
        expect(changes).toEqual(['2']);
        expect(f.errors).toEqual([]);
    });

    test.each([true, false])('keeps removed OpenAI slots stable during deletion and projects final fallback snapshots (implicit=%p)', async implicit => {
        const mutations = [], changes = [];
        let f;
        f = await setup({ bindings: { deleteSourcePreset: async args => {
            mutations.push(args.name);
            expect(rows(f.manager)).toEqual([['Beta # %', '1', true]]);
            expect(f.manager.findPreset('Alpha')).toBeUndefined();
            selected(f.manager);
            await f.module.withPresetChange('Beta # %', async () => { await Promise.resolve(); selected(f.manager); });
            const next = structuredClone(f.state), current = next.catalogs[0];
            current.presets.shift();
            // The old active name also exercises selected-name fallback after removal.
            f.module.applySavedPresetState(next);
            expect(rows(f.manager)).toEqual([['Beta # %', '1', true]]);
            return true;
        }, selectPreset: name => mutations.push(`unexpected selection: ${name}`) } });
        f.manager.select.on('change.sourceObserver', () => changes.push('change'));
        await f.manager.deletePreset(implicit ? undefined : 'Alpha');
        expect(rows(f.manager)).toEqual([['Beta # %', '0', true]]);
        selected(f.manager);
        expect(mutations).toEqual(['Alpha']);
        expect(changes).toEqual(['change']);
    });

    test('keeps the old rename option through native BEFORE and then projects the final renamed catalog', async () => {
        const mutations = [];
        let f;
        f = await setup({ bindings: { renameSourcePreset: async args => {
            mutations.push([args.name, args.newName]);
            await f.module.withPresetChange(args.newName, async () => {
                expect(rows(f.manager)).toEqual([['Alpha', '0', false], ['Beta # %', '1', false], ['Renamed', '2', true]]);
                selected(f.manager);
                await Promise.resolve();
                selected(f.manager);
            });
            const next = structuredClone(f.state), current = next.catalogs[0];
            current.presets[0].name = args.newName;
            current.activeName = args.newName;
            f.module.applySavedPresetState(next);
            return true;
        }, selectPreset: name => mutations.push(name) } });
        await f.manager.renamePreset('Renamed');
        expect(rows(f.manager)).toEqual([['Renamed', '0', true], ['Beta # %', '1', false]]);
        selected(f.manager);
        expect(mutations).toEqual([['Alpha', 'Renamed']]);
    });

    test('applies repeated saved state silently, retains matching option nodes and never duplicates named options', async () => {
        const mutations = [], changes = [], f = await setup({ bindings: { selectPreset: name => mutations.push(name) } });
        const select = f.manager.select, beta = select.find('option')[1], next = structuredClone(f.state);
        next.catalogs[0].activeName = 'Beta # %';
        next.catalogs[0].presets.push({ name: '<Saved # %>', revision: 'saved', preset: { temperature: 0.1 } });
        select.on('change.sourceObserver', () => changes.push(select.val()));
        f.module.applySavedPresetState(next);
        f.module.applySavedPresetState(structuredClone(next));
        f.module.applySavedPreset({ name: '<Saved # %>', preset: { temperature: 0.2 } });
        f.module.applySavedPreset({ name: '<Saved # %>', preset: { temperature: 0.3 } });
        expect(rows(f.manager)).toEqual([['Alpha', '0', false], ['Beta # %', '1', true], ['<Saved # %>', '2', false]]);
        expect(select.find('option')[1]).toBe(beta);
        expect(select.find('option').eq(2).children()).toHaveLength(0);
        selected(f.manager);
        expect(mutations).toEqual([]);
        expect(changes).toEqual([]);
    });

    test('notifies native fallback and Slash selection before BEFORE without another application or nested notification', async () => {
        const order = [], mutations = [], reentries = [];
        const f = await setup({ bindings: { selectPreset: name => { mutations.push(name); return true; } } });
        const original = f.manager.getPresetList(), select = f.manager.select;
        select.on('change.sourceObserver', () => {
            order.push(['change', select.val(), f.manager.getSelectedPresetName()]);
            expect(f.manager.getPresetList()).toEqual(original);
            reentries.push(expect(f.manager.selectPreset('0')).rejects.toThrow('pending'));
        });
        await f.module.withPresetChange('Beta # %', async () => {
            order.push(['BEFORE', select.val()]);
            selected(f.manager);
            await Promise.resolve();
            await f.module.withPresetChange('Beta # %', async () => { selected(f.manager); });
            const next = structuredClone(f.state);
            next.catalogs[0].activeName = 'Beta # %';
            f.module.applySavedPresetState(next);
        });
        await Promise.all(reentries);
        expect(order).toEqual([['change', '1', 'Beta # %'], ['BEFORE', '1']]);
        expect(mutations).toEqual([]);
        expect(select.val()).toBe('1');
        selected(f.manager);
    });

    test('restores the inspected selector and pending guard when a native change observer throws before BEFORE', async () => {
        const mutations = [], events = [], failure = Error('Source change failed');
        const f = await setup({ bindings: { selectPreset: name => { mutations.push(name); return true; } } });
        f.manager.select.on('change.sourceObserver', () => { throw failure; });
        await expect(f.module.withPresetChange('Beta # %', () => events.push('BEFORE'))).rejects.toBe(failure);
        expect(events).toEqual([]);
        expect(f.manager.select.val()).toBe('0');
        selected(f.manager);
        f.manager.select.off('change.sourceObserver');
        await f.manager.selectPreset('1');
        expect(mutations).toEqual(['Beta # %']);
    });

    test.each(['pagehide', 'replacement'])('does not notify or enter native BEFORE after selector owner %s', async retirement => {
        const f = await setup(), changes = [], events = [], select = f.manager.select;
        select.on('change.sourceObserver', () => changes.push(select.val()));
        if (retirement === 'pagehide') f.window.dispatchEvent(new f.window.Event('pagehide'));
        else select[0].replaceWith(f.document.createElement('select'));
        await expect(f.module.withPresetChange('Beta # %', () => events.push('BEFORE'))).rejects.toThrow('active browser selector owner');
        expect(changes).toEqual([]);
        expect(events).toEqual([]);
        expect(f.manager.getSelectedPresetName()).toBe('Alpha');
    });

    test.each(['manager', 'helper'])('emits one synchronous incoming %s change before native BEFORE and awaits the full application', async caller => {
        const order = [], before = Promise.withResolvers(), apply = Promise.withResolvers(), applying = Promise.withResolvers();
        let f;
        f = await setup({ bindings: { selectPreset: async name => {
            order.push(['native', name]);
            await f.module.withPresetChange(name, async () => {
                order.push(['BEFORE', f.manager.select.val()]);
                selected(f.manager);
                await before.promise;
            });
            applying.resolve();
            await apply.promise;
            const next = structuredClone(f.state);
            next.catalogs[0].activeName = name;
            f.module.applySavedPresetState(next);
            order.push(['AFTER', f.manager.select.val()]);
            return true;
        } } });
        const original = f.manager.getPresetList(), select = f.manager.select;
        select.on('change.sourceObserver', event => {
            expect(event.target).toBe(select[0]);
            order.push(['change', select.val(), select.find('option:selected').text()]);
            // Requested DOM state is not a persisted or native-confirmed catalog.
            expect(f.manager.getSelectedPresetName()).toBe('Beta # %');
            expect(f.manager.getSelectedPreset()).toBe('1');
            expect(f.manager.getPresetList()).toEqual(original);
        });
        let complete = false;
        const selecting = (caller === 'manager' ? f.manager.selectPreset('1') : f.module.selectPreset('Beta # %')).then(result => { complete = true; return result; });
        expect(order).toEqual([['change', '1', 'Beta # %'], ['native', 'Beta # %'], ['BEFORE', '1']]);
        expect(select.val()).toBe('1');
        selected(f.manager);
        await Promise.resolve(); expect(complete).toBe(false);
        before.resolve(); await applying.promise;
        expect(complete).toBe(false);
        expect(select.val()).toBe('1');
        selected(f.manager);
        expect(f.manager.getPresetList()).toEqual(original);
        apply.resolve();
        await expect(selecting).resolves.toBe(caller === 'manager' ? undefined : true);
        expect(order).toEqual([['change', '1', 'Beta # %'], ['native', 'Beta # %'], ['BEFORE', '1'], ['AFTER', '1']]);
        selected(f.manager);
        expect(f.errors).toEqual([]);
    });

    test.each(['openai', 'context', 'instruct', 'sysprompt', 'reasoning'])('preserves incoming direct %s change values for every listener before native admission', async api => {
        const changes = [], mutations = [], entered = Promise.withResolvers(), release = Promise.withResolvers();
        const native = async args => { mutations.push(args); entered.resolve(); await release.promise; };
        const f = await setup({ bindings: { selectPreset: native, selectTemplate: native } });
        const manager = f.module.getPresetManager(api), select = manager.select, value = manager.findPreset('Beta # %');
        select.on('change.sourceObserver', () => changes.push([select.val(), select.find('option:selected').text()]));
        select.val(value).trigger('change');
        expect(changes).toEqual([[value, 'Beta # %']]);
        expect(select.val()).toBe(value);
        expect(manager.getSelectedPresetName()).toBe('Beta # %');
        selected(manager);
        expect(mutations).toEqual([]);
        await entered.promise;
        expect(mutations).toEqual([api === 'openai' ? 'Beta # %' : { kind: api, name: 'Beta # %', revisions: (api === 'context' || api === 'instruct' ? ['context', 'instruct'] : [api]).map(kind => ({ kind, revision: 'rev-b', activeRevision: `active-${kind}` })) }]);
        release.resolve(); await settled();
        selected(manager);
        expect(changes).toEqual([[value, 'Beta # %']]);
        expect(f.errors).toEqual([]);
    });

    test.each(['context', 'instruct', 'sysprompt', 'reasoning'])('emits a single programmatic keyed %s change and awaits its native application', async api => {
        const changes = [], mutations = [], release = Promise.withResolvers();
        const f = await setup({ bindings: { selectTemplate: async args => { mutations.push(args); await release.promise; } } });
        const manager = f.module.getPresetManager(api), select = manager.select;
        select.on('change.sourceObserver', () => changes.push([select.val(), mutations.length]));
        let complete = false;
        const selecting = manager.selectPreset('Beta # %').then(result => { complete = true; return result; });
        expect(changes).toEqual([['Beta # %', 0]]);
        expect(mutations).toEqual([{ kind: api, name: 'Beta # %', revisions: (api === 'context' || api === 'instruct' ? ['context', 'instruct'] : [api]).map(kind => ({ kind, revision: 'rev-b', activeRevision: `active-${kind}` })) }]);
        await Promise.resolve(); expect(complete).toBe(false);
        release.resolve(); await expect(selecting).resolves.toBeUndefined();
        selected(manager);
        expect(changes).toEqual([['Beta # %', 0]]);
    });

    test('blocks synchronous listener and pending cross-API reentry without another change or native admission', async () => {
        const mutations = [], changes = [], reentries = [], release = Promise.withResolvers();
        const f = await setup({ bindings: {
            selectPreset: async name => { mutations.push(name); await release.promise; return true; },
            selectTemplate: async args => mutations.push(args),
            updateSourcePresetList: async args => mutations.push(args),
        } });
        const select = f.manager.select;
        select.on('change.sourceObserver', () => {
            changes.push(select.val());
            reentries.push(expect(f.manager.selectPreset('0')).rejects.toThrow('already pending'));
            reentries.push(expect(f.module.getPresetManager('context').selectPreset('Alpha')).rejects.toThrow('already pending'));
            expect(() => f.manager.updateList('Intruder', {})).toThrow('already pending');
        });
        const selecting = f.manager.selectPreset('1');
        await Promise.all(reentries);
        await expect(f.module.selectPreset('Alpha')).rejects.toThrow('already pending');
        // A separate UI request while native application is pending is ignored, not queued.
        select.off('change.sourceObserver').val('0').trigger('change');
        expect(mutations).toEqual(['Beta # %']);
        release.resolve(); await selecting; await settled();
        expect(changes).toEqual(['1']);
        expect(mutations).toEqual(['Beta # %']);
        selected(f.manager);
        expect(f.errors).toEqual([]);
    });

    test.each(['unapproved', 'unbound', 'invalid', 'missing', 'template-revision'])('does not synthesize programmatic change or admit a native operation for %s input', async failure => {
        const mutations = [], changes = [];
        const f = await setup({ bindings: {
            isPresetActive: () => failure !== 'unapproved',
            ...(failure === 'unbound' ? {} : { selectPreset: async name => { mutations.push(name); return true; } }),
            selectTemplate: async args => mutations.push(args),
        } });
        for (const api of ['openai', 'context']) f.module.getPresetManager(api).select.on('change.sourceObserver', () => changes.push(api));
        if (failure === 'template-revision') delete f.state.catalogs.find(item => item.kind === 'context').activeRevision;
        if (failure === 'missing') await expect(f.module.selectPreset('Missing')).resolves.toBe(false);
        else if (failure === 'template-revision') await expect(f.module.getPresetManager('context').selectPreset('Beta # %')).rejects.toThrow('inspected revisions');
        else await expect(f.manager.selectPreset(failure === 'invalid' ? '999' : '1')).rejects.toThrow(/new approval|not bound|inspected OpenAI option/);
        expect(changes).toEqual([]);
        expect(mutations).toEqual([]);
        selected(f.manager);
    });

    test.each(['native', 'listener', 'receipt'])('restores inspected state after %s failure without successful callbacks or automatic replay', async failure => {
        const changes = [], mutations = [], error = Error('Outcome unknown; do not replay.');
        const f = await setup({ bindings: { selectPreset: async name => {
            mutations.push(name);
            if (failure === 'native') throw error;
            return undefined;
        } } });
        f.manager.select.on('change.sourceObserver', () => {
            changes.push(f.manager.select.val());
            if (failure === 'listener') throw error;
        });
        const selecting = f.module.selectPreset('Beta # %');
        if (failure === 'receipt') await expect(selecting).rejects.toThrow('verified boolean');
        else await expect(selecting).rejects.toBe(error);
        await settled();
        expect(changes).toEqual(['1']);
        expect(mutations).toEqual(failure === 'listener' ? [] : ['Beta # %']);
        selected(f.manager);
        expect(f.manager.getSelectedPresetName()).toBe('Alpha');
        expect(f.errors).toEqual([]);
    });

    test.each(['listener', 'pending'])('rejects selector retirement during %s without replaying or publishing requested state', async phase => {
        const mutations = [], changes = [], release = Promise.withResolvers();
        const f = await setup({ bindings: { selectPreset: async name => { mutations.push(name); await release.promise; return true; } } });
        const select = f.manager.select;
        select.on('change.sourceObserver', () => {
            changes.push(select.val());
            if (phase === 'listener') f.window.dispatchEvent(new f.window.Event('pagehide'));
        });
        const selecting = f.manager.selectPreset('1');
        const rejection = expect(selecting).rejects.toThrow('active browser selector owner');
        if (phase === 'pending') f.window.dispatchEvent(new f.window.Event('pagehide'));
        release.resolve(); await rejection;
        expect(changes).toEqual(['1']);
        expect(mutations).toEqual(phase === 'listener' ? [] : ['Beta # %']);
        expect(select.val()).toBe('0');
        expect(select[0].disabled).toBe(true);
        expect(f.manager.getSelectedPresetName()).toBe('Alpha');
        expect(f.errors).toEqual([]);
    });

    test('rejects a direct change whose selector retires before deferred native admission', async () => {
        const changes = [], mutations = [];
        const f = await setup({ bindings: { selectPreset: async name => mutations.push(name) } }), select = f.manager.select;
        select.on('change.sourceObserver', () => { changes.push(select.val()); f.window.dispatchEvent(new f.window.Event('pagehide')); });
        select.val('1').trigger('change');
        await settled();
        expect(changes).toEqual(['1']);
        expect(mutations).toEqual([]);
        expect(select.val()).toBe('0');
        expect(select[0].disabled).toBe(true);
        expect(f.errors).toEqual(['Preset selection could not be verified. Inspect state and approval; do not replay.']);
    });

    test.each([{ holder: false }, { realJQuery: false }])('keeps programmatic selection native-only when selector DOM is unavailable: %p', async options => {
        const mutations = [], release = Promise.withResolvers();
        const f = await setup({ ...options, bindings: { selectPreset: async name => { mutations.push(name); await release.promise; return true; } } });
        const selecting = f.module.selectPreset('Beta # %');
        expect(mutations).toEqual(['Beta # %']);
        expect(f.document.querySelector('select')).toBeNull();
        release.resolve(); await expect(selecting).resolves.toBe(true);
        expect(f.manager.getSelectedPresetName()).toBe('Alpha');
    });

    test('lets native BEFORE and saved snapshots supersede a pending requested selection without another change', async () => {
        const changes = [], mutations = [], release = Promise.withResolvers();
        const f = await setup({ bindings: { selectPreset: async name => { mutations.push(name); await release.promise; return true; } } }), select = f.manager.select;
        select.on('change.sourceObserver', () => changes.push(select.val()));
        const selecting = f.manager.selectPreset('1');
        expect(select.val()).toBe('1');
        selected(f.manager);
        await f.module.withPresetChange('Alpha', async () => {
            expect(select.val()).toBe('0');
            selected(f.manager);
            await Promise.resolve();
            expect(select.val()).toBe('0');
        });
        expect(select.val()).toBe('1');
        f.module.applySavedPresetState(structuredClone(f.state));
        expect(select.val()).toBe('0');
        selected(f.manager);
        release.resolve(); await selecting;
        expect(changes).toEqual(['1']);
        expect(mutations).toEqual(['Beta # %']);
        expect(select.val()).toBe('0');
    });

    test('mirrors helper lookup bounds without trimming or storage-write name restrictions', async () => {
        const changes = [], mutations = [];
        const f = await setup({ bindings: { selectPreset: async name => { mutations.push(name); return true; } } }), select = f.manager.select;
        select.on('change.sourceObserver', () => changes.push([select.val(), f.manager.getSelectedPresetName()]));
        for (const name of [' Alpha ', 'x'.repeat(512), 'in_use', 'unknown/path']) await expect(f.module.selectPreset(name)).resolves.toBe(false);
        for (const name of [undefined, null, '', 'x'.repeat(513), 'null\0byte']) await expect(f.module.selectPreset(name)).rejects.toThrow('bounded nonempty preset name');
        expect(changes).toEqual([]);
        expect(mutations).toEqual([]);
        for (const name of ['  Existing / template  ', 'x'.repeat(512)]) {
            const next = structuredClone(f.state);
            next.catalogs[0].presets[1].name = name;
            f.module.applySavedPresetState(next);
            await expect(f.module.selectPreset(name)).resolves.toBe(true);
        }
        expect(mutations).toEqual(['  Existing / template  ', 'x'.repeat(512)]);
        expect(changes).toEqual([['1', '  Existing / template  '], ['1', 'x'.repeat(512)]]);
        expect(f.manager.getSelectedPresetName()).toBe('Alpha');
    });

    test('rejects even an absent helper name lookup after its selector owner retires', async () => {
        const changes = [], mutations = [];
        const f = await setup({ bindings: { selectPreset: async name => { mutations.push(name); return true; } } }), select = f.manager.select;
        select.on('change.sourceObserver', () => changes.push(select.val()));
        f.window.dispatchEvent(new f.window.Event('pagehide'));
        await expect(f.module.selectPreset('Missing')).rejects.toThrow('active browser selector owner');
        expect(changes).toEqual([]);
        expect(mutations).toEqual([]);
    });

    test('routes user and script changes through one inspected bridge, suppresses pending reentry and rejects invented values', async () => {
        const mutations = [], release = Promise.withResolvers(), entered = Promise.withResolvers();
        let f;
        f = await setup({ bindings: { selectPreset: async name => {
            mutations.push(name);
            await f.module.withPresetChange(name, async () => {
                selected(f.manager);
                f.manager.select.trigger('change');
                entered.resolve(); await release.promise;
            });
        } } });
        f.manager.select.val('1');
        f.manager.select.trigger('change');
        await entered.promise;
        f.manager.select[0].dispatchEvent(new f.window.Event('change', { bubbles: true }));
        expect(mutations).toEqual(['Beta # %']);
        release.resolve(); await settled();
        selected(f.manager);
        expect(f.manager.select.val()).toBe('0');
        f.manager.select.append(f.window.jQuery('<option>').text('Invented').val('999')).val('999').trigger('change');
        await settled();
        expect(mutations).toEqual(['Beta # %']);
        expect(f.manager.select.find('option').map((_, option) => option.text).get()).toEqual(['Alpha', 'Beta # %']);
        expect(f.errors).toEqual(['Preset selection could not be verified. Inspect state and approval; do not replay.']);
    });

    test.each(['approval', 'holder', 'selector', 'pagehide'])('rejects retained selector writes after losing its %s owner without replay', async invalidation => {
        const mutations = [];
        let active = true;
        const f = await setup({ bindings: { isPresetActive: () => active, selectPreset: async name => mutations.push(name) } }), select = f.manager.select;
        if (invalidation === 'approval') active = false;
        if (invalidation === 'holder') f.document.getElementById('top-settings-holder').replaceWith(f.document.createElement('div'));
        if (invalidation === 'selector') select[0].replaceWith(f.document.createElement('select'));
        if (invalidation === 'pagehide') f.window.dispatchEvent(new f.window.Event('pagehide'));
        await expect(f.manager.selectPreset('1')).rejects.toThrow(/new approval|active browser selector owner/);
        select.val('1').trigger('change');
        await settled();
        expect(select[0].disabled).toBe(true);
        expect(select.val()).toBe('0');
        expect(mutations).toEqual([]);
        expect(f.errors).toEqual(['Preset selection could not be verified. Inspect state and approval; do not replay.']);
    });
});
