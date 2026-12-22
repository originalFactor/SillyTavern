import crypto from 'node:crypto';
import { types as utilTypes } from 'node:util';
import { ApiError, requireSafeId } from './contract.js';
import { readCharacterChatSnapshot } from './chat-snapshot.js';
import { nativeIconCatalog } from './fontawesome-library.js';
import { readGroupChatSnapshot } from './group-management.js';
import { renderNativeMarkdown, sanitizeNativeHtml } from './native-markdown.js';
import { readCharacterSync, type HeadlessSession } from './session.js';
import type { NativeTagImportDecision, NativeTagImportPreview } from './slash-tag-import.js';
import { getGeneration } from './generation-store.js';
import { sourceAttachmentFiles, type SourceTextAttachment } from './source-text-attachments.js';

export type NativeDisplaySelection = { kind: 'character' | 'group'; id: string; chatId: string };
export type NativeDisplayNode = { nodeId: string; index: number; messageId: number };
export type NativeDisplayView = { epoch: string; revision: string; headerPresent: boolean; nodes: NativeDisplayNode[] };
export type NativeDisplaySurfaceHandle = { surfaceId: string; epoch: string };
export type NativeDisplayNodeHandle = NativeDisplaySurfaceHandle & { nodeId: string };
export type NativeDisplayDialogOptions = {
    scroll: boolean;
    large: boolean;
    wide: boolean;
    wider: boolean;
    transparent: boolean;
    okButton: string;
    cancelButton?: string;
    tooltip?: string;
    header?: string;
};
export type NativeDisplayButtonLabel = { text: string; icon?: string; tooltip?: string };
export type NativeDisplayButtonsOptions = { multiple: boolean; labels: NativeDisplayButtonLabel[] };
export type NativeDisplayInputOptions = {
    defaultValue: string;
    rows: number;
    wide: boolean;
    large: boolean;
    okButton: string;
    placeholder: string;
    tooltip: string;
    submitOnEnter: boolean;
};
export type NativeDisplayCommand = {
    id: string;
    action: 'query' | 'readText' | 'writeText' | 'copyText' | 'readClipboard' | 'readInput' | 'takeSourceInput' | 'togglePanels' | 'showChatManager' | 'renderPromptManager' | 'previewPromptManager' | 'addOneMessage' | 'reloadWorldInfoEditor' | 'setReasoningVisibility' | 'showEmptyGroup' | 'writeInput' | 'sendInput' | 'setSendButtonsEnabled' | 'setSwipeButtonsEnabled' | 'refresh' | 'revealMessage' | 'showPopup' | 'showToast' | 'showDialog' | 'showButtons' | 'showIconPicker' | 'showInput' | 'showTagImport' | 'showCharacter';
    epoch: string;
    revision: string;
    messageId?: number;
    reasoning?: { mode: 'expand' | 'collapse' | 'toggle'; start: number; end: number };
    editor?: { file: string; loadIfNotSelected: boolean };
    message?: { name: string; mes: string; isUser: boolean; isSystem: boolean; swipe: boolean; scroll: boolean; forceId?: number; insertAfter?: number; insertBefore?: number };
    history?: 'keep' | 'top';
    print?: { limit: number; scroll: 'none' | 'start' | 'end' };
    scroll?: { align: 'start' | 'end'; waitForFrame: boolean };
    nodeId?: string;
    text?: string;
    generationType?: 'normal' | 'continue';
    enabled?: boolean;
    controlId?: string;
    hideCounters?: boolean;
    generationId?: string;
    focus?: boolean;
    format?: 'text' | 'markdown';
    title?: string;
    severity?: 'info' | 'success' | 'warning' | 'error';
    details?: { title: string; text: string };
    persistent?: boolean;
    loader?: { mode: 'stoppable' | 'static' | 'none'; blocking: boolean; stopTooltip: string };
    echo?: { timeout: number; extendedTimeout: number; preventDuplicates: boolean; awaitDismissal: boolean; clickable?: true; html?: true; color?: string; cssClass?: string };
    dialog?: NativeDisplayDialogOptions;
    buttons?: NativeDisplayButtonsOptions;
    icons?: readonly (readonly string[])[];
    input?: NativeDisplayInputOptions;
    tagImport?: NativeTagImportPreview;
    characterId?: string;
    character?: { avatar: string; name: string; card: string };
    html?: string;
    headerHtml?: string;
};
export type NativeDisplaySendResult = { sent: false } | { sent: true; requestId: string };
export type NativeDisplayResult = { input: string; files?: SourceTextAttachment[] } | { nodes: NativeDisplayNode[] } | { text: string } | { written: true } | { copied: true } | { read: false } | { read: true; text: string } | NativeDisplaySendResult | { refreshed: true } | { revealed: true } | { closed: true; clicked?: boolean } | { applied: true } | { matched: boolean } | { shown: true } | { choice: 0 | 1 | null; closed: true } | { closed: true; selection: number[] | null } | { closed: true; value: string | null } | { closed: true; tagImport: NativeTagImportDecision | null };
export type NativeDisplayCommandResponse = { surfaceId: string; commandId: string; view: NativeDisplayView; result: NativeDisplayResult };
export type NativeDisplayRegistration = { surfaceId: string; selection: NativeDisplaySelection; expiresAt: number; pollIntervalMs: 500 };
export type NativeDisplayStatus = { connected: false } | { connected: true; handle: NativeDisplaySurfaceHandle; selection: NativeDisplaySelection; expiresAt: number; view: NativeDisplayView };
type NativeDisplayPoll = { surfaceId: string; expiresAt: number; commands: NativeDisplayCommand[]; dialogCommandId?: string; retiredCommandIds?: string[] };
type DataObject = Record<string, unknown>;
type Snapshot = { revision: string; headerPresent: boolean; messages: Record<string, unknown>[] };
type Admission = {
    requestId: string;
    fingerprint: string;
    promise: Promise<NativeDisplayCommandResponse>;
    resolve: (response: NativeDisplayCommandResponse) => void;
    reject: (error: ApiError) => void;
    settled: boolean;
    pending?: boolean;
    command: NativeDisplayCommand;
    assertActive: () => void;
    stopLoader?: () => void;
    echoClick?: { assertActive: () => void; run: () => void };
    issued: NativeDisplayNode[];
    delivered: boolean;
    timer?: NodeJS.Timeout;
    signal?: AbortSignal;
    abort?: () => void;
};
type Receipt = { commandId: string; fingerprint: string; command: NativeDisplayCommand; issued: NativeDisplayNode[] };
type Lease = {
    key: string;
    surfaceId: string;
    selection: NativeDisplaySelection;
    view: NativeDisplayView;
    expiresAt: number;
    connected: boolean;
    admissions: Map<string, Admission>;
    pending: Admission[];
    receipts: Receipt[];
    notifications: Map<string, { assertActive: () => void; epoch: string; expiresAt: number; stopLoader?: () => void; clickEcho?: () => void }>;
    controls: Map<string, { commandId: string; assertActive: () => void; epoch: string; hideCounters?: boolean }>;
    retiredCommandIds: Set<string>;
};

const LEASE_MS = 10_000;
const COMMAND_TIMEOUT_MS = 8_000;
const POPUP_TIMEOUT_MS = 5 * 60_000;
const MAX_PENDING = 16;
const MAX_RECEIPTS = 64;
const MAX_ADMISSIONS = 256;
const MAX_ACCOUNTS = 256;
const MAX_NODES = 500;
const MAX_TEXT = 65_536;
const MAX_HTML = 262_144;
const MAX_ERROR = 512;
const MAX_INPUT_BYTES = 1_048_576;
const MAX_TAG_IMPORT_CANDIDATES = 100;
const MAX_TAG_IMPORT_BYTES = 16 * 1024 * 1024;

function isPlainObject(value: object): boolean {
    if (utilTypes.isProxy(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype === null) return true;
    if (utilTypes.isProxy(prototype) || Object.getPrototypeOf(prototype) !== null) return false;
    const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
    return typeof constructor === 'function' && !utilTypes.isProxy(constructor)
        && Object.getOwnPropertyDescriptor(constructor, 'name')?.value === 'Object';
}

function boundedJson(value: unknown, label: string) {
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_INPUT_BYTES) validation(`${label} exceeds its size limit.`);
}
const leases = new Map<string, Lease>();
let registrationEpoch = 0;

function validation(message: string): never { throw new ApiError(400, 'validation', message); }
function conflict(message: string): never { throw new ApiError(409, 'conflict', message); }
function isObject(value: unknown): value is object { return value !== null && typeof value === 'object' && !Array.isArray(value); }

/** Copy only own data properties so VM callers cannot run getters during admission. */
function objectFields(value: unknown, allowed: readonly string[], label: string, required: readonly string[] = []): DataObject {
    if (utilTypes.isProxy(value)) validation(`${label} cannot be a proxy.`);
    if (!isObject(value)) validation(`${label} must be a JSON object.`);
    let descriptors: PropertyDescriptorMap;
    let keys: (string | symbol)[];
    try {
        descriptors = Object.getOwnPropertyDescriptors(value);
        keys = Reflect.ownKeys(descriptors);
    } catch {
        validation(`${label} must be a plain JSON object.`);
    }
    if (!isPlainObject(value)) validation(`${label} must be a plain JSON object.`);
    const result: DataObject = Object.create(null);
    for (const key of keys) {
        if (typeof key !== 'string' || !allowed.includes(key)) validation(`${label} contains an unknown field.`);
        const descriptor = descriptors[key];
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) validation(`${label} cannot contain accessors.`);
        result[key] = descriptor.value;
    }
    for (const key of required) if (!Object.hasOwn(result, key)) validation(`${label}.${key} is required.`);
    return result;
}

function arrayValues(value: unknown, max: number, label: string): unknown[] {
    if (utilTypes.isProxy(value)) validation(`${label} cannot be a proxy.`);
    if (!Array.isArray(value)) validation(`${label} must be an array.`);
    let descriptors: Record<string, PropertyDescriptor>;
    let keys: (string | symbol)[];
    try {
        descriptors = Object.getOwnPropertyDescriptors(value);
        keys = Reflect.ownKeys(descriptors);
    } catch {
        validation(`${label} must be a plain JSON array.`);
    }
    const length = descriptors.length?.value;
    if (!descriptors.length || !Object.hasOwn(descriptors.length, 'value') || !Number.isSafeInteger(length) || length < 0 || length > max) validation(`${label} exceeds its item limit.`);
    if (keys.length !== length + 1 || keys.some(key => key !== 'length' && (typeof key !== 'string' || !/^(0|[1-9]\d*)$/u.test(key) || Number(key) >= length))) validation(`${label} must be a dense JSON array.`);
    const result: unknown[] = [];
    for (let index = 0; index < length; index++) {
        const descriptor = descriptors[String(index)];
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) validation(`${label} cannot contain accessors or holes.`);
        result.push(descriptor.value);
    }
    return result;
}

function checkedTagImport(value: unknown): NativeTagImportPreview {
    const fields = objectFields(value, ['revision', 'characterName', 'mode', 'candidates'], 'command.tagImport', ['revision', 'characterName', 'mode', 'candidates']);
    if (typeof fields.revision !== 'string' || !/^[a-f0-9]{64}$/.test(fields.revision)) validation('Tag import revision is invalid.');
    if (typeof fields.characterName !== 'string' || fields.characterName.length > MAX_TEXT) validation('Tag import character name exceeds its text limit.');
    if (typeof fields.mode !== 'string' || !['all', 'existing', 'none', 'ask'].includes(fields.mode)) validation('Tag import mode is invalid.');
    const candidates = arrayValues(fields.candidates, MAX_TAG_IMPORT_CANDIDATES, 'command.tagImport.candidates').map<NativeTagImportPreview['candidates'][number]>(value => {
        const candidate = objectFields(value, ['kind', 'name'], 'tag import candidate', ['kind', 'name']);
        if (candidate.kind !== 'existing' && candidate.kind !== 'new' && candidate.kind !== 'folder') validation('Tag import candidate kind is invalid.');
        if (typeof candidate.name !== 'string' || candidate.name.length > MAX_TEXT) validation('Tag import candidate name exceeds its text limit.');
        return { kind: candidate.kind, name: candidate.name };
    });
    const preview = { revision: fields.revision, characterName: fields.characterName, mode: fields.mode as NativeTagImportPreview['mode'], candidates };
    return preview;
}

function checkedTagImportDecision(value: unknown, preview: NativeTagImportPreview): NativeTagImportDecision | null {
    if (value === null) return null;
    const fields = objectFields(value, ['action', 'selected', 'remember'], 'result.tagImport', ['action', 'selected', 'remember']);
    if (typeof fields.action !== 'string' || !['selected', 'all', 'existing', 'none', 'cancel'].includes(fields.action) || typeof fields.remember !== 'boolean') validation('Tag import decision is invalid.');
    const selected = arrayValues(fields.selected, preview.candidates.length, 'result.tagImport.selected');
    const seen = new Set<number>();
    for (const index of selected) {
        if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= preview.candidates.length || seen.has(index)) validation('Tag import selection must contain unique in-range integer indexes.');
        if (fields.action === 'none' || fields.action === 'cancel' || (fields.action === 'existing' && preview.candidates[index].kind === 'new')) validation('Tag import selection does not match its action.');
        seen.add(index);
    }
    if (fields.action === 'cancel' && fields.remember) validation('Cancelled tag import cannot remember a choice.');
    return { action: fields.action as NativeTagImportDecision['action'], selected: selected as number[], remember: fields.remember };
}


function checkedUuid(value: unknown, label: string): string {
    if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)) validation(`${label} must be a lowercase UUID.`);
    return value;
}

function checkedSelection(value: unknown): NativeDisplaySelection {
    const selection = objectFields(value, ['kind', 'id', 'chatId'], 'selection', ['kind', 'id', 'chatId']);
    if (selection.kind !== 'character' && selection.kind !== 'group') validation('selection.kind must be character or group.');
    return { kind: selection.kind, id: requireSafeId(selection.id, 'selection.id'), chatId: requireSafeId(selection.chatId, 'selection.chatId') };
}

function checkedNode(value: unknown, label: string): NativeDisplayNode {
    const node = objectFields(value, ['nodeId', 'index', 'messageId'], label, ['nodeId', 'index', 'messageId']);
    const index = node.index;
    const messageId = node.messageId;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index > 10_000) validation(`${label}.index is invalid.`);
    if (typeof messageId !== 'number' || !Number.isSafeInteger(messageId) || messageId < 0 || messageId > 10_000) validation(`${label}.messageId is invalid.`);
    return { nodeId: checkedUuid(node.nodeId, `${label}.nodeId`), index, messageId };
}

function checkedView(value: unknown): NativeDisplayView {
    const body = objectFields(value, ['epoch', 'revision', 'headerPresent', 'nodes'], 'view', ['epoch', 'revision', 'headerPresent', 'nodes']);
    const revision = body.revision;
    if (typeof revision !== 'string' || !/^[0-9a-f]{64}$/u.test(revision)) validation('view.revision must be a lowercase SHA-256 digest.');
    if (typeof body.headerPresent !== 'boolean') validation('view.headerPresent must be a boolean.');
    const nodes = arrayValues(body.nodes, MAX_NODES, 'view.nodes').map((node, index) => checkedNode(node, `view.nodes[${index}]`));
    const ids = new Set<string>();
    const indices = new Set<number>();
    const messageIds = new Set<number>();
    for (const node of nodes) {
        if (ids.has(node.nodeId) || indices.has(node.index) || messageIds.has(node.messageId)) validation('view.nodes must have unique node IDs, indices, and message IDs.');
        ids.add(node.nodeId); indices.add(node.index); messageIds.add(node.messageId);
        if (node.index - (body.headerPresent ? 1 : 0) !== node.messageId) validation('view node index does not match its message ID and header.');
    }
    const result = { epoch: checkedUuid(body.epoch, 'view.epoch'), revision, headerPresent: body.headerPresent, nodes };
    boundedJson(result, 'view');
    return result;
}
const registering = new Set<string>();

function assertSessionKey(session: HeadlessSession, key: string) {
    if (sessionKey(session) !== key) conflict('The authenticated display account changed while the request was pending.');
}

function snapshotSession(session: HeadlessSession): HeadlessSession {
    return { ...session, directories: { ...session.directories } };
}


function sessionKey(session: HeadlessSession): string {
    if (!session || typeof session !== 'object' || typeof session.handle !== 'string' || !session.handle || session.handle.length > 256 || typeof session.directories?.root !== 'string' || !session.directories.root || session.directories.root.length > 4096) validation('A valid session account is required.');
    return JSON.stringify([session.directories.root, session.handle]);
}

function sameSelection(a: NativeDisplaySelection, b: NativeDisplaySelection) {
    return a.kind === b.kind && a.id === b.id && a.chatId === b.chatId;
}
function sameView(a: NativeDisplayView, b: NativeDisplayView) { return JSON.stringify(a) === JSON.stringify(b); }
function activeLease(key: string): Lease | undefined {
    const lease = leases.get(key);
    if (lease) expireIfNeeded(lease, Date.now());
    return lease;
}
function unknownOutcome(): ApiError { return new ApiError(409, 'unknown', 'The delivered display command outcome is unknown. Reconnect explicitly; it will not be replayed.', { retryable: false }); }
function commandConflict(message = 'The display command was not dispatched.'): ApiError { return new ApiError(409, 'conflict', message); }
function invokeGuard(assertActive: () => void): boolean { try { assertActive(); return true; } catch { return false; } }

async function readSnapshot(session: HeadlessSession, selection: NativeDisplaySelection): Promise<Snapshot> {
    if (selection.kind === 'character') return readCharacterChatSnapshot(session, selection.id, selection.chatId);
    return readGroupChatSnapshot(session, selection.id, selection.chatId);
}

function validateViewSnapshot(view: NativeDisplayView, snapshot: Snapshot) {
    if (view.revision !== snapshot.revision || view.headerPresent !== snapshot.headerPresent) conflict('The displayed view does not match the committed transcript revision and header.');
    const offset = snapshot.headerPresent ? 1 : 0;
    for (const node of view.nodes) {
        if (node.messageId >= snapshot.messages.length || node.index !== node.messageId + offset) conflict('A displayed node is outside the committed transcript message range.');
    }
}

function validateMessageTargets(command: Pick<NativeDisplayCommand, 'action' | 'messageId' | 'reasoning'>, snapshot: Snapshot) {
    if (command.action === 'revealMessage' && command.messageId! >= snapshot.messages.length) conflict('The reveal target is outside the committed transcript message range.');
    if (command.reasoning && command.reasoning.end >= snapshot.messages.length) conflict('Reasoning range exceeds the committed transcript.');
}

function requireLease(session: HeadlessSession, surfaceId: string): Lease {
    const key = sessionKey(session);
    const lease = activeLease(key);
    if (!lease || !lease.connected || lease.surfaceId !== surfaceId || lease.expiresAt <= Date.now()) conflict('The native display surface is missing, stale, or disconnected.');
    return lease;
}

function removeAdmission(lease: Lease, admission: Admission) {
    const index = lease.pending.indexOf(admission);
    if (index >= 0) lease.pending.splice(index, 1);
    clearTimeout(admission.timer);
    admission.timer = undefined;
    if (admission.signal && admission.abort) admission.signal.removeEventListener('abort', admission.abort);
    admission.abort = undefined;
}

function controlKey(command: NativeDisplayCommand) {
    return `${command.action}:${command.controlId}`;
}

function settleAdmission(lease: Lease, admission: Admission, error?: ApiError, response?: NativeDisplayCommandResponse) {
    if (admission.settled) return;
    admission.settled = true;
    if (error && admission.command.controlId) {
        const key = controlKey(admission.command);
        const control = lease.controls.get(key);
        if (control?.commandId === admission.command.id) { lease.controls.delete(key); lease.retiredCommandIds.add(control.commandId); }
    }
    if (error && (admission.command.loader || admission.command.echo?.clickable || admission.command.action === 'showEmptyGroup' || admission.command.action === 'addOneMessage')) {
        lease.notifications.delete(admission.command.id);
        lease.retiredCommandIds.add(admission.command.id);
    }
    if (!error && admission.command.loader) {
        // Stop is a one-shot interaction with an acknowledged script-owned loader, not an arbitrary command.
        lease.notifications.set(admission.command.id, { epoch: admission.command.epoch, expiresAt: Infinity,
            assertActive: admission.assertActive, stopLoader: admission.stopLoader });
    }
    admission.stopLoader = undefined;
    const click = admission.echoClick;
    admission.echoClick = undefined;
    if (click && response && !admission.command.echo?.awaitDismissal) {
        // The short-lived display owner is disposed when /echo returns. Keep only the script guard.
        lease.notifications.set(admission.command.id, { epoch: admission.command.epoch, expiresAt: Date.now() + POPUP_TIMEOUT_MS,
            assertActive: click.assertActive, clickEcho: click.run });
    }
    removeAdmission(lease, admission);
    if (click && response && 'clicked' in response.result && response.result.clicked && invokeGuard(click.assertActive)) click.run();
    if (error) admission.reject(error);
    else admission.resolve(response!);
}
const rejectPending = settleAdmission;

function failUnsettled(lease: Lease, reason: string) {
    for (const admission of lease.admissions.values()) {
        if (admission.settled) continue;
        settleAdmission(lease, admission, admission.delivered ? unknownOutcome() : commandConflict(reason));
    }
}
function expireIfNeeded(lease: Lease, now: number) {
    if (!lease.connected || now < lease.expiresAt) return;
    lease.connected = false;
    failUnsettled(lease, 'The display surface lease expired before dispatch.');
}

function makeRoom() {
    if (leases.size + registering.size < MAX_ACCOUNTS) return;
    for (const [key, lease] of leases) {
        expireIfNeeded(lease, Date.now());
        if (!lease.connected && !lease.pending.length && !registering.has(key)) { leases.delete(key); return; }
    }
    conflict('The native display account capacity is full.');
}

function makeSnapshotSession(session: HeadlessSession, key: string) {
    assertSessionKey(session, key);
    return snapshotSession(session);
}
function assertCurrentLease(key: string, lease: Lease, surfaceId: string) {
    if (leases.get(key) !== lease || !lease.connected || lease.surfaceId !== surfaceId || lease.expiresAt <= Date.now()) conflict('The native display surface changed while the request was pending.');
}

export async function registerNativeDisplaySurface(session: HeadlessSession, input: unknown): Promise<NativeDisplayRegistration> {
    const body = objectFields(input, ['selection', 'view'], 'registration', ['selection', 'view']);
    const selection = checkedSelection(body.selection);
    const view = checkedView(body.view);
    const key = sessionKey(session);
    const previous = activeLease(key);
    if (previous?.connected || registering.has(key)) conflict('A native display surface is already connected for this account.');
    if (!previous && leases.size + registering.size >= MAX_ACCOUNTS) makeRoom();
    if (registering.size >= MAX_ACCOUNTS || (!previous && leases.size + registering.size >= MAX_ACCOUNTS)) conflict('The native display account capacity is full.');
    registering.add(key);
    const startedEpoch = registrationEpoch;
    try {
        const snapshot = await readSnapshot(makeSnapshotSession(session, key), selection);
        assertSessionKey(session, key);
        if (registrationEpoch !== startedEpoch) conflict('The native display service was cleared during registration.');
        validateViewSnapshot(view, snapshot);
        if (leases.get(key) !== previous) conflict('A native display surface was registered while this request was pending.');
        if (previous) {
            previous.connected = false;
            failUnsettled(previous, 'The native display surface was replaced after disconnect.');
        }
        const now = Date.now();
        const lease: Lease = {
            key, surfaceId: crypto.randomUUID(), selection: structuredClone(selection), view: structuredClone(view),
            expiresAt: now + LEASE_MS, connected: true,
            admissions: new Map(), pending: [], receipts: [], notifications: new Map(), controls: new Map(), retiredCommandIds: new Set(),
        };
        if (!previous && leases.size >= MAX_ACCOUNTS) makeRoom();
        leases.set(key, lease);
        return { surfaceId: lease.surfaceId, selection: structuredClone(lease.selection), expiresAt: lease.expiresAt, pollIntervalMs: 500 };
    } finally {
        registering.delete(key);
    }
}

export function readNativeDisplaySurfaceStatus(session: HeadlessSession): NativeDisplayStatus {
    const lease = activeLease(sessionKey(session));
    if (!lease?.connected) return { connected: false };
    return {
        connected: true,
        handle: { surfaceId: lease.surfaceId, epoch: lease.view.epoch },
        selection: { ...lease.selection },
        expiresAt: lease.expiresAt,
        view: structuredClone(lease.view),
    };
}

/** Check a committed view lease without copying its bounded node inventory. */
export function isNativeDisplaySurfaceCurrent(session: HeadlessSession, selection: NativeDisplaySelection, surface: NativeDisplaySurfaceHandle): boolean {
    const lease = activeLease(sessionKey(session));
    return !!lease?.connected && lease.surfaceId === surface.surfaceId && lease.view.epoch === surface.epoch && sameSelection(lease.selection, selection);
}

/** Source visibility is synchronous. Overlay queued intent without retiring a delivered lock before dispatch. */
export function nativeSwipeVisibility(session: HeadlessSession, selection: NativeDisplaySelection, owner?: string): 'visible' | 'counter' | 'hidden' {
    const lease = activeLease(sessionKey(session));
    if (!lease?.connected || !sameSelection(lease.selection, selection)) return 'visible';
    const prefix = 'setSwipeButtonsEnabled:';
    const replaced = new Set<string>();
    for (let index = lease.pending.length - 1; index >= 0; index--) {
        const { command, assertActive } = lease.pending[index];
        if (command.action !== 'setSwipeButtonsEnabled' || command.epoch !== lease.view.epoch || owner && command.controlId !== owner) continue;
        const key = controlKey(command);
        if (replaced.has(key) || !invokeGuard(assertActive)) continue;
        if (!command.enabled) return command.hideCounters ? 'hidden' : 'counter';
        replaced.add(key);
    }
    for (const [key, lock] of lease.controls) {
        if (!key.startsWith(prefix) || owner && key !== prefix + owner || replaced.has(key)) continue;
        if (lock.epoch === lease.view.epoch && invokeGuard(lock.assertActive)) return lock.hideCounters ? 'hidden' : 'counter';
    }
    return 'visible';
}

function isModal(action: NativeDisplayCommand['action']): boolean {
    return action === 'showPopup' || action === 'showDialog' || action === 'showButtons' || action === 'showIconPicker' || action === 'showInput' || action === 'showTagImport' || action === 'sendInput' || action === 'readClipboard';
}

function waitsForDismissal(command: NativeDisplayCommand) {
    return isModal(command.action) || command.echo?.awaitDismissal === true;
}

export async function pollNativeDisplaySurface(session: HeadlessSession, input: unknown): Promise<NativeDisplayPoll> {
    const body = objectFields(input, ['surfaceId', 'view', 'dialogCommandId', 'stopLoaderId', 'echoDismissal'], 'poll', ['surfaceId', 'view']);
    const stopLoaderId = Object.hasOwn(body, 'stopLoaderId') ? checkedUuid(body.stopLoaderId, 'stopLoaderId') : undefined;
    const dismissal = Object.hasOwn(body, 'echoDismissal')
        ? objectFields(body.echoDismissal, ['commandId', 'clicked'], 'echoDismissal', ['commandId', 'clicked']) : undefined;
    const echoId = dismissal && checkedUuid(dismissal.commandId, 'echoDismissal.commandId');
    if (dismissal && typeof dismissal.clicked !== 'boolean') validation('echoDismissal.clicked must be boolean.');
    const surfaceId = checkedUuid(body.surfaceId, 'surfaceId');
    const dialogCommandId = Object.hasOwn(body, 'dialogCommandId') ? checkedUuid(body.dialogCommandId, 'dialogCommandId') : undefined;
    const view = checkedView(body.view);
    const key = sessionKey(session);
    const lease = requireLease(session, surfaceId);
    const previousView = lease.view;
    const changed = !sameView(view, previousView);
    if (view.epoch === previousView.epoch && changed) conflict('A display view cannot change within the same epoch.');
    if (changed) {
        const snapshot = await readSnapshot(makeSnapshotSession(session, key), lease.selection);
        assertSessionKey(session, key);
        assertCurrentLease(key, lease, surfaceId);
        if (lease.view !== previousView) conflict('Another display publication already replaced this view.');
        validateViewSnapshot(view, snapshot);
        failUnsettled(lease, 'The display view changed before dispatch.');
        lease.view = view;
    }
    assertCurrentLease(key, lease, surfaceId);
    lease.expiresAt = Date.now() + LEASE_MS;
    const response: NativeDisplayPoll = { surfaceId, expiresAt: lease.expiresAt, commands: [] };
    for (const [id, control] of lease.controls) {
        if (control.epoch === lease.view.epoch && invokeGuard(control.assertActive)) continue;
        lease.controls.delete(id); lease.retiredCommandIds.add(control.commandId);
    }
    for (const [id, notification] of lease.notifications) {
        if (id === stopLoaderId && notification.stopLoader && notification.epoch === lease.view.epoch && invokeGuard(notification.assertActive)) {
            const stop = notification.stopLoader;
            notification.stopLoader = undefined;
            // Never await a script callback here: it can itself require another display poll.
            stop();
        }
        if (notification.epoch === lease.view.epoch && notification.expiresAt > Date.now() && invokeGuard(notification.assertActive)) {
            if (id !== echoId || !notification.clickEcho) continue;
            // Consume before invoking: the callback itself can require another display poll.
            lease.notifications.delete(id);
            lease.retiredCommandIds.add(id);
            if (dismissal?.clicked) notification.clickEcho();
            continue;
        }
        lease.notifications.delete(id);
        lease.retiredCommandIds.add(id);
    }
    if (lease.retiredCommandIds.size) response.retiredCommandIds = [...lease.retiredCommandIds];
    const admission = lease.pending[0];
    const isDialog = admission !== undefined && waitsForDismissal(admission.command);
    if (dialogCommandId !== undefined && (!admission?.pending || !admission.delivered || !isDialog || admission.command.id !== dialogCommandId)) return response;
    if (!admission || !admission.pending) return response;
    if (!invokeGuard(admission.assertActive)) {
        rejectPending(lease, admission, admission.delivered ? unknownOutcome() : commandConflict('The display owner changed before dispatch.'));
        return response;
    }
    if (admission.delivered) {
        if (waitsForDismissal(admission.command)) response.dialogCommandId = admission.command.id;
        return response;
    }
    const issuedView = lease.view;
    try {
        if (admission.command.action !== 'refresh') {
            const snapshot = await readSnapshot(makeSnapshotSession(session, key), lease.selection);
            validateViewSnapshot(issuedView, snapshot);
            validateMessageTargets(admission.command, snapshot);
        }
        assertSessionKey(session, key);
        assertCurrentLease(key, lease, surfaceId);
        admission.assertActive();
        if (admission.settled || admission.delivered || lease.pending[0] !== admission || lease.view !== issuedView) return response;
        // Preparation can finish out of order. Only delivery replaces the previous UI lock.
        const { controlId, enabled, id, epoch } = admission.command;
        if (controlId) {
            const key = controlKey(admission.command);
            const previous = lease.controls.get(key);
            if (previous) lease.retiredCommandIds.add(previous.commandId);
            if (enabled) lease.controls.delete(key);
            else lease.controls.set(key, { commandId: id, assertActive: admission.assertActive, epoch, hideCounters: admission.command.hideCounters });
        }
        admission.delivered = true;
        clearTimeout(admission.timer);
        admission.timer = setTimeout(() => rejectPending(lease, admission, unknownOutcome()), waitsForDismissal(admission.command) ? POPUP_TIMEOUT_MS : COMMAND_TIMEOUT_MS);
        admission.timer.unref();
        response.commands.push(structuredClone(admission.command));
        if (waitsForDismissal(admission.command)) response.dialogCommandId = admission.command.id;
    } catch (error) {
        rejectPending(lease, admission, error instanceof ApiError ? error : commandConflict('The display owner changed before dispatch.'));
    }
    return response;
}

function resultForCommand(command: NativeDisplayCommand, value: unknown, issued: NativeDisplayNode[]): NativeDisplayResult {
    if (command.echo?.awaitDismissal) {
        if (command.echo.clickable) {
            const result = objectFields(value, ['closed', 'clicked'], 'result', ['closed', 'clicked']);
            if (result.closed !== true || typeof result.clicked !== 'boolean') validation('An interactive echo requires dismissal and click status.');
            return { closed: true, clicked: result.clicked };
        }
        if (objectFields(value, ['closed'], 'result', ['closed']).closed !== true) validation('Echo requires confirmed dismissal.');
        return { closed: true };
    }
    switch (command.action) {
        case 'query': {
            const result = objectFields(value, ['nodes'], 'result', ['nodes']);
            const nodes = arrayValues(result.nodes, MAX_NODES, 'result.nodes').map((node, index) => checkedNode(node, `result.nodes[${index}]`));
            const byId = new Map(issued.map(node => [node.nodeId, node]));
            const seen = new Set<string>();
            for (const node of nodes) {
                const original = byId.get(node.nodeId);
                if (!original || JSON.stringify(original) !== JSON.stringify(node) || seen.has(node.nodeId) || (command.messageId !== undefined && node.messageId !== command.messageId)) validation('Query result must be a unique subset of the issued nodes.');
                seen.add(node.nodeId);
            }
            return { nodes };
        }
        case 'readClipboard': {
            const result = objectFields(value, ['read', 'text'], 'result', ['read']);
            if (result.read === false) {
                if (Object.hasOwn(result, 'text')) validation('Declined clipboard read cannot contain text.');
                return { read: false };
            }
            if (result.read !== true || typeof result.text !== 'string' || result.text.length > MAX_TEXT) validation('Clipboard read must confirm a read with text up to 65536 UTF-16 code units.');
            return { read: true, text: result.text };
        }
        case 'takeSourceInput': {
            const result = objectFields(value, ['input', 'files'], 'result', ['input']);
            if (typeof result.input !== 'string' || result.input.length > MAX_TEXT) validation('Source input exceeds 65536 characters.');
            const files = Object.hasOwn(result, 'files') ? sourceAttachmentFiles(arrayValues(result.files, 100, 'result.files').map((file, index) => objectFields(file, ['url', 'size', 'name', 'created'], `result.files[${index}]`, ['url', 'size', 'name', 'created']))) : undefined;
            return { input: result.input, ...(files === undefined ? {} : { files }) };
        }
        case 'readInput':
        case 'readText': {
            const result = objectFields(value, ['text'], 'result', ['text']);
            if (typeof result.text !== 'string' || result.text.length > MAX_TEXT) validation('Read text exceeds 65536 characters.');
            return { text: result.text };
        }
        case 'setSwipeButtonsEnabled':
        case 'setSendButtonsEnabled': {
            const result = objectFields(value, ['written'], 'result', ['written']);
            if (result.written !== true) validation('Controls result must confirm the write.');
            return { written: true };
        }
        case 'writeInput':
        case 'writeText': {
            const result = objectFields(value, ['written'], 'result', ['written']);
            if (result.written !== true) validation('Write result must confirm the text write.');
            return { written: true };
        }
        case 'sendInput': {
            const result = objectFields(value, ['sent', 'requestId'], 'result', ['sent']);
            if (result.sent === false) {
                if (Object.hasOwn(result, 'requestId')) validation('Cancelled send result cannot contain a requestId.');
                return { sent: false };
            }
            if (result.sent !== true) validation('Send result must confirm cancellation or admission.');
            const requestId = checkedUuid(result.requestId, 'result.requestId');
            return { sent: true, requestId };
        }
        case 'copyText': {
            const result = objectFields(value, ['copied'], 'result', ['copied']);
            if (result.copied !== true) validation('Copy result must confirm the clipboard write.');
            return { copied: true };
        }
        case 'showPopup': {
            const result = objectFields(value, ['closed'], 'result', ['closed']);
            if (result.closed !== true) validation('Popup result must confirm dismissal.');
            return { closed: true };
        }
        case 'showDialog': {
            const result = objectFields(value, ['closed', 'choice'], 'result', ['closed', 'choice']);
            if (result.closed !== true || (result.choice !== 0 && result.choice !== 1 && result.choice !== null) || (result.choice === 0 && !command.dialog?.cancelButton)) validation('Dialog result must be a valid closed choice.');
            return { closed: true, choice: result.choice };
        }
        case 'showButtons': {
            const result = objectFields(value, ['closed', 'selection'], 'result', ['closed', 'selection']);
            if (result.closed !== true) validation('Buttons result must confirm dismissal.');
            if (result.selection === null) return { closed: true, selection: null };
            const options = command.buttons!;
            const selection = arrayValues(result.selection, options.labels.length, 'result.selection');
            if (!options.multiple && selection.length !== 1) validation('Single buttons result must select exactly one index.');
            const seen = new Set<number>();
            for (const index of selection) {
                if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= options.labels.length || seen.has(index)) validation('Buttons selection must contain unique in-range integer indexes.');
                seen.add(index);
            }
            return { closed: true, selection: selection as number[] };
        }
        case 'showIconPicker': {
            const result = objectFields(value, ['closed', 'value'], 'result', ['closed', 'value']);
            const icon = result.value;
            if (result.closed !== true || (icon !== null && icon !== '' && !nativeIconCatalog().some(aliases => aliases[0] === icon))) validation('Icon result must confirm dismissal with a primary icon name, empty string or null.');
            return { closed: true, value: icon as string | null };
        }
        case 'showInput': {
            const result = objectFields(value, ['closed', 'value'], 'result', ['closed', 'value']);
            if (result.closed !== true || (result.value !== null && (typeof result.value !== 'string' || result.value.length > MAX_TEXT))) validation('Input result must confirm dismissal with null or text up to 65536 UTF-16 code units.');
            return { closed: true, value: result.value as string | null };
        }
        case 'showTagImport': {
            const result = objectFields(value, ['closed', 'tagImport'], 'result', ['closed', 'tagImport']);
            if (result.closed !== true) validation('Tag import result must confirm dismissal.');
            return { closed: true, tagImport: checkedTagImportDecision(result.tagImport, command.tagImport!) };
        }
        case 'addOneMessage':
        case 'reloadWorldInfoEditor': {
            const { matched } = objectFields(value, ['matched'], 'result', ['matched']);
            if (typeof matched !== 'boolean') validation('Invalid display match receipt.');
            return { matched };
        }
        case 'setReasoningVisibility': {
            const { matched } = objectFields(value, ['matched'], 'result', ['matched']);
            const { start, end } = command.reasoning!;
            if (typeof matched !== 'boolean' || (matched && !issued.some(node => node.messageId >= start && node.messageId <= end))) validation('Invalid displayed reasoning match.');
            return { matched };
        }
        case 'togglePanels':
        case 'renderPromptManager':
        case 'previewPromptManager':
        case 'showChatManager': {
            const result = objectFields(value, ['applied'], 'result', ['applied']);
            if (result.applied !== true) validation('Navigation requires confirmation by the connected display.');
            return { applied: true };
        }
        case 'showEmptyGroup':
        case 'showCharacter':
        case 'showToast': {
            const result = objectFields(value, ['shown'], 'result', ['shown']);
            if (result.shown !== true) validation('Toast result must confirm the mounted notification.');
            return { shown: true };
        }
        case 'revealMessage': {
            const result = objectFields(value, ['revealed'], 'result', ['revealed']);
            if (result.revealed !== true) validation('Reveal result must confirm the displayed message.');
            return { revealed: true };
        }
        case 'refresh': {
            const result = objectFields(value, ['refreshed'], 'result', ['refreshed']);
            if (result.refreshed !== true) validation('Refresh result must confirm the committed refresh.');
            return { refreshed: true };
        }
    }
}

function receiptFingerprint(ok: boolean, view: NativeDisplayView, hasResult: boolean, result: NativeDisplayResult | undefined, hasError: boolean, error: string | undefined) {
    return crypto.createHash('sha256').update(JSON.stringify([ok, view, hasResult, result ?? null, hasError, error ?? null])).digest('hex');
}

export async function ackNativeDisplaySurface(session: HeadlessSession, input: unknown): Promise<{ acknowledged: true }> {
    const body = objectFields(input, ['surfaceId', 'commandId', 'ok', 'view', 'result', 'error'], 'acknowledgement', ['surfaceId', 'commandId', 'ok', 'view']);
    const surfaceId = checkedUuid(body.surfaceId, 'surfaceId');
    const commandId = checkedUuid(body.commandId, 'commandId');
    if (typeof body.ok !== 'boolean') validation('acknowledgement.ok must be a boolean.');
    const view = checkedView(body.view);
    const hasResult = Object.hasOwn(body, 'result');
    const hasError = Object.hasOwn(body, 'error');
    if (body.ok && (!hasResult || hasError) || !body.ok && (hasResult || !hasError)) validation('Acknowledgement result and error fields do not match its outcome.');
    if (hasError && (typeof body.error !== 'string' || body.error.length > MAX_ERROR)) validation('Acknowledgement error must be bounded text.');
    const key = sessionKey(session);
    const lease = requireLease(session, surfaceId);
    const prior = lease.receipts.find(receipt => receipt.commandId === commandId);
    if (prior) {
        const result = body.ok ? resultForCommand(prior.command, body.result, prior.issued) : undefined;
        const fingerprint = receiptFingerprint(body.ok, view, hasResult, result, hasError, body.error as string | undefined);
        if (prior.fingerprint !== fingerprint) conflict('A conflicting display command receipt was already recorded.');
        return { acknowledged: true };
    }
    const admission = lease.pending.find(item => item.pending && item.command.id === commandId);
    if (!admission || !admission.delivered) conflict('The display command is unknown, expired, or was not delivered.');
    const command = admission.command;
    const result = body.ok ? resultForCommand(command, body.result, admission.issued) : undefined;
    if (!invokeGuard(admission.assertActive)) {
        rejectPending(lease, admission, unknownOutcome());
        conflict('The display command owner or selection changed before acknowledgement.');
    }
    const previousView = lease.view;
    const refresh = command.action === 'refresh' && body.ok;
    const reveal = command.action === 'revealMessage' && body.ok;
    const publishView = refresh || reveal && view.epoch !== command.epoch;
    if (body.ok) {
        if (refresh ? view.epoch === command.epoch : reveal && view.epoch !== command.epoch
            ? view.revision !== command.revision || view.headerPresent !== previousView.headerPresent
            : !sameView(view, previousView) || view.epoch !== command.epoch) {
            conflict('The acknowledgement does not match the required committed view.');
        }
        if (reveal && !view.nodes.some(node => node.messageId === command.messageId)) conflict('The acknowledged view does not contain the revealed message.');
        if (command.scroll && view.epoch !== command.epoch) conflict('Scrolling cannot replace the displayed page.');
        // A confirmed admission can finish generation before its receipt arrives.
        // Cancellation has no authority to change the transcript.
        if (command.action !== 'sendInput' || !(result as NativeDisplaySendResult).sent) {
            const snapshot = await readSnapshot(makeSnapshotSession(session, key), lease.selection);
            assertSessionKey(session, key);
            assertCurrentLease(key, lease, surfaceId);
            if (lease.view !== previousView || admission.settled || !lease.pending.includes(admission)) conflict('The display view changed while acknowledgement was pending.');
            if (!invokeGuard(admission.assertActive)) {
                rejectPending(lease, admission, unknownOutcome());
                conflict('The display owner changed before acknowledgement.');
            }
            // A well-formed confirmation for a superseded transcript must not remain
            // actionable, even if the old bytes are later restored.
            if ((command.action === 'togglePanels' || command.action === 'showChatManager' || command.action === 'renderPromptManager' || command.action === 'previewPromptManager' || command.action === 'addOneMessage' || command.action === 'reloadWorldInfoEditor' || command.action === 'setReasoningVisibility' || command.action === 'showDialog' || command.action === 'showButtons' || command.action === 'showIconPicker') && view.revision !== snapshot.revision) {
                rejectPending(lease, admission, unknownOutcome());
            }
            validateViewSnapshot(view, snapshot);
            validateMessageTargets(command, snapshot);
            if (command.print) {
                let mounted = 0;
                for (let id = Math.max(0, snapshot.messages.length - command.print.limit); id < snapshot.messages.length; ++id) {
                    if (typeof snapshot.messages[id].mes !== 'string') continue;
                    if (view.nodes[mounted++]?.messageId !== id) conflict('The printed page is missing a committed message.');
                }
                if (mounted !== view.nodes.length) conflict('The printed page includes unexpected messages.');
            }
            if (command.history) {
                const end = previousView.nodes.length ? Math.max(...previousView.nodes.map(node => node.messageId)) : snapshot.messages.length - 1;
                const ids = new Set(view.nodes.map(node => node.messageId));
                for (let id = command.messageId!; id <= end; ++id) {
                    if (!ids.has(id)) conflict('The acknowledged history view is missing a requested row.');
                }
            }
        }
    }
    const fingerprint = receiptFingerprint(body.ok, view, hasResult, result, hasError, body.error as string | undefined);
    lease.receipts.push({ commandId, fingerprint, command: structuredClone(command), issued: structuredClone(admission.issued) });
    if (lease.receipts.length > MAX_RECEIPTS) lease.receipts.splice(0, lease.receipts.length - MAX_RECEIPTS);
    if (publishView) lease.view = structuredClone(view);
    const response = body.ok ? { surfaceId, commandId, view: structuredClone(view), result: structuredClone(result!) } : undefined;
    if (!body.ok) {
        const failure = command.action === 'writeText' || command.action === 'writeInput' || command.action === 'takeSourceInput' || command.action === 'togglePanels' || command.action === 'showChatManager' || command.action === 'renderPromptManager' || command.action === 'previewPromptManager' || command.action === 'addOneMessage' || command.action === 'reloadWorldInfoEditor' || command.action === 'setReasoningVisibility' || command.action === 'showEmptyGroup' || command.controlId || command.action === 'copyText' || command.action === 'refresh' || command.action === 'revealMessage' || command.action === 'showToast' || command.action === 'showCharacter' || isModal(command.action) ? unknownOutcome() : commandConflict('The display client rejected the command.');
        settleAdmission(lease, admission, failure);
    } else {
        settleAdmission(lease, admission, undefined, response);
    }
    if (publishView) {
        for (const pending of [...lease.pending]) {
            if (pending.command.epoch !== view.epoch) rejectPending(lease, pending, pending.delivered ? unknownOutcome() : commandConflict('The display view changed before dispatch.'));
        }
    }
    return { acknowledged: true };
}

export function closeNativeDisplaySurface(session: HeadlessSession, input: unknown): { closed: true } {
    const body = objectFields(input, ['surfaceId'], 'disconnect', ['surfaceId']);
    const surfaceId = checkedUuid(body.surfaceId, 'surfaceId');
    const lease = requireLease(session, surfaceId);
    lease.connected = false;
    failUnsettled(lease, 'The display surface disconnected before command dispatch.');
    return { closed: true };
}

function checkedCommand(value: unknown) {
    const body = objectFields(value, ['requestId', 'selection', 'surfaceId', 'epoch', 'action', 'messageId', 'message', 'editor', 'reasoning', 'history', 'print', 'scroll', 'nodeId', 'text', 'focus', 'format', 'title', 'severity', 'details', 'persistent', 'dialog', 'buttons', 'input', 'tagImport', 'characterId', 'enabled', 'controlId', 'generationId', 'hideCounters'], 'command', ['requestId', 'selection', 'surfaceId', 'epoch', 'action']);
    const requestId = checkedUuid(body.requestId, 'requestId');
    const selection = checkedSelection(body.selection);
    const surfaceId = checkedUuid(body.surfaceId, 'surfaceId');
    const epoch = checkedUuid(body.epoch, 'epoch');
    if (typeof body.action !== 'string' || !['query', 'readText', 'writeText', 'copyText', 'readClipboard', 'readInput', 'takeSourceInput', 'togglePanels', 'showChatManager', 'renderPromptManager', 'previewPromptManager', 'addOneMessage', 'reloadWorldInfoEditor', 'setReasoningVisibility', 'showEmptyGroup', 'writeInput', 'sendInput', 'setSendButtonsEnabled', 'setSwipeButtonsEnabled', 'refresh', 'revealMessage', 'showPopup', 'showToast', 'showDialog', 'showButtons', 'showIconPicker', 'showInput', 'showTagImport', 'showCharacter'].includes(body.action)) validation('command.action is invalid.');
    const action = body.action as NativeDisplayCommand['action'];
    if (action === 'showEmptyGroup' && selection.kind !== 'group') validation('Empty group output requires a group conversation.');
    const controls = action === 'setSendButtonsEnabled' || action === 'setSwipeButtonsEnabled';
    if (controls) {
        if (typeof body.enabled !== 'boolean') validation('command.enabled must be a boolean.');
        checkedUuid(body.controlId, 'command.controlId');
    } else if (Object.hasOwn(body, 'enabled') || Object.hasOwn(body, 'controlId')) validation('Control fields require a controls action.');
    if (Object.hasOwn(body, 'generationId')) {
        if (action !== 'setSendButtonsEnabled' || body.enabled) validation('Only disabled send controls can retain a generation stop target.');
        checkedUuid(body.generationId, 'command.generationId');
    }
    if (Object.hasOwn(body, 'hideCounters') && (action !== 'setSwipeButtonsEnabled' || body.enabled || typeof body.hideCounters !== 'boolean')) validation('Only hidden swipe controls accept hideCounters:boolean.');
    const hasMessageId = Object.hasOwn(body, 'messageId');
    const hasNodeId = Object.hasOwn(body, 'nodeId');
    const hasText = Object.hasOwn(body, 'text');
    const hasFocus = Object.hasOwn(body, 'focus');
    const hasFormat = Object.hasOwn(body, 'format');
    const hasDialog = Object.hasOwn(body, 'dialog');
    const notification = action === 'showPopup' || action === 'showToast';
    if (notification ? !hasFormat || (body.format !== 'text' && body.format !== 'markdown') : hasFormat) validation('command.format is required as text or markdown only for showPopup or showToast.');
    const hasTitle = Object.hasOwn(body, 'title'), hasSeverity = Object.hasOwn(body, 'severity');
    if (hasTitle && (action !== 'showToast' || typeof body.title !== 'string' || body.title.length > 8192)) validation('command.title is only allowed for showToast as text up to 8192 UTF-16 code units.');
    if (hasSeverity && (action !== 'showToast' || typeof body.severity !== 'string' || !['info', 'success', 'warning', 'error'].includes(body.severity))) validation('command.severity is only allowed for showToast as info, success, warning or error.');
    const hasPersistent = Object.hasOwn(body, 'persistent');
    if (hasPersistent && (action !== 'showToast' || typeof body.persistent !== 'boolean')) validation('command.persistent must be a boolean and is only allowed for showToast.');
    let details: NativeDisplayCommand['details'];
    if (Object.hasOwn(body, 'details')) {
        if (action !== 'showToast') validation('command.details is only allowed for showToast.');
        const fields = objectFields(body.details, ['title', 'text'], 'command.details', ['title', 'text']);
        if (typeof fields.title !== 'string' || fields.title.length > 8192 || typeof fields.text !== 'string' || fields.text.length > MAX_TEXT) validation('Toast details require literal title/text within 8192/65536 UTF-16 code units.');
        details = { title: fields.title, text: fields.text };
    }
    if (hasFocus && (action !== 'writeInput' || typeof body.focus !== 'boolean')) validation('command.focus must be a boolean and is only allowed for writeInput.');
    if (hasMessageId && (typeof body.messageId !== 'number' || !Number.isSafeInteger(body.messageId) || body.messageId < 0 || body.messageId > 10_000)) validation('command.messageId is invalid.');
    if (hasNodeId) checkedUuid(body.nodeId, 'command.nodeId');
    if (hasText && (typeof body.text !== 'string' || body.text.length > MAX_TEXT)) validation('command.text must be text up to 65536 characters.');
    if (action === 'sendInput' && typeof body.text === 'string' && body.text.trim().startsWith('/')) validation('command.text cannot begin with a slash command after trimming for sendInput.');
    let dialog: NativeDisplayDialogOptions | undefined;
    if (action === 'showDialog') {
        if (!hasDialog) validation('command.dialog is required for showDialog.');
        const fields = objectFields(body.dialog, ['scroll', 'large', 'wide', 'wider', 'transparent', 'okButton', 'cancelButton', 'tooltip', 'header'], 'command.dialog', ['scroll', 'large', 'wide', 'wider', 'transparent', 'okButton']);
        for (const name of ['scroll', 'large', 'wide', 'wider', 'transparent']) if (typeof fields[name] !== 'boolean') validation(`command.dialog.${name} must be a boolean.`);
        for (const [name, max] of [['okButton', 256], ['cancelButton', 256], ['tooltip', 4096], ['header', 8192]] as const) if (Object.hasOwn(fields, name) && (typeof fields[name] !== 'string' || (fields[name] as string).length > max)) validation(`command.dialog.${name} exceeds its text limit.`);
        dialog = fields as NativeDisplayDialogOptions;
    } else if (hasDialog) validation('command.dialog is only allowed for showDialog.');
    let buttons: NativeDisplayButtonsOptions | undefined;
    if (action === 'showButtons') {
        const fields = objectFields(body.buttons, ['multiple', 'labels'], 'command.buttons', ['multiple', 'labels']);
        if (typeof fields.multiple !== 'boolean') validation('command.buttons.multiple must be a boolean.');
        const labels = arrayValues(fields.labels, 128, 'command.buttons.labels').map((value, index) => {
            const label = objectFields(value, ['text', 'icon', 'tooltip'], `command.buttons.labels[${index}]`, ['text']);
            if (typeof label.text !== 'string' || !label.text.length || label.text.length > 4096) validation('Button text must be nonempty text up to 4096 UTF-16 code units.');
            if (Object.hasOwn(label, 'icon') && (typeof label.icon !== 'string' || label.icon.length > 256 || (label.icon !== '' && !/^fa-[a-z0-9-]+(?:\s+fa-[a-z0-9-]+)*$/.test(label.icon)))) validation('Button icon must contain only bounded whitespace-separated fa- tokens.');
            if (Object.hasOwn(label, 'tooltip') && (typeof label.tooltip !== 'string' || label.tooltip.length > 4096)) validation('Button tooltip exceeds its text limit.');
            return label as NativeDisplayButtonLabel;
        });
        if (!labels.length) validation('At least one button label is required.');
        buttons = { multiple: fields.multiple, labels };
        if (JSON.stringify(buttons).length > MAX_TEXT) validation('Serialized buttons exceed 65536 UTF-16 code units.');
    } else if (Object.hasOwn(body, 'buttons')) validation('command.buttons is only allowed for showButtons.');
    let input: NativeDisplayInputOptions | undefined;
    if (action === 'showInput') {
        const names = ['defaultValue', 'rows', 'wide', 'large', 'okButton', 'placeholder', 'tooltip', 'submitOnEnter'] as const;
        const fields = objectFields(body.input, names, 'command.input', names);
        if (typeof fields.rows !== 'number' || !Number.isInteger(fields.rows) || fields.rows < 1 || fields.rows > 100) validation('command.input.rows must be an integer from 1 to 100.');
        for (const name of ['wide', 'large', 'submitOnEnter']) if (typeof fields[name] !== 'boolean') validation(`command.input.${name} must be a boolean.`);
        for (const [name, max] of [['defaultValue', MAX_TEXT], ['okButton', 256], ['placeholder', 4096], ['tooltip', 4096]] as const) if (typeof fields[name] !== 'string' || (fields[name] as string).length > max) validation(`command.input.${name} exceeds its text limit.`);
        input = { defaultValue: fields.defaultValue as string, rows: fields.rows, wide: fields.wide as boolean, large: fields.large as boolean, okButton: fields.okButton as string, placeholder: fields.placeholder as string, tooltip: fields.tooltip as string, submitOnEnter: fields.submitOnEnter as boolean };
        if (JSON.stringify(input).length > 131_072) validation('Serialized input exceeds 131072 UTF-16 code units.');
    } else if (Object.hasOwn(body, 'input')) validation('command.input is only allowed for showInput.');
    let tagImport: NativeTagImportPreview | undefined;
    if (action === 'showTagImport') tagImport = checkedTagImport(body.tagImport);
    else if (Object.hasOwn(body, 'tagImport')) validation('command.tagImport is only allowed for showTagImport.');
    const characterId = action === 'showCharacter' ? requireSafeId(body.characterId, 'command.characterId') : undefined;
    if (action !== 'showCharacter' && Object.hasOwn(body, 'characterId')) validation('command.characterId is only allowed for showCharacter.');
    if (action === 'query' ? hasNodeId || hasText : action === 'revealMessage' ? !hasMessageId || hasNodeId || hasText : action === 'readText' ? hasMessageId || !hasNodeId || hasText : action === 'writeText' ? hasMessageId || !hasNodeId || !hasText : action === 'copyText' || action === 'writeInput' || action === 'sendInput' || notification || action === 'showDialog' || action === 'showButtons' || action === 'showInput' ? hasMessageId || hasNodeId || !hasText : hasMessageId || hasNodeId || hasText) validation('command fields do not match its action.');
    const command: Omit<NativeDisplayCommand, 'id' | 'revision'> = { action, epoch, ...(hasMessageId ? { messageId: body.messageId as number } : {}), ...(hasNodeId ? { nodeId: body.nodeId as string } : {}), ...(hasText ? { text: body.text as string } : {}), ...(hasFocus ? { focus: body.focus as boolean } : {}), ...(hasFormat ? { format: body.format as 'text' | 'markdown' } : {}), ...(dialog ? { dialog } : {}), ...(buttons ? { buttons } : {}), ...(input ? { input } : {}), ...(tagImport ? { tagImport } : {}) };
    if (action === 'addOneMessage') {
        const required = ['name', 'mes', 'isUser', 'isSystem', 'swipe', 'scroll'];
        const indexes = ['forceId', 'insertAfter', 'insertBefore'] as const;
        const data = objectFields(body.message, [...required, ...indexes], 'command.message', required);
        const { name, mes, isUser, isSystem, swipe, scroll } = data;
        if (typeof name !== 'string' || name.length > 256 || typeof mes !== 'string' || mes.length > MAX_TEXT
            || typeof isUser !== 'boolean' || typeof isSystem !== 'boolean' || typeof swipe !== 'boolean' || typeof scroll !== 'boolean') validation('Invalid displayed message.');
        command.message = { name, mes, isUser, isSystem, swipe, scroll };
        for (const key of indexes) {
            if (!Object.hasOwn(data, key)) continue;
            const id = data[key];
            if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0 || id > 10_000) validation('Invalid displayed message index.');
            command.message[key] = id;
        }
    } else if (Object.hasOwn(body, 'message')) validation('command.message is only allowed for addOneMessage.');
    if (action === 'reloadWorldInfoEditor') {
        const keys = ['file', 'loadIfNotSelected'];
        const editor = objectFields(body.editor, keys, 'command.editor', keys);
        const file = requireSafeId(editor.file, 'command.editor.file');
        if (file.trim() !== file || file.endsWith('.') || typeof editor.loadIfNotSelected !== 'boolean') validation('Invalid World Info editor selection.');
        command.editor = { file, loadIfNotSelected: editor.loadIfNotSelected };
    } else if (Object.hasOwn(body, 'editor')) validation('command.editor is only allowed for reloadWorldInfoEditor.');
    if (action === 'setReasoningVisibility') {
        const keys = ['mode', 'start', 'end'];
        const { mode, start, end } = objectFields(body.reasoning, keys, 'command.reasoning', keys);
        if ((mode !== 'expand' && mode !== 'collapse' && mode !== 'toggle') || typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0
            || typeof end !== 'number' || !Number.isSafeInteger(end) || end < start || end > 10_000) validation('Invalid reasoning visibility mode or message range.');
        command.reasoning = { mode, start, end };
    } else if (Object.hasOwn(body, 'reasoning')) validation('command.reasoning is only allowed for setReasoningVisibility.');
    if (Object.hasOwn(body, 'history')) {
        if (action !== 'revealMessage' || (body.history !== 'keep' && body.history !== 'top')) validation('Invalid history reveal mode.');
        command.history = body.history;
    }
    if (Object.hasOwn(body, 'print')) {
        const { limit, scroll } = objectFields(body.print, ['limit', 'scroll'], 'print');
        if (action !== 'refresh' || typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_NODES
            || (scroll !== 'none' && scroll !== 'start' && scroll !== 'end')) validation('Invalid print options.');
        command.print = { limit, scroll };
    }
    if (Object.hasOwn(body, 'scroll')) {
        const { align, waitForFrame } = objectFields(body.scroll, ['align', 'waitForFrame'], 'scroll');
        if (action !== 'revealMessage' || command.history || (align !== 'start' && align !== 'end') || typeof waitForFrame !== 'boolean') validation('Invalid mounted scroll options.');
        command.scroll = { align, waitForFrame };
    }
    if (controls) { command.enabled = body.enabled as boolean; command.controlId = body.controlId as string; }
    if (body.generationId !== undefined) command.generationId = body.generationId as string;
    if (body.hideCounters !== undefined) command.hideCounters = body.hideCounters as boolean;
    if (characterId) command.characterId = characterId;
    if (hasTitle) command.title = body.title as string;
    if (hasSeverity) command.severity = body.severity as NativeDisplayCommand['severity'];
    if (details) command.details = details;
    if (hasPersistent) command.persistent = body.persistent as boolean;
    if (tagImport) {
        if (Buffer.byteLength(JSON.stringify({ requestId, selection, surfaceId, epoch, command }), 'utf8') > MAX_TAG_IMPORT_BYTES) validation('command exceeds its size limit.');
    } else boundedJson({ requestId, selection, surfaceId, epoch, command }, 'command');
    return { requestId, selection, surfaceId, epoch, command };
}

export async function dispatchNativeDisplayCommand(
    session: HeadlessSession,
    input: unknown,
    assertActive: () => void = () => {},
    signal?: AbortSignal,
    loader?: { options: NonNullable<NativeDisplayCommand['loader']>; stop: () => void },
    echo?: { options: NonNullable<NativeDisplayCommand['echo']>; click?: Admission['echoClick'] },
): Promise<NativeDisplayCommandResponse> {
    const { requestId, selection, surfaceId, epoch, command } = checkedCommand(input);
    if (loader) command.loader = loader.options;
    if (echo) command.echo = echo.click ? { ...echo.options, clickable: true } : echo.options;
    if (typeof assertActive !== 'function') validation('A lifecycle guard is required.');
    if (signal !== undefined && (typeof signal !== 'object' || typeof signal.addEventListener !== 'function')) validation('A valid abort signal is required.');
    const key = sessionKey(session);
    const lease = requireLease(session, surfaceId);
    const fingerprint = JSON.stringify([selection, surfaceId, epoch, command]);
    const previous = lease.admissions.get(requestId);
    if (previous) {
        if (previous.fingerprint !== fingerprint) conflict('A requestId cannot be reused for a different display command.');
        return previous.promise.then(response => structuredClone(response));
    }
    if (!sameSelection(selection, lease.selection) || epoch !== lease.view.epoch) conflict('The native display surface does not own the requested selection or epoch.');
    if (lease.admissions.size >= MAX_ADMISSIONS) conflict('The native display request-key limit is full. Reconnect explicitly.');
    if (lease.pending.length >= MAX_PENDING) conflict('The native display command queue is full.');
    const issuedView = lease.view;
    if (command.nodeId && !issuedView.nodes.some(node => node.nodeId === command.nodeId)) conflict('The display node does not belong to this view.');
    if (signal?.aborted || !invokeGuard(assertActive)) return Promise.reject(commandConflict('The display command owner or selection is no longer active.'));
    let resolve!: Admission['resolve'], reject!: Admission['reject'];
    const promise = new Promise<NativeDisplayCommandResponse>((yes, no) => { resolve = yes; reject = no; });
    void promise.catch(() => undefined);
    const admission: Admission = {
        requestId, fingerprint, promise, resolve, reject, settled: false,
        command: { id: crypto.randomUUID(), ...command, revision: lease.view.revision },
        assertActive, issued: structuredClone(lease.view.nodes), delivered: false,
        stopLoader: loader?.options.mode === 'stoppable' ? loader.stop : undefined,
        echoClick: echo?.click,
    };
    lease.admissions.set(requestId, admission);
    lease.pending.push(admission);
    admission.timer = setTimeout(() => rejectPending(lease, admission, commandConflict('The display command expired before dispatch.')), COMMAND_TIMEOUT_MS);
    admission.timer.unref();
    const rejectAbort = () => rejectPending(lease, admission, admission.delivered ? unknownOutcome() : commandConflict('The display command owner was aborted before dispatch.'));
    if (signal) {
        admission.signal = signal;
        admission.abort = rejectAbort;
        signal.addEventListener('abort', rejectAbort, { once: true });
    }
    const rejectPrepare = (error: unknown) => {
        if (admission.settled) return;
        rejectPending(lease, admission, error instanceof ApiError ? error : commandConflict('The display command could not be admitted.'));
    };
    void (async () => {
        try {
            assertActive();
            assertCurrentLease(key, lease, surfaceId);
            if (signal?.aborted) throw commandConflict('The display command owner was aborted before dispatch.');
            if (command.action !== 'refresh') {
                const snapshot = await readSnapshot(makeSnapshotSession(session, key), selection);
                assertSessionKey(session, key);
                assertActive();
                assertCurrentLease(key, lease, surfaceId);
                if (lease.view !== issuedView) conflict('The displayed view changed during admission.');
                validateViewSnapshot(issuedView, snapshot);
                validateMessageTargets(command, snapshot);
                if (command.message) {
                    const { forceId, insertBefore, insertAfter, mes } = command.message;
                    // Source IDs exclude metadata. Position and ID have different precedence.
                    const id = forceId ?? (insertBefore !== undefined ? insertBefore - 1 : insertAfter !== undefined ? insertAfter + 1 : snapshot.messages.length - 1);
                    if (id > 10_000) validation('Displayed message index exceeds the display limit.');
                    admission.command.message = { ...command.message, forceId: id };
                    const html = renderNativeMarkdown(mes);
                    if (html.length > MAX_HTML) validation('Rendered message HTML exceeds the display limit.');
                    admission.command.html = html;
                }
                if (command.scroll && issuedView.nodes.at(-1)?.messageId !== command.messageId) conflict('Scroll requires the last mounted message.');
                if (command.history) {
                    const ids = issuedView.nodes.map(node => node.messageId);
                    const start = command.messageId!;
                    if (start > Math.min(...ids) || (ids.length ? Math.max(...ids) + 1 : snapshot.messages.length) - start > MAX_NODES) {
                        conflict('History loading must retain the current page within the display limit.');
                    }
                }
                if (command.action === 'sendInput') {
                    const lastMessage = snapshot.messages.at(-1);
                    admission.command.generationType = command.text === '' && selection.kind === 'character'
                        && session.settings?.power_user?.continue_on_send && lastMessage && !lastMessage.is_user && !lastMessage.is_system
                        ? 'continue' : 'normal';
                }
            }
            assertActive();
            assertCurrentLease(key, lease, surfaceId);
            if (signal?.aborted) throw commandConflict('The display command owner was aborted before dispatch.');
            if (admission.settled) return;
            if (lease.view !== issuedView) conflict('The displayed view changed during admission.');
            if (command.action === 'showCharacter') {
                const character = readCharacterSync(makeSnapshotSession(session, key), command.characterId!);
                const card = JSON.stringify(character.raw);
                if (Buffer.byteLength(card, 'utf8') > 4 * 1024 * 1024) validation('Character definition exceeds 4 MiB.');
                admission.command.character = { avatar: character.avatar, name: character.name, card };
            }
            if (command.action === 'showIconPicker') admission.command.icons = nativeIconCatalog();
            if ((command.action === 'showPopup' || command.action === 'showToast') && command.format === 'markdown') {
                const html = renderNativeMarkdown(command.text!);
                if (html.length > MAX_HTML) validation('Rendered notification HTML exceeds 262144 UTF-16 code units.');
                admission.command.html = html;
            } else if (command.action === 'showDialog' || command.action === 'showButtons' || command.action === 'showInput') {
                const html = sanitizeNativeHtml(command.text!);
                const headerHtml = command.dialog?.header === undefined ? undefined : sanitizeNativeHtml(command.dialog.header);
                if (html.length > MAX_HTML || (headerHtml !== undefined && headerHtml.length > 32_768)) validation('Rendered dialog HTML exceeds its size limit.');
                admission.command.html = html;
                if (headerHtml !== undefined) admission.command.headerHtml = headerHtml;
            }
            admission.pending = true;
            if (!loader && (command.details || command.persistent)) lease.notifications.set(admission.command.id, { assertActive, epoch, expiresAt: command.persistent ? Infinity : Date.now() + POPUP_TIMEOUT_MS });
            if (command.action === 'showEmptyGroup' || command.action === 'addOneMessage') lease.notifications.set(admission.command.id, { assertActive, epoch, expiresAt: Infinity });
            if (command.action === 'setSendButtonsEnabled' && command.generationId) {
                const record = getGeneration(command.generationId, session.handle, session.directories);
                if (record.chatId !== selection.chatId || (record.targetKind ?? 'character') !== selection.kind || record.characterId !== selection.id) conflict('The stop control target belongs to a different conversation.');
            }
        } catch (error) { rejectPrepare(error); }
    })();
    return promise.then(response => structuredClone(response));
}

export function clearNativeDisplaySurfaces(): void {
    registrationEpoch++;
    for (const lease of leases.values()) {
        lease.connected = false;
        failUnsettled(lease, 'The native display service was cleared before command dispatch.');
    }
    leases.clear();
}
