import { describe, expect, jest, test } from '@jest/globals';
import { installExtensionCompatibility } from '../dist/src/headless/extension-runtime/compatibility.js';
import { createNativeFunctionToolRegistry } from '../dist/src/headless/tavern-helper-function-tools.js';
import { installServerExtensionHost } from '../dist/src/headless/extension-host.js';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';

function fixture({ data = true, active = true } = {}) {
    const registry = createNativeFunctionToolRegistry();
    const state = { active };
    let initToolSlashCommands;
    const modules = installExtensionCompatibility(globalThis, {
        unsupported(name) { throw Error(`Unsupported: ${name}`); },
        browserDataEnabled: data,
        functionTools: registry,
        assertFunctionTools() { if (!state.active) throw Error('Slash owner stopped'); },
        setToolSlashCommandsInstaller(installer) { initToolSlashCommands = installer; },
        isSlashClosure: () => false,
    });
    return { registry, state, initToolSlashCommands, parser: modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser, commands: modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands };
}
const definition = { name: 'lookup', description: 'Find a record', parameters: { type: 'object' } };

function hostFixture() {
    const { window, document } = parseHTML('<html><body></body></html>');
    let registry;
    let compatibilityModules;
    const toast = { length: 1, remove: jest.fn() }, errorToast = { length: 1, remove: jest.fn() };
    const showDetails = jest.fn(async () => {});
    window.toastr = { info: jest.fn(() => toast), error: jest.fn(() => errorToast) };
    window.DOMPurify = { sanitize: value => value };
    const settings = { chat_completion_source: 'custom', function_calling: true }, action = jest.fn(args => ({ found: args.id }));
    window.__extensionEmbedding = { onMessage() {}, postMessage() {} };
    const installHost = runInNewContext(`(${installServerExtensionHost.toString()})`, { window, document, parent: window, setTimeout, clearTimeout });
    const boundary = Error('Stop before unrelated script initialization');
    expect(() => installHost({ bundle: { name: 'test', extensionId: 'test/tools', namespace: 'test', version: '1', isTavernHelper: false,
        base: '/', entries: [], modules: {}, templates: {}, css: [], html: '', libraries: {}, activate: null },
        channel: 'tools', settings: {}, readOnly: false, locale: 'en', events: {}, hostModules: [], startupModules: [], presetSettingKeys: {},
        generationState: { isSendPress: false, isGroupGenerating: false }, promptInjectionEnabled: false, browserContext: true, dataEnabled: true, toolRecursionLimit: 7 },
    () => ({ eventSource: {}, events: {}, utils: { escapeHtml: value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') }, i18n: {}, popup: { Popup: { show: { text: showDetails } } } }),
    (w, host) => {
        compatibilityModules = installExtensionCompatibility(w, host);
        return { ...compatibilityModules, '/scripts/power-user.js': {}, '/scripts/reasoning.js': { getMainApi: () => 'openai' } };
    },
    () => ({ '/scripts/openai.js': { getToolCallingSettings: () => settings, getChatCompletionModel: () => 'test' } }), () => ({}), () => ({ '/scripts/extensions/regex/engine.js': {} }), () => { throw boundary; }, () => ({}),
    ...Array(19).fill(undefined), (limit, getSettings) => { expect(limit).toBe(7); registry = createNativeFunctionToolRegistry(limit, getSettings); return registry; })).toThrow(boundary);
    const context = window.SillyTavern.getContext();
    return { window, document, registry, context, settings, action, toast, errorToast, showDetails, compatibilityModules };
}

describe('source browser function tool commands', () => {
    test('ToolManager exposes a live bounded recursion limit', () => {
        let limit = 1;
        const registry = createNativeFunctionToolRegistry(5, undefined, undefined, () => limit);
        expect(registry.RECURSE_LIMIT).toBe(1);
        limit = 50;
        expect(registry.RECURSE_LIMIT).toBe(50);
        limit = 51;
        expect(() => registry.RECURSE_LIMIT).toThrow('1..50');
    });
    test('ToolManager RECURSE_LIMIT assignment is process-local, validated and retired with the owner', () => {
        const { context, window } = hostFixture();
        expect(context.ToolManager.RECURSE_LIMIT).toBe(7);
        context.ToolManager.RECURSE_LIMIT = 12;
        expect(context.ToolManager.RECURSE_LIMIT).toBe(12);
        for (const invalid of [0, 51, 1.5, '5', null, NaN]) expect(() => { context.ToolManager.RECURSE_LIMIT = invalid; }).toThrow('1..50');
        expect(context.ToolManager.RECURSE_LIMIT).toBe(12);
        window.dispatchEvent(new window.Event('pagehide'));
        expect(() => context.ToolManager.RECURSE_LIMIT).toThrow('owning browser realm');
        expect(() => { context.ToolManager.RECURSE_LIMIT = 9; }).toThrow('owning browser realm');
    });
    test('ToolManager showToolCallError accepts plain error records and rejects non-arrays', () => {
        const { context, showDetails, errorToast, window } = hostFixture();
        expect(() => context.ToolManager.showToolCallError('not-an-array')).toThrow('array');
        context.ToolManager.showToolCallError([{ cause: 'lookup', message: 'plain failure' }]);
        const options = window.toastr.error.mock.calls[0][2];
        options.onclick();
        expect(errorToast.remove).toHaveBeenCalledTimes(1);
        expect(showDetails).toHaveBeenCalledWith('Tool Calling Errors', 'lookup: plain failure', expect.any(Object));
        context.ToolManager.showToolCallError([{ name: 'OtherError', message: 'named' }, 'bare-text']);
        const second = window.toastr.error.mock.calls[1][2];
        second.onclick();
        expect(showDetails).toHaveBeenLastCalledWith('Tool Calling Errors', 'OtherError: named<br>undefined: bare-text', expect.any(Object));
    });

    test('initialization synchronously restores all source commands and aliases without touching tools or other commands', async () => {
        const { registry, parser, commands, initToolSlashCommands } = fixture();
        const action = jest.fn(), shouldRegister = jest.fn(() => false), formatMessage = jest.fn();
        registry.register({ ...definition, action, shouldRegister, formatMessage });
        const unrelated = { name: 'extension-unrelated', aliases: ['extension-unrelated-alias'], callback: jest.fn() };
        parser.addCommandObject(unrelated);
        for (let pass = 0; pass < 2; pass++) {
            for (const suffix of ['list', 'invoke', 'register', 'unregister']) {
                parser.addCommand(`tools-${suffix}`, jest.fn());
                parser.addCommand(`tool-${suffix}`, jest.fn());
            }
            expect(initToolSlashCommands()).toBeUndefined();
            for (const suffix of ['list', 'invoke', 'register', 'unregister']) {
                expect(commands[`tools-${suffix}`].name).toBe(`tools-${suffix}`);
                expect(commands[`tool-${suffix}`]).toBe(commands[`tools-${suffix}`]);
            }
            expect(commands['extension-unrelated']).toBe(unrelated);
            expect(commands['extension-unrelated-alias']).toBe(unrelated);
            expect(registry.list()).toEqual([{ type: 'function', function: definition }]);
            expect(JSON.parse(await commands['tool-list'].callback({ return: 'object' }))).toEqual([{ type: 'function', function: definition }]);
        }
        expect(action).not.toHaveBeenCalled(); expect(shouldRegister).not.toHaveBeenCalled(); expect(formatMessage).not.toHaveBeenCalled();
    });

    test.each([false, true])('initialization cannot replace overrides without data and active Slash ownership (data=%s)', data => {
        const { registry, parser, commands, state, initToolSlashCommands } = fixture({ data });
        const action = jest.fn(), shouldRegister = jest.fn(() => true);
        registry.register({ ...definition, action, shouldRegister });
        parser.addCommand('tools-list', jest.fn(), ['tool-list']);
        const override = commands['tools-list'];
        state.active = !data;
        expect(initToolSlashCommands).toThrow();
        expect(commands['tools-list']).toBe(override); expect(commands['tool-list']).toBe(override);
        expect(registry.list()).toEqual([{ type: 'function', function: definition }]);
        expect(action).not.toHaveBeenCalled(); expect(shouldRegister).not.toHaveBeenCalled();
    });

    test('a captured successful initializer cannot restore commands after its owner retires', () => {
        const { registry, parser, commands, state, initToolSlashCommands } = fixture();
        const action = jest.fn(), shouldRegister = jest.fn(() => true);
        registry.register({ ...definition, action, shouldRegister });
        expect(initToolSlashCommands()).toBeUndefined();
        parser.addCommand('tools-list', jest.fn(), ['tool-list']);
        const override = commands['tools-list'];
        state.active = false;
        expect(initToolSlashCommands).toThrow('Slash owner stopped');
        expect(commands['tools-list']).toBe(override); expect(commands['tool-list']).toBe(override);
        expect(registry.list()).toEqual([{ type: 'function', function: definition }]);
        expect(action).not.toHaveBeenCalled(); expect(shouldRegister).not.toHaveBeenCalled();
    });

    test('source module exposes the identical context manager without reading tool definitions and rejects unbound Slash initialization', () => {
        const { context, registry, compatibilityModules } = hostFixture();
        const definitions = jest.spyOn(registry, 'toolDefinitions');
        expect(compatibilityModules['/scripts/tool-calling.js'].ToolManager).toBe(context.ToolManager);
        expect(definitions).not.toHaveBeenCalled();
        expect(() => context.ToolManager.initToolSlashCommands()).toThrow('not active');
    });

    test.each([null, false, 'unused', {}])('serialized host defaults non-function optional callbacks: %p', async callback => {
        const { registry, context } = hostFixture(), action = jest.fn(() => 'ok');
        context.registerFunctionTool({ ...definition, action, formatMessage: callback, shouldRegister: callback });
        const [captured] = context.ToolManager.tools;
        await expect(captured.shouldRegister()).resolves.toBe(true);
        await expect(captured.formatMessage({})).resolves.toBe('Invoking tool: lookup');
        await expect(context.ToolManager.formatToolCallMessage('lookup', '{}')).resolves.toBe('Invoking tool: lookup');
        const request = {};
        await context.ToolManager.registerFunctionToolsOpenAI(request);
        expect(request.tools.map(({ toString, ...tool }) => tool)).toEqual([{ type: 'function', function: definition }]);
        expect(action).not.toHaveBeenCalled();
        await expect(registry.invokeFunctionTool('lookup', '{}')).resolves.toBe('ok');
        expect(action).toHaveBeenCalledTimes(1);
    });

    test('serialized host context forwards legacy registration into the same provider and Slash registry', async () => {
        const { window, registry, context, settings, action, toast, errorToast, showDetails } = hostFixture();
        const raw = { value: 7 };
        context.registerFunctionTool({ ...definition, name: 'captured', action: () => raw, shouldRegister: () => false });
        const [captured] = context.ToolManager.tools;
        context.unregisterFunctionTool('captured');
        await expect(captured.invoke({})).resolves.toBe(raw);
        await expect(captured.shouldRegister()).resolves.toBe(false);
        expect(captured.toFunctionOpenAI().function.name).toBe('captured');
        await expect(context.ToolManager.saveFunctionToolInvocations([])).resolves.toBeUndefined();
        await expect(context.ToolManager.saveFunctionToolInvocations(null)).resolves.toBeUndefined();
        context.registerFunctionTool('lookup', definition.description, definition.parameters, action);
        expect(context.ToolManager.getDisplayName('lookup')).toBe('lookup');
        expect(context.ToolManager.RECURSE_LIMIT).toBe(7);
        expect(context.isToolCallingSupported).toBe(context.ToolManager.isToolCallingSupported);
        expect(context.canPerformToolCalls).toBe(context.ToolManager.canPerformToolCalls);
        expect(context.isToolCallingSupported()).toBe(true);
        expect(context.canPerformToolCalls('normal')).toBe(true);
        expect(context.canPerformToolCalls('impersonate')).toBe(false);
        expect(context.isToolCallingSupported({ ...settings, function_calling: false }, 'test')).toBe(false);
        expect(context.ToolManager.isToolCallingSupported()).toBe(true);
        expect(context.ToolManager.canPerformToolCalls('normal')).toBe(true);
        expect(context.ToolManager.canPerformToolCalls('continue')).toBe(false);
        expect(context.ToolManager.isStealthTool('lookup')).toBe(false);
        await expect(context.ToolManager.formatToolCallMessage('lookup', '{}')).resolves.toBe('Invoking tool: lookup');
        expect(context.ToolManager.hasToolCalls({ responseContent: { parts: [{ functionCall: { name: 'lookup', args: {} } }] } })).toBe(true);
        expect(context.ToolManager.hasToolCalls({ choices: [{ index: 0, message: { tool_calls: [] } }] })).toBe(false);
        const calls = [];
        context.ToolManager.parseToolCalls(calls, { content_block: { type: 'tool_use', id: 'browser-call', name: 'lookup', input: {} } });
        expect(calls[0][0].id).toBe('browser-call'); expect(action).not.toHaveBeenCalled();
        const parts = [{ functionCall: { name: 'lookup', args: { pairs: [['saved']] } } }];
        context.ToolManager.parseToolCalls(calls, { candidates: [{ content: { parts } }] });
        calls[0][1].args.pairs[0][0] = 'draft';
        expect(parts[0].functionCall.args.pairs[0][0]).toBe('saved');
        const request = { messages: ['preserved'] };
        await context.ToolManager.registerFunctionToolsOpenAI(request);
        expect({ ...request, tools: request.tools.map(({ toString, ...tool }) => tool) }).toEqual({ messages: ['preserved'], tools: [{ type: 'function', function: definition }], tool_choice: 'auto' });
        expect(String(request.tools[0])).toContain('<b>lookup</b>');
        const modules = installExtensionCompatibility(globalThis, { unsupported(name) { throw Error(name); }, browserDataEnabled: true, functionTools: registry, assertFunctionTools() {}, isSlashClosure: () => false });
        const commands = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands;
        expect(JSON.parse(await commands['tools-list'].callback({ return: 'object' }))).toEqual([{ type: 'function', function: definition }]);
        expect(action).not.toHaveBeenCalled();
        await expect(commands['tools-invoke'].callback({ parameters: '{"id":"42"}' }, 'lookup')).resolves.toBe('{"found":"42"}');
        expect(action).toHaveBeenCalledTimes(1);
        await expect(context.ToolManager.invokeFunctionTool('lookup', '{"id":"43"}')).resolves.toBe('{"found":"43"}');
        context.unregisterFunctionTool('lookup');
        await expect(context.ToolManager.formatToolCallMessage('lookup', '{}')).resolves.toBe('Invoked unknown tool: lookup');
        await expect(commands['tools-invoke'].callback({ parameters: '{}' }, 'lookup')).rejects.toThrow();
        const missing = await context.ToolManager.invokeFunctionTool('lookup', '{}');
        expect(missing).toBeInstanceOf(Error); expect(missing.cause).toBe('lookup');
        expect(action).toHaveBeenCalledTimes(2);
        context.registerFunctionTool('lookup', definition.description, definition.parameters, action);
        const batch = await context.ToolManager.invokeFunctionTools({ choices: [{ index: 0, message: {
            tool_calls: [{ id: 'direct', signature: 'original', function: { name: 'lookup', arguments: '{"id":"44"}' } }],
            reasoning_details: [{ id: 'direct', type: 'reasoning.text', data: 'first' }, { id: 'direct', type: 'reasoning.encrypted', data: 'later' }],
        } }] });
        expect(batch.invocations).toEqual([{ id: 'direct', name: 'lookup', displayName: 'lookup', parameters: '{"id":"44"}', result: '{"found":"44"}', error: false, signature: 'original', reasoning: null }]);
        expect(window.toastr.info).toHaveBeenCalledWith('Invoking tool: lookup', 'Tool Calling', expect.objectContaining({ escapeHtml: true, timeOut: 0 }));
        expect(toast.remove).toHaveBeenCalledTimes(1);
        context.ToolManager.showToolCallError([Object.assign(Error('<img src=x onerror=run()> & failed'), { cause: 'lookup' })]);
        expect(window.toastr.error).toHaveBeenCalledWith(expect.stringContaining('Click'), 'Tool Calling', expect.objectContaining({ timeOut: 5000 }));
        const errorOptions = window.toastr.error.mock.calls[0][2];
        expect(showDetails).not.toHaveBeenCalled();
        errorOptions.onclick();
        expect(showDetails).toHaveBeenCalledWith('Tool Calling Errors', 'lookup: &lt;img src=x onerror=run()&gt; &amp; failed', expect.any(Object));
        expect(errorToast.remove).toHaveBeenCalledTimes(1);
        context.ToolManager.showToolCallError([Error('Pending')]);
        let entered, finish;
        const started = new Promise(resolve => { entered = resolve; }), completed = new Promise(resolve => { finish = resolve; });
        const next = jest.fn();
        context.registerFunctionTool({ ...definition, name: 'delayed', action: async () => { entered(); await completed; return 'Late'; } });
        context.registerFunctionTool({ ...definition, name: 'next', action: next });
        const pending = context.ToolManager.invokeFunctionTools([[{ function: { name: 'delayed', arguments: '{}' } }, { function: { name: 'next', arguments: '{}' } }]]);
        await started;
        window.dispatchEvent(new window.Event('pagehide'));
        expect(toast.remove).toHaveBeenCalledTimes(2);
        expect(errorToast.remove).toHaveBeenCalledTimes(2);
        errorOptions.onclick();
        expect(showDetails).toHaveBeenCalledTimes(1);
        expect(() => context.ToolManager.showToolCallError([Error('Retired')])).toThrow('owning browser realm');
        expect(() => context.ToolManager.tools).toThrow('owning browser realm');
        await expect(captured.invoke({})).rejects.toThrow('owning browser realm');
        await expect(context.ToolManager.saveFunctionToolInvocations([{}])).rejects.toThrow('owning browser realm');
        await expect(context.ToolManager.saveFunctionToolInvocations([])).resolves.toBeUndefined();
        finish(); await expect(pending).rejects.toThrow('owning browser realm'); expect(next).not.toHaveBeenCalled();
        await expect(context.ToolManager.invokeFunctionTools([[{ function: { name: 'lookup', arguments: '{}' } }]])).rejects.toThrow('owning browser realm');
        expect(action).toHaveBeenCalledTimes(3);
    });

    test.each([null, [], [1, { id: '42' }], 0, false, 'text'].map(value => [value]))('browser ToolManager forwards JSON %p while Slash keeps object validation', async value => {
        const { context } = hostFixture(), action = jest.fn(args => args), formatMessage = jest.fn(args => JSON.stringify(args));
        context.registerFunctionTool({ ...definition, action, formatMessage });
        const json = JSON.stringify(value);
        await expect(context.ToolManager.invokeFunctionTool('lookup', json)).resolves.toBe(typeof value === 'string' ? value : json);
        await expect(context.ToolManager.formatToolCallMessage('lookup', json)).resolves.toBe(json);
        expect(action).toHaveBeenCalledWith(value); expect(formatMessage).toHaveBeenCalledWith(value);
        const { registry, commands } = fixture();
        registry.register({ ...definition, action });
        await expect(commands['tools-invoke'].callback({ parameters: json }, 'lookup')).rejects.toThrow();
        expect(action).toHaveBeenCalledTimes(1);
    });
    test('browser direct ToolManager methods preserve omitted parameters while Slash remains strict', async () => {
        const { context, window } = hostFixture(), action = jest.fn(args => args), formatMessage = jest.fn(args => args);
        context.registerFunctionTool({ ...definition, action, formatMessage });
        await expect(context.ToolManager.invokeFunctionTool('lookup', undefined)).resolves.toBeUndefined();
        await expect(context.ToolManager.formatToolCallMessage('lookup', undefined)).resolves.toBeUndefined();
        const batch = await context.ToolManager.invokeFunctionTools([[{ id: 'omitted', function: { name: 'lookup' } }]]);
        expect(batch.invocations).toEqual([expect.objectContaining({ id: 'omitted', parameters: undefined, result: undefined, error: false })]);
        expect(batch.errors).toEqual([]); expect(window.toastr.info).not.toHaveBeenCalled();
        expect(action).toHaveBeenCalledTimes(2); expect(action).toHaveBeenNthCalledWith(1, undefined); expect(action).toHaveBeenNthCalledWith(2, undefined);
        expect(formatMessage).toHaveBeenCalledTimes(2); expect(formatMessage).toHaveBeenNthCalledWith(1, undefined); expect(formatMessage).toHaveBeenNthCalledWith(2, undefined);
        const { registry, commands } = fixture(); registry.register({ ...definition, action });
        await expect(commands['tools-invoke'].callback({ parameters: undefined }, 'lookup')).rejects.toThrow();
        expect(action).toHaveBeenCalledTimes(2);
    });

    test.each([
        ['no return', undefined], ['function', () => 'not invoked'], ['symbol', Symbol('result')],
        ['toJSON returning undefined', { toJSON() {} }],
    ])('browser source %s results stay undefined through direct, bulk and captured invocation while Slash rejects', async (_label, value) => {
        const { context, toast } = hostFixture(), action = jest.fn(async () => value);
        context.registerFunctionTool({ ...definition, action });
        const invoke = context.ToolManager.invokeFunctionTool, invokeBatch = context.ToolManager.invokeFunctionTools;
        const [captured] = context.ToolManager.tools;
        await expect(invoke('lookup', '{}')).resolves.toBeUndefined();
        const batch = await invokeBatch([[{ id: 'empty', function: { name: 'lookup', arguments: '{}' } }]]);
        expect(batch.invocations).toEqual([{ id: 'empty', displayName: 'lookup', name: 'lookup', parameters: '{}', result: undefined, error: false, signature: null, reasoning: null }]);
        expect(Object.hasOwn(batch.invocations[0], 'result')).toBe(true);
        expect(batch.errors).toEqual([]); expect(batch.stealthCalls).toEqual([]); expect(toast.remove).toHaveBeenCalledTimes(1);
        context.unregisterFunctionTool('lookup');
        await expect(captured.invoke({})).resolves.toBe(value);
        const { registry, commands } = fixture();
        registry.register({ ...definition, action });
        await expect(commands['tools-invoke'].callback({ parameters: '{}' }, 'lookup')).rejects.toThrow('must return JSON or text');
        expect(action).toHaveBeenCalledTimes(4);
    });

    test.each([undefined, null])('browser formatter returning %p suppresses progress without skipping its action', async value => {
        const { context, window, toast } = hostFixture(), action = jest.fn(() => 'Found');
        context.registerFunctionTool({ ...definition, action, formatMessage: async () => value });
        await expect(context.ToolManager.formatToolCallMessage('lookup', '{}')).resolves.toBe(value);
        const batch = await context.ToolManager.invokeFunctionTools([[{ id: 'quiet-progress', function: { name: 'lookup', arguments: '{}' } }]]);
        expect(batch.invocations).toEqual([expect.objectContaining({ id: 'quiet-progress', result: 'Found', error: false })]);
        expect(batch.errors).toEqual([]); expect(window.toastr.info).not.toHaveBeenCalled(); expect(toast.remove).not.toHaveBeenCalled(); expect(action).toHaveBeenCalledTimes(1);
    });

    test.each([undefined, null, 0, '', 1, 'false', {}, [], new Boolean(false)])('public browser catalog uses source predicate truthiness without executing: %p', async enabled => {
        const { context } = hostFixture();
        const shouldRegister = jest.fn(async () => enabled), action = jest.fn();
        context.registerFunctionTool({ ...definition, action, shouldRegister });
        const data = { tools: ['retained'], tool_choice: 'required' };
        await context.ToolManager.registerFunctionToolsOpenAI(data);
        expect(enabled ? { ...data, tools: data.tools.map(({ toString, ...tool }) => tool) } : data).toEqual(enabled ? { tools: [{ type: 'function', function: definition }], tool_choice: 'auto' } : { tools: ['retained'], tool_choice: 'required' });
        expect(shouldRegister).toHaveBeenCalledTimes(1); expect(action).not.toHaveBeenCalled();
    });

    test.each(['pagehide', 'freeze', 'parent'])('retired %s owner fences direct queries, mutations and callback starts', async retirement => {
        const { window, context, registry } = hostFixture();
        const action = jest.fn(), formatMessage = jest.fn(), shouldRegister = jest.fn(() => true);
        context.registerFunctionTool({ ...definition, action, formatMessage, shouldRegister });
        const manager = context.ToolManager, [captured] = manager.tools;
        if (retirement === 'parent') window.parent = {};
        else window.dispatchEvent(new window.Event(retirement));
        const calls = [], signatures = {}, request = { tools: ['original'], tool_choice: 'required' };
        for (const query of [
            () => context.registerFunctionTool({ ...definition, action: jest.fn() }),
            () => context.unregisterFunctionTool('lookup'),
            () => manager.isToolCallingSupported(), () => manager.canPerformToolCalls('normal'),
            () => context.isToolCallingSupported(), () => context.canPerformToolCalls('normal'),
            () => manager.initToolSlashCommands(),
            () => manager.getDisplayName('lookup'), () => manager.isStealthTool('lookup'),
            () => manager.hasToolCalls({}), () => manager.parseToolCalls(calls, { content_block: { type: 'tool_use', id: 'stale', name: 'lookup', input: {} } }, signatures),
            () => captured.toFunctionOpenAI(),
        ]) expect(query).toThrow('owning browser realm');
        for (const operation of [
            () => manager.invokeFunctionTool('lookup', '{}'), () => manager.formatToolCallMessage('lookup', '{}'),
            () => manager.registerFunctionToolsOpenAI(request),
            () => captured.invoke({}), () => captured.formatMessage({}), () => captured.shouldRegister(),
        ]) await expect(operation()).rejects.toThrow('owning browser realm');
        expect(calls).toEqual([]); expect(signatures).toEqual({});
        expect(request).toEqual({ tools: ['original'], tool_choice: 'required' });
        expect(registry.list()).toEqual([{ type: 'function', function: definition }]);
        expect(action).not.toHaveBeenCalled(); expect(formatMessage).not.toHaveBeenCalled(); expect(shouldRegister).not.toHaveBeenCalled();
    });

    test.each(['action', 'formatter', 'predicate', 'captured-action', 'captured-formatter', 'captured-predicate'])('retirement during %s rejects late output and prevents subsequent predicates', async phase => {
        const { window, context } = hostFixture();
        let enter, finish;
        const entered = new Promise(resolve => { enter = resolve; }), pending = new Promise(resolve => { finish = resolve; });
        const callback = jest.fn(async () => { enter(); await pending; return phase.endsWith('predicate') ? true : 'Late'; });
        const next = jest.fn(() => true);
        context.registerFunctionTool({ ...definition,
            action: phase.endsWith('action') ? callback : jest.fn(),
            formatMessage: phase.endsWith('formatter') ? callback : undefined,
            shouldRegister: phase.endsWith('predicate') ? callback : undefined });
        context.registerFunctionTool({ ...definition, name: 'next', action: jest.fn(), shouldRegister: next });
        const manager = context.ToolManager, [captured] = manager.tools;
        const request = { tools: ['original'], tool_choice: 'required' };
        const operations = {
            action: () => manager.invokeFunctionTool('lookup', '{}'), formatter: () => manager.formatToolCallMessage('lookup', '{}'),
            predicate: () => manager.registerFunctionToolsOpenAI(request),
            'captured-action': () => captured.invoke({}), 'captured-formatter': () => captured.formatMessage({}), 'captured-predicate': () => captured.shouldRegister(),
        };
        const result = operations[phase]();
        await entered;
        window.dispatchEvent(new window.Event('pagehide'));
        finish();
        await expect(result).rejects.toThrow('owning browser realm');
        expect(callback).toHaveBeenCalledTimes(1); expect(next).not.toHaveBeenCalled();
        expect(request).toEqual({ tools: ['original'], tool_choice: 'required' });
    });

    test('listing and explicit invocation include ineligible tools without evaluating eligibility or formatting', async () => {
        const { registry, commands } = fixture();
        const shouldRegister = jest.fn(() => false), formatMessage = jest.fn(() => 'Formatted'), action = jest.fn(args => ({ found: args.id }));
        registry.register({ ...definition, shouldRegister, formatMessage, action });
        const listed = JSON.parse(await commands['tools-list'].callback({ return: 'object' }));
        expect(listed).toEqual([{ type: 'function', function: definition }]);
        await expect(commands['tool-invoke'].callback({ parameters: '{"id":"42"}' }, 'lookup')).resolves.toBe('{"found":"42"}');
        expect(action).toHaveBeenCalledTimes(1); expect(action).toHaveBeenCalledWith({ id: '42' });
        expect(shouldRegister).not.toHaveBeenCalled(); expect(formatMessage).not.toHaveBeenCalled();
        await commands['tool-unregister'].callback({}, 'lookup');
        expect(JSON.parse(await commands['tool-list'].callback({ return: 'object' }))).toEqual([]);
        await expect(commands['tools-invoke'].callback({ parameters: '{}' }, 'lookup')).rejects.toThrow();
        expect(action).toHaveBeenCalledTimes(1);
    });

    test('browser source unregister preserves the source no-op behavior for unknown names', async () => {
        const { context } = hostFixture(), action = jest.fn(() => 'Found');
        context.registerFunctionTool({ ...definition, action });
        for (const name of ['missing', 'not a valid name', 'x'.repeat(65), undefined, null, {}]) expect(() => context.unregisterFunctionTool(name)).not.toThrow();
        await expect(context.ToolManager.invokeFunctionTool('lookup', '{}')).resolves.toBe('Found');
        expect(action).toHaveBeenCalledTimes(1);
    });

    test.each([false, true])('missing data or owner authority cannot list, mutate or execute (data=%s)', async data => {
        const { registry, commands, state } = fixture({ data, active: !data });
        const action = jest.fn(() => 'Found');
        registry.register({ ...definition, action });
        for (const [name, args, value] of [['tools-list', { return: 'object' }, ''], ['tools-invoke', { parameters: '{}' }, 'lookup'], ['tools-unregister', {}, 'lookup']]) {
            await expect(Promise.resolve().then(() => commands[name].callback(args, value))).rejects.toThrow();
        }
        expect(registry.list()).toHaveLength(1); expect(action).not.toHaveBeenCalled();
        state.active = true;
    });

    test('pre-cancelled explicit invocation cannot execute and cancelled completion is not retried', async () => {
        const { registry, commands } = fixture();
        const signal = { aborted: true }, args = { parameters: '{}', _abortController: { signal } };
        const action = jest.fn(() => { signal.aborted = true; return 'Too late'; });
        registry.register({ ...definition, action });
        await expect(commands['tools-invoke'].callback(args, 'lookup')).rejects.toThrow();
        expect(action).not.toHaveBeenCalled();
        signal.aborted = false;
        await expect(commands['tools-invoke'].callback(args, 'lookup')).rejects.toThrow(/execution cancelled/);
        expect(action).toHaveBeenCalledTimes(1);
    });

    test('owner loss during an explicit Slash action rejects its late result without replay', async () => {
        const { registry, commands, state } = fixture();
        let enter, finish;
        const entered = new Promise(resolve => { enter = resolve; }), waiting = new Promise(resolve => { finish = resolve; });
        const action = jest.fn(async () => { enter(); await waiting; return 'Late'; });
        registry.register({ ...definition, action });
        const pending = commands['tools-invoke'].callback({ parameters: '{}' }, 'lookup');
        await entered;
        state.active = false; finish();
        await expect(pending).rejects.toThrow('Slash owner stopped');
        expect(action).toHaveBeenCalledTimes(1);
    });

    test('invalid explicit parameters reject before the action', async () => {
        const { registry, commands } = fixture(), action = jest.fn(() => 'Found');
        registry.register({ ...definition, action });
        for (const parameters of ['{', '[]', 'null', '1']) await expect(commands['tools-invoke'].callback({ parameters }, 'lookup')).rejects.toThrow();
        expect(action).not.toHaveBeenCalled();
    });

    test('non-closure registration cannot overwrite an existing callback', async () => {
        const { registry, commands } = fixture(), action = jest.fn(() => 'Original');
        registry.register({ ...definition, action });
        await expect(Promise.resolve().then(() => commands['tools-register'].callback({ ...definition, parameters: '{}' }, 'not a closure'))).rejects.toThrow();
        await expect(commands['tools-invoke'].callback({ parameters: '{}' }, 'lookup')).resolves.toBe('Original');
        expect(action).toHaveBeenCalledTimes(1);
    });
});
