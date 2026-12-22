type BrowserCharacterHost = {
    enabled: boolean;
    request(operation: string, args: object): Promise<unknown>;
};

/** Self-contained for serialization into the approved source realm; no browser HTTP authority is added. */
export function installBrowserCharacter(w: Pick<Window, 'addEventListener'> & { TavernHelper?: unknown }, host: BrowserCharacterHost) {
    let disposed = false;
    let mutationPending = false;
    const pending = new Set<() => void>();
    const inactive = () => new Error('Browser character data access is disabled or this realm requires new approval. Do not replay character operations.');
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
        // Observe even a promise whose producer synchronously disposed the realm.
        if (!host.enabled || disposed) cancel();
        try {
            const result = await Promise.race([value, cancelled]);
            assertActive();
            return result;
        } finally {
            pending.delete(cancel);
        }
    };
    const mutate = async <T>(operation: () => Promise<T>): Promise<T> => {
        assertActive();
        if (mutationPending) throw new Error('A character mutation is already in flight. Do not queue or replay character operations.');
        mutationPending = true;
        try { return await operation(); } finally { mutationPending = false; }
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
    const fields = (value: unknown, keys: string[]): value is Record<string, unknown> => plain(value) && Reflect.ownKeys(value).every(key => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return typeof key === 'string' && keys.includes(key) && descriptor?.enumerable === true && 'value' in descriptor;
    });
    const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
    const characterName = (name: unknown): string => {
        if (typeof name !== 'string' || !name || name.length > 512 || name.includes('\0')) throw new TypeError('A character name or avatar ID is required.');
        return name;
    };
    const renderOption = (options: unknown): 'debounced' | 'immediate' | 'none' => {
        if (!fields(options, ['render'])) throw new TypeError('Invalid source character replace options.');
        const render = options.render === undefined ? 'debounced' : options.render;
        if (render !== 'debounced' && render !== 'immediate' && render !== 'none') throw new TypeError('Unsupported source character render option.');
        return render;
    };
    // Native brand checks accept foreign-realm Blob/File instances, never a spoofed toStringTag or method.
    const blobSize = typeof Blob === 'function' ? Object.getOwnPropertyDescriptor(Blob.prototype, 'size')?.get : undefined;
    const blobArrayBuffer = typeof Blob === 'function' ? Blob.prototype.arrayBuffer : undefined;
    const sizeOfBlob = (value: unknown): number | undefined => {
        if (!blobSize || value === null || typeof value !== 'object') return undefined;
        try { return blobSize.call(value) as number; } catch { return undefined; }
    };
    const serialize = (value: unknown, copy = true, seen = new Set<object>(), depth = 0, avatar?: (value: object, size: number) => void): unknown => {
        if (depth > 96) throw new TypeError('Character data exceeds its structural limit.');
        if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
        if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return value;
        if (!Array.isArray(value) && !plain(value)) throw new TypeError('Character data must be lossless JSON; Blob values are accepted only at character.avatar.');
        if (seen.has(value)) throw new TypeError('Character JSON data cannot contain cycles.');
        seen.add(value);
        try {
            const array = Array.isArray(value);
            const keys = Reflect.ownKeys(value);
            const length = array ? value.length : 0;
            if (array && keys.length !== length + 1) throw new TypeError('Character JSON arrays cannot contain holes or additional properties.');
            const result: Record<string, unknown> | unknown[] = copy ? (array ? [] : {}) : value;
            let index = 0;
            for (const key of keys) {
                if (array && key === 'length') continue;
                const descriptor = Object.getOwnPropertyDescriptor(value, key);
                if (typeof key !== 'string' || !descriptor?.enumerable || !('value' in descriptor)) throw new TypeError('Character JSON data cannot contain accessors, hidden or symbol keys.');
                if (key === '$browserBlob') throw new TypeError('Browser Blob envelopes cannot be supplied as character data.');
                if (array && key !== String(index++)) throw new TypeError('Character JSON arrays cannot contain holes or additional properties.');
                const size = depth === 0 && key === 'avatar' && avatar ? sizeOfBlob(descriptor.value) : undefined;
                let item: unknown;
                if (size !== undefined) {
                    avatar!(descriptor.value as object, size);
                    item = null;
                } else {
                    item = serialize(descriptor.value, copy, seen, depth + 1);
                }
                if (copy) Object.defineProperty(result, key, { value: item, enumerable: true, configurable: true, writable: true });
            }
            return result;
        } finally {
            seen.delete(value);
        }
    };
    const encodeBlob = async (blob: object, size: number) => {
        const buffer = await awaitActive(blobArrayBuffer!.call(blob));
        const bytes = new Uint8Array(buffer);
        if (bytes.byteLength !== size) throw new TypeError('Character Blob bytes changed during encoding.');
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        const chunks: string[] = [];
        let chunk = '';
        for (let index = 0; index < bytes.length; index += 3) {
            const a = bytes[index]!, b = bytes[index + 1], c = bytes[index + 2];
            chunk += alphabet[a >> 2]! + alphabet[((a & 3) << 4) | ((b ?? 0) >> 4)]!
                + (b === undefined ? '=' : alphabet[((b & 15) << 2) | ((c ?? 0) >> 6)]!)
                + (c === undefined ? '=' : alphabet[c & 63]!);
            if (chunk.length >= 16384) { chunks.push(chunk); chunk = ''; }
        }
        if (chunk) chunks.push(chunk);
        assertActive();
        return chunks.join('');
    };
    const encodeCharacter = async (character: unknown) => {
        if (!plain(character)) throw new TypeError('A source character object is required.');
        let blob: object | undefined;
        let size = 0;
        const data = serialize(character, true, new Set(), 0, (value, bytes) => {
            if (bytes > 4 * 1024 * 1024) throw new TypeError('Character Blob avatars are limited to 4 MiB.');
            blob = value;
            size = bytes;
        }) as Record<string, unknown>;
        if (blob) data.avatar = { $browserBlob: { encoding: 'base64', data: await encodeBlob(blob, size) } };
        assertActive();
        return data;
    };
    const validRender = (value: unknown, requested: string) => fields(value, ['requested', 'performed', 'reason'])
        && value.requested === requested && value.performed === false && value.reason === 'approval-required';
    const release = async (snapshot: { readId: string; fresh: boolean }) => {
        if (!snapshot.fresh) return;
        try {
            assertActive();
            const value = await awaitActive(host.request('characters.release', { readId: snapshot.readId }));
            if (!fields(value, ['released', 'fresh']) || value.released !== true || value.fresh !== true) throw new Error('Character read release has no verified receipt. Inspect state; do not replay.');
        } catch (error) {
            dispose();
            throw error;
        }
    };
    const read = async (target: unknown, expectedName?: string) => {
        assertActive();
        const name = characterName(target);
        const value = await awaitActive(host.request('characters.read', expectedName === undefined ? { name } : { avatar: name, expectedName }));
        if (!fields(value, ['readId', 'id', 'revision', 'scope', 'fresh', 'data']) || !nonempty(value.readId) || !nonempty(value.id) || !nonempty(value.revision) || typeof value.fresh !== 'boolean' || !plain(value.data) || value.scope !== undefined && !plain(value.scope)) throw new Error('Character read has no verified result. Inspect state; do not replay the updater.');
        try { serialize(value, false); }
        catch (error) {
            if (value.fresh) await release(value as { readId: string; fresh: boolean });
            throw error;
        }
        return value as { readId: string; id: string; revision: string; fresh: boolean; data: Record<string, unknown> };
    };
    const commit = async (snapshot: { readId: string; id: string; revision: string; fresh: boolean }, character: unknown, render: 'debounced' | 'immediate' | 'none', dispatched: () => void) => {
        assertActive();
        if (!snapshot.fresh) throw new Error('This character read is an observation of a duplicate request. Its updater and write must not run again.');
        const data = await encodeCharacter(character);
        await write('characters.commit', { readId: snapshot.readId, id: snapshot.id, expectedRevision: snapshot.revision, character: data, render }, value => {
            if (!fields(value, ['id', 'revision', 'requiresReview', 'fresh', 'render']) || value.id !== snapshot.id || !nonempty(value.revision) || value.requiresReview !== true || value.fresh !== true || !validRender(value.render, render)) throw new Error('Character save has no verified receipt. Inspect state; do not replay it.');
            // No source render, greeting regeneration or successful DOM refresh is fabricated.
            dispose();
        }, dispatched);
    };
    const commitWithRead = async <T>(snapshot: { readId: string; id: string; revision: string; fresh: boolean }, operation: (dispatched: () => void) => Promise<T>): Promise<T> => {
        let dispatched = false;
        try { return await operation(() => { dispatched = true; }); }
        catch (error) {
            if (!dispatched && snapshot.fresh && host.enabled && !disposed) await release(snapshot);
            throw error;
        }
    };
    const write = async <T>(operation: string, args: object, verify: (value: unknown) => T, beforeRequest?: () => void): Promise<T> => {
        assertActive();
        try {
            // The trusted client already checked status/error and forwards only the bare result.
            beforeRequest?.();
            const value = await awaitActive(host.request(operation, args));
            return verify(value);
        } catch (error) {
            // A dispatched write with an uncertain or duplicate result is never replayable.
            dispose();
            throw error;
        }
    };
    const create = async (target: unknown, character: unknown, mode: 'create' | 'upsert', render: 'debounced' | 'immediate' | 'none') => {
        const name = characterName(target);
        const data = await encodeCharacter(character);
        return await write('characters.create', { name, character: data, mode, render }, value => {
            if (!fields(value, ['value', 'id', 'revision', 'requiresReview', 'render', 'fresh']) || typeof value.value !== 'boolean' || typeof value.requiresReview !== 'boolean' || value.fresh !== true
                || !((value.id === null && value.revision === null) || (nonempty(value.id) && nonempty(value.revision)))) throw new Error('Character creation has no verified receipt. Inspect state; do not replay it.');
            const missingCurrent = mode === 'upsert' && name === 'current' && value.value === true;
            const review = mode === 'create' ? value.value : !missingCurrent;
            const requested = mode === 'create' || value.value ? 'immediate' : render;
            if (value.requiresReview !== review || !validRender(value.render, requested)
                || (review && (!nonempty(value.id) || !nonempty(value.revision)))
                || (missingCurrent && (value.id !== null || value.revision !== null))
                || (mode === 'create' && name === 'current' && value.value)) throw new Error('Character creation has no verified receipt. Inspect state; do not replay it.');
            if (review) dispose();
            return value.value;
        });
    };
    const api = {
        importRawCharacter: async (target: unknown, content: unknown) => mutate(async () => {
            const name = characterName(target);
            const size = sizeOfBlob(content);
            if (size === undefined) throw new TypeError('Raw character content must be a genuine Blob containing PNG bytes.');
            if (size > 4 * 1024 * 1024) throw new TypeError('Raw character PNG files are limited to 4 MiB.');
            const dataBase64 = await encodeBlob(content as object, size);
            return await write('characters.import-raw', { name, dataBase64 }, value => {
                if (!fields(value, ['id', 'revision', 'requestedAvatar', 'response', 'requiresReview', 'fresh']) || !nonempty(value.id) || !nonempty(value.revision)
                    || !nonempty(value.requestedAvatar) || value.requiresReview !== true || value.fresh !== true
                    || !fields(value.response, ['status', 'statusText', 'headers', 'body']) || value.response.status !== 200 || value.response.statusText !== 'OK'
                    || !fields(value.response.headers, ['Content-Type']) || value.response.headers['Content-Type'] !== 'application/json' || typeof value.response.body !== 'string') {
                    throw new Error('Raw character import has no verified receipt. Inspect state; do not replay it.');
                }
                const body: unknown = JSON.parse(value.response.body);
                if (!fields(body, ['file_name']) || body.file_name !== value.id) throw new Error('Raw character import response does not match its receipt. Inspect state; do not replay it.');
                const response = new Response(value.response.body, { status: value.response.status, statusText: value.response.statusText, headers: value.response.headers as Record<string, string> });
                dispose();
                return response;
            });
        }),
        getCharacter: async (name: unknown) => {
            const snapshot = await read(name);
            if (snapshot.fresh) await release(snapshot);
            return snapshot.data;
        },
        createCharacter: async (name: unknown, character: unknown = {}) => mutate(() => create(name, character, 'create', 'immediate')),
        createOrReplaceCharacter: async (name: unknown, character: unknown = {}, options: unknown = {}) => mutate(() => create(name, character, 'upsert', renderOption(options))),
        deleteCharacter: async (target: unknown, options: unknown = {}) => mutate(async () => {
            const name = characterName(target);
            if (!fields(options, ['delete_chats'])) throw new TypeError('Invalid source character delete options.');
            const deleteChats = options.delete_chats ?? true;
            if (typeof deleteChats !== 'boolean') throw new TypeError('Character delete_chats must be a boolean.');
            return await write('characters.delete', { name, deleteChats }, value => {
                if (!fields(value, ['value', 'requiresReview', 'render', 'fresh']) || typeof value.value !== 'boolean' || value.requiresReview !== value.value || value.fresh !== true || !validRender(value.render, 'immediate')) throw new Error('Character deletion has no verified receipt. Inspect state; do not replay it.');
                if (value.requiresReview) dispose();
                return value.value;
            });
        }),
        replaceCharacter: async (name: unknown, character: unknown, options: unknown = {}) => mutate(async () => {
            const render = renderOption(options);
            const snapshot = await read(name);
            await commitWithRead(snapshot, dispatched => commit(snapshot, character, render, dispatched));
        }),
        updateCharacterWith: async (name: unknown, updater: unknown) => mutate(async () => {
            if (typeof updater !== 'function') throw new TypeError('Character updater must be a function.');
            const snapshot = await read(name);
            if (!snapshot.fresh) throw new Error('A duplicate character read is observation-only. The updater must not run again.');
            assertActive();
            return await commitWithRead(snapshot, async dispatched => {
                const character: unknown = await awaitActive(updater(snapshot.data));
                await commit(snapshot, character, 'debounced', dispatched);
                // Source returns the updater's exact value, not a native card, envelope or normalized projection.
                return character;
            });
        }),
    };
    const install = (value: unknown) => {
        if (!object(value)) return value;
        Object.assign(value, api);
        return value;
    };
    // Chain every earlier managed accessor and keep inherited source exports intact.
    const previous = Object.getOwnPropertyDescriptor(w, 'TavernHelper');
    let helper = install(w.TavernHelper);
    Object.defineProperty(w, 'TavernHelper', { configurable: true, enumerable: true, get: () => helper, set: value => {
        previous?.set?.call(w, value);
        helper = install(previous?.get ? previous.get.call(w) : value);
    } });
    w.addEventListener('pagehide', dispose, { once: true });
    w.addEventListener('freeze', dispose, { once: true });
    const writeSettings = (avatar: unknown, settings: unknown) => mutate(async () => {
        const name = characterName(avatar);
        const data = serialize(settings);
        if (!plain(data)) throw new TypeError('Source character Helper settings must be an object.');
        await write('characters.source-settings', { avatar: name, settings: data }, value => {
            if (!fields(value, ['id', 'revision', 'requiresReview', 'fresh', 'render']) || !nonempty(value.id) || `${value.id}.png` !== name
                || !nonempty(value.revision) || value.requiresReview !== true || value.fresh !== true || !validRender(value.render, 'none')) {
                throw new Error('Source character settings have no verified receipt. Inspect state; do not replay the save.');
            }
            dispose();
        });
    });
    const validAvatar = (value: unknown): value is string => {
        if (typeof value !== 'string' || value.length > 244 || !value.endsWith('.png') || value.includes('..')) return false;
        const id = value.slice(0, -4);
        return id === id.trim() && /^[\p{L}\p{N}\p{M}_ .()-]+$/u.test(id) && new TextEncoder().encode(id).length <= 240;
    };
    const createCard = (prepare: () => Promise<Record<string, string>>, select: boolean) => mutate(async () => {
        const input = await awaitActive(prepare());
        return write('characters.source-create', { fields: input, select }, value => {
            if (!fields(value, ['avatar', 'warnings', 'requiresReview', 'fresh', 'selectRevision']) || !validAvatar(value.avatar) || !Array.isArray(value.warnings)
                || (select ? !nonempty(value.selectRevision) : value.selectRevision !== undefined)
                || !value.warnings.every(nonempty) || value.requiresReview !== true || value.fresh !== true) throw new Error('Character creation has no verified receipt. Inspect state; do not replay it.');
            dispose();
            return { avatar: value.avatar, warnings: value.warnings as string[] };
        });
    });
    const updateCard = (avatar: string, expectedName: string, prepare: () => Promise<Record<string, string> | null>, active: () => void) => mutate(async () => {
        if (!validAvatar(avatar) || typeof expectedName !== 'string') throw new TypeError('Invalid Slash character update target.');
        const snapshot = await read(avatar, expectedName);
        if (!snapshot.fresh) throw new Error('A repeated read cannot authorize character editing.');
        return commitWithRead(snapshot, async dispatched => {
            active();
            if (snapshot.id + '.png' !== avatar || snapshot.data.avatar !== avatar) throw new Error('Character inspection returned a different avatar.');
            // Pin the original edit revision across the picker and crop dialogs.
            const fieldsInput = await awaitActive(prepare());
            active();
            if (!fieldsInput) { await release(snapshot); return null; }
            const args = { readId: snapshot.readId, id: snapshot.id, expectedRevision: snapshot.revision, fields: fieldsInput };
            return write('characters.source-update', args, value => {
                if (!fields(value, ['avatar', 'character', 'requiresReview', 'fresh']) || value.avatar !== avatar || value.requiresReview !== true || value.fresh !== true
                    || !plain(value.character) || value.character.avatar !== avatar || !nonempty(value.character.name) || !plain(value.character.data)) throw new Error('Character update has no verified receipt. Inspect state; do not replay it.');
                dispose();
                return value.character;
            }, dispatched);
        });
    });
    const duplicate = (avatar: string, select = false): Promise<{ oldAvatar: string; newAvatar: string }> => mutate(() => {
        if (!validAvatar(avatar)) throw new TypeError('Character duplication requires an exact character PNG avatar filename.');
        return write('characters.duplicate', select ? { avatar, select } : { avatar }, value => {
            if (!fields(value, ['oldAvatar', 'newAvatar', 'requiresReview', 'fresh', 'selectRevision'])
                || (select ? !nonempty(value.selectRevision) : value.selectRevision !== undefined)
                || value.oldAvatar !== avatar || !validAvatar(value.newAvatar) || value.newAvatar === avatar
                || value.requiresReview !== true || value.fresh !== true) {
                throw new Error('Character duplication has no verified receipt. Inspect state; do not replay it.');
            }
            dispose();
            return { oldAvatar: avatar, newAvatar: value.newAvatar };
        });
    });
    const remove = (avatar: string, expectedName: string, deleteChats: boolean, confirm: () => Promise<boolean>): Promise<string[] | null> => mutate(async () => {
        if (!validAvatar(avatar) || typeof expectedName !== 'string' || typeof deleteChats !== 'boolean') throw new TypeError('Invalid Slash character deletion target.');
        const snapshot = await read(avatar, expectedName);
        if (!snapshot.fresh) throw new Error('A repeated read cannot authorize character deletion.');
        return commitWithRead(snapshot, async dispatched => {
            if (snapshot.id + '.png' !== avatar || snapshot.data.avatar !== avatar) throw new Error('Character inspection returned a different avatar.');
            if (!await awaitActive(confirm())) {
                await release(snapshot);
                return null;
            }
            const args = { readId: snapshot.readId, id: snapshot.id, expectedRevision: snapshot.revision, deleteChats };
            return write('characters.source-delete', args, value => {
                if (!fields(value, ['avatar', 'deletedChats', 'requiresReview', 'fresh']) || value.avatar !== avatar || value.requiresReview !== true || value.fresh !== true
                    || !Array.isArray(value.deletedChats) || value.deletedChats.length > (deleteChats ? 512 : 0) || !value.deletedChats.every(nonempty)
                    || new Set(value.deletedChats).size !== value.deletedChats.length) throw new Error('Character deletion has no verified receipt. Inspect state; do not replay it.');
                dispose();
                return value.deletedChats;
            }, dispatched);
        });
    });
    return { dispose, writeSettings, duplicate, remove, createCard, updateCard };
}
