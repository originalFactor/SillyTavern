import fs from 'node:fs';
import ts from 'typescript';
import { parseHTML } from 'linkedom';
import jquery from 'jquery';
import { describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../src/headless/extension-runtime/script.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 } });
const exports = {};
new Function('exports', outputText)(exports);
// Exercise the serialized browser installer, not a closure over test dependencies.
const installScript = new Function(`return (${exports.installExtensionScript.toString()});`)();
const message = (mes, extra = {}) => ({ name: 'Ada', mes, is_user: false, extra });

async function fixture({ bound = true, initialize = true, browser = true, approved = true, macros = false, flush = async () => {}, chat: messages = [message('first', { opaque: { kept: true } }), message('second'), message('third', { swipeable: true })] } = {}) {
    const { window, document } = parseHTML('<html><head></head><body><div id="chat"></div></body></html>');
    document.implementation = { createHTMLDocument: () => parseHTML('<html><head></head><body></body></html>').document };
    window.parent = window;
    window.location = { href: 'https://stream.invalid/' };
    window.jQuery = window.$ = jquery(window);
    window.__extensionAvatarUrl = value => value;
    window.__extensionThumbnailUrl = (type, file) => `https://avatars.invalid/${type}/${file}`;
    window.requestAnimationFrame = () => 1;
    window.cancelAnimationFrame = () => {};
    const chat = document.getElementById('chat');
    const canonical = { bound, chat: messages, chatMetadata: { tainted: true, opaque: { keep: 'metadata' } } };
    const liveImports = {};
    const publish = jest.fn((_path, name, value) => { liveImports[name] = value; });
    const emit = jest.fn();
    const request = jest.fn(async operation => {
        if (operation === 'characters.snapshot') return { characters: [{ name: 'Ada', avatar: 'ada.png' }], characterId: 0 };
        if (operation === 'chat.snapshot') return canonical;
        if (operation === 'provider.status') return 'no_connection';
        throw Error(`Unexpected native request: ${operation}`);
    });
    let failOn;
    const script = installScript(window, {
        unsupported: name => { throw Error(name); }, request, publish,
        liveChatEnabled: approved,
        ...(macros ? { browserMacros: { async initialize() {}, flush, getVariables: () => ({ retained: true }) } } : {}),
        cleanup: { async initialize() {} }, utils: {},
        eventSource: { emit }, events: {},
        ...(browser ? { browserDisplay: {
            async initialize() {},
            messageFormatting(text) {
                if (text === failOn && failOn !== undefined) throw Error('render failed');
                const node = document.createElement('span'); node.textContent = text ?? ''; return node.innerHTML;
            },
        } } : {}),
    });
    if (initialize) {
        await script.initialize();
        if (browser) for (let index = 0; index < messages.length; index++) script.addOneMessage(messages[index], { forceId: index, scroll: false });
        liveImports.chat = script.chat;
        liveImports.chat_metadata = script.chat_metadata;
    }
    request.mockClear(); emit.mockClear(); publish.mockClear();
    const context = { get chat() { return script.chat; } };
    return { window, document, chat, script, canonical, request, emit, publish, liveImports, context,
        rows: () => Array.from(chat.querySelectorAll(':scope > .mes')),
        failOn(text) { failOn = text; } };
}

function assertCanonical(f, originals) {
    expect(f.script.getChatSnapshot()).toBe(f.canonical);
    expect(f.script.chat).toBe(f.canonical.chat);
    expect(f.liveImports.chat).toBe(f.canonical.chat);
    expect(f.rows()).toEqual(originals);
    for (let index = 0; index < originals.length; index++) expect(f.rows()[index]).toBe(originals[index]);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.emit).not.toHaveBeenCalled();
}

describe('owned private source stream browser drafts', () => {
    test('publishes only a detached mutable tail while retaining frozen prefix and canonical metadata identity', async () => {
        const f = await fixture(), originals = f.rows();
        const prefix = f.canonical.chat[0], extra = prefix.extra, opaque = extra.opaque;
        const tail = JSON.parse(JSON.stringify(f.canonical.chat.slice(1)));
        expect(f.script.beginSourceStream('owner', { from: 1, messages: tail })).toBe(2);
        const draft = f.script.getChatSnapshot();
        expect(draft).not.toBe(f.canonical);
        expect(draft.chatMetadata).toBe(f.canonical.chatMetadata);
        expect(draft.chat[0]).toBe(prefix);
        expect(draft.chat[0].extra).toBe(extra);
        expect(draft.chat[0].extra.opaque).toBe(opaque);
        expect(Object.isFrozen(opaque)).toBe(true);
        expect(() => { draft.chat[0].extra.opaque.kept = false; }).toThrow();
        expect(Object.isFrozen(draft.chat)).toBe(false);
        expect(draft.chat[1]).toBe(tail[0]);
        expect(Object.isFrozen(tail[0].extra)).toBe(false);
        expect(f.liveImports.chat).toBe(draft.chat);
        expect(f.context.chat).toBe(draft.chat);
        tail[0].mes = 'streamed text'; tail[0].extra.reasoning = 'private reasoning';
        tail[1].extra.opaque = { changed: true };
        f.script.addOneMessage(tail[0], { type: 'swipe', forceId: 1, scroll: false });
        expect(f.rows()[1].querySelector('.mes_text').textContent).toBe('streamed text');
        expect(f.canonical.chat[1].mes).toBe('second');
        expect(f.canonical.chat[1].extra.reasoning).toBeUndefined();
        f.script.endSourceStream('owner');
        assertCanonical(f, originals);
        expect(f.canonical.chat[2].extra.opaque).toBeUndefined();
        expect(Object.getOwnPropertyDescriptor(f.script, 'beginSourceStream').enumerable).toBe(false);
        expect(Object.getOwnPropertyDescriptor(f.script, 'endSourceStream').enumerable).toBe(false);
    });

    test.each([
        ['append', 3, [message('new')], 3],
        ['swipe', 2, [message('alternate', { swipeable: true })], 2],
        ['replace', 1, [message('replacement')], 1],
        ['whole tail', 0, [message('start'), message('finish')], 1],
    ])('%s renders the actual target index and restores last-message/swipe state', async (_kind, from, tail, target) => {
        const f = await fixture(), originals = f.rows();
        expect(f.script.beginSourceStream('owner', { from, messages: structuredClone(tail) })).toBe(target);
        expect(f.rows().map(row => Number(row.getAttribute('mesid')))).toEqual(Array.from({ length: target + 1 }, (_, index) => index));
        expect(f.rows().filter(row => row.classList.contains('last_mes')).map(row => row.getAttribute('mesid'))).toEqual([String(target)]);
        expect(f.rows()[target].classList.contains('last_swipe')).toBe(target !== 0);
        f.script.endSourceStream('owner');
        assertCanonical(f, originals);
        expect(originals.filter(row => row.classList.contains('last_mes'))).toEqual([originals[2]]);
        expect(originals[2].classList.contains('last_swipe')).toBe(true);
    });

    test('detaches and restores the exact original DOM nodes, sibling positions and native/jQuery handlers', async () => {
        const f = await fixture(), originals = f.rows();
        const spacer = f.document.createElement('hr'); originals[1].after(spacer);
        const children = Array.from(f.chat.childNodes);
        const native = jest.fn(), jq = jest.fn();
        originals[1].addEventListener('probe', native);
        f.window.jQuery(originals[2]).on('probe', jq);
        f.script.beginSourceStream('owner', { from: 1, messages: [message('temporary')] });
        expect(originals[1].isConnected).toBe(false);
        expect(originals[2].isConnected).toBe(false);
        f.script.endSourceStream('owner');
        expect(Array.from(f.chat.childNodes)).toEqual(children);
        originals[1].dispatchEvent(new f.window.Event('probe'));
        f.window.jQuery(originals[2]).triggerHandler('probe');
        expect(native).toHaveBeenCalledTimes(1); expect(jq).toHaveBeenCalledTimes(1);
        assertCanonical(f, originals);
    });

    test.each([
        { initialize: false }, { bound: false }, { browser: false },
    ])('rejects missing approved context (%j)', async options => {
        const f = await fixture(options);
        expect(() => f.script.beginSourceStream('owner', { from: 0, messages: [message('new')] })).toThrow(/mounted|initialized/);
        expect(f.request).not.toHaveBeenCalled();
    });

    test('rejects a removed or cleared browser display before publishing a draft', async () => {
        const f = await fixture();
        f.chat.replaceChildren();
        expect(() => f.script.beginSourceStream('owner', { from: 3, messages: [message('new')] })).toThrow('mounted canonical browser tail');
        f.chat.remove();
        expect(() => f.script.beginSourceStream('owner', { from: 3, messages: [message('new')] })).toThrow('mounted display');
        expect(f.script.getChatSnapshot()).toBe(f.canonical); expect(f.publish).not.toHaveBeenCalled();
    });

    test.each([-1, 4, 0.5, NaN, Infinity, '1'])('rejects an invalid tail boundary %s without touching DOM', async from => {
        const f = await fixture(), originals = f.rows();
        expect(() => f.script.beginSourceStream('owner', { from, messages: [message('new')] })).toThrow('tail boundary');
        expect(f.script.getChatSnapshot()).toBe(f.canonical); expect(f.rows()).toEqual(originals);
        expect(f.publish).not.toHaveBeenCalled();
    });

    test('rejects empty, oversized, malformed and frozen callback tails', async () => {
        const f = await fixture();
        for (const messages of [[], Array(10001), [message('x'.repeat(8_388_609))], [{}], [f.canonical.chat[2]], [message('new', Object.freeze({}))]]) {
            expect(() => f.script.beginSourceStream('owner', { from: 0, messages })).toThrow(/Invalid|oversized/);
        }
        expect(f.script.getChatSnapshot()).toBe(f.canonical); expect(f.publish).not.toHaveBeenCalled();
    });

    test('rejects overlapping starts including replay by the same owner and prevents another owner ending it', async () => {
        const f = await fixture(), originals = f.rows();
        const value = { from: 2, messages: [message('temporary')] };
        f.script.beginSourceStream('owner', value);
        const draft = f.script.getChatSnapshot();
        for (const owner of ['owner', 'other']) expect(() => f.script.beginSourceStream(owner, value)).toThrow('already active');
        expect(() => f.script.endSourceStream('other')).toThrow('another owner');
        expect(f.script.getChatSnapshot()).toBe(draft);
        f.script.endSourceStream('owner'); assertCanonical(f, originals);
    });

    test('blocks snapshot publication and unrelated redraws without freezing or discarding the active draft', async () => {
        const f = await fixture(), originals = f.rows(), tail = message('temporary');
        f.script.beginSourceStream('owner', { from: 2, messages: [tail] });
        const draft = f.script.getChatSnapshot();
        for (const write of [() => f.script.updateChatMetadata({}), () => f.script.appendGroupUserMessage({ messageIndex: 3, message: message('user'), metadata: {} }), () => f.script.appendEmptyGroupMessage('today')]) expect(write).toThrow('active source stream');
        for (const redraw of [() => f.script.printMessages(), () => f.script.showMoreMessages(), () => f.script.clearChat(), () => f.script.renderInitialChat([{ index: 0, isUser: false }])]) await expect(redraw()).rejects.toThrow('active source stream');
        expect(() => f.script.addOneMessage(f.canonical.chat[0], { type: 'swipe', forceId: 0, scroll: false })).toThrow('owned mutable tail');
        expect(() => f.script.updateMessageElement(tail, { messageId: 2, messageElement: f.window.jQuery(originals[0]) })).toThrow('owned mounted tail');
        expect(f.script.getChatSnapshot()).toBe(draft); expect(Object.isFrozen(tail.extra)).toBe(false);
        tail.extra.reasoning = 'still mutable';
        f.script.endSourceStream('owner'); assertCanonical(f, originals);
    });

    test('rolls back a partially rendered tail and permits a fresh owner afterward', async () => {
        const f = await fixture(), originals = f.rows(), clicked = jest.fn();
        f.window.jQuery(originals[1]).on('probe', clicked);
        f.failOn('fail');
        expect(() => f.script.beginSourceStream('owner', { from: 1, messages: [message('staged'), message('fail')] })).toThrow('render failed');
        assertCanonical(f, originals);
        f.window.jQuery(originals[1]).triggerHandler('probe'); expect(clicked).toHaveBeenCalledTimes(1);
        f.failOn(undefined);
        expect(f.script.beginSourceStream('fresh', { from: 3, messages: [message('next')] })).toBe(3);
        f.script.endSourceStream('fresh'); assertCanonical(f, originals);
    });

    test.each(['pagehide', 'freeze'])('restores the canonical transcript and original handlers on %s disposal', async event => {
        const f = await fixture(), originals = f.rows(), probe = jest.fn();
        originals[2].addEventListener('probe', probe);
        f.script.beginSourceStream('owner', { from: 1, messages: [message('temporary')] });
        f.window.dispatchEvent(new f.window.Event(event));
        assertCanonical(f, originals);
        originals[2].dispatchEvent(new f.window.Event('probe')); expect(probe).toHaveBeenCalledTimes(1);
        f.script.endSourceStream('owner');
        expect(() => f.script.beginSourceStream('fresh', { from: 3, messages: [message('late')] })).toThrow('initialized bound browser chat');
    });
});

const publication = (overrides = {}) => ({ from: 1, messages: [message('saved', { opaque: { exact: ['saved', null] } })], metadata: { tainted: true, opaque: { saved: 'metadata' } }, messageIndex: 1, type: 'regenerate', fromStream: false, ...overrides });

describe('private saved ordinary transcript projection', () => {
    test('freezes the exact saved suffix and metadata while preserving canonical prefix objects, DOM and handlers', async () => {
        const f = await fixture({ macros: true }), originals = f.rows(), receipt = publication();
        const metadata = f.script.chat_metadata, clicked = jest.fn(), jqueryClicked = jest.fn();
        originals[0].addEventListener('probe', clicked);
        f.window.jQuery(originals[0]).on('jquery-probe', jqueryClicked);
        const saved = JSON.stringify(receipt.messages);
        f.script.publishOrdinaryTranscript('owner', receipt);
        const current = f.script.getChatSnapshot();
        expect(current.chat[0]).toBe(f.canonical.chat[0]);
        expect(current.chat[0].extra.opaque).toBe(f.canonical.chat[0].extra.opaque);
        expect(current.chat[1]).toBe(receipt.messages[0]);
        expect(JSON.stringify(current.chat.slice(1))).toBe(saved);
        expect(current.chatMetadata).toEqual(receipt.metadata);
        expect(Object.isFrozen(current)).toBe(true);
        expect(Object.isFrozen(current.chat)).toBe(true);
        expect(Object.isFrozen(current.chat[1].extra.opaque.exact)).toBe(true);
        expect(Object.isFrozen(current.chatMetadata.opaque)).toBe(true);
        expect(() => { current.chat[1].mes = 'not saved'; }).toThrow();
        expect(() => { metadata.opaque.saved = 'not saved'; }).toThrow();
        expect(f.script.chat_metadata).toBe(metadata);
        expect(metadata.opaque.saved).toBe('metadata');
        expect(f.liveImports.chat_metadata).toBe(metadata);
        expect(f.context.chat).toBe(current.chat);
        expect(f.liveImports.chat).toBe(current.chat);
        expect(f.rows()[0]).toBe(originals[0]);
        expect(f.rows()[1]).not.toBe(originals[1]);
        originals[0].dispatchEvent(new f.window.Event('probe'));
        f.window.jQuery(originals[0]).triggerHandler('jquery-probe');
        expect(clicked).toHaveBeenCalledTimes(1); expect(jqueryClicked).toHaveBeenCalledTimes(1);
        expect(f.request).not.toHaveBeenCalled(); expect(f.emit).not.toHaveBeenCalled();
        expect(Object.getOwnPropertyDescriptor(f.script, 'publishOrdinaryTranscript').enumerable).toBe(false);
        f.script.endSourceStream('owner');
        f.window.dispatchEvent(new f.window.Event('pagehide'));
        expect(f.script.getChatSnapshot()).toBe(current);
        expect(f.rows()[0]).toBe(originals[0]);
    });

    test.each(['normal', 'regenerate', 'continue', 'swipe'])('adopts a saved %s stream without detaching its iframe or losing handlers', async type => {
        const f = await fixture(), tail = [message('streamed body', { reasoning: 'thought' })];
        f.script.beginSourceStream('owner', { from: 1, messages: tail });
        const row = f.rows()[1], body = row.querySelector('.mes_text');
        const iframe = f.document.createElement('iframe'); body.append(iframe);
        const clicked = jest.fn(); f.window.jQuery(iframe).on('probe', clicked);
        const symbol = Symbol.for('ignore');
        f.canonical.chat[0].extra[symbol] = true;
        tail[0].extra[symbol] = true;
        const receipt = publication({ type, from: 0, fromStream: true, messages: JSON.parse(JSON.stringify([f.canonical.chat[0], ...tail])) });
        receipt.messages[0].extra.reasoning = '';
        receipt.messages[0].is_system = false;
        receipt.messages[1].extra.opaque = { exact: 'saved metadata' };
        f.script.publishOrdinaryTranscript('owner', receipt);
        const saved = f.script.getChatSnapshot();
        expect(f.rows()[1]).toBe(row); expect(body.querySelector('iframe')).toBe(iframe);
        f.window.jQuery(iframe).triggerHandler('probe'); expect(clicked).toHaveBeenCalledTimes(1);
        expect(saved.chat[1]).toBe(receipt.messages[1]); expect(Object.isFrozen(saved.chat[1].extra.opaque)).toBe(true);
        expect(f.script.collectIgnoredMessages()).toEqual([0, 1]);
        expect(saved.chat[0].extra[symbol]).toBe(true); expect(saved.chat[1].extra[symbol]).toBe(true);
        expect(JSON.stringify(saved.chat)).not.toContain('ignore');
        expect(saved.chatMetadata).toEqual(receipt.metadata);
        f.script.endSourceStream('owner'); f.window.dispatchEvent(new f.window.Event('pagehide'));
        expect(f.script.getChatSnapshot()).toBe(saved); expect(f.rows()[1]).toBe(row);
        expect(f.request).not.toHaveBeenCalled(); expect(f.emit).not.toHaveBeenCalled();
    });

    test.each([{ approved: false }, { initialize: false }, { bound: false }, { browser: false }])('requires an approved mounted bound realm (%j)', async options => {
        const f = await fixture(options), original = options.initialize === false ? undefined : f.script.getChatSnapshot();
        expect(() => f.script.publishOrdinaryTranscript('owner', publication())).toThrow(/approval|mounted|initialized|publication/);
        if (original) expect(f.script.getChatSnapshot()).toBe(original);
        expect(f.request).not.toHaveBeenCalled(); expect(f.emit).not.toHaveBeenCalled();
    });

    test.each([
        { from: -1 }, { from: 4, messageIndex: 4 }, { from: 0.5, messageIndex: 0.5 }, { messageIndex: 2 },
        { messages: [] }, { messages: [{}] }, { metadata: [] }, { type: 'quiet' }, { fromStream: 'true' },
    ])('rejects invalid saved suffixes without replacing canonical state (%j)', async overrides => {
        const f = await fixture(), originals = f.rows();
        expect(() => f.script.publishOrdinaryTranscript('owner', publication(overrides))).toThrow(/Invalid|boundary/);
        assertCanonical(f, originals);
    });

    test('rejects an unrelated stream owner without ending its mutable draft', async () => {
        const f = await fixture(), originals = f.rows();
        f.script.beginSourceStream('other', { from: 1, messages: [message('draft')] });
        const draft = f.script.getChatSnapshot();
        expect(() => f.script.publishOrdinaryTranscript('owner', publication())).toThrow('another owner');
        expect(f.script.getChatSnapshot()).toBe(draft);
        f.script.endSourceStream('other'); assertCanonical(f, originals);
    });

    test('rejects concurrent display operations before changing canonical state', async () => {
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const f = await fixture({ macros: true, flush: () => gate }), originals = f.rows();
        const display = f.script.showMoreMessages();
        expect(() => f.script.publishOrdinaryTranscript('owner', publication())).toThrow('already in progress');
        expect(f.script.getChatSnapshot()).toBe(f.canonical); expect(f.rows()).toEqual(originals);
        release(); await display;
    });

    test('restores exact original suffix nodes when rendering a saved suffix fails', async () => {
        const f = await fixture(), originals = f.rows();
        f.failOn('fail');
        expect(() => f.script.publishOrdinaryTranscript('owner', publication({ messages: [message('prepared'), message('fail')], messageIndex: 2 }))).toThrow('render failed');
        assertCanonical(f, originals);
    });
});
