import fs from 'node:fs';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

function clientModule(file) {
    const source = fs.readFileSync(new URL('../client/lib/' + file, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const exports = {};
    new Function('exports', 'require', outputText)(exports, specifier => {
        if (!specifier.startsWith('./')) throw Error(`Unexpected client dependency: ${specifier}`);
        return clientModule(specifier.slice(2) + '.ts');
    });
    return exports;
}
const { createBrowserGenerationConsentCoordinator } = clientModule('tavern-helper-browser-generation-consent.ts');
const { pendingKey } = clientModule('workspace.ts');
const owner = { ownerId: 'owner', executionId: 'execution', grantRevision: 'revision', selection: { characterId: 'Ada', chatId: 'main' } };
const token = 'a'.repeat(64);
const speaker = { id: 'Guest (2)', name: 'Zoë', avatar: 'Guest (2).png', revision: 'c'.repeat(64) };
const callback = (callbackId = 'consent') => ({ state: 'callback', kind: 'sourceConsent', callbackId, macroEpoch: 1 });
const request = { invocationId: 'source-invocation' };
const proposal = (body = { ...request, callbackId: 'consent' }) => ({
    invocationId: body.invocationId, callbackId: body.callbackId, approvalToken: token,
    clientRequestId: `caller:${body.invocationId}:${body.callbackId}`, requestId: `request:${body.callbackId}`,
    type: 'normal', text: '  <b>Literal source input</b>\n{{unchanged}}  ',
    target: { kind: 'character', id: 'Ada', chatId: 'main' }, expiresAt: Date.now() + 20_000, transcriptRevision: 'b'.repeat(64),
});
const receipt = body => ({
    state: body.approve ? 'authorized' : 'cancelled', invocationId: body.invocationId, callbackId: body.callbackId,
    clientRequestId: `caller:${body.invocationId}:${body.callbackId}`, requestId: `request:${body.callbackId}`,
});
const flush = async () => { for (let index = 0; index < 12; index++) await Promise.resolve(); };
let fixtures;
function fixture(overrides = {}) {
    const calls = [], prompts = [], saved = new Map(), failures = [], decisions = [];
    let live = true;
    const options = {
        owner: overrides.owner ?? owner, base: 'http://127.0.0.1:8000', active: () => live,
        storage: { setItem(key, value) { saved.set(key, value); } },
        prompt: value => prompts.push(value), failed: error => failures.push(error), decided: value => decisions.push(value),
        api: async (path, init) => {
            const body = init?.body && JSON.parse(init.body); calls.push({ path, body });
            if (path.endsWith('/prepare')) return overrides.prepare ? overrides.prepare(body) : proposal(body);
            if (path === '/session') return overrides.account ? overrides.account() : { handle: 'alice' };
            if (path.endsWith('/decide')) {
                if (body.approve) {
                    const key = pendingKey(options.base, 'alice', { clientRequestId: receipt(body).clientRequestId });
                    expect(JSON.parse(saved.get(key))).toEqual({ clientRequestId: receipt(body).clientRequestId, characterId: 'Ada', chatId: 'main', targetKind: 'character' });
                }
                return overrides.decide ? overrides.decide(body) : receipt(body);
            }
            throw Error('Unexpected consent endpoint');
        },
    };
    if (overrides.storage) options.storage = overrides.storage;
    const coordinator = createBrowserGenerationConsentCoordinator(options);
    const f = { coordinator, options, calls, prompts, saved, failures, decisions,
        disconnect() { live = false; },
        poll(result = callback(), args = request) { return coordinator.intercept(args, result); },
        confirm(callbackId = 'consent') { coordinator.confirm(request.invocationId, callbackId); },
        cancel(callbackId = 'consent') { coordinator.cancel(request.invocationId, callbackId); },
        posts(action) { return calls.filter(call => call.path.endsWith('/' + action)); },
    };
    fixtures.push(f); return f;
}
beforeEach(() => { fixtures = []; jest.useFakeTimers(); jest.setSystemTime(new Date('2026-01-01T00:00:00Z')); });
afterEach(async () => { for (const f of fixtures) f.coordinator.dispose(); await flush(); jest.useRealTimers(); });

describe('independent trusted-parent source generation consent', () => {
    test('guest callback-shaped arguments cannot launch consent, while a real poll callback is suppressed and deduplicated', async () => {
        const f = fixture();
        expect(f.poll({ state: 'pending' }, { ...request, ...callback(), approve: true, approvalToken: token })).toEqual({ state: 'pending' });
        await flush();
        expect(f.calls).toEqual([]); expect(f.prompts).toEqual([]);
        expect(f.poll()).toEqual({ state: 'pending' });
        expect(f.poll()).toEqual({ state: 'pending' });
        await flush(); f.poll(); await flush();
        expect(f.posts('prepare')).toHaveLength(1);
        expect(f.posts('prepare')[0].body).toEqual({ ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision, ...request, callbackId: 'consent' });
        expect(f.prompts).toHaveLength(1);
        expect(f.prompts[0]).toMatchObject({ text: proposal().text, requestId: proposal().requestId, clientRequestId: proposal().clientRequestId, submitting: false });
        expect(f.prompts[0]).not.toHaveProperty('approvalToken');
        expect(f.posts('decide')).toEqual([]); expect(f.saved.size).toBe(0);
    });

    test.each(['normal', 'regenerate', 'continue', 'swipe', 'impersonate'])('requires one explicit decision for a %s request and preserves source execution', async type => {
        const f = fixture({ prepare: body => ({ ...proposal(body), type }) });
        f.poll(); await flush(); f.confirm(); f.confirm(); await flush();
        expect(f.posts('decide')).toHaveLength(1);
        expect(f.posts('decide')[0].body).toEqual({ ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision, ...request, callbackId: 'consent', approvalToken: token, approve: true });
        expect(f.decisions).toEqual([receipt({ ...request, callbackId: 'consent', approve: true })]);
        expect(f.failures).toEqual([]);
        expect(JSON.parse([...f.saved.values()][0])).toMatchObject({ requestId: 'request:consent' });
        expect([...f.saved.values()][0]).not.toContain(token);
        expect([...f.saved.values()][0]).not.toContain(proposal().text);
        expect(f.poll({ state: 'pending' })).toEqual({ state: 'pending' });
        expect(f.poll({ state: 'done', result: 'source completion' })).toEqual({ state: 'done', result: 'source completion' });
        f.poll(); f.confirm(); f.cancel(); await flush();
        expect(f.posts('decide')).toHaveLength(1);
    });

    test('shows the additional speaker without changing the approved chat or exposing the token', async () => {
        const f = fixture({ prepare: body => ({ ...proposal(body), text: '', speaker }) });
        expect(f.poll()).toEqual({ state: 'pending' }); await flush();
        expect(f.prompts[0]).toMatchObject({ target: proposal().target, speaker, submitting: false });
        f.confirm(); await flush();
        expect(f.prompts).toContainEqual(expect.objectContaining({ speaker, submitting: true }));
        expect(JSON.stringify(f.prompts)).not.toContain(token);
        expect(f.posts('decide')[0].body).not.toHaveProperty('speaker');
        expect(f.decisions).toEqual([receipt({ ...request, callbackId: 'consent', approve: true })]);
        expect(JSON.parse([...f.saved.values()][0])).toMatchObject({ characterId: 'Ada', chatId: 'main', targetKind: 'character' });
        expect(f.failures).toEqual([]);
    });

    test.each([
        null, [], {}, { ...speaker, approvalToken: token }, { ...speaker, revision: 'c'.repeat(63) },
        { ...speaker, id: '../Guest', avatar: '../Guest.png' }, { ...speaker, avatar: 'Other.png' },
        { ...speaker, id: '界'.repeat(81), avatar: `${'界'.repeat(81)}.png` }, { ...speaker, id: ' ', avatar: ' .png' },
        { ...speaker, name: '   ' }, { ...speaker, name: 42 }, { ...speaker, name: 'Guest\nSpeaker: Ada' },
        { ...speaker, name: 'Guest\u202e' }, { ...speaker, name: 'x'.repeat(513) },
    ].map(value => [value]))('rejects malformed speaker identity %# before prompting or approving', async value => {
        const f = fixture({ prepare: body => ({ ...proposal(body), speaker: value }) });
        f.poll(); await flush(); f.confirm(); await flush();
        expect(f.prompts.filter(Boolean)).toEqual([]); expect(f.posts('decide')).toEqual([]);
        expect(f.saved.size).toBe(0); expect(f.failures).toHaveLength(1);
    });

    test('refuses a speaker even for a matching group owner', async () => {
        const f = fixture({ owner: { ...owner, selection: { groupId: 'team', chatId: 'main' } },
            prepare: body => ({ ...proposal(body), speaker, target: { kind: 'group', id: 'team', chatId: 'main' } }) });
        f.poll(); await flush(); f.confirm(); await flush();
        expect(f.prompts.filter(Boolean)).toEqual([]); expect(f.posts('decide')).toEqual([]);
        expect(f.failures).toHaveLength(1);
    });

    test.each([
        { invocationId: 'foreign-invocation' }, { callbackId: 'foreign-callback' },
        { target: { kind: 'character', id: 'Mallory', chatId: 'main' } },
        { target: { kind: 'character', id: 'Ada', chatId: 'foreign-chat' } },
        { target: { kind: 'group', id: 'Ada', chatId: 'main' } },
        { type: 'regenerate', speaker }, { type: 'continue', speaker }, { type: 'swipe', speaker }, { type: 'impersonate', speaker },
        { approvalToken: 'not-a-parent-token' }, { type: 'quiet' }, { ownerId: 'foreign-owner' },
    ])('refuses forged or out-of-owner proposals %# without approval', async changes => {
        const f = fixture({ prepare: body => ({ ...proposal(body), ...changes }) });
        expect(f.poll()).toEqual({ state: 'pending' }); await flush(); f.confirm(); f.poll(); await flush();
        expect(f.prompts.filter(Boolean)).toEqual([]);
        expect(f.posts('prepare')).toHaveLength(1); expect(f.posts('decide')).toEqual([]);
        expect(f.saved.size).toBe(0); expect(f.failures).toHaveLength(1);
    });

    test('refuses an approval token embedded in a poll reply instead of exposing it to the realm', async () => {
        const f = fixture();
        expect(f.poll({ ...callback(), approvalToken: token })).toEqual({ state: 'pending' }); await flush();
        expect(f.calls).toEqual([]); expect(f.failures).toHaveLength(1);
        expect(f.failures[0].message).not.toContain(token);
    });

    test('cancellation sends exactly one false decision and never fakes a completed generation', async () => {
        const f = fixture(); f.poll(); await flush(); f.cancel(); f.cancel(); f.confirm(); await flush();
        expect(f.posts('decide').map(call => call.body.approve)).toEqual([false]);
        expect(f.decisions).toEqual([receipt({ ...request, callbackId: 'consent', approve: false })]);
        expect(f.saved.size).toBe(0);
        expect(f.poll()).toEqual({ state: 'pending' });
        const sourceCancellation = { state: 'error', message: 'Source generation stopped' };
        expect(f.poll(sourceCancellation)).toBe(sourceCancellation);
        expect(f.posts('prepare')).toHaveLength(1);
    });

    test('expiry denies both an already expired proposal and a late click when timers have not fired', async () => {
        const expired = fixture({ prepare: body => ({ ...proposal(body), expiresAt: Date.now() - 1 }) });
        expired.poll(); await flush(); expired.confirm();
        expect(expired.prompts.filter(Boolean)).toEqual([]);
        expect(expired.posts('decide').map(call => call.body.approve)).toEqual([false]);
        const late = fixture(); late.poll(); await flush();
        jest.setSystemTime(Date.now() + 20_001); late.confirm(); await flush();
        expect(late.posts('decide').map(call => call.body.approve)).toEqual([false]);
        expect(late.saved.size).toBe(0);
    });

    test('expiry during account lookup denies once and fences the delayed approval', async () => {
        let release;
        const f = fixture({ account: () => new Promise(resolve => { release = resolve; }) });
        f.poll(); await flush(); f.confirm(); await jest.advanceTimersByTimeAsync(20_001);
        release({ handle: 'alice' }); await flush(); f.confirm(); await flush();
        expect(f.posts('decide').map(call => call.body.approve)).toEqual([false]);
        expect(f.saved.size).toBe(0); expect(f.failures).toEqual([]);
    });

    test('owner loss during prepare denies the late proposal without showing a new dialog', async () => {
        let release;
        const f = fixture({ prepare: () => new Promise(resolve => { release = resolve; }) });
        f.poll(); f.disconnect(); f.coordinator.dispose(); release(proposal()); await flush(); f.confirm();
        expect(f.prompts.filter(Boolean)).toEqual([]);
        expect(f.posts('decide').map(call => call.body.approve)).toEqual([false]);
        expect(f.saved.size).toBe(0); expect(jest.getTimerCount()).toBe(0);
    });

    test('source termination during prepare denies a stale proposal even when the owner stays active', async () => {
        let release;
        const f = fixture({ prepare: () => new Promise(resolve => { release = resolve; }) });
        f.poll(); const cancelled = { state: 'error', message: 'stopped before consent' };
        expect(f.poll(cancelled)).toBe(cancelled);
        release(proposal()); await flush(); f.confirm();
        expect(f.prompts.filter(Boolean)).toEqual([]);
        expect(f.posts('decide').map(call => call.body.approve)).toEqual([false]);
        expect(f.saved.size).toBe(0);
    });

    test('disposal during account lookup prevents a late confirmation and clears expiry timers', async () => {
        let release;
        const f = fixture({ account: () => new Promise(resolve => { release = resolve; }) });
        f.poll(); await flush(); f.confirm(); f.disconnect(); f.coordinator.dispose();
        release({ handle: 'alice' }); await flush(); f.confirm();
        expect(f.posts('decide').map(call => call.body.approve)).toEqual([false]);
        expect(f.saved.size).toBe(0); expect(f.decisions).toEqual([]); expect(jest.getTimerCount()).toBe(0);
    });

    test('lost approval retains account-scoped recovery, redacts errors and never retries on polls or clicks', async () => {
        const f = fixture({ decide: () => { throw Error(`reply lost ${token}`); } });
        f.poll(); await flush(); f.confirm(); await flush(); f.poll(); f.confirm(); f.cancel(); await flush();
        expect(f.posts('prepare')).toHaveLength(1); expect(f.posts('decide')).toHaveLength(1);
        expect(f.saved.size).toBe(1);
        expect([...f.saved.keys()][0]).toBe(pendingKey(f.options.base, 'alice', { clientRequestId: proposal().clientRequestId }));
        expect(f.failures[0].message).toMatch(/Caller ID .* saved.*recovery; do not resubmit/);
        expect(f.failures[0].message).not.toContain(token);
        expect(f.decisions).toEqual([]);
    });

    test('failed recovery storage denies instead of making an unrecoverable billable request', async () => {
        const f = fixture({ storage: { setItem() { throw Error('storage unavailable'); } } });
        f.poll(); await flush(); f.confirm(); await flush();
        expect(f.posts('decide').map(call => call.body.approve)).toEqual([false]);
        expect(f.failures[0].message).toMatch(/before approval/);
    });

    test('a decision already sent can finish recovery after disposal without reviving UI or sending the opposite decision', async () => {
        let release;
        const f = fixture({ decide: body => new Promise(resolve => { release = () => resolve(receipt(body)); }) });
        f.poll(); await flush(); f.confirm(); await flush();
        f.disconnect(); f.coordinator.dispose(); const promptCount = f.prompts.length;
        release(); await flush(); f.confirm(); f.cancel();
        expect(JSON.parse([...f.saved.values()][0]).requestId).toBe('request:consent');
        expect(f.posts('decide').map(call => call.body.approve)).toEqual([true]);
        expect(f.prompts).toHaveLength(promptCount); expect(f.decisions).toEqual([]); expect(jest.getTimerCount()).toBe(0);
    });

    test('each new callback needs independent consent rather than inheriting a previous approval', async () => {
        const f = fixture(); f.poll(); f.poll(callback('second')); await flush();
        expect(f.prompts.filter(Boolean)).toHaveLength(1);
        f.confirm(); await flush();
        expect(f.prompts.filter(Boolean).at(-1)).toMatchObject({ callbackId: 'second', submitting: false });
        expect(f.posts('decide').map(call => call.body.callbackId)).toEqual(['consent']);
        f.confirm('second'); await flush();
        expect(f.posts('decide').map(call => [call.body.callbackId, call.body.approve])).toEqual([['consent', true], ['second', true]]);
        expect(f.saved.size).toBe(2);
    });

    test('a cancelled receipt after confirmation remains cancellation, not a completed or authorized turn', async () => {
        const f = fixture({ decide: body => ({ ...receipt(body), state: 'cancelled' }) });
        f.poll(); await flush(); f.confirm(); await flush();
        expect(f.decisions[0].state).toBe('cancelled');
        expect(f.poll({ state: 'pending' })).toEqual({ state: 'pending' });
        expect(JSON.parse([...f.saved.values()][0]).requestId).toBe('request:consent');
    });

    test.each([{ requestId: 'foreign-request' }, { clientRequestId: 'foreign-caller' }, { callbackId: 'foreign-callback' }])('rejects a mismatched approval receipt %# without retrying', async changes => {
        const f = fixture({ decide: body => ({ ...receipt(body), ...changes }) });
        f.poll(); await flush(); f.confirm(); await flush(); f.confirm();
        expect(f.posts('decide')).toHaveLength(1); expect(f.decisions).toEqual([]);
        expect(f.failures[0].message).toMatch(/outcome is unknown/);
        expect(JSON.parse([...f.saved.values()][0])).not.toHaveProperty('requestId');
    });
});
