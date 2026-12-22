import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import lodash from 'lodash';
import ts from 'typescript';
import { describe, expect, jest, test } from '@jest/globals';

function serializedInstaller(file, name) {
    const source = fs.readFileSync(new URL(`../src/headless/${file}.ts`, import.meta.url), 'utf8');
    const implementation = {};
    new Function('exports', 'require', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(implementation, () => ({}));
    // The source realm receives only installer.toString(), never the module's lexical environment.
    return new Function(`return (${implementation[name].toString()});`)();
}
const installBrowserPresets = serializedInstaller('tavern-helper-browser-presets-bootstrap', 'installBrowserPresets');
const snapshot = (name = 'in_use', fresh = true) => ({
    readId: 'bound-read', name, revision: 'read-revision', scope: { presetName: 'Selected', characterId: 'Ada', chatId: 'chat' }, fresh,
    data: {
        settings: { temperature: 1, retained: true, choices: [{ value: 1, keep: true }, 2, 3] },
        prompts: [{ id: 'main', content: 'Before' }], prompts_unused: [{ id: 'unused' }],
        extensions: { retained: { keep: true }, list: [{ value: 1, keep: true }, 2] },
    },
});
const receipt = args => ({ name: args.name, revision: 'saved-revision', promptIds: {
    prompts: (args.preset?.prompts ?? []).map(prompt => prompt.id), prompts_unused: (args.preset?.prompts_unused ?? []).map(prompt => prompt.id),
}, requiresReview: true, fresh: true, render: { requested: args.render, performed: false, reason: 'approval-required' } });
const createReceipt = args => ({ ...receipt(args), created: true });
function fixture({ enabled = true, read, onRequest, mutate, selectPreset, saveAndLoad, deleteSource, renameSource, updateSourceList, helper = { untouched: true, getPresetNames: () => ['in_use', 'Selected'], default_preset: snapshot().data }, realmLodash = lodash } = {}) {
    const listeners = new Map(), calls = [];
    const window = { TavernHelper: helper, _: realmLodash, promptManager: { render: jest.fn(), renderDebounced: jest.fn() }, addEventListener(name, fn) {
        if (!listeners.has(name)) listeners.set(name, []);
        listeners.get(name).push(fn);
    } };
    const request = jest.fn(async (operation, args) => {
        calls.push({ operation, args: structuredClone(args) });
        if (onRequest) return onRequest(operation, args);
        return operation === 'presets.read' ? structuredClone(read ?? snapshot(args.name))
            : operation === 'presets.release' ? { released: true, fresh: true }
                : operation === 'presets.create' ? createReceipt(args) : receipt(args);
    });
    const host = { enabled, request, mutate, selectPreset, saveAndLoad, deleteSource, renameSource, updateSourceList };
    const adapter = installBrowserPresets(window, host);
    return { window, request, calls, adapter, host, lifecycle: event => { for (const listener of listeners.get(event) ?? []) listener(); } };
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

describe('serialized source preset updater adapter', () => {
    test('awaits the realm updater once, commits a JSON copy, and returns its exact identity', async () => {
        const f = fixture(), entered = deferred(), resume = deferred();
        let result;
        const updater = jest.fn(async old => {
            expect(old).toEqual(snapshot().data);
            entered.resolve();
            await resume.promise;
            result = { ...old, settings: { ...old.settings, temperature: 0.7 } };
            return result;
        });
        const pending = f.window.TavernHelper.updatePresetWith('in_use', updater);
        await entered.promise;
        expect(f.calls.map(call => call.operation)).toEqual(['presets.read']);
        resume.resolve();
        expect(await pending).toBe(result);
        expect(updater).toHaveBeenCalledTimes(1);
        expect(f.calls[1]).toEqual({ operation: 'presets.commit', args: {
            readId: 'bound-read', name: 'in_use', expectedRevision: 'read-revision', preset: result, render: 'debounced',
        } });
        expect(f.calls[1].args.preset).not.toBe(result);
        expect(f.window.TavernHelper.untouched).toBe(true);
        await expect(f.window.TavernHelper.updatePresetWith('in_use', updater)).rejects.toThrow('approval');
        expect(updater).toHaveBeenCalledTimes(1);
    });

    test.each(['debounced', 'immediate', 'none'])('keeps replacement void and preserves %s render without fabricating rendering', async render => {
        const f = fixture();
        await expect(f.window.TavernHelper.replacePreset('in_use', snapshot().data, { render })).resolves.toBeUndefined();
        expect(f.calls[1].args.render).toBe(render);
        expect(f.window.promptManager.render).not.toHaveBeenCalled();
        expect(f.window.promptManager.renderDebounced).not.toHaveBeenCalled();
        const updated = fixture();
        await updated.window.TavernHelper.updatePresetWith('in_use', old => old, { render });
        expect(updated.calls[1].args.render).toBe(render);
    });

    test.each(['updatePresetWith', 'replacePreset'])('%s preserves undefined as the source default preset, not null or an empty object', async method => {
        const f = fixture();
        const argument = method === 'updatePresetWith' ? jest.fn(async () => undefined) : undefined;
        await expect(f.window.TavernHelper[method]('in_use', argument)).resolves.toBeUndefined();
        expect(f.calls[1].args).toEqual({ readId: 'bound-read', name: 'in_use', expectedRevision: 'read-revision', render: 'debounced', preset: snapshot().data });
    });

    test('setPreset uses actual realm lodash defaultsDeep with its mutation, array and null semantics', async () => {
        const defaultsDeep = jest.fn(lodash.defaultsDeep);
        const f = fixture({ realmLodash: { defaultsDeep } });
        const settings = { temperature: null, choices: [{ value: null }, undefined] };
        const extensions = { list: [{ value: null }] };
        const promptsUnused = [];
        const result = await f.window.TavernHelper.setPreset('in_use', { settings, prompts: null, prompts_unused: promptsUnused, extensions }, { render: 'none' });
        expect(defaultsDeep).toHaveBeenCalledTimes(2);
        expect(result.settings).toBe(settings);
        expect(result.extensions).toBe(extensions);
        expect(result.settings).toEqual({ temperature: null, retained: true, choices: [{ value: null, keep: true }, 2, 3] });
        expect(result.extensions).toEqual({ list: [{ value: null, keep: true }, 2], retained: { keep: true } });
        expect(result.prompts).toEqual(snapshot().data.prompts);
        expect(Object.keys(result)).toEqual(['settings', 'prompts', 'prompts_unused', 'extensions']);
        expect(f.calls[1].args).toMatchObject({ preset: result, render: 'none' });
    });

    test('setPreset null settings/extensions and missing prompts retain real lodash/source semantics', async () => {
        const f = fixture();
        const result = await f.window.TavernHelper.setPreset('in_use', { settings: null, extensions: null });
        expect(result).toEqual(snapshot().data);
    });

    test.each([undefined, {}, { defaultsDeep: false }])('setPreset explicitly refuses a realm without lodash defaultsDeep (%p)', async realmLodash => {
        const f = fixture({ realmLodash: null });
        f.window._ = realmLodash;
        await expect(f.window.TavernHelper.setPreset('in_use', {})).rejects.toThrow('lodash');
        expect(f.request).not.toHaveBeenCalled();
    });

    test('duplicate reads never authorize an updater, replacement or setPreset merge', async () => {
        const updater = jest.fn(old => old), defaultsDeep = jest.fn(lodash.defaultsDeep);
        for (const [method, argument] of [['updatePresetWith', updater], ['replacePreset', snapshot().data], ['setPreset', {}]]) {
            const f = fixture({ read: snapshot('in_use', false), realmLodash: { defaultsDeep } });
            await expect(f.window.TavernHelper[method]('in_use', argument)).rejects.toThrow('duplicate');
            expect(f.calls.map(call => call.operation)).toEqual(['presets.read']);
        }
        expect(updater).not.toHaveBeenCalled();
        expect(defaultsDeep).not.toHaveBeenCalled();
    });

    test.each(['pagehide', 'freeze', 'dispose'])('%s cancels a still-pending asynchronous updater without waiting for it', async event => {
        const f = fixture(), entered = deferred(), resume = deferred(), finished = deferred();
        const updater = jest.fn(async old => { entered.resolve(); await resume.promise; finished.resolve(); return old; });
        const pending = f.window.TavernHelper.updatePresetWith('in_use', updater);
        const rejected = expect(pending).rejects.toThrow(/disabled|approval/);
        await entered.promise;
        if (event === 'dispose') f.adapter.dispose(); else f.lifecycle(event);
        await rejected;
        expect(f.calls).toHaveLength(1);
        resume.resolve();
        await finished.promise;
        await Promise.resolve();
        expect(f.calls).toHaveLength(1);
        expect(updater).toHaveBeenCalledTimes(1);
    });

    test('disposal during the read prevents the updater even after that read eventually arrives', async () => {
        const reading = deferred(), f = fixture({ onRequest: () => reading.promise }), updater = jest.fn(old => old);
        const pending = f.window.TavernHelper.updatePresetWith('in_use', updater);
        const rejected = expect(pending).rejects.toThrow('approval');
        f.adapter.dispose();
        await rejected;
        reading.resolve(snapshot());
        await Promise.resolve();
        expect(updater).not.toHaveBeenCalled();
        expect(f.calls).toHaveLength(1);
    });

    test('checks approval again after an asynchronous updater resolves', async () => {
        const f = fixture(), entered = deferred(), resume = deferred();
        const pending = f.window.TavernHelper.updatePresetWith('in_use', async old => { entered.resolve(); await resume.promise; return old; });
        await entered.promise;
        f.host.enabled = false;
        resume.resolve();
        await expect(pending).rejects.toThrow('disabled');
        expect(f.calls).toHaveLength(1);
    });

    test('disabled approval refuses all managed mutations without invoking the updater or host', async () => {
        const f = fixture({ enabled: false }), updater = jest.fn(old => old);
        await expect(f.window.TavernHelper.updatePresetWith('in_use', updater)).rejects.toThrow('disabled');
        await expect(f.window.TavernHelper.replacePreset('in_use', {})).rejects.toThrow('disabled');
        await expect(f.window.TavernHelper.setPreset('in_use', {})).rejects.toThrow('disabled');
        await expect(f.window.TavernHelper.createPreset('New', {})).rejects.toThrow('disabled');
        await expect(f.window.TavernHelper.createOrReplacePreset('New', {})).rejects.toThrow('disabled');
        expect(updater).not.toHaveBeenCalled();
        expect(f.request).not.toHaveBeenCalled();
    });

    test.each(['', 'x'.repeat(513), 'a\0b', null, 123])('rejects an invalid name (%p) before reading', async name => {
        const f = fixture(), updater = jest.fn(old => old);
        await expect(f.window.TavernHelper.updatePresetWith(name, updater)).rejects.toThrow('name');
        expect(f.request).not.toHaveBeenCalled();
        expect(updater).not.toHaveBeenCalled();
    });

    test.each([' in_use ', 'x'.repeat(512)])('forwards the exact bounded name and read binding without canonicalizing (%s)', async name => {
        const read = { ...snapshot(name), readId: ' opaque read binding ', revision: ' opaque revision ' };
        const f = fixture({ read });
        await f.window.TavernHelper.updatePresetWith(name, old => old);
        expect(f.calls[0].args).toEqual({ name });
        expect(f.calls[1].args).toMatchObject({ name, readId: read.readId, expectedRevision: read.revision });
    });

    test.each([null, [], { render: null }, { render: 'now' }, { unexpected: true }])('rejects invalid options (%p) without running an updater', async options => {
        const f = fixture(), updater = jest.fn(old => old);
        await expect(f.window.TavernHelper.updatePresetWith('in_use', updater, options)).rejects.toThrow(/options|render/);
        expect(f.request).not.toHaveBeenCalled();
        expect(updater).not.toHaveBeenCalled();
    });

    test('rejects a non-function updater before reading', async () => {
        const f = fixture();
        await expect(f.window.TavernHelper.updatePresetWith('in_use', {})).rejects.toThrow('function');
        expect(f.request).not.toHaveBeenCalled();
    });

    const cyclic = {}; cyclic.self = cyclic;
    let deep = {}; for (let index = 0; index < 98; index++) deep = { child: deep };
    test.each([
        ['Blob', { value: new Blob(['not JSON']) }], ['function', { value() {} }], ['cycle', cyclic],
        ['NaN', { value: NaN }], ['infinity', { value: Infinity }], ['bigint', { value: 1n }],
        ['symbol', { value: Symbol('not JSON') }], ['symbol key', { [Symbol('hidden')]: 1 }],
        ['undefined member', { value: undefined }], ['Date', { value: new Date() }], ['Map', { value: new Map() }],
        ['sparse array', { value: Array(2) }], ['array undefined', { value: [undefined] }], ['depth', deep],
        ['accessor', Object.defineProperty({}, 'value', { enumerable: true, get() { throw new Error('must not invoke getter'); } })],
        ['null preset', null], ['array preset', []],
    ])('refuses non-JSON %s before committing', async (_label, result) => {
        const f = fixture(), updater = jest.fn(() => result);
        await expect(f.window.TavernHelper.updatePresetWith('in_use', updater)).rejects.toThrow(/JSON|structural|cycles|object/);
        expect(updater).toHaveBeenCalledTimes(1);
        expect(f.calls.map(call => call.operation)).toEqual(['presets.read', 'presets.release']);
    });

    test('permits shared acyclic objects and finite JSON primitives without coercion', async () => {
        const f = fixture(), shared = { text: '', nil: null, no: false, number: 0 };
        const result = { ...snapshot().data, one: shared, two: shared, list: [1, true, null, ''] };
        expect(await f.window.TavernHelper.updatePresetWith('in_use', () => result)).toBe(result);
        expect(f.calls[1].args.preset).toEqual(result);
    });

    test.each([
        ['wrong name', { name: 'Other' }], ['empty read ID', { readId: '' }], ['empty revision', { revision: '' }],
        ['missing freshness', { fresh: undefined }], ['invalid scope', { scope: null }], ['array scope', { scope: [] }],
        ['non-JSON scope', { scope: { value: Infinity } }], ['invalid data', { data: [] }], ['extra field', { unexpected: true }],
    ])('refuses a malformed read receipt: %s', async (_label, fields) => {
        const received = { ...snapshot(), ...fields }, f = fixture({ read: received }), updater = jest.fn(old => old);
        await expect(f.window.TavernHelper.updatePresetWith('in_use', updater)).rejects.toThrow(/verified result|JSON/);
        expect(updater).not.toHaveBeenCalled();
        expect(f.calls.map(call => call.operation)).toEqual(received.fresh === true && typeof received.readId === 'string' && received.readId.length > 0 ? ['presets.read', 'presets.release'] : ['presets.read']);
    });

    test('an updater exception never triggers an automatic replay or commit', async () => {
        const f = fixture(), updater = jest.fn(() => { throw new Error('Updater failure'); });
        await expect(f.window.TavernHelper.updatePresetWith('in_use', updater)).rejects.toThrow('Updater failure');
        expect(updater).toHaveBeenCalledTimes(1);
        expect(f.calls.map(call => call.operation)).toEqual(['presets.read', 'presets.release']);
    });
    test.each([
        ['observation-only receipt', () => ({ released: true, fresh: false }), /verified result/],
        ['lost response', () => { throw new Error('Release outcome unknown'); }, /Release outcome unknown/],
    ])('does not replay a %s and disables the adapter', async (_label, releaseResult, expectedError) => {
        const f = fixture({ onRequest: (operation, args) => operation === 'presets.read' ? snapshot(args.name) : releaseResult() });
        await expect(f.window.TavernHelper.updatePresetWith('in_use', () => { throw new Error('Updater failure'); })).rejects.toThrow(expectedError);
        expect(f.calls.map(call => call.operation)).toEqual(['presets.read', 'presets.release']);
        await expect(f.window.TavernHelper.replacePreset('in_use', {})).rejects.toThrow('disabled');
        expect(f.calls.map(call => call.operation)).toEqual(['presets.read', 'presets.release']);
    });
    test('a disposed owner does not send a read cleanup', async () => {
        const f = fixture(), entered = deferred(), resume = deferred();
        const pending = f.window.TavernHelper.updatePresetWith('in_use', async value => { entered.resolve(); await resume.promise; return value; });
        await entered.promise;
        f.adapter.dispose();
        resume.resolve();
        await expect(pending).rejects.toThrow('disabled');
        expect(f.calls.map(call => call.operation)).toEqual(['presets.read']);
    });

    test('an uncertain write is never retried and the realm is already sealed while it is pending', async () => {
        const saving = deferred(), dispatched = deferred();
        const f = fixture({ onRequest: (operation, args) => {
            if (operation === 'presets.read') return snapshot(args.name);
            dispatched.resolve();
            return saving.promise;
        } });
        const updater = jest.fn(old => old);
        const pending = f.window.TavernHelper.updatePresetWith('in_use', updater);
        const rejected = expect(pending).rejects.toThrow('Unknown outcome');
        await dispatched.promise;
        expect(f.calls).toHaveLength(2);
        await expect(f.window.TavernHelper.updatePresetWith('in_use', updater)).rejects.toThrow('approval');
        saving.resolve(Promise.reject(new Error('Unknown outcome')));
        await rejected;
        await expect(f.window.TavernHelper.replacePreset('in_use', {})).rejects.toThrow('approval');
        expect(updater).toHaveBeenCalledTimes(1);
        expect(f.calls.map(call => call.operation)).toEqual(['presets.read', 'presets.commit']);
    });

    test.each([
        ['missing result', () => undefined], ['wrong name', args => ({ ...receipt(args), name: 'Other' })],
        ['missing revision', args => ({ ...receipt(args), revision: '' })], ['no review', args => ({ ...receipt(args), requiresReview: false })],
        ['duplicate commit', args => ({ ...receipt(args), fresh: false })], ['missing render', args => ({ ...receipt(args), render: undefined })],
        ['render performed', args => ({ ...receipt(args), render: { ...receipt(args).render, performed: true } })],
        ['wrong render', args => ({ ...receipt(args), render: { ...receipt(args).render, requested: 'none' } })],
        ['wrong reason', args => ({ ...receipt(args), render: { ...receipt(args).render, reason: 'rendered' } })],
        ['extra field', args => ({ ...receipt(args), unexpected: true })],
    ])('rejects an unverified commit (%s) and refuses replay', async (_label, result) => {
        const f = fixture({ onRequest: (operation, args) => operation === 'presets.read' ? snapshot(args.name) : result(args) });
        const updater = jest.fn(old => old);
        await expect(f.window.TavernHelper.updatePresetWith('in_use', updater)).rejects.toThrow('verified receipt');
        await expect(f.window.TavernHelper.updatePresetWith('in_use', updater)).rejects.toThrow('approval');
        expect(updater).toHaveBeenCalledTimes(1);
        expect(f.calls).toHaveLength(2);
    });
    test.each([
        ['missing', undefined], ['wrong length', { prompts: [], prompts_unused: ['unused'] }],
        ['duplicate', { prompts: ['same'], prompts_unused: ['same'] }],
        ['invalid ID', { prompts: ['main'], prompts_unused: [null] }],
    ])('rejects %s canonical prompt identities without replaying the save', async (_label, promptIds) => {
        const f = fixture({ onRequest: (operation, args) => operation === 'presets.read' ? snapshot(args.name) : { ...receipt(args), promptIds } });
        const value = snapshot().data;
        await expect(f.window.TavernHelper.updatePresetWith('in_use', () => value)).rejects.toThrow('prompt identities');
        expect(value).toEqual(snapshot().data);
        await expect(f.window.TavernHelper.updatePresetWith('in_use', () => value)).rejects.toThrow('approval');
        expect(f.calls.map(call => call.operation)).toEqual(['presets.read', 'presets.commit']);
    });

    test('chains actual generation/character accessors and keeps source synchronous reads and Slash exports', async () => {
        const installGeneration = serializedInstaller('tavern-helper-browser-generation-bootstrap', 'installBrowserGeneration');
        const installPrompts = serializedInstaller('tavern-helper-browser-prompts-bootstrap', 'installBrowserPromptInjection');
        const installCharacter = serializedInstaller('tavern-helper-browser-character-bootstrap', 'installBrowserCharacter');
        const installSlash = serializedInstaller('tavern-helper-browser-slash-bootstrap', 'installBrowserSlash');
        const w = { crypto: { randomUUID }, console: { info() {} }, addEventListener() {}, _: lodash };
        const request = jest.fn();
        const generation = installGeneration(w, { enabled: false, request, eventSource: { emit: async () => {} }, diagnostic() {} }, installPrompts);
        const character = installCharacter(w, { enabled: false, request });
        const slash = installSlash(w, { enabled: false, request, eventSource: { emit: async () => {} }, SlashCommandParser: { commands: {} } });
        const presets = installBrowserPresets(w, { enabled: true, request, mutate: slash.mutatePreset });
        const getPreset = jest.fn(() => ({ source: true }));
        const getPresetNames = jest.fn(() => ['in_use', 'Source']), defaultPreset = { sourceDefault: true };
        const sourceCreate = jest.fn(), sourceCreateOrReplace = jest.fn(), deletePreset = jest.fn(), renamePreset = jest.fn(), loadPreset = jest.fn(), importRawPreset = jest.fn();
        const exports = { getPreset, getPresetNames, default_preset: defaultPreset, createPreset: sourceCreate, createOrReplacePreset: sourceCreateOrReplace, deletePreset, renamePreset, loadPreset, importRawPreset, setPreset: jest.fn(),
            executeSlashCommandsWithOptions: slash.executeSlashCommandsWithOptions };
        w.TavernHelper = exports;
        expect(w.TavernHelper).toBe(exports);
        expect(w.TavernHelper.getPreset).toBe(getPreset);
        expect(w.TavernHelper.getPreset('in_use')).toEqual({ source: true });
        expect(w.TavernHelper.getPresetNames).toBe(getPresetNames);
        expect(w.TavernHelper.getPresetNames()).toEqual(['in_use', 'Source']);
        expect(w.TavernHelper.default_preset).toBe(defaultPreset);
        expect(w.TavernHelper.createPreset).not.toBe(sourceCreate);
        expect(w.TavernHelper.createOrReplacePreset).not.toBe(sourceCreateOrReplace);
        await expect(w.TavernHelper.createPreset('Source', new Blob(['ignored']))).resolves.toBe(false);
        expect(sourceCreate).not.toHaveBeenCalled();
        expect(sourceCreateOrReplace).not.toHaveBeenCalled();
        expect(w.TavernHelper.deletePreset).not.toBe(deletePreset);
        expect(w.TavernHelper.renamePreset).not.toBe(renamePreset);
        expect(w.TavernHelper.loadPreset).not.toBe(loadPreset);
        expect(w.TavernHelper.importRawPreset).not.toBe(importRawPreset);
        expect(w.TavernHelper.executeSlashCommandsWithOptions).toBe(slash.executeSlashCommandsWithOptions);
        const managed = { generate: exports.generate, updateCharacterWith: exports.updateCharacterWith, updatePresetWith: exports.updatePresetWith,
            createPreset: exports.createPreset, createOrReplacePreset: exports.createOrReplacePreset, deletePreset: exports.deletePreset, renamePreset: exports.renamePreset, loadPreset: exports.loadPreset, importRawPreset: exports.importRawPreset };
        w.TavernHelper = { getPreset, getPresetNames, default_preset: defaultPreset, deletePreset, renamePreset, loadPreset, importRawPreset, executeSlashCommandsWithOptions: slash.executeSlashCommandsWithOptions };
        expect(w.TavernHelper.generate).toBe(managed.generate);
        expect(w.TavernHelper.updateCharacterWith).toBe(managed.updateCharacterWith);
        expect(w.TavernHelper.updatePresetWith).toBe(managed.updatePresetWith);
        expect(w.TavernHelper.createPreset).toBe(managed.createPreset);
        expect(w.TavernHelper.createOrReplacePreset).toBe(managed.createOrReplacePreset);
        expect(w.TavernHelper.getPresetNames).toBe(getPresetNames);
        expect(w.TavernHelper.default_preset).toBe(defaultPreset);
        expect(w.TavernHelper.deletePreset).toBe(managed.deletePreset);
        expect(w.TavernHelper.renamePreset).toBe(managed.renamePreset);
        expect(w.TavernHelper.loadPreset).toBe(managed.loadPreset);
        expect(w.TavernHelper.importRawPreset).toBe(managed.importRawPreset);
        expect(importRawPreset).not.toHaveBeenCalled();
        await expect(w.TavernHelper.createPreset('in_use', { invalid: undefined })).resolves.toBe(false);
        expect(w.TavernHelper.getPreset).toBe(getPreset);
        expect(w.TavernHelper.executeSlashCommandsWithOptions).toBe(slash.executeSlashCommandsWithOptions);
        expect(request).not.toHaveBeenCalled();
        presets.dispose(); character.dispose(); generation.dispose(); slash.dispose();
    });
});

describe('serialized source preset creation adapter', () => {
    test.each(['createPreset', 'createOrReplacePreset'])('%s creates a missing named preset with only the creation authority', async method => {
        const getPresetNames = jest.fn(() => ['in_use', 'Selected']);
        const f = fixture({ helper: { getPresetNames } }), preset = snapshot().data;
        await expect(f.window.TavernHelper[method]('New', preset)).resolves.toBe(true);
        expect(getPresetNames).toHaveBeenCalledTimes(1);
        expect(getPresetNames.mock.contexts[0]).toBe(f.window.TavernHelper);
        expect(f.calls).toEqual([{ operation: 'presets.create', args: { name: 'New', preset, render: 'debounced' } }]);
        expect(f.calls[0].args.preset).not.toBe(preset);
        expect(f.window.promptManager.render).not.toHaveBeenCalled();
        expect(f.window.promptManager.renderDebounced).not.toHaveBeenCalled();
        await expect(f.window.TavernHelper[method]('New', preset)).rejects.toThrow('approval');
        expect(f.calls).toHaveLength(1);
    });

    test.each(['Selected', 'in_use'])('createPreset leaves existing %s untouched before inspecting invalid data or extra options', async name => {
        const f = fixture();
        const accessor = Object.defineProperty({}, 'value', { enumerable: true, get() { throw new Error('must not inspect'); } });
        for (const preset of [new Blob(['ignored']), { value: new Blob(['ignored']) }, { value() {} }, accessor, null]) {
            await expect(f.window.TavernHelper.createPreset(name, preset, { render: 'invalid' })).resolves.toBe(false);
        }
        expect(f.request).not.toHaveBeenCalled();
        await expect(f.window.TavernHelper.createPreset('New', snapshot().data)).resolves.toBe(true);
    });

    test('createPreset ignores extra options even when creating', async () => {
        const f = fixture();
        await expect(f.window.TavernHelper.createPreset('New', snapshot().data, { render: 'none', invalid: true })).resolves.toBe(true);
        expect(f.calls[0].args.render).toBe('debounced');
    });

    test.each(['Selected', 'in_use'])('createOrReplacePreset replaces existing %s with a fresh bound read and returns false', async name => {
        const f = fixture(), preset = snapshot().data;
        await expect(f.window.TavernHelper.createOrReplacePreset(name, preset)).resolves.toBe(false);
        expect(f.calls).toEqual([
            { operation: 'presets.read', args: { name } },
            { operation: 'presets.commit', args: { name, preset, readId: 'bound-read', expectedRevision: 'read-revision', render: 'debounced' } },
        ]);
    });

    test.each(['createPreset', 'createOrReplacePreset', 'replacePreset', 'updatePresetWith'])('%s resolves undefined against the original mutable source default export', async method => {
        for (const omitted of [true, false]) {
            for (const name of method === 'createPreset' ? ['New'] : method === 'createOrReplacePreset' ? ['New', 'Selected', 'in_use'] : ['Selected', 'in_use']) {
                const defaults = snapshot().data;
                const helper = { getPresetNames: () => ['in_use', 'Selected'], default_preset: defaults };
                const f = fixture({ helper });
                defaults.settings.temperature = 0.31;
                defaults.prompts[0].content = 'Mutable source default';
                defaults.extensions.custom = { retained: true };
                helper.default_preset = { ...defaults, settings: { temperature: 0.99 } };
                const args = method === 'updatePresetWith' ? [async () => undefined] : omitted ? [] : [undefined];
                await expect(f.window.TavernHelper[method](name, ...args)).resolves.toBe(method === 'replacePreset' || method === 'updatePresetWith' ? undefined : name === 'New');
                const write = f.calls.at(-1);
                expect(write.operation).toBe(name === 'New' ? 'presets.create' : 'presets.commit');
                expect(write.args.preset).toEqual(defaults);
                expect(write.args.preset).not.toBe(defaults);
                expect(write.args.render).toBe('debounced');
                expect(defaults.settings.temperature).toBe(0.31);
            }
        }
    });

    test.each(['debounced', 'immediate', 'none'])('createOrReplacePreset preserves %s rendering intent without rendering', async render => {
        for (const name of ['New', 'Selected', 'in_use']) {
            const f = fixture();
            await expect(f.window.TavernHelper.createOrReplacePreset(name, snapshot().data, { render })).resolves.toBe(name === 'New');
            expect(f.calls.at(-1).args.render).toBe(render);
            expect(f.window.promptManager.render).not.toHaveBeenCalled();
            expect(f.window.promptManager.renderDebounced).not.toHaveBeenCalled();
        }
    });

    test.each([null, [], { render: null }, { render: 'now' }, { unexpected: true }])('createOrReplacePreset rejects invalid options (%p) before any request', async options => {
        for (const name of ['New', 'Selected']) {
            const f = fixture();
            await expect(f.window.TavernHelper.createOrReplacePreset(name, {}, options)).rejects.toThrow(/options|render/);
            expect(f.request).not.toHaveBeenCalled();
        }
    });

    test.each(['createPreset', 'createOrReplacePreset'])('%s rejects invalid names before any source lookup or request', async method => {
        for (const name of ['', 'x'.repeat(513), 'a\0b', null, 123]) {
            const getPresetNames = jest.fn(() => []), f = fixture({ helper: { getPresetNames } });
            await expect(f.window.TavernHelper[method](name, {})).rejects.toThrow('name');
            expect(getPresetNames).not.toHaveBeenCalled();
            expect(f.request).not.toHaveBeenCalled();
        }
    });

    test.each(['createPreset', 'createOrReplacePreset'])('%s requires the actual synchronous source JSON string names', async method => {
        const accessor = Object.defineProperty([], '0', { enumerable: true, get() { throw new Error('must not inspect'); } });
        for (const names of [undefined, null, {}, 'Selected', Promise.resolve([]), [1], ['in_use', undefined], Array(1), accessor, Object.assign([], { extra: true }), [new Blob(['invalid'])]]) {
            const f = fixture({ helper: { getPresetNames: () => names } });
            await expect(f.window.TavernHelper[method]('New', {})).rejects.toThrow(/JSON|array/);
            expect(f.request).not.toHaveBeenCalled();
        }
        const missing = fixture({ helper: { getPreset: () => ({}) } });
        await expect(missing.window.TavernHelper[method]('New', {})).rejects.toThrow('getPresetNames');
        expect(missing.request).not.toHaveBeenCalled();
    });

    test.each(['Selected', 'in_use'])('createOrReplacePreset still validates non-JSON contents for existing %s', async name => {
        for (const preset of [new Blob(['invalid']), { value: new Blob(['invalid']) }, { value() {} }, null]) {
            const f = fixture();
            await expect(f.window.TavernHelper.createOrReplacePreset(name, preset)).rejects.toThrow(/JSON|object/);
            expect(f.calls.map(call => call.operation)).toEqual(['presets.read', 'presets.release']);
        }
    });

    test.each(['createPreset', 'createOrReplacePreset'])('%s validates new preset JSON before dispatching', async method => {
        for (const preset of [new Blob(['invalid']), { value: undefined }, { value: new Blob(['invalid']) }, null]) {
            const f = fixture();
            await expect(f.window.TavernHelper[method]('New', preset)).rejects.toThrow(/JSON|object/);
            expect(f.request).not.toHaveBeenCalled();
        }
    });

    test.each(['createPreset', 'createOrReplacePreset'])('%s never retries a same-name creation race or an unknown outcome', async method => {
        for (const message of ['Preset conflict: name now exists', 'Unknown creation outcome']) {
            const f = fixture({ onRequest: () => { throw new Error(message); } });
            await expect(f.window.TavernHelper[method]('New', {})).rejects.toThrow(message);
            await expect(f.window.TavernHelper[method]('New', {})).rejects.toThrow('approval');
            await expect(f.window.TavernHelper.replacePreset('New', {})).rejects.toThrow('approval');
            expect(f.calls).toEqual([{ operation: 'presets.create', args: { name: 'New', preset: {}, render: 'debounced' } }]);
        }
    });

    test.each([
        ['missing result', () => undefined], ['wrong name', args => ({ ...createReceipt(args), name: 'Other' })],
        ['missing created', receipt], ['not created', args => ({ ...createReceipt(args), created: false })],
        ['missing revision', args => ({ ...createReceipt(args), revision: '' })], ['no review', args => ({ ...createReceipt(args), requiresReview: false })],
        ['duplicate create', args => ({ ...createReceipt(args), fresh: false })], ['missing render', args => ({ ...createReceipt(args), render: undefined })],
        ['render performed', args => ({ ...createReceipt(args), render: { ...receipt(args).render, performed: true } })],
        ['wrong render', args => ({ ...createReceipt(args), render: { ...receipt(args).render, requested: 'none' } })],
        ['wrong reason', args => ({ ...createReceipt(args), render: { ...receipt(args).render, reason: 'rendered' } })],
        ['extra render field', args => ({ ...createReceipt(args), render: { ...receipt(args).render, extra: true } })],
        ['extra field', args => ({ ...createReceipt(args), readId: 'not-a-read' })],
    ])('rejects an unverified creation receipt (%s) and refuses replay', async (_label, result) => {
        for (const method of ['createPreset', 'createOrReplacePreset']) {
            const f = fixture({ onRequest: (_operation, args) => result(args) });
            await expect(f.window.TavernHelper[method]('New', {})).rejects.toThrow('verified receipt');
            await expect(f.window.TavernHelper[method]('New', {})).rejects.toThrow('approval');
            expect(f.calls).toHaveLength(1);
        }
    });

    test.each(['pagehide', 'freeze', 'dispose'])('%s before creation or during source lookup prevents a write', async event => {
        for (const method of ['createPreset', 'createOrReplacePreset']) {
            const f = fixture();
            const dispose = () => event === 'dispose' ? f.adapter.dispose() : f.lifecycle(event);
            f.window.TavernHelper.getPresetNames = () => { dispose(); return ['in_use']; };
            await expect(f.window.TavernHelper[method]('New', {})).rejects.toThrow('approval');
            expect(f.request).not.toHaveBeenCalled();
            const already = fixture();
            if (event === 'dispose') already.adapter.dispose(); else already.lifecycle(event);
            await expect(already.window.TavernHelper[method]('New', {})).rejects.toThrow('approval');
            expect(already.request).not.toHaveBeenCalled();
        }
    });

    test('a late replacement read cannot dispatch a commit after disposal', async () => {
        const reading = deferred(), f = fixture({ onRequest: () => reading.promise });
        const pending = f.window.TavernHelper.createOrReplacePreset('Selected', {});
        const rejected = expect(pending).rejects.toThrow('approval');
        f.adapter.dispose();
        await rejected;
        reading.resolve(snapshot('Selected'));
        await Promise.resolve();
        await Promise.resolve();
        expect(f.calls.map(call => call.operation)).toEqual(['presets.read']);
    });

    test.each(['createPreset', 'createOrReplacePreset'])('%s seals the realm before dispatch and never follows a late creation receipt with another write', async method => {
        const saving = deferred();
        const f = fixture({ onRequest: () => saving.promise });
        const pending = f.window.TavernHelper[method]('New', snapshot().data);
        expect(f.calls).toHaveLength(1);
        await expect(f.window.TavernHelper[method]('Another', {})).rejects.toThrow('approval');
        f.lifecycle('pagehide');
        saving.resolve(createReceipt(f.calls[0].args));
        await expect(pending).resolves.toBe(true);
        await expect(f.window.TavernHelper.createOrReplacePreset('New', {})).rejects.toThrow('approval');
        expect(f.calls).toHaveLength(1);
    });

    test('an observation-only replacement read never authorizes createOrReplacePreset to commit', async () => {
        const f = fixture({ read: snapshot('Selected', false) });
        await expect(f.window.TavernHelper.createOrReplacePreset('Selected', {})).rejects.toThrow('duplicate');
        expect(f.calls.map(call => call.operation)).toEqual(['presets.read']);
    });

    test.each(['createPreset', 'createOrReplacePreset'])('%s rechecks disposal after serializing a preset', async method => {
        for (const name of method === 'createPreset' ? ['New'] : ['New', 'Selected']) {
            const f = fixture();
            const preset = new Proxy({}, { ownKeys() { f.adapter.dispose(); return []; } });
            await expect(f.window.TavernHelper[method](name, preset)).rejects.toThrow('approval');
            expect(f.calls.map(call => call.operation)).toEqual(name === 'New' ? [] : ['presets.read']);
        }
    });

    test('a failed replacement read never falls back to creating or writing the same name', async () => {
        const f = fixture({ onRequest: () => { throw new Error('Read failed'); } });
        await expect(f.window.TavernHelper.createOrReplacePreset('Selected', {})).rejects.toThrow('Read failed');
        expect(f.calls.map(call => call.operation)).toEqual(['presets.read']);
    });
});

describe('serialized source preset mutation adapter', () => {
    test('public Helper selection follows the source manager once and preserves a verified retired success', async () => {
        const mutate = jest.fn(async () => true);
        const selectPreset = jest.fn(name => f.adapter.loadPreset(name));
        const f = fixture({ mutate, selectPreset });
        await expect(f.window.TavernHelper.loadPreset('Selected')).resolves.toBe(true);
        expect(selectPreset).toHaveBeenCalledTimes(1);
        expect(selectPreset).toHaveBeenCalledWith('Selected');
        expect(mutate).toHaveBeenCalledTimes(1);
        expect(mutate).toHaveBeenCalledWith('load', 'Selected');
        await expect(f.window.TavernHelper.loadPreset('Selected')).rejects.toThrow('approval');
        expect(selectPreset).toHaveBeenCalledTimes(1);
    });

    test('missing source manager selections stay false without retiring the Helper or dispatching a mutation', async () => {
        const mutate = jest.fn(), selectPreset = jest.fn(async () => false);
        const f = fixture({ mutate, selectPreset });
        await expect(f.window.TavernHelper.loadPreset('Missing')).resolves.toBe(false);
        await expect(f.window.TavernHelper.loadPreset('Missing')).resolves.toBe(false);
        expect(selectPreset).toHaveBeenCalledTimes(2);
        expect(mutate).not.toHaveBeenCalled();
        expect(f.adapter.isActive()).toBe(true);
    });

    test('public Helper rejects invalid names and retired owners before the source manager can observe a change', async () => {
        const selectPreset = jest.fn(async () => false), f = fixture({ selectPreset });
        for (const name of ['', null, 42, 'x'.repeat(513), 'bad\0name']) await expect(f.window.TavernHelper.loadPreset(name)).rejects.toThrow();
        expect(selectPreset).not.toHaveBeenCalled();
        f.lifecycle('pagehide');
        await expect(f.window.TavernHelper.loadPreset('Selected')).rejects.toThrow('approval');
        expect(selectPreset).not.toHaveBeenCalled();
    });

    test.each([
        ['deletePreset', 'delete', ['Named" | /echo injected']],
        ['renamePreset', 'rename', ['Named" | /echo injected', 'Other\n/preset delete']],
        ['loadPreset', 'load', ['Named" | /echo injected']],
        ['importRawPreset', 'import-raw', ['Named" | /echo injected', ' {"temperature":0.7,"prompts":[{"identifier":"native"}],"opaque":true} ']],
    ])('%s delegates exact bounded names with the source rename existence check', async (method, action, args) => {
        for (const result of [false, true]) {
            const getPresetNames = jest.fn(() => [args[0]]);
            const sourceMethod = jest.fn(), sourceLoad = jest.fn();
            let owner;
            const mutate = jest.fn(function (...values) { expect(this).toBe(owner); expect(values).toEqual([action, ...args]); return Promise.resolve(result); });
            const f = fixture({ mutate, helper: { getPresetNames, [method]: sourceMethod, loadPreset: sourceLoad } });
            owner = f.host;
            const detached = f.window.TavernHelper[method];
            await expect(detached.call({ mutate() { throw new Error('Caller is not the owner.'); } }, ...args)).resolves.toBe(result);
            expect(mutate).toHaveBeenCalledTimes(1);
            expect(sourceMethod).not.toHaveBeenCalled();
            expect(sourceLoad).not.toHaveBeenCalled();
            expect(getPresetNames).toHaveBeenCalledTimes(method === 'renamePreset' ? 1 : 0);
            expect(f.request).not.toHaveBeenCalled();
            expect(f.window.TavernHelper.loadPreset).not.toBe(sourceLoad);
            expect(f.window.promptManager.render).not.toHaveBeenCalled();
            expect(f.window.promptManager.renderDebounced).not.toHaveBeenCalled();
            if (result) {
                await expect(detached(...args)).rejects.toThrow('approval');
                await expect(f.window.TavernHelper.createPreset('Another')).rejects.toThrow('approval');
                expect(mutate).toHaveBeenCalledTimes(1);
            } else {
                await expect(detached(...args)).resolves.toBe(false);
                expect(mutate).toHaveBeenCalledTimes(2);
            }
        }
    });

    test.each(['', undefined, null, 'x'.repeat(513), 'a\0b', new Blob(['not a name'])])('rename of a missing source ignores its unused destination (%p) without consuming approval', async destination => {
        const mutate = jest.fn(), getPreset = jest.fn();
        const f = fixture({ mutate, helper: { getPreset, getPresetNames: () => ['in_use', 'Selected'] } });
        await expect(f.window.TavernHelper.renamePreset('Missing', destination)).resolves.toBe(false);
        await expect(f.window.TavernHelper.createPreset('Selected', null)).resolves.toBe(false);
        expect(mutate).not.toHaveBeenCalled();
        expect(getPreset).not.toHaveBeenCalled();
        expect(f.request).not.toHaveBeenCalled();
    });

    test.each(['deletePreset', 'renamePreset', 'loadPreset'])('%s validates preset names before any managed or source dispatch', async method => {
        const mutate = jest.fn(), getPresetNames = jest.fn(() => ['Named']);
        for (const name of ['', 'x'.repeat(513), 'a\0b', null, 1]) {
            const f = fixture({ mutate, helper: { getPresetNames } });
            await expect(f.window.TavernHelper[method](name, 'Other')).rejects.toThrow('name');
            if (method === 'renamePreset') await expect(f.window.TavernHelper.renamePreset('Named', name)).rejects.toThrow('name');
            expect(f.request).not.toHaveBeenCalled();
        }
        const f = fixture({ mutate, helper: { getPresetNames: () => ['Named'] } });
        await expect(f.window.TavernHelper.renamePreset('Named')).rejects.toThrow('name');
        expect(mutate).not.toHaveBeenCalled();
        expect(getPresetNames).toHaveBeenCalledTimes(method === 'renamePreset' ? 5 : 0);
    });

    test.each(['deletePreset', 'renamePreset', 'loadPreset'])('%s preserves exact maximum-length and whitespace names', async method => {
        const mutate = jest.fn(async () => false), f = fixture({ mutate, helper: { getPresetNames: () => [' in_use '] } });
        await expect(f.window.TavernHelper[method](' in_use ', 'x'.repeat(512))).resolves.toBe(false);
        expect(mutate).toHaveBeenCalledWith(method === 'deletePreset' ? 'delete' : method === 'renamePreset' ? 'rename' : 'load', ' in_use ', ...(method === 'renamePreset' ? ['x'.repeat(512)] : []));
        expect(f.request).not.toHaveBeenCalled();
    });

    test.each(['disabled', 'dispose', 'pagehide', 'freeze'])('%s access never delegates either mutation', async event => {
        const mutate = jest.fn(), f = fixture({ mutate, enabled: event !== 'disabled' });
        if (event === 'dispose') f.adapter.dispose(); else if (event !== 'disabled') f.lifecycle(event);
        await expect(f.window.TavernHelper.deletePreset('Named')).rejects.toThrow(/disabled|approval/);
        await expect(f.window.TavernHelper.renamePreset('Named', 'Other')).rejects.toThrow(/disabled|approval/);
        await expect(f.window.TavernHelper.loadPreset('Named')).rejects.toThrow(/disabled|approval/);
        await expect(f.window.TavernHelper.importRawPreset('Named', '{bad')).rejects.toThrow(/disabled|approval/);
        expect(mutate).not.toHaveBeenCalled();
        expect(f.request).not.toHaveBeenCalled();
    });

    test('missing managed mutation authority never falls through to source mutation or ad hoc resource requests', async () => {
        const sourceDelete = jest.fn(), sourceRename = jest.fn(), sourceLoad = jest.fn(), sourceImport = jest.fn();
        const f = fixture({ helper: { deletePreset: sourceDelete, renamePreset: sourceRename, loadPreset: sourceLoad, importRawPreset: sourceImport } });
        await expect(f.window.TavernHelper.deletePreset('Named')).rejects.toThrow('unavailable');
        await expect(f.window.TavernHelper.renamePreset('Named', 'Other')).rejects.toThrow('unavailable');
        await expect(f.window.TavernHelper.loadPreset('Named')).rejects.toThrow('unavailable');
        await expect(f.window.TavernHelper.importRawPreset('Named', '{}')).rejects.toThrow('unavailable');
        expect(sourceDelete).not.toHaveBeenCalled();
        expect(sourceRename).not.toHaveBeenCalled();
        expect(sourceLoad).not.toHaveBeenCalled();
        expect(sourceImport).not.toHaveBeenCalled();
        expect(f.request).not.toHaveBeenCalled();
    });

    test('a pending mutation cannot be replayed and a missing result leaves the native false behavior intact', async () => {
        const waiting = deferred(), mutate = jest.fn(() => waiting.promise), f = fixture({ mutate });
        const pending = f.window.TavernHelper.loadPreset('Missing');
        await expect(f.window.TavernHelper.renamePreset('Missing', 'Other')).rejects.toThrow('pending');
        await expect(f.window.TavernHelper.deletePreset('Missing')).rejects.toThrow('pending');
        await expect(f.window.TavernHelper.importRawPreset('Missing', '{bad')).rejects.toThrow('pending');
        expect(mutate).toHaveBeenCalledTimes(1);
        waiting.resolve(false);
        await expect(pending).resolves.toBe(false);
        await expect(f.window.TavernHelper.loadPreset('Missing')).resolves.toBe(false);
        expect(mutate).toHaveBeenCalledTimes(2);
        expect(f.request).not.toHaveBeenCalled();
    });

    test.each([undefined, null, 'true', {}, 1])('an unverified mutation result (%p) seals the adapter without replay', async result => {
        const mutate = jest.fn(async () => result), f = fixture({ mutate });
        await expect(f.window.TavernHelper.loadPreset('Named')).rejects.toThrow('boolean result');
        await expect(f.window.TavernHelper.loadPreset('Named')).rejects.toThrow('approval');
        expect(mutate).toHaveBeenCalledTimes(1);
        expect(f.request).not.toHaveBeenCalled();
    });

    test('an uncertain delegated mutation never authorizes a replay or fallback write', async () => {
        const mutate = jest.fn(async () => { throw new Error('Unknown admitted mutation outcome'); }), f = fixture({ mutate });
        await expect(f.window.TavernHelper.loadPreset('Named')).rejects.toThrow('Unknown');
        await expect(f.window.TavernHelper.loadPreset('Named')).rejects.toThrow('approval');
        await expect(f.window.TavernHelper.createPreset('Other')).rejects.toThrow('approval');
        expect(mutate).toHaveBeenCalledTimes(1);
        expect(f.request).not.toHaveBeenCalled();
    });

    test.each(['dispose', 'pagehide', 'freeze'])('%s rejects a pending mutation and fences its late boolean continuation', async event => {
        const waiting = deferred(), mutate = jest.fn(() => waiting.promise), f = fixture({ mutate });
        const pending = f.window.TavernHelper.loadPreset('Named');
        const rejected = expect(pending).rejects.toThrow('approval');
        if (event === 'dispose') f.adapter.dispose(); else f.lifecycle(event);
        await rejected;
        waiting.resolve(true);
        await Promise.resolve();
        await expect(f.window.TavernHelper.loadPreset('Named')).rejects.toThrow('approval');
        expect(mutate).toHaveBeenCalledTimes(1);
        expect(f.request).not.toHaveBeenCalled();
        expect(f.window.promptManager.render).not.toHaveBeenCalled();
    });

    test('rechecks disposal after accessing the owner mutation delegate', async () => {
        const mutate = jest.fn(), f = fixture();
        Object.defineProperty(f.host, 'mutate', { get() { f.adapter.dispose(); return mutate; } });
        await expect(f.window.TavernHelper.loadPreset('Named')).rejects.toThrow('approval');
        expect(mutate).not.toHaveBeenCalled();
        expect(f.request).not.toHaveBeenCalled();
    });

    test.each(['', '{bad', '[]', '1', 'true', '"object"'])('raw import returns source false only for known local malformed data (%p)', async content => {
        const mutate = jest.fn(async () => false), f = fixture({ mutate });
        await expect(f.window.TavernHelper.importRawPreset('Named', content)).resolves.toBe(false);
        expect(mutate).not.toHaveBeenCalled();
        await expect(f.window.TavernHelper.importRawPreset('Named', '{}')).resolves.toBe(false);
        expect(mutate).toHaveBeenCalledWith('import-raw', 'Named', '{}');
        expect(f.request).not.toHaveBeenCalled();
    });

    test.each([undefined, null, {}, 'é'.repeat(524289), '😀'.repeat(262145)])('raw import bounds content before any managed request (case %#)', async content => {
        const mutate = jest.fn(), f = fixture({ mutate });
        await expect(f.window.TavernHelper.importRawPreset('Named', content)).rejects.toThrow(/content|UTF-8/);
        expect(mutate).not.toHaveBeenCalled();
        expect(f.request).not.toHaveBeenCalled();
    });

    test.each(['{}', 'null', `{"opaque":"${'é'.repeat(524281)}"} `])('raw import preserves native object or null content and seals successful selection (case %#)', async content => {
        const mutate = jest.fn(async () => true), f = fixture({ mutate });
        await expect(f.window.TavernHelper.importRawPreset('Named', content)).resolves.toBe(true);
        expect(mutate).toHaveBeenCalledWith('import-raw', 'Named', content);
        await expect(f.window.TavernHelper.importRawPreset('Named', content)).rejects.toThrow('approval');
        expect(mutate).toHaveBeenCalledTimes(1);
        expect(f.request).not.toHaveBeenCalled();
    });

    test.each([undefined, null, 'true', {}, new Error('Saved but selection outcome unknown')])('raw import never masks an unverified managed result as false (%p)', async result => {
        const mutate = jest.fn(async () => { if (result instanceof Error) throw result; return result; }), f = fixture({ mutate });
        await expect(f.window.TavernHelper.importRawPreset('Named', '{}')).rejects.toThrow(/boolean|unknown/);
        await expect(f.window.TavernHelper.importRawPreset('Named', '{}')).rejects.toThrow('approval');
        expect(mutate).toHaveBeenCalledTimes(1);
        expect(f.request).not.toHaveBeenCalled();
    });

    test.each(['dispose', 'pagehide', 'freeze'])('%s fences a pending raw import even when the late result is false', async event => {
        const waiting = deferred(), mutate = jest.fn(() => waiting.promise), f = fixture({ mutate });
        const pending = f.window.TavernHelper.importRawPreset('Named', '{}');
        const rejected = expect(pending).rejects.toThrow('approval');
        if (event === 'dispose') f.adapter.dispose(); else f.lifecycle(event);
        await rejected;
        waiting.resolve(false);
        await Promise.resolve();
        await expect(f.window.TavernHelper.importRawPreset('Named', '{bad')).rejects.toThrow('approval');
        expect(mutate).toHaveBeenCalledTimes(1);
    });

});

describe('managed OpenAI source save adapter', () => {
    const argsFor = () => ({ kind: 'chat-completion', name: 'Named', expectedRevision: 'file-revision', expectedActiveRevision: 'active-revision', preset: { temperature: 0.4, opaque: { values: [null, true] } }, select: true, revisions: [{ kind: 'chat-completion', revision: 'file-revision', activeRevision: 'active-revision' }] });
    test('keeps read authority alive for BEFORE work, captures JSON, and retires only after managed completion', async () => {
        const entered = deferred(), resume = deferred(), args = argsFor();
        let f;
        const saveAndLoad = jest.fn(async function (input) {
            expect(this).toBe(f.host);
            expect(input).toEqual({ name: args.name, expectedRevision: args.expectedRevision, expectedActiveRevision: args.expectedActiveRevision, preset: args.preset });
            await expect(f.window.TavernHelper.updatePresetWith('in_use', () => { throw Error('BEFORE inspected read'); })).rejects.toThrow('BEFORE inspected read');
            entered.resolve(); await resume.promise;
            return true;
        });
        f = fixture({ saveAndLoad });
        const expected = structuredClone(args.preset), writing = f.adapter.saveSourcePreset(args);
        await entered.promise;
        args.preset.opaque.values.push('late'); args.revisions[0].activeRevision = 'late';
        expect(saveAndLoad.mock.calls[0][0].preset).toEqual(expected);
        await expect(f.adapter.saveSourcePreset(argsFor())).rejects.toThrow('pending');
        await expect(f.window.TavernHelper.loadPreset('Other')).rejects.toThrow('pending');
        await expect(f.window.TavernHelper.createPreset('Other', {})).rejects.toThrow('pending');
        await expect(f.adapter.writePresetExtension({})).rejects.toThrow('pending');
        await expect(f.adapter.selectTemplate({})).rejects.toThrow('pending');
        expect(f.calls.map(call => call.operation)).toEqual(['presets.read', 'presets.release']);
        resume.resolve(); await expect(writing).resolves.toBeUndefined();
        await expect(f.window.TavernHelper.updatePresetWith('in_use', () => ({}))).rejects.toThrow('approval');
        await expect(f.adapter.saveSourcePreset(argsFor())).rejects.toThrow('approval');
        expect(saveAndLoad).toHaveBeenCalledTimes(1);
        expect(f.window.promptManager.render).not.toHaveBeenCalled();
        expect(f.window.promptManager.renderDebounced).not.toHaveBeenCalled();
    });
    test('rejects reentrant serialization and a competing managed mutation without dispatching either', async () => {
        const waiting = deferred(), saveAndLoad = jest.fn(() => waiting.promise), mutate = jest.fn(async () => false), f = fixture({ saveAndLoad, mutate });
        let reentrant;
        const args = argsFor();
        args.preset = new Proxy(args.preset, { ownKeys(target) {
            reentrant ??= expect(f.adapter.saveSourcePreset(argsFor())).rejects.toThrow('pending');
            return Reflect.ownKeys(target);
        } });
        const writing = f.adapter.saveSourcePreset(args);
        await reentrant;
        await expect(f.window.TavernHelper.deletePreset('Named')).rejects.toThrow('pending');
        expect(mutate).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
        waiting.resolve(true); await expect(writing).resolves.toBeUndefined();
        expect(saveAndLoad).toHaveBeenCalledTimes(1);
        const other = fixture({ saveAndLoad, mutate: () => waiting.promise });
        const mutation = other.window.TavernHelper.loadPreset('Named');
        await expect(other.adapter.saveSourcePreset(argsFor())).rejects.toThrow('pending');
        await mutation;
        expect(saveAndLoad).toHaveBeenCalledTimes(1);
    });
    test('validates exactly one matching chat-completion revision and keeps unavailable authority explicit', async () => {
        const saveAndLoad = jest.fn(async () => true), f = fixture({ saveAndLoad }), args = argsFor(), row = args.revisions[0];
        const getter = Object.defineProperty({}, 'revision', { enumerable: true, get() { throw Error('Getter must not run'); } });
        for (const patch of [{ select: false }, { revisions: [] }, { revisions: [row, row] }, { revisions: [{ ...row, kind: 'context' }] }, { revisions: [{ ...row, revision: null }] }, { revisions: [{ ...row, activeRevision: 'other' }] }, { revisions: [{ ...row, extra: true }] }, { revisions: [getter] }]) await expect(f.adapter.saveSourcePreset({ ...args, ...patch })).rejects.toThrow();
        expect(saveAndLoad).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
        await expect(f.adapter.saveSourcePreset(args)).resolves.toBeUndefined();
        const unavailable = fixture();
        await expect(unavailable.adapter.saveSourcePreset(args)).rejects.toThrow('unavailable');
        expect(unavailable.request).not.toHaveBeenCalled();
    });
    test.each([false, undefined, null, 'true', { result: true }, new Error('Lost managed save receipt'), new Error('Duplicate invocation receipt')])('seals an uncertain or unverified result without replay (%p)', async result => {
        const saveAndLoad = jest.fn(async () => { if (result instanceof Error) throw result; return result; }), f = fixture({ saveAndLoad });
        await expect(f.adapter.saveSourcePreset(argsFor())).rejects.toThrow(/verified true|receipt/);
        await expect(f.adapter.saveSourcePreset(argsFor())).rejects.toThrow('approval');
        expect(saveAndLoad).toHaveBeenCalledTimes(1); expect(f.request).not.toHaveBeenCalled();
    });
    test.each(['dispose', 'pagehide', 'freeze'])('%s fences late managed completion without replay', async event => {
        const waiting = deferred(), saveAndLoad = jest.fn(() => waiting.promise), f = fixture({ saveAndLoad });
        const writing = f.adapter.saveSourcePreset(argsFor()), rejected = expect(writing).rejects.toThrow('approval');
        if (event === 'dispose') f.adapter.dispose(); else f.lifecycle(event);
        await rejected; waiting.resolve(true); await Promise.resolve();
        await expect(f.adapter.saveSourcePreset(argsFor())).rejects.toThrow('approval');
        expect(saveAndLoad).toHaveBeenCalledTimes(1); expect(f.request).not.toHaveBeenCalled();
    });
    test('rechecks disposal after retrieving the managed save delegate', async () => {
        const saveAndLoad = jest.fn(), f = fixture();
        Object.defineProperty(f.host, 'saveAndLoad', { get() { f.adapter.dispose(); return saveAndLoad; } });
        await expect(f.adapter.saveSourcePreset(argsFor())).rejects.toThrow('approval');
        expect(saveAndLoad).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
    });
});

describe('source instruct migration contract', () => {
    const argsFor = () => ({ kind: 'instruct', name: 'Named', expectedRevision: 'file-instruct', expectedActiveRevision: 'active-instruct', preset: { system_prompt: 'Embedded', input_sequence: 'Input' } });
    const revisions = () => ['context', 'instruct'].map(kind => ({ kind, revision: `file-${kind}`, activeRevision: `active-${kind}` }));
    const sourceReceipt = (_operation, args) => ({ kind: args.kind, name: args.name, revision: 'saved', requiresReview: true, fresh: true });
    test.each([false, true].flatMap(select => [{ save: false }, { save: true, revision: null, activeRevision: 'active-sysprompt' }, { save: true, revision: 'file-sysprompt', activeRevision: 'active-sysprompt' }].map(migration => [select, migration])))('forwards one exact composite request for selection %p and migration %p', async (select, migration) => {
        const f = fixture({ onRequest: sourceReceipt }), args = { ...argsFor(), ...(select ? { select: true, revisions: revisions() } : {}), systemPromptMigration: migration };
        expect(f.adapter.isActive()).toBe(true);
        await expect(f.adapter.saveSourcePreset(args)).resolves.toBeUndefined();
        expect(f.calls).toEqual([{ operation: 'presets.source.save', args }]);
        expect(f.calls[0].args.preset.system_prompt).toBe('Embedded');
        expect(f.adapter.isActive()).toBe(false);
        await expect(f.adapter.saveSourcePreset(args)).rejects.toThrow('approval');
        expect(f.calls).toHaveLength(1);
    });
    test('rejects missing consent and every malformed migration shape without consuming approval', async () => {
        const f = fixture({ onRequest: sourceReceipt }), args = argsFor();
        const getter = Object.defineProperty({}, 'save', { enumerable: true, get() { throw Error('Must not run'); } });
        const hidden = Object.defineProperty({ save: false }, 'extra', { value: true });
        const invalid = [undefined, null, true, false, [], 'yes', {}, { save: undefined }, { save: 0 }, { save: 'true' }, { save: false, revision: null }, { save: false, activeRevision: 'active' }, { save: true }, { save: true, revision: null }, { save: true, revision: '', activeRevision: 'active' }, { save: true, revision: 1, activeRevision: 'active' }, { save: true, revision: null, activeRevision: '' }, { save: true, revision: null, activeRevision: null }, { save: true, revision: null, activeRevision: 'active', extra: true }, { save: false, [Symbol('extra')]: true }, getter, hidden, new Date()];
        await expect(f.adapter.saveSourcePreset(args)).rejects.toThrow('confirmation and extraction');
        for (const systemPromptMigration of invalid) await expect(f.adapter.saveSourcePreset({ ...args, systemPromptMigration })).rejects.toThrow();
        expect(f.calls).toEqual([]); expect(f.adapter.isActive()).toBe(true);
        await expect(f.adapter.saveSourcePreset({ ...args, systemPromptMigration: { save: false } })).resolves.toBeUndefined();
    });
    test.each(['chat-completion', 'context', 'sysprompt', 'reasoning'])('forbids migration on %s even with a truthy embedded field', async kind => {
        const f = fixture({ onRequest: sourceReceipt });
        await expect(f.adapter.saveSourcePreset({ ...argsFor(), kind, systemPromptMigration: { save: false } })).rejects.toThrow('instruct confirmation');
        expect(f.calls).toEqual([]); expect(f.adapter.isActive()).toBe(true);
    });
    test.each([undefined, null, false, 0, ''])('forbids migration on absent or falsey embedded value %p', async system_prompt => {
        const f = fixture({ onRequest: sourceReceipt }), args = { ...argsFor(), preset: system_prompt === undefined ? {} : { system_prompt }, systemPromptMigration: { save: false } };
        await expect(f.adapter.saveSourcePreset(args)).rejects.toThrow('instruct confirmation');
        expect(f.calls).toEqual([]); expect(f.adapter.isActive()).toBe(true);
    });
    test('rejects invalid migrated filename before dispatch while preserving a discard-only save', async () => {
        const f = fixture({ onRequest: sourceReceipt }), args = { ...argsFor(), name: 'x'.repeat(190) };
        await expect(f.adapter.saveSourcePreset({ ...args, systemPromptMigration: { save: true, revision: null, activeRevision: 'active' } })).rejects.toThrow('name is invalid');
        expect(f.calls).toEqual([]);
        await expect(f.adapter.saveSourcePreset({ ...args, systemPromptMigration: { save: false } })).resolves.toBeUndefined();
    });
    test('reports inactive during a pending managed save and after host revocation or disposal', async () => {
        const resume = deferred(), f = fixture({ saveAndLoad: () => resume.promise });
        expect(f.adapter.isActive()).toBe(true);
        const writing = f.adapter.saveSourcePreset({ kind: 'chat-completion', name: 'Named', expectedRevision: null, expectedActiveRevision: 'active', preset: {}, select: true, revisions: [{ kind: 'chat-completion', revision: null, activeRevision: 'active' }] });
        expect(f.adapter.isActive()).toBe(false);
        resume.resolve(true); await writing;
        expect(f.adapter.isActive()).toBe(false);
        const revoked = fixture(); revoked.host.enabled = false; expect(revoked.adapter.isActive()).toBe(false);
        const disposed = fixture(); disposed.adapter.dispose(); expect(disposed.adapter.isActive()).toBe(false);
    });
});

describe('source PresetManager deletion adapter', () => {
    const argsFor = (kind = 'context', selectFallback = true) => ({
        kind, name: 'Selected', expectedRevision: 'file-selected', expectedActiveRevision: `active-${kind}`,
        catalog: [{ name: 'Selected', revision: 'file-selected' }, { name: '10', revision: 'file-ten' }, { name: '2', revision: 'file-two' }], selectFallback,
        revisions: selectFallback && kind !== 'chat-completion' ? (kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind]).map(rowKind => ({ kind: rowKind, revision: rowKind === kind ? 'file-ten' : null, activeRevision: `active-${rowKind}` })) : [],
    });
    const deleted = (_operation, args) => ({ kind: args.kind, name: args.name, deleted: true, requiresReview: true, fresh: true });
    test.each(['context', 'instruct', 'sysprompt', 'reasoning'].flatMap(kind => [true, false].map(select => [kind, select])))('%s deletion with fallback %p retires before dispatch and awaits its exact fresh receipt', async (kind, select) => {
        const waiting = deferred(), args = argsFor(kind, select); let f, reentry;
        f = fixture({ onRequest: async (operation, input) => {
            expect(f.adapter.isActive()).toBe(false);
            reentry = expect(f.adapter.deleteSourcePreset(args)).rejects.toThrow('approval');
            await waiting.promise; return deleted(operation, input);
        } });
        let settled = false;
        const writing = f.adapter.deleteSourcePreset(args).then(value => { settled = true; return value; });
        await reentry; expect(settled).toBe(false);
        const expected = structuredClone(args);
        args.catalog[1].revision = 'late'; args.revisions.push({ kind: 'reasoning' });
        expect(f.calls).toEqual([{ operation: 'presets.source.delete', args: expected }]);
        waiting.resolve(); await expect(writing).resolves.toBe(true);
        await expect(f.adapter.deleteSourcePreset(argsFor(kind, select))).rejects.toThrow('approval');
        expect(f.request).toHaveBeenCalledTimes(1);
    });
    test.each(['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'])('%s accepts implicit last-entry deletion with no fallback revisions', async kind => {
        const deleteSource = jest.fn(async () => true), f = fixture({ onRequest: deleted, deleteSource }), args = argsFor(kind);
        args.catalog = args.catalog.slice(0, 1); args.revisions = [];
        await expect(f.adapter.deleteSourcePreset(args)).resolves.toBe(true);
        expect(kind === 'chat-completion' ? deleteSource.mock.calls[0][0] : f.calls[0].args).toEqual(args);
    });
    test('managed OpenAI deletion preserves reads for BEFORE work, snapshots the full catalog and seals before returning', async () => {
        const entered = deferred(), waiting = deferred(), args = argsFor('chat-completion'); let f;
        const deleteSource = jest.fn(async function (input) {
            expect(this).toBe(f.host);
            expect(input).toEqual(args);
            await expect(f.window.TavernHelper.updatePresetWith('in_use', () => { throw Error('BEFORE inspected read'); })).rejects.toThrow('BEFORE inspected read');
            entered.resolve(); await waiting.promise; return true;
        });
        f = fixture({ deleteSource });
        const expected = structuredClone(args), writing = f.adapter.deleteSourcePreset(args);
        await entered.promise; expect(f.adapter.isActive()).toBe(false);
        args.catalog[1].revision = 'late'; expect(deleteSource.mock.calls[0][0]).toEqual(expected);
        await expect(f.adapter.deleteSourcePreset(argsFor('chat-completion'))).rejects.toThrow('pending');
        await expect(f.adapter.saveSourcePreset({})).rejects.toThrow('pending');
        await expect(f.window.TavernHelper.deletePreset('Selected')).rejects.toThrow('pending');
        expect(f.calls.map(call => call.operation)).toEqual(['presets.read', 'presets.release']);
        waiting.resolve(); await expect(writing).resolves.toBe(true);
        await expect(f.adapter.deleteSourcePreset(argsFor('chat-completion'))).rejects.toThrow('approval');
        expect(deleteSource).toHaveBeenCalledTimes(1);
    });
    test('rejects malformed exact JSON contracts without executing accessors or consuming approval', async () => {
        const f = fixture({ onRequest: deleted }), args = argsFor(), getter = Object.defineProperty({}, 'name', { enumerable: true, get() { throw Error('Accessor must not execute'); } });
        const hidden = Object.defineProperty({ ...args }, 'extra', { value: true });
        const sparse = Array(2); sparse[0] = args.catalog[0];
        const accessorArray = [...args.catalog]; Object.defineProperty(accessorArray, '1', { get() { throw Error('Array accessor must not execute'); }, enumerable: true });
        const cyclic = {}; cyclic.catalog = cyclic;
        const malformed = [null, [], {}, hidden, cyclic, { ...args, extra: true }, { ...args, [Symbol('extra')]: true },
            { ...args, kind: 'unknown' }, { ...args, name: 'Missing' }, { ...args, name: '../Selected' }, { ...args, name: true },
            { ...args, expectedRevision: null }, { ...args, expectedRevision: '' }, { ...args, expectedRevision: 'other' }, { ...args, expectedActiveRevision: '' },
            { ...args, selectFallback: 'true' }, { ...args, catalog: [] }, { ...args, catalog: sparse }, { ...args, catalog: accessorArray },
            { ...args, catalog: [...args.catalog, args.catalog[0]] }, { ...args, catalog: [getter] },
            { ...args, catalog: args.catalog.map((row, index) => index === 1 ? { ...row, revision: '' } : row) },
            { ...args, catalog: args.catalog.map(row => ({ ...row, extra: true })) },
            { ...args, revisions: [] }, { ...args, revisions: [args.revisions[0]] }, { ...args, revisions: [args.revisions[0], args.revisions[0]] },
            { ...args, revisions: args.revisions.map(row => ({ ...row, activeRevision: '' })) },
            { ...args, revisions: args.revisions.map(row => row.kind === args.kind ? { ...row, revision: null } : row) },
            { ...args, revisions: args.revisions.map(row => row.kind === args.kind ? { ...row, activeRevision: 'other' } : row) },
            { ...args, revisions: args.revisions.map(row => ({ ...row, extra: true })) },
            { ...args, selectFallback: false }, { ...argsFor('chat-completion'), revisions: args.revisions },
        ];
        for (const input of malformed) await expect(f.adapter.deleteSourcePreset(input)).rejects.toThrow();
        const topAccessor = Object.defineProperty({ ...args }, 'name', { enumerable: true, get() { throw Error('Top accessor must not execute'); } });
        await expect(f.adapter.deleteSourcePreset(topAccessor)).rejects.not.toThrow('must not execute');
        expect(f.calls).toEqual([]); expect(f.adapter.isActive()).toBe(true);
        await expect(f.adapter.deleteSourcePreset(args)).resolves.toBe(true);
    });
    test.each([undefined, null, {}, { kind: 'context', name: 'Selected', deleted: true, requiresReview: true, fresh: false },
        { kind: 'context', name: 'Selected', deleted: false, requiresReview: true, fresh: true },
        { kind: 'context', name: 'Selected', deleted: true, requiresReview: true, fresh: true, extra: true },
        new Error('Deletion receipt lost')])('seals uncertain advanced deletion receipt %p without replay', async value => {
        const f = fixture({ onRequest: async () => { if (value instanceof Error) throw value; return value; } });
        await expect(f.adapter.deleteSourcePreset(argsFor())).rejects.toThrow(/verified receipt|receipt lost/);
        await expect(f.adapter.deleteSourcePreset(argsFor())).rejects.toThrow('approval'); expect(f.request).toHaveBeenCalledTimes(1);
    });
    test.each([false, undefined, null, 'true', {}, new Error('Managed deletion receipt lost')])('seals uncertain managed OpenAI deletion result %p without fallback or replay', async value => {
        const deleteSource = jest.fn(async () => { if (value instanceof Error) throw value; return value; }), f = fixture({ deleteSource });
        await expect(f.adapter.deleteSourcePreset(argsFor('chat-completion'))).rejects.toThrow(/verified true|receipt lost/);
        await expect(f.adapter.deleteSourcePreset(argsFor('chat-completion'))).rejects.toThrow('approval');
        expect(deleteSource).toHaveBeenCalledTimes(1); expect(f.calls).toEqual([]);
    });
    test.each(['disabled', 'dispose', 'pagehide', 'freeze'])('%s authority prevents source and managed deletion', async event => {
        const deleteSource = jest.fn(async () => true), f = fixture({ deleteSource, onRequest: deleted });
        if (event === 'disabled') f.host.enabled = false; else if (event === 'dispose') f.adapter.dispose(); else f.lifecycle(event);
        await expect(f.adapter.deleteSourcePreset(argsFor())).rejects.toThrow('approval');
        await expect(f.adapter.deleteSourcePreset(argsFor('chat-completion'))).rejects.toThrow('approval');
        expect(deleteSource).not.toHaveBeenCalled(); expect(f.calls).toEqual([]);
    });
    test.each(['dispose', 'pagehide', 'freeze', 'revoke'])('%s fences late managed deletion completion', async event => {
        const waiting = deferred(), deleteSource = jest.fn(() => waiting.promise), f = fixture({ deleteSource });
        const writing = f.adapter.deleteSourcePreset(argsFor('chat-completion')), rejected = expect(writing).rejects.toThrow('approval');
        if (event === 'dispose') f.adapter.dispose(); else if (event === 'revoke') f.host.enabled = false; else f.lifecycle(event);
        waiting.resolve(true); await rejected;
        await expect(f.adapter.deleteSourcePreset(argsFor('chat-completion'))).rejects.toThrow('approval');
        expect(deleteSource).toHaveBeenCalledTimes(1); expect(f.calls).toEqual([]);
    });
    test('keeps missing managed authority explicit and rechecks lifecycle after retrieving it', async () => {
        const f = fixture();
        await expect(f.adapter.deleteSourcePreset(argsFor('chat-completion'))).rejects.toThrow('unavailable');
        expect(f.adapter.isActive()).toBe(true); expect(f.calls).toEqual([]);
        const deleteSource = jest.fn(); Object.defineProperty(f.host, 'deleteSource', { get() { f.adapter.dispose(); return deleteSource; } });
        await expect(f.adapter.deleteSourcePreset(argsFor('chat-completion'))).rejects.toThrow('approval'); expect(deleteSource).not.toHaveBeenCalled();
    });
    test('validates and detaches the source catalog before obtaining a reentrant managed delegate', async () => {
        const args = argsFor('chat-completion'), expected = structuredClone(args), deleteSource = jest.fn(async () => true), f = fixture();
        Object.defineProperty(f.host, 'deleteSource', { get() { args.catalog[1].revision = 'uninspected'; args.catalog.push({ name: 'Injected', revision: 'new-file' }); return deleteSource; } });
        await expect(f.adapter.deleteSourcePreset(args)).resolves.toBe(true);
        expect(deleteSource.mock.calls[0][0]).toEqual(expected);
        expect(f.calls).toEqual([]);
    });
    test('preserves bounded exact catalog names, accepts paired revisions in either order, and rejects oversized catalogs', async () => {
        const args = argsFor('instruct'), f = fixture({ onRequest: deleted });
        args.name = 'é'.repeat(100); args.catalog[0].name = args.name;
        args.revisions.reverse();
        const oversized = { ...args, catalog: Array.from({ length: 129 }, (_, index) => index ? { name: `Preset ${index}`, revision: `file-${index}` } : args.catalog[0]) };
        await expect(f.adapter.deleteSourcePreset(oversized)).rejects.toThrow('inspected catalog');
        await expect(f.adapter.deleteSourcePreset({ ...args, name: 'é'.repeat(101) })).rejects.toThrow('name is invalid');
        expect(f.calls).toEqual([]);
        await expect(f.adapter.deleteSourcePreset(args)).resolves.toBe(true);
        expect(f.calls).toEqual([{ operation: 'presets.source.delete', args }]);
    });
    test('does not execute receipt accessors or accept hidden receipt fields after publication', async () => {
        for (const response of [
            Object.defineProperty(deleted('', argsFor()), 'fresh', { enumerable: true, get() { throw Error('Receipt accessor must not execute'); } }),
            Object.defineProperty(deleted('', argsFor()), 'extra', { value: true }),
        ]) {
            const f = fixture({ onRequest: async () => response });
            await expect(f.adapter.deleteSourcePreset(argsFor())).rejects.toThrow('no verified receipt');
            await expect(f.adapter.deleteSourcePreset(argsFor())).rejects.toThrow('approval');
            expect(f.calls).toHaveLength(1);
        }
    });
    test('blocks reentrant serialization and competing mutations before managed dispatch', async () => {
        const waiting = deferred(), deleteSource = jest.fn(() => waiting.promise), mutate = jest.fn(async () => false), f = fixture({ deleteSource, mutate });
        let reentrant;
        const args = argsFor('chat-completion'); args.catalog = new Proxy(args.catalog, { ownKeys(target) {
            reentrant ??= expect(f.adapter.deleteSourcePreset(argsFor('chat-completion'))).rejects.toThrow('pending'); return Reflect.ownKeys(target);
        } });
        const writing = f.adapter.deleteSourcePreset(args); await reentrant;
        await expect(f.window.TavernHelper.loadPreset('Selected')).rejects.toThrow('pending');
        expect(mutate).not.toHaveBeenCalled(); waiting.resolve(true); await writing;
        const other = fixture({ mutate: () => waiting.promise, deleteSource });
        const loading = other.window.TavernHelper.loadPreset('Selected');
        await expect(other.adapter.deleteSourcePreset(argsFor('chat-completion'))).rejects.toThrow('pending'); await loading;
        expect(deleteSource).toHaveBeenCalledTimes(1);
    });
});

describe('source PresetManager rename adapter', () => {
    const argsFor = (kind = 'context') => ({ kind, name: 'Selected', newName: 'Renamed % #', expectedRevision: 'old-file', expectedNewRevision: null, expectedActiveRevision: 'active',
        catalog: [{ name: 'Selected', revision: 'old-file' }], preset: { name: 'Current', story_string: 'Current settings', prompts: [], extensions: { retained: true } },
        revisions: kind === 'chat-completion' ? [] : (kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind]).map(item => ({ kind: item, revision: null, activeRevision: item === kind ? 'active' : 'paired-active' })) });
    const renamed = (_, args) => ({ kind: args.kind, name: args.name, newName: args.newName, revision: 'saved', renamed: true, requiresReview: true, fresh: true });
    test.each(['context', 'instruct', 'sysprompt', 'reasoning'])('publishes exact detached %s rename and seals the realm', async kind => {
        const f = fixture({ onRequest: renamed }), args = argsFor(kind), expected = structuredClone(args);
        await expect(f.adapter.renameSourcePreset(args)).resolves.toBe(true);
        expect(f.calls).toEqual([{ operation: 'presets.source.rename', args: expected }]); expect(f.calls[0].args.preset).not.toBe(args.preset);
        await expect(f.adapter.renameSourcePreset(args)).rejects.toThrow('approval'); expect(f.calls).toHaveLength(1);
    });
    test('managed OpenAI rename detaches before reentrant delegate access and keeps BEFORE reads alive', async () => {
        const args = argsFor('chat-completion'), expected = structuredClone(args), waiting = deferred(), f = fixture();
        const renameSource = jest.fn(async payload => { expect(payload).toEqual(expected); await expect(f.window.TavernHelper.updatePresetWith('in_use', () => { throw Error('BEFORE inspected read'); })).rejects.toThrow('BEFORE inspected read'); await waiting.promise; return true; });
        Object.defineProperty(f.host, 'renameSource', { get() { args.preset.story_string = 'late'; args.catalog[0].revision = 'late'; return renameSource; } });
        const writing = f.adapter.renameSourcePreset(args);
        await expect(f.adapter.renameSourcePreset(expected)).rejects.toThrow('pending'); waiting.resolve(); await expect(writing).resolves.toBe(true);
        expect(renameSource).toHaveBeenCalledTimes(1); expect(f.adapter.isActive()).toBe(false);
    });
    test('rejects uninspected names, catalogs, paired revisions and non-JSON preset fields before dispatch', async () => {
        const f = fixture({ onRequest: renamed }), args = argsFor(), getter = Object.defineProperty({}, 'name', { enumerable: true, get() { throw Error('must not execute'); } });
        const sparse = Array(2); sparse[0] = args.catalog[0];
        for (const patch of [{ extra: true }, { newName: 'sÉlected' }, { newName: '../escape' }, { expectedRevision: 'changed' }, { expectedNewRevision: 'missing' }, { catalog: sparse }, { catalog: [getter] },
            { revisions: [] }, { revisions: [args.revisions[0], args.revisions[0]] }, { preset: { temperature: Infinity } }, { preset: { api_key: 'private' } }, { preset: { story_string: 'x'.repeat(1_048_576) } }]) await expect(f.adapter.renameSourcePreset({ ...args, ...patch })).rejects.toThrow();
        const accessor = Object.defineProperty({ ...args }, 'preset', { enumerable: true, get() { throw Error('must not execute'); } });
        await expect(f.adapter.renameSourcePreset(accessor)).rejects.not.toThrow('must not execute'); expect(f.calls).toEqual([]); expect(f.adapter.isActive()).toBe(true);
        await expect(f.adapter.renameSourcePreset(args)).resolves.toBe(true);
    });
    test.each([false, undefined, new Error('lost receipt')])('does not replay uncertain managed rename %p', async value => {
        const renameSource = jest.fn(async () => { if (value instanceof Error) throw value; return value; }), f = fixture({ renameSource });
        await expect(f.adapter.renameSourcePreset(argsFor('chat-completion'))).rejects.toThrow(/verified true|lost receipt/);
        await expect(f.adapter.renameSourcePreset(argsFor('chat-completion'))).rejects.toThrow('approval'); expect(renameSource).toHaveBeenCalledTimes(1); expect(f.calls).toEqual([]);
    });
    test.each(['stale', 'malformed', 'lost'])('does not replay uncertain advanced rename %s', async failure => {
        const f = fixture({ onRequest: (operation, args) => { if (failure === 'lost') throw Error('lost receipt'); return { ...renamed(operation, args), ...(failure === 'stale' ? { fresh: false } : { renamed: false }) }; } });
        await expect(f.adapter.renameSourcePreset(argsFor())).rejects.toThrow(/verified receipt|lost receipt/);
        await expect(f.adapter.renameSourcePreset(argsFor())).rejects.toThrow('approval'); expect(f.calls).toHaveLength(1);
    });
    test.each(['dispose', 'pagehide', 'freeze', 'revoke'])('%s fences late managed rename completion', async event => {
        const waiting = deferred(), renameSource = jest.fn(() => waiting.promise), f = fixture({ renameSource });
        const writing = f.adapter.renameSourcePreset(argsFor('chat-completion')), rejected = expect(writing).rejects.toThrow('approval');
        if (event === 'dispose') f.adapter.dispose(); else if (event === 'revoke') f.host.enabled = false; else f.lifecycle(event);
        waiting.resolve(true); await rejected; expect(renameSource).toHaveBeenCalledTimes(1);
        await expect(f.adapter.renameSourcePreset(argsFor('chat-completion'))).rejects.toThrow('approval');
    });
});

describe('source PresetManager updateList adapter', () => {
    const argsFor = (kind = 'sysprompt', existing = false) => ({ kind, name: 'Transient', expectedRevision: existing ? 'file-r1' : null, expectedActiveRevision: 'active-r1', catalog: existing ? [{ name: 'Transient', revision: 'file-r1' }] : [], preset: { content: 'Not a named file', temperature: 0.61 }, revisions: (kind === 'chat-completion' ? [] : kind === 'context' || kind === 'instruct' ? ['context', 'instruct'] : [kind]).map(related => ({ kind: related, revision: related === kind && existing ? 'file-r1' : null, activeRevision: 'active-r1' })) });
    test.each(['chat-completion', 'context', 'instruct', 'sysprompt', 'reasoning'].flatMap(kind => [false, true].map(existing => [kind, existing])))('selects %s memory-only candidate, occupied=%s', async (kind, existing) => {
        const updateSourceList = jest.fn(async () => true), f = fixture({ updateSourceList, onRequest: (_op, args) => ({ kind: args.kind, name: args.name, updated: true, requiresReview: true, fresh: true }) });
        const args = argsFor(kind, existing), pending = f.adapter.updateSourcePresetList(args); args.preset.content = 'Mutated after admission';
        await expect(pending).resolves.toBe(true); expect(f.adapter.isActive()).toBe(false);
        const sent = kind === 'chat-completion' ? updateSourceList.mock.calls[0][0] : f.calls[0].args;
        expect(sent.preset.content).toBe('Not a named file');
        if (kind !== 'chat-completion') expect(f.calls[0].operation).toBe('presets.source.update-list');
        await expect(f.adapter.updateSourcePresetList(argsFor(kind))).rejects.toThrow('approval');
    });
    test.each([false, undefined, new Error('lost receipt')])('never replays an uncertain managed memory selection %p', async result => {
        const updateSourceList = jest.fn(async () => { if (result instanceof Error) throw result; return result; }), f = fixture({ updateSourceList });
        await expect(f.adapter.updateSourcePresetList(argsFor('chat-completion'))).rejects.toThrow(/verified true|lost receipt/);
        await expect(f.adapter.updateSourcePresetList(argsFor('chat-completion'))).rejects.toThrow('approval'); expect(updateSourceList).toHaveBeenCalledTimes(1);
    });
    test('retains callback reads but excludes competing mutations until completion', async () => {
        const gate = deferred(), f = fixture({ updateSourceList: () => gate.promise });
        const pending = f.adapter.updateSourcePresetList(argsFor('chat-completion'));
        await expect(f.window.TavernHelper.updatePresetWith('in_use', () => { throw Error('BEFORE inspected read'); })).rejects.toThrow('BEFORE inspected read');
        await expect(f.adapter.updateSourcePresetList(argsFor('chat-completion'))).rejects.toThrow('pending'); gate.resolve(true); await pending;
    });
    test('rejects accessor input without invoking it or dispatching', async () => {
        const getter = jest.fn(() => 'secret'), f = fixture(), args = argsFor(); Object.defineProperty(args.preset, 'api_key', { enumerable: true, get: getter });
        await expect(f.adapter.updateSourcePresetList(args)).rejects.toThrow(); expect(getter).not.toHaveBeenCalled(); expect(f.calls).toEqual([]);
    });
});
