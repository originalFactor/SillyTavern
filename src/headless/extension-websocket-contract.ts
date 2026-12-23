import crypto from 'node:crypto';

export const EXTENSION_BROWSER_IPC_VERSION = 1 as const;
export const EXTENSION_BROWSER_IPC_MAX_PAYLOAD_BYTES = 256 * 1024;
export const EXTENSION_BROWSER_IPC_MAX_OBSERVATION_BYTES = 512 * 1024;
export const EXTENSION_BROWSER_IPC_MAX_DEADLINE_MS = 30_000;
export const EXTENSION_BROWSER_IPC_MAX_PENDING = 16;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/i;

export type ExtensionBrowserIpcCapability = 'dom' | 'data' | 'generation';
export type ExtensionBrowserIpcSelection = {
    characterId?: string;
    groupId?: string;
    chatId?: string;
};
export type ExtensionBrowserIpcOperation = 'initAuthorsNote' | 'printMessages' | 'reloadCurrentChat' | 'setSendButtonsEnabled';
export type ExtensionBrowserIpcTerminal = 'applied' | 'rejected' | 'stale' | 'cancelled' | 'unknown';

export type ExtensionBrowserIpcOperationSpec = {
    capability: ExtensionBrowserIpcCapability;
    requiresSelection: boolean;
    mutation: boolean;
    maxPayloadBytes: number;
};

export const EXTENSION_BROWSER_IPC_OPERATIONS: Readonly<Record<ExtensionBrowserIpcOperation, ExtensionBrowserIpcOperationSpec>> = Object.freeze({
    initAuthorsNote: Object.freeze({ capability: 'dom', requiresSelection: true, mutation: false, maxPayloadBytes: 1024 }),
    printMessages: Object.freeze({ capability: 'dom', requiresSelection: true, mutation: false, maxPayloadBytes: 1024 }),
    reloadCurrentChat: Object.freeze({ capability: 'dom', requiresSelection: true, mutation: false, maxPayloadBytes: 1024 }),
    setSendButtonsEnabled: Object.freeze({ capability: 'dom', requiresSelection: false, mutation: false, maxPayloadBytes: 1024 }),
});

export type ExtensionBrowserIpcRequest = {
    version: typeof EXTENSION_BROWSER_IPC_VERSION;
    type: 'operation-request';
    operation: ExtensionBrowserIpcOperation;
    operationId: string;
    sequence: number;
    ownerId: string;
    executionId: string;
    surfaceEpoch: string;
    grantRevision: string;
    selection?: ExtensionBrowserIpcSelection;
    deadlineMs: number;
    payload: Record<string, unknown>;
    expectedRevision?: string;
    receiptKey?: string;
};

export type ExtensionBrowserIpcReceipt = {
    version: typeof EXTENSION_BROWSER_IPC_VERSION;
    type: 'operation-receipt';
    operation: ExtensionBrowserIpcOperation;
    operationId: string;
    sequence: number;
    ownerId: string;
    executionId: string;
    surfaceEpoch: string;
    status: ExtensionBrowserIpcTerminal;
    observation?: Readonly<Record<string, unknown>>;
    error?: string;
};

function invalid(message: string): never { throw new TypeError(`Invalid extension browser IPC ${message}.`); }
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function string(value: unknown, name: string, max: number): string { if (typeof value !== 'string' || !value.length || value.length > max) invalid(name); return value; }
function uuid(value: unknown, name: string): string { if (typeof value !== 'string' || !UUID.test(value)) invalid(name); return value; }
function hash(value: unknown, name: string): string { if (typeof value !== 'string' || !HASH.test(value)) invalid(name); return value; }
function integer(value: unknown, name: string, min: number, max: number): number {
    if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) invalid(name);
    return Number(value);
}
function bytes(value: unknown): number { return Buffer.byteLength(JSON.stringify(value)); }
function deepFreeze<T>(value: T): T {
    if (value && typeof value === 'object') {
        Object.freeze(value);
        for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    }
    return value;
}

function selection(value: unknown): ExtensionBrowserIpcSelection {
    if (!object(value) || Object.keys(value).some(key => !['characterId', 'groupId', 'chatId'].includes(key))) invalid('selection');
    const result: ExtensionBrowserIpcSelection = {};
    for (const key of ['characterId', 'groupId', 'chatId'] as const) if (value[key] !== undefined) result[key] = string(value[key], `selection.${key}`, 512);
    if (!result.characterId && !result.groupId && !result.chatId) invalid('selection');
    if (result.characterId && result.groupId) invalid('selection');
    if (result.groupId && !result.chatId) invalid('selection');
    return result;
}

function payload(operation: ExtensionBrowserIpcOperation, value: unknown): Record<string, unknown> {
    if (!object(value)) invalid('payload');
    const keys = Object.keys(value);
    if (operation !== 'setSendButtonsEnabled' && keys.length) invalid('payload');
    if (operation === 'setSendButtonsEnabled' && (keys.length !== 1 || typeof value.enabled !== 'boolean')) invalid('payload');
    return value;
}

export function parseExtensionBrowserIpcRequest(value: unknown): ExtensionBrowserIpcRequest {
    if (!object(value) || value.version !== EXTENSION_BROWSER_IPC_VERSION || value.type !== 'operation-request') invalid('request envelope');
    const operation = value.operation;
    if (typeof operation !== 'string' || !Object.hasOwn(EXTENSION_BROWSER_IPC_OPERATIONS, operation)) invalid('operation');
    const spec = EXTENSION_BROWSER_IPC_OPERATIONS[operation as ExtensionBrowserIpcOperation];
    const request = {
        version: EXTENSION_BROWSER_IPC_VERSION, type: 'operation-request' as const, operation: operation as ExtensionBrowserIpcOperation,
        operationId: uuid(value.operationId, 'operationId'), sequence: integer(value.sequence, 'sequence', 1, Number.MAX_SAFE_INTEGER), ownerId: uuid(value.ownerId, 'ownerId'),
        executionId: uuid(value.executionId, 'executionId'), surfaceEpoch: string(value.surfaceEpoch, 'surfaceEpoch', 128),
        grantRevision: hash(value.grantRevision, 'grantRevision'), deadlineMs: integer(value.deadlineMs, 'deadlineMs', 1, EXTENSION_BROWSER_IPC_MAX_DEADLINE_MS),
        payload: payload(operation as ExtensionBrowserIpcOperation, value.payload),
        ...(value.selection === undefined ? {} : { selection: selection(value.selection) }),
        ...(value.expectedRevision === undefined ? {} : { expectedRevision: hash(value.expectedRevision, 'expectedRevision') }),
        ...(value.receiptKey === undefined ? {} : { receiptKey: string(value.receiptKey, 'receiptKey', 128) }),
    } satisfies ExtensionBrowserIpcRequest;
    if (spec.requiresSelection && !request.selection) invalid('selection');
    if (spec.mutation && (!request.expectedRevision || !request.receiptKey)) invalid('mutation identity');
    if (bytes(request.payload) > spec.maxPayloadBytes || bytes(request) > EXTENSION_BROWSER_IPC_MAX_PAYLOAD_BYTES) invalid('request size');
    return request;
}

export function parseExtensionBrowserIpcReceipt(value: unknown, request?: ExtensionBrowserIpcRequest): ExtensionBrowserIpcReceipt {
    if (!object(value) || value.version !== EXTENSION_BROWSER_IPC_VERSION || value.type !== 'operation-receipt') invalid('receipt envelope');
    const operation = value.operation;
    if (typeof operation !== 'string' || !Object.hasOwn(EXTENSION_BROWSER_IPC_OPERATIONS, operation)) invalid('operation');
    const status = value.status;
    if (!['applied', 'rejected', 'stale', 'cancelled', 'unknown'].includes(String(status))) invalid('status');
    const receipt: ExtensionBrowserIpcReceipt = {
        version: EXTENSION_BROWSER_IPC_VERSION, type: 'operation-receipt', operation: operation as ExtensionBrowserIpcOperation,
        operationId: uuid(value.operationId, 'operationId'), sequence: integer(value.sequence, 'sequence', 1, Number.MAX_SAFE_INTEGER), ownerId: uuid(value.ownerId, 'ownerId'),
        executionId: uuid(value.executionId, 'executionId'), surfaceEpoch: string(value.surfaceEpoch, 'surfaceEpoch', 128), status: status as ExtensionBrowserIpcTerminal,
        ...(value.observation === undefined ? {} : { observation: deepFreeze(object(value.observation) ? value.observation : invalid('observation')) }),
        ...(value.error === undefined ? {} : { error: string(value.error, 'error', 4096) }),
    };
    if (receipt.observation && bytes(receipt.observation) > EXTENSION_BROWSER_IPC_MAX_OBSERVATION_BYTES) invalid('observation size');
    if (bytes(receipt) > EXTENSION_BROWSER_IPC_MAX_PAYLOAD_BYTES) invalid('receipt size');
    if (request && (receipt.operation !== request.operation || receipt.operationId !== request.operationId || receipt.sequence !== request.sequence || receipt.ownerId !== request.ownerId || receipt.executionId !== request.executionId || receipt.surfaceEpoch !== request.surfaceEpoch)) invalid('receipt identity');
    return deepFreeze(receipt);
}

export function extensionBrowserIpcQueueAvailable(pending: number): boolean {
    return Number.isSafeInteger(pending) && pending >= 0 && pending < EXTENSION_BROWSER_IPC_MAX_PENDING;
}

export function isNextExtensionBrowserIpcSequence(previous: number, next: unknown): next is number {
    return Number.isSafeInteger(previous) && previous >= 0 && Number.isSafeInteger(next) && next === previous + 1;
}

export function createExtensionBrowserIpcOperationId(): string { return crypto.randomUUID(); }
