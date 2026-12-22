import { describe, expect, jest, test } from '@jest/globals';
import { runInNewContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import { createNativeFunctionToolRegistry } from '../dist/src/headless/tavern-helper-function-tools.js';

const tool = (overrides = {}) => ({
    name: 'lookup',
    displayName: 'Look up a record',
    description: 'Find a record by its ID.',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    action: args => `Found ${args.id}`,
    ...overrides,
});

const definition = value => ({
    type: 'function',
    function: { name: value.name, description: value.description, parameters: value.parameters },
});
const withoutRenderers = tools => tools.map(({ toString, ...tool }) => tool);

describe('native function tool registry', () => {
    test('captured source definitions retain callbacks after replacement and preserve raw results and thrown values', async () => {
        const registry = createNativeFunctionToolRegistry(), result = { raw: true }, failure = Error('Original failure');
        const args = { id: '42' }, action = jest.fn(value => { expect(value).toBe(args); return result; });
        registry.register(tool({ action, description: '<img src=x>', shouldRegister: () => false, formatMessage: () => { throw failure; } }));
        const lifecycle = { assertActive() {}, run: operation => operation() };
        const [captured] = registry.toolDefinitions(lifecycle);
        registry.register(tool({ action: () => 'replacement' })); registry.unregister('lookup');
        await expect(captured.invoke(args)).resolves.toBe(result);
        await expect(captured.formatMessage(args)).rejects.toBe(failure);
        await expect(captured.shouldRegister()).resolves.toBe(false);
        const wire = captured.toFunctionOpenAI(); wire.function.parameters.required.push('external');
        expect(captured.toFunctionOpenAI().function.parameters.required).toEqual(['id']);
        expect(String(wire)).toContain('&lt;img src=x&gt;'); expect(String(wire)).not.toContain('<img');
        expect(action).toHaveBeenCalledTimes(1);
    });
    test('falls back to the registered name when displayName is omitted', async () => {
        const registry = createNativeFunctionToolRegistry();
        registry.register(tool({ displayName: undefined }));
        const lifecycle = { assertActive() {}, run: operation => operation() };
        const [captured] = registry.toolDefinitions(lifecycle);
        await expect(captured.formatMessage({})).resolves.toBe('Invoking tool: lookup');
        expect(captured.displayName).toBeUndefined();
        expect(registry.getDisplayName('lookup')).toBe('lookup');
    });
    test.each([undefined, null, false, true, 0, 1, '', 'unused', {}, []])('uses source defaults for non-function optional callbacks: %p', async callback => {
        const create = runInNewContext(`(${createNativeFunctionToolRegistry.toString()})`, { TextEncoder });
        const registry = create(), action = jest.fn(() => 'found');
        registry.register(tool({ action, formatMessage: callback, shouldRegister: callback }));
        const lifecycle = { assertActive() {}, run: operation => operation() };
        const [captured] = registry.toolDefinitions(lifecycle);
        await expect(captured.formatMessage({})).resolves.toBe('Invoking tool: Look up a record');
        await expect(captured.shouldRegister()).resolves.toBe(true);
        await expect(registry.formatToolCallMessage('lookup', '{}')).resolves.toBe('Invoking tool: Look up a record');
        const request = {};
        await registry.registerFunctionToolsOpenAI(request);
        expect(withoutRenderers(request.tools)).toEqual([definition(tool())]);
        expect(action).not.toHaveBeenCalled();
        await expect(registry.invokeFunctionTool('lookup', '{}')).resolves.toBe('found');
        expect(action).toHaveBeenCalledTimes(1);
    });
    test.each([
        ['normal', {}, true], ['regenerate', {}, true], ['swipe', {}, true],
        ['quiet', {}, false], ['continue', {}, false], ['impersonate', {}, false],
        ['normal', { function_calling: false }, false], ['normal', { n: 2 }, true],
        ...['', 'merge_tools', 'semi_tools', 'strict_tools'].map(custom_prompt_post_processing => ['normal', { custom_prompt_post_processing }, true]),
        ['normal', { custom_prompt_post_processing: 'merge' }, false],
        ...['openai', 'azure_openai'].map(chat_completion_source => ['normal', { chat_completion_source, [`${chat_completion_source}_model`]: 'gpt-6-astra-test' }, false]),
        ...['custom', 'claude', 'makersuite', 'vertexai', 'openrouter', 'deepseek', 'xai', 'mistralai', 'aimlapi', 'groq', 'cohere', 'ai21', 'pollinations', 'moonshot', 'fireworks', 'cometapi', 'chutes', 'electronhub', 'zai', 'siliconflow', 'nanogpt', 'workers_ai', 'minimax'].map(chat_completion_source => ['normal', { chat_completion_source }, true]),
        ['normal', { chat_completion_source: 'perplexity' }, false],
    ])('serialized source capability query %s %j is %s without callbacks', (type, override, expected) => {
        const settings = { chat_completion_source: 'custom', custom_model: 'test', function_calling: true, custom_prompt_post_processing: '', ...override };
        const create = runInNewContext(`(${createNativeFunctionToolRegistry.toString()})`, { TextEncoder });
        const registry = create(5, () => ({ mainApi: 'openai', settings, model: settings[`${settings.chat_completion_source}_model`] ?? 'test' }));
        const action = jest.fn(), shouldRegister = jest.fn(), formatMessage = jest.fn();
        registry.register(tool({ action, shouldRegister, formatMessage }));
        expect(registry.canPerformToolCalls(type)).toBe(expected);
        expect(action).not.toHaveBeenCalled(); expect(shouldRegister).not.toHaveBeenCalled(); expect(formatMessage).not.toHaveBeenCalled();
    });

    test('queries current settings and global OpenRouter model metadata without mutating explicit settings', () => {
        let mainApi = 'openai';
        const settings = { chat_completion_source: 'openrouter', openrouter_model: 'known', function_calling: true,
            model_list: [{ id: 'known', supported_parameters: [] }, { id: 'tools', supported_parameters: ['tools'] }] };
        const registry = createNativeFunctionToolRegistry(5, () => ({ mainApi, settings, model: settings.openrouter_model }));
        expect(registry.isToolCallingSupported()).toBe(false);
        expect(registry.isToolCallingSupported(null, 'tools')).toBe(true);
        const explicit = { chat_completion_source: 'openrouter', openrouter_model: 'tools', function_calling: true };
        const before = JSON.stringify(explicit);
        expect(registry.canPerformToolCalls('normal', explicit)).toBe(true);
        expect(registry.canPerformToolCalls('normal', explicit, 'known')).toBe(false);
        expect(JSON.stringify(explicit)).toBe(before);
        settings.function_calling = false; expect(registry.isToolCallingSupported()).toBe(false);
        mainApi = 'textgenerationwebui'; expect(registry.isToolCallingSupported(explicit)).toBe(false);
        expect(() => createNativeFunctionToolRegistry().isToolCallingSupported()).toThrow('not bound');
    });

    test.each([
        ['pollinations', { tools: true }, { tools: false }],
        ['fireworks', { supports_tools: true }, { supports_tools: false }],
        ['openrouter', { supported_parameters: ['tools'] }, { supported_parameters: [] }],
        ['mistralai', { capabilities: { function_calling: true } }, { capabilities: { function_calling: false } }],
        ['aimlapi', { features: ['openai/chat-completion.function'] }, { features: [] }],
        ['chutes', { supported_features: ['tools'] }, { supported_features: [] }],
        ['electronhub', { metadata: { function_call: true } }, { metadata: { function_call: false } }],
        ['workers_ai', { properties: [{ property_id: 'function_calling', value: 'true' }] }, { properties: [{ property_id: 'function_calling', value: 'false' }] }],
    ])('source %s queries the active model catalog even with explicit settings, without invoking tools', (source, enabled, disabled) => {
        const settings = { chat_completion_source: 'custom', function_calling: true, model_list: [{ id: 'yes', ...enabled }, { id: 'no', ...disabled }, { id: 'missing' }] };
        const create = runInNewContext(`(${createNativeFunctionToolRegistry.toString()})`, { TextEncoder });
        const registry = create(5, () => ({ mainApi: 'openai', settings, model: 'unused' }));
        const action = jest.fn(), shouldRegister = jest.fn(), formatMessage = jest.fn();
        registry.register(tool({ action, shouldRegister, formatMessage }));
        const explicit = { chat_completion_source: source, function_calling: true, [`${source}_model`]: 'yes', model_list: [{ id: 'no', ...enabled }] };
        const before = JSON.stringify({ settings, explicit });
        expect(registry.isToolCallingSupported(explicit)).toBe(true);
        expect(registry.isToolCallingSupported(explicit, 'no')).toBe(false);
        expect(registry.isToolCallingSupported(explicit, 'missing')).toBe(false);
        expect(registry.isToolCallingSupported(explicit, 'unknown')).toBe(true);
        expect(registry.canPerformToolCalls('quiet', explicit)).toBe(false);
        expect(JSON.stringify({ settings, explicit })).toBe(before);
        expect(action).not.toHaveBeenCalled(); expect(shouldRegister).not.toHaveBeenCalled(); expect(formatMessage).not.toHaveBeenCalled();
    });

    test.each(['mistralai', 'pollinations', 'workers_ai'])('active %s model queries use its source model field instead of an unrelated provider fallback', source => {
        const settings = { chat_completion_source: source, [`${source}_model`]: 'known', function_calling: true, model_list: [{ id: 'known' }] };
        const registry = createNativeFunctionToolRegistry(5, () => ({ mainApi: 'openai', settings, model: 'unrelated-openai-model' }));
        expect(registry.isToolCallingSupported()).toBe(false);
        expect(registry.isToolCallingSupported(null, 'unknown')).toBe(true);
    });

    test('OpenRouter website selection is not a named model catalog entry', () => {
        const settings = { chat_completion_source: 'openrouter', openrouter_model: 'OR_Website', function_calling: true, model_list: [{ id: 'OR_Website', supported_parameters: [] }] };
        const registry = createNativeFunctionToolRegistry(5, () => ({ mainApi: 'openai', settings, model: 'OR_Website' }));
        expect(registry.isToolCallingSupported()).toBe(true);
        expect(registry.isToolCallingSupported({ ...settings })).toBe(true);
    });

    test('serialized stream projection merges indexed OpenAI deltas and signatures without running callbacks', () => {
        const create = runInNewContext(`(${createNativeFunctionToolRegistry.toString()})`, { TextEncoder });
        const settings = { chat_completion_source: 'custom', function_calling: true };
        const registry = create(5, () => ({ mainApi: 'openai', settings, model: 'test' }));
        const action = jest.fn(), shouldRegister = jest.fn(), formatMessage = jest.fn();
        registry.register(tool({ action, shouldRegister, formatMessage }));
        const calls = [], signatures = { 'call-1': 'signed' };
        const first = { choices: [{ index: 1, delta: { tool_calls: [{ index: 2, id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"id":' } }] } }] };
        const original = JSON.stringify(first);
        expect(registry.parseToolCalls(calls, first, signatures)).toBeUndefined();
        registry.parseToolCalls(calls, { choices: [{ index: 1, delta: { tool_calls: [{ index: 2, id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '"42"}' } }] } }] }, signatures);
        expect(calls[1][2]).toEqual({ index: 2, id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"id":"42"}' }, signature: 'signed' });
        expect(calls[0]).toBeUndefined(); expect(calls[1][0]).toBeUndefined();
        registry.parseToolCalls(calls, { choices: [{ delta: { tool_calls: [] } }, { index: 0, delta: { tool_calls: [{ id: 'fallback', function: { name: 'lookup', arguments: '{}' } }] } }] });
        expect(calls[0][0].id).toBe('fallback');
        expect(JSON.stringify(first)).toBe(original); expect(signatures).toEqual({ 'call-1': 'signed' });
        settings.function_calling = false;
        registry.parseToolCalls(calls, { choices: [{ index: 0, delta: { tool_calls: [{ id: 'ignored' }] } }] });
        expect(calls[0][0].id).toBe('fallback');
        expect(action).not.toHaveBeenCalled(); expect(shouldRegister).not.toHaveBeenCalled(); expect(formatMessage).not.toHaveBeenCalled();
    });

    test('projects Claude partial JSON only on block stop, retaining malformed fragments and existing fields', () => {
        const registry = createNativeFunctionToolRegistry(5, () => ({ mainApi: 'openai', settings: { function_calling: true, chat_completion_source: 'claude' }, model: 'test' }));
        const calls = [];
        registry.parseToolCalls(calls, { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'claude-1', name: 'lookup', input: {} } });
        registry.parseToolCalls(calls, { index: 2, delta: { type: 'input_json_delta', partial_json: '{"id":' } });
        expect(calls[0][2].input).toEqual({});
        registry.parseToolCalls(calls, { type: 'content_block_stop', index: 2 });
        expect(calls[0][2].__input_json_delta).toBe('{"id":');
        registry.parseToolCalls(calls, { index: 2, delta: { type: 'input_json_delta', partial_json: '"42"}' } });
        registry.parseToolCalls(calls, { type: 'content_block_stop', index: 2 });
        expect(calls[0][2]).toEqual({ type: 'tool_use', id: 'claude-1', name: 'lookup', input: { id: '42' } });
        registry.parseToolCalls(calls, { content_block: { type: 'text', text: 'ignored' } });
        expect(calls[0][0]).toBeUndefined();
    });

    test('projects Cohere message deltas and appends Google parts with thought signatures without aliasing JSON objects', () => {
        const registry = createNativeFunctionToolRegistry(5, () => ({ mainApi: 'openai', settings: { function_calling: true, chat_completion_source: 'custom' }, model: 'test' }));
        const calls = [], args = { id: '42' };
        registry.parseToolCalls(calls, { type: 'tool-call-start', index: 1, delta: { message: { tool_calls: { id: 'cohere-1', function: { name: 'lookup', arguments: '{' } } } } });
        registry.parseToolCalls(calls, { type: 'tool-call-delta', index: 1, delta: { message: { tool_calls: { id: null, function: { name: 'lookup', arguments: '}' } } } } });
        expect(calls[0][1].tool_calls).toEqual({ id: 'cohere-1', function: { name: 'lookup', arguments: '{}' } });
        const google = { candidates: [{ content: { parts: [{ text: 'ignored' }, { thoughtSignature: 'thought', functionCall: { name: 'lookup', args } }] } }] };
        registry.parseToolCalls(calls, google); registry.parseToolCalls(calls, google);
        expect(calls[0].slice(2)).toEqual([{ thoughtSignature: 'thought', name: 'lookup', args: { id: '42' } }, { thoughtSignature: 'thought', name: 'lookup', args: { id: '42' } }]);
        calls[0][2].args.id = 'changed'; expect(args.id).toBe('42'); expect(calls[0][3].args.id).toBe('42');
    });

    test('reused stream chunks detach nested array arguments and replace earlier arrays without invoking actions', () => {
        const create = runInNewContext(`(${createNativeFunctionToolRegistry.toString()})`, { TextEncoder });
        const registry = create(5, () => ({ mainApi: 'openai', settings: { function_calling: true, chat_completion_source: 'custom' }, model: 'test' }));
        const action = jest.fn();
        registry.register(tool({ action }));
        const rows = [[{ label: 'original' }]];
        const chunk = { choices: [{ index: 0, delta: { tool_calls: [{ id: 'a', function: { name: 'lookup', arguments: { rows } } }] } }] };
        const first = [], second = [], signatures = { a: { parts: ['signed'] } };
        registry.parseToolCalls(first, chunk, signatures);
        registry.parseToolCalls(second, chunk, signatures);
        first[0][0].function.arguments.rows[0][0].label = 'edited';
        first[0][0].signature.parts.pop();
        expect(second[0][0].function.arguments.rows[0][0].label).toBe('original');
        expect(second[0][0].signature.parts).toEqual(['signed']);
        expect(signatures.a.parts).toEqual(['signed']);
        expect(rows[0][0].label).toBe('original');
        registry.parseToolCalls(first, { choices: [{ index: 0, delta: { tool_calls: [{ function: { arguments: { rows: [] } } }] } }] });
        expect(first[0][0].function.arguments.rows).toEqual([]);
        expect(registry.hasToolCalls(first)).toBe(true);
        expect(action).not.toHaveBeenCalled();
        let nested = []; for (let i = 0; i < 66; i++) nested = [nested];
        expect(() => registry.parseToolCalls([], { content_block: { type: 'tool_use', input: { nested } } })).toThrow('nesting');
    });

    test('stream projection rejects invalid indices and nesting, and ignores prototype mutation keys', () => {
        const registry = createNativeFunctionToolRegistry(5, () => ({ mainApi: 'openai', settings: { function_calling: true, chat_completion_source: 'custom' }, model: 'test' }));
        for (const index of [-1, 0.5, NaN, Infinity, 4096]) expect(() => registry.parseToolCalls([], { choices: [{ index, delta: { tool_calls: [] } }] })).toThrow('indices');
        for (const index of [0.5, Infinity, 4096]) expect(() => registry.parseToolCalls([], { choices: [{ index: 0, delta: { tool_calls: [{ index }] } }] })).toThrow('indices');
        let nested = {}; for (let i = 0; i < 66; i++) nested = { child: nested };
        expect(() => registry.parseToolCalls([], { content_block: { type: 'tool_use', input: nested } })).toThrow('nesting');
        const calls = [];
        registry.parseToolCalls(calls, { content_block: JSON.parse('{"type":"tool_use","input":{"__proto__":{"polluted":true},"constructor":{"polluted":true},"safe":"ok"}}') });
        expect(calls[0][0].input).toEqual({ safe: 'ok' }); expect({}.polluted).toBeUndefined();
        const sparse = [];
        registry.parseToolCalls(sparse, { choices: [{ index: 4095, delta: { tool_calls: [{ index: 4095, id: 'last' }] } }] });
        expect(sparse[4095][4095].id).toBe('last');
    });

    test('serialized request catalog preparation awaits predicates in order and never executes tools', async () => {
        const create = runInNewContext(`(${createNativeFunctionToolRegistry.toString()})`, { TextEncoder });
        const registry = create(), order = [], action = jest.fn(), formatMessage = jest.fn();
        registry.register(tool({ name: 'first', description: '<img src=x>', action, formatMessage, shouldRegister: async () => { order.push('first'); return true; } }));
        registry.register(tool({ name: 'skip', action, shouldRegister: async () => { order.push('skip'); return false; } }));
        registry.register(tool({ name: 'last', action, shouldRegister: async () => { order.push('last'); return true; } }));
        const data = { tools: ['previous'], tool_choice: 'required', messages: [{ role: 'user', content: 'unchanged' }] };
        await expect(registry.registerFunctionToolsOpenAI(data)).resolves.toBeUndefined();
        expect(withoutRenderers(data.tools)).toEqual([definition(tool({ name: 'first', description: '<img src=x>' })), definition(tool({ name: 'last' }))]);
        expect(String(data.tools[0])).toContain('&lt;img src=x&gt;');
        expect(data.tool_choice).toBe('auto'); expect(data.messages).toEqual([{ role: 'user', content: 'unchanged' }]);
        data.tools[0].function.parameters.required.push('external');
        expect(registry.list()[0].function.parameters.required).toEqual(['id']);
        expect(action).not.toHaveBeenCalled(); expect(formatMessage).not.toHaveBeenCalled();
    });

    test('empty or failed request catalog preparation preserves caller fields without partial replacement', async () => {
        const registry = createNativeFunctionToolRegistry(), data = { tools: ['caller'], tool_choice: 'required' };
        await registry.registerFunctionToolsOpenAI(data);
        expect(data).toEqual({ tools: ['caller'], tool_choice: 'required' });
        registry.register(tool({ shouldRegister: () => false }));
        await registry.registerFunctionToolsOpenAI(data);
        expect(data).toEqual({ tools: ['caller'], tool_choice: 'required' });
        registry.register(tool({ shouldRegister: () => true }));
        const failure = Error('catalog failed');
        registry.register(tool({ name: 'fails', shouldRegister: () => { throw failure; } }));
        await expect(registry.registerFunctionToolsOpenAI(data)).rejects.toBe(failure);
        expect(data).toEqual({ tools: ['caller'], tool_choice: 'required' });
    });

    test.each(['before', 'fulfilled', 'rejected'])('catalog ownership loss %s prevents later predicates and caller mutation', async phase => {
        const registry = createNativeFunctionToolRegistry();
        let active = phase !== 'before', enter, finish;
        const entered = new Promise(resolve => { enter = resolve; }), waiting = new Promise(resolve => { finish = resolve; });
        const first = jest.fn(async () => { enter(); await waiting; if (phase === 'rejected') throw Error('Predicate failed'); return true; });
        const next = jest.fn(() => true);
        registry.register(tool({ shouldRegister: first })); registry.register(tool({ name: 'next', shouldRegister: next }));
        const data = { tools: ['caller'], tool_choice: 'required' };
        const pending = registry.registerFunctionToolsOpenAI(data, { assertActive() { if (!active) throw Error('Catalog owner retired'); } });
        if (phase !== 'before') { await entered; active = false; finish(); }
        await expect(pending).rejects.toThrow(phase === 'rejected' ? 'Predicate failed' : 'Catalog owner retired');
        expect(first).toHaveBeenCalledTimes(phase === 'before' ? 0 : 1); expect(next).not.toHaveBeenCalled();
        expect(data).toEqual({ tools: ['caller'], tool_choice: 'required' });
    });

    test('source metadata and formatting never evaluate eligibility or actions and detach formatter arguments', async () => {
        const registry = createNativeFunctionToolRegistry();
        const action = jest.fn(), shouldRegister = jest.fn();
        const formatMessage = jest.fn(args => { args.id = 'changed'; return 'Formatted'; });
        registry.register(tool({ stealth: true, action, shouldRegister, formatMessage }));
        expect(registry.getDisplayName('lookup')).toBe('Look up a record');
        expect(registry.isStealthTool('lookup')).toBe(true);
        const args = { id: '42' };
        await expect(registry.formatToolCallMessage('lookup', args)).resolves.toBe('Formatted');
        expect(args).toEqual({ id: '42' });
        await expect(registry.formatToolCallMessage('lookup', '')).resolves.toBe('Formatted');
        for (const value of ['{', JSON.stringify({ huge: 'x'.repeat(262_144) })]) await expect(registry.formatToolCallMessage('lookup', value)).resolves.toBe('Invoking tool: lookup');
        expect(formatMessage).toHaveBeenCalledTimes(2);
        expect(action).not.toHaveBeenCalled(); expect(shouldRegister).not.toHaveBeenCalled();
        registry.unregister('lookup');
        expect(registry.getDisplayName('lookup')).toBe('lookup');
        expect(registry.isStealthTool('lookup')).toBe(false);
        await expect(registry.formatToolCallMessage('lookup', '{')).resolves.toBe('Invoked unknown tool: lookup');
    });

    test('source direct tool APIs preserve omitted parameters and strict invocation rejects them', async () => {
        const serialized = runInNewContext(`(${createNativeFunctionToolRegistry.toString()})`, { TextEncoder });
        for (const create of [createNativeFunctionToolRegistry, serialized]) {
            const registry = create(), action = jest.fn(args => args), formatMessage = jest.fn(args => args);
            registry.register(tool({ action, formatMessage }));
            await expect(registry.invokeFunctionTool('lookup', undefined)).resolves.toBeUndefined();
            await expect(registry.formatToolCallMessage('lookup', undefined)).resolves.toBeUndefined();
            const begin = jest.fn();
            const batch = await registry.invokeFunctionTools([[{ id: 'omitted', function: { name: 'lookup' } }]], {}, { assertActive() {}, begin });
            expect(batch.invocations).toEqual([expect.objectContaining({ id: 'omitted', parameters: undefined, result: undefined, error: false })]);
            expect(batch.errors).toEqual([]); expect(begin).not.toHaveBeenCalled();
            expect(action).toHaveBeenCalledTimes(2); expect(action).toHaveBeenNthCalledWith(1, undefined); expect(action).toHaveBeenNthCalledWith(2, undefined);
            expect(formatMessage).toHaveBeenCalledTimes(2); expect(formatMessage).toHaveBeenNthCalledWith(1, undefined); expect(formatMessage).toHaveBeenNthCalledWith(2, undefined);
            await expect(registry.invoke('lookup', undefined)).rejects.toThrow();
            expect(action).toHaveBeenCalledTimes(2);
        }
    });

    test.each([undefined, null])('source formatter returning %p suppresses batch progress in native and serialized registries', async value => {
        const serialized = runInNewContext(`(${createNativeFunctionToolRegistry.toString()})`, { TextEncoder });
        for (const create of [createNativeFunctionToolRegistry, serialized]) {
            const registry = create(), begin = jest.fn(), action = jest.fn(() => 'Found');
            registry.register(tool({ action, formatMessage: async () => value }));
            await expect(registry.formatToolCallMessage('lookup', '{}')).resolves.toBe(value);
            const batch = await registry.invokeFunctionTools([[{ id: 'quiet-progress', function: { name: 'lookup', arguments: '{}' } }]], {}, { assertActive() {}, begin });
            expect(batch.invocations).toEqual([expect.objectContaining({ id: 'quiet-progress', result: 'Found', error: false })]);
            expect(batch.errors).toEqual([]); expect(begin).not.toHaveBeenCalled(); expect(action).toHaveBeenCalledTimes(1);
        }
    });

    test.each(['throw', 'reject', 'nontext', 'oversized'])('source formatter %s falls back once without executing its action', async kind => {
        const registry = createNativeFunctionToolRegistry(), action = jest.fn();
        const formatMessage = jest.fn(() => { if (kind === 'throw') throw Error('Format failed'); return kind === 'reject' ? Promise.reject(Error('Format failed')) : kind === 'nontext' ? {} : '😀'.repeat(1025); });
        registry.register(tool({ formatMessage, action }));
        await expect(registry.formatToolCallMessage('lookup', '{}')).resolves.toBe('Invoking tool: lookup');
        expect(formatMessage).toHaveBeenCalledTimes(1); expect(action).not.toHaveBeenCalled();
        registry.register(tool({ action }));
        await expect(registry.formatToolCallMessage('lookup', '{}')).resolves.toBe('Invoking tool: Look up a record');
    });
    test('legacy registration replaces an object definition, clones its schema and preserves validation before overwrite', async () => {
        const registry = createNativeFunctionToolRegistry(), action = jest.fn(args => ({ found: args.id }));
        registry.register(tool({ action: () => 'Old', stealth: true, formatMessage: () => 'Old formatter' }));
        const parameters = { type: 'object', required: ['id'] };
        registry.register('lookup', 'Legacy lookup', parameters, action);
        parameters.required.push('mutated');
        const [entry] = await registry.snapshot();
        expect(entry).toMatchObject({ definition: { type: 'function', function: { name: 'lookup', description: 'Legacy lookup', parameters: { type: 'object', required: ['id'] } } }, displayName: 'lookup', stealth: false });
        expect(entry.formatMessage).toBeUndefined();
        for (const args of [['lookup', 'Invalid', {}, null], ['lookup', 'Invalid', null, action], [null, 'Invalid', {}, action]]) {
            expect(() => registry.register(...args)).toThrow();
        }
        await expect(registry.invoke('lookup', '{"id":"42"}')).resolves.toBe('{"found":"42"}');
        expect(action).toHaveBeenCalledTimes(1);
    });

    test('exposes callable actions and formatters with provider definitions and presentation metadata', async () => {
        const registry = createNativeFunctionToolRegistry();
        const registered = tool({
            stealth: true,
            action: jest.fn(async args => `Record ${args.id}`),
            formatMessage: jest.fn(args => `Looking up ${args.id}`),
        });
        registry.register(registered);

        const [snapshot] = await registry.snapshot();
        expect(snapshot).toEqual({
            definition: definition(registered),
            displayName: registered.displayName,
            stealth: true,
            action: registered.action,
            formatMessage: registered.formatMessage,
        });
        expect(snapshot.formatMessage({ id: '42' })).toBe('Looking up 42');
        await expect(snapshot.action({ id: '42' })).resolves.toBe('Record 42');
    });

    test('replaces a named tool and unregisters it without changing an admitted snapshot', async () => {
        const registry = createNativeFunctionToolRegistry();
        const original = tool({ action: () => 'original' });
        registry.register(original);
        registry.register(tool({ name: 'other' }));
        const admitted = await registry.snapshot();

        const replacement = tool({ displayName: 'Replacement', action: () => 'replacement', stealth: true });
        registry.register(replacement);
        const replaced = await registry.snapshot();
        expect(replaced.map(entry => entry.definition.function.name)).toEqual(['lookup', 'other']);
        expect(replaced[0].displayName).toBe('Replacement');
        expect(replaced[0].action({})).toBe('replacement');
        expect(admitted[0].displayName).toBe(original.displayName);
        expect(admitted[0].action({})).toBe('original');

        registry.unregister('lookup');
        registry.unregister('lookup');
        expect((await registry.snapshot()).map(entry => entry.definition.function.name)).toEqual(['other']);
        expect(replaced[0].action({})).toBe('replacement');
    });

    test('evaluates async shouldRegister once per snapshot and only includes enabled tools', async () => {
        const registry = createNativeFunctionToolRegistry();
        let enabled = false;
        const shouldRegister = jest.fn(async () => enabled);
        registry.register(tool({ shouldRegister }));
        registry.register(tool({ name: 'always' }));

        const first = await registry.snapshot();
        expect(first.map(entry => entry.definition.function.name)).toEqual(['always']);
        expect(shouldRegister).toHaveBeenCalledTimes(1);
        enabled = true;
        const second = await registry.snapshot();
        expect(second.map(entry => entry.definition.function.name)).toEqual(['lookup', 'always']);
        expect(shouldRegister).toHaveBeenCalledTimes(2);
        expect(first.map(entry => entry.definition.function.name)).toEqual(['always']);
    });

    test('lists disabled tools without evaluating callbacks and detaches every schema', async () => {
        const registry = createNativeFunctionToolRegistry();
        const shouldRegister = jest.fn(() => false), action = jest.fn(() => 'Found');
        registry.register(tool({ shouldRegister, action, displayName: undefined }));
        const listed = registry.list();
        expect(listed).toEqual([definition(tool())]);
        listed[0].function.parameters.required.push('changed');
        expect(registry.list()[0].function.parameters.required).toEqual(['id']);
        expect(shouldRegister).not.toHaveBeenCalled(); expect(action).not.toHaveBeenCalled();
        await expect(registry.invoke('lookup', '{"id":"42"}')).resolves.toBe('Found');
        expect(action).toHaveBeenCalledTimes(1); expect(shouldRegister).not.toHaveBeenCalled();
        registry.unregister('lookup');
        await expect(registry.invoke('lookup', '{}')).rejects.toThrow('No tool with the name');
        expect(action).toHaveBeenCalledTimes(1);
    });

    test('direct invocation serializes JSON results and rejects invalid or oversized arguments before acting', async () => {
        const registry = createNativeFunctionToolRegistry(), action = jest.fn(args => ({ id: args.id ?? null }));
        registry.register(tool({ action }));
        await expect(registry.invoke('lookup', '{"id":"42"}')).resolves.toBe('{"id":"42"}');
        await expect(registry.invoke('lookup', '')).resolves.toBe('{"id":null}');
        for (const parameters of ['{', 'null', '[]', '1', JSON.stringify({ text: 'x'.repeat(262_144) })]) await expect(registry.invoke('lookup', parameters)).rejects.toThrow();
        expect(action).toHaveBeenCalledTimes(2);
    });

    test.each([undefined, ''])('uses the function name when the optional display name is %p', async displayName => {
        const registry = createNativeFunctionToolRegistry();
        registry.register(tool({ displayName }));
        expect((await registry.snapshot())[0].displayName).toBe('lookup');
    });

    test('retains optional source metadata on captured definitions and applies defaults only to queries', async () => {
        const registry = createNativeFunctionToolRegistry();
        registry.register(tool({ displayName: undefined, stealth: undefined }));
        const [captured] = registry.toolDefinitions({ assertActive() {}, run: operation => operation() });
        expect(captured.displayName).toBeUndefined();
        expect(captured.stealth).toBeUndefined();
        expect(registry.getDisplayName('lookup')).toBe('lookup');
        expect(registry.isStealthTool('lookup')).toBe(false);
        await expect(registry.formatToolCallMessage('lookup', '{}')).resolves.toBe('Invoking tool: lookup');
        await expect(registry.snapshot()).resolves.toMatchObject([{ displayName: 'lookup', stealth: false }]);
        const whitespace = createNativeFunctionToolRegistry();
        whitespace.register(tool({ displayName: '  ' }));
        expect(whitespace.getDisplayName('lookup')).toBe('  ');
        await expect(whitespace.snapshot()).resolves.toMatchObject([{ displayName: '  ', stealth: false }]);
    });

    test('direct failures and oversized results reject without replaying the action', async () => {
        const registry = createNativeFunctionToolRegistry(), failure = Error('Action failed'), action = jest.fn(() => { throw failure; });
        registry.register(tool({ action }));
        await expect(registry.invoke('lookup', '{}')).rejects.toBe(failure);
        expect(action).toHaveBeenCalledTimes(1);
        action.mockImplementation(() => 'x'.repeat(1_000_001));
        await expect(registry.invoke('lookup', '{}')).rejects.toThrow('1000000 bytes');
        expect(action).toHaveBeenCalledTimes(2);
    });

    test('source direct invocation returns text or named errors without eligibility, formatting or argument mutation', async () => {
        const registry = createNativeFunctionToolRegistry(), shouldRegister = jest.fn(() => false), formatMessage = jest.fn();
        const input = { id: '42' }, action = jest.fn(args => { args.id = 'changed'; return { found: true }; });
        registry.register(tool({ action, shouldRegister, formatMessage }));
        await expect(registry.invokeFunctionTool('lookup', input)).resolves.toBe('{"found":true}');
        expect(input).toEqual({ id: '42' });
        for (const parameters of ['{', JSON.stringify({ text: 'x'.repeat(262_144) })]) {
            const result = await registry.invokeFunctionTool('lookup', parameters);
            expect(result).toBeInstanceOf(Error); expect(result.cause).toBe('lookup');
        }
        expect(action).toHaveBeenCalledTimes(1);
        const missing = await registry.invokeFunctionTool('missing', '{}');
        expect(missing).toBeInstanceOf(Error); expect(missing.cause).toBe('missing');
        expect(shouldRegister).not.toHaveBeenCalled(); expect(formatMessage).not.toHaveBeenCalled();
    });

    test.each([null, [], [1, { id: '42' }], 0, false, 'text'].map(value => [value]))('source direct invocation and formatting accept the JSON value %p in serialized and native registries', async value => {
        const serialized = runInNewContext(`(${createNativeFunctionToolRegistry.toString()})`, { TextEncoder });
        for (const create of [createNativeFunctionToolRegistry, serialized]) {
            const registry = create(), action = jest.fn(args => args), formatMessage = jest.fn(args => JSON.stringify(args));
            registry.register(tool({ action, formatMessage }));
            const json = JSON.stringify(value);
            for (const input of [typeof value === 'string' ? json : value, json]) {
                await expect(registry.invokeFunctionTool('lookup', input)).resolves.toBe(typeof value === 'string' ? value : json);
                await expect(registry.formatToolCallMessage('lookup', input)).resolves.toBe(json);
            }
            expect(action).toHaveBeenCalledTimes(2); expect(formatMessage).toHaveBeenCalledTimes(2);
            for (const [args] of action.mock.calls) expect(args).toEqual(value);
            if (value && typeof value === 'object') {
                expect(action.mock.calls[0][0]).not.toBe(value);
                expect(formatMessage.mock.calls[0][0]).not.toBe(action.mock.calls[0][0]);
            }
            await expect(registry.invoke('lookup', json)).rejects.toThrow();
            const result = await registry.invokeFunctionTools([[{ id: 'json-value', function: { name: 'lookup', arguments: json } }]]);
            expect(result.invocations).toEqual([expect.objectContaining({ parameters: json, result: typeof value === 'string' ? value : json, error: false })]);
        }
    });
    test.each([
        ['no return', undefined], ['function', () => 'not invoked'], ['symbol', Symbol('result')],
        ['toJSON returning undefined', { toJSON() {} }],
    ])('source %s results stay undefined without weakening strict execution in native and serialized registries', async (_label, value) => {
        const serialized = runInNewContext(`(${createNativeFunctionToolRegistry.toString()})`, { TextEncoder });
        for (const create of [createNativeFunctionToolRegistry, serialized]) {
            const registry = create(), action = jest.fn(async () => value), close = jest.fn();
            registry.register(tool({ action }));
            registry.register(tool({ name: 'hidden', stealth: true, action }));
            registry.register(tool({ name: 'next', action: () => 'Done' }));
            const [captured] = registry.toolDefinitions({ assertActive() {}, run: operation => operation() });
            await expect(registry.invokeFunctionTool('lookup', '{}')).resolves.toBeUndefined();
            await expect(registry.invoke('lookup', '{}')).rejects.toThrow('must return JSON or text');
            const calls = ['lookup', 'hidden', 'next'].map(name => ({ id: name, function: { name, arguments: '{}' } }));
            const batch = await registry.invokeFunctionTools([calls], {}, { assertActive() {}, begin: () => close });
            expect(batch.invocations).toEqual([
                { id: 'lookup', displayName: 'Look up a record', name: 'lookup', parameters: '{}', result: undefined, error: false, signature: null, reasoning: null },
                { id: 'next', displayName: 'Look up a record', name: 'next', parameters: '{}', result: 'Done', error: false, signature: null, reasoning: null },
            ]);
            expect(Object.hasOwn(batch.invocations[0], 'result')).toBe(true);
            expect(batch.errors).toEqual([]); expect(batch.stealthCalls).toEqual(['hidden']); expect(close).toHaveBeenCalledTimes(3);
            registry.unregister('lookup');
            await expect(captured.invoke({})).resolves.toBe(value);
            expect(action).toHaveBeenCalledTimes(5);
        }
    });

    test('JSON serialization omits function and symbol properties and replaces their array entries with null', async () => {
        const registry = createNativeFunctionToolRegistry(), value = { callback() {}, token: Symbol('result'), list: [() => {}, Symbol('item')] };
        registry.register(tool({ action: () => value }));
        await expect(registry.invokeFunctionTool('lookup', '{}')).resolves.toBe('{"list":[null,null]}');
        await expect(registry.invoke('lookup', '{}')).resolves.toBe('{"list":[null,null]}');
    });

    test('source direct invocation preserves action errors, normalizes thrown values and bounds invalid results without retry', async () => {
        const registry = createNativeFunctionToolRegistry(), failure = Error('Action failed'), action = jest.fn(() => { throw failure; });
        registry.register(tool({ action }));
        await expect(registry.invokeFunctionTool('lookup', '')).resolves.toBe(failure);
        expect(failure.cause).toBe('lookup');
        action.mockRejectedValueOnce('not an error');
        const unknown = await registry.invokeFunctionTool('lookup', '{}');
        expect(unknown).toBeInstanceOf(Error); expect(unknown.message).toBe('Unknown error occurred while invoking the tool.'); expect(unknown.cause).toBe('lookup');
        for (const value of ['x'.repeat(1_000_001), 1n]) {
            action.mockResolvedValueOnce(value);
            const result = await registry.invokeFunctionTool('lookup', '{}');
            expect(result).toBeInstanceOf(Error); expect(result.cause).toBe('lookup');
        }
        expect(action).toHaveBeenCalledTimes(4);
    });
    test('serialized standalone batches retain sequential errors, stealth, signatures and isolated parameters without eligibility', async () => {
        const create = runInNewContext(`(${createNativeFunctionToolRegistry.toString()})`, { TextEncoder });
        const registry = create(), order = [], shouldRegister = jest.fn(() => false), failure = await registry.invokeFunctionTool('missing', '{}');
        failure.message = 'Failed';
        registry.register(tool({ shouldRegister, formatMessage: args => { order.push(`format:${args.id}`); args.id = 'formatter'; return 'Working'; }, action: async args => { order.push(`action:${args.id}`); return { id: args.id }; } }));
        registry.register(tool({ name: 'broken', action: () => { throw failure; } }));
        registry.register(tool({ name: 'hidden', stealth: true, action: () => 'Hidden' }));
        const calls = [null, {}, { id: 'a', function: { name: 'lookup', arguments: { id: '42' } } }, { id: 'b', function: { name: 'broken', arguments: '{}' } }, { id: 'c', function: { name: 'hidden', arguments: '{}' } }, { id: 'd', function: { name: 'missing', arguments: '{}' } }];
        const data = { choices: [{ index: 0, message: { tool_calls: calls, reasoning_details: [{ id: 'a', type: 'reasoning.encrypted', data: 'signed' }] } }] };
        const original = JSON.stringify(data), close = jest.fn(), begin = jest.fn(() => close);
        const result = await registry.invokeFunctionTools(data, { reasoningText: 'Reason' }, { assertActive() {}, begin });
        expect(order).toEqual(['format:42', 'action:42']); expect(shouldRegister).not.toHaveBeenCalled();
        expect(result.invocations).toEqual([
            { id: 'a', name: 'lookup', displayName: 'Look up a record', parameters: '{"id":"42"}', result: '{"id":"42"}', error: false, signature: 'signed', reasoning: 'Reason' },
            { id: 'b', name: 'broken', displayName: 'Look up a record', parameters: '{}', result: 'Error: Failed', error: true, signature: null, reasoning: 'Reason' },
            { id: 'd', name: 'missing', displayName: 'missing', parameters: '{}', result: 'Error: No tool with the name "missing" has been registered.', error: true, signature: null, reasoning: 'Reason' },
        ]);
        expect(result.errors).toHaveLength(2); expect(result.errors[0]).toBe(failure); expect(result.errors[1].cause).toBe('missing');
        expect(result.stealthCalls).toEqual(['hidden']); expect(begin).toHaveBeenCalledTimes(4); expect(close).toHaveBeenCalledTimes(4);
        expect(JSON.stringify(data)).toBe(original);
    });

    test.each([
        [[{ id: 'call', type: 'reasoning.text', data: 'first' }, { id: 'call', type: 'reasoning.encrypted', data: 'later' }], 'original'],
        [[{ id: 'call', type: 'reasoning.encrypted', data: '' }, { id: 'call', type: 'reasoning.encrypted', data: 'later' }], 'original'],
        [[{ id: 'call', type: 'reasoning.encrypted', data: 'first' }, { id: 'call', type: 'reasoning.encrypted', data: 'later' }], 'first'],
        [[{ id: 'other', type: 'reasoning.encrypted', data: 'other' }, { id: 'call', type: 'reasoning.encrypted', data: 'matched' }], 'matched'],
        [[], 'original'],
    ])('standalone batch uses only the first matching reasoning detail (%p)', async (details, signature) => {
        const registry = createNativeFunctionToolRegistry(), action = jest.fn(() => 'Done');
        registry.register(tool({ action }));
        const data = { choices: [{ index: 0, message: { tool_calls: [{ id: 'call', signature: 'original', function: { name: 'lookup', arguments: '{}' } }], reasoning_details: details } }] };
        const original = JSON.stringify(data);
        expect((await registry.invokeFunctionTools(data)).invocations).toEqual([expect.objectContaining({ signature, result: 'Done', error: false })]);
        expect(action).toHaveBeenCalledTimes(1); expect(JSON.stringify(data)).toBe(original);
    });

    test.each([
        [[[{ id: 'call', name: 'lookup', input: { id: '42' } }]], null],
        [[[{ name: 'lookup', args: { id: '42' }, thoughtSignature: 'signed' }]], 'signed'],
        [[[{ tool_calls: { id: 'call', function: { name: 'lookup', arguments: { id: '42' } } } }]], null],
        [{ responseContent: { parts: [{ functionCall: { name: 'lookup', args: { id: '42' } }, thoughtSignature: 'signed' }] } }, 'signed'],
        [{ content: [{ type: 'tool_use', id: 'call', name: 'lookup', input: { id: '42' } }] }, null],
        [{ message: { tool_calls: [{ id: 'call', function: { name: 'lookup', arguments: { id: '42' } } }] } }, null],
    ])('standalone batch normalizes source provider shape %p', async (data, signature) => {
        const registry = createNativeFunctionToolRegistry(), action = jest.fn(args => `Found ${args.id}`);
        registry.register(tool({ action }));
        const result = await registry.invokeFunctionTools(data);
        expect(result.invocations).toEqual([{ id: expect.any(String), name: 'lookup', displayName: 'Look up a record', parameters: '{"id":"42"}', result: 'Found 42', error: false, signature, reasoning: null }]);
        expect(action).toHaveBeenCalledTimes(1); expect(result.errors).toEqual([]); expect(result.stealthCalls).toEqual([]);
        registry.register(tool({ name: 'hidden_failure', stealth: true, action: () => { throw Error('Hidden failure'); } }));
        const hidden = await registry.invokeFunctionTools([[{ function: { name: 'hidden_failure', arguments: '{}' } }]]);
        expect(hidden.invocations).toEqual([]); expect(hidden.stealthCalls).toEqual(['hidden_failure']); expect(hidden.errors[0].message).toBe('Hidden failure');
    });

    test('standalone batches honor empty-format precedence and stop after awaited ownership loss', async () => {
        const registry = createNativeFunctionToolRegistry(), action = jest.fn(() => 'Done');
        let active = true;
        const assertActive = () => { if (!active) throw Error('Stopped'); };
        registry.register(tool({ action, formatMessage: async () => { active = false; return 'Late'; } }));
        const call = { id: 'call', function: { name: 'lookup', arguments: '{}' } }, begin = jest.fn();
        const empty = await registry.invokeFunctionTools({ responseContent: { parts: [] }, choices: [{ index: 0, message: { tool_calls: [call] } }] });
        expect(empty).toEqual({ invocations: [], errors: [], stealthCalls: [] });
        await expect(registry.invokeFunctionTools([[call]], {}, { assertActive, begin })).rejects.toThrow('Stopped');
        expect(action).not.toHaveBeenCalled(); expect(begin).not.toHaveBeenCalled();
        active = true;
        registry.register(tool({ action: () => { active = false; return 'Done'; } }));
        const close = jest.fn();
        await expect(registry.invokeFunctionTools([[call, call]], {}, { assertActive, begin: () => close })).rejects.toThrow('Stopped');
        expect(close).toHaveBeenCalledTimes(1);
    });

    test('async progress receipts cannot run an action after ownership is lost and close the mounted notice', async () => {
        const registry = createNativeFunctionToolRegistry(), action = jest.fn(() => 'Unexpected'), close = jest.fn();
        let active = true;
        registry.register(tool({ action }));
        await expect(registry.invokeFunctionTools([[{ function: { name: 'lookup', arguments: '{}' } }]], {}, {
            assertActive() { if (!active) throw Error('Stopped'); },
            async begin() { await Promise.resolve(); active = false; return close; },
        })).rejects.toThrow('Stopped');
        expect(action).not.toHaveBeenCalled(); expect(close).toHaveBeenCalledTimes(1);
    });

    test.each([
        [undefined, false], [null, false], [{}, false], [[], false], [[[]], false],
        [[[null, false]], false], [[[null, { id: 'a', name: 'lookup', input: {} }]], true],
        [[[{ name: 'lookup', args: {} }]], true], [[[{ function: { name: 'lookup' } }]], true],
        [[[{ tool_calls: [] }]], false], [[[{ tool_calls: { function: { name: 'lookup' } } }]], true],
        [[[{ tool_calls: null }]], true],
        [{ responseContent: { parts: [{ text: 'plain' }] } }, false],
        [{ responseContent: { parts: [{ functionCall: { name: 'lookup', args: {} } }] } }, true],
        [{ choices: [{ index: 1, message: { tool_calls: [{}] } }] }, false],
        [{ choices: [{ message: { tool_calls: [{}] } }] }, false],
        [{ choices: [{ index: 0, message: { tool_calls: [{}] } }] }, true],
        [{ content: [{ type: 'text' }] }, false], [{ content: [{ type: 'tool_use', name: 'lookup' }] }, true],
        [{ message: { tool_calls: [] } }, false], [{ message: { tool_calls: {} } }, true],
        [{ message: { tool_calls: null } }, true],
        [{ responseContent: { parts: [] }, content: [{ type: 'tool_use' }] }, false],
        [{ choices: [{ index: 0, message: { tool_calls: [] } }], content: [{ type: 'tool_use' }] }, false],
        [{ choices: [{ index: 1 }], content: [{ type: 'tool_use' }] }, true],
        [{ content: [], message: { tool_calls: [{}] } }, false],
    ])('source tool observation of %p returns %s without callbacks', (data, expected) => {
        const registry = createNativeFunctionToolRegistry(), action = jest.fn(), shouldRegister = jest.fn(), formatMessage = jest.fn();
        registry.register(tool({ action, shouldRegister, formatMessage }));
        expect(registry.hasToolCalls(data)).toBe(expected);
        expect(action).not.toHaveBeenCalled(); expect(shouldRegister).not.toHaveBeenCalled(); expect(formatMessage).not.toHaveBeenCalled();
    });

    test('tool observation does not modify frozen calls or encrypted reasoning signatures', () => {
        const call = Object.freeze({ id: 'a', function: Object.freeze({ name: 'lookup', arguments: '{}' }) });
        const data = Object.freeze({ choices: Object.freeze([Object.freeze({ index: 0, message: Object.freeze({ tool_calls: Object.freeze([call]), reasoning_details: Object.freeze([{ id: 'a', type: 'reasoning.encrypted', data: 'private-signature' }]) }) })]) });
        expect(createNativeFunctionToolRegistry().hasToolCalls(data)).toBe(true);
        expect(call).not.toHaveProperty('signature');
    });

    test.each([undefined, null, false, 0, -0, NaN, '', true, 1, -1, 'false', 'true', {}, [], new Boolean(false), 0n, 1n, Symbol('eligible')])('uses source truthiness for an awaited shouldRegister result: %p', async enabled => {
        const registry = createNativeFunctionToolRegistry(), shouldRegister = jest.fn(async () => enabled), action = jest.fn();
        registry.register(tool({ shouldRegister, action }));
        expect((await registry.snapshot()).map(entry => entry.definition.function.name)).toEqual(enabled ? ['lookup'] : []);
        const data = { tools: ['retained'], tool_choice: 'required' };
        await registry.registerFunctionToolsOpenAI(data);
        expect(enabled ? { ...data, tools: withoutRenderers(data.tools) } : data).toEqual(enabled ? { tools: [definition(tool())], tool_choice: 'auto' } : { tools: ['retained'], tool_choice: 'required' });
        expect(shouldRegister).toHaveBeenCalledTimes(2); expect(action).not.toHaveBeenCalled();
    });

    test('propagates shouldRegister failures without silently enabling or dropping the tool', async () => {
        const registry = createNativeFunctionToolRegistry();
        const error = new Error('Permission lookup failed');
        registry.register(tool({ shouldRegister: async () => { throw error; } }));
        await expect(registry.snapshot()).rejects.toBe(error);
    });

    test('detaches schemas at registration and at each snapshot, preserving __proto__ data keys', async () => {
        const registry = createNativeFunctionToolRegistry();
        const parameters = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"},"id":{"type":"string","enum":["first"]}},"__proto__":{"enabled":true}}');
        const expected = JSON.parse(JSON.stringify(parameters));
        const input = tool({ parameters });
        registry.register(input);
        parameters.properties.id.enum.push('caller mutation');
        parameters.properties.__proto__.type = 'number';
        parameters.__proto__.enabled = false;
        input.displayName = 'Mutated name';

        const [first] = await registry.snapshot();
        expect(first.definition.function.parameters).toEqual(expected);
        expect(first.displayName).toBe('Look up a record');
        expect(Object.hasOwn(first.definition.function.parameters, '__proto__')).toBe(true);
        expect(Object.hasOwn(first.definition.function.parameters.properties, '__proto__')).toBe(true);
        first.definition.function.parameters.properties.id.enum.push('snapshot mutation');
        first.definition.function.parameters.__proto__.enabled = false;
        first.definition.function.name = 'mutated';

        const [second] = await registry.snapshot();
        expect(second.definition).toEqual({ ...definition(tool()), function: { name: 'lookup', description: input.description, parameters: expected } });
        expect(second.definition.function.parameters).not.toBe(first.definition.function.parameters);
        expect(second.definition.function.parameters.properties.id.enum).not.toBe(first.definition.function.parameters.properties.id.enum);
        expect(JSON.parse(JSON.stringify(second.definition.function.parameters))).toEqual(expected);
    });

    test('limits registered names to 32 while allowing replacement and reuse after unregister', async () => {
        const registry = createNativeFunctionToolRegistry();
        for (let index = 0; index < 32; index++) registry.register(tool({ name: `tool_${index}` }));
        expect(() => registry.register(tool({ name: 'overflow' }))).toThrow(/32/);
        registry.register(tool({ name: 'tool_0', action: () => 'replacement at capacity' }));
        expect((await registry.snapshot())[0].action({})).toBe('replacement at capacity');
        registry.unregister('tool_1');
        registry.register(tool({ name: 'overflow' }));
        expect((await registry.snapshot()).map(entry => entry.definition.function.name)).toEqual([
            'tool_0', ...Array.from({ length: 30 }, (_, index) => `tool_${index + 2}`), 'overflow',
        ]);
    });
    test('unregistering unknown or invalid source names is a no-op', () => {
        const registry = createNativeFunctionToolRegistry(); registry.register(tool());
        for (const name of ['missing', 'not a valid name', 'x'.repeat(65), undefined, null, {}]) expect(() => registry.unregister(name)).not.toThrow();
        expect(registry.list()).toHaveLength(1);
    });


    test('rejects an oversized UTF-8 schema without replacing a previously registered tool', async () => {
        const registry = createNativeFunctionToolRegistry();
        expect(registry.RECURSE_LIMIT).toBe(5);
        registry.register(tool({ action: () => 'original' }));
        expect(() => registry.register(tool({ parameters: { description: 'é'.repeat(131_072) } }))).toThrow(/256 KiB/);
        expect((await registry.snapshot())[0].action({})).toBe('original');
    });

    test('bounds the combined enabled catalog, not just each individual schema', async () => {
        const registry = createNativeFunctionToolRegistry();
        const parameters = { type: 'object', description: 'é'.repeat(70_000) };
        let enabled = true;
        registry.register(tool({ parameters }));
        registry.register(tool({ name: 'second', parameters, shouldRegister: async () => enabled }));
        await expect(registry.snapshot()).rejects.toThrow(/catalog exceeds 256 KiB/);
        enabled = false;
        expect((await registry.snapshot()).map(entry => entry.definition.function.name)).toEqual(['lookup']);
        registry.unregister('second');
        expect((await registry.snapshot())[0].definition.function.parameters).toEqual(parameters);
    });

    test.each(['object', 'array'])('rejects %s schema accessors without invoking them', async kind => {
        const registry = createNativeFunctionToolRegistry();
        const getter = jest.fn(() => 'string');
        const value = kind === 'array' ? [] : {};
        Object.defineProperty(value, kind === 'array' ? '0' : 'type', { enumerable: true, get: getter });
        expect(() => registry.register(tool({ parameters: { enum: value } }))).toThrow(/accessor/i);
        expect(getter).not.toHaveBeenCalled();
        await expect(registry.snapshot()).resolves.toEqual([]);
    });

    test.each(['object', 'array'])('rejects a cyclic %s schema without retaining the invalid registration', async kind => {
        const registry = createNativeFunctionToolRegistry();
        const parameters = kind === 'array' ? { enum: [] } : {};
        if (kind === 'array') parameters.enum.push(parameters);
        else parameters.properties = parameters;
        expect(() => registry.register(tool({ parameters }))).toThrow();
        await expect(registry.snapshot()).resolves.toEqual([]);
    });

    test('rejects excessively deep or numerous schema nodes', () => {
        const registry = createNativeFunctionToolRegistry();
        let deep = {};
        for (let index = 0; index < 33; index++) deep = { properties: deep };
        expect(() => registry.register(tool({ parameters: deep }))).toThrow(/structural bound/);
        expect(() => registry.register(tool({ parameters: { enum: Array(50_000).fill(null) } }))).toThrow(/structural bound/);
    });

    test('runs the built factory serialized with toString in a realm without Node or module bindings', async () => {
        const registry = runInNewContext(`(${createNativeFunctionToolRegistry.toString()})()`, { TextEncoder });
        registry.register(tool({ action: async args => `Serialized ${args.id}` }));
        const [snapshot] = await registry.snapshot();
        expect(snapshot.definition).toEqual(definition(tool()));
        await expect(snapshot.action({ id: '42' })).resolves.toBe('Serialized 42');
        expect(registry.getDisplayName('lookup')).toBe('Look up a record');
        await expect(registry.formatToolCallMessage('lookup', '{}')).resolves.toBe('Invoking tool: Look up a record');
        registry.unregister('lookup');
        await expect(registry.snapshot()).resolves.toEqual([]);
    });

    test('accepts iframe-realm tool objects and schemas without sharing their mutable state', async () => {
        const dom = new JSDOM('<iframe></iframe>', { runScripts: 'outside-only' });
        try {
            const frame = dom.window.document.querySelector('iframe').contentWindow;
            const input = frame.JSON.parse('{"name":"iframe_lookup","displayName":"Iframe lookup","description":"A tool from an iframe","parameters":{"type":"object","properties":{"__proto__":{"type":"string"}},"required":["__proto__"]}}');
            input.action = frame.Function('args', 'return "Iframe " + args.id;');
            expect(Object.getPrototypeOf(input)).toBe(frame.Object.prototype);
            expect(Object.getPrototypeOf(input)).not.toBe(Object.prototype);
            const registry = createNativeFunctionToolRegistry();
            registry.register(input);
            input.parameters.required.push('mutated');
            const [snapshot] = await registry.snapshot();
            expect(snapshot.definition.function.name).toBe('iframe_lookup');
            expect(snapshot.definition.function.parameters.required).toEqual(['__proto__']);
            expect(Object.hasOwn(snapshot.definition.function.parameters.properties, '__proto__')).toBe(true);
            expect(snapshot.definition.function.parameters.properties.__proto__).toEqual({ type: 'string' });
            expect(snapshot.action({ id: '42' })).toBe('Iframe 42');
        } finally {
            dom.window.close();
        }
    });
});
