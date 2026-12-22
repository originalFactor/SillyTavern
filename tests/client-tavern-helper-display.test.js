import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parseHTML } from 'linkedom';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../client/lib/tavern-helper-display.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const display = {};
new Function('exports', 'globalThis', outputText)(display, { crypto: { randomUUID } });
const ROOT = '/tavern-helper/display/surface';
const selection = { kind: 'character', id: 'ada', chatId: 'conversation' };
const revision = 'a'.repeat(64);
const unsafe = '<img src=x onerror="globalThis.nativeDisplayExecuted=true"><script>globalThis.nativeDisplayExecuted=true</script> & {{user}}';

function deferred() {
    let resolve, reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}
function mountedRegistry(selected = selection, headerPresent = true, withComposer = false, ownerDocument) {
    const document = ownerDocument ?? parseHTML('<html><body><main><div class="message-text">Rendered reply</div></main></body></html>').document;
    const container = document.querySelector('main'), element = container.firstElementChild;
    const input = withComposer ? document.createElement('textarea') : null;
    let draft = '';
    if (input) document.body.append(input);
    const composer = withComposer ? { getInput: jest.fn(() => input), write: jest.fn(value => { draft = value; }) } : undefined;
    const registry = display.createNativeDisplayRegistry(() => container, composer);
    const publish = (nodes = [{ index: headerPresent ? 41 : 0, element }]) => registry.publish({ selection: selected, revision, headerPresent, nodes });
    const view = publish(), surfaceId = randomUUID();
    registry.bindSurface(surfaceId);
    const handle = { surfaceId, epoch: view.epoch, nodeId: view.nodes[0].nodeId };
    return { document, container, element, registry, publish, view, surfaceId, handle, input, composer, getDraft: () => draft };
}
function clipboardEnvironment(f, clipboard) {
    Object.defineProperty(f.document, 'defaultView', { configurable: true, value: { navigator: { clipboard } } });
    const inputs = [], createElement = f.document.createElement.bind(f.document);
    jest.spyOn(f.document, 'createElement').mockImplementation((...args) => {
        const element = createElement(...args);
        if (args[0] === 'textarea') {
            element.focus = jest.fn(); element.select = jest.fn(); inputs.push(element);
        }
        return element;
    });
    const execCommand = jest.fn(() => true);
    f.document.execCommand = execCommand;
    return { inputs, execCommand };
}
let controllers, clipboardWindows;
beforeEach(() => { jest.useFakeTimers({ now: 1000 }); controllers = []; clipboardWindows = []; });
afterEach(async () => { for (const controller of controllers) controller.dispose(); await Promise.resolve(); for (const window of clipboardWindows) window.close(); jest.useRealTimers(); });
async function tick(ms = 0) { await jest.advanceTimersByTimeAsync(ms); }
function fixture(selected = selection, withComposer = false, ownerDocument, onNavigate) {
    const mounted = mountedRegistry(selected, selected.kind !== 'group', withComposer, ownerDocument);
    mounted.registry.unbindSurface();
    const replies = [];
    const registration = () => ({ surfaceId: mounted.surfaceId, selection: selected, expiresAt: Date.now() + 10000, pollIntervalMs: 500 });
    const reply = (commands = [], extra = {}) => ({ surfaceId: mounted.surfaceId, expiresAt: Date.now() + 10000, commands, ...extra });
    const api = jest.fn(async (path, init) => {
        if (path === ROOT && init.method === 'POST') return registration();
        if (path === ROOT && init.method === 'DELETE') return { closed: true };
        if (path === ROOT + '/ack') return { acknowledged: true };
        if (path === ROOT + '/poll') {
            const next = replies.shift();
            return typeof next === 'function' ? next() : next ?? reply();
        }
        throw Error('Unexpected resource: ' + path);
    });
    const onRefresh = jest.fn(async () => { mounted.element.textContent = 'Fresh rendered reply'; mounted.publish(); });
    const onReveal = jest.fn(async () => { throw Error('No reveal page was supplied.'); });
    const controller = display.createTavernHelperDisplayController({ api, registry: mounted.registry, selection: selected, onRefresh, onReveal, onNavigate });
    controllers.push(controller);
    const command = (action, extra = {}) => ({ id: randomUUID(), action, epoch: mounted.registry.getView().epoch, revision, ...extra });
    const calls = suffix => api.mock.calls.filter(([path]) => path === ROOT + suffix);
    return { ...mounted, api, replies, registration, reply, onRefresh, onReveal, controller, command, calls, receipts: () => calls('/ack').map(([, init]) => JSON.parse(init.body)) };

}
function nativeDialogs(f) {
    const create = f.document.createElement.bind(f.document);
    jest.spyOn(f.document, 'createElement').mockImplementation((...args) => {
        const element = create(...args);
        if (args[0] === 'button') element.focus = jest.fn(() => Object.defineProperty(f.document, 'activeElement', { configurable: true, value: element }));
        if (args[0] === 'dialog') {
            element.showModal = () => { element.open = true; element.setAttribute('open', ''); };
            element.close = () => { element.open = false; element.removeAttribute('open'); element.dispatchEvent(new f.document.defaultView.Event('close')); };
        }
        return element;
    });
}

describe('native display registry on mounted DOM nodes', () => {
    test('real handles address displayed text and unsafe writes remain literal, without HTML execution', () => {
        const f = mountedRegistry();
        expect(f.element.isConnected).toBe(true);
        expect(f.registry.query(40)).toEqual(f.view.nodes);
        expect(f.registry.query(41)).toEqual([]);
        expect(f.registry.read(f.handle)).toBe('Rendered reply');
        f.registry.write(f.handle, unsafe);
        expect(f.registry.read(f.handle)).toBe(unsafe);
        expect(f.element.textContent).toBe(unsafe);
        expect(f.element.querySelector('img,script')).toBeNull();
        expect(f.element.innerHTML).toContain('&lt;img');
        expect(globalThis.nativeDisplayExecuted).toBeUndefined();
        f.registry.write(f.handle, '');
        expect(f.registry.read(f.handle)).toBe('');
    });
    test('view, selection and query snapshots are detached from the registry', () => {
        const f = mountedRegistry(), queried = f.registry.query(), view = f.registry.getView(), selected = f.registry.getSelection();
        f.view.nodes[0].nodeId = randomUUID();
        queried[0].messageId = 99; view.nodes.length = 0; selected.chatId = 'other';
        expect(f.registry.getView().nodes).toHaveLength(1);
        expect(f.registry.query()[0].messageId).toBe(40);
        expect(f.registry.getSelection()).toEqual(selection);
        expect(f.registry.read(f.handle)).toBe('Rendered reply');
    });
    test('republication rotates the epoch and rejects stale or cross-surface handles', () => {
        const f = mountedRegistry();
        expect(() => f.registry.read({ ...f.handle, surfaceId: randomUUID() })).toThrow('no longer available');
        const next = f.publish();
        expect(next.epoch).not.toBe(f.handle.epoch);
        expect(next.nodes[0].nodeId).not.toBe(f.handle.nodeId);
        expect(() => f.registry.write(f.handle, 'stale')).toThrow('stale');
        expect(f.element.textContent).toBe('Rendered reply');
    });
    test.each(['remove', 'replace', 'move'])('rejects %s nodes rather than reading or mutating a replacement', kind => {
        const f = mountedRegistry();
        if (kind === 'remove') f.element.remove();
        if (kind === 'replace') { const replacement = f.element.cloneNode(true); f.element.replaceWith(replacement); }
        if (kind === 'move') f.document.body.append(f.element);
        expect(() => f.registry.read(f.handle)).toThrow('invalid');
        expect(() => f.registry.write(f.handle, 'must not write')).toThrow('invalid');
        expect(() => f.registry.query()).toThrow('invalid');
        expect(f.container.textContent).not.toContain('must not write');
    });
    test('unbind and invalidation revoke handles; headerless groups use index zero as message zero', () => {
        const f = mountedRegistry({ kind: 'group', id: 'team', chatId: 'shared' }, false);
        expect(f.registry.query(0)[0]).toMatchObject({ index: 0, messageId: 0 });
        f.registry.unbindSurface();
        expect(() => f.registry.read(f.handle)).toThrow('no longer available');
        expect(() => f.registry.query()).toThrow('not currently bound');
        f.registry.bindSurface(f.surfaceId); f.registry.invalidate();
        expect(f.registry.getView()).toBeNull(); expect(f.registry.getSelection()).toBeNull();
        expect(() => f.registry.read(f.handle)).toThrow('stale');
    });
    test('swipe controls cannot release send locks, sibling hides or newer counter choices', () => {
        const f = mountedRegistry(selection, true, true), owner = randomUUID(), other = randomUUID();
        const hides = [], sends = [];
        f.composer.hideSwipeButtons = (signal, counters) => hides.push({ signal, counters });
        f.composer.setSendButtonsEnabled = (_, signal) => sends.push(signal);
        const change = (extra = {}) => {
            const command = { id: randomUUID(), action: 'setSwipeButtonsEnabled', epoch: f.view.epoch, revision, controlId: owner, enabled: false, ...extra };
            f.registry.setButtonsEnabled(f.handle, command);
            return command.id;
        };
        change({ action: 'setSendButtonsEnabled', generationId: randomUUID() });
        const old = change({ hideCounters: true });
        change({ controlId: other }); change();
        f.registry.retireCommand(old);
        for (const patch of [{ action: 'setSendButtonsEnabled', hideCounters: false }, { hideCounters: 1 }, { enabled: true, hideCounters: false }, { generationId: randomUUID() }, { controlId: 'bad' }, { text: 'bad' }, { revision: 'b'.repeat(64) }]) {
            expect(() => change(patch)).toThrow();
        }
        expect(hides.map(hide => [hide.signal.aborted, hide.counters])).toEqual([[true, true], [false, false], [false, false]]);
        change({ enabled: true });
        expect(hides.map(hide => hide.signal.aborted)).toEqual([true, false, true]);
        expect(sends[0].aborted).toBe(false);
        f.publish();
        expect(hides[1].signal.aborted).toBe(true);
        expect(sends[0].aborted).toBe(true);
    });

    test('send controls isolate owners, replace stop targets and release on retirement, epoch change and disconnect', () => {
        const f = mountedRegistry(selection, true, true), signals = [];
        f.composer.setSendButtonsEnabled = jest.fn((_enabled, signal) => { signals.push(signal); });
        const owner = randomUUID(), other = randomUUID();
        const command = (controlId, enabled, extra = {}) => ({ id: randomUUID(), action: 'setSendButtonsEnabled', epoch: f.view.epoch, revision, controlId, enabled, ...extra });
        const first = command(owner, false), second = command(other, false);
        f.registry.setButtonsEnabled(f.handle, first); f.registry.setButtonsEnabled(f.handle, second);
        f.registry.setButtonsEnabled(f.handle, command(owner, false, { generationId: randomUUID() }));
        expect(signals.map(signal => signal.aborted)).toEqual([true, false, false]);
        f.registry.retireCommand(first.id);
        expect(signals[2].aborted).toBe(false);
        f.registry.setButtonsEnabled(f.handle, command(owner, true));
        expect(signals.map(signal => signal.aborted)).toEqual([true, false, true]);
        f.registry.retireCommand(second.id); expect(signals[1].aborted).toBe(true);
        f.registry.setButtonsEnabled(f.handle, command(owner, false));
        f.publish(); expect(signals[3].aborted).toBe(true);
        expect(() => f.registry.setButtonsEnabled(f.handle, command(owner, false))).toThrow('stale');
        const view = f.registry.getView(), handle = { surfaceId: f.surfaceId, epoch: view.epoch };
        f.registry.setButtonsEnabled(handle, { ...command(owner, false), epoch: view.epoch });
        f.registry.unbindSurface(); expect(signals[4].aborted).toBe(true);
    });
});

describe('strict native display protocol', () => {
    test('rejects malformed views, duplicate nodes and inconsistent header indexes', () => {
        const f = mountedRegistry();
        for (const value of [null, [], {}, { ...f.view, epoch: 'invalid' }, { ...f.view, revision: 'short' }, { ...f.view, headerPresent: 'true' }, { ...f.view, unknown: true }, { ...f.view, nodes: [f.view.nodes[0], f.view.nodes[0]] }, { ...f.view, nodes: [{ ...f.view.nodes[0], messageId: 41 }] }, { ...f.view, nodes: Array(501).fill(f.view.nodes[0]) }]) {
            expect(() => display.parseTavernHelperDisplayView(value)).toThrow('invalid');
        }
    });
    test('checks registration selection, lease, UUID and poll interval', () => {
        const f = fixture(), valid = f.registration();
        expect(display.parseTavernHelperDisplayRegistration(valid, selection)).toEqual(valid);
        for (const patch of [{ surfaceId: 'invalid' }, { selection: { ...selection, chatId: 'other' } }, { selection: { ...selection, id: '../ada' } }, { expiresAt: Date.now() }, { pollIntervalMs: 1 }, { future: true }]) {
            expect(() => display.parseTavernHelperDisplayRegistration({ ...valid, ...patch }, selection)).toThrow('invalid');
        }
    });
    test('rejects malformed commands, multi-command polls and mismatched action receipts', () => {
        const f = fixture(), command = f.command('query');
        for (const value of [f.reply([command, command]), f.reply([], { surfaceId: randomUUID() }), f.reply([], { expiresAt: Date.now() }), f.reply([{ ...command, action: 'html' }]), f.reply([{ ...command, messageId: -1 }]), f.reply([{ ...command, text: 'extra' }]), f.reply([f.command('readText')]), f.reply([f.command('writeText', { nodeId: f.handle.nodeId, text: 'x'.repeat(65537) })])]) {
            expect(() => display.parseTavernHelperDisplayPoll(value, f.surfaceId)).toThrow('invalid');
        }
        const receipt = { surfaceId: f.surfaceId, commandId: command.id, view: f.view, result: { text: 'literal' } };
        expect(display.parseTavernHelperDisplayCommandResponse(receipt, f.surfaceId, command.id, 'readText').result).toEqual({ text: 'literal' });
        for (const [value, action] of [[receipt, 'query'], [{ ...receipt, surfaceId: randomUUID() }, 'readText'], [{ ...receipt, commandId: randomUUID() }, 'readText'], [{ ...receipt, result: { text: 'literal', html: '<b>extra</b>' } }, 'readText']]) {
            expect(() => display.parseTavernHelperDisplayCommandResponse(value, f.surfaceId, command.id, action)).toThrow('invalid');
        }
    });
    test('reasoning visibility ignores unmounted IDs, nested markup, stored and empty blocks and refuses stale handles', () => {
        const f = mountedRegistry();
        const make = (parent, content, displayed) => {
            const block = f.document.createElement('details');
            if (displayed) block.setAttribute('data-display-reasoning', '');
            const body = f.document.createElement('div'); body.className = 'message-text'; body.textContent = content;
            block.append(body); parent.append(block); block.open = false;
            return block;
        };
        const nested = make(f.element, 'not authorized', true), stored = make(f.container, 'stored', false), projected = make(f.container, '  ', true);
        const set = (mode, start = 40, end = 40) => f.registry.setReasoningVisibility(f.handle, { mode, start, end });
        expect(set('toggle', 0, 39)).toBe(false);
        expect(set('expand')).toBe(true);
        expect(projected.open).toBe(false);
        projected.open = true;
        set('expand'); expect(projected.open).toBe(true);
        set('toggle'); expect(projected.open).toBe(false);
        // Nonempty source projected to markup without a text node.
        projected.firstElementChild.replaceChildren(f.document.createElement('hr'));
        projected.dataset.hasContent = 'true';
        set('expand'); expect(projected.open).toBe(true);
        expect(nested.open || stored.open).toBe(false);
        set('toggle', 0); expect(projected.open).toBe(false);
        f.publish(); expect(() => set('toggle')).toThrow('stale');
        expect(projected.open).toBe(false);
    });
    test('addOneMessage restores swipe layers by owner, never overwrites a newer write or publication and rejects unsafe markup', () => {
        const dom = new JSDOM('<main><article class="transcript-row"><div><b>original</b></div></article></main>');
        const f = mountedRegistry(selection, true, false, dom.window.document);
        const body = f.element.firstElementChild, original = body.firstChild;
        const view = f.publish([{ index: 41, element: body }]);
        const handle = { surfaceId: f.surfaceId, epoch: view.epoch, nodeId: view.nodes[0].nodeId };
        const show = (html, patch = {}) => {
            const id = randomUUID();
            const message = { name: 'A', mes: 'text', isUser: false, isSystem: false, swipe: true, scroll: false, forceId: 40, ...patch };
            return { id, matched: f.registry.addOneMessage(handle, { id, epoch: view.epoch, revision, action: 'addOneMessage', message, html }) };
        };
        expect(show('missing', { forceId: 0 }).matched).toBe(false);
        expect(() => show('<strong title="x">unsafe</strong>')).toThrow(/invalid/);
        expect(() => show('bad', { insertBefore: -1 })).toThrow(/invalid/);
        const one = show('<strong>one</strong>'), two = show('two');
        f.registry.retireCommand(one.id);
        expect(f.registry.read(handle)).toBe('two');
        f.registry.retireCommand(two.id);
        expect(body.firstChild).toBe(original);
        const old = show('override');
        f.registry.write(handle, 'later write');
        f.registry.retireCommand(old.id);
        expect(body.textContent).toBe('later write');
        show('swipe');
        body.textContent = 'new publication';
        f.publish([{ index: 41, element: body }]);
        expect(body.textContent).toBe('new publication');
        expect(() => show('stale')).toThrow(/stale/);
        dom.window.close();
    });

    test('reloadWorldInfoEditor rejects implicit selection, unsafe names and extra receipt fields', () => {
        const f = fixture(), base = f.command('reloadWorldInfoEditor'), editor = { file: 'Forest', loadIfNotSelected: false };
        for (const patch of [{}, { editor: { file: 'Forest' } }, { editor: { ...editor, file: '../Forest' } }, { editor, text: 'draft' }, { editor: { ...editor, save: true } }]) {
            expect(() => display.parseTavernHelperDisplayCommand({ ...base, ...patch })).toThrow('invalid');
        }
        const receipt = { surfaceId: f.surfaceId, commandId: base.id, view: f.view, result: { matched: true, book: {} } };
        expect(() => display.parseTavernHelperDisplayCommandResponse(receipt, f.surfaceId, base.id, base.action)).toThrow('invalid');
    });

    test('setReasoningVisibility display parser refuses arbitrary modes, extra fields and nonboolean match receipts', () => {
        const f = fixture(), base = f.command('setReasoningVisibility'), reasoning = { mode: 'collapse', start: 0, end: 40 };
        for (const patch of [{}, { reasoning: { ...reasoning, start: 41 } }, { reasoning: { ...reasoning, mode: 'read' } }, { reasoning, text: 'raw' }, { reasoning: { ...reasoning, text: 'raw' } }]) {
            expect(() => display.parseTavernHelperDisplayCommand({ ...base, ...patch })).toThrow('invalid');
        }
        const receipt = { surfaceId: f.surfaceId, commandId: base.id, view: f.view, result: { matched: 'yes' } };
        expect(() => display.parseTavernHelperDisplayCommandResponse(receipt, f.surfaceId, base.id, base.action)).toThrow('invalid');
    });
    test('copy commands require bounded literal text without node or message handles and exact success receipts', () => {
        const f = fixture(), base = f.command('copyText');
        for (const text of [unsafe, '', 'x'.repeat(65536)]) {
            const command = { ...base, text };
            expect(display.parseTavernHelperDisplayCommand(command)).toEqual(command);
            expect(display.parseTavernHelperDisplayPoll(f.reply([command]), f.surfaceId).commands).toEqual([command]);
        }
        for (const patch of [{}, { text: null }, { text: 1 }, { text: 'x'.repeat(65537) }, { text: '', nodeId: f.handle.nodeId }, { text: '', messageId: 40 }, { text: '', nodeId: undefined }, { text: '', unexpected: true }]) {
            expect(() => display.parseTavernHelperDisplayCommand({ ...base, ...patch })).toThrow('invalid');
        }
        const receipt = { surfaceId: f.surfaceId, commandId: base.id, view: f.view, result: { copied: true } };
        expect(display.parseTavernHelperDisplayCommandResponse(receipt, f.surfaceId, base.id, 'copyText').result).toEqual({ copied: true });
        for (const result of [{}, { copied: false }, { copied: 'true' }, { written: true }, { copied: true, text: '' }]) {
            expect(() => display.parseTavernHelperDisplayCommandResponse({ ...receipt, result }, f.surfaceId, base.id, 'copyText')).toThrow('invalid');
        }
        expect(() => display.parseTavernHelperDisplayCommandResponse(receipt, f.surfaceId, base.id, 'writeText')).toThrow('invalid');
    });
});

describe('native display controller consumer actions and terminal uncertainty', () => {
    test.each([selection, { kind: 'group', id: 'team', chatId: 'shared' }])('queries, reads, writes literal text and refreshes only the committed %s view', async selected => {
        const f = fixture(selected);
        f.replies.push(f.reply([f.command('query')]));
        await f.controller.connect(); await tick();
        expect(f.receipts()[0]).toMatchObject({ ok: true, result: { nodes: f.view.nodes } });
        expect(JSON.parse(f.api.mock.calls[0][1].body)).toEqual({ selection: selected, view: f.view });
        f.replies.push(f.reply([f.command('readText', { nodeId: f.handle.nodeId })])); await tick(500);
        expect(f.receipts().at(-1).result).toEqual({ text: 'Rendered reply' });
        f.replies.push(f.reply([f.command('writeText', { nodeId: f.handle.nodeId, text: unsafe })])); await tick(500);
        expect(f.element.textContent).toBe(unsafe); expect(f.element.querySelector('img,script')).toBeNull();
        const oldEpoch = f.registry.getView().epoch;
        f.replies.push(f.reply([f.command('refresh')])); await tick(500);
        expect(f.onRefresh).toHaveBeenCalledTimes(1);
        expect(f.receipts().at(-1)).toMatchObject({ ok: true, result: { refreshed: true } });
        expect(f.receipts().at(-1).view.epoch).not.toBe(oldEpoch);
        expect(f.element.textContent).toBe('Fresh rendered reply');
        expect(f.api.mock.calls.every(([path]) => path.startsWith(ROOT))).toBe(true);
    });
    test('duplicate delivery applies a write at most once and never replays its acknowledgement', async () => {
        const f = fixture(), write = jest.spyOn(f.registry, 'write'), command = f.command('writeText', { nodeId: f.handle.nodeId, text: 'once' });
        f.replies.push(f.reply([command]), f.reply([command]));
        await f.controller.connect(); await tick(); await tick(500);
        expect(write).toHaveBeenCalledTimes(1); expect(f.receipts()).toHaveLength(1);
        expect(f.controller.getState().status).toBe('disconnected');
        const calls = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(calls);
        await expect(f.controller.connect()).rejects.toThrow('new native display connection');
    });
    test.each(['read failure', 'no commit'])('failed refresh emits a negative receipt and disconnects: %s', async failure => {
        const f = fixture();
        f.onRefresh.mockImplementationOnce(async () => { if (failure === 'read failure') throw Error('Transcript read failed'); });
        f.replies.push(f.reply([f.command('refresh')])); await f.controller.connect(); await tick();
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: false, view: f.view, error: expect.any(String) })]);
        expect(f.receipts()[0]).not.toHaveProperty('result'); expect(f.controller.getState().status).toBe('disconnected');
        const calls = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(calls);
    });
    test('commands against a replaced epoch fail before touching the newly displayed node', async () => {
        const f = fixture(), stale = f.command('writeText', { nodeId: f.handle.nodeId, text: 'stale' });
        await f.controller.connect(); f.publish(); f.replies.push(f.reply([stale])); await tick();
        expect(f.element.textContent).toBe('Rendered reply'); expect(f.receipts()[0].ok).toBe(false);
        expect(f.controller.getState().status).toBe('disconnected');
    });
    test.each(['poll', 'ack'])('a lost %s response causes no reconnect, retry or replay', async endpoint => {
        const f = fixture(), original = f.api.getMockImplementation(), write = jest.spyOn(f.registry, 'write');
        f.api.mockImplementation(async (path, init) => { if (path === ROOT + '/' + endpoint) throw Error('Response lost'); return original(path, init); });
        f.replies.push(f.reply([f.command('writeText', { nodeId: f.handle.nodeId, text: 'once' })]));
        await f.controller.connect(); await tick();
        expect(write).toHaveBeenCalledTimes(endpoint === 'ack' ? 1 : 0);
        expect(f.controller.getState().status).toBe('disconnected'); expect(f.calls('/' + endpoint)).toHaveLength(1);
        const calls = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(calls);
    });
    test.each(['registration', 'poll', 'ack'])('malformed %s fails closed without automatic reconnection', async endpoint => {
        const f = fixture(), original = f.api.getMockImplementation();
        f.api.mockImplementation(async (path, init) => {
            if (endpoint === 'registration' && path === ROOT && init.method === 'POST') return { ...f.registration(), surfaceId: 'invalid' };
            if (endpoint === 'poll' && path === ROOT + '/poll') return f.reply([], { commands: 'invalid' });
            if (endpoint === 'ack' && path === ROOT + '/ack') return { acknowledged: false };
            return original(path, init);
        });
        f.replies.push(f.reply([f.command('query')]));
        if (endpoint === 'registration') await expect(f.controller.connect()).rejects.toThrow('invalid');
        else await f.controller.connect();
        await tick(); expect(f.controller.getState().status).toBe('disconnected');
        const calls = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(calls);
    });
    test('dispose aborts a pending refresh and late completion cannot acknowledge or reconnect', async () => {
        const f = fixture(), gate = deferred(); f.onRefresh.mockReturnValueOnce(gate.promise);
        f.replies.push(f.reply([f.command('refresh')])); await f.controller.connect(); await tick();
        const signal = f.onRefresh.mock.calls[0][0]; expect(signal.aborted).toBe(false);
        f.controller.dispose(); f.controller.dispose(); expect(signal.aborted).toBe(true);
        expect(f.calls('/poll')[0][1].signal.aborted).toBe(true);
        gate.resolve(); await tick();
        expect(f.receipts()).toEqual([]); expect(f.controller.getStatus()).toEqual({ connected: false });
        expect(f.api.mock.calls.filter(([, init]) => init.method === 'DELETE')).toHaveLength(1);
        expect(() => f.registry.read(f.handle)).toThrow('no longer available');
        const calls = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(calls);
    });
    test('a pending poll expires locally and its late command never executes', async () => {
        const f = fixture(), gate = deferred(), write = jest.spyOn(f.registry, 'write');
        const command = f.command('writeText', { nodeId: f.handle.nodeId, text: 'late' });
        f.replies.push(() => gate.promise); await f.controller.connect(); await tick(); await tick(10000);
        expect(f.controller.getState().error).toContain('lease expired');
        gate.resolve(f.reply([command])); await tick();
        expect(write).not.toHaveBeenCalled(); expect(f.receipts()).toEqual([]);
        expect(f.controller.getState().status).toBe('disconnected');
    });
    test('a lost registration response remains terminal and is never automatically retried', async () => {
        const f = fixture(); f.api.mockRejectedValueOnce(Error('Registration response lost'));
        await expect(f.controller.connect()).rejects.toThrow('Registration response lost');
        expect(f.controller.getState().status).toBe('disconnected');
        await tick(30000); expect(f.api).toHaveBeenCalledTimes(1);
        await expect(f.controller.connect()).rejects.toThrow('new native display connection');
        expect(f.calls('/poll')).toEqual([]); expect(f.receipts()).toEqual([]);
    });
    test('dispose during registration closes a late surface without binding or polling it', async () => {
        const f = fixture(), gate = deferred(); f.api.mockReturnValueOnce(gate.promise);
        const connecting = f.controller.connect(); f.controller.dispose();
        expect(f.api.mock.calls[0][1].signal.aborted).toBe(true);
        gate.resolve(f.registration()); await connecting; await tick();
        expect(f.calls('/poll')).toEqual([]); expect(f.controller.getStatus()).toEqual({ connected: false });
        expect(f.api.mock.calls.filter(([, init]) => init.method === 'DELETE')).toHaveLength(1);
    });
});

describe('connected-client native clipboard writes', () => {
    test.each([unsafe, ''])('copies literal text %j with no clipboard reads or DOM fallback', async text => {
        const f = mountedRegistry(), clipboard = { writeText: jest.fn(async () => undefined), readText: jest.fn(), read: jest.fn() };
        const browser = clipboardEnvironment(f, clipboard);
        await expect(f.registry.copyText(f.handle, text)).resolves.toBeUndefined();
        expect(clipboard.writeText).toHaveBeenCalledTimes(1); expect(clipboard.writeText).toHaveBeenCalledWith(text);
        expect(clipboard.readText).not.toHaveBeenCalled(); expect(clipboard.read).not.toHaveBeenCalled();
        expect(browser.execCommand).not.toHaveBeenCalled(); expect(browser.inputs).toEqual([]);
        expect(f.element.textContent).toBe('Rendered reply'); expect(f.document.querySelector('img,script,textarea')).toBeNull();
    });
    test('does not acknowledge or poll again before the actual clipboard promise succeeds', async () => {
        const f = fixture(), gate = deferred(), writeText = jest.fn(() => gate.promise);
        const browser = clipboardEnvironment(f, { writeText });
        f.replies.push(f.reply([f.command('copyText', { text: unsafe })]));
        await f.controller.connect(); await tick(); await tick(500);
        expect(writeText).toHaveBeenCalledWith(unsafe); expect(f.receipts()).toEqual([]); expect(f.calls('/poll')).toHaveLength(1);
        gate.resolve(); await tick();
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, view: f.view, result: { copied: true } })]);
        expect(browser.execCommand).not.toHaveBeenCalled(); expect(f.controller.getState().status).toBe('connected');
    });
    test('propagates clipboard permission rejection without fallback or a success receipt', async () => {
        const denied = new Error('Clipboard permission denied'), f = mountedRegistry();
        const writeText = jest.fn(async () => { throw denied; }), browser = clipboardEnvironment(f, { writeText });
        await expect(f.registry.copyText(f.handle, '')).rejects.toBe(denied);
        expect(writeText).toHaveBeenCalledTimes(1); expect(browser.execCommand).not.toHaveBeenCalled(); expect(browser.inputs).toEqual([]);
        const connected = fixture(), connectedBrowser = clipboardEnvironment(connected, { writeText });
        connected.replies.push(connected.reply([connected.command('copyText', { text: 'denied' })]));
        await connected.controller.connect(); await tick();
        expect(connected.receipts()).toEqual([expect.objectContaining({ ok: false, error: expect.any(String) })]);
        expect(connected.receipts()[0]).not.toHaveProperty('result'); expect(connected.controller.getState().status).toBe('disconnected');
        const calls = connected.api.mock.calls.length; await tick(30000);
        expect(connected.api).toHaveBeenCalledTimes(calls); expect(writeText).toHaveBeenCalledTimes(2);
        expect(connectedBrowser.execCommand).not.toHaveBeenCalled(); expect(connectedBrowser.inputs).toEqual([]);
    });
    test.each([['body', unsafe, true], ['dialog', '', true], ['dialog', unsafe, false], ['body', '', 'throw']])('missing API fallback in %s copies literal text and cleans up after %j (%s)', async (parentKind, text, result) => {
        const f = mountedRegistry(), browser = clipboardEnvironment(f, undefined);
        if (parentKind === 'dialog') f.document.body.insertAdjacentHTML('beforeend', '<dialog open id="first"></dialog><dialog open id="last"></dialog><dialog id="closed"></dialog>');
        const parent = parentKind === 'dialog' ? f.document.querySelector('#last') : f.document.body;
        const denied = new Error('execCommand failed');
        browser.execCommand.mockImplementation(command => {
            expect(command).toBe('copy'); expect(browser.inputs).toHaveLength(1);
            const input = browser.inputs[0];
            expect(input.parentElement).toBe(parent); expect(input.value).toBe(text);
            expect(input.focus).toHaveBeenCalledTimes(1); expect(input.select).toHaveBeenCalledTimes(1);
            if (result === 'throw') throw denied;
            return result;
        });
        const copying = f.registry.copyText(f.handle, text);
        if (result === true) await expect(copying).resolves.toBeUndefined();
        else if (result === false) await expect(copying).rejects.toThrow('Browser denied clipboard copying');
        else await expect(copying).rejects.toBe(denied);
        expect(browser.execCommand).toHaveBeenCalledTimes(1); expect(f.document.querySelector('textarea')).toBeNull();
        expect(browser.inputs[0].isConnected).toBe(false); expect(f.element.textContent).toBe('Rendered reply');
    });
    test.each(['epoch', 'revision', 'selection', 'surface'])('rejects a stale %s before clipboard access', async stale => {
        const f = fixture(), writeText = jest.fn(async () => undefined), browser = clipboardEnvironment(f, { writeText });
        const command = f.command('copyText', { text: 'must not copy' });
        await f.controller.connect();
        if (stale === 'epoch') f.publish();
        if (stale === 'revision') command.revision = 'b'.repeat(64);
        if (stale === 'selection') f.registry.publish({ selection: { ...selection, chatId: 'other' }, revision, headerPresent: true, nodes: [{ index: 41, element: f.element }] });
        if (stale === 'surface') f.registry.bindSurface(randomUUID());
        f.replies.push(f.reply([command])); await tick();
        expect(writeText).not.toHaveBeenCalled(); expect(browser.execCommand).not.toHaveBeenCalled(); expect(browser.inputs).toEqual([]);
        expect(f.controller.getState().status).toBe('disconnected');
    });
    test('an aborted pending poll cannot dispatch a late clipboard command', async () => {
        const f = fixture(), gate = deferred(), writeText = jest.fn(async () => undefined), browser = clipboardEnvironment(f, { writeText });
        const command = f.command('copyText', { text: 'late' });
        f.replies.push(() => gate.promise); await f.controller.connect(); await tick();
        await f.controller.disconnect(); gate.resolve(f.reply([command])); await tick();
        expect(f.calls('/poll')[0][1].signal.aborted).toBe(true); expect(writeText).not.toHaveBeenCalled();
        expect(browser.execCommand).not.toHaveBeenCalled(); expect(f.receipts()).toEqual([]);
    });
    test.each([['disconnect', false], ['view', false], ['surface', false], ['selection', true]])('a pending clipboard completion after %s has unknown outcome and no stale receipt', async (replacement, reject) => {
        const f = fixture(), gate = deferred(), writeText = jest.fn(() => gate.promise), browser = clipboardEnvironment(f, { writeText });
        f.replies.push(f.reply([f.command('copyText', { text: 'in flight' })]));
        await f.controller.connect(); await tick(); expect(writeText).toHaveBeenCalledTimes(1);
        let nextSurfaceId;
        if (replacement === 'disconnect') await f.controller.disconnect();
        if (replacement === 'view') f.publish();
        if (replacement === 'surface') { nextSurfaceId = randomUUID(); f.registry.bindSurface(nextSurfaceId); }
        if (replacement === 'selection') f.registry.publish({ selection: { ...selection, chatId: 'other' }, revision, headerPresent: true, nodes: [{ index: 41, element: f.element }] });
        if (reject) gate.reject(new Error('Late clipboard rejection')); else gate.resolve();
        await tick();
        expect(f.receipts()).toEqual([]); expect(f.controller.getState().status).toBe('disconnected');
        if (replacement !== 'disconnect') expect(f.controller.getState().error).toContain('outcome is unknown');
        if (nextSurfaceId) expect(f.registry.read({ ...f.handle, surfaceId: nextSurfaceId })).toBe('Rendered reply');
        expect(browser.execCommand).not.toHaveBeenCalled();
        const calls = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(calls); expect(writeText).toHaveBeenCalledTimes(1);
    });
    test('surface replacement between clipboard settlement and controller continuation cannot acknowledge or unbind its replacement', async () => {
        const f = fixture(), writeText = jest.fn(async () => undefined), nextSurfaceId = randomUUID();
        clipboardEnvironment(f, { writeText });
        const copyText = f.registry.copyText.bind(f.registry);
        jest.spyOn(f.registry, 'copyText').mockImplementation(async (...args) => {
            await copyText(...args);
            f.registry.bindSurface(nextSurfaceId);
        });
        f.replies.push(f.reply([f.command('copyText', { text: 'once' })]));
        await f.controller.connect(); await tick();
        expect(writeText).toHaveBeenCalledTimes(1); expect(f.receipts()).toEqual([]);
        expect(f.controller.getState().status).toBe('disconnected');
        expect(f.registry.read({ ...f.handle, surfaceId: nextSurfaceId })).toBe('Rendered reply');
    });
    test.each(['duplicate command', 'ack rejection', 'invalid ack'])('a delivered clipboard operation is not replayed after %s', async failure => {
        const f = fixture(), writeText = jest.fn(async () => undefined), browser = clipboardEnvironment(f, { writeText });
        const command = f.command('copyText', { text: 'once' }), original = f.api.getMockImplementation();
        f.replies.push(f.reply([command]), f.reply([command]));
        f.api.mockImplementation(async (path, init) => {
            if (path === ROOT + '/ack' && failure === 'ack rejection') throw new Error('Acknowledgement response lost');
            if (path === ROOT + '/ack' && failure === 'invalid ack') return { acknowledged: false };
            return original(path, init);
        });
        await f.controller.connect(); await tick(); await tick(500);
        expect(writeText).toHaveBeenCalledTimes(1); expect(f.receipts()).toHaveLength(1);
        expect(f.receipts()[0]).toMatchObject({ ok: true, result: { copied: true } });
        expect(f.controller.getState().status).toBe('disconnected'); expect(browser.execCommand).not.toHaveBeenCalled();
        const calls = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(calls);
        await expect(f.controller.connect()).rejects.toThrow('new native display connection');
    });
});

describe('explicitly confirmed native clipboard reads', () => {
    function readFixture(clipboard = { readText: jest.fn(async () => unsafe) }) {
        const { window } = new JSDOM('<!doctype html><html><body><main><div class="message-text">Rendered reply</div></main></body></html>', { url: 'https://display.invalid/' });
        clipboardWindows.push(window);
        Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: clipboard });
        // JSDOM supplies real focus/events/DOM ownership but not modal dialog methods.
        window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
        window.HTMLDialogElement.prototype.close = function () { if (!this.open) return; this.open = false; this.dispatchEvent(new window.Event('close')); };
        const f = fixture(selection, false, window.document), command = f.command('readClipboard'), original = f.api.getMockImplementation();
        let delivered = false;
        f.api.mockImplementation(async (path, init) => {
            if (path === ROOT + '/poll') {
                if (!delivered) { delivered = true; return f.reply([command], { dialogCommandId: command.id }); }
                if (JSON.parse(init.body).dialogCommandId) return f.reply([], { dialogCommandId: command.id });
            }
            return original(path, init);
        });
        return { ...f, window, command, clipboard, buttons: () => f.document.querySelectorAll('dialog button') };
    }
    test('accepts only the surface action and exact discriminated bounded receipts', () => {
        const f = fixture(), command = f.command('readClipboard');
        expect(display.parseTavernHelperDisplayCommand(command)).toEqual(command);
        expect(display.parseTavernHelperDisplayPoll(f.reply([command]), f.surfaceId).commands).toEqual([command]);
        for (const patch of [{ text: '' }, { nodeId: f.handle.nodeId }, { messageId: 1 }, { focus: false }, { generationType: 'normal' }, { html: '' }, { dialog: {} }, { input: {} }, { buttons: {} }, { tagImport: {} }, { title: '' }, { severity: 'info' }, { format: 'text' }, { headerHtml: '' }, { extra: undefined }, { text: undefined }]) expect(() => display.parseTavernHelperDisplayCommand({ ...command, ...patch })).toThrow('invalid');
        const base = { surfaceId: f.surfaceId, commandId: command.id, view: f.view };
        for (const result of [{ read: false }, ...['', ' \n\t ', unsafe, '😀'.repeat(32768)].map(text => ({ read: true, text }))]) expect(display.parseTavernHelperDisplayCommandResponse({ ...base, result }, f.surfaceId, command.id, 'readClipboard').result).toEqual(result);
        for (const result of [{}, { read: true }, { read: false, text: '' }, { read: false, text: undefined }, { read: 1, text: '' }, { read: 'true', text: '' }, { read: true, text: null }, { read: true, text: '😀'.repeat(32768) + 'x' }, { read: true, text: '', closed: true }, { text: '' }]) expect(() => display.parseTavernHelperDisplayCommandResponse({ ...base, result }, f.surfaceId, command.id, 'readClipboard')).toThrow('invalid');
    });
    test.each(['', ' \n\t ', unsafe, '😀'.repeat(32768)])('reads only in the actual confirmation click and preserves text (case %#)', async value => {
        const gate = deferred(), readText = jest.fn(() => gate.promise), f = readFixture({ readText });
        await f.controller.connect(); await tick();
        const dialog = f.document.querySelector('dialog[open]'), [cancel, read] = f.buttons();
        expect(dialog.classList.contains('native-display-clipboard-dialog')).toBe(true);
        expect(dialog.querySelector('h2').textContent).toBe('Read clipboard for script?');
        expect(dialog.textContent).toContain('current clipboard text will be sent to this script and its backend');
        expect(dialog.textContent).toContain('sensitive data');
        expect([cancel.textContent, read.textContent]).toEqual(['Cancel', 'Read clipboard']);
        expect(cancel.autofocus).toBe(true); expect(read.autofocus).toBe(false); expect(f.document.activeElement).toBe(cancel);
        expect(readText).not.toHaveBeenCalled(); expect(f.receipts()).toEqual([]);
        let clicking = true;
        readText.mockImplementation(() => { expect(clicking).toBe(true); expect(dialog.open).toBe(true); return gate.promise; });
        read.click(); clicking = false;
        expect(readText).toHaveBeenCalledTimes(1); expect(read.disabled).toBe(true);
        read.click(); read.dispatchEvent(new f.window.MouseEvent('click', { bubbles: true }));
        expect(readText).toHaveBeenCalledTimes(1);
        await tick(25000); expect(f.receipts()).toEqual([]); expect(f.controller.getState().status).toBe('connected');
        expect(f.calls('/poll').slice(1).every(([, init]) => JSON.parse(init.body).dialogCommandId === f.command.id)).toBe(true);
        gate.resolve(value); await tick();
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { read: true, text: value } })]);
        expect(f.document.querySelector('dialog')).toBeNull(); expect(f.element.textContent).toBe('Rendered reply');
    });
    test.each(['Cancel', 'Escape', 'close'])('%s declines without invoking any clipboard API', async outcome => {
        const f = readFixture(); await f.controller.connect(); await tick();
        const dialog = f.document.querySelector('dialog');
        if (outcome === 'Cancel') f.buttons()[0].click();
        else if (outcome === 'Escape') dialog.dispatchEvent(new f.window.Event('cancel', { cancelable: true }));
        else dialog.close();
        await tick();
        expect(f.clipboard.readText).not.toHaveBeenCalled(); expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { read: false } })]);
        expect(f.document.querySelector('dialog')).toBeNull(); expect(f.controller.getState().status).toBe('connected');
    });
    test.each(['missing API', 'permission', 'synchronous rejection', 'overlong', 'invalid value'])('rejects %s instead of faking empty success', async failure => {
        const readText = jest.fn(() => {
            if (failure === 'synchronous rejection') throw Error('Clipboard denied');
            if (failure === 'permission') return Promise.reject(Error('Clipboard denied'));
            return Promise.resolve(failure === 'overlong' ? '😀'.repeat(32768) + 'x' : null);
        });
        const f = readFixture(failure === 'missing API' ? undefined : { readText });
        if (failure === 'missing API') Object.defineProperty(f.window.navigator, 'clipboard', { value: undefined });
        await f.controller.connect(); await tick(); expect(f.receipts()).toEqual([]); expect(readText).not.toHaveBeenCalled();
        f.buttons()[1].click(); await tick();
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: false, error: expect.any(String) })]);
        expect(f.receipts()[0]).not.toHaveProperty('result'); expect(f.controller.getState().status).toBe('disconnected');
        expect(f.document.querySelector('dialog')).toBeNull();
    });
    test.each(['Cancel', 'Escape', 'close'].flatMap(outcome => ['resolve', 'reject'].map(settlement => [outcome, settlement])))('discards pending %s and late clipboard %s without claiming a non-read', async (outcome, settlement) => {
        const gate = deferred(), readText = jest.fn(() => gate.promise), f = readFixture({ readText });
        await f.controller.connect(); await tick(); f.buttons()[1].click();
        const dialog = f.document.querySelector('dialog');
        if (outcome === 'Cancel') f.buttons()[0].click();
        else if (outcome === 'Escape') dialog.dispatchEvent(new f.window.Event('cancel', { cancelable: true }));
        else dialog.close();
        await tick();
        expect(f.receipts()).toEqual([]); expect(f.controller.getState().status).toBe('disconnected');
        expect(f.controller.getState().error).toContain('clipboard read owner changed');
        if (settlement === 'resolve') gate.resolve('private late text'); else gate.reject(Error('Late clipboard denial'));
        await tick(1000);
        expect(f.receipts()).toEqual([]); expect(readText).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(f.api.mock.calls)).not.toContain('private late text'); expect(f.document.querySelector('dialog')).toBeNull();
        const calls = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(calls); expect(readText).toHaveBeenCalledTimes(1);
    });
    test.each(['disconnect', 'publish', 'invalidate', 'surface', 'selection', 'container', 'removed dialog', 'closed without event'])('discards a pending read after %s with no stale receipt', async change => {
        const gate = deferred(), readText = jest.fn(() => gate.promise), f = readFixture({ readText });
        await f.controller.connect(); await tick(); f.buttons()[1].click();
        const dialog = f.document.querySelector('dialog');
        if (change === 'disconnect') await f.controller.disconnect();
        if (change === 'publish') f.publish();
        if (change === 'invalidate') f.registry.invalidate();
        if (change === 'surface') f.registry.bindSurface(randomUUID());
        if (change === 'selection') f.registry.publish({ selection: { ...selection, chatId: 'other' }, revision, headerPresent: true, nodes: [{ index: 41, element: f.element }] });
        if (change === 'container') f.container.remove();
        if (change === 'removed dialog') dialog.remove();
        if (change === 'closed without event') dialog.open = false;
        gate.resolve('private discarded text'); await tick();
        expect(f.receipts()).toEqual([]); expect(f.controller.getState().status).toBe('disconnected');
        expect(f.document.querySelector('dialog')).toBeNull(); expect(JSON.stringify(f.api.mock.calls)).not.toContain('private discarded text');
        const calls = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(calls); expect(readText).toHaveBeenCalledTimes(1);
    });
    test('rechecks ownership between popup settlement and controller continuation', async () => {
        const f = readFixture(), showPopup = f.registry.showPopup.bind(f.registry);
        jest.spyOn(f.registry, 'showPopup').mockImplementation(async (...args) => { const value = await showPopup(...args); f.registry.bindSurface(randomUUID()); return value; });
        await f.controller.connect(); await tick(); f.buttons()[1].click(); await tick();
        expect(f.receipts()).toEqual([]); expect(f.clipboard.readText).toHaveBeenCalledTimes(1); expect(f.controller.getState().status).toBe('disconnected');
    });
    test.each(['heartbeat failure', 'ownership lost', 'lease expiry'])('discards late reads after %s without an acknowledgement', async failure => {
        const gate = deferred(), readText = jest.fn(() => gate.promise), f = readFixture({ readText });
        await f.controller.connect(); await tick(); f.buttons()[1].click();
        const original = f.api.getMockImplementation();
        f.api.mockImplementation(async (path, init) => {
            if (path === ROOT + '/poll') {
                if (failure === 'heartbeat failure') throw Error('Heartbeat lost');
                if (failure === 'ownership lost') return f.reply();
                return new Promise(() => {});
            }
            return original(path, init);
        });
        await tick(failure === 'lease expiry' ? 10000 : 500);
        gate.resolve('late private text'); await tick(1000);
        expect(f.receipts()).toEqual([]); expect(f.controller.getState().status).toBe('disconnected'); expect(readText).toHaveBeenCalledTimes(1);
        expect(f.document.querySelector('dialog')).toBeNull();
    });
    test.each(['duplicate', 'lost ack', 'invalid ack'])('never reopens or rereads after %s', async failure => {
        const f = readFixture(), original = f.api.getMockImplementation(), show = jest.spyOn(f.registry, 'showPopup');
        f.api.mockImplementation(async (path, init) => {
            if (path === ROOT + '/ack' && failure === 'lost ack') throw Error('Receipt lost');
            if (path === ROOT + '/ack' && failure === 'invalid ack') return { acknowledged: false };
            if (path === ROOT + '/poll' && f.receipts().length) return f.reply([f.command]);
            return original(path, init);
        });
        await f.controller.connect(); await tick(); f.buttons()[1].click(); await tick(500);
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { read: true, text: unsafe } })]);
        expect(f.controller.getState().status).toBe('disconnected'); expect(show).toHaveBeenCalledTimes(1); expect(f.clipboard.readText).toHaveBeenCalledTimes(1);
        const calls = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(calls);
    });
    test.each(['epoch', 'revision', 'selection', 'surface'])('rejects stale %s commands without opening a dialog or reading', async stale => {
        const f = readFixture();
        if (stale === 'epoch') f.publish();
        if (stale === 'revision') f.command.revision = 'b'.repeat(64);
        if (stale === 'selection') f.registry.publish({ selection: { ...selection, chatId: 'other' }, revision, headerPresent: true, nodes: [{ index: 41, element: f.element }] });
        if (stale === 'selection') {
            await expect(f.controller.connect()).rejects.toThrow('selected conversation changed');
        } else {
            await f.controller.connect();
            if (stale === 'surface') f.registry.bindSurface(randomUUID());
            await tick();
        }
        expect(f.clipboard.readText).not.toHaveBeenCalled(); expect(f.document.querySelector('dialog')).toBeNull(); expect(f.controller.getState().status).toBe('disconnected');
    });
    test.each(['resolve', 'reject'])('container replacement discards a late %s even while the old container stays mounted', async settlement => {
        const { window } = new JSDOM('<!doctype html><html><body><main></main><aside></aside></body></html>', { url: 'https://display.invalid/' });
        clipboardWindows.push(window);
        const gate = deferred(), readText = jest.fn(() => gate.promise);
        Object.defineProperty(window.navigator, 'clipboard', { value: { readText } });
        window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
        window.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new window.Event('close')); };
        let container = window.document.querySelector('main');
        const registry = display.createNativeDisplayRegistry(() => container), view = registry.publish({ selection, revision, headerPresent: true, nodes: [] }), surfaceId = randomUUID();
        registry.bindSurface(surfaceId);
        const pending = registry.showPopup({ surfaceId, epoch: view.epoch }, { id: randomUUID(), action: 'readClipboard', epoch: view.epoch, revision });
        const rejected = expect(pending).rejects.toThrow('clipboard read owner changed');
        window.document.querySelectorAll('dialog button')[1].click();
        container = window.document.querySelector('aside');
        if (settlement === 'resolve') gate.resolve('private replaced text'); else gate.reject(Error('Late permission rejection'));
        await rejected; expect(window.document.querySelector('dialog')).toBeNull(); expect(readText).toHaveBeenCalledTimes(1);
    });
    test('permission rejection without an error value remains a failed receipt', async () => {
        const f = readFixture({ readText: jest.fn(() => Promise.reject()) });
        await f.controller.connect(); await tick(); f.buttons()[1].click(); await tick();
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: false })]); expect(f.receipts()[0]).not.toHaveProperty('result');
    });
    test.each(['Cancel', 'Escape'].flatMap(outcome => ['resolve', 'reject'].map(settlement => [outcome, settlement])))('pending %s discards before a queued close event and late %s microtask', async (outcome, settlement) => {
        const gate = deferred(), f = readFixture({ readText: jest.fn(() => gate.promise) });
        await f.controller.connect(); await tick(); f.buttons()[1].click();
        const dialog = f.document.querySelector('dialog');
        dialog.close = () => { dialog.open = false; setTimeout(() => dialog.dispatchEvent(new f.window.Event('close')), 0); };
        if (outcome === 'Cancel') f.buttons()[0].click();
        else dialog.dispatchEvent(new f.window.Event('cancel', { cancelable: true }));
        if (settlement === 'resolve') gate.resolve('private concurrent text'); else gate.reject(Error('Concurrent clipboard denial'));
        await tick();
        expect(f.receipts()).toEqual([]); expect(f.controller.getState().status).toBe('disconnected');
        expect(f.controller.getState().error).toContain('clipboard read owner changed'); expect(f.clipboard.readText).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(f.api.mock.calls)).not.toContain('private concurrent text'); expect(f.document.querySelector('dialog')).toBeNull();
    });
    test('a second read always needs a new actual confirmation', async () => {
        const f = readFixture(); await f.controller.connect(); await tick(); f.buttons()[1].click(); await tick();
        const second = { ...f.command, id: randomUUID() };
        f.replies.push(f.reply([second], { dialogCommandId: second.id })); await tick(500);
        expect(f.document.querySelector('dialog[open]')).not.toBeNull(); expect(f.clipboard.readText).toHaveBeenCalledTimes(1);
        f.buttons()[1].click(); await tick(); expect(f.clipboard.readText).toHaveBeenCalledTimes(2);
        expect(f.receipts().map(receipt => receipt.result)).toEqual([{ read: true, text: unsafe }, { read: true, text: unsafe }]);
    });
});

describe('connected native composer drafts', () => {
    test.each([unsafe, '', '😀'.repeat(32768)])('reads and writes mounted draft text literally (case %#)', value => {
        const f = mountedRegistry(selection, true, true), events = jest.fn(event => ({ target: event.target, text: f.input.value, draft: f.getDraft() }));
        f.document.body.addEventListener('input', events);
        f.input.value = 'Typed draft';
        const focus = jest.spyOn(f.input, 'focus');
        expect(f.registry.readInput(f.handle)).toBe('Typed draft');
        f.registry.writeInput(f.handle, value);
        expect(f.input.value).toBe(value); expect(f.registry.readInput(f.handle)).toBe(value);
        expect(f.getDraft()).toBe(value); expect(f.composer.write).toHaveBeenCalledTimes(1);
        expect(events).toHaveBeenCalledTimes(1); expect(events.mock.results[0].value).toEqual({ target: f.input, text: value, draft: value });
        expect(f.input.querySelector('img,script')).toBeNull(); expect(f.element.textContent).toBe('Rendered reply');
        expect(focus).not.toHaveBeenCalled();
    });
    test.each(['missing adapter', 'missing input', 'detached', 'disabled', 'other document', 'not textarea', 'stale', 'unbound', 'other surface', 'invalidated'])('rejects unavailable composer: %s', kind => {
        const f = mountedRegistry(selection, true, kind !== 'missing adapter');
        if (kind === 'missing input') f.composer.getInput.mockReturnValue(null);
        if (kind === 'detached') f.input.remove();
        if (kind === 'disabled') { f.input.disabled = true; f.input.setAttribute('disabled', ''); }
        if (kind === 'other document') f.composer.getInput.mockReturnValue(parseHTML('<html><body><textarea>Foreign draft</textarea></body></html>').document.querySelector('textarea'));
        if (kind === 'not textarea') f.composer.getInput.mockReturnValue(f.element);
        if (kind === 'stale') f.publish();
        if (kind === 'unbound') f.registry.unbindSurface();
        if (kind === 'other surface') f.registry.bindSurface(randomUUID());
        if (kind === 'invalidated') f.registry.invalidate();
        expect(() => f.registry.readInput(f.handle)).toThrow();
        expect(() => f.registry.writeInput(f.handle, 'must not write', true)).toThrow();
        if (f.composer) expect(f.composer.write).not.toHaveBeenCalled();
        expect(f.document.querySelectorAll('textarea')).toHaveLength(kind === 'missing adapter' || kind === 'detached' ? 0 : 1);
        expect(f.element.textContent).toBe('Rendered reply');
    });
    test('oversized reads and writes fail before changing draft state', () => {
        const f = mountedRegistry(selection, true, true);
        f.input.value = 'x'.repeat(65537);
        expect(() => f.registry.readInput(f.handle)).toThrow('invalid');
        f.input.value = 'Kept';
        for (const value of ['x'.repeat(65537), undefined, null, 1]) expect(() => f.registry.writeInput(f.handle, value)).toThrow('invalid');
        expect(f.input.value).toBe('Kept'); expect(f.composer.write).not.toHaveBeenCalled();
    });
    test.each([false, true])('writeInput focuses only when requested (%s)', focus => {
        const f = mountedRegistry(selection, true, true);
        const focusInput = jest.spyOn(f.input, 'focus').mockImplementation(() => Object.defineProperty(f.document, 'activeElement', { configurable: true, value: f.input }));
        f.registry.writeInput(f.handle, 'Draft', focus);
        expect(f.getDraft()).toBe('Draft'); expect(focusInput).toHaveBeenCalledTimes(focus ? 1 : 0);
        for (const invalid of [null, 0, 1, '', 'true', {}, []]) expect(() => f.registry.writeInput(f.handle, 'Must not write', invalid)).toThrow('invalid');
        expect(f.getDraft()).toBe('Draft');
    });
    test.each(['denied', 'replaced', 'disabled', 'unbound', 'new epoch'])('focus failure after writing is not confirmed or replayed (%s)', kind => {
        const f = mountedRegistry(selection, true, true);
        jest.spyOn(f.input, 'focus').mockImplementation(() => {
            if (kind === 'replaced') f.composer.getInput.mockReturnValue(null);
            if (kind === 'disabled') f.input.disabled = true;
            if (kind === 'unbound') f.registry.unbindSurface();
            if (kind === 'new epoch') f.publish();
        });
        expect(() => f.registry.writeInput(f.handle, 'Already written', true)).toThrow();
        expect(f.getDraft()).toBe('Already written'); expect(f.composer.write).toHaveBeenCalledTimes(1);
    });
    test('controller waits for actual composer focus before acknowledging a requested focus write', async () => {
        const f = fixture(selection, true);
        const focus = jest.spyOn(f.input, 'focus').mockImplementation(() => Object.defineProperty(f.document, 'activeElement', { configurable: true, value: f.input }));
        f.replies.push(f.reply([f.command('writeInput', { text: 'Focused draft', focus: true })]));
        await f.controller.connect(); await tick();
        expect(f.getDraft()).toBe('Focused draft'); expect(focus).toHaveBeenCalledTimes(1);
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { written: true } })]);
    });
    test('controller rejects unavailable focus and never repeats a delivered write', async () => {
        const f = fixture(selection, true), focus = jest.spyOn(f.input, 'focus').mockImplementation(() => {});
        f.replies.push(f.reply([f.command('writeInput', { text: 'Uncertain focus', focus: true })]));
        await f.controller.connect(); await tick();
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: false })]);
        expect(f.controller.getState().status).toBe('disconnected');
        await tick(30000);
        expect(focus).toHaveBeenCalledTimes(1); expect(f.composer.write).toHaveBeenCalledTimes(1);
    });
    test('strict composer commands have no node or message fields and bounded exact receipts', () => {
        const f = fixture(selection, true), read = f.command('readInput'), write = f.command('writeInput');
        expect(display.parseTavernHelperDisplayCommand(read)).toEqual(read);
        for (const text of ['', unsafe, '😀'.repeat(32768)]) expect(display.parseTavernHelperDisplayCommand({ ...write, text })).toEqual({ ...write, text });
        for (const focus of [false, true]) expect(display.parseTavernHelperDisplayCommand({ ...write, text: '', focus })).toEqual({ ...write, text: '', focus });
        for (const action of ['query', 'readText', 'writeText', 'copyText', 'readInput', 'refresh']) expect(() => display.parseTavernHelperDisplayCommand({ ...f.command(action), focus: false })).toThrow('invalid');
        for (const focus of [undefined, null, 0, 1, '', 'true', {}, []]) expect(() => display.parseTavernHelperDisplayCommand({ ...write, text: '', focus })).toThrow('invalid');
        for (const extra of [{ text: '' }, { nodeId: f.handle.nodeId }, { messageId: 40 }, { nodeId: undefined }, { extra: true }]) expect(() => display.parseTavernHelperDisplayCommand({ ...read, ...extra })).toThrow('invalid');
        for (const extra of [{}, { text: undefined }, { text: null }, { text: 1 }, { text: '😀'.repeat(32769) }, { text: '', nodeId: f.handle.nodeId }, { text: '', messageId: 40 }, { text: '', extra: true }]) expect(() => display.parseTavernHelperDisplayCommand({ ...write, ...extra })).toThrow('invalid');
        const receipt = { surfaceId: f.surfaceId, commandId: read.id, view: f.view };
        for (const text of ['', unsafe, 'x'.repeat(65536)]) expect(display.parseTavernHelperDisplayCommandResponse({ ...receipt, result: { text } }, f.surfaceId, read.id, 'readInput').result).toEqual({ text });
        expect(display.parseTavernHelperDisplayCommandResponse({ ...receipt, result: { written: true } }, f.surfaceId, read.id, 'writeInput').result).toEqual({ written: true });
        for (const [action, result] of [['readInput', {}], ['readInput', { text: 'x'.repeat(65537) }], ['readInput', { text: '', nodeId: f.handle.nodeId }], ['writeInput', { written: false }], ['writeInput', { written: true, text: '' }], ['writeInput', { text: '' }]]) expect(() => display.parseTavernHelperDisplayCommandResponse({ ...receipt, result }, f.surfaceId, read.id, action)).toThrow('invalid');
    });
    test.each([selection, { kind: 'group', id: 'team', chatId: 'shared' }])('controller reads actual input and commits literal and empty drafts for %s', async selected => {
        const f = fixture(selected, true);
        f.input.value = 'User draft'; f.replies.push(f.reply([f.command('readInput')]));
        await f.controller.connect(); await tick();
        expect(f.receipts().at(-1)).toMatchObject({ ok: true, result: { text: 'User draft' } });
        for (const text of [unsafe, '']) {
            f.replies.push(f.reply([f.command('writeInput', { text })])); await tick(500);
            expect(f.receipts().at(-1)).toMatchObject({ ok: true, result: { written: true } });
            expect(f.input.value).toBe(text); expect(f.getDraft()).toBe(text);
        }
        expect(f.element.textContent).toBe('Rendered reply'); expect(f.onRefresh).not.toHaveBeenCalled();
        expect(f.api.mock.calls.every(([path]) => path.startsWith(ROOT))).toBe(true);
    });
    test.each(['epoch', 'revision', 'selection', 'surface', 'disabled'])('controller rejects stale or unavailable composer before writing: %s', async kind => {
        const f = fixture(selection, true), command = f.command('writeInput', { text: 'must not write' });
        await f.controller.connect();
        if (kind === 'epoch') f.publish();
        if (kind === 'revision') command.revision = 'b'.repeat(64);
        if (kind === 'selection') f.registry.publish({ selection: { ...selection, chatId: 'other' }, revision, headerPresent: true, nodes: [{ index: 41, element: f.element }] });
        if (kind === 'surface') f.registry.bindSurface(randomUUID());
        if (kind === 'disabled') f.input.disabled = true;
        f.replies.push(f.reply([command])); await tick();
        expect(f.composer.write).not.toHaveBeenCalled(); expect(f.input.value).toBe('');
        expect(f.controller.getState().status).toBe('disconnected');
        if (kind !== 'selection' && kind !== 'surface') expect(f.receipts()[0]).toMatchObject({ ok: false });
    });
    test('disconnect prevents a late poll from changing the draft', async () => {
        const f = fixture(selection, true), gate = deferred(), command = f.command('writeInput', { text: 'late' });
        f.replies.push(() => gate.promise); await f.controller.connect(); await tick();
        await f.controller.disconnect(); gate.resolve(f.reply([command])); await tick();
        expect(f.composer.write).not.toHaveBeenCalled(); expect(f.receipts()).toEqual([]);
        const calls = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(calls);
    });
    test.each(['duplicate command', 'lost receipt', 'invalid receipt'])('composer write is never replayed after %s', async failure => {
        const f = fixture(selection, true), command = f.command('writeInput', { text: unsafe }), original = f.api.getMockImplementation();
        f.replies.push(f.reply([command]), f.reply([command]));
        f.api.mockImplementation(async (path, init) => {
            if (path === ROOT + '/ack' && failure === 'lost receipt') throw Error('Receipt lost');
            if (path === ROOT + '/ack' && failure === 'invalid receipt') return { acknowledged: false };
            return original(path, init);
        });
        await f.controller.connect(); await tick(); await tick(500);
        expect(f.composer.write).toHaveBeenCalledTimes(1); expect(f.input.value).toBe(unsafe);
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { written: true } })]);
        expect(f.controller.getState().status).toBe('disconnected');
        const calls = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(calls);
    });
});

describe('awaited native popup output', () => {
    test.each(['text', 'markdown'])('shows %s output without advancing until a real dismissal', async format => {
        const f = mountedRegistry(); nativeDialogs(f);
        const command = { id: randomUUID(), action: 'showPopup', epoch: f.view.epoch, revision, text: unsafe, format, ...(format === 'markdown' ? { html: '<h3>Variables</h3><p><strong>kept</strong> &amp; literal</p>' } : {}) };
        let completed = false;
        const pending = f.registry.showPopup(f.handle, command).then(() => { completed = true; });
        const dialog = f.document.querySelector('dialog[open]'), content = dialog.querySelector('.native-display-popup-content');
        expect(dialog.getAttribute('aria-labelledby')).toBe(dialog.querySelector('h2').id);
        expect(dialog.getAttribute('aria-modal')).toBe('true');
        expect(content.textContent).toBe(format === 'text' ? unsafe : 'Variableskept & literal');
        expect(content.querySelector('script,img,[onerror]')).toBeNull();
        await Promise.resolve(); expect(completed).toBe(false);
        dialog.querySelector('button').click(); await pending;
        expect(completed).toBe(true); expect(f.document.querySelector('dialog')).toBeNull();
        expect(f.element.textContent).toBe('Rendered reply');
    });
    test.each(['publish', 'invalidate', 'disconnect', 'replace'])('closes and rejects a popup on owner invalidation: %s', async kind => {
        const f = mountedRegistry(); nativeDialogs(f);
        const pending = f.registry.showPopup(f.handle, { id: randomUUID(), action: 'showPopup', epoch: f.view.epoch, revision, text: 'Do not continue', format: 'text' });
        const rejected = expect(pending).rejects.toThrow('owner or transcript changed');
        if (kind === 'publish') f.publish();
        else if (kind === 'invalidate') f.registry.invalidate();
        else if (kind === 'disconnect') f.registry.unbindSurface();
        else f.registry.bindSurface(randomUUID());
        await rejected; expect(f.document.querySelector('dialog')).toBeNull();
    });
    test.each(['<script>alert(1)</script>', '<img src="https://invalid.test/x">', '<p onclick="alert(1)">text</p>', '<a href="javascript:alert(1)">text</a>', '<svg><text>unsafe</text></svg>'])('rejects non-policy markup before mounting: %s', html => {
        const f = mountedRegistry(); nativeDialogs(f);
        expect(() => f.registry.showPopup(f.handle, { id: randomUUID(), action: 'showPopup', epoch: f.view.epoch, revision, text: 'unsafe', format: 'markdown', html })).toThrow('invalid');
        expect(f.document.querySelector('dialog,script,img,svg')).toBeNull();
    });
    test.each([{ format: 'html' }, { format: 'markdown' }, { format: 'text', html: '' }, { format: 'text', focus: true }, { format: 'text', text: 'x'.repeat(65537) }, { format: 'markdown', html: 'x'.repeat(262145) }])('rejects invalid popup shape (case %#)', extra => {
        const f = mountedRegistry();
        expect(() => display.parseTavernHelperDisplayCommand({ id: randomUUID(), action: 'showPopup', epoch: f.view.epoch, revision, text: '', ...extra })).toThrow('invalid');
    });
    test.each(['dismiss', 'owner cancellation', 'heartbeat failure', 'duplicate', 'lost ack'])('renews while open, confirms only dismissal and never replays: %s', async outcome => {
        const f = fixture(); nativeDialogs(f);
        const cmd = f.command('showPopup', { text: unsafe, format: 'text' }), original = f.api.getMockImplementation();
        let delivered = false, cancelled = false;
        f.api.mockImplementation(async (path, init) => {
            if (path === ROOT + '/poll') {
                const body = JSON.parse(init.body);
                if (!delivered) { delivered = true; return f.reply([cmd], { dialogCommandId: cmd.id }); }
                if (body.dialogCommandId) {
                    expect(body.dialogCommandId).toBe(cmd.id);
                    if (cancelled && outcome === 'heartbeat failure') throw Error('Heartbeat unavailable');
                    return f.reply([], cancelled ? {} : { dialogCommandId: cmd.id });
                }
                return f.reply(outcome === 'duplicate' ? [cmd] : []);
            }
            if (path === ROOT + '/ack' && outcome === 'lost ack') throw Error('Receipt lost');
            return original(path, init);
        });
        await f.controller.connect(); await tick();
        expect(f.document.querySelector('dialog[open]')).not.toBeNull();
        await tick(25000);
        expect(f.controller.getState().status).toBe('connected'); expect(f.receipts()).toEqual([]);
        expect(f.document.querySelector('dialog[open]')).not.toBeNull();
        if (outcome === 'owner cancellation' || outcome === 'heartbeat failure') { cancelled = true; await tick(500); }
        else { f.document.querySelector('dialog button').click(); await tick(500); }
        expect(f.document.querySelector('dialog')).toBeNull();
        if (cancelled) expect(f.receipts()).toEqual([]);
        else expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { closed: true } })]);
        expect(f.controller.getState().status).toBe(outcome === 'dismiss' ? 'connected' : 'disconnected');
        await tick(1000); expect(f.document.querySelector('dialog')).toBeNull();
        expect(f.element.textContent).toBe('Rendered reply');
    });
});

describe('mounted native toast output', () => {
    test('native echo isolates style tokens and keeps original color when suppressing duplicates', () => {
        const f = mountedRegistry();
        const echo = { color: 'red', cssClass: 'native-display-loader wider_dialogue_popup', timeout: 0, extendedTimeout: 0, preventDuplicates: true, awaitDismissal: false };
        const cmd = { id: randomUUID(), action: 'showToast', text: 'styled', epoch: f.view.epoch, revision, severity: 'info', format: 'text', echo };
        for (const extra of [{ color: 3 }, { cssClass: [] }, { color: 'x'.repeat(257) }, { cssClass: 'x'.repeat(257) }]) {
            expect(() => f.registry.showToast(f.handle, { ...cmd, echo: { ...echo, ...extra } })).toThrow();
        }
        f.registry.showToast(f.handle, cmd);
        f.registry.showToast(f.handle, { ...cmd, id: randomUUID(), echo: { ...echo, color: 'blue' } });
        const notification = f.document.querySelector('.native-display-toast');
        expect(notification.style.backgroundColor).toBe('red');
        expect(notification.dataset.echoClass).toBe(echo.cssClass);
        expect(f.document.querySelector('.native-display-loader')).toBeNull();
        f.registry.unbindSurface();
    });
    test('native echo HTML validates title and message independently and deduplicates sanitized markup', () => {
        const f = mountedRegistry();
        const echo = { html: true, timeout: 0, extendedTimeout: 0, preventDuplicates: true, awaitDismissal: false };
        const cmd = { id: randomUUID(), action: 'showToast', text: '<b>**text**</b>', title: '<em>Title</em>', epoch: f.view.epoch, revision, severity: 'info', format: 'text', echo };
        for (const patch of [{ text: unsafe }, { title: '<i style="color:red">Title</i>' }, { echo: { ...echo, html: 1 } }]) {
            expect(() => f.registry.showToast(f.handle, { ...cmd, ...patch })).toThrow();
            expect(f.document.querySelector('.native-display-toast')).toBeNull();
        }
        f.registry.showToast(f.handle, cmd);
        f.registry.showToast(f.handle, { ...cmd, id: randomUUID() });
        expect(f.document.querySelectorAll('.native-display-toast')).toHaveLength(1);
        expect(f.document.querySelector('.native-display-toast strong em').textContent).toBe('Title');
        expect(f.document.querySelector('.native-display-toast-content b').textContent).toBe('**text**');
        f.registry.unbindSurface();
    });
    test.each(['click', 'dismiss', 'timeout', 'retire'])('reports one echo action on %s without attaching duplicates', async mode => {
        const f = fixture();
        const echo = { timeout: mode === 'timeout' ? 900 : 0, extendedTimeout: 0, preventDuplicates: true, awaitDismissal: false, clickable: true };
        const make = () => f.command('showToast', { text: unsafe, severity: 'info', format: 'text', echo });
        const first = make(), duplicate = make();
        f.replies.push(f.reply([first]), f.reply([duplicate]));
        await f.controller.connect(); await tick(500);
        const action = f.document.querySelector('button.native-display-toast-content');
        expect(action.textContent).toBe(unsafe);
        expect(action.querySelector('script,img')).toBeNull();
        if (mode === 'click') action.click();
        if (mode === 'dismiss') f.document.querySelector('[aria-label="Dismiss script notification"]').click();
        if (mode === 'retire') f.registry.retireCommand(first.id);
        await tick(500); action.click(); await tick(1500);
        const events = f.calls('/poll').map(([, init]) => JSON.parse(init.body).echoDismissal).filter(Boolean);
        expect(events).toEqual([{ commandId: duplicate.id, clicked: false }, ...(mode === 'retire' ? [] : [{ commandId: first.id, clicked: mode === 'click' }])]);
        expect(action.isConnected).toBe(false);
    });
    test('awaited echo action reports only in the terminal receipt', async () => {
        const f = fixture();
        const echo = { timeout: 0, extendedTimeout: 0, preventDuplicates: false, awaitDismissal: true, clickable: true };
        const command = f.command('showToast', { text: 'Activate', severity: 'info', format: 'text', echo });
        f.replies.push(f.reply([command], { dialogCommandId: command.id }));
        await f.controller.connect(); await tick();
        f.document.querySelector('button.native-display-toast-content').click(); await tick(1000);
        expect(f.receipts().map(row => row.result)).toEqual([{ closed: true, clicked: true }]);
        expect(f.calls('/poll').some(([, init]) => JSON.parse(init.body).echoDismissal)).toBe(false);
    });
    test.each(['manual', 'timer', 'owner loss'])('native echo waits for %s and shares a visible duplicate without replay', async mode => {
        const f = fixture();
        const echo = { timeout: 0, extendedTimeout: 0, preventDuplicates: true, awaitDismissal: false };
        const first = f.command('showToast', { text: unsafe, severity: 'info', format: 'text', echo });
        const second = f.command('showToast', { text: unsafe, severity: 'info', format: 'text', echo: { ...echo, awaitDismissal: true } });
        if (mode === 'timer') Object.assign(echo, { timeout: 1500, extendedTimeout: 250 });
        const original = f.api.getMockImplementation();
        let polls = 0, cancelled = false;
        f.api.mockImplementation(async (path, init) => {
            if (path !== ROOT + '/poll') return original(path, init);
            if (++polls === 1) return f.reply([first]);
            if (polls === 2) return f.reply([second], { dialogCommandId: second.id });
            return f.reply([], !cancelled && JSON.parse(init.body).dialogCommandId === second.id ? { dialogCommandId: second.id } : {});
        });
        await f.controller.connect(); await tick(1000);
        const toast = f.document.querySelector('.native-display-toast');
        expect(f.document.querySelectorAll('.native-display-toast')).toHaveLength(1);
        toast.dispatchEvent(new f.document.defaultView.Event('mouseenter'));
        await tick(10000);
        expect(f.receipts().map(row => row.result)).toEqual([{ shown: true }]);
        toast.dispatchEvent(new f.document.defaultView.Event('mouseleave'));
        await tick(249); expect(toast.isConnected).toBe(true);
        if (mode === 'manual') toast.querySelector('button').click();
        if (mode === 'owner loss') cancelled = true;
        await tick(600);
        expect(toast.isConnected).toBe(false);
        expect(f.receipts().map(row => row.result)).toEqual(cancelled ? [{ shown: true }] : [{ shown: true }, { closed: true }]);
    });
    test('rejects invalid echo deadlines and mixing progress or details with an echo', () => {
        const f = mountedRegistry();
        const echo = { timeout: 0, extendedTimeout: 1, preventDuplicates: true, awaitDismissal: true };
        const command = { id: randomUUID(), action: 'showToast', epoch: f.view.epoch, revision, text: unsafe, severity: 'info', format: 'text', echo };
        for (const extra of [{ echo: { ...echo, clickable: 1 } }, { persistent: true }, { details: { title: 'Title', text: 'Text' } }, { echo: { ...echo, timeout: -1 } }, { echo: { ...echo, extendedTimeout: 300001 } }, { echo: { ...echo, awaitDismissal: 1 } }]) {
            expect(() => f.registry.showToast(f.handle, { ...command, ...extra })).toThrow();
        }
        expect(f.document.querySelector('.native-display-toast')).toBeNull();
    });
    test.each([['text', undefined], ['markdown', undefined], ['text', false], ['markdown', false]])('mounts transient %s (persistent: %s) without stealing focus or waiting for dismissal', async (format, persistent) => {
        const f = fixture(), cmd = f.command('showToast', { text: unsafe, format, ...(persistent === undefined ? {} : { persistent }), ...(format === 'markdown' ? { html: '<strong>Kept</strong><p>literal &amp; {{user}}</p>' } : {}) });
        f.replies.push(f.reply([cmd]));
        await f.controller.connect(); await tick();
        const notification = f.document.querySelector('.native-display-toast');
        expect(notification.getAttribute('role')).toBe('status');
        expect(notification.getAttribute('aria-live')).toBe('polite');
        expect(notification.querySelector('script,img,dialog,[autofocus]')).toBeNull();
        if (format === 'text') expect(notification.querySelector('.native-display-toast-content').textContent).toBe(unsafe);
        else expect(notification.querySelector('strong').textContent).toBe('Kept');
        expect(f.receipts()).toEqual([expect.objectContaining({ commandId: cmd.id, ok: true, result: { shown: true } })]);
        expect(f.element.textContent).toBe('Rendered reply');
        await tick(4_999); expect(notification.isConnected).toBe(true);
        await tick(1); expect(f.document.querySelector('.native-display-toasts')).toBeNull();
        expect(f.receipts()).toHaveLength(1);
    });
    test('action loaders keep nested blocks independent and discard stale stop clicks', () => {
        const f = mountedRegistry();
        const command = mode => ({ id: randomUUID(), action: 'showToast', epoch: f.view.epoch, revision, text: unsafe, title: unsafe, format: 'text', persistent: true, loader: { mode, blocking: true, stopTooltip: unsafe } });
        const first = command('stoppable'), second = command('none'), third = command('static');
        for (const extra of [{ persistent: false }, { severity: 'warning' }, { loader: { ...first.loader, blocking: 'true' } }]) {
            expect(() => f.registry.showToast(f.handle, { ...first, ...extra })).toThrow();
        }
        for (const cmd of [first, second, third]) f.registry.showToast(f.handle, cmd);
        const stack = f.document.querySelector('.native-display-loaders');
        expect(stack.querySelectorAll('[role=status]')).toHaveLength(2);
        expect(stack.querySelector('img,script')).toBeNull();
        expect(stack.querySelector('strong').textContent).toBe(unsafe);
        expect(stack.querySelectorAll('button')).toHaveLength(1);
        const button = stack.querySelector('button');
        expect(button.title).toBe(unsafe);
        button.click(); button.click();
        expect(f.registry.takeLoaderStop()).toBe(first.id);
        expect(f.registry.takeLoaderStop()).toBeUndefined();
        f.registry.retireCommand(first.id); f.registry.retireCommand(third.id);
        expect(stack.isConnected).toBe(false);
        expect(f.container.hasAttribute('inert')).toBe(true);
        f.registry.showToast(f.handle, command('stoppable'));
        f.document.querySelector('.native-display-loader button').click();
        f.publish();
        expect(f.registry.takeLoaderStop()).toBeUndefined();
        expect(f.container.hasAttribute('inert')).toBe(false);
        expect(f.document.querySelector('.native-display-loader')).toBeNull();
    });
    test.each([false, true])('persistent notifications outlive both expiry periods and remain dismissible (details: %s)', async withDetails => {
        const f = mountedRegistry(); nativeDialogs(f);
        const cmd = { id: randomUUID(), action: 'showToast', epoch: f.view.epoch, revision, text: unsafe, title: unsafe, format: 'text', persistent: true, ...(withDetails ? { details: { title: unsafe, text: unsafe } } : {}) };
        f.registry.showToast(f.handle, cmd);
        const notification = f.document.querySelector('.native-display-toast');
        const detailsButton = notification.querySelector('.native-display-toast-details');
        if (detailsButton) detailsButton.click();
        await tick(5 * 60_000 + 1);
        expect(notification.isConnected).toBe(true);
        expect(notification.querySelector('.native-display-toast-content').textContent).toBe(unsafe);
        expect(notification.querySelector('strong').textContent).toBe(`info: ${unsafe}`);
        expect(notification.querySelector('img,script')).toBeNull();
        if (withDetails) expect(f.document.querySelector('dialog[open] pre').textContent).toBe(unsafe);
        expect(jest.getTimerCount()).toBe(0);
        notification.querySelector('[aria-label="Dismiss script notification"]').click();
        expect(f.document.querySelector('.native-display-toasts')).toBeNull();
        if (withDetails) {
            expect(f.document.querySelector('dialog[open]')).not.toBeNull();
            f.document.querySelector('dialog button').click();
            detailsButton.click();
            expect(f.document.querySelector('dialog')).toBeNull();
        }
        await tick(5_000);
        expect(f.document.querySelector('.native-display-toast')).toBeNull();
    });
    test.each(['info', 'success', 'warning', 'error'])('renders literal titles and accessible %s severity without executing markup', async severity => {
        const f = fixture(), cmd = f.command('showToast', { text: '<b>body</b>', format: 'text', title: '<img src=x onerror=bad()>', severity });
        f.replies.push(f.reply([cmd])); await f.controller.connect(); await tick();
        const notification = f.document.querySelector('.native-display-toast');
        expect(notification.dataset.severity).toBe(severity);
        expect(notification.getAttribute('role')).toBe(['warning', 'error'].includes(severity) ? 'alert' : 'status');
        expect(notification.querySelector('strong').textContent).toBe(`${severity}: <img src=x onerror=bad()>`);
        expect(notification.querySelector('.native-display-toast-content').textContent).toBe('<b>body</b>');
        expect(notification.querySelector('img,b,script')).toBeNull();
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { shown: true } })]);
    });
    test('rejects malformed toast metadata and metadata on other actions', () => {
        const f = fixture(), cmd = f.command('showToast', { text: 'body', format: 'text' });
        for (const metadata of [{ title: null }, { title: 1 }, { title: 'x'.repeat(8193) }, { severity: null }, { severity: 'debug' }, { severity: {} }, ...[undefined, null, 0, 1, 'true', {}, []].map(persistent => ({ persistent }))]) {
            expect(() => display.parseTavernHelperDisplayCommand({ ...cmd, ...metadata })).toThrow('invalid');
        }
        for (const metadata of [{ title: 'not allowed' }, { severity: 'info' }]) expect(() => display.parseTavernHelperDisplayCommand({ ...cmd, action: 'showPopup', ...metadata })).toThrow('invalid');
        for (const persistent of [false, true]) {
            const command = { ...cmd, persistent };
            expect(display.parseTavernHelperDisplayCommand(command)).toEqual(command);
            expect(display.parseTavernHelperDisplayPoll(f.reply([command]), f.surfaceId).commands).toEqual([command]);
            for (const action of [f.command('query'), f.command('readInput'), f.command('setSendButtonsEnabled', { enabled: true, controlId: randomUUID() }), { ...cmd, action: 'showPopup' }]) expect(() => display.parseTavernHelperDisplayCommand({ ...action, persistent })).toThrow('invalid');
        }
    });
    test.each([false, true])('rejects overflow without replacing prior notifications and dismissal frees capacity (persistent: %s)', persistent => {
        const f = mountedRegistry();
        const command = text => ({ id: randomUUID(), action: 'showToast', epoch: f.view.epoch, revision, text, format: 'text', persistent });
        for (const text of ['First', 'Second', 'Third']) f.registry.showToast(f.handle, command(text));
        expect(() => f.registry.showToast(f.handle, command('Fourth'))).toThrow('Dismiss an existing');
        expect([...f.document.querySelectorAll('.native-display-toast-content')].map(el => el.textContent)).toEqual(['First', 'Second', 'Third']);
        f.document.querySelector('.native-display-toast button').click();
        f.registry.showToast(f.handle, command('Fourth'));
        expect([...f.document.querySelectorAll('.native-display-toast-content')].map(el => el.textContent)).toEqual(['Second', 'Third', 'Fourth']);
    });
    test.each([false, true].flatMap(persistent => ['publish', 'selection', 'invalidate', 'unbind', 'replace'].map(reason => [persistent, reason])))('removes notifications (persistent: %s) on %s and clears expiration timers', async (persistent, reason) => {
        const f = mountedRegistry(); nativeDialogs(f);
        f.registry.showToast(f.handle, { id: randomUUID(), action: 'showToast', epoch: f.view.epoch, revision, text: 'Owned', format: 'text', persistent, ...(persistent ? { details: { title: 'Progress', text: 'Still running' } } : {}) });
        if (persistent) f.document.querySelector('.native-display-toast-details').click();
        if (reason === 'publish') f.publish();
        if (reason === 'selection') f.registry.publish({ selection: { ...selection, chatId: 'other' }, revision, headerPresent: true, nodes: [{ index: 41, element: f.element }] });
        if (reason === 'invalidate') f.registry.invalidate();
        if (reason === 'unbind') f.registry.unbindSurface();
        if (reason === 'replace') f.registry.bindSurface(randomUUID());
        expect(f.document.querySelector('.native-display-toasts')).toBeNull();
        expect(jest.getTimerCount()).toBe(0); await tick(5_000);
        expect(f.document.querySelector('.native-display-toast')).toBeNull();
        expect(f.document.querySelector('dialog')).toBeNull();
    });
    test.each(['<img src=x>', '<script>forbidden()</script>', '<p onclick="forbidden()">bad</p>', '<svg><text>bad</text></svg>'])('rejects unsafe server markup before mounting: %s', html => {
        const f = mountedRegistry();
        expect(() => f.registry.showToast(f.handle, { id: randomUUID(), action: 'showToast', epoch: f.view.epoch, revision, text: '', format: 'markdown', html })).toThrow('invalid');
        expect(f.document.querySelector('.native-display-toasts')).toBeNull();
    });
    test('validates toast formats, field limits and exactly shown receipts', () => {
        const f = fixture(), cmd = f.command('showToast', { text: '', format: 'text' });
        for (const patch of [{ format: undefined }, { format: 'html' }, { text: undefined }, { text: 'x'.repeat(65_537) }, { format: 'text', html: '' }, { format: 'markdown' }, { format: 'markdown', html: 'x'.repeat(262_145) }, { nodeId: randomUUID() }, { messageId: 0 }, { focus: false }]) expect(() => display.parseTavernHelperDisplayCommand({ ...cmd, ...patch })).toThrow('invalid');
        const response = result => ({ surfaceId: f.surfaceId, commandId: cmd.id, view: f.view, result });
        expect(display.parseTavernHelperDisplayCommandResponse(response({ shown: true }), f.surfaceId, cmd.id, 'showToast').result).toEqual({ shown: true });
        for (const result of [{ closed: true }, { shown: false }, { shown: true, extra: true }, {}]) expect(() => display.parseTavernHelperDisplayCommandResponse(response(result), f.surfaceId, cmd.id, 'showToast')).toThrow('invalid');
    });
    test('does not remount delivered notifications after a lost receipt', async () => {
        const f = fixture(), cmd = f.command('showToast', { text: 'One display', format: 'text' });
        const show = jest.spyOn(f.registry, 'showToast'), original = f.api.getMockImplementation();
        f.api.mockImplementation((path, init) => path === ROOT + '/ack' ? Promise.reject(Error('Lost receipt')) : original(path, init));
        f.replies.push(f.reply([cmd]), f.reply([cmd]));
        await f.controller.connect(); await tick(); await tick(20_000);
        expect(show).toHaveBeenCalledTimes(1);
        expect(f.controller.getState()).toMatchObject({ status: 'disconnected', error: 'Lost receipt' });
        expect(f.document.querySelector('.native-display-toasts')).toBeNull();
    });
    test('detail notifications acknowledge mounting before a literal accessible dialog is opened, closed or escaped', async () => {
        const f = fixture(); nativeDialogs(f);
        const cmd = f.command('showToast', { text: 'Tool failed', format: 'text', details: { title: unsafe, text: unsafe + '\nsecond cause: second message' } });
        f.replies.push(f.reply([cmd])); await f.controller.connect(); await tick();
        const button = f.document.querySelector('.native-display-toast-details');
        expect(button.textContent).toBe('Show details'); expect(button.type).toBe('button');
        expect(f.document.querySelector('dialog')).toBeNull();
        expect(f.receipts()).toEqual([expect.objectContaining({ commandId: cmd.id, ok: true, result: { shown: true } })]);
        button.focus(); button.click();
        let dialog = f.document.querySelector('.native-display-toast-details-dialog[open]');
        expect(dialog.getAttribute('aria-labelledby')).toBe(dialog.querySelector('h2').id);
        expect(dialog.getAttribute('aria-modal')).toBe('true');
        expect(dialog.querySelector('h2').textContent).toBe(unsafe);
        expect(dialog.querySelector('pre').textContent).toBe(cmd.details.text);
        expect(dialog.querySelector('script,img,[onclick],[onerror]')).toBeNull();
        expect(f.document.activeElement).toBe(dialog.querySelector('button'));
        const staleClose = dialog.querySelector('button'); staleClose.click();
        expect(f.document.querySelector('dialog')).toBeNull(); expect(f.document.activeElement).toBe(button);
        button.click(); dialog = f.document.querySelector('dialog[open]');
        staleClose.click(); expect(dialog.isConnected).toBe(true);
        const escape = new f.document.defaultView.Event('cancel', { cancelable: true }); dialog.dispatchEvent(escape);
        expect(escape.defaultPrevented).toBe(true); expect(f.document.querySelector('dialog')).toBeNull();
        expect(f.document.activeElement).toBe(button); expect(f.receipts()).toHaveLength(1);
        f.document.querySelector('[aria-label="Dismiss script notification"]').click();
        button.click(); expect(f.document.querySelector('dialog')).toBeNull();
        expect(f.element.textContent).toBe('Rendered reply');
    });
    test.each(['publish', 'selection', 'invalidate', 'unbind', 'replace'])('retires open details even after notification expiry on %s', async reason => {
        const f = mountedRegistry(); nativeDialogs(f);
        const cmd = { id: randomUUID(), action: 'showToast', epoch: f.view.epoch, revision, text: 'Owned', format: 'text', details: { title: 'Errors', text: unsafe } };
        f.registry.showToast(f.handle, cmd); f.document.querySelector('.native-display-toast-details').click();
        await tick(5000); expect(f.document.querySelector('.native-display-toast')).toBeNull();
        expect(f.document.querySelector('dialog[open]')).not.toBeNull(); expect(jest.getTimerCount()).toBe(1);
        if (reason === 'publish') f.publish();
        if (reason === 'selection') f.registry.publish({ selection: { ...selection, chatId: 'other' }, revision, headerPresent: true, nodes: [{ index: 41, element: f.element }] });
        if (reason === 'invalidate') f.registry.invalidate();
        if (reason === 'unbind') f.registry.unbindSurface();
        if (reason === 'replace') f.registry.bindSurface(randomUUID());
        expect(f.document.querySelector('dialog')).toBeNull(); expect(jest.getTimerCount()).toBe(0);
    });
    test.each(['normal poll', 'modal heartbeat'])('consumes idempotent retirement after toast expiry from %s without closing unrelated output', async channel => {
        const f = fixture(); nativeDialogs(f);
        const cmd = f.command('showToast', { text: 'Owned', format: 'text', details: { title: 'Errors', text: unsafe } });
        f.replies.push(f.reply([cmd])); await f.controller.connect(); await tick();
        f.document.querySelector('.native-display-toast-details').click(); await tick(5000);
        const details = f.document.querySelector('.native-display-toast-details-dialog');
        const otherId = randomUUID(); f.replies.push(f.reply([], { retiredCommandIds: [otherId] })); await tick(500);
        expect(details.isConnected).toBe(true);
        let popup;
        if (channel === 'modal heartbeat') {
            popup = f.command('showPopup', { text: 'Unrelated', format: 'text' });
            f.replies.push(f.reply([popup], { dialogCommandId: popup.id })); await tick(500);
        }
        const extra = popup ? { dialogCommandId: popup.id } : {};
        f.replies.push(f.reply([], { ...extra, retiredCommandIds: [cmd.id] }), f.reply([], { ...extra, retiredCommandIds: [cmd.id] }));
        await tick(1000);
        expect(details.isConnected).toBe(false);
        expect(f.controller.getState().status).toBe('connected');
        if (popup) { expect(f.document.querySelector('dialog[open]')).not.toBeNull(); f.document.querySelector('dialog button').click(); await tick(); }
        expect(f.receipts().filter(receipt => receipt.commandId === cmd.id)).toHaveLength(1);
    });
    test.each(['normal poll', 'modal heartbeat'].flatMap(channel => [false, true].map(withDetails => [channel, withDetails])))('retires persistent notifications through %s without closing unrelated output (details: %s)', async (channel, withDetails) => {
        const f = fixture(); nativeDialogs(f);
        const cmd = f.command('showToast', { text: 'Running', format: 'text', persistent: true, ...(withDetails ? { details: { title: 'Progress', text: unsafe } } : {}) });
        const other = f.command('showToast', { text: 'Other operation', format: 'text', persistent: true });
        f.replies.push(f.reply([cmd]), f.reply([other])); await f.controller.connect(); await tick(500);
        const notification = f.document.querySelector('.native-display-toast');
        const otherNotification = f.document.querySelectorAll('.native-display-toast')[1];
        if (withDetails) notification.querySelector('.native-display-toast-details').click();
        await tick(5_000);
        expect(notification.isConnected).toBe(true);
        f.replies.push(f.reply([], { retiredCommandIds: [randomUUID()] })); await tick(500);
        expect(notification.isConnected).toBe(true);
        let popup;
        if (channel === 'modal heartbeat') {
            popup = f.command('showPopup', { text: 'Unrelated', format: 'text' });
            f.replies.push(f.reply([popup], { dialogCommandId: popup.id })); await tick(500);
        }
        const extra = popup ? { dialogCommandId: popup.id } : {};
        f.replies.push(f.reply([], { ...extra, retiredCommandIds: [cmd.id] }), f.reply([], { ...extra, retiredCommandIds: [cmd.id] }));
        await tick(1_000);
        expect(notification.isConnected).toBe(false);
        expect(otherNotification.isConnected).toBe(true);
        expect(f.document.querySelector('.native-display-toast-details-dialog')).toBeNull();
        expect(f.controller.getState().status).toBe('connected');
        if (popup) { expect(f.document.querySelector('dialog[open]')).not.toBeNull(); f.document.querySelector('dialog button').click(); await tick(); }
        expect(f.receipts().filter(receipt => receipt.commandId === cmd.id)).toEqual([expect.objectContaining({ ok: true, result: { shown: true } })]);
        await f.controller.disconnect();
        expect(otherNotification.isConnected).toBe(false);
        expect(f.document.querySelector('.native-display-toasts')).toBeNull();
    });
    test('dismissal preserves active details and closing releases listeners while new details replace expired dialogs', async () => {
        const f = mountedRegistry(); nativeDialogs(f);
        const command = () => ({ id: randomUUID(), action: 'showToast', epoch: f.view.epoch, revision, text: 'Owned', format: 'text', details: { title: 'Errors', text: unsafe } });
        const first = command(); f.registry.showToast(f.handle, first);
        const button = f.document.querySelector('.native-display-toast-details'); button.click();
        const oldDialog = f.document.querySelector('dialog');
        f.document.querySelector('[aria-label="Dismiss script notification"]').click();
        expect(oldDialog.isConnected).toBe(true); expect(jest.getTimerCount()).toBe(1);
        button.click(); expect(f.document.querySelectorAll('dialog')).toHaveLength(1);
        const second = command(); f.registry.showToast(f.handle, second); f.document.querySelector('.native-display-toast-details').click();
        expect(oldDialog.isConnected).toBe(false); expect(f.document.querySelectorAll('dialog')).toHaveLength(1);
        f.registry.retireCommand(first.id); expect(f.document.querySelector('dialog[open]')).not.toBeNull();
        f.document.querySelector('dialog button').click(); await tick(5000);
        f.registry.retireCommand(second.id); expect(f.document.querySelector('dialog,.native-display-toast')).toBeNull();
        expect(jest.getTimerCount()).toBe(0);
    });
    test('locally retires retained details at five minutes without a poll and clears all callbacks and timers', async () => {
        const f = mountedRegistry(); nativeDialogs(f);
        const cmd = { id: randomUUID(), action: 'showToast', epoch: f.view.epoch, revision, text: 'Owned', format: 'text', details: { title: 'Errors', text: unsafe } };
        f.registry.showToast(f.handle, cmd);
        const button = f.document.querySelector('.native-display-toast-details'); button.click();
        const close = f.document.querySelector('dialog button');
        await tick(5 * 60_000 - 1);
        expect(f.document.querySelector('.native-display-toast')).toBeNull();
        expect(f.document.querySelector('dialog[open]')).not.toBeNull(); expect(jest.getTimerCount()).toBe(1);
        await tick(1);
        expect(f.document.querySelector('dialog')).toBeNull(); expect(jest.getTimerCount()).toBe(0);
        button.click(); close.click(); f.registry.retireCommand(cmd.id);
        expect(f.document.querySelector('dialog,.native-display-toast')).toBeNull(); expect(jest.getTimerCount()).toBe(0);
    });
    test('strictly bounds literal details and retirement IDs and rejects authority-bearing or misplaced fields', () => {
        const f = fixture(), cmd = f.command('showToast', { text: '', format: 'text' });
        for (const details of [{ title: '', text: '' }, { title: '😀'.repeat(4096), text: '😀'.repeat(32768) }]) expect(display.parseTavernHelperDisplayCommand({ ...cmd, details }).details).toEqual(details);
        for (const details of [undefined, null, [], {}, { title: '', text: 1 }, { title: null, text: '' }, { title: '', text: 'x'.repeat(65537) }, { title: '😀'.repeat(4096) + 'x', text: '' }, { title: '', text: '', html: '' }, { title: '', text: '', onclick: () => {} }, Object.defineProperty({ text: '' }, 'title', { get() { throw Error('Must not invoke'); } })]) expect(() => display.parseTavernHelperDisplayCommand({ ...cmd, details })).toThrow('invalid');
        for (const action of ['query', 'readText', 'writeText', 'readInput', 'writeInput', 'sendInput', 'copyText', 'readClipboard', 'refresh', 'revealMessage', 'showPopup', 'showCharacter', 'showDialog', 'showButtons', 'showInput', 'showTagImport']) expect(() => display.parseTavernHelperDisplayCommand({ ...cmd, action, details: { title: '', text: '' } })).toThrow('invalid');
        const ids = Array.from({ length: 256 }, () => randomUUID());
        expect(display.parseTavernHelperDisplayPoll(f.reply([], { retiredCommandIds: ids }), f.surfaceId).retiredCommandIds).toEqual(ids);
        for (const retiredCommandIds of [undefined, null, [], 'bad', ['bad'], [...ids, randomUUID()]]) expect(() => display.parseTavernHelperDisplayPoll(f.reply([], { retiredCommandIds }), f.surfaceId)).toThrow('invalid');
    });
    test('a lost detail mount receipt disconnects without replay or retaining a clickable callback', async () => {
        const f = fixture(); nativeDialogs(f);
        const cmd = f.command('showToast', { text: 'One display', format: 'text', details: { title: 'Errors', text: unsafe } });
        const show = jest.spyOn(f.registry, 'showToast'), original = f.api.getMockImplementation();
        let button;
        f.api.mockImplementation((path, init) => {
            if (path === ROOT + '/ack') { button = f.document.querySelector('.native-display-toast-details'); button.click(); return Promise.reject(Error('Lost receipt')); }
            return original(path, init);
        });
        f.replies.push(f.reply([cmd]), f.reply([cmd])); await f.controller.connect(); await tick(); await tick(20000);
        expect(show).toHaveBeenCalledTimes(1); expect(f.controller.getState().status).toBe('disconnected');
        expect(f.document.querySelector('dialog,.native-display-toast')).toBeNull();
        button.click(); expect(f.document.querySelector('dialog')).toBeNull(); expect(jest.getTimerCount()).toBe(0);
    });
});

describe('nonmodal native character definitions', () => {
    const selector = '.native-display-character-definition';
    const fullCard = {
        name: unsafe, description: unsafe, personality: 'Top-level personality', scenario: 'Top-level scenario', first_mes: 'Hello {{user}}',
        mes_example: '<START>\n{{char}}: literal', system_prompt: '{{original}}', post_history_instructions: 'Never expanded {{getvar::secret}}',
        creator: 'Card creator', character_version: '2', creator_notes: '</textarea><script>bad()</script>', alternate_greetings: [unsafe, '{{user}} alternate'],
        data: { description: 'Not preferred', extensions: { opaque: ['kept', { nested: true }] } }, unknown_extension: { html: unsafe },
    };
    const character = (card = fullCard) => ({ avatar: 'ada.png', name: unsafe, card: JSON.stringify(card) });
    const command = (f, extra = {}) => ({ id: randomUUID(), action: 'showCharacter', epoch: f.registry.getView().epoch, revision, characterId: 'ada', character: character(), ...extra });
    function mounted(connected = false) {
        const window = new JSDOM('<html><body><main><div class="message-text">Rendered reply</div></main></body></html>').window;
        clipboardWindows.push(window);
        return connected ? fixture(selection, true, window.document) : mountedRegistry(selection, true, true, window.document);
    }
    test('mounts a labelled read-only region, preserving every literal field and the actual conversation nodes', () => {
        const f = mounted(), before = f.registry.getView(), transcript = f.container.innerHTML;
        f.input.value = 'Unsent composer {{user}}'; f.input.focus();
        const originalNode = f.element, cmd = command(f);
        f.registry.showCharacter(f.handle, cmd);
        const panel = f.document.querySelector(selector), close = panel.querySelector('button');
        expect(panel.getAttribute('role')).toBe('region');
        expect(panel.getAttribute('aria-labelledby')).toBe(panel.querySelector('h2').id);
        expect(panel.querySelector('h2').textContent).toBe(`Character definition: ${unsafe}`);
        expect(panel.dataset.characterAvatar).toBe('ada.png');
        expect(panel.dataset.characterId).toBe('ada');
        expect(f.document.activeElement).toBe(close);
        expect(panel.querySelector('dialog,[aria-modal],img,script,[onerror],iframe')).toBeNull();
        for (const key of ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example', 'system_prompt', 'post_history_instructions', 'creator', 'character_version', 'creator_notes']) {
            const input = panel.querySelector(`textarea[name="${key}"]`);
            expect(input.readOnly).toBe(true); expect(input.value).toBe(fullCard[key]);
            expect(input.parentElement.tagName).toBe('LABEL');
        }
        for (const [index, value] of fullCard.alternate_greetings.entries()) expect(panel.querySelector(`textarea[name="alternate_greetings[${index}]"]`).value).toBe(value);
        expect(panel.querySelector('details summary').textContent).toContain('opaque fields');
        expect(panel.querySelector('textarea[name="raw_card"]').value).toBe(cmd.character.card);
        expect(f.registry.getView()).toEqual(before); expect(f.registry.getSelection()).toEqual(selection);
        expect(f.container.innerHTML).toBe(transcript); expect(f.container.firstElementChild).toBe(originalNode);
        expect(f.input.value).toBe('Unsent composer {{user}}'); expect(f.composer.write).not.toHaveBeenCalled();
        close.click(); expect(f.document.querySelector(selector)).toBeNull(); expect(f.document.activeElement).toBe(f.input);
    });
    test('reads nested card data and keeps opaque extensions without requiring a card schema', () => {
        const f = mounted(), card = { spec: 'chara_card_v2', data: { name: 'Nested Ada', description: unsafe, alternate_greetings: ['Nested {{user}}'], extensions: { future: { arbitrary: unsafe } } } };
        f.registry.showCharacter(f.handle, command(f, { character: character(card) }));
        const panel = f.document.querySelector(selector);
        expect(panel.querySelector('textarea[name="name"]').value).toBe('Nested Ada');
        expect(panel.querySelector('textarea[name="description"]').value).toBe(unsafe);
        expect(panel.querySelector('textarea[name="alternate_greetings[0]"]').value).toBe('Nested {{user}}');
        expect(JSON.parse(panel.querySelector('textarea[name="raw_card"]').value)).toEqual(card);
    });
    test('replaces one panel and never traps or persistently steals composer focus', () => {
        const f = mounted(); f.input.focus();
        f.registry.showCharacter(f.handle, command(f));
        const previous = f.document.querySelector(selector), oldClose = previous.querySelector('button');
        f.input.focus();
        f.registry.showCharacter(f.handle, command(f, { characterId: 'grace', character: { avatar: 'grace.png', name: 'Grace', card: '{}' } }));
        expect(previous.isConnected).toBe(false); expect(f.document.querySelectorAll(selector)).toHaveLength(1);
        const panel = f.document.querySelector(selector); expect(panel.dataset.characterId).toBe('grace');
        oldClose.click(); expect(panel.isConnected).toBe(true);
        f.input.focus(); panel.querySelector('button').click();
        expect(f.document.activeElement).toBe(f.input); expect(f.input.isConnected).toBe(true);
    });
    test.each(['publish', 'invalidate', 'unbind', 'replace'])('retires panel and detached Close handlers on %s', kind => {
        const f = mounted(); f.input.focus(); f.registry.showCharacter(f.handle, command(f));
        const panel = f.document.querySelector(selector), close = panel.querySelector('button');
        if (kind === 'publish') f.publish();
        if (kind === 'invalidate') f.registry.invalidate();
        if (kind === 'unbind') f.registry.unbindSurface(f.surfaceId);
        if (kind === 'replace') f.registry.bindSurface(randomUUID());
        expect(panel.isConnected).toBe(false); expect(f.document.querySelector(selector)).toBeNull();
        f.input.focus(); close.click(); expect(f.document.activeElement).toBe(f.input);
    });
    test('rejects invalid envelopes, raw JSON and UTF-8 overflow before replacing a valid panel', () => {
        const f = mounted(), cmd = command(f);
        f.registry.showCharacter(f.handle, cmd); const panel = f.document.querySelector(selector);
        const invalidCards = ['', '{', 'null', '[]', '"string"', 'true', '42', JSON.stringify({ text: '😀'.repeat(1024 * 1024) })];
        const invalidPatches = [
            { characterId: '' }, { characterId: '   ' }, { characterId: '../ada' }, { characterId: 'a/b' }, { characterId: 'a\\b' }, { characterId: '..' }, { characterId: 'ada..png' }, { characterId: 'a\u0000' }, { characterId: 'a'.repeat(241) }, { characterId: '界'.repeat(81) }, { characterId: 'ada:card' },
            { character: undefined }, { text: '' }, { format: 'text' }, { html: '<b>bad</b>' }, { focus: true }, { dialog: {} }, { messageId: 0 }, { nodeId: randomUUID() }, { extra: true },
            ...invalidCards.map(card => ({ character: { ...character(), card } })),
            ...[{ avatar: '../ada.png' }, { avatar: '' }, { avatar: 'ada.jpg' }, { avatar: 'a'.repeat(241) + '.png' }, { name: null }, { name: '😀'.repeat(1024 * 1024 + 1) }, { card: {} }, { extra: true }].map(patch => ({ character: { ...character(), ...patch } })),
        ];
        for (const patch of invalidPatches) {
            expect(() => display.parseTavernHelperDisplayCommand({ ...cmd, ...patch })).toThrow('invalid');
            expect(() => f.registry.showCharacter(f.handle, { ...cmd, ...patch })).toThrow('invalid');
            expect(f.document.querySelector(selector)).toBe(panel);
        }
        const raw = JSON.stringify({ text: 'x'.repeat(4 * 1024 * 1024 - 11) });
        expect(Buffer.byteLength(raw)).toBe(4 * 1024 * 1024);
        const limit = { ...cmd, characterId: 'a'.repeat(240), character: { ...character(), avatar: 'a'.repeat(240) + '.png', card: raw } };
        expect(display.parseTavernHelperDisplayCommand(limit).character.card).toBe(raw);
        f.registry.showCharacter(f.handle, limit);
        expect(f.document.querySelector('textarea[name="raw_card"]').value).toBe(raw);
        expect(() => display.parseTavernHelperDisplayCommand({ ...limit, character: { ...limit.character, card: raw + ' ' } })).toThrow('invalid');
        const sourceName = '  ' + 'Ada'.repeat(3000) + '  ';
        const named = { ...cmd, character: { ...character(), name: sourceName } };
        expect(display.parseTavernHelperDisplayCommand(named).character.name).toBe(sourceName);
        f.registry.showCharacter(f.handle, named);
        expect(f.document.querySelector(`${selector} h2`).textContent).toBe(`Character definition: ${sourceName}`);
    });
    test.each([' Ada ', '阿妲 (角色)', 'Cafe\u0301_2-角色', '界'.repeat(80), '.'])('preserves a server-safe character identifier and avatar: %s', id => {
        const f = mounted(), cmd = command(f, { characterId: id, character: { avatar: `${id}.png`, name: '  Source name  ', card: '{}' } });
        expect(display.parseTavernHelperDisplayCommand(cmd)).toEqual(cmd);
        f.registry.showCharacter(f.handle, cmd);
        const panel = f.document.querySelector(selector);
        expect(panel.dataset.characterId).toBe(id); expect(panel.dataset.characterAvatar).toBe(`${id}.png`);
    });
    test.each(['epoch', 'revision', 'surface', 'detached transcript', 'detached node'])('does not mount to a stale %s', kind => {
        const f = mounted(), cmd = command(f), handle = { ...f.handle };
        if (kind === 'epoch') cmd.epoch = randomUUID();
        if (kind === 'revision') cmd.revision = 'b'.repeat(64);
        if (kind === 'surface') handle.surfaceId = randomUUID();
        if (kind === 'detached transcript') f.container.remove();
        if (kind === 'detached node') f.element.remove();
        expect(() => f.registry.showCharacter(handle, cmd)).toThrow(); expect(f.document.querySelector(selector)).toBeNull();
    });
    test('accepts only an exact shown receipt, never a modal close receipt', () => {
        const f = mounted(), cmd = command(f), response = result => ({ surfaceId: f.surfaceId, commandId: cmd.id, view: f.view, result });
        expect(display.parseTavernHelperDisplayCommandResponse(response({ shown: true }), f.surfaceId, cmd.id, 'showCharacter').result).toEqual({ shown: true });
        for (const result of [{}, { shown: false }, { shown: true, closed: true }, { closed: true }, { shown: 'true' }]) expect(() => display.parseTavernHelperDisplayCommandResponse(response(result), f.surfaceId, cmd.id, 'showCharacter')).toThrow('invalid');
    });
    test('acknowledges only a mounted panel and continues polling without modal ownership or transcript refresh', async () => {
        const f = mounted(true), cmd = command(f), original = f.api.getMockImplementation();
        const popup = jest.spyOn(f.registry, 'showPopup'), show = jest.spyOn(f.registry, 'showCharacter');
        f.api.mockImplementation((path, init) => {
            if (path === ROOT + '/ack') expect(f.document.querySelector(selector)?.isConnected).toBe(true);
            return original(path, init);
        });
        f.replies.push(f.reply([cmd])); await f.controller.connect(); await tick();
        expect(show).toHaveBeenCalledTimes(1); expect(popup).not.toHaveBeenCalled();
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, commandId: cmd.id, view: f.view, result: { shown: true } })]);
        await tick(1500); expect(f.calls('/poll').length).toBeGreaterThan(1);
        for (const [, init] of f.calls('/poll')) expect(JSON.parse(init.body)).not.toHaveProperty('dialogCommandId');
        expect(f.onRefresh).not.toHaveBeenCalled(); expect(f.onReveal).not.toHaveBeenCalled(); expect(f.composer.write).not.toHaveBeenCalled();
        expect(f.element).toBe(f.container.firstElementChild); expect(f.element.textContent).toBe('Rendered reply');
        expect(f.controller.getState().status).toBe('connected');
    });
    test.each(['duplicate', 'lost ack'])('never mounts twice after %s', async outcome => {
        const f = mounted(true), cmd = command(f), original = f.api.getMockImplementation(), show = jest.spyOn(f.registry, 'showCharacter');
        if (outcome === 'lost ack') f.api.mockImplementation((path, init) => path === ROOT + '/ack' ? Promise.reject(Error('Receipt lost')) : original(path, init));
        f.replies.push(f.reply([cmd]), f.reply([cmd])); await f.controller.connect(); await tick(); await tick(1000);
        expect(show).toHaveBeenCalledTimes(1); expect(f.receipts()).toHaveLength(1);
        expect(f.controller.getState().status).toBe('disconnected'); expect(f.document.querySelector(selector)).toBeNull();
    });
    test.each(['mount failed', 'owner changed during mount'])('never acknowledges shown when %s', async kind => {
        const f = mounted(true), cmd = command(f), append = f.document.body.append.bind(f.document.body);
        jest.spyOn(f.document.body, 'append').mockImplementation((...nodes) => {
            if (nodes.some(node => node.matches?.(selector))) {
                if (kind === 'mount failed') return;
                append(...nodes); f.publish(); return;
            }
            append(...nodes);
        });
        f.replies.push(f.reply([cmd])); await f.controller.connect(); await tick();
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: false })]);
        expect(f.receipts()[0]).not.toHaveProperty('result'); expect(f.document.querySelector(selector)).toBeNull();
        expect(f.controller.getState().status).toBe('disconnected');
    });
});

describe('source-result native dialogs', () => {
    const options = { scroll: true, large: false, wide: false, wider: false, transparent: false, okButton: 'Continue', cancelButton: 'Back' };
    const payload = extra => ({ text: '**literal** <b>Kept</b>', html: '**literal** <b>Kept</b>', dialog: { ...options }, ...extra });
    test.each([['ok', 1], ['cancel', 0], ['Escape', null], ['close', null]])('returns the actual %s result only after closing', async (outcome, expected) => {
        const f = mountedRegistry(); nativeDialogs(f);
        const command = { id: randomUUID(), action: 'showDialog', epoch: f.view.epoch, revision, ...payload({ dialog: { ...options, header: '<b>Heading</b>', tooltip: '<img src=literal>', scroll: false, large: true, wide: true, wider: true, transparent: true }, headerHtml: '<b>Heading</b>' }) };
        let settled = false;
        const pending = f.registry.showPopup(f.handle, command).then(value => { settled = true; return value; });
        const dialog = f.document.querySelector('dialog[open]'), content = dialog.querySelector('.native-display-popup-content');
        expect(dialog.querySelector('h2 b').textContent).toBe('Heading');
        expect(content.textContent).toBe('**literal** Kept');
        expect(content.querySelector('strong,img,script')).toBeNull();
        expect(content.title).toBe('<img src=literal>');
        for (const flag of ['large', 'wide', 'wider', 'transparent', 'no-scroll']) expect(dialog.classList.contains('native-display-popup-' + flag)).toBe(true);
        const buttons = dialog.querySelectorAll('button');
        expect([...buttons].map(button => button.textContent)).toEqual(['Back', 'Continue']);
        await Promise.resolve(); expect(settled).toBe(false);
        if (outcome === 'ok') buttons[1].click();
        else if (outcome === 'cancel') buttons[0].click();
        else if (outcome === 'Escape') dialog.dispatchEvent(new f.document.defaultView.Event('cancel', { cancelable: true }));
        else dialog.close();
        expect(await pending).toBe(expected);
        expect(f.document.querySelector('dialog')).toBeNull(); expect(f.element.textContent).toBe('Rendered reply');
    });
    test.each([undefined, ''])('omits a missing or empty cancel caption (%s) without hiding an empty OK caption', async caption => {
        const f = mountedRegistry(); nativeDialogs(f);
        const dialogOptions = { ...options, okButton: '' }; delete dialogOptions.cancelButton;
        if (caption !== undefined) dialogOptions.cancelButton = caption;
        const pending = f.registry.showPopup(f.handle, { id: randomUUID(), action: 'showDialog', epoch: f.view.epoch, revision, ...payload({ dialog: dialogOptions }) });
        const buttons = f.document.querySelectorAll('dialog button');
        expect(buttons).toHaveLength(1); expect(buttons[0].textContent).toBe(''); expect(buttons[0].getAttribute('aria-label')).toBe('OK');
        buttons[0].click(); expect(await pending).toBe(1);
    });
    test.each(['publish', 'invalidate', 'unbind', 'replace'])('rejects without a choice on owner loss: %s', async change => {
        const f = mountedRegistry(); nativeDialogs(f);
        const pending = f.registry.showPopup(f.handle, { id: randomUUID(), action: 'showDialog', epoch: f.view.epoch, revision, ...payload() });
        const rejected = expect(pending).rejects.toThrow('owner or transcript changed');
        if (change === 'publish') f.publish(); else if (change === 'invalidate') f.registry.invalidate(); else if (change === 'unbind') f.registry.unbindSurface(); else f.registry.bindSurface(randomUUID());
        await rejected; expect(f.document.querySelector('dialog')).toBeNull();
    });
    test.each(['html', 'headerHtml'])('rejects active %s before mounting a dialog', field => {
        const f = mountedRegistry(); nativeDialogs(f);
        for (const html of ['<img src=x>', '<script>alert(1)</script>', '<span onclick="alert(1)">x</span>', '<svg><text>x</text></svg>']) {
            expect(() => f.registry.showPopup(f.handle, { id: randomUUID(), action: 'showDialog', epoch: f.view.epoch, revision, ...payload({ dialog: { ...options, header: 'Title' }, headerHtml: 'Title', [field]: html }) })).toThrow('invalid');
            expect(f.document.querySelector('dialog,script,img,svg')).toBeNull();
        }
    });
    test('strictly bounds options, header and exact result shapes', () => {
        const f = fixture(), cmd = f.command('showDialog', payload());
        expect(display.parseTavernHelperDisplayCommand(cmd)).toEqual(cmd);
        for (const extra of [{ format: 'html' }, { nodeId: f.handle.nodeId }, { messageId: 40 }, { focus: false }, { dialog: undefined }, { dialog: { ...options, scroll: 'true' } }, { dialog: { ...options, wide: undefined } }, { dialog: { ...options, extra: true } }, { dialog: { ...options, okButton: 'x'.repeat(257) } }, { dialog: { ...options, cancelButton: null } }, { dialog: { ...options, tooltip: 'x'.repeat(4097) } }, { dialog: { ...options, header: 'x'.repeat(8193) }, headerHtml: '' }, { dialog: { ...options, header: '' } }, { headerHtml: '' }, { html: 'x'.repeat(262145) }, { dialog: { ...options, header: '' }, headerHtml: 'x'.repeat(32769) }]) expect(() => display.parseTavernHelperDisplayCommand({ ...cmd, ...extra })).toThrow('invalid');
        const receipt = { surfaceId: f.surfaceId, commandId: cmd.id, view: f.view };
        for (const choice of [0, 1, null]) expect(display.parseTavernHelperDisplayCommandResponse({ ...receipt, result: { closed: true, choice } }, f.surfaceId, cmd.id, 'showDialog').result).toEqual({ closed: true, choice });
        for (const result of [{ closed: true }, { closed: false, choice: 1 }, { closed: true, choice: '1' }, { closed: true, choice: 2 }, { closed: true, choice: false }, { closed: true, choice: 1, text: '' }]) expect(() => display.parseTavernHelperDisplayCommandResponse({ ...receipt, result }, f.surfaceId, cmd.id, 'showDialog')).toThrow('invalid');
    });
    test.each(['ok', 'cancel', 'Escape', 'owner cancellation', 'heartbeat failure', 'duplicate', 'lost ack'])('keeps the dialog lease and never replays after %s', async outcome => {
        const f = fixture(); nativeDialogs(f);
        const cmd = f.command('showDialog', payload()), original = f.api.getMockImplementation();
        let delivered = false, cancelled = false;
        f.api.mockImplementation(async (path, init) => {
            if (path === ROOT + '/poll') {
                const body = JSON.parse(init.body);
                if (!delivered) { delivered = true; return f.reply([cmd], { dialogCommandId: cmd.id }); }
                if (body.dialogCommandId) {
                    expect(body.dialogCommandId).toBe(cmd.id);
                    if (cancelled && outcome === 'heartbeat failure') throw Error('Heartbeat lost');
                    return f.reply([], cancelled ? {} : { dialogCommandId: cmd.id });
                }
                return f.reply(outcome === 'duplicate' ? [cmd] : []);
            }
            if (path === ROOT + '/ack' && outcome === 'lost ack') throw Error('Receipt lost');
            return original(path, init);
        });
        await f.controller.connect(); await tick(); await tick(25000);
        expect(f.controller.getState().status).toBe('connected'); expect(f.receipts()).toEqual([]);
        const dialog = f.document.querySelector('dialog[open]'); expect(dialog).not.toBeNull();
        if (outcome === 'owner cancellation' || outcome === 'heartbeat failure') { cancelled = true; await tick(500); }
        else if (outcome === 'Escape') { dialog.dispatchEvent(new f.document.defaultView.Event('cancel', { cancelable: true })); await tick(500); }
        else { dialog.querySelectorAll('button')[outcome === 'cancel' ? 0 : 1].click(); await tick(500); }
        expect(f.document.querySelector('dialog')).toBeNull();
        if (cancelled) expect(f.receipts()).toEqual([]);
        else expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { closed: true, choice: outcome === 'cancel' ? 0 : outcome === 'Escape' ? null : 1 } })]);
        expect(f.controller.getState().status).toBe(['ok', 'cancel', 'Escape'].includes(outcome) ? 'connected' : 'disconnected');
        await tick(1000); expect(f.document.querySelector('dialog')).toBeNull(); expect(f.element.textContent).toBe('Rendered reply');
    });
});

describe('native icon picker', () => {
    test.each(['choose', 'none', 'cancel', 'Escape', 'close'])('filters all pages by alias and handles %s', async action => {
        const f = mountedRegistry(); nativeDialogs(f);
        const icons = [...Array.from({ length: 100 }, (_, i) => ['fa-' + i]), ['fa-cog', 'fa-gear']];
        const pending = f.registry.showPopup(f.handle, { id: randomUUID(), action: 'showIconPicker', epoch: f.view.epoch, revision, icons });
        const dialog = f.document.querySelector('dialog[open]'), grid = dialog.querySelector('.native-icon-grid');
        const search = dialog.querySelector('input'), more = dialog.querySelector('.native-display-popup-content > button');
        const filter = text => { search.value = text; search.dispatchEvent(new f.document.defaultView.Event('input')); };
        expect(grid.querySelector('.fa-cog')).toBeNull();
        more.click(); expect(grid.querySelector('.fa-cog')).not.toBeNull();
        filter('missing'); expect(grid.children).toHaveLength(0); expect(more.hidden).toBe(true);
        filter('GEAR'); expect(grid.children).toHaveLength(1);
        expect(grid.firstElementChild.getAttribute('aria-label')).toBe('cog, gear');
        if (action === 'choose') grid.querySelector('i').click();
        else if (action === 'none') dialog.querySelector('.native-display-popup-actions button:last-child').click();
        else if (action === 'cancel') dialog.querySelector('.native-display-popup-actions button').click();
        else if (action === 'Escape') dialog.dispatchEvent(new f.document.defaultView.Event('cancel', { cancelable: true }));
        else dialog.close();
        expect(await pending).toBe(action === 'choose' ? 'fa-cog' : action === 'none' ? '' : null);
        expect(f.document.querySelector('dialog')).toBeNull();
    });
    test.each(['togglePanels', 'showChatManager', 'renderPromptManager', 'previewPromptManager'])('%s cannot commit a late navigation to a replacement transcript', async action => {
        let release;
        const apply = jest.fn(), wait = new Promise(resolve => { release = resolve; });
        const navigate = jest.fn(async (_action, _signal, check) => { await wait; check(); apply(); });
        const f = fixture(selection, false, undefined, navigate);
        f.replies.push(f.reply([f.command(action)]));
        await f.controller.connect(); await tick(500);
        expect(navigate).toHaveBeenCalledTimes(1);
        f.publish(); release(); await tick();
        expect(apply).not.toHaveBeenCalled();
        expect(f.receipts()).not.toContainEqual(expect.objectContaining({ ok: true }));
    });

    test('showIconPicker rejects non-class names, oversized lists and mixed command payloads', () => {
        const f = fixture(), cmd = f.command('showIconPicker', { icons: [['fa-user']] });
        for (const icons of [undefined, [], [[]], [new Array(1)], [['fa-cog fa-spin']], [['fa-<b>']], [['fa-' + 'x'.repeat(126)]], [Array(33).fill('fa-x')], Array(4097).fill(['fa-x'])]) {
            expect(() => display.parseTavernHelperDisplayCommand({ ...cmd, icons })).toThrow('invalid');
        }
        expect(() => display.parseTavernHelperDisplayCommand({ ...cmd, html: '' })).toThrow('invalid');
        expect(() => display.parseTavernHelperDisplayCommand({ ...cmd, action: 'readInput' })).toThrow('invalid');
        const base = { surfaceId: f.surfaceId, commandId: cmd.id, view: f.view };
        for (const value of ['false', 'fa-cog fa-spin', false, undefined]) {
            expect(() => display.parseTavernHelperDisplayCommandResponse({ ...base, result: { closed: true, value } }, f.surfaceId, cmd.id, 'showIconPicker')).toThrow('invalid');
        }
    });
});

describe('source-result native button choices', () => {
    const options = { multiple: false, labels: [{ text: '<b>Save</b>', icon: 'fa-floppy-disk fa-fw', tooltip: '<img src=literal>' }, { text: 'Same' }, { text: 'Same' }] };
    const payload = (extra = {}) => ({ text: '**literal** <b>Kept</b>', html: '**literal** <b>Kept</b>', buttons: { ...options }, ...extra });
    test.each(['option', 'cancel', 'Escape', 'close'])('single selection resolves only its actual %s interaction', async action => {
        const f = mountedRegistry(); nativeDialogs(f);
        const pending = f.registry.showPopup(f.handle, { id: randomUUID(), action: 'showButtons', epoch: f.view.epoch, revision, ...payload() });
        const dialog = f.document.querySelector('dialog[open]'), choices = [...dialog.querySelectorAll('.native-display-button-options button')];
        expect(choices[0].autofocus).toBe(false); expect(dialog.querySelector('.native-display-popup-actions button').autofocus).toBe(true);
        expect(choices.map(button => button.textContent)).toEqual(['<b>Save</b>', 'Same', 'Same']);
        expect(choices[0].title).toBe('<img src=literal>');
        expect(choices[0].querySelector('i').getAttribute('aria-hidden')).toBe('true');
        expect(choices[0].querySelector('i').className).toContain('fa-floppy-disk fa-fw');
        expect(choices[0].querySelector('b,img')).toBeNull();
        expect(dialog.querySelector('.native-display-popup-content b').textContent).toBe('Kept');
        expect(dialog.querySelector('.native-display-popup-content').textContent).toContain('**literal**');
        expect(choices[0].getAttribute('aria-pressed')).toBeNull();
        if (action === 'option') choices[2].click();
        else if (action === 'cancel') dialog.querySelector('.native-display-popup-actions button').click();
        else if (action === 'Escape') dialog.dispatchEvent(new f.document.defaultView.Event('cancel', { cancelable: true }));
        else dialog.close();
        expect(await pending).toEqual(action === 'option' ? [2] : null);
        expect(f.document.querySelector('dialog')).toBeNull(); expect(f.element.textContent).toBe('Rendered reply');
    });
    test.each(['confirm', 'empty', 'Escape'])('multiple toggles retain insertion order and actual %s outcome', async action => {
        const f = mountedRegistry(); nativeDialogs(f);
        const pending = f.registry.showPopup(f.handle, { id: randomUUID(), action: 'showButtons', epoch: f.view.epoch, revision, ...payload({ buttons: { ...options, multiple: true } }) });
        const dialog = f.document.querySelector('dialog[open]'), choices = [...dialog.querySelectorAll('.native-display-button-options button')];
        expect(choices[0].autofocus).toBe(false); expect(dialog.querySelector('.native-display-popup-actions button').autofocus).toBe(true);
        if (action !== 'empty') for (const index of [1, 0, 1, 2, 1]) choices[index].click();
        expect(choices.map(button => button.getAttribute('aria-pressed'))).toEqual(action === 'empty' ? ['false', 'false', 'false'] : ['true', 'true', 'true']);
        expect(dialog.open).toBe(true);
        if (action === 'Escape') dialog.dispatchEvent(new f.document.defaultView.Event('cancel', { cancelable: true }));
        else dialog.querySelector('.native-display-popup-actions button').click();
        expect(await pending).toEqual(action === 'Escape' ? null : action === 'empty' ? [] : [0, 2, 1]);
    });
    test.each(['publish', 'invalidate', 'unbind', 'replace'])('rejects instead of inventing cancellation on owner %s', async change => {
        const f = mountedRegistry(); nativeDialogs(f);
        const pending = f.registry.showPopup(f.handle, { id: randomUUID(), action: 'showButtons', epoch: f.view.epoch, revision, ...payload() });
        const rejected = expect(pending).rejects.toThrow('owner or transcript changed');
        f.document.querySelector('.native-display-popup-actions button').textContent = 'Still pending';
        if (change === 'publish') f.publish(); else if (change === 'invalidate') f.registry.invalidate(); else if (change === 'unbind') f.registry.unbindSurface(); else f.registry.bindSurface(randomUUID());
        await rejected; expect(f.document.querySelector('dialog')).toBeNull();
    });
    test('rejects forged markup and bounded option shapes before a choice can mount', () => {
        const f = mountedRegistry(); nativeDialogs(f);
        const cmd = { id: randomUUID(), action: 'showButtons', epoch: f.view.epoch, revision, ...payload() };
        expect(display.parseTavernHelperDisplayCommand(cmd)).toEqual(cmd);
        const badLabels = [[], Array.from({ length: 129 }, () => ({ text: 'x' })), [null], ['string'], [{ text: '' }], [{ text: 1 }], [{ text: 'x'.repeat(4097) }], [{ text: 'x', extra: true }], [{ text: 'x', tooltip: null }], [{ text: 'x', tooltip: 'x'.repeat(4097) }], [{ text: 'x', icon: 'fa-x'.repeat(65) }], [{ text: 'x', icon: 'fa-save onclick=bad' }], [{ text: 'x', icon: '<img>' }], Array.from({ length: 128 }, () => ({ text: 'x'.repeat(520) }))];
        for (const labels of badLabels) expect(() => display.parseTavernHelperDisplayCommand({ ...cmd, buttons: { ...options, labels } })).toThrow('invalid');
        for (const extra of [{ buttons: undefined }, { buttons: { labels: options.labels } }, { buttons: { ...options, multiple: 'true' } }, { buttons: { ...options, extra: true } }, { format: 'html' }, { headerHtml: '' }, { dialog: {} }, { focus: false }, { html: undefined }, { html: 'x'.repeat(262145) }, { text: 'x'.repeat(65537) }]) expect(() => display.parseTavernHelperDisplayCommand({ ...cmd, ...extra })).toThrow('invalid');
        for (const html of ['<img src=x>', '<script>alert(1)</script>', '<b onclick=x>unsafe</b>', '<svg><text>x</text></svg>']) expect(() => f.registry.showPopup(f.handle, { ...cmd, html })).toThrow('invalid');
        expect(f.document.querySelector('dialog,script,img,svg')).toBeNull();
    });
    test('validates exact selection receipts without sorting or deduplicating their indexes', () => {
        const f = fixture(), cmd = f.command('showButtons', payload()), base = { surfaceId: f.surfaceId, commandId: cmd.id, view: f.view };
        for (const selection of [null, [], [2, 0, 1]]) expect(display.parseTavernHelperDisplayCommandResponse({ ...base, result: { closed: true, selection } }, f.surfaceId, cmd.id, 'showButtons').result).toEqual({ closed: true, selection });
        for (const result of [{ closed: true }, { closed: false, selection: [] }, { closed: true, selection: [0, 0] }, { closed: true, selection: [-1] }, { closed: true, selection: [128] }, { closed: true, selection: [0.5] }, { closed: true, selection: ['0'] }, { closed: true, selection: false }, { closed: true, selection: [], choice: 1 }]) expect(() => display.parseTavernHelperDisplayCommandResponse({ ...base, result }, f.surfaceId, cmd.id, 'showButtons')).toThrow('invalid');
    });
    test.each(['choose', 'Escape', 'owner cancellation', 'heartbeat failure', 'duplicate', 'lost ack'])('heartbeats while choosing and never remounts after %s', async outcome => {
        const f = fixture(); nativeDialogs(f);
        const cmd = f.command('showButtons', payload()), original = f.api.getMockImplementation(), show = jest.spyOn(f.registry, 'showPopup');
        let delivered = false, cancelled = false;
        f.api.mockImplementation(async (path, init) => {
            if (path === ROOT + '/poll') {
                const body = JSON.parse(init.body);
                if (!delivered) { delivered = true; return f.reply([cmd], { dialogCommandId: cmd.id }); }
                if (body.dialogCommandId) {
                    expect(body.dialogCommandId).toBe(cmd.id);
                    if (cancelled && outcome === 'heartbeat failure') throw Error('Heartbeat lost');
                    return f.reply([], cancelled ? {} : { dialogCommandId: cmd.id });
                }
                return f.reply(outcome === 'duplicate' ? [cmd] : []);
            }
            if (path === ROOT + '/ack' && outcome === 'lost ack') throw Error('Receipt lost');
            return original(path, init);
        });
        await f.controller.connect(); await tick(); await tick(25000);
        expect(f.controller.getState().status).toBe('connected'); expect(f.receipts()).toEqual([]);
        const dialog = f.document.querySelector('dialog[open]'); expect(dialog).not.toBeNull();
        if (outcome === 'owner cancellation' || outcome === 'heartbeat failure') { cancelled = true; await tick(500); }
        else if (outcome === 'Escape') { dialog.dispatchEvent(new f.document.defaultView.Event('cancel', { cancelable: true })); await tick(500); }
        else { dialog.querySelectorAll('.native-display-button-options button')[2].click(); await tick(500); }
        expect(f.document.querySelector('dialog')).toBeNull(); expect(show).toHaveBeenCalledTimes(1);
        if (cancelled) expect(f.receipts()).toEqual([]);
        else expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { closed: true, selection: outcome === 'Escape' ? null : [2] } })]);
        expect(f.controller.getState().status).toBe(['choose', 'Escape'].includes(outcome) ? 'connected' : 'disconnected');
        await tick(20000); expect(f.document.querySelector('dialog')).toBeNull(); expect(show).toHaveBeenCalledTimes(1);
    });
});

describe('source-result native text input', () => {
    const options = { defaultValue: '<img src=literal>', rows: 4, wide: true, large: false, okButton: '<b>Accept</b>', placeholder: '<i>Placeholder</i>', tooltip: '<img src=tooltip>', submitOnEnter: true };
    const payload = (extra = {}) => ({ text: '**literal** <b>Kept</b>', html: '**literal** <b>Kept</b>', input: { ...options }, ...extra });
    test.each(['confirm', 'empty', 'cancel', 'Escape', 'close'])('awaits actual %s without touching the composer or transcript', async action => {
        const f = mountedRegistry(selection, true, true); nativeDialogs(f);
        let completed = false;
        const pending = f.registry.showPopup(f.handle, { id: randomUUID(), action: 'showInput', epoch: f.view.epoch, revision, ...payload() }).then(value => { completed = true; return value; });
        const dialog = f.document.querySelector('dialog[open]'), input = dialog.querySelector('textarea'), buttons = dialog.querySelectorAll('.native-display-popup-actions button');
        expect(dialog.classList.contains('native-display-popup-wide')).toBe(true);
        expect(input.value).toBe(options.defaultValue); expect(input.rows).toBe(4); expect(input.maxLength).toBe(65536);
        expect(input.placeholder).toBe(options.placeholder); expect(input.title).toBe(options.tooltip); expect(input.autofocus).toBe(true);
        expect(input.getAttribute('aria-label')).toBe('Script input');
        expect(buttons[1].textContent).toBe('<b>Accept</b>'); expect(buttons[1].querySelector('b')).toBeNull();
        expect(dialog.querySelector('.native-display-popup-content').textContent).toContain('**literal**');
        expect(dialog.querySelector('.native-display-popup-content b').textContent).toBe('Kept');
        expect(dialog.querySelector('img,script,i')).toBeNull();
        await Promise.resolve(); expect(completed).toBe(false);
        input.value = action === 'empty' ? '' : unsafe;
        if (action === 'cancel') buttons[0].click();
        else if (action === 'Escape') dialog.dispatchEvent(new f.document.defaultView.Event('cancel', { cancelable: true }));
        else if (action === 'close') dialog.close();
        else buttons[1].click();
        expect(await pending).toBe(action === 'confirm' ? unsafe : action === 'empty' ? '' : null);
        expect(f.composer.write).not.toHaveBeenCalled(); expect(f.input.value).toBe(''); expect(f.element.textContent).toBe('Rendered reply');
        expect(f.document.querySelector('dialog')).toBeNull();
    });
    test.each([
        [1, true, {}, true], [4, true, {}, false], [4, true, { ctrlKey: true }, true],
        [1, false, {}, false], [4, false, { ctrlKey: true }, false],
        [1, true, { shiftKey: true }, false], [1, true, { altKey: true }, false],
        [1, true, { isComposing: true }, false], [4, true, { ctrlKey: true, shiftKey: true }, false],
    ])('rows=%s submitOnEnter=%s modifiers=%j confirms=%s', async (rows, submitOnEnter, modifiers, confirms) => {
        const f = mountedRegistry(); nativeDialogs(f);
        const pending = f.registry.showPopup(f.handle, { id: randomUUID(), action: 'showInput', epoch: f.view.epoch, revision, ...payload({ input: { ...options, rows, submitOnEnter } }) });
        const dialog = f.document.querySelector('dialog'), input = dialog.querySelector('textarea'); input.value = 'Typed input';
        const event = Object.assign(new f.document.defaultView.Event('keydown', { cancelable: true }), { key: 'Enter', ...modifiers });
        input.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(confirms); expect(dialog.open).toBe(!confirms);
        if (!confirms) dialog.close();
        expect(await pending).toBe(confirms ? 'Typed input' : null);
    });
    test.each(['publish', 'invalidate', 'unbind', 'replace'])('owner %s rejects instead of running a cancellation outcome', async change => {
        const f = mountedRegistry(); nativeDialogs(f);
        const pending = f.registry.showPopup(f.handle, { id: randomUUID(), action: 'showInput', epoch: f.view.epoch, revision, ...payload() });
        const rejected = expect(pending).rejects.toThrow('owner or transcript changed');
        f.document.querySelector('textarea').value = 'Unconfirmed';
        if (change === 'publish') f.publish(); else if (change === 'invalidate') f.registry.invalidate(); else if (change === 'unbind') f.registry.unbindSurface(); else f.registry.bindSurface(randomUUID());
        await rejected; expect(f.document.querySelector('dialog')).toBeNull();
    });
    test('strictly bounds options and rejects forged HTML before displaying anything', () => {
        const f = mountedRegistry(); nativeDialogs(f);
        const cmd = { id: randomUUID(), action: 'showInput', epoch: f.view.epoch, revision, ...payload() };
        expect(display.parseTavernHelperDisplayCommand(cmd)).toEqual(cmd);
        expect(display.parseTavernHelperDisplayCommand({ ...cmd, input: { ...options, rows: 100, defaultValue: 'x'.repeat(65536) } }).input.rows).toBe(100);
        for (const field of Object.keys(options)) { const input = { ...options }; delete input[field]; expect(() => display.parseTavernHelperDisplayCommand({ ...cmd, input })).toThrow('invalid'); }
        for (const patch of [{ rows: 0 }, { rows: -1 }, { rows: 101 }, { rows: 1.5 }, { rows: '4' }, { defaultValue: false }, { defaultValue: 'x'.repeat(65537) }, { defaultValue: '\0'.repeat(65536) }, { okButton: 'x'.repeat(257) }, { placeholder: null }, { placeholder: 'x'.repeat(4097) }, { tooltip: 'x'.repeat(4097) }, { large: 1 }, { wide: 'false' }, { submitOnEnter: 'true' }, { extra: true }]) expect(() => display.parseTavernHelperDisplayCommand({ ...cmd, input: { ...options, ...patch } })).toThrow('invalid');
        for (const patch of [{ input: undefined }, { html: undefined }, { html: 'x'.repeat(262145) }, { text: 'x'.repeat(65537) }, { buttons: {} }, { dialog: {} }, { headerHtml: '' }, { format: 'html' }, { focus: true }, { nodeId: randomUUID() }, { messageId: 0 }]) expect(() => display.parseTavernHelperDisplayCommand({ ...cmd, ...patch })).toThrow('invalid');
        for (const html of ['<img src=x>', '<script>x</script>', '<b onclick=x>unsafe</b>', '<svg><text>x</text></svg>']) expect(() => f.registry.showPopup(f.handle, { ...cmd, html })).toThrow('invalid');
        expect(f.document.querySelector('dialog,img,script,svg')).toBeNull();
    });
    test('confirmed empty strings cannot be confused with cancellation or invalid receipts', () => {
        const f = fixture(), cmd = f.command('showInput', payload()), base = { surfaceId: f.surfaceId, commandId: cmd.id, view: f.view };
        for (const value of [null, '', unsafe, 'x'.repeat(65536)]) expect(display.parseTavernHelperDisplayCommandResponse({ ...base, result: { closed: true, value } }, f.surfaceId, cmd.id, 'showInput').result).toEqual({ closed: true, value });
        for (const result of [{ closed: true }, { closed: false, value: '' }, { closed: true, value: false }, { closed: true, value: 0 }, { closed: true, value: [] }, { closed: true, value: 'x'.repeat(65537) }, { closed: true, value: '', choice: 1 }]) expect(() => display.parseTavernHelperDisplayCommandResponse({ ...base, result }, f.surfaceId, cmd.id, 'showInput')).toThrow('invalid');
    });
    test.each(['confirm', 'empty', 'cancel', 'Escape', 'owner cancellation', 'heartbeat failure', 'duplicate', 'lost ack'])('keeps a single live modal without replay after %s', async outcome => {
        const f = fixture(); nativeDialogs(f);
        const cmd = f.command('showInput', payload()), original = f.api.getMockImplementation(), show = jest.spyOn(f.registry, 'showPopup');
        let delivered = false, cancelled = false;
        f.api.mockImplementation(async (path, init) => {
            if (path === ROOT + '/poll') {
                const body = JSON.parse(init.body);
                if (!delivered) { delivered = true; return f.reply([cmd], { dialogCommandId: cmd.id }); }
                if (body.dialogCommandId) {
                    expect(body.dialogCommandId).toBe(cmd.id);
                    if (cancelled && outcome === 'heartbeat failure') throw Error('Heartbeat lost');
                    return f.reply([], cancelled ? {} : { dialogCommandId: cmd.id });
                }
                return f.reply(outcome === 'duplicate' ? [cmd] : []);
            }
            if (path === ROOT + '/ack' && outcome === 'lost ack') throw Error('Receipt lost');
            return original(path, init);
        });
        await f.controller.connect(); await tick(); await tick(25000);
        expect(f.controller.getState().status).toBe('connected'); expect(f.receipts()).toEqual([]);
        const dialog = f.document.querySelector('dialog[open]'); expect(dialog).not.toBeNull();
        dialog.querySelector('textarea').value = outcome === 'empty' ? '' : unsafe;
        if (outcome === 'owner cancellation' || outcome === 'heartbeat failure') { cancelled = true; await tick(500); }
        else if (outcome === 'Escape') { dialog.dispatchEvent(new f.document.defaultView.Event('cancel', { cancelable: true })); await tick(500); }
        else { dialog.querySelectorAll('.native-display-popup-actions button')[outcome === 'cancel' ? 0 : 1].click(); await tick(500); }
        expect(f.document.querySelector('dialog')).toBeNull(); expect(show).toHaveBeenCalledTimes(1);
        if (cancelled) expect(f.receipts()).toEqual([]);
        else expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { closed: true, value: ['cancel', 'Escape'].includes(outcome) ? null : outcome === 'empty' ? '' : unsafe } })]);
        expect(f.controller.getState().status).toBe(['confirm', 'empty', 'cancel', 'Escape'].includes(outcome) ? 'connected' : 'disconnected');
        await tick(20000); expect(f.document.querySelector('dialog')).toBeNull(); expect(show).toHaveBeenCalledTimes(1);
    });
});

describe('confirmed connected native composer sends', () => {
    function sendFixture(value = unsafe, controlled = true, generationType = 'normal') {
        const f = fixture(selection, true); nativeDialogs(f);
        const requestId = randomUUID(), gate = deferred();
        f.input.value = value;
        f.composer.send = jest.fn(async (_value, _signal, assertActive) => {
            if (controlled) await gate.promise;
            assertActive();
            // Admission legitimately consumes and disables the composer.
            f.input.value = ''; f.input.disabled = true;
            return requestId;
        });
        const command = f.command('sendInput', { text: value, generationType }), original = f.api.getMockImplementation();
        let delivered = false;
        f.api.mockImplementation(async (path, init) => {
            if (path === ROOT + '/poll') {
                if (!delivered) { delivered = true; return f.reply([command], { dialogCommandId: command.id }); }
                if (JSON.parse(init.body).dialogCommandId) return f.reply([], { dialogCommandId: command.id });
            }
            return original(path, init);
        });
        return { ...f, command, gate, requestId, buttons: () => f.document.querySelectorAll('dialog button') };
    }
    test('accepts only literal bounded non-command text and exact discriminated admission receipts', () => {
        const f = fixture(), base = f.command('sendInput', { generationType: 'normal' }), requestId = randomUUID();
        for (const text of ['', unsafe, '😀'.repeat(32768), ' \n message /not-a-command ']) {
            const command = { ...base, text };
            expect(display.parseTavernHelperDisplayCommand(command)).toEqual(command);
            expect(display.parseTavernHelperDisplayPoll(f.reply([command]), f.surfaceId).commands).toEqual([command]);
        }
        for (const patch of [{}, { text: null }, { text: 1 }, { text: undefined }, { text: 'x'.repeat(65537) }, { text: '😀'.repeat(32769) }, { text: '/' }, { text: ' \n\t/send hi' }, { text: '\uFEFF /echo hi' }, { text: '', focus: true }, { text: '', nodeId: randomUUID() }, { text: '', messageId: 1 }, { text: '', html: '<b>send</b>' }, { text: '', dialog: { okButton: 'Approve' } }, { text: '', headerHtml: '' }, { text: '', extra: true }]) {
            expect(() => display.parseTavernHelperDisplayCommand({ ...base, ...patch })).toThrow('invalid');
        }
        const continued = { ...base, text: '', generationType: 'continue' };
        expect(display.parseTavernHelperDisplayCommand(continued)).toEqual(continued);
        expect(display.parseTavernHelperDisplayPoll(f.reply([continued]), f.surfaceId).commands).toEqual([continued]);
        const { generationType: _generationType, ...missingType } = continued;
        for (const command of [missingType, ...[undefined, null, false, 1, '', 'CONTINUE', 'other'].map(generationType => ({ ...continued, generationType })), ...[' ', '\n', unsafe].map(text => ({ ...continued, text }))]) {
            expect(() => display.parseTavernHelperDisplayCommand(command)).toThrow('invalid');
            expect(() => display.parseTavernHelperDisplayPoll(f.reply([command]), f.surfaceId)).toThrow('invalid');
        }
        const otherCommands = [
            f.command('query'), f.command('readText', { nodeId: f.view.nodes[0].nodeId }),
            f.command('writeText', { nodeId: f.view.nodes[0].nodeId, text: '' }),
            f.command('readInput'), f.command('writeInput', { text: '' }), f.command('copyText', { text: '' }), f.command('refresh'),
            ...['showPopup', 'showToast'].map(action => f.command(action, { text: '', format: 'text' })),
            f.command('showDialog', { text: '', html: '', dialog: { scroll: true, large: false, wide: false, wider: false, transparent: false, okButton: 'OK' } }),
            f.command('showButtons', { text: '', html: '', buttons: { multiple: false, labels: [{ text: 'OK' }] } }),
            f.command('showInput', { text: '', html: '', input: { defaultValue: '', rows: 1, wide: false, large: false, okButton: 'Save', placeholder: '', tooltip: '', submitOnEnter: false } }),
        ];
        for (const command of otherCommands) {
            expect(display.parseTavernHelperDisplayCommand(command)).toEqual(command);
            for (const generationType of ['normal', 'continue']) expect(() => display.parseTavernHelperDisplayCommand({ ...command, generationType })).toThrow('invalid');
        }
        const receipt = { surfaceId: f.surfaceId, commandId: base.id, view: f.view };
        for (const result of [{ sent: false }, { sent: true, requestId }]) expect(display.parseTavernHelperDisplayCommandResponse({ ...receipt, result }, f.surfaceId, base.id, 'sendInput').result).toEqual(result);
        for (const result of [{}, { sent: 0 }, { sent: 'true', requestId }, { sent: true }, { sent: true, requestId: 'invalid' }, { sent: true, requestId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' }, { sent: false, requestId }, { sent: false, extra: true }, { sent: true, requestId, closed: true }, { sent: true, requestId: null }, { sent: true, requestId, generationType: 'continue' }, { sent: false, generationType: 'normal' }]) {
            expect(() => display.parseTavernHelperDisplayCommandResponse({ ...receipt, result }, f.surfaceId, base.id, 'sendInput')).toThrow('invalid');
        }
    });
    test.each([unsafe, '', '😀'.repeat(32768)])('requires fresh consent, previews literal text and returns admission only (case %#)', async value => {
        const f = sendFixture(value);
        await f.controller.connect(); await tick();
        const dialog = f.document.querySelector('dialog[open]'), [cancel, send] = f.buttons();
        expect(dialog.classList.contains('native-display-popup')).toBe(true);
        expect(dialog.querySelector('h2').textContent).toBe('Send script message?');
        expect(dialog.querySelector('.native-display-popup-content p').textContent).toContain('selected chat to the configured provider and may incur charges');
        expect(dialog.querySelector('pre').textContent).toBe(value);
        expect(dialog.querySelector('script,img,b,iframe')).toBeNull();
        expect([cancel.textContent, send.textContent]).toEqual(['Cancel', 'Send message']);
        expect(cancel.autofocus).toBe(true); expect(send.autofocus).toBe(false);
        expect(f.document.activeElement).toBe(cancel); expect(cancel.focus).toHaveBeenCalledTimes(1); expect(send.focus).not.toHaveBeenCalled();
        expect(f.composer.send).not.toHaveBeenCalled(); expect(f.composer.write).not.toHaveBeenCalled(); expect(f.receipts()).toEqual([]);
        send.click(); await tick();
        expect(f.composer.send).toHaveBeenCalledTimes(1); expect(f.document.querySelector('dialog')).toBeNull(); expect(f.receipts()).toEqual([]);
        expect(f.composer.send.mock.calls[0]).toEqual([value, expect.any(AbortSignal), expect.any(Function), 'normal']);
        f.gate.resolve(); await tick();
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { sent: true, requestId: f.requestId }, view: f.view })]);
        expect(f.controller.getState().status).toBe('connected'); expect(f.input.value).toBe(''); expect(f.input.disabled).toBe(true);
        expect(f.onRefresh).not.toHaveBeenCalled(); expect(f.element.textContent).toBe('Rendered reply');
    });
    test('continue uses fixed safe wording, defaults to Cancel and passes the captured intent as the fourth adapter argument', async () => {
        const f = sendFixture('', true, 'continue');
        await f.controller.connect();
        f.registry.write({ ...f.handle, nodeId: f.view.nodes[0].nodeId }, unsafe);
        await tick();
        const dialog = f.document.querySelector('dialog[open]'), [cancel, proceed] = f.buttons();
        expect(dialog.querySelector('h2').textContent).toBe('Continue script response?');
        expect(dialog.querySelector('.native-display-popup-content p').textContent).toBe('This continues the last character response in the selected chat using the configured provider and may incur charges. Confirm only if you want to continue this response.');
        expect(dialog.querySelector('pre').textContent).toBe('');
        expect(dialog.querySelector('script,img,b,iframe')).toBeNull();
        expect([cancel.textContent, proceed.textContent]).toEqual(['Cancel', 'Continue response']);
        expect(cancel.autofocus).toBe(true); expect(proceed.autofocus).toBe(false);
        expect(f.document.activeElement).toBe(cancel); expect(cancel.focus).toHaveBeenCalledTimes(1); expect(proceed.focus).not.toHaveBeenCalled();
        expect(f.composer.send).not.toHaveBeenCalled(); expect(f.composer.write).not.toHaveBeenCalled();
        proceed.click(); await tick();
        expect(f.composer.send.mock.calls).toEqual([['', expect.any(AbortSignal), expect.any(Function), 'continue']]);
        expect(f.receipts()).toEqual([]);
        f.gate.resolve(); await tick();
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { sent: true, requestId: f.requestId } })]);
    });
    test.each(['Cancel', 'Escape', 'close'])('%s returns cancellation without calling the adapter or changing the draft', async outcome => {
        const f = sendFixture(); await f.controller.connect(); await tick();
        const dialog = f.document.querySelector('dialog');
        if (outcome === 'Cancel') f.buttons()[0].click();
        else if (outcome === 'Escape') dialog.dispatchEvent(new f.document.defaultView.Event('cancel', { cancelable: true }));
        else dialog.close();
        await tick();
        expect(f.composer.send).not.toHaveBeenCalled(); expect(f.input.value).toBe(unsafe); expect(f.input.disabled).not.toBe(true);
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { sent: false } })]);
        expect(f.controller.getState().status).toBe('connected'); expect(f.document.querySelector('dialog')).toBeNull();
    });
    test('display connection and draft writing do not grant send authority; confirmation is consumed once', async () => {
        const f = mountedRegistry(selection, true, true); nativeDialogs(f);
        const requestId = randomUUID(), signal = new AbortController().signal;
        f.composer.send = jest.fn(async () => requestId);
        f.registry.writeInput(f.handle, 'Draft');
        await expect(f.registry.sendInput(f.handle, 'Draft', signal, 'normal')).rejects.toThrow('fresh confirmation');
        expect(f.composer.send).not.toHaveBeenCalled();
        const command = { id: randomUUID(), action: 'sendInput', epoch: f.view.epoch, revision, text: 'Draft', generationType: 'normal' };
        const pending = f.registry.showPopup(f.handle, command);
        f.document.querySelectorAll('dialog button')[1].click(); expect(await pending).toBe(1);
        await expect(f.registry.sendInput(f.handle, 'Draft', signal, 'normal')).resolves.toEqual({ sent: true, requestId });
        await expect(f.registry.sendInput(f.handle, 'Draft', signal, 'normal')).rejects.toThrow('fresh confirmation');
        expect(f.composer.send).toHaveBeenCalledTimes(1);
    });
    test.each(['normal', 'continue'])('empty composer and transcript writes do not grant %s authority or permit changing a confirmed intent', async generationType => {
        const f = mountedRegistry(selection, true, true); nativeDialogs(f);
        const requestId = randomUUID(), signal = new AbortController().signal;
        f.composer.send = jest.fn(async () => requestId);
        f.registry.write(f.handle, unsafe); f.registry.writeInput(f.handle, '');
        await expect(f.registry.sendInput(f.handle, '', signal, generationType)).rejects.toThrow('fresh confirmation');
        const command = { id: randomUUID(), action: 'sendInput', epoch: f.view.epoch, revision, text: '', generationType };
        const pending = f.registry.showPopup(f.handle, command);
        command.generationType = generationType === 'normal' ? 'continue' : 'normal';
        f.document.querySelectorAll('dialog button')[1].click(); expect(await pending).toBe(1);
        await expect(f.registry.sendInput(f.handle, '', signal, command.generationType)).rejects.toThrow('fresh confirmation');
        await expect(f.registry.sendInput(f.handle, '', signal, generationType)).rejects.toThrow('fresh confirmation');
        expect(f.composer.send).not.toHaveBeenCalled();
    });
    test.each(['different text', 'disabled', 'detached', 'missing input', 'other document', 'missing adapter', 'stale epoch', 'stale revision'])('rejects %s before opening or dispatching', async kind => {
        const f = sendFixture();
        if (kind === 'different text') f.input.value = 'User changed draft';
        if (kind === 'disabled') f.input.disabled = true;
        if (kind === 'detached') f.input.remove();
        if (kind === 'missing input') f.composer.getInput.mockReturnValue(null);
        if (kind === 'other document') f.composer.getInput.mockReturnValue(parseHTML('<html><body><textarea></textarea></body></html>').document.querySelector('textarea'));
        const send = f.composer.send;
        if (kind === 'missing adapter') delete f.composer.send;
        if (kind === 'stale epoch') f.publish();
        if (kind === 'stale revision') f.command.revision = 'b'.repeat(64);
        await f.controller.connect(); await tick();
        expect(send).not.toHaveBeenCalled(); expect(f.document.querySelector('dialog')).toBeNull();
        expect(f.controller.getState().status).toBe('disconnected'); expect(f.receipts()[0]).toMatchObject({ ok: false });
        if (kind === 'missing adapter') expect(f.controller.getState().error).toContain('does not support confirmed native display sending');
    });
    test.each(['text', 'disabled', 'input identity', 'epoch', 'owner', 'selection', 'abort'])('does not dispatch if %s changes while awaiting consent', async kind => {
        const f = sendFixture(); await f.controller.connect(); await tick();
        const send = f.buttons()[1];
        if (kind === 'text') f.input.value = 'Changed';
        if (kind === 'disabled') f.input.disabled = true;
        if (kind === 'input identity') {
            const input = f.document.createElement('textarea'); input.value = unsafe; f.document.body.append(input); f.composer.getInput.mockReturnValue(input);
        }
        if (kind === 'epoch') f.publish();
        if (kind === 'owner') f.registry.bindSurface(randomUUID());
        if (kind === 'selection') f.registry.publish({ selection: { ...selection, chatId: 'other' }, revision, headerPresent: true, nodes: [{ index: 41, element: f.element }] });
        if (kind === 'abort') await f.controller.disconnect();
        send.click(); await tick();
        expect(f.composer.send).not.toHaveBeenCalled(); expect(f.document.querySelector('dialog')).toBeNull();
        expect(f.receipts().some(receipt => receipt.ok)).toBe(false); expect(f.controller.getState().status).toBe('disconnected');
    });
    test.each(['text', 'disabled', 'input identity', 'epoch', 'owner', 'abort', 'container'])('rechecks %s after confirmation and aborts before calling the adapter', async kind => {
        const f = mountedRegistry(selection, true, true); nativeDialogs(f);
        f.input.value = unsafe; f.composer.send = jest.fn(async () => randomUUID());
        const abort = new AbortController();
        const pending = f.registry.showPopup(f.handle, { id: randomUUID(), action: 'sendInput', epoch: f.view.epoch, revision, text: unsafe, generationType: 'normal' });
        f.document.querySelectorAll('dialog button')[1].click(); await pending;
        if (kind === 'text') f.input.value = 'Changed';
        if (kind === 'disabled') f.input.disabled = true;
        if (kind === 'input identity') {
            const input = f.document.createElement('textarea'); input.value = unsafe; f.document.body.append(input); f.composer.getInput.mockReturnValue(input);
        }
        if (kind === 'epoch') f.publish();
        if (kind === 'owner') f.registry.bindSurface(randomUUID());
        if (kind === 'abort') abort.abort();
        if (kind === 'container') f.container.remove();
        await expect(f.registry.sendInput(f.handle, unsafe, abort.signal, 'normal')).rejects.toThrow();
        expect(f.composer.send).not.toHaveBeenCalled();
    });
    test.each(['text', 'disabled', 'input identity', 'selection', 'owner', 'abort'])('adapter guard prevents POST when %s changes during awaited preparation', async kind => {
        const f = sendFixture(), posted = jest.fn();
        f.composer.send.mockImplementation(async (_value, _signal, assertActive) => { await f.gate.promise; assertActive(); posted(); return f.requestId; });
        await f.controller.connect(); await tick(); f.buttons()[1].click(); await tick();
        expect(f.composer.send).toHaveBeenCalledTimes(1); expect(posted).not.toHaveBeenCalled();
        if (kind === 'text') f.input.value = 'Changed';
        if (kind === 'disabled') f.input.disabled = true;
        if (kind === 'input identity') {
            const input = f.document.createElement('textarea'); input.value = unsafe; f.document.body.append(input); f.composer.getInput.mockReturnValue(input);
        }
        if (kind === 'selection') f.registry.publish({ selection: { ...selection, chatId: 'other' }, revision, headerPresent: true, nodes: [{ index: 41, element: f.element }] });
        if (kind === 'owner') f.registry.bindSurface(randomUUID());
        if (kind === 'abort') await f.controller.disconnect();
        f.gate.resolve(); await tick();
        expect(posted).not.toHaveBeenCalled(); expect(f.receipts()).toEqual([]); expect(f.controller.getState().status).toBe('disconnected');
    });
    test('keeps modal heartbeats through consent and managed admission rather than awaiting terminal generation', async () => {
        const f = sendFixture(); await f.controller.connect(); await tick(); await tick(25000);
        expect(f.controller.getState().status).toBe('connected'); expect(f.composer.send).not.toHaveBeenCalled(); expect(f.receipts()).toEqual([]);
        f.buttons()[1].click(); await tick(); await tick(25000);
        expect(f.controller.getState().status).toBe('connected'); expect(f.receipts()).toEqual([]); expect(f.composer.send).toHaveBeenCalledTimes(1);
        const heartbeats = f.calls('/poll').slice(1).map(([, init]) => JSON.parse(init.body));
        expect(heartbeats.every(body => body.dialogCommandId === f.command.id)).toBe(true);
        expect(heartbeats.length).toBeGreaterThan(50);
        f.gate.resolve(); await tick();
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { sent: true, requestId: f.requestId } })]);
    });
    test.each(['invalid UUID', 'uppercase UUID', 'admission lost', 'owner lost after POST'])('%s remains unknown without a false receipt or resubmission', async kind => {
        const f = sendFixture(), posted = jest.fn();
        f.composer.send.mockImplementation(async () => {
            posted(); await f.gate.promise;
            if (kind === 'admission lost') throw Error('Managed admission response lost');
            if (kind === 'owner lost after POST') f.registry.bindSurface(randomUUID());
            return kind === 'invalid UUID' ? 'invalid' : kind === 'uppercase UUID' ? 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' : f.requestId;
        });
        await f.controller.connect(); await tick(); f.buttons()[1].click(); await tick(); f.gate.resolve(); await tick();
        expect(posted).toHaveBeenCalledTimes(1); expect(f.receipts()).toEqual([]);
        expect(f.controller.getState()).toMatchObject({ status: 'disconnected', error: expect.stringContaining('send outcome is unknown') });
        await tick(30000); expect(f.composer.send).toHaveBeenCalledTimes(1); expect(posted).toHaveBeenCalledTimes(1);
    });
    test.each(['duplicate', 'lost ack', 'invalid ack'])('never repeats consent, admission or acknowledgement after %s', async kind => {
        const f = sendFixture(unsafe, false), original = f.api.getMockImplementation(), show = jest.spyOn(f.registry, 'showPopup');
        f.api.mockImplementation(async (path, init) => {
            if (path === ROOT + '/ack' && kind === 'lost ack') throw Error('Receipt lost');
            if (path === ROOT + '/ack' && kind === 'invalid ack') return { acknowledged: false };
            if (path === ROOT + '/poll' && f.receipts().length) return f.reply([f.command]);
            return original(path, init);
        });
        await f.controller.connect(); await tick(); f.buttons()[1].click(); await tick(); await tick(500);
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { sent: true, requestId: f.requestId } })]);
        expect(f.composer.send).toHaveBeenCalledTimes(1); expect(show).toHaveBeenCalledTimes(1);
        expect(f.controller.getState().status).toBe('disconnected');
        const calls = f.api.mock.calls.length; await tick(30000);
        expect(f.api).toHaveBeenCalledTimes(calls); expect(f.document.querySelector('dialog')).toBeNull();
    });
    test.each(['disconnect', 'heartbeat lost', 'ownership lost', 'lease timeout'])('never retries or implicitly cancels an already posted admission after %s', async kind => {
        const f = sendFixture(), posted = jest.fn();
        f.composer.send.mockImplementation(async () => { posted(); await f.gate.promise; return f.requestId; });
        await f.controller.connect(); await tick(); f.buttons()[1].click(); await tick();
        const original = f.api.getMockImplementation();
        f.api.mockImplementation(async (path, init) => {
            if (path === ROOT + '/poll') {
                if (kind === 'heartbeat lost') throw Error('Heartbeat lost');
                if (kind === 'ownership lost') return f.reply();
                if (kind === 'lease timeout') return new Promise(() => {});
            }
            return original(path, init);
        });
        if (kind === 'disconnect') await f.controller.disconnect(); else await tick(kind === 'lease timeout' ? 10000 : 500);
        expect(f.controller.getState().status).toBe('disconnected');
        const signal = f.composer.send.mock.calls[0][1]; expect(signal.aborted).toBe(true);
        f.gate.resolve(); await tick(); await tick(30000);
        expect(posted).toHaveBeenCalledTimes(1); expect(f.composer.send).toHaveBeenCalledTimes(1); expect(f.receipts()).toEqual([]);
        expect(f.api.mock.calls.every(([path]) => path.startsWith(ROOT))).toBe(true);
    });
    test('a second ordinary send requires a new confirmation even with identical text', async () => {
        const f = sendFixture(unsafe, false);
        await f.controller.connect(); await tick(); f.buttons()[1].click(); await tick();
        expect(f.composer.send).toHaveBeenCalledTimes(1);
        f.input.disabled = false; f.input.value = unsafe;
        const second = { ...f.command, id: randomUUID() }, requestId = randomUUID();
        f.composer.send.mockResolvedValueOnce(requestId);
        f.replies.push(f.reply([second], { dialogCommandId: second.id })); await tick(500);
        expect(f.document.querySelector('dialog[open]')).not.toBeNull(); expect(f.composer.send).toHaveBeenCalledTimes(1);
        f.buttons()[1].click(); await tick();
        expect(f.composer.send).toHaveBeenCalledTimes(2);
        expect(f.receipts().map(receipt => receipt.result)).toEqual([{ sent: true, requestId: f.requestId }, { sent: true, requestId }]);
    });
});

describe('source tag import dialog', () => {
    const preview = () => ({ revision, characterName: '<b>Character</b>', mode: 'ask', candidates: [{ kind: 'new', name: unsafe }, { kind: 'existing', name: 'Same' }, { kind: 'folder', name: 'Folder' }, { kind: 'existing', name: 'Same' }] });
    const click = (dialog, text) => [...dialog.querySelectorAll('.native-display-popup-actions button')].find(button => button.textContent === text).click();
    test.each([
        ['Import', 'selected', [0, 2, 3]], ['Import All', 'all', [0, 2, 3]],
        ['Import Existing', 'existing', [2, 3]], ['Import None', 'none', []],
        ['Cancel', null, []], ['Escape', null, []], ['close', null, []],
    ])('%s respects deselections, source ordering, duplicate names and remember', async (button, action, selected) => {
        const f = mountedRegistry(); nativeDialogs(f);
        const pending = f.registry.showPopup(f.handle, { id: randomUUID(), action: 'showTagImport', epoch: f.view.epoch, revision, tagImport: preview() });
        const dialog = f.document.querySelector('dialog[open]');
        expect(dialog.querySelector('h2').textContent).toBe('Import tags for <b>Character</b>');
        expect([...dialog.querySelectorAll('legend')].map(legend => legend.textContent)).toEqual(['Existing tags', 'New tags', 'Folder tags']);
        const candidates = [...dialog.querySelectorAll('[data-tag-index]')];
        expect(candidates.every(checkbox => checkbox.checked)).toBe(true);
        expect(dialog.textContent).toContain(unsafe); expect(dialog.querySelector('img,script,b')).toBeNull();
        dialog.querySelector('[data-tag-index="1"]').checked = false;
        const remember = dialog.querySelector('[name="remember-tag-import"]');
        expect(remember.checked).toBe(false); remember.checked = true;
        if (button === 'Escape') dialog.dispatchEvent(new f.document.defaultView.Event('cancel', { cancelable: true }));
        else if (button === 'close') dialog.close(); else click(dialog, button);
        expect(await pending).toEqual(action ? { action, selected, remember: true } : null);
        expect(f.document.querySelector('dialog')).toBeNull(); expect(f.element.textContent).toBe('Rendered reply');
    });

    test.each(['publish', 'invalidate', 'unbind', 'replace'])('retires on %s without inventing a cancelled decision', async change => {
        const f = mountedRegistry(); nativeDialogs(f);
        const pending = f.registry.showPopup(f.handle, { id: randomUUID(), action: 'showTagImport', epoch: f.view.epoch, revision, tagImport: preview() });
        const rejected = expect(pending).rejects.toThrow('owner or transcript changed');
        if (change === 'publish') f.publish(); else if (change === 'invalidate') f.registry.invalidate(); else if (change === 'unbind') f.registry.unbindSurface(); else f.registry.bindSurface(randomUUID());
        await rejected; expect(f.document.querySelector('dialog')).toBeNull();
    });

    test('rejects malformed previews and decision accessors without invoking them', () => {
        const f = fixture(), command = f.command('showTagImport', { tagImport: preview() });
        for (const extra of [
            { text: '' }, { html: '' }, { tagImport: { ...preview(), mode: 'other' } },
            { tagImport: { ...preview(), candidates: Array(101).fill({ kind: 'new', name: '' }) } },
            { tagImport: { ...preview(), candidates: [{ kind: 'new', name: 'x'.repeat(65537) }] } },
        ]) expect(() => display.parseTavernHelperDisplayCommand({ ...command, ...extra })).toThrow('invalid');
        const result = tagImport => ({ surfaceId: f.surfaceId, commandId: command.id, view: f.view, result: { closed: true, tagImport } });
        const decision = { action: 'selected', selected: [0], remember: false }, getter = jest.fn(() => true), hostile = { ...decision };
        Object.defineProperty(hostile, 'remember', { enumerable: true, get: getter });
        for (const invalid of [hostile, { ...decision, selected: [0, 0] }, { ...decision, selected: [100] }, { ...decision, action: 'none' }, { ...decision, remember: 0 }, { ...decision, extra: true }]) expect(() => display.parseTavernHelperDisplayCommandResponse(result(invalid), f.surfaceId, command.id, 'showTagImport')).toThrow('invalid');
        expect(getter).not.toHaveBeenCalled();
    });

    test.each(['confirm', 'owner cancellation', 'lost ack', 'duplicate'])('heartbeats and never reopens after %s', async outcome => {
        const f = fixture(); nativeDialogs(f);
        const command = f.command('showTagImport', { tagImport: preview() }), original = f.api.getMockImplementation(), show = jest.spyOn(f.registry, 'showPopup');
        let delivered = false, cancelled = false;
        f.api.mockImplementation(async (path, init) => {
            if (path === ROOT + '/poll') {
                const body = JSON.parse(init.body);
                if (!delivered) { delivered = true; return f.reply([command], { dialogCommandId: command.id }); }
                if (body.dialogCommandId) return f.reply([], cancelled ? {} : { dialogCommandId: command.id });
                return f.reply(outcome === 'duplicate' ? [command] : []);
            }
            if (path === ROOT + '/ack' && outcome === 'lost ack') throw Error('Receipt lost');
            return original(path, init);
        });
        await f.controller.connect(); await tick(); await tick(25000);
        expect(f.controller.getState().status).toBe('connected'); expect(f.receipts()).toEqual([]);
        if (outcome === 'owner cancellation') { cancelled = true; await tick(500); }
        else { click(f.document.querySelector('dialog'), 'Import Existing'); await tick(500); }
        expect(f.document.querySelector('dialog')).toBeNull(); expect(show).toHaveBeenCalledTimes(1);
        if (cancelled) expect(f.receipts()).toEqual([]);
        else expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { closed: true, tagImport: { action: 'existing', selected: [1, 2, 3], remember: false } } })]);
        expect(f.controller.getState().status).toBe(outcome === 'confirm' ? 'connected' : 'disconnected');
        await tick(1000); expect(show).toHaveBeenCalledTimes(1);
    });
});

function revealRow(f, element = f.element) {
    const row = f.document.createElement('article');
    row.className = 'transcript-row';
    element.replaceWith(row); row.append(element);
    const animation = { cancel: jest.fn() };
    row.scrollIntoView = jest.fn(); row.animate = jest.fn(() => animation);
    return { row, animation };
}

describe('native message reveal on the admitted transcript', () => {
    test('requires exactly one bounded integer message id and exact reveal receipts', () => {
        const f = fixture(), command = f.command('revealMessage', { messageId: 40 });
        expect(display.parseTavernHelperDisplayCommand(command)).toEqual(command);
        for (const patch of [{ messageId: undefined }, { messageId: -1 }, { messageId: 1.5 }, { messageId: 10001 }, { messageId: '40' }, { messageId: null }, { text: '' }, { nodeId: f.handle.nodeId }]) {
            expect(() => display.parseTavernHelperDisplayCommand({ ...command, ...patch })).toThrow('invalid');
        }
        const response = { surfaceId: f.surfaceId, commandId: command.id, view: f.view, result: { revealed: true } };
        expect(display.parseTavernHelperDisplayCommandResponse(response, f.surfaceId, command.id, 'revealMessage').result).toEqual({ revealed: true });
        for (const result of [{}, { revealed: false }, { refreshed: true }, { revealed: true, text: '' }]) expect(() => display.parseTavernHelperDisplayCommandResponse({ ...response, result }, f.surfaceId, command.id, 'revealMessage')).toThrow('invalid');
    });
    test.each([true, false])('frame-delayed mounted scrolling checks the original page again (replaced=%s)', async replaced => {
        const f = fixture(), { row } = revealRow(f);
        const frame = deferred();
        Object.defineProperty(f.document, 'defaultView', { configurable: true, value: { requestAnimationFrame: fn => frame.promise.then(fn) } });
        const options = { messageId: f.view.nodes[0].messageId, scroll: { align: 'start', waitForFrame: true } };
        const command = f.command('revealMessage', options);
        for (const patch of [{ history: 'keep' }, { action: 'refresh' }, { scroll: { ...options.scroll, align: 'center' } }]) {
            expect(() => display.parseTavernHelperDisplayCommand({ ...command, ...patch })).toThrow('invalid');
        }
        f.replies.push(f.reply([command]));
        await f.controller.connect(); await tick();
        expect(row.scrollIntoView).not.toHaveBeenCalled();
        if (replaced) f.publish();
        frame.resolve(); await tick();
        if (replaced) expect(row.scrollIntoView).not.toHaveBeenCalled();
        else {
            expect(row.scrollIntoView).toHaveBeenCalledWith({ behavior: 'instant', block: 'start' });
            expect(f.receipts()[0]).toMatchObject({ ok: true, result: { revealed: true } });
        }
        expect(f.onReveal).not.toHaveBeenCalled(); expect(row.animate).not.toHaveBeenCalled();
    });
    test.each(['keep', 'top'])('history reveal %s does not highlight the first mounted message', async history => {
        const f = fixture(), { row } = revealRow(f), messageId = f.view.nodes[0].messageId;
        const command = f.command('revealMessage', { messageId, history });
        for (const patch of [{ history: 'scroll' }, { history: true }, { action: 'query' }]) {
            expect(() => display.parseTavernHelperDisplayCommand({ ...command, ...patch })).toThrow('invalid');
        }
        f.replies.push(f.reply([command]));
        await f.controller.connect(); await tick();
        expect(f.receipts()[0]).toMatchObject({ ok: true, result: { revealed: true } });
        expect(row.scrollIntoView).toHaveBeenCalledTimes(history === 'top' ? 1 : 0);
        expect(row.animate).not.toHaveBeenCalled();
        await f.controller.disconnect();
    });
    test.each([selection, { kind: 'group', id: 'team', chatId: 'shared' }])('reveals visible %j rows without paging, refreshing, or changing text and epoch', async selected => {
        const f = fixture(selected), { row, animation } = revealRow(f), messageId = f.view.nodes[0].messageId;
        const text = f.element.textContent;
        f.replies.push(f.reply([f.command('revealMessage', { messageId })]));
        await f.controller.connect(); await tick();
        expect(f.onReveal).not.toHaveBeenCalled(); expect(f.onRefresh).not.toHaveBeenCalled();
        expect(row.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
        expect(row.animate).toHaveBeenCalledWith([{ boxShadow: '0 0 0 2px var(--accent)' }, { boxShadow: '0 0 0 2px var(--accent)' }], { duration: 2000 });
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, view: f.view, result: { revealed: true } })]);
        expect(f.element.textContent).toBe(text);
        await f.controller.disconnect(); expect(animation.cancel).toHaveBeenCalledTimes(1);
    });
    test.each([true, false])('loads only a missing target and acknowledges its exact newly committed header=%j page', async headerPresent => {
        const f = fixture(headerPresent ? selection : { kind: 'group', id: 'team', chatId: 'shared' });
        const target = 5, { row } = revealRow(f), old = f.registry.getView();
        f.onReveal.mockImplementationOnce(async (messageId, signal) => {
            expect(messageId).toBe(target); expect(signal.aborted).toBe(false);
            f.publish([{ index: target + (headerPresent ? 1 : 0), element: f.element }]);
        });
        f.replies.push(f.reply([f.command('revealMessage', { messageId: target })]));
        await f.controller.connect(); await tick();
        expect(f.onReveal).toHaveBeenCalledTimes(1); expect(f.onRefresh).not.toHaveBeenCalled();
        const receipt = f.receipts()[0];
        expect(receipt).toMatchObject({ ok: true, result: { revealed: true }, view: { revision, headerPresent, nodes: [{ messageId: target, index: target + (headerPresent ? 1 : 0) }] } });
        expect(receipt.view.epoch).not.toBe(old.epoch);
        expect(() => f.registry.read(f.handle)).toThrow('stale');
        expect(row.scrollIntoView).toHaveBeenCalledTimes(1);
        expect(f.calls('/poll')).toHaveLength(1);
    });
    test.each(['no commit', 'missing target', 'revision', 'header', 'selection', 'surface', 'document', 'detached node', 'callback rejection'])('fails %s without scrolling or a success receipt', async failure => {
        const f = fixture(), { row } = revealRow(f);
        f.onReveal.mockImplementationOnce(async () => {
            if (failure === 'callback rejection') throw Error('read failed');
            if (failure === 'no commit') return;
            if (failure === 'document') {
                const foreign = parseHTML('<html><body></body></html>').document;
                Object.defineProperty(f.container, 'ownerDocument', { configurable: true, value: foreign });
                return;
            }
            f.registry.publish({ selection: failure === 'selection' ? { ...selection, chatId: 'other' } : selection, revision: failure === 'revision' ? 'b'.repeat(64) : revision, headerPresent: failure !== 'header', nodes: [{ index: failure === 'missing target' ? 99 : failure === 'header' ? 5 : 6, element: f.element }] });
            if (failure === 'surface') f.registry.bindSurface(randomUUID());
            if (failure === 'detached node') f.element.remove();
        });
        f.replies.push(f.reply([f.command('revealMessage', { messageId: 5 })]));
        await f.controller.connect(); await tick();
        expect(f.receipts().some(receipt => receipt.ok)).toBe(false);
        expect(row.scrollIntoView).not.toHaveBeenCalled(); expect(row.animate).not.toHaveBeenCalled();
        expect(f.controller.getState().status).toBe('disconnected');
        const count = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(count);
    });
    test.each(['disconnect', 'lease expiry'])('a %s aborts paging and late completion cannot reveal, acknowledge, or replay', async cancel => {
        const f = fixture(), { row } = revealRow(f), gate = deferred();
        f.onReveal.mockReturnValueOnce(gate.promise);
        f.replies.push(f.reply([f.command('revealMessage', { messageId: 5 })]));
        await f.controller.connect(); await tick();
        const signal = f.onReveal.mock.calls[0][1];
        if (cancel === 'disconnect') await f.controller.disconnect(); else await tick(10000);
        expect(signal.aborted).toBe(true);
        f.publish([{ index: 6, element: f.element }]); gate.resolve(); await tick();
        expect(f.receipts()).toEqual([]); expect(row.scrollIntoView).not.toHaveBeenCalled();
        const count = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(count);
    });
    test.each(['selection round trip', 'surface round trip', 'pre-abort', 'invalidate'])('registry rejects %s ownership loss even after a late callback resolves', async failure => {
        const f = mountedRegistry(), { row } = revealRow(f), gate = deferred(), abort = new AbortController();
        if (failure === 'pre-abort') abort.abort();
        const onReveal = jest.fn(() => gate.promise);
        const pending = f.registry.revealMessage(f.handle, 5, abort.signal, onReveal);
        const rejected = expect(pending).rejects.toThrow(/owner|aborted/);
        if (failure === 'selection round trip') {
            f.registry.publish({ selection: { ...selection, chatId: 'other' }, revision, headerPresent: true, nodes: [{ index: 6, element: f.element }] });
            f.publish([{ index: 6, element: f.element }]);
        } else if (failure === 'surface round trip') { f.registry.unbindSurface(); f.registry.bindSurface(f.surfaceId); }
        else if (failure === 'invalidate') { f.registry.invalidate(); f.publish([{ index: 6, element: f.element }]); }
        gate.resolve(); await rejected;
        expect(row.scrollIntoView).not.toHaveBeenCalled();
        if (failure === 'pre-abort') expect(onReveal).not.toHaveBeenCalled();
    });
    test('duplicate delivery never replays a reveal', async () => {
        const f = fixture(), { row } = revealRow(f), command = f.command('revealMessage', { messageId: 40 });
        f.replies.push(f.reply([command]), f.reply([command]));
        await f.controller.connect(); await tick(); await tick(500);
        expect(row.scrollIntoView).toHaveBeenCalledTimes(1); expect(f.receipts()).toHaveLength(1);
        expect(f.controller.getState().status).toBe('disconnected');
    });
    test('a lost reveal acknowledgement disconnects without scrolling or sending again', async () => {
        const f = fixture(), { row } = revealRow(f), original = f.api.getMockImplementation();
        f.api.mockImplementation((path, init) => path === ROOT + '/ack' ? Promise.reject(Error('ack lost')) : original(path, init));
        f.replies.push(f.reply([f.command('revealMessage', { messageId: 40 })]));
        await f.controller.connect(); await tick();
        expect(row.scrollIntoView).toHaveBeenCalledTimes(1); expect(f.receipts()).toHaveLength(1);
        expect(f.controller.getState().status).toBe('disconnected');
        const count = f.api.mock.calls.length; await tick(30000); expect(f.api).toHaveBeenCalledTimes(count);
    });
    test('loads the first headerless raw row as message zero with a new epoch', async () => {
        const f = fixture({ kind: 'group', id: 'team', chatId: 'shared' }), { row } = revealRow(f);
        f.publish([{ index: 100, element: f.element }]);
        const old = f.registry.getView();
        f.onReveal.mockImplementationOnce(async messageId => { expect(messageId).toBe(0); f.publish([{ index: 0, element: f.element }]); });
        f.replies.push(f.reply([f.command('revealMessage', { messageId: 0 })]));
        await f.controller.connect(); await tick();
        expect(f.receipts()[0]).toMatchObject({ ok: true, view: { headerPresent: false, nodes: [{ messageId: 0, index: 0 }] }, result: { revealed: true } });
        expect(f.receipts()[0].view.epoch).not.toBe(old.epoch); expect(row.scrollIntoView).toHaveBeenCalledTimes(1);
    });
    test.each(['cross-surface', 'stale epoch', 'detached row'])('rejects a visible %s target before scrolling without calling the pager', async failure => {
        const f = mountedRegistry(), { row } = revealRow(f), onReveal = jest.fn();
        const handle = { ...f.handle };
        if (failure === 'cross-surface') handle.surfaceId = randomUUID();
        if (failure === 'stale epoch') f.publish();
        if (failure === 'detached row') row.remove();
        await expect(f.registry.revealMessage(handle, 40, new AbortController().signal, onReveal)).rejects.toThrow();
        expect(onReveal).not.toHaveBeenCalled(); expect(row.scrollIntoView).not.toHaveBeenCalled();
    });
    test('cancellation during real scrolling cannot report success or start a highlight', async () => {
        const f = mountedRegistry(), { row } = revealRow(f), owner = new AbortController();
        row.scrollIntoView.mockImplementation(() => owner.abort());
        await expect(f.registry.revealMessage(f.handle, 40, owner.signal, jest.fn())).rejects.toThrow('aborted');
        expect(row.animate).not.toHaveBeenCalled();
    });
});

describe('native trigger display handoff', () => {
    test('captures literal composer input and clears controlled state without sending or refreshing', async () => {
        const f = fixture(selection, true);
        f.input.value = unsafe;
        f.composer.send = jest.fn();
        f.replies.push(f.reply([f.command('takeSourceInput')]));
        await f.controller.connect(); await tick();
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, view: f.view, result: { input: unsafe } })]);
        expect(f.input.value).toBe(''); expect(f.getDraft()).toBe('');
        expect(f.composer.send).not.toHaveBeenCalled(); expect(f.onRefresh).not.toHaveBeenCalled();
        expect(f.document.querySelector('dialog')).toBeNull();
    });
    test('a newer user draft from an input listener survives the capture receipt', () => {
        const f = mountedRegistry(selection, true, true);
        f.input.value = 'Captured draft';
        f.input.addEventListener('input', () => { f.input.value = 'Newer user draft'; f.composer.write('Newer user draft'); });
        expect(f.registry.takeSourceInput(f.handle)).toEqual({ input: 'Captured draft' });
        expect(f.input.value).toBe('Newer user draft'); expect(f.getDraft()).toBe('Newer user draft');
    });
    test.each(['image/png', 'application/pdf', 'text/plain'])('pending %s attachments fail before clearing instead of silently disappearing', type => {
        const f = mountedRegistry(selection, true, true), wrapper = f.document.createElement('div'), file = f.document.createElement('input');
        wrapper.className = 'generation-composer'; f.document.body.append(wrapper); wrapper.append(f.input, file); file.type = 'file';
        Object.defineProperty(file, 'files', { value: [{ name: 'pending', type }] });
        f.input.value = 'Keep me';
        expect(() => f.registry.takeSourceInput(f.handle)).toThrow('pending attachments');
        expect(f.input.value).toBe('Keep me'); expect(f.composer.write).not.toHaveBeenCalled();
        expect(file.files[0].name).toBe('pending');
    });
    test.each(['stale', 'unbound', 'disabled', 'oversized'])('unavailable %s source input cannot be captured or cleared', kind => {
        const f = mountedRegistry(selection, true, true); f.input.value = kind === 'oversized' ? 'x'.repeat(65537) : 'Keep me';
        if (kind === 'stale') f.publish();
        if (kind === 'unbound') f.registry.unbindSurface();
        if (kind === 'disabled') f.input.disabled = true;
        const before = f.input.value;
        expect(() => f.registry.takeSourceInput(f.handle)).toThrow();
        expect(f.input.value).toBe(before); expect(f.composer.write).not.toHaveBeenCalled();
    });
    test('lost source capture receipt never consumes a newer draft or replays the capture', async () => {
        const f = fixture(selection, true), original = f.api.getMockImplementation();
        f.input.value = 'Captured'; f.replies.push(f.reply([f.command('takeSourceInput')]));
        f.api.mockImplementation(async (path, init) => {
            if (path === ROOT + '/ack') { f.input.value = 'Newer'; f.composer.write('Newer'); throw Error('Lost receipt'); }
            return original(path, init);
        });
        await f.controller.connect(); await tick(); await tick(30000);
        expect(f.controller.getState().status).toBe('disconnected');
        expect(f.input.value).toBe('Newer'); expect(f.getDraft()).toBe('Newer');
        expect(f.receipts()).toEqual([expect.objectContaining({ result: { input: 'Captured' } })]);
    });
    test('empty group output mounts a fixed local small system row and retires without touching committed nodes', async () => {
        const f = fixture({ kind: 'group', id: 'team', chatId: 'shared' }), command = f.command('showEmptyGroup');
        f.replies.push(f.reply([command])); await f.controller.connect(); await tick();
        const row = f.container.querySelector('.native-display-empty-group');
        expect(row.textContent).toBe('No one hears you. Hint: add more members to the group!');
        expect(row.querySelector('b').textContent).toBe('Hint:'); expect(row.classList.contains('smallSysMes')).toBe(true);
        expect(row.dataset).toMatchObject({ type: 'empty', isSystem: 'true', isSmallSys: 'true', swipeable: 'false' });
        expect(row.querySelector('button,textarea,[data-display-index]')).toBeNull();
        expect(f.registry.getView()).toEqual(f.view); expect(f.registry.query()).toEqual(f.view.nodes);
        expect(f.receipts()).toEqual([expect.objectContaining({ ok: true, result: { shown: true }, view: f.view })]);
        expect(f.onRefresh).not.toHaveBeenCalled();
        f.replies.push(f.reply([], { retiredCommandIds: [command.id] })); await tick(500);
        expect(row.isConnected).toBe(false); expect(f.element.textContent).toBe('Rendered reply');
    });
    test.each(['publish', 'unbind', 'invalidate'])('%s removes local empty group output', method => {
        const f = mountedRegistry({ kind: 'group', id: 'team', chatId: 'shared' }, false);
        f.registry.showEmptyGroup(f.handle, { id: randomUUID(), action: 'showEmptyGroup', epoch: f.view.epoch, revision });
        if (method === 'publish') f.publish();
        if (method === 'unbind') f.registry.unbindSurface();
        if (method === 'invalidate') f.registry.invalidate();
        expect(f.container.querySelector('.native-display-empty-group')).toBeNull();
    });
    test('empty group output rejects character and stale group surfaces before mounting', () => {
        for (const selected of [selection, { kind: 'group', id: 'team', chatId: 'shared' }]) {
            const f = mountedRegistry(selected, selected.kind === 'character');
            const command = { id: randomUUID(), action: 'showEmptyGroup', epoch: f.view.epoch, revision };
            if (selected.kind === 'group') f.publish();
            expect(() => f.registry.showEmptyGroup(f.handle, command)).toThrow('stale group surface');
            expect(f.container.querySelector('.native-display-empty-group')).toBeNull();
        }
    });
    test('source handoff receipts accept only bounded account files and literal input', () => {
        const f = mountedRegistry(), receipt = { surfaceId: f.surfaceId, commandId: randomUUID(), view: f.view };
        const file = { url: '/user/files/text.txt', name: 'text.txt', size: 4, created: 1000 };
        const parse = result => display.parseTavernHelperDisplayCommandResponse({ ...receipt, result }, f.surfaceId, receipt.commandId, 'takeSourceInput').result;
        expect(parse({ input: unsafe })).toEqual({ input: unsafe });
        expect(parse({ input: '', files: [file] })).toEqual({ input: '', files: [file] });
        for (const result of [{}, { input: 1 }, { input: 'x'.repeat(65537) }, { input: '', text: '' }, { input: '', files: null }, { input: '', files: [{ ...file, url: 'https://outside.test/file' }] }, { input: '', files: [{ ...file, name: '../text.txt' }] }, { input: '', files: [{ ...file, size: 4194305 }] }, { input: '', files: [{ ...file, size: 4194304 }, file] }, { input: '', files: [{ ...file, extra: true }] }]) expect(() => parse(result)).toThrow('invalid');
        for (const action of ['takeSourceInput', 'showEmptyGroup', 'togglePanels', 'showChatManager', 'renderPromptManager', 'previewPromptManager']) {
            const command = { id: randomUUID(), action, epoch: f.view.epoch, revision };
            expect(display.parseTavernHelperDisplayCommand(command)).toEqual(command);
            for (const extra of [{ text: '' }, { focus: true }, { files: [] }, { messageId: 0 }, { format: 'text' }]) expect(() => display.parseTavernHelperDisplayCommand({ ...command, ...extra })).toThrow('invalid');
        }
    });
});
