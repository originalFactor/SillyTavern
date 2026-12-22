import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from '@jest/globals';
import { NativeQuickReplyAutomation } from '../dist/src/headless/tavern-helper-quick-reply-automation.js';
import { NATIVE_QUICK_REPLY_AUTOMATIC_TRIGGERS } from '../dist/src/headless/tavern-helper-quick-replies.js';
import { NativeHelperSlash } from '../dist/src/headless/tavern-helper-slash.js';
import { createNativeVariableApi } from '../dist/src/headless/tavern-helper-variables.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';

// Exercise admission exhaustion without 128 HTTP/storage scans. Effects stand in for one external publication.
test('a full lifetime retains every consumed authorization and cannot evict an old ID into a replay', async () => {
    const automation = new NativeQuickReplyAutomation();
    const executionId = randomUUID();
    const plan = { enabled: true, revision: 'a'.repeat(64), replies: [{ scope: 'global', linkIndex: 0, replyIndex: 0, preventAutoExecute: true, setName: 'Work', label: 'one', message: '/incglobalvar count', disableSend: false }] };
    let effects = 0, first;
    const execute = owner => async () => { owner.assertActive(); effects++; return ''; };
    for (let index = 0; index < 128; index++) {
        const input = automation.input({ executionId, activationId: randomUUID(), previousActivationId: automation.snapshot()?.activationId ?? null, expectedRevision: plan.revision, confirmExecution: true });
        first ??= input;
        automation.arm(input, plan, () => {}, execute);
        // Each startup has only one settled operation; drain its microtasks, not wall-clock timers.
        while (automation.snapshot().status === 'running') await Promise.resolve();
        expect(automation.snapshot()).toMatchObject({ status: 'done', completed: 1 });
    }
    expect(effects).toBe(128);
    const current = automation.snapshot();
    const rejected = automation.input({ executionId, activationId: randomUUID(), previousActivationId: current.activationId, expectedRevision: plan.revision, confirmExecution: true });
    expect(() => automation.arm(rejected, plan, () => {}, execute)).toThrow(expect.objectContaining({ status: 409 }));
    automation.arm(first, plan, () => {}, execute);
    expect(automation.snapshot()).toEqual(current);
    expect(effects).toBe(128);
    expect(() => automation.arm({ ...first, expectedRevision: 'b'.repeat(64) }, plan, () => {}, execute)).toThrow(expect.objectContaining({ status: 409 }));
    expect(effects).toBe(128);
});

const fixtures = [];
afterEach(() => {
    for (const { automation, root } of fixtures.splice(0)) {
        automation.cancel();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

function occurrence(label, preventAutoExecute = false, extra = {}) {
    return { scope: 'global', linkIndex: 0, replyIndex: 0, preventAutoExecute, setName: 'Work', label, message: `/incglobalvar ${label}`, disableSend: false, ...extra };
}

function reviewed(replies = [], events = {}) {
    return { enabled: true, revision: 'a'.repeat(64), replies, events: Object.fromEntries(NATIVE_QUICK_REPLY_AUTOMATIC_TRIGGERS.map(trigger => [trigger, events[trigger] ?? []])) };
}

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

async function drained(automation) {
    for (let turn = 0; turn < 500; turn++) {
        if (automation.snapshot().status !== 'running') return automation.snapshot();
        await Promise.resolve();
    }
    throw Error('Quick Reply startup did not drain its bounded microtasks.');
}

// Use the real automatic Quick Reply and Slash executors with durable global variables.
// The optional callback controls event causality/awaits, not command implementations.
function nativeFixture(plan, selected, callback) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-qr-events-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { extension_settings: { variables: { global: {} } } });
    const automation = new NativeQuickReplyAutomation();
    fixtures.push({ automation, root });
    const session = { handle: randomUUID(), directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
    const executionId = randomUUID();
    let disposed = 0;
    const createExecutor = owner => {
        const host = { session: () => session, selection: () => ({}), assertActive: owner.assertActive, applyMacroLike: text => text,
            emit: async () => { throw Error('This fixture admits only explicitly emitted automatic events.'); },
            diagnostic: message => { throw Error(message); } };
        const unavailable = () => { throw Error('This fixture admits only durable global variables.'); };
        const variables = createNativeVariableApi({ ...host, script: unavailable, scope: unavailable, persistScript: unavailable });
        const slash = new NativeHelperSlash(randomUUID(), host, { getVariables: variables.get, replaceVariables: variables.replace, getPresetNames: unavailable, getLoadedPresetName: unavailable }, text => text);
        owner.own(() => { disposed++; slash.dispose(); });
        return reply => callback ? callback(reply, () => slash.executeQuickReply(reply), owner) : slash.executeQuickReply(reply);
    };
    const authorize = events => automation.input({ executionId, activationId: randomUUID(), previousActivationId: automation.snapshot()?.activationId ?? null, expectedRevision: plan.revision, confirmExecution: true, ...(events === undefined ? {} : { events }) });
    const input = authorize(selected);
    const arm = value => automation.arm(value, plan, () => {}, createExecutor);
    arm(input);
    return { automation, input, arm, authorize, executionId, variables: () => readSettings(directories).extension_settings.variables.global, disposed: () => disposed };
}

test('event authorization rejects unknown, duplicate and non-array events before admission', () => {
    const automation = new NativeQuickReplyAutomation();
    const base = { executionId: randomUUID(), activationId: randomUUID(), previousActivationId: null, expectedRevision: 'a'.repeat(64), confirmExecution: true };
    for (const events of [['startup'], ['user', 'user'], ['User'], ['worldInfo', 1], 'user', null, {}]) {
        expect(() => automation.input({ ...base, events })).toThrow(expect.objectContaining({ status: 400 }));
    }
    expect(automation.snapshot()).toBeNull();
});

test.each([undefined, []])('startup-only authorization %p disposes and cannot be revived by events', async selected => {
    const fixture = nativeFixture(reviewed([occurrence('startup')], { user: [occurrence('user')] }), selected);
    expect(await drained(fixture.automation)).toMatchObject({ status: 'done', completed: 1, total: 1 });
    expect(fixture.disposed()).toBe(1);
    expect(fixture.automation.accepts('user')).toBe(false);
    await fixture.automation.emit('user');
    fixture.arm(fixture.input);
    expect(fixture.variables()).toEqual({ startup: 1 });
    expect(fixture.automation.snapshot()).not.toHaveProperty('events');
});

test('selected events retain one executor and repeat frozen ordered occurrences without replaying startup', async () => {
    const plan = reviewed([occurrence('startup')], {
        user: [occurrence('first'), occurrence('second', false, { replyIndex: 1 })], ai: [occurrence('unselected')],
    });
    const order = [];
    const fixture = nativeFixture(plan, ['user'], async (reply, execute) => { const result = await execute(); order.push(reply.label); return result; });
    await drained(fixture.automation);
    expect(fixture.automation.snapshot()).toMatchObject({ status: 'listening', completed: 1, total: 1, events: ['user'] });
    expect(fixture.automation.snapshot()).not.toHaveProperty('finishedAt');
    expect(fixture.disposed()).toBe(0);
    expect(fixture.automation.accepts('user')).toBe(true);
    expect(fixture.automation.accepts('ai')).toBe(false);
    plan.events.user[0].message = '/incglobalvar unauthorized_mutation';
    await fixture.automation.emit('ai');
    await fixture.automation.emit('user');
    await fixture.automation.emit('user');
    fixture.arm(fixture.input);
    expect(fixture.variables()).toEqual({ startup: 1, first: 2, second: 2 });
    expect(order).toEqual(['startup', 'first', 'second', 'first', 'second']);
    expect(fixture.automation.snapshot()).toMatchObject({ status: 'listening', completed: 5, total: 5, diagnostics: [] });
    fixture.automation.stop({ executionId: fixture.executionId, activationId: fixture.input.activationId }, fixture.executionId);
    expect(fixture.disposed()).toBe(1);
    expect(fixture.automation.accepts('user')).toBe(false);
});

test('nested false permits awaited events, true suppresses only its frame and finally restores its caller', async () => {
    let automation;
    const fixture = nativeFixture(reviewed([], {
        user: [occurrence('outer')], ai: [occurrence('blocked', true)], chatChanged: [occurrence('child')], newChat: [occurrence('root_blocked', true)],
    }), ['user', 'ai', 'chatChanged', 'newChat'], async (reply, execute) => {
        const result = await execute();
        if (reply.label === 'outer') { await automation.emit('ai'); await automation.emit('chatChanged'); }
        if (reply.label === 'blocked') await automation.emit('chatChanged');
        if (reply.label === 'root_blocked') await automation.emit('ai');
        return result;
    });
    automation = fixture.automation;
    await drained(automation);
    await automation.emit('user');
    await automation.emit('newChat');
    expect(fixture.variables()).toEqual({ outer: 1, blocked: 1, child: 1, root_blocked: 1 });
    expect(automation.snapshot()).toMatchObject({ status: 'listening', total: 4, completed: 4, diagnostics: [] });
});

test('startup occurrences participate in the same nested prevention semantics', async () => {
    let automation;
    const fixture = nativeFixture(reviewed([occurrence('prevented', true), occurrence('allowed')], { user: [occurrence('event', true)] }), ['user'], async (_reply, execute) => {
        const result = await execute();
        await automation.emit('user');
        return result;
    });
    automation = fixture.automation;
    await drained(automation);
    expect(fixture.variables()).toEqual({ prevented: 1, allowed: 1, event: 1 });
    expect(automation.snapshot()).toMatchObject({ status: 'listening', completed: 3, total: 3, diagnostics: [] });
});

test('world-info exact truthy IDs execute each configured occurrence once despite duplicate activations', async () => {
    const shared = occurrence('shared', false, { automationId: ' exact ' });
    const fixture = nativeFixture(reviewed([], { worldInfo: [shared, { ...shared, scope: 'chat', linkIndex: 1 }, occurrence('trimmed', false, { automationId: 'exact' }), occurrence('empty', false, { automationId: '' })] }), ['worldInfo']);
    await drained(fixture.automation);
    for (const entries of [undefined, {}, [{ automationId: '' }, null], [{ automationId: 1 }]]) await fixture.automation.emit('worldInfo', entries);
    await fixture.automation.emit('worldInfo', [{ automationId: ' exact ' }, { automationId: ' exact ' }, { automationId: 'unmatched' }]);
    expect(fixture.variables()).toEqual({ shared: 2 });
    await fixture.automation.emit('worldInfo', [{ automationId: 'exact' }]);
    expect(fixture.variables()).toEqual({ shared: 2, trimmed: 1 });
    expect(fixture.automation.snapshot()).toMatchObject({ completed: 3, total: 3 });
});

test('throwing nested callbacks report once, continue source order and clean prevention before the next event', async () => {
    let automation;
    const fixture = nativeFixture(reviewed([], { user: [occurrence('outer')], ai: [occurrence('throwing', true), occurrence('tail')], chatChanged: [occurrence('after')] }), ['user', 'ai', 'chatChanged'], async (reply, execute) => {
        const result = await execute();
        if (reply.label === 'outer') { await automation.emit('ai'); await automation.emit('chatChanged'); }
        if (reply.label === 'throwing') throw Error('callback failed after durable effect');
        return result;
    });
    automation = fixture.automation;
    await drained(automation);
    await automation.emit('user');
    await automation.emit('chatChanged');
    expect(fixture.variables()).toEqual({ outer: 1, throwing: 1, tail: 1, after: 2 });
    expect(automation.snapshot()).toMatchObject({ status: 'listening', total: 5, completed: 5, diagnostics: [expect.stringContaining('callback failed after durable effect')] });
});

test('independent concurrent emissions queue instead of borrowing a suspended prevention frame', async () => {
    const entered = deferred(), release = deferred();
    const fixture = nativeFixture(reviewed([], { user: [occurrence('suspended', true)], ai: [occurrence('independent')] }), ['user', 'ai'], async (reply, execute) => {
        if (reply.label === 'suspended') { entered.resolve(); await release.promise; }
        return execute();
    });
    await drained(fixture.automation);
    const first = fixture.automation.emit('user');
    await entered.promise;
    const second = fixture.automation.emit('ai');
    expect(fixture.variables()).toEqual({});
    expect(fixture.automation.snapshot()).toMatchObject({ total: 2, completed: 0 });
    release.resolve();
    await Promise.all([first, second]);
    expect(fixture.variables()).toEqual({ suspended: 1, independent: 1 });
    expect(fixture.automation.snapshot()).toMatchObject({ total: 2, completed: 2, diagnostics: [] });
});

test('stopping during an await disposes effects, drops queued work and suppresses late callbacks', async () => {
    const entered = deferred(), release = deferred();
    let automation;
    const fixture = nativeFixture(reviewed([], { user: [occurrence('late'), occurrence('later')], ai: [occurrence('queued')] }), ['user', 'ai'], async (reply, execute) => {
        if (reply.label === 'late') { entered.resolve(); await release.promise; await automation.emit('ai'); }
        return execute();
    });
    automation = fixture.automation;
    await drained(automation);
    const first = automation.emit('user');
    await entered.promise;
    const queued = automation.emit('ai');
    automation.stop({ executionId: fixture.executionId, activationId: fixture.input.activationId }, fixture.executionId);
    expect(fixture.disposed()).toBe(1);
    release.resolve();
    await Promise.all([first, queued]);
    await automation.emit('user');
    fixture.arm(fixture.input);
    expect(fixture.variables()).toEqual({});
    expect(automation.snapshot()).toMatchObject({ status: 'cancelled', total: 3, completed: 0 });
});

test('replacement cannot inherit an old suspended callback or replay its approved events', async () => {
    const entered = deferred(), release = deferred();
    let automation;
    const fixture = nativeFixture(reviewed([], { user: [occurrence('old')], ai: [occurrence('current')] }), ['user'], async (reply, execute) => {
        if (reply.label === 'old') { entered.resolve(); await release.promise; await automation.emit('ai'); }
        return execute();
    });
    automation = fixture.automation;
    await drained(automation);
    const old = automation.emit('user');
    await entered.promise;
    const next = fixture.authorize(['ai']);
    fixture.arm(next);
    await drained(automation);
    expect(fixture.disposed()).toBe(1);
    release.resolve();
    await old;
    expect(fixture.variables()).toEqual({});
    fixture.arm(fixture.input);
    expect(automation.snapshot().activationId).toBe(next.activationId);
    await automation.emit('user');
    await automation.emit('ai');
    expect(fixture.variables()).toEqual({ current: 1 });
    expect(automation.snapshot()).toMatchObject({ status: 'listening', events: ['ai'], total: 1, completed: 1 });
});

test('activation identity includes its selected events and duplicate arms remain observation only', async () => {
    const fixture = nativeFixture(reviewed([occurrence('startup')], { user: [occurrence('event')] }), ['user']);
    await drained(fixture.automation);
    for (const events of [[], ['ai'], ['user', 'ai']]) {
        const changed = fixture.automation.input({ ...fixture.input, events });
        expect(() => fixture.arm(changed)).toThrow(expect.objectContaining({ status: 409 }));
    }
    fixture.input.events.push('ai');
    expect(() => fixture.arm(fixture.input)).toThrow(expect.objectContaining({ status: 409 }));
    fixture.input.events.pop();
    fixture.arm(fixture.input);
    await fixture.automation.emit('user');
    expect(fixture.variables()).toEqual({ startup: 1, event: 1 });
    expect(fixture.disposed()).toBe(0);
});

test('recursive callbacks are bounded without poisoning later independent activations', async () => {
    let automation, recurse = true;
    const fixture = nativeFixture(reviewed([], { user: [occurrence('recursive')] }), ['user'], async (_reply, execute) => {
        const result = await execute();
        if (recurse) await automation.emit('user');
        return result;
    });
    automation = fixture.automation;
    await drained(automation);
    await automation.emit('user');
    const before = fixture.variables().recursive;
    expect(before).toBeGreaterThan(1);
    expect(before).toBeLessThanOrEqual(32);
    expect(automation.snapshot()).toMatchObject({ total: before, status: 'error', diagnostics: [expect.stringContaining('limit reached')] });
    recurse = false;
    await automation.emit('user');
    expect(fixture.variables().recursive).toBe(before);
    fixture.arm(fixture.authorize(['user']));
    await drained(automation);
    await automation.emit('user');
    expect(fixture.variables().recursive).toBe(before + 1);
});

test('parallel nested callbacks keep prevention local to each asynchronous branch', async () => {
    const entered = deferred(), release = deferred();
    let automation;
    const fixture = nativeFixture(reviewed([], {
        user: [occurrence('parent')], ai: [occurrence('preventing', true)], chatChanged: [occurrence('sibling')], newChat: [occurrence('grandchild')],
    }), ['user', 'ai', 'chatChanged', 'newChat'], async (reply, execute) => {
        const result = await execute();
        if (reply.label === 'parent') {
            const blocking = automation.emit('ai');
            await entered.promise;
            await automation.emit('chatChanged');
            release.resolve();
            await blocking;
        }
        if (reply.label === 'preventing') {
            entered.resolve();
            await release.promise;
            await automation.emit('newChat');
        }
        if (reply.label === 'sibling') await automation.emit('newChat');
        return result;
    });
    automation = fixture.automation;
    await drained(automation);
    await automation.emit('user');
    expect(fixture.variables()).toEqual({ parent: 1, preventing: 1, sibling: 1, grandchild: 1 });
    expect(automation.snapshot()).toMatchObject({ status: 'listening', completed: 4, total: 4, diagnostics: [] });
});

test('pending event exhaustion revokes blocked work instead of dropping a trigger silently', async () => {
    const entered = deferred(), release = deferred();
    const fixture = nativeFixture(reviewed([], { user: [occurrence('queued')] }), ['user'], async (_reply, execute) => {
        entered.resolve(); await release.promise; return execute();
    });
    await drained(fixture.automation);
    const jobs = [fixture.automation.emit('user')];
    await entered.promise;
    for (let index = 1; index < 129; index++) jobs.push(fixture.automation.emit('user'));
    expect(fixture.automation.snapshot()).toMatchObject({ status: 'error', total: 128, diagnostics: [expect.stringContaining('pending work limit')] });
    release.resolve(); await Promise.all(jobs);
    expect(fixture.variables()).toEqual({}); expect(fixture.disposed()).toBe(1);
});

test('causal occurrence exhaustion stops a large nested batch before repeating its first external write', async () => {
    let automation;
    const fixture = nativeFixture(reviewed([], { user: Array.from({ length: 4096 }, () => occurrence('bounded')) }), ['user'], async (_reply, execute) => {
        const result = await execute(); await automation.emit('user'); return result;
    });
    automation = fixture.automation; await drained(automation); await automation.emit('user');
    expect(fixture.variables()).toEqual({ bounded: 1 });
    expect(automation.snapshot()).toMatchObject({ status: 'error', total: 4096, diagnostics: [expect.stringContaining('work limit reached')] });
    expect(fixture.disposed()).toBe(1);
});
