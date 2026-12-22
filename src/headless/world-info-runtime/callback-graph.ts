/** A data-only graph bridge that can also be installed with its serialized factory. */
export function createWorldInfoGraphCodec(): {
    capture(value: unknown): { wire: unknown; prepare(reply: unknown): () => void; apply(reply: unknown): void };
    open(wire: unknown): { value: unknown; reply(): unknown };
} {
    type Kind = 0 | 1 | 2 | 3 | 4;
    type NumberToken = number | 'NaN' | 'Infinity' | '-Infinity' | '-0';
    type Atom = ['null' | 'undefined'] | ['boolean', boolean] | ['string' | 'bigint', string] | ['number', NumberToken] | ['ref', number];
    type Props = [string, Atom][];
    type Node = [number, 0 | 1, Props, null] | [number, 2, Props, number] | [number, 3, Props, [Atom, Atom][]] | [number, 4, Props, Atom[]];
    type Plan = { props: Map<string, unknown> } & (
        { kind: 0 | 1; body: null } | { kind: 2; body: number }
        | { kind: 3; body: [unknown, unknown][] } | { kind: 4; body: unknown[] }
    );
    type Graph = { wire: unknown; objects: object[]; kinds: Kind[] };
    const MAX_OBJECTS = 262144;
    const MAX_BYTES = 32 * 1024 * 1024;
    const invalid = (): never => { throw new TypeError('Unsupported World Info callback graph'); };
    const exceeded = (): never => { throw new RangeError('World Info callback graph limit exceeded'); };
    const own = Object.getOwnPropertyDescriptor;
    const define = Object.defineProperty;
    const mapEach = Map.prototype.forEach;
    const setEach = Set.prototype.forEach;
    const mapSize = own(Map.prototype, 'size')!.get!;
    const setSize = own(Set.prototype, 'size')!.get!;
    const mapSet = Map.prototype.set;
    const mapClear = Map.prototype.clear;
    const setAdd = Set.prototype.add;
    const setClear = Set.prototype.clear;

    function budget() {
        let size = 0;
        return (bytes: number): void => { size += bytes; if (size > MAX_BYTES) exceeded(); };
    }

    // JSON's UTF-8 size, including quotes, escaping and unpaired UTF-16 surrogates.
    // Counting incrementally avoids allocating a second, potentially oversized wire string.
    function stringSize(value: string, add: (bytes: number) => void): void {
        if (value.length > MAX_BYTES) exceeded();
        let bytes = 2;
        for (let i = 0; i < value.length; i++) {
            const code = value.charCodeAt(i);
            if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) bytes += 2;
            else if (code < 32) bytes += 6;
            else if (code < 128) bytes++;
            else if (code < 2048) bytes += 2;
            else if (code >= 0xd800 && code <= 0xdbff) {
                const next = value.charCodeAt(i + 1);
                if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; }
                else bytes += 6;
            } else if (code >= 0xdc00 && code <= 0xdfff) bytes += 6;
            else bytes += 3;
            if (bytes >= 4096) { add(bytes); bytes = 0; }
        }
        add(bytes);
    }

    function charge(atom: Atom, add: (bytes: number) => void): void {
        add(2);
        stringSize(atom[0], add);
        if (atom.length === 2) {
            const body = atom[1];
            add(1);
            if (typeof body === 'string') stringSize(body, add);
            else add(String(body).length);
        }
    }

    function intrinsicPrototype(proto: object, constructor: Function): boolean {
        if (proto === constructor.prototype) return true;
        const descriptor = own(proto, 'constructor');
        if (!descriptor || !('value' in descriptor) || typeof descriptor.value !== 'function') return false;
        const prototype = own(descriptor.value, 'prototype');
        return prototype?.value === proto && Function.prototype.toString.call(descriptor.value) === Function.prototype.toString.call(constructor);
    }

    function kindOf(value: object): Kind {
        const proto = Object.getPrototypeOf(value);
        if (Array.isArray(value)) { if (proto === null || !intrinsicPrototype(proto, Array)) invalid(); return 2; }
        if (proto === null) return 1;
        if (intrinsicPrototype(proto, Object)) return 0;
        const kind = intrinsicPrototype(proto, Map) ? 3 : intrinsicPrototype(proto, Set) ? 4 : undefined;
        if (kind !== undefined) {
            // Intrinsic brand checks reject objects merely inheriting these prototypes.
            try { (kind === 3 ? mapSize : setSize).call(value); }
            catch { return invalid(); }
            return kind;
        }
        return invalid();
    }

    function properties(value: object, kind: Kind, visit?: (key: string, item: unknown) => void): void {
        for (const key of Reflect.ownKeys(value)) {
            if (typeof key !== 'string') return invalid();
            const descriptor = own(value, key)!;
            if (kind === 2 && key === 'length') continue;
            if (!('value' in descriptor) || !descriptor.enumerable) invalid();
            visit?.(key, descriptor.value);
        }
    }

    function encode(value: unknown, retained: object[] = [], expected: Kind[] = []): Graph {
        const add = budget();
        const objects = retained.slice();
        const kinds: Kind[] = [];
        const ids = new Map<object, number>();
        if (objects.length > MAX_OBJECTS) exceeded();
        for (let i = 0; i < objects.length; i++) {
            if (ids.has(objects[i])) invalid();
            ids.set(objects[i], i);
        }
        function atom(item: unknown): Atom {
            let result: Atom;
            if (item === null) result = ['null'];
            else switch (typeof item) {
                case 'undefined': result = ['undefined']; break;
                case 'boolean': result = ['boolean', item]; break;
                case 'string': result = ['string', item]; break;
                case 'number':
                    result = ['number', Number.isNaN(item) ? 'NaN' : item === Infinity ? 'Infinity' : item === -Infinity ? '-Infinity' : Object.is(item, -0) ? '-0' : item];
                    break;
                case 'bigint': result = ['bigint', String(item)]; break;
                case 'object': {
                    let id = ids.get(item);
                    if (id === undefined) {
                        if (objects.length === MAX_OBJECTS) exceeded();
                        id = objects.length;
                        ids.set(item, id);
                        objects.push(item);
                    }
                    result = ['ref', id];
                    break;
                }
                default: return invalid();
            }
            charge(result, add);
            return result;
        }
        add(7); // [1,root,[nodes]] without root or nodes
        const root = atom(value);
        const nodes: Node[] = [];
        for (let id = 0; id < objects.length; id++) {
            const object = objects[id];
            const kind = kindOf(object);
            if (id < retained.length && kind !== expected[id]) invalid();
            kinds.push(kind);
            if (id) add(1);
            // [id,kind,props,body], with the props array counted here.
            add(7 + String(id).length + String(kind).length);
            const props: Props = [];
            properties(object, kind, (key, item) => {
                if (props.length) add(1);
                add(3); // [key,value]
                stringSize(key, add);
                props.push([key, atom(item)]);
            });
            if (kind === 2) {
                const length = own(object, 'length')!.value as number;
                add(String(length).length);
                nodes.push([id, kind, props, length]);
            } else if (kind === 3) {
                const entries: [Atom, Atom][] = [];
                add(2);
                mapEach.call(object, (item: unknown, key: unknown) => {
                    if (entries.length) add(1);
                    add(3);
                    entries.push([atom(key), atom(item)]);
                });
                nodes.push([id, kind, props, entries]);
            } else if (kind === 4) {
                const entries: Atom[] = [];
                add(2);
                setEach.call(object, (item: unknown) => {
                    if (entries.length) add(1);
                    entries.push(atom(item));
                });
                nodes.push([id, kind, props, entries]);
            } else { add(4); nodes.push([id, kind, props, null]); }
        }
        return { wire: [1, root, nodes], objects, kinds };
    }

    // Wire containers are dense data-only arrays. Inspect descriptors before reading
    // their elements so malformed payloads cannot run accessors during validation.
    function list(value: unknown, length?: number, limit = MAX_BYTES >>> 1): unknown[] {
        if (!Array.isArray(value) || kindOf(value) !== 2) return invalid();
        const size = own(value, 'length')!.value as number;
        if (size > limit) exceeded();
        if (length !== undefined && size !== length) invalid();
        const keys = Reflect.ownKeys(value);
        if (keys.length !== size + 1) invalid();
        for (let i = 0; i < size; i++) {
            const descriptor = own(value, String(i));
            if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) invalid();
        }
        return value;
    }

    function validate(wire: unknown, retainedKinds: Kind[]): { root: Atom; nodes: Node[] } {
        const add = budget();
        const packet = list(wire, 3);
        if (packet[0] !== 1) invalid();
        const nodes = list(packet[2], undefined, MAX_OBJECTS);
        if (nodes.length < retainedKinds.length) invalid();
        function atom(input: unknown): Atom {
            const value = list(input);
            if (value.length !== 1 && value.length !== 2) return invalid();
            const tag = value[0];
            const body = value.length === 2 ? value[1] : undefined;
            if (tag === 'null' || tag === 'undefined') {
                if (value.length !== 1) invalid();
            } else {
                if (value.length !== 2) invalid();
                switch (tag) {
                    case 'boolean': if (typeof body !== 'boolean') invalid(); break;
                    case 'string': if (typeof body !== 'string') invalid(); break;
                    case 'number':
                        if (typeof body === 'number') { if (!Number.isFinite(body) || Object.is(body, -0)) invalid(); }
                        else if (body !== 'NaN' && body !== 'Infinity' && body !== '-Infinity' && body !== '-0') invalid();
                        break;
                    case 'bigint':
                        if (typeof body !== 'string') return invalid();
                        // Charge before inspecting or converting arbitrarily large integers.
                        charge(['bigint', body], add);
                        if (!/^(?:0|-?[1-9][0-9]*)$/.test(body)) invalid();
                        return ['bigint', body];
                    case 'ref': if (typeof body !== 'number' || !Number.isInteger(body) || body < 0 || body >= nodes.length || Object.is(body, -0)) invalid(); break;
                    default: return invalid();
                }
            }
            // All tuple elements and the tag-specific payload were validated above.
            const parsed = value as Atom;
            charge(parsed, add);
            return parsed;
        }
        add(7);
        const root = atom(packet[1]);
        for (let id = 0; id < nodes.length; id++) {
            const node = list(nodes[id], 4);
            const kind = node[1];
            if (node[0] !== id || Object.is(node[0], -0) || typeof kind !== 'number' || !Number.isInteger(kind) || kind < 0 || kind > 4 || Object.is(kind, -0)) invalid();
            if (id < retainedKinds.length && kind !== retainedKinds[id]) invalid();
            if (id) add(1);
            add(7 + String(id).length + String(kind).length);
            const props = list(node[2]);
            const keys = new Set<string>();
            const body = node[3];
            if (kind === 2 && (typeof body !== 'number' || !Number.isInteger(body) || body < 0 || body > 0xffffffff || Object.is(body, -0))) invalid();
            for (let p = 0; p < props.length; p++) {
                const pair = list(props[p], 2);
                const key = pair[0];
                if (typeof key !== 'string') return invalid();
                if (keys.has(key)) invalid();
                keys.add(key);
                if (p) add(1);
                add(3);
                stringSize(key, add);
                if (kind === 2) {
                    if (key === 'length') invalid();
                    const index = Number(key);
                    if (Number.isInteger(index) && index >= 0 && index < 0xffffffff && String(index) === key && typeof body === 'number' && index >= body) invalid();
                }
                atom(pair[1]);
            }
            if (kind === 2) add(String(body).length);
            else if (kind === 3 || kind === 4) {
                const entries = list(body);
                add(2);
                for (let e = 0; e < entries.length; e++) {
                    if (e) add(1);
                    if (kind === 3) {
                        const pair = list(entries[e], 2);
                        add(3);
                        atom(pair[0]);
                        atom(pair[1]);
                    } else atom(entries[e]);
                }
            } else { if (body !== null) invalid(); add(4); }
        }
        // Every node, property, collection entry and reference has been parsed above.
        const parsedNodes = nodes as Node[];
        return { root, nodes: parsedNodes };
    }

    function prepareRestore(wire: unknown, retained: object[] = [], retainedKinds: Kind[] = []): { value: unknown; objects: object[]; kinds: Kind[]; commit(): void } {
        const { root, nodes } = validate(wire, retainedKinds);
        const objects = retained.slice();
        const kinds: Kind[] = [];
        // Validate every destination before changing even the first retained object.
        for (let id = 0; id < nodes.length; id++) {
            const kind = nodes[id][1];
            kinds.push(kind);
            if (id < retained.length) {
                if (kindOf(objects[id]) !== kind) invalid();
                properties(objects[id], kind);
            } else objects.push(kind === 0 ? {} : kind === 1 ? Object.create(null) : kind === 2 ? [] : kind === 3 ? new Map() : new Set());
        }
        function resolve(atom: Atom): unknown {
            switch (atom[0]) {
                case 'null': return null;
                case 'undefined': return undefined;
                case 'ref': return objects[atom[1]];
                case 'bigint': return BigInt(atom[1]);
                case 'number':
                    if (atom[1] === 'NaN') return NaN;
                    if (atom[1] === 'Infinity') return Infinity;
                    if (atom[1] === '-Infinity') return -Infinity;
                    if (atom[1] === '-0') return -0;
                    return atom[1];
                default: return atom[1];
            }
        }
        const plans: Plan[] = [];
        for (const node of nodes) {
            const props = new Map<string, unknown>();
            for (const [key, atom] of node[2]) props.set(key, resolve(atom));
            if (node[1] === 3) {
                const pairs: [unknown, unknown][] = [];
                const seen = new Set<unknown>();
                for (const [keyAtom, valueAtom] of node[3]) {
                    const key = resolve(keyAtom);
                    if (seen.has(key)) invalid();
                    seen.add(key);
                    pairs.push([key, resolve(valueAtom)]);
                }
                plans.push({ kind: 3, props, body: pairs });
            } else if (node[1] === 4) {
                const entries: unknown[] = [];
                const seen = new Set<unknown>();
                for (const entry of node[3]) {
                    const key = resolve(entry);
                    if (seen.has(key)) invalid();
                    seen.add(key);
                    entries.push(key);
                }
                plans.push({ kind: 4, props, body: entries });
            } else if (node[1] === 2) plans.push({ kind: 2, props, body: node[3] });
            else plans.push({ kind: node[1], props, body: null });
        }
        for (let id = 0; id < retained.length; id++) {
            const target = retained[id];
            const desired = plans[id].props;
            for (const key of Reflect.ownKeys(target)) {
                if (plans[id].kind === 2 && key === 'length') continue;
                if (typeof key !== 'string') return invalid();
                const descriptor = own(target, key)!;
                if (!descriptor.configurable && (!desired.has(key) || (!descriptor.writable && !Object.is(descriptor.value, desired.get(key))))) invalid();
            }
            if (!Object.isExtensible(target)) {
                for (const key of desired.keys()) if (!own(target, key)) invalid();
            }
            const plan = plans[id];
            if (plan.kind === 2) {
                const length = own(target, 'length')!;
                if (!length.writable && length.value !== plan.body) invalid();
            }
        }
        const value = resolve(root);
        const commit = (): void => {
            for (let id = 0; id < objects.length; id++) {
                const target = objects[id];
                const plan = plans[id];
                const extensible = Object.isExtensible(target);
                for (const key of Reflect.ownKeys(target)) {
                    if (plan.kind === 2 && key === 'length') continue;
                    if (own(target, key)!.configurable && (extensible || !plan.props.has(String(key)))) Reflect.deleteProperty(target, key);
                }
                if (plan.kind === 2) define(target, 'length', { value: plan.body });
                else if (plan.kind === 3) {
                    mapClear.call(target);
                    for (const [key, item] of plan.body) mapSet.call(target, key, item);
                } else if (plan.kind === 4) {
                    setClear.call(target);
                    for (const item of plan.body) setAdd.call(target, item);
                }
                for (const [key, item] of plan.props) {
                    const existing = own(target, key);
                    define(target, key, existing && !existing.configurable
                        ? { value: item }
                        : { value: item, enumerable: true, writable: true, configurable: true });
                }
            }
        };
        return { value, objects, kinds, commit };
    }

    return {
        capture(value: unknown) {
            const graph = encode(value);
            const prepare = (reply: unknown): (() => void) => prepareRestore(reply, graph.objects, graph.kinds).commit;
            return { wire: graph.wire, prepare, apply(reply: unknown): void { prepare(reply)(); } };
        },
        open(wire: unknown) {
            const graph = prepareRestore(wire);
            graph.commit();
            const session = {
                value: graph.value,
                reply(): unknown { return encode(session.value, graph.objects, graph.kinds).wire; },
            };
            return session;
        },
    };
}
