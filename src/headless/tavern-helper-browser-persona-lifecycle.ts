import crypto from 'node:crypto';
import { ApiError, requireObject } from './contract.js';
import { admitBrowserExecutionOperation, assertBrowserExecutionOwner, finishBrowserExecutionOperation, type BrowserExecutionOperationReceipt, type BrowserExecutionOwnerIdentity } from './tavern-helper-browser-owner.js';
import type { HeadlessSession } from './session.js';
import type { SourcePersonaLifecycleInspection } from './source-persona-lifecycle.js';

type Data = Record<string, unknown>;
type Decision = { choiceId?: string | null; removeConnections?: boolean };
type Inspection = { inspection: SourcePersonaLifecycleInspection; catalog: unknown; avatarImages: Record<string, string | null> };
type Host = {
    session: HeadlessSession;
    identity: BrowserExecutionOwnerIdentity;
    signal: AbortSignal;
    assertActive(): void;
    inspect(explicitId?: string): Promise<Inspection>;
    validateCharacter(character: Data): void;
    apply(inspection: SourcePersonaLifecycleInspection, decision: Decision, emit: (event: string, args: unknown[], context?: Data) => Promise<void>, signal: AbortSignal, explicitId?: string): Promise<Data>;
};
type Callback = { id: string; event: string; args: unknown[]; context?: Data; resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };
type Invocation = { id: string; automatic: boolean; controller: AbortController; callback?: Callback; sequence: number; acknowledged: Map<string, string>; result?: Data; error?: { code: string; message: string }; settled: boolean };
export const BROWSER_PERSONA_LIFECYCLE_OPERATIONS: Record<string, true> = Object.fromEntries([
    ...['inspect', 'release', 'start', 'poll', 'ack', 'cancel'].map(name => [`personas.auto.${name}`, true]),
    ...['start', 'poll', 'ack', 'cancel'].map(name => [`personas.select.${name}`, true]),
]);
const invalid = (message: string) => new ApiError(400, 'validation', message);
const conflict = (message: string) => new ApiError(409, 'conflict', message);
const keys = (value: Data, allowed: string[]) => { if (Object.keys(value).some(key => !allowed.includes(key))) throw invalid('Unexpected automatic Persona lifecycle argument.'); };
const id = (value: unknown): string => { if (typeof value !== 'string' || !/^[a-f0-9-]{36}$/.test(value)) throw invalid('An opaque automatic Persona lifecycle identity is required.'); return value; };

/** Owner-local, one-use decisions and awaited source hooks; no implicit retry after publication. */
export function createBrowserPersonaLifecycle(host: Host) {
    const bindings = new Map<string, Inspection>();
    const invocations = new Map<string, Invocation>();
    let active: Invocation | undefined;
    const assertActive = (observationOnly = false, automatic = true) => {
        assertBrowserExecutionOwner(host.session, host.identity, 'data');
        if (automatic) assertBrowserExecutionOwner(host.session, host.identity, 'persona-auto');
        host.assertActive();
        if (!observationOnly && host.signal.aborted) throw conflict('The Persona lifecycle owner has stopped. Inspect state; do not replay it.');
    };
    const cancel = (invocation: Invocation, reason: string) => {
        if (invocation.settled || invocation.controller.signal.aborted) return false;
        invocation.controller.abort();
        if (invocation.callback) {
            clearTimeout(invocation.callback.timer);
            invocation.callback.reject(conflict(reason));
            invocation.callback = undefined;
        }
        return true;
    };
    host.signal.addEventListener('abort', () => {
        bindings.clear();
        for (const invocation of invocations.values()) cancel(invocation, 'The automatic Persona lifecycle realm was destroyed. Inspect state; do not replay it.');
    }, { once: true });
    const observation = (invocation: Invocation): Data => invocation.settled
        ? { invocationId: invocation.id, state: 'done', ...(invocation.error ? { error: invocation.error } : { result: invocation.result }) }
        : { invocationId: invocation.id, state: 'pending', ...(invocation.callback ? { callback: { callbackId: invocation.callback.id, event: invocation.callback.event, args: invocation.callback.args, context: invocation.callback.context } } : {}) };
    const run = async (invocation: Invocation, binding: Inspection, decision: Decision, explicitId?: string) => {
        const assertInvocation = () => assertActive(false, invocation.automatic);
        const emit = async (event: string, args: unknown[], context?: Data) => {
            assertInvocation();
            if (invocation.controller.signal.aborted) throw conflict('Automatic Persona lifecycle cancelled.');
            if (event === 'message_received' || event === 'character_message_rendered') {
                assertBrowserExecutionOwner(host.session, host.identity, 'live-chat');
            } else if (event !== 'persona_created' && event !== 'character_first_message_selected' && event !== 'character_edited') throw invalid('Unexpected automatic Persona lifecycle source event.');
            // Up to 32 members, each with selection, receive and render barriers.
            if (invocation.callback || ++invocation.sequence > 96) throw invalid('Automatic Persona lifecycle hook limit exceeded.');
            const encoded = JSON.stringify(args);
            if (Buffer.byteLength(encoded) > 4 * 1024 * 1024) throw new ApiError(413, 'validation', 'Automatic Persona lifecycle hook exceeds 4 MiB.');
            await new Promise<void>((resolve, reject) => {
                const callback: Callback = { id: crypto.randomUUID(), event, args: JSON.parse(encoded), context, resolve, reject,
                    timer: setTimeout(() => { cancel(invocation, 'Automatic Persona lifecycle hook expired. Inspect state; do not replay it.'); }, 30_000) };
                invocation.callback = callback;
            });
            assertInvocation();
            if (invocation.controller.signal.aborted) throw conflict('Automatic Persona lifecycle cancelled.');
            const original = args[0];
            if (event === 'character_first_message_selected' && original && typeof original === 'object') {
                const changed = invocation.acknowledged.get(`result:${invocation.sequence}`);
                if (changed) {
                    const result = JSON.parse(changed), character = (original as Data).character;
                    if (result.character && character && typeof character === 'object') Object.assign(character, result.character);
                    Object.assign(original, { input: result.input, output: result.output });
                }
            } else if (event === 'character_edited' && original && typeof original === 'object') {
                const changed = invocation.acknowledged.get(`result:${invocation.sequence}`);
                const detail = (original as Data).detail as Data;
                if (changed) Object.assign(detail.character as Data, JSON.parse(changed).character);
            }
        };
        try {
            invocation.result = await host.apply(binding.inspection, decision, emit, invocation.controller.signal, explicitId);
        } catch (error) {
            invocation.error = error instanceof ApiError ? { code: error.code, message: error.message }
                : { code: 'unknown', message: 'Automatic Persona selection failed or its publication is uncertain. Inspect Personas and the conversation; do not replay it.' };
        } finally {
            invocation.settled = true;
            if (invocation.callback) { clearTimeout(invocation.callback.timer); invocation.callback.reject(conflict('Automatic Persona lifecycle settled.')); invocation.callback = undefined; }
            if (active === invocation) active = undefined;
        }
    };
    const execute = async (operation: string, args: Data): Promise<Data> => {
        const automatic = operation.startsWith('personas.auto.'), action = operation.slice(operation.lastIndexOf('.') + 1);
        if (!automatic && action === 'start') {
            keys(args, ['id', 'expectedRevision']);
            if (typeof args.id !== 'string' || !args.id || args.id.length > 256 || typeof args.expectedRevision !== 'string') throw invalid('Explicit Persona selection requires an inspected ID and revision.');
            if (active || invocations.size >= 8) throw conflict('Persona lifecycle admission is full.');
            const binding = await host.inspect(args.id);
            assertActive(false, false);
            if (active || invocations.size >= 8) throw conflict('Persona lifecycle admission is full.');
            if (requireObject(binding.catalog, 'Persona catalog').revision !== args.expectedRevision) throw conflict('Persona settings changed before explicit selection. Inspect them again.');
            const invocation: Invocation = { id: crypto.randomUUID(), automatic: false, controller: new AbortController(), sequence: 0, acknowledged: new Map(), settled: false };
            invocations.set(invocation.id, invocation); active = invocation;
            void run(invocation, binding, {}, args.id);
            return observation(invocation);
        }
        if (operation === 'personas.auto.inspect') {
            keys(args, []);
            if (active) throw conflict('An automatic Persona publication is already active.');
            if (bindings.size >= 8) throw invalid('Automatic Persona decision binding budget exceeded.');
            const value = await host.inspect(); assertActive();
            const bindingId = crypto.randomUUID(); bindings.set(bindingId, value);
            return { bindingId, ...value };
        }
        if (operation === 'personas.auto.release') {
            keys(args, ['bindingId']); bindings.delete(id(args.bindingId)); return { released: true };
        }
        if (operation === 'personas.auto.start') {
            keys(args, ['bindingId', 'choiceId', 'removeConnections']);
            const bindingId = id(args.bindingId), binding = bindings.get(bindingId);
            if (!binding) throw conflict('The automatic Persona decision was consumed or is unavailable. Inspect it again; do not replay a save.');
            if (active || invocations.size >= 8) throw conflict('Automatic Persona lifecycle admission is full.');
            if (Object.hasOwn(args, 'choiceId') && args.choiceId !== null && typeof args.choiceId !== 'string') throw invalid('Persona choice must be a candidate ID or null.');
            if (Object.hasOwn(args, 'removeConnections') && typeof args.removeConnections !== 'boolean') throw invalid('Connection removal must be explicit.');
            const decision: Decision = { ...(Object.hasOwn(args, 'choiceId') ? { choiceId: args.choiceId as string | null } : {}), ...(Object.hasOwn(args, 'removeConnections') ? { removeConnections: args.removeConnections as boolean } : {}) };
            bindings.delete(bindingId);
            const invocation: Invocation = { id: crypto.randomUUID(), automatic: true, controller: new AbortController(), sequence: 0, acknowledged: new Map(), settled: false };
            invocations.set(invocation.id, invocation); active = invocation;
            void run(invocation, binding, decision);
            return observation(invocation);
        }
        keys(args, action === 'ack' ? ['invocationId', 'callbackId', 'result', 'error'] : ['invocationId']);
        const invocation = invocations.get(id(args.invocationId));
        if (!invocation || invocation.automatic !== automatic) throw conflict('Persona lifecycle invocation is unavailable for this operation. Inspect native state.');
        if (action === 'poll') return observation(invocation);
        if (action === 'cancel') return { invocationId: invocation.id, cancelled: cancel(invocation, 'Persona lifecycle cancelled. Inspect native state; do not replay it.') };
        const callbackId = id(args.callbackId), fingerprint = JSON.stringify([args.result, args.error]);
        if (invocation.acknowledged.has(callbackId)) {
            if (invocation.acknowledged.get(callbackId) !== fingerprint) throw conflict('Conflicting automatic Persona hook acknowledgement.');
            return { acknowledged: true };
        }
        const callback = invocation.callback;
        if (!callback || callback.id !== callbackId) throw conflict('Automatic Persona hook is no longer pending.');
        if (args.error !== undefined && (typeof args.error !== 'string' || args.error.length > 4096)) throw invalid('A bounded source hook failure is required.');
        if (args.error !== undefined && args.result !== undefined) throw invalid('A source hook cannot acknowledge both a result and a failure.');
        if (args.result !== undefined) {
            const edited = callback.event === 'character_edited';
            if (!edited && callback.event !== 'character_first_message_selected') throw invalid('Unexpected automatic Persona hook result.');
            const result = requireObject(args.result, 'Persona source hook result');
            keys(result, edited ? ['character'] : ['input', 'output', 'character']);
            if (edited && result.character === undefined) throw invalid('Character-edited hook requires its character snapshot.');
            if (result.character !== undefined) {
                const character = requireObject(result.character, 'Persona hook character');
                if (typeof character.name !== 'string' || character.name.length > 65536 || typeof character.avatar !== 'string' || character.avatar.length > 256) throw invalid('First-message character name and avatar must be bounded text.');
                host.validateCharacter(character);
            }
            if (!edited) {
                if (Object.hasOwn(result, 'input') && (typeof result.input !== 'string' || result.input.length > 1_048_576)) throw invalid('First-message input must be bounded text when present.');
                if (typeof result.output !== 'string' || result.output.length > 1_048_576) throw invalid('First-message output must be bounded text.');
            }
            if (Buffer.byteLength(JSON.stringify(result)) > 4 * 1024 * 1024) throw new ApiError(413, 'validation', 'Persona source hook result exceeds 4 MiB.');
            invocation.acknowledged.set(`result:${invocation.sequence}`, JSON.stringify(result));
        }
        invocation.acknowledged.set(callbackId, fingerprint);
        clearTimeout(callback.timer); invocation.callback = undefined;
        if (args.error !== undefined) callback.reject(conflict(`Source automatic Persona hook failed: ${args.error}`));
        else callback.resolve();
        return { acknowledged: true };
    };
    return {
        isMutating: () => active !== undefined,
        async dispatch(operation: string, value: unknown, requestId: string): Promise<BrowserExecutionOperationReceipt> {
            assertActive(operation.endsWith('.poll') || operation.endsWith('.cancel'), operation.startsWith('personas.auto.'));
            if (!Object.hasOwn(BROWSER_PERSONA_LIFECYCLE_OPERATIONS, operation)) throw invalid('Unsupported automatic Persona operation.');
            const args = requireObject(value, 'Automatic Persona operation');
            const admitted = admitBrowserExecutionOperation(host.session, host.identity, { requestId, operation, args });
            if (!admitted.dispatchAuthorized) return admitted;
            let result: Data;
            try { result = await execute(operation, args); } catch (error) {
                const failure = error instanceof ApiError ? { code: error.code, message: error.message } : { code: 'unknown', message: 'Automatic Persona lifecycle outcome is uncertain. Inspect state; do not replay it.' };
                return finishBrowserExecutionOperation(host.session, host.identity, { requestId, error: failure });
            }
            return finishBrowserExecutionOperation(host.session, host.identity, { requestId, result });
        },
    };
}
