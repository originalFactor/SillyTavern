import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { NativeHelperFunctionTools } from '../dist/src/headless/tavern-helper-native-tools.js';
import { resolveClientToolCalls } from '../dist/src/headless/client-tools.js';
import { beginGeneration, cancel, clearGenerations, createGeneration, endGeneration, getGeneration } from '../dist/src/headless/generation-store.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { SlashCommand, SlashCommandRegistry, executeNativeSlash } from '../dist/src/headless/slash-runtime/index.js';
import { registerNativeSlashCommands } from '../dist/src/headless/slash-native-commands.js';
import { createNativeVariableApi } from '../dist/src/headless/tavern-helper-variables.js';
import { createNativeResourceApi } from '../dist/src/headless/tavern-helper-resource-api.js';
import { NativeHelperSlash } from '../dist/src/headless/tavern-helper-slash.js';

const tool = (overrides = {}) => ({ name: 'lookup', displayName: 'Lookup', description: 'Find a record', parameters: { type: 'object' }, action: args => `Found ${args.id}`, ...overrides });
const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
};
function owner() {
    let active = true;
    const disposals = [];
    return {
        assertActive() { if (!active) throw Error('Script owner stopped'); },
        own(dispose) { disposals.push(dispose); },
        disable() { active = false; },
        dispose() { active = false; for (const dispose of disposals.splice(0)) dispose(); },
    };
}
let root, manager, sourceOwner, generationOwner, source, record, running, admitted;
beforeAll(() => setConfigFilePath(path.join(serverDirectory, 'default/config.yaml')));
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-native-tools-'));
    manager = new NativeHelperFunctionTools();
    sourceOwner = owner(); generationOwner = owner(); source = manager.bind(sourceOwner);
    record = createGeneration({ handle: 'owner', clientRequestId: 'native', characterId: 'role', chatId: 'chat', type: 'normal', directories: { root } }).record;
    beginGeneration(record);
    running = undefined; admitted = undefined;
});
afterEach(async () => {
    cancel(record);
    if (running) await running.catch(() => {});
    admitted?.dispose();
    manager.clear();
    endGeneration(record);
    clearGenerations();
    fs.rmSync(root, { recursive: true, force: true });
});
function journal() {
    return JSON.parse(fs.readFileSync(path.join(root, 'api-v1-generations', `${record.requestId}.json`), 'utf8'));
}
async function startBatch(argumentsText = '{"id":"42"}') {
    admitted = await manager.snapshot(generationOwner);
    admitted.onAdmission(record);
    running = resolveClientToolCalls(record, {
        toolCalls: [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: argumentsText } }],
        protectToolResult: value => value.replaceAll('secret', '[redacted]'),
    }, admitted.tools, admitted.metadata);
    running.catch(() => {});
    const batch = record.toolBatches[0];
    return {
        batch,
        input: { expectedRevision: batch.revision, catalogRevision: batch.catalogRevision, executionId: 'execution-1', callId: 'call-1', attemptId: 'attempt-1' },
        execute(input) { return manager.execute(record.requestId, batch.id, input ?? this.input); },
    };
}

describe('explicit native helper function tool execution', () => {
    test('captured source definitions cannot borrow generation leases or finish after owner retirement', async () => {
        const entered = deferred(), finish = deferred(), leases = [], raw = { value: 7 };
        source.registerFunctionTool(tool({ action: async () => { leases.push(manager.generationOwner()); entered.resolve(); await finish.promise; return raw; } }));
        const [captured] = source.ToolManager.tools;
        source.unregisterFunctionTool('lookup');
        const pending = captured.invoke({}); await entered.promise;
        expect(leases).toEqual([undefined]); sourceOwner.dispose(); finish.resolve();
        await expect(pending).rejects.toThrow();
        expect(() => captured.toFunctionOpenAI()).toThrow();
        expect(() => source.ToolManager.tools).toThrow();
    });
    test.each([
        ['no return', undefined], ['function', () => 'not invoked'], ['symbol', Symbol('result')],
        ['toJSON returning undefined', { toJSON() {} }],
    ])('source %s results stay undefined through captured methods and batches but strict invocation rejects', async (_label, value) => {
        const action = jest.fn(async () => { expect(manager.generationOwner()).toBeUndefined(); return value; });
        source.registerFunctionTool(tool({ action, formatMessage: () => '' }));
        const invoke = source.ToolManager.invokeFunctionTool, invokeBatch = source.ToolManager.invokeFunctionTools;
        const [captured] = source.ToolManager.tools;
        await expect(invoke('lookup', '{}')).resolves.toBeUndefined();
        await expect(manager.invoke(sourceOwner, 'lookup', {})).rejects.toThrow('must return JSON or text');
        const batch = await invokeBatch([[{ id: 'empty', function: { name: 'lookup', arguments: '{}' } }]]);
        expect(batch.invocations).toEqual([{ id: 'empty', displayName: 'Lookup', name: 'lookup', parameters: '{}', result: undefined, error: false, signature: null, reasoning: null }]);
        expect(Object.hasOwn(batch.invocations[0], 'result')).toBe(true);
        expect(batch.errors).toEqual([]); expect(batch.stealthCalls).toEqual([]);
        source.unregisterFunctionTool('lookup');
        await expect(captured.invoke({})).resolves.toBe(value);
        expect(action).toHaveBeenCalledTimes(4);
    });

    test.each([null, false, true, 1, 'unused', {}])('native owner defaults non-function optional callbacks through durable execution: %p', async callback => {
        const action = jest.fn(args => `Found ${args.id}`);
        source.registerFunctionTool(tool({ action, formatMessage: callback, shouldRegister: callback }));
        const [captured] = source.ToolManager.tools;
        await expect(captured.shouldRegister()).resolves.toBe(true);
        await expect(captured.formatMessage({})).resolves.toBe('Invoking tool: Lookup');
        const data = {};
        await source.ToolManager.registerFunctionToolsOpenAI(data);
        expect(data.tools.map(tool => tool.function.name)).toEqual(['lookup']);
        expect(action).not.toHaveBeenCalled();
        const execution = await startBatch();
        await expect(execution.execute()).resolves.toMatchObject({ batch: { calls: [{ result: 'Found 42', isError: false }] } });
        await running;
        expect(action).toHaveBeenCalledTimes(1);
        sourceOwner.dispose();
        await expect(captured.shouldRegister()).rejects.toThrow();
    });
    test('definition invocation nested inside an approved action strips its generation write lease', async () => {
        const leases = [], raw = { value: 7 };
        source.registerFunctionTool(tool({ name: 'local', action: () => { manager.assertInvocation(); leases.push(manager.generationOwner()); return raw; } }));
        const [captured] = source.ToolManager.tools;
        source.registerFunctionTool(tool({ action: async () => { expect(manager.generationOwner()).toBe(record); return await captured.invoke({}); } }));
        const execution = await startBatch();
        await expect(execution.execute()).resolves.toMatchObject({ batch: { calls: [{ result: '{"value":7}', isError: false }] } });
        expect(leases).toEqual([undefined]); await running;
    });
    test('source capability queries read live settings without admitting tools and reject revoked ownership', () => {
        const settings = { chat_completion_source: 'custom', custom_model: 'test', function_calling: true };
        const tools = new NativeHelperFunctionTools(() => ({ mainApi: 'openai', settings, model: 'test' }));
        const context = tools.bind(sourceOwner), action = jest.fn(), shouldRegister = jest.fn();
        context.registerFunctionTool(tool({ action, shouldRegister }));
        expect(context.isToolCallingSupported).toBe(context.ToolManager.isToolCallingSupported);
        expect(context.canPerformToolCalls).toBe(context.ToolManager.canPerformToolCalls);
        expect(context.isToolCallingSupported()).toBe(true);
        expect(context.canPerformToolCalls('normal')).toBe(true);
        expect(context.canPerformToolCalls('impersonate')).toBe(false);
        expect(context.isToolCallingSupported({ ...settings, function_calling: false }, 'test')).toBe(false);
        expect(context.ToolManager.isToolCallingSupported()).toBe(true);
        expect(context.ToolManager.canPerformToolCalls('normal')).toBe(true);
        expect(context.ToolManager.canPerformToolCalls('quiet')).toBe(false);
        const calls = [];
        context.ToolManager.parseToolCalls(calls, { content_block: { type: 'tool_use', id: 'parsed', name: 'lookup', input: {} } });
        expect(calls[0][0].id).toBe('parsed');
        const input = { rows: [{ name: 'saved' }] };
        context.ToolManager.parseToolCalls(calls, { content_block: { type: 'tool_use', input } });
        calls[0][0].input.rows[0].name = 'draft';
        expect(input.rows[0].name).toBe('saved');
        settings.function_calling = false; expect(context.ToolManager.canPerformToolCalls('normal')).toBe(false);
        expect(context.canPerformToolCalls('normal')).toBe(false);
        tools.clear(); settings.function_calling = true;
        const current = tools.bind(sourceOwner);
        expect(current.ToolManager.canPerformToolCalls('normal')).toBe(true);
        sourceOwner.dispose();
        expect(() => current.ToolManager.isToolCallingSupported()).toThrow('ownership');
        expect(() => current.ToolManager.canPerformToolCalls('normal')).toThrow('ownership');
        expect(() => current.isToolCallingSupported()).toThrow('ownership');
        expect(() => current.canPerformToolCalls('normal')).toThrow('ownership');
        expect(() => current.ToolManager.parseToolCalls([], {})).toThrow('ownership');
        expect(action).not.toHaveBeenCalled(); expect(shouldRegister).not.toHaveBeenCalled();
    });

    test('request catalog preparation cannot publish after awaited owner loss or borrow an action lease', async () => {
        const entered = deferred(), finish = deferred(), data = { tools: ['caller'], tool_choice: 'required' };
        source.registerFunctionTool(tool({ shouldRegister: async () => { entered.resolve(); await finish.promise; return true; } }));
        const laterOwner = owner(), later = manager.bind(laterOwner), laterPredicate = jest.fn(() => true);
        later.registerFunctionTool(tool({ name: 'later', shouldRegister: laterPredicate }));
        const pending = source.ToolManager.registerFunctionToolsOpenAI(data);
        await entered.promise; sourceOwner.dispose(); finish.resolve();
        await expect(pending).rejects.toThrow();
        expect(data).toEqual({ tools: ['caller'], tool_choice: 'required' });
        expect(laterPredicate).not.toHaveBeenCalled(); laterOwner.dispose();
        const nextOwner = owner(), current = manager.bind(nextOwner), leases = [];
        current.registerFunctionTool(tool({ name: 'eligible', shouldRegister: () => { manager.assertInvocation(); leases.push(manager.generationOwner()); return true; } }));
        current.registerFunctionTool(tool({ action: async () => {
            const request = {}; await current.ToolManager.registerFunctionToolsOpenAI(request);
            expect(request.tools.map(entry => entry.function.name)).toEqual(['eligible', 'lookup']);
            return 'Prepared';
        } }));
        const execution = await startBatch(); leases.length = 0;
        await expect(execution.execute()).resolves.toMatchObject({ batch: { calls: [{ result: 'Prepared', isError: false }] } });
        expect(leases).toEqual([undefined]); await running; nextOwner.dispose();
    });

    test.each(['openai', 'custom', 'azure_openai', 'openrouter', 'deepseek', 'xai'])('advertises native tool calling for supported Chat Completion source %s', source => {
        const settings = { chat_completion_source: source, function_calling: true, custom_prompt_post_processing: '', [`${source}_model`]: 'test' };
        const tools = new NativeHelperFunctionTools(() => ({ mainApi: 'openai', settings, model: 'test' }));
        expect(tools.bind(owner()).ToolManager.isToolCallingSupported()).toBe(true);
    });

    test.each(['claude', 'makersuite', 'vertexai', 'mistralai', 'groq', 'cohere', 'ai21', 'moonshot'])('advertises native tool calling for supported source capability %s', source => {
        const settings = { chat_completion_source: source, function_calling: true, custom_prompt_post_processing: '', [`${source}_model`]: 'test' };
        const tools = new NativeHelperFunctionTools(() => ({ mainApi: 'openai', settings, model: 'test' }));
        expect(tools.bind(owner()).ToolManager.isToolCallingSupported()).toBe(true);
    });

    test.each(['perplexity', 'unknown-source'])('does not advertise native tool calling for unsupported source format %s', source => {
        const settings = { chat_completion_source: source, function_calling: true, custom_prompt_post_processing: '', [`${source}_model`]: 'test' };
        const tools = new NativeHelperFunctionTools(() => ({ mainApi: 'openai', settings, model: 'test' }));
        expect(tools.bind(owner()).ToolManager.isToolCallingSupported()).toBe(false);
    });

    test.each([
        [{ id: 'model-with-tools', supported_parameters: ['tools'] }, true],
        [{ id: 'model-without-tools', supported_parameters: [] }, false],
    ])('respects OpenRouter model-list tool metadata: %p', (model, supported) => {
        const settings = { chat_completion_source: 'openrouter', openrouter_model: model.id, function_calling: true, custom_prompt_post_processing: '', model_list: [model] };
        const tools = new NativeHelperFunctionTools(() => ({ mainApi: 'openai', settings, model: model.id }));
        expect(tools.bind(owner()).ToolManager.isToolCallingSupported()).toBe(supported);
    });

    test('source ToolManager presentation has no execution authority and remains fenced after an awaited formatter', async () => {
        const action = jest.fn(), shouldRegister = jest.fn(), entered = deferred(), finish = deferred();
        source.ToolManager.registerFunctionTool(tool({ stealth: true, action, shouldRegister, formatMessage: async () => { entered.resolve(); await finish.promise; return 'Formatted'; } }));
        expect(source.ToolManager.RECURSE_LIMIT).toBe(5);
        expect(source.ToolManager.getDisplayName('lookup')).toBe('Lookup');
        expect(source.ToolManager.isStealthTool('lookup')).toBe(true);
        const formatted = source.ToolManager.formatToolCallMessage('lookup', '{}');
        await entered.promise;
        sourceOwner.dispose(); finish.resolve();
        await expect(formatted).rejects.toThrow();
        expect(() => source.ToolManager.getDisplayName('lookup')).toThrow();
        expect(() => source.ToolManager.hasToolCalls({ content: [{ type: 'tool_use' }] })).toThrow();
        expect(() => source.ToolManager.isStealthTool('lookup')).toThrow();
        expect(action).not.toHaveBeenCalled(); expect(shouldRegister).not.toHaveBeenCalled();
    });

    test('native ToolManager RECURSE_LIMIT assignment is validated process-local state and owner-fenced', () => {
        expect(source.ToolManager.RECURSE_LIMIT).toBe(5);
        source.ToolManager.RECURSE_LIMIT = 9;
        expect(source.ToolManager.RECURSE_LIMIT).toBe(9);
        for (const invalid of [0, 51, 2.5, '#5', null, NaN]) expect(() => { source.ToolManager.RECURSE_LIMIT = invalid; }).toThrow('1..50');
        expect(source.ToolManager.RECURSE_LIMIT).toBe(9);
        sourceOwner.dispose();
        expect(() => source.ToolManager.RECURSE_LIMIT).toThrow();
        expect(() => { source.ToolManager.RECURSE_LIMIT = 6; }).toThrow();
    });

    test('standalone source ToolManager formatting cannot borrow an approved callback generation lease', async () => {
        const leases = [];
        source.registerFunctionTool(tool({ name: 'present', formatMessage: () => { manager.assertInvocation(); leases.push(manager.generationOwner()); return 'Presented'; } }));
        source.registerFunctionTool(tool({ action: () => source.ToolManager.formatToolCallMessage('present', '{}') }));
        const execution = await startBatch();
        await expect(execution.execute()).resolves.toMatchObject({ batch: { calls: [{ result: 'Presented', isError: false }] } });
        expect(leases).toEqual([undefined]);
        await running;
    });

    test.each([null, [], [1, { id: '42' }], 0, false, 'text'].map(value => [value]))('source ToolManager accepts JSON %p without borrowing a generation lease', async value => {
        const leases = [], action = jest.fn(args => { leases.push(manager.generationOwner()); return args; });
        const formatMessage = jest.fn(args => { leases.push(manager.generationOwner()); return JSON.stringify(args); });
        source.registerFunctionTool(tool({ action, formatMessage }));
        const json = JSON.stringify(value);
        await expect(source.ToolManager.invokeFunctionTool('lookup', json)).resolves.toBe(typeof value === 'string' ? value : json);
        await expect(source.ToolManager.formatToolCallMessage('lookup', json)).resolves.toBe(json);
        expect(action).toHaveBeenCalledWith(value); expect(formatMessage).toHaveBeenCalledWith(value);
        expect(leases).toEqual([undefined, undefined]);
        await expect(manager.invoke(sourceOwner, 'lookup', json)).rejects.toThrow();
        expect(action).toHaveBeenCalledTimes(1);
    });

    test('standalone ToolManager batches preserve omitted arguments without requiring a display', async () => {
        const action = jest.fn(args => args), formatMessage = jest.fn(args => args);
        source.registerFunctionTool(tool({ action, formatMessage }));
        await expect(source.ToolManager.invokeFunctionTool('lookup', undefined)).resolves.toBeUndefined();
        const result = await source.ToolManager.invokeFunctionTools([[{ id: 'omitted', function: { name: 'lookup' } }]]);
        expect(result.invocations).toEqual([expect.objectContaining({ id: 'omitted', parameters: undefined, result: undefined, error: false })]);
        expect(result.errors).toEqual([]); expect(action).toHaveBeenCalledTimes(2); expect(action).toHaveBeenNthCalledWith(1, undefined); expect(action).toHaveBeenNthCalledWith(2, undefined);
        expect(formatMessage).toHaveBeenCalledTimes(1); expect(formatMessage).toHaveBeenCalledWith(undefined);
        await expect(manager.invoke(sourceOwner, 'lookup', undefined)).rejects.toThrow();
        expect(action).toHaveBeenCalledTimes(2);
    });

    test('source direct invocation does not claim a provider batch or borrow its generation lease', async () => {
        const leases = [], nestedAction = jest.fn(() => { leases.push(manager.generationOwner()); return { found: true }; });
        source.registerFunctionTool(tool({ name: 'nested', action: nestedAction }));
        source.registerFunctionTool(tool({ action: () => source.ToolManager.invokeFunctionTool('nested', '{}') }));
        const execution = await startBatch();
        await expect(source.ToolManager.invokeFunctionTool('nested', '{}')).resolves.toBe('{"found":true}');
        expect(journal().toolBatches[0]).toMatchObject({ status: 'awaiting_approval', calls: [{ id: 'call-1', name: 'lookup' }] });
        expect(journal().toolBatches[0].executionId).toBeUndefined();
        await expect(execution.execute()).resolves.toMatchObject({ batch: { calls: [{ result: '{"found":true}', isError: false }] } });
        expect(leases).toEqual([undefined, undefined]); expect(nestedAction).toHaveBeenCalledTimes(2);
        await running;
    });

    test('source direct invocation rejects owner loss after awaited actions rather than returning a success or error value', async () => {
        const entered = deferred(), finish = deferred(), action = jest.fn(async () => { entered.resolve(); await finish.promise; return 'late'; });
        source.registerFunctionTool(tool({ action }));
        const pending = source.ToolManager.invokeFunctionTool('lookup', '{}');
        await entered.promise; sourceOwner.dispose(); finish.resolve();
        await expect(pending).rejects.toThrow();
        await expect(source.ToolManager.invokeFunctionTool('lookup', '{}')).rejects.toThrow();
        expect(action).toHaveBeenCalledTimes(1);
    });

    test.each(['invokeFunctionTool', 'invokeFunctionTools'])('source %s rejects inherited cancellation after awaiting an action', async method => {
        const entered = deferred(), finish = deferred(), controller = new AbortController();
        const nestedAction = jest.fn(async () => { entered.resolve(); await finish.promise; return 'late'; });
        let rejected = false;
        source.registerFunctionTool(tool({ name: 'nested', action: nestedAction, formatMessage: () => '' }));
        source.registerFunctionTool(tool({ action: async () => {
            try { await (method === 'invokeFunctionTool' ? source.ToolManager.invokeFunctionTool('nested', '{}') : source.ToolManager.invokeFunctionTools([[{ function: { name: 'nested', arguments: '{}' } }]])); }
            catch { rejected = true; }
            return 'outer';
        } }));
        const pending = manager.invoke(sourceOwner, 'lookup', '{}', controller.signal);
        await entered.promise; controller.abort(); finish.resolve();
        await pending;
        expect(rejected).toBe(true); expect(nestedAction).toHaveBeenCalledTimes(1);
    });
    test('standalone source batches do not claim provider execution or borrow a generation lease', async () => {
        const leases = [], nested = jest.fn(() => { leases.push(manager.generationOwner()); return 'Nested'; });
        const data = { choices: [{ index: 0, message: { tool_calls: [{ id: 'direct', signature: 'original', function: { name: 'nested', arguments: '{}' } }],
            reasoning_details: [{ id: 'direct', type: 'reasoning.text', data: 'first' }, { id: 'direct', type: 'reasoning.encrypted', data: 'later' }] } }] };
        source.registerFunctionTool(tool({ name: 'nested', action: nested, formatMessage: () => '' }));
        source.registerFunctionTool(tool({ action: async () => (await source.ToolManager.invokeFunctionTools(data)).invocations[0].result }));
        const execution = await startBatch();
        const result = await source.ToolManager.invokeFunctionTools(data, { reasoningText: 'Reason' });
        expect(result.invocations).toEqual([{ id: 'direct', name: 'nested', displayName: 'Lookup', parameters: '{}', result: 'Nested', error: false, signature: 'original', reasoning: 'Reason' }]);
        expect(journal().toolBatches[0]).toMatchObject({ status: 'awaiting_approval' });
        expect(journal().toolBatches[0].executionId).toBeUndefined();
        await expect(execution.execute()).resolves.toMatchObject({ batch: { calls: [{ result: 'Nested', isError: false }] } });
        expect(leases).toEqual([undefined, undefined]); expect(nested).toHaveBeenCalledTimes(2); await running;
    });

    test.each([undefined, null])('source formatter returning %p executes a standalone batch without a display or generation lease', async value => {
        const action = jest.fn(() => { expect(manager.generationOwner()).toBeUndefined(); return 'Found'; });
        source.registerFunctionTool(tool({ action, formatMessage: async () => value }));
        await expect(source.ToolManager.formatToolCallMessage('lookup', '{}')).resolves.toBe(value);
        const batch = await source.ToolManager.invokeFunctionTools([[{ id: 'quiet-progress', function: { name: 'lookup', arguments: '{}' } }]]);
        expect(batch.invocations).toEqual([expect.objectContaining({ id: 'quiet-progress', result: 'Found', error: false })]);
        expect(batch.errors).toEqual([]); expect(action).toHaveBeenCalledTimes(1);
    });

    test('nonempty direct batch progress cannot silently invoke tools without an authenticated display host', async () => {
        const action = jest.fn(() => 'Unexpected');
        source.registerFunctionTool(tool({ action }));
        await expect(source.ToolManager.invokeFunctionTools([[{ function: { name: 'lookup', arguments: '{}' } }]])).rejects.toThrow('connected display');
        expect(action).not.toHaveBeenCalled();
    });

    test.each(['formatter', 'action'])('standalone source batch owner loss during %s stops remaining callbacks', async phase => {
        const entered = deferred(), finish = deferred(), next = jest.fn(() => 'Unexpected');
        const wait = async () => { entered.resolve(); await finish.promise; return 'Late'; };
        source.registerFunctionTool(tool({ formatMessage: () => '', ...(phase === 'formatter' ? { formatMessage: wait, action: next } : { action: wait }) }));
        source.registerFunctionTool(tool({ name: 'next', action: next }));
        const pending = source.ToolManager.invokeFunctionTools([[{ id: 'first', function: { name: 'lookup', arguments: '{}' } }, { id: 'next', function: { name: 'next', arguments: '{}' } }]]);
        await entered.promise; sourceOwner.dispose(); finish.resolve();
        await expect(pending).rejects.toThrow(); expect(next).not.toHaveBeenCalled();
    });
    test('admission only waits; explicit execution persists claims before callbacks and protects the source result', async () => {
        const order = [];
        const action = jest.fn(args => {
            order.push('action');
            expect(journal().toolBatches[0]).toMatchObject({ status: 'executing', executionId: 'execution-1', calls: [{ attemptId: 'attempt-1', status: 'executing' }] });
            return { id: args.id, value: 'secret' };
        });
        const formatMessage = jest.fn(args => { order.push('format'); return `Lookup ${args.id}`; });
        source.registerFunctionTool(tool({ action, formatMessage }));
        const execution = await startBatch();
        expect(execution.batch.status).toBe('awaiting_approval');
        expect(journal().toolBatches[0].executionId).toBeUndefined();
        expect(action).not.toHaveBeenCalled(); expect(formatMessage).not.toHaveBeenCalled();
        const receipt = await execution.execute();
        expect(receipt).toMatchObject({ executed: true, dispatchAuthorized: false, idempotent: false, batch: { status: 'completed', calls: [{ result: '{"id":"42","value":"[redacted]"}', isError: false, displayMessage: 'Lookup 42' }] } });
        expect(order).toEqual(['format', 'action']);
        expect(action).toHaveBeenCalledWith({ id: '42' });
        expect((await running).invocations[0]).toMatchObject({ name: 'lookup', parameters: '{"id":"42"}', result: '{"id":"42","value":"[redacted]"}', error: false, displayMessage: 'Lookup 42' });
        expect(journal().toolBatches[0].calls[0].status).toBe('completed');
        await expect(execution.execute()).resolves.toMatchObject({ executed: false, dispatchAuthorized: false, idempotent: true });
        expect(action).toHaveBeenCalledTimes(1); expect(formatMessage).toHaveBeenCalledTimes(1);
    });

    test('concurrent duplicate pending requests are observation-only, without holding a lock across the action', async () => {
        const entered = deferred(), finish = deferred();
        const action = jest.fn(async () => { entered.resolve(); await finish.promise; return 'Done'; });
        source.registerFunctionTool(tool({ action }));
        const execution = await startBatch();
        const first = execution.execute();
        await entered.promise;
        await expect(execution.execute()).resolves.toMatchObject({ executed: false, dispatchAuthorized: false, idempotent: true, batch: { status: 'executing' } });
        await expect(execution.execute({ ...execution.input, attemptId: 'attempt-2' })).rejects.toThrow('durable attempt');
        expect(action).toHaveBeenCalledTimes(1);
        finish.resolve();
        await expect(first).resolves.toMatchObject({ executed: true, batch: { status: 'completed' } });
        await running;
        endGeneration(record);
        await expect(execution.execute()).resolves.toMatchObject({ executed: false, idempotent: true });
        expect(action).toHaveBeenCalledTimes(1);
    });

    test('generation authority belongs only to approved callbacks and awaited nested direct invocations', async () => {
        const observed = [];
        const observe = label => {
            manager.assertInvocation();
            observed.push([label, manager.generationOwner()]);
        };
        source.registerFunctionTool(tool({ name: 'nested', action: async () => {
            await Promise.resolve();
            observe('nested');
            return 'Nested';
        } }));
        source.registerFunctionTool(tool({
            shouldRegister() { observe('predicate'); return true; },
            formatMessage() { observe('format'); return 'Lookup'; },
            action: async () => {
                observe('action');
                const result = await manager.invoke(sourceOwner, 'nested', {});
                observe('resumed');
                return result;
            },
        }));
        expect(manager.generationOwner()).toBeUndefined();
        await expect(manager.invoke(sourceOwner, 'lookup', {})).resolves.toBe('Nested');
        expect(observed).toEqual([['action', undefined], ['nested', undefined], ['resumed', undefined]]);
        observed.length = 0;
        const execution = await startBatch();
        expect(observed).toEqual([['predicate', undefined]]);
        await expect(execution.execute()).resolves.toMatchObject({ batch: { calls: [{ result: 'Nested', isError: false }] } });
        expect(observed).toEqual([['predicate', undefined], ['format', record], ['action', record], ['nested', record], ['resumed', record]]);
        expect(manager.generationOwner()).toBeUndefined();
    });

    test('nested catalog predicates cannot borrow an approved action generation lease', async () => {
        const owners = [];
        source.registerFunctionTool(tool({
            shouldRegister() { owners.push(manager.generationOwner()); return true; },
            action: async () => {
                expect(manager.generationOwner()).toBe(record);
                const nested = await manager.snapshot(sourceOwner);
                nested.dispose();
                expect(manager.generationOwner()).toBe(record);
                return 'Nested catalog observed';
            },
        }));
        const execution = await startBatch();
        await expect(execution.execute()).resolves.toMatchObject({ batch: { calls: [{ result: 'Nested catalog observed', isError: false }] } });
        expect(owners).toEqual([undefined, undefined]);
    });

    test('a returned formatter cannot retain write authority while its action is still running', async () => {
        const entered = deferred(), release = deferred(), finish = deferred();
        let detached;
        const writes = [];
        source.registerFunctionTool(tool({
            formatMessage() {
                detached = release.promise.then(() => { manager.assertInvocation(); writes.push(manager.generationOwner()); });
                detached.catch(() => {});
                return 'Lookup';
            },
            action: async () => { entered.resolve(); await finish.promise; return 'Found'; },
        }));
        const execution = await startBatch(), pending = execution.execute();
        await entered.promise;
        release.resolve();
        await expect(detached).rejects.toThrow();
        expect(writes).toEqual([]);
        finish.resolve();
        await expect(pending).resolves.toMatchObject({ batch: { calls: [{ result: 'Found', isError: false }] } });
    });

    test.each(['returned parent', 'cancelled generation', 'replaced catalog'])('%s revokes detached nested invocation authority while the worker remains active', async change => {
        const entered = deferred(), release = deferred(), holdParent = deferred();
        let child;
        const writes = [];
        source.registerFunctionTool(tool({ name: 'nested', action: async () => {
            entered.resolve();
            await release.promise;
            manager.assertInvocation();
            writes.push(manager.generationOwner());
            return 'Unauthorized';
        } }));
        source.registerFunctionTool(tool({ action: async () => {
            child = manager.invoke(sourceOwner, 'nested', {});
            child.catch(() => {});
            await entered.promise;
            if (change !== 'returned parent') await holdParent.promise;
            return 'Parent';
        } }));
        const execution = await startBatch();
        const pending = execution.execute();
        const settled = pending.catch(error => error);
        await entered.promise;
        if (change === 'returned parent') await pending;
        if (change === 'cancelled generation') cancel(record);
        if (change === 'replaced catalog') source.registerFunctionTool(tool({ action: () => 'Replacement' }));
        expect(record.workerActive).toBe(true);
        release.resolve();
        await expect(child).rejects.toThrow();
        expect(writes).toEqual([]);
        holdParent.resolve();
        const outcome = await settled;
        if (change !== 'returned parent') expect(outcome).toBeInstanceOf(Error);
    });

    test.each(['same-schema replacement', 'different schema', 'unregister', 'owner disable', 'owner dispose', 'clear', 'snapshot dispose', 'generation owner', 'generation cancel', 'generation end'])('%s revokes execution before any durable claim', async change => {
        const action = jest.fn(() => 'Original'), replacement = jest.fn(() => 'Replacement');
        source.registerFunctionTool(tool({ action }));
        const execution = await startBatch();
        if (change === 'same-schema replacement') source.registerFunctionTool(tool({ action: replacement }));
        if (change === 'different schema') source.registerFunctionTool(tool({ action: replacement, parameters: { type: 'object', properties: { changed: { type: 'boolean' } } } }));
        if (change === 'unregister') source.unregisterFunctionTool('lookup');
        if (change === 'owner disable') sourceOwner.disable();
        if (change === 'owner dispose') sourceOwner.dispose();
        if (change === 'clear') manager.clear();
        if (change === 'snapshot dispose') admitted.dispose();
        if (change === 'generation owner') generationOwner.disable();
        if (change === 'generation cancel') cancel(record);
        if (change === 'generation end') endGeneration(record);
        await expect(execution.execute()).rejects.toThrow();
        expect(journal().toolBatches[0]).toMatchObject({ status: 'awaiting_approval' });
        expect(journal().toolBatches[0].executionId).toBeUndefined();
        expect(journal().toolBatches[0].calls[0].attemptId).toBeUndefined();
        expect(action).not.toHaveBeenCalled(); expect(replacement).not.toHaveBeenCalled();
    });

    test('rejects mismatched catalog/revision and injected arguments before execution', async () => {
        const action = jest.fn(() => 'Found');
        source.registerFunctionTool(tool({ action }));
        const execution = await startBatch();
        for (const input of [
            { ...execution.input, arguments: { id: 'injected' } },
            { ...execution.input, result: 'injected' },
            { ...execution.input, catalogRevision: '0'.repeat(64) },
            { ...execution.input, expectedRevision: 'stale' },
            { ...execution.input, attemptId: undefined },
        ]) await expect(execution.execute(input)).rejects.toThrow();
        expect(journal().toolBatches[0].executionId).toBeUndefined();
        expect(action).not.toHaveBeenCalled();
    });

    test.each([false, true].flatMap(stealth => ['action owner disposal', 'action owner disable', 'action clear', 'action replacement', 'action cancel', 'format owner disposal', 'format owner disable', 'format clear', 'format cancel', 'format cancel throws', 'format owner disposal throws'].map(change => [change, stealth])))('%s during an awaited callback cannot publish a receipt (stealth=%s)', async (change, stealth) => {
        const entered = deferred(), finish = deferred();
        const callback = async () => { entered.resolve(); await finish.promise; if (change.endsWith('throws')) throw Error('Formatter failed after revocation'); return 'Too late'; };
        const action = jest.fn(change.startsWith('action') ? callback : () => 'Found');
        const formatMessage = jest.fn(change.startsWith('format') ? callback : () => 'Lookup');
        source.registerFunctionTool(tool({ action, formatMessage, stealth }));
        const execution = await startBatch();
        const pending = execution.execute();
        await entered.promise;
        if (change.includes('owner disposal')) sourceOwner.dispose();
        if (change.includes('clear')) manager.clear();
        if (change.includes('owner disable')) sourceOwner.disable();
        if (change.includes('replacement')) source.registerFunctionTool(tool({ action: () => 'Replacement' }));
        if (change.includes('cancel')) cancel(record);
        finish.resolve();
        await expect(pending).rejects.toThrow();
        expect(journal().toolBatches[0].calls[0]).toMatchObject({ attemptId: 'attempt-1', status: 'executing' });
        expect(journal().toolBatches[0].calls[0].result).toBeUndefined();
        if (change.startsWith('format')) expect(action).not.toHaveBeenCalled();
        else expect(action).toHaveBeenCalledTimes(1);
        if (change.includes('cancel')) await expect(execution.execute()).resolves.toMatchObject({ executed: false, dispatchAuthorized: false, idempotent: true });
        else await expect(execution.execute()).rejects.toThrow();
        expect(action).toHaveBeenCalledTimes(change.startsWith('format') ? 0 : 1);
        expect(journal().toolBatches[0].calls[0].result).toBeUndefined();
    });

    test('owner disable during awaited snapshot eligibility cannot admit an executor', async () => {
        const entered = deferred(), finish = deferred();
        const action = jest.fn(() => 'Found');
        source.registerFunctionTool(tool({ action, shouldRegister: async () => {
            entered.resolve(); await finish.promise;
            return true;
        } }));
        const pending = manager.snapshot(generationOwner);
        await entered.promise;
        sourceOwner.disable(); finish.resolve();
        await expect(pending).rejects.toThrow('owner stopped');
        await expect(manager.execute(record.requestId, 'unbound', {})).rejects.toThrow();
        expect(action).not.toHaveBeenCalled();
    });

    test.each(['generation owner', 'clear', 'catalog replacement'])('%s during eligibility stops callbacks from other live sources', async change => {
        const entered = deferred(), finish = deferred(), laterOwner = owner(), laterPredicate = jest.fn(() => true);
        source.registerFunctionTool(tool({ shouldRegister: async () => { entered.resolve(); await finish.promise; return true; } }));
        manager.bind(laterOwner).registerFunctionTool(tool({ name: 'later', shouldRegister: laterPredicate }));
        const pending = manager.snapshot(generationOwner);
        await entered.promise;
        if (change === 'generation owner') generationOwner.disable();
        else if (change === 'clear') manager.clear();
        else source.registerFunctionTool(tool({ action: () => 'Replacement' }));
        finish.resolve();
        await expect(pending).rejects.toThrow();
        expect(laterPredicate).not.toHaveBeenCalled();
        await expect(manager.execute(record.requestId, 'unbound', {})).rejects.toThrow();
        laterOwner.dispose();
    });

    test('eligibility runs once per immutable admission, not again on execute or observation', async () => {
        let enabled = true;
        const shouldRegister = jest.fn(async () => enabled);
        const action = jest.fn(() => 'Found');
        source.registerFunctionTool(tool({ action, shouldRegister }));
        const execution = await startBatch();
        enabled = false;
        await expect(execution.execute()).resolves.toMatchObject({ executed: true });
        await expect(execution.execute()).resolves.toMatchObject({ executed: false, idempotent: true });
        expect(shouldRegister).toHaveBeenCalledTimes(1);
        expect(action).toHaveBeenCalledTimes(1);
        await expect(manager.snapshot(generationOwner)).resolves.toBeUndefined();
    });

    test.each(['action throws', 'action invalid', 'action function', 'action symbol', 'action toJSON', 'action oversized'])('%s creates an explicit bounded error receipt and is never retried', async failure => {
        const action = jest.fn(() => {
            if (failure === 'action throws') throw Error('Source failure 🦜'.repeat(500));
            if (failure === 'action invalid') return undefined;
            if (failure === 'action function') return () => 'not invoked';
            if (failure === 'action symbol') return Symbol('result');
            if (failure === 'action toJSON') return { toJSON() {} };
            if (failure === 'action oversized') return 'x'.repeat(1_000_001);
            return 'Found';
        });
        const formatMessage = jest.fn(() => {
            return 'Lookup';
        });
        source.registerFunctionTool(tool({ action, formatMessage }));
        const execution = await startBatch();
        const receipt = await execution.execute();
        const result = receipt.batch.calls[0];
        expect(receipt).toMatchObject({ executed: true, dispatchAuthorized: false });
        expect(result).toMatchObject({ status: 'completed', isError: true });
        if (!['action throws', 'action oversized'].includes(failure)) expect(result.result).toBe('Function tool action must return JSON or text within 1000000 bytes.');
        expect(Buffer.byteLength(result.result)).toBeLessThanOrEqual(4096);
        expect(result.result).not.toMatch(/\n\s+at /);
        expect(result.displayMessage).toBeUndefined();
        expect(action).toHaveBeenCalledTimes(1);
        const count = action.mock.calls.length;
        await expect(execution.execute()).resolves.toMatchObject({ executed: false, idempotent: true });
        expect(action).toHaveBeenCalledTimes(count);
        expect((await running).invocations[0]).toMatchObject({ result: result.result, error: true });
        expect(journal().toolBatches[0].calls[0]).toMatchObject({ result: result.result, isError: true });
    });

    test.each([false, true].flatMap(stealth => ['throws', 'invalid', 'oversized'].map(failure => [failure, stealth])))('formatter %s falls back to source progress and executes the authorized action exactly once (stealth=%s)', async (failure, stealth) => {
        const action = jest.fn(() => 'Found');
        const formatMessage = jest.fn(() => {
            expect(manager.generationOwner()).toBe(record);
            if (failure === 'throws') throw Error('Formatter failed');
            return failure === 'invalid' ? 42 : '🦜'.repeat(1025);
        });
        source.registerFunctionTool(tool({ action, formatMessage, stealth }));
        const execution = await startBatch();
        await expect(execution.execute()).resolves.toMatchObject({ executed: true, batch: { calls: [{ result: 'Found', displayMessage: 'Invoking tool: lookup', isError: false }] } });
        expect((await running).invocations[0]).toMatchObject({ result: 'Found', displayMessage: 'Invoking tool: lookup', error: false });
        expect(journal().toolBatches[0].calls[0]).toMatchObject({ status: 'completed', result: 'Found', isError: false });
        await expect(execution.execute()).resolves.toMatchObject({ executed: false, idempotent: true });
        expect(formatMessage).toHaveBeenCalledTimes(1); expect(action).toHaveBeenCalledTimes(1);
    });

    test.each([false, true])('formatter parameter mutations cannot change the admitted action or journal (throws=%s)', async throws => {
        const parameters = '{"id":"42","nested":{"values":[1,null,false]},"__proto__":{"data":true}}';
        const expected = JSON.parse(parameters);
        const action = jest.fn(args => {
            expect(args).toEqual(expected);
            expect(Object.getPrototypeOf(args)).toBeNull();
            return JSON.stringify(args);
        });
        const formatMessage = jest.fn(args => {
            args.id = 'changed';
            args.nested.values.splice(0, 3, 'changed');
            delete args.__proto__.data;
            args.__proto__.changed = true;
            args.extra = 'not admitted';
            if (throws) throw Error('Formatting failed after mutation');
            return 'Looking for original';
        });
        source.registerFunctionTool(tool({ action, formatMessage }));
        const execution = await startBatch(parameters);
        await expect(execution.execute()).resolves.toMatchObject({ executed: true, batch: { calls: [{ result: parameters, isError: false }] } });
        expect((await running).invocations[0]).toMatchObject({ parameters, result: parameters, error: false });
        expect(journal().toolBatches[0].calls[0]).toMatchObject({ arguments: parameters, result: parameters, isError: false });
        await expect(execution.execute()).resolves.toMatchObject({ executed: false, idempotent: true });
        expect(action).toHaveBeenCalledTimes(1); expect(formatMessage).toHaveBeenCalledTimes(1);
    });

    test.each(['{', '[]', 'null', '1', '"text"', ''])('invalid stored JSON object arguments %p produce a receipt without calling source callbacks', async args => {
        const action = jest.fn(() => 'Found'), formatMessage = jest.fn(() => 'Lookup');
        source.registerFunctionTool(tool({ action, formatMessage }));
        const execution = await startBatch(args);
        await expect(execution.execute()).resolves.toMatchObject({ executed: true, batch: { calls: [{ status: 'completed', isError: true }] } });
        expect(action).not.toHaveBeenCalled(); expect(formatMessage).not.toHaveBeenCalled();
    });

    test('stored JSON is cloned with safe data keys and source JSON output is serialized', async () => {
        const action = jest.fn(args => {
            expect(Object.getPrototypeOf(args)).toBeNull();
            expect(args.__proto__).toEqual({ data: true });
            return { nested: args.values, proto: args.__proto__ };
        });
        source.registerFunctionTool(tool({ action }));
        const execution = await startBatch('{"__proto__":{"data":true},"values":[1,null,false]}');
        await expect(execution.execute()).resolves.toMatchObject({ batch: { calls: [{ isError: false, result: '{"nested":[1,null,false],"proto":{"data":true}}', displayMessage: 'Invoking tool: Lookup' }] } });
        expect(action).toHaveBeenCalledTimes(1);
    });

    test('stealth formats before action while preserving the result and suppressing visible invocations', async () => {
        const order = [];
        const formatMessage = jest.fn(() => { order.push('format'); return 'Looking up'; });
        const action = jest.fn(() => { order.push('action'); return 'Found 42'; });
        source.registerFunctionTool(tool({ stealth: true, formatMessage, action }));
        const execution = await startBatch();
        const receipt = await execution.execute();
        expect(receipt.batch.calls[0]).toMatchObject({ result: 'Found 42', isError: false, displayMessage: 'Looking up' });
        expect(order).toEqual(['format', 'action']);
        expect((await running).stealth).toBe(true);
        await expect(execution.execute()).resolves.toMatchObject({ executed: false, idempotent: true });
        expect(formatMessage).toHaveBeenCalledTimes(1); expect(action).toHaveBeenCalledTimes(1);
    });

    test('interrupted journals retain attempts but cannot regain a process-local native executor', async () => {
        const entered = deferred(), finish = deferred();
        const action = jest.fn(async () => { entered.resolve(); await finish.promise; return 'Unknown'; });
        source.registerFunctionTool(tool({ action }));
        const execution = await startBatch();
        const pending = execution.execute();
        await entered.promise;
        const interrupted = fs.readFileSync(path.join(root, 'api-v1-generations', `${record.requestId}.json`));
        manager.clear(); cancel(record); finish.resolve();
        await expect(pending).rejects.toThrow();
        await running.catch(() => {});
        endGeneration(record); clearGenerations();
        fs.writeFileSync(path.join(root, 'api-v1-generations', `${record.requestId}.json`), interrupted);
        const restored = getGeneration(record.requestId, 'owner', { root });
        expect(restored.toolBatches[0].calls[0]).toMatchObject({ attemptId: 'attempt-1', status: 'executing' });
        await expect(execution.execute()).rejects.toThrow('No live native');
        expect(action).toHaveBeenCalledTimes(1);
    });
});

describe('runtime-global source registration and snapshot ownership', () => {
    test('legacy registration retains explicit durable authorization, duplicate observation and owner revocation', async () => {
        const action = jest.fn(args => ({ found: args.id }));
        source.registerFunctionTool('lookup', 'Legacy lookup', { type: 'object' }, action);
        const execution = await startBatch();
        expect(execution.batch.status).toBe('awaiting_approval');
        expect(action).not.toHaveBeenCalled();
        await expect(execution.execute()).resolves.toMatchObject({ executed: true, batch: { calls: [{ result: '{"found":"42"}', displayMessage: 'Invoking tool: lookup' }] } });
        await expect(execution.execute()).resolves.toMatchObject({ executed: false, idempotent: true });
        expect(action).toHaveBeenCalledTimes(1);
        sourceOwner.dispose();
        expect(() => source.registerFunctionTool('lookup', 'Stopped', {}, action)).toThrow();
        await expect(manager.snapshot(generationOwner)).resolves.toBeUndefined();
    });

    test('last writer wins and old source disposal never removes its replacement', async () => {
        source.registerFunctionTool(tool({ action: () => 'Original' }));
        const nextOwner = owner(), next = manager.bind(nextOwner);
        next.registerFunctionTool(tool({ action: () => 'Replacement' }));
        sourceOwner.dispose();
        const execution = await startBatch();
        await expect(execution.execute()).resolves.toMatchObject({ batch: { calls: [{ result: 'Replacement' }] } });
        nextOwner.dispose();
        await expect(manager.snapshot(generationOwner)).resolves.toBeUndefined();
    });

    test('source unregister ignores unknown and invalid names without changing the registered tool', async () => {
        source.registerFunctionTool(tool());
        for (const name of ['missing', 'not a valid name', 'x'.repeat(65), undefined, null, {}]) expect(() => source.unregisterFunctionTool(name)).not.toThrow();
        await expect(manager.snapshot(generationOwner)).resolves.toMatchObject({ tools: [expect.objectContaining({ function: expect.objectContaining({ name: 'lookup' }) })] });
    });

    test('source unregister is runtime-global but a disposed source cannot mutate replacements', async () => {
        const nextOwner = owner(), next = manager.bind(nextOwner);
        next.registerFunctionTool(tool());
        source.unregisterFunctionTool('lookup');
        await expect(manager.snapshot(generationOwner)).resolves.toBeUndefined();
        next.registerFunctionTool(tool());
        sourceOwner.dispose();
        expect(() => source.unregisterFunctionTool('lookup')).toThrow();
        expect(() => source.registerFunctionTool(tool())).toThrow();
        expect((await manager.snapshot(generationOwner)).tools[0].function.name).toBe('lookup');
    });

    test('validates registrations atomically and detaches immutable catalog data', async () => {
        const action = jest.fn(() => 'Original'), value = tool({ action });
        source.registerFunctionTool(value);
        expect(() => source.registerFunctionTool(tool({ action: null }))).toThrow();
        expect(() => source.registerFunctionTool({ ...tool(), get description() { throw Error('Must not read accessor'); } })).toThrow();
        value.action = () => 'Redirect'; value.parameters.type = 'array';
        const execution = await startBatch();
        expect(admitted.tools[0].function.parameters.type).toBe('object');
        expect(Object.isFrozen(admitted.tools[0].function.parameters)).toBe(true);
        await expect(execution.execute()).resolves.toMatchObject({ batch: { calls: [{ result: 'Original' }] } });
        expect(action).toHaveBeenCalledTimes(1);
    });

    test.each([undefined, null, false, 0, NaN, '', 1, 'yes', 'false', {}, [], new Boolean(false)])('async eligibility uses source truthiness without authorizing execution: %p', async enabled => {
        const ready = deferred(), action = jest.fn(), shouldRegister = jest.fn(() => ready.promise);
        source.registerFunctionTool(tool({ shouldRegister, action }));
        const pending = manager.snapshot(generationOwner);
        ready.resolve(enabled);
        const snapshot = await pending;
        if (enabled) {
            expect(snapshot.tools.map(entry => entry.function.name)).toEqual(['lookup']);
            snapshot.dispose();
        } else expect(snapshot).toBeUndefined();
        expect(shouldRegister).toHaveBeenCalledTimes(1); expect(action).not.toHaveBeenCalled();
        expect(record.toolBatches).toBeUndefined();
    });

    test('clear fences old source contexts and outstanding eligibility snapshots', async () => {
        const entered = deferred(), finish = deferred();
        source.registerFunctionTool(tool({ shouldRegister: async () => { entered.resolve(); await finish.promise; return true; } }));
        const pending = manager.snapshot(generationOwner);
        await entered.promise;
        manager.clear(); finish.resolve();
        await expect(pending).rejects.toThrow();
        expect(() => source.registerFunctionTool(tool())).toThrow();
        const nextOwner = owner(); manager.bind(nextOwner).registerFunctionTool(tool());
        sourceOwner.dispose();
        expect((await manager.snapshot(generationOwner)).tools[0].function.name).toBe('lookup');
    });

    test('snapshot disposal removes only its own request binding', async () => {
        const action = jest.fn(() => 'Found');
        source.registerFunctionTool(tool({ action }));
        const older = await manager.snapshot(generationOwner);
        older.onAdmission(record);
        const execution = await startBatch();
        older.dispose();
        await expect(execution.execute()).resolves.toMatchObject({ executed: true });
        expect(action).toHaveBeenCalledTimes(1);
        admitted.dispose();
        await expect(execution.execute()).rejects.toThrow('No live native');
    });
});

describe('native function tool Slash lifecycle', () => {
    let registry, execute, effect;
    beforeEach(() => {
        registry = new SlashCommandRegistry();
        const session = { directories: { root }, settings: {} };
        const host = { session: () => session, selection: () => ({}), assertActive: sourceOwner.assertActive, own: sourceOwner.own, diagnostic: () => {}, emit: async () => {}, applyMacroLike: text => text };
        const variables = createNativeVariableApi({ ...host, script: () => undefined, scope: () => { throw Error('No card or preset scope selected.'); }, persistScript: () => { throw Error('No script selected.'); } });
        registerNativeSlashCommands(registry, host, { ...createNativeResourceApi(host, variables.get), getVariables: variables.get, replaceVariables: variables.replace }, { functionTools: {
            ...source, list: () => manager.list(sourceOwner),
            invoke: (name, parameters, signal) => manager.invoke(sourceOwner, name, parameters, signal), signal: () => manager.signal(),
        } });
        effect = jest.fn(() => 'effect');
        registry.addCommandObject(SlashCommand.fromProps({ name: 'effect', callback: effect }));
        execute = (command, options = {}) => executeNativeSlash(command, { registry, assertActive: sourceOwner.assertActive, handleParserErrors: false, ...options });
    });
    const registration = (action = '/return {{var::arg.id}}', extra = '') => `/tools-register name=lookup description="Find a record" parameters={"type":"object"} ${extra} {: ${action} :}`;

    test('tool aliases share context registrations and direct invocation skips eligibility and formatting', async () => {
        const action = jest.fn(args => ({ id: args.id })), shouldRegister = jest.fn(() => false), formatMessage = jest.fn(() => 'hidden');
        source.registerFunctionTool(tool({ action, shouldRegister, formatMessage }));
        expect(JSON.parse((await execute('/tool-list return=object')).pipe)[0].function.name).toBe('lookup');
        expect((await execute('/tool-invoke parameters={"id":"42"} lookup')).pipe).toBe('{"id":"42"}');
        expect(action).toHaveBeenCalledTimes(1);
        expect(shouldRegister).not.toHaveBeenCalled(); expect(formatMessage).not.toHaveBeenCalled();
        expect(record.toolBatches).toBeUndefined();
        await execute('/tool-unregister lookup');
        await expect(execute('/tools-invoke parameters={} lookup')).rejects.toThrow('No tool');
    });
    test('retained tool closures preserve scope with a new deadline and independent concurrent argument frames', async () => {
        const clock = jest.spyOn(Date, 'now'), started = Date.now();
        try {
            clock.mockReturnValue(started);
            await execute('/let captured prefix | ' + registration('/return {{var::captured}}:{{var::arg.id}}'));
            clock.mockReturnValue(started + 60000);
            const results = await Promise.all(['one', 'two'].map(id => manager.invoke(sourceOwner, 'lookup', { id })));
            expect(results).toEqual(['prefix:one', 'prefix:two']);
        } finally { clock.mockRestore(); }
    });
    test('nested objects, array summaries and literal prototype keys follow source flat dotted variables', async () => {
        await execute(registration('/return {{var::arg.nested.id}}:{{var::arg.items}}:{{var::arg.items.0}}:{{var::arg.__proto__.label}}'));
        expect(await manager.invoke(sourceOwner, 'lookup', '{"nested":{"id":"n"},"items":["x","y"],"__proto__":{"label":"safe"}}')).toBe('n:["x","y"]:x:safe');
    });
    test('Slash eligibility controls snapshots but never list or direct invocation', async () => {
        await execute(registration('/return direct', 'shouldRegister={: /pass false :}'));
        expect(JSON.parse((await execute('/tools-list return=object')).pipe)).toHaveLength(1);
        await expect(manager.snapshot(generationOwner)).resolves.toBeUndefined();
        expect((await execute('/tools-invoke parameters={} lookup')).pipe).toBe('direct');
    });
    test('captured Slash formatting and action run only after a durable individual claim', async () => {
        await execute(registration('/return result:{{var::arg.id}}', 'formatMessage={: /return Lookup {{var::arg.id}} :} shouldRegister={: /pass true :}'));
        const execution = await startBatch();
        expect(journal().toolBatches[0].executionId).toBeUndefined();
        expect((await execution.execute()).batch.calls[0]).toMatchObject({ result: 'result:42', displayMessage: 'Lookup 42', isError: false });
    });
    test.each(['direct cancellation', 'generation cancellation', 'owner disposal'])('%s aborts a suspended tool closure before later commands', async change => {
        const entered = deferred(), finish = deferred();
        registry.addCommandObject(SlashCommand.fromProps({ name: 'wait-tool', callback: () => { entered.resolve(); return finish.promise; } }));
        await execute(registration('/wait-tool | /effect'));
        const controller = new AbortController();
        let pending;
        if (change === 'generation cancellation') {
            const execution = await startBatch();
            pending = execution.execute();
        } else pending = execute('/tools-invoke parameters={} lookup', { signal: controller.signal });
        const settled = pending.then(value => value, error => error);
        await entered.promise;
        if (change === 'direct cancellation') controller.abort('cancelled caller');
        if (change === 'generation cancellation') cancel(record);
        if (change === 'owner disposal') sourceOwner.dispose();
        const outcome = await settled;
        finish.resolve('too late');
        expect(change === 'direct cancellation' ? outcome.isAborted : outcome instanceof Error).toBe(true);
        await new Promise(resolve => setImmediate(resolve));
        expect(effect).not.toHaveBeenCalled();
        if (change === 'generation cancellation') expect(journal().toolBatches[0].calls[0].result).toBeUndefined();
    });
    test('recursive direct tool invocation is bounded without executing later effects', async () => {
        await execute(registration('/tools-invoke parameters={} lookup | /effect'));
        await expect(manager.invoke(sourceOwner, 'lookup', {})).rejects.toThrow('invocation depth exceeded');
        expect(effect).not.toHaveBeenCalled();
    });
    test.each(['/tools-register name=lookup description=Find parameters={} text', '/tools-register name=lookup description=Find parameters=[] {: /effect :}', '/tools-register name=lookup description=Find parameters={} shouldRegister=text {: /effect :}'])('invalid source registration %p cannot replace the current action', async command => {
        source.registerFunctionTool(tool({ action: () => 'original' }));
        await expect(execute(command)).rejects.toThrow();
        expect(await manager.invoke(sourceOwner, 'lookup', {})).toBe('original');
        expect(effect).not.toHaveBeenCalled();
    });
});

describe('native source ToolManager Slash initialization', () => {
    let slash, registry;
    const commandNames = ['tools-list', 'tools-invoke', 'tools-register', 'tools-unregister'];
    beforeEach(() => {
        const session = { directories: { root }, settings: {} };
        const host = { session: () => session, selection: () => ({}), assertActive: sourceOwner.assertActive, own: sourceOwner.own, diagnostic: () => {}, emit: async () => {}, applyMacroLike: text => text };
        const variables = createNativeVariableApi({ ...host, script: () => undefined, scope: () => { throw Error('No card or preset scope selected.'); }, persistScript: () => { throw Error('No script selected.'); } });
        source = manager.bind(sourceOwner, host, () => slash.initToolSlashCommands());
        slash = new NativeHelperSlash('source-tool-init', host, { ...createNativeResourceApi(host, variables.get), getVariables: variables.get, replaceVariables: variables.replace }, text => text, { functionTools: {
            ...source, list: () => manager.list(sourceOwner),
            invoke: (name, parameters, signal) => manager.invoke(sourceOwner, name, parameters, signal), signal: () => manager.signal(),
        } });
        registry = slash.registry;
    });
    afterEach(() => slash.dispose());

    test('synchronously restores all tool commands and aliases without touching unrelated commands or registered tools', async () => {
        const action = jest.fn(() => 'found'), shouldRegister = jest.fn(() => true), formatMessage = jest.fn(() => 'Lookup');
        source.registerFunctionTool(tool({ action, shouldRegister, formatMessage }));
        const otherOwner = owner();
        manager.bind(otherOwner).registerFunctionTool(tool({ name: 'other', action, shouldRegister }));
        const definitions = manager.list(sourceOwner);
        const originals = commandNames.map(name => registry.commands[name]);
        const unrelated = SlashCommand.fromProps({ name: 'unrelated', callback: () => 'untouched' });
        const overriddenBuiltin = SlashCommand.fromProps({ name: 'pass', callback: () => 'override retained' });
        registry.addCommandObject(unrelated);
        registry.addCommandObject(overriddenBuiltin);
        const replacement = jest.fn(() => 'wrong');
        for (let attempt = 0; attempt < 2; attempt++) {
            for (const command of originals) {
                registry.addCommandObject(SlashCommand.fromProps({ name: command.name, callback: replacement }));
                for (const alias of command.aliases) registry.addCommandObject(SlashCommand.fromProps({ name: alias, callback: replacement }));
            }
            expect(source.ToolManager.initToolSlashCommands()).toBeUndefined();
            for (const command of originals) {
                expect(registry.commands[command.name]).toBe(command);
                for (const alias of command.aliases) expect(registry.commands[alias]).toBe(command);
            }
            expect(registry.commands.unrelated).toBe(unrelated);
            expect(registry.commands.pass).toBe(overriddenBuiltin);
            expect(manager.list(sourceOwner)).toEqual(definitions);
        }
        expect(action).not.toHaveBeenCalled();
        expect(shouldRegister).not.toHaveBeenCalled();
        expect(formatMessage).not.toHaveBeenCalled();
        expect(record.toolBatches).toBeUndefined();
        expect(JSON.parse(await slash.trigger('/tool-list return=object')).map(item => item.function.name)).toEqual(['lookup', 'other']);
        await slash.trigger('/tool-register name=restored description=Restored parameters={} {: /return registered :}');
        expect(await slash.trigger('/tool-invoke parameters={} restored')).toBe('registered');
        await slash.trigger('/tool-unregister restored');
        expect(manager.list(sourceOwner)).toEqual(definitions);
        expect(await slash.trigger('/unrelated')).toBe('untouched');
        expect(await slash.trigger('/pass')).toBe('override retained');
        expect(replacement).not.toHaveBeenCalled();
        otherOwner.dispose();
    });

    test('reinitialization does not claim an awaiting provider batch or run its callbacks', async () => {
        const action = jest.fn(() => 'approved'), shouldRegister = jest.fn(() => true);
        source.registerFunctionTool(tool({ action, shouldRegister }));
        const execution = await startBatch();
        shouldRegister.mockClear();
        source.ToolManager.initToolSlashCommands();
        source.ToolManager.initToolSlashCommands();
        expect(action).not.toHaveBeenCalled();
        expect(shouldRegister).not.toHaveBeenCalled();
        expect(journal().toolBatches[0]).toMatchObject({ status: 'awaiting_approval' });
        expect(journal().toolBatches[0].executionId).toBeUndefined();
        await expect(execution.execute()).resolves.toMatchObject({ batch: { calls: [{ result: 'approved', isError: false }] } });
        expect(action).toHaveBeenCalledTimes(1);
    });

    test.each(['source disposal', 'source retirement', 'manager clear', 'Slash disposal'])('captured initializer rejects %s without restoring commands', retirement => {
        const initialize = source.ToolManager.initToolSlashCommands;
        const replacement = SlashCommand.fromProps({ name: 'tools-list', aliases: ['tool-list'], callback: () => 'retired override' });
        registry.addCommandObject(replacement);
        if (retirement === 'source disposal') sourceOwner.dispose();
        if (retirement === 'source retirement') sourceOwner.disable();
        if (retirement === 'manager clear') manager.clear();
        if (retirement === 'Slash disposal') slash.dispose();
        expect(() => initialize()).toThrow();
        expect(registry.commands['tools-list']).toBe(replacement);
        expect(registry.commands['tool-list']).toBe(replacement);
    });

    test('contexts without a Slash installer reject explicitly and retain ownership fences', () => {
        const initialize = manager.bind(sourceOwner).ToolManager.initToolSlashCommands;
        expect(() => initialize()).toThrow('requires a live native script Slash owner');
        sourceOwner.dispose();
        expect(() => initialize()).toThrow('ownership');
    });
});
