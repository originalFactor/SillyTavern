type BrowserPersonaHost = {
    enabled: boolean;
    request(operation: string, args: object): Promise<unknown>;
};

/** Serialized into the source realm; only the host may publish Persona changes. */
export function installBrowserPersonas(w: Pick<Window, 'addEventListener'> & {
    TavernHelper?: unknown;
    Blob?: typeof Blob;
    btoa?: typeof btoa;
}, host: BrowserPersonaHost) {
    let disposed = false;
    let writing = false;
    const pending = new Set<() => void>();
    const inactive = () => new Error('Browser persona access is disabled or this realm requires new approval. Do not replay persona operations.');
    const assertActive = () => { if (!host.enabled || disposed) throw inactive(); };
    const dispose = () => {
        disposed = true;
        for (const cancel of pending) cancel();
        pending.clear();
    };
    const awaitActive = async <T>(value: T | PromiseLike<T>): Promise<T> => {
        let cancel!: () => void;
        const cancelled = new Promise<never>((_resolve, reject) => { cancel = () => reject(inactive()); });
        pending.add(cancel);
        if (!host.enabled || disposed) cancel();
        try {
            const result = await Promise.race([value, cancelled]);
            assertActive();
            return result;
        } finally { pending.delete(cancel); }
    };
    const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
    const objectConstructor = Function.prototype.toString.call(Object);
    const plain = (value: unknown): value is Record<string, unknown> => {
        if (!object(value)) return false;
        const prototype = Object.getPrototypeOf(value);
        if (prototype === null || prototype === Object.prototype) return true;
        const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor');
        return Object.getPrototypeOf(prototype) === null && typeof constructor?.value === 'function'
            && Function.prototype.toString.call(constructor.value) === objectConstructor;
    };
    const only = (value: Record<string, unknown>, keys: string[]) => Reflect.ownKeys(value).every(key => typeof key === 'string' && keys.includes(key));
    const json = (value: unknown, seen = new Set<object>(), depth = 0): unknown => {
        if (depth > 96) throw new TypeError('Persona data exceeds its structural limit.');
        if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
        if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return value;
        if (!Array.isArray(value) && !plain(value)) throw new TypeError('Persona data must be lossless plain JSON.');
        if (seen.has(value)) throw new TypeError('Persona data cannot contain cycles.');
        if (Object.getOwnPropertySymbols(value).length) throw new TypeError('Persona data cannot contain symbol keys.');
        const array = Array.isArray(value);
        const keys = Object.keys(value);
        if (Object.getOwnPropertyNames(value).length !== keys.length + (array ? 1 : 0)
            || (array && (keys.length !== value.length || keys.some((key, index) => key !== String(index))))) throw new TypeError('Persona data cannot contain hidden properties, sparse arrays or extra array properties.');
        const result: Record<string, unknown> | unknown[] = array ? [] : {};
        seen.add(value);
        try {
            for (const key of keys) {
                const descriptor = Object.getOwnPropertyDescriptor(value, key);
                if (!descriptor || !('value' in descriptor)) throw new TypeError('Persona data cannot contain accessors.');
                const item = json(descriptor.value, seen, depth + 1);
                if (Array.isArray(result)) result.push(item);
                else Object.defineProperty(result, key, { value: item, enumerable: true, configurable: true, writable: true });
            }
            return result;
        } finally { seen.delete(value); }
    };
    const fields = ['avatar_id', 'avatar', 'name', 'title', 'description', 'position', 'depth', 'role', 'lorebook', 'connections', 'is_default'];
    const localAvatar = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512
        && value !== '.' && value !== '..' && !/[\x00-\x1f\x7f/\\:?#]/.test(value);
    // The browser shell subclasses Blob to rewrite HTML navigation. Its size getter
    // and byte reader are inherited; capture those realm intrinsics, not avatar properties.
    const blobPrototype = (w.Blob ?? globalThis.Blob)?.prototype;
    const blobDescriptor = (key: 'size' | 'arrayBuffer'): PropertyDescriptor | undefined => {
        for (let prototype = blobPrototype; prototype; prototype = Object.getPrototypeOf(prototype)) {
            const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
            if (descriptor) return descriptor;
        }
        return undefined;
    };
    const blobSize = blobDescriptor('size')?.get;
    const blobArrayBuffer: typeof Blob.prototype.arrayBuffer | undefined = blobDescriptor('arrayBuffer')?.value;
    const encodePersona = async (value: unknown, writing: boolean): Promise<Record<string, unknown>> => {
        if (!plain(value) || !only(value, fields)) throw new TypeError('A plain source Persona with only supported fields is required.');
        if (!writing && fields.some(key => !Object.hasOwn(value, key))) throw new TypeError('Persona inspection must supply the complete source projection.');
        const result: Record<string, unknown> = {};
        for (const key of Object.getOwnPropertyNames(value)) {
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (!descriptor?.enumerable || !('value' in descriptor)) throw new TypeError('Persona fields must be enumerable data properties.');
            const item: unknown = descriptor.value;
            // Source descriptor patches use nullish fallback, not a request to clear.
            if (writing && item == null && key !== 'avatar' && key !== 'avatar_id' && key !== 'is_default') continue;
            if (key === 'avatar') {
                if (typeof item === 'string') {
                    if (!localAvatar(item)) throw new TypeError('Persona avatar must be an owned local filename, not a URL.');
                    result[key] = item;
                } else {
                    let size: unknown;
                    try { size = blobSize?.call(item); } catch { throw new TypeError('Persona avatar must be a local filename or Blob/File.'); }
                    if (!writing || typeof size !== 'number') throw new TypeError('Persona avatar must be a local filename or Blob/File.');
                    if (size > 4 * 1024 * 1024) throw new TypeError('Persona avatar exceeds 4 MiB.');
                    assertActive();
                    const buffer = await awaitActive(blobArrayBuffer!.call(item));
                    assertActive();
                    const bytes = new Uint8Array(buffer);
                    if (bytes.byteLength !== size || bytes.byteLength > 4 * 1024 * 1024) throw new TypeError('Invalid Persona avatar byte length.');
                    let binary = '';
                    for (let offset = 0; offset < bytes.length; offset += 8192) {
                        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
                    }
                    const data = (w.btoa ?? globalThis.btoa).call(w, binary);
                    assertActive();
                    result[key] = { $browserBlob: { encoding: 'base64', data } };
                }
            } else {
                const copied = json(item);
                if ((writing ? ['avatar_id', 'name', 'title', 'description', 'lorebook'] : ['avatar_id', 'name']).includes(key) && typeof copied !== 'string') throw new TypeError(`Persona ${key} must be a string.`);
                if (writing && ['position', 'depth', 'role'].includes(key) && typeof copied !== 'number') throw new TypeError(`Persona ${key} must be finite numeric data.`);
                if (key === 'avatar_id' && !localAvatar(copied)) throw new TypeError('Persona avatar_id must be a local filename.');
                if (key === 'is_default' && typeof copied !== 'boolean') throw new TypeError('Persona is_default must be boolean.');
                if (writing && key === 'connections' && (!Array.isArray(copied) || !copied.every(connection => plain(connection)
                    && (connection.type === 'character' || connection.type === 'group') && typeof connection.id === 'string'))) throw new TypeError('Invalid Persona connections.');
                result[key] = copied;
            }
        }
        assertActive();
        return result;
    };
    const targetName = (name: unknown, allowEmpty = false): string => {
        if (typeof name !== 'string' || !allowEmpty && !name || name.length > 512 || name.includes('\0')) throw new TypeError('A bounded Persona name or ID is required; creation names cannot be empty.');
        return name;
    };
    const renderOption = (options: unknown): 'debounced' | 'immediate' | 'none' => {
        const copied = json(options);
        if (!plain(copied) || !only(copied, ['render'])) throw new TypeError('Invalid source Persona render options.');
        const render = Object.hasOwn(copied, 'render') ? copied.render : 'debounced';
        if (render !== 'debounced' && render !== 'immediate' && render !== 'none') throw new TypeError('Invalid source Persona render options.');
        return render;
    };
    const completed = (value: unknown): Record<string, unknown> => {
        // The trusted browser host validates the outer status/error envelope before delivering result.
        if (!plain(value) || value.fresh !== true) throw new Error('Persona operation has no fresh verified receipt. Inspect state; do not replay it.');
        return value;
    };
    const releaseInspection = async (readId: string) => {
        if (disposed || !host.enabled) return;
        try {
            const result = completed(await awaitActive(host.request('personas.release', { readId })));
            if (!only(result, ['released', 'fresh']) || typeof result.released !== 'boolean') throw new Error('Persona inspection release has no verified result. Inspect state; do not replay it.');
        } catch (error) { dispose(); throw error; }
    };
    const inspect = async (name: string, intent?: 'create') => {
        assertActive();
        const value = completed(await awaitActive(host.request('personas.inspect', { name, ...(intent ? { intent } : {}) })));
        if (!only(value, ['readId', 'name', 'revision', 'persona', 'fresh']) || value.name !== name
            || typeof value.readId !== 'string' || !value.readId || typeof value.revision !== 'string' || !value.revision
            || (value.persona !== null && !plain(value.persona))) throw new Error('Persona inspection has no verified binding. Do not replay it.');
        try {
            let persona: Record<string, unknown> | null = null;
            if (value.persona !== null && intent === 'create') {
                const guard = json(value.persona);
                if (!plain(guard) || !only(guard, ['avatar_id', 'name']) || !localAvatar(guard.avatar_id)
                    || typeof guard.name !== 'string' || guard.name.toLowerCase() !== name.toLowerCase()) throw new TypeError('Persona creation inspection has no verified display-name guard.');
                persona = guard;
            } else if (value.persona !== null) persona = await awaitActive(encodePersona(value.persona, false));
            assertActive();
            return { readId: value.readId, name, revision: value.revision, persona, dispatched: false };
        } catch (error) {
            await releaseInspection(value.readId);
            throw error;
        }
    };
    const commit = async (snapshot: Awaited<ReturnType<typeof inspect>>, persona: unknown, mode: 'create' | 'replace' | 'upsert', render: 'debounced' | 'immediate' | 'none') => {
        const encoded = await awaitActive(encodePersona(persona, true));
        assertActive();
        try {
            snapshot.dispatched = true;
            const result = completed(await awaitActive(host.request('personas.commit', {
                readId: snapshot.readId, name: snapshot.name, expectedRevision: snapshot.revision, persona: encoded, mode, render,
            })));
            const noChange = result.value === false && (mode === 'create' || (mode === 'upsert' && snapshot.persona === null));
            const validValue = mode === 'replace' ? result.value === null
                : mode === 'create' || snapshot.persona === null ? typeof result.value === 'boolean' : result.value === false;
            if (!only(result, ['value', 'requiresReview', 'fresh', 'render', 'review']) || !validValue || result.requiresReview !== !noChange
                || result.review !== undefined && (!result.requiresReview || render === 'none' || !plain(result.review) || !only(result.review, ['revision', 'avatarId'])
                    || typeof result.review.revision !== 'string' || !/^[a-f0-9]{64}$/.test(result.review.revision) || !localAvatar(result.review.avatarId))
                || !plain(result.render) || !only(result.render, ['requested', 'performed', 'reason'])
                || result.render.requested !== render || result.render.performed !== false || result.render.reason !== 'approval-required') throw new Error('Persona save has no verified result. Inspect state; do not replay it.');
            if (result.requiresReview) dispose();
            return result.value;
        } catch (error) {
            // A dispatched write may already be durable, even when its reply was lost.
            dispose();
            throw error;
        }
    };
    const withInspection = async <T>(name: string, intent: 'create' | undefined, action: (snapshot: Awaited<ReturnType<typeof inspect>>) => Promise<T>): Promise<T> => {
        const snapshot = await inspect(name, intent);
        try { return await action(snapshot); }
        finally {
            // Local no-ops and failed callbacks must not retain a writable read.
            // Never send cleanup after a commit may have been dispatched or the owner stopped.
            if (!snapshot.dispatched) await releaseInspection(snapshot.readId);
        }
    };
    const singleFlight = async <T>(action: () => Promise<T>): Promise<T> => {
        assertActive();
        if (writing) throw new Error('A Persona write is already pending. Do not queue or replay it.');
        writing = true;
        try { return await action(); } finally { writing = false; }
    };
    const save = (mode: 'create' | 'replace' | 'upsert', target: unknown, persona: unknown, options: unknown) => singleFlight(async () => {
        const name = targetName(target, mode !== 'create');
        const render = renderOption(options);
        return withInspection(name, mode === 'create' ? 'create' : undefined, async snapshot => {
            assertActive();
            if (mode === 'create' && (snapshot.persona !== null || name === 'current')) return false;
            if (mode === 'upsert' && name === 'current' && snapshot.persona === null) return false;
            if (mode === 'replace' && snapshot.persona === null) throw new Error(`Persona '${name}' does not exist or is ambiguous.`);
            const result = await commit(snapshot, persona, mode, render);
            return mode === 'replace' ? undefined : result;
        });
    });
    const api = {
        createPersona: (name: unknown, persona: unknown = {}, options: unknown = {}) => save('create', name, persona, options),
        createOrReplacePersona: (name: unknown, persona: unknown = {}, options: unknown = {}) => save('upsert', name, persona, options),
        replacePersona: (name: unknown, persona: unknown, options: unknown = {}) => save('replace', name, persona, options),
        deletePersona: (target: unknown) => singleFlight(async () => {
            const name = targetName(target, true);
            try {
                const result = completed(await awaitActive(host.request('personas.delete', { name })));
                if (!only(result, ['value', 'requiresReview', 'fresh', 'render', 'review']) || typeof result.value !== 'boolean' || result.requiresReview !== result.value
                    || result.review !== undefined && (!result.requiresReview || !plain(result.review) || !only(result.review, ['revision'])
                        || typeof result.review.revision !== 'string' || !/^[a-f0-9]{64}$/.test(result.review.revision))
                    || !plain(result.render) || !only(result.render, ['requested', 'performed', 'reason'])
                    || result.render.requested !== 'immediate' || result.render.performed !== false || result.render.reason !== 'approval-required') throw new Error('Persona deletion has no verified result. Inspect state; do not replay it.');
                if (result.requiresReview) dispose();
                return result.value;
            } catch (error) {
                dispose();
                throw error;
            }
        }),
        updatePersonaWith: (target: unknown, updater: unknown, options: unknown = {}) => singleFlight(async () => {
            if (typeof updater !== 'function') throw new TypeError('Persona updater must be a function.');
            const name = targetName(target, true);
            const render = renderOption(options);
            return withInspection(name, undefined, async snapshot => {
                assertActive();
                if (snapshot.persona === null) throw new Error(`Persona '${name}' does not exist or is ambiguous.`);
                const persona: unknown = await awaitActive(updater(snapshot.persona));
                assertActive();
                await commit(snapshot, persona, 'replace', render);
                return persona;
            });
        }),
    };
    const install = (value: unknown) => {
        if (!object(value)) return value;
        Object.assign(value, api);
        return value;
    };
    // Chain all earlier managed generation, character, Slash and preset accessors.
    const previous = Object.getOwnPropertyDescriptor(w, 'TavernHelper');
    let helper = install(w.TavernHelper);
    Object.defineProperty(w, 'TavernHelper', { configurable: true, enumerable: true, get: () => helper, set: value => {
        previous?.set?.call(w, value);
        helper = install(previous?.get ? previous.get.call(w) : value);
    } });
    w.addEventListener('pagehide', dispose, { once: true });
    w.addEventListener('freeze', dispose, { once: true });
    return { dispose };
}
