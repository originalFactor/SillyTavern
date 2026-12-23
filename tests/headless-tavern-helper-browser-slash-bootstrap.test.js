import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../src/headless/tavern-helper-browser-slash-bootstrap.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const implementation = {};
new Function('exports', compiled)(implementation);
const installBrowserSlash = new Function(`return (${implementation.installBrowserSlash.toString()});`)();
const compatibilitySource = fs.readFileSync(new URL('../src/headless/extension-runtime/compatibility.ts', import.meta.url), 'utf8');
const compatibilityImplementation = {};
new Function('exports', ts.transpileModule(compatibilitySource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(compatibilityImplementation);
const installExtensionCompatibility = new Function(`return (${compatibilityImplementation.installExtensionCompatibility.toString()});`)();

const graph = (revision = 0) => ({ revision, scopes: [], closures: [] });
const callback = (callbackId, kind, args, extra = {}) => ({ state: 'callback', callbackId, kind, args, ...graph(), ...extra });
const savedPresetCallbacks = (name, revision = 1) => [
    callback('preset-after', 'event', [], { event: 'oai_preset_changed_after', afterPublication: true, ...graph(revision) }),
    callback('preset-changed', 'event', [{ apiId: 'openai', name }], { event: 'preset_changed', afterPublication: true, ...graph(revision + 1) }),
];
const resultFields = (overrides = {}) => ({ interrupt: false, pipe: undefined, isBreak: false, isAborted: false,
    isQuietlyAborted: false, abortReason: undefined, isError: false, errorMessage: undefined, ...overrides });
const encodedResult = (overrides = {}) => Object.fromEntries(Object.entries(resultFields(overrides))
    .map(([key, value]) => [key, value === undefined ? { __browserSlash: 'undefined' } : value]));

let fixtures;
function fixture({ enabled = true, commands = {}, replies = [], onEmit, onRequest, substituteComposer, sendComposer, beforeStart, beforeCallback, afterCallback, retireMacros, applySavedPresetState, afterExecution, executionError, executionDiagnostic, chatInputState, applicationStarted, document, HTMLTextAreaElement } = {}) {
    const listeners = new Map(), calls = [], events = [];
    const window = { crypto: { randomUUID }, EventTarget: document?.defaultView.EventTarget ?? EventTarget, Event: document?.defaultView.Event ?? Event, console: { info: jest.fn() }, addEventListener(name, listener) { listeners.set(name, listener); } };
    if (document) window.document = document;
    if (HTMLTextAreaElement) window.HTMLTextAreaElement = HTMLTextAreaElement;
    const request = jest.fn(async (operation, args) => {
        calls.push({ operation, args: JSON.parse(JSON.stringify(args)) });
        if (onRequest) {
            const custom = await onRequest(operation, args, calls);
            if (custom !== undefined) return custom;
        }
        if (operation === 'slash.ack') return { acknowledged: true, revision: Number.isSafeInteger(args.revision) ? args.revision + 1 : 1 };
        if (operation === 'slash.control') return { sequence: args.sequence, paused: args.action === 'pause' };
        if (operation === 'presets.mutate' || operation === 'reasoning.mutate' || operation === 'tokenizer.select' || operation === 'messages.system' || operation === 'messages.truncate' || operation === 'messages.sender' || operation === 'messages.visibility' || operation === 'groups.member' || operation === 'media.navigate' || operation === 'media.display' || operation === 'media.caption' || operation === 'messages.file.delete' || operation === 'messages.media.unlink') return { state: 'pending' };
        if (operation === 'chats.rename') return { state: 'pending' };
        if (operation === 'slash.poll') return replies.shift() ?? { state: 'pending' };
    });
    const parser = { commands };
    let bridge;
    const modules = installExtensionCompatibility(window, { unsupported: name => { throw Error(name); }, utils: { uuidv4: randomUUID },
        isSlashClosure: value => bridge?.isClosure(value) ?? false, createSlashScope: parent => bridge.createScope(parent) });
    const scopeModule = modules['/scripts/slash-commands/SlashCommandScope.js'];
    const host = {
        enabled,
        SlashCommandParser: parser,
        SlashCommandAbortController: modules['/scripts/slash-commands/SlashCommandAbortController.js'].SlashCommandAbortController,
        ...modules['/scripts/slash-commands/SlashCommandClosureResult.js'],
        ...modules['/scripts/slash-commands/SlashCommandBreakController.js'],
        ...modules['/scripts/slash-commands/SlashCommandExecutor.js'],
        ...modules['/scripts/slash-commands/SlashCommandBreakPoint.js'],
        ...modules['/scripts/slash-commands/SlashCommandNamedArgumentAssignment.js'],
        ...modules['/scripts/slash-commands/SlashCommandUnnamedArgumentAssignment.js'],
        ...scopeModule,
        eventSource: { async emit(event, ...args) { events.push({ event, args }); await onEmit?.(event, ...args); } },
        request, substituteComposer, sendComposer, beforeStart, beforeCallback, afterCallback, retireMacros, applySavedPresetState, afterExecution, executionError, executionDiagnostic, chatInputState, applicationStarted,
    };
    bridge = installBrowserSlash(window, host);
    const f = { window, bridge, host, modules, calls, events, request, listeners };
    fixtures.push(f);
    return f;
}
function start(f, command, options) {
    const result = f.bridge.executeSlashCommandsWithOptions(command, options);
    void result.catch(() => {});
    return result;
}
const callsOf = (f, operation) => f.calls.filter(call => call.operation === operation);

beforeEach(() => { fixtures = []; jest.useFakeTimers(); });
afterEach(() => { for (const fixture of fixtures) fixture.bridge.dispose(); jest.useRealTimers(); });

describe('source chat rename transport', () => {
    test.each([false, true])('keeps filenames literal and ends approval only after publication=%s', async published => {
        const replacement = jest.fn(() => { throw Error('Script replacement must not run'); });
        const f = fixture({ commands: { renamechat: { name: 'renamechat', callback: replacement } },
            replies: [{ state: 'done', result: '', ...(published ? { requiresReview: true } : {}) }] });
        const name = 'Literal {{user}} | /setglobalvar key=controlled changed';
        await expect(f.bridge.renameChat('Other', name)).resolves.toBeUndefined();
        expect(callsOf(f, 'chats.rename')).toEqual([{ operation: 'chats.rename', args: { invocationId: expect.any(String), oldFileName: 'Other', newName: name } }]);
        expect(replacement).not.toHaveBeenCalled(); expect(f.bridge.isActive()).toBe(!published);
    });
    test.each([[undefined, 'Next'], ['', 'Next'], [null, 'Next'], ['Main', null]])('rejects invalid rename arguments %p %p before admission', async (old, name) => {
        const f = fixture(); await expect(f.bridge.renameChat(old, name)).rejects.toThrow('Chat rename'); expect(f.calls).toEqual([]);
    });
    test('does not replay a lost rename admission', async () => {
        const f = fixture({ onRequest: operation => { if (operation === 'chats.rename') throw Error('Lost rename admission'); } });
        await expect(f.bridge.renameChat('Main', 'Next')).rejects.toThrow('admission'); expect(callsOf(f, 'chats.rename')).toHaveLength(1);
    });
    test('rejects an invalid rename receipt without keeping execution authority', async () => {
        const f = fixture({ replies: [{ state: 'done', result: true }] });
        await expect(f.bridge.renameChat('Main', 'Next')).rejects.toThrow('verified'); expect(f.bridge.isActive()).toBe(false);
    });
    test.each(['dispose', 'pagehide', 'freeze'])('reports %s to the rename caller and ignores its late admission without replay', async lifecycle => {
        const entered = Promise.withResolvers(), admission = Promise.withResolvers(), afterExecution = jest.fn();
        const f = fixture({ afterExecution, onRequest: operation => {
            if (operation === 'chats.rename') { entered.resolve(); return admission.promise; }
        } });
        const pending = f.bridge.renameChat('Main', 'Next');
        const rejected = expect(pending).rejects.toThrow('Managed browser Slash realm was disposed');
        await entered.promise;
        if (lifecycle === 'dispose') f.bridge.dispose(); else f.listeners.get(lifecycle)();
        await rejected;
        admission.resolve({ state: 'done', result: '', requiresReview: true });
        await jest.advanceTimersByTimeAsync(0);
        f.bridge.dispose();
        expect(callsOf(f, 'chats.rename')).toHaveLength(1);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
        expect(callsOf(f, 'slash.poll')).toHaveLength(0);
        expect(afterExecution).not.toHaveBeenCalled();
        await expect(f.bridge.renameChat('Main', 'Next')).rejects.toThrow('disposed');
        expect(callsOf(f, 'chats.rename')).toHaveLength(1);
    });
});

describe('source message branch transport', () => {
    test('branches through native admission without executing a script command replacement', async () => {
        const replacement = jest.fn(() => { throw Error('Script replacement must not run'); });
        const f = fixture({ commands: { 'branch-create': { name: 'branch-create', callback: replacement } },
            replies: [{ state: 'done', result: encodedResult({ pipe: 'Created branch' }), requiresReview: true, ...graph() }] });
        await expect(f.bridge.branchChat(3)).resolves.toMatchObject({ pipe: 'Created branch' });
        const starts = callsOf(f, 'slash.start');
        expect(starts).toHaveLength(1);
        expect(starts[0].args).toMatchObject({ command: '/branch-create 3', commands: [], handleParserErrors: false, handleExecutionErrors: false });
        expect(replacement).not.toHaveBeenCalled(); expect(f.bridge.isActive()).toBe(false);
    });
    test.each([-1, 0.5, NaN, Infinity, '0', null])('rejects invalid branch message index %p before admission', async index => {
        const f = fixture();
        await expect(f.bridge.branchChat(index)).rejects.toThrow('message index');
        expect(f.calls).toEqual([]);
    });
    test('never replays a lost branch admission', async () => {
        const f = fixture({ onRequest: operation => { if (operation === 'slash.start') throw Error('Lost branch admission'); } });
        await expect(f.bridge.branchChat(0)).rejects.toThrow('admission');
        expect(callsOf(f, 'slash.start')).toHaveLength(1);
    });
});

describe('source message checkpoint transport', () => {
    test('keeps checkpoint names literal and bypasses script command replacements', async () => {
        const replacement = jest.fn(() => { throw Error('Replacement must not execute'); });
        const f = fixture({ commands: { 'checkpoint-create': { name: 'checkpoint-create', callback: replacement } },
            replies: [{ state: 'done', result: encodedResult({ pipe: 'Saved checkpoint' }), requiresReview: true }] });
        const name = 'Literal {{user}} | /setglobalvar key=controlled changed';
        await expect(f.bridge.createCheckpoint(2, name)).resolves.toMatchObject({ pipe: 'Saved checkpoint' });
        expect(callsOf(f, 'slash.start')).toHaveLength(1);
        expect(callsOf(f, 'slash.start')[0].args).toMatchObject({ command: '/checkpoint-create mesId=2 {{var::checkpointName}}', commands: [],
            initialScope: { scopes: [expect.objectContaining({ variables: { checkpointName: name } })] } });
        expect(replacement).not.toHaveBeenCalled(); expect(f.bridge.isActive()).toBe(false);
    });
    test.each([[-1, 'name'], [0.5, 'name'], [0, null], [0, 'bad\0name']])('rejects invalid checkpoint index/name %p %p before admission', async (index, name) => {
        const f = fixture(); await expect(f.bridge.createCheckpoint(index, name)).rejects.toThrow(); expect(f.calls).toEqual([]);
    });
    test('does not replay a lost checkpoint admission', async () => {
        const f = fixture({ onRequest: operation => { if (operation === 'slash.start') throw Error('Lost checkpoint admission'); } });
        await expect(f.bridge.createCheckpoint(0, 'Name')).rejects.toThrow('admission'); expect(callsOf(f, 'slash.start')).toHaveLength(1);
    });
});

describe('actual OpenAI preset application observation', () => {
    const before = () => callback('observed-before', 'event', [{ preset: {}, settings: {}, settingsToUpdate: {}, savePreset: { __browserSlash: 'function', method: 'preset.save', id: randomUUID(), context: 'observed-before' } }], { event: 'oai_preset_changed_before' });
    test.each(['load', 'delete', 'rename', 'slash'])('keeps %s application pending inside BEFORE and settles void only on verified completion', async action => {
        const entered = Promise.withResolvers(), resume = Promise.withResolvers(); let completion;
        const f = fixture({ applicationStarted: promise => { completion = promise; }, replies: [before(), ...savedPresetCallbacks(action === 'rename' ? 'Renamed' : 'Named'), { state: 'done', result: action === 'slash' ? encodedResult() : true, requiresReview: true, ...graph(3) }], onEmit: async () => {
            let settled = false; void completion.then(() => { settled = true; });
            await Promise.resolve(); expect(settled).toBe(false); entered.resolve(); await resume.promise;
        } });
        const writing = action === 'slash' ? start(f, '/preset Named') : f.bridge.mutatePreset(action, 'Named', action === 'rename' ? 'Renamed' : undefined);
        await entered.promise; resume.resolve(); await writing;
        await expect(completion).resolves.toBeUndefined(); expect(f.bridge.isActive()).toBe(false);
    });
    test.each(['terminal error', 'malformed receipt', 'pagehide', 'freeze'])('rejects actual application on %s without retry', async mode => {
        const entered = Promise.withResolvers(), resume = Promise.withResolvers(); let completion;
        const f = fixture({ applicationStarted: promise => { completion = promise; }, replies: [before(), mode === 'terminal error' ? { state: 'error', error: { message: 'Application failed' }, ...graph(1) } : { state: 'done', result: 'true', ...graph(1) }], onEmit: async () => { entered.resolve(); await resume.promise; } });
        const writing = f.bridge.mutatePreset('delete', 'Named');
        const failure = expect(writing).rejects.toThrow();
        await entered.promise; const observation = expect(completion).rejects.toThrow();
        if (mode === 'pagehide' || mode === 'freeze') f.listeners.get(mode)();
        resume.resolve(); await failure; await observation;
        expect(callsOf(f, 'presets.mutate')).toHaveLength(1); expect(f.bridge.isActive()).toBe(false);
    });
    test.each([false, true])('does not replace observation for missing or file-only mutations returning %p without BEFORE', async result => {
        const applicationStarted = jest.fn(), f = fixture({ applicationStarted, onRequest: operation => operation === 'presets.mutate' ? { state: 'done', result } : undefined });
        await expect(f.bridge.mutatePreset('delete', 'Named')).resolves.toBe(result);
        expect(applicationStarted).not.toHaveBeenCalled();
    });
});

describe('managed saved OpenAI preset event transport', () => {
    test.each(['presets.mutate', 'slash.start'])('applies the saved OpenAI snapshot before %s listeners without requesting a fresh obsolete plan', async operation => {
        const snapshot = { openai: { preset_settings_openai: 'Named', temp_openai: 0.82 }, presets: { activeName: 'Named', presets: [{ name: 'Named' }] }, controls: [{ key: 'temperature', value: 0.82 }] };
        const order = [], local = { openai: { preset_settings_openai: 'Old' }, presets: { activeName: 'Old' } };
        const applySavedPresetState = jest.fn(state => { Object.assign(local, state); order.push('apply'); });
        const f = fixture({ applySavedPresetState, retireMacros: () => order.push('retire'),
            beforeCallback: () => { throw Error('Retired source plan must not refresh'); },
            onRequest: name => name === operation ? { ...savedPresetCallbacks('Named')[0], presetState: snapshot } : undefined,
            replies: [...(operation === 'slash.start' ? [{ ...savedPresetCallbacks('Named')[0], presetState: snapshot }] : []), savedPresetCallbacks('Named')[1], { state: 'done', result: operation === 'slash.start' ? encodedResult({ pipe: 'Named' }) : true, requiresReview: true, ...graph(3) }],
            onEmit: async event => { expect(local).toEqual(snapshot); order.push(event); },
        });
        if (operation === 'slash.start') await expect(start(f, '/preset Named')).resolves.toMatchObject({ pipe: 'Named' });
        else await expect(f.bridge.mutatePreset('load', 'Named')).resolves.toBe(true);
        expect(order).toEqual(['retire', 'apply', 'oai_preset_changed_after', 'retire', 'preset_changed']);
        expect(applySavedPresetState).toHaveBeenCalledTimes(1);
        expect(f.calls.every(call => [operation, 'slash.poll', 'slash.ack'].includes(call.operation))).toBe(true);
    });
    test.each([
        null, [], {}, { openai: {}, presets: [] }, { openai: [], presets: {} },
        { openai: {}, presets: {}, extra: true }, { openai: {} }, { presets: {} },
        { openai: {}, presets: {}, controls: null }, { openai: {}, presets: {}, controls: [{}] },
        { openai: {}, presets: {}, controls: [{ key: 'temperature' }] },
        { openai: {}, presets: {}, controls: [{ key: 1, value: 0.3 }] },
        { openai: {}, presets: {}, controls: [{ key: 'temperature', value: 0.3, extra: true }] },
        { openai: {}, presets: {}, controls: Array.from({ length: 129 }, () => ({ key: 'temperature', value: 0.3 })) },
    ])('rejects a malformed saved preset snapshot (%#) before applying state or delivering listeners', async presetState => {
        const applySavedPresetState = jest.fn(), retireMacros = jest.fn();
        const f = fixture({ applySavedPresetState, retireMacros,
            onRequest: operation => operation === 'presets.mutate' ? { ...savedPresetCallbacks('Named')[0], presetState } : undefined,
        });
        await expect(f.bridge.mutatePreset('load', 'Named')).rejects.toThrow('Invalid saved preset snapshot');
        expect(f.events).toEqual([]); expect(applySavedPresetState).not.toHaveBeenCalled(); expect(retireMacros).not.toHaveBeenCalled();
        expect(callsOf(f, 'slash.ack')).toEqual([]);
    });
    test('rejects a saved snapshot attached to PRESET_CHANGED rather than the first AFTER event', async () => {
        const applySavedPresetState = jest.fn(), f = fixture({ applySavedPresetState,
            onRequest: operation => operation === 'presets.mutate' ? { ...savedPresetCallbacks('Named')[1], presetState: { openai: {}, presets: {} } } : undefined,
        });
        await expect(f.bridge.mutatePreset('load', 'Named')).rejects.toThrow('Invalid saved preset snapshot');
        expect(f.events).toEqual([]); expect(applySavedPresetState).not.toHaveBeenCalled(); expect(callsOf(f, 'slash.ack')).toEqual([]);
    });
    test('awaits ordered saved preset listeners with retired macros and no stale callback or execution checkpoints', async () => {
        const order = [], entered = [Promise.withResolvers(), Promise.withResolvers()], resume = [Promise.withResolvers(), Promise.withResolvers()];
        const beforeCallback = jest.fn(() => { throw Error('Stale plan must not refresh'); }), afterCallback = jest.fn(), afterExecution = jest.fn();
        let retired = false, settled = false;
        const f = fixture({ beforeCallback, afterCallback, afterExecution, retireMacros: () => { retired = true; order.push('retire'); },
            onRequest: operation => operation === 'presets.mutate' ? savedPresetCallbacks('Actually Selected')[0] : undefined,
            replies: [savedPresetCallbacks('Actually Selected')[0], savedPresetCallbacks('Actually Selected')[1], { state: 'done', result: true, requiresReview: true, ...graph(3) }],
            onEmit: async (event, ...args) => {
                expect(retired).toBe(true); expect(settled).toBe(false);
                const index = event === 'oai_preset_changed_after' ? 0 : 1;
                order.push([event, args]); entered[index].resolve(); await resume[index].promise;
            },
        });
        const writing = f.bridge.mutatePreset('load', 'Requested Name');
        void writing.then(() => { settled = true; });
        await entered[0].promise;
        expect(f.events).toEqual([{ event: 'oai_preset_changed_after', args: [] }]);
        expect(callsOf(f, 'slash.ack')).toEqual([]);
        resume[0].resolve(); await entered[1].promise;
        expect(callsOf(f, 'slash.ack')).toHaveLength(1);
        resume[1].resolve(); await expect(writing).resolves.toBe(true);
        expect(order).toEqual(['retire', ['oai_preset_changed_after', []], 'retire', ['preset_changed', [{ apiId: 'openai', name: 'Actually Selected' }]]]);
        expect(callsOf(f, 'slash.ack').map(call => call.args.callbackId)).toEqual(['preset-after', 'preset-changed']);
        for (const acknowledgement of callsOf(f, 'slash.ack')) expect(acknowledgement.args).not.toHaveProperty('error');
        for (const hook of [beforeCallback, afterCallback, afterExecution]) expect(hook).not.toHaveBeenCalled();
        expect(f.bridge.isActive()).toBe(false);
        await expect(f.bridge.mutatePreset('load', 'Requested Name')).rejects.toThrow('disposed');
        expect(callsOf(f, 'presets.mutate')).toHaveLength(1);
    });
    test.each([
        ['slash.start', { event: 'unknown' }], ['messages.narrator', {}], ['messages.comment', {}], ['groups.member', {}],
        ['presets.mutate', { kind: 'command' }], ['presets.mutate', { event: 'oai_preset_changed_before' }],
        ['presets.mutate', { event: 'unknown' }], ['presets.mutate', { args: [0] }],
        ['presets.mutate', { afterPublication: false }], ['presets.mutate', { afterPublication: 'true' }],
        ['presets.mutate', { event: 'preset_changed', args: [] }],
        ['presets.mutate', { event: 'preset_changed', args: [{ apiId: 'textgenerationwebui', name: 'Named' }] }],
        ['presets.mutate', { event: 'preset_changed', args: [{ apiId: 'openai' }] }],
        ['presets.mutate', { event: 'preset_changed', args: [{ apiId: 'openai', name: 1 }] }],
        ['presets.mutate', { event: 'preset_changed', args: [{ apiId: 'openai', name: '' }] }],
        ['presets.mutate', { event: 'preset_changed', args: [{ apiId: 'openai', name: 'Named', extra: true }] }],
        ['presets.mutate', { event: 'preset_changed', args: [{ apiId: 'openai', name: 'Named' }, {}] }],
    ])('rejects malformed saved preset marker on %s (%#) before listeners retirement or ACK', async (operation, patch) => {
        const retireMacros = jest.fn(), beforeCallback = jest.fn(), afterCallback = jest.fn(), afterExecution = jest.fn();
        const f = fixture({ retireMacros, beforeCallback, afterCallback, afterExecution,
            replies: [callback('invalid-preset', 'event', [], { event: 'oai_preset_changed_after', afterPublication: true, ...patch })],
            onRequest: operation => operation === 'messages.narrator' || operation === 'messages.comment' ? { state: 'pending' } : undefined,
        });
        const writing = operation === 'slash.start' ? start(f, '/pass') : operation === 'messages.narrator' ? f.bridge.sendNarratorMessage('Narration', {})
            : operation === 'messages.comment' ? f.bridge.sendCommentMessage('Comment', {})
                : operation === 'groups.member' ? f.bridge.mutateGroupMember('remove', 'Aria') : f.bridge.mutatePreset('load', 'Named');
        await expect(writing).rejects.toThrow(/Invalid saved/);
        expect(f.events).toEqual([]); expect(callsOf(f, 'slash.ack')).toEqual([]);
        for (const hook of [retireMacros, beforeCallback, afterCallback, afterExecution]) expect(hook).not.toHaveBeenCalled();
    });
    test.each(['throw', 'pagehide', 'freeze'])('saved preset listener %s cannot deliver the later event retry or refresh stale state', async mode => {
        const entered = Promise.withResolvers(), resume = Promise.withResolvers(), afterCallback = jest.fn(), afterExecution = jest.fn();
        const f = fixture({ afterCallback, afterExecution,
            onRequest: operation => operation === 'presets.mutate' ? savedPresetCallbacks('Named')[0] : undefined,
            replies: [{ state: 'error', requiresReview: true, error: { message: 'Saved preset listener failed' }, ...graph(2) }],
            onEmit: async () => { entered.resolve(); await resume.promise; if (mode === 'throw') throw Error('Saved preset listener failed'); },
        });
        const writing = f.bridge.mutatePreset('load', 'Named'), rejected = expect(writing).rejects.toThrow();
        await entered.promise;
        if (mode !== 'throw') f.listeners.get(mode)();
        resume.resolve(); await rejected;
        expect(f.events).toEqual([{ event: 'oai_preset_changed_after', args: [] }]);
        expect(callsOf(f, 'presets.mutate')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')).toHaveLength(mode === 'throw' ? 1 : 0);
        if (mode === 'throw') expect(callsOf(f, 'slash.ack')[0].args.error).toEqual({ message: 'Saved preset listener failed' });
        expect(afterCallback).not.toHaveBeenCalled(); expect(afterExecution).not.toHaveBeenCalled();
        await expect(f.bridge.mutatePreset('load', 'Named')).rejects.toThrow('disposed');
    });
});

describe('managed source preset deletion transport', () => {
    const argsFor = () => ({ kind: 'chat-completion', name: 'Named', expectedRevision: 'named-revision', expectedActiveRevision: 'active-revision', catalog: [{ name: 'Named', revision: 'named-revision' }, { name: 'Other', revision: 'other-revision' }], selectFallback: true, revisions: [] });
    test('snapshots deletion observations before awaited dispatch and retires on its verified terminal receipt', async () => {
        const waiting = Promise.withResolvers(), f = fixture({ beforeStart: () => waiting.promise, onRequest: operation => operation === 'presets.mutate' ? { state: 'done', result: true, requiresReview: true } : undefined });
        const args = argsFor(), expected = structuredClone(args), writing = f.bridge.deleteSourcePreset(args);
        args.catalog[1].revision = 'late mutation'; waiting.resolve();
        await expect(writing).resolves.toBe(true);
        expect(f.calls).toEqual([{ operation: 'presets.mutate', args: { invocationId: expect.any(String), action: 'delete-source', ...expected } }]);
        expect(f.bridge.isActive()).toBe(false);
        await expect(f.bridge.deleteSourcePreset(expected)).rejects.toThrow('disposed');
        expect(f.calls).toHaveLength(1);
    });
    test.each(['admission', 'observation'])('does not retry lost deletion %s receipts', async phase => {
        const f = fixture({ onRequest: operation => { if (operation === (phase === 'admission' ? 'presets.mutate' : 'slash.poll')) throw Error('Lost deletion receipt'); } });
        await expect(f.bridge.deleteSourcePreset(argsFor())).rejects.toThrow();
        await expect(f.bridge.deleteSourcePreset(argsFor())).rejects.toThrow('disposed');
        expect(callsOf(f, 'presets.mutate')).toHaveLength(1);
    });
    test('rejects malformed deletion envelopes before transport and does not invoke accessors', async () => {
        const f = fixture(), getter = Object.defineProperty({}, 'name', { enumerable: true, get() { throw Error('Getter must not run'); } });
        for (const patch of [{ extra: true }, { kind: 'context' }, { expectedRevision: null }, { expectedActiveRevision: '' }, { selectFallback: 1 }, { catalog: [] }, { catalog: [getter] }, { revisions: [{}] }]) await expect(f.bridge.deleteSourcePreset({ ...argsFor(), ...patch })).rejects.toThrow();
        expect(f.calls).toEqual([]);
    });
});

describe('managed source preset rename transport', () => {
    const argsFor = () => ({ kind: 'chat-completion', name: 'Named', newName: 'Renamed % #', expectedRevision: 'named-revision', expectedNewRevision: null, expectedActiveRevision: 'active-revision', catalog: [{ name: 'Named', revision: 'named-revision' }], preset: { temperature: 0.71, prompts: [], extensions: { retained: true } }, revisions: [] });
    test('snapshots current settings and inspected revisions before awaited dispatch and retires on completion', async () => {
        const waiting = Promise.withResolvers(), f = fixture({ beforeStart: () => waiting.promise, onRequest: operation => operation === 'presets.mutate' ? { state: 'done', result: true, requiresReview: true } : undefined });
        const args = argsFor(), expected = structuredClone(args), writing = f.bridge.renameSourcePreset(args);
        args.catalog[0].revision = 'late'; args.preset.temperature = 0.01; waiting.resolve(); await expect(writing).resolves.toBe(true);
        expect(f.calls).toEqual([{ operation: 'presets.mutate', args: { invocationId: expect.any(String), action: 'rename-source', ...expected } }]);
        await expect(f.bridge.renameSourcePreset(expected)).rejects.toThrow('disposed'); expect(f.calls).toHaveLength(1);
    });
    test.each(['admission', 'observation'])('never retries a lost rename %s receipt', async phase => {
        const f = fixture({ onRequest: operation => { if (operation === (phase === 'admission' ? 'presets.mutate' : 'slash.poll')) throw Error('lost rename receipt'); } });
        await expect(f.bridge.renameSourcePreset(argsFor())).rejects.toThrow();
        await expect(f.bridge.renameSourcePreset(argsFor())).rejects.toThrow('disposed'); expect(callsOf(f, 'presets.mutate')).toHaveLength(1);
    });
    test('rejects malformed revision envelopes and private preset fields without transport', async () => {
        const f = fixture(), accessor = Object.defineProperty({}, 'name', { enumerable: true, get() { throw Error('must not run'); } });
        for (const patch of [{ extra: true }, { kind: 'context' }, { expectedRevision: null }, { expectedNewRevision: false }, { expectedActiveRevision: '' }, { catalog: [] }, { catalog: [accessor] }, { revisions: [{}] }, { preset: { api_key: 'secret' } }]) await expect(f.bridge.renameSourcePreset({ ...argsFor(), ...patch })).rejects.toThrow();
        expect(f.calls).toEqual([]);
    });
});

describe('managed source preset save transport', () => {
    const argsFor = () => ({ name: 'Named', expectedRevision: null, expectedActiveRevision: 'active-revision', preset: { temperature: 0.4, opaque: { values: [null, true] } } });
    test.each([null, 'file-revision'])('publishes exact literal arguments with file revision %p and requires retirement before returning', async expectedRevision => {
        const afterExecution = jest.fn(), waiting = Promise.withResolvers();
        const f = fixture({ afterExecution, beforeStart: () => waiting.promise, onRequest: operation => operation === 'presets.mutate' ? { state: 'done', result: true, requiresReview: true } : undefined });
        const args = { ...argsFor(), expectedRevision }, expected = structuredClone(args), writing = f.bridge.saveSourcePreset(args);
        args.preset.opaque.values.push('late');
        waiting.resolve(); await expect(writing).resolves.toBe(true);
        expect(f.calls).toEqual([{ operation: 'presets.mutate', args: { invocationId: expect.any(String), action: 'save-source', ...expected } }]);
        expect(f.bridge.isActive()).toBe(false); expect(afterExecution).not.toHaveBeenCalled();
        await expect(f.bridge.saveSourcePreset(expected)).rejects.toThrow('disposed');
        expect(callsOf(f, 'presets.mutate')).toHaveLength(1);
    });
    test('awaits filtered BEFORE listeners and their save callback followed by both saved AFTER events before retirement', async () => {
        const entered = Promise.withResolvers(), resume = Promise.withResolvers(), capabilityId = randomUUID();
        const event = { preset: { temperature: 0.4 }, presetName: 'Named', presetNameBefore: 'Old', settings: {}, settingsToUpdate: {}, savePreset: { __browserSlash: 'function', method: 'preset.save', id: capabilityId, context: 'save-before' } };
        const before = callback('save-before', 'event', [event], { event: 'oai_preset_changed_before' });
        const afterExecution = jest.fn();
        let f;
        f = fixture({ afterExecution, onEmit: async (name, value) => {
            if (name !== 'oai_preset_changed_before') {
                expect(['oai_preset_changed_after', 'preset_changed']).toContain(name);
                return;
            }
            expect(name).toBe('oai_preset_changed_before'); expect(f.bridge.isActive()).toBe(true);
            await value.savePreset('Named', { temperature: 0.3 }, false);
            entered.resolve(); await resume.promise;
            value.preset.temperature = 0.3;
        }, replies: [before, { state: 'done', result: { __browserSlash: 'undefined' }, ...graph(1) }, before, ...savedPresetCallbacks('Named', 2), { state: 'done', result: true, requiresReview: true, ...graph(4) }],
        onRequest: operation => operation === 'slash.call' ? { state: 'pending' } : undefined });
        const writing = f.bridge.saveSourcePreset(argsFor());
        await entered.promise; expect(f.bridge.isActive()).toBe(true); expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        resume.resolve(); await expect(writing).resolves.toBe(true);
        expect(callsOf(f, 'presets.mutate')).toHaveLength(1); expect(callsOf(f, 'slash.start')).toHaveLength(0);
        expect(callsOf(f, 'slash.call')[0].args).toMatchObject({ method: 'preset.save', target: capabilityId, args: ['Named', { temperature: 0.3 }, false] });
        expect(callsOf(f, 'slash.ack')).toHaveLength(3);
        expect(callsOf(f, 'slash.ack')[0].args.result[0].preset).toEqual({ temperature: 0.3 });
        expect(f.events).toEqual([{ event: 'oai_preset_changed_before', args: [expect.objectContaining({ preset: { temperature: 0.3 } })] },
            { event: 'oai_preset_changed_after', args: [] }, { event: 'preset_changed', args: [{ apiId: 'openai', name: 'Named' }] }]);
        expect(f.bridge.isActive()).toBe(false); expect(afterExecution).not.toHaveBeenCalled();
    });
    test.each([
        { state: 'done', result: false, requiresReview: true }, { state: 'done', result: true },
        { state: 'done', result: true, requiresReview: 'true' }, { state: 'done', result: 'true', requiresReview: true },
        { state: 'done', result: { result: true, requiresReview: true }, requiresReview: true },
        { status: 'duplicate' }, { state: 'unknown' },
    ])('rejects unverified or duplicate receipts without replay (%p)', async reply => {
        const afterExecution = jest.fn(), f = fixture({ afterExecution, onRequest: operation => operation === 'presets.mutate' ? reply : undefined });
        await expect(f.bridge.saveSourcePreset(argsFor())).rejects.toThrow();
        await expect(f.bridge.saveSourcePreset(argsFor())).rejects.toThrow('disposed');
        expect(callsOf(f, 'presets.mutate')).toHaveLength(1); expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
        expect(afterExecution).not.toHaveBeenCalled();
    });
    test.each(['admission', 'observation'])('never retries a lost %s receipt', async phase => {
        const f = fixture({ onRequest: operation => { if (operation === (phase === 'admission' ? 'presets.mutate' : 'slash.poll')) throw Error('Lost response'); } });
        await expect(f.bridge.saveSourcePreset(argsFor())).rejects.toThrow();
        await expect(f.bridge.saveSourcePreset(argsFor())).rejects.toThrow('disposed');
        expect(callsOf(f, 'presets.mutate')).toHaveLength(1); expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });
    test('rejects malformed exact arguments, private data, non-JSON graphs and oversize inputs before transport', async () => {
        const f = fixture(), cycle = {}; cycle.child = cycle;
        const getter = Object.defineProperty({}, 'temperature', { enumerable: true, get() { throw Error('Getter must not run'); } });
        const args = argsFor();
        for (const patch of [{ extra: true }, { name: '../escape' }, { name: 'in_use' }, { name: 'é'.repeat(101) }, { expectedRevision: undefined }, { expectedRevision: '' }, { expectedActiveRevision: '' }, { preset: [] }, { preset: new Date() }, { preset: { value: undefined } }, { preset: { value: NaN } }, { preset: { value: 1n } }, { preset: { value: () => {} } }, { preset: { [Symbol('key')]: true } }, { preset: { api_key: 'private' } }, { preset: { content: 'https://user:password@example.test' } }, { preset: cycle }, { preset: getter }, { preset: { values: Array(2) } }, { preset: { content: 'é'.repeat(524_288) } }]) await expect(f.bridge.saveSourcePreset({ ...args, ...patch })).rejects.toThrow();
        const { expectedRevision, ...missing } = args;
        await expect(f.bridge.saveSourcePreset(missing)).rejects.toThrow('exact');
        await expect(f.bridge.saveSourcePreset(Object.defineProperty({ ...args }, 'name', { get() { throw Error('Getter must not run'); } }))).rejects.toThrow('exact');
        await expect(f.bridge.mutatePreset('save-source', 'Named')).rejects.toThrow('action');
        expect(f.request).not.toHaveBeenCalled();
    });
});

describe('managed tokenizer selection transport', () => {
    test.each([['', 'best_match'], ['best_match', 'best_match'], ['unmatched', '']])('literal %p keeps no-op/current/missing receipts active', async (name, result) => {
        const afterExecution = jest.fn(), f = fixture({ afterExecution, onRequest: operation => operation === 'tokenizer.select' ? { state: 'done', result } : undefined });
        await expect(f.bridge.mutateTokenizer(name)).resolves.toBe(result);
        expect(callsOf(f, 'tokenizer.select')[0].args).toEqual({ invocationId: expect.any(String), name });
        expect(f.bridge.isActive()).toBe(true); expect(afterExecution).toHaveBeenCalledTimes(1);
    });
    test('changed selection retires before any stale continuation or callback acknowledgement', async () => {
        const afterCallback = jest.fn(), afterExecution = jest.fn();
        let f;
        const command = { name: 'tokenizer', callback: (_args, name) => f.bridge.mutateTokenizer(name) };
        f = fixture({ commands: { tokenizer: command }, afterCallback, afterExecution, onRequest(operation, _args, calls) {
            if (operation === 'slash.poll') return callback('tokenizer-write', 'command', {}, {
                commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, value: 'Llama 3',
            });
            if (operation === 'tokenizer.select') return { state: 'done', result: 'llama3', requiresReview: true };
        } });
        await expect(start(f, '/tokenizer Llama 3 | /pass stale')).rejects.toThrow('disposed');
        expect(callsOf(f, 'tokenizer.select')).toHaveLength(1); expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        expect(afterCallback).not.toHaveBeenCalled(); expect(afterExecution).not.toHaveBeenCalled();
    });
    test.each(['admission', 'observation'])('lost %s cancels without replay', async phase => {
        const f = fixture({ onRequest: operation => {
            if (operation === 'tokenizer.select' && phase === 'observation') return { state: 'pending' };
            if (operation === (phase === 'admission' ? 'tokenizer.select' : 'slash.poll')) throw Error('lost response');
        } });
        await expect(f.bridge.mutateTokenizer('Llama 3')).rejects.toThrow('uncertain');
        await expect(f.bridge.mutateTokenizer('Llama 3')).rejects.toThrow('disposed');
        expect(callsOf(f, 'tokenizer.select')).toHaveLength(1); expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });
    test.each([undefined, null, false, 12, {}, [], 'a\0b'])('rejects nonscalar name %p before transport', async name => {
        const f = fixture();
        await expect(f.bridge.mutateTokenizer(name)).rejects.toThrow(); expect(f.request).not.toHaveBeenCalled();
    });
    test.each([{ state: 'done', result: 12 }, { state: 'unrecognized' }])('unknown or unverifiable receipt never replays %#', async reply => {
        const f = fixture({ onRequest: operation => operation === 'tokenizer.select' ? reply : undefined });
        await expect(f.bridge.mutateTokenizer('Llama 3')).rejects.toThrow();
        expect(f.bridge.isActive()).toBe(false); expect(callsOf(f, 'tokenizer.select')).toHaveLength(1);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });
    test('parent cancellation during the pre-admission checkpoint never publishes a selector late', async () => {
        let enter, release;
        const entered = new Promise(resolve => { enter = resolve; }), blocked = new Promise(resolve => { release = resolve; });
        const f = fixture({ beforeStart: async () => { enter(); await blocked; } });
        const Controller = f.modules['/scripts/slash-commands/SlashCommandAbortController.js'].SlashCommandAbortController;
        const controller = new Controller(), mutation = f.bridge.mutateTokenizer('Llama 3', controller);
        const rejected = expect(mutation).rejects.toThrow('aborted');
        await entered; controller.abort('parent stopped'); await rejected;
        release(); await Promise.resolve();
        expect(callsOf(f, 'tokenizer.select')).toHaveLength(0);
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
    });
    test('disposed owner cannot resume delayed admission', async () => {
        let enter, release;
        const entered = new Promise(resolve => { enter = resolve; }), afterExecution = jest.fn();
        const f = fixture({ afterExecution, onRequest: operation => {
            if (operation === 'tokenizer.select') { enter(); return new Promise(resolve => { release = resolve; }); }
        } });
        const mutation = f.bridge.mutateTokenizer('Llama 3'), rejected = expect(mutation).rejects.toThrow('disposed');
        await entered; f.bridge.dispose(); await rejected;
        release({ state: 'done', result: 'llama3', requiresReview: true }); await Promise.resolve();
        expect(afterExecution).not.toHaveBeenCalled(); expect(callsOf(f, 'tokenizer.select')).toHaveLength(1);
    });
});

describe('managed tag assignment transport', () => {
    test.each(['add', 'remove'])('%s transports literal arguments once and keeps false no-ops active', async action => {
        const afterExecution = jest.fn();
        const f = fixture({ afterExecution, onRequest: operation => operation === 'tags.mutate' ? { state: 'done', result: 'false' } : undefined });
        await expect(f.bridge.mutateTag(action, '{{char}}', '{{literal}}')).resolves.toBe('false');
        expect(callsOf(f, 'tags.mutate')[0].args).toEqual({ invocationId: expect.any(String), action, name: '{{char}}', tagName: '{{literal}}' });
        expect(f.bridge.isActive()).toBe(true);
        expect(afterExecution).toHaveBeenCalledTimes(1);
    });
    test.each(['add', 'remove'])('%s publication retires the realm without post-execution hooks', async action => {
        const afterExecution = jest.fn();
        const f = fixture({ afterExecution, onRequest: operation => operation === 'tags.mutate' ? { state: 'done', result: 'true', requiresReview: true } : undefined });
        await expect(f.bridge.mutateTag(action, undefined, 'New')).resolves.toBe('true');
        await expect(f.bridge.mutateTag(action, undefined, 'New')).rejects.toThrow('disposed');
        expect(afterExecution).not.toHaveBeenCalled();
        expect(callsOf(f, 'tags.mutate')).toHaveLength(1);
    });
    test.each([false, true, '', 'true', 'other'])('rejects unverified result %p without replay', async result => {
        const f = fixture({ onRequest: operation => operation === 'tags.mutate' ? { state: 'done', result } : undefined });
        await expect(f.bridge.mutateTag('add', undefined, 'New')).rejects.toThrow('verified');
        await expect(f.bridge.mutateTag('add', undefined, 'New')).rejects.toThrow('disposed');
        expect(callsOf(f, 'tags.mutate')).toHaveLength(1);
    });
    test.each(['admission', 'observation'])('lost %s is uncertain and cannot be replayed', async phase => {
        const f = fixture({ onRequest: operation => {
            if (operation === 'tags.mutate' && phase === 'observation') return { state: 'pending' };
            if (operation === (phase === 'admission' ? 'tags.mutate' : 'slash.poll')) throw Error('lost response');
        } });
        await expect(f.bridge.mutateTag('remove', 'Ada', 'New')).rejects.toThrow(/uncertain/);
        await expect(f.bridge.mutateTag('remove', 'Ada', 'New')).rejects.toThrow('disposed');
        expect(callsOf(f, 'tags.mutate')).toHaveLength(1);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });
    test.each([['set', undefined, 'New'], ['add', {}, 'New'], ['remove', 'Ada', []], ['add', undefined, 'a\0b']])('rejects malformed arguments before transport', async (action, name, tagName) => {
        const f = fixture();
        await expect(f.bridge.mutateTag(action, name, tagName)).rejects.toThrow();
        expect(f.request).not.toHaveBeenCalled();
    });
    test('late admission cannot resume a disposed mutation', async () => {
        let release, enter;
        const entered = new Promise(resolve => { enter = resolve; });
        const afterExecution = jest.fn();
        const f = fixture({ afterExecution, onRequest: operation => {
            if (operation === 'tags.mutate') { enter(); return new Promise(resolve => { release = resolve; }); }
        } });
        const mutation = f.bridge.mutateTag('add', undefined, 'New');
        const rejected = expect(mutation).rejects.toThrow('disposed');
        await entered; f.bridge.dispose(); await rejected;
        release({ state: 'done', result: 'true', requiresReview: true });
        await Promise.resolve();
        expect(afterExecution).not.toHaveBeenCalled();
        expect(callsOf(f, 'tags.mutate')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
    });
    test('tag publication inside a source callback retires before its ACK or stale continuation', async () => {
        const afterCallback = jest.fn(), afterExecution = jest.fn();
        let f;
        const command = { name: 'tag-add', callback: () => f.bridge.mutateTag('add', 'Ada', 'New') };
        f = fixture({ commands: { 'tag-add': command }, afterCallback, afterExecution, onRequest(operation, _args, calls) {
            if (operation === 'slash.poll') return callback('tag-write', 'command', {}, {
                commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, value: 'New',
            });
            if (operation === 'tags.mutate') return { state: 'done', result: 'true', requiresReview: true };
        } });
        await expect(start(f, '/tag-add New | /pass stale')).rejects.toThrow('disposed');
        expect(callsOf(f, 'tags.mutate')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        expect(afterCallback).not.toHaveBeenCalled();
        expect(afterExecution).not.toHaveBeenCalled();
    });
});

describe('managed two-phase tag import transport', () => {
    const revision = 'a'.repeat(64);
    const preview = () => ({ revision, characterName: 'Ada', mode: 'ask', candidates: [{ kind: 'existing', name: '{{literal}}' }, { kind: 'new', name: '<tag>' }] });
    const decision = () => ({ action: 'selected', selected: [1], remember: false });
    test('preview transports resolved literals without a mutation invocation or execution hook', async () => {
        const afterExecution = jest.fn(), f = fixture({ afterExecution, onRequest: operation => operation === 'tags.import.preview' ? { status: 'done', result: preview() } : undefined });
        const value = await f.bridge.previewTagImport('{{char}}', 'ask');
        expect(value).toEqual(preview());
        expect(Object.isFrozen(value)).toBe(true); expect(Object.isFrozen(value.candidates[0])).toBe(true);
        expect(f.calls).toEqual([{ operation: 'tags.import.preview', args: { name: '{{char}}', mode: 'ask' } }]);
        expect(afterExecution).not.toHaveBeenCalled(); expect(f.bridge.isActive()).toBe(true);
    });
    test('bounded previews larger than the generic Slash result budget remain complete', async () => {
        const candidate = { kind: 'new', name: 'x'.repeat(65536) }, value = { ...preview(), candidates: Array(40).fill(candidate) };
        const f = fixture({ onRequest: operation => operation === 'tags.import.preview' ? value : undefined });
        const received = await f.bridge.previewTagImport();
        expect(received).toEqual(value); expect(f.bridge.isActive()).toBe(true);
    });
    test.each([101, 1000])('oversized candidate list %s is rejected rather than truncated', async length => {
        const f = fixture({ onRequest: operation => operation === 'tags.import.preview' ? { ...preview(), candidates: Array(length).fill({ kind: 'new', name: 'X' }) } : undefined });
        await expect(f.bridge.previewTagImport()).rejects.toThrow('budget');
        expect(callsOf(f, 'tags.import')).toHaveLength(0);
    });
    test.each([['false', undefined], ['false', true], ['true', true]])('result %s review=%s retires on publication, including remember-only false', async (result, requiresReview) => {
        const afterExecution = jest.fn(), f = fixture({ afterExecution, onRequest: operation => operation === 'tags.import' ? { state: 'done', result, ...(requiresReview ? { requiresReview } : {}) } : undefined });
        const choice = decision();
        await expect(f.bridge.importTags('{{char}}', 'ask', revision, choice)).resolves.toBe(result);
        expect(callsOf(f, 'tags.import')[0].args).toEqual({ invocationId: expect.stringMatching(/^[0-9a-f-]{36}$/), name: '{{char}}', mode: 'ask', revision, decision: choice });
        expect(f.bridge.isActive()).toBe(requiresReview !== true);
        expect(afterExecution).toHaveBeenCalledTimes(requiresReview ? 0 : 1);
    });
    test.each(['admission', 'observation'])('lost %s fences the realm without resubmitting import', async phase => {
        const f = fixture({ onRequest: operation => {
            if (operation === 'tags.import' && phase === 'observation') return { state: 'pending' };
            if (operation === (phase === 'admission' ? 'tags.import' : 'slash.poll')) throw Error('lost response');
        } });
        await expect(f.bridge.importTags(undefined, undefined, revision, decision())).rejects.toThrow('uncertain');
        await expect(f.bridge.importTags(undefined, undefined, revision, decision())).rejects.toThrow('disposed');
        expect(callsOf(f, 'tags.import')).toHaveLength(1);
    });
    test('captures a caller decision before awaiting and rejects getters without invoking them', async () => {
        let release, enter;
        const entered = new Promise(resolve => { enter = resolve; });
        const f = fixture({ beforeStart: () => { enter(); return new Promise(resolve => { release = resolve; }); }, onRequest: operation => operation === 'tags.import' ? { state: 'done', result: 'false' } : undefined });
        const choice = decision(), pending = f.bridge.importTags(undefined, 'ask', revision, choice);
        await entered; choice.selected[0] = 0; choice.remember = true; release(); await pending;
        expect(callsOf(f, 'tags.import')[0].args.decision).toEqual(decision());
        const getter = jest.fn(() => [0]), invalid = Object.defineProperty(decision(), 'selected', { enumerable: true, get: getter });
        await expect(f.bridge.importTags(undefined, 'ask', revision, invalid)).rejects.toThrow('plain data');
        expect(getter).not.toHaveBeenCalled(); expect(callsOf(f, 'tags.import')).toHaveLength(1);
    });
    test.each([false, true, '', 'true'])('rejects unverified import result %p', async result => {
        const f = fixture({ onRequest: operation => operation === 'tags.import' ? { state: 'done', result } : undefined });
        await expect(f.bridge.importTags(undefined, undefined, revision, decision())).rejects.toThrow('verified');
        expect(f.bridge.isActive()).toBe(false); expect(callsOf(f, 'tags.import')).toHaveLength(1);
    });
    test('late preview cannot escape disposal and malformed preview accessors are never read', async () => {
        let release, enter;
        const entered = new Promise(resolve => { enter = resolve; });
        const f = fixture({ onRequest: operation => {
            if (operation === 'tags.import.preview') { enter(); return new Promise(resolve => { release = resolve; }); }
        } });
        const pending = f.bridge.previewTagImport(); await entered; f.bridge.dispose(); release(preview());
        await expect(pending).rejects.toThrow('disposed');
        const getter = jest.fn(() => []), bad = Object.defineProperty(preview(), 'candidates', { enumerable: true, get: getter });
        const other = fixture({ onRequest: operation => operation === 'tags.import.preview' ? bad : undefined });
        await expect(other.bridge.previewTagImport()).rejects.toThrow('plain data'); expect(getter).not.toHaveBeenCalled();
    });
    test('denied/disposed import rejects before reading a caller decision accessor', async () => {
        const getter = jest.fn(() => 'selected'), choice = Object.defineProperty(decision(), 'action', { enumerable: true, get: getter });
        const f = fixture({ enabled: false });
        await expect(f.bridge.importTags(undefined, undefined, revision, choice)).rejects.toThrow('approval');
        f.bridge.dispose();
        await expect(f.bridge.importTags(undefined, undefined, revision, choice)).rejects.toThrow('disposed');
        expect(getter).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
    });
    test('source import publication retires before callback ACK or post-execution hooks', async () => {
        const afterCallback = jest.fn(), afterExecution = jest.fn(); let f;
        const command = { name: 'tag-import', callback: () => f.bridge.importTags('Ada', 'ask', revision, decision()) };
        f = fixture({ commands: { 'tag-import': command }, afterCallback, afterExecution, onRequest(operation, _args, calls) {
            if (operation === 'slash.poll') return callback('import-write', 'command', {}, { commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, value: '' });
            if (operation === 'tags.import') return { state: 'done', result: 'false', requiresReview: true };
        } });
        await expect(start(f, '/tag-import | /pass forbidden')).rejects.toThrow('disposed');
        expect(callsOf(f, 'tags.import')).toHaveLength(1); expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        expect(afterCallback).not.toHaveBeenCalled(); expect(afterExecution).not.toHaveBeenCalled();
    });
});

describe('source media navigation transport', () => {
    const candidate = () => ({ name: 'Ada', mes: 'Canonical', vendor: { kept: true }, extra: { media_display: 'gallery', media_index: 1, media: [{ type: 'image', url: 'one.png' }, { type: 'image', url: 'two.png' }] } });
    test('captures hook-owned raw metadata once before awaiting and retires after publication', async () => {
        let release;
        const message = candidate(), beforeStart = () => new Promise(resolve => { release = resolve; });
        const f = fixture({ beforeStart, replies: [{ state: 'done', result: '1', requiresReview: true }] });
        const pending = f.bridge.navigateMedia(0, message, 'right'); message.vendor.kept = false; message.extra.media_index = 0;
        release(); await expect(pending).resolves.toBe('1');
        const calls = callsOf(f, 'media.navigate'); expect(calls).toHaveLength(1);
        expect(calls[0].args).toMatchObject({ messageId: 0, direction: 'right', message: { vendor: { kept: true }, extra: { media_index: 1 } } });
        await expect(f.bridge.navigateMedia(0, candidate(), 'left')).rejects.toThrow('disposed'); expect(callsOf(f, 'media.navigate')).toHaveLength(1);
    });
    test('keeps an unchanged publication usable and requires an exact verified index receipt', async () => {
        const f = fixture({ replies: [{ state: 'done', result: '1' }, { state: 'done', result: '0' }] });
        await expect(f.bridge.navigateMedia(0, candidate(), 'right')).resolves.toBe('1');
        await expect(f.bridge.navigateMedia(0, candidate(), 'left')).rejects.toThrow('verified index receipt');
        await expect(f.bridge.navigateMedia(0, candidate(), 'right')).rejects.toThrow('disposed');
    });
    test('does not replay a lost navigation admission', async () => {
        const f = fixture({ onRequest: operation => { if (operation === 'media.navigate') throw Error('lost response'); } });
        await expect(f.bridge.navigateMedia(0, candidate(), 'right')).rejects.toThrow(/uncertain.*lost response/);
        await expect(f.bridge.navigateMedia(0, candidate(), 'right')).rejects.toThrow('disposed'); expect(callsOf(f, 'media.navigate')).toHaveLength(1);
    });
    test.each(['undefined', 'function', 'cycle', 'accessor', 'sparse', 'array-key', 'nonfinite', 'oversized'])('rejects %s source hook values before admission instead of silently changing JSON', async kind => {
        const f = fixture(), message = candidate();
        if (kind === 'undefined') message.vendor.bad = undefined;
        else if (kind === 'function') message.vendor.bad = () => {};
        else if (kind === 'cycle') message.vendor.bad = message;
        else if (kind === 'accessor') Object.defineProperty(message.vendor, 'bad', { enumerable: true, get() { throw Error('Must not evaluate getter'); } });
        else if (kind === 'sparse') message.vendor.bad = new Array(1);
        else if (kind === 'array-key') { message.vendor.bad = []; message.vendor.bad.custom = 1; }
        else if (kind === 'nonfinite') message.vendor.bad = Infinity;
        else message.vendor.bad = '雪'.repeat(800000);
        await expect(f.bridge.navigateMedia(0, message, 'right')).rejects.toThrow(/JSON|byte budget/); expect(f.calls).toEqual([]);
    });
});

describe('source media display transport', () => {
    test.each(['list', 'gallery'])('captures %s once and retires after publication', async display => {
        const f = fixture({ replies: [{ state: 'done', result: display, requiresReview: true }] });
        await expect(f.bridge.setMediaDisplay(0, display)).resolves.toBe(display);
        expect(callsOf(f, 'media.display')).toEqual([{ operation: 'media.display', args: { invocationId: expect.any(String), messageId: 0, display } }]);
        await expect(f.bridge.setMediaDisplay(0, display)).rejects.toThrow('disposed');
    });
    test('keeps unchanged rows usable but retires after a mismatching receipt', async () => {
        const f = fixture({ replies: [{ state: 'done', result: 'list' }, { state: 'done', result: 'gallery' }] });
        await expect(f.bridge.setMediaDisplay(0, 'list')).resolves.toBe('list');
        await expect(f.bridge.setMediaDisplay(0, 'list')).rejects.toThrow('verified display receipt');
        await expect(f.bridge.setMediaDisplay(0, 'gallery')).rejects.toThrow('disposed');
    });
    test('never replays lost display admissions', async () => {
        const f = fixture({ onRequest: operation => { if (operation === 'media.display') throw Error('lost response'); } });
        await expect(f.bridge.setMediaDisplay(0, 'gallery')).rejects.toThrow(/uncertain.*lost response/);
        await expect(f.bridge.setMediaDisplay(0, 'gallery')).rejects.toThrow('disposed');
        expect(callsOf(f, 'media.display')).toHaveLength(1);
    });
    test.each([[-1, 'list'], [0.5, 'gallery'], [0, 'grid'], ['0', 'list']])('rejects invalid display inputs %s/%s without admission', async (messageId, display) => {
        const f = fixture();
        await expect(f.bridge.setMediaDisplay(messageId, display)).rejects.toThrow('Media display requires');
        expect(f.calls).toEqual([]);
    });
});
describe('source image caption transport', () => {
    test('captures exact caption text once and retires after publication', async () => {
        const caption = 'Literal <b>{{macro}}</b> 第二张';
        const f = fixture({ replies: [{ state: 'done', result: caption, requiresReview: true }] });
        await expect(f.bridge.setMediaCaption(3, 1, caption)).resolves.toBe(caption);
        expect(callsOf(f, 'media.caption')).toEqual([{ operation: 'media.caption', args: { invocationId: expect.any(String), messageId: 3, mediaIndex: 1, caption } }]);
        await expect(f.bridge.setMediaCaption(3, 1, caption)).rejects.toThrow('disposed');
    });
    test('retires after a mismatching caption receipt and never retries', async () => {
        const f = fixture({ replies: [{ state: 'done', result: 'Other caption' }] });
        await expect(f.bridge.setMediaCaption(0, 0, 'Requested')).rejects.toThrow('verified caption receipt');
        await expect(f.bridge.setMediaCaption(0, 0, 'Requested')).rejects.toThrow('disposed');
        expect(callsOf(f, 'media.caption')).toHaveLength(1);
    });
    test('never replays lost caption admissions', async () => {
        const f = fixture({ onRequest: operation => { if (operation === 'media.caption') throw Error('lost response'); } });
        await expect(f.bridge.setMediaCaption(0, 0, 'Draft')).rejects.toThrow(/uncertain.*lost response/);
        await expect(f.bridge.setMediaCaption(0, 0, 'Draft')).rejects.toThrow('disposed');
        expect(callsOf(f, 'media.caption')).toHaveLength(1);
    });
    test.each([
        [-1, 0, 'x'], [0.5, 0, 'x'], [0, -1, 'x'], [0, 0.5, 'x'], [0, 0, null], [0, 0, undefined], [0, 0, 7], [0, 0, ['x']], [0, 0, 'x'.repeat(4097)],
    ])('rejects invalid caption inputs %p/%p/%p without admission', async (messageId, mediaIndex, caption) => {
        const f = fixture();
        await expect(f.bridge.setMediaCaption(messageId, mediaIndex, caption)).rejects.toThrow('Media caption requires');
        expect(f.calls).toEqual([]);
    });
});
describe('source message file removal transport', () => {
    test('uses one managed admission and runs retained continuation only after a verified receipt', async () => {
        const order = [];
        const f = fixture({
            replies: [{ state: 'done', result: { remaining: 2, deleted: true, url: '/user/files/target.txt' } }],
            afterExecution: () => { order.push('afterExecution'); },
        });
        const onContinued = jest.fn(() => { order.push('continued'); });
        const result = await f.bridge.removeMessageFile(4, 1, onContinued);
        expect(result).toEqual({ remaining: 2, deleted: true, url: '/user/files/target.txt' });
        expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
        expect(callsOf(f, 'messages.file.delete')).toHaveLength(1);
        expect(callsOf(f, 'messages.file.delete')[0].args).toMatchObject({ invocationId: expect.stringMatching(/^[0-9a-f-]{36}$/i), messageId: 4, fileIndex: 1 });
        expect(Object.keys(callsOf(f, 'messages.file.delete')[0].args).sort()).toEqual(['fileIndex', 'invocationId', 'messageId']);
        expect(onContinued).toHaveBeenCalledTimes(1);
        expect(order).toEqual(['continued', 'afterExecution']);
        expect(f.bridge.isActive()).toBe(true);
    });
    test('skips old-frame continuation and retires after default review', async () => {
        const onContinued = jest.fn();
        const f = fixture({ replies: [{ state: 'done', requiresReview: true, result: { remaining: 0, deleted: false, url: '/user/files/last.txt' } }] });
        await f.bridge.removeMessageFile(0, 0, onContinued);
        expect(onContinued).not.toHaveBeenCalled();
        expect(f.bridge.isActive()).toBe(false);
        expect(callsOf(f, 'messages.file.delete')).toHaveLength(1);
        await expect(f.bridge.removeMessageFile(0, 0, onContinued)).rejects.toThrow('disposed');
        expect(callsOf(f, 'messages.file.delete')).toHaveLength(1);
    });
    test('rejects invalid indices before admission and never replays an unverified result', async () => {
        const f = fixture({ replies: [{ state: 'done', result: { remaining: 1, deleted: 'yes', url: '/user/files/bad.txt' } }] });
        await expect(f.bridge.removeMessageFile(-1, 0)).rejects.toThrow('nonnegative safe integer');
        await expect(f.bridge.removeMessageFile(0, 0.5)).rejects.toThrow('nonnegative safe integer');
        expect(f.calls).toEqual([]);
        await expect(f.bridge.removeMessageFile(0, 0)).rejects.toThrow('verified result');
        expect(callsOf(f, 'messages.file.delete')).toHaveLength(1);
        await expect(f.bridge.removeMessageFile(0, 0)).rejects.toThrow('disposed');
        expect(callsOf(f, 'messages.file.delete')).toHaveLength(1);
    });
});

describe('source message media unlink transport', () => {
    test.each([false, true])('publishes only selected metadata and awaits verified continuation before snapshot refresh (all=%s)', async all => {
        const order = [];
        const f = fixture({ replies: [{ state: 'done', result: { remaining: all ? 0 : 2 } }], afterExecution: () => { order.push('afterExecution'); } });
        const onContinued = jest.fn(async result => { order.push(['continued', result.remaining]); await Promise.resolve(); order.push('continued-end'); });
        await expect(f.bridge.unlinkMessageMedia(4, 1, all, onContinued)).resolves.toEqual({ remaining: all ? 0 : 2 });
        const calls = callsOf(f, 'messages.media.unlink');
        expect(calls).toEqual([{ operation: 'messages.media.unlink', args: { invocationId: expect.stringMatching(/^[0-9a-f-]{36}$/i), messageId: 4, mediaIndex: 1, all } }]);
        expect(onContinued).toHaveBeenCalledTimes(1);
        expect(order).toEqual([['continued', all ? 0 : 2], 'continued-end', 'afterExecution']);
        expect(f.bridge.isActive()).toBe(true);
    });
    test('retires default-review publication without invoking a stale callback or refreshing the old snapshot', async () => {
        const onContinued = jest.fn(), afterExecution = jest.fn();
        const f = fixture({ replies: [{ state: 'done', result: { remaining: 0 }, requiresReview: true }], afterExecution });
        await expect(f.bridge.unlinkMessageMedia(0, 0, true, onContinued)).resolves.toEqual({ remaining: 0 });
        expect(onContinued).not.toHaveBeenCalled(); expect(afterExecution).not.toHaveBeenCalled();
        await expect(f.bridge.unlinkMessageMedia(0, 0, true, onContinued)).rejects.toThrow('disposed');
        expect(callsOf(f, 'messages.media.unlink')).toHaveLength(1);
    });
    test.each([null, {}, { remaining: -1 }, { remaining: 0.5 }, { remaining: '0' }])('does not continue or replay malformed receipt %j', async result => {
        const onContinued = jest.fn(), f = fixture({ replies: [{ state: 'done', result }] });
        await expect(f.bridge.unlinkMessageMedia(0, 0, false, onContinued)).rejects.toThrow('verified result');
        expect(onContinued).not.toHaveBeenCalled();
        await expect(f.bridge.unlinkMessageMedia(0, 0, false, onContinued)).rejects.toThrow('disposed');
        expect(callsOf(f, 'messages.media.unlink')).toHaveLength(1);
    });
    test.each([[-1, 0, false], [0.5, 0, true], ['0', 0, false], [0, -1, false], [0, 0.5, false], [0, '0', true], [0, 0, undefined], [0, 0, 'true']])('rejects invalid indices/mode %j/%j/%j before admission', async (messageId, mediaIndex, all) => {
        const f = fixture();
        await expect(f.bridge.unlinkMessageMedia(messageId, mediaIndex, all)).rejects.toThrow('nonnegative safe integer');
        expect(f.calls).toEqual([]); expect(f.bridge.isActive()).toBe(true);
    });
    test('never redispatches a lost unlink admission or invokes its callback', async () => {
        const onContinued = jest.fn(), f = fixture({ onRequest: operation => { if (operation === 'messages.media.unlink') throw Error('lost unlink response'); } });
        await expect(f.bridge.unlinkMessageMedia(0, 0, false, onContinued)).rejects.toThrow(/uncertain.*lost unlink response/);
        await expect(f.bridge.unlinkMessageMedia(0, 0, false, onContinued)).rejects.toThrow('disposed');
        expect(onContinued).not.toHaveBeenCalled(); expect(callsOf(f, 'messages.media.unlink')).toHaveLength(1);
    });
    test('does not refresh or replay after continuation destroys its owning realm', async () => {
        const afterExecution = jest.fn(), f = fixture({ replies: [{ state: 'done', result: { remaining: 0 } }], afterExecution });
        const onContinued = jest.fn(() => f.bridge.dispose());
        await expect(f.bridge.unlinkMessageMedia(0, 0, true, onContinued)).rejects.toThrow(/disposed/);
        expect(onContinued).toHaveBeenCalledTimes(1); expect(afterExecution).not.toHaveBeenCalled();
        await expect(f.bridge.unlinkMessageMedia(0, 0, true, onContinued)).rejects.toThrow('disposed');
        expect(callsOf(f, 'messages.media.unlink')).toHaveLength(1);
    });
});

describe('source sender transport', () => {
    test.each(['ok', 'wrong index', 'wrong role', 'bad avatar', 'abort'])('live sender change waits for receipt and redraw (%s)', async mode => {
        const controller = new AbortController(), order = [];
        const result = { index: mode === 'wrong index' ? 1 : 0, field: 'role', value: mode === 'wrong role' ? 'assistant' : 'user', revision: 'a'.repeat(64) };
        if (mode === 'bad avatar') result.force_avatar = 'bad';
        const f = fixture({ onRequest(operation) {
            if (operation !== 'messages.sender') return;
            if (mode === 'abort') controller.abort();
            return { state: 'done', result };
        }, afterExecution: () => order.push('refreshed') });
        const pending = f.bridge.editMessageSender(0, 'role', 'user', async change => { await Promise.resolve(); order.push(change.value); }, controller.signal);
        if (mode === 'ok') {
            await expect(pending).resolves.toBe('user'); expect(order).toEqual(['user', 'refreshed']);
        } else {
            await expect(pending).rejects.toThrow(/aborted|verified live receipt|Unexpected sender/); expect(order).toEqual([]);
        }
        expect(callsOf(f, 'messages.sender')).toHaveLength(1);
    });
});

describe('source message visibility transport', () => {
    test('captures a batch before awaiting and retires only after a changed publication', async () => {
        let release;
        const ids = [0, 2], f = fixture({ beforeStart: () => new Promise(resolve => { release = resolve; }), replies: [{ state: 'done', result: '', requiresReview: true }] });
        const pending = f.bridge.setMessageVisibility(ids, true); ids[1] = 3;
        release(); await expect(pending).resolves.toBe('');
        expect(callsOf(f, 'messages.visibility')).toEqual([{ operation: 'messages.visibility', args: { invocationId: expect.any(String), messageIds: [0, 2], hidden: true } }]);
        await expect(f.bridge.setMessageVisibility([0], false)).rejects.toThrow('disposed');
    });
    test.each(['ok', 'wrong row', 'wrong state', 'wrong revision', 'abort'])('live visibility rejects mismatched or cancelled publication (%s)', async mode => {
        const revision = 'b'.repeat(64), saved = jest.fn(), controller = new AbortController();
        const result = { messageIds: mode === 'wrong row' ? [0, 1] : [0, 2], hidden: mode !== 'wrong state', revision: mode === 'wrong revision' ? 'broken' : revision };
        const f = fixture({ onRequest: operation => {
            if (operation !== 'messages.visibility') return;
            if (mode === 'abort') controller.abort();
            return { state: 'done', result };
        } });
        const write = f.bridge.setMessageVisibility([0, 2], true, saved, controller.signal);
        if (mode === 'ok') {
            await expect(write).resolves.toBe(''); expect(saved).toHaveBeenCalledWith(revision);
        } else {
            await expect(write).rejects.toThrow(/aborted|verified live receipt/); expect(saved).not.toHaveBeenCalled();
        }
        expect(callsOf(f, 'messages.visibility')).toHaveLength(1);
    });
    test('keeps exact noops usable but retires an invalid receipt', async () => {
        const f = fixture({ replies: [{ state: 'done', result: '' }, { state: 'done', result: 'changed' }] });
        await expect(f.bridge.setMessageVisibility([], false)).resolves.toBe('');
        await expect(f.bridge.setMessageVisibility([1], false)).rejects.toThrow('verified receipt');
        await expect(f.bridge.setMessageVisibility([1], false)).rejects.toThrow('disposed');
        expect(callsOf(f, 'messages.visibility')).toHaveLength(2);
    });
    test('never replays lost visibility admissions', async () => {
        const f = fixture({ onRequest: operation => { if (operation === 'messages.visibility') throw Error('lost response'); } });
        await expect(f.bridge.setMessageVisibility([0], true)).rejects.toThrow(/uncertain.*lost response/);
        await expect(f.bridge.setMessageVisibility([0], true)).rejects.toThrow('disposed');
        expect(callsOf(f, 'messages.visibility')).toHaveLength(1);
    });
    test.each([[[-1], true], [[1, 1], true], [[2, 1], false], [[0.5], true], [['0'], true], [[0], 1], [new Array(1), true], [Array.from({length: 501}, (_, i) => i), true]])('rejects malformed visibility %p/%p before admission', async (ids, hidden) => {
        const f = fixture(); await expect(f.bridge.setMessageVisibility(ids, hidden)).rejects.toThrow('Message visibility requires'); expect(f.calls).toEqual([]);
    });
    test.each(['pagehide', 'freeze'])('does not publish a retained batch after %s during preparation', async boundary => {
        let release;
        const f = fixture({ beforeStart: () => new Promise(resolve => { release = resolve; }) });
        const pending = f.bridge.setMessageVisibility([0], true); f.listeners.get(boundary)(); release();
        await expect(pending).rejects.toThrow('disposed'); expect(callsOf(f, 'messages.visibility')).toEqual([]);
    });
});

describe('caller-owned source Slash scopes', () => {
    test('exports the source constructor, prototype methods and shallow copies with source parent semantics', () => {
        const f = fixture();
        const { SlashCommandScope: Scope, SlashCommandScopeVariableExistsError, SlashCommandScopeVariableNotFoundError } = f.modules['/scripts/slash-commands/SlashCommandScope.js'];
        const parent = new Scope(), child = new Scope(parent);
        parent.letVariable('shared', '2'); parent.variableNames.push('shared'); parent.setMacro('inherited', 'parent'); parent.pipe = 'upstream';
        child.letVariable('own', { nested: true }); child.variableNames.push('own'); child.setMacro('inherited', 'ignored', false);
        expect(parent).toBeInstanceOf(Scope); expect(f.bridge.createScope()).toBeInstanceOf(Scope);
        expect(Object.getPrototypeOf(child)).toBe(Scope.prototype); expect(child.getVariable).toBe(Scope.prototype.getVariable);
        expect(Object.hasOwn(child, 'getVariable')).toBe(false);
        expect(child.existsVariable('shared')).toBe(true); expect(child.existsVariableInScope('shared')).toBe(false);
        expect(child.allVariableNames).toEqual(['own', 'shared']); expect(child.macroList).toEqual([{ key: 'inherited', value: 'parent' }]);
        child.setVariable('shared', 3); expect(parent.getVariable('shared')).toBe(3);
        expect(child.pipe).toBe('upstream'); expect(child._ownPipe).toBeUndefined();
        child.pipe = ''; expect(child.pipe).toBe(''); child.pipe = null; expect(child.pipe).toBe('upstream');
        const copy = child.getCopy();
        expect(copy).toBeInstanceOf(Scope); expect(copy).not.toBe(child); expect(copy.parent).toBe(parent);
        expect(copy.variables).not.toBe(child.variables); expect(copy.variables.own).toBe(child.variables.own);
        expect(copy.variableNames).not.toBe(child.variableNames); expect(copy.macros).not.toBe(child.macros);
        expect(copy._ownPipe).toBeNull(); expect(copy.pipe).toBe('upstream');
        expect(() => child.letVariable('own', 'again')).toThrow(SlashCommandScopeVariableExistsError);
        expect(() => child.getVariable('missing')).toThrow(SlashCommandScopeVariableNotFoundError);
        expect(() => child.setVariable('missing', 1)).toThrow(SlashCommandScopeVariableNotFoundError);
        expect(() => new Scope({})).toThrow(/parent.*browser realm/);
        expect(() => new Scope(fixture().bridge.createScope())).toThrow(/parent.*browser realm/);
        expect(new Scope(null).parent).toBeUndefined();
    });

    test.each([
        ['object', 'null', null], ['dict', 'null', null], ['dictionary', 'null', null],
        ['object', '5', {}], ['array', 'null', []], ['none', 'kept', undefined],
        [7, 'kept', 'kept'], [{ type: 'number' }, 'kept', 'kept'],
    ])('indexed source scope conversion preserves %p/%p', (type, value, expected) => {
        const f = fixture(), scope = f.bridge.createScope(), target = {};
        scope.letVariable('target', target);
        expect(scope.setVariable('target', value, 'field', type)).toBe(value);
        expect(target.field).toEqual(expected);
        expect(Object.hasOwn(target, 'field')).toBe(true);
        expect(scope.variables.target).toBe(target);
        expect(f.calls).toEqual([]);
    });

    test('indexed source scope conversion retains a real callback closure instead of coercing it', async () => {
        const scopeId = randomUUID(), closureId = randomUUID();
        const state = { scopes: [{ id: scopeId, parent: null, variables: {}, variableNames: [], macros: {}, pipe: '' }],
            closures: [{ id: closureId, scope: scopeId, executeNow: false, argumentList: [], providedArgumentList: [], rawText: '/pass retained', fullText: '{: /pass retained :}' }] };
        let delivered = false;
        const f = fixture({ commands: { convert: { name: 'convert', callback(args) {
            const target = {};
            args._scope.letVariable('target', target);
            for (const type of ['number', 'string', 'object', 'none']) {
                expect(args._scope.setVariable('target', args.action, type, type)).toBe(args.action);
                expect(target[type]).toBe(args.action);
            }
            return 'closure preserved';
        } } }, onRequest(operation) {
            if (operation === 'slash.poll' && !delivered) {
                delivered = true;
                return callback('scope-convert', 'command', { _scope: { __browserSlash: 'scope', id: scopeId }, action: { __browserSlash: 'closure', id: closureId } }, {
                    commandId: callsOf(f, 'slash.start')[0].args.commands[0].commandId, ...state,
                });
            }
            if (operation === 'slash.poll') return { state: 'done', result: 'closure preserved', revision: 1, ...state };
        } });
        await expect(start(f, '/convert')).resolves.toBe('closure preserved');
        expect(callsOf(f, 'slash.ack')[0].args).toMatchObject({ result: 'closure preserved' });
    });

    test('serializes a detached initial graph and applies native replies to the same caller scopes and data objects', async () => {
        let initial;
        const f = fixture({ onRequest(operation, args) {
            if (operation === 'slash.start') initial = args.initialScope;
            if (operation === 'slash.poll') {
                const root = initial.scopes.find(scope => scope.id === initial.root), parent = initial.scopes.find(scope => scope.id === root.parent);
                root.variables.count = 9; root.variables.data.items[0].value = 'native'; root.variableNames.push('native');
                root.macros.answer = 'updated'; parent.variables.inherited = 'changed'; parent.pipe = 'native parent pipe';
                return { state: 'done', result: { __browserSlash: 'scope', id: initial.root }, revision: 1, scopes: initial.scopes, closures: [] };
            }
        } });
        const Scope = f.modules['/scripts/slash-commands/SlashCommandScope.js'].SlashCommandScope;
        const parent = new Scope(), scope = new Scope(parent), data = { items: [{ value: 'browser' }] };
        parent.letVariable('inherited', 'parent'); parent.pipe = 'parent pipe';
        scope.letVariable('count', 2); scope.letVariable('data', data); scope.setMacro('answer', 'initial'); scope.variableNames.push('count');
        const variables = scope.variables, macros = scope.macros, names = scope.variableNames, items = data.items, item = items[0];
        const pending = start(f, '/setvar key=count 9', { scope });
        expect(scope.getVariable('count')).toBe(2); expect(data.items[0].value).toBe('browser');
        await expect(pending).resolves.toBe(scope);
        const [{ args }] = callsOf(f, 'slash.start');
        expect(args.initialScope).toMatchObject({ root: expect.stringMatching(/^browser:/), revision: 0, closures: [] });
        expect(args.initialScope.scopes).toHaveLength(2);
        expect(args.initialScope.scopes.find(item => item.id === args.initialScope.root)).toMatchObject({ variables: { count: 2, data: { items: [{ value: 'browser' }] } }, pipe: { __browserSlash: 'undefined' } });
        expect(scope.parent).toBe(parent); expect(scope.variables).toBe(variables); expect(scope.macros).toBe(macros); expect(scope.variableNames).toBe(names);
        expect(scope.variables.data).toBe(data); expect(data.items).toBe(items); expect(items[0]).toBe(item);
        expect(scope.getVariable('count')).toBe(9); expect(item.value).toBe('native'); expect(parent.getVariable('inherited')).toBe('changed');
        expect(scope.macros.answer).toBe('updated'); expect(names).toEqual(['count', 'native']);
        expect(scope._ownPipe).toBeUndefined(); expect(scope.pipe).toBe('native parent pipe');
    });

    test('imports callback scopes and getCopy as Source instances and reuses completed native scopes with fresh browser handles', async () => {
        const scopeId = randomUUID(), parentId = randomUUID(), closureId = randomUUID();
        const native = { scopes: [
            { id: scopeId, parent: parentId, variables: { counter: 1 }, variableNames: [], macros: {}, pipe: { __browserSlash: 'undefined' } },
            { id: parentId, parent: null, variables: {}, variableNames: [], macros: {}, pipe: 'inherited' },
        ], closures: [{ id: closureId, scope: scopeId, executeNow: false, argumentList: [], providedArgumentList: [], rawText: '/pass', fullText: '{: /pass :}' }] };
        let retained, closure, called = false, initial;
        const f = fixture({ commands: { hold: { name: 'hold', callback(args) { retained = args._scope; closure = args.action; return 'held'; } } }, onRequest(operation, args, calls) {
            if (operation === 'slash.start') initial = args.initialScope;
            if (operation === 'slash.poll' && !called) {
                called = true;
                return callback('retain-scope', 'command', { _scope: { __browserSlash: 'scope', id: scopeId }, action: { __browserSlash: 'closure', id: closureId } }, { commandId: callsOf(f, 'slash.start')[0].args.commands[0].commandId, ...native });
            }
            if (operation === 'slash.poll' && !initial) return { state: 'done', result: 'held', revision: 1, ...native };
            if (operation === 'slash.poll') {
                initial.scopes.find(scope => scope.id === initial.root).variables.counter++;
                return { state: 'done', result: { __browserSlash: 'scope', id: initial.root }, revision: 1, scopes: initial.scopes, closures: [] };
            }
        } });
        await expect(start(f, '/hold')).resolves.toBe('held');
        const Scope = f.modules['/scripts/slash-commands/SlashCommandScope.js'].SlashCommandScope;
        expect(retained).toBeInstanceOf(Scope); expect(retained.parent).toBeInstanceOf(Scope); expect(retained.getCopy()).toBeInstanceOf(Scope);
        expect(closure.getCopy().scope).toBeInstanceOf(Scope);
        const parent = retained.parent;
        await expect(start(f, '/pass second', { scope: retained })).resolves.toBe(retained);
        await expect(start(f, '/pass third', { scope: retained })).resolves.toBe(retained);
        const roots = callsOf(f, 'slash.start').slice(1).map(call => call.args.initialScope);
        expect(roots[0].root).toMatch(/^browser:/); expect(roots[0].scopes.every(scope => scope.id.startsWith('browser:'))).toBe(true);
        expect(roots[1].root).not.toBe(roots[0].root); expect(retained.parent).toBe(parent); expect(retained.getVariable('counter')).toBe(3);
        await expect(closure.execute()).rejects.toThrow(/cannot move scopes between root invocations/);
        expect(callsOf(f, 'slash.call')).toHaveLength(0);
    });

    test('rejects active sharing through a root, ancestor or data object without leaking admission capacity or listeners', async () => {
        const waiting = Promise.withResolvers();
        const f = fixture({ beforeStart: () => waiting.promise, onRequest(operation, args, calls) {
            if (operation === 'slash.poll') { const initial = callsOf(f, 'slash.start').at(-1).args.initialScope; return { state: 'done', result: '', ...initial }; }
        } });
        const scope = f.bridge.createScope(), parent = f.bridge.createScope(), shared = { value: 1 };
        scope.parent = parent; scope.letVariable('data', shared);
        const pending = start(f, '/pass first', { scope });
        const other = f.bridge.createScope(); other.letVariable('data', shared);
        const controller = new f.host.SlashCommandAbortController();
        for (const candidate of [scope, f.bridge.createScope(parent), other, ...Array(7).fill(scope)]) {
            await expect(start(f, '/pass blocked', { scope: candidate, abortController: controller })).rejects.toThrow(/another active invocation/);
        }
        expect(f.calls).toEqual([]); expect(Object.values(controller.listeners).flat()).toEqual([]);
        waiting.resolve(); await expect(pending).resolves.toBe('');
        await expect(start(f, '/pass reused', { scope, abortController: controller })).resolves.toBe('');
        expect(callsOf(f, 'slash.start')).toHaveLength(2); expect(Object.values(controller.listeners).flat()).toEqual([]);
    });

    test.each(['parent-cycle', 'data-cycle', 'depth', 'function', 'object', 'accessor', 'scope-accessor', 'sparse'])('rejects %s before preparation or native dispatch', async kind => {
        const beforeStart = jest.fn(), f = fixture({ beforeStart }), scope = f.bridge.createScope();
        if (kind === 'parent-cycle') scope.parent = f.bridge.createScope(scope);
        else if (kind === 'data-cycle') { const data = {}; data.self = data; scope.letVariable('bad', data); }
        else if (kind === 'depth') { for (let current = scope, index = 0; index < 100; index++) current = current.parent = f.bridge.createScope(); }
        else if (kind === 'function') scope.letVariable('bad', () => {});
        else if (kind === 'object') scope.letVariable('bad', new Date());
        else if (kind === 'accessor') Object.defineProperty(scope.variables, 'bad', { enumerable: true, get() { throw Error('Getter must not run'); } });
        else if (kind === 'scope-accessor') Object.defineProperty(scope, 'variables', { get() { throw Error('Getter must not run'); } });
        else scope.letVariable('bad', new Array(1));
        await expect(start(f, '/pass rejected', { scope })).rejects.toThrow(/cycle|structural limit|functions|non-portable|plain.*fields|plain data properties|dense/);
        expect(beforeStart).not.toHaveBeenCalled(); expect(f.calls).toEqual([]);
    });

    test('rejects retained native closures and function capabilities before any new start', async () => {
        const scopeId = randomUUID(), closureId = randomUUID();
        const native = { scopes: [{ id: scopeId, parent: null, variables: {}, variableNames: [], macros: {}, pipe: '' }], closures: [{ id: closureId, scope: scopeId, executeNow: false, argumentList: [], providedArgumentList: [], rawText: '/pass', fullText: '{: /pass :}' }] };
        let saved, sent = false;
        const f = fixture({ commands: { hold: { name: 'hold', callback(args) { saved = args; return ''; } } }, onRequest(operation) {
            if (operation === 'slash.poll' && !sent) {
                sent = true;
                return callback('retain-capabilities', 'command', { _scope: { __browserSlash: 'scope', id: scopeId }, action: { __browserSlash: 'closure', id: closureId }, _abortController: { __browserSlash: 'abortController' } }, { commandId: callsOf(f, 'slash.start')[0].args.commands[0].commandId, ...native });
            }
            if (operation === 'slash.poll') return { state: 'done', result: '', revision: 1, ...native };
        } });
        await start(f, '/hold');
        for (const value of [saved.action, saved._executeSubcommand, saved._parseClosure, saved._abortController]) {
            const scope = f.bridge.createScope(); scope.letVariable('nested', { value });
            await expect(start(f, '/pass blocked', { scope })).rejects.toThrow(/closures cannot move|functions or native function capabilities|non-portable source object/);
        }
        saved._scope.letVariable('action', saved.action);
        await expect(start(f, '/pass blocked', { scope: saved._scope })).rejects.toThrow(/closures cannot move/);
        expect(callsOf(f, 'slash.start')).toHaveLength(1); expect(callsOf(f, 'slash.cancel')).toHaveLength(0);
    });

    test.each(['beforeStart', 'admission', 'observation'])('fences caller mutation during %s instead of dispatching or importing stale state', async phase => {
        const entered = Promise.withResolvers(), released = Promise.withResolvers();
        let initial;
        const f = fixture({ beforeStart: phase === 'beforeStart' ? () => { entered.resolve(); return released.promise; } : undefined, onRequest(operation, args) {
            if (operation === 'slash.start') {
                initial = args.initialScope;
                if (phase === 'admission') { entered.resolve(); return released.promise; }
            }
            if (operation === 'slash.poll') { entered.resolve(); return released.promise; }
        } });
        const scope = f.bridge.createScope(); scope.letVariable('value', 'initial');
        const pending = start(f, '/pass pending', { scope }); await entered.promise;
        scope.setVariable('value', 'caller mutation');
        released.resolve(phase === 'observation' ? { state: 'done', result: '', revision: 1, scopes: initial.scopes, closures: [] } : undefined);
        await expect(pending).rejects.toThrow(/scope or closure changed/);
        expect(scope.getVariable('value')).toBe('caller mutation');
        expect(callsOf(f, 'slash.start')).toHaveLength(phase === 'beforeStart' ? 0 : 1);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(phase === 'beforeStart' ? 0 : 1);
    });

    test('keeps scope ownership until afterExecution settles, including failures with graph mutations', async () => {
        const entered = Promise.withResolvers(), released = Promise.withResolvers();
        let initial;
        const f = fixture({ afterExecution: () => { entered.resolve(); return released.promise; }, onRequest(operation, args) {
            if (operation === 'slash.start') initial = args.initialScope;
            if (operation === 'slash.poll') return { state: 'done', result: '', revision: 1, scopes: initial.scopes, closures: [] };
        } });
        const scope = f.bridge.createScope(), pending = start(f, '/pass', { scope }); await entered.promise;
        await expect(start(f, '/pass blocked', { scope })).rejects.toThrow(/another active invocation/);
        released.resolve(); await pending;
        f.host.afterExecution = undefined;
        f.host.request = async (operation, args) => {
            f.calls.push({ operation, args: JSON.parse(JSON.stringify(args)) });
            if (operation === 'slash.start') initial = args.initialScope;
            if (operation === 'slash.poll') { initial.scopes.find(item => item.id === initial.root).variables.failure = 'kept'; return { state: 'error', error: { message: 'Native failure' }, revision: 1, scopes: initial.scopes, closures: [] }; }
        };
        await expect(start(f, '/pass failure', { scope })).rejects.toThrow('Native failure');
        expect(scope.variables.failure).toBe('kept');
        f.host.request = async (operation, args) => operation === 'slash.poll' ? { state: 'done', result: '' } : undefined;
        await expect(start(f, '/pass reusable', { scope })).resolves.toBe('');
    });

    test('keeps the captured baseline across synchronous controller setup and cleans listeners after pre-admission rejection', async () => {
        const f = fixture(), scope = f.bridge.createScope(), controller = new f.host.SlashCommandAbortController();
        scope.letVariable('value', 'captured');
        const add = controller.addEventListener;
        controller.addEventListener = function (name, ...args) { add.call(this, name, ...args); if (name === 'abort') scope.setVariable('value', 'changed during setup'); };
        await expect(start(f, '/pass rejected', { scope, abortController: controller })).rejects.toThrow(/scope or closure changed/);
        expect(scope.getVariable('value')).toBe('changed during setup'); expect(f.calls).toEqual([]);
        expect(Object.values(controller.listeners).flat()).toEqual([]);
    });

    test('does not release caller scopes to another root while cancelled browser callback code is still running', async () => {
        const entered = Promise.withResolvers(), released = Promise.withResolvers();
        let initial, sent = false;
        const f = fixture({ commands: { wait: { name: 'wait', async callback() { entered.resolve(); await released.promise; return ''; } } }, onRequest(operation, args) {
            if (operation === 'slash.start') initial = args.initialScope;
            if (operation === 'slash.poll' && !sent) {
                sent = true;
                return callback('waiting-callback', 'command', { _scope: { __browserSlash: 'scope', id: initial.root } }, { commandId: callsOf(f, 'slash.start')[0].args.commands[0].commandId, ...initial });
            }
            if (operation === 'slash.poll') return { state: 'done', result: '', ...initial };
        } });
        const scope = f.bridge.createScope(), controller = new f.host.SlashCommandAbortController();
        const pending = start(f, '/wait', { scope, abortController: controller }); await entered.promise;
        controller.abort('caller cancelled'); await expect(pending).rejects.toThrow(/aborted/);
        await expect(start(f, '/pass blocked', { scope })).rejects.toThrow(/another active invocation/);
        released.resolve(); await jest.advanceTimersByTimeAsync(0);
        await expect(start(f, '/pass reusable', { scope })).resolves.toBe('');
        expect(callsOf(f, 'slash.start')).toHaveLength(2); expect(callsOf(f, 'slash.ack')).toHaveLength(0);
    });

    test('leaves no-scope admissions free of an initial graph and rejects the private _scope option', async () => {
        const f = fixture({ replies: [{ state: 'done', result: '' }, { state: 'done', result: '' }, { state: 'done', result: '' }] });
        for (const options of [{}, { scope: null }, { scope: undefined }]) await expect(start(f, '/pass', options)).resolves.toBe('');
        expect(callsOf(f, 'slash.start').every(call => !Object.hasOwn(call.args, 'initialScope'))).toBe(true);
        await expect(start(f, '/pass', { _scope: f.bridge.createScope() })).rejects.toThrow(/public scope option/);
        expect(callsOf(f, 'slash.start')).toHaveLength(3);
    });

    test('rejects a malformed public debug controller before hooks or admission, retaining no-op defaults', async () => {
        const beforeStart = jest.fn();
        const f = fixture({ beforeStart, replies: [{ state: 'done', result: '' }] });
        await expect(start(f, '/pass blocked', { debugController: {} })).rejects.toThrow(/source Slash debugger requires/);
        expect(beforeStart).not.toHaveBeenCalled();
        expect(f.calls).toEqual([]);
        await expect(start(f, '', { debugController: {} })).resolves.toBeNull();
        await expect(start(f, '/pass', { debugController: null })).resolves.toBe('');
        expect(callsOf(f, 'slash.start')).toHaveLength(1);
    });

    test('imports the Source debugger, inspects native frames once, and returns boolean continuation with the edited scope', async () => {
        const native = { revision: 0, scopes: [{ id: 'debug-scope', parent: null, variables: { counter: 'before' }, variableNames: [], macros: {}, pipe: { __browserSlash: 'undefined' } }], closures: [{ id: 'debug-closure', scope: 'debug-scope', executeNow: false, argumentList: [], providedArgumentList: [], rawText: '/pass value', fullText: '/pass value', source: 'debugger' }] };
        const view = { stack: [{ __browserSlash: 'closure', id: 'debug-closure' }], cmdStack: [{ id: 'debug-command', name: 'pass', source: 'debugger', start: 1, end: 11 }], stepStack: [true],
            isStepping: true, isSteppingInto: false, isSteppingOut: false, namedArguments: { _scope: { __browserSlash: 'scope', id: 'debug-scope' }, _debugController: { __browserSlash: 'debugController' } }, unnamedArguments: 'value' };
        const stopped = { state: 'callback', kind: 'debugger', callbackId: 'debug-break', debug: view, ...native };
        const command = { name: 'pass', callback() {} };
        const f = fixture({ commands: { pass: command }, replies: [stopped, stopped, { state: 'done', result: 'value' }] });
        const { SlashCommandDebugController } = f.modules['/scripts/slash-commands/SlashCommandDebugController.js'];
        const debug = new SlashCommandDebugController();
        const inspect = jest.fn(async (closure, executor) => {
            expect(executor.command).toBe(command);
            expect(debug.stack[0]).toBe(closure); expect(debug.cmdStack[0]).toBe(executor);
            expect(debug.namedArguments._debugController).toBe(debug);
            expect(debug.namedArguments._scope).toBe(closure.scope);
            closure.scope.setVariable('counter', 'after');
            const pending = debug.awaitContinue(); debug.step(); return pending;
        });
        debug.onBreakPoint = inspect;
        await expect(start(f, '/pass value', { debugController: debug })).resolves.toBe('value');
        expect(inspect).toHaveBeenCalledTimes(1);
        expect(callsOf(f, 'slash.start')[0].args.debugState).toEqual({ isStepping: false, isSteppingInto: false, isSteppingOut: false });
        expect(callsOf(f, 'slash.ack')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')[0].args).toMatchObject({ result: true, debugState: { isStepping: true, isSteppingInto: false, isSteppingOut: false, stepStack: [true] }, scopes: [{ variables: { counter: 'after' } }] });
        expect(debug.stack).toEqual([]); expect(debug.cmdStack).toEqual([]); expect(debug.stepStack).toEqual([]); expect(debug.namedArguments).toBeUndefined();
    });
    test.each([false, true])('restores Source executor/assignment identity with nested counts without replaying child source setters (breakpoint %s)', async isBreakPoint => {
        const reference = id => ({ __browserSlash: 'closure', id });
        // Native snapshot imports retain assignments and their containing arrays.
        const closure = (id, count, source) => ({ id, scope: 'model-scope', executeNow: false, argumentList: [], providedArgumentList: [], rawText: '', fullText: '', commandCount: count, source });
        const native = { revision: 0, scopes: [{ id: 'model-scope', parent: null, variables: {}, variableNames: [], macros: {}, pipe: { __browserSlash: 'undefined' } }],
            closures: [closure('model-root', 5, 'parent-label'), closure('model-child', 2, 'child-label')] };
        const executor = { id: 'model-command', name: 'pass', source: 'parent-label', start: 1, end: 5, isBreakPoint,
            namedArgumentList: [{ name: 'action', value: reference('model-child') }], unnamedArgumentList: [{ value: reference('model-child') }] };
        const view = { stack: [reference('model-root')], cmdStack: [executor], stepStack: [true], isStepping: true, isSteppingInto: false, isSteppingOut: false };
        const replies = [callback('model-first', 'debugger', undefined, { ...native, debug: view }),
            callback('model-second', 'debugger', undefined, { ...native, revision: 1, closures: [native.closures[0], closure('model-child', 2, 'child-edited')], debug: view }),
            { state: 'done', result: 'ok' }];
        const f = fixture({ commands: { pass: { name: 'pass', callback() {} } }, replies });
        const debug = new f.modules['/scripts/slash-commands/SlashCommandDebugController.js'].SlashCommandDebugController();
        let retained, retainedNamed, retainedUnnamed;
        debug.onBreakPoint = jest.fn(async (frame, command) => {
            expect(command).toBeInstanceOf(f.host.SlashCommandExecutor);
            expect(command instanceof f.host.SlashCommandBreakPoint).toBe(isBreakPoint);
            expect(command.namedArgumentList[0]).toBeInstanceOf(f.host.SlashCommandNamedArgumentAssignment);
            expect(command.unnamedArgumentList[0]).toBeInstanceOf(f.host.SlashCommandUnnamedArgumentAssignment);
            const child = command.namedArgumentList[0].value;
            expect(command.unnamedArgumentList[0].value).toBe(child);
            expect(command.commandCount).toBe(5); expect(frame.commandCount).toBe(5);
            expect(child.getCopy().commandCount).toBe(2);
            if (!retained) {
                expect(child.source).toBe('child-label');
                command.source = 'local-label'; expect(child.source).toBe('local-label');
                const progress = jest.fn(); command.onProgress = progress; child.onProgress(1, 2); expect(progress).toHaveBeenCalledWith(1, 2);
                child.source = 'child-edited'; retained = command;
                retainedNamed = command.namedArgumentList; retainedUnnamed = command.unnamedArgumentList[0];
            } else {
                expect(command).toBe(retained); expect(child.source).toBe('child-edited');
                expect(command.namedArgumentList).toBe(retainedNamed);
                expect(command.unnamedArgumentList[0]).toBe(retainedUnnamed);
            }
            return false;
        });
        await expect(start(f, '/pass', { debugController: debug })).resolves.toBe('ok');
        expect(debug.onBreakPoint).toHaveBeenCalledTimes(2);
    });
});
describe('Source closure argument-assignment transport', () => {
    const reference = { __browserSlash: 'closure', id: 'assignment-closure' };
    const state = { revision: 0, scopes: [{ id: 'assignment-scope', parent: null, variables: {}, variableNames: [], macros: {}, pipe: { __browserSlash: 'undefined' } }],
        closures: [{ id: reference.id, scope: 'assignment-scope', executeNow: false, argumentList: [{ name: 'value', value: 'default' }], providedArgumentList: [], rawText: '', fullText: '', commandCount: 1 }] };

    test.each(['source', 'unrelated', 'subclass'])('initial scopes transfer only exact Source assignment data (%s)', async kind => {
        const f = fixture({ replies: [{ state: 'done', result: 'accepted' }] });
        const Assignment = f.host.SlashCommandNamedArgumentAssignment;
        const Constructor = kind === 'source' ? Assignment : kind === 'subclass' ? class extends Assignment {} : class Unrelated {};
        const value = Object.assign(new Constructor(), { name: 'value', value: 'initial' });
        const scope = f.bridge.createScope(); scope.letVariable('assignment', value);
        const running = start(f, '/pass', { scope });
        if (kind === 'source') {
            await expect(running).resolves.toBe('accepted');
            expect(callsOf(f, 'slash.start')[0].args.initialScope.scopes[0].variables.assignment).toMatchObject({ name: 'value', value: 'initial' });
        } else {
            await expect(running).rejects.toThrow('non-portable source object');
            expect(callsOf(f, 'slash.start')).toHaveLength(0);
        }
    });

    test('restores named assignments, shares copy argument lists and transports Source instances through native execution', async () => {
        let sent = false;
        const f = fixture({ commands: { bridge: { name: 'bridge', async callback(args) {
            const closure = args.action, Assignment = f.host.SlashCommandNamedArgumentAssignment;
            const originalDefault = closure.argumentList[0], originalProvided = closure.providedArgumentList;
            expect(originalDefault).toBeInstanceOf(Assignment);
            const copy = closure.getCopy();
            expect(copy.argumentList).toBe(closure.argumentList); expect(copy.providedArgumentList).toBe(originalProvided);
            const supplied = Object.assign(new Assignment(), { name: 'value', value: 'overridden' });
            closure.providedArgumentList.push(supplied); originalDefault.value = 'changed-default';
            const result = await closure.execute();
            expect(result.pipe).toBe('overridden');
            expect(closure.argumentList[0]).toBe(originalDefault);
            expect(closure.providedArgumentList).toBe(originalProvided);
            expect(closure.providedArgumentList[0]).toBe(supplied);
            expect(supplied).toBeInstanceOf(Assignment);
            return result;
        } } }, onRequest(operation, args) {
            if (operation === 'slash.call') {
                const closure = args.closures.find(item => item.id === reference.id);
                expect(closure.argumentList[0]).toMatchObject({ name: 'value', value: 'changed-default' });
                expect(closure.providedArgumentList[0]).toMatchObject({ name: 'value', value: 'overridden' });
                return { state: 'done', result: encodedResult({ pipe: 'overridden' }), ...args, revision: args.revision + 1 };
            }
            if (operation === 'slash.poll') {
                if (sent) return { state: 'done', result: 'parent' };
                sent = true;
                return callback('assignments', 'command', { action: reference }, { ...structuredClone(state), commandId: callsOf(f, 'slash.start')[0].args.commands[0].commandId });
            }
        } });
        await expect(start(f, '/bridge')).resolves.toBe('parent');
        expect(callsOf(f, 'slash.ack')).toHaveLength(1);
    });

    test.each(['default', 'provided'].flatMap(kind => ['admission', 'poll'].map(phase => [kind, phase])))('rejects %s assignment mutation during %s without acknowledging or replaying the callback', async (kind, phase) => {
        const entered = Promise.withResolvers(), release = Promise.withResolvers();
        let sent = false, assignment, call;
        const f = fixture({ commands: { bridge: { name: 'bridge', async callback(args) {
            assignment = kind === 'default' ? args.action.argumentList[0] : Object.assign(new f.host.SlashCommandNamedArgumentAssignment(), { name: 'value', value: 'before' });
            if (kind === 'provided') args.action.providedArgumentList.push(assignment);
            return args.action.execute();
        } } }, onRequest(operation, args) {
            if (operation === 'slash.call') {
                call = args;
                if (phase === 'admission') { entered.resolve(); return release.promise; }
                return { state: 'pending' };
            }
            if (operation === 'slash.poll' && args.taskId) { entered.resolve(); return release.promise; }
            if (operation === 'slash.poll' && !sent) {
                sent = true;
                return callback('assignments', 'command', { action: reference }, { ...structuredClone(state), commandId: callsOf(f, 'slash.start')[0].args.commands[0].commandId });
            }
        } });
        const running = start(f, '/bridge'); await entered.promise;
        assignment.value = 'racing-edit';
        release.resolve({ state: 'done', result: encodedResult({ pipe: 'before' }), ...call, revision: call.revision + 1 });
        await expect(running).rejects.toThrow(phase === 'admission' ? 'changed while a nested call was being admitted' : 'changed while a native task was in flight');
        expect(callsOf(f, 'slash.call')).toHaveLength(1); expect(callsOf(f, 'slash.ack')).toHaveLength(0);
    });
});


describe('source Slash break controller graphs', () => {
    const marker = id => ({ __browserSlash: 'breakController', id });
    const closure = (id, breakController) => ({ id, scope: 'break-scope', executeNow: false, argumentList: [], providedArgumentList: [], rawText: '/break', fullText: '{: /break :}', ...(breakController === undefined ? {} : { breakController }) });
    const state = () => ({ revision: 0,
        scopes: [{ id: 'break-scope', parent: null, variables: { controller: marker('shared-break') }, variableNames: [], macros: {}, pipe: { __browserSlash: 'undefined' } }],
        closures: [closure('break-a', 'shared-break'), closure('break-b', 'shared-break')],
        breakControllers: [{ id: 'shared-break', isBreak: false }],
    });

    test('preserves module instances through shared closures, copies, variables, native break results and browser-created bindings', async () => {
        let sent = false, retained, fresh, first, second, copied, parsed, nested = 0;
        const handler = jest.fn(async args => {
            const Controller = f.host.SlashCommandBreakController;
            first = args.first; second = args.second; retained = args.controller;
            expect(retained).toBeInstanceOf(Controller);
            expect(first.breakController).toBe(retained); expect(second.breakController).toBe(retained);
            expect(args._scope.variables.controller).toBe(retained);
            copied = first.getCopy();
            expect(copied.breakController).toBe(retained);
            parsed = args._parseClosure('/break');
            expect(Object.hasOwn(parsed, 'breakController')).toBe(true);
            expect(parsed.breakController).toBeUndefined();
            expect(parsed.getCopy().breakController).toBeUndefined();
            const broken = await copied.execute();
            expect(broken.isBreak).toBe(true); expect(broken.pipe).toBe(retained);
            expect(first.breakController.isBreak).toBe(true); expect(second.breakController.isBreak).toBe(true);
            retained.isBreak = false;
            const reset = await copied.execute();
            expect(reset.isBreak).toBe(false); expect(reset.pipe).toBe(retained);
            fresh = new Controller(); fresh.break();
            parsed.breakController = fresh;
            args._scope.variables.fresh = fresh;
            return { controller: retained, fresh, parsed };
        });
        const f = fixture({ commands: { hold: { name: 'hold', callback: handler } }, onRequest(operation, args, calls) {
            if (operation === 'slash.poll' && !sent) {
                sent = true;
                return callback('break-shared', 'command', { _scope: { __browserSlash: 'scope', id: 'break-scope' }, first: { __browserSlash: 'closure', id: 'break-a' }, second: { __browserSlash: 'closure', id: 'break-b' }, controller: marker('shared-break') }, { commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, ...state() });
            }
            if (operation === 'slash.call') {
                const isBreak = ++nested === 1;
                expect(args.breakControllers).toEqual([{ id: 'shared-break', isBreak: false }]);
                expect(args.closures.find(item => item.id === args.target).breakController).toBe('shared-break');
                return { state: 'done', result: encodedResult({ isBreak, pipe: marker('shared-break') }), revision: args.revision + 1, scopes: args.scopes, closures: args.closures, breakControllers: [{ id: 'shared-break', isBreak }] };
            }
            if (operation === 'slash.poll') {
                const ack = calls.find(call => call.operation === 'slash.ack').args;
                return { state: 'done', result: ack.result, revision: ack.revision + 1, scopes: ack.scopes, closures: ack.closures, breakControllers: ack.breakControllers };
            }
        } });
        const result = await start(f, '/hold');
        expect(handler).toHaveBeenCalledTimes(1);
        expect(result.controller).toBe(retained); expect(result.fresh).toBe(fresh); expect(result.parsed).toBe(parsed);
        expect(retained).toBeInstanceOf(f.host.SlashCommandBreakController); expect(fresh).toBeInstanceOf(f.host.SlashCommandBreakController);
        expect(retained.isBreak).toBe(false); expect(fresh.isBreak).toBe(true);
        expect(first.breakController).toBe(copied.breakController); expect(second.breakController).toBe(retained);
        const ack = callsOf(f, 'slash.ack')[0].args, freshId = ack.result.fresh.id;
        expect(freshId).toMatch(/^browser:/);
        expect(ack.breakControllers).toEqual([{ id: 'shared-break', isBreak: false }, { id: freshId, isBreak: true }]);
        expect(ack.scopes.find(item => item.id === 'break-scope').variables.fresh).toEqual(marker(freshId));
        expect(ack.closures.find(item => item.id === ack.result.parsed.id).breakController).toBe(freshId);
    });

    test('leaves sparse graph bindings and state unchanged, and explicit null unbinds without deleting the shared controller', async () => {
        let phase = 0, retained, retainedClosure;
        const handler = jest.fn(args => {
            if (!retained) { retained = args.action.breakController; retainedClosure = args.action; }
            else expect(args.action).toBe(retainedClosure);
            expect(retained.isBreak).toBe(true);
            expect(args.action.breakController).toBe(phase === 3 ? undefined : retained);
            return retained;
        });
        const f = fixture({ commands: { hold: { name: 'hold', callback: handler } }, onRequest(operation, args, calls) {
            if (operation !== 'slash.poll') return;
            phase++;
            if (phase === 4) return { state: 'done', result: marker('shared-break'), ...graph(3) };
            const native = phase === 1 ? state() : { ...graph(phase - 1), closures: [closure('break-a', phase === 3 ? null : undefined)] };
            if (phase === 1) native.breakControllers[0].isBreak = true;
            return callback(`break-sparse-${phase}`, 'command', { action: { __browserSlash: 'closure', id: 'break-a' } }, { commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, ...native });
        } });
        const result = await start(f, '/hold');
        expect(result).toBe(retained);
        expect(handler).toHaveBeenCalledTimes(3);
        const acks = callsOf(f, 'slash.ack');
        expect(acks.map(call => call.args.breakControllers)).toEqual(Array(3).fill([{ id: 'shared-break', isBreak: true }]));
        expect(acks[1].args.closures.find(item => item.id === 'break-a').breakController).toBe('shared-break');
        expect(acks[2].args.closures.find(item => item.id === 'break-a').breakController).toBeNull();
        expect(acks[2].args.closures.find(item => item.id === 'break-b').breakController).toBe('shared-break');
    });

    test('round-trips caller-created variable and result references, resets native state, and scopes IDs to each root', async () => {
        let initial, nativeState = true;
        const f = fixture({ onRequest(operation, args) {
            if (operation === 'slash.start') initial = args.initialScope;
            if (operation === 'slash.poll') return { state: 'done', result: initial.scopes.find(item => item.id === initial.root).variables.controller,
                ...initial, revision: 1, breakControllers: initial.breakControllers.map(item => ({ ...item, isBreak: nativeState })) };
        } });
        const controller = new f.host.SlashCommandBreakController(), scope = f.bridge.createScope();
        scope.letVariable('controller', controller); scope.letVariable('nested', { controller });
        await expect(start(f, '/break', { scope })).resolves.toBe(controller);
        expect(controller.isBreak).toBe(true);
        const firstId = callsOf(f, 'slash.start')[0].args.initialScope.breakControllers[0].id;
        nativeState = false;
        await expect(start(f, '/pass', { scope })).resolves.toBe(controller);
        expect(controller.isBreak).toBe(false); expect(scope.variables.nested.controller).toBe(controller);
        const second = callsOf(f, 'slash.start')[1].args.initialScope;
        expect(second.breakControllers).toEqual([{ id: expect.stringMatching(/^browser:/), isBreak: true }]);
        expect(second.breakControllers[0].id).not.toBe(firstId);
        expect(controller.constructor).toBe(f.host.SlashCommandBreakController);
    });

    test('rejects sharing a controller between active roots and releases it after settlement', async () => {
        const released = Promise.withResolvers();
        const f = fixture({ beforeStart: () => released.promise, onRequest(operation, args, calls) {
            if (operation === 'slash.poll') return { state: 'done', result: '', ...calls.filter(call => call.operation === 'slash.start').at(-1).args.initialScope };
        } });
        const controller = new f.host.SlashCommandBreakController(), first = f.bridge.createScope(), second = f.bridge.createScope();
        first.letVariable('controller', controller); second.letVariable('controller', controller);
        const pending = start(f, '/pass first', { scope: first });
        await expect(start(f, '/pass blocked', { scope: second })).rejects.toThrow(/another active invocation/);
        expect(f.calls).toEqual([]);
        released.resolve(); await pending;
        await expect(start(f, '/pass reusable', { scope: second })).resolves.toBe('');
        expect(callsOf(f, 'slash.start')).toHaveLength(2);
    });

    test.each(['nonboolean', 'accessor', 'foreign'])('rejects %s browser controller data before hooks or admission', async kind => {
        const beforeStart = jest.fn(), f = fixture({ beforeStart }), scope = f.bridge.createScope();
        const controller = kind === 'foreign' ? new (fixture().host.SlashCommandBreakController)() : new f.host.SlashCommandBreakController();
        if (kind === 'nonboolean') controller.isBreak = 1;
        if (kind === 'accessor') Object.defineProperty(controller, 'isBreak', { get() { throw Error('Getter must not run'); } });
        scope.letVariable('controller', controller);
        await expect(start(f, '/pass invalid', { scope })).rejects.toThrow(/plain boolean data property|non-portable source object/);
        expect(beforeStart).not.toHaveBeenCalled(); expect(f.calls).toEqual([]);
    });

    test.each(['duplicate', 'nonboolean', 'invalid-id', 'null-entry', 'table-type', 'table-undefined', 'oversized', 'dangling-closure', 'invalid-binding', 'dangling-value'])('rejects an invalid %s native controller graph without invoking browser code', async kind => {
        const native = state(), handler = jest.fn();
        if (kind === 'duplicate') native.breakControllers.push({ id: 'shared-break', isBreak: true });
        if (kind === 'nonboolean') native.breakControllers[0].isBreak = 'true';
        if (kind === 'invalid-id') native.breakControllers[0].id = 2;
        if (kind === 'null-entry') native.breakControllers = [null];
        if (kind === 'table-type') native.breakControllers = {};
        if (kind === 'table-undefined') native.breakControllers = undefined;
        if (kind === 'oversized') native.breakControllers = Array.from({ length: 8193 }, (_, index) => ({ id: String(index), isBreak: false }));
        if (kind === 'dangling-closure') native.closures[0].breakController = 'unknown';
        if (kind === 'invalid-binding') native.closures[0].breakController = false;
        if (kind === 'dangling-value') native.scopes[0].variables.controller = marker('unknown');
        const f = fixture({ commands: { hold: { name: 'hold', callback: handler } }, onRequest(operation, args, calls) {
            if (operation === 'slash.poll') return callback('invalid-break', 'command', {}, { commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, ...native });
        } });
        await expect(start(f, '/hold')).rejects.toThrow(/break controller|object limit/);
        expect(handler).not.toHaveBeenCalled(); expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });

    test.each(['beforeStart', 'admission', 'observation'])('fences controller mutation during %s before importing stale state', async phase => {
        const entered = Promise.withResolvers(), released = Promise.withResolvers();
        let initial;
        const f = fixture({ beforeStart: phase === 'beforeStart' ? () => { entered.resolve(); return released.promise; } : undefined, onRequest(operation, args) {
            if (operation === 'slash.start') { initial = args.initialScope; if (phase === 'admission') { entered.resolve(); return released.promise; } }
            if (operation === 'slash.poll') { entered.resolve(); return released.promise; }
        } });
        const controller = new f.host.SlashCommandBreakController(), scope = f.bridge.createScope(); scope.letVariable('controller', controller);
        const pending = start(f, '/pass', { scope }); await entered.promise;
        controller.break();
        released.resolve(phase === 'observation' ? { state: 'done', result: '', ...initial, revision: 1 } : undefined);
        await expect(pending).rejects.toThrow(/scope or closure changed/);
        expect(controller.isBreak).toBe(true);
        expect(callsOf(f, 'slash.start')).toHaveLength(phase === 'beforeStart' ? 0 : 1);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(phase === 'beforeStart' ? 0 : 1);
    });

    test('preserves shared controller identity through a nested native callback and its result', async () => {
        let sent = false, childSent = false, controller, first;
        const rootHandler = jest.fn(async args => {
            first = args.action; controller = first.breakController;
            const result = await first.execute();
            expect(result.isBreak).toBe(true); expect(result.pipe).toBe(controller);
            expect(first.breakController).toBe(controller); expect(controller.isBreak).toBe(true);
            return controller;
        });
        const childHandler = jest.fn(args => {
            expect(args.controller).toBe(controller);
            expect(args.action.breakController).toBe(controller);
            expect(args._scope.variables.controller).toBe(controller);
            expect(controller.isBreak).toBe(true);
            return controller;
        });
        const f = fixture({ commands: { root: { name: 'root', callback: rootHandler }, child: { name: 'child', callback: childHandler } }, onRequest(operation, args, calls) {
            const commands = calls.find(call => call.operation === 'slash.start')?.args.commands;
            if (operation === 'slash.call') return { state: 'pending' };
            if (operation === 'slash.poll' && args.taskId) {
                if (!childSent) {
                    childSent = true;
                    return callback('break-child', 'command', { controller: marker('shared-break'), action: { __browserSlash: 'closure', id: 'break-b' }, _scope: { __browserSlash: 'scope', id: 'break-scope' } }, { commandId: commands.find(command => command.name === 'child').commandId, taskId: args.taskId, ...graph(), breakControllers: [{ id: 'shared-break', isBreak: true }] });
                }
                return { state: 'done', result: encodedResult({ isBreak: true, pipe: marker('shared-break') }), ...graph(1) };
            }
            if (operation === 'slash.poll' && !sent) {
                sent = true;
                return callback('break-root', 'command', { action: { __browserSlash: 'closure', id: 'break-a' } }, { commandId: commands.find(command => command.name === 'root').commandId, ...state() });
            }
            if (operation === 'slash.poll') return { state: 'done', result: marker('shared-break'), ...graph(2) };
        } });
        const result = await start(f, '/root');
        expect(result).toBe(controller); expect(result).toBeInstanceOf(f.host.SlashCommandBreakController);
        expect(rootHandler).toHaveBeenCalledTimes(1); expect(childHandler).toHaveBeenCalledTimes(1);
        expect(callsOf(f, 'slash.ack').map(call => call.args.result)).toEqual([marker('shared-break'), marker('shared-break')]);
    });

    test('enforces the cumulative controller bound across sparse native graph updates', async () => {
        let sent = false;
        const f = fixture({ onRequest(operation) {
            if (operation !== 'slash.poll') return;
            if (!sent) {
                sent = true;
                return callback('break-table-bound', 'event', [], { event: 'controllers', ...graph(), breakControllers: Array.from({ length: 8192 }, (_, index) => ({ id: `controller-${index}`, isBreak: false })) });
            }
            return { state: 'done', result: '', ...graph(1), breakControllers: [{ id: 'one-too-many', isBreak: false }] };
        } });
        await expect(start(f, '/pass')).rejects.toThrow(/object limit/);
        expect(callsOf(f, 'slash.ack')).toHaveLength(1); expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });

    test.each(['nested call', 'acknowledgement'])('fences shared controller mutation during native %s', async phase => {
        const entered = Promise.withResolvers(), released = Promise.withResolvers();
        let sent = false, controller, requestGraph;
        const f = fixture({ commands: { hold: { name: 'hold', async callback(args) { controller = args.action.breakController; if (phase === 'nested call') await args.action.execute(); return controller; } } }, onRequest(operation, args, calls) {
            if (operation === 'slash.poll' && !sent) {
                sent = true;
                const native = state();
                if (phase === 'nested call') native.breakControllers[0].isBreak = true;
                return callback('break-flight', 'command', { action: { __browserSlash: 'closure', id: 'break-a' } }, { commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, ...native });
            }
            if (operation === (phase === 'nested call' ? 'slash.call' : 'slash.ack')) { requestGraph = args; entered.resolve(); return released.promise; }
        } });
        const pending = start(f, '/hold'); await entered.promise;
        controller.isBreak = phase !== 'nested call';
        released.resolve(phase === 'nested call' ? { state: 'done', result: encodedResult(), ...requestGraph, revision: 1 } : { acknowledged: true, revision: 1 });
        await expect(pending).rejects.toThrow(/scope or closure changed/);
        expect(controller.isBreak).toBe(phase !== 'nested call'); expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });
});

describe('source browser Slash bootstrap', () => {
    test('returns the imported Source result constructor with all own undefined fields intact', async () => {
        const f = fixture({ replies: [{ state: 'done', result: encodedResult({ pipe: 'success', isBreak: true }), ...graph() }] });
        const { SlashCommandClosureResult: Result } = f.modules['/scripts/slash-commands/SlashCommandClosureResult.js'];
        const result = await start(f, '/breakpoint');
        expect(result).toBeInstanceOf(Result);
        expect(Object.getPrototypeOf(result)).toBe(Result.prototype);
        expect(result.constructor).toBe(Result);
        expect(result).toStrictEqual(Object.assign(new Result(), { pipe: 'success', isBreak: true }));
        expect(Object.keys(result)).toEqual(Object.keys(new Result()));
        expect(Object.hasOwn(result, 'abortReason')).toBe(true);
        expect(Object.hasOwn(result, 'errorMessage')).toBe(true);
    });

    test('rejects a missing Source result binding before nonempty Slash admission without inventing a fallback', async () => {
        const f = fixture();
        delete f.host.SlashCommandClosureResult;
        await expect(start(f, '/pass text')).rejects.toThrow('SlashCommandClosureResult constructor is unavailable');
        expect(f.calls).toEqual([]);
        await expect(start(f, '', Symbol('invalid options'))).resolves.toBeNull();
    });

    test.each(['admission', 'poll'])('restores nested closure and subcommand results at %s but not substituteParams data', async phase => {
        const scopeId = randomUUID(), closureId = randomUUID(), nested = [];
        const state = revision => ({ revision, scopes: [{ id: scopeId, parent: null, variables: {}, variableNames: [], macros: {}, pipe: { __browserSlash: 'undefined' } }],
            closures: [{ id: closureId, scope: scopeId, executeNow: false, argumentList: [], providedArgumentList: [], rawText: '/pass nested', fullText: '{: /pass nested :}' }] });
        let sent = false, memberResult;
        const f = fixture({ commands: { nested: { name: 'nested', async callback(args) {
            nested.push(await args.action.execute());
            nested.push(await args._executeSubcommand('/pass nested'));
            nested.push(await args.capability('/pass nested'));
            const substituted = await args.action.substituteParams('literal');
            expect(substituted).toEqual({ pipe: 'plain data' });
            expect(Object.getPrototypeOf(substituted)).toBe(Object.prototype);
            return nested[0];
        } } }, onRequest(operation, args, calls) {
            if (operation === 'slash.call') {
                memberResult = { state: 'done', result: args.method === 'closure.substituteParams' ? { pipe: 'plain data' } : encodedResult({ pipe: 'nested' }), ...state(args.revision + 1) };
                return phase === 'admission' ? memberResult : { state: 'pending' };
            }
            if (operation !== 'slash.poll') return;
            if (args.taskId) return memberResult;
            if (!sent) {
                sent = true;
                return callback('nested-results', 'command', { action: { __browserSlash: 'closure', id: closureId },
                    capability: { __browserSlash: 'function', method: 'executeSubcommand', context: 'nested-results' } },
                { commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, value: '', ...state(0) });
            }
            const ack = calls.find(call => call.operation === 'slash.ack').args;
            return { state: 'done', result: ack.result, ...state(ack.revision + 1) };
        } });
        const result = await start(f, '/nested');
        const { SlashCommandClosureResult: Result } = f.modules['/scripts/slash-commands/SlashCommandClosureResult.js'];
        for (const value of [...nested, result]) {
            expect(value).toBeInstanceOf(Result);
            expect(value).toStrictEqual(Object.assign(new Result(), { pipe: 'nested' }));
        }
        expect(callsOf(f, 'slash.ack')[0].args.result).toEqual(encodedResult({ pipe: 'nested' }));
    });

    test('keeps preset-save receipt objects outside the Source Slash result prototype', async () => {
        const capabilityId = randomUUID(), saved = [];
        const f = fixture({ onEmit: async (_event, savePreset) => { await savePreset('Named', {}); },
            replies: [callback('preset-result', 'event', [{ __browserSlash: 'function', method: 'preset.save', id: capabilityId, context: 'preset-result' }], { event: 'preset-before' }),
                { state: 'done', result: encodedResult({ pipe: 'outer' }), ...graph(2) }],
            onRequest(operation) {
                if (operation === 'slash.call') return { state: 'done', result: { name: 'Named', pipe: 'plain preset data' }, ...graph(1) };
            } });
        f.host.afterPresetSave = value => { saved.push(value); };
        await start(f, '/preset');
        expect(saved).toEqual([{ name: 'Named', pipe: 'plain preset data' }]);
        expect(Object.getPrototypeOf(saved[0])).toBe(Object.prototype);
    });

    test('dispatches a real command callback once and returns its pipe result', async () => {
        const scopeId = randomUUID();
        const nativeGraph = (revision, counter) => ({ revision, scopes: [{ id: scopeId, parent: null, variables: { counter }, variableNames: ['counter'], macros: {}, pipe: { __browserSlash: 'undefined' } }], closures: [] });
        const callbackFn = jest.fn(async (args, value) => {
            args._scope.setVariable('counter', args._scope.getVariable('counter') + 1);
            return runInNewContext('({ isError: false, pipe })', { pipe: `${args.text}:${value}:${args._scope.getVariable('counter')}` });
        });
        let callbackSent = false;
        const f = fixture({ commands: { demo: { name: 'demo', callback: callbackFn, namedArgumentList: [{ name: 'text', acceptsMultiple: true }] } }, onRequest: (operation, _args, calls) => {
            if (operation === 'slash.poll' && !callbackSent) {
                callbackSent = true;
                const commandId = calls.find(call => call.operation === 'slash.start').args.commands[0].commandId;
                return callback('cb-1', 'command', { text: 'ok', _scope: { __browserSlash: 'scope', id: scopeId } }, { commandId, value: 4, ...nativeGraph(0, '2') });
            }
            if (operation === 'slash.poll') return { state: 'done', result: calls.find(call => call.operation === 'slash.ack').args.result, ...nativeGraph(1, 3) };
            return undefined;
        } });
        const promise = start(f, '/demo ok');
        await expect(promise).resolves.toEqual({ isError: false, pipe: 'ok:4:3' });
        expect(callbackFn).toHaveBeenCalledTimes(1);
        expect(callsOf(f, 'slash.ack')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')[0].args.scopes[0].variables.counter).toBe(3);
    });
    test.each([
        ['omitted', {}, null], ['undefined', { source: undefined }, { __browserSlash: 'undefined' }],
        ['null', { source: null }, null], ['empty', { source: '' }, ''], ['named', { source: 'QuickReply.Main' }, 'QuickReply.Main'],
    ])('captures the %s execution label before awaiting and preserves closure copies in member graphs', async (_name, options, encodedSource) => {
        const scopeId = randomUUID(), closureId = randomUUID(), seen = [];
        let release, sent = false;
        const state = { revision: 0, scopes: [{ id: scopeId, parent: null, variables: {}, variableNames: [], macros: {}, pipe: { __browserSlash: 'undefined' } }], closures: [{ id: closureId, scope: scopeId, executeNow: false, argumentList: [], providedArgumentList: [], rawText: '/pass label', fullText: '{: /pass label :}', source: encodedSource }] };
        const f = fixture({ beforeStart: () => new Promise(resolve => { release = resolve; }), commands: { hold: { name: 'hold', callback: async args => {
            seen.push(args.action.source);
            const copy = args.action.getCopy();
            seen.push(copy.source);
            copy.source = undefined;
            await copy.execute();
            seen.push(args.action.source, copy.source);
            return 'observed';
        } } }, onRequest(operation, args, calls) {
            if (operation === 'slash.poll' && !sent) {
                sent = true;
                return callback('label', 'command', { action: { __browserSlash: 'closure', id: closureId } }, { commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, value: '', ...state });
            }
            if (operation === 'slash.call') return { state: 'done', result: { pipe: 'label' }, revision: args.revision + 1, scopes: args.scopes, closures: args.closures };
            if (operation === 'slash.poll') {
                const ack = calls.find(call => call.operation === 'slash.ack').args;
                return { state: 'done', result: { pipe: ack.result }, revision: ack.revision + 1, scopes: ack.scopes, closures: ack.closures };
            }
        } });
        const expected = Object.hasOwn(options, 'source') ? options.source : null;
        const pending = start(f, '/hold', options);
        options.source = 'changed while waiting';
        release();
        await expect(pending).resolves.toEqual({ pipe: 'observed' });
        expect(callsOf(f, 'slash.start')[0].args.source).toEqual(encodedSource);
        expect(seen).toEqual([expected, expected, expected, undefined]);
        const member = callsOf(f, 'slash.call')[0].args;
        expect(member.closures.find(closure => closure.id === member.target)).toMatchObject({ copyOf: closureId, source: { __browserSlash: 'undefined' } });
        expect(member.closures.find(closure => closure.id === closureId).source).toEqual(encodedSource);
    });

    test.each([false, 7, {}, 'bad\0label', 'x'.repeat(4097)])('rejects an invalid source label before admission (%#)', async source => {
        const f = fixture();
        await expect(start(f, '/pass forbidden', { source })).rejects.toThrow('Slash source label');
        expect(callsOf(f, 'slash.start')).toHaveLength(0);
    });
    test('retained source closures use fresh member admissions after their root returns and stop at realm disposal', async () => {
        const scopeId = randomUUID(), closureId = randomUUID(), beforeStart = jest.fn(), afterExecution = jest.fn();
        const state = revision => ({ revision, scopes: [{ id: scopeId, parent: null, variables: {}, variableNames: [], macros: {}, pipe: { __browserSlash: 'undefined' } }], closures: [{ id: closureId, scope: scopeId, executeNow: false, argumentList: [], providedArgumentList: [], rawText: '/pass clicked', fullText: '{: /pass clicked :}' }] });
        let closure, sent = false;
        const command = { name: 'hold', callback(args) { closure = args.action; return 'shown'; } };
        const f = fixture({ commands: { hold: command }, beforeStart, afterExecution, onRequest(operation, args, calls) {
            if (operation === 'slash.poll' && !sent) {
                sent = true;
                return callback('held', 'command', { action: { __browserSlash: 'closure', id: closureId } }, { commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, value: '', ...state(0) });
            }
            if (operation === 'slash.poll') return { state: 'done', result: { pipe: 'shown' }, ...state(1) };
            if (operation === 'slash.call') return { state: 'done', result: { pipe: 'clicked' }, ...state(args.revision + 1) };
            return undefined;
        } });
        const { SlashCommandClosureResult: Result } = f.modules['/scripts/slash-commands/SlashCommandClosureResult.js'];
        const root = await start(f, '/hold');
        expect(root).toBeInstanceOf(Result); expect(root.pipe).toBe('shown');
        for (let index = 0; index < 2; index++) {
            const result = await closure.execute();
            expect(result).toBeInstanceOf(Result); expect(result.pipe).toBe('clicked');
        }
        expect(callsOf(f, 'slash.start')).toHaveLength(1);
        expect(callsOf(f, 'slash.call')).toHaveLength(2);
        expect(callsOf(f, 'slash.call')[0].args.callId).not.toBe(callsOf(f, 'slash.call')[1].args.callId);
        expect(beforeStart).toHaveBeenCalledTimes(3); expect(afterExecution).toHaveBeenCalledTimes(3);
        f.bridge.dispose();
        await expect(closure.execute()).rejects.toThrow('disposed');
        expect(callsOf(f, 'slash.call')).toHaveLength(2);
    });

    test.each([false, true])('drains an unawaited click closure before its parent callback ACK (handled failure=%s)', async fails => {
        const scopeId = randomUUID(), closureId = randomUUID();
        const state = (revision, counter) => ({ revision, scopes: [{ id: scopeId, parent: null, variables: { counter }, variableNames: ['counter'], macros: {}, pipe: { __browserSlash: 'undefined' } }], closures: [{ id: closureId, scope: scopeId, executeNow: false, argumentList: [], providedArgumentList: [], rawText: '/pass clicked', fullText: '{: /pass clicked :}' }] });
        const observed = Promise.withResolvers(), released = Promise.withResolvers();
        const failures = [];
        let sent = false;
        const f = fixture({ commands: { toast: { name: 'toast', callback(args) {
            void args.action.execute().catch(error => failures.push(error.message));
            return 'dismissed';
        } } }, onRequest(operation, args, calls) {
            if (operation === 'slash.call') return { state: 'pending' };
            if (operation === 'slash.poll' && args.taskId) { observed.resolve(); return released.promise; }
            if (operation === 'slash.poll' && !sent) {
                sent = true;
                return callback('toast', 'command', { action: { __browserSlash: 'closure', id: closureId } }, { commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, value: '', ...state(0, 1) });
            }
            if (operation === 'slash.poll') return { state: 'done', result: { pipe: 'dismissed' }, ...state(2, 2) };
            return undefined;
        } });
        const result = start(f, '/toast');
        await observed.promise;
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        released.resolve({ ...(fails ? { state: 'error', error: { message: 'click failed' } } : { state: 'done', result: { pipe: 'clicked' } }), ...state(1, 2) });
        await expect(result).resolves.toEqual({ pipe: 'dismissed' });
        const acknowledgements = callsOf(f, 'slash.ack');
        expect(acknowledgements).toHaveLength(1);
        expect(acknowledgements[0].args).toMatchObject({ callbackId: 'toast', result: 'dismissed', revision: 1, scopes: [{ variables: { counter: 2 } }] });
        expect(failures).toEqual(fails ? ['click failed'] : []);
    });

    test('preserves aliases and parser metadata in the invocation snapshot', async () => {
        const command = { name: 'multi', callback: jest.fn(() => ({ isError: false, pipe: 'ok' })), namedArgumentList: [{ name: 'value', acceptsMultiple: true }] };
        const f = fixture({ commands: { multi: command, alias: command }, replies: [{ state: 'done', result: { isError: false, pipe: 'ok' }, ...graph(0) }] });
        await expect(start(f, '/multi')).resolves.toEqual({ isError: false, pipe: 'ok' });
        const descriptor = callsOf(f, 'slash.start')[0].args.commands[0];
        expect(descriptor.names).toEqual(['multi', 'alias']);
        expect(descriptor.namedArgumentList).toEqual([{ name: 'value', acceptsMultiple: true, isRequired: false }]);
    });

    test('accepts a terminal receipt with a revision but no graph', async () => {
        const f = fixture({ replies: [{ state: 'done', result: 'retained receipt', revision: 1 }] });
        await expect(start(f, '/pass retained receipt')).resolves.toBe('retained receipt');
    });

    test.each([undefined, { type: 'parser', line: 0, column: 2, hint: '/broken' }, { type: 'execution', line: 2, column: 0, hint: '/fail' }])('rejects terminal failures without UI, diagnostic callbacks, ACKs or replay (%#)', async diagnostic => {
        const executionError = jest.fn(), executionDiagnostic = jest.fn();
        const f = fixture({ executionError, executionDiagnostic, replies: [{ state: 'error', error: { message: 'Literal <failure>', ...(diagnostic ? { diagnostic } : {}) } }] });
        const error = await start(f, '/fail').catch(error => error);
        expect(error).toBeInstanceOf(Error);
        expect(error.message).toBe('Literal <failure>');
        expect(error).not.toHaveProperty('diagnostic');
        expect(executionError).not.toHaveBeenCalled(); expect(executionDiagnostic).not.toHaveBeenCalled();
        expect(f.window.console.info).not.toHaveBeenCalled();
        expect(callsOf(f, 'slash.ack')).toEqual([]); expect(callsOf(f, 'slash.poll')).toHaveLength(1);
        expect(callsOf(f, 'slash.start')).toHaveLength(1); expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });

    test.each([
        ['undefined', undefined], ['null', null], ['array', []], ['missing type', {}], ['unknown type', { type: 'warning' }],
        ['extra key', { type: 'parser', raw: 'untrusted' }], ['inherited type', Object.create({ type: 'parser' })],
        ['symbol key', { type: 'parser', [Symbol('raw')]: true }],
        ['nonenumerable key', Object.defineProperty({ type: 'parser' }, 'raw', { value: true })],
        ['accessor', Object.defineProperty({}, 'type', { enumerable: true, get() { throw Error('Getter must not execute'); } })],
        ['line only', { type: 'parser', line: 0 }], ['column only', { type: 'execution', column: 0 }],
        ['negative line', { type: 'parser', line: -1, column: 0 }], ['negative column', { type: 'execution', line: 0, column: -1 }],
        ['infinite line', { type: 'parser', line: Infinity, column: 0 }], ['NaN column', { type: 'execution', line: 0, column: NaN }],
        ['string position', { type: 'parser', line: '0', column: 0 }], ['undefined position', { type: 'parser', line: undefined, column: undefined }],
        ['non-text hint', { type: 'execution', hint: 1 }], ['undefined hint', { type: 'parser', hint: undefined }],
        ['NUL hint', { type: 'parser', hint: 'bad\0hint' }], ['oversized hint', { type: 'execution', hint: 'a'.repeat(65537) }],
        ['UTF-8 hint', { type: 'parser', hint: '雪'.repeat(21846) }], ['combined text', { type: 'parser', hint: 'a'.repeat(65536) }],
    ])('rejects terminal diagnostic %s before UI without ACK or replay', async (_name, diagnostic) => {
        const executionError = jest.fn(), executionDiagnostic = jest.fn();
        const f = fixture({ executionError, executionDiagnostic, replies: [{ state: 'error', error: { message: 'error', diagnostic } }, { state: 'done', result: 'must not succeed' }] });
        await expect(start(f, '/fail')).rejects.toThrow(/diagnostic/);
        expect(executionError).not.toHaveBeenCalled(); expect(executionDiagnostic).not.toHaveBeenCalled();
        expect(callsOf(f, 'slash.ack')).toEqual([]); expect(callsOf(f, 'slash.poll')).toHaveLength(1);
        expect(callsOf(f, 'slash.start')).toHaveLength(1); expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });

    test.each([undefined, null, 3, 'bad\0message', 'a'.repeat(65537), '😀'.repeat(16385)])('rejects invalid terminal diagnostic message %# without UI', async message => {
        const executionError = jest.fn(), executionDiagnostic = jest.fn();
        const f = fixture({ executionError, executionDiagnostic, replies: [{ state: 'error', error: { message, diagnostic: { type: 'execution' } } }] });
        await expect(start(f, '/fail')).rejects.toThrow(/diagnostic/);
        expect(executionError).not.toHaveBeenCalled(); expect(executionDiagnostic).not.toHaveBeenCalled();
        expect(callsOf(f, 'slash.ack')).toEqual([]);
    });

    test.each(['admission', 'poll'])('validates nested terminal diagnostics at %s without presenting them', async phase => {
        let nestedError;
        const failure = { state: 'error', error: { message: 'nested', diagnostic: { type: 'execution', line: 0 } } };
        const executionError = jest.fn(), executionDiagnostic = jest.fn();
        const f = fixture({ executionError, executionDiagnostic, commands: { nested: { name: 'nested', async callback(args) {
            try { await args._executeSubcommand('/fail'); } catch (error) { nestedError = error; }
            return 'caught';
        } } }, replies: [], onRequest(operation, args, calls) {
            if (operation === 'slash.call') return phase === 'admission' ? failure : { state: 'pending' };
            if (operation !== 'slash.poll') return;
            if (args.taskId) return failure;
            if (!calls.some(call => call.operation === 'slash.ack')) return callback('nested-diagnostic', 'command', {}, { commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, value: '' });
            return { state: 'done', result: 'caught', ...graph(1) };
        } });
        await expect(start(f, '/nested')).resolves.toBe('caught');
        expect(nestedError).toBeInstanceOf(Error); expect(nestedError.message).toMatch(/diagnostic/);
        expect(executionError).not.toHaveBeenCalled(); expect(executionDiagnostic).not.toHaveBeenCalled();
        expect(callsOf(f, 'slash.call')).toHaveLength(1);
    });

    test('shows native diagnostic output once even when a callback observation repeats', async () => {
        const diagnostic = callback('diagnostic-1', 'diagnostic', undefined, { message: '[slash echo:info] source console output' });
        const executionDiagnostic = jest.fn();
        const f = fixture({ executionDiagnostic, replies: [diagnostic, diagnostic, { state: 'done', result: 'finished', ...graph(1) }] });
        await expect(start(f, '/echo source console output')).resolves.toBe('finished');
        expect(f.window.console.info).toHaveBeenCalledTimes(1);
        expect(f.window.console.info).toHaveBeenCalledWith('[slash echo:info] source console output');
        expect(callsOf(f, 'slash.ack')).toHaveLength(1);
        expect(executionDiagnostic).not.toHaveBeenCalled();
    });

    test.each([
        { type: 'parser', line: 0, column: 2, hint: '/broken <literal>' },
        { type: 'execution', line: 3, column: 0, hint: '/fail <literal>' },
        { type: 'execution' },
    ])('awaits the $type diagnostic UI before ACK and presents duplicate observations once', async diagnostic => {
        const entered = Promise.withResolvers(), presented = Promise.withResolvers();
        const executionDiagnostic = jest.fn(() => { entered.resolve(); return presented.promise; });
        const observation = callback('structured-once', 'diagnostic', undefined, { message: 'Literal <error>', diagnostic });
        const overrides = diagnostic.type === 'execution' ? { isError: true, errorMessage: 'Literal <error>' } : {};
        const result = resultFields(overrides);
        const f = fixture({ executionDiagnostic, replies: [observation, observation, { state: 'done', result: encodedResult(overrides), ...graph(1) }] });
        const pending = start(f, '/broken');
        await entered.promise;
        expect(callsOf(f, 'slash.ack')).toEqual([]);
        expect(executionDiagnostic).toHaveBeenCalledTimes(1);
        expect(executionDiagnostic).toHaveBeenCalledWith('Literal <error>', diagnostic);
        presented.resolve();
        const completed = await pending;
        expect(completed).toBeInstanceOf(f.modules['/scripts/slash-commands/SlashCommandClosureResult.js'].SlashCommandClosureResult);
        expect(completed).toStrictEqual(Object.assign(new completed.constructor(), result));
        expect(executionDiagnostic).toHaveBeenCalledTimes(1);
        expect(f.window.console.info).not.toHaveBeenCalled();
        expect(callsOf(f, 'slash.ack')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')[0].args).not.toHaveProperty('error');
    });

    test.each([
        ['missing metadata', undefined], ['null metadata', null], ['array metadata', []], ['unknown type', { type: 'warning' }],
        ['missing type', {}], ['extra metadata', { type: 'parser', raw: '<secret>' }],
        ['line without column', { type: 'parser', line: 0 }], ['column without line', { type: 'execution', column: 0 }],
        ['negative line', { type: 'parser', line: -1, column: 0 }], ['negative column', { type: 'execution', line: 0, column: -1 }],
        ['infinite line', { type: 'parser', line: Infinity, column: 0 }], ['NaN column', { type: 'execution', line: 0, column: NaN }],
        ['string position', { type: 'parser', line: '0', column: 0 }], ['undefined position', { type: 'parser', line: undefined, column: undefined }],
        ['non-text hint', { type: 'execution', hint: 1 }], ['undefined hint', { type: 'parser', hint: undefined }],
        ['NUL hint', { type: 'parser', hint: 'bad\0hint' }], ['oversized hint', { type: 'execution', hint: 'a'.repeat(65537) }],
        ['oversized UTF-8 hint', { type: 'parser', hint: '雪'.repeat(21846) }],
        ['combined text budget', { type: 'parser', hint: 'a'.repeat(65536) }],
    ])('error-ACKs and rejects %s without presenting or logging it', async (_name, diagnostic) => {
        const executionDiagnostic = jest.fn();
        const f = fixture({ executionDiagnostic, replies: [callback('malformed', 'diagnostic', undefined, { message: 'error', diagnostic }), { state: 'done', result: 'must not succeed' }] });
        await expect(start(f, '/broken')).rejects.toThrow(/diagnostic/);
        expect(executionDiagnostic).not.toHaveBeenCalled();
        expect(f.window.console.info).not.toHaveBeenCalled();
        const acknowledgements = callsOf(f, 'slash.ack');
        expect(acknowledgements).toHaveLength(1);
        expect(acknowledgements[0].args.error.message).toMatch(/diagnostic/);
        expect(acknowledgements[0].args).not.toHaveProperty('result');
        expect(callsOf(f, 'slash.poll')).toHaveLength(1);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });

    test.each([undefined, null, 3, 'bad\0message', 'a'.repeat(65537), '😀'.repeat(16385)])('rejects invalid structured diagnostic message %# before UI or success ACK', async message => {
        const executionDiagnostic = jest.fn();
        const f = fixture({ executionDiagnostic, replies: [callback('bad-message', 'diagnostic', undefined, { message, diagnostic: { type: 'parser' } })] });
        await expect(start(f, '/broken')).rejects.toThrow(/diagnostic|callback kind/);
        expect(executionDiagnostic).not.toHaveBeenCalled();
        expect(f.window.console.info).not.toHaveBeenCalled();
        expect(callsOf(f, 'slash.ack')[0].args).toHaveProperty('error.message');
        expect(callsOf(f, 'slash.ack')[0].args).not.toHaveProperty('result');
    });

    test('accepts the complete diagnostic UTF-8 budget without truncating either string', async () => {
        const message = '😀'.repeat(8192), diagnostic = { type: 'parser', hint: 'a'.repeat(32768) };
        const executionDiagnostic = jest.fn();
        const f = fixture({ executionDiagnostic, replies: [callback('full-budget', 'diagnostic', undefined, { message, diagnostic }), { state: 'done', result: 'shown', ...graph(1) }] });
        await expect(start(f, '/broken')).resolves.toBe('shown');
        expect(executionDiagnostic).toHaveBeenCalledWith(message, diagnostic);
    });

    test.each(['missing', 'non-function', 'throw', 'reject', 'throw undefined', 'reject undefined'])('error-ACKs a %s diagnostic consumer and cannot return browser success', async failure => {
        const executionDiagnostic = failure === 'missing' ? undefined : failure === 'non-function' ? true : jest.fn(() => {
            if (failure === 'throw') throw Error('toast failed');
            if (failure === 'throw undefined') throw undefined;
            if (failure === 'reject undefined') return Promise.reject(undefined);
            return Promise.reject(Error('toast failed'));
        });
        const f = fixture({ executionDiagnostic, replies: [callback('ui-failed', 'diagnostic', undefined, { message: 'error', diagnostic: { type: 'execution' } }), { state: 'done', result: { isError: false } }] });
        await expect(start(f, '/fail')).rejects.toThrow(/UI consumer|toast failed|undefined/);
        expect(f.window.console.info).not.toHaveBeenCalled();
        expect(callsOf(f, 'slash.ack')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')[0].args).toHaveProperty('error.message');
        expect(callsOf(f, 'slash.ack')[0].args).not.toHaveProperty('result');
        expect(callsOf(f, 'slash.poll')).toHaveLength(1);
        expect(callsOf(f, 'slash.start')).toHaveLength(1);
    });

    test.each(['rejected', 'lost receipt'])('never replays a presented diagnostic after its ACK is %s', async failure => {
        const executionDiagnostic = jest.fn();
        const observation = callback('uncertain-diagnostic', 'diagnostic', undefined, { message: 'error', diagnostic: { type: 'parser', line: 0, column: 0 } });
        const f = fixture({ executionDiagnostic, replies: [observation, observation, { state: 'done', result: { isError: false } }], onRequest: operation => {
            if (operation !== 'slash.ack') return;
            if (failure === 'rejected') throw Error('ACK disconnected');
            return {};
        } });
        await expect(start(f, '/broken')).rejects.toThrow(/ACK disconnected|acknowledgement/);
        expect(executionDiagnostic).toHaveBeenCalledTimes(1);
        expect(callsOf(f, 'slash.ack')).toHaveLength(1);
        expect(callsOf(f, 'slash.poll')).toHaveLength(1);
        expect(callsOf(f, 'slash.start')).toHaveLength(1);
    });

    test('does not success-ACK a structured diagnostic when callback cleanup rejects without a reason', async () => {
        const executionDiagnostic = jest.fn();
        const f = fixture({ executionDiagnostic, afterCallback: () => Promise.reject(undefined), replies: [callback('cleanup-failed', 'diagnostic', undefined, { message: 'error', diagnostic: { type: 'execution' } }), { state: 'done', result: { isError: false } }] });
        await expect(start(f, '/fail')).rejects.toThrow('undefined');
        expect(executionDiagnostic).toHaveBeenCalledTimes(1);
        expect(callsOf(f, 'slash.ack')[0].args).toHaveProperty('error.message', 'undefined');
        expect(callsOf(f, 'slash.ack')[0].args).not.toHaveProperty('result');
        expect(callsOf(f, 'slash.poll')).toHaveLength(1);
    });

    test('does not ACK or replay a diagnostic whose presentation is cancelled', async () => {
        const entered = Promise.withResolvers(), released = Promise.withResolvers();
        const executionDiagnostic = jest.fn(() => { entered.resolve(); return released.promise; });
        const observation = callback('cancelled-ui', 'diagnostic', undefined, { message: 'error', diagnostic: { type: 'parser' } });
        const f = fixture({ executionDiagnostic, replies: [observation, observation, { state: 'done', result: { isError: false } }] });
        const pending = start(f, '/broken');
        await entered.promise;
        f.bridge.dispose();
        await expect(pending).rejects.toThrow('disposed');
        released.resolve();
        expect(executionDiagnostic).toHaveBeenCalledTimes(1);
        expect(callsOf(f, 'slash.ack')).toEqual([]);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
        expect(callsOf(f, 'slash.poll')).toHaveLength(1);
    });

    test('returns event arguments in the ACK and retains the shared event source', async () => {
        let seen;
        const f = fixture({ onEmit: async (event, ...args) => { seen = { event, args }; }, replies: [callback('event-1', 'event', ['event-name', 3], { event: 'event-name' }), { state: 'done', result: 'event-result', ...graph(1) }] });
        await expect(start(f, '/event-emit event-name 3')).resolves.toBe('event-result');
        expect(seen).toEqual({ event: 'event-name', args: ['event-name', 3] });
        expect(callsOf(f, 'slash.ack')[0].args.result).toEqual(['event-name', 3]);
    });

    test('executes only the reviewed preset.save capability and returns its tagged function', async () => {
        const capabilityId = randomUUID();
        let saveResult;
        const f = fixture({ onEmit: async (_event, savePreset) => { saveResult = await savePreset('Named', { temperature: 0.7 }, true); }, replies: [callback('preset-cb', 'event', [{ __browserSlash: 'function', method: 'preset.save', id: capabilityId, context: 'preset-cb' }], { event: 'preset-before' }), { state: 'done', result: 'saved', ...graph(1) }, { state: 'done', result: 'outer', ...graph(2) }], onRequest: operation => operation === 'slash.call' ? { state: 'pending' } : undefined });
        await expect(start(f, '/preset')).resolves.toBe('outer');
        expect(saveResult).toBeUndefined();
        const nested = callsOf(f, 'slash.call')[0].args;
        expect(nested.method).toBe('preset.save');
        expect(nested.target).toBe(capabilityId);
        expect(callsOf(f, 'slash.ack')[0].args.result).toEqual([{ __browserSlash: 'function', method: 'preset.save', id: capabilityId, context: 'preset-cb' }]);
    });

    test('shares the source control table across callbacks, ignores event-property replacement and captures saves before await', async () => {
        const controls = () => ({ temperature: ['#temp_openai', 'temp_openai', false, false], frequency_penalty: ['#freq_pen_openai', 'freq_pen_openai', false, false] });
        const event = id => callback(id, 'event', [{ preset: {}, settings: { temp_openai: 0.12 }, settingsToUpdate: controls(), savePreset: { __browserSlash: 'function', method: 'preset.save', id: randomUUID(), context: id } }], { event: 'oai_preset_changed_before' });
        let table, emissions = 0;
        const f = fixture({ replies: [event('controls-first'), { state: 'done', result: 'first', ...graph(2) }, event('controls-second'), { state: 'done', result: 'second', ...graph(1) }],
            onRequest: (operation, args) => operation === 'slash.call' ? { state: 'done', result: { __browserSlash: 'undefined' }, ...graph(args.revision + 1) } : undefined,
            onEmit: async (_name, value) => {
                if (++emissions === 1) {
                    table = value.settingsToUpdate;
                    delete table.temperature;
                    table.frequency_penalty = ['', 'temp_openai', false, false];
                    const saved = value.savePreset('Snapshot', undefined, false);
                    value.settings.temp_openai = 0.99;
                    table.frequency_penalty[1] = 'top_p_openai';
                    await saved;
                    value.settingsToUpdate = {};
                } else {
                    expect(value.settingsToUpdate).toBe(table);
                    expect(value.settingsToUpdate).not.toHaveProperty('temperature');
                    expect(value.settingsToUpdate.frequency_penalty[1]).toBe('top_p_openai');
                }
            } });
        await expect(start(f, '/preset First')).resolves.toBe('first');
        await expect(start(f, '/preset Second')).resolves.toBe('second');
        const saved = callsOf(f, 'slash.call')[0].args;
        expect(saved.args).toEqual(['Snapshot', { temp_openai: 0.12 }, false]);
        expect(saved.settingsToUpdate.frequency_penalty[1]).toBe('temp_openai');
        expect(callsOf(f, 'slash.ack')[0].args.result[0].settingsToUpdate).toEqual(table);
    });

    test.each(['throw', 'reject', 'throw undefined'])('returns final preset arguments with an ordinary listener fault (%s)', async mode => {
        const id = 'listener-fault';
        const event = { preset: { temperature: 0.3 }, presetName: 'Incoming', settings: {}, settingsToUpdate: {}, savePreset: { __browserSlash: 'function', method: 'preset.save', id: randomUUID(), context: id } };
        const f = fixture({ replies: [callback(id, 'event', [event], { event: 'oai_preset_changed_before' }), { state: 'error', error: { message: 'listener failed', code: 'conflict' }, ...graph(1) }], onEmit: (_name, value) => {
            value.preset.temperature = 0.61;
            value.settings.top_p_openai = 0.42;
            if (mode === 'throw undefined') throw undefined;
            if (mode === 'reject') return Promise.reject(Error('listener failed'));
            throw Error('listener failed');
        } });
        await expect(start(f, '/preset Incoming')).rejects.toThrow('listener failed');
        const wire = callsOf(f, 'slash.ack')[0].args;
        expect(wire.error).toEqual({ message: mode === 'throw undefined' ? 'undefined' : 'listener failed', presetListener: true });
        expect(wire.result[0]).toMatchObject({ preset: { temperature: 0.61 }, settings: { top_p_openai: 0.42 } });
        expect(callsOf(f, 'slash.ack')).toHaveLength(1);
    });
    test('a failed post-listener checkpoint is not a source finally authorization', async () => {
        const id = 'checkpoint-fault';
        const f = fixture({ afterCallback: () => Promise.reject(undefined), onEmit: () => { throw Error('listener failed'); }, replies: [callback(id, 'event', [{ preset: {}, settings: {}, settingsToUpdate: {}, savePreset: { __browserSlash: 'function', method: 'preset.save', id: randomUUID(), context: id } }], { event: 'oai_preset_changed_before' }), { state: 'error', error: { message: 'checkpoint failed', code: 'conflict' }, ...graph(1) }] });
        await expect(start(f, '/preset Incoming')).rejects.toThrow('checkpoint failed');
        const wire = callsOf(f, 'slash.ack')[0].args;
        expect(wire.error).toEqual({ message: 'undefined' });
        expect(wire).not.toHaveProperty('result');
    });

    test('does not replay an uncertain start and cancels a hanging callback on disposal', async () => {
        let release;
        const callbackFn = jest.fn(() => new Promise(resolve => { release = resolve; }));
        let callbackSent = false;
        const f = fixture({ commands: { hang: { name: 'hang', callback: callbackFn } }, onRequest: (operation, _args, calls) => {
            if (operation === 'slash.poll' && !callbackSent) {
                callbackSent = true;
                return callback('hang-cb', 'command', {}, { commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId });
            }
            return undefined;
        } });
        const result = start(f, '/hang');
        await jest.advanceTimersByTimeAsync(0);
        f.bridge.dispose();
        await expect(result).rejects.toThrow('disposed');
        expect(callsOf(f, 'slash.start')).toHaveLength(1);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
        release?.();
    });

    test.each(['delete', 'rename', 'load', 'import-raw'])('%s admits only the resource mutation and ACKs the filtered preset event through the shared nested-call driver', async action => {
        const capabilityId = randomUUID(), name = 'Victim" | /echo injected', newName = 'Target\n/preset delete', content = ' {"temperature":0.7,"opaque":{"future":true}} ';
        const event = {
            preset: { temperature: 0.7 }, presetName: newName, presetNameBefore: name,
            settings: { temperature: 0.7 }, settingsToUpdate: { temperature: '#temp_openai' },
            savePreset: { __browserSlash: 'function', method: 'preset.save', id: capabilityId, context: 'mutation-before' },
        };
        const before = callback('mutation-before', 'event', [event], { event: 'oai_preset_changed_before' });
        const afterExecution = jest.fn(), beforeStart = jest.fn(), beforeCallback = jest.fn(), afterCallback = jest.fn();
        let retainedSave;
        const onEmit = jest.fn(async (eventName, value) => {
            if (eventName !== 'oai_preset_changed_before') return;
            expect(eventName).toBe('oai_preset_changed_before');
            expect(Object.keys(value)).toEqual(['preset', 'presetName', 'presetNameBefore', 'settings', 'settingsToUpdate', 'savePreset']);
            value.preset.temperature = 0.4;
            retainedSave = value.savePreset;
            await expect(value.savePreset(newName, { temperature: 0.4 }, false)).resolves.toBeUndefined();
        });
        const commands = new Proxy({}, { ownKeys() { throw new Error('Mutation must not capture or execute Slash commands.'); } });
        const f = fixture({ commands, onEmit, beforeStart, beforeCallback, afterCallback, afterExecution,
            replies: [before, { state: 'done', result: { __browserSlash: 'undefined' }, ...graph(1) }, before, ...savedPresetCallbacks(newName, 2), { state: 'done', result: true, requiresReview: true, ...graph(4) }],
            onRequest: operation => operation === 'slash.call' ? { state: 'pending' } : undefined,
        });
        await expect(f.bridge.mutatePreset(action, name, action === 'rename' ? newName : action === 'import-raw' ? content : undefined)).resolves.toBe(true);
        const admissions = callsOf(f, 'presets.mutate');
        expect(admissions).toHaveLength(1);
        const invocationId = admissions[0].args.invocationId;
        expect(admissions[0].args).toEqual({ invocationId, action, name, ...(action === 'rename' ? { newName } : action === 'import-raw' ? { content } : {}) });
        expect(callsOf(f, 'slash.start')).toHaveLength(0);
        expect(f.calls.every(call => call.args.invocationId === invocationId)).toBe(true);
        expect(callsOf(f, 'slash.call')[0].args).toMatchObject({ method: 'preset.save', target: capabilityId, args: [newName, { temperature: 0.4 }, false], revision: 0 });
        expect(callsOf(f, 'slash.ack')).toHaveLength(3);
        expect(callsOf(f, 'slash.ack')[0].args).toMatchObject({ callbackId: 'mutation-before', revision: 1, result: [{ ...event, preset: { temperature: 0.4 } }] });
        expect(onEmit.mock.calls.map(([eventName]) => eventName)).toEqual(['oai_preset_changed_before', 'oai_preset_changed_after', 'preset_changed']);
        expect(beforeStart).toHaveBeenCalledTimes(1);
        expect(beforeCallback).toHaveBeenCalledTimes(1);
        expect(afterCallback).toHaveBeenCalledTimes(1);
        expect(afterExecution).not.toHaveBeenCalled();
        expect(() => retainedSave('Other', {})).toThrow('expired');
        await expect(f.bridge.mutatePreset('delete', name)).rejects.toThrow('disposed');
        expect(callsOf(f, 'presets.mutate')).toHaveLength(1);
    });

    test.each(['delete', 'rename', 'load'])('%s preserves native missing-name false without consuming the detached runtime', async action => {
        const f = fixture({ replies: [{ state: 'done', result: false, ...graph() }, { state: 'done', result: false, ...graph() }] });
        for (let attempt = 0; attempt < 2; attempt++) await expect(f.bridge.mutatePreset(action, 'Missing', action === 'rename' ? 'Other' : undefined)).resolves.toBe(false);
        expect(callsOf(f, 'presets.mutate')).toHaveLength(2);
        expect(f.events).toEqual([]);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(0);
    });

    test.each([{ action: 'delete', result: false }, { action: 'delete', result: true }, { action: 'load', result: false }, { action: 'load', result: true }])('returns immediate detached native mutation boolean $result for $action without another observation', async ({ action, result }) => {
        const f = fixture({ onRequest: operation => operation === 'presets.mutate' ? { state: 'done', result, ...(result ? { requiresReview: true } : {}), ...graph() } : undefined });
        await expect(f.bridge.mutatePreset(action, 'Named')).resolves.toBe(result);
        expect(f.calls.map(call => call.operation)).toEqual(['presets.mutate']);
    });

    test.each([null, { status: 'unknown' }, { state: 'unknown' }])('never readmits an unknown mutation admission (%p)', async admission => {
        const f = fixture({ onRequest: operation => operation === 'presets.mutate' ? admission : undefined });
        await expect(f.bridge.mutatePreset('load', 'Named')).rejects.toThrow(/uncertain|not replayed/);
        await expect(f.bridge.mutatePreset('rename', 'Named', 'Other')).rejects.toThrow('disposed');
        expect(f.calls.map(call => call.operation)).toEqual(['presets.mutate', 'slash.cancel']);
    });

    test('never retries a lost mutation admission', async () => {
        const f = fixture({ onRequest: operation => { if (operation === 'presets.mutate') throw new Error('lost response'); } });
        await expect(f.bridge.mutatePreset('load', 'Named')).rejects.toThrow('uncertain');
        expect(f.calls.map(call => call.operation)).toEqual(['presets.mutate', 'slash.cancel']);
    });

    test.each([undefined, 'true', null, {}])('rejects a nonboolean native mutation result (%p)', async result => {
        const f = fixture({ replies: [{ state: 'done', result, ...graph() }] });
        await expect(f.bridge.mutatePreset('load', 'Named')).rejects.toThrow('boolean result');
        await expect(f.bridge.mutatePreset('load', 'Named')).rejects.toThrow('disposed');
        expect(callsOf(f, 'presets.mutate')).toHaveLength(1);
    });

    test.each([
        ['delete', ''], ['delete', 'x'.repeat(513)], ['delete', 'a\0b'], ['delete', null], ['delete', 'Named', 'Other'],
        ['rename', 'Named', 'a\0b'], ['load', 'Named', 'Other'],
    ].map(([action, name, newName]) => ({ action, name, newName })))('rejects invalid mutation arguments before requesting ($action, $name, $newName)', async ({ action, name, newName }) => {
        const f = fixture();
        await expect(f.bridge.mutatePreset(action, name, newName)).rejects.toThrow(/name|action/);
        expect(f.request).not.toHaveBeenCalled();
    });

    test.each([undefined, null, {}, 'é'.repeat(524289), '😀'.repeat(262145)])('rejects invalid raw content before admission (case %#)', async content => {
        const f = fixture();
        await expect(f.bridge.mutatePreset('import-raw', 'Named', content)).rejects.toThrow(/content|UTF-8/);
        expect(f.request).not.toHaveBeenCalled();
    });

    test('raw imports accept the exact UTF-8 limit without translating native content', async () => {
        const content = `{"opaque":"${'😀'.repeat(262140)}"}   `;
        const f = fixture({ replies: [{ state: 'done', result: true, requiresReview: true, ...graph() }] });
        await expect(f.bridge.mutatePreset('import-raw', 'Named', content)).resolves.toBe(true);
        expect(callsOf(f, 'presets.mutate')[0].args.content).toBe(content);
    });

    test.each([null, { state: 'unknown' }, { state: 'error', requiresReview: true, error: { code: 'unknown', message: 'Saved but selection unknown' } }, { state: 'done', result: true, ...graph() }])('raw import refuses unknown or unverified retirement receipts without replay (%p)', async admission => {
        const afterExecution = jest.fn();
        const f = fixture({ afterExecution, onRequest: operation => operation === 'presets.mutate' ? admission : undefined });
        await expect(f.bridge.mutatePreset('import-raw', 'Named', '{}')).rejects.toThrow(/uncertain|unknown|retirement/);
        await expect(f.bridge.mutatePreset('import-raw', 'Named', '{}')).rejects.toThrow('disposed');
        expect(callsOf(f, 'presets.mutate')).toHaveLength(1);
        expect(afterExecution).not.toHaveBeenCalled();
    });

    test.each(['disabled', 'dispose', 'pagehide', 'freeze'])('%s mutation access never sends a request', async lifecycle => {
        const f = fixture({ enabled: lifecycle !== 'disabled' });
        if (lifecycle === 'dispose') f.bridge.dispose();
        else if (lifecycle !== 'disabled') f.listeners.get(lifecycle)();
        await expect(f.bridge.mutatePreset('load', 'Named')).rejects.toThrow(/approval|disposed/);
        await expect(f.bridge.mutatePreset('import-raw', 'Named', '{}')).rejects.toThrow(/approval|disposed/);
        expect(f.request).not.toHaveBeenCalled();
    });

    test('disposal fences a mutation event continuation, its save capability and its ACK', async () => {
        let release;
        const resumed = new Promise(resolve => { release = resolve; });
        let entered;
        const emitted = new Promise(resolve => { entered = resolve; });
        const afterCallback = jest.fn();
        let save;
        const f = fixture({ afterCallback,
            replies: [callback('pending-mutation', 'event', [{ settings: {}, settingsToUpdate: {}, savePreset: { __browserSlash: 'function', method: 'preset.save', id: randomUUID(), context: 'pending-mutation' } }], { event: 'oai_preset_changed_before' })],
            onEmit: async (_event, value) => { save = value.savePreset; entered(); await resumed; },
        });
        const result = f.bridge.mutatePreset('delete', 'Named');
        const rejected = expect(result).rejects.toThrow('disposed');
        await emitted;
        f.bridge.dispose();
        await rejected;
        release();
        await Promise.resolve();
        await Promise.resolve();
        expect(afterCallback).not.toHaveBeenCalled();
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        expect(callsOf(f, 'slash.call')).toHaveLength(0);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
        expect(() => save('Other', {})).toThrow('expired');
    });

    test.each(['wrong message', 'wrong revision', 'wrong topic', 'no grant', 'no retirement'])('system messages never render or continue with %s', async mode => {
        const message = { name: 'SillyTavern System', mes: mode === 'wrong message' ? 'Other' : 'Approved', send_date: 'today', is_user: false, is_system: true,
            force_avatar: 'img/five.png', extra: { type: 'generic', swipeable: false } };
        const result = mode === 'no retirement' ? '' : { message, previousLength: 1, revision: mode === 'wrong revision' ? 'bad' : 'a'.repeat(64) };
        const stage = jest.fn(), afterExecution = jest.fn();
        const f = fixture({ afterExecution, onRequest: operation => operation === 'messages.system' ? { state: 'done', result } : undefined });
        if (mode !== 'no grant') f.host.stageManualMessage = stage;
        await expect(f.bridge.sendSystemMessage('Approved', undefined, mode === 'wrong topic' ? 'help' : undefined)).rejects.toThrow('verified live receipt');
        expect(stage).not.toHaveBeenCalled(); expect(afterExecution).not.toHaveBeenCalled();
        expect(f.bridge.isActive()).toBe(false);
    });
    test('system messages serialize rendering and never replay a saved row after presentation fails', async () => {
        const entered = Promise.withResolvers(), release = Promise.withResolvers();
        const message = { name: 'SillyTavern System', mes: 'Row', send_date: 'today', is_user: false, is_system: true,
            force_avatar: 'img/five.png', extra: { type: 'generic', swipeable: false } };
        const f = fixture({ onRequest: operation => operation === 'messages.system' ? { state: 'done', result: { message, previousLength: 1, revision: 'a'.repeat(64) } } : undefined });
        f.host.stageManualMessage = () => async () => { entered.resolve(); await release.promise; throw Error('render failed'); };
        const first = f.bridge.sendSystemMessage('Row'); await entered.promise;
        await expect(f.bridge.sendSystemMessage('Other')).rejects.toThrow('already being published');
        release.resolve(); await expect(first).rejects.toThrow('render failed');
        await expect(f.bridge.sendSystemMessage('Row')).rejects.toThrow('disposed');
        expect(callsOf(f, 'messages.system')).toHaveLength(1);
    });
    test.each(['<h3>Literal {{setglobalvar::never::yes}}</h3>', ''])('system messages retire before refresh and cannot acknowledge a continuing source pipeline (%p)', async text => {
        const afterCallback = jest.fn(), afterExecution = jest.fn(), beforeStart = jest.fn();
        const command = { name: 'listvar', callback: () => f.bridge.sendSystemMessage(text) };
        const f = fixture({ commands: { listvar: command }, beforeStart, afterCallback, afterExecution,
            onRequest(operation, _args, calls) {
                if (operation === 'messages.system') return { state: 'done', result: '', requiresReview: true, revision: 0 };
                if (operation === 'slash.poll') return callback('list-system', 'command', {}, { commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, value: '' });
                return undefined;
            },
        });
        await expect(start(f, '/listvar return=chat-html | /incglobalvar never')).rejects.toThrow('disposed');
        expect(callsOf(f, 'messages.system')).toEqual([{ operation: 'messages.system', args: { invocationId: expect.any(String), text } }]);
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        expect(afterCallback).not.toHaveBeenCalled(); expect(afterExecution).not.toHaveBeenCalled();
        await expect(f.bridge.sendSystemMessage('late')).rejects.toThrow('disposed');
    });
    test.each(['wrong scope', 'missing revision', 'unsolicited'])('rejects %s Persona lock receipt before changing metadata', async mode => {
        const apply = jest.fn();
        const replies = mode === 'unsolicited' ? [] : [callback('first', 'persona-lock', [], { type: 'chat' })];
        replies.push(callback('second', 'persona-locked', [], { type: mode === 'wrong scope' ? 'default' : 'chat', requested: true, personaRevision: 'f'.repeat(64), ...graph(replies.length) }));
        const f = fixture({ replies: [...replies, { state: 'error', requiresReview: true, error: { code: 'conflict', message: 'Lock failed.', retryable: false } }] });
        f.host.inspectPersonaLock = () => 'f'.repeat(64); f.host.applyPersonaLock = apply;
        await expect(start(f, '/lock on')).rejects.toThrow();
        expect(apply).not.toHaveBeenCalled(); expect(callsOf(f, 'slash.ack').at(-1).args.error.message).toMatch(/Invalid saved Persona lock/);
    });
    test.each(['wrong kind', 'duplicate', 'invalid index', 'missing host'])('rejects mismatched Persona sync %s without redrawing history', async mode => {
        const apply = jest.fn();
        const row = { ids: [mode === 'invalid index' ? 2 : 0], length: 2, name: 'Current', avatar: '/thumbnail?type=persona&file=a.png' };
        const replies = [callback('prepared', 'persona-sync', [], row)];
        if (mode === 'wrong kind' || mode === 'duplicate') replies.push(callback('second', mode === 'duplicate' ? 'persona-sync' : 'deleted', [], { ...row, chatRevision: 'f'.repeat(64), ...graph(1) }));
        const f = fixture({ replies: [...replies, { state: 'error', requiresReview: true, error: { code: 'conflict', message: 'Persona sync failed.', retryable: false } }] });
        if (mode !== 'missing host') f.host.preparePersonaSync = () => apply;
        await expect(start(f, '/sync')).rejects.toThrow();
        expect(apply).not.toHaveBeenCalled(); expect(callsOf(f, 'slash.ack').at(-1).args.error.message).toMatch(/Invalid .*?(persona-sync|deletion)/);
    });
    test.each(['bad order', 'missing approval', 'missing preparation', 'wrong revision'])('rejects live Slash deletion with %s', async mode => {
        const prepare = jest.fn(async () => apply), apply = jest.fn();
        const replies = [callback('prepared', 'deletion', [], { ids: mode === 'bad order' ? [1, 0] : [1], length: 2 })];
        if (mode === 'missing preparation') replies.pop();
        if (mode === 'missing preparation' || mode === 'wrong revision') replies.push(callback('published', 'deleted', [], { chatRevision: mode === 'wrong revision' ? 'bad' : 'f'.repeat(64), ...graph(replies.length) }));
        const f = fixture({ replies: [...replies, { state: 'error', requiresReview: true, error: { code: 'conflict', message: 'Deletion failed.', retryable: false } }] });
        if (mode !== 'missing approval') f.host.prepareSlashDeletion = prepare;
        await expect(start(f, '/cut 1')).rejects.toThrow();
        expect(apply).not.toHaveBeenCalled(); expect(callsOf(f, 'slash.ack').at(-1).args.error.message).toMatch(/Invalid .*deletion/);
    });
    test.each(['missing approval', 'wrong revision', 'wrong branch', 'wrong index'])('rejects a live Slash swipe with %s without rendering it', async mode => {
        const f = fixture({ replies: [callback('bad-branch', 'swipe', [], {
            index: mode === 'wrong index' ? -1 : 0, selected: true, deleted: false, chatRevision: mode === 'wrong revision' ? 'bad' : 'a'.repeat(64),
            message: { mes: 'A', swipes: ['A', 'B'], swipe_id: mode === 'wrong branch' ? 1 : 0 },
        }), { state: 'error', requiresReview: true, error: { code: 'conflict', message: 'Saved swipe presentation failed.', retryable: false } }] });
        const apply = jest.fn();
        if (mode !== 'missing approval') f.host.applySlashSwipe = apply;
        await expect(start(f, '/swipe await=true')).rejects.toThrow();
        expect(apply).not.toHaveBeenCalled();
        expect(callsOf(f, 'slash.ack')[0].args.error.message).toContain('Invalid live Slash swipe receipt');
        expect(callsOf(f, 'slash.start')).toHaveLength(1);
    });
    test.each(['admission', 'observation'])('system messages never replay a lost %s response', async phase => {
        const f = fixture({ onRequest: operation => {
            if (operation === (phase === 'admission' ? 'messages.system' : 'slash.poll')) throw Error('lost response');
        } });
        await expect(f.bridge.sendSystemMessage('literal')).rejects.toThrow(/uncertain|lost response/);
        await expect(f.bridge.sendSystemMessage('literal')).rejects.toThrow('disposed');
        expect(callsOf(f, 'messages.system')).toHaveLength(1);
    });
    test.each([null, {}, 'x'.repeat(262145), 'a\0b'])('system messages reject invalid text before admission (%#)', async text => {
        const f = fixture();
        await expect(f.bridge.sendSystemMessage(text)).rejects.toThrow('bounded text');
        expect(f.request).not.toHaveBeenCalled();
    });

    test('narrator options snapshot before admission and actual saved row returns only with retirement', async () => {
        const waiting = Promise.withResolvers(), beforeStart = () => waiting.promise;
        const saved = { mes: 'Narration', extra: { type: 'narrator', isSmallSys: true }, name: 'Custom' };
        const f = fixture({ beforeStart, onRequest: operation => operation === 'messages.narrator' ? { state: 'done', result: saved, requiresReview: true } : undefined });
        const options = { name: 'Custom', at: '-1', compact: 'true' }, writing = f.bridge.sendNarratorMessage('Literal | {{macro}}', options);
        options.name = 'Too late'; waiting.resolve();
        await expect(writing).resolves.toEqual(saved);
        expect(callsOf(f, 'messages.narrator')).toEqual([{ operation: 'messages.narrator', args: { invocationId: expect.any(String), text: 'Literal | {{macro}}', options: { name: 'Custom', at: '-1', compact: 'true' } } }]);
        expect(f.bridge.isActive()).toBe(false);
    });
    test('captures the exact /ask option before waiting and publishes only a user message', async () => {
        const waiting = Promise.withResolvers(), options = { ask: 'true' };
        const saved = { name: 'Reader', is_user: true, mes: 'Prepared question', extra: {} };
        const f = fixture({ beforeStart: () => waiting.promise, onRequest: operation => operation === 'messages.user' ? { state: 'done', result: saved, requiresReview: true } : undefined });
        const writing = f.bridge.sendManualMessage('user', '  raw question  ', options);
        options.ask = 'false'; options.name = 'Too late'; waiting.resolve();
        await expect(writing).resolves.toEqual(saved);
        expect(f.calls).toEqual([{ operation: 'messages.user', args: { invocationId: expect.any(String), text: '  raw question  ', options: { ask: 'true' } } }]);
        expect(f.bridge.isActive()).toBe(false);
    });
    test.each([
        ['user', { ask: true }], ['user', { ask: undefined }], ['user', { ask: ' true' }], ['user', { ask: 'false' }],
        ['user', { ask: 'true', name: undefined }], ['user', { ask: 'true', at: '0' }], ['user', { ask: 'true', compact: 'true' }],
        ['user', { ask: 'true', avatar: 'Other' }], ['assistant', { ask: 'true' }], ['narrator', { ask: 'true' }], ['comment', { ask: 'true' }],
        ['user', { messageBias: false }], ['user', { messageBias: '', ask: 'true' }], ['user', { messageBias: '', at: '0.5' }],
        ['user', { messageBias: '', compact: 'yes' }], ['assistant', { messageBias: '' }], ['comment', { messageBias: '' }],
    ])('rejects invalid %s ask and direct options before preparation or upload (%#)', async (role, options) => {
        const beforeStart = jest.fn(), f = fixture({ beforeStart });
        f.host.takeManualAttachments = jest.fn();
        const writing = role === 'narrator' ? f.bridge.sendNarratorMessage('No row', options)
            : role === 'comment' ? f.bridge.sendCommentMessage('No row', options) : f.bridge.sendManualMessage(role, 'No row', options);
        await expect(writing).rejects.toThrow(`messages.${role}`);
        expect(beforeStart).not.toHaveBeenCalled(); expect(f.host.takeManualAttachments).not.toHaveBeenCalled(); expect(f.calls).toEqual([]);
    });
    test('stopping a manual upload cancels file work before publishing the message', async () => {
        const f = fixture(), started = Promise.withResolvers(), controller = new AbortController();
        f.host.takeManualAttachments = signal => {
            started.resolve(signal);
            return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('upload stopped')), { once: true }));
        };
        const publication = f.bridge.sendManualMessage('user', 'With file', {}, controller.signal);
        const upload = await started.promise;
        controller.abort();
        await expect(publication).rejects.toThrow(/abort|cancel|stopped/i);
        expect(upload.aborted).toBe(true);
        expect(callsOf(f, 'messages.user')).toEqual([]);
    });
    test.each(['ok', 'no grant', 'wrong revision', 'wrong index', 'wrong source', 'wrong result', 'missing render'])('live manual callback sequence: %s', async mode => {
        const message = { name: 'Guest', mes: 'Message', is_user: false, extra: {}, swipe_id: 0, swipes: ['Message'] };
        const revision = 'a'.repeat(64), order = [];
        const first = callback('saved', 'event', [0, 'command'], { event: 'message_received', manualMessage: { revision, message, previousLength: 0, redraw: false } });
        const second = callback('display', 'event', [mode === 'wrong index' ? 1 : 0, mode === 'wrong source' ? 'normal' : 'command'], { ...graph(1), event: 'character_message_rendered', manualRevision: mode === 'wrong revision' ? 'b'.repeat(64) : revision });
        const f = fixture({ onEmit: event => order.push(event), onRequest: op => op === 'messages.assistant' ? first : undefined,
            replies: [first, ...(mode === 'missing render' ? [] : [second, second]), { state: 'done', result: mode === 'wrong result' ? { ...message, name: 'Other' } : message }] });
        if (mode !== 'no grant') f.host.stageManualMessage = () => { order.push('publish'); return async () => { order.push('render'); }; };
        const send = f.bridge.sendManualMessage('assistant', message.mes, { name: message.name });
        if (mode === 'ok') await expect(send).resolves.toEqual(message);
        else await expect(send).rejects.toThrow(/live manual|verified saved-message/);
        expect(order).toEqual(mode === 'no grant' ? [] : ['publish', 'message_received', ...(['ok', 'wrong result'].includes(mode) ? ['render', 'character_message_rendered'] : [])]);
        expect(f.bridge.isActive()).toBe(mode === 'ok');
    });
    test.each(['comment', 'narrator'])('rejects cross-kind live %s rows before staging or dispatch', async type => {
        const message = { name: 'Voice', mes: 'Wrong role', is_user: false, extra: { type: type === 'comment' ? 'narrator' : 'comment' } };
        const first = callback('saved', 'event', [0], { event: 'message_sent', manualMessage: { revision: 'a'.repeat(64), message, previousLength: 0, redraw: false } });
        const f = fixture({ onRequest: op => op === `messages.${type}` ? first : undefined });
        f.host.stageManualMessage = jest.fn();
        const send = type === 'comment' ? f.bridge.sendCommentMessage : f.bridge.sendNarratorMessage;
        await expect(send(message.mes, {})).rejects.toThrow('Invalid live manual message publication');
        expect(f.host.stageManualMessage).not.toHaveBeenCalled();
        expect(f.events).toEqual([]); expect(callsOf(f, 'slash.ack')).toEqual([]);
    });
    test.each([['user', 'message_received', [0, 'command']], ['assistant', 'message_sent', [0]], ['assistant', 'message_received', [0, 'normal']]])('rejects a mismatched saved %s callback %#', async (role, event, args) => {
        const onEmit = jest.fn(), f = fixture({ onEmit, onRequest: operation => operation === `messages.${role}` ? callback('invalid-message', 'event', args, { event, afterPublication: true }) : undefined });
        await expect(f.bridge.sendManualMessage(role, 'Literal', {})).rejects.toThrow('Invalid saved');
        expect(onEmit).not.toHaveBeenCalled(); expect(callsOf(f, 'slash.ack')).toEqual([]);
    });
    test.each([['user', null], ['assistant', null], ['user', { is_user: false, mes: 'X', name: 'A', extra: {} }], ['assistant', { is_user: false, mes: 'X', name: 'A', extra: {}, swipe_id: 0, swipes: ['wrong'] }]])('rejects unverified %s publication %#', async (role, result) => {
        const f = fixture({ onRequest: operation => operation === `messages.${role}` ? { state: 'done', result, requiresReview: true } : undefined });
        await expect(f.bridge.sendManualMessage(role, 'Literal', {})).rejects.toThrow('verified saved-message');
        expect(f.bridge.isActive()).toBe(false);
    });
    test('comment options snapshot into the native saved-row operation', async () => {
        const waiting = Promise.withResolvers(), beforeStart = () => waiting.promise;
        const saved = { mes: 'Comment', extra: { type: 'comment' }, force_avatar: 'img/quill.png' };
        const f = fixture({ beforeStart, onRequest: operation => operation === 'messages.comment' ? { state: 'done', result: saved, requiresReview: true } : undefined });
        const options = { at: '-1', compact: 'true' }, writing = f.bridge.sendCommentMessage('Literal | {{macro}}', options);
        options.compact = 'false'; waiting.resolve();
        await expect(writing).resolves.toEqual(saved);
        expect(callsOf(f, 'messages.comment')).toEqual([{ operation: 'messages.comment', args: { invocationId: expect.any(String), text: 'Literal | {{macro}}', options: { at: '-1', compact: 'true' } } }]);
        expect(f.bridge.isActive()).toBe(false);
    });
    test('delivers a saved comment insertion callback once after retiring macros', async () => {
        const saved = { mes: 'Saved comment', extra: { type: 'comment' } }, order = [];
        const f = fixture({ retireMacros: () => order.push('retire'),
            onRequest: operation => operation === 'messages.comment' ? callback('saved-comment', 'event', [3], { event: 'message_sent', afterPublication: true }) : undefined,
            replies: [{ state: 'done', result: saved, requiresReview: true, ...graph(1) }],
            onEmit: async (event, index) => { order.push(`${event}:${index}`); },
        });
        await expect(f.bridge.sendCommentMessage('Saved comment', {})).resolves.toEqual(saved);
        expect(order).toEqual(['retire', 'message_sent:3']);
        expect(callsOf(f, 'slash.ack')).toHaveLength(1);
        expect(f.bridge.isActive()).toBe(false);
    });
    test('delivers the saved narrator index once without refreshing the stale plan and retires macros before listeners', async () => {
        const saved = { mes: 'Saved narration', extra: { type: 'narrator' } }, order = [];
        const beforeCallback = jest.fn(() => { throw Error('Stale plan must not refresh'); }), afterCallback = jest.fn(), afterExecution = jest.fn();
        const f = fixture({ beforeCallback, afterCallback, afterExecution, retireMacros: () => order.push('retire'),
            onRequest: operation => operation === 'messages.narrator' ? callback('saved-row', 'event', [2], { event: 'message_sent', afterPublication: true }) : undefined,
            replies: [{ state: 'done', result: saved, requiresReview: true, ...graph(1) }],
            onEmit: async (event, index) => { order.push(`${event}:${index}`); await Promise.resolve(); },
        });
        await expect(f.bridge.sendNarratorMessage('Saved narration', {})).resolves.toEqual(saved);
        expect(order).toEqual(['retire', 'message_sent:2']);
        expect(callsOf(f, 'slash.ack')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')[0].args).not.toHaveProperty('error');
        for (const hook of [beforeCallback, afterCallback, afterExecution]) expect(hook).not.toHaveBeenCalled();
        expect(f.bridge.isActive()).toBe(false);
    });
    test.each(['wrong-operation', 'wrong-event', 'wrong-index', 'false-marker'])('rejects a malformed postpublication callback (%s) without emitting or acknowledging', async mode => {
        const retireMacros = jest.fn(), f = fixture({ retireMacros, replies: [callback('invalid-saved', 'event', [mode === 'wrong-index' ? -1 : 0], { event: mode === 'wrong-event' ? 'user_message_rendered' : 'message_sent', afterPublication: mode !== 'false-marker' })],
            onRequest: operation => operation === 'messages.narrator' ? { state: 'pending' } : undefined });
        const writing = mode === 'wrong-operation' ? start(f, '/pass') : f.bridge.sendNarratorMessage('Saved narration', {});
        await expect(writing).rejects.toThrow('Invalid saved narrator');
        expect(f.events).toEqual([]); expect(retireMacros).not.toHaveBeenCalled(); expect(callsOf(f, 'slash.ack')).toEqual([]);
    });
    test.each([{ result: '' }, { result: { mes: 'bad', extra: {} }, requiresReview: true }, { result: { mes: 'bad', extra: { type: 'narrator' } } }])('rejects unverified narrator receipt %# without replay', async receipt => {
        const f = fixture({ onRequest: operation => operation === 'messages.narrator' ? { state: 'done', ...receipt } : undefined });
        await expect(f.bridge.sendNarratorMessage('Literal', {})).rejects.toThrow('verified saved-message');
        expect(callsOf(f, 'messages.narrator')).toHaveLength(1); expect(f.bridge.isActive()).toBe(false);
    });
    test.each([{ result: { mes: 'bad', extra: { type: 'narrator' } }, requiresReview: true }, { result: { mes: 'bad', extra: { type: 'comment' } } }])('rejects mismatched or unretired comment receipt %#', async receipt => {
        const f = fixture({ onRequest: operation => operation === 'messages.comment' ? { state: 'done', ...receipt } : undefined });
        await expect(f.bridge.sendCommentMessage('Literal', {})).rejects.toThrow('verified saved-message');
        expect(callsOf(f, 'messages.comment')).toHaveLength(1); expect(f.bridge.isActive()).toBe(false);
    });
    test.each(['wrong seed', 'wrong revision', 'no grant'])('refuses a live reroll-pick receipt with %s', async mode => {
        const result = { seed: mode === 'wrong seed' ? 5 : 8, revision: mode === 'wrong revision' ? 'bad' : 'a'.repeat(64) };
        const f = fixture({ onRequest: operation => operation === 'messages.reroll-pick' ? { state: 'done', result } : undefined });
        const apply = jest.fn();
        if (mode !== 'no grant') f.host.applyPickSeed = apply;
        await expect(f.bridge.rerollPick('8tail')).rejects.toThrow('verified live receipt');
        expect(apply).not.toHaveBeenCalled();
        expect(f.bridge.isActive()).toBe(false);
    });
    test('reroll-pick rejects overlapping increments and returns the verified legacy seed as text', async () => {
        const entered = Promise.withResolvers(), release = Promise.withResolvers();
        const f = fixture({ async onRequest(operation) {
            if (operation !== 'messages.reroll-pick') return;
            entered.resolve(); await release.promise;
            return { state: 'done', result: { seed: '121', revision: 'a'.repeat(64) } };
        } });
        f.host.applyPickSeed = jest.fn();
        const first = f.bridge.rerollPick('');
        await entered.promise;
        await expect(f.bridge.rerollPick('')).rejects.toThrow('already pending');
        release.resolve();
        await expect(first).resolves.toBe('121');
        expect(f.host.applyPickSeed.mock.calls).toEqual([['121']]);
        expect(f.events).toEqual([]);
    });
    test('live narrator name changes are ordered and empty input publishes System without a message', async () => {
        const entered = Promise.withResolvers(), release = Promise.withResolvers();
        const f = fixture({ async onRequest(operation, args) {
            if (operation !== 'messages.narrator-name') return;
            entered.resolve(); await release.promise;
            return { state: 'done', result: { name: args.name || 'System', revision: 'a'.repeat(64) } };
        } });
        f.host.applyNarratorName = jest.fn();
        const first = f.bridge.setNarratorName('Voice');
        await entered.promise;
        await expect(f.bridge.setNarratorName('Late')).rejects.toThrow('already pending');
        expect(f.host.applyNarratorName).not.toHaveBeenCalled();
        release.resolve();
        await expect(first).resolves.toBe('');
        await expect(f.bridge.setNarratorName('')).resolves.toBe('');
        expect(f.host.applyNarratorName.mock.calls).toEqual([['Voice'], ['System']]);
        expect(callsOf(f, 'messages.narrator-name')).toHaveLength(2);
        expect(f.events).toEqual([]);
        expect(f.bridge.isActive()).toBe(true);
    });
    test.each(['wrong name', 'wrong revision', 'no grant'])('refuses a live narrator name receipt with %s', async mode => {
        const result = { name: mode === 'wrong name' ? 'Other' : 'Voice', revision: mode === 'wrong revision' ? 'bad' : 'a'.repeat(64) };
        const f = fixture({ onRequest: operation => operation === 'messages.narrator-name' ? { state: 'done', result } : undefined });
        const apply = jest.fn();
        if (mode !== 'no grant') f.host.applyNarratorName = apply;
        await expect(f.bridge.setNarratorName('Voice')).rejects.toThrow('verified live receipt');
        expect(apply).not.toHaveBeenCalled();
        expect(f.bridge.isActive()).toBe(false);
    });
    test.each([{ result: 'System', requiresReview: true }, { result: '' }])('rejects unverified narrator name receipt %# without replay', async receipt => {
        const f = fixture({ onRequest: operation => operation === 'messages.narrator-name' ? { state: 'done', ...receipt } : undefined });
        await expect(f.bridge.setNarratorName('')).rejects.toThrow(/verified (retirement|live) receipt/);
        expect(callsOf(f, 'messages.narrator-name')).toHaveLength(1); expect(f.bridge.isActive()).toBe(false);
    });
    test.each([{ name: [] }, { compact: true }, { at: 'x\0y' }, { unexpected: 'x' }])('rejects invalid narrator option %# before admission', async options => {
        const f = fixture(); await expect(f.bridge.sendNarratorMessage('Literal', options)).rejects.toThrow(/narrator|Narrator/); expect(f.request).not.toHaveBeenCalled();
    });
    test.each(['admission', 'observation', 'cancel'])('fences narrator %s without replay or late receipt continuation', async phase => {
        const controller = new AbortController(), entered = Promise.withResolvers();
        const f = fixture({ onRequest: operation => {
            if (operation === 'messages.narrator') { entered.resolve(); if (phase === 'admission') throw Error('lost response'); return { state: 'pending' }; }
            if (operation === 'slash.poll' && phase === 'observation') throw Error('lost response');
        } });
        const writing = f.bridge.sendNarratorMessage('Literal', {}, controller.signal), rejected = expect(writing).rejects.toThrow(/uncertain|lost response|aborted/);
        await entered.promise; if (phase === 'cancel') controller.abort(); await rejected;
        expect(callsOf(f, 'messages.narrator')).toHaveLength(1); await expect(f.bridge.sendNarratorMessage('Literal', {})).rejects.toThrow('disposed');
    });
    test.each([
        { action: 'set', value: '<script>unapproved()</script>' },
        { action: 'set', at: null, value: '' },
        { action: 'set', at: '0x1', value: 'thought' },
        { action: 'template', name: 'Named\n/template | literal' },
    ])('reasoning $action admits exact literal fields once and retires before source refresh', async input => {
        const afterExecution = jest.fn(), beforeStart = jest.fn();
        const commands = new Proxy({}, { ownKeys() { throw Error('Reasoning must not capture Slash commands'); } });
        const result = input.action === 'set' ? input.value : 'Canonical';
        const f = fixture({ commands, beforeStart, afterExecution,
            onRequest: operation => operation === 'reasoning.mutate' ? { state: 'done', result, requiresReview: true, revision: 0 } : undefined,
        });
        await expect(f.bridge.mutateReasoning(input)).resolves.toBe(result);
        const [{ args }] = callsOf(f, 'reasoning.mutate');
        expect(args).toEqual({ invocationId: expect.any(String), ...input });
        expect(args.invocationId).toMatch(/^[0-9a-f-]{36}$/i);
        expect(f.calls.map(call => call.operation)).toEqual(['reasoning.mutate']);
        expect(beforeStart).toHaveBeenCalledTimes(1); expect(afterExecution).not.toHaveBeenCalled();
        await expect(f.bridge.mutateReasoning(input)).rejects.toThrow('disposed');
        await expect(start(f, '/echo stale')).rejects.toThrow('disposed');
    });

    test.each([{ action: 'set', at: -1, value: 'ignored' }, { action: 'template', name: 'Missing' }, { action: 'template', name: '' }])('reasoning no-op or query stays enabled ($action, $name)', async input => {
        const result = input.name === '' ? 'Active' : '';
        const afterExecution = jest.fn();
        const f = fixture({ afterExecution, replies: [{ state: 'done', result, revision: 0 }, { state: 'done', result, revision: 0 }] });
        for (let attempt = 0; attempt < 2; attempt++) await expect(f.bridge.mutateReasoning(input)).resolves.toBe(result);
        const admissions = callsOf(f, 'reasoning.mutate');
        expect(admissions).toHaveLength(2); expect(admissions[0].args.invocationId).not.toBe(admissions[1].args.invocationId);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(0); expect(afterExecution).toHaveBeenCalledTimes(2);
    });

    test.each(['ok', 'index', 'value', 'revision', 'abort'])('live reasoning verifies the matching receipt before redraw (%s)', async mode => {
        const signal = new AbortController(), saved = jest.fn(), afterExecution = jest.fn();
        const revision = 'a'.repeat(64), result = { index: 0, value: 'Thought', revision };
        if (mode !== 'ok' && mode !== 'abort') result[mode] = mode === 'index' ? 1 : 'wrong';
        const f = fixture({ afterExecution, onRequest: operation => {
            if (operation !== 'reasoning.mutate') return;
            if (mode === 'abort') signal.abort();
            return { state: 'done', result, revision: 0 };
        } });
        const edit = f.bridge.mutateReasoning({ action: 'set', at: 0, value: 'Thought' }, saved, signal.signal);
        if (mode === 'ok') {
            await expect(edit).resolves.toBe('Thought');
            expect(saved).toHaveBeenCalledWith(revision);
            expect(saved.mock.invocationCallOrder[0]).toBeLessThan(afterExecution.mock.invocationCallOrder[0]);
        } else {
            await expect(edit).rejects.toThrow(/aborted|verified live receipt/);
            expect(saved).not.toHaveBeenCalled(); expect(afterExecution).not.toHaveBeenCalled();
        }
        expect(callsOf(f, 'reasoning.mutate')).toHaveLength(1);
    });
    test.each([undefined, null, false, 1, {}, { __browserSlash: 'undefined' }])('reasoning rejects a nonstring terminal result (%p) and fences further writes', async result => {
        const f = fixture({ onRequest: operation => operation === 'reasoning.mutate' ? { state: 'done', result, revision: 0 } : undefined });
        await expect(f.bridge.mutateReasoning({ action: 'set', value: 'thought' })).rejects.toThrow('string result');
        await expect(f.bridge.mutateReasoning({ action: 'template', name: 'Other' })).rejects.toThrow('disposed');
        expect(callsOf(f, 'reasoning.mutate')).toHaveLength(1);
    });

    test.each(['admission', 'observation'])('reasoning never replays a lost %s response', async phase => {
        const f = fixture({ onRequest: operation => {
            if (operation === (phase === 'admission' ? 'reasoning.mutate' : 'slash.poll')) throw Error('lost response');
        } });
        await expect(f.bridge.mutateReasoning({ action: 'set', value: 'thought' })).rejects.toThrow(/uncertain|lost response/);
        await expect(f.bridge.mutateReasoning({ action: 'set', value: 'thought' })).rejects.toThrow('disposed');
        expect(callsOf(f, 'reasoning.mutate')).toHaveLength(1);
        expect(callsOf(f, 'slash.poll')).toHaveLength(phase === 'admission' ? 0 : 1);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });

    test.each([null, { status: 'unknown' }, { state: 'unknown' }, { state: 'error', error: { message: 'Conflict' } }])('reasoning invalid or failed admissions retire the realm (%p)', async admission => {
        const f = fixture({ onRequest: operation => operation === 'reasoning.mutate' ? admission : undefined });
        await expect(f.bridge.mutateReasoning({ action: 'template', name: 'Named' })).rejects.toThrow(/uncertain|Conflict/);
        await expect(f.bridge.mutateReasoning({ action: 'template', name: 'Named' })).rejects.toThrow('disposed');
        expect(callsOf(f, 'reasoning.mutate')).toHaveLength(1);
    });

    test.each([
        null, [], {}, { action: 'other', name: 'Named' }, { action: 'set' }, { action: 'set', value: null },
        { action: 'set', value: 'x'.repeat(262145) }, { action: 'set', value: '', at: 'x'.repeat(262145) },
        { action: 'set', value: '', at: Infinity }, { action: 'set', value: '', at: NaN }, { action: 'set', value: '', at: {} },
        { action: 'set', value: '', invocationId: randomUUID() }, { action: 'set', value: '', collapse: true },
        { action: 'template', name: 1 }, { action: 'template', name: 'x'.repeat(262145) }, { action: 'template', name: '', at: 0 },
    ])('reasoning rejects unbounded or extra caller fields before admission (case %#)', async input => {
        const f = fixture();
        await expect(f.bridge.mutateReasoning(input)).rejects.toThrow(/Reasoning/);
        expect(f.request).not.toHaveBeenCalled();
    });

    test.each(['disabled', 'dispose', 'pagehide', 'freeze'])('%s reasoning access sends no request', async lifecycle => {
        const f = fixture({ enabled: lifecycle !== 'disabled' });
        if (lifecycle === 'dispose') f.bridge.dispose();
        else if (lifecycle !== 'disabled') f.listeners.get(lifecycle)();
        await expect(f.bridge.mutateReasoning({ action: 'set', value: '' })).rejects.toThrow(/approval|disposed/);
        expect(f.request).not.toHaveBeenCalled();
    });

    test('reasoning publication fences the enclosing source callback, retained closures and pipeline ACK', async () => {
        const scopeId = randomUUID(), closureId = randomUUID();
        const state = { revision: 0, scopes: [{ id: scopeId, parent: null, variables: {}, variableNames: [], macros: {}, pipe: '' }],
            closures: [{ id: closureId, scope: scopeId, executeNow: false, argumentList: [], providedArgumentList: [], rawText: '/echo stale', fullText: '{: /echo stale :}' }] };
        let retained;
        const afterCallback = jest.fn(), afterExecution = jest.fn();
        const command = { name: 'reasoning-set', async callback(args) {
            retained = args.retained;
            return f.bridge.mutateReasoning({ action: 'set', value: '<img onerror="unapproved()">' });
        } };
        const f = fixture({ commands: { 'reasoning-set': command }, afterCallback, afterExecution,
            onRequest(operation, _args, calls) {
                if (operation === 'slash.poll') return callback('write-reasoning', 'command', { retained: { __browserSlash: 'closure', id: closureId } }, {
                    commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, value: '', ...state,
                });
                if (operation === 'reasoning.mutate') return { state: 'done', result: 'saved', requiresReview: true, revision: 0 };
            },
        });
        await expect(start(f, '/reasoning-set thought | /echo stale')).rejects.toThrow('disposed');
        await expect(retained.execute()).rejects.toThrow('disposed');
        expect(afterCallback).not.toHaveBeenCalled(); expect(afterExecution).not.toHaveBeenCalled();
        expect(callsOf(f, 'slash.ack')).toHaveLength(0); expect(callsOf(f, 'slash.call')).toHaveLength(0);
        expect(callsOf(f, 'reasoning.mutate')).toHaveLength(1);
    });

    test('realm disposal cancels a pending reasoning admission without replay', async () => {
        let entered;
        const admitted = new Promise(resolve => { entered = resolve; });
        const f = fixture({ onRequest: operation => {
            if (operation === 'reasoning.mutate') { entered(); return new Promise(() => {}); }
        } });
        const mutation = f.bridge.mutateReasoning({ action: 'set', value: 'thought' });
        const rejected = expect(mutation).rejects.toThrow('disposed');
        await admitted; f.listeners.get('pagehide')(); await rejected;
        expect(callsOf(f, 'reasoning.mutate')).toHaveLength(1); expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });
    test.each([['enable', 'Aria', ''], ['disable', '0', ''], ['up', 'group member', ''], ['down', 'Other', ''], ['add', 'avatar.png', 'Canonical character'], ['remove', '0trailing', '']])('managed member mutation transports one validated %s request and preserves its source return', async (action, member, result) => {
        const f = fixture({ onRequest: operation => operation === 'groups.member' ? { state: 'done', result, revision: 0 } : undefined });
        await expect(f.bridge.mutateGroupMember(action, member)).resolves.toBe(result);
        const [{ args }] = callsOf(f, 'groups.member');
        expect(args).toEqual({ invocationId: expect.any(String), action, member });
        expect(args.invocationId).toMatch(/^[0-9a-f-]{36}$/i);
        expect(f.calls.map(call => call.operation)).toEqual(['groups.member']);
    });

    test.each(['up', 'down', 'add', 'remove'])('managed member %s no-ops keep the realm approved and use fresh durable invocations', async action => {
        const afterExecution = jest.fn();
        const f = fixture({ afterExecution, onRequest: operation => operation === 'groups.member' ? { state: 'done', result: '', revision: 0 } : undefined });
        await expect(f.bridge.mutateGroupMember(action, 'Aria')).resolves.toBe('');
        await expect(f.bridge.mutateGroupMember(action, 'Aria')).resolves.toBe('');
        const writes = callsOf(f, 'groups.member');
        expect(writes).toHaveLength(2);
        expect(writes[0].args.invocationId).not.toBe(writes[1].args.invocationId);
        expect(afterExecution).toHaveBeenCalledTimes(2);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(0);
        expect(f.events).toEqual([]);
    });

    test.each(['enable', 'disable', 'up', 'down', 'remove'])('saved member %s emits once with macro authority retired and no stale refresh', async action => {
        const order = [], beforeCallback = jest.fn(() => { throw Error('Stale group plan must not refresh'); });
        const afterCallback = jest.fn(), afterExecution = jest.fn();
        const f = fixture({ beforeCallback, afterCallback, afterExecution, retireMacros: () => order.push('retire'),
            onRequest: operation => operation === 'groups.member' ? callback('saved-group', 'event', [], { event: 'group_updated', afterPublication: true }) : undefined,
            replies: [{ state: 'done', result: '', requiresReview: true, ...graph(1) }],
            onEmit: async (event, ...args) => { order.push([event, args]); await Promise.resolve(); },
        });
        await expect(f.bridge.mutateGroupMember(action, 'Aria')).resolves.toBe('');
        expect(order).toEqual(['retire', ['group_updated', []]]);
        expect(callsOf(f, 'slash.ack')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')[0].args).not.toHaveProperty('error');
        for (const hook of [beforeCallback, afterCallback, afterExecution]) expect(hook).not.toHaveBeenCalled();
        expect(f.bridge.isActive()).toBe(false);
    });

    test.each(['wrong-operation', 'wrong-event', 'wrong-args', 'false-marker'])('rejects malformed saved group callback (%s) without delivering it', async mode => {
        const retireMacros = jest.fn();
        const f = fixture({ retireMacros, replies: [callback('invalid-group', 'event', mode === 'wrong-args' ? [0] : [], {
            event: mode === 'wrong-event' ? 'message_sent' : 'group_updated', afterPublication: mode !== 'false-marker',
        })] });
        const writing = mode === 'wrong-operation' ? start(f, '/pass') : f.bridge.mutateGroupMember('disable', 'Aria');
        await expect(writing).rejects.toThrow('Invalid saved');
        expect(f.events).toEqual([]); expect(retireMacros).not.toHaveBeenCalled(); expect(callsOf(f, 'slash.ack')).toEqual([]);
    });

    test.each(['throw', 'pagehide'])('saved group listener %s never retries the mutation or acknowledgement', async mode => {
        const entered = Promise.withResolvers(), resume = Promise.withResolvers();
        const f = fixture({ onRequest: operation => operation === 'groups.member' ? callback('saved-group', 'event', [], { event: 'group_updated', afterPublication: true }) : undefined,
            replies: [{ state: 'error', requiresReview: true, error: { message: 'Listener failed' } }],
            onEmit: async () => { entered.resolve(); await resume.promise; if (mode === 'throw') throw Error('Listener failed'); },
        });
        const writing = f.bridge.mutateGroupMember('remove', 'Aria'), failed = expect(writing).rejects.toThrow();
        await entered.promise;
        if (mode === 'pagehide') f.listeners.get('pagehide')();
        resume.resolve(); await failed;
        expect(f.events).toEqual([{ event: 'group_updated', args: [] }]);
        expect(callsOf(f, 'groups.member')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')).toHaveLength(mode === 'throw' ? 1 : 0);
        if (mode === 'throw') expect(callsOf(f, 'slash.ack')[0].args.error.message).toBe('Listener failed');
        await expect(f.bridge.mutateGroupMember('remove', 'Aria')).rejects.toThrow('disposed');
    });

    test.each([
        ['invalid', 'Aria'], ['enable', null], ['disable', 'x'.repeat(262145)], ['up', 'a\0b'], ['down', 1],
        ['ADD', 'Aria'], ['REMOVE', 'Aria'], ['add', null], ['remove', 'a\0b'],
    ])('managed member rejects invalid fields before transport (%s)', async (action, member) => {
        const f = fixture();
        await expect(f.bridge.mutateGroupMember(action, member)).rejects.toThrow(/action|bounded text/);
        expect(f.request).not.toHaveBeenCalled();
    });

    test.each(['disable', 'add', 'remove'].flatMap(action => ['admission', 'observation'].map(phase => [action, phase])))('managed member %s never replays an uncertain %s', async (action, phase) => {
        const f = fixture({ onRequest: operation => {
            if (operation === 'groups.member' && phase === 'observation') return { state: 'pending' };
            if (operation === (phase === 'admission' ? 'groups.member' : 'slash.poll')) throw Error('lost response');
        } });
        await expect(f.bridge.mutateGroupMember(action, 'Aria')).rejects.toThrow(/uncertain|lost response/);
        await expect(f.bridge.mutateGroupMember(action, 'Aria')).rejects.toThrow('disposed');
        expect(callsOf(f, 'groups.member')).toHaveLength(1);
        expect(callsOf(f, 'slash.poll')).toHaveLength(phase === 'admission' ? 0 : 1);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });

    test.each(['enable', 'add', 'remove'])('managed member %s persistence retires its old realm before callback ACK, retained closures or later Slash effects', async action => {
        const afterCallback = jest.fn(), afterExecution = jest.fn(), scopeId = randomUUID(), closureId = randomUUID();
        const state = { revision: 0, scopes: [{ id: scopeId, parent: null, variables: {}, variableNames: [], macros: {}, pipe: '' }],
            closures: [{ id: closureId, scope: scopeId, executeNow: false, argumentList: [], providedArgumentList: [], rawText: '/pass stale', fullText: '{: /pass stale :}' }] };
        let f, retained;
        const command = { name: `member-${action}`, callback: args => { retained = args.retained; return f.bridge.mutateGroupMember(action, 'Aria'); } };
        f = fixture({ commands: { [command.name]: command }, afterCallback, afterExecution, onRequest(operation, _args, calls) {
            if (operation === 'slash.poll') return callback('member-write', 'command', { retained: { __browserSlash: 'closure', id: closureId } }, {
                commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, value: 'Aria', ...state,
            });
            if (operation === 'groups.member') return { state: 'done', result: action === 'add' ? 'Aria' : '', requiresReview: true, revision: 0 };
            return undefined;
        } });
        await expect(start(f, `/member-${action} Aria | /pass stale`)).rejects.toThrow('disposed');
        await expect(retained.execute()).rejects.toThrow('disposed');
        await expect(f.bridge.mutateGroupMember(action, 'Aria')).rejects.toThrow('disposed');
        expect(callsOf(f, 'groups.member')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        expect(callsOf(f, 'slash.call')).toHaveLength(0);
        expect(afterCallback).not.toHaveBeenCalled();
        expect(afterExecution).not.toHaveBeenCalled();
        expect(f.events).toEqual([]);
    });

    test.each(['add', 'remove'])('managed member %s refuses malformed terminal values without manufacturing an empty source return', async action => {
        const f = fixture({ onRequest: operation => operation === 'groups.member' ? { state: 'done', result: false, revision: 0 } : undefined });
        await expect(f.bridge.mutateGroupMember(action, 'Aria')).rejects.toThrow('verified string result');
        await expect(f.bridge.mutateGroupMember(action, 'Aria')).rejects.toThrow('disposed');
        expect(callsOf(f, 'groups.member')).toHaveLength(1);
        expect(f.events).toEqual([]);
    });
    test.each(['add', 'remove'].flatMap(action => ['disabled', 'dispose', 'pagehide', 'freeze'].map(lifecycle => [action, lifecycle])))('managed member %s rejects %s access before transport', async (action, lifecycle) => {
        const f = fixture({ enabled: lifecycle !== 'disabled' });
        if (lifecycle === 'dispose') f.bridge.dispose();
        else if (lifecycle !== 'disabled') f.listeners.get(lifecycle)();
        await expect(f.bridge.mutateGroupMember(action, 'Aria')).rejects.toThrow(/approval|disposed/);
        expect(f.request).not.toHaveBeenCalled();
    });
    test.each([
        ['member-add', 'add'], ['addmember', 'add'], ['memberadd', 'add'],
        ['member-remove', 'remove'], ['removemember', 'remove'], ['memberremove', 'remove'],
    ].flatMap(([name, action]) => [false, true].map(requiresReview => [name, action, requiresReview])))('actual source /%s action=%s preserves results and fences retired pipelines (requiresReview=%s)', async (name, action, requiresReview) => {
        let f, polls = 0;
        const afterCallback = jest.fn(), afterExecution = jest.fn();
        const result = action === 'add' ? 'Canonical character' : '';
        const modules = installExtensionCompatibility({}, {
            unsupported: feature => { throw Error(feature); }, getContext: () => ({ groupId: 'approved-group' }),
            mutateGroupMember: (value, member) => f.bridge.mutateGroupMember(value, member),
        });
        const commands = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands;
        f = fixture({ commands, afterCallback, afterExecution, onRequest(operation, _args, calls) {
            if (operation === 'groups.member') return { state: 'done', result, ...(requiresReview ? { requiresReview: true } : {}), revision: 0 };
            if (operation === 'slash.poll') {
                if (polls++ > 0) return { state: 'done', result: { pipe: result }, ...graph(1) };
                const descriptor = calls.find(call => call.operation === 'slash.start').args.commands.find(command => command.names.includes(name));
                expect(descriptor.unnamedArgumentList[0]).toMatchObject({ typeList: action === 'add' ? ['string'] : ['number', 'string'], isRequired: true });
                return callback('source-member', 'command', {}, { commandId: descriptor.commandId, value: 'Literal avatar.png' });
            }
        } });
        const execution = start(f, `/${name} Literal avatar.png | /pass {{pipe}}`);
        if (requiresReview) await expect(execution).rejects.toThrow('disposed');
        else await expect(execution).resolves.toEqual({ pipe: result });
        expect(callsOf(f, 'groups.member')).toEqual([{ operation: 'groups.member', args: { invocationId: expect.any(String), action, member: 'Literal avatar.png' } }]);
        expect(callsOf(f, 'slash.ack')).toHaveLength(requiresReview ? 0 : 1);
        if (!requiresReview) expect(callsOf(f, 'slash.ack')[0].args.result).toBe(result);
        expect(afterCallback).toHaveBeenCalledTimes(requiresReview ? 0 : 1);
        expect(afterExecution).toHaveBeenCalledTimes(requiresReview ? 0 : 2);
        expect(f.events).toEqual([]);
    });
    test('opens, reads and writes only the captured source textarea and applies requested focus', async () => {
        const dom = parseHTML('<html><body><textarea id="send_textarea">Initial draft</textarea></body></html>');
        const input = dom.document.querySelector('#send_textarea');
        let activeElement = null;
        Object.defineProperty(dom.document, 'activeElement', { configurable: true, get: () => activeElement });
        input.focus = jest.fn(function () { activeElement = this; });
        const f = fixture({ document: dom.document, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, replies: [
            callback('composer-open', 'composer', undefined, { composerId: 'composer-1', action: 'open', revision: 0 }),
            callback('composer-write-focused', 'composer', undefined, { composerId: 'composer-1', action: 'write', text: '  literal draft  ', focus: true, revision: 1 }),
            callback('composer-read', 'composer', undefined, { composerId: 'composer-1', action: 'read', revision: 2 }),
            callback('composer-write-unfocused', 'composer', undefined, { composerId: 'composer-1', action: 'write', text: 'final draft', focus: false, revision: 3 }),
            { state: 'done', result: 'finished', ...graph(4) },
        ] });
        await expect(start(f, '/pass')).resolves.toBe('finished');
        expect(callsOf(f, 'slash.ack').map(({ args }) => args.result)).toEqual([
            { opened: true }, { written: true }, '  literal draft  ', { written: true },
        ]);
        expect(input.value).toBe('final draft');
        expect(input.focus).toHaveBeenCalledTimes(1);
        expect(activeElement).toBe(input);
    });

    test('a repeated composer callback cannot evaluate a macro twice or overwrite a draft edited during flush', async () => {
        const dom = parseHTML('<html><body><textarea id="send_textarea">Original</textarea></body></html>');
        const input = dom.document.querySelector('#send_textarea');
        const substituteComposer = jest.fn(text => text.replace('{{input}}', input.value));
        const expand = callback('expand', 'composer', undefined, { composerId: 'draft', action: 'substitute', text: '{{input}}!', revision: 1 });
        const f = fixture({ document: dom.document, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, substituteComposer,
            afterCallback() { if (substituteComposer.mock.calls.length) input.value = 'Newer'; }, replies: [
                callback('open', 'composer', undefined, { composerId: 'draft', action: 'open', revision: 0 }),
                expand, expand,
                callback('write', 'composer', undefined, { composerId: 'draft', action: 'write', text: 'Original!', revision: 2 }),
                { state: 'done', result: 'finished', ...graph(3) },
            ] });
        await expect(start(f, '/pass')).resolves.toBe('finished');
        expect(substituteComposer).toHaveBeenCalledTimes(1);
        const acks = callsOf(f, 'slash.ack');
        expect(acks[1].args.result).toBe('Original!');
        expect(acks.at(-1).args.error.message).toMatch(/draft changed/);
        expect(input.value).toBe('Newer');
    });

    test('plain QuickReply hands off once to the independently approved source Generate adapter with pending files intact', async () => {
        const dom = parseHTML('<html><body><textarea id="send_textarea"> &lt;b&gt;literal&lt;/b&gt; </textarea><input id="file_form_input" type="file"></body></html>');
        const input = dom.document.querySelector('#send_textarea'), text = input.value, files = [{}];
        Object.defineProperty(dom.document.getElementById('file_form_input'), 'files', { value: files });
        const sendComposer = jest.fn(async signal => { expect(signal.aborted).toBe(false); expect(input.value).toBe(text); });
        const send = callback('send', 'composer', undefined, { composerId: 'composer-1', action: 'send', text, revision: 1 });
        const f = fixture({ document: dom.document, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, sendComposer, replies: [
            callback('open', 'composer', undefined, { composerId: 'composer-1', action: 'open', revision: 0 }),
            send, send, { state: 'done', result: '', ...graph(2) },
        ] });
        const result = start(f, '/run Sending.go'); await jest.advanceTimersByTimeAsync(200);
        await expect(result).resolves.toBe(''); expect(sendComposer).toHaveBeenCalledTimes(1);
        expect(callsOf(f, 'slash.ack').at(-1).args.result).toEqual({ handled: true });
        expect(dom.document.getElementById('file_form_input').files).toBe(files);
        expect(input.value).toBe(text); expect(f.bridge.isActive()).toBe(true);
    });
    test.each(['replacement', 'different text'])('rejects a source send with %s before source Generate', async change => {
        const dom = parseHTML('<html><body><textarea id="send_textarea">Draft</textarea><input id="file_form_input" type="file"></body></html>');
        const input = dom.document.querySelector('#send_textarea');
        let poll = 0;
        const sendComposer = jest.fn();
        const f = fixture({ document: dom.document, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, sendComposer, onRequest(operation) {
            if (operation !== 'slash.poll') return;
            if (poll++ === 0) return callback('open', 'composer', undefined, { composerId: 'composer-1', action: 'open', revision: 0 });
            if (poll === 2) {
                if (change === 'replacement') { const replacement = dom.document.createElement('textarea'); replacement.id = 'send_textarea'; replacement.value = 'Draft'; input.replaceWith(replacement); }
                if (change === 'different text') input.value = 'Draft ';
                return callback('send', 'composer', undefined, { composerId: 'composer-1', action: 'send', text: 'Draft', revision: 1 });
            }
            return { state: 'done', result: '', ...graph(2) };
        } });
        await expect(start(f, '/run Sending.go')).resolves.toBe('');
        expect(sendComposer).not.toHaveBeenCalled();
        expect(callsOf(f, 'slash.ack').at(-1).args.error.message).toMatch(/textarea/);
    });
    test('missing independent send adapter rejects before hooks, uploads or automatic provider admission', async () => {
        const dom = parseHTML('<html><body><textarea id="send_textarea">Draft</textarea></body></html>');
        const f = fixture({ document: dom.document, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, replies: [
            callback('open', 'composer', undefined, { composerId: 'composer-1', action: 'open', revision: 0 }),
            callback('send', 'composer', undefined, { composerId: 'composer-1', action: 'send', text: 'Draft', revision: 1 }),
            { state: 'done', result: '', ...graph(2) },
        ] });
        await expect(start(f, '/run Sending.go')).resolves.toBe('');
        expect(callsOf(f, 'slash.ack').at(-1).args.error.message).toMatch(/independent send, generation and account-data/);
        expect(dom.document.querySelector('textarea').value).toBe('Draft');
    });

    test.each(['replacement', 'removal', 'disabled', 'readonly'])('rejects composer reads after source input %s', async change => {
        const dom = parseHTML('<html><body><textarea id="send_textarea">Draft</textarea></body></html>');
        const input = dom.document.querySelector('#send_textarea');
        const changedInput = change === 'replacement' ? dom.document.createElement('textarea') : undefined;
        if (changedInput) { changedInput.id = 'send_textarea'; changedInput.value = 'Replacement'; }
        let poll = 0;
        const f = fixture({ document: dom.document, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, onRequest(operation) {
            if (operation !== 'slash.poll') return undefined;
            if (poll++ === 0) return callback('open-before-change', 'composer', undefined, { composerId: 'composer-1', action: 'open', revision: 0 });
            if (poll === 2) {
                if (change === 'replacement') { input.remove(); dom.document.body.append(changedInput); }
                if (change === 'removal') input.remove();
                if (change === 'disabled') input.disabled = true;
                if (change === 'readonly') input.readOnly = true;
                return callback('read-after-change', 'composer', undefined, { composerId: 'composer-1', action: 'read', revision: 1 });
            }
            return { state: 'done', result: 'finished', ...graph(2) };
        } });
        await expect(start(f, '/pass')).resolves.toBe('finished');
        expect(callsOf(f, 'slash.ack')).toHaveLength(2);
        expect(callsOf(f, 'slash.ack')[1].args.error.message).toMatch(/textarea/);
    });

    test.each(['replacement', 'removal', 'disabled', 'readonly'])('never writes through a stale composer after source input %s', async change => {
        const dom = parseHTML('<html><body><textarea id="send_textarea">Draft</textarea></body></html>');
        const input = dom.document.querySelector('#send_textarea');
        const changedInput = change === 'replacement' ? dom.document.createElement('textarea') : undefined;
        if (changedInput) { changedInput.id = 'send_textarea'; changedInput.value = 'Replacement'; }
        let poll = 0;
        const f = fixture({ document: dom.document, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, onRequest(operation) {
            if (operation !== 'slash.poll') return undefined;
            if (poll++ === 0) return callback('open-before-change', 'composer', undefined, { composerId: 'composer-1', action: 'open', revision: 0 });
            if (poll === 2) {
                if (change === 'replacement') { input.remove(); dom.document.body.append(changedInput); }
                if (change === 'removal') input.remove();
                if (change === 'disabled') input.disabled = true;
                if (change === 'readonly') input.readOnly = true;
                return callback('write-after-change', 'composer', undefined, { composerId: 'composer-1', action: 'write', text: 'Do not write', revision: 1 });
            }
            return { state: 'done', result: 'finished', ...graph(2) };
        } });
        await expect(start(f, '/pass')).resolves.toBe('finished');
        expect(callsOf(f, 'slash.ack')).toHaveLength(2);
        expect(callsOf(f, 'slash.ack')[1].args.error.message).toMatch(/textarea/);
        expect(input.value).toBe('Draft');
        if (changedInput) expect(changedInput.value).toBe('Replacement');
    });

    test.each(['disabled', 'readonly'])('does not open an initially %s source textarea', async state => {
        const dom = parseHTML('<html><body><textarea id="send_textarea">Draft</textarea></body></html>');
        const input = dom.document.querySelector('#send_textarea');
        if (state === 'disabled') input.disabled = true;
        else input.readOnly = true;
        const f = fixture({ document: dom.document, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, replies: [
            callback('composer-open', 'composer', undefined, { composerId: 'composer-1', action: 'open', revision: 0 }),
            { state: 'done', result: 'finished', ...graph(1) },
        ] });
        await expect(start(f, '/pass')).resolves.toBe('finished');
        expect(callsOf(f, 'slash.ack')[0].args.error.message).toMatch(/textarea/);
    });

    test.each([
        { composerId: '', action: 'open' }, { composerId: 'x'.repeat(257), action: 'open' }, { composerId: 1, action: 'open' },
        { composerId: 'composer-1', action: 'write', text: null }, { composerId: 'composer-1', action: 'write', text: 'x'.repeat(65537) },
        { composerId: 'composer-1', action: 'write', text: 'a\0b' }, { composerId: 'composer-1', action: 'write', text: 'ok', focus: 'true' },
    ])('rejects malformed composer payloads before writing (%#)', async invalid => {
        const dom = parseHTML('<html><body><textarea id="send_textarea">Draft</textarea></body></html>');
        const input = dom.document.querySelector('#send_textarea');
        const replies = [callback('composer-open', 'composer', undefined, { composerId: 'composer-1', action: 'open', revision: 0 })];
        if (invalid.composerId !== 'composer-1' || invalid.action === 'open') replies[0] = callback('invalid-composer', 'composer', undefined, { ...invalid, revision: 0 });
        else replies.push(callback('invalid-composer', 'composer', undefined, { ...invalid, revision: 1 }));
        replies.push({ state: 'done', result: 'finished', ...graph(replies.length) });
        const f = fixture({ document: dom.document, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, replies });
        await expect(start(f, '/pass')).resolves.toBe('finished');
        const failure = callsOf(f, 'slash.ack').find(({ args }) => args.error);
        expect(failure).toBeDefined();
        expect(input.value).toBe('Draft');
    });

    test.each(['x'.repeat(65537), 'a\0b'])('rejects an oversized or NUL-containing source composer value (%#)', async value => {
        const dom = parseHTML('<html><body><textarea id="send_textarea"></textarea></body></html>');
        dom.document.querySelector('#send_textarea').value = value;
        const f = fixture({ document: dom.document, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, replies: [
            callback('composer-open', 'composer', undefined, { composerId: 'composer-1', action: 'open', revision: 0 }),
            callback('composer-read', 'composer', undefined, { composerId: 'composer-1', action: 'read', revision: 1 }),
            { state: 'done', result: 'finished', ...graph(2) },
        ] });
        await expect(start(f, '/pass')).resolves.toBe('finished');
        expect(callsOf(f, 'slash.ack')[1].args.error.message).toMatch(/bounded text without NUL/);
    });

    test('rejects duplicate composer opens and does not replay duplicate callback observations', async () => {
        const dom = parseHTML('<html><body><textarea id="send_textarea">Draft</textarea></body></html>');
        const open = callback('composer-open', 'composer', undefined, { composerId: 'composer-1', action: 'open', revision: 0 });
        const f = fixture({ document: dom.document, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, replies: [
            open, open,
            callback('composer-open-again', 'composer', undefined, { composerId: 'composer-1', action: 'open', revision: 1 }),
            { state: 'done', result: 'finished', ...graph(2) },
        ] });
        await expect(start(f, '/pass')).resolves.toBe('finished');
        expect(callsOf(f, 'slash.ack')).toHaveLength(2);
        expect(callsOf(f, 'slash.ack')[1].args.error.message).toMatch(/already opened/);
    });

    test('does not retain a composer capture into a later invocation', async () => {
        const dom = parseHTML('<html><body><textarea id="send_textarea">Draft</textarea></body></html>');
        const f = fixture({ document: dom.document, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, replies: [
            callback('composer-open', 'composer', undefined, { composerId: 'composer-1', action: 'open', revision: 0 }),
            { state: 'done', result: 'first', ...graph(1) },
            callback('composer-read', 'composer', undefined, { composerId: 'composer-1', action: 'read', revision: 0 }),
            { state: 'done', result: 'second', ...graph(1) },
        ] });
        await expect(start(f, '/first')).resolves.toBe('first');
        await expect(start(f, '/second')).resolves.toBe('second');
        expect(callsOf(f, 'slash.ack')).toHaveLength(2);
        expect(callsOf(f, 'slash.ack')[1].args.error.message).toMatch(/not opened/);
    });

    test('reports focus failure through callback ACK and never synthesizes input events', async () => {
        const dom = parseHTML('<html><body><textarea id="send_textarea">Draft</textarea></body></html>');
        const input = dom.document.querySelector('#send_textarea'), events = [];
        input.addEventListener('input', () => events.push('input'));
        input.focus = jest.fn();
        const f = fixture({ document: dom.document, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, replies: [
            callback('composer-open', 'composer', undefined, { composerId: 'composer-1', action: 'open', revision: 0 }),
            callback('composer-write', 'composer', undefined, { composerId: 'composer-1', action: 'write', text: 'changed', focus: true, revision: 1 }),
            { state: 'done', result: 'finished', ...graph(2) },
        ] });
        await expect(start(f, '/pass')).resolves.toBe('finished');
        expect(callsOf(f, 'slash.ack')[1].args.error.message).toMatch(/focus/);
        expect(input.value).toBe('changed');
        expect(input.focus).toHaveBeenCalledTimes(1);
        expect(events).toEqual([]);
    });

    test('cancellation clears the invocation capture and fences later callbacks', async () => {
        const dom = parseHTML('<html><body><textarea id="send_textarea">Draft</textarea></body></html>');
        let polls = 0, acknowledged;
        const acked = new Promise(resolve => { acknowledged = resolve; });
        const f = fixture({ document: dom.document, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, onRequest(operation) {
            if (operation === 'slash.poll') return polls++ === 0
                ? callback('composer-open', 'composer', undefined, { composerId: 'composer-1', action: 'open', revision: 0 })
                : { state: 'pending' };
            if (operation === 'slash.ack') acknowledged();
            return undefined;
        } });
        const execution = start(f, '/pass');
        const rejected = expect(execution).rejects.toThrow('disposed');
        await acked;
        f.bridge.dispose();
        await rejected;
        expect(callsOf(f, 'slash.ack')).toHaveLength(1);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });
});

describe('source native callback pause controls', () => {
    function controlled(callbackFn, onRequest) {
        const observed = new Set();
        return fixture({ commands: { control: { name: 'control', callback: callbackFn } }, async onRequest(operation, args, calls) {
            const custom = await onRequest?.(operation, args, calls);
            if (custom !== undefined) return custom;
            if (operation === 'slash.poll') {
                if (observed.has(args.invocationId)) return { state: 'done', result: 'finished' };
                observed.add(args.invocationId);
                return callback('control-callback', 'command', { _abortController: { __browserSlash: 'abortController', paused: false, aborted: false, isQuiet: false, reason: null } }, {
                    commandId: calls.find(call => call.operation === 'slash.start' && call.args.invocationId === args.invocationId).args.commands[0].commandId,
                    value: '',
                });
            }
        } });
    }

    test('keeps synchronous source signals and real events while serializing controls before ACK', async () => {
        const receipts = Array.from({ length: 3 }, () => Promise.withResolvers());
        const sent = Array.from({ length: 3 }, () => Promise.withResolvers());
        const events = [], removed = jest.fn();
        let controller;
        const f = controlled(args => {
            controller = args._abortController;
            expect(controller).toBeInstanceOf(f.host.SlashCommandAbortController);
            expect(controller.signal).toEqual({ paused: false, aborted: false, isQuiet: false, reason: null });
            controller.addEventListener('pause', removed);
            controller.removeEventListener('pause', removed);
            for (const name of ['pause', 'continue']) controller.addEventListener(name, event => events.push({ type: event.type, target: event.target, ...controller.signal }));
            expect(controller.pause()).toBeUndefined();
            expect(controller.signal.paused).toBe(true);
            expect(controller.continue('resume')).toBeUndefined();
            expect(controller.signal.paused).toBe(false);
            controller.pause('waiting');
            const prevent = jest.fn(event => event.preventDefault());
            controller.addEventListener('custom', prevent, { once: true });
            expect(controller.dispatchEvent(new f.window.Event('custom', { cancelable: true }))).toBe(true);
            expect(controller.dispatchEvent(new f.window.Event('custom', { cancelable: true }))).toBe(true);
            expect(prevent).toHaveBeenCalledTimes(2);
            return 'callback finished while paused';
        }, (operation, args) => {
            if (operation === 'slash.control') { sent[args.sequence - 1].resolve(); return receipts[args.sequence - 1].promise; }
        });
        const execution = start(f, '/control');
        await sent[0].promise;
        expect(callsOf(f, 'slash.control')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        receipts[0].resolve({ sequence: 1, paused: true });
        await sent[1].promise;
        expect(callsOf(f, 'slash.control')).toHaveLength(2);
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        receipts[1].resolve({ status: 'done', result: { sequence: 2, paused: false } });
        await sent[2].promise;
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        receipts[2].resolve({ sequence: 3, paused: true });
        await expect(execution).resolves.toBe('finished');
        const invocationId = callsOf(f, 'slash.start')[0].args.invocationId;
        expect(callsOf(f, 'slash.control').map(call => call.args)).toEqual([
            { invocationId, sequence: 1, action: 'pause', reason: 'No reason.' },
            { invocationId, sequence: 2, action: 'continue', reason: 'resume' },
            { invocationId, sequence: 3, action: 'pause', reason: 'waiting' },
        ]);
        expect(callsOf(f, 'slash.ack')[0].args.result).toBe('callback finished while paused');
        expect(events).toEqual([
            { type: 'pause', target: null, paused: true, aborted: false, isQuiet: false, reason: 'No reason.' },
            { type: 'continue', target: null, paused: false, aborted: false, isQuiet: false, reason: 'resume' },
            { type: 'pause', target: null, paused: true, aborted: false, isQuiet: false, reason: 'waiting' },
        ]);
        expect(removed).not.toHaveBeenCalled();
        expect(() => controller.continue()).toThrow(/no longer active|finished/);
    });

    test('sends pause and continue while the source callback remains suspended', async () => {
        const entered = Promise.withResolvers(), released = Promise.withResolvers();
        const paused = Promise.withResolvers(), continued = Promise.withResolvers();
        let controller;
        const f = controlled(async args => { controller = args._abortController; entered.resolve(); await released.promise; return 'released'; }, (operation, args) => {
            if (operation === 'slash.control') (args.action === 'pause' ? paused : continued).resolve();
        });
        const execution = start(f, '/control');
        await entered.promise;
        controller.pause('suspended');
        await paused.promise;
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        controller.continue();
        await continued.promise;
        expect(controller.signal).toMatchObject({ paused: false, reason: 'No reason.' });
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        released.resolve();
        await expect(execution).resolves.toBe('finished');
        expect(callsOf(f, 'slash.control').map(call => call.args.action)).toEqual(['pause', 'continue']);
    });

    test('drains a pause receipt before admitting a nested native task without waiting for continue', async () => {
        const sent = Promise.withResolvers(), receipt = Promise.withResolvers();
        let controller, nestedResult;
        const f = controlled(async args => {
            controller = args._abortController;
            controller.pause('before nested task');
            nestedResult = await args._executeSubcommand('/pass child');
            return 'parent';
        }, (operation, args) => {
            if (operation === 'slash.control') { sent.resolve(); return receipt.promise; }
            if (operation === 'slash.call') return { state: 'done', result: 'child', ...graph(args.revision + 1) };
        });
        const execution = start(f, '/control');
        await sent.promise;
        expect(callsOf(f, 'slash.call')).toHaveLength(0);
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        receipt.resolve({ sequence: 1, paused: true });
        await expect(execution).resolves.toBe('finished');
        expect(nestedResult).toBe('child');
        expect(controller.signal.paused).toBe(true);
        expect(f.calls.filter(call => ['slash.control', 'slash.call', 'slash.ack'].includes(call.operation)).map(call => call.operation)).toEqual(['slash.control', 'slash.call', 'slash.ack']);
    });

    test.each([
        ['lost', () => { throw new Error('receipt lost'); }],
        ['missing', () => null],
        ['wrong sequence', () => ({ sequence: 2, paused: true })],
        ['string sequence', () => ({ sequence: '1', paused: true })],
        ['wrong state', () => ({ sequence: 1, paused: false })],
        ['nonboolean state', () => ({ sequence: 1, paused: 'true' })],
        ['incomplete envelope', () => ({ status: 'pending' })],
    ])('cancels on a %s control receipt without ACK, nested admission or replay', async (_name, respond) => {
        let controller;
        const f = controlled(async args => {
            controller = args._abortController;
            controller.pause('first');
            controller.continue('queued second');
            await args._executeSubcommand('/pass unreachable');
        }, operation => { if (operation === 'slash.control') return respond(); });
        await expect(start(f, '/control')).rejects.toThrow(/control outcome is uncertain; it was not replayed/);
        expect(callsOf(f, 'slash.control')).toHaveLength(1);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        expect(callsOf(f, 'slash.call')).toHaveLength(0);
        expect(() => controller.continue()).toThrow();
    });

    test.each(['abort', 'external abort', 'dispose', 'pagehide', 'freeze', 'approval revoked'])('%s cancels independently of a stuck control and fences queued controls', async action => {
        const sent = Promise.withResolvers(), receipt = Promise.withResolvers();
        const external = new AbortController(), aborted = jest.fn();
        let controller;
        const f = controlled(args => {
            controller = args._abortController;
            controller.addEventListener('abort', aborted);
            controller.pause('in flight');
            controller.continue('must never be sent');
            return 'not acknowledged';
        }, operation => { if (operation === 'slash.control') { sent.resolve(); return receipt.promise; } });
        const execution = start(f, '/control', { signal: external.signal });
        await sent.promise;
        if (action === 'abort') controller.abort('stop now', true);
        else if (action === 'external abort') external.abort();
        else if (action === 'dispose') f.bridge.dispose();
        else if (action === 'approval revoked') { f.host.enabled = false; receipt.resolve({ sequence: 1, paused: true }); }
        else f.listeners.get(action)();
        await expect(execution).rejects.toThrow(/aborted|disposed|approval/);
        if (action === 'abort') {
            expect(controller.signal).toMatchObject({ aborted: true, isQuiet: true, reason: 'stop now' });
            expect(aborted).toHaveBeenCalledTimes(1);
        }
        receipt.resolve({ sequence: 1, paused: true });
        await jest.advanceTimersByTimeAsync(0);
        expect(callsOf(f, 'slash.control')).toHaveLength(1);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        for (const method of ['pause', 'continue', 'abort']) expect(() => controller[method]()).toThrow();
    });

    test.each([null, 42, 'x'.repeat(4097)])('fails closed before sending an invalid control reason (%#)', async reason => {
        const f = controlled(args => args._abortController.pause(reason));
        await expect(start(f, '/control')).rejects.toThrow(/4096/);
        expect(callsOf(f, 'slash.control')).toHaveLength(0);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
    });

    test('fails closed when synchronous source controls exceed the per-invocation sequence limit', async () => {
        const f = controlled(args => { for (let i = 0; i <= 10000; i++) args._abortController.pause(); });
        await expect(start(f, '/control')).rejects.toThrow(/10000/);
        expect(callsOf(f, 'slash.control')).toHaveLength(0);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
    });

    test('expired controllers cannot control an unrelated invocation or a later retained closure execution', async () => {
        const scopeId = randomUUID(), closureId = randomUUID();
        const state = revision => ({ revision, scopes: [{ id: scopeId, parent: null, variables: {}, variableNames: [], macros: {}, pipe: { __browserSlash: 'undefined' } }], closures: [{ id: closureId, scope: scopeId, executeNow: false, argumentList: [], providedArgumentList: [], rawText: '/pass retained', fullText: '{: /pass retained :}' }] });
        const retainedEntered = Promise.withResolvers(), retainedReleased = Promise.withResolvers();
        const secondEntered = Promise.withResolvers(), secondReleased = Promise.withResolvers();
        let controller, closure, callbacks = 0;
        const observed = new Set();
        const f = fixture({ commands: { retain: { name: 'retain', async callback(args) {
            if (callbacks++ === 0) { controller = args._abortController; closure = args.action; }
            else { secondEntered.resolve(); await secondReleased.promise; }
            return 'held';
        } } }, onRequest(operation, args, calls) {
            if (operation === 'slash.poll') {
                if (observed.has(args.invocationId)) return { state: 'done', result: 'finished', ...state(1) };
                observed.add(args.invocationId);
                return callback('retained-controller', 'command', { _abortController: { __browserSlash: 'abortController' }, action: { __browserSlash: 'closure', id: closureId } }, { commandId: calls.find(call => call.operation === 'slash.start' && call.args.invocationId === args.invocationId).args.commands[0].commandId, ...state(0) });
            }
            if (operation === 'slash.call') { retainedEntered.resolve(); return retainedReleased.promise; }
        } });
        await expect(start(f, '/retain')).resolves.toBe('finished');
        expect(() => controller.pause()).toThrow(/no longer active|finished/);
        const second = start(f, '/retain');
        await secondEntered.promise;
        expect(() => controller.pause()).toThrow(/no longer active|finished/);
        secondReleased.resolve();
        await expect(second).resolves.toBe('finished');
        const retained = closure.execute();
        await retainedEntered.promise;
        for (const method of ['pause', 'continue', 'abort']) expect(() => controller[method]()).toThrow(/finished/);
        retainedReleased.resolve({ state: 'done', result: 'retained', ...state(2) });
        await expect(retained).resolves.toBe('retained');
        expect(callsOf(f, 'slash.control')).toHaveLength(0);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(0);
    });

    test('starts each invocation at sequence one without blocking unrelated invocation controls', async () => {
        const firstSent = Promise.withResolvers(), firstReceipt = Promise.withResolvers();
        const secondSent = Promise.withResolvers();
        let callbackCount = 0;
        const reason = 'x'.repeat(4096);
        const f = controlled(args => { args._abortController.pause(callbackCount++ === 0 ? reason : 'independent'); return 'paused'; }, (operation, args) => {
            if (operation === 'slash.control') {
                if (args.reason === reason) { firstSent.resolve(); return firstReceipt.promise; }
                secondSent.resolve();
            }
        });
        const first = start(f, '/control');
        await firstSent.promise;
        const second = start(f, '/control');
        await secondSent.promise;
        await expect(second).resolves.toBe('finished');
        expect(callsOf(f, 'slash.ack')).toHaveLength(1);
        firstReceipt.resolve({ sequence: 1, paused: true });
        await expect(first).resolves.toBe('finished');
        const controls = callsOf(f, 'slash.control').map(call => call.args);
        expect(controls.map(control => control.sequence)).toEqual([1, 1]);
        expect(controls[0].invocationId).not.toBe(controls[1].invocationId);
        expect(controls[0].reason).toBe(reason);
        expect(controls[1].reason).toBe('independent');
    });

    test('fences graph mutation while a nested admission waits for its pause receipt', async () => {
        const sent = Promise.withResolvers(), receipt = Promise.withResolvers();
        const f = controlled(async args => {
            args._abortController.pause('before task');
            const scope = args._parseClosure('/pass child').scope;
            scope.letVariable('value', 'before');
            const work = args._executeSubcommand('/pass child', scope);
            scope.setVariable('value', 'after');
            await work;
        }, operation => { if (operation === 'slash.control') { sent.resolve(); return receipt.promise; } });
        const execution = start(f, '/control');
        await sent.promise;
        receipt.resolve({ sequence: 1, paused: true });
        await expect(execution).rejects.toThrow(/changed while a nested call waited for native control/);
        expect(callsOf(f, 'slash.control')).toHaveLength(1);
        expect(callsOf(f, 'slash.call')).toHaveLength(0);
        expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });
});

describe('source chat-input execution lifecycle', () => {
    function chatFixture(options = {}) {
        const { document, window } = parseHTML('<html><body><div id="form_sheld"><form id="send_form"><textarea id="send_textarea">Retained draft</textarea><button type="button" id="script_pause">Pause</button><button type="button" id="script_stop">Stop</button></form></div></body></html>');
        const f = fixture({ document, HTMLTextAreaElement: window.HTMLTextAreaElement, ...options });
        f.input = document.getElementById('send_textarea'); f.form = document.getElementById('form_sheld');
        return f;
    }
    test('QuickReply chat-input admission blocks direct reentry and clears the promoted draft exactly once', async () => {
        const entered = Promise.withResolvers(), release = Promise.withResolvers(), events = [];
        const clear = callback('clear', 'composer', undefined, { composerId: 'input', action: 'clear', revision: 2 });
        const f = chatFixture({ replies: [
            callback('open', 'composer', undefined, { composerId: 'input', action: 'open' }),
            callback('begin', 'chat-input', undefined, { action: 'begin', revision: 1 }),
            clear, clear,
            callback('end', 'chat-input', undefined, { action: 'end', revision: 3 }),
            { state: 'done', result: '', ...graph(4) },
        ], onRequest(operation, args) {
            if (operation === 'slash.ack' && args.callbackId === 'clear') { entered.resolve(); return release.promise; }
        } });
        f.input.value = '/pass promoted';
        f.form.addEventListener('input', event => events.push([event.target.value, event.bubbles]));
        const pending = start(f, '/run Promoted.go');
        await entered.promise;
        expect(f.bridge.isExecutingCommandsFromChatInput).toBe(true);
        expect(f.form.classList.contains('isExecutingCommandsFromChatInput')).toBe(true);
        expect(f.bridge.commandsFromChatInputAbortController).toBeInstanceOf(f.host.SlashCommandAbortController);
        await expect(f.bridge.executeSlashCommandsOnChatInput('/pass nested')).resolves.toBeNull();
        release.resolve({ acknowledged: true, revision: 3 });
        await expect(pending).resolves.toBe('');
        expect(events).toEqual([['', true]]);
        expect(callsOf(f, 'slash.start')).toHaveLength(1);
        expect(f.bridge.commandsFromChatInputAbortController).toBeNull();
        expect(f.form.classList.contains('script_success')).toBe(true);
    });
    test('a busy source input suppresses QuickReply scripts and literal sends without asking for consent', async () => {
        const f = chatFixture({ replies: [
            callback('begin', 'chat-input', undefined, { action: 'begin' }),
            callback('open', 'composer', undefined, { composerId: 'draft', action: 'open', revision: 1 }),
            callback('send', 'composer', undefined, { composerId: 'draft', action: 'send', text: 'Retained draft', revision: 2 }),
            { state: 'done', result: '', ...graph(3) },
        ] });
        await f.bridge.executeSlashCommandsOnChatInput('/qr 0 | /run Named.plain');
        expect(callsOf(f, 'slash.ack').map(call => call.args.result)).toEqual([false, { opened: true }, { sent: false }]);
        expect(callsOf(f, 'composer.send')).toEqual([]);
        expect(f.input.value).toBe('Retained draft');
    });
    test('stopping a QuickReply cancels its parent admission and releases paused controls', async () => {
        const entered = Promise.withResolvers();
        const f = chatFixture({ replies: [callback('begin', 'chat-input', undefined, { action: 'begin' })], onRequest(operation) {
            if (operation === 'slash.ack') entered.resolve();
        } });
        const pending = start(f, '/qr 0');
        await entered.promise;
        f.window.document.getElementById('script_pause').click();
        await jest.advanceTimersByTimeAsync(0);
        expect(callsOf(f, 'slash.control')[0].args.action).toBe('pause');
        f.window.document.getElementById('script_stop').click();
        await expect(pending).rejects.toThrow(/aborted/);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
        expect(f.form.classList.contains('script_aborted')).toBe(true);
        expect(f.form.classList.contains('script_paused')).toBe(false);
        expect(f.bridge.isExecutingCommandsFromChatInput).toBe(false);
        expect(f.input.value).toBe('Retained draft');
    });
    test.each([
        { type: 'parser', line: 0, column: 2, hint: '/broken <literal>' },
        { type: 'execution', line: 2.5, column: 0, hint: '/fail <literal>' },
        { type: 'execution' },
    ])('preserves private terminal $type metadata through cancel and awaits chat presentation before cleanup', async diagnostic => {
        const entered = Promise.withResolvers(), presented = Promise.withResolvers();
        const executionError = jest.fn(() => { entered.resolve(); return presented.promise; }), executionDiagnostic = jest.fn();
        const f = chatFixture({ executionError, executionDiagnostic, replies: [{ state: 'error', error: { message: 'Literal <failure>', diagnostic } }] });
        const pending = f.bridge.executeSlashCommandsOnChatInput('/fail');
        await entered.promise;
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
        expect(executionError).toHaveBeenCalledTimes(1);
        const [error, trusted] = executionError.mock.calls[0];
        expect(error).toBeInstanceOf(Error); expect(error.message).toBe('Literal <failure>');
        expect(error).not.toHaveProperty('diagnostic'); expect(trusted).toEqual(diagnostic); expect(trusted).not.toBe(diagnostic);
        expect(f.bridge.isExecutingCommandsFromChatInput).toBe(true);
        expect(f.form.classList.contains('isExecutingCommandsFromChatInput')).toBe(true);
        expect(f.form.classList.contains('script_error')).toBe(true); expect(f.form.classList.contains('script_success')).toBe(false);
        presented.resolve();
        const result = await pending;
        const { SlashCommandClosureResult: Result } = f.modules['/scripts/slash-commands/SlashCommandClosureResult.js'];
        expect(result).toBeInstanceOf(Result);
        expect(result).toStrictEqual(Object.assign(new Result(), { isError: true, errorMessage: 'Literal <failure>' }));
        expect(Object.keys(result)).toEqual(Object.keys(new Result()));
        expect(executionDiagnostic).not.toHaveBeenCalled(); expect(callsOf(f, 'slash.ack')).toEqual([]);
        expect(callsOf(f, 'slash.start')).toHaveLength(1); expect(callsOf(f, 'slash.poll')).toHaveLength(1);
        expect(callsOf(f, 'slash.start')[0].args).toMatchObject({ handleParserErrors: true, handleExecutionErrors: false });
        expect(f.bridge.isExecutingCommandsFromChatInput).toBe(false); expect(f.bridge.commandsFromChatInputAbortController).toBeNull();
        expect(f.form.classList.contains('isExecutingCommandsFromChatInput')).toBe(false);
        expect(f.form.classList.contains('script_error')).toBe(true);
        await jest.advanceTimersByTimeAsync(1250);
        expect(f.form.classList.contains('script_error')).toBe(false);
    });

    test('retains the complete combined terminal UTF-8 budget without truncation', async () => {
        const message = '😀'.repeat(8192), diagnostic = { type: 'execution', line: 0, column: 0, hint: 'a'.repeat(32768) };
        const executionError = jest.fn();
        const f = chatFixture({ executionError, replies: [{ state: 'error', error: { message, diagnostic } }] });
        await expect(f.bridge.executeSlashCommandsOnChatInput('/fail')).resolves.toMatchObject({ isError: true, errorMessage: message });
        expect(executionError).toHaveBeenCalledWith(expect.objectContaining({ message }), diagnostic);
    });

    test.each(['missing', 'non-function', 'throw', 'reject', 'throw undefined', 'reject undefined'])('rejects a %s terminal UI consumer while cleaning chat controls', async failure => {
        const executionError = failure === 'missing' ? undefined : failure === 'non-function' ? true : jest.fn(() => {
            if (failure === 'throw') throw Error('toast failed');
            if (failure === 'throw undefined') throw undefined;
            return Promise.reject(failure === 'reject undefined' ? undefined : Error('toast failed'));
        });
        const executionDiagnostic = jest.fn(), chatInputState = jest.fn();
        const f = chatFixture({ executionError, executionDiagnostic, chatInputState, replies: [{ state: 'error', error: { message: 'native failed', diagnostic: { type: 'execution', line: 0, column: 1 } } }] });
        const outcome = await f.bridge.executeSlashCommandsOnChatInput('/fail').then(value => ({ resolved: value }), error => ({ rejected: error }));
        expect(outcome).toHaveProperty('rejected'); expect(outcome).not.toHaveProperty('resolved');
        if (failure !== 'throw undefined' && failure !== 'reject undefined') expect(outcome.rejected.message).toMatch(/UI consumer|toast failed/);
        expect(f.bridge.isExecutingCommandsFromChatInput).toBe(false); expect(f.bridge.commandsFromChatInputAbortController).toBeNull();
        expect(f.form.classList.contains('isExecutingCommandsFromChatInput')).toBe(false);
        expect(f.form.classList.contains('script_error')).toBe(true); expect(f.form.classList.contains('script_success')).toBe(false);
        expect(chatInputState).toHaveBeenLastCalledWith(false, null); expect(executionDiagnostic).not.toHaveBeenCalled();
        expect(callsOf(f, 'slash.ack')).toEqual([]); expect(callsOf(f, 'slash.start')).toHaveLength(1); expect(callsOf(f, 'slash.poll')).toHaveLength(1);
        await jest.advanceTimersByTimeAsync(1250); expect(f.form.classList.contains('script_error')).toBe(false);
    });

    test('rejects malformed terminal metadata rather than claiming chat presentation', async () => {
        const executionError = jest.fn();
        const f = chatFixture({ executionError, replies: [{ state: 'error', error: { message: 'bad', diagnostic: { type: 'execution', hint: '\0' } } }] });
        await expect(f.bridge.executeSlashCommandsOnChatInput('/fail')).rejects.toThrow(/diagnostic/);
        expect(executionError).not.toHaveBeenCalled(); expect(f.bridge.isExecutingCommandsFromChatInput).toBe(false);
        expect(f.form.classList.contains('isExecutingCommandsFromChatInput')).toBe(false); expect(f.form.classList.contains('script_success')).toBe(false);
    });

    test.each(['stop', 'dispose', 'approval lost'])('suppresses late terminal diagnostic UI after %s', async action => {
        const entered = Promise.withResolvers(), released = Promise.withResolvers();
        const executionError = jest.fn(), executionDiagnostic = jest.fn();
        const f = chatFixture({ executionError, executionDiagnostic, onRequest(operation) { if (operation === 'slash.poll') { entered.resolve(); return released.promise; } } });
        const pending = f.bridge.executeSlashCommandsOnChatInput('/fail'); await entered.promise;
        if (action === 'stop') f.bridge.stopScriptExecution();
        else if (action === 'dispose') f.bridge.dispose();
        else f.host.enabled = false;
        released.resolve({ state: 'error', error: { message: 'late failure', diagnostic: { type: 'execution', line: 0, column: 0 } } });
        await expect(pending).resolves.toMatchObject({ isError: true, isAborted: false, pipe: undefined, abortReason: undefined });
        expect(executionError).not.toHaveBeenCalled(); expect(executionDiagnostic).not.toHaveBeenCalled();
        expect(f.bridge.isExecutingCommandsFromChatInput).toBe(false); expect(f.form.classList.contains('isExecutingCommandsFromChatInput')).toBe(false);
    });

    test('does not trust public Error diagnostic properties or retain metadata for an unrelated owner failure', async () => {
        const diagnostic = { type: 'execution', line: 0, column: 0 }, executionError = jest.fn();
        const f = chatFixture({ executionError, replies: [{ state: 'error', error: { message: 'native', diagnostic } }, { state: 'error', error: { message: 'owner changed', code: 'OWNER_CHANGED' } }] });
        await f.bridge.executeSlashCommandsOnChatInput('/fail');
        await f.bridge.executeSlashCommandsOnChatInput('/fail');
        expect(executionError.mock.calls[0][1]).toEqual(diagnostic); expect(executionError.mock.calls[1][1]).toBeUndefined();
        const forged = Error('forged'); forged.diagnostic = diagnostic;
        f.host.beforeStart = () => { throw forged; };
        await f.bridge.executeSlashCommandsOnChatInput('/fail');
        expect(executionError.mock.calls[2][1]).toBeUndefined();
    });

    test('presents handled callback diagnostics once without a second terminal toast', async () => {
        const executionError = jest.fn(), executionDiagnostic = jest.fn();
        const observation = callback('handled-parser', 'diagnostic', undefined, { message: 'parser failure', diagnostic: { type: 'parser', line: 0, column: 0 } });
        const f = chatFixture({ executionError, executionDiagnostic, replies: [observation, observation, { state: 'done', result: encodedResult(), ...graph(1) }] });
        const result = await f.bridge.executeSlashCommandsOnChatInput('/broken');
        expect(result).toStrictEqual(new f.modules['/scripts/slash-commands/SlashCommandClosureResult.js'].SlashCommandClosureResult());
        expect(executionDiagnostic).toHaveBeenCalledTimes(1); expect(executionError).not.toHaveBeenCalled(); expect(callsOf(f, 'slash.ack')).toHaveLength(1);
    });

    test('visibly rejects chat-input execution when the Source result constructor is unbound', async () => {
        const f = chatFixture();
        delete f.host.SlashCommandClosureResult;
        await expect(f.bridge.executeSlashCommandsOnChatInput('/pass text')).rejects.toThrow('SlashCommandClosureResult constructor is unavailable');
        expect(f.calls).toEqual([]);
        expect(f.bridge.isExecutingCommandsFromChatInput).toBe(false);
        expect(f.form.classList.contains('script_success')).toBe(false);
    });

    test.each(['missing', 'throw', 'reject', 'lost ACK'])('does not replace a handled diagnostic %s failure with a duplicate chat toast or success result', async failure => {
        const executionError = jest.fn(), executionDiagnostic = failure === 'missing' ? undefined : jest.fn(() => {
            if (failure === 'throw') throw Error('toast failed');
            if (failure === 'reject') return Promise.reject(Error('toast failed'));
        });
        const f = chatFixture({ executionError, executionDiagnostic, replies: [callback('handled-failed', 'diagnostic', undefined, { message: 'handled', diagnostic: { type: 'parser' } })],
            onRequest(operation) { if (failure === 'lost ACK' && operation === 'slash.ack') throw Error('ACK lost'); } });
        await expect(f.bridge.executeSlashCommandsOnChatInput('/broken')).rejects.toThrow(/UI consumer|toast failed|ACK lost/);
        if (executionDiagnostic) expect(executionDiagnostic).toHaveBeenCalledTimes(1);
        expect(executionError).not.toHaveBeenCalled();
        expect(f.bridge.isExecutingCommandsFromChatInput).toBe(false); expect(f.form.classList.contains('isExecutingCommandsFromChatInput')).toBe(false);
        expect(f.form.classList.contains('script_error')).toBe(true); expect(f.form.classList.contains('script_success')).toBe(false);
    });

    test('forwards the caller scope through chat-input admission and synchronizes native mutations into that same instance', async () => {
        let initial;
        const f = chatFixture({ onRequest(operation, args) {
            if (operation === 'slash.start') initial = args.initialScope;
            if (operation === 'slash.poll') {
                initial.scopes.find(scope => scope.id === initial.root).variables.counter = 7;
                return { state: 'done', result: { pipe: '7' }, revision: 1, scopes: initial.scopes, closures: [] };
            }
        } });
        const scope = new f.modules['/scripts/slash-commands/SlashCommandScope.js'].SlashCommandScope(); scope.letVariable('counter', 1);
        await expect(f.bridge.executeSlashCommandsOnChatInput('/setvar key=counter 7', { scope, parserFlags: { 1: true } })).resolves.toEqual({ pipe: '7' });
        expect(scope.getVariable('counter')).toBe(7); expect(callsOf(f, 'slash.start')[0].args).toMatchObject({ initialScope: { revision: 0, closures: [] }, parserFlags: { 1: true } });
        expect(f.form.classList.contains('script_success')).toBe(true);
    });
    test('clears with a bubbling input event, owns one execution and retains final progress until delayed cleanup', async () => {
        const entered = Promise.withResolvers(), released = Promise.withResolvers();
        const f = chatFixture({ onRequest(operation) { if (operation === 'slash.poll') { entered.resolve(); return released.promise; } } });
        const events = [];
        f.form.addEventListener('input', event => events.push([event.target.value, event.bubbles]));
        const pending = f.bridge.executeSlashCommandsOnChatInput('/pass result', { clearChatInput: true });
        await entered.promise;
        expect(events).toEqual([['', true]]); expect(f.input.value).toBe('');
        expect(f.bridge.isExecutingCommandsFromChatInput).toBe(true);
        expect(f.form.classList.contains('isExecutingCommandsFromChatInput')).toBe(true);
        await expect(f.bridge.executeSlashCommandsOnChatInput('/pass duplicate')).resolves.toBeNull();
        released.resolve({ state: 'done', result: { pipe: 'result', isError: false }, progress: { sequence: 2, done: 1, total: 1 } });
        await expect(pending).resolves.toEqual({ pipe: 'result', isError: false });
        expect(callsOf(f, 'slash.start')).toHaveLength(1);
        expect(f.bridge.isExecutingCommandsFromChatInput).toBe(false); expect(f.bridge.commandsFromChatInputAbortController).toBeNull();
        expect(f.form.classList.contains('script_success')).toBe(true);
        expect(f.form.classList.contains('isExecutingCommandsFromChatInput')).toBe(false);
        expect(f.input.style.getPropertyValue('--prog')).toBe('100%');
        await jest.advanceTimersByTimeAsync(1000); expect(f.input.style.getPropertyValue('--progDone')).toBe('1');
        await jest.advanceTimersByTimeAsync(250); expect(f.input.style.getPropertyValue('--prog')).toBe('0%');
        expect(f.form.classList.contains('script_success')).toBe(false);
    });
    test('real pause/resume buttons serialize native controls and stop releases ownership without replay', async () => {
        const entered = Promise.withResolvers(), released = Promise.withResolvers();
        const f = chatFixture({ onRequest(operation) { if (operation === 'slash.poll') { entered.resolve(); return released.promise; } } });
        const pending = f.bridge.executeSlashCommandsOnChatInput('/pass pending');
        await entered.promise;
        const controller = f.bridge.commandsFromChatInputAbortController;
        f.window.document.getElementById('script_pause').click(); await jest.advanceTimersByTimeAsync(0);
        expect(controller.signal.paused).toBe(true); expect(f.form.classList.contains('script_paused')).toBe(true);
        f.window.document.getElementById('script_pause').click(); await jest.advanceTimersByTimeAsync(0);
        expect(controller.signal.paused).toBe(false); expect(f.form.classList.contains('script_paused')).toBe(false);
        expect(callsOf(f, 'slash.control').map(call => [call.args.sequence, call.args.action, call.args.reason])).toEqual([[1, 'pause', 'Clicked pause button'], [2, 'continue', 'Clicked pause button']]);
        f.window.document.getElementById('script_stop').click();
        await expect(pending).resolves.toMatchObject({ isError: true, isAborted: false, pipe: undefined, abortReason: undefined });
        expect(f.input.value).toBe('Retained draft'); expect(f.form.classList.contains('script_aborted')).toBe(true);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1); expect(callsOf(f, 'slash.start')).toHaveLength(1);
        released.resolve({ state: 'done', result: { pipe: 'late' } }); await jest.advanceTimersByTimeAsync(0);
        expect(f.form.classList.contains('script_success')).toBe(false); expect(() => controller.pause()).toThrow();
    });
    test('queues a pause until the single start admission responds and can stop before dispatch', async () => {
        const entered = Promise.withResolvers(), admission = Promise.withResolvers();
        const f = chatFixture({ onRequest(operation) { if (operation === 'slash.start') { entered.resolve(); return admission.promise; } } });
        const pending = f.bridge.executeSlashCommandsOnChatInput('/pass waiting'); await entered.promise;
        f.bridge.pauseScriptExecution(); await jest.advanceTimersByTimeAsync(0);
        expect(callsOf(f, 'slash.control')).toHaveLength(0);
        admission.resolve({ state: 'pending' }); await jest.advanceTimersByTimeAsync(0);
        expect(callsOf(f, 'slash.control')).toHaveLength(1);
        f.bridge.stopScriptExecution(); await expect(pending).resolves.toMatchObject({ isError: true, isAborted: false, abortReason: undefined });
        const delayed = Promise.withResolvers(), before = chatFixture({ beforeStart: () => delayed.promise });
        const notDispatched = before.bridge.executeSlashCommandsOnChatInput('/pass never');
        before.bridge.stopScriptExecution(); await expect(notDispatched).resolves.toMatchObject({ isError: true, isAborted: false, abortReason: undefined });
        expect(before.calls).toEqual([]); delayed.resolve(); await jest.advanceTimersByTimeAsync(0); expect(before.calls).toEqual([]);
    });
    test('disposal cancels a pending chat execution and removes timers and control listeners', async () => {
        const entered = Promise.withResolvers();
        const f = chatFixture({ onRequest(operation) { if (operation === 'slash.poll') { entered.resolve(); return new Promise(() => {}); } } });
        const pending = f.bridge.executeSlashCommandsOnChatInput('/pass pending'); await entered.promise;
        f.bridge.dispose(); await expect(pending).resolves.toMatchObject({ isError: true, errorMessage: expect.stringContaining('disposed') });
        expect(jest.getTimerCount()).toBe(0);
        f.window.document.getElementById('script_pause').click(); expect(callsOf(f, 'slash.control')).toHaveLength(0);
    });
    test('empty input does not dispatch and rejected scopes are visible errors, not ignored options', async () => {
        const f = chatFixture();
        await expect(f.bridge.executeSlashCommandsOnChatInput('')).resolves.toBeNull(); expect(f.calls).toEqual([]);
        await expect(f.bridge.executeSlashCommandsOnChatInput('/pass text', { scope: {} })).resolves.toMatchObject({ isError: true, errorMessage: expect.stringContaining('scope') });
        await expect(start(f, '/pass text', { scope: {} })).rejects.toThrow('scope'); expect(f.calls).toEqual([]);
    });
    test.each(['', undefined, null, false, 0, -0, 0n, NaN])('falsy chat input (%#) clears only the requested draft without dispatching or adopting a scope', async command => {
        const f = chatFixture();
        f.input.value = 'Draft';
        await expect(f.bridge.executeSlashCommandsOnChatInput(command, { clearChatInput: true, scope: {}, source: {} })).resolves.toBeNull();
        expect(f.input.value).toBe(''); expect(f.calls).toEqual([]);
        expect(f.form.classList.contains('script_success')).toBe(true);
        expect(f.form.classList.contains('script_error')).toBe(false);
    });
    test('null chat-input options use the source defaults', async () => {
        const f = chatFixture({ replies: [{ state: 'done', result: { pipe: 'default' } }] });
        await expect(f.bridge.executeSlashCommandsOnChatInput('/pass default', null)).resolves.toEqual({ pipe: 'default' });
    });
    test('a previous cleanup never clears an active replacement execution', async () => {
        const entered = Promise.withResolvers(); let count = 0;
        const f = chatFixture({ onRequest(operation) { if (operation === 'slash.poll') {
            if (count++ === 0) return { state: 'done', result: { pipe: 'first' }, progress: { sequence: 1, done: 1, total: 1 } };
            entered.resolve(); return new Promise(() => {});
        } } });
        await f.bridge.executeSlashCommandsOnChatInput('/pass first');
        const pending = f.bridge.executeSlashCommandsOnChatInput('/pass second'); await entered.promise;
        await jest.advanceTimersByTimeAsync(1250);
        expect(f.input.style.getPropertyValue('--progDone')).toBe('0'); expect(f.form.classList.contains('isExecutingCommandsFromChatInput')).toBe(true);
        f.bridge.stopScriptExecution(); await pending;
    });
});

describe('native progress observations', () => {
    test('delivers only new coalesced progress before callbacks and terminal result', async () => {
        const progress = jest.fn(), seen = [];
        const f = fixture({ replies: [
            { state: 'pending', progress: { sequence: 1, done: 0, total: 2 } },
            { state: 'pending', progress: { sequence: 1, done: 0, total: 2 } },
            { state: 'done', result: { pipe: 'done' }, progress: { sequence: 4, done: 2, total: 2 } },
        ] });
        const pending = start(f, '/pass a | /pass done', { onProgress: (done, total) => { seen.push([done, total]); progress(); } });
        await jest.advanceTimersByTimeAsync(100); await expect(pending).resolves.toEqual({ pipe: 'done' });
        expect(seen).toEqual([[0, 2], [2, 2]]); expect(progress).toHaveBeenCalledTimes(2);
    });
    test('cancels when the source progress callback throws instead of continuing unseen writes', async () => {
        const f = fixture({ replies: [{ state: 'pending', progress: { sequence: 1, done: 0, total: 1 } }] });
        await expect(start(f, '/pass data', { onProgress() { throw new Error('source progress failed'); } })).rejects.toThrow('source progress failed');
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1); expect(callsOf(f, 'slash.start')).toHaveLength(1);
    });
    test.each([null, { sequence: 0, done: 0, total: 1 }, { sequence: 1, done: -1, total: 1 }, { sequence: 1, done: 0, total: '1' }, { sequence: 1, done: 0, total: Infinity }])('cancels malformed telemetry without a replay (%#)', async progress => {
        const f = fixture({ replies: [{ state: 'done', result: { pipe: 'untrusted' }, progress }] });
        await expect(start(f, '/pass data')).rejects.toThrow('progress observation');
        expect(callsOf(f, 'slash.start')).toHaveLength(1); expect(callsOf(f, 'slash.cancel')).toHaveLength(1);
    });
});

describe('caller-owned source Slash controller lifecycle', () => {
    function controller(f) { return new f.host.SlashCommandAbortController(); }

    test('cancels without skipping a caller abort listener registered after host admission', async () => {
        const admitted = Promise.withResolvers(), released = Promise.withResolvers();
        const f = fixture({ onRequest: async operation => {
            if (operation === 'slash.start') { admitted.resolve(); await released.promise; return { state: 'pending' }; }
        } });
        const external = controller(f), removed = jest.spyOn(external, 'removeEventListener');
        const pending = start(f, '/native', { abortController: external }); await admitted.promise;
        const later = jest.fn(); external.addEventListener('abort', later);
        external.abort('caller stopped');
        expect(later).toHaveBeenCalledTimes(1);
        await expect(pending).rejects.toThrow(/aborted/);
        expect(removed).toHaveBeenCalledTimes(3);
        external.abort('local only'); external.continue('local only');
        expect(later).toHaveBeenCalledTimes(2);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1); expect(callsOf(f, 'slash.control')).toHaveLength(0);
        released.resolve();
    });

    test.each(['before admission', 'while admission is pending'])('rechecks an aborted signal when an earlier source listener throws (%s)', async phase => {
        const entered = Promise.withResolvers(), released = Promise.withResolvers(), failure = Error('earlier caller listener failed');
        const f = fixture({
            beforeStart: phase === 'before admission' ? async () => { entered.resolve(); await released.promise; } : undefined,
            onRequest: async operation => { if (operation === 'slash.start') { entered.resolve(); await released.promise; return { state: 'pending' }; } },
        });
        const external = controller(f); external.addEventListener('abort', () => { throw failure; });
        const pending = start(f, '/native', { abortController: external }); await entered.promise;
        expect(() => external.abort('already aborted')).toThrow(failure);
        released.resolve(); await expect(pending).rejects.toThrow(/aborted/);
        expect(callsOf(f, 'slash.start')).toHaveLength(phase === 'before admission' ? 0 : 1);
        expect(callsOf(f, 'slash.cancel')).toHaveLength(phase === 'before admission' ? 0 : 1);
        expect(callsOf(f, 'slash.poll')).toHaveLength(0); expect(callsOf(f, 'slash.ack')).toHaveLength(0);
        expect(external.listeners.abort).toHaveLength(1);
    });

    test('preserves caller controller identity and drains its pause/continue before callback ACK', async () => {
        const entered = Promise.withResolvers(), release = Promise.withResolvers(), observed = new Set();
        let external;
        const f = fixture({ commands: { owned: { name: 'owned', callback: async args => {
            entered.resolve(args._abortController);
            args._abortController.pause('caller callback paused');
            await release.promise;
            external.continue('caller callback continued'); return 'owned';
        } } }, onRequest(operation, args, calls) {
            if (operation !== 'slash.poll') return;
            if (observed.has(args.invocationId)) return { state: 'done', result: { pipe: 'owned' } };
            observed.add(args.invocationId);
            return callback('owned-callback', 'command', { _abortController: { __browserSlash: 'abortController', aborted: false, paused: false } }, {
                commandId: calls.find(call => call.operation === 'slash.start').args.commands[0].commandId, value: '',
            });
        } });
        external = controller(f); const removed = jest.spyOn(external, 'removeEventListener');
        const pending = start(f, '/owned', { abortController: external });
        const received = await entered.promise; expect(received).toBe(external); expect(external.signal.paused).toBe(true); release.resolve();
        await expect(pending).resolves.toEqual({ pipe: 'owned' });
        expect(callsOf(f, 'slash.control').map(call => [call.args.sequence, call.args.action, call.args.reason])).toEqual([[1, 'pause', 'caller callback paused'], [2, 'continue', 'caller callback continued']]);
        expect(f.calls.findIndex(call => call.operation === 'slash.ack')).toBeGreaterThan(f.calls.findLastIndex(call => call.operation === 'slash.control'));
        expect(removed.mock.calls.map(args => args[0])).toEqual(['abort', 'pause', 'continue']);
        external.pause(); external.continue(); external.abort();
        expect(callsOf(f, 'slash.control')).toHaveLength(2); expect(callsOf(f, 'slash.cancel')).toHaveLength(0);
    });

    test('captures initial pause after beforeStart without dispatching a pre-admission control', async () => {
        const before = Promise.withResolvers();
        const f = fixture({ beforeStart: () => before.promise, replies: [{ state: 'done', result: { pipe: 'resumed' } }] });
        const external = controller(f), pending = start(f, '/pass resumed', { abortController: external });
        external.pause('wait before first command'); expect(f.calls).toEqual([]);
        before.resolve(); await expect(pending).resolves.toEqual({ pipe: 'resumed' });
        expect(callsOf(f, 'slash.start')[0].args.controllerState).toEqual({ paused: true, reason: 'wait before first command' });
        expect(callsOf(f, 'slash.control')).toHaveLength(0);
    });

    test('serializes a controller transition made while the start response is pending', async () => {
        const started = Promise.withResolvers(), admitted = Promise.withResolvers();
        const f = fixture({ replies: [{ state: 'done', result: 'resumed' }], onRequest(operation) {
            if (operation === 'slash.start') { started.resolve(); return admitted.promise; }
        } });
        const external = controller(f), pending = start(f, '/pass resumed', { abortController: external });
        await started.promise; external.pause('during admission'); external.continue('resume admission');
        expect(callsOf(f, 'slash.control')).toHaveLength(0); admitted.resolve({ state: 'pending' });
        await expect(pending).resolves.toBe('resumed');
        expect(callsOf(f, 'slash.control').map(call => call.args.action)).toEqual(['pause', 'continue']);
    });

    test.each(['abort', 'dispose'])('%s removes external listeners and prevents a late native continuation', async mode => {
        const entered = Promise.withResolvers();
        const f = fixture({ onRequest(operation) { if (operation === 'slash.poll') { entered.resolve(); return new Promise(() => {}); } } });
        const external = controller(f), removed = jest.spyOn(external, 'removeEventListener');
        const pending = start(f, '/pass stopped', { abortController: external }); await entered.promise;
        if (mode === 'abort') external.abort('caller stopped'); else f.bridge.dispose();
        await expect(pending).rejects.toThrow(/aborted|disposed/);
        external.continue('late'); external.pause('late');
        expect(callsOf(f, 'slash.cancel')).toHaveLength(1); expect(callsOf(f, 'slash.control')).toHaveLength(0);
        expect(removed).toHaveBeenCalledTimes(3);
        expect(removed.mock.calls.map(args => args[0])).toEqual(expect.arrayContaining(['abort', 'pause', 'continue']));
    });

    test.each(['x'.repeat(4097), 'bad\0reason'])('rejects invalid initial pause reason before admission (%#)', async reason => {
        const f = fixture(), external = controller(f), removed = jest.spyOn(external, 'removeEventListener');
        external.pause(reason);
        await expect(start(f, '/pass no-write', { abortController: external })).rejects.toThrow('Initial Slash pause reason');
        expect(f.calls).toEqual([]); expect(removed.mock.calls.map(args => args[0])).toEqual(['abort', 'pause', 'continue']);
    });

    test('matches source empty-input no-op and null-option defaults without inventing an admission', async () => {
        const f = fixture({ replies: [{ state: 'done', result: { pipe: 'default' } }] });
        await expect(start(f, '', { scope: {} })).resolves.toBeNull(); expect(f.calls).toEqual([]);
        await expect(start(f, '/pass default', null)).resolves.toEqual({ pipe: 'default' });
        f.bridge.dispose(); await expect(start(f, '')).resolves.toBeNull(); expect(callsOf(f, 'slash.start')).toHaveLength(1);
    });
    test.each(['', undefined, null, false, 0, -0, 0n, NaN])('source falsy no-op (%#) precedes permission, option validation and disposal checks', async command => {
        for (const enabled of [false, true]) {
            const f = fixture({ enabled });
            delete f.host.SlashCommandClosureResult;
            await expect(start(f, command, { scope: {}, source: {} })).resolves.toBeNull();
            f.bridge.dispose();
            await expect(start(f, command, Symbol('invalid options'))).resolves.toBeNull();
            expect(f.calls).toEqual([]);
        }
    });
});

describe('managed source updateList transport', () => {
    const argsFor = () => ({ kind: 'chat-completion', name: 'Memory only', expectedRevision: null, expectedActiveRevision: 'active-r1', catalog: [], preset: { temperature: 0.61 }, revisions: [] });
    test('detaches memory-only input and requires native retirement', async () => {
        const f = fixture({ replies: [{ state: 'done', result: true, requiresReview: true }] }), args = argsFor();
        const pending = f.bridge.updateSourcePresetList(args); args.preset.temperature = 0.01;
        await expect(pending).resolves.toBe(true);
        expect(callsOf(f, 'presets.mutate')[0].args).toMatchObject({ action: 'update-list-source', preset: { temperature: 0.61 }, expectedRevision: null });
        expect(f.bridge.isActive()).toBe(false);
    });
    test.each([{ state: 'done', result: true }, { state: 'done', result: false, requiresReview: true }])('rejects unverified native memory selection %#', async reply => {
        const f = fixture({ replies: [reply] }); await expect(f.bridge.updateSourcePresetList(argsFor())).rejects.toThrow('retirement receipt'); expect(callsOf(f, 'presets.mutate')).toHaveLength(1);
    });
    test('rejects private incoming data without invoking native mutation', async () => {
        const f = fixture(), args = argsFor(); args.preset.api_key = 'private';
        await expect(f.bridge.updateSourcePresetList(args)).rejects.toThrow(); expect(f.calls).toEqual([]);
    });
});
