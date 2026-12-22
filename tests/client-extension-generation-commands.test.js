import fs from 'node:fs';
import ts from 'typescript';
import { parseHTML } from 'linkedom';
import Fuse from 'fuse.js';
import jquery from 'jquery';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

function load(relative) {
    const source = fs.readFileSync(new URL(relative, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const exports = {};
    new Function('exports', outputText)(exports);
    return exports;
}
const { installExtensionCompatibility } = load('../src/headless/extension-runtime/compatibility.ts');
const { installExtensionRuntime } = load('../src/headless/extension-runtime/core.ts');
const { installExtensionScript } = load('../src/headless/extension-runtime/script.ts');

function fixture({ chatVariables = {}, globalVariables = {}, character = null, failAt, error, sourceBound = true, variablesBound = true, forceSave } = {}) {
    const { window, document } = parseHTML('<html><body><form id="send_form"><textarea id="send_textarea">Retained draft</textarea></form></body></html>');
    window.location = { href: 'https://generation.invalid/' };
    document.implementation = { createHTMLDocument: () => parseHTML('<html><head></head><body></body></html>').document };
    window.jQuery = jquery(window); window.parent = window;
    const events = [], generations = [], stops = [], lookups = [], toasts = [], errors = [], warnings = [], reads = [];
    window.console = { ...console, error: (...args) => errors.push(args), warn: (...args) => warnings.push(args) };
    const input = document.getElementById('send_textarea');
    input.addEventListener('input', event => events.push(['input', event.target.value, event.bubbles]));
    document.getElementById('send_form').addEventListener('input', event => events.push(['form', event.target.value, event.bubbles]));
    const unsupported = name => { throw Error(`Unsupported: ${name}`); };
    const core = installExtensionRuntime(window, { unsupported, clean: value => value, diagnostic: failure => { throw failure; } }, {}, 'en-US');
    window.toastr = { error: (...args) => toasts.push(args) };
    async function control(name) {
        events.push([`${name}:start`]);
        await Promise.resolve();
        if (failAt === name) throw error;
        events.push([`${name}:end`]);
    }
    const script = installExtensionScript(window, { unsupported, utils: core.utils, eventSource: { emit: async (...args) => events.push(args) }, events: { GENERATION_STOPPED: 'generation_stopped' } });
    const sourceGeneration = {
        assertActive() {},
        isGenerating: () => false,
        async generate(type, options) { generations.push([type, options]); return 'Ordinary result'; },
        stopGeneration: () => script.stopGeneration(),
        deactivateSendButtons: () => control('lock'),
        activateSendButtons: () => control('unlock'),
        flushEphemeralStoppingStrings: () => control('flush'),
        async addEphemeralStoppingString(value) {
            events.push(['stop:start', value]);
            await Promise.resolve();
            if (failAt === 'stop') throw error;
            stops.push(value); events.push(['stop:end', value]);
        },
        async findCharacter(name) {
            lookups.push(name); events.push(['find', name]);
            await Promise.resolve();
            if (failAt === 'find') throw error;
            return character;
        },
        async generateQuietPrompt(params) {
            generations.push(['quiet', params]); events.push(['generate', 'quiet']);
            if (failAt === 'generate') throw error;
            return 'Quiet result';
        },
        async generateRaw(params) {
            generations.push(['raw', params]); events.push(['generate', 'raw']);
            if (failAt === 'generate') throw error;
            return 'Raw result';
        },
    };
    const host = { unsupported, utils: core.utils, i18n: core.i18n,
        browserDataEnabled: !!forceSave, forceSave,
        clean: value => value,
        popup: { POPUP_TYPE: { TEXT: 1 }, POPUP_RESULT: { AFFIRMATIVE: 1 }, Popup: class { async show() { return 2; } } },
        sourceGeneration: sourceBound ? sourceGeneration : undefined,
        getContext: () => ({}),
        readVariables: variablesBound ? scope => { reads.push(scope); return scope === 'chat' ? chatVariables : globalVariables; } : undefined,
        request: () => { throw Error('Generation commands must not bypass the approved source facade'); },
    };
    const modules = installExtensionCompatibility(window, host);
    return { window, document, input, events, generations, stops, lookups, toasts, errors, warnings, reads, host, script, modules,
        commands: modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands };
}

let globals;
beforeEach(() => { globals = Object.getOwnPropertyDescriptors(globalThis); });
afterEach(() => {
    for (const key of Reflect.ownKeys(globalThis)) if (!Object.hasOwn(globals, key)) delete globalThis[key];
    Object.defineProperties(globalThis, globals);
});

const cleared = [['input', '', true], ['form', '', true]];
const cleanup = [['unlock:start'], ['unlock:end'], ['flush:start'], ['flush:end']];
const providerError = observation => Object.assign(Error('Provider rejected the request'), { code: 'provider', observation });

describe('browser /forcesave', () => {
    test.each(['success', 'failure', 'cancel'])('requires an acknowledged save before the toast: %s', async outcome => {
        let resolve, reject;
        const pending = new Promise((done, fail) => { resolve = done; reject = fail; });
        const forceSave = jest.fn(() => pending), { commands, window } = fixture({ forceSave });
        const success = window.toastr.success = jest.fn();
        const controller = new AbortController();
        const result = commands.forcesave.callback({ _abortController: controller.signal });
        expect(success).not.toHaveBeenCalled();
        if (outcome === 'cancel') controller.abort();
        if (outcome === 'failure') reject(Error('Settings changed')); else resolve();
        if (outcome === 'success') {
            await expect(result).resolves.toBe('');
            expect(success).toHaveBeenCalledWith('Chat and settings saved.');
        } else {
            await expect(result).rejects.toThrow(outcome === 'failure' ? 'Settings changed' : 'cancelled');
            expect(success).not.toHaveBeenCalled();
        }
        expect(forceSave).toHaveBeenCalledTimes(1);
    });
});

describe('approved browser source /stop', () => {
    test.each(['stop', 'generate-stop'])('%s preserves the real source controller and unscoped event contract', name => {
        const view = fixture();
        const controller = new AbortController();
        view.script.setExternalAbortController(controller);
        expect(view.commands[name].callback()).toBe('true');
        expect(controller.signal.aborted).toBe(true);
        expect(controller.signal.reason).toBe('Clicked stop button');
        expect(view.commands[name].callback()).toBe('true');
        view.script.setExternalAbortController(null);
        expect(view.commands[name].callback()).toBe('false');
        expect(view.events).toEqual([['generation_stopped'], ['generation_stopped'], ['generation_stopped']]);
        expect(view.input.value).toBe('Retained draft');
        expect(view.generations).toEqual([]);
    });
    test('rejects absent browser authority instead of cancelling the selected native chat', () => {
        const view = fixture({ sourceBound: false });
        expect(() => view.commands.stop.callback()).toThrow('approved browser source controller is not bound');
        expect(view.events).toEqual([]);
    });
});
describe('approved browser /trigger scheduling', () => {
    afterEach(() => jest.useRealTimers());
    test.each([false, true])('returns an empty pipe and preserves await=%s generation ordering', async awaitGeneration => {
        jest.useFakeTimers();
        const view = fixture();
        let finish, settled = false;
        const generated = new Promise(resolve => { finish = resolve; });
        view.host.sourceGeneration.generate = async (type, options) => { view.generations.push([type, options]); await generated; };
        const work = view.commands.trigger.callback({ await: String(awaitGeneration) }, '').then(value => { settled = true; return value; });
        await Promise.resolve();
        expect(settled).toBe(!awaitGeneration); expect(view.input.value).toBe('Retained draft');
        await jest.advanceTimersByTimeAsync(101);
        expect(view.events).toEqual(cleared); expect(view.generations).toEqual([]);
        await jest.advanceTimersByTimeAsync(100);
        expect(view.generations).toEqual([['normal', { force_chid: undefined, signal: expect.any(AbortSignal) }]]);
        expect(settled).toBe(!awaitGeneration);
        finish(); await expect(work).resolves.toBe('');
    });
    test('waits for the current generation and clears the draft only after unlocking', async () => {
        jest.useFakeTimers(); const view = fixture(); let busy = true;
        view.host.sourceGeneration.isGenerating = () => busy;
        const work = view.commands.trigger.callback({ await: 'true' }, 'ignored in character chat');
        await jest.advanceTimersByTimeAsync(501); expect(view.input.value).toBe('Retained draft'); expect(view.generations).toEqual([]);
        busy = false; await jest.advanceTimersByTimeAsync(200); await expect(work).resolves.toBe('');
        expect(view.events).toEqual(cleared); expect(view.generations).toHaveLength(1);
    });
    test('busy timeout warns without clearing input or dispatching', async () => {
        jest.useFakeTimers(); const view = fixture(); view.window.toastr.warning = (...args) => view.toasts.push(args);
        view.host.sourceGeneration.isGenerating = () => true;
        const work = view.commands.trigger.callback({ await: 'on' }, '');
        await jest.advanceTimersByTimeAsync(10101); await expect(work).resolves.toBe('');
        expect(view.toasts).toEqual([['Cannot run /trigger command while the reply is being generated.']]);
        expect(view.input.value).toBe('Retained draft'); expect(view.events).toEqual([]); expect(view.generations).toEqual([]);
    });
    test.each(['pagehide', 'freeze', 'owner', 'root', 'cancel'])('fences %s during delayed dispatch without generation or replay', async mode => {
        jest.useFakeTimers(); const view = fixture(), abort = new view.modules['/scripts/slash-commands/SlashCommandAbortController.js'].SlashCommandAbortController();
        const work = view.commands.trigger.callback({ await: 'true', _abortController: abort }, '');
        const failure = expect(work).rejects.toThrow(/retired|replaced|owner/);
        await jest.advanceTimersByTimeAsync(101);
        if (mode === 'owner') view.host.sourceGeneration.assertActive = () => { throw Error('owner retired'); };
        else if (mode === 'root') view.document.documentElement.replaceWith(view.document.createElement('html'));
        else if (mode === 'cancel') abort.abort();
        else view.window.dispatchEvent(new view.window.Event(mode));
        await jest.advanceTimersByTimeAsync(100); await failure;
        expect(view.generations).toEqual([]); expect(jest.getTimerCount()).toBe(0);
    });
    test('detached failure is observed once instead of becoming an unhandled rejection', async () => {
        jest.useFakeTimers(); const view = fixture();
        view.host.sourceGeneration.generate = async () => { throw Error('Provider failed'); };
        await expect(view.commands.trigger.callback({}, '')).resolves.toBe('');
        await jest.advanceTimersByTimeAsync(201);
        expect(view.errors).toEqual([['Error on /trigger generation', expect.objectContaining({ message: 'Provider failed' })]]);
        expect(jest.getTimerCount()).toBe(0);
    });
    test.each(['pagehide', 'freeze', 'cancel'].flatMap(mode => [[mode, false], [mode, true]]))('cancels %s after provider handoff=%s', async (mode, afterHandoff) => {
        jest.useFakeTimers(); const view = fixture(), abort = new view.modules['/scripts/slash-commands/SlashCommandAbortController.js'].SlashCommandAbortController();
        if (afterHandoff) view.host.sourceGeneration.generate = async (_type, { signal }) => new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        const work = view.commands.trigger.callback({ await: 'true', _abortController: abort }, '');
        const failure = expect(work).rejects.toThrow(/retired/);
        if (afterHandoff) await jest.advanceTimersByTimeAsync(201);
        if (mode === 'cancel') abort.abort(); else view.window.dispatchEvent(new view.window.Event(mode));
        await failure;
        if (!afterHandoff) { expect(view.input.value).toBe('Retained draft'); expect(view.generations).toEqual([]); }
        await jest.advanceTimersByTimeAsync(0); expect(jest.getTimerCount()).toBe(0);
    });
    test.each([['0', 1], ['ada.png', 1], ['missing', undefined]])('uses the source group member lookup for %s', async (member, expected) => {
        jest.useFakeTimers(); const view = fixture(); view.window.Fuse = Fuse;
        view.host.getContext = () => ({ groupId: 'team', characters: [{ name: 'Other', avatar: 'other.png' }, { name: 'Ada', avatar: 'ada.png' }] });
        view.host.sourceGroups = true; view.host.isSourceGroupActive = () => true;
        view.host.request = async operation => operation === 'groups.snapshot' ? [{ id: 'team', members: ['ada.png'] }] : { tags: [], tagMap: {}, connectionProfiles: [] };
        await view.modules['/scripts/slash-commands/SlashCommandCommonEnumsProvider.js'].initialize();
        const work = view.commands.trigger.callback({ await: 'true' }, member);
        await jest.advanceTimersByTimeAsync(201); await expect(work).resolves.toBe('');
        expect(view.generations).toEqual([['normal', { force_chid: expected, signal: expect.any(AbortSignal) }]]);
    });
});

describe('approved browser /continue scheduling', () => {
    afterEach(() => jest.useRealTimers());
    test.each(['continue', 'cont'].flatMap(command => [false, true].flatMap(awaitGeneration => ['', '  Extend {{char}}  '].map(prompt => ({ command, awaitGeneration, prompt })))))('awaits actual completion and trims only the quiet prompt: %j', async ({ command, awaitGeneration, prompt }) => {
        jest.useFakeTimers(); const view = fixture(); let finish, settled = false;
        view.host.sourceGeneration.generate = async (type, options) => { view.generations.push([type, options]); await new Promise(resolve => { finish = resolve; }); };
        const work = view.commands[command].callback({ await: String(awaitGeneration) }, prompt).then(value => { settled = true; return value; });
        await Promise.resolve(); expect(settled).toBe(!awaitGeneration); expect(view.input.value).toBe('Retained draft');
        await jest.advanceTimersByTimeAsync(100);
        expect(view.events).toEqual(cleared);
        expect(view.generations).toEqual([['continue', { ...(prompt ? { quiet_prompt: 'Extend {{char}}', quietToLoud: true } : {}), signal: expect.any(AbortSignal) }]]);
        expect(settled).toBe(!awaitGeneration); finish(); expect(await work).toBe('');
    });
    test('busy unlock preserves the draft until ready and timeout rejects without dispatch', async () => {
        jest.useFakeTimers(); const view = fixture(); let busy = true;
        view.host.sourceGeneration.isGenerating = () => busy;
        const work = view.commands.cont.callback({ await: 'true' }, '');
        await jest.advanceTimersByTimeAsync(500); expect(view.events).toEqual([]); expect(view.input.value).toBe('Retained draft');
        busy = false; await jest.advanceTimersByTimeAsync(100); expect(await work).toBe(''); expect(view.generations).toHaveLength(1);
        view.input.value = 'New retained draft'; view.events.length = 0; view.generations.length = 0; busy = true;
        view.window.toastr.warning = (...args) => view.toasts.push(args);
        const timeout = view.commands.cont.callback({ await: 'on' }, ''); const rejected = expect(timeout).rejects.toThrow('timed out');
        await jest.advanceTimersByTimeAsync(10000); await rejected;
        expect(view.toasts).toEqual([['Cannot run /continue command while the reply is being generated.']]);
        expect(view.input.value).toBe('New retained draft'); expect(view.events).toEqual([]); expect(view.generations).toEqual([]);
    });
    test.each(['pagehide', 'freeze', 'owner', 'root', 'cancel'].flatMap(mode => [false, true].map(afterHandoff => ({ mode, afterHandoff }))))('fences lifecycle loss before and after handoff: %j', async ({ mode, afterHandoff }) => {
        jest.useFakeTimers(); const view = fixture(), abort = new view.modules['/scripts/slash-commands/SlashCommandAbortController.js'].SlashCommandAbortController();
        let finish;
        view.host.sourceGeneration.generate = async (_type, { signal }) => new Promise((resolve, reject) => { finish = resolve; signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
        const work = view.commands.cont.callback({ await: 'true', _abortController: abort }, ''); const failed = expect(work).rejects.toThrow(/retired|replaced|owner/);
        if (afterHandoff) await jest.advanceTimersByTimeAsync(100);
        if (mode === 'owner') view.host.sourceGeneration.assertActive = () => { throw Error('owner retired'); };
        else if (mode === 'root') view.document.documentElement.replaceWith(view.document.createElement('html'));
        else if (mode === 'cancel') abort.abort(); else view.window.dispatchEvent(new view.window.Event(mode));
        if (afterHandoff && (mode === 'owner' || mode === 'root')) finish();
        await jest.advanceTimersByTimeAsync(100); await failed;
        if (!afterHandoff) { expect(view.input.value).toBe('Retained draft'); expect(view.events).toEqual([]); }
        expect(jest.getTimerCount()).toBe(0);
    });
    test('detached provider rejection is observed without replay', async () => {
        jest.useFakeTimers(); const view = fixture();
        view.host.sourceGeneration.generate = async () => { throw Error('Provider failed'); };
        expect(await view.commands.cont.callback({}, '')).toBe(''); await jest.advanceTimersByTimeAsync(100);
        expect(view.errors).toEqual([['Error on /continue generation', expect.objectContaining({ message: 'Provider failed' })]]);
    });
    test('absent source authority fails closed', async () => {
        const unbound = fixture({ sourceBound: false }); await expect(unbound.commands.cont.callback({}, '')).rejects.toThrow('approved browser source generation is not bound');
        expect(unbound.input.value).toBe('Retained draft');
    });
});

describe('approved browser /regenerate scheduling', () => {
    afterEach(() => jest.useRealTimers());
    test.each(['regenerate', 'regen'].flatMap(command => [false, true].flatMap(group => [false, true].map(awaitGeneration => ({ command, group, awaitGeneration })))) )('preserves drafts and awaits only the requested terminal: %j', async ({ command, group, awaitGeneration }) => {
        jest.useFakeTimers(); const view = fixture(); let finish, settled = false;
        view.host.getContext = () => group ? { groupId: 'team' } : {};
        const handoff = async (type, options) => { view.generations.push([type, options]); await new Promise(resolve => { finish = resolve; }); };
        view.host.sourceGeneration.generate = handoff;
        view.host.sourceGeneration.regenerateGroup = signal => handoff('group-batch', { signal });
        const work = view.commands[command].callback({ await: String(awaitGeneration) }).then(value => { settled = true; return value; });
        await Promise.resolve(); expect(settled).toBe(!awaitGeneration);
        await jest.advanceTimersByTimeAsync(102);
        expect(view.input.value).toBe('Retained draft'); expect(view.events).toEqual([]);
        expect(view.generations).toEqual([[group ? 'group-batch' : 'regenerate', { signal: expect.any(AbortSignal) }]]);
        expect(settled).toBe(!awaitGeneration); finish(); expect(await work).toBe('');
    });
    test('busy timeout warns and resolves without dispatch or input consumption', async () => {
        jest.useFakeTimers(); const view = fixture(); view.host.sourceGeneration.isGenerating = () => true;
        view.window.toastr.warning = (...args) => view.toasts.push(args);
        const work = view.commands.regen.callback({ await: 'true' });
        await jest.advanceTimersByTimeAsync(10001); expect(await work).toBe('');
        expect(view.toasts).toEqual([['Cannot run /regenerate command while the reply is being generated.']]);
        expect(view.generations).toEqual([]); expect(view.events).toEqual([]); expect(view.input.value).toBe('Retained draft');
    });
    test.each(['pagehide', 'freeze', 'owner', 'root', 'cancel'].flatMap(mode => [false, true].map(afterHandoff => ({ mode, afterHandoff }))))('rejects lost ownership without late pipe completion: %j', async ({ mode, afterHandoff }) => {
        jest.useFakeTimers(); const view = fixture(), abort = new view.modules['/scripts/slash-commands/SlashCommandAbortController.js'].SlashCommandAbortController(); let finish;
        view.host.sourceGeneration.generate = async (_type, { signal }) => new Promise((resolve, reject) => { finish = resolve; signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
        const work = view.commands.regen.callback({ await: 'true', _abortController: abort }); const rejected = expect(work).rejects.toThrow(/retired|replaced|owner/);
        if (afterHandoff) await jest.advanceTimersByTimeAsync(102);
        if (mode === 'owner') view.host.sourceGeneration.assertActive = () => { throw Error('owner retired'); };
        else if (mode === 'root') view.document.documentElement.replaceWith(view.document.createElement('html'));
        else if (mode === 'cancel') abort.abort(); else view.window.dispatchEvent(new view.window.Event(mode));
        if (afterHandoff && (mode === 'owner' || mode === 'root')) finish();
        await jest.advanceTimersByTimeAsync(102); await rejected;
        expect(view.events).toEqual([]); expect(view.input.value).toBe('Retained draft'); expect(jest.getTimerCount()).toBe(0);
    });
    test('detached rejection is observed once without replay', async () => {
        jest.useFakeTimers(); const view = fixture(); let calls = 0;
        view.host.sourceGeneration.generate = async () => { calls++; throw Error('Provider failed'); };
        expect(await view.commands.regen.callback({})).toBe(''); await jest.advanceTimersByTimeAsync(102);
        expect(calls).toBe(1); expect(view.errors).toEqual([['Error on /regenerate generation', expect.objectContaining({ message: 'Provider failed' })]]);
    });
    test('unbound group regeneration never falls back to direct Generate', async () => {
        jest.useFakeTimers(); const view = fixture(); view.host.getContext = () => ({ groupId: 'team' });
        const work = view.commands.regen.callback({ await: 'true' }); const rejected = expect(work).rejects.toThrow('approved group regeneration is not bound');
        await jest.advanceTimersByTimeAsync(101); await rejected; expect(view.generations).toEqual([]);
    });
});


describe('approved browser /impersonate scheduling', () => {
    afterEach(() => jest.useRealTimers());
    test.each(['impersonate', 'imp'].flatMap(command => [false, true].flatMap(awaitGeneration => ['', '  Speak as {{user}}  '].map(prompt => ({ command, awaitGeneration, prompt })))))('clears the actual composer and defers the owned impersonation: %j', async ({ command, awaitGeneration, prompt }) => {
        jest.useFakeTimers(); const view = fixture(); let finish, settled = false;
        view.host.sourceGeneration.generate = async (type, options) => { view.generations.push([type, options]); await new Promise(resolve => { finish = resolve; }); };
        const work = view.commands[command].callback({ await: String(awaitGeneration) }, prompt).then(value => { settled = true; return value; });
        await Promise.resolve(); expect(settled).toBe(!awaitGeneration);
        await jest.advanceTimersByTimeAsync(1); expect(view.input.value).toBe('Retained draft'); expect(view.generations).toEqual([]);
        await jest.advanceTimersByTimeAsync(100); expect(view.events).toEqual(cleared); expect(view.generations).toEqual([]);
        await jest.advanceTimersByTimeAsync(1);
        expect(view.generations).toEqual([['impersonate', { ...(prompt ? { quiet_prompt: 'Speak as {{user}}', quietToLoud: true } : {}), signal: expect.any(AbortSignal) }]]);
        expect(settled).toBe(!awaitGeneration); finish(); expect(await work).toBe('');
    });
    test('busy timeout warns without consuming a draft or dispatching', async () => {
        jest.useFakeTimers(); const view = fixture(); view.host.sourceGeneration.isGenerating = () => true;
        view.window.toastr.warning = (...args) => view.toasts.push(args);
        const work = view.commands.imp.callback({ await: 'true' }, 'Ignored');
        await jest.advanceTimersByTimeAsync(10001); expect(await work).toBe('');
        expect(view.toasts).toEqual([['Cannot run /impersonate command while the reply is being generated.']]);
        expect(view.input.value).toBe('Retained draft'); expect(view.events).toEqual([]); expect(view.generations).toEqual([]);
    });
    test.each(['pagehide', 'freeze', 'owner', 'root', 'cancel'].flatMap(mode => [false, true].map(afterHandoff => ({ mode, afterHandoff }))))('fences cancellation and retired owners: %j', async ({ mode, afterHandoff }) => {
        jest.useFakeTimers(); const view = fixture(), abort = new view.modules['/scripts/slash-commands/SlashCommandAbortController.js'].SlashCommandAbortController(); let finish;
        view.host.sourceGeneration.generate = async (_type, { signal }) => new Promise((resolve, reject) => { finish = resolve; signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
        const work = view.commands.imp.callback({ await: 'true', _abortController: abort }, ''); const rejected = expect(work).rejects.toThrow(/retired|replaced|owner/);
        if (afterHandoff) await jest.advanceTimersByTimeAsync(102);
        if (mode === 'owner') view.host.sourceGeneration.assertActive = () => { throw Error('owner retired'); };
        else if (mode === 'root') view.document.documentElement.replaceWith(view.document.createElement('html'));
        else if (mode === 'cancel') abort.abort(); else view.window.dispatchEvent(new view.window.Event(mode));
        if (afterHandoff && (mode === 'owner' || mode === 'root')) finish();
        await jest.advanceTimersByTimeAsync(102); await rejected;
        if (!afterHandoff) { expect(view.input.value).toBe('Retained draft'); expect(view.events).toEqual([]); }
        expect(jest.getTimerCount()).toBe(0);
    });
    test('detached failures are observed once without retry', async () => {
        jest.useFakeTimers(); const view = fixture(); let calls = 0;
        view.host.sourceGeneration.generate = async () => { calls++; throw Error('Provider failed'); };
        expect(await view.commands.imp.callback({}, '')).toBe(''); await jest.advanceTimersByTimeAsync(102);
        expect(calls).toBe(1); expect(view.errors).toEqual([['Error on /impersonate generation', expect.objectContaining({ message: 'Provider failed' })]]);
    });
});

describe('approved browser /sysgen narrator lifecycle', () => {
    const bind = view => {
        const saved = [];
        view.window.toastr.info = (...args) => { view.events.push(['info', ...args]); return 'progress'; };
        view.window.toastr.warning = (...args) => view.toasts.push(args);
        view.window.toastr.clear = toast => view.events.push(['clear', toast]);
        view.host.getSlashRegexedString = text => { view.events.push(['regex', text]); return `Regex: ${text}`; };
        view.host.sendNarratorMessage = async (text, options, signal) => { saved.push({ text, options, signal }); return { mes: 'Saved narrator', extra: { type: 'narrator' } }; };
        return saved;
    };
    test('clears before quiet, forwards trim only, clears progress before regex and preserves narrator options', async () => {
        const view = fixture(), saved = bind(view);
        expect(view.modules['/scripts/slash-commands.js'].generateSystemMessage).toBe(view.commands.sysgen.callback);
        await expect(view.commands.sysgen.callback({ trim: 'on', compact: 'true', name: 'Narrator', at: '-1', return: 'pipe', lock: 'true', length: '999' }, 'Question')).resolves.toBe('Saved narrator');
        expect(view.events).toEqual([...cleared, ['info', 'Please wait', 'Generating...'], ['generate', 'quiet'], ['clear', 'progress'], ['regex', 'Quiet result']]);
        expect(view.generations).toEqual([['quiet', { quietPrompt: 'Question', trimToSentence: true }]]);
        expect(saved).toEqual([{ text: 'Regex: Quiet result', options: { compact: 'true', name: 'Narrator', at: '-1' }, signal: expect.any(AbortSignal) }]);
    });
    test('registers source /sys and /nar and publishes literal narrator text with the saved-row return', async () => {
        const view = fixture(), saved = bind(view);
        expect(view.commands.nar).toBe(view.commands.sys);
        expect(view.commands.sys.rawQuotes).toBe(true);
        await expect(view.modules['/scripts/slash-commands.js'].sendNarratorMessage({ compact: 'true', name: 'Narrator', at: '-1', return: 'pipe' }, 'Literal | {{macro}}')).resolves.toBe('Saved narrator');
        expect(saved).toEqual([{ text: 'Literal | {{macro}}', options: { name: 'Narrator', at: '-1', compact: 'true' }, signal: expect.any(AbortSignal) }]);
    });
    test('returns the saved comment text but rejects a second chat publication before writing', async () => {
        const view = fixture();
        view.host.sendCommentMessage = jest.fn(async () => ({ mes: 'Saved note' }));
        await expect(view.commands.comment.callback({ return: 'chat-text' }, 'Note')).rejects.toThrow('chat returns require live chat approval');
        expect(view.host.sendCommentMessage).not.toHaveBeenCalled();
        await expect(view.commands.comment.callback({ return: 'pipe', at: '-1', compact: 'true' }, '"Note"')).resolves.toBe('Saved note');
        expect(view.host.sendCommentMessage).toHaveBeenCalledWith('"Note"', { at: '-1', compact: 'true' }, expect.any(AbortSignal));
        expect(view.generations).toEqual([]);
    });
    test.each(['send', 'sendas'])('returns saved /%s text and refuses chat returns before publication', async command => {
        const view = fixture(); bind(view);
        view.host.sendManualMessage = jest.fn(async () => ({ mes: 'Processed' }));
        await expect(view.commands[command].callback({ return: 'chat-html' }, 'Literal')).rejects.toThrow('chat returns require live chat approval');
        expect(view.host.sendManualMessage).not.toHaveBeenCalled();
        const options = { name: 'Writer', at: '-0', compact: 'true', ...(command === 'sendas' ? { avatar: 'Ada' } : {}) };
        await expect(view.commands[command].callback({ ...options, return: 'pipe' }, '"Literal"')).resolves.toBe('Processed');
        expect(view.host.sendManualMessage).toHaveBeenCalledWith(command === 'sendas' ? 'assistant' : 'user', '"Literal"', options, expect.any(AbortSignal));
        expect(view.generations).toEqual([]);
    });
    test('source sendMessageAs does not return a row for an unavailable avatar', async () => {
        const view = fixture(); bind(view);
        view.host.sendManualMessage = async () => null;
        await expect(view.modules['/scripts/slash-commands.js'].sendMessageAs({ name: 'Writer', avatar: 'missing', return: 'object' }, 'Text')).resolves.toBe('');
    });
    test.each(['Voice', ''])('announces the effective /sysname only after saving %j', async name => {
        const view = fixture(); bind(view);
        const pending = Promise.withResolvers();
        view.host.setNarratorName = jest.fn(() => pending.promise);
        const result = view.commands.sysname.callback({}, name);
        expect(view.events).toEqual([]); pending.resolve('');
        await expect(result).resolves.toBe('');
        expect(view.events).toEqual([['info', `System narrator name set to ${name || 'System'}`]]);
    });
    test.each(['reroll-pick', 'comment', 'sysname', 'send', 'sendas'])('cancels /%s before admission and during publication without a late success', async command => {
        const view = fixture(); bind(view);
        const abort = new view.modules['/scripts/slash-commands/SlashCommandAbortController.js'].SlashCommandAbortController();
        const pending = Promise.withResolvers(), publish = jest.fn(() => pending.promise);
        view.host.rerollPick = view.host.sendManualMessage = view.host.setNarratorName = view.host.sendCommentMessage = publish;
        const run = () => view.commands[command].callback({ _abortController: abort }, 'Value');
        const result = run(); abort.abort();
        expect(publish.mock.calls[0].at(-1).aborted).toBe(true);
        pending.resolve({ mes: 'Already saved' });
        await expect(result).rejects.toThrow(`/${command} execution cancelled`);
        await expect(run()).rejects.toThrow(`/${command} execution cancelled`);
        expect(publish).toHaveBeenCalledTimes(1); expect(view.events).toEqual([]);
    });
    test.each([true, false])('stops narrator execution if cancellation is already set: %s', async preAborted => {
        const view = fixture(); bind(view);
        const abort = new view.modules['/scripts/slash-commands/SlashCommandAbortController.js'].SlashCommandAbortController();
        const pending = Promise.withResolvers();
        let signal;
        view.host.sendNarratorMessage = jest.fn((_text, _options, owner) => { signal = owner; return pending.promise; });
        if (preAborted) abort.abort();
        const result = view.commands.nar.callback({ _abortController: abort, return: 'pipe' }, 'Narration');
        if (preAborted) expect(view.host.sendNarratorMessage).not.toHaveBeenCalled();
        else { abort.abort(); expect(signal.aborted).toBe(true); pending.resolve({ mes: 'Saved' }); }
        await expect(result).rejects.toThrow('/sys execution cancelled');
    });
    test('requires the managed narrator boundary before publishing', async () => {
        const view = fixture();
        await expect(view.commands.sys.callback({}, 'Literal')).rejects.toThrow('approved browser message boundary is not bound');
    });
    test.each(['sys', 'sysgen', 'send', 'sendas', 'comment'])('live /%s chat-text publishes the escaped saved value, not raw input', async command => {
        const view = fixture(); bind(view);
        const send = jest.fn(async () => ({ mes: 'Saved <b>&' }));
        view.host.sendManualMessage = view.host.sendNarratorMessage = view.host.sendCommentMessage = send;
        view.host.liveChatEnabled = true; view.host.sendSystemMessage = jest.fn(async () => '');
        await expect(view.commands[command].callback({ return: 'chat-text', name: 'Ada' }, 'Question')).resolves.toBe('');
        expect(send).toHaveBeenCalledTimes(1);
        expect(view.host.sendSystemMessage).toHaveBeenCalledWith('Saved &lt;b&gt;&amp;', expect.any(AbortSignal));
    });
    test('live /sysgen requires a browser HTML formatter before clearing the draft or generating', async () => {
        const view = fixture(), saved = bind(view);
        view.host.liveChatEnabled = true; view.host.sendSystemMessage = jest.fn();
        view.window.DOMPurify = undefined;
        await expect(view.commands.sysgen.callback({ return: 'chat-html' }, 'Question')).rejects.toThrow('Showdown and DOMPurify');
        expect(view.input.value).toBe('Retained draft'); expect(view.generations).toEqual([]); expect(saved).toEqual([]);
    });
    test('cancellation during a live chat return aborts only the pending second write and never retries the narrator', async () => {
        const view = fixture(), saved = bind(view);
        const abort = new view.modules['/scripts/slash-commands/SlashCommandAbortController.js'].SlashCommandAbortController();
        const entered = Promise.withResolvers(), release = Promise.withResolvers();
        view.host.liveChatEnabled = true;
        view.host.sendSystemMessage = async (_text, signal) => { entered.resolve(signal); return release.promise; };
        const result = view.commands.sys.callback({ return: 'chat-text', _abortController: abort }, 'Literal');
        const signal = await entered.promise; abort.abort(); release.resolve('');
        await expect(result).rejects.toThrow('/sys execution cancelled');
        expect(signal.aborted).toBe(true); expect(saved).toHaveLength(1);
    });
    test('rejects chat return sinks before narrator publication to avoid partial side effects', async () => {
        const view = fixture(), saved = bind(view);
        await expect(view.commands.sys.callback({ return: 'chat-text' }, 'Literal')).rejects.toThrow('chat returns require live chat approval');
        expect(saved).toEqual([]);
    });
    test('rejects an unknown return mode from a direct source import before publishing', async () => {
        const view = fixture(), saved = bind(view);
        await expect(view.modules['/scripts/slash-commands.js'].sendNarratorMessage({ return: 'unknown' }, 'Literal')).rejects.toThrow('Unknown return type');
        expect(saved).toEqual([]);
    });
    test.each(['chat-text', 'chat-html', 'unknown'])('rejects /sysgen return=%s before clearing the draft or calling the provider', async mode => {
        const view = fixture(), saved = bind(view);
        await expect(view.commands.sysgen.callback({ return: mode }, 'Question')).rejects.toThrow(mode === 'unknown' ? 'Unknown return type' : 'chat returns require live chat approval');
        expect(view.input.value).toBe('Retained draft');
        expect(view.events).toEqual([]);
        expect(view.generations).toEqual([]);
        expect(saved).toEqual([]);
    });
    test('empty prompt clears and warns without a provider or narrator admission', async () => {
        const view = fixture(), saved = bind(view);
        await expect(view.commands.sysgen.callback({}, '')).resolves.toBe('');
        expect(view.events).toEqual(cleared); expect(view.toasts).toEqual([['You must provide a prompt for the system message']]);
        expect(saved).toEqual([]); expect(view.generations).toEqual([]);
    });
    test.each(['unknown', 'provider'])('rejects %s generation, clears progress and never publishes or retries', async code => {
        const failure = Object.assign(Error(code), { code }), view = fixture({ failAt: 'generate', error: failure }), saved = bind(view);
        await expect(view.commands.sysgen.callback({}, 'Question')).rejects.toBe(failure);
        expect(view.generations).toHaveLength(1); expect(view.events.at(-1)).toEqual(['clear', 'progress']); expect(saved).toEqual([]);
    });
    test.each(['pagehide', 'freeze', 'cancel', 'root', 'owner'])('prevents narrator publication after %s during quiet generation', async mode => {
        const view = fixture(), saved = bind(view), abort = new view.modules['/scripts/slash-commands/SlashCommandAbortController.js'].SlashCommandAbortController();
        let finish, signal;
        view.host.sourceGeneration.generateQuietPrompt = (_params, bound) => { signal = bound; return new Promise(resolve => { finish = resolve; }); };
        const work = view.commands.sysgen.callback({ _abortController: abort }, 'Question');
        const rejected = expect(work).rejects.toThrow(/retired|owner/);
        if (mode === 'root') view.document.documentElement.replaceWith(view.document.createElement('html'));
        else if (mode === 'owner') view.host.sourceGeneration.assertActive = () => { throw Error('owner retired'); };
        else if (mode === 'cancel') abort.abort();
        else view.window.dispatchEvent(new view.window.Event(mode));
        if (!['root', 'owner'].includes(mode)) expect(signal.aborted).toBe(true);
        finish('Never save'); await rejected;
        expect(view.events.at(-1)).toEqual(['clear', 'progress']); expect(saved).toEqual([]);
    });
    test('saved publication retirement prevents stale return presentation or pipeline continuation', async () => {
        const view = fixture(); bind(view); let writes = 0;
        view.host.sendNarratorMessage = async () => { writes++; view.host.sourceGeneration.assertActive = () => { throw Error('owner retired after save'); }; return { mes: 'Saved', extra: { type: 'narrator' } }; };
        await expect(view.commands.sysgen.callback({ return: 'popup-text' }, 'Question')).rejects.toThrow('owner retired after save');
        expect(writes).toBe(1); expect(view.generations).toHaveLength(1);
    });
    test('rejects an unbound browser without touching its composer', async () => {
        const view = fixture({ sourceBound: false }); bind(view);
        await expect(view.commands.sysgen.callback({}, 'Question')).rejects.toThrow('approved browser narrator generation is not bound');
        expect(view.input.value).toBe('Retained draft'); expect(view.events).toEqual([]);
    });
});
describe('approved browser /gen and /genraw', () => {
    test('registers the upstream argument contracts, including intentionally unadvertised /gen stop', () => {
        const { commands } = fixture();
        const metadata = name => commands[name].namedArgumentList.map(({ name, typeList, defaultValue }) => ({ name, typeList, defaultValue }));
        expect(metadata('gen')).toEqual([
            { name: 'trim', typeList: ['bool'], defaultValue: 'false' },
            { name: 'lock', typeList: ['bool'], defaultValue: null },
            { name: 'name', typeList: ['string'], defaultValue: 'System' },
            { name: 'length', typeList: ['number'], defaultValue: null },
            { name: 'as', typeList: ['string'], defaultValue: null },
        ]);
        expect(metadata('genraw')).toEqual([
            { name: 'lock', typeList: ['bool'], defaultValue: 'off' },
            { name: 'instruct', typeList: ['bool'], defaultValue: 'on' },
            { name: 'stop', typeList: ['list'], defaultValue: '[]' },
            { name: 'as', typeList: ['string'], defaultValue: 'system' },
            { name: 'system', typeList: ['string', 'varname'], defaultValue: null },
            { name: 'prefill', typeList: ['string', 'varname'], defaultValue: null },
            { name: 'length', typeList: ['number', 'varname'], defaultValue: null },
            { name: 'trim', typeList: ['bool'], defaultValue: 'on' },
        ]);
        for (const name of ['gen', 'genraw']) {
            expect(commands[name].returns).toBe('generated text');
            expect(commands[name].unnamedArgumentList[0]).toMatchObject({ description: 'prompt', typeList: ['string'], isRequired: true });
            expect(commands[name].namedArgumentList.find(arg => arg.name === 'as').enumList.map(value => value.value)).toEqual(['system', 'char']);
        }
        expect(commands.gen.namedArgumentList[0].enumProvider().map(value => value.value)).toEqual(['true', 'false']);
    });

    test('/gen clears the actual draft synchronously before locking, resolves preferred character through the facade, and awaits cleanup', async () => {
        const view = fixture({ chatVariables: { tokens: ' 128 ', stops: '["END","\\n"]' }, character: { name: 'Preferred Ada', index: 7 } });
        const pending = view.commands.gen.callback({ lock: 'on', trim: true, as: 'char', length: 'tokens', name: 'ada.png', stop: 'stops' }, 'Literal {{prompt}}');
        expect(view.input.value).toBe('');
        expect(view.events).toEqual([...cleared, ['lock:start']]);
        await expect(pending).resolves.toBe('Quiet result');
        expect(view.generations).toEqual([['quiet', { quietPrompt: 'Literal {{prompt}}', quietToLoud: true, quietName: 'Preferred Ada', responseLength: 128, trimToSentence: true, forceChId: 7 }]]);
        expect(view.lookups).toEqual(['ada.png']);
        expect(view.stops).toEqual(['END', '\n']);
        expect(view.events).toEqual([...cleared, ['lock:start'], ['lock:end'], ['stop:start', 'END'], ['stop:end', 'END'], ['stop:start', '\n'], ['stop:end', '\n'], ['find', 'ada.png'], ['generate', 'quiet'], ...cleanup]);
        expect(view.toasts).toEqual([]);
    });

    test.each([undefined, 'Custom instruct name'])('/gen preserves unmatched name %p and generates even for an empty prompt', async name => {
        const view = fixture();
        await expect(view.commands.gen.callback({ name, trim: 'off', length: 'not a number' }, '')).resolves.toBe('Quiet result');
        expect(view.generations).toEqual([['quiet', { quietPrompt: '', quietToLoud: false, quietName: name, responseLength: 0, trimToSentence: false, forceChId: null }]]);
        expect(view.lookups).toEqual(name ? [name] : []);
        expect(view.events.slice(-2)).toEqual([['flush:start'], ['flush:end']]);
    });

    test('/genraw forwards source raw formatting, role, prefill and local-over-global values', async () => {
        const view = fixture({ chatVariables: { systemVar: 'Local system', tokens: '64', prefillVar: 'Local prefill' }, globalVariables: { systemVar: 'Global system', tokens: '900', prefillVar: 'Global prefill' } });
        await expect(view.commands.genraw.callback({ system: 'systemVar', prefill: 'prefillVar', length: 'tokens', as: 'char', instruct: 'off', trim: '0', lock: 'true' }, 'Prompt')).resolves.toBe('Raw result');
        expect(view.generations).toEqual([['raw', { prompt: 'Prompt', instructOverride: true, quietToLoud: true, systemPrompt: 'Local system', prefill: 'Local prefill', responseLength: 64, trimNames: false }]]);
        expect(view.events).toEqual([...cleared, ['lock:start'], ['lock:end'], ['generate', 'raw'], ...cleanup]);
        expect(view.lookups).toEqual([]);
    });

    test('/genraw uses global variables when local is undefined, preserving numeric getter coercion', async () => {
        const view = fixture({ chatVariables: { systemVar: undefined, zero: null }, globalVariables: { systemVar: ' 42 ', tokens: '12.5', zero: 'Must not win' } });
        await view.commands.genraw.callback({ system: 'systemVar', prefill: 'zero', length: 'tokens' }, 'Prompt');
        expect(view.generations).toEqual([['raw', { prompt: 'Prompt', instructOverride: false, quietToLoud: false, systemPrompt: 42, prefill: '', responseLength: 12.5, trimNames: true }]]);
    });

    test.each([
        [null, ''], [false, ''], [true, 1], ['0', ''], ['  ', '  '], ['text', 'text'], ['2e2', 200],
    ])('/genraw preserves source variable coercion for %p', async (variable, expected) => {
        const view = fixture({ chatVariables: { value: variable }, globalVariables: { value: 'Global must not win' } });
        await view.commands.genraw.callback({ system: 'value', prefill: 'value', length: 'value' }, 'Prompt');
        expect(view.generations[0][1]).toMatchObject({ systemPrompt: expected, prefill: expected, responseLength: Number(variable) || 0 });
    });

    test.each(['', null, undefined, false, 0])('/genraw empty prompt %p returns before clearing or requesting authority', async value => {
        const view = fixture({ sourceBound: false, variablesBound: false });
        view.input.remove();
        await expect(view.commands.genraw.callback({ lock: 'on', stop: '["END"]' }, value)).resolves.toBe('');
        expect(view.input.value).toBe('Retained draft');
        expect(view.events).toEqual([]); expect(view.reads).toEqual([]); expect(view.generations).toEqual([]);
        expect(view.warnings).toEqual([['WARN: No argument provided for /genraw command']]);
    });

    test.each(['gen', 'genraw'])('%s accepts valid stop arrays only and flushes every invocation', async name => {
        const view = fixture({ chatVariables: { stops: '["END",null,42,{"text":"source passes entries unchanged"}]' } });
        await view.commands[name].callback({ stop: 'stops' }, 'Prompt');
        expect(view.stops).toEqual(['END', null, 42, { text: 'source passes entries unchanged' }]);
        expect(view.events.slice(-2)).toEqual([['flush:start'], ['flush:end']]);
        expect(view.generations).toHaveLength(1);
    });

    test.each(['[broken', '{"stop":"END"}', 'null', '12', '', ['END']])('ignores non-source stop JSON %p without blocking generation', async stop => {
        const view = fixture();
        await expect(view.commands.genraw.callback({ stop }, 'Prompt')).resolves.toBe('Raw result');
        expect(view.stops).toEqual([]); expect(view.toasts).toEqual([]);
        expect(view.events.slice(-2)).toEqual([['flush:start'], ['flush:end']]);
    });

    test.each(['gen', 'genraw'])('%s refuses a non-browser or wrong-element input before facade effects', async name => {
        const view = fixture();
        view.input.remove(); const replacement = view.document.createElement('div'); replacement.id = 'send_textarea'; view.document.body.append(replacement);
        await expect(view.commands[name].callback({ lock: 'on' }, 'Prompt')).rejects.toThrow('actual same-realm browser message input is not loaded');
        expect(view.events).toEqual([]); expect(view.generations).toEqual([]); expect(view.input.value).toBe('Retained draft');
    });

    test.each(['gen', 'genraw'])('%s rejects an embedded parent realm without clearing its draft', async name => {
        const view = fixture(); view.window.parent = {};
        await expect(view.commands[name].callback({}, 'Prompt')).rejects.toThrow('actual same-realm browser message input is not loaded');
        expect(view.events).toEqual([]); expect(view.input.value).toBe('Retained draft');
    });

    test.each(['gen', 'genraw'])('%s never substitutes native generation when the approved facade is absent', async name => {
        const view = fixture({ sourceBound: false });
        await expect(view.commands[name].callback({}, 'Prompt')).rejects.toThrow('approved browser source generation is not bound');
        expect(view.generations).toEqual([]);
    });

    test('shared /setinput setter retains its original raw return and synchronous event behavior', () => {
        const view = fixture();
        for (const value of ['Literal {{input}}', null, false, 0, undefined]) {
            view.events.length = 0;
            expect(view.commands.setinput.callback({}, value)).toBe(value);
            expect(view.input.value).toBe(value || '');
            expect(view.events).toEqual([['input', value || '', true], ['form', value || '', true]]);
        }
    });

    test('shared /buttons resolver retains local precedence, global fallback and numeric-label rejection', async () => {
        const view = fixture({ chatVariables: { labels: '["Local"]', numeric: null }, globalVariables: { labels: '["Global must not win"]', globalLabels: '["Global"]', numeric: '["Must not win"]' } });
        await expect(view.commands.buttons.callback({ labels: 'labels' }, 'Pick')).resolves.toBe('Local');
        await expect(view.commands.buttons.callback({ labels: 'globalLabels' }, 'Pick')).resolves.toBe('Global');
        await expect(view.commands.buttons.callback({ labels: 'numeric' }, 'Pick')).resolves.toBe('');
        expect(view.generations).toEqual([]);
    });
});

describe.each(['gen', 'genraw'])('/%s source terminal errors and cleanup', name => {
    test.each([true, undefined])('continues with empty pipe only for definite terminal error with drained=%p', async drained => {
        const error = providerError({ status: 'error', drained });
        const view = fixture({ failAt: 'generate', error });
        await expect(view.commands[name].callback({ lock: 'on', stop: '["END"]' }, 'Prompt')).resolves.toBe('');
        expect(view.generations).toHaveLength(1);
        expect(view.toasts).toEqual([[error.message, 'API Error', { preventDuplicates: true }]]);
        expect(view.errors).toEqual([[`Error on /${name} generation`, error]]);
        expect(view.events.slice(-4)).toEqual(cleanup);
    });

    test.each([
        ['cancelled', () => Object.assign(Error('Cancelled'), { code: 'conflict', observation: { status: 'cancelled', drained: true } })],
        ['unknown observation', () => providerError({ status: 'unknown', drained: true })],
        ['unknown failure code', () => Object.assign(providerError({ status: 'error', drained: true }), { code: 'unknown' })],
        ['not drained', () => providerError({ status: 'error', drained: false })],
        ['still running', () => providerError({ status: 'running', drained: false })],
        ['no observation', () => providerError(undefined)],
        ['approval denied', () => Object.assign(Error('Browser generation approval is required'), { code: 'forbidden' })],
        ['retired owner', () => Object.assign(Error('Browser owner was retired'), { code: 'conflict' })],
        ['details without durable observation', () => Object.assign(Error('Unobserved failure'), { code: 'provider', details: { status: 'error', drained: true } })],
    ])('rethrows %s unchanged, never replays, and still unlocks and flushes', async (_label, makeError) => {
        const error = makeError(), view = fixture({ failAt: 'generate', error });
        await expect(view.commands[name].callback({ lock: 'on', stop: '["END"]' }, 'Prompt')).rejects.toBe(error);
        expect(view.generations).toHaveLength(1); expect(view.stops).toEqual(['END']);
        expect(view.toasts).toEqual([[error.message, 'API Error', { preventDuplicates: true }]]);
        expect(view.events.slice(-4)).toEqual(cleanup);
    });

    test.each(['lock', 'stop'])('rethrows unobserved %s control failures and cleans up without dispatching', async failAt => {
        const error = Error(`Failed ${failAt}`), view = fixture({ failAt, error });
        await expect(view.commands[name].callback({ lock: 'on', stop: '["END"]' }, 'Prompt')).rejects.toBe(error);
        expect(view.generations).toEqual([]); expect(view.events.slice(-4)).toEqual(cleanup);
        expect(view.toasts).toEqual([[error.message, 'API Error', { preventDuplicates: true }]]);
    });

    test('flushes even if asynchronous unlocking fails', async () => {
        const error = Error('Unlock failed'), view = fixture({ failAt: 'unlock', error });
        await expect(view.commands[name].callback({ lock: 'on' }, 'Prompt')).rejects.toBe(error);
        expect(view.events.slice(-3)).toEqual([['unlock:start'], ['flush:start'], ['flush:end']]);
        expect(view.generations).toHaveLength(1);
    });

    test('does not convert an asynchronous flush failure into success', async () => {
        const error = Error('Flush failed'), view = fixture({ failAt: 'flush', error });
        await expect(view.commands[name].callback({}, 'Prompt')).rejects.toBe(error);
        expect(view.events.slice(-1)).toEqual([['flush:start']]); expect(view.generations).toHaveLength(1);
    });
});

test('/gen character lookup failures follow the same no-replay cleanup contract', async () => {
    const error = Error('Character approval expired'), view = fixture({ failAt: 'find', error });
    await expect(view.commands.gen.callback({ name: 'Ada', lock: 'on' }, 'Prompt')).rejects.toBe(error);
    expect(view.lookups).toEqual(['Ada']); expect(view.generations).toEqual([]);
    expect(view.events.slice(-4)).toEqual(cleanup);
});

describe('source processCommands input preprocessing', () => {
    test.each(['', '  \t\n', 'Literal /incglobalvar untouched'])('leaves non-command input untouched: %j', async message => {
        const script = installExtensionScript({}, { utils: {}, unsupported: name => { throw Error(name); } });
        await expect(script.processCommands(message)).resolves.toBe(false);
    });
    test.each([{}, { pipe: 'Must not become a prompt' }, { isError: true, errorMessage: 'Handled source error' }])('awaits actual chat-input execution and ignores its result: %j', async result => {
        const calls = [];
        let finish;
        const pending = new Promise(resolve => { finish = resolve; });
        const script = installExtensionScript({}, { utils: {}, executeSlashCommandsOnChatInput: async (...args) => { calls.push(args); await pending; return result; } });
        let settled = false;
        const work = script.processCommands(' \n /incglobalvar source_command').then(value => { settled = true; return value; });
        await Promise.resolve(); expect(settled).toBe(false);
        expect(calls).toEqual([[' \n /incglobalvar source_command', { clearChatInput: true }]]);
        finish(); await expect(work).resolves.toBe(true); expect(calls).toHaveLength(1);
    });
    test('rejects unbound command execution without pretending to interrupt or evaluating text', async () => {
        const script = installExtensionScript({}, { utils: {}, unsupported: name => { throw Error(name); } });
        await expect(script.processCommands('/incglobalvar forbidden')).rejects.toThrow('approved source chat-input commands are not bound');
    });
});
