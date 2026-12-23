import { AsyncLocalStorage } from 'node:async_hooks';
import { types } from 'node:util';
import { ApiError } from './contract.js';
import { MAX_CLIENT_TOOL_ROUNDS, claimClientToolBatch, claimClientToolCall, clientToolCatalogDigest, submitClientToolCallResult } from './client-tools.js';
import { shouldStopGeneration, type GenerationRecord } from './generation-store.js';
import { createNativeFunctionToolRegistry, type NativeFunctionTool, type RegisteredFunctionTool } from './tavern-helper-function-tools.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { saveNativeToolInvocations } from './tavern-helper-chat-api.js';
import { createNativeDisplayApi } from './tavern-helper-display.js';

type Owner = { assertActive(): void };
type SourceOwner = Owner & { own(dispose: () => void): unknown };
type Source = { owner: SourceOwner; epoch: number; disposed: boolean };
type Registration = { source: Source };
type Binding = { record: GenerationRecord; assertCurrent(): void; tools: Map<string, RegisteredFunctionTool>; catalogRevision: string };
type Invocation = { signal?: AbortSignal; depth: number; active: boolean; parent?: Invocation; binding?: Binding };
type ExecutionInput = { expectedRevision: string; catalogRevision: string; executionId: string; callId: string; attemptId: string };
const EXECUTION_FIELDS = ['expectedRevision', 'catalogRevision', 'executionId', 'callId', 'attemptId'];
const conflict = () => new ApiError(409, 'conflict', 'Native function tool ownership or catalog changed. Inspect the retained attempt before acting again.');

function executionInput(value: unknown): ExecutionInput {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Reflect.ownKeys(value).length !== EXECUTION_FIELDS.length
        || EXECUTION_FIELDS.some(key => {
            const field = Object.getOwnPropertyDescriptor(value, key);
            return !field || !field.enumerable || !('value' in field) || typeof field.value !== 'string';
        })) {
        throw new ApiError(400, 'validation', 'Native tool execution requires exactly expectedRevision, catalogRevision, executionId, callId and attemptId.');
    }
    return { ...value } as ExecutionInput;
}

function freezeJson<T>(value: T): T {
    if (value && typeof value === 'object') {
        for (const child of Object.values(value)) freezeJson(child);
        Object.freeze(value);
    }
    return value;
}

function sourceError(error: unknown): string {
    const message = types.isNativeError(error) ? error.message : String(error);
    // Bound UTF-8, not UTF-16, and never include a stack trace.
    return Buffer.from(message.slice(0, 4096)).subarray(0, 4096).toString('utf8').replace(/\uFFFD$/, '');
}

/** Process-local source callbacks; catalog admission never authorizes their execution. */
export class NativeHelperFunctionTools {
    private registry: ReturnType<typeof createNativeFunctionToolRegistry>;
    private readonly registrations = new Map<string, Registration>();
    private readonly bindings = new Map<string, Binding>();
    private epoch = 0;
    private readonly invocation = new AsyncLocalStorage<Invocation>();

    constructor(private readonly getToolSettings?: Parameters<typeof createNativeFunctionToolRegistry>[1]) {
        this.registry = createNativeFunctionToolRegistry(MAX_CLIENT_TOOL_ROUNDS, getToolSettings, types.isNativeError, () => this.recursionLimit());
    }

    bind(owner: SourceOwner, host?: NativeHelperHost, initToolSlashCommands?: () => void) {
        owner.assertActive();
        const source: Source = { owner, epoch: this.epoch, disposed: false };
        const assertActive = () => this.assertSource(source);
        let display: ReturnType<typeof createNativeDisplayApi> | undefined;
        const progress = new Set<() => void>();
        owner.own(() => {
            source.disposed = true;
            display?.dispose();
            for (const close of progress) close();
            progress.clear();
            for (const [name, registration] of this.registrations) {
                if (registration.source !== source) continue;
                this.registry.unregister(name);
                this.registrations.delete(name);
            }
        });
        const methods = {
            registerFunctionTool: (value: unknown, legacyDescription?: unknown, legacyParameters?: unknown, legacyAction?: unknown): void => {
                assertActive();
                if (typeof value !== 'object') value = { name: value, description: legacyDescription, parameters: legacyParameters, action: legacyAction };
                // Validate the original object before reading/spreading it or installing guards.
                const validation = createNativeFunctionToolRegistry();
                validation.register(value);
                const tool = value as NativeFunctionTool;
                const { action, formatMessage, shouldRegister } = tool;
                this.registry.register({
                    ...tool,
                    action: async (args: Record<string, unknown>) => {
                        assertActive();
                        const result = await action(args);
                        assertActive();
                        return result;
                    },
                    ...(typeof formatMessage === 'function' ? { formatMessage: async (args: Record<string, unknown>) => {
                        assertActive();
                        const result = await formatMessage(args);
                        assertActive();
                        return result;
                    } } : {}),
                    ...(typeof shouldRegister === 'function' ? { shouldRegister: async () => {
                        assertActive();
                        const result = await shouldRegister();
                        assertActive();
                        return result;
                    } } : {}),
                });
                this.registrations.set(tool.name, { source });
            },
            unregisterFunctionTool: (name: unknown): void => {
                assertActive();
                this.registry.unregister(name);
                this.registrations.delete(name as string);
            },
        };
        const thisTools = this;
        const ToolManager = Object.freeze({
            ...methods,
            get RECURSE_LIMIT() { assertActive(); return thisTools.registry.RECURSE_LIMIT; },
            set RECURSE_LIMIT(value: number) { assertActive(); thisTools.registry.setRecurseLimit(value); },
            initToolSlashCommands: (): void => {
                assertActive();
                if (!initToolSlashCommands) throw new ApiError(422, 'unsupported', 'Tool Slash command initialization requires a live native script Slash owner.');
                initToolSlashCommands();
            },
            showToolCallError: async (errors: Error[]): Promise<void> => {
                assertActive();
                if (!host) throw new ApiError(422, 'unsupported', 'Native tool errors require a selected authenticated chat and connected display.');
                if (!Array.isArray(errors) || errors.length > 128) throw new ApiError(400, 'validation', 'Tool errors require at most 128 error records.');
                const toolErrorText = (error: unknown): string => {
                    if (error instanceof Error) return `${error.cause ?? error.name}: ${error.message}`;
                    if (error && typeof error === 'object') {
                        const name = 'cause' in error && error.cause !== undefined ? error.cause : 'name' in error ? error.name : undefined;
                        const message = 'message' in error ? error.message : undefined;
                        if (name !== undefined || message !== undefined) return `${name}: ${message}`;
                    }
                    return String(error);
                };
                const text = errors.map(toolErrorText).join('\n');
                if (text.length > 65_536) throw new ApiError(400, 'validation', 'Tool error details exceed 65536 UTF-16 code units.');
                display ??= createNativeDisplayApi({ ...host, assertActive: () => { assertActive(); host.assertActive(); } });
                const status = display.api.nativeDisplay.getSurface();
                if (!status.connected) throw new ApiError(409, 'conflict', 'Native tool errors require a connected native display surface.');
                await display.api.nativeDisplay.showToast(status.handle, 'An error occurred while invoking function tools. Click Show details for more details.', 'text', 'Tool Calling', 'error', { title: 'Tool Calling Errors', text });
                assertActive();
            },
            saveFunctionToolInvocations: async (input: unknown): Promise<void> => {
                if (!Array.isArray(input) || input.length === 0) return;
                assertActive();
                if (!host) throw new ApiError(422, 'unsupported', 'Native tool invocation persistence requires a selected authenticated chat.');
                await this.withInvocation(undefined, () => saveNativeToolInvocations({ ...host, assertActive: () => {
                    assertActive(); this.assertInvocation(); host.assertActive();
                } }, input), null);
                assertActive();
            },
            get tools() {
                return thisTools.registry.toolDefinitions({
                    assertActive: () => { assertActive(); thisTools.assertInvocation(); },
                    run: operation => thisTools.withInvocation(undefined, operation, null),
                });
            },
            isToolCallingSupported: (settings: Record<string, any> | null = null, model: string | null = null): boolean => { assertActive(); return this.registry.isToolCallingSupported(settings, model); },
            canPerformToolCalls: (type: string, settings: Record<string, any> | null = null, model: string | null = null): boolean => { assertActive(); return this.registry.canPerformToolCalls(type, settings, model); },
            getDisplayName: (name: string): string => { assertActive(); return this.registry.getDisplayName(name); },
            isStealthTool: (name: string): boolean => { assertActive(); return this.registry.isStealthTool(name); },
            hasToolCalls: (data: unknown): boolean => { assertActive(); return this.registry.hasToolCalls(data); },
            parseToolCalls: (toolCalls: any[][], parsed: unknown, toolSignatures: Record<string, unknown> = {}): void => { assertActive(); this.registry.parseToolCalls(toolCalls, parsed, toolSignatures); },
            registerFunctionToolsOpenAI: async (data: { tools?: unknown; tool_choice?: unknown }): Promise<void> => {
                assertActive();
                const prepared: { tools?: unknown; tool_choice?: unknown } = {};
                await this.withInvocation(undefined, () => this.registry.registerFunctionToolsOpenAI(prepared, { assertActive }), null);
                assertActive();
                Object.assign(data, prepared);
            },
            formatToolCallMessage: async (name: string, parameters: unknown): Promise<string | null | void> => {
                assertActive();
                // Presentation cannot borrow an approved action's generation lease.
                const result = await this.withInvocation(undefined, () => this.registry.formatToolCallMessage(name, parameters), null);
                assertActive();
                return result;
            },
            invokeFunctionTool: async (name: string, parameters: unknown): Promise<string | Error | undefined> => {
                assertActive();
                // Explicit script invocation is not approval of a provider batch.
                const result = await this.withInvocation(undefined, async () => {
                    const value = await this.registry.invokeFunctionTool(name, parameters);
                    this.assertInvocation();
                    return value;
                }, null);
                assertActive();
                return result;
            },
            invokeFunctionTools: async (data: unknown, options?: { reasoningText?: string | null }) => {
                assertActive();
                const result = await this.withInvocation(undefined, () => this.registry.invokeFunctionTools(data, options, {
                    assertActive: () => { assertActive(); this.assertInvocation(); },
                    begin: async message => {
                        if (!host) throw new ApiError(422, 'unsupported', 'Native tool progress requires a selected authenticated chat and connected display.');
                        const run = AsyncLocalStorage.snapshot();
                        const guard = () => run(() => { assertActive(); this.assertInvocation(); host.assertActive(); });
                        const notice = createNativeDisplayApi({ ...host, assertActive: guard });
                        const signal = this.signal();
                        const close = () => { progress.delete(close); signal?.removeEventListener('abort', close); notice.dispose(); };
                        progress.add(close);
                        signal?.addEventListener('abort', close, { once: true });
                        try {
                            guard();
                            const status = notice.api.nativeDisplay.getSurface();
                            if (!status.connected) throw new ApiError(409, 'conflict', 'Native tool progress requires a connected native display surface.');
                            await notice.api.nativeDisplay.showToast(status.handle, message, 'text', 'Tool Calling', 'info', undefined, true);
                            guard();
                            return close;
                        } catch (error) { close(); throw error; }
                    },
                }), null);
                assertActive();
                return result;
            },
        });
        return { ...methods, ToolManager, isToolCallingSupported: ToolManager.isToolCallingSupported, canPerformToolCalls: ToolManager.canPerformToolCalls };
    }

    async snapshot(owner: Owner) {
        owner.assertActive();
        const epoch = this.epoch;
        const registrations = new Map(this.registrations);
        let disposed = false;
        let binding: Binding | undefined;
        const assertCurrent = () => {
            owner.assertActive();
            if (disposed || epoch !== this.epoch || registrations.size !== this.registrations.size) throw conflict();
            for (const [name, registration] of registrations) {
                if (this.registrations.get(name) !== registration) throw conflict();
                this.assertSource(registration.source);
            }
        };
        assertCurrent();
        // Eligibility may run during a nested generation, but never borrows its caller's chat lease.
        const registered = await this.withInvocation(undefined, () => this.registry.snapshot({ assertActive: assertCurrent }), null);
        assertCurrent();
        if (!registered.length) return undefined;
        const tools = freezeJson(registered.map(tool => tool.definition));
        const metadata: Record<string, { displayName: string; stealth: boolean }> = Object.create(null);
        for (const tool of registered) metadata[tool.definition.function.name] = { displayName: tool.displayName || tool.definition.function.name, stealth: tool.stealth };
        freezeJson(metadata);
        const catalogRevision = clientToolCatalogDigest(tools);
        return {
            tools,
            metadata,
            assertCurrent,
            onAdmission: (record: GenerationRecord): void => {
                assertCurrent();
                if (binding && binding.record !== record) throw conflict();
                binding ??= { record, catalogRevision, tools: new Map(registered.map(tool => [tool.definition.function.name, tool])), assertCurrent: () => {
                    assertCurrent();
                    if (this.bindings.get(record.requestId) !== binding) throw conflict();
                } };
                this.bindings.set(record.requestId, binding);
            },
            dispose: (): void => {
                disposed = true;
                if (binding && this.bindings.get(binding.record.requestId) === binding) this.bindings.delete(binding.record.requestId);
            },
        };
    }

    list(owner: Owner) {
        owner.assertActive();
        return this.registry.list();
    }

    async invoke(owner: Owner, name: unknown, parameters: unknown, signal?: AbortSignal): Promise<string> {
        owner.assertActive();
        const result = await this.withInvocation(signal, () => this.registry.invoke(name, parameters));
        owner.assertActive();
        return result;
    }

    signal(): AbortSignal | undefined { return this.invocation.getStore()?.signal; }

    /** Host operations may use a generation lease only during its approved callback. */
    assertInvocation(): void {
        const current = this.invocation.getStore();
        for (let frame = current; frame; frame = frame.parent) {
            if (!frame.active || frame.signal?.aborted) throw conflict();
            const binding = frame.binding;
            if (binding) {
                binding.assertCurrent();
                if (shouldStopGeneration(binding.record) || !binding.record.workerActive) throw conflict();
            }
        }
    }

    generationOwner(): GenerationRecord | undefined {
        this.assertInvocation();
        return this.invocation.getStore()?.binding?.record;
    }

    private async withInvocation<T>(signal: AbortSignal | undefined, operation: () => Promise<T>, binding?: Binding | null): Promise<T> {
        this.assertInvocation();
        const previous = this.invocation.getStore();
        signal ??= previous?.signal;
        const depth = (previous?.depth ?? 0) + 1;
        if (signal?.aborted) throw conflict();
        if (depth > 64) throw new ApiError(422, 'validation', 'Native function tool invocation depth exceeded.');
        const frame: Invocation = { signal, depth, active: true, parent: previous, binding: binding === null ? undefined : binding ?? previous?.binding };
        try {
            return await this.invocation.run(frame, operation);
        } finally {
            frame.active = false;
        }
    }

    async execute(requestId: string, batchId: string, value: unknown) {
        const input = executionInput(value);
        const binding = this.bindings.get(requestId);
        if (!binding) throw new ApiError(409, 'conflict', 'No live native function tool executor is bound to this generation.');
        const { record } = binding;
        const assertCurrent = () => {
            binding.assertCurrent();
            if (record.controller.signal.aborted || shouldStopGeneration(record) || !record.workerActive) throw conflict();
        };
        binding.assertCurrent();
        // Eligibility belongs to the admitted immutable snapshot, not each execution.
        const current = this.registry.list().filter(tool => binding.tools.has(tool.function.name));
        const currentDigest = clientToolCatalogDigest(current);
        if (currentDigest !== binding.catalogRevision || input.catalogRevision !== currentDigest) throw conflict();
        const batch = record.toolBatches?.find((item: { id: string }) => item.id === batchId);
        const call = batch?.calls.find((item: { id: string; name: string; arguments: string }) => item.id === input.callId);
        const tool = call && binding.tools.get(call.name);
        if (!tool) throw new ApiError(404, 'not_found', 'Native function tool call not found in this batch.');
        // Claims and their persistence are synchronous. No lock spans source callbacks.
        claimClientToolBatch(record, batchId, input);
        const admission = claimClientToolCall(record, batchId, input);
        if (!admission.dispatchAuthorized) return { batch: admission.batch, idempotent: admission.idempotent, dispatchAuthorized: false, executed: false };
        assertCurrent();
        let result: string;
        let displayMessage: string | undefined;
        let isError = false;
        try {
            // A private captured registry supplies the shared JSON argument and output validation.
            // Never invoke the mutable runtime registry, or accept caller-supplied arguments.
            const invocation = createNativeFunctionToolRegistry();
            invocation.register({ ...tool.definition.function, action: async (args: Record<string, unknown>) => {
                assertCurrent();
                try {
                    const message = tool.formatMessage ? await this.withInvocation(undefined, () => Promise.resolve(tool.formatMessage!(JSON.parse(call.arguments)))) : `Invoking tool: ${tool.displayName}`;
                    if (typeof message !== 'string' || Buffer.byteLength(message) > 4096) throw new TypeError('Function tool formatMessage must return text within 4096 bytes.');
                    displayMessage = message;
                } catch {
                    displayMessage = `Invoking tool: ${tool.definition.function.name}`;
                }
                assertCurrent();
                return await this.withInvocation(undefined, () => Promise.resolve(tool.action(args)));
            } });
            if (typeof call.arguments !== 'string') throw new TypeError('Function tool arguments must be a JSON object.');
            result = await this.withInvocation(record.controller.signal, () => invocation.invoke(call.name, JSON.parse(call.arguments)), binding);
        } catch (error) {
            result = sourceError(error);
            displayMessage = undefined;
            isError = true;
        }
        // Revocation/cancellation is not a tool failure receipt and must never publish one.
        assertCurrent();
        const receipt = submitClientToolCallResult(record, batchId, { ...input, result, isError, ...(displayMessage === undefined ? {} : { displayMessage }) });
        return { batch: receipt.batch, idempotent: receipt.idempotent, dispatchAuthorized: false, executed: true };
    }

    clear(): void {
        this.epoch++;
        this.registrations.clear();
        this.bindings.clear();
        this.registry = createNativeFunctionToolRegistry(MAX_CLIENT_TOOL_ROUNDS, this.getToolSettings, types.isNativeError, () => this.recursionLimit());
    }

    private recursionLimit(): number {
        try {
            const value = this.getToolSettings?.().settings.tool_call_recurse_limit;
            return Number.isSafeInteger(value) && value >= 1 && value <= 50 ? value : MAX_CLIENT_TOOL_ROUNDS;
        } catch {
            return MAX_CLIENT_TOOL_ROUNDS;
        }
    }

    private assertSource(source: Source): void {
        if (source.disposed || source.epoch !== this.epoch) throw conflict();
        source.owner.assertActive();
    }
}
