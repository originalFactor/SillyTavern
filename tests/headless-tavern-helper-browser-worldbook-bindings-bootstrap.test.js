import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../src/headless/tavern-helper-browser-worldbook-bootstrap.ts', import.meta.url), 'utf8');
const compiled = {};
new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(compiled);
// Match the guest serialization boundary, with no module closures or imports.
const installBrowserWorldbook = new Function(`return (${compiled.installBrowserWorldbook.toString()});`)();
const retirement = 'Browser Worldbook access is disabled or this realm requires new approval. Do not replay Worldbook operations.';
const methods = ['rebindGlobalWorldbooks', 'rebindCharWorldbooks', 'rebindChatWorldbook', 'getOrCreateChatWorldbook', 'setCurrentCharLorebooks', 'setChatLorebook', 'getOrCreateChatLorebook'];
const values = { global: ['Book'], character: { primary: 'Book', additional: ['Other'] }, chat: 'Book' };
const snapshot = (scope, value = values[scope]) => ({ scope, revision: `revision-${scope}`, value });
const detached = value => JSON.parse(JSON.stringify(value));
function fixture({ request: respond, readChatBinding: readBinding, enabled = true, helper: suppliedHelper, window: suppliedWindow } = {}) {
    const listeners = new Map();
    const legacy = jest.fn(() => { throw new Error('Unmanaged source writes must not execute'); });
    const getters = {
        getWorldbookNames: jest.fn(() => ['Book', 'Other']),
        getGlobalWorldbookNames: jest.fn(() => ['snapshot global']),
        getCharWorldbookNames: jest.fn(() => ({ primary: 'snapshot primary', additional: ['snapshot additional'] })),
        getChatWorldbookName: jest.fn(() => 'snapshot chat'),
        getChatLorebook: jest.fn(() => 'legacy snapshot chat'),
    };
    const helper = suppliedHelper ?? { ...getters, ...Object.fromEntries([...methods, 'saveWorldInfo', 'saveMetadata'].map(name => [name, legacy])) };
    const window = suppliedWindow ?? { TavernHelper: helper };
    window.addEventListener = (name, callback) => listeners.set(name, [...(listeners.get(name) ?? []), callback]);
    const request = jest.fn(respond ?? (async (operation, args) => {
        if (operation === 'worldbooks.bindings.inspect') return snapshot(args.scope);
        if (operation === 'worldbooks.bindings.mutate') return { fresh: true, requiresReview: false, ...(args.method === 'getOrCreate' ? { value: 'Book' } : {}) };
        if (operation === 'worldbooks.inspect') return { name: args.name, revision: 'book-revision', entries: [] };
        return { fresh: true, requiresReview: false, value: false };
    }));
    const readChatBinding = jest.fn(readBinding ?? (() => 'Book'));
    const host = { enabled, request, readChatBinding };
    const adapter = installBrowserWorldbook(window, host);
    return { window, helper: window.TavernHelper, adapter, host, request, readChatBinding, legacy, getters,
        lifecycle: name => { for (const callback of listeners.get(name) ?? []) callback(); } };
}
const operations = view => view.request.mock.calls.map(([operation]) => operation);
const mutation = view => detached(view.request.mock.calls.find(([operation]) => operation === 'worldbooks.bindings.mutate')[1]);
const settleLateWork = async () => { for (let index = 0; index < 6; index++) await Promise.resolve(); };

describe('serialized modern Worldbook binding facade', () => {
    test.each([
        ['rebindGlobalWorldbooks', [['Book', 'Other']], 'global', ['Book', 'Other']],
        ['rebindCharWorldbooks', ['current', { primary: null, additional: ['Other'] }], 'character', { primary: null, additional: ['Other'] }],
        ['rebindCharWorldbooks', ['current', { primary: undefined, additional: [] }], 'character', { additional: [] }],
        ['rebindCharWorldbooks', ['current', { primary: 'Other', additional: undefined }], 'character', { primary: 'Other' }],
        ['rebindCharWorldbooks', ['current', {}], 'character', {}],
        ['rebindChatWorldbook', ['current', 'Other'], 'chat', 'Other'],
        ['rebindChatWorldbook', ['current', null], 'chat', null],
        ['setCurrentCharLorebooks', [{ primary: null, additional: ['Other'] }], 'character', { primary: null, additional: ['Other'] }],
        ['setCurrentCharLorebooks', [{ primary: undefined, additional: [] }], 'character', { additional: [] }],
        ['setChatLorebook', ['Other'], 'chat', 'Other'],
        ['setChatLorebook', [null], 'chat', null],
    ])('%s inspects its strict scope, then sends detached partial/null bindings and keeps no-op realms alive', async (method, args, scope, value) => {
        const view = fixture();
        await expect(view.helper[method](...args)).resolves.toBeUndefined();
        expect(view.request.mock.calls[0]).toEqual(['worldbooks.bindings.inspect', { scope }]);
        expect(mutation(view)).toEqual({ scope, method: 'bind', expectedRevision: `revision-${scope}`, value });
        await expect(view.helper.createWorldbook('Book')).resolves.toBe(false);
        expect(view.legacy).not.toHaveBeenCalled();
    });

    test.each([undefined, '', 'Explicit New Book'])('getOrCreate uses the existing name receipt, treating supplied %p as source default/optional', async name => {
        const view = fixture();
        await expect(view.helper.getOrCreateChatWorldbook('current', name)).resolves.toBe('Book');
        expect(mutation(view)).toEqual({ scope: 'chat', method: 'getOrCreate', expectedRevision: 'revision-chat', ...(name ? { name } : {}) });
        await expect(view.helper.rebindChatWorldbook('current', 'Book')).resolves.toBeUndefined();
        expect(view.legacy).not.toHaveBeenCalled();
    });

    test.each([undefined, '', null, false, 0, 'Explicit New Book'])('legacy getOrCreate keeps source truthy/default handling for %p without unmanaged writes', async name => {
        const view = fixture();
        await expect(view.helper.getOrCreateChatLorebook(name)).resolves.toBe('Book');
        expect(mutation(view)).toEqual({ scope: 'chat', method: 'getOrCreate', expectedRevision: 'revision-chat', ...(name ? { name } : {}) });
        expect(view.legacy).not.toHaveBeenCalled();
    });

    test.each([
        ['rebindGlobalWorldbooks', [['Other']]],
        ['rebindCharWorldbooks', ['current', { primary: 'Other' }]],
        ['rebindChatWorldbook', ['current', null]],
        ['getOrCreateChatWorldbook', ['current', 'New Book']],
        ['setCurrentCharLorebooks', [{ primary: 'Other', additional: [] }]],
        ['setChatLorebook', [null]],
        ['getOrCreateChatLorebook', ['New Book']],
    ])('%s retires on actual publication without returning or running legacy callbacks/events', async (method, args) => {
        const view = fixture({ request: async (operation, args) => operation === 'worldbooks.bindings.inspect'
            ? snapshot(args.scope, args.scope === 'chat' ? null : values[args.scope])
            : { fresh: true, requiresReview: true, ...(args.method === 'getOrCreate' ? { value: 'New Book' } : {}) } });
        const continued = jest.fn();
        await expect(view.helper[method](...args).then(continued)).rejects.toThrow(retirement);
        await expect(view.helper.getWorldbook('Book')).rejects.toThrow(retirement);
        await expect(view.helper[method](...args)).rejects.toThrow(retirement);
        expect(continued).not.toHaveBeenCalled();
        expect(view.legacy).not.toHaveBeenCalled();
        expect(operations(view)).toEqual(['worldbooks.bindings.inspect', 'worldbooks.bindings.mutate']);
    });

    test('preserves other synchronous snapshot getters and shares the managed chat getter across copied helpers', async () => {
        const view = fixture();
        for (const [name, getter] of Object.entries(view.getters)) {
            if (['getChatWorldbookName', 'getChatLorebook'].includes(name)) expect(view.helper[name]).not.toBe(getter);
            else expect(view.helper[name]).toBe(getter);
            expect(getter).not.toHaveBeenCalled();
        }
        const child = Object.assign({}, view.window.TavernHelper);
        for (const name of [...methods, 'getChatWorldbookName', 'getChatLorebook']) expect(child[name]).toBe(view.window.TavernHelper[name]);
        expect(child.getGlobalWorldbookNames()).toEqual(['snapshot global']);
        expect(child.getCharWorldbookNames('current')).toEqual({ primary: 'snapshot primary', additional: ['snapshot additional'] });
        expect(child.getChatWorldbookName('current')).toBe('Book');
        expect(child.getChatLorebook()).toBe('Book');
        expect(view.readChatBinding).toHaveBeenCalledTimes(2);
        expect(view.getters.getChatWorldbookName).not.toHaveBeenCalled();
        await expect(child.rebindGlobalWorldbooks(['Book'])).resolves.toBeUndefined();
        expect(view.window.TavernHelper.getGlobalWorldbookNames()).toEqual(['snapshot global']);
        expect(view.legacy).not.toHaveBeenCalled();
    });

    test('chains earlier accessors, preserves getter exports without invoking them, and replaces late source method identities', async () => {
        const unread = jest.fn(() => { throw new Error('Snapshot export getter read during installation'); });
        let current = {};
        Object.defineProperty(current, 'getGlobalWorldbookNames', { configurable: true, enumerable: true, get: unread });
        const descriptor = Object.getOwnPropertyDescriptor(current, 'getGlobalWorldbookNames');
        const window = {};
        const previousSetter = jest.fn(value => { current = value; });
        Object.defineProperty(window, 'TavernHelper', { configurable: true, get: () => current, set: previousSetter });
        const view = fixture({ window });
        expect(Object.getOwnPropertyDescriptor(window.TavernHelper, 'getGlobalWorldbookNames')).toEqual(descriptor);
        const managedNames = [...methods, 'getChatWorldbookName', 'getChatLorebook'];
        const firstMethods = managedNames.map(name => window.TavernHelper[name]);
        window.TavernHelper = { getChatWorldbookName: () => 'late snapshot' };
        expect(previousSetter).toHaveBeenCalledTimes(1);
        for (const [index, name] of managedNames.entries()) expect(window.TavernHelper[name]).toBe(firstMethods[index]);
        expect(window.TavernHelper.getChatWorldbookName('current')).toBe('Book');
        expect(window.TavernHelper.getChatLorebook()).toBe('Book');
        await expect(window.TavernHelper.rebindChatWorldbook('current', null)).resolves.toBeUndefined();
        expect(unread).not.toHaveBeenCalled();
        expect(view.request).toHaveBeenCalledTimes(2);
    });

    test.each([undefined, null, '', 'other', 0, {}])('rejects chat getter target %p synchronously without a host read', target => {
        const view = fixture();
        expect(() => view.helper.getChatWorldbookName(target)).toThrow('current');
        expect(view.readChatBinding).not.toHaveBeenCalled();
        expect(view.request).not.toHaveBeenCalled();
    });

    test.each(['disabled', 'dispose', 'pagehide', 'freeze'])('%s blocks copied and detached synchronous chat getters without replay', state => {
        const view = fixture({ enabled: state !== 'disabled' });
        const child = { ...view.helper };
        const read = view.helper.getChatWorldbookName;
        if (state !== 'disabled') expect(read('current')).toBe('Book');
        view.readChatBinding.mockClear();
        if (state === 'dispose') view.adapter.dispose(); else if (state !== 'disabled') view.lifecycle(state);
        view.window.TavernHelper = { getChatWorldbookName: () => 'unmanaged late snapshot' };
        for (const getter of [read, child.getChatWorldbookName, view.window.TavernHelper.getChatWorldbookName]) {
            expect(() => getter('current')).toThrow(retirement);
        }
        for (const getter of [view.helper.getChatLorebook, child.getChatLorebook, view.window.TavernHelper.getChatLorebook]) expect(() => getter()).toThrow(retirement);
        expect(view.readChatBinding).not.toHaveBeenCalled();
        expect(view.request).not.toHaveBeenCalled();
    });

    test('disposal during a synchronous source read prevents returning a stale binding', () => {
        const view = fixture({ readChatBinding: () => { view.adapter.dispose(); return 'Book'; } });
        expect(() => view.helper.getChatWorldbookName('current')).toThrow(retirement);
        expect(() => view.helper.getChatWorldbookName('current')).toThrow(retirement);
        expect(view.readChatBinding).toHaveBeenCalledTimes(1);
        expect(() => view.helper.getChatLorebook()).toThrow(retirement);
        expect(view.request).not.toHaveBeenCalled();
    });

    test.each(['global', 'character'])('captures foreign-realm %s inputs before async inspect and does not revisit revoked caller objects', async scope => {
        const started = Promise.withResolvers();
        const gate = Promise.withResolvers();
        const foreign = vm.runInNewContext(scope === 'global' ? `['Book', 'Other']` : `({ primary: null, additional: ['Other'] })`);
        const revocable = Proxy.revocable(foreign, {});
        const view = fixture({ request: async (operation, args) => {
            if (operation === 'worldbooks.bindings.inspect') { started.resolve(); await gate.promise; return snapshot(args.scope); }
            return { fresh: true, requiresReview: false };
        } });
        const pending = scope === 'global' ? view.helper.rebindGlobalWorldbooks(revocable.proxy) : view.helper.rebindCharWorldbooks('current', revocable.proxy);
        await started.promise;
        if (scope === 'global') foreign[0] = 'Changed'; else { foreign.primary = 'Changed'; foreign.additional.push('Changed'); }
        revocable.revoke();
        gate.resolve();
        await expect(pending).resolves.toBeUndefined();
        expect(mutation(view).value).toEqual(scope === 'global' ? ['Book', 'Other'] : { primary: null, additional: ['Other'] });
    });

    test('accepts null-prototype partial objects without converting undefined into null', async () => {
        const view = fixture();
        const input = Object.assign(Object.create(null), { primary: undefined, additional: [] });
        await expect(view.helper.rebindCharWorldbooks('current', input)).resolves.toBeUndefined();
        expect(mutation(view).value).toEqual({ additional: [] });
        expect(Object.hasOwn(mutation(view).value, 'primary')).toBe(false);
    });

    test.each([
        ['rebindGlobalWorldbooks', () => [null]],
        ['rebindGlobalWorldbooks', () => [[1]]],
        ['rebindGlobalWorldbooks', () => [[new String('Book')]]],
        ['rebindGlobalWorldbooks', () => [['Book', 'Book']]],
        ['rebindGlobalWorldbooks', () => [Array(1)]],
        ['rebindGlobalWorldbooks', () => [Array.from({ length: 513 }, (_, index) => `Book ${index}`)]],
        ['rebindGlobalWorldbooks', () => [['x'.repeat(8 * 1024 * 1024)]]],
        ['rebindGlobalWorldbooks', () => [['../Book']]],
        ['rebindGlobalWorldbooks', () => [['']]],
        ['rebindGlobalWorldbooks', () => [Object.assign(['Book'], { extra: true })]],
        ['rebindCharWorldbooks', () => ['other.png', { primary: null }]],
        ['rebindCharWorldbooks', () => ['current', null]],
        ['rebindCharWorldbooks', () => ['current', []]],
        ['rebindCharWorldbooks', () => ['current', { primary: 1 }]],
        ['rebindCharWorldbooks', () => ['current', { primary: '' }]],
        ['rebindCharWorldbooks', () => ['current', { additional: null }]],
        ['rebindCharWorldbooks', () => ['current', { additional: ['Book', 'Book'] }]],
        ['rebindCharWorldbooks', () => ['current', { other: undefined }]],
        ['rebindCharWorldbooks', () => ['current', JSON.parse('{"__proto__":{"polluted":true}}')]],
        ['rebindCharWorldbooks', () => ['current', { constructor: { prototype: { polluted: true } } }]],
        ['rebindCharWorldbooks', () => ['current', { [Symbol('hidden')]: 1 }]],
        ['rebindChatWorldbook', () => ['other', 'Book']],
        ['rebindChatWorldbook', () => [undefined, 'Book']],
        ['rebindChatWorldbook', () => ['current', undefined]],
        ['rebindChatWorldbook', () => ['current', '']],
        ['rebindChatWorldbook', () => ['current', 1]],
        ['getOrCreateChatWorldbook', () => ['other', 'Book']],
        ['getOrCreateChatWorldbook', () => ['current', null]],
        ['getOrCreateChatWorldbook', () => ['current', '../Book']],
        ['getOrCreateChatWorldbook', () => ['current', {}]],
        ['setCurrentCharLorebooks', () => [{ additional: null }]],
        ['setChatLorebook', () => [undefined]],
        ['getOrCreateChatLorebook', () => ['../Book']],
    ])('rejects invalid %s arguments/schema before wire without poisoning the realm', async (method, args) => {
        const view = fixture();
        await expect(view.helper[method](...args())).rejects.toThrow();
        expect(view.request).not.toHaveBeenCalled();
        expect(Object.prototype).not.toHaveProperty('polluted');
        await expect(view.helper.rebindGlobalWorldbooks(['Book'])).resolves.toBeUndefined();
    });

    test.each(['accessor', 'toJSON', 'nonenumerable'])('rejects %s without executing caller code', async kind => {
        const invoked = jest.fn(() => { throw new Error('Caller code executed'); });
        const input = {};
        if (kind === 'accessor') Object.defineProperty(input, 'primary', { enumerable: true, get: invoked });
        else if (kind === 'toJSON') input.toJSON = invoked;
        else Object.defineProperty(input, 'primary', { value: null });
        const view = fixture();
        await expect(view.helper.rebindCharWorldbooks('current', input)).rejects.toThrow();
        expect(invoked).not.toHaveBeenCalled();
        expect(view.request).not.toHaveBeenCalled();
    });

    test.each(['rebindCharWorldbooks', 'rebindChatWorldbook', 'getOrCreateChatWorldbook'])('%s rejects non-current positions before reflecting on either target or input', async method => {
        const reflected = jest.fn(() => { throw new Error('Input reflected'); });
        const object = new Proxy({}, { getPrototypeOf: reflected, ownKeys: reflected, get: reflected });
        const view = fixture();
        await expect(view.helper[method](object, object)).rejects.toThrow('current');
        expect(reflected).not.toHaveBeenCalled();
        expect(view.request).not.toHaveBeenCalled();
    });

    test.each(['disabled', 'dispose', 'pagehide', 'freeze'])('%s rejects before reflection and every request', async state => {
        const view = fixture({ enabled: state !== 'disabled' });
        if (state === 'dispose') view.adapter.dispose(); else if (state !== 'disabled') view.lifecycle(state);
        const reflected = jest.fn();
        const input = new Proxy({}, { getPrototypeOf: reflected, ownKeys: reflected });
        await expect(view.helper.rebindCharWorldbooks('current', input)).rejects.toThrow(retirement);
        await expect(view.helper.setCurrentCharLorebooks(input)).rejects.toThrow(retirement);
        await expect(view.helper.setChatLorebook('Book')).rejects.toThrow(retirement);
        await expect(view.helper.getOrCreateChatLorebook()).rejects.toThrow(retirement);
        expect(reflected).not.toHaveBeenCalled();
        expect(view.request).not.toHaveBeenCalled();
    });

    test.each(['getPrototypeOf', 'ownKeys', 'getOwnPropertyDescriptor'])('disposal inside %s stops reflection immediately without wire or stale callbacks', async trap => {
        const view = fixture();
        const afterDisposal = jest.fn();
        const reflect = name => (...args) => {
            if (name === trap) view.adapter.dispose();
            else if (!view.host.enabled) afterDisposal();
            const result = Reflect[name](...args);
            if (name === trap) view.host.enabled = false;
            return result;
        };
        const input = new Proxy({ primary: null, additional: ['Book'] }, Object.fromEntries(['getPrototypeOf', 'ownKeys', 'getOwnPropertyDescriptor'].map(name => [name, reflect(name)])));
        await expect(view.helper.rebindCharWorldbooks('current', input)).rejects.toThrow(retirement);
        expect(afterDisposal).not.toHaveBeenCalled();
        expect(view.request).not.toHaveBeenCalled();
        expect(view.legacy).not.toHaveBeenCalled();
    });

    test.each(['dispose', 'pagehide', 'freeze'])('%s cancels pending inspection before any late response reflection or mutation', async lifecycle => {
        const gate = Promise.withResolvers();
        const started = Promise.withResolvers();
        const reflected = jest.fn(() => { throw new Error('Late response reflected'); });
        const view = fixture({ request: async () => { started.resolve(); return await gate.promise; } });
        const continued = jest.fn();
        const pending = view.helper.rebindGlobalWorldbooks(['Book']).then(continued);
        await started.promise;
        if (lifecycle === 'dispose') view.adapter.dispose(); else view.lifecycle(lifecycle);
        await expect(pending).rejects.toThrow(retirement);
        gate.resolve(new Proxy({}, { getPrototypeOf: reflected, ownKeys: reflected }));
        await settleLateWork();
        expect(reflected).not.toHaveBeenCalled();
        expect(continued).not.toHaveBeenCalled();
        expect(operations(view)).toEqual(['worldbooks.bindings.inspect']);
    });

    test.each(['dispose', 'pagehide', 'freeze'])('%s cancels pending publication; late/double success cannot revive the realm', async lifecycle => {
        const gate = Promise.withResolvers();
        const started = Promise.withResolvers();
        const reflected = jest.fn(() => { throw new Error('Late receipt reflected'); });
        const view = fixture({ request: async (operation, args) => {
            if (operation === 'worldbooks.bindings.inspect') return snapshot(args.scope);
            started.resolve(); return await gate.promise;
        } });
        const continued = jest.fn();
        const pending = view.helper.getOrCreateChatWorldbook('current').then(continued);
        await started.promise;
        if (lifecycle === 'dispose') view.adapter.dispose(); else view.lifecycle(lifecycle);
        await expect(pending).rejects.toThrow(retirement);
        gate.resolve(new Proxy({}, { getPrototypeOf: reflected, ownKeys: reflected }));
        gate.resolve({ fresh: true, requiresReview: false, value: 'Book' });
        await settleLateWork();
        await expect(view.helper.getOrCreateChatWorldbook('current')).rejects.toThrow(retirement);
        expect(reflected).not.toHaveBeenCalled();
        expect(continued).not.toHaveBeenCalled();
        expect(view.legacy).not.toHaveBeenCalled();
        expect(operations(view)).toEqual(['worldbooks.bindings.inspect', 'worldbooks.bindings.mutate']);
    });

    test.each(['inspect', 'mutate'])('shares the CRUD/binding lock through pending binding %s and never queues or reflects overlap inputs', async phase => {
        const gate = Promise.withResolvers();
        const started = Promise.withResolvers();
        const view = fixture({ request: async (operation, args) => {
            if (operation.endsWith(phase)) { started.resolve(); await gate.promise; }
            return operation === 'worldbooks.bindings.inspect' ? snapshot(args.scope) : { fresh: true, requiresReview: false };
        } });
        const pending = view.helper.rebindGlobalWorldbooks(['Book']);
        await started.promise;
        const reflected = jest.fn();
        const input = new Proxy({}, { getPrototypeOf: reflected });
        await expect(view.helper.replaceWorldbook('Book', input)).rejects.toThrow('already pending');
        await expect(view.helper.rebindCharWorldbooks('current', input)).rejects.toThrow('already pending');
        expect(reflected).not.toHaveBeenCalled();
        gate.resolve();
        await expect(pending).resolves.toBeUndefined();
        expect(operations(view)).toEqual(['worldbooks.bindings.inspect', 'worldbooks.bindings.mutate']);
    });

    test('pending CRUD rejects binding overlap, including unused argument reflection, without queuing it', async () => {
        const gate = Promise.withResolvers();
        const started = Promise.withResolvers();
        const view = fixture({ request: async (operation, args) => {
            if (operation === 'worldbooks.inspect') { started.resolve(); await gate.promise; return { name: args.name, revision: 'r', entries: [] }; }
            return { fresh: true, requiresReview: false, value: false };
        } });
        const pending = view.helper.createWorldbook('Book');
        await started.promise;
        const reflected = jest.fn();
        await expect(view.helper.rebindGlobalWorldbooks(new Proxy([], { getPrototypeOf: reflected }))).rejects.toThrow('already pending');
        expect(reflected).not.toHaveBeenCalled();
        gate.resolve();
        await expect(pending).resolves.toBe(false);
        expect(operations(view)).toEqual(['worldbooks.inspect', 'worldbooks.mutate']);
    });

    test.each([
        ['null', null], ['wrapped', { value: snapshot('global') }],
        ['wrong scope', snapshot('chat')], ['missing value', { scope: 'global', revision: 'r' }],
        ['empty revision', { ...snapshot('global'), revision: '' }], ['null revision', { ...snapshot('global'), revision: null }],
        ['long revision', { ...snapshot('global'), revision: 'r'.repeat(513) }],
        ['extra undefined', { ...snapshot('global'), other: undefined }],
        ['wrong value', snapshot('global', {})], ['duplicate names', snapshot('global', ['Book', 'Book'])],
        ['character missing primary', snapshot('character', { additional: [] })],
        ['character missing additional', snapshot('character', { primary: null })],
        ['character undefined primary', snapshot('character', { primary: undefined, additional: [] })],
        ['character extra undefined', snapshot('character', { primary: null, additional: [], other: undefined })],
        ['chat undefined', { scope: 'chat', revision: 'r', value: undefined }], ['chat empty', snapshot('chat', '')],
        ['accessor', { scope: 'global', revision: 'r', get value() { throw new Error('Getter must not execute'); } }],
    ])('rejects malformed %s inspection, permanently fences, and never sends a mutation', async (_label, response) => {
        const scope = response?.scope === 'character' || response?.scope === 'chat' && _label.startsWith('chat') ? response.scope : 'global';
        const view = fixture({ request: async () => response });
        const pending = scope === 'character' ? view.helper.rebindCharWorldbooks('current', {}) : scope === 'chat' ? view.helper.rebindChatWorldbook('current', null) : view.helper.rebindGlobalWorldbooks([]);
        await expect(pending).rejects.toThrow();
        await expect(view.helper.rebindGlobalWorldbooks([])).rejects.toThrow(retirement);
        expect(operations(view)).toEqual(['worldbooks.bindings.inspect']);
    });

    test.each([
        ['missing', 'bind', undefined], ['wrapped', 'bind', { value: { fresh: true, requiresReview: false } }],
        ['duplicate observation', 'bind', { fresh: false, requiresReview: false }],
        ['missing fresh', 'bind', { requiresReview: false }], ['nonboolean review', 'bind', { fresh: true, requiresReview: 0 }],
        ['extra undefined', 'bind', { fresh: true, requiresReview: false, other: undefined }],
        ['bind unexpected value', 'bind', { fresh: true, requiresReview: false, value: undefined }],
        ['getOrCreate missing value', 'getOrCreate', { fresh: true, requiresReview: false }],
        ['getOrCreate empty value', 'getOrCreate', { fresh: true, requiresReview: false, value: '' }],
        ['getOrCreate mismatched existing value', 'getOrCreate', { fresh: true, requiresReview: false, value: 'Other' }],
        ['getOrCreate duplicate observation', 'getOrCreate', { fresh: false, requiresReview: true, value: 'Book' }],
        ['accessor', 'bind', { get fresh() { throw new Error('Getter must not execute'); }, requiresReview: false }],
    ])('rejects %s %s receipts without replay or a successful callback', async (_label, method, receipt) => {
        const view = fixture({ request: async (operation, args) => operation === 'worldbooks.bindings.inspect' ? snapshot(args.scope) : receipt });
        const continued = jest.fn();
        const pending = method === 'bind' ? view.helper.rebindChatWorldbook('current', 'Book') : view.helper.getOrCreateChatWorldbook('current');
        await expect(pending.then(continued)).rejects.toThrow();
        await expect(view.helper.rebindChatWorldbook('current', 'Book')).rejects.toThrow(retirement);
        expect(continued).not.toHaveBeenCalled();
        expect(operations(view)).toEqual(['worldbooks.bindings.inspect', 'worldbooks.bindings.mutate']);
    });

    test.each(['worldbooks.bindings.inspect', 'worldbooks.bindings.mutate'])('a lost/unknown %s result rejects visibly and cannot dispatch again', async lost => {
        const unknown = new Error('Unknown native outcome; inspect state, do not replay');
        const view = fixture({ request: async (operation, args) => {
            if (operation === lost) throw unknown;
            return snapshot(args.scope);
        } });
        const read = view.helper.getChatWorldbookName;
        expect(read('current')).toBe('Book');
        view.readChatBinding.mockClear();
        await expect(view.helper.rebindGlobalWorldbooks(['Book'])).rejects.toBe(unknown);
        await expect(view.helper.rebindGlobalWorldbooks(['Book'])).rejects.toThrow(retirement);
        expect(() => read('current')).toThrow(retirement);
        expect(view.readChatBinding).not.toHaveBeenCalled();
        expect(operations(view)).toEqual(lost.endsWith('inspect') ? ['worldbooks.bindings.inspect'] : ['worldbooks.bindings.inspect', 'worldbooks.bindings.mutate']);
    });
});

describe('Worldbook binding retirement across pending CRUD', () => {
    test('binding publication prevents a pending CRUD read from reflecting late data or returning a successful result', async () => {
        const gate = Promise.withResolvers();
        const started = Promise.withResolvers();
        const reflected = jest.fn(() => { throw new Error('Retired CRUD response reflected'); });
        const view = fixture({ request: async (operation, args) => {
            if (operation === 'worldbooks.inspect') { started.resolve(); return await gate.promise; }
            if (operation === 'worldbooks.bindings.inspect') return snapshot(args.scope);
            return { fresh: true, requiresReview: true };
        } });
        const continued = jest.fn();
        const reading = view.helper.getWorldbook('Book').then(continued);
        await started.promise;
        await expect(view.helper.rebindGlobalWorldbooks(['Other'])).rejects.toThrow(retirement);
        gate.resolve(new Proxy({}, { getPrototypeOf: reflected, ownKeys: reflected }));
        await expect(reading).rejects.toThrow(retirement);
        expect(reflected).not.toHaveBeenCalled();
        expect(continued).not.toHaveBeenCalled();
        expect(operations(view)).toEqual(['worldbooks.inspect', 'worldbooks.bindings.inspect', 'worldbooks.bindings.mutate']);
    });

    test('a pending asynchronous CRUD updater holds the shared lock without reflecting or queuing bindings', async () => {
        const gate = Promise.withResolvers();
        const started = Promise.withResolvers();
        const view = fixture({ request: async (operation, args) => operation === 'worldbooks.inspect'
            ? { name: args.name, revision: 'r', entries: [] } : { fresh: true, requiresReview: true } });
        const updater = jest.fn(async entries => { started.resolve(); await gate.promise; return entries; });
        const pending = view.helper.updateWorldbookWith('Book', updater);
        await started.promise;
        const reflected = jest.fn();
        await expect(view.helper.rebindCharWorldbooks('current', new Proxy({}, { getPrototypeOf: reflected }))).rejects.toThrow('already pending');
        expect(reflected).not.toHaveBeenCalled();
        gate.resolve();
        await expect(pending).rejects.toThrow(retirement);
        expect(updater).toHaveBeenCalledTimes(1);
        expect(operations(view)).toEqual(['worldbooks.inspect', 'worldbooks.mutate']);
    });

    test('an empty inspected chat cannot accept an existing-binding no-publication receipt', async () => {
        const view = fixture({ request: async (operation, args) => operation === 'worldbooks.bindings.inspect'
            ? snapshot(args.scope, null) : { fresh: true, requiresReview: false, value: 'Book' } });
        await expect(view.helper.getOrCreateChatWorldbook('current')).rejects.toThrow();
        await expect(view.helper.getOrCreateChatWorldbook('current')).rejects.toThrow(retirement);
        expect(operations(view)).toEqual(['worldbooks.bindings.inspect', 'worldbooks.bindings.mutate']);
    });
});
