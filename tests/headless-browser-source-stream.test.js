import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import { parseHTML } from 'linkedom';
import jquery from 'jquery';
import moment from 'moment';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

function factory(path, name) {
    const source = fs.readFileSync(new URL(`../src/headless/${path}.ts`, import.meta.url), 'utf8');
    const exports = {};
    new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 } }).outputText)(exports);
    // The deployed installer must not close over TypeScript's module helpers.
    return new Function(`return (${exports[name].toString()});`)();
}
const installGeneration = factory('tavern-helper-browser-generation-bootstrap', 'installBrowserGeneration');
const installPrompts = factory('tavern-helper-browser-prompts-bootstrap', 'installBrowserPromptInjection');
const installScript = factory('extension-runtime/script', 'installExtensionScript');
const installCompatibility = factory('extension-runtime/compatibility', 'installExtensionCompatibility');
const installCore = factory('extension-runtime/core', 'installExtensionRuntime');
const events = { STREAM_REASONING_DONE: 'stream_reasoning_done', GENERATION_STOPPED: 'generation_stopped', GENERATION_ENDED: 'generation_ended' };
const started = Date.parse('2026-01-02T03:04:05Z');
const prefix = { prefixReasoning: '', prefixReasoningFormatted: '', prefixDuration: null, prefixIncomplete: false };
const message = (mes, extra = {}) => ({ name: 'Ada', mes, is_user: false, is_system: false, gen_started: new Date(started).toISOString(), send_date: 'source timestamp', extra, swipe_id: 0, swipes: [mes], swipe_info: [{ extra: structuredClone(extra) }] });
let fixtures, globals;

beforeEach(() => { globals = Object.getOwnPropertyDescriptors(globalThis); fixtures = []; jest.useFakeTimers({ now: started }); });
afterEach(() => {
    for (const f of fixtures) f.bridge.dispose();
    jest.useRealTimers();
    for (const key of Reflect.ownKeys(globalThis)) if (!Object.hasOwn(globals, key)) delete globalThis[key];
    Object.defineProperties(globalThis, globals);
});

async function fixture({ fps = 30, approved = true, countTokens = false, group = false, onEvent, onPoll, regex = text => text } = {}) {
    const { window, document } = parseHTML('<html><head></head><body><div id="chat"></div><form id="send_form"><textarea id="send_textarea"></textarea></form></body></html>');
    document.implementation = { createHTMLDocument: () => parseHTML('<html><head></head><body></body></html>').document };
    window.parent = window; window.location = { href: 'https://stream.invalid/' }; window.moment = moment;
    window.jQuery = window.$ = jquery(window); Object.defineProperty(window, 'crypto', { configurable: true, value: { randomUUID } });
    window.TavernHelper = {};
    window.requestAnimationFrame = () => 1; window.cancelAnimationFrame = () => {};
    window.__extensionAvatarUrl = value => value;
    window.__extensionThumbnailUrl = (kind, value) => `https://avatars.invalid/${kind}/${value}`;
    const unsupported = name => { throw Error(name); };
    const diagnostics = [], calls = [], emitted = [], formats = [], listeners = new Map();
    const eventSource = {
        on(name, listener) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(listener); },
        removeListener(name, listener) { listeners.get(name)?.delete(listener); },
        async emit(name, ...args) {
            emitted.push([name, ...args]);
            for (const listener of [...(listeners.get(name) ?? [])]) await listener(...args);
            await onEvent?.(name, ...args);
        },
    };
    const core = installCore(window, { unsupported, clean: value => value, diagnostic: error => diagnostics.push(error) }, events, 'en-US');
    let script, signal, response = { state: 'pending' }, sequence = 0;
    const request = jest.fn(async (operation, args) => {
        calls.push({ operation, args: structuredClone(args) });
        if (operation === 'generation.prompts.poll') return { sequence: 0, callbacks: [], releases: [] };
        if (operation === 'generation.poll') return onPoll ? onPoll(response, args) : response;
        if (operation === 'generation.ack') { response = { state: 'pending' }; return {}; }
        if (operation.startsWith('generation.')) return {};
        if (operation === 'reasoning.settings') return { mainApi: 'openai', source: 'custom', showThoughts: true, textGenType: '', trimSpaces: true, streamFadeIn: false,
            reasoning: { name: 'Think XML', auto_parse: true, auto_expand: true, show_hidden: false, prefix: '<think>', suffix: '</think>', separator: '\n' } };
        if (operation === 'characters.snapshot') return { characters: [{ name: 'Ada', avatar: 'ada.png' }], ...(group ? { groupId: 'team' } : { characterId: 0 }) };
        if (operation === 'chat.snapshot') return { bound: true, chat: [message('canonical')], chatMetadata: {} };
        if (operation === 'provider.status') return 'no_connection';
        throw Error(`Unexpected request: ${operation}`);
    });
    const reasoningEvents = { async emit(name, ...args) {
        if (name !== events.STREAM_REASONING_DONE || !signal) return eventSource.emit(name, ...args);
        const current = signal;
        await new Promise((resolve, reject) => {
            const abort = () => reject(Error('Source reasoning stream callback was cancelled.'));
            current.addEventListener('abort', abort, { once: true });
            eventSource.emit(name, ...args).then(resolve, reject).finally(() => current.removeEventListener('abort', abort));
        });
    } };
    const modules = installCompatibility(window, { unsupported, request, utils: core.utils, i18n: core.i18n, events, eventSource: reasoningEvents,
        getContext: () => script, getChatSnapshot: () => script.getChatSnapshot(), getChatCompletionModel: () => 'gpt-4o', getReasoningRegexedString: regex,
        formatReasoningMessage: (text, id) => script.messageFormatting(text, '', false, false, id, {}, true) });
    const reasoning = modules['/scripts/reasoning.js'];
    const escape = text => { const span = document.createElement('span'); span.textContent = text ?? ''; return span.innerHTML; };
    script = installScript(window, { unsupported, request, eventSource, events, utils: core.utils, reasoning, personas: { user_avatar: 'reader.png', getUserName: () => 'Reader' },
        cleanup: { async initialize() {} }, getContext: () => core.i18n, liveChatEnabled: approved,
        getChatScrollSetting: () => false,
        // Formatting is an escaping seam. The actual draft renderer and actual
        // source ReasoningHandler (including inline parsing) run below.
        browserDisplay: { async initialize() {}, reloadMarkdownProcessor() {}, messageFormatting(text, ...args) { formats.push([text, ...args]); return escape(text); } } });
    await reasoning.initialize(); await script.initialize();
    script.addOneMessage(script.chat[0], { forceId: 0, scroll: false });
    const canonical = script.getChatSnapshot(), original = document.querySelector('#chat > .mes');
    const getStoppingStrings = jest.fn(() => ['cached stop']);
    const cleanUpMessage = jest.fn(({ getMessage }) => getMessage.trim());
    const stream = {
        begin: script.beginSourceStream, end: script.endSourceStream,
        getMessage: id => script.getChatSnapshot().chat[id],
        createReasoningHandler: date => new reasoning.ReasoningHandler(date),
        async withSignal(value, run) {
            if (signal) throw Error('Owned callback overlap'); signal = value;
            let abort = () => {};
            const cancelled = new Promise((_resolve, reject) => { abort = () => reject(Error('Source stream callback was cancelled.')); value.addEventListener('abort', abort, { once: true }); });
            try { return await Promise.race([Promise.resolve().then(run), cancelled]); }
            finally { value.removeEventListener('abort', abort); if (signal === value) signal = undefined; }
        },
        async settings() { return { fps, fadeIn: false, countTokens }; },
        format: (text, row, id) => script.messageFormatting(text, row.name, row.is_system, row.is_user, id, {}, false),
        render(id, html) { document.querySelector(`#chat [mesid="${id}"] .mes_text`).innerHTML = html; },
        timer(id, start, end) { document.querySelector(`#chat [mesid="${id}"] .mes_timer`).textContent = `${(end - start) / 1000}s`; },
        countTokens: async text => text.split(/\s+/).length,
        finishCodeBlocks(id) { script.addCopyToCodeBlocks(window.jQuery(document.querySelector(`#chat [mesid="${id}"]`))); },
        parseSwipes: reasoning.parseReasoningInSwipes,
        hideSwipes(id) { document.querySelector(`#chat [mesid="${id}"] .swipes-counter`).hidden = true; },
        finishSwipes(id) { document.querySelector(`#chat [mesid="${id}"] .swipes-counter`).hidden = false; },
        scroll: script.scrollChatToBottom,
    };
    const bridge = installGeneration(window, { enabled: true, proxyPresetNames: [], request, diagnostic: error => diagnostics.push(error), eventSource,
        source: { getMainApi: () => 'openai', takeInput: () => '', createRawPrompt: script.createRawPrompt,
            hasBackendConnection: () => true,
            getStoppingStrings, cleanUpMessage, processReasoning: regex, trimToEndSentence: text => text, removeReasoningFromString: reasoning.removeReasoningFromString,
            withCallback: async (_identity, run) => run(), flush: async () => {}, deactivateSendButtons: script.deactivateSendButtons, activateSendButtons: script.activateSendButtons,
            setGroupCharacter: script.setGroupCharacter,
            resetAbortController: script.resetAbortController, ...(approved ? { stream, publishOrdinaryTranscript: async (owner, value, checkpoint) => {
                await checkpoint();
                script.publishOrdinaryTranscript(owner, value);
            } } : {}) } }, installPrompts);
    const f = { window, document, script, bridge, canonical, original, calls, emitted, diagnostics, formats, cleanUpMessage, getStoppingStrings, stream,
        begin(type = 'normal', options = {}, dryRun = false) { const promise = bridge.generateSourceOrdinary(type, options, dryRun); void promise.catch(() => {}); return promise; },
        async send(payload, id = `callback-${++sequence}`, kind = 'sourceStream') {
            response = { state: 'callback', kind, ...(kind === 'event' ? payload : { payload }), callbackId: id, macroEpoch: 0 };
            await jest.advanceTimersByTimeAsync(50);
            return calls.find(call => call.operation === 'generation.ack' && call.args.callbackId === id)?.args;
        },
        async done() { response = { state: 'done', result: 'native result' }; await jest.advanceTimersByTimeAsync(50); },
        async error() { response = { state: 'error', error: { message: 'provider failed' } }; await jest.advanceTimersByTimeAsync(50); },
        start(type = 'normal', overrides = {}) { return { phase: 'start', type, from: type === 'continue' ? 0 : 1,
            messages: [message(type === 'continue' ? 'canonical...' : '...')], timeStarted: started, createdAt: started + 10, continuationPrefix: type === 'continue' ? 'canonical' : '', promptReasoning: prefix, ...overrides }; },
        text(id = 1) { return document.querySelector(`#chat [mesid="${id}"] .mes_text`)?.textContent; },
    };
    fixtures.push(f); return f;
}

const packet = (text, reasoning = '', swipes = []) => ({ phase: 'packet', text, reasoning, swipes, receivedAt: started + 25 });
const finish = (text, swipes = [], extra = {}) => ({ phase: 'finish', text, swipes, ...extra });

describe('owned ordinary source StreamingProcessor browser path', () => {
    test('renders cumulatives after raw events, forces final, parses alternatives and keeps the staged DOM until terminal settlement', async () => {
        let f;
        const observed = [];
        f = await fixture({ countTokens: true, regex: text => text.replace('ALT', 'source-alt'), onEvent: name => {
            if (name === 'stream_token_received') observed.push(f.text());
            if (name === 'message_received' || name === 'character_message_rendered') {
                expect(f.script.chat[1].mes).toBe('answer');
                expect(f.script.chat[1].extra.reasoning_signature).toBe('trusted signature');
            }
        } });
        const result = f.begin();
        expect((await f.send(f.start())).ok).toBe(true);
        expect((await f.send(packet('*partial'))).ok).toBe(true);
        expect(observed).toEqual(['...']); expect(f.text()).toBe('*partial*');
        const duplicate = packet('answer', '', ['<think>alt thought</think>ALT']);
        await f.send(duplicate, 'same-packet');
        await f.send(duplicate, 'same-packet');
        expect(f.emitted.filter(([name]) => name === 'stream_token_received')).toHaveLength(2);
        const final = await f.send(finish('answer', ['<think>alt thought</think>ALT'], { reasoningSignature: 'trusted signature' }));
        expect(final.value).toMatchObject({ text: 'answer', reasoning: '', reasoningDuration: null, timeToFirstToken: 15,
            swipes: [{ text: 'source-alt', extra: { reasoning: 'alt thought', reasoning_type: 'parsed', reasoning_duration: null } }] });
        expect(final.value.tokenCount).toBe(1);
        expect(f.script.chat[1].swipe_info[0].extra.token_count).toBe(1);
        expect(f.script.chat[1].swipe_info[0].extra.time_to_first_token).toBe(15);
        expect(final.value.swipes[0].extra).not.toHaveProperty('token_count');
        expect(f.getStoppingStrings).toHaveBeenCalledTimes(1);
        expect(f.emitted.filter(([name]) => ['message_received', 'character_message_rendered'].includes(name)).map(([name]) => name)).toEqual(['message_received', 'character_message_rendered']);
        expect(f.script.getChatSnapshot()).not.toBe(f.canonical);
        expect(f.original.isConnected).toBe(true); // New message generation retains the canonical prefix node.
        expect(f.canonical.chat[0].mes).toBe('canonical'); expect(Object.isFrozen(f.canonical.chat[0])).toBe(true);
        await f.done(); await expect(result).resolves.toBe('native result');
        expect(f.script.getChatSnapshot()).toBe(f.canonical);
        expect(f.document.querySelector('#chat > .mes')).toBe(f.original);
        expect(f.document.querySelectorAll('#chat > .mes')).toHaveLength(1);
    });

    test.each([1, 0, NaN])('uses source Stopwatch interval/fallback and unthrottled finish (fps=%s)', async fps => {
        const f = await fixture({ fps }); const result = f.begin();
        await f.send(f.start()); await f.send(packet('first'));
        expect(f.text()).toBe(fps === 1 ? '...' : 'first');
        const final = await f.send(finish('forced final'));
        expect(final.value.text).toBe('forced final'); expect(f.text()).toBe('forced final');
        await f.done(); await result;
    });

    test('continues incomplete inline reasoning with exact prompt prefix and source duration, without thawing or replacing canonical nodes', async () => {
        const f = await fixture(); const result = f.begin('continue');
        const continuation = { prefixReasoning: 'previous', prefixReasoningFormatted: '<think>previous', prefixIncomplete: true, prefixDuration: null };
        await f.send(f.start('continue', { continuationPrefix: '', messages: [message('...')], promptReasoning: continuation }));
        expect(f.original.isConnected).toBe(false);
        await f.send(packet(' thought</think>body'));
        const final = await f.send(finish(' thought</think>body'));
        // Source trim_spaces runs before the incomplete reasoning prefix is reattached.
        expect(final.value).toMatchObject({ text: 'body', reasoning: 'previousthought', reasoningType: 'parsed', timeToFirstToken: 15 });
        expect(final.value.reasoningDuration).toBeGreaterThan(0);
        expect(f.script.chat[0].swipe_info[0].extra.reasoning_duration).toBe(final.value.reasoningDuration);
        const reasonDone = f.emitted.findIndex(([name]) => name === 'stream_reasoning_done');
        const received = f.emitted.findIndex(([name]) => name === 'message_received');
        expect(reasonDone).toBeGreaterThanOrEqual(0); expect(received).toBeGreaterThan(reasonDone);
        await f.done(); await result;
        expect(f.document.querySelector('#chat > .mes')).toBe(f.original); expect(f.original.isConnected).toBe(true);
        expect(f.canonical.chat[0].mes).toBe('canonical');
    });

    test.each(['stream_token_received', 'stream_reasoning_done', 'message_received'])('cancellation while awaited %s prevents later source progress/render/ack and restores exact original nodes', async blockedEvent => {
        let resume;
        const pending = new Promise(resolve => { resume = resolve; });
        const f = await fixture({ onEvent: name => name === blockedEvent ? pending : undefined });
        const result = f.begin('continue');
        await f.send(f.start('continue'));
        const update = packet('body', blockedEvent === 'stream_reasoning_done' ? 'thought' : '');
        await f.send(update);
        if (blockedEvent !== 'stream_token_received') await f.send(finish('body'));
        expect(f.emitted.some(([name]) => name === blockedEvent)).toBe(true);
        const before = f.emitted.length, rendered = f.formats.length, ackCount = f.calls.filter(call => call.operation === 'generation.ack').length;
        f.bridge.stopSourceQuietGenerations();
        await expect(result).rejects.toThrow('Cancelled');
        expect(f.script.getChatSnapshot()).toBe(f.canonical);
        expect(f.document.querySelector('#chat > .mes')).toBe(f.original);
        resume(); await jest.advanceTimersByTimeAsync(100);
        expect(f.emitted.slice(before).filter(([name]) => name !== events.GENERATION_ENDED)).toEqual([]);
        expect(f.formats).toHaveLength(rendered);
        expect(f.calls.filter(call => call.operation === 'generation.ack')).toHaveLength(ackCount);
        expect(f.canonical.chat[0].mes).toBe('canonical');
    });

    test.each(['error', 'dispose'])('restores the original tail after %s without native save or replay', async mode => {
        const f = await fixture(); const result = f.begin('continue');
        await f.send(f.start('continue')); await f.send(packet('changed'));
        if (mode === 'error') await f.error(); else f.bridge.dispose();
        await expect(result).rejects.toThrow(mode === 'error' ? 'provider failed' : 'disposed');
        expect(f.script.getChatSnapshot()).toBe(f.canonical); expect(f.document.querySelector('#chat > .mes')).toBe(f.original);
        expect(f.calls.filter(call => call.operation === 'generation.start')).toHaveLength(1);
        expect(f.calls.some(call => /save/.test(call.operation))).toBe(false);
    });

    test('denies the private source stream hook without independent live-chat approval', async () => {
        const f = await fixture({ approved: false }); const result = f.begin();
        const ack = await f.send(f.start());
        expect(ack).toMatchObject({ ok: false, error: expect.stringContaining('approved live-chat') });
        expect(f.script.getChatSnapshot()).toBe(f.canonical); expect(f.text(0)).toBe('canonical');
        await f.error(); await expect(result).rejects.toThrow('provider failed');
    });
});

test('retains the complete continuation body and completed reasoning duration through the selected swipe', async () => {
    const f = await fixture(); const result = f.begin('continue');
    const promptReasoning = { prefixReasoning: 'completed thought', prefixReasoningFormatted: '<think>completed thought</think>\n', prefixDuration: 1200, prefixIncomplete: false };
    await f.send(f.start('continue', { continuationPrefix: 'canonical ', messages: [message('canonical ...')], promptReasoning }));
    await f.send(packet(' tail'));
    const final = await f.send(finish(' tail'));
    expect(final.value).toMatchObject({ text: 'canonical  tail', reasoning: 'completed thought', reasoningDuration: 1200 });
    expect(f.script.chat[0].swipes[0]).toBe('canonical  tail');
    expect(f.script.chat[0].swipe_info[0].extra.reasoning_duration).toBe(1200);
    await f.done(); await result;
    expect(f.document.querySelector('#chat > .mes')).toBe(f.original);
});

test('rejects a second start without replacing or replaying the already owned staged tail', async () => {
    const f = await fixture(); const result = f.begin('continue');
    await f.send(f.start('continue'));
    const owned = f.script.getChatSnapshot(), row = f.document.querySelector('#chat > .mes');
    const repeated = await f.send(f.start('continue'));
    expect(repeated).toMatchObject({ ok: false, error: expect.stringContaining('Invalid source stream start') });
    expect(f.script.getChatSnapshot()).toBe(owned); expect(f.document.querySelector('#chat > .mes')).toBe(row);
    await f.error(); await expect(result).rejects.toThrow('provider failed');
    expect(f.document.querySelector('#chat > .mes')).toBe(f.original);
});

test('surfaces rollback errors rather than reporting a successful disposal', async () => {
    const f = await fixture(); const result = f.begin('continue');
    await f.send(f.start('continue'));
    const restore = f.stream.end;
    f.stream.end = owner => { f.stream.end = restore; throw Error('rollback failed'); };
    expect(() => f.bridge.dispose()).toThrow('rollback failed');
    await expect(result).rejects.toThrow('disposed');
    // The promise-finally cleanup retries the still-owned restore, not generation.
    expect(f.document.querySelector('#chat > .mes')).toBe(f.original);
    expect(f.calls.filter(call => call.operation === 'generation.start')).toHaveLength(1);
});

test.each(['normal', 'continue', 'swipe'])('streams and commits group nested %s without rejecting the wrapper type or rolling back its saved row', async type => {
    const f = await fixture({ group: true }), result = f.begin(type === 'normal' ? 'regenerate' : type);
    expect((await f.send({ event: 'group_wrapper_started', args: [{}] }, 'wrapper', 'event')).ok).toBe(true);
    expect((await f.send({ event: 'group_member_drafted', args: [0] }, 'member', 'event')).ok).toBe(true);
    const from = type === 'normal' ? 1 : 0;
    expect((await f.send(f.start(type, { from }))).ok).toBe(true);
    expect((await f.send(packet('streamed group body'))).ok).toBe(true);
    expect((await f.send(finish('streamed group body'))).value.text).toBe(type === 'continue' ? 'canonicalstreamed group body' : 'streamed group body');
    const saved = transcript({ type, from, messageIndex: from, messages: [message('saved group body')], fromStream: true });
    expect((await f.send(saved, 'group-saved', 'sourceTranscript')).ok).toBe(true);
    expect((await f.send({ event: 'group_wrapper_finished', args: [{}] }, 'finished', 'event')).ok).toBe(true);
    await f.done(); await result;
    expect(f.text(from)).toBe('saved group body');
    expect(f.script.this_chid).toBeUndefined();
    expect(Object.isFrozen(f.script.chat[from])).toBe(true);
    expect(f.canonical.chat[0].mes).toBe('canonical');
    expect(f.calls.filter(call => call.operation === 'generation.start')).toHaveLength(1);
});

const transcript = (overrides = {}) => ({ from: 1, messages: [message('exact saved text', { opaque: { receipt: true } })], metadata: { tainted: true, opaque: { saved: true } }, messageIndex: 1, type: 'normal', fromStream: false, ...overrides });

describe('owned postcommit ordinary transcript callbacks', () => {
    test.each(['normal', 'regenerate', 'continue', 'swipe'])('projects a nonstream %s receipt without source events or transcript IO', async type => {
        const f = await fixture(), result = f.begin(type);
        const receipt = transcript({ type }), beforeEvents = f.emitted.length, beforeCalls = f.calls.length;
        const ack = await f.send(receipt, 'saved', 'sourceTranscript');
        expect(ack).toMatchObject({ ok: true, callbackId: 'saved' });
        const current = f.script.getChatSnapshot();
        expect(current.chat.slice(1)).toEqual(receipt.messages);
        expect(current.chatMetadata).toEqual(receipt.metadata);
        expect(Object.isFrozen(current.chat[1].extra.opaque)).toBe(true);
        expect(current.chat[0]).toBe(f.canonical.chat[0]);
        expect(f.document.querySelector('#chat > .mes')).toBe(f.original);
        expect(f.emitted.slice(beforeEvents)).toEqual([]);
        expect(f.calls.slice(beforeCalls).some(call => /save|chat\.snapshot/.test(call.operation))).toBe(false);
        await f.done(); await result;
        expect(f.script.getChatSnapshot()).toBe(current);
    });

    test('uses the published frozen chat as the canonical prefix for a second ordinary generation', async () => {
        const f = await fixture(), first = f.begin();
        expect((await f.send(transcript(), 'first-saved', 'sourceTranscript')).ok).toBe(true);
        await f.done(); await first;
        const saved = f.script.getChatSnapshot(), savedRow = f.document.querySelector('#chat > .mes[mesid="1"]');
        const second = f.begin();
        await f.send(f.start('normal', { from: 2 })); await f.send(finish('second draft'));
        expect((await f.send(transcript({ from: 2, messageIndex: 2, messages: [message('second saved')], fromStream: true }), 'second-saved', 'sourceTranscript')).ok).toBe(true);
        await f.done(); await second;
        expect(f.script.chat[0]).toBe(saved.chat[0]); expect(f.script.chat[1]).toBe(saved.chat[1]);
        expect(f.document.querySelector('#chat > .mes[mesid="1"]')).toBe(savedRow);
        expect(f.script.chat[2].mes).toBe('second saved'); expect(Object.isFrozen(f.script.chat[2])).toBe(true);
    });

    test('commits the exact saved stream suffix and prevents terminal/disposal rollback', async () => {
        const f = await fixture(), result = f.begin();
        const clicked = jest.fn(); f.original.addEventListener('probe', clicked);
        await f.send(f.start()); await f.send(finish('draft final'));
        const emitted = f.emitted.length;
        expect((await f.send(transcript({ fromStream: true }), 'saved-stream', 'sourceTranscript')).ok).toBe(true);
        const current = f.script.getChatSnapshot();
        expect(current.chat[1].mes).toBe('exact saved text');
        expect(Object.isFrozen(current.chat)).toBe(true); expect(Object.isFrozen(current.chatMetadata.opaque)).toBe(true);
        expect(f.text()).toBe('exact saved text'); expect(f.emitted.slice(emitted)).toEqual([]);
        await f.done(); await result; f.bridge.dispose();
        expect(f.script.getChatSnapshot()).toBe(current); expect(f.text()).toBe('exact saved text');
        expect(f.document.querySelector('#chat > .mes')).toBe(f.original);
        f.original.dispatchEvent(new f.window.Event('probe')); expect(clicked).toHaveBeenCalledTimes(1);
    });

    test('observes chunked callback ownership before publishing a large saved receipt', async () => {
        const receipt = transcript({ messages: [message('漢'.repeat(40000))] });
        const f = await fixture({ onPoll(response, args) {
            if (response.kind !== 'sourceTranscript') return response;
            const json = JSON.stringify(response), offset = args.offset ?? 0, end = Math.min(offset + 32768, json.length);
            return { state: 'chunk', totalLength: json.length, offset, json: json.slice(offset, end), nextOffset: end === json.length ? null : end };
        } }), result = f.begin();
        expect((await f.send(receipt, 'large-saved', 'sourceTranscript')).ok).toBe(true);
        expect(f.script.chat[1].mes).toBe(receipt.messages[0].mes);
        expect(f.calls.filter(call => call.operation === 'generation.poll' && call.args.offset > 0).length).toBeGreaterThanOrEqual(2);
        await f.done(); await result;
    });

    test.each([
        { type: 'quiet' }, { type: 'swipe' }, { from: -1 }, { messageIndex: 0 }, { from: 2, messageIndex: 2 },
        { messages: [] }, { metadata: [] }, { fromStream: true }, { fromStream: 'true' },
    ])('rejects malformed or inconsistent receipts before publishing (%j)', async overrides => {
        const f = await fixture(), result = f.begin();
        expect(await f.send(transcript(overrides), 'invalid-saved', 'sourceTranscript')).toMatchObject({ ok: false });
        expect(f.script.getChatSnapshot()).toBe(f.canonical); expect(f.text(0)).toBe('canonical');
        await f.error(); await expect(result).rejects.toThrow('provider failed');
    });

    test('does not accept source transcript callbacks for Helper generation', async () => {
        const f = await fixture(), result = f.window.TavernHelper.generate({});
        void result.catch(() => {});
        expect(await f.send(transcript(), 'helper-saved', 'sourceTranscript')).toMatchObject({ ok: false });
        expect(f.script.getChatSnapshot()).toBe(f.canonical);
        await f.error(); await expect(result).rejects.toThrow('provider failed');
    });

    test('rejects a callback whose invocation does not own the mounted source draft', async () => {
        const f = await fixture(), result = f.begin();
        f.script.beginSourceStream('unrelated-owner', { from: 1, messages: [message('other draft')] });
        const draft = f.script.getChatSnapshot();
        expect(await f.send(transcript(), 'wrong-owner', 'sourceTranscript')).toMatchObject({ ok: false, error: expect.stringContaining('another owner') });
        expect(f.script.getChatSnapshot()).toBe(draft); expect(f.text()).toBe('other draft');
        f.script.endSourceStream('unrelated-owner');
        await f.error(); await expect(result).rejects.toThrow('provider failed');
    });

    test.each([['normal', true, true], ['quiet', false, true], ['normal', false, false]])('rejects unapproved/dry/unsupported invocation (%s,%s,%s)', async (type, dryRun, approved) => {
        const f = await fixture({ approved }), result = f.begin(type, {}, dryRun);
        expect(await f.send(transcript(), 'wrong-invocation', 'sourceTranscript')).toMatchObject({ ok: false });
        expect(f.script.getChatSnapshot()).toBe(f.canonical);
        await f.error(); await expect(result).rejects.toThrow('provider failed');
    });

    test('rejects a stale callback identity before replacing any canonical or draft state', async () => {
        let polls = 0;
        const f = await fixture({ onPoll(response) {
            if (response.kind === 'sourceTranscript' && ++polls > 1) return { ...response, callbackId: 'another-owner' };
            return response;
        } }), result = f.begin();
        expect(await f.send(transcript(), 'stale', 'sourceTranscript')).toMatchObject({ ok: false, error: expect.stringContaining('no longer owns') });
        expect(f.script.getChatSnapshot()).toBe(f.canonical); expect(f.text(0)).toBe('canonical');
        await f.error(); await expect(result).rejects.toThrow('provider failed');
    });

    test('cancellation during ownership polling restores the stream and prevents late saved projection or ACK', async () => {
        let polls = 0, release;
        const gate = new Promise(resolve => { release = resolve; });
        const f = await fixture({ async onPoll(response) {
            if (response.kind === 'sourceTranscript' && ++polls > 1) await gate;
            return response;
        } }), result = f.begin('continue');
        await f.send(f.start('continue')); await f.send(finish(' tail'));
        const ackCount = f.calls.filter(call => call.operation === 'generation.ack').length;
        await f.send(transcript({ from: 0, messageIndex: 0, type: 'continue', fromStream: true }), 'cancel-saved', 'sourceTranscript');
        f.bridge.stopSourceQuietGenerations(); await expect(result).rejects.toThrow('Cancelled');
        release(); await jest.advanceTimersByTimeAsync(100);
        expect(f.script.getChatSnapshot()).toBe(f.canonical); expect(f.document.querySelector('#chat > .mes')).toBe(f.original);
        expect(f.calls.filter(call => call.operation === 'generation.ack')).toHaveLength(ackCount);
    });
});
