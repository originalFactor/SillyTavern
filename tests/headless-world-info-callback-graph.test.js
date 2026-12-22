import { Script } from 'node:vm';
import { expect, test } from '@jest/globals';
import { createWorldInfoGraphCodec } from '../dist/src/headless/world-info-runtime/callback-graph.js';

const transfer = value => JSON.parse(JSON.stringify(value));
const MAX_OBJECTS = 262144;
const MAX_BYTES = 32 * 1024 * 1024;

function roundTrip(value, listener) {
    const captured = createWorldInfoGraphCodec().capture(value);
    const opened = createWorldInfoGraphCodec().open(transfer(captured.wire));
    listener(opened.value, opened);
    captured.apply(transfer(opened.reply()));
}

test('reconciles detached scanner arrays, force Maps and activated Sets without replacing originals', () => {
    const entry = { uid: 1, content: 'before' };
    const entries = [entry];
    const forced = new Map([['book.1', entry]]);
    const activated = new Set([entry]);
    const root = { entries, forced, activated, obsolete: true };
    root.self = root;
    roundTrip(root, value => {
        const added = { uid: 2, original: value.entries[0] };
        added.self = added;
        value.entries[0].content = 'after';
        value.entries.push(added);
        value.forced.clear();
        value.forced.set('book.2', added);
        value.activated.clear();
        value.activated.add(added);
        value.entries = [added];
        value.forced = new Map([['replacement', added]]);
        value.activated = new Set([added]);
        delete value.obsolete;
    });
    const added = root.entries[0];
    expect(root.self).toBe(root);
    expect(entry.content).toBe('after');
    expect(entries).toEqual([entry, added]);
    expect(root.entries).not.toBe(entries);
    expect(forced.get('book.2')).toBe(added);
    expect(forced.has('book.1')).toBe(false);
    expect(root.forced).not.toBe(forced);
    expect(root.forced.get('replacement')).toBe(added);
    expect([...activated]).toEqual([added]);
    expect(root.activated).not.toBe(activated);
    expect(root.activated.has(added)).toBe(true);
    expect(added.original).toBe(entry);
    expect(added.self).toBe(added);
    expect(Object.hasOwn(root, 'obsolete')).toBe(false);
});

test('retains even the original root after the receiver replaces its exposed value', () => {
    const entry = { content: 'before' };
    const root = { entry };
    roundTrip(root, (value, session) => {
        value.entry.content = 'after';
        value.detachedRoot = value;
        session.value = { replacement: true };
    });
    expect(root.entry).toBe(entry);
    expect(entry.content).toBe('after');
    expect(root.detachedRoot).toBe(root);
    expect(Object.hasOwn(root, 'replacement')).toBe(false);
});

test('preserves cyclic entries, collection keys and new shared force metadata', () => {
    const entry = { uid: 1 };
    entry.self = entry;
    const force = new Map([['book.1', entry]]);
    force.set(entry, force);
    const root = { sortedEntries: [entry], new: [entry], force, activated: new Set([entry]) };
    roundTrip(root, value => {
        expect(value.force.get('book.1')).toBe(value.sortedEntries[0]);
        expect(value.force.get(value.new[0])).toBe(value.force);
        expect(value.activated.has(value.new[0])).toBe(true);
        const metadata = { entry: value.new[0], root: value, map: value.force };
        metadata.self = metadata;
        value.sortedEntries[0].metadata = metadata;
        value.force.set('book.2', metadata);
        value.force.set(metadata, value.force);
        value.activated.add(metadata);
        value.new.push(metadata);
    });
    const metadata = entry.metadata;
    expect(entry.self).toBe(entry);
    expect(root.sortedEntries[0]).toBe(entry);
    expect(root.new[0]).toBe(entry);
    expect(root.new[1]).toBe(metadata);
    expect(force.get(entry)).toBe(force);
    expect(force.get(metadata)).toBe(force);
    expect(force.get('book.2')).toBe(metadata);
    expect(root.activated.has(metadata)).toBe(true);
    expect(metadata.entry).toBe(entry);
    expect(metadata.self).toBe(metadata);
    expect(metadata.root).toBe(root);
    expect(metadata.map).toBe(force);
});

test('preserves undefined, negative zero, nonfinite numbers and bigints through JSON transport', () => {
    const values = [undefined, null, false, true, 0, -0, 1.5, Number.MAX_VALUE, Number.MIN_VALUE, NaN, Infinity, -Infinity, 0n, -123456789012345678901234567890n];
    const root = { values, optional: undefined };
    roundTrip(root, value => {
        value.values.forEach((item, index) => expect(Object.is(item, values[index])).toBe(true));
        expect(Object.hasOwn(value, 'optional')).toBe(true);
        value.added = [...value.values];
    });
    root.added.forEach((item, index) => expect(Object.is(item, values[index])).toBe(true));
    expect(root.values).toBe(values);
    expect(Object.hasOwn(root, 'optional')).toBe(true);
});

test.each([undefined, null, -0, NaN, Infinity, -Infinity, 42n])('opens primitive root %s losslessly', value => {
    const captured = createWorldInfoGraphCodec().capture(value);
    const opened = createWorldInfoGraphCodec().open(transfer(captured.wire));
    expect(Object.is(opened.value, value)).toBe(true);
    captured.apply(transfer(opened.reply()));
});

test('preserves sparse arrays, their own metadata and null-prototype objects without prototype pollution', () => {
    const sparse = new Array(4);
    sparse[2] = undefined;
    sparse['01'] = 'not an index';
    sparse['4294967295'] = 'also not an index';
    const dictionary = Object.create(null);
    dictionary.__proto__ = { polluted: 'data only' };
    const root = { sparse, dictionary };
    Object.defineProperty(root, '__proto__', { value: dictionary, writable: true, enumerable: true, configurable: true });
    roundTrip(root, value => {
        expect(Object.getPrototypeOf(value.dictionary)).toBe(null);
        expect(Object.hasOwn(value.sparse, 0)).toBe(false);
        expect(Object.hasOwn(value.sparse, 2)).toBe(true);
        expect(value.__proto__).toBe(value.dictionary);
        value.sparse.length = 6;
        value.sparse.metadata = value.dictionary;
        value.dictionary.__proto__.updated = true;
        value.added = JSON.parse('{"__proto__":{"injected":true},"constructor":{"prototype":{"injected":true}}}');
        value.added.self = value.added;
    });
    expect(root.sparse).toBe(sparse);
    expect(sparse.length).toBe(6);
    expect(Object.hasOwn(sparse, 0)).toBe(false);
    expect(Object.hasOwn(sparse, 2)).toBe(true);
    expect(Object.hasOwn(sparse, 5)).toBe(false);
    expect(sparse['01']).toBe('not an index');
    expect(sparse['4294967295']).toBe('also not an index');
    expect(sparse.metadata).toBe(dictionary);
    expect(Object.getPrototypeOf(root)).toBe(Object.prototype);
    expect(root.__proto__).toBe(dictionary);
    expect(Object.getPrototypeOf(dictionary)).toBe(null);
    expect(dictionary.__proto__).toEqual({ polluted: 'data only', updated: true });
    expect(Object.getPrototypeOf(root.added)).toBe(Object.prototype);
    expect(Object.hasOwn(root.added, '__proto__')).toBe(true);
    expect(root.added.__proto__).toEqual({ injected: true });
    expect(root.added.self).toBe(root.added);
    expect(Object.hasOwn(Object.prototype, 'injected')).toBe(false);
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
});

test('serialized factory runs with only browser-standard globals in another realm', () => {
    const entry = { content: 'before' };
    const root = { entry, forced: new Map([['book.1', entry]]) };
    const captured = createWorldInfoGraphCodec().capture(root);
    const script = new Script(`
        const codec = (${createWorldInfoGraphCodec.toString()})();
        const opened = codec.open(JSON.parse(input));
        opened.value.entry.content = 'after';
        opened.value.forced.set('book.2', opened.value.entry);
        JSON.stringify(opened.reply());
    `);
    const response = script.runInNewContext({ input: JSON.stringify(captured.wire) });
    captured.apply(JSON.parse(response));
    expect(root.entry).toBe(entry);
    expect(entry.content).toBe('after');
    expect(root.forced.get('book.2')).toBe(entry);
});

test('retains data identities from a native cross-realm callback without admitting custom prototypes', () => {
    const original = new Script(`(() => {
        const entry = { content: 'before' };
        return { entry, array: [entry], map: new Map([['Book.1', entry]]), set: new Set([entry]) };
    })()`).runInNewContext();
    const codec = createWorldInfoGraphCodec();
    const captured = codec.capture(original);
    const opened = codec.open(captured.wire);
    opened.value.entry.content = 'after';
    captured.apply(opened.reply());
    expect(original.entry.content).toBe('after');
    expect(original.array[0]).toBe(original.entry);
    expect(original.map.get('Book.1')).toBe(original.entry);
    expect(original.set.has(original.entry)).toBe(true);
    for (const value of new Script('[new (class Custom {})(), new (class Custom extends Array {})(), Object.create(Map.prototype)]').runInNewContext()) {
        expect(() => codec.capture(value)).toThrow(/Unsupported/);
    }
});

test.each([
    ['function', () => {}],
    ['symbol', Symbol('private-input')],
    ['Date', new Date(0)],
    ['typed array', new Uint8Array([1])],
    ['DataView', new DataView(new ArrayBuffer(1))],
    ['ArrayBuffer', new ArrayBuffer(1)],
    ['RegExp', /private-input/],
    ['class instance', new (class Entry {})()],
    ['forged Map', Object.create(Map.prototype)],
    ['forged Set', Object.create(Set.prototype)],
    ['symbol key', { [Symbol('private-input')]: 1 }],
    ['nonenumerable property', Object.defineProperty({}, 'private-input', { value: 1 })],
])('rejects unsupported %s shapes without disclosing input', (_name, value) => {
    const capture = () => createWorldInfoGraphCodec().capture({ value });
    expect(capture).toThrow(TypeError);
    expect(capture).not.toThrow(/private-input/);
});

test('rejects accessors without invoking them', () => {
    let reads = 0;
    const root = Object.defineProperty({}, 'private-input', { enumerable: true, get() { reads++; return 1; } });
    expect(() => createWorldInfoGraphCodec().capture(root)).toThrow(TypeError);
    expect(reads).toBe(0);
});

const corruptions = [
    ['out-of-range late reference', wire => wire[2].at(-1)[2].push(['bad', ['ref', wire[2].length]])],
    ['duplicate retained id', wire => { wire[2][1][0] = 0; }],
    ['missing retained id', wire => { wire[2].pop(); }],
    ['retained root prototype type', wire => { wire[2][0][1] = 1; }],
    ['retained Map type', wire => { const node = wire[2].find(item => item[1] === 3); node[1] = 4; node[3] = []; }],
    ['invalid root reference', wire => { wire[1] = ['ref', wire[2].length]; }],
    ['duplicate own property', wire => { wire[2][0][2].push(['status', ['string', 'private-input']]); }],
    ['array length conflict', wire => { wire[2].find(item => item[1] === 2)[2].push(['999', ['null']]); }],
    ['invalid bigint', wire => { wire[2].at(-1)[2].push(['bad', ['bigint', 'private-input']]); }],
    ['invalid number', wire => { wire[2].at(-1)[2].push(['bad', ['number', 'private-input']]); }],
    ['untagged negative zero', wire => { wire[2].at(-1)[2].push(['bad', ['number', -0]]); }],
    ['untagged nonfinite number', wire => { wire[2].at(-1)[2].push(['bad', ['number', NaN]]); }],
    ['duplicate Map key', wire => { const entries = wire[2].find(item => item[1] === 3)[3]; entries.push(transfer(entries[0])); }],
    ['duplicate Set member', wire => { const entries = wire[2].find(item => item[1] === 4)[3]; entries.push(transfer(entries[0])); }],
    ['prototype-shaped node', wire => { wire[2][wire[2].length - 1] = JSON.parse('{"__proto__":{"private-input":true}}'); }],
    ['symbol on wire tuple', wire => { wire[2].at(-1)[Symbol('private-input')] = 1; }],
];

test.each(corruptions)('rejects %s atomically before changing native scanner state', (_name, corrupt) => {
    const entry = { content: 'before' };
    const entries = [entry];
    const forced = new Map([['book.1', entry]]);
    const activated = new Set([entry]);
    const root = { status: 'before', entries, forced, activated };
    const captured = createWorldInfoGraphCodec().capture(root);
    const opened = createWorldInfoGraphCodec().open(transfer(captured.wire));
    opened.value.status = 'after';
    opened.value.entries[0].content = 'after';
    const added = { content: 'added' };
    opened.value.entries.push(added);
    opened.value.forced.set('book.2', added);
    opened.value.activated.add(added);
    const reply = transfer(opened.reply());
    corrupt(reply);
    expect(() => captured.prepare(reply)).toThrow(TypeError);
    expect(() => captured.apply(reply)).toThrow(TypeError);
    expect(root).toEqual({ status: 'before', entries, forced, activated });
    expect(root.entries).toBe(entries);
    expect(entries).toEqual([entry]);
    expect(entry.content).toBe('before');
    expect([...forced]).toEqual([['book.1', entry]]);
    expect([...activated]).toEqual([entry]);
});

test('rejects accessor-bearing wire tuples without invoking them or partially applying', () => {
    const root = { status: 'before', child: {} };
    const captured = createWorldInfoGraphCodec().capture(root);
    const opened = createWorldInfoGraphCodec().open(transfer(captured.wire));
    opened.value.status = 'after';
    const reply = transfer(opened.reply());
    let reads = 0;
    const pair = ['bad', ['null']];
    Object.defineProperty(pair, '1', { enumerable: true, get() { reads++; return ['null']; } });
    reply[2].at(-1)[2].push(pair);
    expect(() => captured.prepare(reply)).toThrow(TypeError);
    expect(() => captured.apply(reply)).toThrow(TypeError);
    expect(root.status).toBe('before');
    expect(reads).toBe(0);
});

test('validates every retained destination before mutating a writable ancestor', () => {
    const root = { status: 'before', child: { content: 'before' } };
    const captured = createWorldInfoGraphCodec().capture(root);
    const opened = createWorldInfoGraphCodec().open(transfer(captured.wire));
    opened.value.status = 'after';
    opened.value.child.content = 'after';
    Object.freeze(root.child);
    expect(() => captured.apply(transfer(opened.reply()))).toThrow(TypeError);
    expect(root.status).toBe('before');
    expect(root.child.content).toBe('before');
});

test('supports unchanged readonly plain data and frozen Maps with mutable native contents', () => {
    const entry = Object.freeze({ uid: 1 });
    const forced = Object.freeze(new Map([['book.1', entry]]));
    const root = Object.freeze({ entry, forced });
    roundTrip(root, value => { value.forced.set('book.2', value.entry); });
    expect(root.entry).toBe(entry);
    expect(root.forced).toBe(forced);
    expect(forced.get('book.2')).toBe(entry);
});

test('walks deeply nested callback metadata iteratively rather than overflowing the call stack', () => {
    const root = {};
    let tail = root;
    for (let index = 0; index < 12000; index++) tail = tail.next = {};
    roundTrip(root, value => {
        let receiverTail = value;
        for (let index = 0; index < 12000; index++) receiverTail = receiverTail.next;
        receiverTail.content = 'after';
    });
    expect(tail.content).toBe('after');
});

test.each(['capture', 'reply'])('bounds %s traversal by the total object count', phase => {
    const objects = Array.from({ length: MAX_OBJECTS }, () => ({}));
    if (phase === 'capture') {
        expect(() => createWorldInfoGraphCodec().capture(objects)).toThrow(RangeError);
    } else {
        const captured = createWorldInfoGraphCodec().capture({});
        const opened = createWorldInfoGraphCodec().open(captured.wire);
        opened.value.entries = objects;
        expect(() => opened.reply()).toThrow(RangeError);
    }
});

test('bounds incoming object tables before decoding or mutating native state', () => {
    const root = { status: 'before' };
    const captured = createWorldInfoGraphCodec().capture(root);
    const oversized = [];
    oversized.length = MAX_OBJECTS + 1;
    const wire = [1, ['null'], oversized];
    expect(() => createWorldInfoGraphCodec().open(wire)).toThrow(RangeError);
    expect(() => captured.prepare(wire)).toThrow(RangeError);
    expect(() => captured.apply(wire)).toThrow(RangeError);
    expect(root.status).toBe('before');
});

test('enforces the exact 32 MiB UTF-8 JSON boundary in capture, open, reply and apply', () => {
    const codec = createWorldInfoGraphCodec();
    const overhead = Buffer.byteLength(JSON.stringify(codec.capture('').wire));
    const text = 'x'.repeat(MAX_BYTES - overhead);
    const captured = codec.capture(text);
    expect(Buffer.byteLength(JSON.stringify(captured.wire))).toBe(MAX_BYTES);
    const tooLarge = text + 'x';
    expect(() => codec.capture(tooLarge)).toThrow(RangeError);
    expect(() => codec.open([1, ['string', tooLarge], []])).toThrow(RangeError);
    const root = { status: 'before' };
    const original = codec.capture(root);
    const opened = codec.open(original.wire);
    opened.value = tooLarge;
    expect(() => opened.reply()).toThrow(RangeError);
    const oversizedReply = transfer(original.wire);
    oversizedReply[1] = ['string', tooLarge];
    expect(() => original.prepare(oversizedReply)).toThrow(RangeError);
    expect(() => original.apply(oversizedReply)).toThrow(RangeError);
    expect(root.status).toBe('before');
});

test.each([
    ['UTF-8', '\u0800', 3],
    ['JSON control escaping', '\u0000', 6],
    ['unpaired surrogate escaping', '\ud800', 6],
    ['surrogate pairs', '\ud83d\ude00', 4],
])('charges %s bytes rather than JavaScript string length', (_name, unit, bytes) => {
    const value = unit.repeat(Math.ceil(MAX_BYTES / bytes));
    expect(() => createWorldInfoGraphCodec().capture(value)).toThrow(RangeError);
});

test('prepare stages detached collection updates without mutating native state until admission commits', () => {
    const entry = { content: 'before' };
    const entries = [entry];
    const forced = new Map([['book.1', entry]]);
    const root = { entries, forced };
    const captured = createWorldInfoGraphCodec().capture(root);
    const opened = createWorldInfoGraphCodec().open(transfer(captured.wire));
    const added = { original: opened.value.entries[0] };
    added.self = added;
    opened.value.entries[0].content = 'after';
    opened.value.entries.push(added);
    opened.value.forced.set('book.2', added);
    opened.value.entries = [added];
    opened.value.forced = new Map([['replacement', added]]);
    const reply = transfer(opened.reply());
    const commit = captured.prepare(reply);
    expect(entry.content).toBe('before');
    expect(root.entries).toBe(entries);
    expect(entries).toEqual([entry]);
    expect(root.forced).toBe(forced);
    expect([...forced]).toEqual([['book.1', entry]]);
    // Admission must use a detached, validated plan, not re-read mutable ACK data.
    for (const node of reply[2]) { node[1] = 99; node[2].length = 0; node[3] = -1; }
    reply.length = 0;
    commit();
    const restored = root.entries[0];
    expect(entry.content).toBe('after');
    expect(entries).toEqual([entry, restored]);
    expect(root.entries).not.toBe(entries);
    expect(root.forced).not.toBe(forced);
    expect(forced.get('book.2')).toBe(restored);
    expect(root.forced.get('replacement')).toBe(restored);
    expect(restored.original).toBe(entry);
    expect(restored.self).toBe(restored);
});

test('a prepared ACK may be discarded without changing any retained native objects', () => {
    const entry = { content: 'before' };
    const forced = new Map([['book.1', entry]]);
    const root = { entry, forced };
    const captured = createWorldInfoGraphCodec().capture(root);
    const opened = createWorldInfoGraphCodec().open(transfer(captured.wire));
    opened.value.entry.content = 'after';
    opened.value.forced.clear();
    captured.prepare(transfer(opened.reply()));
    expect(root.entry).toBe(entry);
    expect(entry.content).toBe('before');
    expect([...forced]).toEqual([['book.1', entry]]);
});
