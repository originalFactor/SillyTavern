import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { Blob, File } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { createNativeFunctionToolRegistry } from '../dist/src/headless/tavern-helper-function-tools.js';
import { createNativeGenerationApi, collectNativeHelperExtensionPrompts, MAX_NATIVE_STREAM_BACKLOG_CALLBACKS, MAX_NATIVE_STREAM_BACKLOG_CHARACTERS } from '../dist/src/headless/tavern-helper-generation.js';
import { validateGenerationInput } from '../dist/src/headless/generation-input.js';
import { createNativeResourceApi } from '../dist/src/headless/tavern-helper-resource-api.js';
import { createMacroContext } from '../dist/src/headless/macros.js';
import { cancel, clearGenerations, createGeneration, getGeneration, getGenerationByClient, listGenerations, subscribeGenerationProgress } from '../dist/src/headless/generation-store.js';
import { runGeneration } from '../dist/src/headless/runtime.js';
import { runGroupGeneration } from '../dist/src/headless/group-runtime.js';
import { createSession, readChat, readSettings, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { prepareProviderSession } from '../dist/src/headless/provider.js';
import { claimClientToolBatch, claimClientToolCall, submitClientToolCallResult } from '../dist/src/headless/client-tools.js';
import { armTavernHelperQuickReplyAutomation, emitTavernHelperRuntimeEvent, readTavernHelperQuickReplyAutomation, readTavernHelperRuntimeMode, readTavernHelperScriptLogs, restartTavernHelperScript, setTavernHelperRuntimeMode, startTavernHelperRuntime, stopTavernHelperRuntime, stopAllTavernHelperRuntimes } from '../dist/src/headless/tavern-helper-runtime.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { write as writePng } from '../dist/src/character-card-parser.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { resolveMessageBias } from '../dist/src/headless/message-bias.js';
import { readHelperMacroConversation } from '../dist/src/headless/tavern-helper-context.js';
import { createNativeVariableApi } from '../dist/src/headless/tavern-helper-variables.js';
import { createNativeBuiltinApi } from '../dist/src/headless/tavern-helper-builtin.js';
import { SourceImageJimp as Jimp } from '../dist/src/headless/source-image-codecs.js';
import { inspectSourceImage } from '../dist/src/headless/source-image.js';
import { buildPrompt } from '../dist/src/headless/prompt.js';
import { PROVIDER_PROFILES } from '../dist/src/headless/provider-connections.js';
import { saveNativeScriptInjection } from '../dist/src/headless/tavern-helper-script-injections.js';

import { mutateProxyPreset, readProxyPresets } from '../dist/src/headless/proxy-presets.js';
const initial = [{ chat_metadata: {} }, { name: 'Aria', is_user: false, mes: 'Greeting' }];
const selection = { characterId: 'Aria', chatId: 'Chat' };
const inputBoundaryPreset = {
    prompts: [{ identifier: 'main', role: 'system', content: 'Main', system_prompt: true }, { identifier: 'worldInfoBefore', marker: true }, { identifier: 'chatHistory', marker: true }],
    prompt_order: [{ character_id: 100001, order: ['main', 'worldInfoBefore', 'chatHistory'].map(identifier => ({ identifier, enabled: true })) }],
};
const secret = 'native-generation-test-credential';
const oldEnvironment = { ...process.env };
let root, directories, server, sourceRequest, route, modelRoute, calls, models, bodies, bridges, work, clockCleanup;
let bmpImageBytes;

function deferred() {
    let resolve;
    const promise = new Promise(value => { resolve = value; });
    return { promise, resolve };
}
const token = (content, reasoning) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { ...(content ? { content } : {}), ...(reasoning ? { reasoning_content: reasoning } : {}) } }] })}\n\n`;
const terminal = 'data: [DONE]\n\n';

beforeAll(async () => {
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    bmpImageBytes = await new Jimp({ width: 8, height: 4, color: 0x4b8fdfff }).getBuffer('image/bmp');
});
beforeEach(async () => {
    process.env.SILLYTAVERN_API_V1_HEADLESSPLUGINS = 'true';
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-native-helper-generation-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const dir of Object.values(directories)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Aria', description: 'Guide' })));
    fs.mkdirSync(path.join(directories.chats, 'Aria'), { recursive: true });
    writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), initial);
    calls = 0; models = 0; bodies = []; bridges = []; work = [];
    clockCleanup = undefined;
    route = (_req, res) => res.type('text/event-stream').end(token('Reply', 'Plan') + terminal);
    modelRoute = (_req, res) => res.json({ data: [{ id: 'z-model' }, { id: 'a-model' }, { id: 'z-model' }] });
    const app = express();
    app.use(express.json());
    app.post(['/v1/chat/completions', '/v1/messages', /^\/v1beta\/models\/[^/]+:(?:streamGenerateContent|generateContent)$/, /^\/v1\/publishers\/google\/models\/[^/]+:(?:streamGenerateContent|generateContent)$/, /^\/openai\/deployments\/[^/]+\/chat\/completions$/], (req, res) => { calls++; bodies.push(req.body); route(req, res); });
    app.get('/v1/models', (req, res) => { models++; modelRoute(req, res); });
    app.use('/api/v1', (req, _res, next) => { req.user = sourceRequest.user; next(); }, router);
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    sourceRequest = { user: { directories, profile: { handle: 'native-generation-owner' } }, headers: {} };
    const { SECRET_KEYS, writeSecret } = await import('../dist/src/endpoints/secrets.js');
    writeSecret({ root }, SECRET_KEYS.CUSTOM, secret);
    writeSettings(directories, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_url: `http://127.0.0.1:${server.address().port}/v1`, custom_model: 'gpt-4' }, extension_settings: { untouched: { keep: true } } });
});
afterEach(async () => {
    await stopAllTavernHelperRuntimes();
    for (const bridge of bridges) bridge.dispose();
    await Promise.allSettled(work);
    clockCleanup?.();
    clearGenerations();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    process.env = { ...oldEnvironment };
});
function owner(onEmit, options, selected = selection) {
    let active = true;
    const events = [], diagnostics = [];
    const host = {
        session: () => createSession(sourceRequest),
        selection: () => ({ ...selected }),
        assertActive() { if (!active) throw new Error('Owner is no longer active.'); },
        async emit(event, args) { events.push({ event, args }); await onEmit?.(event, args); },
        diagnostic(message) { diagnostics.push(message); },
    };
    const substitute = selected.groupId ? text => {
        const context = readHelperMacroConversation(host.session(), selected);
        return createMacroContext(host.session(), context.character, context.chat, context.options).expand(text);
    } : substituteMacros;
    const bridge = createNativeGenerationApi(host, sourceRequest, substitute, options);
    bridges.push(bridge);
    return { ...bridge, host, events, diagnostics, lose() { active = false; } };
}
function start(api, config, method = 'generate') {
    const promise = api[method](config);
    work.push(promise);
    // The test may intentionally keep a provider/hook pending before observing
    // the rejection; attach a handler immediately, without changing its result.
    void promise.catch(() => {});
    return promise;
}
function records(selected = selection) {
    return listGenerations('native-generation-owner', directories, { characterId: selected.groupId ?? selected.characterId, chatId: selected.chatId, targetKind: selected.groupId ? 'group' : 'character', limit: 100 }).generations;
}
function savedChat() { return readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')); }
function substituteMacros(text) {
    return createMacroContext(createSession(sourceRequest), { name: 'Aria', description: 'Guide' }, savedChat(), selection).expand(text);
}

// Advance only on parsed provider packets, not TCP reads or worker scheduling.
function clockFrames(step = 50) {
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const subscriptions = [];
    clockCleanup = () => { for (const unsubscribe of subscriptions) unsubscribe(); clock.mockRestore(); };
    return record => { subscriptions.push(subscribeGenerationProgress(record, () => { now += step; })); };
}

// Real native session, prompt worker, admission/journal and provider dispatch;
// only the provider endpoint is a local deterministic fixture.
describe('native Tavern Helper generation bridge', () => {
    function groupFixture(header = false, messages = [{ name: 'Historical outsider', is_user: false, mes: 'Group history', original_avatar: 'missing.png', extra: { opaque: true } }]) {
        const selected = { groupId: 'team', chatId: 'shared' };
        const group = { name: 'Idle group', members: ['Aria.png', 'missing.png'], disabled_members: ['Aria.png'], chat_id: 'shared', chats: ['shared'], activation_strategy: 1, generation_mode: 1 };
        fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify(group));
        fs.writeFileSync(path.join(directories.groups, 'other.json'), JSON.stringify({ ...group, name: 'Other group' }));
        const file = path.join(directories.groupChats, 'shared.jsonl');
        writeChat(file, [...(header ? [{ user_name: 'User', chat_metadata: { keep: true, variables: { retained: 'yes' } }, future: 'header' }] : []), ...messages]);
        route = (req, res) => req.body.stream
            ? res.type('text/event-stream').end(token('Reply', 'Plan') + terminal)
            : res.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'Reply', reasoning_content: 'Plan' }, finish_reason: 'stop' }] });
        return { selected, file, group, messages };
    }
    const rawGroupConfig = { user_input: 'Question char={{char}};group={{group}};unmuted={{groupNotMuted}};description={{description}}', ordered_prompts: [{ role: 'system', content: 'Literal custom {{char}}' }, 'chat_history', 'user_input'] };
    function groupVariables(host) {
        const script = { data: {} };
        return createNativeVariableApi({ ...host, script: () => script, persistScript() {}, scope() { throw Error('No selected character scope'); } });
    }
    test.each(['http', 'helper'])('consumes legacy post-processing after %s preset activation without rewriting its file', async method => {
        const file = path.join(directories.openAI_Settings, 'Legacy request.json');
        fs.writeFileSync(file, JSON.stringify({ custom_prompt_post_processing: 'claude', image_inlining: false, claude_use_sysprompt: true }));
        const bytes = fs.readFileSync(file), bridge = owner();
        const settings = readSettings(directories);
        // Helper cannot grant connection consent. Keep its migrated connection
        // value already authorized while exercising the ordinary field migration.
        if (method === 'helper') settings.oai_settings.custom_prompt_post_processing = 'merge';
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'legacy-request', name: 'Legacy request', enabled: true, content: `eventOn('legacy-request', async () => {
                await generateRaw({ user_input: 'Question', ordered_prompts: [
                    { role: 'system', content: 'First instruction' }, { role: 'system', content: 'Second instruction' }, 'user_input',
                ] });
            });`,
        }] } };
        writeSettings(directories, settings);
        if (method === 'helper') {
            await expect(createNativeResourceApi(bridge.host).loadPreset('Legacy request')).resolves.toBe(true);
        } else {
            const base = `http://127.0.0.1:${server.address().port}/api/v1`;
            const catalog = await (await fetch(base + '/presets/chat-completion')).json();
            const inspected = await (await fetch(base + '/presets/chat-completion/Legacy%20request')).json();
            const response = await fetch(base + '/presets/chat-completion/Legacy%20request/activate', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ expectedRevision: inspected.revision, expectedActiveRevision: catalog.activeRevision, allowConnectionChanges: true }) });
            expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 200 });
        }
        const session = createSession(sourceRequest);
        const mode = readTavernHelperRuntimeMode(session);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selection }, sourceRequest);
        await emitTavernHelperRuntimeEvent(session, 'legacy-request');
        expect(calls).toBe(1);
        expect(bodies[0].messages).toEqual([{ role: 'system', content: 'First instruction\n\nSecond instruction' }, { role: 'user', content: 'Question' }]);
        expect(readSettings(directories).oai_settings).toMatchObject({ custom_prompt_post_processing: 'merge', media_inlining: false, use_sysprompt: true });
        expect(fs.readFileSync(file)).toEqual(bytes);
    });
    test('native generation preference commands reach the next dispatch in the same script callback', async () => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, inputBoundaryPreset);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'preference-generation', name: 'Generation preferences', enabled: true, data: {},
            content: `eventOn('generation-preferences', async () => {
                await triggerSlash('/stop-strings ["SAVED_END"]');
                await triggerSlash('/start-reply-with Prefix');
                await generate({ user_input: 'Question', should_stream: true });
            });`,
        }] } };
        writeSettings(directories, settings);
        const session = createSession(sourceRequest), mode = readTavernHelperRuntimeMode(session);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selection }, sourceRequest);
        await emitTavernHelperRuntimeEvent(session, 'generation-preferences');
        expect(calls).toBe(1);
        expect(bodies[0].stop).toContain('SAVED_END');
        expect(bodies[0].messages.at(-1)).toEqual({ role: 'assistant', content: 'Prefix' });
    });

    test.each([false, true].flatMap(raw => [false, true].map(group => [raw, group])))('native VM shared ignore marks reach Helper history without changing chat ids (raw=%s, group=%s)', async (raw, group) => {
        const target = group ? groupFixture(false, [{ name: 'Aria', is_user: false, mes: 'Ignored history', extra: { opaque: true } }])
            : { selected: selection, file: path.join(directories.chats, 'Aria', 'Chat.jsonl') };
        if (!group) writeChat(target.file, [initial[0], { name: 'Aria', is_user: false, mes: 'Ignored history', extra: { opaque: true } }]);
        const before = fs.readFileSync(target.file), settings = readSettings(directories);
        Object.assign(settings.oai_settings, inputBoundaryPreset);
        const script = (id, content) => ({ type: 'script', id, name: id, enabled: true, data: {}, content });
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [
            script('ignore-marker', `const ctx = SillyTavern.getContext(); eventOn('ignore-mark', () => { ctx.chat[0].extra[ctx.symbols.ignore] = 'yes'; });`),
            script('ignore-consumer', `const ctx = SillyTavern.getContext(); eventOn('ignore-generate', async () => {
                if (ctx.chat.length !== 1 || ctx.chat[0].extra[ctx.symbols.ignore] !== 'yes') throw Error('Shared source flag is missing');
                await ${raw ? 'generateRaw' : 'generate'}({ user_input: 'Index={{lastMessageId}}', should_stream: false, ${raw ? "ordered_prompts: ['chat_history', 'user_input']," : ''} });
                ctx.chat[0].extra[ctx.symbols.ignore] = false;
                await ${raw ? 'generateRaw' : 'generate'}({ user_input: 'Restored', should_stream: false, ${raw ? "ordered_prompts: ['chat_history', 'user_input']," : ''} });
            });`),
        ] } };
        writeSettings(directories, settings);
        route = (_request, response) => response.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'Reply' }, finish_reason: 'stop' }] });
        const session = createSession(sourceRequest), mode = readTavernHelperRuntimeMode(session);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...target.selected }, sourceRequest);
        await emitTavernHelperRuntimeEvent(session, 'ignore-mark');
        await emitTavernHelperRuntimeEvent(session, 'ignore-generate');
        expect(calls).toBe(2);
        expect(JSON.stringify(bodies[0].messages)).not.toContain('Ignored history');
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: 'Index=0' });
        expect(JSON.stringify(bodies[1].messages)).toContain('Ignored history');
        expect(fs.readFileSync(target.file)).toEqual(before);
    });

    test.each([false, true].flatMap(isMobile => [false, true].flatMap(raw => [false, true].map(group => [isMobile, raw, group]))))('runtime device facts reach macros and dispatched Helper prompts (mobile=%s, raw=%s, group=%s)', async (isMobile, raw, group) => {
        const selected = group ? groupFixture().selected : selection;
        const settings = readSettings(directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'device-generation', name: 'Device generation', enabled: true, data: {},
            content: `eventOn('device-generation', async () => {
                const device = await triggerSlash('/is-mobile');
                const macro = substitudeMacros('{{isMobile}}');
                const result = await ${raw ? 'generateRaw' : 'generate'}({ user_input: 'Device={{isMobile}}', ${raw ? "ordered_prompts: ['user_input']," : ''} should_stream: true });
                replaceVariables({ device, macro, result }, { type: 'script' });
            });`,
        }] } };
        writeSettings(directories, settings);
        const session = createSession(sourceRequest), mode = readTavernHelperRuntimeMode(session);
        const nativeContext = { isMobile };
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selected, nativeContext }, sourceRequest);
        nativeContext.isMobile = !isMobile;
        await emitTavernHelperRuntimeEvent(session, 'device-generation');
        expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ device: String(isMobile), macro: String(isMobile), result: 'Reply' });
        expect(bodies[0].messages).toContainEqual(expect.objectContaining({ role: 'user', content: 'Device=' + isMobile }));
        expect(calls).toBe(1);
        expect(records(selected)).toEqual([expect.objectContaining({ status: 'done', committed: false })]);
    });
    test.each([false, true].flatMap(header => [false, true].map(stream => [header, stream])))('group raw is one transient call with no selected speaker (header=%s, stream=%s)', async (header, should_stream) => {
        const { selected, file } = groupFixture(header), before = fs.readFileSync(file);
        const bridge = owner(undefined, undefined, selected);
        await expect(start(bridge.api, { ...rawGroupConfig, should_stream, should_return_reasoning: true }, 'generateRaw')).resolves.toEqual({ content: 'Reply', reasoning: 'Plan' });
        expect(bodies[0].messages).toEqual(expect.arrayContaining([
            expect.objectContaining({ role: 'system', content: 'Literal custom {{char}}' }),
            expect.objectContaining({ role: 'assistant', content: 'Historical outsider: Group history' }),
            expect.objectContaining({ role: 'user', content: 'Question char=;group=Aria;unmuted=;description=' }),
        ]));
        expect(bodies[0].messages.map(message => message.content).join('\n')).not.toContain('Guide');
        expect(records(selected)).toEqual([expect.objectContaining({ targetKind: 'group', characterId: 'team', chatId: 'shared', status: 'done', committed: false })]);
        const record = getGeneration(records(selected)[0].requestId, 'native-generation-owner', directories);
        expect(record.snapshot).toMatchObject({ groupId: 'team', chatId: 'shared', messageIndex: null });
        expect(fs.readFileSync(file)).toEqual(before); expect(savedChat()).toEqual(initial); expect(calls).toBe(1);
    });
    test.each(['raw', 'named'].flatMap(mode => [false, true].map(group => [mode, group])))('%s Helper dispatch puts a literal filler before oldest-assistant history (group=%s)', async (mode, group) => {
        const messages = [{ name: 'Aria', is_user: false, mes: 'Old assistant' }, { name: 'User', is_user: true, mes: 'Newest user' }];
        const target = group ? groupFixture(true, messages) : { selected: selection, file: path.join(directories.chats, 'Aria', 'Chat.jsonl') };
        if (!group) writeChat(target.file, [initial[0], ...messages]);
        const before = fs.readFileSync(target.file), settings = readSettings(directories);
        const literal = ' FILLER {{char}}{{incvar::filler_local}}{{incglobalvar::filler_global}} ';
        Object.assign(settings.oai_settings, { names_behavior: -1, new_chat_prompt: 'BOUNDARY', new_group_chat_prompt: 'NOT_RAW_BOUNDARY', send_if_empty: literal });
        writeSettings(directories, settings);
        if (mode === 'named') fs.writeFileSync(path.join(directories.openAI_Settings, 'History fallback.json'), JSON.stringify({
            prompts: [{ identifier: 'chatHistory', marker: true }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'chatHistory', enabled: true }] }],
        }));
        const bridge = owner(undefined, undefined, target.selected);
        await expect(start(bridge.api, { user_input: 'Question', should_stream: true, ...(mode === 'named' ? { preset_name: 'History fallback' } : { ordered_prompts: ['chat_history', 'user_input'] }) }, mode === 'raw' ? 'generateRaw' : 'generate')).resolves.toBe('Reply');
        expect(bodies[0].messages).toEqual([
            { role: 'system', content: 'BOUNDARY' }, { role: 'user', content: literal }, { role: 'assistant', content: 'Old assistant' }, { role: 'user', content: 'Newest user' }, { role: 'user', content: 'Question' },
        ]);
        expect(fs.readFileSync(target.file)).toEqual(before);
        expect(readSettings(directories)).toEqual(settings);
        expect(records(target.selected)).toEqual([expect.objectContaining({ status: 'done', committed: false, drained: true })]);
        expect(calls).toBe(1);
    });
    test.each([false, true].flatMap(group => [false, true].map(stream => [group, stream])))('raw source slots and empty custom rows reach provider unchanged (group=%s stream=%s)', async (group, stream) => {
        const target = group ? groupFixture(true) : { selected: selection, file: path.join(directories.chats, 'Aria', 'Chat.jsonl') };
        if (!group) route = (req, res) => req.body.stream
            ? res.type('text/event-stream').end(token('Reply', 'Plan') + terminal)
            : res.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'Reply' }, finish_reason: 'stop' }] });
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { new_chat_prompt: '', names_behavior: -1 });
        writeSettings(directories, settings);
        const before = fs.readFileSync(target.file);
        const bridge = owner(undefined, undefined, target.selected);
        await expect(start(bridge.api, { user_input: 'Question', should_stream: stream, ordered_prompts: [
            { role: 'system', content: '' }, 'CHAT_HISTORY', { role: 'assistant', content: '' }, 'UsEr_InPuT',
        ] }, 'generateRaw')).resolves.toBe('Reply');
        expect(bodies[0].messages).toEqual([
            { role: 'assistant', content: group ? 'Group history' : 'Greeting' }, { role: 'user', content: 'Question' },
        ]);
        expect(calls).toBe(1);
        expect(fs.readFileSync(target.file)).toEqual(before);
    });
    test.each([false, true])('group raw publishes only local variable metadata and retains all rows (header=%s)', async header => {
        const { selected, file, messages } = groupFixture(header);
        const bridge = owner(undefined, undefined, selected);
        await expect(start(bridge.api, { user_input: '{{setvar::group_only::kept}}Question', ordered_prompts: ['chat_history', 'user_input'] }, 'generateRaw')).resolves.toBe('Reply');
        const saved = readChat(file);
        expect(saved.slice(1)).toEqual(messages);
        expect(saved[0].chat_metadata).toMatchObject({ variables: { group_only: 'kept', ...(header ? { retained: 'yes' } : {}) } });
        if (header) expect(saved[0]).toMatchObject({ future: 'header', user_name: 'User', chat_metadata: { keep: true } });
        expect(savedChat()).toEqual(initial); expect(calls).toBe(1);
    });
    test('group raw accepts an empty headerless conversation without synthesizing a greeting or turn', async () => {
        const { selected, file } = groupFixture(false, []);
        const bridge = owner(undefined, undefined, selected);
        await expect(start(bridge.api, { ordered_prompts: [{ role: 'user', content: 'Only call' }] }, 'generateRaw')).resolves.toBe('Reply');
        expect(fs.readFileSync(file, 'utf8')).toBe(''); expect(bodies[0].messages).toEqual([{ role: 'user', content: 'Only call' }]);
        await expect(start(bridge.api, { user_input: '{{setvar::created::yes}}Question', ordered_prompts: ['user_input'] }, 'generateRaw')).resolves.toBe('Reply');
        expect(readChat(file)).toEqual([{ chat_metadata: expect.objectContaining({ variables: { created: 'yes' } }) }]); expect(calls).toBe(2);
    });
    test('group raw never dispatches against corrupt rows or an unattached chat', async () => {
        const { selected, file, group } = groupFixture();
        fs.appendFileSync(file, '{broken\n');
        await expect(start(owner(undefined, undefined, selected).api, rawGroupConfig, 'generateRaw')).rejects.toThrow(/invalid UTF-8 or JSONL/);
        writeChat(file, [{ name: 'History', mes: 'Intact' }]);
        fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ ...group, chats: [] }));
        await expect(start(owner(undefined, undefined, selected).api, rawGroupConfig, 'generateRaw')).rejects.toThrow(/not attached/);
        expect(calls).toBe(0); expect(readChat(file)).toEqual([{ name: 'History', mes: 'Intact' }]);
    });
    test('group raw fences every group sharing the transcript and can cancel without committing', async () => {
        const { selected, file } = groupFixture(), before = fs.readFileSync(file), dispatched = deferred();
        route = () => dispatched.resolve();
        const bridge = owner(undefined, undefined, selected), other = owner(undefined, undefined, { groupId: 'other', chatId: 'shared' });
        const pending = start(bridge.api, { ...rawGroupConfig, should_stream: true, generation_id: 'group-held' }, 'generateRaw');
        await dispatched.promise;
        expect(createNativeBuiltinApi(other.host).duringGenerating()).toBe(true);
        expect(() => groupVariables(other.host).replace({ prohibited: true })).toThrow(/active generation/);
        await expect(start(other.api, rawGroupConfig, 'generateRaw')).rejects.toThrow(/active generation/);
        expect(bridge.api.stopGenerationById('group-held')).toBe(true);
        await expect(pending).rejects.toThrow(/stop|cancel/i);
        expect(records(selected)[0]).toMatchObject({ status: 'cancelled', committed: false });
        expect(fs.readFileSync(file)).toEqual(before); expect(calls).toBe(1);
    });
    test('group raw caller keys are observation-only and cannot be retargeted to a different group', async () => {
        const { selected } = groupFixture(), options = { callerKey: () => 'group-durable-key' };
        const config = { ...rawGroupConfig, generation_id: 'group-once' };
        await expect(start(owner(undefined, options, selected).api, { ...config }, 'generateRaw')).resolves.toBe('Reply');
        await expect(start(owner(undefined, options, selected).api, { ...config }, 'generateRaw')).rejects.toThrow(/already admitted/);
        await expect(start(owner(undefined, options, { groupId: 'other', chatId: 'shared' }).api, { ...config }, 'generateRaw')).rejects.toThrow(/different|conflict|reused/i);
        expect(calls).toBe(1);
    });
    test('group raw rejects retargeting during an awaited preparation callback before admission', async () => {
        const { selected } = groupFixture(), entered = deferred(), release = deferred();
        const bridge = owner(undefined, { onConfigPrepared: async () => { entered.resolve(); await release.promise; } }, selected);
        const pending = start(bridge.api, rawGroupConfig, 'generateRaw');
        await entered.promise; selected.groupId = 'other'; release.resolve();
        await expect(pending).rejects.toThrow(/stopped before admission/); expect(calls).toBe(0); expect(records(selected)).toEqual([]);
    });
    test('group message variable writes preserve headerless index zero and reject async group retargeting', async () => {
        const { selected, file, messages } = groupFixture(), bridge = owner(undefined, undefined, selected), variables = groupVariables(bridge.host);
        variables.replace({ first: true }, { type: 'message', message_id: 0 });
        expect(readChat(file)).toEqual([{ ...messages[0], variables: [{ first: true }] }]);
        const entered = deferred(), release = deferred();
        const pending = variables.update(async value => { entered.resolve(); await release.promise; return { ...value, wrong: true }; }, { type: 'message', message_id: 0 });
        await entered.promise; selected.groupId = 'other'; release.resolve();
        await expect(pending).rejects.toThrow(/Conversation changed/);
        expect(readChat(file)).toEqual([{ ...messages[0], variables: [{ first: true }] }]);
    });
    test.each([true, false])('raw Helper inserts active depth World Info once when with_depth_entries=%s', async includeDepth => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset));
        settings.world_info_settings = { world_info: { globalSelect: ['RawDepth'] }, world_info_depth: 4, world_info_min_activations: 0, world_info_recursive: false };
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.worlds, 'RawDepth.json'), JSON.stringify({ entries: {
            1: { uid: 1, key: ['depth trigger'], keysecondary: [], content: 'Raw depth lore once', position: 4, depth: 0, role: 0, order: 10, probability: 100, useProbability: true },
        } }));
        await expect(start(owner().api, { user_input: 'depth trigger', ordered_prompts: ['world_info_before', 'chat_history', 'user_input'], overrides: { chat_history: { with_depth_entries: includeDepth } } }, 'generateRaw')).resolves.toBe('Reply');
        const matches = bodies[0].messages.filter(message => typeof message.content === 'string' && message.content.includes('Raw depth lore once'));
        expect(matches).toEqual(includeDepth ? [{ role: 'system', content: 'Raw depth lore once' }] : []);
        expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial);
    });
    
    test.each([false, true].flatMap(header => [false, true].map(named => [header, named])))('ordinary group generate preserves idle identity and source first-catalog depth (header=%s named=%s)', async (header, named) => {
        const { selected, file, messages } = groupFixture(header);
        fs.writeFileSync(path.join(directories.characters, 'AAA.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'AAA', description: 'NONMEMBER DESCRIPTION', creator_notes: '{{incvar::notes_visits}}Catalog notes', extensions: { depth_prompt: { prompt: '{{incvar::depth_visits}}Catalog depth char={{char}}', depth: 0, role: 'assistant' } } })));
        const prompts = [{ identifier: 'main', role: 'system', content: 'Group main', system_prompt: true }, ...['worldInfoBefore', 'personaDescription', 'charDescription', 'chatHistory'].map(identifier => ({ identifier, marker: true }))];
        const preset = { prompts, prompt_order: [{ character_id: 100001, order: prompts.map(prompt => ({ identifier: prompt.identifier, enabled: true })) }] };
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Group named.json'), JSON.stringify(preset));
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, preset);
        Object.assign(settings.power_user, { persona_description: 'Group persona {{getvar::depth_visits}}', persona_description_position: 0, custom_stopping_strings: '["{{group}}|{{char}}|{{lastMessage}}"]' });
        settings.world_info_settings = { world_info: { globalSelect: ['GroupLore'] }, world_info_depth: 4, world_info_recursive: false };
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.worlds, 'GroupLore.json'), JSON.stringify({ entries: {
            lore: { uid: 1, key: ['Group history'], content: 'Group lore {{char}}', position: 0, order: 10 },
            notes: { uid: 2, key: ['Catalog notes'], matchCreatorNotes: true, content: 'Catalog creator lore', position: 0, order: 20 },
        } }));
        const bridge = owner(undefined, { callerKey: () => 'ordinary-group-once' }, selected);
        await expect(start(bridge.api, { generation_id: 'ordinary-group-once', user_input: '{{incvar::ordinary_input}} Question char={{char}};group={{group}}', ...(named ? { preset_name: 'Group named' } : {}) })).resolves.toBe('Reply');
        const content = bodies[0].messages.map(row => row.content).join('\n');
        for (const text of ['Group main', 'Group persona 2', 'Group lore', 'Catalog creator lore', 'Group history', '1Catalog depth char=', '1 Question char=;group=Aria']) expect(content).toContain(text);
        expect(content).not.toContain('NONMEMBER DESCRIPTION'); expect(content).not.toContain('Guide');
        expect(bodies[0].messages.some(row => row.role === 'assistant' && row.content.includes('Catalog depth char='))).toBe(true);
        expect(bodies[0].stop).toContain('Aria||Group history');
        expect(readChat(file).slice(1)).toEqual(messages); expect(readChat(file)[0].chat_metadata.variables).toMatchObject({ ordinary_input: 1, depth_visits: 2, notes_visits: 1 });
        const id = records(selected)[0].requestId;
        expect(getGeneration(id, 'native-generation-owner', directories)).toMatchObject({ status: 'done', targetKind: 'group', committed: false, snapshot: { groupId: 'team', messageIndex: null } });
        clearGenerations();
        expect(getGeneration(id, 'native-generation-owner', directories)).toMatchObject({ restored: true, status: 'done', committed: false });
        await expect(start(owner(undefined, { callerKey: () => 'ordinary-group-once' }, selected).api, { generation_id: 'ordinary-group-once', user_input: '{{incvar::ordinary_input}} Question char={{char}};group={{group}}', ...(named ? { preset_name: 'Group named' } : {}) })).rejects.toThrow(/already admitted/);
        expect(calls).toBe(1); expect(readChat(file)[0].chat_metadata.variables.ordinary_input).toBe(1); expect(savedChat()).toEqual(initial);
    });
    test.each([false, true])('ordinary group history overrides and regex keep source roles without selecting a member (named=%s)', async named => {
        const { selected, file, messages } = groupFixture();
        const prompts = [{ identifier: 'main', role: 'system', content: 'Group main', system_prompt: true }, ...['charDescription', 'personaDescription', 'scenario', 'chatHistory'].map(identifier => ({ identifier, marker: true }))];
        const preset = { prompts, prompt_order: [{ character_id: 100001, order: prompts.map(prompt => ({ identifier: prompt.identifier, enabled: true })) }] };
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Group override.json'), JSON.stringify(preset));
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, preset);
        settings.extension_settings.regex = [{ id: 'group-global', scriptName: 'Global group history', findRegex: '/Group history/g', replaceString: 'Regex group history', placement: [2], promptOnly: true, markdownOnly: false }];
        writeSettings(directories, settings);
        const bridge = owner(undefined, undefined, selected);
        await expect(start(bridge.api, { user_input: 'First char={{char}}', ...(named ? { preset_name: 'Group override' } : {}) })).resolves.toBe('Reply');
        expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('Regex group history');
        await expect(start(bridge.api, { user_input: 'Second char={{char}}', max_chat_history: 0, ...(named ? { preset_name: 'Group override' } : {}), overrides: {
            char_description: 'Override card char={{char}}', persona_description: 'Override persona', scenario: 'Override scenario',
            chat_history: { prompts: [{ role: 'system', content: 'Replacement system' }, { role: 'assistant', content: 'Replacement reply char={{char}}' }] },
        } })).resolves.toBe('Reply');
        const text = bodies[1].messages.map(row => row.content).join('\n');
        for (const value of ['Override card char=', 'Override persona', 'Override scenario', 'Replacement system', 'Replacement reply char=', 'Second char=']) expect(text).toContain(value);
        expect(text).not.toContain('Group history'); expect(text).not.toContain('Guide');
        expect(bodies[1].messages.some(row => row.role === 'assistant' && row.content.includes('Replacement reply char='))).toBe(true);
        expect(readChat(file)).toEqual(messages); expect(calls).toBe(2); expect(savedChat()).toEqual(initial);
    });

    function foreignProvider(source, streaming, blocks) {
        const packet = value => `data: ${JSON.stringify(value)}\n\n`;
        route = (_req, res) => {
            if (source === 'makersuite') {
                const value = { candidates: [{ index: 0, content: { parts: blocks }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4 } };
                return streaming ? res.type('text/event-stream').end(packet(value)) : res.json(value);
            }
            const stop_reason = blocks.some(block => block.type === 'tool_use') ? 'tool_use' : 'end_turn';
            const value = { type: 'message', role: 'assistant', content: blocks, stop_reason, usage: { input_tokens: 3, output_tokens: 4 } };
            if (!streaming) return res.json(value);
            return res.type('text/event-stream').end([
                { type: 'message_start', message: { ...value, content: [], stop_reason: null } },
                ...blocks.flatMap((content_block, index) => [{ type: 'content_block_start', index, content_block }, { type: 'content_block_stop', index }]),
                { type: 'message_delta', delta: { stop_reason } }, { type: 'message_stop' },
            ].map(packet).join(''));
        };
    }
    function foreignOptions(source) {
        const url = readSettings(directories).oai_settings.custom_url;
        return { source, apiurl: source === 'claude' ? url : new URL(url).origin, key: secret, model: source === 'claude' ? 'claude-3-5-sonnet' : 'gemini-2.5-flash' };
    }
    test.each(['generate', 'generateRaw'].flatMap(method => ['retain', 'edit', 'delete', 'invalid'].map(mode => [method, mode])))('%s honors Claude assistant_prefill %s after source macro expansion', async (method, mode) => {
        const settings = readSettings(directories); settings.oai_settings.assistant_prefill = 'Prefix {{char}}   '; writeSettings(directories, settings);
        const custom_api = foreignOptions('claude'); foreignProvider('claude', false, [{ type: 'text', text: 'Reply' }]);
        let seen = 0;
        const bridge = owner((event, args) => {
            if (event !== 'chat_completion_settings_ready') return;
            seen++; expect(args[0].assistant_prefill).toBe('Prefix Aria   ');
            if (mode === 'edit') args[0].assistant_prefill = 'Edited {{char}}   ';
            if (mode === 'delete') delete args[0].assistant_prefill;
            if (mode === 'invalid') args[0].assistant_prefill = false;
        });
        const pending = start(bridge.api, { user_input: 'Question', custom_api, ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'user', content: 'Question' }] } : {}) }, method);
        if (mode === 'invalid') await expect(pending).rejects.toMatchObject({ code: 'validation' });
        else {
            await expect(pending).resolves.toBe('Reply');
            const last = bodies[0].messages.at(-1);
            if (mode === 'delete') expect(last.role).toBe('user');
            else expect(last).toEqual({ role: 'assistant', content: [{ type: 'text', text: mode === 'edit' ? 'Edited {{char}}' : 'Prefix Aria' }] });
            expect(bodies[0]).not.toHaveProperty('assistant_prefill');
        }
        expect(seen).toBe(1); expect(calls).toBe(mode === 'invalid' ? 0 : 1); expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
    });

    test.each(['generate', 'generateRaw'].flatMap(method => ['claude', 'makersuite'].flatMap(source => ['disable', 'delete', 'invalid'].map(mode => [method, source, mode]))))('%s honors %s public use_sysprompt %s without saving settings', async (method, source, mode) => {
        const custom_api = foreignOptions(source), settings = readSettings(directories);
        settings.oai_settings.use_sysprompt = true; writeSettings(directories, settings);
        foreignProvider(source, false, source === 'claude' ? [{ type: 'text', text: 'Reply' }] : [{ text: 'Reply' }]);
        let seen = 0;
        const bridge = owner((event, args) => {
            if (event !== 'chat_completion_settings_ready') return;
            seen++; expect(args[0].use_sysprompt).toBe(true);
            if (mode === 'disable') args[0].use_sysprompt = false;
            if (mode === 'delete') delete args[0].use_sysprompt;
            if (mode === 'invalid') args[0].use_sysprompt = 'false';
        });
        const pending = start(bridge.api, { user_input: 'Question', custom_api, ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Question' }] } : {}) }, method);
        if (mode === 'invalid') await expect(pending).rejects.toMatchObject({ code: 'validation' });
        else {
            await expect(pending).resolves.toBe('Reply');
            expect(bodies[0]).not.toHaveProperty(source === 'claude' ? 'system' : 'systemInstruction');
            expect(bodies[0]).not.toHaveProperty('use_sysprompt');
            if (method === 'generateRaw') expect(JSON.stringify(bodies[0])).toContain('Rules');
        }
        expect(seen).toBe(1); expect(calls).toBe(mode === 'invalid' ? 0 : 1);
        expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
    });

    test.each(['generate', 'generateRaw'].flatMap(method => ['claude', 'makersuite'].flatMap(source => [false, true].map(stream => [method, source, stream]))))('%s returns native %s text and reasoning signatures without committing (stream=%s)', async (method, source, should_stream) => {
        const blocks = source === 'claude' ? [{ type: 'thinking', thinking: 'Plan', signature: 'signed' }, { type: 'text', text: 'Reply' }] : [{ text: 'Plan', thought: true }, { text: 'Reply', thoughtSignature: 'signed' }];
        foreignProvider(source, should_stream, blocks);
        const bridge = owner();
        const config = { user_input: 'Question', should_stream, should_return_reasoning: true, custom_api: foreignOptions(source), ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'user', content: 'Raw question' }] } : {}) };
        await expect(start(bridge.api, config, method)).resolves.toEqual({ content: 'Reply', reasoning: 'Plan', reasoning_signature: 'signed' });
        expect(getGeneration(records()[0].requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'done', committed: false, reasoningSignature: 'signed', usage: { promptTokens: 3, completionTokens: 4 } });
        expect(savedChat()).toEqual(initial); expect(calls).toBe(1);
    });
    test.each(['claude', 'makersuite'].flatMap(source => [false, true].map(stream => [source, stream])))('returns %s proposals with redacted arguments without executing (stream=%s)', async (source, should_stream) => {
        foreignProvider(source, should_stream, source === 'claude' ? [{ type: 'tool_use', id: 'call', name: 'lookup', input: { q: secret } }] : [{ functionCall: { id: 'call', name: 'lookup', args: { q: secret } }, thoughtSignature: secret }]);
        const bridge = owner();
        const result = await start(bridge.api, { user_input: 'Question', tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }], should_stream, custom_api: foreignOptions(source) });
        expect(result).toEqual({ content: '', tool_calls: [{ id: 'call', type: 'function', function: { name: 'lookup', arguments: '{"q":"[redacted]"}' }, ...(source === 'makersuite' ? { thought_signature: '[redacted]' } : {}) }] });
        expect(records()[0]).toMatchObject({ status: 'done', committed: false }); expect(savedChat()).toEqual(initial); expect(calls).toBe(1);
    });
    test.each(['claude', 'makersuite'].flatMap(source => [false, true].map(stream => [source, stream])))('returns %s schema output as JSON text rather than a callable proposal (stream=%s)', async (source, should_stream) => {
        const answer = { answer: 'ok' };
        foreignProvider(source, should_stream, source === 'claude' ? [{ type: 'tool_use', id: 'schema', name: 'answer', input: answer }] : [{ text: JSON.stringify(answer) }]);
        const bridge = owner();
        await expect(start(bridge.api, { user_input: 'Question', json_schema: { name: 'answer', value: { type: 'object', properties: { answer: { type: 'string' } } } }, should_stream, custom_api: foreignOptions(source) })).resolves.toBe(JSON.stringify(answer));
        expect(savedChat()).toEqual(initial); expect(calls).toBe(1);
    });
    test.each(['claude', 'makersuite'])('commits %s signatures, preserves regenerated swipe signatures and clears unsigned continuation signatures', async source => {
        const settings = readSettings(directories), options = foreignOptions(source);
        Object.assign(settings.oai_settings, { chat_completion_source: source, reverse_proxy: options.apiurl, proxy_password: secret, claude_model: options.model, google_model: options.model });
        writeSettings(directories, settings);
        for (const [index, type] of ['normal', 'regenerate', 'continue'].entries()) {
            const signature = index < 2 ? `signed-${index}` : undefined;
            foreignProvider(source, false, source === 'claude' ? [...(signature ? [{ type: 'thinking', thinking: 'Plan', signature }] : []), { type: 'text', text: 'Reply' }] : [{ text: 'Reply', ...(signature ? { thoughtSignature: signature } : {}) }]);
            const session = await prepareProviderSession(sourceRequest, { stream: false });
            const input = validateGenerationInput({ ...selection, type, ...(type === 'normal' ? { input: 'Question' } : {}) });
            const { record } = createGeneration({ handle: session.handle, clientRequestId: `foreign-${index}`, ...selection, type, directories, requestIdentity: input });
            const pending = runGeneration(sourceRequest, session, record, input); work.push(pending); await pending;
            expect(record).toMatchObject({ status: 'done', committed: true });
            const row = savedChat().at(-1);
            if (signature) expect(row.extra).toMatchObject({ api: source, model: options.model, reasoning_signature: signature });
            else expect(row.extra).not.toHaveProperty('reasoning_signature');
            if (index > 0) expect(row.swipe_info[0].extra.reasoning_signature).toBe('signed-0');
        }
        expect(calls).toBe(3);
    });
    const additionalSources = ['openrouter', 'deepseek', 'xai', 'azure_openai', 'vertexai'];
    function additionalOptions(source) {
        const settings = readSettings(directories);
        settings.oai_settings.azure_deployment_name = 'helper-deployment';
        settings.oai_settings.azure_api_version = '2025-01-01-preview';
        writeSettings(directories, settings);
        return { source, apiurl: source === 'vertexai' ? new URL(settings.oai_settings.custom_url).origin : settings.oai_settings.custom_url, key: secret, model: source === 'vertexai' ? 'gemini-2.5-flash' : source === 'openrouter' ? 'google/gemini-3-pro' : source === 'deepseek' ? 'deepseek-chat' : source === 'xai' ? 'grok-3' : 'gpt-4' };
    }
    function additionalProvider(source, streaming, proposal = false, json = false) {
        route = (_req, res) => {
            const content = json ? '{"answer":"ok"}' : 'Reply';
            const call = { id: 'call_lookup', type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ q: secret }) } };
            const value = source === 'vertexai' ? { candidates: [{ index: 0, content: { parts: proposal ? [{ functionCall: { id: call.id, name: 'lookup', args: { q: secret } }, thoughtSignature: secret }] : [{ text: 'Plan', thought: true }, { text: content, thoughtSignature: 'signed' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4 } }
                : { choices: [{ index: 0, message: { content: proposal ? '' : content, reasoning_content: 'Plan', ...(proposal ? { tool_calls: [call] } : {}), ...(source === 'openrouter' ? { reasoning_details: [{ type: 'reasoning.encrypted', ...(proposal ? { id: call.id } : {}), data: proposal ? secret : 'signed' }] } : {}) }, finish_reason: proposal ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 4 } };
            if (!streaming) return res.json(value);
            if (source !== 'vertexai' && proposal) value.choices[0].message.tool_calls[0].index = 0;
            return res.type('text/event-stream').end(`data: ${JSON.stringify(value)}\n\n${source === 'vertexai' ? '' : terminal}`);
        };
    }
    test.each(['generate', 'generateRaw'].flatMap(method => additionalSources.flatMap(source => [false, true].map(stream => [method, source, stream]))))('%s returns added source %s text and reasoning without a transcript write (stream=%s)', async (method, source, should_stream) => {
        additionalProvider(source, should_stream);
        const bridge = owner(), custom_api = additionalOptions(source);
        await expect(start(bridge.api, { user_input: 'Question', should_stream, should_return_reasoning: true, custom_api, ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'user', content: 'Raw question' }] } : {}) }, method)).resolves.toEqual({ content: 'Reply', reasoning: 'Plan', ...(source === 'openrouter' || source === 'vertexai' ? { reasoning_signature: 'signed' } : {}) });
        expect(getGeneration(records()[0].requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'done', committed: false, usage: { promptTokens: 3, completionTokens: 4 } });
        expect(savedChat()).toEqual(initial); expect(calls).toBe(1);
    });
    test.each(['generate', 'generateRaw'].flatMap(method => [false, true].map(lateImage => [method, lateImage])))('%s retains user DeepSeek Vision images and rejects late non-user insertion (%s)', async (method, lateImage) => {
        const settings = readSettings(directories), model = 'deepseek-v4-flash-vision-exp';
        Object.assign(settings.oai_settings, { chat_completion_source: 'deepseek', deepseek_model: model });
        writeSettings(directories, settings);
        const image = `data:image/bmp;base64,${bmpImageBytes.toString('base64')}`;
        route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Vision reply' }, finish_reason: 'stop' }] });
        const bridge = owner((event, args) => {
            if (lateImage && event === 'chat_completion_settings_ready') args[0].messages.push({ role: 'assistant', content: [{ type: 'image_url', image_url: { url: image } }] });
        });
        const running = start(bridge.api, { user_input: 'Inspect image', image: [image], ...(method === 'generateRaw' ? { ordered_prompts: ['user_input'] } : {}), custom_api: { source: 'deepseek', apiurl: settings.oai_settings.custom_url, key: secret } }, method);
        if (lateImage) await expect(running).rejects.toMatchObject({ code: 'unsupported' });
        else {
            await expect(running).resolves.toBe('Vision reply');
            const images = bodies[0].messages.filter(row => Array.isArray(row.content) && row.content.some(part => part.type === 'image_url'));
            expect(images).toEqual([expect.objectContaining({ role: 'user' })]);
        }
        expect(calls).toBe(lateImage ? 0 : 1); expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
    });

    test.each([['generate', false], ['generateRaw', false], ['generateRaw', true]].flatMap(row => [false, true].map(override => [...row, override])))('%s preserves null active sampling and per-call precedence (group=%s override=%s)', async (method, group, override) => {
        const selected = group ? groupFixture().selected : selection;
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { temp_openai: null, top_p_openai: null });
        writeSettings(directories, settings);
        route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
        const sampling = { temperature: override ? 0.5 : 0, top_p: override ? 0.75 : 0 };
        let seen = 0;
        const bridge = owner((event, args) => {
            if (event !== 'chat_completion_settings_ready') return;
            seen++;
            expect(args[0]).toMatchObject(sampling);
        }, undefined, selected);
        await expect(start(bridge.api, {
            user_input: 'Question',
            ...(method === 'generateRaw' ? { ordered_prompts: ['user_input'] } : {}),
            ...(override ? { custom_api: sampling } : {}),
        }, method)).resolves.toBe('Reply');
        expect(bodies[0]).toMatchObject(sampling);
        expect(seen).toBe(1); expect(calls).toBe(1);
        expect(readSettings(directories)).toEqual(settings);
        expect(savedChat()).toEqual(initial);
        expect(records(selected)).toEqual([expect.objectContaining({ status: 'done', committed: false })]);
    });
    test.each(['generate', 'generateRaw', 'named'].flatMap(method => ['retain', 'disable', 'delete', 'enable', 'invalid'].map(mode => [method, mode])))('%s honors active hosted search %s without a settings or transcript write', async (method, mode) => {
        const custom_api = additionalOptions('openrouter'), settings = readSettings(directories);
        settings.oai_settings.enable_web_search = mode !== 'enable';
        writeSettings(directories, settings);
        const namedPreset = { ...structuredClone(inputBoundaryPreset), enable_web_search: mode === 'enable' };
        const namedFile = path.join(directories.openAI_Settings, 'Hosted search.json');
        if (method === 'named') fs.writeFileSync(namedFile, JSON.stringify(namedPreset));
        additionalProvider('openrouter', false);
        let seen = 0;
        const bridge = owner(async (event, args) => {
            if (event !== 'chat_completion_settings_ready') return;
            seen++;
            expect(args[0].enable_web_search).toBe(mode !== 'enable');
            if (mode === 'disable') args[0].enable_web_search = false;
            if (mode === 'delete') delete args[0].enable_web_search;
            if (mode === 'enable') args[0].enable_web_search = true;
            if (mode === 'invalid') args[0].enable_web_search = 'false';
        });
        const pending = start(bridge.api, { user_input: 'Question', custom_api, ...(method === 'named' ? { preset_name: 'Hosted search' } : method === 'generateRaw' ? { ordered_prompts: ['user_input'] } : {}) }, method === 'named' ? 'generate' : method);
        if (mode === 'invalid') await expect(pending).rejects.toMatchObject({ code: 'validation' });
        else {
            await expect(pending).resolves.toBe('Reply');
            expect(bodies[0].plugins).toEqual(mode === 'retain' || mode === 'enable' ? [{ id: 'web' }] : []);
            expect(bodies[0]).not.toHaveProperty('enable_web_search');
        }
        expect(seen).toBe(1); expect(calls).toBe(mode === 'invalid' ? 0 : 1);
        expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
        if (method === 'named') expect(JSON.parse(fs.readFileSync(namedFile, 'utf8'))).toEqual(namedPreset);
    });

    const activeBiasMap = { 123: -4, 456: 3, 1917: -2, 9906: 1.25 };
    async function activeBiasRuntime(method, source = 'custom', mutation = '', modelOverride) {
        const settings = readSettings(directories), endpoint = settings.oai_settings.custom_url;
        const model = modelOverride ?? (source === 'openrouter' ? 'openai/gpt-3.5-turbo'
            : source === 'claude' ? 'claude-3-5-sonnet'
                : source === 'makersuite' || source === 'vertexai' ? 'gemini-2.5-flash'
                    : source === 'deepseek' ? 'deepseek-chat' : source === 'xai' ? 'grok-3' : 'gpt-3.5-turbo');
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset), {
            chat_completion_source: source, custom_model: model, openai_model: model,
            openrouter_model: model, azure_openai_model: model, claude_model: model,
            google_model: model, vertexai_model: model, deepseek_model: model, xai_model: model,
            azure_deployment_name: 'helper-deployment', azure_api_version: '2025-01-01-preview',
            bias_preset_selected: 'Active native bias',
            bias_presets: {
                'Inactive native bias': [{ text: '[777]', value: 99 }],
                'Active native bias': [
                    { text: 'Hello', value: 1.25 }, { text: ' world', value: -2 },
                    { text: '[123, 456]', value: 3 }, { text: '[123]', value: -4 },
                ],
            },
        });
        if (modelOverride) settings.oai_settings.bias_presets['Active native bias'] = [
            { text: '[123, 456]', value: 3 }, { text: '[123]', value: -4 },
        ];
        const preset = {
            ...structuredClone(inputBoundaryPreset), bias_preset_selected: 'Named bias is not active',
            bias_presets: { 'Named bias is not active': [{ text: '[888]', value: 88 }] },
        };
        const presetFile = path.join(directories.openAI_Settings, 'Active native bias.json');
        if (method === 'named') fs.writeFileSync(presetFile, JSON.stringify(preset));
        const config = {
            user_input: 'Question', should_stream: false,
            custom_api: { source, apiurl: source === 'makersuite' || source === 'vertexai' ? new URL(endpoint).origin : endpoint, key: secret },
            ...(method === 'named' ? { preset_name: 'Active native bias' } : method === 'generateRaw' ? { ordered_prompts: ['user_input'] } : {}),
        };
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'active-native-bias', name: 'Active native bias', enabled: true, data: {},
            content: `let observe, readyCount = 0;
                eventOn('active-bias-observe', callback => { observe = callback; });
                eventOn('chat_completion_settings_ready', async data => {
                    readyCount++;
                    observe('ready', data.logit_bias === undefined ? undefined : JSON.parse(JSON.stringify(data.logit_bias)));
                    ${mutation}
                });
                eventOn('active-bias-start', async () => {
                    try { observe('result', await ${method === 'generateRaw' ? 'generateRaw' : 'generate'}(${JSON.stringify(config)})); }
                    catch (error) { observe('error', { code: error.code, message: error.message }); }
                });`,
        }] } };
        writeSettings(directories, settings);
        if (source === 'claude' || source === 'makersuite') foreignProvider(source, false, source === 'claude' ? [{ type: 'text', text: 'Reply' }] : [{ text: 'Reply' }]);
        else additionalProvider(source, false);
        const session = createSession(sourceRequest), mode = readTavernHelperRuntimeMode(session);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selection }, sourceRequest);
        const observed = { ready: [], result: [], error: [], held: deferred(), released: deferred() };
        await emitTavernHelperRuntimeEvent(session, 'active-bias-observe', [(event, value) => {
            if (event === 'held') { observed.release = value; observed.held.resolve(); }
            else if (event === 'released') observed.released.resolve();
            else observed[event].push(value);
        }]);
        const before = readSettings(directories), chatBytes = fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        return {
            session, observed,
            assertUnchanged() {
                expect(readSettings(directories)).toEqual(before);
                expect(savedChat()).toEqual(initial);
                expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(chatBytes);
                if (method === 'named') expect(fs.readFileSync(presetFile, 'utf8')).toBe(JSON.stringify(preset));
            },
        };
    }
    test.each(['generate', 'generateRaw', 'named'].flatMap(method => ['retain', 'edit', 'delete', 'invalid'].map(mode => [method, mode])))('active logit bias reaches saved-script %s settings before callback %s without replay or persistent writes', async (method, mode) => {
        const mutation = mode === 'edit' ? 'data.logit_bias[9906] = -8; delete data.logit_bias[456]; data.logit_bias[42] = 0;'
            : mode === 'delete' ? 'delete data.logit_bias;'
                : mode === 'invalid' ? "data.logit_bias = { 9906: 'invalid' };" : '';
        const fixture = await activeBiasRuntime(method, 'custom', mutation);
        await emitTavernHelperRuntimeEvent(fixture.session, 'active-bias-start');
        expect(fixture.observed.ready).toEqual([activeBiasMap]);
        if (mode === 'invalid') {
            expect(fixture.observed.result).toEqual([]);
            expect(fixture.observed.error).toEqual([expect.objectContaining({ code: 'validation' })]);
            expect(calls).toBe(0);
            expect(records()).toEqual([expect.objectContaining({ status: 'error', committed: false, drained: true })]);
        } else {
            expect(fixture.observed.result).toEqual(['Reply']);
            expect(fixture.observed.error).toEqual([]);
            expect(calls).toBe(1);
            if (mode === 'delete') expect(bodies[0]).not.toHaveProperty('logit_bias');
            else expect(bodies[0].logit_bias).toEqual(mode === 'edit' ? { 42: 0, 123: -4, 1917: -2, 9906: -8 } : activeBiasMap);
            expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: false, drained: true })]);
        }
        fixture.assertUnchanged();
    });
    test.each(['generate', 'generateRaw', 'named'].flatMap(method => ['openai', 'azure_openai', 'openrouter', 'claude', 'makersuite', 'vertexai', 'deepseek', 'xai'].map(source => [method, source])))('active logit bias uses the source gate before saved-script %s callbacks for %s', async (method, source) => {
        const eligible = ['openai', 'azure_openai', 'openrouter'].includes(source);
        const fixture = await activeBiasRuntime(method, source);
        await emitTavernHelperRuntimeEvent(fixture.session, 'active-bias-start');
        expect(fixture.observed.ready).toEqual([eligible ? activeBiasMap : undefined]);
        expect(fixture.observed.result).toEqual(['Reply']);
        expect(fixture.observed.error).toEqual([]);
        expect(calls).toBe(1);
        if (eligible) expect(bodies[0].logit_bias).toEqual(activeBiasMap);
        else expect(bodies[0]).not.toHaveProperty('logit_bias');
        expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: false, drained: true })]);
        fixture.assertUnchanged();
    });
    test.each([
        ['generate', 'openai', 'gpt-4-vision-preview'],
        ['named', 'azure_openai', 'gpt-4-vision-preview'],
        ['generateRaw', 'openrouter', 'openai/gpt-4-vision-preview'],
        ['generate', 'openai', 'o3-mini'], ['named', 'azure_openai', 'o4-mini'],
        ['generateRaw', 'openrouter', 'openai/o1-mini'],
        ['generate', 'openai', 'gpt-5.2'], ['named', 'azure_openai', 'gpt-5'],
        ['generateRaw', 'openrouter', 'openai/gpt-5'],
        ['generate', 'custom', 'o3-mini'], ['named', 'custom', 'gpt-5'],
        ['generateRaw', 'custom', 'gpt-4-vision-preview'],
    ])('active logit bias applies model gates before saved-script %s callbacks only for source %s (%s)', async (method, source, model) => {
        const fixture = await activeBiasRuntime(method, source, '', model);
        const expected = source === 'custom' ? { 123: -4, 456: 3 } : undefined;
        await emitTavernHelperRuntimeEvent(fixture.session, 'active-bias-start');
        expect(fixture.observed.ready).toEqual([expected]);
        expect(fixture.observed.result).toEqual(['Reply']);
        expect(fixture.observed.error).toEqual([]);
        expect(calls).toBe(1);
        if (expected) expect(bodies[0].logit_bias).toEqual(expected);
        else expect(bodies[0]).not.toHaveProperty('logit_bias');
        expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: false, drained: true })]);
        fixture.assertUnchanged();
    });
    test.each(['generate', 'generateRaw', 'named'])('active logit bias cancels a suspended saved-script %s callback and never replays stale edits', async method => {
        const fixture = await activeBiasRuntime(method, 'custom', `if (readyCount === 1) {
            await new Promise(resolve => observe('held', resolve));
            data.logit_bias = { 123: -99 };
            observe('released');
        } else data.logit_bias = { 456: 7 };`);
        const pending = emitTavernHelperRuntimeEvent(fixture.session, 'active-bias-start');
        work.push(pending); void pending.catch(() => {});
        await fixture.observed.held.promise;
        expect(fixture.observed.ready).toEqual([activeBiasMap]);
        expect(calls).toBe(0);
        const admitted = records()[0];
        cancel(getGeneration(admitted.requestId, 'native-generation-owner', directories));
        await pending;
        expect(getGeneration(admitted.requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'cancelled', providerDispatched: false, drained: true });
        expect(calls).toBe(0);
        fixture.observed.release();
        await fixture.observed.released.promise;
        fixture.assertUnchanged();
        await emitTavernHelperRuntimeEvent(fixture.session, 'active-bias-start');
        expect(fixture.observed.ready).toEqual([activeBiasMap, activeBiasMap]);
        expect(fixture.observed.result).toEqual(['Reply']);
        expect(calls).toBe(1);
        expect(bodies[0].logit_bias).toEqual({ 456: 7 });
        expect(records()).toHaveLength(2);
        expect(records()).toContainEqual(expect.objectContaining({ status: 'done', committed: false, drained: true }));
        fixture.assertUnchanged();
    });


    test.each(['generate', 'generateRaw'].flatMap(method => ['edit', 'delete', 'invalid', 'invalid-top-k'].map(mode => [method, mode])))('%s honors OpenRouter public sampling %s without a transcript write', async (method, mode) => {
        const custom_api = additionalOptions('openrouter'), settings = readSettings(directories);
        Object.assign(settings.oai_settings, { top_k_openai: '21', min_p_openai: '0.1', top_a_openai: 0.2, repetition_penalty_openai: 1.1 });
        writeSettings(directories, settings);
        additionalProvider('openrouter', false);
        let seen = 0;
        const bridge = owner(async (event, args) => {
            if (event !== 'chat_completion_settings_ready') return;
            seen++;
            expect(args[0]).toMatchObject({ top_k: 21, min_p: 0.1, top_a: 0.2, repetition_penalty: 1.1 });
            await Promise.resolve();
            if (mode === 'edit') Object.assign(args[0], { top_k: 7, min_p: 0.3, top_a: 0.4, repetition_penalty: 1.2 });
            if (mode === 'delete') for (const field of ['top_k', 'min_p', 'top_a', 'repetition_penalty']) delete args[0][field];
            if (mode === 'invalid') args[0].min_p = '0.3';
            if (mode === 'invalid-top-k') args[0].top_k = '7';
        });
        const pending = start(bridge.api, { user_input: 'Question', custom_api, ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'user', content: 'Question' }] } : {}) }, method);
        if (mode.startsWith('invalid')) await expect(pending).rejects.toMatchObject({ code: 'validation' });
        else {
            await expect(pending).resolves.toBe('Reply');
            if (mode === 'edit') expect(bodies[0]).toMatchObject({ top_k: 7, min_p: 0.3, top_a: 0.4, repetition_penalty: 1.2 });
            else for (const field of ['top_k', 'min_p', 'top_a', 'repetition_penalty']) expect(bodies[0]).not.toHaveProperty(field);
        }
        expect(seen).toBe(1); expect(calls).toBe(mode.startsWith('invalid') ? 0 : 1);
        expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
    });
    const publicRoutingFields = ['use_fallback', 'provider', 'quantizations', 'allow_fallbacks', 'middleout'];
    const privateRoutingFields = ['openrouter_use_fallback', 'openrouter_providers', 'openrouter_quantizations', 'openrouter_allow_fallbacks', 'openrouter_middleout'];
    const savedPublicRouting = { use_fallback: true, provider: ['Google', 'Anthropic'], quantizations: ['fp16', 'int8'], allow_fallbacks: false, middleout: 'on' };
    function routingFixture(method, absent = false) {
        const custom_api = additionalOptions('openrouter'), settings = readSettings(directories);
        Object.assign(settings.oai_settings, {
            chat_completion_source: 'openrouter', openrouter_model: 'saved-model',
            openrouter_use_fallback: true, openrouter_providers: ['Google', 'Anthropic'],
            openrouter_quantizations: ['fp16', 'int8'], openrouter_allow_fallbacks: false, openrouter_middleout: 'on',
        });
        if (absent) for (const field of privateRoutingFields) delete settings.oai_settings[field];
        writeSettings(directories, settings);
        const preset = {
            ...structuredClone(inputBoundaryPreset), chat_completion_source: 'deepseek',
            custom_url: 'http://127.0.0.1:1/not-used', openrouter_model: 'named-model-not-used',
            openrouter_use_fallback: false, openrouter_providers: ['Named provider not used'],
            openrouter_quantizations: ['fp32'], openrouter_allow_fallbacks: true, openrouter_middleout: 'off',
        };
        const file = path.join(directories.openAI_Settings, 'Public routing.json');
        if (method === 'named') fs.writeFileSync(file, JSON.stringify(preset));
        additionalProvider('openrouter', false);
        return {
            config: { user_input: 'Question', should_stream: false, custom_api,
                ...(method === 'named' ? { preset_name: 'Public routing' } : method === 'generateRaw' ? { ordered_prompts: ['user_input'] } : {}) },
            assertUnchanged() {
                expect(readSettings(directories)).toEqual(settings);
                expect(savedChat()).toEqual(initial);
                if (method === 'named') expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(preset);
            },
        };
    }
    test.each([
        ...['generate', 'generateRaw', 'named'].flatMap(method => ['retain', 'edit', 'delete'].map(mode => [method, mode])),
        ['generate', 'defaults'], ['generateRaw', 'quantizations-only'], ['named', 'off'],
        ['generateRaw', 'auto'], ['generate', 'add'],
    ])('%s honors OpenRouter public routing %s without replay or persistent writes', async (method, mode) => {
        const fixture = routingFixture(method, mode === 'add');
        let seen = 0;
        const bridge = owner(async (event, args) => {
            if (event !== 'chat_completion_settings_ready') return;
            seen++;
            const source = args[0];
            expect(Object.fromEntries(publicRoutingFields.filter(field => Object.hasOwn(source, field)).map(field => [field, source[field]]))).toEqual(mode === 'add' ? {} : savedPublicRouting);
            for (const field of privateRoutingFields) expect(source).not.toHaveProperty(field);
            expect(source.model).toBe(fixture.config.custom_api.model);
            await Promise.resolve();
            if (mode === 'edit' || mode === 'add') Object.assign(source, { use_fallback: false, provider: ['Together', 'Google'], quantizations: ['bf16'], allow_fallbacks: true, middleout: 'off' });
            if (mode === 'delete') for (const field of publicRoutingFields) delete source[field];
            if (mode === 'defaults') for (const field of ['use_fallback', 'quantizations', 'allow_fallbacks', 'middleout']) delete source[field];
            if (mode === 'quantizations-only') {
                delete source.provider;
                source.use_fallback = false;
                source.middleout = 'auto';
            }
            if (mode === 'off') Object.assign(source, { use_fallback: false, provider: [], quantizations: [], middleout: 'off' });
            if (mode === 'auto') source.middleout = 'auto';
        });
        await expect(start(bridge.api, fixture.config, method === 'named' ? 'generate' : method)).resolves.toBe('Reply');
        const wire = bodies[0];
        const expectedProvider = mode === 'retain' || mode === 'auto'
            ? { order: ['Google', 'Anthropic'], allow_fallbacks: false, quantizations: ['fp16', 'int8'] }
            : mode === 'edit' || mode === 'add' ? { order: ['Together', 'Google'], allow_fallbacks: true, quantizations: ['bf16'] }
                : mode === 'defaults' ? { order: ['Google', 'Anthropic'], allow_fallbacks: true }
                    : mode === 'quantizations-only' ? { quantizations: ['fp16', 'int8'] } : undefined;
        if (expectedProvider) expect(wire.provider).toEqual(expectedProvider);
        else expect(wire).not.toHaveProperty('provider');
        if (mode === 'retain' || mode === 'auto') expect(wire.route).toBe('fallback');
        else expect(wire).not.toHaveProperty('route');
        if (mode === 'retain') expect(wire.transforms).toEqual(['middle-out']);
        else if (mode === 'edit' || mode === 'add' || mode === 'off') expect(wire.transforms).toEqual([]);
        else expect(wire).not.toHaveProperty('transforms');
        for (const field of [...privateRoutingFields, 'use_fallback', 'quantizations', 'allow_fallbacks', 'middleout']) expect(wire).not.toHaveProperty(field);
        expect(wire.model).toBe(fixture.config.custom_api.model);
        expect(wire.stream).toBe(false);
        expect(seen).toBe(1); expect(calls).toBe(1);
        expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: false })]);
        fixture.assertUnchanged();
    });
    test.each([
        ['generate', 'use_fallback', 'true'], ['generateRaw', 'allow_fallbacks', 0],
        ['named', 'middleout', 'invalid'], ['generate', 'provider', { order: ['Google'] }],
        ['generateRaw', 'provider', ['']], ['named', 'provider', ['   ']],
        ['generate', 'provider', [7]], ['generateRaw', 'provider', ['x'.repeat(201)]],
        ['named', 'provider', Array(257).fill('Google')], ['generate', 'quantizations', 'fp16'],
        ['generateRaw', 'quantizations', ['']], ['named', 'quantizations', [null]],
        ['generate', 'quantizations', ['x'.repeat(201)]], ['generateRaw', 'quantizations', Array(257).fill('fp16')],
    ])('%s rejects invalid OpenRouter public routing %s=%j before provider dispatch', async (method, field, value) => {
        const fixture = routingFixture(method);
        let seen = 0;
        const bridge = owner(async (event, args) => {
            if (event !== 'chat_completion_settings_ready') return;
            seen++;
            expect(Object.fromEntries(publicRoutingFields.map(key => [key, args[0][key]]))).toEqual(savedPublicRouting);
            for (const key of privateRoutingFields) expect(args[0]).not.toHaveProperty(key);
            await Promise.resolve();
            args[0][field] = value;
        });
        await expect(start(bridge.api, fixture.config, method === 'named' ? 'generate' : method)).rejects.toMatchObject({ code: 'validation' });
        expect(seen).toBe(1); expect(calls).toBe(0); expect(bodies).toEqual([]);
        fixture.assertUnchanged();
    });
    test.each(['generate', 'generateRaw'].flatMap(method => ['gpt-4', 'gpt-3.5-turbo'].flatMap(activeModel => ['retain', 'edit', 'invalid'].map(mode => [method, activeModel, mode]))))('Azure public effort gate %s uses active %s before Helper o3 override (%s)', async (method, activeModel, mode) => {
        const custom_api = { ...additionalOptions('azure_openai'), model: 'o3' }, settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: 'azure_openai', azure_openai_model: activeModel, reasoning_effort: 'high' });
        writeSettings(directories, settings);
        additionalProvider('azure_openai', false);
        let seen = 0;
        const bridge = owner(async (event, args) => {
            if (event !== 'chat_completion_settings_ready') return;
            seen++;
            expect(args[0].model).toBe('o3');
            expect(args[0]).not.toHaveProperty('reasoning_effort');
            await Promise.resolve();
            if (mode === 'edit') args[0].reasoning_effort = 'medium';
            if (mode === 'invalid') args[0].reasoning_effort = false;
        });
        const pending = start(bridge.api, { user_input: 'Question', should_stream: false, custom_api,
            ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'user', content: 'Question' }] } : {}) }, method);
        if (mode === 'invalid') await expect(pending).rejects.toMatchObject({ code: 'validation' });
        else {
            await expect(pending).resolves.toBe('Reply');
            if (mode === 'edit') expect(bodies[0].reasoning_effort).toBe('medium');
            else expect(bodies[0]).not.toHaveProperty('reasoning_effort');
            expect(getGeneration(records()[0].requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'done', committed: false, text: 'Reply' });
        }
        expect(seen).toBe(1); expect(calls).toBe(mode === 'invalid' ? 0 : 1);
        expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
    });
    test.each(['generate', 'generateRaw'].flatMap(method => [
        ['deepseek', 'deepseek-chat', 0, Number.EPSILON, true, true, 'max'],
        ['xai', 'grok-3-mini', 0.7, 0.7, false, false, 'high'],
        ['xai', 'grok-4', 0.7, 0.7, false, false, undefined],
        ['xai', 'grok-4-fast-non-reasoning', 0.7, 0.7, false, true, undefined],
        ['xai', 'grok-code-fast-1', 0.7, 0.7, false, false, undefined],
        ['xai', 'grok-3', 0.7, 0.7, true, true, undefined],
        ['xai', 'grok-3-mini', 0.7, 0.7, false, false, 'high', 'grok-3'],
        ['xai', 'grok-3', 0.7, 0.7, true, true, undefined, 'grok-3-mini'],
    ].map(row => [method, ...row])))('%s applies source-specific sampling before settings-ready for %s/%s', async (method, source, model, inputTopP, topP, penalties, stop, effort, finalModel = model) => {
        const custom_api = additionalOptions(source), settings = readSettings(directories);
        custom_api.model = finalModel;
        Object.assign(settings.oai_settings, { [`${source}_model`]: model, top_p_openai: inputTopP, freq_pen_openai: 0.2, pres_pen_openai: 0.3, reasoning_effort: 'max' });
        settings.power_user.custom_stopping_strings = '["END"]';
        writeSettings(directories, settings);
        additionalProvider(source, false);
        let seen = 0;
        const bridge = owner(async (event, args) => {
            if (event !== 'chat_completion_settings_ready') return;
            seen++;
            expect(args[0].model).toBe(finalModel);
            expect(args[0].top_p).toBe(topP);
            for (const field of ['frequency_penalty', 'presence_penalty']) expect(Object.hasOwn(args[0], field)).toBe(penalties);
            if (stop) expect(args[0].stop).toContain('END');
            else expect(args[0]).not.toHaveProperty('stop');
            expect(args[0].reasoning_effort).toBe(effort);
            await Promise.resolve();
            args[0].top_p = 0.45; delete args[0].reasoning_effort;
        });
        await expect(start(bridge.api, { user_input: 'Question', custom_api, ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'user', content: 'Question' }] } : {}) }, method)).resolves.toBe('Reply');
        expect(bodies[0].top_p).toBe(0.45);
        expect(bodies[0].model).toBe(finalModel);
        for (const field of ['frequency_penalty', 'presence_penalty']) expect(Object.hasOwn(bodies[0], field)).toBe(penalties);
        expect(Object.hasOwn(bodies[0], 'stop')).toBe(stop);
        if (source === 'xai') expect(bodies[0]).not.toHaveProperty('reasoning_effort');
        expect(seen).toBe(1); expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
    });
    test.each(['generate', 'generateRaw'].flatMap(method => ['openai', 'custom', 'claude', 'makersuite', 'vertexai', 'deepseek', 'xai', 'azure_openai', 'openrouter'].map(source => [method, source])))('%s retains or deletes source seed and probability eligibility for %s', async (method, source) => {
        const custom_api = source === 'claude' || source === 'makersuite' ? foreignOptions(source) : additionalOptions(source);
        const settings = readSettings(directories), google = source === 'makersuite' || source === 'vertexai';
        Object.assign(settings.oai_settings, { chat_completion_source: source, [source === 'makersuite' ? 'google_model' : `${source}_model`]: custom_api.model, seed: 17 });
        settings.power_user = { ...settings.power_user, request_token_probabilities: true };
        writeSettings(directories, settings);
        if (source === 'claude' || source === 'makersuite') foreignProvider(source, false, source === 'claude' ? [{ type: 'text', text: 'Reply' }] : [{ text: 'Reply' }]);
        else additionalProvider(source, false);
        const seedSupported = source !== 'claude' && source !== 'deepseek', probabilities = source !== 'claude' && !google;
        let seen = 0;
        const bridge = owner(async (event, args) => {
            if (event !== 'chat_completion_settings_ready') return;
            seen++;
            if (seedSupported) expect(args[0].seed).toBe(17);
            else expect(args[0]).not.toHaveProperty('seed');
            if (probabilities) expect(args[0]).toMatchObject({ logprobs: true, top_logprobs: 5 });
            else for (const field of ['logprobs', 'top_logprobs']) expect(args[0]).not.toHaveProperty(field);
            await Promise.resolve();
            if (method === 'generateRaw') for (const field of ['seed', 'logprobs', 'top_logprobs']) delete args[0][field];
        });
        await expect(start(bridge.api, { user_input: 'Question', custom_api, ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'user', content: 'Question' }] } : {}) }, method)).resolves.toBe('Reply');
        const wire = google ? bodies[0].generationConfig : bodies[0];
        if (seedSupported && method === 'generate') expect(wire.seed).toBe(17);
        else expect(wire).not.toHaveProperty('seed');
        if (probabilities && method === 'generate') expect(wire).toMatchObject({ logprobs: true, top_logprobs: 5 });
        else for (const field of ['logprobs', 'top_logprobs']) expect(wire).not.toHaveProperty(field);
        expect(seen).toBe(1); expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
    });
    test.each(['generate', 'generateRaw'].flatMap(method => ['deepseek', 'openrouter', 'makersuite'].flatMap(source => [false, true].flatMap(stream => [false, true].map(disable => [method, source, stream, disable])))))('%s requests %s reasoning despite disabled display (stream=%s, callback disables=%s)', async (method, source, should_stream, disable) => {
        const custom_api = source === 'makersuite' ? foreignOptions(source) : additionalOptions(source);
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { show_thoughts: false, reasoning_effort: 'high' });
        writeSettings(directories, settings);
        if (source === 'makersuite') foreignProvider(source, should_stream, [{ text: 'Plan', thought: true }, { text: 'Reply' }]);
        else additionalProvider(source, should_stream);
        const bridge = owner((event, args) => {
            if (event === 'chat_completion_settings_ready') {
                expect(args[0].include_reasoning).toBe(true);
                if (disable) args[0].include_reasoning = false;
            }
        });
        await expect(start(bridge.api, { user_input: 'Question', should_stream, should_return_reasoning: true, custom_api,
            ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'user', content: 'Question' }] } : {}) }, method)).resolves.toMatchObject({ content: 'Reply', reasoning: 'Plan' });
        if (source === 'deepseek') expect(bodies[0].thinking).toEqual({ type: disable ? 'disabled' : 'enabled' });
        else if (source === 'openrouter') expect(bodies[0].reasoning.exclude).toBe(disable);
        else expect(bodies[0].generationConfig.thinkingConfig.includeThoughts).toBe(!disable);
        expect(savedChat()).toEqual(initial); expect(calls).toBe(1);
        expect(readSettings(directories).oai_settings.show_thoughts).toBe(false);
    });
    test.each(additionalSources.flatMap(source => [false, true].map(stream => [source, stream])))('returns added source %s redacted proposals without executing (stream=%s)', async (source, should_stream) => {
        additionalProvider(source, should_stream, true);
        const bridge = owner();
        const result = await start(bridge.api, { user_input: 'Question', should_stream, custom_api: additionalOptions(source), tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] });
        expect(result).toEqual({ content: '', ...(source !== 'vertexai' ? { reasoning: 'Plan' } : {}), tool_calls: [{ id: 'call_lookup', type: 'function', function: { name: 'lookup', arguments: '{"q":"[redacted]"}' }, ...(source === 'openrouter' || source === 'vertexai' ? { thought_signature: '[redacted]' } : {}) }] });
        expect(savedChat()).toEqual(initial); expect(calls).toBe(1); expect(records()[0]).toMatchObject({ status: 'done', committed: false });
    });
    test.each(additionalSources.flatMap(source => [false, true].map(stream => [source, stream])))('returns added source %s schema text without execution proposals (stream=%s)', async (source, should_stream) => {
        additionalProvider(source, should_stream, false, true);
        const bridge = owner();
        await expect(start(bridge.api, { user_input: 'Question', should_stream, custom_api: additionalOptions(source), json_schema: { name: 'answer', value: { type: 'object', properties: { answer: { type: 'string' } } } } })).resolves.toBe('{"answer":"ok"}');
        expect(savedChat()).toEqual(initial); expect(calls).toBe(1);
    });
    test.each(['generate', 'generateRaw'].flatMap(method => [false, true].flatMap(stream => ['saved', 'explicit', 'url'].map(connection => [method, stream, connection]))))('%s applies Helper tool/schema eligibility to the final captured source (stream=%s, connection=%s)', async (method, should_stream, connection) => {
        const settings = readSettings(directories), endpoint = settings.oai_settings.custom_url;
        Object.assign(settings.oai_settings, { chat_completion_source: 'perplexity', perplexity_model: 'sonar', function_calling: false });
        writeSettings(directories, settings);
        const profile = jest.replaceProperty(PROVIDER_PROFILES.perplexity, 'baseUrl', endpoint);
        try {
            route = (_req, res) => should_stream
                ? res.type('text/event-stream').end(token('Reply') + terminal)
                : res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
            const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
            const json_schema = { name: 'answer', value: { type: 'object' } };
            const custom_api = connection === 'saved' ? undefined : { apiurl: endpoint, key: secret, ...(connection === 'explicit' ? { source: 'openai' } : {}) };
            const bridge = owner((event, args) => {
                if (event === 'chat_completion_settings_ready' && connection === 'saved') {
                    for (const field of ['tools', 'tool_choice', 'json_schema']) expect(args[0]).not.toHaveProperty(field);
                }
            });
            await expect(start(bridge.api, { user_input: 'Question', should_stream, tools, tool_choice: 'required', json_schema,
                ...(custom_api ? { custom_api } : {}), ...(method === 'generateRaw' ? { ordered_prompts: ['user_input'] } : {}),
            }, method)).resolves.toBe('Reply');
            if (connection === 'saved') {
                for (const field of ['tools', 'tool_choice', 'response_format']) expect(bodies[0]).not.toHaveProperty(field);
                expect(bridge.diagnostics).toContain("Tool Calling options ignored for unsupported source 'perplexity'.");
            } else {
                expect(bodies[0]).toMatchObject({ tools, tool_choice: 'required', response_format: { type: 'json_schema', json_schema: { name: 'answer', schema: json_schema.value } } });
                expect(bridge.diagnostics.some(message => message.includes('Tool Calling options ignored'))).toBe(false);
            }
            expect(calls).toBe(1); expect(savedChat()).toEqual(initial);
            expect(readSettings(directories)).toEqual(settings);
            expect(records()[0]).toMatchObject({ status: 'done', committed: false });
        } finally { profile.restore(); }
    });
    test.each(['active', 'named', 'raw'].flatMap(mode => [false, true].map(should_stream => [mode, should_stream])))('resolves source bias macros before dispatch without injecting raw/named bias (%s, stream=%s)', async (mode, should_stream) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, inputBoundaryPreset);
        settings.power_user = { user_prompt_bias: '{{incvar::bias_seen}}{{char}} source bias' };
        writeSettings(directories, settings);
        const powerBefore = structuredClone(createSession(sourceRequest).settings.power_user);
        const namedFile = path.join(directories.openAI_Settings, 'Bias source.json');
        fs.writeFileSync(namedFile, JSON.stringify(inputBoundaryPreset));
        const presetBytes = fs.readFileSync(namedFile);
        route = (req, res) => req.body.stream
            ? res.type('text/event-stream').end(token('Reply') + terminal)
            : res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
        const bridge = owner(event => {
            if (event === 'js_generation_started') {
                expect(savedChat()[0].chat_metadata.variables.bias_seen).toBe(1);
                expect(calls).toBe(0);
            }
        });
        const config = { user_input: 'Question', should_stream,
            ...(mode === 'named' ? { preset_name: 'Bias source' } : {}),
            ...(mode === 'raw' ? { ordered_prompts: ['chat_history', 'user_input'] } : {}),
        };
        await expect(start(bridge.api, config, mode === 'raw' ? 'generateRaw' : 'generate')).resolves.toBe('Reply');
        if (mode === 'active') expect(bodies[0].messages.at(-1)).toEqual({ role: 'assistant', content: '1Aria source bias' });
        else expect(bodies[0].messages.some(message => message.content.includes('source bias'))).toBe(false);
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: 'Question' });
        expect(savedChat()[0].chat_metadata.variables.bias_seen).toBe(1);
        expect(savedChat().slice(1)).toEqual(initial.slice(1));
        expect(records()[0]).toMatchObject({ status: 'done', committed: false });
        expect(readSettings(directories).power_user).toEqual(powerBefore);
        expect(fs.readFileSync(namedFile)).toEqual(presetBytes);
    });

    test.each([
        ['user history', '', [{ name: 'Reader', is_user: true, mes: 'Old question', extra: { bias: 'Historic {{char}}' } }, initial[1]], undefined, 'Historic Aria'],
        ['narrator history', '', [{ name: 'Narrator', mes: 'Story', extra: { type: 'narrator', bias: 'Narrated {{char}}' } }, initial[1]], undefined, 'Narrated Aria'],
        ['system history', '', [{ name: 'System', is_system: true, mes: 'Hidden', extra: { bias: 'System {{char}}' } }, initial[1]], undefined, 'System Aria'],
        ['nearest row clears older bias', '', [{ is_user: true, mes: 'Old', extra: { bias: 'Obsolete' } }, { is_user: true, mes: 'New' }, initial[1]], undefined, 'Fallback Aria'],
        ['nonempty input skips history', 'Question', [{ is_user: true, mes: 'Old', extra: { bias: 'Obsolete' } }, initial[1]], undefined, 'Fallback Aria'],
        ['processed input wins', 'BIAS', [initial[1]], '{{bias "Selected"}}{{bias "Aria"}}', ' Selected Aria'],
        ['malformed input falls back', 'BIAS', [initial[1]], '{{bias "broken}', 'Fallback Aria'],
        ['whitespace input bias suppresses fallback', 'BIAS', [initial[1]], '{{bias " "}}', undefined],
    ])('selects source prompt bias from %s', async (_label, user_input, historyRows, replacement, expected) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, inputBoundaryPreset);
        settings.power_user = { user_prompt_bias: 'Fallback {{char}}' };
        if (replacement !== undefined) settings.extension_settings.regex = [{ id: 'input-bias', scriptName: 'Input bias', findRegex: '/BIAS/g', replaceString: replacement, placement: [1], promptOnly: true }];
        writeSettings(directories, settings);
        writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), [initial[0], ...historyRows]);
        const before = fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        await expect(start(owner().api, { user_input })).resolves.toBe('Reply');
        if (expected !== undefined) expect(bodies[0].messages.at(-1)).toEqual({ role: 'assistant', content: expected });
        else expect(bodies[0].messages.some(message => /Fallback|Selected/.test(message.content))).toBe(false);
        expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(before);
    });

    test.each([false, true])('preserves both source bias macro substitutions (new engine=%s)', experimental_macro_engine => {
        const settings = readSettings(directories);
        settings.power_user = { experimental_macro_engine, user_prompt_bias: 'Unused fallback' };
        writeSettings(directories, settings);
        const session = createSession(sourceRequest);
        const context = createMacroContext(session, { name: 'Aria', description: 'Guide' }, savedChat(), selection);
        const bias = resolveMessageBias('{{bias "{{incvar::bias_seen}} {{char}}"}}', savedChat(), session.settings.power_user, context.expand);
        expect(bias).toEqual({ messageBias: ' 1 Aria', promptBias: ' 2 Aria', isUserPromptBias: false });
        expect(context.effects()).toMatchObject({ localDirty: true, metadata: { variables: { bias_seen: 2 } } });
        expect(savedChat()).toEqual(initial);
    });

    test('cancelled source bias preparation keeps its published effects without dispatch or transcript commit', async () => {
        const settings = readSettings(directories);
        settings.power_user = { user_prompt_bias: '{{incvar::bias_seen}}Do not dispatch' };
        writeSettings(directories, settings);
        const bridge = owner(event => {
            if (event === 'js_generation_started') bridge.api.stopGenerationById('bias-cancel');
        });
        await expect(start(bridge.api, { generation_id: 'bias-cancel', user_input: 'Question' })).rejects.toMatchObject({ code: 'conflict' });
        expect(calls).toBe(0);
        expect(savedChat()[0].chat_metadata.variables.bias_seen).toBe(1);
        expect(savedChat().slice(1)).toEqual(initial.slice(1));
        expect(records()[0]).toMatchObject({ status: 'cancelled', drained: true, committed: false });
    });

    test.each(['active', 'named', 'raw'])('%s Helper awaits owned source preparation callbacks and forwards their mutable prompt in exact order', async mode => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset));
        settings.world_info_settings = { world_info: { globalSelect: ['Lifecycle'] }, world_info_depth: 2, world_info_min_activations: 0, world_info_recursive: false };
        fs.writeFileSync(path.join(directories.worlds, 'Lifecycle.json'), JSON.stringify({ entries: { 0: { uid: 0, constant: true, content: 'Command={{getglobalvar::lifecycle_command}}', position: 0, order: 100 } } }));
        writeSettings(directories, settings);
        if (mode === 'named') fs.writeFileSync(path.join(directories.openAI_Settings, 'Lifecycle.json'), JSON.stringify(inputBoundaryPreset));
        let prepared;
        const bridge = owner(async (event, args) => {
            if (event === 'GENERATION_AFTER_COMMANDS') {
                expect(args).toEqual(['normal', {}, false]);
                expect(substituteMacros('{{getvar::lifecycle_input}}')).toBe('ready');
                expect(calls).toBe(0);
                const latest = readSettings(directories);
                latest.extension_settings.variables = { global: { lifecycle_command: 'ready' } };
                writeSettings(directories, latest);
            }
            if (event === 'chat_completion_prompt_ready') {
                expect(args[0].dryRun).toBe(false);
                expect(JSON.stringify(args[0].chat)).toContain('Command=ready');
                prepared = args[0].chat = [...args[0].chat, { role: 'system', content: 'Owned prompt-ready addition' }];
            }
            if (event === 'generate_after_data') {
                expect(args[1]).toBe(false);
                expect(args[0].prompt).toBe(prepared);
                args[0].prompt.push({ role: 'system', content: 'Owned final-data addition' });
            }
            if (event === 'chat_completion_settings_ready') expect(args[0].messages).toEqual(expect.arrayContaining([
                { role: 'system', content: 'Owned prompt-ready addition' }, { role: 'system', content: 'Owned final-data addition' },
            ]));
        });
        await expect(start(bridge.api, { user_input: '{{setvar::lifecycle_input::ready}}Question', ...(mode === 'named' ? { preset_name: 'Lifecycle' } : mode === 'raw' ? { ordered_prompts: ['world_info_before', 'user_input'] } : {}) }, mode === 'raw' ? 'generateRaw' : 'generate')).resolves.toBe('Reply');
        expect(bridge.events.map(({ event }) => event)).toEqual(['js_generation_requested', 'GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data', 'js_generation_started', 'chat_completion_settings_ready', 'js_generation_before_end', 'js_generation_ended']);
        expect(bodies[0].messages).toEqual(expect.arrayContaining([
            { role: 'system', content: 'Owned prompt-ready addition' }, { role: 'system', content: 'Owned final-data addition' },
        ]));
        expect(calls).toBe(1);
        expect(savedChat().slice(1)).toEqual(initial.slice(1));
        expect(records()[0]).toMatchObject({ status: 'done', committed: false, drained: true });
    });

    test.each([undefined, 'chat_completion_prompt_ready', 'generate_after_data'])('Helper preserves admitted tool history and rejects its mutation at %s', async mutateAt => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset), { function_calling: true });
        writeSettings(directories, settings);
        const history = [...initial, { name: 'Reader', is_user: true, mes: 'Earlier question' }, { name: 'System', is_system: true, mes: 'Tool call', extra: { tool_invocations: [{ id: 'call_history', name: 'lookup', parameters: '{}', result: 'Historical result' }] } }, { name: 'Aria', is_user: false, mes: 'Earlier answer' }];
        writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), history);
        const bridge = owner((event, args) => {
            if (event === mutateAt) (event === 'generate_after_data' ? args[0].prompt : args[0].chat).push({ role: 'system', content: 'Unauthorized conversation replacement' });
        });
        const result = start(bridge.api, { user_input: 'Question' });
        if (mutateAt) {
            await expect(result).rejects.toThrow('cannot replace an admitted tool conversation');
            expect(calls).toBe(0);
        } else {
            await expect(result).resolves.toBe('Reply');
            expect(bodies[0].messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'call_history', content: 'Historical result' }));
            expect(calls).toBe(1);
        }
        expect(savedChat().slice(1)).toEqual(history.slice(1));
    });

    test.each(['generate', 'generateRaw'])('%s starts after input macro publication and consumes public settings before private overrides', async method => {
        const bridge = owner((event, args) => {
            if (event === 'js_generation_started') {
                expect(substituteMacros('{{getvar::ready_input}}')).toBe('new');
                expect(calls).toBe(0);
            }
            if (event === 'chat_completion_settings_ready') {
                expect(bridge.events.at(-2).event).toBe('js_generation_started');
                expect(args[0].temperature).toBe(0.4);
                expect(JSON.stringify(args)).not.toContain(secret);
                for (const field of ['url', 'custom_url', 'headers', 'key', 'custom_include_headers', 'custom_include_body']) expect(args[0]).not.toHaveProperty(field);
                args[0].temperature = 0.23;
                args[0].max_tokens = 47;
                args[0].messages.push({ role: 'system', content: 'Final public prompt addition' });
            }
        });
        await expect(start(bridge.api, { user_input: '{{setvar::ready_input::new}}Question', custom_api: { source: 'custom', temperature: 0.4, custom_include_body: { temperature: 0.61 }, custom_include_headers: { 'X-Api-Key': secret } } }, method)).resolves.toBe('Reply');
        expect(bodies[0]).toMatchObject({ temperature: 0.61, max_tokens: 47 });
        expect(bodies[0].messages.at(-1)).toEqual({ role: 'system', content: 'Final public prompt addition' });
        expect(calls).toBe(1);
        expect(savedChat()[0].chat_metadata.variables.ready_input).toBe('new');
        expect(savedChat().slice(1)).toEqual(initial.slice(1));
    });
    test.each(['generate', 'generateRaw'])('%s cannot reintroduce an excluded private body field from settings-ready', async method => {
        const bridge = owner((event, args) => {
            if (event === 'chat_completion_settings_ready') {
                expect(args[0].temperature).toBe(0.4);
                args[0].temperature = 0.23;
                args[0].max_tokens = 47;
            }
        });
        await expect(start(bridge.api, { user_input: 'Question', custom_api: { source: 'custom', temperature: 0.4, custom_exclude_body: ['temperature'] } }, method)).resolves.toBe('Reply');
        expect(bodies[0]).not.toHaveProperty('temperature'); expect(bodies[0].max_tokens).toBe(47);
        expect(calls).toBe(1); expect(savedChat()).toEqual(initial);
    });

    test.each(['generate', 'generateRaw'].flatMap(method => [false, true].map(engine => [method, engine])))('%s expands saved private YAML in source order before settings-ready (new engine=%s)', async (method, experimental_macro_engine) => {
        const settings = readSettings(directories);
        settings.username = 'Reader'; settings.power_user = { experimental_macro_engine };
        Object.assign(settings.oai_settings, {
            custom_include_body: 'private_route: "{{char}}/{{user}}/{{model}}/{{incvar::private_yaml_steps}}"\nglobal_step: "{{incglobalvar::private_yaml_global}}"\napi_key: "private-yaml-secret"\n2temperature: "remove"',
            custom_exclude_body: '- "{{incvar::private_yaml_steps}}temperature"',
            custom_include_headers: 'X-Private-Order: "{{incvar::private_yaml_steps}}"\nX-Api-Key: "private-yaml-header-secret"',
        });
        writeSettings(directories, settings);
        let header;
        route = (request, response) => { header = request.headers['x-private-order']; response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] }); };
        const bridge = owner((event, args) => {
            if (event !== 'chat_completion_settings_ready') return;
            expect(savedChat()[0].chat_metadata.variables).toMatchObject({ private_yaml_steps: 3 });
            expect(readSettings(directories).extension_settings.variables.global.private_yaml_global).toBe(1);
            expect(args[0]).not.toHaveProperty('private_route'); expect(JSON.stringify(args)).not.toContain('private-yaml');
        });
        const posting = jest.spyOn(Worker.prototype, 'postMessage');
        try {
            await expect(start(bridge.api, { user_input: 'Question', custom_api: { source: 'custom', model: 'final-model' } }, method)).resolves.toBe('Reply');
            expect(JSON.stringify(posting.mock.calls)).not.toContain('private-yaml');
        } finally { posting.mockRestore(); }
        expect(bodies[0]).toMatchObject({ model: 'final-model', private_route: 'Aria/Reader/gpt-4/1', global_step: '1', api_key: 'private-yaml-secret' });
        expect(bodies[0]).not.toHaveProperty('2temperature'); expect(header).toBe('3'); expect(calls).toBe(1);
        expect(savedChat().slice(1)).toEqual(initial.slice(1));
        const record = getGeneration(records()[0].requestId, 'native-generation-owner', directories);
        expect(JSON.stringify(record)).not.toContain('private-yaml');
        expect(fs.readFileSync(path.join(root, 'api-v1-generations', `${record.requestId}.json`), 'utf8')).not.toContain('private-yaml');
        expect(readSettings(directories).oai_settings).toEqual(settings.oai_settings);
    });

    test('per-call YAML replaces expanded saved settings without expanding its own literals or losing explicit key priority', async () => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, {
            custom_include_body: 'saved: "{{incvar::saved_yaml_effect}}"',
            custom_include_headers: 'Authorization: "Bearer {{char}}-saved"',
        });
        writeSettings(directories, settings);
        let authorization;
        route = (request, response) => { authorization = request.headers.authorization; response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] }); };
        await expect(start(owner().api, { user_input: 'Question', custom_api: { source: 'custom', apiurl: settings.oai_settings.custom_url, key: 'explicit-private-key', custom_include_body: { literal: '{{char}}' } } })).resolves.toBe('Reply');
        expect(bodies[0].literal).toBe('{{char}}'); expect(bodies[0]).not.toHaveProperty('saved');
        expect(savedChat()[0].chat_metadata.variables.saved_yaml_effect).toBe(1); expect(authorization).toBe('Bearer explicit-private-key'); expect(calls).toBe(1);
    });

    test('saved private YAML keeps its admitted snapshot despite later settings edits', async () => {
        const settings = readSettings(directories); settings.oai_settings.custom_include_body = 'route: "{{char}} admitted"'; writeSettings(directories, settings);
        const bridge = owner(event => {
            if (event !== 'js_generation_started') return;
            const latest = readSettings(directories); latest.oai_settings.custom_include_body = 'route: "changed"'; writeSettings(directories, latest);
        });
        await expect(start(bridge.api, { user_input: 'Question' })).resolves.toBe('Reply');
        expect(bodies[0].route).toBe('Aria admitted'); expect(calls).toBe(1);
        expect(readSettings(directories).oai_settings.custom_include_body).toBe('route: "changed"');
    });

    test.each(['cancel', 'owner'])('%s during private YAML publication prevents late variable effects and provider dispatch', async boundary => {
        const settings = readSettings(directories); settings.oai_settings.custom_include_body = 'route: "{{incvar::cancelled_yaml}}{{incglobalvar::cancelled_yaml}}"'; writeSettings(directories, settings);
        const entered = deferred(), release = deferred();
        const bridge = owner(undefined, { async withMacroEffects(publish) { entered.resolve(); await release.promise; publish(); } });
        const running = start(bridge.api, { generation_id: 'private-yaml-cancel', user_input: 'Question' });
        await entered.promise;
        if (boundary === 'cancel') expect(bridge.api.stopGenerationById('private-yaml-cancel')).toBe(true);
        else bridge.lose();
        release.resolve();
        await expect(running).rejects.toMatchObject({ code: 'conflict' });
        expect(calls).toBe(0); expect(savedChat()).toEqual(initial);
        expect(readSettings(directories).extension_settings.variables?.global?.cancelled_yaml).toBeUndefined();
        expect(records()[0]).toMatchObject({ status: 'cancelled', committed: false, drained: true });
    });

    test.each([false, true].flatMap(engine => ['input', 'output'].map(limit => [engine, limit])))('private YAML %s engine/%s limit errors never disclose connection text or dispatch', async (experimental_macro_engine, limit) => {
        const settings = readSettings(directories); settings.power_user = { experimental_macro_engine };
        settings.extension_settings.variables = { global: { large: 'x'.repeat(600_000) } };
        settings.oai_settings.custom_include_body = `api_key: "private-error-secret"\nroute: "${limit === 'input' ? 'x'.repeat(1_048_576) : '{{getglobalvar::large}}{{getglobalvar::large}}'}"`; writeSettings(directories, settings);
        await expect(start(owner().api, { user_input: 'Question' })).rejects.toMatchObject({ code: 'validation', message: expect.not.stringContaining('private-error-secret') });
        expect(calls).toBe(0); expect(savedChat()).toEqual(initial);
        expect(records()[0]).toMatchObject({ status: 'error', committed: false, drained: true });
    });

    test('an alternate custom endpoint never expands or inherits saved private YAML', async () => {
        const settings = readSettings(directories), endpoint = settings.oai_settings.custom_url;
        settings.oai_settings.custom_url = `${endpoint}/different`;
        settings.oai_settings.custom_include_body = 'private: "{{incvar::foreign_yaml}}{{space::1048577}}"';
        settings.oai_settings.custom_include_headers = 'Authorization: "Bearer foreign-private-key"'; writeSettings(directories, settings);
        await expect(start(owner().api, { user_input: 'Question', custom_api: { source: 'custom', apiurl: endpoint } })).resolves.toBe('Reply');
        expect(calls).toBe(1); expect(bodies[0]).not.toHaveProperty('private'); expect(savedChat()).toEqual(initial);
    });

    test.each([
        ['temperature', 'invalid'], ['max_tokens', -1], ['custom_url', 'http://127.0.0.1:1/'],
        ['headers', { Authorization: 'injected' }], ['chat_completion_source', 'openai'],
        ['tools', [{ type: 'function', function: { name: 'unapproved' } }]], ['stream', true],
    ])('rejects final settings mutation of %s before dispatch', async (field, value) => {
        const bridge = owner((event, args) => { if (event === 'chat_completion_settings_ready') args[0][field] = value; });
        await expect(start(bridge.api, { user_input: 'Question' })).rejects.toMatchObject({ code: 'validation', retryable: false });
        expect(calls).toBe(0);
        expect(records()[0]).toMatchObject({ status: 'error', drained: true, committed: false });
        expect(savedChat()).toEqual(initial);
    });

    test.each(['GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data', 'js_generation_started', 'chat_completion_settings_ready'])('cancels suspended prepared %s callbacks without waiting for user code', async eventName => {
        const entered = deferred(), release = deferred();
        const bridge = owner(event => { if (event === eventName) { entered.resolve(); return release.promise; } });
        const result = start(bridge.api, { generation_id: 'prepared-cancel', user_input: '{{setvar::prepared::visible}}Question' });
        await entered.promise;
        expect(substituteMacros('{{getvar::prepared}}')).toBe('visible');
        expect(bridge.api.stopGenerationById('prepared-cancel')).toBe(true);
        await expect(result).rejects.toMatchObject({ code: 'conflict', retryable: false, details: { drained: true } });
        release.resolve();
        expect(calls).toBe(0);
        expect(records()[0]).toMatchObject({ status: 'cancelled', drained: true });
        expect(bridge.events.some(({ event }) => event === 'js_generation_ended')).toBe(false);
    });

    test('ordinary HTTP worker and native Helper each emit one mutable settings-ready event on the actual native event source', async () => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { custom_model: 'gpt-5', reasoning_effort: 'min', verbosity: 'high', custom_include_body: 'reasoning_effort: vendor\nverbosity: vendor' });
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'settings-ready', name: 'Settings lifecycle', enabled: true, data: {},
            content: `let count = 0;
                eventOn('chat_completion_settings_ready', data => {
                    data.temperature = 0.17;
                    insertOrAssignVariables({ count: ++count, privateLeak: ['url', 'custom_url', 'key', 'headers', 'custom_include_headers'].some(key => key in data) }, { type: 'script' });
                });
                eventOn('helper-settings-ready', async () => { await generate({ user_input: 'Helper turn' }); });`,
        }] } };
        writeSettings(directories, settings);
        const session = createSession(sourceRequest), mode = readTavernHelperRuntimeMode(session);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selection }, sourceRequest);
        const accepted = await prepareProviderSession(sourceRequest);
        const input = validateGenerationInput({ ...selection, input: 'HTTP turn' });
        const { record } = createGeneration({ handle: accepted.handle, clientRequestId: 'http-settings-ready', ...selection, type: 'normal', directories, requestIdentity: input });
        const result = runGeneration(sourceRequest, accepted, record, input); work.push(result); await result;
        expect(record).toMatchObject({ status: 'done', committed: true });
        await emitTavernHelperRuntimeEvent(session, 'helper-settings-ready');
        expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data).toMatchObject({ count: 2, privateLeak: false });
        expect(bodies.map(body => body.temperature)).toEqual([0.17, 0.17]);
        expect(bodies.map(({ reasoning_effort, verbosity }) => ({ reasoning_effort, verbosity }))).toEqual([
            { reasoning_effort: 'low', verbosity: 'high' }, { reasoning_effort: 'low', verbosity: 'high' },
        ]);
        expect(calls).toBe(2);
    });
    async function loadedRuntime(content, selected = selection, controller = false) {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, inputBoundaryPreset);
        settings.world_info_settings = { world_info: { globalSelect: ['Loaded'] }, world_info_depth: 4, world_info_recursive: false };
        const book = path.join(directories.worlds, 'Loaded.json');
        fs.writeFileSync(book, JSON.stringify({ entries: {
            1: { uid: 1, key: ['missing-loaded-key'], keysecondary: [], content: 'LOADED ORIGINAL', position: 0, order: 100 },
            2: { uid: 2, key: [], constant: true, content: 'LOADED REMOVED', position: 0, order: 90 },
        } }));
        const preset = path.join(directories.openAI_Settings, 'Loaded preset.json');
        fs.writeFileSync(preset, JSON.stringify(inputBoundaryPreset));
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [
            ...(controller ? [{ type: 'script', id: 'loaded-controller', name: 'Loaded controller', enabled: true, data: {},
                content: "let release; eventOn('loaded-register-release', callback => { release = callback; }); eventOn('loaded-capture-release', capture => capture(release));" }] : []),
            { type: 'script', id: 'loaded-listener', name: 'Loaded listener', enabled: true, data: {}, content },
        ] } };
        writeSettings(directories, settings);
        const session = createSession(sourceRequest), mode = readTavernHelperRuntimeMode(session);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selected }, sourceRequest);
        return { session, book, preset };
    }
    async function loadedLog(session, message) {
        for (let attempt = 0; attempt < 200; attempt++) {
            if (readTavernHelperScriptLogs(session, 'global:global:loaded-listener').logs.some(log => log.message === message)) return;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw Error(`Native loaded listener did not reach ${message}`);
    }
    const forceSupport = `let forceEntry;
        eventOn(tavern_events.WORLDINFO_ENTRIES_LOADED, lores => {
            forceEntry = lores.globalLore[0];
            lores.globalLore.splice(1);
        });
        eventOn('force-enqueue', async content => {
            await eventEmitAndWait(tavern_events.WORLDINFO_FORCE_ACTIVATE, [{ ...forceEntry, key: [], content }]);
        });
        eventOn('force-start', async () => { await generate({ user_input: 'Force question' }); });`;
    test.each(['eventEmit', 'eventEmitAndWait'].flatMap(method => [false, true].map(group => [method, group])))('WORLDINFO_FORCE_ACTIVATE native %s replaces loaded entry in saved-script generate without persistence (group=%s)', async (method, group) => {
        const groupData = group ? groupFixture(true) : undefined;
        const selected = groupData?.selected ?? selection;
        const { session, book, preset } = await loadedRuntime(forceSupport + `
            eventOn(tavern_events.WORLDINFO_ENTRIES_LOADED, async lores => {
                const entry = lores.globalLore[0];
                await ${method}(tavern_events.WORLDINFO_FORCE_ACTIVATE, [{ ...entry, key: [], content: 'FORCED OVERWRITTEN' }]);
                await ${method}(tavern_events.WORLDINFO_FORCE_ACTIVATE, [{ ...entry, key: [], content: 'FORCED NATIVE REPLACEMENT' }]);
                await ${method}(tavern_events.WORLDINFO_FORCE_ACTIVATE, [
                    { ...entry, world: 'Unselected', content: 'INVENTED BOOK' },
                    { ...entry, uid: 99, content: 'INVENTED UID' },
                    { uid: entry.uid, content: 'MISSING WORLD' },
                    { world: entry.world, content: 'MISSING UID' },
                    Object.assign(Object.create({ world: entry.world }), { uid: entry.uid, content: 'INHERITED WORLD' }),
                ]);
            });`, selected);
        const chatFile = groupData?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const before = { settings: readSettings(directories), book: fs.readFileSync(book), preset: fs.readFileSync(preset), chat: fs.readFileSync(chatFile) };
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        expect(calls).toBe(1);
        const text = bodies[0].messages.map(message => message.content).join('\n');
        expect(text).toContain('FORCED NATIVE REPLACEMENT');
        expect(text).not.toMatch(/LOADED ORIGINAL|LOADED REMOVED|FORCED OVERWRITTEN|INVENTED|MISSING WORLD|MISSING UID|INHERITED WORLD/);
        expect(records(selected)).toEqual([expect.objectContaining({ status: 'done', committed: false })]);
        expect(fs.readFileSync(chatFile)).toEqual(before.chat);
        expect(readSettings(directories)).toEqual(before.settings);
        expect(fs.readFileSync(book)).toEqual(before.book);
        expect(fs.readFileSync(preset)).toEqual(before.preset);
        expect(savedChat()).toEqual(initial);
    });
    test.each([false, true])('WORLDINFO_FORCE_ACTIVATE reaches ordinary HTTP provider input and commits only normal chat effects (group=%s)', async group => {
        const groupData = group ? groupFixture(true) : undefined;
        if (group) fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ ...groupData.group, members: ['Aria.png'], disabled_members: [], generation_mode: 0 }));
        const selected = groupData?.selected ?? selection;
        const { book, preset } = await loadedRuntime(forceSupport + `
            eventOn(tavern_events.WORLDINFO_ENTRIES_LOADED, async lores => {
                await eventEmitAndWait(tavern_events.WORLDINFO_FORCE_ACTIVATE, [{ ...lores.globalLore[0], key: [], content: '{{setvar::force_mark::kept}}FORCED HTTP' }]);
            });`, selected);
        const before = { settings: readSettings(directories), book: fs.readFileSync(book), preset: fs.readFileSync(preset) };
        const accepted = await prepareProviderSession(sourceRequest);
        const input = group ? { groupId: 'team', chatId: 'shared', type: 'normal', input: 'Force question', overrides: {} } : validateGenerationInput({ ...selection, input: 'Force question' });
        const { record } = createGeneration({ handle: accepted.handle, clientRequestId: 'http-force', characterId: group ? 'team' : 'Aria', chatId: selected.chatId, type: 'normal', ...(group ? { targetKind: 'group' } : {}), directories, requestIdentity: input });
        const pending = group ? runGroupGeneration(sourceRequest, accepted, record, input) : runGeneration(sourceRequest, accepted, record, input);
        work.push(pending); await pending;
        expect(record).toMatchObject({ status: 'done', committed: true });
        expect(calls).toBe(1);
        const text = bodies[0].messages.map(message => message.content).join('\n');
        expect(text).toContain('FORCED HTTP');
        expect(text).not.toMatch(/LOADED ORIGINAL|LOADED REMOVED|setvar/);
        const chat = group ? readChat(groupData.file) : savedChat();
        expect(chat[0].chat_metadata.variables).toMatchObject({ force_mark: 'kept' });
        expect(chat.slice(-2)).toEqual([expect.objectContaining({ is_user: true, mes: 'Force question' }), expect.objectContaining({ is_user: false, mes: 'Reply' })]);
        expect(chat.slice(1, -2)).toEqual(group ? groupData.messages : initial.slice(1));
        expect(readSettings(directories)).toEqual(before.settings);
        expect(fs.readFileSync(book)).toEqual(before.book);
        expect(fs.readFileSync(preset)).toEqual(before.preset);
        if (group) expect(savedChat()).toEqual(initial);
    });
    test('WORLDINFO_FORCE_ACTIVATE outside callbacks snapshots the next scan, overwrites once and survives preview', async () => {
        const { session, book } = await loadedRuntime(forceSupport + `eventOn('force-mutable', async () => {
            const entry = { ...forceEntry, key: [], content: 'FORCED BEFORE MUTATION' };
            await eventEmitAndWait(tavern_events.WORLDINFO_FORCE_ACTIVATE, [entry]);
            entry.content = 'FORCED NEXT SNAPSHOT';
        });`);
        const before = { settings: readSettings(directories), book: fs.readFileSync(book), chat: fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl')) };
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        await emitTavernHelperRuntimeEvent(session, 'force-enqueue', ['FORCED OLD']);
        await emitTavernHelperRuntimeEvent(session, 'force-mutable');
        const preview = await buildPrompt(createSession(sourceRequest), { name: 'Aria', description: 'Guide' }, savedChat(), { ...selection, type: 'normal', preview: true });
        expect(preview.messages.map(message => message.content).join('\n')).not.toMatch(/FORCED OLD|FORCED NEXT SNAPSHOT/);
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        const texts = bodies.map(body => body.messages.map(message => message.content).join('\n'));
        expect(texts[0]).not.toContain('FORCED');
        expect(texts[1]).toContain('FORCED NEXT SNAPSHOT');
        expect(texts[1]).not.toContain('FORCED OLD');
        expect(texts[2]).not.toContain('FORCED');
        expect(calls).toBe(3);
        expect(records()).toEqual(Array.from({ length: 3 }, () => expect.objectContaining({ status: 'done', committed: false })));
        expect(readSettings(directories)).toEqual(before.settings);
        expect(fs.readFileSync(book)).toEqual(before.book);
        expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(before.chat);
    });
    test('WORLDINFO_FORCE_ACTIVATE native scan callbacks feed the next current loop and final activation targets the next scan', async () => {
        const { session, book } = await loadedRuntime(forceSupport + `let scans = 0, activated = false;
            eventOn(tavern_events.WORLDINFO_SCAN_DONE, async scan => {
                if (++scans === 1) {
                    await eventEmitAndWait(tavern_events.WORLDINFO_FORCE_ACTIVATE, [{ ...scan.sortedEntries[0], key: [], content: 'FORCED SCAN LOOP' }]);
                    scan.state.next = 2;
                } else scan.state.next = 0;
            });
            eventOn(tavern_events.WORLD_INFO_ACTIVATED, async entries => {
                if (activated || !entries.length) return;
                activated = true;
                await eventEmitAndWait(tavern_events.WORLDINFO_FORCE_ACTIVATE, [{ ...entries[0], content: 'FORCED AFTER ACTIVATION' }]);
            });`);
        const settings = readSettings(directories), bytes = fs.readFileSync(book);
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        const texts = bodies.map(body => body.messages.map(message => message.content).join('\n'));
        expect(texts[0]).toContain('FORCED SCAN LOOP');
        expect(texts[0]).not.toContain('FORCED AFTER ACTIVATION');
        expect(texts[1]).toContain('FORCED AFTER ACTIVATION');
        expect(texts[1]).not.toContain('FORCED SCAN LOOP');
        expect(texts[2]).not.toContain('FORCED');
        expect(savedChat()).toEqual(initial);
        expect(readSettings(directories)).toEqual(settings); expect(fs.readFileSync(book)).toEqual(bytes);
    });
    test.each(['empty', 'disabled'])('WORLDINFO_FORCE_ACTIVATE %s scan retains pending only when the source reset is skipped', async state => {
        const { session, book } = await loadedRuntime(forceSupport + `let mode = 'normal';
            eventOn('force-mode', value => { mode = value; });
            eventOn(tavern_events.WORLDINFO_ENTRIES_LOADED, lores => {
                if (mode === 'empty') lores.globalLore.splice(0);
                else if (mode === 'disabled') lores.globalLore[0].disable = true;
            });`);
        const settings = readSettings(directories), bytes = fs.readFileSync(book);
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        await emitTavernHelperRuntimeEvent(session, 'force-enqueue', ['FORCED PENDING']);
        await emitTavernHelperRuntimeEvent(session, 'force-mode', [state]);
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        await emitTavernHelperRuntimeEvent(session, 'force-mode', ['normal']);
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        const texts = bodies.map(body => body.messages.map(message => message.content).join('\n'));
        expect(texts[1]).not.toContain('FORCED PENDING');
        expect(texts[2].includes('FORCED PENDING')).toBe(state === 'empty');
        expect(texts[3]).not.toContain('FORCED PENDING');
        expect(calls).toBe(4); expect(savedChat()).toEqual(initial);
        expect(readSettings(directories)).toEqual(settings); expect(fs.readFileSync(book)).toEqual(bytes);
    });
    test('WORLDINFO_FORCE_ACTIVATE outside a suspended scan keeps a newer same-key token for the next snapshot', async () => {
        const { session, book } = await loadedRuntime(forceSupport + `let hold = false;
            eventOn('force-hold', () => { hold = true; });
            eventOn(tavern_events.WORLDINFO_ENTRIES_LOADED, async () => {
                if (!hold) return;
                hold = false;
                await new Promise(resolve => { eventEmit('loaded-register-release', resolve); console.info('force-held'); });
            });`, selection, true);
        const bytes = fs.readFileSync(book), settings = readSettings(directories);
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        await emitTavernHelperRuntimeEvent(session, 'force-enqueue', ['FORCED CLAIMED TOKEN']);
        await emitTavernHelperRuntimeEvent(session, 'force-hold');
        const pending = emitTavernHelperRuntimeEvent(session, 'force-start'); work.push(pending); void pending.catch(() => {});
        await loadedLog(session, 'force-held');
        await emitTavernHelperRuntimeEvent(session, 'force-enqueue', ['FORCED NEW TOKEN']);
        let release;
        await emitTavernHelperRuntimeEvent(session, 'loaded-capture-release', [callback => { release = callback; }]);
        release(); await pending;
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        const texts = bodies.map(body => body.messages.map(message => message.content).join('\n'));
        expect(texts[1]).toContain('FORCED CLAIMED TOKEN');
        expect(texts[1]).not.toContain('FORCED NEW TOKEN');
        expect(texts[2]).toContain('FORCED NEW TOKEN');
        expect(texts[2]).not.toContain('FORCED CLAIMED TOKEN');
        expect(texts[3]).not.toContain('FORCED');
        expect(savedChat()).toEqual(initial);
        expect(readSettings(directories)).toEqual(settings); expect(fs.readFileSync(book)).toEqual(bytes);
    });
    test.each(['cancel', 'replace', 'stop'])('WORLDINFO_FORCE_ACTIVATE %s before reset retains only live-owner pending work and rejects late callback emissions', async action => {
        const { session, book } = await loadedRuntime(forceSupport + `let hold = false;
            eventOn('force-hold', () => { hold = true; });
            eventOn(tavern_events.WORLDINFO_ENTRIES_LOADED, async lores => {
                if (!hold) return;
                hold = false;
                await new Promise(resolve => { eventEmit('loaded-register-release', resolve); console.info('force-held'); });
                try {
                    await eventEmitAndWait(tavern_events.WORLDINFO_FORCE_ACTIVATE, [{ ...lores.globalLore[0], content: '{{setvar::force_late::bad}}FORCED LATE CLOSED SCOPE' }]);
                } finally { console.info('force-released'); }
            });`, selection, true);
        const bytes = fs.readFileSync(book), settings = readSettings(directories), chat = fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        await emitTavernHelperRuntimeEvent(session, 'force-enqueue', ['FORCED BEFORE RESET']);
        await emitTavernHelperRuntimeEvent(session, 'force-hold');
        const pending = emitTavernHelperRuntimeEvent(session, 'force-start'); work.push(pending); void pending.catch(() => {});
        await loadedLog(session, 'force-held');
        const admitted = records().find(record => record.status !== 'done');
        let release;
        await emitTavernHelperRuntimeEvent(session, 'loaded-capture-release', [callback => { release = callback; }]);
        expect(typeof release).toBe('function');
        if (action === 'cancel') cancel(getGeneration(admitted.requestId, 'native-generation-owner', directories));
        else if (action === 'replace') await restartTavernHelperScript(session, 'global:global:loaded-listener');
        else await stopTavernHelperRuntime(session);
        await pending;
        release();
        if (action === 'cancel') await loadedLog(session, 'force-released');
        expect(calls).toBe(1);
        expect(getGeneration(admitted.requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'cancelled', committed: false, providerDispatched: false });
        if (action === 'stop') await startTavernHelperRuntime(session, selection, sourceRequest);
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        const texts = bodies.map(body => body.messages.map(message => message.content).join('\n'));
        expect(texts[1].includes('FORCED BEFORE RESET')).toBe(action === 'cancel');
        expect(texts[2]).not.toContain('FORCED');
        expect(texts.join('\n')).not.toMatch(/FORCED LATE CLOSED SCOPE|force_late/);
        expect(calls).toBe(3);
        expect(readSettings(directories)).toEqual(settings); expect(fs.readFileSync(book)).toEqual(bytes);
        expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(chat);
    });
    test('WORLDINFO_FORCE_ACTIVATE callback failure before reset retains queued entry for a later successful scan', async () => {
        const { session, book } = await loadedRuntime(forceSupport + `let fail = false;
            eventOn('force-fail', () => { fail = true; });
            eventOn(tavern_events.WORLDINFO_ENTRIES_LOADED, () => {
                if (fail) { fail = false; throw Error('Expected force callback failure before reset'); }
            });`);
        const settings = readSettings(directories), bytes = fs.readFileSync(book);
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        await emitTavernHelperRuntimeEvent(session, 'force-enqueue', ['FORCED RETAINED AFTER FAILURE']);
        await emitTavernHelperRuntimeEvent(session, 'force-fail');
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        expect(calls).toBe(1);
        const failed = records().find(record => record.status === 'error');
        expect(failed).toBeDefined();
        expect(getGeneration(failed.requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'error', committed: false, providerDispatched: false });
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        const texts = bodies.map(body => body.messages.map(message => message.content).join('\n'));
        expect(texts[1]).toContain('FORCED RETAINED AFTER FAILURE');
        expect(texts[2]).not.toContain('FORCED RETAINED AFTER FAILURE');
        expect(savedChat()).toEqual(initial);
        expect(readSettings(directories)).toEqual(settings); expect(fs.readFileSync(book)).toEqual(bytes);
    });
    test('WORLDINFO_FORCE_ACTIVATE rejects malformed and oversized batches atomically without replacing an accepted entry', async () => {
        const { session, book } = await loadedRuntime(forceSupport + `
            eventOn('force-invalid', async () => {
                const bad = { ...forceEntry, content: 'FORCED REJECTED REPLACEMENT' };
                let rejected = 0;
                for (const batch of [{ entries: [bad] }, [bad, null], Array(20001).fill(bad), [{ ...bad, content: 'x'.repeat(33554432) }]]) {
                    try { await eventEmitAndWait(tavern_events.WORLDINFO_FORCE_ACTIVATE, batch); }
                    catch (error) { if (error.status === 422 && error.code === 'validation') rejected++; }
                }
                console.info('force-invalid-' + rejected);
            });`);
        const settings = readSettings(directories), bytes = fs.readFileSync(book);
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        await emitTavernHelperRuntimeEvent(session, 'force-enqueue', ['FORCED ACCEPTED BEFORE INVALID']);
        await emitTavernHelperRuntimeEvent(session, 'force-invalid');
        await loadedLog(session, 'force-invalid-4');
        await emitTavernHelperRuntimeEvent(session, 'force-start');
        const text = bodies[1].messages.map(message => message.content).join('\n');
        expect(text).toContain('FORCED ACCEPTED BEFORE INVALID');
        expect(text).not.toContain('FORCED REJECTED REPLACEMENT');
        expect(calls).toBe(2); expect(savedChat()).toEqual(initial);
        expect(readSettings(directories)).toEqual(settings); expect(fs.readFileSync(book)).toEqual(bytes);
    });
    const loadedMutation = `let loadedCount = 0;
        eventOn(tavern_events.WORLDINFO_ENTRIES_LOADED, async lores => {
            await new Promise(resolve => setTimeout(resolve, 1));
            const entry = lores.globalLore[0];
            entry.key.splice(0, entry.key.length, 'Greeting', 'Group history', 'Loaded question');
            entry.content = 'LOADED EDIT ' + ++loadedCount;
            lores.globalLore.splice(1, 1, { ...entry, uid: 3, order: 200, content: 'LOADED ADDITION' });
            lores.characterLore.push(entry);
        });
        eventOn(tavern_events.WORLDINFO_ENTRIES_LOADED, lores => {
            if (lores.globalLore[0] !== lores.characterLore.at(-1)) throw Error('Loaded entry alias was lost');
            lores.characterLore.at(-1).content += ' SHARED';
            lores.globalLore = [];
        });`;
    test.each(['ordinary', 'named', 'raw'].flatMap(mode => [false, true].map(group => [mode, group])))('WORLDINFO_ENTRIES_LOADED changes the actual saved-script %s prompt once without saving lore (group=%s)', async (mode, group) => {
        const groupData = group ? groupFixture(true) : undefined;
        const selected = groupData?.selected ?? selection;
        const config = { user_input: 'Loaded question', ...(mode === 'named' ? { preset_name: 'Loaded preset' } : mode === 'raw' ? { ordered_prompts: ['world_info_before', 'chat_history', 'user_input'] } : {}) };
        const { session, book, preset } = await loadedRuntime(loadedMutation + `eventOn('loaded-start', async () => { await ${mode === 'raw' ? 'generateRaw' : 'generate'}(${JSON.stringify(config)}); });`, selected);
        const before = { settings: readSettings(directories), book: fs.readFileSync(book), preset: fs.readFileSync(preset), chat: fs.readFileSync(groupData?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl')) };
        await emitTavernHelperRuntimeEvent(session, 'loaded-start');
        const text = bodies[0]?.messages.map(message => message.content).join('\n');
        expect(text).toContain('LOADED EDIT 1 SHARED');
        expect(text).toContain('LOADED ADDITION');
        expect(text).not.toMatch(/LOADED ORIGINAL|LOADED REMOVED|LOADED EDIT 2/);
        expect(calls).toBe(1);
        expect(records(selected)).toEqual([expect.objectContaining({ status: 'done', committed: false })]);
        expect(readSettings(directories)).toEqual(before.settings);
        expect(fs.readFileSync(book)).toEqual(before.book);
        expect(fs.readFileSync(preset)).toEqual(before.preset);
        expect(fs.readFileSync(groupData?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(before.chat);
        expect(savedChat()).toEqual(initial);
    });
    test.each([false, true])('WORLDINFO_ENTRIES_LOADED edits ordinary HTTP provider input before activation (group=%s)', async group => {
        const groupData = group ? groupFixture(true) : undefined;
        if (group) fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ ...groupData.group, members: ['Aria.png'], disabled_members: [], generation_mode: 0 }));
        const selected = groupData?.selected ?? selection;
        const { book, preset } = await loadedRuntime(loadedMutation, selected);
        const settings = readSettings(directories), bytes = fs.readFileSync(book), presetBytes = fs.readFileSync(preset);
        const accepted = await prepareProviderSession(sourceRequest);
        const input = group ? { groupId: 'team', chatId: 'shared', type: 'normal', input: 'Loaded question', overrides: {} } : validateGenerationInput({ ...selection, input: 'Loaded question' });
        const { record } = createGeneration({ handle: accepted.handle, clientRequestId: 'http-loaded', characterId: group ? 'team' : 'Aria', chatId: selected.chatId, type: 'normal', ...(group ? { targetKind: 'group' } : {}), directories, requestIdentity: input });
        const result = group ? runGroupGeneration(sourceRequest, accepted, record, input) : runGeneration(sourceRequest, accepted, record, input);
        work.push(result); await result;
        expect(record).toMatchObject({ status: 'done', committed: true });
        const text = bodies[0]?.messages.map(message => message.content).join('\n');
        expect(text).toContain('LOADED EDIT 1 SHARED'); expect(text).toContain('LOADED ADDITION');
        expect(text).not.toMatch(/LOADED ORIGINAL|LOADED REMOVED|LOADED EDIT 2/);
        expect(calls).toBe(1);
        expect(readSettings(directories)).toEqual(settings); expect(fs.readFileSync(book)).toEqual(bytes); expect(fs.readFileSync(preset)).toEqual(presetBytes);
        const chat = group ? readChat(groupData.file) : savedChat();
        expect(chat.slice(-2)).toEqual([expect.objectContaining({ is_user: true, mes: 'Loaded question' }), expect.objectContaining({ is_user: false, mes: 'Reply' })]);
        expect(chat.slice(1, -2)).toEqual(group ? groupData.messages : initial.slice(1));
        if (group) expect(savedChat()).toEqual(initial);
    });
    test.each(['cancel', 'replace', 'stop'])('WORLDINFO_ENTRIES_LOADED %s fences a suspended native listener and never replays its edits', async action => {
        const content = `let count = 0;
            eventOn(tavern_events.WORLDINFO_ENTRIES_LOADED, async lores => {
                if (++count === 1) {
                    await new Promise(resolve => { eventEmit('loaded-register-release', resolve); console.info('loaded-held'); });
                    lores.globalLore[0].constant = true;
                    lores.globalLore[0].content = '{{setvar::loaded_late::bad}}{{setglobalvar::loaded_late::bad}}STALE LOADED';
                    console.info('loaded-released');
                } else {
                    lores.globalLore[0].constant = true;
                    lores.globalLore[0].content = 'FRESH LOADED ' + count;
                }
            });
            eventOn('loaded-fresh', () => { count = 1; });
            eventOn('loaded-start', async () => { await generate({ user_input: 'Loaded question' }); });`;
        const { session, book } = await loadedRuntime(content, selection, true);
        const bytes = fs.readFileSync(book), settings = readSettings(directories);
        const pending = emitTavernHelperRuntimeEvent(session, 'loaded-start'); work.push(pending); void pending.catch(() => {});
        await loadedLog(session, 'loaded-held');
        const admitted = records()[0];
        expect(calls).toBe(0);
        let release;
        await emitTavernHelperRuntimeEvent(session, 'loaded-capture-release', [callback => { release = callback; }]);
        expect(typeof release).toBe('function');
        if (action === 'cancel') cancel(getGeneration(admitted.requestId, 'native-generation-owner', directories));
        else if (action === 'replace') await restartTavernHelperScript(session, 'global:global:loaded-listener');
        else await stopTavernHelperRuntime(session);
        release();
        await pending;
        expect(calls).toBe(0);
        expect(getGeneration(admitted.requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'cancelled', providerDispatched: false });
        expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings); expect(fs.readFileSync(book)).toEqual(bytes);
        if (action === 'stop') await startTavernHelperRuntime(session, selection, sourceRequest);
        if (action !== 'cancel') await emitTavernHelperRuntimeEvent(session, 'loaded-fresh');
        await emitTavernHelperRuntimeEvent(session, 'loaded-start');
        expect(calls).toBe(1);
        expect(JSON.stringify(bodies[0].messages)).toContain('FRESH LOADED 2');
        expect(JSON.stringify(bodies[0].messages)).not.toContain('STALE LOADED');
        expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
        expect(fs.readFileSync(book)).toEqual(bytes);
    });

    const scanMutation = `let loadedCount = 0, scanCount = 0;
        eventOn(tavern_events.WORLDINFO_ENTRIES_LOADED, async lores => {
            await new Promise(resolve => setTimeout(resolve, 1));
            const entry = lores.globalLore[0];
            entry.constant = true;
            entry.content = 'SCAN LOADED ' + ++loadedCount;
            lores.globalLore.push({ ...entry, uid: 3, constant: false, key: ['missing-scan-key'], content: 'SCAN DORMANT' });
        });
        eventOn(tavern_events.WORLDINFO_ENTRIES_LOADED, lores => {
            if (lores.globalLore[0].content !== 'SCAN LOADED 1') throw Error('Loaded listener was not awaited');
            lores.globalLore[0].content += ' READY';
        });
        eventOn(tavern_events.WORLDINFO_SCAN_DONE, async scan => {
            await new Promise(resolve => setTimeout(resolve, 1));
            const entry = scan.activated.entries.get('Loaded.1');
            if (entry.content !== 'SCAN LOADED 1 READY') throw Error('Scan ran before loaded listeners finished');
            if (scan.timedEffects.isValidEffectType('sticky') !== true
                || scan.timedEffects.isEffectActive('sticky', entry) !== false
                || scan.timedEffects.getEffectMetadata('sticky', entry) !== undefined) throw Error('Timed effects methods must return synchronously');
            scan.new.all.find(row => row.uid === 1).content = 'SCAN EDIT ' + ++scanCount;
            scan.new.successful.find(row => row.uid === 1).content += ' NEW ARRAYS';
            scan.activated.entries.delete('Loaded.2');
            const addition = scan.sortedEntries.find(row => row.uid === 3);
            addition.content = 'SCAN ADDITION SYNC EFFECTS';
            scan.activated.entries.set('Loaded.3', addition);
        });
        eventOn(tavern_events.WORLDINFO_SCAN_DONE, async scan => {
            await new Promise(resolve => setTimeout(resolve, 1));
            const entry = scan.activated.entries.get('Loaded.1');
            if (entry.content !== 'SCAN EDIT 1 NEW ARRAYS') throw Error('First scan listener was not awaited');
            entry.content += ' SECOND AWAITED';
        });`;
    test.each(['ordinary', 'named', 'raw'].flatMap(mode => [false, true].map(group => [mode, group])))('WORLDINFO_SCAN_DONE saved-script %s listeners edit the outgoing prompt without committing (group=%s)', async (mode, group) => {
        const groupData = group ? groupFixture(true) : undefined;
        const selected = groupData?.selected ?? selection;
        const config = { user_input: 'Loaded question', ...(mode === 'named' ? { preset_name: 'Loaded preset' } : mode === 'raw' ? { ordered_prompts: ['world_info_before', 'chat_history', 'user_input'] } : {}) };
        const { session, book, preset } = await loadedRuntime(scanMutation + `eventOn('scan-start', async () => { await ${mode === 'raw' ? 'generateRaw' : 'generate'}(${JSON.stringify(config)}); });`, selected);
        const chatFile = groupData?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const groupFile = group ? path.join(directories.groups, 'team.json') : undefined;
        const before = { settings: readSettings(directories), book: fs.readFileSync(book), preset: fs.readFileSync(preset), chat: fs.readFileSync(chatFile), group: groupFile && fs.readFileSync(groupFile) };
        await emitTavernHelperRuntimeEvent(session, 'scan-start');
        const text = bodies[0]?.messages.map(message => message.content).join('\n');
        expect(text).toContain('SCAN EDIT 1 NEW ARRAYS SECOND AWAITED');
        expect(text).toContain('SCAN ADDITION SYNC EFFECTS');
        expect(text).not.toMatch(/LOADED ORIGINAL|LOADED REMOVED|SCAN LOADED|SCAN DORMANT|SCAN EDIT 2/);
        expect(calls).toBe(1);
        expect(records(selected)).toEqual([expect.objectContaining({ status: 'done', committed: false })]);
        expect(readSettings(directories)).toEqual(before.settings);
        expect(fs.readFileSync(book)).toEqual(before.book);
        expect(fs.readFileSync(preset)).toEqual(before.preset);
        expect(fs.readFileSync(chatFile)).toEqual(before.chat);
        if (group) expect(fs.readFileSync(groupFile)).toEqual(before.group);
        expect(savedChat()).toEqual(initial);
    });
    test.each([false, true])('WORLDINFO_SCAN_DONE saved-script listeners mutate ordinary HTTP provider input and preserve normal commits (group=%s)', async group => {
        const groupData = group ? groupFixture(true) : undefined;
        if (group) fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ ...groupData.group, members: ['Aria.png'], disabled_members: [], generation_mode: 0 }));
        else writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), [{ chat_metadata: { keep: true, variables: { retained: 'yes' } } }, ...initial.slice(1)]);
        const selected = groupData?.selected ?? selection;
        const { book, preset } = await loadedRuntime(scanMutation, selected);
        const before = { settings: readSettings(directories), book: fs.readFileSync(book), preset: fs.readFileSync(preset), group: group && fs.readFileSync(path.join(directories.groups, 'team.json')) };
        const accepted = await prepareProviderSession(sourceRequest);
        const input = group ? { groupId: 'team', chatId: 'shared', type: 'normal', input: 'Loaded question', overrides: {} } : validateGenerationInput({ ...selection, input: 'Loaded question' });
        const { record } = createGeneration({ handle: accepted.handle, clientRequestId: 'http-scan', characterId: group ? 'team' : 'Aria', chatId: selected.chatId, type: 'normal', ...(group ? { targetKind: 'group' } : {}), directories, requestIdentity: input });
        const result = group ? runGroupGeneration(sourceRequest, accepted, record, input) : runGeneration(sourceRequest, accepted, record, input);
        work.push(result); await result;
        expect(record).toMatchObject({ status: 'done', committed: true });
        const text = bodies[0]?.messages.map(message => message.content).join('\n');
        expect(text).toContain('SCAN EDIT 1 NEW ARRAYS SECOND AWAITED');
        expect(text).toContain('SCAN ADDITION SYNC EFFECTS');
        expect(text).not.toMatch(/LOADED ORIGINAL|LOADED REMOVED|SCAN LOADED|SCAN DORMANT|SCAN EDIT 2/);
        expect(calls).toBe(1);
        expect(readSettings(directories)).toEqual(before.settings);
        expect(fs.readFileSync(book)).toEqual(before.book);
        expect(fs.readFileSync(preset)).toEqual(before.preset);
        if (group) expect(fs.readFileSync(path.join(directories.groups, 'team.json'))).toEqual(before.group);
        const chat = group ? readChat(groupData.file) : savedChat();
        expect(chat[0].chat_metadata).toMatchObject({ keep: true, variables: { retained: 'yes' } });
        expect(chat.slice(-2)).toEqual([expect.objectContaining({ is_user: true, mes: 'Loaded question' }), expect.objectContaining({ is_user: false, mes: 'Reply' })]);
        expect(chat.slice(1, -2)).toEqual(group ? groupData.messages : initial.slice(1));
        if (group) expect(savedChat()).toEqual(initial);
    });
    test.each(['cancel', 'replace', 'stop'].flatMap(action => [false, true].map(group => [action, group])))('WORLDINFO_SCAN_DONE %s fences a suspended saved-script listener and the next generation is fresh (group=%s)', async (action, group) => {
        const groupData = group ? groupFixture(true) : undefined;
        const selected = groupData?.selected ?? selection;
        const content = `let count = 0;
            eventOn(tavern_events.WORLDINFO_ENTRIES_LOADED, lores => { lores.globalLore[0].constant = true; });
            eventOn(tavern_events.WORLDINFO_SCAN_DONE, async scan => {
                const entry = scan.activated.entries.get('Loaded.1');
                if (++count === 1) {
                    await new Promise(resolve => { eventEmit('loaded-register-release', resolve); console.info('scan-held'); });
                    entry.content = '{{setvar::scan_late::bad}}{{setglobalvar::scan_late::bad}}STALE SCAN';
                    scan.activated.entries.delete('Loaded.2');
                    console.info('scan-released');
                } else {
                    entry.content = 'FRESH SCAN ' + count;
                }
            });
            eventOn('scan-fresh', () => { count = 1; });
            eventOn('scan-start', async () => { await generate({ user_input: 'Loaded question' }); });`;
        const { session, book, preset } = await loadedRuntime(content, selected, true);
        const chatFile = groupData?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const groupFile = group ? path.join(directories.groups, 'team.json') : undefined;
        const before = { settings: readSettings(directories), book: fs.readFileSync(book), preset: fs.readFileSync(preset), chat: fs.readFileSync(chatFile), group: groupFile && fs.readFileSync(groupFile) };
        const pending = emitTavernHelperRuntimeEvent(session, 'scan-start'); work.push(pending); void pending.catch(() => {});
        await loadedLog(session, 'scan-held');
        const admitted = records(selected)[0];
        expect(calls).toBe(0);
        let release;
        await emitTavernHelperRuntimeEvent(session, 'loaded-capture-release', [callback => { release = callback; }]);
        expect(typeof release).toBe('function');
        if (action === 'cancel') cancel(getGeneration(admitted.requestId, 'native-generation-owner', directories));
        else if (action === 'replace') await restartTavernHelperScript(session, 'global:global:loaded-listener');
        else await stopTavernHelperRuntime(session);
        release();
        await pending;
        if (action === 'cancel') await loadedLog(session, 'scan-released');
        expect(calls).toBe(0);
        expect(getGeneration(admitted.requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'cancelled', providerDispatched: false, committed: false });
        expect(readSettings(directories)).toEqual(before.settings);
        expect(fs.readFileSync(book)).toEqual(before.book);
        expect(fs.readFileSync(preset)).toEqual(before.preset);
        expect(fs.readFileSync(chatFile)).toEqual(before.chat);
        if (group) expect(fs.readFileSync(groupFile)).toEqual(before.group);
        if (action === 'stop') await startTavernHelperRuntime(session, selected, sourceRequest);
        if (action !== 'cancel') await emitTavernHelperRuntimeEvent(session, 'scan-fresh');
        await emitTavernHelperRuntimeEvent(session, 'scan-start');
        expect(calls).toBe(1);
        expect(JSON.stringify(bodies[0].messages)).toContain('FRESH SCAN 2');
        expect(JSON.stringify(bodies[0].messages)).not.toContain('STALE SCAN');
        expect(records(selected)).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'done', committed: false })]));
        expect(readSettings(directories)).toEqual(before.settings);
        expect(fs.readFileSync(book)).toEqual(before.book);
        expect(fs.readFileSync(preset)).toEqual(before.preset);
        expect(fs.readFileSync(chatFile)).toEqual(before.chat);
        if (group) expect(fs.readFileSync(groupFile)).toEqual(before.group);
        expect(savedChat()).toEqual(initial);
    });

    const activatedMutation = `let phase = 'idle', activatedCount = 0;
        eventOn(tavern_events.WORLDINFO_ENTRIES_LOADED, async lores => {
            await new Promise(resolve => setTimeout(resolve, 1));
            lores.globalLore[0].constant = true;
            lores.globalLore[0].content = 'ACTIVATED LOADED';
            phase = 'loaded';
        });
        eventOn(tavern_events.WORLDINFO_SCAN_DONE, async scan => {
            if (phase !== 'loaded') throw Error('Activation scan preceded loaded completion');
            await new Promise(resolve => setTimeout(resolve, 1));
            scan.activated.entries.get('Loaded.1').content = 'ACTIVATED ASSEMBLED';
            scan.activated.entries.delete('Loaded.2');
            phase = 'scan';
        });
        eventOn(tavern_events.WORLD_INFO_ACTIVATED, async entries => {
            if (phase !== 'scan' || entries.length !== 1 || entries[0].uid !== 1 || entries[0].content !== 'ACTIVATED ASSEMBLED') throw Error('Activation preceded scan completion');
            await new Promise(resolve => setTimeout(resolve, 1));
            entries[0].content = '{{setvar::activated_late::bad}}{{setglobalvar::activated_late::bad}}ACTIVATED LATE';
            phase = 'first activation';
            activatedCount++;
        });
        eventOn(tavern_events.WORLD_INFO_ACTIVATED, async entries => {
            if (phase !== 'first activation' || !entries[0].content.includes('ACTIVATED LATE')) throw Error('Activation listener edits or awaited ordering were lost');
            await new Promise(resolve => setTimeout(resolve, 1));
            entries.push({ ...entries[0], uid: 99, content: 'ACTIVATED ARRAY ADDITION' });
            entries.splice(0, 1);
            phase = 'activated';
        });
        eventOn(tavern_events.CHAT_COMPLETION_SETTINGS_READY, data => {
            if (phase !== 'activated' || activatedCount !== 1) throw Error('Settings-ready preceded activation completion or activation replayed');
            data.temperature = 0.17;
        });`;
    test.each(['ordinary', 'named', 'raw'].flatMap(mode => [false, true].map(group => [mode, group])))('WORLD_INFO_ACTIVATED saved-script %s listeners finish before SETTINGS_READY without rebuilding or committing (group=%s)', async (mode, group) => {
        const groupData = group ? groupFixture(true) : undefined;
        const selected = groupData?.selected ?? selection;
        const config = { user_input: 'Loaded question', ...(mode === 'named' ? { preset_name: 'Loaded preset' } : mode === 'raw' ? { ordered_prompts: ['world_info_before', 'chat_history', 'user_input'] } : {}) };
        const { session, book, preset } = await loadedRuntime(activatedMutation + `eventOn('activated-start', async () => { await ${mode === 'raw' ? 'generateRaw' : 'generate'}(${JSON.stringify(config)}); });`, selected);
        const chatFile = groupData?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const groupFile = group && path.join(directories.groups, 'team.json');
        const before = { settings: readSettings(directories), book: fs.readFileSync(book), preset: fs.readFileSync(preset), chat: fs.readFileSync(chatFile), group: groupFile && fs.readFileSync(groupFile) };
        await emitTavernHelperRuntimeEvent(session, 'activated-start');
        expect(calls).toBe(1);
        const text = bodies[0]?.messages.map(message => message.content).join('\n');
        expect(text).toContain('ACTIVATED ASSEMBLED');
        expect(text).not.toMatch(/LOADED ORIGINAL|LOADED REMOVED|ACTIVATED LOADED|ACTIVATED LATE|ACTIVATED ARRAY ADDITION/);
        expect(bodies[0].temperature).toBe(0.17);
        expect(records(selected)).toEqual([expect.objectContaining({ status: 'done', committed: false })]);
        expect(readSettings(directories)).toEqual(before.settings);
        expect(fs.readFileSync(book)).toEqual(before.book);
        expect(fs.readFileSync(preset)).toEqual(before.preset);
        expect(fs.readFileSync(chatFile)).toEqual(before.chat);
        if (group) expect(fs.readFileSync(groupFile)).toEqual(before.group);
        expect(savedChat()).toEqual(initial);
    });
    test.each([false, true])('WORLD_INFO_ACTIVATED ordinary HTTP listeners finish before SETTINGS_READY and preserve normal commits (group=%s)', async group => {
        const groupData = group ? groupFixture(true) : undefined;
        if (group) fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ ...groupData.group, members: ['Aria.png'], disabled_members: [], generation_mode: 0 }));
        else writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), [{ chat_metadata: { keep: true, variables: { retained: 'yes' } } }, ...initial.slice(1)]);
        const selected = groupData?.selected ?? selection;
        const { book, preset } = await loadedRuntime(activatedMutation, selected);
        const before = { settings: readSettings(directories), book: fs.readFileSync(book), preset: fs.readFileSync(preset), group: group && fs.readFileSync(path.join(directories.groups, 'team.json')) };
        const accepted = await prepareProviderSession(sourceRequest);
        const input = group ? { groupId: 'team', chatId: 'shared', type: 'normal', input: 'Loaded question', overrides: {} } : validateGenerationInput({ ...selection, input: 'Loaded question' });
        const { record } = createGeneration({ handle: accepted.handle, clientRequestId: 'http-activated', characterId: group ? 'team' : 'Aria', chatId: selected.chatId, type: 'normal', ...(group ? { targetKind: 'group' } : {}), directories, requestIdentity: input });
        const result = group ? runGroupGeneration(sourceRequest, accepted, record, input) : runGeneration(sourceRequest, accepted, record, input);
        work.push(result); await result;
        expect(record).toMatchObject({ status: 'done', committed: true });
        expect(calls).toBe(1);
        const text = bodies[0]?.messages.map(message => message.content).join('\n');
        expect(text).toContain('ACTIVATED ASSEMBLED');
        expect(text).not.toMatch(/LOADED ORIGINAL|LOADED REMOVED|ACTIVATED LOADED|ACTIVATED LATE|ACTIVATED ARRAY ADDITION/);
        expect(bodies[0].temperature).toBe(0.17);
        expect(readSettings(directories)).toEqual(before.settings);
        expect(fs.readFileSync(book)).toEqual(before.book);
        expect(fs.readFileSync(preset)).toEqual(before.preset);
        if (group) expect(fs.readFileSync(path.join(directories.groups, 'team.json'))).toEqual(before.group);
        const chat = group ? readChat(groupData.file) : savedChat();
        expect(chat[0].chat_metadata).toMatchObject({ keep: true, variables: { retained: 'yes' } });
        expect(chat[0].chat_metadata.variables).not.toHaveProperty('activated_late');
        expect(chat.slice(-2)).toEqual([expect.objectContaining({ is_user: true, mes: 'Loaded question' }), expect.objectContaining({ is_user: false, mes: 'Reply' })]);
        expect(chat.slice(1, -2)).toEqual(group ? groupData.messages : initial.slice(1));
        if (group) expect(savedChat()).toEqual(initial);
    });
    test.each(['success', 'invalid', 'cancel'])('WORLD_INFO_ACTIVATED ordinary group settings lifecycle spans speakers and recovers from %s', async behavior => {
        const groupData = groupFixture(true);
        fs.writeFileSync(path.join(directories.characters, 'Bea.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Bea', description: 'Second member' })));
        fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ ...groupData.group, members: ['Aria.png', 'Bea.png'], disabled_members: [], generation_mode: 0 }));
        const { session } = await loadedRuntime(`let activated = 0, settingsCount = 0;
            eventOn(tavern_events.WORLD_INFO_ACTIVATED, () => { activated++; });
            eventOn(tavern_events.CHAT_COMPLETION_SETTINGS_READY, async data => {
                if (++settingsCount !== activated) throw Error('Settings callback skipped or preceded activation');
                if (${JSON.stringify(behavior)} === 'cancel' && settingsCount === 1) {
                    await new Promise(resolve => { eventEmit('loaded-register-release', resolve); console.info('settings-held'); });
                    console.info('settings-released');
                }
                await new Promise(resolve => setTimeout(resolve, 1));
                data.temperature = ${JSON.stringify(behavior)} === 'invalid' && settingsCount === 1 ? Infinity : settingsCount / 10;
                data.messages.push({ role: 'system', content: 'MEMBER SETTINGS ' + settingsCount });
            });`, groupData.selected, true);
        const before = fs.readFileSync(groupData.file);
        const run = async key => {
            const accepted = await prepareProviderSession(sourceRequest);
            const input = { groupId: 'team', chatId: 'shared', type: 'normal', input: 'Loaded question', overrides: {} };
            const { record } = createGeneration({ handle: accepted.handle, clientRequestId: key, characterId: 'team', chatId: 'shared', type: 'normal', targetKind: 'group', directories, requestIdentity: input });
            const pending = runGroupGeneration(sourceRequest, accepted, record, input);
            work.push(pending);
            return { record, pending };
        };
        let { record, pending } = await run('group-settings-first');
        if (behavior === 'cancel') {
            await loadedLog(session, 'settings-held');
            let release;
            await emitTavernHelperRuntimeEvent(session, 'loaded-capture-release', [callback => { release = callback; }]);
            cancel(record);
            await pending;
            release();
            await loadedLog(session, 'settings-released');
        } else await pending;
        if (behavior !== 'success') {
            expect(record).toMatchObject({ status: behavior === 'cancel' ? 'cancelled' : 'error', providerDispatched: false, committed: false });
            expect(calls).toBe(0);
            expect(fs.readFileSync(groupData.file)).toEqual(before);
            ({ record, pending } = await run('group-settings-fresh'));
            await pending;
        }
        expect(record).toMatchObject({ status: 'done', committed: true });
        expect(calls).toBe(2);
        const first = behavior === 'success' ? 1 : 2;
        expect(bodies.map(body => body.temperature)).toEqual([first / 10, (first + 1) / 10]);
        bodies.forEach((body, index) => expect(body.messages.at(-1)).toEqual({ role: 'system', content: 'MEMBER SETTINGS ' + (first + index) }));
        expect(readChat(groupData.file).slice(-3)).toEqual([
            expect.objectContaining({ is_user: true, mes: 'Loaded question' }),
            expect.objectContaining({ is_user: false, mes: 'Reply', original_avatar: 'Aria.png' }),
            expect.objectContaining({ is_user: false, mes: 'Reply', original_avatar: 'Bea.png' }),
        ]);
        expect(savedChat()).toEqual(initial);
    });
    test.each(['success', 'throw', 'cancel'].flatMap(behavior => [false, true].map(group => [behavior, group])))('PROMPT_READY applies native macros before awaited shared edits and handles %s (group=%s)', async (behavior, group) => {
        const groupData = group ? groupFixture(true) : undefined;
        if (group) {
            fs.writeFileSync(path.join(directories.characters, 'Bea.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Bea', description: 'Second member' })));
            fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ ...groupData.group, members: ['Aria.png', 'Bea.png'], disabled_members: [], generation_mode: 0 }));
        }
        const { session, book } = await loadedRuntime(`let prompts = 0, phase;
            registerMacroLike(/LOADED REMOVED/g, context => 'NATIVE MACRO ' + context.role);
            eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY, async data => {
                if (data.dryRun || !data.chat.some(row => typeof row.content === 'string' && row.content.includes('NATIVE MACRO system'))) throw Error('Prompt event preceded macro replacement');
                prompts++;
                await new Promise(resolve => setTimeout(resolve, 1));
                data.chat.push({ role: 'system', content: 'READY MUTATION ' + prompts });
                phase = 'first listener';
                if (${JSON.stringify(behavior)} === 'cancel' && prompts === 1) {
                    await new Promise(resolve => { eventEmit('loaded-register-release', resolve); console.info('prompt-held'); });
                }
                if (${JSON.stringify(behavior)} === 'throw' && prompts === 1) throw Error('Expected source-compatible prompt listener error');
            });
            eventOn(tavern_events.CHAT_COMPLETION_PROMPT_READY, data => {
                if (phase !== 'first listener' || data.chat.at(-1).content !== 'READY MUTATION ' + prompts) throw Error('Prompt listeners lost shared edits or awaited ordering');
                data.chat = [{ role: 'system', content: 'ROOT REPLACEMENT ' + prompts }, ...data.chat];
                phase = 'ready';
            });
            eventOn(tavern_events.CHAT_COMPLETION_SETTINGS_READY, data => {
                if (phase !== 'ready' || data.messages.at(-1).content !== 'READY MUTATION ' + prompts) throw Error('Settings preceded shared prompt completion');
                if (data.messages[0].content !== 'ROOT REPLACEMENT ' + prompts) throw Error('Prompt root replacement was ignored');
                data.temperature = prompts / 10;
            });`, groupData?.selected ?? selection, true);
        const chatFile = groupData?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const before = fs.readFileSync(chatFile), beforeBook = fs.readFileSync(book);
        const run = async key => {
            const accepted = await prepareProviderSession(sourceRequest);
            const input = group ? { groupId: 'team', chatId: 'shared', type: 'normal', input: 'Loaded question', overrides: {} } : validateGenerationInput({ ...selection, input: 'Loaded question' });
            const { record } = createGeneration({ handle: accepted.handle, clientRequestId: key, characterId: group ? 'team' : 'Aria', chatId: group ? 'shared' : 'Chat', type: 'normal', ...(group ? { targetKind: 'group' } : {}), directories, requestIdentity: input });
            const pending = group ? runGroupGeneration(sourceRequest, accepted, record, input) : runGeneration(sourceRequest, accepted, record, input);
            work.push(pending);
            return { record, pending };
        };
        let { record, pending } = await run('prompt-first');
        if (behavior === 'cancel') {
            await loadedLog(session, 'prompt-held');
            let release;
            await emitTavernHelperRuntimeEvent(session, 'loaded-capture-release', [callback => { release = callback; }]);
            cancel(record);
            release();
            await pending;
            expect(record).toMatchObject({ status: 'cancelled', providerDispatched: false, committed: false });
            expect(calls).toBe(0);
            expect(fs.readFileSync(chatFile)).toEqual(before);
            ({ record, pending } = await run('prompt-fresh'));
        }
        await pending;
        expect(record).toMatchObject({ status: 'done', committed: true });
        expect(calls).toBe(group ? 2 : 1);
        const first = behavior === 'cancel' ? 2 : 1;
        bodies.forEach((body, index) => {
            expect(body.temperature).toBe((first + index) / 10);
            expect(body.messages[0]).toEqual({ role: 'system', content: 'ROOT REPLACEMENT ' + (first + index) });
            expect(body.messages.at(-1)).toEqual({ role: 'system', content: 'READY MUTATION ' + (first + index) });
            expect(JSON.stringify(body.messages)).toContain('NATIVE MACRO system');
            expect(JSON.stringify(body.messages)).not.toContain('LOADED REMOVED');
        });
        expect(readChat(chatFile).slice(-(group ? 3 : 2))).toEqual([
            expect.objectContaining({ is_user: true, mes: 'Loaded question' }),
            ...Array.from({ length: group ? 2 : 1 }, () => expect.objectContaining({ is_user: false, mes: 'Reply' })),
        ]);
        expect(fs.readFileSync(book)).toEqual(beforeBook);
    });
    test.each(['cancel', 'replace', 'stop'].flatMap(action => [false, true].map(group => [action, group])))('WORLD_INFO_ACTIVATED %s fences a suspended saved-script listener and the next generation is fresh (group=%s)', async (action, group) => {
        const groupData = group ? groupFixture(true) : undefined;
        const selected = groupData?.selected ?? selection;
        const content = `let count = 0;
            eventOn(tavern_events.WORLDINFO_ENTRIES_LOADED, lores => {
                lores.globalLore[0].constant = true;
                lores.globalLore[0].content = count ? 'FRESH ACTIVATION' : 'HELD ACTIVATION';
            });
            eventOn(tavern_events.WORLD_INFO_ACTIVATED, async entries => {
                if (++count === 1) {
                    await new Promise(resolve => { eventEmit('loaded-register-release', resolve); console.info('activated-held'); });
                    entries[0].content = '{{setvar::activated_late::bad}}{{setglobalvar::activated_late::bad}}STALE ACTIVATION';
                    entries.splice(0, entries.length);
                    console.info('activated-released');
                }
            });
            eventOn('activated-fresh', () => { count = 1; });
            eventOn('activated-start', async () => { await generate({ user_input: 'Loaded question' }); });`;
        const { session, book, preset } = await loadedRuntime(content, selected, true);
        const chatFile = groupData?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const groupFile = group && path.join(directories.groups, 'team.json');
        const before = { settings: readSettings(directories), book: fs.readFileSync(book), preset: fs.readFileSync(preset), chat: fs.readFileSync(chatFile), group: groupFile && fs.readFileSync(groupFile) };
        const pending = emitTavernHelperRuntimeEvent(session, 'activated-start'); work.push(pending); void pending.catch(() => {});
        await loadedLog(session, 'activated-held');
        const admitted = records(selected)[0];
        expect(calls).toBe(0);
        let release;
        await emitTavernHelperRuntimeEvent(session, 'loaded-capture-release', [callback => { release = callback; }]);
        expect(typeof release).toBe('function');
        if (action === 'cancel') cancel(getGeneration(admitted.requestId, 'native-generation-owner', directories));
        else if (action === 'replace') await restartTavernHelperScript(session, 'global:global:loaded-listener');
        else await stopTavernHelperRuntime(session);
        release(); await pending;
        if (action === 'cancel') await loadedLog(session, 'activated-released');
        expect(calls).toBe(0);
        expect(getGeneration(admitted.requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'cancelled', providerDispatched: false, committed: false });
        if (action === 'stop') await startTavernHelperRuntime(session, selected, sourceRequest);
        if (action !== 'cancel') await emitTavernHelperRuntimeEvent(session, 'activated-fresh');
        await emitTavernHelperRuntimeEvent(session, 'activated-start');
        expect(calls).toBe(1);
        expect(JSON.stringify(bodies[0].messages)).toContain('FRESH ACTIVATION');
        expect(JSON.stringify(bodies[0].messages)).not.toMatch(/STALE ACTIVATION|HELD ACTIVATION/);
        expect(records(selected)).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'done', committed: false })]));
        expect(readSettings(directories)).toEqual(before.settings);
        expect(fs.readFileSync(book)).toEqual(before.book);
        expect(fs.readFileSync(preset)).toEqual(before.preset);
        expect(fs.readFileSync(chatFile)).toEqual(before.chat);
        if (group) expect(fs.readFileSync(groupFile)).toEqual(before.group);
        expect(savedChat()).toEqual(initial);
    });
    test('WORLD_INFO_ACTIVATED actual scanner runs only approved Quick Reply worldInfo automation with exact IDs', async () => {
        const settings = readSettings(directories);
        settings.extension_settings.quickReplyV2 = { isEnabled: true, config: { setList: [{ set: 'Activation', isVisible: false }] } };
        writeSettings(directories, settings);
        const qrFile = path.join(directories.quickreplies, 'Activation.json');
        fs.writeFileSync(qrFile, JSON.stringify({ version: 2, name: 'Activation', disableSend: false, injectInput: true, placeBeforeInput: true,
            qrList: [
                ['  Exact:漢  ', 'activated_exact'], ['Exact:漢', 'activated_trimmed'], ['  exact:漢  ', 'activated_case'], ['unmatched', 'activated_unmatched'],
            ].map(([automationId, variable], index) => ({ id: index + 1, label: variable, message: `/incglobalvar ${variable}`, automationId, isHidden: true, executeOnStartup: false, preventAutoExecute: true })) }));
        const { session, book, preset } = await loadedRuntime("eventOn('activated-start', async () => { await generate({ user_input: 'Loaded question' }); });");
        fs.writeFileSync(book, JSON.stringify({ entries: {
            1: { uid: 1, key: [], constant: true, content: 'EXACT AUTOMATION LORE', automationId: '  Exact:漢  ', position: 0, order: 100 },
            2: { uid: 2, key: [], constant: true, content: 'DUPLICATE AUTOMATION ID', automationId: '  Exact:漢  ', position: 0, order: 90 },
            3: { uid: 3, key: ['never-matches'], content: 'DORMANT TRIMMED AUTOMATION', automationId: 'Exact:漢', position: 0, order: 80 },
        } }));
        const before = { chat: fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl')), book: fs.readFileSync(book), preset: fs.readFileSync(preset), qr: fs.readFileSync(qrFile) };
        await emitTavernHelperRuntimeEvent(session, 'activated-start');
        expect(calls).toBe(1);
        expect(JSON.stringify(bodies[0].messages)).toContain('EXACT AUTOMATION LORE');
        expect(readSettings(directories).extension_settings.variables?.global ?? {}).toEqual({});
        const reviewed = await readTavernHelperQuickReplyAutomation(session);
        await armTavernHelperQuickReplyAutomation(session, { executionId: reviewed.executionId, activationId: randomUUID(), previousActivationId: null, expectedRevision: reviewed.plan.revision, confirmExecution: true, events: ['worldInfo'] });
        let status;
        for (let attempt = 0; attempt < 150; attempt++) {
            status = await readTavernHelperQuickReplyAutomation(session, false);
            if (status.controller?.status === 'listening') break;
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(status.controller?.status).toBe('listening');
        await emitTavernHelperRuntimeEvent(session, 'activated-start');
        expect(calls).toBe(2);
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ activated_exact: 1 });
        expect(JSON.stringify(bodies[1].messages)).toContain('EXACT AUTOMATION LORE');
        expect(JSON.stringify(bodies[1].messages)).not.toContain('DORMANT TRIMMED AUTOMATION');
        expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: false }), expect.objectContaining({ status: 'done', committed: false })]);
        expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(before.chat);
        expect(fs.readFileSync(book)).toEqual(before.book);
        expect(fs.readFileSync(preset)).toEqual(before.preset);
        expect(fs.readFileSync(qrFile)).toEqual(before.qr);
    });

    test('optional native caller keys observe durable admissions without re-dispatching', async () => {
        const admissions = [];
        const bridge = owner(undefined, { callerKey: () => 'scoped-durable-helper-key', onAdmission(record) { admissions.push(record.requestId); } });
        await expect(start(bridge.api, { generation_id: 'stable-source-alias', user_input: 'Question' })).resolves.toBe('Reply');
        await expect(start(bridge.api, { generation_id: 'stable-source-alias', user_input: 'Question' })).rejects.toMatchObject({ code: 'conflict', details: { clientRequestId: 'scoped-durable-helper-key' } });
        expect(calls).toBe(1);
        expect(admissions).toHaveLength(2);
        expect(new Set(admissions).size).toBe(1);
        expect(getGenerationByClient('scoped-durable-helper-key', 'native-generation-owner', directories)).toMatchObject({ status: 'done', text: 'Reply', providerDispatched: true });
        expect(savedChat()).toEqual(initial);
    });

    test('an admission observer failure cancels the accepted journal before dispatch', async () => {
        const bridge = owner(undefined, { callerKey: () => 'observer-failed-helper-key', onAdmission() { throw new Error('Receipt could not be synchronized'); } });
        await expect(start(bridge.api, { user_input: 'Question' })).rejects.toMatchObject({ code: 'conflict' });
        expect(calls).toBe(0);
        expect(getGenerationByClient('observer-failed-helper-key', 'native-generation-owner', directories)).toMatchObject({ status: 'cancelled', providerDispatched: false, drained: true });
    });

    test.each(['count', 'characters'])('bounds streaming callback %s backlog and drains cancelled callbacks without replay', async kind => {
        const entered = deferred();
        let streamCallbacks = 0;
        const bridge = owner(async event => {
            if (event === 'js_stream_token_received_fully') {
                streamCallbacks++;
                entered.resolve();
                await new Promise(() => {});
            }
        }, { onAdmission: clockFrames() });
        const count = kind === 'count' ? MAX_NATIVE_STREAM_BACKLOG_CALLBACKS / 4 + 4 : 96;
        const content = kind === 'count' ? 'x' : 'x'.repeat(Math.ceil(MAX_NATIVE_STREAM_BACKLOG_CHARACTERS / 2048));
        route = async (_request, response) => {
            response.type('text/event-stream').write(token(content));
            await entered.promise;
            response.end(Array.from({ length: count - 1 }, () => token(content)).join('') + terminal);
        };
        const result = start(bridge.api, { generation_id: `bounded-${kind}`, should_stream: true });
        await entered.promise;
        await expect(result).rejects.toMatchObject({ code: 'validation', message: expect.stringContaining('backlog'), details: { clientRequestId: expect.stringMatching(/^th-/), requestId: expect.any(String) } });
        expect(streamCallbacks).toBe(1);
        expect(calls).toBe(1);
        const record = getGeneration(records()[0].requestId, 'native-generation-owner', directories);
        expect(record).toMatchObject({ providerDispatched: true, drained: true });
        expect(['unknown', 'cancelled', 'done']).toContain(record.status);
        const journal = JSON.parse(fs.readFileSync(path.join(root, 'api-v1-generations', `${record.requestId}.json`), 'utf8'));
        expect(journal.status).toBe(record.status);
        expect(journal.text).toBe(record.text);
        expect(savedChat()).toEqual(initial);
    });
    test('uses active-preset normal user input, durable fresh caller keys and no transcript rows', async () => {
        const bridge = owner();
        const config = { generation_id: 'caller-visible-id', user_input: 'Question', should_stream: true, should_return_reasoning: true, injects: [{ position: 'in_chat', depth: 0, role: 'system', content: 'Request injection' }] };
        await expect(start(bridge.api, config)).resolves.toEqual({ content: 'Reply', reasoning: 'Plan' });
        expect(bodies[0].messages.some(message => message.role === 'user' && message.content.includes('Question'))).toBe(true);
        expect(JSON.stringify(bodies[0].messages)).toContain('Request injection');
        expect(savedChat()).toEqual(initial);
        const first = records()[0];
        expect(first).toMatchObject({ status: 'done', committed: false, drained: true });
        expect(getGeneration(first.requestId, 'native-generation-owner', directories).type).toBe('normal');
        expect(first.clientRequestId).toMatch(/^th-/);
        expect(first.clientRequestId).not.toBe(config.generation_id);
        expect(bridge.events.filter(item => item.event === 'js_generation_started')).toEqual([{ event: 'js_generation_started', args: ['caller-visible-id'] }]);
        expect(bridge.events.find(item => item.event === 'js_stream_token_received_fully')?.args).toEqual(['Reply', 'caller-visible-id']);
        const reasoningEvents = bridge.events.filter(item => item.event === 'js_reasoning_token_received_incrementally');
        expect(reasoningEvents.map(item => item.args[0]).join('')).toBe('Plan');
        expect(reasoningEvents.every(item => item.args[1] === 'caller-visible-id')).toBe(true);
        expect(bridge.events.at(-1)).toEqual({ event: 'js_generation_ended', args: ['Reply', 'caller-visible-id', 'Plan'] });
        await expect(start(bridge.api, { generation_id: 'caller-visible-id', user_input: 'Question' })).resolves.toBe('Reply');
        expect(calls).toBe(2);
        expect(new Set(records().map(item => item.clientRequestId)).size).toBe(2);
        const durable = JSON.parse(fs.readFileSync(path.join(root, 'api-v1-generations', `${first.requestId}.json`), 'utf8'));
        expect(durable).toMatchObject({ clientRequestId: first.clientRequestId, status: 'done', text: 'Reply', committed: false });
        expect(JSON.stringify(durable)).not.toContain(secret);
        expect(savedChat()).toEqual(initial);
    });
    test.each(['active', 'named', 'raw'])('%s Helper input runs prompt regex exactly once and leaves stored history at source depth zero', async mode => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset), { send_if_empty: ' A ' });
        settings.extension_settings.regex = [
            { id: 'storage-input', scriptName: 'Storage only', findRegex: '/^(A|Aria)$/g', replaceString: 'stored', placement: [1], markdownOnly: false, promptOnly: false },
            { id: 'prompt-input', scriptName: 'Prompt once', findRegex: '/A/g', replaceString: 'AA', placement: [1], markdownOnly: false, promptOnly: true },
            { id: 'prompt-history', scriptName: 'Newest stored reply', findRegex: '/Greeting/g', replaceString: 'DEPTH_ZERO', placement: [2], markdownOnly: false, promptOnly: true, minDepth: 0, maxDepth: 0 },
        ];
        writeSettings(directories, settings);
        if (mode === 'named') fs.writeFileSync(path.join(directories.openAI_Settings, 'Input boundary.json'), JSON.stringify(inputBoundaryPreset));
        const bridge = owner();
        for (const [user_input, expected] of [['A', 'AA'], ['{{char}}', 'AAria'], ['', 'AA']]) {
            await expect(start(bridge.api, { user_input, ...(mode === 'named' ? { preset_name: 'Input boundary' } : {}) }, mode === 'raw' ? 'generateRaw' : 'generate')).resolves.toBe('Reply');
            const messages = bodies.at(-1).messages;
            expect(messages.filter(message => message.role === 'user').map(message => message.content)).toContain(expected);
            expect(messages.filter(message => message.role === 'assistant').map(message => message.content)).toContain('DEPTH_ZERO');
            expect(JSON.stringify(messages)).not.toContain('stored');
        }
        expect(calls).toBe(3);
        expect(records().every(record => record.status === 'done' && !record.committed)).toBe(true);
        expect(readSettings(directories)).toEqual(settings);
        expect(savedChat()).toEqual(initial);
    });

    test.each(['active', 'named', 'raw'])('%s Helper preprocesses literal history before CR cleanup and prompt macro expansion', async mode => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset));
        settings.world_info_settings = { world_info: { globalSelect: ['History order'] }, world_info_depth: 2, world_info_min_activations: 0, world_info_recursive: false, world_info_include_names: false };
        settings.extension_settings.regex = [{ id: 'literal-history', scriptName: 'Literal history before conversion', findRegex: '/\\{\\{char\\}\\}\\r\\nSECOND/g', replaceString: 'HISTORY_REGEX', placement: [2], markdownOnly: false, promptOnly: true }];
        writeSettings(directories, settings);
        const settingsBefore = readSettings(directories);
        if (mode === 'named') fs.writeFileSync(path.join(directories.openAI_Settings, 'Input boundary.json'), JSON.stringify(inputBoundaryPreset));
        const entries = [['HISTORY_REGEX', 'PROCESSED_HISTORY_LORE'], ['/TAIL\\n\\{\\{char\\}\\}/', 'LITERAL_MACRO_LORE']]
            .map(([key, content], uid) => ({ uid, key: [key], keysecondary: [], content, position: 0, order: 100, scanDepth: 2, probability: 100, useProbability: true }));
        fs.writeFileSync(path.join(directories.worlds, 'History order.json'), JSON.stringify({ entries: Object.fromEntries(entries.map(entry => [entry.uid, entry])) }));
        const chat = [initial[0], { name: 'Aria', is_user: false, mes: '{{char}}\r\nSECOND' }, { name: 'Aria', is_user: false, mes: 'TAIL\r\n{{char}}' }];
        writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), chat);
        const bridge = owner();
        await expect(start(bridge.api, { user_input: 'Question', ...(mode === 'named' ? { preset_name: 'Input boundary' } : {}) }, mode === 'raw' ? 'generateRaw' : 'generate')).resolves.toBe('Reply');
        const messages = bodies.at(-1).messages;
        expect(messages.filter(message => message.role === 'assistant').map(message => message.content)).toEqual(['HISTORY_REGEX', 'TAIL\nAria']);
        expect(JSON.stringify(messages)).toContain('PROCESSED_HISTORY_LORE');
        expect(JSON.stringify(messages)).toContain('LITERAL_MACRO_LORE');
        expect(calls).toBe(1);
        expect(readSettings(directories)).toEqual(settingsBefore);
        expect(savedChat()).toEqual(chat);
    });

    test.each(['active', 'named', 'raw'])('%s Helper evaluates stored history regex before clipping but not for replacement history', async mode => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset));
        settings.extension_settings.regex = [{ id: 'history-effects', scriptName: 'Count processed history', findRegex: '/SAVED/g', replaceString: '{{incvar::history_visits}}REWRITTEN', placement: [2], markdownOnly: false, promptOnly: true }];
        writeSettings(directories, settings);
        const settingsBefore = readSettings(directories);
        if (mode === 'named') fs.writeFileSync(path.join(directories.openAI_Settings, 'Input boundary.json'), JSON.stringify(inputBoundaryPreset));
        const chat = [{ chat_metadata: { variables: { history_visits: '0' } } }, { ...initial[1], mes: 'SAVED OLD' }, { ...initial[1], mes: 'SAVED RECENT' }];
        writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), chat);
        const bridge = owner(), method = mode === 'raw' ? 'generateRaw' : 'generate';
        const config = { user_input: 'Question', max_chat_history: 0, ...(mode === 'named' ? { preset_name: 'Input boundary' } : {}) };
        await expect(start(bridge.api, config, method)).resolves.toBe('Reply');
        expect(bodies.at(-1).messages.filter(message => message.role === 'assistant')).toEqual([]);
        expect(Number(savedChat()[0].chat_metadata.variables.history_visits)).toBe(2);
        await expect(start(bridge.api, { ...config, overrides: { chat_history: { prompts: [{ role: 'assistant', content: 'Caller {{getvar::history_visits}}' }] } } }, method)).resolves.toBe('Reply');
        expect(bodies.at(-1).messages).toContainEqual({ role: 'assistant', content: 'Caller 2' });
        expect(Number(savedChat()[0].chat_metadata.variables.history_visits)).toBe(2);
        expect(calls).toBe(2);
        expect(readSettings(directories)).toEqual(settingsBefore);
        expect(savedChat().slice(1)).toEqual(chat.slice(1));
    });

    test.each(['active', 'named', 'raw'])('%s Helper uses AI-output prompt regex for stored narrator rows while retaining their system role', async mode => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset));
        settings.extension_settings.regex = [
            { id: 'narrator-ai', scriptName: 'Source non-user history', findRegex: '/NARRATOR_ROW/g', replaceString: 'PROMPT_NARRATOR', placement: [2], markdownOnly: false, promptOnly: true },
            { id: 'narrator-slash', scriptName: 'Ordinary narrator path', findRegex: '/NARRATOR_ROW/g', replaceString: 'WRONG_SLASH', placement: [3], markdownOnly: false, promptOnly: true },
        ];
        writeSettings(directories, settings);
        const settingsBefore = readSettings(directories);
        if (mode === 'named') fs.writeFileSync(path.join(directories.openAI_Settings, 'Input boundary.json'), JSON.stringify(inputBoundaryPreset));
        const chat = [initial[0], { name: 'Narrator', is_user: false, is_system: false, mes: 'NARRATOR_ROW', extra: { type: 'narrator' } }];
        writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), chat);
        const bridge = owner();
        await expect(start(bridge.api, { user_input: 'Question', ...(mode === 'named' ? { preset_name: 'Input boundary' } : {}) }, mode === 'raw' ? 'generateRaw' : 'generate')).resolves.toBe('Reply');
        expect(bodies.at(-1).messages).toContainEqual({ role: 'system', content: 'PROMPT_NARRATOR' });
        expect(JSON.stringify(bodies.at(-1).messages)).not.toMatch(/NARRATOR_ROW|WRONG_SLASH/);
        expect(calls).toBe(1);
        expect(readSettings(directories)).toEqual(settingsBefore);
        expect(savedChat()).toEqual(chat);
    });

    test.each(['active', 'named', 'raw'].flatMap(mode => [false, true].map(should_stream => [mode, should_stream])))('%s Helper keeps source text and reasoning output boundaries (stream=%s)', async (mode, should_stream) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset));
        settings.extension_settings.regex = [
            { id: 'output-storage', scriptName: 'Stored assistant output', findRegex: '/Reply/g', replaceString: 'STREAM_STORAGE', placement: [2], markdownOnly: false, promptOnly: false },
            { id: 'reasoning-storage', scriptName: 'Stored reasoning only', findRegex: '/Plan/g', replaceString: 'WRONG_REASONING{{setvar::wrong_reasoning::yes}}', placement: [6], markdownOnly: false, promptOnly: false },
        ];
        writeSettings(directories, settings);
        const settingsBefore = readSettings(directories);
        if (mode === 'named') fs.writeFileSync(path.join(directories.openAI_Settings, 'Input boundary.json'), JSON.stringify(inputBoundaryPreset));
        route = (req, res) => req.body.stream
            ? res.type('text/event-stream').end(token('Reply', 'Plan') + terminal)
            : res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Reply', reasoning_content: 'Plan' } }] });
        const bridge = owner(undefined, { callerKey: () => 'helper-output-boundary' }), generation_id = 'helper-output-boundary';
        const message = should_stream ? 'STREAM_STORAGE' : 'Reply';
        const config = { generation_id, user_input: 'Question', should_stream, should_return_reasoning: true, ...(mode === 'named' ? { preset_name: 'Input boundary' } : {}) };
        const method = mode === 'raw' ? 'generateRaw' : 'generate';
        await expect(start(bridge.api, config, method)).resolves.toEqual({ content: 'Reply', reasoning: 'Plan' });
        expect(bodies[0].stream).toBe(should_stream);
        expect(bridge.events.find(item => item.event === 'js_generation_before_end')?.args).toEqual([{ message, reasoning: 'Plan' }, generation_id]);
        expect(bridge.events.at(-1)).toEqual({ event: 'js_generation_ended', args: [message, generation_id, 'Plan'] });
        const record = records()[0];
        const journal = JSON.parse(fs.readFileSync(path.join(root, 'api-v1-generations', `${record.requestId}.json`), 'utf8'));
        expect(journal).toMatchObject({ status: 'done', text: 'Reply', reasoning: 'Plan', committed: false });
        clearGenerations();
        expect(getGenerationByClient(record.clientRequestId, 'native-generation-owner', directories)).toMatchObject({ status: 'done', text: 'Reply', reasoning: 'Plan' });
        await expect(start(bridge.api, config, method)).rejects.toMatchObject({ code: 'conflict' });
        expect(calls).toBe(1);
        expect(readSettings(directories)).toEqual(settingsBefore);
        expect(savedChat()).toEqual(initial);
    });

    test.each(['active', 'named', 'raw'])('%s Helper scans current input outside the existing history depth window', async mode => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset));
        settings.world_info_settings = { world_info: { globalSelect: ['Input scan'] }, world_info_depth: 1, world_info_min_activations: 0, world_info_recursive: false, world_info_include_names: false };
        settings.extension_settings.regex = [{ id: 'scan-history', scriptName: 'Scan processed history', findRegex: '/HISTORY_KEY/g', replaceString: 'PROCESSED_HISTORY', placement: [2], markdownOnly: false, promptOnly: true, minDepth: 0, maxDepth: 0 }];
        writeSettings(directories, settings);
        const settingsBefore = readSettings(directories);
        if (mode === 'named') fs.writeFileSync(path.join(directories.openAI_Settings, 'Input boundary.json'), JSON.stringify(inputBoundaryPreset));
        const entries = [['PROCESSED_HISTORY', 'HISTORY_LORE'], ['NEW_KEY', 'INPUT_LORE'], ['OLDER_KEY', 'OLDER_LORE'], ['REPLACEMENT_KEY', 'REPLACEMENT_LORE']]
            .map(([key, content], uid) => ({ uid, key: [key], keysecondary: [], content, position: 0, order: 100, scanDepth: 1, probability: 100, useProbability: true }));
        fs.writeFileSync(path.join(directories.worlds, 'Input scan.json'), JSON.stringify({ entries: Object.fromEntries(entries.map(entry => [entry.uid, entry])) }));
        const chat = [initial[0], { name: 'Aria', is_user: false, mes: 'OLDER_KEY' }, { name: 'Aria', is_user: false, mes: 'HISTORY_KEY' }];
        writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), chat);
        const bridge = owner(), method = mode === 'raw' ? 'generateRaw' : 'generate';
        const config = { user_input: 'NEW_KEY', ...(mode === 'named' ? { preset_name: 'Input boundary' } : {}) };
        await expect(start(bridge.api, { ...config, max_chat_history: 1 }, method)).resolves.toBe('Reply');
        let messages = JSON.stringify(bodies.at(-1).messages);
        expect(messages).toContain('HISTORY_LORE');
        expect(messages).toContain('INPUT_LORE');
        expect(messages).not.toContain('OLDER_LORE');
        await expect(start(bridge.api, { ...config, max_chat_history: 0 }, method)).resolves.toBe('Reply');
        messages = JSON.stringify(bodies.at(-1).messages);
        expect(messages).toContain('INPUT_LORE');
        expect(messages).not.toContain('HISTORY_LORE');
        expect(messages).not.toContain('OLDER_LORE');
        await expect(start(bridge.api, { ...config, max_chat_history: 0, overrides: { chat_history: { prompts: [{ role: 'assistant', content: 'REPLACEMENT_KEY' }] } } }, method)).resolves.toBe('Reply');
        messages = JSON.stringify(bodies.at(-1).messages);
        expect(messages).toContain('INPUT_LORE');
        expect(messages).toContain('REPLACEMENT_LORE');
        expect(messages).not.toContain('HISTORY_LORE');
        expect(calls).toBe(3);
        expect(readSettings(directories)).toEqual(settingsBefore);
        expect(savedChat()).toEqual(chat);
    });

    test('ordinary native input keeps storage regex, staged history depth and transcript commits', async () => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset));
        settings.extension_settings.regex = [
            { id: 'ordinary-storage', scriptName: 'Storage', findRegex: '/^A$/g', replaceString: 'stored', placement: [1], markdownOnly: false, promptOnly: false },
            { id: 'ordinary-prompt', scriptName: 'Prompt', findRegex: '/^stored$/g', replaceString: 'PROMPT_ONLY', placement: [1], markdownOnly: false, promptOnly: true },
            { id: 'ordinary-history', scriptName: 'Reply depth zero', findRegex: '/Greeting/g', replaceString: 'WRONG_DEPTH', placement: [2], markdownOnly: false, promptOnly: true, minDepth: 0, maxDepth: 0 },
        ];
        settings.world_info_settings = { world_info: { globalSelect: ['Ordinary scan'] }, world_info_depth: 1, world_info_min_activations: 0, world_info_recursive: false };
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.worlds, 'Ordinary scan.json'), JSON.stringify({ entries: {
            0: { uid: 0, key: ['Greeting'], content: 'HISTORY_LORE', position: 0, order: 100 },
            1: { uid: 1, key: ['stored'], content: 'INPUT_LORE', position: 0, order: 100 },
        } }));
        const session = await prepareProviderSession(sourceRequest);
        const input = validateGenerationInput({ ...selection, input: 'A' });
        const { record } = createGeneration({ handle: session.handle, clientRequestId: 'ordinary-input-boundary', ...selection, type: 'normal', directories, requestIdentity: input });
        const result = runGeneration(sourceRequest, session, record, input); work.push(result);
        await result;
        expect(record).toMatchObject({ status: 'done', committed: true, drained: true });
        const messages = JSON.stringify(bodies[0].messages);
        expect(messages).toContain('PROMPT_ONLY');
        expect(messages).toContain('Greeting');
        expect(messages).not.toContain('WRONG_DEPTH');
        expect(messages).toContain('INPUT_LORE');
        expect(messages).not.toContain('HISTORY_LORE');
        expect(savedChat().at(-2).mes).toBe('stored');
        expect(savedChat().at(-1).mes).toBe('Reply');
        expect(calls).toBe(1);
    });
    test.each(['generate', 'generateRaw'])('%s sends the requested stream mode and reads a real one-shot result by default', async method => {
        const bridge = owner();
        const settings = readSettings(directories);
        route = (req, res) => req.body.stream
            ? res.type('text/event-stream').end(token('Reply', 'Plan') + terminal)
            : res.json({ choices: [{ index: 0, message: { content: 'Reply', reasoning_content: 'Plan' }, finish_reason: 'stop' }], usage: { completion_tokens: 3 } });
        for (const should_stream of [undefined, false, true]) {
            const config = { generation_id: `stream-mode-${should_stream}`, user_input: 'Question', should_stream, should_return_reasoning: true };
            const eventIndex = bridge.events.length;
            await expect(start({ generate: bridge.api[method] }, config)).resolves.toEqual({ content: 'Reply', reasoning: 'Plan' });
            expect(bodies.at(-1).stream).toBe(should_stream === true);
            const events = bridge.events.slice(eventIndex);
            const tokenEvents = events.filter(({ event }) => /^js_(stream|reasoning)_token_/.test(event));
            if (should_stream) {
                expect(tokenEvents).toContainEqual({ event: 'js_stream_token_received_fully', args: ['Reply', config.generation_id] });
                expect(tokenEvents).toContainEqual({ event: 'js_reasoning_token_received_fully', args: ['Plan', config.generation_id] });
            } else {
                expect(tokenEvents).toEqual([]);
                expect(getGeneration(records()[0].requestId, 'native-generation-owner', directories).usage).toMatchObject({ completionTokens: 3 });
            }
            expect(events.at(-1)).toEqual({ event: 'js_generation_ended', args: ['Reply', config.generation_id, 'Plan'] });
        }
        expect(calls).toBe(3);
        expect(records()).toHaveLength(3);
        expect(records().every(record => record.status === 'done' && !record.committed && record.drained)).toBe(true);
        expect(readSettings(directories)).toEqual(settings);
        expect(savedChat()).toEqual(initial);
    });

    test.each([
        ['generate', false], ['generate', true], ['generateRaw', false], ['generateRaw', true],
    ])('%s expands all source stop macros before the provider limit (stream=%s) and never repeats a durable admission', async (method, should_stream) => {
        const settings = readSettings(directories);
        settings.oai_settings.custom_include_body = 'stop: [CUSTOM]';
        settings.power_user = { custom_stopping_strings: JSON.stringify([
            '', null, 2, '{{getvar::prompt_ready}}END✓', '{{setglobalvar::stop_seen::yes}}STOP✓',
            'S2✓', 'S3✓', '{{incvar::beyond_limit}}FIFTH✓',
        ]) };
        writeSettings(directories, settings);
        let variablesAtDispatch, globalsAtDispatch;
        route = (req, res) => {
            variablesAtDispatch = savedChat()[0].chat_metadata.variables;
            globalsAtDispatch = readSettings(directories).extension_settings.variables.global;
            if (req.body.stream) res.type('text/event-stream').end(token('Answer✓') + terminal);
            else res.json({ choices: [{ index: 0, message: { content: 'Answer✓' }, finish_reason: 'stop' }] });
        };
        const bridge = owner(undefined, { callerKey: () => `provider-stops-${method}-${should_stream}` });
        const config = { generation_id: 'provider-stops', user_input: '{{setvar::prompt_ready::ready}}Question', should_stream };
        await expect(start(bridge.api, config, method)).resolves.toBe('Answer✓');
        expect(bodies[0].stop).toEqual(['readyEND✓', 'STOP✓', 'S2✓', 'S3✓']);
        expect(variablesAtDispatch).toMatchObject({ prompt_ready: 'ready', beyond_limit: 1 });
        expect(globalsAtDispatch).toMatchObject({ stop_seen: 'yes' });
        const saved = fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        const savedSettings = readSettings(directories);
        await expect(start(bridge.api, config, method)).rejects.toMatchObject({ code: 'conflict' });
        expect(calls).toBe(1);
        expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(saved);
        expect(readSettings(directories)).toEqual(savedSettings);
        expect(savedChat().slice(1)).toEqual(initial.slice(1));
    });
    test.each(['generate', 'generateRaw'].flatMap(method => ['claude', 'makersuite'].map(source => [method, source])))('%s applies source stop rules to %s after evaluating beyond-limit macros', async (method, source) => {
        const settings = readSettings(directories);
        settings.power_user = { custom_stopping_strings: JSON.stringify(['A', 'X'.repeat(17), 'B', 'C', 'D', 'E', '{{setvar::last_stop::yes}}F']) };
        writeSettings(directories, settings);
        foreignProvider(source, false, source === 'claude' ? [{ type: 'text', text: 'Reply' }] : [{ text: 'Reply' }]);
        const bridge = owner();
        await expect(start(bridge.api, { user_input: 'Question', custom_api: foreignOptions(source),
            ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'user', content: 'Question' }] } : {}) }, method)).resolves.toBe('Reply');
        if (source === 'claude') expect(bodies[0].stop_sequences).toEqual(['A', 'X'.repeat(17), 'B', 'C', 'D', 'E', 'F']);
        else expect(bodies[0].generationConfig.stopSequences).toEqual(['A', 'B', 'C', 'D']);
        expect(savedChat()[0].chat_metadata.variables.last_stop).toBe('yes');
        expect(savedChat().slice(1)).toEqual(initial.slice(1)); expect(calls).toBe(1);
    });

    test('cancelling the stop-macro worker discards late effects before any provider dispatch', async () => {
        const settings = readSettings(directories);
        settings.power_user = { custom_stopping_strings: '["{{setvar::late_stop::yes}}STOP","{{setglobalvar::late_stop::yes}}END"]' };
        writeSettings(directories, settings);
        const savedSettings = readSettings(directories);
        let admitted;
        const bridge = owner(undefined, { onAdmission(record) { admitted = record; } });
        const postMessage = Worker.prototype.postMessage;
        const spy = jest.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (message, ...args) {
            const result = Reflect.apply(postMessage, this, [message, ...args]);
            if (message?.payload?.options?.mode === 'helperStops') cancel(admitted);
            return result;
        });
        try {
            await expect(start(bridge.api, { generation_id: 'cancel-stop-worker' })).rejects.toThrow(/cancel|stop/i);
        } finally { spy.mockRestore(); }
        expect(calls).toBe(0);
        expect(savedChat()).toEqual(initial);
        expect(readSettings(directories)).toEqual(savedSettings);
        expect(admitted).toMatchObject({ status: 'cancelled', providerDispatched: false, committed: false, drained: true });
        expect(bridge.events.filter(value => /js_generation_(before_end|ended)/.test(value.event))).toEqual([]);
    });

    // End outside the credential alphabet so redaction cannot split these marker cases.
    test.each([
        ['*open✓', '*open✓*'], ['**open✓', '**open✓'], ['"open✓', '"open✓"'],
        ['```js\ncode✓', '```js\ncode✓\n```'], ['````✓', '````✓'], ['`````✓', '`````✓\n```'],
        ['*"```code✓', '*"```code✓*"\n```'],
    ])('balances source streaming increments without changing the cumulative result: %j', async (text, balanced) => {
        const bridge = owner(undefined, { onAdmission: clockFrames() }), generation_id = 'source-marker-balance';
        route = (_req, res) => res.type('text/event-stream').end(token(text) + terminal);
        await expect(start(bridge.api, { generation_id, should_stream: true })).resolves.toBe(text);
        expect(bridge.events.filter(value => value.event === 'js_stream_token_received_incrementally').map(value => value.args[0])).toEqual([balanced, '']);
        expect(bridge.events.slice(-6, -2)).toEqual([
            { event: 'js_stream_token_received_fully', args: [text, generation_id] },
            { event: 'js_stream_token_received_incrementally', args: ['', generation_id] },
            { event: 'js_reasoning_token_received_fully', args: ['', generation_id] },
            { event: 'js_reasoning_token_received_incrementally', args: ['', generation_id] },
        ]);
        expect(getGeneration(records()[0].requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'done', text, committed: false, drained: true });
        expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial);
    });

    test('samples combined provider frames at source FPS and cleans deltas before ordered callbacks', async () => {
        const settings = readSettings(directories);
        settings.power_user = { streaming_fps: 25, auto_fix_generated_markdown: false, trim_spaces: false };
        settings.extension_settings.regex = [{ id: 'count-cleanup', scriptName: 'Count source cleanup', findRegex: '/(.+)/gs', replaceString: '{{incvar::cleanup_count}}:$1', placement: [2], markdownOnly: false, promptOnly: false }];
        writeSettings(directories, settings);
        const bridge = owner(undefined, { onAdmission: clockFrames(20) }), generation_id = 'source-fps';
        const text = '*a✓b✓c✓d✓"e✓', reasoning = 'P✓Q✓R✓';
        route = (_req, res) => res.type('text/event-stream').end(token('*a✓', 'P✓') + token('b✓', 'Q✓') + token('c✓') + token('d✓', 'R✓') + token('"e✓') + terminal);
        await expect(start(bridge.api, { generation_id, should_stream: true, should_return_reasoning: true })).resolves.toEqual({ content: text, reasoning });
        const frames = bridge.events.filter(value => /^js_(stream|reasoning)_token_received_/.test(value.event));
        expect(frames).toEqual([
            ...[
                ['*a✓b✓', '1:*a✓b✓*', 'P✓Q✓', 'P✓Q✓'],
                ['*a✓b✓c✓d✓', '2:c✓d✓', reasoning, 'R✓'],
                [text, '3:"e✓', reasoning, ''],
            ].flatMap(([full, incremental, fullReasoning, incrementalReasoning]) => [
                { event: 'js_stream_token_received_fully', args: [full, generation_id] },
                { event: 'js_stream_token_received_incrementally', args: [incremental, generation_id] },
                { event: 'js_reasoning_token_received_fully', args: [fullReasoning, generation_id] },
                { event: 'js_reasoning_token_received_incrementally', args: [incrementalReasoning, generation_id] },
            ]),
        ]);
        expect(bridge.events.at(-1)).toEqual({ event: 'js_generation_ended', args: [`4:${text}`, generation_id, reasoning] });
        expect(Number(savedChat()[0].chat_metadata.variables.cleanup_count)).toBe(4);
        expect(savedChat().slice(1)).toEqual(initial.slice(1));
        expect(getGeneration(records()[0].requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'done', text, reasoning, committed: false });
        expect(calls).toBe(1);
    });

    test('a usage-only frame can sample pending primary text without importing alternate output', async () => {
        const bridge = owner(undefined, { onAdmission: clockFrames(20) }), generation_id = 'usage-fps';
        const settings = readSettings(directories);
        settings.power_user = { streaming_fps: 25, auto_fix_generated_markdown: false };
        writeSettings(directories, settings);
        route = (_req, res) => res.type('text/event-stream').end(token('*pending✓') + 'data: {"choices":[],"usage":{"total_tokens":2}}\n\n' + terminal);
        await expect(start(bridge.api, { generation_id, should_stream: true })).resolves.toBe('*pending✓');
        expect(bridge.events.filter(value => value.event === 'js_stream_token_received_incrementally').map(value => value.args[0])).toEqual(['*pending✓*', '']);
        expect(getGeneration(records()[0].requestId, 'native-generation-owner', directories)).toMatchObject({ text: '*pending✓', usage: { totalTokens: 2 } });
        expect(calls).toBe(1);
    });

    test('cancellation drains queued cleanup without publishing late macro effects or completion events', async () => {
        const settings = readSettings(directories);
        settings.extension_settings.regex = [{ id: 'cancel-cleanup', scriptName: 'Count source cleanup', findRegex: '/(.+)/gs', replaceString: '{{incvar::cleanup_count}}:$1', placement: [2], markdownOnly: false, promptOnly: false }];
        writeSettings(directories, settings);
        const entered = deferred();
        const bridge = owner(event => { if (event === 'js_stream_token_received_fully') { entered.resolve(); return new Promise(() => {}); } }, { onAdmission: clockFrames() });
        route = (_req, res) => res.type('text/event-stream').end(token('A✓') + token('B✓') + terminal);
        const result = start(bridge.api, { generation_id: 'cancel-cleanup', should_stream: true });
        await entered.promise;
        expect(Number(savedChat()[0].chat_metadata.variables.cleanup_count)).toBe(1);
        expect(bridge.api.stopGenerationById('cancel-cleanup')).toBe(true);
        await expect(result).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(Number(savedChat()[0].chat_metadata.variables.cleanup_count)).toBe(1);
        expect(savedChat().slice(1)).toEqual(initial.slice(1));
        expect(bridge.events.filter(value => /js_generation_(before_end|ended)/.test(value.event))).toEqual([]);
        expect(getGeneration(records()[0].requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'cancelled', text: 'A✓B✓', committed: false, drained: true });
        expect(calls).toBe(1);
    });

    test.each(['generate', 'generateRaw'])('%s flushes all four final token notifications for an empty completed stream', async method => {
        const bridge = owner(), generation_id = 'empty-stream-flush';
        route = (_req, res) => res.type('text/event-stream').end(terminal);
        await expect(start(bridge.api, { generation_id, should_stream: true }, method)).resolves.toBe('');
        expect(bridge.events.filter(({ event }) => /^js_(stream|reasoning)_token_/.test(event))).toEqual([
            { event: 'js_stream_token_received_fully', args: ['', generation_id] },
            { event: 'js_stream_token_received_incrementally', args: ['', generation_id] },
            { event: 'js_reasoning_token_received_fully', args: ['', generation_id] },
            { event: 'js_reasoning_token_received_incrementally', args: ['', generation_id] },
        ]);
        expect(bridge.events.at(-1)).toEqual({ event: 'js_generation_ended', args: ['', generation_id, undefined] });
        expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial);
    });

    test('does not flush final token notifications or completion events for an unterminated stream', async () => {
        const bridge = owner();
        route = (_req, res) => res.type('text/event-stream').end(token('Partial'));
        await expect(start(bridge.api, { generation_id: 'unknown-no-flush', should_stream: true })).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(bridge.events.filter(value => value.event === 'js_stream_token_received_incrementally' && value.args[0] === '')).toEqual([]);
        expect(bridge.events.filter(value => value.event === 'js_generation_before_end' || value.event === 'js_generation_ended')).toEqual([]);
        expect(getGeneration(records()[0].requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'unknown', text: 'Partial', committed: false, drained: true });
        expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial);
    });

    test.each([
        ['generate', false, false], ['generate', false, true], ['generate', true, false], ['generate', true, true],
        ['generateRaw', false, false], ['generateRaw', false, true], ['generateRaw', true, false], ['generateRaw', true, true],
    ])('%s preserves completed reasoning-only replies (stream=%s, return reasoning=%s)', async (method, should_stream, should_return_reasoning) => {
        const bridge = owner();
        route = (req, res) => req.body.stream
            ? res.type('text/event-stream').end(
                `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'Reason-only completion' } }] })}\n\n`
                + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
                + terminal,
            )
            : res.json({ choices: [{ index: 0, message: { content: null, reasoning_content: 'Reason-only completion' }, finish_reason: 'stop' }] });
        const result = should_return_reasoning ? { content: '', reasoning: 'Reason-only completion' } : '';
        await expect(start(bridge.api, { user_input: 'Question', should_stream, should_return_reasoning }, method)).resolves.toEqual(result);
        expect(bodies[0].stream).toBe(should_stream);
        const record = getGeneration(records()[0].requestId, 'native-generation-owner', directories);
        expect(record).toMatchObject({ status: 'done', text: '', reasoning: 'Reason-only completion', committed: false, drained: true });
        expect(bridge.events.at(-1)).toEqual({ event: 'js_generation_ended', args: ['', expect.any(String), 'Reason-only completion'] });
        expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial);
    });

    test.each([['generate', false], ['generate', true], ['generateRaw', false], ['generateRaw', true]])('%s retains converted stream and return defaults across started hooks (stream=%s)', async (method, should_stream) => {
        route = (req, res) => req.body.stream
            ? res.type('text/event-stream').end(token('Reply', 'Plan') + terminal)
            : res.json({ choices: [{ index: 0, message: { content: 'Reply', reasoning_content: 'Plan' }, finish_reason: 'stop' }] });
        const settings = readSettings(directories);
        for (const should_return_reasoning of [undefined, true]) {
            const config = { generation_id: `captured-${method}-${should_stream}-${should_return_reasoning}`, user_input: 'Question', should_stream, should_return_reasoning };
            const bridge = owner(event => {
                if (event === 'js_generation_started') {
                    config.should_stream = !should_stream;
                    config.should_return_reasoning = !should_return_reasoning;
                }
            });
            await expect(start(bridge.api, config, method)).resolves.toEqual(should_return_reasoning ? { content: 'Reply', reasoning: 'Plan' } : 'Reply');
            expect(bodies.at(-1).stream).toBe(should_stream);
            const tokenEvents = bridge.events.filter(({ event }) => /^js_(stream|reasoning)_token_/.test(event));
            expect(tokenEvents.length > 0).toBe(should_stream);
            expect(bridge.events.at(-1)).toEqual({ event: 'js_generation_ended', args: ['Reply', config.generation_id, 'Plan'] });
        }
        expect(calls).toBe(2);
        expect(records()).toHaveLength(2);
        expect(records().every(record => record.status === 'done' && !record.committed && record.drained)).toBe(true);
        expect(readSettings(directories)).toEqual(settings);
        expect(savedChat()).toEqual(initial);
    });


    test.each([
        ['malformed', '{"choices":[', ''],
        ['unterminated', JSON.stringify({ choices: [{ index: 0, message: { content: 'Unconfirmed' }, finish_reason: null }] }), 'Unconfirmed'],
    ])('retains an unknown %s one-shot outcome without replay or transcript commit', async (_kind, body, text) => {
        const bridge = owner();
        const settings = readSettings(directories);
        route = (_req, res) => res.type('application/json').end(body);
        await expect(start(bridge.api, { user_input: 'Question' })).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(bodies[0].stream).toBe(false);
        expect(calls).toBe(1);
        expect(records()[0]).toMatchObject({ status: 'unknown', committed: false, drained: true });
        expect(getGeneration(records()[0].requestId, 'native-generation-owner', directories).text).toBe(text);
        expect(bridge.events.some(({ event }) => event === 'js_generation_ended')).toBe(false);
        expect(readSettings(directories)).toEqual(settings);
        expect(savedChat()).toEqual(initial);
    });

    test.each([undefined, 'in_use', '', null, false, 0, NaN])('maps active-preset text overrides without replacing its prompt plan (%s)', async preset_name => {
        const settings = readSettings(directories);
        settings.power_user = { persona_description: 'Saved persona' };
        settings.oai_settings.prompts = [{ identifier: 'main', role: 'system', content: 'ACTIVE MAIN' }, { identifier: 'tail', role: 'assistant', content: 'ACTIVE TAIL' }];
        settings.oai_settings.prompt_order = [{ character_id: 100001, order: ['main', 'scenario', 'charDescription', 'personaDescription', 'worldInfoBefore', 'worldInfoAfter', 'chatHistory', 'tail'].map(identifier => ({ identifier, enabled: true })) }];
        writeSettings(directories, settings);
        const settingsBefore = fs.readFileSync(path.join(root, 'settings.json'));
        const avatarBefore = fs.readFileSync(path.join(directories.characters, 'Aria.png'));
        const secretsBefore = fs.readFileSync(path.join(root, 'secrets.json'));
        const chatBefore = fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        const bridge = owner();
        await expect(start(bridge.api, { preset_name, user_input: 'Question', custom_api: { temperature: 0.75 }, overrides: {
            char_description: 'CALL DESCRIPTION', persona_description: 'CALL PERSONA', scenario: 'CALL SCENARIO', world_info_before: 'CALL BEFORE', world_info_after: 'CALL AFTER',
        } })).resolves.toBe('Reply');
        const text = bodies[0].messages.map(message => message.content).join('\n');
        for (const value of ['DESCRIPTION', 'PERSONA', 'SCENARIO', 'BEFORE', 'AFTER']) expect(text).toContain(`CALL ${value}`);
        expect(bodies[0].messages[0]).toMatchObject({ role: 'system', content: 'ACTIVE MAIN' });
        expect(bodies[0].messages).toContainEqual({ role: 'assistant', content: 'ACTIVE TAIL' });
        expect(text.indexOf('CALL SCENARIO')).toBeLessThan(text.indexOf('CALL DESCRIPTION'));
        expect(text).not.toMatch(/Guide|Saved persona/);
        expect(bodies[0]).toMatchObject({ temperature: 0.75, model: 'gpt-4' });
        expect(calls).toBe(1);
        expect(models).toBe(0);
        await expect(start(bridge.api, { user_input: 'After' })).resolves.toBe('Reply');
        const baseline = JSON.stringify(bodies[1].messages);
        expect(baseline).toContain('Guide');
        expect(baseline).toContain('Saved persona');
        expect(baseline).not.toContain('CALL ');
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settingsBefore);
        expect(fs.readFileSync(path.join(directories.characters, 'Aria.png'))).toEqual(avatarBefore);
        expect(fs.readFileSync(path.join(root, 'secrets.json'))).toEqual(secretsBefore);
        expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(chatBefore);
        expect(calls).toBe(2);
        expect(models).toBe(0);
        expect(records()).toHaveLength(2);
        expect(records().every(record => record.status === 'done' && !record.committed && record.drained)).toBe(true);
        expect(savedChat()).toEqual(initial);
    });

    test.each([
        ['empty', ''], ['null', null], ['false', false], ['zero', 0], ['NaN', NaN],
        ['active sentinel', 'in_use'], ['existing name', 'Ignored raw'], ['missing name', 'Missing raw'],
        ['unsafe name', '../ignored'], ['oversized name', 'x'.repeat(201)],
        ['true', true], ['number', 42], ['object', { preset: 'Ignored raw' }], ['array', ['Ignored raw']],
    ])('ignores the extra generateRaw preset_name (%s) without changing its prompt or connection', async (_label, preset_name) => {
        const settings = readSettings(directories);
        settings.oai_settings.squash_system_messages = false;
        settings.oai_settings.prompts = [{ identifier: 'main', role: 'system', content: 'ACTIVE PLAN MUST NOT DISPATCH' }];
        settings.oai_settings.prompt_order = [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }];
        writeSettings(directories, settings);
        const file = path.join(directories.openAI_Settings, 'Ignored raw.json');
        const presetBytes = JSON.stringify({
            temperature: 0.12, custom_url: 'http://127.0.0.1:1/not-used', custom_model: 'not-selected',
            prompts: [{ identifier: 'main', role: 'system', content: 'NAMED PLAN MUST NOT DISPATCH', system_prompt: true }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        });
        fs.writeFileSync(file, presetBytes);
        const files = [path.join(root, 'settings.json'), path.join(root, 'secrets.json'), path.join(directories.characters, 'Aria.png'), path.join(directories.chats, 'Aria', 'Chat.jsonl')];
        const before = files.map(file => fs.readFileSync(file));
        const bridge = owner();
        await expect(start(bridge.api, {
            preset_name, user_input: 'Raw question', custom_api: { temperature: 0.75 },
            ordered_prompts: [{ role: 'system', content: 'RAW PLAN' }, 'char_description', 'user_input'],
            overrides: { char_description: 'RAW DESCRIPTION' },
        }, 'generateRaw')).resolves.toBe('Reply');
        expect(bodies[0].messages).toEqual([
            { role: 'system', content: 'RAW PLAN' },
            { role: 'system', content: 'RAW DESCRIPTION' },
            { role: 'user', content: 'Raw question' },
        ]);
        expect(bodies[0]).toMatchObject({ temperature: 0.75, model: 'gpt-4' });
        expect(calls).toBe(1);
        expect(models).toBe(0);
        expect(records()).toHaveLength(1);
        expect(records()[0]).toMatchObject({ status: 'done', committed: false, drained: true });
        files.forEach((file, index) => expect(fs.readFileSync(file)).toEqual(before[index]));
        expect(fs.readFileSync(file, 'utf8')).toBe(presetBytes);
        expect(savedChat()).toEqual(initial);
    });

    test.each([
        ['whitespace', '   ', 'validation'], ['oversized', 'x'.repeat(201), 'validation'],
        ['oversized UTF-8', '界'.repeat(67), 'validation'], ['unsafe', '../ignored', 'validation'],
        ['true', true, 'validation'], ['number', 42, 'validation'], ['object', {}, 'validation'], ['array', [], 'validation'],
        ['missing', 'Missing named preset', 'not_found'],
    ])('rejects a truthy invalid or missing generate preset_name (%s) before dispatch', async (_label, preset_name, code) => {
        const bridge = owner();
        const files = [path.join(root, 'settings.json'), path.join(root, 'secrets.json'), path.join(directories.characters, 'Aria.png'), path.join(directories.chats, 'Aria', 'Chat.jsonl')];
        const before = files.map(file => fs.readFileSync(file));
        await expect(start(bridge.api, { preset_name, user_input: 'Question', overrides: { char_description: 'MUST NOT DISPATCH' } })).rejects.toMatchObject({ code });
        expect(calls).toBe(0);
        expect(models).toBe(0);
        expect(records()).toEqual([]);
        files.forEach((file, index) => expect(fs.readFileSync(file)).toEqual(before[index]));
    });

    test.each(['generate', 'generateRaw'])('does not allow unrelated unknown %s fields when preset_name is ignored', async method => {
        const bridge = owner();
        await expect(start(bridge.api, { preset_name: method === 'generate' ? '' : { ignored: true }, unreviewed_generation_field: true }, method)).rejects.toMatchObject({ code: 'unsupported' });
        expect(calls).toBe(0);
        expect(models).toBe(0);
        expect(records()).toEqual([]);
    });

    test.each(['raw', 'named'])('sends literal builtin overrides through a real %s Helper request without macro side effects', async modeName => {
        const fields = ['world_info_before', 'persona_description', 'char_description', 'char_personality', 'scenario', 'world_info_after'];
        const markers = ['worldInfoBefore', 'personaDescription', 'charDescription', 'charPersonality', 'scenario', 'worldInfoAfter'];
        const settings = readSettings(directories);
        settings.power_user = { persona_description: 'Saved persona', persona_description_position: 0 };
        settings.oai_settings.squash_system_messages = false;
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Literal overrides.json'), JSON.stringify({
            prompts: [{ identifier: 'main', role: 'system', content: 'Named {{char}}', system_prompt: true }, ...markers.map(identifier => ({ identifier, marker: true }))],
            prompt_order: [{ character_id: 100001, order: ['main', ...markers].map(identifier => ({ identifier, enabled: true })) }],
        }));
        const overrides = Object.fromEntries(fields.map(field => [field, `${field}: Literal {{char}} {{setvar::raw_override::executed}}{{setglobalvar::raw_override::executed}}`]));
        const settingsBefore = fs.readFileSync(path.join(root, 'settings.json'));
        const avatarBefore = fs.readFileSync(path.join(directories.characters, 'Aria.png'));
        const bridge = owner();
        await expect(start(bridge.api, {
            user_input: 'Question', overrides,
            ...(modeName === 'named' ? { preset_name: 'Literal overrides' } : { ordered_prompts: [...fields, 'user_input'] }),
        }, modeName === 'named' ? 'generate' : 'generateRaw')).resolves.toBe('Reply');
        expect(bodies[0].messages).toEqual([
            ...(modeName === 'named' ? [{ role: 'system', content: 'Named Aria' }] : []),
            ...fields.map(field => ({ role: 'system', content: overrides[field] })),
            { role: 'user', content: 'Question' },
        ]);
        expect(calls).toBe(1);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settingsBefore);
        expect(fs.readFileSync(path.join(directories.characters, 'Aria.png'))).toEqual(avatarBefore);
        expect(savedChat()).toEqual(initial);
    });
    test.each(['active', 'named', 'raw'].flatMap(mode => ['in_chat', 'none'].map(position => [mode, position])))('treats optional undefined overrides as absent in a real %s VM request with %s injections', async (modeName, position) => {
        fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({
            name: 'Aria', description: 'Guide', scenario: 'Saved scenario', extensions: { depth_prompt: { prompt: 'CARD', depth: 0, role: 'system' } },
        })));
        const settings = readSettings(directories);
        const preset = {
            prompts: [
                { identifier: 'main', role: 'system', content: 'Main', system_prompt: true },
                { identifier: 'scenario', marker: true }, { identifier: 'chatHistory', marker: true },
                { identifier: 'named-depth', role: 'system', content: ' NAMED ', system_prompt: false, injection_position: 1, injection_depth: 0, injection_order: 10 },
            ],
            prompt_order: [{ character_id: 100001, order: ['main', 'scenario', 'chatHistory', 'named-depth'].map(identifier => ({ identifier, enabled: true })) }],
        };
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Optional overrides.json'), JSON.stringify(preset));
        Object.assign(settings.oai_settings, { squash_system_messages: false, prompts: preset.prompts.slice(0, 3), prompt_order: [{ character_id: 100001, order: ['main', 'scenario', 'chatHistory'].map(identifier => ({ identifier, enabled: true })) }] });
        const method = modeName === 'raw' ? 'generateRaw' : 'generate';
        const config = { user_input: 'Question', injects: [{ position, depth: 0, role: 'system', content: 'CALL ' }, { position, depth: 0, role: 'system', content: ' NEXT ' }], ...(modeName === 'named' ? { preset_name: 'Optional overrides' } : modeName === 'raw' ? { ordered_prompts: ['scenario', 'chat_history'] } : {}) };
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'vm-optional-overrides', name: 'Optional overrides', enabled: true, data: {},
            content: `eventOn('vm-optional-overrides', async () => {
                const config = ${JSON.stringify(config)};
                const optional = { world_info_before: undefined, persona_description: undefined, char_description: undefined, char_personality: undefined, scenario: undefined, world_info_after: undefined, dialogue_examples: undefined };
                const first = await ${method}({ ...config, overrides: { ...optional, chat_history: undefined } });
                const second = await ${method}({ ...config, overrides: { ...optional, chat_history: { author_note: undefined, with_depth_entries: undefined, prompts: undefined } } });
                insertOrAssignVariables({ results: [first, second] }, { type: 'script' });
            });`,
        }] } };
        writeSettings(directories, settings);
        const session = createSession(sourceRequest), runtimeMode = readTavernHelperRuntimeMode(session);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: runtimeMode.revision, ...selection }, sourceRequest);
        await emitTavernHelperRuntimeEvent(session, 'vm-optional-overrides');
        expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data.results).toEqual(['Reply', 'Reply']);
        expect(calls).toBe(2);
        for (const body of bodies) {
            const contents = body.messages.map(message => message.content);
            expect(contents.join('\n')).toContain('Saved scenario');
            if (modeName === 'active') {
                if (position === 'none') expect(contents.join('\n')).not.toMatch(/CALL|NEXT/);
                else {
                    expect(contents.join('\n').indexOf('CARD')).toBeLessThan(contents.join('\n').indexOf('CALL'));
                    expect(contents.join('\n')).toContain('\nCALL\nNEXT');
                }
            } else expect(contents).toContain(modeName === 'named' ? 'CALL \n NEXT \n NAMED\nCARD' : 'CALL \n NEXT\nCARD');
        }
        expect(readSettings(directories).oai_settings).toEqual(settings.oai_settings);
        expect(savedChat()).toEqual(initial);
    });

    test.each(['active', 'named', 'raw'].flatMap(mode => ['true', 'false', 'throw', 'pending'].map(filter => [mode, filter])))('%s per-call injection applies source filter and scan semantics (%s)', async (mode, filterMode) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset));
        settings.world_info_settings = { world_info: { globalSelect: ['Injection scan'] }, world_info_depth: 1, world_info_min_activations: 0, world_info_recursive: false };
        writeSettings(directories, settings);
        const settingsBefore = readSettings(directories);
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Injection scan.json'), JSON.stringify(inputBoundaryPreset));
        const entries = [['PER_CALL_KEY', 'PER_CALL_LORE'], ['REGISTERED_KEY', 'REGISTERED_LORE']].map(([key, content], uid) => ({ uid, key: [key], keysecondary: [], content, position: 0, order: 100, probability: 100, useProbability: true }));
        fs.writeFileSync(path.join(directories.worlds, 'Injection scan.json'), JSON.stringify({ entries: Object.fromEntries(entries.map(entry => [entry.uid, entry])) }));
        const bridge = owner();
        bridge.api.injectPrompts([{ id: 'registered-scan', position: 'none', content: 'REGISTERED_KEY', should_scan: true, filter: () => true }]);
        let filters = 0;
        const result = start(bridge.api, {
            user_input: 'Question',
            injects: [{ position: 'in_chat', content: 'PER_CALL_KEY', should_scan: true, filter: () => {
                filters++;
                if (filterMode === 'throw') throw new Error('Filter rejected');
                if (filterMode === 'pending' && mode !== 'active') return new Promise(() => {});
                return filterMode === 'true';
            } }],
            ...(mode === 'named' ? { preset_name: 'Injection scan' } : mode === 'raw' ? { ordered_prompts: ['world_info_before', 'chat_history', 'user_input'] } : {}),
        }, mode === 'raw' ? 'generateRaw' : 'generate');
        if (mode === 'active' && filterMode === 'throw') {
            await expect(result).rejects.toThrow('Filter rejected');
            expect(calls).toBe(0);
        } else {
            await expect(result).resolves.toBe('Reply');
            const messages = JSON.stringify(bodies[0].messages);
            expect(messages).toContain('REGISTERED_LORE');
            expect(messages).not.toContain('REGISTERED_KEY');
            expect(messages.includes('PER_CALL_LORE')).toBe(mode === 'active' && filterMode === 'true');
            expect(messages.includes('PER_CALL_KEY')).toBe(mode !== 'active' || filterMode === 'true');
            expect(calls).toBe(1);
        }
        expect(filters).toBe(mode === 'active' ? 1 : 0);
        expect(savedChat()).toEqual(initial);
        expect(readSettings(directories)).toEqual(settingsBefore);
    });
    test.each([null, { scenario: null }, { scenario: 1 }, { endpoint: undefined }, { chat_history: null }, { endpoint: 'http://127.0.0.1:1' }, { scenario: 'x'.repeat(262145) }, { char_description: 'x'.repeat(262144), char_personality: 'x'.repeat(262144), persona_description: 'x'.repeat(262144), scenario: 'x'.repeat(262144) }])('rejects malformed or over-budget active text overrides before admission %#', async overrides => {
        const bridge = owner();
        await expect(start(bridge.api, { overrides })).rejects.toMatchObject({ code: 'validation' });
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
        expect(savedChat()).toEqual(initial);
    });
    test('maps active-preset history replacements without changing saved chat rows', async () => {
        const bridge = owner();
        await expect(start(bridge.api, { user_input: 'Fresh input', max_chat_history: 0, overrides: { chat_history: { prompts: [{ role: 'system', content: 'History system' }, { role: 'user', content: 'Replacement {{user}}' }, { role: 'assistant', content: 'Replacement reply' }] } } })).resolves.toBe('Reply');
        const text = bodies[0].messages.map(message => message.content).join('\n');
        expect(bodies[0].messages).toContainEqual({ role: 'system', content: 'History system' });
        expect(text).toContain(`Replacement ${createSession(sourceRequest).userName}`);
        expect(text).toContain('Replacement reply');
        expect(text).toContain('Fresh input');
        expect(text).not.toContain('Greeting');
        expect(savedChat()).toEqual(initial);
    });
    test('separates raw plans from ordinary preset overrides before admission', async () => {
        expect(() => validateGenerationInput({ ...selection, rawPrompt: {}, promptOverrides: { scenario: 'Conflicting plan' } })).toThrow('cannot be combined');
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
    });
    test.each([{ prompts: [{ role: 'tool', content: 'Denied' }] }, { prompts: [{ role: 'assistant' }] }, { with_depth_entries: 0 }, { author_note: null }, { prompts: Array.from({ length: 10_001 }, () => ({ role: 'user', content: '' })) }])('rejects invalid active-preset history before admission %#', async chat_history => {
        const bridge = owner();
        await expect(start(bridge.api, { overrides: { chat_history } })).rejects.toMatchObject({ code: 'validation' });
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
    });
    test('uses a named preset without activating it or adopting its provider connection', async () => {
        const bridge = owner();
        const preset = {
            temperature: 0.4, openai_max_tokens: 120, seed: 999,
            frequency_penalty: 0, presence_penalty: 0, top_p: 1, top_k: 0,
            custom_url: 'http://127.0.0.1:1/not-used', custom_model: 'not-selected',
            prompts: [
                { identifier: 'main', role: 'system', content: 'Named {{user}}', system_prompt: true, marker: false },
                { identifier: 'later', role: 'system', content: 'Later {{char}}', system_prompt: false, injection_position: 1, injection_depth: 0, injection_order: 20 },
                { identifier: 'earlier', role: 'system', content: 'Earlier {{char}}', system_prompt: false, injection_position: 1, injection_depth: 0, injection_order: 10 },
                { identifier: 'chatHistory', marker: true },
                { identifier: 'disabled', role: 'system', content: 'Disabled row', system_prompt: true },
            ],
            prompt_order: [{ character_id: 100001, order: [
                { identifier: 'main', enabled: true }, { identifier: 'later', enabled: true },
                { identifier: 'earlier', enabled: true }, { identifier: 'chatHistory', enabled: true },
                { identifier: 'disabled', enabled: false },
            ] }],
        };
        const file = path.join(directories.openAI_Settings, 'Named.json');
        fs.writeFileSync(file, JSON.stringify(preset));
        const activeSettings = readSettings(directories);
        activeSettings.oai_settings.seed = 37;
        writeSettings(directories, activeSettings);
        const settingsBefore = readSettings(directories);
        await expect(start(bridge.api, {
            preset_name: 'Named', user_input: 'Question',
            custom_api: { temperature: 0.9, max_tokens: 130 },
            injects: [{ role: 'system', position: 'in_chat', depth: 0, content: 'Caller injection' }],
        })).resolves.toBe('Reply');
        const messages = bodies[0].messages.map(message => message.content);
        expect(messages).toContain(`Named ${createSession(sourceRequest).userName}`);
        expect(messages).toContain('Question');
        expect(messages).toContain('Caller injection\nEarlier Aria\nLater Aria');
        expect(messages).not.toContain('Disabled row');
        expect(bodies[0]).toMatchObject({ temperature: 0.4, max_tokens: 120, model: 'gpt-4' });
        for (const field of ['frequency_penalty', 'presence_penalty', 'top_p', 'top_k']) expect(bodies[0]).not.toHaveProperty(field);
        expect(bodies[0].seed).toBe(37);
        expect(calls).toBe(1);
        expect(readSettings(directories)).toEqual(settingsBefore);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(preset);
        expect(savedChat()).toEqual(initial);
        await expect(start(bridge.api, {
            preset_name: 'Named', user_input: 'Replacement question', max_chat_history: 0,
            overrides: { chat_history: { prompts: [{ role: 'assistant', content: 'Replacement history' }] } },
        })).resolves.toBe('Reply');
        expect(bodies[1].messages.map(message => message.content)).toContain('Replacement history');
        expect(bodies[1].messages.map(message => message.content)).toContain('Replacement question');
        expect(bodies[1].messages.map(message => message.content)).not.toContain('Greeting');
    });
    test.each([false, true])('uses projected named prompt content without evaluating unclassified macros in a real native script (stream %s)', async shouldStream => {
        const settings = readSettings(directories);
        const hiddenContent = '{{setglobalvar::unclassified_effect::bad}}UNCLASSIFIED must not dispatch';
        const preset = {
            openai_max_tokens: 71, temperature: 1, frequency_penalty: 0, presence_penalty: 0, top_p: 1, top_k: 0,
            prompts: [
                { identifier: 'main', role: 'system', system_prompt: true, content: 'Projected instruction {{user}}' },
                { identifier: 'legacy', role: 'system', content: hiddenContent },
                { identifier: 'legacy-marker', role: 'system', marker: false, content: hiddenContent },
                { identifier: 'extra-marker', marker: true, system_prompt: true, content: hiddenContent },
                { identifier: 'in-chat-marker', marker: true, injection_position: 1, content: hiddenContent },
                { identifier: 'off', system_prompt: false, enabled: false, content: hiddenContent },
                { identifier: 'off-in-chat', system_prompt: false, injection_position: 1, content: hiddenContent },
            ],
            prompt_order: [{ character_id: 100001, order: [
                ...['legacy', 'main', 'legacy-marker', 'extra-marker', 'in-chat-marker'].map(identifier => ({ identifier, enabled: true })),
                { identifier: 'off' }, { identifier: 'off-in-chat', enabled: false },
                { identifier: 'main', enabled: false }, { identifier: 'off', enabled: true }, { identifier: 'off-in-chat', enabled: true },
            ] }],
        };
        const file = path.join(directories.openAI_Settings, 'Named projection.json'), bytes = JSON.stringify(preset);
        fs.writeFileSync(file, bytes);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'vm-named-projection', name: 'Named projection', enabled: true, data: {},
            content: `eventOn('vm-named-projection', async () => {
                const projected = getPreset('Named projection');
                if (projected.prompts.filter(prompt => prompt.id.endsWith('marker') || prompt.id === 'legacy').some(prompt => 'content' in prompt)) throw Error('Unexpected unclassified source content');
                if (projected.prompts.some(prompt => prompt.enabled !== !prompt.id.startsWith('off'))) throw Error('Unexpected repeated prompt state');
                const result = await generate({ preset_name: 'Named projection', user_input: 'Projected question', should_stream: ${shouldStream} });
                insertOrAssignVariables({ result }, { type: 'script' });
            });`,
        }] } };
        writeSettings(directories, settings);
        const session = createSession(sourceRequest), mode = readTavernHelperRuntimeMode(session);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selection }, sourceRequest);
        await emitTavernHelperRuntimeEvent(session, 'vm-named-projection');
        const saved = readSettings(directories);
        expect(saved.extension_settings.tavern_helper.script.scripts[0].data.result).toBe('Reply');
        expect(bodies[0].messages.filter(message => message.content === `Projected instruction ${session.userName}`)).toHaveLength(2);
        expect(bodies[0].messages.map(message => message.content)).toContain('Projected question');
        expect(JSON.stringify(bodies[0].messages)).not.toContain('UNCLASSIFIED');
        expect(saved.extension_settings.variables?.global ?? {}).not.toHaveProperty('unclassified_effect');
        expect(saved.oai_settings).toEqual(settings.oai_settings);
        expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
        expect(savedChat()).toEqual(initial);
        expect(calls).toBe(1);
    });
    test.each([100000, '100001', undefined])('uses only the strict source global order, not a legacy or coerced ID (%s)', async characterId => {
        const preset = {
            openai_max_tokens: 71, temperature: 1, frequency_penalty: 0, presence_penalty: 0, top_p: 1, top_k: 0,
            prompts: [{ identifier: 'main', role: 'system', system_prompt: true, content: 'OTHER_ORDER must not dispatch' }, { identifier: 'chatHistory', marker: true }],
            prompt_order: characterId === undefined ? [] : [{ character_id: characterId, order: [{ identifier: 'main', enabled: true }, { identifier: 'chatHistory', enabled: true }] }],
        };
        const file = path.join(directories.openAI_Settings, 'Exact order.json'), bytes = JSON.stringify(preset);
        fs.writeFileSync(file, bytes);
        const bridge = owner(), before = readSettings(directories);
        expect(createNativeResourceApi(bridge.host).getPreset('Exact order').prompts).toEqual([]);
        await expect(start(bridge.api, { preset_name: 'Exact order', user_input: 'Only reviewed question' })).resolves.toBe('Reply');
        const messages = bodies[0].messages.map(message => message.content);
        expect(messages).toContain('Only reviewed question');
        expect(messages).not.toContain('OTHER_ORDER must not dispatch');
        expect(messages).not.toContain('Greeting');
        expect(readSettings(directories)).toEqual(before);
        expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
        expect(savedChat()).toEqual(initial);
        expect(calls).toBe(1);
    });


    test('projects named preset numeric strings and clamps sampling values before dispatch', async () => {
        const bridge = owner();
        const preset = {
            temperature: '3.5', openai_max_tokens: '120', frequency_penalty: '-3', presence_penalty: '3', top_p: '-1', top_k: '101',
            prompts: [{ identifier: 'main', role: 'system', content: 'Named numeric settings', system_prompt: true }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        };
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Named numeric settings.json'), JSON.stringify(preset));
        const settingsBefore = readSettings(directories);
        await expect(start(bridge.api, {
            preset_name: 'Named numeric settings',
            custom_api: { max_tokens: 130, temperature: 0.1, frequency_penalty: 0.25, presence_penalty: -0.25, top_p: 0.8, top_k: 2 },
        })).resolves.toBe('Reply');
        expect(bodies[0]).toMatchObject({ max_tokens: 120, temperature: 2, frequency_penalty: -2, presence_penalty: 2, top_p: 0, top_k: 100 });
        expect(readSettings(directories)).toEqual(settingsBefore);
        expect(savedChat()).toEqual(initial);
        expect(calls).toBe(1);
    });
    test.each(['generate', 'generateRaw'])('%s dispatches live BEFORE settings with incoming-preset precedence from a real native script', async method => {
        const settings = readSettings(directories), name = 'Live source sampling';
        const file = path.join(directories.openAI_Settings, `${name}.json`);
        fs.writeFileSync(file, JSON.stringify({ temperature: 0.31 }));
        const bytes = fs.readFileSync(file);
        Object.assign(settings.oai_settings, { temp_openai: 0.5, top_p_openai: 0.8, seed: 17 });
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'vm-live-before', name: 'Live before settings', enabled: true, data: {},
            content: `eventOn('oai_preset_changed_before', change => {
                change.settings.temp_openai = 0.91; change.settings.top_p_openai = 0.42;
                change.settings.freq_pen_openai = 0.23; delete change.settings.seed; delete change.settings.stream_openai;
            });
            eventOn('vm-live-before', async () => {
                await loadPreset(${JSON.stringify(name)});
                const result = await ${method}({ user_input: 'Question' });
                insertOrAssignVariables({ result }, { type: 'script' });
            });`,
        }] } };
        writeSettings(directories, settings);
        const session = createSession(sourceRequest), mode = readTavernHelperRuntimeMode(session);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selection }, sourceRequest);
        await emitTavernHelperRuntimeEvent(session, 'vm-live-before');
        const saved = readSettings(directories);
        expect(saved.extension_settings.tavern_helper.script.scripts[0].data.result).toBe('Reply');
        expect(bodies[0]).toMatchObject({ temperature: 0.31, top_p: 0.42, frequency_penalty: 0.23 });
        expect(bodies[0]).not.toHaveProperty('seed');
        expect(saved.oai_settings).toMatchObject({ preset_settings_openai: name, temp_openai: 0.31, top_p_openai: 0.42, freq_pen_openai: 0.23 });
        expect(saved.oai_settings).not.toHaveProperty('seed');
        expect(saved.oai_settings).not.toHaveProperty('stream_openai');
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(savedChat()).toEqual(initial);
        expect(calls).toBe(1);
    });

    test.each([false, true])('converts named sampling before validating overwritten custom values in a real native script (stream %s)', async shouldStream => {
        const settings = readSettings(directories);
        const preset = {
            temperature: '0.4', openai_max_tokens: '71', frequency_penalty: '0.2', presence_penalty: '-0.3', top_p: '0.7', top_k: '9',
            prompts: [{ identifier: 'main', role: 'system', content: 'Named parameter ordering', system_prompt: true }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        };
        const file = path.join(directories.openAI_Settings, 'Sampling order.json');
        const presetBytes = JSON.stringify(preset);
        fs.writeFileSync(file, presetBytes);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'vm-named-order', name: 'Named ordering', enabled: true, data: {},
            content: `eventOn('vm-named-order', async () => {
                const result = await generate({
                    preset_name: 'Sampling order', user_input: 'Named request', should_stream: ${shouldStream},
                    custom_api: { source: 'custom', max_tokens: -1, temperature: 'overwritten', frequency_penalty: false, presence_penalty: {}, top_p: [], top_k: null },
                });
                insertOrAssignVariables({ result }, { type: 'script' });
            });`,
        }] } };
        writeSettings(directories, settings);
        const session = createSession(sourceRequest), mode = readTavernHelperRuntimeMode(session);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selection }, sourceRequest);
        await emitTavernHelperRuntimeEvent(session, 'vm-named-order');
        const saved = readSettings(directories);
        expect(saved.extension_settings.tavern_helper.script.scripts[0].data.result).toBe('Reply');
        expect(bodies[0]).toMatchObject({ stream: shouldStream, model: 'gpt-4', max_tokens: 71, temperature: 0.4, frequency_penalty: 0.2, presence_penalty: -0.3, top_p: 0.7, top_k: 9 });
        expect(calls).toBe(1);
        expect(records()[0]).toMatchObject({ status: 'done', committed: false, drained: true });
        expect(saved.oai_settings).toEqual(settings.oai_settings);
        expect(fs.readFileSync(file, 'utf8')).toBe(presetBytes);
        expect(savedChat()).toEqual(initial);
    });
    test.each([
        ['missing named value', { temperature: 'not-overwritten' }],
        ['unknown custom parameter', { unreviewed_sampling: 0.5 }],
        ['invalid provider source', { source: 'not-supported' }],
    ])('still rejects %s after named sampling conversion before admission', async (_label, custom_api) => {
        const preset = {
            openai_max_tokens: 71,
            prompts: [{ identifier: 'main', role: 'system', content: 'Named parameter validation', system_prompt: true }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        };
        const file = path.join(directories.openAI_Settings, 'Sampling validation.json');
        fs.writeFileSync(file, JSON.stringify(preset));
        const bridge = owner(), before = readSettings(directories);
        await expect(start(bridge.api, { preset_name: 'Sampling validation', custom_api })).rejects.toMatchObject({ code: expect.stringMatching(/validation|unsupported/) });
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
        expect(readSettings(directories)).toEqual(before);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(preset);
        expect(savedChat()).toEqual(initial);
    });

    test('applies named max tokens after active-model conversion without reconverting the custom model', async () => {
        const bridge = owner();
        const preset = {
            openai_max_tokens: 120,
            prompts: [{ identifier: 'main', role: 'system', content: 'Reasoning model prompt', system_prompt: true }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        };
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Reasoning named.json'), JSON.stringify(preset));
        await expect(start(bridge.api, {
            preset_name: 'Reasoning named', user_input: 'Question',
            custom_api: { source: 'openai', apiurl: `http://127.0.0.1:${server.address().port}/v1`, key: '', model: 'o1-mini', max_tokens: 130 },
        })).resolves.toBe('Reply');
        expect(bodies[0]).toMatchObject({ model: 'o1-mini', max_tokens: 120 });
        expect(bodies[0]).not.toHaveProperty('max_completion_tokens');
        expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial);
    });


    test.each(['active', 'named', 'raw'].flatMap(method => [false, true].map(shouldStream => [method, shouldStream])))('applies active source prompt postprocessing through actual %s native scripts (stream %s)', async (method, shouldStream) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset), { custom_prompt_post_processing: 'single', new_chat_prompt: 'Formatting history boundary', stream_openai: !shouldStream });
        const namedPreset = { ...structuredClone(inputBoundaryPreset), custom_prompt_post_processing: 'strict', stream_openai: !shouldStream };
        const namedFile = path.join(directories.openAI_Settings, 'Source formatting.json');
        if (method === 'named') fs.writeFileSync(namedFile, JSON.stringify(namedPreset));
        const config = {
            user_input: 'Prompt formatting input', should_stream: shouldStream,
            ...(method === 'named' ? { preset_name: 'Source formatting' } : {}),
            ...(method === 'raw' ? { ordered_prompts: [{ role: 'system', content: 'Main' }, 'chat_history', 'user_input'] } : {}),
        };
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'vm-source-format', name: 'Source format', enabled: true, data: {},
            content: `eventOn('vm-source-format', async () => {
                const result = await ${method === 'raw' ? 'generateRaw' : 'generate'}(${JSON.stringify(config)});
                insertOrAssignVariables({ result }, { type: 'script' });
            });`,
        }] } };
        writeSettings(directories, settings);
        route = (req, res) => req.body.stream
            ? res.type('text/event-stream').end(token('Reply') + terminal)
            : res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
        const session = createSession(sourceRequest);
        const mode = readTavernHelperRuntimeMode(session);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selection }, sourceRequest);
        await emitTavernHelperRuntimeEvent(session, 'vm-source-format');
        const saved = readSettings(directories);
        expect(saved.extension_settings.tavern_helper.script.scripts[0].data.result).toBe('Reply');
        expect(bodies[0].messages).toEqual([{ role: 'user', content: `Main\n\nFormatting history boundary\n\nAria: Greeting\n\n${session.userName}: Prompt formatting input${method === 'active' ? '\n\nGuide' : ''}` }]);
        expect(bodies[0].stream).toBe(shouldStream);
        expect(saved.oai_settings).toEqual(settings.oai_settings);
        if (method === 'named') expect(JSON.parse(fs.readFileSync(namedFile, 'utf8'))).toEqual(namedPreset);
        expect(savedChat()).toEqual(initial);
        expect(records()[0]).toMatchObject({ status: 'done', committed: false });
        expect(calls).toBe(1);
    });

    test.each([false, true])('removes named preset sampling defaults through an actual native script (stream %s)', async shouldStream => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { temperature: 0.7, freq_pen_openai: 0.6, pres_pen_openai: -0.6, top_p_openai: 0.7, top_k_openai: 7, openai_max_tokens: 256 });
        const preset = {
            temperature: '1', frequency_penalty: '0', presence_penalty: '0', top_p: '1', top_k: '0', openai_max_tokens: '72',
            prompts: [{ identifier: 'main', role: 'system', content: 'Named default sampling', system_prompt: true }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        };
        const file = path.join(directories.openAI_Settings, 'Named defaults.json');
        fs.writeFileSync(file, JSON.stringify(preset));
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'vm-named-defaults', name: 'Named defaults', enabled: true, data: {},
            content: `eventOn('vm-named-defaults', async () => {
                const result = await generate({
                    preset_name: 'Named defaults', user_input: 'Named default request', should_stream: ${shouldStream},
                    custom_api: { source: 'custom', max_tokens: 130, temperature: 0.9, frequency_penalty: 0.2, presence_penalty: 0.3, top_p: 0.8, top_k: 12 },
                });
                insertOrAssignVariables({ result }, { type: 'script' });
            });`,
        }] } };
        writeSettings(directories, settings);
        route = (req, res) => req.body.stream
            ? res.type('text/event-stream').end(token('Reply') + terminal)
            : res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
        const session = createSession(sourceRequest);
        const mode = readTavernHelperRuntimeMode(session);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selection }, sourceRequest);
        await emitTavernHelperRuntimeEvent(session, 'vm-named-defaults');
        const saved = readSettings(directories);
        expect(saved.extension_settings.tavern_helper.script.scripts[0].data.result).toBe('Reply');
        expect(bodies[0]).toMatchObject({ max_tokens: 72, model: 'gpt-4', stream: shouldStream });
        for (const field of ['temperature', 'frequency_penalty', 'presence_penalty', 'top_p', 'top_k']) expect(bodies[0]).not.toHaveProperty(field);
        expect(saved.oai_settings).toEqual(settings.oai_settings);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(preset);
        expect(savedChat()).toEqual(initial);
        expect(calls).toBe(1);
        expect(records()[0]).toMatchObject({ status: 'done', committed: false });
    });

    test.each([
        ['nonfinite projection', { temperature: 'NaN' }],
        ['infinite projection', { top_p: 'Infinity' }],
        ['fractional max tokens', { openai_max_tokens: '1.5' }],
        ['nonpositive max tokens', { openai_max_tokens: '0' }],
        ['unsafe max tokens', { openai_max_tokens: '9007199254740992' }],
    ])('rejects named preset %s before admission or dispatch', async (_label, settings) => {
        const bridge = owner();
        const preset = {
            ...settings,
            prompts: [{ identifier: 'main', role: 'system', content: 'Invalid named settings', system_prompt: true }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        };
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Invalid named settings.json'), JSON.stringify(preset));
        const settingsBefore = readSettings(directories);
        await expect(start(bridge.api, { preset_name: 'Invalid named settings' })).rejects.toMatchObject({ code: 'validation' });
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
        expect(readSettings(directories)).toEqual(settingsBefore);
        expect(savedChat()).toEqual(initial);
    });

    test.each([
        ['generate', undefined, 'gpt-5', 'low', 'high'],
        ['generateRaw', undefined, 'koboldcpp/local', 'low', undefined],
        ['generate', 'Reasoning', 'gpt-5.4', 'low', 'high'],
    ].flatMap(row => [false, true].map(include => [...row, include])))('%s converts active-model controls before the custom model override (preset %s, %s %s %s, custom=%s)', async (method, presetName, model, expectedReasoning, expectedVerbosity, include) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { custom_model: 'gpt-5', reasoning_effort: 'min', verbosity: 'high', n: 2 });
        if (include) settings.oai_settings.custom_include_body = 'reasoning_effort: vendor\nverbosity: vendor';
        writeSettings(directories, settings);
        let namedBytes, namedFile;
        if (presetName) {
            namedFile = path.join(directories.openAI_Settings, `${presetName}.json`);
            namedBytes = JSON.stringify({
                reasoning_effort: 'max', verbosity: 'low', n: 6,
                prompts: [{ identifier: 'main', role: 'system', content: 'Named instruction', system_prompt: true }],
                prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
            });
            fs.writeFileSync(namedFile, namedBytes);
        }
        const original = readSettings(directories), bridge = owner();
        await expect(start(bridge.api, {
            ...(presetName ? { preset_name: presetName } : {}), user_input: 'Question',
            custom_api: { model }, should_return_reasoning: true,
        }, method)).resolves.toEqual({ content: 'Reply', reasoning: 'Plan' });
        expect(bodies[0]).toMatchObject({ model, reasoning_effort: expectedReasoning, n: 2 });
        const verbosity = expectedVerbosity ?? (include ? 'vendor' : undefined);
        if (verbosity === undefined) expect(bodies[0]).not.toHaveProperty('verbosity');
        else expect(bodies[0].verbosity).toBe(verbosity);
        expect(readSettings(directories)).toEqual(original);
        if (namedFile) expect(fs.readFileSync(namedFile, 'utf8')).toBe(namedBytes);
        expect(savedChat()).toEqual(initial);
        expect(records()).toMatchObject([{ status: 'done', committed: false, drained: true }]);
        expect(calls).toBe(1);
    });

    test.each(['generate', 'generateRaw'].flatMap(method => [false, true].flatMap(stream => [
        ['custom', 'claude-sonnet-5', 'gpt-4', false, 'max_tokens'],
        ['custom', 'gpt-4', 'claude-sonnet-5', true, 'max_tokens'],
        ['openai', 'o3', 'gpt-4', false, 'max_completion_tokens'],
        ['openai', 'gpt-4', 'o3', true, 'max_tokens'],
        ['openai', '', 'o3', true, 'max_tokens'],
        ['custom', '', 'gpt-5', true, 'max_tokens'],
    ].map(row => [method, stream, ...row]))))('%s converts active-model sampling before the final model (stream=%s, %s %s -> %s)', async (method, stream, source, activeModel, model, sampling, tokenField) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { openai_model: activeModel, custom_model: activeModel, temp_openai: 0.6, top_p_openai: 0.8, freq_pen_openai: 0.2, pres_pen_openai: 0.3, openai_max_tokens: 29 });
        writeSettings(directories, settings);
        const ready = [], bridge = owner((event, args) => { if (event === 'chat_completion_settings_ready') ready.push(structuredClone(args[0])); });
        route = (req, res) => req.body.stream
            ? res.type('text/event-stream').end(token('Reply') + terminal)
            : res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        await expect(start(bridge.api, { user_input: 'Question', should_stream: stream, custom_api: { source, model, apiurl: `http://127.0.0.1:${server.address().port}/v1` } }, method)).resolves.toBe('Reply');
        for (const body of [ready[0], bodies[0]]) {
            expect(body).toMatchObject({ model, [tokenField]: 29 });
            expect(body).not.toHaveProperty(tokenField === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens');
            for (const [key, value] of Object.entries({ temperature: 0.6, top_p: 0.8, frequency_penalty: 0.2, presence_penalty: 0.3 })) {
                if (sampling) expect(body[key]).toBe(value);
                else expect(body).not.toHaveProperty(key);
            }
        }
        expect(readSettings(directories)).toEqual(settings);
        expect(savedChat()).toEqual(initial); expect(calls).toBe(1);
    });

    test.each(['generate', 'generateRaw'].flatMap(method => [false, true].flatMap(stream => [
        ['openai', 'o3', 'gpt-4', 131, { max_completion_tokens: 29, max_tokens: 131 }],
        ['openai', 'o3', 'gpt-4', 'unset', { max_completion_tokens: 29 }],
        ['openai', 'gpt-4', 'o3', 131, { max_tokens: 131 }],
        ['openai', 'gpt-4', 'o3', 'unset', {}],
        ['custom', 'o3', 'gpt-4', 131, { max_tokens: 131 }],
        ['custom', 'o3', 'gpt-4', 'unset', {}],
    ].map(row => [method, stream, ...row]))))('%s applies literal token override after active-model conversion (stream=%s, %s %s -> %s, %s)', async (method, stream, source, activeModel, model, maxTokens, expected) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { openai_model: activeModel, custom_model: activeModel, openai_max_tokens: 29 });
        writeSettings(directories, settings);
        const ready = [], bridge = owner((event, args) => { if (event === 'chat_completion_settings_ready') ready.push(structuredClone(args[0])); });
        route = (req, res) => req.body.stream
            ? res.type('text/event-stream').end(token('Reply') + terminal)
            : res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        await expect(start(bridge.api, { user_input: 'Question', should_stream: stream, custom_api: { source, model, max_tokens: maxTokens, apiurl: `http://127.0.0.1:${server.address().port}/v1` } }, method)).resolves.toBe('Reply');
        for (const body of [ready[0], bodies[0]]) for (const field of ['max_tokens', 'max_completion_tokens']) {
            if (Object.hasOwn(expected, field)) expect(body[field]).toBe(expected[field]);
            else expect(body).not.toHaveProperty(field);
        }
        expect(readSettings(directories)).toEqual(settings);
        expect(savedChat()).toEqual(initial); expect(calls).toBe(1);
    });

    test.each([
        ['generate', 'openai', 'o1', false, false],
        ['generateRaw', 'azure_openai', 'o1-mini', false, false],
        ['generate', 'openrouter', 'openai/o1-mini', false, false],
        ['generateRaw', 'openrouter', 'openai/gpt-5-chat-latest', false, false],
        ['generateRaw', 'openai', 'gpt-5-chat-latest', true, true],
        ['generate', 'custom', 'o1', false, true],
        ['generateRaw', 'openrouter', 'o1', false, true],
        ['generate', 'openai', 'gpt-4', false, true],
    ])('%s filters registered catalog after predicates (%s %s explicit=%s send=%s)', async (method, source, model, explicit, send) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { function_calling: true, n: 1, chat_completion_source: source, [source + '_model']: model,
            azure_deployment_name: 'helper-deployment', azure_api_version: '2025-01-01-preview' });
        writeSettings(directories, settings);
        const tools = [{ type: 'function', function: { name: 'lookup', description: 'Lookup', parameters: { type: 'object' } } }];
        const snapshot = { tools, metadata: { lookup: { displayName: 'Lookup', stealth: false } }, dispose: jest.fn(), onAdmission: jest.fn() };
        const sourceFunctionTools = jest.fn(async () => snapshot);
        let observed;
        const bridge = owner((event, args) => {
            if (event === 'chat_completion_settings_ready') observed = structuredClone(args[0]);
        }, { sourceFunctionTools });
        additionalProvider(source, false);
        const override = model === 'gpt-4' ? 'o1-mini' : 'gpt-4';
        await expect(start(bridge.api, { user_input: 'Question', should_stream: false,
            custom_api: { source, apiurl: settings.oai_settings.custom_url, model: override, key: secret },
            ...(method === 'generateRaw' ? { ordered_prompts: ['user_input'] } : {}), ...(explicit ? { tools } : {}),
        }, method)).resolves.toBe('Reply');
        expect(sourceFunctionTools).toHaveBeenCalledTimes(explicit ? 0 : 1);
        expect(snapshot.dispose).toHaveBeenCalledTimes(explicit ? 0 : 1);
        expect(snapshot.onAdmission).toHaveBeenCalledTimes(send && !explicit ? 1 : 0);
        for (const data of [observed, bodies[0]]) {
            if (send) expect(data).toMatchObject({ tools, tool_choice: 'auto' });
            else for (const key of ['tools', 'tool_choice']) expect(data).not.toHaveProperty(key);
        }
        expect(calls).toBe(1); expect(savedChat()).toEqual(initial);
    });
    test.each(['generate', 'generateRaw'].flatMap(method => ['openai', 'azure_openai', 'openrouter'].flatMap(source => ['early', 'late', 'callback'].map(mode => [method, source, mode]))))('%s exposes Source o1 message roles before model overrides (%s %s)', async (method, source, mode) => {
        const prefix = source === 'openrouter' ? 'openai/' : '', model = prefix + (mode === 'late' ? 'gpt-4' : 'o1-mini');
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, inputBoundaryPreset, { chat_completion_source: source, openai_model: model, azure_openai_model: model, openrouter_model: model, azure_deployment_name: 'helper-deployment', azure_api_version: '2025-01-01-preview' });
        writeSettings(directories, settings);
        let observed;
        const bridge = owner((event, args) => {
            if (event === 'chat_completion_settings_ready') {
                observed = structuredClone(args[0]);
                if (mode === 'callback') args[0].messages.find(row => row.content === 'Main').role = 'system';
            }
        });
        route = (_req, res) => res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        const finalModel = prefix + (mode === 'late' ? 'o1-mini' : 'gpt-4');
        await expect(start(bridge.api, { user_input: 'Question', should_stream: false, custom_api: { source, model: finalModel, apiurl: `http://127.0.0.1:${server.address().port}/v1`, key: secret }, ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'system', content: 'Main' }, { role: 'user', content: 'Question' }] } : {}) }, method)).resolves.toBe('Reply');
        expect(observed.messages.find(row => row.content === 'Main').role).toBe(mode === 'late' ? 'system' : 'user');
        expect(bodies[0].messages.find(row => row.content === 'Main').role).toBe(mode === 'callback' || mode === 'late' && source !== 'openai' ? 'system' : 'user');
        expect(readSettings(directories)).toEqual(settings); expect(savedChat()).toEqual(initial); expect(calls).toBe(1);
    });

    test.each([
        ['generate', 'openai', 'o3'], ['generateRaw', 'openai', 'o1'],
        ['generate', 'openai', 'o1-2024-12-17'], ['generateRaw', 'openai', 'o1-mini'],
        ['generate', 'custom', 'o1'], ['generate', 'custom', 'gpt-5'], ['generateRaw', 'custom', 'gpt-5'],
        ['generate', 'azure_openai', 'o1'], ['generateRaw', 'azure_openai', 'o1-2024-12-17'], ['generateRaw', 'azure_openai', 'o1-mini'],
        ['generate', 'openrouter', 'o1'], ['generateRaw', 'openrouter', 'o1-2024-12-17'], ['generateRaw', 'openrouter', 'openai/o1'],
    ])('%s dispatches source-specific model parameters without duplicate token limits (%s %s)', async (method, source, model) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { openai_model: model, custom_model: model, azure_openai_model: model, openrouter_model: model, azure_deployment_name: 'helper-deployment', azure_api_version: '2025-01-01-preview', temp_openai: 0.6, top_p_openai: 0.8, freq_pen_openai: 0.2, pres_pen_openai: 0.3, openai_max_tokens: 29 });
        writeSettings(directories, settings);
        const saved = readSettings(directories), bridge = owner();
        route = (req, res) => req.body.stream
            ? res.type('text/event-stream').end(token('Reply') + terminal)
            : res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        await expect(start(bridge.api, { user_input: 'Question', should_stream: true, custom_api: { source, apiurl: `http://127.0.0.1:${server.address().port}/v1` } }, method)).resolves.toBe('Reply');
        expect(bodies[0].stream).toBe(!(['openai', 'azure_openai', 'openrouter'].includes(source) && ['o1', 'o1-2024-12-17'].includes(model)));
        if (['openai', 'azure_openai'].includes(source) || source === 'openrouter' && model.startsWith('openai/')) {
            expect(bodies[0].max_completion_tokens).toBe(29);
            for (const field of ['max_tokens', 'temperature', 'top_p', 'frequency_penalty', 'presence_penalty']) expect(bodies[0]).not.toHaveProperty(field);
            if (/^o1/.test(model)) expect(bodies[0].messages.some(message => message.role === 'system')).toBe(false);
        } else {
            expect(bodies[0]).toMatchObject({ max_tokens: 29, temperature: 0.6, top_p: 0.8, frequency_penalty: 0.2, presence_penalty: 0.3 });
            expect(bodies[0]).not.toHaveProperty('max_completion_tokens');
        }
        expect(readSettings(directories)).toEqual(saved);
        expect(savedChat()).toEqual(initial);
        expect(records()).toMatchObject([{ status: 'done', committed: false, drained: true }]);
        expect(calls).toBe(1);
    });

    test.each(['generate', 'generateRaw'].flatMap(method => [false, true].flatMap(stream => ['custom', 'xai', 'azure_openai', 'openrouter', 'deepseek'].map(source => [method, stream, source]))))('%s returns only the primary choice without importing another choice tool proposal (stream=%s, source=%s)', async (method, stream, source) => {
        const settings = readSettings(directories);
        settings.oai_settings.n = 2;
        settings.oai_settings.azure_deployment_name = 'choice-count';
        writeSettings(directories, settings);
        const alternate = { id: 'ignored-call', type: 'function', function: { name: 'ignored_tool', arguments: '{}' } };
        route = (_req, res) => {
            if (!stream) {
                res.json({ choices: [
                    { index: 1, finish_reason: 'tool_calls', message: { content: 'Ignored reply', tool_calls: [alternate] } },
                    { index: 0, finish_reason: 'stop', message: { content: 'Primary reply', reasoning_content: 'Primary reasoning' } },
                ], usage: { total_tokens: 9 } });
                return;
            }
            const packet = choices => `data: ${JSON.stringify({ choices })}\n\n`;
            res.type('text/event-stream').end(
                packet([{ index: 1, delta: { content: 'Ignored reply', reasoning_content: 'Ignored reasoning', tool_calls: [{ ...alternate, index: 0 }] } }])
                + packet([{ index: 0, delta: { content: 'Primary reply', reasoning_content: 'Primary reasoning' } }])
                + packet([{ index: 0, delta: {}, finish_reason: 'stop' }])
                + `data: ${JSON.stringify({ choices: [{ index: 1, delta: {}, finish_reason: 'length' }], usage: { total_tokens: 9 } })}\n\n`
                + terminal,
            );
        };
        const original = readSettings(directories), bridge = owner();
        await expect(start(bridge.api, {
            user_input: 'Question', should_stream: stream, should_return_reasoning: true,
            custom_api: { source, ...(source === 'custom' ? {} : { apiurl: `http://127.0.0.1:${server.address().port}/v1`, model: 'gpt-4' }) },
        }, method)).resolves.toEqual({ content: 'Primary reply', reasoning: 'Primary reasoning' });
        expect(bodies[0].stream).toBe(stream);
        const expectedCount = ['custom', 'xai', 'azure_openai'].includes(source) ? 2 : undefined;
        expect(bodies[0].n).toBe(expectedCount);
        expect(bridge.events.find(event => event.event === 'chat_completion_settings_ready').args[0].n).toBe(expectedCount);
        const admitted = records();
        expect(admitted).toMatchObject([{ status: 'done', committed: false }]);
        expect(getGeneration(admitted[0].requestId, 'native-generation-owner', directories)).toMatchObject({ text: 'Primary reply', reasoning: 'Primary reasoning', usage: { totalTokens: 9 } });
        expect(bridge.events.filter(event => event.event === 'js_stream_token_received_incrementally').map(event => event.args[0]).join('')).toBe(stream ? 'Primary reply' : '');
        expect(readSettings(directories)).toEqual(original);
        expect(savedChat()).toEqual(initial);
        expect(calls).toBe(1);
    });

    test.each([0, -1, 1.5, '2', null])('rejects invalid active reply_count before admission or dispatch (%s)', async n => {
        const settings = readSettings(directories);
        settings.oai_settings.n = n;
        writeSettings(directories, settings);
        const original = readSettings(directories), bridge = owner();
        await expect(start(bridge.api, { user_input: 'Question' })).rejects.toMatchObject({ code: 'validation', status: 400 });
        expect(records()).toEqual([]);
        expect(calls).toBe(0);
        expect(savedChat()).toEqual(initial);
        expect(readSettings(directories)).toEqual(original);
    });

    test('filters empty in-chat source placeholders without materializing their content or history', async () => {
        const bridge = owner();
        const identifiers = ['worldInfoBefore', 'personaDescription', 'charDescription', 'charPersonality', 'scenario', 'worldInfoAfter', 'dialogueExamples', 'chatHistory'];
        const prompts = [
            { identifier: 'main', role: 'system', content: 'Kept relative instruction', system_prompt: true, marker: false },
            ...identifiers.map(identifier => ({ identifier, role: 'system', marker: true, system_prompt: true, injection_position: 1, injection_depth: 0, content: 'Discarded placeholder content' })),
        ];
        const file = path.join(directories.openAI_Settings, 'Empty placeholders.json');
        fs.writeFileSync(file, JSON.stringify({ prompts, prompt_order: [{ character_id: 100001, order: prompts.map(prompt => ({ identifier: prompt.identifier, enabled: true })) }] }));
        const bytes = fs.readFileSync(file), settings = readSettings(directories);
        await expect(start(bridge.api, { preset_name: 'Empty placeholders', user_input: 'Fresh question' })).resolves.toBe('Reply');
        const messages = bodies[0].messages.map(message => message.content);
        expect(messages).toContain('Kept relative instruction');
        expect(messages).toContain('Fresh question');
        for (const absent of ['Discarded placeholder content', 'Guide', 'Greeting']) expect(messages.join('\n')).not.toContain(absent);
        expect(fs.readFileSync(file)).toEqual(bytes);
        expect(readSettings(directories)).toEqual(settings);
        expect(savedChat()).toEqual(initial);
        expect(records()[0]).toMatchObject({ status: 'done', committed: false });
    });

    test('retains in-chat normal content whose identifier also names a source placeholder', async () => {
        const bridge = owner();
        const prompts = [
            { identifier: 'charDescription', role: 'system', content: 'Literal {{char}} injection', system_prompt: false, marker: false, injection_position: 1, injection_depth: 0 },
            { identifier: 'chatHistory', marker: true, system_prompt: true },
        ];
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Literal collision.json'), JSON.stringify({ prompts, prompt_order: [{ character_id: 100001, order: prompts.map(prompt => ({ identifier: prompt.identifier, enabled: true })) }] }));
        await expect(start(bridge.api, { preset_name: 'Literal collision', user_input: 'Question' })).resolves.toBe('Reply');
        const messages = bodies[0].messages.map(message => message.content);
        expect(messages).toContain('Literal Aria injection');
        expect(messages).toContain('Greeting');
        expect(messages).toContain('Question');
        expect(messages.join('\n')).not.toContain('Guide');
        expect(savedChat()).toEqual(initial);
    });

    test.each(['generate', 'generateRaw'])('%s preserves stored narrator and forced-avatar identity without rewriting state', async method => {
        const bridge = owner(), settings = readSettings(directories);
        settings.username = 'Reader';
        Object.assign(settings.oai_settings, { names_behavior: 0, new_chat_prompt: '' });
        writeSettings(directories, settings);
        const rows = [initial[0],
            { name: 'Guest', is_user: false, mes: 'Guest said {{user}}', force_avatar: 'guest.png' },
            { name: 'Narrator', is_user: false, mes: 'Narrated {{user}}', extra: { type: 'narrator' } },
        ];
        writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), rows);
        const presetFile = path.join(directories.openAI_Settings, 'History identity.json');
        fs.writeFileSync(presetFile, JSON.stringify({
            prompts: [{ identifier: 'chatHistory', name: 'History', marker: true, system_prompt: true }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'chatHistory', enabled: true }] }],
        }));
        const saved = readSettings(directories), presetBytes = fs.readFileSync(presetFile);
        const config = { user_input: 'Question', should_stream: true, ...(method === 'generate'
            ? { preset_name: 'History identity' } : { ordered_prompts: ['chat_history', 'user_input'] }) };
        await expect(start({ generate: bridge.api[method] }, config)).resolves.toBe('Reply');
        expect(bodies[0].messages).toEqual([
            { role: 'assistant', content: 'Guest: Guest said Reader' },
            { role: 'system', content: 'Narrated Reader' },
            { role: 'user', content: 'Question' },
        ]);
        expect(savedChat()).toEqual(rows);
        expect(readSettings(directories)).toEqual(saved);
        expect(fs.readFileSync(presetFile)).toEqual(presetBytes);
        expect(calls).toBe(1);
    });

    test('rejects malformed named-preset markers and invalid injections before admission', async () => {
        const bridge = owner();
        const file = path.join(directories.openAI_Settings, 'Invalid.json');
        for (const prompt of [
            { identifier: 'invalidMarker', marker: 'true' },
            { identifier: 'depth', system_prompt: false, injection_position: 1, injection_depth: -1, content: 'Invalid' },
        ]) {
            fs.writeFileSync(file, JSON.stringify({ prompts: [prompt], prompt_order: [{ character_id: 100001, order: [{ identifier: prompt.identifier, enabled: true }] }] }));
            await expect(start(bridge.api, { preset_name: 'Invalid', user_input: 'Question' })).rejects.toMatchObject({ code: expect.stringMatching(/unsupported|validation/) });
        }
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
    });

    test('maps source history limits to normal prompt history without persisting the input', async () => {
        const bridge = owner();
        const chat = [...initial, { name: 'Reader', is_user: true, mes: 'Old question' }, { name: 'Aria', is_user: false, mes: 'Recent answer' }];
        writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), chat);
        const before = structuredClone(chat);
        await expect(start(bridge.api, { user_input: 'Question', max_chat_history: 1 })).resolves.toBe('Reply');
        const messages = bodies[0].messages.map(message => message.content);
        expect(messages).toContain('Recent answer');
        expect(messages).toContain('Question');
        expect(messages).not.toContain('Old question');
        expect(savedChat()).toEqual(before);
        expect(records()[0]).toMatchObject({ status: 'done', committed: false });
        await expect(start(bridge.api, { user_input: 'Question', max_chat_history: 0 })).resolves.toBe('Reply');
        expect(bodies[1].messages.map(message => message.content)).toContain('Question');
        expect(bodies[1].messages.map(message => message.content)).not.toContain('Recent answer');
    });

    test('refuses duplicate live aliases and cancels accepted streamed work by owner-scoped ID', async () => {
        const received = deferred();
        route = (_req, res) => { res.type('text/event-stream').write(token('Partial')); };
        const bridge = owner(event => { if (event === 'js_stream_token_received_fully') received.resolve(); }, { onAdmission: clockFrames() });
        const result = start(bridge.api, { generation_id: 'running', user_input: 'Question', should_stream: true });
        await received.promise;
        await expect(bridge.api.generate({ generation_id: 'running' })).rejects.toMatchObject({ code: 'conflict' });
        expect(owner().api.stopGenerationById('running')).toBe(false);
        expect(bridge.api.stopGenerationById('running')).toBe(true);
        expect(bridge.api.stopGenerationById('running')).toBe(false);
        await expect(result).rejects.toMatchObject({ code: 'unknown', retryable: false, details: { status: 'cancelled', cancelOutcome: 'unknown', text: 'Partial', committed: false, drained: true } });
        expect(bridge.api.stopAllGeneration()).toBe(true);
        expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial);
        expect(bridge.events.some(item => item.event === 'js_generation_ended')).toBe(false);
        expect(bridge.events.filter(item => item.event === 'generation_stopped')).toHaveLength(1);
    });

    test.each(['generate', 'generateRaw'])('%s emits exactly one source-ID stop event after external durable cancellation', async method => {
        const received = deferred(), blocked = deferred();
        route = (_req, res) => { res.type('text/event-stream').write(token('Partial')); };
        const bridge = owner(event => { if (event === 'js_stream_token_received_fully') { received.resolve(); return blocked.promise; } }, { onAdmission: clockFrames() });
        const sourceId = `external-${method}`;
        const result = start(bridge.api, { generation_id: sourceId, user_input: 'Question', should_stream: true }, method);
        await received.promise;
        const admitted = records()[0];
        const record = getGeneration(admitted.requestId, 'native-generation-owner', directories);
        expect(cancel(record)).toBe(true);
        cancel(record);
        await expect(result).rejects.toMatchObject({ code: 'unknown', retryable: false, details: { status: 'cancelled', cancelOutcome: 'unknown', text: 'Partial', committed: false, drained: true } });
        expect(bridge.events.filter(item => item.event === 'generation_stopped')).toEqual([{ event: 'generation_stopped', args: [sourceId] }]);
        expect(bridge.events.some(item => item.event === 'js_generation_ended')).toBe(false);
        expect(bridge.events.filter(item => item.event === 'js_stream_token_received_incrementally' && item.args[0] === '')).toEqual([]);
        expect(bridge.api.stopGenerationById(sourceId)).toBe(false);
        clearGenerations();
        expect(getGeneration(admitted.requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'cancelled', cancelOutcome: 'unknown', text: 'Partial', committed: false, drained: true });
        expect(savedChat()).toEqual(initial);
        expect(calls).toBe(1);
    });
    test('does not publish cancellation events to an owner that became inactive without disposal', async () => {
        const received = deferred();
        route = (_req, res) => { res.type('text/event-stream').write(token('Partial')); };
        const bridge = owner(event => { if (event === 'js_stream_token_received_fully') received.resolve(); }, { onAdmission: clockFrames() });
        const result = start(bridge.api, { generation_id: 'inactive-owner', user_input: 'Question', should_stream: true });
        await received.promise;
        const record = getGeneration(records()[0].requestId, 'native-generation-owner', directories);
        bridge.lose();
        expect(cancel(record)).toBe(true);
        await expect(result).rejects.toMatchObject({ code: 'unknown', retryable: false, details: { status: 'cancelled', committed: false, drained: true } });
        expect(bridge.events.some(({ event }) => event === 'generation_stopped' || event === 'js_generation_ended')).toBe(false);
        expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial);
    });


    test('stops pending pre-admission work without a provider request or a journal reservation', async () => {
        const gate = deferred();
        const bridge = owner(event => event === 'js_generation_requested' ? gate.promise : undefined);
        const result = start(bridge.api, { generation_id: 'pending', user_input: 'Question' });
        expect(bridge.api.stopAllGeneration()).toBe(true);
        await expect(result).rejects.toMatchObject({ code: 'conflict' });
        expect(records()).toEqual([]);
        expect(calls).toBe(0);
        expect(bridge.events.filter(({ event }) => event === 'generation_stopped')).toEqual([{ event: 'generation_stopped', args: ['pending'] }]);
        expect(bridge.events.some(({ event }) => event === 'js_generation_started' || event === 'js_generation_ended')).toBe(false);
    });

    test.each(['js_generation_before_end', 'js_generation_ended'])('stops a suspended %s listener without changing the completed provider journal', async eventName => {
        const entered = deferred(), blocked = deferred();
        const bridge = owner(event => { if (event === eventName) { entered.resolve(); return blocked.promise; } });
        const sourceId = `completed-${eventName}`;
        const result = start(bridge.api, { generation_id: sourceId, user_input: 'Question', should_stream: true });
        await entered.promise;
        const admitted = records()[0];
        expect(getGeneration(admitted.requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'done', text: 'Reply', reasoning: 'Plan', committed: false, drained: true });
        expect(bridge.api.stopGenerationById(sourceId)).toBe(true);
        expect(bridge.api.stopGenerationById(sourceId)).toBe(false);
        await expect(result).rejects.toMatchObject({ code: 'conflict', retryable: false, details: {
            requestId: admitted.requestId, status: 'done', text: 'Reply', committed: false, drained: true,
        } });
        expect(bridge.events.filter(item => item.event === 'generation_stopped')).toEqual([{ event: 'generation_stopped', args: [sourceId] }]);
        expect(bridge.events.filter(item => item.event === 'js_generation_ended')).toHaveLength(eventName === 'js_generation_ended' ? 1 : 0);
        clearGenerations();
        expect(getGeneration(admitted.requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'done', text: 'Reply', reasoning: 'Plan', committed: false, drained: true });
        expect(records()).toHaveLength(1);
        expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial);
    });

    test.each(['js_generation_requested', 'js_generation_before_end'])('disposes an owner with a suspended %s listener without waiting for user code', async eventName => {
        const entered = deferred(), blocked = deferred();
        const bridge = owner(event => { if (event === eventName) { entered.resolve(); return blocked.promise; } });
        const result = start(bridge.api, { generation_id: 'disposed-listener', user_input: 'Question' });
        await entered.promise;
        bridge.dispose();
        await expect(result).rejects.toMatchObject({ code: 'conflict', retryable: false });
        expect(calls).toBe(eventName === 'js_generation_requested' ? 0 : 1);
        expect(records()).toHaveLength(calls);
        if (calls) expect(getGeneration(records()[0].requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'done', text: 'Reply', committed: false, drained: true });
        expect(bridge.events.some(item => item.event === 'generation_stopped' || item.event === 'js_generation_ended')).toBe(false);
        expect(savedChat()).toEqual(initial);
    });

    test('generate stops an unresolved request filter without stopping the owner or reserving a journal', async () => {
        const entered = deferred(), release = deferred();
        const bridge = owner();
        const result = start(bridge.api, {
            generation_id: 'filter-cancelled', user_input: 'Question',
            injects: [{ content: 'Must not inject', filter: async () => { entered.resolve(); await release.promise; return true; } }],
        });
        await entered.promise;
        expect(bridge.api.stopGenerationById('filter-cancelled')).toBe(true);
        expect(bridge.api.stopGenerationById('filter-cancelled')).toBe(false);
        await expect(result).rejects.toMatchObject({ code: 'conflict', retryable: false });
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
        expect(bridge.events.filter(({ event }) => event === 'generation_stopped')).toEqual([{ event: 'generation_stopped', args: ['filter-cancelled'] }]);
        expect(bridge.events.some(({ event }) => event === 'js_generation_started' || event === 'js_generation_ended')).toBe(false);
        await expect(start(bridge.api, { generation_id: 'filter-cancelled', user_input: 'New question' })).resolves.toBe('Reply');
        release.resolve();
        expect(calls).toBe(1);
        expect(records()).toHaveLength(1);
        expect(records()[0]).toMatchObject({ status: 'done', committed: false, drained: true });
        expect(JSON.stringify(bodies[0].messages)).not.toContain('Must not inject');
        expect(savedChat()).toEqual(initial);
    });

    test('retains an uncertain truncated stream durably and never replays after observation or reload', async () => {
        route = (_req, res) => res.type('text/event-stream').end(token('Uncertain reply'));
        const bridge = owner();
        await expect(start(bridge.api, { generation_id: 'uncertain', user_input: 'Question' })).rejects.toMatchObject({ code: 'unknown', retryable: false, details: { status: 'unknown', text: 'Uncertain reply', committed: false } });
        const admitted = records()[0];
        expect(bridge.events.some(item => item.event === 'generation_stopped')).toBe(false);
        clearGenerations();
        const restored = getGenerationByClient(admitted.clientRequestId, 'native-generation-owner', directories);
        expect(restored).toMatchObject({ requestId: admitted.requestId, status: 'unknown', text: 'Uncertain reply', committed: false });
        bridge.dispose();
        await expect(start(owner().api, { generation_id: 'uncertain', user_input: 'Question' })).rejects.toMatchObject({ code: 'conflict' });
        expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial);
    });

    test('disposal aborts an owned admitted provider and preserves unknown cancellation without replay', async () => {
        const received = deferred();
        route = (_req, res) => { res.type('text/event-stream').write(token('Owner lost')); };
        const bridge = owner(event => { if (event === 'js_stream_token_received_fully') received.resolve(); }, { onAdmission: clockFrames() });
        const result = start(bridge.api, { generation_id: 'owned', should_stream: true });
        await received.promise;
        const admitted = records()[0];
        bridge.dispose(); bridge.dispose();
        await expect(result).rejects.toMatchObject({ code: 'unknown', details: { status: 'cancelled', cancelOutcome: 'unknown', drained: true } });
        clearGenerations();
        expect(getGeneration(admitted.requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'cancelled', cancelOutcome: 'unknown', text: 'Owner lost', committed: false });
        await expect(start(owner().api, { user_input: 'Again' })).rejects.toMatchObject({ code: 'conflict' });
        expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial);
        expect(bridge.events.some(item => item.event === 'js_generation_ended')).toBe(false);
        expect(bridge.events.some(item => item.event === 'generation_stopped')).toBe(false);
    });

    test('rechecks owner after an asynchronous output hook before publishing queued settings', async () => {
        const dir = path.join(directories.extensions, 'native-owner-loss');
        fs.mkdirSync(dir, { recursive: true });
        const entered = path.join(root, 'output-hook-entered');
        const release = path.join(root, 'output-hook-release');
        fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ display_name: 'Owner loss', runtime: 'headless', entry: 'index.mjs', hooks: { afterGeneration: 'afterGeneration' } }));
        fs.writeFileSync(path.join(dir, 'index.mjs'), `import fs from 'node:fs';
export async function afterGeneration(context) {
    fs.writeFileSync(${JSON.stringify(entered)}, 'ready');
    while (!fs.existsSync(${JSON.stringify(release)})) await new Promise(resolve => setTimeout(resolve, 10));
    context.writeExtensionFieldBulk('native-owner-loss', { mustNotPersist: true });
    return 'Late result';
}`);
        const bridge = owner();
        const result = start(bridge.api, { user_input: 'Question' });
        for (let index = 0; index < 200 && !fs.existsSync(entered); index++) await new Promise(resolve => setTimeout(resolve, 10));
        expect(fs.existsSync(entered)).toBe(true);
        bridge.lose();
        fs.writeFileSync(release, 'go');
        await expect(result).rejects.toMatchObject({ code: 'unknown', details: { status: 'cancelled', committed: false } });
        expect(readSettings(directories).extension_settings['native-owner-loss']).toBeUndefined();
        expect(readSettings(directories).extension_settings.untouched).toEqual({ keep: true });
        expect(savedChat()).toEqual(initial);
        expect(calls).toBe(1);
    });

    test('maps source prompt shapes, filters, once cleanup and replacement ownership into native prompts', async () => {
        const first = owner(), second = owner();
        const old = first.api.injectPrompts([{ id: 'shared', position: 'in_chat', depth: 2, role: 'user', content: 'Old' }]);
        second.api.injectPrompts([{ id: 'shared', position: 'in_chat', depth: 1, role: 'assistant', content: 'Replacement', should_scan: true }]);
        old.uninject(); first.dispose();
        second.api.injectPrompts([{ id: 'once', position: 'in_chat', depth: 0, content: 'Once only' }], { once: true });
        second.api.injectPrompts([
            { id: 'hidden', position: 'in_chat', content: 'Filtered', filter: async () => false },
            { id: 'before', position: 'before', content: 'Before source prompt' },
            { id: 'chat', position: 'chat', content: 'Chat source prompt' },
            { id: 'scan-only', position: 'none', content: 'Scan source', should_scan: true },
        ]);
        const before = await collectNativeHelperExtensionPrompts(createSession(sourceRequest), selection);
        expect(before.shared).toEqual({ value: 'Replacement', position: 1, depth: 1, scan: true, role: 2 });
        expect(before['scan-only']).toEqual({ value: 'Scan source', position: -1, depth: 0, scan: true, role: 0 });
        expect(before.before).toEqual({ value: 'Before source prompt', position: 2, depth: 0, scan: false, role: 0 });
        expect(before.chat).toEqual({ value: 'Chat source prompt', position: 1, depth: 0, scan: false, role: 0 });
        expect(before.hidden).toBeUndefined();
        await expect(start(second.api, { user_input: 'Question' })).resolves.toBe('Reply');
        expect(JSON.stringify(bodies[0].messages)).toContain('Once only');
        expect((await collectNativeHelperExtensionPrompts(createSession(sourceRequest), selection)).once).toBeUndefined();
        second.api.uninjectPrompts(['shared', 'before', 'chat', 'scan-only']);
        expect(await collectNativeHelperExtensionPrompts(createSession(sourceRequest), selection)).toEqual({});
        second.dispose();
    });

    test('treats explicit null prompt IDs as omitted source IDs', async () => {
        const bridge = owner();
        bridge.api.injectPrompts([{ id: null, content: 'Generated ID' }]);
        const prompts = await collectNativeHelperExtensionPrompts(createSession(sourceRequest), selection);
        expect(Object.keys(prompts)).toHaveLength(1);
        expect(Object.values(prompts)).toEqual([{ value: 'Generated ID', position: 1, depth: 0, scan: false, role: 0 }]);
        bridge.dispose();
    });

    test('bounds prompt IDs and uninject batches consistently with the native prompt registry', () => {
        const bridge = owner();
        expect(() => bridge.api.injectPrompts([{ id: 'x'.repeat(129), content: 'Too long' }])).toThrow('at most 128 characters');
        expect(() => bridge.api.injectPrompts([{ id: 'bad\u0000id', content: 'Control character' }])).toThrow('control characters');
        expect(() => bridge.api.uninjectPrompts(['valid', 'bad\u007fid'])).toThrow('control characters');
        expect(() => bridge.api.uninjectPrompts(Array.from({ length: 129 }, (_, index) => `id-${index}`))).toThrow('at most 128');
        bridge.api.injectPrompts([{ id: 'x'.repeat(128), content: 'At the limit' }]);
        expect(() => bridge.api.uninjectPrompts(['x'.repeat(129)])).toThrow('at most 128 characters');
        bridge.dispose();
    });
    test('collects exact source extension keys and numeric metadata before native Slash and Helper prompts', async () => {
        const bridge = owner(), session = createSession(sourceRequest);
        const source = {
            'source key:原样': { value: 'Scan only source', position: -1, depth: 10000, scan: true, role: 2 },
            source_after: { value: 'After source', position: 0, depth: 7, scan: false, role: 1 },
            source_chat: { value: 'Chat source', position: 1, depth: 3, scan: true, role: 0 },
            source_before: { value: 'Before source', position: 2, depth: 0, scan: false, role: 2 },
            script_inject_slash: { value: 'Source collision', position: 1, depth: 0, scan: false, role: 0 },
            helper: { value: 'Source collision', position: 1, depth: 0, scan: false, role: 0 },
        };
        let next = source;
        bridge.beforeCollect(async () => next);
        // Existing void collectors can still publish persistent registrations.
        bridge.beforeCollect(async () => { bridge.api.injectPrompts([{ id: 'helper', content: 'Native Helper', position: 'chat', role: 'user' }]); });
        const slash = { value: 'Native Slash', position: 2, depth: 4, scan: true, role: 2 };
        saveNativeScriptInjection(session, selection, 'slash', { ...slash, filter: null }, false);
        const native = { script_inject_slash: slash, helper: { value: 'Native Helper', position: 1, depth: 0, scan: false, role: 1 } };
        expect(await collectNativeHelperExtensionPrompts(session, selection)).toEqual({ ...source, ...native });
        next = {};
        expect(await collectNativeHelperExtensionPrompts(session, selection)).toEqual(native);
        bridge.dispose();
        expect(await collectNativeHelperExtensionPrompts(session, selection)).toEqual({ script_inject_slash: slash });
    });

    async function navigationRuntime(selected, scripts) {
        if (selected.characterId) {
            // Navigation saves the card pointer. Do not synthesize a V3 chunk from flat V1 fields.
            const card = path.join(directories.characters, 'Aria.png');
            fs.writeFileSync(card, writePng(fs.readFileSync(card), JSON.stringify({ name: 'Aria', description: 'Guide', chat: selected.chatId }), { preserveSpec: true }));
        }
        const settings = readSettings(directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: scripts.map((content, index) => ({
            type: 'script', id: 'navigation-' + index, name: 'Navigation ' + index, enabled: true, data: {}, content,
        })) } };
        writeSettings(directories, settings);
        const session = createSession(sourceRequest);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: readTavernHelperRuntimeMode(session).revision, ...selected }, sourceRequest);
        return session;
    }
    test.each(['character', 'group'])('retained Helper functions generate against the selected %s chat after navigation without restoring old injections', async kind => {
        const fixture = kind === 'group' ? groupFixture() : undefined;
        const selected = fixture?.selected ?? selection;
        if (fixture) fs.writeFileSync(path.join(directories.groups, 'team.json'), JSON.stringify({ ...fixture.group, chats: ['shared', 'Other'] }));
        const target = fixture ? path.join(directories.groupChats, 'Other.jsonl') : path.join(directories.chats, 'Aria', 'Other.jsonl');
        const targetRows = [...(fixture ? [] : [{ chat_metadata: {} }]), { name: 'Aria', mes: 'Destination history', is_user: false }];
        writeChat(target, targetRows);
        const session = await navigationRuntime(selected, [`
            const ctx = SillyTavern.getContext(), original = ctx.getCurrentChatId();
            const open = id => ctx.groupId ? ctx.openGroupChat(ctx.groupId, id) : ctx.openCharacterChat(id);
            const send = generate, raw = generateRaw;
            const register = content => injectPrompts([{ id: 'shared', content, position: 'in_chat', depth: 0 }]);
            const old = register('Original injection');
            eventOn('travel', async () => {
                await open(original);
                await send({ user_input: 'First turn' });
                await open('Other');
                register('Destination injection');
                old.uninject();
                await raw({ user_input: 'Second turn', ordered_prompts: ['chat_history', 'user_input'] });
                await open(original);
                await send({ user_input: 'Third turn' });
            });
        `, `
            injectPrompts([{ id: 'secondary', content: 'Other script original' }]);
            eventOn(tavern_events.CHAT_CHANGED, id => {
                if (id === 'Other') injectPrompts([{ id: 'secondary', content: 'Other script destination' }]);
            });
        `]);
        await emitTavernHelperRuntimeEvent(session, 'travel');
        expect(calls).toBe(3);
        const [first, second, third] = bodies.map(body => JSON.stringify(body.messages));
        expect(first).toContain('Original injection');
        expect(first).toContain('Other script original');
        expect(second).toContain('Destination history');
        expect(second).toContain('Destination injection');
        expect(second).toContain('Other script destination');
        expect(second).not.toMatch(/Original injection|Other script original/);
        expect(third).toContain('Third turn');
        expect(third).not.toMatch(/Destination|Original injection|Other script/);
        expect(records(selected)).toHaveLength(2);
        expect(records({ ...selected, chatId: 'Other' })).toEqual([expect.objectContaining({ status: 'done', committed: false })]);
        expect(await collectNativeHelperExtensionPrompts(session, selected)).toEqual({});
        expect(readChat(target)).toEqual(targetRows);
        expect(fixture ? readChat(fixture.file) : savedChat()).toEqual(fixture?.messages ?? initial);
    });
    test.each(['js_generation_requested', 'js_generation_before_end', 'models'])('navigation cannot redirect another script during %s and succeeds after it settles', async stage => {
        writeChat(path.join(directories.chats, 'Aria', 'Other.jsonl'), initial);
        const session = await navigationRuntime(selection, [`
            injectPrompts([{ id: 'current', content: 'Retained until idle' }]);
            eventOn('try-navigation', async capture => {
                try { await SillyTavern.openCharacterChat('Other'); }
                catch (error) { capture(error.message, SillyTavern.chatId); return; }
                capture('opened', SillyTavern.chatId);
            });
        `, `
            eventOn('start-turn', async (stage, enter) => {
                if (stage === 'models') { await getModelList(); return; }
                eventOn(stage, async () => {
                    await enter();
                    if (stage === 'js_generation_requested') stopGenerationById('test-turn');
                });
                try { await generate({ generation_id: 'test-turn', user_input: 'Current turn' }); }
                catch (error) { if (stage !== 'js_generation_requested') throw error; }
            });
        `]);
        const card = path.join(directories.characters, 'Aria.png'), before = fs.readFileSync(card);
        const entered = deferred(), release = deferred();
        const enter = () => { entered.resolve(); return release.promise; };
        modelRoute = (_req, res) => { void enter().then(() => res.json({ data: [{ id: 'model' }] })); };
        const attempt = async () => {
            let result;
            await emitTavernHelperRuntimeEvent(session, 'try-navigation', [(message, chat) => { result = { message, chat }; }]);
            return result;
        };
        const pending = emitTavernHelperRuntimeEvent(session, 'start-turn', [stage, enter]);
        try {
            await Promise.race([entered.promise, pending.then(() => { throw Error('Generation finished before the requested stage'); })]);
            expect(await attempt()).toEqual({ message: expect.stringMatching(/Finish generation/), chat: 'Chat' });
            expect(fs.readFileSync(card)).toEqual(before);
            expect(await collectNativeHelperExtensionPrompts(session, selection)).toMatchObject({ current: { value: 'Retained until idle' } });
        } finally {
            release.resolve();
            await pending;
        }
        expect(await attempt()).toEqual({ message: 'opened', chat: 'Other' });
        expect(calls).toBe(stage === 'js_generation_before_end' ? 1 : 0);
        expect(records()).toHaveLength(calls);
        expect(models).toBe(stage === 'models' ? 1 : 0);
        expect(savedChat()).toEqual(initial);
    });

    test('native shared registry uses last-write ownership across APIs, including once expiration and stale handles', async () => {
        const session = await navigationRuntime(selection, [`
            const ctx = SillyTavern.getContext();
            const predicate = () => false;
            const old = injectPrompts([{ id: 'shared', content: 'Old', filter: predicate }], { once: true });
            ctx.setExtensionPrompt('second', 'Old second', 1, 0);
            eventOn('inspect-own', capture => capture(ctx.extensionPrompts.shared.filter === predicate));
            eventOn('release-old', () => old.uninject());
        `, `
            const prompts = SillyTavern.extensionPrompts;
            eventOn('replace', capture => {
                capture(prompts.shared.value, prompts.shared.filter);
                SillyTavern.setExtensionPrompt('shared', 'Persistent replacement', 1, 0);
                injectPrompts([{ id: 'second', content: 'Once replacement' }], { once: true });
            });
            eventOn('send', async () => { await generate({ user_input: 'Go' }); });
            eventOn('remove', () => {
                uninjectPrompts(['shared']);
                injectPrompts([{ id: 'third', content: 'Delete via property' }]);
                delete prompts.third;
            });
        `]);
        const observed = [], capture = (...args) => observed.push(args);
        const emit = event => emitTavernHelperRuntimeEvent(session, event, [capture]);
        await emit('inspect-own');
        await emit('replace');
        await emit('release-old');
        expect(observed).toEqual([[true], ['Old', null]]);
        await emit('send');
        expect(calls).toBe(1);
        expect(JSON.stringify(bodies[0].messages)).toContain('Persistent replacement');
        expect(JSON.stringify(bodies[0].messages)).toContain('Once replacement');
        expect(await collectNativeHelperExtensionPrompts(session, selection)).toEqual({ shared: expect.objectContaining({ value: 'Persistent replacement' }) });
        await emit('remove');
        expect(await collectNativeHelperExtensionPrompts(session, selection)).toEqual({});
    });
    test('native shared registry excludes earlier matches replaced by later predicates and enforces one combined quota', async () => {
        const session = await navigationRuntime(selection, [`
            const ctx = SillyTavern.getContext();
            let first = true;
            injectPrompts([{ id: 'z', content: 'Last', filter: async () => {
                if (first) {
                    first = false;
                    await Promise.resolve();
                    injectPrompts([{ id: 'a', content: 'Next collection' }]);
                }
                return true;
            } }]);
            ctx.setExtensionPrompt('a', 'Retired', 1, 0);
            eventOn('fill', capture => {
                injectPrompts(Array.from({ length: 126 }, (_, i) => ({ id: 'p' + i, content: 'filler' })));
                try { ctx.setExtensionPrompt('overflow', 'excess', 1, 0); } catch { capture('full'); }
                ctx.setExtensionPrompt('a', 'At capacity', 1, 0);
                try { injectPrompts([{ id: 'a', content: 'Invalid replacement' }, { id: 'extra' }]); } catch { capture('atomic'); }
                capture(ctx.extensionPrompts.a.value);
            });
        `]);
        const collect = () => collectNativeHelperExtensionPrompts(session, selection);
        expect(await collect()).toEqual({ z: expect.objectContaining({ value: 'Last' }) });
        expect(await collect()).toMatchObject({ a: { value: 'Next collection' } });
        const results = [];
        await emitTavernHelperRuntimeEvent(session, 'fill', [value => results.push(value)]);
        expect(results).toEqual(['full', 'atomic', 'At capacity']);
        expect(Object.keys(await collect())).toHaveLength(128);
    });

    test('native source prompts keep predicates local and send only accepted current entries to managed generation', async () => {
        const settings = readSettings(directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'writer', name: 'Writer', enabled: true, data: {}, content: `
                SillyTavern.setExtensionPrompt('source key', 'Visible source', 1, 0, false, 2, async function () { return this.value === 'Visible source'; });
                SillyTavern.setExtensionPrompt('hidden', 'Excluded data', 1, 0, false, null, async () => false);
            `,
        }, {
            type: 'script', id: 'reader', name: 'Reader', enabled: true, data: {}, content: `
                eventOn('source-generation', async () => {
                    const ctx = SillyTavern.getContext();
                    const prompts = ctx.extensionPrompts;
                    const copy = prompts['source key'];
                    if (copy.filter !== null) throw Error('Unexpected foreign callback');
                    copy.value = 'Detached draft';
                    let rejected = 0;
                    for (const [key, text, position] of [['constructor', 'bad', 1], ['source key', 'bad', 4], ['source key', 'x'.repeat(65537), 1]]) {
                        try { ctx.setExtensionPrompt(key, text, position, 0); } catch { rejected++; }
                    }
                    if (rejected !== 3) throw Error('Invalid write accepted');
                    await generate({ user_input: 'First' });
                    delete prompts['source key'];
                    prompts.replacement = { value: 'New source', position: 1, role: 1, scan: false, depth: 0 };
                    await generate({ user_input: 'Second' });
                });
            `,
        }] } };
        writeSettings(directories, settings);
        const session = createSession(sourceRequest);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: readTavernHelperRuntimeMode(session).revision, ...selection }, sourceRequest);
        await emitTavernHelperRuntimeEvent(session, 'source-generation');
        expect(calls).toBe(2);
        expect(bodies[0].messages).toContainEqual(expect.objectContaining({ role: 'assistant', content: 'Visible source' }));
        expect(JSON.stringify(bodies[1].messages)).toContain('New source');
        expect(JSON.stringify(bodies[1].messages)).not.toContain('Visible source');
        expect(JSON.stringify(bodies)).not.toMatch(/Excluded data|Detached draft/);
        expect(savedChat()).toEqual(initial);
    });

    test('source snapshots reach outgoing managed prompts and deletion cannot retain the previous collection', async () => {
        const bridge = owner();
        let source = { 'source exact key': { value: 'Source snapshot only', position: 1, depth: 0, scan: false, role: 2 } };
        bridge.beforeCollect(async () => source);
        bridge.api.injectPrompts([{ id: 'helper', content: 'Persistent Helper remains', position: 'chat', depth: 0, role: 'user' }]);
        await expect(start(bridge.api, { user_input: 'First collection' })).resolves.toBe('Reply');
        expect(bodies[0].messages).toContainEqual(expect.objectContaining({ role: 'assistant', content: 'Source snapshot only' }));
        expect(JSON.stringify(bodies[0].messages)).toContain('Persistent Helper remains');
        source = {};
        await expect(start(bridge.api, { user_input: 'Second collection' })).resolves.toBe('Reply');
        expect(JSON.stringify(bodies[1].messages)).not.toContain('Source snapshot only');
        expect(JSON.stringify(bodies[1].messages)).toContain('Persistent Helper remains');
        expect(savedChat()).toEqual(initial);
    });

    test.each([
        ['null map', null],
        ['array map', []],
        ['unsafe key', { constructor: { value: 'Unsafe', position: 1, depth: 0, scan: false, role: 0 } }],
        ['invalid overwritten position', { helper: { value: 'Invalid', position: 3, depth: 0, scan: false, role: 0 } }],
        ['source predicate', { source: { value: 'Invalid', position: 1, depth: 0, scan: false, role: 0, filter: true } }],
        ['nonboolean scan', { source: { value: 'Invalid', position: 1, depth: 0, scan: 1, role: 0 } }],
    ])('rejects a returned %s before native prompt precedence can hide it', async (_label, source) => {
        const bridge = owner();
        bridge.api.injectPrompts([{ id: 'helper', content: 'Valid native replacement' }]);
        bridge.beforeCollect(async () => source);
        await expect(collectNativeHelperExtensionPrompts(createSession(sourceRequest), selection)).rejects.toMatchObject({ code: 'validation' });
        expect(calls).toBe(0);
    });

    test.each(['count', 'bytes'])('enforces combined %s bounds after source, Slash and persistent Helper merge', async bound => {
        const bridge = owner(), session = createSession(sourceRequest);
        const value = bound === 'bytes' ? 'x'.repeat(60000) : 'Prompt';
        const sourceCount = bound === 'count' ? 127 : 9;
        const helperCount = bound === 'count' ? 1 : 8;
        const source = Object.fromEntries(Array.from({ length: sourceCount }, (_, index) => [`source_${index}`, { value, position: 1, depth: 0, scan: false, role: 0 }]));
        bridge.beforeCollect(async () => source);
        bridge.api.injectPrompts(Array.from({ length: helperCount }, (_, index) => ({ id: `helper_${index}`, content: value })));
        saveNativeScriptInjection(session, selection, 'bounded', { value, position: 1, depth: 0, scan: false, role: 0, filter: null }, false);
        await expect(collectNativeHelperExtensionPrompts(session, selection)).rejects.toMatchObject({ code: 'validation' });
        expect(calls).toBe(0);
    });

    test.each(['cancel', 'unregister', 'dispose', 'owner loss'])('cannot publish a source result after %s during its awaited collection', async action => {
        const bridge = owner(), session = createSession(sourceRequest);
        const entered = deferred(), release = deferred(), cancellation = new AbortController();
        const late = { late: { value: 'Must not escape collection', position: 1, depth: 0, scan: false, role: 0 } };
        const fresh = { fresh: { value: 'Next collection only', position: 1, depth: 0, scan: false, role: 0 } };
        let first = true;
        const unregister = bridge.beforeCollect(async () => {
            if (!first) return fresh;
            first = false;
            entered.resolve();
            await release.promise;
            return late;
        });
        const result = collectNativeHelperExtensionPrompts(session, selection, cancellation.signal);
        await entered.promise;
        if (action === 'cancel') cancellation.abort();
        else if (action === 'unregister') unregister();
        else if (action === 'dispose') bridge.dispose();
        else bridge.lose();
        if (action === 'owner loss') {
            release.resolve();
            await expect(result).rejects.toThrow('Owner is no longer active.');
            unregister();
        } else {
            // Cancellation/unregistration must drain even if source code never settles.
            await expect(result).resolves.toEqual({});
            release.resolve();
            await Promise.resolve();
        }
        expect(await collectNativeHelperExtensionPrompts(session, selection)).toEqual(action === 'cancel' ? fresh : {});
        expect(calls).toBe(0);
    });

    test('skips collectors unregistered or disposed while an earlier collector is awaiting', async () => {
        const first = owner(), removed = owner(), disposed = owner();
        const entered = deferred(), release = deferred();
        const kept = { kept: { value: 'Live source owner', position: 1, depth: 0, scan: false, role: 0 } };
        first.beforeCollect(async () => { entered.resolve(); await release.promise; return kept; });
        const unregister = removed.beforeCollect(async () => ({ removed: { ...kept.kept, value: 'Unregistered source' } }));
        disposed.beforeCollect(async () => ({ disposed: { ...kept.kept, value: 'Disposed source' } }));
        const result = collectNativeHelperExtensionPrompts(createSession(sourceRequest), selection);
        await entered.promise;
        unregister(); disposed.dispose();
        release.resolve();
        await expect(result).resolves.toEqual(kept);
    });

    test('discarding an injection owner during its asynchronous filter cannot publish a prompt', async () => {
        const entered = deferred(), release = deferred();
        const bridge = owner();
        bridge.api.injectPrompts([{ id: 'late', content: 'Must not inject', filter: async () => { entered.resolve(); await release.promise; return true; } }]);
        const result = collectNativeHelperExtensionPrompts(createSession(sourceRequest), selection);
        await entered.promise;
        bridge.dispose();
        release.resolve();
        await expect(result).resolves.toEqual({});
        expect(calls).toBe(0);
    });

    test.each([false, true])('ordinary cancellation drains a suspended persistent filter without disposing its owner (once=%s)', async once => {
        const entered = deferred(), release = deferred();
        const bridge = owner();
        let filters = 0, releasedByTimeout = false;
        bridge.api.injectPrompts([{ id: 'persistent-cancel', content: 'Persistent filter survives cancellation', filter: async () => {
            if (++filters === 1) { entered.resolve(); await release.promise; }
            return true;
        } }], { once });
        const session = await prepareProviderSession(sourceRequest);
        const alreadyCancelled = new AbortController(); alreadyCancelled.abort();
        expect(await collectNativeHelperExtensionPrompts(session, selection, alreadyCancelled.signal)).toEqual({});
        expect(filters).toBe(0);
        const input = validateGenerationInput({ ...selection, input: 'Cancelled ordinary turn' });
        const { record } = createGeneration({ handle: session.handle, clientRequestId: 'ordinary-persistent-filter-cancel', ...selection, type: 'normal', directories, requestIdentity: input });
        const result = runGeneration(sourceRequest, session, record, input);
        work.push(result);
        await entered.promise;
        cancel(record);
        const timer = setTimeout(() => { releasedByTimeout = true; release.resolve(); }, 1000);
        try {
            await result;
            expect(releasedByTimeout).toBe(false);
            expect(record).toMatchObject({ status: 'cancelled', cancelOutcome: 'cancelled', providerDispatched: false, drained: true, acknowledged: true, committed: false });
            expect(calls).toBe(0);
            expect(savedChat()).toEqual(initial);
        } finally { clearTimeout(timer); release.resolve(); }
        const nextInput = validateGenerationInput({ ...selection, input: 'Next ordinary turn' });
        const next = createGeneration({ handle: session.handle, clientRequestId: 'after-persistent-filter-cancel', ...selection, type: 'normal', directories, requestIdentity: nextInput }).record;
        const nextResult = runGeneration(sourceRequest, session, next, nextInput);
        work.push(nextResult);
        await nextResult;
        expect(next).toMatchObject({ status: 'done', committed: true, drained: true });
        expect(calls).toBe(1);
        expect(JSON.stringify(bodies[0].messages).includes('Persistent filter survives cancellation')).toBe(!once);
        expect(filters).toBe(once ? 1 : 2);
        expect(savedChat().at(-2).mes).toBe('Next ordinary turn');
        expect(savedChat().at(-1).mes).toBe('Reply');
    });

    test('ordinary native generations share the injections and still use the normal transcript commit', async () => {
        const bridge = owner();
        bridge.api.injectPrompts([{ id: 'native', content: 'Visible to ordinary native turns', depth: 0 }], { once: true });
        const input = validateGenerationInput({ ...selection, input: 'Normal turn' });
        const session = await prepareProviderSession(sourceRequest);
        const { record } = createGeneration({ handle: session.handle, clientRequestId: 'ordinary-native-turn', ...selection, type: 'normal', directories, requestIdentity: input });
        const result = runGeneration(sourceRequest, session, record, input);
        work.push(result);
        await result;
        expect(record).toMatchObject({ status: 'done', committed: true });
        expect(JSON.stringify(bodies[0].messages)).toContain('Visible to ordinary native turns');
        expect(savedChat().at(-2).mes).toBe('Normal turn');
        expect(savedChat().at(-1).mes).toBe('Reply');
        expect(await collectNativeHelperExtensionPrompts(session, selection)).toEqual({});
    });

    test('request events may update supported provider sampling without bypassing native admission', async () => {
        const bridge = owner((event, args) => {
            if (event === 'js_generation_requested') {
                args[2].user_input = 'Updated by request event';
                args[2].custom_api = { model: 'gpt-4', max_tokens: 32, temperature: 0.2, top_p: 0.7, frequency_penalty: 0.1, presence_penalty: 0.3 };
            }
        });
        await expect(start(bridge.api, { user_input: 'Original' })).resolves.toBe('Reply');
        expect(bodies[0]).toMatchObject({ model: 'gpt-4', max_tokens: 32, temperature: 0.2, top_p: 0.7, frequency_penalty: 0.1, presence_penalty: 0.3 });
        expect(JSON.stringify(bodies[0].messages)).toContain('Updated by request event');
        expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial);
    });

    test('custom body options use the saved connection and override then exclude root fields without persisting', async () => {
        const bridge = owner();
        const saved = readSettings(directories);
        let authorization, mode;
        route = (req, res) => { authorization = req.headers.authorization; mode = req.headers['x-mode']; res.type('text/event-stream').end(token('Customized reply') + terminal); };
        await expect(start(bridge.api, {
            user_input: 'Question', custom_api: {
                source: 'custom',
                custom_include_body: { temperature: 0.43, vendor: { enabled: true, keep: 'nested' }, max_tokens: 17 },
                custom_exclude_body: ['max_completion_tokens', 'presence_penalty', 'vendor.keep'],
                custom_include_headers: { 'X-Mode': 'source-custom' },
            },
        })).resolves.toBe('Customized reply');
        expect(authorization).toBe(`Bearer ${secret}`);
        expect(mode).toBe('source-custom');
        expect(bodies[0]).toMatchObject({ temperature: 0.43, max_tokens: 17, vendor: { enabled: true, keep: 'nested' } });
        expect(bodies[0]).not.toHaveProperty('presence_penalty');
        expect(bodies[0]).not.toHaveProperty('max_completion_tokens');
        expect(readSettings(directories)).toEqual(saved);
        const admitted = records()[0];
        const journal = fs.readFileSync(path.join(root, 'api-v1-generations', `${admitted.requestId}.json`), 'utf8');
        expect(journal).not.toContain(secret);
        expect(journal).not.toContain('custom_include_headers');
        expect(savedChat()).toEqual(initial);
        expect(calls).toBe(1);
    });

    test('freezes input and provider custom options before asynchronous injection filters and honors source-only custom fields', async () => {
        const entered = deferred(), release = deferred();
        const bridge = owner();
        const config = { user_input: 'Admitted question', custom_api: { source: 'custom', custom_include_body: { vendor: { mode: 'admitted' } }, custom_exclude_body: ['temperature'] }, injects: [{ content: 'Filtered prompt', filter: async () => { entered.resolve(); await release.promise; return true; } }] };
        const result = start(bridge.api, config);
        await entered.promise;
        config.custom_api.custom_include_body.vendor.mode = 'late';
        config.custom_api.custom_exclude_body.length = 0;
        config.user_input = 'Late question';
        release.resolve();
        await expect(result).resolves.toBe('Reply');
        expect(bodies[0].vendor).toEqual({ mode: 'admitted' });
        expect(bodies[0]).not.toHaveProperty('temperature');
        expect(JSON.stringify(bodies[0].messages)).toContain('Admitted question');
        expect(JSON.stringify(bodies[0].messages)).not.toContain('Late question');
        await expect(start(bridge.api, { custom_api: { custom_include_body: { mustBeIgnored: true }, custom_exclude_body: ['model'] } })).resolves.toBe('Reply');
        expect(bodies[1]).not.toHaveProperty('mustBeIgnored');
        expect(bodies[1].model).toBe('gpt-4');
        expect(calls).toBe(2);
    });

    test('maps unset, source defaults and top_k before custom include/exclude processing', async () => {
        const bridge = owner();
        await expect(start(bridge.api, { custom_api: { source: 'custom', temperature: 1, frequency_penalty: 0, presence_penalty: 'unset', top_p: 1, top_k: 12, max_tokens: 'unset' } })).resolves.toBe('Reply');
        expect(bodies[0].top_k).toBe(12);
        for (const key of ['temperature', 'frequency_penalty', 'presence_penalty', 'top_p', 'max_tokens', 'max_completion_tokens']) expect(bodies[0]).not.toHaveProperty(key);
        expect(calls).toBe(1);
    });

    test('runs generateRaw with VM-native literal options through an actual saved native script', async () => {
        const settings = readSettings(directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'vm-generation-options', name: 'VM options', enabled: true, data: {},
            content: `eventOn('vm-generation-options', async () => {
                const result = await generateRaw({
                    user_input: 'VM user input', should_return_reasoning: true,
                    ordered_prompts: ['char_description', 'chat_history', 'user_input', { role: 'system', content: 'VM system prompt' }],
                    overrides: { char_description: 'VM description', chat_history: { with_depth_entries: false, prompts: [{ role: 'assistant', content: 'VM history' }] } },
                    custom_api: { source: 'custom', custom_include_body: { vendor: { from_vm: true }, temperature: 0.61 }, custom_exclude_body: ['max_completion_tokens'] },
                });
                insertOrAssignVariables({ result }, { type: 'script' });
            });`,
        }] } };
        writeSettings(directories, settings);
        const session = createSession(sourceRequest);
        const mode = readTavernHelperRuntimeMode(session);
        const running = await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selection }, sourceRequest);
        expect(running.scripts).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'global:global:vm-generation-options', state: 'running' })]));
        await emitTavernHelperRuntimeEvent(session, 'vm-generation-options');
        const script = readSettings(directories).extension_settings.tavern_helper.script.scripts[0];
        expect(script.data.result).toEqual({ content: 'Reply', reasoning: 'Plan' });
        expect(bodies[0]).toMatchObject({ vendor: { from_vm: true }, temperature: 0.61 });
        expect(bodies[0]).not.toHaveProperty('max_completion_tokens');
        const messages = JSON.stringify(bodies[0].messages);
        for (const text of ['VM description', 'VM history', 'VM user input', 'VM system prompt']) expect(messages).toContain(text);
        expect(messages).not.toContain('Reply as the guide.');
        expect(calls).toBe(1);
        expect(records()[0]).toMatchObject({ status: 'done', committed: false });
        expect(savedChat()).toEqual(initial);
    });

    test('rejects unsafe per-call connections and non-data custom bodies before durable admission', async () => {
        const bridge = owner();
        const url = readSettings(directories).oai_settings.custom_url;
        const configs = [
            { custom_api: { source: 'cohere' } },
            { custom_api: { source: 'custom', apiurl: url + '?key=must-not-send', key: 'per-call-key' } },
            { custom_api: { source: 'custom', apiurl: url, key: 'invalid\ncredential-must-never-be-echoed' } },
            { custom_api: { source: 'custom', custom_include_body: new Date() } },
            { custom_api: { source: 'custom', custom_include_body: { nested: () => true } } },
            { custom_api: { source: 'custom', custom_exclude_body: ['model', {}] } },
        ];
        for (const config of configs) {
            let failure;
            try { await start(bridge.api, config); } catch (error) { failure = error; }
            expect(failure).toBeDefined();
            expect(['validation', 'unsupported']).toContain(failure.code);
            expect(String(failure)).not.toContain('credential-must-never-be-echoed');
        }
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
    });

    test.each(['generate', 'generateRaw'])('%s rejects protocol body overrides before durable admission', async method => {
        const bridge = owner();
        const saved = readSettings(directories);
        const configs = Object.entries({
            messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.invalid/image' } }] }],
            tools: [], tool_choice: 'auto', functions: [], function_call: 'auto',
            response_format: { type: 'json_schema', json_schema: { schema: { type: 'object' } } },
            json_schema: { type: 'object' }, modalities: ['audio'], audio: { voice: 'alloy', format: 'wav' },
            image: 'image', images: ['image'], input_audio: { data: 'AAAA', format: 'wav' },
            image_url: { url: 'https://example.invalid/image' }, video_url: 'video', file: { file_id: 'file' },
        }).map(([field, value]) => ({ custom_include_body: { [field]: value } }));
        for (const custom of configs) {
            await expect(bridge.api[method]({ user_input: 'Question', custom_api: { source: 'custom', ...custom } })).rejects.toMatchObject({ code: 'unsupported' });
        }
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
        expect(bridge.events).toHaveLength(configs.length);
        expect(bridge.events.every(({ event }) => event === 'js_generation_requested')).toBe(true);
        expect(readSettings(directories)).toEqual(saved);
        expect(savedChat()).toEqual(initial);
    });
    test.each(['active', 'named'].flatMap(mode => ['enabled', 'disabled', 'unsupported model', 'empty input', 'replacement history', 'filtered history', 'clipped history'].map(state => [mode, state])))('%s Helper single image follows source %s gating without stored-media admission', async (mode, state) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset), { media_inlining: state !== 'disabled', inline_image_quality: 'high' });
        if (state === 'unsupported model') settings.oai_settings.openai_model = 'gpt-4';
        writeSettings(directories, settings);
        // Named conversion selects prompt order/sampling, not image settings.
        const named = { ...structuredClone(inputBoundaryPreset), media_inlining: state === 'disabled', inline_image_quality: 'low' };
        const namedFile = path.join(directories.openAI_Settings, 'Input boundary.json');
        fs.writeFileSync(namedFile, JSON.stringify(named));
        fs.writeFileSync(path.join(directories.files, 'ordinary-single.bmp'), bmpImageBytes);
        const chat = [initial[0], { ...initial[1], extra: { image: 'https://foreign.invalid/legacy.bmp', media: [{ type: 'image', url: 'https://foreign.invalid/modern.bmp' }] } }];
        writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), chat);
        const consumed = state !== 'disabled' && state !== 'unsupported model' && !(mode === 'named' && state === 'filtered history');
        route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
        const bridge = owner((event, args) => { if (event === 'chat_completion_settings_ready') args[0].messages.push({ role: 'user', content: 'After ordinary image' }); });
        await expect(start(bridge.api, {
            user_input: state === 'empty input' ? '' : 'Inspect {{char}}',
            image: consumed ? state === 'empty input' ? `data:image/bmp;base64,${bmpImageBytes.toString('base64')}` : '/user/files/ordinary-single.bmp' : 'https://foreign.invalid/ignored.bmp',
            ...(mode === 'named' ? { preset_name: 'Input boundary' } : {}),
            ...(state === 'unsupported model' ? { custom_api: { source: 'openai', apiurl: settings.oai_settings.custom_url, key: '', model: 'gpt-4' } } : {}),
            ...(state === 'replacement history' || state === 'filtered history' ? { overrides: { chat_history: { prompts: state === 'filtered history' ? [] : [{ role: 'user', content: 'Replacement user' }, { role: 'assistant', content: 'Replacement reply' }] } } } : {}),
            ...(state === 'clipped history' ? { max_chat_history: 0 } : {}),
        })).resolves.toBe('Reply');
        const imageRows = bodies[0].messages.filter(row => Array.isArray(row.content) && row.content.some(part => part.type === 'image_url'));
        expect(imageRows).toHaveLength(consumed ? 1 : 0);
        if (consumed) {
            expect(imageRows[0]).toMatchObject({ role: 'user', content: [{ type: 'text', text: state === 'empty input' ? '' : 'Inspect Aria' }, { type: 'image_url', image_url: { detail: 'high' } }] });
            expect(inspectSourceImage(imageRows[0].content[1].image_url.url)).toMatchObject({ mimeType: 'image/jpeg', width: 8, height: 4 });
        }
        if (state === 'replacement history') expect(bodies[0].messages).toContainEqual({ role: 'user', content: 'Replacement user' });
        if (state === 'clipped history' || state === 'filtered history' || state === 'replacement history') expect(JSON.stringify(bodies[0].messages)).not.toContain('Greeting');
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: 'After ordinary image' });
        expect(calls).toBe(1); expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: false })]);
        expect(savedChat()).toEqual(chat); expect(readSettings(directories)).toEqual(settings);
        expect(JSON.parse(fs.readFileSync(namedFile, 'utf8'))).toEqual(named);
        expect(fs.readFileSync(path.join(directories.files, 'ordinary-single.bmp'))).toEqual(bmpImageBytes);
    });
    test.each(['active', 'named'].flatMap(mode => [undefined, ''].map(quality => [mode, quality])))('%s Helper single image uses source auto detail for absent/empty quality %p', async (mode, quality) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset), { media_inlining: true, inline_image_quality: quality });
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Input boundary.json'), JSON.stringify(inputBoundaryPreset));
        route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
        await expect(start(owner().api, { image: `data:image/bmp;base64,${bmpImageBytes.toString('base64')}`, ...(mode === 'named' ? { preset_name: 'Input boundary' } : {}) })).resolves.toBe('Reply');
        const parts = bodies[0].messages.flatMap(row => Array.isArray(row.content) ? row.content : []).filter(part => part.type === 'image_url');
        expect(parts).toHaveLength(1); expect(parts[0].image_url.detail).toBe('auto');
        expect(inspectSourceImage(parts[0].image_url.url)).toMatchObject({ mimeType: 'image/jpeg', width: 8, height: 4 });
        expect(calls).toBe(1); expect(savedChat()).toEqual(initial);
    });
    test.each(['active', 'named'].flatMap(mode => [
        ['remote', 'https://foreign.invalid/image.png'], ['malformed', 'data:image/png;base64,AAAA'],
        ['traversal', '/user/files/../other.bmp'], ['oversized', 'a'.repeat(6 * 1024 * 1024 + 1)],
    ].map(([label, image]) => [mode, label, image])))('%s Helper single image rejects unsafe consumed %s input before macro publication', async (mode, _label, image) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset), { media_inlining: true });
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Input boundary.json'), JSON.stringify(inputBoundaryPreset));
        await expect(start(owner().api, { user_input: '{{setvar::unsafe_single::published}}{{setglobalvar::unsafe_single::published}}Unsafe single', image, ...(mode === 'named' ? { preset_name: 'Input boundary' } : {}) })).rejects.toMatchObject({ code: expect.stringMatching(/validation|unsupported/) });
        expect(calls).toBe(0); expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
    });
    test.each(['explicit', 'history enabled', 'history disabled', 'filtered', 'absent'])('raw single image follows source %s input gating and actual compression', async mode => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { media_inlining: mode === 'history enabled', inline_image_quality: 'high' });
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.files, 'raw-single.bmp'), bmpImageBytes);
        const consumed = mode === 'explicit' || mode === 'history enabled';
        route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
        const bridge = owner((event, args) => { if (event === 'chat_completion_settings_ready') args[0].messages.push({ role: 'user', content: 'After single image' }); });
        await expect(start(bridge.api, { user_input: 'Inspect single', image: consumed ? '/user/files/raw-single.bmp' : 'https://foreign.invalid/ignored.bmp', ordered_prompts: [mode === 'explicit' ? 'user_input' : mode === 'absent' ? 'char_description' : 'chat_history'], ...(mode === 'filtered' ? { overrides: { chat_history: { prompts: [] } } } : {}) }, 'generateRaw')).resolves.toBe('Reply');
        const parts = bodies[0].messages.flatMap(row => Array.isArray(row.content) ? row.content : []).filter(part => part.type === 'image_url');
        expect(parts).toHaveLength(consumed ? 1 : 0);
        if (consumed) {
            expect(parts[0].image_url.detail).toBe('high');
            expect(inspectSourceImage(parts[0].image_url.url)).toMatchObject({ mimeType: 'image/jpeg', width: 8, height: 4 });
        }
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: 'After single image' });
        expect(calls).toBe(1); expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: false })]);
        expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
        expect(fs.readFileSync(path.join(directories.files, 'raw-single.bmp'))).toEqual(bmpImageBytes);
    });
    test.each([undefined, ''])('raw single image retains explicit empty input and source default quality %p', async quality => {
        const settings = readSettings(directories); settings.oai_settings.inline_image_quality = quality; writeSettings(directories, settings);
        const image = `data:image/bmp;base64,${bmpImageBytes.toString('base64')}`;
        route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
        await expect(start(owner().api, { user_input: '', image, ordered_prompts: ['user_input'] }, 'generateRaw')).resolves.toBe('Reply');
        const parts = bodies[0].messages.flatMap(row => Array.isArray(row.content) ? row.content : []).filter(part => part.type === 'image_url');
        expect(parts).toHaveLength(1); expect(inspectSourceImage(parts[0].image_url.url)).toMatchObject({ mimeType: 'image/jpeg', width: 8, height: 4 });
        expect(parts[0].image_url.detail).toBe('auto'); expect(calls).toBe(1); expect(savedChat()).toEqual(initial);
    });
    test.each([['remote', 'https://foreign.invalid/image.png'], ['malformed', 'data:image/png;base64,AAAA'], ['traversal', '/user/files/../other.bmp'], ['oversized', 'a'.repeat(6 * 1024 * 1024 + 1)]])('raw single image rejects unsafe consumed %s input before macro publication', async (_label, image) => {
        const settings = readSettings(directories);
        await expect(start(owner().api, { user_input: '{{setvar::unsafe_single::published}}{{setglobalvar::unsafe_single::published}}Unsafe single', image, ordered_prompts: ['user_input'] }, 'generateRaw')).rejects.toMatchObject({ code: expect.stringMatching(/validation|unsupported/) });
        expect(calls).toBe(0); expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
    });
    test.each(['active', 'named', 'raw'].flatMap(mode => [false, true].map(array => [mode, array])))('native File scripts preserve actual %s image bytes (array=%s)', async (mode, array) => {
        const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMfsAAAAASUVORK5CYII=';
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, inputBoundaryPreset, { media_inlining: true, inline_image_quality: 'high' });
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Input boundary.json'), JSON.stringify(inputBoundaryPreset));
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'vm-image-file', name: 'VM image File', enabled: true, data: {},
            content: `eventOn('vm-image-file', async () => {
                const bytes = new Uint8Array(${JSON.stringify([...Buffer.from(image.split(',')[1], 'base64')])});
                const file = new File([bytes], 'native.png', { type: 'image/png' });
                file.arrayBuffer = () => { throw Error('Caller override must not run'); };
                const blob = new Blob([bytes], { type: 'image/png' });
                const result = await ${mode === 'raw' ? 'generateRaw' : 'generate'}({
                    user_input: 'Native File input', image: ${array ? `[file, ${JSON.stringify(image)}, blob]` : 'file'},
                    ${mode === 'raw' ? "ordered_prompts: ['user_input']," : mode === 'named' ? "preset_name: 'Input boundary'," : ''}
                });
                insertOrAssignVariables({ result }, { type: 'script' });
            });`,
        }] } };
        writeSettings(directories, settings);
        route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Native image reply' }, finish_reason: 'stop' }] });
        const session = createSession(sourceRequest), runtimeMode = readTavernHelperRuntimeMode(session);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: runtimeMode.revision, ...selection }, sourceRequest);
        await emitTavernHelperRuntimeEvent(session, 'vm-image-file');
        expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data.result).toBe('Native image reply');
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: [{ type: 'text', text: 'Native File input' }, ...Array.from({ length: array ? 3 : 1 }, () => ({ type: 'image_url', image_url: { url: image, detail: 'high' } }))] });
        expect(calls).toBe(1); expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: false })]);
        expect(savedChat()).toEqual(initial); expect(readSettings(directories).oai_settings).toEqual(settings.oai_settings);
    });
    test('native File requested listeners replace the image before its immutable encoding snapshot', async () => {
        const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMfsAAAAASUVORK5CYII=';
        const file = new File([Buffer.from(image.split(',')[1], 'base64')], 'replacement.png', { type: 'image/png' });
        const images = [file];
        const bridge = owner((event, args) => {
            if (event !== 'js_generation_requested') return;
            Object.defineProperty(args[2], 'image', { enumerable: true, get() { queueMicrotask(() => { images[0] = 'https://foreign.invalid/late.png'; }); return images; } });
        });
        route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'File replacement reply' }, finish_reason: 'stop' }] });
        await expect(start(bridge.api, { user_input: 'Replacement', image: 'https://foreign.invalid/original.png', ordered_prompts: ['user_input'] }, 'generateRaw')).resolves.toBe('File replacement reply');
        expect(bodies[0].messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Replacement' }, { type: 'image_url', image_url: { url: image, detail: 'low' } }] }]);
        expect(savedChat()).toEqual(initial); expect(calls).toBe(1);
    });
    test.each(['id', 'all', 'dispose'])('native File encoding cancellation by %s never admits late output', async stop => {
        const image = new File([bmpImageBytes], 'pending.bmp', { type: 'image/bmp' });
        const settings = readSettings(directories), bridge = owner();
        let scheduled = false;
        const config = { generation_id: 'file-read', user_input: '{{setvar::file_read::changed}}{{setglobalvar::file_read::changed}}Question', ordered_prompts: ['user_input'],
            get image() {
                if (!scheduled) {
                    scheduled = true;
                    queueMicrotask(() => { if (stop === 'dispose') bridge.dispose(); else if (stop === 'id') bridge.api.stopGenerationById('file-read'); else bridge.api.stopAllGeneration(); });
                }
                return image;
            },
        };
        await expect(start(bridge.api, config, 'generateRaw')).rejects.toMatchObject({ code: 'conflict' });
        await new Promise(resolve => setImmediate(resolve));
        expect(records()).toEqual([]); expect(calls).toBe(0); expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
        expect(bridge.events.some(({ event }) => event === 'js_generation_started' || event === 'js_generation_ended')).toBe(false);
        if (stop !== 'dispose') {
            route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'After cancelled File' }, finish_reason: 'stop' }] });
            await expect(start(bridge.api, { generation_id: 'file-read', user_input: 'New invocation', image, ordered_prompts: ['user_input'] }, 'generateRaw')).resolves.toBe('After cancelled File');
            expect(calls).toBe(1); expect(records()).toHaveLength(1); expect(savedChat()).toEqual(initial);
        }
    });
    test.each(['active', 'raw'])('Helper %s history overrides inline validated File images at the source media boundary', async mode => {
        const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMfsAAAAASUVORK5CYII=';
        const file = new File([Buffer.from(image.split(',')[1], 'base64')], 'history.png', { type: 'image/png' });
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset), { media_inlining: true, inline_image_quality: 'high' });
        writeSettings(directories, settings);
        route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'History image reply' }, finish_reason: 'stop' }] });
        const config = {
            user_input: 'Current question',
            overrides: { chat_history: { prompts: [{ role: 'user', content: 'Historical image', image: file }] } },
            ...(mode === 'raw' ? { ordered_prompts: ['chat_history', 'user_input'] } : {}),
        };
        await expect(start(owner().api, config, mode === 'raw' ? 'generateRaw' : 'generate')).resolves.toBe('History image reply');
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: [
            { type: 'text', text: 'Historical image' },
            { type: 'image_url', image_url: { url: image, detail: 'high' } },
        ] });
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: 'Current question' });
        expect(calls).toBe(1); expect(savedChat()).toEqual(initial);
        expect(readSettings(directories).oai_settings).toEqual(settings.oai_settings);
    });
    test('Helper raw ordered RolePrompt images preserve File and URL order during source inlining', async () => {
        const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMfsAAAAASUVORK5CYII=';
        const file = new File([Buffer.from(image.split(',')[1], 'base64')], 'raw-role.png', { type: 'image/png' });
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset), { media_inlining: true, inline_image_quality: 'high' });
        writeSettings(directories, settings);
        route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Role image reply' }, finish_reason: 'stop' }] });
        await expect(start(owner().api, {
            user_input: 'Current question',
            ordered_prompts: [{ role: 'user', content: 'Raw role image', image: [file, image] }, 'user_input'],
        }, 'generateRaw')).resolves.toBe('Role image reply');
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: [
            { type: 'text', text: 'Raw role image' },
            { type: 'image_url', image_url: { url: image, detail: 'high' } },
            { type: 'image_url', image_url: { url: image, detail: 'high' } },
        ] });
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: 'Current question' });
        expect(calls).toBe(1); expect(savedChat()).toEqual(initial);
    });
    test('Helper raw ordered RolePrompt rejects an invalid image before macro effects or dispatch', async () => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset), { media_inlining: true, inline_image_quality: 'high' });
        writeSettings(directories, settings);
        const bridge = owner();
        await expect(start(bridge.api, {
            user_input: '{{setvar::invalid_role_image::published}}Question',
            ordered_prompts: [{ role: 'user', content: 'Invalid role image', image: 'data:image/png;base64,AAAA' }, 'user_input'],
        }, 'generateRaw')).rejects.toMatchObject({ code: 'validation' });
        expect(calls).toBe(0); expect(records()).toEqual([]); expect(savedChat()).toEqual(initial);
        expect(readSettings(directories)).toEqual(settings);
    });
    test.each(['active', 'raw'])('Helper %s history overrides preserve ordered inline image arrays', async mode => {
        const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMfsAAAAASUVORK5CYII=';
        const secondBytes = await new Jimp({ width: 2, height: 1, color: 0x112233ff }).getBuffer('image/png');
        const secondImage = `data:image/png;base64,${secondBytes.toString('base64')}`;
        const second = new File([secondBytes], 'second.png', { type: 'image/png' });
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset), { media_inlining: true, inline_image_quality: 'high' });
        writeSettings(directories, settings);
        route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'History image array reply' }, finish_reason: 'stop' }] });
        await expect(start(owner().api, {
            user_input: 'Current question',
            overrides: { chat_history: { prompts: [{ role: 'user', content: 'Historical images', image: [image, second] }] } },
            ...(mode === 'raw' ? { ordered_prompts: ['chat_history', 'user_input'] } : {}),
        }, mode === 'raw' ? 'generateRaw' : 'generate')).resolves.toBe('History image array reply');
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: [
            { type: 'text', text: 'Historical images' },
            { type: 'image_url', image_url: { url: image, detail: 'high' } },
            { type: 'image_url', image_url: { url: secondImage, detail: 'high' } },
        ] });
        expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial);
        expect(readSettings(directories).oai_settings).toEqual(settings.oai_settings);
    });
    
    test.each(['active', 'raw'])('Helper %s history override rejects invalid images before macro effects', async mode => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset), { media_inlining: true });
        writeSettings(directories, settings);
        await expect(start(owner().api, {
            user_input: '{{setvar::invalid_history_image::published}}Question',
            overrides: { chat_history: { prompts: [{ role: 'user', content: 'Bad image', image: 'data:image/png;base64,AAAA' }] } },
            ...(mode === 'raw' ? { ordered_prompts: ['chat_history', 'user_input'] } : {}),
        }, mode === 'raw' ? 'generateRaw' : 'generate')).rejects.toMatchObject({ code: 'validation' });
        expect(calls).toBe(0); expect(records()).toEqual([]); expect(savedChat()).toEqual(initial);
        expect(readSettings(directories)).toEqual(settings);
    });
    test.each([
        ['empty', () => new File([], 'empty.png', { type: 'image/png' })],
        ['missing MIME', () => new Blob([bmpImageBytes])],
        ['unsupported MIME', () => new File(['<svg/>'], 'vector.svg', { type: 'image/svg+xml' })],
        ['oversized', () => new Blob([new Uint8Array(4 * 1024 * 1024 + 1)], { type: 'image/png' })],
        ['aggregate', () => Array(2).fill(new Blob([new Uint8Array(3 * 1024 * 1024)], { type: 'image/png' }))],
        ['count', () => Array(129).fill(new Blob([bmpImageBytes], { type: 'image/bmp' }))],
        ['forged', () => ({ size: 1, type: 'image/png', arrayBuffer: () => Promise.resolve(new ArrayBuffer(1)) })],
        ['corrupt bytes', () => new Blob(['not a PNG'], { type: 'image/png' })],
        ['MIME mismatch', () => new Blob([bmpImageBytes], { type: 'image/png' })],
    ])('native File rejects %s before macro effects or provider dispatch', async (_label, makeImage) => {
        const settings = readSettings(directories), bridge = owner();
        await expect(start(bridge.api, { user_input: '{{setvar::unsafe_file::changed}}{{setglobalvar::unsafe_file::changed}}Question', image: makeImage(), ordered_prompts: ['user_input'] }, 'generateRaw')).rejects.toMatchObject({ code: expect.stringMatching(/validation|unsupported/) });
        expect(calls).toBe(0); expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
    });
    test.each(['active', 'named', 'raw'].flatMap(mode => [false, true].map(should_stream => [mode, should_stream])))('%s Helper image arrays preserve bytes and source input ordering without inlining (stream=%s)', async (mode, should_stream) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset), { media_inlining: false, inline_image_quality: '' });
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Input boundary.json'), JSON.stringify(inputBoundaryPreset));
        const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMfsAAAAASUVORK5CYII=';
        const bytes = Buffer.from(image.split(',')[1], 'base64');
        fs.mkdirSync(path.join(directories.userImages, 'Aria'), { recursive: true });
        fs.writeFileSync(path.join(directories.userImages, 'Aria', 'helper.png'), bytes);
        fs.writeFileSync(path.join(directories.files, 'helper.png'), bytes);
        route = (_req, res) => should_stream ? res.type('text/event-stream').end('data: {"choices":[{"index":0,"delta":{"content":"Reply"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n') : res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
        const bridge = owner((event, args) => { if (event === 'chat_completion_settings_ready') args[0].messages.push({ role: 'user', content: 'After images' }); });
        await expect(start(bridge.api, { user_input: 'Image for {{char}}', image: [image, 'user/images/Aria/helper.png', '/user/files/helper.png'], should_stream, ...(mode === 'named' ? { preset_name: 'Input boundary' } : {}) }, mode === 'raw' ? 'generateRaw' : 'generate')).resolves.toBe('Reply');
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: [{ type: 'text', text: 'Image for Aria' }, ...Array.from({ length: 3 }, () => ({ type: 'image_url', image_url: { url: image, detail: 'low' } }))] });
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: 'After images' });
        expect(JSON.stringify(bodies[0])).not.toContain('__IMG_ARRAY_MARKER_');
        expect(calls).toBe(1); expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: false })]);
        expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
        expect(fs.readFileSync(path.join(directories.files, 'helper.png'))).toEqual(bytes);
    });
    test.each([[['user_input']], [['chat_history']], [['char_description']]])('raw Helper image arrays follow source user input/history selection %j', async ordered_prompts => {
        const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMfsAAAAASUVORK5CYII=';
        route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
        await expect(start(owner().api, { user_input: 'Image order', image: [image], ordered_prompts }, 'generateRaw')).resolves.toBe('Reply');
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: ordered_prompts[0] === 'char_description' ? 'Image order' : [{ type: 'text', text: 'Image order' }, { type: 'image_url', image_url: { url: image, detail: 'low' } }] });
        expect(calls).toBe(1); expect(savedChat()).toEqual(initial);
    });
    test.each(['generate', 'generateRaw'].flatMap(method => [['https://foreign.invalid/image.png'], ['data:image/png;base64,AAAA'], ['/user/files/../other.png'], [false], Array(129).fill('/user/files/image.png'), ['x'.repeat(6 * 1024 * 1024)]].map(image => [method, image])))('%s rejects unsafe or oversized Helper image arrays before macro publication %#', async (method, image) => {
        const settings = readSettings(directories);
        await expect(start(owner().api, { user_input: '{{setvar::unsafe_image::published}}{{setglobalvar::unsafe_image::published}}Unsafe image', image }, method)).rejects.toMatchObject({ code: expect.stringMatching(/validation|unsupported/) });
        expect(calls).toBe(0); expect(savedChat()).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
    });
    test.each(['generate', 'generateRaw'].flatMap(method => [null, false, 0, '', []].map(image => [method, image])))('%s ignores an empty image input %j without changing text or persisting rows', async (method, image) => {
        route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
        const bridge = owner();
        await expect(start(bridge.api, { user_input: 'Plain text only', image, ...(method === 'generateRaw' ? { ordered_prompts: ['user_input'] } : {}) }, method)).resolves.toBe('Reply');
        expect(bodies[0].messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'user', content: 'Plain text only' })]));
        expect(bodies[0].messages.every(message => typeof message.content === 'string')).toBe(true);
        expect(calls).toBe(1);
        expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: false })]);
        expect(savedChat()).toEqual(initial);
    });
    test('stored Helper media metadata does not add media to text requests', async () => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { image_inlining: true, inline_image_quality: 'high', video_inlining: true });
        writeSettings(directories, settings);
        const bridge = owner();
        await expect(start(bridge.api, { user_input: 'Plain text only' })).resolves.toBe('Reply');
        expect(bodies).toHaveLength(1);
        expect(bodies[0].messages.every(message => typeof message.content === 'string')).toBe(true);
        for (const field of ['image', 'images', 'image_url', 'video', 'video_url', 'audio', 'input_audio', 'modalities']) {
            expect(bodies[0]).not.toHaveProperty(field);
        }
        await expect(start(bridge.api, { user_input: 'Image input', image: 'data:image/png;base64,AAAA' })).resolves.toBe('Reply');
        expect(bodies[1].messages.every(message => typeof message.content === 'string')).toBe(true);
        expect(calls).toBe(2); expect(savedChat()).toEqual(initial);
    });
    test.each(['generate', 'generateRaw'].flatMap(method => [false, true].flatMap(should_stream => [
        [], ['response_format'], ['tools', 'tool_choice'], ['tools', 'tool_choice', 'response_format', 'messages'],
    ].map(excluded => [method, should_stream, excluded]))))('%s applies final custom exclusions to tools and JSON schema (stream=%s, exclude=%j)', async (method, should_stream, excluded) => {
        const bridge = owner();
        const tools = [{ type: 'function', function: { name: 'lookup', description: 'Look up a record', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } } }];
        const json_schema = { name: 'answer', description: 'Structured reply', strict: true, value: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false } };
        route = (_req, res) => should_stream
            ? res.type('text/event-stream').end(token('Reply') + terminal)
            : res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
        const config = {
            user_input: 'Question', should_stream, tools, tool_choice: { type: 'function', function: { name: 'lookup' } }, json_schema,
            custom_api: { source: 'custom', custom_exclude_body: excluded },
            ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'user', content: 'Raw question' }] } : {}),
        };
        const api = { generate: bridge.api[method].bind(bridge.api) };
        await expect(start(api, config)).resolves.toBe('Reply');
        const fields = { tools, tool_choice: { type: 'function', function: { name: 'lookup' } }, response_format: { type: 'json_schema', json_schema: { name: 'answer', description: 'Structured reply', schema: json_schema.value, strict: true } } };
        for (const [field, value] of Object.entries(fields)) {
            if (excluded.includes(field)) expect(bodies[0]).not.toHaveProperty(field);
            else expect(bodies[0][field]).toEqual(value);
        }
        if (excluded.includes('messages')) expect(bodies[0]).not.toHaveProperty('messages');
        else expect(JSON.stringify(bodies[0].messages)).toContain(method === 'generateRaw' ? 'Raw question' : 'Question');
        expect(bodies[0].stream).toBe(should_stream);
        expect(calls).toBe(1);
        expect(savedChat()).toEqual(initial);
        expect(records()[0].status).toBe('done');
    });

    test.each([
        ['generate', false, 'thought_signature'],
        ['generate', true, 'thoughtSignature'],
        ['generateRaw', false, 'signature'],
        ['generateRaw', true, 'thought_signature'],
        ['generate', true, undefined],
        ['generateRaw', false, undefined],
    ])('%s returns source-shaped tool-call proposals without executing them (stream=%s, signature=%s)', async (method, should_stream, signatureField) => {
        const bridge = owner();
        const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { query: { type: 'string' } } } } }];
        const call = { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ query: secret }) }, ...(signatureField ? { [signatureField]: secret } : {}) };
        const safeCall = { id: call.id, type: 'function', function: { ...call.function, arguments: JSON.stringify({ query: '[redacted]' }) }, ...(signatureField ? { thought_signature: '[redacted]' } : {}) };
        route = (_req, res) => should_stream
            ? res.type('text/event-stream').end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...call }] }, finish_reason: 'tool_calls' }] })}\n\n${terminal}`)
            : res.json({ choices: [{ index: 0, message: { content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }] });
        const api = { generate: bridge.api[method].bind(bridge.api) };
        const config = { user_input: 'Question', tools, should_stream, ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'user', content: 'Raw question' }] } : {}) };
        await expect(start(api, config)).resolves.toEqual({ content: '', tool_calls: [safeCall] });
        expect(bodies[0].stream).toBe(should_stream);
        expect(bodies[0].tools).toEqual(tools);
        const record = records()[0];
        expect(record).toMatchObject({ status: 'done', committed: false });
        const journal = JSON.parse(fs.readFileSync(path.join(root, 'api-v1-generations', `${record.requestId}.json`), 'utf8'));
        expect(journal.toolCalls).toEqual([{ id: call.id, name: 'lookup', arguments: safeCall.function.arguments, ...(signatureField ? { thought_signature: '[redacted]' } : {}) }]);
        expect(JSON.stringify(journal.toolCalls)).not.toContain(secret);
        expect(savedChat()).toEqual(initial);
    });
    test.each([...['generate', 'generateRaw'].flatMap(method => [false, true].map(stream => [method, stream, 'context'])), ['generate', false, 'slash'], ['generate', false, 'legacy'], ['generateRaw', true, 'legacy']])('native VM %s waits for explicit HTTP tool execution (stream=%s, registration=%s)', async (method, should_stream, registration) => {
        const settings = readSettings(directories);
        settings.oai_settings.function_calling = true;
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'native-tools', name: 'Native tools', enabled: true, data: {},
            content: `${registration === 'slash' ? `await triggerSlash('/tools-register name=lookup displayName=Lookup description="Look up a query" parameters={"type":"object","properties":{"query":{"type":"string"}}} shouldRegister={: /pass true :} formatMessage={: /pass Looking up {{var::arg.query}} :} {: /addglobalvar key=native_tool_runs 1 | /return {"found":"{{var::arg.query}}"} :}');` : registration === 'legacy' ? `SillyTavern.getContext().ToolManager.registerFunctionTool('lookup', 'Look up a query', { type: 'object', properties: { query: { type: 'string' } } }, args => { console.info('Executing native tool ' + JSON.stringify(args)); return { found: args.query }; });` : `SillyTavern.getContext().ToolManager.registerFunctionTool({
                name: 'lookup', displayName: 'Lookup', description: 'Look up a query', parameters: { type: 'object', properties: { query: { type: 'string' } } },
                shouldRegister() { console.info('Reviewing native tool'); return 'eligible'; },
                formatMessage(args) { console.info('Formatting native tool'); return 'Looking up ' + args.query; },
                action(args) { console.info('Executing native tool ' + JSON.stringify(args)); return JSON.stringify({ found: args.query }); }
            });`}
            const manager = SillyTavern.getContext().ToolManager;
            const beforeInit = manager.tools.map(tool => tool.toFunctionOpenAI());
            manager.initToolSlashCommands(); manager.initToolSlashCommands();
            if (JSON.stringify(manager.tools.map(tool => tool.toFunctionOpenAI())) !== JSON.stringify(beforeInit)) throw Error('Tool initialization changed the admitted definitions');
            if (manager.getDisplayName('lookup') !== ${registration === 'legacy' ? "'lookup'" : "'Lookup'"} || manager.isStealthTool('lookup') !== false) throw Error('Invalid ToolManager metadata');
            if (manager.RECURSE_LIMIT !== 5) throw Error('Invalid ToolManager recursion limit');
            if (!manager.isToolCallingSupported() || !manager.canPerformToolCalls('normal') || manager.canPerformToolCalls('quiet')) throw Error('Invalid ToolManager capability query');
            if (await manager.formatToolCallMessage('missing', '{}') !== 'Invoked unknown tool: missing') throw Error('Invalid ToolManager formatter');
            const missing = await manager.invokeFunctionTool('missing', '{}');
            if (missing.cause !== 'missing' || !missing.message.includes('No tool')) throw Error('Invalid ToolManager invocation error');
            if (!manager.hasToolCalls({ content: [{ type: 'tool_use' }] }) || manager.hasToolCalls({ choices: [{ index: 0, message: { tool_calls: [] } }] })) throw Error('Invalid ToolManager tool observation');
            eventOn('native-tool-generate', async () => {
                const result = await ${method}({ user_input: 'Question', should_stream: ${should_stream}, ${method === 'generateRaw' ? "ordered_prompts: ['user_input']," : ''} });
                replaceVariables({ result }, { type: 'script' });
            });
            replaceVariables({ ready: true }, { type: 'script' });`,
        }] } };
        writeSettings(directories, settings);
        route = (_req, res) => {
            if (calls === 1) {
                const call = { id: 'native-call', type: 'function', function: { name: 'lookup', arguments: '{"query":"hello"}' } };
                const packet = { choices: [{ index: 0, ...(should_stream ? { delta: { tool_calls: [{ index: 0, ...call }] } } : { message: { content: null, tool_calls: [call] } }), finish_reason: 'tool_calls' }] };
                return should_stream ? res.type('text/event-stream').end(`data: ${JSON.stringify(packet)}\n\n${terminal}`) : res.json(packet);
            }
            return should_stream ? res.type('text/event-stream').end(token('Reply') + terminal) : res.json({ choices: [{ message: { content: 'Reply' }, finish_reason: 'stop' }] });
        };
        const session = createSession(sourceRequest), mode = readTavernHelperRuntimeMode(session);
        const runtime = await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selection }, sourceRequest);
        for (let attempt = 0; attempt < 200 && !readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data.ready; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
        expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data.ready).toBe(true);
        const running = emitTavernHelperRuntimeEvent(session, 'native-tool-generate');
        work.push(running);
        let record;
        for (let attempt = 0; attempt < 200; attempt++) {
            const admitted = records()[0];
            if (admitted) { record = getGeneration(admitted.requestId, session.handle, directories); if (record.toolBatches?.length) break; }
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        if (!record?.toolBatches?.length) throw Error(JSON.stringify({ runtime, logs: readTavernHelperScriptLogs(session, runtime.scripts[0].key) }));
        expect(record.toolBatches).toHaveLength(1);
        const batch = record.toolBatches[0];
        const key = runtime.scripts[0].key;
        const log = () => JSON.stringify(readTavernHelperScriptLogs(session, key));
        if (registration !== 'slash') {
            if (registration === 'context') expect(log()).toContain('Reviewing native tool');
            expect(log()).not.toContain('Executing native tool');
        } else expect(readSettings(directories).extension_settings.variables?.global?.native_tool_runs).toBeUndefined();
        expect(calls).toBe(1);
        const url = `http://127.0.0.1:${server.address().port}/api/v1/tavern-helper/runtime/generations/${record.requestId}/tool-batches/${batch.id}/execute`;
        const body = { runtimeExecutionId: runtime.executionId, expectedRevision: batch.revision, catalogRevision: batch.catalogRevision, executionId: 'native-tool-execution', callId: 'native-call', attemptId: 'native-tool-attempt' };
        const post = value => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
        expect((await post({ ...body, runtimeExecutionId: randomUUID() })).status).toBe(409);
        expect((await post({ ...body, catalogRevision: '0'.repeat(64) })).status).toBe(409);
        expect(record.toolBatches[0].status).toBe('awaiting_approval');
        expect(log()).not.toContain('Executing native tool');
        const response = await post(body);
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.json()).toMatchObject({ executed: true, dispatchAuthorized: false, batch: { status: 'completed', calls: [expect.objectContaining({ attemptId: body.attemptId, result: '{"found":"hello"}', isError: false, displayMessage: registration === 'legacy' ? 'Invoking tool: lookup' : 'Looking up hello' })] } });
        await running;
        expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ result: 'Reply' });
        expect(calls).toBe(2);
        expect(bodies[0].tools).toEqual([expect.objectContaining({ function: expect.objectContaining({ name: 'lookup' }) })]);
        expect(bodies[1].messages).toContainEqual({ role: 'tool', tool_call_id: 'native-call', content: '{"found":"hello"}' });
        if (registration !== 'slash') expect(log().match(/Executing native tool/g)).toHaveLength(1);
        else expect(readSettings(directories).extension_settings.variables.global.native_tool_runs).toBe(1);
        const repeated = await post(body);
        expect(repeated.status).toBe(409);
        if (registration !== 'slash') expect(log().match(/Executing native tool/g)).toHaveLength(1);
        else expect(readSettings(directories).extension_settings.variables.global.native_tool_runs).toBe(1);
        expect(record).toMatchObject({ status: 'done', committed: false });
        expect(savedChat()).toEqual(initial);
        const journal = JSON.parse(fs.readFileSync(path.join(root, 'api-v1-generations', `${record.requestId}.json`), 'utf8'));
        expect(journal.toolBatches[0].calls[0]).toMatchObject({ attemptId: body.attemptId, result: '{"found":"hello"}', isError: false });
    });

    describe('native ordinary tools', () => {
        const parameters = { type: 'object', properties: { query: { type: 'string' } } };
        async function post(endpoint, body) {
            return fetch(`http://127.0.0.1:${server.address().port}/api/v1${endpoint}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...(endpoint === '/generations' ? { clientRequestId: randomUUID() } : {}), ...body }),
            });
        }
        async function until(read, accepts, description) {
            for (let attempt = 0; attempt < 300; attempt++) {
                const value = read();
                if (accepts(value)) return value;
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            throw Error(`Timed out waiting for ${description}`);
        }
        async function fixture({ stealth = false, fresh = false, gates = {}, target = selection, script, mainPrompt, regex } = {}) {
            const settings = readSettings(directories);
            Object.assign(settings.oai_settings, structuredClone(inputBoundaryPreset), { function_calling: true }, gates);
            if (mainPrompt !== undefined) settings.oai_settings.prompts.find(prompt => prompt.identifier === 'main').content = mainPrompt;
            if (regex) settings.extension_settings.regex = regex;
            if (fresh) {
                settings.oai_settings.prompts.find(prompt => prompt.identifier === 'main').content = 'Main round={{getglobalvar::ordinaryToolRound}}';
                settings.extension_settings.variables = { global: { ordinaryToolRound: 0 } };
            }
            settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
                type: 'script', id: 'ordinary-tools', name: 'Ordinary tools', enabled: true, data: {},
                content: script ?? `let runs = 0;
                const context = SillyTavern.getContext();
                const definition = { name: 'lookup', displayName: 'Lookup', description: 'Look up a query', parameters: ${JSON.stringify(parameters)}, stealth: ${stealth} };
                context.registerFunctionTool({ ...definition,
                    shouldRegister() { console.info('ordinary predicate lookup ' + runs); return ${fresh ? 'runs === 0' : 'true'}; },
                    formatMessage(args) { console.info('ordinary format lookup'); return 'Looking up ' + args.query; },
                    action(args) { runs++; ${fresh ? "replaceVariables({ ordinaryToolRound: runs }, { type: 'global' });" : ''} console.info('ordinary action lookup ' + runs); return JSON.stringify({ found: args.query }); }
                });
                ${fresh ? `context.registerFunctionTool({ name: 'follow_lookup', displayName: 'Follow lookup', description: 'Follow up a query', parameters: ${JSON.stringify(parameters)},
                    shouldRegister() { console.info('ordinary predicate follow ' + runs); return runs === 1; },
                    formatMessage(args) { return 'Following up ' + args.query; },
                    action(args) { runs++; replaceVariables({ ordinaryToolRound: runs }, { type: 'global' }); console.info('ordinary action follow ' + runs); return JSON.stringify({ followed: args.query }); }
                });` : ''}
                eventOn('ordinary-replace', () => {
                    context.registerFunctionTool({ ...definition,
                        shouldRegister() { console.info('ordinary replacement predicate'); return true; },
                        action() { console.info('ordinary replacement action'); return 'Must not execute'; }
                    });
                });
                eventOn('chat_completion_settings_ready', () => console.info('ordinary settings callback'));
                await Promise.resolve();
                replaceVariables({ ready: true }, { type: 'script' });`,
            }] } };
            writeSettings(directories, settings);
            const session = createSession(sourceRequest), mode = readTavernHelperRuntimeMode(session);
            const runtime = await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...target }, sourceRequest);
            // Runtime startup does not await arbitrary user-module top-level awaits.
            await until(() => readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data.ready, Boolean, 'ordinary script ready marker');
            const logs = () => JSON.stringify(readTavernHelperScriptLogs(session, runtime.scripts[0].key));
            return { session, runtime, logs };
        }
        function respond(req, res, { content = 'Reply', name, id = 'ordinary-call', query = 'hello' } = {}) {
            const call = { id, type: 'function', function: { name, arguments: JSON.stringify({ query }) } };
            const packet = { choices: [{ index: 0,
                ...(req.body.stream ? { delta: { content, ...(name ? { tool_calls: [{ index: 0, ...call }] } : {}) } }
                    : { message: { role: 'assistant', content, ...(name ? { tool_calls: [call] } : {}) } }),
                finish_reason: name ? 'tool_calls' : 'stop',
            }] };
            return req.body.stream ? res.type('text/event-stream').end(`data: ${JSON.stringify(packet)}\n\n${terminal}`) : res.json(packet);
        }
        async function admit(runtime, input = {}) {
            const response = await post('/generations', { ...selection, input: 'Question', stream: false, nativeToolRuntimeExecutionId: runtime.executionId, ...input });
            if (response.status !== 202) throw Error(`Ordinary admission failed (${response.status}): ${await response.text()}`);
            expect(response.status).toBe(202);
            return (await response.json()).requestId;
        }
        function current(requestId) { return getGeneration(requestId, 'native-generation-owner', directories); }
        async function approval(requestId, count = 1) {
            const record = await until(() => {
                const record = current(requestId);
                if (['done', 'error', 'cancelled', 'unknown'].includes(record.status)) throw Error(`Generation ended before approval: ${JSON.stringify({ status: record.status, error: record.error })}`);
                return record;
            }, value => value.toolBatches?.length === count && value.toolBatches.at(-1).status === 'awaiting_approval', `ordinary tool batch ${count}`);
            return record.toolBatches.at(-1);
        }
        async function finished(requestId) {
            return until(() => current(requestId), value => ['done', 'error', 'cancelled', 'unknown'].includes(value.status) && !value.workerActive, 'ordinary generation terminal state');
        }
        function execution(runtime, batch) {
            return { runtimeExecutionId: runtime.executionId, expectedRevision: batch.revision, catalogRevision: batch.catalogRevision,
                executionId: `ordinary-execution-${batch.id}`, callId: batch.calls[0].id, attemptId: `ordinary-attempt-${batch.id}` };
        }
        function execute(requestId, batch, body) {
            return post(`/tavern-helper/runtime/generations/${requestId}/tool-batches/${batch.id}/execute`, body);
        }
        function invocations() { return savedChat().filter(row => row.extra?.tool_invocations); }

        test.each([false, true])('native VM tool errors reach approved receipts and provider followups without replay (stream=%s)', async stream => {
            const { runtime, logs } = await fixture({ gates: { stream_openai: stream }, script: `
                let attempts = 0;
                SillyTavern.getContext().registerFunctionTool({ name: 'lookup', description: 'Fail in the script realm', parameters: ${JSON.stringify(parameters)},
                    action() { console.info('VM error attempt ' + ++attempts); throw new TypeError('VM lookup failed'); }
                });
                replaceVariables({ ready: true }, { type: 'script' });` });
            route = (req, res) => respond(req, res, calls === 1 ? { name: 'lookup', content: 'Before failure' } : { content: 'Handled tool error' });
            const requestId = await admit(runtime, { stream }), batch = await approval(requestId), body = execution(runtime, batch);
            expect(logs()).not.toContain('VM error attempt');
            const response = await execute(requestId, batch, body);
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({ executed: true, batch: { calls: [{ result: 'VM lookup failed', isError: true }] } });
            expect(await finished(requestId)).toMatchObject({ status: 'done', committed: true });
            expect(calls).toBe(2);
            expect(bodies[1].messages).toContainEqual({ role: 'tool', tool_call_id: 'ordinary-call', content: 'VM lookup failed' });
            expect(invocations()[0].extra.tool_invocations[0]).toMatchObject({ name: 'lookup', result: 'VM lookup failed', error: true });
            const journal = JSON.parse(fs.readFileSync(path.join(root, 'api-v1-generations', `${requestId}.json`), 'utf8'));
            expect(journal.toolBatches[0].calls[0]).toMatchObject({ result: 'VM lookup failed', isError: true, attemptId: body.attemptId });
            expect((await execute(requestId, batch, body)).status).toBe(409);
            expect(logs().match(/VM error attempt/g)).toHaveLength(1);
        });

        test.each(['generate', 'generateRaw'].flatMap(method => [false, true].map(stream => [method, stream])))('approved transient native %s tools persist local writes and macro effects without publishing history (stream=%s)', async (method, stream) => {
            const { session, runtime } = await fixture({ mainPrompt: 'Local={{getvar::transient}}/{{getvar::macro_effect}}',
                regex: stream ? [{ id: 'tool-cleanup', scriptName: 'Tool cleanup', findRegex: '/Transient reply/g', replaceString: '{{setvar::stream_cleanup::retained}}Transient reply', placement: [2], markdownOnly: false, promptOnly: false }] : undefined,
                script: `
                SillyTavern.getContext().registerFunctionTool({ name: 'lookup', description: 'Transient local writer', parameters: ${JSON.stringify(parameters)},
                    action() {
                        replaceVariables({ transient: 'saved' }, { type: 'chat' });
                        insertOrAssignVariables({ merged: 'kept' }, { type: 'chat' });
                        return substitudeMacros('{{setvar::macro_effect::persisted}}{{getvar::transient}}');
                    }
                });
                eventOn('transient-local-generate', async () => {
                    const result = await ${method}({ user_input: 'Transient question', should_stream: ${stream},
                        ${method === 'generateRaw' ? "ordered_prompts: [{ role: 'system', content: 'Local={{getvar::transient}}/{{getvar::macro_effect}}' }, 'user_input']," : ''}
                    });
                    insertOrAssignVariables({ result }, { type: 'script' });
                });
                replaceVariables({ ready: true }, { type: 'script' });` });
            route = (req, res) => respond(req, res, calls === 1 ? { name: 'lookup' } : { content: 'Transient reply' });
            const pending = emitTavernHelperRuntimeEvent(session, 'transient-local-generate');
            work.push(pending);
            const requestId = await until(() => records()[0]?.requestId, Boolean, 'transient local generation admission');
            const batch = await approval(requestId);
            const response = await execute(requestId, batch, execution(runtime, batch));
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({ batch: { calls: [{ result: 'saved', isError: false }] } });
            await pending;
            expect(await finished(requestId)).toMatchObject({ status: 'done', committed: false });
            expect(savedChat().slice(1)).toEqual(initial.slice(1));
            expect(savedChat()[0].chat_metadata.variables).toEqual({ transient: 'saved', merged: 'kept', macro_effect: 'persisted', ...(stream ? { stream_cleanup: 'retained' } : {}) });
            expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data.result).toBe('Transient reply');
            // Helper followups extend the admitted prompt; they must not rerun macros/WI.
            expect(bodies[1].messages.slice(0, bodies[0].messages.length)).toEqual(bodies[0].messages);
            const freshId = await admit(runtime);
            expect(await finished(freshId)).toMatchObject({ status: 'done' });
            expect(bodies[2].messages).toContainEqual(expect.objectContaining({ role: 'system', content: 'Local=saved/persisted' }));
            expect(savedChat()[0].chat_metadata.variables).toEqual({ transient: 'saved', merged: 'kept', macro_effect: 'persisted', ...(stream ? { stream_cleanup: 'retained' } : {}) });
        });

        test('approved native tools persist chat variables through invocation and final publications into fresh prompts', async () => {
            let releaseFollowup;
            const followup = new Promise(resolve => { releaseFollowup = resolve; });
            const { runtime, logs } = await fixture({ mainPrompt: 'Local={{getvar::approved}}/{{getvar::merged}}', script: `
                const context = SillyTavern.getContext();
                context.registerFunctionTool({ name: 'lookup', description: 'Write local variables', parameters: ${JSON.stringify(parameters)},
                    action: async () => {
                        replaceVariables({ approved: 'first', removed: 'obsolete' }, { type: 'chat' });
                        replaceVariables({ approved: 'saved' }, { type: 'chat' });
                        insertOrAssignVariables({ merged: 'visible' }, { type: 'chat' });
                        const macro = substitudeMacros('{{getvar::approved}}/{{getvar::merged}}');
                        const denied = [];
                        for (const [name, operation] of [
                            ['message', () => replaceVariables({ forbidden: true }, { type: 'message', message_id: 0 })],
                            ['history', () => setChatMessages([{ message_id: 0, message: 'Forbidden rewrite' }])],
                        ]) { try { await operation(); } catch { denied.push(name); } }
                        return JSON.stringify({ macro, denied });
                    }
                });
                replaceVariables({ ready: true }, { type: 'script' });` });
            route = async (req, res) => {
                if (calls === 1) return respond(req, res, { name: 'lookup', content: 'Before local write' });
                if (calls === 2) await followup;
                return respond(req, res, { content: 'Final local reply' });
            };
            const requestId = await admit(runtime), batch = await approval(requestId);
            try {
                const response = await execute(requestId, batch, execution(runtime, batch));
                expect(response.status).toBe(200);
                expect(await response.json()).toMatchObject({ batch: { calls: [{ isError: false, result: '{"macro":"saved/visible","denied":["message","history"]}' }] } });
                await until(() => bodies.length, value => value === 2, 'fresh local-variable followup');
                expect(savedChat()[0].chat_metadata.variables).toEqual({ approved: 'saved', merged: 'visible' });
                expect(invocations()).toHaveLength(1);
                expect(savedChat()[1]).toEqual(initial[1]);
                expect(savedChat().some(row => row.variables?.forbidden || row.mes === 'Forbidden rewrite')).toBe(false);
                expect(bodies[1].messages).toContainEqual(expect.objectContaining({ role: 'system', content: 'Local=saved/visible' }));
            } finally { releaseFollowup(); }
            expect(await finished(requestId)).toMatchObject({ status: 'done', committed: true });
            expect(savedChat()[0].chat_metadata.variables).toEqual({ approved: 'saved', merged: 'visible' });
            expect(savedChat().at(-1)).toMatchObject({ mes: 'Final local reply' });
            const freshId = await admit(runtime);
            expect(await finished(freshId)).toMatchObject({ status: 'done' });
            expect(bodies[2].messages).toContainEqual(expect.objectContaining({ role: 'system', content: 'Local=saved/visible' }));
            expect(logs()).not.toContain('Forbidden rewrite');
        });

        test.each(['returned parent', 'cancelled generation', 'replaced catalog'])('detached native tool callbacks cannot write after %s while the worker is active', async change => {
            let releaseProvider;
            const provider = new Promise(resolve => { releaseProvider = resolve; });
            const { session, runtime } = await fixture({ script: `
                let release, finishParent, detached;
                const gate = new Promise(resolve => { release = resolve; });
                const parentGate = new Promise(resolve => { finishParent = resolve; });
                const attempts = [];
                const context = SillyTavern.getContext();
                const definition = { name: 'lookup', description: 'Detached local writer', parameters: ${JSON.stringify(parameters)} };
                context.registerFunctionTool({ ...definition, action: async () => {
                    insertOrAssignVariables({ approved: 'retained' }, { type: 'chat' });
                    detached = gate.then(async () => {
                        for (const [name, operation] of [
                            ['replace', () => replaceVariables({ forbidden: 'replace' }, { type: 'chat' })],
                            ['merge', () => insertOrAssignVariables({ forbidden: 'merge' }, { type: 'chat' })],
                            ['macro', () => substitudeMacros('{{setvar::forbidden::macro}}')],
                        ]) { try { await operation(); attempts.push(name + ':allowed'); } catch { attempts.push(name + ':denied'); } }
                    });
                    console.info('detached parent entered');
                    ${change === 'returned parent' ? '' : 'await parentGate;'}
                    return 'Parent returned';
                } });
                eventOn('detached-release', async () => { release(); await detached; insertOrAssignVariables({ attempts }, { type: 'script' }); });
                eventOn('detached-finish', () => { finishParent(); });
                eventOn('detached-replace', () => { context.registerFunctionTool({ ...definition, action: () => 'Replacement' }); });
                replaceVariables({ ready: true }, { type: 'script' });` });
            route = async (req, res) => {
                if (calls === 1) return respond(req, res, { name: 'lookup', content: 'Retained before detached callback' });
                await provider;
                return respond(req, res);
            };
            const requestId = await admit(runtime), batch = await approval(requestId);
            const pending = execute(requestId, batch, execution(runtime, batch));
            work.push(pending);
            try {
                await until(() => JSON.stringify(readTavernHelperScriptLogs(session, runtime.scripts[0].key)), value => value.includes('detached parent entered'), 'detached parent barrier');
                if (change === 'returned parent') {
                    expect((await pending).status).toBe(200);
                    await until(() => calls, value => value === 2, 'held followup provider');
                }
                if (change === 'cancelled generation') expect((await post(`/generations/${requestId}/cancel`, {})).status).toBe(202);
                if (change === 'replaced catalog') await emitTavernHelperRuntimeEvent(session, 'detached-replace');
                if (change !== 'cancelled generation') expect(current(requestId).workerActive).toBe(true);
                await emitTavernHelperRuntimeEvent(session, 'detached-release');
                expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data.attempts).toEqual(['replace:denied', 'merge:denied', 'macro:denied']);
                expect(savedChat()[0].chat_metadata.variables).toEqual({ approved: 'retained' });
            } finally {
                await emitTavernHelperRuntimeEvent(session, 'detached-finish');
                releaseProvider();
            }
            expect((await pending).status).toBe(change === 'returned parent' ? 200 : 409);
            if (change === 'replaced catalog') await post(`/generations/${requestId}/cancel`, {});
            await finished(requestId);
            expect(savedChat()[0].chat_metadata.variables).toEqual({ approved: 'retained' });
        });

        test.each(['normal', 'regenerate'].flatMap(type => [false, true].map(stream => [type, stream])))('native ordinary tools publish source rows and refresh predicates per round (%s, stream=%s)', async (type, stream) => {
            if (type === 'regenerate') writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), [initial[0], initial[1], { name: 'User', is_user: true, mes: 'Question' }, { name: 'Aria', is_user: false, mes: 'Replace this reply' }]);
            const { runtime, logs } = await fixture({ fresh: true, gates: { stream_openai: stream } });
            route = (req, res) => respond(req, res, calls === 1 ? { name: 'lookup', content: 'Before lookup' }
                : calls === 2 ? { name: 'follow_lookup', id: 'ordinary-follow', content: 'Before followup' } : { content: 'Final reply' });
            const requestId = await admit(runtime, { type, stream, ...(type === 'regenerate' ? { input: '' } : {}) });
            const batch = await approval(requestId);
            expect(savedChat()).toEqual(expect.arrayContaining([
                expect.objectContaining({ is_user: true, mes: 'Question' }), expect.objectContaining({ is_user: false, mes: 'Before lookup' }),
            ]));
            expect(savedChat().some(row => row.mes === 'Replace this reply')).toBe(false);
            expect(invocations()).toEqual([]);
            expect(current(requestId).committed).toBe(true);
            expect(calls).toBe(1); expect(logs()).not.toContain('ordinary action'); expect(logs()).not.toContain('ordinary format');
            const body = execution(runtime, batch);
            for (const invalid of [{ runtimeExecutionId: randomUUID() }, { expectedRevision: 'stale' }, { catalogRevision: '0'.repeat(64) }, { callId: 'different-call' }, { arguments: '{"query":"tampered"}' }]) {
                expect((await execute(requestId, batch, { ...body, ...invalid })).status).toBeGreaterThanOrEqual(400);
            }
            expect(logs()).not.toContain('ordinary action'); expect(calls).toBe(1);
            const response = await execute(requestId, batch, body);
            expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store');
            expect(await response.json()).toMatchObject({ executed: true, dispatchAuthorized: false, batch: { status: 'completed', calls: [expect.objectContaining({ result: '{"found":"hello"}', isError: false, displayMessage: 'Looking up hello' })] } });
            const next = await approval(requestId, 2);
            expect(bodies[0].tools.map(tool => tool.function.name)).toEqual(['lookup']);
            expect(bodies[1].tools.map(tool => tool.function.name)).toEqual(['follow_lookup']);
            expect(bodies[1].messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'ordinary-call', content: '{"found":"hello"}' }));
            expect(invocations()[0]).toMatchObject({ is_system: true, is_user: false, extra: { isSmallSys: true, tool_invocations: [expect.objectContaining({ id: 'ordinary-call', name: 'lookup', parameters: '{"query":"hello"}', result: '{"found":"hello"}' })] } });
            expect((await execute(requestId, next, execution(runtime, next))).status).toBe(200);
            expect(await finished(requestId)).toMatchObject({ status: 'done', committed: true, text: 'Final reply' });
            expect(calls).toBe(3); expect(bodies.map(body => body.stream)).toEqual([stream, stream, stream]);
            bodies.forEach((body, round) => expect(body.messages).toContainEqual(expect.objectContaining({ role: 'system', content: `Main round=${round}` })));
            expect(bodies[2].tools ?? []).toEqual([]);
            expect(bodies[2].messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'ordinary-follow', content: '{"followed":"hello"}' }));
            expect(savedChat().at(-1)).toMatchObject({ mes: 'Final reply', is_user: false });
            expect(savedChat().filter(row => row.is_user)).toHaveLength(1); expect(invocations()).toHaveLength(2);
            for (const marker of ['lookup 0', 'lookup 1', 'lookup 2', 'follow 0', 'follow 1', 'follow 2']) expect(logs()).toContain('ordinary predicate ' + marker);
            expect(logs().match(/ordinary action lookup/g)).toHaveLength(1); expect(logs().match(/ordinary action follow/g)).toHaveLength(1);
            expect((await execute(requestId, batch, body)).status).toBe(409);
            const journal = JSON.parse(fs.readFileSync(path.join(root, 'api-v1-generations', `${requestId}.json`), 'utf8'));
            expect(journal.toolBatches.map(item => item.calls[0].result)).toEqual(['{"found":"hello"}', '{"followed":"hello"}']);
        }, 15000);

        test.each([false, true])('native ordinary tools stealth stops without followup or invocation row (stream=%s)', async stream => {
            const { runtime, logs } = await fixture({ stealth: true, gates: { stream_openai: stream } });
            route = (req, res) => respond(req, res, { name: 'lookup', content: 'Kept partial reply' });
            const requestId = await admit(runtime, { stream }), batch = await approval(requestId);
            expect(calls).toBe(1); expect(logs()).not.toContain('ordinary action');
            const response = await execute(requestId, batch, execution(runtime, batch));
            expect(response.status).toBe(200);
            expect(await finished(requestId)).toMatchObject({ status: 'done', committed: true, snapshot: { sourceOrdinaryUndefined: true } });
            expect(calls).toBe(1); expect(invocations()).toEqual([]);
            expect(savedChat().at(-1)).toMatchObject({ mes: 'Kept partial reply' });
            expect(savedChat().filter(row => row.is_user)).toHaveLength(1);
            expect(logs().match(/ordinary action lookup/g)).toHaveLength(1); expect(logs().match(/ordinary format lookup/g)).toHaveLength(1);
            expect(current(requestId).toolBatches[0].calls[0]).toMatchObject({ result: '{"found":"hello"}', isError: false, displayMessage: 'Looking up hello' });
        });

        test.each(['cancel', 'stop'])('native ordinary tools retain partial publications when awaiting approval is revoked by %s', async action => {
            const { session, runtime, logs } = await fixture();
            route = (req, res) => respond(req, res, { name: 'lookup', content: 'Already published' });
            const requestId = await admit(runtime), batch = await approval(requestId), before = savedChat();
            expect(before.at(-1)).toMatchObject({ mes: 'Already published' });
            expect(before.filter(row => row.is_user)).toHaveLength(1);
            if (action === 'cancel') expect((await post(`/generations/${requestId}/cancel`, {})).status).toBe(202);
            else await stopTavernHelperRuntime(session);
            expect((await execute(requestId, batch, execution(runtime, batch))).status).toBe(409);
            const record = await finished(requestId);
            expect(['cancelled', 'error']).toContain(record.status); expect(record.committed).toBe(true);
            expect(savedChat()).toEqual(before); expect(invocations()).toEqual([]); expect(calls).toBe(1);
            if (action === 'cancel') expect(logs()).not.toContain('ordinary action');
            else expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data).toEqual({ ready: true });
        });

        test('native ordinary tools reject same-schema registration replacement before executing either action', async () => {
            const { session, runtime, logs } = await fixture();
            route = (req, res) => respond(req, res, { name: 'lookup', content: 'Retained reply' });
            const requestId = await admit(runtime), batch = await approval(requestId), before = savedChat();
            await emitTavernHelperRuntimeEvent(session, 'ordinary-replace');
            expect((await execute(requestId, batch, execution(runtime, batch))).status).toBe(409);
            expect(logs()).not.toContain('ordinary action'); expect(logs()).not.toContain('ordinary replacement action');
            expect(logs()).not.toContain('ordinary replacement predicate');
            expect(calls).toBe(1); expect(savedChat()).toEqual(before);
            await post(`/generations/${requestId}/cancel`, {});
            await finished(requestId);
        });

        test('native ordinary tools retain earlier reply and tool commits after provider followup failure', async () => {
            const { runtime, logs } = await fixture();
            route = (req, res) => calls === 1 ? respond(req, res, { name: 'lookup', content: 'Retained before failure' }) : res.status(502).json({ error: { message: 'Deterministic followup failure' } });
            const requestId = await admit(runtime), batch = await approval(requestId);
            expect((await execute(requestId, batch, execution(runtime, batch))).status).toBe(200);
            expect(await finished(requestId)).toMatchObject({ status: 'error', committed: true });
            expect(calls).toBe(2); expect(logs().match(/ordinary action lookup/g)).toHaveLength(1);
            expect(savedChat()).toContainEqual(expect.objectContaining({ mes: 'Retained before failure' }));
            expect(savedChat().filter(row => row.is_user)).toHaveLength(1);
            expect(invocations()).toEqual([expect.objectContaining({ extra: expect.objectContaining({ tool_invocations: [expect.objectContaining({ result: '{"found":"hello"}' })] }) })]);
            const journal = JSON.parse(fs.readFileSync(path.join(root, 'api-v1-generations', `${requestId}.json`), 'utf8'));
            expect(journal.toolBatches[0].calls[0]).toMatchObject({ result: '{"found":"hello"}', isError: false });
        });

        test.each([{ function_calling: false }, { n: 2 }, { custom_prompt_post_processing: 'merge' }])('native ordinary tools honor disabled source gates without evaluating predicates (%j)', async gates => {
            const { runtime, logs } = await fixture({ gates });
            route = (req, res) => respond(req, res);
            const requestId = await admit(runtime);
            expect(await finished(requestId)).toMatchObject({ status: 'done', committed: true });
            expect(calls).toBe(1); expect(bodies[0].tools ?? []).toEqual([]);
            expect(logs()).not.toContain('ordinary predicate'); expect(logs()).not.toContain('ordinary action');
            expect(current(requestId).toolBatches ?? []).toEqual([]);
        });

        test.each(['uuid', 'selection', 'restarted'])('native ordinary tools reject changed runtime %s before provider dispatch', async change => {
            const { session, runtime, logs } = await fixture();
            writeChat(path.join(directories.chats, 'Aria', 'Other.jsonl'), initial);
            if (change === 'restarted') {
                await stopTavernHelperRuntime(session);
                const next = await startTavernHelperRuntime(session, selection, sourceRequest);
                expect(next.executionId).not.toBe(runtime.executionId);
            }
            const response = await post('/generations', { ...selection, input: 'Must not run', stream: false,
                nativeToolRuntimeExecutionId: change === 'uuid' ? randomUUID() : runtime.executionId, ...(change === 'selection' ? { chatId: 'Other' } : {}) });
            expect(response.status).toBe(409); expect(calls).toBe(0); expect(savedChat()).toEqual(initial);
            expect(records()).toEqual([]); expect(logs()).not.toContain('ordinary predicate'); expect(logs()).not.toContain('ordinary action');
        });

        test.each([
            ['quiet', { type: 'quiet' }], ['continue', { type: 'continue' }],
            ['manual tools', { tools: [{ type: 'function', function: { name: 'manual', parameters: {} } }] }],
            ['raw prompt', { rawPrompt: { ordered_prompts: ['user_input'] } }], ['prompt overrides', { promptOverrides: { char_description: 'Changed' } }],
        ])('native ordinary tools reject incompatible %s profiles without callbacks', async (_label, input) => {
            const { runtime, logs } = await fixture();
            const response = await post('/generations', { ...selection, input: 'Question', nativeToolRuntimeExecutionId: runtime.executionId, ...input });
            expect(response.status).toBe(422); expect(calls).toBe(0); expect(records()).toEqual([]); expect(savedChat()).toEqual(initial);
            expect(logs()).not.toContain('ordinary predicate'); expect(logs()).not.toContain('ordinary action'); expect(logs()).not.toContain('ordinary settings callback');
        });

        test('native ordinary tools reject preview opt-in without callbacks or durable admission', async () => {
            const { runtime, logs } = await fixture();
            const response = await post('/generations/preview', { ...selection, input: 'Question', nativeToolRuntimeExecutionId: runtime.executionId });
            expect(response.status).toBe(422); expect(calls).toBe(0); expect(records()).toEqual([]); expect(savedChat()).toEqual(initial);
            expect(logs()).not.toContain('ordinary predicate'); expect(logs()).not.toContain('ordinary action'); expect(logs()).not.toContain('ordinary settings callback');
        });

        test.each(['preview', 'generations'])('native ordinary tools reject character-owner group %s without callbacks or admission', async operation => {
            const { runtime, logs } = await fixture();
            groupFixture(true);
            const response = await post(`/groups/team/chats/shared/${operation}`, { characterId: 'Aria', input: 'Question', nativeToolRuntimeExecutionId: runtime.executionId });
            expect(response.status).toBe(operation === 'preview' ? 422 : 409); expect(calls).toBe(0); expect(records()).toEqual([]); expect(savedChat()).toEqual(initial);
            expect(logs()).not.toContain('ordinary predicate'); expect(logs()).not.toContain('ordinary action');
        });

        async function groupToolsFixture({ generationMode = 1, withBooks = false, ...options } = {}, members = ['Aria.png', 'Bea.png']) {
            const { selected, file, group } = groupFixture(true);
            const card = name => writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({
                name, description: name + ' card', ...(withBooks ? { extensions: { world: 'Bea primary' } } : {}),
            }));
            if (withBooks) {
                for (const name of ['Bea primary', 'Bea extra']) fs.writeFileSync(path.join(directories.worlds, name + '.json'), JSON.stringify({ entries: {} }));
                const settings = readSettings(directories);
                settings.world_info_settings = { world_info: { globalSelect: [], charLore: [{ name: 'Bea', extraBooks: ['Bea extra'] }] } };
                writeSettings(directories, settings);
            }
            fs.writeFileSync(path.join(directories.characters, 'Bea.png'), card('Bea'));
            Object.assign(group, { members, disabled_members: [], generation_mode: generationMode });
            const groupFile = path.join(directories.groups, 'team.json');
            fs.writeFileSync(groupFile, JSON.stringify(group));
            const owner = await fixture({ target: selected, ...options });
            const clientRequestId = randomUUID();
            const submit = (fields = {}, id = 'team') => post('/groups/' + id + '/chats/shared/generations', {
                clientRequestId, input: 'Group question', nativeToolRuntimeExecutionId: owner.runtime.executionId, ...fields,
            });
            async function start(fields) {
                const response = await submit(fields);
                if (response.status !== 202) throw Error('Group admission failed: ' + await response.text());
                return (await response.json()).requestId;
            }
            return { ...owner, submit, start, file, rows: () => readChat(file), groupFile, group, card };
        }

        test.each([true, false])('native ordinary group tools use the drafted member for history, World Info and regex with grant=%s', async granted => {
            const { runtime, start, logs } = await groupToolsFixture({ generationMode: 0, withBooks: true, script: `
                const ctx = SillyTavern.getContext();
                let scanning = false;
                eventOn('worldinfo_entries_loaded', () => {
                    if (scanning) console.info('scan speaker|' + ctx.name2);
                });
                ctx.registerFunctionTool({ name: 'lookup', description: 'Read speaker resources', parameters: ${JSON.stringify(parameters)},
                    async action() {
                        const brief = await getChatHistoryBrief('current');
                        const detail = await getChatHistoryDetail([{ file_name: 'solo.jsonl', ch_name: 'current' }]);
                        console.info(['history', brief?.[0]?.avatar_url, detail['solo.jsonl']?.[0]?.mes].join('|'));
                        scanning = true;
                        const info = await ctx.getWorldInfoPrompt(['needle'], 4096, true);
                        scanning = false;
                        console.info(['books', info.worldInfoString.includes('Primary Bea'), info.worldInfoString.includes('Extra Bea')].join('|'));
                        const ids = option => getTavernRegexes(option).map(rule => rule.id).join(',');
                        const formatted = await formatAsTavernRegexedString('needle/{{char}}/{{description}}', 'ai_output', 'display');
                        console.info(['rules', ids({ type: 'character' }), ids({ scope: 'character' }), ids({ type: 'character', name: 'Aria.png' }),
                            isCharacterTavernRegexesEnabled(), formatted].join('|'));
                        const state = await triggerSlashWithResult('/regex-state Speaker');
                        let named;
                        try { named = await triggerSlashWithResult('/regex name=Speaker needle'); }
                        catch (error) { named = String(error).includes('not authorized') ? 'denied' : String(error); }
                        console.info(['named', state, named].join('|'));
                        return 'ok';
                    }
                });
                replaceVariables({ ready: true }, { type: 'script' });` }, ['Bea.png']);
            const base = fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png'));
            const rule = { id: 'bea-rule', scriptName: 'Speaker', findRegex: '/needle/g', replaceString: 'matched', placement: [2], markdownOnly: true };
            fs.writeFileSync(path.join(directories.characters, 'Bea.png'), writePng(base, JSON.stringify({ name: 'Bea', description: 'Bea card', extensions: { world: 'Bea primary', regex_scripts: [rule] } })));
            // Both idle fallbacks (first for grants, last for rules) must differ from the drafted member.
            fs.writeFileSync(path.join(directories.characters, 'Zed.png'), writePng(base, JSON.stringify({ name: 'Zed' })));
            const settings = readSettings(directories);
            settings.extension_settings.character_allowed_regex = granted ? ['Bea.png'] : ['Aria.png'];
            writeSettings(directories, settings);
            for (const [book, content] of [['Bea primary', 'Primary Bea'], ['Bea extra', 'Extra Bea']]) {
                fs.writeFileSync(path.join(directories.worlds, book + '.json'), JSON.stringify({ entries: {
                    0: { uid: 0, content, key: ['needle'], keysecondary: [], position: 0, order: 100 },
                } }));
            }
            fs.mkdirSync(path.join(directories.chats, 'Bea'), { recursive: true });
            writeChat(path.join(directories.chats, 'Bea', 'solo.jsonl'), [{ chat_metadata: {} }, { name: 'Bea', mes: 'Private chat' }]);
            route = (req, res) => respond(req, res, calls === 1 ? { content: 'Checking', name: 'lookup' } : { content: 'Done' });
            const id = await start(), batch = await approval(id);
            const response = await execute(id, batch, execution(runtime, batch));
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({ batch: { calls: [{ result: 'ok', isError: false }] } });
            expect((await finished(id)).status).toBe('done');
            expect(logs()).toContain('history|Bea.png|Private chat');
            expect(logs()).toContain('scan speaker|Bea');
            expect(logs()).toContain('books|true|true');
            expect(logs()).toContain('rules|bea-rule|bea-rule||' + granted + '|' + (granted ? 'matched' : 'needle') + '/Bea/Bea card');
            expect(logs()).toContain('named|true|' + (granted ? 'matched' : 'denied'));
        }, 15000);

        test.each(['complete', 'cancel'])('native ordinary group tools expose the drafted speaker only in the member and approval chains (%s)', async outcome => {
            // SWAP isolates member fields; APPEND would concatenate both card descriptions.
            const { runtime, session, logs, start } = await groupToolsFixture({ generationMode: 0, withBooks: true, script: `
                const ctx = SillyTavern.getContext();
                function inspect(label) {
                    const at = ctx.characterId;
                    console.info([label, ctx.groupId, ctx.chatId, at ?? '-', ctx.name2 || '-', getCurrentCharacterName() ?? '-',
                        getCurrentCharacterId() ?? '-', RawCharacter.findIndex('current'), getCharData()?.name ?? '-',
                        ctx.getCharacterCardFields().description || '-', substitudeMacros('{{char}}') || '-'].join('|'));
                    console.info('speaker-origin:' + label + '|' + ctx.getCharacterSource() + '|' + ctx.getCharacterSource(getCharacterIds().indexOf('Bea.png')));
                }
                eventOn('group_member_drafted', index => inspect('draft' + index));
                eventOn('group_wrapper_finished', () => inspect('finish'));
                eventOn('probe-idle', () => inspect('idle'));
                ctx.registerFunctionTool({ name: 'lookup', description: 'Read the drafted speaker', parameters: ${JSON.stringify(parameters)},
                    async shouldRegister() { await Promise.resolve(); inspect('predicate'); return true; },
                    formatMessage() { inspect('format'); return 'Inspecting'; },
                    async action() {
                        await Promise.resolve(); inspect('action');
                        const item = await getCharacter('current'), books = getCharWorldbookNames();
                        console.info(['speaker-books', item.avatar, item.description, item.worldbook, books.primary, books.additional.join(','),
                            getCharLorebooks().primary, getCurrentCharPrimaryLorebook(), getCharAvatarPath(), (await getCharacter('Aria.png')).avatar].join('|'));
                        let touched = false;
                        try { await updateCharacterWith('current', value => { touched = true; return value; }); } catch {}
                        console.info('speaker-write:' + touched);
                        return ctx.name2;
                    }
                });
                replaceVariables({ ready: true }, { type: 'script' });` }, ['Bea.png', 'Aria.png']);
            const beaFile = path.join(directories.characters, 'Bea.png');
            fs.writeFileSync(beaFile, writePng(fs.readFileSync(beaFile), JSON.stringify({ name: 'Bea', description: 'Bea card', extensions: { world: 'Bea primary', source_url: '  raw://Bea  ' } })));
            route = (req, res) => respond(req, res, calls === 1 ? { content: 'Looking', name: 'lookup' } : { content: 'Answer ' + calls });
            const id = await start(), batch = await approval(id);
            const idle = '|team|shared|-|-|-|-|-1|-|-|-';
            const bea = '|team|shared|1|Bea|Bea|Bea.png|1|Bea|Bea card|Bea';
            expect(logs()).toContain('draft1' + bea); expect(logs()).toContain('predicate' + bea);
            for (const label of ['draft1', 'predicate']) expect(logs()).toContain('speaker-origin:' + label + '|  raw://Bea  |  raw://Bea  ');
            await emitTavernHelperRuntimeEvent(session, 'probe-idle');
            expect(logs()).toContain('idle' + idle);
            if (outcome === 'cancel') {
                expect((await post('/generations/' + id + '/cancel', {})).status).toBe(202);
                expect((await finished(id)).status).toBe('cancelled');
                expect((await execute(id, batch, execution(runtime, batch))).status).toBe(409);
                expect(logs()).not.toContain('action' + bea);
                expect(logs().match(/speaker-origin:finish\|/g)).toHaveLength(1);
            } else {
                expect((await execute(id, batch, execution(runtime, batch))).status).toBe(200);
                expect((await finished(id)).status).toBe('done');
                expect(logs()).toContain('format' + bea); expect(logs()).toContain('action' + bea);
                for (const label of ['format', 'action']) expect(logs()).toContain('speaker-origin:' + label + '|  raw://Bea  |  raw://Bea  ');
                for (const label of ['draft0', 'finish']) expect(logs()).toContain('speaker-origin:' + label + '||  raw://Bea  ');
                expect(logs()).toContain('speaker-books|Bea.png|Bea card|Bea primary|Bea primary|Bea extra|Bea primary|Bea primary|/characters/Bea.png|Aria.png');
                expect(logs()).toContain('speaker-write:false');
                expect(logs()).toContain('draft0|team|shared|0|Aria|Aria|Aria.png|0|Aria|Guide|Aria');
                expect(logs()).toContain('finish' + idle);
            }
            await emitTavernHelperRuntimeEvent(session, 'probe-idle');
            expect(logs().split('idle' + idle)).toHaveLength(3);
            expect(logs().split('speaker-origin:idle||  raw://Bea  ')).toHaveLength(3);
        });

        test.each([false, true])('native ordinary group tools use fresh approvals per member, without replay (stream=%s)', async stream => {
            const { runtime, logs, start, submit, rows } = await groupToolsFixture({ withBooks: true, gates: { stream_openai: stream } });
            for (const book of ['Bea primary', 'Bea extra']) {
                fs.writeFileSync(path.join(directories.worlds, book + '.json'), JSON.stringify({ entries: {
                    0: { uid: 0, content: book + ' lore', constant: true, key: [], keysecondary: [], position: 0, order: 100 },
                } }));
            }
            route = (req, res) => respond(req, res, calls % 2 ? { name: 'lookup', id: 'call-' + calls, content: 'Checking ' + calls } : { content: 'Answer ' + calls });
            const id = await start(), first = await approval(id);
            expect(logs()).not.toContain('ordinary action');
            expect(rows().at(-1)).toMatchObject({ original_avatar: 'Aria.png', mes: 'Checking 1' });
            expect(await (await submit()).json()).toMatchObject({ idempotent: true, requestId: id });
            expect((await execute(id, first, execution(runtime, first))).status).toBe(200);
            const second = await approval(id, 2);
            expect(calls).toBe(3);
            expect(current(id).groupProgress.completed).toEqual([{ member: 'Aria.png', messageIndex: 5 }]);
            expect(rows().at(-1)).toMatchObject({ original_avatar: 'Bea.png', mes: 'Checking 3' });
            expect(bodies[1].messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'call-1' }));
            expect(JSON.stringify(bodies[2].messages)).toContain('Answer 2');
            expect((await execute(id, second, execution(runtime, first))).status).toBeGreaterThanOrEqual(400);
            expect(logs().match(/ordinary action lookup/g)).toHaveLength(1);
            expect((await execute(id, second, execution(runtime, second))).status).toBe(200);
            const record = await finished(id);
            expect(record).toMatchObject({ status: 'done', targetKind: 'group', committed: true, text: 'Answer 4', providerCallCount: 4,
                groupProgress: { completed: [{ member: 'Aria.png', messageIndex: 5 }, { member: 'Bea.png', messageIndex: 8 }] } });
            expect(bodies.map(body => body.stream)).toEqual([stream, stream, stream, stream]);
            for (const [index, body] of bodies.entries()) {
                const prompt = JSON.stringify(body.messages);
                for (const content of ['Bea primary lore', 'Bea extra lore']) {
                    if (index < 2) expect(prompt).not.toContain(content);
                    else expect(prompt).toContain(content);
                }
            }
            expect(rows().filter(row => row.is_user).map(row => row.mes)).toEqual(['Group question']);
            expect(rows().filter(row => row.extra?.tool_invocations).map(row => row.extra.tool_invocations[0].id)).toEqual(['call-1', 'call-3']);
            expect(rows().slice(3).filter(row => !row.is_system).map(row => [row.original_avatar, row.extra.gen_id])).toEqual(
                ['Aria.png', 'Aria.png', 'Bea.png', 'Bea.png'].map(avatar => [avatar, record.groupProgress.generationId]));
            expect(await start()).toBe(id); expect(calls).toBe(4); expect(logs().match(/ordinary action lookup/g)).toHaveLength(2);
            expect(savedChat()).toEqual(initial);
        });

        test.each(['', 'Calling silently'])('native ordinary group tools stealth only ends one member (%p)', async content => {
            const { runtime, start, rows } = await groupToolsFixture({ stealth: true });
            route = (req, res) => respond(req, res, calls === 1 ? { content, name: 'lookup' } : { content: 'Next speaker' });
            const id = await start(), batch = await approval(id);
            expect((await execute(id, batch, execution(runtime, batch))).status).toBe(200);
            const record = await finished(id);
            expect(record).toMatchObject({ status: 'done', committed: true, text: 'Next speaker' });
            expect(record.groupProgress.sourceSkippedMembers).toEqual(content ? [] : ['Aria.png']);
            expect(record.groupProgress.completed.map(item => item.member)).toEqual(content ? ['Aria.png', 'Bea.png'] : ['Bea.png']);
            expect(rows().at(-1)).toMatchObject({ mes: 'Next speaker', original_avatar: 'Bea.png' });
            expect(rows().some(row => row.extra?.tool_invocations)).toBe(false);
            expect(rows().filter(row => row.is_user)).toHaveLength(1); expect(calls).toBe(2);
        });

        test('native ordinary group tools retain approved variable writes and prompt effects across publications', async () => {
            const { runtime, start, rows } = await groupToolsFixture({
                mainPrompt: 'Round={{incvar::round}} approved={{getvar::approved}}',
                script: `SillyTavern.getContext().registerFunctionTool({ name: 'lookup', description: 'Save local variables', parameters: ${JSON.stringify(parameters)},
                    action() {
                        insertOrAssignVariables({ approved: 'saved' }, { type: 'chat' });
                        return substitudeMacros('{{setvar::member::Bea}}{{getvar::approved}}');
                    }
                });
                replaceVariables({ ready: true }, { type: 'script' });`,
            }, ['Bea.png']);
            route = (req, res) => respond(req, res, calls === 1 ? { content: 'Checking', name: 'lookup' } : { content: 'Done' });
            const id = await start(), batch = await approval(id);
            const response = await execute(id, batch, execution(runtime, batch));
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({ batch: { calls: [{ result: 'saved', isError: false }] } });
            expect(await finished(id)).toMatchObject({ status: 'done', committed: true });
            expect(bodies[1].messages).toContainEqual(expect.objectContaining({ content: 'Round=2 approved=saved' }));
            expect(rows()[0]).toMatchObject({ future: 'header', chat_metadata: { keep: true, variables: { retained: 'yes', approved: 'saved', member: 'Bea' } } });
        });

        test.each(['stop', 'group', 'card', 'rows', 'metadata', 'opaque header', 'bytes'])('native ordinary group tools fence %s changes while waiting for approval', async change => {
            const { runtime, session, logs, start, rows, file, group, groupFile, card } = await groupToolsFixture();
            route = (req, res) => respond(req, res, { content: 'Already committed', name: 'lookup' });
            const id = await start(), batch = await approval(id);
            if (change === 'stop') await stopTavernHelperRuntime(session);
            if (change === 'group') fs.writeFileSync(groupFile, JSON.stringify({ ...group, members: ['Bea.png'] }));
            if (change === 'card') fs.writeFileSync(path.join(directories.characters, 'Bea.png'), card('Changed'));
            if (change === 'rows') writeChat(file, [...rows(), { is_user: true, mes: 'External edit' }]);
            if (change === 'metadata' || change === 'opaque header') {
                const edited = rows();
                if (change === 'metadata') edited[0].chat_metadata.variables.retained = 'external';
                else edited[0].future = 'external';
                writeChat(file, edited);
            }
            if (change === 'bytes') fs.appendFileSync(file, '\n');
            const originalBytes = fs.readFileSync(file);
            const saved = rows();
            expect((await execute(id, batch, execution(runtime, batch))).status).toBe(409);
            if (change !== 'stop') {
                expect(logs()).not.toContain('ordinary action');
                expect((await post('/generations/' + id + '/cancel', {})).status).toBe(202);
            }
            expect(await finished(id)).toMatchObject({ status: 'cancelled', committed: true });
            expect(fs.readFileSync(file)).toEqual(originalBytes);
            expect(rows()).toEqual(saved); expect(calls).toBe(1);
        });

        test.each(['cancel', 'followup', 'stealth'])('native ordinary group tools regenerate preserves old batch until first replacement (%s)', async outcome => {
            const { runtime, start, rows } = await groupToolsFixture({ stealth: outcome === 'stealth' }, ['Aria.png']);
            const before = rows();
            route = (req, res) => respond(req, res, calls === 1 ? { content: '', name: 'lookup' } : { content: 'Replacement' });
            const id = await start({ type: 'regenerate' }), batch = await approval(id);
            expect(rows()).toEqual(before); expect(current(id).committed).toBe(false);
            if (outcome === 'cancel') expect((await post('/generations/' + id + '/cancel', {})).status).toBe(202);
            else expect((await execute(id, batch, execution(runtime, batch))).status).toBe(200);
            const record = await finished(id);
            expect(record.status).toBe(outcome === 'cancel' ? 'cancelled' : 'done');
            if (outcome === 'followup') {
                expect(rows().at(-1)).toMatchObject({ mes: 'Replacement', original_avatar: 'Aria.png' });
                expect(rows().some(row => row.mes === 'Group history' || row.is_user)).toBe(false);
                expect(rows()[1].extra.tool_invocations[0].name).toBe('lookup');
                expect(record.committed).toBe(true);
            } else {
                expect(rows()).toEqual(before); expect(record.committed).toBe(false); expect(calls).toBe(1);
            }
        });

        test('native ordinary group tools do not transfer to a shared chat alias, character, preview or unsupported profile', async () => {
            const { runtime, submit, logs } = await groupToolsFixture();
            expect((await submit({}, 'other')).status).toBe(409);
            expect((await post('/generations', { ...selection, nativeToolRuntimeExecutionId: runtime.executionId })).status).toBe(409);
            expect((await post('/groups/team/chats/shared/preview', { characterId: 'Aria', nativeToolRuntimeExecutionId: runtime.executionId })).status).toBe(422);
            for (const fields of [{ type: 'continue' }, { rawPrompt: { ordered_prompts: ['user_input'] } }, { tools: [{ type: 'function', function: { name: 'manual', parameters: {} } }] }]) {
                expect((await submit(fields)).status).toBe(422);
            }
            expect(calls).toBe(0); expect(records()).toEqual([]); expect(logs()).not.toContain('ordinary predicate');
        });

        test('native ordinary group tools empty activation consumes input once without any proposal', async () => {
            const { start, logs, rows } = await groupToolsFixture({}, ['missing.png']);
            expect(await finished(await start())).toMatchObject({ status: 'done', committed: true });
            expect(rows().filter(row => row.is_user).map(row => row.mes)).toEqual(['Group question']);
            expect(calls).toBe(0); expect(logs()).not.toContain('ordinary predicate');
        });

        test('native ordinary tools duplicate caller keys neither reevaluate predicates nor dispatch again', async () => {
            const { runtime, logs } = await fixture();
            route = (req, res) => respond(req, res, calls === 1 ? { name: 'lookup', content: 'Before approval' } : { content: 'Final reply' });
            const input = { clientRequestId: 'ordinary-durable-key' }, requestId = await admit(runtime, input), batch = await approval(requestId);
            const before = logs();
            const duplicate = await post('/generations', { ...selection, input: 'Question', stream: false, nativeToolRuntimeExecutionId: runtime.executionId, ...input });
            expect(duplicate.status).toBe(202); expect(await duplicate.json()).toMatchObject({ requestId, idempotent: true });
            expect(logs()).toBe(before); expect(calls).toBe(1); expect(records()).toHaveLength(1);
            expect((await execute(requestId, batch, execution(runtime, batch))).status).toBe(200);
            await finished(requestId);
            const completed = logs();
            expect(await admit(runtime, input)).toBe(requestId);
            expect(logs()).toBe(completed); expect(calls).toBe(2); expect(records()).toHaveLength(1);
            expect(getGenerationByClient(input.clientRequestId, 'native-generation-owner', directories)).toMatchObject({ requestId, status: 'done', committed: true });
            expect(logs().match(/ordinary action lookup/g)).toHaveLength(1);
        });

        test('native ordinary tools stop registering after five explicitly executed rounds', async () => {
            const { runtime, logs } = await fixture();
            route = (req, res) => respond(req, res, calls <= 5 ? { name: 'lookup', id: `ordinary-call-${calls}`, content: `Round ${calls}` } : { content: 'After five tools' });
            const requestId = await admit(runtime);
            for (let round = 1; round <= 5; round++) {
                const batch = await approval(requestId, round);
                expect(calls).toBe(round);
                expect((logs().match(/ordinary action lookup/g) ?? []).length).toBe(round - 1);
                expect((await execute(requestId, batch, execution(runtime, batch))).status).toBe(200);
            }
            expect(await finished(requestId)).toMatchObject({ status: 'done', committed: true, text: 'After five tools' });
            expect(calls).toBe(6); expect(bodies[5].tools ?? []).toEqual([]);
            expect(logs().match(/ordinary predicate lookup/g)).toHaveLength(5); expect(logs().match(/ordinary action lookup/g)).toHaveLength(5);
            expect(current(requestId).toolBatches).toHaveLength(5); expect(invocations()).toHaveLength(5);
            expect(savedChat().filter(row => row.is_user)).toHaveLength(1); expect(savedChat().at(-1).mes).toBe('After five tools');
        }, 15000);

        test('native ordinary tools remain inactive without the explicit opt-in field', async () => {
            const { logs } = await fixture();
            route = (req, res) => respond(req, res);
            const response = await post('/generations', { ...selection, input: 'Ordinary without tools', stream: false });
            expect(response.status).toBe(202);
            const { requestId } = await response.json();
            expect(await finished(requestId)).toMatchObject({ status: 'done', committed: true });
            expect(calls).toBe(1); expect(bodies[0].tools ?? []).toEqual([]);
            expect(logs()).not.toContain('ordinary predicate'); expect(logs()).not.toContain('ordinary action');
            expect(current(requestId).toolBatches ?? []).toEqual([]);
        });

        test.each([null, '', 'not-a-uuid', 42])('native ordinary tools require a runtime UUID rather than %p', async nativeToolRuntimeExecutionId => {
            const { logs } = await fixture();
            const response = await post('/generations', { ...selection, input: 'Question', nativeToolRuntimeExecutionId });
            expect(response.status).toBe(400); expect(calls).toBe(0); expect(records()).toEqual([]); expect(savedChat()).toEqual(initial);
            expect(logs()).not.toContain('ordinary predicate'); expect(logs()).not.toContain('ordinary action');
        });
    });
    test.each(['disabled', 'manual'])('native VM registration does not replace %s tool policy', async modeName => {
        const settings = readSettings(directories);
        settings.oai_settings.function_calling = modeName === 'manual';
        const manual = [{ type: 'function', function: { name: 'manual_tool', parameters: { type: 'object' } } }];
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'no-native-dispatch', name: 'No native dispatch', enabled: true, data: {},
            content: `SillyTavern.getContext().registerFunctionTool({ name: 'registered_tool', description: 'Registered', parameters: { type: 'object' },
                shouldRegister() { throw Error('This registry must not be evaluated'); }, action() { throw Error('This action must not run'); } });
            eventOn('policy-generate', async () => { replaceVariables({ result: await generate({ user_input: 'Question', ${modeName === 'manual' ? `tools: ${JSON.stringify(manual)},` : ''} }) }, { type: 'script' }); });`,
        }] } };
        writeSettings(directories, settings);
        if (modeName === 'manual') route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: null, tool_calls: [{ id: 'manual-call', type: 'function', function: { name: 'manual_tool', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
        else route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
        const session = createSession(sourceRequest), mode = readTavernHelperRuntimeMode(session);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selection }, sourceRequest);
        await emitTavernHelperRuntimeEvent(session, 'policy-generate');
        const result = readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data.result;
        expect(calls).toBe(1);
        if (modeName === 'manual') {
            expect(bodies[0].tools).toEqual(manual);
            expect(result).toMatchObject({ content: '', tool_calls: [expect.objectContaining({ function: { name: 'manual_tool', arguments: '{}' } })] });
        } else { expect(bodies[0]).not.toHaveProperty('tools'); expect(result).toBe('Reply'); }
        expect(records()[0]).toMatchObject({ status: 'done', committed: false });
        expect(savedChat()).toEqual(initial);
    });

    test.each(['generate', 'generateRaw'].flatMap(method => [false, true].map(should_stream => [method, should_stream])))('%s executes opted-in client tools through durable claims (stream=%s)', async (method, should_stream) => {
        const bridge = owner();
        const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { query: { type: 'string' } } } } }];
        const call = { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ query: 'hello' }) } };
        route = (_req, res) => {
            if (calls === 1) {
                const packet = { choices: [{ index: 0, ...(should_stream ? { delta: { tool_calls: [{ index: 0, ...call }] } } : { message: { content: null, tool_calls: [call] } }), finish_reason: 'tool_calls' }] };
                return should_stream ? res.type('text/event-stream').end(`data: ${JSON.stringify(packet)}\n\n${terminal}`) : res.json(packet);
            }
            return should_stream ? res.type('text/event-stream').end(token('Reply') + terminal) : res.json({ choices: [{ message: { content: 'Reply' }, finish_reason: 'stop' }] });
        };
        const api = { generate: bridge.api[method].bind(bridge.api) };
        const generation = start(api, { user_input: 'Question', tools, tool_choice: 'required', client_tool_execution: true, should_stream, ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'user', content: 'Raw question' }] } : {}) });
        let record;
        for (let attempt = 0; attempt < 200; attempt++) {
            const admitted = records()[0];
            if (admitted) {
                record = getGeneration(admitted.requestId, 'native-generation-owner', directories);
                if (record.toolBatches?.length) break;
            }
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        expect(record?.toolBatches).toHaveLength(1);
        const batch = record.toolBatches[0];
        const claim = { expectedRevision: batch.revision, executionId: 'helper-exec', catalogRevision: batch.catalogRevision };
        expect(claimClientToolBatch(record, batch.id, claim)).toMatchObject({ batchAuthorized: true, dispatchAuthorized: false, batch: { status: 'executing' } });
        const callClaim = { ...claim, callId: batch.calls[0].id, attemptId: 'helper-attempt' };
        expect(claimClientToolCall(record, batch.id, callClaim)).toMatchObject({ dispatchAuthorized: true, batch: { status: 'executing' } });
        expect(submitClientToolCallResult(record, batch.id, { ...callClaim, result: 'Found', isError: false })).toMatchObject({ batch: { status: 'completed' } });
        await expect(generation).resolves.toBe('Reply');
        expect(calls).toBe(2);
        expect(bodies.map(body => body.tool_choice)).toEqual(['required', 'auto']);
        expect(getGeneration(record.requestId, 'native-generation-owner', directories)).toMatchObject({ status: 'done', committed: false, toolBatches: [expect.objectContaining({ status: 'completed' })] });
        expect(savedChat()).toEqual(initial);
    });

    test('accepts rendered source ToolManager projections as detached generation tool schemas', async () => {
        const bridge = owner(), registry = createNativeFunctionToolRegistry();
        const action = jest.fn(() => 'must not run');
        registry.register({ name: 'lookup', description: 'Look up a record', parameters: { type: 'object', properties: { query: { type: 'string' } } }, action });
        const request = {};
        await registry.registerFunctionToolsOpenAI(request);
        expect(String(request.tools[0])).toContain('<b>lookup</b>');
        route = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Done' }, finish_reason: 'stop' }] });
        await expect(start(bridge.api, { user_input: 'Question', tools: request.tools })).resolves.toBe('Done');
        expect(bodies[0].tools).toEqual([{ type: 'function', function: { name: 'lookup', description: 'Look up a record', parameters: { type: 'object', properties: { query: { type: 'string' } } } } }]);
        expect(action).not.toHaveBeenCalled();
    });

    test('validates tool and structured-output options before durable admission', async () => {
        const bridge = owner();
        const configs = [
            { tools: [{ type: 'function', function: { name: 'duplicate' } }, { type: 'function', function: { name: 'duplicate' } }] },
            { tools: [{ type: 'function', function: { name: 'lookup' } }], tool_choice: { type: 'function', function: { name: 'missing' } } },
            { json_schema: { name: 'answer', value: [] } },
            { json_schema: { name: 'bad name', value: { type: 'object' } } },
            { client_tool_execution: true },
            { client_tool_execution: true, tools: [{ type: 'function', function: { name: 'lookup' } }] },
            { client_tool_execution: 'yes', tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] },
            { tool_metadata: {} },
            { tools: [{ type: 'function', function: { name: 'lookup', parameters: {} } }], tool_metadata: { lookup: { displayName: 'Lookup', stealth: false } } },
            ...[{}, { missing: { displayName: 'Lookup', stealth: false } }, { lookup: { displayName: '', stealth: false } }, { lookup: { displayName: 'Lookup', stealth: 'yes' } }].map(tool_metadata => ({ client_tool_execution: true, tools: [{ type: 'function', function: { name: 'lookup', parameters: {} } }], tool_metadata })),
        ];
        for (const config of configs) await expect(start(bridge.api, { user_input: 'Question', ...config })).rejects.toMatchObject({ code: 'validation' });
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
    });

    test.each(['generate', 'generateRaw'])('%s supports isolated per-call provider connections', async method => {
        const requests = [];
        const alternate = express();
        alternate.use(express.json());
        alternate.post('/alternate/chat/completions', (req, res) => {
            requests.push({ authorization: req.headers.authorization, body: req.body });
            res.type('text/event-stream').end(token('Alternate') + terminal);
        });
        const listener = await new Promise(resolve => { const value = alternate.listen(0, '127.0.0.1', () => resolve(value)); });
        const bridge = owner();
        try {
            for (const key of ['per-call-key', undefined]) {
                const custom_api = { source: 'custom', apiurl: `http://127.0.0.1:${listener.address().port}/alternate`, ...(key ? { key } : {}) };
                const config = method === 'generate' ? { user_input: 'Question', custom_api } : { ordered_prompts: [{ role: 'user', content: 'Raw' }], custom_api };
                await expect(bridge.api[method](config)).resolves.toBe('Alternate');
            }
            expect(requests.map(request => request.authorization)).toEqual(['Bearer per-call-key', undefined]);
            expect(JSON.stringify(requests)).not.toContain(secret);
            expect(calls).toBe(0);
            expect(records()).toHaveLength(2);
            expect(records().every(record => record.status === 'done')).toBe(true);
        } finally {
            listener.closeAllConnections();
            await new Promise(resolve => listener.close(resolve));
        }
    });


    test('construction does not touch an owner before registration, and model reads recheck disposal', async () => {
        let registered = false;
        const entered = deferred(), release = deferred();
        const bridge = createNativeGenerationApi({
            session() { if (!registered) throw new Error('Not registered'); return createSession(sourceRequest); },
            selection: () => selection,
            assertActive() { if (!registered) throw new Error('Not registered'); },
            async emit() {}, diagnostic() {},
        }, sourceRequest, substituteMacros);
        bridges.push(bridge);
        registered = true;
        modelRoute = (_req, res) => { entered.resolve(); void release.promise.then(() => res.json({ data: [{ id: 'late-model' }] })); };
        const result = bridge.api.getModelList();
        work.push(result); void result.catch(() => {});
        await entered.promise;
        bridge.dispose();
        release.resolve();
        await expect(result).rejects.toMatchObject({ code: 'conflict' });
        expect(models).toBe(1);
        expect(calls).toBe(0);
    });

    test.each(['generate', 'generateRaw'])('%s selects the named proxy without exposing its key or inheriting another credential', async method => {
        const observed = [];
        const app = express();
        app.post('/v1/chat/completions', (req, res) => {
            observed.push(req.headers.authorization);
            res.type('text/event-stream').end(token('Proxy reply') + terminal);
        });
        const proxy = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
        try {
            const bridge = owner();
            const session = createSession(sourceRequest);
            const settings = readSettings(directories);
            let catalog = await mutateProxyPreset(session, 'relay', {
                expectedRevision: readProxyPresets(session).revision, name: 'Relay', url: `http://127.0.0.1:${proxy.address().port}/v1`,
            }, 'save');
            expect(bridge.api.getProxyPresetNames()).toEqual(['Relay']);
            for (const key of [undefined, 'private-relay-call-key']) {
                if (key) catalog = await mutateProxyPreset(session, 'relay', { expectedRevision: catalog.revision, key }, 'setKey');
                const custom_api = { proxy_preset: ' Relay ', apiurl: 'http://127.0.0.1:1/not-used', key: 'ignored-explicit-key' };
                await expect(bridge.api[method]({ user_input: 'Question', custom_api })).resolves.toBe('Proxy reply');
                expect(custom_api.key).toBe('ignored-explicit-key');
            }
            expect(observed).toEqual([undefined, 'Bearer private-relay-call-key']);
            expect(calls).toBe(0);
            expect(readSettings(directories)).toEqual(settings);
            expect(savedChat()).toEqual(initial);
            expect(records()).toHaveLength(2);
            const journal = fs.readdirSync(path.join(root, 'api-v1-generations')).filter(name => name.endsWith('.json')).map(name => fs.readFileSync(path.join(root, 'api-v1-generations', name), 'utf8')).join('');
            for (const value of [JSON.stringify(bridge.events), JSON.stringify(records()), journal]) expect(value).not.toContain('private-relay-call-key');
        } finally {
            proxy.closeAllConnections();
            await new Promise(resolve => proxy.close(resolve));
        }
    });

    test('retains the captured proxy connection after catalog deletion and resolves subsequent calls afresh', async () => {
        const observed = [];
        const app = express();
        app.post('/v1/chat/completions', (req, res) => { observed.push(req.headers.authorization); res.type('text/event-stream').end(token('Captured reply') + terminal); });
        const proxy = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
        try {
            const session = createSession(sourceRequest);
            let catalog = await mutateProxyPreset(session, 'relay', { expectedRevision: 'absent', name: 'Relay', url: `http://127.0.0.1:${proxy.address().port}/v1` }, 'save');
            catalog = await mutateProxyPreset(session, 'relay', { expectedRevision: catalog.revision, key: 'captured-relay-key' }, 'setKey');
            const bridge = owner();
            await expect(start(bridge.api, {
                custom_api: { proxy_preset: 'Relay' },
                injects: [{ position: 'in_chat', content: 'Snapshot boundary', filter: async () => {
                    await mutateProxyPreset(session, 'relay', { expectedRevision: catalog.revision }, 'delete');
                    return true;
                } }],
            })).resolves.toBe('Captured reply');
            expect(observed).toEqual(['Bearer captured-relay-key']);
            expect(bridge.api.getProxyPresetNames()).toEqual([]);
            expect(fs.readFileSync(path.join(root, 'secrets.json'), 'utf8')).not.toContain('captured-relay-key');
            await expect(start(bridge.api, { custom_api: { proxy_preset: 'Relay' } })).resolves.toBe('Reply');
            expect(calls).toBe(1);
            expect(observed).toHaveLength(1);
            expect(bridge.diagnostics).toContain('Proxy preset not found; retaining the explicit per-call or saved connection.');
            bridge.dispose();
            expect(() => bridge.api.getProxyPresetNames()).toThrow(expect.objectContaining({ code: 'conflict' }));
        } finally {
            proxy.closeAllConnections();
            await new Promise(resolve => proxy.close(resolve));
        }
    });

    test('does not treat a corrupt proxy catalog as a missing name or admit a fallback request', async () => {
        const session = createSession(sourceRequest);
        const catalog = await mutateProxyPreset(session, 'relay', { expectedRevision: 'absent', name: 'Relay', url: 'https://relay.invalid/v1' }, 'save');
        const file = path.join(root, 'secrets.json');
        const vault = JSON.parse(fs.readFileSync(file, 'utf8'));
        const entry = Object.values(vault).flat().find(value => value.id === catalog.revision);
        entry.value = 'corrupt-catalog-test-value';
        fs.writeFileSync(file, JSON.stringify(vault));
        const bridge = owner();
        expect(() => bridge.api.getProxyPresetNames()).toThrow(expect.objectContaining({ code: 'storage' }));
        await expect(start(bridge.api, { custom_api: { proxy_preset: 'Relay' } })).rejects.toMatchObject({ code: 'storage' });
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
    });

    test.each(['generate', 'generateRaw'])('%s rejects malformed proxy selection before admission', async method => {
        const bridge = owner();
        for (const proxy_preset of [42, null, 'x'.repeat(201)]) {
            await expect(bridge.api[method]({ custom_api: { proxy_preset } })).rejects.toMatchObject({ code: 'validation' });
        }
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
    });

    test('uses saved custom credentials for sorted model IDs and runs raw generation without preset packing', async () => {
        const bridge = owner();
        let authorization;
        const defaultModels = modelRoute;
        modelRoute = (req, res) => { authorization = req.headers.authorization; defaultModels(req, res); };
        await expect(bridge.api.getModelList()).resolves.toEqual(['a-model', 'z-model']);
        expect(models).toBe(1);
        expect(authorization).toBe(`Bearer ${secret}`);
        await expect(bridge.api.getModelList({})).resolves.toEqual(['a-model', 'z-model']);
        expect(models).toBe(2);
        await expect(bridge.api.getModelList({ apiurl: 'not-a-url', key: 'do-not-send' })).rejects.toMatchObject({ code: 'validation' });
        await expect(bridge.api.getModelList({ key: 'do-not-send' })).rejects.toMatchObject({ code: 'validation' });
        await expect(bridge.api.getModelList({ unknown: true })).rejects.toMatchObject({ code: 'unsupported' });
        await expect(bridge.api.getModelList(null)).rejects.toMatchObject({ code: 'validation' });
        expect(models).toBe(2);
        await expect(bridge.api.generateRaw({ ordered_prompts: [{ role: 'user', content: 'Raw' }] })).resolves.toBe('Reply');
        expect(calls).toBe(1);
        expect(bodies[0].messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'user', content: 'Raw' })]));
        expect(bridge.api.getProxyPresetNames()).toEqual([]);
        await expect(start(bridge.api, { user_input: 'Question', max_chat_history: 1 })).resolves.toBe('Reply');
        expect(calls).toBe(2);
        await expect(start(bridge.api, { custom_api: { key: 'do-not-send' } })).resolves.toBe('Reply');
        expect(calls).toBe(3);
        expect(records()).toHaveLength(3);
        expect(records().every(record => record.status === 'done')).toBe(true);
    });

    test('model discovery returns sorted unique IDs beyond row 2000 for saved and explicit connections', async () => {
        const bridge = owner();
        const saved = readSettings(directories);
        const ids = Array.from({ length: 2001 }, (_, index) => `model-${index}`);
        modelRoute = (_req, res) => res.json({ data: [{ id: ids[0] }, ...ids.map(id => ({ id }))] });
        const expected = [...ids].sort();
        await expect(bridge.api.getModelList()).resolves.toEqual(expected);
        await expect(bridge.api.getModelList({ apiurl: saved.oai_settings.custom_url })).resolves.toEqual(expected);
        expect(models).toBe(2);
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
        expect(readSettings(directories)).toEqual(saved);
    });

    test('explicit model discovery never inherits the saved key and leaves the saved catalog unchanged', async () => {
        const attackerCalls = [];
        const app = express();
        app.use((req, res) => { attackerCalls.push({ url: req.url, authorization: req.headers.authorization }); res.json({ data: [{ id: ' z-model ' }, { name: ' a-model ' }, { id: ' a-model ' }, { id: 7 }] }); });
        const attacker = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
        const bridge = owner();
        const saved = readSettings(directories);
        try {
            for (const key of [undefined, 'explicit-catalog-key']) {
                await expect(bridge.api.getModelList({ apiurl: `http://127.0.0.1:${attacker.address().port}/v1`, ...(key ? { key } : {}) })).resolves.toEqual(['7', 'a-model', 'z-model']);
            }
            expect(attackerCalls).toEqual([
                { url: '/v1/models', authorization: undefined },
                { url: '/v1/models', authorization: 'Bearer explicit-catalog-key' },
            ]);
            expect(JSON.stringify(attackerCalls)).not.toContain(secret);
            expect(models).toBe(0);
            expect(calls).toBe(0);
            expect(records()).toEqual([]);
            expect(readSettings(directories)).toEqual(saved);
            await expect(bridge.api.getModelList()).resolves.toEqual(['a-model', 'z-model']);
            expect(models).toBe(1);
            expect(attackerCalls).toHaveLength(2);
        } finally {
            attacker.closeAllConnections();
            await new Promise(resolve => attacker.close(resolve));
        }
    });
    test('native VM persists explicit standalone ToolManager records and awaited metadata edits without a provider call', async () => {
        const settings = readSettings(directories);
        settings.extension_settings.tavern_helper = { script: { enabled: { global: true }, scripts: [{
            type: 'script', id: 'native-tool-save', name: 'Native tool save', enabled: true, data: {},
            content: `const manager = SillyTavern.getContext().ToolManager;
                eventOn('tool_calls_performed', async calls => { await Promise.resolve(); calls[0].result = 'awaited hook'; });
                eventOn('native-save-tools', async () => {
                    await manager.saveFunctionToolInvocations([{ id: 'saved-call', name: 'lookup', parameters: '{"id":7}', result: 'original' }]);
                    replaceVariables({ saved: true }, { type: 'script' });
                });
                replaceVariables({ ready: true }, { type: 'script' });`,
        }] } };
        writeSettings(directories, settings);
        const session = createSession(sourceRequest), mode = readTavernHelperRuntimeMode(session);
        await setTavernHelperRuntimeMode(session, { mode: 'native', expectedRevision: mode.revision, ...selection }, sourceRequest);
        for (let attempt = 0; attempt < 200 && !readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data.ready; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
        expect(readSettings(directories).extension_settings.tavern_helper.script.scripts[0].data.ready).toBe(true);
        await emitTavernHelperRuntimeEvent(session, 'native-save-tools');
        expect(savedChat().slice(0, -1)).toEqual(initial);
        expect(savedChat().at(-1)).toMatchObject({ is_system: true, is_user: false, extra: { isSmallSys: true, api: 'custom', model: 'gpt-4',
            tool_invocations: [{ id: 'saved-call', name: 'lookup', parameters: '{"id":7}', result: 'awaited hook' }] } });
        expect(savedChat().at(-1).mes).toContain('original');
        expect(savedChat().at(-1).mes).not.toContain('awaited hook');
        expect(calls).toBe(0); expect(records()).toEqual([]);
    });
});
