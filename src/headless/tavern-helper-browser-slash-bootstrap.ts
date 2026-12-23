import type { NativeTagImportPreview, NativeTagImportDecision } from './slash-tag-import.js';
import type { BrowserManualMessage, BrowserSenderChange, BrowserSourcePresetDeletion, BrowserSourcePresetRename, BrowserSourcePresetSave, BrowserSourcePresetListUpdate } from './tavern-helper-browser-slash-contract.js';

type BrowserSlashCommand = {
    [key: string]: unknown;
    name: string;
    callback: (...args: unknown[]) => unknown;
};
type BrowserSlashTimer = number | NodeJS.Timeout;
export type BrowserSlashExecutionDiagnostic = { type: 'parser' | 'execution'; line?: number; column?: number; hint?: string };
type BrowserSlashHost = {
    enabled: boolean;
    retireLoaders?(): void;
    SlashCommandParser: { commands: Record<string, BrowserSlashCommand> };
    SlashCommandAbortController: new () => BrowserSlashController;
    SlashCommandBreakController: new () => BrowserSlashBreakController;
    SlashCommandClosureResult: new () => { isError: boolean; errorMessage: string | undefined };
    SlashCommandExecutor: new (start?: number) => Record<string, unknown>;
    SlashCommandBreakPoint: new (start?: number) => Record<string, unknown>;
    SlashCommandNamedArgumentAssignment: new () => Record<string, unknown>;
    SlashCommandUnnamedArgumentAssignment: new () => Record<string, unknown>;
    SlashCommandScope?: { prototype: object };
    SlashCommandScopeVariableExistsError?: new (message: string) => Error;
    SlashCommandScopeVariableNotFoundError?: new (message: string) => Error;
    eventSource: { emit(event: string, ...args: unknown[]): unknown | Promise<unknown> };
    request(operation: string, args: object): Promise<unknown>;
    beforeStart?: () => unknown | Promise<unknown>;
    beforeCallback?: () => unknown | Promise<unknown>;
    afterCallback?: () => unknown | Promise<unknown>;
    substituteComposer?: (text: string) => string;
    sendComposer?(signal: AbortSignal): Promise<void>;
    retireMacros?: () => void;
    applySlashSwipe?: (index: number, message: Record<string, unknown>, deleted: boolean, selected: boolean, revision: string) => void;
    openDeleteMode?(deleteToolCalls: boolean): void;
    chooseBackground?(prompt: string, signal: AbortSignal): Promise<string | undefined>;
    applyPersonaCatalog?(action: string, id: string, previous: string, revision: string, active: () => void, chatRevision?: string): Promise<void>;
    selectPersona?(id: string, revision: string, active: () => void): Promise<string>;
    applyPersonaName?(username: string, revision: string, active: () => void): Promise<void>;
    inspectPersonaLock?(type: string): string;
    applyPersonaLock?(type: string, requested: boolean, revision: string, active: () => void, chatRevision?: string): Promise<void>;
    preparePersonaAvatar?(avatar: string, crop: boolean, signal: AbortSignal): Promise<string | null>;
    confirmPersona?(text: string, signal: AbortSignal): Promise<boolean>;
    preparePersonaSync?(ids: number[], length: number, name: string, avatar: string, check: () => void): (revision: string) => Promise<void>;
    prepareSlashDeletion?(ids: number[], length: number, name: string | undefined, check: () => void): Promise<(revision: string) => Promise<void>>;
    takeManualAttachments?(signal: AbortSignal): Promise<{ files: unknown[]; media: unknown[] } | undefined>;
    stageManualMessage?: (index: number, publication: { message: Record<string, unknown>; previousLength: number; redraw: boolean; revision: string }) => (check: () => void) => Promise<void>;
    applyNarratorName?: (name: string) => void;
    applyPickSeed?: (seed: number | string) => void;
    afterExecution?: () => unknown | Promise<unknown>;
    afterPresetSave?: (saved: unknown) => unknown | Promise<unknown>;
    withPresetChange?: (name: string, emit: () => Promise<void>) => unknown | Promise<unknown>;
    applyPromptOrder?: (order: unknown[]) => void;
    applySavedPresetState?: (state: { openai: unknown; presets: unknown; controls?: Array<{ key: string; value: unknown }> }) => void;
    applicationStarted?(completion: Promise<void>): void;
    chatInputState?(executing: boolean, controller: BrowserSlashController | null): void;
    executionError?(error: Error, diagnostic?: BrowserSlashExecutionDiagnostic): void | Promise<void>;
    executionDiagnostic?(message: string, diagnostic: BrowserSlashExecutionDiagnostic): void | Promise<void>;
};
type BrowserSlashScope = {
    [key: string]: unknown;
    variableNames: string[];
    variables: Record<string, unknown>;
    macros: Record<string, unknown>;
    parent?: BrowserSlashScope;
    _ownPipe: unknown;
    readonly allVariableNames: string[];
    readonly macroList: Array<{ key: string; value: unknown }>;
    pipe: unknown;
    getCopy(): BrowserSlashScope;
    setMacro(key: string, value: unknown, overwrite?: boolean): void;
    existsVariableInScope(key: string): boolean;
    existsVariable(key: string): boolean;
    letVariable(key: string, value?: unknown): void;
    setVariable(key: string, value: unknown, index?: string | number | null, type?: string | null): unknown;
    getVariable(key: string, index?: string | number | null): unknown;
};
type BrowserSlashClosure = {
    [key: string]: unknown;
    executeNow: boolean;
    argumentList: unknown;
    providedArgumentList: unknown;
    readonly commandCount: number;
    rawText: string;
    fullText: string;
    parserContext: string;
    source: string | null | undefined;
    scope: BrowserSlashScope;
    breakController: BrowserSlashBreakController | null | undefined;
    sourceText?: string;
    copyOf?: string;
    execute(...args: unknown[]): Promise<unknown>;
    substituteParams(text: string, scope?: BrowserSlashScope): Promise<unknown>;
    getCopy(): BrowserSlashClosure;
};
type BrowserSlashCommandDescriptor = {
    commandId: string;
    names: string[];
    name: string;
    rawQuotes?: boolean;
    splitUnnamedArgument?: boolean;
    splitUnnamedArgumentCount?: number;
    namedArgumentList?: Array<{ name: string; acceptsMultiple?: boolean; aliasList?: string[]; typeList?: string[]; isRequired?: boolean }>;
    unnamedArgumentList?: Array<{ acceptsMultiple?: boolean; typeList?: string[]; isRequired?: boolean }>;
};
type BrowserSlashScopeSnapshot = { id: string; parent: string | null; variables: Record<string, unknown>; variableNames: string[]; macros: Record<string, unknown>; pipe: unknown };
type BrowserSlashBreakController = { isBreak: boolean; break(): void };
type BrowserSlashClosureSnapshot = { id: string; scope: string; breakController?: string | null; executeNow: boolean; argumentList: unknown; providedArgumentList: unknown; rawText: string; fullText: string; commandCount?: number; source?: unknown; copyOf?: string; sourceText?: string; context?: string };
type BrowserSlashGraph = { revision: number; scopes: BrowserSlashScopeSnapshot[]; closures: BrowserSlashClosureSnapshot[]; breakControllers?: Array<{ id: string; isBreak: boolean }> };
type BrowserSlashController = {
    addEventListener(type: string, callback: (event: Event) => void, options?: unknown): void;
    removeEventListener(type: string, callback: (event: Event) => void, options?: unknown): void;
    dispatchEvent(event: Event): boolean;
    readonly signal: { aborted: boolean; isQuiet: boolean; paused: boolean; reason: string | null };
    abort(reason?: string, isQuiet?: boolean): void;
    pause(reason?: string): void;
    continue(reason?: string): void;
};
type BrowserSlashDebugger = {
    stack: BrowserSlashClosure[]; cmdStack: Array<Record<string, unknown> | undefined>; stepStack: boolean[];
    isStepping: boolean; isSteppingInto: boolean; isSteppingOut: boolean;
    namedArguments?: unknown; unnamedArguments?: unknown;
    onBreakPoint: (closure: BrowserSlashClosure, executor: Record<string, unknown>) => unknown;
    awaitBreakPoint(closure: BrowserSlashClosure, executor: Record<string, unknown>): Promise<boolean>;
};
type BrowserSlashOwnership = { invocation?: BrowserSlashInvocation };
type BrowserSlashInvocation = {
    id: string;
    operation: string;
    personaLock?: string;
    pendingName?: string;
    pendingPersona?: { action: string; id: string; revision: string };
    stagedRows?: { receipt: 'deleted' | 'persona-synced'; apply: (revision: string) => Promise<void> };
    manual?: { index: number; revision: string; message: Record<string, unknown>; render?: (check: () => void) => Promise<void> };
    stopped: boolean;
    completed: boolean;
    ownership?: BrowserSlashOwnership;
    executionSettled: boolean;
    upload?: AbortController;
    callbackWork: number;
    stopError?: Error;
    cancelSent: boolean;
    dispatched: boolean;
    controlSequence: number;
    controlQueue?: Promise<void>;
    controlLifetime?: object;
    controlReady: Promise<void>;
    releaseControls(): void;
    controller?: BrowserSlashController;
    debugController?: BrowserSlashDebugger;
    debugExecutors?: Map<string, Record<string, unknown>>;
    rejectCancelled(error: Error): void;
    cancelled: Promise<never>;
    timers: Set<BrowserSlashTimer>;
    callbacks: Set<string>;
    pendingCallbacks: Set<string>;
    composers: Map<string, { input: HTMLTextAreaElement; draft: string }>;
    presetCallbacks: Set<string>;
    presetApplications: Array<{ resolve(): void; reject(error: Error): void }>;
    callbackTasks: Map<string, Promise<void>>;
    memberTasks: Map<string, Set<Promise<void>>>;
    calls: Set<string>;
    commands: BrowserSlashCommandDescriptor[];
    commandsById: Map<string, BrowserSlashCommand>;
    scopeObjects: Map<string, BrowserSlashScope>;
    closureObjects: Map<string, BrowserSlashClosure>;
    breakControllerObjects: Map<string, BrowserSlashBreakController>;
    callbackScopes: Map<string, BrowserSlashScope>;
    abortIds: WeakMap<object, () => unknown>;
    graphRevision: number;
    graphBaseline: string;
    externalAbort?: { aborted?: boolean; paused?: boolean; reason?: unknown; addEventListener?: (name: string, listener: () => void, options?: unknown) => void; removeEventListener?: (name: string, listener: () => void) => void };
    externalController?: { addEventListener?: (name: string, listener: () => void, options?: unknown) => void; removeEventListener?: (name: string, listener: () => void) => void };
    onAbort?: () => void;
    onPause?: () => void;
    onContinue?: () => void;
};
type BrowserSlashMarker = Record<string, unknown>;

export type BrowserReasoningMutationInput = { action: 'set'; at?: string | number | null; value: string } | { action: 'template'; name: string };
export type BrowserMessageFileRemovalResult = { remaining: number; deleted: boolean; url: string };
export type BrowserMessageMediaUnlinkResult = { remaining: number };
export type BrowserSlashFacade = {
    createScope(parent?: unknown): BrowserSlashScope;
    executeSlashCommandsWithOptions(command: string, options?: unknown): Promise<unknown>;
    executeSlashCommandsOnChatInput(command: string, options?: unknown): Promise<unknown>;
    branchChat(messageId: number): Promise<unknown>;
    createCheckpoint(messageId: number, name: string): Promise<unknown>;
    renameChat(oldFileName: string, newName: string): Promise<void>;
    readonly isExecutingCommandsFromChatInput: boolean;
    readonly commandsFromChatInputAbortController: BrowserSlashController | null;
    activateScriptButtons(): void;
    deactivateScriptButtons(): void;
    pauseScriptExecution(): void;
    stopScriptExecution(): void;
    mutatePreset(action: 'load' | 'delete' | 'rename' | 'import-raw', name: string, newNameOrContent?: string): Promise<boolean>;
    saveSourcePreset(args: BrowserSourcePresetSave): Promise<boolean>;
    deleteSourcePreset(args: BrowserSourcePresetDeletion): Promise<boolean>;
    renameSourcePreset(args: BrowserSourcePresetRename): Promise<boolean>;
    updateSourcePresetList(args: BrowserSourcePresetListUpdate): Promise<boolean>;
    mutateGroupMember(action: 'enable' | 'disable' | 'up' | 'down' | 'add' | 'remove', member: string): Promise<string>;
    setNarratorName(name: string, signal?: AbortSignal): Promise<string>;
    rerollPick(input: string, signal?: AbortSignal): Promise<string>;
    mutateTag(action: 'add' | 'remove', name: string | undefined, tagName: string): Promise<string>;
    previewTagImport(name?: string, mode?: string): Promise<NativeTagImportPreview | null>;
    importTags(name: string | undefined, mode: string | undefined, revision: string, decision: NativeTagImportDecision): Promise<string>;
    mutateReasoning(input: BrowserReasoningMutationInput, onSaved?: (revision: string) => void, signal?: AbortSignal): Promise<string>;
    editMessageSender(index: number, field: 'role' | 'name', value: string, onSaved?: (change: BrowserSenderChange, revision: string) => Promise<void>, signal?: AbortSignal): Promise<string>;
    truncateMessages(index: number, length: number, onSaved?: (revision: string) => Promise<void>): Promise<void>;
    mutateTokenizer(name: string, abortController?: unknown): Promise<string>;
    navigateMedia(messageId: number, message: Record<string, unknown>, direction: 'left' | 'right'): Promise<string>;
    setMediaDisplay(messageId: number, display: 'list' | 'gallery'): Promise<string>;
    setMediaCaption(messageId: number, mediaIndex: number, caption: string): Promise<string>;
    setMessageVisibility(messageIds: readonly number[], hidden: boolean, onSaved?: (revision: string) => void, signal?: AbortSignal): Promise<string>;
    removeMessageFile(messageId: number, fileIndex: number, onContinued?: (result: BrowserMessageFileRemovalResult) => unknown | Promise<unknown>): Promise<BrowserMessageFileRemovalResult>;
    unlinkMessageMedia(messageId: number, mediaIndex: number, all: boolean, onContinued?: (result: BrowserMessageMediaUnlinkResult) => unknown | Promise<unknown>): Promise<BrowserMessageMediaUnlinkResult>;
    sendSystemMessage(text: string, signal?: AbortSignal, topic?: string): Promise<string>;
    sendNarratorMessage(text: string, options: { name?: string; at?: string; compact?: string }, signal?: AbortSignal): Promise<Record<string, unknown> & { mes: string }>;
    sendCommentMessage(text: string, options: { at?: string; compact?: string }, signal?: AbortSignal): Promise<Record<string, unknown> & { mes: string }>;
    sendManualMessage(role: 'user' | 'assistant', text: string, options: BrowserManualMessage['options'], signal?: AbortSignal): Promise<(Record<string, unknown> & { mes: string }) | null>;
    isActive(): boolean;
    isClosure(value: unknown): boolean;
    dispose(): void;
};

/** Self-contained installer serialized into the approved source browser realm. */
export function installBrowserSlash(w: Pick<Window, 'crypto' | 'addEventListener'> & { console: Pick<Console, 'info'>; document?: Document; HTMLTextAreaElement?: typeof HTMLTextAreaElement; EventTarget?: typeof EventTarget; Event?: typeof Event }, host: BrowserSlashHost): BrowserSlashFacade {
    const MARK = '__browserSlash';
    const active = new Map<string, BrowserSlashInvocation>();
    const commandIds = new WeakMap<object, string>();
    const scopeIds = new WeakMap<object, string>();
    const closureIds = new WeakMap<object, string>();
    const breakControllerIds = new WeakMap<object, string>();
    const closureOwners = new WeakMap<BrowserSlashClosure, BrowserSlashInvocation>();
    const closureCounts = new WeakMap<BrowserSlashClosure, (count: number) => void>();
    // Completed data must not retain an entire invocation through the ownership table.
    const objectOwners = new WeakMap<object, BrowserSlashOwnership>();
    const functionMarkers = new WeakMap<Function, BrowserSlashMarker>();
    const errorDiagnostics = new WeakMap<Error, BrowserSlashExecutionDiagnostic>();
    const diagnosticFailures = new WeakSet<Error>();
    // The source module exposes one live table for the entire browser world, not a per-event descriptor.
    let presetControls: Record<string, unknown> | undefined;
    let disposed = false;
    type ChatRun = { input: HTMLTextAreaElement; form: HTMLElement; controller: BrowserSlashController | null; owner?: BrowserSlashInvocation; taskId?: unknown };
    let chatRun: ChatRun | undefined;
    const progressTimers = new Set<BrowserSlashTimer>();
    let randomBytes: Uint8Array | undefined;
    const uuid = () => {
        if (typeof w.crypto.randomUUID === 'function') return w.crypto.randomUUID();
        const bytes = w.crypto.getRandomValues(randomBytes ??= new Uint8Array(16));
        bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
        const hex = '0123456789abcdef'; let value = '';
        for (let i = 0; i < bytes.length; i++) { if (i === 4 || i === 6 || i === 8 || i === 10) value += '-'; value += hex[bytes[i] >>> 4] + hex[bytes[i] & 15]; }
        return value;
    };
    const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
    const errorOf = (error: unknown) => error instanceof Error ? error : new Error(String(error));
    const validateDiagnostic = (message: unknown, value: unknown): BrowserSlashExecutionDiagnostic => {
        if (!object(value) || !plain(value) || !Object.hasOwn(value, 'type')
            || Reflect.ownKeys(value).some(key => typeof key !== 'string' || !['type', 'line', 'column', 'hint'].includes(key)
                || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'))
            || (value.type !== 'parser' && value.type !== 'execution')) throw new TypeError('Invalid browser Slash execution diagnostic metadata.');
        const positioned = Object.hasOwn(value, 'line');
        if (positioned !== Object.hasOwn(value, 'column') || (positioned
            && (typeof value.line !== 'number' || !Number.isFinite(value.line) || value.line < 0
                || typeof value.column !== 'number' || !Number.isFinite(value.column) || value.column < 0))) throw new TypeError('Browser Slash diagnostic line and column must be paired finite nonnegative numbers.');
        let bytes = 0;
        const text = (input: unknown): input is string => {
            if (typeof input !== 'string' || input.length > 65536 || input.includes('\0')) return false;
            for (let index = 0; index < input.length; index++) {
                const code = input.charCodeAt(index), next = input.charCodeAt(index + 1);
                if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) { bytes += 4; index++; }
                else bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
                if (bytes > 65536) return false;
            }
            return true;
        };
        if (!text(message) || (Object.hasOwn(value, 'hint') && !text(value.hint))) throw new TypeError('Browser Slash diagnostic text exceeds its UTF-8 budget or contains invalid text. No output was truncated.');
        return Object.freeze({
            type: value.type,
            ...(positioned ? { line: value.line as number, column: value.column as number } : {}),
            ...(Object.hasOwn(value, 'hint') ? { hint: value.hint as string } : {}),
        });
    };
    const presentDiagnostic = async (message: unknown, value: unknown) => {
        const diagnostic = validateDiagnostic(message, value);
        if (typeof host.executionDiagnostic !== 'function') throw new Error('Browser Slash structured errors require an execution diagnostic UI consumer.');
        await host.executionDiagnostic(message as string, diagnostic);
    };
    const terminalError = (value: unknown, fallback: string, requiresReview?: unknown): Error => {
        const failure = object(value) ? value : {};
        const error = Object.assign(new Error(typeof failure.message === 'string' ? failure.message : fallback), { code: failure.code, details: failure.details, requiresReview: failure.requiresReview ?? requiresReview });
        if (Object.hasOwn(failure, 'diagnostic')) {
            try { errorDiagnostics.set(error, validateDiagnostic(failure.message, failure.diagnostic)); }
            catch (cause) { const invalid = errorOf(cause); diagnosticFailures.add(invalid); throw invalid; }
        }
        return error;
    };
    const assertEnabled = () => {
        if (disposed) throw new Error('Managed browser Slash realm was disposed. Inspect the retained operation; do not replay it.');
        if (!host.enabled) throw new Error('Browser Slash execution requires explicit data approval in the selected browser context.');
    };
    const unwrap = (value: unknown): unknown => {
        if (object(value) && value.status === 'done' && Object.hasOwn(value, 'result')) return value.result;
        if (object(value) && typeof value.status === 'string' && value.status !== 'done') throw new Error('Managed browser Slash operation has no completed result.');
        return value;
    };
    const claimObject = (value: object, inv: BrowserSlashInvocation) => {
        const owner = objectOwners.get(value)?.invocation;
        if (owner && owner !== inv) throw new Error('Browser Slash scope or data is already owned by another active invocation.');
        const ownership = inv.ownership ??= {};
        ownership.invocation = inv;
        objectOwners.set(value, ownership);
    };
    const bindScope = (scope: BrowserSlashScope, inv: BrowserSlashInvocation) => {
        const previous = scopeIds.get(scope);
        if (!previous) throw new Error('Browser Slash scope must belong to this browser realm.');
        const owner = objectOwners.get(scope);
        claimObject(scope, inv);
        const id = owner && owner !== inv.ownership ? `browser:${uuid()}` : previous;
        scopeIds.set(scope, id); inv.scopeObjects.set(id, scope);
        return id;
    };
    const isBreakController = (value: object): value is BrowserSlashBreakController => typeof host.SlashCommandBreakController === 'function' && value instanceof host.SlashCommandBreakController;
    const breakControllerState = (controller: BrowserSlashBreakController): boolean => {
        const descriptor = Object.getOwnPropertyDescriptor(controller, 'isBreak');
        if (!descriptor || !Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'boolean') throw new TypeError('Browser Slash break controller isBreak must be a plain boolean data property.');
        return descriptor.value;
    };
    const bindBreakController = (controller: BrowserSlashBreakController, inv: BrowserSlashInvocation): string => {
        if (!isBreakController(controller)) throw new TypeError('A source Slash break controller must belong to this browser realm.');
        breakControllerState(controller);
        const owner = objectOwners.get(controller), previous = breakControllerIds.get(controller);
        claimObject(controller, inv);
        const id = !previous || owner && owner !== inv.ownership ? `browser:${uuid()}` : previous;
        breakControllerIds.set(controller, id); inv.breakControllerObjects.set(id, controller);
        if (inv.breakControllerObjects.size > 8192) throw new RangeError('Browser Slash callback graph exceeds its object limit.');
        return id;
    };
    const settle = (inv: BrowserSlashInvocation) => {
        inv.executionSettled = true;
        if (inv.callbackWork === 0 && inv.ownership) inv.ownership.invocation = undefined;
    };
    const ScopeVariableExistsError = host.SlashCommandScopeVariableExistsError ?? Error;
    const ScopeVariableNotFoundError = host.SlashCommandScopeVariableNotFoundError ?? Error;
    const scopePrototype: Pick<BrowserSlashScope, 'allVariableNames' | 'macroList' | 'pipe' | 'getCopy' | 'setMacro' | 'existsVariableInScope' | 'existsVariable' | 'letVariable' | 'setVariable' | 'getVariable'> & ThisType<BrowserSlashScope> = {
            get allVariableNames() { return [...new Set([...this.variableNames, ...(this.parent?.allVariableNames ?? [])])]; },
            get macroList() { return [...Object.keys(this.macros).map(key => ({ key, value: this.macros[key] })), ...(this.parent?.macroList ?? [])]; },
            get pipe() { return this._ownPipe ?? this.parent?.pipe; }, set pipe(value: unknown) { this._ownPipe = value; },
            getCopy(): BrowserSlashScope {
                const owner = objectOwners.get(this)?.invocation;
                const copy = makeScope(owner, this.parent);
                copy.variableNames = [...this.variableNames];
                copy.variables = Object.assign(Object.create(null), this.variables);
                copy.macros = Object.assign(Object.create(null), this.macros);
                copy._ownPipe = this._ownPipe;
                return copy;
            },
            setMacro(key, value, overwrite = true) { if (overwrite || !this.macroList.some(item => item.key === key)) this.macros[key] = value; },
            existsVariableInScope(key) { return Object.hasOwn(this.variables, key); },
            existsVariable(key) { return this.existsVariableInScope(key) || !!this.parent?.existsVariable(key); },
            letVariable(key, value = undefined) { if (this.existsVariableInScope(key)) throw new ScopeVariableExistsError(`Variable named "${key}" already exists.`); this.variables[key] = value; },
            setVariable(key, value, index = null, type = null) {
                if (!this.existsVariableInScope(key)) { if (this.parent) return this.parent.setVariable(key, value, index, type); throw new ScopeVariableNotFoundError(`No such variable: "${key}"`); }
                const convert = (item: unknown): unknown => {
                    if (typeof type !== 'string' || item !== null && typeof item === 'object' && closureIds.has(item)) return item;
                    switch (type.trim().toLowerCase()) {
                        case 'string': case 'str': return String(item);
                        case 'null': return null;
                        case 'undefined': case 'none': return undefined;
                        case 'number': return Number(item);
                        case 'int': return parseInt(String(item), 10);
                        case 'float': return parseFloat(String(item));
                        case 'boolean': case 'bool': return ['on', 'true', '1'].includes(String(item).trim().toLowerCase());
                        case 'list': case 'array': try { const parsed: unknown = JSON.parse(String(item)); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
                        case 'object': case 'dict': case 'dictionary': try { const parsed: unknown = JSON.parse(String(item)); return typeof parsed === 'object' ? parsed : {}; } catch { return {}; }
                        default: return item;
                    }
                };
                if (index !== null && index !== undefined) {
                    let target = this.variables[key], parsed = false;
                    try { target = JSON.parse(String(target)) as unknown; parsed = true; } catch { /* already structured */ }
                    if (target === null || (typeof target !== 'object' && typeof target !== 'function')) throw new TypeError(`Variable "${key}" cannot be indexed.`);
                    const numeric = Number(index), property = Number.isNaN(numeric) ? String(index) : String(numeric), converted = convert(value);
                    Object.defineProperty(target, property, Object.hasOwn(target, property) ? { value: converted } : { value: converted, enumerable: true, writable: true, configurable: true });
                    this.variables[key] = parsed ? JSON.stringify(target) : target;
                } else this.variables[key] = value;
                return value;
            },
            getVariable(key, index = null) {
                if (!this.existsVariableInScope(key)) { if (this.parent) return this.parent.getVariable(key, index); throw new ScopeVariableNotFoundError(`No such variable: "${key}"`); }
                let value = this.variables[key];
                if (index !== null && index !== undefined) {
                    try { value = JSON.parse(String(value)) as unknown; } catch { /* already structured */ }
                    const numeric = Number(index), property = Number.isNaN(numeric) ? String(index) : String(numeric);
                    value = value == null ? undefined : Object.getOwnPropertyDescriptor(Object(value), property)?.value;
                    return typeof value === 'object' ? JSON.stringify(value) : value ?? '';
                }
                return ((typeof value === 'string' && value.trim() === '') || Number.isNaN(Number(value))) ? (value || '') : Number(value);
            },
    };
    const sourceScopePrototype = host.SlashCommandScope?.prototype ?? scopePrototype;
    if (sourceScopePrototype !== scopePrototype) {
        const descriptors = Object.getOwnPropertyDescriptors(scopePrototype);
        for (const descriptor of Object.values(descriptors)) descriptor.enumerable = false;
        Object.defineProperties(sourceScopePrototype, descriptors);
    }
    const makeScope = (inv?: BrowserSlashInvocation, parent?: BrowserSlashScope): BrowserSlashScope => {
        const scope: BrowserSlashScope = Object.assign(Object.create(sourceScopePrototype), {
            variableNames: [], variables: Object.create(null), macros: Object.create(null), parent, _ownPipe: undefined,
        });
        scopeIds.set(scope, `browser:${uuid()}`);
        if (inv) claimObject(scope, inv);
        return scope;
    };
    const createScope = (parent?: unknown): BrowserSlashScope => {
        if (parent != null && (typeof parent !== 'object' || !scopeIds.has(parent))) throw new TypeError('A source Slash scope parent must belong to this browser realm.');
        return makeScope(undefined, parent == null ? undefined : parent as BrowserSlashScope);
    };
    const sourceValue = (value: unknown) => {
        if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > 4096 || value.includes('\0'))) throw new TypeError('Slash source label must be bounded text without NUL, null, or undefined.');
        return value === undefined ? { [MARK]: 'undefined' } : value;
    };
    const captureSource = (options: Record<string, unknown>) => sourceValue(Object.hasOwn(options, 'source') ? options.source : null);
    const makeClosure = (inv?: BrowserSlashInvocation, initial?: Partial<BrowserSlashClosure> & { context?: string }): BrowserSlashClosure => {
        let closure!: BrowserSlashClosure;
        let commandCount = initial?.commandCount;
        closure = {
            executeNow: initial?.executeNow === true,
            argumentList: initial?.argumentList ?? [], providedArgumentList: initial?.providedArgumentList ?? [],
            rawText: initial?.rawText ?? '', fullText: initial?.fullText ?? '', parserContext: initial?.context ?? initial?.parserContext ?? '',
            scope: initial?.scope ?? makeScope(inv), sourceText: initial?.sourceText, copyOf: initial?.copyOf,
            breakController: initial?.breakController,
            get commandCount() {
                if (commandCount === undefined) throw new Error('The parsed native Slash command count is not available until this closure has been synchronized.');
                return commandCount;
            },
            source: initial && Object.hasOwn(initial, 'source') ? initial.source : uuid(),
            execute(...args: unknown[]) {
                const owner = closureOwners.get(closure);
                if (!owner) return Promise.reject(new Error('This source closure is not bound to a Slash invocation.'));
                return owner.stopped && owner.completed
                    ? executeRetained(owner, closureIds.get(closure)!, args)
                    : callTask(owner, 'closure.execute', closureIds.get(closure)!, args);
            },
            substituteParams(text: string, scope = closure.scope) {
                const owner = closureOwners.get(closure);
                if (!owner) return Promise.reject(new Error('This source closure is not bound to a Slash invocation.'));
                return callTask(owner, 'closure.substituteParams', closureIds.get(closure)!, [text, scope]);
            },
            getCopy() {
                const owner = closureOwners.get(closure);
                const copy = makeClosure(owner, { ...closure, commandCount, scope: closure.scope.getCopy(), copyOf: closureIds.get(closure) });
                if (owner) owner.closureObjects.set(closureIds.get(copy)!, copy);
                return copy;
            },
            toString() { return `[Closure]${closure.executeNow ? '()' : ''}`; },
        };
        Object.defineProperty(closure, 'commandCount', { enumerable: false });
        closureCounts.set(closure, count => { commandCount = count; });
        closureIds.set(closure, `browser:${uuid()}`);
        if (inv) closureOwners.set(closure, inv);
        return closure;
    };
    const objectConstructor = Function.prototype.toString.call(Object);
    const plain = (value: object): value is Record<string, unknown> => {
        const prototype = Object.getPrototypeOf(value);
        if (prototype === null || prototype === Object.prototype) return true;
        const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor');
        return Object.getPrototypeOf(prototype) === null && typeof constructor?.value === 'function'
            && Function.prototype.toString.call(constructor.value) === objectConstructor;
    };
    const isAssignment = (value: object) => Object.getPrototypeOf(value) === host.SlashCommandNamedArgumentAssignment.prototype
        || Object.getPrototypeOf(value) === host.SlashCommandUnnamedArgumentAssignment.prototype;
    const resultConstructor = () => {
        if (typeof host.SlashCommandClosureResult !== 'function') throw new Error('The source realm SlashCommandClosureResult constructor is unavailable.');
        return host.SlashCommandClosureResult;
    };
    const restoreResult = (value: unknown): unknown => object(value) && plain(value)
        ? Object.setPrototypeOf(value, resultConstructor().prototype) : value;
    const encode = (value: unknown, inv: BrowserSlashInvocation, seen = new Set<object>(), depth = 0, scopeData = false): unknown => {
        if (depth > 96) throw new RangeError('Browser Slash value exceeds its structural limit.');
        if (value === undefined) return { [MARK]: 'undefined' };
        if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
        if (typeof value === 'number') return Number.isFinite(value) ? value : { [MARK]: 'number', value: String(value) };
        if (typeof value === 'function') {
            const marker = functionMarkers.get(value);
            if (!marker) throw new TypeError('Browser Slash cannot transfer an unregistered function.');
            if (typeof marker.context === 'string' && !inv.pendingCallbacks.has(marker.context)) throw new Error('Browser Slash function capability has expired.');
            return { ...marker };
        }
        if (typeof value !== 'object') throw new TypeError('Browser Slash value is not portable.');
        if (value === inv.debugController) return { [MARK]: 'debugController' };
        const scopeId = scopeIds.get(value);
        if (scopeId) return { [MARK]: 'scope', id: bindScope(value as BrowserSlashScope, inv) };
        const closureId = closureIds.get(value);
        if (closureId) {
            if (closureOwners.get(value as BrowserSlashClosure) !== inv) throw new Error('Native Slash closures cannot move between root invocations.');
            inv.closureObjects.set(closureId, value as BrowserSlashClosure); return { [MARK]: 'closure', id: closureId };
        }
        if (isBreakController(value)) return { [MARK]: 'breakController', id: bindBreakController(value, inv) };
        if (inv.abortIds.has(value)) throw new TypeError('A browser abort controller cannot be returned as portable data.');
        if (seen.has(value)) throw new TypeError('Browser Slash values cannot contain cycles.');
        seen.add(value);
        const owner = objectOwners.get(value)?.invocation;
        if (owner && owner !== inv) throw new Error('Browser Slash scope or data is already owned by another active invocation.');
        if (scopeData) claimObject(value, inv);
        let result: unknown;
        if (Array.isArray(value)) result = value.map(item => encode(item, inv, seen, depth + 1, scopeData));
        else {
            if (!plain(value) && !isAssignment(value) && !(typeof host.SlashCommandClosureResult === 'function' && Object.getPrototypeOf(value) === host.SlashCommandClosureResult.prototype)) throw new TypeError('Browser Slash cannot transfer a source object without a portable codec.');
            const entries = Object.keys(value).map(key => [key, encode((value as Record<string, unknown>)[key], inv, seen, depth + 1, scopeData)] as [string, unknown]);
            result = Object.hasOwn(value, MARK) ? { [MARK]: 'object', entries } : Object.fromEntries(entries);
        }
        seen.delete(value); return result;
    };
    const decode = (value: unknown, inv: BrowserSlashInvocation, depth = 0): unknown => {
        if (depth > 96) throw new RangeError('Browser Slash response exceeds its structural limit.');
        if (Array.isArray(value)) return value.map(item => decode(item, inv, depth + 1));
        if (!object(value)) return value;
        if (typeof value[MARK] !== 'string') {
            if (!plain(value)) throw new TypeError('Browser Slash response contains a non-portable object.');
            return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, decode(child, inv, depth + 1)]));
        }
        const kind = value[MARK];
        if (kind === 'undefined') return undefined;
        if (kind === 'debugController') {
            if (!inv.debugController || Object.keys(value).length !== 1) throw new Error('Unknown browser Slash debugger reference.');
            return inv.debugController;
        }
        if (kind === 'number') {
            if (value.value === 'NaN') return NaN;
            if (value.value === 'Infinity') return Infinity;
            if (value.value === '-Infinity') return -Infinity;
            throw new TypeError('Invalid browser Slash numeric value.');
        }
        if (kind === 'scope') {
            const scope = typeof value.id === 'string' ? inv.scopeObjects.get(value.id) : undefined;
            if (!scope) throw new Error('Unknown browser Slash scope reference.');
            return scope;
        }
        if (kind === 'closure') {
            const closure = typeof value.id === 'string' ? inv.closureObjects.get(value.id) : undefined;
            if (!closure) throw new Error('Unknown browser Slash closure reference.');
            return closure;
        }
        if (kind === 'breakController') {
            const controller = typeof value.id === 'string' ? inv.breakControllerObjects.get(value.id) : undefined;
            if (!controller) throw new Error('Unknown browser Slash break controller reference.');
            return controller;
        }
        if (kind === 'function') {
            if (typeof value.context !== 'string' || !inv.pendingCallbacks.has(value.context)) throw new TypeError('Invalid or expired browser Slash function capability.');
            const context = value.context;
            if (value.method === 'preset.save') {
                if (typeof value.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.id)) throw new TypeError('Invalid browser Slash preset-save capability.');
                const savePreset = (...args: unknown[]) => {
                    if (!inv.pendingCallbacks.has(context)) throw new Error('Browser Slash preset-save capability has expired.');
                    if (args.length > 3) throw new RangeError('Browser Slash preset save accepts at most three arguments.');
                    return callTask(inv, 'preset.save', value.id as string, args, context).then(async saved => {
                        check(inv);
                        await guarded(inv, Promise.resolve(host.afterPresetSave?.(saved)));
                        check(inv);
                    });
                };
                functionMarkers.set(savePreset, { [MARK]: 'function', method: 'preset.save', id: value.id, context });
                return savePreset;
            }
            if (value.method !== 'executeSubcommand' && value.method !== 'parseClosure') throw new TypeError('Unknown browser Slash function capability.');
            const fn = value.method === 'parseClosure'
                ? (text: string) => {
                    if (typeof text !== 'string') throw new TypeError('Closure source must be a string.');
                    const scope = inv.callbackScopes.get(context) ?? makeScope(inv);
                    const closure = makeClosure(inv, { scope, sourceText: text, context, fullText: text });
                    inv.closureObjects.set(closureIds.get(closure)!, closure);
                    return closure;
                }
                : (text: string, scope?: BrowserSlashScope) => callTask(inv, 'executeSubcommand', context, [text, scope], context);
            functionMarkers.set(fn, { [MARK]: 'function', method: value.method, context });
            return fn;
        }
        if (kind === 'abortController') {
            if (inv.controller) return inv.controller;
            const { SlashCommandAbortController } = host;
            if (typeof SlashCommandAbortController !== 'function') throw new Error('The source realm SlashCommandAbortController constructor is unavailable.');
            const lifetime = inv.controlLifetime;
            const checkController = () => {
                check(inv);
                if (!lifetime || lifetime !== inv.controlLifetime) throw new Error('This browser Slash controller invocation has finished.');
            };
            const controller = new class extends SlashCommandAbortController {
                abort(reason = 'No reason.', isQuiet = false) {
                    checkController();
                    if (chatRun?.owner === inv) chatRun.form.classList.add('script_aborted');
                    cancel(inv, `Slash command aborted: ${reason}`);
                    super.abort(reason, isQuiet);
                }
                pause(reason = 'No reason.') {
                    checkController();
                    queueControl(inv, 'pause', reason);
                    super.pause(reason);
                }
                continue(reason = 'No reason.') {
                    checkController();
                    queueControl(inv, 'continue', reason);
                    super.continue(reason);
                }
            }();
            Object.assign(controller.signal, { aborted: value.aborted === true, isQuiet: value.isQuiet === true, paused: value.paused === true, reason: typeof value.reason === 'string' ? value.reason : null });
            inv.abortIds.set(controller, () => controller.signal);
            return inv.controller = controller;
        }
        if (kind === 'object') {
            if (!Array.isArray(value.entries) || value.entries.length > 10000) throw new TypeError('Invalid escaped browser Slash object.');
            const result: Record<string, unknown> = Object.create(null);
            for (const entry of value.entries) {
                if (!Array.isArray(entry) || typeof entry[0] !== 'string') throw new TypeError('Invalid escaped browser Slash object entry.');
                result[entry[0]] = decode(entry[1], inv, depth + 1);
            }
            return result;
        }
        throw new TypeError('Unknown browser Slash value marker.');
    };
    const adoptInitialScope = (inv: BrowserSlashInvocation, input: unknown): BrowserSlashGraph & { root: string } => {
        if (!input || typeof input !== 'object' || !scopeIds.has(input)) throw new TypeError('Initial scope must be a source Slash scope from this browser realm.');
        const scopes = new Set<BrowserSlashScope>(), controllers = new Set<BrowserSlashBreakController>(), objects = new Set<object>(), ancestors = new Set<object>();
        let nodes = 0;
        const visit = (value: unknown, depth = 0): void => {
            if (++nodes > 100000 || depth > 96) throw new RangeError('Browser Slash initial scope exceeds its structural limit.');
            if (value === null || value === undefined || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return;
            if (typeof value === 'function') throw new TypeError('Browser Slash initial scope cannot contain functions or native function capabilities.');
            if (typeof value !== 'object') throw new TypeError('Browser Slash initial scope contains a non-portable value.');
            if (closureIds.has(value)) throw new TypeError('Native Slash closures cannot move between root invocations in an initial scope.');
            const owner = objectOwners.get(value)?.invocation;
            if (owner && owner !== inv) throw new Error('Browser Slash scope or data is already owned by another active invocation.');
            if (ancestors.has(value)) throw new TypeError('Browser Slash initial scope contains a cycle.');
            if (objects.has(value)) return;
            objects.add(value); ancestors.add(value);
            if (isBreakController(value)) {
                breakControllerState(value);
                controllers.add(value);
                if (controllers.size > 8192) throw new RangeError('Browser Slash initial scope exceeds its object limit.');
            } else if (scopeIds.has(value)) {
                const scope = value as BrowserSlashScope;
                for (const key of ['parent', 'variableNames', 'variables', 'macros', '_ownPipe']) {
                    if (!Object.hasOwn(Object.getOwnPropertyDescriptor(scope, key) ?? {}, 'value')) throw new TypeError('Browser Slash initial scope fields must be plain data properties.');
                }
                scopes.add(scope);
                if (scopes.size > 8192) throw new RangeError('Browser Slash initial scope exceeds its object limit.');
                if (scope.parent != null && (typeof scope.parent !== 'object' || !scopeIds.has(scope.parent))) throw new TypeError('Browser Slash scope parent must belong to this browser realm.');
                if (!Array.isArray(scope.variableNames) || !scope.variableNames.every(name => typeof name === 'string') || !object(scope.variables) || !plain(scope.variables) || !object(scope.macros) || !plain(scope.macros)) throw new TypeError('Invalid browser Slash initial scope fields.');
                visit(scope.parent, depth + 1); visit(scope.variableNames, depth + 1);
                visit(scope.variables, depth + 1); visit(scope.macros, depth + 1); visit(scope._ownPipe, depth + 1);
            } else {
                const array = Array.isArray(value);
                if (!array && !plain(value) && !isAssignment(value)) throw new TypeError('Browser Slash initial scope contains a non-portable source object.');
                if (array && Object.keys(value).length !== value.length) throw new TypeError('Browser Slash initial scope arrays must be dense portable arrays.');
                for (const key of Reflect.ownKeys(value)) {
                    if (array && key === 'length') continue;
                    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
                    if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value') || array && (!/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) throw new TypeError('Browser Slash initial scope data must have plain enumerable fields.');
                    visit(descriptor.value, depth + 1);
                }
            }
            ancestors.delete(value);
        };
        visit(input);
        for (const scope of scopes) { const id = `browser:${uuid()}`; scopeIds.set(scope, id); inv.scopeObjects.set(id, scope); }
        for (const controller of controllers) bindBreakController(controller, inv);
        for (const value of objects) claimObject(value, inv);
        const graph = snapshotGraph(inv);
        inv.graphBaseline = graphFingerprint(graph);
        return { ...graph, root: scopeIds.get(input)! };
    };
    const snapshotGraph = (inv: BrowserSlashInvocation): BrowserSlashGraph => {
        if (inv.scopeObjects.size > 8192 || inv.closureObjects.size > 8192 || inv.breakControllerObjects.size > 8192) throw new RangeError('Browser Slash callback graph exceeds its object limit.');
        const scopes = new Map<string, BrowserSlashScopeSnapshot>();
        const closures = new Map<string, BrowserSlashClosureSnapshot>();
        let previousCount = -1;
        while (previousCount !== inv.scopeObjects.size + inv.closureObjects.size) {
            previousCount = inv.scopeObjects.size + inv.closureObjects.size;
            for (const [id, scope] of inv.scopeObjects) {
                if (scopeIds.get(scope) !== id) throw new Error('A native Slash scope has moved to another root invocation.');
                claimObject(scope, inv);
                const ancestors = new Set<BrowserSlashScope>();
                for (let current: BrowserSlashScope | undefined = scope; current; current = current.parent) {
                    if (ancestors.has(current)) throw new Error('Browser Slash scope graph contains a parent cycle.');
                    if (ancestors.size >= 96) throw new RangeError('Browser Slash scope ancestry exceeds its structural limit.');
                    ancestors.add(current);
                }
                const parentId = scope.parent ? bindScope(scope.parent, inv) : undefined;
                claimObject(scope.variableNames, inv);
                scopes.set(id, { id, parent: parentId ?? null, variables: encode(scope.variables, inv, undefined, 0, true) as Record<string, unknown>, variableNames: scope.variableNames.slice(), macros: encode(scope.macros, inv, undefined, 0, true) as Record<string, unknown>, pipe: encode(scope._ownPipe, inv, undefined, 0, true) });
            }
            for (const [id, closure] of inv.closureObjects) {
                const scopeId = bindScope(closure.scope, inv);
                closures.set(id, { id, scope: scopeId, breakController: closure.breakController == null ? null : bindBreakController(closure.breakController, inv), executeNow: closure.executeNow, argumentList: encode(closure.argumentList, inv, undefined, 0, true), providedArgumentList: encode(closure.providedArgumentList, inv, undefined, 0, true), rawText: closure.rawText, fullText: closure.fullText, source: sourceValue(closure.source), ...(closure.copyOf ? { copyOf: closure.copyOf } : {}), ...(typeof closure.sourceText === 'string' ? { sourceText: closure.sourceText, context: closure.parserContext } : {}) });
            }
        }
        if (scopes.size > 8192 || closures.size > 8192) throw new RangeError('Browser Slash callback graph exceeds its object limit.');
        const breakControllers = Array.from(inv.breakControllerObjects, ([id, controller]) => {
            if (breakControllerIds.get(controller) !== id) throw new Error('A native Slash break controller has moved to another root invocation.');
            claimObject(controller, inv);
            return { id, isBreak: breakControllerState(controller) };
        });
        return { revision: inv.graphRevision, scopes: [...scopes.values()], closures: [...closures.values()], breakControllers };
    };
    const graphFingerprint = (graph: BrowserSlashGraph) => JSON.stringify({ scopes: graph.scopes, closures: graph.closures, breakControllers: graph.breakControllers });
    const currentFingerprint = (inv: BrowserSlashInvocation) => graphFingerprint(snapshotGraph(inv));
    const assertGraphStable = (inv: BrowserSlashInvocation) => {
        if (currentFingerprint(inv) !== inv.graphBaseline) {
            const message = 'Browser Slash scope or closure changed while a native task was in flight; the operation was cancelled to prevent a stale graph overwrite.';
            cancel(inv, message);
            throw inv.stopError!;
        }
    };
    const synchronizeData = (current: unknown, value: unknown, inv: BrowserSlashInvocation, depth = 0): unknown => {
        if (depth > 96) throw new RangeError('Browser Slash response exceeds its structural limit.');
        if (Array.isArray(value) && Array.isArray(current)) {
            current.length = value.length;
            for (let index = 0; index < value.length; index++) current[index] = synchronizeData(current[index], value[index], inv, depth + 1);
            return current;
        }
        if (object(value) && (typeof value[MARK] !== 'string' || value[MARK] === 'object') && object(current) && (plain(current) || isAssignment(current)) && !scopeIds.has(current) && !closureIds.has(current)) {
            const entries: Array<[string, unknown]> = value[MARK] === 'object' ? value.entries as Array<[string, unknown]> : Object.entries(value);
            if (!Array.isArray(entries) || entries.length > 10000 || !entries.every(entry => Array.isArray(entry) && typeof entry[0] === 'string')) throw new TypeError('Invalid escaped browser Slash object.');
            const keys = new Set(entries.map(([key]) => key));
            for (const key of Object.keys(current)) if (!keys.has(key)) delete current[key];
            for (const [key, child] of entries) Object.defineProperty(current, key, { value: synchronizeData(Object.getOwnPropertyDescriptor(current, key)?.value, child, inv, depth + 1), enumerable: true, configurable: true, writable: true });
            return current;
        }
        return decode(value, inv, depth);
    };
    const restoreAssignments = (current: unknown, value: unknown, Assignment: new () => Record<string, unknown>, inv: BrowserSlashInvocation): Record<string, unknown>[] => {
        const assignments = synchronizeData(current, value, inv);
        if (!Array.isArray(assignments)) throw new Error('Invalid native Slash argument assignments.');
        for (const assignment of assignments) {
            if (!object(assignment) || !plain(assignment) && !isAssignment(assignment)) throw new Error('Invalid native Slash argument assignment.');
            if (Object.getPrototypeOf(assignment) !== Assignment.prototype) Object.setPrototypeOf(assignment, Assignment.prototype);
        }
        return assignments;
    };
    const emptyExecutorArguments: unknown[] = [];
    const importGraph = (inv: BrowserSlashInvocation, input: unknown, allowAdvance = false) => {
        if (!object(input)) return;
        if (!Number.isSafeInteger(input.revision) || (input.revision as number) < inv.graphRevision || (!allowAdvance && input.revision !== inv.graphRevision)) throw new Error('Browser Slash graph revision is stale or invalid.');
        assertGraphStable(inv);
        const graph = input as unknown as BrowserSlashGraph;
        if (!Array.isArray(graph.scopes) || graph.scopes.length > 8192 || !Array.isArray(graph.closures) || graph.closures.length > 8192) throw new TypeError('Invalid browser Slash graph.');
        if (Object.hasOwn(graph, 'breakControllers') && (!Array.isArray(graph.breakControllers) || graph.breakControllers.length > 8192)) throw new TypeError('Invalid browser Slash break controller graph.');
        const breakControllerIdsInGraph = new Set<string>();
        let controllerCount = inv.breakControllerObjects.size;
        for (const item of graph.breakControllers ?? []) {
            if (!item || typeof item.id !== 'string' || breakControllerIdsInGraph.has(item.id) || typeof item.isBreak !== 'boolean') throw new TypeError('Invalid browser Slash break controller snapshot.');
            breakControllerIdsInGraph.add(item.id);
            if (!inv.breakControllerObjects.has(item.id) && ++controllerCount > 8192) throw new RangeError('Browser Slash callback graph exceeds its object limit.');
        }
        for (const item of graph.breakControllers ?? []) {
            let controller = inv.breakControllerObjects.get(item.id);
            if (!controller) {
                if (typeof host.SlashCommandBreakController !== 'function') throw new Error('The source realm SlashCommandBreakController constructor is unavailable.');
                controller = new host.SlashCommandBreakController();
                breakControllerIds.set(controller, item.id); inv.breakControllerObjects.set(item.id, controller); claimObject(controller, inv);
            }
            controller.isBreak = item.isBreak;
        }
        const scopeIdsInGraph = new Set<string>(), closureIdsInGraph = new Set<string>();
        for (const item of graph.scopes) {
            if (!item || typeof item.id !== 'string' || scopeIdsInGraph.has(item.id) || typeof item.parent !== 'string' && item.parent !== null || !object(item.variables) || !Array.isArray(item.variableNames) || !item.variableNames.every(name => typeof name === 'string') || !object(item.macros)) throw new TypeError('Invalid browser Slash scope snapshot.');
            scopeIdsInGraph.add(item.id);
            if (!inv.scopeObjects.has(item.id)) {
                const scope = makeScope(inv); scopeIds.set(scope, item.id); inv.scopeObjects.set(item.id, scope);
            }
        }
        for (const item of graph.closures) {
            if (!item || typeof item.id !== 'string' || closureIdsInGraph.has(item.id) || typeof item.scope !== 'string' || typeof item.rawText !== 'string' || typeof item.fullText !== 'string' || typeof item.executeNow !== 'boolean') throw new TypeError('Invalid browser Slash closure snapshot.');
            closureIdsInGraph.add(item.id);
            if (!inv.closureObjects.has(item.id)) {
                const closure = makeClosure(inv); closureIds.set(closure, item.id); inv.closureObjects.set(item.id, closure);
            }
        }
        for (const item of graph.closures) {
            const closure = inv.closureObjects.get(item.id)!;
            const scope = inv.scopeObjects.get(item.scope);
            if (!scope) throw new Error('Browser Slash closure references an unknown scope handle.');
            if (item.copyOf !== undefined && (!inv.closureObjects.has(item.copyOf) || item.copyOf === item.id)) throw new Error('Browser Slash closure references an unknown copied closure.');
            if (item.context !== undefined && (typeof item.context !== 'string' || !inv.callbacks.has(item.context))) throw new Error('Browser Slash closure references an unknown callback context.');
            if (item.sourceText !== undefined && (typeof item.sourceText !== 'string' || typeof item.context !== 'string')) throw new Error('Invalid browser Slash parsed-closure descriptor.');
            if (Object.hasOwn(item, 'breakController')) {
                if (item.breakController !== null && typeof item.breakController !== 'string') throw new TypeError('Invalid browser Slash closure break controller handle.');
                const controller = item.breakController === null ? undefined : inv.breakControllerObjects.get(item.breakController);
                if (item.breakController !== null && !controller) throw new Error('Browser Slash closure references an unknown break controller handle.');
                closure.breakController = controller;
            }
            closure.scope = scope; closure.executeNow = item.executeNow;
            closure.argumentList = restoreAssignments(closure.argumentList, item.argumentList, host.SlashCommandNamedArgumentAssignment, inv);
            closure.providedArgumentList = restoreAssignments(closure.providedArgumentList, item.providedArgumentList, host.SlashCommandNamedArgumentAssignment, inv);
            if (item.commandCount !== undefined) {
                if (!Number.isSafeInteger(item.commandCount) || item.commandCount < 0) throw new TypeError('Invalid native Slash command count.');
                closureCounts.get(closure)!(item.commandCount);
            }
            closure.rawText = item.rawText; closure.fullText = item.fullText; closure.copyOf = item.copyOf;
            closure.sourceText = item.sourceText; closure.parserContext = item.context ?? '';
            if (Object.hasOwn(item, 'source')) {
                const source = decode(item.source, inv);
                sourceValue(source);
                closure.source = source as string | null | undefined;
            }
        }
        for (const item of graph.scopes) {
            const scope = inv.scopeObjects.get(item.id)!;
            if (item.parent !== null && !inv.scopeObjects.has(item.parent)) throw new Error('Browser Slash scope references an unknown parent handle.');
            scope.parent = item.parent === null ? undefined : inv.scopeObjects.get(item.parent);
            scope.variableNames.length = item.variableNames.length;
            for (let index = 0; index < item.variableNames.length; index++) scope.variableNames[index] = item.variableNames[index];
            scope.variables = synchronizeData(scope.variables, item.variables, inv) as Record<string, unknown>;
            scope.macros = synchronizeData(scope.macros, item.macros, inv) as Record<string, unknown>;
            scope._ownPipe = synchronizeData(scope._ownPipe, item.pipe, inv);
        }
        for (const scope of inv.scopeObjects.values()) {
            const ancestors = new Set<BrowserSlashScope>();
            let current: BrowserSlashScope | undefined = scope;
            while (current) { if (ancestors.has(current)) throw new Error('Browser Slash scope graph contains a parent cycle.'); ancestors.add(current); current = current.parent; }
        }
        inv.graphRevision = graph.revision;
        inv.graphBaseline = currentFingerprint(inv);
    };
    const check = (inv: BrowserSlashInvocation) => {
        assertEnabled();
        if (!inv.stopped && inv.externalAbort?.aborted === true) cancel(inv, 'Browser Slash execution was aborted. Inspect the retained operation; do not replay it.');
        if (inv.stopped) throw inv.stopError ?? new Error('Browser Slash invocation is no longer active.');
    };
    const wait = (inv: BrowserSlashInvocation, ms: number) => Promise.race([new Promise<void>(resolve => {
        const timer = setTimeout(() => { inv.timers.delete(timer); resolve(); }, ms);
        inv.timers.add(timer);
    }), inv.cancelled]);
    const guarded = <T>(inv: BrowserSlashInvocation, promise: Promise<T>): Promise<T> => Promise.race([promise, inv.cancelled]);
    const queueControl = (inv: BrowserSlashInvocation, action: 'pause' | 'continue', reason: string) => {
        check(inv);
        if (typeof reason !== 'string' || reason.length > 4096 || inv.controlSequence >= 10000) {
            cancel(inv, 'Browser Slash control requires a reason within 4096 characters and at most 10000 ordered controls per invocation.');
            throw inv.stopError!;
        }
        const sequence = ++inv.controlSequence;
        const lifetime = inv.controlLifetime;
        const work = (inv.controlQueue ?? Promise.resolve()).then(async () => {
            check(inv);
            await guarded(inv, inv.controlReady);
            check(inv);
            if (lifetime !== inv.controlLifetime) throw new Error('This browser Slash control invocation has finished.');
            // Never replay a control whose native outcome may already have taken effect.
            const receipt = unwrap(await guarded(inv, Promise.resolve(host.request('slash.control', { invocationId: inv.id, sequence, action, reason }))));
            check(inv);
            if (lifetime !== inv.controlLifetime) throw new Error('This browser Slash control invocation has finished.');
            if (!object(receipt) || receipt.sequence !== sequence || receipt.paused !== (action === 'pause')) throw new Error('Native Slash control has no valid receipt.');
        }).catch(error => {
            if (!inv.stopped && lifetime === inv.controlLifetime) cancel(inv, `Slash control outcome is uncertain; it was not replayed. ${errorOf(error).message}`);
            throw inv.stopError ?? error;
        });
        inv.controlQueue = work;
        void work.then(() => { if (inv.controlQueue === work) inv.controlQueue = undefined; }, () => {});
    };
    const drainControls = async (inv: BrowserSlashInvocation) => {
        while (inv.controlQueue) {
            await guarded(inv, inv.controlQueue);
            check(inv);
        }
    };
    const importDebugger = (inv: BrowserSlashInvocation, reply: Record<string, unknown>) => {
        if (!Object.hasOwn(reply, 'debug')) return;
        const debug = inv.debugController, view = reply.debug;
        if (!debug || !object(view) || !Array.isArray(view.stack) || view.stack.length > 64 || !Array.isArray(view.cmdStack) || view.cmdStack.length > view.stack.length
            || !Array.isArray(view.stepStack) || view.stepStack.length !== view.stack.length || view.stepStack.some(value => typeof value !== 'boolean')
            || ['isStepping', 'isSteppingInto', 'isSteppingOut'].some(key => typeof view[key] !== 'boolean')) throw new Error('Invalid native Slash debugger snapshot.');
        const stack = view.stack.map(value => {
            const closure = decode(value, inv);
            if (!object(closure) || closureOwners.get(closure as BrowserSlashClosure) !== inv) throw new Error('Unknown native Slash debugger frame.');
            return closure as BrowserSlashClosure;
        });
        const commands = view.cmdStack.map(value => {
            const executor = decode(value, inv);
            if (executor === undefined) return undefined;
            if (!object(executor) || typeof executor.id !== 'string' || !executor.id || typeof executor.name !== 'string'
                || !Number.isSafeInteger(executor.start) || !Number.isSafeInteger(executor.end) || Number(executor.start) < 0 || Number(executor.end) < 0) throw new Error('Invalid native Slash debugger command.');
            const Constructor = executor.isBreakPoint === true ? host.SlashCommandBreakPoint : host.SlashCommandExecutor;
            const retained = inv.debugExecutors!.get(executor.id) ?? new Constructor(Number(executor.start));
            if (!(retained instanceof Constructor)) throw new Error('Native Slash debugger command changed its class identity.');
            if (!inv.debugExecutors!.has(executor.id) && inv.debugExecutors!.size >= 16384) throw new RangeError('Browser Slash debugger command budget exceeded.');
            const { source, namedArgumentList = [], unnamedArgumentList = [], ...fields } = executor;
            if (!Array.isArray(namedArgumentList) || !Array.isArray(unnamedArgumentList)) throw new Error('Invalid native Slash debugger argument assignments.');
            // Restore labels before arguments: snapshot import must not replay Source's
            // source setter on already-synchronized nested closure handles.
            const previousNamed = retained.namedArgumentList, previousUnnamed = retained.unnamedArgumentList;
            Object.assign(retained, fields, { namedArgumentList: emptyExecutorArguments, unnamedArgumentList: emptyExecutorArguments, command: host.SlashCommandParser.commands[executor.name] ?? { name: executor.name } });
            retained.source = source;
            const wire = value as Record<string, unknown>;
            retained.namedArgumentList = restoreAssignments(previousNamed, wire.namedArgumentList ?? [], host.SlashCommandNamedArgumentAssignment, inv);
            retained.unnamedArgumentList = restoreAssignments(previousUnnamed, wire.unnamedArgumentList ?? [], host.SlashCommandUnnamedArgumentAssignment, inv);
            inv.debugExecutors!.set(executor.id, retained);
            return retained;
        });
        debug.stack.splice(0, debug.stack.length, ...stack);
        debug.cmdStack.splice(0, debug.cmdStack.length, ...commands);
        debug.stepStack.splice(0, debug.stepStack.length, ...view.stepStack as boolean[]);
        debug.isStepping = view.isStepping as boolean; debug.isSteppingInto = view.isSteppingInto as boolean; debug.isSteppingOut = view.isSteppingOut as boolean;
        debug.namedArguments = decode(view.namedArguments, inv); debug.unnamedArguments = decode(view.unnamedArguments, inv);
        if (reply.kind === 'debugger' && typeof reply.callbackId === 'string' && object(debug.namedArguments) && object(debug.namedArguments._scope)) inv.callbackScopes.set(reply.callbackId, debug.namedArguments._scope as unknown as BrowserSlashScope);
    };
    const captureDebugger = (inv: BrowserSlashInvocation) => {
        const debug = inv.debugController;
        if (!debug) return undefined;
        if (['isStepping', 'isSteppingInto', 'isSteppingOut'].some(key => typeof debug[key as 'isStepping'] !== 'boolean')
            || debug.stepStack.length !== debug.stack.length || debug.stepStack.some(value => typeof value !== 'boolean')) throw new Error('Invalid browser Slash debugger continuation.');
        return { isStepping: debug.isStepping, isSteppingInto: debug.isSteppingInto, isSteppingOut: debug.isSteppingOut, stepStack: [...debug.stepStack] };
    };
    const cleanup = (inv: BrowserSlashInvocation) => {
        if (chatRun?.owner === inv) {
            const run = chatRun;
            run.form.classList.add('script_error');
            if (run.controller?.signal.aborted) run.form.classList.add('script_aborted');
            releaseChatInput(run);
        }
        inv.controlLifetime = undefined;
        inv.controlQueue = undefined;
        inv.controller = undefined;
        for (const timer of inv.timers) clearTimeout(timer);
        inv.timers.clear();
        inv.composers.clear();
        if (inv.debugController) {
            inv.debugController.stack.splice(0); inv.debugController.cmdStack.splice(0); inv.debugController.stepStack.splice(0);
            inv.debugController.namedArguments = undefined; inv.debugController.unnamedArguments = undefined;
            inv.debugExecutors?.clear();
        }
        if (inv.externalAbort && inv.onAbort) inv.externalAbort.removeEventListener?.('abort', inv.onAbort);
        if (inv.externalController && inv.onAbort) inv.externalController.removeEventListener?.('abort', inv.onAbort);
        if (inv.externalController && inv.onPause) inv.externalController.removeEventListener?.('pause', inv.onPause);
        if (inv.externalController && inv.onContinue) inv.externalController.removeEventListener?.('continue', inv.onContinue);
        active.delete(inv.id);
    };
    const cancel = (inv: BrowserSlashInvocation, reason: string, cause?: Error) => {
        if (inv.stopped) return false;
        inv.stopped = true; inv.stopError = new Error(reason);
        inv.upload?.abort();
        if (cause) {
            const diagnostic = errorDiagnostics.get(cause);
            if (diagnostic) errorDiagnostics.set(inv.stopError, diagnostic);
            if (diagnosticFailures.has(cause)) diagnosticFailures.add(inv.stopError);
        }
        for (const application of inv.presetApplications) application.reject(inv.stopError);
        inv.presetApplications.length = 0;
        cleanup(inv); inv.rejectCancelled(inv.stopError);
        if (inv.dispatched && !inv.cancelSent) {
            inv.cancelSent = true;
            try { void host.request('slash.cancel', { invocationId: inv.id }).catch(() => {}); } catch { /* cancellation is best effort */ }
        }
        return true;
    };
    const finish = (inv: BrowserSlashInvocation) => {
        inv.stopped = true; inv.completed = true;
        for (const application of inv.presetApplications) application.resolve();
        inv.presetApplications.length = 0;
        cleanup(inv);
    };
    const acknowledge = async (inv: BrowserSlashInvocation, callbackId: string, result?: unknown, error?: Error, presetListener = false) => {
        check(inv);
        const encodedResult = error && !presetListener ? undefined : encode(result, inv);
        const graph = snapshotGraph(inv);
        const fingerprint = graphFingerprint(graph);
        inv.graphBaseline = fingerprint;
        const debugState = error ? undefined : captureDebugger(inv);
        const wire = { invocationId: inv.id, callbackId, ...(error ? { error: { message: error.message, ...(presetListener ? { presetListener: true } : {}) }, ...(presetListener ? { result: encodedResult } : {}) } : { result: encodedResult }), ...(debugState ? { debugState } : {}), ...(inv.presetCallbacks.has(callbackId) ? { settingsToUpdate: encode(presetControls, inv) } : {}), ...graph };
        if (inv.controlQueue) {
            await drainControls(inv);
            check(inv);
            if (currentFingerprint(inv) !== fingerprint) {
                cancel(inv, 'Browser Slash scope or closure changed while callback acknowledgement waited for native control.');
                throw inv.stopError!;
            }
        }
        const receipt = await guarded(inv, Promise.resolve(host.request('slash.ack', wire)).then(unwrap));
        check(inv);
        if (currentFingerprint(inv) !== fingerprint) {
            cancel(inv, 'Browser Slash scope or closure changed during callback acknowledgement; the result was fenced.');
            throw inv.stopError!;
        }
        if (!object(receipt) || receipt.acknowledged !== true || !Number.isSafeInteger(receipt.revision) || (receipt.revision as number) < inv.graphRevision) throw new Error('Browser Slash callback acknowledgement has no valid receipt.');
        inv.graphRevision = Math.max(inv.graphRevision, receipt.revision as number);
    };
    const hasGraph = (value: Record<string, unknown>) => Number.isSafeInteger(value.revision) && Array.isArray(value.scopes) && Array.isArray(value.closures);
    const currentComposer = (): HTMLTextAreaElement => {
        const document = w.document;
        const constructor = w.HTMLTextAreaElement;
        const input = document?.querySelector('#send_textarea');
        if (!document || typeof constructor !== 'function' || !(input instanceof constructor)
            || input.ownerDocument !== document || !input.isConnected || input.disabled || input.readOnly) {
            throw new Error('The source send textarea is unavailable, detached, disabled or read-only.');
        }
        return input;
    };
    const capturedComposer = (inv: BrowserSlashInvocation, composerId: string): HTMLTextAreaElement => {
        const capture = inv.composers.get(composerId);
        if (!capture || currentComposer() !== capture.input || capture.input.value !== capture.draft) throw new Error('The source send textarea or its draft changed or was not opened for this invocation.');
        return capture.input;
    };
    const callback = async (inv: BrowserSlashInvocation, reply: Record<string, unknown>): Promise<void> => {
        const callbackId = reply.callbackId;
        if (typeof callbackId !== 'string' || callbackId.length === 0 || callbackId.length > 256) throw new Error('Invalid browser Slash callback identity.');
        if (inv.callbacks.has(callbackId)) return;
        if (inv.callbacks.size >= 16384) throw new RangeError('Browser Slash callback limit exceeded.');
        const afterPublication = reply.afterPublication === true;
        const savedMessage = Array.isArray(reply.args) && Number.isSafeInteger(reply.args[0]) && Number(reply.args[0]) >= 0
            && (inv.operation === 'messages.assistant' ? reply.event === 'message_received' && reply.args.length === 2 && reply.args[1] === 'command'
                : (inv.operation === 'messages.narrator' || inv.operation === 'messages.comment' || inv.operation === 'messages.user') && reply.event === 'message_sent' && reply.args.length === 1);
        const savedGroup = inv.operation === 'groups.member' && reply.event === 'group_updated'
            && Array.isArray(reply.args) && reply.args.length === 0;
        const savedPreset = (inv.operation === 'presets.mutate' || inv.operation === 'slash.start') && Array.isArray(reply.args)
            && (reply.event === 'oai_preset_changed_after' && reply.args.length === 0
                || reply.event === 'preset_changed' && reply.args.length === 1 && object(reply.args[0])
                    && Object.keys(reply.args[0]).length === 2 && reply.args[0].apiId === 'openai'
                    && typeof reply.args[0].name === 'string' && reply.args[0].name.length > 0);
        if (Object.hasOwn(reply, 'afterPublication') && (!afterPublication || reply.kind !== 'event' || !savedMessage && !savedGroup && !savedPreset)) throw new Error('Invalid saved narrator, comment, manual message, group or preset event callback.');
        const rowType = inv.operation === 'messages.narrator' ? 'narrator' : inv.operation === 'messages.comment' ? 'comment' : undefined;
        const manual = rowType !== undefined || inv.operation === 'messages.user' || inv.operation === 'messages.assistant';
        const assistant = inv.operation === 'messages.assistant';
        const stage = Object.hasOwn(reply, 'manualMessage'), render = Object.hasOwn(reply, 'manualRevision');
        if (stage || render || manual && reply.kind === 'event' && !afterPublication) {
            if (!manual || !host.stageManualMessage || afterPublication || reply.kind !== 'event' || stage === render || !Array.isArray(reply.args)) throw new Error('Invalid live manual message callback.');
            if (stage) {
                const value = reply.manualMessage;
                if (!savedMessage || inv.manual || !object(value) || !object(value.message) || value.message.is_user !== (inv.operation === 'messages.user')
                    || typeof value.message.mes !== 'string' || typeof value.message.name !== 'string' || !object(value.message.extra) || value.message.extra.type !== rowType
                    || typeof value.redraw !== 'boolean' || !Number.isSafeInteger(value.previousLength) || Number(value.previousLength) < reply.args[0]
                    || !value.redraw && value.previousLength !== reply.args[0] || typeof value.revision !== 'string' || !/^[a-f0-9]{64}$/.test(value.revision)) throw new Error('Invalid live manual message publication.');
            } else if (!inv.manual?.render || inv.manual.revision !== reply.manualRevision || reply.args[0] !== inv.manual.index
                || (assistant ? reply.event !== 'character_message_rendered' || reply.args.length !== 2 || reply.args[1] !== 'command'
                    : reply.event !== 'user_message_rendered' || reply.args.length !== 1)) throw new Error('Invalid live manual message render.');
        } else if (manual && afterPublication && inv.manual) throw new Error('Cannot retire a staged manual message.');
        inv.callbacks.add(callbackId); // Mark before user code so repeated poll observations never replay it.
        inv.pendingCallbacks.add(callbackId);
        inv.callbackWork++;
        const structuredDiagnostic = reply.kind === 'diagnostic' && Object.hasOwn(reply, 'diagnostic');
        const work = (async () => {
            check(inv);
            importGraph(inv, reply, true);
            importDebugger(inv, reply);
            // Saved events may settle under their retiring owner, never refresh
            // the obsolete plan or lend macro authority to their listeners.
            if (Object.hasOwn(reply, 'presetState')) {
                if (!afterPublication || !savedPreset || reply.event !== 'oai_preset_changed_after'
                    || !object(reply.presetState) || Object.keys(reply.presetState).some(key => !['openai', 'presets', 'controls'].includes(key))
                    || !object(reply.presetState.openai) || !object(reply.presetState.presets)
                    || Object.hasOwn(reply.presetState, 'controls') && (!Array.isArray(reply.presetState.controls) || reply.presetState.controls.length > 128
                        || reply.presetState.controls.some(item => !object(item) || Object.keys(item).length !== 2 || typeof item.key !== 'string' || !Object.hasOwn(item, 'value')))) throw new Error('Invalid saved preset snapshot.');
            }
            if (afterPublication) host.retireMacros?.();
            if (object(reply.presetState)) host.applySavedPresetState?.({ openai: reply.presetState.openai, presets: reply.presetState.presets,
                ...(Array.isArray(reply.presetState.controls) ? { controls: reply.presetState.controls as Array<{ key: string; value: unknown }> } : {}) });
            if (!afterPublication) await guarded(inv, Promise.resolve(host.beforeCallback?.()));
            check(inv);
            let result: unknown;
            let callbackError: unknown;
            let presetListenerError: Error | undefined;
            try {
                if (reply.kind === 'command') {
                    if (typeof reply.commandId !== 'string' || !Object.hasOwn(reply, 'args')) throw new Error('Invalid browser Slash command callback.');
                    const command = inv.commandsById.get(reply.commandId);
                    if (!command) throw new Error('Unknown browser Slash command identity in this invocation snapshot.');
                    const args = decode(reply.args, inv), value = decode(reply.value, inv);
                    if (!object(args)) throw new TypeError('Browser Slash command arguments must be an object.');
                    const scope = object(args._scope) ? args._scope as unknown as BrowserSlashScope : undefined;
                    if (scope && scopeIds.has(scope)) inv.callbackScopes.set(callbackId, scope);
                    const controller = object(args._abortController) ? args._abortController : undefined;
                    if (controller) inv.abortIds.set(controller, () => controller.signal);
                    const executeSubcommand = (text: string, targetScope?: BrowserSlashScope) => callTask(inv, 'executeSubcommand', callbackId, [text, targetScope], callbackId);
                    const parseClosure = (text: string) => {
                        if (typeof text !== 'string') throw new TypeError('Closure source must be a string.');
                        const closure = makeClosure(inv, { scope: scope ?? makeScope(inv), sourceText: text, context: callbackId, fullText: text });
                        inv.closureObjects.set(closureIds.get(closure)!, closure);
                        return closure;
                    };
                    functionMarkers.set(executeSubcommand, { [MARK]: 'function', method: 'executeSubcommand', context: callbackId });
                    functionMarkers.set(parseClosure, { [MARK]: 'function', method: 'parseClosure', context: callbackId });
                    args._executeSubcommand = executeSubcommand; args._parseClosure = parseClosure;
                    if (args._scope !== undefined && (!scope || !scopeIds.has(scope))) throw new Error('Unknown browser Slash callback scope.');
                    result = await command.callback.call(command, args, value);
                } else if (reply.kind === 'debugger') {
                    const debug = inv.debugController;
                    const closure = debug?.stack.at(-1), executor = debug?.cmdStack.at(-1);
                    if (!debug || !closure || !executor || !Object.hasOwn(reply, 'debug')) throw new Error('Invalid browser Slash breakpoint callback.');
                    const isStepping = await debug.awaitBreakPoint(closure, executor);
                    if (typeof isStepping !== 'boolean' || debug.stepStack.length !== debug.stack.length || debug.stepStack.some(value => typeof value !== 'boolean')
                        || ['isSteppingInto', 'isSteppingOut'].some(key => typeof debug[key as 'isSteppingInto' | 'isSteppingOut'] !== 'boolean')) throw new Error('Invalid browser Slash debugger continuation.');
                    result = isStepping;
                } else if (reply.kind === 'diagnostic' && typeof reply.message === 'string') {
                    if (Object.hasOwn(reply, 'diagnostic')) await presentDiagnostic(reply.message, reply.diagnostic);
                    else w.console.info(reply.message);
                } else if (reply.kind === 'event' && typeof reply.event === 'string' && Array.isArray(reply.args)) {
                    const args = decode(reply.args, inv);
                    if (!Array.isArray(args)) throw new TypeError('Invalid browser Slash event arguments.');
                    if (stage) {
                        const value = reply.manualMessage as Parameters<NonNullable<BrowserSlashHost['stageManualMessage']>>[1];
                        const index = args[0] as number;
                        inv.manual = { index, revision: value.revision, message: value.message, render: host.stageManualMessage!(index, value) };
                    } else if (render) {
                        await guarded(inv, inv.manual!.render!(() => check(inv)));
                        check(inv);
                        inv.manual!.render = undefined;
                    }
                    const presetBefore = reply.event === 'oai_preset_changed_before';
                    if (presetBefore) {
                        if (args.length !== 1 || !object(args[0]) || !object(args[0].settingsToUpdate)) throw new TypeError('Invalid browser preset control table.');
                        presetControls ??= args[0].settingsToUpdate;
                        args[0].settingsToUpdate = presetControls;
                        const settings = args[0].settings, save = args[0].savePreset;
                        if (!object(settings) || typeof save !== 'function') throw new TypeError('Invalid browser preset save capability.');
                        const completion = new Promise<void>((resolve, reject) => { inv.presetApplications.push({ resolve, reject }); });
                        // Observers are optional; failures remain observable without unhandled rejections.
                        void completion.catch(() => {});
                        host.applicationStarted?.(completion);
                        const savePreset = (...values: unknown[]) => {
                            // Capture the live source object synchronously, not the host's older event projection.
                            if (values.length < 2 || values[1] === undefined) values[1] = settings;
                            return save(...values);
                        };
                        functionMarkers.set(savePreset, functionMarkers.get(save)!);
                        args[0].savePreset = savePreset;
                        inv.presetCallbacks.add(callbackId);
                    }
                    const emit = async () => {
                        try { await host.eventSource.emit(reply.event as string, ...args); } catch (error) {
                            if (!presetBefore) throw error;
                            check(inv);
                            presetListenerError = errorOf(error);
                        }
                    };
                    if (presetBefore && host.withPresetChange) await host.withPresetChange((args[0] as Record<string, unknown>).presetName as string, emit);
                    else await emit();
                    // Replacing an event property never replaces the source module's table.
                    result = presetBefore ? [{ ...args[0] as Record<string, unknown>, settingsToUpdate: presetControls }] : args;
                } else if (reply.kind === 'persona-write' || reply.kind === 'persona-written') {
                    const { action, id, personaRevision, chatRevision } = reply;
                    if (inv.operation !== 'slash.start' || !host.inspectPersonaLock || !host.applyPersonaCatalog
                        || typeof action !== 'string' || !['register', 'create', 'update', 'duplicate', 'delete'].includes(action)
                        || typeof id !== 'string' || !id || id.length > 256 || typeof personaRevision !== 'string' || !/^[a-f0-9]{64}$/.test(personaRevision)) throw Error('Invalid Persona publication.');
                    if (reply.kind === 'persona-write') {
                        if (inv.pendingPersona || chatRevision !== undefined || host.inspectPersonaLock('default') !== personaRevision) throw Error('Stale Persona catalog.');
                        inv.pendingPersona = { action, id, revision: personaRevision };
                        result = personaRevision;
                    } else {
                        const pending = inv.pendingPersona;
                        if (!pending || pending.action !== action || pending.id !== id || chatRevision !== undefined && (action !== 'delete' || typeof chatRevision !== 'string' || !/^[a-f0-9]{64}$/.test(chatRevision))) throw Error('Unmatched Persona receipt.');
                        inv.pendingPersona = undefined;
                        await guarded(inv, host.applyPersonaCatalog(action, id, pending.revision, personaRevision, () => check(inv), chatRevision));
                        result = chatRevision ?? personaRevision;
                    }
                } else if (reply.kind === 'persona-select' || reply.kind === 'persona-name' || reply.kind === 'persona-named') {
                    const { id, personaRevision, username } = reply;
                    if (inv.operation !== 'slash.start' || typeof personaRevision !== 'string' || !/^[a-f0-9]{64}$/.test(personaRevision)) throw Error('Invalid Persona change.');
                    if (reply.kind === 'persona-named') {
                        if (!host.applyPersonaName || !inv.pendingName || typeof username !== 'string' || !username || username.length > 200) throw Error('Invalid Persona name receipt.');
                        inv.pendingName = undefined;
                        await guarded(inv, host.applyPersonaName(username, personaRevision, () => check(inv)));
                        result = personaRevision;
                    } else if (inv.pendingName || !host.inspectPersonaLock || host.inspectPersonaLock('default') !== personaRevision) {
                        throw Error('The selected Persona changed before publication.');
                    } else if (reply.kind === 'persona-select') {
                        if (!host.selectPersona || typeof id !== 'string' || !id || id.length > 256) throw Error('Invalid Persona selection.');
                        result = await guarded(inv, host.selectPersona(id, personaRevision, () => check(inv)));
                    } else {
                        if (!host.applyPersonaName) throw Error('Persona name publication is unavailable.');
                        inv.pendingName = personaRevision;
                        result = personaRevision;
                    }
                } else if (reply.kind === 'prompt-order') {
                    if (inv.operation !== 'slash.start' || !host.applyPromptOrder || !Array.isArray(reply.order)) throw Error('Invalid saved prompt order.');
                    host.applyPromptOrder(reply.order);
                    result = true;
                } else if (reply.kind === 'persona-lock') {
                    if (inv.operation !== 'slash.start' || !host.inspectPersonaLock || !host.applyPersonaLock || inv.personaLock
                        || reply.type !== 'chat' && reply.type !== 'character' && reply.type !== 'default') throw Error('Invalid Persona lock scope.');
                    result = host.inspectPersonaLock(reply.type);
                    inv.personaLock = reply.type;
                } else if (reply.kind === 'persona-locked') {
                    const { type, requested, personaRevision, chatRevision } = reply;
                    if (!host.applyPersonaLock || !inv.personaLock || inv.personaLock !== type || typeof requested !== 'boolean'
                        || typeof personaRevision !== 'string' || !/^[a-f0-9]{64}$/.test(personaRevision)
                        || (type === 'chat' ? typeof chatRevision !== 'string' || !/^[a-f0-9]{64}$/.test(chatRevision) : chatRevision !== undefined)) throw Error('Invalid saved Persona lock receipt.');
                    inv.personaLock = undefined;
                    await guarded(inv, host.applyPersonaLock(type, requested, personaRevision, () => check(inv), chatRevision as string | undefined));
                    result = chatRevision ?? personaRevision;
                } else if (reply.kind === 'persona-avatar') {
                    const { avatar, crop, personaRevision } = reply;
                    if (inv.operation !== 'slash.start' || !host.preparePersonaAvatar || inv.pendingPersona || inv.stagedRows
                        || typeof avatar !== 'string' || !avatar || typeof crop !== 'boolean' || !crop && avatar.toLowerCase() !== 'prompt'
                        || typeof personaRevision !== 'string' || !host.inspectPersonaLock || host.inspectPersonaLock('default') !== personaRevision) {
                        throw Error('Invalid or stale Persona avatar request.');
                    }
                    const controller = new AbortController();
                    try {
                        result = await guarded(inv, host.preparePersonaAvatar(avatar, crop, controller.signal));
                        if (host.inspectPersonaLock('default') !== personaRevision) throw Error('Persona changed during avatar selection.');
                    } finally { controller.abort(); }
                } else if (reply.kind === 'persona-sync-confirm' || reply.kind === 'persona-delete-confirm') {
                    if (inv.operation !== 'slash.start' || !host.confirmPersona || inv.stagedRows || typeof reply.text !== 'string' || !reply.text) throw Error('Invalid Persona confirmation.');
                    const controller = new AbortController();
                    try { result = await guarded(inv, host.confirmPersona(reply.text, controller.signal)); }
                    finally { controller.abort(); }
                } else if (reply.kind === 'background-choice') {
                    if (inv.operation !== 'slash.start' || !host.chooseBackground || typeof reply.prompt !== 'string' || !reply.prompt) throw Error('Invalid automatic background selection.');
                    const controller = new AbortController();
                    try { result = await guarded(inv, host.chooseBackground(reply.prompt, controller.signal)); }
                    finally { controller.abort(); }
                } else if (reply.kind === 'delete-mode') {
                    if (inv.operation !== 'slash.start' || !host.openDeleteMode || typeof reply.deleteToolCalls !== 'boolean') throw Error('Invalid deletion mode callback.');
                    host.openDeleteMode(reply.deleteToolCalls);
                    result = true;
                } else if (reply.kind === 'deletion' || reply.kind === 'persona-sync') {
                    const { ids, length, name, avatar } = reply;
                    if (inv.operation !== 'slash.start' || inv.stagedRows || !Array.isArray(ids)
                        || typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1 || length < ids.length || length > 10000
                        || ids.some((id, i) => !Number.isSafeInteger(id) || id < 0 || id >= length || i > 0 && id <= ids[i - 1])) throw Error('Invalid Slash ' + reply.kind + ' selection.');
                    if (reply.kind === 'deletion') {
                        if (!host.prepareSlashDeletion || !ids.length || name !== undefined && typeof name !== 'string') throw Error('Invalid Slash deletion selection.');
                        const apply = await guarded(inv, host.prepareSlashDeletion(ids, length, name, () => check(inv)));
                        inv.stagedRows = { receipt: 'deleted', apply };
                    } else {
                        if (!host.preparePersonaSync || typeof name !== 'string' || !name || typeof avatar !== 'string' || !avatar.startsWith('/thumbnail?type=persona&file=')) throw Error('Invalid Slash persona-sync attribution.');
                        inv.stagedRows = { receipt: 'persona-synced', apply: host.preparePersonaSync(ids, length, name, avatar, () => check(inv)) };
                    }
                    result = true;
                } else if (reply.kind === 'deleted' || reply.kind === 'persona-synced') {
                    const staged = inv.stagedRows;
                    inv.stagedRows = undefined;
                    if (staged?.receipt !== reply.kind || typeof reply.chatRevision !== 'string' || !/^[a-f0-9]{64}$/.test(reply.chatRevision)) throw Error('Invalid saved Slash ' + (reply.kind === 'deleted' ? 'deletion' : 'persona-sync') + ' receipt.');
                    await guarded(inv, staged.apply(reply.chatRevision));
                    result = reply.chatRevision;
                } else if (reply.kind === 'swipe') {
                    const { index, message, selected, deleted, chatRevision } = reply;
                    if (inv.operation !== 'slash.start' || !host.applySlashSwipe || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0
                        || typeof selected !== 'boolean' || typeof deleted !== 'boolean' || typeof chatRevision !== 'string' || !/^[a-f0-9]{64}$/.test(chatRevision)
                        || !object(message) || typeof message.mes !== 'string' || !Array.isArray(message.swipes) || message.swipes.some(text => typeof text !== 'string')
                        || typeof message.swipe_id !== 'number' || !Number.isSafeInteger(message.swipe_id) || message.swipe_id < 0 || message.swipe_id >= message.swipes.length
                        || selected && message.swipes[message.swipe_id] !== message.mes) throw Error('Invalid live Slash swipe receipt.');
                    host.applySlashSwipe(index, message, deleted, selected, chatRevision);
                    result = chatRevision;
                } else if (reply.kind === 'chat-input') {
                    if (inv.operation !== 'slash.start') throw new Error('QuickReply chat input requires approved Slash execution.');
                    if (reply.action === 'begin') {
                        if (chatRun) result = false;
                        else {
                            const controller = decode({ [MARK]: 'abortController' }, inv) as BrowserSlashController;
                            const run = { ...chatSurface(), controller, owner: inv, taskId: reply.taskId };
                            beginChatInput(run);
                            result = true;
                        }
                    } else if (reply.action === 'end') {
                        const run = quickReplyRun(inv, reply.taskId);
                        run.input.style.setProperty('--prog', '100%');
                        run.form.classList.add('script_success');
                        releaseChatInput(run);
                        result = true;
                    } else throw new Error('Invalid QuickReply chat-input action.');
                } else if (reply.kind === 'composer') {
                    if (typeof reply.composerId !== 'string' || !reply.composerId || reply.composerId.length > 256 || reply.composerId.includes('\0')) throw new TypeError('Invalid browser Slash composer identity.');
                    if (reply.action === 'open') {
                        if (inv.composers.has(reply.composerId)) throw new Error('Browser Slash composer identity was already opened.');
                        const input = currentComposer();
                        inv.composers.set(reply.composerId, { input, draft: input.value });
                        result = { opened: true };
                    } else if (reply.action === 'read') {
                        const text = capturedComposer(inv, reply.composerId).value;
                        if (typeof text !== 'string' || text.length > 65536 || text.includes('\0')) throw new TypeError('Browser Slash composer value must be bounded text without NUL.');
                        result = text;
                    } else if (reply.action === 'substitute') {
                        // One template plus one injected draft and their separating space.
                        if (typeof reply.text !== 'string' || reply.text.length > 131073 || reply.text.includes('\0')) throw new TypeError('Invalid QuickReply template.');
                        if (!host.substituteComposer) throw new Error('Source composer macros are unavailable.');
                        capturedComposer(inv, reply.composerId);
                        const expanded = host.substituteComposer(reply.text);
                        capturedComposer(inv, reply.composerId);
                        if (typeof expanded !== 'string' || expanded.length > 65536 || expanded.includes('\0')) throw new TypeError('Invalid expanded source composer text.');
                        result = expanded;
                    } else if (reply.action === 'write') {
                        if (typeof reply.text !== 'string' || reply.text.length > 65536 || reply.text.includes('\0')) throw new TypeError('Browser Slash composer text must be bounded text without NUL.');
                        if (Object.hasOwn(reply, 'focus') && typeof reply.focus !== 'boolean') throw new TypeError('Browser Slash composer focus must be a boolean when provided.');
                        const input = capturedComposer(inv, reply.composerId);
                        input.value = reply.text;
                        inv.composers.get(reply.composerId)!.draft = input.value;
                        if (reply.focus === true) {
                            input.focus();
                            if (w.document?.activeElement !== input) throw new Error('The source send textarea did not receive focus.');
                        }
                        capturedComposer(inv, reply.composerId);
                        result = { written: true };
                    } else if (reply.action === 'clear') {
                        const run = quickReplyRun(inv, reply.taskId);
                        if (capturedComposer(inv, reply.composerId) !== run.input) throw new Error('QuickReply input changed.');
                        clearChatInput(run.input);
                        inv.composers.get(reply.composerId)!.draft = '';
                        capturedComposer(inv, reply.composerId);
                        result = { written: true };
                    } else if (reply.action === 'send' && chatRun) {
                        // The source send button ignores clicks during chat-input scripts.
                        if (capturedComposer(inv, reply.composerId).value !== reply.text) throw Error('The source send textarea value changed before sending.');
                        result = { sent: false };
                    } else if (reply.action === 'send') {
                        if (typeof reply.text !== 'string' || reply.text.length > 65536 || reply.text.includes('\0')) throw new TypeError('Browser Slash composer text must be bounded text without NUL.');
                        check(inv);
                        if (capturedComposer(inv, reply.composerId).value !== reply.text) throw Error('The source send textarea value changed before sending.');
                        if (!host.sendComposer) throw Error('Source QuickReply sending requires independent send, generation and account-data approval.');
                        const controller = new AbortController();
                        inv.upload = controller;
                        try {
                            // Source Generate owns hooks, live command preprocessing, the shared
                            // attachment transaction, final literal consent and its durable journal.
                            await guarded(inv, host.sendComposer(controller.signal));
                            check(inv);
                            result = { handled: true };
                        } finally { if (inv.upload === controller) inv.upload = undefined; }
                    } else throw new Error('Invalid browser Slash composer action.');
                } else throw new Error('Invalid browser Slash callback kind.');
            } catch (error) { callbackError = structuredDiagnostic ? errorOf(error) : error; }
            // UI dismissal can resolve before its async click handler finishes.
            // Native ACKs must follow every member call started by this callback.
            while (inv.memberTasks.get(callbackId)?.size) {
                await guarded(inv, Promise.all(inv.memberTasks.get(callbackId)!));
            }
            check(inv);
            if (!afterPublication) try { await guarded(inv, Promise.resolve(host.afterCallback?.())); } catch (error) { callbackError ??= structuredDiagnostic || presetListenerError ? errorOf(error) : error; }
            check(inv);
            await acknowledge(inv, callbackId, result, callbackError === undefined ? presetListenerError : errorOf(callbackError), callbackError === undefined && presetListenerError !== undefined);
            if (structuredDiagnostic && callbackError !== undefined) throw errorOf(callbackError);
        })();
        const releaseScopeWork = () => { if (--inv.callbackWork === 0 && inv.executionSettled) settle(inv); };
        void work.then(releaseScopeWork, releaseScopeWork);
        inv.callbackTasks.set(callbackId, work);
        try { await guarded(inv, work); }
        catch (cause) {
            if (!structuredDiagnostic) throw cause;
            const error = errorOf(cause); diagnosticFailures.add(error); throw error;
        } finally { inv.pendingCallbacks.delete(callbackId); inv.presetCallbacks.delete(callbackId); inv.memberTasks.delete(callbackId); if (inv.callbackTasks.get(callbackId) === work) inv.callbackTasks.delete(callbackId); }
    };
    const runTask = async (inv: BrowserSlashInvocation, method: 'closure.execute' | 'closure.substituteParams' | 'executeSubcommand' | 'preset.save', target: string, args: unknown[], context?: string): Promise<unknown> => {
        check(inv);
        const isSlashResult = method === 'closure.execute' || method === 'executeSubcommand';
        if (isSlashResult) resultConstructor();
        if (context !== undefined && !inv.pendingCallbacks.has(context)) throw new Error('Browser Slash nested-call context is no longer pending.');
        if (inv.calls.size >= 128) throw new RangeError('Browser Slash nested-call limit exceeded.');
        const callId = uuid(); inv.calls.add(callId);
        const encodedArgs = args.map(value => encode(value, inv));
        const graph = snapshotGraph(inv), fingerprint = graphFingerprint(graph);
        inv.graphBaseline = fingerprint;
        const debugState = captureDebugger(inv);
        const request = { invocationId: inv.id, callId, method, target, args: encodedArgs, ...(debugState ? { debugState } : {}), ...(method === 'preset.save' && presetControls ? { settingsToUpdate: encode(presetControls, inv) } : {}), ...graph };
        if (inv.controlQueue) {
            await drainControls(inv);
            check(inv);
            if (currentFingerprint(inv) !== fingerprint) {
                cancel(inv, 'Browser Slash scope or closure changed while a nested call waited for native control.');
                throw inv.stopError!;
            }
        }
        check(inv);
        const admission = await guarded(inv, Promise.resolve(host.request('slash.call', request)).then(unwrap));
        check(inv);
        if (currentFingerprint(inv) !== fingerprint) {
            cancel(inv, 'Browser Slash scope or closure changed while a nested call was being admitted.');
            throw inv.stopError!;
        }
        if (!object(admission)) throw new Error('Invalid browser Slash nested-call admission.');
        if (admission.state === 'error') {
            if (hasGraph(admission)) importGraph(inv, admission, true);
            importDebugger(inv, admission);
            throw terminalError(admission.error, 'Native Slash callback failed.');
        }
        if (admission.state === 'done') {
            if (hasGraph(admission)) importGraph(inv, admission, true);
            importDebugger(inv, admission);
            const result = decode(admission.result, inv);
            return isSlashResult ? restoreResult(result) : result;
        }
        if (admission.state !== 'pending') throw new Error('Invalid native Slash nested-call admission state.');
        while (true) {
            check(inv);
            const replyValue = unwrap(await guarded(inv, Promise.resolve(host.request('slash.poll', { invocationId: inv.id, taskId: callId }))));
            if (!object(replyValue)) throw new Error('Invalid browser Slash nested-call observation.');
            if (replyValue.state === 'callback') {
                if (replyValue.taskId !== undefined && replyValue.taskId !== callId) throw new Error('Browser Slash nested callback belongs to another task.');
                await callback(inv, replyValue);
            } else if (replyValue.state === 'done') {
                if (hasGraph(replyValue)) importGraph(inv, replyValue, true);
                importDebugger(inv, replyValue);
                const result = decode(replyValue.result, inv);
                return isSlashResult ? restoreResult(result) : result;
            } else if (replyValue.state === 'error') {
                if (chatRun?.owner === inv && chatRun.taskId === callId) {
                    chatRun.form.classList.add('script_error');
                    releaseChatInput(chatRun);
                }
                if (hasGraph(replyValue)) importGraph(inv, replyValue, true);
                importDebugger(inv, replyValue);
                throw terminalError(replyValue.error, 'Native Slash callback failed.');
            }
            else if (replyValue.state !== 'pending') throw new Error('Invalid browser Slash nested-call state.');
            if (replyValue.state === 'pending') await guarded(inv, wait(inv, 25));
        }
    };
    const callTask = (inv: BrowserSlashInvocation, method: 'closure.execute' | 'closure.substituteParams' | 'executeSubcommand' | 'preset.save', target: string, args: unknown[], context?: string): Promise<unknown> => {
        let callbackId = context;
        if (callbackId === undefined) for (const pending of inv.pendingCallbacks) callbackId = pending;
        const work = runTask(inv, method, target, args, context);
        if (callbackId) {
            let tasks = inv.memberTasks.get(callbackId);
            if (!tasks) inv.memberTasks.set(callbackId, tasks = new Set());
            // The caller owns success/error handling; ACK ordering needs completion only.
            const completion = work.then(() => {}, () => {});
            tasks.add(completion);
            void completion.then(() => tasks.delete(completion));
        }
        return work;
    };
    const executeRetained = async (inv: BrowserSlashInvocation, target: string, args: unknown[]): Promise<unknown> => {
        assertEnabled();
        if (inv.stopError || !inv.completed) throw inv.stopError ?? new Error('The retained Slash closure is no longer available.');
        if (active.size >= 8) throw new RangeError('Too many active managed browser Slash executions.');
        inv.stopped = false; inv.completed = false; inv.controlLifetime = {}; active.set(inv.id, inv);
        try {
            for (const [id, scope] of inv.scopeObjects) {
                if (scopeIds.get(scope) !== id) throw new Error('Native Slash closures cannot move scopes between root invocations.');
                claimObject(scope, inv);
            }
            inv.executionSettled = false;
            await guarded(inv, Promise.resolve(host.beforeStart?.()));
            check(inv);
            const result = await callTask(inv, 'closure.execute', target, args);
            await guarded(inv, Promise.resolve(host.afterExecution?.()));
            check(inv);
            finish(inv);
            return result;
        } catch (error) {
            if (!inv.stopped) cancel(inv, errorOf(error).message);
            throw inv.stopError ?? error;
        } finally {
            settle(inv);
        }
    };
    const observe = async (inv: BrowserSlashInvocation) => unwrap(await guarded(inv, Promise.resolve(host.request('slash.poll', { invocationId: inv.id }))));
    const captureCommands = (): BrowserSlashCommandDescriptor[] => {
        const registry = host.SlashCommandParser?.commands;
        if (!registry || typeof registry !== 'object') throw new Error('The real browser SlashCommandParser registry is unavailable.');
        const entries = new Map<BrowserSlashCommand, { commandId: string; names: string[]; command: BrowserSlashCommand }>();
        const names = Object.keys(registry);
        if (names.length > 16384) throw new RangeError('Browser Slash registry exceeds its name limit.');
        for (const name of names) {
            const command = registry[name];
            if (!command || typeof command !== 'object' || typeof command.callback !== 'function' || typeof command.name !== 'string' || !command.name) continue;
            let entry = entries.get(command);
            if (!entry) {
                let commandId = commandIds.get(command);
                if (!commandId) { commandId = uuid(); commandIds.set(command, commandId); }
                entry = { commandId, names: [], command }; entries.set(command, entry);
            }
            entry.names.push(name);
        }
        if (entries.size > 4096) throw new RangeError('Browser Slash registry exceeds 4096 commands.');
        return [...entries.values()].map(({ commandId, names: registeredNames, command }) => {
            const descriptor: BrowserSlashCommandDescriptor = { commandId, names: registeredNames, name: command.name };
            if (typeof command.rawQuotes === 'boolean') descriptor.rawQuotes = command.rawQuotes;
            if (typeof command.splitUnnamedArgument === 'boolean') descriptor.splitUnnamedArgument = command.splitUnnamedArgument;
            if (Number.isSafeInteger(command.splitUnnamedArgumentCount)) descriptor.splitUnnamedArgumentCount = command.splitUnnamedArgumentCount as number;
            if (Array.isArray(command.namedArgumentList)) descriptor.namedArgumentList = command.namedArgumentList.filter(object).map(argument => ({
                name: typeof argument.name === 'string' ? argument.name : '', acceptsMultiple: argument.acceptsMultiple === true,
                ...(Array.isArray(argument.aliasList) ? { aliasList: argument.aliasList.filter((item): item is string => typeof item === 'string') } : {}),
                ...(Array.isArray(argument.typeList) ? { typeList: argument.typeList.filter((item): item is string => typeof item === 'string') } : {}),
                isRequired: argument.isRequired === true,
            }));
            if (Array.isArray(command.unnamedArgumentList)) descriptor.unnamedArgumentList = command.unnamedArgumentList.filter(object).map(argument => ({
                acceptsMultiple: argument.acceptsMultiple === true,
                ...(Array.isArray(argument.typeList) ? { typeList: argument.typeList.filter((item): item is string => typeof item === 'string') } : {}),
                isRequired: argument.isRequired === true,
            }));
            return descriptor;
        });
    };
    const executeManaged = async (operation: 'slash.start' | 'presets.mutate' | 'reasoning.mutate' | 'tokenizer.select' | 'chats.rename' | 'messages.system' | 'messages.narrator' | 'messages.comment' | 'messages.user' | 'messages.assistant' | 'messages.narrator-name' | 'messages.reroll-pick' | 'messages.truncate' | 'messages.sender' | 'messages.visibility' | 'groups.member' | 'tags.mutate' | 'tags.import' | 'media.navigate' | 'media.display' | 'media.caption' | 'messages.file.delete' | 'messages.media.unlink', input: Record<string, unknown>, options: Record<string, unknown> = {}, bindController?: (controller: BrowserSlashController) => void, nativeOnly = false): Promise<unknown> => {
        assertEnabled();
        if (operation === 'slash.start') resultConstructor();
        if (active.size >= 8) throw new RangeError('Too many active managed browser Slash executions.');
        const invocationId = uuid();
        let rejectCancelled!: (error: Error) => void;
        const cancelled = new Promise<never>((_resolve, reject) => { rejectCancelled = reject; });
        let releaseControls!: () => void;
        const controlReady = new Promise<void>(resolve => { releaseControls = resolve; });
        void cancelled.catch(() => {});
        const inv: BrowserSlashInvocation = {
            id: invocationId, operation, stopped: false, completed: false, executionSettled: false, callbackWork: 0, cancelSent: false, dispatched: false, rejectCancelled, cancelled,
            controlSequence: 0, controlLifetime: {}, controlReady, releaseControls,
            timers: new Set(), callbacks: new Set(), pendingCallbacks: new Set(), presetCallbacks: new Set(), presetApplications: [], callbackTasks: new Map(), memberTasks: new Map(), calls: new Set(), commands: [],
            commandsById: new Map(), scopeObjects: new Map(), closureObjects: new Map(), breakControllerObjects: new Map(), callbackScopes: new Map(), composers: new Map(),
            abortIds: new WeakMap(), graphRevision: 0, graphBaseline: '',
        };
        active.set(invocationId, inv);
        try {
            const initialScope = operation === 'slash.start' && options.scope != null ? adoptInitialScope(inv, options.scope) : undefined;
            if (operation === 'slash.start' && options.debugController) {
                const debug = options.debugController;
                if (!object(debug) || !Array.isArray(debug.stack) || debug.stack.length || !Array.isArray(debug.cmdStack) || debug.cmdStack.length
                    || !Array.isArray(debug.stepStack) || debug.stepStack.length || typeof debug.onBreakPoint !== 'function' || typeof debug.awaitBreakPoint !== 'function'
                    || ['isStepping', 'isSteppingInto', 'isSteppingOut'].some(key => typeof debug[key] !== 'boolean')) throw new TypeError('A source Slash debugger requires empty frame stacks, boolean flags and an onBreakPoint callback.');
                claimObject(debug, inv);
                inv.debugController = debug as unknown as BrowserSlashDebugger;
                inv.debugExecutors = new Map();
            }
            bindController?.(decode({ [MARK]: 'abortController' }, inv) as BrowserSlashController);
            let progressSequence = 0;
            const abortInput = options._abortController ?? options.abortController ?? options.signal;
            if (object(abortInput)) {
                const controller = abortInput;
                const signal = object(controller.signal) ? controller.signal : controller;
                inv.externalAbort = signal as BrowserSlashInvocation['externalAbort'];
                inv.externalController = controller as BrowserSlashInvocation['externalController'];
                const onAbort = (): void => {
                    if (inv.stopped) return;
                    // Source dispatch visits a live array. Detaching this listener here
                    // would skip the caller's next abort listener in that same array.
                    inv.onAbort = undefined;
                    const { externalAbort, externalController } = inv;
                    try { cancel(inv, 'Browser Slash execution was aborted. Inspect the retained operation; do not replay it.'); } finally {
                        void Promise.resolve().then(() => {
                            externalAbort?.removeEventListener?.('abort', onAbort);
                            if (externalController !== externalAbort) externalController?.removeEventListener?.('abort', onAbort);
                        });
                    }
                };
                inv.onAbort = onAbort;
                if (signal.aborted === true) { cancel(inv, 'Browser Slash execution was aborted before admission.'); throw inv.stopError!; }
                inv.externalAbort?.addEventListener?.('abort', inv.onAbort, { once: true });
                if (controller !== signal) inv.externalController?.addEventListener?.('abort', inv.onAbort, { once: true });
                if (object(controller.signal) && typeof controller.abort === 'function' && typeof controller.pause === 'function' && typeof controller.continue === 'function'
                    && typeof controller.addEventListener === 'function' && typeof controller.removeEventListener === 'function' && typeof controller.dispatchEvent === 'function') {
                    inv.controller = controller as unknown as BrowserSlashController;
                    inv.abortIds.set(controller, () => signal);
                }
                const forward = (action: 'pause' | 'continue') => {
                    if (inv.dispatched) queueControl(inv, action, typeof signal.reason === 'string' ? signal.reason : 'No reason.');
                };
                inv.onPause = () => forward('pause'); inv.onContinue = () => forward('continue');
                inv.externalController?.addEventListener?.('pause', inv.onPause);
                inv.externalController?.addEventListener?.('continue', inv.onContinue);
            }
            if (!initialScope) inv.graphBaseline = currentFingerprint(inv);
            await guarded(inv, Promise.resolve(host.beforeStart?.()));
            check(inv);
            if (initialScope) assertGraphStable(inv);
            const payload: Record<string, unknown> = { invocationId, ...input };
            if (operation === 'messages.user' && host.takeManualAttachments) {
                inv.upload = new AbortController();
                try {
                    const attachments = await guarded(inv, host.takeManualAttachments(inv.upload.signal));
                    check(inv);
                    if (attachments) payload.attachments = attachments;
                } finally { inv.upload = undefined; }
            }
            if (operation === 'slash.start') {
                inv.commands = nativeOnly ? [] : captureCommands();
                for (const descriptor of inv.commands) {
                    const actual = descriptor.names.map(name => host.SlashCommandParser.commands[name]).find(item => item !== undefined);
                    if (actual) inv.commandsById.set(descriptor.commandId, actual);
                }
                payload.commands = inv.commands;
                if (initialScope) payload.initialScope = initialScope;
                const parserFlags = options._parserFlags ?? options.parserFlags;
                if (object(parserFlags)) payload.parserFlags = parserFlags;
                if (typeof options.handleParserErrors === 'boolean') payload.handleParserErrors = options.handleParserErrors;
                if (typeof options.handleExecutionErrors === 'boolean') payload.handleExecutionErrors = options.handleExecutionErrors;
                if (inv.debugController) payload.debugState = { isStepping: inv.debugController.isStepping, isSteppingInto: inv.debugController.isSteppingInto, isSteppingOut: inv.debugController.isSteppingOut };
                if (inv.externalAbort?.paused === true) {
                    const reason = inv.externalAbort.reason ?? 'No reason.';
                    if (typeof reason !== 'string' || reason.length > 4096 || reason.includes('\0')) throw new TypeError('Initial Slash pause reason must be bounded text without NUL.');
                    payload.controllerState = { paused: true, reason };
                }
            }
            if (initialScope) assertGraphStable(inv);
            inv.dispatched = true;
            let initialReply: Record<string, unknown> | undefined;
            try {
                // Every entry point has one admission attempt, with no replacement invocation ID.
                const admission = await guarded(inv, Promise.resolve(host.request(operation, payload)).then(unwrap));
                inv.releaseControls();
                if (initialScope) assertGraphStable(inv);
                if (operation !== 'slash.start') {
                    if (!object(admission) || (admission.state !== 'pending' && admission.state !== 'callback' && admission.state !== 'done' && admission.state !== 'error')) throw new Error('Invalid browser mutation admission.');
                    if (admission.state !== 'pending') initialReply = admission;
                }
            } catch (error) {
                if (!inv.stopped) cancel(inv, `${operation === 'slash.start' ? 'Slash start' : operation === 'presets.mutate' ? 'Preset mutation' : operation === 'reasoning.mutate' ? 'Reasoning mutation' : operation === 'tokenizer.select' ? 'Tokenizer selection' : operation === 'groups.member' ? 'Group member mutation' : operation === 'tags.mutate' || operation === 'tags.import' ? 'Tag mutation' : operation === 'media.navigate' ? 'Media navigation' : operation === 'media.display' ? 'Media display' : operation === 'messages.file.delete' ? 'Message file removal' : operation === 'messages.media.unlink' ? 'Message media unlink' : operation === 'messages.truncate' ? 'Message deletion' : operation === 'messages.sender' ? 'Message sender' : operation === 'messages.visibility' ? 'Message visibility' : 'System message publication'} outcome is uncertain; it was not replayed. ${errorOf(error).message}`);
                throw inv.stopError ?? error;
            }
            while (true) {
                check(inv);
                await drainControls(inv);
                let reply: unknown;
                try { reply = initialReply ?? await observe(inv); }
                catch (error) {
                    if ((operation !== 'groups.member' && operation !== 'tags.mutate' && operation !== 'tags.import' && operation !== 'tokenizer.select') || inv.stopped) throw error;
                    cancel(inv, `Native mutation outcome is uncertain; it was not replayed. ${errorOf(error).message}`);
                    throw inv.stopError!;
                }
                initialReply = undefined;
                if (!object(reply)) throw new Error('Invalid browser Slash observation.');
                if (initialScope) assertGraphStable(inv);
                if (operation === 'slash.start' && reply.progress !== undefined) {
                    const progress = reply.progress;
                    if (!object(progress) || !Number.isSafeInteger(progress.sequence) || Number(progress.sequence) < 1
                        || typeof progress.done !== 'number' || !Number.isFinite(progress.done) || progress.done < 0
                        || typeof progress.total !== 'number' || !Number.isFinite(progress.total) || progress.total < 0) throw new Error('Invalid native Slash progress observation.');
                    if (Number(progress.sequence) > progressSequence) {
                        progressSequence = Number(progress.sequence);
                        if (typeof options.onProgress === 'function') options.onProgress(progress.done, progress.total);
                        check(inv);
                    }
                }
                if (reply.state === 'callback') await callback(inv, reply);
                else if (reply.state === 'done') {
                    if (hasGraph(reply)) importGraph(inv, reply, true);
                    importDebugger(inv, reply);
                    const decoded = decode(reply.result, inv);
                    let result = operation === 'slash.start' ? restoreResult(decoded) : decoded;
                    if (operation === 'reasoning.mutate' && input.action === 'set' && reply.requiresReview !== true && typeof options.onReasoningSaved === 'function') {
                        if (!object(result) || result.index !== input.at || result.value !== input.value || typeof result.revision !== 'string' || !/^[a-f0-9]{64}$/.test(result.revision)) {
                            throw Error('Reasoning edit has no verified live receipt. Inspect saved state; do not replay it.');
                        }
                        check(inv);
                        (options.onReasoningSaved as (revision: string) => void)(result.revision);
                        result = result.value;
                    }
                    if (operation === 'messages.truncate') {
                        if (reply.requiresReview === true) {
                            if (result !== '') throw Error('Invalid deletion retirement receipt. Inspect saved state; do not replay it.');
                        } else {
                            if (!object(result) || result.index !== input.index || result.length !== input.length || typeof options.onSaved !== 'function'
                                || typeof result.revision !== 'string' || !/^[a-f0-9]{64}$/.test(result.revision)) throw Error('Invalid deletion receipt. Inspect saved state; do not replay it.');
                            await guarded(inv, options.onSaved(result.revision));
                            check(inv);
                        }
                    }
                    if (operation === 'messages.sender') {
                        const validText = (s: unknown): s is string => typeof s === 'string' && !!s && s.length <= 262144 && !s.includes('\0');
                        if (reply.requiresReview === true) {
                            if (!validText(result) || input.field === 'role' && result !== input.value) throw Error('Invalid saved sender result. Inspect saved state; do not replay it.');
                        } else {
                            if (!object(result) || result.index !== input.index || result.field !== input.field || !validText(result.value)
                                || typeof result.revision !== 'string' || !/^[a-f0-9]{64}$/.test(result.revision) || typeof options.onSenderSaved !== 'function') {
                                throw Error('Message sender has no verified live receipt. Inspect saved state; do not replay it.');
                            }
                            const { field, value, force_avatar, original_avatar, revision } = result;
                            const hasAvatar = force_avatar !== undefined || original_avatar !== undefined;
                            if (field === 'role' ? value !== input.value || hasAvatar : hasAvatar && (!validText(original_avatar)
                                || !(force_avatar === 'img/ai4.png' && original_avatar === force_avatar
                                    || force_avatar === '/thumbnail?type=avatar&file=' + encodeURIComponent(original_avatar)
                                    || force_avatar === '/thumbnail?type=persona&file=' + encodeURIComponent(original_avatar)))) {
                                throw Error('Unexpected sender metadata. Inspect saved state; do not replay it.');
                            }
                            check(inv);
                            await guarded(inv, options.onSenderSaved({ field, value, force_avatar, original_avatar }, revision));
                            check(inv);
                            result = value;
                        }
                    }
                    if (operation === 'messages.visibility' && reply.requiresReview !== true && typeof options.onVisibilitySaved === 'function') {
                        const ids = input.messageIds as number[];
                        if (!object(result) || result.hidden !== input.hidden || !Array.isArray(result.messageIds) || result.messageIds.length !== ids.length
                            || result.messageIds.some((id, index) => id !== ids[index]) || typeof result.revision !== 'string' || !/^[a-f0-9]{64}$/.test(result.revision)) {
                            throw Error('Message visibility has no verified live receipt. Inspect saved state; do not replay it.');
                        }
                        check(inv);
                        (options.onVisibilitySaved as (revision: string) => void)(result.revision);
                        result = '';
                    }
                    if ((operation === 'reasoning.mutate' || operation === 'messages.visibility' || operation === 'groups.member' || operation === 'media.navigate' || operation === 'media.display') && typeof result !== 'string') throw new Error(`${operation === 'groups.member' ? 'Native group member mutation' : 'Native message mutation'} has no verified string result. Inspect state; do not replay it.`);
                    if (operation === 'messages.system') {
                        if (reply.requiresReview === true) {
                            if (result !== '') throw new Error('System message has no verified retirement receipt. Inspect saved state; do not replay it.');
                        } else {
                            const message = object(result) ? result.message : undefined;
                            if (!host.stageManualMessage || !object(result) || typeof result.revision !== 'string' || !/^[a-f0-9]{64}$/.test(result.revision)
                                || typeof result.previousLength !== 'number' || !Number.isSafeInteger(result.previousLength) || result.previousLength < 0
                                || !object(message) || message.name !== 'SillyTavern System' || message.force_avatar !== 'img/five.png'
                                || message.is_system !== true || message.is_user !== false || typeof message.send_date !== 'string'
                                || message.mes !== (input.text || 'Generic system message. User `text` parameter to override the contents')
                                || !object(message.extra) || message.extra.type !== (input.topic ?? 'generic') || message.extra.swipeable !== false) {
                                throw new Error('System message has no verified live receipt. Inspect saved state; do not replay it.');
                            }
                            check(inv);
                            const render = host.stageManualMessage(result.previousLength, { message, previousLength: result.previousLength, revision: result.revision, redraw: false });
                            await guarded(inv, render(() => check(inv)));
                        }
                    }
                    if (operation === 'messages.narrator' || operation === 'messages.comment' || operation === 'messages.user' || operation === 'messages.assistant') {
                        const rowType = operation === 'messages.narrator' ? 'narrator' : operation === 'messages.comment' ? 'comment' : undefined;
                        const assistant = operation === 'messages.assistant';
                        const skipped = !inv.manual && assistant && result === null && object(input.options) && typeof input.options.avatar === 'string' && input.options.avatar.length > 0 && reply.requiresReview !== true;
                        const verified = inv.manual ? !inv.manual.render && reply.requiresReview !== true && JSON.stringify(inv.manual.message) === JSON.stringify(result) : reply.requiresReview === true;
                        if (!skipped && (!object(result) || typeof result.mes !== 'string' || !object(result.extra) || result.extra.type !== rowType || !verified
                            || !rowType && (typeof result.name !== 'string' || result.is_user !== !assistant)
                            || assistant && (result.swipe_id !== 0 || !Array.isArray(result.swipes) || result.swipes.length !== 1 || result.swipes[0] !== result.mes))) {
                            throw new Error('Manual message has no verified saved-message/retirement receipt. Inspect saved state; do not replay it.');
                        }
                    }
                    if (operation === 'messages.reroll-pick') {
                        const parsed = Number.parseInt(input.input as string, 10);
                        if (reply.requiresReview === true) {
                            if (typeof result !== 'string' || !result || (!Number.isNaN(parsed) && result !== String(parsed))) throw new Error('Pick seed update has no verified retirement receipt. Inspect saved state; do not replay it.');
                        } else {
                            if (!host.applyPickSeed || !object(result) || typeof result.revision !== 'string' || !/^[a-f0-9]{64}$/.test(result.revision)
                                || !(typeof result.seed === 'number' && Number.isFinite(result.seed) || typeof result.seed === 'string' && result.seed.endsWith('1'))
                                || (!Number.isNaN(parsed) && result.seed !== parsed)) throw new Error('Pick seed update has no verified live receipt. Inspect saved state; do not replay it.');
                            check(inv);
                            host.applyPickSeed(result.seed);
                        }
                    }
                    if (operation === 'messages.narrator-name') {
                        if (reply.requiresReview === true) {
                            if (result !== '') throw new Error('Narrator name update has no verified retirement receipt. Inspect saved state; do not replay it.');
                        } else {
                            if (!host.applyNarratorName || !object(result) || typeof result.name !== 'string' || result.name !== (input.name || 'System')
                                || typeof result.revision !== 'string' || !/^[a-f0-9]{64}$/.test(result.revision)) {
                                throw new Error('Narrator name update has no verified live receipt. Inspect saved state; do not replay it.');
                            }
                            check(inv);
                            host.applyNarratorName(result.name);
                        }
                    }
                    if (operation === 'tokenizer.select' && typeof result !== 'string') throw new Error('Tokenizer selection has no verified string result. Inspect saved state; do not replay it.');
                    if (operation === 'chats.rename' && result !== '') throw new Error('Chat rename has no verified retirement result. Inspect saved state; do not replay it.');
                    if (operation === 'tags.mutate' && (result !== 'true' && result !== 'false' || result === 'true' && reply.requiresReview !== true || result === 'false' && reply.requiresReview === true)) throw new Error('Tag mutation has no verified assignment/retirement receipt. Inspect saved state; do not replay it.');
                    if (operation === 'tags.import' && (result !== 'true' && result !== 'false' || result === 'true' && reply.requiresReview !== true)) throw new Error('Tag import has no verified assignment/retirement receipt. Inspect saved state; do not replay it.');
                    if (operation === 'messages.file.delete' && (!object(result) || !Number.isSafeInteger(result.remaining) || (result.remaining as number) < 0 || typeof result.deleted !== 'boolean' || typeof result.url !== 'string')) throw new Error('Message file removal has no verified result. Inspect saved state; do not replay it.');
                    if (operation === 'messages.media.unlink' && (!object(result) || !Number.isSafeInteger(result.remaining) || (result.remaining as number) < 0)) throw new Error('Message media unlink has no verified result. Inspect saved state; do not replay it.');
                    if (operation === 'presets.mutate' && typeof result !== 'boolean') throw new Error('Preset mutation has no verified boolean result. Inspect state; do not replay it.');
                    if (operation === 'presets.mutate' && input.action === 'import-raw' && result === true && reply.requiresReview !== true) throw new Error('Raw preset import has no verified retirement receipt. Inspect saved state; do not replay it.');
                    if (operation === 'presets.mutate' && input.action === 'save-source' && (result !== true || reply.requiresReview !== true)) throw new Error('Source preset save has no verified retirement receipt. Inspect saved state; do not replay it.');
                    if (operation === 'presets.mutate' && input.action === 'update-list-source' && (result !== true || reply.requiresReview !== true)) throw new Error('Source list update has no verified retirement receipt. Inspect saved state; do not replay it.');
                    if (operation === 'messages.file.delete' && reply.requiresReview !== true && typeof options.onFileRemovalContinued === 'function') await guarded(inv, Promise.resolve((options.onFileRemovalContinued as (result: BrowserMessageFileRemovalResult) => unknown | Promise<unknown>)(result as BrowserMessageFileRemovalResult)));
                    if (operation === 'messages.media.unlink' && reply.requiresReview !== true && typeof options.onMediaUnlinkContinued === 'function') await guarded(inv, Promise.resolve((options.onMediaUnlinkContinued as (result: BrowserMessageMediaUnlinkResult) => unknown | Promise<unknown>)(result as BrowserMessageMediaUnlinkResult)));
                    check(inv);
                    if (reply.requiresReview !== true) await guarded(inv, Promise.resolve(host.afterExecution?.()));
                    check(inv);
                    finish(inv);
                    if (reply.requiresReview === true) dispose();
                    return result;
                } else if (reply.state === 'error') {
                    if (hasGraph(reply)) importGraph(inv, reply, true);
                    importDebugger(inv, reply);
                    throw terminalError(reply.error, 'Native Slash execution failed.', reply.requiresReview);
                } else if (reply.state !== 'pending') throw new Error('Unknown browser Slash observation state.');
                if (reply.state === 'pending') await guarded(inv, wait(inv, 25));
            }
        } catch (error) {
            if (!inv.stopped) { const failure = errorOf(error); cancel(inv, failure.message, failure); }
            if (operation !== 'slash.start') dispose();
            throw inv.stopError ?? error;
        } finally {
            settle(inv);
            if (!inv.stopped) finish(inv);
        }
    };
    const executeSlashCommandsWithOptions = async (command: string, options: unknown = {}) => {
        if (!command) return null;
        if (options == null) options = {};
        assertEnabled();
        if (typeof command !== 'string' || command.length > 262144) throw new TypeError('Slash command must be a string within the source runtime input limit.');
        if (!object(options) || !plain(options)) throw new TypeError('Slash execution options must be a plain object.');
        if (Object.hasOwn(options, '_scope')) throw new Error('Use the public scope option for a caller-owned initial scope, not _scope.');
        return executeManaged('slash.start', { command, source: captureSource(options) }, options);
    };
    const renameChat = async (oldFileName: string, newName: string): Promise<void> => {
        if (typeof oldFileName !== 'string' || !oldFileName || oldFileName.length > 256 || typeof newName !== 'string' || newName.length > 262144) throw new TypeError('Chat rename requires a bounded old filename and new name.');
        await executeManaged('chats.rename', { oldFileName, newName });
    };
    const branchChat = async (messageId: number) => {
        if (!Number.isSafeInteger(messageId) || messageId < 0) throw new TypeError('Branch creation requires a nonnegative safe integer message index.');
        // Row actions call the native operation, not a script replacement of
        // the command with the same name. Reuse admission and navigation receipts.
        return executeManaged('slash.start', { command: `/branch-create ${messageId}`, source: captureSource({}) }, { handleParserErrors: false, handleExecutionErrors: false }, undefined, true);
    };
    const createCheckpoint = async (messageId: number, name: string) => {
        if (!Number.isSafeInteger(messageId) || messageId < 0) throw new TypeError('Checkpoint creation requires a nonnegative safe integer message index.');
        if (typeof name !== 'string' || name.length > 262144 || name.includes('\0')) throw new TypeError('Checkpoint name must be bounded text without NUL.');
        // Resolve the name as data after parsing: quotes, pipes and macros in a
        // name must not become commands or run through host macro evaluation.
        const scope = createScope();
        scope.letVariable('checkpointName', name);
        return executeManaged('slash.start', { command: `/checkpoint-create mesId=${messageId} {{var::checkpointName}}`, source: captureSource({}) },
            { scope, handleParserErrors: false, handleExecutionErrors: false }, undefined, true);
    };
    const chatSurface = () => {
        const input = currentComposer(), form = w.document?.getElementById('form_sheld');
        if (!form || !form.contains(input)) throw new Error('The source chat-input script controls are unavailable.');
        return { input, form };
    };
    const activateScriptButtons = () => chatSurface().form.classList.add('isExecutingCommandsFromChatInput');
    const deactivateScriptButtons = () => chatSurface().form.classList.remove('isExecutingCommandsFromChatInput');
    const pauseScriptExecution = () => {
        const controller = chatRun?.controller;
        if (!controller) return;
        const { form } = chatSurface();
        if (controller.signal.paused) {
            controller.continue('Clicked pause button'); form.classList.remove('script_paused');
        } else { controller.pause('Clicked pause button'); form.classList.add('script_paused'); }
    };
    const stopScriptExecution = () => { chatRun?.controller?.abort('Clicked stop button'); };
    const progressLater = (callback: () => void, ms: number) => {
        if (disposed) return;
        const timer = setTimeout(() => { progressTimers.delete(timer); if (!disposed) callback(); }, ms);
        progressTimers.add(timer);
    };
    const publishChatInput = () => host.chatInputState?.(chatRun !== undefined, chatRun?.controller ?? null);
    const clearChatInput = (input: HTMLTextAreaElement) => {
        if (!w.Event) throw new Error('The source realm Event constructor is unavailable.');
        input.value = '';
        input.dispatchEvent(new w.Event('input', { bubbles: true }));
    };
    const beginChatInput = (run: ChatRun, clear = false) => {
        const { form, input } = run;
        for (const timer of progressTimers) clearTimeout(timer);
        progressTimers.clear();
        chatRun = run;
        form.classList.add('isExecutingCommandsFromChatInput');
        publishChatInput();
        if (clear) clearChatInput(input);
        input.style.setProperty('--prog', '0%'); input.style.setProperty('--progDone', '0');
        form.classList.remove('script_success', 'script_error', 'script_aborted', 'script_paused');
    };
    const quickReplyRun = (inv: BrowserSlashInvocation, taskId: unknown) => {
        if (chatRun?.owner !== inv || chatRun.taskId !== taskId || chatRun.input !== currentComposer()
            || chatRun.form !== w.document?.getElementById('form_sheld') || !chatRun.form.contains(chatRun.input)) throw Error('QuickReply chat-input ownership changed.');
        return chatRun;
    };
    const releaseChatInput = ({ input, form }: ChatRun) => {
        chatRun = undefined;
        form.classList.remove('isExecutingCommandsFromChatInput', 'script_paused');
        publishChatInput();
        progressLater(() => {
            if (chatRun) return;
            input.style.setProperty('--progDone', '1');
            progressLater(() => {
                if (chatRun) return;
                input.style.setProperty('--prog', '0%'); input.style.setProperty('--progDone', '0');
                form.classList.remove('script_success', 'script_error', 'script_aborted');
            }, 250);
        }, 1000);
    };
    const executeSlashCommandsOnChatInput = async (command: string, options: unknown = {}): Promise<unknown> => {
        if (chatRun) return null;
        if (options == null) options = {};
        assertEnabled();
        if (!object(options) || !plain(options)) throw new TypeError('Chat input execution options must be a plain object.');
        const { input, form } = chatSurface();
        const run: ChatRun = { input, form, controller: null };
        let currentProgress = 0;
        try {
            beginChatInput(run, Boolean(options.clearChatInput));
            if (command && (typeof command !== 'string' || command.length > 262144)) throw new TypeError('Slash command must be a string within the source runtime input limit.');
            if (command && Object.hasOwn(options, '_scope')) throw new Error('Use the public scope option for a caller-owned initial scope, not _scope.');
            const result = command ? await executeManaged('slash.start', { command, source: captureSource(options) }, {
                scope: options.scope,
                parserFlags: options.parserFlags,
                handleParserErrors: true,
                handleExecutionErrors: false,
                onProgress: (done: number, total: number) => {
                    if (currentComposer() !== input || w.document?.getElementById('form_sheld') !== form) throw new Error('The source chat-input script controls changed during execution.');
                    const progress = total > 0 ? done / total : 0;
                    if (progress > currentProgress) { currentProgress = progress; input.style.setProperty('--prog', `${progress * 100}%`); }
                },
            }, controller => { run.controller = controller; publishChatInput(); }) : null;
            form.classList.add(run.controller?.signal.aborted ? 'script_aborted' : 'script_success');
            return result;
        } catch (cause) {
            const error = errorOf(cause);
            form.classList.add('script_error');
            if (run.controller?.signal.aborted) form.classList.add('script_aborted');
            else if (!disposed && host.enabled) {
                if (diagnosticFailures.has(error)) throw error;
                const diagnostic = errorDiagnostics.get(error);
                if (diagnostic && typeof host.executionError !== 'function') throw new Error('Browser Slash structured errors require an execution error UI consumer.');
                await host.executionError?.(error, diagnostic);
            }
            const Result = resultConstructor();
            const result = new Result();
            result.isError = true;
            result.errorMessage = error.message;
            return result;
        } finally {
            releaseChatInput(run);
        }
    };
    const onControlClick = (event: Event) => {
        if (disposed || !chatRun) return;
        const target = event.target as Element | null;
        if (!target || typeof target.closest !== 'function') return;
        if (target.closest('#script_pause')) {
            event.preventDefault(); pauseScriptExecution();
        } else if (target.closest('#script_stop')) { event.preventDefault(); stopScriptExecution(); }
    };
    w.document?.addEventListener('click', onControlClick);
    const mutatePreset = async (action: 'load' | 'delete' | 'rename' | 'import-raw', name: string, newNameOrContent?: string): Promise<boolean> => {
        assertEnabled();
        if (action !== 'load' && action !== 'delete' && action !== 'rename' && action !== 'import-raw') throw new TypeError('Preset mutation action must be load, delete, rename or import-raw.');
        if (typeof name !== 'string' || !name || name.length > 512 || name.includes('\0')
            || (action === 'rename' ? typeof newNameOrContent !== 'string' || !newNameOrContent || newNameOrContent.length > 512 || newNameOrContent.includes('\0') : action !== 'import-raw' && newNameOrContent !== undefined)) throw new TypeError('A bounded nonempty preset name is required for each mutation target.');
        if (action === 'import-raw') {
            if (typeof newNameOrContent !== 'string') throw new TypeError('Raw preset content must be a string within 1 MiB UTF-8.');
            let bytes = 0;
            for (let index = 0; index < newNameOrContent.length; index++) {
                const code = newNameOrContent.charCodeAt(index);
                if (code >= 0xd800 && code <= 0xdbff && index + 1 < newNameOrContent.length && newNameOrContent.charCodeAt(index + 1) >= 0xdc00 && newNameOrContent.charCodeAt(index + 1) <= 0xdfff) { bytes += 4; index++; }
                else bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
                if (bytes > 1024 * 1024) throw new TypeError('Raw preset content must be a string within 1 MiB UTF-8.');
            }
        }
        return await executeManaged('presets.mutate', { action, name, ...(action === 'rename' ? { newName: newNameOrContent } : action === 'import-raw' ? { content: newNameOrContent } : {}) }) as boolean;
    };
    const snapshotSourcePreset = (preset: unknown): Record<string, unknown> => {
        if (!object(preset) || !plain(preset)) throw new TypeError('A source preset JSON object is required.');
        const ancestors = new Set<object>();
        let nodes = 0;
        const validate = (value: unknown, depth = 0): void => {
            if (++nodes > 200_000 || depth > 64) throw new TypeError('Source preset data exceeds its structural limit.');
            if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return;
            if (typeof value === 'string') {
                if (/^https?:\/\//i.test(value) && value.slice(value.indexOf('//') + 2).split(/[/?#]/, 1)[0].includes('@')) throw new TypeError('Source preset data cannot contain credentials.');
                return;
            }
            if (!value || typeof value !== 'object' || !Array.isArray(value) && !plain(value) || ancestors.has(value)) throw new TypeError('Source preset data must contain only JSON values.');
            ancestors.add(value);
            const array = Array.isArray(value);
            if (array && (value.length > 200_000 || Object.keys(value).length !== value.length)) throw new TypeError('Source preset arrays must be dense bounded JSON arrays.');
            for (const key of Reflect.ownKeys(value)) {
                if (array && key === 'length') continue;
                const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
                if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value') || array && (!/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) throw new TypeError('Source preset data must have plain enumerable JSON fields.');
                if (/^(?:__proto__|prototype|constructor|api[_-]?key|.*[_-]api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|token|key|.*password|secret|.*[_-]secret|custom_include_headers|custom_include_body|custom_exclude_body|custom_url|reverse_proxy|apiurl|api_server|server_urls|streaming_url|azure_base_url|azure_deployment_name|vertexai_region|vertexai_express_project_id|workers_ai_account_id|proxy_preset|proxies|proxy|headers|url)$/i.test(key)) throw new TypeError('Source preset data cannot contain private or prototype keys.');
                validate(descriptor.value, depth + 1);
            }
            ancestors.delete(value);
        };
        validate(preset);
        const serialized = JSON.stringify(preset);
        if (new TextEncoder().encode(serialized).length > 1_048_576) throw new TypeError('Source preset JSON exceeds 1 MiB.');
        return JSON.parse(serialized);
    };
    const saveSourcePreset = async (args: BrowserSourcePresetSave): Promise<boolean> => {
        assertEnabled();
        const fields = ['name', 'expectedRevision', 'expectedActiveRevision', 'preset'];
        if (!object(args) || !plain(args) || Reflect.ownKeys(args).length !== fields.length
            || Reflect.ownKeys(args).some(key => typeof key !== 'string' || !fields.includes(key)
                || !Object.getOwnPropertyDescriptor(args, key)?.enumerable || !Object.hasOwn(Object.getOwnPropertyDescriptor(args, key)!, 'value'))) throw new TypeError('Source preset saves require exact JSON arguments.');
        const { name, expectedRevision, expectedActiveRevision } = args;
        if (typeof name !== 'string' || name === 'in_use' || !name.trim() || name !== name.trim() || new TextEncoder().encode(name).length > 200 || /[\\/:*?"<>|\x00-\x1f]/.test(name) || name.includes('..') || name.endsWith('.')) throw new TypeError('Source preset name is invalid.');
        if (!(expectedRevision === null || typeof expectedRevision === 'string' && expectedRevision.length > 0)
            || typeof expectedActiveRevision !== 'string' || !expectedActiveRevision) throw new TypeError('Source preset saves require inspected file and active revisions.');
        const preset = snapshotSourcePreset(args.preset);
        return await executeManaged('presets.mutate', { action: 'save-source', name, expectedRevision, expectedActiveRevision, preset }) as boolean;
    };
    const renameSourcePreset = async (args: BrowserSourcePresetRename): Promise<boolean> => {
        assertEnabled();
        const fields = ['kind', 'name', 'newName', 'expectedRevision', 'expectedNewRevision', 'expectedActiveRevision', 'catalog', 'preset', 'revisions'];
        const exact = (value: unknown, fields: string[]) => object(value) && plain(value) && Reflect.ownKeys(value).length === fields.length && Reflect.ownKeys(value).every(key => typeof key === 'string' && fields.includes(key)
            && Object.getOwnPropertyDescriptor(value, key)?.enumerable && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'));
        const array = (value: unknown): value is unknown[] => Array.isArray(value) && Reflect.ownKeys(value).length === value.length + 1 && Object.keys(value).length === value.length
            && Object.keys(value).every((key, index) => key === String(index) && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'));
        if (!exact(args, fields) || args.kind !== 'chat-completion' || typeof args.name !== 'string' || !args.name || typeof args.newName !== 'string' || !args.newName
            || typeof args.expectedRevision !== 'string' || !args.expectedRevision || !(args.expectedNewRevision === null || typeof args.expectedNewRevision === 'string' && args.expectedNewRevision)
            || typeof args.expectedActiveRevision !== 'string' || !args.expectedActiveRevision || !array(args.catalog) || !args.catalog.length || args.catalog.length > 128
            || !array(args.revisions) || args.revisions.length) throw new TypeError('Source preset rename requires exact inspected JSON arguments.');
        const catalog = args.catalog.map(row => {
            if (!exact(row, ['name', 'revision']) || typeof row.name !== 'string' || !row.name || typeof row.revision !== 'string' || !row.revision) throw new TypeError('Source preset rename requires inspected catalog rows.');
            return { name: row.name, revision: row.revision };
        });
        const preset = snapshotSourcePreset(args.preset);
        return await executeManaged('presets.mutate', { action: 'rename-source', kind: args.kind, name: args.name, newName: args.newName, expectedRevision: args.expectedRevision, expectedNewRevision: args.expectedNewRevision, expectedActiveRevision: args.expectedActiveRevision, catalog, preset, revisions: [] }) as boolean;
    };
    const updateSourcePresetList = async (args: BrowserSourcePresetListUpdate): Promise<boolean> => {
        assertEnabled();
        const exact = (value: unknown, fields: string[]) => object(value) && plain(value) && Reflect.ownKeys(value).length === fields.length && Reflect.ownKeys(value).every(key => typeof key === 'string' && fields.includes(key)
            && Object.getOwnPropertyDescriptor(value, key)?.enumerable && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'));
        const array = (value: unknown): value is unknown[] => Array.isArray(value) && Reflect.ownKeys(value).length === value.length + 1 && Object.keys(value).length === value.length
            && Object.keys(value).every((key, index) => key === String(index) && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'));
        if (!exact(args, ['kind', 'name', 'expectedRevision', 'expectedActiveRevision', 'catalog', 'preset', 'revisions']) || args.kind !== 'chat-completion' || typeof args.name !== 'string' || !args.name
            || !(args.expectedRevision === null || typeof args.expectedRevision === 'string' && args.expectedRevision) || typeof args.expectedActiveRevision !== 'string' || !args.expectedActiveRevision
            || !array(args.catalog) || args.catalog.length > 128 || !array(args.revisions) || args.revisions.length) throw new TypeError('Source list updates require exact inspected JSON arguments.');
        const catalog = args.catalog.map(row => {
            if (!exact(row, ['name', 'revision']) || typeof row.name !== 'string' || !row.name || typeof row.revision !== 'string' || !row.revision) throw new TypeError('Source list updates require inspected catalog rows.');
            return { name: row.name, revision: row.revision };
        });
        const preset = snapshotSourcePreset(args.preset);
        return await executeManaged('presets.mutate', { action: 'update-list-source', kind: args.kind, name: args.name, expectedRevision: args.expectedRevision, expectedActiveRevision: args.expectedActiveRevision, catalog, preset, revisions: [] }) as boolean;
    };
    const deleteSourcePreset = async (args: BrowserSourcePresetDeletion): Promise<boolean> => {
        assertEnabled();
        const fields = ['kind', 'name', 'expectedRevision', 'expectedActiveRevision', 'catalog', 'selectFallback', 'revisions'];
        if (!plain(args) || Reflect.ownKeys(args).length !== fields.length || Reflect.ownKeys(args).some(key => typeof key !== 'string' || !fields.includes(key)
            || !Object.getOwnPropertyDescriptor(args, key)?.enumerable || !Object.hasOwn(Object.getOwnPropertyDescriptor(args, key)!, 'value'))
            || args.kind !== 'chat-completion' || typeof args.name !== 'string' || !args.name || typeof args.expectedRevision !== 'string' || !args.expectedRevision
            || typeof args.expectedActiveRevision !== 'string' || !args.expectedActiveRevision || typeof args.selectFallback !== 'boolean'
            || !Array.isArray(args.catalog) || !args.catalog.length || args.catalog.length > 128 || !Array.isArray(args.revisions) || args.revisions.length) throw new TypeError('Source preset deletion requires exact inspected JSON arguments.');
        const catalog = args.catalog.map(row => {
            if (!plain(row) || Reflect.ownKeys(row).length !== 2 || Reflect.ownKeys(row).some(key => key !== 'name' && key !== 'revision'
                || !Object.getOwnPropertyDescriptor(row, key)?.enumerable || !Object.hasOwn(Object.getOwnPropertyDescriptor(row, key)!, 'value'))
                || typeof row.name !== 'string' || !row.name || typeof row.revision !== 'string' || !row.revision) throw new TypeError('Source preset deletion requires inspected catalog rows.');
            return { name: row.name, revision: row.revision };
        });
        return await executeManaged('presets.mutate', { action: 'delete-source', kind: args.kind, name: args.name, expectedRevision: args.expectedRevision, expectedActiveRevision: args.expectedActiveRevision, catalog, selectFallback: args.selectFallback, revisions: [] }) as boolean;
    };
    const mutateReasoning = async (input: BrowserReasoningMutationInput, onSaved?: (revision: string) => void, signal?: AbortSignal): Promise<string> => {
        assertEnabled();
        if (!object(input) || !plain(input)) throw new TypeError('Reasoning mutation input must be a plain object.');
        const action = input.action;
        const allowed = action === 'set' ? ['action', 'at', 'value'] : ['action', 'name'];
        if (Reflect.ownKeys(input).some(key => typeof key !== 'string' || !allowed.includes(key))) throw new TypeError('Reasoning mutation input contains unsupported fields.');
        const boundedText = (value: unknown) => typeof value === 'string' && value.length <= 262144;
        if (action === 'set') {
            const { at, value } = input;
            if (!boundedText(value)) throw new TypeError('Reasoning value must be bounded text.');
            if (at !== undefined && at !== null && !(typeof at === 'number' && Number.isFinite(at)) && !boundedText(at)) throw new TypeError('Reasoning index must be bounded text, a finite number, or null.');
            return await executeManaged('reasoning.mutate', { action: 'set', ...(at === undefined ? {} : { at }), value }, { onReasoningSaved: onSaved, signal }) as string;
        }
        const name = 'name' in input ? input.name : undefined;
        if (action !== 'template' || !boundedText(name)) throw new TypeError('Reasoning mutation requires a set action or a template action with a bounded name.');
        return await executeManaged('reasoning.mutate', { action: 'template', name }) as string;
    };
    const mutateTokenizer = async (name: string, abortController?: unknown): Promise<string> => {
        assertEnabled();
        if (typeof name !== 'string' || name.length > 262144 || name.includes('\0')) throw new TypeError('Tokenizer name must be bounded text without NUL.');
        return await executeManaged('tokenizer.select', { name }, { _abortController: abortController }) as string;
    };
    let publishingSystem = false;
    const sendSystemMessage = async (text: string, signal?: AbortSignal, topic?: string): Promise<string> => {
        assertEnabled();
        if (typeof text !== 'string' || text.length > 262144 || text.includes('\0')) throw new TypeError('System message must be bounded text without NUL.');
        if (topic !== undefined && (!text || !['help', 'slash_commands', 'formatting', 'hotkeys', 'macros'].includes(topic))) throw new TypeError('Invalid browser help topic or text.');
        if (publishingSystem) throw new Error('A system message is already being published.');
        publishingSystem = true;
        try {
            await executeManaged('messages.system', topic === undefined ? { text } : { text, topic }, { signal });
            return '';
        } finally { publishingSystem = false; }
    };
    const publishMessage = async (operation: 'messages.narrator' | 'messages.comment' | 'messages.user' | 'messages.assistant', text: string, options: Record<string, string | undefined>, signal?: AbortSignal) => {
        assertEnabled();
        if (typeof text !== 'string' || text.length > 262144 || text.includes('\0')) throw new TypeError(`${operation} requires bounded text without NUL.`);
        if (!object(options) || !plain(options)) throw new TypeError(`Invalid ${operation} options.`);
        const captured: Record<string, string> = {};
        const ask = Object.getOwnPropertyDescriptor(options, 'ask');
        if (ask) {
            if (operation !== 'messages.user' || !ask.enumerable || ask.value !== 'true' || Reflect.ownKeys(options).length !== 1) throw new TypeError(`Invalid ${operation} options.`);
            captured.ask = 'true';
        } else {
            const direct = operation === 'messages.user' && Object.hasOwn(options, 'messageBias');
            const allowed = direct ? ['name', 'avatar', 'messageBias', 'at', 'compact']
                : operation === 'messages.comment' ? ['at', 'compact'] : operation === 'messages.assistant' ? ['name', 'avatar', 'at', 'compact'] : ['name', 'at', 'compact'];
            if (Object.keys(options).some(key => !allowed.includes(key))) throw new TypeError(`Invalid ${operation} options.`);
            for (const key of allowed) {
                const descriptor = Object.getOwnPropertyDescriptor(options, key);
                if (!descriptor) continue;
                const value = descriptor.value;
                if (value === undefined && key !== 'messageBias' && 'value' in descriptor) continue;
                if (typeof value !== 'string' || value.length > 262144 || value.includes('\0')) throw new TypeError(`${operation} options must be bounded text without NUL.`);
                captured[key] = value;
            }
            if (direct && ((captured.at !== undefined && !Number.isSafeInteger(Number(captured.at)))
                || (captured.compact !== undefined && !['true', 'false'].includes(captured.compact)))) throw new TypeError('Invalid messages.user options.');
        }
        return await executeManaged(operation, { text, options: captured }, { signal }) as (Record<string, unknown> & { mes: string }) | null;
    };
    const sendNarratorMessage: BrowserSlashFacade['sendNarratorMessage'] = async (text, options, signal) => (await publishMessage('messages.narrator', text, options, signal))!;
    const sendCommentMessage: BrowserSlashFacade['sendCommentMessage'] = async (text, options, signal) => (await publishMessage('messages.comment', text, options, signal))!;
    const sendManualMessage: BrowserSlashFacade['sendManualMessage'] = async (role, text, options, signal) => {
        if (role !== 'user' && role !== 'assistant') throw new TypeError('Invalid manual message role.');
        return publishMessage(role === 'user' ? 'messages.user' : 'messages.assistant', text, options, signal);
    };
    let updatingPickSeed = false;
    const rerollPick = async (input: string, signal?: AbortSignal): Promise<string> => {
        assertEnabled();
        if (typeof input !== 'string' || input.length > 262144 || input.includes('\0')) throw new TypeError('Pick seed must be bounded text without NUL.');
        if (updatingPickSeed) throw new Error('A pick seed update is already pending.');
        updatingPickSeed = true;
        try {
            const result = await executeManaged('messages.reroll-pick', { input }, { signal });
            return typeof result === 'string' ? result : String((result as { seed: number | string }).seed);
        } finally { updatingPickSeed = false; }
    };
    let updatingNarratorName = false;
    const setNarratorName = async (name: string, signal?: AbortSignal): Promise<string> => {
        assertEnabled();
        if (typeof name !== 'string' || name.length > 262144 || name.includes('\0')) throw new TypeError('Narrator name must be bounded text without NUL.');
        // A delayed earlier terminal receipt must not overwrite a newer name.
        if (updatingNarratorName) throw new Error('A narrator name update is already pending.');
        updatingNarratorName = true;
        try {
            await executeManaged('messages.narrator-name', { name }, { signal });
            return '';
        } finally { updatingNarratorName = false; }
    };
    const mutateGroupMember = async (action: 'enable' | 'disable' | 'up' | 'down' | 'add' | 'remove', member: string): Promise<string> => {
        assertEnabled();
        if (!['enable', 'disable', 'up', 'down', 'add', 'remove'].includes(action)) throw new TypeError('Group member action must be enable, disable, up, down, add or remove.');
        if (typeof member !== 'string' || member.length > 262144 || member.includes('\0')) throw new TypeError('Group member must be bounded text without NUL.');
        return await executeManaged('groups.member', { action, member }) as string;
    };
    const mutateTag = async (action: 'add' | 'remove', name: string | undefined, tagName: string): Promise<string> => {
        assertEnabled();
        if (action !== 'add' && action !== 'remove') throw new TypeError('Tag mutation action must be add or remove.');
        if (name !== undefined && (typeof name !== 'string' || name.length > 262144 || name.includes('\0'))) throw new TypeError('Tag entity name must be bounded text without NUL.');
        if (typeof tagName !== 'string' || tagName.length > 65536 || tagName.includes('\0')) throw new TypeError('Tag name must be bounded text without NUL.');
        return await executeManaged('tags.mutate', { action, ...(name === undefined ? {} : { name }), tagName }) as string;
    };
    // Inspect descriptors before reading caller-owned fields; never execute accessors or toJSON.
    const tagImportRecord = (value: unknown, fields: readonly string[]): Record<string, unknown> => {
        if (!object(value) || !plain(value)) throw new TypeError('Tag import requires a plain record.');
        const descriptors = Object.getOwnPropertyDescriptors(value);
        if (Reflect.ownKeys(descriptors).length !== fields.length || Reflect.ownKeys(descriptors).some(key => typeof key !== 'string' || !fields.includes(key)
            || !descriptors[key].enumerable || !Object.hasOwn(descriptors[key], 'value'))) throw new TypeError('Tag import requires exact plain data fields.');
        return Object.fromEntries(fields.map(key => [key, descriptors[key].value]));
    };
    const tagImportArray = (value: unknown): unknown[] => {
        if (!Array.isArray(value)) throw new TypeError('Tag import requires a dense array.');
        const descriptors = Object.getOwnPropertyDescriptors(value);
        const length = Object.getOwnPropertyDescriptor(value, 'length')!.value as number;
        if (length > 100 || Reflect.ownKeys(descriptors).length !== length + 1) throw new TypeError('Tag import array exceeds its budget or has extra fields.');
        const result: unknown[] = [];
        for (let index = 0; index < length; index++) {
            const descriptor = descriptors[String(index)];
            if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new TypeError('Tag import arrays must contain plain data.');
            result.push(descriptor.value);
        }
        return result;
    };
    const tagImportText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max && !value.includes('\0');
    const tagImportTarget = (name: unknown, mode: unknown) => {
        if (name !== undefined && !tagImportText(name, 262144) || mode !== undefined && !tagImportText(mode, 32)) throw new TypeError('Tag import name and mode must be bounded text without NUL.');
    };
    const previewTagImport = async (name?: string, mode?: string): Promise<NativeTagImportPreview | null> => {
        assertEnabled();
        tagImportTarget(name, mode);
        await host.beforeStart?.();
        assertEnabled();
        const response = await host.request('tags.import.preview', { ...(name === undefined ? {} : { name }), ...(mode === undefined ? {} : { mode }) });
        assertEnabled();
        let value: unknown = response;
        if (object(response) && Object.hasOwn(response, 'status')) {
            const envelope = tagImportRecord(response, ['status', 'result']);
            if (envelope.status !== 'done') throw new TypeError('Tag import preview has no completed response.');
            value = envelope.result;
        }
        if (value === null) return null;
        const preview = tagImportRecord(value, ['revision', 'characterName', 'mode', 'candidates']);
        if (typeof preview.revision !== 'string' || !/^[0-9a-f]{64}$/.test(preview.revision) || !tagImportText(preview.characterName, 65536)
            || !['ask', 'all', 'existing', 'none'].includes(preview.mode as string)) throw new TypeError('Invalid tag import preview.');
        const candidates = tagImportArray(preview.candidates).map(value => {
            const candidate = tagImportRecord(value, ['kind', 'name']);
            if (!['existing', 'new', 'folder'].includes(candidate.kind as string) || !tagImportText(candidate.name, 65536)) throw new TypeError('Invalid tag import candidate.');
            return Object.freeze({ kind: candidate.kind as NativeTagImportPreview['candidates'][number]['kind'], name: candidate.name });
        });
        const snapshot = { revision: preview.revision, characterName: preview.characterName, mode: preview.mode as NativeTagImportPreview['mode'], candidates };
        if (new TextEncoder().encode(JSON.stringify(snapshot)).length > 16 * 1024 * 1024) throw new TypeError('Tag import preview exceeds its transport byte budget.');
        Object.freeze(candidates);
        return Object.freeze(snapshot);
    };
    const importTags = async (name: string | undefined, mode: string | undefined, revision: string, decision: NativeTagImportDecision): Promise<string> => {
        assertEnabled();
        tagImportTarget(name, mode);
        if (typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision)) throw new TypeError('Tag import revision must be a lowercase SHA256.');
        const snapshot = tagImportRecord(decision, ['action', 'selected', 'remember']);
        if (!['selected', 'all', 'existing', 'none', 'cancel'].includes(snapshot.action as string) || typeof snapshot.remember !== 'boolean') throw new TypeError('Invalid tag import decision.');
        const selected = tagImportArray(snapshot.selected), seen = new Set<number>();
        for (const index of selected) {
            if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= 100 || seen.has(index)) throw new TypeError('Invalid tag import selected index.');
            seen.add(index);
        }
        return await executeManaged('tags.import', { ...(name === undefined ? {} : { name }), ...(mode === undefined ? {} : { mode }), revision,
            decision: { action: snapshot.action, selected, remember: snapshot.remember } }) as string;
    };
    const navigateMedia = async (messageId: number, message: Record<string, unknown>, direction: 'left' | 'right'): Promise<string> => {
        assertEnabled();
        if (!Number.isSafeInteger(messageId) || messageId < 0 || !object(message) || !plain(message) || (direction !== 'left' && direction !== 'right')) throw new TypeError('Media navigation requires a native message index, a raw message object and a left or right direction.');
        // Source listeners can retain their mutable candidate. Capture before the first await.
        const ancestors = new Set<object>();
        let nodes = 0;
        const validate = (value: unknown, depth = 0): void => {
            if (++nodes > 100000 || depth > 64) throw new TypeError('Media navigation candidate exceeds its JSON budget.');
            if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return;
            if (!value || typeof value !== 'object' || !Array.isArray(value) && !plain(value) || ancestors.has(value)) throw new TypeError('Media navigation candidate must contain only JSON values.');
            ancestors.add(value);
            if (Array.isArray(value) && Object.keys(value).length !== value.length) throw new TypeError('Media navigation arrays must be dense JSON arrays.');
            for (const key of Reflect.ownKeys(value)) {
                if (Array.isArray(value) && key === 'length') continue;
                const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
                if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value') || Array.isArray(value) && (!/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) throw new TypeError('Media navigation candidate must have plain enumerable JSON fields.');
                validate(descriptor.value, depth + 1);
            }
            ancestors.delete(value);
        };
        validate(message);
        const encoded = JSON.stringify(message);
        if (new TextEncoder().encode(encoded).length > 2 * 1024 * 1024 - 1024) throw new TypeError('Media navigation candidate exceeds its transport byte budget.');
        const snapshot = JSON.parse(encoded);
        const result = await executeManaged('media.navigate', { messageId, message: snapshot, direction }) as string;
        if (result !== String((snapshot.extra as Record<string, unknown> | undefined)?.media_index)) {
            dispose();
            throw Error('Media navigation has no verified index receipt. Inspect saved state; do not replay it.');
        }
        return result;
    };
    const setMediaDisplay = async (messageId: number, display: 'list' | 'gallery'): Promise<string> => {
        assertEnabled();
        if (!Number.isSafeInteger(messageId) || messageId < 0 || (display !== 'list' && display !== 'gallery')) throw new TypeError('Media display requires a native message index and list or gallery display.');
        const result = await executeManaged('media.display', { messageId, display });
        if (typeof result !== 'string' || result !== display) {
            dispose();
            throw Error('Media display has no verified display receipt. Inspect saved state; do not replay it.');
        }
        return result;
    };
    const setMediaCaption = async (messageId: number, mediaIndex: number, caption: string): Promise<string> => {
        assertEnabled();
        if (!Number.isSafeInteger(messageId) || messageId < 0 || !Number.isSafeInteger(mediaIndex) || mediaIndex < 0 || typeof caption !== 'string' || new TextEncoder().encode(caption).length > 4096) throw new TypeError('Media caption requires nonnegative safe integer message and media indices and bounded UTF-8 text.');
        const result = await executeManaged('media.caption', { messageId, mediaIndex, caption });
        if (typeof result !== 'string' || result !== caption) {
            dispose();
            throw Error('Media caption has no verified caption receipt. Inspect saved state; do not replay it.');
        }
        return result;
    };
    const removeMessageFile = async (messageId: number, fileIndex: number, onContinued?: (result: BrowserMessageFileRemovalResult) => unknown | Promise<unknown>): Promise<BrowserMessageFileRemovalResult> => {
        assertEnabled();
        if (!Number.isSafeInteger(messageId) || messageId < 0 || !Number.isSafeInteger(fileIndex) || fileIndex < 0) throw new TypeError('Message file removal requires nonnegative safe integer message and file indices.');
        return await executeManaged('messages.file.delete', { messageId, fileIndex }, onContinued ? { onFileRemovalContinued: onContinued } : {}) as BrowserMessageFileRemovalResult;
    };
    const unlinkMessageMedia = async (messageId: number, mediaIndex: number, all: boolean, onContinued?: (result: BrowserMessageMediaUnlinkResult) => unknown | Promise<unknown>): Promise<BrowserMessageMediaUnlinkResult> => {
        assertEnabled();
        if (!Number.isSafeInteger(messageId) || messageId < 0 || !Number.isSafeInteger(mediaIndex) || mediaIndex < 0 || typeof all !== 'boolean') throw new TypeError('Message media unlink requires nonnegative safe integer message and media indices and an explicit boolean all mode.');
        return await executeManaged('messages.media.unlink', { messageId, mediaIndex, all }, onContinued ? { onMediaUnlinkContinued: onContinued } : {}) as BrowserMessageMediaUnlinkResult;
    };
    const truncateMessages: BrowserSlashFacade['truncateMessages'] = async (index, length, onSaved) => {
        assertEnabled();
        if (!Number.isSafeInteger(index) || !Number.isSafeInteger(length) || index < 0 || index >= length || length > 10000) throw new TypeError('Invalid deletion range.');
        await executeManaged('messages.truncate', { index, length }, { onSaved });
    };
    const editMessageSender: BrowserSlashFacade['editMessageSender'] = async (index, field, value, onSenderSaved, signal) => {
        assertEnabled();
        if (!Number.isSafeInteger(index) || index < 0 || typeof value !== 'string' || !value || value.length > 262144 || value.includes('\0')
            || value.trim() !== value || field !== 'name' && !(field === 'role' && ['user', 'assistant', 'system'].includes(value))) throw new TypeError('Invalid message sender change.');
        return await executeManaged('messages.sender', { index, field, value }, { onSenderSaved, signal }) as string;
    };
    const setMessageVisibility = async (messageIds: readonly number[], hidden: boolean, onSaved?: (revision: string) => void, signal?: AbortSignal): Promise<string> => {
        assertEnabled();
        if (!Array.isArray(messageIds) || messageIds.length > 500 || typeof hidden !== 'boolean') throw new TypeError('Message visibility requires at most 500 ordered message indices and a boolean hidden state.');
        for (let index = 0; index < messageIds.length; index++) {
            const id = messageIds[index];
            if (!Number.isSafeInteger(id) || id < 0 || index > 0 && id <= messageIds[index - 1]) throw new TypeError('Message visibility requires unique increasing nonnegative message indices.');
        }
        const result = await executeManaged('messages.visibility', { messageIds: messageIds.slice(), hidden }, { onVisibilitySaved: onSaved, signal });
        if (result !== '') {
            dispose();
            throw Error('Message visibility has no verified receipt. Inspect state; do not replay it.');
        }
        return result;
    };
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        host.retireLoaders?.();
        for (const timer of progressTimers) clearTimeout(timer);
        progressTimers.clear();
        w.document?.removeEventListener('click', onControlClick);
        for (const invocation of [...active.values()]) cancel(invocation, 'Managed browser Slash realm was disposed. Inspect the retained operation; it was not replayed.');
    };
    w.addEventListener('pagehide', dispose, { once: true });
    w.addEventListener('freeze', dispose, { once: true });
    return { createScope, executeSlashCommandsWithOptions, executeSlashCommandsOnChatInput, branchChat, createCheckpoint, renameChat,
        get isExecutingCommandsFromChatInput() { return chatRun !== undefined; },
        get commandsFromChatInputAbortController() { return chatRun?.controller ?? null; },
        activateScriptButtons, deactivateScriptButtons, pauseScriptExecution, stopScriptExecution,
        mutatePreset, saveSourcePreset, deleteSourcePreset, renameSourcePreset, updateSourcePresetList, mutateGroupMember, mutateTag, previewTagImport, importTags, mutateReasoning, mutateTokenizer, navigateMedia, setMediaDisplay, setMediaCaption, setMessageVisibility, editMessageSender, truncateMessages, removeMessageFile, unlinkMessageMedia, sendSystemMessage, sendNarratorMessage, sendCommentMessage, sendManualMessage, setNarratorName, rerollPick, isActive: () => !disposed, isClosure: (value: unknown) => value !== null && typeof value === 'object' && closureIds.has(value), dispose };
}
