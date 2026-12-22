import { randomUUID } from 'node:crypto';
import type { SlashCommandDebugController } from './debug-controller.js';
export { SlashCommandDebugController } from './debug-controller.js';

/*
 * Source-derived STScript runtime (AGPL-3.0).
 * Authorities: SillyTavern-upstream-release/public/scripts/slash-commands/
 * SlashCommandParser.js (parseClosure through parseValue and testSymbol),
 * SlashCommand.js, SlashCommandClosure.js (scope copying, argument resolution
 * and execution), SlashCommandScope.js, SlashCommand{Argument,EnumValue,
 * AbortController,BreakController}.js, SlashCommandCommonEnumsProvider.js;
 * public/scripts/slash-commands.js executeSlashCommandsWithOptions.
 * Browser autocomplete, highlighting and debugger UI are deliberately not ported.
 * Parser syntax/argument handling follows the legacy STScript parser, not a shell.
 * Headless differences: bounded resources, cancellation fences, safe dictionaries,
 * and no built-in UI.
 */
export const SLASH_SOURCE_PINS = Object.freeze({
    'SlashCommandParser.js': 'e7338c30c885f79305b944547b8c87f641a3c4bc030e46532cb26c361cce6c4a',
    'SlashCommand.js': '63168e606145eb8892b172ba6a71688dc9f6d3ca2bb950f99119148d618642ac',
    'SlashCommandClosure.js': 'ad7862c7f907a3ba291b6655481f00db3c70e5726ab3c1e0b95a2b725a0d227c',
    'SlashCommandClosureResult.js': '1573981104dd9d86684bc3db828e842ed0b35ff6f1a41899615712f8b53a57f6',
    'SlashCommandScope.js': '5ba4ec1b5b6708aabe25fcb159a35ff4ad1c024ba0eec0c56e72aae496a6b5cc',
    'SlashCommandDebugController.js': '6b70b576fe4ef2b374bb94e05c797048107e97c500da46b88b7b7e6cc14b8f38',
    'SlashCommandArgument.js': 'cbb6e8a766b07281dcf6923bee586c6500ef41f206e7c916c91f66636976166f',
    'SlashCommandEnumValue.js': '7a2f885d092d4262fc0884e07e7dc91440884cab6faebb130dfe4e56a2caa54c',
    'SlashCommandCommonEnumsProvider.js': '9878f9755bd3dd27535ccc97e6b56585a00a3b7dac2bbcd37bd4cc884a9ef57b',
    '../slash-commands.js': '878e641415ee443515738e4e88e0ff898a89dac3b90c07106e62b9a0e6760aeb',
});

export const PARSER_FLAG = { STRICT_ESCAPING: 1, REPLACE_GETVAR: 2 } as const;
export const ARGUMENT_TYPE = {
    STRING: 'string', NUMBER: 'number', RANGE: 'range', BOOLEAN: 'bool',
    VARIABLE_NAME: 'varname', CLOSURE: 'closure', SUBCOMMAND: 'subcommand',
    LIST: 'list', DICTIONARY: 'dictionary',
} as const;

type Value = string | SlashCommandClosure;
type ResolvedValue = Value | Value[];
export interface NamedAssignment { name: string; value: Value }
interface Assignment { value: Value; start?: number; end?: number }
export interface NativeSlashArguments {
    [name: string]: unknown;
    _scope: SlashCommandScope;
    _parserFlags: Record<number, boolean>;
    _abortController: SlashCommandAbortController;
    _debugController?: SlashCommandDebugController;
    _hasUnnamedArgument: boolean;
    _executeSubcommand: (text: string, scope?: SlashCommandScope) => Promise<SlashCommandClosureResult>;
    _parseClosure: (text: string) => SlashCommandClosure;
    _defer?: (operation: () => Promise<unknown>) => Promise<unknown>;
}

// ST treats these definitions as help/autocomplete metadata, not validators or
// implicit argument defaults. In particular, aliases of named arguments are not
// canonicalized by the source executor.
export class SlashCommandEnumValue {
    type: string;
    constructor(
        public value: string,
        public description: string | null = null,
        type: string | null = 'enum',
        public typeIcon = '◊',
        public matchProvider: ((input: string) => boolean) | null = null,
        public valueProvider: ((input: string) => string) | null = null,
        public makeSelectable = false,
    ) { this.type = type ?? 'enum'; }
    toString(): string { return this.value; }
}

type EnumChoice = string | SlashCommandEnumValue;
type EnumChoices = EnumChoice | EnumChoice[];
export type SlashArgumentProps = Omit<Partial<SlashCommandArgument>, 'enumList' | 'typeList'> & {
    typeList?: string | string[];
    enumList?: EnumChoices;
};
export type SlashNamedArgumentProps = SlashArgumentProps & { name?: string; aliasList?: string | string[] };

const booleanEnumValues = () => [
    new SlashCommandEnumValue('true', null, 'macro', '✔️'),
    new SlashCommandEnumValue('false', null, 'macro', '❌'),
];

export class SlashCommandArgument {
    description = '';
    typeList: string[] = [];
    isRequired = false;
    acceptsMultiple = false;
    defaultValue: Value | null = null;
    enumList: SlashCommandEnumValue[] = [];
    enumProvider: unknown = null;
    forceEnum = false;
    constructor(description = '', types: string | string[] = [], isRequired = false, acceptsMultiple = false,
        defaultValue: Value | null = null, enums: EnumChoices = [], enumProvider: unknown = null, forceEnum = false) {
        this.description = description;
        this.typeList = types ? Array.isArray(types) ? [...types] : [types] : [];
        this.isRequired = isRequired ?? false;
        this.acceptsMultiple = acceptsMultiple ?? false;
        this.defaultValue = defaultValue;
        const values = enums ? Array.isArray(enums) ? enums : [enums] : [];
        this.enumList = values.map(value => value instanceof SlashCommandEnumValue ? value : new SlashCommandEnumValue(value));
        this.enumProvider = enumProvider;
        this.forceEnum = forceEnum;
        if (!this.enumList.length && this.typeList.length === 1 && this.typeList.includes(ARGUMENT_TYPE.BOOLEAN)) this.enumList = booleanEnumValues();
    }
    static fromProps(props: SlashArgumentProps): SlashCommandArgument {
        return new SlashCommandArgument(props.description, props.typeList ?? [ARGUMENT_TYPE.STRING], props.isRequired ?? false,
            props.acceptsMultiple ?? false, props.defaultValue ?? null, props.enumList ?? [], props.enumProvider ?? null, props.forceEnum ?? false);
    }
}
export class SlashCommandNamedArgument extends SlashCommandArgument {
    name = '';
    aliasList: string[] = [];
    constructor(name = '', description = '', types: string | string[] = [], isRequired = false, acceptsMultiple = false,
        defaultValue: Value | null = null, enums: EnumChoices = [], aliases: string | string[] = [], enumProvider: unknown = null, forceEnum = false) {
        super(description, types, isRequired, acceptsMultiple, defaultValue, enums, enumProvider, forceEnum);
        this.name = name;
        this.aliasList = aliases ? Array.isArray(aliases) ? [...aliases] : [aliases] : [];
    }
    static fromProps(props: SlashNamedArgumentProps): SlashCommandNamedArgument {
        return new SlashCommandNamedArgument(props.name, props.description, props.typeList ?? [ARGUMENT_TYPE.STRING], props.isRequired ?? false,
            props.acceptsMultiple ?? false, props.defaultValue ?? null, props.enumList ?? [], props.aliasList ?? [], props.enumProvider ?? null, props.forceEnum ?? false);
    }
}
export class SlashCommand {
    name = '';
    callback!: (args: NativeSlashArguments, value: ResolvedValue) => unknown | Promise<unknown>;
    aliases: string[] = [];
    namedArgumentList: SlashCommandNamedArgument[] = [];
    unnamedArgumentList: SlashCommandArgument[] = [];
    splitUnnamedArgument = false;
    splitUnnamedArgumentCount?: number;
    rawQuotes = false;
    helpString = '';
    returns = '';
    static fromProps(props: Partial<SlashCommand>): SlashCommand {
        return Object.assign(new SlashCommand(), props);
    }
}
export class SlashCommandRegistry {
    readonly commands: Record<string, SlashCommand> = Object.create(null);
    addCommandObject(command: SlashCommand): void {
        const names = [command.name, ...(command.aliases ?? [])];
        for (const name of names) {
            if (!name || ['/', '#', ':', 'parser-flag', 'breakpoint'].some(prefix => name.toLowerCase().startsWith(prefix))) {
                throw new Error(`Illegal slash command name: "${name}".`);
            }
        }
        for (const name of names) this.commands[name] = command;
    }
}

export class SlashCommandScopeVariableExistsError extends Error {}
export class SlashCommandScopeVariableNotFoundError extends Error {}

function convertValue(value: unknown, type: string | null): unknown {
    if (value instanceof SlashCommandClosure || typeof type !== 'string') return value;
    switch (type.trim().toLowerCase()) {
        case 'string': case 'str': return String(value);
        case 'null': return null;
        case 'undefined': case 'none': return undefined;
        case 'number': return Number(value);
        case 'int': return parseInt(String(value), 10);
        case 'float': return parseFloat(String(value));
        case 'boolean': case 'bool': return ['on', 'true', '1'].includes(String(value).trim().toLowerCase());
        case 'list': case 'array': {
            try {
                const parsed: unknown = JSON.parse(String(value));
                return Array.isArray(parsed) ? parsed : [];
            } catch { return []; }
        }
        case 'object': case 'dict': case 'dictionary': {
            try {
                const parsed: unknown = JSON.parse(String(value));
                return typeof parsed === 'object' ? parsed : {};
            } catch { return {}; }
        }
        default: return value;
    }
}
export class SlashCommandScope {
    variableNames: string[] = [];
    variables: Record<string, unknown> = Object.create(null);
    macros: Record<string, Value> = Object.create(null);
    parent?: SlashCommandScope;
    #pipe: unknown;
    constructor(parent?: SlashCommandScope | null) { this.parent = parent ?? undefined; }
    get allVariableNames(): string[] { return [...new Set([...this.variableNames, ...(this.parent?.allVariableNames ?? [])])]; }
    get macroList(): { key: string; value: Value }[] {
        return [...Object.keys(this.macros).map(key => ({ key, value: this.macros[key] })), ...(this.parent?.macroList ?? [])];
    }
    /** Transport snapshots must distinguish an inherited pipe from an own pipe. */
    get ownPipe(): unknown { return this.#pipe; }
    get pipe(): unknown { return this.#pipe ?? this.parent?.pipe; }
    set pipe(value: unknown) { this.#pipe = value; }
    getCopy(): SlashCommandScope {
        const copy = new SlashCommandScope(this.parent);
        copy.variableNames = [...this.variableNames];
        copy.variables = Object.assign(Object.create(null), this.variables);
        copy.macros = Object.assign(Object.create(null), this.macros);
        copy.#pipe = this.#pipe;
        return copy;
    }
    setMacro(key: string, value: Value, overwrite = true): void {
        if (overwrite || !this.macroList.some(it => it.key === key)) this.macros[key] = value;
    }
    existsVariableInScope(key: string): boolean { return Object.hasOwn(this.variables, key); }
    existsVariable(key: string): boolean { return this.existsVariableInScope(key) || (this.parent?.existsVariable(key) ?? false); }
    letVariable(key: string, value: unknown = undefined): void {
        if (this.existsVariableInScope(key)) throw new SlashCommandScopeVariableExistsError(`Variable named "${key}" already exists.`);
        this.variables[key] = value;
    }
    setVariable(key: string, value: unknown, index: string | number | null = null, type: string | null = null): unknown {
        if (!this.existsVariableInScope(key)) {
            if (this.parent) return this.parent.setVariable(key, value, index, type);
            throw new SlashCommandScopeVariableNotFoundError(`No such variable: "${key}"`);
        }
        if (index !== null && index !== undefined) {
            let target = this.variables[key];
            let parsed = false;
            try { target = JSON.parse(String(target)); parsed = true; } catch { /* source permits already structured values */ }
            if (target === null || (typeof target !== 'object' && typeof target !== 'function')) throw new TypeError(`Variable "${key}" cannot be indexed.`);
            const numeric = Number(index);
            const property = Number.isNaN(numeric) ? String(index) : String(numeric);
            const converted = convertValue(value, type);
            Object.defineProperty(target, property, Object.hasOwn(target, property)
                ? { value: converted }
                : { value: converted, enumerable: true, writable: true, configurable: true });
            this.variables[key] = parsed ? JSON.stringify(target) : target;
        } else this.variables[key] = value;
        return value;
    }
    getVariable(key: string, index: string | number | null = null): unknown {
        if (!this.existsVariableInScope(key)) {
            if (this.parent) return this.parent.getVariable(key, index);
            throw new SlashCommandScopeVariableNotFoundError(`No such variable: "${key}"`);
        }
        let value = this.variables[key];
        if (index !== null && index !== undefined) {
            try { value = JSON.parse(String(value)); } catch { /* already structured or string */ }
            const numeric = Number(index);
            const property = Number.isNaN(numeric) ? String(index) : String(numeric);
            // Own-property reads exclude prototype traversal, including for
            // __proto__/constructor, and also work for indexed strings.
            value = value == null ? undefined : Object.getOwnPropertyDescriptor(Object(value), property)?.value;
            return typeof value === 'object' ? JSON.stringify(value) : value ?? '';
        }
        return ((typeof value === 'string' && value.trim() === '') || Number.isNaN(Number(value))) ? (value || '') : Number(value);
    }
}

export class AbstractEventTarget {
    listeners: Record<string, ((event: Event) => void)[]> = {};
    addEventListener(type: string, callback: (event: Event) => void, _options?: unknown): void {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(callback);
    }
    dispatchEvent(event: Event): boolean {
        if (!this.listeners[event.type] || this.listeners[event.type].length === 0) return true;
        this.listeners[event.type].forEach(listener => listener(event));
        return true;
    }
    removeEventListener(type: string, callback: (event: Event) => void, _options?: unknown): void {
        if (!this.listeners[type]) return;
        const index = this.listeners[type].indexOf(callback);
        if (index !== -1) this.listeners[type].splice(index, 1);
    }
}
export class SlashCommandAbortSignal {
    isQuiet = false;
    paused = false;
    aborted = false;
    reason: string | null = null;
}
export class SlashCommandAbortController extends AbstractEventTarget {
    readonly signal = new SlashCommandAbortSignal();
    abort(reason = 'No reason.', isQuiet = false): void {
        this.signal.isQuiet = isQuiet;
        this.signal.aborted = true;
        this.signal.reason = reason;
        this.dispatchEvent(new Event('abort'));
    }
    pause(reason = 'No reason.'): void {
        this.signal.paused = true;
        this.signal.reason = reason;
        this.dispatchEvent(new Event('pause'));
    }
    continue(reason = 'No reason.'): void {
        this.signal.paused = false;
        this.signal.reason = reason;
        this.dispatchEvent(new Event('continue'));
    }
}
export class SlashCommandBreakController {
    isBreak = false;
    break(): void { this.isBreak = true; }
}
export class SlashCommandClosureResult {
    interrupt = false;
    pipe: string | undefined;
    isBreak = false;
    isAborted = false;
    isQuietlyAborted = false;
    abortReason: string | undefined;
    isError = false;
    errorMessage: string | undefined;
}
function slashErrorHint(text: string, index: number, line: number): string {
    const lineOffset = String(line).length;
    let lineStart = index, start = index, end = index, offset = 0, lineCount = 0;
    while (offset < 10000 && lineCount < 3 && start >= 0) {
        if (text[start] === '\n') lineCount++;
        if (lineCount === 0) lineStart--;
        offset++; start--;
    }
    if (text[start + 1] === '\n') start++;
    offset = 0;
    while (offset < 10000 && text[end] !== '\n') { offset++; end++; }
    const lines = text.slice(start + 1, end - 1).split('\n'), hint: string[] = [];
    let lineNum = line - lines.length + 1, tabOffset = 0;
    for (const value of lines) {
        const num = `${' '.repeat(lineOffset - String(lineNum).length)}${lineNum++}`;
        const untabbed = value.replace(/\t/g, '    ');
        tabOffset = untabbed.length - value.length;
        hint.push(`${num}:  ${untabbed}`);
    }
    hint.push(`${' '.repeat(index - lineStart + lineOffset + 1 + tabOffset)}^^^^^`);
    return hint.join('\n');
}
export class SlashCommandParserError extends Error {
    text: string;
    index: number;
    constructor(message: string, text: string, index: number) {
        super(message);
        this.text = text;
        this.index = index;
    }
    get line(): number { return this.text.slice(0, this.index).replace(/[^\n]/g, '').length; }
    get column(): number { return this.text.slice(0, this.index).split('\n').pop()!.length; }
    get hint(): string { return slashErrorHint(this.text, this.index, this.line); }
}
export class SlashCommandExecutionError extends Error {
    constructor(cause: unknown, message: string, public commandName: string, public start: number, public end: number, public commandText: string, public text: string) {
        super(message, { cause });
    }
    get index(): number { return this.start; }
    get line(): number { return this.text.slice(0, this.index).replace(/[^\n]/g, '').length; }
    get column(): number { return this.text.slice(0, this.index).split('\n').pop()!.length; }
    get hint(): string { return slashErrorHint(this.text, this.index, this.line); }
}
export class SlashCommandLimitError extends Error {
    constructor(message: string) { super(message); this.name = 'SlashCommandLimitError'; }
}
export interface SlashRuntimeLimits {
    maxInputLength: number;
    maxOutputLength: number;
    maxDepth: number;
    maxOperations: number;
    timeoutMs: number;
}
export const DEFAULT_SLASH_LIMITS: Readonly<SlashRuntimeLimits> = Object.freeze({
    maxInputLength: 262144, maxOutputLength: 4 * 1024 * 1024,
    maxDepth: 64, maxOperations: 10000, timeoutMs: 30000,
});
export interface NativeSlashOptions {
    registry: SlashCommandRegistry;
    /** Script inspection exposes metadata, never the host callback. */
    commandView?: (command: SlashCommand) => SlashCommand;
    admitParsed?: (closure: SlashCommandClosure) => Promise<SlashCommandClosureResult>;
    substitute?: (text: string, scope: SlashCommandScope) => string | Promise<string>;
    assertActive?: () => void;
    signal?: AbortSignal;
    scope?: SlashCommandScope;
    parserFlags?: Record<number, boolean>;
    source?: string | null;
    onProgress?: (done: number, total: number) => void;
    debugController?: SlashCommandDebugController;
    onHandledError?: (type: 'parser' | 'execution', error: unknown) => void | Promise<void>;
    handleParserErrors?: boolean;
    handleExecutionErrors?: boolean;
    abortController?: SlashCommandAbortController;
    defer?: (operation: () => Promise<unknown>) => Promise<unknown>;
    /** Trusted host allowance for user/provider waits, not a source-script option. */
    callbackTimeoutMs?: (command: SlashCommand) => number | undefined;
    limits?: Partial<SlashRuntimeLimits>;
}
class Cancelled extends Error {
    constructor(public readonly reason: string, public readonly quiet = false) { super(reason); }
}
class ExecutionBudget {
    readonly limits: SlashRuntimeLimits;
    deadline: number;
    private externalWaitDepth = 0;
    operations = 0;
    depth = 0;
    private failure?: SlashCommandLimitError;
    constructor(readonly options: NativeSlashOptions, private readonly controller: SlashCommandAbortController) {
        this.limits = { ...DEFAULT_SLASH_LIMITS };
        for (const key of Object.keys(this.limits) as (keyof SlashRuntimeLimits)[]) {
            const value = options.limits?.[key];
            if (value !== undefined) {
                if (!Number.isSafeInteger(value) || value < 1 || value > DEFAULT_SLASH_LIMITS[key]) throw new RangeError(`Invalid slash limit: ${key}`);
                this.limits[key] = value;
            }
        }
        this.deadline = Date.now() + this.limits.timeoutMs;
    }
    check(controller?: SlashCommandAbortController): void {
        this.options.assertActive?.();
        if (this.failure) throw this.failure;
        if (this.options.signal?.aborted) throw new Cancelled(String(this.options.signal.reason ?? 'Aborted'));
        if (controller?.signal.aborted) throw new Cancelled(String(controller.signal.reason), controller.signal.isQuiet);
        if (Date.now() >= this.deadline) this.fail('Slash execution deadline exceeded.');
    }
    private fail(message: string): never {
        this.failure ??= new SlashCommandLimitError(message);
        this.controller.abort(message, true);
        throw this.failure;
    }
    operation(controller?: SlashCommandAbortController): void {
        this.check(controller);
        if (++this.operations > this.limits.maxOperations) this.fail('Slash execution operation limit exceeded.');
    }
    bound(value: unknown): number {
        let length = typeof value === 'string' ? value.length : 0;
        if (Array.isArray(value)) {
            for (const part of value) {
                length += this.bound(part);
                if (length > this.limits.maxOutputLength) this.fail('Slash output limit exceeded.');
            }
        }
        if (length > this.limits.maxOutputLength) this.fail('Slash output limit exceeded.');
        return length;
    }
    async wait<T>(value: T | PromiseLike<T>, controller?: SlashCommandAbortController): Promise<T> {
        let timer: NodeJS.Timeout | undefined;
        let cancel: (() => void) | undefined;
        try {
            // Promise.withResolvers is unavailable on the supported Node 20.
            const interrupt = new Promise<never>((_resolve, reject) => {
                const expire = () => {
                    const remaining = this.deadline - Date.now();
                    if (remaining > 0) { timer = setTimeout(expire, remaining); return; }
                    try { this.fail('Slash execution deadline exceeded.'); } catch (error) { reject(error); }
                };
                timer = setTimeout(expire, Math.max(1, this.deadline - Date.now()));
                cancel = () => {
                    try { this.check(controller); } catch (error) { reject(error); }
                };
                this.options.signal?.addEventListener('abort', cancel, { once: true });
                controller?.addEventListener('abort', cancel, { once: true });
                // Register rejection handlers on already-started work even if
                // it synchronously exhausted the shared budget before this call.
                cancel();
            });
            const result = await Promise.race([Promise.resolve(value), interrupt]);
            this.check(controller);
            return result;
        } finally {
            clearTimeout(timer);
            if (cancel) {
                this.options.signal?.removeEventListener('abort', cancel);
                controller?.removeEventListener('abort', cancel);
            }
        }
    }
    async callback(command: SlashCommand, args: NativeSlashArguments, value: ResolvedValue, controller: SlashCommandAbortController): Promise<unknown> {
        const allowance = this.options.callbackTimeoutMs?.(command);
        if (allowance === undefined || this.externalWaitDepth) return this.wait(command.callback(args, value), controller);
        if (!Number.isSafeInteger(allowance) || allowance < 1 || allowance > 600000) throw new RangeError('Invalid external Slash callback timeout.');
        this.check(controller);
        const started = Date.now(), previousDeadline = this.deadline;
        this.externalWaitDepth++;
        this.deadline += allowance;
        try { return await this.wait(command.callback(args, value), controller); }
        finally {
            this.externalWaitDepth--;
            this.deadline = previousDeadline + Math.min(allowance, Date.now() - started);
        }
    }
    async ready(controller?: SlashCommandAbortController): Promise<void> {
        this.check(controller);
        while (controller?.signal.paused) {
            await this.wait(new Promise<void>(resolve => {
                const cleanup = () => {
                    clearTimeout(timer);
                    controller.removeEventListener('continue', cleanup);
                    controller.removeEventListener('abort', cleanup);
                    resolve();
                };
                const timer = setTimeout(cleanup, Math.min(200, Math.max(1, this.deadline - Date.now())));
                controller.addEventListener('continue', cleanup, { once: true });
                controller.addEventListener('abort', cleanup, { once: true });
            }), controller);
        }
        this.check(controller);
    }
    boundResult(result: SlashCommandClosureResult): SlashCommandClosureResult {
        if ((result.pipe?.length ?? 0) + (result.errorMessage?.length ?? 0) + (result.abortReason?.length ?? 0) > this.limits.maxOutputLength) {
            this.fail('Slash result limit exceeded.');
        }
        return result;
    }
}
export interface Executor {
    name: string;
    command: SlashCommand;
    source: string | null | undefined;
    namedArgumentList: NamedAssignment[];
    unnamedArgumentList: Assignment[];
    parserFlags: Record<number, boolean>;
    injectPipe: boolean;
    start: number;
    end: number;
    isBreak?: boolean;
    isBreakPoint?: boolean;
}
function executorCommandCount(executor: Executor): number {
    let count = 1;
    for (const argument of executor.namedArgumentList) if (argument.value instanceof SlashCommandClosure) count += argument.value.commandCount;
    for (const argument of executor.unnamedArgumentList) if (argument.value instanceof SlashCommandClosure) count += argument.value.commandCount;
    return count;
}
const unescapeBraces = (value: Value): Value => typeof value === 'string' ? value.replace(/\\\{/g, '{').replace(/\\\}/g, '}') : value;
// Equivalent to the legacy scope-macro wildcard: * cannot cross :: or }}
// or line terminators. Avoid dynamic regular expressions: repeated wildcard
// fragments otherwise permit catastrophic backtracking inside a deadline check.
function matchesScopeMacro(pattern: string, value: string): boolean {
    const patternArguments = pattern.split('::');
    const arguments_ = value.split('::');
    if (patternArguments.length !== arguments_.length) return false;
    for (let index = 0; index < patternArguments.length; index++) {
        const expected = patternArguments[index];
        const actual = arguments_[index];
        if (!expected.includes('*')) {
            if (expected !== actual) return false;
            continue;
        }
        const fragments = expected.split('*');
        const first = fragments[0];
        const last = fragments[fragments.length - 1];
        if (!actual.startsWith(first) || !actual.endsWith(last)) return false;
        let position = first.length;
        const end = actual.length - last.length;
        if (position > end) return false;
        for (let fragment = 1; fragment < fragments.length - 1; fragment++) {
            const text = fragments[fragment];
            const found = actual.indexOf(text, position);
            if (found < 0 || found + text.length > end || /[\r\n\u2028\u2029]/.test(actual.slice(position, found))) return false;
            position = found + text.length;
        }
        if (/[\r\n\u2028\u2029]/.test(actual.slice(position, end))) return false;
    }
    return true;
}

const closureBudgets = new WeakMap<SlashCommandClosure, ExecutionBudget>();
const parsedCommands = new WeakMap<Executor, { registry: SlashCommandRegistry; command: SlashCommand }>();

export class SlashCommandClosure {
    scope: SlashCommandScope;
    executeNow = false;
    argumentList: NamedAssignment[] = [];
    providedArgumentList: NamedAssignment[] = [];
    executorList: Executor[] = [];
    abortController = new SlashCommandAbortController();
    breakController?: SlashCommandBreakController;
    debugController?: SlashCommandDebugController;
    onProgress?: (done: number, total: number) => void;
    rawText = '';
    fullText = '';
    #source: string | null | undefined = randomUUID();
    get source(): string | null | undefined { return this.#source; }
    set source(value: string | null | undefined) {
        this.#source = value;
        for (const executor of this.executorList) {
            executor.source = value;
            for (const argument of executor.namedArgumentList) if (argument.value instanceof SlashCommandClosure) argument.value.source = value;
            for (const argument of executor.unnamedArgumentList) if (argument.value instanceof SlashCommandClosure) argument.value.source = value;
        }
    }
    parserContext = '';
    constructor(parent?: SlashCommandScope | null, budget?: ExecutionBudget) {
        this.scope = new SlashCommandScope(parent);
        if (budget) closureBudgets.set(this, budget);
    }
    get commandCount(): number {
        let count = 0;
        for (const executor of this.executorList) count += executorCommandCount(executor);
        return count;
    }
    toString(): string { return `[Closure]${this.executeNow ? '()' : ''}`; }
    getCopy(): SlashCommandClosure {
        const copy = new SlashCommandClosure(undefined, closureBudgets.get(this));
        copy.scope = this.scope.getCopy();
        copy.executeNow = this.executeNow;
        copy.argumentList = this.argumentList;
        copy.providedArgumentList = this.providedArgumentList;
        copy.executorList = this.executorList;
        copy.abortController = this.abortController;
        copy.breakController = this.breakController;
        copy.debugController = this.debugController;
        copy.onProgress = this.onProgress;
        copy.rawText = this.rawText;
        copy.fullText = this.fullText;
        copy.source = this.source;
        copy.parserContext = this.parserContext;
        return copy;
    }
    private attach(closure: SlashCommandClosure): SlashCommandClosure {
        // The source captures the current executing scope, not the original parse
        // scope. Return a copy so concurrent/repeated invocations cannot retarget it.
        const copy = closure.getCopy();
        copy.scope.parent = this.scope;
        copy.abortController = this.abortController;
        copy.breakController = this.breakController;
        copy.debugController ??= this.debugController;
        closureBudgets.set(copy, this.#requireBudget());
        return copy;
    }
    async substituteParams(text: string, scope: SlashCommandScope = this.scope): Promise<ResolvedValue> {
        const budget = this.#requireBudget();
        budget.operation(this.abortController);
        budget.bound(text);
        const macros = scope.macroList.sort((a, b) => {
            if (a.key.includes('*') && !b.key.includes('*')) return 1;
            if (!a.key.includes('*') && b.key.includes('*')) return -1;
            return a.key.includes('*') ? b.key.indexOf('*') - a.key.indexOf('*') : 0;
        });
        const parts: Value[] = [];
        let end = 0;
        let total = 0;
        const append = (value: Value) => {
            budget.bound(value);
            if (typeof value === 'string') {
                total += value.length;
                if (total > budget.limits.maxOutputLength) throw new SlashCommandLimitError('Slash output limit exceeded.');
            }
            parts.push(value);
        };
        const external = async (part: string): Promise<string> => {
            budget.operation(this.abortController);
            const value = budget.options.substitute ? await budget.wait(budget.options.substitute(part, scope), this.abortController) : part;
            if (typeof value !== 'string') throw new TypeError('Slash substitute must return a string.');
            budget.bound(value);
            return value;
        };
        let cursor = 0;
        while (cursor < text.length) {
            const offset = text.indexOf('{{', cursor);
            if (offset < 0) break;
            const close = text.indexOf('}}', offset + 2);
            if (close < 0) break;
            budget.operation(this.abortController);
            const body = text.slice(offset + 2, close);
            const variable = /^var::([^\s]+?)(?:::(.+))?$/.exec(body);
            let replacement: unknown;
            let recognized = true;
            if (body === 'pipe') replacement = scope.pipe ?? '';
            else if (variable) replacement = scope.getVariable(variable[1], variable[2] ?? null);
            else {
                recognized = false;
                for (const macro of macros) {
                    budget.operation(this.abortController);
                    if (matchesScopeMacro(macro.key, body)) {
                        replacement = macro.value;
                        recognized = true;
                        break;
                    }
                }
            }
            if (!recognized) {
                // Search inside unknown outer macros as the source alternation
                // does, while passing untouched regions to the host in one piece.
                cursor = offset + 2;
                continue;
            }
            if (offset > end) append(await external(text.slice(end, offset)));
            append(replacement instanceof SlashCommandClosure ? this.attach(replacement) : String(replacement));
            end = close + 2;
            cursor = end;
        }
        if (end < text.length || parts.length === 0) append(await external(text.slice(end)));
        budget.check(this.abortController);
        return parts.some(value => value instanceof SlashCommandClosure) ? (parts.length === 1 ? parts[0] : parts) : parts.join('');
    }
    #requireBudget(): ExecutionBudget {
        const budget = closureBudgets.get(this);
        if (!budget) throw new Error('Closure is not attached to a native slash execution.');
        return budget;
    }
    private async resolve(value: Value, scope = this.scope): Promise<ResolvedValue> {
        const budget = this.#requireBudget();
        await budget.ready(this.abortController);
        let resolved: ResolvedValue;
        if (value instanceof SlashCommandClosure) {
            const closure = this.attach(value);
            if (closure.executeNow) {
                const result = await budget.wait(closure.execute(), this.abortController);
                if (result.isAborted) throw new Cancelled(result.abortReason!, result.isQuietlyAborted);
                resolved = result.pipe!;
            } else resolved = closure;
        } else resolved = await budget.wait(this.substituteParams(value, scope), this.abortController);
        await budget.ready(this.abortController);
        budget.bound(resolved);
        return Array.isArray(resolved) ? resolved.map(unescapeBraces) : unescapeBraces(resolved);
    }
    async execute(): Promise<SlashCommandClosureResult> {
        const budget = this.#requireBudget();
        if (budget.options.admitParsed) return budget.options.admitParsed(this);
        budget.operation(this.abortController);
        if (++budget.depth > budget.limits.maxDepth) {
            budget.depth--;
            throw new SlashCommandLimitError('Slash closure execution depth exceeded.');
        }
        try {
            const copy = this.getCopy();
            return budget.boundResult(await (copy.debugController ? copy.#executeDebug() : copy.#executeDirect()));
        } catch (error) {
            if (!(error instanceof Cancelled)) throw error;
            return budget.boundResult(Object.assign(new SlashCommandClosureResult(), { isAborted: true, isQuietlyAborted: error.quiet, abortReason: error.reason }));
        } finally { budget.depth--; }
    }
    /** A new owner-admitted UI action gets its own budget, not the completed caller's deadline. */
    executeFresh(): Promise<SlashCommandClosureResult> {
        const copy = this.getCopy();
        closureBudgets.set(copy, new ExecutionBudget(this.#requireBudget().options, this.abortController));
        return copy.execute();
    }
    async #executeDebug(): Promise<SlashCommandClosureResult> {
        const debug = this.debugController;
        debug?.down(this);
        try {
            return await this.#executeDirect();
        } finally {
            // A cancelled or failed headless execution must release suspended frames.
            debug?.up();
            if (debug && debug.stack.length === 0) {
                debug.namedArguments = undefined;
                debug.unnamedArguments = undefined;
            }
        }
    }
    private async stopAt(executor: Executor): Promise<void> {
        const budget = this.#requireBudget();
        await budget.wait(this.debugController!.awaitBreakPoint(this, executor), this.abortController);
        await budget.ready(this.abortController);
    }
    async #executeDirect(): Promise<SlashCommandClosureResult> {
        const budget = this.#requireBudget();
        const debug = this.debugController;
        await budget.ready(this.abortController);
        for (const argument of this.argumentList) this.scope.letVariable(argument.name, await this.resolve(argument.value));
        for (const argument of this.providedArgumentList) this.scope.setVariable(argument.name, await this.resolve(argument.value, this.scope.parent ?? this.scope));
        if (this.executorList.length === 0) this.scope.pipe = '';
        let done = 0;
        let breakpoint = false;
        for (let index = 0; index < this.executorList.length && !this.breakController?.isBreak; index++) {
            await budget.ready(this.abortController);
            budget.operation(this.abortController);
            const executor = this.executorList[index];
            const binding = parsedCommands.get(executor);
            if (budget.options.commandView && binding?.registry !== budget.options.registry) {
                throw new Error('Only verified commands from this script can execute.');
            }
            const command = binding?.command ?? executor.command;
            this.onProgress?.(done, this.commandCount);
            budget.check(this.abortController);
            if (debug) {
                debug.setExecutor(executor);
                debug.namedArguments = undefined;
                debug.unnamedArguments = undefined;
            }
            if (executor.isBreakPoint) {
                done++;
                breakpoint = true;
                continue;
            }
            if (debug) {
                const immediate = executor.namedArgumentList.some(argument => argument.value instanceof SlashCommandClosure && argument.value.executeNow)
                    || executor.unnamedArgumentList.some(argument => argument.value instanceof SlashCommandClosure && argument.value.executeNow);
                if (breakpoint) {
                    if (immediate) await this.stopAt(executor);
                    else { debug.isStepping = true; debug.stepStack[debug.stepStack.length - 1] = true; }
                } else if (debug.testStepping(this)) {
                    debug.isSteppingInto = false;
                    if (immediate) await this.stopAt(executor);
                }
            }
            breakpoint = false;
            const args: NativeSlashArguments = Object.assign(Object.create(null), {
                _scope: this.scope,
                _parserFlags: executor.parserFlags,
                _abortController: this.abortController,
                _debugController: debug,
                _hasUnnamedArgument: executor.unnamedArgumentList.length > 0,
                _parseClosure: (text: string) => {
                    const child = new NativeParser(text, budget.options.registry, budget, executor.parserFlags, this.abortController).parse();
                    child.scope.parent = this.scope;
                    child.debugController = debug;
                    return child;
                },
                _executeSubcommand: async (text: string, scope: SlashCommandScope = this.scope) => {
                    await budget.ready(this.abortController);
                    const child = new NativeParser(text, budget.options.registry, budget, executor.parserFlags, this.abortController).parse();
                    child.scope.parent = scope;
                    child.breakController = this.breakController;
                    child.debugController = debug;
                    const result = await budget.wait(child.execute(), this.abortController);
                    await budget.ready(this.abortController);
                    return result;
                },
            });
            // Named assignments can legally be repeated; only acceptsMultiple
            // definitions collect arrays, all other assignments take the last value.
            let expandedLength = 0;
            let onSubProgress: SlashCommandClosure['onProgress'];
            for (const argument of executor.namedArgumentList) {
                const values = await this.resolve(argument.value);
                if (argument.value instanceof SlashCommandClosure) {
                    onSubProgress ??= subDone => this.onProgress?.(done + subDone, this.commandCount);
                    if (values instanceof SlashCommandClosure) values.onProgress = onSubProgress;
                }
                expandedLength += budget.bound(values);
                if (expandedLength > budget.limits.maxOutputLength) throw new SlashCommandLimitError('Slash argument expansion limit exceeded.');
                for (const value of Array.isArray(values) ? values : [values]) {
                    const definition = command.namedArgumentList.find(it => it.name === argument.name);
                    if (definition?.acceptsMultiple) {
                        const current = args[argument.name];
                        if (Array.isArray(current)) current.push(value);
                        else args[argument.name] = [value];
                    } else args[argument.name] = value;
                }
            }
            let value: ResolvedValue = '';
            if (executor.unnamedArgumentList.length === 0) {
                if (index > 0 && executor.injectPipe) {
                    const pipe = this.scope.pipe;
                    value = typeof pipe === 'string' || pipe instanceof SlashCommandClosure ? pipe : JSON.stringify(pipe) ?? '';
                    args._hasUnnamedArgument = this.scope.pipe !== null && this.scope.pipe !== undefined;
                }
            } else {
                const values: ResolvedValue[] = [];
                for (const argument of executor.unnamedArgumentList) {
                    const resolved = await this.resolve(argument.value);
                    if (argument.value instanceof SlashCommandClosure) {
                        onSubProgress ??= subDone => this.onProgress?.(done + subDone, this.commandCount);
                        if (resolved instanceof SlashCommandClosure) resolved.onProgress = onSubProgress;
                    }
                    expandedLength += budget.bound(resolved);
                    if (expandedLength > budget.limits.maxOutputLength) throw new SlashCommandLimitError('Slash argument expansion limit exceeded.');
                    values.push(resolved);
                }
                // Source arrays produced by macro substitution remain arrays when
                // passed as a single argument; do not stringify closure objects.
                value = command.splitUnnamedArgument ? values as Value[]
                    : values.length === 1 ? values[0]
                        : values.some(it => it instanceof SlashCommandClosure) ? values as Value[] : values.join('');
            }
            if (command.splitUnnamedArgument && !Array.isArray(value)) value = [value];
            await budget.ready(this.abortController);
            if (executor.isBreak) {
                this.scope.pipe = value ?? this.scope.pipe;
                done += this.executorList.length - index;
                if (this.breakController) { this.breakController.break(); break; }
                continue;
            }
            if (debug) {
                debug.namedArguments = args;
                debug.unnamedArguments = value;
                if (debug.testStepping(this)) {
                    debug.isSteppingInto = false;
                    await this.stopAt(executor);
                }
            }
            args._defer = budget.options.defer ? operation => {
                budget.operation(this.abortController);
                return budget.options.defer!(async () => {
                    const signal = budget.options.signal;
                    const cancel = () => {
                        if (!this.abortController.signal.aborted) this.abortController.abort(String(signal?.reason ?? 'Aborted'));
                    };
                    signal?.addEventListener('abort', cancel, { once: true });
                    if (signal?.aborted) cancel();
                    try {
                        await budget.ready(this.abortController);
                        budget.check(this.abortController);
                        return await budget.wait(operation(), this.abortController);
                    } finally { signal?.removeEventListener('abort', cancel); }
                });
            } : undefined;
            // Source binds literal progress only after argument resolution. The
            // scope-isolated argument copies above receive that same handler;
            // already-executed immediate closures keep their earlier snapshot.
            for (const argument of executor.namedArgumentList) if (argument.value instanceof SlashCommandClosure) argument.value.onProgress = onSubProgress;
            for (const argument of executor.unnamedArgumentList) if (argument.value instanceof SlashCommandClosure) argument.value.onProgress = onSubProgress;
            let output: unknown;
            const stepping = debug?.testStepping(this) ?? false;
            if (debug) debug.isStepping = debug.isSteppingInto;
            try {
                output = await budget.callback(command, args, value, this.abortController);
            } catch (error) {
                if (error instanceof Cancelled || error instanceof SlashCommandLimitError) throw error;
                throw new SlashCommandExecutionError(error, error instanceof Error ? error.message : String(error), executor.name, executor.start, executor.end, this.fullText.slice(executor.start, executor.end), this.fullText);
            } finally {
                if (debug) {
                    debug.namedArguments = undefined;
                    debug.unnamedArguments = undefined;
                    debug.isStepping = stepping;
                }
            }
            // Mandatory fence before publishing pipe or starting any next command.
            await budget.ready(this.abortController);
            if (output === null || output === undefined) output = '';
            else if (typeof output !== 'string' && !(output instanceof SlashCommandClosure)) output = JSON.stringify(output) ?? '';
            budget.bound(output);
            this.scope.pipe = output;
            done += executorCommandCount(executor);
            this.onProgress?.(done, this.commandCount);
            budget.check(this.abortController);
        }
        const pipe = this.scope.pipe instanceof SlashCommandClosure ? this.scope.pipe.toString() : String(this.scope.pipe ?? '');
        budget.bound(pipe);
        return Object.assign(new SlashCommandClosureResult(), { pipe, isBreak: this.breakController?.isBreak ?? false });
    }
}

/** Recursive-descent port of upstream parser methods. Delimiter tests deliberately
 * consume escape prefixes exactly like upstream's jumpedEscapeSequence cursor. */
class NativeParser {
    private index = 0;
    private jumpedEscapeSequence = false;
    private scope?: SlashCommandScope;
    private trailingWhitespaceStart = 0;
    private closure?: SlashCommandClosure;
    private depth = 0;
    private serial = 0;
    private flags: Record<number, boolean>;
    private macroDepth = new Uint32Array(0);
    private backslashRun = new Uint32Array(0);
    private readonly parserContext = randomUUID();
    constructor(private text: string, private registry: SlashCommandRegistry, private budget: ExecutionBudget,
        flags: Record<number, boolean> = {}, private abortController = new SlashCommandAbortController(), private verifyNames = true) {
        this.flags = { [PARSER_FLAG.STRICT_ESCAPING]: false, [PARSER_FLAG.REPLACE_GETVAR]: false, ...flags };
    }
    private get char(): string { return this.text[this.index]; }
    private get endOfText(): boolean { return this.index >= this.text.length || (this.index + 1 < this.text.length && this.index >= this.trailingWhitespaceStart); }
    private error(message: string): never { throw new SlashCommandParserError(`${message} at position ${this.index}`, this.text, this.index); }
    parse(): SlashCommandClosure {
        if (typeof this.text !== 'string') throw new TypeError('Slash source must be a string.');
        if (this.text.length > this.budget.limits.maxInputLength) throw new SlashCommandLimitError('Slash input limit exceeded.');
        this.budget.check(this.abortController);
        // Preserve the source EOF check's nonempty whitespace suffix without
        // rescanning the remaining text at every newline in a quoted value.
        this.trailingWhitespaceStart = this.text.length;
        while (this.trailingWhitespaceStart > 0 && /\s/.test(this.text[this.trailingWhitespaceStart - 1])) this.trailingWhitespaceStart--;
        // The upstream scanner rescans the entire prefix at each pipe. Cache the
        // same raw-brace depth once to keep adversarial pipe-heavy input linear.
        this.macroDepth = new Uint32Array(this.text.length + 1);
        this.backslashRun = new Uint32Array(this.text.length + 1);
        for (let index = this.text.length - 1; index >= 0; index--) {
            if (this.text[index] === '\\') this.backslashRun[index] = this.backslashRun[index + 1] + 1;
        }
        let macroDepth = 0;
        for (let index = 0; index < this.text.length; index++) {
            this.macroDepth[index + 1] = macroDepth;
            const pair = this.text.slice(index, index + 2);
            if (pair === '{{' || pair === '}}') {
                macroDepth = pair === '{{' ? macroDepth + 1 : Math.max(0, macroDepth - 1);
                if (macroDepth > this.budget.limits.maxDepth) this.error('Slash macro parse depth exceeded');
                this.macroDepth[++index + 1] = macroDepth;
            }
        }
        return this.parseClosure(true);
    }
    private take(length = 1): string {
        this.jumpedEscapeSequence = false;
        const content = this.text[this.index + length - 1];
        this.index += length;
        if ((this.index & 1023) === 0) this.budget.check(this.abortController);
        return content;
    }
    private discardWhitespace(): void {
        while (this.index < this.text.length && /\s/.test(this.char)) { this.take(); this.jumpedEscapeSequence = false; }
    }
    private testSymbol(sequence: string | RegExp, offset = 0): boolean {
        const escapeOffset = this.jumpedEscapeSequence ? -1 : 0;
        const position = this.index + offset + escapeOffset;
        let escapes = 0;
        if (this.flags[PARSER_FLAG.STRICT_ESCAPING]) {
            escapes = this.backslashRun[position] ?? 0;
        } else escapes = this.text[position] === '\\' ? 1 : 0;
        const remaining = this.text.slice(position + escapes);
        const matched = sequence instanceof RegExp ? new RegExp(`^${sequence.source}`).test(remaining) : remaining.startsWith(sequence);
        if (!matched) return false;
        if (escapes === 0) return true;
        if (!this.jumpedEscapeSequence && offset === 0) { this.index++; this.jumpedEscapeSequence = true; }
        return false;
    }
    private testClosureEnd(): boolean {
        if (!this.scope?.parent) return this.index >= this.text.length;
        if (!this.verifyNames && this.index >= this.text.length) return true;
        if (this.verifyNames && this.index + 1 >= this.text.length) this.error('Unclosed closure');
        return this.testSymbol(':}');
    }
    private parseClosure(isRoot = false): SlashCommandClosure {
        if (++this.depth > this.budget.limits.maxDepth) this.error('Slash parser closure depth exceeded');
        let injectPipe = true;
        if (!isRoot) this.take(2);
        const textStart = this.index;
        const closure = new SlashCommandClosure(this.scope, this.budget);
        closure.fullText = this.text;
        closure.parserContext = this.parserContext;
        closure.abortController = this.abortController;
        closure.debugController = this.budget.options.debugController;
        this.scope = closure.scope;
        const oldClosure = this.closure;
        this.closure = closure;
        this.discardWhitespace();
        while (this.testNamedArgument()) {
            const argument = this.parseNamedArgument();
            closure.argumentList.push(argument);
            this.scope.variableNames.push(argument.name);
            this.discardWhitespace();
        }
        while (!this.testClosureEnd()) {
            const start = this.index;
            if (this.testSymbol('/*')) this.parseBlockComment();
            else if (this.testSymbol(/\/[/#]/)) this.parseComment();
            else if (this.testSymbol('/parser-flag ')) this.parseParserFlag();
            else if (this.testSymbol('/:') && !this.testSymbol(':}', 1)) {
                closure.executorList.push(this.parseRunShorthand()); injectPipe = true;
            } else if (this.testSymbol(/\/breakpoint(?=\s*(?:\||:}|$))/)) {
                const command = closure.debugController ? this.newExecutor('breakpoint') : undefined;
                this.take('/breakpoint'.length);
                if (command) { command.isBreakPoint = true; command.end = this.index; closure.executorList.push(command); }
            } else if (this.testSymbol(/\/break(\s|\||$)/)) {
                const command = this.newExecutor('break');
                command.isBreak = true;
                this.take('/break'.length);
                this.discardWhitespace();
                if (!this.testCommandEnd()) command.unnamedArgumentList = this.parseUnnamedArgument(false);
                command.end = this.index;
                closure.executorList.push(command);
            } else if (this.testSymbol('/')) {
                const command = this.parseCommand();
                command.injectPipe = injectPipe;
                closure.executorList.push(command); injectPipe = true;
            } else while (!this.testCommandEnd()) this.take();
            this.discardWhitespace();
            if (this.testSymbol('|')) {
                this.take();
                if (this.testSymbol('|')) { injectPipe = false; this.take(); }
            }
            this.discardWhitespace();
            if (this.index === start) this.error('Parser made no progress');
        }
        closure.rawText = this.text.slice(textStart, this.index);
        if (!isRoot) this.take(2);
        if (this.testSymbol('()')) { this.take(2); closure.executeNow = true; }
        this.scope = closure.scope.parent;
        this.closure = oldClosure ?? closure;
        this.depth--;
        return closure;
    }
    private parseBlockComment(): void {
        if (++this.depth > this.budget.limits.maxDepth) this.error('Slash block comment depth exceeded');
        this.take(2);
        while (!this.testSymbol('*|')) {
            if (!this.verifyNames && this.index >= this.text.length) break;
            if (this.verifyNames && this.index + 1 >= this.text.length) this.error('Unclosed block comment');
            if (this.testSymbol('/*')) this.parseBlockComment();
            else this.take();
        }
        this.take(2);
        this.depth--;
    }
    private parseComment(): void {
        this.take(2);
        while (!this.testSymbol('|')) {
            if (!this.verifyNames && this.index >= this.text.length) break;
            if (this.verifyNames && this.endOfText) this.error('Unclosed comment');
            this.take();
        }
    }
    private parseParserFlag(): void {
        this.take(13);
        const arguments_ = this.parseUnnamedArgument(true);
        const flag = String(arguments_[0]?.value ?? '') as keyof typeof PARSER_FLAG;
        if (Object.hasOwn(PARSER_FLAG, flag)) this.flags[PARSER_FLAG[flag]] = /^(true|1|on|yes)$/i.test(String(arguments_[1]?.value ?? 'on'));
    }
    private newExecutor(name: string): Executor {
        const command = this.registry.commands[name] ?? ((name === 'break' || name === 'breakpoint') ? new SlashCommand() : undefined);
        if (!command && this.verifyNames) this.error(`Unknown command: "/${name}"`);
        const view = this.budget.options.commandView;
        const executor: Executor = { name, command: command && view ? view(command) : command!, source: randomUUID(), namedArgumentList: [], unnamedArgumentList: [], parserFlags: { ...this.flags }, injectPipe: true, start: this.index + 1, end: this.index };
        if (view && command && this.verifyNames) parsedCommands.set(executor, { registry: this.registry, command });
        return executor;
    }
    private parseRunShorthand(): Executor {
        const command = this.newExecutor('run');
        command.name = ':';
        this.take(2);
        command.unnamedArgumentList = [{ value: this.testSymbol('"') ? this.parseQuotedValue() : this.parseValue() }];
        this.discardWhitespace();
        while (this.testNamedArgument()) { command.namedArgumentList.push(this.parseNamedArgument()); this.discardWhitespace(); }
        this.discardWhitespace();
        if (!this.testCommandEnd()) this.error('Unexpected end of shorthand command');
        command.end = this.index;
        return command;
    }
    private testCommandEnd(): boolean {
        if (this.testClosureEnd()) return true;
        if (this.testSymbol('|') && this.macroDepth[this.index] === 0) return true;
        return false;
    }
    private parseCommand(): Executor {
        const start = this.index + 1;
        this.take();
        let name = '';
        while (!/\s/.test(this.char) && !this.testCommandEnd()) name += this.take();
        this.discardWhitespace();
        const command = this.newExecutor(name);
        command.start = start;
        while (this.testNamedArgument()) { command.namedArgumentList.push(this.parseNamedArgument()); this.discardWhitespace(); }
        this.discardWhitespace();
        if (!this.testCommandEnd()) {
            const rawArg = command.namedArgumentList.find(argument => argument.name === 'raw');
            const rawQuotes = command.command?.rawQuotes && rawArg ? !/^(false|0|off|no)$/i.test(String(rawArg.value)) : command.command?.rawQuotes;
            command.unnamedArgumentList = this.parseUnnamedArgument(Boolean(command.command?.unnamedArgumentList.length && command.command.splitUnnamedArgument), command.command?.splitUnnamedArgumentCount, rawQuotes);
            if (name === 'let') {
                const key = command.namedArgumentList.find(arg => arg.name === 'key')?.value ?? command.unnamedArgumentList[0]?.value;
                if (typeof key === 'string') this.scope!.variableNames.push(key);
            } else if (name === 'import') {
                const values = command.unnamedArgumentList;
                for (let i = 0; i < values.length; i++) {
                    if (i + 2 < values.length && values[i + 1].value === 'as') i += 2;
                    const key = values[i].value;
                    if (typeof key === 'string') this.scope!.variableNames.push(key);
                }
            }
        }
        if (!this.testCommandEnd()) this.error(`Unexpected end of command: "/${name}"`);
        command.end = this.index;
        return command;
    }
    private testNamedArgument(): boolean { return /^(\w+)=/.test(this.text.slice(this.index)); }
    private parseNamedArgument(): NamedAssignment {
        let name = '';
        while (/\w/.test(this.char) && this.index < this.text.length) name += this.take();
        this.take();
        let value: Value = '';
        if (this.testSymbol('{:')) value = this.parseClosure();
        else if (this.testSymbol('"')) value = this.parseQuotedValue();
        else if (this.testSymbol('[')) value = this.parseListValue();
        else if (!this.testSymbol(/\s/)) value = this.parseValue();
        return { name, value };
    }
    private parseUnnamedArgument(split: boolean, splitCount?: number, rawQuotes = false): Assignment[] {
        const wasSplit = split;
        let value = this.jumpedEscapeSequence ? this.take() : '';
        let isList = split;
        let listValues: Assignment[] = [];
        const listQuoted: boolean[] = [];
        let assignment: Assignment = { value: '', start: this.index };
        if (!split && !rawQuotes && this.testSymbol('"')) {
            assignment.value = this.parseQuotedValue(); assignment.end = this.index;
            isList = true; listValues.push(assignment); listQuoted.push(true);
            assignment = { value: '', start: this.index };
        }
        while (!this.testCommandEnd()) {
            if (split && splitCount && listValues.length >= splitCount) {
                split = false;
                if (this.testSymbol('"')) {
                    assignment.value = this.parseQuotedValue(); assignment.end = this.index;
                    listValues.push(assignment); listQuoted.push(true);
                    assignment = { value: '', start: this.index };
                }
                // The quoted remainder can end at EOF, a pipe or the enclosing
                // closure. Never consume that delimiter as ordinary body text.
                if (this.testCommandEnd()) break;
            }
            if (this.testSymbol('{:')) {
                isList = true;
                if (value.length > 0) {
                    assignment.value = value; listValues.push(assignment); listQuoted.push(false);
                    assignment = { value: '', start: this.index }; value = '';
                }
                assignment.start = this.index; assignment.value = this.parseClosure(); assignment.end = this.index;
                listValues.push(assignment); listQuoted.push(false);
                assignment = { value: '', start: this.index };
                if (split) this.discardWhitespace();
            } else if (split) {
                assignment.start = this.index;
                if (this.testSymbol('"')) { assignment.value = this.parseQuotedValue(); listQuoted.push(true); }
                else if (this.testSymbol('[')) { assignment.value = this.parseListValue(); listQuoted.push(false); }
                else if (!this.testSymbol(/\s/)) { assignment.value = this.parseValue(); listQuoted.push(false); }
                else this.error('Unexpected end of unnamed argument');
                assignment.end = this.index; listValues.push(assignment);
                assignment = { value: '', start: this.index }; this.discardWhitespace();
            } else { value += this.take(); assignment.end = this.index; }
        }
        if (isList && value.length > 0) { assignment.value = value; listValues.push(assignment); listQuoted.push(false); }
        if (isList) {
            const first = listValues[0];
            if (typeof first?.value === 'string') {
                if (!listQuoted[0]) first.value = first.value.trimStart();
                if (first.value.length === 0) { listValues.shift(); listQuoted.shift(); }
            }
            const last = listValues.at(-1);
            if (typeof last?.value === 'string') {
                if (!listQuoted.at(-1)) last.value = last.value.trimEnd();
                if (last.value.length === 0) { listValues.pop(); listQuoted.pop(); }
            }
            if (wasSplit && splitCount && splitCount + 1 < listValues.length) {
                const joined: Assignment = { value: '', start: listValues[splitCount].start, end: listValues.at(-1)?.end };
                for (let index = splitCount; index < listValues.length; index++) joined.value += listQuoted[index] ? `"${listValues[index].value}"` : String(listValues[index].value);
                listValues = [...listValues.slice(0, splitCount), joined];
            }
            return listValues;
        }
        assignment.value = this.replaceGetvar(value.trim());
        return [assignment];
    }
    private parseQuotedValue(): string {
        this.take();
        let value = '';
        while (true) {
            if (!this.verifyNames && this.testClosureEnd()) return this.replaceGetvar(value);
            if (this.verifyNames && this.endOfText) this.error('Unexpected end of quoted value');
            if (this.verifyNames && !this.flags[PARSER_FLAG.STRICT_ESCAPING] && this.testCommandEnd()) this.error('Unexpected end of quoted value');
            if (this.testSymbol('"')) break;
            value += this.take();
        }
        this.take();
        return this.replaceGetvar(value);
    }
    private parseListValue(): string {
        let value = this.take();
        while (!this.testSymbol(']')) {
            if (this.endOfText) this.error('Unexpected end of list value');
            value += this.take();
        }
        value += this.take();
        return this.replaceGetvar(value);
    }
    private parseValue(): string {
        let value = this.jumpedEscapeSequence ? this.take() : '';
        while (!this.testSymbol(/\s/) && !this.testCommandEnd()) value += this.take();
        return this.replaceGetvar(value);
    }
    private replaceGetvar(value: string): string {
        if (!this.flags[PARSER_FLAG.REPLACE_GETVAR]) return value;
        return value.replace(/{{(get(?:global)?var)::([^}]+)}}/gi, (_match, commandName: string, rawName: string) => {
            const pipeName = `_PARSER_PIPE_${this.parserContext}_${++this.serial}`;
            const variableName = `_PARSER_VAR_${this.parserContext}_${++this.serial}`;
            const append = (name: string, values: string[]) => {
                const executor = this.newExecutor(name);
                executor.unnamedArgumentList = values.map(value => ({ value }));
                this.closure!.executorList.push(executor);
            };
            append('let', [pipeName, '{{pipe}}']);
            append(commandName.toLowerCase(), [rawName.trim()]);
            append('let', [variableName, '{{pipe}}']);
            append('return', [`{{var::${pipeName}}}`]);
            return `{{var::${variableName}}}`;
        });
    }
}

export function parseNativeSlash(text: string, options: NativeSlashOptions, verifyNames: boolean): SlashCommandClosure {
    const controller = options.abortController ?? new SlashCommandAbortController();
    const budget = new ExecutionBudget(options, controller);
    return new NativeParser(text, options.registry, budget, options.parserFlags, controller, verifyNames).parse();
}

export async function executeNativeSlash(text: string | SlashCommandClosure, options: NativeSlashOptions): Promise<SlashCommandClosureResult> {
    const controller = options.abortController ?? new SlashCommandAbortController();
    const budget = new ExecutionBudget(options, controller);
    const cancel = () => {
        if (!controller.signal.aborted) controller.abort(String(options.signal?.reason ?? 'Aborted'));
    };
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) cancel();
    try {
        let closure: SlashCommandClosure;
        try {
            if (typeof text === 'string') {
                closure = new NativeParser(text, options.registry, budget, options.parserFlags, controller).parse();
                closure.scope.parent = options.scope;
                closure.onProgress = options.onProgress;
                closure.source = Object.hasOwn(options, 'source') ? options.source : null;
            } else {
                closure = text.getCopy();
                closureBudgets.set(closure, budget);
                closure.abortController = controller;
                closure.debugController = options.debugController;
            }
        } catch (error) {
            if (error instanceof Cancelled) return budget.boundResult(Object.assign(new SlashCommandClosureResult(), { isAborted: true, isQuietlyAborted: error.quiet, abortReason: error.reason }));
            if ((options.handleParserErrors ?? true) && error instanceof SlashCommandParserError) {
                if (options.onHandledError) await budget.wait(options.onHandledError('parser', error), controller);
                return budget.boundResult(new SlashCommandClosureResult());
            }
            throw error;
        }
        try {
            return budget.boundResult(await closure.execute());
        } catch (error) {
            if (options.handleExecutionErrors) {
                if (options.onHandledError) await budget.wait(options.onHandledError('execution', error), controller);
                return budget.boundResult(Object.assign(new SlashCommandClosureResult(), { isError: true, errorMessage: error instanceof Error ? error.message : String(error) }));
            }
            throw error;
        }
    } catch (error) {
        if (error instanceof Cancelled) return budget.boundResult(Object.assign(new SlashCommandClosureResult(), { isAborted: true, isQuietlyAborted: error.quiet, abortReason: error.reason }));
        throw error;
    } finally { options.signal?.removeEventListener('abort', cancel); }
}
