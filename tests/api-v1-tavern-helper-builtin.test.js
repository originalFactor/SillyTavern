import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { clearGenerations, complete, createGeneration, fail } from '../dist/src/headless/generation-store.js';
import { createNativeBuiltinApi, NATIVE_BUILTIN_STATUS, NATIVE_IMAGE_MAX_BYTES, NATIVE_MARKDOWN_POLICY } from '../dist/src/headless/tavern-helper-builtin.js';
import { NativePromptManager as SourcePromptManager } from '../dist/src/headless/prompt-runtime/compat/manager.js';
import { Message, MessageCollection } from '../dist/src/headless/prompt-runtime/compat/engine.js';
import { describePromptMessages, restorePromptMessages } from '../dist/src/headless/prompt-messages.js';

let root, session, selection, active, host, api;
const builtinNames = [
    'addOneMessage', 'copyText', 'duringGenerating', 'getImageTokenCost', 'getVideoTokenCost',
    'parseRegexFromString', 'promptManager', 'reloadAndRenderChatWithoutEvents',
    'reloadChatWithoutEvents', 'reloadEditor', 'reloadEditorDebounced', 'renderMarkdown',
    'renderPromptManager', 'renderPromptManagerDebounced', 'saveSettings', 'uuidv4',
];

function png(width, height) {
    const bytes = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return `data:image/png;base64,${bytes.toString('base64')}`;
}

beforeEach(() => {
    clearGenerations();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-helper-builtin-'));
    session = { handle: 'builtin-user', directories: { root }, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
    selection = { characterId: 'Aria', chatId: 'Chat', presetName: 'Preset' };
    active = true;
    host = {
        session: () => session,
        selection: () => ({ ...selection }),
        assertActive: () => { if (!active) throw new Error('Owner is no longer active.'); },
        emit: jest.fn(async () => undefined),
        diagnostic: jest.fn(),
        applyMacroLike: text => text,
    };
    api = createNativeBuiltinApi(host);
});

afterEach(() => {
    clearGenerations();
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

describe('native builtin surface', () => {
    test('accounts explicitly for all sixteen source bindings', () => {
        expect(Object.keys(NATIVE_BUILTIN_STATUS).sort()).toEqual([...builtinNames].sort());
        expect(Object.keys(api).sort()).toEqual([...builtinNames].sort());
        expect(Object.values(NATIVE_BUILTIN_STATUS).every(status => typeof status === 'string' && status.length > 0)).toBe(true);
        expect(NATIVE_BUILTIN_STATUS.saveSettings).toBe('flush-only');
        expect(NATIVE_BUILTIN_STATUS.copyText).toBe('native-bounded-connected-client-clipboard-write');
        expect(NATIVE_BUILTIN_STATUS.addOneMessage).toBe('native-connected-transient-message-and-swipe-visibility');
    });

    test('generates genuine version-four UUIDs', () => {
        const first = api.uuidv4();
        expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
        expect(api.uuidv4()).not.toBe(first);
    });

    test('retains strict world-info regex parsing including escaped delimiters', () => {
        const expression = api.parseRegexFromString('/a\\/b/gi');
        expect(expression).toBeInstanceOf(RegExp);
        expect(expression.flags).toBe('gi');
        expect(expression.test('A/B')).toBe(true);
        for (const invalid of ['plain', '/a/b/g', '/x/gg', '/x/z', '/[/', '//']) {
            expect(api.parseRegexFromString(invalid)).toBeNull();
        }
    });

    test('addOneMessage copies only visible fields and initializes missing swipe defaults without replacing alternatives', () => {
        const rows = [], visibility = [];
        api = createNativeBuiltinApi(host, { addOneMessage: (_, row, showSwipes) => { rows.push(row); visibility.push(showSwipes); } });
        const source = { name: 'Viewer', is_user: true, mes: '**draft**', extra: { ignored: 'private' } };
        expect(api.addOneMessage(source, { type: 'swipe', scroll: false, insertAfter: 0 })).toBeUndefined();
        expect(source).toMatchObject({ swipe_id: 0, swipes: ['**draft**'] });
        source.swipes.push('second'); source.swipe_id = 1; source.mes = 'second';
        api.addOneMessage(source, { type: 'swipe', forceId: 3 });
        expect(source.swipe_id).toBe(1);
        expect(source.swipes).toEqual(['**draft**', 'second']);
        expect(rows[0]).toEqual({ name: 'Viewer', mes: '**draft**', isUser: true, isSystem: false, swipe: true, scroll: false, insertAfter: 0 });
        expect(() => api.addOneMessage(source, { forceId: -1 })).toThrow(/index/);
        expect(() => api.addOneMessage({ mes: 'x'.repeat(65_537) })).toThrow(/message/);
        expect(rows).toHaveLength(2);
        expect(visibility).toEqual([true, true]);
    });

    test('addOneMessage prefers nonempty display overrides but initializes swipes with the raw text', () => {
        const bodies = [], visibility = [];
        api = createNativeBuiltinApi(host, { addOneMessage: (_, row, showSwipes) => { bodies.push(row.mes); visibility.push(showSwipes); } });
        const source = { mes: 'raw', extra: { display_text: 'visible' } };
        api.addOneMessage(source, { type: 'swipe' });
        expect(source.swipes).toEqual(['raw']);
        source.extra.display_text = '';
        api.addOneMessage(source, { showSwipes: false });
        expect(bodies).toEqual(['visible', 'raw']);
        expect(visibility).toEqual([true, false]);
    });

    test('requires a connected callback for display operations and clipboard access', async () => {
        expect(() => api.addOneMessage({ mes: 'test' })).toThrow(/connected display callback/);
        expect(() => api.reloadEditor('Forest')).toThrow(/connected display callback/);
        expect(() => api.reloadEditorDebounced('Forest')).toThrow(/connected display callback/);
        expect(() => api.renderPromptManager()).toThrow(/connected display callback/);
        expect(() => api.renderPromptManagerDebounced()).toThrow(/connected display callback/);
        await expect(api.reloadAndRenderChatWithoutEvents()).rejects.toThrow(/connected display refresh callback/);
        await expect(api.reloadChatWithoutEvents()).rejects.toThrow(/connected display refresh callback/);
        await expect(api.copyText('text')).rejects.toThrow(/connected display clipboard callback/);
        expect(host.emit).not.toHaveBeenCalled();
        expect(host.diagnostic).not.toHaveBeenCalled();
        expect(session.settings).toEqual({});
    });
});

test('builtin world editor defaults to the selected book and invalidates scheduled work on chat change', () => {
    const requests = [];
    api = createNativeBuiltinApi(host, { reloadEditor: (...args) => requests.push(args) });
    expect(api.reloadEditor('Forest')).toBeUndefined();
    expect(api.reloadEditorDebounced('Sea', true)).toBeUndefined();
    expect(requests.map(args => args.slice(0, 3))).toEqual([['Forest', false, false], ['Sea', true, true]]);
    selection.chatId = 'Other';
    expect(requests[1][3]).toThrow(/selection changed/);
});

test('builtin prompt renders preserve strict preview defaults, return void and fence a pending selection', () => {
    const renders = [];
    api = createNativeBuiltinApi(host, { renderPromptManager: (preview, deferred, guard) => renders.push({ preview, deferred, guard }) });
    const { renderPromptManager, renderPromptManagerDebounced } = api;
    expect(renderPromptManager()).toBeUndefined();
    expect(renderPromptManagerDebounced('true')).toBeUndefined();
    api.promptManager.render(false);
    api.promptManager.renderDebounced();
    expect(renders.map(({ preview, deferred }) => [preview, deferred])).toEqual([[true, false], [false, true], [false, false], [true, true]]);
    selection.presetName = 'Replaced';
    expect(renders[3].guard).toThrow(/selection changed/);
    active = false;
    expect(() => renderPromptManager()).toThrow(/no longer active/);
    expect(renders).toHaveLength(4);
});

describe.each(['reloadChatWithoutEvents', 'reloadAndRenderChatWithoutEvents'])('connected-client %s', method => {
    const renders = method === 'reloadAndRenderChatWithoutEvents';
    test('flushes queued settings before refresh and waits for the confirmed callback', async () => {
        let flush, refresh, settled = false;
        const flushSettings = jest.fn(() => new Promise(resolve => { flush = resolve; }));
        const reloadChat = jest.fn(() => new Promise(resolve => { refresh = resolve; }));
        api = createNativeBuiltinApi(host, { flushSettings, reloadChat });
        const pending = api[method]().then(value => { settled = true; return value; });
        expect(reloadChat).not.toHaveBeenCalled();
        flush(); await Promise.resolve();
        expect(reloadChat).toHaveBeenCalledWith(renders, expect.any(Function)); expect(settled).toBe(false);
        refresh(); await expect(pending).resolves.toBeUndefined();
        expect(host.emit).not.toHaveBeenCalled(); expect(session.settings).toEqual({});
    });
    test.each([{}, { characterId: 'Aria' }, { groupId: 'Team', chatId: 'Chat' }])('does not refresh without a selected character chat: %j', async target => {
        selection = target;
        const reloadChat = jest.fn(), flushSettings = jest.fn();
        api = createNativeBuiltinApi(host, { reloadChat, flushSettings });
        await expect(api[method]()).resolves.toBeUndefined();
        expect(reloadChat).not.toHaveBeenCalled(); expect(flushSettings).not.toHaveBeenCalled();
    });
    test.each(['owner', 'account', 'root', 'chat', 'character', 'preset'])('rejects %s changes during the persistence flush before dispatching refresh', async change => {
        let flush;
        const reloadChat = jest.fn();
        api = createNativeBuiltinApi(host, { reloadChat, flushSettings: () => new Promise(resolve => { flush = resolve; }) });
        const pending = api[method]();
        if (change === 'owner') active = false;
        else if (change === 'account') session = { ...session, handle: 'other' };
        else if (change === 'root') session = { ...session, directories: { root: root + '-other' } };
        else selection = { ...selection, [change === 'chat' ? 'chatId' : change === 'character' ? 'characterId' : 'presetName']: 'other' };
        flush(); await expect(pending).rejects.toThrow(/active|owner or selection changed/i);
        expect(reloadChat).not.toHaveBeenCalled();
    });
    test('rejects retirement after a delivered refresh without replay', async () => {
        let refresh;
        const reloadChat = jest.fn(() => new Promise(resolve => { refresh = resolve; }));
        api = createNativeBuiltinApi(host, { reloadChat });
        const pending = api[method](); active = false; refresh();
        await expect(pending).rejects.toThrow(/no longer active/);
        expect(reloadChat).toHaveBeenCalledTimes(1); expect(host.emit).not.toHaveBeenCalled();
    });
    test('propagates flush and refresh failures without retrying either operation', async () => {
        const reloadChat = jest.fn(async () => { throw Error('Display disconnected'); });
        api = createNativeBuiltinApi(host, { reloadChat, flushSettings: async () => { throw Error('Flush failed'); } });
        await expect(api[method]()).rejects.toThrow('Flush failed');
        expect(reloadChat).not.toHaveBeenCalled();
        api = createNativeBuiltinApi(host, { reloadChat });
        await expect(api[method]()).rejects.toThrow('Display disconnected');
        expect(reloadChat).toHaveBeenCalledTimes(1); expect(host.emit).not.toHaveBeenCalled();
    });
});

describe('bounded connected-client clipboard writes', () => {
    test('preserves literal text and remains pending until the host confirms the write', async () => {
        const text = '<script>untrusted()</script>\nLiteral & text — 原文 🧪\u0000';
        let finish, settled = false;
        const copyText = jest.fn(() => new Promise(resolve => { finish = resolve; }));
        api = createNativeBuiltinApi(host, { copyText });
        const pending = api.copyText(text).then(result => { settled = true; return result; });
        await Promise.resolve();
        expect(copyText).toHaveBeenCalledWith(text);
        expect(settled).toBe(false);
        finish();
        await expect(pending).resolves.toBeUndefined();
        expect(copyText).toHaveBeenCalledTimes(1);
        expect(host.emit).not.toHaveBeenCalled();
        expect(session.settings).toEqual({});
    });

    test('accepts empty and boundary text but rejects non-text and oversized input before dispatch', async () => {
        const copyText = jest.fn(async () => undefined);
        api = createNativeBuiltinApi(host, { copyText });
        for (const text of ['', 'x'.repeat(65_536)]) await expect(api.copyText(text)).resolves.toBeUndefined();
        expect(copyText.mock.calls.map(([text]) => text.length)).toEqual([0, 65_536]);
        copyText.mockClear();
        for (const invalid of [undefined, null, 42, {}, 'x'.repeat(65_537)]) {
            await expect(api.copyText(invalid)).rejects.toThrow(/text up to 65536 characters/);
        }
        expect(copyText).not.toHaveBeenCalled();
    });

    test('propagates a host write rejection without retrying or reporting success', async () => {
        const failure = new Error('Clipboard permission denied.');
        const copyText = jest.fn(async () => { throw failure; });
        api = createNativeBuiltinApi(host, { copyText });
        await expect(api.copyText('Write once')).rejects.toBe(failure);
        expect(copyText).toHaveBeenCalledTimes(1);
        expect(host.emit).not.toHaveBeenCalled();
    });

    test('does not dispatch on behalf of an inactive owner', async () => {
        const copyText = jest.fn(async () => undefined);
        api = createNativeBuiltinApi(host, { copyText });
        active = false;
        await expect(api.copyText('Not applied')).rejects.toThrow(/Owner is no longer active/);
        expect(copyText).not.toHaveBeenCalled();
    });

    test.each([
        ['owner disposal', () => { active = false; }],
        ['account change', () => { session.handle = 'replacement'; }],
        ['account root change', () => { session.directories.root = 'replacement-root'; }],
        ['character change', () => { selection.characterId = 'Other'; }],
        ['group change', () => { selection.groupId = 'Other'; }],
        ['chat change', () => { selection.chatId = 'Other'; }],
        ['preset change', () => { selection.presetName = 'Other'; }],
    ])('rejects a late confirmation after %s', async (_label, change) => {
        let finish;
        api = createNativeBuiltinApi(host, { copyText: () => new Promise(resolve => { finish = resolve; }) });
        const pending = api.copyText('May already be copied');
        change();
        finish();
        await expect(pending).rejects.toThrow(/owner.*active|owner or selection changed/i);
    });
});

describe('bounded local media estimates', () => {
    test('uses the source low/auto branches and exact shortest-side round/ceil algorithm', async () => {
        await expect(api.getImageTokenCost(png(1, 1), 'auto')).resolves.toBe(85);
        await expect(api.getImageTokenCost(png(512, 512), 'auto')).resolves.toBe(85);
        await expect(api.getImageTokenCost(png(1, 1), 'high')).resolves.toBe(765);
        await expect(api.getImageTokenCost(png(3, 2), 'high')).resolves.toBe(1105);
        await expect(api.getImageTokenCost(png(513, 513), 'auto')).resolves.toBe(765);
        // The source low branch does not inspect image dimensions or decode bytes.
        await expect(api.getImageTokenCost('data:image/png;base64,YQ==', 'low')).resolves.toBe(85);
        await expect(api.getVideoTokenCost('not-a-video')).resolves.toBe(1000);
    });

    test('short-circuits every low-quality input without coercion, decoding or network access', async () => {
        const network = jest.spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('Unexpected fetch.'); });
        const untouched = new Proxy({}, { get() { throw new Error('Unexpected image access.'); } });
        const oversized = `data:image/png;base64,${'A'.repeat(Math.ceil((NATIVE_IMAGE_MAX_BYTES + 1) / 3) * 4)}`;
        for (const input of [undefined, null, '', 'not-an-image', 'https://example.invalid/private', 'file:///private', oversized, untouched]) {
            await expect(api.getImageTokenCost(input, 'low')).resolves.toBe(85);
        }
        expect(network).not.toHaveBeenCalled();
    });

    test.each([undefined, null, '', 'invalid', 'LOW', 0, false, {}])('uses the source high-quality path for a non-low/auto quality %p', async quality => {
        await expect(api.getImageTokenCost(png(1, 1), quality)).resolves.toBe(765);
        await expect(api.getImageTokenCost(null, quality)).rejects.toThrow(/Image input/);
    });

    test('rejects malformed, mismatched, remote and oversized input without fetching', async () => {
        const network = jest.spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('Unexpected fetch.'); });
        for (const invalid of [
            undefined, null, 'https://example.invalid/image.png', 'file:///private/image.png',
            'data:image/svg+xml;base64,PHN2Zy8+', 'data:image/png;base64,',
            'data:image/png;base64,a', 'data:image/png;base64,====',
            'data:image/png;base64,YQ==', png(0, 1), png(1, 1).replace('image/png', 'image/jpeg'),
        ]) {
            await expect(api.getImageTokenCost(invalid, 'high')).rejects.toThrow();
        }
        const oversized = `data:image/png;base64,${'A'.repeat(Math.ceil((NATIVE_IMAGE_MAX_BYTES + 1) / 3) * 4)}`;
        await expect(api.getImageTokenCost(oversized, 'high')).rejects.toThrow(/exceeds/);
        await expect(api.getImageTokenCost(oversized, 'auto')).rejects.toThrow(/exceeds/);
        expect(network).not.toHaveBeenCalled();
    });
});

describe('explicit native Markdown rendering policy', () => {
    test('renders Markdown while declaring that source settings are not reproduced', () => {
        expect(NATIVE_MARKDOWN_POLICY.sourceEquivalent).toBe(false);
        expect(NATIVE_MARKDOWN_POLICY.name).toBe('native-safe-showdown-v1');
        const html = api.renderMarkdown('# Heading\n\n**strong** and ~~removed~~\n\n```js\nconst x = 1;\n```');
        expect(html).toContain('<h1>Heading</h1>');
        expect(html).toContain('<strong>strong</strong>');
        expect(html).toContain('<del>removed</del>');
        expect(html).toContain('<pre><code class="language-js">');
    });

    test('strips active markup and every attribute without loading remote resources', () => {
        const network = jest.spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('Unexpected fetch.'); });
        const html = api.renderMarkdown('<script>globalThis.pwned = true</script><iframe src="https://example.invalid"></iframe><svg><script>alert(1)</script></svg>\n\n[link](https://example.invalid) ![image](https://example.invalid/a.png)\n\n<strong onclick="alert(1)" style="color:red">safe</strong>\n\n&lt;script&gt;literal&lt;/script&gt;');
        expect(html).toContain('<strong>safe</strong>');
        expect(html).toContain('&lt;script&gt;literal&lt;/script&gt;');
        expect(html).not.toMatch(/<script|<iframe|<svg|<img|\bonclick=|\bstyle=|\bhref=|\bsrc=/i);
        expect(network).not.toHaveBeenCalled();
        expect(globalThis.pwned).toBeUndefined();
    });
});

describe('selected live generation observation', () => {
    test('ignores completed and unresolved historical outcomes', () => {
        expect(api.duringGenerating()).toBe(false);
        const options = { handle: session.handle, characterId: 'Aria', chatId: 'Chat', type: 'normal', directories: session.directories };
        const record = createGeneration({ ...options, clientRequestId: 'active' }).record;
        expect(api.duringGenerating()).toBe(true);
        complete(record, {});
        expect(api.duringGenerating()).toBe(false);
        const unknown = createGeneration({ ...options, clientRequestId: 'unknown' }).record;
        fail(unknown, 'unknown', 'Unresolved provider outcome');
        expect(api.duringGenerating()).toBe(false);
    });

    test('does not report a different owner, character or chat as generating', () => {
        createGeneration({ handle: session.handle, characterId: 'Other', chatId: 'Elsewhere', clientRequestId: 'other', type: 'normal', directories: session.directories });
        createGeneration({ handle: 'different-user', characterId: 'Aria', chatId: 'Chat', clientRequestId: 'foreign', type: 'normal', directories: session.directories });
        createGeneration({ handle: session.handle, characterId: 'OtherGroup', chatId: 'Chat', clientRequestId: 'group', type: 'normal', targetKind: 'group', directories: session.directories });
        expect(api.duringGenerating()).toBe(false);
        selection.characterId = 'OtherGroup';
        expect(api.duringGenerating()).toBe(false);
        selection = { groupId: 'OtherGroup', chatId: 'Chat' };
        expect(api.duringGenerating()).toBe(true);
        selection.groupId = 'AnotherReference';
        expect(api.duringGenerating()).toBe(true);
    });

    test('checks ownership and selection after an authoritative native observation', () => {
        api = createNativeBuiltinApi(host, { isSelectedChatGenerating: context => {
            expect(context.selection.chatId).toBe('Chat');
            selection.chatId = 'Changed';
            return true;
        } });
        expect(() => api.duringGenerating()).toThrow(/owner or selection changed/);
    });
});

describe('persistence flush and prompt snapshot boundaries', () => {
    test('requires a real settings flush and propagates persistence failure', async () => {
        await expect(api.saveSettings()).rejects.toThrow(/flush callback/);
        const error = new Error('Persistence failed.');
        const flushSettings = jest.fn(async () => { throw error; });
        api = createNativeBuiltinApi(host, { flushSettings });
        await expect(api.saveSettings()).rejects.toBe(error);
        expect(flushSettings).toHaveBeenCalledTimes(1);
        expect(session.settings).toEqual({});
    });

    test('awaits durability and rejects owner loss across the await', async () => {
        let finish;
        const flushSettings = jest.fn(() => new Promise(resolve => { finish = resolve; }));
        api = createNativeBuiltinApi(host, { flushSettings });
        const pending = api.saveSettings();
        expect(flushSettings).toHaveBeenCalledTimes(1);
        active = false;
        finish();
        await expect(pending).rejects.toThrow(/Owner is no longer active/);
    });

    test('rejects a selection change across a settings flush', async () => {
        api = createNativeBuiltinApi(host, { flushSettings: async () => { selection.chatId = 'Changed'; } });
        await expect(api.saveSettings()).rejects.toThrow(/owner or selection changed/);
    });

    test('reports captured prompt overrides as a detached source observation', () => {
        const collection = new MessageCollection('prompt', new Message('system', 'content', 'main'));
        collection.getOverriddenPrompts = () => ['main'];
        const layout = describePromptMessages(collection);
        const messages = restorePromptMessages(layout, [{ role: 'system', content: 'content' }], Message.fromPacked, MessageCollection);
        api = createNativeBuiltinApi(host, { promptMessages: () => messages });
        const overrides = api.promptManager.overriddenPrompts;
        expect(overrides).toEqual(['main']);
        overrides.push('mutated');
        expect(api.promptManager.overriddenPrompts).toEqual(['main']);
        api = createNativeBuiltinApi(host);
        expect(api.promptManager.overriddenPrompts).toEqual([]);
        active = false;
        expect(() => api.promptManager.overriddenPrompts).toThrow(/Owner is no longer active/);
    });
    test('reports prompt token usage from the captured packed message collection', () => {
        const messages = new MessageCollection('prompt', new Message('user', 'hello', 'question'), new Message('assistant', 'answer', 'main'));
        messages.collection[0].tokens = 17;
        messages.collection[1].tokens = 29;
        let observedMessages = messages;
        api = createNativeBuiltinApi(host, { promptMessages: () => observedMessages });
        expect(api.promptManager.tokenUsage).toBe(46);
        expect(api.promptManager.messages).toBe(messages);
        observedMessages = null;
        selection.chatId = 'Next chat';
        expect(api.promptManager.tokenUsage).toBeUndefined();
        api = createNativeBuiltinApi(host);
        expect(api.promptManager.tokenUsage).toBeUndefined();
        active = false;
        expect(() => api.promptManager.tokenUsage).toThrow(/Owner is no longer active/);
    });
    test('provides only an explicit read-only detached native prompt snapshot', async () => {
        await expect(api.promptManager.getSnapshot()).rejects.toThrow(/unavailable/);
        const snapshot = { prompts: [{ identifier: 'native', text: 'prompt' }] };
        api = createNativeBuiltinApi(host, { promptManagerSnapshot: () => snapshot });
        const result = await api.promptManager.getSnapshot();
        expect(result).toEqual(snapshot);
        result.prompts[0].text = 'changed';
        expect(snapshot.prompts[0].text).toBe('prompt');
        expect(() => api.promptManager.render()).toThrow(/connected display callback/);
        expect(() => { api.promptManager.prompts = []; }).toThrow(/unsupported/);
        expect(() => { delete api.promptManager.getSnapshot; }).toThrow(/unsupported/);
    });
    test('keeps source collection identity and checks ownership before and after preparation', () => {
        expect(() => api.promptManager.getPromptCollection()).toThrow('collection is unavailable');
        const collection = { collection: [{ identifier: 'main', content: 'prepared' }] };
        const promptCollection = jest.fn(() => collection);
        api = createNativeBuiltinApi(host, { promptCollection });
        expect(api.promptManager.getPromptCollection(' QUIET ')).toBe(collection);
        expect(promptCollection).toHaveBeenCalledWith(' QUIET ');
        active = false;
        expect(() => api.promptManager.getPromptCollection()).toThrow('Owner is no longer active');
        expect(promptCollection).toHaveBeenCalledTimes(1);
        active = true;
        api = createNativeBuiltinApi(host, { promptCollection() { selection.chatId = 'replacement'; return collection; } });
        expect(() => api.promptManager.getPromptCollection()).toThrow('owner or selection changed');
    });
    test('guards all native source queries and preserves detached duplicate prompt references', () => {
        const source = new SourcePromptManager({ prompts: [{ identifier: 'main', content: 'Raw {{user}}' }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'main', enabled: true }] }] });
        const promptManagerQueries = jest.fn(() => source);
        api = createNativeBuiltinApi(host, { promptManagerQueries });
        const manager = api.promptManager;
        expect(manager.getPromptById('main')).toBe(source.serviceSettings.prompts[0]);
        const duplicates = manager.getPromptsForCharacter({ id: '100001' }, true);
        expect(duplicates).toHaveLength(2); expect(duplicates[0]).toBe(duplicates[1]);
        expect(manager.getPromptIndexById('missing')).toBe(-1); expect(manager.getPromptOrderEntry({ id: 100001 }, 'missing')).toBeNull();
        expect(manager.isPromptDisabledForActiveCharacter('missing')).toBe(false); expect(manager.getActiveGroupCharacters()).toEqual([]);
        expect(manager.isPromptInspectionAllowed({ marker: true })).toBe(true);
        expect(manager.isPromptDeletionAllowed({ system_prompt: false })).toBe(true);
        expect(manager.isPromptDeletionAllowed({ system_prompt: true })).toBe(false);
        expect(manager.isPromptEditAllowed({ identifier: 'main', marker: true })).toBe(false);
        expect(manager.isPromptEditAllowed({ identifier: 'charDescription', marker: true })).toBe(true);
        expect(manager.isPromptToggleAllowed({ identifier: 'custom', marker: true })).toBe(false);
        expect(manager.isPromptToggleAllowed({ identifier: 'main', marker: true })).toBe(true);
        expect(manager.isValidName('model_Name1')).toBe(true); expect(manager.isValidName('bad-name')).toBe(false);
        expect(manager.sanitizeName('bad model!').slice(0, 64)).toBe('bad_model_');
        expect(promptManagerQueries).toHaveBeenLastCalledWith(false);
        const character = { get id() { selection.chatId = 'replacement'; return 100001; } };
        expect(() => manager.getPromptOrderForCharacter(character)).toThrow('owner or selection changed');
        const calls = promptManagerQueries.mock.calls.length; active = false;
        const unowned = { get id() { throw Error('Unowned query input'); } };
        for (const call of [() => manager.getPromptById('main'), () => manager.getPromptIndexById('main'), () => manager.getPromptOrderForCharacter(unowned),
            () => manager.getPromptOrderEntry(unowned, 'main'), () => manager.getPromptsForCharacter(unowned), () => manager.isPromptDisabledForActiveCharacter('main'), () => manager.getActiveGroupCharacters(),
            () => manager.isPromptInspectionAllowed({}), () => manager.isPromptDeletionAllowed({ system_prompt: false }),
            () => manager.isPromptEditAllowed({}), () => manager.isPromptToggleAllowed({}),
            () => manager.isValidName('valid'), () => manager.sanitizeName('valid')]) expect(call).toThrow('Owner is no longer active');
        expect(promptManagerQueries).toHaveBeenCalledTimes(calls);
    });
    test('prepares caller-owned source prompts without changing class identity or touching unowned inputs', () => {
        expect(() => api.promptManager.preparePrompt({})).toThrow('preparation is unavailable');
        const input = { content: '{{original}}' }, prepared = { content: 'Original' };
        const preparePrompt = jest.fn(() => prepared);
        api = createNativeBuiltinApi(host, { preparePrompt });
        expect(api.promptManager.preparePrompt(input, 'Original')).toBe(prepared);
        expect(preparePrompt).toHaveBeenCalledWith(input, 'Original');
        active = false;
        expect(() => api.promptManager.preparePrompt(new Proxy({}, { get() { throw Error('Unowned input was touched'); } }))).toThrow('Owner is no longer active');
        expect(preparePrompt).toHaveBeenCalledTimes(1);
        active = true;
        api = createNativeBuiltinApi(host, { preparePrompt() { selection.chatId = 'replacement'; return prepared; } });
        expect(() => api.promptManager.preparePrompt(input)).toThrow('owner or selection changed');
    });
});

test('saveSettings does not resolve before the supplied persistence queue drains', async () => {
    let finish;
    let settled = false;
    api = createNativeBuiltinApi(host, { flushSettings: () => new Promise(resolve => { finish = resolve; }) });
    const pending = api.saveSettings().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    finish();
    await pending;
    expect(settled).toBe(true);
    expect(host.emit).not.toHaveBeenCalled();
});

test('a prompt snapshot cannot cross an owner change while awaiting its native provider', async () => {
    let finish;
    api = createNativeBuiltinApi(host, { promptManagerSnapshot: () => new Promise(resolve => { finish = resolve; }) });
    const pending = api.promptManager.getSnapshot();
    session.handle = 'replacement-owner';
    finish({ prompts: [] });
    await expect(pending).rejects.toThrow(/owner or selection changed/);
});
