import { deserialize, serialize } from 'node:v8';
import { afterEach, expect, test } from '@jest/globals';
import { configureWorldInfoExternalActivationsGetter, configureWorldInfoLoadedCallback, configureWorldInfoScanCallback, emitWorldInfoEntriesLoaded, emitWorldInfoScanDone } from '../dist/src/headless/world-info-runtime/loaded-callback.js';
import { WorldInfoTimedEffects } from '../dist/src/headless/world-info-runtime/compat/engine.js';

const transfer = value => deserialize(serialize(value));
afterEach(() => {
    configureWorldInfoLoadedCallback(undefined);
    configureWorldInfoScanCallback(undefined);
    configureWorldInfoExternalActivationsGetter(undefined);
});

function receive(listener) {
    configureWorldInfoLoadedCallback(async packet => {
        const received = transfer(packet);
        await listener(received.value, received.externalActivations);
        return transfer(received);
    });
}

test('World Info loaded callbacks retain shared original entries and source-local arrays across transfer', async () => {
    const shared = { content: 'Before', keys: ['one'] };
    const globalLore = [shared];
    const characterLore = [shared];
    const lores = { globalLore, characterLore, chatLore: [], personaLore: [] };
    receive(value => {
        expect(value.globalLore[0]).toBe(value.characterLore[0]);
        value.characterLore[0].content = 'After';
        value.globalLore.push({ content: 'Added', keys: value.characterLore[0].keys });
        value.globalLore = [];
    });
    await emitWorldInfoEntriesLoaded(lores);
    expect(characterLore[0]).toBe(shared);
    expect(globalLore).toEqual([{ content: 'After', keys: ['one'] }, { content: 'Added', keys: ['one'] }]);
    expect(globalLore[1].keys).toBe(shared.keys);
    expect(lores.globalLore).toEqual([]);
});

test('World Info loaded callbacks restore new cyclic metadata references without duplicating retained objects', async () => {
    const original = { content: 'Lore' };
    const globalLore = [original];
    receive(value => {
        const added = { content: 'Second', original: value.globalLore[0] };
        added.self = added;
        added.map = new Map([[value.globalLore[0], added]]);
        added.set = new Set([value.globalLore[0], added]);
        value.globalLore.push(added, added);
    });
    await emitWorldInfoEntriesLoaded({ globalLore, characterLore: [], chatLore: [], personaLore: [] });
    const added = globalLore[1];
    expect(globalLore[2]).toBe(added);
    expect(added.original).toBe(original);
    expect(added.self).toBe(added);
    expect(added.map.get(original)).toBe(added);
    expect([...added.set]).toEqual([original, added]);
});

test.each(['loaded', 'added'])('World Info loaded callback rejects a %s object graph over the reference limit', async kind => {
    const globalLore = kind === 'loaded' ? Array.from({ length: 262140 }, () => ({})) : [];
    const lores = { globalLore, characterLore: [], chatLore: [], personaLore: [] };
    receive(value => {
        if (kind === 'added') value.globalLore[0] = { children: Array.from({ length: 262139 }, () => ({})) };
    });
    await expect(emitWorldInfoEntriesLoaded(lores)).rejects.toMatchObject({ status: 422, code: 'validation', message: expect.stringContaining('object graph exceeds') });
});

function scanPayload(entries) {
    return {
        state: { current: 1, next: 0, loopCount: 1 },
        new: { all: [...entries], successful: [...entries] },
        activated: { entries: new Map(entries.map(entry => [`Book.${entry.uid}`, entry])), text: '' },
        sortedEntries: entries,
        recursionDelay: { availableLevels: [2, 4], currentLevel: 1 },
        budget: { current: 1024, overflowed: false },
        timedEffects: new WorldInfoTimedEffects([], entries, false, { variables: new Proxy({ unrelated: 'retained locally' }, {}) }),
    };
}

function receiveScan(listener) {
    configureWorldInfoScanCallback(async packet => {
        const received = transfer(packet);
        await listener(received.value, received.externalActivations);
        return transfer(received);
    });
}

test('World Info scan callbacks reconcile original Map and Set contents and shared cyclic additions across transfer', async () => {
    const original = { uid: 1, content: 'Original' };
    const removed = { uid: 2, content: 'Removed' };
    original.links = new Map([[removed, original], [original, removed]]);
    original.members = new Set([original, removed]);
    const entries = [original, removed];
    const payload = scanPayload(entries), activated = payload.activated.entries;
    receiveScan(value => {
        const retained = value.activated.entries.get('Book.1');
        expect(value.sortedEntries[0]).toBe(retained);
        expect(value.new.all[0]).toBe(retained);
        expect(value.new.successful[0]).toBe(retained);
        expect(retained.links.get(retained)).toBe(value.sortedEntries[1]);
        expect(retained.members.has(value.sortedEntries[1])).toBe(true);
        retained.content = 'Changed';
        const added = { uid: 3, content: 'Added', original: retained };
        added.self = added;
        added.map = new Map([[retained, added], [added, value.activated.entries]]);
        added.set = new Set([retained, added]);
        retained.links.clear();
        retained.links.set(retained, added);
        retained.members.clear();
        retained.members.add(added);
        value.activated.entries.clear();
        value.activated.entries.set('Book.3', added);
        value.sortedEntries.splice(1, 1, added);
        value.new.all.push(added);
        value.new.successful.push(added);
    });
    await emitWorldInfoScanDone(payload);
    const added = entries[1];
    expect(entries[0]).toBe(original);
    expect(original.content).toBe('Changed');
    expect([...activated.keys()]).toEqual(['Book.3']);
    expect(activated.get('Book.3')).toBe(added);
    expect(payload.new.all[2]).toBe(added);
    expect(payload.new.successful[2]).toBe(added);
    expect(added.original).toBe(original);
    expect(added.self).toBe(added);
    expect(added.map.get(original)).toBe(added);
    expect(added.map.get(added)).toBe(activated);
    expect([...added.set]).toEqual([original, added]);
    expect([...original.links]).toEqual([[original, added]]);
    expect([...original.members]).toEqual([added]);
});

test('World Info scan callbacks keep detached original arrays and Maps live while restoring replacement roots separately', async () => {
    const original = { uid: 1, content: 'Original' };
    const entries = [original], payload = scanPayload(entries);
    const activated = payload.activated.entries;
    const all = payload.new.all, successful = payload.new.successful;
    const levels = payload.recursionDelay.availableLevels;
    receiveScan(value => {
        const retained = value.sortedEntries[0];
        retained.content = 'Changed through original array';
        value.activated.entries.clear();
        value.sortedEntries.push(retained);
        value.new.all.splice(0, 1);
        value.new.successful.push(retained);
        value.recursionDelay.availableLevels.splice(0, 1, 3);
        value.sortedEntries = [];
        value.new.all = [];
        value.new.successful = [];
        value.activated.entries = new Map([['Book.1', retained]]);
        value.recursionDelay.availableLevels = [];
        value.state.next = 2;
        value.activated.text = 'Listener recursive text';
        value.recursionDelay.currentLevel = 3;
        value.budget.current = 2048;
        value.budget.overflowed = true;
    });
    await emitWorldInfoScanDone(payload);
    expect(original.content).toBe('Changed through original array');
    expect(entries).toEqual([original, original]);
    expect(activated.size).toBe(0);
    expect(all).toEqual([]);
    expect(successful).toEqual([original, original]);
    expect(levels).toEqual([3, 4]);
    expect(payload.sortedEntries).toEqual([]);
    expect(payload.new.all).toEqual([]);
    expect(payload.new.successful).toEqual([]);
    expect(payload.activated.entries).not.toBe(activated);
    expect(payload.activated.entries.get('Book.1')).toBe(original);
    expect(payload.state.next).toBe(2);
    expect(payload.activated.text).toBe('Listener recursive text');
    expect(payload.recursionDelay).toEqual({ availableLevels: [], currentLevel: 3 });
    expect(payload.budget).toEqual({ current: 2048, overflowed: true });
});

test('WORLDINFO_FORCE_ACTIVATE loaded transfer keeps queue entries aliased with source entries and cyclic replacements', async () => {
    const original = { world: 'Book', uid: 1, content: 'Original' };
    const externalActivations = new Map([['Book.1', original]]);
    const lores = { globalLore: [original], characterLore: [], chatLore: [], personaLore: [] };
    configureWorldInfoExternalActivationsGetter(() => externalActivations);
    receive((value, queue) => {
        expect(queue.get('Book.1')).toBe(value.globalLore[0]);
        const replacement = { ...value.globalLore[0], content: 'Forced replacement', original: value.globalLore[0] };
        replacement.self = replacement;
        replacement.queue = queue;
        queue.set('Book.1', replacement);
        queue.set('Book.2', replacement);
        value.characterLore.push(replacement);
    });
    await emitWorldInfoEntriesLoaded(lores);
    const replacement = externalActivations.get('Book.1');
    expect(externalActivations.get('Book.2')).toBe(replacement);
    expect(lores.characterLore[0]).toBe(replacement);
    expect(replacement.original).toBe(original);
    expect(replacement.self).toBe(replacement);
    expect(replacement.queue).toBe(externalActivations);
    expect(replacement.content).toBe('Forced replacement');
    expect(original.content).toBe('Original');
});

test('WORLDINFO_FORCE_ACTIVATE scan transfer mutates the live force Map while retaining shared scanner entries', async () => {
    const original = { world: 'Book', uid: 1, content: 'Original' };
    const externalActivations = new Map([['Book.1', original]]);
    const payload = scanPayload([original]);
    configureWorldInfoExternalActivationsGetter(() => externalActivations);
    receiveScan((value, queue) => {
        expect(queue.get('Book.1')).toBe(value.sortedEntries[0]);
        expect(queue.get('Book.1')).toBe(value.activated.entries.get('Book.1'));
        queue.clear();
        const replacement = { ...value.sortedEntries[0], uid: 2, content: 'Next loop force', original: value.sortedEntries[0] };
        value.sortedEntries.push(replacement);
        queue.set('Book.2', replacement);
        value.state.next = 2;
    });
    await emitWorldInfoScanDone(payload);
    expect([...externalActivations.keys()]).toEqual(['Book.2']);
    expect(externalActivations.get('Book.2')).toBe(payload.sortedEntries[1]);
    expect(externalActivations.get('Book.2').original).toBe(original);
    expect(payload.state.next).toBe(2);
});
