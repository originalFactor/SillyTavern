import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import { parseHTML } from 'linkedom';
import { afterEach, describe, expect, jest, test } from '@jest/globals';

function clientModule(name) {
    const source = fs.readFileSync(new URL('../client/lib/' + name, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const exports = {};
    new Function('exports', 'require', 'globalThis', outputText)(exports, name => {
        if (!name.startsWith('./')) throw Error(`Unexpected dependency ${name}`);
        return clientModule(name.slice(2) + '.ts');
    }, { crypto: { randomUUID } });
    return exports;
}
const { createNativeRenderedEvents } = clientModule('tavern-helper-rendered-events.ts');
const ROOT = '/tavern-helper/runtime';
const selection = { kind: 'character', id: 'ada', chatId: 'main' };
const executionId = randomUUID();
const user = (index, mes = 'Hello') => ({ index, name: 'You', is_user: true, mes });
const ai = (index, mes = 'Reply') => ({ index, name: 'Ada', is_user: false, mes });
const before = () => ({ messages: [ai(1, 'Greeting')], total: 2, headerPresent: true });
const after = () => ({ messages: [ai(1, 'Greeting'), user(2), ai(3)], total: 4, headerPresent: true });
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
    let resolve, reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}
const fixtures = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.producer.dispose(); });
function fixture(selected = selection) {
    const { document } = parseHTML('<html><body><main></main></body></html>');
    const container = document.querySelector('main');
    const f = {
        document, container, current: true, observedDOM: [],
        status: { available: true, active: true, mode: 'native', executionId, revision: 'current', selection: selected.kind === 'group' ? { groupId: selected.id, chatId: selected.chatId } : { characterId: selected.id, chatId: selected.chatId }, scripts: [], diagnostics: [] },
        statusReply: null,
        postReply: body => ({ emitted: true, listeners: 2, admitted: true, eventId: body.eventId, status: 'done' }),
        onError: jest.fn(),
    };
    f.api = jest.fn(async (path, init = {}) => {
        if (path === ROOT) return f.statusReply ? f.statusReply() : f.status;
        if (path === ROOT + '/events') {
            const body = JSON.parse(init.body);
            f.observedDOM.push(container.textContent);
            return f.postReply(body);
        }
        throw Error('Unexpected resource: ' + path);
    });
    f.producer = createNativeRenderedEvents({ api: f.api, selection: selected, isCurrent: () => f.current, onError: f.onError });
    f.mount = page => {
        container.replaceChildren(...page.messages.filter(row => typeof row.mes === 'string').map(row => {
            const element = document.createElement('div');
            element.className = 'message-text'; element.dataset.displayIndex = String(row.index);
            element.textContent = row.native_display ?? row.mes;
            return element;
        }));
    };
    f.outcome = (page, type = 'normal', patch = {}) => {
        const reply = page.messages.findLast(row => row.is_user === false);
        return {
            requestId: 'local-request', characterId: selected.id, chatId: selected.chatId, targetKind: selected.kind,
            type, status: 'done', committed: true, drained: true, restored: false,
            snapshot: reply ? { messageIndex: reply.index, message: { name: reply.name, is_user: false, mes: reply.mes } } : {},
            ...patch,
        };
    };
    f.stage = async (old = before(), next = after(), type = 'normal', patch = {}, input = 'Hello', admission = {}) => {
        const captured = await f.producer.capture(type, input, async () => old);
        f.producer.admitted(captured, { requestId: 'local-request', idempotent: false, ...admission });
        f.producer.completed(f.outcome(next, type, patch), next);
        f.mount(next);
        return next;
    };
    f.posts = () => f.api.mock.calls.filter(([path]) => path === ROOT + '/events');
    f.payloads = () => f.posts().map(([, init]) => JSON.parse(init.body));
    fixtures.push(f);
    return f;
}

describe('native generation rendered-event HTTP producer', () => {
    test('requires local fresh admission and real DOM commit, then sends source user before AI with exact binding and arity', async () => {
        const f = fixture(), initial = before();
        f.mount(initial); f.producer.committed(initial, f.container, true);
        f.producer.completed(f.outcome(initial), initial);
        await tick();
        expect(f.api).not.toHaveBeenCalled();

        const page = await f.stage();
        expect(f.posts()).toEqual([]);
        expect(f.producer.committed(page, f.container, true)).toBeUndefined();
        await tick();
        const payloads = f.payloads();
        expect(payloads).toEqual([
            { executionId, selection, eventId: expect.any(String), event: 'user_message_rendered', args: [1] },
            { executionId, selection, eventId: expect.any(String), event: 'character_message_rendered', args: [2, 'normal'] },
        ]);
        expect(new Set(payloads.map(body => body.eventId)).size).toBe(2);
        for (const body of payloads) expect(body.eventId).toMatch(/^[0-9a-f-]{36}$/i);
        for (const [, init] of f.posts()) expect(init.method).toBe('POST');
        expect(f.observedDOM).toEqual(['GreetingHelloReply', 'GreetingHelloReply']);
        expect(f.onError).not.toHaveBeenCalled();
    });

    test('consumes publication before awaits; repeated layout effects, locale rerender, reload and later history reads cannot replay it', async () => {
        const f = fixture(), pending = deferred(), page = await f.stage();
        f.postReply = body => body.event === 'user_message_rendered' ? pending.promise : { emitted: true, listeners: 0, admitted: true, eventId: body.eventId, status: 'done' };
        f.producer.committed(page, f.container, true);
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.payloads().map(body => body.event)).toEqual(['user_message_rendered']);
        const body = f.payloads()[0];
        pending.resolve({ emitted: true, listeners: 0, admitted: true, eventId: body.eventId, status: 'done' });
        await tick();
        expect(f.posts()).toHaveLength(2);
        f.container.firstElementChild.textContent = 'Localized greeting';
        f.producer.committed(page, f.container, true);
        const reloaded = structuredClone(page);
        f.producer.committed(reloaded, f.container, true);
        f.producer.completed(f.outcome(reloaded), reloaded);
        f.producer.committed(reloaded, f.container, true);
        await tick();
        expect(f.posts()).toHaveLength(2);
    });

    test.each(['regenerate', 'continue'])('%s publishes only the changed selected reply at the same raw index', async type => {
        const f = fixture();
        const old = { messages: [user(1), { ...ai(2, 'Old'), extra: { reasoning: 'Before' } }], total: 3, headerPresent: true };
        const row = { ...ai(2, type === 'continue' ? 'Old plus' : 'Replacement'), swipes: ['Old', 'Replacement'], swipe_id: 1, extra: { reasoning: type === 'continue' ? 'BeforeAfter' : 'After' } };
        const next = { ...old, messages: [user(1), row] };
        const page = await f.stage(old, next, type, { snapshot: { messageIndex: 2, message: { name: 'Ada', is_user: false, mes: type === 'continue' ? ' plus' : 'Replacement', extra: { reasoning: 'After' } } } }, '');
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.payloads()).toEqual([{ executionId, selection, eventId: expect.any(String), event: 'character_message_rendered', args: [1, type] }]);
    });

    test('uses the final committed index and content, excluding tool rows and unrelated later appended replies', async () => {
        const f = fixture();
        const next = { ...after(), total: 7, messages: [ai(1, 'Greeting'), user(2), { ...ai(3, 'Tool request'), extra: { tool_invocations: [{ name: 'lookup' }] } }, { ...ai(4, 'Tool result'), is_system: true }, ai(5, 'Final'), ai(6, 'Another writer')] };
        const page = await f.stage(before(), next, 'normal', { snapshot: { messageIndex: 5, message: { name: 'Ada', is_user: false, mes: 'Final' } } });
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.payloads().map(({ event, args }) => ({ event, args }))).toEqual([
            { event: 'user_message_rendered', args: [1] }, { event: 'character_message_rendered', args: [4, 'normal'] },
        ]);
    });

    test('an overwritten committed reply does not turn the newly fetched transcript into rendered notifications', async () => {
        const f = fixture(), next = after();
        next.messages[2].mes = 'Edited by another writer after drain';
        const page = await f.stage(before(), next, 'normal', { snapshot: { messageIndex: 3, message: { name: 'Ada', is_user: false, mes: 'Actual committed output' } } });
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.posts()).toEqual([]);
    });

    test('rendering-only projection changes are not a changed regenerate row', async () => {
        const f = fixture(), old = before(), next = before();
        old.messages[0].native_display = 'Old formatting'; next.messages[0].native_display = 'New formatting';
        const page = await f.stage(old, next, 'regenerate', {}, '');
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.posts()).toEqual([]);
    });

    test.each([
        { status: 'error' }, { status: 'unknown' }, { status: 'cancelled' }, { committed: false }, { drained: false }, { restored: true },
        { requestId: 'another-request' }, { characterId: 'other' }, { chatId: 'other' }, { targetKind: 'group' }, { type: 'quiet' },
    ])('does not publish failed, quiet, recovered or foreign completion %j', async patch => {
        const f = fixture(), page = await f.stage(before(), after(), 'normal', patch);
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.posts()).toEqual([]);
    });

    test('an idempotent admission receipt and recovery-only observations never create a publication ticket', async () => {
        const f = fixture(), page = await f.stage(before(), after(), 'normal', {}, 'Hello', { idempotent: true });
        f.producer.committed(page, f.container, true);
        f.producer.completed(f.outcome(page), page);
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.posts()).toEqual([]);
    });
});

describe('header offsets and group committed candidates', () => {
    test.each([true, false])('character headerPresent=%s subtracts only an actual header', async headerPresent => {
        const f = fixture(), offset = headerPresent ? 1 : 0;
        const old = { messages: [], total: offset, headerPresent };
        const next = { messages: [ai(offset)], total: offset + 1, headerPresent };
        const page = await f.stage(old, next, 'normal', {}, '');
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.payloads()[0].args).toEqual([0, 'normal']);
    });

    test.each([false, true])('headerless group history preserves source zero when the committed page headerPresent=%s', async headerPresent => {
        const selected = { kind: 'group', id: 'team', chatId: 'shared' }, f = fixture(selected), offset = headerPresent ? 1 : 0;
        const old = { messages: [], total: 0, headerPresent: false };
        const next = { messages: [{ ...ai(offset), original_avatar: 'ada.png', extra: { gen_id: 42 } }], total: 1 + offset, headerPresent };
        const page = await f.stage(old, next, 'normal', { groupProgress: { generationId: 42, completed: [{ member: 'ada.png', messageIndex: offset }] } }, '');
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.payloads()).toEqual([{ executionId, selection: selected, eventId: expect.any(String), event: 'character_message_rendered', args: [0, 'normal'] }]);
    });

    test('group user-only success with no selected speakers emits only the actually created user row', async () => {
        const selected = { kind: 'group', id: 'team', chatId: 'shared' }, f = fixture(selected);
        const old = { messages: [], total: 0, headerPresent: false }, next = { messages: [user(0)], total: 1, headerPresent: false };
        const page = await f.stage(old, next, 'normal', { groupProgress: { generationId: 42, completed: [] } });
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.payloads().map(({ event, args }) => ({ event, args }))).toEqual([{ event: 'user_message_rendered', args: [0] }]);
    });

    test('group identity is exact even when different groups share the same transcript', async () => {
        const selected = { kind: 'group', id: 'team', chatId: 'shared' }, f = fixture(selected);
        f.status.selection.groupId = 'other-team';
        const read = jest.fn(async () => before());
        expect(await f.producer.capture('normal', 'Hello', read)).toBeNull();
        expect(read).not.toHaveBeenCalled();
        expect(f.posts()).toEqual([]);
    });
});

describe('runtime, display and lifetime fences', () => {
    test.each([
        { available: false }, { active: false }, { mode: 'legacy' }, { mode: 'browser', browser: null },
        { executionId: 'not-a-uuid' }, { selection: { characterId: 'other', chatId: 'main' } }, { selection: { characterId: 'ada', chatId: 'other' } },
    ])('unavailable or mismatched native runtime does not block ordinary generation preparation %j', async patch => {
        const f = fixture(); Object.assign(f.status, patch);
        const read = jest.fn(async () => before());
        expect(await f.producer.capture('normal', 'Hello', read)).toBeNull();
        expect(read).not.toHaveBeenCalled();
        expect(f.posts()).toEqual([]);
        expect(f.onError).not.toHaveBeenCalled();
        expect(f.api.mock.calls.every(([, init]) => !init.method || init.method === 'GET')).toBe(true);
    });

    test('quiet initiation does not even read runtime status or the transcript', async () => {
        const f = fixture(), read = jest.fn();
        expect(await f.producer.capture('quiet', 'private instruction', read)).toBeNull();
        expect(f.api).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
    });

    test.each(['status', 'transcript'])('capture %s transport errors are visible without rejecting ordinary generation preparation', async phase => {
        const f = fixture(), failure = Error('Connection lost');
        if (phase === 'status') f.statusReply = () => { throw failure; };
        const captured = await f.producer.capture('normal', 'Hello', async () => { if (phase === 'transcript') throw failure; return before(); });
        expect(captured).toBeNull(); expect(f.onError).toHaveBeenCalledWith(failure);
        expect(f.posts()).toEqual([]);
    });

    test.each(['stopped', 'replaced', 'retargeted'])('runtime %s between admission and DOM commit cannot publish into another owner', async change => {
        const f = fixture(), page = await f.stage();
        if (change === 'stopped') f.status.active = false;
        if (change === 'replaced') f.status.executionId = randomUUID();
        if (change === 'retargeted') f.status.selection.chatId = 'other';
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.posts()).toEqual([]); expect(f.onError).not.toHaveBeenCalled();
    });

    test.each(['raw', 'history', 'readonly-reload', 'different-page', 'navigation', 'dispose', 'detached-container', 'detached-message'])('%s revokes publication rather than deferring it until a later render', async change => {
        const f = fixture(), page = await f.stage();
        if (change === 'raw') f.producer.committed(page, f.container, false);
        if (change === 'history') f.producer.cancel();
        if (change === 'readonly-reload') f.producer.invalidatePublication();
        if (change === 'different-page') f.producer.committed(structuredClone(page), f.container, true);
        if (change === 'navigation') f.current = false;
        if (change === 'dispose') f.producer.dispose();
        if (change === 'detached-container') f.container.remove();
        if (change === 'detached-message') f.container.replaceChildren();
        f.producer.committed(page, f.container, true);
        await tick();
        f.current = true;
        if (change === 'detached-container') f.document.body.append(f.container);
        f.mount(page); f.producer.committed(page, f.container, true);
        await tick();
        expect(f.posts()).toEqual([]);
    });

    test('switching to raw before generation completion cancels local admission, even if rendered mode returns later', async () => {
        const f = fixture(), page = after();
        const capture = await f.producer.capture('normal', 'Hello', async () => before());
        f.producer.admitted(capture, { requestId: 'local-request', idempotent: false });
        f.producer.committed(before(), f.container, false);
        f.producer.completed(f.outcome(page), page);
        f.mount(page); f.producer.committed(page, f.container, true);
        await tick();
        expect(f.posts()).toEqual([]);
    });

    test('a page replaced during a status await cannot resurrect the consumed ticket by returning to the old object', async () => {
        const f = fixture(), page = await f.stage(), status = deferred();
        f.statusReply = () => status.promise;
        f.producer.committed(page, f.container, true);
        f.producer.committed(structuredClone(page), f.container, true);
        f.producer.committed(page, f.container, true);
        status.resolve(f.status);
        await tick();
        expect(f.posts()).toEqual([]);
    });

    test('account navigation during the awaited status check suppresses the POST', async () => {
        const f = fixture(), page = await f.stage(), status = deferred();
        f.statusReply = () => status.promise;
        f.producer.committed(page, f.container, true);
        f.current = false; status.resolve(f.status);
        await tick();
        expect(f.posts()).toEqual([]); expect(f.onError).not.toHaveBeenCalled();
    });

    test.each(['stop', 'navigation', 'reload'])('%s while the user handler awaits stops the later AI send without blocking DOM publication', async change => {
        const f = fixture(), page = await f.stage(), response = deferred();
        f.postReply = () => response.promise;
        expect(f.producer.committed(page, f.container, true)).toBeUndefined();
        await tick();
        expect(f.payloads().map(body => body.event)).toEqual(['user_message_rendered']);
        if (change === 'stop') f.status.active = false;
        if (change === 'navigation') f.current = false;
        if (change === 'reload') f.producer.committed(structuredClone(page), f.container, true);
        response.resolve({ emitted: true, listeners: 1, admitted: true, eventId: f.payloads()[0].eventId, status: 'done' });
        await tick();
        expect(f.posts()).toHaveLength(1); expect(f.onError).not.toHaveBeenCalled();
    });
});

describe('event receipt uncertainty never retries or grants another dispatch', () => {
    test('reports a lost event response once and never retries on a later DOM effect', async () => {
        const f = fixture(), page = await f.stage(), failure = Error('Response lost after admission');
        f.postReply = () => { throw failure; };
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.onError).toHaveBeenCalledWith(failure);
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.posts()).toHaveLength(1);
    });

    test.each([
        () => null,
        body => ({ emitted: true, listeners: 1, admitted: true, eventId: randomUUID(), status: 'done' }),
        body => ({ emitted: true, listeners: 1, admitted: true, eventId: body.eventId, status: 'running' }),
        body => ({ emitted: false, admitted: false, eventId: body.eventId, status: ['done'] }),
        body => ({ emitted: false, listeners: 1, admitted: true, eventId: body.eventId, status: 'done' }),
        body => ({ emitted: true, admitted: true, eventId: body.eventId, status: 'done' }),
        body => ({ emitted: true, listeners: -1, admitted: true, eventId: body.eventId, status: 'done' }),
        body => ({ emitted: true, listeners: 1, admitted: 'true', eventId: body.eventId, status: 'done' }),
        body => ({ emitted: true, listeners: 1, admitted: true, eventId: body.eventId, status: 'done', unexpected: true }),
        body => ({ emitted: true, listeners: 1 }),
    ])('malformed receipt %# is visible, terminates the ordered pair, and is never replayed', async reply => {
        const f = fixture(), page = await f.stage(); f.postReply = reply;
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.onError).toHaveBeenCalledTimes(1);
        expect(f.onError.mock.calls[0][0].message).toContain('invalid Tavern Helper rendered-event receipt');
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.posts()).toHaveLength(1);
    });

    test.each(['running', 'done', 'error', 'cancelled'])('duplicate %s receipt is observation only, never a fresh success for the next send', async status => {
        const f = fixture(), page = await f.stage();
        f.postReply = body => ({ emitted: false, admitted: false, eventId: body.eventId, status });
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.posts()).toHaveLength(1); expect(f.onError).not.toHaveBeenCalled();
        f.producer.committed(page, f.container, true);
        await tick();
        expect(f.posts()).toHaveLength(1);
    });
});
