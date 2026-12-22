import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from '@jest/globals';
import { admitNativeQuickReplyExecution, finishNativeQuickReplyExecution, markNativeQuickReplyUnknown } from '../dist/src/headless/tavern-helper-quick-reply-operations.js';

const roots = [];
const session = root => ({ handle: 'quick-reply-operations', directories: { root } });
const input = (requestId, executionId, index = 0) => ({ requestId, executionId, expectedRevision: 'a'.repeat(64), index });
const uuid = (suffix = '1') => `00000000-0000-4000-8000-00000000000${suffix}`;

afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe('durable native QuickReply operation ownership', () => {
    test('admits once and returns the exact completed receipt without replaying', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-quick-reply-operation-')); roots.push(root);
        const account = session(root), first = input(uuid('1'), uuid('2'));
        expect(admitNativeQuickReplyExecution(account, first)).toMatchObject({ kind: 'fresh' });
        const completed = finishNativeQuickReplyExecution(account, { requestId: first.requestId, executionId: first.executionId, state: 'done', output: 'ok' });
        expect(completed).toEqual({ state: 'done', requestId: first.requestId, output: 'ok' });
        expect(admitNativeQuickReplyExecution(account, first)).toEqual({ kind: 'receipt', receipt: completed });
        expect(finishNativeQuickReplyExecution(account, { requestId: first.requestId, executionId: first.executionId, state: 'done', output: 'ok' })).toEqual(completed);
    });

    test('conflicting caller reuse and interrupted pending work are permanently fenced', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-quick-reply-operation-')); roots.push(root);
        const account = session(root), first = input(uuid('3'), uuid('4'));
        expect(admitNativeQuickReplyExecution(account, first)).toMatchObject({ kind: 'fresh' });
        expect(() => admitNativeQuickReplyExecution(account, { ...first, index: 1 })).toThrow(/different button inputs/);
        const unknown = markNativeQuickReplyUnknown(account, { requestId: first.requestId, executionId: first.executionId });
        expect(unknown.state).toBe('unknown');
        expect(admitNativeQuickReplyExecution(account, first)).toEqual({ kind: 'receipt', receipt: unknown });
        expect(finishNativeQuickReplyExecution(account, { requestId: first.requestId, executionId: first.executionId, state: 'done', output: 'late' })).toEqual(unknown);
    });
});
