import type { SourcePresetManagerDeletion, SourcePresetManagerRename, SourcePresetManagerListUpdate } from './presets.js';
import type { NativeTagImportDecision } from './slash-tag-import.js';
import type { SourceMediaAttachment, SourceTextAttachment } from './source-text-attachments.js';

/** JSON-only, owner-bound transport for native STScript and browser callbacks. */
export const BROWSER_SLASH_MARKER = '__browserSlash' as const;
export type BrowserSlashValue = null | boolean | number | string | BrowserSlashValue[] | { [key: string]: BrowserSlashValue };
export type BrowserSlashScopeSnapshot = {
    id: string;
    parent: string | null;
    variables: Record<string, BrowserSlashValue>;
    variableNames: string[];
    macros: Record<string, BrowserSlashValue>;
    /** Own pipe, not the inherited effective value. Undefined uses the tagged codec. */
    pipe: BrowserSlashValue;
};
export type BrowserSlashClosureSnapshot = {
    id: string;
    scope: string;
    executeNow: boolean;
    argumentList: BrowserSlashValue;
    providedArgumentList: BrowserSlashValue;
    rawText: string;
    fullText: string;
    /** Native parsed-body count; descriptive only, never an instruction to alter that body. */
    commandCount?: number;
    /** Execution label only; undefined uses the ordinary tagged value codec. */
    source?: BrowserSlashValue;
    /** Shared controller handle; null unbinds and an omitted field leaves the binding unchanged. */
    breakController?: string | null;
    /** Browser getCopy allocates a local id with copyOf referencing a known closure. */
    copyOf?: string;
    /** Synchronous _parseClosure creates a descriptor; native parsing happens on the first async call. */
    sourceText?: string;
    context?: string;
};
export type BrowserSlashGraph = {
    revision: number;
    scopes: BrowserSlashScopeSnapshot[];
    closures: BrowserSlashClosureSnapshot[];
    /** Sparse incoming graphs may omit this table; emitted graphs include all retained controllers. */
    breakControllers?: Array<{ id: string; isBreak: boolean }>;
};
/** References are {__browserSlash:'scope'|'closure'|'breakController',id}; undefined is {__browserSlash:'undefined'}.
 * Nonfinite numbers use {__browserSlash:'number',value:'NaN'|'Infinity'|'-Infinity'}.
 * Callback-only capabilities: {__browserSlash:'abortController',aborted,reason,isQuiet,paused},
 * {__browserSlash:'function',method:'executeSubcommand'|'parseClosure',context:callbackId}.
 * The one reviewed native function is {__browserSlash:'function',method:'preset.save',id,context:callbackId};
 * it is callable only while its originating preset-before callback is pending. No arbitrary native RPC exists.
 * Ordinary objects containing the marker are escaped as {__browserSlash:'object',entries:[[key,value],...]}.
 * Browser scope methods/getCopy are synchronous and operate on this graph locally. Before every
 * async member call and callback acknowledgement the browser sends its current graph. The native
 * side merges it with revision CAS before execution and returns the updated graph with that task's
 * result. Only the deepest pending callback can start a new nested task; parent ACK waits for child
 * completion. Concurrent calls or locally modified snapshots that race a returning graph fail closed.
 */
export type BrowserSlashCommandSnapshot = {
    commandId: string;
    /** Actual current registry keys; do not reconstruct aliases from stale command.aliases. */
    names: string[];
    name: string;
    rawQuotes?: boolean;
    splitUnnamedArgument?: boolean;
    splitUnnamedArgumentCount?: number;
    namedArgumentList?: Array<{ name: string; acceptsMultiple?: boolean; aliasList?: string[]; typeList?: string[]; isRequired?: boolean }>;
    unnamedArgumentList?: Array<{ acceptsMultiple?: boolean; typeList?: string[]; isRequired?: boolean }>;
};
export type BrowserSlashStart = {
    invocationId: string;
    command: string;
    commands: BrowserSlashCommandSnapshot[];
    /** Closure-free caller graph, adopted only by this fresh invocation; revision must be zero. */
    initialScope?: BrowserSlashGraph & { root: string };
    parserFlags?: Record<number, boolean>;
    /** String, null, or tagged undefined; absent uses the source API's null default. */
    source?: BrowserSlashValue;
    handleParserErrors?: boolean;
    handleExecutionErrors?: boolean;
    /** Initial debugger flags; subsequent controls are revision-bound breakpoint receipts. */
    debugState?: { isStepping: boolean; isSteppingInto: boolean; isSteppingOut: boolean };
    /** Captured before dispatch; applied before the native pipeline's first command. */
    controllerState?: { paused: boolean; reason: string };
};
/** Public source file data with explicit observations; no import coercion or defaults. */
export type BrowserSourcePresetSave = {
    name: string;
    expectedRevision: string | null;
    expectedActiveRevision: string;
    preset: Record<string, unknown>;
};
export type BrowserSourcePresetDeletion = SourcePresetManagerDeletion;
export type BrowserSourcePresetRename = SourcePresetManagerRename;
export type BrowserSourcePresetListUpdate = SourcePresetManagerListUpdate;
/** Native identity mutation shares the Slash invocation namespace and callback transport. */
export type BrowserPresetMutation = { invocationId: string } & (
    | { action: 'load' | 'delete' | 'rename' | 'import-raw'; name: string; newName?: string; content?: string }
    | ({ action: 'save-source' } & BrowserSourcePresetSave)
    | ({ action: 'delete-source' } & BrowserSourcePresetDeletion)
    | ({ action: 'rename-source' } & BrowserSourcePresetRename)
    | ({ action: 'update-list-source' } & BrowserSourcePresetListUpdate)
);
/** Reasoning writes retire the approved transcript/settings plan before more source execution. */
export type BrowserReasoningMutation = { invocationId: string } & (
    | { action: 'set'; at?: string | number | null; value: string }
    | { action: 'template'; name: string }
);
/** Source selector names only; the trusted parent owns matching and settings publication. */
export type BrowserTokenizerSelection = { invocationId: string; name: string };
/** Preformatted source ReturnHelper output or typed browser help. */
export type BrowserSystemMessage = { invocationId: string; text: string; topic?: import('./slash-help.js').HelpTopic };
/** Source narrator publication, distinct from preformatted generic system output. */
export type BrowserNarratorMessage = { invocationId: string; text: string; options: { name?: string; at?: string; compact?: string } };
/** Source comment message with owner-bound publication and exact saved index callback. */
export type BrowserCommentMessage = { invocationId: string; text: string; options: { at?: string; compact?: string } };
export type BrowserManualMessage = {
    invocationId: string;
    text: string;
    attachments?: { files: SourceTextAttachment[]; media: SourceMediaAttachment[] };
    options: { name?: string; avatar?: string; at?: string; compact?: string; ask?: never; messageBias?: string }
        | { ask: 'true'; messageBias?: never; name?: never; avatar?: never; at?: never; compact?: never };
};
/** Source /sysname updates only future narrator metadata for this selected chat. */
export type BrowserNarratorName = { invocationId: string; name: string };
/** Source member mutations retire approval only when the group descriptor changes. */
export type BrowserGroupMemberMutation = { invocationId: string; action: 'enable' | 'disable' | 'up' | 'down' | 'add' | 'remove'; member: string };
/** Tag assignments retire approval only when native settings actually change. */
export type BrowserTagMutation = { invocationId: string; action: 'add' | 'remove'; name?: string; tagName: string };
export type BrowserTagImport = { invocationId: string; name?: string; mode?: string; revision: string; decision: NativeTagImportDecision };
/** Complete detached source row, including opaque callback-owned fields; private managed publication. */
export type BrowserMediaNavigation = { invocationId: string; messageId: number; direction: 'left' | 'right'; message: Record<string, unknown> };
/** Display preference only; the native publisher retains every other selected-row field. */
export type BrowserMediaDisplay = { invocationId: string; messageId: number; display: 'gallery' | 'list' };
/** Source image caption only; the native publisher retains every other selected-row field. */
export type BrowserMediaCaption = { invocationId: string; messageId: number; mediaIndex: number; caption: string };
/** Source-resolved canonical ids; native publication changes only their visibility flag. */
export type BrowserMessageVisibility = { invocationId: string; messageIds: number[]; hidden: boolean };
export type BrowserSenderMutation = { invocationId: string; index: number; field: 'role' | 'name'; value: string };
export type BrowserSenderChange = { field: 'role'; value: string } | { field: 'name'; value: string; force_avatar?: string; original_avatar?: string };
/** Source-confirmed file index in the reviewed message; the server derives the account URL. */
export type BrowserMessageFileRemoval = { invocationId: string; messageId: number; fileIndex: number };
export type BrowserMessageFileRemovalResult = { remaining: number; deleted: boolean; url: string };
/** Source-confirmed media index; native publication changes canonical metadata only. */
export type BrowserMessageMediaUnlink = { invocationId: string; messageId: number; mediaIndex: number; all: boolean };
export type BrowserMessageMediaUnlinkResult = { remaining: number };
export type BrowserSlashCall = BrowserSlashGraph & {
    invocationId: string;
    callId: string;
    method: 'closure.execute' | 'closure.substituteParams' | 'executeSubcommand' | 'preset.save';
    /** Closure id, callbackId for executeSubcommand, or callback-bound preset.save capability id. */
    target: string;
    args: BrowserSlashValue[];
    debugState?: BrowserSlashDebugState;
};
export type BrowserSlashAck = BrowserSlashGraph & {
    invocationId: string;
    callbackId: string;
    /** Native event callbacks return their mutated argument array; only reviewed preset fields are applied. */
    result?: BrowserSlashValue;
    /** Only a preset BEFORE listener failure includes result for validated finally-style application. */
    error?: { message: string; presetListener?: true };
    debugState?: BrowserSlashDebugState;
};
/** Ordered live-controller transitions; only the latest identical payload is observable again. */
export type BrowserSlashControl = { invocationId: string; sequence: number; action: 'pause' | 'continue'; reason: string };
export type BrowserSlashControlResult = { sequence: number; paused: boolean };
/** Source error locations are paired, finite nonnegative zero-based positions; hints are literal,
 * already-redacted text. A message and its optional hint share a 65536-byte UTF-8 budget, without NUL. */
export type BrowserSlashDiagnostic = { type: 'parser' | 'execution'; line?: number; column?: number; hint?: string };
export type BrowserSlashDebugState = { isStepping: boolean; isSteppingInto: boolean; isSteppingOut: boolean; stepStack: boolean[] };
export type BrowserSlashDebugSnapshot = BrowserSlashDebugState & { stack: BrowserSlashValue[]; cmdStack: BrowserSlashValue[]; namedArguments: BrowserSlashValue; unnamedArguments: BrowserSlashValue };
export type BrowserSlashObservation = { progress?: { sequence: number; done: number; total: number }; debug?: BrowserSlashDebugSnapshot } & (
    | { state: 'pending' }
    | ({ state: 'callback'; callbackId: string; taskId?: string; kind: 'command'; commandId: string; args: BrowserSlashValue; value: BrowserSlashValue } & BrowserSlashGraph)
    | ({ state: 'callback'; callbackId: string; taskId?: string; kind: 'event'; event: string; args: BrowserSlashValue } & BrowserSlashGraph)
    | ({ state: 'callback'; callbackId: string; taskId?: string; kind: 'diagnostic'; message: string; diagnostic?: BrowserSlashDiagnostic } & BrowserSlashGraph)
    | ({ state: 'callback'; callbackId: string; taskId?: string; kind: 'debugger' } & BrowserSlashGraph)
    | ({ state: 'callback'; callbackId: string; taskId?: string; kind: 'composer'; composerId: string } & ({ action: 'open' | 'read' } | { action: 'write'; text: string; focus?: boolean }) & BrowserSlashGraph)
    | ({ state: 'done'; result: BrowserSlashValue; requiresReview?: true } & Partial<BrowserSlashGraph>)
    | ({ state: 'error'; requiresReview?: boolean; error: { code: string; message: string; retryable: false; requiresReview?: boolean; details?: unknown; diagnostic?: BrowserSlashDiagnostic } } & Partial<BrowserSlashGraph>));
export const BROWSER_SLASH_OPERATIONS: Record<string, true> = {
    'slash.start': true, 'slash.poll': true, 'slash.ack': true, 'slash.cancel': true, 'slash.call': true, 'slash.control': true,
    'presets.mutate': true,
    'reasoning.mutate': true,
    'tokenizer.select': true,
    'chats.rename': true,
    'messages.system': true,
    'messages.narrator': true,
    'groups.member': true,
    'tags.mutate': true,
    'tags.import.preview': true,
    'tags.import': true,
    'media.navigate': true,
    'media.display': true,
    'media.caption': true,
    'messages.visibility': true,
    'messages.sender': true,
    'messages.truncate': true,
    'messages.file.delete': true,
    'messages.media.unlink': true,
    'messages.comment': true,
    'messages.user': true,
    'messages.assistant': true,
    'messages.narrator-name': true,
    'messages.reroll-pick': true,
};
