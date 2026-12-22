import fs from 'node:fs';
import { File } from 'node:buffer';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../src/headless/tavern-helper-browser-character-bootstrap.ts', import.meta.url), 'utf8');
const implementation = {};
new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(implementation);
// Only the serialized installer, not the module's lexical scope, is available in an actual source realm.
const installBrowserCharacter = new Function(`return (${implementation.installBrowserCharacter.toString()});`)();
const snapshot = (fresh = true) => ({ readId: 'bound-read', id: 'Ada', revision: 'read-revision', scope: { characterId: 'Ada' }, fresh, data: {
    avatar: 'Ada.png', version: '1', creator: 'Author', creator_notes: '', description: 'Before', first_messages: ['Hello'], worldbook: null, extensions: { opaque: { keep: true } },
} });
const renderReceipt = requested => ({ requested, performed: false, reason: 'approval-required' });
const createReceipt = (args, overrides = {}) => ({ value: true, id: 'New', revision: 'created-revision', requiresReview: true, render: renderReceipt('immediate'), fresh: true, ...overrides });
const deleteReceipt = (value = true) => ({ value, requiresReview: value, render: renderReceipt('immediate'), fresh: true });
function fixture({ enabled = true, read = snapshot(), onRequest, releaseReceipt = { released: true, fresh: true }, helper = { untouched: true } } = {}) {
    const listeners = new Map(), calls = [];
    const window = { TavernHelper: helper, addEventListener(name, fn) { listeners.set(name, fn); } };
    const request = jest.fn(async (operation, args) => {
        calls.push({ operation, args });
        if (operation === 'characters.release') return typeof releaseReceipt === 'function' ? releaseReceipt(operation, args) : releaseReceipt;
        if (onRequest) return onRequest(operation, args);
        if (operation === 'characters.create') return createReceipt(args);
        if (operation === 'characters.delete') return deleteReceipt();
        return operation === 'characters.read' ? structuredClone(read) : { id: 'Ada', revision: 'saved-revision', requiresReview: true, fresh: true, render: { requested: args.render, performed: false, reason: 'approval-required' } };
    });
    const adapter = installBrowserCharacter(window, { enabled, request });
    return { window, request, calls, adapter, listeners };
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

describe('serialized source character public-export adapter', () => {
    test('an avatar-only cancellation releases the exact read; no stale picker can commit after disposal', async () => {
        const f = fixture(), opened = deferred(), picked = deferred();
        expect(await f.adapter.updateCard('Ada.png', 'Ada', async () => null, () => {})).toBeNull();
        expect(f.calls[1]).toEqual({ operation: 'characters.release', args: { readId: 'bound-read' } });
        const edit = f.adapter.updateCard('Ada.png', 'Ada', async () => { opened.resolve(); return picked.promise; }, () => {});
        await opened.promise;
        await expect(f.adapter.createCard(async () => ({ name: 'Concurrent' }))).rejects.toThrow('in flight');
        f.adapter.dispose();
        picked.resolve({ description: 'Late' });
        await expect(edit).rejects.toThrow('approval');
        expect(f.calls.map(call => call.operation)).toEqual(['characters.read', 'characters.release', 'characters.read']);
    });
    test('source settings require a fresh exact selected-avatar receipt and retire their serialized realm', async () => {
        const settings = { scripts: [], variables: { unicode: '原文😀' } };
        const f = fixture({ onRequest: async () => ({ id: 'Ada', revision: 'new-revision', requiresReview: true, fresh: true, render: renderReceipt('none') }) });
        await f.adapter.writeSettings('Ada.png', settings);
        expect(f.calls).toEqual([{ operation: 'characters.source-settings', args: { avatar: 'Ada.png', settings } }]);
        await expect(f.adapter.writeSettings('Ada.png', settings)).rejects.toThrow(/approval/);
        await expect(f.window.TavernHelper.getCharacter('current')).rejects.toThrow(/approval/);
    });
    test.each([
        { id: 'Other', revision: 'saved', requiresReview: true, fresh: true, render: renderReceipt('none') },
        { id: 'Ada', revision: 'saved', requiresReview: false, fresh: true, render: renderReceipt('none') },
        { id: 'Ada', revision: 'saved', requiresReview: true, fresh: false, render: renderReceipt('none') },
        { id: 'Ada', revision: 'saved', requiresReview: true, fresh: true, render: renderReceipt('immediate') },
    ])('source settings reject an unverified receipt without replay: %j', async receipt => {
        const f = fixture({ onRequest: async () => receipt });
        await expect(f.adapter.writeSettings('Ada.png', { scripts: [] })).rejects.toThrow(/verified receipt/);
        await expect(f.adapter.writeSettings('Ada.png', { scripts: [] })).rejects.toThrow(/approval/);
        expect(f.calls).toHaveLength(1);
    });
    test.each([null, [], { scripts: undefined }, { scripts: [], variable: () => 1 }])('source settings reject lossy payload %j before dispatch', async settings => {
        const f = fixture(); await expect(f.adapter.writeSettings('Ada.png', settings)).rejects.toThrow(); expect(f.calls).toEqual([]);
    });
    test('installs after the real source exports exist and chains an existing managed generation accessor', async () => {
        const f = fixture({ helper: undefined });
        f.window.TavernHelper = { sourceExport: true, updateCharacterWith() { throw new Error('untrusted HTTP updater'); } };
        expect(f.window.TavernHelper.sourceExport).toBe(true);
        expect(await f.window.TavernHelper.getCharacter('Ada.png')).toEqual(snapshot().data);
        let helper;
        const generation = jest.fn(value => { helper = { ...value, generate: () => 'managed' }; });
        const w = { addEventListener() {} };
        Object.defineProperty(w, 'TavernHelper', { configurable: true, get: () => helper, set: generation });
        installBrowserCharacter(w, { enabled: true, request: f.request });
        w.TavernHelper = { sourceExport: true };
        expect(generation).toHaveBeenCalledTimes(1);
        expect(w.TavernHelper.generate()).toBe('managed');
        expect(typeof w.TavernHelper.updateCharacterWith).toBe('function');
    });
    test('executes and awaits the actual updater in the realm, sends only its result, and returns its exact object', async () => {
        const f = fixture(), entered = deferred(), resume = deferred();
        let returned;
        const updater = jest.fn(async value => { expect(value).toEqual(snapshot().data); entered.resolve(); await resume.promise; returned = { ...value, description: 'After' }; return returned; });
        const pending = f.window.TavernHelper.updateCharacterWith('current', updater);
        await entered.promise;
        expect(f.calls.map(call => call.operation)).toEqual(['characters.read']);
        resume.resolve();
        expect(await pending).toBe(returned);
        expect(f.calls[1]).toEqual({ operation: 'characters.commit', args: { readId: 'bound-read', id: 'Ada', expectedRevision: 'read-revision', character: returned, render: 'debounced' } });
        expect(updater).toHaveBeenCalledTimes(1);
        expect(f.window.TavernHelper.untouched).toBe(true);
        await expect(f.window.TavernHelper.getCharacter('Ada.png')).rejects.toThrow('approval');
    });
    test.each(['debounced', 'immediate', 'none'])('preserves void replacement and hands %s render to approval instead of rendering', async render => {
        const f = fixture();
        await expect(f.window.TavernHelper.replaceCharacter('Ada.png', { description: 'After' }, { render })).resolves.toBeUndefined();
        expect(f.calls[1].args.render).toBe(render);
        expect(f.calls).toHaveLength(2);
    });
    test('duplicate read observations do not invoke the updater or commit', async () => {
        const f = fixture({ read: snapshot(false) }), updater = jest.fn(value => value);
        await expect(f.window.TavernHelper.updateCharacterWith('current', updater)).rejects.toThrow('duplicate');
        expect(updater).not.toHaveBeenCalled();
        expect(f.calls.map(call => call.operation)).toEqual(['characters.read']);
        const replacement = fixture({ read: snapshot(false) });
        await expect(replacement.window.TavernHelper.replaceCharacter('current', { description: 'Replay' })).rejects.toThrow('duplicate');
        expect(replacement.calls).toHaveLength(1);
        const observation = fixture({ read: snapshot(false) });
        await expect(observation.window.TavernHelper.getCharacter('current')).resolves.toEqual(snapshot().data);
        expect(observation.calls.map(call => call.operation)).toEqual(['characters.read']);
    });
    test.each(['pagehide', 'freeze', 'dispose'])('%s cancels an asynchronous updater before commit', async event => {
        const f = fixture(), entered = deferred(), resume = deferred();
        const pending = f.window.TavernHelper.updateCharacterWith('current', async value => { entered.resolve(); await resume.promise; return value; });
        await entered.promise;
        if (event === 'dispose') f.adapter.dispose(); else f.listeners.get(event)();
        resume.resolve();
        await expect(pending).rejects.toThrow(/disabled|approval/);
        expect(f.calls.map(call => call.operation)).toEqual(['characters.read']);
    });
    test('disabled data approval cannot read or invoke an updater', async () => {
        const f = fixture({ enabled: false }), updater = jest.fn(value => value);
        await expect(f.window.TavernHelper.getCharacter('current')).rejects.toThrow('disabled');
        await expect(f.window.TavernHelper.updateCharacterWith('current', updater)).rejects.toThrow('disabled');
        expect(f.request).not.toHaveBeenCalled(); expect(updater).not.toHaveBeenCalled();
    });
    test('encodes a real Blob avatar only at the avatar field and preserves the updater object', async () => {
        const f = fixture(), blob = new Blob([new Uint8Array([0, 128, 255, 1, 2])]);
        const character = { ...snapshot().data, avatar: blob };
        expect(await f.window.TavernHelper.updateCharacterWith('current', () => character)).toBe(character);
        expect(character.avatar).toBe(blob);
        expect(f.calls[1].args.character.avatar).toEqual({ $browserBlob: { encoding: 'base64', data: 'AID/AQI=' } });
    });
    test('changing the avatar string does not change the named resource binding', async () => {
        const f = fixture();
        await f.window.TavernHelper.updateCharacterWith('current', value => ({ ...value, avatar: 'Other.png' }));
        expect(f.calls[1].args).toMatchObject({ id: 'Ada', readId: 'bound-read', expectedRevision: 'read-revision', character: { avatar: 'Other.png' } });
    });
    test('fresh pure reads and pre-commit local failures release their bindings without disabling later edits', async () => {
        const f = fixture();
        await expect(f.window.TavernHelper.getCharacter('Ada')).resolves.toEqual(snapshot().data);
        expect(f.calls.map(call => call.operation)).toEqual(['characters.read', 'characters.release']);
        expect(f.calls[1].args).toEqual({ readId: 'bound-read' });
        const updater = jest.fn(() => { throw new Error('Updater failure'); });
        await expect(f.window.TavernHelper.updateCharacterWith('Ada', updater)).rejects.toThrow('Updater failure');
        await expect(f.window.TavernHelper.replaceCharacter('Ada', { description: undefined })).rejects.toThrow('lossless JSON');
        await expect(f.window.TavernHelper.updateCharacterWith('Ada', () => ({ description: undefined }))).rejects.toThrow('lossless JSON');
        expect(f.calls.map(call => call.operation)).toEqual(['characters.read', 'characters.release', 'characters.read', 'characters.release', 'characters.read', 'characters.release', 'characters.read', 'characters.release']);
        await expect(f.window.TavernHelper.updateCharacterWith('Ada', value => ({ ...value, description: 'After local failures' }))).resolves.toMatchObject({ description: 'After local failures' });
        expect(f.calls.map(call => call.operation).slice(-2)).toEqual(['characters.read', 'characters.commit']);
        expect(updater).toHaveBeenCalledTimes(1);
    });
    test.each([
        ['unverified', { released: false, fresh: true }],
        ['lost', () => { throw new Error('Lost release response'); }],
    ])('%s cleanup retires the adapter and is never replayed', async (_label, releaseReceipt) => {
        const f = fixture({ releaseReceipt });
        await expect(f.window.TavernHelper.updateCharacterWith('Ada', () => { throw new Error('Updater failure'); })).rejects.toThrow();
        await expect(f.window.TavernHelper.getCharacter('Ada')).rejects.toThrow('approval');
        expect(f.calls.map(call => call.operation)).toEqual(['characters.read', 'characters.release']);
    });

    test('an updater exception or unknown save never retries the updater, read or write', async () => {
        const f = fixture(), updater = jest.fn(() => { throw new Error('Updater failure'); });
        await expect(f.window.TavernHelper.updateCharacterWith('current', updater)).rejects.toThrow('Updater failure');
        expect(f.calls).toHaveLength(2); expect(updater).toHaveBeenCalledTimes(1);
        const failed = fixture({ onRequest(operation) { if (operation === 'characters.read') return snapshot(); throw new Error('Unknown outcome'); } });
        const once = jest.fn(value => value);
        await expect(failed.window.TavernHelper.updateCharacterWith('current', once)).rejects.toThrow('Unknown outcome');
        expect(once).toHaveBeenCalledTimes(1);
        expect(failed.calls.map(call => call.operation)).toEqual(['characters.read', 'characters.commit']);
        await expect(failed.window.TavernHelper.updateCharacterWith('current', once)).rejects.toThrow('approval');
        expect(once).toHaveBeenCalledTimes(1);
        expect(failed.calls).toHaveLength(2);
    });
    test('refuses malformed read receipts before executing browser code', async () => {
        const f = fixture({ read: { ...snapshot(), revision: undefined } }), updater = jest.fn(value => value);
        await expect(f.window.TavernHelper.updateCharacterWith('current', updater)).rejects.toThrow('verified result');
        expect(updater).not.toHaveBeenCalled();
    });
    test('create defaults to an empty character and immediate source list rendering intent', async () => {
        const f = fixture();
        await expect(f.window.TavernHelper.createCharacter('New')).resolves.toBe(true);
        expect(f.calls).toEqual([{ operation: 'characters.create', args: { name: 'New', character: {}, mode: 'create', render: 'immediate' } }]);
        await expect(f.window.TavernHelper.getCharacter('current')).rejects.toThrow('approval');
    });

    test.each(['debounced', 'immediate', 'none'])('existing upsert returns false and preserves %s replacement intent', async render => {
        const f = fixture({ onRequest: (_operation, args) => createReceipt(args, { value: false, render: renderReceipt(args.render) }) });
        await expect(f.window.TavernHelper.createOrReplaceCharacter('Ada', { description: 'Replaced' }, { render })).resolves.toBe(false);
        expect(f.calls).toEqual([{ operation: 'characters.create', args: { name: 'Ada', character: { description: 'Replaced' }, mode: 'upsert', render } }]);
        await expect(f.window.TavernHelper.deleteCharacter('Ada')).rejects.toThrow('approval');
    });

    test('new upsert returns true with immediate create intent despite replacement options', async () => {
        const f = fixture();
        await expect(f.window.TavernHelper.createOrReplaceCharacter('New', {}, { render: 'none' })).resolves.toBe(true);
        expect(f.calls[0].args).toEqual({ name: 'New', character: {}, mode: 'upsert', render: 'none' });
    });

    test('upsert defaults to empty data and debounced replacement intent', async () => {
        const f = fixture({ onRequest: (_operation, args) => createReceipt(args, { value: false, render: renderReceipt('debounced') }) });
        await expect(f.window.TavernHelper.createOrReplaceCharacter('Ada')).resolves.toBe(false);
        expect(f.calls[0].args).toEqual({ name: 'Ada', character: {}, mode: 'upsert', render: 'debounced' });
    });

    test.each([
        ['existing create', 'createCharacter', 'Ada', false, 'Ada', 'read-revision'],
        ['reserved create', 'createCharacter', 'current', false, null, null],
        ['missing-current upsert', 'createOrReplaceCharacter', 'current', true, null, null],
    ])('%s returns the source boolean without retiring approval', async (_label, method, name, value, id, revision) => {
        const f = fixture({ onRequest: (operation, args) => operation === 'characters.read' ? snapshot() : createReceipt(args, { value, id, revision, requiresReview: false }) });
        await expect(f.window.TavernHelper[method](name)).resolves.toBe(value);
        await expect(f.window.TavernHelper.getCharacter('Ada')).resolves.toEqual(snapshot().data);
        await expect(f.window.TavernHelper[method](name)).resolves.toBe(value);
        expect(f.calls.map(call => call.operation)).toEqual(['characters.create', 'characters.read', 'characters.release', 'characters.create']);
    });

    test.each([undefined, {}, { delete_chats: true }, { delete_chats: false }])('delete carries an explicit boolean for source options %j', async options => {
        const f = fixture();
        await expect(f.window.TavernHelper.deleteCharacter('Ada.png', options)).resolves.toBe(true);
        expect(f.calls).toEqual([{ operation: 'characters.delete', args: { name: 'Ada.png', deleteChats: options?.delete_chats ?? true } }]);
        await expect(f.window.TavernHelper.createCharacter('New')).rejects.toThrow('approval');
    });

    test('missing delete returns false and leaves approval usable', async () => {
        const f = fixture({ onRequest: operation => operation === 'characters.read' ? snapshot() : deleteReceipt(false) });
        await expect(f.window.TavernHelper.deleteCharacter('Missing')).resolves.toBe(false);
        await expect(f.window.TavernHelper.getCharacter('current')).resolves.toEqual(snapshot().data);
    });

    test('disabled approval replaces all old writers and never invokes them', async () => {
        const old = jest.fn(() => { throw new Error('Old writer'); });
        const f = fixture({ enabled: false, helper: { importRawCharacter: old, createCharacter: old, createOrReplaceCharacter: old, deleteCharacter: old, replaceCharacter: old, updateCharacterWith: old } });
        for (const method of ['importRawCharacter', 'createCharacter', 'createOrReplaceCharacter', 'deleteCharacter']) {
            await expect(f.window.TavernHelper[method]('Ada')).rejects.toThrow('disabled');
        }
        expect(old).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
    });

    test.each(['importRawCharacter', 'createCharacter', 'createOrReplaceCharacter', 'deleteCharacter', 'replaceCharacter', 'updateCharacterWith'])('%s cannot race an in-flight updater', async method => {
        const f = fixture(), entered = deferred(), resume = deferred(), updater = jest.fn(value => value);
        const pending = f.window.TavernHelper.updateCharacterWith('Ada', async value => { entered.resolve(); await resume.promise; return value; });
        await entered.promise;
        await expect(f.window.TavernHelper[method]('Ada', method === 'updateCharacterWith' ? updater : {})).rejects.toThrow('in flight');
        expect(f.calls.map(call => call.operation)).toEqual(['characters.read']);
        expect(updater).not.toHaveBeenCalled();
        resume.resolve();
        await pending;
    });

    test.each(['createCharacter', 'createOrReplaceCharacter', 'deleteCharacter'])('%s holds the mutation slot until its no-op receipt arrives', async method => {
        const response = deferred(), entered = deferred();
        const f = fixture({ onRequest: () => { entered.resolve(); return response.promise; } });
        const pending = f.window.TavernHelper[method]('current');
        await entered.promise;
        await expect(f.window.TavernHelper.replaceCharacter('Ada', {})).rejects.toThrow('in flight');
        expect(f.calls).toHaveLength(1);
        response.resolve(method === 'deleteCharacter' ? deleteReceipt(false) : createReceipt({}, { value: method === 'createOrReplaceCharacter', requiresReview: false, id: null, revision: null }));
        await pending;
    });

    test.each(['Blob', 'File'])('encodes exact bytes from a native %s with a foreign prototype without invoking own properties', async kind => {
        const bytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
        const blob = kind === 'File' ? new File([bytes], 'foreign.png') : new Blob([bytes]);
        Object.setPrototypeOf(blob, vm.runInNewContext('Object.prototype'));
        expect(blob instanceof Blob).toBe(false);
        const getter = jest.fn(() => { throw new Error('Do not inspect Blob properties'); });
        Object.defineProperty(blob, 'arrayBuffer', { get: getter });
        Object.defineProperty(blob, 'credential', { get: getter, enumerable: true });
        const f = fixture();
        await expect(f.window.TavernHelper.createCharacter('New', { avatar: blob })).resolves.toBe(true);
        expect(f.calls[0].args.character.avatar).toEqual({ $browserBlob: { encoding: 'base64', data: Buffer.from(bytes).toString('base64') } });
        expect(getter).not.toHaveBeenCalled();
    });

    test.each([0, 1, 2, 3, 16385])('encodes %i avatar bytes including base64 padding and chunk boundaries', async size => {
        const bytes = Uint8Array.from({ length: size }, (_value, index) => index % 256), f = fixture();
        await f.window.TavernHelper.createCharacter('New', { avatar: new Blob([bytes]) });
        expect(f.calls[0].args.character.avatar.$browserBlob.data).toBe(Buffer.from(bytes).toString('base64'));
    });

    test('rejects oversized avatars before reading bytes or dispatching a write', async () => {
        const f = fixture();
        await expect(f.window.TavernHelper.createCharacter('New', { avatar: new Blob([new Uint8Array(4 * 1024 * 1024 + 1)]) })).rejects.toThrow('4 MiB');
        expect(f.request).not.toHaveBeenCalled();
        await expect(f.window.TavernHelper.getCharacter('current')).resolves.toEqual(snapshot().data);
    });

    test('does not fetch avatar URLs or mutate caller data while encoding', async () => {
        const character = Object.freeze({ avatar: 'https://invalid.example/avatar.png', description: 'Original', extensions: Object.freeze({ values: Object.freeze([1, 2]) }) });
        const f = fixture();
        await f.window.TavernHelper.createCharacter('New', character);
        expect(f.calls[0].args.character).toEqual(character);
        expect(f.calls[0].args.character).not.toBe(character);
        expect(character.avatar).toBe('https://invalid.example/avatar.png');
    });

    test.each([
        ['undefined', () => ({ description: undefined })],
        ['NaN', () => ({ extensions: { value: NaN } })],
        ['infinity', () => ({ extensions: { value: Infinity } })],
        ['sparse arrays', () => ({ first_messages: [, 'Hello'] })],
        ['array properties', () => ({ first_messages: Object.assign(['Hello'], { extra: 1 }) })],
        ['hidden keys', () => Object.defineProperty({}, 'description', { value: 'Hidden' })],
        ['symbol keys', () => ({ [Symbol('hidden')]: 'value' })],
        ['cycles', () => { const value = {}; value.extensions = value; return value; }],
        ['forged Blob envelope', () => ({ avatar: { $browserBlob: { encoding: 'base64', data: 'AA==' } } })],
        ['nested Blob', () => ({ extensions: { value: new Blob(['data']) } })],
        ['spoofed Blob', () => ({ avatar: { [Symbol.toStringTag]: 'Blob', arrayBuffer() { return new ArrayBuffer(0); } } })],
    ])('rejects %s without dispatching or losing approval', async (_label, make) => {
        const f = fixture();
        await expect(f.window.TavernHelper.createCharacter('New', make())).rejects.toThrow();
        expect(f.request).not.toHaveBeenCalled();
        await expect(f.window.TavernHelper.getCharacter('current')).resolves.toEqual(snapshot().data);
    });

    test('rejects getters without executing them, including avatar and options getters', async () => {
        const getter = jest.fn(() => { throw new Error('Getter ran'); }), f = fixture();
        for (const key of ['avatar', 'description']) {
            await expect(f.window.TavernHelper.createCharacter('New', Object.defineProperty({}, key, { get: getter, enumerable: true }))).rejects.toThrow('accessors');
        }
        await expect(f.window.TavernHelper.createOrReplaceCharacter('New', {}, Object.defineProperty({}, 'render', { get: getter, enumerable: true }))).rejects.toThrow('options');
        await expect(f.window.TavernHelper.deleteCharacter('Ada', Object.defineProperty({}, 'delete_chats', { get: getter, enumerable: true }))).rejects.toThrow('options');
        expect(getter).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
    });

    test.each([
        ['missing', () => undefined],
        ['outer envelope', args => ({ status: 'done', result: createReceipt(args) })],
        ['duplicate', args => createReceipt(args, { fresh: false })],
        ['missing revision', args => createReceipt(args, { revision: null })],
        ['no review on mutation', args => createReceipt(args, { requiresReview: false })],
        ['unknown field', args => createReceipt(args, { extra: true })],
        ['performed render', args => createReceipt(args, { render: { ...renderReceipt('immediate'), performed: true } })],
        ['wrong render', args => createReceipt(args, { render: renderReceipt('debounced') })],
        ['wrong reason', args => createReceipt(args, { render: { ...renderReceipt('immediate'), reason: 'rendered' } })],
    ])('rejects %s create receipts and retires without replaying or using old writers', async (_label, result) => {
        const old = jest.fn(), f = fixture({ helper: { createCharacter: old }, onRequest: (_operation, args) => result(args) });
        await expect(f.window.TavernHelper.createCharacter('New')).rejects.toThrow('verified receipt');
        await expect(f.window.TavernHelper.createCharacter('New')).rejects.toThrow('approval');
        expect(f.request).toHaveBeenCalledTimes(1); expect(old).not.toHaveBeenCalled();
    });

    test.each([
        ['duplicate', { fresh: false }], ['invalid boolean', { value: 1 }], ['incorrect review', { requiresReview: false }],
        ['missing render', { render: undefined }], ['extra field', { extra: true }],
    ])('rejects %s deletion receipts without replay', async (_label, overrides) => {
        const f = fixture({ onRequest: () => ({ ...deleteReceipt(), ...overrides }) });
        await expect(f.window.TavernHelper.deleteCharacter('Ada')).rejects.toThrow('verified receipt');
        await expect(f.window.TavernHelper.deleteCharacter('Ada')).rejects.toThrow('approval');
        expect(f.request).toHaveBeenCalledTimes(1);
    });

    test('duplicate commit receipts never authorize updater success', async () => {
        const f = fixture({ onRequest: (operation, args) => operation === 'characters.read' ? snapshot() : { id: 'Ada', revision: 'saved', requiresReview: true, fresh: false, render: renderReceipt(args.render) } });
        const updater = jest.fn(value => value);
        await expect(f.window.TavernHelper.updateCharacterWith('Ada', updater)).rejects.toThrow('verified receipt');
        await expect(f.window.TavernHelper.updateCharacterWith('Ada', updater)).rejects.toThrow('approval');
        expect(updater).toHaveBeenCalledTimes(1);
    });

    test.each(['createCharacter', 'createOrReplaceCharacter', 'deleteCharacter'])('a lost %s reply retires the bridge without retry', async method => {
        const f = fixture({ onRequest: () => { throw new Error('Lost response'); } });
        await expect(f.window.TavernHelper[method]('Ada')).rejects.toThrow('Lost response');
        await expect(f.window.TavernHelper[method]('Ada')).rejects.toThrow('approval');
        expect(f.request).toHaveBeenCalledTimes(1);
    });

    test.each(['pagehide', 'freeze', 'dispose'])('%s promptly cancels pending reads and ignores late replies', async event => {
        const response = deferred(), f = fixture({ onRequest: () => response.promise });
        const pending = f.window.TavernHelper.getCharacter('Ada');
        const rejection = expect(pending).rejects.toThrow(/disabled|approval/);
        if (event === 'dispose') f.adapter.dispose(); else f.listeners.get(event)();
        await rejection;
        response.resolve(snapshot());
        await expect(f.window.TavernHelper.getCharacter('Ada')).rejects.toThrow('approval');
        expect(f.request).toHaveBeenCalledTimes(1);
    });

    test.each(['pagehide', 'freeze', 'dispose'])('%s promptly rejects a waiting updater without waiting for its promise', async event => {
        const entered = deferred(), resume = deferred(), f = fixture();
        const pending = f.window.TavernHelper.updateCharacterWith('Ada', async value => { entered.resolve(); await resume.promise; return value; });
        await entered.promise;
        const rejection = expect(pending).rejects.toThrow(/disabled|approval/);
        if (event === 'dispose') f.adapter.dispose(); else f.listeners.get(event)();
        await rejection;
        resume.resolve();
        await Promise.resolve();
        expect(f.calls.map(call => call.operation)).toEqual(['characters.read']);
    });

    test.each(['pagehide', 'freeze', 'dispose'])('%s cancels a pending mutation and ignores its late no-op receipt', async event => {
        const response = deferred(), entered = deferred(), f = fixture({ onRequest: () => { entered.resolve(); return response.promise; } });
        const pending = f.window.TavernHelper.deleteCharacter('Missing');
        await entered.promise;
        const rejection = expect(pending).rejects.toThrow(/disabled|approval/);
        if (event === 'dispose') f.adapter.dispose(); else f.listeners.get(event)();
        await rejection;
        response.resolve(deleteReceipt(false));
        await expect(f.window.TavernHelper.deleteCharacter('Missing')).rejects.toThrow('approval');
        expect(f.request).toHaveBeenCalledTimes(1);
    });

    test('preserves inherited exports and managed method identities after accessor reassignment', async () => {
        const inherited = { getCharacterNames: () => ['Ada'], source: 'kept' }, generation = () => 'managed';
        let helper;
        const window = { addEventListener() {} };
        Object.defineProperty(window, 'TavernHelper', { configurable: true, get: () => helper, set(value) { value.generate = generation; helper = value; } });
        installBrowserCharacter(window, { enabled: false, request: jest.fn() });
        const first = Object.create(inherited);
        window.TavernHelper = first;
        expect(window.TavernHelper).toBe(first);
        expect(first.getCharacterNames()).toEqual(['Ada']);
        const managed = { ...first };
        window.TavernHelper = Object.create(inherited);
        expect(window.TavernHelper.generate).toBe(generation);
        expect(window.TavernHelper.source).toBe('kept');
        for (const method of ['createCharacter', 'createOrReplaceCharacter', 'deleteCharacter', 'replaceCharacter', 'updateCharacterWith']) {
            expect(window.TavernHelper[method]).toBe(managed[method]);
        }
    });
});

describe('serialized Slash deletion', () => {
    test('declining or losing confirmation releases the binding without retiring the realm', async () => {
        const f = fixture();
        await expect(f.adapter.remove('Ada.png', 'Ada', true, async () => false)).resolves.toBeNull();
        await expect(f.adapter.remove('Ada.png', 'Ada', false, async () => { throw Error('Cancelled'); })).rejects.toThrow('Cancelled');
        expect(f.calls.map(row => row.operation)).toEqual(['characters.read', 'characters.release', 'characters.read', 'characters.release']);
        expect(f.calls[0].args).toEqual({ avatar: 'Ada.png', expectedName: 'Ada' });
    });
    test('a repeated read never prompts; a retired realm cannot resume a delayed confirmation', async () => {
        const confirm = jest.fn(async () => true);
        await expect(fixture({ read: snapshot(false) }).adapter.remove('Ada.png', 'Ada', true, confirm)).rejects.toThrow('repeated');
        expect(confirm).not.toHaveBeenCalled();
        const f = fixture(), ready = deferred(), accepted = deferred();
        const pending = f.adapter.remove('Ada.png', 'Ada', false, () => { ready.resolve(); return accepted.promise; });
        await ready.promise;
        await expect(f.adapter.duplicate('Ada.png')).rejects.toThrow('in flight');
        f.adapter.dispose(); accepted.resolve(true);
        await expect(pending).rejects.toThrow('approval');
        expect(f.calls.map(row => row.operation)).toEqual(['characters.read']);
    });
    test.each([{ fresh: false }, { avatar: 'Other.png' }, { deletedChats: ['retained'] }, { requiresReview: false }])('rejects mismatched deletion receipts %# without replay', async override => {
        const f = fixture({ onRequest: op => op === 'characters.read' ? snapshot() : { fresh: true, avatar: 'Ada.png', deletedChats: [], requiresReview: true, ...override } });
        await expect(f.adapter.remove('Ada.png', 'Ada', false, async () => true)).rejects.toThrow('verified receipt');
        await expect(f.adapter.remove('Ada.png', 'Ada', false, async () => true)).rejects.toThrow('approval');
        expect(f.calls.map(row => row.operation)).toEqual(['characters.read', 'characters.source-delete']);
    });
});

describe('serialized character duplication', () => {
    const receipt = (overrides = {}) => ({ oldAvatar: 'Ada.png', newAvatar: 'Ada_3.png', requiresReview: true, fresh: true, ...overrides });

    test('a selection requires a fresh revision but only the avatar pair is delivered to listeners', async () => {
        const f = fixture({ onRequest: () => receipt({ selectRevision: 'saved' }) });
        await expect(f.adapter.duplicate('Ada.png', true)).resolves.toStrictEqual({ oldAvatar: 'Ada.png', newAvatar: 'Ada_3.png' });
        for (const invalid of [receipt(), receipt({ selectRevision: 'saved', fresh: false })]) {
            const stale = fixture({ onRequest: () => invalid });
            await expect(stale.adapter.duplicate('Ada.png', true)).rejects.toThrow('verified receipt');
        }
    });
    test('returns only the verified avatar pair, retires approval and stays off TavernHelper', async () => {
        const pair = { oldAvatar: '原文 (v.2)_1.png', newAvatar: '原文 (v.2)_4.png' };
        const f = fixture({ onRequest: () => receipt(pair) });
        expect(f.window.TavernHelper).not.toHaveProperty('duplicate');
        f.window.TavernHelper = {};
        expect(f.window.TavernHelper).not.toHaveProperty('duplicate');
        await expect(f.adapter.duplicate(pair.oldAvatar)).resolves.toStrictEqual(pair);
        await expect(f.adapter.duplicate(pair.oldAvatar)).rejects.toThrow('approval');
        await expect(f.window.TavernHelper.getCharacter('current')).rejects.toThrow('approval');
        expect(f.calls).toEqual([{ operation: 'characters.duplicate', args: { avatar: pair.oldAvatar } }]);
    });

    test('rejects non-filenames locally without consuming approval', async () => {
        const f = fixture({ onRequest: () => receipt() });
        for (const avatar of [null, {}, '', 'current', 'Ada', '.png', 'Ada.PNG', ' Ada.png', '../Ada.png', 'dir\\Ada.png', 'Ada\0.png', `${'原'.repeat(81)}.png`]) {
            await expect(f.adapter.duplicate(avatar)).rejects.toThrow(/avatar/);
        }
        expect(f.request).not.toHaveBeenCalled();
        await expect(f.adapter.duplicate('Ada.png')).resolves.toEqual({ oldAvatar: 'Ada.png', newAvatar: 'Ada_3.png' });
    });

    test.each([
        ['missing result', undefined],
        ['outer envelope', { status: 'done', result: receipt() }],
        ['observation', receipt({ fresh: false })],
        ['non-boolean freshness', receipt({ fresh: 1 })],
        ['no review', receipt({ requiresReview: false })],
        ['wrong source', receipt({ oldAvatar: 'ada.png' })],
        ['same destination', receipt({ newAvatar: 'Ada.png' })],
        ['missing destination', receipt({ newAvatar: undefined })],
        ['bare ID', receipt({ newAvatar: 'Ada_3' })],
        ['unsafe destination', receipt({ newAvatar: '../Ada_3.png' })],
        ['oversized destination', receipt({ newAvatar: `${'原'.repeat(81)}.png` })],
        ['unexpected field', receipt({ selected: true })],
        ['hidden field', Object.defineProperty(receipt(), 'extra', { value: true })],
    ])('rejects %s receipts and blocks replay', async (_label, result) => {
        const f = fixture({ onRequest: () => result });
        await expect(f.adapter.duplicate('Ada.png')).rejects.toThrow('verified receipt');
        await expect(f.adapter.duplicate('Ada.png')).rejects.toThrow('approval');
        expect(f.request).toHaveBeenCalledTimes(1);
    });

    test('does not invoke an avatar getter on an invalid receipt', async () => {
        const getter = jest.fn(() => 'Ada_3.png');
        const f = fixture({ onRequest: () => Object.defineProperty(receipt(), 'newAvatar', { get: getter, enumerable: true }) });
        await expect(f.adapter.duplicate('Ada.png')).rejects.toThrow('verified receipt');
        expect(getter).not.toHaveBeenCalled();
    });

    test('rejects disabled approval and never retries a lost response', async () => {
        const disabled = fixture({ enabled: false });
        await expect(disabled.adapter.duplicate('Ada.png')).rejects.toThrow('disabled');
        expect(disabled.request).not.toHaveBeenCalled();
        const f = fixture({ onRequest: () => { throw new Error('Lost response'); } });
        await expect(f.adapter.duplicate('Ada.png')).rejects.toThrow('Lost response');
        await expect(f.adapter.duplicate('Ada.png')).rejects.toThrow('approval');
        expect(f.request).toHaveBeenCalledTimes(1);
    });

    test('shares one mutation slot with settings and public writers without queuing', async () => {
        const response = deferred();
        const f = fixture({ onRequest: operation => operation === 'characters.delete' ? response.promise : receipt() });
        const deleting = f.window.TavernHelper.deleteCharacter('Missing');
        await expect(f.adapter.duplicate('Ada.png')).rejects.toThrow('in flight');
        response.resolve(deleteReceipt(false));
        await deleting;
        const copying = f.adapter.duplicate('Ada.png');
        const competing = [f.adapter.duplicate('Ada.png'), f.adapter.writeSettings('Ada.png', {}), f.window.TavernHelper.deleteCharacter('Ada')];
        await Promise.all(competing.map(promise => expect(promise).rejects.toThrow('in flight')));
        await expect(copying).resolves.toEqual({ oldAvatar: 'Ada.png', newAvatar: 'Ada_3.png' });
        expect(f.calls.map(call => call.operation)).toEqual(['characters.delete', 'characters.duplicate']);
    });

    test.each(['pagehide', 'freeze', 'dispose'])('%s rejects a pending duplicate and ignores late success', async event => {
        const response = deferred(), f = fixture({ onRequest: () => response.promise });
        const pending = f.adapter.duplicate('Ada.png');
        const rejection = expect(pending).rejects.toThrow('approval');
        if (event === 'dispose') f.adapter.dispose(); else f.listeners.get(event)();
        await rejection;
        response.resolve(receipt());
        await expect(f.adapter.duplicate('Ada.png')).rejects.toThrow('approval');
        expect(f.request).toHaveBeenCalledTimes(1);
    });
});

describe('serialized raw character Blob import', () => {
    const receipt = (overrides = {}) => ({ id: 'Actual', revision: 'saved', requestedAvatar: 'Actual.v1.png', requiresReview: true, fresh: true,
        response: { status: 200, statusText: 'OK', headers: { 'Content-Type': 'application/json' }, body: '{"file_name":"Actual"}' }, ...overrides });
    test.each(['Blob', 'File'])('returns a genuine Response for exact foreign %s bytes without reading caller properties', async kind => {
        const bytes = new Uint8Array([0, 128, 255, 1, 2]);
        const blob = kind === 'File' ? new File([bytes], 'ignored.json', { type: 'application/json' }) : new Blob([bytes], { type: 'application/json' });
        Object.setPrototypeOf(blob, vm.runInNewContext('Object.prototype'));
        const getter = jest.fn(() => { throw Error('Caller getter'); });
        Object.defineProperty(blob, 'arrayBuffer', { get: getter });
        const f = fixture({ onRequest: () => receipt() });
        const response = await f.window.TavernHelper.importRawCharacter('Actual.v1.png', blob);
        expect(response).toBeInstanceOf(Response); expect(response.ok).toBe(true);
        expect(await response.json()).toEqual({ file_name: 'Actual' });
        expect(response.headers.get('content-type')).toBe('application/json');
        expect(f.calls).toEqual([{ operation: 'characters.import-raw', args: { name: 'Actual.v1.png', dataBase64: 'AID/AQI=' } }]);
        expect(getter).not.toHaveBeenCalled();
        await expect(f.window.TavernHelper.importRawCharacter('Again', new Blob())).rejects.toThrow('approval');
    });
    test.each([
        ['JSON envelope', () => ({ encoding: 'base64', data: 'AA==' })],
        ['spoofed Blob', () => ({ [Symbol.toStringTag]: 'Blob', arrayBuffer() { throw Error('Fake'); } })],
        ['oversized Blob', () => new Blob([new Uint8Array(4 * 1024 * 1024 + 1)])],
    ])('rejects %s locally without dispatch or retiring valid approval', async (_label, make) => {
        const f = fixture();
        await expect(f.window.TavernHelper.importRawCharacter('Actual', make())).rejects.toThrow();
        expect(f.request).not.toHaveBeenCalled();
        await expect(f.window.TavernHelper.getCharacter('current')).resolves.toEqual(snapshot().data);
    });
    test.each([
        ['duplicate', () => receipt({ fresh: false })],
        ['missing review', () => receipt({ requiresReview: false })],
        ['wrong file', () => receipt({ response: { ...receipt().response, body: '{"file_name":"Different"}' } })],
        ['fake HTTP failure', () => receipt({ response: { ...receipt().response, status: 400 } })],
        ['unknown outcome', () => { throw Error('Unknown publication'); }],
    ])('retires on %s without replaying a dispatched import', async (_label, result) => {
        const f = fixture({ onRequest: result });
        await expect(f.window.TavernHelper.importRawCharacter('Actual', new Blob(['PNG']))).rejects.toThrow();
        await expect(f.window.TavernHelper.importRawCharacter('Actual', new Blob(['PNG']))).rejects.toThrow('approval');
        expect(f.request).toHaveBeenCalledTimes(1);
    });
    test.each(['pagehide', 'freeze', 'dispose'])('%s promptly rejects import and ignores a late success receipt', async event => {
        const entered = deferred(), response = deferred();
        const f = fixture({ onRequest() { entered.resolve(); return response.promise; } });
        const pending = f.window.TavernHelper.importRawCharacter('Actual', new Blob(['PNG']));
        await entered.promise;
        const rejection = expect(pending).rejects.toThrow(/disabled|approval/);
        if (event === 'dispose') f.adapter.dispose(); else f.listeners.get(event)();
        await rejection; response.resolve(receipt());
        expect(f.request).toHaveBeenCalledTimes(1);
    });
});
