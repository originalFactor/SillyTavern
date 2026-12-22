import fs from 'node:fs';
import vm from 'node:vm';
import { Blob, File } from 'node:buffer';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import { describe, expect, jest, test } from '@jest/globals';

function serializedInstaller(file, name) {
    const source = fs.readFileSync(new URL(`../src/headless/${file}.ts`, import.meta.url), 'utf8');
    const implementation = {};
    new Function('exports', 'require', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(implementation, () => ({}));
    return new Function(`return (${implementation[name].toString()});`)();
}
const installBrowserPersonas = serializedInstaller('tavern-helper-browser-personas-bootstrap', 'installBrowserPersonas');
const sourcePersona = () => ({
    avatar_id: 'ada.png', avatar: 'ada.png', name: 'Ada', title: 'Captain', description: 'Original',
    position: 0, depth: 2, role: 0, lorebook: '', connections: [{ type: 'character', id: 'character-a' }], is_default: false,
});
const inspected = (name, persona = sourcePersona()) => ({ readId: 'bound-read', name, revision: 'catalog-revision', persona, fresh: true });
const committed = (args, exists = true) => ({
    value: args.mode === 'replace' ? null : !exists, requiresReview: !(args.mode === 'create' && exists), fresh: true,
    render: { requested: args.render, performed: false, reason: 'approval-required' },
});
function deferred() {
    const { promise, resolve, reject } = Promise.withResolvers();
    return { promise, resolve, reject };
}
function fixture({ enabled = true, exists = true, inspect, commit, remove, release, helper, window: suppliedWindow } = {}) {
    const listeners = new Map();
    const oldWriter = jest.fn(() => { throw new Error('The source writer must not run'); });
    const original = helper ?? {
        createPersona: oldWriter, createOrReplacePersona: oldWriter, replacePersona: oldWriter, updatePersonaWith: oldWriter,
        getPersona: jest.fn(() => sourcePersona()), getPersonaNames: jest.fn(() => ['Ada']), getPersonaIds: jest.fn(() => ['ada.png']),
        getCurrentPersonaName: jest.fn(() => 'Ada'), getCurrentPersonaId: jest.fn(() => 'ada.png'),
        getPersonaAvatarPath: jest.fn(() => '/User Avatars/ada.png'), deletePersona: oldWriter,
    };
    const sourceMethods = { ...original };
    const window = suppliedWindow ?? { TavernHelper: original };
    window.TavernHelper ??= original;
    window.Blob ??= Blob;
    window.btoa = value => Buffer.from(value, 'binary').toString('base64');
    window.addEventListener = (event, callback) => {
        const callbacks = listeners.get(event) ?? [];
        callbacks.push(callback);
        listeners.set(event, callbacks);
    };
    const request = jest.fn(async (operation, args) => {
        if (operation === 'personas.inspect') return inspect ? inspect(args) : inspected(args.name, exists ? args.intent === 'create' ? { avatar_id: 'ada.png', name: args.name } : sourcePersona() : null);
        if (operation === 'personas.commit') return commit ? commit(args) : committed(args, exists);
        if (operation === 'personas.release') return release ? release(args) : { released: true, fresh: true };
        if (operation === 'personas.delete') return remove ? remove(args) : { value: exists, requiresReview: exists, fresh: true,
            render: { requested: 'immediate', performed: false, reason: 'approval-required' } };
        throw new Error(`Unexpected operation: ${operation}`);
    });
    const host = { enabled, request };
    const adapter = installBrowserPersonas(window, host);
    return { window, helper: window.TavernHelper, sourceMethods, oldWriter, host, request, adapter,
        lifecycle: event => { for (const callback of listeners.get(event) ?? []) callback(); } };
}
const commitCalls = fixture => fixture.request.mock.calls.filter(([operation]) => operation === 'personas.commit');

describe('serialized source Persona writes', () => {
    test.each([
        ['createPersona', false, true, 'create'],
        ['createOrReplacePersona', false, true, 'upsert'],
        ['createOrReplacePersona', true, false, 'upsert'],
        ['replacePersona', true, undefined, 'replace'],
    ])('%s returns the source value for existing=%s', async (method, exists, expected, mode) => {
        const f = fixture({ exists });
        const value = { description: 'Changed' };
        await expect(f.helper[method]('Ada', value)).resolves.toBe(expected);
        expect(f.request.mock.calls).toEqual([
            ['personas.inspect', { name: 'Ada', ...(mode === 'create' ? { intent: 'create' } : {}) }],
            ['personas.commit', { readId: 'bound-read', name: 'Ada', expectedRevision: 'catalog-revision', mode, persona: value, render: 'debounced' }],
        ]);
        expect(f.oldWriter).not.toHaveBeenCalled();
        await expect(f.helper.createPersona('Another')).rejects.toThrow(/approval|disabled/i);
    });

    test('existing create uses managed inspection, returns false, and does not consume approval', async () => {
        const f = fixture();
        await expect(f.helper.createPersona('Ada', { invalid: undefined })).resolves.toBe(false);
        await expect(f.helper.createPersona('Ada')).resolves.toBe(false);
        expect(f.request.mock.calls).toEqual([['personas.inspect', { name: 'Ada', intent: 'create' }], ['personas.release', { readId: 'bound-read' }], ['personas.inspect', { name: 'Ada', intent: 'create' }], ['personas.release', { readId: 'bound-read' }]]);
        expect(f.oldWriter).not.toHaveBeenCalled();
    });

    test('creation consumes an existence-only guard, while replacement still requires an unambiguous target', async () => {
        const f = fixture({ inspect: args => {
            if (args.intent === 'create') return inspected(args.name, { avatar_id: 'first.png', name: 'Twin' });
            throw new Error('Persona name is ambiguous.');
        } });
        await expect(f.helper.createPersona('tWiN', { invalid: undefined })).resolves.toBe(false);
        await expect(f.helper.replacePersona('tWiN', {})).rejects.toThrow(/ambiguous/);
        await expect(f.helper.createPersona('tWiN')).resolves.toBe(false);
        expect(commitCalls(f)).toEqual([]);
        expect(f.oldWriter).not.toHaveBeenCalled();
    });

    test.each([
        { avatar_id: 'ada.png' }, { name: 'Ada' }, { avatar_id: '../ada.png', name: 'Ada' },
        { avatar_id: 'ada.png', name: 'Other' }, { avatar_id: 'ada.png', name: 'Ada', private_descriptor: { secret: true } },
    ])('rejects an unverified creation-name guard before returning a false no-op: %j', async persona => {
        const f = fixture({ inspect: args => inspected(args.name, persona) });
        await expect(f.helper.createPersona('Ada')).rejects.toThrow(/creation inspection/);
        expect(commitCalls(f)).toEqual([]);
        expect(f.oldWriter).not.toHaveBeenCalled();
    });

    test.each(['current', '', 'ada.png', 'aDa'])('preserves the exact request binding for %s', async name => {
        const f = fixture();
        await f.helper.replacePersona(name, {});
        expect(f.request.mock.calls[0]).toEqual(['personas.inspect', { name }]);
        expect(commitCalls(f)[0][1]).toMatchObject({ readId: 'bound-read', name, expectedRevision: 'catalog-revision' });
    });

    test('a create race returning a fresh no-op false receipt does not consume approval', async () => {
        const f = fixture({ exists: false, commit: args => ({ ...committed(args, true), value: false, requiresReview: false }) });
        await expect(f.helper.createPersona('New')).resolves.toBe(false);
        await expect(f.helper.createPersona('New')).resolves.toBe(false);
        expect(commitCalls(f)).toHaveLength(2);
    });

    test('upsert of current with no selected Persona returns false without committing or consuming approval', async () => {
        const f = fixture({ exists: false });
        await expect(f.helper.createOrReplacePersona('current')).resolves.toBe(false);
        expect(commitCalls(f)).toEqual([]);
        await expect(f.helper.createPersona('New')).resolves.toBe(true);
    });

    test('missing-name upsert with a registered avatar_id accepts a false no-op receipt without consuming approval', async () => {
        const f = fixture({ exists: false, commit: args => ({ ...committed(args, false), value: false, requiresReview: false }) });
        const persona = { avatar_id: 'registered.png' };
        await expect(f.helper.createOrReplacePersona('New', persona)).resolves.toBe(false);
        await expect(f.helper.createOrReplacePersona('New', persona)).resolves.toBe(false);
        expect(commitCalls(f)).toHaveLength(2);
        expect(commitCalls(f)[0][1]).toMatchObject({ mode: 'upsert', persona });
    });

    test('existing-name upsert false is a replacement and requires review', async () => {
        const f = fixture({ commit: args => ({ ...committed(args, true), requiresReview: false }) });
        await expect(f.helper.createOrReplacePersona('Ada', {})).rejects.toThrow(/verified result/i);
        await expect(f.helper.createOrReplacePersona('Ada', {})).rejects.toThrow(/approval/i);
        expect(commitCalls(f)).toHaveLength(1);
    });

    test.each(['createPersona', 'createOrReplacePersona'])('%s preserves the omitted source empty partial default', async method => {
        const f = fixture({ exists: false });
        await expect(f.helper[method]('New')).resolves.toBe(true);
        expect(commitCalls(f)[0][1].persona).toEqual({});
    });

    test.each([null, undefined])('omits %p descriptor fields but commits explicit empty arrays, strings and zeroes', async empty => {
        const f = fixture();
        const patch = { name: empty, description: empty, title: '', position: empty, depth: 0, role: empty, lorebook: empty, connections: [] };
        await expect(f.helper.updatePersonaWith('Ada', () => patch)).resolves.toBe(patch);
        expect(commitCalls(f)[0][1].persona).toEqual({ title: '', depth: 0, connections: [] });
    });

    test.each(['replacePersona', 'updatePersonaWith'])('%s rejects a missing Persona without invoking an updater or old source writer', async method => {
        const f = fixture({ exists: false });
        const updater = jest.fn(() => ({}));
        await expect(f.helper[method]('Missing', method === 'updatePersonaWith' ? updater : {})).rejects.toThrow(/exist|ambiguous/i);
        expect(updater).not.toHaveBeenCalled();
        expect(commitCalls(f)).toEqual([]);
        expect(f.oldWriter).not.toHaveBeenCalled();
    });

    test.each(['debounced', 'immediate', 'none'])('bridges %s rendering intent without calling source rendering', async render => {
        const f = fixture();
        await f.helper.replacePersona('Ada', {}, { render });
        expect(commitCalls(f)[0][1].render).toBe(render);
        expect(f.oldWriter).not.toHaveBeenCalled();
    });

    test.each([null, [], { render: undefined }, { render: null }, { render: 'now' }, { unexpected: true }])('rejects unsupported options %p before inspecting', async options => {
        const f = fixture();
        await expect(f.helper.replacePersona('Ada', {}, options)).rejects.toThrow();
        expect(f.request).not.toHaveBeenCalled();
    });

    test('keeps genuine synchronous readers unchanged', () => {
        const f = fixture();
        for (const name of ['getPersona', 'getPersonaNames', 'getPersonaIds', 'getCurrentPersonaName', 'getCurrentPersonaId', 'getPersonaAvatarPath']) {
            expect(f.helper[name]).toBe(f.sourceMethods[name]);
        }
        expect(f.helper.getPersona('Ada')).toEqual(sourcePersona());
        expect(f.helper.getPersonaNames()).toEqual(['Ada']);
        expect(f.request).not.toHaveBeenCalled();
    });
});

describe('source Persona updaters', () => {
    test.each([false, true])('awaits an updater (async=%s) and returns its exact result object', async asynchronous => {
        const f = fixture();
        const result = { ...sourcePersona(), description: 'Updated', connections: [{ type: 'group', id: 'group-a' }] };
        const updater = jest.fn(value => {
            expect(value).toEqual(sourcePersona());
            expect(value).not.toHaveProperty('descriptor');
            expect(value.hasOwnProperty('description')).toBe(true);
            expect(value.connections[0].hasOwnProperty('type')).toBe(true);
            return asynchronous ? Promise.resolve(result) : result;
        });
        await expect(f.helper.updatePersonaWith('current', updater)).resolves.toBe(result);
        expect(updater).toHaveBeenCalledTimes(1);
        expect(commitCalls(f)[0][1].persona).toEqual(result);
        expect(commitCalls(f)[0][1].mode).toBe('replace');
    });

    test('does not write while an asynchronous updater is unfinished', async () => {
        const entered = deferred(), gate = deferred();
        const f = fixture();
        const result = { description: 'After await' };
        const operation = f.helper.updatePersonaWith('Ada', () => { entered.resolve(); return gate.promise; });
        await entered.promise;
        expect(commitCalls(f)).toEqual([]);
        gate.resolve(result);
        await expect(operation).resolves.toBe(result);
    });

    test('updater input is a detached source projection rather than the host snapshot object', async () => {
        const original = sourcePersona();
        const f = fixture({ inspect: args => inspected(args.name, original) });
        await f.helper.updatePersonaWith('Ada', value => {
            value.connections[0].id = 'changed';
            value.description = 'Changed';
            return value;
        });
        expect(original).toEqual(sourcePersona());
    });

    test('preserves raw descriptor fields for updater inspection while rejecting invalid returned writes', async () => {
        const original = { ...sourcePersona(), title: null, description: 42, position: 1, depth: '7', role: '2', lorebook: false, connections: null };
        const f = fixture({ inspect: args => inspected(args.name, original) });
        const updater = jest.fn(value => {
            expect(value).toEqual(original);
            expect(value).not.toBe(original);
            return value;
        });
        await expect(f.helper.updatePersonaWith('Ada', updater)).rejects.toThrow('Persona description must be a string');
        expect(updater).toHaveBeenCalledTimes(1);
        expect(commitCalls(f)).toEqual([]);
        expect(f.request.mock.calls.at(-1)).toEqual(['personas.release', { readId: 'bound-read' }]);
        expect(original.title).toBeNull();
    });

    test.each([undefined, null, {}, 'callback'])('rejects a non-function updater %p without a read', async updater => {
        const f = fixture();
        await expect(f.helper.updatePersonaWith('Ada', updater)).rejects.toThrow(/function/i);
        expect(f.request).not.toHaveBeenCalled();
    });

    test('a throwing or rejecting updater is never replayed or sent to the host', async () => {
        const f = fixture();
        const updater = jest.fn(async () => { throw new Error('Updater failed'); });
        await expect(f.helper.updatePersonaWith('Ada', updater)).rejects.toThrow('Updater failed');
        expect(updater).toHaveBeenCalledTimes(1);
        expect(commitCalls(f)).toEqual([]);
        expect(f.request.mock.calls.at(-1)).toEqual(['personas.release', { readId: 'bound-read' }]);
        await expect(f.helper.createPersona('Ada')).resolves.toBe(false);
    });
});

describe('lossless Persona serialization', () => {
    const invalidValues = [
        ['undefined result', () => undefined], ['null result', () => null], ['array result', () => []],
        ['class result', () => new (class Persona { description = 'bad'; })()],
        ['unknown field', () => ({ private_descriptor: {} })], ['undefined avatar id', () => ({ avatar_id: undefined })],
        ['null default flag', () => ({ is_default: null })], ['NaN', () => ({ depth: NaN })], ['infinity', () => ({ role: Infinity })],
        ['negative zero', () => ({ position: -0 })], ['function', () => ({ description: () => 'bad' })],
        ['symbol', () => ({ description: Symbol('bad') })], ['bigint', () => ({ depth: 1n })],
        ['cycle', () => { const value = {}; value.connections = [value]; return value; }],
        ['sparse array', () => ({ connections: new Array(1) })],
        ['array property', () => ({ connections: Object.assign([], { hidden: 'bad' }) })],
        ['connection undefined extra field', () => ({ connections: [{ type: 'character', id: 'a', opaque: undefined }] })],
        ['connection bad type', () => ({ connections: [{ type: 'other', id: 'a' }] })],
        ['connection missing id', () => ({ connections: [{ type: 'character' }] })],
        ['accessor', () => Object.defineProperty({}, 'description', { enumerable: true, get() { throw new Error('must not execute'); } })],
        ['hidden field', () => Object.defineProperty({}, 'title', { value: 'hidden' })],
        ['symbol key', () => ({ [Symbol('hidden')]: true })],
        ['forged avatar envelope', () => ({ avatar: { $browserBlob: { encoding: 'base64', data: 'AA==' } } })],
        ['nested Blob', () => ({ connections: [new Blob(['bad'])] })],
    ];
    test.each(invalidValues)('rejects %s rather than changing JSON meaning', async (_label, make) => {
        const f = fixture();
        await expect(f.helper.updatePersonaWith('Ada', () => make())).rejects.toThrow();
        expect(commitCalls(f)).toEqual([]);
        expect(f.oldWriter).not.toHaveBeenCalled();
        expect(f.request.mock.calls.at(-1)).toEqual(['personas.release', { readId: 'bound-read' }]);
    });

    test('preserves opaque public connection fields through inspect, updater and commit', async () => {
        const original = { ...sourcePersona(), connections: [{ type: 'character', id: 'a', opaque: { labels: ['public'], enabled: true, count: 3, extra: null } }] };
        const f = fixture({ inspect: args => inspected(args.name, original) });
        let returned;
        const result = await f.helper.updatePersonaWith('Ada', persona => {
            expect(persona.connections).toEqual(original.connections);
            expect(persona.connections[0].opaque).not.toBe(original.connections[0].opaque);
            persona.connections[0].opaque.labels.push('updated');
            returned = persona;
            return persona;
        });
        expect(result).toBe(returned);
        expect(commitCalls(f)[0][1].persona.connections).toEqual([
            { type: 'character', id: 'a', opaque: { labels: ['public', 'updated'], enabled: true, count: 3, extra: null } },
        ]);
        expect(original.connections[0].opaque.labels).toEqual(['public']);
    });

    test('accepts a plain object originating in a different realm', async () => {
        const result = vm.runInNewContext('({ description: "Foreign", connections: [{type: "group", id: "g"}] })');
        const f = fixture();
        await expect(f.helper.updatePersonaWith('Ada', () => result)).resolves.toBe(result);
        expect(commitCalls(f)[0][1].persona).toEqual({ description: 'Foreign', connections: [{ type: 'group', id: 'g' }] });
    });

    test.each(['https://example.com/avatar.png', 'data:image/png;base64,AA==', 'blob:source', '/avatars/ada.png', '../ada.png'])('does not fetch or bridge remote/path avatar %s', async avatar => {
        const f = fixture();
        await expect(f.helper.replacePersona('Ada', { avatar })).rejects.toThrow(/local|URL/i);
        expect(commitCalls(f)).toEqual([]);
    });

    test.each(['Blob', 'File', 'foreign prototype Blob', 'subclassed window Blob'])('encodes %s bytes only at avatar using the shared wire envelope', async kind => {
        const bytes = Uint8Array.from({ length: 20000 }, (_, index) => index % 256);
        const avatar = kind === 'File' ? new File([bytes], 'upload.dat', { type: 'application/octet-stream' }) : new Blob([bytes], { type: 'text/plain' });
        if (kind === 'foreign prototype Blob') {
            Object.setPrototypeOf(avatar, vm.runInNewContext('({})'));
            expect(avatar instanceof Blob).toBe(false);
        }
        const f = fixture({ window: { Blob: kind === 'subclassed window Blob' ? class extends Blob {} : Blob } });
        const result = { avatar };
        await expect(f.helper.updatePersonaWith('Ada', () => result)).resolves.toBe(result);
        expect(commitCalls(f)[0][1].persona).toEqual({ avatar: { $browserBlob: { encoding: 'base64', data: Buffer.from(bytes).toString('base64') } } });
    });

    test.each(['replacePersona', 'updatePersonaWith'])('%s encodes a real iframe Blob/File through the parent shell Blob subclass', async method => {
        const dom = new JSDOM('<iframe></iframe>', { runScripts: 'outside-only' });
        try {
            const parent = dom.window;
            const child = parent.document.querySelector('iframe').contentWindow;
            const nativePrototype = parent.Blob.prototype;
            // jsdom has real WebIDL Blob/File brands but no arrayBuffer in v26.
            // FileReader supplies only that missing reader; size validation below
            // still runs through the unmodified parent WebIDL getter on child objects.
            if (typeof nativePrototype.arrayBuffer !== 'function') Object.defineProperty(nativePrototype, 'arrayBuffer', {
                configurable: true, writable: true,
                value() {
                    return new Promise((resolve, reject) => {
                        const reader = new parent.FileReader();
                        reader.onload = () => resolve(reader.result);
                        reader.onerror = () => reject(reader.error);
                        reader.readAsArrayBuffer(this);
                    });
                },
            });
            const read = jest.spyOn(nativePrototype, 'arrayBuffer');
            parent.eval('window.Blob = class extends Blob {};');
            expect(Object.getOwnPropertyDescriptor(parent.Blob.prototype, 'size')).toBeUndefined();
            for (const kind of ['Blob', 'File']) {
                const avatar = kind === 'File' ? new child.File(['iframe bytes'], 'avatar.dat') : new child.Blob(['iframe bytes']);
                expect(avatar instanceof parent.Blob).toBe(false);
                const f = fixture({ window: parent });
                const result = child.eval('({ description: "From iframe" })');
                result.avatar = avatar;
                const input = method === 'updatePersonaWith' ? () => result : result;
                await expect(f.helper[method]('Ada', input)).resolves.toBe(method === 'updatePersonaWith' ? result : undefined);
                expect(commitCalls(f)[0][1].persona).toEqual({ description: 'From iframe', avatar: {
                    $browserBlob: { encoding: 'base64', data: Buffer.from('iframe bytes').toString('base64') },
                } });
            }
            read.mockClear();
            const oversized = new child.Blob([new Uint8Array(4 * 1024 * 1024 + 1)]);
            const f = fixture({ window: parent });
            await expect(f.helper.replacePersona('Ada', { avatar: oversized })).rejects.toThrow(/4 MiB/);
            expect(read).not.toHaveBeenCalled();
            expect(commitCalls(f)).toEqual([]);
            expect(f.request.mock.calls.at(-1)).toEqual(['personas.release', { readId: 'bound-read' }]);
            const forged = Object.create(child.Blob.prototype);
            await expect(f.helper.replacePersona('Ada', { avatar: forged })).rejects.toThrow(/Blob\/File/);
            expect(read).not.toHaveBeenCalled();
            expect(commitCalls(f)).toEqual([]);
        } finally { dom.window.close(); }
    });

    test('uses builtin Blob methods, not user-overridden methods, accessors or MIME claims', async () => {
        const avatar = new Blob(['opaque bytes'], { type: 'image/png' });
        avatar.arrayBuffer = jest.fn(() => { throw new Error('override'); });
        const accessor = jest.fn(() => { throw new Error('must not execute'); });
        Object.defineProperty(avatar, 'size', { get: accessor });
        Object.defineProperty(avatar, Symbol.toStringTag, { get: accessor });
        const f = fixture();
        await f.helper.replacePersona('Ada', { avatar });
        expect(avatar.arrayBuffer).not.toHaveBeenCalled();
        expect(accessor).not.toHaveBeenCalled();
        expect(commitCalls(f)[0][1].persona.avatar.$browserBlob.data).toBe(Buffer.from('opaque bytes').toString('base64'));
    });

    test('rejects accessor and toStringTag Blob spoofs without invoking their properties', async () => {
        const accessor = jest.fn(() => { throw new Error('must not execute'); });
        const avatar = Object.defineProperties({}, {
            size: { get: accessor }, arrayBuffer: { get: accessor }, [Symbol.toStringTag]: { get: accessor },
        });
        const f = fixture();
        await expect(f.helper.replacePersona('Ada', { avatar })).rejects.toThrow(/Blob\/File/);
        expect(accessor).not.toHaveBeenCalled();
        expect(commitCalls(f)).toEqual([]);
        expect(f.request.mock.calls.at(-1)).toEqual(['personas.release', { readId: 'bound-read' }]);
    });

    test('rejects a forged Blob and a raw avatar larger than 4 MiB', async () => {
        for (const avatar of [{ size: 1, arrayBuffer: async () => new ArrayBuffer(1) }, new Blob([new Uint8Array(4 * 1024 * 1024 + 1)])]) {
            const f = fixture();
            await expect(f.helper.replacePersona('Ada', { avatar })).rejects.toThrow(/Blob|4 MiB/i);
            expect(commitCalls(f)).toEqual([]);
        }
    });
    test('accepts the exact 4 MiB raw-byte boundary without oversized argument spreading', async () => {
        const bytes = new Uint8Array(4 * 1024 * 1024);
        bytes[bytes.length - 1] = 255;
        const f = fixture();
        await f.helper.replacePersona('Ada', { avatar: new Blob([bytes]) });
        expect(commitCalls(f)[0][1].persona.avatar.$browserBlob.data).toBe(Buffer.from(bytes).toString('base64'));
    });

    test('the updater never receives private or malformed inspect data', async () => {
        const updater = jest.fn(() => ({}));
        const f = fixture({ inspect: args => inspected(args.name, { ...sourcePersona(), private_descriptor: { secret: true } }) });
        await expect(f.helper.updatePersonaWith('Ada', updater)).rejects.toThrow(/supported fields/i);
        expect(updater).not.toHaveBeenCalled();
        expect(commitCalls(f)).toEqual([]);
        expect(f.request.mock.calls.at(-1)).toEqual(['personas.release', { readId: 'bound-read' }]);
    });

});

describe('Persona realm ownership and receipts', () => {
    test.each(['createPersona', 'createOrReplacePersona', 'replacePersona', 'updatePersonaWith', 'deletePersona'])('disabled data never calls the old %s writer', async method => {
        const f = fixture({ enabled: false });
        await expect(f.helper[method]('Ada', method === 'updatePersonaWith' ? () => ({}) : {})).rejects.toThrow(/disabled/i);
        expect(f.oldWriter).not.toHaveBeenCalled();
        expect(f.request).not.toHaveBeenCalled();
    });
    test.each([
        ['lost reply', () => { throw new Error('Release reply lost'); }],
        ['observation', () => ({ released: true, fresh: false })],
        ['invalid result', () => ({ released: 'yes', fresh: true })],
    ])('does not replay or report a completed no-op after an unverified release: %s', async (_label, release) => {
        const f = fixture({ release });
        await expect(f.helper.createPersona('Ada')).rejects.toThrow();
        expect(f.request.mock.calls.filter(([operation]) => operation === 'personas.release')).toHaveLength(1);
        await expect(f.helper.replacePersona('Ada', {})).rejects.toThrow(/approval|disabled/i);
        expect(commitCalls(f)).toEqual([]);
    });

    test('an unverified release after rejected inspection disables further Persona access without invoking the updater', async () => {
        const updater = jest.fn(() => ({}));
        const f = fixture({
            inspect: args => inspected(args.name, { ...sourcePersona(), name: 17 }),
            release: () => ({ released: true, fresh: false }),
        });
        await expect(f.helper.updatePersonaWith('Ada', updater)).rejects.toThrow(/receipt/i);
        await expect(f.helper.replacePersona('Ada', {})).rejects.toThrow(/approval|disabled/i);
        expect(updater).not.toHaveBeenCalled();
        expect(commitCalls(f)).toEqual([]);
        expect(f.request.mock.calls).toEqual([
            ['personas.inspect', { name: 'Ada' }], ['personas.release', { readId: 'bound-read' }],
        ]);
    });


    test('all managed writes share one single-flight slot and do not queue', async () => {
        const entered = deferred(), gate = deferred();
        const f = fixture();
        const operation = f.helper.updatePersonaWith('Ada', () => { entered.resolve(); return gate.promise; });
        await entered.promise;
        for (const method of ['createPersona', 'createOrReplacePersona', 'replacePersona', 'updatePersonaWith', 'deletePersona']) {
            await expect(f.helper[method]('Other', method === 'updatePersonaWith' ? () => ({}) : {})).rejects.toThrow(/pending/i);
        }
        expect(f.request).toHaveBeenCalledTimes(1);
        gate.resolve({ description: 'First only' });
        await operation;
        expect(commitCalls(f)).toHaveLength(1);
    });

    test.each(['pagehide', 'freeze', 'dispose', 'disabled'])('%s invalidates an updater awaiting source work', async event => {
        const entered = deferred(), gate = deferred();
        const f = fixture();
        const operation = f.helper.updatePersonaWith('Ada', () => { entered.resolve(); return gate.promise; });
        const rejected = expect(operation).rejects.toThrow(/disabled|approval/i);
        await entered.promise;
        if (event === 'dispose') f.adapter.dispose();
        else if (event === 'disabled') f.host.enabled = false;
        else f.lifecycle(event);
        gate.resolve({ description: 'Too late' });
        await rejected;
        expect(commitCalls(f)).toEqual([]);
    });

    test('a lifecycle event promptly rejects a hung updater and observes its eventual failure', async () => {
        const entered = deferred(), gate = deferred();
        const f = fixture();
        const operation = f.helper.updatePersonaWith('Ada', () => { entered.resolve(); return gate.promise; });
        const rejected = expect(operation).rejects.toThrow(/approval/i);
        await entered.promise;
        f.lifecycle('freeze');
        await rejected;
        gate.reject(new Error('late updater failure'));
        expect(commitCalls(f)).toEqual([]);
    });

    test('late inspect results cannot invoke callbacks or send writes', async () => {
        const entered = deferred(), gate = deferred();
        const f = fixture({ inspect: () => { entered.resolve(); return gate.promise; } });
        const updater = jest.fn(() => ({}));
        const operation = f.helper.updatePersonaWith('Ada', updater);
        const rejected = expect(operation).rejects.toThrow(/approval/i);
        await entered.promise;
        f.lifecycle('pagehide');
        await rejected;
        gate.resolve(inspected('Ada'));
        expect(updater).not.toHaveBeenCalled();
        expect(commitCalls(f)).toEqual([]);
    });

    test('an in-flight Blob read cannot publish after disposal', async () => {
        const entered = deferred(), gate = deferred();
        class DelayedBlob extends Blob {}
        Object.defineProperty(DelayedBlob.prototype, 'size', Object.getOwnPropertyDescriptor(Blob.prototype, 'size'));
        DelayedBlob.prototype.arrayBuffer = function () { entered.resolve(); return gate.promise; };
        const f = fixture({ window: { Blob: DelayedBlob } });
        const operation = f.helper.replacePersona('Ada', { avatar: new Blob(['late']) });
        const rejected = expect(operation).rejects.toThrow(/approval/i);
        await entered.promise;
        f.adapter.dispose();
        await rejected;
        gate.resolve(new ArrayBuffer(4));
        expect(commitCalls(f)).toEqual([]);
    });

    test('rechecks activity after synchronous base64 encoding', async () => {
        const f = fixture();
        f.window.btoa = () => { f.adapter.dispose(); return 'AA=='; };
        await expect(f.helper.replacePersona('Ada', { avatar: new Blob([new Uint8Array([0])]) })).rejects.toThrow(/approval/i);
        expect(commitCalls(f)).toEqual([]);
    });

    test('late write receipts cannot produce successful source results or authorize another write', async () => {
        const entered = deferred(), gate = deferred();
        let args;
        const f = fixture({ commit: input => { args = input; entered.resolve(); return gate.promise; } });
        const operation = f.helper.replacePersona('Ada', {});
        const rejected = expect(operation).rejects.toThrow(/approval/i);
        await entered.promise;
        f.lifecycle('freeze');
        await rejected;
        gate.resolve(committed(args));
        await expect(f.helper.replacePersona('Ada', {})).rejects.toThrow(/approval/i);
        expect(commitCalls(f)).toHaveLength(1);
    });

    test.each([
        ['observation', name => ({ ...inspected(name), fresh: false })],
        ['wrong name', () => inspected('Other')], ['missing binding', name => ({ ...inspected(name), readId: '' })],
        ['unknown status envelope', () => ({ status: 'unknown', result: inspected('Ada') })],
        ['error envelope', () => ({ status: 'done', error: { code: 'conflict', message: 'No' }, result: inspected('Ada') })],
    ])('rejects %s inspection before invoking an updater', async (_label, inspect) => {
        const f = fixture({ inspect: args => inspect(args.name) });
        const updater = jest.fn(() => ({}));
        await expect(f.helper.updatePersonaWith('Ada', updater)).rejects.toThrow(/receipt|binding/i);
        expect(updater).not.toHaveBeenCalled();
        expect(commitCalls(f)).toEqual([]);
        expect(f.request).toHaveBeenCalledTimes(1);
    });

    test.each([
        ['observation', args => ({ ...committed(args), fresh: false })],
        ['missing review', args => ({ ...committed(args), requiresReview: false })],
        ['wrong source return', args => ({ ...committed(args), value: true })],
        ['fake rendering', args => ({ ...committed(args), render: { requested: args.render, performed: true, reason: 'approval-required' } })],
        ['error envelope', () => ({ status: 'done', error: { message: 'No' } })],
        ['unknown envelope', () => ({ status: 'unknown' })],
    ])('a %s commit is not a new success and cannot be replayed', async (_label, commit) => {
        const f = fixture({ commit });
        await expect(f.helper.replacePersona('Ada', {})).rejects.toThrow(/receipt|result/i);
        await expect(f.helper.replacePersona('Ada', {})).rejects.toThrow(/approval/i);
        expect(commitCalls(f)).toHaveLength(1);
    });

    test('lost write replies never fall back to the source writer or retry a dispatch', async () => {
        const f = fixture({ commit: async () => { throw new Error('Reply lost'); } });
        await expect(f.helper.createOrReplacePersona('Ada', {})).rejects.toThrow('Reply lost');
        await expect(f.helper.createOrReplacePersona('Ada', {})).rejects.toThrow(/approval/i);
        expect(commitCalls(f)).toHaveLength(1);
        expect(f.oldWriter).not.toHaveBeenCalled();
    });

    test('preserves earlier generation, character, Slash and preset accessor installers across reassignment', async () => {
        let helper = {};
        const window = {};
        const priorSetter = jest.fn(value => {
            helper = value;
            Object.assign(helper, { generate: () => 'generation', getCharacter: () => 'character', triggerSlash: () => 'slash', createPreset: () => 'preset' });
        });
        priorSetter(helper);
        Object.defineProperty(window, 'TavernHelper', { configurable: true, enumerable: true, get: () => helper, set: priorSetter });
        const f = fixture({ window });
        window.TavernHelper = { createPersona: f.oldWriter };
        expect(priorSetter).toHaveBeenCalledTimes(2);
        expect(window.TavernHelper.generate()).toBe('generation');
        expect(window.TavernHelper.getCharacter()).toBe('character');
        expect(window.TavernHelper.triggerSlash()).toBe('slash');
        expect(window.TavernHelper.createPreset()).toBe('preset');
        await expect(window.TavernHelper.createPersona('Ada')).resolves.toBe(false);
        expect(f.oldWriter).not.toHaveBeenCalled();
    });
});

describe('source Persona deletion', () => {
    test.each(['current', '', 'ada.png', 'aDa'])('deletes %s only through a fresh managed operation', async name => {
        const f = fixture();
        await expect(f.helper.deletePersona(name)).resolves.toBe(true);
        expect(f.request.mock.calls).toEqual([['personas.delete', { name }]]);
        expect(f.oldWriter).not.toHaveBeenCalled();
        await expect(f.helper.deletePersona(name)).rejects.toThrow(/approval/i);
        expect(f.request).toHaveBeenCalledTimes(1);
    });
    test('missing or ambiguous deletion is false and leaves the realm usable', async () => {
        const f = fixture({ exists: false });
        await expect(f.helper.deletePersona('Missing')).resolves.toBe(false);
        await expect(f.helper.deletePersona('Ambiguous')).resolves.toBe(false);
        expect(f.request.mock.calls).toEqual([['personas.delete', { name: 'Missing' }], ['personas.delete', { name: 'Ambiguous' }]]);
        expect(f.oldWriter).not.toHaveBeenCalled();
    });
    test.each([
        ['observation', { value: true, requiresReview: true, fresh: false }],
        ['missing review', { value: true, requiresReview: false, fresh: true }],
        ['incorrect value', { value: null, requiresReview: true, fresh: true }],
        ['false success', { value: false, requiresReview: true, fresh: true }],
    ])('retires the realm after a %s deletion receipt without retrying', async (_label, result) => {
        const f = fixture({ remove: () => ({ ...result, render: { requested: 'immediate', performed: false, reason: 'approval-required' } }) });
        await expect(f.helper.deletePersona('Ada')).rejects.toThrow(/receipt|result/i);
        await expect(f.helper.deletePersona('Ada')).rejects.toThrow(/approval/i);
        expect(f.request).toHaveBeenCalledTimes(1);
        expect(f.oldWriter).not.toHaveBeenCalled();
    });
    test('a lost deletion reply never falls back or dispatches again', async () => {
        const f = fixture({ remove: async () => { throw new Error('Delete reply lost'); } });
        await expect(f.helper.deletePersona('Ada')).rejects.toThrow('Delete reply lost');
        await expect(f.helper.deletePersona('Ada')).rejects.toThrow(/approval/i);
        expect(f.request).toHaveBeenCalledTimes(1);
        expect(f.oldWriter).not.toHaveBeenCalled();
    });
    test.each(['pagehide', 'freeze', 'dispose'])('%s cancels a waiting deletion without replay', async event => {
        const entered = deferred(), gate = deferred();
        const f = fixture({ remove: () => { entered.resolve(); return gate.promise; } });
        const operation = f.helper.deletePersona('Ada');
        const rejected = expect(operation).rejects.toThrow(/disabled|approval/i);
        await entered.promise;
        await expect(f.helper.replacePersona('Other', {})).rejects.toThrow(/pending/i);
        if (event === 'dispose') f.adapter.dispose(); else f.lifecycle(event);
        await rejected;
        gate.resolve({ value: true, requiresReview: true, fresh: true, render: { requested: 'immediate', performed: false, reason: 'approval-required' } });
        await Promise.resolve();
        expect(f.request).toHaveBeenCalledTimes(1);
        expect(f.oldWriter).not.toHaveBeenCalled();
    });
});
