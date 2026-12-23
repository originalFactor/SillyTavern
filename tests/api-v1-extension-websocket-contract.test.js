import { describe, expect, test } from '@jest/globals';
import {
    EXTENSION_BROWSER_IPC_VERSION,
    EXTENSION_BROWSER_IPC_MAX_PAYLOAD_BYTES,
    EXTENSION_BROWSER_IPC_MAX_PENDING,
    extensionBrowserIpcQueueAvailable,
    isNextExtensionBrowserIpcSequence,
    parseExtensionBrowserIpcReceipt,
    parseExtensionBrowserIpcRequest,
} from '../dist/src/headless/extension-websocket-contract.js';

const uuid = '11111111-1111-4111-8111-111111111111';
const executionId = '22222222-2222-4222-8222-222222222222';
const request = (overrides = {}) => ({
    version: EXTENSION_BROWSER_IPC_VERSION,
    type: 'operation-request',
    operation: 'initAuthorsNote',
    operationId: uuid,
    sequence: 1,
    ownerId: uuid,
    executionId,
    surfaceEpoch: 'surface-1',
    grantRevision: 'a'.repeat(64),
    selection: { characterId: 'character-1', chatId: 'chat-1' },
    deadlineMs: 10_000,
    payload: {},
    ...overrides,
});

describe('extension browser IPC catalog and schemas', () => {
    test('accepts a versioned, owner-bound request and rejects an unscoped operation', () => {
        expect(parseExtensionBrowserIpcRequest(request())).toMatchObject({ operation: 'initAuthorsNote', sequence: 1 });
        expect(() => parseExtensionBrowserIpcRequest(request({ selection: undefined }))).toThrow('selection');
        expect(() => parseExtensionBrowserIpcRequest(request({ operation: 'not-allowlisted' }))).toThrow('operation');
    });

    test('enforces operation payload schemas and bounded frames', () => {
        expect(parseExtensionBrowserIpcRequest(request({ operation: 'setSendButtonsEnabled', selection: undefined, payload: { enabled: true } }))).toMatchObject({ operation: 'setSendButtonsEnabled' });
        expect(parseExtensionBrowserIpcRequest(request({ operation: 'reloadCurrentChat' }))).toMatchObject({ operation: 'reloadCurrentChat', payload: {} });
        expect(() => parseExtensionBrowserIpcRequest(request({ operation: 'reloadCurrentChat', payload: { extra: true } }))).toThrow('payload');
        expect(() => parseExtensionBrowserIpcRequest(request({ operation: 'reloadCurrentChat', selection: undefined }))).toThrow('selection');
        expect(() => parseExtensionBrowserIpcRequest(request({ operation: 'setSendButtonsEnabled', payload: { enabled: 'true' } }))).toThrow('payload');
        expect(() => parseExtensionBrowserIpcRequest(request({ payload: { extra: 'x' } }))).toThrow('payload');
        expect(() => parseExtensionBrowserIpcRequest(request({ surfaceEpoch: 'x'.repeat(129) }))).toThrow('surfaceEpoch');
        expect(EXTENSION_BROWSER_IPC_MAX_PAYLOAD_BYTES).toBe(256 * 1024);
        expect(EXTENSION_BROWSER_IPC_MAX_PENDING).toBe(16);
        expect(extensionBrowserIpcQueueAvailable(15)).toBe(true);
        expect(extensionBrowserIpcQueueAvailable(16)).toBe(false);
        expect(isNextExtensionBrowserIpcSequence(4, 5)).toBe(true);
        expect(isNextExtensionBrowserIpcSequence(4, 6)).toBe(false);
    });

    test('binds receipts to the exact request and freezes observations', () => {
        const parsed = parseExtensionBrowserIpcRequest(request());
        const receipt = parseExtensionBrowserIpcReceipt({
            version: EXTENSION_BROWSER_IPC_VERSION,
            type: 'operation-receipt',
            operation: 'initAuthorsNote',
            operationId: uuid,
            sequence: 1,
            ownerId: uuid,
            executionId,
            surfaceEpoch: 'surface-1',
            status: 'applied',
            observation: { mounted: true },
        }, parsed);
        expect(Object.isFrozen(receipt)).toBe(true);
        expect(Object.isFrozen(receipt.observation)).toBe(true);
        expect(() => parseExtensionBrowserIpcReceipt({ ...receipt, executionId: uuid }, parsed)).toThrow('receipt identity');
        expect(() => parseExtensionBrowserIpcReceipt({ ...receipt, surfaceEpoch: 'replacement-surface' }, parsed)).toThrow('receipt identity');
        expect(() => parseExtensionBrowserIpcReceipt({ ...receipt, operation: 'unknown-operation' }, parsed)).toThrow('operation');
        expect(() => parseExtensionBrowserIpcReceipt({ ...receipt, status: 'unknown' }, parsed)).not.toThrow();
    });

    test('rejects malformed, oversized, and stale-identity receipts before dispatch can consume them', () => {
        const parsed = parseExtensionBrowserIpcRequest(request());
        expect(() => parseExtensionBrowserIpcReceipt({
            version: EXTENSION_BROWSER_IPC_VERSION, type: 'operation-receipt', operation: 'initAuthorsNote', operationId: uuid,
            sequence: 2, ownerId: uuid, executionId, surfaceEpoch: 'surface-1', status: 'applied',
        }, parsed)).toThrow('receipt identity');
        expect(() => parseExtensionBrowserIpcReceipt({
            version: EXTENSION_BROWSER_IPC_VERSION, type: 'operation-receipt', operation: 'initAuthorsNote', operationId: uuid,
            sequence: 1, ownerId: uuid, executionId, surfaceEpoch: 'surface-1', status: 'applied', observation: { value: 'x'.repeat(600_000) },
        }, parsed)).toThrow('observation size');
        expect(() => parseExtensionBrowserIpcRequest(request({ version: 2 }))).toThrow('request envelope');
        expect(() => parseExtensionBrowserIpcRequest(request({ deadlineMs: 0 }))).toThrow('deadlineMs');
        expect(() => parseExtensionBrowserIpcRequest(request({ deadlineMs: 30_001 }))).toThrow('deadlineMs');
    });
});
