import fs from 'node:fs';
import ts from 'typescript';
import { describe, expect, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../src/headless/extension-runtime/storage.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 } });
const exports = {}; new Function('exports', outputText)(exports);
// The document embeds only the function body after the client's ES2017 build.
const install = new Function(`return (${exports.installExtensionStorage.toString()})`)();
function frame() {
    const w = { DOMException, Storage: class Storage {}, StorageEvent: class StorageEvent extends Event {
        constructor(type, init = {}) {
            super(type, init);
            if (init.storageArea != null) throw new TypeError('Native Storage brand required');
            for (const key of ['key', 'oldValue', 'newValue', 'storageArea']) Object.defineProperty(this, key, { configurable: true, value: init[key] ?? null });
            Object.defineProperty(this, 'url', { value: init.url ?? '' });
        }
    } };
    for (const key of ['localStorage', 'sessionStorage']) Object.defineProperty(w, key, { configurable: true, get() { throw Error('Native sandbox storage getter must never be read'); } });
    install(w); return w;
}

describe('opaque extension frame browser storage', () => {
    test('replaces throwing getters before access and isolates stores and frames', () => {
        const a = frame(), b = frame();
        expect(a.localStorage).toBe(a.localStorage);
        expect(a.localStorage).toBeInstanceOf(a.Storage);
        a.localStorage.setItem('key', 'local'); a.sessionStorage.setItem('key', 'session');
        expect(a.localStorage.getItem('key')).toBe('local');
        expect(a.sessionStorage.getItem('key')).toBe('session');
        expect(b.localStorage.getItem('key')).toBeNull(); expect(b.sessionStorage.length).toBe(0);
        a.localStorage.clear(); expect(a.sessionStorage.getItem('key')).toBe('session');
    });
    test('allows explicitly dispatched same-frame storage events without accepting foreign adapters or emitting writes', () => {
        const a = frame(), b = frame(), events = new EventTarget();
        const observed = [];
        events.addEventListener('storage', event => observed.push(event));
        for (const area of [a.localStorage, a.sessionStorage]) {
            area.setItem('viewer-position', '10');
            expect(observed).toEqual([]);
            const event = new a.StorageEvent('storage', { key: 'viewer-position', oldValue: null, newValue: '10', storageArea: area, url: 'https://extension.invalid/', bubbles: true });
            expect(event).toBeInstanceOf(Event); expect(event).toBeInstanceOf(a.StorageEvent);
            expect(event.storageArea).toBe(area); expect(event.key).toBe('viewer-position');
            expect(event.oldValue).toBeNull(); expect(event.newValue).toBe('10');
            expect(event.url).toBe('https://extension.invalid/'); expect(event.bubbles).toBe(true);
            events.dispatchEvent(event); expect(observed.pop()).toBe(event);
        }
        expect(new a.StorageEvent('storage').storageArea).toBeNull();
        expect(() => new a.StorageEvent('storage', { storageArea: {} })).toThrow(TypeError);
        expect(() => new a.StorageEvent('storage', { storageArea: b.localStorage })).toThrow(TypeError);
    });
    test('coerces strings, preserves insertion order and implements missing keys and arguments', () => {
        const { localStorage: storage } = frame();
        storage.setItem(1, false); storage.setItem(null, undefined); storage.setItem('', '');
        storage.setItem(1, true);
        expect(storage.getItem('1')).toBe('true'); expect(storage.getItem(null)).toBe('undefined');
        expect(storage.getItem('')).toBe(''); expect(storage.getItem('absent')).toBeNull();
        expect([storage.key(0), storage.key(1), storage.key(2), storage.key(3), storage.key(-1)]).toEqual(['1', 'null', '', null, null]);
        expect(storage.length).toBe(3);
        storage.removeItem(1); storage.setItem(1, 'last');
        expect(storage.key(2)).toBe('1'); storage.removeItem('missing');
        for (const call of [() => storage.getItem(), () => storage.setItem('key'), () => storage.removeItem(), () => storage.key(), () => storage.setItem(Symbol(), 'value')]) expect(call).toThrow(TypeError);
        storage.clear(); expect(storage.length).toBe(0); expect(storage.key(0)).toBeNull();
    });
    test('supports named properties, enumeration and safe prototype-colliding keys', () => {
        const { localStorage: storage } = frame();
        storage.example = 42; storage.empty = '';
        expect(storage.example).toBe('42'); expect(storage.empty).toBe(''); expect(storage.absent).toBeUndefined();
        expect('example' in storage).toBe(true); expect('absent' in storage).toBe(false);
        expect(Object.keys(storage)).toEqual(['example', 'empty']);
        expect(JSON.parse(JSON.stringify(storage))).toEqual({ example: '42', empty: '' });
        delete storage.example; expect(storage.getItem('example')).toBeNull();
        const prototype = Object.getPrototypeOf(storage);
        for (const key of ['__proto__', 'constructor', 'getItem', 'length']) storage.setItem(key, 'stored');
        expect(Object.getPrototypeOf(storage)).toBe(prototype);
        expect(storage.getItem('__proto__')).toBe('stored'); expect(storage.getItem('getItem')).toBe('stored');
        expect(storage.length).toBe(5); expect(Object.keys(storage)).toContain('__proto__');
        expect(Reflect.setPrototypeOf(storage, {})).toBe(false);
        expect(Reflect.defineProperty(storage, 'accessor', { get() { return 'no'; } })).toBe(false);
        Object.defineProperty(storage, 'defined', { value: 7, writable: true, enumerable: true, configurable: true });
        expect(storage.defined).toBe('7');
    });
    test('rejects quota violations atomically and releases capacity on replace, remove and clear', () => {
        const { localStorage: storage } = frame();
        const full = 'x'.repeat(524287);
        storage.setItem('a', full);
        expect(() => storage.setItem('a', full + 'x')).toThrow(expect.objectContaining({ name: 'QuotaExceededError' }));
        expect(storage.getItem('a')).toBe(full); expect(storage.length).toBe(1);
        expect(() => { storage.b = '1'; }).toThrow(expect.objectContaining({ name: 'QuotaExceededError' }));
        expect(storage.getItem('b')).toBeNull();
        storage.setItem('a', 'small'); storage.setItem('b', 'works');
        storage.removeItem('a'); storage.removeItem('b'); storage.setItem('a', full);
        storage.clear(); storage.setItem('a', full); expect(storage.length).toBe(1);
    });
    test('bounds empty entries separately and permits updates at the entry limit', () => {
        const { sessionStorage: storage } = frame();
        for (let i = 0; i < 4096; i++) storage.setItem(String(i), '');
        expect(() => storage.setItem('overflow', '')).toThrow(expect.objectContaining({ name: 'QuotaExceededError' }));
        storage.setItem('0', 'updated'); expect(storage.getItem('0')).toBe('updated');
        storage.removeItem('1'); storage.setItem('new', ''); expect(storage.length).toBe(4096);
    });
});
