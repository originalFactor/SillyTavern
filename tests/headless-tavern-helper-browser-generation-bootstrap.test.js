import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createWorldInfoGraphCodec } from '../dist/src/headless/world-info-runtime/callback-graph.js';
import { WorldInfoTimedEffects } from '../dist/src/headless/world-info-runtime/compat/engine.js';
import { createNativeFunctionToolRegistry } from '../dist/src/headless/tavern-helper-function-tools.js';

const source = fs.readFileSync(new URL('../src/headless/tavern-helper-browser-generation-bootstrap.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const implementation = {};
new Function('exports', outputText)(implementation);
const { installBrowserGeneration } = implementation;
const promptSource = fs.readFileSync(new URL('../src/headless/tavern-helper-browser-prompts-bootstrap.ts', import.meta.url), 'utf8');
const promptImplementation = {};
new Function('exports', ts.transpileModule(promptSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(promptImplementation);
const { installBrowserPromptInjection } = promptImplementation;
const worldInfoImplementation = {};
new Function('exports', ts.transpileModule(fs.readFileSync(new URL('../src/headless/tavern-helper-browser-world-info-bootstrap.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(worldInfoImplementation);
const { installBrowserWorldInfo } = worldInfoImplementation;
const scriptImplementation = {};
new Function('exports', ts.transpileModule(fs.readFileSync(new URL('../src/headless/extension-runtime/script.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(scriptImplementation);
const cleanupImplementation = {}, compatibilityImplementation = {}, regexImplementation = {};
for (const [name, target] of [['cleanup', cleanupImplementation], ['compatibility', compatibilityImplementation], ['regex', regexImplementation]]) {
    new Function('exports', ts.transpileModule(fs.readFileSync(new URL(`../src/headless/extension-runtime/${name}.ts`, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(target);
}
let fixtures;

function fixture({ functionTools, enabled = true, proxyPresetNames = ['Named'], replies = [], onEmit, onRequest, onPromptRequest, promptCallbacks = [], collectExtensionPrompts, beforeAdmission, getEphemeralStoppingStrings, flushEphemeralStoppingStrings, readIgnoredMessages, helper = { preserved: true }, setupWindow, sourceEnabled = true, mainApi = 'openai', substitute = value => value, stoppingStrings = [], getStoppingStrings = jest.fn(() => stoppingStrings.slice()), cleanUpMessage = jest.fn(({ getMessage }) => getMessage.trim()), sourceFlush = jest.fn(async () => {}), processReasoning = jest.fn(), trimToEndSentence = jest.fn(text => text), removeReasoningFromString = jest.fn(text => text), processCommands, takeInput, commitInput, writeImpersonateInput, stream, publishOrdinaryTranscript, shouldAutoContinue, prepareGroupUserInput, showEmptyGroupMessage, publishGroupUserMessage, onActivateSendButtons } = {}) {
    const listeners = new Map(), sourceListeners = new Set(), calls = [], events = [], diagnostics = [], activeChanges = [], groupActiveChanges = [], macroInputs = [];
    const worldListeners = new Map();
    const groupCharacters = [];
    let managedActive = false, sourceGroupActive = false;
    const quietSignals = [];
    const controlCalls = [];
    const window = { TavernHelper: helper, crypto: { randomUUID }, addEventListener(name, listener) { listeners.set(name, listener); } };
    let promptSequence = 0;
    let callbackIdentity;
    const withCallback = jest.fn(async (identity, run, refresh) => {
        expect(typeof refresh).toBe('boolean');
        callbackIdentity = identity;
        try {
            await run();
        } finally {
            callbackIdentity = undefined;
        }
    });
    const request = jest.fn(async (operation, args) => {
        calls.push({ operation, args: structuredClone(args) });
        if (operation.startsWith('generation.prompts.') && onPromptRequest) {
            const reply = await onPromptRequest(operation, args);
            if (reply !== undefined) return reply;
        }
        if (operation === 'generation.prompts.poll') return { sequence: promptSequence, callbacks: promptCallbacks.slice(), releases: [] };
        if (operation.startsWith('generation.prompts.')) { promptSequence = args.sequence ?? promptSequence; return { sequence: promptSequence }; }
        if (onRequest) return onRequest(operation, args);
        if (operation === 'generation.poll') return replies.shift() ?? { state: 'pending' };
        return {};
    });
    const eventSource = {
        on(event, listener) {
            if (event === 'generation_stopped') sourceListeners.add(listener);
            else { if (!worldListeners.has(event)) worldListeners.set(event, new Set()); worldListeners.get(event).add(listener); }
        },
        removeListener(event, listener) {
            if (event === 'generation_stopped') sourceListeners.delete(listener);
            else worldListeners.get(event)?.delete(listener);
        },
        async emit(event, ...args) {
            events.push({ event, args });
            if (event === 'generation_stopped') for (const listener of [...sourceListeners]) listener(...args);
            for (const listener of [...(worldListeners.get(event) ?? [])]) await listener(...args);
            await onEmit?.(event, ...args);
        },
    };
    const script = scriptImplementation.installExtensionScript(window, { eventSource, events: { GENERATION_STOPPED: 'generation_stopped' }, cleanup: {}, utils: {},
        onSourceAbortControllerChanged: signal => bridge.setSourceAbortSignal(signal),
        onSourceGenerationStop: () => bridge.stopSourceQuietGenerations(),
        browserMacros: { substituteParams(value) { macroInputs.push(value); return substitute(value); } }, unsupported(name) { throw Error(name); } });
    const publishGenerationState = () => script.updateGenerationState({ isSendPress: managedActive, isGroupGenerating: sourceGroupActive });
    setupWindow?.(window);
    const worldInfo = installBrowserWorldInfo(eventSource, createWorldInfoGraphCodec, WorldInfoTimedEffects, () => { if (!enabled) throw new Error('Generation is disabled'); });
    const flushWorldInfoInjections = jest.fn();
    const bridge = installBrowserGeneration(window, { enabled, proxyPresetNames, request, beforeAdmission,
        getEphemeralStoppingStrings, flushEphemeralStoppingStrings, readIgnoredMessages, eventSource, worldInfo, functionTools, collectExtensionPrompts,
        source: sourceEnabled ? { getMainApi: () => mainApi, hasBackendConnection: () => script.online_status !== 'no_connection', resetAbortController() { const signal = script.resetAbortController(); quietSignals.push(signal); return signal; }, createRawPrompt: script.createRawPrompt, getStoppingStrings, cleanUpMessage, processReasoning, trimToEndSentence, removeReasoningFromString, processCommands, takeInput, commitInput, writeImpersonateInput, stream, publishOrdinaryTranscript, shouldAutoContinue, prepareGroupUserInput, showEmptyGroupMessage, publishGroupUserMessage, setGroupCharacter(index) { groupCharacters.push(index); }, deactivateSendButtons() { controlCalls.push('deactivate'); }, activateSendButtons(generationEnded) { controlCalls.push('activate'); return onActivateSendButtons?.(generationEnded, eventSource); }, flushWorldInfoInjections, withCallback, flush: sourceFlush } : undefined,
        diagnostic(error) { diagnostics.push(error); },
        onActiveChange(active) { activeChanges.push(active); managedActive = active; publishGenerationState(); },
        onGroupActiveChange(active) { groupActiveChanges.push(active); sourceGroupActive = active; publishGenerationState(); },
    }, installBrowserPromptInjection);
    const f = { window, bridge, calls, events, diagnostics, activeChanges, request, replies, promptCallbacks, eventSource, sourceListeners, macroInputs, cleanUpMessage, processReasoning, trimToEndSentence, removeReasoningFromString, sourceFlush, withCallback, get callbackIdentity() { return callbackIdentity; }, script, lifecycle: name => listeners.get(name)?.() };
    Object.assign(f, { groupActiveChanges, quietSignals, controlCalls, groupCharacters });
    f.flushWorldInfoInjections = flushWorldInfoInjections;
    f.worldInfo = worldInfo;
    fixtures.push(f);
    return f;
}
function begin(f, input = {}, method = 'generate') {
    const promise = f.window.TavernHelper[method](input);
    void promise.catch(() => {});
    return promise;
}
function beginSource(f, args = [], method = 'generateSourceRaw') {
    const promise = f.bridge[method](...args);
    void promise.catch(() => {});
    return promise;
}
const callback = (callbackId, event, args, extra = {}) => ({ state: 'callback', macroEpoch: 0, callbackId, kind: 'event', event, args, ...extra });
const acks = f => f.calls.filter(call => call.operation === 'generation.ack');
const starts = f => f.calls.filter(call => call.operation === 'generation.start');
const cancels = f => f.calls.filter(call => call.operation === 'generation.cancel');
const ackChunks = f => f.calls.filter(call => call.operation === 'generation.ack.chunk');

beforeEach(() => { fixtures = []; jest.useFakeTimers(); });
afterEach(async () => { for (const f of fixtures) { f.bridge.dispose(); f.worldInfo.dispose(); } await jest.advanceTimersByTimeAsync(0); jest.useRealTimers(); });

test('ignore metadata captures pre-start marks and the current vector after every callback outside public config', async () => {
    let ignored = [2];
    const f = fixture({ readIgnoredMessages: () => ignored.slice(), replies: [callback('first', 'js_generation_started', []), callback('second', 'js_generation_ended', []), { state: 'done', result: 'Reply' }],
        onEmit(event) { if (event === 'js_generation_started') ignored = []; if (event === 'js_generation_ended') ignored = [1]; } });
    const result = begin(f);
    await jest.advanceTimersByTimeAsync(100);
    await expect(result).resolves.toBe('Reply');
    expect(starts(f)[0].args.ignoredMessages).toEqual([2]);
    expect(starts(f)[0].args.config).not.toHaveProperty('ignoredMessages');
    expect(acks(f).map(call => call.args.ignoredMessages)).toEqual([[], [1]]);
});

test('cancel retains the admission ignore snapshot and sends no late callback marks', async () => {
    let ignored = [0], finish;
    const f = fixture({ readIgnoredMessages: () => ignored.slice(), replies: [callback('first', 'js_generation_started', [])],
        onEmit: event => event === 'js_generation_started' ? new Promise(resolve => { finish = resolve; }) : undefined });
    const result = begin(f);
    await jest.advanceTimersByTimeAsync(0);
    ignored = [1];
    f.window.TavernHelper.stopAllGeneration();
    finish();
    await jest.advanceTimersByTimeAsync(0);
    await expect(result).rejects.toThrow(/cancel/i);
    expect(cancels(f)[0].args).toEqual(starts(f)[0].args);
    expect(cancels(f)[0].args.ignoredMessages).toEqual([0]);
    expect(acks(f)).toEqual([]);
});

describe('registered function tool dispatch guards', () => {
    test.each(['duplicate', 'catalog', 'formatter'])('guards invalid %s proposals and preserves source formatter fallback', async failure => {
        const action = jest.fn(() => 'Found');
        const formatMessage = jest.fn(() => { throw Error('Bad formatter'); });
        const definition = { type: 'function', function: { name: 'lookup', description: '', parameters: {} } };
        let config, acknowledged = false;
        const f = fixture({ functionTools: { async snapshot() { return [{ definition, displayName: 'Lookup', stealth: false, action, ...(failure === 'formatter' ? { formatMessage } : {}) }]; } },
            async onRequest(operation, args) {
                if (operation === 'generation.start') config = args.config;
                if (operation === 'generation.poll') return acknowledged ? { state: 'done', result: 'Reply' } : { state: 'callback', macroEpoch: 0, callbackId: 'tool', kind: 'toolBatch', catalog: failure === 'catalog' ? [] : config.tools,
                    batch: { id: 'batch', revision: 'revision', catalogRevision: 'a'.repeat(64), calls: [{ id: 'call', name: 'lookup', arguments: '{}' }] } };
                if (operation === 'generation.toolBatch.claim') return { batchAuthorized: true, idempotent: false };
                if (operation === 'generation.toolCall.claim') return { dispatchAuthorized: failure !== 'duplicate' };
                if (operation === 'generation.ack') acknowledged = true;
                return {};
            } });
        const result = begin(f, { client_tool_execution: true });
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).resolves.toBe('Reply');
        expect(action).toHaveBeenCalledTimes(failure === 'formatter' ? 1 : 0);
        const receipts = f.calls.filter(call => call.operation === 'generation.toolCall.result');
        if (failure === 'formatter') {
            expect(receipts).toHaveLength(1);
            expect(receipts[0].args).toMatchObject({ result: 'Found', isError: false, displayMessage: 'Invoking tool: lookup' });
            expect(acks(f)[0].args.ok).toBe(true);
        } else {
            expect(receipts).toEqual([]);
            expect(acks(f)[0].args.ok).toBe(false);
        }
    });

    test.each([false, true].flatMap(stealth => ['action', 'formatter'].map(phase => [phase, stealth])))('cancellation during an awaited %s keeps its attempt and sends no result or acknowledgement (stealth=%s)', async (phase, stealth) => {
        let finish, config;
        const pending = () => new Promise(resolve => { finish = resolve; });
        const action = jest.fn(phase === 'action' ? pending : () => 'Found');
        const formatMessage = jest.fn(phase === 'formatter' ? pending : async () => 'Looking up');
        const definition = { type: 'function', function: { name: 'lookup', description: '', parameters: {} } };
        const f = fixture({ functionTools: { async snapshot() { return [{ definition, displayName: 'Lookup', stealth, action, formatMessage }]; } },
            async onRequest(operation, args) {
                if (operation === 'generation.start') config = args.config;
                if (operation === 'generation.poll') return { state: 'callback', macroEpoch: 0, callbackId: 'tool', kind: 'toolBatch', catalog: config.tools,
                    batch: { id: 'batch', revision: 'revision', catalogRevision: 'a'.repeat(64), calls: [{ id: 'call', name: 'lookup', arguments: '{}' }] } };
                if (operation === 'generation.toolBatch.claim') return { batchAuthorized: true, idempotent: false };
                if (operation === 'generation.toolCall.claim') return { dispatchAuthorized: true };
                return {};
            } });
        const result = begin(f, { client_tool_execution: true });
        await jest.advanceTimersByTimeAsync(0);
        expect(action).toHaveBeenCalledTimes(phase === 'action' ? 1 : 0);
        f.window.TavernHelper.stopAllGeneration();
        finish('Late result');
        await jest.advanceTimersByTimeAsync(0);
        await expect(result).rejects.toThrow(/cancel/i);
        expect(action).toHaveBeenCalledTimes(phase === 'action' ? 1 : 0);
        expect(f.calls.filter(call => call.operation === 'generation.toolCall.claim')).toHaveLength(1);
        expect(f.calls.filter(call => call.operation === 'generation.toolCall.result')).toEqual([]);
        expect(acks(f)).toEqual([]);
    });

    test.each([false, true, 'disable'])('requested callbacks preserve the registry snapshot and reject catalog replacement: %s', async replace => {
        const definition = { type: 'function', function: { name: 'lookup', description: '', parameters: {} } };
        const f = fixture({ functionTools: { async snapshot() { return [{ definition, displayName: 'Lookup', stealth: false, action() {} }]; } },
            replies: [callback('requested', 'js_generation_requested', ['id', false, {}]), { state: 'done', result: 'Reply' }],
            onEmit(event, _id, _raw, config) {
                if (event !== 'js_generation_requested') return;
                config.user_input = 'Edited';
                if (replace === 'disable') config.client_tool_execution = false;
                else if (replace) config.tools = [];
            } });
        const result = begin(f, { client_tool_execution: true });
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).resolves.toBe('Reply');
        const ack = acks(f)[0].args;
        if (replace) expect(ack).toMatchObject({ ok: false, error: expect.stringContaining('executor catalog') });
        else expect(ack.value.args[2]).toMatchObject({ user_input: 'Edited', tools: [definition], client_tool_execution: true, tool_metadata: { lookup: { displayName: 'Lookup', stealth: false } } });
    });

    test.each(['cancel', 'pagehide', 'freeze'])('tool catalog %s stops later predicates before admission', async retirement => {
        const registry = createNativeFunctionToolRegistry();
        let enter, finish;
        const entered = new Promise(resolve => { enter = resolve; }), waiting = new Promise(resolve => { finish = resolve; });
        const next = jest.fn(() => true), action = jest.fn();
        registry.register({ name: 'first', description: 'First', parameters: {}, action, shouldRegister: async () => { enter(); await waiting; return true; } });
        registry.register({ name: 'next', description: 'Next', parameters: {}, action, shouldRegister: next });
        const f = fixture({ functionTools: registry });
        const result = begin(f, { client_tool_execution: true });
        await entered;
        if (retirement === 'cancel') f.window.TavernHelper.stopAllGeneration(); else f.lifecycle(retirement);
        finish(); await jest.advanceTimersByTimeAsync(0);
        await expect(result).rejects.toThrow(/cancel|disposed|stopped/i);
        expect(next).not.toHaveBeenCalled(); expect(action).not.toHaveBeenCalled();
        expect(starts(f)).toEqual([]); expect(acks(f)).toEqual([]);
    });

    test('does not select or execute registered tools without explicit client execution', async () => {
        const snapshot = jest.fn(async () => { throw Error('Registry must not run'); });
        const f = fixture({ functionTools: { snapshot }, replies: [{ state: 'done', result: 'Reply' }] });
        await expect(begin(f)).resolves.toBe('Reply');
        expect(snapshot).not.toHaveBeenCalled();
        expect(starts(f)[0].args.config).not.toHaveProperty('tools');
        expect(starts(f)[0].args.config).not.toHaveProperty('client_tool_execution');
    });

    test('a manual executor catalog bypasses registered callbacks', async () => {
        const snapshot = jest.fn(async () => { throw Error('Registry must not run'); });
        const f = fixture({ functionTools: { snapshot }, replies: [{ state: 'done', result: 'Reply' }] });
        const tools = [{ type: 'function', function: { name: 'manual', parameters: {} } }];
        await expect(begin(f, { tools, client_tool_execution: true })).resolves.toBe('Reply');
        expect(snapshot).not.toHaveBeenCalled();
        expect(starts(f)[0].args.config).toMatchObject({ tools, client_tool_execution: true });
    });
});

describe('managed generation source browser wrappers', () => {
    test('routes World Info graphs through the host adapter once and ACKs private reset without a value', async () => {
        const codec = createWorldInfoGraphCodec();
        const value = { globalLore: [{ world: 'Book', uid: 1, content: 'Original' }], characterLore: [], chatLore: [], personaLore: [] };
        const captured = codec.capture({ value, externalActivations: new Map() });
        const loadedCallback = { state: 'callback', macroEpoch: 0, callbackId: 'loaded-graph', kind: 'worldInfo', event: 'worldinfo_entries_loaded', graph: JSON.stringify(captured.wire) };
        const f = fixture({ replies: [loadedCallback, loadedCallback, { state: 'callback', macroEpoch: 0, callbackId: 'reset-graph', kind: 'worldInfoReset' }, { state: 'done', result: 'Reply' }],
            onEmit(event, lores) { if (event === 'worldinfo_entries_loaded' && lores.globalLore.length) lores.globalLore[0].content = 'Browser edit'; },
        });
        await f.eventSource.emit('worldinfo_force_activate', [{ world: 'Book', uid: 1, content: 'Full forced value', opaque: { kept: true } }]);
        const result = begin(f); await jest.advanceTimersByTimeAsync(100);
        await expect(result).resolves.toBe('Reply');
        const loadedAck = acks(f).find(call => call.args.callbackId === 'loaded-graph');
        expect(typeof loadedAck.args.value).toBe('string'); captured.apply(JSON.parse(loadedAck.args.value));
        const acknowledged = codec.open(JSON.parse(loadedAck.args.value));
        expect(acknowledged.value.externalActivations.get('Book.1')).toMatchObject({ content: 'Full forced value', opaque: { kept: true } });
        expect(value.globalLore[0].content).toBe('Browser edit');
        expect(f.events.filter(item => item.event === 'worldinfo_entries_loaded')).toHaveLength(1);
        expect(acks(f).filter(call => call.args.callbackId === 'loaded-graph')).toHaveLength(1);
        const resetAck = acks(f).find(call => call.args.callbackId === 'reset-graph');
        expect(resetAck.args.ok).toBe(true); expect(resetAck.args).not.toHaveProperty('value');
        const next = codec.capture({ value: { globalLore: [], characterLore: [], chatLore: [], personaLore: [] }, externalActivations: new Map() });
        const nextReply = await f.worldInfo.handle('later', 'worldinfo_entries_loaded', JSON.stringify(next.wire), new AbortController().signal, () => {});
        next.apply(JSON.parse(nextReply));
        const opened = codec.open(JSON.parse(nextReply)); expect(opened.value.externalActivations.size).toBe(0);
    });

    test('uploads large Unicode World Info edits in bounded requests and never reruns a source listener', async () => {
        const codec = createWorldInfoGraphCodec();
        const value = { globalLore: [{ world: 'Book', uid: 1, content: 'Original' }], characterLore: [], chatLore: [], personaLore: [] };
        const captured = codec.capture({ value, externalActivations: new Map() });
        const loaded = { state: 'callback', macroEpoch: 0, callbackId: 'large-world-info', kind: 'worldInfo', event: 'worldinfo_entries_loaded', graph: JSON.stringify(captured.wire) };
        const content = '"\\\u0000漢😀'.repeat(450000);
        const listener = jest.fn((event, lores) => { if (event === loaded.event) lores.globalLore[0].content = content; });
        let release, acknowledged = false;
        const gate = new Promise(resolve => { release = resolve; });
        const f = fixture({ onEmit: listener, getEphemeralStoppingStrings: () => ['stop'], async onRequest(operation, args) {
            if (operation === 'generation.poll') return acknowledged ? { state: 'done', result: 'Reply' } : loaded;
            if (operation === 'generation.ack.chunk') {
                if (args.offset === 0) await gate;
                return { nextOffset: args.offset + args.json.length };
            }
            if (operation === 'generation.ack') acknowledged = true;
            return {};
        } });
        const result = beginSource(f);
        await jest.advanceTimersByTimeAsync(100);
        expect(ackChunks(f)).toHaveLength(1);
        expect(acks(f)).toEqual([]);
        expect(listener).toHaveBeenCalledTimes(1);
        release();
        await jest.advanceTimersByTimeAsync(0);
        await expect(result).resolves.toBe('Reply');
        const chunks = ackChunks(f);
        const json = chunks.map(call => call.args.json).join('');
        expect(Buffer.byteLength(JSON.stringify({ value: json }))).toBeGreaterThan(8 * 1024 * 1024);
        expect(chunks.length).toBeGreaterThan(1);
        for (const [index, call] of chunks.entries()) {
            expect(call.args).toEqual({ invocationId: starts(f)[0].args.invocationId, callbackId: loaded.callbackId,
                offset: index * 262144, totalLength: json.length, json: json.slice(index * 262144, (index + 1) * 262144) });
        }
        for (const call of f.calls) expect(Buffer.byteLength(JSON.stringify(call))).toBeLessThan(8 * 1024 * 1024);
        captured.apply(JSON.parse(json));
        expect(value.globalLore[0].content).toBe(content);
        expect(acks(f)).toEqual([{ operation: 'generation.ack', args: { invocationId: starts(f)[0].args.invocationId,
            callbackId: loaded.callbackId, ok: true, chunked: true, ephemeralStoppingStrings: ['stop'] } }]);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(f.withCallback).toHaveBeenCalledTimes(1);
        expect(cancels(f)).toEqual([]);
    });

    test('cancellation during a World Info chunk upload sends no later chunks or final ACK', async () => {
        const codec = createWorldInfoGraphCodec();
        const graph = JSON.stringify(codec.capture({ value: { globalLore: [], characterLore: [], chatLore: [], personaLore: [] }, externalActivations: new Map() }).wire);
        const loaded = { state: 'callback', macroEpoch: 0, callbackId: 'cancel-upload', kind: 'worldInfo', event: 'worldinfo_entries_loaded', graph };
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const listener = jest.fn((event, lores) => { if (event === loaded.event) lores.globalLore.push({ content: 'x'.repeat(600000) }); });
        const f = fixture({ onEmit: listener, async onRequest(operation, args) {
            if (operation === 'generation.poll') return loaded;
            if (operation === 'generation.ack.chunk') { await gate; return { nextOffset: args.offset + args.json.length }; }
            return {};
        } });
        const result = begin(f, { generation_id: 'cancel-upload' });
        await jest.advanceTimersByTimeAsync(0);
        expect(ackChunks(f)).toHaveLength(1);
        f.window.TavernHelper.stopGenerationById('cancel-upload');
        release();
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).rejects.toThrow(/cancel/i);
        expect(ackChunks(f)).toHaveLength(1);
        expect(acks(f)).toEqual([]);
        expect(cancels(f)).toHaveLength(1);
        expect(listener.mock.calls.filter(([event]) => event === loaded.event)).toHaveLength(1);
    });

    test.each([undefined, null, {}, { nextOffset: 0 }, { nextOffset: '262144' }, { nextOffset: 262145 }])('rejects malformed World Info upload progress without a final ACK: %p', async response => {
        const codec = createWorldInfoGraphCodec();
        const graph = JSON.stringify(codec.capture({ value: { globalLore: [], characterLore: [], chatLore: [], personaLore: [] }, externalActivations: new Map() }).wire);
        const loaded = { state: 'callback', macroEpoch: 0, callbackId: 'invalid-upload-offset', kind: 'worldInfo', event: 'worldinfo_entries_loaded', graph };
        const listener = jest.fn((event, lores) => { if (event === loaded.event) lores.globalLore.push({ content: 'x'.repeat(600000) }); });
        const f = fixture({ onEmit: listener, onRequest(operation) {
            if (operation === 'generation.poll') return loaded;
            if (operation === 'generation.ack.chunk') return response;
            return {};
        } });
        const result = begin(f);
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).rejects.toThrow(/acknowledgement chunk offset/i);
        expect(ackChunks(f)).toHaveLength(1);
        expect(acks(f)).toEqual([]);
        expect(cancels(f)).toHaveLength(1);
        expect(listener).toHaveBeenCalledTimes(1);
    });

    test('requires the exact total length in the final World Info chunk response', async () => {
        const codec = createWorldInfoGraphCodec();
        const graph = JSON.stringify(codec.capture({ value: { globalLore: [], characterLore: [], chatLore: [], personaLore: [] }, externalActivations: new Map() }).wire);
        const loaded = { state: 'callback', macroEpoch: 0, callbackId: 'invalid-final-offset', kind: 'worldInfo', event: 'worldinfo_entries_loaded', graph };
        const f = fixture({ onEmit(event, lores) { if (event === loaded.event) lores.globalLore.push({ content: 'x'.repeat(300000) }); }, onRequest(operation, args) {
            if (operation === 'generation.poll') return loaded;
            if (operation === 'generation.ack.chunk') return { nextOffset: args.offset + args.json.length === args.totalLength ? null : args.offset + args.json.length };
            return {};
        } });
        const result = begin(f);
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).rejects.toThrow(/acknowledgement chunk offset/i);
        expect(ackChunks(f)).toHaveLength(2);
        expect(acks(f)).toEqual([]);
        expect(cancels(f)).toHaveLength(1);
    });

    test.each(['chunk', 'final'])('does not retry World Info listeners or uploads after a lost %s response', async lost => {
        const codec = createWorldInfoGraphCodec();
        const graph = JSON.stringify(codec.capture({ value: { globalLore: [], characterLore: [], chatLore: [], personaLore: [] }, externalActivations: new Map() }).wire);
        const loaded = { state: 'callback', macroEpoch: 0, callbackId: 'lost-upload-response', kind: 'worldInfo', event: 'worldinfo_entries_loaded', graph };
        const listener = jest.fn((event, lores) => { if (event === loaded.event) lores.globalLore.push({ content: 'x'.repeat(300000) }); });
        const f = fixture({ onEmit: listener, onRequest(operation, args) {
            if (operation === 'generation.poll') return loaded;
            if (operation === 'generation.ack.chunk') {
                if (lost === 'chunk') throw Error('Lost upload response');
                return { nextOffset: args.offset + args.json.length };
            }
            if (operation === 'generation.ack') throw Error('Lost upload response');
            return {};
        } });
        const result = begin(f);
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).rejects.toThrow('Lost upload response');
        expect(ackChunks(f)).toHaveLength(lost === 'chunk' ? 1 : 2);
        expect(acks(f)).toHaveLength(lost === 'chunk' ? 0 : 1);
        expect(cancels(f)).toHaveLength(1);
        expect(listener).toHaveBeenCalledTimes(1);
    });

    test('rejects oversized World Info replies before sending upload bytes', async () => {
        const loaded = { state: 'callback', macroEpoch: 0, callbackId: 'oversized-upload', kind: 'worldInfo', event: 'worldinfo_entries_loaded', graph: '{}' };
        const f = fixture({ replies: [loaded] });
        jest.spyOn(f.worldInfo, 'handle').mockResolvedValue('x'.repeat(33554433));
        const result = begin(f);
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).rejects.toThrow(/bounded upload transport/i);
        expect(ackChunks(f)).toEqual([]);
        expect(acks(f)).toEqual([]);
        expect(cancels(f)).toHaveLength(1);
    });

    test('cancellation during an awaited World Info listener prevents late ACK and preserves queued forces', async () => {
        const codec = createWorldInfoGraphCodec();
        const graph = JSON.stringify(codec.capture({ value: { globalLore: [], characterLore: [], chatLore: [], personaLore: [] }, externalActivations: new Map() }).wire);
        let enter, release, wait = true;
        const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
        const f = fixture({ replies: [{ state: 'callback', macroEpoch: 0, callbackId: 'awaited-world-info', kind: 'worldInfo', event: 'worldinfo_entries_loaded', graph }],
            async onEmit(event) { if (event === 'worldinfo_entries_loaded' && wait) { enter(); await gate; } },
        });
        await f.eventSource.emit('worldinfo_force_activate', [{ world: 'Book', uid: 1, content: 'Accepted force' }]);
        const result = begin(f, { generation_id: 'awaited-world-info' });
        await jest.advanceTimersByTimeAsync(0); await entered;
        f.window.TavernHelper.stopGenerationById('awaited-world-info');
        try { await expect(f.eventSource.emit('worldinfo_force_activate', [{ world: 'Book', uid: 2, content: 'Forbidden late force' }])).rejects.toThrow(/cancel/i); }
        finally { wait = false; release(); }
        await jest.advanceTimersByTimeAsync(0); await expect(result).rejects.toThrow();
        expect(acks(f)).toEqual([]); expect(cancels(f)).toHaveLength(1);
        const reply = await f.worldInfo.handle('recovery', 'worldinfo_entries_loaded', graph, new AbortController().signal, () => {});
        expect([...codec.open(JSON.parse(reply)).value.externalActivations.keys()]).toEqual(['Book.1']);
    });

    test.each([false, true])('settles acknowledged callbacks without waiting for a throttled timer (lost acknowledgement=%s)', async lost => {
        let acknowledged = false;
        const f = fixture({ onRequest(operation) {
            if (operation === 'generation.poll') return acknowledged ? { state: 'done', result: 'completed' } : callback('wake', 'js_generation_ended', ['completed', 'wake']);
            if (operation === 'generation.ack') {
                acknowledged = true;
                if (lost) throw Error('Lost acknowledgement');
            }
            return {};
        } });
        const result = begin(f);
        // Drain promise work only: browser timer throttling must not gate a known ACK.
        await jest.advanceTimersByTimeAsync(0);
        if (lost) await expect(result).rejects.toThrow('Lost acknowledgement');
        else await expect(result).resolves.toBe('completed');
        expect(f.events).toEqual([{ event: 'js_generation_ended', args: ['completed', 'wake'] }]);
        expect(acks(f)).toHaveLength(1);
        expect(cancels(f)).toHaveLength(lost ? 1 : 0);
    });

    test('retains earlier managed imports when the source assigns a replacement public object', () => {
        const imported = [], unmanaged = jest.fn();
        const f = fixture({ setupWindow(window) {
            let helper = window.TavernHelper;
            Object.defineProperty(window, 'TavernHelper', { configurable: true, get: () => helper, set(value) {
                helper = value;
                helper.importRawTavernRegex = (name, content) => { imported.push([name, content]); return true; };
            } });
        } });
        f.window.TavernHelper = { importRawTavernRegex: unmanaged };
        expect(f.window.TavernHelper.importRawTavernRegex('Imported', '{"findRegex":"x"}')).toBe(true);
        expect(imported).toEqual([['Imported', '{"findRegex":"x"}']]);
        expect(unmanaged).not.toHaveBeenCalled();
    });
    test('patches the actual current and later-assigned public object without replacing unrelated source exports', async () => {
        const current = { sourceExport: () => 7 };
        const f = fixture({ helper: current });
        expect(f.window.TavernHelper).toBe(current);
        expect(current.sourceExport()).toBe(7);
        const sourceGenerate = () => 'source provider path';
        const later = { source: true, generate: sourceGenerate };
        f.window.TavernHelper = later;
        expect(f.window.TavernHelper).toBe(later);
        expect(later.source).toBe(true);
        expect(later.generate).not.toBe(sourceGenerate);
        const result = begin(f);
        f.replies.push({ state: 'done', result: 'managed' });
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).resolves.toBe('managed');
        expect(starts(f)).toHaveLength(1);
        expect(Object.keys(later)).not.toContain('request');
        expect(Object.keys(later)).not.toContain('token');
    });

    test('generates invocation UUIDs in opaque realms without crypto.randomUUID', async () => {
        const f = fixture({ replies: [{ state: 'done', result: 'done' }] });
        f.window.crypto = { getRandomValues(bytes) { for (let index = 0; index < bytes.length; index++) bytes[index] = index + 1; return bytes; } };
        const result = begin(f);
        await jest.advanceTimersByTimeAsync(100); await result;
        expect(starts(f)[0].args.invocationId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    });

    test('network-only approval cannot invoke managed generation or saved-connection discovery', async () => {
        const f = fixture({ enabled: false });
        await expect(begin(f)).rejects.toThrow('independent generation and account-data approval');
        await expect(f.window.TavernHelper.getModelList()).rejects.toThrow('network approval does not authorize');
        expect(() => f.window.TavernHelper.getProxyPresetNames()).toThrow('independent');
        expect(f.calls).toEqual([]);
    });

    test('exposes actual synchronous proxy names as fresh copies without an async alias or private transport', () => {
        const snapshot = ['First', 'first', 'Last'];
        const f = fixture({ proxyPresetNames: snapshot });
        snapshot.push('added later');
        const result = f.window.TavernHelper.getProxyPresetNames();
        expect(result).toEqual(['First', 'first', 'Last']);
        expect(result).not.toBeInstanceOf(Promise);
        result.push('source mutation');
        expect(f.window.TavernHelper.getProxyPresetNames()).toEqual(['First', 'first', 'Last']);
        expect(f.window.TavernHelper).not.toHaveProperty('getProxyPresets');
        expect(f.calls).toEqual([]);
    });

    test.each([null, [''], [' leading'], ['trailing '], ['\u007f'], ['\u0000'], ['a'.repeat(201)], ['same', 'same'], Array.from({ length: 129 }, (_, index) => String(index))].map(names => [names]))('rejects an invalid private proxy snapshot %#', proxyPresetNames => {
        expect(() => fixture({ proxyPresetNames })).toThrow('Invalid managed browser proxy preset name snapshot');
    });

    test('admits all eight owner slots and rejects only a ninth active invocation', async () => {
        const f = fixture();
        const results = Array.from({ length: 8 }, (_, index) => begin(f, { generation_id: 'slot-' + index }));
        await expect(begin(f, { generation_id: 'ninth' })).rejects.toThrow('Too many active');
        expect(starts(f)).toHaveLength(8);
        const rejected = results.map(result => expect(result).rejects.toThrow('cancelled'));
        expect(f.window.TavernHelper.stopAllGeneration()).toBe(true);
        await Promise.all(rejected);
    });

    test('source collection drains registrations queued by async predicates before its watermark is acknowledged', async () => {
        const registrationReceipt = Promise.withResolvers();
        const source = { 'actual-source-key': { value: 'Source prompt value', position: 2, depth: 4, scan: true, role: 1 } };
        const collect = jest.fn(async signal => {
            await Promise.resolve();
            if (signal.aborted) throw new Error('Cancelled predicate');
            f.window.TavernHelper.injectPrompts([{ id: 'predicate-created', content: 'Helper prompt from predicate' }]);
            return source;
        });
        const f = fixture({ collectExtensionPrompts: collect, promptCallbacks: [{ callbackId: 'source-barrier', kind: 'barrier' }],
            async onPromptRequest(operation, args) {
                if (operation === 'generation.prompts.register') { await registrationReceipt.promise; return { sequence: args.sequence }; }
            },
        });
        await jest.advanceTimersByTimeAsync(0);
        expect(f.calls.filter(call => call.operation === 'generation.prompts.ack')).toEqual([]);
        registrationReceipt.resolve();
        await jest.advanceTimersByTimeAsync(0);
        const receipt = f.calls.find(call => call.operation === 'generation.prompts.ack');
        expect(receipt.args).toEqual({ callbackId: 'source-barrier', ok: true, value: { watermark: 1, extensionPrompts: source } });
        source['actual-source-key'].value = 'Later mutation';
        expect(receipt.args.value.extensionPrompts['actual-source-key'].value).toBe('Source prompt value');
        await jest.advanceTimersByTimeAsync(300);
        expect(collect).toHaveBeenCalledTimes(1);
        expect(f.calls.filter(call => call.operation === 'generation.prompts.ack')).toHaveLength(1);
    });

    test('a host without a source collector retains the old watermark-only barrier', async () => {
        const f = fixture({ promptCallbacks: [{ callbackId: 'old-barrier', kind: 'barrier' }] });
        f.window.TavernHelper.injectPrompts([{ content: 'Old host Helper injection' }]);
        await jest.advanceTimersByTimeAsync(0);
        expect(f.calls.find(call => call.operation === 'generation.prompts.ack').args).toEqual({ callbackId: 'old-barrier', ok: true, value: { watermark: 1 } });
    });

    test.each(['removed', 'disposed'])('source collection %s aborts its signal and ignores late data and acknowledgements', async mode => {
        const suspended = Promise.withResolvers();
        let signal;
        const collect = jest.fn(async cancellation => { signal = cancellation; await suspended.promise; return { late: { value: 'Must not publish', position: 2, depth: 0, scan: false, role: 0 } }; });
        const f = fixture({ collectExtensionPrompts: collect, promptCallbacks: [{ callbackId: 'cancelled-source', kind: 'barrier' }] });
        await jest.advanceTimersByTimeAsync(0);
        if (mode === 'removed') { f.promptCallbacks.length = 0; await jest.advanceTimersByTimeAsync(100); }
        else f.bridge.dispose();
        expect(signal.aborted).toBe(true);
        suspended.resolve();
        await jest.advanceTimersByTimeAsync(200);
        expect(f.calls.filter(call => call.operation === 'generation.prompts.ack')).toEqual([]);
        expect(collect).toHaveBeenCalledTimes(1);
    });

    test.each(['lost', 'conflict'])('a source barrier acknowledgement %s never reexecutes predicates or republishes', async outcome => {
        const collect = jest.fn(async () => ({ source: { value: 'Single publication', position: 2, depth: 0, scan: false, role: 0 } }));
        const f = fixture({ collectExtensionPrompts: collect, promptCallbacks: [{ callbackId: 'uncertain-source', kind: 'barrier' }],
            onPromptRequest(operation) { if (operation === 'generation.prompts.ack') throw new Error(outcome === 'lost' ? 'Lost receipt' : 'Conflicting receipt'); },
        });
        await jest.advanceTimersByTimeAsync(300);
        expect(f.diagnostics.map(error => error.message)).toEqual([outcome === 'lost' ? 'Lost receipt' : 'Conflicting receipt']);
        expect(() => f.window.TavernHelper.injectPrompts([{ content: 'Cannot replay' }])).toThrow(outcome === 'lost' ? 'Lost receipt' : 'Conflicting receipt');
        expect(collect).toHaveBeenCalledTimes(1);
        expect(f.calls.filter(call => call.operation === 'generation.prompts.ack')).toHaveLength(1);
    });

    test.each(['rejection', 'function'])('source predicate %s is acknowledged as failure rather than dropping code into JSON', async mode => {
        const f = fixture({ promptCallbacks: [{ callbackId: 'failed-source', kind: 'barrier' }], async collectExtensionPrompts() {
            await Promise.resolve();
            if (mode === 'rejection') throw new Error('Async source predicate rejected');
            return { source: { value: 'Not serializable', position: 2, depth: 0, scan: true, role: 0, filter() { return true; } } };
        } });
        await jest.advanceTimersByTimeAsync(0);
        expect(f.calls.find(call => call.operation === 'generation.prompts.ack').args).toMatchObject({ callbackId: 'failed-source', ok: false,
            error: expect.stringContaining(mode === 'rejection' ? 'Async source predicate rejected' : 'cannot serialize functions') });
        await jest.advanceTimersByTimeAsync(200);
        expect(f.calls.filter(call => call.operation === 'generation.prompts.ack')).toHaveLength(1);
    });

    test.each(['false', 'rejection', 'nonboolean'])('persistent filter %s retains strict boolean semantics beside source barriers', async mode => {
        const callbacks = [];
        const filter = jest.fn(async () => {
            await Promise.resolve();
            if (mode === 'rejection') throw new Error('Async Helper predicate rejected');
            return mode === 'false' ? false : { include: true };
        });
        const f = fixture({ promptCallbacks: callbacks });
        f.window.TavernHelper.injectPrompts([{ id: 'strict-filter', content: 'Conditional Helper data', filter }]);
        await jest.advanceTimersByTimeAsync(0);
        const registrationId = f.calls.find(call => call.operation === 'generation.prompts.register').args.registrationId;
        callbacks.push({ callbackId: 'strict-callback', kind: 'filter', registrationId, promptId: 'strict-filter' });
        await jest.advanceTimersByTimeAsync(100);
        const ack = f.calls.find(call => call.operation === 'generation.prompts.ack').args;
        if (mode === 'false') expect(ack).toEqual({ callbackId: 'strict-callback', ok: true, value: false });
        else expect(ack).toMatchObject({ ok: false, error: expect.stringContaining(mode === 'rejection' ? 'Async Helper predicate rejected' : 'must return a boolean') });
        await jest.advanceTimersByTimeAsync(200);
        expect(filter).toHaveBeenCalledTimes(1);
    });

    test('persistent prompt APIs require the independent generation and account-data approval', () => {
        const f = fixture({ enabled: false });
        expect(() => f.window.TavernHelper.injectPrompts([{ content: 'not authorized' }])).toThrow('independent generation and account-data approval');
        expect(() => f.window.TavernHelper.uninjectPrompts(['id'])).toThrow('independent generation and account-data approval');
        expect(f.calls).toEqual([]);
    });

    test.each(['done', 'error', 'cancel', 'dispose', 'lost-ack'])('bound stop lifecycle flushes once after %s without callback replay', async outcome => {
        let stops = ['literal {{char}}']; const flush = jest.fn(() => { stops = []; });
        const f = fixture({ getEphemeralStoppingStrings: () => stops.slice(), flushEphemeralStoppingStrings: flush,
            replies: [{ state: 'callback', macroEpoch: 0, callbackId: 'binding', kind: 'lifecycle', boundToStopButton: true }],
            ...(outcome === 'lost-ack' ? { onRequest(operation) {
                if (operation === 'generation.poll') return { state: 'callback', macroEpoch: 0, callbackId: 'binding', kind: 'lifecycle', boundToStopButton: true };
                if (operation === 'generation.ack') throw Error('Lost stop acknowledgement'); return {};
            } } : {}),
        });
        const result = begin(f, { generation_id: 'stop-state' }); await jest.advanceTimersByTimeAsync(0);
        expect(acks(f)[0].args).toMatchObject({ ok: true, ephemeralStoppingStrings: ['literal {{char}}'] }); expect(f.events).toEqual([]);
        if (outcome === 'done') f.replies.push({ state: 'done', result: 'reply' });
        else if (outcome === 'error') f.replies.push({ state: 'error', error: { message: 'Provider failed' } });
        else if (outcome === 'cancel') f.window.TavernHelper.stopGenerationById('stop-state');
        else if (outcome === 'dispose') f.bridge.dispose();
        await jest.advanceTimersByTimeAsync(100);
        if (outcome === 'done') await expect(result).resolves.toBe('reply'); else await expect(result).rejects.toThrow();
        expect(stops).toEqual([]); expect(flush).toHaveBeenCalledTimes(1); expect(acks(f)).toHaveLength(1);
        f.bridge.dispose(); expect(flush).toHaveBeenCalledTimes(1);
    });

    test('only the last bound call flushes stops; silent calls and pre-conversion failures retain them', async () => {
        const queues = new Map(), ids = new Map(); let stops = ['keep']; const flush = jest.fn(() => { stops = []; });
        const f = fixture({ getEphemeralStoppingStrings: () => stops.slice(), flushEphemeralStoppingStrings: flush,
            onRequest(operation, args) {
                if (operation === 'generation.start') { ids.set(args.config.generation_id, args.invocationId); queues.set(args.invocationId, [{ state: 'callback', macroEpoch: 0, callbackId: args.invocationId, kind: 'lifecycle', boundToStopButton: args.config.should_silence !== true }]); }
                if (operation === 'generation.poll') return queues.get(args.invocationId).shift() ?? { state: 'pending' }; return {};
            },
        });
        const first = begin(f, { generation_id: 'first' }), second = begin(f, { generation_id: 'second' });
        const silent = begin(f, { generation_id: 'silent', should_silence: true }); await jest.advanceTimersByTimeAsync(0);
        queues.get(ids.get('first')).push({ state: 'done', result: 'first' });
        await jest.advanceTimersByTimeAsync(50); await first; expect(flush).not.toHaveBeenCalled();
        queues.get(ids.get('second')).push({ state: 'done', result: 'second' });
        await jest.advanceTimersByTimeAsync(50); await second; expect(flush).toHaveBeenCalledTimes(1);
        stops.push('retained'); queues.get(ids.get('silent')).push({ state: 'done', result: 'silent' });
        await jest.advanceTimersByTimeAsync(50); await silent;
        expect(flush).toHaveBeenCalledTimes(1); expect(stops).toEqual(['retained']);
        const rejected = fixture({ flushEphemeralStoppingStrings: flush, replies: [{ state: 'error', error: { message: 'Named conversion failed' } }] });
        const failure = begin(rejected); await jest.advanceTimersByTimeAsync(50); await expect(failure).rejects.toThrow('Named conversion');
        expect(flush).toHaveBeenCalledTimes(1);
    });

    test('source stop-button controls cancel only configured bound calls and preserve silent and requested-suspended calls', async () => {
        const queues = new Map(), ids = new Map();
        let enterRequested;
        const entered = new Promise(resolve => { enterRequested = resolve; });
        const flush = jest.fn();
        const f = fixture({ flushEphemeralStoppingStrings: flush,
            onRequest(operation, args) {
                if (operation === 'generation.start') {
                    ids.set(args.config.generation_id, args.invocationId);
                    queues.set(args.invocationId, [args.config.generation_id === 'requested'
                        ? callback('requested', 'js_generation_requested', ['requested', 'generate', {}])
                        : { state: 'callback', macroEpoch: 0, callbackId: args.invocationId, kind: 'lifecycle', boundToStopButton: args.config.should_silence !== true }]);
                }
                if (operation === 'generation.poll') return queues.get(args.invocationId).shift() ?? { state: 'pending' };
                return {};
            },
            onEmit(event) { if (event === 'js_generation_requested') { enterRequested(); return new Promise(() => {}); } },
        });
        expect(f.bridge.stopBoundGenerations()).toBe(false);
        expect(f.events).toEqual([]);
        const first = begin(f, { generation_id: 'bound-first' }), second = begin(f, { generation_id: 'bound-second' });
        const silent = begin(f, { generation_id: 'silent', should_silence: true });
        const requested = begin(f, { generation_id: 'requested' });
        await jest.advanceTimersByTimeAsync(0); await entered;
        expect(f.bridge.stopBoundGenerations()).toBe(true);
        expect(f.bridge.stopBoundGenerations()).toBe(false);
        await expect(first).rejects.toThrow('source stop button'); await expect(second).rejects.toThrow('source stop button');
        await jest.advanceTimersByTimeAsync(0);
        expect(cancels(f).map(call => call.args.config.generation_id)).toEqual(['bound-first', 'bound-second']);
        expect(f.events.filter(event => event.event === 'generation_stopped').map(event => event.args)).toEqual([['bound-first'], ['bound-second']]);
        expect(flush).toHaveBeenCalledTimes(1);
        expect(f.activeChanges).toEqual([true]);
        queues.get(ids.get('silent')).push({ state: 'done', result: 'silent survives' });
        await jest.advanceTimersByTimeAsync(100); await expect(silent).resolves.toBe('silent survives');
        expect(f.window.TavernHelper.stopGenerationById('requested')).toBe(true);
        await expect(requested).rejects.toThrow('cancelled');
        expect(f.activeChanges).toEqual([true, false]);
        expect(flush).toHaveBeenCalledTimes(1);
        expect(acks(f).some(call => call.args.callbackId === 'requested')).toBe(false);
        f.bridge.dispose();
        expect(f.bridge.stopBoundGenerations()).toBe(false);
    });

    test('source stop-button cancellation does not wait for a suspended stopped listener or replay cancellation', async () => {
        const f = fixture({ replies: [{ state: 'callback', macroEpoch: 0, callbackId: 'bound', kind: 'lifecycle', boundToStopButton: true }],
            onEmit(event) { if (event === 'generation_stopped') return new Promise(() => {}); },
        });
        const result = begin(f, { generation_id: 'bound' }); await jest.advanceTimersByTimeAsync(0);
        expect(f.bridge.stopBoundGenerations()).toBe(true);
        expect(cancels(f)).toHaveLength(1);
        await expect(result).rejects.toThrow('source stop button');
        await jest.advanceTimersByTimeAsync(0);
        expect(f.events).toEqual([{ event: 'generation_stopped', args: ['bound'] }]);
        expect(f.bridge.stopBoundGenerations()).toBe(false);
        f.bridge.dispose(); expect(cancels(f)).toHaveLength(1);
    });

    test('dispatches requested mutation on the real event source with the original config and serializes added filters', async () => {
        const filter = jest.fn(async () => true);
        const input = { generation_id: 'source-alias', user_input: 'before' };
        const f = fixture({ replies: [callback('requested', 'js_generation_requested', ['source-alias', 'generate', {}])],
            onEmit(event, id, method, config) {
                if (event !== 'js_generation_requested') return;
                expect(config).toBe(input); expect(id).toBe('source-alias'); expect(method).toBe('generate');
                config.user_input = 'changed'; config.injects = [{ content: 'local', filter }];
            },
        });
        const result = begin(f, input);
        await jest.advanceTimersByTimeAsync(0);
        expect(input.user_input).toBe('changed');
        const ack = acks(f)[0].args;
        expect(ack).toMatchObject({ callbackId: 'requested', ok: true, value: { args: ['source-alias', 'generate', { generation_id: 'source-alias', user_input: 'changed', injects: [{ content: 'local', filter: { __nativeGenerationFilter: expect.any(String) } }] }] } });
        expect(starts(f)[0].args.config.user_input).toBe('before');
        f.replies.push({ state: 'callback', macroEpoch: 0, callbackId: 'filter', kind: 'filter', filterId: ack.value.args[2].injects[0].filter.__nativeGenerationFilter }, { state: 'done', result: 'Reply' });
        await jest.advanceTimersByTimeAsync(200);
        await expect(result).resolves.toBe('Reply');
        expect(filter).toHaveBeenCalledTimes(1);
        expect(acks(f)[1].args).toMatchObject({ callbackId: 'filter', ok: true, value: true });
    });

    test('returns settings-ready public mutations once while keeping the original request config separate', async () => {
        const ready = callback('settings-ready', 'chat_completion_settings_ready', [{ model: 'test', temperature: 0.6, stream: false, messages: [{ role: 'user', content: 'Question' }] }]);
        const input = { generation_id: 'settings-request', user_input: 'Original question' };
        const f = fixture({ replies: [ready, structuredClone(ready), { state: 'done', result: 'Reply' }], onEmit(event, settings) {
            if (event === 'chat_completion_settings_ready') { settings.temperature = 0.24; settings.messages.push({ role: 'system', content: 'Added' }); }
        } });
        const result = begin(f, input);
        await jest.advanceTimersByTimeAsync(200);
        await expect(result).resolves.toBe('Reply');
        expect(acks(f)).toHaveLength(1);
        expect(acks(f)[0].args).toMatchObject({ callbackId: 'settings-ready', ok: true, value: { args: [{ temperature: 0.24, messages: [{ role: 'user', content: 'Question' }, { role: 'system', content: 'Added' }] }] } });
        expect(f.events).toHaveLength(1);
        expect(input).toEqual({ generation_id: 'settings-request', user_input: 'Original question' });
    });

    test('preserves undefined event arguments and never lets observational result mutation rewrite the reply', async () => {
        const f = fixture({ replies: [callback('ended', 'js_generation_ended', ['Reply', 'alias', null], { undefinedIndices: [2] }), callback('before-end', 'js_generation_before_end', [{ message: 'Reply' }, 'alias']), { state: 'done', result: 'Reply' }],
            onEmit(event, ...args) {
                if (event === 'js_generation_ended') expect(args).toEqual(['Reply', 'alias', undefined]);
                if (event === 'js_generation_before_end') args[0].message = 'changed by source listener';
            },
        });
        const result = begin(f, { generation_id: 'alias' });
        await jest.advanceTimersByTimeAsync(200);
        await expect(result).resolves.toBe('Reply');
        expect(acks(f).every(call => call.args.ok && !Object.hasOwn(call.args, 'value'))).toBe(true);
    });

    test('runs each local callback and acknowledgement once even when poll repeats the callback', async () => {
        const entry = callback('same-callback', 'js_generation_started', ['alias']);
        const f = fixture({ replies: [entry, structuredClone(entry), { state: 'done', result: 'done' }] });
        const result = begin(f);
        await jest.advanceTimersByTimeAsync(200);
        await expect(result).resolves.toBe('done');
        expect(f.events).toHaveLength(1); expect(acks(f)).toHaveLength(1);
    });

    test.each([undefined, null, '0', -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid callback macro epoch %s before listeners or ACK', async macroEpoch => {
        const f = fixture({ replies: [callback('invalid-epoch', 'js_generation_started', ['alias'], { macroEpoch })] });
        const result = begin(f);
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).rejects.toThrow('Invalid managed generation callback macro epoch');
        expect(f.events).toEqual([]);
        expect(f.withCallback).not.toHaveBeenCalled();
        expect(f.sourceFlush).not.toHaveBeenCalled();
        expect(acks(f)).toEqual([]);
        expect(cancels(f)).toHaveLength(1);
    });

    test('rejects a backwards macro epoch without rerunning a listener or acknowledging the stale callback', async () => {
        const f = fixture({ replies: [callback('new', 'js_generation_started', ['alias'], { macroEpoch: 1 }),
            callback('stale', 'js_generation_ended', ['answer', 'alias'], { macroEpoch: 0 })] });
        const result = begin(f);
        await jest.advanceTimersByTimeAsync(150);
        await expect(result).rejects.toThrow('Invalid managed generation callback macro epoch');
        expect(f.events.map(entry => entry.event)).toEqual(['js_generation_started']);
        expect(f.withCallback).toHaveBeenCalledTimes(1);
        expect(acks(f).map(entry => entry.args.callbackId)).toEqual(['new']);
    });

    test('keeps Helper callbacks working without a bound source macro host', async () => {
        const f = fixture({ sourceEnabled: false, replies: [callback('started', 'js_generation_started', ['alias']),
            callback('ended', 'js_generation_ended', ['answer', 'alias'], { macroEpoch: 1 }), { state: 'done', result: 'answer' }] });
        const result = begin(f);
        await jest.advanceTimersByTimeAsync(150);
        await expect(result).resolves.toBe('answer');
        expect(f.events.map(entry => entry.event)).toEqual(['js_generation_started', 'js_generation_ended']);
        expect(acks(f).every(entry => entry.args.ok)).toBe(true);
        expect(f.withCallback).not.toHaveBeenCalled();
        expect(f.sourceFlush).not.toHaveBeenCalled();
    });

    test.each(['scope', 'flush'])('failed %s does not advance the handled epoch or replay callbacks', async failure => {
        const f = fixture({ replies: [callback('failed', 'js_generation_started', ['alias'], { macroEpoch: 1 }),
            callback('next', 'js_generation_ended', ['answer', 'alias'], { macroEpoch: 1 }), { state: 'done', result: 'answer' }] });
        if (failure === 'scope') f.withCallback.mockImplementationOnce(async () => { throw Error('Snapshot refresh failed'); });
        else f.sourceFlush.mockRejectedValueOnce(Error('Macro flush failed'));
        const result = begin(f);
        await jest.advanceTimersByTimeAsync(150);
        await expect(result).resolves.toBe('answer');
        expect(f.withCallback.mock.calls.map(([, , refresh]) => refresh)).toEqual([true, true]);
        expect(f.events.map(entry => entry.event)).toEqual(failure === 'scope' ? ['js_generation_ended'] : ['js_generation_started', 'js_generation_ended']);
        expect(acks(f).map(entry => ({ id: entry.args.callbackId, ok: entry.args.ok }))).toEqual([{ id: 'failed', ok: false }, { id: 'next', ok: true }]);
    });

    test('retains only known per-request filters and acknowledges exact boolean results', async () => {
        const filter = jest.fn(async () => 'not boolean');
        const f = fixture();
        const result = begin(f, { injects: [{ content: 'filter', filter }] });
        const filterId = starts(f)[0].args.config.injects[0].filter.__nativeGenerationFilter;
        f.replies.push({ state: 'callback', macroEpoch: 0, callbackId: 'filter', kind: 'filter', filterId }, { state: 'done', result: 'done' });
        await jest.advanceTimersByTimeAsync(150); await result;
        expect(filter).toHaveBeenCalledTimes(1);
        expect(acks(f)[0].args).toMatchObject({ ok: false, error: 'Managed generation inject filter must return a boolean.' });
        await expect(begin(f, { unrelated: () => true })).rejects.toThrow('outside injects[].filter');
        expect(starts(f)).toHaveLength(1);
    });

    test('immediate synchronous stop sends the identical start fingerprint even when start remains unresolved', async () => {
        const f = fixture({ onRequest(operation) { return operation === 'generation.start' ? new Promise(() => {}) : {}; } });
        const input = { generation_id: 'immediate', user_input: 'original' };
        const result = begin(f, input);
        input.user_input = 'later';
        expect(f.window.TavernHelper.stopGenerationById('immediate')).toBe(true);
        expect(f.window.TavernHelper.stopGenerationById('immediate')).toBe(false);
        expect(f.window.TavernHelper.stopAllGeneration()).toBe(true);
        await expect(result).rejects.toThrow('cancelled');
        expect(cancels(f)[0].args).toEqual(starts(f)[0].args);
        expect(cancels(f)[0].args.config.user_input).toBe('original');
        expect(f.calls.map(call => call.operation)).toEqual(['generation.start', 'generation.cancel']);
        expect(f.events).toEqual([{ event: 'generation_stopped', args: ['immediate'] }]);
        expect(f.activeChanges).toEqual([true, false]);
    });

    test.each(['generate', 'generateRaw'].flatMap(method => [false, true].map(array => [method, array])))('%s captures native image File bytes before dispatch (array=%s)', async (method, array) => {
        const bytes = Buffer.from([0, 1, 2, 253, 254, 255, 7]);
        const file = new File([bytes], 'image.png', { type: 'image/png' });
        Object.defineProperty(file, 'arrayBuffer', { value: () => { throw Error('Caller override must not run'); } });
        const f = fixture({ replies: [{ state: 'done', result: 'image reply' }] });
        const input = { generation_id: 'image-capture', user_input: 'original', image: array ? [file, '/user/files/second.png'] : file };
        const result = begin(f, input, method);
        input.user_input = 'changed'; input.image = '/user/files/changed.png';
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).resolves.toBe('image reply');
        expect(starts(f)).toHaveLength(1);
        expect(starts(f)[0].args.config).toEqual({ generation_id: 'image-capture', user_input: 'original',
            image: array ? [`data:image/png;base64,${bytes.toString('base64')}`, '/user/files/second.png'] : `data:image/png;base64,${bytes.toString('base64')}` });
        expect(cancels(f)).toEqual([]);
    });

    test('requested listeners may replace image Files without rewriting the original admission fingerprint', async () => {
        const first = new File(['first'], 'first.png', { type: 'image/png' });
        const f = fixture({ replies: [callback('file-request', 'js_generation_requested', ['image', 'generate', {}]), { state: 'done', result: 'changed image reply' }],
            onEmit(event, ...args) { if (event === 'js_generation_requested') args[2].image = new File(['second'], 'second.png', { type: 'image/png' }); } });
        const result = begin(f, { generation_id: 'image', image: first });
        await jest.advanceTimersByTimeAsync(150);
        await expect(result).resolves.toBe('changed image reply');
        expect(starts(f)[0].args.config.image).toBe(`data:image/png;base64,${Buffer.from('first').toString('base64')}`);
        expect(acks(f)[0].args.value.args[2].image).toBe(`data:image/png;base64,${Buffer.from('second').toString('base64')}`);
        expect(starts(f)).toHaveLength(1); expect(cancels(f)).toEqual([]);
    });

    test.each(['stop', 'dispose', 'freeze'])('%s during native File encoding never admits a request after the read resolves', async action => {
        let resolveRead;
        const read = jest.spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(() => new Promise(resolve => { resolveRead = resolve; }));
        try {
            const f = fixture();
            const result = begin(f, { generation_id: 'encoding', image: new File(['data'], 'image.png', { type: 'image/png' }) });
            expect(resolveRead).toBeDefined();
            if (action === 'stop') expect(f.window.TavernHelper.stopGenerationById('encoding')).toBe(true);
            else if (action === 'dispose') f.bridge.dispose();
            else f.lifecycle('freeze');
            await expect(result).rejects.toThrow(action === 'stop' ? 'cancelled' : 'disposed');
            resolveRead(new ArrayBuffer(4));
            await jest.advanceTimersByTimeAsync(100);
            expect(starts(f)).toEqual([]); expect(cancels(f)).toEqual([]); expect(acks(f)).toEqual([]);
            expect(f.activeChanges).toEqual([true, false]);
        } finally { read.mockRestore(); }
    });

    test.each(['empty', 'oversized', 'unsupported MIME', 'missing MIME', 'aggregate', 'count'])('rejects %s native image files before reading or admitting them', async mode => {
        const file = (size, type = 'image/png') => new File([new Uint8Array(size)], 'image', { type });
        const image = mode === 'empty' ? file(0) : mode === 'oversized' ? file(4 * 1024 * 1024 + 1)
            : mode === 'unsupported MIME' ? file(1, 'image/svg+xml') : mode === 'missing MIME' ? file(1, '')
                : mode === 'aggregate' ? [file(3 * 1024 * 1024), file(3 * 1024 * 1024)] : Array(129).fill(file(1));
        const read = jest.spyOn(Blob.prototype, 'arrayBuffer');
        try {
            const f = fixture();
            await expect(begin(f, { image })).rejects.toThrow(/raster MIME|6 MiB|128 images/);
            expect(read).not.toHaveBeenCalled(); expect(f.calls).toEqual([]);
        } finally { read.mockRestore(); }
    });

    test('a native image read failure releases its local slot without a remote cancellation or replay', async () => {
        const read = jest.spyOn(Blob.prototype, 'arrayBuffer').mockRejectedValueOnce(Error('Local image read failed'));
        try {
            const f = fixture();
            await expect(begin(f, { image: new File(['data'], 'image.png', { type: 'image/png' }) })).rejects.toThrow('Local image read failed');
            expect(f.calls).toEqual([]); expect(f.activeChanges).toEqual([true, false]);
        } finally { read.mockRestore(); }
    });

    test('native Files outside the image field and spoofed Blob objects cannot cross as JSON', async () => {
        const f = fixture();
        await expect(begin(f, { unrelated: new File(['data'], 'image.png', { type: 'image/png' }) })).rejects.toThrow('literal JSON objects');
        await expect(begin(f, { image: { [Symbol.toStringTag]: 'Blob', size: 4, type: 'image/png', arrayBuffer: () => new ArrayBuffer(4) } })).rejects.toThrow('enumerable JSON data');
        expect(f.calls).toEqual([]);
    });

    test.each(['stop', 'dispose'])('%s settles a generation whose requested listener never resolves without blocking other RPC', async action => {
        const f = fixture({ replies: [callback('blocked', 'js_generation_requested', ['suspended', 'generate', {}])], onEmit: () => new Promise(() => {}) });
        const result = begin(f, { generation_id: 'suspended' });
        await jest.advanceTimersByTimeAsync(0);
        expect(f.events).toHaveLength(1);
        await f.window.TavernHelper.getModelList();
        if (action === 'stop') expect(f.window.TavernHelper.stopGenerationById('suspended')).toBe(true);
        else f.lifecycle('pagehide');
        await expect(result).rejects.toThrow(action === 'stop' ? 'cancelled' : 'disposed');
        expect(cancels(f)).toHaveLength(1); expect(acks(f)).toHaveLength(0);
        expect(f.events.map(event => event.event)).toEqual(action === 'stop' ? ['js_generation_requested', 'generation_stopped'] : ['js_generation_requested']);
        await jest.advanceTimersByTimeAsync(1000);
        expect(starts(f)).toHaveLength(1);
        expect(cancels(f)).toHaveLength(1);
        expect(acks(f)).toHaveLength(0);
    });
    test('observes backend terminal cancellation while a source listener remains suspended', async () => {
        let finishListener;
        const listener = new Promise(resolve => { finishListener = resolve; });
        const terminal = { state: 'error', error: { code: 'cancelled', message: 'Stopped by another owner.' }, observation: { status: 'cancelled' } };
        const f = fixture({ replies: [callback('blocked', 'js_generation_requested', ['external', 'generate', {}]), terminal], onEmit: () => listener });
        const result = begin(f, { generation_id: 'external' });
        await jest.advanceTimersByTimeAsync(0);
        expect(f.events).toHaveLength(1);
        expect(f.activeChanges).toEqual([true]);
        await jest.advanceTimersByTimeAsync(50);
        await expect(result).rejects.toMatchObject({ message: 'Stopped by another owner.', code: 'cancelled', observation: terminal.observation });
        expect(f.activeChanges).toEqual([true, false]);
        expect(f.calls.filter(call => call.operation === 'generation.poll')).toHaveLength(2);
        expect(cancels(f)).toHaveLength(0);
        expect(acks(f)).toHaveLength(0);
        finishListener();
        await jest.advanceTimersByTimeAsync(0);
        expect(acks(f)).toHaveLength(0);
    });

    test('empty stop-all is a successful no-op', () => {
        const f = fixture();
        expect(f.window.TavernHelper.stopAllGeneration()).toBe(true);
        expect(f.window.TavernHelper.stopAllGeneration()).toBe(true);
        expect(cancels(f)).toHaveLength(0);
        expect(f.events).toHaveLength(0);
    });

    test('stop from inside a suspended event callback uses the independent cancellation transport', async () => {
        let f;
        f = fixture({ replies: [callback('blocked', 'js_stream_token_received_incrementally', ['part', 'stream'])], onEmit(event) {
            if (event !== 'js_stream_token_received_incrementally') return;
            expect(f.window.TavernHelper.stopGenerationById('stream')).toBe(true);
            return new Promise(() => {});
        } });
        const result = begin(f, { generation_id: 'stream', should_stream: true });
        const rejected = expect(result).rejects.toThrow('cancelled');
        await jest.advanceTimersByTimeAsync(0);
        await rejected;
        expect(cancels(f)).toHaveLength(1); expect(acks(f)).toHaveLength(0);
    });

    test.each(['js_generation_requested', 'chat_completion_settings_ready', 'js_stream_token_received_incrementally', 'js_generation_ended'])('stop settles a suspended %s listener and never dispatches a later ended callback', async event => {
        const args = event === 'js_generation_requested' ? ['suspended', 'generate', {}] : event === 'chat_completion_settings_ready' ? [{ model: 'test', temperature: 0.6 }] : ['part', 'suspended'];
        const f = fixture({ replies: [callback('blocked', event, args), callback('late', 'js_generation_ended', ['late', 'suspended'])], onEmit(name) {
            if (name === event) return new Promise(() => {});
        } });
        const result = begin(f, { generation_id: 'suspended' });
        await jest.advanceTimersByTimeAsync(0);
        expect(f.activeChanges).toEqual([true]);
        expect(f.window.TavernHelper.stopGenerationById('suspended')).toBe(true);
        expect(f.activeChanges).toEqual([true, false]);
        await expect(result).rejects.toThrow('cancelled');
        await jest.advanceTimersByTimeAsync(1000);
        expect(f.events.map(item => item.event)).toEqual([event, 'generation_stopped']);
        expect(acks(f)).toHaveLength(0);
        expect(f.calls.filter(call => call.operation === 'generation.poll')).toHaveLength(1);
    });

    test('a recursive stopped listener cannot cancel twice and its failure is diagnostic only', async () => {
        let f;
        f = fixture({ onEmit(event, id) {
            if (event !== 'generation_stopped') return;
            expect(id).toBe('recursive');
            expect(f.window.TavernHelper.stopGenerationById(id)).toBe(false);
            throw Error('stopped listener failed');
        } });
        const result = begin(f, { generation_id: 'recursive' });
        expect(f.window.TavernHelper.stopGenerationById('recursive')).toBe(true);
        await expect(result).rejects.toThrow('cancelled');
        await jest.advanceTimersByTimeAsync(0);
        expect(f.events).toEqual([{ event: 'generation_stopped', args: ['recursive'] }]);
        expect(cancels(f)).toHaveLength(1);
        expect(f.diagnostics.map(error => error.message)).toEqual(['stopped listener failed']);
    });

    test('a stop racing an already-dispatched server stopped listener does not notify twice', async () => {
        let f;
        f = fixture({ replies: [callback('native-stop', 'generation_stopped', ['racing'])], onEmit(event, id) {
            if (event !== 'generation_stopped') return;
            expect(f.window.TavernHelper.stopGenerationById(id)).toBe(true);
            return new Promise(() => {});
        } });
        const result = begin(f, { generation_id: 'racing' });
        const rejected = expect(result).rejects.toThrow('cancelled');
        await jest.advanceTimersByTimeAsync(0);
        await rejected;
        expect(f.events).toEqual([{ event: 'generation_stopped', args: ['racing'] }]);
        expect(cancels(f)).toHaveLength(1);
        expect(acks(f)).toHaveLength(0);
    });

    test('one stop-all cancels every active alias exactly once', async () => {
        const f = fixture();
        const first = begin(f, { generation_id: 'same' }), second = begin(f, { generation_id: 'same' }, 'generateRaw');
        expect(f.activeChanges).toEqual([true]);
        expect(f.window.TavernHelper.stopAllGeneration()).toBe(true);
        expect(f.window.TavernHelper.stopAllGeneration()).toBe(true);
        await expect(first).rejects.toThrow('cancelled'); await expect(second).rejects.toThrow('cancelled');
        expect(cancels(f)).toHaveLength(2);
        expect(new Set(starts(f).map(call => call.args.invocationId)).size).toBe(2);
        expect(starts(f).every(call => call.args.invocationId !== 'same')).toBe(true);
        expect(f.activeChanges).toEqual([true, false]);
    });

    test.each(['generation.start', 'generation.ack'])('lost %s reply is not retried and never reruns a user callback', async lost => {
        const f = fixture({ onRequest(operation) {
            if (operation === lost) throw Error('Lost reply; outcome uncertain.');
            if (operation === 'generation.poll') return callback('once', 'js_generation_started', ['alias']);
            return {};
        } });
        const result = begin(f);
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).rejects.toThrow('outcome uncertain');
        expect(starts(f)).toHaveLength(1);
        expect(f.events).toHaveLength(lost === 'generation.ack' ? 1 : 0);
        expect(acks(f)).toHaveLength(lost === 'generation.ack' ? 1 : 0);
        expect(cancels(f)).toHaveLength(1);
    });

    test('reassembles complete chunked callbacks and output before dispatching or acknowledging', async () => {
        const large = '🍵'.repeat(20000);
        const event = callback('large', 'js_generation_ended', [large, 'alias']);
        const serialized = JSON.stringify(event);
        let acknowledged = false;
        const f = fixture({ onRequest(operation, args) {
            if (operation === 'generation.ack') { acknowledged = true; return { acknowledged: true }; }
            if (operation !== 'generation.poll') return {};
            const json = acknowledged ? JSON.stringify({ state: 'done', result: { content: large, reasoning: 'full reasoning' } }) : serialized;
            const offset = args.offset ?? 0;
            const next = Math.min(offset + 32768, json.length);
            return { state: 'chunk', offset, nextOffset: next === json.length ? null : next, totalLength: json.length, json: json.slice(offset, next) };
        } });
        const result = begin(f);
        await jest.advanceTimersByTimeAsync(150);
        await expect(result).resolves.toEqual({ content: large, reasoning: 'full reasoning' });
        expect(f.events).toEqual([{ event: 'js_generation_ended', args: [large, 'alias'] }]);
        expect(acks(f)).toHaveLength(1);
        expect(f.calls.filter(call => call.operation === 'generation.poll').map(call => call.args.offset ?? 0)).toEqual([0, 32768, 0, 32768]);
    });

    test('reassembles encoded output exceeding eight MiB without truncating provider-valid control characters', async () => {
        const content = '\u0001'.repeat(Math.ceil(8 * 1024 * 1024 / 6) + 1) + '尾';
        const json = JSON.stringify({ state: 'done', result: content });
        expect(json.length).toBeGreaterThan(8 * 1024 * 1024);
        const f = fixture({ onRequest(operation, args) {
            if (operation !== 'generation.poll') return {};
            const offset = args.offset ?? 0, next = Math.min(offset + 32768, json.length);
            return { state: 'chunk', offset, nextOffset: next === json.length ? null : next, totalLength: json.length, json: json.slice(offset, next) };
        } });
        await expect(begin(f, { generation_id: 'large-escaped-output' })).resolves.toBe(content);
        expect(f.events).toHaveLength(0);
        expect(acks(f)).toHaveLength(0);
        expect(cancels(f)).toHaveLength(0);
    });

    test('rejects invalid chunks without executing or acknowledging partial callbacks', async () => {
        const f = fixture({ replies: [{ state: 'chunk', offset: 1, nextOffset: null, totalLength: 40000, json: 'partial callback' }] });
        const result = begin(f);
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).rejects.toThrow('Invalid managed generation response chunk');
        expect(f.events).toEqual([]); expect(acks(f)).toEqual([]);
    });

    test('discovery uses only the private named closure and propagates canonical error observations', async () => {
        const observation = { requestId: randomUUID(), status: 'unknown' };
        const f = fixture({ onRequest(operation) {
            if (operation === 'generation.models') return ['a-model'];
            if (operation === 'generation.poll') return { state: 'error', error: { code: 'unknown', message: 'Inspect retained outcome.', retryable: false, details: { requestId: observation.requestId } }, observation };
            return {};
        } });
        await expect(f.window.TavernHelper.getModelList({ api: 'current' })).resolves.toEqual(['a-model']);
        expect(f.window.TavernHelper.getProxyPresetNames()).toEqual(['Named']);
        const result = begin(f); await jest.advanceTimersByTimeAsync(100);
        await expect(result).rejects.toMatchObject({ message: 'Inspect retained outcome.', code: 'unknown', observation });
        expect(f.calls[0]).toEqual({ operation: 'generation.models', args: { option: { api: 'current' } } });
    });
});

describe('source impersonation composer boundary', () => {
    const input = (callbackId, text) => ({ state: 'callback', macroEpoch: 0, callbackId, kind: 'sourceImpersonateInput', text });
    test.each([false, true])('writes each owned input once and relays only runtime lifecycle (group=%s)', async group => {
        const { window } = parseHTML('<html><body><form><textarea id="send_textarea">Retained draft</textarea></form></body></html>');
        const composer = window.document.querySelector('#send_textarea'), writes = [], bubbling = [];
        composer.parentElement.addEventListener('input', event => bubbling.push([event.target.value, event.bubbles]));
        const processCommands = jest.fn(async () => false), getStoppingStrings = jest.fn(() => ['User stop']);
        const writeImpersonateInput = jest.fn(text => {
            expect(f.callbackIdentity).toEqual({ invocationId: starts(f)[0].args.invocationId, callbackId: expect.stringMatching(/^input-/) });
            composer.value = text; composer.dispatchEvent(new window.Event('input', { bubbles: true })); writes.push(text);
        });
        const output = { state: 'callback', macroEpoch: 0, callbackId: 'cleanup', kind: 'sourceOutput', sourceOrdinary: true, type: 'impersonate', text: '  User reply  ', streamFinal: true };
        const f = fixture({ takeInput: jest.fn(), processCommands, writeImpersonateInput, getStoppingStrings,
            onActivateSendButtons(ended, events) { if (!ended) return events.emit('generation_ended', 1); },
            onEmit(event) { if (event === 'impersonate_ready') expect(composer.value).toBe('User reply'); },
            replies: [
                ...(group ? [callback('wrapper', 'group_wrapper_started', [{}]), callback('member', 'group_member_drafted', [0])] : []),
                ...(!group ? [{ state: 'callback', kind: 'sourceControls', callbackId: 'controls', macroEpoch: 0 }] : []),
                { state: 'callback', macroEpoch: 0, callbackId: 'commands', kind: 'sourceOrdinaryCommands' },
                input('input-empty', ''), input('input-partial', '*Partial*'), input('input-partial', '*Partial*'), output,
                input('input-final', 'User reply'), callback('ready', 'impersonate_ready', ['User reply']), callback('ended', 'generation_ended', [1]),
                ...(group ? [callback('finished', 'group_wrapper_finished', [{}])] : []), { state: 'done', result: 'User reply' },
            ] });
        const result = beginSource(f, ['impersonate'], 'generateSourceOrdinary'); await jest.advanceTimersByTimeAsync(600);
        await expect(result).resolves.toBe('User reply'); expect(writes).toEqual(['', '*Partial*', 'User reply']);
        expect(processCommands).toHaveBeenCalledTimes(1);
        expect(getStoppingStrings).toHaveBeenCalledWith(false, true);
        expect(f.cleanUpMessage).toHaveBeenCalledWith({ getMessage: output.text, isImpersonate: true, isContinue: false, displayIncompleteSentences: false, stoppingStrings: ['User stop'] });
        expect(f.events.filter(row => ['impersonate_ready', 'generation_ended', 'message_received', 'character_message_rendered'].includes(row.event))).toEqual([
            { event: 'impersonate_ready', args: ['User reply'] }, { event: 'generation_ended', args: [1] },
        ]);
        expect(bubbling).toEqual([['', true], ['*Partial*', true], ['User reply', true]]); expect(f.sourceListeners.size).toBe(0);
    });
    test.each([
        { type: 'normal' }, { type: 'quiet' }, { dryRun: true }, { text: 1 }, { text: null }, { text: 'x'.repeat(8_388_609) }, { bound: false }, { method: 'generateSourceQuiet' }, { method: 'generateSourceRaw' },
    ])('rejects malformed or unauthorized input callbacks without composer writes', async ({ type = 'impersonate', dryRun = false, text = 'Forbidden', bound = true, method = 'generateSourceOrdinary' }) => {
        const write = jest.fn(), f = fixture({ takeInput: jest.fn(), writeImpersonateInput: bound ? write : undefined,
            replies: [input('forbidden', text), { state: 'error', error: { message: 'Rejected input' } }] });
        const result = beginSource(f, method === 'generateSourceOrdinary' ? [type, {}, dryRun] : [{}], method);
        await jest.advanceTimersByTimeAsync(100); await expect(result).rejects.toThrow('Rejected input');
        expect(write).not.toHaveBeenCalled(); expect(acks(f)[0].args).toMatchObject({ ok: false, error: 'Invalid source impersonation input callback.' });
    });
    test.each(['stop', 'pagehide', 'freeze'])('retirement while the callback owner is suspended prevents late writes and ACK (%s)', async mode => {
        let resume; const suspended = new Promise(resolve => { resume = resolve; }), write = jest.fn();
        const f = fixture({ takeInput: jest.fn(), writeImpersonateInput: write, replies: [input('pending', 'Late text')] });
        f.withCallback.mockImplementation(async (_identity, run) => { await suspended; await run(); });
        const result = beginSource(f, ['impersonate'], 'generateSourceOrdinary'); await jest.advanceTimersByTimeAsync(0);
        if (mode === 'stop') f.bridge.stopSourceQuietGenerations(); else f.lifecycle(mode);
        await expect(result).rejects.toThrow(/cancel|disposed/i); resume(); await jest.advanceTimersByTimeAsync(100);
        expect(write).not.toHaveBeenCalled(); expect(acks(f)).toEqual([]); expect(cancels(f)).toHaveLength(1);
    });
    test('uses impersonation stopping strings and incomplete-sentence cleanup for stream packets', async () => {
        const getStoppingStrings = jest.fn(() => ['User stop']);
        const output = { state: 'callback', macroEpoch: 0, callbackId: 'partial-cleanup', kind: 'sourceOutput', sourceOrdinary: true, type: 'impersonate', text: '*Partial', swipeStream: true };
        const f = fixture({ takeInput: jest.fn(), writeImpersonateInput: jest.fn(), getStoppingStrings, replies: [output, { state: 'done' }] });
        const result = beginSource(f, ['impersonate'], 'generateSourceOrdinary'); await jest.advanceTimersByTimeAsync(100); await result;
        expect(getStoppingStrings).toHaveBeenCalledWith(false, true);
        expect(f.cleanUpMessage).toHaveBeenCalledWith({ getMessage: '*Partial', isImpersonate: true, isContinue: false, displayIncompleteSentences: true, stoppingStrings: ['User stop'] });
        expect(acks(f)[0].args).toMatchObject({ ok: true, value: '*Partial' });
    });
    test('rejects normal textarea consumption during impersonation inside a group wrapper', async () => {
        const takeInput = jest.fn();
        const f = fixture({ takeInput, writeImpersonateInput: jest.fn(), replies: [
            callback('wrapper', 'group_wrapper_started', [{}]),
            { state: 'callback', macroEpoch: 0, callbackId: 'consume', kind: 'sourceOrdinaryInput', type: 'normal' },
            { state: 'error', error: { message: 'Input preserved' } },
        ] });
        const result = beginSource(f, ['impersonate'], 'generateSourceOrdinary'); await jest.advanceTimersByTimeAsync(150);
        await expect(result).rejects.toThrow('Input preserved'); expect(takeInput).not.toHaveBeenCalled();
        expect(acks(f).find(call => call.args.callbackId === 'consume').args.ok).toBe(false);
    });
    test.each(['sourceStream', 'sourceTranscript'])('rejects a transcript callback even inside an impersonating group wrapper (%s)', async kind => {
        const publish = jest.fn(), begin = jest.fn();
        const f = fixture({ takeInput: jest.fn(), writeImpersonateInput: jest.fn(), publishOrdinaryTranscript: publish, stream: { begin }, replies: [
            callback('wrapper', 'group_wrapper_started', [{}]),
            { state: 'callback', macroEpoch: 0, callbackId: 'forbidden-transcript', kind, payload: { phase: 'start', type: 'normal' } },
            { state: 'error', error: { message: 'No transcript mutation' } },
        ] });
        const result = beginSource(f, ['impersonate'], 'generateSourceOrdinary'); await jest.advanceTimersByTimeAsync(150);
        await expect(result).rejects.toThrow('No transcript mutation'); expect(publish).not.toHaveBeenCalled(); expect(begin).not.toHaveBeenCalled();
        expect(acks(f).find(call => call.args.callbackId === 'forbidden-transcript').args.ok).toBe(false);
    });
    test.each([{ type: 'impersonate', group: false }, { type: 'impersonate', group: true }, { type: 'continue', group: false }])('rejects excluded tool catalogs, recursion and normal receipts without touching the composer: %j', async ({ type, group }) => {
        const publish = jest.fn(), write = jest.fn(), snapshot = jest.fn(async () => []);
        const receipt = { state: 'callback', macroEpoch: 0, callbackId: 'tool-receipt', kind: 'sourceTranscript', payload: {
            type: 'normal', intermediate: true, from: 1, messages: [{ mes: 'Forbidden tool invocation' }], metadata: {}, messageIndex: 1, fromStream: false,
        } };
        const f = fixture({ takeInput: jest.fn(), writeImpersonateInput: write, publishOrdinaryTranscript: publish,
            functionTools: { snapshot }, replies: [
                ...(group ? [callback('wrapper', 'group_wrapper_started', [{}])] : []),
                { state: 'callback', macroEpoch: 0, callbackId: 'tools', kind: 'sourceTools', depth: 0 }, receipt, receipt,
                { state: 'callback', macroEpoch: 0, callbackId: 'round', kind: 'sourceToolRound', depth: 1 },
                { state: 'error', error: { message: 'Excluded tools rejected' } },
            ] });
        const result = beginSource(f, [type], 'generateSourceOrdinary'); await jest.advanceTimersByTimeAsync(300);
        await expect(result).rejects.toThrow('Excluded tools rejected');
        expect(snapshot).not.toHaveBeenCalled(); expect(publish).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
        for (const callbackId of ['tools', 'tool-receipt', 'round']) {
            expect(acks(f).filter(call => call.args.callbackId === callbackId).map(call => call.args.ok)).toEqual([false]);
        }
    });
});

describe('source ordinary command preprocessing', () => {
    test('authorized input commitment consumes once and a repeated transport callback cannot replay it', async () => {
        const commit = { state: 'callback', macroEpoch: 0, callbackId: 'commit-input', kind: 'sourceOrdinaryInputCommit' };
        let draft = 'Final literal input';
        const commitInput = jest.fn(signal => { expect(signal.aborted).toBe(false); draft = ''; });
        const f = fixture({ takeInput: () => draft, commitInput, replies: [commit, commit, { state: 'done' }] });
        const result = beginSource(f, ['normal'], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(150); await expect(result).resolves.toBeUndefined();
        expect(draft).toBe(''); expect(commitInput).toHaveBeenCalledTimes(1);
        expect(acks(f).filter(call => call.args.callbackId === commit.callbackId).map(call => call.args.ok)).toEqual([true]);
    });
    test.each([true, false])('observes source offline status without a macro write frame (connected=%s)', async connected => {
        const observation = { state: 'callback', macroEpoch: 0, callbackId: 'connection', kind: 'sourceConnection' };
        const f = fixture({ takeInput: () => '', replies: [observation, observation, { state: 'done' }] });
        f.script.updateOnlineStatus(connected ? 'Valid' : 'no_connection');
        const result = beginSource(f, ['normal'], 'generateSourceOrdinary'); await jest.advanceTimersByTimeAsync(100);
        await expect(result).resolves.toBeUndefined();
        expect(acks(f).filter(call => call.args.callbackId === 'connection').map(call => call.args)).toEqual([expect.objectContaining({ ok: true, value: connected })]);
        expect(f.withCallback).not.toHaveBeenCalled(); expect(f.sourceFlush).not.toHaveBeenCalled();
    });

    const commands = { state: 'callback', kind: 'sourceOrdinaryCommands', callbackId: 'ordinary-commands', macroEpoch: 0 };

    test.each(['normal', undefined, 'continue'].flatMap(type => [false, true].flatMap(automatic_trigger => [false, true].map(interrupted => ({ type, automatic_trigger, interrupted })))))('scopes and acknowledges commands once without consuming until after-commands: %j', async ({ type, automatic_trigger, interrupted }) => {
        let input = 'Original draft';
        const stages = [];
        const processCommands = jest.fn(async signal => {
            expect(signal.aborted).toBe(false);
            expect(input).toBe('Started draft');
            expect(f.callbackIdentity).toEqual({ invocationId: starts(f)[0].args.invocationId, callbackId: commands.callbackId });
            stages.push('commands');
            await Promise.resolve();
            return interrupted;
        });
        const takeInput = jest.fn(() => { stages.push('input'); const value = input; input = ''; return value; });
        const flushEphemeralStoppingStrings = jest.fn();
        const f = fixture({ processCommands, takeInput, flushEphemeralStoppingStrings, onEmit(event) {
            if (event === 'generation_started') { stages.push('started'); input = 'Started draft'; }
            if (event === 'GENERATION_AFTER_COMMANDS') { stages.push('after'); input = '/literal after hook'; }
        }, replies: [callback('started', 'generation_started', [type, { automatic_trigger }, false]), commands, structuredClone(commands),
            ...(interrupted ? [] : [callback('after', 'GENERATION_AFTER_COMMANDS', [type, { automatic_trigger }, false]), { state: 'callback', kind: 'sourceOrdinaryInput', callbackId: 'input', macroEpoch: 0, type: type ?? 'normal' }]), { state: 'done', ...(interrupted ? { sourceQuietUnblocked: true } : {}) }] });
        const result = beginSource(f, [type, { automatic_trigger }], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(250); await expect(result).resolves.toBeUndefined();
        expect(processCommands).toHaveBeenCalledTimes(1);
        expect(acks(f).filter(call => call.args.callbackId === commands.callbackId).map(call => ({ ok: call.args.ok, value: call.args.value }))).toEqual([{ ok: true, value: interrupted }]);
        expect(stages).toEqual(interrupted ? ['started', 'commands'] : ['started', 'commands', 'after', 'input']);
        expect(takeInput).toHaveBeenCalledTimes(interrupted ? 0 : 1);
        expect(flushEphemeralStoppingStrings).toHaveBeenCalledTimes(interrupted ? 1 : 0);
        expect(f.flushWorldInfoInjections).toHaveBeenCalledTimes(interrupted ? 1 : 0);
        if (!interrupted) {
            expect(takeInput).toHaveBeenCalledWith(type ?? 'normal', automatic_trigger, expect.any(AbortSignal));
            expect(acks(f).find(call => call.args.callbackId === 'input').args.value).toBe('/literal after hook');
        }
        expect(f.controlCalls).toEqual(interrupted ? ['activate'] : []);
        expect(f.events.some(row => row.event.startsWith('js_generation_'))).toBe(false);
        expect(f.quietSignals).toHaveLength(1);
    });

    test.each([['normal', true], ['swipe', false], ['regenerate', false], [null, false]])('rejects commands outside non-dry ordinary input flow (%s, dry=%s)', async (type, dryRun) => {
        const processCommands = jest.fn(async () => true), takeInput = jest.fn(() => 'Untouched');
        const f = fixture({ processCommands, takeInput, replies: [commands, { state: 'error', error: { message: 'Invalid commands' } }] });
        const result = beginSource(f, [type, {}, dryRun], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(100); await expect(result).rejects.toThrow('Invalid commands');
        expect(processCommands).not.toHaveBeenCalled(); expect(takeInput).not.toHaveBeenCalled();
        expect(acks(f)[0].args).toMatchObject({ ok: false, callbackId: commands.callbackId });
    });

    test('rejects a command callback for Helper generation without invoking source commands', async () => {
        const processCommands = jest.fn(async () => true);
        const f = fixture({ processCommands, replies: [commands, { state: 'error', error: { message: 'Wrong method' } }] });
        const result = begin(f);
        await jest.advanceTimersByTimeAsync(100); await expect(result).rejects.toThrow('Wrong method');
        expect(processCommands).not.toHaveBeenCalled(); expect(acks(f)[0].args.ok).toBe(false);
    });

    test.each(['missing', undefined, null, 0, 'true', {}])('fails rather than pretending command execution for an invalid adapter result (%#)', async value => {
        const processCommands = value === 'missing' ? undefined : jest.fn(async () => value);
        const takeInput = jest.fn(() => 'Untouched');
        const f = fixture({ processCommands, takeInput, replies: [commands, { state: 'error', error: { message: 'Command processing failed' } }] });
        const result = beginSource(f, ['normal'], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(100); await expect(result).rejects.toThrow('Command processing failed');
        expect(acks(f)[0].args.ok).toBe(false); expect(takeInput).not.toHaveBeenCalled(); expect(f.controlCalls).toEqual([]);
    });

    test.each([false, true].flatMap(interrupted => ['stop', 'dispose'].map(action => ({ interrupted, action }))))('fences late command completion and ACK after cancellation: %j', async ({ interrupted, action }) => {
        let release;
        const processCommands = jest.fn(() => new Promise(resolve => { release = resolve; }));
        const takeInput = jest.fn(() => 'Late draft');
        const flushEphemeralStoppingStrings = jest.fn();
        const f = fixture({ processCommands, takeInput, flushEphemeralStoppingStrings, replies: [callback('started', 'generation_started', ['normal', {}, false]), commands] });
        const result = beginSource(f, ['normal'], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(100);
        expect(processCommands).toHaveBeenCalledTimes(1);
        const signal = processCommands.mock.calls[0][0], flushes = f.sourceFlush.mock.calls.length;
        if (action === 'dispose') f.bridge.dispose(); else await f.eventSource.emit('generation_stopped');
        await expect(result).rejects.toThrow(action === 'dispose' ? /disposed/ : /Cancelled/);
        expect(signal.aborted).toBe(true);
        release(interrupted);
        await jest.advanceTimersByTimeAsync(100);
        expect(acks(f).map(call => call.args.callbackId)).toEqual(['started']);
        expect(f.sourceFlush).toHaveBeenCalledTimes(flushes);
        expect(takeInput).not.toHaveBeenCalled(); expect(f.controlCalls).toEqual([]);
        expect(flushEphemeralStoppingStrings).not.toHaveBeenCalled();
        expect(f.flushWorldInfoInjections).not.toHaveBeenCalled();
        expect(cancels(f)).toHaveLength(1);
    });

    test('drains scoped effects before one command ACK and never replays after its response is lost', async () => {
        const queue = [commands, structuredClone(commands)];
        const processCommands = jest.fn(async () => false), takeInput = jest.fn(() => 'Untouched');
        const f = fixture({ processCommands, takeInput, onRequest(operation) {
            if (operation === 'generation.poll') return queue.shift() ?? commands;
            if (operation === 'generation.ack') {
                expect(f.callbackIdentity).toBeUndefined();
                expect(f.sourceFlush).toHaveBeenCalledTimes(1);
                throw Error('Lost command acknowledgement');
            }
            return {};
        } });
        const result = beginSource(f, ['normal'], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(100); await expect(result).rejects.toThrow('Lost command acknowledgement');
        expect(processCommands).toHaveBeenCalledTimes(1); expect(acks(f)).toHaveLength(1); expect(starts(f)).toHaveLength(1);
        expect(takeInput).not.toHaveBeenCalled(); expect(cancels(f)).toHaveLength(1);
    });
});

describe('source ordinary structured output browser boundary', () => {
    const schema = { name: 'Answer', value: { type: 'object' } };
    const controls = { state: 'callback', kind: 'sourceControls', callbackId: 'schema-controls', macroEpoch: 0 };

    test.each(['normal', 'regenerate', 'continue', 'swipe'])('returns %s schema text without cleanup and unblocks owned controls before resolving', async type => {
        const order = [], flush = jest.fn(() => order.push('flush'));
        const f = fixture({ takeInput: jest.fn(), flushEphemeralStoppingStrings: flush,
            replies: [controls, { state: 'done', result: '{"answer":"Ada: unfinished"}', sourceQuietUnblocked: true }],
        });
        const result = beginSource(f, [type, { jsonSchema: schema }], 'generateSourceOrdinary').then(value => { order.push('result'); return value; });
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).resolves.toBe('{"answer":"Ada: unfinished"}');
        expect(f.controlCalls).toEqual(['deactivate', 'activate']); expect(order).toEqual(['flush', 'result']);
        expect(f.flushWorldInfoInjections).toHaveBeenCalledTimes(1);
        expect(f.cleanUpMessage).not.toHaveBeenCalled(); expect(f.processReasoning).not.toHaveBeenCalled();
        expect(f.trimToEndSentence).not.toHaveBeenCalled(); expect(f.removeReasoningFromString).not.toHaveBeenCalled();
        expect(acks(f)).toHaveLength(1); expect(cancels(f)).toEqual([]);
    });

    test('observing a retained schema result never replays source unblocking or cleanup', async () => {
        const flush = jest.fn(), f = fixture({ takeInput: jest.fn(), flushEphemeralStoppingStrings: flush,
            replies: [{ state: 'done', result: '{}', sourceQuietUnblocked: true }],
        });
        await expect(beginSource(f, ['normal', { jsonSchema: schema }], 'generateSourceOrdinary')).resolves.toBe('{}');
        expect(f.controlCalls).toEqual([]); expect(flush).not.toHaveBeenCalled(); expect(f.cleanUpMessage).not.toHaveBeenCalled();
        expect(f.flushWorldInfoInjections).not.toHaveBeenCalled();
        expect(acks(f)).toEqual([]);
    });

    test.each([false, true])('only handled schema provider errors clear stops (%s)', async handled => {
        const flush = jest.fn(), f = fixture({ takeInput: jest.fn(), flushEphemeralStoppingStrings: flush,
            replies: [controls, { state: 'error', ...(handled ? { sourceQuietUnblocked: true } : {}), error: { message: 'Provider failed' } }],
        });
        const result = beginSource(f, ['normal', { jsonSchema: schema }], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(100); await expect(result).rejects.toThrow('Provider failed');
        expect(f.controlCalls).toEqual(['deactivate', 'activate']); expect(flush).toHaveBeenCalledTimes(handled ? 1 : 0);
        expect(f.flushWorldInfoInjections).toHaveBeenCalledTimes(handled ? 1 : 0);
        expect(f.cleanUpMessage).not.toHaveBeenCalled(); expect(f.processReasoning).not.toHaveBeenCalled();
    });
    test.each(['normal', 'regenerate', 'continue', 'swipe'].flatMap(type => [false, true].flatMap(requiresReview => [false, true].map(stream => ({ type, requiresReview, stream })))))('returns boxed text and a distinct cleanup chunk: %j', async ({ type, requiresReview, stream }) => {
        const raw = '  <think>retained</think>provider unfinished  ', chunk = '  source chunk  ';
        const text = type === 'continue' ? `Original continuation prefix${raw}` : raw;
        const order = [], stoppingStrings = ['Source stop', 'Ephemeral stop'], finalText = 'Cleaned full source text';
        const output = { state: 'callback', macroEpoch: 0, callbackId: `stream-${type}`, kind: 'sourceOutput', sourceOrdinary: true, text: raw, type };
        const final = { ...output, callbackId: `stream-${type}-final`, text, streamFinal: true };
        const cleanUpMessage = jest.fn(() => {
            expect(f.callbackIdentity).toEqual({ invocationId: starts(f)[0].args.invocationId, callbackId: expect.stringMatching(new RegExp(`^stream-${type}`)) });
            order.push('cleanup');
            return f.callbackIdentity.callbackId === final.callbackId ? finalText : chunk;
        });
        const f = fixture({ takeInput: jest.fn(), stoppingStrings, cleanUpMessage, flushEphemeralStoppingStrings: () => order.push('stops'),
            replies: [controls, output, structuredClone(output), ...(stream ? [final, structuredClone(final)] : []), { state: 'done', result: text, sourceOrdinary: { messageChunk: chunk, ...(stream ? { fromStream: true } : {}) }, sourceQuietUnblocked: true, requiresReview }],
            sourceFlush: jest.fn(async () => { expect(f.callbackIdentity).toBeDefined(); order.push('flush'); }),
            onRequest(operation) {
                if (operation === 'generation.poll') return f.replies.shift();
                if (operation === 'generation.ack') { expect(f.callbackIdentity).toBeUndefined(); order.push('ack'); }
                return {};
            },
        });
        const result = beginSource(f, [type], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(200);
        const value = await result;
        expect(value).toBeInstanceOf(String); expect(value.valueOf()).toBe(text);
        expect(value.messageChunk).toBe(chunk);
        expect(value.fromStream).toBe(stream ? true : undefined);
        expect(Object.getOwnPropertyDescriptor(value, 'messageChunk')).toEqual({ value: chunk, writable: false, enumerable: false, configurable: false });
        expect(Object.getOwnPropertyDescriptor(value, 'fromStream')).toEqual(stream ? { value: true, writable: false, enumerable: false, configurable: false } : undefined);
        expect(cleanUpMessage).toHaveBeenCalledTimes(stream ? 2 : 1);
        expect(cleanUpMessage).toHaveBeenNthCalledWith(1, { getMessage: raw, isImpersonate: false, isContinue: type === 'continue', displayIncompleteSentences: false });
        expect(acks(f).find(call => call.args.callbackId === output.callbackId).args.value).toBe(chunk);
        if (stream) {
            expect(cleanUpMessage).toHaveBeenNthCalledWith(2, { getMessage: text, isImpersonate: false, isContinue: type === 'continue', displayIncompleteSentences: false, stoppingStrings });
            expect(acks(f).find(call => call.args.callbackId === final.callbackId).args.value).toBe(finalText);
        }
        expect(f.controlCalls).toEqual(['deactivate', 'activate']);
        expect(order).toEqual(['flush', 'ack', 'cleanup', 'flush', 'ack', ...(stream ? ['cleanup', 'flush', 'ack'] : []), 'stops']);
        expect(f.processReasoning).not.toHaveBeenCalled(); expect(f.trimToEndSentence).not.toHaveBeenCalled(); expect(f.removeReasoningFromString).not.toHaveBeenCalled();
        expect(f.diagnostics).toHaveLength(requiresReview ? 1 : 0);
    });

    test.each(['normal', 'regenerate', 'swipe'].flatMap(type => [false, true].map(swipeStream => ({ type, swipeStream }))))('ordinary alternate cleanup uses source swipe options once: %j', async ({ type, swipeStream }) => {
        const stoppingStrings = ['Source stop', 'Ephemeral stop'], chunk = 'Clean alternate';
        const output = { state: 'callback', macroEpoch: 0, callbackId: 'ordinary-alternate', kind: 'sourceOutput', sourceOrdinary: true, text: 'Raw alternate', type, swipeStream };
        const f = fixture({ takeInput: jest.fn(), stoppingStrings, cleanUpMessage: jest.fn(() => chunk),
            replies: [output, structuredClone(output), { state: 'done', result: 'Main result', sourceOrdinary: { messageChunk: 'Main chunk', ...(swipeStream ? { fromStream: true } : {}) } }],
        });
        const result = beginSource(f, [type], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(150);
        const value = await result;
        expect(String(value)).toBe('Main result'); expect(value.messageChunk).toBe('Main chunk');
        expect(value.fromStream).toBe(swipeStream ? true : undefined);
        expect(f.cleanUpMessage).toHaveBeenCalledTimes(1);
        expect(f.cleanUpMessage).toHaveBeenCalledWith({ getMessage: output.text, isImpersonate: false, isContinue: false, displayIncompleteSentences: swipeStream,
            ...(swipeStream ? { stoppingStrings } : {}) });
        expect(f.processReasoning).not.toHaveBeenCalled();
        expect(acks(f)).toHaveLength(1); expect(acks(f)[0].args).toMatchObject({ ok: true, value: chunk });
        expect(f.events).toEqual([]); expect(cancels(f)).toEqual([]);
    });

    test.each([false, true])('ordinary final cleanup runs after source reasoning and preserves its failure: %s', async fail => {
        const order = [], first = { state: 'callback', macroEpoch: 0, callbackId: 'ordinary-delta', kind: 'sourceOutput', sourceOrdinary: true, text: 'raw', type: 'continue' };
        const last = { ...first, callbackId: 'ordinary-final', text: 'prefixraw', reasoning: 'thinking' };
        let thought = '';
        const f = fixture({ takeInput: jest.fn(), processReasoning: jest.fn(reasoning => { order.push('reasoning'); thought = reasoning; if (fail) throw Error('Reasoning cleanup rejected'); return `Processed ${reasoning}`; }),
            cleanUpMessage: jest.fn(({ getMessage }) => { order.push(getMessage); return `${getMessage}:${thought}`; }),
            replies: [first, last, ...(fail ? [{ state: 'error', error: { message: 'Reasoning cleanup rejected' } }] : [{ state: 'done', result: 'prefixraw:thinking', sourceOrdinary: { messageChunk: 'raw:' } }])],
        });
        const result = beginSource(f, ['continue'], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(150);
        if (fail) {
            await expect(result).rejects.toThrow('Reasoning cleanup rejected');
            expect(order).toEqual(['raw', 'reasoning']);
            expect(acks(f).find(call => call.args.callbackId === last.callbackId).args).toMatchObject({ ok: false, error: 'Reasoning cleanup rejected' });
        } else {
            const value = await result;
            expect(String(value)).toBe('prefixraw:thinking'); expect(value.messageChunk).toBe('raw:');
            expect(order).toEqual(['raw', 'reasoning', 'prefixraw']);
            expect(acks(f).find(call => call.args.callbackId === last.callbackId).args.value).toEqual({ text: 'prefixraw:thinking', reasoning: 'Processed thinking' });
        }
    });

    test('does not box an ordinary terminal result when stream metadata is absent', async () => {
        const f = fixture({ takeInput: jest.fn(), replies: [{ state: 'done', result: 'plain' }] });
        const value = await beginSource(f, ['normal'], 'generateSourceOrdinary');
        expect(value).toBe('plain'); expect(Object.getOwnPropertyDescriptor(value, 'fromStream')).toBeUndefined();
    });

    test.each([
        { metadata: null, result: 'raw' }, { metadata: [], result: 'raw' }, { metadata: 'chunk', result: 'raw' },
        { metadata: {}, result: 'raw' }, { metadata: { messageChunk: 3 }, result: 'raw' },
        { metadata: { messageChunk: 'chunk', fromStream: false }, result: 'raw' }, { metadata: { messageChunk: 'chunk', fromStream: 'true' }, result: 'raw' },
        { metadata: { messageChunk: 'chunk' } }, { metadata: { messageChunk: 'chunk' }, result: {} },
    ].flatMap(value => [false, true].map(requiresReview => ({ ...value, requiresReview }))))('rejects malformed terminal stream metadata: %j', async ({ metadata, result, requiresReview }) => {
        const f = fixture({ takeInput: jest.fn(), replies: [{ state: 'done', result, sourceOrdinary: metadata, requiresReview }] });
        await expect(beginSource(f, ['normal'], 'generateSourceOrdinary')).rejects.toThrow('Invalid source ordinary terminal metadata');
        expect(f.cleanUpMessage).not.toHaveBeenCalled();
    });

    test.each(['generate', 'generateRaw', 'generateSourceRaw', 'generateSourceRawData', 'generateSourceQuiet'])('rejects cross-method stream metadata for %s', async method => {
        const f = fixture({ replies: [{ state: 'done', result: 'raw', sourceOrdinary: { messageChunk: 'chunk' } }] });
        const result = method.startsWith('generateSource') ? beginSource(f, [{ prompt: 'raw' }], method) : begin(f, {}, method);
        await expect(result).rejects.toThrow('Invalid source ordinary terminal metadata');
        expect(f.cleanUpMessage).not.toHaveBeenCalled();
    });

    test.each([{}, { swipeStream: false }, { swipeStream: true }, { streamFinal: true }].flatMap(fields => ['stop', 'dispose'].map(action => ({ fields, action }))))('cancellation during ordinary cleanup flush sends no ACK or boxed result: %j', async ({ fields, action }) => {
        let releaseFlush;
        const output = { state: 'callback', macroEpoch: 0, callbackId: 'cancel-stream', kind: 'sourceOutput', sourceOrdinary: true, text: 'provider', type: 'normal', ...fields };
        const sourceFlush = jest.fn(() => new Promise(resolve => { releaseFlush = resolve; }));
        const f = fixture({ takeInput: jest.fn(), sourceFlush, replies: [output] });
        const result = beginSource(f, ['normal'], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(100);
        expect(f.cleanUpMessage).toHaveBeenCalledTimes(1); expect(f.callbackIdentity).toEqual({ invocationId: starts(f)[0].args.invocationId, callbackId: 'cancel-stream' });
        if (action === 'stop') await f.eventSource.emit('generation_stopped');
        else f.bridge.dispose();
        await expect(result).rejects.toThrow(action === 'stop' ? 'Cancelled by stop event' : 'realm was disposed');
        releaseFlush(); await jest.advanceTimersByTimeAsync(100);
        expect(acks(f)).toEqual([]); expect(f.cleanUpMessage).toHaveBeenCalledTimes(1);
    });

    test.each(['stop', 'dispose'])('fences final-stream ACK when the stopping-string snapshot synchronously triggers %s', async action => {
        const output = { state: 'callback', macroEpoch: 0, callbackId: 'final-stream', kind: 'sourceOutput', sourceOrdinary: true, text: 'Prepared prefix and provider text', type: 'continue', streamFinal: true };
        const f = fixture({ takeInput: jest.fn(), replies: [output], getEphemeralStoppingStrings() {
            if (action === 'stop') f.bridge.stopSourceQuietGenerations();
            else f.bridge.dispose();
            return ['Late source stop'];
        } });
        const result = beginSource(f, ['continue'], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).rejects.toThrow(action === 'stop' ? 'Cancelled by stop event' : 'realm was disposed');
        expect(f.cleanUpMessage).toHaveBeenCalledTimes(1); expect(f.sourceFlush).toHaveBeenCalledTimes(1);
        expect(acks(f)).toEqual([]); expect(cancels(f)).toHaveLength(1);
    });

    test('stream metadata takes precedence over schema mode and permits an empty source chunk with omitted normal type', async () => {
        const output = { state: 'callback', macroEpoch: 0, callbackId: 'schema-stream', kind: 'sourceOutput', sourceOrdinary: true, type: 'normal', text: 'not JSON' };
        const f = fixture({ takeInput: jest.fn(), cleanUpMessage: jest.fn(() => ''), replies: [output, { state: 'done', result: 'not JSON', sourceOrdinary: { messageChunk: '', fromStream: true } }] });
        const result = beginSource(f, [undefined, { jsonSchema: schema }], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(100);
        const value = await result;
        expect(value.valueOf()).toBe('not JSON'); expect(value.fromStream).toBe(true); expect(value.messageChunk).toBe('');
        expect(acks(f)[0].args).toMatchObject({ ok: true, value: '' });
        expect(f.processReasoning).not.toHaveBeenCalled();
    });

    test.each([['quiet', false], ['normal', true], ['unsupported', false], [null, false]])('rejects stream terminal metadata for non-ordinary mode %s (dry=%s)', async (type, dryRun) => {
        const f = fixture({ takeInput: jest.fn(), replies: [{ state: 'done', result: 'raw', sourceOrdinary: { messageChunk: 'chunk' } }] });
        await expect(beginSource(f, [type, {}, dryRun], 'generateSourceOrdinary')).rejects.toThrow('Invalid source ordinary terminal metadata');
    });

    test.each([
        { type: 'normal', callbackType: 'continue' }, { type: 'quiet', callbackType: 'quiet' }, { type: 'normal', dryRun: true },
        { type: 'normal', text: 1 }, { type: 'normal', sourceOrdinary: false },
        ...[null, 'true', 'false', 0, 1, [], {}].map(swipeStream => ({ type: 'normal', swipeStream })),
        ...[null, false, 'true', 0, 1, [], {}].map(streamFinal => ({ type: 'normal', streamFinal })),
        ...[undefined, false].map(sourceOrdinary => ({ type: 'normal', streamFinal: true, sourceOrdinary })),
        ...[false, true].map(swipeStream => ({ type: 'normal', streamFinal: true, swipeStream })),
        ...['', 'thinking', null].map(reasoning => ({ type: 'normal', streamFinal: true, reasoning })),
        { type: 'quiet', callbackType: 'quiet', streamFinal: true }, { type: 'normal', dryRun: true, streamFinal: true },
        { type: 'normal', callbackType: 'continue', streamFinal: true }, { type: 'normal', text: 1, streamFinal: true },
        ...[false, true].flatMap(swipeStream => [
            { type: 'continue', callbackType: 'continue', swipeStream },
            { type: 'normal', swipeStream, reasoning: '' },
            { type: 'normal', swipeStream, reasoning: 'Alternate reasoning' },
            { type: 'normal', swipeStream, reasoning: null },
            { type: 'normal', callbackType: 'swipe', swipeStream },
            { type: 'normal', swipeStream, text: 1 },
        ]),
    ])('rejects mismatched or malformed ordinary stream cleanup without calling source cleanup: %j', async ({ type, callbackType = 'normal', dryRun = false, ...fields }) => {
        const output = { state: 'callback', macroEpoch: 0, callbackId: 'invalid-stream', kind: 'sourceOutput', sourceOrdinary: true, type: callbackType, text: 'raw', ...fields };
        const f = fixture({ takeInput: jest.fn(), replies: [output, { state: 'error', error: { message: 'Invalid stream output' } }] });
        const result = beginSource(f, [type, {}, dryRun], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).rejects.toThrow('Invalid stream output');
        expect(f.cleanUpMessage).not.toHaveBeenCalled();
        expect(f.processReasoning).not.toHaveBeenCalled(); expect(f.events).toEqual([]);
        expect(acks(f)[0].args).toMatchObject({ ok: false, error: 'Invalid source ordinary output callback.' });
        expect(acks(f)[0].args).not.toHaveProperty('value');
    });

    test.each(['generate', 'generateRaw', 'generateSourceRaw', 'generateSourceRawData', 'generateSourceQuiet'].flatMap(method => [undefined, true].map(streamFinal => ({ method, streamFinal }))))('rejects ordinary stream cleanup for %j', async ({ method, streamFinal }) => {
        const output = { state: 'callback', macroEpoch: 0, callbackId: 'wrong-method-stream', kind: 'sourceOutput', sourceOrdinary: true, type: 'normal', text: 'raw', ...(streamFinal === undefined ? {} : { streamFinal }) };
        const f = fixture({ replies: [output, { state: 'error', error: { message: 'Wrong stream method' } }] });
        const result = method.startsWith('generateSource') ? beginSource(f, [{ prompt: 'raw' }], method) : begin(f, {}, method);
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).rejects.toThrow('Wrong stream method');
        expect(f.cleanUpMessage).not.toHaveBeenCalled(); expect(acks(f)[0].args.ok).toBe(false);
    });

    test.each(['cleanup', 'flush', 'invalid cleanup result'].flatMap(failure => [undefined, true].map(streamFinal => ({ failure, streamFinal }))))('ordinary stream failure returns no successful result: %j', async ({ failure, streamFinal }) => {
        const output = { state: 'callback', macroEpoch: 0, callbackId: 'failed-stream', kind: 'sourceOutput', sourceOrdinary: true, type: 'normal', text: 'raw', ...(streamFinal === undefined ? {} : { streamFinal }) };
        const f = fixture({ takeInput: jest.fn(), cleanUpMessage: jest.fn(() => {
            if (failure === 'cleanup') throw Error('cleanup failed');
            return failure === 'invalid cleanup result' ? undefined : 'chunk';
        }), sourceFlush: jest.fn(async () => { if (failure === 'flush') throw Error('flush failed'); }),
            replies: [output, { state: 'error', error: { message: 'Stream failed' } }],
        });
        const result = beginSource(f, ['normal'], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).rejects.toThrow('Stream failed');
        expect(acks(f)[0].args.ok).toBe(false); expect(acks(f)[0].args).not.toHaveProperty('value');
    });
});

describe('source ordinary input handoff', () => {
    test.each(['normal', undefined])('prepares post-hook input once and consumes only on authorized commitment (%s)', async type => {
        let input = 'Original';
        const takeInput = jest.fn(() => input), commitInput = jest.fn(() => { input = ''; });
        const row = { state: 'callback', kind: 'sourceOrdinaryInput', callbackId: 'ordinary-input', macroEpoch: 0, type: 'normal' };
        const f = fixture({ takeInput, commitInput, onEmit(event) { if (event === 'generation_started') input = 'Started edit'; if (event === 'GENERATION_AFTER_COMMANDS') input = 'Final edit'; },
            replies: [callback('started', 'generation_started', [type, {}, false]), callback('commands', 'GENERATION_AFTER_COMMANDS', [type, {}, false]), row, structuredClone(row), { state: 'callback', kind: 'sourceOrdinaryInputCommit', callbackId: 'commit', macroEpoch: 0 }, { state: 'done' }] });
        const result = beginSource(f, [type], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(250); await expect(result).resolves.toBeUndefined();
        expect(takeInput).toHaveBeenCalledTimes(1); expect(commitInput).toHaveBeenCalledTimes(1); expect(input).toBe('');
        expect(acks(f).filter(call => call.args.callbackId === row.callbackId).map(call => call.args.value)).toEqual(['Final edit']);
    });

    test.each(['normal', 'continue'])('automatic %s hands off its post-hook textarea with automatic semantics', async type => {
        const takeInput = jest.fn(() => 'Automatic textarea');
        const f = fixture({ takeInput, replies: [{ state: 'callback', kind: 'sourceOrdinaryInput', callbackId: 'automatic-input', macroEpoch: 0, type }, { state: 'done' }] });
        const result = beginSource(f, [type, { automatic_trigger: true }], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(150); await expect(result).resolves.toBeUndefined();
        expect(takeInput).toHaveBeenCalledWith(type, true, expect.any(AbortSignal));
        expect(acks(f)[0].args.value).toBe('Automatic textarea');
    });

    test('forwards a completed text attachment exactly once with the post-hook input', async () => {
        const value = { input: 'Read the attached text', files: [{ url: '/user/files/notes.txt', size: 21, name: 'notes.txt', created: 123 }] };
        const takeInput = jest.fn(async () => value);
        const row = { state: 'callback', kind: 'sourceOrdinaryInput', callbackId: 'attachment-input', macroEpoch: 0, type: 'normal' };
        const f = fixture({ takeInput, replies: [row, structuredClone(row), { state: 'done' }] });
        const result = beginSource(f, ['normal'], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(150); await expect(result).resolves.toBeUndefined();
        expect(takeInput).toHaveBeenCalledTimes(1);
        expect(acks(f).map(call => call.args.value)).toEqual([value]);
    });

    test.each(['stop', 'dispose'])('does not acknowledge a late attachment upload after %s', async action => {
        let release;
        const takeInput = jest.fn(() => new Promise(resolve => { release = resolve; }));
        const f = fixture({ takeInput, replies: [{ state: 'callback', kind: 'sourceOrdinaryInput', callbackId: 'attachment-input', macroEpoch: 0, type: 'normal' }] });
        const result = beginSource(f, ['normal'], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(100);
        expect(takeInput).toHaveBeenCalledTimes(1);
        const signal = takeInput.mock.calls[0][2];
        if (action === 'dispose') f.bridge.dispose(); else await f.eventSource.emit('generation_stopped');
        await expect(result).rejects.toThrow(action === 'dispose' ? /disposed/ : /Cancelled/);
        expect(signal.aborted).toBe(true);
        release({ input: 'Late draft', files: [{ url: '/user/files/notes.txt', size: 21, name: 'notes.txt', created: 123 }] });
        await jest.advanceTimersByTimeAsync(100);
        expect(acks(f)).toEqual([]);
        expect(cancels(f)).toHaveLength(1);
    });

    test.each([['normal', true, 'normal'], ['swipe', false, 'normal'], ['normal', false, 'continue']])('rejects an invalid input callback without consuming the draft (%s, dry=%s, callback=%s)', async (type, dryRun, callbackType) => {
        const takeInput = jest.fn(() => 'Do not consume');
        const f = fixture({ takeInput, replies: [{ state: 'callback', kind: 'sourceOrdinaryInput', callbackId: 'invalid-input', macroEpoch: 0, type: callbackType }, { state: 'error', error: { message: 'Invalid handoff' } }] });
        const result = beginSource(f, [type, {}, dryRun], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(150); await expect(result).rejects.toThrow('Invalid handoff');
        expect(takeInput).not.toHaveBeenCalled(); expect(acks(f)[0].args.ok).toBe(false);
    });
});

test.each(['generateSourceOrdinary', 'regenerateSourceGroup'])('%s group wrapper accepts normal member callbacks and restores speaker and controls', async method => {
    const commands = { state: 'callback', kind: 'sourceOrdinaryCommands', callbackId: 'group-commands', macroEpoch: 0 };
    const input = { state: 'callback', kind: 'sourceOrdinaryInput', callbackId: 'group-input', macroEpoch: 0, type: 'normal' };
    const processCommands = jest.fn(async () => false), takeInput = jest.fn(() => 'member draft');
    const f = fixture({ processCommands, takeInput, replies: [
        callback('wrapper-start', 'group_wrapper_started', [{}]), callback('member', 'group_member_drafted', [2]), commands, input,
        callback('wrapper-end', 'group_wrapper_finished', [{}]), { state: 'done' },
    ] });
    const result = beginSource(f, method === 'regenerateSourceGroup' ? [] : ['regenerate'], method);
    await jest.advanceTimersByTimeAsync(350);
    await expect(result).resolves.toBeUndefined();
    expect(processCommands).toHaveBeenCalledTimes(1);
    expect(takeInput).toHaveBeenCalledWith('normal', false, expect.any(AbortSignal));
    expect(f.groupCharacters).toEqual([2, undefined]);
    expect(f.groupActiveChanges).toEqual([true, false]);
    expect(f.controlCalls).toEqual(['deactivate', 'activate']);
    expect(acks(f).filter(row => row.args.callbackId === commands.callbackId || row.args.callbackId === input.callbackId).every(row => row.args.ok)).toBe(true);
});

test('ordinary group interrupted commands clear stops before the next member starts', async () => {
    let stops = ['Interrupted member stop'], count = 0;
    const flush = jest.fn(() => { stops = []; });
    const processCommands = jest.fn(async () => { if (++count === 1) return true; expect(stops).toEqual([]); return false; });
    const f = fixture({ processCommands, takeInput: () => '', flushEphemeralStoppingStrings: flush, replies: [
        callback('wrapper', 'group_wrapper_started', [{}]), callback('member-1', 'group_member_drafted', [0]),
        callback('started-1', 'generation_started', ['normal', {}, false]),
        { state: 'callback', kind: 'sourceOrdinaryCommands', callbackId: 'interrupted-member', macroEpoch: 0 },
        callback('member-2', 'group_member_drafted', [1]), callback('started-2', 'generation_started', ['normal', {}, false]),
        { state: 'callback', kind: 'sourceOrdinaryCommands', callbackId: 'remaining-member', macroEpoch: 0 },
        callback('ended', 'generation_ended', [1]), callback('finished', 'group_wrapper_finished', [{}]),
        { state: 'done', sourceQuietUnblocked: true },
    ] });
    const result = beginSource(f, ['normal'], 'generateSourceOrdinary');
    await jest.advanceTimersByTimeAsync(700); await expect(result).resolves.toBeUndefined();
    expect(processCommands).toHaveBeenCalledTimes(2);
    expect(flush).toHaveBeenCalledTimes(2);
    expect(f.flushWorldInfoInjections).toHaveBeenCalledTimes(2);
    expect(f.controlCalls).toEqual(['deactivate', 'activate', 'deactivate', 'activate']);
    expect(acks(f).filter(row => row.args.callbackId.endsWith('-member')).map(row => row.args.value)).toEqual([true, false]);
});

test.each(['stop', 'dispose'])('interrupted commands do not clear stops after cancellation during control release: %s', async action => {
    const flush = jest.fn();
    let f;
    f = fixture({ processCommands: async () => true, takeInput: () => '', flushEphemeralStoppingStrings: flush,
        async onActivateSendButtons() { if (action === 'dispose') f.bridge.dispose(); else await f.eventSource.emit('generation_stopped'); },
        replies: [{ state: 'callback', kind: 'sourceControls', callbackId: 'controls', macroEpoch: 0 },
            { state: 'callback', kind: 'sourceOrdinaryCommands', callbackId: 'interrupted', macroEpoch: 0 }],
    });
    const result = beginSource(f, ['normal'], 'generateSourceOrdinary');
    await jest.advanceTimersByTimeAsync(100);
    await expect(result).rejects.toThrow(action === 'dispose' ? /disposed/ : /Cancelled/);
    expect(flush).not.toHaveBeenCalled();
    expect(f.flushWorldInfoInjections).not.toHaveBeenCalled();
    expect(acks(f).map(row => row.args.callbackId)).toEqual(['controls']);
    expect(cancels(f)).toHaveLength(1);
});

test.each(['normal', 'continue', 'swipe'])('ordinary group nested %s output uses its own cleanup type rather than outer regenerate', async type => {
    const output = { state: 'callback', kind: 'sourceOutput', callbackId: 'nested-output', macroEpoch: 0, sourceOrdinary: true, type, text: '  Member response  ' };
    const f = fixture({ takeInput: () => '', replies: [
        callback('wrapper', 'group_wrapper_started', [{}]), callback('member', 'group_member_drafted', [0]), output,
        callback('finished', 'group_wrapper_finished', [{}]), { state: 'done' },
    ] });
    const result = beginSource(f, ['regenerate'], 'generateSourceOrdinary');
    await jest.advanceTimersByTimeAsync(250);
    await expect(result).resolves.toBeUndefined();
    expect(f.cleanUpMessage).toHaveBeenCalledWith({ getMessage: output.text, isImpersonate: false, isContinue: type === 'continue', displayIncompleteSentences: false });
    expect(acks(f).find(row => row.args.callbackId === output.callbackId).args).toMatchObject({ ok: true, value: 'Member response' });
});
test('ordinary group releases controls before each ended hook and reacquires for auto-continue and the next member', async () => {
    const ended = [], continued = [];
    const codec = createWorldInfoGraphCodec();
    const scans = [1, 2, 3].map(() => codec.capture({ value: { globalLore: [], characterLore: [], chatLore: [], personaLore: [] }, externalActivations: new Map() }));
    const activated = JSON.stringify(codec.capture({ value: [], externalActivations: new Map() }).wire);
    const scan = index => [
        { state: 'callback', macroEpoch: 0, callbackId: `loaded-${index}`, kind: 'worldInfo', event: 'worldinfo_entries_loaded', graph: JSON.stringify(scans[index - 1].wire) },
        { state: 'callback', macroEpoch: 0, callbackId: `reset-${index}`, kind: 'worldInfoReset' },
        { state: 'callback', macroEpoch: 0, callbackId: `activated-${index}`, kind: 'worldInfo', event: 'world_info_activated', graph: activated },
    ];
    let f;
    const shouldAutoContinue = jest.fn(async chunk => { continued.push([chunk, f.controlCalls.at(-1)]); return continued.length === 1; });
    const continuation = id => ({ state: 'callback', kind: 'sourceGroupContinue', callbackId: id, macroEpoch: 0, messageChunk: 'Completed member output' });
    f = fixture({ shouldAutoContinue, processCommands: async () => false, takeInput: () => '', async onEmit(event) {
        if (event === 'generation_ended') {
            ended.push([f.controlCalls.at(-1), f.groupActiveChanges.at(-1)]);
            if (ended.length < 3) await f.eventSource.emit('worldinfo_force_activate', [{ world: 'Book', uid: ended.length + 1, content: `Force for turn ${ended.length + 1}` }]);
        }
    }, replies: [
        callback('wrapper-start', 'group_wrapper_started', [{}]), callback('member-1', 'group_member_drafted', [2]),
        callback('started-1', 'generation_started', ['normal', {}, false]), ...scan(1), callback('ended-1', 'generation_ended', [1]), continuation('continue-1'),
        callback('started-continue', 'generation_started', ['continue', {}, false]), ...scan(2), callback('ended-continue', 'generation_ended', [1]), continuation('continue-2'),
        callback('member-2', 'group_member_drafted', [3]), callback('started-2', 'generation_started', ['normal', {}, false]), ...scan(3), callback('ended-2', 'generation_ended', [2]), continuation('continue-3'),
        callback('wrapper-end', 'group_wrapper_finished', [{}]), { state: 'done' },
    ] });
    await f.eventSource.emit('worldinfo_force_activate', [{ world: 'Book', uid: 1, content: 'Force for turn 1' }]);
    const result = beginSource(f, ['normal'], 'generateSourceOrdinary');
    await jest.advanceTimersByTimeAsync(900);
    await expect(result).resolves.toBeUndefined();
    expect(ended).toEqual([['activate', true], ['activate', true], ['activate', true]]);
    expect(continued).toEqual(Array(3).fill(['Completed member output', 'activate']));
    expect(f.controlCalls).toEqual(['deactivate', 'activate', 'deactivate', 'activate', 'deactivate', 'activate']);
    expect(f.flushWorldInfoInjections).toHaveBeenCalledTimes(3);
    expect(acks(f).filter(row => row.args.callbackId.startsWith('continue-')).map(row => row.args.value)).toEqual([true, false, false]);
    expect(f.groupCharacters).toEqual([2, 3, undefined]);
    expect(f.groupActiveChanges).toEqual([true, false]);
    expect(acks(f).filter(row => row.args.callbackId.startsWith('loaded-')).map(row => [...codec.open(JSON.parse(row.args.value)).value.externalActivations.keys()])).toEqual([['Book.1'], ['Book.2'], ['Book.3']]);
});

describe('source script raw generation wrappers', () => {
    const admissionMethods = ['generate', 'generateRaw', 'generateSourceRaw', 'generateSourceRawData', 'generateSourceQuiet'];
    const beginAdmission = (f, method) => method.startsWith('generateSource') ? beginSource(f, [{ prompt: 'Question' }], method) : begin(f, {}, method);
    test.each(admissionMethods)('%s admits only after pending macro effects have persisted', async method => {
        let finish, saved = 'old', captured;
        const pending = new Promise(resolve => { finish = resolve; });
        const f = fixture({ beforeAdmission: async () => { await pending; saved = 'constructed'; }, onRequest(operation) {
            if (operation === 'generation.start') captured = saved;
            if (operation === 'generation.poll') return { state: 'done', result: captured };
            return {};
        } });
        const result = beginAdmission(f, method);
        await jest.advanceTimersByTimeAsync(0);
        expect(starts(f)).toEqual([]);
        finish();
        await expect(result).resolves.toBe('constructed');
        expect(starts(f)).toHaveLength(1);
    });

    test.each(admissionMethods.flatMap(method => ['failure', 'stop', 'dispose'].map(action => [method, action])))('%s never admits after pending macro flush %s', async (method, action) => {
        let finish, fail;
        const pending = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
        const f = fixture({ beforeAdmission: () => pending });
        const result = beginAdmission(f, method);
        if (action === 'failure') fail(Error('Construction effects failed'));
        else if (action === 'stop') {
            if (method.startsWith('generateSource')) await f.eventSource.emit('generation_stopped');
            else f.window.TavernHelper.stopAllGeneration();
        } else f.bridge.dispose();
        await expect(result).rejects.toThrow(action === 'failure' ? 'Construction effects failed' : action === 'stop' ? /cancelled/i : 'disposed');
        finish();
        await jest.advanceTimersByTimeAsync(0);
        expect(starts(f)).toEqual([]); expect(cancels(f)).toEqual([]); expect(acks(f)).toEqual([]);
        expect(f.sourceListeners.size).toBe(0);
    });

    test('keeps source raw data, source raw strings and Helper raw as distinct APIs', async () => {
        const envelope = { choices: [{ message: { content: 'raw', reasoning_content: 'reason', opaque: { keep: true } } }], provider_extra: 7 };
        const f = fixture({ onRequest(operation, args) {
            if (operation === 'generation.start') f.replies.push({ state: 'done', result: args.method === 'sourceRawData' ? envelope : args.method });
            if (operation === 'generation.poll') return f.replies.shift();
            return {};
        } });
        await expect(beginSource(f, [], 'generateSourceRawData')).resolves.toEqual(envelope);
        await expect(beginSource(f)).resolves.toBe('sourceRaw');
        await expect(begin(f, {}, 'generateRaw')).resolves.toBe('generateRaw');
        expect(starts(f).map(call => call.args.method)).toEqual(['sourceRawData', 'sourceRaw', 'generateRaw']);
        expect(starts(f)[0].args.config).toEqual({ messages: [{ role: 'user', content: '' }], stoppingStrings: [] });
        expect(starts(f)[1].args.config).toEqual({ messages: [{ role: 'user', content: '' }], stoppingStrings: [], trimNames: true });
        expect(f.activeChanges).toEqual([true, false]);
        expect(f.events).toEqual([]);
        expect(f.window.TavernHelper).not.toHaveProperty('generateSourceRaw');
        expect(f.window.TavernHelper).not.toHaveProperty('generateRawData');
    });

    test('constructs the original caller array synchronously in source macro order and preserves opaque rows', async () => {
        const row = { role: 'user', content: '{{body}}', opaque: { keep: [1, true] } }, prompt = [row];
        const f = fixture({ replies: [{ state: 'done', result: 'reply' }], substitute: value => `expanded(${value})`, stoppingStrings: ['current-stop'] });
        const result = beginSource(f, [{ prompt, systemPrompt: ' {{system}} ', prefill: '{{prefill}}', instructOverride: true, quietToLoud: true, responseLength: 42, trimNames: false }]);
        expect(f.macroInputs).toEqual(['{{prefill}}', '{{body}}', ' {{system}} ']);
        expect(prompt).toEqual([{ role: 'system', content: 'expanded( {{system}} )' }, { ...row, content: 'expanded({{body}})' }, { role: 'assistant', content: 'expanded({{prefill}})' }]);
        expect(prompt[1]).toBe(row);
        await expect(result).resolves.toBe('reply');
        expect(starts(f)[0].args.config).toEqual({ messages: prompt, stoppingStrings: ['current-stop'], responseLength: 42, trimNames: false });
        expect(f.activeChanges).toEqual([]);
    });

    test('supports positional arguments only on generateRaw and retains source omission defaults', async () => {
        const schema = { name: 'Answer', value: { type: 'object' }, returnInvalid: true };
        const f = fixture({ replies: Array.from({ length: 4 }, () => ({ state: 'done', result: '{}' })) });
        await expect(beginSource(f, ['  question  ', null, true, true, ' system ', 23, false, ' prefill ', schema])).resolves.toBe('{}');
        expect(starts(f)[0].args.config).toEqual({ messages: [{ role: 'system', content: 'system' }, { role: 'user', content: 'question' }, { role: 'assistant', content: ' prefill ' }], stoppingStrings: [], responseLength: 23, trimNames: false, jsonSchema: schema });
        await beginSource(f, ['ignored positional data'], 'generateSourceRawData');
        expect(starts(f)[1].args.config.messages).toEqual([{ role: 'user', content: '' }]);
        await beginSource(f, ['short legacy']);
        expect(starts(f)[2].args.config).toEqual({ messages: [{ role: 'user', content: 'short legacy' }], stoppingStrings: [], trimNames: true });
        await beginSource(f, [{ responseLength: -1, api: '', prefill: null }]);
        expect(starts(f)[3].args.config).toEqual({ messages: [{ role: 'user', content: '' }], stoppingStrings: [], trimNames: true });
        await expect(beginSource(f, [null])).rejects.toThrow();
        await expect(beginSource(f, [{ prompt: [] }])).rejects.toThrow('No messages provided');
        expect(starts(f)).toHaveLength(4);
    });

    test.each([{ enabled: false }, { sourceEnabled: false }, { mainApi: 'textgenerationwebui' }])('denies unapproved or unsupported source calls before any prompt macro %#', async options => {
        const f = fixture(options);
        const prompt = [{ role: 'user', content: '{{setvar::x::bad}}' }];
        await expect(beginSource(f, [{ prompt }])).rejects.toThrow();
        await expect(beginSource(f, [{ prompt }], 'generateSourceRawData')).rejects.toThrow();
        expect(f.macroInputs).toEqual([]); expect(f.sourceFlush).not.toHaveBeenCalled();
        expect(prompt).toEqual([{ role: 'user', content: '{{setvar::x::bad}}' }]);
        expect(f.calls).toEqual([]); expect(f.sourceListeners.size).toBe(0);
    });

    test('ACKs prompt-ready with original array/message mutation and flushes effects before ACK', async () => {
        const prompt = [{ role: 'user', content: 'original' }], originalRow = prompt[0], order = [];
        const ready = callback('prompt', 'chat_completion_prompt_ready', [{ chat: structuredClone(prompt), dryRun: false }]);
        const f = fixture({ replies: [ready, structuredClone(ready), callback('settings', 'chat_completion_settings_ready', [{ messages: [], temperature: 1 }]), { state: 'done', result: 'answer' }],
            onEmit(event, data) {
                order.push(event);
                if (event === 'chat_completion_prompt_ready') {
                    expect(data.chat).toBe(prompt); expect(data.chat[0]).toBe(originalRow);
                    data.chat[0].content = 'mutated'; data.chat.push({ role: 'system', content: 'added' });
                } else if (event === 'chat_completion_settings_ready') data.temperature = 0.25;
            },
            sourceFlush: jest.fn(async () => { order.push('flush'); }),
            onRequest(operation) { if (operation === 'generation.ack') order.push('ack'); if (operation === 'generation.poll') return f.replies.shift() ?? { state: 'pending' }; return {}; },
        });
        const result = beginSource(f, [{ prompt }]);
        await jest.advanceTimersByTimeAsync(200); await expect(result).resolves.toBe('answer');
        expect(prompt).toEqual([{ role: 'user', content: 'mutated' }, { role: 'system', content: 'added' }]);
        expect(starts(f)[0].args.config.messages).toEqual([{ role: 'user', content: 'original' }]);
        expect(acks(f).map(call => call.args.value)).toEqual([{ args: [{ chat: prompt, dryRun: false }] }, { args: [{ messages: [], temperature: 0.25 }] }]);
        expect(order).toEqual(['chat_completion_prompt_ready', 'flush', 'ack', 'chat_completion_settings_ready', 'flush', 'ack']);
        expect(f.sourceListeners.size).toBe(0);
    });

    test.each(['generateSourceRaw', 'generateSourceRawData'])('%s keeps awaited prompt/settings work and flush inside callback authority but ACK outside', async method => {
        const prompt = [{ role: 'user', content: 'original' }], row = prompt[0], order = [];
        const entries = [callback('prompt-scope', 'chat_completion_prompt_ready', [{ chat: [], dryRun: false }]),
            callback('settings-scope', 'chat_completion_settings_ready', [{ temperature: 1 }])];
        const f = fixture({ replies: [...entries, { state: 'done', result: 'answer' }],
            async onEmit(event, data) {
                const callbackId = event === 'chat_completion_prompt_ready' ? 'prompt-scope' : 'settings-scope';
                const identity = { invocationId: starts(f)[0].args.invocationId, callbackId };
                expect(f.callbackIdentity).toEqual(identity);
                await Promise.resolve();
                expect(f.callbackIdentity).toEqual(identity);
                if (event === 'chat_completion_prompt_ready') {
                    expect(data.chat).toBe(prompt); expect(data.chat[0]).toBe(row);
                    data.chat[0].content = 'scoped edit';
                } else data.temperature = 0.5;
                order.push(callbackId);
            },
            sourceFlush: jest.fn(async () => {
                const expected = order.length === 1 ? 'prompt-scope' : 'settings-scope';
                expect(f.callbackIdentity).toEqual({ invocationId: starts(f)[0].args.invocationId, callbackId: expected });
                await Promise.resolve();
                expect(f.callbackIdentity.callbackId).toBe(expected);
                order.push('flush');
            }),
            onRequest(operation) {
                if (operation === 'generation.ack') { expect(f.callbackIdentity).toBeUndefined(); order.push('ack'); }
                if (operation === 'generation.poll') return f.replies.shift();
                return {};
            },
        });
        const result = beginSource(f, [{ prompt }], method); await jest.advanceTimersByTimeAsync(100);
        await expect(result).resolves.toBe('answer');
        expect(f.withCallback.mock.calls.map(([identity, , refresh]) => ({ identity, refresh }))).toEqual(entries.map((entry, index) => ({ identity: { invocationId: starts(f)[0].args.invocationId, callbackId: entry.callbackId }, refresh: index === 0 })));
        expect(acks(f).map(call => call.args.value)).toEqual([{ args: [{ chat: prompt, dryRun: false }] }, { args: [{ temperature: 0.5 }] }]);
        expect(order).toEqual(['prompt-scope', 'flush', 'ack', 'settings-scope', 'flush', 'ack']);
    });

    test('permits source prompt-ready listeners to replace chat without losing original in-place edits', async () => {
        const prompt = [{ role: 'user', content: 'before' }];
        const f = fixture({ replies: [callback('prompt', 'chat_completion_prompt_ready', [{ chat: [], dryRun: false }]), { state: 'done', result: 'reply' }], onEmit(event, data) {
            if (event === 'chat_completion_prompt_ready') { data.chat[0].content = 'original edited'; data.chat = [{ role: 'system', content: 'replacement' }]; }
        } });
        const result = beginSource(f, [{ prompt }]); await jest.advanceTimersByTimeAsync(100); await result;
        expect(prompt[0].content).toBe('original edited');
        expect(acks(f)[0].args.value.args[0].chat).toEqual([{ role: 'system', content: 'replacement' }]);
    });

    test('private sourceOutput applies source cleanup options and flushes macros before acknowledging its string', async () => {
        const order = [];
        const cleanUpMessage = jest.fn(() => {
            expect(f.callbackIdentity).toEqual({ invocationId: starts(f)[0].args.invocationId, callbackId: 'output' });
            order.push('cleanup');
            return 'cleaned';
        });
        const output = { state: 'callback', macroEpoch: 0, callbackId: 'output', kind: 'sourceOutput', text: 'User: provider', trimNames: false };
        const f = fixture({ cleanUpMessage, replies: [output, structuredClone(output), { state: 'done', result: 'cleaned' }],
            sourceFlush: jest.fn(async () => {
                expect(f.callbackIdentity).toEqual({ invocationId: starts(f)[0].args.invocationId, callbackId: 'output' });
                await Promise.resolve();
                expect(f.callbackIdentity.callbackId).toBe('output');
                order.push('flush');
            }),
            onRequest(operation) { if (operation === 'generation.ack') { expect(f.callbackIdentity).toBeUndefined(); order.push('ack'); } if (operation === 'generation.poll') return f.replies.shift(); return {}; },
        });
        const result = beginSource(f, [{ trimNames: false }]); await jest.advanceTimersByTimeAsync(150);
        await expect(result).resolves.toBe('cleaned');
        expect(cleanUpMessage).toHaveBeenCalledTimes(1);
        expect(cleanUpMessage).toHaveBeenCalledWith({ getMessage: 'User: provider', isImpersonate: false, isContinue: false, displayIncompleteSentences: true, includeUserPromptBias: false, trimNames: false, trimWrongNames: false });
        expect(acks(f)[0].args).toMatchObject({ ok: true, value: 'cleaned' });
        expect(f.withCallback).toHaveBeenCalledTimes(1);
        expect(order).toEqual(['cleanup', 'flush', 'ack']); expect(f.events).toEqual([]); expect(f.activeChanges).toEqual([]);
    });

    test.each(['generateSourceRaw', 'generateSourceRawData'])('%s schema strings bypass source cleanup', async method => {
        const f = fixture({ replies: [{ state: 'done', result: '{"answer":1}' }] });
        await expect(beginSource(f, [{ jsonSchema: { name: 'Answer', value: { type: 'object' }, strict: true } }], method)).resolves.toBe('{"answer":1}');
        expect(f.cleanUpMessage).not.toHaveBeenCalled(); expect(f.sourceFlush).not.toHaveBeenCalled(); expect(acks(f)).toEqual([]);
    });

    test.each(['empty', 'cleanup', 'flush', 'listener'])('ACKs %s failure once, observes failure and never replays', async failure => {
        const entry = failure === 'listener' ? callback('failed', 'chat_completion_prompt_ready', [{ chat: [], dryRun: false }])
            : { state: 'callback', macroEpoch: 0, callbackId: 'failed', kind: 'sourceOutput', text: 'provider', trimNames: true };
        const f = fixture({ cleanUpMessage: jest.fn(() => { if (failure === 'cleanup') throw Error('cleanup failed'); return failure === 'empty' ? '' : 'cleaned'; }),
            sourceFlush: jest.fn(async () => {
                expect(f.callbackIdentity).toEqual({ invocationId: starts(f)[0].args.invocationId, callbackId: 'failed' });
                if (failure === 'flush') throw Error('flush failed');
            }),
            onEmit() { if (failure === 'listener') throw Error('listener failed'); },
            replies: [entry, structuredClone(entry), { state: 'error', error: { code: 'bad_request', message: failure === 'empty' ? 'No message generated' : failure + ' failed' } }],
        });
        const result = beginSource(f); await jest.advanceTimersByTimeAsync(150);
        await expect(result).rejects.toThrow(failure === 'empty' ? 'No message generated' : failure + ' failed');
        expect(acks(f)).toHaveLength(1); expect(acks(f)[0].args).toMatchObject({ ok: false, error: failure === 'empty' ? 'No message generated' : failure + ' failed' });
        expect(starts(f)).toHaveLength(1); expect(f.sourceListeners.size).toBe(0);
        expect(f.withCallback).toHaveBeenCalledTimes(1); expect(f.callbackIdentity).toBeUndefined();
        expect(f.sourceFlush).toHaveBeenCalledTimes(1);
    });

    test.each(['chat_completion_prompt_ready', 'chat_completion_settings_ready', 'sourceOutput'])('ANY stopped event cancels source during suspended %s without ACK or Helper authority', async kind => {
        let resume;
        const suspended = new Promise(resolve => { resume = resolve; });
        const entry = kind === 'sourceOutput' ? { state: 'callback', macroEpoch: 0, callbackId: 'blocked', kind, text: 'provider', trimNames: true }
            : callback('blocked', kind, [{ chat: [], messages: [], dryRun: false }]);
        const flush = jest.fn();
        const identity = () => ({ invocationId: starts(f)[0].args.invocationId, callbackId: 'blocked' });
        const f = fixture({ replies: [entry], async onEmit(event) {
            if (event !== kind) return;
            expect(f.callbackIdentity).toEqual(identity());
            await suspended;
            expect(f.callbackIdentity).toEqual(identity());
        },
            sourceFlush: jest.fn(async () => {
                expect(f.callbackIdentity).toEqual(identity());
                if (kind === 'sourceOutput') await suspended;
                expect(f.callbackIdentity).toEqual(identity());
            }), flushEphemeralStoppingStrings: flush,
        });
        const result = beginSource(f); await jest.advanceTimersByTimeAsync(0);
        expect(f.window.TavernHelper.stopGenerationById('')).toBe(false); expect(f.window.TavernHelper.stopAllGeneration()).toBe(true); expect(f.bridge.stopBoundGenerations()).toBe(false);
        expect(cancels(f)).toHaveLength(0); expect(f.sourceListeners.size).toBe(1);
        await f.eventSource.emit('generation_stopped', 'unrelated-scoped-id');
        await expect(result).rejects.toThrow('Cancelled by stop event');
        expect(cancels(f)).toHaveLength(1); expect(cancels(f)[0].args).toEqual(starts(f)[0].args);
        expect(f.sourceListeners.size).toBe(0); expect(acks(f)).toHaveLength(0); expect(f.activeChanges).toEqual([]); expect(flush).not.toHaveBeenCalled();
        expect(f.callbackIdentity).toEqual(identity());
        resume(); await jest.advanceTimersByTimeAsync(200);
        expect(acks(f)).toHaveLength(0); expect(starts(f)).toHaveLength(1);
        expect(f.callbackIdentity).toBeUndefined(); expect(f.withCallback).toHaveBeenCalledTimes(1);
    });

    test('script.stopGeneration aborts its source controller and emits unscoped cancellation without Helper authority', async () => {
        const f = fixture(), controller = new AbortController();
        f.script.setExternalAbortController(controller);
        const raw = beginSource(f), helper = begin(f, { generation_id: 'helper-survives' });
        await jest.advanceTimersByTimeAsync(0);
        expect(f.script.stopGeneration()).toBe(true);
        expect(controller.signal.aborted).toBe(true); expect(controller.signal.reason).toBe('Clicked stop button');
        await expect(raw).rejects.toThrow('Cancelled by stop event');
        expect(cancels(f).map(call => call.args.method)).toEqual(['sourceRaw']);
        expect(f.events).toEqual([{ event: 'generation_stopped', args: [] }]);
        f.replies.push({ state: 'done', result: 'Helper survives' }); await jest.advanceTimersByTimeAsync(100);
        await expect(helper).resolves.toBe('Helper survives');
    });

    test.each(['pagehide', 'freeze', 'dispose'])('%s cancels source while admission is unresolved without flushing stops', async action => {
        const flush = jest.fn(), f = fixture({ flushEphemeralStoppingStrings: flush, onRequest(operation) { return operation === 'generation.start' ? new Promise(() => {}) : {}; } });
        const result = beginSource(f);
        await jest.advanceTimersByTimeAsync(0);
        if (action === 'dispose') f.bridge.dispose(); else f.lifecycle(action);
        await expect(result).rejects.toThrow('disposed');
        expect(cancels(f)).toHaveLength(1); expect(cancels(f)[0].args).toEqual(starts(f)[0].args);
        expect(f.sourceListeners.size).toBe(0); expect(flush).not.toHaveBeenCalled(); expect(f.events).toEqual([]); expect(f.activeChanges).toEqual([]);
        await expect(beginSource(f)).rejects.toThrow('disposed'); expect(starts(f)).toHaveLength(1);
    });

    test.each(['generation.start', 'generation.ack'])('lost source %s never reruns macros, listeners, cleanup, or admission', async lost => {
        const f = fixture({ onRequest(operation) {
            if (operation === lost) throw Error('Lost source response; outcome uncertain.');
            if (operation === 'generation.poll') return { state: 'callback', macroEpoch: 0, callbackId: 'once', kind: 'sourceOutput', text: 'provider', trimNames: true };
            return {};
        } });
        const result = beginSource(f); await jest.advanceTimersByTimeAsync(200);
        await expect(result).rejects.toThrow('outcome uncertain');
        expect(starts(f)).toHaveLength(1); expect(cancels(f)).toHaveLength(1); expect(f.sourceListeners.size).toBe(0);
        expect(f.cleanUpMessage).toHaveBeenCalledTimes(lost === 'generation.ack' ? 1 : 0);
        expect(acks(f)).toHaveLength(lost === 'generation.ack' ? 1 : 0); expect(f.macroInputs).toEqual(['', '']);
    });

    test('source raw data reassembles the existing chunk transport without changing its envelope', async () => {
        const envelope = { choices: [{ message: { content: '尾'.repeat(40000), extra: { opaque: true } } }], other: ['retained'] };
        const json = JSON.stringify({ state: 'done', result: envelope });
        const f = fixture({ onRequest(operation, args) {
            if (operation !== 'generation.poll') return {};
            const offset = args.offset ?? 0, next = Math.min(offset + 32768, json.length);
            return { state: 'chunk', offset, nextOffset: next === json.length ? null : next, totalLength: json.length, json: json.slice(offset, next) };
        } });
        await expect(beginSource(f, [], 'generateSourceRawData')).resolves.toEqual(envelope);
        expect(starts(f)).toHaveLength(1); expect(f.cleanUpMessage).not.toHaveBeenCalled(); expect(acks(f)).toEqual([]);
    });
});

describe('source text callback browser boundary', () => {
    test.each([false, true])('captures the pre-event array, transports text overrides and scopes callbacks once (dryRun=%s)', async dryRun => {
        const before = callback('text-before', 'generate_before_combine_prompts', [{ api: 'textgenerationwebui', combinedPrompt: null,
            finalMesSend: [{ message: 'Original', extensionPrompts: [], injected: false }] }]);
        const after = callback('text-after', 'generate_after_combine_prompts', [{ prompt: 'Native combined', dryRun }], { macroEpoch: 1 });
        const final = callback('text-final', 'generate_after_data', [{ main_api: 'textgenerationwebui', api_type: 'ooba', prompt: 'Native after override', temperature: 0.7 }, dryRun], { macroEpoch: 1 });
        const f = fixture({ mainApi: 'textgenerationwebui', takeInput: jest.fn(() => ''), replies: [before, structuredClone(before), after, final, structuredClone(final), { state: 'done', result: dryRun ? undefined : 'Reply' }],
            async onEmit(event, data) {
                const entry = [before, after, final].find(value => value.event === event);
                expect(f.callbackIdentity).toEqual({ invocationId: starts(f)[0].args.invocationId, callbackId: entry.callbackId });
                await Promise.resolve();
                if (event === before.event) {
                    const captured = data.finalMesSend;
                    captured[0].message = 'Edited captured message'; captured[0].extensionPrompts.push('Prefix');
                    captured.push({ message: 'Appended captured message', extensionPrompts: [], injected: true });
                    data.finalMesSend = [{ message: 'Ignored replacement', extensionPrompts: [], injected: false }]; data.combinedPrompt = 'Before override';
                }
                if (event === after.event) { expect(data.dryRun).toBe(dryRun); data.prompt = 'After override'; }
                if (event === final.event) { data.prompt = 'Final text override'; data.temperature = 0.25; }
            },
        });
        const result = dryRun ? beginSource(f, ['normal', {}, true], 'generateSourceOrdinary') : beginQuiet(f);
        await jest.advanceTimersByTimeAsync(300); await expect(result).resolves.toBe(dryRun ? undefined : 'Reply');
        expect(acks(f).map(value => value.args.callbackId)).toEqual(['text-before', 'text-after', 'text-final']);
        expect(acks(f)[0].args.value.args[0]).toEqual({ api: 'textgenerationwebui', combinedPrompt: 'Before override', finalMesSend: [
            { message: 'Edited captured message', extensionPrompts: ['Prefix'], injected: false }, { message: 'Appended captured message', extensionPrompts: [], injected: true },
        ] });
        expect(acks(f)[1].args.value.args).toEqual([{ prompt: 'After override', dryRun }]);
        expect(acks(f)[2].args.value.args).toEqual([{ main_api: 'textgenerationwebui', api_type: 'ooba', prompt: 'Final text override', temperature: 0.25 }, dryRun]);
        expect(f.events.map(value => value.event)).toEqual([before.event, after.event, final.event]);
        expect(f.withCallback.mock.calls.map(([, , refresh]) => refresh)).toEqual([true, true, false]);
        expect(f.sourceFlush).toHaveBeenCalledTimes(3); expect(cancels(f)).toEqual([]);
    });

    test.each(['generate_before_combine_prompts', 'generate_after_combine_prompts', 'generate_after_data'])('main stop fences suspended %s listeners and late ACKs', async event => {
        let resume; const suspended = new Promise(resolve => { resume = resolve; });
        const data = event === 'generate_before_combine_prompts' ? { api: 'textgenerationwebui', combinedPrompt: null, finalMesSend: [] }
            : event === 'generate_after_combine_prompts' ? { prompt: 'Text', dryRun: false } : { main_api: 'textgenerationwebui', api_type: 'ooba', prompt: 'Text' };
        const f = fixture({ mainApi: 'textgenerationwebui', replies: [callback('suspended-text', event, event === 'generate_after_data' ? [data, false] : [data])],
            async onEmit(name) { if (name === event) await suspended; },
        });
        const result = beginQuiet(f); await jest.advanceTimersByTimeAsync(0);
        expect(f.script.stopGeneration()).toBe(true); await expect(result).rejects.toThrow(/cancel/i);
        resume(); await jest.advanceTimersByTimeAsync(100);
        expect(acks(f)).toEqual([]); expect(cancels(f)).toHaveLength(1); expect(starts(f)).toHaveLength(1); expect(f.sourceFlush).not.toHaveBeenCalled();
        expect(f.events.filter(value => value.event === event)).toHaveLength(1);
    });
});

const quietOutput = (extra = {}) => ({ state: 'callback', macroEpoch: 0, callbackId: 'quiet-output', kind: 'sourceOutput', sourceQuiet: true,
    text: 'provider', reasoning: 'thought', quietToLoud: false, trimToSentence: false, removeReasoning: true, ...extra });
const beginQuiet = (f, ...args) => beginSource(f, args, 'generateSourceQuiet');

describe('source quiet generation browser boundary', () => {
    test('preserves source object/nullish and legacy defaults without constructing raw messages or Helper config', async () => {
        const schema = { name: 'Answer', value: { type: 'object' } };
        const f = fixture({ replies: Array.from({ length: 5 }, () => ({ state: 'done', result: 'quiet' })) });
        await expect(beginQuiet(f)).resolves.toBe('quiet');
        const defaults = { quietPrompt: '', quietToLoud: false, skipWIAN: false, quietName: null, forceChId: null, removeReasoning: true, trimToSentence: false };
        expect(starts(f)[0].args).toMatchObject({ method: 'sourceQuiet', config: defaults });
        await beginQuiet(f, { quietPrompt: null, quietToLoud: null, skipWIAN: null, quietImage: null, quietName: null, forceChId: null, responseLength: -1, jsonSchema: null });
        expect(starts(f)[1].args.config).toEqual(defaults);
        await beginQuiet(f, 'legacy', true, true, null, 'Quiet', 31, 4, schema);
        expect(starts(f)[2].args.config).toEqual({ ...defaults, quietPrompt: 'legacy', quietToLoud: true, skipWIAN: true, quietName: 'Quiet', responseLength: 31, forceChId: 4, jsonSchema: schema });
        await beginQuiet(f, 'short legacy'); expect(starts(f)[3].args.config).toEqual({ ...defaults, quietPrompt: 'short legacy' });
        await beginQuiet(f, { removeReasoning: false, trimToSentence: true }); expect(starts(f)[4].args.config).toEqual({ ...defaults, removeReasoning: false, trimToSentence: true });
        await expect(beginQuiet(f, null)).rejects.toThrow();
        expect(f.macroInputs).toEqual([]); expect(f.events).toEqual([]); expect(f.activeChanges).toEqual([]);
        expect(f.window.TavernHelper).not.toHaveProperty('generateQuietPrompt');
    });

    test('reviewed Slash quiet signal cancels one suspended lifecycle without serializing authority or acknowledging late output', async () => {
        let resume; const waiting = new Promise(resolve => { resume = resolve; });
        const controller = new AbortController();
        const f = fixture({ replies: [callback('pending-quiet', 'chat_completion_prompt_ready', [{ chat: [], dryRun: false }])], onEmit: async () => { await waiting; } });
        const result = beginQuiet(f, { quietPrompt: 'Bound prompt' }, controller.signal);
        await jest.advanceTimersByTimeAsync(0);
        expect(starts(f)[0].args.config).toMatchObject({ quietPrompt: 'Bound prompt' });
        expect(starts(f)[0].args.config).not.toHaveProperty('signal');
        controller.abort(); await expect(result).rejects.toThrow(/cancel|abort/i);
        resume(); await jest.advanceTimersByTimeAsync(100);
        expect(starts(f)).toHaveLength(1); expect(cancels(f)).toHaveLength(1); expect(acks(f)).toEqual([]);
    });
    test.each([true, {}, 'not a signal'])('rejects invalid quiet Slash signal %p before admission', async signal => {
        const f = fixture(); await expect(beginQuiet(f, { quietPrompt: 'Bound prompt' }, signal)).rejects.toThrow('signal'); expect(starts(f)).toEqual([]);
    });
    test.each([{ enabled: false }, { sourceEnabled: false }])('rejects unapproved source quiet before macro effects %#', async ({ media, ...options }) => {
        const f = fixture(options);
        await expect(beginQuiet(f, { quietPrompt: '{{setvar::x::bad}}', quietImage: media })).rejects.toThrow();
        expect(f.calls).toEqual([]); expect(f.macroInputs).toEqual([]); expect(f.sourceFlush).not.toHaveBeenCalled(); expect(f.sourceListeners.size).toBe(0);
    });
    test.each([[false, undefined], [true, '']])('zero-member presentation retains source undefined/trim result and runs once for duplicate callbacks (trim=%s)', async (trimToSentence, expected) => {
        const entry = { state: 'callback', kind: 'sourceEmptyGroup', callbackId: 'system-message', macroEpoch: 0 };
        const render = jest.fn(options => { expect(f.callbackIdentity.callbackId).toBe(entry.callbackId); expect(options).toEqual({ trimToSentence, removeReasoning: true }); return expected; });
        const flush = jest.fn();
        const f = fixture({ mainApi: 'textgenerationwebui', showEmptyGroupMessage: render, flushEphemeralStoppingStrings: flush, replies: [entry, structuredClone(entry), { state: 'done', ...(expected === undefined ? {} : { result: expected }) }] });
        const result = beginQuiet(f, { quietImage: 'Ignored before provider selection', trimToSentence, forceChId: 9999 });
        await jest.advanceTimersByTimeAsync(150); await expect(result).resolves.toBe(expected);
        expect(render).toHaveBeenCalledTimes(1); expect(acks(f)).toHaveLength(1);
        expect(acks(f)[0].args).toMatchObject({ ok: true });
        if (expected === undefined) expect(acks(f)[0].args).not.toHaveProperty('value'); else expect(acks(f)[0].args.value).toBe(expected);
        expect(starts(f)[0].args.config).toMatchObject({ quietImage: 'Ignored before provider selection', forceChId: 9999 });
        expect(f.cleanUpMessage).not.toHaveBeenCalled(); expect(f.processReasoning).not.toHaveBeenCalled(); expect(f.events).toEqual([]); expect(flush).not.toHaveBeenCalled();
    });
    test('zero-member rendering failure is acknowledged without inventing source output', async () => {
        const f = fixture({ showEmptyGroupMessage() { throw Error('DOM render failed'); }, replies: [{ state: 'callback', kind: 'sourceEmptyGroup', callbackId: 'failed-render', macroEpoch: 0 }, { state: 'error', error: { message: 'Presentation outcome unknown' } }] });
        const result = beginQuiet(f); await jest.advanceTimersByTimeAsync(100);
        await expect(result).rejects.toThrow('Presentation outcome unknown');
        expect(acks(f)[0].args).toMatchObject({ ok: false, error: 'DOM render failed' }); expect(acks(f)[0].args).not.toHaveProperty('value'); expect(f.events).toEqual([]);
    });

    test.each(['wrapper', 'direct'])('%s source lifecycle and prompt/final-data/settings listeners edit canonical server messages under exact epoch scope, never raw arrays', async method => {
        const options = { force_name2: true, quiet_prompt: 'source', quietToLoud: false, skipWIAN: false, force_chid: null, quietImage: null, quietName: null, jsonSchema: null };
        const entries = [callback('started', 'generation_started', ['quiet', options, false]),
            callback('after', 'GENERATION_AFTER_COMMANDS', ['quiet', options, false], { macroEpoch: 1 }),
            callback('prompt', 'chat_completion_prompt_ready', [{ chat: [{ role: 'system', content: 'saved character' }, { role: 'user', content: 'saved history' }], dryRun: false }], { macroEpoch: 2 }),
            callback('final', 'generate_after_data', [{ prompt: [{ role: 'user', content: 'prompt-ready result' }] }, false], { macroEpoch: 2 }),
            callback('settings', 'chat_completion_settings_ready', [{ messages: [{ role: 'user', content: 'compiled' }], temperature: 1 }], { macroEpoch: 2 })];
        const order = [], takeInput = jest.fn(() => { throw Error('Quiet must not consume source input.'); }), f = fixture({ takeInput, replies: [...entries.slice(0, 4), structuredClone(entries[3]), entries[4], { state: 'done', result: 'server result' }],
            async onEmit(event, data) {
                const entry = entries.find(value => value.event === event);
                expect(f.callbackIdentity).toEqual({ invocationId: starts(f)[0].args.invocationId, callbackId: entry.callbackId });
                await Promise.resolve();
                if (event === 'chat_completion_prompt_ready') { expect(data.chat[0].content).toBe('saved character'); data.chat.push({ role: 'system', content: 'listener addition' }); }
                if (event === 'generate_after_data') { expect(data.prompt).toEqual([{ role: 'user', content: 'prompt-ready result' }]); data.prompt = [{ role: 'user', content: 'final replacement' }]; }
                if (event === 'chat_completion_settings_ready') data.temperature = 0.2;
                order.push(event);
            }, sourceFlush: jest.fn(async () => { expect(f.callbackIdentity).toBeDefined(); order.push('drain'); }),
            onRequest(operation) { if (operation === 'generation.poll') return f.replies.shift(); if (operation === 'generation.ack') { expect(f.callbackIdentity).toBeUndefined(); order.push('ack'); } return {}; },
        });
        const result = method === 'wrapper' ? beginQuiet(f, { quietPrompt: 'source' }) : beginSource(f, ['quiet', { quiet_prompt: 'source' }, false], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(300); await expect(result).resolves.toBe('server result');
        expect(starts(f)[0].args.config).not.toHaveProperty('messages');
        expect(acks(f)[2].args.value.args[0].chat).toEqual([{ role: 'system', content: 'saved character' }, { role: 'user', content: 'saved history' }, { role: 'system', content: 'listener addition' }]);
        expect(acks(f)[3].args.value.args).toEqual([{ prompt: [{ role: 'user', content: 'final replacement' }] }, false]);
        expect(acks(f)[4].args.value.args[0].temperature).toBe(0.2);
        expect(f.withCallback.mock.calls.map(([, , refresh]) => refresh)).toEqual([true, true, true, false, false]);
        expect(order).toEqual(entries.flatMap(entry => [entry.event, 'drain', 'ack']));
        expect(f.events.map(({ event }) => event)).toEqual(entries.map(({ event }) => event));
        expect(f.events.every(({ event }) => !event.startsWith('js_'))).toBe(true);
        expect(takeInput).not.toHaveBeenCalled();
    });

    test('quiet Generate replaces its controller after started listeners, before the later lifecycle', async () => {
        const controller = new AbortController();
        const f = fixture({ replies: [callback('started', 'generation_started', ['quiet', {}, false]), callback('after', 'GENERATION_AFTER_COMMANDS', ['quiet', {}, false])],
            onEmit(event) { if (event === 'generation_started') f.script.setExternalAbortController(controller); },
        });
        const quiet = beginQuiet(f); await jest.advanceTimersByTimeAsync(50);
        expect(f.events.map(entry => entry.event)).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS']);
        expect(f.script.stopGeneration()).toBe(true);
        await expect(quiet).rejects.toThrow('Cancelled by source abort controller');
        expect(controller.signal.aborted).toBe(false);
        expect(cancels(f)).toHaveLength(1); expect(acks(f)).toHaveLength(2);
    });

    test('main stop cancels quiet before an indefinitely suspended stopped observer can run', async () => {
        const f = fixture({ replies: [callback('started', 'generation_started', ['quiet', {}, false])],
            onEmit(event) { if (event === 'generation_stopped') return new Promise(() => {}); },
        });
        const quiet = beginQuiet(f); await jest.advanceTimersByTimeAsync(0);
        // Unlike the fixture event bus, source EventEmitter awaits listeners in
        // order. Suspend it before it reaches the legacy stop-event hook.
        const emit = f.eventSource.emit;
        f.eventSource.emit = (event, ...args) => event === 'generation_stopped' ? new Promise(() => {}) : emit(event, ...args);
        expect(f.script.stopGeneration()).toBe(true);
        await expect(quiet).rejects.toThrow('source abort controller');
        expect(cancels(f).map(call => call.args)).toEqual(starts(f).map(call => call.args));
        expect(f.sourceListeners.size).toBe(0);
        expect(f.quietSignals[0].aborted).toBe(true);
    });
    test.each(['active', 'aborted', 'null'])('main stop fences started-suspended quiet with an %s controller even before stopped observers resume', async state => {
        let resume; const suspended = new Promise(resolve => { resume = resolve; });
        const f = fixture({ replies: [callback('started', 'generation_started', ['quiet', {}, false])],
            onEmit(event) { if (event === 'generation_started') return suspended; },
        });
        if (state === 'aborted') f.script.stopGeneration();
        if (state === 'null') f.script.setExternalAbortController(null);
        const quiet = beginQuiet(f); await jest.advanceTimersByTimeAsync(0);
        const emit = f.eventSource.emit;
        f.eventSource.emit = (event, ...args) => event === 'generation_stopped' ? new Promise(() => {}) : emit(event, ...args);
        expect(f.script.stopGeneration()).toBe(state !== 'null');
        await expect(quiet).rejects.toThrow('Cancelled by stop event');
        expect(cancels(f).map(call => call.args)).toEqual(starts(f).map(call => call.args));
        resume(); await jest.advanceTimersByTimeAsync(100);
        expect(acks(f)).toEqual([]); expect(f.quietSignals).toEqual([]);
        expect(f.sourceListeners.size).toBe(0);
    });
    test.each(['abort', 'already aborted', 'null'])('external controller %s cancels quiet during suspended after-commands without needing a stopped event', async state => {
        let resume; const suspended = new Promise(resolve => { resume = resolve; });
        const controller = new AbortController();
        if (state === 'already aborted') controller.abort();
        const f = fixture({ replies: [callback('started', 'generation_started', ['quiet', {}, false]), callback('after', 'GENERATION_AFTER_COMMANDS', ['quiet', {}, false])],
            onEmit(event) { if (event === 'GENERATION_AFTER_COMMANDS') { f.script.setExternalAbortController(state === 'null' ? null : controller); return suspended; } },
        });
        const quiet = beginQuiet(f); await jest.advanceTimersByTimeAsync(50);
        if (state === 'abort') { expect(cancels(f)).toEqual([]); controller.abort(); }
        await expect(quiet).rejects.toThrow(state === 'null' ? 'controller was cleared' : 'source abort controller');
        expect(f.quietSignals[0].aborted).toBe(false);
        expect(f.events.some(entry => entry.event === 'generation_stopped')).toBe(false);
        expect(cancels(f)).toHaveLength(1); resume(); await jest.advanceTimersByTimeAsync(100);
        expect(acks(f)).toHaveLength(1);
    });
    test('replaced controllers lose authority immediately and settings-ready setters cannot acquire an already captured provider call', async () => {
        const previous = new AbortController(), accepted = new AbortController(), late = new AbortController();
        const f = fixture({ replies: [callback('started', 'generation_started', ['quiet', {}, false]), callback('after', 'GENERATION_AFTER_COMMANDS', ['quiet', {}, false]),
            callback('settings', 'chat_completion_settings_ready', [{}])],
            onEmit(event) {
                if (event === 'GENERATION_AFTER_COMMANDS') { f.script.setExternalAbortController(previous); f.script.setExternalAbortController(accepted); previous.abort(); }
                if (event === 'chat_completion_settings_ready') { f.script.setExternalAbortController(late); late.abort(); }
            },
        });
        const quiet = beginQuiet(f); await jest.advanceTimersByTimeAsync(150);
        expect(cancels(f)).toEqual([]); expect(acks(f)).toHaveLength(3);
        accepted.abort(); await expect(quiet).rejects.toThrow('source abort controller');
        expect(cancels(f)).toHaveLength(1); expect(f.quietSignals[0].aborted).toBe(false);
    });
    test('a completed call external controller cannot cancel the next quiet invocation', async () => {
        const previous = new AbortController(); let first = true;
        const f = fixture({ replies: [callback('first-start', 'generation_started', ['quiet', {}, false]), callback('first-after', 'GENERATION_AFTER_COMMANDS', ['quiet', {}, false]), { state: 'done', result: 'first' }],
            onEmit(event) { if (first && event === 'GENERATION_AFTER_COMMANDS') f.script.setExternalAbortController(previous); },
        });
        const completed = beginQuiet(f); await jest.advanceTimersByTimeAsync(150); await expect(completed).resolves.toBe('first');
        first = false; f.replies.push(callback('second-start', 'generation_started', ['quiet', {}, false]));
        const quiet = beginQuiet(f); await jest.advanceTimersByTimeAsync(0);
        previous.abort(); await jest.advanceTimersByTimeAsync(0); expect(cancels(f)).toEqual([]);
        f.script.stopGeneration(); await expect(quiet).rejects.toThrow('source abort controller');
        expect(cancels(f)).toHaveLength(1); expect(starts(f)).toHaveLength(2);
    });
    test('scoped Helper stop notifications do not cancel quiet while unscoped main stop still fences it', async () => {
        const f = fixture({ replies: [callback('started', 'generation_started', ['quiet', {}, false])] });
        const quiet = beginQuiet(f); await jest.advanceTimersByTimeAsync(0);
        await f.eventSource.emit('generation_stopped', 'other-helper-id');
        expect(cancels(f)).toEqual([]); expect(f.quietSignals[0].aborted).toBe(false);
        await f.eventSource.emit('generation_stopped');
        await expect(quiet).rejects.toThrow('Cancelled by stop event');
        expect(cancels(f)).toHaveLength(1);
    });
    test('nested group started hooks inherit the outer signal instead of orphaning its cancellation', async () => {
        const f = fixture({ replies: [callback('outer', 'generation_started', ['quiet', {}, false]),
            callback('wrapper', 'group_wrapper_started', [{ selected_group: 'team', type: 'quiet' }]),
            callback('member', 'generation_started', ['quiet', {}, false])] });
        const quiet = beginQuiet(f); await jest.advanceTimersByTimeAsync(150);
        expect(f.quietSignals).toHaveLength(1);
        expect(f.script.stopGeneration()).toBe(true);
        await expect(quiet).rejects.toThrow('source abort controller');
        expect(f.groupActiveChanges).toEqual([true, false]); expect(cancels(f)).toHaveLength(1);
    });
    test('completed quiet releases its signal and later main stop cannot cancel or replay it', async () => {
        const f = fixture({ replies: [callback('started', 'generation_started', ['quiet', {}, false]), { state: 'done', result: 'finished' }] });
        const quiet = beginQuiet(f); await jest.advanceTimersByTimeAsync(100);
        await expect(quiet).resolves.toBe('finished');
        expect(f.script.stopGeneration()).toBe(true); await jest.advanceTimersByTimeAsync(0);
        expect(cancels(f)).toEqual([]); expect(starts(f)).toHaveLength(1);
    });

    test.each([false, true])('runs actual source cleanup twice with bias/stop/AI/reasoning macros in order, quietToLoud=%s', async quietToLoud => {
        const order = [], macroValues = { '{{bias}}': '', '{{stop}}': 'END', '{{aiEffect}}': 'answer. unfinished', '{{reasonEffect}}': 'unused thought' };
        const settings = { mainApi: 'openai', source: 'custom', showThoughts: true, textGenType: '', trimSpaces: true, reasoning: { auto_parse: true, prefix: '<think>', suffix: '</think>' } };
        const modules = compatibilityImplementation.installExtensionCompatibility(globalThis, { unsupported(name) { throw Error(name); }, request: async () => settings });
        const reasoning = modules['/scripts/reasoning.js']; await reasoning.initialize();
        const substitute = text => { expect(f.callbackIdentity.callbackId).toBe('quiet-output'); order.push(text); return macroValues[text] ?? text; };
        const regex = regexImplementation.installExtensionRegex({ addEventListener() {} }, { browserContext: true, extensionSettings: {}, substituteParams: substitute,
            regexFromString: text => new RegExp(text), request: async () => ({ revision: 'cleanup-regex', enabled: true, characterAllowed: [], presetAllowed: {}, apiId: null, presetName: null, presetScripts: [], scripts: [
                { findRegex: 'provider', replaceString: '{{aiEffect}}', placement: [2] }, { findRegex: 'thought', replaceString: '{{reasonEffect}}', placement: [6] },
            ] }) })['/scripts/extensions/regex/engine.js'];
        await regex.initialize();
        const cleanup = cleanupImplementation.installExtensionCleanup(globalThis, { reasoning, regex, getContext: () => ({ name1: 'User', name2: 'Char' }),
            browserMacros: { getUserPromptBias: () => '{{bias}}', substituteParams: substitute }, unsupported(name) { throw Error(name); },
            request: async () => ({ mainApi: 'openai', customStoppingStrings: '["{{stop}}"]', customStoppingStringsMacro: true, collapse_newlines: false,
                allow_name1_display: true, allow_name2_display: true, auto_fix_generated_markdown: false, trim_sentences: true, trim_spaces: true }),
        });
        await cleanup.initialize(); cleanup.addEphemeralStoppingString('TEMP');
        const output = quietOutput({ quietToLoud, trimToSentence: true });
        const clean = jest.fn(cleanup.cleanUpMessage);
        const f = fixture({ replies: [output, structuredClone(output), { state: 'done', result: 'answer.' }], cleanUpMessage: clean,
            processReasoning: text => { const value = regex.getRegexedString(text, regex.regex_placement.REASONING); if (modules['/scripts/power-user.js'].power_user.trim_spaces) value.trim(); },
            flushEphemeralStoppingStrings: () => { order.push('unblock'); cleanup.flushEphemeralStoppingStrings(); },
            trimToEndSentence: text => { order.push('outer trim'); return cleanup.trimToEndSentence(text); },
            removeReasoningFromString: text => { order.push('outer remove'); return reasoning.removeReasoningFromString(text); },
            sourceFlush: jest.fn(async () => { expect(f.callbackIdentity.callbackId).toBe('quiet-output'); await Promise.resolve(); order.push('drain'); }),
            onRequest(operation) { if (operation === 'generation.poll') return f.replies.shift(); if (operation === 'generation.ack') { expect(f.callbackIdentity).toBeUndefined(); order.push('ack'); } return {}; },
        });
        const result = beginQuiet(f, { quietToLoud, trimToSentence: true }); await jest.advanceTimersByTimeAsync(150); await expect(result).resolves.toBe('answer.');
        expect(clean.mock.calls.map(([options]) => options)).toEqual([false, !quietToLoud].map(displayIncompleteSentences => ({ getMessage: 'provider', isImpersonate: false, isContinue: false, displayIncompleteSentences })));
        expect(order).toEqual(['{{bias}}', '{{stop}}', '{{aiEffect}}', '{{reasonEffect}}', '{{bias}}', '{{stop}}', '{{aiEffect}}', 'unblock', 'outer trim', 'outer remove', 'drain', 'ack']);
        expect(cleanup.getEphemeralStoppingStrings()).toEqual([]); expect(acks(f)).toHaveLength(1); expect(acks(f)[0].args.value).toBe('answer.');
        expect(f.events).toEqual([]); expect(f.activeChanges).toEqual([]);
    });

    test.each([true, false])('schema skips both cleanups and reasoning regex but honors source outer removal policy=%s', async autoParse => {
        const order = [], modules = compatibilityImplementation.installExtensionCompatibility(globalThis, { unsupported(name) { throw Error(name); }, request: async () => ({
            mainApi: 'openai', trimSpaces: true, reasoning: { auto_parse: autoParse, prefix: '<think>', suffix: '</think>' },
        }) });
        const reasoning = modules['/scripts/reasoning.js']; await reasoning.initialize();
        const output = quietOutput({ text: '<think>schema thought</think> result.', reasoning: '', schema: true, trimToSentence: true });
        const expected = autoParse ? 'result.' : output.text;
        const f = fixture({ replies: [output, { state: 'done', result: expected }], flushEphemeralStoppingStrings: () => order.push('unblock'),
            trimToEndSentence: text => { order.push('trim'); return text; }, removeReasoningFromString: text => { order.push('remove'); return reasoning.removeReasoningFromString(text); },
            sourceFlush: jest.fn(async () => order.push('drain')),
        });
        const result = beginQuiet(f, { jsonSchema: { name: 'Answer', value: { type: 'object' } }, trimToSentence: true }); await jest.advanceTimersByTimeAsync(100);
        await expect(result).resolves.toBe(expected); expect(acks(f)[0].args.value).toBe(expected);
        expect(f.cleanUpMessage).not.toHaveBeenCalled(); expect(f.processReasoning).not.toHaveBeenCalled(); expect(order).toEqual(['unblock', 'trim', 'remove', 'drain']);
    });

    test('allows empty source quiet output without Helper controls and snapshots cleared source stops in ACK', async () => {
        let stops = ['source stop']; const getStops = jest.fn(() => stops.slice()), flush = jest.fn(() => { stops = []; });
        const f = fixture({ getEphemeralStoppingStrings: getStops, flushEphemeralStoppingStrings: flush, cleanUpMessage: jest.fn(() => ''), replies: [quietOutput(), { state: 'done', result: '' }] });
        const result = beginQuiet(f); await jest.advanceTimersByTimeAsync(100); await expect(result).resolves.toBe('');
        expect(acks(f)[0].args).toMatchObject({ ok: true, value: '', ephemeralStoppingStrings: [] });
        expect(getStops).toHaveBeenCalledTimes(1); expect(flush).toHaveBeenCalledTimes(1);
    });
    test.each(['', '  {{incvar::empty_activation}} input {{user}}  '])('private empty-activation input preparation is scoped, drained, and never repeated for a duplicate callback: %j', async input => {
        const entry = { state: 'callback', kind: 'sourceInput', callbackId: 'textarea', macroEpoch: 7 }, order = [];
        const prepared = { input, text: input ? '  1 input User  ' : '', messageBias: '', sendDate: '2026-12-04T00:00:00.000Z' };
        const prepare = jest.fn(async () => { expect(f.script.isGenerating()).toBe(true); expect(f.callbackIdentity.callbackId).toBe('textarea'); order.push('actual source adapter'); await Promise.resolve(); return prepared; });
        const f = fixture({ prepareGroupUserInput: prepare, replies: [entry, structuredClone(entry), { state: 'done', result: '' }],
            sourceFlush: jest.fn(async () => { expect(f.callbackIdentity.callbackId).toBe('textarea'); order.push('drain'); }),
        });
        const result = beginQuiet(f, { quietPrompt: 'This is never textarea input' });
        await jest.advanceTimersByTimeAsync(150); await expect(result).resolves.toBe('');
        expect(prepare).toHaveBeenCalledTimes(1); expect(order).toEqual(['actual source adapter', 'drain']);
        expect(acks(f)).toHaveLength(1); expect(acks(f)[0].args).toMatchObject({ ok: true, value: prepared });
        expect(f.withCallback).toHaveBeenCalledWith({ invocationId: starts(f)[0].args.invocationId, callbackId: 'textarea' }, expect.any(Function), true, expect.any(AbortSignal));
        expect(f.events).toEqual([]); expect(f.macroInputs).toEqual([]); expect(f.cleanUpMessage).not.toHaveBeenCalled();
        expect(f.groupActiveChanges).toEqual([true, false]); expect(f.script.isGenerating()).toBe(false);
    });
    test('live group publication runs its actual adapter once and checks native ownership after awaited listeners', async () => {
        const row = { state: 'callback', kind: 'sourceUserMessage', callbackId: 'published', macroEpoch: 7, messageIndex: 0, message: { name: 'User', mes: 'New reviewed-by-capability row', is_user: true, is_system: false }, metadata: { tainted: true } };
        const publish = jest.fn(async (value, checkpoint) => {
            expect(value).toEqual({ messageIndex: row.messageIndex, message: row.message, metadata: row.metadata });
            expect(f.script.isGenerating()).toBe(true);
            await checkpoint(); await Promise.resolve(); await checkpoint();
        });
        const f = fixture({ prepareGroupUserInput: async () => ({ input: '', text: '', messageBias: '', sendDate: 'now' }), publishGroupUserMessage: publish,
            replies: [{ state: 'callback', kind: 'sourceInput', callbackId: 'textarea', macroEpoch: 7 }, row, structuredClone(row), callback('wrapper-start', 'group_wrapper_started', [{ selected_group: 'group', type: 'quiet' }], { macroEpoch: 7 }), callback('wrapper-finish', 'group_wrapper_finished', [{ selected_group: 'group', type: 'quiet' }], { macroEpoch: 7 }), quietOutput({ macroEpoch: 7, sourceNoActivation: true, text: '', reasoning: '' }), { state: 'done', result: '' }],
            onRequest: async operation => operation === 'generation.poll' ? f.callbackIdentity?.callbackId === 'published' ? row : f.replies.shift() ?? { state: 'pending' } : {},
        });
        const result = beginQuiet(f); await jest.advanceTimersByTimeAsync(500); await expect(result).resolves.toBe('');
        expect(publish).toHaveBeenCalledTimes(1);
        expect(acks(f).filter(call => call.args.callbackId === 'published')).toHaveLength(1);
        expect(acks(f).find(call => call.args.callbackId === 'published').args).toMatchObject({ ok: true });
        expect(acks(f).find(call => call.args.callbackId === 'published').args).not.toHaveProperty('value');
        expect(f.events.map(value => value.event)).toEqual(['group_wrapper_started', 'group_wrapper_finished']);
        expect(f.groupActiveChanges).toEqual([true, false]);
    });
    test.each([{ messageIndex: -1 }, { metadata: [] }, { message: { name: 'User', mes: 'Not a user row', is_user: false, is_system: false } }])('rejects malformed live group publication before invoking its renderer: %j', async invalid => {
        const publish = jest.fn();
        const f = fixture({ prepareGroupUserInput: async () => ({}), publishGroupUserMessage: publish, replies: [{ state: 'callback', kind: 'sourceInput', callbackId: 'textarea', macroEpoch: 1 }, { state: 'callback', kind: 'sourceUserMessage', callbackId: 'published', macroEpoch: 1, messageIndex: 0, message: { name: 'User', mes: 'New', is_user: true, is_system: false }, metadata: {}, ...invalid }, { state: 'error', error: { message: 'Invalid publication' } }] });
        const result = beginQuiet(f); await jest.advanceTimersByTimeAsync(100); await expect(result).rejects.toThrow('Invalid publication');
        expect(publish).not.toHaveBeenCalled(); expect(acks(f).find(call => call.args.callbackId === 'published').args).toMatchObject({ ok: false, error: expect.stringContaining('Invalid approved source group') });
    });
    test('source stop during a publication listener prevents its later render and ACK', async () => {
        let release, rendered = false; const suspended = new Promise(resolve => { release = resolve; });
        const row = { state: 'callback', kind: 'sourceUserMessage', callbackId: 'published', macroEpoch: 1, messageIndex: 0, message: { name: 'User', mes: 'Committed', is_user: true, is_system: false }, metadata: {} };
        const publish = jest.fn(async (_value, checkpoint) => { await checkpoint(); await suspended; await checkpoint(); rendered = true; });
        const f = fixture({ prepareGroupUserInput: async () => ({}), publishGroupUserMessage: publish, replies: [{ state: 'callback', kind: 'sourceInput', callbackId: 'textarea', macroEpoch: 1 }, row], onRequest: async operation => operation === 'generation.poll' ? f.callbackIdentity?.callbackId === 'published' ? row : f.replies.shift() ?? { state: 'pending' } : {} });
        const result = beginQuiet(f); await jest.advanceTimersByTimeAsync(100); expect(publish).toHaveBeenCalledTimes(1);
        await f.eventSource.emit('generation_stopped'); await expect(result).rejects.toThrow('Cancelled by stop event');
        release(); await jest.advanceTimersByTimeAsync(100);
        expect(rendered).toBe(false); expect(acks(f).filter(call => call.args.callbackId === 'published')).toEqual([]); expect(f.script.isGenerating()).toBe(false);
    });

    test('empty activation runs only source outer finalizers and does not manufacture provider cleanup or rendered-message events', async () => {
        const order = [], output = quietOutput({ sourceNoActivation: true, text: '', reasoning: '', trimToSentence: true });
        let stops = ['Preserve the next real provider stop'];
        const flush = jest.fn(() => { stops = []; });
        const f = fixture({ replies: [output, structuredClone(output), { state: 'done', result: '' }], getEphemeralStoppingStrings: () => [...stops], flushEphemeralStoppingStrings: flush,
            trimToEndSentence: jest.fn(text => { order.push('trim'); return text; }), removeReasoningFromString: jest.fn(text => { order.push('remove'); return text; }),
        });
        const result = beginQuiet(f, { quietToLoud: true, trimToSentence: true });
        await jest.advanceTimersByTimeAsync(150); await expect(result).resolves.toBe('');
        expect(acks(f)).toHaveLength(1); expect(acks(f)[0].args.value).toBe(''); expect(order).toEqual(['trim', 'remove']);
        expect(f.cleanUpMessage).not.toHaveBeenCalled(); expect(f.processReasoning).not.toHaveBeenCalled(); expect(f.events).toEqual([]);
        expect(flush).not.toHaveBeenCalled(); expect(stops).toEqual(['Preserve the next real provider stop']);
        expect(f.controlCalls).toEqual([]);
        expect(acks(f)[0].args.ephemeralStoppingStrings).toEqual(stops);
    });

    test('source stop cancels suspended textarea preparation without saving a late callback result', async () => {
        let release; const suspended = new Promise(resolve => { release = resolve; });
        const prepare = jest.fn(async () => { await suspended; return { input: 'stale', text: 'stale', messageBias: '', sendDate: 'now' }; });
        const f = fixture({ prepareGroupUserInput: prepare, replies: [{ state: 'callback', kind: 'sourceInput', callbackId: 'textarea', macroEpoch: 1 }] });
        const result = beginQuiet(f); await jest.advanceTimersByTimeAsync(0);
        expect(f.script.isGenerating()).toBe(true);
        await f.eventSource.emit('generation_stopped'); await expect(result).rejects.toThrow('Cancelled by stop event');
        release(); await jest.advanceTimersByTimeAsync(100);
        expect(prepare).toHaveBeenCalledTimes(1); expect(cancels(f)).toHaveLength(1); expect(acks(f)).toEqual([]); expect(f.sourceFlush).not.toHaveBeenCalled();
        expect(f.groupActiveChanges).toEqual([true, false]); expect(f.script.isGenerating()).toBe(false);
    });

    test('character quiet acquires source controls before prompt listeners and releases once before output acknowledgement', async () => {
        const controls = { state: 'callback', kind: 'sourceControls', callbackId: 'controls', macroEpoch: 0 };
        const states = [], flush = jest.fn(() => { states.push(['flush', [...f.controlCalls]]); });
        const f = fixture({ replies: [controls, controls, callback('prompt', 'chat_completion_prompt_ready', [{ chat: [], dryRun: false }]), quietOutput(), { state: 'done', result: 'provider' }], flushEphemeralStoppingStrings: flush,
            onEmit(event) { states.push([event, [...f.controlCalls]]); },
        });
        const result = beginQuiet(f); await jest.advanceTimersByTimeAsync(200); await expect(result).resolves.toBe('provider');
        expect(states).toEqual([['chat_completion_prompt_ready', ['deactivate']], ['flush', ['deactivate', 'activate']]]);
        expect(f.controlCalls).toEqual(['deactivate', 'activate']); expect(flush).toHaveBeenCalledTimes(1);
        expect(f.activeChanges).toEqual([]); expect(f.groupActiveChanges).toEqual([]);
        expect(f.bridge.stopBoundGenerations()).toBe(false);
        expect(acks(f).filter(entry => entry.args.callbackId === 'controls')).toHaveLength(1);
    });

    test.each(['error', 'stop', 'dispose', 'pagehide', 'freeze'])('character quiet restores its source controls on %s', async phase => {
        const f = fixture({ replies: [{ state: 'callback', kind: 'sourceControls', callbackId: 'controls', macroEpoch: 0 }] });
        const result = beginQuiet(f); await jest.advanceTimersByTimeAsync(0); expect(f.controlCalls).toEqual(['deactivate']);
        expect(f.window.TavernHelper.stopAllGeneration()).toBe(true); expect(cancels(f)).toEqual([]);
        if (phase === 'error') { f.replies.push({ state: 'error', sourceQuietUnblocked: true, error: { message: 'provider failed' } }); await jest.advanceTimersByTimeAsync(100); }
        else if (phase === 'stop') await f.eventSource.emit('generation_stopped');
        else if (phase === 'dispose') f.bridge.dispose();
        else f.lifecycle(phase);
        await expect(result).rejects.toThrow();
        await jest.advanceTimersByTimeAsync(0);
        expect(f.controlCalls).toEqual(['deactivate', 'activate']);
        expect(f.activeChanges).toEqual([]); expect(f.groupActiveChanges).toEqual([]);
    });

    test('source group controls activate before drafted callbacks and unblock once before wrapper restoration', async () => {
        const states = [];
        const f = fixture({ replies: [callback('wrapper', 'group_wrapper_started', [{ selected_group: 'team', type: 'quiet' }]), callback('drafted', 'group_member_drafted', [2]), callback('nested', 'generation_started', ['quiet', {}, false]), quietOutput(), callback('finished', 'group_wrapper_finished', [{ selected_group: 'team', type: 'quiet' }]), { state: 'done', result: 'provider' }],
            onEmit(event) { states.push([event, f.script.isGenerating(), f.script.is_send_press, [...f.controlCalls]]); },
        });
        const result = beginQuiet(f); await jest.advanceTimersByTimeAsync(300); await expect(result).resolves.toBe('provider');
        expect(states).toEqual([['group_wrapper_started', true, false, []], ['group_member_drafted', true, false, ['deactivate']], ['generation_started', true, false, ['deactivate']], ['group_wrapper_finished', false, false, ['deactivate', 'activate']]]);
        expect(f.controlCalls).toEqual(['deactivate', 'activate']);
        expect(f.groupActiveChanges).toEqual([true, false]); expect(f.activeChanges).toEqual([]); expect(f.bridge.stopBoundGenerations()).toBe(false);
        expect(f.script.isGenerating()).toBe(false);
    });

    test('source group failure restores controls after identity reset and before wrapper-finished listeners', async () => {
        const states = [];
        const f = fixture({ replies: [callback('wrapper', 'group_wrapper_started', [{ selected_group: 'team', type: 'quiet' }]), callback('drafted', 'group_member_drafted', [2]), callback('finished', 'group_wrapper_finished', [{ selected_group: 'team', type: 'quiet' }]), { state: 'error', error: { message: 'prompt failed before output' } }],
            onEmit(event) { if (event === 'group_wrapper_finished') states.push({ busy: f.script.isGenerating(), controls: [...f.controlCalls] }); },
        });
        const result = beginQuiet(f); await jest.advanceTimersByTimeAsync(200);
        await expect(result).rejects.toThrow('prompt failed before output');
        expect(states).toEqual([{ busy: false, controls: ['deactivate', 'activate'] }]);
        expect(f.controlCalls).toEqual(['deactivate', 'activate']);
        expect(f.bridge.stopBoundGenerations()).toBe(false);
    });

    test.each(['error', 'stop', 'dispose', 'pagehide', 'freeze'])('source group activity is cleared on %s without retaining owned controls or manufacturing a finished event', async phase => {
        const f = fixture({ replies: [callback('wrapper', 'group_wrapper_started', [{ selected_group: 'team', type: 'quiet' }]), callback('drafted', 'group_member_drafted', [2])] });
        const result = beginQuiet(f); await jest.advanceTimersByTimeAsync(0); expect(f.script.isGenerating()).toBe(true);
        expect(f.controlCalls).toEqual(['deactivate']);
        expect(f.window.TavernHelper.stopAllGeneration()).toBe(true); expect(f.script.isGenerating()).toBe(true);
        if (phase === 'error') { f.replies.push({ state: 'error', error: { message: 'failed group' } }); await jest.advanceTimersByTimeAsync(100); }
        else if (phase === 'stop') await f.eventSource.emit('generation_stopped');
        else if (phase === 'dispose') f.bridge.dispose();
        else f.lifecycle(phase);
        await expect(result).rejects.toThrow();
        expect(f.controlCalls).toEqual(['deactivate', 'activate']);
        expect(f.groupActiveChanges).toEqual([true, false]); expect(f.script.isGenerating()).toBe(false);
        expect(f.events.filter(({ event }) => event === 'group_wrapper_finished')).toEqual([]);
    });

    test('finishing source group activity does not clear an independently active Helper generation', async () => {
        const f = fixture({ replies: [callback('wrapper', 'group_wrapper_started', [{ selected_group: 'team', type: 'quiet' }])] });
        const quiet = beginQuiet(f); await jest.advanceTimersByTimeAsync(0);
        const managed = begin(f); await jest.advanceTimersByTimeAsync(0);
        expect(f.script.is_send_press).toBe(true);
        f.replies.push({ state: 'done', result: 'quiet' }); await jest.advanceTimersByTimeAsync(50); await quiet;
        expect(f.groupActiveChanges).toEqual([true, false]); expect(f.script.isGenerating()).toBe(true);
        const stopped = expect(managed).rejects.toThrow('cancelled'); f.window.TavernHelper.stopAllGeneration(); await stopped;
        expect(f.script.isGenerating()).toBe(false);
    });


    test.each(['wrapper', 'direct'].flatMap(method => ['generation_started', 'GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data'].map(event => ({ method, event }))))('unscoped main stop cancels suspended $method $event without Helper controls, late ACK, or quiet unblock', async ({ method, event }) => {
        let resume; const suspended = new Promise(resolve => { resume = resolve; }), flush = jest.fn();
        const args = event === 'chat_completion_prompt_ready' ? [{ chat: [], dryRun: false }] : event === 'generate_after_data' ? [{ prompt: [] }, false] : ['quiet', {}, false];
        const takeInput = jest.fn(() => { throw Error('Quiet must not consume source input.'); }), f = fixture({ takeInput, replies: [callback('suspended', event, args)], flushEphemeralStoppingStrings: flush,
            async onEmit(name) { if (name === event) await suspended; },
        });
        const result = method === 'wrapper' ? beginQuiet(f) : beginSource(f, ['quiet', {}, false], 'generateSourceOrdinary');
        await jest.advanceTimersByTimeAsync(0);
        expect(f.window.TavernHelper.stopAllGeneration()).toBe(true); expect(f.window.TavernHelper.stopGenerationById('')).toBe(false); expect(f.bridge.stopBoundGenerations()).toBe(false);
        expect(cancels(f)).toHaveLength(0); expect(f.script.stopGeneration()).toBe(true); await expect(result).rejects.toThrow('Cancelled by stop event');
        expect(cancels(f)[0].args).toEqual(starts(f)[0].args); expect(f.sourceListeners.size).toBe(0);
        resume(); await jest.advanceTimersByTimeAsync(100);
        expect(acks(f)).toEqual([]); expect(flush).not.toHaveBeenCalled(); expect(f.sourceFlush).not.toHaveBeenCalled(); expect(f.activeChanges).toEqual([]);
        expect(takeInput).not.toHaveBeenCalled();
    });

    test.each(['generation.start', 'generation.ack'])('lost quiet %s never replays output cleanup or admission', async lost => {
        const flush = jest.fn(), f = fixture({ flushEphemeralStoppingStrings: flush, onRequest(operation) {
            if (operation === lost) throw Error('Lost quiet reply; outcome uncertain.');
            if (operation === 'generation.poll') return quietOutput(); return {};
        } });
        const result = beginQuiet(f); await jest.advanceTimersByTimeAsync(200); await expect(result).rejects.toThrow('outcome uncertain');
        expect(starts(f)).toHaveLength(1); expect(cancels(f)).toHaveLength(1); expect(acks(f)).toHaveLength(lost === 'generation.ack' ? 1 : 0);
        expect(f.cleanUpMessage).toHaveBeenCalledTimes(lost === 'generation.ack' ? 2 : 0); expect(flush).toHaveBeenCalledTimes(lost === 'generation.ack' ? 1 : 0);
        expect(f.macroInputs).toEqual([]); expect(f.sourceListeners.size).toBe(0);
    });

    test('disabled outer flags preserve reasoning and incomplete text without changing raw cleanup defaults', async () => {
        const text = '<think>preserved</think> answer without punctuation';
        const f = fixture({ replies: [quietOutput({ text, removeReasoning: false }), { state: 'done', result: text }] });
        const result = beginQuiet(f, { removeReasoning: false }); await jest.advanceTimersByTimeAsync(100); await expect(result).resolves.toBe(text);
        expect(acks(f)[0].args.value).toBe(text); expect(f.trimToEndSentence).not.toHaveBeenCalled(); expect(f.removeReasoningFromString).not.toHaveBeenCalled();
        expect(f.cleanUpMessage).toHaveBeenCalledTimes(2);
        expect(f.cleanUpMessage.mock.calls.every(([options]) => !Object.hasOwn(options, 'includeUserPromptBias') && !Object.hasOwn(options, 'trimNames') && !Object.hasOwn(options, 'trimWrongNames'))).toBe(true);
    });

    test('observing a retained quiet result cannot replay cleanup, reasoning, or source unblock', async () => {
        const flush = jest.fn(), f = fixture({ flushEphemeralStoppingStrings: flush, replies: [{ state: 'done', result: 'retained result', sourceQuietUnblocked: true }] });
        await expect(beginQuiet(f)).resolves.toBe('retained result');
        expect(flush).not.toHaveBeenCalled(); expect(f.cleanUpMessage).not.toHaveBeenCalled(); expect(f.processReasoning).not.toHaveBeenCalled(); expect(acks(f)).toEqual([]);
        expect(f.flushWorldInfoInjections).not.toHaveBeenCalled();
    });

    test.each([true, false])('only an explicit handled quiet error marker clears source stops: %s', async handled => {
        const flush = jest.fn(), f = fixture({ flushEphemeralStoppingStrings: flush, replies: [{ state: 'error', ...(handled ? { sourceQuietUnblocked: true } : {}), error: { message: 'failed' } }] });
        await expect(beginQuiet(f)).rejects.toThrow('failed'); expect(flush).toHaveBeenCalledTimes(handled ? 1 : 0); expect(acks(f)).toEqual([]);
        expect(f.flushWorldInfoInjections).toHaveBeenCalledTimes(handled ? 1 : 0);
    });
});

describe('direct source Generate quiet browser boundary', () => {
    const beginDirect = (f, options = {}, dryRun = false) => beginSource(f, ['quiet', options, dryRun], 'generateSourceOrdinary');
    const controls = { state: 'callback', kind: 'sourceControls', callbackId: 'controls', macroEpoch: 0 };

    test.each([{}, { automatic_trigger: false }, { quiet_prompt: 'Direct prompt', quietToLoud: true, skipWIAN: true, force_chid: 4, force_name2: false, quietImage: null, quietName: 'Quiet', depth: 0, jsonSchema: null }])('returns cleaned text retaining reasoning and incomplete sentences without adding omitted source options: %j', async options => {
        const text = '<think>retained reasoning</think> answer without punctuation';
        const signal = new AbortController().signal, sourceOptions = { ...options, signal };
        const takeInput = jest.fn(() => 'Do not consume'), flush = jest.fn();
        const output = quietOutput({ text: `  ${text}  `, quietToLoud: options.quietToLoud ?? false, removeReasoning: false });
        const f = fixture({ takeInput, flushEphemeralStoppingStrings: flush,
            replies: [callback('started', 'generation_started', ['quiet', options, false]), callback('after', 'GENERATION_AFTER_COMMANDS', ['quiet', options, false]), controls, structuredClone(controls), output, structuredClone(output)],
            onRequest(operation, args) {
                if (operation === 'generation.poll') return f.replies.shift() ?? { state: 'pending' };
                if (operation === 'generation.ack' && args.callbackId === output.callbackId) f.replies.push({ state: 'done', result: args.value });
                return {};
            },
        });
        const result = beginDirect(f, sourceOptions); await jest.advanceTimersByTimeAsync(350);
        await expect(result).resolves.toBe(text);
        expect(starts(f)[0].args).toMatchObject({ method: 'sourceOrdinary', config: { type: 'quiet', options, input: '', dryRun: false } });
        expect(starts(f)[0].args.config.options).toEqual(options);
        expect(sourceOptions).toEqual({ ...options, signal });
        expect(f.events.map(row => row.args)).toEqual([['quiet', options, false], ['quiet', options, false]]);
        expect(f.cleanUpMessage.mock.calls.map(([value]) => value)).toEqual([false, !options.quietToLoud].map(displayIncompleteSentences => ({ getMessage: output.text, isImpersonate: false, isContinue: false, displayIncompleteSentences })));
        expect(f.processReasoning).toHaveBeenCalledWith('thought');
        expect(f.trimToEndSentence).not.toHaveBeenCalled(); expect(f.removeReasoningFromString).not.toHaveBeenCalled();
        expect(acks(f).filter(row => row.args.callbackId === output.callbackId).map(row => row.args.value)).toEqual([text]);
        expect(f.controlCalls).toEqual(['deactivate', 'activate']); expect(flush).toHaveBeenCalledTimes(1);
        expect(takeInput).not.toHaveBeenCalled(); expect(f.macroInputs).toEqual([]); expect(f.activeChanges).toEqual([]);
        expect(f.bridge.stopBoundGenerations()).toBe(false); expect(f.quietSignals).toEqual([]);
    });

    test('schema returns the exact provider text early without either cleanup, reasoning processing or wrapper finalizers', async () => {
        const text = '  <think>schema reasoning</think> {"answer":"unfinished"}  ';
        const output = quietOutput({ text, schema: true, removeReasoning: false });
        const order = [], f = fixture({ takeInput: jest.fn(), replies: [controls, output],
            flushEphemeralStoppingStrings: () => order.push([...f.controlCalls]),
            onRequest(operation, args) {
                if (operation === 'generation.poll') return f.replies.shift() ?? { state: 'pending' };
                if (operation === 'generation.ack' && args.callbackId === output.callbackId) f.replies.push({ state: 'done', result: args.value });
                return {};
            },
        });
        const result = beginDirect(f, { jsonSchema: { name: 'Answer', value: { type: 'object' } } });
        await jest.advanceTimersByTimeAsync(150); await expect(result).resolves.toBe(text);
        expect(acks(f).find(row => row.args.callbackId === output.callbackId).args).toMatchObject({ ok: true, value: text });
        expect(f.cleanUpMessage).not.toHaveBeenCalled(); expect(f.processReasoning).not.toHaveBeenCalled();
        expect(f.trimToEndSentence).not.toHaveBeenCalled(); expect(f.removeReasoningFromString).not.toHaveBeenCalled();
        expect(order).toEqual([['deactivate', 'activate']]);
    });

    test.each([{ removeReasoning: true }, { trimToSentence: true }, { quietToLoud: true }, { schema: true }])('rejects wrapper-only or mismatched quiet output without transforming the provider text: %j', async invalid => {
        const f = fixture({ takeInput: jest.fn(), replies: [quietOutput({ removeReasoning: false, ...invalid }), { state: 'error', error: { message: 'Invalid direct quiet output' } }] });
        const result = beginDirect(f); await jest.advanceTimersByTimeAsync(100); await expect(result).rejects.toThrow('Invalid direct quiet output');
        expect(acks(f)[0].args).toMatchObject({ ok: false, error: 'Invalid source quiet output callback.' });
        expect(f.cleanUpMessage).not.toHaveBeenCalled(); expect(f.processReasoning).not.toHaveBeenCalled();
        expect(f.trimToEndSentence).not.toHaveBeenCalled(); expect(f.removeReasoningFromString).not.toHaveBeenCalled();
    });

    test('drafted groups retain group activity and source controls without borrowing Helper send state', async () => {
        const states = [], output = quietOutput({ removeReasoning: false, sourceGroup: true });
        const f = fixture({ takeInput: jest.fn(), replies: [callback('wrapper', 'group_wrapper_started', [{ selected_group: 'team', type: 'quiet' }]), callback('drafted', 'group_member_drafted', [2]), callback('started', 'generation_started', ['quiet', {}, false]), output, callback('finished', 'group_wrapper_finished', [{ selected_group: 'team', type: 'quiet' }])],
            onEmit(event) { states.push([event, f.script.isGenerating(), f.script.is_send_press, [...f.controlCalls]]); },
            onRequest(operation, args) {
                if (operation === 'generation.poll') return f.replies.shift() ?? { state: 'pending' };
                if (operation === 'generation.ack' && args.callbackId === output.callbackId) f.replies.push({ state: 'done', result: args.value });
                return {};
            },
        });
        const result = beginDirect(f, { quietToLoud: true }); await jest.advanceTimersByTimeAsync(300); await expect(result).resolves.toBe('provider');
        expect(states).toEqual([['group_wrapper_started', true, false, []], ['group_member_drafted', true, false, ['deactivate']], ['generation_started', true, false, ['deactivate']], ['group_wrapper_finished', false, false, ['deactivate', 'activate']]]);
        expect(f.groupActiveChanges).toEqual([true, false]); expect(f.activeChanges).toEqual([]);
        expect(f.cleanUpMessage.mock.calls.map(([value]) => value.displayIncompleteSentences)).toEqual([false, true]);
        expect(f.controlCalls).toEqual(['deactivate', 'activate']); expect(f.quietSignals).toHaveLength(1);
        expect(f.script.isGenerating()).toBe(false); expect(f.bridge.stopBoundGenerations()).toBe(false);
    });

    test('no-activation group input and live publication run once without provider cleanup or quiet unblock', async () => {
        const prepared = { input: 'Draft', text: 'Draft', messageBias: '', sendDate: 'now' };
        const row = { state: 'callback', kind: 'sourceUserMessage', callbackId: 'published', macroEpoch: 0, messageIndex: 0, message: { name: 'User', mes: 'Draft', is_user: true, is_system: false }, metadata: {} };
        const prepare = jest.fn(async () => prepared), flush = jest.fn();
        const publish = jest.fn(async (value, checkpoint) => { expect(value.message.mes).toBe('Draft'); expect(f.script.isGenerating()).toBe(true); await checkpoint(); });
        const output = quietOutput({ sourceNoActivation: true, text: '', reasoning: '', removeReasoning: false });
        const f = fixture({ takeInput: jest.fn(), prepareGroupUserInput: prepare, publishGroupUserMessage: publish, flushEphemeralStoppingStrings: flush,
            replies: [{ state: 'callback', kind: 'sourceInput', callbackId: 'textarea', macroEpoch: 0 }, row, structuredClone(row), callback('wrapper', 'group_wrapper_started', [{ selected_group: 'team', type: 'quiet' }]), callback('finished', 'group_wrapper_finished', [{ selected_group: 'team', type: 'quiet' }]), output],
            onRequest(operation, args) {
                if (operation === 'generation.poll') return f.callbackIdentity?.callbackId === row.callbackId ? row : f.replies.shift() ?? { state: 'pending' };
                if (operation === 'generation.ack' && args.callbackId === output.callbackId) f.replies.push({ state: 'done', result: args.value });
                return {};
            },
        });
        const result = beginDirect(f, { quietToLoud: true }); await jest.advanceTimersByTimeAsync(400); await expect(result).resolves.toBe('');
        expect(prepare).toHaveBeenCalledTimes(1); expect(publish).toHaveBeenCalledTimes(1);
        expect(acks(f).find(value => value.args.callbackId === 'textarea').args.value).toEqual(prepared);
        expect(acks(f).filter(value => value.args.callbackId === row.callbackId)).toHaveLength(1);
        expect(f.groupActiveChanges).toEqual([true, false]); expect(f.controlCalls).toEqual([]);
        expect(flush).not.toHaveBeenCalled(); expect(f.cleanUpMessage).not.toHaveBeenCalled(); expect(f.processReasoning).not.toHaveBeenCalled();
        expect(f.trimToEndSentence).not.toHaveBeenCalled(); expect(f.removeReasoningFromString).not.toHaveBeenCalled();
        expect(f.events.map(value => value.event)).toEqual(['group_wrapper_started', 'group_wrapper_finished']);
    });

    test('zero-member group renders once with both wrapper transformations disabled and returns undefined', async () => {
        const entry = { state: 'callback', kind: 'sourceEmptyGroup', callbackId: 'empty', macroEpoch: 0 };
        const render = jest.fn(() => undefined), flush = jest.fn();
        const f = fixture({ takeInput: jest.fn(), showEmptyGroupMessage: render, flushEphemeralStoppingStrings: flush, replies: [entry, structuredClone(entry), { state: 'done' }] });
        const result = beginDirect(f); await jest.advanceTimersByTimeAsync(150); await expect(result).resolves.toBeUndefined();
        expect(render).toHaveBeenCalledTimes(1); expect(render).toHaveBeenCalledWith({ trimToSentence: false, removeReasoning: false });
        expect(acks(f)).toHaveLength(1); expect(acks(f)[0].args).toMatchObject({ ok: true }); expect(acks(f)[0].args).not.toHaveProperty('value');
        expect(flush).not.toHaveBeenCalled(); expect(f.cleanUpMessage).not.toHaveBeenCalled(); expect(f.processReasoning).not.toHaveBeenCalled();
        expect(f.controlCalls).toEqual([]); expect(f.groupActiveChanges).toEqual([]);
    });

    test.each(['abort', 'stop', 'dispose'])('restores source controls and fences late listener completion and ACK after direct quiet %s', async action => {
        let resume; const suspended = new Promise(resolve => { resume = resolve; }), controller = new AbortController();
        const f = fixture({ takeInput: jest.fn(), replies: [callback('started', 'generation_started', ['quiet', {}, false]), controls, callback('after', 'GENERATION_AFTER_COMMANDS', ['quiet', {}, false])],
            onEmit(event) { if (event === 'GENERATION_AFTER_COMMANDS') return suspended; },
        });
        const result = beginDirect(f, { signal: controller.signal }); await jest.advanceTimersByTimeAsync(100);
        expect(f.controlCalls).toEqual(['deactivate']); expect(f.window.TavernHelper.stopAllGeneration()).toBe(true); expect(cancels(f)).toEqual([]);
        const flushes = f.sourceFlush.mock.calls.length;
        if (action === 'abort') controller.abort(); else if (action === 'stop') f.script.stopGeneration(); else f.bridge.dispose();
        await expect(result).rejects.toThrow(action === 'dispose' ? /disposed/ : /Cancelled/);
        resume(); await jest.advanceTimersByTimeAsync(100);
        expect(acks(f).map(row => row.args.callbackId)).toEqual(['started', 'controls']);
        expect(f.sourceFlush).toHaveBeenCalledTimes(flushes); expect(f.controlCalls).toEqual(['deactivate', 'activate']);
        expect(cancels(f).map(row => row.args)).toEqual(starts(f).map(row => row.args)); expect(f.sourceListeners.size).toBe(0);
    });

    test('locks the direct provider signal before settings listeners and ignores scoped Helper stop events', async () => {
        const accepted = new AbortController(), late = new AbortController();
        const f = fixture({ takeInput: jest.fn(), replies: [callback('started', 'generation_started', ['quiet', {}, false]), callback('after', 'GENERATION_AFTER_COMMANDS', ['quiet', {}, false]), controls, callback('settings', 'chat_completion_settings_ready', [{}])],
            onEmit(event) {
                if (event === 'GENERATION_AFTER_COMMANDS') f.script.setExternalAbortController(accepted);
                if (event === 'chat_completion_settings_ready') { f.script.setExternalAbortController(late); late.abort(); }
            },
        });
        const result = beginDirect(f); await jest.advanceTimersByTimeAsync(200);
        await f.eventSource.emit('generation_stopped', 'helper-id');
        expect(cancels(f)).toEqual([]); expect(acks(f)).toHaveLength(4);
        accepted.abort(); await expect(result).rejects.toThrow('source abort controller'); await jest.advanceTimersByTimeAsync(0);
        expect(f.controlCalls).toEqual(['deactivate', 'activate']); expect(cancels(f)).toHaveLength(1);
    });

    test.each(['js_generation_started', 'js_stream_token_received'])('rejects Helper-only %s events in direct quiet', async event => {
        const f = fixture({ takeInput: jest.fn(), replies: [callback('helper', event, []), { state: 'error', error: { message: 'Source-only events required' } }] });
        const result = beginDirect(f); await jest.advanceTimersByTimeAsync(100); await expect(result).rejects.toThrow('Source-only events required');
        expect(f.events).toEqual([]); expect(acks(f)[0].args).toMatchObject({ ok: false, error: 'Source Generate cannot emit Helper events.' });
    });

    test('dry quiet uses ordinary readonly preview callbacks without consuming the textarea or running quiet output', async () => {
        let textarea = 'Keep {{incvar::draft}} intact';
        const takeInput = jest.fn(() => { const value = textarea; textarea = ''; return value; }), prepare = jest.fn(), render = jest.fn(), publish = jest.fn();
        const f = fixture({ takeInput, prepareGroupUserInput: prepare, showEmptyGroupMessage: render, publishGroupUserMessage: publish,
            replies: [callback('started', 'generation_started', ['quiet', {}, true]), callback('after', 'GENERATION_AFTER_COMMANDS', ['quiet', {}, true]), callback('prompt', 'chat_completion_prompt_ready', [{ chat: [{ role: 'user', content: 'preview' }], dryRun: true }]), { state: 'done' }],
            onEmit(event, data) { if (event === 'chat_completion_prompt_ready') data.chat.push({ role: 'system', content: 'readonly preview listener' }); },
        });
        const result = beginDirect(f, {}, true); await jest.advanceTimersByTimeAsync(200); await expect(result).resolves.toBeUndefined();
        expect(starts(f)[0].args.config).toEqual({ type: 'quiet', options: {}, input: '', dryRun: true });
        expect(acks(f).find(row => row.args.callbackId === 'prompt').args.value.args[0]).toEqual({ chat: [{ role: 'user', content: 'preview' }, { role: 'system', content: 'readonly preview listener' }], dryRun: true });
        expect(textarea).toBe('Keep {{incvar::draft}} intact'); expect(takeInput).not.toHaveBeenCalled(); expect(prepare).not.toHaveBeenCalled();
        expect(render).not.toHaveBeenCalled(); expect(publish).not.toHaveBeenCalled(); expect(f.cleanUpMessage).not.toHaveBeenCalled();
        expect(f.processReasoning).not.toHaveBeenCalled(); expect(f.macroInputs).toEqual([]); expect(f.controlCalls).toEqual([]); expect(f.groupActiveChanges).toEqual([]);
    });

    test.each(['sourceInput', 'sourceUserMessage', 'sourceEmptyGroup', 'sourceOutput'])('dry quiet rejects a non-readonly %s callback without touching input or output', async kind => {
        const takeInput = jest.fn(), prepare = jest.fn(), render = jest.fn(), publish = jest.fn();
        const f = fixture({ takeInput, prepareGroupUserInput: prepare, showEmptyGroupMessage: render, publishGroupUserMessage: publish,
            replies: [{ ...quietOutput({ removeReasoning: false }), kind }, { state: 'error', error: { message: 'Readonly preview only' } }],
        });
        const result = beginDirect(f, {}, true); await jest.advanceTimersByTimeAsync(100); await expect(result).rejects.toThrow('Readonly preview only');
        expect(acks(f)[0].args.ok).toBe(false); expect(takeInput).not.toHaveBeenCalled(); expect(prepare).not.toHaveBeenCalled(); expect(render).not.toHaveBeenCalled(); expect(publish).not.toHaveBeenCalled();
        expect(f.cleanUpMessage).not.toHaveBeenCalled(); expect(f.processReasoning).not.toHaveBeenCalled(); expect(f.controlCalls).toEqual([]); expect(f.groupActiveChanges).toEqual([]);
    });

    test.each([false, true])('restores direct controls on provider failure and clears stops only for an explicit handled marker: %s', async handled => {
        const flush = jest.fn();
        const f = fixture({ takeInput: jest.fn(), flushEphemeralStoppingStrings: flush, replies: [controls, { state: 'error', ...(handled ? { sourceQuietUnblocked: true } : {}), error: { message: 'Provider failed' } }] });
        const result = beginDirect(f); await jest.advanceTimersByTimeAsync(100); await expect(result).rejects.toThrow('Provider failed');
        expect(f.controlCalls).toEqual(['deactivate', 'activate']); expect(flush).toHaveBeenCalledTimes(handled ? 1 : 0);
        expect(f.cleanUpMessage).not.toHaveBeenCalled(); expect(f.processReasoning).not.toHaveBeenCalled();
    });

    test('a lost direct output acknowledgement never repeats double cleanup, reasoning, unblock or admission', async () => {
        const flush = jest.fn(), output = quietOutput({ removeReasoning: false });
        const f = fixture({ takeInput: jest.fn(), flushEphemeralStoppingStrings: flush, onRequest(operation) {
            if (operation === 'generation.poll') return output;
            if (operation === 'generation.ack') throw Error('Lost direct output acknowledgement');
            return {};
        } });
        const result = beginDirect(f); await jest.advanceTimersByTimeAsync(200); await expect(result).rejects.toThrow('Lost direct output acknowledgement');
        expect(starts(f)).toHaveLength(1); expect(acks(f)).toHaveLength(1); expect(cancels(f)).toHaveLength(1);
        expect(f.cleanUpMessage).toHaveBeenCalledTimes(2); expect(f.processReasoning).toHaveBeenCalledTimes(1); expect(flush).toHaveBeenCalledTimes(1);
        expect(f.trimToEndSentence).not.toHaveBeenCalled(); expect(f.removeReasoningFromString).not.toHaveBeenCalled();
    });
});
