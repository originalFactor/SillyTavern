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
const { installBrowserChat: compiledInstaller } = load('tavern-helper-browser-chat-bootstrap');
// The browser receives only this function's source, never its module closure.
const installBrowserChat = new Function(`return (${compiledInstaller.toString()});`)();
const modernNames = ['setChatMessages', 'createChatMessages', 'deleteChatMessages', 'rotateChatMessages'];
const mutationNames = ['importRawChat', 'setChatMessage', ...modernNames];
function fixture({ enabled = true, request: suppliedRequest, window: suppliedWindow, helper } = {}) {
    const listeners = new Map();
    const legacy = jest.fn(() => { throw new Error('Legacy source chat writes must not run.'); });
    const original = helper ?? Object.fromEntries([...mutationNames, 'saveChat'].map(name => [name, legacy]));
    const window = suppliedWindow ?? { TavernHelper: original };
    window.addEventListener = (name, callback) => {
        const callbacks = listeners.get(name) ?? [];
        callbacks.push(callback);
        listeners.set(name, callbacks);
    };
    const request = jest.fn(suppliedRequest ?? (async () => ({ fresh: true, requiresReview: false })));
    const host = { enabled, request };
    const adapter = installBrowserChat(window, host);
    return { window, helper: window.TavernHelper, request, host, adapter, legacy,
        lifecycle: name => { for (const callback of listeners.get(name) ?? []) callback(); } };
}
function deferred() {
    return Promise.withResolvers();
}
const jsonArgs = view => JSON.parse(JSON.stringify(view.request.mock.calls[0][1]));

const signatures = [
    ['setChatMessage', ['{{user}} source macro', -1, { swipe_id: 'current', refresh: 'display_and_render_current' }], 'chat.set-legacy'],
    ['setChatMessage', [{ message: 'one', data: { nested: [true, null] }, ignored: { source: 'ignores this' } }, 0, { swipe_id: 2, refresh: 'display_current' }], 'chat.set-legacy'],
    ['setChatMessage', [{ data: {} }, 1, { refresh: 'none' }], 'chat.set-legacy'],
    ['setChatMessage', [{}, 1, { refresh: 'all' }], 'chat.set-legacy'],
    ['setChatMessages', [[{ message_id: -1, name: 'Renamed', role: 'assistant', is_hidden: false, message: '{{user}} literal', data: { retained: true }, extra: { opaque: ['value'] } }], { refresh: 'all' }], 'chat.set'],
    ['setChatMessages', [[{ message_id: 0, swipe_id: 1, swipes: ['one', 'two'], swipes_data: [{}, { count: 2 }], swipes_info: [{}, { title: 'kept' }] }], { refresh: 'none' }], 'chat.set'],
    ['createChatMessages', [[{ role: 'user', message: '<script>literal</script>', name: 'User', is_hidden: true, data: {}, extra: {} }], { insert_at: -1, refresh: 'none' }], 'chat.create'],
    ['createChatMessages', [[{ role: 'assistant', message: 'new' }], { insert_before: 'end', refresh: 'affected' }], 'chat.create'],
    ['createChatMessages', [[{ role: 'system', message: 'new' }], { insert_at: 'end', insert_before: 2 }], 'chat.create'],
    ['deleteChatMessages', [[0, -1, 0, 999], { refresh: 'all' }], 'chat.delete'],
    ['rotateChatMessages', [-2, 1, 5, { refresh: 'none' }], 'chat.rotate'],
];

describe('serialized browser chat mutation facade', () => {
    test.each(signatures)('%s forwards its public arguments to %s and resolves void', async (method, parameters, operation) => {
        const view = fixture();
        await expect(view.helper[method](...parameters)).resolves.toBeUndefined();
        const expected = method === 'setChatMessage' ? { fieldValues: parameters[0], messageId: parameters[1], options: parameters[2] }
            : method === 'deleteChatMessages' ? { messageIds: parameters[0], options: parameters[1] }
                : method === 'rotateChatMessages' ? { begin: parameters[0], middle: parameters[1], end: parameters[2], options: parameters[3] }
                    : { messages: parameters[0], options: parameters[1] };
        expect(view.request).toHaveBeenCalledTimes(1);
        expect(view.request.mock.calls[0][0]).toBe(operation);
        expect(jsonArgs(view)).toEqual(expected);
        expect(view.legacy).not.toHaveBeenCalled();
    });

    test('imports the source two-string signature without returning a successful Response or continuing after publication', async () => {
        const view = fixture({ request: async () => ({ fresh: true, requiresReview: true }) });
        const content = '{"chat_metadata":{}}\n{"mes":"{{user}} stays literal"}';
        const continued = jest.fn();
        await expect(view.helper.importRawChat('archive.jsonl', content).then(continued)).rejects.toThrow('requires new approval');
        expect(view.request.mock.calls[0][0]).toBe('chat.import');
        expect(jsonArgs(view)).toEqual({ name: 'archive.jsonl', content });
        expect(continued).not.toHaveBeenCalled();
        expect(view.legacy).not.toHaveBeenCalled();
        await expect(view.helper.deleteChatMessages([])).rejects.toThrow('requires new approval');
    });

    test('a no-publication import receipt cannot fabricate the source Response or keep the realm active', async () => {
        const view = fixture();
        await expect(view.helper.importRawChat('archive', '{"chat_metadata":{}}')).rejects.toThrow('requires new approval');
        await expect(view.helper.importRawChat('archive', '{"chat_metadata":{}}')).rejects.toThrow('requires new approval');
        expect(view.request).toHaveBeenCalledTimes(1);
    });

    test('bounds raw import strings without coercion or dispatch and keeps local failures recoverable', async () => {
        const view = fixture(), coerced = jest.fn();
        const nonstring = { toString: coerced, toJSON: coerced };
        await expect(view.helper.importRawChat(nonstring, '{}')).rejects.toThrow();
        await expect(view.helper.importRawChat('archive', nonstring)).rejects.toThrow();
        await expect(view.helper.importRawChat('archive', 'x'.repeat(8 * 1024 * 1024))).rejects.toThrow('8 MiB');
        await expect(view.helper.importRawChat('archive', '雪'.repeat(3 * 1024 * 1024))).rejects.toThrow('8 MiB');
        await expect(view.helper.importRawChat('archive', '\u0000'.repeat(2 * 1024 * 1024))).rejects.toThrow('8 MiB');
        expect(coerced).not.toHaveBeenCalled(); expect(view.request).not.toHaveBeenCalled();
        await expect(view.helper.deleteChatMessages([])).resolves.toBeUndefined();
    });

    test.each([
        ['setChatMessage', ['text', -1], { fieldValues: 'text', messageId: -1 }],
        ['setChatMessage', [{ message: undefined, data: undefined, ignored: undefined }, 0, undefined], { fieldValues: {}, messageId: 0 }],
        ['setChatMessage', [{}, 0, { swipe_id: undefined, refresh: undefined }], { fieldValues: {}, messageId: 0, options: {} }],
        ['setChatMessages', [[]], { messages: [] }],
        ['createChatMessages', [[]], { messages: [] }],
        ['deleteChatMessages', [[]], { messageIds: [] }],
        ['rotateChatMessages', [0, 1, 2], { begin: 0, middle: 1, end: 2 }],
    ])('leaves omitted %s options omitted for native defaults', async (method, parameters, expected) => {
        const view = fixture();
        await expect(view.helper[method](...parameters)).resolves.toBeUndefined();
        expect(jsonArgs(view)).toEqual(expected);
    });

    test.each(['disabled', 'disposed', 'pagehide', 'freeze'])('%s rejects before touching caller data or getters', async state => {
        const view = fixture({ enabled: state !== 'disabled' });
        if (state === 'disposed') view.adapter.dispose();
        if (state === 'pagehide' || state === 'freeze') view.lifecycle(state);
        const touched = jest.fn(() => { throw new Error('Caller data was read.'); });
        const input = new Proxy({}, { get: touched, getPrototypeOf: touched, ownKeys: touched, getOwnPropertyDescriptor: touched });
        for (const method of mutationNames) await expect(view.helper[method](input, input, input, input)).rejects.toThrow('requires new approval');
        expect(touched).not.toHaveBeenCalled();
        expect(view.request).not.toHaveBeenCalled();
        expect(view.legacy).not.toHaveBeenCalled();
    });

    test('chains prior accessors for initial and replacement helpers without reading unrelated exports', async () => {
        const window = {};
        const preserved = ['generate', 'getCharacter', 'executeSlashCommandsWithOptions', 'replacePreset', 'replacePersona'];
        const previousInstallers = preserved.map(name => {
            const previous = Object.getOwnPropertyDescriptor(window, 'TavernHelper');
            let helper = previous?.get?.call(window);
            const method = jest.fn();
            const decorate = value => { if (value && typeof value === 'object') Object.defineProperty(value, name, { value: method, configurable: true }); return value; };
            helper = decorate(helper);
            Object.defineProperty(window, 'TavernHelper', { configurable: true, enumerable: true, get: () => helper, set: value => {
                previous?.set?.call(window, value);
                helper = decorate(previous?.get ? previous.get.call(window) : value);
            } });
            return [name, method];
        });
        const untouchedGetter = jest.fn(() => { throw new Error('Unrelated export was read.'); });
        const sourceLegacy = jest.fn();
        const initial = { retained: true, setChatMessage: sourceLegacy };
        Object.defineProperty(initial, 'unrelated', { configurable: true, get: untouchedGetter });
        window.TavernHelper = initial;
        const view = fixture({ window });
        expect(view.helper).toBe(initial);
        const replacement = { retained: 'replacement' };
        window.TavernHelper = replacement;
        for (const candidate of [initial, replacement]) {
            for (const [name, method] of previousInstallers) expect(candidate[name]).toBe(method);
            for (const name of mutationNames) expect(typeof candidate[name]).toBe('function');
        }
        await replacement.setChatMessage('text', 0);
        expect(sourceLegacy).not.toHaveBeenCalled();
        expect(Object.getOwnPropertyDescriptor(initial, 'unrelated').get).toBe(untouchedGetter);
        expect(untouchedGetter).not.toHaveBeenCalled();
        view.adapter.dispose();
        window.TavernHelper = {};
        for (const name of mutationNames) await expect(window.TavernHelper[name]()).rejects.toThrow('requires new approval');
        expect(view.request).toHaveBeenCalledTimes(1);
    });

    test('installs on a helper assigned after source facade initialization', async () => {
        const view = fixture({ window: {} });
        view.window.TavernHelper = { readOnlyExport: 42 };
        await view.window.TavernHelper.rotateChatMessages(0, 0, 0);
        expect(view.window.TavernHelper.readOnlyExport).toBe(42);
        expect(view.request.mock.calls[0][0]).toBe('chat.rotate');
    });

    test('detaches supported JSON, preserves dangerous-looking own keys and omits undefined object properties', async () => {
        const input = JSON.parse('{"message_id":0,"data":{"__proto__":{"retained":true},"constructor":"data","nested":[null,true,1.5,"雪😀\\ud800"]}}');
        input.data.omitted = undefined;
        input.data.toJSON = undefined;
        const view = fixture();
        const writing = view.helper.setChatMessages([input], { refresh: undefined });
        input.data.nested[0] = 'changed after call';
        input.data.__proto__.retained = false;
        await expect(writing).resolves.toBeUndefined();
        expect(jsonArgs(view)).toEqual({ messages: [{ message_id: 0, data: JSON.parse('{"__proto__":{"retained":true},"constructor":"data","nested":[null,true,1.5,"雪😀\\ud800"]}') }], options: {} });
        expect(view.request.mock.calls[0][1].messages).not.toBe(input);
    });

    test('detaches legacy data and ignored fields while omitting undefined properties', async () => {
        const fields = JSON.parse('{"message":"{{user}}","data":{"__proto__":{"retained":true},"nested":[null,true]},"ignored":{"nested":["before"]}}');
        fields.omitted = undefined;
        fields.data.omitted = undefined;
        const options = { swipe_id: 0, refresh: undefined };
        const view = fixture();
        const writing = view.helper.setChatMessage(fields, -1, options);
        fields.data.nested[0] = 'after';
        fields.data.__proto__.retained = false;
        fields.ignored.nested[0] = 'after';
        options.swipe_id = 2;
        await expect(writing).resolves.toBeUndefined();
        expect(jsonArgs(view)).toEqual({ fieldValues: JSON.parse('{"message":"{{user}}","data":{"__proto__":{"retained":true},"nested":[null,true]},"ignored":{"nested":["before"]}}'), messageId: -1, options: { swipe_id: 0 } });
        const sent = view.request.mock.calls[0][1];
        expect(sent.fieldValues).not.toBe(fields);
        expect(sent.fieldValues.data).not.toBe(fields.data);
        expect(sent.fieldValues.ignored.nested).not.toBe(fields.ignored.nested);
    });

    test('accounts for the entire legacy envelope including source-ignored fields', async () => {
        const view = fixture();
        const half = 'x'.repeat(4 * 1024 * 1024);
        await expect(view.helper.setChatMessage({ message: half, ignored: half }, 0)).rejects.toThrow('8 MiB');
        await expect(view.helper.setChatMessage('x'.repeat(8 * 1024 * 1024), 0)).rejects.toThrow('8 MiB');
        expect(view.request).not.toHaveBeenCalled();
        await expect(view.helper.setChatMessage({}, 999)).resolves.toBeUndefined();
    });

    test('accepts ordinary cross-realm and null-prototype JSON without invoking prototypes', async () => {
        const messages = vm.runInNewContext('[{message_id:0,data:{text:"foreign",items:[true,null]}}]');
        const view = fixture();
        await view.helper.setChatMessages(messages);
        await view.helper.setChatMessages([{ message_id: 0, data: Object.assign(Object.create(null), { text: 'null prototype' }) }]);
        await view.helper.setChatMessage(vm.runInNewContext('({message:"foreign",data:{items:[true,null]},ignored:{retained:true}})'), -1);
        await view.helper.setChatMessage(Object.assign(Object.create(null), { data: Object.assign(Object.create(null), { text: 'null prototype' }) }), 0);
        expect(JSON.parse(JSON.stringify(view.request.mock.calls.map(([, args]) => args)))).toEqual([
            { messages: [{ message_id: 0, data: { text: 'foreign', items: [true, null] } }] },
            { messages: [{ message_id: 0, data: { text: 'null prototype' } }] },
            { fieldValues: { message: 'foreign', data: { items: [true, null] }, ignored: { retained: true } }, messageId: -1 },
            { fieldValues: { data: { text: 'null prototype' } }, messageId: 0 },
        ]);
    });

    test('never calls own or prototype toJSON, accessors, constructors or iterators', async () => {
        const view = fixture();
        const executed = jest.fn(() => { throw new Error('Caller code executed.'); });
        const accessor = Object.defineProperty({}, 'nested', { enumerable: true, get: executed });
        const prototype = Object.create(null, { constructor: { get: executed } });
        const cases = [
            { toJSON: executed }, accessor, Object.create(prototype),
            Object.assign([], { toJSON: executed }),
            { nested: Object.defineProperty({}, 'toJSON', { get: executed }) },
        ];
        for (const data of cases) {
            await expect(view.helper.setChatMessages([{ message_id: 0, data }])).rejects.toThrow();
            await expect(view.helper.setChatMessage({ data }, 0)).rejects.toThrow();
            await expect(view.helper.setChatMessage({ ignored: data }, 0)).rejects.toThrow();
        }
        expect(executed).not.toHaveBeenCalled();
        expect(view.request).not.toHaveBeenCalled();
        await expect(view.helper.deleteChatMessages([])).resolves.toBeUndefined();
    });

    test.each(['modern', 'legacy data', 'legacy ignored'])('%s nested reflection-triggered retirement is checked before dispatch or further data inspection', async kind => {
        const view = fixture();
        const nextGetter = jest.fn(() => { throw new Error('Retired caller getter executed.'); });
        const nested = new Proxy({}, { getPrototypeOf() { view.adapter.dispose(); return Object.prototype; }, ownKeys: nextGetter });
        const writing = kind === 'modern' ? view.helper.setChatMessages([{ message_id: 0, data: { nested } }])
            : view.helper.setChatMessage(kind === 'legacy data' ? { data: { nested } } : { ignored: { nested } }, 0);
        await expect(writing).rejects.toThrow('requires new approval');
        expect(nextGetter).not.toHaveBeenCalled();
        expect(view.request).not.toHaveBeenCalled();
        await expect(view.helper.deleteChatMessages([])).rejects.toThrow('requires new approval');
    });

    test.each([
        ['cycle', () => { const value = {}; value.self = value; return value; }],
        ['nonplain date', () => new Date()],
        ['nonplain class', () => new (class Data { value = 1; })()],
        ['sparse array', () => ({ nested: Array(2) })],
        ['extra array property', () => ({ nested: Object.assign([], { extra: 1 }) })],
        ['hidden property', () => Object.defineProperty({}, 'secret', { value: true })],
        ['symbol property', () => ({ [Symbol('key')]: true })],
        ['undefined array entry', () => ({ nested: [undefined] })],
        ['function', () => ({ nested() {} })],
        ['bigint', () => ({ value: 1n })],
        ['nonfinite number', () => ({ value: Infinity })],
        ['negative zero', () => ({ value: -0 })],
        ['deep JSON', () => { let value = {}; for (let depth = 0; depth < 97; depth++) value = { value }; return value; }],
        ['oversized ASCII JSON', () => ({ value: 'x'.repeat(8 * 1024 * 1024) })],
        ['oversized UTF-8 JSON', () => ({ value: '雪'.repeat(3 * 1024 * 1024) })],
        ['oversized escaped JSON', () => ({ value: '\u0000'.repeat(2 * 1024 * 1024) })],
    ])('rejects %s locally without retiring a valid realm', async (_name, makeData) => {
        const view = fixture();
        await expect(view.helper.setChatMessages([{ message_id: 0, data: makeData() }])).rejects.toThrow();
        await expect(view.helper.setChatMessage({ data: makeData() }, 0)).rejects.toThrow();
        await expect(view.helper.setChatMessage({ ignored: makeData() }, 0)).rejects.toThrow();
        expect(view.request).not.toHaveBeenCalled();
        await expect(view.helper.deleteChatMessages([])).resolves.toBeUndefined();
        expect(view.request).toHaveBeenCalledTimes(1);
    });

    test.each([
        ['importRawChat', []], ['importRawChat', ['archive']], ['importRawChat', [null, '{}']],
        ['importRawChat', [1, '{}']], ['importRawChat', ['archive', {}]], ['importRawChat', ['archive', new String('{}')]],
        ['setChatMessage', [undefined, 0]], ['setChatMessage', [null, 0]], ['setChatMessage', [[], 0]],
        ['setChatMessage', [true, 0]], ['setChatMessage', [{ message: null }, 0]], ['setChatMessage', [{ message: 1 }, 0]],
        ['setChatMessage', [{ data: null }, 0]], ['setChatMessage', [{ data: [] }, 0]], ['setChatMessage', [{ data: 'text' }, 0]],
        ['setChatMessage', [{}, undefined]], ['setChatMessage', [{}, '0']], ['setChatMessage', [{}, 0.5]],
        ['setChatMessage', [{}, Number.MAX_SAFE_INTEGER + 1]], ['setChatMessage', [{}, 0, null]], ['setChatMessage', [{}, 0, []]],
        ['setChatMessage', [{}, 0, { swipe_id: -1 }]], ['setChatMessage', [{}, 0, { swipe_id: 1.5 }]],
        ['setChatMessage', [{}, 0, { swipe_id: Number.MAX_SAFE_INTEGER + 1 }]], ['setChatMessage', [{}, 0, { swipe_id: '1' }]],
        ['setChatMessage', [{}, 0, { swipe_id: null }]], ['setChatMessage', [{}, 0, { refresh: null }]],
        ['setChatMessage', [{}, 0, { refresh: 'affected' }]], ['setChatMessage', [{}, 0, { unknown: true }]],
        ['setChatMessages', [null]], ['setChatMessages', [[{}]]], ['setChatMessages', [[{ message_id: 0, name: 2 }]]],
        ['setChatMessages', [[{ message_id: 0, role: 'unknown' }]]], ['setChatMessages', [[{ message_id: 0, is_hidden: 'yes' }]]],
        ['setChatMessages', [[{ message_id: 0, swipes: [1] }]]], ['setChatMessages', [[{ message_id: 0, data: [] }]]],
        ['setChatMessages', [[{ message_id: 0, unknown: true }]]],
        ['createChatMessages', [[{ role: 'assistant' }]]], ['createChatMessages', [[{ message: 'text' }]]],
        ['deleteChatMessages', [['1']]], ['deleteChatMessages', [[Number.MAX_SAFE_INTEGER + 1]]],
        ['rotateChatMessages', [0, 0.5, 2]], ['rotateChatMessages', [0, 1]],
        ['setChatMessages', [[], { refresh: 'display_current' }]], ['deleteChatMessages', [[], { insert_at: 0 }]],
        ['createChatMessages', [[], { insert_before: 'current' }]], ['createChatMessages', [[], { insert_at: 1.1 }]],
    ])('rejects invalid %s input before transport and stays active', async (method, parameters) => {
        const view = fixture();
        await expect(view.helper[method](...parameters)).rejects.toThrow();
        expect(view.request).not.toHaveBeenCalled();
        await expect(view.helper.deleteChatMessages([])).resolves.toBeUndefined();
    });

    test.each(['modern', 'legacy', 'import'])('%s holds the shared mutation lock before inspecting competing input and never queues or replays', async kind => {
        const result = deferred();
        const view = fixture({ request: () => result.promise });
        const first = kind === 'import' ? view.helper.importRawChat('archive', '{"chat_metadata":{}}') : kind === 'modern' ? view.helper.deleteChatMessages([0]) : view.helper.setChatMessage('one attempt', 0);
        const getter = jest.fn();
        const input = new Proxy({}, { getPrototypeOf: getter });
        await expect(view.helper.setChatMessages(input)).rejects.toThrow('already pending');
        await expect(view.helper.setChatMessage(input, input, input)).rejects.toThrow('already pending');
        await expect(view.helper.importRawChat(input, input)).rejects.toThrow('already pending');
        expect(getter).not.toHaveBeenCalled();
        expect(view.request).toHaveBeenCalledTimes(1);
        result.resolve({ fresh: true, requiresReview: false });
        if (kind === 'import') {
            await expect(first).rejects.toThrow('requires new approval');
            await expect(view.helper.deleteChatMessages([])).rejects.toThrow('requires new approval');
            expect(view.request).toHaveBeenCalledTimes(1);
        } else {
            await expect(first).resolves.toBeUndefined();
            await expect(view.helper.deleteChatMessages([])).resolves.toBeUndefined();
            expect(view.request).toHaveBeenCalledTimes(2);
        }
    });

    test.each(['pagehide', 'freeze', 'dispose'].flatMap(lifecycle => ['modern', 'legacy', 'import'].map(kind => [lifecycle, kind])))('%s rejects an in-flight %s mutation and late completion cannot revive access', async (lifecycle, kind) => {
        const result = deferred();
        const view = fixture({ request: () => result.promise });
        const writing = kind === 'import' ? view.helper.importRawChat('archive', '{"chat_metadata":{}}') : kind === 'modern' ? view.helper.createChatMessages([{ role: 'user', message: 'one attempt' }]) : view.helper.setChatMessage('one attempt', 0);
        await Promise.resolve();
        expect(view.request).toHaveBeenCalledTimes(1);
        const rejection = expect(writing).rejects.toThrow('requires new approval');
        if (lifecycle === 'dispose') view.adapter.dispose(); else view.lifecycle(lifecycle);
        await rejection;
        result.resolve({ fresh: true, requiresReview: false });
        await Promise.resolve();
        await expect(view.helper.deleteChatMessages([])).rejects.toThrow('requires new approval');
        expect(view.request).toHaveBeenCalledTimes(1);
    });

    test.each(['modern', 'legacy', 'import'])('lifecycle retirement before queued %s transport prevents dispatch', async kind => {
        const view = fixture();
        const writing = kind === 'import' ? view.helper.importRawChat('archive', '{"chat_metadata":{}}') : kind === 'modern' ? view.helper.deleteChatMessages([]) : view.helper.setChatMessage({}, 0);
        view.lifecycle('pagehide');
        await expect(writing).rejects.toThrow('requires new approval');
        expect(view.request).not.toHaveBeenCalled();
    });

    test.each([
        ['transport rejection', () => Promise.reject(new Error('Lost transport'))],
        ['synchronous transport failure', () => { throw new Error('Lost transport'); }],
        ['undefined result', async () => undefined], ['null result', async () => null],
        ['wrapped result', async () => ({ result: { fresh: true, requiresReview: false } })],
        ['nonfresh result', async () => ({ fresh: false, requiresReview: false })],
        ['missing review marker', async () => ({ fresh: true })],
        ['invalid review marker', async () => ({ fresh: true, requiresReview: 'no' })],
        ['extra result fields', async () => ({ fresh: true, requiresReview: false, value: undefined })],
        ['array result', async () => []],
        ['accessor receipt', async () => Object.defineProperty({ requiresReview: false }, 'fresh', { enumerable: true, get() { throw new Error('Receipt getter must not run'); } })],
    ].flatMap(([name, request]) => ['modern', 'legacy', 'import'].map(kind => [name, kind, request])))('%s fences the %s facade after at most one request', async (_name, kind, request) => {
        const view = fixture({ request });
        const writing = kind === 'import' ? view.helper.importRawChat('archive', '{"chat_metadata":{}}') : kind === 'modern' ? view.helper.deleteChatMessages([0]) : view.helper.setChatMessage('one attempt', 0);
        await expect(writing).rejects.toThrow();
        for (const name of mutationNames) await expect(view.helper[name]()).rejects.toThrow('requires new approval');
        expect(view.request).toHaveBeenCalledTimes(1);
    });

    test.each(signatures)('%s rejects verified publication before successful source continuation and retires', async (method, parameters) => {
        const view = fixture({ request: jest.fn().mockResolvedValueOnce({ fresh: true, requiresReview: false }).mockResolvedValueOnce({ fresh: true, requiresReview: true }) });
        await expect(view.helper.setChatMessage({}, 999)).resolves.toBeUndefined();
        const continued = jest.fn();
        const writing = view.helper[method](...parameters).then(continued);
        await expect(writing).rejects.toThrow('requires new approval');
        expect(continued).not.toHaveBeenCalled();
        for (const name of mutationNames) await expect(view.helper[name]()).rejects.toThrow('requires new approval');
        expect(view.request).toHaveBeenCalledTimes(2);
        expect(view.helper.saveChat).toBe(view.legacy);
    });
});

describe('explicit raw chat save boundary', () => {
    test('captures caller rows and metadata before flushing while retaining later canonical variables', async () => {
        const view = fixture(), rows = [{ mes: '{{user}} literal', swipes: ['different raw swipe'], opaque: { kept: true } }];
        const explicit = { retained: { value: 'before flush' } };
        const publish = view.adapter.prepareRawChat(rows, explicit);
        rows[0].mes = 'mutated'; rows[0].opaque.kept = false; explicit.retained.value = 'mutated';
        await expect(publish({ variables: { afterFlush: true }, retained: 'old', untouched: 3 })).resolves.toBeUndefined();
        expect(view.request).toHaveBeenCalledTimes(1);
        expect(view.request.mock.calls[0][0]).toBe('chat.save');
        expect(jsonArgs(view)).toEqual({ messages: [{ mes: '{{user}} literal', swipes: ['different raw swipe'], opaque: { kept: true } }], metadata: { variables: { afterFlush: true }, retained: { value: 'before flush' }, untouched: 3 } });
        expect(view.legacy).not.toHaveBeenCalled();
    });

    test.each([null, {}, [{ chat_metadata: {}, mes: 'header' }], [{ mes: 1 }], [{ mes: 'text', is_user: 'yes' }], [{ mes: 'text', name: 42 }]])('rejects invalid raw rows before dispatch: %j', rows => {
        const view = fixture();
        expect(() => view.adapter.prepareRawChat(rows)).toThrow();
        expect(view.request).not.toHaveBeenCalled();
    });

    test('bounds explicit and post-flush metadata before transport and cannot publish after disposal', () => {
        const view = fixture();
        expect(() => view.adapter.prepareRawChat([{ mes: 'x'.repeat(8 * 1024 * 1024) }])).toThrow('8 MiB');
        const publish = view.adapter.prepareRawChat([{ mes: 'saved' }]);
        expect(() => publish({ metadata: 'x'.repeat(8 * 1024 * 1024) })).toThrow('8 MiB');
        view.adapter.dispose();
        expect(() => publish({})).toThrow('requires new approval');
        expect(view.request).not.toHaveBeenCalled();
    });

    test.each([{ fresh: true, requiresReview: true }, { fresh: false, requiresReview: false }, { fresh: true }])('retires an explicit save without successful continuation for receipt %j', async receipt => {
        const view = fixture({ request: async () => receipt }), continued = jest.fn();
        await expect(view.adapter.prepareRawChat([{ mes: 'new' }])({}).then(continued)).rejects.toThrow();
        expect(continued).not.toHaveBeenCalled();
        expect(() => view.adapter.prepareRawChat([])).toThrow('requires new approval');
        expect(view.request).toHaveBeenCalledTimes(1);
    });
});

describe('detached tool invocation capture boundary', () => {
    const invocation = (fields = {}) => ({ name: 'lookup', parameters: 'false', result: 'null', ...fields });

    test('captures raw strings and opaque JSON synchronously without freezing or changing caller data', () => {
        const view = fixture();
        const opaque = JSON.parse('{"__proto__":{"kept":true},"constructor":"data","nested":[false,null,{"raw":"雪😀"}]}');
        const input = [invocation({ id: 'call-1', displayName: 'Lookup', error: false, signature: 'opaque signature', reasoning: null, opaque }),
            invocation({ id: null, displayName: null, parameters: 'null', result: 'false', error: true })];
        const before = JSON.stringify(input);
        const captured = view.adapter.captureToolInvocations(input);
        expect(JSON.parse(JSON.stringify(captured))).toEqual(JSON.parse(before));
        expect(captured).not.toBe(input);
        expect(captured[0]).not.toBe(input[0]);
        expect(captured[0].opaque).not.toBe(opaque);
        expect(captured[0].opaque.nested).not.toBe(opaque.nested);
        expect(captured.map(record => record.result)).toEqual(['null', 'false']);
        expect(captured[0].opaque.nested.map(value => value)).toEqual([false, null, { raw: '雪😀' }]);
        expect(captured[0].hasOwnProperty('name')).toBe(true);
        expect(Object.getPrototypeOf(captured[0].opaque)).toBe(Object.prototype);
        expect(Object.hasOwn(captured[0].opaque, '__proto__')).toBe(true);
        expect(JSON.stringify(input)).toBe(before);
        for (const value of [input, input[0], opaque, opaque.nested, captured, captured[0], captured[0].opaque, captured[0].opaque.nested]) expect(Object.isFrozen(value)).toBe(false);
        captured[0].result = 'changed by a hook';
        captured[0].opaque.nested[2].raw = 'detached';
        captured[0].opaque.__proto__.kept = false;
        captured[captured.length] = invocation({ name: 'hook-added' });
        expect(JSON.stringify(input)).toBe(before);
        input[0].parameters = 'caller changed';
        opaque.nested[0] = true;
        expect(captured[0].parameters).toBe('false');
        expect(captured[0].opaque.nested[0]).toBe(false);
        expect(captured[2].name).toBe('hook-added');
        expect(view.request).not.toHaveBeenCalled();
        expect(view.legacy).not.toHaveBeenCalled();
    });

    test('accepts foreign and null-prototype records without coercing optional fields', () => {
        const view = fixture();
        const foreign = vm.runInNewContext('[{name:"foreign",parameters:"false",result:"null",signature:null,reasoning:"raw",opaque:{items:[false,null]}}]');
        const captured = view.adapter.captureToolInvocations(foreign);
        expect(JSON.parse(JSON.stringify(captured))).toEqual(JSON.parse(JSON.stringify(foreign)));
        const record = Object.assign(Object.create(null), invocation({ id: '', displayName: '', error: undefined }));
        expect(JSON.parse(JSON.stringify(view.adapter.captureToolInvocations([record])))).toEqual([invocation({ id: '', displayName: '' })]);
        expect(view.request).not.toHaveBeenCalled();
    });

    test.each(['active', 'disabled', 'disposed', 'pagehide', 'freeze'])('%s keeps source empty and nonarray calls as no-ops', state => {
        const view = fixture({ enabled: state !== 'disabled' });
        if (state === 'disposed') view.adapter.dispose();
        if (state === 'pagehide' || state === 'freeze') view.lifecycle(state);
        const touched = jest.fn(() => { throw new Error('Nonarray caller data was inspected.'); });
        const nonarray = new Proxy({}, { get: touched, getPrototypeOf: touched, ownKeys: touched, getOwnPropertyDescriptor: touched });
        const empty = Object.defineProperty([], 'ignored', { get: touched });
        for (const input of [undefined, null, false, 0, 'raw', {}, nonarray, [], empty]) expect(view.adapter.captureToolInvocations(input)).toEqual([]);
        expect(touched).not.toHaveBeenCalled();
        expect(view.request).not.toHaveBeenCalled();
    });

    test.each(['disabled', 'disposed', 'pagehide', 'freeze'])('%s rejects nonempty input before inspecting records', state => {
        const view = fixture({ enabled: state !== 'disabled' });
        if (state === 'disposed') view.adapter.dispose();
        if (state === 'pagehide' || state === 'freeze') view.lifecycle(state);
        const touched = jest.fn(() => { throw new Error('Retired caller data was inspected.'); });
        const record = new Proxy({}, { get: touched, getPrototypeOf: touched, ownKeys: touched, getOwnPropertyDescriptor: touched });
        expect(() => view.adapter.captureToolInvocations([record])).toThrow('requires new approval');
        expect(touched).not.toHaveBeenCalled();
        expect(view.request).not.toHaveBeenCalled();
    });

    test('rejects reflection-triggered retirement before inspecting more caller data', () => {
        const view = fixture();
        const touched = jest.fn(() => { throw new Error('Retired caller data was inspected.'); });
        const opaque = new Proxy({}, { getPrototypeOf() { view.adapter.dispose(); return Object.prototype; }, ownKeys: touched });
        expect(() => view.adapter.captureToolInvocations([invocation({ opaque })])).toThrow('requires new approval');
        expect(touched).not.toHaveBeenCalled();
        expect(() => view.adapter.captureToolInvocations([invocation()])).toThrow('requires new approval');
        expect(view.request).not.toHaveBeenCalled();
    });

    test.each([
        ['null record', () => [null]], ['array record', () => [[]]], ['primitive record', () => [false]],
        ['missing name', () => [{ parameters: '', result: '' }]], ['empty name', () => [invocation({ name: '' })]],
        ['nonstring name', () => [invocation({ name: 1 })]], ['missing parameters', () => [{ name: 'lookup', result: '' }]],
        ['nonstring parameters', () => [invocation({ parameters: false })]], ['missing result', () => [{ name: 'lookup', parameters: '' }]],
        ['nonstring result', () => [invocation({ result: null })]], ['nonstring id', () => [invocation({ id: 1 })]],
        ['nonstring displayName', () => [invocation({ displayName: false })]], ['nonboolean error', () => [invocation({ error: 'false' })]],
        ['sparse outer array', () => Array(1)], ['sparse nested array', () => [invocation({ opaque: Array(1) })]],
        ['extra array property', () => Object.assign([invocation()], { extra: true })],
        ['symbol array property', () => Object.assign([invocation()], { [Symbol('key')]: true })],
        ['symbol record property', () => [invocation({ [Symbol('key')]: true })]],
        ['hidden record property', () => [Object.defineProperty(invocation(), 'hidden', { value: true })]],
        ['cycle', () => { const record = invocation(); record.opaque = record; return [record]; }],
        ['deep JSON', () => { let opaque = {}; for (let depth = 0; depth < 97; depth++) opaque = { opaque }; return [invocation({ opaque })]; }],
        ['nonplain JSON', () => [invocation({ opaque: new Date() })]],
        ['lossy number', () => [invocation({ opaque: -0 })]], ['undefined array entry', () => [invocation({ opaque: [undefined] })]],
    ])('rejects %s locally and leaves capture available', (_name, makeInput) => {
        const view = fixture();
        expect(() => view.adapter.captureToolInvocations(makeInput())).toThrow();
        expect(view.adapter.captureToolInvocations([invocation()])[0].name).toBe('lookup');
        expect(view.request).not.toHaveBeenCalled();
        expect(view.legacy).not.toHaveBeenCalled();
    });

    test('rejects record and array accessors and toJSON without executing them', () => {
        const view = fixture();
        const executed = jest.fn(() => { throw new Error('Caller code executed.'); });
        const inputs = [
            [Object.defineProperty(invocation(), 'name', { enumerable: true, get: executed })],
            Object.defineProperty([], '0', { enumerable: true, get: executed }),
            [invocation({ opaque: Object.defineProperty({}, 'nested', { enumerable: true, get: executed }) })],
            [invocation({ toJSON: executed })],
            Object.assign([invocation()], { toJSON: executed }),
            [invocation({ opaque: Object.defineProperty({}, 'toJSON', { get: executed }) })],
        ];
        for (const input of inputs) expect(() => view.adapter.captureToolInvocations(input)).toThrow();
        expect(executed).not.toHaveBeenCalled();
        expect(view.request).not.toHaveBeenCalled();
    });

    test('bounds count before reading entries and accepts exactly 128 records', () => {
        const view = fixture();
        const executed = jest.fn(() => { throw new Error('Oversized caller entry was inspected.'); });
        const oversized = Array(129);
        Object.defineProperty(oversized, '0', { enumerable: true, get: executed });
        expect(() => view.adapter.captureToolInvocations(oversized)).toThrow('128');
        expect(executed).not.toHaveBeenCalled();
        const captured = view.adapter.captureToolInvocations(Array.from({ length: 128 }, (_, index) => invocation({ id: String(index) })));
        expect(captured[0].id).toBe('0');
        expect(captured[127].id).toBe('127');
        expect(view.request).not.toHaveBeenCalled();
    });

    test.each([
        ['ASCII result', () => [invocation({ result: 'x'.repeat(8 * 1024 * 1024) })]],
        ['UTF-8 result', () => [invocation({ result: '雪'.repeat(3 * 1024 * 1024) })]],
        ['escaped result', () => [invocation({ result: '\u0000'.repeat(2 * 1024 * 1024) })]],
        ['aggregate records', () => { const result = 'x'.repeat(4 * 1024 * 1024); return [invocation({ result }), invocation({ result })]; }],
        ['opaque fields', () => [invocation({ opaque: 'x'.repeat(8 * 1024 * 1024) })]],
    ])('rejects oversized %s against the shared 8 MiB JSON budget', (_name, makeInput) => {
        const view = fixture();
        expect(() => view.adapter.captureToolInvocations(makeInput())).toThrow('8 MiB');
        expect(view.adapter.captureToolInvocations([invocation()])[0].result).toBe('null');
        expect(view.request).not.toHaveBeenCalled();
    });
});

describe('source host chat facade wiring', () => {
    const globals = new Map();
    afterEach(() => {
        for (const [name, descriptor] of globals) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
        }
        globals.clear();
    });

    test.each([[true, true, true, false], [true, true, true, true], [false, true, false, false], [true, false, false, false]])('binds browser=%s data=%s to enabled=%s temporary=%s using only the resource bridge', async (browserContext, dataEnabled, enabled, temporary) => {
        const { installServerExtensionHost } = load('extension-host');
        const { window, document } = parseHTML('<html><head></head><body><div id="extensions_settings"></div><div id="chat"></div></body></html>');
        for (const [name, value] of Object.entries({ window, document, parent: window })) {
            globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
            Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
        }
        const ready = deferred(), outbound = [], events = [];
        let receive;
        window.__extensionModuleSources = {};
        window.__registerModule = () => {};
        window.$ = callback => callback();
        window.TavernHelper = { preserved: true };
        window.__extensionEmbedding = {
            onMessage(callback) { receive = callback; },
            postMessage(message) {
                if (message.type === 'ready') { ready.resolve(); return; }
                if (message.type === 'diagnostic') { ready.reject(new Error(message.message)); return; }
                outbound.push(message);
                queueMicrotask(() => receive({ channel: 'chat-wiring', type: 'result', id: message.id, value: { fresh: true, requiresReview: message.operation === 'chat.import' } }));
            },
        };
        const legacySave = jest.fn(() => { throw new Error('Legacy mutable chat must remain unsupported'); });
        const sourceChat = Object.freeze([{ mes: 'Frozen source transcript' }]);
        const mounted = [...sourceChat];
        const browserChat = jest.fn(installBrowserChat);
        const install = () => ({ eventSource: { emit: async (...args) => { events.push(args); } }, events: {}, utils: {}, i18n: {}, popup: {}, EventEmitter: class {} });
        const compatibility = () => ({ '/scripts/power-user.js': {}, '/scripts/personas.js': {}, '/scripts/reasoning.js': {}, '/scripts/slash-commands.js': {}, '/scripts/tokenizers.js': {}, '/scripts/action-loader.js': { loader: {} }, '/scripts/loader.js': {}, '/scripts/group-chats.js': {} });
        installServerExtensionHost({ bundle: { name: 'test', extensionId: 'test/chat', namespace: 'test', version: '1', isTavernHelper: false, base: '/', entries: [], modules: {}, templates: {}, css: [], html: '', libraries: {}, activate: null },
            channel: 'chat-wiring', settings: {}, readOnly: true, locale: 'en', events: {}, hostModules: [], startupModules: [], presetSettingKeys: {}, generationState: { isSendPress: false, isGroupGenerating: false }, promptInjectionEnabled: false,
            browserContext, dataEnabled, liveChatEnabled: true, filesEnabled: false, browserGenerationEnabled: false },
        install, compatibility, () => ({ '/scripts/openai.js': {} }), () => ({ '/scripts/preset-manager.js': {} }), () => ({ '/scripts/extensions/regex/engine.js': {} }),
        () => ({ chat: temporary ? mounted : sourceChat, isTemporaryChat: () => temporary, async reloadSlashChat() { mounted.splice(0); }, updateGenerationState() {}, saveChatConditional: legacySave }), () => ({}),
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, browserChat);
        await ready.promise;
        expect(browserChat).toHaveBeenCalledTimes(1);
        expect(browserChat.mock.calls[0][1].enabled).toBe(enabled);
        events.length = 0;
        if (enabled) {
            await expect(window.TavernHelper.deleteChatMessages([0], { refresh: 'all' })).resolves.toBeUndefined();
            expect(outbound).toHaveLength(1);
            expect(JSON.parse(JSON.stringify(outbound[0]))).toEqual({ channel: 'chat-wiring', type: 'resource', id: 1, operation: 'chat.delete', args: { messageIds: [0], options: { refresh: 'all' } } });
            const continued = jest.fn();
            await expect(window.TavernHelper.importRawChat('archive', '{"chat_metadata":{}}').then(continued)).rejects.toThrow('requires new approval');
            expect(JSON.parse(JSON.stringify(outbound[1]))).toEqual({ channel: 'chat-wiring', type: 'resource', id: 2, operation: 'chat.import', args: { name: 'archive', content: '{"chat_metadata":{}}' } });
            expect(continued).not.toHaveBeenCalled();
        } else {
            await expect(window.TavernHelper.deleteChatMessages([])).rejects.toThrow('requires new approval');
            await expect(window.TavernHelper.importRawChat('archive', '{"chat_metadata":{}}')).rejects.toThrow('requires new approval');
            expect(outbound).toEqual([]);
        }
        expect(events).toEqual([]);
        if (temporary) {
            expect(window.__extensionHost.context.chat).toEqual([]);
            expect(sourceChat[0].mes).toBe('Frozen source transcript');
        } else {
            expect(window.__extensionHost.context.chat).toBe(sourceChat);
            expect(Object.isFrozen(window.__extensionHost.context.chat)).toBe(true);
        }
        expect(window.__extensionHost.context.saveChat).toBe(legacySave);
        expect(legacySave).not.toHaveBeenCalled();
    });

    test('serializes the optional chat installer before the optional Worldbook installer without requiring either for legacy hosts', () => {
        const dependency = specifier => {
            if (specifier.endsWith('extension-host-contract.js')) return { EXTENSION_HOST_MODULES: [], extensionHostStartupModules: () => [] };
            if (specifier.endsWith('events.js')) return { event_types: {} };
            if (specifier.endsWith('preset-mapping.js')) return { PRESET_SETTING_KEYS: {} };
            return new Proxy({}, { get: () => function serializedRuntimeDependency() {} });
        };
        const { serverExtensionBootstrap } = load('extension-host', dependency);
        const payload = { bundle: { modules: {}, libraries: {} }, settings: {}, channel: 'chat', readOnly: true, locale: 'en', generationState: { isSendPress: false, isGroupGenerating: false }, promptInjectionEnabled: false };
        const withChat = serverExtensionBootstrap(payload, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, installBrowserChat);
        expect(withChat).toContain(`${installBrowserChat.toString()}, undefined, undefined,`);
        const withoutChat = serverExtensionBootstrap(payload);
        expect(withoutChat).not.toContain(installBrowserChat.toString());
        expect(() => new Function(withoutChat)).not.toThrow();
    });
});
