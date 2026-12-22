type BrowserChatHost = {
    enabled: boolean;
    request(operation: string, args: object): Promise<unknown>;
    refreshTemporary?(): Promise<void>;
};

/** Serializes modern and deprecated chat mutations through the native resource host. */
export function installBrowserChat(w: Pick<Window, 'addEventListener'> & { TavernHelper?: unknown }, host: BrowserChatHost) {
    let disposed = false;
    let writing = false;
    let pendingCancel: (() => void) | undefined;
    const maxBytes = 8 * 1024 * 1024;
    const maxDepth = 96;
    const objectPrototype = Object.prototype;
    const objectConstructor = Function.prototype.toString.call(Object);
    const arrayConstructor = Function.prototype.toString.call(Array);
    const inactive = () => new Error('Browser chat access is disabled or this realm requires new approval. Do not replay chat operations.');
    const assertActive = () => { if (!host.enabled || disposed) throw inactive(); };
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        const cancel = pendingCancel;
        pendingCancel = undefined;
        cancel?.();
    };
    const charge = (state: { bytes: number }, amount: number) => {
        state.bytes += amount;
        if (state.bytes > maxBytes) throw new TypeError('Chat mutation data exceeds the 8 MiB limit.');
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
            else if (code < 0x80) bytes++;
            else if (code < 0x800) bytes += 2;
            else bytes += 3;
            if (bytes > maxBytes) return maxBytes + 1;
        }
        return bytes;
    };
    const plainPrototype = (prototype: object | null, array: boolean): boolean => {
        if (prototype === null || prototype === (array ? Array.prototype : objectPrototype)) return true;
        const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor');
        assertActive();
        const parent = Object.getPrototypeOf(prototype);
        assertActive();
        if (!constructor || !('value' in constructor) || typeof constructor.value !== 'function') return false;
        if (!array) return parent === null && Function.prototype.toString.call(constructor.value) === objectConstructor;
        if (!Array.isArray(prototype) || Function.prototype.toString.call(constructor.value) !== arrayConstructor || parent === null) return false;
        return plainPrototype(parent, false);
    };
    const detach = (value: unknown, state: { bytes: number }, seen: Set<object>, depth: number): unknown => {
        assertActive();
        if (depth > maxDepth) throw new TypeError('Chat mutation data exceeds its structural limit.');
        if (value === null) { charge(state, 4); return null; }
        if (typeof value === 'string') { charge(state, quotedBytes(value)); return value; }
        if (typeof value === 'boolean') { charge(state, value ? 4 : 5); return value; }
        if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) {
            const text = String(value);
            charge(state, text.length);
            return value;
        }
        if (typeof value !== 'object' || value === null) throw new TypeError('Chat mutation data must be lossless plain JSON.');
        if (seen.has(value)) throw new TypeError('Chat mutation data cannot contain cycles.');

        const array = Array.isArray(value);
        const prototype = Object.getPrototypeOf(value);
        assertActive();
        if (!plainPrototype(prototype, array)) {
            throw new TypeError('Chat mutation data must be lossless plain JSON.');
        }
        const keys = Reflect.ownKeys(value);
        assertActive();
        if (array) {
            const length = Object.getOwnPropertyDescriptor(value, 'length');
            assertActive();
            if (!length || !('value' in length) || !Number.isSafeInteger(length.value) || keys.length !== length.value + 1) {
                throw new TypeError('Chat mutation arrays cannot contain holes or extra properties.');
            }
        }

        seen.add(value);
        const result: unknown[] | Record<string, unknown> = array ? [] : Object.create(null);
        if (array) Object.setPrototypeOf(result, null);
        charge(state, 2);
        let count = 0;
        try {
            for (const key of keys) {
                if (array && key === 'length') continue;
                const descriptor = Object.getOwnPropertyDescriptor(value, key);
                assertActive();
                if (typeof key !== 'string' || !descriptor || !('value' in descriptor) || !descriptor.enumerable) throw new TypeError('Chat mutation data cannot contain accessors, hidden or symbol keys.');
                if (array && key !== String(count)) throw new TypeError('Chat mutation arrays cannot contain holes or extra properties.');
                if (!array && descriptor.value === undefined) continue;
                if (count++) charge(state, 1);
                if (!array) charge(state, quotedBytes(key) + 1);
                const item = detach(descriptor.value, state, seen, depth + 1);
                Object.defineProperty(result, key, { value: item, enumerable: true, configurable: true, writable: true });
            }
            return result;
        } finally { seen.delete(value); }
    };
    const makeArgs = (entries: Array<[string, unknown]>, state = { bytes: 2 }) => {
        const args = Object.create(null) as Record<string, unknown>;
        let count = 0;
        for (const [key, value] of entries) {
            assertActive();
            if (value === undefined) continue;
            if (count++) charge(state, 1);
            charge(state, quotedBytes(key) + 1);
            const detached = detach(value, state, new Set(), 1);
            Object.defineProperty(args, key, { value: detached, enumerable: true, configurable: true, writable: true });
        }
        return args;
    };
    const optionsOf = (value: unknown, create: boolean) => {
        if (value === undefined) return;
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Chat mutation options must be a plain object.');
        const allowed = create ? ['refresh', 'insert_at', 'insert_before'] : ['refresh'];
        for (const key of Object.keys(value)) {
            if (!allowed.includes(key)) throw new TypeError(`Unsupported chat mutation option: ${key}.`);
            const item = (value as Record<string, unknown>)[key];
            if (key === 'refresh' && item !== 'none' && item !== 'affected' && item !== 'all') throw new TypeError('refresh must be none, affected or all.');
            if ((key === 'insert_at' || key === 'insert_before') && item !== 'end' && !Number.isSafeInteger(item)) throw new TypeError(`${key} must be an integer or end.`);
        }
    };
    const receiptOf = (value: unknown) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Chat mutation has no verified result. Inspect state; do not replay it.');
        const prototype = Object.getPrototypeOf(value);
        assertActive();
        if (!plainPrototype(prototype, false)) throw new Error('Chat mutation has no verified result. Inspect state; do not replay it.');
        const names = Reflect.ownKeys(value);
        assertActive();
        if (names.length !== 2 || !names.includes('fresh') || !names.includes('requiresReview')) throw new Error('Chat mutation has no verified result. Inspect state; do not replay it.');
        const fresh = Object.getOwnPropertyDescriptor(value, 'fresh');
        assertActive();
        const review = Object.getOwnPropertyDescriptor(value, 'requiresReview');
        assertActive();
        if (!fresh || !('value' in fresh) || !review || !('value' in review) || fresh.value !== true || typeof review.value !== 'boolean') {
            throw new Error('Chat mutation has no verified result. Inspect state; do not replay it.');
        }
        return review.value as boolean;
    };
    const mutate = async (operation: 'chat.set' | 'chat.set-legacy' | 'chat.create' | 'chat.delete' | 'chat.rotate' | 'chat.import' | 'chat.save', entries: Array<[string, unknown]>, validate: (args: Record<string, unknown>) => void, preparedArgs?: Record<string, unknown>): Promise<undefined> => {
        assertActive();
        if (writing) throw new Error('A chat mutation is already pending. Do not queue or replay it.');
        writing = true;
        let dispatched = false;
        try {
            const args = preparedArgs ?? makeArgs(entries);
            assertActive();
            validate(args);
            assertActive();
            let rejectCancelled!: (reason: Error) => void;
            const cancelled = new Promise<never>((_resolve, reject) => { rejectCancelled = reject; });
            const cancel = () => rejectCancelled(inactive());
            pendingCancel = cancel;
            const request = Promise.resolve().then(() => {
                assertActive();
                dispatched = true;
                return host.request(operation, args);
            });
            const result = await Promise.race([request, cancelled]);
            assertActive();
            const requiresReview = receiptOf(result);
            assertActive();
            if (requiresReview || operation === 'chat.import') {
                dispose();
                throw inactive();
            }
            await host.refreshTemporary?.();
            assertActive();
            return undefined;
        } catch (error) {
            if (dispatched) dispose();
            throw error;
        } finally {
            pendingCancel = undefined;
            writing = false;
        }
    };
    const validateRawChat = (args: Record<string, unknown>) => {
        if (!Array.isArray(args.messages) || args.messages.length > 10000) throw new TypeError('chatData must contain at most 10000 raw messages.');
        if (!args.metadata || typeof args.metadata !== 'object' || Array.isArray(args.metadata)) throw new TypeError('Chat metadata must be a plain object.');
        for (let index = 0; index < args.messages.length; index++) {
            const row = args.messages[index];
            if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.mes !== 'string' || Object.hasOwn(row, 'chat_metadata')) throw new TypeError('Each chatData entry must be a raw message with text, not a metadata header.');
            if (row.name !== undefined && typeof row.name !== 'string') throw new TypeError('Raw message name must be text.');
            for (const key of ['is_user', 'is_system']) if (row[key] !== undefined && typeof row[key] !== 'boolean') throw new TypeError(`Raw message ${key} must be a boolean.`);
        }
    };
    const prepareRawChat = (messages: unknown, metadata: unknown = {}) => {
        assertActive();
        // Capture caller-owned input before any awaited macro publication. Reuse
        // the detached rows later rather than copying the entire transcript twice.
        const rowBudget = { bytes: 2 };
        const rows = makeArgs([['messages', messages]], rowBudget);
        const explicit = makeArgs([['metadata', metadata]], { bytes: rowBudget.bytes + 1 });
        validateRawChat({ messages: rows.messages, metadata: explicit.metadata });
        return (currentMetadata: Record<string, unknown>) => {
            assertActive();
            const final = makeArgs([['metadata', { ...currentMetadata, ...(explicit.metadata as Record<string, unknown>) }]], { bytes: rowBudget.bytes + 1 });
            return mutate('chat.save', [], validateRawChat, { messages: rows.messages, metadata: final.metadata });
        };
    };
    const restorePrototypes = (value: unknown): void => {
        if (value === null || typeof value !== 'object') return;
        // Detached children still have null prototypes, so only captured own data is visited.
        for (const key in value) restorePrototypes((value as Record<string, unknown>)[key]);
        Object.setPrototypeOf(value, Array.isArray(value) ? Array.prototype : objectPrototype);
    };
    const captureToolInvocations = (input: unknown): Record<string, any>[] => {
        if (!Array.isArray(input)) return [];
        const length = Object.getOwnPropertyDescriptor(input, 'length');
        if (length && 'value' in length && length.value === 0) return [];
        assertActive();
        if (!length || !('value' in length) || !Number.isSafeInteger(length.value) || length.value > 128) {
            throw new TypeError('Tool invocations must contain at most 128 records.');
        }
        const invocations = makeArgs([['invocations', input]]).invocations as Record<string, any>[];
        assertActive();
        for (let index = 0; index < invocations.length; index++) {
            const invocation = invocations[index];
            if (!invocation || typeof invocation !== 'object' || Array.isArray(invocation)) throw new TypeError('Each tool invocation must be a plain record.');
            if (typeof invocation.name !== 'string' || invocation.name.length === 0) throw new TypeError('Tool invocation name must be nonempty text.');
            if (typeof invocation.parameters !== 'string' || typeof invocation.result !== 'string') throw new TypeError('Tool invocation parameters and result must be text.');
            for (const key of ['id', 'displayName']) {
                if (invocation[key] !== undefined && invocation[key] !== null && typeof invocation[key] !== 'string') throw new TypeError(`Tool invocation ${key} must be text or null.`);
            }
            if (invocation.error !== undefined && typeof invocation.error !== 'boolean') throw new TypeError('Tool invocation error must be a boolean.');
        }
        restorePrototypes(invocations);
        return invocations;
    };
    const validArray = (args: Record<string, unknown>, field: string) => {
        const value = args[field];
        if (!Array.isArray(value)) throw new TypeError(`${field} must be an array.`);
        return value;
    };
    const validateMessage = (message: Record<string, unknown>, create: boolean) => {
        const fields = create ? ['name', 'role', 'is_hidden', 'message', 'data', 'extra']
            : ['message_id', 'name', 'role', 'is_hidden', 'message', 'data', 'extra', 'swipe_id', 'swipes', 'swipes_data', 'swipes_info'];
        for (const key of Object.keys(message)) if (!fields.includes(key)) throw new TypeError(`Unsupported chat message field: ${key}.`);
        if ((create || message.role !== undefined) && message.role !== 'system' && message.role !== 'assistant' && message.role !== 'user') throw new TypeError('Chat message role must be system, assistant or user.');
        if ((create || message.message !== undefined) && typeof message.message !== 'string') throw new TypeError('Chat message must be text.');
        if (message.name !== undefined && typeof message.name !== 'string') throw new TypeError('Chat message name must be text.');
        if (message.is_hidden !== undefined && typeof message.is_hidden !== 'boolean') throw new TypeError('Chat message is_hidden must be boolean.');
        for (const key of ['data', 'extra']) {
            const value = message[key];
            if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) throw new TypeError(`Chat message ${key} must be a plain object.`);
        }
        if (message.swipe_id !== undefined && !Number.isSafeInteger(message.swipe_id)) throw new TypeError('swipe_id must be an integer.');
        for (const key of ['swipes', 'swipes_data', 'swipes_info']) {
            const value = message[key];
            if (value === undefined) continue;
            if (!Array.isArray(value)) throw new TypeError(`${key} must be an array.`);
            for (let index = 0; index < value.length; index++) {
                const item = value[index];
                if (key === 'swipes' ? typeof item !== 'string' : !item || typeof item !== 'object' || Array.isArray(item)) throw new TypeError(`Invalid ${key} entry.`);
            }
        }
    };
    const api = {
        importRawChat: (name: unknown, content: unknown) => mutate('chat.import', [['name', name], ['content', content]], args => {
            if (typeof args.name !== 'string' || typeof args.content !== 'string') throw new TypeError('Chat import name and content must be text.');
        }),
        setChatMessage: (fieldValues: unknown, messageId: unknown, options?: unknown) => mutate('chat.set-legacy', [['fieldValues', fieldValues], ['messageId', messageId], ['options', options]], args => {
            const fields = args.fieldValues;
            if (typeof fields !== 'string') {
                if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new TypeError('fieldValues must be text or a plain object.');
                const values = fields as Record<string, unknown>;
                if (values.message !== undefined && typeof values.message !== 'string') throw new TypeError('Chat message must be text.');
                if (values.data !== undefined && (!values.data || typeof values.data !== 'object' || Array.isArray(values.data))) throw new TypeError('Chat message data must be a plain object.');
            }
            if (!Number.isSafeInteger(args.messageId)) throw new TypeError('messageId must be an integer.');
            const options = args.options;
            if (options === undefined) return;
            if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Chat mutation options must be a plain object.');
            for (const [key, value] of Object.entries(options)) {
                if (key === 'swipe_id') {
                    if (value !== 'current' && (!Number.isSafeInteger(value) || (value as number) < 0)) throw new TypeError('swipe_id must be current or a nonnegative integer.');
                } else if (key === 'refresh') {
                    if (value !== 'none' && value !== 'display_current' && value !== 'display_and_render_current' && value !== 'all') throw new TypeError('refresh must be none, display_current, display_and_render_current or all.');
                } else throw new TypeError(`Unsupported chat mutation option: ${key}.`);
            }
        }),
        setChatMessages: (messages: unknown, options?: unknown) => mutate('chat.set', [['messages', messages], ['options', options]], args => {
            const entries = validArray(args, 'messages');
            for (let index = 0; index < entries.length; index++) {
                const message = entries[index];
                if (!message || typeof message !== 'object' || Array.isArray(message) || !Number.isSafeInteger((message as Record<string, unknown>).message_id)) throw new TypeError('Each setChatMessages entry must have an integer message_id.');
                validateMessage(message as Record<string, unknown>, false);
            }
            optionsOf(args.options, false);
        }),
        createChatMessages: (messages: unknown, options?: unknown) => mutate('chat.create', [['messages', messages], ['options', options]], args => {
            const entries = validArray(args, 'messages');
            for (let index = 0; index < entries.length; index++) {
                const message = entries[index];
                if (!message || typeof message !== 'object' || Array.isArray(message)) throw new TypeError('Each createChatMessages entry must be an object.');
                validateMessage(message as Record<string, unknown>, true);
            }
            optionsOf(args.options, true);
        }),
        deleteChatMessages: (messageIds: unknown, options?: unknown) => mutate('chat.delete', [['messageIds', messageIds], ['options', options]], args => {
            const ids = validArray(args, 'messageIds');
            for (let index = 0; index < ids.length; index++) if (!Number.isSafeInteger(ids[index])) throw new TypeError('messageIds must contain integers.');
            optionsOf(args.options, false);
        }),
        rotateChatMessages: (begin: unknown, middle: unknown, end: unknown, options?: unknown) => mutate('chat.rotate', [['begin', begin], ['middle', middle], ['end', end], ['options', options]], args => {
            for (const key of ['begin', 'middle', 'end']) if (!Number.isSafeInteger(args[key])) throw new TypeError(`${key} must be an integer.`);
            optionsOf(args.options, false);
        }),
    };
    const install = (value: unknown) => {
        if (!value || (typeof value !== 'object' && typeof value !== 'function') || Array.isArray(value)) return value;
        for (const [name, method] of Object.entries(api)) {
            const descriptor = Object.getOwnPropertyDescriptor(value, name);
            if (descriptor && !descriptor.configurable) {
                if (!('value' in descriptor) || !descriptor.writable) throw new TypeError(`TavernHelper.${name} cannot be replaced by the managed browser facade.`);
                Object.defineProperty(value, name, { value: method });
            } else {
                Object.defineProperty(value, name, { configurable: true, enumerable: descriptor?.enumerable ?? true, writable: true, value: method });
            }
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
    return { dispose, prepareRawChat, captureToolInvocations };
}
