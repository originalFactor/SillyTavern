import fs from 'node:fs';
import ts from 'typescript';
import { describe, expect, jest, test } from '@jest/globals';

function load(file) {
    const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 } });
    const exports = {}; new Function('exports', outputText)(exports); return exports;
}
const compiled = load('../src/headless/extension-runtime/regex.ts').installExtensionRegex;
const install = new Function(`return (${compiled.toString()});`)();
const { installExtensionRuntime } = load('../src/headless/extension-runtime/core.ts');
const { createExtensionResourceReader } = load('../src/headless/extension-runtime/resources.ts');
const unsupported = name => { throw Error(`Unsupported: ${name}`); };
const { utils } = installExtensionRuntime({}, { unsupported }, {}, 'en-US');
const rule = overrides => ({ id: 'rule', scriptName: 'Example', findRegex: '/x/g', replaceString: 'y', placement: [1], trimStrings: [], substituteRegex: 0, ...overrides });
const snapshot = overrides => ({ enabled: true, scripts: [rule()], characterAllowed: ['ada.png'], presetAllowed: { openai: ['Selected'] }, apiId: 'openai', presetName: 'Selected', presetScripts: [rule({ findRegex: '/y/g', replaceString: 'z' })], ...overrides });
function frame(value = snapshot(), context) {
    const calls = [];
    const module = install({}, { unsupported, regexFromString: utils.regexFromString, getContext: () => context, request: async (...args) => { calls.push(args); return structuredClone(value); } })['/scripts/extensions/regex/engine.js'];
    return { module, calls };
}
function fixture() {
    const document = { revision: 'regex-1', settings: { enabled: true, scripts: [rule({ opaque: { api_key: 'hidden' } })], characterAllowed: ['ada.png'], presetAllowed: { openai: ['Selected'] } } };
    const settings = { typed: { main_api: 'openai', oai_settings: { api_key: 'hidden' } } };
    const active = { kind: 'chat-completion', name: 'Selected', revision: 'active-1', preset: { custom_url: 'https://hidden.invalid', extensions: { regex_scripts: [rule({ findRegex: '/y/', replaceString: 'z', secret: 'hidden' })], other: 'hidden' } } };
    const calls = [];
    const api = async (path, init) => {
        calls.push([path, init]);
        if (path === '/settings') return structuredClone(settings);
        if (path === '/regex-settings') return structuredClone(document);
        if (path === '/preset-settings/chat-completion') return structuredClone(active);
        throw Error(`Unexpected API: ${path}`);
    };
    return { document, settings, active, calls, api };
}

describe('upstream regex settings-frame runtime', () => {
    test('serializes without helpers and exposes upstream constants and per-instance LRU caches', () => {
        const { module: m } = frame();
        expect(m.SCRIPT_TYPES).toEqual({ GLOBAL: 0, PRESET: 2, SCOPED: 1 });
        expect(m.SCRIPT_TYPE_UNKNOWN).toBe(-1);
        expect(m.regex_placement).toEqual({ MD_DISPLAY: 0, USER_INPUT: 1, AI_OUTPUT: 2, SLASH_COMMAND: 3, WORLD_INFO: 5, REASONING: 6 });
        expect(m.substitute_find_regex).toEqual({ NONE: 0, RAW: 1, ESCAPED: 2 });
        const provider = new m.RegexProvider();
        const global = provider.get('/x/g'); global.test('xx'); expect(global.lastIndex).toBe(1);
        expect(provider.get('/x/g')).toBe(global); expect(global.lastIndex).toBe(0);
        expect(provider.get('/[/g')).toBeNull();
        const second = provider.get('second');
        for (let i = 0; i < 998; i++) provider.get(`item${i}`);
        expect(provider.get('/x/g')).toBe(global); // Promote to newest before eviction.
        provider.get('overflow');
        expect(provider.get('/x/g')).toBe(global); expect(provider.get('second')).not.toBe(second);
        expect(m.RegexProvider.instance.get('/x/g')).not.toBe(global);
        provider.clear(); expect(provider.get('/x/g')).not.toBe(global);
        expect(frame().module.RegexProvider.instance).not.toBe(m.RegexProvider.instance);
    });
    test('preserves upstream regex-string parsing including invalid flags and bare patterns', () => {
        for (const [input, source, flags] of [['/a/gi', 'a', 'gi'], ['abc', 'abc', ''], ['/a/y', '\\/a\\/y', ''], ['/a/gg', '\\/a\\/gg', '']]) {
            const regex = utils.regexFromString(input); expect(regex.source).toBe(source); expect(regex.flags).toBe(flags);
        }
        for (const input of ['', '/[/g', '/x/x', null, 5]) expect(utils.regexFromString(input)).toBeUndefined();
    });
    test('reads detached global then preset scripts, honors scope grants and does not invent a character', async () => {
        const { module: m, calls } = frame();
        expect(() => m.getRegexScripts()).toThrow('not loaded');
        expect(Object.keys(m)).not.toContain('initialize'); await m.initialize();
        expect(calls).toEqual([['regex.snapshot', {}]]);
        expect(m.getCurrentPresetAPI()).toBe('openai'); expect(m.getCurrentPresetName()).toBe('Selected');
        expect(m.getRegexScripts().map(r => r.replaceString)).toEqual(['y', 'z']);
        expect(m.getScriptsByType(m.SCRIPT_TYPES.SCOPED)).toEqual([]);
        expect(m.getScriptsByType(-1)).toEqual([]); expect(m.getScriptsByType(100)).toEqual([]);
        expect(m.isScopedScriptsAllowed({ avatar: 'ada.png' })).toBe(true); expect(m.isScopedScriptsAllowed()).toBe(false);
        expect(m.isPresetScriptsAllowed('openai', 'Selected')).toBe(true); expect(m.isPresetScriptsAllowed('__proto__', 'Selected')).toBe(false);
        const detached = m.getRegexScripts(); detached[0].replaceString = 'changed'; detached[1].placement.length = 0;
        expect(m.getRegexedString('xx', 1)).toBe('zz');
        const denied = frame(snapshot({ presetAllowed: {} })).module; await denied.initialize();
        expect(denied.getRegexScripts()).toHaveLength(2); expect(denied.getRegexScripts({ allowedOnly: true })).toHaveLength(1);
        expect(denied.getRegexedString('x', 1)).toBe('y');
    });
    test.each([true, false])('a parent-vetted selected-card refresh changes scoped rules but retains allowed=%s without persistence', async allowed => {
        const context = { characterId: 0, characters: [{ name: 'Ada', avatar: 'ada.png' }] }, requests = [];
        const value = snapshot({ scripts: [], presetScripts: [], characterAllowed: allowed ? ['ada.png'] : [], scopedScripts: [rule()] });
        const m = install(new EventTarget(), { unsupported, browserContext: true, extensionSettings: {}, regexFromString: utils.regexFromString, getContext: () => context, substituteParams: text => text,
            request: async (...args) => { requests.push(args); return structuredClone(value); } })['/scripts/extensions/regex/engine.js'];
        await m.initialize();
        expect(m.getRegexedString('x', 1)).toBe(allowed ? 'y' : 'x');
        m.replaceScopedScripts(Object.freeze([Object.freeze(rule({ replaceString: 'fresh' }))]));
        expect(m.getRegexedString('x', 1)).toBe(allowed ? 'fresh' : 'x');
        expect(m.getScriptsByType(m.SCRIPT_TYPES.SCOPED)[0].replaceString).toBe('fresh');
        expect(m.isScopedScriptsAllowed(context.characters[0])).toBe(allowed);
        expect(requests).toEqual([['regex.snapshot', {}]]); expect(Object.keys(m)).not.toContain('replaceScopedScripts');
    });
    test('rejects borrowed character/chat state and all native mutations before resource calls', async () => {
        const { module: m, calls } = frame(); await m.initialize();
        const before = calls.length;
        for (const method of ['allowScopedScripts', 'disallowScopedScripts', 'allowPresetScripts', 'disallowPresetScripts']) expect(() => m[method]({ avatar: 'ada.png' })).toThrow('scope confirmation');
        await expect(m.saveScriptsByType([], 0)).rejects.toThrow('native revision'); expect(calls).toHaveLength(before);
        for (const context of [{ characterId: 0 }, { groupId: 'team' }, { chat: [] }]) {
            const bound = frame(snapshot(), context).module; await bound.initialize();
            expect(() => bound.getRegexScripts()).toThrow('not bound');
        }
    });
    test('replaces captures, named groups, match aliases and trim strings with upstream replacement semantics', () => {
        const m = frame().module;
        expect(m.runRegexScript(rule({ findRegex: '/(?<first>a)(b)?/g', replaceString: '$<first>|$2|{{MATCH}}|$0|$$|$&', trimStrings: ['b'] }), 'ab a')).toBe('a||a|a|$$|$& a||a|a|$$|$&');
        expect(m.runRegexScript(rule({ findRegex: '/(a)/g', replaceString: '($1)', trimStrings: ['a'] }), 'a a')).toBe('() ()');
        expect(m.runRegexScript(rule({ findRegex: '/[/', replaceString: 'ignored' }), 'x')).toBe('x');
        expect(m.runRegexScript(rule({ disabled: true }), 'x')).toBe('x');
        expect(m.runRegexScript(null, 'x')).toBe('x');
        expect(m.runRegexScript(rule({ trimStrings: undefined }), 'x')).toBe('y');
    });
    test('fails explicitly only when execution needs an unbound macro context', () => {
        const m = frame().module;
        for (const substituteRegex of [1, 2]) {
            expect(m.runRegexScript(rule({ substituteRegex }), 'x')).toBe('y');
            expect(() => m.runRegexScript(rule({ findRegex: '{{char}}', substituteRegex }), 'x')).toThrow('macro context');
        }
        expect(() => m.runRegexScript(rule({ replaceString: '{{user}}' }), 'x')).toThrow('macro context');
        expect(() => m.runRegexScript(rule({ replaceString: '$0', trimStrings: ['{{char}}'] }), 'x')).toThrow('macro context');
        expect(() => m.runRegexScript(rule({ findRegex: '/(.*)/', replaceString: '$1' }), '{{user}}')).toThrow('macro context');
        expect(m.runRegexScript(rule({ replaceString: '{{user}}' }), 'unmatched')).toBe('unmatched');
        expect(m.runRegexScript(rule({ replaceString: '{{match}}' }), 'x')).toBe('x');
    });
    test('honors placements, depth, edit, markdown/prompt flags and the global enabled switch', async () => {
        const { module: m } = frame(snapshot({ presetScripts: [], scripts: [
            rule({ runOnEdit: true, minDepth: 1, maxDepth: 2 }),
            rule({ findRegex: '/x/g', replaceString: 'M', markdownOnly: true }),
            rule({ findRegex: '/x/g', replaceString: 'P', promptOnly: true }),
            rule({ findRegex: '/x/g', replaceString: 'R', placement: [6] }),
        ] })); await m.initialize();
        expect(m.getRegexedString('x', 1)).toBe('y'); expect(m.getRegexedString('x', 1, { isEdit: true, depth: 1 })).toBe('y');
        expect(m.getRegexedString('x', 1, { depth: 0 })).toBe('x'); expect(m.getRegexedString('x', 1, { depth: 3 })).toBe('x');
        expect(m.getRegexedString('x', 1, { isMarkdown: true })).toBe('M'); expect(m.getRegexedString('x', 1, { isPrompt: true })).toBe('P');
        expect(m.getRegexedString('x', 1, { isMarkdown: true, isEdit: true })).toBe('x');
        expect(m.getRegexedString('x', 6)).toBe('R'); expect(m.getRegexedString('x', 5)).toBe('x');
        expect(m.getRegexedString(null, 1)).toBe(''); expect(m.getRegexedString('x', undefined)).toBe('x');
        const disabled = frame(snapshot({ enabled: false })).module; await disabled.initialize(); expect(disabled.getRegexedString('x', 1)).toBe('x');
    });
});

describe('parent regex read snapshots', () => {
    test('projects only executable fields and scope lists with bounded authenticated GETs and cached replies', async () => {
        const f = fixture(), signal = new AbortController().signal;
        const read = createExtensionResourceReader(f.api, signal);
        const [a, b] = await Promise.all([read('regex.snapshot', {}), read('regex.snapshot', {})]);
        expect(a).toBe(b); expect(a.apiId).toBe('openai'); expect(a.presetName).toBe('Selected');
        expect(a.scripts).toEqual([rule()]); expect(a.presetScripts[0].replaceString).toBe('z');
        expect(a.revision).toBe('regex-1');
        expect(JSON.stringify(a)).not.toMatch(/hidden|opaque|custom_url|api_key/);
        expect(f.calls).toHaveLength(6); expect(f.calls.every(([, init]) => init.signal === signal && Object.keys(init).length === 1)).toBe(true);
        expect(await read('regex.snapshot', {})).toBe(a); expect(f.calls).toHaveLength(6);
        await expect(read('regex.snapshot', { path: '/settings' })).rejects.toThrow('Invalid');
        await expect(read('regex.save', {})).rejects.toThrow('Unsupported'); expect(f.calls).toHaveLength(6);
    });
    test('preserves exact duplicate scope membership and order without granting or normalizing entries', async () => {
        const f = fixture();
        f.document.settings.characterAllowed = ['ada.png', 'other.png', 'ada.png'];
        f.document.settings.presetAllowed = { openai: ['Selected', 'Other', 'Selected'], legacy: ['Legacy', 'Legacy'] };
        const original = structuredClone(f.document);
        const value = await createExtensionResourceReader(f.api)('regex.snapshot', {});
        expect(value.characterAllowed).toEqual(['ada.png', 'other.png', 'ada.png']);
        expect(value.presetAllowed).toEqual({ openai: ['Selected', 'Other', 'Selected'], legacy: ['Legacy', 'Legacy'] });
        expect(f.document).toEqual(original);
    });
    test('keeps unsupported main APIs unbound and supplies no fabricated preset scripts', async () => {
        const f = fixture(); f.settings.typed.main_api = 'textgenerationwebui';
        const value = await createExtensionResourceReader(f.api)('regex.snapshot', {});
        expect(value.apiId).toBeNull(); expect(value.presetName).toBeNull(); expect(value.presetScripts).toEqual([]); expect(f.calls).toHaveLength(4);
    });
    test.each(['regex', 'preset', 'api'])('rejects %s drift and latches failure instead of silently retrying', async drift => {
        const f = fixture(); let reads = 0;
        const read = createExtensionResourceReader(async (...args) => {
            const value = await f.api(...args);
            if (++reads > 3) {
                if (drift === 'regex' && args[0] === '/regex-settings') value.revision = 'new';
                if (drift === 'preset' && args[0].startsWith('/preset-settings/')) value.revision = 'new';
                if (drift === 'api' && args[0] === '/settings') value.typed.main_api = 'novel';
            }
            return value;
        });
        await expect(read('regex.snapshot', {})).rejects.toThrow('changed'); const count = f.calls.length;
        await expect(read('regex.snapshot', {})).rejects.toThrow('changed'); expect(f.calls).toHaveLength(count);
    });
    test('checks abort/session ownership around reads and cached replies', async () => {
        const f = fixture(), abort = new AbortController(); let current = true;
        const read = createExtensionResourceReader(f.api, abort.signal, { isCurrent: () => current }); await read('regex.snapshot', {});
        abort.abort(); await expect(read('regex.snapshot', {})).rejects.toThrow('aborted'); expect(f.calls).toHaveLength(6);
        const replaced = createExtensionResourceReader(async (...args) => { const value = await f.api(...args); current = false; return value; }, undefined, { isCurrent: () => current });
        await expect(replaced('regex.snapshot', {})).rejects.toThrow('replaced');
    });
    test.each([
        f => { f.document.settings.scripts = Array.from({ length: 513 }, () => rule()); },
        f => { f.document.settings.scripts[0].findRegex = 42; },
        f => { f.document.settings.scripts[0].placement = [4]; },
        f => { f.document.settings.scripts[0].trimStrings = [5]; },
        f => { f.document.settings.scripts[0].disabled = 'yes'; },
        f => { f.document.settings.scripts[0].maxDepth = 10001; },
        f => { f.document.settings.scripts[0].substituteRegex = 3; },
        f => { f.document.settings.scripts[0].id = {}; },
        f => { f.document.settings.presetAllowed.openai = 'Selected'; },
        f => { f.document.settings.scripts[0].opaque = 'x'.repeat(1_048_576); },
        f => { f.active.preset.extensions.regex_scripts = {}; },
        f => { f.active.preset.extensions = []; },
        f => { f.active.preset.custom_url = 'x'.repeat(1_048_576); },
    ])('fails closed on malformed/oversized scripts and grants (%#)', async mutate => {
        const f = fixture(); mutate(f); const read = createExtensionResourceReader(f.api);
        await expect(read('regex.snapshot', {})).rejects.toThrow(/Invalid|oversized/);
    });
});

function deferred() {
    let resolve, reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

function sourceFrame({ inspect, save, revoke, manager, enabled = true, diagnostic, value, context } = {}) {
    const calls = [], listeners = new Map();
    const window = { TavernHelper: { getTavernRegexes: () => [] }, addEventListener: (name, callback) => listeners.set(name, callback) };
    const host = {
        browserContext: true, enabled, extensionSettings: {}, unsupported, diagnostic,
        regexFromString: utils.regexFromString, getPresetManager: () => manager, getContext: () => context,
        uuidv4: () => '5bd24cd7-d2cb-445c-8bea-8138613fb51d',
        request: async (operation, args) => {
            calls.push([operation, args]);
            if (operation === 'regex.snapshot') return structuredClone(value ?? snapshot({ revision: 'raw-revision' }));
            if (operation === 'regex.source.inspect') return inspect ? inspect(args) : { revision: 'source-revision' };
            if (operation === 'regex.source.save') return save ? save(args) : { fresh: true, requiresReview: true };
            if (operation === 'regex.source.revoke') return revoke ? revoke(args) : { fresh: true, requiresReview: true };
            if (operation === 'regex.import-raw') return { fresh: true, requiresReview: true, revision: 'imported', ids: args.scripts.map(script => script.id) };
            throw Error(`Unexpected operation: ${operation}`);
        },
    };
    const module = install(window, host)['/scripts/extensions/regex/engine.js'];
    return { module, host, calls, listeners, helper: window.TavernHelper };
}

describe('browser source saveScriptsByType', () => {
    test.each([[0, 'global'], [1, 'character']])('captures raw type %s before awaiting and preserves native and opaque fields', async (scriptType, type) => {
        const gate = deferred(), f = sourceFrame({ inspect: () => gate.promise });
        const scripts = [rule({ id: 'legacy-id', scriptName: '', placement: [0, 6], substituteRegex: 2, opaque: { data: [null, false, 3, 'public'] } })];
        const captured = structuredClone(scripts);
        const pending = f.module.saveScriptsByType(scripts, scriptType);
        scripts[0].id = 'changed'; scripts[0].scriptName = 'changed'; scripts[0].placement.push(1);
        scripts[0].opaque.data[3] = 'changed'; scripts.push(rule());
        gate.resolve({ revision: 'inspected' });
        await expect(pending).resolves.toBeUndefined();
        expect(f.calls).toEqual([
            ['regex.source.inspect', { type }],
            ['regex.source.save', { type, expectedRevision: 'inspected', scripts: captured }],
        ]);
        expect(scripts[0].scriptName).toBe('changed');
        await expect(f.module.saveScriptsByType([], scriptType)).rejects.toThrow(/Do not replay/);
        expect(() => f.helper.getTavernRegexes()).toThrow(/Do not replay/);
        expect(f.calls).toHaveLength(2);
    });

    test.each([0, 1, 2])('saves empty type %s with an undefined caller result', async scriptType => {
        const writes = [], f = sourceFrame({ manager: { async writePresetExtensionField(value) { writes.push(value); return 'not the source return'; } } });
        await expect(f.module.saveScriptsByType([], scriptType)).resolves.toBeUndefined();
        if (scriptType === 2) {
            expect(f.calls).toEqual([]);
            expect(writes).toEqual([{ path: 'regex_scripts', value: [] }]);
        } else expect(f.calls[1][1].scripts).toEqual([]);
    });

    test('delegates detached PRESET data once with manager ownership and read availability until settlement', async () => {
        const gate = deferred(), started = deferred(), writes = [];
        const manager = { writePresetExtensionField(value) { expect(this).toBe(manager); writes.push(value); started.resolve(); return gate.promise; } };
        const f = sourceFrame({ manager }), scripts = [rule({ opaque: { nested: ['source'] } })];
        const pending = f.module.saveScriptsByType(scripts, 2);
        scripts[0].opaque.nested[0] = 'later';
        await started.promise;
        expect(f.helper.getTavernRegexes()).toEqual([]);
        await expect(f.module.saveScriptsByType([], 0)).rejects.toThrow(/already in flight/);
        await expect(f.helper.replaceTavernRegexes([])).rejects.toThrow(/already in flight/);
        expect(() => f.helper.importRawTavernRegex('unused', '{}')).toThrow(/already in flight/);
        gate.resolve({ unrelated: 'manager result' });
        await expect(pending).resolves.toBeUndefined();
        expect(writes).toEqual([{ path: 'regex_scripts', value: [rule({ opaque: { nested: ['source'] } })] }]);
        expect(f.calls).toEqual([]);
        await expect(f.module.saveScriptsByType([], 2)).rejects.toThrow(/Do not replay/);
        expect(writes).toHaveLength(1);
    });

    test('ignores unused scripts and invalid script types without coercion or transport', async () => {
        const f = sourceFrame(), touched = jest.fn(() => { throw Error('unused'); });
        const scripts = Object.defineProperty({}, 'scripts', { get: touched });
        const type = { toString: touched, valueOf: touched };
        const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            for (const value of [-1, '0', undefined, type]) await expect(f.module.saveScriptsByType(scripts, value)).resolves.toBeUndefined();
            expect(warning).toHaveBeenCalledTimes(4);
            expect(touched).not.toHaveBeenCalled(); expect(f.calls).toEqual([]);
            await expect(f.module.saveScriptsByType([], 0)).resolves.toBeUndefined();
        } finally { warning.mockRestore(); }
    });

    test.each([
        ['too many', () => Array.from({ length: 513 }, () => rule())],
        ['bytes', () => [rule({ opaque: 'é'.repeat(524_288) })]],
        ['sparse top-level', () => new Array(1)],
        ['sparse placement', () => [rule({ placement: new Array(1) })]],
        ['sparse opaque', () => [rule({ opaque: new Array(1) })]],
        ['array extra', () => [rule({ placement: Object.assign([1], { extra: true }) })]],
        ['bad native field', () => [rule({ placement: [4] })]],
        ['bad substitution', () => [rule({ substituteRegex: 3 })]],
        ['bad identity', () => [rule({ id: 5 })]],
        ['bad name', () => [rule({ scriptName: null })]],
        ['bad trim', () => [rule({ trimStrings: [false] })]],
        ['bad depth', () => [rule({ maxDepth: 10001 })]],
        ['bad boolean', () => [rule({ disabled: 1 })]],
        ['credential leaf', () => [rule({ opaque: { access_token: 'private' } })]],
        ['credential URL', () => [rule({ opaque: 'https://user:pass@example.invalid/' })]],
        ['nonfinite', () => [rule({ opaque: Infinity })]],
        ['undefined', () => [rule({ opaque: undefined })]],
        ['non-JSON', () => [rule({ opaque: new Date() })]],
        ['symbol', () => [rule({ [Symbol('private')]: 1 })]],
        ['hidden leaf', () => [Object.defineProperty(rule(), 'hidden', { value: 'private' })]],
        ['cycle', () => { const value = rule(); value.opaque = value; return [value]; }],
    ])('rejects %s before effects and leaves a corrected save available', async (_name, input) => {
        const f = sourceFrame();
        await expect(f.module.saveScriptsByType(input(), 0)).rejects.toThrow(/bounded JSON/);
        expect(f.calls).toEqual([]);
        await expect(f.module.saveScriptsByType([], 0)).resolves.toBeUndefined();
    });

    test.each([0, 1, 2])('rejects descriptors and toJSON without executing caller code for type %s', async scriptType => {
        const touched = jest.fn(() => { throw Error('private caller error'); });
        for (const input of [
            [Object.defineProperty(rule(), 'findRegex', { enumerable: true, get: touched })],
            Object.defineProperty([rule()], '0', { enumerable: true, get: touched }),
            [rule({ opaque: Object.defineProperty({}, 'value', { enumerable: true, get: touched }) })],
            [rule({ toJSON: touched })],
        ]) {
            const f = sourceFrame();
            await expect(f.module.saveScriptsByType(input, scriptType)).rejects.toThrow(/bounded JSON/);
            expect(f.calls).toEqual([]);
        }
        expect(touched).not.toHaveBeenCalled();
    });

    test('accepts 512 scripts and an exact 1 MiB native JSON payload', async () => {
        const many = sourceFrame();
        await expect(many.module.saveScriptsByType(Array.from({ length: 512 }, () => rule()), 0)).resolves.toBeUndefined();
        expect(many.calls[1][1].scripts).toHaveLength(512);
        const scripts = [rule({ opaque: '' })];
        scripts[0].opaque = 'x'.repeat(1_048_576 - JSON.stringify(scripts).length);
        const exact = sourceFrame();
        await expect(exact.module.saveScriptsByType(scripts, 1)).resolves.toBeUndefined();
        expect(exact.calls[1][1].scripts).toEqual(scripts);
        scripts[0].opaque += 'x';
        const excess = sourceFrame();
        await expect(excess.module.saveScriptsByType(scripts, 1)).rejects.toThrow(/bounded JSON/);
        expect(excess.calls).toEqual([]);
    });

    test('flushes pending raw imports without publishing a second mutation', async () => {
        const f = sourceFrame(); await f.module.initialize(); f.calls.length = 0;
        expect(f.helper.importRawTavernRegex('Import', JSON.stringify(rule()))).toBe(true);
        await expect(f.module.saveScriptsByType([], 0)).rejects.toThrow(/do not replay/i);
        expect(f.calls.map(([operation]) => operation)).toEqual(['regex.import-raw']);
    });

    test('blocks a source save while a Helper updater is waiting', async () => {
        const gate = deferred(), f = sourceFrame();
        f.host.request = async (operation, args) => {
            f.calls.push([operation, args]);
            if (operation === 'regex.inspect') return { revision: 'helper', regexes: [] };
            throw Error('Must not publish');
        };
        const pending = f.helper.updateTavernRegexesWith(() => gate.promise);
        await expect(f.module.saveScriptsByType([], 0)).rejects.toThrow(/already in flight/);
        f.listeners.get('pagehide')();
        await expect(pending).rejects.toThrow(/do not replay/i);
        gate.resolve([]);
        expect(f.calls.every(([operation]) => operation === 'regex.inspect')).toBe(true);
    });

    test.each(['pagehide', 'freeze', 'disabled'])('%s cancels inspection and fences its late result', async event => {
        const gate = deferred(), started = deferred();
        const f = sourceFrame({ inspect: () => { started.resolve(); return gate.promise; } });
        const pending = f.module.saveScriptsByType([rule()], 1);
        await started.promise;
        if (event === 'disabled') { f.host.enabled = false; gate.resolve({ revision: 'late' }); }
        else f.listeners.get(event)();
        await expect(pending).rejects.toThrow(/no fresh durable receipt/);
        gate.resolve({ revision: 'late' });
        await expect(f.module.saveScriptsByType([], 1)).rejects.toThrow(/Do not replay/);
        expect(f.calls).toEqual([['regex.source.inspect', { type: 'character' }]]);
    });

    test.each([0, 2])('cancels pending publication type %s and ignores late success', async type => {
        const gate = deferred(), started = deferred(), writes = [];
        const f = sourceFrame({
            save: () => { started.resolve(); return gate.promise; },
            manager: { writePresetExtensionField(value) { writes.push(value); started.resolve(); return gate.promise; } },
        });
        const pending = f.module.saveScriptsByType([], type);
        await started.promise; f.listeners.get('freeze')();
        await expect(pending).rejects.toThrow(/no fresh durable receipt/);
        gate.resolve({ fresh: true, requiresReview: true });
        await expect(f.module.saveScriptsByType([], type)).rejects.toThrow(/Do not replay/);
        expect(type === 2 ? writes.length : f.calls.length).toBe(type === 2 ? 1 : 2);
    });

    test.each([
        ['missing revision', { revision: '' }], ['extra revision key', { revision: 'r', extra: true }],
        ['wrong revision', { revision: 1 }], ['missing receipt', undefined],
    ])('retires on invalid inspection: %s', async (_name, value) => {
        const f = sourceFrame({ inspect: () => value });
        await expect(f.module.saveScriptsByType([], 0)).rejects.toThrow(/no fresh durable receipt/);
        await expect(f.module.saveScriptsByType([], 0)).rejects.toThrow(/Do not replay/);
        expect(f.calls).toHaveLength(1);
    });

    test.each([undefined, { fresh: false, requiresReview: true }, { fresh: true, requiresReview: true, revision: 'extra' }])('retires on invalid save receipts without replay (%#)', async value => {
        const f = sourceFrame({ save: () => value });
        await expect(f.module.saveScriptsByType([], 0)).rejects.toThrow(/no fresh durable receipt/);
        await expect(f.module.saveScriptsByType([], 0)).rejects.toThrow(/Do not replay/);
        expect(f.calls).toHaveLength(2);
    });

    test.each(['inspect', 'save', 'preset'])('sanitizes %s failure and diagnostics without unhandled branches or replay', async stage => {
        const fail = () => { throw Error('credential-secret'); };
        const diagnostic = jest.fn(() => { throw Error('diagnostic-secret'); });
        const f = sourceFrame({ [stage]: fail, manager: { writePresetExtensionField: fail }, diagnostic });
        await expect(f.module.saveScriptsByType([], stage === 'preset' ? 2 : 0)).rejects.toThrow(/^Source regex save has no fresh durable receipt/);
        await expect(f.module.saveScriptsByType([], 0)).rejects.toThrow(/Do not replay/);
        expect(diagnostic).toHaveBeenCalledTimes(1);
        expect(diagnostic.mock.calls[0][0]).not.toMatch(/credential-secret|diagnostic-secret/);
        expect(f.calls).toHaveLength(stage === 'preset' ? 0 : stage === 'inspect' ? 1 : 2);
    });

    test.each(['pagehide', 'freeze', 'disabled'])('rejects %s authority before reflecting on caller descriptors', async event => {
        const touched = jest.fn(() => { throw Error('caller getter'); });
        const input = [Object.defineProperty(rule(), 'findRegex', { enumerable: true, get: touched })];
        const f = sourceFrame();
        if (event === 'disabled') f.host.enabled = false;
        else f.listeners.get(event)();
        await expect(f.module.saveScriptsByType(input, 0)).rejects.toThrow(/Do not replay/);
        expect(touched).not.toHaveBeenCalled(); expect(f.calls).toEqual([]);
    });

    test('accepts frozen caller data without normalization and public empty credential leaves', async () => {
        const input = [rule({ id: '', scriptName: '', opaque: { secret: '', token: null, data: 'public' } })];
        Object.freeze(input[0].opaque); Object.freeze(input[0].placement); Object.freeze(input[0]); Object.freeze(input);
        const f = sourceFrame();
        await expect(f.module.saveScriptsByType(input, 0)).resolves.toBeUndefined();
        expect(f.calls[1][1].scripts).toEqual(input);
    });

    test.each(['inspection', 'receipt'])('rejects %s response accessors without executing them', async stage => {
        const touched = jest.fn(() => { throw Error('response secret'); });
        const response = stage === 'inspection'
            ? Object.defineProperty({}, 'revision', { enumerable: true, get: touched })
            : Object.defineProperty({ requiresReview: true }, 'fresh', { enumerable: true, get: touched });
        const f = sourceFrame(stage === 'inspection' ? { inspect: () => response } : { save: () => response });
        await expect(f.module.saveScriptsByType([], 0)).rejects.toThrow(/no fresh durable receipt/);
        expect(touched).not.toHaveBeenCalled();
        await expect(f.module.saveScriptsByType([], 0)).rejects.toThrow(/Do not replay/);
        expect(f.calls).toHaveLength(stage === 'inspection' ? 1 : 2);
    });

    test('retains legacy duplicate or missing identities and opaque JSON keys without prototype mutation', async () => {
        const scripts = [rule(), rule(), { findRegex: '', replaceString: '', placement: [] }];
        scripts[0].opaque = JSON.parse('{"__proto__":{"data":"public"},"constructor":{"data":true}}');
        const f = sourceFrame();
        await expect(f.module.saveScriptsByType(scripts, 0)).resolves.toBeUndefined();
        const saved = f.calls[1][1].scripts;
        expect(saved).toEqual(scripts);
        expect(Object.hasOwn(saved[0].opaque, '__proto__')).toBe(true);
        expect(Object.getPrototypeOf(saved[0].opaque)).toBe(Object.prototype);
        expect(Object.hasOwn(saved[2], 'id')).toBe(false);
    });

    test('handles a publication rejection arriving after owner cancellation', async () => {
        const gate = deferred(), started = deferred();
        const f = sourceFrame({ save: () => { started.resolve(); return gate.promise; } });
        const pending = f.module.saveScriptsByType([], 0);
        await started.promise;
        f.listeners.get('pagehide')();
        await expect(pending).rejects.toThrow(/no fresh durable receipt/);
        gate.reject(Error('late private failure'));
        await Promise.resolve();
        await expect(f.module.saveScriptsByType([], 0)).rejects.toThrow(/Do not replay/);
        expect(f.calls).toHaveLength(2);
    });

    test('keeps independent scope approvals blocked in browser mode', () => {
        const f = sourceFrame();
        for (const name of ['allowScopedScripts', 'allowPresetScripts']) expect(() => f.module[name]()).toThrow(/scope confirmation/);
        expect(f.calls).toEqual([]);
    });
});

describe('source Regex revoke', () => {
    const character = { avatar: 'ada.png' };
    const selected = { characterId: 0, characters: [character] };
    const initialized = async options => {
        const f = sourceFrame(options);
        await f.module.initialize();
        f.calls.length = 0;
        return f;
    };

    test.each(['character', 'preset'])('stages %s removal synchronously and queues one exact managed request', async type => {
        const gate = deferred(), started = deferred();
        const f = await initialized({ context: selected, value: snapshot({ revision: 'initial', scopedScripts: [rule({ id: 'scoped' })] }), revoke: args => { started.resolve(args); return gate.promise; } });
        const before = f.module.getRegexScripts({ allowedOnly: true });
        const result = type === 'character' ? f.module.disallowScopedScripts(character) : f.module.disallowPresetScripts('openai', 'Selected');
        expect(result).toBeUndefined();
        expect(f.calls).toEqual([]);
        expect(type === 'character' ? f.module.isScopedScriptsAllowed(character) : f.module.isPresetScriptsAllowed('openai', 'Selected')).toBe(false);
        const after = f.module.getRegexScripts({ allowedOnly: true });
        expect(after).toEqual(type === 'character' ? before.filter(script => script.id !== 'scoped') : before.filter(script => script.findRegex !== '/y/g'));
        expect(f.module.getRegexScripts({ allowedOnly: false })).toEqual(before);
        const target = type === 'character' ? { type, avatar: 'ada.png' } : { type, apiId: 'openai', presetName: 'Selected' };
        expect(await started.promise).toEqual({ expectedRevision: 'initial', target });
        const flushed = f.module.flushRawImports();
        gate.resolve({ fresh: true, requiresReview: true });
        await expect(flushed).rejects.toThrow(/requires review/);
        expect(f.calls).toEqual([['regex.source.revoke', { expectedRevision: 'initial', target }]]);
        expect(() => f.module.disallowScopedScripts(character)).toThrow(/Do not replay/);
    });

    test('captures avatar and initial revision before the scheduled request', async () => {
        const gate = deferred(), started = deferred(), input = { avatar: 'ada.png' };
        const f = await initialized({ revoke: args => { started.resolve(args); return gate.promise; } });
        expect(f.module.disallowScopedScripts(input)).toBeUndefined();
        input.avatar = 'changed';
        expect(await started.promise).toEqual({ expectedRevision: 'raw-revision', target: { type: 'character', avatar: 'ada.png' } });
        const pending = f.module.flushRawImports(); gate.resolve({ fresh: true, requiresReview: false });
        await expect(pending).resolves.toBeUndefined();
        expect(f.module.isScopedScriptsAllowed(character)).toBe(false);
    });

    test('keeps a fresh native no-op live and permits a later independent revocation', async () => {
        const f = await initialized({ revoke: () => ({ fresh: true, requiresReview: false }) });
        f.module.disallowScopedScripts(character);
        await expect(f.module.flushRawImports()).resolves.toBeUndefined();
        expect(f.module.disallowScopedScripts(character)).toBeUndefined();
        expect(f.module.disallowPresetScripts('openai', 'Selected')).toBeUndefined();
        await expect(f.module.flushRawImports()).resolves.toBeUndefined();
        expect(f.calls.map(([, args]) => args.target.type)).toEqual(['character', 'preset']);
        expect(f.helper.getTavernRegexes()).toEqual([]);
    });

    test('does not mutate or request for falsy identities, missing lists, or absent members', async () => {
        const f = await initialized();
        for (const input of [undefined, null, false, 0, '', {}, { avatar: '' }, { avatar: null }, { avatar: false }, { avatar: 'absent' }]) expect(f.module.disallowScopedScripts(input)).toBeUndefined();
        for (const args of [[undefined, 'Selected'], ['openai', ''], ['', 'Selected'], ['absent', 'Selected'], ['openai', 'absent']]) expect(f.module.disallowPresetScripts(...args)).toBeUndefined();
        await expect(f.module.flushRawImports()).resolves.toBeUndefined();
        expect(f.module.isScopedScriptsAllowed(character)).toBe(true);
        expect(f.module.isPresetScriptsAllowed('openai', 'Selected')).toBe(true);
        expect(f.calls).toEqual([]);
        for (const value of [snapshot({ characterAllowed: undefined, presetAllowed: undefined }), snapshot({ characterAllowed: {}, presetAllowed: { openai: {} } })]) {
            const missing = await initialized({ value });
            expect(missing.module.disallowScopedScripts(character)).toBeUndefined();
            expect(missing.module.disallowPresetScripts('openai', 'Selected')).toBeUndefined();
            await expect(missing.module.flushRawImports()).resolves.toBeUndefined();
            expect(missing.calls).toEqual([]);
        }
    });

    test.each(['character', 'preset'])('splices only the first duplicate %s membership', async type => {
        const f = await initialized({ value: snapshot({ revision: 'duplicates', characterAllowed: ['ada.png', 'ada.png'], presetAllowed: { openai: ['Selected', 'Selected'] } }), revoke: () => ({ fresh: true, requiresReview: false }) });
        const remove = () => type === 'character' ? f.module.disallowScopedScripts(character) : f.module.disallowPresetScripts('openai', 'Selected');
        const allowed = () => type === 'character' ? f.module.isScopedScriptsAllowed(character) : f.module.isPresetScriptsAllowed('openai', 'Selected');
        remove(); expect(allowed()).toBe(true);
        await f.module.flushRawImports();
        remove(); expect(allowed()).toBe(false);
        await f.module.flushRawImports();
        expect(remove()).toBeUndefined();
        expect(f.calls).toHaveLength(2);
    });

    test('rejects unsafe avatar descriptors and identities without invoking accessors or coercion', async () => {
        const touched = jest.fn(() => { throw Error('private caller error'); });
        const f = await initialized();
        for (const input of [
            Object.defineProperty({}, 'avatar', { enumerable: true, get: touched }),
            Object.defineProperty({}, 'avatar', { value: 'ada.png' }),
            Object.create({ avatar: 'ada.png' }),
            { avatar: { toString: touched } },
            { avatar: 'a'.repeat(513) },
        ]) expect(() => f.module.disallowScopedScripts(input)).toThrow(/bounded public source JSON/);
        for (const args of [[{ toString: touched }, 'Selected'], ['openai', { toString: touched }], ['a'.repeat(257), 'Selected'], ['openai', 'a'.repeat(513)]]) expect(() => f.module.disallowPresetScripts(...args)).toThrow(/bounded public source JSON/);
        expect(touched).not.toHaveBeenCalled(); expect(f.calls).toEqual([]);
        f.module.disallowScopedScripts(character);
        await expect(f.module.flushRawImports()).rejects.toThrow(/requires review/);
    });

    test.each(['character', 'preset'])('accepts exact bounded %s strings without normalization', async type => {
        const key = ` ${'x'.repeat(509)}\0 `;
        const apiId = ` ${'a'.repeat(253)}\0 `;
        const f = await initialized({ value: snapshot({ revision: 'r'.repeat(512), characterAllowed: [key], presetAllowed: { [apiId]: [key] } }), revoke: () => ({ fresh: true, requiresReview: false }) });
        expect(key).toHaveLength(512);
        expect(apiId).toHaveLength(256);
        expect(type === 'character' ? f.module.disallowScopedScripts({ avatar: key }) : f.module.disallowPresetScripts(apiId, key)).toBeUndefined();
        await f.module.flushRawImports();
        expect(f.calls).toEqual([['regex.source.revoke', { expectedRevision: 'r'.repeat(512), target: type === 'character' ? { type, avatar: key } : { type, apiId, presetName: key } }]]);
    });

    test.each([undefined, '', 1, 'r'.repeat(513)])('rejects invalid initial revision (%#) before staging', async revision => {
        const f = await initialized({ value: snapshot({ revision }) });
        expect(() => f.module.disallowScopedScripts(character)).toThrow(/bounded public source JSON/);
        expect(f.module.isScopedScriptsAllowed(character)).toBe(true);
        expect(f.calls).toEqual([]);
    });

    test('excludes concurrent mutations while keeping reads and source no-ops available', async () => {
        const gate = deferred(), started = deferred();
        const f = await initialized({ revoke: () => { started.resolve(); return gate.promise; } });
        f.module.disallowScopedScripts(character);
        expect(f.module.disallowScopedScripts(character)).toBeUndefined();
        expect(() => f.module.disallowPresetScripts('openai', 'Selected')).toThrow(/already in flight/);
        await expect(f.module.saveScriptsByType([], 0)).rejects.toThrow(/already in flight/);
        await expect(f.helper.replaceTavernRegexes([])).rejects.toThrow(/already in flight/);
        expect(() => f.helper.importRawTavernRegex('Import', JSON.stringify(rule()))).toThrow(/already in flight/);
        expect(f.helper.getTavernRegexes()).toEqual([]);
        await started.promise;
        const flushed = f.module.flushRawImports(); gate.resolve({ fresh: true, requiresReview: false });
        await expect(flushed).resolves.toBeUndefined();
        expect(f.calls).toHaveLength(1);
    });

    test('rejects revocation during another managed mutation without staging it', async () => {
        const gate = deferred(), started = deferred();
        const f = await initialized({ inspect: () => { started.resolve(); return gate.promise; } });
        const pending = f.module.saveScriptsByType([], 0);
        expect(() => f.module.disallowScopedScripts(character)).toThrow(/already in flight/);
        expect(f.module.isScopedScriptsAllowed(character)).toBe(true);
        await started.promise; f.listeners.get('freeze')();
        await expect(pending).rejects.toThrow(/no fresh durable receipt/);
        gate.resolve({ revision: 'late' });
    });

    test('exposes a flush barrier to later managed requests without recursively flushing its transport', async () => {
        const gate = deferred(), started = deferred(), after = jest.fn();
        const f = await initialized({ revoke: () => { started.resolve(); return gate.promise; } });
        const request = f.host.request;
        f.host.request = async (operation, args) => {
            if (operation !== 'regex.source.revoke' && operation !== 'regex.import-raw') await f.module.flushRawImports();
            if (operation === 'later.managed') return after();
            return request(operation, args);
        };
        f.module.disallowScopedScripts(character);
        const later = f.host.request('later.managed', {});
        await started.promise;
        expect(after).not.toHaveBeenCalled();
        gate.resolve({ fresh: true, requiresReview: false });
        await expect(later).resolves.toBeUndefined();
        expect(after).toHaveBeenCalledTimes(1);
        expect(f.calls).toHaveLength(1);
    });

    test('flushes a pending raw import and never dispatches a second publication', async () => {
        const f = await initialized();
        expect(f.helper.importRawTavernRegex('Import', JSON.stringify(rule()))).toBe(true);
        expect(f.module.disallowScopedScripts(character)).toBeUndefined();
        await expect(f.module.flushRawImports()).rejects.toThrow(/do not replay/i);
        expect(f.calls.map(([operation]) => operation)).toEqual(['regex.import-raw']);
        expect(() => f.module.disallowPresetScripts('openai', 'Selected')).toThrow(/Do not replay/);
    });

    test.each(['pagehide', 'freeze', 'disabled'])('%s before dispatch cancels queued revocation without transport', async event => {
        const f = await initialized();
        f.module.disallowScopedScripts(character);
        if (event === 'disabled') f.host.enabled = false;
        else f.listeners.get(event)();
        await expect(f.module.flushRawImports()).rejects.toThrow(/do not replay/i);
        expect(f.calls).toEqual([]);
        expect(() => f.module.disallowScopedScripts(character)).toThrow(/Do not replay/);
    });

    test.each(['pagehide', 'freeze', 'disabled'])('%s cancels pending persistence and fences late success', async event => {
        const gate = deferred(), started = deferred();
        const f = await initialized({ revoke: () => { started.resolve(); return gate.promise; } });
        f.module.disallowPresetScripts('openai', 'Selected');
        const flushed = f.module.flushRawImports();
        await started.promise;
        if (event === 'disabled') { f.host.enabled = false; gate.resolve({ fresh: true, requiresReview: false }); }
        else f.listeners.get(event)();
        await expect(flushed).rejects.toThrow(/do not replay/i);
        gate.resolve({ fresh: true, requiresReview: false });
        expect(() => f.module.disallowScopedScripts(character)).toThrow(/Do not replay/);
        expect(f.calls).toHaveLength(1);
    });

    test.each([
        undefined, null, { fresh: false, requiresReview: true }, { fresh: true },
        { fresh: true, requiresReview: 1 }, { fresh: true, requiresReview: true, extra: true },
        Object.defineProperty({ fresh: true, requiresReview: true }, 'hidden', { value: true }),
        Object.assign({ fresh: true, requiresReview: false }, { [Symbol('extra')]: true }),
    ])('retires on malformed or nonfresh receipts without replay (%#)', async receipt => {
        const f = await initialized({ revoke: () => receipt });
        f.module.disallowScopedScripts(character);
        await expect(f.module.flushRawImports()).rejects.toThrow(/no fresh durable receipt/);
        expect(() => f.module.disallowPresetScripts('openai', 'Selected')).toThrow(/Do not replay/);
        await expect(f.module.flushRawImports()).rejects.toThrow(/do not replay/i);
        expect(f.calls).toHaveLength(1);
    });

    test.each(['fresh', 'requiresReview'])('rejects receipt %s accessors without invoking them', async key => {
        const touched = jest.fn(() => { throw Error('response secret'); });
        const receipt = Object.defineProperty({ fresh: true, requiresReview: true }, key, { enumerable: true, get: touched });
        const f = await initialized({ revoke: () => receipt });
        f.module.disallowScopedScripts(character);
        await expect(f.module.flushRawImports()).rejects.toThrow(/no fresh durable receipt/);
        expect(touched).not.toHaveBeenCalled(); expect(f.calls).toHaveLength(1);
    });

    test('sanitizes transport errors and throwing diagnostics without replay', async () => {
        const diagnostic = jest.fn(() => { throw Error('diagnostic-secret'); });
        const f = await initialized({ revoke: () => { throw Error('credential-secret'); }, diagnostic });
        f.module.disallowScopedScripts(character);
        await expect(f.module.flushRawImports()).rejects.toThrow(/^Source regex revocation has no fresh durable receipt/);
        expect(diagnostic).toHaveBeenCalledTimes(1);
        expect(diagnostic.mock.calls[0][0]).not.toMatch(/credential-secret|diagnostic-secret/);
        expect(() => f.module.disallowScopedScripts(character)).toThrow(/Do not replay/);
        expect(f.calls).toHaveLength(1);
    });

    test('observes late rejection after cancellation without publication replay', async () => {
        const gate = deferred(), started = deferred();
        const f = await initialized({ revoke: () => { started.resolve(); return gate.promise; } });
        f.module.disallowScopedScripts(character);
        const flushed = f.module.flushRawImports(); await started.promise;
        f.listeners.get('freeze')();
        await expect(flushed).rejects.toThrow(/do not replay/i);
        gate.reject(Error('late private failure'));
        await Promise.resolve();
        expect(() => f.module.disallowScopedScripts(character)).toThrow(/Do not replay/);
        expect(f.calls).toHaveLength(1);
    });

    test('rejects a waiting managed continuation after changed persistence instead of dispatching it', async () => {
        const gate = deferred(), started = deferred(), continuation = jest.fn();
        const f = await initialized({ revoke: () => { started.resolve(); return gate.promise; } });
        f.module.disallowScopedScripts(character);
        const later = f.module.flushRawImports().then(continuation);
        await started.promise;
        gate.resolve({ fresh: true, requiresReview: true });
        await expect(later).rejects.toThrow(/requires review/);
        expect(continuation).not.toHaveBeenCalled();
        expect(f.calls).toHaveLength(1);
    });

    test('ignores unrelated caller accessors and accepts frozen characters without changing them', async () => {
        const touched = jest.fn(() => { throw Error('unused secret'); });
        const input = Object.freeze(Object.defineProperty({ avatar: 'ada.png', toJSON: touched }, 'unused', { get: touched }));
        const f = await initialized({ revoke: () => ({ fresh: true, requiresReview: false }) });
        expect(f.module.disallowScopedScripts(input)).toBeUndefined();
        await f.module.flushRawImports();
        expect(input.avatar).toBe('ada.png');
        expect(touched).not.toHaveBeenCalled();
        expect(f.calls[0][1].target).toEqual({ type: 'character', avatar: 'ada.png' });
    });

    test.each(['pagehide', 'freeze', 'disabled'])('rejects %s authority before inspecting the character', async event => {
        const touched = jest.fn(() => { throw Error('caller secret'); });
        const input = Object.defineProperty({}, 'avatar', { enumerable: true, get: touched });
        const f = await initialized();
        if (event === 'disabled') f.host.enabled = false;
        else f.listeners.get(event)();
        expect(() => f.module.disallowScopedScripts(input)).toThrow(/Do not replay/);
        expect(() => f.module.disallowPresetScripts({ toString: touched }, 'Selected')).toThrow(/Do not replay/);
        expect(touched).not.toHaveBeenCalled(); expect(f.calls).toEqual([]);
    });
});
