type BrowserPromptHost = {
    request(operation: string, args: object): Promise<unknown>;
    collectExtensionPrompts?(signal: AbortSignal): Promise<unknown>;
    serialize(value: unknown): unknown;
    uuid(): string;
    assertEnabled(): void;
    diagnostic(error: unknown): unknown;
    enabled: boolean;
};

/** Serialized into the guest. The native registry is the only prompt store used for generation. */
export function installBrowserPromptInjection(host: BrowserPromptHost) {
    type Registration = { filters: Map<string, Function> };
    type Task = { abort: AbortController };
    const registrations = new Map<string, Registration>();
    const pending = new Map<string, Task>();
    const seen = new Set<string>();
    const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
    const errorOf = (error: unknown) => error instanceof Error ? error : new Error(String(error));
    let serial = Promise.resolve();
    let sequence = 0;
    let disposed = false;
    let failed: Error | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function assertActive(): void {
        host.assertEnabled();
        if (failed) throw failed;
        if (disposed) throw new Error('The browser prompt realm was disposed. Prompt mutations cannot be replayed.');
    }
    function fail(error: unknown): void {
        if (failed || disposed) return;
        failed = errorOf(error);
        clearTimeout(timer);
        for (const task of pending.values()) task.abort.abort();
        pending.clear();
        for (const registration of registrations.values()) registration.filters.clear();
        host.diagnostic(failed);
    }
    function mutate(operation: string, args: object): void {
        assertActive();
        if (sequence >= 2048) throw new RangeError('The browser prompt mutation lifetime budget is full.');
        const next = ++sequence;
        serial = serial.then(async () => {
            assertActive();
            const reply = await host.request(operation, { ...args, sequence: next });
            if (!object(reply) || reply.sequence !== next) throw new Error('The browser prompt mutation did not return its durable receipt. No mutation was retried.');
        });
        void serial.catch(fail);
    }
    function injectPrompts(value: unknown, options?: unknown): { uninject(): void } {
        assertActive();
        if (!Array.isArray(value) || value.length > 128) throw new TypeError('injectPrompts accepts at most 128 prompts.');
        if (registrations.size >= 128) throw new RangeError('The browser prompt registration lifetime budget is full.');
        const registrationId = host.uuid();
        const registration: Registration = { filters: new Map() };
        const prompts = new Map<string, Record<string, unknown>>();
        for (const item of value) {
            if (!object(item)) throw new TypeError('An injection prompt must be an object.');
            for (const key of Reflect.ownKeys(item)) {
                const descriptor = Object.getOwnPropertyDescriptor(item, key);
                if (typeof key !== 'string' || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new TypeError('Injection prompts must contain enumerable data properties.');
            }
            const id = item.id ?? host.uuid();
            if (typeof id !== 'string' || !id || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) throw new TypeError('An injection prompt ID must be a nonempty bounded string.');
            const { filter, ...data } = item;
            if (filter !== undefined && typeof filter !== 'function') throw new TypeError('An injection filter must be a function.');
            const prompt = host.serialize({ ...data, id });
            if (!object(prompt)) throw new TypeError('An injection prompt must serialize as an object.');
            if (filter) {
                registration.filters.set(id, filter);
                prompt.filter = { __nativeGenerationFilter: registrationId };
            } else registration.filters.delete(id);
            // Source setExtensionPrompt overwrites an earlier duplicate ID.
            prompts.set(id, prompt);
        }
        const settings = host.serialize(options ?? {});
        registrations.set(registrationId, registration);
        try { mutate('generation.prompts.register', { registrationId, prompts: [...prompts.values()], options: settings }); }
        catch (error) { registrations.delete(registrationId); throw error; }
        let released = false;
        return { uninject() {
            if (released) return;
            assertActive();
            mutate('generation.prompts.release', { registrationId });
            released = true;
            registration.filters.clear();
        } };
    }
    function uninjectPrompts(value: unknown): void {
        assertActive();
        if (!Array.isArray(value) || value.length > 128 || value.some(id => typeof id !== 'string' || !id || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id))) throw new TypeError('uninjectPrompts accepts at most 128 nonempty bounded IDs.');
        mutate('generation.prompts.remove', { ids: value.slice() });
        for (const registration of registrations.values()) for (const id of value) registration.filters.delete(id);
    }
    async function runCallback(callback: Record<string, unknown>, task: Task): Promise<void> {
        const abort = task.abort.signal;
        let onAbort: (() => void) | undefined;
        const cancelled = new Promise<undefined>(resolve => {
            onAbort = () => resolve(undefined);
            abort.addEventListener('abort', onAbort, { once: true });
        });
        try {
            const work = async () => {
                if (callback.kind === 'barrier') {
                    const collected = await host.collectExtensionPrompts?.(abort);
                    if (abort.aborted) return;
                    const extensionPrompts = collected === undefined ? undefined : host.serialize(collected);
                    // Source predicates can queue Helper registrations. Capture
                    // their writes only after all predicates have completed.
                    const watermark = sequence;
                    const writes = serial;
                    await writes;
                    if (abort.aborted) return;
                    return { watermark, ...(extensionPrompts === undefined ? {} : { extensionPrompts }) };
                }
                if (callback.kind !== 'filter' || typeof callback.registrationId !== 'string' || typeof callback.promptId !== 'string') throw new Error('Invalid native persistent prompt callback.');
                const filter = registrations.get(callback.registrationId)?.filters.get(callback.promptId);
                if (!filter) return false;
                const value = await filter();
                if (typeof value !== 'boolean') throw new TypeError('A persistent prompt filter must return a boolean.');
                return value;
            };
            let acknowledgement: object;
            try {
                const value = await Promise.race([work(), cancelled]);
                acknowledgement = { ok: true, value };
            } catch (error) { acknowledgement = { ok: false, error: errorOf(error).message.slice(0, 4096) }; }
            if (disposed || failed || abort.aborted) return;
            // A callback is executed and acknowledged at most once, even if an
            // earlier poll response arrives after the acknowledgement.
            await host.request('generation.prompts.ack', { callbackId: callback.callbackId, ...acknowledgement });
        } finally {
            if (onAbort) abort.removeEventListener('abort', onAbort);
        }
    }
    async function poll(): Promise<void> {
        if (disposed || failed) return;
        try {
            const reply = await host.request('generation.prompts.poll', {});
            if (disposed || failed) return;
            if (!object(reply) || !Number.isSafeInteger(reply.sequence) || (reply.sequence as number) < 0 || (reply.sequence as number) > sequence || !Array.isArray(reply.callbacks) || reply.callbacks.length > 32 || !Array.isArray(reply.releases) || reply.releases.length > 128) throw new Error('Invalid persistent prompt control observation.');
            const current = new Set<string>();
            for (const value of reply.callbacks) {
                if (!object(value) || typeof value.callbackId !== 'string' || value.callbackId.length > 64 || value.kind !== 'barrier' && value.kind !== 'filter') throw new Error('Invalid persistent prompt callback identity.');
                const id = value.callbackId;
                if (current.has(id)) throw new Error('Repeated persistent prompt callback identity.');
                current.add(id);
                if (seen.has(id)) continue;
                if (seen.size >= 16384) throw new RangeError('The persistent prompt callback lifetime budget is full.');
                seen.add(id);
                const task: Task = { abort: new AbortController() };
                pending.set(id, task);
                void runCallback(value, task).catch(fail).finally(() => { if (pending.get(id) === task) pending.delete(id); });
            }
            for (const [id, task] of pending) if (!current.has(id)) { task.abort.abort(); pending.delete(id); }
            for (const value of reply.releases) {
                if (!object(value) || typeof value.registrationId !== 'string' || !Array.isArray(value.ids) || value.ids.length > 128 || value.ids.some(id => typeof id !== 'string')) throw new Error('Invalid persistent prompt release observation.');
                const registration = registrations.get(value.registrationId);
                if (registration) for (const id of value.ids) registration.filters.delete(id);
            }
        } catch (error) { fail(error); }
        if (!disposed && !failed) timer = setTimeout(() => { void poll(); }, 100);
    }
    function dispose(): void {
        if (disposed) return;
        disposed = true;
        clearTimeout(timer);
        for (const task of pending.values()) task.abort.abort();
        pending.clear();
        for (const registration of registrations.values()) registration.filters.clear();
        registrations.clear();
        seen.clear();
    }
    if (host.enabled) timer = setTimeout(() => { void poll(); }, 0);
    return { injectPrompts, uninjectPrompts, dispose };
}
