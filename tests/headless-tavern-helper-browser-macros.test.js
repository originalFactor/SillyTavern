import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import Handlebars from 'handlebars';
import ts from 'typescript';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { readBrowserMacroContext } from '../dist/src/headless/tavern-helper-browser-macro-context.js';
import { SETTINGS_FILE } from '../dist/src/constants.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';

const source = fs.readFileSync(new URL('../src/headless/extension-runtime/browser-macros.ts', import.meta.url), 'utf8');
const implementation = {};
new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(implementation);
const { installBrowserMacros } = implementation;
const scriptImplementation = {};
new Function('exports', ts.transpileModule(fs.readFileSync(new URL('../src/headless/extension-runtime/script.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(scriptImplementation);
const { installExtensionScript } = scriptImplementation;
const cleanupImplementation = {};
new Function('exports', ts.transpileModule(fs.readFileSync(new URL('../src/headless/extension-runtime/cleanup.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(cleanupImplementation);
const { installExtensionCleanup } = cleanupImplementation;
const generationImplementation = {}, promptImplementation = {};
new Function('exports', ts.transpileModule(fs.readFileSync(new URL('../src/headless/tavern-helper-browser-generation-bootstrap.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(generationImplementation);
new Function('exports', ts.transpileModule(fs.readFileSync(new URL('../src/headless/tavern-helper-browser-prompts-bootstrap.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(promptImplementation);
const compatibilityImplementation = {};
new Function('exports', ts.transpileModule(fs.readFileSync(new URL('../src/headless/extension-runtime/compatibility.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(compatibilityImplementation);
// Execute the emitted browser asset, not the native engine or a substitute evaluator.
// Deliberately omit randomUUID to exercise opaque-origin secure-randomness support.
const browser = vm.createContext({ crypto: { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) }, console });
vm.runInContext(fs.readFileSync(new URL('../dist/src/headless/extension-runtime/display-macro-runtime.js', import.meta.url), 'utf8'), browser);
const library = browser.__extensionDisplayLibrary;
const roots = [];
const generationRealms = [];

function freeze(value) {
    if (value && typeof value === 'object') { for (const entry of Object.values(value)) freeze(entry); Object.freeze(value); }
    return value;
}
function fixture({ experimental = true, chat = true, selected = true, local = { count: 2 }, global = { shared: 'old' }, configuration = {}, onCommit, getPersonaDescription, getIsMobile = () => false, userName = '读者🙂', characterName = 'Aria', cardFields = {}, metadata = {}, additionalCharacters = [], groupId } = {}) {
    const character = { name: characterName, avatar: 'Aria.png', description: 'Card for {{user}}', personality: 'Kind', scenario: 'Card scenario', mes_example: '<START>\n{{user}}: Hello\n{{char}}: Hi', data: { name: characterName, description: 'Card for {{user}}' }, ...cardFields };
    const context = freeze({
        chat: [{ name: 'Aria', mes: 'First', is_user: false }, { name: '读者🙂', mes: 'Last', is_user: true }],
        chatMetadata: { variables: { canonical: 'do not mutate' }, scenario: 'Scenario for {{user}}', ...metadata },
        characters: [character, ...additionalCharacters], characterId: selected ? 0 : undefined, chatId: selected || groupId ? 'Conversation' : undefined, groupId,
        name1: userName, name2: selected ? character.name : groupId ? '' : 'SillyTavern System', extensionPrompts: { customWIOutlet_public: { value: 'Public outlet' } }, mainApi: 'openai',
    });
    const before = JSON.stringify(context);
    const state = {
        global: { variables: structuredClone(global), revision: 'global:0', experimental },
        chat: chat ? { variables: structuredClone(local), revision: 'chat:0' } : null,
        context: { mainApi: 'openai', maxContext: 4096, maxResponse: 128, model: 'Actual model', locale: 'en', lastGenerationType: '', groups: groupId ? [{ id: groupId, name: 'Selected group', members: context.characters.map(character => character.avatar), disabled_members: [], generation_mode: 0 }] : [], extensions: [{ id: 'local/JS-Slash-Runner', enabled: true }], oai: { openai_max_context: 4096, openai_max_tokens: 128 }, powerUser: { persona_description: 'Snapshot for {{user}}', prefer_character_prompt: true, prefer_character_jailbreak: true, instruct: { enabled: false }, context: {}, sysprompt: { enabled: true, content: 'Configured system' } }, ...configuration },
    };
    state.context.textCompletionSettings ??= {};
    state.context.powerUser = { auto_scroll_chat_to_bottom: true, waifuMode: false, timestamp_model_icon: false, media_display: 'list', trim_spaces: true, auto_save_msg_edits: false, ...state.context.powerUser };
    const calls = [], diagnostics = [], versions = { chat: 0, global: 0 };
    const request = jest.fn(async (operation, args) => {
        calls.push({ operation, args: structuredClone(args) });
        if (operation === 'macro.snapshot') return structuredClone(state);
        if (operation !== 'macro.commit') throw Error('Unexpected operation');
        const success = () => {
            if (args.expectedRevision !== state[args.scope]?.revision) throw Error('CAS conflict');
            state[args.scope] = { ...state[args.scope], variables: structuredClone(args.variables), revision: `${args.scope}:${++versions[args.scope]}` };
            return { ...structuredClone(state[args.scope]), requiresReview: false };
        };
        return onCommit ? onCommit(args, success) : success();
    });
    const window = { __extensionDisplayLibrary: library, document: { querySelector(selector) { return selector === '#send_textarea' ? { value: 'Real browser draft' } : { getAttribute: () => '0' }; } } };
    const classes = new Set();
    window.document.body = { classList: { toggle: (key, enabled) => enabled ? classes.add(key) : classes.delete(key) } };
    const variables = new Map();
    window.document.documentElement = { style: { setProperty: (key, value) => variables.set(key, value), removeProperty: key => variables.delete(key) } };
    let canonicalContext = context;
    const bridge = installBrowserMacros(window, { getContext: () => canonicalContext, getPersonaDescription, getIsMobile, request, locale: 'en', diagnostic: error => diagnostics.push(error), unsupported: feature => { throw Error(feature); } });
    return { bridge, context, before, state, calls, request, diagnostics, classes, variables, commits: () => calls.filter(call => call.operation === 'macro.commit'), bindScript(script) {
        canonicalContext = { ...context, get chat() { return script.chat ?? context.chat; }, get characters() { return script.characters; }, get characterCatalogRevision() { return script.characterCatalogRevision; }, get characterId() { return script.this_chid; }, get name2() { return script.name2; }, get chatMetadata() { return script.chat_metadata; } };
    } };
}

test.each(['kobold', 'koboldhorde', 'textgenerationwebui', 'novel'])('source %s token queries share the approved budget, refresh and retire without dispatch', async api => {
    const f = fixture({ configuration: { mainApi: api, maxContext: 8192, maxResponse: 200 } });
    const script = installExtensionScript({}, {
        utils: {}, browserMacros: f.bridge, reasoning: { getMainApi: () => api },
        openai: { get oai_settings() { throw Error('Text budgets must not read OpenAI settings'); } },
        unsupported: feature => { throw Error(feature); },
    });
    expect(() => script.getMaxContextTokens()).toThrow('not initialized');
    await f.bridge.initialize();
    expect(script.getMaxContextTokens()).toBe(8192); expect(script.getMaxResponseTokens()).toBe(200);
    expect(script.getMaxContextSize).toBe(script.getMaxPromptTokens);
    for (const value of [undefined, null, 0, -1, NaN, -Infinity, '512', false, {}, new Number(512)]) expect(script.getMaxPromptTokens(value)).toBe(7992);
    for (const [value, expected] of [[512, 7680], [0.5, 8191.5], [8192, 0], [9000, -808], [Infinity, -Infinity]]) expect(script.getMaxContextSize(value)).toBe(expected);
    f.state.context.maxContext = 100; f.state.context.maxResponse = 200;
    expect(script.getMaxPromptTokens()).toBe(7992);
    await f.bridge.refresh();
    expect(script.getMaxPromptTokens()).toBe(-100);
    f.state.context.maxResponse = 0;
    await f.bridge.refresh();
    expect(script.getMaxResponseTokens()).toBe(0); expect(script.getMaxContextSize()).toBe(100);
    f.bridge.retire();
    for (const key of ['getMaxContextTokens', 'getMaxResponseTokens', 'getMaxPromptTokens', 'getMaxContextSize']) expect(() => script[key]()).toThrow('retired');
    expect(f.commits()).toEqual([]);
    expect(f.calls.every(call => call.operation === 'macro.snapshot')).toBe(true);
});

test.each([true, false])('Novel budget macros retain raw model input across refresh without subtracting Erato reservation twice (engine=%s)', async experimental => {
    const f = fixture({ experimental, configuration: { mainApi: 'novel', novel: { model_novel: 'kayra-v1' }, rawMaxContext: 16384, maxContext: 8192, maxResponse: 200 } });
    await f.bridge.initialize();
    const query = () => f.bridge.substituteParams('{{maxContextTokens}}/{{maxResponse}}/{{maxPromptTokens}}');
    expect(query()).toBe('8192/200/7992'); expect(f.bridge.getTokenLimit('rawMaxContext')).toBe(16384);
    Object.assign(f.state.context, { novel: { model_novel: 'erato-v1' }, rawMaxContext: 32768, maxContext: 8182 });
    await f.bridge.refresh();
    expect(query()).toBe('8182/200/7982'); expect(f.bridge.getTokenLimit('maxContext')).toBe(8182);
    expect(f.bridge.getTokenLimit('rawMaxContext')).toBe(32768);
    Object.assign(f.state.context, { rawMaxContext: 5, maxContext: -5 });
    await f.bridge.refresh();
    expect(query()).toBe('-5/200/-205'); expect(f.bridge.getTokenLimit('maxContext')).toBe(-5);
    expect(f.bridge.getTokenLimit('rawMaxContext')).toBe(5);
    expect(f.commits()).toEqual([]);
});

test.each(['maxContext', 'maxResponse'].flatMap(key => [undefined, null, '8192', true, {}, [], NaN, Infinity, -Infinity].map(value => ({ key, value }))))('token budgets reject invalid initial and refreshed $key: $value', async ({ key, value }) => {
    const f = fixture({ configuration: { [key]: value } });
    await expect(f.bridge.initialize()).rejects.toThrow('failed closed');
    const refreshed = fixture(); await refreshed.bridge.initialize();
    refreshed.state.context[key] = value;
    await expect(refreshed.bridge.refresh()).rejects.toThrow('failed closed');
    expect(() => refreshed.bridge.getTokenLimit(key)).toThrow('failed closed');
    expect(refreshed.commits()).toEqual([]);
});

test('tokenizer model queries use the approved snapshot, refresh and fail after retirement without dispatch', async () => {
    const f = fixture({ configuration: { tokenizerModel: 'gpt-4o' } });
    expect(() => f.bridge.getTokenizerModel()).toThrow('not initialized');
    await f.bridge.initialize();
    expect(f.bridge.getTokenizerModel()).toBe('gpt-4o');
    const before = f.calls.length;
    f.state.context.tokenizerModel = 'claude';
    expect(f.bridge.getTokenizerModel()).toBe('gpt-4o');
    expect(f.calls).toHaveLength(before);
    await f.bridge.refresh();
    expect(f.bridge.getTokenizerModel()).toBe('claude');
    expect(f.commits()).toEqual([]);
    f.bridge.retire();
    expect(() => f.bridge.getTokenizerModel()).toThrow('retired');
});

test.each([undefined, null, ''])('tokenizer model queries retain empty source values: %p', async tokenizerModel => {
    const f = fixture({ configuration: { tokenizerModel } });
    await f.bridge.initialize();
    expect(f.bridge.getTokenizerModel()).toBe(tokenizerModel);
});

test.each([true, 7, {}, [], 'x'.repeat(8193)])('tokenizer model snapshot rejects malformed values without dispatch: %#', async tokenizerModel => {
    const f = fixture({ configuration: { tokenizerModel } });
    await expect(f.bridge.initialize()).rejects.toThrow('failed closed');
    const refreshed = fixture(); await refreshed.bridge.initialize();
    refreshed.state.context.tokenizerModel = tokenizerModel;
    await expect(refreshed.bridge.refresh()).rejects.toThrow('failed closed');
    expect(() => refreshed.bridge.getTokenizerModel()).toThrow('failed closed');
    expect(refreshed.commits()).toEqual([]);
});

test('Text Completion settings detach nested drafts, refresh snapshots and reject uninitialized or retired owners', async () => {
    const settings = { type: 'llamacpp', temp: 0.61, sampler_order: [6, 0, 1], json_schema: { properties: { answer: { type: 'string' } } }, logit_bias: [{ id: 'bias', text: 'word', value: 0 }] };
    const f = fixture({ configuration: { textCompletionSettings: settings } });
    expect(() => f.bridge.getTextCompletionSettings()).toThrow('not initialized');
    await f.bridge.initialize();
    const draft = f.bridge.getTextCompletionSettings();
    draft.sampler_order.reverse(); draft.json_schema.properties.answer.type = 'draft'; draft.logit_bias[0].text = 'draft';
    expect(f.bridge.getTextCompletionSettings()).toEqual(settings);
    f.state.context.textCompletionSettings.temp = 0.9;
    await f.bridge.refresh();
    expect(f.bridge.getTextCompletionSettings().temp).toBe(0.9);
    expect(draft.temp).toBe(0.61); expect(f.commits()).toEqual([]);
    f.bridge.retire();
    expect(() => f.bridge.getTextCompletionSettings()).toThrow('retired');
});

test.each([null, [], 'invalid'])('Text Completion settings reject invalid refreshed containers: %p', async value => {
    const f = fixture(); await f.bridge.initialize();
    f.state.context.textCompletionSettings = value;
    await expect(f.bridge.refresh()).rejects.toThrow('failed closed');
    expect(() => f.bridge.getTextCompletionSettings()).toThrow('failed closed');
    expect(f.commits()).toEqual([]);
});

test('Author note settings refresh without persisting defaults and retire with the macro owner', async () => {
    const f = fixture({ configuration: { authorNote: { default: 'Before', chara: [{ name: 'Aria', prompt: 'Character', useChara: true }] } } });
    await f.bridge.initialize();
    const previous = f.bridge.getAuthorNoteSettings();
    expect(previous.default).toBe('Before');
    expect(Object.isFrozen(previous.chara[0])).toBe(true);
    expect(() => { previous.chara[0].prompt = 'Unmanaged'; }).toThrow();
    f.state.context.authorNote.default = 'After';
    await f.bridge.refresh();
    expect(f.bridge.getAuthorNoteSettings().default).toBe('After');
    expect(previous.default).toBe('Before'); expect(f.commits()).toEqual([]);
    f.bridge.retire(); expect(() => f.bridge.getAuthorNoteSettings()).toThrow('retired');
});

test.each([true, false])('engine=%s Author note macros follow current metadata, speaker and refreshed settings without injection or persistence', async experimental => {
    const f = fixture({ experimental, metadata: { note_prompt: 'Chat note' }, cardFields: { avatar: 'Aria.long.png' },
        configuration: { authorNote: { default: 'Account default', chara: [{ name: 'Aria', prompt: 'Wrong prefix' }, { name: 'Aria.long', prompt: 'Disabled character note', useChara: false }] } } });
    await f.bridge.initialize();
    const text = '{{authorsNote}}|{{charAuthorsNote}}|{{defaultAuthorsNote}}';
    expect(f.bridge.substituteParams(text)).toBe('Chat note|Disabled character note|Account default');
    const retained = f.bridge.MacrosParser.get('authorsNote');
    expect(retained()).toBe('Chat note');
    let metadata = { ...f.context.chatMetadata, note_prompt: 'Live note' }, speaker = 0;
    f.bindScript({ characters: f.context.characters, get this_chid() { return speaker; }, name2: 'Aria', get chat_metadata() { return metadata; } });
    expect(retained()).toBe('Live note');
    expect(f.bridge.substituteParams(text)).toBe('Live note|Disabled character note|Account default');
    const other = fixture({ experimental }); await other.bridge.initialize();
    expect(other.bridge.substituteParams(text)).toBe('||');
    expect(retained()).toBe('Live note');
    f.state.context.authorNote.default = 'Refreshed default';
    f.state.context.authorNote.chara[1].prompt = 'Refreshed character';
    await f.bridge.refresh();
    expect(f.bridge.substituteParams(text)).toBe('Live note|Refreshed character|Refreshed default');
    speaker = undefined; metadata = { ...metadata, note_prompt: null };
    expect(f.bridge.substituteParams(text)).toBe('||Refreshed default');
    expect(retained()).toBe('');
    await f.bridge.flush(); expect(f.commits()).toEqual([]); expect(JSON.stringify(f.context)).toBe(f.before);
    f.bridge.retire(); expect(() => retained()).toThrow('retired');
});
test.each([true, false])('engine=%s retained catalog references refresh real character macros without modifying prior snapshots', async experimental => {
    const f = fixture({ experimental });
    let row = f.context.characters[0], revision = 0;
    const characters = Object.freeze(Object.defineProperty(Array(1), 0, { enumerable: true, get: () => row }));
    f.bindScript({ characters, get characterCatalogRevision() { return revision; }, this_chid: 0, get name2() { return row.name; }, chat_metadata: f.context.chatMetadata });
    await f.bridge.initialize();
    expect(f.bridge.substituteParams('{{description}}|{{char}}')).toBe('Card for 读者🙂|Aria');
    const old = row;
    row = freeze({ ...row, name: 'Fresh', description: 'Refreshed {{user}}' }); revision++;
    expect(f.bridge.substituteParams('{{description}}|{{char}}')).toBe('Refreshed 读者🙂|Fresh');
    expect(f.bridge.getCharacterCardFieldsLazy(0).description).toBe('Refreshed 读者🙂');
    expect(old.description).toBe('Card for {{user}}'); expect(f.context.characters[0]).toBe(old);
    await f.bridge.flush(); expect(f.commits()).toEqual([]);
});

async function browserCleanup(f, settings = {}, overrides = {}) {
    const calls = [];
    const cleanup = installExtensionCleanup({}, {
        browserMacros: f.bridge, getContext: () => f.context, hasNativeChat: () => true,
        unsupported: feature => { throw Error(feature); }, reasoning: { getMainApi: () => 'openai' },
        regex: { regex_placement: { USER_INPUT: 1, AI_OUTPUT: 2 }, getRegexedString(text, placement) { calls.push([text, placement]); return text; } },
        request: async () => ({ mainApi: 'openai', allow_name1_display: true, allow_name2_display: true, collapse_newlines: false, auto_fix_generated_markdown: false, trim_sentences: false, trim_spaces: false, customStoppingStrings: '', customStoppingStringsMacro: true, ...settings }),
        ...overrides,
    });
    await cleanup.initialize();
    return { cleanup, calls };
}

async function browserScript(f, settings = {}) {
    if (settings.collapse_newlines !== undefined) f.state.context.powerUser.collapse_newlines = settings.collapse_newlines;
    const { cleanup } = await browserCleanup(f, settings);
    const script = installExtensionScript({ Handlebars }, {
        utils: {}, unsupported: feature => { throw Error(feature); }, browserMacros: f.bridge, cleanup,
        request: async operation => {
            if (operation === 'characters.snapshot') return { characters: f.context.characters, characterId: f.context.characterId, groupId: f.context.groupId };
            if (operation === 'chat.snapshot') return { bound: f.state.chat !== null, chat: structuredClone(f.context.chat), chatMetadata: f.context.chatMetadata };
            if (operation === 'provider.status') return 'no_connection';
            throw Error('Unexpected script operation');
        },
    });
    await script.initialize();
    return script;
}

async function browserGeneration(f, { replies = [], onEmit, onPoll, onAck } = {}) {
    const script = await browserScript(f);
    const calls = [], events = [], sourceListeners = new Set();
    let promptSequence = 0, inScope = false;
    const withCallback = jest.fn(async (identity, run, refresh, signal) => {
        inScope = true;
        try { await f.bridge.withGenerationCallback(identity, run, refresh, signal); }
        finally { inScope = false; }
    });
    const source = {
        getMainApi: () => 'openai', createRawPrompt: jest.fn(script.createRawPrompt), getStoppingStrings: () => [],
        hasBackendConnection: () => true,
        cleanUpMessage: ({ getMessage }) => getMessage.trim(), withCallback, flush: () => f.bridge.flush(),
    };
    const window = { TavernHelper: {}, crypto: webcrypto, addEventListener() {} };
    const bridge = generationImplementation.installBrowserGeneration(window, {
        enabled: true, proxyPresetNames: [], source, diagnostic(error) { f.diagnostics.push(error); },
        beforeAdmission: () => f.bridge.flush(),
        eventSource: {
            on(event, listener) { if (event === 'generation_stopped') sourceListeners.add(listener); },
            removeListener(event, listener) { if (event === 'generation_stopped') sourceListeners.delete(listener); },
            async emit(event, ...args) {
                events.push({ event, args });
                if (event === 'generation_stopped') for (const listener of [...sourceListeners]) listener(...args);
                await onEmit?.(event, ...args);
            },
        },
        async request(operation, args) {
            calls.push({ operation, args: structuredClone(args) });
            if (operation === 'generation.prompts.poll') return { sequence: promptSequence, callbacks: [], releases: [] };
            if (operation.startsWith('generation.prompts.')) { promptSequence = args.sequence ?? promptSequence; return { sequence: promptSequence }; }
            if (operation === 'generation.poll') {
                const reply = replies.shift() ?? { state: 'pending' };
                await onPoll?.(reply);
                return reply;
            }
            if (operation === 'generation.ack') { expect(inScope).toBe(false); await onAck?.(args); }
            return {};
        },
    }, promptImplementation.installBrowserPromptInjection);
    generationRealms.push(bridge);
    return { bridge, calls, events, source, withCallback, window };
}

afterEach(() => {
    for (const bridge of generationRealms.splice(0)) bridge.dispose();
    jest.useRealTimers();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('source-derived synchronous browser macros with durable owner CAS', () => {
    test.each([true, false])('engine=%s ignore flags do not filter macro history or alter its source indices', async experimental => {
        const f = fixture({ experimental }), script = await browserScript(f), symbol = Symbol.for('ignore');
        f.bindScript(script);
        const last = script.chat[1];
        last.extra ??= {};
        last.extra[symbol] = true;
        expect(script.collectIgnoredMessages()).toEqual([1]);
        expect(f.bridge.substituteParams('{{lastMessage}}|{{lastMessageId}}|{{lastUserMessage}}')).toBe('Last|1|Last');
        expect(script.chat[1]).toBe(last);
        expect(script.chat).toHaveLength(2);
        expect(JSON.stringify(script.chat)).toBe(JSON.stringify(f.context.chat));
        await f.bridge.flush();
        expect(f.commits()).toEqual([]);
    });
    test('reroll-pick refreshes a retained macro frame without writing variables', async () => {
        const f = fixture({ metadata: { chat_id_hash: 927 } });
        const script = { characters: f.context.characters, this_chid: 0, name2: f.context.name2, chat_metadata: f.context.chatMetadata };
        f.bindScript(script);
        await f.bridge.initialize();
        const template = '{{pick::' + Array.from({ length: 64 }, (_, index) => 'choice-' + index).join('::') + '}}';
        const picks = [19, 41, 19].map(seed => {
            script.chat_metadata = { ...script.chat_metadata, pick_reroll_seed: seed };
            return f.bridge.substituteParams(template);
        });
        expect(picks[0]).toMatch(/^choice-\d+$/);
        expect(picks[1]).not.toBe(picks[0]);
        expect(picks[2]).toBe(picks[0]);
        await f.bridge.flush();
        expect(f.commits()).toEqual([]);
    });
    test.each([true, false])('engine=%s uses canonical names, cards, messages and deprecated markers', async experimental => {
        const f = fixture({ experimental });
        await Promise.all([f.bridge.initialize(), f.bridge.initialize()]);
        expect(f.calls).toHaveLength(1);
        const result = f.bridge.substituteParams('<USER>|<BOT>|<CHAR>|{{user}}|{{char}}|{{description}}|{{scenario}}|{{lastMessage}}|{{input}}|{{model}}|{{getvar::count}}|{{getglobalvar::shared}}');
        expect(result).toBe('读者🙂|Aria|Aria|读者🙂|Aria|Card for 读者🙂|Scenario for 读者🙂|Last|Real browser draft|Actual model|2|old');
        expect(typeof result).toBe('string');
        f.bridge.substituteParams('{{pick::one::two}}');
        await f.bridge.flush();
        expect(JSON.stringify(f.context)).toBe(f.before);
        expect(f.commits()).toEqual([]);
    });
    test.each([true, false])('engine=%s direct legacy evaluation uses explicit env, nonce callbacks and source pre/env/post ordering with durable effects', async experimental => {
        const f = fixture({ experimental }); await f.bridge.initialize();
        const callback = jest.fn(nonce => `value-${nonce}`), env = { user: 'ExplicitUser', char: () => 'ExplicitChar', group: 'ExplicitGroup', custom: callback, newline: 'must not override builtin', lastMessage: 'env overrides late builtin', setvar: 'not a variable macro' };
        const result = f.bridge.evaluateMacros('<USER>|<BOT>|{{user}}|{{custom}}|{{custom}}|{{newline}}|{{lastMessage}}|{{setvar::direct::saved}}', env, value => `[${value}]`);
        const values = [...result.matchAll(/\[value-([^\]]+)\]/g)].map(match => match[1]);
        expect(values).toHaveLength(2); expect(values[0]).toBe(values[1]); expect(values[0]).toMatch(/^[0-9a-f-]{36}$/);
        expect(callback).toHaveBeenCalledTimes(2);
        expect(result).toBe(`[ExplicitUser]|[ExplicitChar]|[ExplicitUser]|[value-${values[0]}]|[value-${values[0]}]|[\n]|[env overrides late builtin]|[]`);
        expect(env).toHaveProperty('isMobile'); expect(env).toHaveProperty('lastGenerationType');
        expect(f.bridge.evaluateMacros('{{user}}', { user: 'A' }, null)).toBe('A');
        for (const empty of ['', null, undefined, 0, false]) expect(f.bridge.evaluateMacros(empty)).toBe('');
        await f.bridge.flush(); expect(f.state.chat.variables.direct).toBe('saved'); expect(f.commits()).toHaveLength(1);
        expect(JSON.stringify(f.context)).toBe(f.before);
    });
    test.each([true, false])('engine=%s one source registry drives substitution, direct evaluation, callback identity and removal', async experimental => {
        const f = fixture({ experimental }); await f.bridge.initialize(); const parser = f.bridge.MacrosParser;
        const callback = jest.fn(() => 'Registered value'), name = `shared_macro_${experimental}`;
        parser.registerMacro(name, callback, 'Shared description');
        try {
            expect(callback).not.toHaveBeenCalled(); expect(parser.has(name)).toBe(true);
            expect(parser.get(name)).toBe(experimental ? undefined : callback);
            expect([...parser].find(row => row.key === name)).toEqual({ key: name, description: 'Shared description' });
            expect(f.bridge.substituteParams(`{{${name}}}`)).toBe('Registered value');
            const env = { [name]: 'Explicit value' }; parser.populateEnv(env);
            expect(env[name]).toBe(experimental ? 'Explicit value' : callback);
            expect(f.bridge.evaluateMacros(`{{${name}}}`, { [name]: 'Explicit value' })).toBe(experimental ? 'Explicit value' : 'Registered value');
            parser.unregisterMacro(name); expect(parser.has(name)).toBe(false);
            expect(f.bridge.substituteParams(`{{${name}}}`)).toBe(`{{${name}}}`);
            expect(parser.sanitizeMacroValue({ saved: true })).toBe('{"saved":true}');
            expect(() => parser.registerMacro('{{bad}}', 'value')).toThrow('Macro key');
            expect(f.bridge.substituteParams('{{user}}')).toBe('读者🙂');
            await f.bridge.flush(); expect(f.commits()).toEqual([]);
        } finally { parser.unregisterMacro(name); }
    });
    test.each([true, false])('engine=%s deferred builtin callbacks retain device and generation ownership across frames without touching caller getters', async experimental => {
        let mobile = false;
        const a = fixture({ experimental, getIsMobile: () => mobile, configuration: { lastGenerationType: 'continue' } });
        const b = fixture({ experimental, getIsMobile: () => true, configuration: { lastGenerationType: 'quiet' } });
        await a.bridge.initialize(); await b.bridge.initialize();
        const parser = a.bridge.MacrosParser;
        const isMobile = parser.get('isMobile'), generation = parser.get('lastGenerationType');
        expect(isMobile()).toBe('false'); expect(generation()).toBe('continue');
        expect(parser.get('isMobile')).toBe(isMobile);
        const env = { get untouched() { throw Error('Caller getter must not be read'); } };
        parser.populateEnv(env);
        expect(env.isMobile).toBe(isMobile); expect(env.lastGenerationType).toBe(generation);
        expect(b.bridge.MacrosParser.get('lastGenerationType')()).toBe('quiet');
        expect(b.bridge.evaluateMacros('{{deferred}}|{{isMobile}}|{{lastGenerationType}}', { deferred: () => `${isMobile()}/${generation()}` })).toBe('false/continue|true|quiet');
        mobile = true; expect(env.isMobile()).toBe('true');
        mobile = false; expect(env.isMobile()).toBe('false'); expect(generation()).toBe('continue');
        const name = `deferred_consumer_${experimental}`, consumer = jest.fn(() => 'Consumer value');
        parser.registerMacro(name, consumer);
        try {
            expect(parser.get(name)).toBe(experimental ? undefined : consumer);
            const own = {}; parser.populateEnv(own);
            expect(own[name]).toBe(experimental ? undefined : consumer);
        } finally { parser.unregisterMacro(name); }
        expect(() => a.bridge.evaluateMacros('{{large}}', { large: () => 'x'.repeat(1_048_577) })).toThrow('failed closed');
        expect(() => isMobile()).toThrow('failed closed');
        expect(() => env.lastGenerationType()).toThrow('failed closed');
        expect(b.bridge.MacrosParser.get('isMobile')()).toBe('true');
        await expect(a.bridge.flush()).rejects.toThrow('failed closed');
        await b.bridge.flush(); expect(a.commits()).toEqual([]); expect(b.commits()).toEqual([]);
    });
    test.each([true, false])('engine=%s direct evaluator retains source caught callback errors and permanently fences oversized output', async experimental => {
        const f = fixture({ experimental }); await f.bridge.initialize();
        expect(f.bridge.evaluateMacros('{{broken}}|{{good}}', { broken() { throw Error('Consumer callback'); }, good: 'kept' })).toBe('{{broken}}|kept');
        expect(() => f.bridge.evaluateMacros('{{large}}', { large: () => 'x'.repeat(1_048_577) })).toThrow('failed closed');
        expect(() => f.bridge.MacrosParser.has('user')).toThrow('failed closed');
        await expect(f.bridge.flush()).rejects.toThrow('failed closed'); expect(f.commits()).toEqual([]);
    });
    test.each([true, false])('engine=%s selected group macros use reviewed members and history without inventing a speaker', async experimental => {
        const group = { id: 'selected-group', name: 'Reviewed group', members: ['Aria.png', 'Bea.png'], disabled_members: ['Bea.png'], generation_mode: 1, generation_mode_join_prefix: '', generation_mode_join_suffix: '' };
        const f = fixture({ experimental, selected: false, groupId: group.id, additionalCharacters: [{ name: 'Bea', avatar: 'Bea.png', data: { name: 'Bea' } }], configuration: { groups: [group] } });
        await f.bridge.initialize();
        expect(f.bridge.substituteParams('{{char}}|{{group}}|{{groupNotMuted}}|{{lastMessage}}')).toBe('|Aria, Bea|Aria|Last');
        const script = await browserScript(f);
        expect(script.this_chid).toBeUndefined(); expect(script.name2).toBe('');
        f.bridge.substituteParams('{{incvar::group_macro}}');
        await f.bridge.flush();
        expect(f.state.chat.variables).toMatchObject({ count: 2, group_macro: 1 });
        expect(JSON.stringify(f.context)).toBe(f.before);
    });
    test.each([true, false])('engine=%s empty selected group macros retain no members or selected speaker', async experimental => {
        const group = { id: 'selected-group', name: 'Empty group', members: [], disabled_members: [], generation_mode: 0 };
        const f = fixture({ experimental, selected: false, groupId: group.id, configuration: { groups: [group] } });
        await f.bridge.initialize();
        const script = await browserScript(f);
        expect(f.state.context.groups[0].members).toEqual([]);
        expect(script.this_chid).toBeUndefined();
        expect(script.name2).toBe('');
        expect(f.bridge.substituteParams('{{char}}|{{group}}|{{groupNotMuted}}|{{lastMessage}}')).toBe('|||Last');
        await f.bridge.flush();
        expect(f.commits()).toEqual([]);
        expect(JSON.stringify(f.context)).toBe(f.before);
    });
    test.each(['other-group', 'oversized-members', 'missing-members', 'invalid-disabled'])('rejects %s macro descriptors instead of evaluating unreviewed group context', async changed => {
        const group = { id: changed === 'other-group' ? 'other' : 'selected-group', name: 'Group', members: changed === 'oversized-members' ? Array.from({ length: 33 }, (_, index) => `Member-${index}.png`) : ['Aria.png'], disabled_members: [], generation_mode: 0 };
        if (changed === 'missing-members') delete group.members;
        if (changed === 'invalid-disabled') group.disabled_members = [null];
        const f = fixture({ selected: false, groupId: 'selected-group', configuration: { groups: [group] } });
        await expect(f.bridge.initialize()).rejects.toThrow('failed closed');
        expect(f.commits()).toEqual([]);
    });
    test.each([true, false])('engine=%s preserves duplicate members and stale disabled entries in source group macros', async experimental => {
        const group = { id: 'selected-group', name: 'Source group', members: ['Aria.png', 'Aria.png', 'Bea.png'], disabled_members: ['removed.png', 'removed.png', 'Bea.png'], generation_mode: 0 };
        const f = fixture({ experimental, selected: false, groupId: group.id, additionalCharacters: [{ name: 'Bea', avatar: 'Bea.png', data: { name: 'Bea' } }], configuration: { groups: [group] } });
        const before = structuredClone(f.state.context.groups);
        await f.bridge.initialize();
        expect(f.bridge.substituteParams('{{group}}|{{groupNotMuted}}')).toBe('Aria, Aria, Bea|Aria, Aria');
        await f.bridge.flush();
        expect(f.state.context.groups).toEqual(before);
        expect(f.commits()).toEqual([]);
    });

    test.each([true, false])('engine=%s browser device macros use the source realm detector instead of native defaults', async experimental => {
        let mobile = false;
        const f = fixture({ experimental, getIsMobile: () => mobile });
        await f.bridge.initialize();
        expect(f.bridge.substituteParams('{{isMobile}}')).toBe('false');
        mobile = true;
        expect(f.bridge.substituteParams('{{isMobile}}')).toBe('true');
        mobile = false;
        expect(f.bridge.substituteParams('{{isMobile}}')).toBe('false');
        await f.bridge.flush();
        expect(f.commits()).toEqual([]);
        expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test.each([true, false])('engine=%s preserves additionalMacro, callbacks and both source signatures', async experimental => {
        const f = fixture({ experimental }); await f.bridge.initialize();
        expect(f.bridge.substituteParamsExtended('{{extra}}', { extra: () => 'dynamic' }, value => `[${value}]`)).toBe('[dynamic]');
        expect(f.bridge.substituteParams('{{user}}/{{char}}', { name1Override: 'OverrideUser', name2Override: 'OverrideChar' })).toBe('OverrideUser/OverrideChar');
        expect(f.bridge.substituteParams('{{user}}|{{char}}|{{extra}}', 'LegacyUser', 'LegacyChar', undefined, undefined, true, { extra: 'X' }, value => `[${value}]`)).toBe('[LegacyUser]|[LegacyChar]|[X]');
        expect(f.bridge.substituteParams('{{defaultSystemPrompt}}|{{hasExtension::JS-Slash-Runner}}|{{outlet::public}}')).toBe(experimental ? 'Configured system|true|Public outlet' : 'Configured system|{{hasExtension::JS-Slash-Runner}}|Public outlet');
        await f.bridge.flush();
    });

    test.each([true, false])('engine=%s browser bias preserves both synchronous macro effects and flushes once through native CAS', async experimental => {
        const f = fixture({ experimental });
        f.state.context.powerUser.user_prompt_bias = 'Fallback {{char}}';
        const script = installExtensionScript({ Handlebars }, {
            utils: {}, unsupported: feature => { throw Error(feature); },
            browserMacros: f.bridge, cleanup: { initialize: async () => {} },
            request: async operation => operation === 'characters.snapshot' ? { characters: f.context.characters, characterId: 0 } : operation === 'chat.snapshot' ? { bound: true, chat: f.context.chat, chatMetadata: f.context.chatMetadata } : 'no_connection',
        });
        await script.initialize();
        expect(script.getBiasStrings('', 'normal')).toEqual({ messageBias: '', promptBias: 'Fallback Aria', isUserPromptBias: true });
        f.state.context.powerUser.user_prompt_bias = 'New outside this realm';
        expect(script.getBiasStrings('', 'normal')).toEqual({ messageBias: '', promptBias: 'Fallback Aria', isUserPromptBias: true });
        expect(script.getBiasStrings('{{bias "{{incvar::bias_seen}} {{char}}"}}', 'normal')).toEqual({ messageBias: ' 1 Aria', promptBias: ' 2 Aria', isUserPromptBias: false });
        await f.bridge.flush();
        expect(f.state.chat.variables.bias_seen).toBe(2);
        expect(f.commits().map(call => call.args)).toEqual([{ scope: 'chat', expectedRevision: 'chat:0', variables: { count: 2, bias_seen: 2 } }]);
        expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test.each([true, false])('engine=%s group depth notes use member-name overrides and retain ordered macro effects in the owning frame', async experimental => {
        const macroName = `group_depth_owner_${experimental}`;
        const f = fixture({ experimental, groupId: 'team', selected: false, cardFields: {
            data: { extensions: { depth_prompt: { prompt: ` {{char}}/{{user}} {{incvar::group_depth}}\r\n\nrow{{${macroName}}} ` } } },
        }, additionalCharacters: [{ avatar: 'Bea.png', name: 'Bea', data: { extensions: { depth_prompt: { prompt: ' {{char}} {{incvar::group_depth}} ', depth: 0, role: 'assistant' } } } }] });
        await f.bridge.initialize();
        const { cleanup } = await browserCleanup(f);
        let active = true, retireOnMacro = false;
        const window = { document: { documentElement: {} } }; window.parent = window; window.document.defaultView = window;
        const modules = compatibilityImplementation.installExtensionCompatibility(window, {
            sourceGroups: true, isSourceGroupActive: () => active, getContext: () => f.context,
            unsupported: feature => { throw Error(feature); }, baseChatReplace: cleanup.baseChatReplace,
            request: async operation => operation === 'groups.snapshot' ? [{ id: 'team', members: ['Aria.png', 'Bea.png', 'Aria.png', 'missing.png'], disabled_members: ['Aria.png'], generation_mode: 1 }] : { tags: [], tagMap: {}, connectionProfiles: [] },
        });
        await modules['/scripts/slash-commands/SlashCommandCommonEnumsProvider.js'].initialize();
        const group = modules['/scripts/group-chats.js'];
        f.bridge.MacrosParser.registerMacro(macroName, () => { if (retireOnMacro) active = false; return ''; });
        try {
            expect(group.getGroupDepthPrompts('team', 0)).toEqual([
                { text: 'Aria/读者🙂 1\n\nrow', depth: 4, role: 'system' },
                { text: 'Bea 2', depth: 0, role: 'assistant' },
                { text: 'Aria/读者🙂 3\n\nrow', depth: 4, role: 'system' },
            ]);
            expect(f.commits()).toEqual([]);
            await f.bridge.flush();
            expect(f.state.chat.variables).toEqual({ count: 2, group_depth: 3 });
            expect(f.commits().map(call => call.args)).toEqual([{ scope: 'chat', expectedRevision: 'chat:0', variables: { count: 2, group_depth: 3 } }]);
            retireOnMacro = true;
            expect(() => group.getGroupDepthPrompts('team', 0)).toThrow('approved owning browser catalog');
            expect(f.bridge.getVariables('chat')).toEqual({ count: 2, group_depth: 4 });
            expect(JSON.stringify(f.context)).toBe(f.before);
        } finally { f.bridge.MacrosParser.unregisterMacro(macroName); }
    });
    test.each([true, false])('engine=%s group lazy card fields use APPEND rules and flush macro effects only from field reads', async experimental => {
        const f = fixture({ experimental, selected: false, groupId: 'team', metadata: { scenario: ' {{incvar::scenario_override}} ' }, configuration: { groups: [{
            id: 'team', name: 'Selected group', generation_mode: 1, members: ['Aria.png', 'Bea.png'], disabled_members: ['Bea.png'],
            generation_mode_join_prefix: '<FIELDNAME>: ', generation_mode_join_suffix: ' | ',
        }] }, cardFields: { description: 'Aria {{incvar::description}}' }, additionalCharacters: [{
            avatar: 'Bea.png', name: 'Bea', description: 'Bea description', personality: 'Bea personality', scenario: 'Bea scenario', mes_example: 'Bea examples',
        }] });
        await f.bridge.initialize();
        const { cleanup } = await browserCleanup(f);
        let active = true;
        const window = { document: { documentElement: {} } }; window.parent = window; window.document.defaultView = window;
        const modules = compatibilityImplementation.installExtensionCompatibility(window, {
            sourceGroups: true, isSourceGroupActive: () => active, getContext: () => f.context,
            getGroupCharacterCardsLazy: f.bridge.getGroupCharacterCardsLazy, unsupported: feature => { throw Error(feature); }, baseChatReplace: cleanup.baseChatReplace,
            request: async operation => operation === 'groups.snapshot' ? f.state.context.groups : { tags: [], tagMap: {}, connectionProfiles: [] },
        });
        await modules['/scripts/slash-commands/SlashCommandCommonEnumsProvider.js'].initialize();
        const group = modules['/scripts/group-chats.js'];
        try {
            const lazy = group.getGroupCharacterCardsLazy('team', 0);
            expect(f.bridge.getVariables('chat')).toEqual({ count: 2 });
            expect(f.commits()).toEqual([]);
            expect(lazy.description).toBe('Description: Aria 1 | ');
            await Promise.resolve();
            expect(lazy.description).toBe('Description: Aria 1 | ');
            expect(lazy.scenario).toBe('1');
            expect(group.getGroupCharacterCardsLazy('other', 0)).toBeNull();
            expect(f.commits().map(call => call.args)).toEqual([{ scope: 'chat', expectedRevision: 'chat:0', variables: { count: 2, description: 1 } }]);
            await f.bridge.flush();
            expect(f.state.chat.variables).toEqual({ count: 2, description: 1, scenario_override: 1 });
            expect(group.getGroupCharacterCardsLazy('team', 1).description).toBe('Description: Aria 2 | \nDescription: Bea description | ');
            expect(group.getGroupCharacterCardsLazy('team', undefined).description).toBe('Description: Aria 3 | ');
            expect(JSON.stringify(f.context)).toBe(f.before);
            active = false;
            expect(() => lazy.description).toThrow('approved owning browser catalog');
            expect(() => lazy.personality).toThrow('approved owning browser catalog');
        } finally { await f.bridge.flush(); }
    });

    test.each([true, false].flatMap(engine => [0, 1, 2].map(mode => [engine, mode])))('engine=%s direct group cards preserve source mode=%s, strict disabled IDs, duplicate slots and field order', async (experimental, mode) => {
        const f = fixture({ experimental, selected: false, groupId: 'current', configuration: { groups: [{ id: 'current', name: 'Current', generation_mode: 0, members: ['Bea.png'], disabled_members: [] }] }, metadata: { scenario: '', mes_example: '' }, cardFields: {
            description: '{{char}}/{{group}} {{incvar::seen}}', personality: '{{incvar::seen}}Kind', scenario: '{{incvar::seen}}Scene', mes_example: '{{incvar::seen}}Example',
        }, additionalCharacters: [{ name: 'Bea', avatar: 'Bea.png', description: 'Bea' }] });
        await f.bridge.initialize();
        const groups = [{ id: 'team', name: 'Team', generation_mode: mode, members: ['Aria.png', 'missing.png', 'Bea.png', 'Aria.png'], disabled_members: ['Bea.png'] },
            { id: 'empty', name: 'Empty', generation_mode: 1, members: [], disabled_members: [] }];
        const window = { document: { documentElement: {} } }; window.parent = window; window.document.defaultView = window;
        let active = true;
        const modules = compatibilityImplementation.installExtensionCompatibility(window, {
            sourceGroups: true, isSourceGroupActive: () => active, getContext: () => f.context,
            getGroupCharacterCardsLazy: f.bridge.getGroupCharacterCardsLazy, unsupported: feature => { throw Error(feature); },
            request: async operation => operation === 'groups.snapshot' ? groups : { tags: [], tagMap: {}, connectionProfiles: [] },
        });
        await modules['/scripts/slash-commands/SlashCommandCommonEnumsProvider.js'].initialize();
        const api = modules['/scripts/group-chats.js'];
        expect(api.getGroupCharacterCards('missing')).toBeNull();
        expect(api.getGroupCharacterCards('empty')).toBeNull();
        expect(api.getGroupCharacterCards(1)).toBeNull();
        if (mode === 0) {
            expect(api.getGroupCharacterCardsLazy('team', 0)).toBeNull();
            expect(api.getGroupCharacterCards('team', 0)).toBeNull();
            expect(f.bridge.getVariables('chat')).toEqual({ count: 2 });
        } else {
            const cards = api.getGroupCharacterCards('team', '1');
            expect(cards).toEqual({
                description: ['Aria/Bea 1', ...(mode === 2 ? ['Bea'] : []), 'Aria/Bea 2'].join('\n'),
                personality: '3Kind\n4Kind', scenario: '5Scene\n6Scene', mesExamples: '<START>\n7Example\n<START>\n8Example',
            });
            expect(Object.getOwnPropertyDescriptor(cards, 'description').get).toBeUndefined();
            expect(api.getGroupCharacterCardsLazy('team', 1).description).toBe('Aria/Bea 9\nBea\nAria/Bea 10');
            await f.bridge.flush();
            expect(f.state.chat.variables).toEqual({ count: 2, seen: 10 });
        }
        await f.bridge.flush();
        expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test.each([true, false])('engine=%s lazy group card results are rejected when a field macro retires the browser owner', async experimental => {
        const macro = `retire_group_cards_${experimental}`;
        const f = fixture({ experimental });
        await f.bridge.initialize();
        let active = true;
        const window = { document: { documentElement: {} } }; window.parent = window; window.document.defaultView = window;
        const modules = compatibilityImplementation.installExtensionCompatibility(window, {
            sourceGroups: true, isSourceGroupActive: () => active, getContext: () => f.context,
            getGroupCharacterCardsLazy: f.bridge.getGroupCharacterCardsLazy, unsupported: feature => { throw Error(feature); },
            request: async operation => operation === 'groups.snapshot' ? [{ id: 'team', name: 'Team', generation_mode: 1, members: ['Aria.png'], disabled_members: [], generation_mode_join_prefix: `{{${macro}}}` }] : { tags: [], tagMap: {}, connectionProfiles: [] },
        });
        await modules['/scripts/slash-commands/SlashCommandCommonEnumsProvider.js'].initialize();
        f.bridge.MacrosParser.registerMacro(macro, () => { active = false; return ''; });
        try {
            const lazy = modules['/scripts/group-chats.js'].getGroupCharacterCardsLazy('team');
            await Promise.resolve();
            expect(() => lazy.description).toThrow('approved owning browser catalog');
            expect(() => lazy.personality).toThrow('approved owning browser catalog');
            await f.bridge.flush();
            expect(f.commits()).toEqual([]);
        } finally { f.bridge.MacrosParser.unregisterMacro(macro); }
    });

    test.each([true, false].flatMap(experimental => [true, false].map(collapse => [experimental, collapse])))('engine=%s card preprocessing substitutes before collapse=%s without recursively replacing card fields', async (experimental, collapse) => {
        const f = fixture({ experimental }); await f.bridge.initialize();
        const cleanup = installExtensionCleanup({}, {
            browserMacros: f.bridge, unsupported: feature => { throw Error(feature); },
            request: async () => ({ collapse_newlines: collapse }),
        });
        await cleanup.initialize();
        const result = cleanup.baseChatReplace('  {{user}}/<BOT>/{{description}} {{incvar::count}}\r\n\nrow\r\n\r\nend\r  ', 'Override user', 'Override character');
        expect(result).toBe(`  Override user/Override character/${experimental ? '' : '{{description}}'} 3\n${collapse ? '' : '\n'}row\n\nend  `);
        expect(cleanup.baseChatReplace('{{user}}/{{char}}', '', '')).toBe('/');
        expect(cleanup.baseChatReplace('{{user}}/{{char}}')).toBe('读者🙂/Aria');
        await f.bridge.flush();
        expect(f.commits().map(call => call.args)).toEqual([{ scope: 'chat', expectedRevision: 'chat:0', variables: { count: 3 } }]);
        expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test.each([true, false])('engine=%s eager card fields preserve source order, overrides and greeting effects', async experimental => {
        const f = fixture({ experimental, getPersonaDescription: () => ' {{incvar::seen}}Persona {{user}} ', cardFields: {
            description: ' {{incvar::seen}}Description {{char}}\r\n\n\nline ', personality: ' {{incvar::seen}}Kind ',
            scenario: 'Unused scenario {{incvar::unused}}', mes_example: 'Unused examples {{incvar::unused}}',
            first_mes: ' {{incvar::seen}}First {{user}} ', data: {
                system_prompt: 'Unused system {{incvar::unused}}', post_history_instructions: ' {{incvar::seen}}PHI ',
                character_version: 'version {{incvar::unexpanded}}', creator_notes: ' {{incvar::seen}}Notes ',
                extensions: { depth_prompt: { prompt: ' {{incvar::seen}}Depth ' } },
                alternate_greetings: [' {{incvar::seen}}Alternate {{char}} ', undefined],
            },
        }, metadata: {
            system_prompt: ' {{incvar::seen}}System {{user}} ', scenario: ' {{incvar::seen}}Scenario {{char}} ',
            mes_example: ' {{incvar::seen}}Examples {{user}} ',
        } });
        const script = await browserScript(f, { collapse_newlines: true });
        expect(script.getCharacterCardFields()).toEqual({
            system: '1System 读者🙂', mesExamples: '2Examples 读者🙂', description: '3Description Aria\nline', personality: '4Kind',
            persona: '5Persona 读者🙂', scenario: '6Scenario Aria', jailbreak: '7PHI', version: 'version {{incvar::unexpanded}}',
            charDepthPrompt: '8Depth', creatorNotes: '9Notes', firstMessage: '10First 读者🙂', alternateGreetings: ['11Alternate Aria', undefined],
        });
        expect(f.bridge.getVariables('chat')).toEqual({ count: 2, seen: 11 });
        expect(f.commits()).toEqual([]);
        const second = script.getCharacterCardFields();
        expect(second.firstMessage).toBe('21First 读者🙂');
        expect(second.alternateGreetings).toEqual(['22Alternate Aria', undefined]);
        await f.bridge.flush();
        expect(f.commits().map(call => call.args)).toEqual([{ scope: 'chat', expectedRevision: 'chat:0', variables: { count: 2, seen: 22 } }]);
        expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test.each([true, false])('engine=%s lazy fields defer effects, cache values and read the live Persona on first access', async experimental => {
        let persona = 'Original';
        const f = fixture({ experimental, getPersonaDescription: () => persona, cardFields: {
            description: ' {{incvar::count}}Description {{user}} ', first_mes: '{{incvar::untouched}}',
            data: { alternate_greetings: [' {{incvar::count}}Alternate '] },
        } });
        const script = await browserScript(f), lazy = script.getCharacterCardFieldsLazy();
        expect(f.bridge.getVariables('chat')).toEqual({ count: 2 });
        expect(lazy.description).toBe('3Description 读者🙂');
        expect(lazy.description).toBe('3Description 读者🙂');
        persona = ' {{incvar::count}}Updated {{char}} ';
        expect(lazy.persona).toBe('4Updated Aria');
        persona = 'Newer Persona';
        expect(lazy.persona).toBe('4Updated Aria');
        expect(lazy.alternateGreetings).toEqual(['5Alternate']);
        expect(lazy.alternateGreetings).toBe(lazy.alternateGreetings);
        expect(script.getCharacterCardFieldsLazy().persona).toBe('Newer Persona');
        expect(f.bridge.getVariables('chat')).toEqual({ count: 5 });
        await f.bridge.flush();
        expect(f.state.chat.variables).toEqual({ count: 5 });
        expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test.each([true, false].flatMap(experimental => [true, false].map(prefer => [experimental, prefer])))('engine=%s card preferences=%s retain source fallbacks and explicit chid without rebinding macro names', async (experimental, prefer) => {
        const f = fixture({ experimental, metadata: { scenario: '', mes_example: '', system_prompt: '' }, additionalCharacters: [{
            name: 'Other', description: ' Other {{char}} ', scenario: ' Other scene {{user}} ', mes_example: ' <START>\n{{char}}: Other ',
            data: { system_prompt: '{{incvar::preferred}}System', post_history_instructions: '{{incvar::preferred}}PHI' },
        }] });
        Object.assign(f.state.context.powerUser, { prefer_character_prompt: prefer, prefer_character_jailbreak: prefer });
        const script = await browserScript(f), fields = script.getCharacterCardFields({ chid: 1 });
        expect(fields).toEqual({
            system: prefer ? '1System' : '', mesExamples: '<START>\nAria: Other', description: 'Other Aria', personality: undefined,
            persona: 'Snapshot for 读者🙂', scenario: 'Other scene 读者🙂', jailbreak: prefer ? '2PHI' : '', version: '',
            charDepthPrompt: undefined, creatorNotes: undefined, firstMessage: '', alternateGreetings: [],
        });
        expect(f.bridge.getVariables('chat')).toEqual(prefer ? { count: 2, preferred: 2 } : { count: 2 });
        await f.bridge.flush();
        expect(f.state.chat.variables).toEqual(prefer ? { count: 2, preferred: 2 } : { count: 2 });
    });

    test.each([true, false])('engine=%s missing selection or chid still returns the Persona without manufacturing a card', async experimental => {
        const f = fixture({ experimental, selected: false, chat: false });
        const script = await browserScript(f);
        const empty = { system: '', mesExamples: '', description: '', personality: '', persona: 'Snapshot for 读者🙂', scenario: '', jailbreak: '', version: '', charDepthPrompt: '', creatorNotes: '', firstMessage: '', alternateGreetings: [] };
        expect(script.getCharacterCardFields()).toEqual(empty);
        expect(script.getCharacterCardFields({ chid: 900 })).toEqual(empty);
        expect(script.getCharacterCardFields({ chid: 0 }).description).toBe('Card for 读者🙂');
        await f.bridge.flush();
        expect(f.commits()).toEqual([]);
    });

    test.each([true, false].flatMap(experimental => [0, 1, 2].map(mode => [experimental, mode])))('engine=%s group mode=%s distinguishes idle, explicit chid, disabled speakers and member name overrides', async (experimental, mode) => {
        const groupId = 'group-fields';
        const f = fixture({ experimental, selected: false, groupId, metadata: { scenario: '', mes_example: '' }, cardFields: {
            description: ' A {{char}}/<BOT>/{{user}} ', scenario: ' A scene {{char}} ', mes_example: ' {{char}}: A ',
        }, additionalCharacters: [
            { name: 'Bob', avatar: 'Bob.png', description: ' B {{char}}/<BOT>/{{user}} ', scenario: ' B scene {{char}} ', mes_example: ' <START>\n{{char}}: B ' },
            { name: 'Muted', avatar: 'Muted.png', description: ' M {{char}} ', scenario: ' M scene {{char}} ', mes_example: ' {{char}}: M ' },
        ], configuration: { groups: [{ id: groupId, name: 'Fields', members: ['Bob.png', 'missing.png', 'Aria.png', 'Muted.png'], disabled_members: ['Muted.png'], generation_mode: mode, generation_mode_join_prefix: ' <fIeLdNaMe> {{char}}: ', generation_mode_join_suffix: ' /<FIELDNAME> ' }] } });
        const script = await browserScript(f);
        f.bindScript(script);
        expect(script.getCharacterCardFields()).toEqual({ system: '', mesExamples: '', description: '', personality: '', persona: 'Snapshot for 读者🙂', scenario: '', jailbreak: '', version: '', charDepthPrompt: '', creatorNotes: '', firstMessage: '', alternateGreetings: [] });
        expect(script.getCharacterCardFields({ chid: 900 }).description).toBe('');
        const explicit = script.getCharacterCardFields({ chid: 0 });
        const descriptions = [' Description Bob: B Bob/Bob/读者🙂 /Description ', ' Description Aria: A Aria/Aria/读者🙂 /Description '];
        const examples = [' Example Messages Bob: <START>\nBob: B /Example Messages ', ' Example Messages Aria: <START>\nAria: A /Example Messages '];
        if (mode === 2) { descriptions.push(' Description Muted: M Muted /Description '); examples.push(' Example Messages Muted: <START>\nMuted: M /Example Messages '); }
        expect(explicit.description).toBe(mode === 0 ? 'A //读者🙂' : descriptions.join('\n'));
        expect(explicit.mesExamples).toBe(mode === 0 ? ': A' : examples.join('\n'));
        const muted = script.getCharacterCardFields({ chid: 2 });
        expect(muted.description).toBe(mode === 0 ? 'M ' : [...descriptions.slice(0, 2), ' Description Muted: M Muted /Description '].join('\n'));
        script.setGroupCharacter(1);
        expect(script.getCharacterCardFields().description).toBe(mode === 0 ? 'B Bob/Bob/读者🙂' : descriptions.join('\n'));
        script.setGroupCharacter(undefined);
        expect(script.getCharacterCardFields().description).toBe('');
        await f.bridge.flush();
        expect(f.commits()).toEqual([]);
        expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test.each([true, false])('engine=%s retained group lazy fields bind selection and overrides at construction but expand names and Persona on first read', async experimental => {
        let persona = 'Before';
        const f = fixture({ experimental, selected: false, groupId: 'lazy-group', getPersonaDescription: () => persona, cardFields: {
            description: '{{incvar::seen}}A {{char}}', first_mes: '{{incvar::seen}}First {{char}}',
            data: { system_prompt: 'Card system', alternate_greetings: ['{{incvar::seen}}Alt {{char}}'] },
        }, additionalCharacters: [{ name: 'Bob', avatar: 'Bob.png', description: '{{incvar::seen}}B {{char}}', first_mes: 'Bob first' }],
        metadata: { scenario: ' {{incvar::seen}}Old scene {{char}} ', mes_example: ' {{incvar::seen}}Old examples {{char}} ' },
        configuration: { groups: [{ id: 'lazy-group', name: 'Lazy', members: ['Aria.png', 'Bob.png'], disabled_members: ['Bob.png'], generation_mode: 1 }] } });
        const script = await browserScript(f); f.bindScript(script);
        const idle = script.getCharacterCardFieldsLazy();
        script.setGroupCharacter(0);
        const lazy = script.getCharacterCardFieldsLazy();
        expect(f.bridge.getVariables('chat')).toEqual({ count: 2 });
        script.setGroupCharacter(1);
        script.updateChatMetadata({ scenario: 'New scene', mes_example: 'New examples', system_prompt: '{{incvar::seen}}New system {{char}}' });
        expect(idle.description).toBe('');
        expect(lazy.description).toBe('1A Aria');
        expect(lazy.description).toBe('1A Aria');
        expect(lazy.firstMessage).toBe('2First Bob');
        expect(lazy.scenario).toBe('3Old scene Bob');
        expect(lazy.mesExamples).toBe('4Old examples Bob');
        expect(lazy.system).toBe('5New system Bob');
        persona = '{{incvar::seen}}New Persona {{char}}';
        expect(lazy.persona).toBe('6New Persona Bob');
        persona = 'Later';
        expect(lazy.persona).toBe('6New Persona Bob');
        expect(lazy.alternateGreetings).toEqual(['7Alt Bob']);
        expect(lazy.alternateGreetings).toBe(lazy.alternateGreetings);
        const fresh = script.getCharacterCardFieldsLazy();
        expect(fresh.description).toBe('8A Aria\n9B Bob');
        expect(fresh.scenario).toBe('New scene');
        script.setGroupCharacter(undefined);
        expect(lazy.description).toBe('1A Aria');
        expect(f.bridge.getVariables('chat')).toEqual({ count: 2, seen: 9 });
        await f.bridge.flush();
        expect(f.state.chat.variables).toEqual({ count: 2, seen: 9 });
        expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test.each([true, false])('engine=%s eager group fields expand prefixes then suffixes then values in source field order', async experimental => {
        const f = fixture({ experimental, groupId: 'ordered-group', getPersonaDescription: () => '{{incvar::seen}}Persona', metadata: { scenario: '', mes_example: '' }, cardFields: {
            description: '{{incvar::seen}}Description', personality: '{{incvar::seen}}Personality', scenario: '{{incvar::seen}}Scenario', mes_example: '{{incvar::seen}}Example',
            first_mes: '{{incvar::seen}}First', data: { system_prompt: '{{incvar::seen}}System', post_history_instructions: '{{incvar::seen}}PHI', character_version: '{{incvar::raw}}', extensions: { depth_prompt: { prompt: '{{incvar::seen}}Depth' } }, creator_notes: '{{incvar::seen}}Notes', alternate_greetings: ['{{incvar::seen}}Alt'] },
        }, additionalCharacters: [{ name: 'Empty', avatar: 'empty.png', description: ' \t ' }], configuration: { groups: [{ id: 'ordered-group', name: 'Ordered', members: ['empty.png', 'Aria.png'], disabled_members: [], generation_mode: 1, generation_mode_join_prefix: '{{incvar::seen}}<FIELDNAME>[', generation_mode_join_suffix: ']{{incvar::seen}}' }] } });
        const script = await browserScript(f);
        expect(script.getCharacterCardFields()).toEqual({ system: '1System', mesExamples: '2Example Messages[<START>\n4Example]3', description: '5Description[7Description]6', personality: '8Personality[10Personality]9', persona: '11Persona', scenario: '12Scenario[14Scenario]13', jailbreak: '15PHI', version: '{{incvar::raw}}', charDepthPrompt: '16Depth', creatorNotes: '17Notes', firstMessage: '18First', alternateGreetings: ['19Alt'] });
        expect(f.bridge.getVariables('chat')).toEqual({ count: 2, seen: 19 });
        await f.bridge.flush();
        expect(f.commits().map(call => call.args)).toEqual([{ scope: 'chat', expectedRevision: 'chat:0', variables: { count: 2, seen: 19 } }]);
    });

    test.each([true, false])('engine=%s group metadata overrides fall back only after empty expansion and do not add joins or example headings', async experimental => {
        const f = fixture({ experimental, groupId: 'metadata-group', cardFields: { scenario: ' Card {{char}} ', mes_example: ' {{char}}: Card ' }, metadata: { scenario: '{{setvar::override_seen::yes}}', mes_example: ' Plain {{char}} ' }, configuration: { groups: [{ id: 'metadata-group', name: 'Metadata', members: ['Aria.png'], disabled_members: [], generation_mode: 1, generation_mode_join_prefix: '<FIELDNAME>[', generation_mode_join_suffix: ']' }] } });
        const script = await browserScript(f), lazy = script.getCharacterCardFieldsLazy();
        expect(lazy.scenario).toBe('Scenario[Card Aria]');
        expect(lazy.mesExamples).toBe('Plain Aria');
        expect(lazy.scenario).toBe('Scenario[Card Aria]');
        await f.bridge.flush();
        expect(f.state.chat.variables).toEqual({ count: 2, override_seen: 'yes' });
        f.bindScript(script);
        script.updateChatMetadata({ scenario: 'Updated {{char}}', mes_example: 'Updated examples {{char}}', system_prompt: 'Updated prompt {{char}}' });
        expect(f.bridge.substituteParams('{{scenario}}|{{mesExamplesRaw}}|{{charPrompt}}')).toBe('Updated Aria|Updated examples Aria|Updated prompt Aria');
    });

    test('fences new and retained field reads after a failed variable commit', async () => {
        const f = fixture({ cardFields: { description: '{{incvar::count}}' }, onCommit: () => { throw Error('Owner lost'); } });
        const script = await browserScript(f), retained = script.getCharacterCardFieldsLazy();
        expect(retained.description).toBe('3');
        await expect(f.bridge.flush()).rejects.toThrow();
        expect(() => script.getCharacterCardFieldsLazy()).toThrow();
        expect(() => script.getCharacterCardFields()).toThrow();
        expect(() => retained.description).toThrow();
        expect(f.state.chat.variables).toEqual({ count: 2 });
    });

    test.each([true, false].flatMap(experimental => [['openai', false], ['kobold', false], ['kobold', true]].map(([mainApi, instruct]) => [experimental, mainApi, instruct])))('engine=%s example separator expands once for API=%s instruct=%s without expanding example bodies', async (experimental, mainApi, instruct) => {
        const f = fixture({ experimental }); await f.bridge.initialize();
        const cleanup = installExtensionCleanup({}, {
            browserMacros: f.bridge, unsupported: feature => { throw Error(feature); }, reasoning: { getMainApi: () => mainApi },
            request: async () => ({ mainApi, exampleSeparator: '{{incvar::example_seen}} {{char}} {{description}}' }),
        });
        await cleanup.initialize();
        for (const empty of ['', '<START>']) expect(cleanup.parseMesExamples(empty, instruct)).toEqual([]);
        const heading = mainApi === 'openai' || instruct ? '<START>\n' : '1 Aria Card for 读者🙂\n';
        expect(cleanup.parseMesExamples('<START>{{incvar::body_seen}} <USER><start>second', instruct)).toEqual([`${heading}{{incvar::body_seen}} <USER>\n`, `${heading}second\n`]);
        expect(cleanup.parseMesExamples('next', instruct)).toEqual([`${mainApi === 'openai' || instruct ? '<START>\n' : '2 Aria Card for 读者🙂\n'}next\n`]);
        await f.bridge.flush();
        expect(f.commits().map(call => call.args)).toEqual([{ scope: 'chat', expectedRevision: 'chat:0', variables: { count: 2, example_seen: 2 } }]);
        expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test.each([true, false])('engine=%s browser cleanup expands configured bias before default stops, preserving suppression and cached-stop branches', async experimental => {
        const f = fixture({ experimental });
        f.state.context.powerUser.user_prompt_bias = '{{incvar::cleanup_seen}} {{char}} ';
        await f.bridge.initialize();
        const { cleanup, calls } = await browserCleanup(f, { customStoppingStrings: '["{{incvar::cleanup_seen}}STOP", "", 42, "{{user}}"]' });
        expect(cleanup.cleanUpMessage({ getMessage: 'reply 2ST' })).toBe('1 Aria reply');
        expect(calls[0]).toEqual(['1 Aria reply ', 2]);
        expect(cleanup.cleanUpMessage({ getMessage: '', stoppingStrings: null })).toBe('');
        expect(cleanup.cleanUpMessage({ getMessage: 'cached 2ST', includeUserPromptBias: false, stoppingStrings: [] })).toBe('cached 2ST');
        expect(cleanup.cleanUpMessage({ getMessage: 'tail 3ST', isContinue: true })).toBe('tail');
        expect(cleanup.cleanUpMessage({ getMessage: '  draft  ', isImpersonate: true, stoppingStrings: [] })).toBe('draft');
        expect(calls.at(-1)).toEqual(['  draft  ', 1]);
        expect(cleanup.cleanUpMessage('legacy', false, false, false, [])).toBe('legacy');
        await f.bridge.flush();
        expect(f.state.chat.variables).toEqual({ count: 2, cleanup_seen: 3 });
        expect(f.commits().map(call => call.args)).toEqual([{ scope: 'chat', expectedRevision: 'chat:0', variables: { count: 2, cleanup_seen: 3 } }]);
        expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test.each([true, false])('engine=%s browser cleanup strips canonical wrong names and escaped character prefixes in source order', async experimental => {
        const user = 'U[+🙂', character = 'C(.*)';
        const f = fixture({ experimental, userName: user, characterName: character }); await f.bridge.initialize();
        const { cleanup } = await browserCleanup(f, { allow_name1_display: false, allow_name2_display: false });
        for (const [getMessage, options, expected] of [
            [`${user}: wrong`, {}, ''], [`kept\n${user}: wrong`, {}, 'kept'],
            [`${character}: first\n${character}: second`, {}, 'first\nsecond'], ['Cxxxx: literal', {}, 'Cxxxx: literal'],
            [` ${user}: not at zero`, {}, ` ${user}: not at zero`],
            [`${user}: allowed`, { trimWrongNames: false }, `${user}: allowed`],
            [`${character}: stripped`, { trimNames: false }, 'stripped'],
            [`${character}: wrong`, { isImpersonate: true }, ''],
            [`${user}:  draft  `, { isImpersonate: true }, 'draft'],
            [`${user}:  draft  `, { isImpersonate: true, trimNames: false }, `${user}:  draft`],
            [`${character}: draft`, { isImpersonate: true, trimWrongNames: false }, 'draft'],
        ]) expect(cleanup.cleanUpMessage({ getMessage, ...options })).toBe(expected);
        const { cleanup: displayed } = await browserCleanup(f);
        expect(displayed.cleanUpMessage({ getMessage: `${character}: first\n${user}: kept` })).toBe(`${character}: first\n${user}: kept`);
        await f.bridge.flush();
        expect(f.commits()).toEqual([]); expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test.each(['', 'invalid JSON', '{}', '["",false,42]'])('browser cleanup retains source empty/invalid custom-stop setting %p without evaluating macros', async customStoppingStrings => {
        const f = fixture(); await f.bridge.initialize();
        const { cleanup } = await browserCleanup(f, { customStoppingStrings });
        expect(cleanup.cleanUpMessage({ getMessage: 'reply STOP' })).toBe('reply STOP');
        await f.bridge.flush(); expect(f.commits()).toEqual([]);
    });

    test('browser cleanup keeps disabled stop macros literal, defaults missing stop settings, rejects failed macro contexts, and cleans group replies', async () => {
        const f = fixture(); await f.bridge.initialize();
        const { cleanup } = await browserCleanup(f, { customStoppingStrings: '["{{incvar::never}}STOP"]', customStoppingStringsMacro: false });
        expect(cleanup.cleanUpMessage({ getMessage: 'reply {{incvar::never}}ST' })).toBe('reply');
        const { cleanup: missing } = await browserCleanup(f, {}, { request: async () => ({ mainApi: 'openai', allow_name1_display: true, allow_name2_display: true }) });
        expect(missing.getCustomStoppingStrings()).toEqual([]);
        expect(missing.cleanUpMessage({ getMessage: 'reply' })).toBe('reply');
        const { cleanup: group, calls } = await browserCleanup(f, {}, { getContext: () => ({ ...f.context, groupId: 'group' }) });
        expect(group.cleanUpMessage({ getMessage: 'reply' })).toBe('reply'); expect(calls).toEqual([['reply', 2]]);
        await f.bridge.flush(); expect(f.commits()).toEqual([]);
        const failed = fixture(); failed.state.context.powerUser.user_prompt_bias = 42;
        await expect(failed.bridge.initialize()).rejects.toThrow('failed closed');
        const { cleanup: fenced } = await browserCleanup(failed);
        expect(() => fenced.cleanUpMessage({ getMessage: 'reply' })).toThrow('failed closed');
    });

    test.each([true, false])('engine=%s browser stop exports preserve order, fresh copies, limits and literal deduplicated ephemeral entries', async experimental => {
        const f = fixture({ experimental }); await f.bridge.initialize();
        const { cleanup } = await browserCleanup(f, { customStoppingStrings: '["{{incvar::stop_count}}STOP","",42,"{{getvar::absent}}","same","same"]' });
        cleanup.addEphemeralStoppingString('same'); cleanup.addEphemeralStoppingString('same');
        cleanup.addEphemeralStoppingString('{{incvar::must_stay_literal}}'); cleanup.addEphemeralStoppingString('');
        expect(cleanup.getCustomStoppingStrings(1)).toEqual(['1STOP']);
        const all = cleanup.getCustomStoppingStrings(0);
        expect(all).toEqual(['2STOP', '', 'same', 'same', 'same', '{{incvar::must_stay_literal}}', '']);
        all.splice(0); expect(cleanup.getEphemeralStoppingStrings()).toEqual(['same', '{{incvar::must_stay_literal}}', '']);
        expect(cleanup.getCustomStoppingStrings(-1)[0]).toBe('3STOP');
        expect(cleanup.getCustomStoppingStrings(1.9)).toEqual(['4STOP']);
        expect(cleanup.getStoppingStrings(true, true)).toEqual(['5STOP', '', 'same', 'same', 'same', '{{incvar::must_stay_literal}}', '']);
        expect(() => cleanup.getStoppingStrings(false, false, 'unknown')).toThrow('unknown source API');
        cleanup.flushEphemeralStoppingStrings(); cleanup.flushEphemeralStoppingStrings();
        expect(cleanup.getEphemeralStoppingStrings()).toEqual([]);
        expect(cleanup.getCustomStoppingStrings()).toEqual(['6STOP', '', 'same', 'same']);
        await f.bridge.flush(); expect(f.state.chat.variables).toEqual({ count: 2, stop_count: 6 });
    });
    test.each([false, true])('text source names, continuation, group and instruct stops use the existing browser context (singleLine=%s)', async single_line => {
        const f = fixture({ groupId: 'team', additionalCharacters: [{ name: 'Bea', avatar: 'Bea.png' }] }); await f.bridge.initialize();
        const power = {
            single_line, context: { names_as_stop_strings: true, use_stop_strings: true, chat_start: '{{char}} starts', example_separator: '{{user}} example' },
            instruct: { enabled: true, wrap: true, macro: true, sequences_as_stop_strings: true, stop_sequence: 'STOP\nSTOP', input_sequence: '<{{name}}>', output_sequence: '<{{name}}>', first_output_sequence: '<FIRST>', last_output_sequence: '<LAST>', system_sequence: '<{{name}}>', last_system_sequence: '<SYSTEM-LAST>' },
        };
        const context = { ...f.context, groups: [{ id: 'team', members: ['Aria.png', 'Bea.png'] }] };
        Object.defineProperty(context, 'powerUserSettings', { get() { throw Error('Private settings must not be read during cleanup'); } });
        const { cleanup } = await browserCleanup(f, { mainApi: 'kobold', ...power, customStoppingStrings: '["CUSTOM","CUSTOM",""]' }, {
            getContext: () => context, reasoning: { getMainApi: () => 'kobold' },
        });
        cleanup.addEphemeralStoppingString('EPHEMERAL');
        const names = ['\n读者🙂:', '\nBea:'];
        const sequences = ['\nSTOP', '\n<读者🙂>', '\n<Aria>', '\n<FIRST>', '\n<LAST>', '\n<System>', '\n<SYSTEM-LAST>', '\nAria starts', '\n读者🙂 example', 'CUSTOM', 'EPHEMERAL'];
        expect(cleanup.getStoppingStrings(false, false)).toEqual([...(single_line ? ['\n'] : []), ...names, ...sequences]);
        expect(cleanup.getStoppingStrings(false, true)).toEqual([...(single_line ? ['\n'] : []), names[0], '\nAria:', names[1], ...sequences]);
        expect(cleanup.getStoppingStrings(true, false)).toEqual([...(single_line ? ['\n'] : []), '\nAria:', ...names, ...sequences]);
        expect(cleanup.cleanUpMessage({ getMessage: 'Ordinary output\n读者🙂:' })).toBe('Ordinary output');
        expect(cleanup.cleanUpMessage({ getMessage: 'Continued output\nAria:', isContinue: true })).toBe('Continued output');
        await f.bridge.flush(); expect(f.commits()).toEqual([]);
    });
    test('native text stopping hook needs no browser transcript and shares bounded ephemeral stops once', async () => {
        const f = fixture(); await f.bridge.initialize(); const observed = [];
        const { cleanup } = await browserCleanup(f, { mainApi: 'textgenerationwebui', instruct: { enabled: false } }, {
            getContext: () => ({ name1: 'User', name2: 'Aria' }), reasoning: { getMainApi: () => 'textgenerationwebui' },
            getTextStoppingStrings(impersonate, continuation, api) { observed.push([impersonate, continuation, api]); return ['STOP', '', 'STOP']; },
        });
        cleanup.addEphemeralStoppingString('STOP'); cleanup.addEphemeralStoppingString('EXTRA');
        expect(cleanup.getStoppingStrings(false, true)).toEqual(['STOP', 'EXTRA']);
        expect(cleanup.cleanUpMessage({ getMessage: 'quiet ST', includeUserPromptBias: false })).toBe('quiet');
        expect(observed).toEqual([[false, true, 'textgenerationwebui'], [undefined, undefined, 'textgenerationwebui']]);
        f.bridge.retire();
        expect(() => cleanup.getStoppingStrings()).toThrow('retired');
        expect(() => cleanup.cleanUpMessage({ getMessage: 'Late output', includeUserPromptBias: false, stoppingStrings: [] })).toThrow('retired');
    });

    test.each(['invalid', '{}', '[]'])('browser cleanup retains ephemeral stops with permanent setting %p without expanding their macros', async customStoppingStrings => {
        const f = fixture(); await f.bridge.initialize(); const { cleanup } = await browserCleanup(f, { customStoppingStrings });
        cleanup.addEphemeralStoppingString('{{incvar::literal}}STOP');
        expect(cleanup.getCustomStoppingStrings()).toEqual(['{{incvar::literal}}STOP']);
        expect(cleanup.cleanUpMessage({ getMessage: 'reply {{incvar::literal}}ST', includeUserPromptBias: false })).toBe('reply');
        cleanup.flushEphemeralStoppingStrings();
        expect(cleanup.cleanUpMessage({ getMessage: 'reply {{incvar::literal}}ST', includeUserPromptBias: false })).toBe('reply {{incvar::literal}}ST');
        await f.bridge.flush(); expect(f.commits()).toEqual([]);
    });

    test('browser ephemeral stops enforce exact UTF-8/count limits atomically and allow duplicate insertion at capacity', async () => {
        const f = fixture(); await f.bridge.initialize(); const { cleanup } = await browserCleanup(f);
        for (const value of [undefined, null, 42, {}]) expect(() => cleanup.addEphemeralStoppingString(value)).toThrow(TypeError);
        const full = '🙂'.repeat(16384); cleanup.addEphemeralStoppingString(full); cleanup.addEphemeralStoppingString(full);
        expect(() => cleanup.addEphemeralStoppingString('x')).toThrow('64 KiB');
        expect(cleanup.getEphemeralStoppingStrings()).toEqual([full]); cleanup.flushEphemeralStoppingStrings();
        expect(() => cleanup.addEphemeralStoppingString('🙂'.repeat(16385))).toThrow('64 KiB');
        expect(() => cleanup.addEphemeralStoppingString('x'.repeat(65537))).toThrow('64 KiB');
        expect(cleanup.getEphemeralStoppingStrings()).toEqual([]);
        for (let index = 0; index < 128; index++) cleanup.addEphemeralStoppingString(String(index));
        cleanup.addEphemeralStoppingString('127'); expect(() => cleanup.addEphemeralStoppingString('overflow')).toThrow('128 entries');
        expect(cleanup.getEphemeralStoppingStrings()).toEqual(Array.from({ length: 128 }, (_, index) => String(index)));
        cleanup.flushEphemeralStoppingStrings(); expect(cleanup.getEphemeralStoppingStrings()).toEqual([]);
        await f.bridge.flush(); expect(f.commits()).toEqual([]);
    });

    test.each([['null', null], ['boolean', false], ['number', 42], ['object', {}], ['UTF-8 overflow', 'é'.repeat(32_769)]])('rejects %s configured bias before any macro effect', async (_label, user_prompt_bias) => {
        const f = fixture(); f.state.context.powerUser.user_prompt_bias = user_prompt_bias;
        await expect(f.bridge.initialize()).rejects.toThrow('failed closed');
        expect(() => f.bridge.getUserPromptBias()).toThrow('failed closed');
        expect(f.commits()).toEqual([]);
    });

    test.each([true, false])('engine=%s refreshes persona in the initialized frame without losing pending variables or CAS revisions', async experimental => {
        let description = 'Old for {{user}}', release, entered;
        const getPersonaDescription = jest.fn(() => description);
        const blocked = new Promise(resolve => { release = resolve; });
        const started = new Promise(resolve => { entered = resolve; });
        let first = true;
        const f = fixture({ experimental, getPersonaDescription, onCommit: async (_args, success) => { if (first) { first = false; entered(); await blocked; } return success(); } });
        await f.bridge.initialize();
        expect(f.bridge.substituteParams('{{persona}}{{setvar::count::4}}{{setglobalvar::shared::pending}}')).toBe('Old for 读者🙂');
        await started;
        description = 'New for {{user}}';
        expect(f.bridge.substituteParams('{{persona}}|{{incvar::count}}|{{getglobalvar::shared}}')).toBe('New for 读者🙂|5|pending');
        expect(f.bridge.substituteParams('{{persona}}|{{user}}', { name1Override: 'Explicit' })).toBe('New for 读者🙂|Explicit');
        expect(f.bridge.substituteParamsExtended('{{persona}}|{{extra}}', { extra: () => 'dynamic' }, value => `[${value}]`)).toBe('[New for 读者🙂]|[dynamic]');
        const flushed = f.bridge.flush();
        release(); await flushed;
        expect(f.commits().map(call => call.args)).toEqual([
            { scope: 'chat', expectedRevision: 'chat:0', variables: { count: '4' } },
            { scope: 'global', expectedRevision: 'global:0', variables: { shared: 'pending' } },
            { scope: 'chat', expectedRevision: 'chat:1', variables: { count: 5 } },
        ]);
        description = '';
        expect(f.bridge.substituteParams('{{persona}}|{{getvar::count}}|{{getglobalvar::shared}}')).toBe('|5|pending');
        await f.bridge.flush();
        expect(getPersonaDescription).toHaveBeenCalledTimes(5);
        expect(f.calls.filter(call => call.operation === 'macro.snapshot')).toHaveLength(1);
        expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test.each([true, false])('engine=%s preserves the initial persona snapshot when no live getter is supplied', async experimental => {
        const f = fixture({ experimental }); await f.bridge.initialize();
        expect(f.bridge.substituteParams('{{persona}}')).toBe('Snapshot for 读者🙂');
        f.state.context.powerUser.persona_description = 'Not requested again';
        expect(f.bridge.substituteParams('{{persona}}')).toBe('Snapshot for 读者🙂');
        await f.bridge.flush();
        expect(f.calls).toHaveLength(1);
        expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test.each([true, false])('engine=%s permanently fences invalid live persona descriptions without evaluating or retrying', async experimental => {
        for (const invalid of [undefined, null, false, 42, {}, new String('boxed'), () => { throw Error('Description unavailable'); }]) {
            let description = 'Valid for {{user}}';
            const getPersonaDescription = jest.fn(() => typeof description === 'function' ? description() : description);
            const f = fixture({ experimental, getPersonaDescription }); await f.bridge.initialize();
            expect(f.bridge.substituteParams('{{persona}}{{setvar::pending::before}}')).toBe('Valid for 读者🙂');
            description = invalid;
            expect(() => f.bridge.substituteParams('{{setvar::pending::after}}{{persona}}')).toThrow('failed closed');
            description = 'Recovered';
            expect(() => f.bridge.substituteParams('{{persona}}')).toThrow('failed closed');
            await expect(f.bridge.initialize()).rejects.toThrow('failed closed');
            await expect(f.bridge.flush()).rejects.toThrow('failed closed');
            expect(getPersonaDescription).toHaveBeenCalledTimes(2);
            expect(f.calls.map(call => call.operation)).toEqual(['macro.snapshot']);
            expect(f.diagnostics).toHaveLength(1);
            expect(JSON.stringify(f.context)).toBe(f.before);
        }
    });

    test.each([true, false])('engine=%s commits local then global effects and advances only acknowledged revisions', async experimental => {
        const f = fixture({ experimental }); await f.bridge.initialize();
        expect(f.bridge.substituteParams('{{setvar::n::4}}{{incvar::n}}/{{getvar::n}}/{{decvar::n}}')).toBe(experimental ? '5/5/4' : '5/4/4');
        expect(f.bridge.substituteParams('{{setglobalvar::shared::new}}{{getglobalvar::shared}}')).toBe('new');
        await f.bridge.flush();
        expect(f.commits().map(call => call.args)).toEqual([
            { scope: 'chat', expectedRevision: 'chat:0', variables: { count: 2, n: 4 } },
            { scope: 'global', expectedRevision: 'global:0', variables: { shared: 'new' } },
        ]);
        f.bridge.substituteParams('{{setvar::n::8}}{{setglobalvar::shared::next}}');
        await f.bridge.flush();
        expect(f.commits().slice(2).map(call => call.args.expectedRevision)).toEqual(['chat:1', 'global:1']);
        expect(f.state.global.experimental).toBe(experimental);
        expect(f.commits().every(call => Object.keys(call.args).sort().join() === 'expectedRevision,scope,variables')).toBe(true);
        expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test.each([true, false])('engine=%s retired saved-row listeners cannot evaluate or persist stale macro variables', async experimental => {
        const f = fixture({ experimental });
        await f.bridge.initialize();
        f.bridge.substituteParams('{{incvar::count}}');
        await f.bridge.flush();
        const before = structuredClone(f.state), calls = f.calls.length;
        f.bridge.retire(); f.bridge.retire();
        expect(() => f.bridge.substituteParams('{{incvar::count}}{{incglobalvar::count}}')).toThrow('retired');
        expect(() => f.bridge.replaceVariables('chat', { forbidden: true })).toThrow('retired');
        await expect(f.bridge.refresh()).rejects.toThrow('retired');
        await expect(f.bridge.flush()).rejects.toThrow('retired');
        expect(f.state).toEqual(before); expect(f.calls).toHaveLength(calls);
        expect(f.diagnostics).toEqual([]);
    });
    test.each([true, false])('engine=%s auto-commits awaited callback effects with its exact identity and restores ordinary commits', async experimental => {
        let persisted;
        const saved = new Promise(resolve => { persisted = resolve; });
        const identity = { invocationId: 'source-invocation', callbackId: 'prompt-callback' };
        const f = fixture({ experimental, onCommit(args, success) {
            const result = success();
            if (args.scope === 'global') persisted();
            return result;
        } });
        await f.bridge.initialize();
        const listener = jest.fn(async () => {
            await Promise.resolve();
            f.bridge.substituteParams('{{setvar::count::4}}{{setglobalvar::shared::callback}}');
            // No explicit flush: automatic persistence must run while this listener awaits.
            await saved;
            expect(f.state.chat.variables.count).toBe('4');
            expect(f.state.global.variables.shared).toBe('callback');
            f.bridge.substituteParams('{{incvar::count}}');
        });
        await f.bridge.withGenerationCallback(identity, listener);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(f.commits().map(call => call.args)).toEqual([
            { scope: 'chat', expectedRevision: 'chat:0', variables: { count: '4' }, generation: identity },
            { scope: 'global', expectedRevision: 'global:0', variables: { shared: 'callback' }, generation: identity },
            { scope: 'chat', expectedRevision: 'chat:1', variables: { count: 5 }, generation: identity },
        ]);
        await f.bridge.withGenerationCallback({ invocationId: 'pure', callbackId: 'no-effects' }, async () => {
            expect(f.bridge.substituteParams('{{user}}/{{getvar::count}}')).toBe('读者🙂/5');
        });
        expect(f.commits()).toHaveLength(3);
        f.bridge.substituteParams('{{incvar::count}}{{setglobalvar::shared::ordinary}}');
        await f.bridge.flush();
        expect(f.commits().slice(3).map(call => call.args)).toEqual([
            { scope: 'chat', expectedRevision: 'chat:2', variables: { count: 6 } },
            { scope: 'global', expectedRevision: 'global:1', variables: { shared: 'ordinary' } },
        ]);
    });

    test('drains old ordinary effects before entering callback authority', async () => {
        let release, entered;
        const blocked = new Promise(resolve => { release = resolve; });
        const started = new Promise(resolve => { entered = resolve; });
        let first = true;
        const f = fixture({ onCommit: async (_args, success) => {
            if (first) { first = false; entered(); await blocked; }
            return success();
        } });
        await f.bridge.initialize();
        f.bridge.substituteParams('{{setvar::count::4}}{{setglobalvar::shared::before}}');
        await started;
        const identity = { invocationId: 'invocation', callbackId: 'settings' };
        const listener = jest.fn(async () => { f.bridge.substituteParams('{{incvar::count}}{{setglobalvar::shared::inside}}'); });
        const callback = f.bridge.withGenerationCallback(identity, listener);
        await Promise.resolve();
        expect(listener).not.toHaveBeenCalled();
        release(); await callback;
        expect(f.commits().map(call => call.args)).toEqual([
            { scope: 'chat', expectedRevision: 'chat:0', variables: { count: '4' } },
            { scope: 'global', expectedRevision: 'global:0', variables: { shared: 'before' } },
            { scope: 'chat', expectedRevision: 'chat:1', variables: { count: 5 }, generation: identity },
            { scope: 'global', expectedRevision: 'global:1', variables: { shared: 'inside' }, generation: identity },
        ]);
    });

    test.each([true, false])('engine=%s refreshes native variables inside callback authority without leaking its token to snapshots', async experimental => {
        const f = fixture({ experimental }); await f.bridge.initialize();
        f.bridge.substituteParams('{{setvar::count::4}}');
        const identity = { invocationId: 'helper-invocation', callbackId: 'started' };
        const originalRequest = f.request.getMockImplementation();
        f.request.mockImplementation(async (operation, args) => {
            if (operation === 'macro.snapshot') {
                // Entry drains ordinary effects before fetching native publications.
                expect(f.state.chat.variables.count).toBe('4');
                f.state.chat = { revision: 'native-chat:1', variables: { count: 40, nativeOnly: 'kept' } };
                f.state.global = { ...f.state.global, revision: 'native-global:1', variables: { shared: 'native' } };
            }
            return originalRequest(operation, args);
        });
        await f.bridge.withGenerationCallback(identity, async () => {
            expect(f.bridge.getVariables('chat')).toEqual({ count: 40, nativeOnly: 'kept' });
            expect(f.bridge.substituteParams('{{getvar::count}}/{{getglobalvar::shared}}')).toBe('40/native');
            await Promise.resolve();
            f.bridge.substituteParams('{{incvar::count}}{{setglobalvar::shared::callback}}');
        }, true);
        expect(f.commits().map(call => call.args)).toEqual([
            { scope: 'chat', expectedRevision: 'chat:0', variables: { count: '4' } },
            { scope: 'chat', expectedRevision: 'native-chat:1', variables: { count: 41, nativeOnly: 'kept' }, generation: identity },
            { scope: 'global', expectedRevision: 'native-global:1', variables: { shared: 'callback' }, generation: identity },
        ]);
        expect(f.calls.filter(call => call.operation === 'macro.snapshot').map(call => call.args)).toEqual([{}, {}]);
        expect(f.state.chat.variables.count).toBe(41);
        expect(f.state.global.variables.shared).toBe('callback');
    });

    test('a failed callback refresh never enters its listener or falls back to ordinary effects', async () => {
        const f = fixture(); await f.bridge.initialize();
        const listener = jest.fn(async () => { f.bridge.substituteParams('{{incvar::count}}'); });
        f.state.global.experimental = false;
        await expect(f.bridge.withGenerationCallback({ invocationId: 'helper', callbackId: 'invalid-snapshot' }, listener, true)).rejects.toThrow('failed closed');
        await expect(f.bridge.withGenerationCallback({ invocationId: 'helper', callbackId: 'retry' }, listener, false)).rejects.toThrow('failed closed');
        expect(listener).not.toHaveBeenCalled();
        expect(() => f.bridge.substituteParams('{{incvar::count}}')).toThrow('failed closed');
        expect(f.commits()).toEqual([]);
        expect(f.calls.filter(call => call.operation === 'macro.snapshot').map(call => call.args)).toEqual([{}, {}]);
    });

    test.each(['chat', 'global'])('cancelled %s effects keep their original callback identity and fail closed without replay', async scope => {
        let resume, entered, cancelled = false;
        const suspended = new Promise(resolve => { resume = resolve; });
        const started = new Promise(resolve => { entered = resolve; });
        const identity = { invocationId: 'cancelled-source', callbackId: 'awaited-listener' };
        const f = fixture({ onCommit(args, success) {
            if (cancelled) { expect(args.generation).toEqual(identity); throw Error('Callback was cancelled'); }
            return success();
        } });
        await f.bridge.initialize();
        const listener = jest.fn(async () => {
            entered(); await suspended;
            f.bridge.substituteParams(scope === 'chat' ? '{{incvar::count}}' : '{{setglobalvar::shared::late}}');
        });
        const callback = f.bridge.withGenerationCallback(identity, listener);
        await started;
        cancelled = true; resume();
        await expect(callback).rejects.toThrow('failed closed');
        await expect(f.bridge.flush()).rejects.toThrow('failed closed');
        await expect(f.bridge.withGenerationCallback(identity, listener)).rejects.toThrow('failed closed');
        expect(listener).toHaveBeenCalledTimes(1);
        expect(f.commits()).toHaveLength(1);
        expect(f.commits()[0].args).toMatchObject({ scope, generation: identity });
        expect(f.state.chat.variables).toEqual({ count: 2 });
        expect(f.state.global.variables).toEqual({ shared: 'old' });
    });

    test('listener failure waits for pending drains under the same identity without replaying the listener', async () => {
        let release, entered;
        const blocked = new Promise(resolve => { release = resolve; });
        const started = new Promise(resolve => { entered = resolve; });
        let first = true;
        const f = fixture({ onCommit: async (_args, success) => {
            if (first) { first = false; entered(); await blocked; }
            return success();
        } });
        await f.bridge.initialize();
        const identity = { invocationId: 'failed-source', callbackId: 'listener' };
        const listener = jest.fn(async () => {
            f.bridge.substituteParams('{{incvar::count}}');
            await started;
            f.bridge.substituteParams('{{incvar::count}}{{setglobalvar::shared::before-error}}');
            throw Error('Listener failed');
        });
        const callback = f.bridge.withGenerationCallback(identity, listener);
        let settled = false;
        void callback.catch(() => { settled = true; });
        await started; await Promise.resolve();
        expect(settled).toBe(false);
        release();
        await expect(callback).rejects.toThrow('Listener failed');
        expect(listener).toHaveBeenCalledTimes(1);
        expect(f.commits().map(call => call.args)).toEqual([
            { scope: 'chat', expectedRevision: 'chat:0', variables: { count: 3 }, generation: identity },
            { scope: 'global', expectedRevision: 'global:0', variables: { shared: 'before-error' }, generation: identity },
            { scope: 'chat', expectedRevision: 'chat:1', variables: { count: 4 }, generation: identity },
        ]);
        f.bridge.substituteParams('{{incvar::count}}'); await f.bridge.flush();
        expect(f.commits()[3].args).toEqual({ scope: 'chat', expectedRevision: 'chat:2', variables: { count: 5 } });
    });

    test('macro evaluation failure cannot release callback authority before an in-flight commit settles', async () => {
        let release, entered;
        let description = 'Valid persona';
        const blocked = new Promise(resolve => { release = resolve; });
        const started = new Promise(resolve => { entered = resolve; });
        const f = fixture({ getPersonaDescription: () => description, onCommit: async (_args, success) => { entered(); await blocked; return success(); } });
        await f.bridge.initialize();
        const identity = { invocationId: 'failed-evaluation', callbackId: 'output' };
        const listener = jest.fn(async () => {
            f.bridge.substituteParams('{{incvar::count}}');
            await started;
            description = 42;
            f.bridge.substituteParams('{{persona}}');
        });
        const callback = f.bridge.withGenerationCallback(identity, listener);
        let settled = false;
        void callback.catch(() => { settled = true; });
        await started; await Promise.resolve(); await Promise.resolve();
        expect(settled).toBe(false);
        release(); await expect(callback).rejects.toThrow('failed closed');
        await expect(f.bridge.flush()).rejects.toThrow('failed closed');
        expect(listener).toHaveBeenCalledTimes(1);
        expect(f.commits()).toHaveLength(1);
        expect(f.commits()[0].args.generation).toEqual(identity);
    });

    test('synchronous effects arriving during a pending commit use its successful next revision', async () => {
        let release, entered;
        const blocked = new Promise(resolve => { release = resolve; });
        const started = new Promise(resolve => { entered = resolve; });
        let first = true;
        const f = fixture({ experimental: false, onCommit: async (_args, success) => { if (first) { first = false; entered(); await blocked; } return success(); } });
        await f.bridge.initialize();
        f.bridge.substituteParams('{{setvar::count::4}}');
        await started;
        expect(f.bridge.substituteParams('{{incvar::count}}')).toBe('5');
        const flushed = f.bridge.flush();
        release(); await flushed;
        expect(f.commits().map(call => call.args)).toEqual([
            { scope: 'chat', expectedRevision: 'chat:0', variables: { count: '4' } },
            { scope: 'chat', expectedRevision: 'chat:1', variables: { count: 5 } },
        ]);
    });

    test.each([true, false])('engine=%s refreshes native Slash variables without discarding pending source effects or the live frame', async experimental => {
        let persona = 'Before {{user}}';
        const f = fixture({ experimental, getPersonaDescription: () => persona });
        await f.bridge.initialize();
        f.bridge.substituteParams('{{setvar::count::4}}');
        await f.bridge.refresh();
        expect(f.state.chat.variables.count).toBe('4');
        expect(f.commits()).toHaveLength(1);
        f.state.chat = { revision: 'native-chat', variables: { count: 8 } };
        f.state.global = { revision: 'native-global', variables: { shared: 'native' }, experimental };
        persona = 'After {{user}}';
        await Promise.all([f.bridge.refresh(), f.bridge.refresh()]);
        expect(f.bridge.substituteParams('{{getvar::count}}/{{getglobalvar::shared}}/{{persona}}')).toBe('8/native/After 读者🙂');
        f.bridge.substituteParams('{{setvar::count::9}}{{setglobalvar::shared::source}}');
        await f.bridge.flush();
        expect(f.commits().slice(1).map(call => call.args)).toEqual([
            { scope: 'chat', expectedRevision: 'native-chat', variables: { count: '9' } },
            { scope: 'global', expectedRevision: 'native-global', variables: { shared: 'source' } },
        ]);
        expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test('retains variable views across unchanged Persona refreshes while advancing CAS revisions', async () => {
        const f = fixture();
        await f.bridge.initialize();
        const local = f.bridge.getVariables('chat'), global = f.bridge.getVariables('global');
        f.state.chat.revision = 'persona-chat'; f.state.global.revision = 'persona-global';
        await f.bridge.refresh();
        expect(f.bridge.getVariables('chat')).toBe(local);
        expect(f.bridge.getVariables('global')).toBe(global);
        f.bridge.replaceVariables('chat', { count: 2 });
        expect(f.bridge.getVariables('chat')).toBe(local);
        await f.bridge.refresh();
        expect(f.bridge.getVariables('chat')).toBe(local);
        f.bridge.replaceVariables('chat', { count: 4 });
        await f.bridge.flush();
        expect(f.commits()[0].args.expectedRevision).toBe('persona-chat');
        expect(f.bridge.getVariables('chat')).not.toBe(local);
        expect(local).toEqual({ count: 2 });
        f.state.chat = { revision: 'changed-native', variables: { count: 8 } };
        await f.bridge.refresh();
        expect(f.bridge.getVariables('chat')).toEqual({ count: 8 });
        expect(f.bridge.getVariables('global')).toBe(global);
    });

    test.each([true, false])('engine=%s exposes owned synchronous source variables and saves replacements through the same CAS', async experimental => {
        const f = fixture({ experimental, local: { count: 2, nested: { value: 'original' } } });
        await f.bridge.initialize();
        const before = f.bridge.getVariables('chat');
        expect(Object.isFrozen(before.nested)).toBe(true);
        expect(() => { before.nested.value = 'not saved'; }).toThrow();
        const replacement = { count: 7, nested: { value: 'source' } };
        expect(f.bridge.replaceVariables('chat', replacement)).toBeUndefined();
        replacement.nested.value = 'not owned';
        f.bridge.replaceVariables('global', { shared: 'source-global' });
        expect(f.bridge.substituteParams('{{getvar::count}}/{{getglobalvar::shared}}')).toBe('7/source-global');
        f.bridge.substituteParams('{{setvar::count::8}}');
        expect(f.bridge.getVariables('chat')).toEqual({ count: '8', nested: { value: 'source' } });
        expect(before).toEqual({ count: 2, nested: { value: 'original' } });
        await f.bridge.flush();
        expect(f.state.chat.variables).toEqual({ count: '8', nested: { value: 'source' } });
        expect(f.state.global.variables).toEqual({ shared: 'source-global' });
        f.state.chat = { revision: 'after-native-slash', variables: { count: 9 } };
        await f.bridge.refresh();
        expect(f.bridge.getVariables('chat')).toEqual({ count: 9 });
        expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test('does not lose a newer whole-document source replacement while its previous save is pending', async () => {
        let entered, release;
        const pending = new Promise(resolve => { entered = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        let first = true;
        const f = fixture({ onCommit: async (_args, success) => {
            if (first) { first = false; entered(); await gate; }
            return success();
        } });
        await f.bridge.initialize();
        f.bridge.replaceVariables('chat', { value: 'first' });
        const saved = f.bridge.flush();
        await pending;
        f.bridge.replaceVariables('chat', { value: 'second' });
        expect(f.bridge.getVariables('chat')).toEqual({ value: 'second' });
        release();
        await saved;
        expect(f.commits().map(call => call.args)).toEqual([
            { scope: 'chat', expectedRevision: 'chat:0', variables: { value: 'first' } },
            { scope: 'chat', expectedRevision: 'chat:1', variables: { value: 'second' } },
        ]);
        expect(f.state.chat.variables).toEqual({ value: 'second' });
    });

    test.each([[], new Date(0), { toJSON: () => [] }])('rejects a non-object source variable document before admission: %p', async value => {
        const f = fixture(); await f.bridge.initialize();
        expect(() => f.bridge.replaceVariables('chat', value)).toThrow('JSON object');
        await f.bridge.flush();
        expect(f.commits()).toEqual([]);
        expect(f.state.chat.variables).toEqual({ count: 2 });
    });

    test('a late native refresh cannot overwrite a newer source effect committed while its read was pending', async () => {
        const f = fixture(); await f.bridge.initialize();
        let entered, release;
        const started = new Promise(resolve => { entered = resolve; });
        const blocked = new Promise(resolve => { release = resolve; });
        const request = f.request.getMockImplementation();
        f.request.mockImplementationOnce(async (operation, args) => {
            const snapshot = await request(operation, args);
            entered(); await blocked;
            return snapshot;
        });
        const refreshed = f.bridge.refresh();
        await started;
        f.bridge.substituteParams('{{setvar::count::9}}');
        await f.bridge.flush();
        release();
        await expect(refreshed).rejects.toThrow('failed closed');
        expect(f.state.chat.variables.count).toBe('9');
        expect(f.commits()).toHaveLength(1);
        await expect(f.bridge.refresh()).rejects.toThrow('failed closed');
        expect(f.commits()).toHaveLength(1);
    });

    test.each(['engine', 'conversation', 'variables'])('rejects a changed %s snapshot rather than resetting source state during refresh', async change => {
        const f = fixture(); await f.bridge.initialize();
        if (change === 'engine') f.state.global.experimental = false;
        else if (change === 'conversation') f.state.chat = null;
        else f.state.global.variables = [];
        await expect(f.bridge.refresh()).rejects.toThrow('failed closed');
        expect(() => f.bridge.substituteParams('{{user}}')).toThrow('failed closed');
        expect(f.commits()).toHaveLength(0);
    });

    test.each(['conflict', 'unknown', 'requiresReview', 'malformed', 'wrongVariables', 'engineChanged'])('%s permanently fences commits and generation flush without replay', async outcome => {
        const f = fixture({ onCommit: (args, success) => {
            if (outcome === 'conflict' || outcome === 'unknown') throw Error(outcome);
            const result = success();
            if (outcome === 'requiresReview') return { ...result, requiresReview: true };
            if (outcome === 'malformed') return {};
            if (outcome === 'wrongVariables') return { ...result, variables: { wrong: true } };
            return { ...result, experimental: !f.state.global.experimental };
        } });
        await f.bridge.initialize();
        f.bridge.substituteParams('{{setglobalvar::shared::changed}}');
        await expect(f.bridge.flush()).rejects.toThrow('failed closed');
        expect(() => f.bridge.substituteParams('{{getglobalvar::shared}}')).toThrow('failed closed');
        expect(() => f.bridge.getVariables('global')).toThrow('failed closed');
        expect(() => f.bridge.replaceVariables('global', { shared: 'must not save' })).toThrow('failed closed');
        expect(() => f.bridge.getUserPromptBias()).toThrow('failed closed');
        await expect(f.bridge.initialize()).rejects.toThrow('failed closed');
        await expect(f.bridge.flush()).rejects.toThrow('failed closed');
        expect(f.commits()).toHaveLength(1);
        expect(f.diagnostics).toHaveLength(1);
    });

    test.each([true, false])('engine=%s does not select the first catalog card in an idle realm', async experimental => {
        const f = fixture({ experimental, chat: false, selected: false }); await f.bridge.initialize();
        expect(f.bridge.substituteParams('{{user}}|{{char}}|{{description}}')).toBe('读者🙂|SillyTavern System|');
        await f.bridge.flush(); expect(f.commits()).toEqual([]);
    });

    test.each([true, false])('engine=%s refuses unavailable local persistence without touching frozen metadata', async experimental => {
        const f = fixture({ experimental, chat: false }); await f.bridge.initialize();
        expect(() => f.bridge.substituteParams('{{setvar::private::value}}')).toThrow('failed closed');
        await expect(f.bridge.flush()).rejects.toThrow('failed closed');
        expect(f.commits()).toEqual([]); expect(JSON.stringify(f.context)).toBe(f.before);
    });

    test.each([true, false])('engine=%s enforces operation and output limits even when source engines catch handler errors', async experimental => {
        const operations = fixture({ experimental }); await operations.bridge.initialize();
        expect(() => operations.bridge.substituteParams('{{noop}}'.repeat(10001))).toThrow('failed closed');
        const output = fixture({ experimental }); await output.bridge.initialize();
        expect(() => output.bridge.substituteParamsExtended('{{setvar::partial::no}}{{extra}}', { extra: 'x'.repeat(1_048_577) })).toThrow('failed closed');
        await expect(output.bridge.flush()).rejects.toThrow('failed closed');
        expect(operations.commits()).toEqual([]); expect(output.commits()).toEqual([]);
    });

    test('the 7 MiB variable limit measures complete UTF-8 JSON rather than characters', async () => {
        const local = { x: 'é'.repeat((7_340_032 - 8) / 2) };
        expect(Buffer.byteLength(JSON.stringify(local))).toBe(7_340_032);
        const f = fixture({ local }); await f.bridge.initialize();
        expect(() => f.bridge.substituteParams('{{setvar::another::x}}')).toThrow('failed closed');
        await expect(f.bridge.flush()).rejects.toThrow('failed closed');
        expect(f.commits()).toEqual([]);
        const oversized = fixture({ global: { x: local.x + 'é' } });
        await expect(oversized.bridge.initialize()).rejects.toThrow('failed closed');
        await expect(oversized.bridge.initialize()).rejects.toThrow('failed closed');
        expect(oversized.calls).toHaveLength(1);
    });

    test.each([-1, 0, 1, undefined, 7])('retains the inspected Enter preference %s and refreshes it without writing variables', async preference => {
        const f = fixture({ configuration: { powerUser: { send_on_enter: preference, instruct: {}, context: {}, sysprompt: {} } } });
        await f.bridge.initialize();
        expect(f.bridge.getSendOnEnterSetting()).toBe(preference);
        f.state.context.powerUser.send_on_enter = preference === 1 ? -1 : 1;
        await f.bridge.refresh();
        expect(f.bridge.getSendOnEnterSetting()).toBe(preference === 1 ? -1 : 1);
        expect(f.commits()).toEqual([]);
    });
    test('refreshes source entity ordering without publishing variable effects', async () => {
        const f = fixture({ configuration: { powerUser: { sort_field: 'create_date', sort_order: 'desc', sort_rule: null, instruct: {}, context: {}, sysprompt: {} } } });
        await f.bridge.initialize();
        const before = f.bridge.getEntitySortSettings();
        expect(before).toEqual({ field: 'create_date', order: 'desc', rule: null });
        expect(() => { before.field = 'fav'; }).toThrow(TypeError);
        Object.assign(f.state.context.powerUser, { sort_field: 'fav', sort_order: 'asc', sort_rule: 'boolean' });
        await f.bridge.refresh();
        expect(f.bridge.getEntitySortSettings()).toEqual({ field: 'fav', order: 'asc', rule: 'boolean' });
        expect(before.field).toBe('create_date'); expect(f.commits()).toEqual([]);
        f.state.context.powerUser.sort_rule = {};
        await expect(f.bridge.refresh()).rejects.toThrow('failed closed');
        expect(() => f.bridge.getEntitySortSettings()).toThrow('failed closed');
    });
    test('source group continuation reads the configured policy, keeps it read-only and refreshes without saving variables', async () => {
        const f = fixture();
        f.state.context.powerUser.auto_continue = { enabled: true, allow_chat_completions: true, target_length: 900 };
        await f.bridge.initialize();
        const policy = f.bridge.getAutoContinueSetting();
        expect(policy).toEqual({ enabled: true, allow_chat_completions: true, target_length: 900 });
        expect(() => { policy.enabled = false; }).toThrow(TypeError);
        f.state.context.powerUser.auto_continue = { enabled: false, allow_chat_completions: false, target_length: 0 };
        await f.bridge.refresh();
        expect(f.bridge.getAutoContinueSetting()).toEqual({ enabled: false, allow_chat_completions: false, target_length: 0 });
        expect(f.commits()).toEqual([]);
    });
    test.each([{ enabled: 'false', allow_chat_completions: false, target_length: 400 }, { enabled: false, allow_chat_completions: 1, target_length: 400 }, { enabled: false, allow_chat_completions: false, target_length: null }])('fences invalid source auto-continue settings %j rather than deciding another provider call', async value => {
        const f = fixture(); f.state.context.powerUser.auto_continue = value;
        await f.bridge.initialize();
        expect(() => f.bridge.getAutoContinueSetting()).toThrow('failed closed');
        expect(f.commits()).toEqual([]);
    });
    test('theme refresh keeps local overrides until a setting changes and clears removed properties', async () => {
        const f = fixture();
        f.state.context.theme = { properties: { '--fontScale': '1', '--sheldWidth': '55vw' }, classes: { 'no-blur': true } };
        await f.bridge.initialize();
        expect(f.variables.get('--fontScale')).toBe('1');
        expect(f.classes.has('no-blur')).toBe(true);
        f.variables.set('--fontScale', '0.9');
        await f.bridge.refresh();
        expect(f.variables.get('--fontScale')).toBe('0.9');
        f.state.context.theme = { properties: { '--fontScale': '1.5' }, classes: {} };
        await f.bridge.refresh();
        expect(Object.fromEntries(f.variables)).toEqual({ '--fontScale': '1.5' });
        expect(f.classes.has('no-blur')).toBe(false);
        expect(f.commits()).toEqual([]);
    });
    test.each([true, false])('retains and refreshes typed source scroll preferences (%s) without variable writes', async enabled => {

        const f = fixture(); f.state.context.powerUser.auto_scroll_chat_to_bottom = enabled; f.state.context.powerUser.waifuMode = !enabled;
        await f.bridge.initialize();
        expect(f.bridge.getChatScrollSetting('auto_scroll_chat_to_bottom')).toBe(enabled);
        expect(f.bridge.getChatScrollSetting('waifuMode')).toBe(!enabled);
        expect(f.classes.has('waifuMode')).toBe(!enabled);
        f.state.context.powerUser.auto_scroll_chat_to_bottom = !enabled; f.state.context.powerUser.waifuMode = enabled;
        await f.bridge.refresh();
        expect(f.bridge.getChatScrollSetting('auto_scroll_chat_to_bottom')).toBe(!enabled);
        expect(f.bridge.getChatScrollSetting('waifuMode')).toBe(enabled); expect(f.commits()).toEqual([]);
        expect(f.classes.has('waifuMode')).toBe(enabled);
    });
    test.each([true, false])('refreshes source model icon preference and exposes a read-only source property (%s)', async enabled => {
        const f = fixture(); f.state.context.powerUser.timestamp_model_icon = enabled; await f.bridge.initialize();
        const modules = compatibilityImplementation.installExtensionCompatibility({}, { getTimestampModelIconEnabled: f.bridge.getTimestampModelIconEnabled, unsupported: feature => { throw Error(feature); } });
        const power = modules['/scripts/power-user.js'].power_user;
        expect(power.timestamp_model_icon).toBe(enabled); expect('timestamp_model_icon' in power).toBe(true); expect(Object.keys(power)).toContain('timestamp_model_icon');
        expect(() => { power.timestamp_model_icon = !enabled; }).toThrow();
        f.state.context.powerUser.timestamp_model_icon = !enabled; await f.bridge.refresh();
        expect(power.timestamp_model_icon).toBe(!enabled); expect(f.commits()).toEqual([]);
    });
    test('rejects invalid model icon preferences on initial observation and refresh without saving variables', async () => {
        const f = fixture(); f.state.context.powerUser.timestamp_model_icon = 'false'; await f.bridge.initialize();
        expect(() => f.bridge.getTimestampModelIconEnabled()).toThrow('failed closed');
        const refreshed = fixture(); await refreshed.bridge.initialize(); refreshed.state.context.powerUser.timestamp_model_icon = null;
        await expect(refreshed.bridge.refresh()).rejects.toThrow('failed closed'); expect(refreshed.commits()).toEqual([]);
    });
    test('message editor settings default safely, refresh with their owner snapshot, and reject malformed switches', async () => {
        const defaults = fixture();
        await defaults.bridge.initialize();
        const defaultSettings = defaults.bridge.getMessageEditSettings();
        expect(defaultSettings).toEqual({ trimSpaces: true, autoSave: false, confirmDelete: true, clickToEdit: false });
        expect(Object.isFrozen(defaultSettings)).toBe(true);

        const configured = fixture();
        configured.state.context.powerUser.trim_spaces = false;
        configured.state.context.powerUser.auto_save_msg_edits = true;
        configured.state.context.powerUser.confirm_message_delete = false;
        configured.state.context.powerUser.click_to_edit = true;
        await configured.bridge.initialize();
        expect(configured.bridge.getMessageEditSettings()).toEqual({ trimSpaces: false, autoSave: true, confirmDelete: false, clickToEdit: true });
        configured.state.context.powerUser.trim_spaces = true;
        configured.state.context.powerUser.auto_save_msg_edits = false;
        configured.state.context.powerUser.confirm_message_delete = true;
        configured.state.context.powerUser.click_to_edit = false;
        await configured.bridge.refresh();
        expect(configured.bridge.getMessageEditSettings()).toEqual({ trimSpaces: true, autoSave: false, confirmDelete: true, clickToEdit: false });
        expect(configured.commits()).toEqual([]);

        for (const name of ['trim_spaces', 'auto_save_msg_edits', 'confirm_message_delete', 'click_to_edit']) {
            const invalid = fixture();
            invalid.state.context.powerUser[name] = 'false';
            await invalid.bridge.initialize();
            expect(() => invalid.bridge.getMessageEditSettings()).toThrow('failed closed');
            expect(invalid.commits()).toEqual([]);

            const refreshed = fixture();
            await refreshed.bridge.initialize();
            refreshed.state.context.powerUser[name] = null;
            await expect(refreshed.bridge.refresh()).rejects.toThrow('failed closed');
            expect(() => refreshed.bridge.getMessageEditSettings()).toThrow('failed closed');
            expect(refreshed.commits()).toEqual([]);
        }
    });
    test.each(['auto_scroll_chat_to_bottom', 'waifuMode'])('fences malformed source scroll preference %s on read and refresh', async name => {
        const f = fixture(); f.state.context.powerUser[name] = 'false';
        await f.bridge.initialize(); expect(() => f.bridge.getChatScrollSetting(name)).toThrow('failed closed');
        const refreshed = fixture(); await refreshed.bridge.initialize(); refreshed.state.context.powerUser[name] = null;
        await expect(refreshed.bridge.refresh()).rejects.toThrow('failed closed');
        expect(() => refreshed.bridge.getChatScrollSetting(name)).toThrow('failed closed'); expect(refreshed.commits()).toEqual([]);
    });
    test.each(['list', 'gallery', '', 'unrecognized'])('retains and refreshes source media display %j without saving variables', async value => {
        const f = fixture(); f.state.context.powerUser.media_display = value;
        await f.bridge.initialize(); expect(f.bridge.getMediaDisplaySetting()).toBe(value);
        f.state.context.powerUser.media_display = value === 'gallery' ? 'list' : 'gallery';
        await f.bridge.refresh(); expect(f.bridge.getMediaDisplaySetting()).toBe(value === 'gallery' ? 'list' : 'gallery');
        expect(f.commits()).toEqual([]);
    });
    test.each([undefined, null, 0, false, {}])('fences malformed source media display %j on read and refresh', async value => {
        const f = fixture(); f.state.context.powerUser.media_display = value;
        await f.bridge.initialize(); expect(() => f.bridge.getMediaDisplaySetting()).toThrow('failed closed');
        const refreshed = fixture(); await refreshed.bridge.initialize(); refreshed.state.context.powerUser.media_display = value;
        await expect(refreshed.bridge.refresh()).rejects.toThrow('failed closed');
        expect(() => refreshed.bridge.getMediaDisplaySetting()).toThrow('failed closed'); expect(refreshed.commits()).toEqual([]);
    });

    test('a malformed refreshed Enter preference fences the browser rather than submitting text', async () => {
        const f = fixture();
        await f.bridge.initialize();
        f.state.context.powerUser.send_on_enter = '1';
        await expect(f.bridge.refresh()).rejects.toThrow('failed closed');
        expect(() => f.bridge.getSendOnEnterSetting()).toThrow('failed closed');
        expect(f.commits()).toEqual([]);
    });

    test.each([true, false])('engine=%s uses the real instruct example parser', async experimental => {
        const f = fixture({ experimental, configuration: { mainApi: 'textgenerationwebui', powerUser: { instruct: { enabled: true, input_sequence: 'IN', output_sequence: 'OUT', wrap: true }, context: {}, sysprompt: { enabled: true } } } });
        await f.bridge.initialize();
        expect(f.bridge.substituteParams('{{mesExamples}}')).toBe('IN\nHelloOUT\nHi');
        await f.bridge.flush();
    });
});

describe('Helper and source generation callback variable snapshots', () => {
    test.each([true, false].flatMap(experimental => ['generate', 'generateRaw'].map(method => [experimental, method])))('engine=%s %s scopes all callbacks and refreshes only native publication epochs', async (experimental, method) => {
        jest.useFakeTimers();
        const f = fixture({ experimental });
        const event = (callbackId, name, args, macroEpoch) => ({ state: 'callback', callbackId, kind: 'event', event: name, args, macroEpoch });
        const entries = [
            event('requested', 'js_generation_requested', ['helper', method, {}], 0),
            { state: 'callback', callbackId: 'filter', kind: 'filter', macroEpoch: 0 },
            event('started', 'js_generation_started', ['helper'], 1),
            event('settings', 'chat_completion_settings_ready', [{ temperature: 1 }], 1),
            ...Array.from({ length: 4 }, (_, index) => event(`stream-${index}`, 'js_stream_token_received_incrementally', [`stream-${index}`, 'helper'], 1)),
            event('before-end', 'js_generation_before_end', [{ message: 'answer' }, 'helper'], 2),
            event('ended', 'js_generation_ended', ['answer', 'helper'], 2),
        ];
        const replies = [...entries.slice(0, 5), structuredClone(entries[4]), ...entries.slice(5), { state: 'done', result: 'answer' }];
        const seen = [], acknowledged = [];
        const effect = async callbackId => {
            seen.push({ callbackId, variables: f.bridge.substituteParams('{{getvar::count}}/{{getglobalvar::shared}}') });
            await Promise.resolve();
            f.bridge.substituteParams(`{{incvar::count}}{{setglobalvar::shared::${callbackId}}}`);
        };
        const filter = jest.fn(async () => { await effect('filter'); return true; });
        const generation = await browserGeneration(f, {
            replies,
            async onEmit(name, first) {
                const callbackId = name === 'js_generation_requested' ? 'requested' : name === 'js_generation_started' ? 'started'
                    : name === 'chat_completion_settings_ready' ? 'settings' : name === 'js_generation_before_end' ? 'before-end'
                    : name === 'js_generation_ended' ? 'ended' : first;
                await effect(callbackId);
            },
            onPoll(reply) {
                const native = reply.callbackId === 'requested' ? [10, 'native-0'] : reply.callbackId === 'started' ? [100, 'native-1'] : reply.callbackId === 'before-end' ? [200, 'native-2'] : undefined;
                if (native) {
                    f.state.chat = { revision: `chat:${native[1]}`, variables: { count: native[0] } };
                    f.state.global = { ...f.state.global, revision: `global:${native[1]}`, variables: { shared: native[1] } };
                }
                if (reply.kind === 'filter') reply.filterId = generation.calls.find(call => call.operation === 'generation.start').args.config.injects[0].filter.__nativeGenerationFilter;
            },
            onAck(args) {
                expect(args.ok).toBe(true);
                acknowledged.push({ callbackId: args.callbackId, count: f.state.chat.variables.count, shared: f.state.global.variables.shared });
            },
        });
        const result = generation.window.TavernHelper[method]({ generation_id: 'helper', injects: [{ content: 'injected', filter }] });
        void result.catch(() => {});
        await jest.advanceTimersByTimeAsync(1000);
        await expect(result).resolves.toBe('answer');
        expect(seen).toEqual([
            { callbackId: 'requested', variables: '10/native-0' }, { callbackId: 'filter', variables: '11/requested' },
            { callbackId: 'started', variables: '100/native-1' }, { callbackId: 'settings', variables: '101/started' },
            { callbackId: 'stream-0', variables: '102/settings' }, { callbackId: 'stream-1', variables: '103/stream-0' },
            { callbackId: 'stream-2', variables: '104/stream-1' }, { callbackId: 'stream-3', variables: '105/stream-2' },
            { callbackId: 'before-end', variables: '200/native-2' }, { callbackId: 'ended', variables: '201/before-end' },
        ]);
        expect(acknowledged).toEqual(entries.map((entry, index) => ({ callbackId: entry.callbackId, count: [11, 12, 101, 102, 103, 104, 105, 106, 201, 202][index], shared: entry.callbackId })));
        expect(filter).toHaveBeenCalledTimes(1);
        const invocationId = generation.calls.find(call => call.operation === 'generation.start').args.invocationId;
        expect(f.commits().map(call => call.args.generation)).toEqual(entries.flatMap(entry => [
            { invocationId, callbackId: entry.callbackId }, { invocationId, callbackId: entry.callbackId },
        ]));
        expect(generation.withCallback.mock.calls.map(([, , refresh]) => refresh)).toEqual([true, false, true, false, false, false, false, false, true, false]);
        expect(f.calls.filter(call => call.operation === 'macro.snapshot').map(call => call.args)).toEqual([{}, {}, {}, {}]);
        expect(f.bridge.getVariables('chat')).toEqual({ count: 202 });
        expect(f.bridge.getVariables('global')).toEqual({ shared: 'ended' });
        const expectedRevision = f.state.chat.revision;
        f.bridge.substituteParams('{{incvar::count}}');
        await f.bridge.flush();
        expect(f.commits().at(-1).args).toEqual({ scope: 'chat', expectedRevision, variables: { count: 203 } });
    });

    test.each(['rejected', 'cancelled', 'late'])('%s Helper callback effects retain their token and cannot retry as ordinary writes', async outcome => {
        jest.useFakeTimers();
        let resume, denied = false;
        const suspended = new Promise(resolve => { resume = resolve; });
        const f = fixture({ onCommit(_args, success) {
            if (denied) throw Error('Callback is no longer writable');
            return success();
        } });
        const replies = [{ state: 'callback', callbackId: 'suspended', kind: 'event', event: 'js_generation_started', args: ['helper'], macroEpoch: 0 }];
        const listener = jest.fn(async event => {
            if (event !== 'js_generation_started') return;
            await suspended;
            f.bridge.substituteParams('{{incvar::count}}{{setglobalvar::shared::late}}');
        });
        const generation = await browserGeneration(f, { replies, onEmit: listener });
        const result = generation.window.TavernHelper.generate({ generation_id: 'helper' });
        void result.catch(() => {});
        await jest.advanceTimersByTimeAsync(0);
        const invocationId = generation.calls.find(call => call.operation === 'generation.start').args.invocationId;
        denied = true;
        if (outcome === 'cancelled') {
            generation.window.TavernHelper.stopGenerationById('helper');
            await expect(result).rejects.toThrow('cancelled');
        } else if (outcome === 'late') {
            replies.push({ state: 'error', error: { message: 'Native callback expired' } });
            await jest.advanceTimersByTimeAsync(50);
            await expect(result).rejects.toThrow('Native callback expired');
        }
        resume();
        await jest.advanceTimersByTimeAsync(0);
        if (outcome === 'rejected') {
            expect(generation.calls.filter(call => call.operation === 'generation.ack').map(call => call.args)).toEqual([
                { invocationId, callbackId: 'suspended', ok: false, error: expect.stringContaining('failed closed') },
            ]);
            replies.push({ state: 'error', error: { message: 'Callback rejected' } });
            await jest.advanceTimersByTimeAsync(50);
            await expect(result).rejects.toThrow('Callback rejected');
        } else expect(generation.calls.filter(call => call.operation === 'generation.ack')).toEqual([]);
        expect(listener.mock.calls.filter(([event]) => event === 'js_generation_started')).toHaveLength(1);
        expect(f.commits().map(call => call.args.generation)).toEqual(outcome === 'rejected' ? [{ invocationId, callbackId: 'suspended' }] : []);
        expect(f.state.chat.variables).toEqual({ count: 2 });
        expect(f.state.global.variables).toEqual({ shared: 'old' });
        if (outcome === 'rejected') {
            expect(() => f.bridge.substituteParams('{{incvar::count}}')).toThrow('failed closed');
            await expect(f.bridge.flush()).rejects.toThrow('failed closed');
            expect(f.commits()).toHaveLength(1);
        } else {
            expect(f.bridge.substituteParams('{{getvar::count}}/{{getglobalvar::shared}}')).toBe('2/old');
            await f.bridge.flush();
            expect(f.commits()).toEqual([]);
        }
    });

    test.each([true, false].flatMap(experimental => ['generate', 'generateRaw'].flatMap(method => ['stop', 'terminal'].map(outcome => [experimental, method, outcome]))))('engine=%s %s %s frees a cancelled listener lane without lending late effects a new token', async (experimental, method, outcome) => {
        jest.useFakeTimers();
        const f = fixture({ experimental });
        let resume, entered = 0, lateError;
        const suspended = new Promise(resolve => { resume = resolve; });
        const event = (callbackId, id) => ({ state: 'callback', callbackId, kind: 'event', event: 'js_generation_requested', args: [id, method, {}], macroEpoch: 0 });
        const replies = [event('cancelled', 'old')];
        const generation = await browserGeneration(f, { replies, async onEmit(name) {
            if (name !== 'js_generation_requested') return;
            entered++;
            if (entered === 1) {
                await suspended;
                try { f.bridge.substituteParams('{{setvar::count::900}}{{setglobalvar::shared::late}}'); }
                catch (error) { lateError = error; }
            } else if (entered === 2) {
                expect(() => f.bridge.substituteParams('{{char}}')).toThrow('cancelled source callback');
                for (const scope of ['chat', 'global']) expect(() => f.bridge.replaceVariables(scope, { escaped: true })).toThrow('cancelled source callback');
            } else f.bridge.substituteParams('{{incvar::count}}{{setglobalvar::shared::current}}');
        } });
        const first = generation.window.TavernHelper[method]({ generation_id: 'old' });
        void first.catch(() => {});
        await jest.advanceTimersByTimeAsync(0);
        if (outcome === 'stop') {
            expect(generation.window.TavernHelper.stopGenerationById('old')).toBe(true);
            await expect(first).rejects.toThrow('cancelled');
        } else {
            replies.push({ state: 'error', error: { message: 'Native cancelled' } });
            await jest.advanceTimersByTimeAsync(50);
            await expect(first).rejects.toThrow('Native cancelled');
        }
        await jest.advanceTimersByTimeAsync(0);
        replies.push(event('next', 'next'), { state: 'done', result: 'next answer' });
        const next = generation.window.TavernHelper[method]({ generation_id: 'next' });
        void next.catch(() => {});
        await jest.advanceTimersByTimeAsync(150);
        await expect(next).resolves.toBe('next answer');
        expect(entered).toBe(2);
        expect(f.state.chat.variables).toEqual({ count: 2 });
        expect(f.state.global.variables).toEqual({ shared: 'old' });
        expect(f.commits()).toEqual([]);
        resume();
        await jest.advanceTimersByTimeAsync(0);
        expect(lateError?.message).toContain('cancelled source callback');
        expect(f.commits()).toEqual([]);
        replies.push(event('current', 'current'), { state: 'done', result: 'current answer' });
        const current = generation.window.TavernHelper[method]({ generation_id: 'current' });
        void current.catch(() => {});
        await jest.advanceTimersByTimeAsync(150);
        await expect(current).resolves.toBe('current answer');
        expect(f.state.chat.variables).toEqual({ count: 3 });
        expect(f.state.global.variables).toEqual({ shared: 'current' });
        const currentId = generation.calls.filter(call => call.operation === 'generation.start').at(-1).args.invocationId;
        expect(f.commits().map(call => call.args.generation)).toEqual([{ invocationId: currentId, callbackId: 'current' }, { invocationId: currentId, callbackId: 'current' }]);
        expect(generation.calls.filter(call => call.operation === 'generation.ack').map(call => call.args.callbackId)).toEqual(['next', 'current']);
    });

    test.each(['generateSourceRaw', 'generateSourceRawData'])('%s snapshot failure never reruns synchronous prompt construction or listeners', async method => {
        jest.useFakeTimers();
        const f = fixture();
        const entry = { state: 'callback', callbackId: 'prompt', kind: 'event', event: 'chat_completion_prompt_ready', args: [{ chat: [], dryRun: false }], macroEpoch: 0 };
        const listener = jest.fn();
        const generation = await browserGeneration(f, { replies: [entry, structuredClone(entry), { state: 'error', error: { message: 'Snapshot refresh failed' } }], onEmit: listener });
        f.state.global.experimental = false;
        const prompt = [{ role: 'user', content: 'Original prompt' }], row = prompt[0];
        const result = generation.bridge[method]({ prompt });
        void result.catch(() => {});
        await jest.advanceTimersByTimeAsync(150);
        await expect(result).rejects.toThrow('Snapshot refresh failed');
        expect(generation.source.createRawPrompt).toHaveBeenCalledTimes(1);
        expect(generation.withCallback).toHaveBeenCalledTimes(1);
        expect(listener).not.toHaveBeenCalled();
        expect(prompt).toEqual([{ role: 'user', content: 'Original prompt' }]);
        expect(prompt[0]).toBe(row);
        expect(generation.calls.filter(call => call.operation === 'generation.ack').map(call => call.args)).toEqual([
            { invocationId: expect.any(String), callbackId: 'prompt', ok: false, error: expect.stringContaining('failed closed') },
        ]);
        expect(f.commits()).toEqual([]);
        expect(f.calls.filter(call => call.operation === 'macro.snapshot').map(call => call.args)).toEqual([{}, {}]);
    });
});

describe('bounded native public browser macro frame configuration', () => {
    test.each([
        ['openai', 'gpt-4.1', 'gpt-4.1'], ['custom', 'project', 'project'], ['azure_openai', '', 'gpt-3.5-turbo'],
        ['openrouter', 'OR_Website', 'gpt-3.5-turbo'], ['openrouter', 'anthropic/claude-3', 'claude'],
        ['makersuite', 'gemini', 'gemma'], ['mistralai', 'pixtral', 'nemo'], ['cohere', 'command-a-03', 'command-a'],
        ['workers_ai', 'llama-4', 'llama3'], ['minimax', 'unknown', 'gpt-3.5-turbo'],
    ])('browser snapshot selects %s tokenizer from saved public model without connecting', async (source, model, expected) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-browser-tokenizer-')); roots.push(root);
        const directories = { root, extensions: path.join(root, 'extensions') };
        const settings = { main_api: 'openai', oai_settings: { chat_completion_source: source, [source === 'makersuite' ? 'google_model' : source + '_model']: model } };
        writeSettings(directories, settings);
        const session = { directories, settings, userName: 'Reader', extensionSettings: {} };
        const before = fs.readFileSync(path.join(root, SETTINGS_FILE), 'utf8');
        expect((await readBrowserMacroContext(session, {})).tokenizerModel).toBe(expected);
        if (source === 'openrouter') {
            settings.main_api = 'textgenerationwebui'; writeSettings(directories, settings);
            expect((await readBrowserMacroContext(session, {})).tokenizerModel).toBe('gpt-3.5-turbo');
        } else expect(fs.readFileSync(path.join(root, SETTINGS_FILE), 'utf8')).toBe(before);
    });
    test.each([
        ['kobold', '', 16384, 16384], ['koboldhorde', '', 16384, 16384], ['textgenerationwebui', '', 16384, 16384],
        ['novel', 'other', 16384, 16384], ['novel', 'clio-v1', 16384, 8192], ['novel', 'kayra-v1', 16384, 8192],
        ['novel', 'erato-v1', 16384, 8182], ['novel', 'erato-v1', 5, -5],
    ])('source %s %s budget derives from the saved slider %s, not OpenAI limits or unobserved subscription claims', async (api, model, slider, expected) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-browser-budget-')); roots.push(root);
        const directories = { root, extensions: path.join(root, 'extensions') };
        const settings = { main_api: api, max_context: slider, amount_gen: 200, _novelTier: 1,
            nai_settings: { model_novel: model }, oai_settings: { chat_completion_source: 'custom', openai_max_context: 1, openai_max_tokens: 0 } };
        writeSettings(directories, settings);
        const before = fs.readFileSync(path.join(root, SETTINGS_FILE), 'utf8');
        const configuration = await readBrowserMacroContext({ directories, settings, userName: 'Reader', extensionSettings: {} }, {});
        expect(configuration).toMatchObject({ maxContext: expected, maxResponse: 200 });
        const f = fixture({ configuration }); await f.bridge.initialize();
        expect(f.bridge.getTokenLimit('maxContext')).toBe(expected); expect(f.bridge.getTokenLimit('maxResponse')).toBe(200);
        expect(f.bridge.substituteParams('{{maxContextTokens}}/{{maxResponse}}/{{maxPromptTokens}}')).toBe(`${expected}/200/${expected - 200}`);
        expect(fs.readFileSync(path.join(root, SETTINGS_FILE), 'utf8')).toBe(before);
        expect(configuration).not.toHaveProperty('_novelTier');
    });
    test('derives actual settings and excludes variables, duplicate snapshots, credentials and endpoints', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-browser-macro-')); roots.push(root);
        const directories = { root, extensions: path.join(root, 'extensions') };
        const settings = {
            main_api: 'openai',
            oai_settings: { chat_completion_source: 'custom', custom_model: 'Configured custom model', custom_url: 'http://private.invalid/v1', api_key_custom: 'secret-key', custom_include_headers: 'secret-header', openai_max_context: 8192, openai_max_tokens: 256 },
            power_user: { send_on_enter: -1, never_resize_avatars: true, experimental_macro_engine: false, persona_description: 'Actual persona', user_prompt_bias: 'Actual {{char}} bias', private_url: 'http://private.invalid', instruct: { enabled: true, input_sequence: 'Input', authorization: 'secret-auth' }, context: { example_separator: 'Actual separator', custom_url: 'http://private.invalid' }, sysprompt: { enabled: true, content: 'Actual system', api_key: 'secret-system' } },
            extension_settings: { variables: { global: { secretVariable: 'not transported twice' } }, note: { default: 'Account note', defaultInterval: 2, defaultDepth: 3, allowWIScan: true, private_url: 'http://private.invalid', chara: [{ name: 'Aria', prompt: 'Character note', position: 1, useChara: true, api_key: 'secret-note' }] } },
        };
        settings.power_user.auto_scroll_chat_to_bottom = false; settings.power_user.waifuMode = true;
        Object.assign(settings.power_user, { custom_css: 'private-styles', main_text_color: 'rgba(1, 2, 3, 0.4)', shadow_color: 'url(private-image)', chat_width: 73, avatar_style: 3 });
        settings.power_user.media_display = 'gallery';
        settings.power_user.streaming_fps = 72; settings.power_user.stream_fade_in = true;
        settings.power_user.trim_spaces = false; settings.power_user.auto_save_msg_edits = true;
        settings.power_user.click_to_edit = true;
        settings.power_user.timestamp_model_icon = true;
        Object.assign(settings.power_user, { sort_field: 'create_date', sort_order: 'desc', sort_rule: null });
        settings.power_user.auto_continue = { enabled: true, allow_chat_completions: true, target_length: 900, api_key: 'secret-auto-continue' };
        writeSettings(directories, settings);
        const before = readSettings(directories);
        const result = await readBrowserMacroContext({ directories, settings, userName: 'Reader', extensionSettings: {} }, { characterId: 'Aria', chatId: 'Conversation' });
        expect(result.theme).toMatchObject({ properties: { '--SmartThemeBodyColor': 'rgba(1, 2, 3, 0.4)', '--SmartThemeCheckboxBgColorA': '0.4', '--sheldWidth': '73vw' }, classes: { 'rounded-avatars': true } });
        expect(JSON.stringify(result)).not.toMatch(/private-styles|private-image/);
        expect(result).toMatchObject({ mainApi: 'openai', model: 'Configured custom model', maxContext: 8192, maxResponse: 256, powerUser: { persona_description: 'Actual persona', user_prompt_bias: 'Actual {{char}} bias', instruct: { enabled: true, input_sequence: 'Input' }, context: { example_separator: 'Actual separator' }, sysprompt: { content: 'Actual system' } } });
        expect(result.tokenizerModel).toBe('Configured custom model');
        expect(result.powerUser.send_on_enter).toBe(-1);
        expect(result.powerUser.never_resize_avatars).toBe(true);
        expect(result.powerUser.auto_scroll_chat_to_bottom).toBe(false); expect(result.powerUser.waifuMode).toBe(true);
        expect(result.powerUser.media_display).toBe('gallery');
        expect(result.powerUser.streaming_fps).toBe(72); expect(result.powerUser.stream_fade_in).toBe(true);
        expect(result.powerUser.trim_spaces).toBe(false); expect(result.powerUser.auto_save_msg_edits).toBe(true);
        expect(result.powerUser.click_to_edit).toBe(true);
        expect(result.powerUser.timestamp_model_icon).toBe(true);
        expect(result.powerUser).toMatchObject({ sort_field: 'create_date', sort_order: 'desc', sort_rule: null });
        expect(result.powerUser.auto_continue).toEqual({ enabled: true, allow_chat_completions: true, target_length: 900 });
        expect(result.authorNote).toEqual({ default: 'Account note', defaultInterval: 2, defaultDepth: 3, allowWIScan: true, chara: [{ name: 'Aria', prompt: 'Character note', position: 1, useChara: true }] });
        expect(JSON.stringify(result.authorNote)).not.toContain('secret-note');
        const serialized = JSON.stringify(result);
        for (const excluded of ['secret-key', 'secret-header', 'secret-auth', 'secret-system', 'private.invalid', 'secretVariable', 'experimental_macro_engine', 'chatMetadata', 'metadata', 'characters', 'variables']) expect(serialized).not.toContain(excluded);
        expect(readSettings(directories)).toEqual(before);
        delete settings.power_user.send_on_enter; delete settings.power_user.never_resize_avatars; writeSettings(directories, settings);
        delete settings.power_user.auto_scroll_chat_to_bottom; delete settings.power_user.waifuMode; writeSettings(directories, settings);
        delete settings.power_user.media_display; writeSettings(directories, settings);
        delete settings.power_user.streaming_fps; delete settings.power_user.stream_fade_in; writeSettings(directories, settings);
        delete settings.power_user.trim_spaces; delete settings.power_user.auto_save_msg_edits; writeSettings(directories, settings);
        delete settings.power_user.click_to_edit; writeSettings(directories, settings);
        delete settings.power_user.timestamp_model_icon; writeSettings(directories, settings);
        delete settings.power_user.auto_continue; writeSettings(directories, settings);
        delete settings.power_user.sort_field; delete settings.power_user.sort_order; delete settings.power_user.sort_rule; writeSettings(directories, settings);
        const stored = fs.readFileSync(path.join(root, SETTINGS_FILE), 'utf8');
        const defaults = await readBrowserMacroContext({ directories, settings, userName: 'Reader', extensionSettings: {} }, {});
        expect(defaults.powerUser.send_on_enter).toBe(0);
        expect(defaults.powerUser.never_resize_avatars).toBe(false);
        expect(defaults.powerUser.auto_scroll_chat_to_bottom).toBe(true); expect(defaults.powerUser.waifuMode).toBe(false);
        expect(defaults.powerUser.media_display).toBe('list');
        expect(defaults.powerUser.streaming_fps).toBe(30); expect(defaults.powerUser.stream_fade_in).toBe(false);
        expect(defaults.powerUser.trim_spaces).toBe(true); expect(defaults.powerUser.auto_save_msg_edits).toBe(false);
        expect(defaults.powerUser.click_to_edit).toBe(false);
        expect(defaults.powerUser.timestamp_model_icon).toBe(true); // The packaged account default overrides the source initializer.
        expect(defaults.powerUser).toMatchObject({ sort_field: 'name', sort_order: 'asc', sort_rule: null });
        expect(defaults.powerUser.auto_continue).toEqual({ enabled: false, allow_chat_completions: false, target_length: 400 });
        expect(fs.readFileSync(path.join(root, SETTINGS_FILE), 'utf8')).toBe(stored);
        settings.power_user.persona_description = 'x'.repeat(65_537); writeSettings(directories, settings);
        await expect(readBrowserMacroContext({ directories, settings, userName: 'Reader', extensionSettings: {} }, {})).rejects.toThrow('64 KiB');
        delete settings.power_user.persona_description;
        for (const [key, invalid] of [['streaming_fps', '72'], ['stream_fade_in', 1], ['trim_spaces', 'false'], ['auto_save_msg_edits', 1], ['click_to_edit', 'true'], ['timestamp_model_icon', 'false'], ['sort_field', 1], ['sort_order', false], ['sort_rule', {}]]) {
            settings.power_user[key] = invalid; writeSettings(directories, settings);
            await expect(readBrowserMacroContext({ directories, settings, userName: 'Reader', extensionSettings: {} }, {})).rejects.toThrow(key);
            delete settings.power_user[key];
        }
        settings.extension_settings.note = { default: null, defaultDepth: null, allowWIScan: null }; writeSettings(directories, settings);
        expect((await readBrowserMacroContext({ directories, settings, userName: 'Reader', extensionSettings: {} }, {})).authorNote).toEqual({ chara: [] });
        settings.extension_settings.note.chara = Array(512).fill({ name: 'Aria', prompt: 'Note' }); writeSettings(directories, settings);
        expect((await readBrowserMacroContext({ directories, settings, userName: 'Reader', extensionSettings: {} }, {})).authorNote.chara).toHaveLength(512);
        settings.extension_settings.note.chara = Array(20).fill({ name: 'Aria', prompt: 'x'.repeat(60_000) }); writeSettings(directories, settings);
        await expect(readBrowserMacroContext({ directories, settings, userName: 'Reader', extensionSettings: {} }, {})).rejects.toThrow('1 MiB');
        settings.extension_settings.note.chara = Array(513).fill({}); writeSettings(directories, settings);
        await expect(readBrowserMacroContext({ directories, settings, userName: 'Reader', extensionSettings: {} }, {})).rejects.toThrow('512');
    });
    test.each([undefined, false, true])('derives legacy document click editing without overwriting explicit %p or persisting migration', async clickToEdit => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-browser-click-edit-')); roots.push(root);
        const directories = { root, extensions: path.join(root, 'extensions') };
        const settings = { power_user: { chat_display: 2, ...(clickToEdit === undefined ? {} : { click_to_edit: clickToEdit }) } };
        writeSettings(directories, settings); const before = fs.readFileSync(path.join(root, SETTINGS_FILE), 'utf8');
        const result = await readBrowserMacroContext({ directories, settings, userName: 'Reader', extensionSettings: {} }, {});
        expect(result.powerUser.click_to_edit).toBe(clickToEdit ?? true);
        expect(fs.readFileSync(path.join(root, SETTINGS_FILE), 'utf8')).toBe(before);
    });
});
