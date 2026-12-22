import fs from 'node:fs';
import ts from 'typescript';
import { afterEach, describe, expect, test } from '@jest/globals';
import { createWorldInfoGraphCodec } from '../dist/src/headless/world-info-runtime/callback-graph.js';
import { WorldInfoTimedEffects } from '../dist/src/headless/world-info-runtime/compat/engine.js';

const implementation = {};
new Function('exports', ts.transpileModule(fs.readFileSync(new URL('../src/headless/tavern-helper-browser-world-info-bootstrap.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(implementation);
const { installBrowserWorldInfo } = implementation;
const fixtures = [];
const loaded = () => ({ globalLore: [], characterLore: [], chatLore: [], personaLore: [] });
const entry = (uid, content = `Forced ${uid}`) => ({ world: 'Book', uid, content, position: 0, order: 10, key: ['absent'] });

function fixture(onEmit = () => {}, assertEnabled = () => {}) {
    const listeners = new Map();
    const eventSource = {
        on(event, listener) { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event).add(listener); },
        removeListener(event, listener) { listeners.get(event)?.delete(listener); },
        async emit(event, ...args) {
            for (const listener of [...(listeners.get(event) ?? [])]) await listener(...args);
            await onEmit(event, ...args);
        },
    };
    const codec = createWorldInfoGraphCodec();
    const adapter = installBrowserWorldInfo(eventSource, createWorldInfoGraphCodec, WorldInfoTimedEffects, assertEnabled);
    const force = values => eventSource.emit('worldinfo_force_activate', values);
    async function callback(invocationId, value = loaded(), event = 'worldinfo_entries_loaded', controller = new AbortController()) {
        const packet = { value, externalActivations: new Map() };
        const graph = codec.capture(packet);
        const reply = await adapter.handle(invocationId, event, JSON.stringify(graph.wire), controller.signal, () => { if (controller.signal.aborted) throw new Error('Cancelled'); });
        graph.apply(JSON.parse(reply));
        return packet;
    }
    const f = { adapter, callback, force, codec, eventSource };
    fixtures.push(f);
    return f;
}

afterEach(() => { for (const f of fixtures.splice(0)) f.adapter.dispose(); });

describe('browser World Info callback graph lifecycle', () => {
    test('preserves typed aliases and applies edits to arrays and maps deleted from the callback roots', async () => {
        const first = entry(1), all = [first], activated = new Map([['Book.1', first]]), tags = new Set([first]);
        first.tags = tags;
        const value = { all, activated, retained: first, alias: first, sparse: new Array(3) };
        value.sparse[2] = first;
        const f = fixture((event, data) => {
            if (event !== 'worldinfo_entries_loaded') return;
            expect(data.retained).toBe(data.alias); expect(data.all[0]).toBe(data.retained);
            expect(data.activated).toBeInstanceOf(Map); expect(data.retained.tags).toBeInstanceOf(Set);
            expect(data.activated.get('Book.1')).toBe(data.retained); expect(data.retained.tags.has(data.retained)).toBe(true);
            const detachedArray = data.all, detachedMap = data.activated;
            delete data.all; delete data.activated;
            detachedArray.push(data.retained); detachedMap.set('alias', data.retained);
            data.retained.content = 'Changed through alias';
            data.retained.tags.add(data.sparse);
            expect(0 in data.sparse).toBe(false);
        });
        await f.callback('detached', value);
        expect(Object.hasOwn(value, 'all')).toBe(false); expect(Object.hasOwn(value, 'activated')).toBe(false);
        expect(all).toEqual([first, first]); expect(activated.get('alias')).toBe(first);
        expect(first.content).toBe('Changed through alias'); expect(tags.has(value.sparse)).toBe(true); expect(value.sparse[2]).toBe(first);
    });

    test('reconstitutes synchronous timed-effect methods over shared entry and metadata state', async () => {
        const first = { ...entry(1), hash: 123, sticky: 3, cooldown: 7 };
        const metadata = {};
        const manager = new WorldInfoTimedEffects(['Greeting'], [first], false, metadata);
        const value = { sortedEntries: [first], timedEffects: manager.callbackState() };
        const f = fixture((event, data) => {
            if (event !== 'worldinfo_scan_done') return;
            const effects = data.timedEffects;
            expect(effects).toBeInstanceOf(WorldInfoTimedEffects);
            expect(effects.isEffectActive('sticky', data.sortedEntries[0])).toBe(false);
            effects.setTimedEffect('sticky', data.sortedEntries[0], true);
            expect(effects.getEffectMetadata('sticky', data.sortedEntries[0])).toMatchObject({ hash: 123, start: 1, end: 4 });
            effects.getEffectMetadata('sticky', data.sortedEntries[0]).end = 9;
            effects.setTimedEffects(data.sortedEntries);
        });
        await f.callback('timed');
        await f.callback('timed', value, 'worldinfo_scan_done');
        expect(metadata.timedWorldInfo.sticky['Book.1'].end).toBe(9);
        expect(metadata.timedWorldInfo.cooldown['Book.1'].end).toBe(8);
        expect(manager.getEffectMetadata('sticky', first)).toBe(metadata.timedWorldInfo.sticky['Book.1']);
    });

    test('snapshots full queued values and only consumes the exact claims owned by a reset', async () => {
        const f = fixture(), original = entry(1), replacement = entry(1, 'Replacement accepted later');
        original.opaque = new Map([['shared', new Set([original])]]);
        await f.force([original]); original.content = 'Mutated before snapshot';
        const first = await f.callback('first');
        expect(first.externalActivations.get('Book.1').content).toBe('Mutated before snapshot');
        const transferred = first.externalActivations.get('Book.1');
        expect(transferred.opaque.get('shared').has(transferred)).toBe(true);
        await f.force([replacement]);
        f.adapter.reset('first'); f.adapter.release('first');
        expect((await f.callback('second')).externalActivations.get('Book.1').content).toBe('Replacement accepted later');
        f.adapter.reset('second'); f.adapter.release('second');
        expect((await f.callback('third')).externalActivations.size).toBe(0);
    });

    test('retains pending forces after failure or an empty scan that never resets', async () => {
        let fail = true;
        const f = fixture(event => { if (event === 'worldinfo_entries_loaded' && fail) throw new Error('Listener failed'); });
        await f.force([entry(1)]);
        await expect(f.callback('failed')).rejects.toThrow('Listener failed'); f.adapter.release('failed');
        fail = false;
        expect((await f.callback('empty')).externalActivations.has('Book.1')).toBe(true); f.adapter.release('empty');
        expect((await f.callback('retry')).externalActivations.has('Book.1')).toBe(true);
        f.adapter.reset('retry'); f.adapter.release('retry');
        expect((await f.callback('consumed')).externalActivations.size).toBe(0);
    });

    test('blocks late forces from a cancelled callback until it settles and retains previously accepted values', async () => {
        let enter, release;
        const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
        let wait = true;
        const f = fixture(async event => { if (event === 'worldinfo_entries_loaded' && wait) { enter(); await gate; } });
        await f.force([entry(1, 'Accepted before cancellation')]);
        const controller = new AbortController();
        const callback = f.callback('cancelled', loaded(), 'worldinfo_entries_loaded', controller);
        const rejected = expect(callback).rejects.toThrow(/cancel/i);
        await entered; controller.abort(); f.adapter.release('cancelled');
        try { await expect(f.force([entry(2, 'Forbidden late force')])).rejects.toThrow(/cancel/i); }
        finally { wait = false; release(); }
        await rejected;
        const next = await f.callback('next');
        expect([...next.externalActivations.keys()]).toEqual(['Book.1']);
        expect(next.externalActivations.get('Book.1').content).toBe('Accepted before cancellation');
    });

    test('admits force batches atomically and does not evaluate unsupported accessors', async () => {
        const f = fixture(); let reads = 0;
        const bad = entry(3); Object.defineProperty(bad, 'content', { enumerable: true, get() { reads++; return 'Forbidden getter'; } });
        await f.force([entry(1)]);
        await expect(f.force([entry(2), bad])).rejects.toThrow(); expect(reads).toBe(0);
        expect([...((await f.callback('atomic')).externalActivations.keys())]).toEqual(['Book.1']);
    });

    test('rejects oversized force batches without replacing accepted values', async () => {
        const f = fixture(); await f.force([entry(1, 'Kept')]);
        await expect(f.force(new Array(20001).fill(entry(2)))).rejects.toThrow(/20000/);
        expect([...((await f.callback('limit')).externalActivations.values())].map(value => value.content)).toEqual(['Kept']);
    });

    test('rejects malformed callback graphs before publishing events and permits a later valid callback', async () => {
        const published = [], f = fixture(event => { published.push(event); });
        await f.force([entry(1)]);
        published.length = 0;
        await expect(f.adapter.handle('malformed', 'worldinfo_entries_loaded', JSON.stringify([1, ['ref', 99], []]), new AbortController().signal, () => {})).rejects.toThrow();
        expect(published).toEqual([]);
        expect((await f.callback('valid')).externalActivations.has('Book.1')).toBe(true);
        expect(published).toEqual(['worldinfo_entries_loaded']);
    });

    test('isolates owner queues and rejects forces after approval is revoked', async () => {
        let enabled = true;
        const first = fixture(() => {}, () => { if (!enabled) throw new Error('Approval revoked'); });
        const second = fixture(); await first.force([entry(1)]);
        expect((await second.callback('second')).externalActivations.size).toBe(0);
        enabled = false;
        await expect(first.force([entry(2)])).rejects.toThrow('Approval revoked');
        await expect(first.callback('blocked')).rejects.toThrow('Approval revoked');
        enabled = true;
        expect([...((await first.callback('restored')).externalActivations.keys())]).toEqual(['Book.1']);
    });
});
