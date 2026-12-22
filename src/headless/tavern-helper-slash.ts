import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ApiError, requireObject } from './contract.js';
import {
    executeNativeSlash,
    SlashCommand,
    SlashCommandAbortController,
    SlashCommandArgument,
    parseNativeSlash,
    SlashCommandClosure,
    SlashCommandEnumValue,
    SlashCommandExecutionError,
    SlashCommandLimitError,
    SlashCommandNamedArgument,
    SlashCommandParserError,
    SlashCommandRegistry,
    SlashCommandScope,
    SlashCommandDebugController,
    type NativeSlashOptions,
    type SlashCommandClosureResult,
} from './slash-runtime/index.js';
import { isEndpointTarget, registerNativeSlashCommands } from './slash-native-commands.js';
import { nativeHelpText, type HelpTopic } from './slash-help.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { createNativeDisplayApi } from './tavern-helper-display.js';
import { createNativeLoader } from './tavern-helper-loader.js';
import { createNativeQuickReplyExecutor } from './tavern-helper-quick-reply-execution.js';
import type { NativeQuickReplyAutomaticOccurrence } from './tavern-helper-quick-replies.js';

const INPUT_LIMIT = 262_144;
const OUTPUT_LIMIT = 1_048_576;
const RETAINED_CHARACTERS = 8 * OUTPUT_LIMIT;
const MAX_RECORDS = 128;
const MAX_ACTIVE = 4;
const SOURCE_LIMITS = { maxInputLength: INPUT_LIMIT, maxOutputLength: OUTPUT_LIMIT };
const MAX_DEFERRED = 16;
const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

type SlashStatus = 'running' | 'cancelling' | 'done' | 'error' | 'cancelled';
type NativeSlashDiagnostic =
    | { kind: 'parser'; index: number; line: number; column: number }
    | { kind: 'command'; commandName: string; index: number; line: number; column: number; start: number; end: number }
    | { kind: 'limit' };
export type NativeSlashDebugFrame = { commandName: string; start: number; end: number };
export type NativeSlashDebugState = { status: 'running' | 'paused' | 'finished'; pauseId: number; frames: NativeSlashDebugFrame[] };
export type NativeSlashSnapshot = {
    instanceId: string;
    commandId: string;
    status: SlashStatus;
    startedAt: number;
    finishedAt?: number;
    effectsMayBePartial: boolean;
    debug?: NativeSlashDebugState;
    result?: SlashCommandClosureResult;
    error?: { code: 'execution'; message: string; diagnostic?: NativeSlashDiagnostic };
};
type Execution = { snapshot: NativeSlashSnapshot; fingerprint: string; controller: AbortController; debugController?: SlashCommandDebugController };
type ExecutionOptions = Pick<NativeSlashOptions, 'scope' | 'source' | 'parserFlags' | 'onProgress' | 'abortController' | 'debugController' | 'handleParserErrors' | 'handleExecutionErrors'>;

function slashFailure(error: unknown): NonNullable<NativeSlashSnapshot['error']> {
    let diagnostic: NativeSlashDiagnostic | undefined;
    if (error instanceof SlashCommandParserError) {
        diagnostic = { kind: 'parser', index: error.index, line: error.line, column: error.column };
    } else if (error instanceof SlashCommandExecutionError) {
        diagnostic = {
            kind: 'command', commandName: error.commandName.slice(0, 128), index: error.index,
            line: error.line, column: error.column, start: error.start, end: error.end,
        };
    } else if (error instanceof SlashCommandLimitError) {
        diagnostic = { kind: 'limit' };
    }
    const message = (error instanceof Error ? error.message : String(error)) || 'Native Slash execution failed.';
    return { code: 'execution', message: message.slice(0, 4096), ...(diagnostic ? { diagnostic } : {}) };
}


function commandText(value: unknown, allowWhitespace = false) {
    if (typeof value !== 'string' || (allowWhitespace ? !value.length : !value.trim()) || value.length > INPUT_LIMIT || value.includes('\u0000')) {
        throw new ApiError(400, 'validation', `command must be nonempty text of at most ${INPUT_LIMIT} characters without NUL.`);
    }
    return value;
}
function commandIdentifier(value: unknown) {
    if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new ApiError(400, 'validation', 'commandId must be 1..128 letters, digits, dots, underscores or hyphens, beginning with a letter or digit.');
    return value;
}
function connectionApproval(value: unknown) {
    if (value === undefined) return undefined;
    const input = requireObject(value, 'Slash connection approval');
    const { selector, target, expectedActiveRevision } = input;
    if (Object.keys(input).some(key => !['selector', 'target', 'expectedActiveRevision', 'confirm'].includes(key))
        || input.confirm !== true || (selector !== 'api' && selector !== 'model' && selector !== 'endpoint')
        || typeof target !== 'string' || !target || target.length > 8192 || target.trim() !== target || /[\0\r\n]/.test(target)
        || (selector === 'endpoint' && !isEndpointTarget(target))
        || typeof expectedActiveRevision !== 'string' || !/^[0-9a-f]{64}$/.test(expectedActiveRevision)) {
        throw new ApiError(400, 'validation', 'Connection approval requires one exact selector, target, active Chat Completion revision and confirm=true.');
    }
    return { selector, target, expectedActiveRevision } as const;
}

function parserFlags(value: unknown): Record<number, boolean> | undefined {
    if (value === undefined) return undefined;
    const flags = requireObject(value, 'Slash parser flags');
    if (Object.keys(flags).some(key => !['1', '2'].includes(key) || typeof flags[key] !== 'boolean')) {
        throw new ApiError(400, 'validation', 'parserFlags supports only boolean flags 1 (STRICT_ESCAPING) and 2 (REPLACE_GETVAR).');
    }
    return { ...flags } as Record<number, boolean>;
}

function isSlashCatalogScalar(value: unknown): value is string | number | boolean | null {
    return value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value);
}

function slashCatalogArgument(argument: SlashCommandArgument) {
    const enumValues: (string | number | boolean | null)[] = [];
    for (const { value } of argument.enumList) if (isSlashCatalogScalar(value)) enumValues.push(value);
    const hasDefaultValue = argument.defaultValue !== null && argument.defaultValue !== undefined;
    const safeDefault = hasDefaultValue && isSlashCatalogScalar(argument.defaultValue) ? { defaultValue: argument.defaultValue } : {};
    return {
        ...(argument instanceof SlashCommandNamedArgument ? { name: argument.name, aliases: [...argument.aliasList] } : {}),
        description: argument.description,
        typeList: [...argument.typeList],
        isRequired: argument.isRequired,
        acceptsMultiple: argument.acceptsMultiple,
        hasDefaultValue,
        ...safeDefault,
        enumValues,
        enumValuesComplete: enumValues.length === argument.enumList.length,
        hasEnumProvider: Boolean(argument.enumProvider),
        forceEnum: argument.forceEnum,
    };
}

/** One live script owns admissions. Its unrepeatable instance ID fences retries after reload/restart. */
export class NativeHelperSlash {
    private readonly registry = new SlashCommandRegistry();
    // Never put trusted HTTP consent in a script-visible argument, scope or shared host.
    private readonly approvals = new WeakMap<SlashCommandAbortController, NonNullable<ReturnType<typeof connectionApproval>>>();
    private readonly records = new Map<string, Execution>();
    private readonly active = new Set<AbortController>();
    private readonly executing = new AsyncLocalStorage<{ controller: AbortController; source?: SlashCommandAbortController }>();
    private readonly deferred = new Map<AbortController, { jobs: Set<Promise<void>>; error?: Error }>();
    private retainedCharacters = 0;
    private disposed = false;
    private readonly generationCommands?: ReadonlySet<SlashCommand>;
    private readonly toolCommands: readonly SlashCommand[];
    private readonly defaults: Record<number, boolean>;
    private readonly activeDebuggers = new WeakSet<SlashCommandDebugController>();
    private readonly views = new WeakMap<SlashCommand, SlashCommand>();
    private commandTable?: Record<string, SlashCommand>;
    private readonly macroNames?: () => string[];
    readonly loaders?: ReturnType<typeof createNativeLoader>;
    readonly SourceDebugger = class extends SlashCommandDebugController {};

    constructor(
        readonly instanceId: string,
        private readonly host: NativeHelperHost,
        api: Record<string, any>,
        private readonly substitute: (text: string) => string | Promise<string>,
        options: Parameters<typeof registerNativeSlashCommands>[3] = {},
    ) {
        const flags = host.session().settings.power_user?.stscript?.parser?.flags;
        this.defaults = { 1: flags?.[1] === true, 2: flags?.[2] === true };
        this.macroNames = options.macroNames;
        if (options.nativeComposer !== false) this.loaders = createNativeLoader(host);
        registerNativeSlashCommands(this.registry, host, api, {
            ...options,
            loader: this.loaders?.loader,
            takeConnectionApproval: (controller, selector, target) => {
                const approval = this.approvals.get(controller);
                this.approvals.delete(controller);
                if (approval?.selector === selector && approval.target === target) return approval.expectedActiveRevision;
            },
        });
        this.toolCommands = ['tools-list', 'tools-invoke', 'tools-register', 'tools-unregister'].map(name => this.registry.commands[name]);
        if (options.sourceGeneration && options.nativeComposer !== false) {
            this.generationCommands = new Set(['gen', 'genraw', 'sysgen', 'autobg', 'ask', 'trigger', 'continue', 'cont', 'regenerate', 'regen', 'impersonate'].map(name => this.registry.commands[name]));
        }
    }

    /** A suspended or deferred pipeline must not resume against another chat. */
    permitsChatChange(initiator: boolean): boolean {
        if (this.deferred.size) return false;
        const current = initiator && this.executing.getStore();
        if (!current) return this.active.size === 0;
        return this.active.size === 1 && this.active.has(current.controller)
            && !current.controller.signal.aborted && !current.source?.signal.aborted;
    }
    /** Timers inherit their invoking pipeline, including cancellation after scheduling. */
    assertInvocation() {
        const current = this.executing.getStore();
        if (current?.controller.signal.aborted || current?.source?.signal.aborted) throw new ApiError(409, 'conflict', 'The invoking Slash command was cancelled.');
    }
    /** Direct context methods invoked from a command share its cancellation, not other commands' lifetimes. */
    async withExecutionSignal<T>(operation: (signal?: AbortSignal) => Promise<T>): Promise<T> {
        const current = this.executing.getStore();
        if (!current) return operation();
        const { controller, source } = current;
        controller.signal.throwIfAborted();
        if (!source) return operation(controller.signal);
        const local = new AbortController();
        const cancel = () => local.abort(source.signal.reason);
        if (source.signal.aborted) throw new ApiError(409, 'conflict', 'The invoking Slash command was cancelled.');
        source.addEventListener('abort', cancel);
        try { return await operation(AbortSignal.any([controller.signal, local.signal])); }
        finally { source.removeEventListener('abort', cancel); }
    }

    initToolSlashCommands(): void {
        this.assertActive();
        for (const command of this.toolCommands) this.registry.addCommandObject(command);
    }

    private assertActive() {
        if (this.disposed) throw new ApiError(409, 'conflict', 'The native Slash owner stopped. Inspect the current script before issuing another command.');
        this.host.assertActive();
    }
    private assertInstance(value: unknown) {
        this.assertActive();
        if (value !== this.instanceId) throw new ApiError(409, 'conflict', 'The script instance changed. This Slash request was not replayed; inspect the current script.');
    }
    private available() {
        this.assertActive();
        if (this.active.size >= MAX_ACTIVE) throw new ApiError(409, 'conflict', 'This script already has four in-flight Slash executions. Observe or cancel them before executing more commands.');
    }
    private readonly commandView = (command: SlashCommand): SlashCommand => {
        const cached = this.views.get(command);
        if (cached) return cached;
        const metadata = (arg: SlashCommandArgument) => ({
            ...arg, enumProvider: null, defaultValue: typeof arg.defaultValue === 'string' ? arg.defaultValue : null,
            enumList: (arg.enumList ?? []).map(item => new SlashCommandEnumValue(item.value, item.description, item.type, item.typeIcon, null, null, item.makeSelectable)),
        });
        const view = SlashCommand.fromProps({
            name: command.name, aliases: [...(command.aliases ?? [])], helpString: command.helpString, returns: command.returns,
            rawQuotes: command.rawQuotes, splitUnnamedArgument: command.splitUnnamedArgument, splitUnnamedArgumentCount: command.splitUnnamedArgumentCount,
            namedArgumentList: (command.namedArgumentList ?? []).map(arg => SlashCommandNamedArgument.fromProps({ ...metadata(arg), name: arg.name, aliasList: arg.aliasList })),
            unnamedArgumentList: (command.unnamedArgumentList ?? []).map(arg => SlashCommandArgument.fromProps(metadata(arg))),
        });
        this.views.set(command, Object.freeze(view));
        return view;
    };
    helpText(topic: HelpTopic) {
        this.assertActive();
        return nativeHelpText(topic, this.registry.commands, this.macroNames);
    }
    sourceCommands() {
        this.assertActive();
        if (this.commandTable) return this.commandTable;
        const commands = this.registry.commands;
        const lookup = (key: string | symbol) => {
            this.assertActive();
            const command = typeof key === 'string' && commands[key];
            return command ? this.commandView(command) : undefined;
        };
        return this.commandTable = new Proxy(Object.create(null) as Record<string, SlashCommand>, {
            get: (_, key) => lookup(key), has: (_, key) => Boolean(lookup(key)), ownKeys: () => { this.assertActive(); return Object.keys(commands); },
            getOwnPropertyDescriptor: (_, key) => Object.hasOwn(commands, key) ? { configurable: true, enumerable: true, value: lookup(key) } : undefined,
            set: () => false, defineProperty: () => false, deleteProperty: () => false, setPrototypeOf: () => false, preventExtensions: () => false,
        });
    }
    parseSource(text: string, verifyNames: boolean, flags: unknown, abortController?: SlashCommandAbortController | null, debugController?: SlashCommandDebugController | null) {
        this.assertActive();
        if (typeof verifyNames !== 'boolean') throw new TypeError('verifyCommandNames must be a boolean.');
        if (text !== '') commandText(text, true);
        if (abortController != null && !(abortController instanceof SlashCommandAbortController)) throw new TypeError('Invalid Slash abort controller.');
        if (debugController != null && !(debugController instanceof this.SourceDebugger)) throw new TypeError('Invalid Slash debug controller.');
        const effective = { ...this.defaults, ...parserFlags(flags ?? undefined) };
        const closure = parseNativeSlash(text, {
            registry: this.registry, parserFlags: effective, abortController: abortController ?? undefined, debugController: debugController ?? undefined,
            commandView: this.commandView, limits: SOURCE_LIMITS, assertActive: () => this.assertActive(), substitute: value => this.substitute(value),
            admitParsed: async parsed => {
                if (!verifyNames) throw new TypeError('Unverified Slash source is for inspection only.');
                const result = await this.executeSource(text, { abortController: parsed.abortController, debugController: parsed.debugController,
                    onProgress: parsed.onProgress, handleParserErrors: false, parserFlags: effective }, parsed);
                return result!;
            },
        }, verifyNames);
        return { closure, flags: effective };
    }
    registerSourceCommand(value: unknown): void {
        this.assertActive();
        if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Slash command definition must be an object.');
        const input = value as Record<string, unknown>;
        const allowed = new Set(['name', 'callback', 'aliases', 'namedArgumentList', 'unnamedArgumentList', 'splitUnnamedArgument', 'splitUnnamedArgumentCount', 'rawQuotes', 'helpString', 'returns']);
        if (Object.keys(input).some(key => !allowed.has(key)) || typeof input.name !== 'string' || typeof input.callback !== 'function') {
            throw new TypeError('A native source Slash command requires a name and callback; unsupported definition fields are rejected.');
        }
        this.registry.addCommandObject(SlashCommand.fromProps(input as Partial<SlashCommand>));
    }
    async executeSource(value: unknown, options: unknown = {}, prepared?: SlashCommandClosure): Promise<SlashCommandClosureResult | null> {
        this.available();
        if (!prepared && !value) return null;
        const command = prepared ?? commandText(value, true);
        const input = options == null ? {} : requireObject(options, 'Source Slash options');
        const allowed = new Set(['handleParserErrors', 'scope', 'handleExecutionErrors', 'parserFlags', 'abortController', 'debugController', 'onProgress', 'source']);
        if (Object.keys(input).some(key => !allowed.has(key))) throw new TypeError('Unsupported source Slash option.');
        const debugController = input.debugController ?? undefined;
        if (debugController !== undefined && (!(debugController instanceof this.SourceDebugger) || typeof debugController.onBreakPoint !== 'function' || this.activeDebuggers.has(debugController))) {
            throw new TypeError('Use an idle SlashCommandDebugController from this script with an onBreakPoint handler.');
        }
        const flags = parserFlags(input.parserFlags ?? undefined);
        if ((input.handleParserErrors !== undefined && typeof input.handleParserErrors !== 'boolean') || (input.handleExecutionErrors !== undefined && typeof input.handleExecutionErrors !== 'boolean')) throw new TypeError('Source Slash error-handling options must be booleans.');
        if (input.scope != null && !(input.scope instanceof SlashCommandScope)) throw new TypeError('Source Slash scope must be a native SlashCommandScope.');
        if (input.abortController != null && !(input.abortController instanceof SlashCommandAbortController)) throw new TypeError('Source Slash abortController must be a native SlashCommandAbortController.');
        if (input.onProgress != null && typeof input.onProgress !== 'function') throw new TypeError('Source Slash onProgress must be a function.');
        if (input.source !== undefined && input.source !== null && (typeof input.source !== 'string' || input.source.length > 4096 || input.source.includes('\u0000'))) throw new TypeError('Source Slash source must be bounded text or null.');
        const abortController = input.abortController as SlashCommandAbortController | null | undefined ?? new SlashCommandAbortController();
        if (this.approvals.has(abortController)) throw new TypeError('A connection approval cannot be reused in a script execution.');
        // The executor already listens to the source controller. Only the owner can
        // cancel the outer signal; feeding source aborts back into it dispatches twice.
        const controller = new AbortController();
        this.active.add(controller);
        if (debugController) this.activeDebuggers.add(debugController);
        try {
            const result = await this.execute(command, controller, {
                abortController,
                debugController,
                scope: input.scope as SlashCommandScope | null | undefined ?? undefined,
                parserFlags: flags,
                source: input.source as string | null | undefined ?? null,
                onProgress: input.onProgress as NativeSlashOptions['onProgress'] | null ?? undefined,
                handleParserErrors: input.handleParserErrors as boolean | undefined ?? true,
                handleExecutionErrors: input.handleExecutionErrors as boolean | undefined ?? false,
            });
            await this.finishExecution(controller, result);
            this.assertActive();
            // Source consumes a non-quiet abort once, without changing the returned result.
            if (result.isAborted && !result.isQuietlyAborted) abortController.signal.isQuiet = true;
            return result;
        } catch (error) {
            controller.abort('The owning source Slash pipeline failed.');
            await this.drain(controller).catch(() => undefined);
            throw error;
        } finally {
            this.active.delete(controller);
            if (debugController) {
                this.activeDebuggers.delete(debugController);
                if (debugController.continuePromise) debugController.resume();
            }
        }
    }
    executeSourceLegacy(command: unknown, handleParserErrors = true, scope: unknown = null, handleExecutionErrors = false, parserFlagsValue?: unknown, abortController?: unknown, onProgress?: unknown) {
        return this.executeSource(command, { handleParserErrors, scope, handleExecutionErrors, parserFlags: parserFlagsValue, abortController, onProgress });
    }
    catalog() {
        this.assertActive();
        const commands = Object.values(this.registry.commands)
            .filter((command, index, values) => values.indexOf(command) === index)
            .map(command => ({
                name: command.name,
                aliases: [...(command.aliases ?? [])],
                returns: command.returns ?? '',
                helpString: command.helpString ?? '',
                namedArguments: (command.namedArgumentList ?? []).map(slashCatalogArgument),
                unnamedArguments: (command.unnamedArgumentList ?? []).map(slashCatalogArgument),
                splitUnnamedArgument: command.splitUnnamedArgument,
                ...(command.splitUnnamedArgumentCount === undefined ? {} : { splitUnnamedArgumentCount: command.splitUnnamedArgumentCount }),
                rawQuotes: command.rawQuotes,
            }))
            .sort((left, right) => left.name.localeCompare(right.name));
        return { instanceId: this.instanceId, commands, limits: { maxInputLength: INPUT_LIMIT, maxOutputLength: OUTPUT_LIMIT, maxActive: MAX_ACTIVE, maxRecords: MAX_RECORDS, retainedCharacters: RETAINED_CHARACTERS } };
    }
    private defer(controller: AbortController, operation: () => Promise<unknown>): Promise<unknown> {
        this.assertActive();
        if (controller.signal.aborted) throw Error(String(controller.signal.reason));
        let pending = this.deferred.get(controller);
        if (!pending) {
            pending = { jobs: new Set() };
            this.deferred.set(controller, pending);
        }
        if (pending.jobs.size >= MAX_DEFERRED) throw Error('This Slash execution already has sixteen pending background operations.');
        const state = pending;
        const work = new Promise<unknown>((resolve, reject) => {
            const cancel = () => {
                clearTimeout(timer);
                reject(Error(String(controller.signal.reason)));
            };
            const timer = setTimeout(() => {
                controller.signal.removeEventListener('abort', cancel);
                try {
                    this.assertActive();
                    if (controller.signal.aborted) throw Error(String(controller.signal.reason));
                    resolve(operation());
                } catch (error) { reject(error); }
            }, 1);
            controller.signal.addEventListener('abort', cancel, { once: true });
        });
        const observed = work.then(() => { state.jobs.delete(observed); }, error => {
            state.error ??= error instanceof Error ? error : Error(String(error));
            state.jobs.delete(observed);
        });
        state.jobs.add(observed);
        return work;
    }
    private async drain(controller: AbortController): Promise<void> {
        const pending = this.deferred.get(controller);
        if (!pending) return;
        while (pending.jobs.size) await Promise.all(pending.jobs);
        this.deferred.delete(controller);
        if (pending.error) throw pending.error;
    }
    private async finishExecution(controller: AbortController, result: SlashCommandClosureResult) {
        if (result.isAborted) controller.abort(result.abortReason);
        try { await this.drain(controller); } catch (error) { if (!controller.signal.aborted) throw error; }
    }
    private execute(command: string | SlashCommandClosure, controller: AbortController, options: ExecutionOptions = {}) {
        return this.executing.run({ controller, source: options.abortController }, () => executeNativeSlash(command, {
            registry: this.registry,
            substitute: text => this.substitute(text),
            assertActive: () => this.assertActive(),
            signal: controller.signal,
            ...options,
            parserFlags: { ...this.defaults, ...options.parserFlags },
            commandView: this.commandView,
            defer: operation => this.defer(controller, operation),
            callbackTimeoutMs: command => this.generationCommands?.has(command) ? 600_000 : undefined,
            limits: SOURCE_LIMITS,
        }));
    }
    async trigger(value: unknown, signal?: AbortSignal): Promise<string | undefined> {
        this.available();
        if (value === '') return '';
        const command = commandText(value, true);
        const controller = new AbortController();
        const abort = () => controller.abort(signal?.reason ?? 'The parent Slash execution stopped.');
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        this.active.add(controller);
        try {
            const result = await this.execute(command, controller);
            this.assertActive();
            if (signal?.aborted) throw Error(`The parent Slash execution stopped: ${String(signal.reason)}`);
            if (result.isError) throw Error(`运行 Slash 命令 '${command}' 时出错: ${result.errorMessage}`);
            if (result.isAborted) controller.abort(result.abortReason);
            return result.pipe;
        } catch (error) {
            controller.abort('The owning Slash pipeline failed.');
            throw error;
        } finally {
            void this.drain(controller).catch(error => {
                if (!controller.signal.aborted && !this.disposed) this.host.diagnostic(`Background Slash execution failed: ${error instanceof Error ? error.message : String(error)}`);
            }).finally(() => { signal?.removeEventListener('abort', abort); this.active.delete(controller); });
        }
    }
    /** Execute the reviewed occurrence directly, never resolving a mutable label or registry entry. */
    async executeQuickReply(reply: NativeQuickReplyAutomaticOccurrence): Promise<string> {
        this.available();
        const controller = new AbortController();
        this.active.add(controller);
        const assertActive = () => {
            this.assertActive();
            if (controller.signal.aborted) throw Error(String(controller.signal.reason));
        };
        try {
            const executeReply = createNativeQuickReplyExecutor();
            const output = await executeReply(reply, 'automatic', {
                assertActive,
                substitute: text => this.substitute(text),
                executeScript: async (input, namedScope, source) => {
                    assertActive();
                    const scope = new SlashCommandScope();
                    if (namedScope) scope.setMacro('arg::*', '');
                    const result = await this.execute(commandText(input), controller, { handleParserErrors: false, scope, source });
                    assertActive();
                    if (result.isError) throw Error(result.errorMessage);
                    if (result.isAborted) throw Error(result.abortReason || 'Quick Reply Slash execution was aborted.');
                    return result.pipe!;
                },
                withComposer: async operation => {
                    assertActive();
                    const display = createNativeDisplayApi({ ...this.host, assertActive });
                    const abort = () => display.dispose();
                    controller.signal.addEventListener('abort', abort, { once: true });
                    try {
                        const surface = display.api.nativeDisplay.getSurface();
                        if (!surface.connected) throw new ApiError(409, 'conflict', 'Quick Reply execution requires a connected native display.');
                        return await operation({
                            readInput: () => display.api.nativeDisplay.readInput(surface.handle),
                            writeInput: (text, focus) => display.api.nativeDisplay.writeInput(surface.handle, text, focus),
                            sendInput: async text => { await display.api.nativeDisplay.sendInput(surface.handle, text); },
                        });
                    } finally {
                        controller.signal.removeEventListener('abort', abort);
                        display.dispose();
                    }
                },
            });
            await this.drain(controller);
            assertActive();
            return output;
        } catch (error) {
            controller.abort('The owning Quick Reply pipeline failed.');
            await this.drain(controller).catch(() => {});
            throw error;
        } finally { this.active.delete(controller); }
    }
    admit(value: unknown) {
        const input = requireObject(value, 'Native Slash execution input');
        if (Object.keys(input).some(key => !['instanceId', 'commandId', 'command', 'parserFlags', 'debug', 'connectionApproval'].includes(key))) {
            throw new ApiError(400, 'validation', 'Unsupported native Slash execution field.');
        }
        this.assertInstance(input.instanceId);
        const commandId = commandIdentifier(input.commandId);
        const command = commandText(input.command);
        const flags = parserFlags(input.parserFlags);
        if (input.debug !== undefined && typeof input.debug !== 'boolean') throw new ApiError(400, 'validation', 'debug must be a boolean.');
        const debugEnabled = input.debug === true;
        const approval = connectionApproval(input.connectionApproval);
        const fingerprint = crypto.createHash('sha256').update(JSON.stringify([command, flags?.[1] ?? null, flags?.[2] ?? null, debugEnabled, approval])).digest('hex');
        const previous = this.records.get(commandId);
        if (previous) {
            if (previous.fingerprint !== fingerprint) throw new ApiError(409, 'conflict', 'commandId was already used with different Slash input. No command was replayed.');
            return { ...structuredClone(previous.snapshot), admitted: false };
        }
        this.available();
        if (this.records.size >= MAX_RECORDS || this.retainedCharacters + (this.pendingRecords() + 1) * OUTPUT_LIMIT > RETAINED_CHARACTERS) {
            throw new ApiError(409, 'conflict', 'The script Slash observation budget is full. Inspect existing outcomes; explicitly reload the script to create a new instance before admitting more commands.');
        }
        const debugController = debugEnabled ? new SlashCommandDebugController() : undefined;
        if (debugController) debugController.isSteppingInto = true;
        const controller = new AbortController();
        const slashController = new SlashCommandAbortController();
        if (approval) this.approvals.set(slashController, approval);
        const record: Execution = {
            fingerprint,
            controller,
            ...(debugController ? { debugController } : {}),
            snapshot: {
                instanceId: this.instanceId, commandId, status: 'running', startedAt: Date.now(), effectsMayBePartial: true,
                ...(debugController ? { debug: { status: 'running', pauseId: 0, frames: [] } } : {}),
            },
        };
        if (debugController) {
            debugController.onBreakPoint = async () => {
                if (controller.signal.aborted) return false;
                this.assertActive();
                record.snapshot.debug = {
                    status: 'paused',
                    pauseId: (record.snapshot.debug?.pauseId ?? 0) + 1,
                    frames: debugController.stack.map((_closure, index) => {
                        const executor = debugController.cmdStack[index]!;
                        return { commandName: executor.name.slice(0, 128), start: executor.start, end: executor.end };
                    }),
                };
                return debugController.awaitContinue();
            };
        }
        this.records.set(commandId, record);
        this.active.add(controller);
        // Admission is recorded before any macro, callback or persistent effect runs.
        void Promise.resolve().then(() => this.execute(command, controller, {
            parserFlags: flags, handleParserErrors: false, debugController, abortController: slashController,
        })).then(async result => {
            await this.finishExecution(controller, result);
            const cancelled = controller.signal.aborted || result.isAborted;
            record.snapshot.status = cancelled ? 'cancelled' : result.isError ? 'error' : 'done';
            record.snapshot.result = result;
            record.snapshot.effectsMayBePartial = record.snapshot.status !== 'done';
            this.retainedCharacters += (result.pipe?.length ?? 0) + (result.errorMessage?.length ?? 0) + (result.abortReason?.length ?? 0);
        }).catch(async error => {
            const cancelled = controller.signal.aborted;
            controller.abort('The owning Slash pipeline failed.');
            await this.drain(controller).catch(() => {});
            record.snapshot.status = cancelled ? 'cancelled' : 'error';
            const failure = slashFailure(error);
            record.snapshot.error = failure;
            record.snapshot.effectsMayBePartial = failure.diagnostic?.kind !== 'parser';
            this.retainedCharacters += failure.message.length;
        }).finally(() => {
            this.approvals.delete(slashController);
            record.debugController?.resume();
            if (record.snapshot.debug) record.snapshot.debug.status = 'finished';
            record.snapshot.finishedAt = Date.now();
            this.active.delete(controller);
        });
        return { ...structuredClone(record.snapshot), admitted: true };
    }
    private pendingRecords() {
        let pending = 0;
        for (const record of this.records.values()) if (record.snapshot.finishedAt === undefined) pending++;
        return pending;
    }
    read(instanceId: unknown, commandId: unknown): NativeSlashSnapshot {
        this.assertInstance(instanceId);
        const record = this.records.get(commandIdentifier(commandId));
        if (!record) throw new ApiError(404, 'not_found', 'No Slash admission with this commandId exists in the inspected script instance.');
        return structuredClone(record.snapshot);
    }
    cancel(value: unknown, commandId: unknown): NativeSlashSnapshot {
        const input = requireObject(value, 'Native Slash cancellation input');
        if (Object.keys(input).some(key => key !== 'instanceId')) throw new ApiError(400, 'validation', 'Cancellation accepts only instanceId.');
        this.read(input.instanceId, commandId);
        const record = this.records.get(commandId as string)!;
        if (record.snapshot.status === 'running') {
            record.snapshot.status = 'cancelling';
            if (record.snapshot.debug) record.snapshot.debug.status = 'running';
            record.debugController?.resume();
            record.controller.abort('Cancelled by the native client. Earlier command effects are not rolled back.');
        }
        return structuredClone(record.snapshot);
    }

    controlDebug(value: unknown, commandIdValue: unknown): NativeSlashSnapshot {
        const input = requireObject(value, 'Native Slash debugger input');
        if (Object.keys(input).some(key => !['instanceId', 'action', 'pauseId'].includes(key))) {
            throw new ApiError(400, 'validation', 'Debugger control accepts only instanceId, action and pauseId.');
        }
        if (!['resume', 'step', 'stepInto', 'stepOut'].includes(String(input.action))) {
            throw new ApiError(400, 'validation', 'action must be resume, step, stepInto or stepOut.');
        }
        if (typeof input.pauseId !== 'number' || !Number.isSafeInteger(input.pauseId) || input.pauseId < 1) {
            throw new ApiError(400, 'validation', 'pauseId must be a positive safe integer from the current debug observation.');
        }
        const commandId = commandIdentifier(commandIdValue);
        this.assertInstance(input.instanceId);
        const record = this.records.get(commandId);
        if (!record) throw new ApiError(404, 'not_found', 'No Slash admission with this commandId exists in the inspected script instance.');
        const debugController = record.debugController;
        const debugState = record.snapshot.debug;
        if (!debugController || record.snapshot.status !== 'running' || !debugState || debugState.status !== 'paused' || debugState.pauseId !== input.pauseId) {
            throw new ApiError(409, 'conflict', 'This Slash execution is not paused at the supplied pauseId. Inspect the execution before acting; debugger controls do not replay commands.');
        }
        debugState.status = 'running';
        switch (input.action) {
            case 'resume': debugController.resume(); break;
            case 'step': debugController.step(); break;
            case 'stepInto': debugController.stepInto(); break;
            case 'stepOut': debugController.stepOut(); break;
        }
        return structuredClone(record.snapshot);
    }
    dispose = () => {
        this.disposed = true;
        this.loaders?.dispose();
        for (const record of this.records.values()) if (this.active.has(record.controller)) record.debugController?.resume();
        for (const controller of this.active) controller.abort('The owning script stopped.');
    };
}
