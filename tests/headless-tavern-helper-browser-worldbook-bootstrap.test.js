import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, jest, test } from '@jest/globals';

function load(file, require = () => ({})) {
    const source = fs.readFileSync(new URL(`../src/headless/${file}.ts`, import.meta.url), 'utf8');
    const implementation = {};
    new Function('exports', 'require', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(implementation, require);
    return implementation;
}
const compiled = load('tavern-helper-browser-worldbook-bootstrap').installBrowserWorldbook;
// Exercise the exact serialization boundary: no module closure is available in the guest.
const installBrowserWorldbook = new Function(`return (${compiled.toString()});`)();
const modernNames = ['getWorldbook', 'createWorldbook', 'createOrReplaceWorldbook', 'replaceWorldbook', 'deleteWorldbook', 'updateWorldbookWith', 'createWorldbookEntries', 'deleteWorldbookEntries', 'createLorebook', 'deleteLorebook'];
const legacyEntryNames = ['getLorebookEntries', 'replaceLorebookEntries', 'updateLorebookEntriesWith', 'setLorebookEntries', 'createLorebookEntries', 'deleteLorebookEntries', 'createLorebookEntry', 'deleteLorebookEntry'];
const settingsNames = ['getLorebookSettings', 'setLorebookSettings'];
const sourceSettings = () => ({
    selected_global_lorebooks: ['Book'], scan_depth: 2, context_percentage: 37, budget_cap: 4096,
    min_activations: 1, max_depth: 8, max_recursion_steps: 3, insertion_strategy: 'character_first',
    include_names: true, recursive: false, case_sensitive: false, match_whole_words: true,
    use_group_scoring: false, overflow_alert: true,
});
const legacyEntry = (uid = 1, content = 'literal {{user}}') => ({
    uid, display_index: 10 - uid, comment: 'Number 42', enabled: true, type: 'selective', position: 'at_depth_as_assistant',
    depth: 4, order: 100, probability: 100, key: ['/literal/g', 'shared'], keys: ['/literal/g', 'shared'], logic: 'and_any',
    filter: ['secondary', 'tail'], filters: ['secondary', 'tail'], scan_depth: 'same_as_global', case_sensitive: 'same_as_global',
    match_whole_words: 'same_as_global', use_group_scoring: 'same_as_global', automation_id: null,
    exclude_recursion: false, prevent_recursion: false, delay_until_recursion: 0, content, group: '', group_prioritized: false,
    group_weight: 100, sticky: null, cooldown: null, delay: null,
});
const retirement = 'Browser Worldbook access is disabled or this realm requires new approval. Do not replay Worldbook operations.';
const wireEntry = (uid = 1, content = 'literal {{user}}') => ({
    uid, name: `Entry ${uid}`, enabled: true,
    strategy: { type: 'selective', keys: ['raw /text/g', { source: 'hello/world', flags: 'gi' }], keys_secondary: { logic: 'and_all', keys: [{ source: 'secondary', flags: 'm' }] }, scan_depth: 'same_as_global' },
    position: { type: 'at_depth', role: 'assistant', depth: 4, order: 100 }, content, probability: 100,
    recursion: { prevent_incoming: false, prevent_outgoing: true, delay_until: null }, effect: { sticky: null, cooldown: null, delay: null },
    matchPersonaDescription: true, group: 'opaque group', extra: { raw: '{{char}}', nested: ['retained', 42] },
});
function fixture({ enabled = true, request: suppliedRequest, helper, window: suppliedWindow, exists = true, entries = [wireEntry()], legacyEntries = [legacyEntry()] } = {}) {
    const listeners = new Map();
    const legacy = jest.fn(() => { throw new Error('Unmanaged source writes must not execute.'); });
    const catalog = jest.fn(() => ['Book']);
    const original = helper ?? { ...Object.fromEntries([...modernNames, ...legacyEntryNames, ...settingsNames, 'importRawWorldbook', 'saveWorldInfo', 'createNewWorldInfo', 'deleteWorldInfo', 'rebindGlobalWorldbooks'].map(name => [name, legacy])), getWorldbookNames: catalog };
    const window = suppliedWindow ?? { TavernHelper: original };
    window.addEventListener = (name, callback) => listeners.set(name, [...(listeners.get(name) ?? []), callback]);
    const request = jest.fn(suppliedRequest ?? (async (operation, args) => {
        if (operation === 'worldbooks.settings.inspect') return { revision: 'settings-before', value: sourceSettings() };
        if (operation === 'worldbooks.settings.mutate') return { fresh: true, requiresReview: false };
        return operation === 'worldbooks.inspect'
            ? { name: args.name, revision: exists ? 'revision-before' : null, ...(args.format === 'revision' ? {} : { entries: exists ? args.format === 'legacy' ? legacyEntries : entries : [] }) }
            : { fresh: true, requiresReview: !((args.method === 'create' && exists) || (args.method === 'delete' && !exists)), ...(['replace', 'replace-legacy', 'import-raw'].includes(args.method) ? {} : { value: args.method === 'delete' ? exists : !exists }) };
    }));
    const host = { enabled, request, readChatBinding: () => null };
    const adapter = installBrowserWorldbook(window, host);
    return { window, helper: window.TavernHelper, request, host, adapter, legacy, catalog,
        lifecycle: name => { for (const callback of listeners.get(name) ?? []) callback(); } };
}
const mutationArgs = view => JSON.parse(JSON.stringify(view.request.mock.calls.find(([operation]) => operation === 'worldbooks.mutate')[1]));

describe('serialized modern Worldbook facade', () => {
    test('reads authoritative source entries, reconstructing only keyword tags and preserving raw strings and implicit fields', async () => {
        const view = fixture();
        const entries = await view.helper.getWorldbook('Book');
        expect(view.request).toHaveBeenCalledWith('worldbooks.inspect', { name: 'Book' });
        expect(entries[0].strategy.keys[0]).toBe('raw /text/g');
        expect(entries[0].strategy.keys[1]).toBeInstanceOf(RegExp);
        expect(entries[0].strategy.keys[1].source).toBe('hello\\/world');
        expect(entries[0].strategy.keys[1].flags).toBe('gi');
        expect(entries[0].strategy.keys_secondary.keys[0]).toEqual(/secondary/m);
        expect(entries[0]).toMatchObject({ content: 'literal {{user}}', matchPersonaDescription: true, group: 'opaque group', extra: { raw: '{{char}}', nested: ['retained', 42] } });
        entries[0].extra.nested.push('detached');
        expect((await view.helper.getWorldbook('Book'))[0].extra.nested).toEqual(['retained', 42]);
        expect(view.helper.getWorldbookNames()).toEqual(['Book']);
        expect(view.helper.saveWorldInfo).toBe(view.legacy);
        expect(view.helper.createNewWorldInfo).toBe(view.legacy);
        expect(view.helper.deleteWorldInfo).toBe(view.legacy);
        expect(view.helper.rebindGlobalWorldbooks).not.toBe(view.legacy);
        expect(view.legacy).not.toHaveBeenCalled();
    });

    test.each(['deleteWorldbook', 'deleteLorebook'])('missing read and replace fail without silently creating, while %s returns false', async method => {
        const view = fixture({ exists: false });
        await expect(view.helper.getWorldbook('Book')).rejects.toThrow('未能找到世界书');
        await expect(view.helper.replaceWorldbook('Book', [])).rejects.toThrow('未能找到世界书');
        expect(view.request.mock.calls.every(([operation]) => operation === 'worldbooks.inspect')).toBe(true);
        await expect(view.helper[method]('Book')).resolves.toBe(false);
        expect(mutationArgs(view)).toEqual({ method: 'delete', name: 'Book', expectedRevision: null });
        await expect(view.helper.getWorldbook('Book')).rejects.toThrow('未能找到世界书');
    });

    test.each(['createWorldbook', 'createLorebook'])('%s on an existing book returns false without touching unused caller entries, but still compares the inspected revision', async method => {
        const getters = jest.fn(() => { throw new Error('Unused input inspected'); });
        const entries = [{ get content() { return getters(); } }];
        const view = fixture();
        await expect(view.helper[method]('Book', entries)).resolves.toBe(false);
        expect(getters).not.toHaveBeenCalled();
        expect(mutationArgs(view)).toEqual({ method: 'create', name: 'Book', expectedRevision: 'revision-before', entries: [] });
        await expect(view.helper.getWorldbook('Book')).resolves.toHaveLength(1);
    });

    test.each([
        ['createWorldbook', [], 'create', false],
        ['createLorebook', [], 'create', false],
        ['createOrReplaceWorldbook', [], 'upsert', false],
        ['createOrReplaceWorldbook', [[{ content: 'replacement' }], { render: 'immediate' }], 'upsert', true],
        ['replaceWorldbook', [[{ content: 'replacement' }], { render: 'debounced' }], 'replace', true],
        ['deleteWorldbook', [], 'delete', true],
        ['deleteLorebook', [], 'delete', true],
        ['updateWorldbookWith', [async entries => entries.map(entry => ({ ...entry, content: 'updated' }))], 'replace', true],
        ['createWorldbookEntries', [[{ uid: 3, content: 'new third' }, { uid: 2, content: 'new second' }]], 'replace', true],
        ['deleteWorldbookEntries', [entry => entry.uid === 1], 'replace', true],
    ])('%s dispatches the native operation and rejects before any post-publication source continuation', async (method, rest, nativeMethod, exists) => {
        const view = fixture({ exists });
        const continued = jest.fn();
        await expect(view.helper[method]('Book', ...rest).then(continued)).rejects.toThrow(retirement);
        expect(continued).not.toHaveBeenCalled();
        const args = mutationArgs(view);
        expect(args.method).toBe(nativeMethod);
        expect(args.name).toBe('Book');
        expect(args.expectedRevision).toBe(exists ? 'revision-before' : null);
        expect(args).not.toHaveProperty('options');
        if (nativeMethod === 'delete') expect(args).not.toHaveProperty('entries');
        else expect(Array.isArray(args.entries)).toBe(true);
        if (method === 'createWorldbook' || method === 'createOrReplaceWorldbook' && !rest.length) expect(args.entries).toEqual([]);
        if (method === 'createWorldbookEntries') expect(args.entries.map(entry => entry.uid)).toEqual([1, 3, 2]);
        if (method === 'deleteWorldbookEntries') expect(args.entries).toEqual([]);
        await expect(view.helper.deleteWorldbook('Book')).rejects.toThrow(retirement);
        expect(view.request.mock.calls.map(([operation]) => operation)).toEqual(['worldbooks.inspect', 'worldbooks.mutate']);
    });

    test('captures revision before awaiting one async updater, detaches its output, and never invokes it again', async () => {
        const gate = Promise.withResolvers();
        const started = Promise.withResolvers();
        const original = wireEntry();
        const view = fixture({ entries: [original] });
        const output = [{ content: 'first' }];
        const updater = jest.fn(async entries => {
            expect(entries[0].strategy.keys[1]).toBeInstanceOf(RegExp);
            started.resolve();
            await gate.promise;
            return output;
        });
        const pending = view.helper.updateWorldbookWith('Book', updater);
        await started.promise;
        original.content = 'not the detached snapshot';
        await expect(view.helper.deleteWorldbook('Other')).rejects.toThrow('already pending');
        gate.resolve();
        await expect(pending).rejects.toThrow(retirement);
        expect(updater).toHaveBeenCalledTimes(1);
        expect(mutationArgs(view)).toEqual({ method: 'replace', name: 'Book', expectedRevision: 'revision-before', entries: [{ content: 'first' }] });
        output[0].content = 'changed after dispatch';
        expect(mutationArgs(view).entries[0].content).toBe('first');
    });

    test('uses Lodash remove traversal: original indexes and array, then ordered survivors', async () => {
        const view = fixture({ entries: [wireEntry(1), wireEntry(2), wireEntry(3), wireEntry(4)] });
        const arrays = [];
        const visits = [];
        const predicate = jest.fn((entry, index, entries) => {
            arrays.push(entries);
            visits.push([entry.uid, index, entries.map(item => item.uid)]);
            return index === 0 || index === 2;
        });
        await expect(view.helper.deleteWorldbookEntries('Book', predicate)).rejects.toThrow(retirement);
        expect(visits).toEqual([1, 2, 3, 4].map((uid, index) => [uid, index, [1, 2, 3, 4]]));
        expect(arrays.every(array => array === arrays[0])).toBe(true);
        expect(mutationArgs(view).entries.map(entry => entry.uid)).toEqual([2, 4]);
    });

    test('accepts foreign plain objects and genuine foreign RegExp using intrinsics, never mutable getters/toString', async () => {
        const entries = vm.runInNewContext(`[{ content: 'cross realm', strategy: { keys: [/foreign/gi, '/literal/g'], keys_secondary: { keys: [/second/m] } }, extra: { retained: true } }]`);
        const invoked = jest.fn(() => { throw new Error('Mutable RegExp member invoked'); });
        for (const key of ['source', 'flags', 'global', 'ignoreCase', 'toString', Symbol.toStringTag]) Object.defineProperty(entries[0].strategy.keys[0], key, { get: invoked });
        const view = fixture();
        await expect(view.helper.replaceWorldbook('Book', entries)).rejects.toThrow(retirement);
        expect(invoked).not.toHaveBeenCalled();
        expect(mutationArgs(view).entries).toEqual([{ content: 'cross realm', strategy: { keys: ['/foreign/gi', '/literal/g'], keys_secondary: { keys: ['/second/m'] } }, extra: { retained: true } }]);
    });

    test('preserves opaque own JSON keys and null-prototype input without prototype pollution', async () => {
        const extra = JSON.parse('{"__proto__":{"worldbookPolluted":true},"constructor":{"prototype":{"retained":true}},"raw":"/literal/g"}');
        const entry = Object.assign(Object.create(null), { content: 'plain', extra });
        const view = fixture();
        await expect(view.helper.replaceWorldbook('Book', [entry])).rejects.toThrow(retirement);
        expect(mutationArgs(view).entries[0].extra).toEqual(extra);
        expect(Object.prototype).not.toHaveProperty('worldbookPolluted');
    });

    test('chains previous accessor installers and manages helpers replaced after initialization without reading unrelated exports', async () => {
        let current = { getWorldbookNames: () => ['retained'] };
        const setter = jest.fn(value => { current = value; });
        const window = {};
        Object.defineProperty(window, 'TavernHelper', { configurable: true, get: () => current, set: setter });
        const view = fixture({ window });
        const replacement = { getWorldbookNames: () => ['replacement'] };
        const unrelated = jest.fn(() => { throw new Error('Unrelated export read'); });
        Object.defineProperty(replacement, 'unrelated', { get: unrelated });
        window.TavernHelper = replacement;
        expect(setter).toHaveBeenCalledWith(replacement);
        expect(window.TavernHelper).toBe(replacement);
        expect(window.TavernHelper.getWorldbookNames()).toEqual(['replacement']);
        await expect(window.TavernHelper.createWorldbook('Book')).resolves.toBe(false);
        expect(unrelated).not.toHaveBeenCalled();
        expect(view.request).toHaveBeenCalledTimes(2);
        const late = fixture({ window: {} });
        late.window.TavernHelper = {};
        await expect(late.window.TavernHelper.getWorldbook('Book')).resolves.toHaveLength(1);
    });

    test.each([
        ['accessor', () => [{ get content() { throw new Error('getter executed'); } }]],
        ['toJSON', () => [{ extra: { toJSON() { throw new Error('toJSON executed'); } } }]],
        ['RegExp outside keywords', () => [{ extra: { invalid: /not-keyword/ } }]],
        ['keyword tag supplied as input', () => [{ strategy: { keys: [{ source: 'forged', flags: 'g' }] } }]],
        ['non-string keyword', () => [{ strategy: { keys: [1] } }]],
        ['nonfinite', () => [{ probability: Infinity }]],
        ['negative zero', () => [{ probability: -0 }]],
        ['invalid field', () => [{ content: 3 }]],
        ['invalid implicit flag', () => [{ matchPersonaDescription: 'false' }]],
        ['invalid nullable implicit flag', () => [{ caseSensitive: 'same_as_global' }]],
        ['invalid filter', () => [{ characterFilter: { names: [1] } }]],
        ['unknown source field', () => [{ unexpected: true }]],
        ['unknown strategy field', () => [{ strategy: { unexpected: true } }]],
        ['invalid strategy', () => [{ strategy: { type: 'other' } }]],
        ['null entry', () => [null]],
        ['not an array', () => ({})],
        ['holes', () => Array(1)],
        ['symbol', () => [{ [Symbol('hidden')]: 1 }]],
        ['cycle', () => { const extra = {}; extra.self = extra; return [{ extra }]; }],
        ['deep', () => { let extra = {}; for (let index = 0; index < 98; index++) extra = { extra }; return [{ extra }]; }],
        ['large', () => [{ content: 'x'.repeat(8 * 1024 * 1024) }]],
        ['too many entries', () => Array.from({ length: 20001 }, () => ({}))],
    ])('rejects %s input before any request and keeps the realm usable', async (_label, makeInput) => {
        const view = fixture();
        await expect(view.helper.replaceWorldbook('Book', makeInput())).rejects.toThrow();
        expect(view.request).not.toHaveBeenCalled();
        await expect(view.helper.createWorldbook('Book')).resolves.toBe(false);
    });

    test.each([
        ['replaceWorldbook', ['', []]], ['getWorldbook', [null]], ['deleteWorldbook', ['../Book']],
        ['getWorldbook', ['a'.repeat(241)]], ['deleteWorldbook', ['Book.']], ['getWorldbook', [' Book']],
        ['createLorebook', ['']], ['deleteLorebook', ['../Book']],
        ['createOrReplaceWorldbook', ['Book', [], { render: 'all' }]],
        ['replaceWorldbook', ['Book', [], { get render() { throw new Error('getter executed'); } }]],
        ['updateWorldbookWith', ['Book', {}]], ['deleteWorldbookEntries', ['Book', null]],
        ['createWorldbookEntries', ['Book', {}]],
    ])('rejects invalid %s arguments locally', async (method, args) => {
        const view = fixture();
        await expect(view.helper[method](...args)).rejects.toThrow();
        expect(view.request).not.toHaveBeenCalled();
    });

    test.each([undefined, null, {}, 'invalid'])('rejects invalid async updater result %p without mutation or replay', async result => {
        const view = fixture();
        const updater = jest.fn(async () => result);
        await expect(view.helper.updateWorldbookWith('Book', updater)).rejects.toThrow();
        expect(updater).toHaveBeenCalledTimes(1);
        expect(view.request.mock.calls.map(([operation]) => operation)).toEqual(['worldbooks.inspect']);
        await expect(view.helper.createWorldbook('Book')).resolves.toBe(false);
    });

    test.each(['disabled', 'dispose', 'pagehide', 'freeze'])('%s fences before inspecting caller data or dispatching', async state => {
        const view = fixture({ enabled: state !== 'disabled' });
        if (state === 'dispose') view.adapter.dispose();
        if (state === 'pagehide' || state === 'freeze') view.lifecycle(state);
        const getter = jest.fn();
        await expect(view.helper.replaceWorldbook('Book', [{ get content() { return getter(); } }])).rejects.toThrow(retirement);
        await expect(view.helper.createLorebook('Book')).rejects.toThrow(retirement);
        await expect(view.helper.deleteLorebook('Book')).rejects.toThrow(retirement);
        expect(getter).not.toHaveBeenCalled();
        expect(view.request).not.toHaveBeenCalled();
    });

    test.each(['dispose', 'pagehide', 'freeze'])('%s cancels an in-flight updater and its late output cannot dispatch', async lifecycle => {
        const gate = Promise.withResolvers();
        const started = Promise.withResolvers();
        const view = fixture();
        const pending = view.helper.updateWorldbookWith('Book', async () => { started.resolve(); return await gate.promise; });
        await started.promise;
        if (lifecycle === 'dispose') view.adapter.dispose(); else view.lifecycle(lifecycle);
        await expect(pending).rejects.toThrow(retirement);
        gate.resolve([{ content: 'too late' }]);
        await Promise.resolve();
        await Promise.resolve();
        expect(view.request.mock.calls.map(([operation]) => operation)).toEqual(['worldbooks.inspect']);
        await expect(view.helper.getWorldbook('Book')).rejects.toThrow(retirement);
    });

    test.each(['pagehide', 'freeze'])('%s cancels a lost native receipt and late success cannot revive or replay it', async lifecycle => {
        const gate = Promise.withResolvers();
        const dispatched = Promise.withResolvers();
        const view = fixture({ request: async (operation, args) => {
            if (operation === 'worldbooks.inspect') return { name: args.name, revision: 'r', entries: [] };
            dispatched.resolve();
            return await gate.promise;
        } });
        const continued = jest.fn();
        const pending = view.helper.replaceWorldbook('Book', []).then(continued);
        await dispatched.promise;
        view.lifecycle(lifecycle);
        await expect(pending).rejects.toThrow(retirement);
        gate.resolve({ fresh: true, requiresReview: true });
        await Promise.resolve();
        await expect(view.helper.deleteWorldbook('Book')).rejects.toThrow(retirement);
        expect(continued).not.toHaveBeenCalled();
        expect(view.request).toHaveBeenCalledTimes(2);
    });

    test('holds its lock through native mutate and refuses concurrent input without looking at its getters', async () => {
        const gate = Promise.withResolvers();
        const dispatched = Promise.withResolvers();
        const view = fixture({ request: async (operation, args) => {
            if (operation === 'worldbooks.inspect') return { name: args.name, revision: 'r', entries: [] };
            dispatched.resolve();
            return await gate.promise;
        } });
        const pending = view.helper.replaceWorldbook('Book', []);
        await dispatched.promise;
        const getter = jest.fn();
        await expect(view.helper.replaceWorldbook('Book', [{ get content() { return getter(); } }])).rejects.toThrow('already pending');
        expect(getter).not.toHaveBeenCalled();
        gate.resolve({ fresh: true, requiresReview: true });
        await expect(pending).rejects.toThrow(retirement);
        expect(view.request).toHaveBeenCalledTimes(2);
    });

    test.each([
        ['unknown', async () => undefined],
        ['nonfresh', async () => ({ fresh: false, requiresReview: true })],
        ['wrong value', async () => ({ fresh: true, requiresReview: false, value: 'false' })],
        ['extra keys', async () => ({ fresh: true, requiresReview: true, other: 1 })],
        ['impossible no-publication', async () => ({ fresh: true, requiresReview: false })],
        ['lost', async () => { throw new Error('Receipt lost; do not replay'); }],
        ['accessor', async () => ({ get fresh() { throw new Error('getter executed'); }, requiresReview: true })],
    ])('%s mutation receipt permanently fences without replay', async (_label, respond) => {
        const view = fixture({ request: async (operation, args) => operation === 'worldbooks.inspect' ? { name: args.name, revision: 'r', entries: [] } : await respond() });
        await expect(view.helper.replaceWorldbook('Book', [])).rejects.toThrow();
        await expect(view.helper.replaceWorldbook('Book', [])).rejects.toThrow(retirement);
        expect(view.request.mock.calls.map(([operation]) => operation)).toEqual(['worldbooks.inspect', 'worldbooks.mutate']);
    });

    test.each([
        { name: 'Book', revision: null, entries: [wireEntry()] },
        { name: 'Other', revision: 'r', entries: [] },
        { name: 'Book', revision: 'r', entries: [{}] },
        { name: 'Book', revision: 'r', entries: [{ ...wireEntry(), strategy: { ...wireEntry().strategy, keys: [{ source: '[', flags: 'g' }] } }] },
        { name: 'Book', revision: 'r', entries: [{ ...wireEntry(), strategy: { ...wireEntry().strategy, keys: [{ source: 'x', flags: 'g', extra: true }] } }] },
    ])('rejects malformed inspect data and fences instead of treating it as missing', async response => {
        const view = fixture({ request: async () => response });
        await expect(view.helper.getWorldbook('Book')).rejects.toThrow();
        await expect(view.helper.createWorldbook('Book')).rejects.toThrow(retirement);
        expect(view.request).toHaveBeenCalledTimes(1);
    });
});

describe('serialized legacy Lorebook entry facade', () => {
    test('keeps authoritative UID/storage order, raw keyword strings and detached aliases, restoring sparse fields after HTTP JSON', async () => {
        const sparse = { uid: undefined, display_index: undefined, comment: undefined, keys: undefined, filters: undefined, content: 'Stored text', enabled: true };
        const source = [legacyEntry(2), legacyEntry(9), sparse];
        const view = fixture({ legacyEntries: JSON.parse(JSON.stringify(source)) });
        const entries = await view.helper.getLorebookEntries('Book');
        expect(view.request).toHaveBeenCalledWith('worldbooks.inspect', { name: 'Book', format: 'legacy' });
        expect(entries.map(entry => entry.uid)).toEqual([2, 9, undefined]);
        expect(entries[0].key).toBe(entries[0].keys);
        expect(entries[0].filter).toBe(entries[0].filters);
        expect(entries[0].keys[0]).toBe('/literal/g');
        for (const key of Object.keys(legacyEntry())) {
            expect(Object.hasOwn(entries[2], key)).toBe(true);
            if (!Object.hasOwn(sparse, key) || sparse[key] === undefined) expect(entries[2][key]).toBeUndefined();
        }
        expect(Object.keys(entries[2]).sort()).toEqual(Object.keys(legacyEntry()).sort());
        expect(Object.hasOwn(entries[2], 'extra')).toBe(false);
        entries[0].key.push('local');
        entries[0].filter.push('local secondary');
        expect(source[0].keys).toEqual(['/literal/g', 'shared']);
        expect((await view.helper.getLorebookEntries('Book'))[0].keys).toEqual(['/literal/g', 'shared']);
        expect(view.legacy).not.toHaveBeenCalled();
    });

    test('filters by array subsets, substring with numeric coercion and strict scalar equality', async () => {
        const view = fixture({ legacyEntries: [legacyEntry(1, 'First'), { ...legacyEntry(2, 'Second'), comment: 'Other', enabled: false, keys: ['shared'], key: ['shared'] }] });
        expect((await view.helper.getLorebookEntries('Book', { filter: { keys: ['/literal/g'], comment: 42, enabled: true } })).map(entry => entry.uid)).toEqual([1]);
        expect((await view.helper.getLorebookEntries('Book', { filter: { key: ['shared'], filter: ['secondary'] } })).map(entry => entry.uid)).toEqual([1, 2]);
        expect(await view.helper.getLorebookEntries('Book', { filter: { enabled: 'true' } })).toEqual([]);
        expect((await view.helper.getLorebookEntries('Book', { filter: { keys: [] } })).map(entry => entry.uid)).toEqual([1, 2]);
        expect((await view.helper.getLorebookEntries('Book', { filter: 'none' })).map(entry => entry.uid)).toEqual([1, 2]);
        expect((await view.helper.getLorebookEntries('Book', { filter: undefined })).map(entry => entry.uid)).toEqual([1, 2]);
        await expect(view.helper.getLorebookEntries('Book', { filter: { keys: 'shared' } })).rejects.toThrow();
        await expect(view.helper.getLorebookEntries('Book', { filter: null })).rejects.toThrow();
        await expect(view.helper.getLorebookEntries('Book')).resolves.toHaveLength(2);
    });

    test.each([
        ['replaceLorebookEntries', () => [{ uid: 7, content: 'new' }]],
        ['updateLorebookEntriesWith', () => entries => entries],
        ['setLorebookEntries', () => [{ uid: 1, content: 'new' }]],
        ['createLorebookEntries', () => [{ uid: 999, content: 'new' }]],
        ['deleteLorebookEntries', () => [999]],
        ['createLorebookEntry', () => ({ uid: 999, content: 'new' })],
        ['deleteLorebookEntry', () => 999],
    ])('%s replaces with the inspected revision and retires before any composite result or replay', async (method, input) => {
        const view = fixture();
        const continued = jest.fn();
        await expect(view.helper[method]('Book', input()).then(continued)).rejects.toThrow(retirement);
        expect(continued).not.toHaveBeenCalled();
        expect(mutationArgs(view)).toMatchObject({ method: 'replace-legacy', name: 'Book', expectedRevision: 'revision-before', entries: expect.any(Array) });
        if (method.startsWith('delete')) expect(mutationArgs(view).entries.map(entry => entry.uid)).toEqual([1]);
        for (const name of legacyEntryNames) await expect(view.helper[name]('Book', [])).rejects.toThrow(retirement);
        expect(view.request.mock.calls.map(([operation]) => operation)).toEqual(['worldbooks.inspect', 'worldbooks.mutate']);
        expect(view.legacy).not.toHaveBeenCalled();
    });

    test('replacement sends partials unchanged for native conversion, retaining unknown JSON and deprecated fields', async () => {
        const entries = vm.runInNewContext(`[{ uid: 7, display_index: 80, keys: ['/raw/g'], filters: ['secondary'], key: ['ignored'], filter: ['ignored'], sticky: -3, ignored: { retained: true } }]`);
        const view = fixture();
        await expect(view.helper.replaceLorebookEntries('Book', entries)).rejects.toThrow(retirement);
        expect(mutationArgs(view).entries).toEqual(entries);
        expect(entries[0].uid).toBe(7);
    });

    test('set merges arrays by index and preserves aliases, source scalars, null clears and unknown-entry omission', async () => {
        const patches = vm.runInNewContext(`[{ uid: 1, keys: ['replacement'], filters: ['changed'], sticky: null, content: 'changed' }, { uid: 999, content: 'not inserted' }]`);
        const view = fixture();
        await expect(view.helper.setLorebookEntries('Book', patches)).rejects.toThrow(retirement);
        expect(mutationArgs(view).entries).toEqual([expect.objectContaining({ uid: 1, keys: ['replacement', 'shared'], key: ['replacement', 'shared'], filters: ['changed', 'tail'], filter: ['changed', 'tail'], sticky: null, content: 'changed' })]);
        expect(patches[0].keys).toEqual(['replacement']);
    });

    test('deprecated key and filter merge into shared arrays, but updater reassignment is not canonicalized before writing', async () => {
        const set = fixture();
        await expect(set.helper.setLorebookEntries('Book', [{ uid: 1, key: ['alias index'], filter: ['alias secondary'] }])).rejects.toThrow(retirement);
        expect(mutationArgs(set).entries[0]).toMatchObject({ keys: ['alias index', 'shared'], filters: ['alias secondary', 'tail'] });
        const update = fixture();
        await expect(update.helper.updateLorebookEntriesWith('Book', entries => {
            entries[0].key.push('shared mutation'); entries[0].filter.push('secondary mutation');
            entries[0].key = ['ignored reassignment']; entries[0].filter = ['ignored reassignment'];
            return entries;
        })).rejects.toThrow(retirement);
        expect(mutationArgs(update).entries[0]).toMatchObject({ key: ['ignored reassignment'], keys: ['/literal/g', 'shared', 'shared mutation'], filter: ['ignored reassignment'], filters: ['secondary', 'tail', 'secondary mutation'] });
    });

    test.each(['createLorebookEntries', 'createLorebookEntry'])('%s chooses lowest-free UIDs and mutates the caller uid even when supplied', async method => {
        const values = vm.runInNewContext(`[{ uid: 'ignored', content: 'first', display_index: 80 }, { uid: 999999, content: 'second' }]`);
        const view = fixture({ legacyEntries: [legacyEntry(0), legacyEntry(2), legacyEntry(9)] });
        await expect(view.helper[method]('Book', method === 'createLorebookEntry' ? values[0] : values)).rejects.toThrow(retirement);
        expect(values[0].uid).toBe(1);
        if (method === 'createLorebookEntries') expect(values[1].uid).toBe(3);
        expect(mutationArgs(view).entries.map(entry => entry.uid)).toEqual(method === 'createLorebookEntry' ? [0, 2, 9, 1] : [0, 2, 9, 1, 3]);
        expect(mutationArgs(view).entries[3]).toMatchObject({ uid: 1, display_index: 80, content: 'first' });
    });

    test('deletion uses exact IDs and survivor order, including deprecated single deletion', async () => {
        const many = fixture({ legacyEntries: [legacyEntry(2), legacyEntry(9), legacyEntry(12)] });
        await expect(many.helper.deleteLorebookEntries('Book', [9, 999])).rejects.toThrow(retirement);
        expect(mutationArgs(many).entries.map(entry => entry.uid)).toEqual([2, 12]);
        const single = fixture({ legacyEntries: [legacyEntry(2), legacyEntry(9)] });
        await expect(single.helper.deleteLorebookEntry('Book', 2)).rejects.toThrow(retirement);
        expect(mutationArgs(single).entries.map(entry => entry.uid)).toEqual([9]);
    });

    test.each(['replaceLorebookEntries', 'setLorebookEntries', 'createLorebookEntries', 'deleteLorebookEntries'])('%s publishes and retires even with empty input', async method => {
        const view = fixture({ legacyEntries: [] });
        await expect(view.helper[method]('Book', [])).rejects.toThrow(retirement);
        expect(mutationArgs(view)).toEqual({ method: 'replace-legacy', name: 'Book', expectedRevision: 'revision-before', entries: [] });
    });

    test.each(['async', 'callable thenable'])('yields before a single %s updater, retains its revision and detaches its late output', async kind => {
        const gate = Promise.withResolvers(), started = Promise.withResolvers();
        const original = legacyEntry();
        const view = fixture({ legacyEntries: [original] });
        const output = [{ uid: 7, content: 'detached' }];
        let phase = 'before';
        const updater = jest.fn(entries => {
            expect(phase).toBe('after');
            expect(entries[0].key).toBe(entries[0].keys);
            expect(entries[0].keys[0]).toBe('/literal/g');
            started.resolve();
            return kind === 'async' ? gate.promise : Object.assign(() => {}, { then: resolve => gate.promise.then(resolve) });
        });
        const pending = view.helper.updateLorebookEntriesWith('Book', updater);
        phase = 'after';
        await started.promise;
        original.content = 'not the snapshot';
        await expect(view.helper.replaceWorldbook('Book', [])).rejects.toThrow('already pending');
        gate.resolve(output);
        await expect(pending).rejects.toThrow(retirement);
        expect(updater).toHaveBeenCalledTimes(1);
        expect(mutationArgs(view)).toEqual({ method: 'replace-legacy', name: 'Book', expectedRevision: 'revision-before', entries: [{ uid: 7, content: 'detached' }] });
        output[0].content = 'changed after dispatch';
        expect(mutationArgs(view).entries[0].content).toBe('detached');
    });

    test.each([
        ['replaceLorebookEntries', undefined], ['replaceLorebookEntries', {}], ['replaceLorebookEntries', [null]],
        ['replaceLorebookEntries', [{ keys: [/no-regex/g] }]], ['replaceLorebookEntries', [{ keys: [{ source: 'no-tags', flags: '' }] }]],
        ['replaceLorebookEntries', [{ content: 3 }]], ['replaceLorebookEntries', [{ probability: Infinity }]],
        ['replaceLorebookEntries', [{ content: 'x'.repeat(8 * 1024 * 1024) }]], ['replaceLorebookEntries', Array.from({ length: 20001 }, () => ({}))],
        ['replaceLorebookEntries', [{ get content() { throw new Error('getter executed'); } }]],
        ['setLorebookEntries', [{}]], ['createLorebookEntries', [null]], ['createLorebookEntry', undefined],
        ['deleteLorebookEntries', ['1']], ['deleteLorebookEntries', undefined], ['deleteLorebookEntry', '1'],
        ['updateLorebookEntriesWith', undefined],
    ])('rejects invalid %s input locally without poisoning the realm', async (method, input) => {
        const view = fixture();
        await expect(view.helper[method]('Book', input)).rejects.toThrow();
        expect(view.request).not.toHaveBeenCalled();
        await expect(view.helper.getLorebookEntries('Book')).resolves.toHaveLength(1);
    });

    test.each([undefined, null, {}, 'invalid', [{ keys: [/no-regex/] }]])('rejects invalid awaited updater output %p without publication or replay', async output => {
        const view = fixture();
        const updater = jest.fn(async () => output);
        await expect(view.helper.updateLorebookEntriesWith('Book', updater)).rejects.toThrow();
        expect(updater).toHaveBeenCalledTimes(1);
        expect(view.request.mock.calls.map(([operation]) => operation)).toEqual(['worldbooks.inspect']);
        await expect(view.helper.getLorebookEntries('Book')).resolves.toHaveLength(1);
    });

    test.each(legacyEntryNames)('missing book rejects %s without publication or a caller uid side effect', async method => {
        const view = fixture({ exists: false });
        const value = { uid: 99, content: 'unused' }, callback = jest.fn(entries => entries);
        const input = method === 'getLorebookEntries' ? undefined : method === 'updateLorebookEntriesWith' ? callback
            : method === 'createLorebookEntry' ? value : method === 'deleteLorebookEntry' ? 1 : method === 'deleteLorebookEntries' ? [1] : [value];
        await expect(view.helper[method]('Book', input)).rejects.toThrow('未能找到世界书');
        expect(callback).not.toHaveBeenCalled();
        expect(value.uid).toBe(99);
        expect(view.request.mock.calls.map(([operation]) => operation)).toEqual(['worldbooks.inspect']);
        await expect(view.helper.createLorebook('Book')).rejects.toThrow(retirement);
    });

    test.each(['disabled', 'dispose', 'pagehide', 'freeze'])('%s fences all legacy helpers before input reflection', async state => {
        const view = fixture({ enabled: state !== 'disabled' });
        if (state === 'dispose') view.adapter.dispose();
        else if (state !== 'disabled') view.lifecycle(state);
        const getter = jest.fn();
        for (const name of legacyEntryNames) await expect(view.helper[name]('Book', [{ get content() { return getter(); } }])).rejects.toThrow(retirement);
        expect(getter).not.toHaveBeenCalled();
        expect(view.request).not.toHaveBeenCalled();
    });

    test.each(['dispose', 'pagehide', 'freeze'])('%s cancels pending callbacks and ignores late output without reflection', async lifecycle => {
        const gate = Promise.withResolvers(), started = Promise.withResolvers();
        const view = fixture();
        const updater = jest.fn(() => { started.resolve(); return gate.promise; });
        const pending = view.helper.updateLorebookEntriesWith('Book', updater);
        await started.promise;
        if (lifecycle === 'dispose') view.adapter.dispose(); else view.lifecycle(lifecycle);
        await expect(pending).rejects.toThrow(retirement);
        const reflect = jest.fn();
        gate.resolve(new Proxy([], { getPrototypeOf: reflect }));
        await Promise.resolve(); await Promise.resolve();
        expect(reflect).not.toHaveBeenCalled();
        expect(updater).toHaveBeenCalledTimes(1);
        expect(view.request.mock.calls.map(([operation]) => operation)).toEqual(['worldbooks.inspect']);
    });

    test('checks activity after callback invocation before observing a thenable', async () => {
        const view = fixture();
        const then = jest.fn();
        const updater = jest.fn(() => {
            view.adapter.dispose();
            return Object.defineProperty({}, 'then', { get: then });
        });
        await expect(view.helper.updateLorebookEntriesWith('Book', updater)).rejects.toThrow(retirement);
        expect(updater).toHaveBeenCalledTimes(1);
        expect(then).not.toHaveBeenCalled();
        expect(view.request).toHaveBeenCalledTimes(1);
    });

    test('checks activity after caller uid assignment and never publishes from a disposed proxy trap', async () => {
        const view = fixture();
        const assign = jest.fn((target, key, value) => { view.adapter.dispose(); return Reflect.set(target, key, value); });
        const value = new Proxy({ content: 'new' }, { set: assign });
        await expect(view.helper.createLorebookEntry('Book', value)).rejects.toThrow(retirement);
        expect(assign).toHaveBeenCalledTimes(1);
        expect(view.request.mock.calls.map(([operation]) => operation)).toEqual(['worldbooks.inspect']);
    });

    test('shares the modern and binding lock through native publication, cancels a lost receipt and fences late helper copies', async () => {
        const gate = Promise.withResolvers(), dispatched = Promise.withResolvers();
        const view = fixture({ request: async (operation, args) => {
            if (operation === 'worldbooks.inspect') return { name: args.name, revision: 'r', entries: [] };
            dispatched.resolve(); return await gate.promise;
        } });
        const copied = view.helper.createLorebookEntries;
        const pending = view.helper.replaceLorebookEntries('Book', []);
        await dispatched.promise;
        const reflect = jest.fn();
        await expect(view.helper.replaceWorldbook('Book', [{ get content() { return reflect(); } }])).rejects.toThrow('already pending');
        await expect(view.helper.setChatLorebook('Book')).rejects.toThrow('already pending');
        view.window.TavernHelper = Object.fromEntries(legacyEntryNames.map(name => [name, view.legacy]));
        await expect(view.window.TavernHelper.createLorebookEntry('Book', {})).rejects.toThrow('already pending');
        view.lifecycle('pagehide');
        await expect(pending).rejects.toThrow(retirement);
        gate.resolve({ fresh: true, requiresReview: true });
        await Promise.resolve(); await Promise.resolve();
        await expect(copied('Book', [])).rejects.toThrow(retirement);
        await expect(view.window.TavernHelper.getLorebookEntries('Book')).rejects.toThrow(retirement);
        expect(reflect).not.toHaveBeenCalled();
        expect(view.legacy).not.toHaveBeenCalled();
        expect(view.request).toHaveBeenCalledTimes(2);
    });

    test.each([
        ['false publication', async () => ({ fresh: true, requiresReview: false })],
        ['boolean result', async () => ({ fresh: true, requiresReview: true, value: true })],
        ['lost receipt', async () => { throw new Error('Receipt lost; do not replay'); }],
    ])('%s permanently retires legacy writers without replay', async (_label, response) => {
        const view = fixture({ request: async (operation, args) => operation === 'worldbooks.inspect' ? { name: args.name, revision: 'r', entries: [] } : await response() });
        await expect(view.helper.replaceLorebookEntries('Book', [])).rejects.toThrow();
        await expect(view.helper.replaceLorebookEntries('Book', [])).rejects.toThrow(retirement);
        expect(view.request).toHaveBeenCalledTimes(2);
    });

    test.each([
        async () => { throw new Error('Read lost'); },
        async () => ({ name: 'Other', revision: 'r', entries: [] }),
        async () => ({ name: 'Book', revision: 'r', entries: [{ keys: [{ source: 'not-legacy', flags: '' }] }] }),
    ])('transport or malformed legacy reads poison the realm', async response => {
        const view = fixture({ request: response });
        await expect(view.helper.getLorebookEntries('Book')).rejects.toThrow();
        await expect(view.helper.replaceLorebookEntries('Book', [])).rejects.toThrow(retirement);
        expect(view.request).toHaveBeenCalledTimes(1);
    });

    test('repeated caller objects retain the source final uid assignment at every occurrence', async () => {
        const value = { content: 'shared caller object' };
        const view = fixture({ legacyEntries: [] });
        await expect(view.helper.createLorebookEntries('Book', [value, value])).rejects.toThrow(retirement);
        expect(value.uid).toBe(1);
        expect(mutationArgs(view).entries).toEqual([{ uid: 1, content: 'shared caller object' }, { uid: 1, content: 'shared caller object' }]);
    });

    test('disposal during inspect prevents updater invocation, and cancellation does not depend on transport completion', async () => {
        const gate = Promise.withResolvers(), inspecting = Promise.withResolvers();
        const view = fixture({ request: async () => { inspecting.resolve(); return await gate.promise; } });
        const updater = jest.fn(entries => entries);
        const pending = view.helper.updateLorebookEntriesWith('Book', updater);
        await inspecting.promise;
        view.adapter.dispose();
        await expect(pending).rejects.toThrow(retirement);
        gate.resolve({ name: 'Book', revision: 'r', entries: [legacyEntry()] });
        await Promise.resolve(); await Promise.resolve();
        expect(updater).not.toHaveBeenCalled();
        expect(view.request).toHaveBeenCalledTimes(1);
    });

    test('callback failures and immutable create uid failures stay local without publication', async () => {
        const view = fixture();
        const callback = jest.fn(() => { throw new Error('Local updater failure'); });
        await expect(view.helper.updateLorebookEntriesWith('Book', callback)).rejects.toThrow('Local updater failure');
        const value = Object.freeze({ uid: 99, content: 'immutable' });
        await expect(view.helper.createLorebookEntry('Book', value)).rejects.toThrow('uid must be writable');
        expect(callback).toHaveBeenCalledTimes(1);
        expect(value.uid).toBe(99);
        expect(view.request.mock.calls.every(([operation]) => operation === 'worldbooks.inspect')).toBe(true);
        await expect(view.helper.getLorebookEntries('Book')).resolves.toHaveLength(1);
    });

    test('input reflection that disposes the realm cannot reach inspect or caller uid mutation', async () => {
        const view = fixture();
        const value = { content: 'not dispatched' };
        const input = new Proxy([value], { ownKeys: target => { view.adapter.dispose(); return Reflect.ownKeys(target); } });
        await expect(view.helper.createLorebookEntries('Book', input)).rejects.toThrow(retirement);
        expect(value).not.toHaveProperty('uid');
        expect(view.request).not.toHaveBeenCalled();
    });
});

describe('serialized Lorebook settings facade', () => {
    test('requires initialization and returns synchronous detached source settings including stored budget metadata', async () => {
        const native = sourceSettings();
        const view = fixture({ request: async () => ({ revision: 'initial', value: native }) });
        expect(() => view.helper.getLorebookSettings()).toThrow('not been initialized');
        await expect(view.helper.setLorebookSettings({})).rejects.toThrow('not been initialized');
        expect(view.request).not.toHaveBeenCalled();
        await view.adapter.initialize();
        expect(view.request).toHaveBeenCalledWith('worldbooks.settings.inspect', {});
        native.selected_global_lorebooks.push('Native change');
        native.budget_cap = 0;
        const first = view.helper.getLorebookSettings();
        expect(first).not.toBeInstanceOf(Promise);
        expect(first).toEqual(sourceSettings());
        first.selected_global_lorebooks.push('Guest change');
        first.context_percentage = 1;
        expect(view.helper.getLorebookSettings()).toEqual(sourceSettings());
        await view.adapter.initialize();
        expect(view.request).toHaveBeenCalledTimes(1);
    });

    test.each(['disabled', 'dispose', 'pagehide', 'freeze'])('%s blocks settings initialization, getter and setter without caller reflection', async state => {
        const view = fixture({ enabled: state !== 'disabled' });
        if (state === 'dispose') view.adapter.dispose();
        if (state === 'pagehide' || state === 'freeze') view.lifecycle(state);
        const reflect = jest.fn();
        const patch = new Proxy({}, { ownKeys: reflect });
        expect(() => view.helper.getLorebookSettings()).toThrow(retirement);
        await expect(view.adapter.initialize()).rejects.toThrow(retirement);
        await expect(view.helper.setLorebookSettings(patch)).rejects.toThrow(retirement);
        expect(reflect).not.toHaveBeenCalled();
        expect(view.request).not.toHaveBeenCalled();
    });

    test('inspects a fresh revision for a no-op, resolves void and refreshes the usable snapshot', async () => {
        let reads = 0;
        const view = fixture({ request: async operation => operation === 'worldbooks.settings.inspect'
            ? { revision: `r${++reads}`, value: { ...sourceSettings(), scan_depth: reads } }
            : { fresh: true, requiresReview: false } });
        await view.adapter.initialize();
        const setter = view.helper.setLorebookSettings({ scan_depth: 2 });
        expect(setter).toBeInstanceOf(Promise);
        await expect(setter).resolves.toBeUndefined();
        expect(view.request.mock.calls).toEqual([
            ['worldbooks.settings.inspect', {}], ['worldbooks.settings.inspect', {}],
            ['worldbooks.settings.mutate', { expectedRevision: 'r2', patch: { scan_depth: 2 } }],
        ]);
        expect(view.helper.getLorebookSettings().scan_depth).toBe(2);
    });

    test('preserves known source fields and bounded unknown data, drops undefined leaves, and leaves budget writeability to native', async () => {
        const view = fixture();
        await view.adapter.initialize();
        const patch = { ...sourceSettings(), context_percentage: 52, budget_cap: 8192, overflow_alert: false,
            selected_global_lorebooks: ['Other'], scan_depth: undefined, ignored: { keep: [null, 1, true], drop: undefined }, omitted: undefined };
        await expect(view.helper.setLorebookSettings(patch)).resolves.toBeUndefined();
        const sent = view.request.mock.calls.find(([operation]) => operation === 'worldbooks.settings.mutate')[1];
        expect(sent.patch).toEqual({ ...sourceSettings(), context_percentage: 52, budget_cap: 8192, overflow_alert: false,
            selected_global_lorebooks: ['Other'], ignored: { keep: [null, 1, true] }, scan_depth: undefined });
        expect(Object.hasOwn(sent.patch, 'scan_depth')).toBe(false);
        expect(Object.hasOwn(sent.patch, 'omitted')).toBe(false);
        expect(Object.hasOwn(sent.patch.ignored, 'drop')).toBe(false);
        patch.selected_global_lorebooks.push('Too late');
        expect(sent.patch.selected_global_lorebooks).toEqual(['Other']);
    });

    test.each([
        ['numeric string', () => ({ scan_depth: '2' })], ['budget type', () => ({ budget_cap: null })],
        ['context type', () => ({ context_percentage: true })], ['boolean string', () => ({ recursive: 'false' })],
        ['overflow type', () => ({ overflow_alert: 1 })], ['enum', () => ({ insertion_strategy: 'other' })],
        ['selections', () => ({ selected_global_lorebooks: 'Book' })], ['selection element', () => ({ selected_global_lorebooks: [1] })],
        ['duplicate selection', () => ({ selected_global_lorebooks: ['Book', 'Book'] })],
        ['unsafe selection', () => ({ selected_global_lorebooks: ['../Book'] })],
        ['accessor', () => ({ get scan_depth() { throw new Error('Getter must not execute'); } })],
        ['unknown nonfinite', () => ({ ignored: Infinity })], ['negative zero', () => ({ scan_depth: -0 })],
        ['array undefined', () => ({ ignored: [undefined] })], ['symbol', () => ({ [Symbol('hidden')]: true })],
        ['cycle', () => { const value = {}; value.self = value; return value; }],
        ['deep', () => { let value = {}; for (let index = 0; index < 98; index++) value = { value }; return value; }],
        ['oversized', () => ({ ignored: 'x'.repeat(8 * 1024 * 1024) })],
        ['null', () => null], ['array patch', () => []],
    ])('rejects %s locally without poisoning the initialized snapshot', async (_label, input) => {
        const view = fixture();
        await view.adapter.initialize();
        view.request.mockClear();
        await expect(view.helper.setLorebookSettings(input())).rejects.toThrow();
        expect(view.request).not.toHaveBeenCalled();
        expect(view.helper.getLorebookSettings()).toEqual(sourceSettings());
    });

    test('publication retires before source continuation and late source helper replacement cannot bypass it', async () => {
        const view = fixture({ request: async operation => operation === 'worldbooks.settings.inspect'
            ? { revision: 'r', value: sourceSettings() } : { fresh: true, requiresReview: true } });
        await view.adapter.initialize();
        const read = view.helper.getLorebookSettings, write = view.helper.setLorebookSettings;
        view.window.TavernHelper = Object.fromEntries(settingsNames.map(name => [name, view.legacy]));
        expect(view.window.TavernHelper.getLorebookSettings()).toEqual(sourceSettings());
        const continued = jest.fn();
        await expect(view.window.TavernHelper.setLorebookSettings({ selected_global_lorebooks: ['Book'] }).then(continued)).rejects.toThrow(retirement);
        expect(continued).not.toHaveBeenCalled();
        expect(() => read()).toThrow(retirement);
        await expect(write({})).rejects.toThrow(retirement);
        expect(view.legacy).not.toHaveBeenCalled();
        expect(view.request).toHaveBeenCalledTimes(3);
    });

    test('shares the native publication lock with modern, legacy, binding and replaced-helper writers', async () => {
        const gate = Promise.withResolvers(), dispatched = Promise.withResolvers();
        const view = fixture({ request: async (operation, args) => {
            if (operation === 'worldbooks.settings.inspect') return { revision: 'r', value: sourceSettings() };
            if (operation === 'worldbooks.settings.mutate') { dispatched.resolve(); return await gate.promise; }
            if (operation === 'worldbooks.inspect') return { name: args.name, revision: 'r', entries: [] };
            return { fresh: true, requiresReview: false, value: false };
        } });
        await view.adapter.initialize();
        const pending = view.helper.setLorebookSettings({ scan_depth: 2 });
        await dispatched.promise;
        const reflect = jest.fn();
        await expect(view.helper.setLorebookSettings(new Proxy({}, { ownKeys: reflect }))).rejects.toThrow('already pending');
        await expect(view.helper.replaceWorldbook('Book', [])).rejects.toThrow('already pending');
        await expect(view.helper.replaceLorebookEntries('Book', [])).rejects.toThrow('already pending');
        await expect(view.helper.setChatLorebook('Book')).rejects.toThrow('already pending');
        view.window.TavernHelper = { setLorebookSettings: view.legacy };
        await expect(view.window.TavernHelper.setLorebookSettings({})).rejects.toThrow('already pending');
        expect(reflect).not.toHaveBeenCalled();
        gate.resolve({ fresh: true, requiresReview: false });
        await expect(pending).resolves.toBeUndefined();
        await expect(view.window.TavernHelper.createWorldbook('Book')).resolves.toBe(false);
    });

    test.each(['updateWorldbookWith', 'updateLorebookEntriesWith'])('settings cannot interleave with cancelled %s callbacks', async method => {
        const view = fixture();
        await view.adapter.initialize();
        const gate = Promise.withResolvers(), started = Promise.withResolvers();
        const pending = view.helper[method]('Book', async entries => { started.resolve(); await gate.promise; return entries; });
        await started.promise;
        await expect(view.helper.setLorebookSettings({})).rejects.toThrow('already pending');
        view.adapter.dispose();
        await expect(pending).rejects.toThrow(retirement);
        gate.resolve();
        await Promise.resolve(); await Promise.resolve();
        expect(view.request.mock.calls.map(([operation]) => operation)).toEqual(['worldbooks.settings.inspect', 'worldbooks.inspect']);
        expect(() => view.helper.getLorebookSettings()).toThrow(retirement);
    });

    test.each(['dispose', 'pagehide', 'freeze'])('%s promptly cancels initialization without accepting late data', async lifecycle => {
        const gate = Promise.withResolvers(), started = Promise.withResolvers();
        const view = fixture({ request: async () => { started.resolve(); return await gate.promise; } });
        const pending = view.adapter.initialize();
        await started.promise;
        if (lifecycle === 'dispose') view.adapter.dispose(); else view.lifecycle(lifecycle);
        await expect(pending).rejects.toThrow(retirement);
        gate.resolve({ revision: 'late', value: sourceSettings() });
        await Promise.resolve(); await Promise.resolve();
        expect(() => view.helper.getLorebookSettings()).toThrow(retirement);
        await expect(view.adapter.initialize()).rejects.toThrow(retirement);
        expect(view.request).toHaveBeenCalledTimes(1);
    });

    test.each(['inspect', 'mutate'])('cancels a pending setter %s without late publication or continuation', async phase => {
        const gate = Promise.withResolvers(), started = Promise.withResolvers();
        let initializing = true;
        const view = fixture({ request: async operation => {
            if (!initializing && operation === `worldbooks.settings.${phase}`) { started.resolve(); return await gate.promise; }
            return { revision: 'r', value: sourceSettings() };
        } });
        await view.adapter.initialize();
        initializing = false;
        const continued = jest.fn();
        const pending = view.helper.setLorebookSettings({}).then(continued);
        await started.promise;
        view.lifecycle('pagehide');
        await expect(pending).rejects.toThrow(retirement);
        gate.resolve(phase === 'inspect' ? { revision: 'late', value: sourceSettings() } : { fresh: true, requiresReview: false });
        await Promise.resolve(); await Promise.resolve();
        expect(continued).not.toHaveBeenCalled();
        expect(view.request).toHaveBeenCalledTimes(phase === 'inspect' ? 2 : 3);
        expect(() => view.helper.getLorebookSettings()).toThrow(retirement);
    });

    test('cancellation during patch reflection prevents fresh inspection and getters never execute', async () => {
        const view = fixture();
        await view.adapter.initialize();
        const patch = new Proxy({ scan_depth: 2 }, { ownKeys: target => { view.adapter.dispose(); return Reflect.ownKeys(target); } });
        await expect(view.helper.setLorebookSettings(patch)).rejects.toThrow(retirement);
        expect(view.request).toHaveBeenCalledTimes(1);
        expect(() => view.helper.getLorebookSettings()).toThrow(retirement);
    });

    test.each([
        ['missing', async () => undefined], ['duplicate', async () => ({ fresh: false, requiresReview: true })],
        ['missing review', async () => ({ fresh: true })], ['wrong review', async () => ({ fresh: true, requiresReview: 0 })],
        ['unexpected value', async () => ({ fresh: true, requiresReview: false, value: undefined })],
        ['unknown field', async () => ({ fresh: true, requiresReview: false, other: true })],
        ['accessor', async () => ({ get fresh() { throw new Error('Getter must not execute'); }, requiresReview: false })],
        ['lost', async () => { throw new Error('Lost receipt; do not replay'); }],
    ])('%s receipt permanently fences settings without replay', async (_label, receipt) => {
        const view = fixture({ request: async operation => operation === 'worldbooks.settings.inspect'
            ? { revision: 'r', value: sourceSettings() } : await receipt() });
        await view.adapter.initialize();
        await expect(view.helper.setLorebookSettings({})).rejects.toThrow();
        await expect(view.helper.setLorebookSettings({})).rejects.toThrow(retirement);
        expect(() => view.helper.getLorebookSettings()).toThrow(retirement);
        expect(view.request).toHaveBeenCalledTimes(3);
    });

    test('initialization holds the shared lock until an approved snapshot is available', async () => {
        const gate = Promise.withResolvers(), started = Promise.withResolvers();
        const view = fixture({ request: async () => { started.resolve(); return await gate.promise; } });
        const pending = view.adapter.initialize();
        await started.promise;
        expect(() => view.helper.getLorebookSettings()).toThrow('not been initialized');
        await expect(view.adapter.initialize()).rejects.toThrow('already pending');
        await expect(view.helper.setLorebookSettings({})).rejects.toThrow('already pending');
        await expect(view.helper.replaceWorldbook('Book', [])).rejects.toThrow('already pending');
        await expect(view.helper.replaceLorebookEntries('Book', [])).rejects.toThrow('already pending');
        await expect(view.helper.setChatLorebook('Book')).rejects.toThrow('already pending');
        gate.resolve({ revision: 'initial', value: sourceSettings() });
        await pending;
        expect(view.helper.getLorebookSettings()).toEqual(sourceSettings());
        expect(view.request).toHaveBeenCalledTimes(1);
    });

    test.each(['getPrototypeOf', 'ownKeys', 'getOwnPropertyDescriptor'])('fences patch %s reflection before any fresh request', async trap => {
        const view = fixture();
        await view.adapter.initialize();
        const patch = new Proxy({ scan_depth: 2 }, { [trap]: (...args) => { view.adapter.dispose(); return Reflect[trap](...args); } });
        await expect(view.helper.setLorebookSettings(patch)).rejects.toThrow(retirement);
        expect(view.request).toHaveBeenCalledTimes(1);
    });

    test.each(['initialize', 'inspect', 'mutate'])('fences %s response reflection before caching or continuing', async phase => {
        let view;
        let initializing = true;
        const response = new Proxy(phase === 'mutate' ? { fresh: true, requiresReview: false } : { revision: 'r', value: sourceSettings() }, {
            ownKeys: target => { view.adapter.dispose(); return Reflect.ownKeys(target); },
        });
        view = fixture({ request: async operation => {
            if (phase === 'initialize' || !initializing && operation === `worldbooks.settings.${phase}`) return response;
            return { revision: 'r', value: sourceSettings() };
        } });
        if (phase === 'initialize') await expect(view.adapter.initialize()).rejects.toThrow(retirement);
        else {
            await view.adapter.initialize();
            initializing = false;
            await expect(view.helper.setLorebookSettings({})).rejects.toThrow(retirement);
        }
        expect(() => view.helper.getLorebookSettings()).toThrow(retirement);
        expect(view.request).toHaveBeenCalledTimes(phase === 'initialize' ? 1 : phase === 'inspect' ? 2 : 3);
    });

    test.each(['initialize', 'inspect', 'mutate'])('checks activity after dispatching %s before observing its thenable', async phase => {
        let view;
        let initializing = true;
        const then = jest.fn();
        view = fixture({ request: operation => {
            if (phase === 'initialize' || !initializing && operation === `worldbooks.settings.${phase}`) {
                view.adapter.dispose();
                return Object.defineProperty({}, 'then', { get: then });
            }
            return Promise.resolve({ revision: 'r', value: sourceSettings() });
        } });
        if (phase === 'initialize') await expect(view.adapter.initialize()).rejects.toThrow(retirement);
        else {
            await view.adapter.initialize();
            initializing = false;
            await expect(view.helper.setLorebookSettings({})).rejects.toThrow(retirement);
        }
        expect(then).not.toHaveBeenCalled();
        expect(() => view.helper.getLorebookSettings()).toThrow(retirement);
    });

    test.each([
        async () => ({ revision: null, value: sourceSettings() }),
        async () => ({ revision: 'r', value: { ...sourceSettings(), overflow_alert: undefined } }),
        async () => ({ revision: 'r', value: { ...sourceSettings(), selected_global_lorebooks: [1] } }),
        async () => ({ revision: 'r', value: {} }),
        async () => ({ revision: 'r', value: sourceSettings(), other: undefined }),
        async () => { throw new Error('Inspection lost'); },
    ])('malformed or lost initial settings never become a silent default snapshot', async request => {
        const view = fixture({ request });
        await expect(view.adapter.initialize()).rejects.toThrow();
        expect(() => view.helper.getLorebookSettings()).toThrow(retirement);
        await expect(view.adapter.initialize()).rejects.toThrow(retirement);
        expect(view.request).toHaveBeenCalledTimes(1);
    });
});

describe('serialized raw Worldbook import facade', () => {
    const content = JSON.stringify({ entries: { 7: { uid: 'opaque-native-uid', content: '{{user}} literal', key: ['/raw/g'], vendorRaw: { retained: true } } }, ignored: 'discard' });

    test.each([false, true])('raw import replaces the source helper and retires before true continuation when existing=%s', async exists => {
        const view = fixture({ exists }), continued = jest.fn();
        expect(view.helper.importRawWorldbook).not.toBe(view.legacy);
        await expect(view.helper.importRawWorldbook('Book', content).then(continued)).rejects.toThrow(retirement);
        expect(continued).not.toHaveBeenCalled();
        expect(view.request.mock.calls).toEqual([
            ['worldbooks.inspect', { name: 'Book', format: 'revision' }],
            ['worldbooks.mutate', { method: 'import-raw', name: 'Book', expectedRevision: exists ? 'revision-before' : null, content }],
        ]);
        expect(view.legacy).not.toHaveBeenCalled();
        await expect(view.helper.importRawWorldbook('Book', '{')).rejects.toThrow(retirement);
    });

    test.each(['{', 'null', '[]', '{}', '{"entries":[]}', '{"entries":{"0":null}}', '{"entries":{"0":{"content":3}}}', '{"entries":{"0":{"content":"x","key":[3]}}}'])('local invalid document returns source false without fencing or dispatch: %s', async invalid => {
        const view = fixture();
        await expect(view.helper.importRawWorldbook('Book', invalid)).resolves.toBe(false);
        expect(view.request).not.toHaveBeenCalled();
        await expect(view.helper.importRawWorldbook('Book', content)).rejects.toThrow(retirement);
    });

    test.each([
        ['unsafe name', '../Book', content],
        ['non-string content', 'Book', { toString() { throw new Error('must not coerce'); } }],
        ['oversized UTF8 document', 'Book', JSON.stringify({ entries: {}, ignored: '界'.repeat(1_398_102) })],
        ['too many entries', 'Book', JSON.stringify({ entries: Object.fromEntries(Array.from({ length: 20001 }, (_, uid) => [uid, { content: '' }])) })],
        ['native expansion', 'Book', '{"entries":{"0":{"content":"' + 'x'.repeat(4_193_304) + '","opaque":[' + Array(100).fill('1e20').join(',') + ']}}}'],
    ])('%s is a proven local false and leaves other Worldbook operations available', async (_kind, name, invalid) => {
        const view = fixture();
        await expect(view.helper.importRawWorldbook(name, invalid)).resolves.toBe(false);
        expect(view.request).not.toHaveBeenCalled();
        await expect(view.helper.createWorldbook('Book')).resolves.toBe(false);
    });

    test.each(['disabled', 'dispose', 'pagehide', 'freeze'])('%s never converts retirement into source false', async state => {
        const view = fixture({ enabled: state !== 'disabled' });
        if (state === 'dispose') view.adapter.dispose();
        if (state === 'pagehide' || state === 'freeze') view.lifecycle(state);
        await expect(view.helper.importRawWorldbook('Book', '{')).rejects.toThrow(retirement);
        expect(view.request).not.toHaveBeenCalled();
    });

    test('holds the shared write lock through raw inspection and cancels before dispatch', async () => {
        const gate = Promise.withResolvers(), entered = Promise.withResolvers();
        const view = fixture({ request: async () => { entered.resolve(); return await gate.promise; } });
        const pending = view.helper.importRawWorldbook('Book', content);
        await entered.promise;
        await expect(view.helper.deleteWorldbook('Other')).rejects.toThrow('already pending');
        await expect(view.helper.importRawWorldbook('Other', '{')).rejects.toThrow('already pending');
        view.lifecycle('pagehide');
        await expect(pending).rejects.toThrow(retirement);
        gate.resolve({ name: 'Book', revision: 'r' });
        await Promise.resolve(); await Promise.resolve();
        expect(view.request.mock.calls).toEqual([['worldbooks.inspect', { name: 'Book', format: 'revision' }]]);
    });

    test('cancels a dispatched import with a lost receipt and cannot revive on late success', async () => {
        const gate = Promise.withResolvers(), entered = Promise.withResolvers(), continued = jest.fn();
        const view = fixture({ request: async (operation, args) => {
            if (operation === 'worldbooks.inspect') return { name: args.name, revision: null };
            entered.resolve(); return await gate.promise;
        } });
        const pending = view.helper.importRawWorldbook('Book', content).then(continued);
        await entered.promise; view.lifecycle('freeze');
        await expect(pending).rejects.toThrow(retirement);
        gate.resolve({ fresh: true, requiresReview: true });
        await Promise.resolve(); await Promise.resolve();
        expect(continued).not.toHaveBeenCalled();
        await expect(view.helper.importRawWorldbook('Book', content)).rejects.toThrow(retirement);
        expect(view.request).toHaveBeenCalledTimes(2);
    });

    test.each([
        undefined, { fresh: false, requiresReview: true }, { fresh: true, requiresReview: false },
        { fresh: true, requiresReview: true, value: true }, { fresh: true, requiresReview: true, extra: 1 },
    ])('invalid or duplicate raw receipt cannot become false continuation: %j', async receipt => {
        const view = fixture({ request: async (operation, args) => operation === 'worldbooks.inspect' ? { name: args.name, revision: null } : receipt });
        await expect(view.helper.importRawWorldbook('Book', content)).rejects.toThrow();
        await expect(view.helper.importRawWorldbook('Book', '{')).rejects.toThrow(retirement);
        expect(view.request).toHaveBeenCalledTimes(2);
    });

    test.each([
        { name: 'Book', revision: null, entries: [] }, { name: 'Other', revision: null },
        { name: 'Book' }, { name: 'Book', revision: 3 }, { name: 'Book', revision: null, opaque: true },
    ])('revision-only inspection rejects unexpected or malformed projection %j', async response => {
        const view = fixture({ request: async () => response });
        await expect(view.helper.importRawWorldbook('Book', content)).rejects.toThrow();
        await expect(view.helper.importRawWorldbook('Book', '{')).rejects.toThrow(retirement);
        expect(view.request).toHaveBeenCalledTimes(1);
    });

    test('unknown dispatched writes reject rather than returning false and replacement helpers remain managed', async () => {
        const view = fixture({ request: async (operation, args) => {
            if (operation === 'worldbooks.inspect') return { name: args.name, revision: null };
            throw new Error('Unknown dispatched write');
        } });
        view.window.TavernHelper = { importRawWorldbook: view.legacy };
        await expect(view.window.TavernHelper.importRawWorldbook('Book', content)).rejects.toThrow('Unknown dispatched write');
        await expect(view.window.TavernHelper.importRawWorldbook('Book', content)).rejects.toThrow(retirement);
        expect(view.legacy).not.toHaveBeenCalled();
    });
});

describe('Worldbook source host integration', () => {
    const globals = new Map();
    afterEach(() => {
        for (const [name, descriptor] of globals) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
        }
        globals.clear();
    });
    test.each([[true, true, true], [false, true, false], [true, false, false]])('browser=%s data=%s grants Worldbook=%s independently of selected chat or generation', async (browserContext, dataEnabled, enabled) => {
        const { installServerExtensionHost } = load('extension-host');
        const { window, document } = parseHTML('<html><head></head><body><div id="extensions_settings"></div><div id="chat"></div></body></html>');
        for (const [name, value] of Object.entries({ window, document, parent: window })) {
            globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
            Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
        }
        const ready = Promise.withResolvers();
        const outbound = [];
        const startupOrder = [];
        let receive;
        window.__extensionModuleSources = {};
        window.__registerModule = () => {};
        window.__extensionImport = async () => {
            startupOrder.push('source');
            if (enabled) expect(window.TavernHelper.getLorebookSettings()).toEqual(sourceSettings());
            else expect(() => window.TavernHelper.getLorebookSettings()).toThrow(retirement);
            return {};
        };
        window.$ = callback => callback();
        window.TavernHelper = {};
        window.__extensionEmbedding = {
            onMessage(callback) { receive = callback; },
            postMessage(message) {
                if (message.type === 'ready') { ready.resolve(); return; }
                if (message.type === 'diagnostic') { ready.reject(new Error(message.message)); return; }
                outbound.push(message);
                if (message.operation === 'worldbooks.settings.inspect') startupOrder.push('settings');
                queueMicrotask(() => receive({ channel: 'worldbook-wiring', type: 'result', id: message.id, value: message.operation === 'worldbooks.settings.inspect'
                    ? { revision: 'settings-initial', value: sourceSettings() } : message.operation === 'worldbooks.inspect'
                        ? { name: message.args.name, revision: null, entries: [] } : { fresh: true, requiresReview: false, value: false } }));
            },
        };
        const browserWorldbook = jest.fn(installBrowserWorldbook);
        let chatId = 'selected-chat';
        const metadata = { world_info: 'Book', untouched: { value: 1 } };
        const mutation = jest.fn(() => { throw new Error('Chat metadata mutation is forbidden'); });
        const metadataView = new Proxy(metadata, { set: mutation, deleteProperty: mutation, defineProperty: mutation });
        const readMetadata = jest.fn(() => metadataView);
        const getCurrentChatId = jest.fn(() => chatId);
        let worldNames = ['Book'];
        const install = () => ({ eventSource: { emit: async () => {} }, events: {}, utils: {}, i18n: {}, popup: {}, EventEmitter: class {} });
        const compatibility = () => ({ '/scripts/power-user.js': {}, '/scripts/personas.js': {}, '/scripts/reasoning.js': {}, '/scripts/slash-commands.js': {}, '/scripts/tokenizers.js': {},
            '/scripts/world-info.js': { get world_names() { return worldNames; }, initialize: async () => { startupOrder.push('native'); } } });
        installServerExtensionHost({ bundle: { name: 'test', extensionId: 'test/worldbook', namespace: 'test', version: '1', isTavernHelper: false, base: '/', entries: ['/source.js'], modules: {}, templates: {}, css: [], html: '', libraries: {}, activate: null },
            channel: 'worldbook-wiring', settings: {}, readOnly: true, locale: 'en', events: {}, hostModules: [], startupModules: ['/scripts/world-info.js'], presetSettingKeys: {}, generationState: { isSendPress: false, isGroupGenerating: false }, promptInjectionEnabled: false,
            browserContext, dataEnabled, liveChatEnabled: false, filesEnabled: false, browserGenerationEnabled: false },
        install, compatibility, () => ({ '/scripts/openai.js': {} }), () => ({ '/scripts/preset-manager.js': {} }), () => ({ '/scripts/extensions/regex/engine.js': {} }),
        () => ({ chat: [], getCurrentChatId, get chat_metadata() { return readMetadata(); }, updateGenerationState() {} }), () => ({}),
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, browserWorldbook);
        await ready.promise;
        expect(browserWorldbook).toHaveBeenCalledTimes(1);
        expect(browserWorldbook.mock.calls[0][1].enabled).toBe(enabled);
        expect(startupOrder).toEqual(enabled ? ['native', 'settings', 'source'] : ['native', 'source']);
        if (enabled) {
            const read = window.TavernHelper.getChatWorldbookName;
            expect(read('current')).toBe('Book');
            expect(read('current')).not.toBeInstanceOf(Promise);
            metadata.world_info = 'Stale';
            expect(read('current')).toBeNull();
            expect(metadata.world_info).toBe('Stale');
            worldNames = ['Stale'];
            expect(read('current')).toBe('Stale');
            delete metadata.world_info;
            expect(read('current')).toBeNull();
            expect(Object.hasOwn(metadata, 'world_info')).toBe(false);
            metadata.world_info = null;
            expect(read('current')).toBeNull();
            expect(metadata.world_info).toBeNull();
            metadata.world_info = undefined;
            expect(read('current')).toBeNull();
            expect(Object.hasOwn(metadata, 'world_info')).toBe(true);
            metadata.world_info = 'Stale';
            worldNames = [];
            expect(read('current')).toBeNull();
            expect(metadata.world_info).toBe('Stale');
            chatId = undefined;
            readMetadata.mockClear();
            expect(() => read('current')).toThrow('未打开任何聊天');
            expect(readMetadata).not.toHaveBeenCalled();
            expect(mutation).not.toHaveBeenCalled();
            expect(metadata.untouched).toEqual({ value: 1 });
            expect(outbound.map(message => [message.type, message.operation, message.args])).toEqual([['resource', 'worldbooks.settings.inspect', {}]]);
            outbound.length = 0;
            await expect(window.TavernHelper.deleteWorldbook('Missing')).resolves.toBe(false);
            expect(outbound.map(message => [message.type, message.operation, message.args])).toEqual([
                ['resource', 'worldbooks.inspect', { name: 'Missing' }],
                ['resource', 'worldbooks.mutate', { method: 'delete', name: 'Missing', expectedRevision: null }],
            ]);
        } else {
            await expect(window.TavernHelper.deleteWorldbook('Missing')).rejects.toThrow(retirement);
            expect(() => window.TavernHelper.getChatWorldbookName('current')).toThrow(retirement);
            expect(() => window.TavernHelper.getLorebookSettings()).toThrow(retirement);
            await expect(window.TavernHelper.setLorebookSettings({})).rejects.toThrow(retirement);
            expect(getCurrentChatId).not.toHaveBeenCalled();
            expect(readMetadata).not.toHaveBeenCalled();
            expect(mutation).not.toHaveBeenCalled();
            expect(outbound).toEqual([]);
        }
    });

    test('serializes source Worldbook access independently of audio', () => {
        const dependency = specifier => {
            if (specifier.endsWith('extension-host-contract.js')) return { EXTENSION_HOST_MODULES: [], extensionHostStartupModules: () => [] };
            if (specifier.endsWith('events.js')) return { event_types: {} };
            if (specifier.endsWith('preset-mapping.js')) return { PRESET_SETTING_KEYS: {} };
            return new Proxy({}, { get: () => function serializedRuntimeDependency() {} });
        };
        const { serverExtensionBootstrap } = load('extension-host', dependency);
        const payload = { bundle: { modules: {}, libraries: {} }, settings: {}, channel: 'worldbook', readOnly: true, locale: 'en', generationState: { isSendPress: false, isGroupGenerating: false }, promptInjectionEnabled: false };
        const serialized = serverExtensionBootstrap(payload, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, installBrowserWorldbook);
        expect(serialized).toContain(installBrowserWorldbook.toString());
        expect(() => new Function(serialized)).not.toThrow();
        expect(serverExtensionBootstrap(payload)).not.toContain(installBrowserWorldbook.toString());
    });
});
