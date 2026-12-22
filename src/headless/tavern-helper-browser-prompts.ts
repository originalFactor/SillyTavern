import crypto from 'node:crypto';
import { ApiError, requireObject } from './contract.js';
import type { HeadlessSession } from './session.js';
import type { NativeGenerationBridge } from './tavern-helper-generation.js';
import type { NativeExtensionPrompt } from './generation-input.js';
import { validateExtensionPromptInput } from './extension-prompt-input.js';
import { admitBrowserExecutionOperation, finishBrowserExecutionOperation, type BrowserExecutionOwnerIdentity } from './tavern-helper-browser-owner.js';

export const BROWSER_PROMPT_OPERATIONS: Record<string, true> = {
    'generation.prompts.register': true, 'generation.prompts.remove': true, 'generation.prompts.release': true,
    'generation.prompts.poll': true, 'generation.prompts.ack': true,
};
const MAX_REGISTRATIONS = 128;
const MAX_CALLBACKS = 16384;
const MAX_PENDING_CALLBACKS = 32;
const MARKER = '__nativeGenerationFilter';
const invalid = (message: string) => new ApiError(400, 'validation', message, { retryable: false });
const conflict = (message: string) => new ApiError(409, 'conflict', message, { retryable: false });
type Callback = {
    value: { callbackId: string; kind: 'barrier' | 'filter'; registrationId?: string; promptId?: string };
    minimumSequence: number;
    resolve(value: boolean | Record<string, NativeExtensionPrompt> | undefined): void;
    reject(error: unknown): void;
    detach(): void;
};
type Registration = { release(): void; released: Set<string>; ids: Set<string> };
export type BrowserPromptService = { dispatch(operation: string, args: Record<string, unknown>): unknown; dispose(): void };
function keys(value: Record<string, unknown>, allowed: string[]): void {
    if (Object.keys(value).some(key => !allowed.includes(key))) throw invalid('Unknown browser prompt operation field.');
}
function identifier(value: unknown, label: string): string {
    if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw invalid(`${label} must be a UUID.`);
    return value;
}
function ids(value: unknown): string[] {
    if (!Array.isArray(value) || value.length > 128 || value.some(id => typeof id !== 'string' || !id || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id))) throw invalid('Prompt IDs must be at most 128 nonempty bounded strings.');
    return value;
}

/** One owner mailbox; prompt contents and ownership remain in the shared native registry. */
export function createBrowserPromptService(options: {
    session: HeadlessSession;
    identity: BrowserExecutionOwnerIdentity;
    signal: AbortSignal;
    bridge: NativeGenerationBridge;
    assertActive(): void;
}): BrowserPromptService {
    const { session, identity, signal, bridge } = options;
    const registrations = new Map<string, Registration>();
    const callbacks = new Map<string, Callback>();
    const acknowledgements = new Map<string, string>();
    const receipts = new Map<number, object>();
    let sequence = 0;
    let callbackCount = 0;
    let disposed = false;
    let failed: unknown;
    function assertActive(): void {
        if (failed) throw failed;
        if (disposed || signal.aborted) throw conflict('The browser prompt owner was destroyed. Registrations cannot be replayed.');
        options.assertActive();
    }
    function fail(error: unknown): never {
        failed = error;
        for (const callback of [...callbacks.values()]) { callback.detach(); callback.reject(error); }
        callbacks.clear();
        throw error;
    }
    function enqueue(kind: 'filter', cancellation: AbortSignal, registrationId: string, promptId: string): Promise<boolean>;
    function enqueue(kind: 'barrier', cancellation: AbortSignal): Promise<Record<string, NativeExtensionPrompt> | undefined>;
    function enqueue(kind: 'barrier' | 'filter', cancellation: AbortSignal, registrationId?: string, promptId?: string): Promise<boolean | Record<string, NativeExtensionPrompt> | undefined> {
        assertActive();
        if (cancellation.aborted) return Promise.resolve(kind === 'filter' ? false : undefined);
        if (callbacks.size >= MAX_PENDING_CALLBACKS || callbackCount >= MAX_CALLBACKS) throw invalid('The browser prompt callback budget is full.');
        const callbackId = crypto.randomUUID();
        callbackCount++;
        // Node 20 / ES2023 does not provide Promise.withResolvers.
        return new Promise<boolean | Record<string, NativeExtensionPrompt> | undefined>((resolve, reject) => {
            const onAbort = () => {
                callbacks.delete(callbackId);
                acknowledgements.set(callbackId, 'cancelled');
                cancellation.removeEventListener('abort', onAbort);
                resolve(kind === 'filter' ? false : undefined);
            };
            const callback: Callback = {
                value: { callbackId, kind, ...(registrationId ? { registrationId, promptId } : {}) },
                minimumSequence: sequence, resolve, reject,
                detach() { cancellation.removeEventListener('abort', onAbort); },
            };
            callbacks.set(callbackId, callback);
            cancellation.addEventListener('abort', onAbort, { once: true });
            if (cancellation.aborted) onAbort();
        });
    }
    const removeCollector = bridge.beforeCollect(async cancellation => {
        const extensionPrompts = await enqueue('barrier', cancellation);
        if (cancellation.aborted) return;
        assertActive();
        return extensionPrompts;
    });
    function mutate(operation: string, args: Record<string, unknown>): unknown {
        const next = args.sequence;
        if (!Number.isSafeInteger(next) || (next as number) < 1 || (next as number) > 2048) throw invalid('Browser prompt sequence must be an integer from 1 through 2048.');
        const index = next as number;
        if (index > sequence + 1) throw conflict('Browser prompt mutations must arrive in sequence. The missing mutation was not replayed.');
        if (operation === 'generation.prompts.register') keys(args, ['sequence', 'registrationId', 'prompts', 'options']);
        else if (operation === 'generation.prompts.remove') keys(args, ['sequence', 'ids']);
        else keys(args, ['sequence', 'registrationId']);
        const requestId = `prompts:${index}`;
        const admitted = admitBrowserExecutionOperation(session, identity, { requestId, operation, args });
        assertActive();
        if (!admitted.dispatchAuthorized) {
            const prior = receipts.get(index);
            if (admitted.status === 'done' && prior) return prior;
            return fail(conflict('This browser prompt mutation was already admitted but its live outcome is unavailable. Destroy the realm; no registration was replayed.'));
        }
        let result: object;
        try {
            if (index !== sequence + 1) throw conflict('Browser prompt mutation order changed after durable admission.');
            if (operation === 'generation.prompts.register') {
                const registrationId = identifier(args.registrationId, 'registrationId');
                if (registrations.has(registrationId) || registrations.size >= MAX_REGISTRATIONS) throw invalid('The browser prompt registration identity or lifetime budget is exhausted.');
                if (!Array.isArray(args.prompts) || args.prompts.length > 128) throw invalid('A registration accepts at most 128 prompts.');
                const filters = new Map<string, (signal: AbortSignal) => Promise<boolean>>();
                const seen = new Set<string>();
                const prompts = args.prompts.map(value => {
                    const source = requireObject(value, 'browser injection prompt');
                    const [id] = ids([source.id]);
                    if (seen.has(id)) throw invalid('A browser registration must use distinct prompt IDs.');
                    seen.add(id);
                    if (source.filter === undefined) return source;
                    const marker = requireObject(source.filter, 'browser injection filter');
                    keys(marker, [MARKER]);
                    if (identifier(marker[MARKER], 'filterId') !== registrationId) throw invalid('A persistent filter must belong to its registration.');
                    const { filter: _filter, ...prompt } = source;
                    filters.set(id, cancellation => enqueue('filter', cancellation, registrationId, id));
                    return prompt;
                });
                const released = new Set<string>();
                const handle = bridge.registerPrompts(prompts, args.options, { filters, onRelease(id) { released.add(id); } });
                registrations.set(registrationId, { release: () => handle.uninject(), released, ids: seen });
                result = { sequence: index, registrationId };
            } else if (operation === 'generation.prompts.remove') {
                bridge.api.uninjectPrompts(ids(args.ids));
                result = { sequence: index };
            } else {
                const registrationId = identifier(args.registrationId, 'registrationId');
                const registration = registrations.get(registrationId);
                if (!registration) throw conflict('Unknown browser prompt registration.');
                registration.release();
                result = { sequence: index, registrationId };
            }
        } catch (error) {
            // A rejected serial mutation fences subsequent collection; never continue
            // with a partially applied queue or retry a receipt after uncertainty.
            try {
                finishBrowserExecutionOperation(session, identity, { requestId, error: { code: error instanceof ApiError ? error.code : 'unknown', message: error instanceof ApiError ? error.message : 'Browser prompt mutation failed. Inspect the owner; no automatic replay was performed.' } });
            } catch (receiptError) { return fail(receiptError); }
            return fail(error);
        }
        try { finishBrowserExecutionOperation(session, identity, { requestId, result }); }
        catch (error) { return fail(error); }
        sequence = index;
        receipts.set(index, result);
        return result;
    }
    function dispatch(operation: string, args: Record<string, unknown>): unknown {
        assertActive();
        if (operation === 'generation.prompts.poll') {
            keys(args, []);
            return {
                sequence,
                callbacks: [...callbacks.values()].map(callback => callback.value),
                releases: [...registrations].filter(([, registration]) => registration.released.size).map(([registrationId, registration]) => ({ registrationId, ids: [...registration.released] })),
            };
        }
        if (operation === 'generation.prompts.ack') {
            keys(args, ['callbackId', 'ok', 'value', 'error']);
            const callbackId = identifier(args.callbackId, 'callbackId');
            if (typeof args.ok !== 'boolean' || args.ok && Object.hasOwn(args, 'error') || !args.ok && (typeof args.error !== 'string' || args.error.length > 4096 || Object.hasOwn(args, 'value'))) throw invalid('Invalid browser prompt callback acknowledgement.');
            const encoded = JSON.stringify(args);
            const fingerprint = crypto.createHash('sha256').update(encoded).digest('hex');
            const prior = acknowledgements.get(callbackId);
            if (prior === 'cancelled') return { accepted: false };
            if (prior) {
                if (prior !== fingerprint) throw conflict('Browser prompt callback already has a different acknowledgement.');
                return { accepted: true };
            }
            const callback = callbacks.get(callbackId);
            if (!callback) throw conflict('Unknown browser prompt callback.');
            let extensionPrompts: Record<string, NativeExtensionPrompt> | undefined;
            if (args.ok && callback.value.kind === 'barrier') {
                const watermark = requireObject(args.value, 'browser prompt watermark');
                keys(watermark, ['watermark', 'extensionPrompts']);
                if (!Number.isSafeInteger(watermark.watermark) || (watermark.watermark as number) < callback.minimumSequence || (watermark.watermark as number) > sequence) throw conflict('The browser prompt watermark is not durably committed.');
                try { extensionPrompts = validateExtensionPromptInput(watermark.extensionPrompts) as Record<string, NativeExtensionPrompt> | undefined; }
                catch (error) { return fail(error); }
            } else if (args.ok && typeof args.value !== 'boolean') throw invalid('A browser prompt filter must acknowledge a boolean.');
            callbacks.delete(callbackId);
            callback.detach();
            acknowledgements.set(callbackId, fingerprint);
            if (args.ok) callback.resolve(callback.value.kind === 'barrier' ? extensionPrompts : args.value === true);
            else callback.reject(conflict('A browser prompt callback rejected. No provider replay was performed.'));
            return { accepted: true };
        }
        if (operation === 'generation.prompts.register' || operation === 'generation.prompts.remove' || operation === 'generation.prompts.release') return mutate(operation, args);
        throw new ApiError(422, 'unsupported', 'Unknown browser prompt operation.');
    }
    function dispose(): void {
        if (disposed) return;
        disposed = true;
        signal.removeEventListener('abort', dispose);
        removeCollector();
        bridge.dispose();
        for (const callback of callbacks.values()) {
            callback.detach();
            callback.reject(conflict('The browser prompt owner was destroyed or revoked.'));
        }
        callbacks.clear();
        registrations.clear();
        acknowledgements.clear();
        receipts.clear();
    }
    signal.addEventListener('abort', dispose, { once: true });
    if (signal.aborted) dispose();
    return { dispatch, dispose };
}
