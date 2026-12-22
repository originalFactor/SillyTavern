type BrowserWorldbookHost = {
    enabled: boolean;
    readChatBinding(): string | null;
    request(operation: string, args: object): Promise<unknown>;
};

/** Account-scoped source Worldbook CRUD, legacy entries and bindings; serialized without module dependencies. */
export function installBrowserWorldbook(w: Pick<Window, 'addEventListener'> & { TavernHelper?: unknown }, host: BrowserWorldbookHost) {
    let disposed = false;
    let writing = false;
    let pendingCancel: ((reason: unknown) => void) | undefined;
    const maxBytes = 8 * 1024 * 1024;
    const maxEntries = 20000;
    const maxRawBytes = 4 * 1024 * 1024;
    const objectConstructor = Function.prototype.toString.call(Object);
    const arrayConstructor = Function.prototype.toString.call(Array);
    const Regex = RegExp;
    const regexSource = Object.getOwnPropertyDescriptor(Regex.prototype, 'source')!.get!;
    // RegExp.prototype.flags itself performs ordinary property reads. Capture the brand-checking
    // flag intrinsics instead, so source objects cannot run getters during serialization.
    const regexFlags = ['hasIndices', 'global', 'ignoreCase', 'multiline', 'dotAll', 'unicode', 'unicodeSets', 'sticky']
        .map((name, index) => ({ get: Object.getOwnPropertyDescriptor(Regex.prototype, name)?.get, flag: 'dgimsuvy'[index] }));
    const inactive = () => new Error('Browser Worldbook access is disabled or this realm requires new approval. Do not replay Worldbook operations.');
    const assertActive = () => { if (!host.enabled || disposed) throw inactive(); };
    const retire = (reason: unknown) => {
        if (disposed) return;
        disposed = true;
        const cancel = pendingCancel;
        pendingCancel = undefined;
        cancel?.(reason);
    };
    const dispose = () => retire(inactive());
    const invalid = () => new TypeError('Worldbook data must be bounded, finite plain JSON with valid source entry fields.');
    const charge = (state: { bytes: number }, count: number) => {
        state.bytes += count;
        if (state.bytes > maxBytes) throw invalid();
    };
    const quotedBytes = (value: string) => {
        let bytes = 2;
        for (let index = 0; index < value.length; index++) {
            const code = value.charCodeAt(index);
            if (code === 34 || code === 92) bytes += 2;
            else if (code < 0x20) bytes += code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
            else if (code >= 0xd800 && code <= 0xdbff) {
                const next = value.charCodeAt(index + 1);
                if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; index++; }
                else bytes += 6;
            } else if (code >= 0xdc00 && code <= 0xdfff) bytes += 6;
            else bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
            if (bytes > maxBytes) return maxBytes + 1;
        }
        return bytes;
    };
    const rawBytes = (value: string) => {
        let bytes = 0;
        for (let index = 0; index < value.length; index++) {
            const code = value.charCodeAt(index);
            if (code >= 0xd800 && code <= 0xdbff && value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) { bytes += 4; index++; }
            else bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
            if (bytes > maxRawBytes) break;
        }
        return bytes;
    };
    const plainPrototype = (prototype: object | null, array: boolean): boolean => {
        if (prototype === null || prototype === (array ? Array.prototype : Object.prototype)) return true;
        const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor');
        assertActive();
        const parent = Object.getPrototypeOf(prototype);
        assertActive();
        if (!constructor || !('value' in constructor) || typeof constructor.value !== 'function') return false;
        if (!array) return parent === null && Function.prototype.toString.call(constructor.value) === objectConstructor;
        return Array.isArray(prototype) && Function.prototype.toString.call(constructor.value) === arrayConstructor && parent !== null && plainPrototype(parent, false);
    };
    const keywordPath = (path: string[]) => path.length === 4 && path[1] === 'strategy' && path[2] === 'keys'
        || path.length === 5 && path[1] === 'strategy' && path[2] === 'keys_secondary' && path[3] === 'keys';
    const detach = (value: unknown, state: { bytes: number }, seen: Set<object>, path: string[], regex: boolean, preserveUndefined = false): unknown => {
        assertActive();
        if (path.length > 96) throw invalid();
        if (value === null) { charge(state, 4); return null; }
        if (typeof value === 'string') { charge(state, quotedBytes(value)); return value; }
        if (typeof value === 'boolean') { charge(state, value ? 4 : 5); return value; }
        if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) { charge(state, String(value).length); return value; }
        if (typeof value !== 'object' || value === null || seen.has(value)) throw invalid();
        if (regex && keywordPath(path)) {
            let source: string | undefined;
            try { source = regexSource.call(value); } catch { /* Not a genuine RegExp. */ }
            if (source !== undefined) {
                let flags = '';
                for (const flag of regexFlags) if (flag.get?.call(value)) flags += flag.flag;
                const encoded = `/${source}/${flags}`;
                charge(state, quotedBytes(encoded));
                return encoded;
            }
        }
        const array = Array.isArray(value);
        const prototype = Object.getPrototypeOf(value);
        assertActive();
        if (!plainPrototype(prototype, array)) throw invalid();
        const keys = Reflect.ownKeys(value);
        assertActive();
        if (array) {
            const length = Object.getOwnPropertyDescriptor(value, 'length');
            assertActive();
            if (!length || !('value' in length) || keys.length !== length.value + 1) throw invalid();
        }
        seen.add(value);
        const result: unknown[] | Record<string, unknown> = array ? [] : Object.create(null);
        charge(state, 2);
        let count = 0;
        try {
            for (const key of keys) {
                if (array && key === 'length') continue;
                const descriptor = Object.getOwnPropertyDescriptor(value, key);
                assertActive();
                if (typeof key !== 'string' || !descriptor || !('value' in descriptor) || !descriptor.enumerable) throw invalid();
                if (array && key !== String(count)) throw invalid();
                if (!array && descriptor.value === undefined && !preserveUndefined) continue;
                if (count++) charge(state, 1);
                if (!array) charge(state, quotedBytes(key) + 1);
                const item = !array && descriptor.value === undefined ? undefined : detach(descriptor.value, state, seen, [...path, key], regex, preserveUndefined);
                Object.defineProperty(result, key, { value: item, enumerable: true, configurable: true, writable: true });
            }
            return result;
        } finally { seen.delete(value); }
    };
    const copy = (value: unknown, regex = false, preserveUndefined = false) => detach(value, { bytes: 0 }, new Set(), [], regex, preserveUndefined);
    const record = (value: unknown): Record<string, any> => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
        return value as Record<string, any>;
    };
    const nameOf = (name: unknown): string => {
        if (typeof name !== 'string' || !name.trim() || name !== name.trim() || name.endsWith('.') || name.includes('..') || !/^[\p{L}\p{N}\p{M}_ .()-]+$/u.test(name) || quotedBytes(name) - 2 > 240) throw new TypeError('Worldbook name must be a safe nonempty string.');
        return name;
    };
    const optionsOf = (options: unknown) => {
        if (options === undefined) return;
        const value = record(copy(options));
        for (const key of Object.keys(value)) if (key !== 'render') throw invalid();
        if (Object.hasOwn(value, 'render') && value.render !== 'debounced' && value.render !== 'immediate') throw new TypeError('render must be debounced or immediate.');
    };
    const fields = (value: Record<string, any>, strings: string[], numbers: string[], booleans: string[]) => {
        for (const key of strings) if (Object.hasOwn(value, key) && typeof value[key] !== 'string') throw invalid();
        for (const key of numbers) if (Object.hasOwn(value, key) && typeof value[key] !== 'number') throw invalid();
        for (const key of booleans) if (Object.hasOwn(value, key) && typeof value[key] !== 'boolean') throw invalid();
    };
    const onlyFields = (value: Record<string, any>, allowed: string[]) => {
        for (const key of Object.keys(value)) if (!allowed.includes(key)) throw invalid();
    };
    const enumField = (value: Record<string, any>, key: string, choices: unknown[]) => {
        if (Object.hasOwn(value, key) && !choices.includes(value[key])) throw invalid();
    };
    const nullableNumbers = (value: Record<string, any>, keys: string[]) => {
        for (const key of keys) if (Object.hasOwn(value, key) && value[key] !== null && typeof value[key] !== 'number') throw invalid();
    };
    const keywordArray = (value: unknown, wire: boolean) => {
        if (!Array.isArray(value)) throw invalid();
        for (let index = 0; index < value.length; index++) {
            const item = value[index];
            if (typeof item === 'string') continue;
            if (!wire) throw invalid();
            const tag = record(item);
            if (Object.keys(tag).length !== 2 || typeof tag.source !== 'string' || typeof tag.flags !== 'string') throw invalid();
            value[index] = new Regex(tag.source, tag.flags);
        }
    };
    const entriesOf = (input: unknown, wire = false): Record<string, any>[] => {
        // Reserve bounded mutation-envelope overhead (name, revision, method and property names).
        const value = wire ? input : detach(input, { bytes: 1024 }, new Set(), [], true);
        if (!Array.isArray(value) || value.length > maxEntries) throw invalid();
        for (const item of value) {
            const entry = record(item);
            fields(entry, ['name', 'content', 'group', 'automationId', 'outletName'], ['uid', 'probability', 'groupWeight'], ['enabled', 'addMemo', 'matchPersonaDescription', 'matchCharacterDescription', 'matchCharacterPersonality', 'matchCharacterDepthPrompt', 'matchScenario', 'matchCreatorNotes', 'groupOverride', 'ignoreBudget']);
            onlyFields(entry, ['uid', 'name', 'enabled', 'strategy', 'position', 'content', 'probability', 'recursion', 'effect', 'extra', 'addMemo', 'matchPersonaDescription', 'matchCharacterDescription', 'matchCharacterPersonality', 'matchCharacterDepthPrompt', 'matchScenario', 'matchCreatorNotes', 'group', 'groupOverride', 'groupWeight', 'caseSensitive', 'matchWholeWords', 'useGroupScoring', 'automationId', 'ignoreBudget', 'outletName', 'triggers', 'characterFilter']);
            if (entry.uid !== undefined && !Number.isSafeInteger(entry.uid)) throw invalid();
            for (const key of ['caseSensitive', 'matchWholeWords', 'useGroupScoring']) if (Object.hasOwn(entry, key) && entry[key] !== null && typeof entry[key] !== 'boolean') throw invalid();
            if (entry.triggers !== undefined && (!Array.isArray(entry.triggers) || entry.triggers.some((item: unknown) => typeof item !== 'string'))) throw invalid();
            if (entry.characterFilter !== undefined) {
                const filter = record(entry.characterFilter);
                onlyFields(filter, ['isExclude', 'names', 'tags']);
                fields(filter, [], [], ['isExclude']);
                for (const key of ['names', 'tags']) if (Object.hasOwn(filter, key) && (!Array.isArray(filter[key]) || filter[key].some((item: unknown) => typeof item !== 'string'))) throw invalid();
            }
            if (entry.extra !== undefined) record(entry.extra);
            if (wire) for (const key of ['uid', 'name', 'enabled', 'strategy', 'position', 'content', 'probability', 'recursion', 'effect']) if (!Object.hasOwn(entry, key)) throw invalid();
            if (entry.strategy !== undefined) {
                const strategy = record(entry.strategy);
                onlyFields(strategy, ['type', 'keys', 'keys_secondary', 'scan_depth']);
                enumField(strategy, 'type', ['constant', 'selective', 'vectorized']);
                if (Object.hasOwn(strategy, 'scan_depth') && strategy.scan_depth !== 'same_as_global' && typeof strategy.scan_depth !== 'number') throw invalid();
                if (Object.hasOwn(strategy, 'keys')) keywordArray(strategy.keys, wire);
                if (strategy.keys_secondary !== undefined) {
                    const secondary = record(strategy.keys_secondary);
                    onlyFields(secondary, ['logic', 'keys']);
                    enumField(secondary, 'logic', ['and_any', 'and_all', 'not_all', 'not_any']);
                    if (Object.hasOwn(secondary, 'keys')) keywordArray(secondary.keys, wire);
                    if (wire && (!Object.hasOwn(secondary, 'logic') || !Object.hasOwn(secondary, 'keys'))) throw invalid();
                }
                if (wire) for (const key of ['type', 'keys', 'keys_secondary', 'scan_depth']) if (!Object.hasOwn(strategy, key)) throw invalid();
            }
            if (entry.position !== undefined) {
                const position = record(entry.position);
                onlyFields(position, ['type', 'role', 'depth', 'order']);
                enumField(position, 'type', ['before_character_definition', 'after_character_definition', 'before_example_messages', 'after_example_messages', 'before_author_note', 'after_author_note', 'at_depth', 'outlet']);
                enumField(position, 'role', ['system', 'assistant', 'user']);
                fields(position, [], ['depth', 'order'], []);
                if (wire) for (const key of ['type', 'role', 'depth', 'order']) if (!Object.hasOwn(position, key)) throw invalid();
            }
            if (entry.recursion !== undefined) {
                const recursion = record(entry.recursion);
                onlyFields(recursion, ['prevent_incoming', 'prevent_outgoing', 'delay_until']);
                fields(recursion, [], [], ['prevent_incoming', 'prevent_outgoing']);
                nullableNumbers(recursion, ['delay_until']);
                if (wire) for (const key of ['prevent_incoming', 'prevent_outgoing', 'delay_until']) if (!Object.hasOwn(recursion, key)) throw invalid();
            }
            if (entry.effect !== undefined) {
                const effect = record(entry.effect);
                onlyFields(effect, ['sticky', 'cooldown', 'delay']);
                nullableNumbers(effect, ['sticky', 'cooldown', 'delay']);
                if (wire) for (const key of ['sticky', 'cooldown', 'delay']) if (!Object.hasOwn(effect, key)) throw invalid();
            }
        }
        return value;
    };
    const legacyProjectionFields = ['uid', 'display_index', 'comment', 'enabled', 'type', 'position', 'depth', 'order', 'probability', 'key', 'keys', 'logic', 'filter', 'filters', 'scan_depth', 'case_sensitive', 'match_whole_words', 'use_group_scoring', 'automation_id', 'exclude_recursion', 'prevent_recursion', 'delay_until_recursion', 'content', 'group', 'group_prioritized', 'group_weight', 'sticky', 'cooldown', 'delay'];
    const legacyEntriesOf = (input: unknown, wire = false, ignoreUid = false): Record<string, any>[] => {
        const entries = wire ? input : detach(input, { bytes: 1024 }, new Set(), [], false);
        if (!Array.isArray(entries) || entries.length > maxEntries) throw invalid();
        for (const item of entries) {
            const entry = record(item);
            // Undefined raw source fields are deliberately not defaulted on reads.
            for (const [key, value] of Object.entries(entry)) {
                if (value === undefined || ignoreUid && key === 'uid') continue;
                if (['uid', 'display_index', 'order', 'probability', 'group_weight'].includes(key) && typeof value !== 'number') throw invalid();
                if (key === 'uid' && !Number.isSafeInteger(value)) throw invalid();
                if (['comment', 'content', 'group'].includes(key) && typeof value !== 'string') throw invalid();
                if (['enabled', 'exclude_recursion', 'prevent_recursion', 'group_prioritized'].includes(key) && typeof value !== 'boolean') throw invalid();
                if (['key', 'keys', 'filter', 'filters'].includes(key) && (!Array.isArray(value) || value.some((item: unknown) => typeof item !== 'string'))) throw invalid();
                if (['depth', 'sticky', 'cooldown', 'delay'].includes(key) && value !== null && typeof value !== 'number') throw invalid();
                if (key === 'automation_id' && value !== null && typeof value !== 'string') throw invalid();
                if (key === 'scan_depth' && value !== 'same_as_global' && typeof value !== 'number') throw invalid();
                if (['case_sensitive', 'match_whole_words', 'use_group_scoring'].includes(key) && value !== 'same_as_global' && typeof value !== 'boolean') throw invalid();
                if (key === 'delay_until_recursion' && typeof value !== 'number' && typeof value !== 'boolean') throw invalid();
                if (key === 'type' && !['constant', 'selective', 'vectorized'].includes(value)) throw invalid();
                if (key === 'logic' && !['and_any', 'and_all', 'not_all', 'not_any'].includes(value)) throw invalid();
                if (key === 'position' && !['before_character_definition', 'after_character_definition', 'before_example_messages', 'after_example_messages', 'before_author_note', 'after_author_note', 'at_depth_as_system', 'at_depth_as_assistant', 'at_depth_as_user'].includes(value)) throw invalid();
            }
            if (wire) {
                // HTTP JSON omits undefined leaves from the native fixed source projection.
                for (const key of legacyProjectionFields) if (!Object.hasOwn(entry, key)) entry[key] = undefined;
                entry.key = entry.keys;
                entry.filter = entry.filters;
            }
        }
        return entries;
    };
    const inspect = async (name: string, legacy = false, revisionOnly = false) => {
        assertActive();
        try {
            const response = await host.request('worldbooks.inspect', { name, ...(revisionOnly ? { format: 'revision' } : legacy ? { format: 'legacy' } : {}) });
            assertActive();
            const value = record(copy(response, false, legacy));
            if (Object.keys(value).length !== (revisionOnly ? 2 : 3) || value.name !== name || value.revision !== null && (typeof value.revision !== 'string' || !value.revision || value.revision.length > 512)) throw invalid();
            const entries = revisionOnly ? [] : legacy ? legacyEntriesOf(value.entries, true) : entriesOf(value.entries, true);
            if (value.revision === null && entries.length) throw invalid();
            return { revision: value.revision as string | null, entries };
        } catch (error) { retire(error); throw error; }
    };
    const requireBook = (name: string, book: { revision: string | null }) => {
        if (book.revision === null) throw new Error(`未能找到世界书 '${name}'`);
    };
    const run = async <T>(work: () => Promise<T>): Promise<T> => {
        assertActive();
        if (writing) throw new Error('A Worldbook mutation is already pending. Do not queue or replay it.');
        writing = true;
        let reject!: (reason?: unknown) => void;
        const cancelled = new Promise<never>((_resolve, rejectCancellation) => { reject = rejectCancellation; });
        pendingCancel = reject;
        try {
            const result = await Promise.race([Promise.resolve().then(() => { assertActive(); return work(); }), cancelled]);
            assertActive();
            return result;
        } finally { writing = false; pendingCancel = undefined; }
    };
    type Method = 'create' | 'upsert' | 'replace' | 'delete' | 'replace-legacy' | 'import-raw';
    const mutate = async (method: Method, name: string, revision: string | null, entries?: unknown[] | string) => {
        assertActive();
        try {
            const response = await host.request('worldbooks.mutate', { method, name, expectedRevision: revision, ...(method === 'delete' ? {} : method === 'import-raw' ? { content: entries } : { entries }) });
            assertActive();
            const receipt = record(copy(response));
            const hasValue = method !== 'replace' && method !== 'replace-legacy' && method !== 'import-raw';
            if (Object.keys(receipt).length !== (hasValue ? 3 : 2) || receipt.fresh !== true || typeof receipt.requiresReview !== 'boolean'
                || hasValue && typeof receipt.value !== 'boolean' || !hasValue && Object.hasOwn(receipt, 'value')) throw invalid();
            const noPublication = (method === 'create' || method === 'delete') && receipt.value === false;
            if (receipt.requiresReview === noPublication) throw invalid();
            if (receipt.requiresReview) { dispose(); throw inactive(); }
            return receipt.value as boolean;
        } catch (error) { retire(error); throw error; }
    };
    const write = (method: Method, name: unknown, input?: unknown, options?: unknown) => run(async () => {
        const bookName = nameOf(name);
        optionsOf(options);
        // create-existing intentionally never reflects on unused caller entries.
        const entries = method === 'create' || method === 'delete' ? undefined : entriesOf(input);
        assertActive();
        const book = await inspect(bookName);
        assertActive();
        if (method === 'replace') requireBook(bookName, book);
        const prepared = method === 'delete' ? undefined : method === 'create' ? entriesOf(book.revision === null ? input : []) : entries;
        assertActive();
        return await mutate(method, bookName, book.revision, prepared);
    });
    const importRaw = (name: unknown, content: unknown) => run(async () => {
        let bookName: string;
        try {
            bookName = nameOf(name);
            if (typeof content !== 'string' || content.length > maxRawBytes || rawBytes(content) > maxRawBytes) throw invalid();
            const entries = record(record(JSON.parse(content)).entries);
            if (Object.keys(entries).length > maxEntries) throw invalid();
            for (const value of Object.values(entries)) {
                const entry = record(value);
                if (typeof entry.content !== 'string') throw invalid();
                for (const key of ['key', 'keysecondary']) if (entry[key] !== undefined && (!Array.isArray(entry[key]) || entry[key].some((item: unknown) => typeof item !== 'string'))) throw invalid();
            }
            if (rawBytes(JSON.stringify({ entries })) > maxRawBytes) throw invalid();
        } catch { assertActive(); return false; }
        assertActive();
        const book = await inspect(bookName, false, true);
        assertActive();
        // Only proven local failures return false. Dispatched writes, lost receipts and
        // retirement must reject instead of allowing an old source realm to continue.
        return await mutate('import-raw', bookName, book.revision, content as string);
    });
    const update = (kind: 'update' | 'append' | 'remove', name: unknown, callback: unknown, options?: unknown) => run(async () => {
        const bookName = nameOf(name);
        optionsOf(options);
        if (kind !== 'append' && typeof callback !== 'function') throw new TypeError('Worldbook updater or predicate must be a function.');
        const additions = kind === 'append' ? entriesOf(callback) : undefined;
        assertActive();
        const book = await inspect(bookName);
        assertActive();
        requireBook(bookName, book);
        let next: unknown;
        if (kind === 'update') {
            next = await (callback as (entries: unknown[]) => unknown)(book.entries);
            assertActive();
        } else if (kind === 'append') next = [...book.entries, ...additions!];
        else {
            // Lodash remove visits the original index/array before performing any splices.
            const indexes: number[] = [];
            const length = book.entries.length;
            for (let index = 0; index < length; index++) {
                if ((callback as (entry: unknown, index: number, entries: unknown[]) => unknown)(book.entries[index], index, book.entries)) indexes.push(index);
                assertActive();
            }
            for (let index = indexes.length - 1; index >= 0; index--) book.entries.splice(indexes[index], 1);
            next = book.entries;
        }
        const entries = entriesOf(next);
        assertActive();
        // Every replacement publishes and retires, so no old-realm readback or callback may follow.
        await mutate('replace', bookName, book.revision, entries);
    });
    const readLegacy = async (name: unknown, options?: unknown) => {
        assertActive();
        const bookName = nameOf(name);
        const filter = options === undefined ? undefined : record(copy(options, false, true)).filter;
        if (filter !== undefined && filter !== 'none') record(filter);
        assertActive();
        const book = await inspect(bookName, true);
        assertActive();
        requireBook(bookName, book);
        if (filter === undefined || filter === 'none') return book.entries;
        return book.entries.filter(entry => Object.entries(filter).every(([key, expected]) => {
            const value = entry[key];
            if (Array.isArray(value)) {
                if (!Array.isArray(expected)) throw invalid();
                return expected.every(item => value.includes(item));
            }
            return typeof value === 'string' ? value.includes(expected as string) : value === expected;
        }));
    };
    // Source _.merge merges arrays by index, retaining the destination tail and shared aliases.
    // Both operands are already detached plain JSON; no guest or host merge callback is needed.
    const mergeLegacy = (target: Record<string, any>, source: Record<string, any>) => {
        for (const [key, value] of Object.entries(source)) {
            if (key === '__proto__' || value === undefined) continue;
            if (value !== null && typeof value === 'object') {
                const old = Object.hasOwn(target, key) ? target[key] : undefined;
                const next = Array.isArray(value) ? Array.isArray(old) ? old : []
                    : old !== null && typeof old === 'object' && !Array.isArray(old) ? old : Object.create(null);
                mergeLegacy(next, value);
                target[key] = next;
            } else target[key] = value;
        }
    };
    const legacyWrite = (kind: 'replace' | 'update' | 'set' | 'create' | 'delete', name: unknown, input: unknown) => run(async () => {
        const bookName = nameOf(name);
        if (kind === 'update' && typeof input !== 'function') throw new TypeError('Lorebook entry updater must be a function.');
        let values: Record<string, any>[] | undefined;
        let ids: number[] | undefined;
        const originals: Record<string, any>[] = [];
        if (kind === 'delete') {
            const detached = copy(input);
            if (!Array.isArray(detached) || detached.length > maxEntries || detached.some(id => !Number.isSafeInteger(id))) throw invalid();
            ids = detached;
        } else if (kind !== 'update') {
            values = legacyEntriesOf(input, false, kind === 'create');
            if (kind === 'set' && values.some(entry => entry.uid === undefined)) throw invalid();
            if (kind === 'create') {
                // Retain only validated object identities for the source's observable uid assignment.
                const aliases = new Map<object, Record<string, any>>();
                for (let index = 0; index < values.length; index++) {
                    assertActive();
                    const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
                    assertActive();
                    if (!descriptor || !('value' in descriptor)) throw invalid();
                    const original = record(descriptor.value);
                    originals.push(original);
                    const previous = aliases.get(original);
                    if (previous) values[index] = previous;
                    else aliases.set(original, values[index]);
                }
            }
        }
        assertActive();
        const book = await inspect(bookName, true);
        assertActive();
        requireBook(bookName, book);
        let next: unknown = values;
        if (kind === 'update') {
            const result = (input as (entries: unknown[]) => unknown)(book.entries);
            assertActive();
            next = await result;
            assertActive();
        } else if (kind === 'set') {
            for (const value of values!) {
                const target = book.entries.find(entry => entry.uid === value.uid);
                if (target) mergeLegacy(target, value);
            }
            next = book.entries;
        } else if (kind === 'create') {
            const used = new Set(book.entries.map(entry => entry.uid));
            let uid = 0;
            for (let index = 0; index < values!.length; index++) {
                while (uid < 1_000_000 && used.has(uid)) uid++;
                if (uid === 1_000_000) throw new Error('无法找到可用的世界书条目 uid');
                used.add(uid);
                assertActive();
                const assigned = Reflect.set(originals[index], 'uid', uid);
                assertActive();
                if (!assigned) throw new TypeError('Lorebook entry uid must be writable.');
                values![index].uid = uid;
            }
            next = [...book.entries, ...values!];
        } else if (kind === 'delete') next = book.entries.filter(entry => ids!.includes(entry.uid) === false);
        const entries = legacyEntriesOf(next);
        assertActive();
        // Never read back or return legacy composite values from a realm that just published.
        await mutate('replace-legacy', bookName, book.revision, entries);
    });
    type BindingScope = 'global' | 'character' | 'chat';
    const bindingNames = (value: unknown): string[] => {
        if (!Array.isArray(value) || value.length > 512) throw invalid();
        const seen = new Set<string>();
        for (const name of value) {
            nameOf(name);
            if (seen.has(name)) throw invalid();
            seen.add(name);
        }
        return value;
    };
    const characterBindings = (value: unknown, partial: boolean) => {
        const bindings = record(value);
        onlyFields(bindings, ['primary', 'additional']);
        if (!partial && (!Object.hasOwn(bindings, 'primary') || !Object.hasOwn(bindings, 'additional'))) throw invalid();
        for (const key of ['primary', 'additional']) {
            if (!Object.hasOwn(bindings, key)) continue;
            if (partial && bindings[key] === undefined) { delete bindings[key]; continue; }
            if (key === 'additional') bindingNames(bindings.additional);
            else if (bindings.primary !== null) nameOf(bindings.primary);
        }
        return bindings;
    };
    const inspectBindings = async (scope: BindingScope) => {
        assertActive();
        try {
            const response = await host.request('worldbooks.bindings.inspect', { scope });
            assertActive();
            const snapshot = record(copy(response, false, true));
            onlyFields(snapshot, ['scope', 'revision', 'value']);
            if (Object.keys(snapshot).length !== 3 || snapshot.scope !== scope || typeof snapshot.revision !== 'string' || !snapshot.revision || snapshot.revision.length > 512) throw invalid();
            if (scope === 'global') bindingNames(snapshot.value);
            else if (scope === 'character') characterBindings(snapshot.value, false);
            else if (snapshot.value !== null) nameOf(snapshot.value);
            return snapshot;
        } catch (error) { retire(error); throw error; }
    };
    const mutateBindings = async (scope: BindingScope, method: 'bind' | 'getOrCreate', snapshot: Record<string, any>, input: unknown) => {
        assertActive();
        try {
            const response = await host.request('worldbooks.bindings.mutate', {
                scope, method, expectedRevision: snapshot.revision,
                ...(method === 'bind' ? { value: input } : input === undefined ? {} : { name: input }),
            });
            assertActive();
            const receipt = record(copy(response, false, true));
            const hasValue = method === 'getOrCreate';
            onlyFields(receipt, hasValue ? ['fresh', 'requiresReview', 'value'] : ['fresh', 'requiresReview']);
            if (Object.keys(receipt).length !== (hasValue ? 3 : 2) || receipt.fresh !== true || typeof receipt.requiresReview !== 'boolean') throw invalid();
            if (hasValue) {
                nameOf(receipt.value);
                if (!receipt.requiresReview && receipt.value !== snapshot.value) throw invalid();
            }
            if (receipt.requiresReview) { dispose(); throw inactive(); }
            return hasValue ? receipt.value as string : undefined;
        } catch (error) { retire(error); throw error; }
    };
    const bind = (scope: BindingScope, target: unknown, input: unknown, create = false) => run(async () => {
        if (scope !== 'global' && target !== 'current') throw new TypeError('Worldbook bindings support only the current character or chat.');
        // Detach before inspection; no caller-owned data is reflected on after the await.
        let value: unknown;
        if (create) value = input === undefined || input === '' ? undefined : nameOf(input);
        else if (scope === 'global') value = bindingNames(detach(input, { bytes: 1024 }, new Set(), [], false));
        else if (scope === 'character') value = characterBindings(detach(input, { bytes: 1024 }, new Set(), [], false, true), true);
        else value = input === null ? null : nameOf(input);
        assertActive();
        const snapshot = await inspectBindings(scope);
        assertActive();
        return await mutateBindings(scope, create ? 'getOrCreate' : 'bind', snapshot, value);
    });
    const settingsNumbers = ['scan_depth', 'context_percentage', 'budget_cap', 'min_activations', 'max_depth', 'max_recursion_steps'];
    const settingsBooleans = ['include_names', 'recursive', 'case_sensitive', 'match_whole_words', 'use_group_scoring', 'overflow_alert'];
    const settingsFields = ['selected_global_lorebooks', ...settingsNumbers, 'insertion_strategy', ...settingsBooleans];
    let settingsSnapshot: Record<string, any> | undefined;
    const settingsOf = (input: unknown, partial: boolean) => {
        const value = record(input);
        fields(value, [], settingsNumbers, settingsBooleans);
        enumField(value, 'insertion_strategy', ['evenly', 'character_first', 'global_first']);
        if (Object.hasOwn(value, 'selected_global_lorebooks')) bindingNames(value.selected_global_lorebooks);
        if (!partial) {
            onlyFields(value, settingsFields);
            for (const key of settingsFields) if (!Object.hasOwn(value, key)) throw invalid();
        }
        return value;
    };
    const inspectSettings = async () => {
        assertActive();
        try {
            const pending = host.request('worldbooks.settings.inspect', {});
            assertActive();
            const response = await pending;
            assertActive();
            const snapshot = record(copy(response, false, true));
            onlyFields(snapshot, ['revision', 'value']);
            if (Object.keys(snapshot).length !== 2 || typeof snapshot.revision !== 'string' || !snapshot.revision || snapshot.revision.length > 512) throw invalid();
            settingsOf(snapshot.value, false);
            return snapshot;
        } catch (error) { retire(error); throw error; }
    };
    const initialize = () => run(async () => {
        if (settingsSnapshot) return;
        const snapshot = await inspectSettings();
        assertActive();
        settingsSnapshot = snapshot.value;
    });
    const requireSettings = () => {
        assertActive();
        if (!settingsSnapshot) throw new Error('Browser Lorebook settings have not been initialized.');
        return settingsSnapshot;
    };
    const readSettings = () => {
        const value = copy(requireSettings());
        assertActive();
        return value;
    };
    const writeSettings = (input: unknown) => run(async () => {
        requireSettings();
        // Undefined object leaves are dropped just as in the other source patch boundaries.
        // Unknown bounded fields survive transport for the native source-compatible ignore rule.
        const patch = settingsOf(detach(input, { bytes: 1024 }, new Set(), [], false), true);
        assertActive();
        const snapshot = await inspectSettings();
        assertActive();
        try {
            const pending = host.request('worldbooks.settings.mutate', { expectedRevision: snapshot.revision, patch });
            assertActive();
            const response = await pending;
            assertActive();
            const receipt = record(copy(response, false, true));
            onlyFields(receipt, ['fresh', 'requiresReview']);
            if (Object.keys(receipt).length !== 2 || receipt.fresh !== true || typeof receipt.requiresReview !== 'boolean') throw invalid();
            if (receipt.requiresReview) { dispose(); throw inactive(); }
            settingsSnapshot = snapshot.value;
        } catch (error) { retire(error); throw error; }
    });
    const readChatBinding = () => {
        assertActive();
        const name = host.readChatBinding();
        assertActive();
        return name;
    };
    const api = {
        getWorldbook: async (name: unknown) => {
            assertActive();
            const bookName = nameOf(name);
            const book = await inspect(bookName);
            assertActive();
            requireBook(bookName, book);
            return book.entries;
        },
        createWorldbook: (name: unknown, entries: unknown = []) => write('create', name, entries),
        createOrReplaceWorldbook: (name: unknown, entries: unknown = [], options?: unknown) => write('upsert', name, entries, options),
        replaceWorldbook: (name: unknown, entries: unknown, options?: unknown) => write('replace', name, entries, options),
        deleteWorldbook: (name: unknown) => write('delete', name),
        createLorebook: (name: unknown) => write('create', name, []),
        deleteLorebook: (name: unknown) => write('delete', name),
        updateWorldbookWith: (name: unknown, updater: unknown, options?: unknown) => update('update', name, updater, options),
        createWorldbookEntries: (name: unknown, entries: unknown, options?: unknown) => update('append', name, entries, options),
        deleteWorldbookEntries: (name: unknown, predicate: unknown, options?: unknown) => update('remove', name, predicate, options),
        getLorebookEntries: readLegacy,
        getLorebookSettings: readSettings,
        setLorebookSettings: writeSettings,
        importRawWorldbook: importRaw,
        replaceLorebookEntries: (name: unknown, entries: unknown) => legacyWrite('replace', name, entries),
        updateLorebookEntriesWith: (name: unknown, updater: unknown) => legacyWrite('update', name, updater),
        setLorebookEntries: (name: unknown, entries: unknown) => legacyWrite('set', name, entries),
        createLorebookEntries: (name: unknown, entries: unknown) => legacyWrite('create', name, entries),
        deleteLorebookEntries: (name: unknown, uids: unknown) => legacyWrite('delete', name, uids),
        createLorebookEntry: (name: unknown, entry: unknown) => legacyWrite('create', name, [entry]),
        deleteLorebookEntry: (name: unknown, uid: unknown) => legacyWrite('delete', name, [uid]),
        getChatWorldbookName: (target: unknown) => {
            assertActive();
            if (target !== 'current') throw new TypeError('Worldbook bindings support only the current character or chat.');
            return readChatBinding();
        },
        rebindGlobalWorldbooks: (names: unknown) => bind('global', undefined, names),
        rebindCharWorldbooks: (target: unknown, bindings: unknown) => bind('character', target, bindings),
        rebindChatWorldbook: (target: unknown, name: unknown) => bind('chat', target, name),
        getOrCreateChatWorldbook: (target: unknown, name?: unknown) => bind('chat', target, name, true),
        getChatLorebook: readChatBinding,
        setCurrentCharLorebooks: (bindings: unknown) => bind('character', 'current', bindings),
        setChatLorebook: (name: unknown) => bind('chat', 'current', name),
        getOrCreateChatLorebook: (name?: unknown) => bind('chat', 'current', name || undefined, true),
    };
    const install = (value: unknown) => {
        if (!value || (typeof value !== 'object' && typeof value !== 'function') || Array.isArray(value)) return value;
        for (const [name, method] of Object.entries(api)) {
            const descriptor = Object.getOwnPropertyDescriptor(value, name);
            if (descriptor && !descriptor.configurable) {
                if (!('value' in descriptor) || !descriptor.writable) throw new TypeError(`TavernHelper.${name} cannot be replaced by the managed browser facade.`);
                Object.defineProperty(value, name, { value: method });
            } else Object.defineProperty(value, name, { configurable: true, enumerable: descriptor?.enumerable ?? true, writable: true, value: method });
        }
        return value;
    };
    const previous = Object.getOwnPropertyDescriptor(w, 'TavernHelper');
    let helper = install(w.TavernHelper);
    Object.defineProperty(w, 'TavernHelper', {
        configurable: true,
        enumerable: previous?.enumerable ?? true,
        get: () => helper,
        set: value => {
            previous?.set?.call(w, value);
            helper = install(previous?.get ? previous.get.call(w) : value);
        },
    });
    w.addEventListener('pagehide', dispose, { once: true });
    w.addEventListener('freeze', dispose, { once: true });
    return { initialize, dispose };
}
