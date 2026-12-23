import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Request } from 'express';
import { ApiError, requireObject, requireSafeId } from './contract.js';
import { readCharacterChatSnapshot } from './chat-snapshot.js';
import { assertExclusiveGroupChat, getGroupSync, readGroupConversation } from './group-management.js';
import { reloadSourceGroupConversation } from './source-group-reload.js';
import { seedReloadGreeting } from './persona-greeting.js';
import { sourceAttachmentFiles } from './source-text-attachments.js';
import { sourceUploadDigest } from './tavern-helper-display-media.js';
import { readGlobalMacros, readLocalMacros, saveGlobalMacros, saveLocalMacros } from './macro-management.js';
import { createMacroContext } from './macros.js';
import { createSession, readCharacterSync, readSettings, type HeadlessSession } from './session.js';
import { listPersonas } from './persona-management.js';
import { captureHelperMacroConversation } from './tavern-helper-context.js';
import { registerNativeSlashCommands, type ReviewedSlashChange } from './slash-native-commands.js';
import { executeNativeSlash, SlashCommand, SlashCommandArgument, SlashCommandNamedArgument, SlashCommandRegistry, SlashCommandScope, SlashCommandClosure, SlashCommandAbortController, SlashCommandBreakController, SlashCommandDebugController, SlashCommandParserError, SlashCommandExecutionError, type NativeSlashArguments, type NamedAssignment, type Executor } from './slash-runtime/index.js';
import { registerNativeRegexCommands } from './slash-regex-commands.js';
import { admitBrowserExecutionOperation, assertBrowserExecutionOwner, checkpointBrowserExecutionOperationIntent, finishBrowserExecutionOperation, type BrowserExecutionOwnerIdentity, type BrowserExecutionNativeIntent, type BrowserExecutionOperationReceipt } from './tavern-helper-browser-owner.js';
import { createNativeResourceApi, deleteNativeHelperSourcePreset, renameNativeHelperSourcePreset, updateNativeHelperSourcePresetList, NativeHelperPresetListenerError, prepareTavernHelperLorebookSettingsMutation, saveAndLoadNativeHelperSourcePreset } from './tavern-helper-resource-api.js';
import { inspectBrowserWorldbookBindings } from './tavern-helper-browser-worldbook-bindings.js';
import { redactProviderText } from './redaction.js';
import { PRESET_CONNECTION_FIELDS, PRESET_SETTING_KEYS } from './preset-mapping.js';
import { getPreset } from './presets.js';
import { event_types } from './extension-runtime/events.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { TavernHelperPresetControls } from './tavern-helper-preset-controls.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import { prepareCharacterRename, renameHistory } from './slash-character-rename.js';
import { type TemporaryChat, prepareSourceChatRename, prepareSourceChatTransition, truncateBrowserChat, publishNativeBrowserMediaCaption, publishNativeBrowserMediaDisplay, publishNativeBrowserMediaNavigation, publishNativeBrowserMessageFileRemoval, publishNativeBrowserMessageMediaUnlink, publishNativeBrowserMessageVisibility, renameNativeChatMessageSender, rerollNativeChatPick, setNativeChatMessageRole, sendNativeSlashMessage, sendNativeSystemMessage, setNativeNarratorName, setNativeSlashReasoning, type NativeBrowserMessageFilePublication, type NativeBrowserMessageMediaPublication } from './tavern-helper-chat-api.js';
import { selectNativeSlashReasoningTemplate } from './slash-reasoning.js';
import { runNativeGroupMemberAction } from './slash-group-member.js';
import { mutateNativeSlashTag } from './slash-tags.js';
import { nativeSlashTokenizer } from './slash-tokenizer.js';
import type { BrowserTokenizerSelection } from './tavern-helper-browser-slash-contract.js';
import type { BrowserTagMutation } from './tavern-helper-browser-slash-contract.js';
import { previewNativeTagImport, applyNativeTagImport } from './slash-tag-import.js';
import type { BrowserTagImport } from './tavern-helper-browser-slash-contract.js';
import { assertCharacterIdle, assertChatIdle } from './generation-store.js';
import { BROWSER_SLASH_MARKER as MARKER, BROWSER_SLASH_OPERATIONS, type BrowserSlashValue as Value, type BrowserSlashGraph as Graph, type BrowserSlashDiagnostic, type BrowserSlashScopeSnapshot, type BrowserSlashClosureSnapshot, type BrowserSlashStart, type BrowserSlashCommandSnapshot, type BrowserPresetMutation, type BrowserReasoningMutation, type BrowserSystemMessage, type BrowserNarratorMessage, type BrowserCommentMessage, type BrowserManualMessage, type BrowserNarratorName, type BrowserGroupMemberMutation, type BrowserMediaNavigation, type BrowserMediaDisplay, type BrowserMediaCaption, type BrowserMessageVisibility, type BrowserSenderChange, type BrowserSenderMutation, type BrowserMessageFileRemoval, type BrowserMessageMediaUnlink } from './tavern-helper-browser-slash-contract.js';

export { BROWSER_SLASH_OPERATIONS };
export const MAX_BROWSER_SLASH_ACTIVE = 4;
export const MAX_BROWSER_SLASH_INVOCATIONS = 128;
export const MAX_BROWSER_SLASH_TASKS = 128;
export const MAX_BROWSER_SLASH_CALLBACKS = 512;
const SOURCE_GENERATION_WAIT_COMMANDS: Record<string, true> = { trigger: true, continue: true, cont: true, regenerate: true, regen: true, impersonate: true, imp: true, gen: true, genraw: true, sysgen: true };
export const MAX_BROWSER_SLASH_ARGUMENT_BYTES = 2 * 1024 * 1024;
export const MAX_BROWSER_SLASH_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_BROWSER_SLASH_RETAINED_BYTES = 32 * 1024 * 1024;
const MAX_OBJECTS = 512;
const MAX_PENDING = 16;
const MAX_COMMANDS = 1024;
const HEADROOM = 8192;
const PROGRESS_HEADROOM = 256;
const pending = Object.freeze({ state: 'pending' });
const invalid = (message: string) => new ApiError(400, 'validation', message, { retryable: false });
const conflict = (message: string) => new ApiError(409, 'conflict', message, { retryable: false });
const hash = (text: string) => crypto.createHash('sha256').update(text).digest('hex');
type Failure = { code: string; message: string; retryable: false; requiresReview?: boolean; nativeIntent?: BrowserExecutionNativeIntent; diagnostic?: BrowserSlashDiagnostic };
type Transport = { json: string; bytes: number };
type Stage = { original: { revision: string; experimental?: boolean }; variables: Record<string, unknown>; bytes: number };
type Callback = { id: string; transport: Transport; resolve(value: unknown): void; reject(error: unknown): void };
type Task = { id: string; requestId: string; callbacks: Callback[]; terminal?: Transport; settled: boolean; global?: Stage; local?: Stage; diagnostics?: Array<{ message: string; diagnostic?: BrowserSlashDiagnostic; bytes: number }>; work?: Promise<void> };
type PresetSave = { context: string; token: object; bytes: number; invoke(values: unknown[], controls?: unknown): Promise<{ name: string; preset: unknown }> };
type Progress = { sequence: number; done: number; total: number };
type Invocation = {
    id: string; controller: AbortController; nativeController: SlashCommandAbortController; tasks: Map<string, Task>;
    scopes: Map<string, SlashCommandScope>; closures: Map<string, SlashCommandClosure>; breakControllers: Map<string, SlashCommandBreakController>;
    scopeIds: WeakMap<SlashCommandScope, string>; closureIds: WeakMap<SlashCommandClosure, string>; breakControllerIds: WeakMap<SlashCommandBreakController, string>;
    contexts: Map<string, Pick<NativeSlashArguments, '_parseClosure' | '_executeSubcommand'>>; acknowledgements: Map<string, { fingerprint: string; revision: number }>;
    presetSaves: Map<string, PresetSave>; presetTokens: WeakMap<object, { id: string; context: string }>;
    callbackCount: number; bytes: number; graphBytes: number; revision: number; cancelled: boolean; settled: boolean;
    registry?: SlashCommandRegistry; reviewFailure?: Failure; unknownFailure?: Failure; deadline?: number;
    savedCommand?: 'newchat' | 'delchat' | 'rename-char' | 'renamechat' | 'closechat' | 'tempchat' | 'checkpoint-create' | 'checkpoint-go' | 'checkpoint-exit' | 'branch-create' | 'world' | ReviewedSlashChange;
    reviewTarget?: { close: true } | { temporary: true } | { chatId: string; selectRevision: string } & ({ groupId: string } | { avatar: string; renamedFrom?: string });
    progress?: Progress;
    debugController?: SlashCommandDebugController;
    executorIds?: WeakMap<Executor, string>;
    control?: { sequence: number; action: 'pause' | 'continue'; reason: string; paused: boolean; bytes: number };
    mutation?: { effects: boolean; uncertain: boolean; retired: boolean; intent?: BrowserExecutionNativeIntent };
    appliedPresetControls?: Array<{ key: string; value: unknown }>;
};
export type BrowserSlashService = { dispatch(operation: string, value: unknown): Promise<unknown>; observeFailure(invocationId: unknown): { state: 'error'; requiresReview?: true; error: Failure } | undefined; isRetired(): boolean; dispose(): void };
export type BrowserSlashOptions = {
    temporary?: TemporaryChat;
    session: HeadlessSession; request: Request; identity: BrowserExecutionOwnerIdentity; selection: HelperSelection; signal: AbortSignal;
    allowSend?: boolean;
    allowGeneration?: boolean;
    allowAvatarPicker?: boolean;
    takeManualUploads?(urls: string[]): { digest: string; bytes: number }[];
    assertActive(): void;
    /** Check the retained exact source/HTML plan without holding a queue across DSL execution. */
    checkPlan?(): void | Promise<void>;
    /** Safe read-only projections for the saved preset lifecycle, without refreshing source authority. */
    readSavedPresetState?(): Promise<{ openai: unknown; presets: unknown }>;
    withPromptOrderWrite?(publish: () => boolean): Promise<unknown[] | undefined>;
    /** Publish only staged variable CAS, retaining approval only if the exact rendered source is unchanged. */
    withVariableEffects?(publish: () => void, expectedChatVariables?: unknown, expectedGlobals?: unknown): Promise<void>;
    /** Serialize a final plan check and a publication that retires the owner. */
    withRetiringWrite?(publish: () => void | Promise<void>): Promise<void>;
    withManualMessage?(index: number, message: Record<string, unknown>, publish: () => void): Promise<{ revision: string; previousLength: number }>;
    withSlashSwipe?(index: number, message: Record<string, unknown>, deleted: boolean, publish: () => void): Promise<{ revision: string }>;
    withPersonaWrite?(type: 'catalog' | 'delete' | 'name' | 'chat' | 'character' | 'default', revision: string, publish: () => void): Promise<{ revision: string; chatRevision?: string }>;
    withPersonaSync?(ids: number[], name: string, avatar: string, publish: () => void): Promise<{ revision: string }>;
    withSlashDeletion?(ids: number[], tainted: boolean, publish: () => void): Promise<{ revision: string }>;
    withReasoning?(index: number, value: string, publish: () => void): Promise<{ revision: string }>;
    withVisibility?(messageIds: number[], hidden: boolean, publish: () => void): Promise<{ revision: string }>;
    withSender?(index: number, change: BrowserSenderChange, publish: () => void): Promise<{ revision: string }>;
    withSystemMessage?(publish: () => Record<string, unknown>): Promise<{ message: Record<string, unknown>; previousLength: number; revision: string }>;
    withNarratorName?(name: string, publish: () => void): Promise<{ name: string; revision: string }>;
    withPickSeed?(publish: () => number | string): Promise<{ seed: number | string; revision: string }>;
    /** Retain a verified file-only row update only under the explicit live-chat/files grant. */
    withMessageFileEffects?(messageId: number, fileIndex: number, publish: () => NativeBrowserMessageFilePublication): Promise<NativeBrowserMessageFilePublication['result']>;
    /** Retain a verified metadata-only media row change only under the data/live-chat grant. */
    withMessageMediaEffects?(messageId: number, mediaIndex: number, all: boolean, publish: () => NativeBrowserMessageMediaPublication): Promise<NativeBrowserMessageMediaPublication['result']>;
};
function keys(value: Record<string, unknown>, allowed: string[]): void {
    if (Object.keys(value).some(key => !allowed.includes(key))) throw invalid('Unsupported browser Slash argument.');
}
function identifier(value: unknown, label: string): string {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value)) throw invalid(`${label} must be 1..128 portable identifier characters.`);
    return value;
}
function text(value: unknown, label: string, max = 262144): string {
    if (typeof value !== 'string' || value.length > max || value.includes('\0')) throw invalid(`${label} must be bounded text without NUL.`);
    return value;
}
function sourceLabel(value: unknown): string | null | undefined {
    if (value === null) return null;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const tag = value as Record<string, unknown>;
        keys(tag, [MARKER]);
        if (tag[MARKER] === 'undefined') return undefined;
    }
    return text(value, 'Slash source label', 4096);
}
function plainObjectPrototype(prototype: object | null): boolean {
    if (prototype === null || prototype === Object.prototype) return true;
    const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor');
    return Object.getPrototypeOf(prototype) === null && typeof constructor?.value === 'function'
        && Function.prototype.toString.call(constructor.value) === Function.prototype.toString.call(Object);
}
function plainArrayPrototype(prototype: object | null): boolean {
    if (prototype === null || prototype === Array.prototype) return true;
    return Array.isArray(prototype) && plainObjectPrototype(Object.getPrototypeOf(prototype));
}
/** Do not let JSON silently erase undefined/functions, invoke toJSON, or hide cycles. */
function json(value: unknown, max: number): string {
    const ancestors = new Set<object>();
    let nodes = 0;
    function check(item: unknown, depth: number): void {
        if (++nodes > 100000 || depth > 64) throw invalid('Browser Slash value exceeds its nesting or item budget.');
        if (item === null || typeof item === 'string' || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item)) return;
        if (typeof item !== 'object') throw invalid('Browser Slash transport requires plain JSON values.');
        const array = Array.isArray(item);
        const prototype = Object.getPrototypeOf(item);
        if (!(array ? plainArrayPrototype(prototype) : plainObjectPrototype(prototype))) throw invalid('Browser Slash transport requires plain JSON values.');
        if (ancestors.has(item)) throw invalid('Browser Slash transport cannot contain object cycles.');
        ancestors.add(item);
        const ownKeys = Reflect.ownKeys(item);
        if (array && ownKeys.length !== item.length + 1) throw invalid('Browser Slash transport cannot contain sparse arrays or extra array fields.');
        for (const key of ownKeys) {
            if (array && key === 'length') continue;
            const property = Object.getOwnPropertyDescriptor(item, key);
            if (typeof key !== 'string' || !property?.enumerable || !Object.hasOwn(property, 'value')
                || array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= item.length)) throw invalid('Browser Slash transport cannot contain accessors, hidden fields, symbols, or extra array fields.');
            check(property.value, depth + 1);
        }
        ancestors.delete(item);
    }
    check(value, 0);
    const result = JSON.stringify(value);
    if (Buffer.byteLength(result) > max) throw invalid('Browser Slash transport exceeded its byte budget. No data was truncated.');
    return result;
}
function startArguments(raw: Record<string, unknown>): BrowserSlashStart {
    keys(raw, ['invocationId', 'command', 'commands', 'initialScope', 'parserFlags', 'source', 'handleParserErrors', 'handleExecutionErrors', 'controllerState', 'debugState']);
    identifier(raw.invocationId, 'invocationId');
    if (!text(raw.command, 'command')) throw invalid('Slash command must be nonempty.');
    if (raw.initialScope !== undefined) {
        const initial = requireObject(raw.initialScope, 'initialScope');
        keys(initial, ['root', 'revision', 'scopes', 'closures', 'breakControllers']);
        const root = identifier(initial.root, 'initial scope root');
        if (initial.revision !== 0) throw invalid('Initial Slash scope graph revision must be zero.');
        if (!Array.isArray(initial.scopes) || !initial.scopes.some(scope => scope && typeof scope === 'object' && scope.id === root)) throw invalid('Initial Slash scope root must be present in scopes.');
        if (!Array.isArray(initial.closures) || initial.closures.length) throw invalid('Native Slash closures cannot move between root invocations.');
    }
    if (!Array.isArray(raw.commands) || raw.commands.length > MAX_COMMANDS) throw invalid('Browser command snapshot exceeded its command limit.');
    const ids = new Set<string>(), names = new Set<string>(), validation = new SlashCommandRegistry();
    for (const item of raw.commands) {
        const command = requireObject(item, 'Browser command');
        keys(command, ['commandId', 'names', 'name', 'rawQuotes', 'splitUnnamedArgument', 'splitUnnamedArgumentCount', 'namedArgumentList', 'unnamedArgumentList']);
        const id = identifier(command.commandId, 'commandId');
        if (ids.has(id)) throw invalid('Browser command snapshot contains duplicate ids.');
        ids.add(id);
        text(command.name, 'command name', 128);
        if (!Array.isArray(command.names) || !command.names.length || command.names.length > 128) throw invalid('Browser commands require their actual registry names.');
        for (const name of command.names) {
            if (typeof name !== 'string' || !name || name.length > 128 || /[\s|=\0]/.test(name) || names.has(name)) throw invalid('Browser registry names must be unique portable command names.');
            // Use the native registry validation, including the source-reserved prefixes.
            validation.addCommandObject(SlashCommand.fromProps({ name }));
            names.add(name);
        }
        for (const key of ['rawQuotes', 'splitUnnamedArgument']) if (command[key] !== undefined && typeof command[key] !== 'boolean') throw invalid('Browser command flags must be booleans.');
        if (command.splitUnnamedArgumentCount !== undefined && (!Number.isSafeInteger(command.splitUnnamedArgumentCount) || (command.splitUnnamedArgumentCount as number) < 0 || (command.splitUnnamedArgumentCount as number) > 1024)) throw invalid('Invalid unnamed argument split count.');
        for (const key of ['namedArgumentList', 'unnamedArgumentList']) {
            const list = command[key];
            if (list === undefined) continue;
            if (!Array.isArray(list) || list.length > 128) throw invalid('Browser command argument metadata is too large.');
            for (const item of list) {
                const argument = requireObject(item, 'Command argument');
                keys(argument, key === 'namedArgumentList' ? ['name', 'acceptsMultiple', 'aliasList', 'typeList', 'isRequired'] : ['acceptsMultiple', 'typeList', 'isRequired']);
                if (key === 'namedArgumentList') text(argument.name, 'argument name', 128);
                for (const flag of ['acceptsMultiple', 'isRequired']) if (argument[flag] !== undefined && typeof argument[flag] !== 'boolean') throw invalid('Invalid command argument flag.');
                for (const field of ['typeList', 'aliasList']) if (argument[field] !== undefined && (!Array.isArray(argument[field]) || (argument[field] as unknown[]).length > 128 || (argument[field] as unknown[]).some(value => typeof value !== 'string' || value.length > 128))) throw invalid('Invalid command argument metadata.');
            }
        }
    }
    if (raw.parserFlags !== undefined) {
        const flags = requireObject(raw.parserFlags, 'parserFlags');
        if (Object.keys(flags).some(key => !['1', '2'].includes(key) || typeof flags[key] !== 'boolean')) throw invalid('Only boolean parser flags 1 and 2 are supported.');
    }
    for (const key of ['handleParserErrors', 'handleExecutionErrors']) if (raw[key] !== undefined && typeof raw[key] !== 'boolean') throw invalid('Slash error handling flags must be booleans.');
    if (raw.debugState !== undefined) {
        const state = requireObject(raw.debugState, 'Initial debugger state');
        keys(state, ['isStepping', 'isSteppingInto', 'isSteppingOut']);
        for (const key of ['isStepping', 'isSteppingInto', 'isSteppingOut']) if (typeof state[key] !== 'boolean') throw invalid('Initial debugger flags must be booleans.');
    }
    if (Object.hasOwn(raw, 'source')) sourceLabel(raw.source);
    if (raw.controllerState !== undefined) {
        const controller = requireObject(raw.controllerState, 'controllerState');
        keys(controller, ['paused', 'reason']);
        if (typeof controller.paused !== 'boolean') throw invalid('Initial controller paused state must be a boolean.');
        text(controller.reason, 'Initial controller reason', 4096);
    }
    return raw as BrowserSlashStart;
}
function mutationArguments(raw: Record<string, unknown>): BrowserPresetMutation {
    if (raw.action === 'update-list-source') {
        keys(raw, ['invocationId', 'action', 'kind', 'name', 'expectedRevision', 'expectedActiveRevision', 'catalog', 'preset', 'revisions']);
        if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)
            || raw.kind !== 'chat-completion' || raw.name === 'in_use' || typeof raw.name !== 'string'
            || !(raw.expectedRevision === null || typeof raw.expectedRevision === 'string' && raw.expectedRevision) || typeof raw.expectedActiveRevision !== 'string' || !raw.expectedActiveRevision
            || !Array.isArray(raw.catalog) || raw.catalog.length > 128 || !Array.isArray(raw.revisions) || raw.revisions.length) throw invalid('Source list updates require inspected catalog, target and active revisions.');
        json(raw, MAX_BROWSER_SLASH_ARGUMENT_BYTES);
        json(requireObject(raw.preset, 'Source preset'), 1024 * 1024);
        return raw as BrowserPresetMutation;
    }
    keys(raw, raw.action === 'rename-source' ? ['invocationId', 'action', 'kind', 'name', 'newName', 'expectedRevision', 'expectedNewRevision', 'expectedActiveRevision', 'catalog', 'preset', 'revisions'] : raw.action === 'delete-source' ? ['invocationId', 'action', 'kind', 'name', 'expectedRevision', 'expectedActiveRevision', 'catalog', 'selectFallback', 'revisions'] : raw.action === 'save-source' ? ['invocationId', 'action', 'name', 'expectedRevision', 'expectedActiveRevision', 'preset'] : raw.action === 'rename' ? ['invocationId', 'action', 'name', 'newName'] : raw.action === 'import-raw' ? ['invocationId', 'action', 'name', 'content'] : ['invocationId', 'action', 'name']);
    if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Preset mutation invocationId must be a UUID.');
    if (!['delete', 'rename', 'load', 'import-raw', 'save-source', 'delete-source', 'rename-source'].includes(raw.action as string)) throw invalid('Invalid preset mutation action.');
    for (const key of raw.action === 'rename' || raw.action === 'rename-source' ? ['name', 'newName'] : ['name']) {
        const name = raw[key];
        if (typeof name !== 'string' || !name.trim() || name !== name.trim() || Buffer.byteLength(name) > 200 || /[\\/:*?"<>|\x00-\x1f]/.test(name) || name.includes('..') || name.endsWith('.')) throw invalid('Preset mutation names must be valid native preset names.');
    }
    if (raw.action === 'import-raw' && (typeof raw.content !== 'string' || Buffer.byteLength(raw.content, 'utf8') > 1024 * 1024)) throw invalid('Raw preset content must be a string within 1 MiB UTF-8.');
    if (raw.action === 'save-source') {
        if (raw.name === 'in_use' || !(raw.expectedRevision === null || typeof raw.expectedRevision === 'string' && raw.expectedRevision.length > 0) || typeof raw.expectedActiveRevision !== 'string' || !raw.expectedActiveRevision) throw invalid('Source preset saves require a named file and explicit file and active revisions.');
        json(requireObject(raw.preset, 'Source preset'), 1024 * 1024);
    }
    if (raw.action === 'delete-source') {
        if (raw.kind !== 'chat-completion' || raw.name === 'in_use' || typeof raw.expectedRevision !== 'string' || !raw.expectedRevision || typeof raw.expectedActiveRevision !== 'string' || !raw.expectedActiveRevision
            || typeof raw.selectFallback !== 'boolean' || !Array.isArray(raw.catalog) || !raw.catalog.length || raw.catalog.length > 128 || !Array.isArray(raw.revisions) || raw.revisions.length) throw invalid('Source OpenAI deletion requires the inspected catalog, file and active revisions and explicit fallback intent.');
        for (const value of raw.catalog) {
            const row = requireObject(value, 'Source preset catalog entry');
            keys(row, ['name', 'revision']);
            if (typeof row.name !== 'string' || !row.name || typeof row.revision !== 'string' || !row.revision) throw invalid('Source preset catalog entries require names and revisions.');
        }
    }
    if (raw.action === 'rename-source') {
        if (raw.kind !== 'chat-completion' || raw.name === 'in_use' || raw.newName === 'in_use' || typeof raw.expectedRevision !== 'string' || !raw.expectedRevision
            || !(raw.expectedNewRevision === null || typeof raw.expectedNewRevision === 'string' && raw.expectedNewRevision) || typeof raw.expectedActiveRevision !== 'string' || !raw.expectedActiveRevision
            || !Array.isArray(raw.catalog) || !raw.catalog.length || raw.catalog.length > 128 || !Array.isArray(raw.revisions) || raw.revisions.length) throw invalid('Source OpenAI rename requires inspected file, catalog and active revisions.');
        for (const value of raw.catalog) {
            const row = requireObject(value, 'Source preset catalog entry');
            keys(row, ['name', 'revision']);
            if (typeof row.name !== 'string' || !row.name || typeof row.revision !== 'string' || !row.revision) throw invalid('Source preset catalog entries require names and revisions.');
        }
        json(requireObject(raw.preset, 'Source preset'), 1024 * 1024);
    }
    return raw as BrowserPresetMutation;
}
function reasoningMutationArguments(raw: Record<string, unknown>): BrowserReasoningMutation {
    keys(raw, raw.action === 'set' ? ['invocationId', 'action', 'at', 'value'] : ['invocationId', 'action', 'name']);
    if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Reasoning mutation invocationId must be a UUID.');
    if (raw.action === 'set') {
        text(raw.value, 'reasoning value');
        if (Object.hasOwn(raw, 'at') && raw.at !== null) {
            if (typeof raw.at === 'string') text(raw.at, 'reasoning index');
            else if (typeof raw.at !== 'number' || !Number.isFinite(raw.at)) throw invalid('Reasoning index must be bounded text, a finite number, or null.');
        }
    } else if (raw.action === 'template') text(raw.name, 'reasoning template name');
    else throw invalid('Reasoning mutation action must be set or template.');
    return raw as BrowserReasoningMutation;
}
function tokenizerSelectionArguments(raw: Record<string, unknown>): BrowserTokenizerSelection {
    keys(raw, ['invocationId', 'name']);
    if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Tokenizer selection invocationId must be a UUID.');
    text(raw.name, 'tokenizer name');
    return raw as BrowserTokenizerSelection;
}
function systemMessageArguments(raw: Record<string, unknown>): BrowserSystemMessage {
    keys(raw, ['invocationId', 'text', 'topic']);
    if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('System message invocationId must be a UUID.');
    text(raw.text, 'system message');
    if (raw.topic !== undefined && (typeof raw.topic !== 'string' || !['help', 'slash_commands', 'formatting', 'hotkeys', 'macros'].includes(raw.topic) || !raw.text)) {
        throw invalid('Browser help requires a known topic and nonempty text.');
    }
    return raw as BrowserSystemMessage;
}
function messageArguments(raw: Record<string, unknown>, kind: 'narrator' | 'comment' | 'user' | 'assistant'): BrowserManualMessage {
    keys(raw, kind === 'user' ? ['invocationId', 'text', 'options', 'attachments'] : ['invocationId', 'text', 'options']);
    if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Message invocationId must be a UUID.');
    text(raw.text, `${kind} message`);
    const options = requireObject(raw.options, 'Message options');
    if (Object.hasOwn(options, 'ask')) {
        if (kind !== 'user' || options.ask !== 'true' || Object.keys(options).length !== 1) throw invalid('Only user messages accept ask="true" as their sole option.');
    } else if (Object.hasOwn(options, 'messageBias')) {
        if (kind !== 'user') throw invalid('Only direct user messages accept messageBias.');
        keys(options, ['name', 'avatar', 'messageBias', 'at', 'compact']);
        for (const key of Object.keys(options)) text(options[key], `user ${key}`);
        if (options.at !== undefined && !Number.isSafeInteger(Number(options.at))) throw invalid('Direct message position must be an integer.');
        if (options.compact !== undefined && options.compact !== 'true' && options.compact !== 'false') throw invalid('Invalid direct message compact flag.');
    } else {
        keys(options, kind === 'comment' ? ['at', 'compact'] : kind === 'assistant' ? ['name', 'avatar', 'at', 'compact'] : ['name', 'at', 'compact']);
        for (const key of Object.keys(options)) text(options[key], `${kind} ${key}`);
    }
    if (Object.hasOwn(raw, 'attachments')) {
        const attachments = requireObject(raw.attachments, 'Manual attachments');
        const { files, media } = attachments;
        keys(attachments, ['files', 'media']);
        if (!Array.isArray(files) || !Array.isArray(media) || files.length + media.length < 1 || files.length + media.length > 100) throw invalid('Expected 1–100 manual attachments.');
        for (const file of files) keys(requireObject(file, 'Manual file'), ['name', 'url', 'created', 'size']);
        sourceAttachmentFiles(files);
        for (const item of media) {
            const upload = requireObject(item, 'Manual media');
            keys(upload, ['type', 'url', 'title', 'source']);
            const { title, url, type, source } = upload;
            if (typeof title !== 'string' || !title || title.length > 255 || /[\/\\\u0000-\u001f\u007f-\u009f]/.test(title)
                || typeof url !== 'string' || !url.startsWith('/user/images/') || url.length > 2048 || source !== 'upload'
                || type !== (/\.(mp4|webm)$/.test(url) ? 'video' : /\.(mp3|wav|ogg|flac)$/.test(url) ? 'audio' : 'image')) throw invalid('Invalid manual media attachment.');
        }
        if (new Set([...files, ...media].map(item => item.url)).size !== files.length + media.length) throw invalid('A manual upload can be linked only once.');
    }
    return raw as BrowserManualMessage;
}
const invocationArguments = {
    'slash.start': startArguments,
    'presets.mutate': mutationArguments,
    'reasoning.mutate': reasoningMutationArguments,
    'tokenizer.select': tokenizerSelectionArguments,
    'chats.rename': (raw: Record<string, unknown>) => {
        keys(raw, ['invocationId', 'oldFileName', 'newName']);
        if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Chat rename invocationId must be a UUID.');
        return { invocationId: raw.invocationId, oldFileName: requireSafeId(raw.oldFileName, 'chatId'), newName: text(raw.newName, 'chat name') };
    },
    'messages.system': systemMessageArguments,
    'messages.narrator': (raw: Record<string, unknown>): BrowserNarratorMessage => messageArguments(raw, 'narrator'),
    'messages.comment': (raw: Record<string, unknown>): BrowserCommentMessage => messageArguments(raw, 'comment'),
    'messages.user': (raw: Record<string, unknown>) => messageArguments(raw, 'user'),
    'messages.assistant': (raw: Record<string, unknown>) => messageArguments(raw, 'assistant'),
    'messages.narrator-name': narratorNameArguments,
    'messages.reroll-pick': (raw: Record<string, unknown>) => {
        keys(raw, ['invocationId', 'input']);
        if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Pick seed invocationId must be a UUID.');
        return { invocationId: raw.invocationId, input: text(raw.input, 'pick seed') };
    },
    'groups.member': groupMemberArguments,
    'tags.mutate': tagMutationArguments,
    'tags.import': tagImportArguments,
    'media.navigate': mediaNavigationArguments,
    'media.display': mediaDisplayArguments,
    'media.caption': mediaCaptionArguments,
    'messages.visibility': messageVisibilityArguments,
    'messages.truncate': (raw: Record<string, unknown>) => {
        keys(raw, ['invocationId', 'index', 'length']);
        if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Deletion invocationId must be a UUID.');
        if (typeof raw.index !== 'number' || typeof raw.length !== 'number' || !Number.isSafeInteger(raw.index) || !Number.isSafeInteger(raw.length)
            || raw.index < 0 || raw.index >= raw.length || raw.length > 10000) throw invalid('Invalid message deletion range.');
        return { invocationId: raw.invocationId, index: raw.index, length: raw.length };
    },
    'messages.sender': (raw: Record<string, unknown>): BrowserSenderMutation => {
        keys(raw, ['invocationId', 'index', 'field', 'value']);
        if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Message sender invocationId must be a UUID.');
        if (typeof raw.index !== 'number' || !Number.isSafeInteger(raw.index) || raw.index < 0) throw invalid('Invalid message sender index.');
        const value = text(raw.value, 'Message sender');
        if (!value || value !== value.trim() || (raw.field !== 'name' && !(raw.field === 'role' && ['user', 'assistant', 'system'].includes(value)))) throw invalid('Invalid message sender field or value.');
        return raw as BrowserSenderMutation;
    },
    'messages.file.delete': messageFileRemovalArguments,
    'messages.media.unlink': messageMediaUnlinkArguments,
};
function narratorNameArguments(raw: Record<string, unknown>): BrowserNarratorName {
    keys(raw, ['invocationId', 'name']);
    if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Narrator name invocationId must be a UUID.');
    text(raw.name, 'narrator name');
    return raw as BrowserNarratorName;
}
function groupMemberArguments(raw: Record<string, unknown>): BrowserGroupMemberMutation {
    keys(raw, ['invocationId', 'action', 'member']);
    if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Group member mutation invocationId must be a UUID.');
    if (raw.action !== 'enable' && raw.action !== 'disable' && raw.action !== 'up' && raw.action !== 'down' && raw.action !== 'add' && raw.action !== 'remove') throw invalid('Group member mutation action must be enable, disable, up, down, add, or remove.');
    text(raw.member, 'group member');
    return raw as BrowserGroupMemberMutation;
}
function tagMutationArguments(raw: Record<string, unknown>): BrowserTagMutation {
    keys(raw, ['invocationId', 'action', 'name', 'tagName']);
    if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Tag mutation invocationId must be a UUID.');
    if (raw.action !== 'add' && raw.action !== 'remove') throw invalid('Tag mutation action must be add or remove.');
    if (Object.hasOwn(raw, 'name')) text(raw.name, 'tag entity name');
    text(raw.tagName, 'tag name', 65536);
    return raw as BrowserTagMutation;
}
function tagImportArguments(raw: Record<string, unknown>): BrowserTagImport {
    keys(raw, ['invocationId', 'name', 'mode', 'revision', 'decision']);
    if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(raw.invocationId)) throw invalid('Tag import invocationId must be a lowercase UUID.');
    if (Object.hasOwn(raw, 'name')) text(raw.name, 'tag entity name');
    if (Object.hasOwn(raw, 'mode')) text(raw.mode, 'tag import mode', 32);
    if (typeof raw.revision !== 'string' || !/^[0-9a-f]{64}$/.test(raw.revision)) throw invalid('Tag import revision must be a lowercase SHA256.');
    const decision = requireObject(raw.decision, 'Tag import decision');
    keys(decision, ['action', 'selected', 'remember']);
    if (!['selected', 'all', 'existing', 'none', 'cancel'].includes(decision.action as string) || typeof decision.remember !== 'boolean'
        || !Array.isArray(decision.selected) || decision.selected.length > 100) throw invalid('Invalid tag import decision.');
    const seen = new Set<number>();
    for (const index of decision.selected) {
        if (!Number.isSafeInteger(index) || index < 0 || index >= 100 || seen.has(index)) throw invalid('Tag import selected indices must be unique bounded nonnegative integers.');
        seen.add(index);
    }
    return raw as BrowserTagImport;
}
function mediaNavigationArguments(raw: Record<string, unknown>): BrowserMediaNavigation {
    keys(raw, ['invocationId', 'messageId', 'direction', 'message']);
    if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Media navigation invocationId must be a UUID.');
    if (!Number.isSafeInteger(raw.messageId) || (raw.messageId as number) < 0) throw invalid('Media messageId must be a nonnegative safe integer.');
    if (raw.direction !== 'left' && raw.direction !== 'right') throw invalid('Media direction must be left or right.');
    const message = requireObject(raw.message, 'Media message'), extra = requireObject(message.extra, 'Media message extra');
    if (Object.hasOwn(message, 'chat_metadata') || typeof message.mes !== 'string' || !Array.isArray(extra.media) || !extra.media.length
        || extra.media.some(item => !item || typeof item !== 'object' || Array.isArray(item) || typeof item.url !== 'string')
        || !Number.isSafeInteger(extra.media_index) || (extra.media_index as number) < 0 || (extra.media_index as number) >= extra.media.length) throw invalid('Media navigation requires a complete message with valid media and an in-range integer media_index.');
    return raw as BrowserMediaNavigation;
}
function mediaDisplayArguments(raw: Record<string, unknown>): BrowserMediaDisplay {
    keys(raw, ['invocationId', 'messageId', 'display']);
    if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Media display invocationId must be a UUID.');
    if (!Number.isSafeInteger(raw.messageId) || (raw.messageId as number) < 0) throw invalid('Media messageId must be a nonnegative safe integer.');
    if (raw.display !== 'gallery' && raw.display !== 'list') throw invalid('Media display must be gallery or list.');
    return raw as BrowserMediaDisplay;
}
function mediaCaptionArguments(raw: Record<string, unknown>): BrowserMediaCaption {
    keys(raw, ['invocationId', 'messageId', 'mediaIndex', 'caption']);
    if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Media caption invocationId must be a UUID.');
    if (!Number.isSafeInteger(raw.messageId) || (raw.messageId as number) < 0) throw invalid('Media caption messageId must be a nonnegative safe integer.');
    if (!Number.isSafeInteger(raw.mediaIndex) || (raw.mediaIndex as number) < 0) throw invalid('Media caption mediaIndex must be a nonnegative safe integer.');
    if (typeof raw.caption !== 'string' || Buffer.byteLength(raw.caption, 'utf8') > 4096) throw invalid('Media caption must be bounded UTF-8 text.');
    return raw as BrowserMediaCaption;
}
function messageVisibilityArguments(raw: Record<string, unknown>): BrowserMessageVisibility {
    keys(raw, ['invocationId', 'messageIds', 'hidden']);
    if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Message visibility invocationId must be a UUID.');
    const ids = raw.messageIds;
    if (!Array.isArray(ids) || ids.length > 500 || ids.some((id, index) => !Number.isSafeInteger(id) || id < 0 || index > 0 && id <= ids[index - 1])) throw invalid('Visibility messageIds must contain at most 500 strictly increasing nonnegative safe integers.');
    if (typeof raw.hidden !== 'boolean') throw invalid('Visibility hidden must be a boolean.');
    return raw as BrowserMessageVisibility;
}
function messageFileRemovalArguments(raw: Record<string, unknown>): BrowserMessageFileRemoval {
    keys(raw, ['invocationId', 'messageId', 'fileIndex']);
    if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('File removal invocationId must be a UUID.');
    if (!Number.isSafeInteger(raw.messageId) || (raw.messageId as number) < 0) throw invalid('File removal messageId must be a nonnegative safe integer.');
    if (!Number.isSafeInteger(raw.fileIndex) || (raw.fileIndex as number) < 0) throw invalid('File removal fileIndex must be a nonnegative safe integer.');
    return raw as BrowserMessageFileRemoval;
}
function messageMediaUnlinkArguments(raw: Record<string, unknown>): BrowserMessageMediaUnlink {
    keys(raw, ['invocationId', 'messageId', 'mediaIndex', 'all']);
    if (typeof raw.invocationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.invocationId)) throw invalid('Media unlink invocationId must be a UUID.');
    if (!Number.isSafeInteger(raw.messageId) || (raw.messageId as number) < 0) throw invalid('Media unlink messageId must be a nonnegative safe integer.');
    if (!Number.isSafeInteger(raw.mediaIndex) || (raw.mediaIndex as number) < 0) throw invalid('Media unlink mediaIndex must be a nonnegative safe integer.');
    if (typeof raw.all !== 'boolean') throw invalid('Media unlink all must be a boolean.');
    return raw as BrowserMessageMediaUnlink;
}

/** Native parser per admitted invocation; browser source remains in its own approved realm. */
export function createBrowserSlashService(options: BrowserSlashOptions): BrowserSlashService {
    const { session, request, identity, signal, temporary } = options;
    const selection = { ...options.selection };
    const invocations = new Map<string, Invocation>();
    const execution = new AsyncLocalStorage<{ entry: Invocation; task: Task }>();
    const presetControls = new TavernHelperPresetControls();
    // Browser receipts cannot replace parsed executor lists. Count each immutable body once.
    const closureCommandCounts = new WeakMap<SlashCommandClosure, number>();
    let retainedBytes = 0, active = 0, disposed = false;
    let retiredMutation: Invocation | undefined;
    let presentingMessage: Invocation | undefined;
    function assertActive(): void {
        if (disposed || signal.aborted) throw conflict('The browser Slash owner was destroyed. No replay is permitted.');
        assertBrowserExecutionOwner(session, identity, 'data');
        const selected = options.selection;
        if (selected.temporary !== selection.temporary || selected.characterId !== selection.characterId || selected.groupId !== selection.groupId || selected.chatId !== selection.chatId || selected.presetName !== selection.presetName) throw conflict('Browser Slash selection changed.');
        options.assertActive();
    }
    function assertEntry(entry: Invocation): void {
        if (entry.unknownFailure) throw conflict(entry.unknownFailure.message);
        if (entry.reviewFailure) throw new ApiError(409, 'conflict', entry.reviewFailure.message, { details: { requiresReview: true } });
        if (retiredMutation && retiredMutation !== entry) throw new ApiError(409, 'conflict', 'Native publication retired this browser owner. Review the new source before executing more commands.', { details: { requiresReview: true } });
        try { assertActive(); }
        catch (error) { rememberReview(entry, error); throw error; }
        if (entry.cancelled || entry.settled || entry.controller.signal.aborted) throw conflict('This browser Slash invocation stopped. Its effects cannot be replayed.');
    }
    async function checkpoint(entry: Invocation): Promise<void> {
        assertEntry(entry);
        if (entry.savedCommand || entry.mutation?.retired) throw new ApiError(409, 'conflict', 'Saved changes require fresh browser approval before continuing.', { details: { requiresReview: true } });
        try { await options.checkPlan?.(); }
        catch (error) { rememberReview(entry, error); throw error; }
        assertEntry(entry);
    }
    function failure(error: unknown): Failure {
        // The native parser wraps command failures, retaining their original cause.
        for (let depth = 0; depth < 8 && error instanceof Error && !(error instanceof ApiError) && error.cause instanceof Error; depth++) error = error.cause;
        const api = error instanceof ApiError ? error : undefined;
        const details = api?.details && typeof api.details === 'object' ? api.details as Record<string, unknown> : undefined;
        const requiresReview = details?.requiresReview === true;
        const message = error instanceof Error ? redactProviderText(error.message) : 'Native Slash execution or its browser callback failed. No automatic replay was performed.';
        return { code: api?.code === 'storage' ? 'unknown' : api?.code ?? 'execution', message: message.slice(0, 4096), retryable: false, ...(requiresReview ? { requiresReview: true } : {}) };
    }
    function rememberReview(entry: Invocation, error: unknown): void {
        const value = failure(error);
        if (value.requiresReview) entry.reviewFailure = value;
    }
    function reserve(bytes: number): void {
        if (retainedBytes + bytes > MAX_BROWSER_SLASH_RETAINED_BYTES) throw invalid('This browser owner reached its retained Slash byte budget.');
        retainedBytes += bytes;
    }
    function transport(value: unknown, root = false): Transport {
        // Root observations append only a fixed-size snapshot, without exceeding the reply limit.
        const encoded = json(value, MAX_BROWSER_SLASH_RESPONSE_BYTES - (root ? PROGRESS_HEADROOM : 0)), bytes = Buffer.byteLength(encoded);
        reserve(bytes);
        return { json: encoded, bytes };
    }
    function read(value: Transport): unknown { return JSON.parse(value.json); }
    function finish(task: Task, value: unknown): void {
        if (task.terminal) retainedBytes -= task.terminal.bytes;
        task.terminal = undefined;
        task.terminal = transport(value, !task.id);
        task.settled = true;
    }
    function durable(task: Task): void {
        finishBrowserExecutionOperation(session, identity, { requestId: task.requestId, result: read(task.terminal!) });
    }
    function restored(task: Task, receipt: BrowserExecutionOperationReceipt, requiresReview = false): void {
        const saved = receipt.status === 'done' ? receipt.result : undefined;
        finish(task, saved ?? { state: 'error', ...(requiresReview ? { requiresReview: true } : {}), error: { code: 'unknown', message: 'This Slash operation was already admitted and its completion is unknown. It will not be executed again.', retryable: false, ...(requiresReview ? { requiresReview: true } : {}), ...(receipt.intent ? { nativeIntent: receipt.intent } : {}) } });
    }
    function find(id: unknown): Invocation {
        const entry = invocations.get(identifier(id, 'invocationId'));
        if (!entry) throw new ApiError(404, 'not_found', 'Unknown browser Slash invocation. Do not start a new invocation to recover an uncertain result.');
        return entry;
    }
    function context(): { entry: Invocation; task: Task } {
        const current = execution.getStore();
        if (!current) throw conflict('Native Slash operation has no owner-bound task.');
        assertEntry(current.entry);
        return current;
    }
    function scopeId(entry: Invocation, scope: SlashCommandScope): string {
        let id = entry.scopeIds.get(scope);
        if (!id) {
            if (entry.scopes.size + entry.closures.size + entry.breakControllers.size >= MAX_OBJECTS) throw invalid('Slash graph handle budget exceeded.');
            id = crypto.randomUUID(); entry.scopeIds.set(scope, id); entry.scopes.set(id, scope);
        }
        return id;
    }
    function closureId(entry: Invocation, closure: SlashCommandClosure): string {
        let id = entry.closureIds.get(closure);
        if (!id) {
            if (entry.scopes.size + entry.closures.size + entry.breakControllers.size >= MAX_OBJECTS) throw invalid('Slash graph handle budget exceeded.');
            id = crypto.randomUUID(); entry.closureIds.set(closure, id); entry.closures.set(id, closure);
        }
        return id;
    }
    function breakControllerId(entry: Invocation, controller: SlashCommandBreakController): string {
        let id = entry.breakControllerIds.get(controller);
        if (!id) {
            if (entry.scopes.size + entry.closures.size + entry.breakControllers.size >= MAX_OBJECTS) throw invalid('Slash graph handle budget exceeded.');
            id = crypto.randomUUID(); entry.breakControllerIds.set(controller, id); entry.breakControllers.set(id, controller);
        }
        return id;
    }
    function encode(entry: Invocation, value: unknown, ancestors = new Set<object>(), depth = 0): Value {
        if (depth > 64) throw invalid('Slash codec nesting limit exceeded.');
        if (value === undefined) return { [MARKER]: 'undefined' };
        if (typeof value === 'number' && !Number.isFinite(value)) return { [MARKER]: 'number', value: String(value) };
        if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
        if (value instanceof SlashCommandScope) return { [MARKER]: 'scope', id: scopeId(entry, value) };
        if (value instanceof SlashCommandClosure) return { [MARKER]: 'closure', id: closureId(entry, value) };
        if (value instanceof SlashCommandBreakController) return { [MARKER]: 'breakController', id: breakControllerId(entry, value) };
        if (value === entry.debugController && value !== undefined) return { [MARKER]: 'debugController' };
        if (typeof value === 'object' && value !== null) {
            const capability = entry.presetTokens.get(value);
            if (capability) return { [MARKER]: 'function', method: 'preset.save', ...capability };
        }
        if (!value || typeof value !== 'object') throw invalid('A native Slash value has no safe browser representation.');
        if (ancestors.has(value)) throw invalid('Ordinary Slash objects cannot contain cycles; use native scope/closure references.');
        ancestors.add(value);
        try {
            if (Array.isArray(value)) return Array.from(value, item => encode(entry, item, ancestors, depth + 1));
            const entries = Object.entries(value).map(([key, item]) => [key, encode(entry, item, ancestors, depth + 1)] as [string, Value]);
            if (Object.hasOwn(value, MARKER)) return { [MARKER]: 'object', entries };
            return Object.fromEntries(entries);
        } finally { ancestors.delete(value); }
    }
    function commandCount(closure: SlashCommandClosure): number {
        let count = closureCommandCounts.get(closure);
        if (count === undefined) { count = closure.commandCount; closureCommandCounts.set(closure, count); }
        return count;
    }
    function graph(entry: Invocation, retain = true): Graph {
        const scopes: BrowserSlashScopeSnapshot[] = [], closures: BrowserSlashClosureSnapshot[] = [];
        const seenScopes = new Set<string>(), seenClosures = new Set<string>();
        // Encoding can discover references. Each handle is visited once, including captured parent scopes.
        while (seenScopes.size < entry.scopes.size || seenClosures.size < entry.closures.size) {
            for (const [id, scope] of entry.scopes) if (!seenScopes.has(id)) {
                seenScopes.add(id);
                scopes.push({ id, parent: scope.parent ? scopeId(entry, scope.parent) : null, variables: encode(entry, scope.variables) as Record<string, Value>, variableNames: [...scope.variableNames], macros: encode(entry, scope.macros) as Record<string, Value>, pipe: encode(entry, scope.ownPipe) });
            }
            for (const [id, closure] of entry.closures) if (!seenClosures.has(id)) {
                seenClosures.add(id);
                closures.push({ id, scope: scopeId(entry, closure.scope), executeNow: closure.executeNow, argumentList: encode(entry, closure.argumentList), providedArgumentList: encode(entry, closure.providedArgumentList), rawText: closure.rawText, fullText: closure.fullText, commandCount: commandCount(closure), source: encode(entry, closure.source), breakController: closure.breakController ? breakControllerId(entry, closure.breakController) : null });
            }
        }
        const breakControllers = Array.from(entry.breakControllers, ([id, controller]) => ({ id, isBreak: controller.isBreak }));
        const value = { revision: entry.revision, scopes, closures, breakControllers };
        const bytes = Buffer.byteLength(json(value, MAX_BROWSER_SLASH_RESPONSE_BYTES));
        if (retain) { reserve(bytes - entry.graphBytes); entry.graphBytes = bytes; }
        return value;
    }
    function decode(entry: Invocation, value: unknown, depth = 0): unknown {
        if (depth > 64) throw invalid('Slash codec nesting limit exceeded.');
        if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return value;
        if (Array.isArray(value)) return value.map(item => decode(entry, item, depth + 1));
        const object = requireObject(value, 'Slash codec value');
        if (!Object.hasOwn(object, MARKER)) return Object.fromEntries(Object.entries(object).map(([key, item]) => [key, decode(entry, item, depth + 1)]));
        if (object[MARKER] === 'undefined') { keys(object, [MARKER]); return undefined; }
        if (object[MARKER] === 'debugController') {
            keys(object, [MARKER]);
            if (!entry.debugController) throw invalid('No debugger belongs to this Slash invocation.');
            return entry.debugController;
        }
        if (object[MARKER] === 'number') {
            keys(object, [MARKER, 'value']);
            if (!['NaN', 'Infinity', '-Infinity'].includes(String(object.value))) throw invalid('Invalid nonfinite Slash number.');
            return Number(object.value);
        }
        if (object[MARKER] === 'scope' || object[MARKER] === 'closure' || object[MARKER] === 'breakController') {
            keys(object, [MARKER, 'id']);
            const id = identifier(object.id, 'handle id');
            const result = object[MARKER] === 'scope' ? entry.scopes.get(id) : object[MARKER] === 'closure' ? entry.closures.get(id) : entry.breakControllers.get(id);
            if (!result) throw invalid('Slash handle does not belong to this invocation.');
            return result;
        }
        if (object[MARKER] === 'function' && object.method === 'preset.save') {
            keys(object, [MARKER, 'method', 'id', 'context']);
            const capability = entry.presetSaves.get(identifier(object.id, 'preset save capability'));
            if (!capability || capability.context !== object.context) throw conflict('The preset save capability is unknown or closed.');
            return capability.token;
        }
        if (object[MARKER] === 'object') {
            keys(object, [MARKER, 'entries']);
            if (!Array.isArray(object.entries) || object.entries.some(item => !Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string')) throw invalid('Invalid escaped Slash object.');
            return Object.fromEntries(object.entries.map(item => [item[0], decode(entry, item[1], depth + 1)]));
        }
        throw invalid('Only native scoped values can cross the Slash codec.');
    }
    function mergeGraph(entry: Invocation, raw: Record<string, unknown>, retain = true): void {
        if (!Number.isSafeInteger(raw.revision) || raw.revision !== entry.revision) throw conflict('Slash scope graph changed. A stale graph cannot overwrite a newer native scope.');
        if (!Array.isArray(raw.scopes) || !Array.isArray(raw.closures) || raw.breakControllers !== undefined && !Array.isArray(raw.breakControllers)) throw invalid('Invalid Slash graph arrays.');
        const controllers = (raw.breakControllers as unknown[] | undefined ?? []).map(item => requireObject(item, 'Slash break controller'));
        if (raw.scopes.length + raw.closures.length + controllers.length > MAX_OBJECTS) throw invalid('Slash graph exceeded its handle budget.');
        const scopes = raw.scopes.map(item => requireObject(item, 'Slash scope'));
        const closures = raw.closures.map(item => requireObject(item, 'Slash closure'));
        const ids = new Set<string>();
        for (const controller of controllers) {
            keys(controller, ['id', 'isBreak']);
            const id = identifier(controller.id, 'break controller id');
            if (typeof controller.isBreak !== 'boolean') throw invalid('Slash break controller state must be a boolean.');
            if (ids.has(id) || entry.scopes.has(id) || entry.closures.has(id)) throw invalid('Duplicate Slash graph handle.');
            ids.add(id);
            if (!entry.breakControllers.has(id)) {
                if (!id.startsWith('browser:')) throw invalid('Unknown native break controller handle or handle from another invocation.');
                if (entry.scopes.size + entry.closures.size + entry.breakControllers.size >= MAX_OBJECTS) throw invalid('Slash handle budget exceeded.');
                const created = new SlashCommandBreakController(); entry.breakControllers.set(id, created); entry.breakControllerIds.set(created, id);
            }
        }
        for (const scope of scopes) {
            keys(scope, ['id', 'parent', 'variables', 'variableNames', 'macros', 'pipe']);
            const id = identifier(scope.id, 'scope id');
            if (ids.has(id) || entry.closures.has(id) || entry.breakControllers.has(id)) throw invalid('Duplicate Slash graph handle.'); ids.add(id);
            if (!entry.scopes.has(id)) {
                if (!id.startsWith('browser:')) throw invalid('Unknown native scope handle or handle from another invocation.');
                if (entry.scopes.size + entry.closures.size + entry.breakControllers.size >= MAX_OBJECTS) throw invalid('Slash handle budget exceeded.');
                const created = new SlashCommandScope(); entry.scopes.set(id, created); entry.scopeIds.set(created, id);
            }
        }
        for (const item of closures) {
            const id = identifier(item.id, 'closure id');
            if (ids.has(id) || entry.scopes.has(id) || entry.breakControllers.has(id)) throw invalid('Duplicate Slash graph handle.');
            ids.add(id);
        }
        // Resolve browser-created copies/parse descriptors before decoding values that refer to them.
        const remaining = [...closures];
        while (remaining.length) {
            let changed = false;
            for (let index = remaining.length - 1; index >= 0; index--) {
                const item = remaining[index];
                keys(item, ['id', 'scope', 'executeNow', 'argumentList', 'providedArgumentList', 'rawText', 'fullText', 'commandCount', 'source', 'copyOf', 'sourceText', 'context', 'breakController']);
                const id = identifier(item.id, 'closure id');
                if (entry.scopes.has(id)) throw invalid('A scope cannot be used as a closure.');
                if (!entry.closures.has(id)) {
                    if (!id.startsWith('browser:')) throw invalid('Unknown native closure handle or handle from another invocation.');
                    let closure: SlashCommandClosure;
                    if (item.copyOf !== undefined) {
                        const original = entry.closures.get(identifier(item.copyOf, 'copyOf'));
                        if (!original) continue;
                        closure = original.getCopy();
                    } else {
                        const source = text(item.sourceText, 'closure source');
                        const args = entry.contexts.get(identifier(item.context, 'closure context'));
                        if (!args) throw invalid('Closure parse context does not belong to this invocation.');
                        closure = args._parseClosure(source);
                    }
                    if (entry.scopes.size + entry.closures.size + entry.breakControllers.size >= MAX_OBJECTS) throw invalid('Slash handle budget exceeded.');
                    entry.closures.set(id, closure); entry.closureIds.set(closure, id);
                }
                remaining.splice(index, 1); changed = true;
            }
            if (!changed) throw invalid('Unresolved or cyclic closure copy descriptors.');
        }
        for (const controller of controllers) entry.breakControllers.get(controller.id as string)!.isBreak = controller.isBreak as boolean;
        for (const item of scopes) {
            const scope = entry.scopes.get(item.id as string)!;
            scope.parent = item.parent === null ? undefined : entry.scopes.get(identifier(item.parent, 'scope parent'));
            if (item.parent !== null && !scope.parent) throw invalid('Unknown Slash parent scope.');
        }
        for (const scope of entry.scopes.values()) {
            const parents = new Set<SlashCommandScope>();
            for (let current: SlashCommandScope | undefined = scope; current; current = current.parent) {
                if (parents.has(current) || parents.size >= 64) throw invalid('Slash scope parent cycle or depth limit exceeded.');
                parents.add(current);
            }
        }
        for (const item of scopes) {
            const scope = entry.scopes.get(item.id as string)!;
            if (!Array.isArray(item.variableNames) || item.variableNames.some(value => typeof value !== 'string')) throw invalid('Invalid Slash variableNames.');
            scope.variableNames = item.variableNames as string[];
            scope.variables = Object.assign(Object.create(null), requireObject(decode(entry, item.variables), 'scope variables'));
            scope.macros = Object.assign(Object.create(null), requireObject(decode(entry, item.macros), 'scope macros'));
            scope.pipe = decode(entry, item.pipe);
        }
        for (const item of closures) {
            const closure = entry.closures.get(item.id as string)!;
            const scope = entry.scopes.get(identifier(item.scope, 'closure scope'));
            if (!scope || typeof item.executeNow !== 'boolean') throw invalid('Invalid closure scope or execution flag.');
            if (Object.hasOwn(item, 'commandCount') && item.commandCount !== commandCount(closure)) throw invalid('Closure commandCount cannot replace the native parsed body count.');
            const argumentsValue = decode(entry, item.argumentList), provided = decode(entry, item.providedArgumentList);
            const assignments = (value: unknown): value is NamedAssignment[] => Array.isArray(value) && value.every(item => item && typeof item === 'object' && typeof item.name === 'string' && (typeof item.value === 'string' || item.value instanceof SlashCommandClosure));
            if (!assignments(argumentsValue) || !assignments(provided)) throw invalid('Invalid closure argument assignments.');
            closure.scope = scope; closure.executeNow = item.executeNow;
            if (Object.hasOwn(item, 'breakController')) {
                const controller = item.breakController === null ? undefined : entry.breakControllers.get(identifier(item.breakController, 'closure break controller'));
                if (item.breakController !== null && !controller) throw invalid('Unknown Slash closure break controller.');
                closure.breakController = controller;
            }
            closure.argumentList = argumentsValue; closure.providedArgumentList = provided;
            // rawText/fullText are descriptive only; never use them to replace an already parsed native body.
            text(item.rawText, 'closure rawText'); text(item.fullText, 'closure fullText');
            if (Object.hasOwn(item, 'source')) {
                const source = sourceLabel(item.source);
                // Avoid replaying setters for unchanged handles: a source setter also retags shared literal bodies.
                if (closure.source !== source) closure.source = source;
            }
        }
        graph(entry, retain);
        entry.revision++;
    }
    function stageVariables(task: Task, global: boolean, value: unknown): void {
        const variables = requireObject(value, 'Slash variables');
        const encoded = json(variables, MAX_BROWSER_SLASH_ARGUMENT_BYTES), bytes = Buffer.byteLength(encoded);
        let stage = global ? task.global : task.local;
        if (!stage) {
            if (!global && !temporary && (!(selection.characterId || selection.groupId) || !selection.chatId)) throw conflict('Chat variables require the approved conversation.');
            const original = global ? readGlobalMacros(session) : temporary ?? readLocalMacros(session, selection.groupId ?? selection.characterId!, selection.chatId!, selection.groupId ? 'group' : 'character');
            reserve(bytes);
            stage = { original: { revision: original.revision, ...('experimental' in original ? { experimental: original.experimental } : {}) }, variables: JSON.parse(encoded), bytes };
            if (global) task.global = stage; else task.local = stage;
        } else {
            reserve(bytes - stage.bytes);
            stage.variables = JSON.parse(encoded); stage.bytes = bytes;
        }
    }
    async function flush(entry: Invocation, task: Task): Promise<void> {
        const global = task.global, local = task.local;
        if (!global && !local) return;
        assertEntry(entry);
        const publish = () => {
            assertEntry(entry);
            if (global) saveGlobalMacros(session, { expectedRevision: global.original.revision, experimental: global.original.experimental, variables: global.variables });
            assertEntry(entry);
            if (local && temporary) temporary.saveVariables(local.original.revision, local.variables);
            else if (local) saveLocalMacros(session, selection.groupId ?? selection.characterId!, selection.chatId!, { expectedRevision: local.original.revision, variables: local.variables }, undefined, selection.groupId ? 'group' : 'character');
            assertEntry(entry);
        };
        try {
            if (options.withVariableEffects) await options.withVariableEffects(publish, local?.variables, global?.variables);
            else publish();
        } catch (error) { rememberReview(entry, error); throw error; }
        retainedBytes -= (task.global?.bytes ?? 0) + (task.local?.bytes ?? 0);
        task.global = undefined; task.local = undefined;
        assertEntry(entry);
    }
    function substitute(input: string): string {
        const { entry, task } = context();
        // Argument expansion can persist variable effects before the command callback.
        if (entry.savedCommand || entry.mutation?.retired) throw conflict('Saved changes require fresh review before expanding another command.');
        const current = createSession(request);
        const conversation = captureHelperMacroConversation(current, selection, () => temporary);
        const macros = createMacroContext(current, conversation.character, conversation.chat, conversation.options);
        if (task.local) macros.frame.metadata.variables = JSON.parse(JSON.stringify(task.local.variables));
        if (task.global) macros.frame.extensionSettings.variables.global = JSON.parse(JSON.stringify(task.global.variables));
        const result = macros.expand(input);
        const effects = macros.effects();
        if (effects.globalDirty) stageVariables(task, true, effects.globals);
        if (effects.localDirty) stageVariables(task, false, effects.metadata.variables);
        assertEntry(entry);
        return result;
    }
    function publicArguments(entry: Invocation, args: NativeSlashArguments, contextId?: string): Record<string, Value> {
        const result: Record<string, Value> = {};
        for (const [key, item] of Object.entries(args)) if (!['_parseClosure', '_executeSubcommand', '_defer', '_abortController'].includes(key)) result[key] = encode(entry, item);
        result._abortController = { [MARKER]: 'abortController', ...args._abortController.signal };
        if (contextId) {
            entry.contexts.set(contextId, { _parseClosure: args._parseClosure, _executeSubcommand: args._executeSubcommand });
            result._parseClosure = { [MARKER]: 'function', method: 'parseClosure', context: contextId };
            result._executeSubcommand = { [MARKER]: 'function', method: 'executeSubcommand', context: contextId };
        }
        return result;
    }
    function debuggerSnapshot(entry: Invocation, contextId?: string): Record<string, unknown> | undefined {
        const debug = entry.debugController;
        if (!debug) return undefined;
        const command = (executor: Executor): Value => {
            let id = entry.executorIds!.get(executor);
            if (!id) { id = crypto.randomUUID(); entry.executorIds!.set(executor, id); }
            return { id, name: executor.name, source: encode(entry, executor.source), start: executor.start, end: executor.end,
                parserFlags: encode(entry, executor.parserFlags), namedArgumentList: encode(entry, executor.namedArgumentList),
                unnamedArgumentList: encode(entry, executor.unnamedArgumentList), injectPipe: executor.injectPipe,
                isBreak: executor.isBreak ?? false, isBreakPoint: executor.isBreakPoint ?? false };
        };
        return { debug: {
            stack: debug.stack.map(closure => encode(entry, closure)),
            cmdStack: Array.from(debug.cmdStack, executor => executor ? command(executor) : encode(entry, undefined)),
            stepStack: [...debug.stepStack], isStepping: debug.isStepping, isSteppingInto: debug.isSteppingInto, isSteppingOut: debug.isSteppingOut,
            namedArguments: debug.namedArguments ? publicArguments(entry, debug.namedArguments, contextId) : encode(entry, undefined),
            unnamedArguments: encode(entry, debug.unnamedArguments),
        } };
    }
    function debuggerReceipt(entry: Invocation, value: unknown): { isStepping: boolean; isSteppingInto: boolean; isSteppingOut: boolean; stepStack: boolean[] } {
        const result = requireObject(value, 'Debugger receipt');
        keys(result, ['isStepping', 'isSteppingInto', 'isSteppingOut', 'stepStack']);
        for (const key of ['isStepping', 'isSteppingInto', 'isSteppingOut']) if (typeof result[key] !== 'boolean') throw invalid('Debugger receipt flags must be booleans.');
        if (!entry.debugController || !Array.isArray(result.stepStack) || result.stepStack.length !== entry.debugController.stack.length || result.stepStack.some(value => typeof value !== 'boolean')) throw invalid('Debugger receipt must retain the current boolean step stack.');
        return result as { isStepping: boolean; isSteppingInto: boolean; isSteppingOut: boolean; stepStack: boolean[] };
    }
    function applyDebuggerReceipt(entry: Invocation, value: unknown): void {
        const state = debuggerReceipt(entry, value), debug = entry.debugController!;
        debug.stepStack.splice(0, debug.stepStack.length, ...state.stepStack);
        debug.isStepping = state.isStepping; debug.isSteppingInto = state.isSteppingInto; debug.isSteppingOut = state.isSteppingOut;
    }
    async function enqueue(entry: Invocation, task: Task, makeValue: (id: string) => Record<string, unknown>, afterPublication = false): Promise<unknown> {
        await flush(entry, task);
        // Saved events belong to the retiring owner, not its stale source plan.
        if (afterPublication) assertEntry(entry);
        else await checkpoint(entry);
        if (task.settled || task.callbacks.length >= MAX_PENDING || entry.callbackCount >= MAX_BROWSER_SLASH_CALLBACKS) throw invalid('Slash pending callback budget exceeded.');
        const id = crypto.randomUUID();
        let encoded: Transport;
        try {
            const value = makeValue(id);
            encoded = transport({ state: 'callback', callbackId: id, ...(task.id ? { taskId: task.id } : {}), ...value, ...debuggerSnapshot(entry, value.kind === 'debugger' ? id : undefined), ...graph(entry) }, !task.id);
        } catch (error) { closePresetSaves(entry, id); throw error; }
        entry.callbackCount++;
        // Node 20 / ES2023 does not provide Promise.withResolvers.
        return new Promise((resolve, reject) => task.callbacks.push({ id, transport: encoded, resolve, reject }));
    }
    function diagnosticText(message: string, metadata?: BrowserSlashDiagnostic): { message: string; diagnostic?: BrowserSlashDiagnostic; bytes: number } {
        if (message.includes('\0') || metadata?.hint?.includes('\0')) throw invalid('Native Slash diagnostics cannot contain NUL.');
        const redacted = redactProviderText(message);
        const value = metadata && { ...metadata, ...(metadata.hint === undefined ? {} : { hint: redactProviderText(metadata.hint) }) };
        const bytes = Buffer.byteLength(redacted) + Buffer.byteLength(value?.hint ?? '');
        if (bytes > 65536) throw invalid('Native Slash diagnostic budget exceeded. No output was truncated.');
        return { message: redacted, ...(value ? { diagnostic: value } : {}), bytes };
    }
    function diagnostic(task: Task, message: string, metadata?: BrowserSlashDiagnostic): void {
        const value = diagnosticText(message, metadata);
        if ((task.diagnostics?.length ?? 0) >= 16) throw invalid('Native Slash diagnostic budget exceeded. No output was truncated.');
        reserve(value.bytes);
        (task.diagnostics ??= []).push(value);
    }
    async function flushDiagnostics(entry: Invocation, task: Task, flushVariables = false): Promise<void> {
        const diagnostics = task.diagnostics;
        delete task.diagnostics;
        try {
            if (flushVariables) await flush(entry, task);
            for (const { message, diagnostic } of diagnostics ?? []) await enqueue(entry, task, () => ({ kind: 'diagnostic', message, ...(diagnostic ? { diagnostic } : {}) }));
        } finally {
            for (const { bytes } of diagnostics ?? []) retainedBytes -= bytes;
        }
    }
    function errorDiagnostic(type: 'parser' | 'execution', error: unknown): BrowserSlashDiagnostic {
        let frame: SlashCommandParserError | SlashCommandExecutionError | undefined;
        // Nested native executions retain their own source, not the outer invocation's text.
        for (let depth = 0; depth < 8 && error instanceof Error; depth++, error = error.cause) {
            if ((error instanceof SlashCommandParserError || error instanceof SlashCommandExecutionError) && error.text !== undefined) frame = error;
        }
        if (!frame || frame.text === undefined) return { type };
        if (!Number.isSafeInteger(frame.index) || frame.index < 0 || frame.index > frame.text.length) return { type };
        return { type, line: frame.line, column: frame.column, hint: frame.hint };
    }
    const presetFields = Object.entries(PRESET_SETTING_KEYS).filter(([key]) => !PRESET_CONNECTION_FIELDS.has(key));
    const privatePresetField = (key: string): boolean => PRESET_CONNECTION_FIELDS.has(key)
        || /url|uri|header|endpoint|provider|connection|proxy|password|authorization|secret|(?:^|[_-])(?:key|api[_-]?key|access[_-]?token|refresh[_-]?token|token)(?:$|[_-])/i.test(key);
    function publicPresetValue(value: unknown, depth = 0): unknown {
        if (depth > 64) throw invalid('Preset callback value nesting limit exceeded.');
        if (Array.isArray(value)) return value.map(item => publicPresetValue(item, depth + 1));
        if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
            .filter(([key]) => !privatePresetField(key)).map(([key, item]) => [key, publicPresetValue(item, depth + 1)]));
        return value;
    }
    function publicPresetEdit(original: unknown, proposed: unknown): unknown {
        const visible = publicPresetValue(original);
        if (JSON.stringify(publicPresetValue(proposed)) !== JSON.stringify(proposed)) throw invalid('Preset callback arguments cannot contain provider, URL, header, credential, or connection fields.');
        if (JSON.stringify(visible) !== JSON.stringify(original)) {
            if (JSON.stringify(visible) !== JSON.stringify(proposed)) throw invalid('A preset field containing protected nested settings cannot be edited through a browser callback.');
            return structuredClone(original);
        }
        return structuredClone(proposed);
    }
    function closePresetSaves(entry: Invocation, callbackId?: string): void {
        for (const [id, capability] of entry.presetSaves) if (callbackId === undefined || capability.context === callbackId) {
            retainedBytes -= capability.bytes;
            entry.presetSaves.delete(id);
        }
    }
    async function presetBefore(entry: Invocation, task: Task, args: unknown[]): Promise<void> {
        if (args.length !== 1) throw invalid('Unexpected native preset-before event arguments.');
        const event = requireObject(args[0], 'preset-before event');
        const preset = requireObject(event.preset, 'native preset'), settings = requireObject(event.settings, 'native preset settings');
        const save = event.savePreset;
        if (typeof save !== 'function') throw invalid('Native preset-before save capability is unavailable.');
        const visiblePreset = Object.fromEntries(presetFields.filter(([key]) => Object.hasOwn(preset, key)).map(([key]) => [key, publicPresetValue(preset[key])]));
        const visibleSettings = Object.fromEntries(presetFields.filter(([, alias]) => Object.hasOwn(settings, alias)).map(([, alias]) => [alias, publicPresetValue(settings[alias])]));
        visibleSettings.preset_settings_openai = settings.preset_settings_openai;
        const visibleControls = presetControls.publicSnapshot();
        let listenerError: NativeHelperPresetListenerError | undefined;
        const result = await enqueue(entry, task, callbackId => {
            // Only this reviewed function is registered. The receiver never chooses an object path or function name.
            const id = crypto.randomUUID(), token = Object.freeze({});
            const bytes = Buffer.byteLength(json(encode(entry, { preset, settings }), MAX_BROWSER_SLASH_ARGUMENT_BYTES));
            reserve(bytes);
            entry.presetTokens.set(token, { id, context: callbackId });
            entry.presetSaves.set(id, { context: callbackId, token, bytes, async invoke(values, controls) {
                assertEntry(entry);
                if (!entry.presetSaves.has(id) || !task.callbacks.some(callback => callback.id === callbackId)) throw conflict('The preset save callback has closed.');
                if (values.length < 1 || values.length > 3 || typeof values[0] !== 'string' || values[2] !== undefined && typeof values[2] !== 'boolean') throw invalid('preset.save requires a preset name, optional public settings, and an optional boolean triggerUi.');
                const supplied = values[1] === undefined ? visibleSettings : requireObject(values[1], 'public preset settings');
                const allowed = new Set([...presetFields.map(([, alias]) => alias), 'preset_settings_openai']);
                if (Object.keys(supplied).some(key => !allowed.has(key))) throw invalid('preset.save accepts only public non-connection preset settings.');
                if (controls !== undefined) presetControls.reconcilePublic(controls);
                let existing: Record<string, unknown> = {};
                try { existing = getPreset(session, 'chat-completion', values[0]).preset; }
                catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; }
                // Existing connection/private leaves remain entirely in the trusted parent and retain native CAS validation.
                const nativeSettings = Object.fromEntries(Object.entries(PRESET_SETTING_KEYS).filter(([key]) => Object.hasOwn(existing, key)).map(([key, alias]) => [alias, existing[key]]));
                for (const [alias, value] of Object.entries(supplied)) nativeSettings[alias] = publicPresetEdit(nativeSettings[alias], value);
                try {
                    await save(values[0], nativeSettings, values[2] ?? true, () => {
                        assertEntry(entry);
                        if (!entry.presetSaves.has(id)) throw conflict('The preset save callback has closed.');
                        if (entry.mutation) { entry.mutation.effects = true; entry.mutation.uncertain = true; }
                    });
                    if (entry.mutation) entry.mutation.uncertain = false;
                } catch (error) {
                    if (entry.mutation?.effects) entry.mutation.uncertain = true;
                    throw error;
                }
                assertEntry(entry);
                return { name: values[0], preset: publicPresetValue(getPreset(session, 'chat-completion', values[0]).preset) };
            } });
            return { kind: 'event', event: event_types.OAI_PRESET_CHANGED_BEFORE, args: encode(entry, [{ preset: visiblePreset, presetName: event.presetName, presetNameBefore: event.presetNameBefore, settings: visibleSettings, settingsToUpdate: visibleControls, savePreset: token }]) };
        }).catch(error => {
            assertEntry(entry);
            if (!(error instanceof NativeHelperPresetListenerError)) throw error;
            listenerError = error;
            return error.callbackResult;
        });
        assertEntry(entry);
        if (result === undefined && !listenerError) return;
        if (!Array.isArray(result) || result.length !== 1) throw invalid('Preset-before acknowledgement must contain its argument array.');
        const acknowledgement = requireObject(result[0], 'preset-before acknowledgement');
        const updated = requireObject(acknowledgement.preset, 'acknowledged preset');
        presetControls.reconcilePublic(acknowledgement.settingsToUpdate);
        const fields = new Set(presetFields.map(([key]) => key));
        if (Object.keys(updated).some(key => !fields.has(key))) throw invalid('Preset-before acknowledgement may edit only public non-connection preset fields.');
        for (const key of new Set([...Object.keys(visiblePreset), ...Object.keys(updated)])) {
            if (Object.hasOwn(updated, key)) Object.defineProperty(preset, key, { value: publicPresetEdit(preset[key], updated[key]), writable: true, enumerable: true, configurable: true });
            else if (JSON.stringify(publicPresetValue(preset[key])) !== JSON.stringify(preset[key])) throw invalid('Protected nested preset settings cannot be removed.');
            else delete preset[key];
        }
        const updatedSettings = requireObject(acknowledgement.settings, 'acknowledged preset settings');
        const aliases = new Set([...presetFields.map(([, alias]) => alias), 'preset_settings_openai']);
        if (Object.keys(updatedSettings).some(alias => !aliases.has(alias))) throw invalid('Preset-before settings may edit only public non-connection preset fields.');
        if (updatedSettings.preset_settings_openai !== settings.preset_settings_openai) throw invalid('Preset-before settings cannot change the staged preset identity.');
        for (const alias of aliases) {
            if (Object.hasOwn(updatedSettings, alias)) Object.defineProperty(settings, alias, { value: publicPresetEdit(settings[alias], updatedSettings[alias]), writable: true, enumerable: true, configurable: true });
            else if (Object.hasOwn(visibleSettings, alias)) {
                if (JSON.stringify(publicPresetValue(settings[alias])) !== JSON.stringify(settings[alias])) throw invalid('Protected nested preset settings cannot be removed.');
                delete settings[alias];
            }
        }
        if (listenerError) throw listenerError;
    }
    function host(entry: Invocation, nativeMutation = false, deferNativeRetirement = false): NativeHelperHost {
        const nativeHost: NativeHelperHost = {
            session: () => session, request, selection: () => ({ ...selection }), presetControls,
            presetControlsApplied(preset, controls) {
                const bound = readSettings(session.directories).oai_settings?.bind_preset_to_connection;
                entry.appliedPresetControls = Object.entries(controls)
                    .filter(([key, [selector, , , connection]]) => key !== 'extensions' && selector && !PRESET_CONNECTION_FIELDS.has(key) && (!connection || bound) && preset[key] !== undefined)
                    .map(([key]) => ({ key, value: publicPresetValue(preset[key]) }));
            },
            temporaryChat: () => temporary,
            assertActive: () => assertEntry(entry),
            diagnostic(message) {
                const { task } = context();
                diagnostic(task, message);
            },
            applyMacroLike: text => substitute(text),
            async emit(event, args) {
                const { task } = context();
                if (event === event_types.OAI_PRESET_CHANGED_BEFORE) await presetBefore(entry, task, args);
                else {
                    const publishedEvent = (entry.savedCommand === 'world' && event === event_types.WORLDINFO_SETTINGS_UPDATED)
                        || ((entry.savedCommand === 'resetpanels' || entry.savedCommand === 'movingui') && event === event_types.MOVABLE_PANELS_RESET);
                    await enqueue(entry, task, () => ({ kind: 'event', event, args: encode(entry, args) }), publishedEvent);
                }
                assertEntry(entry);
            },
            ...(nativeMutation ? {
                flushSettings: () => checkpoint(entry),
                publishNativeEffect(publish: () => void) {
                    assertEntry(entry);
                    const mutation = entry.mutation!, effectsBefore = mutation.effects, uncertainBefore = mutation.uncertain;
                    mutation.effects = true; mutation.uncertain = true;
                    try { publish(); }
                    catch (error) {
                        // Native template validation/conflict checks precede its first write.
                        // Storage, raw, and unknown failures may already have published effects.
                        if (error instanceof ApiError && ['validation', 'not_found', 'unsupported', 'conflict', 'disabled', 'confirmation_required'].includes(error.code)) {
                            mutation.effects = effectsBefore; mutation.uncertain = uncertainBefore;
                        } else retireMutation(entry);
                        throw error;
                    }
                    if (!deferNativeRetirement) {
                        mutation.uncertain = false; mutation.retired = true;
                        retireMutation(entry);
                    }
                },
            } : {}),
                async selectPreset(name: string, activate: () => void) {
                    await checkpoint(entry);
                    const serialize = !entry.mutation;
                    const publish = () => {
                        const mutation = entry.mutation ??= { effects: false, uncertain: false, retired: false };
                        const effectsBefore = mutation.effects, uncertainBefore = mutation.uncertain;
                        mutation.effects = true; mutation.uncertain = true;
                        try { activate(); }
                        catch (error) {
                            // Connection consent fails before native activation writes anything.
                            // Preserve any effects already published by a nested BEFORE save.
                            if (error instanceof ApiError && error.code === 'confirmation_required') {
                                mutation.effects = effectsBefore; mutation.uncertain = uncertainBefore;
                            }
                            throw error;
                        }
                        mutation.uncertain = false; mutation.retired = true;
                        assertEntry(entry);
                        retireMutation(entry);
                    };
                    if (serialize) {
                        if (!options.withRetiringWrite) throw invalid('Preset selection requires a reviewed publication.');
                        await options.withRetiringWrite(publish);
                    } else publish();
                    const { task } = context();
                    const presetState = await options.readSavedPresetState?.();
                    assertEntry(entry);
                    await enqueue(entry, task, () => ({ kind: 'event', event: event_types.OAI_PRESET_CHANGED_AFTER, args: [], afterPublication: true, ...(presetState ? { presetState: { ...presetState, controls: entry.appliedPresetControls ?? [] } } : {}) }), true);
                    await enqueue(entry, task, () => ({ kind: 'event', event: event_types.PRESET_CHANGED, args: [{ apiId: 'openai', name }], afterPublication: true }), true);
                },
            ...(entry.mutation ? {
                async mutatePreset(operation: (select: NonNullable<NativeHelperHost['selectPreset']>) => Promise<boolean>) {
                    await checkpoint(entry);
                    const mutation = entry.mutation!, effectsBefore = mutation.effects, uncertainBefore = mutation.uncertain;
                    mutation.effects = true; mutation.uncertain = true;
                    try {
                        const result = await operation(nativeHost.selectPreset!);
                        mutation.effects = result || effectsBefore;
                        mutation.uncertain = result ? false : uncertainBefore;
                        if (result) {
                            mutation.retired = true;
                            retireMutation(entry);
                        }
                        return result;
                    } catch (error) {
                        // Native connection consent is checked before creating a renamed copy or activating.
                        entry.mutation!.uncertain = error instanceof NativeHelperPresetListenerError && entry.mutation!.retired
                            ? false : !(error instanceof ApiError && error.code === 'confirmation_required');
                        throw error;
                    }
                },
            } : {}),
        };
        return nativeHost;
    }
    async function renameSourceChat(entry: Invocation, name: string, signal: AbortSignal, oldFileName?: string) {
        const rename = prepareSourceChatRename(session, selection, name, oldFileName);
        if (!rename) return;
        if (context().task.id || !options.withRetiringWrite) throw conflict('Changing conversations requires a top-level reviewed invocation.');
        await options.withRetiringWrite(() => {
            signal.throwIfAborted();
            assertEntry(entry);
            if (retiredMutation || presentingMessage) throw conflict('The reviewed conversation is no longer available.');
            const id = selection.groupId ?? selection.characterId;
            if (id && selection.chatId) assertChatIdle(session.handle, id, selection.chatId, session.directories, selection.groupId ? 'group' : 'character');
            entry.mutation ??= { effects: false, uncertain: false, retired: false };
            host(entry, true).publishNativeEffect!(() => rename.commit(() => {
                signal.throwIfAborted();
                assertEntry(entry);
            }));
            const chatId = selection.chatId === rename.previous ? rename.next : selection.chatId;
            const groupId = selection.groupId;
            if (chatId) {
                if (groupId) entry.reviewTarget = { groupId, chatId, selectRevision: getGroupSync(session, groupId).revision };
                else {
                    const card = readCharacterSync(session, selection.characterId!);
                    entry.reviewTarget = { avatar: card.avatar, chatId, selectRevision: card.revision };
                }
            }
            entry.savedCommand = 'renamechat';
        });
    }
    function registry(entry: Invocation, commands: BrowserSlashCommandSnapshot[]): SlashCommandRegistry {
        const result = new SlashCommandRegistry(), nativeHost = host(entry);
        const resources = createNativeResourceApi(nativeHost);
        const publishAndRetire = async (command: NonNullable<Invocation['savedCommand']>, publish: () => void) => {
            if (!options.withRetiringWrite) throw invalid('This command requires a reviewed publication.');
            await options.withRetiringWrite(() => {
                assertEntry(entry);
                if (retiredMutation || presentingMessage) throw conflict('The reviewed owner is no longer available for publication.');
                entry.mutation ??= { effects: false, uncertain: false, retired: false };
                host(entry, true).publishNativeEffect!(publish);
                entry.savedCommand = command;
            });
        };
        nativeHost.publishSlashCheckpoint = publish => publishAndRetire('checkpoint-create', publish);
        const navigate = async (commit: () => void | Promise<void>) => {
            if (context().task.id || !options.withRetiringWrite) throw conflict('Changing conversations requires a top-level reviewed invocation.');
            await options.withRetiringWrite(() => {
                assertEntry(entry);
                if (retiredMutation || presentingMessage) throw conflict('The reviewed conversation is no longer available.');
                const id = selection.groupId ?? selection.characterId;
                if (id && selection.chatId) assertChatIdle(session.handle, id, selection.chatId, session.directories, selection.groupId ? 'group' : 'character');
                return commit();
            });
        };
        const requestReview = (command: 'newchat' | 'delchat' | 'rename-char' | 'renamechat' | 'closechat' | 'tempchat' | 'checkpoint-go' | 'checkpoint-exit' | 'branch-create', target: NonNullable<Invocation['reviewTarget']>) => {
            // Branch or rename publication already retired this owner; navigation alone has no storage effects.
            if (!entry.mutation?.retired) {
                entry.mutation ??= { effects: false, uncertain: false, retired: false };
                entry.mutation.retired = true;
                retireMutation(entry);
            }
            entry.reviewTarget = target;
            entry.savedCommand = command;
        };
        const transitionChat = async (mode: 'new' | 'replace' | 'delete', signal: AbortSignal) => {
            const { characterId, groupId, chatId: previous } = selection;
            const id = groupId ?? characterId, kind = groupId ? 'group' : 'character';
            if (!id || !previous) throw invalid('Changing chats requires a reviewed conversation.');
            const current = createSession(request);
            const check = () => {
                signal.throwIfAborted();
                assertEntry(entry);
                assertCharacterIdle(current.handle, id, current.directories, kind);
                assertChatIdle(current.handle, id, previous, current.directories, kind);
            };
            check();
            const transition = await prepareSourceChatTransition(current, selection, mode, check);
            if (!transition) return;
            const { chatId, conflict: changed } = transition;
            const idle = () => {
                check();
                assertChatIdle(current.handle, id, chatId, current.directories, kind);
            };
            const commit = await transition.stage(idle);
            // Greeting evaluation may yield. Revalidate the reviewed plan after staging,
            // then hold this owner's state queue through reload and conditional removal.
            await navigate(async () => {
                if (mode === 'replace' && groupId) assertExclusiveGroupChat(current, getGroupSync(current, groupId), previous);
                const mutation = entry.mutation ??= { effects: false, uncertain: false, retired: false };
                const opened = commit(() => {
                    mutation.effects = true;
                    mutation.uncertain = true;
                    retireMutation(entry);
                });
                const target = { ...selection, chatId };
                if (groupId) await reloadSourceGroupConversation(current, target, { assertActive: idle });
                else if (!opened.createdRevision) await seedReloadGreeting(current, target, idle);
                idle();
                const selectRevision = await transition.removePrevious(opened.ownerRevision);
                idle();
                const command = mode === 'delete' ? 'delchat' : 'newchat';
                if (groupId) {
                    if (getGroupSync(current, groupId).revision !== selectRevision) throw changed();
                    requestReview(command, { groupId, chatId, selectRevision });
                } else {
                    const { avatar, revision } = readCharacterSync(current, characterId!);
                    if (revision !== selectRevision) throw changed();
                    requestReview(command, { avatar, chatId, selectRevision });
                }
                mutation.uncertain = false;
            });
        };
        nativeHost.newChat = (remove, signal) => transitionChat(remove ? 'replace' : 'new', signal);
        nativeHost.deleteCurrentChat = signal => transitionChat('delete', signal);
        nativeHost.renameCharacter = async (name, chats, signal) => {
            const { characterId, chatId } = selection;
            if (!characterId || !name) return false;
            const card = readCharacterSync(session, characterId);
            if (card.name === name) return false;
            if (!chatId) throw conflict('Select a reviewed character chat before renaming.');
            await navigate(async () => {
                signal.throwIfAborted();
                const current = createSession(request);
                if (readCharacterSync(current, characterId).revision !== card.revision) throw conflict('The selected character changed before rename.');
                const plan = prepareCharacterRename(current, card, name, chatId, chats);
                const mutation = entry.mutation ??= { effects: false, uncertain: false, retired: false };
                mutation.effects = true;
                mutation.uncertain = true;
                retireMutation(entry);
                const { revision } = plan.commit();
                const avatar = plan.id + '.png';
                const check = () => {
                    signal.throwIfAborted();
                    assertEntry(entry);
                };
                // Never pass a different character's history through the retiring document.
                for (const target of plan.history) {
                    await renameHistory(current, target, card.avatar, avatar, name, undefined, check);
                }
                check();
                if (readCharacterSync(current, plan.id).revision !== revision) throw conflict('The renamed character changed before selection.');
                requestReview('rename-char', { renamedFrom: card.avatar, avatar, chatId, selectRevision: revision });
                mutation.uncertain = false;
            });
            return true;
        };
        nativeHost.renameChat = (name, signal) => renameSourceChat(entry, name, signal);
        nativeHost.openTemporaryChat = signal => navigate(() => {
            signal.throwIfAborted();
            requestReview('tempchat', { temporary: true });
        });
        nativeHost.closeChat = async signal => {
            if (!temporary && !selection.characterId && !selection.groupId) return;
            await navigate(() => {
                signal.throwIfAborted();
                requestReview('closechat', { close: true });
            });
        };
        nativeHost.openSlashCheckpoint = async (target, verifySource, createBranch, command) => {
            const { characterId, groupId } = selection;
            const chatId = requireSafeId(target, 'chatId');
            if (!selection.chatId || !groupId && !characterId || !createBranch && !command) throw invalid('Checkpoint navigation needs a reviewed conversation.');
            let opened = false;
            await navigate(() => {
                verifySource();
                if (createBranch) {
                    entry.mutation ??= { effects: false, uncertain: false, retired: false };
                    host(entry, true).publishNativeEffect!(createBranch);
                }
                // Resolve the exact saved sibling, never a name or card supplied by the guest.
                // A new group branch has already changed the descriptor revision.
                let destination: Invocation['reviewTarget'];
                try {
                    if (groupId) {
                        const { groupRevision } = readGroupConversation(session, groupId, chatId, false);
                        destination = { groupId, chatId, selectRevision: groupRevision };
                    } else {
                        readCharacterChatSnapshot(session, characterId!, chatId);
                        const { avatar, revision } = readCharacterSync(session, characterId!);
                        destination = { avatar, chatId, selectRevision: revision };
                    }
                } catch (error) {
                    if (!createBranch && error instanceof ApiError && error.code === 'not_found') return;
                    throw error;
                }
                opened = true;
                if (chatId === selection.chatId) return;
                requestReview(createBranch ? 'branch-create' : command!, destination);
            });
            return opened;
        };
        const publishReviewedRows = async (prepare: Record<string, unknown>, receiptKind: 'deleted' | 'persona-synced', publish: () => void,
            live?: (commit: () => void) => Promise<{ revision: string }>) => {
            const { task } = context();
            if (presentingMessage) throw conflict('A saved chat update is still being presented.');
            const mutation = entry.mutation ??= { effects: false, uncertain: false, retired: false };
            if (!live) {
                if (!options.withRetiringWrite) throw invalid('Updating messages requires a reviewed conversation.');
                await options.withRetiringWrite(() => host(entry, true).publishNativeEffect!(publish));
                entry.reviewFailure = { code: 'requires_review', message: 'Messages were updated. Review the saved conversation before continuing.', retryable: false, requiresReview: true };
                assertEntry(entry);
                return;
            }
            presentingMessage = entry;
            try {
                if (await enqueue(entry, task, () => prepare) !== true) throw conflict('The browser did not prepare the chat update.');
                const guardedPublish = host(entry, true, true).publishNativeEffect!;
                const { revision } = await live(() => guardedPublish(publish));
                mutation.uncertain = false;
                const receipt = await enqueue(entry, task, () => ({ kind: receiptKind, chatRevision: revision }));
                if (receipt !== revision) throw conflict('The browser did not acknowledge the saved chat update.');
                await checkpoint(entry);
            } catch (error) {
                if (mutation.effects) retireMutation(entry);
                throw error;
            } finally {
                if (presentingMessage === entry) presentingMessage = undefined;
            }
        };
        const changePersona = async (revision: string, change: { id: string } | { username: string; publish: () => void }) => {
            if (presentingMessage || !options.withPersonaWrite) throw conflict('Persona changes require an idle reviewed browser.');
            const { task } = context();
            const mutation = entry.mutation ??= { effects: false, uncertain: false, retired: false };
            presentingMessage = entry;
            try {
                if ('id' in change) {
                    // The source owns its explicit selection, including greeting hooks, redraw and PERSONA_CHANGED.
                    // An interrupted callback can have committed already, even without a Slash receipt.
                    mutation.effects = true;
                    mutation.uncertain = true;
                    const receipt = await enqueue(entry, task, () => ({ kind: 'persona-select', id: change.id, personaRevision: revision }));
                    const saved = listPersonas(session);
                    if (receipt !== saved.revision || saved.selectedId !== change.id) throw conflict('Persona selection was not acknowledged by the selected source.');
                } else {
                    const inspected = await enqueue(entry, task, () => ({ kind: 'persona-name', personaRevision: revision }));
                    if (inspected !== revision) throw conflict('The inspected Persona changed before renaming.');
                    const saved = await options.withPersonaWrite('name', revision, () => host(entry, true, true).publishNativeEffect!(change.publish));
                    const receipt = await enqueue(entry, task, () => ({ kind: 'persona-named', username: change.username, personaRevision: saved.revision }));
                    if (receipt !== saved.revision) throw conflict('The browser did not acknowledge the temporary Persona name.');
                }
                mutation.uncertain = false;
                await checkpoint(entry);
            } catch (error) {
                if (mutation.effects) retireMutation(entry);
                throw error;
            } finally {
                if (presentingMessage === entry) presentingMessage = undefined;
            }
        };
        const publishPersonaLock = async (type: 'chat' | 'character' | 'default', publish: () => boolean) => {
            if (!options.withPersonaWrite) throw invalid('Persona locks require a reviewed browser owner.');
            if (presentingMessage) throw conflict('A saved chat update is still being presented.');
            const { task } = context();
            presentingMessage = entry;
            const mutation = entry.mutation ??= { effects: false, uncertain: false, retired: false };
            try {
                const revision = await enqueue(entry, task, () => ({ kind: 'persona-lock', type }));
                if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) throw invalid('Invalid inspected Persona lock revision.');
                let requested: boolean | undefined;
                const saved = await options.withPersonaWrite(type, revision, () => host(entry, true, true).publishNativeEffect!(() => { requested = publish(); }));
                mutation.uncertain = false;
                const receipt = await enqueue(entry, task, () => ({ kind: 'persona-locked', type, requested, personaRevision: saved.revision,
                    ...(saved.chatRevision ? { chatRevision: saved.chatRevision } : {}) }));
                if (receipt !== (saved.chatRevision ?? saved.revision)) throw conflict('The browser did not acknowledge the saved Persona lock.');
                await checkpoint(entry);
                return String(requested);
            } catch (error) {
                if (mutation.effects) retireMutation(entry);
                throw error;
            } finally {
                if (presentingMessage === entry) presentingMessage = undefined;
            }
        };
        nativeHost.slashPersonaCatalog = {
            async prepareAvatar(avatar, crop, revision) {
                const { task } = context();
                if (!avatar || presentingMessage || !options.withPersonaWrite) throw conflict('Persona avatars require an idle reviewed browser.');
                if (avatar.toLowerCase() === 'prompt' && !options.allowAvatarPicker) throw invalid('Persona file selection requires account files approval.');
                const result = await enqueue(entry, task, () => ({ kind: 'persona-avatar', avatar, crop, personaRevision: revision }));
                if (result === null) return null;
                if (typeof result !== 'string' || !result.startsWith('data:image/')) throw invalid('Expected inline Persona pixels or explicit cancellation.');
                return result;
            },
            async confirm(name, id) {
                const { task } = context();
                const text = 'Delete Persona: ' + name + ' (' + id + ')? All linked Persona information will be lost.';
                const choice = await enqueue(entry, task, () => ({ kind: 'persona-delete-confirm', text }));
                if (typeof choice !== 'boolean') throw invalid('Expected an explicit Persona deletion decision.');
                return choice;
            },
            select: (id, revision) => changePersona(revision, { id }),
            async publish(action, id, revision, publish) {
                if (presentingMessage || !options.withPersonaWrite) throw conflict('Persona publication requires an idle reviewed browser.');
                const { task } = context();
                const mutation = entry.mutation ??= { effects: false, uncertain: false, retired: false };
                presentingMessage = entry;
                try {
                    const inspected = await enqueue(entry, task, () => ({ kind: 'persona-write', action, id, personaRevision: revision }));
                    if (inspected !== revision) throw conflict('The inspected Persona changed before saving.');
                    const saved = await options.withPersonaWrite(action === 'delete' ? 'delete' : 'catalog', revision, () => {
                        const target = selection.groupId ?? selection.characterId, kind = selection.groupId ? 'group' : 'character';
                        if (target && action !== 'register') {
                            assertCharacterIdle(session.handle, target, session.directories, kind);
                            if (selection.chatId) assertChatIdle(session.handle, target, selection.chatId, session.directories, kind);
                        }
                        host(entry, true, true).publishNativeEffect!(publish);
                    });
                    mutation.uncertain = false;
                    const receipt = await enqueue(entry, task, () => ({ kind: 'persona-written', action, id, personaRevision: saved.revision,
                        ...(saved.chatRevision ? { chatRevision: saved.chatRevision } : {}) }));
                    if (receipt !== (saved.chatRevision ?? saved.revision)) throw conflict('The saved Persona catalog was not acknowledged.');
                    await checkpoint(entry);
                    return saved.revision;
                } catch (error) {
                    if (mutation.effects) retireMutation(entry);
                    throw error;
                } finally {
                    if (presentingMessage === entry) presentingMessage = undefined;
                }
            },
        };
        nativeHost.slashPersonaSync = {
            async confirm(text) {
                const { task } = context();
                const choice = await enqueue(entry, task, () => ({ kind: 'persona-sync-confirm', text }));
                if (typeof choice !== 'boolean') throw invalid('Expected an explicit Persona synchronization decision.');
                return choice;
            },
            publish(ids, length, name, avatar, publish) {
                const live = length && options.withPersonaSync;
                return publishReviewedRows({ kind: 'persona-sync', ids, length, name, avatar }, 'persona-synced', publish,
                    live ? commit => live(ids, name, avatar, commit) : undefined);
            },
        };
        nativeHost.slashDeletion = {
            live: !!options.withSlashDeletion,
            async open(deleteToolCalls) {
                const { task } = context();
                if (await enqueue(entry, task, () => ({ kind: 'delete-mode', deleteToolCalls })) !== true) throw conflict('Deletion mode did not open.');
            },
            async publish(ids, length, name, publish) {
                const live = name !== undefined && ids.length === length ? undefined : options.withSlashDeletion;
                await publishReviewedRows({ kind: 'deletion', ids, length, ...(name === undefined ? {} : { name }) }, 'deleted', publish,
                    live ? commit => live(ids, name === undefined, commit) : undefined);
            },
        };
        nativeHost.publishSlashSwipe = async (index, message, deleted, selected, publish) => {
            const { task } = context();
            const live = options.withSlashSwipe;
            // Publish once; never let a later command run against the stale row.
            if (presentingMessage) throw conflict('A saved chat update is still being presented.');
            const mutation = entry.mutation ??= { effects: false, uncertain: false, retired: false };
            const guardedPublish = host(entry, true, Boolean(live)).publishNativeEffect!;
            if (!live) {
                guardedPublish(publish);
                entry.reviewFailure = { code: 'requires_review', message: 'The swipe was saved and requires a fresh review.', retryable: false, requiresReview: true };
                assertEntry(entry);
                return;
            }
            json(message, MAX_BROWSER_SLASH_RESPONSE_BYTES - PROGRESS_HEADROOM);
            presentingMessage = entry;
            try {
                const { revision } = await live(index, message, deleted, () => guardedPublish(publish));
                mutation.uncertain = false;
                const receipt = await enqueue(entry, task, () => ({ kind: 'swipe', index, message, deleted, selected, chatRevision: revision }));
                if (receipt !== revision) throw conflict('The browser did not acknowledge the saved swipe.');
                await checkpoint(entry);
            } catch (error) {
                if (mutation.effects) retireMutation(entry);
                throw error;
            } finally {
                if (presentingMessage === entry) presentingMessage = undefined;
            }
        };
        registerNativeSlashCommands(result, nativeHost, {
            getVariables(option: { type: string }) {
                const { task } = context(), global = option.type === 'global';
                const staged = global ? task.global : task.local;
                if (staged) return JSON.parse(JSON.stringify(staged.variables));
                if (!global && temporary) return JSON.parse(JSON.stringify(temporary.variables()));
                if (!global && (!(selection.characterId || selection.groupId) || !selection.chatId)) throw conflict('Chat variables require an approved conversation.');
                return (global ? readGlobalMacros(session) : readLocalMacros(session, selection.groupId ?? selection.characterId!, selection.chatId!, selection.groupId ? 'group' : 'character')).variables;
            },
            replaceVariables(value: unknown, option: { type: string }) {
                const { task } = context();
                stageVariables(task, option.type === 'global', value);
            },
            getPresetNames: resources.getPresetNames, getLoadedPresetName: resources.getLoadedPresetName,
            getGlobalWorldbookNames: resources.getGlobalWorldbookNames, substitudeMacros: substitute,
            async rebindGlobalWorldbooks(names: string[]) {
                // Snapshot before yielding to notification callbacks. A concurrent edit
                // or a changed book must win over the selection computed above.
                const snapshot = await inspectBrowserWorldbookBindings({ session, selection, assertActive: () => assertEntry(entry), beforeCommit: () => checkpoint(entry) }, 'global');
                for (const name of names) snapshot.admitBook(name);
                const { task } = context();
                await flushDiagnostics(entry, task, true);
                await publishAndRetire('world', () => {
                    snapshot.assertWritable();
                    prepareTavernHelperLorebookSettingsMutation(session, { selected_global_lorebooks: names }, () => assertEntry(entry)).publish();
                });
            },
        }, { nativeComposer: false, publishPersonaLock, publishBrowserChange: publishAndRetire,
            async publishPromptOrder(change) {
                if (!options.withPromptOrderWrite || presentingMessage) throw conflict('Prompt updates require an idle reviewed browser.');
                const { task } = context();
                presentingMessage = entry;
                let published = false;
                try {
                    const order = await options.withPromptOrderWrite(() => {
                        assertEntry(entry);
                        change(publish => {
                            const mutation = entry.mutation ??= { effects: false, uncertain: false, retired: false };
                            host(entry, true, true).publishNativeEffect!(publish);
                            published = true;
                            mutation.uncertain = false;
                        });
                        return published;
                    });
                    if (!published) return '';
                    const receipt = await enqueue(entry, task, () => ({ kind: 'prompt-order', order }));
                    if (receipt !== true) throw conflict('The browser did not acknowledge the saved prompt order.');
                    return '';
                } catch (error) {
                    if (published) retireMutation(entry);
                    throw error;
                } finally {
                    if (presentingMessage === entry) presentingMessage = undefined;
                }
            },
            async chooseBrowserBackground(prompt) {
                if (!options.allowGeneration) throw new ApiError(403, 'confirmation_required', 'Automatic background selection requires managed generation approval.');
                const { task } = context();
                const reply = await enqueue(entry, task, () => ({ kind: 'background-choice', prompt }));
                if (typeof reply !== 'string') throw invalid('Expected a text background choice.');
                return reply;
            },
            personaSet: {
                select: (id, revision) => changePersona(revision, { id }),
                rename: (username, revision, publish) => changePersona(revision, { username, publish }),
            },
            async withQuickReplyChatInput(operation) {
                const { task } = context();
                const started = await enqueue(entry, task, () => ({ kind: 'chat-input', action: 'begin' }));
                if (typeof started !== 'boolean') throw invalid('Invalid QuickReply chat-input admission.');
                if (!started) return '';
                await checkpoint(entry);
                const pipe = await operation();
                // Failure releases the controls on the terminal error instead. Never
                // enqueue (and flush staged variables) from a failing script's finally.
                const finished = await enqueue(entry, task, () => ({ kind: 'chat-input', action: 'end' }));
                if (finished !== true) throw invalid('Invalid QuickReply chat-input completion.');
                await checkpoint(entry);
                return pipe;
            },
            withQuickReplyComposer: async operation => {
            const { task } = context(), composerId = crypto.randomUUID();
            const requestComposer = async (request: { action: 'open' | 'read' | 'clear' } | { action: 'write'; text: string; focus: boolean } | { action: 'send' | 'substitute'; text: string }): Promise<unknown> => {
                await checkpoint(entry);
                const result = await enqueue(entry, task, () => ({ kind: 'composer', composerId, ...request }));
                await flush(entry, task);
                await checkpoint(entry);
                return result;
            };
            const opened = requireObject(await requestComposer({ action: 'open' }), 'Source composer open result');
            if (Object.keys(opened).length !== 1 || opened.opened !== true) throw invalid('Source composer open callback returned an invalid receipt.');
            const composer = {
                async readInput(): Promise<string> {
                    return text(await requestComposer({ action: 'read' }), 'Source composer input', 65536);
                },
                async substituteInput(value: string): Promise<string> {
                    const expanded = await requestComposer({ action: 'substitute', text: text(value, 'QuickReply template', 131073) });
                    return text(expanded, 'Expanded source composer text', 65536);
                },
                async writeInput(value: string, focus?: boolean): Promise<void> {
                    const written = requireObject(await requestComposer(focus === undefined && value === '' ? { action: 'clear' } : { action: 'write', text: value, focus: focus ?? false }), 'Source composer write result');
                    if (Object.keys(written).length !== 1 || written.written !== true) throw invalid('Source composer write callback returned an invalid receipt.');
                },
                ...(options.allowSend && options.allowGeneration ? { async sendInput(value: string): Promise<void> {
                    const sent = requireObject(await requestComposer({ action: 'send', text: value }), 'Source composer send result');
                    if (!(sent.handled === true || sent.sent === false) || Object.keys(sent).length !== 1) throw invalid('Source composer send callback returned an invalid receipt.');
                } } : {}),
            };
            return operation(composer);
        }});
        // Saved-rule commands may publish macros or settings. Give only this
        // family a durable mutation observer; ordinary fallbacks keep their
        // existing staged-variable and explicit-operation contracts.
        const regexMutationHost = host(entry, true);
        registerNativeRegexCommands(result, {
            ...nativeHost,
            flushSettings: regexMutationHost.flushSettings,
            publishNativeEffect(publish) {
                entry.mutation ??= { effects: false, uncertain: false, retired: false };
                regexMutationHost.publishNativeEffect!(publish);
                entry.reviewFailure = { code: 'requires_review', message: 'Named regex publication retired this browser owner. Review the saved state before executing more commands.', retryable: false, requiresReview: true };
            },
        });
        // Character writes need their own reviewed mutation/realm-retirement lifecycle, not a native fallback.
        for (const name of ['char-create', 'char-update', 'char-duplicate', 'char-delete']) result.commands[name].callback = () => {
            throw invalid(`/${name} in an isolated browser realm requires a managed character mutation and fresh source review. Use the native runtime or reviewed Character-resource operations.`);
        };
        for (const name of ['member-enable', 'member-disable', 'member-up', 'member-down', 'member-add', 'member-remove']) result.commands[name].callback = () => {
            throw invalid(`/${name} in an isolated browser realm requires a managed group mutation and fresh source review. Use the native runtime.`);
        };
        for (const name of ['tag-add', 'tag-remove', 'tag-import']) result.commands[name].callback = () => {
            throw invalid(`/${name} in an isolated browser realm requires a managed tag mutation and fresh source review. Use the native runtime.`);
        };
        result.commands['reroll-pick'].callback = () => {
            throw invalid('/reroll-pick requires the approved source callback and a managed chat metadata update.');
        };
        result.commands['reasoning-set'].callback = () => {
            throw invalid('/reasoning-set in an isolated browser realm requires a managed transcript mutation and fresh source review. Use the native runtime until that source message/editor lifecycle is bound.');
        };
        result.commands['reasoning-template'].callback = () => {
            throw invalid('/reasoning-template in an isolated browser realm requires a managed settings mutation and fresh source review. Use the source read-only current-template callback or the native runtime.');
        };
        result.commands.tokenizer.callback = () => {
            throw invalid('/tokenizer in an isolated browser realm requires the approved source callback and managed tokenizer selection.');
        };
        // One wrapper per command object preserves aliases and establishes an awaited write/plan barrier.
        for (const command of new Set(Object.values(result.commands))) {
            const original = command.callback;
            command.callback = async (args, value) => {
                const { task } = context();
                await checkpoint(entry);
                let output: unknown;
                try { output = await original(args, value); }
                finally { await flushDiagnostics(entry, task, true); }
                if (entry.savedCommand === command.name || entry.mutation?.retired) assertEntry(entry);
                else await checkpoint(entry);
                return output;
            };
        }
        for (const command of commands) {
            const dynamic = SlashCommand.fromProps({
                name: command.names[0], aliases: command.names.slice(1), rawQuotes: command.rawQuotes,
                splitUnnamedArgument: command.splitUnnamedArgument, splitUnnamedArgumentCount: command.splitUnnamedArgumentCount,
                namedArgumentList: (command.namedArgumentList ?? []).map(value => SlashCommandNamedArgument.fromProps(value)),
                unnamedArgumentList: (command.unnamedArgumentList ?? []).map(value => SlashCommandArgument.fromProps(value)),
                async callback(args, value) {
                    const { task } = context();
                    const output = await enqueue(entry, task, id => {
                        const encoded = publicArguments(entry, args, id);
                        return { kind: 'command', commandId: command.commandId, args: encoded, value: encode(entry, value) };
                    });
                    await checkpoint(entry);
                    return output;
                },
            });
            result.addCommandObject(dynamic);
        }
        return result;
    }
    function clearCallbacks(entry: Invocation, error: unknown): void {
        for (const task of entry.tasks.values()) for (const callback of task.callbacks.splice(0)) {
            retainedBytes -= callback.transport.bytes; callback.reject(error);
        }
        closePresetSaves(entry);
    }
    function stop(entry: Invocation, reason: string): void {
        if (entry.cancelled) return;
        entry.cancelled = true;
        if (presentingMessage === entry && entry.mutation?.effects && !retiredMutation) retireMutation(entry);
        entry.controller.abort(reason); entry.nativeController.abort(reason);
        clearCallbacks(entry, conflict(reason));
    }
    function retireMutation(entry: Invocation): void {
        retiredMutation = entry;
        for (const other of invocations.values()) if (other !== entry && !other.settled) {
            other.reviewFailure = { code: 'conflict', message: 'Native publication retired this browser owner. Fresh source review is required.', retryable: false, requiresReview: true };
            stop(other, other.reviewFailure.message);
        }
    }
    async function launch(entry: Invocation, task: Task, operation: () => Promise<unknown>, root = false): Promise<void> {
        if (root) entry.deadline = Date.now() + 30_000;
        let terminal: Record<string, unknown>;
        try {
            await checkpoint(entry);
            const result = await execution.run({ entry, task }, operation);
            if (root) {
                // Browser fire-and-forget member calls cannot outlive the invocation or publish late effects.
                while ([...entry.tasks.values()].some(item => item !== task && !item.settled)) {
                    await Promise.all([...entry.tasks.values()].filter(item => item !== task && !item.settled).map(item => item.work));
                    assertEntry(entry);
                }
            }
            await flush(entry, task);
            // Identity changes intentionally retire this exact old plan. Ownership and cancellation
            // still fence publication; no incoming preset scripts execute under the old plan.
            if (entry.mutation?.retired) assertEntry(entry);
            else await checkpoint(entry);
            terminal = { state: 'done', result: encode(entry, result), ...(root && entry.mutation?.retired ? { requiresReview: true } : {}), ...debuggerSnapshot(entry), ...graph(entry) };
        } catch (error) {
            rememberReview(entry, error);
            let value = entry.unknownFailure ?? entry.reviewFailure ?? failure(error);
            if (entry.mutation?.effects || entry.reviewTarget) value = { ...value, ...(entry.mutation?.uncertain ? { code: 'unknown' } : {}), requiresReview: true };
            if (entry.mutation?.intent) value = { ...value, nativeIntent: entry.mutation.intent };
            if (value.code === 'execution' && !value.requiresReview && (error instanceof SlashCommandParserError || error instanceof SlashCommandExecutionError)) {
                try {
                    // Owner/cancellation fences win even when a native error raced their invalidation.
                    assertEntry(entry);
                    const source = diagnosticText(error.message, errorDiagnostic(error instanceof SlashCommandParserError ? 'parser' : 'execution', error));
                    value = { ...value, message: source.message, diagnostic: source.diagnostic };
                } catch (error) {
                    rememberReview(entry, error);
                    value = entry.unknownFailure ?? entry.reviewFailure ?? failure(error);
                }
            }
            if (!root && entry.mutation?.effects) entry.reviewFailure = value;
            terminal = { state: 'error', error: value, ...(value.requiresReview ? { requiresReview: true } : {}) };
            if (root || !entry.cancelled && !entry.reviewFailure) {
                try { terminal = { ...terminal, ...debuggerSnapshot(entry), ...graph(entry) }; }
                catch { stop(entry, 'The failed Slash task could not return a complete scope graph.'); }
            }
            if (root) stop(entry, 'Native Slash stopped after an error or cancellation. No replay is permitted.');
        }
        try { finish(task, terminal); durable(task); }
        catch (error) {
            if (task.terminal) { retainedBytes -= task.terminal.bytes; task.terminal = undefined; }
            const value: Failure = { code: 'unknown', message: 'Native Slash effects may already be saved, but the final receipt could not be durably confirmed. Inspect saved state; do not automatically retry this invocation or its commands.', retryable: false, ...(entry.reviewFailure || entry.mutation?.effects ? { requiresReview: true } : {}), ...(entry.mutation?.intent ? { nativeIntent: entry.mutation.intent } : {}) };
            entry.unknownFailure = value;
            const fallback = { state: 'error', error: value, ...(value.requiresReview ? { requiresReview: true } : {}) };
            // Admission reserved headroom for a compact uncertain receipt even when guest data filled the budget.
            const encoded = JSON.stringify(fallback), bytes = Buffer.byteLength(encoded);
            retainedBytes += bytes; task.terminal = { json: encoded, bytes }; task.settled = true;
            stop(entry, 'Native Slash result could not be durably acknowledged.');
        }
        retainedBytes -= (task.global?.bytes ?? 0) + (task.local?.bytes ?? 0);
        task.global = undefined; task.local = undefined;
        if (root) {
            if (presentingMessage === entry) presentingMessage = undefined;
            entry.settled = true; active--;
        }
    }
    function start(raw: Record<string, unknown>, operation: keyof typeof invocationArguments): unknown {
        const encoded = json(raw, MAX_BROWSER_SLASH_ARGUMENT_BYTES);
        const args = invocationArguments[operation](raw);
        if (operation === 'messages.user' && Object.hasOwn(args, 'attachments') && !options.takeManualUploads) throw new ApiError(403, 'confirmation_required', 'Manual attachments require account file approval.');
        let entry = invocations.get(args.invocationId);
        if (retiredMutation && !entry) throw new ApiError(409, 'conflict', 'Native publication retired this browser owner. Fresh source review is required.', { details: { requiresReview: true } });
        if (!entry && (invocations.size >= MAX_BROWSER_SLASH_INVOCATIONS || active >= MAX_BROWSER_SLASH_ACTIVE)) throw invalid('Browser Slash admission budget is full.');
        if (!entry && retainedBytes + Buffer.byteLength(encoded) + HEADROOM > MAX_BROWSER_SLASH_RETAINED_BYTES) throw invalid('Browser Slash retained argument budget is full.');
        // Validate into an isolated fresh entry before durable admission or any native execution.
        // Do not reimport a caller graph when merely observing an existing invocation or receipt.
        let fresh: Invocation | undefined;
        if (!entry) {
            const task: Task = { id: '', requestId: `slash:start:${args.invocationId}`, callbacks: [], settled: false };
            fresh = { id: args.invocationId, controller: new AbortController(), nativeController: new SlashCommandAbortController(), tasks: new Map([['', task]]), scopes: new Map(), closures: new Map(), breakControllers: new Map(), scopeIds: new WeakMap(), closureIds: new WeakMap(), breakControllerIds: new WeakMap(), contexts: new Map(), acknowledgements: new Map(), presetSaves: new Map(), presetTokens: new WeakMap(), callbackCount: 0, bytes: Buffer.byteLength(encoded), graphBytes: 0, revision: 0, cancelled: false, settled: false };
            const initial = operation === 'slash.start' ? (args as BrowserSlashStart).initialScope : undefined;
            if (initial) mergeGraph(fresh, initial, false);
        }
        // Durable atomic admission is before registry construction, macro evaluation, callbacks, or writes.
        const requestId = `slash:start:${args.invocationId}`;
        const admitted = admitBrowserExecutionOperation(session, identity, { requestId, operation, args: raw });
        if (entry) { assertActive(); return observe(entry, ''); }
        if (admitted.dispatchAuthorized) assertActive();
        reserve(Buffer.byteLength(encoded) + HEADROOM);
        entry = fresh!;
        const task = entry.tasks.get('')!;
        invocations.set(entry.id, entry);
        if (!admitted.dispatchAuthorized) {
            // A restored receipt is observation only: never retain newly supplied caller handles.
            entry.scopes.clear(); entry.scopeIds = new WeakMap(); entry.breakControllers.clear(); entry.breakControllerIds = new WeakMap(); entry.revision = 0;
            restored(task, admitted, true); entry.settled = true;
            const result = read(task.terminal!) as Record<string, unknown>;
            if (result.requiresReview === true) retireMutation(entry);
            return result;
        }
        const current = entry;
        active++;
        if (operation !== 'slash.start') current.mutation = { effects: false, uncertain: false, retired: false };
        task.work = launch(current, task, async () => {
            if (operation === 'messages.truncate') {
                const { index, length } = JSON.parse(encoded) as { index: number; length: number };
                const live = options.withSlashDeletion, target = host(current, true, !!live);
                let revision: string | undefined;
                target.slashDeletion = {
                    live: !!live,
                    open: async () => { throw invalid('Cannot reopen deletion mode during confirmation.'); },
                    async publish(ids, _length, _name, publish) {
                        if (presentingMessage) throw conflict('A saved chat update is still being presented.');
                        if (!live) {
                            if (!options.withRetiringWrite) throw invalid('Deleting messages requires a reviewed conversation.');
                            return options.withRetiringWrite(publish);
                        }
                        presentingMessage = current;
                        ({ revision } = await live(ids, true, publish));
                        current.mutation!.uncertain = false;
                        assertEntry(current);
                    },
                };
                await truncateBrowserChat(target, index, length);
                return revision ? { index, length, revision } : '';
            }
            if (operation === 'messages.file.delete') {
                const snapshot = JSON.parse(encoded) as BrowserMessageFileRemoval;
                const checkpoint = (intent: BrowserExecutionNativeIntent) => {
                    checkpointBrowserExecutionOperationIntent(session, identity, { requestId: task.requestId, intent });
                    current.mutation!.intent = intent;
                };
                const publish = () => publishNativeBrowserMessageFileRemoval(
                    host(current, true, true), snapshot.messageId, snapshot.fileIndex,
                    () => assertBrowserExecutionOwner(session, identity, 'files'), checkpoint,
                );
                try {
                    if (options.withMessageFileEffects) {
                        let called = false;
                        const result = await options.withMessageFileEffects(snapshot.messageId, snapshot.fileIndex, () => {
                            if (called) throw conflict('The admitted file removal publication can run only once.');
                            called = true;
                            return publish();
                        });
                        if (!called) throw conflict('The approved file removal was not published.');
                        current.mutation!.uncertain = false;
                        return result;
                    }
                    const publication = publish();
                    current.mutation!.uncertain = false;
                    current.mutation!.retired = true;
                    retireMutation(current);
                    return publication.result;
                } catch (error) {
                    if (current.mutation!.effects) {
                        current.mutation!.uncertain = true;
                        current.mutation!.retired = true;
                        retireMutation(current);
                    }
                    throw error;
                }
            }
            if (operation === 'messages.media.unlink') {
                const snapshot = JSON.parse(encoded) as BrowserMessageMediaUnlink;
                const checkpoint = (intent: BrowserExecutionNativeIntent) => {
                    checkpointBrowserExecutionOperationIntent(session, identity, { requestId: task.requestId, intent });
                    current.mutation!.intent = intent;
                };
                const publish = () => publishNativeBrowserMessageMediaUnlink(
                    host(current, true, true), snapshot.messageId, snapshot.mediaIndex, snapshot.all, checkpoint,
                );
                try {
                    if (options.withMessageMediaEffects) {
                        let called = false, publication: NativeBrowserMessageMediaPublication | undefined;
                        const result = await options.withMessageMediaEffects(snapshot.messageId, snapshot.mediaIndex, snapshot.all, () => {
                            if (called) throw conflict('The admitted media unlink publication can run only once.');
                            called = true;
                            publication = publish();
                            return publication;
                        });
                        if (!called || !publication) throw conflict('The approved media unlink was not published.');
                        if (!result || !Number.isSafeInteger(result.remaining) || result.remaining !== publication.result.remaining) throw conflict('The approved media unlink result did not match its canonical publication.');
                        current.mutation!.uncertain = false;
                        return result;
                    }
                    const publication = publish();
                    current.mutation!.uncertain = false;
                    current.mutation!.retired = true;
                    retireMutation(current);
                    return publication.result;
                } catch (error) {
                    if (current.mutation!.effects) {
                        current.mutation!.uncertain = true;
                        current.mutation!.retired = true;
                        retireMutation(current);
                    }
                    throw error;
                }
            }
            if (operation === 'messages.sender') {
                const { field, index, value } = JSON.parse(encoded) as BrowserSenderMutation;
                const live = options.withSender;
                const edit = field === 'role' ? setNativeChatMessageRole : renameNativeChatMessageSender;
                let receipt: (BrowserSenderChange & { index: number; revision: string }) | undefined;
                const result = await edit(host(current, true, !!live), index, value, async (id, change, publish) => {
                    if (presentingMessage) throw conflict('A saved chat update is still being presented.');
                    if (!live) return publish();
                    presentingMessage = current;
                    const { revision } = await live(id, change, publish);
                    assertEntry(current);
                    current.mutation!.uncertain = false;
                    receipt = { index: id, ...change, revision };
                });
                if (!result && !receipt) throw invalid('Message sender index is outside the selected chat.');
                return receipt ?? result;
            }
            if (operation === 'messages.visibility') {
                const snapshot = JSON.parse(encoded) as BrowserMessageVisibility;
                const { messageIds, hidden } = snapshot;
                if (!options.withVisibility) return publishNativeBrowserMessageVisibility(host(current, true), messageIds, hidden);
                const { revision } = await options.withVisibility(messageIds, hidden, () => {
                    assertEntry(current);
                    if (presentingMessage) throw conflict('A saved chat update is still being presented.');
                    publishNativeBrowserMessageVisibility(host(current, true, true), messageIds, hidden);
                });
                assertEntry(current);
                current.mutation!.uncertain = false;
                return { messageIds, hidden, revision };
            }
            if (operation === 'media.display') {
                const snapshot = JSON.parse(encoded) as BrowserMediaDisplay;
                return publishNativeBrowserMediaDisplay(host(current, true), snapshot.messageId, snapshot.display);
            }
            if (operation === 'media.caption') {
                const snapshot = JSON.parse(encoded) as BrowserMediaCaption;
                return publishNativeBrowserMediaCaption(host(current, true), snapshot.messageId, snapshot.mediaIndex, snapshot.caption);
            }
            if (operation === 'media.navigate') {
                const snapshot = JSON.parse(encoded) as BrowserMediaNavigation;
                return publishNativeBrowserMediaNavigation(host(current, true), snapshot.messageId, snapshot.message);
            }
            if (operation === 'chats.rename') {
                const { oldFileName, newName } = JSON.parse(encoded) as { oldFileName: string; newName: string };
                await renameSourceChat(current, newName, current.controller.signal, oldFileName);
                return '';
            }
            if (operation === 'tokenizer.select') {
                const snapshot = JSON.parse(encoded) as BrowserTokenizerSelection;
                try { return await nativeSlashTokenizer(host(current, true), snapshot.name); }
                finally { await flushDiagnostics(current, task); }
            }
            if (operation === 'tags.import') {
                const snapshot = JSON.parse(encoded) as BrowserTagImport;
                try { return await applyNativeTagImport(host(current, true), snapshot.name, snapshot.mode, snapshot.revision, snapshot.decision); }
                finally { await flushDiagnostics(current, task); }
            }
            if (operation === 'tags.mutate') {
                const snapshot = JSON.parse(encoded) as BrowserTagMutation;
                try { return await mutateNativeSlashTag(host(current, true), snapshot.action, snapshot.name, snapshot.tagName); }
                finally { await flushDiagnostics(current, task); }
            }
            if (operation === 'groups.member') {
                const snapshot = JSON.parse(encoded) as BrowserGroupMemberMutation;
                const nativeHost = host(current, true);
                try {
                    return await runNativeGroupMemberAction({
                        host: { ...nativeHost, async emit(event, args) {
                            if (!current.mutation!.retired) return nativeHost.emit(event, args);
                            if (event !== event_types.GROUP_UPDATED || args.length) throw invalid('Group member publication can emit only its saved update event.');
                            await enqueue(current, task, () => ({ kind: 'event', event, args: [], afterPublication: true }), true);
                            assertEntry(current);
                        } }, session, groupId: selection.groupId, chatId: selection.chatId,
                        action: snapshot.action, search: snapshot.member, assertActive: () => assertEntry(current),
                    });
                } finally { await flushDiagnostics(current, task); }
            }
            if (operation === 'messages.system') {
                const snapshot = JSON.parse(encoded) as BrowserSystemMessage;
                if (!options.withSystemMessage) {
                    sendNativeSystemMessage(host(current, true), snapshot.text, snapshot.topic);
                    return '';
                }
                const receipt = await options.withSystemMessage(() => {
                    assertEntry(current);
                    if (presentingMessage) throw conflict('Another manual row is still being presented.');
                    return sendNativeSystemMessage(host(current, true, true), snapshot.text, snapshot.topic);
                });
                assertEntry(current);
                current.mutation!.uncertain = false;
                return receipt;
            }
            if (operation === 'messages.narrator' || operation === 'messages.comment' || operation === 'messages.user' || operation === 'messages.assistant') {
                const type = operation === 'messages.assistant' ? 'assistant' : operation === 'messages.user' ? 'user' : operation === 'messages.comment' ? 'comment' : 'narrator';
                const snapshot = JSON.parse(encoded) as BrowserManualMessage;
                if (temporary ? !options.withManualMessage : !(selection.characterId || selection.groupId) || !selection.chatId) throw conflict('Manual messages require the approved conversation.');
                const live = options.withManualMessage;
                const nativeHost = host(current, true, Boolean(live));
                let manualAttachments: Parameters<typeof sendNativeSlashMessage>[0]['manualAttachments'];
                if (snapshot.attachments) {
                    const { files, media } = snapshot.attachments;
                    const urls = [...files, ...media].map(item => item.url);
                    const receipts = options.takeManualUploads!(urls);
                    let fileBytes = 0, mediaBytes = 0;
                    receipts.forEach(({ bytes }, index) => { if (index < files.length) fileBytes += bytes; else mediaBytes += bytes; });
                    if (Math.max(fileBytes, mediaBytes) > 4 * 1024 * 1024) throw invalid('Manual file or media uploads exceed 4 MiB.');
                    manualAttachments = { ...(files.length ? { files } : {}), ...(media.length ? { media, media_index: media.length - 1, inline_image: true } : {}) };
                    // Recheck after macro processing, token counting and live publication admission.
                    const publishEffect = nativeHost.publishNativeEffect!;
                    nativeHost.publishNativeEffect = publish => {
                        if (urls.some((url, i) => sourceUploadDigest(session, url) !== receipts[i]!.digest)) throw conflict('A manual attachment changed before publication.');
                        publishEffect(publish);
                    };
                }
                let publication: { revision: string; previousLength: number; redraw: boolean; message: Record<string, unknown> } | undefined;
                const saved = await sendNativeSlashMessage({ ...nativeHost, manualAttachments,
                    // The worker already expands user input; a second pass would execute escaped literal macros.
                    applyMacroLike: type === 'user' ? text => text : nativeHost.applyMacroLike,
                    publishManualMessage: live ? async (index, redraw, message, publish) => {
                        assertEntry(current);
                        if (presentingMessage) throw conflict('Another manual row is still being presented.');
                        presentingMessage = current;
                        const receipt = await live(index, message, publish);
                        assertEntry(current);
                        current.mutation!.uncertain = false;
                        publication = { ...receipt, redraw, message };
                    } : undefined,
                    stageMessageVariables(effects) {
                        // Worker effects are JSON snapshots cloned into the worker port's realm.
                        // Rehydrate only dirty maps before the same-realm transport checks.
                        const workerMap = (value: unknown) => value && Object.getPrototypeOf(value) !== Object.prototype ? JSON.parse(JSON.stringify(value)) : value;
                        if (effects.globalDirty) {
                            const globals = readGlobalMacros(session).variables;
                            if (crypto.createHash('sha256').update(JSON.stringify(globals)).digest('hex') !== effects.originalGlobalDigest) throw conflict('Global variables changed during message preparation.');
                            stageVariables(task, true, workerMap(effects.globals));
                        }
                        if (effects.localDirty) stageVariables(task, false, workerMap(effects.metadata.variables));
                    },
                    async flushMessagePreparation() {
                        assertEntry(current);
                        if (!temporary) assertChatIdle(session.handle, selection.groupId ?? selection.characterId!, selection.chatId!, session.directories, selection.groupId ? 'group' : 'character');
                        await flushDiagnostics(current, task, true);
                        await checkpoint(current);
                    },
                    async emit(event, args) {
                        const expected = type === 'assistant' ? event_types.MESSAGE_RECEIVED : event_types.MESSAGE_SENT;
                        if (event !== expected || !publication && !current.mutation!.retired) throw invalid('Publication can emit only its saved message event.');
                        args[0] = Math.trunc(Number(args[0]));
                        if (publication) {
                            await enqueue(current, task, () => ({ kind: 'event', event, args: encode(current, args), manualMessage: publication }));
                            const rendered = type === 'assistant' ? event_types.CHARACTER_MESSAGE_RENDERED : event_types.USER_MESSAGE_RENDERED;
                            await enqueue(current, task, () => ({ kind: 'event', event: rendered, args: encode(current, args), manualRevision: publication!.revision }));
                        } else await enqueue(current, task, () => ({ kind: 'event', event, args: encode(current, args), afterPublication: true }), true);
                        assertEntry(current);
                    },
                }, type, snapshot.text, snapshot.options.ask === 'true' ? { ask: true } : snapshot.options, substitute, current.controller.signal);
                return saved ?? null;
            }
            if (operation === 'messages.reroll-pick') {
                if (temporary ? !options.withPickSeed : !(selection.characterId || selection.groupId) || !selection.chatId) throw conflict('Pick seeds require the approved conversation.');
                const { input } = JSON.parse(encoded) as { input: string };
                if (!options.withPickSeed) return String(rerollNativeChatPick(host(current, true), input));
                const receipt = await options.withPickSeed(() => {
                    assertEntry(current);
                    return rerollNativeChatPick(host(current, true, true), input);
                });
                assertEntry(current);
                current.mutation!.uncertain = false;
                return receipt;
            }
            if (operation === 'messages.narrator-name') {
                if (temporary ? !options.withNarratorName : !(selection.characterId || selection.groupId) || !selection.chatId) throw conflict('Narrator names require the approved conversation.');
                const snapshot = JSON.parse(encoded) as BrowserNarratorName;
                if (!options.withNarratorName) return setNativeNarratorName(host(current, true), snapshot.name);
                const receipt = await options.withNarratorName(snapshot.name || 'System', () => {
                    assertEntry(current);
                    setNativeNarratorName(host(current, true, true), snapshot.name);
                });
                assertEntry(current);
                current.mutation!.uncertain = false;
                return receipt;
            }
            if (operation === 'reasoning.mutate') {
                const snapshot = JSON.parse(encoded) as BrowserReasoningMutation;
                if (snapshot.action === 'template') return selectNativeSlashReasoningTemplate(host(current, true), snapshot.name, true);
                const live = options.withReasoning;
                if (!live) return setNativeSlashReasoning(host(current, true), snapshot.at, snapshot.value);
                let receipt: { index: number; value: string; revision: string } | undefined;
                await setNativeSlashReasoning(host(current, true, true), snapshot.at, snapshot.value, async (index, value, publish) => {
                    if (presentingMessage) throw conflict('A saved chat update is still being presented.');
                    presentingMessage = current;
                    const { revision } = await live(index, value, publish);
                    assertEntry(current);
                    current.mutation!.uncertain = false;
                    receipt = { index, value, revision };
                });
                return receipt ?? '';
            }
            if (operation === 'presets.mutate') {
                const snapshot = JSON.parse(encoded) as BrowserPresetMutation;
                if (snapshot.action === 'update-list-source') {
                    const { invocationId: _invocationId, action: _action, ...input } = snapshot;
                    try {
                        const result = await updateNativeHelperSourcePresetList(host(current, true, true), input);
                        current.mutation!.retired = true;
                        current.mutation!.uncertain = false;
                        return result;
                    }
                    catch (error) { if (current.mutation!.effects) current.mutation!.uncertain = true; throw error; }
                    finally { if (current.mutation!.effects) retireMutation(current); }
                }
                if (snapshot.action === 'rename-source') {
                    const { invocationId: _invocationId, action: _action, ...input } = snapshot;
                    try {
                        const result = await renameNativeHelperSourcePreset(host(current, true, true), input);
                        current.mutation!.retired = true;
                        current.mutation!.uncertain = false;
                        return result;
                    }
                    catch (error) { if (current.mutation!.effects) current.mutation!.uncertain = true; throw error; }
                    finally { if (current.mutation!.effects) retireMutation(current); }
                }
                if (snapshot.action === 'delete-source') {
                    const { invocationId: _invocationId, action: _action, ...input } = snapshot;
                    try {
                        const result = await deleteNativeHelperSourcePreset(host(current, true, true), input);
                        current.mutation!.retired = true;
                        current.mutation!.uncertain = false;
                        return result;
                    }
                    catch (error) { if (current.mutation!.effects) current.mutation!.uncertain = true; throw error; }
                    finally { if (current.mutation!.effects) retireMutation(current); }
                }
                if (snapshot.action === 'save-source') {
                    try {
                        const result = await saveAndLoadNativeHelperSourcePreset(host(current, true, true), snapshot);
                        // A later cancellation/flush failure still leaves the source file saved.
                        current.mutation!.uncertain = true;
                        return result;
                    }
                    catch (error) { if (current.mutation!.effects) current.mutation!.uncertain = true; throw error; }
                    finally { if (current.mutation!.effects) retireMutation(current); }
                }
                const resources = createNativeResourceApi(host(current));
                if (snapshot.action === 'import-raw') {
                    try { return await (resources.importRawPreset as (name: string, content: string) => Promise<boolean>)(snapshot.name, snapshot.content!); }
                    finally { if (current.mutation!.effects) retireMutation(current); }
                }
                return snapshot.action === 'delete'
                    ? (resources.deletePreset as (name: string) => Promise<boolean>)(snapshot.name)
                    : snapshot.action === 'rename'
                        ? (resources.renamePreset as (name: string, newName: string) => Promise<boolean>)(snapshot.name, snapshot.newName!)
                        : (resources.loadPreset as (name: string) => Promise<boolean>)(snapshot.name);
            }
            const snapshot = JSON.parse(encoded) as BrowserSlashStart;
            if (snapshot.controllerState?.paused) current.nativeController.pause(snapshot.controllerState.reason);
            current.registry = registry(current, snapshot.commands);
            if (snapshot.debugState) {
                const debug = Object.assign(new SlashCommandDebugController(), snapshot.debugState);
                current.debugController = debug;
                current.executorIds = new WeakMap();
                debug.onBreakPoint = async () => {
                    const { task } = context();
                    const result = await enqueue(current, task, () => ({ kind: 'debugger' }));
                    if (typeof result !== 'boolean') throw invalid('Debugger continuation must return a boolean.');
                    await checkpoint(current);
                    return result;
                };
            }
            const result = await executeNativeSlash(snapshot.command, {
                registry: current.registry, signal: current.controller.signal, abortController: current.nativeController,
                assertActive: () => assertEntry(current), parserFlags: snapshot.parserFlags,
                callbackTimeoutMs: command => (command.name === 'autobg' && options.allowGeneration || Object.hasOwn(SOURCE_GENERATION_WAIT_COMMANDS, command.name) && snapshot.commands.some(value => value.names.includes(command.name))) ? 600000 : undefined,
                scope: snapshot.initialScope ? current.scopes.get(snapshot.initialScope.root) : undefined,
                source: Object.hasOwn(snapshot, 'source') ? sourceLabel(snapshot.source) : null,
                handleParserErrors: snapshot.handleParserErrors, handleExecutionErrors: snapshot.handleExecutionErrors,
                debugController: current.debugController,
                onHandledError: async (type, error) => {
                    assertEntry(current);
                    diagnostic(task, error instanceof Error ? error.message : String(error), errorDiagnostic(type, error));
                    await flushDiagnostics(current, task);
                    await checkpoint(current);
                },
                onProgress: (done, total) => {
                    // A single fixed-size snapshot fits the invocation's reserved headroom. Retained
                    // or nested member execution must never update the completed root's telemetry.
                    if (task.settled || execution.getStore()?.task !== task) return;
                    if (current.progress) {
                        current.progress.sequence++; current.progress.done = done; current.progress.total = total;
                    } else current.progress = { sequence: 1, done, total };
                },
                substitute: async value => { const { task } = context(); const result = substitute(value); await flush(current, task); await checkpoint(current); return result; },
                limits: { maxInputLength: 262144, maxOutputLength: MAX_BROWSER_SLASH_RESPONSE_BYTES / 2, timeoutMs: 30000, maxDepth: 64, maxOperations: 10000 },
            });
            if (result.errorMessage !== undefined) result.errorMessage = redactProviderText(result.errorMessage);
            return result;
        }, true);
        return pending;
    }
    function observation<T extends object>(entry: Invocation, taskId: string, value: T): T & { progress?: Progress } {
        // Telemetry is ephemeral observation data, never part of callback transports or durable receipts.
        return taskId || !entry.progress ? value : { ...value, progress: { ...entry.progress } };
    }
    function observe(entry: Invocation, taskId: string): unknown {
        const task = entry.tasks.get(taskId);
        if (!task) throw new ApiError(404, 'not_found', 'Unknown nested browser Slash task.');
        const value = task.terminal ?? task.callbacks[0]?.transport;
        return observation(entry, taskId, value ? read(value) as Record<string, unknown> : pending);
    }
    function member(raw: Record<string, unknown>): unknown {
        keys(raw, ['invocationId', 'callId', 'method', 'target', 'args', 'revision', 'scopes', 'closures', 'breakControllers', 'settingsToUpdate', 'debugState']);
        if (Object.hasOwn(raw, 'settingsToUpdate') && raw.method !== 'preset.save') throw invalid('Only preset.save carries the mutable preset controls.');
        const entry = find(raw.invocationId), callId = identifier(raw.callId, 'callId');
        if (!['closure.execute', 'closure.substituteParams', 'executeSubcommand', 'preset.save'].includes(String(raw.method)) || !Array.isArray(raw.args) || raw.args.length > (raw.method === 'preset.save' ? 3 : 2)) throw invalid('Invalid browser Slash member call.');
        identifier(raw.target, 'member target');
        const encoded = json(raw, MAX_BROWSER_SLASH_ARGUMENT_BYTES);
        const previous = entry.tasks.get(callId);
        if (retiredMutation && !previous) throw new ApiError(409, 'conflict', 'Native publication retired this browser owner. Fresh source review is required.', { details: { requiresReview: true } });
        if (!previous && (entry.tasks.size >= MAX_BROWSER_SLASH_TASKS || [...entry.tasks.values()].filter(task => !task.settled).length >= MAX_PENDING)) throw invalid('Slash nested task budget exceeded.');
        if (!previous && retainedBytes + Buffer.byteLength(encoded) + HEADROOM > MAX_BROWSER_SLASH_RETAINED_BYTES) throw invalid('Slash nested task retained byte budget exceeded.');
        const liveTasks = [...entry.tasks.values()].filter(task => !task.settled);
        const retained = entry.settled && !entry.cancelled && !entry.mutation?.retired && !entry.nativeController.signal.aborted && raw.method === 'closure.execute';
        if (!previous && retained && active >= MAX_BROWSER_SLASH_ACTIVE) throw invalid('Browser Slash admission budget is full.');
        if (!previous && !entry.settled && !entry.cancelled && !liveTasks.at(-1)?.callbacks.length) throw conflict('Concurrent Slash member calls require a pending deepest callback. Await the current call before starting another.');
        const requestId = `slash:call:${entry.id}:${callId}`;
        const admitted = admitBrowserExecutionOperation(session, identity, { requestId, operation: 'slash.call', args: raw });
        if (previous) return observe(entry, callId);
        reserve(Buffer.byteLength(encoded) + HEADROOM);
        const task: Task = { id: callId, requestId, callbacks: [], settled: false };
        entry.tasks.set(callId, task);
        if (!admitted.dispatchAuthorized) { restored(task, admitted); return read(task.terminal!); }
        if (entry.cancelled || entry.settled && !retained) {
            finish(task, { state: 'error', error: { code: 'conflict', message: 'This invocation no longer accepts nested calls.', retryable: false } }); durable(task); return read(task.terminal!);
        }
        // Only a fresh durable member admission can execute a retained closure. The root receipt stays immutable.
        if (retained) { entry.settled = false; active++; }
        task.work = launch(entry, task, async () => {
            const args = JSON.parse(encoded) as Record<string, unknown>;
            if (entry.debugController || Object.hasOwn(args, 'debugState')) applyDebuggerReceipt(entry, args.debugState);
            try { mergeGraph(entry, args); }
            catch (error) { stop(entry, 'A nested Slash call supplied an invalid or stale graph.'); throw error; }
            const values = (args.args as Value[]).map(value => decode(entry, value));
            if (args.method === 'preset.save') {
                const capability = entry.presetSaves.get(args.target as string);
                if (!capability) throw conflict('The preset save capability is unknown or closed.');
                return capability.invoke(values, args.settingsToUpdate);
            }
            if (args.method === 'executeSubcommand') {
                const callback = entry.contexts.get(args.target as string);
                if (!callback || values[1] !== undefined && !(values[1] instanceof SlashCommandScope)) throw invalid('Unknown subcommand context or scope.');
                return callback._executeSubcommand(text(values[0], 'subcommand'), values[1] as SlashCommandScope | undefined);
            }
            const closure = entry.closures.get(args.target as string);
            if (!closure) throw invalid('Closure does not belong to this invocation.');
            if (args.method === 'closure.execute') {
                if (values.length) throw invalid('Native closure.execute accepts no arguments.');
                return retained ? closure.executeFresh() : closure.execute();
            }
            if (values[1] !== undefined && !(values[1] instanceof SlashCommandScope)) throw invalid('substituteParams requires a native scope.');
            return closure.substituteParams(text(values[0], 'substitution'), values[1] as SlashCommandScope | undefined);
        }, retained);
        return pending;
    }
    async function control(raw: Record<string, unknown>): Promise<{ sequence: number; paused: boolean }> {
        keys(raw, ['invocationId', 'sequence', 'action', 'reason']);
        if (!Number.isSafeInteger(raw.sequence) || (raw.sequence as number) < 1 || (raw.sequence as number) > 10000) throw invalid('Slash control sequence must be an integer from 1 to 10000.');
        if (raw.action !== 'pause' && raw.action !== 'continue') throw invalid('Slash control action must be pause or continue.');
        const reason = text(raw.reason, 'Slash control reason', 4096);
        const entry = find(raw.invocationId), sequence = raw.sequence as number, action = raw.action;
        await checkpoint(entry);
        if (entry.nativeController.signal.aborted || entry.deadline === undefined || Date.now() >= entry.deadline) throw conflict('This browser Slash controller stopped or expired.');
        const previous = entry.control;
        if (previous?.sequence === sequence) {
            if (previous.action !== action || previous.reason !== reason) throw conflict('Slash control sequence already has a different payload.');
            return { sequence, paused: previous.paused };
        }
        if (sequence !== (previous?.sequence ?? 0) + 1) throw conflict('Slash control sequence is stale or out of order.');
        // Retain one bounded receipt, not a per-transition ledger or native operation admission.
        const bytes = Buffer.byteLength(reason) + 128;
        reserve(bytes - (previous?.bytes ?? 0));
        entry.nativeController[action](reason);
        const paused = action === 'pause';
        entry.control = { sequence, action, reason, paused, bytes };
        return { sequence, paused };
    }
    function acknowledge(raw: Record<string, unknown>): unknown {
        keys(raw, ['invocationId', 'callbackId', 'result', 'error', 'revision', 'scopes', 'closures', 'breakControllers', 'settingsToUpdate', 'debugState']);
        const entry = find(raw.invocationId), id = identifier(raw.callbackId, 'callbackId');
        const callbackError = raw.error === undefined ? undefined : requireObject(raw.error, 'callback error');
        if (callbackError) {
            keys(callbackError, ['message', 'presetListener']); text(callbackError.message, 'callback error', 4096);
            if (Object.hasOwn(callbackError, 'presetListener') && callbackError.presetListener !== true) throw invalid('Invalid preset listener failure marker.');
            if (Object.hasOwn(raw, 'result') && callbackError.presetListener !== true) throw invalid('A Slash callback cannot both return and fail.');
        }
        const encoded = json(raw, MAX_BROWSER_SLASH_ARGUMENT_BYTES), fingerprint = hash(encoded);
        const previous = entry.acknowledgements.get(id);
        if (previous) { if (previous.fingerprint !== fingerprint) throw conflict('Slash callback already has a different permanent acknowledgement.'); return { acknowledged: true, revision: previous.revision }; }
        const task = [...entry.tasks.values()].find(item => item.callbacks[0]?.id === id);
        if (!task || entry.settled || entry.cancelled) throw conflict('No pending Slash callback matches this acknowledgement.');
        if ([...entry.tasks.values()].filter(item => !item.settled).at(-1) !== task) throw conflict('A parent Slash callback cannot acknowledge before its nested task finishes.');
        if (retainedBytes + 128 > MAX_BROWSER_SLASH_RETAINED_BYTES) throw invalid('Slash acknowledgement retained byte budget exceeded.');
        if (callbackError?.presetListener === true) {
            const pending = read(task.callbacks[0].transport) as Record<string, unknown>;
            if (!Object.hasOwn(raw, 'result') || pending.kind !== 'event' || pending.event !== event_types.OAI_PRESET_CHANGED_BEFORE) throw invalid('Only a preset BEFORE listener failure may include its final argument array.');
        }
        const requestId = `slash:ack:${entry.id}:${id}`;
        const admitted = admitBrowserExecutionOperation(session, identity, { requestId, operation: 'slash.ack', args: raw });
        if (!admitted.dispatchAuthorized) throw conflict('This callback acknowledgement was already admitted. Its outcome cannot be replayed.');
        assertEntry(entry);
        let value: unknown;
        try {
            mergeGraph(entry, raw);
            value = Object.hasOwn(raw, 'result') ? decode(entry, raw.result) : undefined;
            const pendingCallback = read(task.callbacks[0].transport) as Record<string, unknown>;
            if (pendingCallback.kind === 'debugger' && raw.error === undefined && typeof value !== 'boolean') throw invalid('Debugger continuation must return a boolean.');
            if (raw.error === undefined && (entry.debugController || Object.hasOwn(raw, 'debugState'))) debuggerReceipt(entry, raw.debugState);
            if (pendingCallback.kind === 'composer' && pendingCallback.action === 'send' && raw.error === undefined) {
                const receipt = requireObject(value, 'Source composer send acknowledgement');
                // This receipt only completes the QR adapter. It grants no dispatch
                // authority: sourceOrdinary requires its own trusted-parent consent.
                if (!(receipt.handled === true || receipt.sent === false) || Object.keys(receipt).length !== 1) throw conflict('A source acknowledgement cannot authorize message sending.');
            }
            if (Object.hasOwn(raw, 'settingsToUpdate')) {
                if (![...entry.presetSaves.values()].some(capability => capability.context === id)) throw invalid('Only preset-before acknowledgements carry the mutable preset controls.');
                presetControls.reconcilePublic(raw.settingsToUpdate);
            }
            finishBrowserExecutionOperation(session, identity, { requestId, result: { acknowledged: true, revision: entry.revision } });
            if (raw.error === undefined && entry.debugController) applyDebuggerReceipt(entry, raw.debugState);
        } catch (error) { stop(entry, 'Slash acknowledgement could not be confirmed.'); throw error; }
        reserve(128);
        entry.acknowledgements.set(id, { fingerprint, revision: entry.revision });
        const callback = task.callbacks.shift()!; retainedBytes -= callback.transport.bytes;
        closePresetSaves(entry, id);
        if (callbackError) {
            const message = `Browser Slash callback failed: ${redactProviderText(callbackError.message)}`;
            callback.reject(callbackError.presetListener === true ? new NativeHelperPresetListenerError(message, value) : conflict(message));
        } else callback.resolve(value);
        return { acknowledged: true, revision: entry.revision };
    }
    function observeFailure(invocationId: unknown, taskId = ''): { state: 'error'; requiresReview?: true; error: Failure; progress?: Progress } | undefined {
        const entry = typeof invocationId === 'string' ? invocations.get(invocationId) : undefined;
        const failure = entry?.unknownFailure;
        return entry && failure ? observation(entry, taskId, { state: 'error' as const, ...(failure.requiresReview ? { requiresReview: true as const } : {}), error: { ...failure } }) : undefined;
    }
    async function dispatch(operation: string, value: unknown): Promise<unknown> {
        const args = requireObject(value, 'Browser Slash arguments');
        if (operation === 'slash.poll' || operation === 'slash.cancel') {
            // Observation/cancellation cannot run DSL, a browser callback, or a write. Review fences must
            // remain observable long enough for the trusted parent to deliver requiresReview and destroy.
            if (operation === 'slash.poll') {
                keys(args, ['invocationId', 'taskId']);
                assertBrowserExecutionOwner(session, identity, 'data');
                const taskId = args.taskId === undefined ? '' : identifier(args.taskId, 'taskId');
                const failure = observeFailure(identifier(args.invocationId, 'invocationId'), taskId);
                if (failure) return failure;
                const entry = find(args.invocationId);
                const task = entry.tasks.get(taskId);
                if (!task) throw new ApiError(404, 'not_found', 'Unknown nested browser Slash task.');
                if (!task.terminal && (disposed || signal.aborted || entry.cancelled)) {
                    const needsReview = Boolean(entry.reviewFailure || entry.mutation?.effects);
                    return observation(entry, taskId, { state: 'error', error: entry.unknownFailure ?? entry.reviewFailure ?? { code: entry.mutation?.uncertain ? 'unknown' : 'conflict', message: 'Slash execution stopped. Its admitted effects cannot be replayed.', retryable: false, ...(needsReview ? { requiresReview: true } : {}) }, ...(needsReview ? { requiresReview: true } : {}) });
                }
                // Only the first successful root poll can request a handoff. Durable
                // receipts, duplicate starts and restored invocations are observation only.
                if (!taskId && task.terminal && entry.reviewTarget && entry.settled && !entry.cancelled && !disposed && !signal.aborted) {
                    const target = entry.reviewTarget;
                    entry.reviewTarget = undefined;
                    return { ...observation(entry, taskId, read(task.terminal) as Record<string, unknown>), reviewTarget: target };
                }
                return observe(entry, taskId);
            }
            assertBrowserExecutionOwner(session, identity, 'data');
            keys(args, ['invocationId']);
            const entry = find(args.invocationId), stopped = !entry.cancelled && !entry.settled;
            if (stopped) stop(entry, 'Slash execution cancelled by its browser owner.');
            return { stopped };
        }
        assertActive();
        if (operation === 'tags.import.preview') {
            const encoded = json(args, MAX_BROWSER_SLASH_ARGUMENT_BYTES);
            keys(args, ['name', 'mode']);
            if (Object.hasOwn(args, 'name')) text(args.name, 'tag entity name');
            if (Object.hasOwn(args, 'mode')) text(args.mode, 'tag import mode', 32);
            if (retiredMutation) throw conflict('Native publication retired this browser owner. Fresh source review is required.');
            await options.checkPlan?.();
            assertActive();
            const snapshot = JSON.parse(encoded) as { name?: string; mode?: string };
            const preview = await previewNativeTagImport({
                session: () => session, request, selection: () => ({ ...selection }), assertActive,
                emit: async () => { throw invalid('Tag import preview cannot emit events.'); },
                diagnostic: () => { assertActive(); },
                applyMacroLike: () => { throw invalid('Tag import arguments are already expanded by the source parser.'); },
            }, snapshot.name, snapshot.mode);
            assertActive();
            if (retiredMutation) throw conflict('Native publication retired this browser owner. Fresh source review is required.');
            return JSON.parse(json(preview, 16 * 1024 * 1024));
        }
        if (operation === 'messages.file.delete') assertBrowserExecutionOwner(session, identity, 'files');
        if (Object.hasOwn(invocationArguments, operation)) return start(args, operation as keyof typeof invocationArguments);
        if (operation === 'slash.call') return member(args);
        if (operation === 'slash.ack') return acknowledge(args);
        if (operation === 'slash.control') return control(args);
        throw new ApiError(422, 'unsupported', 'Unknown browser Slash operation.');
    }
    function dispose(): void {
        if (disposed) return;
        disposed = true; signal.removeEventListener('abort', dispose);
        for (const entry of invocations.values()) stop(entry, 'The browser Slash realm was destroyed or revoked.');
    }
    signal.addEventListener('abort', dispose, { once: true });
    if (signal.aborted) dispose();
    return { dispatch, observeFailure, isRetired: () => retiredMutation !== undefined, dispose };
}
