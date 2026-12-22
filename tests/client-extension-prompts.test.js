import fs from 'node:fs';
import ts from 'typescript';
import { describe, expect, test } from '@jest/globals';
function load(file) {
    const base = file.startsWith('extension-runtime/') ? '../src/headless/' : '../client/lib/';
    const source = fs.readFileSync(new URL(`${base}${file}.ts`, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 } });
    const exports = {}; new Function('exports', outputText)(exports); return exports;
}
const { installExtensionScript } = load('extension-runtime/script');
const { createExtensionPromptCollector } = load('extension-prompts');
const entry = { value: 'Injected {{char}}', position: 1, depth: 0, scan: true, role: 0 };
const frame = (enabled, options = {}) => installExtensionScript({}, { promptInjectionEnabled: enabled, utils: {}, unsupported(name) { throw Error(name); }, ...options });
describe('extension prompt registry and native capture', () => {
    test('keeps one mutable source registry, source coercions/defaults and direct deletion', async () => {
        const module = frame(true), registry = module.extension_prompts;
        expect(module.setExtensionPrompt('a', 123, '1', '5', 1, null)).toBeUndefined();
        expect(registry.a).toEqual({ value: '123', position: 1, depth: 5, scan: true, role: 0, filter: null });
        registry.a.value = 'Edited'; registry.b = { ...entry };
        delete registry.a;
        expect(module.extension_prompts).toBe(registry);
        expect(await module.collectExtensionPrompts()).toEqual({ b: entry });
        expect(Object.keys(module)).not.toContain('collectExtensionPrompts');
        expect(() => module.setExtensionPrompt('__proto__', 'x', 1, 0)).toThrow('key');
        expect(() => Object.setPrototypeOf(registry, {})).toThrow('prototypes');
    });
    test('source unblocking removes only temporary World Info entries without evaluating filters or replacing the registry', async () => {
        let filtered = false;
        const module = frame(true), registry = module.extension_prompts;
        for (const key of ['customDepthWI', 'customDepthWI_0_0', 'customDepthWIlegacy', 'customWIOutlet_', 'customWIOutlet_reviewed', 'customWIOutlet', 'keep_customDepthWI', '2_floating_prompt']) {
            module.setExtensionPrompt(key, key, 1, 0, false, 0, () => { filtered = true; return true; });
        }
        expect(Object.keys(module)).not.toContain('flushWorldInfoInjections');
        module.flushWorldInfoInjections();
        expect(module.extension_prompts).toBe(registry);
        expect(Object.keys(registry)).toEqual(['customWIOutlet', 'keep_customDepthWI', '2_floating_prompt']);
        expect(filtered).toBe(false);
        module.flushWorldInfoInjections();
        expect(Object.keys(registry)).toEqual(['customWIOutlet', 'keep_customDepthWI', '2_floating_prompt']);
        expect(await module.collectExtensionPrompts()).toMatchObject({ '2_floating_prompt': { value: '2_floating_prompt' } });
    });
    test('a retired owner cannot clear pending World Info injections', () => {
        let active = true;
        const module = frame(true, { browserDataEnabled: true, isManagedBrowserActive: () => active });
        module.setExtensionPrompt('customDepthWI_1_0', 'Retained', 1, 0);
        active = false;
        expect(() => module.flushWorldInfoInjections()).toThrow('owner');
        active = true;
        expect(module.extension_prompts.customDepthWI_1_0.value).toBe('Retained');
    });
    test('read-only frames can complete no-op source cleanup without granting prompt injection', () => {
        const module = frame(false);
        module.flushWorldInfoInjections();
        expect(Object.keys(module.extension_prompts)).toEqual([]);
        expect(() => module.setExtensionPrompt('customDepthWI_1_0', 'Denied', 1, 0)).toThrow('not bound');
    });
    test('resolves async and sync filters once in sorted key order and snapshots before awaits', async () => {
        const module = frame(true), calls = [];
        module.setExtensionPrompt('b', 'keep', 1, 0, false, 1, async () => { calls.push('b'); return true; });
        module.setExtensionPrompt('a', 'omit', 1, 0, false, 0, () => { calls.push('a'); module.extension_prompts.b.value = 'later'; return false; });
        expect(await module.collectExtensionPrompts()).toEqual({ b: { value: 'keep', position: 1, depth: 0, scan: false, role: 1 } });
        expect(calls).toEqual(['a', 'b']);
        module.setExtensionPrompt('error', 'x', 1, 0, false, 0, () => { throw Error('predicate failed'); });
        await expect(module.collectExtensionPrompts()).rejects.toThrow('predicate failed');
    });
    test('named queries await source truthiness, preserve whitespace and expand only included current values', async () => {
        const expanded = [], calls = [];
        const module = frame(true, { browserMacros: { substituteParams(value) { expanded.push(value); return value.replace('{{char}}', 'Ada'); } } });
        expect(await module.getExtensionPromptByName()).toBe('');
        expect(await module.getExtensionPromptByName('missing')).toBe('');
        expect(module.getExtensionPromptMaxDepth()).toBe(10000);
        module.setExtensionPrompt('named', 'Before', -1, 10000, false, 2, async function () {
            calls.push(this === module.extension_prompts.named);
            await Promise.resolve(); this.value = '  After {{char}}  '; return 'source truthy';
        });
        expect(await module.getExtensionPromptByName('named')).toBe('  After Ada  ');
        expect(calls).toEqual([true]); expect(expanded).toEqual(['  After {{char}}  ']);
        module.extension_prompts.named.filter = async () => false;
        expect(await module.getExtensionPromptByName('named')).toBe('');
        module.extension_prompts.named.filter = async () => { throw Error('Named predicate rejected'); };
        await expect(module.getExtensionPromptByName('named')).rejects.toThrow('Named predicate rejected');
        expect(expanded).toHaveLength(1);
        delete module.extension_prompts.named;
        expect(await module.getExtensionPromptByName('named')).toBe('');
    });
    test('collection binds predicates to original source entries but retains pre-await generation data', async () => {
        const module = frame(true);
        let owner;
        module.setExtensionPrompt('bound', 'Captured', 1, 0, false, 0, async function () {
            owner = this; await Promise.resolve(); this.value = 'Later'; return true;
        });
        expect(await module.collectExtensionPrompts()).toEqual({ bound: { value: 'Captured', position: 1, depth: 0, scan: false, role: 0 } });
        expect(owner).toBe(module.extension_prompts.bound);
        expect(await module.getExtensionPromptByName('bound')).toBe('Later');
    });
    test('named queries fence ownership before key coercion and after suspended predicates', async () => {
        let active = true, finish, coerced = 0, expanded = 0;
        const module = frame(true, { browserDataEnabled: true, isManagedBrowserActive: () => active,
            browserMacros: { substituteParams() { expanded++; return 'Must not expand'; } } });
        module.setExtensionPrompt('pending', '{{incvar::must_not_run}}', 1, 0, false, 0, () => new Promise(resolve => { finish = resolve; }));
        const pending = module.getExtensionPromptByName('pending');
        active = false; finish(true);
        await expect(pending).rejects.toThrow('owner is no longer active');
        await expect(module.getExtensionPromptByName({ toString() { coerced++; return 'pending'; } })).rejects.toThrow('owner is no longer active');
        expect(coerced).toBe(0); expect(expanded).toBe(0);
    });
    test('named queries reject mutated oversized entries before macro expansion', async () => {
        const expanded = [];
        const module = frame(true, { browserMacros: { substituteParams(value) { expanded.push(value); return value; } } });
        module.setExtensionPrompt('bad', 'Initially valid', 1, 0);
        module.extension_prompts.bad.depth = -1;
        await expect(module.getExtensionPromptByName('bad')).rejects.toThrow('Invalid');
        module.extension_prompts.bad.depth = 0;
        module.extension_prompts.bad.filter = async function () { this.value = 'x'.repeat(65537); return true; };
        await expect(module.getExtensionPromptByName('bad')).rejects.toThrow('oversized');
        expect(expanded).toEqual([]);
    });
    test('positional queries select source position/depth/role and expand one sorted trimmed result', async () => {
        const expanded = [], calls = [];
        const module = frame(true, { browserMacros: { substituteParams(value) { expanded.push(value); return value.replaceAll('{{char}}', 'Ada'); } } });
        const add = (key, value, position = 0, depth = 0, role = 0) => module.setExtensionPrompt(key, value, position, depth, false, role, async function () {
            expect(this).toBe(module.extension_prompts[key]); calls.push(key); await Promise.resolve(); return true;
        });
        add('z', '  Second {{char}}  '); add('a', '  First {{char}}  ');
        add('chat', 'History', 1); add('depth', 'Deep', 0, 2); add('role', 'User', 0, 0, 1); add('empty', '');
        expect(await module.getExtensionPrompt('0', 0, '|', 0)).toBe('|First Ada|Second Ada|');
        expect(calls).toEqual(['a', 'z']); expect(expanded).toEqual(['|First {{char}}|Second {{char}}|']);
        expect(await module.getExtensionPrompt(1, undefined, '\n', undefined, false)).toBe('History');
        expect(await module.getExtensionPrompt(0, 2, '', 0)).toBe('Deep');
        expect(await module.getExtensionPrompt(0, 0, '/', 1, false)).toBe('User');
        expect(await module.getExtensionPrompt()).toBe('\nFirst Ada\nDeep\nUser\nSecond Ada\n');
        expect(await module.getExtensionPrompt(2)).toBe('');
        expect(expanded).toHaveLength(5);
    });
    test('positional queries await predicate truthiness, retain current values and propagate rejection without macros', async () => {
        const expanded = [], calls = [];
        const module = frame(true, { browserMacros: { substituteParams(value) { expanded.push(value); return value; } } });
        module.setExtensionPrompt('a', 'Before', 0, 0, false, 0, async function () {
            calls.push('a'); await Promise.resolve(); this.value = '  Current  '; return 'truthy';
        });
        module.setExtensionPrompt('b', 'Excluded', 0, 0, false, 0, async () => { calls.push('b'); await Promise.resolve(); return false; });
        expect(await module.getExtensionPrompt()).toBe('\nCurrent\n'); expect(calls).toEqual(['a', 'b']);
        module.extension_prompts.a.filter = async () => { throw Error('positional predicate failed'); };
        await expect(module.getExtensionPrompt()).rejects.toThrow('positional predicate failed');
        expect(calls).toEqual(['a', 'b']); expect(expanded).toEqual(['\nCurrent\n']);
    });
    test('positional queries preserve separator edges, empty joins and post-predicate current-entry validation', async () => {
        const expanded = [], module = frame(true, { browserMacros: { substituteParams(value) { expanded.push(value); return value; } } });
        module.setExtensionPrompt('a', '|already|', 0, 0);
        expect(await module.getExtensionPrompt(0, undefined, '|')).toBe('|already|');
        module.extension_prompts.a.value = '  ';
        expect(await module.getExtensionPrompt()).toBe('');
        expect(expanded).toEqual(['|already|']);
        module.extension_prompts.a.filter = async function () { this.value = 'x'.repeat(65_537); return true; };
        await expect(module.getExtensionPrompt()).rejects.toThrow('extension prompt');
        expect(expanded).toEqual(['|already|']);
    });
    test('positional queries fence ownership before argument coercion and after suspended predicates', async () => {
        let active = true, release, calls = 0, expansions = 0;
        const module = frame(true, { browserDataEnabled: true, isManagedBrowserActive: () => active,
            browserMacros: { substituteParams(value) { expansions++; return value; } } });
        module.setExtensionPrompt('a', 'Awaited', 0, 0, false, 0, () => new Promise(resolve => { release = resolve; }));
        module.setExtensionPrompt('b', 'Later', 0, 0, false, 0, () => { calls++; return true; });
        const pending = module.getExtensionPrompt(); active = false; release(true);
        await expect(pending).rejects.toThrow('no longer active');
        await expect(module.getExtensionPrompt({ valueOf() { throw Error('must not coerce'); } })).rejects.toThrow('no longer active');
        expect(calls).toBe(0); expect(expansions).toBe(0);
    });
    test('positional queries reject oversized separators and exact UTF-8 aggregate overflow before macro effects', async () => {
        let expansions = 0;
        const module = frame(true, { browserMacros: { substituteParams(value) { expansions++; return value; } } });
        await expect(module.getExtensionPrompt(0, undefined, 'x'.repeat(65_537))).rejects.toThrow('separator');
        await expect(module.getExtensionPrompt(0, undefined, null)).rejects.toThrow('separator');
        for (let index = 0; index < 8; index++) module.setExtensionPrompt(`key-${index}`, 'é'.repeat(65_536), 0, 0);
        const boundary = await module.getExtensionPrompt(0, undefined, '', undefined, false);
        expect(Buffer.byteLength(boundary)).toBe(1_048_576); expect(expansions).toBe(1);
        await expect(module.getExtensionPrompt()).rejects.toThrow('exceeds 1 MiB');
        expect(expansions).toBe(1);
    });
    test('rejects unsupported hosts and malformed, nested-mutated or oversized entries', async () => {
        const unbound = frame(false);
        expect(Object.keys(unbound.extension_prompts)).toEqual([]);
        expect(() => unbound.setExtensionPrompt('a', 'x', 1, 0)).toThrow('not bound');
        expect(() => { unbound.extension_prompts.a = entry; }).toThrow('not bound');
        const module = frame(true);
        for (const changed of [{ depth: -1 }, { depth: 10001 }, { role: 9 }, { position: 3 }, { filter: 'code' }, { value: 'x'.repeat(65537) }]) expect(() => { module.extension_prompts.a = { ...entry, ...changed }; }).toThrow('Invalid');
        module.extension_prompts.a = { ...entry }; module.extension_prompts.a.depth = -1;
        await expect(module.collectExtensionPrompts()).rejects.toThrow('Invalid');
        delete module.extension_prompts.a;
        for (let i = 0; i < 128; i++) module.extension_prompts[String(i)] = { ...entry };
        expect(() => module.setExtensionPrompt('overflow', 'x', 1, 0)).toThrow('key');
        module.extension_prompts['0'].value = 'x'.repeat(65536);
        for (let i = 1; i < 20; i++) module.extension_prompts[String(i)].value = 'x'.repeat(65536);
        await expect(module.collectExtensionPrompts()).rejects.toThrow('1 MiB');
    });
    test('cancellation stops suspended source predicates before later filters or returned data', async () => {
        const module = frame(true), controller = new AbortController();
        let finish, later = 0;
        module.setExtensionPrompt('a', 'Suspended source prompt', 1, 0, false, 0, () => new Promise(resolve => { finish = resolve; }));
        module.setExtensionPrompt('b', 'Later source prompt', 1, 0, false, 0, () => { later++; return true; });
        const pending = module.collectExtensionPrompts(controller.signal);
        controller.abort(); finish(true);
        await expect(pending).rejects.toThrow('cancelled');
        expect(later).toBe(0);
        await expect(module.collectExtensionPrompts(controller.signal)).rejects.toThrow('cancelled');
        expect(later).toBe(0);
    });
    test('lost browser ownership fences late predicates and rejects mutations before caller coercion', async () => {
        let active = true, finish, later = 0, coerced = 0;
        const module = frame(true, { browserDataEnabled: true, isManagedBrowserActive: () => active });
        module.setExtensionPrompt('a', 'Suspended source prompt', 1, 0, false, 0, () => new Promise(resolve => { finish = resolve; }));
        module.setExtensionPrompt('b', 'Later source prompt', 1, 0, false, 0, () => { later++; return true; });
        const pending = module.collectExtensionPrompts();
        active = false; finish(false);
        await expect(pending).rejects.toThrow('owner is no longer active');
        expect(later).toBe(0);
        expect(() => module.setExtensionPrompt('x', { toString() { coerced++; return 'Stale write'; } }, 1, 0)).toThrow('owner is no longer active');
        expect(() => { delete module.extension_prompts.b; }).toThrow('owner is no longer active');
        expect(coerced).toBe(0);
    });
    test('parent collector rejects duplicate keys and aborts capture when a source closes, without retry', async () => {
        const collector = createExtensionPromptCollector(), a = new AbortController(), b = new AbortController();
        let calls = 0;
        collector.register(async () => { calls++; return { a: entry }; }, a.signal);
        expect(await collector.collect()).toEqual({ a: entry });
        collector.register(async () => ({ a: entry }), b.signal);
        await expect(collector.collect()).rejects.toThrow('same key');
        a.abort(); expect(await collector.collect()).toEqual({ a: entry }); b.abort();
        expect(await collector.collect()).toEqual({}); expect(calls).toBe(2);
        let finish; const c = new AbortController();
        collector.register(() => new Promise(resolve => { finish = resolve; }), c.signal);
        const pending = collector.collect(); await expect(collector.collect()).rejects.toThrow('in progress');
        c.abort(); finish({ c: entry }); await expect(pending).rejects.toThrow('changed');
        collector.dispose(); await expect(collector.collect()).rejects.toThrow('unavailable');
    });
});
