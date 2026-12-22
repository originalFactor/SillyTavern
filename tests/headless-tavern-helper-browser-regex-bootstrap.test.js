import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import ts from 'typescript';
import { describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../src/headless/extension-runtime/regex.ts', import.meta.url), 'utf8');
const implementation = {};
new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(implementation);
const serialized = implementation.installExtensionRegex.toString();
const sourceRegex = fs.readFileSync(new URL('../data/default-user/extensions/JS-Slash-Runner/src/function/tavern_regex.ts', import.meta.url), 'utf8');
const sourceRegexScript = ts.transpileModule(sourceRegex, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const tavernRegex = overrides => ({ id: 'source-id', script_name: 'Source', enabled: true, find_regex: '/x/g', replace_string: 'y', trim_strings: [], source: { user_input: true, ai_output: false, slash_command: false, world_info: false, reasoning: false }, destination: { display: false, prompt: false }, run_on_edit: false, min_depth: null, max_depth: null, ...overrides });
const script = overrides => ({ findRegex: '/x/g', replaceString: 'y', placement: [1], ...overrides });
const snapshot = overrides => ({ revision: 'admitted-revision', enabled: true, scripts: [], characterAllowed: [], presetAllowed: {}, apiId: null, presetName: null, presetScripts: [], ...overrides });
const receipt = args => ({ fresh: true, requiresReview: true, revision: 'saved-revision', ids: args.scripts.map(value => value.id) });
const scopeOptions = [undefined, { scope: 'all' }, { scope: 'global' }, { scope: 'character' }, { type: 'global' }, { type: 'character' }, { type: 'character', name: 'Alice.png' }, { type: 'preset' }, { type: 'preset', name: 'Saved' }, { type: 'preset', name: 'Missing' }];
function deferred() { let resolve, reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; }
function fixture({ read = snapshot(), onImport, onInspect, onReplace, enabled = true, priorAccessor = false, diagnostic, characters = [], characterId, presets = {}, activePreset } = {}) {
    const calls = [], listeners = new Map(), extensionSettings = { unrelated: { source: true } };
    const report = diagnostic ?? jest.fn();
    const host = {
        browserContext: true, enabled, extensionSettings, diagnostic: report, uuidv4: () => webcrypto.randomUUID(),
        unsupported(message) { throw new Error(message); },
        regexFromString(value) { const match = /^\/(.*)\/([gimsuy]*)$/.exec(value); return match ? new RegExp(match[1], match[2]) : new RegExp(value); },
        substituteParams: value => value,
        request: jest.fn(async (operation, args) => {
            calls.push({ operation, args });
            if (operation === 'regex.snapshot') return structuredClone(read);
            if (operation === 'regex.import-raw') return onImport ? onImport(args) : receipt(args);
            if (operation === 'regex.inspect') return onInspect ? onInspect(args) : { revision: 'scoped-revision', regexes: [tavernRegex()] };
            if (operation === 'regex.replace') return onReplace ? onReplace(args) : { fresh: true, requiresReview: true };
            return {};
        }),
    };
    const realm = vm.createContext({ host, TextEncoder, URL, crypto: webcrypto, addEventListener: (name, listener) => listeners.set(name, listener) });
    if (priorAccessor) vm.runInContext(`
        let helper;
        globalThis.priorAssignments = 0;
        Object.defineProperty(globalThis, 'TavernHelper', {
            configurable: true, enumerable: false, get() { return helper; },
            set(value) { priorAssignments++; helper = { ...value, priorFacade: true }; }
        });
    `, realm);
    const module = vm.runInContext(`(${serialized})(globalThis, host)['/scripts/extensions/regex/engine.js']`, realm);
    const scriptModule = { characters, this_chid: characterId };
    const presetUtil = { getCompletionPresetByName: name => presets[name] };
    const rawCharacter = { RawCharacter: { findIndex: name => name === 'current' ? characterId === undefined ? -1 : Number(characterId) : characters.findIndex(value => [value.name, value.avatar].some(item => item.toLowerCase() === name.toLowerCase())) } };
    const dependencies = {
        '@/function/displayed_message': {}, '@/function/macro_like': {}, '@/function/raw_character': rawCharacter, '@/util/tavern': presetUtil,
        '@sillytavern/script': scriptModule, '@sillytavern/scripts/extensions': { extension_settings: extensionSettings },
        '@sillytavern/scripts/extensions/regex/engine': module,
        '@sillytavern/scripts/openai': { oai_settings: activePreset ?? { extensions: { regex_scripts: read.presetScripts } } },
    };
    realm.require = name => { if (!(name in dependencies)) throw Error(`Unexpected source dependency ${name}`); return dependencies[name]; };
    realm.exports = {};
    vm.runInContext(`globalThis._ = { debounce: fn => fn }; globalThis.klona = value => JSON.parse(JSON.stringify(value)); ${sourceRegexScript}`, realm);
    vm.runInContext(`TavernHelper = { ...exports, untouched: true, importRawTavernRegex() { throw Error('unmanaged renderer'); } };`, realm);
    return { realm, module, host, calls, extensionSettings, report, listeners, helper: () => realm.TavernHelper };
}
const imports = f => f.calls.filter(call => call.operation === 'regex.import-raw');

describe('serialized managed browser raw regex imports', () => {
    test('intercepts actual source assignment, preserves prior accessors and future helper replacements', async () => {
        const f = fixture({ priorAccessor: true });
        await f.module.initialize();
        expect(f.realm.priorAssignments).toBe(1);
        expect(f.helper().priorFacade).toBe(true);
        expect(f.helper().untouched).toBe(true);
        expect(Object.getOwnPropertyDescriptor(f.realm, 'TavernHelper').enumerable).toBe(false);
        const managed = f.helper().importRawTavernRegex;
        vm.runInContext(`TavernHelper = { replacement: true, importRawTavernRegex() { throw Error('unmanaged'); } };`, f.realm);
        expect(f.helper().replacement).toBe(true);
        expect(f.helper().importRawTavernRegex).toBe(managed);
        expect(f.realm.priorAssignments).toBe(2);
        expect(Object.keys(f.module)).not.toContain('flushRawImports');
    });

    test('returns the source boolean synchronously and stages only executable projection while preserving opaque wire fields', async () => {
        const f = fixture(); await f.module.initialize();
        const raw = JSON.stringify(script({ id: 'overwritten-id', scriptName: 'overwritten-name', opaque: { vendor: ['保持', 7] }, toJSON: 'not executable', constructor: { value: true } }));
        const accepted = f.helper().importRawTavernRegex('Supplied name', raw);
        expect(accepted).toBe(true); expect(typeof accepted).toBe('boolean');
        expect(imports(f)).toEqual([]);
        expect(f.module.getRegexedString('xx', 1)).toBe('yy');
        const staged = f.module.getScriptsByType(0)[0];
        expect(staged.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(staged.scriptName).toBe('Supplied name');
        expect(staged).not.toHaveProperty('opaque'); expect(staged).not.toHaveProperty('toJSON');
        const visible = f.extensionSettings.regex;
        expect(visible[0]).toEqual(staged);
        expect(() => visible.push(script())).toThrow();
        expect(() => { visible[0].replaceString = 'changed'; }).toThrow();
        expect(() => visible[0].placement.push(2)).toThrow();
        expect(() => { f.extensionSettings.regex = []; }).toThrow('read-only');
        expect(f.extensionSettings.regex).not.toBe(visible);
        expect(JSON.stringify(f.extensionSettings)).toBe('{"unrelated":{"source":true}}');
        await expect(f.module.flushRawImports()).rejects.toThrow(/saved.*requires review/i);
        expect(imports(f)[0].args).toEqual({ expectedRevision: 'admitted-revision', scripts: [{ ...JSON.parse(raw), id: staged.id, scriptName: 'Supplied name' }] });
        expect(f.report).toHaveBeenCalledTimes(1);
        expect(() => f.helper().importRawTavernRegex('Again', raw)).toThrow(/approval|disabled/);
    });

    test('the source settings getter never reveals opaque fields from stored scripts', async () => {
        const stored = { ...script(), id: 'stored-id', scriptName: 'Stored', opaque: { api_key: 'not exposed' } };
        const f = fixture({ read: snapshot({ scripts: [stored] }) }); await f.module.initialize();
        expect(f.extensionSettings.regex[0]).toEqual({ ...script(), id: 'stored-id', scriptName: 'Stored', trimStrings: [] });
        expect(JSON.stringify(f.extensionSettings.regex)).not.toMatch(/opaque|api_key|not exposed/);
        await f.module.flushRawImports(); expect(imports(f)).toEqual([]);
    });

    test('requires an admitted snapshot and preserves synchronous parse errors and missing-field false without staging', async () => {
        const f = fixture();
        expect(() => f.helper().importRawTavernRegex('First', JSON.stringify(script()))).toThrow('not loaded');
        expect(f.calls).toEqual([]);
        await f.module.initialize();
        expect(() => f.helper().importRawTavernRegex('Bad', '{')).toThrow();
        for (const content of ['null', '[]', '42', '"findRegex"', '{}', '{"nested":{"findRegex":"x"}}']) expect(f.helper().importRawTavernRegex('Missing', content)).toBe(false);
        const malicious = { toString: jest.fn(() => JSON.stringify(script())), toJSON: jest.fn(() => script()) };
        expect(() => f.helper().importRawTavernRegex('Object', malicious)).toThrow('bounded JSON');
        expect(malicious.toString).not.toHaveBeenCalled(); expect(malicious.toJSON).not.toHaveBeenCalled();
        await f.module.flushRawImports();
        expect(f.extensionSettings.regex).toEqual([]); expect(imports(f)).toEqual([]);
    });

    test('coalesces same-turn source imports in order and flush blocks unrelated calls even after durable success', async () => {
        const pending = deferred(); const f = fixture({ onImport: () => pending.promise }); await f.module.initialize();
        expect(f.helper().importRawTavernRegex('First', JSON.stringify(script()))).toBe(true);
        expect(f.helper().importRawTavernRegex('Second', JSON.stringify(script({ findRegex: '/y/g', replaceString: 'z' })))).toBe(true);
        expect(f.module.getRegexedString('x', 1)).toBe('z');
        const otherTransport = jest.fn();
        const barrier = (async () => { await f.module.flushRawImports(); otherTransport(); })();
        expect(imports(f)).toHaveLength(1);
        expect(imports(f)[0].args.scripts.map(value => value.scriptName)).toEqual(['First', 'Second']);
        expect(new Set(imports(f)[0].args.scripts.map(value => value.id)).size).toBe(2);
        expect(() => f.helper().importRawTavernRegex('Late', JSON.stringify(script()))).toThrow('in flight');
        const joined = f.module.flushRawImports();
        expect(otherTransport).not.toHaveBeenCalled();
        pending.resolve(receipt(imports(f)[0].args));
        await expect(barrier).rejects.toThrow(/requires review/);
        await expect(joined).rejects.toThrow(/requires review/);
        expect(otherTransport).not.toHaveBeenCalled(); expect(imports(f)).toHaveLength(1);
    });

    test('the queued microtask dispatches exactly once without an explicit flush', async () => {
        const f = fixture(); await f.module.initialize();
        f.helper().importRawTavernRegex('One', JSON.stringify(script()));
        await Promise.resolve();
        expect(imports(f)).toHaveLength(1);
        await expect(f.module.flushRawImports()).rejects.toThrow(/requires review/);
        expect(imports(f)).toHaveLength(1);
    });

    test.each([
        { findRegex: 1 }, { replaceString: null }, { placement: [4] }, { placement: '1' }, { trimStrings: [1] },
        { disabled: null }, { markdownOnly: 1 }, { promptOnly: 'yes' }, { runOnEdit: [] },
        { minDepth: -2 }, { maxDepth: 10001 }, { minDepth: 1.5 }, { substituteRegex: 3 },
        { opaque: { api_key: 'credential' } }, { opaque: { custom_include_headers: {} } },
        { opaque: 'https://user:password@example.invalid/path' },
    ])('rejects native-invalid source fields synchronously without transport (%#)', async overrides => {
        const f = fixture(); await f.module.initialize();
        expect(() => f.helper().importRawTavernRegex('Invalid', JSON.stringify(script(overrides)))).toThrow('valid native regex');
        await f.module.flushRawImports();
        expect(f.extensionSettings.regex).toEqual([]); expect(imports(f)).toEqual([]);
    });

    test('accepts imports while Regex is disabled without enabling formatting and retires after publication', async () => {
        const f = fixture({ read: snapshot({ enabled: false }) }); await f.module.initialize();
        const admitted = await f.host.request.mock.results[0].value;
        expect(f.helper().importRawTavernRegex('Disabled import', JSON.stringify(script()))).toBe(true);
        expect(f.extensionSettings.regex.map(value => value.scriptName)).toEqual(['Disabled import']);
        expect(admitted.enabled).toBe(false);
        expect(f.module.getRegexedString('xx', 1)).toBe('xx');
        await expect(f.module.flushRawImports()).rejects.toThrow(/requires review/);
        expect(imports(f)).toHaveLength(1);
        expect(Object.keys(imports(f)[0].args).sort()).toEqual(['expectedRevision', 'scripts']);
        expect(admitted.enabled).toBe(false);
        expect(f.module.getRegexedString('xx', 1)).toBe('xx');
        expect(() => f.helper().importRawTavernRegex('Again', JSON.stringify(script()))).toThrow(/disabled|approval/);
    });

    test('rejects denied data approval, missing revisions, script count, UTF-8 bounds and aggregate batch overflow before staging', async () => {
        for (const options of [{ enabled: false }, { read: snapshot({ revision: undefined }) }, { read: snapshot({ scripts: Array.from({ length: 512 }, (_, index) => ({ ...script(), id: String(index) })) }) }]) {
            const f = fixture(options); await f.module.initialize();
            expect(() => f.helper().importRawTavernRegex('No', JSON.stringify(script()))).toThrow();
            await f.module.flushRawImports(); expect(imports(f)).toEqual([]);
        }
        const f = fixture(); await f.module.initialize();
        expect(() => f.helper().importRawTavernRegex('Huge', JSON.stringify(script({ opaque: '保持'.repeat(200000) })))).toThrow('bounded JSON');
        expect(() => f.helper().importRawTavernRegex('Nonfinite', '{"findRegex":"x","replaceString":"y","placement":[1],"opaque":1e400}')).toThrow('bounded JSON');
        const large = JSON.stringify(script({ opaque: 'x'.repeat(530000) }));
        expect(f.helper().importRawTavernRegex('First', large)).toBe(true);
        expect(() => f.helper().importRawTavernRegex('Too much', large)).toThrow('bounded JSON');
        expect(f.extensionSettings.regex.map(value => value.scriptName)).toEqual(['First']);
        await expect(f.module.flushRawImports()).rejects.toThrow(/requires review/);
        expect(imports(f)[0].args.scripts.map(value => value.scriptName)).toEqual(['First']);
    });

    test.each([
        ['duplicate', args => ({ ...receipt(args), fresh: false })],
        ['unknown', () => undefined], ['null', () => null], ['array', () => []],
        ['missing review', args => ({ ...receipt(args), requiresReview: false })],
        ['missing revision', args => ({ ...receipt(args), revision: '' })],
        ['wrong ids', args => ({ ...receipt(args), ids: ['different-id'] })],
        ['sparse ids', args => ({ ...receipt(args), ids: new Array(args.scripts.length) })],
        ['extra field', args => ({ ...receipt(args), ignored: true })],
        ['request failure', () => { throw new Error('private provider error'); }],
    ])('retires on %s receipt and never retries or exposes transport errors', async (_name, onImport) => {
        const f = fixture({ onImport }); await f.module.initialize();
        expect(f.helper().importRawTavernRegex('Import', JSON.stringify(script()))).toBe(true);
        await expect(f.module.flushRawImports()).rejects.toThrow(/receipt.*invalid/);
        expect(() => f.helper().importRawTavernRegex('Again', JSON.stringify(script()))).toThrow(/disabled|approval/);
        await expect(f.module.flushRawImports()).rejects.toThrow(/receipt/);
        expect(imports(f)).toHaveLength(1); expect(f.report).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(f.report.mock.calls)).not.toContain('private provider');
    });

    test.each(['pagehide', 'freeze'])('%s cancels a queued batch before its microtask and prevents any transport', async event => {
        const f = fixture(); await f.module.initialize();
        f.helper().importRawTavernRegex('Cancelled', JSON.stringify(script()));
        f.listeners.get(event)();
        await expect(f.module.flushRawImports()).rejects.toThrow(/disabled|approval/);
        await Promise.resolve();
        expect(imports(f)).toEqual([]);
        expect(() => f.helper().importRawTavernRegex('Again', JSON.stringify(script()))).toThrow(/disabled|approval/);
    });

    test.each(['pagehide', 'freeze'])('%s cancels an in-flight batch and ignores late success without reactivation', async event => {
        const pending = deferred(); const f = fixture({ onImport: () => pending.promise }); await f.module.initialize();
        f.helper().importRawTavernRegex('Cancelled', JSON.stringify(script()));
        const barrier = f.module.flushRawImports();
        expect(imports(f)).toHaveLength(1);
        f.listeners.get(event)();
        await expect(barrier).rejects.toThrow(/disabled|approval/);
        pending.resolve(receipt(imports(f)[0].args));
        await Promise.resolve(); await Promise.resolve();
        expect(() => f.helper().importRawTavernRegex('Again', JSON.stringify(script()))).toThrow(/disabled|approval/);
        await expect(f.module.flushRawImports()).rejects.toThrow(/disabled|approval/);
        expect(f.report).toHaveBeenCalledTimes(1); expect(imports(f)).toHaveLength(1);
    });

    test('late transport rejection and throwing diagnostics remain handled after cancellation', async () => {
        const pending = deferred(), diagnostic = jest.fn(() => { throw Error('diagnostic failure'); });
        const f = fixture({ onImport: () => pending.promise, diagnostic }); await f.module.initialize();
        f.helper().importRawTavernRegex('Cancelled', JSON.stringify(script()));
        const barrier = f.module.flushRawImports();
        f.listeners.get('pagehide')();
        await expect(barrier).rejects.toThrow(/disabled|approval/);
        pending.reject(Error('late private failure'));
        await Promise.resolve(); await Promise.resolve();
        expect(diagnostic).toHaveBeenCalledTimes(1);
    });
});

describe('serialized managed browser scoped Tavern Regex', () => {
    test('never fabricates a synchronous global read before the admitted source snapshot', () => {
        const f = fixture();
        expect(() => f.helper().getTavernRegexes({ type: 'global' })).toThrow(/not loaded/);
        expect(f.calls).toEqual([]);
    });

    test('keeps actual source reads synchronous, detached and public across modern/legacy scopes', async () => {
        const raw = (id, disabled = false) => script({ id, scriptName: id, disabled, markdownOnly: false, promptOnly: false, runOnEdit: false, opaque: { api_key: 'not public' } });
        const f = fixture({
            read: snapshot({ scripts: [raw('global')], presetScripts: [raw('active')] }), characterId: 0,
            characters: [{ name: 'Alice', avatar: 'Alice.png', data: { extensions: { regex_scripts: [raw('character', true)] } } }, { name: 'Bob', avatar: 'Bob.png', data: { extensions: { regex_scripts: [raw('named')] } } }],
            presets: { Saved: { extensions: { regex_scripts: [raw('preset')] } } },
        });
        await f.module.initialize();
        for (const [option, ids] of [
            [undefined, ['global', 'character']], [{ scope: 'global' }, ['global']], [{ scope: 'character', enable_state: 'disabled' }, ['character']],
            [{ enable_state: 'enabled' }, ['global']], [{ type: 'global' }, ['global']], [{ type: 'character' }, ['character']],
            [{ type: 'character', name: 'bOB.PNG' }, ['named']], [{ type: 'preset' }, ['active']], [{ type: 'preset', name: 'Saved' }, ['preset']],
            [{ type: 'preset', name: 'Missing' }, []],
        ]) {
            const values = f.helper().getTavernRegexes(option);
            expect(values).not.toBeInstanceOf(Promise);
            expect(values.map(value => value.id)).toEqual(ids);
            expect(JSON.stringify(values)).not.toMatch(/opaque|api_key|not public/);
            if (values.length) { values[0].source.user_input = false; values[0].trim_strings.push('detached'); }
            expect(f.helper().getTavernRegexes(option)[0]?.trim_strings ?? []).toEqual([]);
        }
        expect(f.helper().getTavernRegexes()[0].scope).toBe('global');
        expect(f.helper().getTavernRegexes({ type: 'global' })[0]).not.toHaveProperty('scope');
        expect(f.calls.map(value => value.operation)).toEqual(['regex.snapshot']);
    });

    test.each(scopeOptions)('inspects and replaces the captured native scope exactly once (%j)', async option => {
        const f = fixture(); await f.module.initialize();
        const values = [tavernRegex({ scope: 'global', script_name: '' })];
        await expect(f.helper().replaceTavernRegexes(values, option)).resolves.toBeUndefined();
        expect(f.calls.slice(1)).toEqual([
            { operation: 'regex.inspect', args: { option } },
            { operation: 'regex.replace', args: { option, expectedRevision: 'scoped-revision', regexes: [tavernRegex({ scope: 'global', script_name: '未命名-source-id' })] } },
        ]);
        expect(values[0].script_name).toBe('未命名-source-id');
        await expect(f.helper().replaceTavernRegexes([], option)).rejects.toThrow(/approval|disabled/);
        expect(() => f.helper().getTavernRegexes(option)).toThrow(/approval|disabled/);
        expect(() => f.helper().importRawTavernRegex('No', JSON.stringify(script()))).toThrow(/approval|disabled/);
    });

    test.each(scopeOptions)('updates each native scope with one authoritative read and preserves callback identity (%j)', async option => {
        const f = fixture(); await f.module.initialize();
        const exact = [tavernRegex({ scope: option?.scope === 'character' ? 'character' : 'global' })];
        const updater = jest.fn(values => { expect(values).toEqual([tavernRegex()]); return exact; });
        await expect(f.helper().updateTavernRegexesWith(updater, option)).resolves.toBe(exact);
        expect(updater).toHaveBeenCalledTimes(1);
        expect(f.calls.slice(1)).toEqual([
            { operation: 'regex.inspect', args: { option } },
            { operation: 'regex.replace', args: { option, expectedRevision: 'scoped-revision', regexes: exact } },
        ]);
    });

    test.each(['global', 'character', 'preset'])('ignores deprecated selectors under modern %s options without evaluating them', async type => {
        const ignored = jest.fn(() => { throw Error('deprecated selector must not run'); });
        const option = { type, scope: 'not-a-legacy-scope', enable_state: 'not-a-legacy-state' };
        const f = fixture(); await f.module.initialize();
        expect(f.helper().getTavernRegexes(option)).toEqual([]);
        Object.defineProperty(option, 'scope', { enumerable: true, get: ignored });
        Object.defineProperty(option, 'enable_state', { enumerable: true, get: ignored });
        expect(f.helper().getTavernRegexes(option)).toEqual([]);
        const exact = [tavernRegex()];
        await expect(f.helper().updateTavernRegexesWith(() => exact, option)).resolves.toBe(exact);
        expect(ignored).not.toHaveBeenCalled();
        expect(f.calls.slice(1)).toEqual([
            { operation: 'regex.inspect', args: { option: { type } } },
            { operation: 'regex.replace', args: { option: { type }, expectedRevision: 'scoped-revision', regexes: exact } },
        ]);
        const replacement = fixture(); await replacement.module.initialize();
        await expect(replacement.helper().replaceTavernRegexes([], option)).resolves.toBeUndefined();
        expect(replacement.calls.slice(1)).toEqual([
            { operation: 'regex.inspect', args: { option: { type } } },
            { operation: 'regex.replace', args: { option: { type }, expectedRevision: 'scoped-revision', regexes: [] } },
        ]);
        expect(ignored).not.toHaveBeenCalled();
    });

    test('awaits one callback, binds options before inspect and returns its exact result without opaque fields', async () => {
        const entered = deferred(), callback = deferred(), inspected = deferred();
        const option = { type: 'character', name: 'Alice' };
        const f = fixture({ onInspect: () => inspected.promise }); await f.module.initialize();
        const updater = jest.fn(async values => { entered.resolve(values); return callback.promise; });
        const result = f.helper().updateTavernRegexesWith(updater, option);
        option.name = 'Bob'; option.type = 'preset';
        inspected.resolve({ revision: 'before-callback', regexes: [tavernRegex({ opaque: 'not public' })] });
        const input = await entered.promise;
        option.name = 'During callback'; option.scope = 'all';
        expect(input).toEqual([tavernRegex()]);
        expect(f.calls.filter(value => value.operation === 'regex.replace')).toEqual([]);
        const exact = [tavernRegex({ replace_string: 'updated', ignored: { token: 'never sent' } })];
        callback.resolve(exact);
        await expect(result).resolves.toBe(exact);
        expect(updater).toHaveBeenCalledTimes(1);
        expect(f.calls.slice(1)).toEqual([
            { operation: 'regex.inspect', args: { option: { type: 'character', name: 'Alice' } } },
            { operation: 'regex.replace', args: { option: { type: 'character', name: 'Alice' }, expectedRevision: 'before-callback', regexes: [tavernRegex({ replace_string: 'updated' })] } },
        ]);
    });

    test('does not write or replay after callback rejection and validates options before transport', async () => {
        const f = fixture(); await f.module.initialize();
        for (const option of [{ type: 'other' }, { scope: 'preset' }, { enable_state: 'yes' }, { type: 'character', name: {} }, { get type() { throw Error('must not run'); } }]) {
            await expect(f.helper().replaceTavernRegexes([], option)).rejects.toThrow(/public source/);
        }
        await expect(f.helper().updateTavernRegexesWith(null)).rejects.toThrow(/function/);
        expect(f.calls.map(value => value.operation)).toEqual(['regex.snapshot']);
        const updater = jest.fn(() => { throw Error('callback failure'); });
        await expect(f.helper().updateTavernRegexesWith(updater)).rejects.toThrow('callback failure');
        expect(updater).toHaveBeenCalledTimes(1);
        expect(f.calls.filter(value => value.operation === 'regex.replace')).toEqual([]);
        expect(f.helper().getTavernRegexes({ type: 'global' })).toEqual([]);
    });

    test.each([undefined, null, {}, [tavernRegex({ find_regex: 1 })], [tavernRegex({ destination: null })], [tavernRegex({ source: { user_input: 'yes' } })], [tavernRegex({ min_depth: -2 })], [tavernRegex({ trim_strings: [1] })]])('rejects invalid updater results without publication (%#)', async values => {
        const f = fixture(); await f.module.initialize();
        await expect(f.helper().updateTavernRegexesWith(() => values)).rejects.toThrow(/public source/);
        expect(f.calls.map(value => value.operation)).toEqual(['regex.snapshot', 'regex.inspect']);
    });

    test('never invokes getters or toJSON when serializing an updater result', async () => {
        const f = fixture(); await f.module.initialize();
        const getter = jest.fn(() => '/x/'), toJSON = jest.fn(() => []);
        const value = tavernRegex(); Object.defineProperty(value, 'find_regex', { enumerable: true, get: getter });
        await expect(f.helper().updateTavernRegexesWith(() => [value])).rejects.toThrow(/public source/);
        expect(getter).not.toHaveBeenCalled();
        const valid = [tavernRegex({ toJSON })];
        await expect(f.helper().updateTavernRegexesWith(() => valid)).resolves.toBe(valid);
        expect(toJSON).not.toHaveBeenCalled();
        expect(f.calls.filter(value => value.operation === 'regex.replace')[0].args.regexes).toEqual([tavernRegex()]);
    });

    test.each([
        ['stale revision', () => { throw Error('CAS conflict private detail'); }],
        ['transport failure', () => Promise.reject(Error('private transport detail'))],
        ['unknown outcome', () => undefined], ['duplicate', () => ({ fresh: false, requiresReview: true })],
        ['missing review', () => ({ fresh: true, requiresReview: false })], ['unexpected receipt', () => ({ fresh: true, requiresReview: true, ignored: true })],
    ])('retires after %s and never repeats an updater or publication', async (_name, onReplace) => {
        const f = fixture({ onReplace }); await f.module.initialize();
        const updater = jest.fn(values => values);
        await expect(f.helper().updateTavernRegexesWith(updater, { type: 'preset' })).rejects.toThrow(/receipt.*do not replay/i);
        await expect(f.helper().updateTavernRegexesWith(updater, { type: 'preset' })).rejects.toThrow(/disabled|approval/);
        expect(updater).toHaveBeenCalledTimes(1);
        expect(f.calls.filter(value => value.operation === 'regex.replace')).toHaveLength(1);
        expect(JSON.stringify(f.report.mock.calls)).not.toContain('private');
    });

    test.each(['pagehide', 'freeze'])('%s cancels a pending inspection before the callback', async event => {
        const inspected = deferred(), dispatched = deferred();
        const f = fixture({ onInspect: () => { dispatched.resolve(); return inspected.promise; } }); await f.module.initialize();
        const updater = jest.fn(values => values), result = f.helper().updateTavernRegexesWith(updater);
        await dispatched.promise; f.listeners.get(event)();
        await expect(result).rejects.toThrow(/snapshot|approval|disabled/);
        inspected.resolve({ revision: 'late', regexes: [tavernRegex()] });
        expect(updater).not.toHaveBeenCalled();
        expect(f.calls.filter(value => value.operation === 'regex.replace')).toEqual([]);
    });

    test.each(['pagehide', 'freeze', 'owner'])('%s prevents a pending updater from publishing', async event => {
        const entered = deferred(), callback = deferred();
        const f = fixture(); await f.module.initialize();
        const updater = jest.fn(() => { entered.resolve(); return callback.promise; });
        const result = f.helper().updateTavernRegexesWith(updater);
        await entered.promise;
        if (event === 'owner') f.host.enabled = false; else f.listeners.get(event)();
        callback.resolve([tavernRegex()]);
        await expect(result).rejects.toThrow(/approval|disabled/);
        expect(updater).toHaveBeenCalledTimes(1);
        expect(f.calls.filter(value => value.operation === 'regex.replace')).toEqual([]);
    });

    test.each(['pagehide', 'freeze'])('%s ignores late write outcomes without reactivation', async event => {
        const written = deferred(), dispatched = deferred();
        const f = fixture({ onReplace: () => { dispatched.resolve(); return written.promise; } }); await f.module.initialize();
        const result = f.helper().replaceTavernRegexes([tavernRegex()]);
        await dispatched.promise; f.listeners.get(event)();
        await expect(result).rejects.toThrow(/receipt|approval|disabled/);
        written.reject(Error('late private transport failure'));
        await Promise.resolve();
        await expect(f.helper().replaceTavernRegexes([])).rejects.toThrow(/approval|disabled/);
        expect(f.calls.filter(value => value.operation === 'regex.replace')).toHaveLength(1);
    });

    test('flushes a staged raw batch without inspecting or invoking another updater after publication', async () => {
        const f = fixture(); await f.module.initialize();
        f.helper().importRawTavernRegex('Raw', JSON.stringify(script()));
        const updater = jest.fn(values => values);
        await expect(f.helper().updateTavernRegexesWith(updater)).rejects.toThrow(/review|approval|disabled/);
        expect(updater).not.toHaveBeenCalled();
        expect(f.calls.map(value => value.operation)).toEqual(['regex.snapshot', 'regex.import-raw']);
    });

    test('rejects overlapping mutations and raw imports while awaiting a callback', async () => {
        const entered = deferred(), callback = deferred();
        const f = fixture(); await f.module.initialize();
        const result = f.helper().updateTavernRegexesWith(() => { entered.resolve(); return callback.promise; });
        await entered.promise;
        await expect(f.helper().replaceTavernRegexes([])).rejects.toThrow(/in flight/);
        expect(() => f.helper().importRawTavernRegex('No', JSON.stringify(script()))).toThrow(/in flight/);
        callback.resolve([tavernRegex()]); await result;
        expect(f.calls.map(value => value.operation)).toEqual(['regex.snapshot', 'regex.inspect', 'regex.replace']);
    });

    test('chains previous facade setters and recaptures late source reads without restoring source mutations', async () => {
        const f = fixture({ priorAccessor: true }); await f.module.initialize();
        const managed = f.helper().updateTavernRegexesWith;
        vm.runInContext(`TavernHelper = { ...exports, getTavernRegexes: option => [{ id: 'late', find_regex: 'x', replace_string: 'y', source: {}, destination: {}, trim_strings: [], opaque: 'private' }] };`, f.realm);
        expect(f.realm.priorAssignments).toBe(2); expect(f.helper().priorFacade).toBe(true);
        expect(f.helper().getTavernRegexes({ type: 'global' })[0]).not.toHaveProperty('opaque');
        expect(f.helper().getTavernRegexes({ type: 'global' })[0].id).toBe('late');
        expect(f.helper().updateTavernRegexesWith).toBe(managed);
        await f.helper().replaceTavernRegexes([], { type: 'global' });
        expect(f.calls.filter(value => value.operation === 'regex.replace')).toHaveLength(1);
    });

    test.each([undefined, null, {}, { revision: '', regexes: [] }, { revision: 'revision', regexes: null }, { revision: 'revision', regexes: [tavernRegex({ destination: null })] }, { revision: 'revision', regexes: [], ignored: true }])('rejects malformed inspection without invoking an updater or publication (%#)', async inspected => {
        const f = fixture({ onInspect: () => inspected }); await f.module.initialize();
        const updater = jest.fn(values => values);
        await expect(f.helper().updateTavernRegexesWith(updater)).rejects.toThrow(/authoritative snapshot/);
        expect(updater).not.toHaveBeenCalled();
        expect(f.calls.filter(value => value.operation === 'regex.replace')).toEqual([]);
        expect(() => f.helper().getTavernRegexes()).toThrow(/disabled|approval/);
    });

    test('permits combined legacy capacity while rejecting an oversized target before publication', async () => {
        const values = [...Array.from({ length: 512 }, (_, index) => tavernRegex({ id: `global-${index}`, scope: 'global' })), ...Array.from({ length: 512 }, (_, index) => tavernRegex({ id: `character-${index}`, scope: 'character' }))];
        const f = fixture({ onInspect: () => ({ revision: 'combined', regexes: values }) }); await f.module.initialize();
        await expect(f.helper().updateTavernRegexesWith(input => input)).resolves.toEqual(values);
        expect(f.calls.filter(value => value.operation === 'regex.replace')[0].args.expectedRevision).toBe('combined');
        const invalid = fixture(); await invalid.module.initialize();
        await expect(invalid.helper().replaceTavernRegexes(Array.from({ length: 513 }, () => tavernRegex({ scope: 'global' })))).rejects.toThrow(/public source/);
        expect(invalid.calls.filter(value => value.operation === 'regex.replace')).toEqual([]);
    });
});
