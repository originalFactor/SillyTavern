import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { write as writePng } from '../dist/src/character-card-parser.js';
import { createSession, readChat, readSettings, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { clearGenerations, createGeneration, getGeneration, listGenerations, withChatLock } from '../dist/src/headless/generation-store.js';
import { admitBrowserExecution, assertBrowserExecutionOwner, readBrowserExecutionOwner } from '../dist/src/headless/tavern-helper-browser-owner.js';
import { stopTavernHelperBrowser } from '../dist/src/headless/tavern-helper-browser.js';
import { BROWSER_GENERATION_CHUNK_LENGTH, createBrowserGenerationService, MAX_BROWSER_GENERATION_ACTIVE, MAX_BROWSER_GENERATION_ARGUMENT_BYTES, MAX_BROWSER_GENERATION_INVOCATIONS } from '../dist/src/headless/tavern-helper-browser-generation.js';
import { stopAllTavernHelperRuntimes } from '../dist/src/headless/tavern-helper-runtime.js';
import { mutateProxyPreset, readProxyPresets } from '../dist/src/headless/proxy-presets.js';
import { installBrowserGeneration } from '../dist/src/headless/tavern-helper-browser-generation-bootstrap.js';
import { installBrowserPromptInjection } from '../dist/src/headless/tavern-helper-browser-prompts-bootstrap.js';
import { installBrowserWorldInfo } from '../dist/src/headless/tavern-helper-browser-world-info-bootstrap.js';
import { createWorldInfoGraphCodec } from '../dist/src/headless/world-info-runtime/callback-graph.js';
import { WorldInfoTimedEffects } from '../dist/src/headless/world-info-runtime/compat/engine.js';
import { collectNativeHelperExtensionPrompts } from '../dist/src/headless/tavern-helper-generation.js';
import { PROVIDER_PROFILES } from '../dist/src/headless/provider-connections.js';
import { readCharacterChatSnapshot } from '../dist/src/headless/chat-snapshot.js';
import { prepareProviderSession } from '../dist/src/headless/provider.js';
import { runGeneration } from '../dist/src/headless/runtime.js';
import { readGroupConversation } from '../dist/src/headless/group-management.js';
import { runGroupGeneration } from '../dist/src/headless/group-runtime.js';
import { createNativeFunctionToolRegistry } from '../dist/src/headless/tavern-helper-function-tools.js';

const initial = [{ chat_metadata: {} }, { name: 'Aria', is_user: false, mes: 'Greeting' }];
const selection = { characterId: 'Aria', chatId: 'Chat' };
const secret = 'native-generation-test-credential';
const oldEnvironment = { ...process.env };
const identity = owner => ({ ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision });
const token = (content, reasoning) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { ...(content ? { content } : {}), ...(reasoning ? { reasoning_content: reasoning } : {}) } }] })}\n\n`;
const terminal = 'data: [DONE]\n\n';
let root, directories, session, sourceRequest, server, base, providerRoute, modelRoute, calls, modelCalls, bodies, authorizations, services;
let pngImageBytes, pngImageData, pngImageURL;

beforeAll(() => {
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    // Lifecycle cases use a real, pre-encoded PNG; image codec initialization
    // and large-image limits have isolated source-image coverage.
    pngImageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==', 'base64');
    pngImageData = pngImageBytes.toString('base64');
    pngImageURL = `data:image/png;base64,${pngImageData}`;
});
beforeEach(async () => {
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    process.env.SILLYTAVERN_API_V1_HEADLESSPLUGINS = 'true';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-browser-generation-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(pngImageBytes, JSON.stringify({ name: 'Aria', description: 'Guide' })));
    fs.mkdirSync(path.join(directories.chats, 'Aria'), { recursive: true });
    writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), initial);
    const extension = path.join(directories.extensions, 'JS-Slash-Runner');
    fs.mkdirSync(extension);
    fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify({ homePage: 'https://github.com/N0VI028/JS-Slash-Runner', version: '4.12.2', js: 'index.js' }));
    fs.writeFileSync(path.join(extension, 'index.js'), 'globalThis.providerFixtureEntry = true;');
    calls = 0; modelCalls = 0; bodies = []; authorizations = []; services = [];
    providerRoute = (_request, response) => response.type('text/event-stream').end(token('Reply', 'Plan') + terminal);
    modelRoute = (_request, response) => response.json({ data: [{ id: 'z-model' }, { id: 'a-model' }, { id: 'z-model' }] });
    const app = express();
    app.use(express.json({ limit: '8mb' }));
    app.post(/^\/(?:provider\/|openai\/)/, (request, response) => { calls++; bodies.push(request.body); authorizations.push(request.headers.authorization); providerRoute(request, response); });
    app.get('/provider/v1/models', (request, response) => { modelCalls++; authorizations.push(request.headers.authorization); modelRoute(request, response); });
    app.use((request, _response, next) => { request.user = sourceRequest.user; next(); });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    base = `http://127.0.0.1:${server.address().port}`;
    sourceRequest = { user: { directories, profile: { handle: 'browser-generation-owner', admin: false } }, headers: {} };
    const { SECRET_KEYS, writeSecret } = await import('../dist/src/endpoints/secrets.js');
    writeSecret({ root }, SECRET_KEYS.CUSTOM, secret);
    writeSettings(directories, { main_api: 'openai', oai_settings: { preset_settings_openai: '', chat_completion_source: 'custom', custom_model: 'gpt-4', custom_url: `${base}/provider/v1` }, extension_settings: { untouched: { keep: true }, tavern_helper: { script: { enabled: { global: true, presets: [], characters: [] }, scripts: [{ type: 'script', id: 'reviewed-generation-script', name: 'Reviewed generation fixture', enabled: true, content: 'console.info("reviewed");', info: '', data: {}, button: { enabled: false, buttons: [] }, export_with: { data: true, button: true } }] } } } });
    session = createSession(sourceRequest);
});
afterEach(async () => {
    jest.restoreAllMocks();
    for (const service of services) service.dispose();
    const owner = readBrowserExecutionOwner(session);
    if (owner && owner.status !== 'stopped') stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
    await stopAllTavernHelperRuntimes();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    // Let aborted native workers flush their own final unknown/cancelled journal
    // before removing the fixture. No successful lifecycle is mocked here.
    await eventually(() => [...records(), ...records({ targetKind: 'group', chatId: 'GroupChat' })].every(record => record.drained !== false));
    clearGenerations();
    fs.rmSync(root, { recursive: true, force: true });
    process.env = { ...oldEnvironment };
    jest.restoreAllMocks();
});
async function request(route, method = 'GET', body) {
    const response = await fetch(`${base}/api/v1${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
}
async function admitted(capabilities = ['dom', 'network', 'data', 'generation'], { serviceOnly = false, selection: chosenSelection = selection } = {}) {
    const mode = await request('/tavern-helper/runtime');
    if (mode.body.mode !== 'browser') expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'browser', expectedRevision: mode.body.revision })).status).toBe(200);
    const inspected = await request(`/tavern-helper/browser/plan?${new URLSearchParams(chosenSelection)}`);
    expect(inspected.status).toBe(200);
    const plan = inspected.body;
    const grant = await request('/tavern-helper/browser/grant', 'PUT', { expectedRevision: plan.grant.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection, confirmExecution: true, capabilities });
    expect(grant.status).toBe(200);
    const admission = serviceOnly
        ? { status: 200, body: admitBrowserExecution(session, { admissionId: crypto.randomUUID(), expectedGrantRevision: grant.body.revision, plan: plan.plan }) }
        : await request('/tavern-helper/browser/start', 'POST', { admissionId: crypto.randomUUID(), expectedGrantRevision: grant.body.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection });
    expect(admission.status).toBe(200);
    expect(admission.body.executionAuthorized).toBe(true);
    return { owner: admission.body.owner, plan, grant: grant.body, document: admission.body.document };
}
function rpc(owner, operation, args, requestId = crypto.randomUUID()) {
    return request('/tavern-helper/browser/requests', 'POST', { ...identity(owner), requestId, type: 'resource', operation, args });
}
async function collectPrompts(owner) {
    const control = await rpc(owner, 'generation.prompts.poll', {});
    expect(control.status).toBe(200);
    for (const callback of control.body.result.callbacks) {
        expect(callback.kind).toBe('barrier');
        expect((await rpc(owner, 'generation.prompts.ack', { callbackId: callback.callbackId, ok: true, value: { watermark: control.body.result.sequence } })).status).toBe(200);
    }
}
function caller(owner) {
    return async (operation, args) => {
        if (operation === 'generation.poll') await collectPrompts(owner);
        const response = await rpc(owner, operation, args);
        expect(response).toMatchObject({ status: 200, body: { status: 'done' } });
        return response.body.result;
    };
}
function direct(owner, options = {}) {
    const abort = new AbortController();
    const service = createBrowserGenerationService({ session, request: sourceRequest, identity: identity(owner), selection, signal: abort.signal, ...options, assertActive() { assertBrowserExecutionOwner(session, identity(owner), 'data'); assertBrowserExecutionOwner(session, identity(owner), 'generation'); } });
    services.push(service);
    return service;
}
function invocation(config = {}, method = 'generate') { return { invocationId: crypto.randomUUID(), method, config }; }
async function poll(call, invocationId) {
    let value = await call('generation.poll', { invocationId });
    if (value.state !== 'chunk') return value;
    const pieces = [];
    const totalLength = value.totalLength;
    let offset = 0;
    for (;;) {
        expect(value).toMatchObject({ state: 'chunk', offset, totalLength });
        expect(value.json.length).toBeLessThanOrEqual(BROWSER_GENERATION_CHUNK_LENGTH);
        pieces.push(value.json);
        offset += value.json.length;
        if (value.nextOffset === null) break;
        expect(value.nextOffset).toBe(offset);
        value = await call('generation.poll', { invocationId, offset });
    }
    expect(offset).toBe(totalLength);
    return JSON.parse(pieces.join(''));
}
function eventAck(value) {
    if (value.kind === 'worldInfo') return JSON.stringify(createWorldInfoGraphCodec().open(JSON.parse(value.graph)).reply());
    if (value.kind === 'worldInfoReset') return undefined;
    if (value.kind === 'sourceOrdinaryCommands') return false;
    if (value.kind === 'sourceConnection') return true;
    if (value.kind === 'sourceOrdinaryInput') return 'Literal source question';
    if (value.kind === 'sourceOutput' && value.sourceOrdinary === true) return value.swipeStream !== undefined || value.reasoning === undefined ? value.text : { text: value.text, reasoning: value.reasoning };
    return value.kind === 'filter' ? true : ['js_generation_requested', 'chat_completion_settings_ready', 'chat_completion_prompt_ready', 'generate_before_combine_prompts', 'generate_after_combine_prompts', 'generate_after_data'].includes(value.event) ? { args: value.args, ...(value.undefinedIndices ? { undefinedIndices: value.undefinedIndices } : {}) } : undefined;
}
async function acknowledge(call, id, value, result = eventAck(value)) {
    return call('generation.ack', { invocationId: id, callbackId: value.callbackId, ok: true, ...(result === undefined ? {} : { value: result }) });
}
async function acknowledgeOrdinaryStream(call, start, callbacks) {
    for (const streamFinal of [undefined, true]) {
        const output = await drive(call, start, undefined, value => value.kind === 'sourceOutput');
        expect(output).toMatchObject({ state: 'callback', sourceOrdinary: true, text: expect.any(String) });
        expect(output.streamFinal).toBe(streamFinal);
        expect(output).not.toHaveProperty('reasoning'); expect(output).not.toHaveProperty('swipeStream');
        callbacks?.push(output);
        await acknowledge(call, start.invocationId, output, output.text);
    }
}
async function drive(call, start, onCallback, until) {
    for (let attempt = 0; attempt < 750; attempt++) {
        const value = await poll(call, start.invocationId);
        if (until?.(value)) return value;
        if (value.state === 'callback') {
            expect(Number.isSafeInteger(value.macroEpoch) && value.macroEpoch >= 0).toBe(true);
            const result = onCallback ? await onCallback(value) : eventAck(value);
            await acknowledge(call, start.invocationId, value, result);
        } else if (value.state !== 'pending') return value;
        else await new Promise(resolve => setTimeout(resolve, 4));
    }
    throw new Error('Timed out observing the real native generation fixture.');
}
async function eventually(predicate) {
    for (let attempt = 0; attempt < 750; attempt++) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 4));
    }
    throw new Error('Native generation did not reach the expected durable observation.');
}
function records(target = selection) { return listGenerations(session.handle, directories, { ...target, limit: 100 }).generations; }
function journal(record) { return fs.readFileSync(path.join(root, 'api-v1-generations', `${record.requestId}.json`), 'utf8'); }
function ownerDirectory() { return path.join(root, 'api-v1-tavern-helper-browser', crypto.createHash('sha256').update(JSON.stringify([path.resolve(root), session.handle])).digest('hex')); }
function sourceBrowser(owner, onEmit = async () => {}, stopState, { source = {}, onReply, functionTools, collectExtensionPrompts, toolUi } = {}) {
    const calls = [], events = [];
    const context = { characterId: undefined };
    const window = { crypto, TavernHelper: {}, addEventListener() {} };
    const listeners = new Map();
    const eventSource = {
        on(event, listener) { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event).add(listener); },
        removeListener(event, listener) { listeners.get(event)?.delete(listener); },
        async emit(event, ...args) {
            events.push({ event, args });
            for (const listener of [...(listeners.get(event) ?? [])]) await listener(...args);
            return onEmit(event, ...args);
        },
    };
    const worldInfo = installBrowserWorldInfo(eventSource, createWorldInfoGraphCodec, WorldInfoTimedEffects, () => {});
    services.push(worldInfo);
    const bridge = installBrowserGeneration(window, {
        enabled: true, proxyPresetNames: [],
        ...(stopState ? {
            getEphemeralStoppingStrings: () => stopState.values.slice(),
            flushEphemeralStoppingStrings() { stopState.values = []; stopState.flushes++; },
        } : {}),
        async request(operation, args) {
            calls.push({ operation, args });
            const response = await rpc(owner, operation, args);
            if (response.status !== 200 || response.body.status !== 'done') throw new Error(response.body.error?.message ?? 'Unexpected native browser response');
            return onReply ? onReply(operation, args, response.body.result) : response.body.result;
        },
        eventSource, worldInfo, functionTools, collectExtensionPrompts, toolUi,
        source: {
            getMainApi: () => 'openai', createRawPrompt: prompt => [{ role: 'user', content: prompt }], getStoppingStrings: () => [],
            hasBackendConnection: () => true,
            cleanUpMessage: ({ getMessage }) => getMessage, processReasoning: text => text, trimToEndSentence: text => text, removeReasoningFromString: text => text,
            async withCallback(_identity, run) { await run(); }, async flush() {},
            setGroupCharacter(index) { context.characterId = index; },
            deactivateSendButtons() {}, activateSendButtons() {}, resetAbortController: () => new AbortController().signal,
            ...source,
        },
        diagnostic() {},
    }, installBrowserPromptInjection);
    services.push(bridge);
    return { helper: window.TavernHelper, bridge, calls, events, eventSource, worldInfo, context, dispose: () => { bridge.dispose(); worldInfo.dispose(); } };
}
async function ordinary(input, clientRequestId = crypto.randomUUID()) {
    const admitted = await request('/generations', 'POST', { ...selection, input, clientRequestId });
    expect(admitted.status).toBe(202);
    return admitted;
}

describe('managed transient ignored source messages', () => {
    test.each(['start', 'callback'])('source quiet ignores provider history after %s without renumbering macros or World Info', async phase => {
        configureQuietContext();
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'Reply' }, finish_reason: 'stop' }] });
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const rows = [initial[0], { name: 'Aria', is_user: false, mes: 'Source-only scan key' }];
        writeChat(file, rows);
        const settings = readSettings(directories);
        settings.world_info_settings = { world_info: { globalSelect: ['Transient'] }, world_info_depth: 4, world_info_recursive: false, world_info_budget: 100 };
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.worlds, 'Transient.json'), JSON.stringify({ entries: { 1: { uid: 1, key: ['Source-only scan key'], content: 'Ignored row still scanned', position: 0, order: 10 } } }));
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner);
        const start = { ...invocation({ quietPrompt: 'Source id={{lastMessageId}}' }, 'sourceQuiet'), ignoredMessages: phase === 'start' ? [0] : [] };
        let ignored = start.ignoredMessages;
        const call = async (operation, args) => {
            if (operation === 'generation.ack') args = { ...args, ignoredMessages: ignored };
            return service.dispatch(operation, args);
        };
        await call('generation.start', start);
        const result = await drive(call, start, value => {
            if (phase === 'callback' && value.event === 'GENERATION_AFTER_COMMANDS') ignored = [0];
            return value.kind === 'sourceOutput' ? value.text : eventAck(value);
        });
        expect(result.error).toBeUndefined();
        expect(result.state).toBe('done');
        const messages = bodies[0].messages;
        expect(messages).not.toContainEqual(expect.objectContaining({ role: 'assistant', content: 'Source-only scan key' }));
        expect(messages.map(message => message.content).join('\n')).toContain('Source id=0');
        expect(messages.map(message => message.content).join('\n')).toContain('Ignored row still scanned');
        expect(readChat(file).slice(1)).toEqual(rows.slice(1));
        expect(fs.readFileSync(file, 'utf8')).not.toContain('ignore');
    });

    test('invalid ignored indices cannot admit work or acknowledge a live callback', async () => {
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner);
        const start = invocation();
        const invalid = [[-1], [0.5], [10000], [Number.MAX_SAFE_INTEGER + 1], [0, 0], ['0'], new Array(10001).fill(0), {}];
        for (const ignoredMessages of invalid) await expect(service.dispatch('generation.start', { ...start, ignoredMessages })).rejects.toMatchObject({ status: 400 });
        expect(calls).toBe(0); expect(records()).toEqual([]);
        await service.dispatch('generation.start', { ...start, ignoredMessages: [] });
        const callback = await drive(service.dispatch, start, undefined, value => value.state === 'callback');
        const ack = { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true, value: eventAck(callback) };
        for (const ignoredMessages of invalid) await expect(service.dispatch('generation.ack', { ...ack, ignoredMessages })).rejects.toMatchObject({ status: 400 });
        expect((await poll(service.dispatch, start.invocationId)).callbackId).toBe(callback.callbackId);
        await service.dispatch('generation.ack', { ...ack, ignoredMessages: [] });
        expect((await drive(service.dispatch, start)).state).toBe('done');
    });
});

describe('managed Helper raw history fallback', () => {
    test.each(['generate', 'generateRaw'].flatMap(method => ['', null, false, 0, ...(method === 'generateRaw' ? ['Missing preset', { ignored: true }] : [])].map(preset => [method, preset])))('%s follows source preset_name selection for %j without activating presets', async (method, preset_name) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { names_behavior: -1, new_chat_prompt: '', prompts: [
            { identifier: 'scenario', marker: true }, { identifier: 'chatHistory', marker: true },
        ], prompt_order: [{ character_id: 100001, order: [{ identifier: 'scenario', enabled: true }, { identifier: 'chatHistory', enabled: true }] }] });
        writeSettings(directories, settings);
        const chat = fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'Reply' }, finish_reason: 'stop' }] });
        const { owner } = await admitted(), browser = sourceBrowser(owner);
        const before = fs.readFileSync(path.join(directories.root, 'settings.json'));
        await expect(browser.helper[method]({ preset_name, user_input: 'Question', should_stream: false,
            ...(method === 'generateRaw' ? { ordered_prompts: ['scenario', 'user_input'] } : {}), overrides: { scenario: 'Temporary scenario' },
        })).resolves.toBe('Reply');
        expect(calls).toBe(1);
        expect(bodies[0].messages).toEqual(method === 'generateRaw'
            ? [{ role: 'system', content: 'Temporary scenario' }, { role: 'user', content: 'Question' }]
            : [{ role: 'system', content: 'Temporary scenario' }, { role: 'assistant', content: 'Greeting' }, { role: 'user', content: 'Question' }, { role: 'system', content: 'Guide' }]);
        expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(before);
        expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(chat);
        expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: false, drained: true })]);
    });
    test.each([false, true])('browser raw source slots skip empty custom rows (stream=%s)', async stream => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { new_chat_prompt: '', names_behavior: -1 });
        writeSettings(directories, settings);
        const before = fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        providerRoute = (_request, response) => stream
            ? response.type('text/event-stream').end(token('Reply') + terminal)
            : response.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'Reply' }, finish_reason: 'stop' }] });
        const { owner } = await admitted(), browser = sourceBrowser(owner);
        await expect(browser.helper.generateRaw({ user_input: 'Question', should_stream: stream, ordered_prompts: [
            { role: 'system', content: '' }, 'CHAT_HISTORY', { role: 'assistant', content: '' }, 'UsEr_InPuT',
        ] })).resolves.toBe('Reply');
        expect(bodies[0].messages).toEqual([{ role: 'assistant', content: 'Greeting' }, { role: 'user', content: 'Question' }]);
        expect(calls).toBe(1);
        expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(before);
    });
    test.each(['generateRaw', 'generate'])('%s sends literal filler before history without publishing its macros', async method => {
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl');
        writeChat(file, [initial[0], { name: 'Aria', is_user: false, mes: 'Old assistant' }, { name: 'User', is_user: true, mes: 'Newest user' }]);
        const before = fs.readFileSync(file), settings = readSettings(directories);
        const literal = ' FILLER {{char}}{{incvar::filler_local}}{{incglobalvar::filler_global}} ';
        Object.assign(settings.oai_settings, { names_behavior: -1, new_chat_prompt: 'BOUNDARY', send_if_empty: literal });
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.openAI_Settings, 'History fallback.json'), JSON.stringify({
            prompts: [{ identifier: 'chatHistory', marker: true }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'chatHistory', enabled: true }] }],
        }));
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'Reply' }, finish_reason: 'stop' }] });
        const { owner } = await admitted(), browser = sourceBrowser(owner);
        await expect(browser.helper[method]({ user_input: 'Question', should_stream: false, ...(method === 'generate' ? { preset_name: 'History fallback' } : { ordered_prompts: ['chat_history', 'user_input'] }) })).resolves.toBe('Reply');
        expect(bodies[0].messages).toEqual([
            { role: 'system', content: 'BOUNDARY' }, { role: 'user', content: literal }, { role: 'assistant', content: 'Old assistant' }, { role: 'user', content: 'Newest user' }, { role: 'user', content: 'Question' },
        ]);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(directories).extension_settings.variables).toBeUndefined();
        expect(records()).toEqual([expect.objectContaining({ status: 'done', committed: false, drained: true })]);
        expect(calls).toBe(1);
    });
});
describe('registered browser function tools', () => {
    test.each(['generate', 'generateRaw'])('%s executes the admitted registry once and persists presentation receipts', async method => {
        const { owner } = await admitted();
        const registry = createNativeFunctionToolRegistry();
        let actionCount = 0, eligibilityCount = 0;
        const visible = [], closeProgress = jest.fn(() => visible.pop());
        const toolUi = { begin: jest.fn(message => { visible.push(message); return closeProgress; }), errors: jest.fn() };
        registry.register({ name: 'lookup', displayName: 'Lookup', description: 'Find a record', parameters: { type: 'object' },
            async shouldRegister() { eligibilityCount++; return 'eligible'; }, formatMessage: args => { const query = args.query; args.query = 'changed'; args.extra = true; return `Looking for ${query}`; },
            async action(args) { actionCount++; expect(args).toEqual({ query: 'hello' }); expect(visible).toEqual(['Looking for hello']); return { found: ['record', 0, false, null] }; } });
        providerRoute = (_req, res) => calls === 1
            ? res.json({ choices: [{ message: { content: null, tool_calls: [{ id: 'lookup-1', type: 'function', function: { name: 'lookup', arguments: '{"query":"hello"}' } }] }, finish_reason: 'tool_calls' }] })
            : res.json({ choices: [{ message: { content: 'Final reply' }, finish_reason: 'stop' }] });
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: registry, toolUi });
        await expect(browser.helper[method]({ user_input: 'Question', should_stream: false, client_tool_execution: true, ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'user', content: 'Question' }] } : {}) })).resolves.toBe('Final reply');
        expect(actionCount).toBe(1); expect(eligibilityCount).toBe(1); expect(calls).toBe(2);
        expect(visible).toEqual([]); expect(closeProgress).toHaveBeenCalledTimes(1); expect(toolUi.errors).not.toHaveBeenCalled();
        const result = '{"found":["record",0,false,null]}';
        expect(bodies[1].messages.slice(-2)).toMatchObject([{ role: 'assistant', tool_calls: [{ id: 'lookup-1' }] }, { role: 'tool', tool_call_id: 'lookup-1', content: result }]);
        const receipt = records()[0];
        expect(receipt).toMatchObject({ status: 'done', committed: false });
        expect(JSON.parse(journal(receipt)).toolBatches[0].calls[0]).toMatchObject({ status: 'completed', result, displayMessage: 'Looking for hello', attemptId: expect.any(String) });
        const actions = browser.calls.filter(item => /^generation\.tool/.test(item.operation));
        expect(actions.map(item => item.operation)).toEqual(['generation.toolBatch.claim', 'generation.toolCall.claim', 'generation.toolCall.result']);
        const duplicate = await rpc(owner, 'generation.toolCall.claim', actions[1].args);
        expect(duplicate.status).toBe(409); expect(actionCount).toBe(1);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    }, 10000);

    test('stealth formatter fallback still presents progress before an action error', async () => {
        const { owner } = await admitted();
        const registry = createNativeFunctionToolRegistry();
        const formatter = jest.fn(() => { throw Error('Formatter failed'); });
        const closeProgress = jest.fn(), toolUi = { begin: jest.fn(() => closeProgress), errors: jest.fn() };
        registry.register({ name: 'lookup', displayName: 'Lookup', description: '', parameters: {}, stealth: true, formatMessage: formatter, action() { throw Error('Lookup failed'); } });
        providerRoute = (_req, res) => calls === 1
            ? res.json({ choices: [{ message: { tool_calls: [{ id: 'lookup-error', type: 'function', function: { name: 'lookup', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })
            : res.json({ choices: [{ message: { content: 'Recovered' }, finish_reason: 'stop' }] });
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: registry, toolUi });
        await expect(browser.helper.generate({ user_input: 'Question', should_stream: false, client_tool_execution: true })).resolves.toBe('Recovered');
        expect(formatter).toHaveBeenCalledTimes(1);
        expect(toolUi.begin).toHaveBeenCalledWith('Invoking tool: lookup', expect.anything()); expect(closeProgress).toHaveBeenCalledTimes(1);
        expect(toolUi.errors).toHaveBeenCalledWith([{ name: 'lookup', message: 'Lookup failed' }]);
        expect(bodies[1].messages.at(-1)).toMatchObject({ role: 'tool', content: 'Lookup failed' });
        expect(JSON.parse(journal(records()[0])).toolBatches[0].calls[0]).toMatchObject({ result: 'Lookup failed', isError: true });
    }, 10000);

    test.each([null, false, 0, ['record', null]].map(value => [value]))('serializes a source action result %p into provider history and its durable receipt', async value => {
        const { owner } = await admitted(), registry = createNativeFunctionToolRegistry();
        const action = jest.fn(async () => value);
        registry.register({ name: 'lookup', description: '', parameters: {}, action });
        providerRoute = (_req, res) => calls === 1
            ? res.json({ choices: [{ message: { tool_calls: [{ id: 'lookup-json', type: 'function', function: { name: 'lookup', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })
            : res.json({ choices: [{ message: { content: 'Completed' }, finish_reason: 'stop' }] });
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: registry });
        await expect(browser.helper.generateRaw({ ordered_prompts: [{ role: 'user', content: 'Question' }], should_stream: false, client_tool_execution: true })).resolves.toBe('Completed');
        expect(action).toHaveBeenCalledTimes(1);
        expect(bodies[1].messages.at(-1)).toMatchObject({ role: 'tool', content: JSON.stringify(value) });
        expect(JSON.parse(journal(records()[0])).toolBatches[0].calls[0]).toMatchObject({ status: 'completed', result: JSON.stringify(value), isError: false });
    }, 10000);

    test.each(['undefined', 'cyclic', 'bigint', 'oversized'])('retains a source action %s serialization failure as one error receipt without replay', async failure => {
        const { owner } = await admitted(), registry = createNativeFunctionToolRegistry();
        const action = jest.fn(() => {
            if (failure === 'undefined') return undefined;
            if (failure === 'bigint') return { value: 1n };
            if (failure === 'oversized') return { value: '🦜'.repeat(250_000) };
            const value = {}; value.self = value; return value;
        });
        registry.register({ name: 'lookup', description: '', parameters: {}, action });
        providerRoute = (_req, res) => calls === 1
            ? res.json({ choices: [{ message: { tool_calls: [{ id: 'lookup-invalid-json', type: 'function', function: { name: 'lookup', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })
            : res.json({ choices: [{ message: { content: 'Recovered' }, finish_reason: 'stop' }] });
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: registry });
        await expect(browser.helper.generate({ user_input: 'Question', should_stream: false, client_tool_execution: true })).resolves.toBe('Recovered');
        const receipt = JSON.parse(journal(records()[0])).toolBatches[0].calls[0];
        expect(receipt).toMatchObject({ status: 'completed', isError: true, result: expect.any(String), attemptId: expect.any(String) });
        expect(receipt.result).not.toBe('');
        expect(bodies[1].messages.at(-1)).toMatchObject({ role: 'tool', content: receipt.result });
        expect(action).toHaveBeenCalledTimes(1);
        expect(browser.calls.filter(item => item.operation === 'generation.toolCall.result')).toHaveLength(1);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    }, 10000);
});

describe('ordinary registered function tools', () => {
    const capabilities = ['dom', 'network', 'data', 'generation', 'send', 'live-chat'];
    const consentRoute = '/tavern-helper/browser/generation/consent/';
    const file = () => path.join(directories.chats, 'Aria', 'Chat.jsonl');
    const definition = { type: 'function', function: { name: 'lookup', description: 'Find a record', parameters: { type: 'object' } } };
    const toolCall = { id: 'ordinary-lookup-1', type: 'function', function: { name: 'lookup', arguments: '{"query":"hello"}' } };
    function configureTools({ stream = false, functionCalling = true, n = 1 } = {}) {
        const settings = configureQuietContext({ description: '{{incvar::ordinary_tool_round}}Round={{getvar::ordinary_tool_round}}' });
        Object.assign(settings.oai_settings, { stream_openai: stream, function_calling: functionCalling, n });
        writeSettings(directories, settings);
    }
    function registerTool(options = {}) {
        const registry = createNativeFunctionToolRegistry();
        const action = jest.fn(async args => { expect(args).toEqual({ query: 'hello' }); return 'Found record'; });
        const shouldRegister = jest.fn(() => true), formatMessage = jest.fn(args => `Looking for ${args.query}`);
        const tool = { ...definition.function, displayName: 'Lookup', action, shouldRegister, formatMessage, ...options };
        registry.register(tool);
        return { registry, action: tool.action, shouldRegister: tool.shouldRegister, formatMessage: tool.formatMessage };
    }
    function providerTools(text = 'Checking records', stream = false) {
        providerRoute = (_request, response) => {
            if (!stream) return response.json({ choices: [{ index: 0, message: calls === 1
                ? { content: text, tool_calls: [toolCall] } : { content: 'Final answer' }, finish_reason: calls === 1 ? 'tool_calls' : 'stop' }] });
            const delta = calls === 1 ? { content: text, tool_calls: [{ ...toolCall, index: 0 }] } : { content: 'Final answer' };
            return response.type('text/event-stream').end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: calls === 1 ? 'tool_calls' : 'stop' }] })}\n\n${terminal}`);
        };
    }
    function trustedParent(owner, callbacks, proposals, { approve = () => true } = {}) {
        return async (operation, args, value) => {
            if (operation !== 'generation.poll' || value.state !== 'callback') return value;
            callbacks.push(value);
            if (value.kind !== 'sourceConsent') return value;
            const binding = { ...identity(owner), invocationId: args.invocationId, callbackId: value.callbackId };
            const prepared = await request(consentRoute + 'prepare', 'POST', binding);
            expect(prepared.status).toBe(200);
            expect(calls).toBe(proposals.length);
            // Neither a registry action nor a guest ACK can approve a billable round.
            expect((await rpc(owner, 'generation.ack', { invocationId: args.invocationId, callbackId: value.callbackId, ok: true })).status).toBe(409);
            const accepted = approve(proposals.length, prepared.body);
            proposals.push({ ...prepared.body, binding });
            expect(await request(consentRoute + 'decide', 'POST', { ...binding, approvalToken: prepared.body.approvalToken, approve: accepted }))
                .toMatchObject({ status: 200, body: { state: accepted ? 'authorized' : 'cancelled' } });
            return { state: 'pending' };
        };
    }
    function sourceHost(publications, extra = {}) {
        return {
            processCommands: async () => false, takeInput: jest.fn(() => 'Question'),
            async publishOrdinaryTranscript(_invocationId, payload, assertActive) {
                await assertActive();
                publications.push(structuredClone(payload));
                expect(payload.messages).toEqual(readChat(file()).slice(payload.from + 1));
            },
            ...extra,
        };
    }
    function assertProtocol() {
        const assistant = bodies[1].messages.findIndex(message => message.tool_calls?.some(call => call.id === toolCall.id));
        expect(assistant).toBeGreaterThanOrEqual(0);
        expect(bodies[1].messages[assistant]).toMatchObject({ role: 'assistant', tool_calls: [toolCall] });
        expect(bodies[1].messages[assistant + 1]).toMatchObject({ role: 'tool', tool_call_id: toolCall.id, content: 'Found record' });
        expect(bodies[1].messages.filter(message => message.role === 'tool')).toHaveLength(1);
    }

    test('tool notifications retain action failures as durable results before showing literal error details', async () => {
        configureTools(); providerTools();
        const { owner } = await admitted(capabilities), callbacks = [], proposals = [], publications = [];
        const message = '<img src=x onerror=alert(1)> & failed';
        const closeProgress = jest.fn(), toolUi = { begin: jest.fn(() => closeProgress), errors: jest.fn() };
        const action = jest.fn(() => { throw Error(message); });
        const tool = registerTool({ action });
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, toolUi, source: sourceHost(publications), onReply: trustedParent(owner, callbacks, proposals) });
        expect(String(await browser.bridge.generateSourceOrdinary('normal', {}))).toBe('Final answer');
        expect(action).toHaveBeenCalledTimes(1);
        expect(toolUi.begin).toHaveBeenCalledTimes(1);
        expect(closeProgress).toHaveBeenCalledTimes(1);
        expect(toolUi.errors).toHaveBeenCalledWith([{ name: 'lookup', message }]);
        expect(bodies[1].messages.find(row => row.role === 'tool')).toMatchObject({ content: message });
        const receipt = JSON.parse(journal(records()[0])).toolBatches[0].calls[0];
        expect(receipt).toMatchObject({ status: 'completed', isError: true, result: message });
        expect(browser.calls.filter(call => call.operation === 'generation.toolCall.result')).toHaveLength(1);
    }, 20_000);

    test.each(['throws', 'invalid', 'oversized'])('tool formatter %s uses fallback progress without skipping or replaying its action', async failure => {
        configureTools(); providerTools();
        const { owner } = await admitted(capabilities), callbacks = [], proposals = [], publications = [];
        const closeProgress = jest.fn(), toolUi = { begin: jest.fn(() => closeProgress), errors: jest.fn() };
        const formatMessage = jest.fn(args => {
            args.query = 'changed'; args.extra = 'not admitted';
            if (failure === 'throws') throw Error('Progress failed');
            return failure === 'invalid' ? 42 : '🦜'.repeat(1025);
        });
        const tool = registerTool({ formatMessage });
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, toolUi, source: sourceHost(publications), onReply: trustedParent(owner, callbacks, proposals) });
        expect(String(await browser.bridge.generateSourceOrdinary('normal', {}))).toBe('Final answer');
        expect(formatMessage).toHaveBeenCalledTimes(1); expect(tool.action).toHaveBeenCalledTimes(1);
        expect(toolUi.begin).toHaveBeenCalledWith('Invoking tool: lookup', expect.any(AbortSignal));
        expect(closeProgress).toHaveBeenCalledTimes(1); expect(toolUi.errors).not.toHaveBeenCalled();
        expect(JSON.parse(journal(records()[0])).toolBatches[0].calls[0]).toMatchObject({ status: 'completed', result: 'Found record', displayMessage: 'Invoking tool: lookup', isError: false });
        expect(browser.calls.filter(call => call.operation === 'generation.toolCall.result')).toHaveLength(1);
    }, 20_000);


    test.each([false, true].flatMap(stealth => ['stop', 'retire'].map(mode => [mode, stealth])))('tool formatter rejection after %s cannot fall back into an action (stealth=%s)', async (mode, stealth) => {
        configureTools(); providerTools();
        const { owner } = await admitted(capabilities), callbacks = [], proposals = [], publications = [];
        let entered, release;
        const enteredFormat = new Promise(resolve => { entered = resolve; }), pendingFormat = new Promise(resolve => { release = resolve; });
        const toolUi = { begin: jest.fn(), errors: jest.fn() };
        const tool = registerTool({ stealth, async formatMessage() { entered(); await pendingFormat; throw Error('Formatter failed after cancellation'); } });
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, toolUi, source: sourceHost(publications), onReply: trustedParent(owner, callbacks, proposals) });
        const outcome = browser.bridge.generateSourceOrdinary('normal', {}).then(value => ({ value }), error => ({ error }));
        await enteredFormat;
        try {
            if (mode === 'stop') await browser.eventSource.emit('generation_stopped');
            else browser.dispose();
            expect((await outcome).error).toBeDefined();
        } finally { release(); }
        const record = await drained(proposals[0].requestId), receipt = JSON.parse(journal(record)).toolBatches[0].calls[0];
        expect(receipt).toHaveProperty('attemptId'); expect(receipt).not.toHaveProperty('result');
        expect(tool.action).not.toHaveBeenCalled(); expect(toolUi.begin).not.toHaveBeenCalled(); expect(toolUi.errors).not.toHaveBeenCalled();
        expect(browser.calls.filter(call => call.operation === 'generation.toolCall.result')).toEqual([]);
        expect(calls).toBe(1);
    }, 20_000);

    test.each([false, true])('empty formatter omits progress without skipping the admitted action (stealth=%s)', async stealth => {
        configureTools(); providerTools();
        const { owner } = await admitted(capabilities), callbacks = [], proposals = [], publications = [];
        const toolUi = { begin: jest.fn(), errors: jest.fn() };
        const tool = registerTool({ stealth, formatMessage: () => '' });
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, toolUi, source: sourceHost(publications), onReply: trustedParent(owner, callbacks, proposals) });
        await browser.bridge.generateSourceOrdinary('normal', {});
        expect(tool.action).toHaveBeenCalledTimes(1); expect(toolUi.begin).not.toHaveBeenCalled(); expect(toolUi.errors).not.toHaveBeenCalled();
        expect(calls).toBe(stealth ? 1 : 2);
        expect(JSON.parse(journal(records()[0])).toolBatches[0].calls[0]).toMatchObject({ status: 'completed', result: 'Found record' });
    }, 20_000);

    test.each(['stop', 'retire'])('tool notifications clear immediately on %s while the admitted action remains pending', async mode => {
        configureTools(); providerTools();
        const { owner } = await admitted(capabilities), callbacks = [], proposals = [], publications = [];
        let entered, release;
        const enteredAction = new Promise(resolve => { entered = resolve; }), pendingAction = new Promise(resolve => { release = resolve; });
        const closeProgress = jest.fn(), toolUi = { begin: jest.fn(() => closeProgress), errors: jest.fn() };
        const action = jest.fn(async () => { entered(); await pendingAction; throw Error('Late tool error'); });
        const tool = registerTool({ action });
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, toolUi, source: sourceHost(publications), onReply: trustedParent(owner, callbacks, proposals) });
        const outcome = browser.bridge.generateSourceOrdinary('normal', {}).then(value => ({ value }), error => ({ error }));
        await enteredAction;
        try {
            expect(toolUi.begin).toHaveBeenCalledWith('Looking for hello', expect.any(AbortSignal));
            expect(closeProgress).not.toHaveBeenCalled();
            if (mode === 'stop') await browser.eventSource.emit('generation_stopped');
            else browser.dispose();
            expect(closeProgress).toHaveBeenCalledTimes(1);
            expect(toolUi.begin.mock.calls[0][1].aborted).toBe(true);
            expect((await outcome).error).toBeDefined();
        } finally { release(); }
        const record = await drained(proposals[0].requestId), receipt = JSON.parse(journal(record)).toolBatches[0].calls[0];
        expect(receipt).toHaveProperty('attemptId'); expect(receipt).not.toHaveProperty('result');
        expect(toolUi.errors).not.toHaveBeenCalled(); expect(closeProgress).toHaveBeenCalledTimes(1);
        expect(browser.calls.filter(call => call.operation === 'generation.toolCall.result')).toEqual([]);
        expect(calls).toBe(1); expect(action).toHaveBeenCalledTimes(1);
    }, 20_000);

    test.each([false, true])('impersonation excludes registered tools and keeps composer-only completion (stream=%s)', async stream => {
        configureTools({ stream });
        providerRoute = (_request, response) => stream
            ? response.type('text/event-stream').end(token('Composer answer') + terminal)
            : response.json({ choices: [{ index: 0, message: { content: 'Composer answer' }, finish_reason: 'stop' }] });
        const { owner } = await admitted(capabilities), callbacks = [], proposals = [], publications = [], writes = [];
        const tool = registerTool(), source = sourceHost(publications, { writeImpersonateInput: text => writes.push(text) });
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, source, onReply: trustedParent(owner, callbacks, proposals) });
        expect(String(await browser.bridge.generateSourceOrdinary('impersonate'))).toBe('Composer answer');
        expect(writes.at(-1)).toBe('Composer answer'); if (stream) expect(writes[0]).toBe('');
        expect(callbacks.filter(value => ['sourceTools', 'toolBatch', 'sourceTranscript'].includes(value.kind))).toEqual([]);
        expect(tool.shouldRegister).not.toHaveBeenCalled(); expect(tool.formatMessage).not.toHaveBeenCalled(); expect(tool.action).not.toHaveBeenCalled();
        expect(proposals.map(value => value.type)).toEqual(['impersonate']); expect(calls).toBe(1); expect(bodies[0].tools ?? []).toEqual([]);
        expect(publications).toEqual([]); expect(source.takeInput).not.toHaveBeenCalled(); expect(readChat(file()).slice(1)).toEqual(initial.slice(1));
        expect(readChat(file())[0].chat_metadata.variables.ordinary_tool_round).toBe(1);
        expect(browser.events.filter(value => ['impersonate_ready', 'generation_ended', 'message_received', 'character_message_rendered'].includes(value.event)).map(value => value.event)).toEqual(['impersonate_ready', 'generation_ended']);
        expect(await drained(proposals[0].requestId)).toMatchObject({ status: 'done', committed: false, drained: true });
    }, 20_000);

    test.each([false, true])('unsolicited impersonation tool calls remain observation-only without execution or recursion (stream=%s)', async stream => {
        configureTools({ stream }); providerTools('Checking records', stream);
        const { owner } = await admitted(capabilities), callbacks = [], proposals = [], publications = [];
        const tool = registerTool(), source = sourceHost(publications, { writeImpersonateInput() {} });
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, source, onReply: trustedParent(owner, callbacks, proposals) });
        await expect(browser.bridge.generateSourceOrdinary('impersonate')).rejects.toThrow('Provider requested tool execution');
        expect(tool.shouldRegister).not.toHaveBeenCalled(); expect(tool.action).not.toHaveBeenCalled();
        expect(callbacks.filter(value => ['sourceTools', 'toolBatch', 'sourceTranscript'].includes(value.kind))).toEqual([]);
        expect(proposals.map(value => value.type)).toEqual(['impersonate']); expect(calls).toBe(1); expect(bodies[0].tools ?? []).toEqual([]);
        expect(publications).toEqual([]); expect(readChat(file()).slice(1)).toEqual(initial.slice(1));
        expect(readChat(file())[0].chat_metadata.variables.ordinary_tool_round).toBe(1);
        expect(await drained(proposals[0].requestId)).toMatchObject({ committed: false, drained: true, toolCalls: [expect.objectContaining({ name: 'lookup' })] });
    }, 20_000);

    test.each(['visible', 'stealth', 'silent', 'review', 'declined', 'declined-empty'])('ordinary source group tool handoff: %s', async mode => {
        configureTools();
        const group = selectedGroup();
        Object.assign(group.group, { activation_strategy: 1, disabled_members: [] });
        fs.writeFileSync(group.groupFile, JSON.stringify(group.group));
        const live = mode !== 'review', stealth = mode === 'stealth' || mode === 'silent';
        const declined = mode === 'declined' || mode === 'declined-empty';
        const followup = !stealth && live;
        providerTools(mode === 'silent' || mode === 'declined-empty' ? '' : 'Checking records');
        const { owner } = await admitted(live ? capabilities : capabilities.filter(item => item !== 'live-chat'), { selection: group.selection });
        const callbacks = [], proposals = [], publications = [], speakers = [];
        const tool = registerTool({ stealth, shouldRegister() { speakers.push(browser.context.characterId); return true; } });
        const source = sourceHost(publications, {
            peekInput: () => 'Question', takeInput: jest.fn().mockReturnValueOnce('Question').mockReturnValue(''), shouldAutoContinue: async () => false,
            async publishOrdinaryTranscript(_id, payload, assertActive) {
                await assertActive();
                expect(payload.messages).toEqual(readChat(group.file).slice(payload.from + 1));
                publications.push(structuredClone(payload));
            },
        });
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, source,
            onReply: trustedParent(owner, callbacks, proposals, { approve: index => index === 0 || !declined }) });
        const result = browser.bridge.generateSourceOrdinary('normal', {});
        if (declined) await expect(result).rejects.toThrow();
        else if (!live) await expect(result).resolves.toBeUndefined();
        else expect(String(await result)).toBe('Final answer');
        const saved = readChat(group.file), record = await drained(proposals[0].requestId);
        expect(saved.filter(row => row.is_user).map(row => row.mes)).toEqual(['Question']);
        expect(record.committed).toBe(true); expect(group.records()).toHaveLength(1);
        expect(calls).toBe(declined || !live ? 1 : stealth ? 2 : 3);
        expect(tool.action).toHaveBeenCalledTimes(live ? 1 : 0);
        expect(proposals.map(item => item.text)).toEqual(!live ? ['Question'] : mode === 'visible' ? ['Question', '', ''] : ['Question', '']);
        expect(proposals.every(item => item.requestId === record.requestId && item.target.kind === 'group')).toBe(true);
        expect(callbacks.filter(item => item.kind === 'sourceTools').map(item => item.depth)).toEqual(!live ? [0] : declined ? [0, 1] : followup ? [0, 1, 0] : [0, 0]);
        expect(speakers).toEqual(!live ? [0] : declined ? [0, 0] : followup ? [0, 0, 1] : [0, 1]);
        expect(saved.filter(row => row.extra?.tool_invocations)).toHaveLength(followup ? 1 : 0);
        if (live) expect(JSON.parse(journal(record)).toolBatches[0].calls[0]).toMatchObject({ status: 'completed', result: 'Found record' });
        else { expect(publications).toEqual([]); expect(record.snapshot.requiresReview).toBe(true); }
        if (declined) {
            expect(record.groupProgress.completed).toEqual([]);
            expect(saved.at(-1).extra.tool_invocations[0].result).toBe('Found record');
            const index = mode === 'declined-empty' ? null : saved.length - 2;
            if (index !== null) expect(saved[index]).toMatchObject({ original_avatar: 'Aria.png', mes: 'Checking records' });
            expect(record.snapshot.messageIndex).toBe(index);
            clearGenerations();
            const restored = getGeneration(record.requestId, session.handle, directories);
            expect(restored.snapshot.messageIndex).toBe(index);
            expect(restored.groupProgress.completed).toEqual([]);
            expect(tool.action).toHaveBeenCalledTimes(1);
            expect(calls).toBe(1);
        } else {
            expect(record.groupProgress.sourceSkippedMembers).toEqual(mode === 'silent' ? ['Aria.png'] : []);
            const completed = record.groupProgress.completed;
            expect(completed.map(row => row.member)).toEqual(!live ? ['Aria.png'] : mode === 'silent' ? ['Bea.png'] : ['Aria.png', 'Bea.png']);
            for (const row of completed) expect(saved[row.messageIndex].original_avatar).toBe(row.member);
            if (live) expect(saved.at(-1)).toMatchObject({ original_avatar: 'Bea.png', mes: 'Final answer' });
            if (mode === 'visible') expect(JSON.stringify(bodies[1].messages)).toContain('Found record');
        }
    }, 30_000);

    test.each([['normal', 'Checking records'], ['regenerate', 'Checking records'], ['swipe', 'Checking records'], ['normal', '']])('ordinary registered function tools %s retains intermediary %j and rebuilds a separately consented normal round', async (type, text) => {
        configureTools(); providerTools(text);
        const { owner } = await admitted(capabilities), callbacks = [], proposals = [], publications = [];
        const action = jest.fn(async () => {
            const saved = readChat(file());
            if (text) {
                expect(saved.at(-1)).toMatchObject({ is_user: false, mes: text });
                expect(publications.at(-1)).toMatchObject({ intermediate: true });
            } else expect(saved.some(message => message.mes === '...')).toBe(false);
            expect(calls).toBe(1);
            return 'Found record';
        });
        const tool = registerTool({ action }), source = sourceHost(publications), starts = [], promptRounds = [];
        const browser = sourceBrowser(owner, (event, ...args) => {
            if (event === 'generation_started') starts.push(args);
            if (event === 'chat_completion_prompt_ready') {
                promptRounds.push(structuredClone(args[0].chat));
                expect(JSON.stringify(args[0].chat)).toContain(`Round=${promptRounds.length}`);
            }
        }, undefined, { functionTools: tool.registry, source, onReply: trustedParent(owner, callbacks, proposals) });
        const result = await browser.bridge.generateSourceOrdinary(type, {});
        expect(String(result)).toBe('Final answer');
        expect(starts.map(args => [args[0], args[2]])).toEqual([[type, false], ['normal', false]]);
        expect(starts.every(args => !Object.hasOwn(args[1], 'depth'))).toBe(true);
        expect(callbacks.filter(callback => callback.kind === 'sourceTools').map(callback => callback.depth)).toEqual([0, 1]);
        expect(source.takeInput).toHaveBeenCalledTimes(type === 'normal' ? 1 : 0);
        expect(tool.shouldRegister).toHaveBeenCalledTimes(2); expect(action).toHaveBeenCalledTimes(1);
        expect(tool.formatMessage).toHaveBeenCalledTimes(1); expect(calls).toBe(2);
        expect(proposals).toHaveLength(2);
        expect(proposals[1]).toMatchObject({ requestId: proposals[0].requestId, clientRequestId: proposals[0].clientRequestId, type: 'normal', text: '' });
        expect(proposals[1].approvalToken).not.toBe(proposals[0].approvalToken);
        expect(bodies.every(body => body.tools?.[0]?.function.name === 'lookup')).toBe(true);
        expect(JSON.stringify(bodies[0].messages)).toContain('Round=1');
        expect(JSON.stringify(bodies[1].messages)).toContain('Round=2');
        assertProtocol();
        const saved = readChat(file()), invocationRow = saved.find(message => Array.isArray(message.extra?.tool_invocations));
        expect(invocationRow).toMatchObject({ name: 'SillyTavern System', force_avatar: 'img/five.png', is_system: true, is_user: false, mes: expect.stringContaining('<summary>Tool calls: Lookup</summary>'), extra: { tool_invocations: [{ id: toolCall.id, name: 'lookup', displayName: 'Lookup', parameters: toolCall.function.arguments, result: 'Found record', error: false }] } });
        if (text) expect(saved[saved.indexOf(invocationRow) - 1]).toMatchObject({ mes: text, is_user: false });
        expect(saved.at(-1).mes).toBe('Final answer');
        expect(saved.filter(message => message.is_user).map(message => message.mes)).toEqual(type === 'normal' ? ['Question'] : []);
        expect(saved[0].chat_metadata.variables.ordinary_tool_round).toBe(2);
        expect(publications.some(payload => payload.intermediate && payload.messages.some(message => message.extra?.tool_invocations))).toBe(true);
        const record = await drained(proposals[0].requestId);
        expect(record).toMatchObject({ status: 'done', committed: true, drained: true });
        expect(records().map(record => record.requestId)).toEqual([record.requestId]);
        expect(JSON.parse(journal(record)).toolBatches[0].calls[0]).toMatchObject({ status: 'completed', result: 'Found record', attemptId: expect.any(String) });
        const start = browser.calls.find(call => call.operation === 'generation.start').args;
        expect(start.config).not.toHaveProperty('tools'); expect(start.config).not.toHaveProperty('client_tool_execution');
        await caller(owner)('generation.start', start);
        expect(await poll(caller(owner), start.invocationId)).toMatchObject({ state: 'done', observation: { requestId: record.requestId } });
        expect(action).toHaveBeenCalledTimes(1); expect(calls).toBe(2);
        for (const proposal of proposals) expect(journal(record)).not.toContain(proposal.approvalToken);
        expect(journal(record)).not.toContain(secret);
    }, 20_000);

    test.each(['', 'Silent preparation'])('ordinary registered function tools stealth returns undefined without a followup or hidden row (%j)', async text => {
        configureTools(); providerTools(text);
        const { owner } = await admitted(capabilities), callbacks = [], proposals = [], publications = [];
        const tool = registerTool({ stealth: true });
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, source: sourceHost(publications), onReply: trustedParent(owner, callbacks, proposals) });
        await expect(browser.bridge.generateSourceOrdinary('normal', {})).resolves.toBeUndefined();
        expect(calls).toBe(1); expect(proposals).toHaveLength(1);
        expect(tool.action).toHaveBeenCalledTimes(1); expect(tool.formatMessage).toHaveBeenCalledTimes(1);
        expect(browser.events.filter(event => event.event === 'generation_started')).toHaveLength(1);
        const saved = readChat(file());
        expect(saved.some(message => message.extra?.tool_invocations || message.mes === 'Looking for hello' || message.mes === 'Final answer')).toBe(false);
        if (text) expect(saved.at(-1).mes).toBe(text);
        else expect(saved.slice(1).filter(message => !message.is_user && !message.is_system).map(message => message.mes)).toEqual(['Greeting']);
        const record = await drained(proposals[0].requestId);
        expect(record.snapshot.sourceOrdinaryUndefined).toBe(true);
        expect(JSON.parse(journal(record)).toolBatches[0].calls[0]).toMatchObject({ status: 'completed', result: 'Found record' });
    }, 15_000);

    test('ordinary registered function tools accepts an empty eligible catalog without attempting an action', async () => {
        configureTools();
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, message: { content: 'Plain answer' }, finish_reason: 'stop' }] });
        const { owner } = await admitted(capabilities), callbacks = [], proposals = [], publications = [];
        const shouldRegister = jest.fn(() => false), tool = registerTool({ shouldRegister });
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, source: sourceHost(publications), onReply: trustedParent(owner, callbacks, proposals) });
        expect(String(await browser.bridge.generateSourceOrdinary('normal', {}))).toBe('Plain answer');
        expect(shouldRegister).toHaveBeenCalledTimes(1); expect(tool.action).not.toHaveBeenCalled();
        expect(callbacks.filter(callback => callback.kind === 'sourceTools').map(callback => callback.depth)).toEqual([0]);
        expect(callbacks.some(callback => callback.kind === 'toolBatch')).toBe(false);
        expect(bodies[0].tools ?? []).toEqual([]); expect(calls).toBe(1); expect(proposals).toHaveLength(1);
        expect(readChat(file()).at(-1).mes).toBe('Plain answer');
    }, 15_000);

    test.each(['o1-mini', 'gpt-5-chat-latest'])('ordinary registered catalog removed after predicates for %s', async model => {
        configureTools();
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: 'openai', openai_model: model, reverse_proxy: `${base}/provider/v1`, proxy_password: secret });
        writeSettings(directories, settings);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, message: { content: 'Plain answer' }, finish_reason: 'stop' }] });
        const { owner } = await admitted(capabilities), callbacks = [], proposals = [], publications = [], tool = registerTool();
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, source: sourceHost(publications), onReply: trustedParent(owner, callbacks, proposals) });
        expect(String(await browser.bridge.generateSourceOrdinary('normal', {}))).toBe('Plain answer');
        expect(tool.shouldRegister).toHaveBeenCalledTimes(1); expect(tool.action).not.toHaveBeenCalled();
        expect(callbacks.some(callback => callback.kind === 'toolBatch')).toBe(false);
        expect(bodies[0]).not.toHaveProperty('tools'); expect(bodies[0]).not.toHaveProperty('tool_choice');
        expect(calls).toBe(1); expect(proposals).toHaveLength(1);
        expect(readChat(file()).at(-1).mes).toBe('Plain answer');
    }, 15_000);

    test.each([
        ['continue', { type: 'continue' }], ['dryRun', { dryRun: true }],
        ['function_calling false', { functionCalling: false }], ['multiple choices', { n: 2 }], ['depth five', { depth: 5 }],
    ])('ordinary registered function tools excludes %s before registry getters or actions', async (_label, options) => {
        configureTools(options);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, message: { content: 'Plain answer' }, finish_reason: 'stop' }] });
        const { owner } = await admitted(capabilities), callbacks = [], proposals = [], publications = [], tool = registerTool();
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, source: sourceHost(publications), onReply: trustedParent(owner, callbacks, proposals) });
        await browser.bridge.generateSourceOrdinary(options.type ?? 'normal', options.depth === undefined ? {} : { depth: options.depth }, options.dryRun === true);
        expect(tool.shouldRegister).not.toHaveBeenCalled(); expect(tool.action).not.toHaveBeenCalled();
        expect(callbacks.some(callback => callback.kind === 'sourceTools' || callback.kind === 'toolBatch')).toBe(false);
        expect(calls).toBe(options.dryRun ? 0 : 1);
        for (const body of bodies) expect(body.tools ?? []).toEqual([]);
        if (options.dryRun) { expect(proposals).toEqual([]); expect(records()).toEqual([]); expect(readChat(file())).toEqual(initial); }
    }, 15_000);

    test('ordinary registered function tools stops registering at recursive depth five', async () => {
        configureTools(); providerTools();
        const { owner } = await admitted(capabilities), callbacks = [], proposals = [], publications = [], tool = registerTool();
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, source: sourceHost(publications), onReply: trustedParent(owner, callbacks, proposals) });
        expect(String(await browser.bridge.generateSourceOrdinary('normal', { depth: 4 }))).toBe('Final answer');
        expect(callbacks.filter(callback => callback.kind === 'sourceTools').map(callback => callback.depth)).toEqual([4]);
        expect(tool.shouldRegister).toHaveBeenCalledTimes(1); expect(tool.action).toHaveBeenCalledTimes(1);
        expect(bodies[0].tools).toEqual([definition]); expect(bodies[1].tools ?? []).toEqual([]);
        expect(proposals).toHaveLength(2); expect(records()).toHaveLength(1);
    }, 30_000);

    test('ordinary registered function tools declining the second provider consent retains completed actions and the partial transcript', async () => {
        configureTools(); providerTools();
        const { owner } = await admitted(capabilities), callbacks = [], proposals = [], publications = [], tool = registerTool();
        let partial;
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, source: sourceHost(publications),
            onReply: trustedParent(owner, callbacks, proposals, { approve(round) { if (round === 1) partial = readChat(file()); return round === 0; } }) });
        await expect(browser.bridge.generateSourceOrdinary('normal', {})).rejects.toThrow();
        expect(calls).toBe(1); expect(tool.action).toHaveBeenCalledTimes(1); expect(proposals).toHaveLength(2);
        expect(readChat(file())).toEqual(partial);
        expect(partial.at(-1)).toMatchObject({ is_system: true, extra: { tool_invocations: [{ result: 'Found record' }] } });
        expect(partial.some(message => message.mes === 'Checking records')).toBe(true);
        const record = await drained(proposals[0].requestId);
        expect(record.committed).toBe(true); expect(records()).toHaveLength(1);
        expect(JSON.parse(journal(record)).toolBatches[0].calls[0]).toMatchObject({ status: 'completed', result: 'Found record' });
        const previous = proposals[0];
        await request(consentRoute + 'decide', 'POST', { ...previous.binding, approvalToken: previous.approvalToken, approve: true });
        expect(calls).toBe(1); expect(tool.action).toHaveBeenCalledTimes(1); expect(readChat(file())).toEqual(partial);
    }, 30_000);

    test('ordinary registered function tools cancellation during an admitted action retains its attempt without a result or followup', async () => {
        configureTools(); providerTools();
        const { owner } = await admitted(capabilities), callbacks = [], proposals = [], publications = [];
        let entered, release;
        const enteredAction = new Promise(resolve => { entered = resolve; }), pendingAction = new Promise(resolve => { release = resolve; });
        const action = jest.fn(async () => { entered(); await pendingAction; return 'Too late'; });
        const tool = registerTool({ action });
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, source: sourceHost(publications), onReply: trustedParent(owner, callbacks, proposals) });
        const outcome = browser.bridge.generateSourceOrdinary('normal', {}).then(value => ({ value }), error => ({ error }));
        await enteredAction;
        const start = browser.calls.find(call => call.operation === 'generation.start').args;
        const before = readChat(file());
        try {
            expect(await caller(owner)('generation.cancel', start)).toMatchObject({ stopped: true });
            await drained(proposals[0].requestId);
        } finally { release(); }
        expect((await outcome).error).toBeDefined();
        const record = await drained(proposals[0].requestId), attempt = JSON.parse(journal(record)).toolBatches[0].calls[0];
        expect(attempt.attemptId).toEqual(expect.any(String)); expect(attempt).not.toHaveProperty('result');
        expect(attempt.status).not.toBe('completed');
        // Remote cancellation can race the browser's next poll; late receipts must be rejected, not persisted.
        expect(calls).toBe(1); expect(action).toHaveBeenCalledTimes(1); expect(proposals).toHaveLength(1);
        expect(readChat(file())).toEqual(before); expect(records()).toHaveLength(1);
        expect(before.at(-1).mes).toBe('Checking records');
    }, 15_000);

    test('ordinary registered function tools without live-chat approval stops for review before running the action', async () => {
        configureTools(); providerTools();
        const { owner } = await admitted(capabilities.filter(capability => capability !== 'live-chat'));
        const callbacks = [], proposals = [], publications = [], tool = registerTool();
        const browser = sourceBrowser(owner, undefined, undefined, { functionTools: tool.registry, source: sourceHost(publications), onReply: trustedParent(owner, callbacks, proposals) });
        await browser.bridge.generateSourceOrdinary('normal', {});
        expect(calls).toBe(1); expect(tool.action).not.toHaveBeenCalled(); expect(proposals).toHaveLength(1);
        expect(publications).toEqual([]); expect(readChat(file()).at(-1).mes).toBe('Checking records');
        const record = await drained(proposals[0].requestId);
        expect(record).toMatchObject({ committed: true, snapshot: { requiresReview: true } });
        const start = browser.calls.find(call => call.operation === 'generation.start').args;
        expect((await rpc(owner, 'generation.poll', { invocationId: start.invocationId })).body.result).toMatchObject({ state: 'done', requiresReview: true });
        expect((await rpc(owner, 'generation.start', invocation({ type: 'normal', input: 'Again', dryRun: false }, 'sourceOrdinary'))).status).toBe(409);
    }, 15_000);

    test('ordinary registered function tools streams an intermediate finish with swipe counters before reconstructing the next prompt', async () => {
        configureTools({ stream: true }); providerTools('Checking records', true);
        const { owner } = await admitted(capabilities);
        const tool = registerTool(), seen = [], proposals = [], publications = [], lifecycle = [], drafts = new Map();
        let controlsActive = false;
        const finishSwipes = jest.fn(id => {
            lifecycle.push({ phase: 'counter', id, text: drafts.get(id).mes, controlsActive });
        });
        const browser = sourceBrowser(owner, async (event, id) => {
            if (event === 'character_message_rendered' && drafts.has(id)) lifecycle.push({ phase: 'rendered', id });
        }, undefined, {
            functionTools: tool.registry,
            onReply: trustedParent(owner, seen, proposals),
            source: sourceHost(publications, {
                deactivateSendButtons() { controlsActive = true; },
                activateSendButtons() { controlsActive = false; },
                stream: {
                    begin(_owner, { from, messages }) {
                        for (const [index, message] of messages.entries()) drafts.set(from + index, structuredClone(message));
                        return from + messages.length - 1;
                    },
                    end() {},
                    getMessage: id => drafts.get(id),
                    createReasoningHandler: () => ({
                        reasoning: '', type: null, initContinue() {}, updateReasoning() { return false; },
                        async process() {}, updateDom() {}, async finish() {}, getDuration: () => null,
                    }),
                    withSignal: async (_signal, run) => run(),
                    settings: async () => ({ fps: 1, fadeIn: false, countTokens: false }),
                    format: text => text,
                    render() {}, timer() {}, countTokens: async () => 0,
                    finishCodeBlocks() {}, parseSwipes() {}, hideSwipes() {}, finishSwipes, scroll() {},
                },
            }),
        });
        expect(String(await browser.bridge.generateSourceOrdinary('normal', {}))).toBe('Final answer');
        expect(seen.filter(callback => callback.kind === 'sourceStream' && callback.payload.phase === 'finish').map(callback => callback.payload.intermediate === true)).toEqual([true, false]);
        expect(seen.filter(callback => callback.event === 'generation_started').map(callback => callback.args[0])).toEqual(['normal', 'normal']);
        expect(lifecycle).toEqual([
            { phase: 'rendered', id: 2 },
            { phase: 'counter', id: 2, text: 'Checking records', controlsActive: true },
            { phase: 'rendered', id: 4 },
            { phase: 'counter', id: 4, text: 'Final answer', controlsActive: false },
        ]);
        expect(tool.action).toHaveBeenCalledTimes(1); expect(calls).toBe(2); assertProtocol();
        expect(proposals[1].requestId).toBe(proposals[0].requestId); expect(records()).toHaveLength(1);
        expect(readChat(file()).slice(-3).map(message => message.mes)).toEqual(['Checking records', expect.stringContaining('<summary>Tool calls: Lookup</summary>'), 'Final answer']);
        expect(publications.filter(value => value.fromStream).map(value => value.intermediate === true)).toEqual([true, false]);
        expect(JSON.parse(journal(await drained(proposals[0].requestId))).toolBatches[0].calls[0]).toMatchObject({ status: 'completed', result: 'Found record' });
        const start = browser.calls.find(call => call.operation === 'generation.start').args;
        const result = (await rpc(owner, 'generation.poll', { invocationId: start.invocationId })).body.result;
        expect(result).toMatchObject({ state: 'done', result: 'Final answer', observation: { committed: true, drained: true } });
        expect((await rpc(owner, 'generation.start', start)).status).toBe(200);
        expect((await rpc(owner, 'generation.poll', { invocationId: start.invocationId })).body.result).toEqual(result);
        expect(finishSwipes).toHaveBeenCalledTimes(2); expect(tool.action).toHaveBeenCalledTimes(1); expect(calls).toBe(2);
    }, 20_000);
});
async function drained(requestId) {
    await eventually(() => getGeneration(requestId, session.handle, directories)?.drained === true);
    return getGeneration(requestId, session.handle, directories);
}
function configureQuietContext({ description = 'Native character', persona = 'Native persona' } = {}) {
    const settings = readSettings(directories);
    Object.assign(settings.oai_settings, {
        openai_max_context: 4096, openai_max_tokens: 111, stream_openai: true, n: 5, show_thoughts: true, new_chat_prompt: '',
        prompts: [{ identifier: 'main', role: 'system', content: 'Native main', system_prompt: true }],
        prompt_order: [{ character_id: 100001, order: ['main', 'charDescription', 'personaDescription', 'worldInfoBefore', 'worldInfoAfter', 'chatHistory'].map(identifier => ({ identifier, enabled: true })) }],
    });
    settings.power_user = { ...settings.power_user, persona_description: persona, persona_description_position: 0 };
    writeSettings(directories, settings);
    fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(pngImageBytes, JSON.stringify({ name: 'Aria', description })));
    return settings;
}
function configureNamedMacroPreset({ jailbreak = 'seen={{getvar::named_effect}}', inChat = [] } = {}) {
    const name = 'Ordered macro state';
    const prompts = [
        ...inChat.map(prompt => ({ role: 'system', system_prompt: false, injection_position: 1, injection_depth: 0, ...prompt })),
        { identifier: 'main', role: 'system', system_prompt: true, content: '{{setvar::named_effect::ok}}{{setglobalvar::named_global::initial}}{{incvar::named_count}}{{incglobalvar::named_count}}FIRST' },
        { identifier: 'jailbreak', role: 'system', system_prompt: true, content: jailbreak },
        { identifier: 'charDescription', role: 'system', marker: true },
        { identifier: 'chatHistory', role: 'system', marker: true },
    ];
    fs.writeFileSync(path.join(directories.openAI_Settings, `${name}.json`), JSON.stringify({
        prompts, prompt_order: [{ character_id: 100001, order: prompts.map(prompt => ({ identifier: prompt.identifier, enabled: true })) }],
    }));
    return name;
}
describe('source disconnected Generate observation', () => {
    test.each(['normal', 'regenerate', 'continue', 'swipe', 'quiet', 'wrapper'])('%s returns before draft/file handoff, consent or admission', async method => {
        configureQuietContext();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner);
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const start = method === 'wrapper' ? invocation({ quietPrompt: 'Offline' }, 'sourceQuiet') : invocation({ type: method, input: 'Keep draft', dryRun: false }, 'sourceOrdinary');
        await call('generation.start', start);
        const seen = [], observation = await drive(call, start, value => { seen.push(value.event ?? value.kind); return eventAck(value); }, value => value.kind === 'sourceConnection');
        expect(seen).toEqual(['generation_started', ...(['normal', 'continue'].includes(method) ? ['sourceOrdinaryCommands'] : []), 'GENERATION_AFTER_COMMANDS']);
        expect(records()).toEqual([]); expect(await poll(call, start.invocationId)).toEqual(observation);
        for (const value of [null, 0, 'false', {}]) expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: observation.callbackId, ok: true, value })).status).toBe(400);
        const receipt = await acknowledge(call, start.invocationId, observation, false);
        expect(await acknowledge(call, start.invocationId, observation, false)).toEqual(receipt);
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: observation.callbackId, ok: true, value: true })).status).toBe(409);
        expect(await drive(call, start)).toEqual({ state: 'done' });
        expect(records()).toEqual([]); expect(calls).toBe(0); expect(modelCalls).toBe(0);
        expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });
});


describe('source direct quiet Generate', () => {
    const quiet = (options, dryRun = false) => invocation({ type: 'quiet', ...(options === undefined ? {} : { options }), input: '', dryRun }, 'sourceOrdinary');
    const forbiddenCallbacks = ['sourceOrdinaryCommands', 'sourceOrdinaryInput', 'sourceConsent'];

    test.each([undefined, { quiet_prompt: 'Direct {{char}}' }, { automatic_trigger: true, force_name2: false, quiet_prompt: 'Direct {{char}}', quietToLoud: true, skipWIAN: false, force_chid: null, quietImage: null, quietName: 'Not a lifecycle field', jsonSchema: null, depth: 0 }])('direct options retain caller lifecycle presence and await exact output without send approval %#', async options => {
        configureQuietContext();
        const text = '<think>Retained reasoning markup</think>Complete. unfinished';
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: text, reasoning_content: 'Provider reasoning' } }] });
        const { owner, grant } = await admitted(), call = caller(owner), start = quiet(options);
        expect(grant.capabilities).not.toContain('send');
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const lifecycleOptions = Object.fromEntries(Object.entries(options ?? {}).filter(([key]) => !['quietName', 'jsonSchema', 'depth'].includes(key)));
        await call('generation.start', start);
        const seen = [];
        const result = await drive(call, start, value => {
            seen.push(value.event ?? value.kind);
            expect(forbiddenCallbacks).not.toContain(value.kind);
            if (['generation_started', 'GENERATION_AFTER_COMMANDS'].includes(value.event)) {
                expect(value.args).toEqual(['quiet', lifecycleOptions, false]);
                expect(records()).toEqual([]); expect(calls).toBe(0);
            }
            if (value.event === 'chat_completion_prompt_ready') {
                expect(value.args[0].dryRun).toBe(false);
                expect(value.args[0].chat.some(row => row.content === 'Greeting')).toBe(true);
                if (options?.quiet_prompt) expect(JSON.stringify(value.args[0].chat)).toContain('Direct Aria');
                value.args[0].chat.push({ role: 'system', content: 'Direct prompt listener edit' });
            }
            if (value.event === 'chat_completion_settings_ready') {
                expect(value.args[0].stream).toBe(false); expect(value.args[0]).not.toHaveProperty('n');
                expect(JSON.stringify(value)).not.toContain(secret);
                value.args[0].temperature = 0.23;
            }
            if (value.kind === 'sourceOutput') {
                expect(value).toMatchObject({ sourceQuiet: true, text, reasoning: 'Provider reasoning', quietToLoud: options?.quietToLoud ?? false, trimToSentence: false, removeReasoning: false });
                expect(value).not.toHaveProperty('schema');
                expect(records()[0].status).not.toBe('done');
                return value.text;
            }
            return eventAck(value);
        });
        expect(result).toMatchObject({ state: 'done', result: text, observation: { committed: false, drained: true } });
        expect(seen.filter(event => ['generation_started', 'GENERATION_AFTER_COMMANDS'].includes(event))).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS']);
        expect(seen.filter(event => ['chat_completion_prompt_ready', 'generate_after_data', 'chat_completion_settings_ready'].includes(event))).toEqual(['chat_completion_prompt_ready', 'generate_after_data', 'chat_completion_settings_ready']);
        expect(seen).toContain('sourceControls'); expect(seen).toContain('sourceOutput');
        expect(bodies).toEqual([expect.objectContaining({ stream: false, temperature: 0.23, messages: expect.arrayContaining([{ role: 'system', content: 'Direct prompt listener edit' }]) })]);
        expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(await drained(result.observation.requestId)).toMatchObject({ type: 'quiet', text, reasoning: 'Provider reasoning', committed: false, snapshot: { sourceRawResult: text } });
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result); expect(calls).toBe(1);
    }, 15000);

    test('generateQuietPrompt still supplies wrapper defaults and its separate outer cleanup policy', async () => {
        configureQuietContext();
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: '<think>Wrapper reasoning</think>Complete. unfinished' } }] });
        const { owner } = await admitted(), call = caller(owner), start = invocation({ quietPrompt: 'Wrapper', trimToSentence: true }, 'sourceQuiet');
        await call('generation.start', start);
        const result = await drive(call, start, value => {
            if (['generation_started', 'GENERATION_AFTER_COMMANDS'].includes(value.event)) expect(value.args).toEqual(['quiet', { force_name2: true, quiet_prompt: 'Wrapper', quietToLoud: false, skipWIAN: false, force_chid: null, quietImage: null }, false]);
            if (value.kind === 'sourceOutput') {
                expect(value).toMatchObject({ sourceQuiet: true, removeReasoning: true, trimToSentence: true });
                return 'Complete.';
            }
            return eventAck(value);
        });
        expect(result).toMatchObject({ state: 'done', result: 'Complete.', observation: { committed: false } });
        expect(calls).toBe(1); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each([['{ "answer": 7 }', false, '{"answer":7}'], ['not JSON', false, '{}'], ['not JSON', true, 'not JSON']])('direct jsonSchema extracts %j with returnInvalid=%s before output cleanup', async (text, returnInvalid, extracted) => {
        configureQuietContext();
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: text, reasoning_content: 'Not schema output' } }] });
        const { owner } = await admitted(), call = caller(owner), start = quiet({ quiet_prompt: 'Schema', jsonSchema: { name: 'Answer', value: { type: 'object' }, strict: false, returnInvalid } });
        await call('generation.start', start);
        const result = await drive(call, start, value => {
            expect(forbiddenCallbacks).not.toContain(value.kind);
            if (['generation_started', 'GENERATION_AFTER_COMMANDS'].includes(value.event)) expect(value.args).toEqual(['quiet', { quiet_prompt: 'Schema' }, false]);
            if (value.kind === 'sourceOutput') {
                expect(value).toMatchObject({ sourceQuiet: true, schema: true, text: extracted, reasoning: '', removeReasoning: false, trimToSentence: false });
                return value.text;
            }
            return eventAck(value);
        });
        expect(result).toMatchObject({ state: 'done', result: extracted, observation: { committed: false, drained: true } });
        expect(bodies[0].response_format).toEqual({ type: 'json_schema', json_schema: { name: 'Answer', schema: { type: 'object' }, strict: false } });
        expect(calls).toBe(1); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each([{ value: { type: 'object' } }, { name: 'Invalid name', value: {} }, { name: 'Answer', value: { type: 'object' }, strict: 'false' }])('malformed direct schema fails validation without dispatch or macro publication %#', async jsonSchema => {
        configureQuietContext(); const { owner } = await admitted(), call = caller(owner);
        const start = quiet({ quiet_prompt: '{{setvar::invalid_schema::forbidden}}{{setglobalvar::invalid_schema::forbidden}}Question', jsonSchema });
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        await call('generation.start', start);
        expect(await drive(call, start)).toMatchObject({ state: 'error', error: { code: 'validation' } });
        expect(records()).toEqual([]); expect(calls).toBe(0); expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test.each([1, 5, 999999])('source recursive depth direct quiet ignores positive depth=%s without input, commands or send consent', async depth => {
        configureQuietContext();
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Recursive quiet reply' } }] });
        const { owner, grant } = await admitted(), call = caller(owner);
        const start = invocation({ type: 'quiet', options: { depth, quiet_prompt: 'Quiet {{char}}' }, input: '/echo pending textarea', dryRun: false }, 'sourceOrdinary');
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), before = fs.readFileSync(file), seen = [];
        expect(grant.capabilities).not.toContain('send');
        await call('generation.start', start);
        const result = await drive(call, start, value => {
            seen.push(value.event ?? value.kind);
            expect(forbiddenCallbacks).not.toContain(value.kind);
            if (['generation_started', 'GENERATION_AFTER_COMMANDS'].includes(value.event)) expect(value.args).toEqual(['quiet', { quiet_prompt: 'Quiet {{char}}' }, false]);
            return value.kind === 'sourceOutput' ? value.text : eventAck(value);
        });
        expect(result).toMatchObject({ state: 'done', result: 'Recursive quiet reply', observation: { committed: false, drained: true } });
        expect(seen).toContain('sourceOutput'); expect(calls).toBe(1);
        expect(JSON.stringify(bodies[0].messages)).toContain('Quiet Aria'); expect(JSON.stringify(bodies[0].messages)).not.toContain(start.config.input);
        expect(await drained(result.observation.requestId)).toMatchObject({ type: 'quiet', committed: false, providerDispatched: true });
        expect(fs.readFileSync(file)).toEqual(before);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result); expect(calls).toBe(1);
    }, 15000);

    test.each(['character', 'group'])('direct dry quiet %s is a mutable read-only preview without credentials, admission or effects', async target => {
        configureQuietContext({ description: '{{setvar::dry_direct::forbidden}}{{setglobalvar::dry_direct::forbidden}}Dry character' });
        const group = target === 'group' ? selectedGroup({ headerless: false }) : undefined;
        if (group) {
            group.group.members = ['Missing.png', 'Bea.png', 'Aria.png'];
            fs.writeFileSync(group.groupFile, JSON.stringify(group.group));
        }
        const { SECRET_KEYS, deleteSecret } = await import('../dist/src/endpoints/secrets.js');
        deleteSecret({ root }, SECRET_KEYS.CUSTOM);
        const settings = readSettings(directories); settings.oai_settings.custom_url = 'invalid-provider-url'; writeSettings(directories, settings);
        const { owner } = await admitted(undefined, { selection: group?.selection ?? selection }), call = caller(owner);
        const file = group?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl'), before = fs.readFileSync(file), saved = fs.readFileSync(path.join(root, 'settings.json')), descriptor = group && fs.readFileSync(group.groupFile);
        const start = quiet({ quiet_prompt: '{{setvar::dry_instruction::forbidden}}{{setglobalvar::dry_instruction::forbidden}}char={{char}};end', force_chid: 99999, quietToLoud: true, jsonSchema: { invalid: '{{incglobalvar::dry_schema}}' }, depth: 99999 }, true), seen = [];
        await call('generation.start', start);
        const result = await drive(call, start, value => {
            seen.push(value.event ?? value.kind);
            expect([...forbiddenCallbacks, 'sourceControls', 'sourceInput', 'sourceOutput', 'sourceEmptyGroup']).not.toContain(value.kind);
            expect(value.event).not.toBe('chat_completion_settings_ready');
            if (['generation_started', 'GENERATION_AFTER_COMMANDS'].includes(value.event)) expect(value.args).toEqual(['quiet', { quiet_prompt: start.config.options.quiet_prompt, force_chid: 99999, quietToLoud: true }, true]);
            if (value.kind === 'sourceGroupSelection') expect(value.index).toBe(0);
            if (value.event === 'chat_completion_prompt_ready') {
                expect(value.args[0].dryRun).toBe(true);
                expect(JSON.stringify(value.args[0].chat)).toContain(target === 'group' ? 'char=;end' : 'char=Aria;end');
                expect(value.args[0].chat.some(row => typeof row.content === 'string' && row.content.includes(group ? 'Group greeting at index zero' : 'Greeting'))).toBe(true);
                value.args[0].chat.push({ role: 'system', content: 'Direct dry listener edit' });
            }
            if (value.event === 'generate_after_data') {
                expect(value.args[1]).toBe(true); expect(value.args[0].prompt).toContainEqual({ role: 'system', content: 'Direct dry listener edit' });
            }
            return eventAck(value);
        });
        expect(result).toEqual({ state: 'done' });
        expect(seen).toContain('chat_completion_prompt_ready'); expect(seen).toContain('generate_after_data'); expect(seen.includes('sourceGroupSelection')).toBe(Boolean(group));
        expect(calls).toBe(0); expect(modelCalls).toBe(0); expect(authorizations).toEqual([]); expect(records()).toEqual([]); if (group) expect(group.records()).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(saved); if (group) expect(fs.readFileSync(group.groupFile)).toEqual(descriptor);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result); expect(calls).toBe(0);
    });

    test.each(['selected', 'nonmember'])('direct group quiet %s uses existing single-speaker lifecycle without a reply append', async mode => {
        configureQuietContext(); const group = selectedGroup({ headerless: false });
        fs.writeFileSync(path.join(directories.characters, 'Outsider.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Outsider', description: 'Outside group' })));
        const speaker = mode === 'nonmember' ? 'Outsider' : 'Aria', index = mode === 'nonmember' ? 2 : 0;
        const options = { automatic_trigger: true, quiet_prompt: 'Direct speaker={{char}}', quietToLoud: true, skipWIAN: true, force_name2: false, depth: 999999, ...(mode === 'nonmember' ? { force_chid: index } : {}) };
        const lifecycleOptions = Object.fromEntries(Object.entries(options).filter(([key]) => key !== 'depth'));
        const nested = { automatic_trigger: false, quiet_prompt: options.quiet_prompt, ...(mode === 'nonmember' ? { force_chid: index } : {}) };
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Group quiet. unfinished', reasoning_content: 'Group reasoning' } }] });
        const { owner, grant } = await admitted(undefined, { selection: group.selection }), call = caller(owner), start = quiet(options), events = [], lifecycle = [];
        expect(grant.capabilities).not.toContain('send');
        const before = fs.readFileSync(group.file), descriptor = fs.readFileSync(group.groupFile);
        await call('generation.start', start);
        const result = await drive(call, start, value => {
            events.push(value.event ?? value.kind); expect([...forbiddenCallbacks, 'sourceControls', 'sourceInput']).not.toContain(value.kind);
            if (value.event === 'generation_started') lifecycle.push(value.args);
            if (value.event === 'GENERATION_AFTER_COMMANDS') expect(value.args).toEqual(['quiet', lifecycle.length === 1 ? lifecycleOptions : nested, false]);
            if (value.event === 'group_member_drafted') expect(value.args).toEqual([index]);
            if (value.kind === 'sourceOutput') {
                expect(value).toMatchObject({ sourceQuiet: true, sourceGroup: true, quietToLoud: false, removeReasoning: false, trimToSentence: false, text: 'Group quiet. unfinished', reasoning: 'Group reasoning' });
                return value.text;
            }
            return eventAck(value);
        });
        expect(lifecycle).toEqual([['quiet', lifecycleOptions, false], ['quiet', nested, false]]);
        expect(events.slice(0, 6)).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS', 'group_wrapper_started', 'group_member_drafted', 'generation_started', 'GENERATION_AFTER_COMMANDS']); expect(events.at(-1)).toBe('group_wrapper_finished');
        expect(events.filter(event => ['chat_completion_prompt_ready', 'generate_after_data', 'chat_completion_settings_ready'].includes(event))).toEqual(['chat_completion_prompt_ready', 'generate_after_data', 'chat_completion_settings_ready']);
        expect(result).toMatchObject({ state: 'done', result: 'Group quiet. unfinished', observation: { committed: false, drained: true } });
        expect(JSON.stringify(bodies[0].messages)).toContain(`Direct speaker=${speaker}`);
        expect(fs.readFileSync(group.file)).toEqual(before); expect(fs.readFileSync(group.groupFile)).toEqual(descriptor); expect(calls).toBe(1);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result); expect(calls).toBe(1);
    }, 15000);

    test('direct group noactivation uses the authorized textarea publication and retires approval, never appending a reply', async () => {
        const group = emptyActivationGroup({ headerless: false });
        const attachment = { url: '/user/files/quiet-notes.txt', name: 'quiet-notes.txt', size: 11, created: 123 };
        fs.writeFileSync(path.join(directories.files, attachment.name), 'Quiet notes');
        const { owner } = await admitted(undefined, { selection: group.selection });
        const call = async (operation, args) => {
            const response = await rpc(owner, operation, args);
            expect(response).toMatchObject({ status: 200, body: { status: 'done' } });
            return response.body.result;
        };
        const start = quiet({ automatic_trigger: true, quiet_prompt: '{{setvar::not_textarea::forbidden}}Not textarea', quietToLoud: true }), seen = [];
        await call('generation.start', start);
        const result = await drive(call, start, value => {
            seen.push(value.event ?? value.kind); expect(forbiddenCallbacks).not.toContain(value.kind);
            if (value.kind === 'sourceInput') return { ...preparedGroupInput('Actual group textarea'), files: [attachment] };
            if (value.kind === 'sourceOutput') {
                expect(value).toMatchObject({ sourceQuiet: true, sourceNoActivation: true, text: '', reasoning: '', quietToLoud: false, removeReasoning: false, trimToSentence: false });
                return '';
            }
            return eventAck(value);
        });
        expect(seen).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS', 'sourceInput', 'sourceOutput']);
        expect(result).toMatchObject({ state: 'done', result: '', requiresReview: true, observation: { committed: true, drained: true } });
        const saved = readChat(group.file);
        expect(saved.slice(1, -1)).toEqual(group.rows.slice(1)); expect(saved.at(-1)).toMatchObject({ is_user: true, mes: 'Actual group textarea', extra: { files: [attachment] } });
        expect(saved[0].chat_metadata.variables).toEqual({ initial: 'kept' });
        expect(await drained(result.observation.requestId)).toMatchObject({ providerDispatched: false, snapshot: { sourceQuietUserMessage: { state: 'committed' }, sourceUiLifecycle: { performed: false, reason: 'approval-required' } } });
        expect(await poll(call, start.invocationId)).toEqual(result); expect((await rpc(owner, 'generation.start', start)).status).toBe(409);
        expect(calls).toBe(0); expect(readChat(group.file)).toEqual(saved);
    });

    test.each([undefined, ''])('direct zero-member group preserves %j presentation without inventing provider or transcript authority', async output => {
        const group = selectedGroup({ headerless: false }); group.group.members = []; group.group.disabled_members = [];
        fs.writeFileSync(group.groupFile, JSON.stringify(group.group));
        const { owner } = await admitted(undefined, { selection: group.selection }), call = caller(owner), start = quiet({ quiet_prompt: '{{setvar::empty_direct::forbidden}}Ignored', force_chid: 99999 }), seen = [];
        const before = fs.readFileSync(group.file);
        await call('generation.start', start);
        const result = await drive(call, start, value => { seen.push(value.event ?? value.kind); return value.kind === 'sourceEmptyGroup' ? output : eventAck(value); });
        expect(seen).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS', 'sourceEmptyGroup']);
        expect(result).toMatchObject({ state: 'done', observation: { committed: false, drained: true } });
        if (output === undefined) expect(result).not.toHaveProperty('result'); else expect(result.result).toBe(output);
        expect(await drained(result.observation.requestId)).toMatchObject({ providerDispatched: false, snapshot: { sourceQuietEmptyGroup: { state: 'rendered' } } });
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result);
        expect(calls).toBe(0); expect(fs.readFileSync(group.file)).toEqual(before);
    });

    test.each(['generation_started', 'generate_after_data', 'chat_completion_settings_ready', 'sourceOutput'])('direct quiet cancellation at %s fences late ACK, macro effects and duplicate start', async phase => {
        configureQuietContext();
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Cancelled direct output' } }] });
        const { owner } = await admitted(), call = caller(owner), start = quiet({ depth: 5, quiet_prompt: 'No late direct effects' });
        await call('generation.start', start);
        const pending = await drive(call, start, undefined, value => (value.event ?? value.kind) === phase);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(pending);
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result, binding = { invocationId: start.invocationId, callbackId: pending.callbackId };
        expect(await call('generation.cancel', start)).toMatchObject({ stopped: true });
        expect(await drive(call, start)).toMatchObject({ state: 'error' });
        expect((await rpc(owner, 'generation.ack', { ...binding, ok: true, ...(phase === 'sourceOutput' ? { value: 'Late output' } : {}) })).status).toBe(409);
        for (const scope of ['chat', 'global']) expect((await rpc(owner, 'macro.commit', { scope, expectedRevision: snapshot[scope].revision, variables: { forbidden: true }, generation: binding })).body.error?.code).toBe('conflict');
        await call('generation.start', start); expect((await poll(call, start.invocationId)).state).toBe('error');
        expect(calls).toBe(phase === 'sourceOutput' ? 1 : 0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        if (records().length) expect(await drained(records()[0].requestId)).toMatchObject({ status: 'cancelled', committed: false });
    });
    test.each([['selected', 'generate_after_data'], ['selected', 'chat_completion_settings_ready'], ['selected', 'sourceOutput'], ['noactivation', 'sourceInput'], ['noactivation', 'sourceOutput'], ['empty', 'sourceEmptyGroup']])('direct group %s cancellation at %s cannot publish late callbacks or replay', async (mode, phase) => {
        configureQuietContext();
        const group = mode === 'noactivation' ? emptyActivationGroup({ headerless: false }) : selectedGroup({ headerless: false });
        if (mode === 'empty') { group.group.members = []; fs.writeFileSync(group.groupFile, JSON.stringify(group.group)); }
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Never publish a late reply' } }] });
        const { owner } = await admitted(undefined, { selection: group.selection }), call = caller(owner), start = quiet({ quiet_prompt: 'Cancelled group instruction' });
        const before = fs.readFileSync(group.file);
        await call('generation.start', start);
        const pending = await drive(call, start, value => value.kind === 'sourceInput' ? preparedGroupInput('Never append this textarea') : eventAck(value), value => (value.event ?? value.kind) === phase);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(pending);
        expect(await call('generation.cancel', start)).toMatchObject({ stopped: true });
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'error', observation: { status: 'cancelled', committed: false, drained: true } });
        const late = phase === 'sourceInput' ? preparedGroupInput('Late textarea') : phase === 'sourceOutput' ? (mode === 'noactivation' ? '' : 'Late reply') : eventAck(pending);
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: pending.callbackId, ok: true, ...(late === undefined ? {} : { value: late }) })).status).toBe(409);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result);
        expect(calls).toBe(mode === 'selected' && phase === 'sourceOutput' ? 1 : 0);
        expect(fs.readFileSync(group.file)).toEqual(before);
    }, 15000);


    test('direct quiet cannot acquire generation or its data dependency from the method name', async () => {
        const fixture = await admitted(['dom', 'network', 'data']);
        expect(await rpc(fixture.owner, 'generation.start', quiet())).toMatchObject({ status: 403, body: { error: { code: 'confirmation_required' } } });
        expect(await request('/tavern-helper/browser/grant', 'PUT', { expectedRevision: fixture.grant.revision, expectedPlanDigest: fixture.plan.planDigest, selection: fixture.plan.plan.selection, confirmExecution: true, capabilities: ['dom', 'network', 'generation'] })).toMatchObject({ status: 422, body: { error: { code: 'unsupported' } } });
        expect(calls).toBe(0); expect(records()).toEqual([]);
    });
});

describe('source quiet final data', () => {
    test.each(['sourceQuiet', 'sourceOrdinary'])('%s validates the final-data boundary and carries mutation or replacement through settings exactly once', async method => {
        const configured = configureQuietContext(); configured.oai_settings.media_inlining = true; writeSettings(directories, configured);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Final-data reply' } }] });
        const { owner } = await admitted(), call = caller(owner);
        const start = invocation(method === 'sourceQuiet' ? { quietPrompt: 'Wrapper question' } : { type: 'quiet', options: { quiet_prompt: 'Direct question' }, input: '', dryRun: false }, method);
        const before = fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl')), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const readyEdit = { role: 'system', content: 'Final-data inherited prompt edit' };
        const finalEdit = { role: 'user', content: [{ type: 'text', text: 'Final-data safe image' }, { type: 'image_url', image_url: { url: pngImageURL, detail: 'low' } }] };
        await call('generation.start', start);
        const seen = [];
        const pending = await drive(call, start, value => {
            if (value.event === 'chat_completion_prompt_ready') {
                seen.push(value.event); value.args[0].chat.push(readyEdit);
            }
            return eventAck(value);
        }, value => value.event === 'generate_after_data');
        seen.push(pending.event);
        expect(pending.args).toEqual([{ prompt: expect.arrayContaining([readyEdit]) }, false]);
        expect(Object.keys(pending.args[0])).toEqual(['prompt']);
        expect(JSON.stringify(pending)).not.toContain(secret); expect(JSON.stringify(pending)).not.toContain(`${base}/provider`);
        expect(calls).toBe(0);
        const invalidArgs = [
            [{ prompt: pending.args[0].prompt }, true],
            [{ prompt: pending.args[0].prompt, temperature: 0.1 }, false],
            [{ prompt: [{ role: 'assistant', content: '', tool_calls: [] }] }, false],
            [{ prompt: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://media.invalid/not-fetched.png' } }] }] }, false],
            [{ prompt: [{ role: 'user', content: Array.from({ length: 513 }, () => ({ type: 'text', text: '' })) }] }, false],
        ];
        for (const args of invalidArgs) {
            const rejected = await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: pending.callbackId, ok: true, value: { args } });
            expect(rejected.status).not.toBe(200); expect(rejected.body.error.code).toBe('validation');
            expect(await poll(call, start.invocationId)).toEqual(pending); expect(calls).toBe(0);
        }
        if (method === 'sourceQuiet') pending.args[0].prompt.push(finalEdit);
        else pending.args[0].prompt = [...pending.args[0].prompt, finalEdit];
        const accepted = eventAck(pending), binding = { invocationId: start.invocationId, callbackId: pending.callbackId };
        await acknowledge(call, start.invocationId, pending, accepted);
        const result = await drive(call, start, async value => {
            if (value.event === 'chat_completion_settings_ready') {
                seen.push(value.event); expect(value.args[0].messages).toEqual(expect.arrayContaining([readyEdit, finalEdit]));
                expect(JSON.stringify(value)).not.toContain(secret); expect(calls).toBe(0);
                expect((await rpc(owner, 'generation.ack', { ...binding, ok: true, value: accepted })).status).toBe(200);
                expect((await rpc(owner, 'generation.ack', { ...binding, ok: true, value: { args: [{ prompt: [] }, false] } })).status).toBe(409);
            }
            return value.kind === 'sourceOutput' ? value.text : eventAck(value);
        });
        expect(seen).toEqual(['chat_completion_prompt_ready', 'generate_after_data', 'chat_completion_settings_ready']);
        expect(result).toMatchObject({ state: 'done', result: 'Final-data reply', observation: { committed: false, drained: true } });
        expect(bodies).toEqual([expect.objectContaining({ messages: expect.arrayContaining([readyEdit, finalEdit]) })]);
        expect(journal(await drained(result.observation.requestId))).not.toContain(secret);
        expect((await rpc(owner, 'generation.ack', { ...binding, ok: true, value: accepted })).status).toBe(200);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result); expect(calls).toBe(1);
        expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    }, 15000);
});

function configureBrowserTextContext() {
    const settings = configureQuietContext();
    settings.main_api = 'textgenerationwebui';
    settings.amount_gen = 40; settings.max_context = 4096;
    settings.power_user.tokenizer = 0;
    settings.textgenerationwebui_settings = { type: 'ooba', server_urls: { ooba: `${base}/provider` }, temp: 0.7, streaming: false, n: 1 };
    writeSettings(directories, settings);
    providerRoute = (_request, response) => response.json({ choices: [{ text: 'Text callback reply', finish_reason: 'stop' }] });
}

describe('source browser text prompt callbacks', () => {
    test.each(['in-place', 'replacement', 'override', 'empty'])('preserves source before-combine closure semantics and later text overrides: %s', async mode => {
        configureBrowserTextContext();
        const grammar = mode === 'in-place' ? '' : 'root ::= "text"';
        const settings = readSettings(directories); settings.textgenerationwebui_settings.grammar_string = grammar; writeSettings(directories, settings);
        const { owner } = await admitted();
        const seen = [], marker = 'Browser captured-array edit', ignored = 'Ignored replacement array';
        let expected;
        const browser = sourceBrowser(owner, (event, data, dryRun) => {
            if (!['generate_before_combine_prompts', 'generate_after_combine_prompts', 'generate_after_data', 'chat_completion_settings_ready'].includes(event)) return;
            seen.push(event);
            if (event === 'generate_before_combine_prompts') {
                const captured = data.finalMesSend;
                if (mode === 'in-place') captured.push({ message: marker, extensionPrompts: ['Extension prefix'], injected: true });
                if (mode === 'replacement') data.finalMesSend = [{ message: ignored, extensionPrompts: [], injected: false }];
                if (mode === 'override') data.combinedPrompt = 'Truthy before override';
                if (mode === 'empty') data.combinedPrompt = '';
                data.storyString = 'Ignored story property';
                data.parts = { combinedStoryString: 'Ignored parts replacement' };
            } else if (event === 'generate_after_combine_prompts') {
                expect(data.dryRun).toBe(false);
                if (mode === 'in-place') expect(data.prompt).toContain('Extension prefix' + marker);
                if (mode === 'replacement') expect(data.prompt).not.toContain(ignored);
                if (mode === 'override') expect(data.prompt).toBe('Truthy before override');
                if (mode === 'empty') expect(data.prompt).toContain('Greeting');
                expect(data.prompt).not.toContain('Ignored story property'); expect(data.prompt).not.toContain('Ignored parts replacement');
                data.prompt += '\nAfter-combine edit'; expected = data.prompt;
            } else if (event === 'generate_after_data') {
                expect(dryRun).toBe(false); expect(data.main_api).toBe('textgenerationwebui'); expect(data.api_type).toBe('ooba');
                expect(data.prompt).toBe(expected); expect(data).not.toHaveProperty('messages');
                if (grammar) expect(data.grammar_string).toBe(grammar); else expect(data).not.toHaveProperty('grammar_string');
                data.logit_bias = { 7: 0 }; data.ignore_eos = false;
                data.prompt += '\nFinal-data edit'; data.temperature = 0.25; expected = data.prompt;
            }
        }, undefined, { source: { getMainApi: () => 'textgenerationwebui' } });
        await expect(browser.bridge.generateSourceQuiet({ quietPrompt: 'Text question' })).resolves.toBe('Text callback reply');
        expect(seen).toEqual(['generate_before_combine_prompts', 'generate_after_combine_prompts', 'generate_after_data']);
        expect(browser.events.some(value => value.event === 'chat_completion_prompt_ready')).toBe(false);
        expect(bodies).toEqual([expect.objectContaining({ prompt: expected, temperature: 0.25, logit_bias: { 7: 0 }, ignore_eos: false, ...(grammar ? { grammar_string: grammar } : {}) })]); expect(calls).toBe(1);
        expect(JSON.stringify(browser.calls)).not.toContain(secret);
    }, 15000);

    test('text ACKs bind macros to their worker, reject connection changes atomically and never replay accepted final data', async () => {
        configureBrowserTextContext(); const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner);
        const call = async (op, args) => structuredClone(await service.dispatch(op, args));
        const start = invocation({ quietPrompt: 'Text ACK question' }, 'sourceQuiet');
        await call('generation.start', start);
        const seen = [];
        const pending = await drive(call, start, value => {
            if (['generate_before_combine_prompts', 'generate_after_combine_prompts'].includes(value.event)) {
                expect(service.macroCallback({ invocationId: start.invocationId, callbackId: value.callbackId })).toMatchObject({ workerActive: true }); seen.push(value.event);
            }
            return eventAck(value);
        }, value => value.event === 'generate_after_data');
        const binding = { invocationId: start.invocationId, callbackId: pending.callbackId };
        expect(service.macroCallback(binding)).toMatchObject({ workerActive: true });
        for (const edit of [{ main_api: 'openai' }, { api_type: 'generic' }, { api_server: 'https://unapproved.invalid' }, { url: 'https://unapproved.invalid' }, { api_key: 'unapproved' }, { nested: { headers: { authorization: 'unapproved' } } }, { prompt: [] }, { grammar_string: undefined }, { logit_bias: { 7: NaN } }, { logit_bias_exp: () => 0 }]) {
            await expect(acknowledge(call, start.invocationId, pending, { args: [{ ...pending.args[0], ...edit }, false] })).rejects.toThrow();
            expect(await poll(call, start.invocationId)).toEqual(pending); expect(calls).toBe(0);
        }
        await expect(acknowledge(call, start.invocationId, pending, { args: [pending.args[0], true] })).rejects.toThrow();
        const accepted = { args: [{ ...pending.args[0], prompt: 'Accepted final text', temperature: 0.3 }, false] };
        await acknowledge(call, start.invocationId, pending, accepted);
        expect(() => service.macroCallback(binding)).toThrow();
        await acknowledge(call, start.invocationId, pending, accepted);
        await expect(acknowledge(call, start.invocationId, pending, { args: [{ ...accepted.args[0], prompt: 'Conflicting duplicate' }, false] })).rejects.toThrow();
        const result = await drive(call, start, value => {
            expect(value.event).not.toBe('chat_completion_settings_ready');
            return value.kind === 'sourceOutput' ? value.text : eventAck(value);
        });
        expect(seen).toEqual(['generate_before_combine_prompts', 'generate_after_combine_prompts']); expect(result.state).toBe('done');
        await acknowledge(call, start.invocationId, pending, accepted);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result);
        expect(bodies).toEqual([expect.objectContaining({ prompt: 'Accepted final text', temperature: 0.3 })]); expect(calls).toBe(1);
    }, 15000);

    test.each(['ooba', 'llamacpp', 'koboldcpp', 'aphrodite', 'mancer', 'ollama'])('text %s dry-run prompt callbacks have read-only macro identities and retain text final data without admission', async api => {
        configureBrowserTextContext();
        const settings = readSettings(directories); settings.textgenerationwebui_settings.type = api; writeSettings(directories, settings);
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner);
        const call = async (op, args) => structuredClone(await service.dispatch(op, args));
        const start = invocation({ type: 'normal', input: '', dryRun: true }, 'sourceOrdinary');
        const before = fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl')), saved = fs.readFileSync(path.join(root, 'settings.json'));
        await call('generation.start', start); const seen = [];
        const result = await drive(call, start, async value => {
            if (['generate_before_combine_prompts', 'generate_after_combine_prompts', 'generate_after_data'].includes(value.event)) {
                seen.push(value.event); expect(service.macroCallback({ invocationId: start.invocationId, callbackId: value.callbackId })).toBeUndefined();
            }
            if (value.event === 'generate_before_combine_prompts') value.args[0].combinedPrompt = 'Dry before override';
            if (value.event === 'generate_after_combine_prompts') {
                expect(value.args[0]).toEqual({ prompt: 'Dry before override', dryRun: true });
                await expect(acknowledge(call, start.invocationId, value, { args: [{ prompt: 'Denied dry flag', dryRun: false }] })).rejects.toThrow();
                value.args[0].prompt = 'Dry after override';
            }
            if (value.event === 'generate_after_data') { expect(value.args[1]).toBe(true); expect(value.args[0].prompt).toBe('Dry after override'); value.args[0].temperature = 0.2; }
            return eventAck(value);
        });
        expect(seen).toEqual(['generate_before_combine_prompts', 'generate_after_combine_prompts', 'generate_after_data']);
        expect(result.state).toBe('done'); expect(result).not.toHaveProperty('observation'); expect(records()).toEqual([]); expect(calls).toBe(0);
        expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(saved);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result);
    }, 15000);

    test('Novel dry-run final data retains the public input body instead of a Chat Completion prompt wrapper', async () => {
        configureBrowserTextContext();
        const settings = readSettings(directories); settings.main_api = 'novel'; settings.nai_settings = { model_novel: 'clio-v1' }; writeSettings(directories, settings);
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner), call = async (op, args) => structuredClone(await service.dispatch(op, args));
        const start = invocation({ type: 'normal', input: '', dryRun: true }, 'sourceOrdinary');
        await call('generation.start', start);
        const pending = await drive(call, start, value => {
            if (value.event === 'generate_before_combine_prompts') value.args[0].combinedPrompt = 'Novel before override';
            if (value.event === 'generate_after_combine_prompts') { expect(value.args[0].prompt).toBe('Novel before override'); value.args[0].prompt = 'Novel after override'; }
            return eventAck(value);
        }, value => value.event === 'generate_after_data');
        expect(pending.args).toEqual([expect.objectContaining({ main_api: 'novel', input: 'Novel after override', model: 'clio-v1' }), true]);
        expect(pending.args[0]).not.toHaveProperty('prompt');
        await expect(acknowledge(call, start.invocationId, pending, { args: [{ main_api: 'novel', prompt: 'Invalid prompt-only body' }, true] })).rejects.toThrow();
        const accepted = { args: [{ ...pending.args[0], input: 'Novel final override', temperature: 0.4 }, true] };
        await acknowledge(call, start.invocationId, pending, accepted);
        expect(await drive(call, start)).toMatchObject({ state: 'done' }); expect(calls).toBe(0); expect(records()).toEqual([]);
    }, 15000);

    test.each(['generate_before_combine_prompts', 'generate_after_combine_prompts', 'generate_after_data'])('cancelled text dry-runs reject late %s ACKs without dispatch or replay', async event => {
        configureBrowserTextContext(); const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner);
        const call = async (op, args) => structuredClone(await service.dispatch(op, args));
        const start = invocation({ type: 'normal', input: '', dryRun: true }, 'sourceOrdinary');
        await call('generation.start', start);
        const pending = await drive(call, start, undefined, value => value.event === event);
        expect(await call('generation.cancel', start)).toMatchObject({ stopped: true });
        expect(() => service.macroCallback({ invocationId: start.invocationId, callbackId: pending.callbackId })).toThrow();
        await expect(acknowledge(call, start.invocationId, pending)).rejects.toThrow();
        const result = await drive(call, start); expect(result.state).toBe('error');
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result); expect(calls).toBe(0); expect(records()).toEqual([]);
    }, 15000);
});

describe('source ordinary read-only dry-runs', () => {
    test.each(['normal', 'regenerate', 'continue', 'swipe'])('dry %s awaits source prompt events without consent, controls or journal admission', async type => {
        configureQuietContext();
        const { owner } = await admitted();
        const call = caller(owner), start = invocation({ type, options: { quiet_prompt: 'Browser ordinary quiet {{char}}', skipWIAN: true, force_name2: true, quietToLoud: true, quietName: 'Ignored text name', force_chid: 999999, jsonSchema: { unsupported: '{{incglobalvar::ignored_schema}}' }, depth: 999999 }, input: '/echo ignored textarea', dryRun: true }, 'sourceOrdinary');
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), before = fs.readFileSync(file);
        await call('generation.start', start);
        const events = [];
        const result = await drive(call, start, value => {
            expect(['sourceOrdinaryCommands', 'sourceOrdinaryInput', 'sourceControls', 'sourceConsent']).not.toContain(value.kind);
            expect(value.event).not.toBe('chat_completion_settings_ready');
            if (value.kind === 'event') events.push(value.event);
            if (value.event === 'chat_completion_prompt_ready') {
                expect(value.args[0].dryRun).toBe(true);
                expect(Object.keys(value.args[0]).sort()).toEqual(['chat', 'dryRun']);
                expect(value.promptLayout.identifier).toBe('root');
                expect(JSON.stringify(value.promptLayout)).not.toContain('Browser ordinary quiet Aria');
                expect(JSON.stringify(value.args)).not.toContain(secret);
                expect(JSON.stringify(value.args)).not.toContain('/echo ignored textarea');
                expect(value.args[0].chat.some(row => row.content === 'Greeting')).toBe(type !== 'swipe');
                expect(JSON.stringify(value.args[0].chat)).toContain('Browser ordinary quiet Aria');
                value.args[0].chat.push({ role: 'system', content: 'Read-only listener edit' });
            }
            if (value.event === 'generate_after_data') {
                expect(value.args[1]).toBe(true);
                expect(value.args[0].prompt.at(-1).content).toBe('Read-only listener edit');
            }
            return eventAck(value);
        });
        expect(result).toMatchObject({ state: 'done' }); expect(result).not.toHaveProperty('observation');
        expect(events).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data']);
        expect(calls).toBe(0); expect(records()).toEqual([]); expect(fs.readFileSync(file)).toEqual(before);
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result); expect(calls).toBe(0);
    }, 15_000);

    test('omitted type retains undefined event arguments over HTTP and completes a read-only normal prompt', async () => {
        configureQuietContext(); const { owner } = await admitted(), call = caller(owner);
        const start = invocation({ input: '/echo ignored', dryRun: true }, 'sourceOrdinary');
        await call('generation.start', start);
        const events = [];
        const result = await drive(call, start, value => {
            expect(value.kind).not.toBe('sourceOrdinaryCommands');
            if (['generation_started', 'GENERATION_AFTER_COMMANDS'].includes(value.event)) {
                expect(value.args).toEqual([null, {}, true]); expect(value.undefinedIndices).toEqual([0]); events.push(value.event);
            }
            if (value.event === 'generate_after_data') expect(value.args[0].prompt.some(row => row.content === 'Greeting')).toBe(true);
            return eventAck(value);
        });
        expect(result).toMatchObject({ state: 'done' }); expect(events).toHaveLength(2);
        expect(records()).toEqual([]); expect(calls).toBe(0);
    });

    test('dry-run World Info graph edits reach the prompt but timed and assembly variable effects are not published', async () => {
        const settings = configureQuietContext({ description: '{{setvar::dryLocal::changed}}{{setglobalvar::dryGlobal::changed}}Description' });
        settings.world_info_settings = { world_info: { globalSelect: ['Dry lore'] }, world_info_budget: 100 };
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.worlds, 'Dry lore.json'), JSON.stringify({ entries: { 0: { uid: 0, constant: true, content: 'Initial dry lore', position: 0, order: 100, sticky: 2 } } }));
        const { owner } = await admitted(), call = caller(owner);
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), before = fs.readFileSync(file), saved = fs.readFileSync(path.join(root, 'settings.json'));
        const start = invocation({ type: 'normal', input: '', dryRun: true }, 'sourceOrdinary');
        await call('generation.start', start);
        const seen = [];
        const result = await drive(call, start, value => {
            seen.push(value.event);
            if (value.kind === 'worldInfo') {
                const graph = createWorldInfoGraphCodec().open(JSON.parse(value.graph));
                if (value.event === 'worldinfo_entries_loaded') graph.value.value.globalLore[0].content = 'Edited dry lore';
                if (value.event === 'worldinfo_scan_done') expect(graph.value.value.timedEffects.isDryRun).toBe(true);
                return JSON.stringify(graph.reply());
            }
            if (value.event === 'generate_after_data') expect(JSON.stringify(value.args[0].prompt)).toContain('Edited dry lore');
            return eventAck(value);
        });
        expect(result).toMatchObject({ state: 'done' });
        expect(seen).toContain('worldinfo_entries_loaded'); expect(seen).toContain('worldinfo_scan_done'); expect(seen).not.toContain('world_info_activated');
        expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(saved);
        expect(records()).toEqual([]); expect(calls).toBe(0);
    });

    test.each(['normal', 'regenerate', 'continue', 'swipe', 'empty', 'disabled', 'missing', 'cancel'])('source group dry-run preserves its no-wrapper callback boundary: %s', async type => {
        configureQuietContext(); const group = selectedGroup();
        group.group.members = type === 'empty' ? [] : type === 'missing' ? ['Missing.png'] : ['Missing.png', 'Bea.png', 'Aria.png', 'Aria.png'];
        group.group.disabled_members = type === 'disabled' ? ['Aria.png', 'Bea.png'] : ['Bea.png'];
        fs.writeFileSync(group.groupFile, JSON.stringify(group.group));
        const before = fs.readFileSync(group.file), descriptor = fs.readFileSync(group.groupFile);
        const { owner } = await admitted(), service = direct(owner, { selection: group.selection }), call = (op, args) => service.dispatch(op, args);
        const start = invocation({ type: ['normal', 'regenerate', 'continue', 'swipe'].includes(type) ? type : 'normal', options: { force_chid: 999999, force_name2: true, quietToLoud: true, quietName: 'Ignored text name', jsonSchema: { unsupported: '{{incglobalvar::ignored_schema}}' }, depth: 999999 }, input: '/echo retained', dryRun: true }, 'sourceOrdinary');
        await call('generation.start', start);
        const pending = await drive(call, start, undefined, value => value.kind === 'sourceGroupSelection');
        expect(pending.index).toBe(['empty', 'disabled', 'missing'].includes(type) ? null : 0);
        expect(service.macroCallback({ invocationId: start.invocationId, callbackId: pending.callbackId })).toBeUndefined();
        if (type === 'cancel') {
            await call('generation.cancel', start); await expect(acknowledge(call, start.invocationId, pending)).rejects.toThrow();
            expect(await drive(call, start)).toMatchObject({ state: 'error' });
        } else {
            await expect(acknowledge(call, start.invocationId, pending, 1)).rejects.toThrow();
            await acknowledge(call, start.invocationId, pending);
            const seen = [];
            expect(await drive(call, start, value => { seen.push(value); return eventAck(value); })).toMatchObject({ state: 'done' });
            expect(seen.some(row => row.event === 'chat_completion_prompt_ready')).toBe(!['empty', 'disabled', 'missing'].includes(type));
            expect(seen.some(row => ['sourceControls', 'sourceConsent'].includes(row.kind) || row.event?.startsWith('group_'))).toBe(false);
        }
        expect(fs.readFileSync(group.file)).toEqual(before); expect(fs.readFileSync(group.groupFile)).toEqual(descriptor);
        expect(group.records()).toEqual([]); expect(calls).toBe(0);
    });

    test.each(['generation_started', 'chat_completion_prompt_ready', 'generate_after_data'])('dry-run cancellation fences pending %s and late acknowledgements', async event => {
        configureQuietContext(); const { owner } = await admitted(), call = caller(owner);
        const start = invocation({ type: 'normal', input: '', dryRun: true }, 'sourceOrdinary');
        await call('generation.start', start);
        const pending = await drive(call, start, undefined, value => value.event === event);
        expect(await call('generation.cancel', start)).toMatchObject({ stopped: true });
        await expect(acknowledge(call, start.invocationId, pending)).rejects.toThrow();
        expect(await drive(call, start)).toMatchObject({ state: 'error' });
        expect(records()).toEqual([]); expect(calls).toBe(0);
    });

    test.each(['chat_completion_prompt_ready', 'generate_after_data'])('dry-run %s acknowledgement cannot downgrade its flag', async event => {
        configureQuietContext(); const { owner } = await admitted(); const call = caller(owner);
        const start = invocation({ type: 'normal', input: '', dryRun: true }, 'sourceOrdinary');
        await call('generation.start', start);
        const pending = await drive(call, start, undefined, value => value.event === event);
        const args = structuredClone(pending.args);
        if (event === 'generate_after_data') args[1] = false; else args[0].dryRun = false;
        await expect(acknowledge(call, start.invocationId, pending, { args })).rejects.toThrow();
        expect(calls).toBe(0); expect(records()).toEqual([]);
    });
});

describe('source ordinary slash-command interruption', () => {
    const consentRoute = '/tavern-helper/browser/generation/consent/';
    const variants = [undefined, 'normal', 'continue'].flatMap(type => [false, true].map(automatic => [type, automatic]));

    test.each(variants)('handled commands stop %s automatic=%s before input, evaluation, admission or consent', async (type, automatic) => {
        configureQuietContext({ description: '{{setvar::forbidden_command_local::yes}}{{setglobalvar::forbidden_command_global::yes}}Description' });
        const { owner } = await admitted(), call = caller(owner);
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const input = '  /echo private source command';
        const start = invocation({ ...(type === undefined ? {} : { type }), input, dryRun: false, options: { automatic_trigger: automatic, quiet_prompt: '{{incglobalvar::forbidden_command_prompt}}' } }, 'sourceOrdinary');
        await call('generation.start', start);
        const seen = [];
        const callback = await drive(call, start, value => { seen.push(value.event ?? value.kind); return eventAck(value); }, value => value.kind === 'sourceOrdinaryCommands');
        expect(callback).toMatchObject({ state: 'callback', kind: 'sourceOrdinaryCommands', macroEpoch: 0 });
        expect(Object.keys(callback).sort()).toEqual(['callbackId', 'kind', 'macroEpoch', 'state']);
        expect(JSON.stringify(callback)).not.toContain(input);
        expect(seen).toEqual(['generation_started']);
        expect(await poll(call, start.invocationId)).toEqual(callback);
        const binding = { invocationId: start.invocationId, callbackId: callback.callbackId };
        const acknowledged = await acknowledge(call, start.invocationId, callback, true);
        expect(await acknowledge(call, start.invocationId, callback, true)).toEqual(acknowledged);
        expect((await rpc(owner, 'generation.ack', { ...binding, ok: true, value: false })).status).toBe(409);
        const result = await drive(call, start, value => { seen.push(value.event ?? value.kind); return eventAck(value); });
        expect(result).toEqual({ state: 'done', sourceQuietUnblocked: true });
        expect(seen).toEqual(['generation_started']);
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(await acknowledge(call, start.invocationId, callback, true)).toEqual(acknowledged);
        expect(calls).toBe(0); expect(modelCalls).toBe(0); expect(records()).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test.each(variants)('unhandled commands continue %s automatic=%s through AFTER_COMMANDS and a separate literal input handoff to exact parent consent', async (type, automatic) => {
        configureQuietContext();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner);
        const input = type === 'continue' && !automatic ? '' : '/setvar key=slash_side_effect literal question';
        const start = invocation({ ...(type === undefined ? {} : { type }), input: 'Stale initial textarea', dryRun: false, options: { automatic_trigger: automatic } }, 'sourceOrdinary');
        const seen = [];
        let commands, inputCallback;
        await call('generation.start', start);
        const callback = await drive(call, start, async value => {
            seen.push(value.event ?? value.kind);
            if (value.kind === 'sourceOrdinaryCommands') {
                commands = value;
                expect(seen).toEqual(['generation_started', 'sourceOrdinaryCommands']);
                expect(await poll(call, start.invocationId)).toEqual(value);
                expect(records()).toEqual([]); expect(calls).toBe(0);
                return false;
            }
            if (value.kind === 'sourceOrdinaryInput') {
                inputCallback = value;
                expect(seen).toEqual(['generation_started', 'sourceOrdinaryCommands', 'GENERATION_AFTER_COMMANDS', 'sourceConnection', 'sourceOrdinaryInput']);
                expect(value.type).toBe(type ?? 'normal');
                expect(await acknowledge(call, start.invocationId, commands, false)).toEqual({ acknowledged: true });
                expect(records()).toEqual([]);
                return input;
            }
            if (value.event === 'chat_completion_settings_ready') {
                const hasLiteralUser = value.args[0].messages.some(row => row.role === 'user' && row.content === input);
                expect(hasLiteralUser).toBe((type ?? 'normal') === 'normal' && !automatic);
                expect(JSON.stringify(value.args)).not.toContain('Stale initial textarea');
            }
            return eventAck(value);
        }, value => value.kind === 'sourceConsent');
        expect(callback).toMatchObject({ state: 'callback', kind: 'sourceConsent' });
        expect(inputCallback.callbackId).not.toBe(commands.callbackId);
        expect(seen.filter(phase => phase === 'sourceOrdinaryCommands')).toHaveLength(1);
        expect(seen.filter(phase => phase === 'sourceOrdinaryInput')).toHaveLength(1);
        expect(seen).toContain('sourceControls'); expect(seen.at(-1)).toBe('chat_completion_settings_ready');
        const body = { ...identity(owner), invocationId: start.invocationId, callbackId: callback.callbackId };
        const prepared = await request(consentRoute + 'prepare', 'POST', body);
        expect(prepared).toMatchObject({ status: 200, body: { text: input, type: type ?? 'normal', target: { kind: 'character', id: 'Aria', chatId: 'Chat' } } });
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true, value: true })).status).toBe(409);
        expect((await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: 'f'.repeat(64), approve: true })).status).toBe(400);
        expect(calls).toBe(0);
        expect((await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: prepared.body.approvalToken, approve: false })).status).toBe(200);
        expect(await drive(call, start)).toMatchObject({ state: 'error', observation: { committed: false } });
        expect(await drained(prepared.body.requestId)).toMatchObject({ committed: false, providerDispatched: false });
        expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        expect((await rpc(owner, 'macro.snapshot', {})).body.result.global.variables).toEqual({});
    });
    test('authorized ordinary input waits for one browser commitment and a lost acknowledgement cannot dispatch or replay', async () => {
        configureQuietContext();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner);
        const start = invocation({ type: 'normal', input: 'Stale textarea snapshot', dryRun: false }, 'sourceOrdinary');
        await call('generation.start', start);
        const consent = await drive(call, start, undefined, value => value.kind === 'sourceConsent');
        const body = { ...identity(owner), invocationId: start.invocationId, callbackId: consent.callbackId };
        const prepared = await request(consentRoute + 'prepare', 'POST', body);
        expect(prepared.status).toBe(200); expect(prepared.body.text).toBe('Literal source question');
        expect((await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: prepared.body.approvalToken, approve: true })).status).toBe(200);
        const commitment = await drive(call, start, undefined, value => value.kind === 'sourceOrdinaryInputCommit');
        expect(await poll(call, start.invocationId)).toEqual(commitment); expect(calls).toBe(0);
        // Losing this one-shot ACK must leave the provider behind the transaction
        // barrier; the owner's stop withdraws it instead of resubmitting work.
        await call('generation.cancel', start);
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: commitment.callbackId, ok: true })).status).toBe(409);
        const record = await drained(prepared.body.requestId);
        expect(record).toMatchObject({ committed: false, providerDispatched: false }); expect(calls).toBe(0);
    });

    test('command acknowledgements require booleans and remain cancellable without late consent, provider or macro publication', async () => {
        configureQuietContext({ description: '{{setvar::forbidden_command_local::yes}}{{setglobalvar::forbidden_command_global::yes}}Description' });
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner);
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const start = invocation({ input: '/echo pending', dryRun: false }, 'sourceOrdinary');
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => value.kind === 'sourceOrdinaryCommands');
        const binding = { invocationId: start.invocationId, callbackId: callback.callbackId }, ack = { ...binding, ok: true };
        for (const value of [undefined, null, 0, 1, 'false', {}, []]) {
            expect((await rpc(owner, 'generation.ack', { ...ack, ...(value === undefined ? {} : { value }) })).status).toBe(400);
            expect(await poll(call, start.invocationId)).toEqual(callback);
        }
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
        expect(await call('generation.cancel', start)).toMatchObject({ stopped: true });
        for (const value of [true, false]) expect((await rpc(owner, 'generation.ack', { ...ack, value })).status).toBe(409);
        const body = { ...identity(owner), ...binding };
        expect((await request(consentRoute + 'prepare', 'POST', body)).status).toBe(409);
        expect((await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: 'f'.repeat(64), approve: true })).status).toBe(409);
        for (const scope of ['chat', 'global']) expect((await rpc(owner, 'macro.commit', { scope, expectedRevision: snapshot[scope].revision, variables: { forbidden: true }, generation: binding })).body.error?.code).toBe('conflict');
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'error' }); expect(result).not.toHaveProperty('observation');
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result);
        expect(calls).toBe(0); expect(records()).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test.each(['swipe', 'regenerate'])('%s skips command preprocessing and textarea consumption but still requires parent provider consent', async type => {
        configureQuietContext();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner);
        const start = invocation({ type, input: '/echo ignored textarea', dryRun: false }, 'sourceOrdinary'), seen = [];
        await call('generation.start', start);
        const callback = await drive(call, start, value => {
            seen.push(value.event ?? value.kind);
            expect(['sourceOrdinaryCommands', 'sourceOrdinaryInput']).not.toContain(value.kind);
            return eventAck(value);
        }, value => value.kind === 'sourceConsent');
        expect(seen.slice(0, 2)).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS']);
        expect(callback).toMatchObject({ state: 'callback', kind: 'sourceConsent' });
        const body = { ...identity(owner), invocationId: start.invocationId, callbackId: callback.callbackId };
        const prepared = await request(consentRoute + 'prepare', 'POST', body);
        expect(prepared).toMatchObject({ status: 200, body: { text: '', type } });
        expect((await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: prepared.body.approvalToken, approve: false })).status).toBe(200);
        expect(await drive(call, start)).toMatchObject({ state: 'error', observation: { committed: false } });
        expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each(['prepare', 'decide'])('changed /ask speaker blocks %s before dispatch', async phase => {
        configureQuietContext();
        const replace = description => fs.writeFileSync(path.join(directories.characters, 'Guest.png'), writePng(pngImageBytes, JSON.stringify({ name: 'Mira', description })));
        replace('Reviewed character');
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send', 'live-chat']), call = caller(owner);
        const start = invocation({ type: 'normal', input: '', dryRun: false, options: {}, askAvatar: 'Guest.png' }, 'sourceOrdinary');
        await call('generation.start', start);
        const callback = await drive(call, start, eventAck, value => value.kind === 'sourceConsent');
        expect(callback.kind).toBe('sourceConsent');
        const binding = { ...identity(owner), invocationId: start.invocationId, callbackId: callback.callbackId };
        if (phase === 'decide') {
            const proposal = await request(consentRoute + 'prepare', 'POST', binding);
            expect(proposal.body).toMatchObject({ target: { id: 'Aria' }, speaker: { id: 'Guest', name: 'Mira', avatar: 'Guest.png' } });
            Object.assign(binding, { approvalToken: proposal.body.approvalToken, approve: true });
        }
        replace('Changed while awaiting confirmation');
        expect((await request(consentRoute + phase, 'POST', binding)).status).toBe(409);
        expect(calls).toBe(0);
    });

    test.each(['no-live', 'no-send', 'options', 'regenerate', 'avatar'])('rejects unapproved or invalid /ask before admission: %s', async variant => {
        configureQuietContext();
        const grants = ['dom', 'network', 'data', 'generation', ...(variant === 'no-live' ? [] : ['live-chat']), ...(variant === 'no-send' ? [] : ['send'])];
        const { owner } = await admitted(grants), call = caller(owner);
        const start = invocation({ type: variant === 'regenerate' ? 'regenerate' : 'normal', input: '', dryRun: false,
            options: variant === 'options' ? { depth: 1 } : {}, askAvatar: variant === 'avatar' ? 'Aria' : 'Aria.png' }, 'sourceOrdinary');
        await call('generation.start', start);
        const terminal = await drive(call, start, () => { throw Error('Unexpected callback before speaker validation'); });
        expect(terminal.state).toBe('error');
        expect(terminal.observation).toBeUndefined(); expect(calls).toBe(0);
    });

    test('late slash input dispatches as an exact durable user row only after fresh invocation-bound parent consent', async () => {
        configureQuietContext();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner);
        const input = '/setvar key=slash_side_effect literal question';
        async function pendingLiteralConsent() {
            const start = invocation({ type: 'normal', input: 'Original textarea before AFTER_COMMANDS', dryRun: false }, 'sourceOrdinary'), seen = [];
            await call('generation.start', start);
            const callback = await drive(call, start, value => {
                seen.push(value.event ?? value.kind);
                if (value.kind === 'sourceOrdinaryInput') {
                    expect(seen).toEqual(['generation_started', 'sourceOrdinaryCommands', 'GENERATION_AFTER_COMMANDS', 'sourceConnection', 'sourceOrdinaryInput']);
                    return input;
                }
                if (value.event === 'chat_completion_settings_ready') expect(value.args[0].messages).toContainEqual({ role: 'user', content: input });
                return eventAck(value);
            }, value => value.kind === 'sourceConsent');
            expect(callback).toMatchObject({ state: 'callback', kind: 'sourceConsent' });
            const body = { ...identity(owner), invocationId: start.invocationId, callbackId: callback.callbackId };
            const prepared = await request(consentRoute + 'prepare', 'POST', body);
            expect(prepared).toMatchObject({ status: 200, body: { text: input, type: 'normal', target: { kind: 'character', id: 'Aria', chatId: 'Chat' } } });
            expect(calls).toBe(0);
            return { start, body, proposal: prepared.body };
        }
        const first = await pendingLiteralConsent();
        const declined = await request(consentRoute + 'decide', 'POST', { ...first.body, approvalToken: first.proposal.approvalToken, approve: false });
        expect(declined).toMatchObject({ status: 200, body: { state: 'cancelled' } });
        expect(await drive(call, first.start)).toMatchObject({ state: 'error', observation: { committed: false } });
        await drained(first.proposal.requestId);
        const fresh = await pendingLiteralConsent();
        expect(fresh.proposal.approvalToken).not.toBe(first.proposal.approvalToken);
        expect(fresh.proposal.requestId).not.toBe(first.proposal.requestId);
        expect((await request(consentRoute + 'decide', 'POST', { ...fresh.body, approvalToken: first.proposal.approvalToken, approve: true })).status).toBe(400);
        expect((await request(consentRoute + 'decide', 'POST', { ...first.body, approvalToken: first.proposal.approvalToken, approve: true })).status).toBe(409);
        expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        const decision = { ...fresh.body, approvalToken: fresh.proposal.approvalToken, approve: true };
        const approved = await request(consentRoute + 'decide', 'POST', decision);
        expect(approved).toMatchObject({ status: 200, body: { state: 'authorized', requestId: fresh.proposal.requestId } });
        await acknowledgeOrdinaryStream(caller(owner), fresh.start);
        const record = await drained(fresh.proposal.requestId);
        expect(record).toMatchObject({ status: 'done', committed: true, providerDispatched: true }); expect(calls).toBe(1);
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: input });
        expect(JSON.stringify(bodies[0].messages)).not.toContain('Original textarea before AFTER_COMMANDS');
        const saved = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        expect(saved.slice(1, initial.length)).toEqual(initial.slice(1));
        expect(saved.slice(-2).map(row => ({ is_user: row.is_user, mes: row.mes }))).toEqual([{ is_user: true, mes: input }, { is_user: false, mes: 'Reply' }]);
        expect(saved[0].chat_metadata.variables?.slash_side_effect).toBeUndefined();
        expect(readSettings(directories).extension_settings.variables?.global?.slash_side_effect).toBeUndefined();
        expect(journal(record)).not.toContain(fresh.proposal.approvalToken); expect(journal(record)).not.toContain(first.proposal.approvalToken);
        expect(records().filter(entry => entry.committed).map(entry => entry.requestId)).toEqual([fresh.proposal.requestId]);
        expect((await rpc(owner, 'generation.poll', { invocationId: fresh.start.invocationId })).body.result).toMatchObject({ state: 'done', observation: { requestId: fresh.proposal.requestId, committed: true } });
        expect((await rpc(owner, 'generation.start', fresh.start)).status).toBe(409); expect(calls).toBe(1);
    }, 15_000);

    test('command preprocessing rejects an invalid schema before admission', async () => {
        configureQuietContext();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner);
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), before = fs.readFileSync(file);
        const start = invocation({ type: 'normal', input: '/echo must not bypass rejected admission', dryRun: false, options: { jsonSchema: { type: 'object' } } }, 'sourceOrdinary');
        await call('generation.start', start);
        const result = await drive(call, start, value => {
            expect(['sourceOrdinaryCommands', 'sourceOrdinaryInput', 'sourceControls', 'sourceConsent']).not.toContain(value.kind);
            return eventAck(value);
        });
        expect(result).toMatchObject({ state: 'error', error: { code: 'validation' } }); expect(result).not.toHaveProperty('observation');
        expect(calls).toBe(0); expect(records()).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(before);
    });
});

describe('source recursive depth Generate', () => {
    const consentRoute = '/tavern-helper/browser/generation/consent/';
    const forbiddenCallbacks = ['sourceOrdinaryCommands', 'sourceOrdinaryInput'];
    const variants = [['normal', 1], ['normal', 5], ['normal', 999999], ['regenerate', 5], ['continue', 1], ['swipe', 999999]];

    test.each(variants)('%s depth=%s skips pending textarea and staged send_if_empty but preserves its reply semantics behind final consent', async (type, depth) => {
        const settings = configureQuietContext();
        settings.oai_settings.send_if_empty = 'Prompt-only empty-send replacement'; writeSettings(directories, settings);
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const rows = [...structuredClone(initial), { name: 'Reader', is_user: true, mes: 'Prior question' }, { name: 'Aria', is_user: false, mes: 'Previous reply', swipes: ['Other reply', 'Previous reply'], swipe_id: 1 }];
        writeChat(file, rows);
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner);
        const input = type === 'normal' && depth === 5 ? '' : '/echo pending recursive textarea';
        const options = { depth, automatic_trigger: false, quiet_prompt: type === 'regenerate' ? 'recursive last={{lastMessage}};type={{lastGenerationType}}' : 'Recursive instruction' };
        const lifecycleOptions = Object.fromEntries(Object.entries(options).filter(([key]) => key !== 'depth'));
        const expectedUsers = ['Prior question', ...(['normal', 'regenerate'].includes(type) ? [settings.oai_settings.send_if_empty] : [])];
        const start = invocation({ type, input, dryRun: false, options }, 'sourceOrdinary'), seen = [];
        await call('generation.start', start);
        const callback = await drive(call, start, value => {
            seen.push(value.event ?? value.kind);
            expect(forbiddenCallbacks).not.toContain(value.kind);
            if (['generation_started', 'GENERATION_AFTER_COMMANDS'].includes(value.event)) expect(value.args).toEqual([type, lifecycleOptions, false]);
            if (value.event === 'chat_completion_prompt_ready' || value.event === 'chat_completion_settings_ready') {
                const messages = value.event === 'chat_completion_prompt_ready' ? value.args[0].chat : value.args[0].messages;
                expect(JSON.stringify(messages)).not.toContain('pending recursive textarea');
                expect(messages.filter(row => row.role === 'user').map(row => row.content)).toEqual(expectedUsers);
                if (type === 'regenerate') {
                    expect(messages).toContainEqual(expect.objectContaining({ role: 'assistant', content: 'Previous reply' }));
                    expect(JSON.stringify(messages)).toContain('recursive last=Previous reply;type=regenerate');
                }
                if (type === 'swipe') expect(messages.some(row => row.role === 'assistant' && row.content === 'Previous reply')).toBe(false);
            }
            return eventAck(value);
        }, value => value.kind === 'sourceConsent');
        expect(callback).toMatchObject({ state: 'callback', kind: 'sourceConsent' });
        expect(seen.slice(0, 2)).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS']);
        expect(seen).toContain('sourceControls'); expect(seen.at(-1)).toBe('chat_completion_settings_ready');
        expect(calls).toBe(0); expect(readChat(file)).toEqual(rows);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(callback);
        expect((await rpc(owner, 'generation.start', { ...start, config: { ...start.config, options: { ...options, depth: depth + 1 } } })).status).toBe(409);
        const body = { ...identity(owner), invocationId: start.invocationId, callbackId: callback.callbackId };
        const prepared = await request(consentRoute + 'prepare', 'POST', body);
        expect(prepared).toMatchObject({ status: 200, body: { text: '', type, target: { kind: 'character', id: 'Aria', chatId: 'Chat' } } });
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true, value: true })).status).toBe(409);
        expect(calls).toBe(0); expect(readChat(file)).toEqual(rows);
        const decision = { ...body, approvalToken: prepared.body.approvalToken, approve: true };
        expect(await request(consentRoute + 'decide', 'POST', decision)).toMatchObject({ status: 200, body: { state: 'authorized', requestId: prepared.body.requestId } });
        await acknowledgeOrdinaryStream(call, start);
        const record = await drained(prepared.body.requestId);
        expect(record).toMatchObject({ type, status: 'done', committed: true, providerDispatched: true });
        expect(calls).toBe(1);
        expect(bodies[0].messages.filter(row => row.role === 'user').map(row => row.content)).toEqual(expectedUsers);
        expect(JSON.stringify(bodies[0].messages)).not.toContain('pending recursive textarea');
        if (type === 'regenerate') {
            expect(bodies[0].messages).toContainEqual(expect.objectContaining({ role: 'assistant', content: 'Previous reply' }));
            expect(JSON.stringify(bodies[0].messages)).toContain('recursive last=Previous reply;type=regenerate');
        }
        const saved = readChat(file);
        expect(saved.filter(row => row.is_user)).toEqual(rows.filter(row => row.is_user));
        if (type === 'normal' || type === 'regenerate') {
            expect(saved.slice(1, -1)).toEqual(rows.slice(1));
            expect(saved.at(-1)).toMatchObject({ is_user: false, mes: 'Reply' });
        } else {
            expect(saved.slice(1, -1)).toEqual(rows.slice(1, -1));
            if (type === 'continue') expect(saved.at(-1)).toMatchObject({ mes: 'Previous replyReply', swipes: ['Other reply', 'Previous replyReply'], swipe_id: 1 });
            else expect(saved.at(-1)).toMatchObject({ mes: 'Reply', swipes: ['Other reply', 'Reply', null], swipe_id: 1 });
        }
        expect(journal(record)).not.toContain(secret); expect(journal(record)).not.toContain(prepared.body.approvalToken);
        expect((await rpc(owner, 'generation.poll', { invocationId: start.invocationId })).body.result).toMatchObject({ state: 'done', observation: { requestId: record.requestId, committed: true } });
        expect((await rpc(owner, 'generation.start', start)).status).toBe(409); expect(calls).toBe(1); expect(readChat(file)).toEqual(saved);
        expect(records().map(entry => entry.requestId)).toEqual([record.requestId]);
    }, 15000);

    test.each([['normal', 'chat_completion_settings_ready'], ['regenerate', 'sourceConsent']])('%s depth=5 cancellation at %s rejects late ACK, consent and replay without deleting the prior reply', async (type, phase) => {
        configureQuietContext();
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), before = fs.readFileSync(file);
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner);
        const start = invocation({ type, input: '/echo must remain pending', dryRun: false, options: { depth: 5 } }, 'sourceOrdinary');
        await call('generation.start', start);
        const callback = await drive(call, start, value => { expect(forbiddenCallbacks).not.toContain(value.kind); return eventAck(value); }, value => (value.event ?? value.kind) === phase);
        expect(callback.state).toBe('callback'); expect(calls).toBe(0); expect(fs.readFileSync(file)).toEqual(before);
        const binding = { invocationId: start.invocationId, callbackId: callback.callbackId }, body = { ...identity(owner), ...binding };
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
        let proposal;
        if (phase === 'sourceConsent') {
            const prepared = await request(consentRoute + 'prepare', 'POST', body);
            expect(prepared.status).toBe(200); proposal = prepared.body;
        }
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(callback);
        expect(await call('generation.cancel', start)).toMatchObject({ stopped: true });
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'error', observation: { status: 'cancelled', committed: false } });
        expect((await rpc(owner, 'generation.ack', { ...binding, ok: true, value: eventAck(callback) })).status).toBe(409);
        expect((await request(consentRoute + 'prepare', 'POST', body)).status).toBe(409);
        if (proposal) expect((await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: proposal.approvalToken, approve: true })).status).toBe(409);
        for (const scope of ['chat', 'global']) expect((await rpc(owner, 'macro.commit', { scope, expectedRevision: snapshot[scope].revision, variables: { forbidden: true }, generation: binding })).body.error?.code).toBe('conflict');
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result);
        expect(await drained(result.observation.requestId)).toMatchObject({ type, status: 'cancelled', committed: false, providerDispatched: false });
        expect(calls).toBe(0); expect(fs.readFileSync(file)).toEqual(before);
    }, 15000);

    test('ordinary depth=5 still requires a send grant before exposing final provider consent', async () => {
        configureQuietContext();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation']), call = caller(owner);
        const start = invocation({ type: 'normal', input: '/echo pending', dryRun: false, options: { depth: 5 } }, 'sourceOrdinary');
        await call('generation.start', start);
        const result = await drive(call, start, value => { expect([...forbiddenCallbacks, 'sourceConsent']).not.toContain(value.kind); return eventAck(value); });
        expect(result).toMatchObject({ state: 'error', observation: { committed: false } });
        expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    }, 15000);
});

describe('source impersonation composer generation', () => {
    const consentRoute = '/tavern-helper/browser/generation/consent/';
    function configureImpersonation(stream) {
        const settings = configureQuietContext(); settings.oai_settings.stream_openai = stream; settings.oai_settings.n = 1;
        writeSettings(directories, settings);
        providerRoute = (_request, response) => stream
            ? response.type('text/event-stream').end(token('*Hello') + token(' world*') + terminal)
            : response.json({ choices: [{ index: 0, message: { content: '*Hello world*' }, finish_reason: 'stop' }] });
    }
    async function authorize(owner, start, callback) {
        const body = { ...identity(owner), invocationId: start.invocationId, callbackId: callback.callbackId };
        const prepared = await request(consentRoute + 'prepare', 'POST', body);
        expect(prepared).toMatchObject({ status: 200, body: { type: 'impersonate', text: '' } });
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true })).status).toBe(409);
        expect((await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: prepared.body.approvalToken, approve: true })).status).toBe(200);
        return prepared.body;
    }
    test.each([false, true].flatMap(group => [false, true].map(stream => ({ group, stream }))))('writes the real input callback without transcript publication: %j', async ({ group, stream }) => {
        configureImpersonation(stream); const selected = group ? selectedGroup() : undefined;
        const file = selected?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl'), before = fs.readFileSync(file);
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send'], { selection: selected?.selection ?? selection });
        const callbacks = [], writes = [], proposals = [], processCommands = jest.fn(async () => false), takeInput = jest.fn(() => '');
        let composer = 'Original draft';
        const browser = sourceBrowser(owner, event => { if (event === 'impersonate_ready') expect(composer).toBe('*Hello world*'); }, undefined, {
            source: { processCommands, takeInput, peekInput: () => composer, writeImpersonateInput(text) { composer = text; writes.push(text); } },
            async onReply(operation, start, value) {
                if (operation !== 'generation.poll' || value.state !== 'callback') return value;
                callbacks.push(value);
                if (value.kind === 'sourceConsent') { proposals.push(await authorize(owner, start, value)); return { state: 'pending' }; }
                return value;
            },
        });
        const result = await browser.bridge.generateSourceOrdinary('impersonate', { quiet_prompt: 'Speak as the user' });
        expect(String(result)).toBe('*Hello world*'); expect(composer).toBe('*Hello world*');
        expect(writes.at(-1)).toBe('*Hello world*');
        if (stream) { expect(writes[0]).toBe(''); expect(writes).toContain('*Hello*'); }
        expect(takeInput).not.toHaveBeenCalled(); expect(processCommands).toHaveBeenCalledTimes(group ? 2 : 1); expect(proposals).toHaveLength(1);
        expect(callbacks.filter(value => ['sourceStream', 'sourceTranscript', 'toolBatch'].includes(value.kind))).toEqual([]);
        expect(browser.events.filter(value => ['impersonate_ready', 'generation_ended', 'message_received', 'character_message_rendered'].includes(value.event)).map(value => value.event)).toEqual(['impersonate_ready', 'generation_ended']);
        expect(browser.events.some(value => value.event === 'group_wrapper_started')).toBe(group);
        expect(fs.readFileSync(file)).toEqual(before); expect(calls).toBe(1);
        expect(await drained(proposals[0].requestId)).toMatchObject({ status: 'done', committed: false, providerDispatched: true });
        const start = browser.calls.find(value => value.operation === 'generation.start').args;
        const count = writes.length;
        await browser.bridge.generateSourceOrdinary('impersonate');
        expect(proposals).toHaveLength(2); expect(proposals[1].approvalToken).not.toBe(proposals[0].approvalToken); expect(calls).toBe(2);
        expect(writes.length).toBeGreaterThan(count); expect(fs.readFileSync(file)).toEqual(before);
        // The original invocation can only be observed; it cannot dispatch again.
        await rpc(owner, 'generation.start', start); expect(calls).toBe(2);
    }, 30_000);
    test.each(['cancel', 'retire'])('fences pending composer receipts and late acknowledgements after %s', async mode => {
        configureImpersonation(true);
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), before = fs.readFileSync(file);
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send'], { serviceOnly: true });
        const service = direct(owner, { assertSend() {}, transcriptRevision: () => readCharacterChatSnapshot(session, selection.characterId, selection.chatId).revision });
        const call = (operation, args) => service.dispatch(operation, args), start = invocation({ type: 'impersonate', input: '', dryRun: false }, 'sourceOrdinary');
        await call('generation.start', start);
        const consent = await drive(call, start, undefined, value => value.kind === 'sourceConsent');
        const prepared = await service.consent('prepare', { invocationId: start.invocationId, callbackId: consent.callbackId });
        expect(prepared.type).toBe('impersonate');
        await service.consent('decide', { invocationId: start.invocationId, callbackId: consent.callbackId, approvalToken: prepared.approvalToken, approve: true });
        const pending = await drive(call, start, undefined, value => value.kind === 'sourceImpersonateInput');
        expect(pending).toMatchObject({ text: '' });
        const binding = { invocationId: start.invocationId, callbackId: pending.callbackId };
        expect(service.macroCallback(binding)).toBeDefined();
        await expect(acknowledge(call, start.invocationId, pending, 'Forged input result')).rejects.toThrow();
        expect(await poll(call, start.invocationId)).toEqual(pending);
        if (mode === 'cancel') await call('generation.cancel', start); else service.dispose();
        expect(() => service.macroCallback(binding)).toThrow();
        await expect(acknowledge(call, start.invocationId, pending)).rejects.toThrow();
        expect(fs.readFileSync(file)).toEqual(before); expect(calls).toBe(0);
    });
});

describe('source ordinary generation provider consent', () => {
    const config = { type: 'normal', options: {}, input: 'Literal source question', dryRun: false };
    const consentRoute = '/tavern-helper/browser/generation/consent/';
    test('ordinary input rejects malformed acknowledgements and fences a cancelled late handoff before admission', async () => {
        configureQuietContext();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']);
        const call = caller(owner), start = invocation(config, 'sourceOrdinary');
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => value.kind === 'sourceOrdinaryInput');
        expect(callback).toMatchObject({ state: 'callback', type: 'normal' });
        const args = { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true };
        for (const value of [null, 42, 'x'.repeat(1_048_577), { input: 'Text' }, { input: 'Text', files: [null] }, { input: 'Text', files: [], unexpected: true }]) expect((await rpc(owner, 'generation.ack', { ...args, value })).status).toBe(400);
        expect(records()).toEqual([]); expect(calls).toBe(0);
        await call('generation.cancel', start);
        expect((await rpc(owner, 'generation.ack', { ...args, value: 'Late question' })).status).toBe(409);
        expect(await drive(call, start)).toMatchObject({ state: 'error' });
        expect(records()).toEqual([]); expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    }, 10_000);
    async function pendingConsent(type = 'normal', sourceOptions = {}) {
        configureQuietContext();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']);
        const call = caller(owner), start = invocation({ ...config, type, options: sourceOptions }, 'sourceOrdinary');
        await call('generation.start', start);
        const callback = await drive(call, start, value => {
            if (value.event === 'generate_after_data') value.args[0].prompt.push({ role: 'system', content: 'Source final-data edit' });
            return eventAck(value);
        }, value => value.kind === 'sourceConsent');
        expect(callback).not.toHaveProperty('error');
        expect(callback).toMatchObject({ state: 'callback', kind: 'sourceConsent' });
        expect(Object.keys(callback).sort()).toEqual(['callbackId', 'kind', 'macroEpoch', 'state']);
        expect(calls).toBe(0);
        const body = { ...identity(owner), invocationId: start.invocationId, callbackId: callback.callbackId };
        const prepared = await request(consentRoute + 'prepare', 'POST', body);
        expect(prepared.status).toBe(200);
        expect(prepared.body).toMatchObject({ text: type === 'normal' || type === 'continue' && sourceOptions.automatic_trigger ? config.input : '', type, target: { kind: 'character', id: 'Aria', chatId: 'Chat' } });
        return { owner, call, start, callback, body, proposal: prepared.body };
    }
    test('ordinary dispatch without a send grant fails before exposing provider consent', async () => {
        configureQuietContext();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation']);
        const call = caller(owner), start = invocation(config, 'sourceOrdinary');
        await call('generation.start', start);
        const result = await drive(call, start, value => { expect(value.kind).not.toBe('sourceConsent'); return eventAck(value); });
        expect(result).toMatchObject({ state: 'error', observation: { committed: false } });
        expect(calls).toBe(0);
    });
    test.each(['normal', 'swipe'])('only an explicit parent decision dispatches once and commits a persistent ordinary turn (%s)', async type => {
        const { owner, start, callback, body, proposal } = await pendingConsent(type, { force_name2: true, quietToLoud: true, quietName: 'Ignored text name', force_chid: 999999 });
        const deniedGuest = await request('/tavern-helper/browser/requests', 'POST', { ...body, requestId: crypto.randomUUID(), type: 'resource', operation: 'generation.ack', args: { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true } });
        expect(deniedGuest.status).toBe(409); expect(calls).toBe(0);
        expect((await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: 'f'.repeat(64), approve: true })).status).toBe(400);
        expect(calls).toBe(0);
        const approved = await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: proposal.approvalToken, approve: true });
        expect(approved).toMatchObject({ status: 200, body: { state: 'authorized', requestId: proposal.requestId, clientRequestId: proposal.clientRequestId } });
        await acknowledgeOrdinaryStream(caller(owner), start);
        const record = await drained(proposal.requestId);
        expect(record).toMatchObject({ status: 'done', committed: true, drained: true });
        const retired = await rpc(owner, 'generation.prompts.poll', {});
        expect(retired).toMatchObject({ status: 409, body: { error: { details: { requiresReview: true } } } });
        expect(calls).toBe(1);
        const saved = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        if (type === 'normal') expect(saved.slice(-2).map(row => row.mes)).toEqual([config.input, 'Reply']);
        else {
            expect(saved.slice(1, -1)).toEqual(initial.slice(1));
            expect(saved.at(-1)).toMatchObject({ mes: 'Reply', swipes: ['Reply'], swipe_id: 0 });
            expect(bodies[0].messages.some(row => row.role === 'assistant' && row.content === initial.at(-1).mes)).toBe(false);
        }
        expect(journal(getGeneration(proposal.requestId, session.handle, directories))).not.toContain(proposal.approvalToken);
        expect(bodies[0].messages.some(message => message.content === 'Source final-data edit')).toBe(true);
    });
    test.each(['normal', 'swipe'])('exact duplicate decisions are observation only and conflicting decisions cannot dispatch (%s)', async type => {
        const { call, start, body, proposal } = await pendingConsent(type);
        const decision = { ...body, approvalToken: proposal.approvalToken, approve: false };
        const declined = await request(consentRoute + 'decide', 'POST', decision);
        expect(declined).toMatchObject({ status: 200, body: { state: 'cancelled' } });
        expect(await request(consentRoute + 'decide', 'POST', decision)).toEqual(declined);
        expect((await request(consentRoute + 'decide', 'POST', { ...decision, approve: true })).status).toBe(409);
        expect((await drive(call, start)).state).toBe('error');
        expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });
    test('source stop fences a late parent approval without provider dispatch', async () => {
        const { call, start, body, proposal } = await pendingConsent();
        await call('generation.cancel', start);
        expect((await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: proposal.approvalToken, approve: true })).status).toBe(409);
        expect(calls).toBe(0); expect((await drive(call, start)).state).toBe('error');
    });
    test('transcript revision changes cannot reuse a prepared parent authorization', async () => {
        const { body, proposal } = await pendingConsent();
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl');
        writeChat(file, [...initial, { name: 'Reader', is_user: true, mes: 'A newer message' }]);
        expect((await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: proposal.approvalToken, approve: true })).status).toBe(409);
        expect(calls).toBe(0); expect(readChat(file).at(-1).mes).toBe('A newer message');
    });
    test('settings-ready cancellation needs no send grant and never reaches parent consent', async () => {
        configureQuietContext();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation']);
        const call = caller(owner), start = invocation(config, 'sourceOrdinary');
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => value.event === 'chat_completion_settings_ready');
        expect(callback).not.toHaveProperty('error');
        expect(callback.args[0].messages.map(message => message.content).join('\n')).toContain(config.input);
        await call('generation.cancel', start);
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'error', observation: { status: 'cancelled', committed: false } });
        expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).slice(1)).toEqual(initial.slice(1));
    });
    test.each(['normal', 'continue'])('automatic %s requires parent consent without staging the consumed textarea', async type => {
        const { owner, start, body, proposal } = await pendingConsent(type, { automatic_trigger: true });
        expect(proposal.text).toBe(config.input);
        expect((await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: proposal.approvalToken, approve: true })).status).toBe(200);
        await acknowledgeOrdinaryStream(caller(owner), start);
        await eventually(() => getGeneration(proposal.requestId, session.handle, directories).drained);
        expect(getGeneration(proposal.requestId, session.handle, directories)).toMatchObject({ status: 'done', committed: true });
        expect(calls).toBe(1); expect(JSON.stringify(bodies[0].messages)).not.toContain(config.input);
        const saved = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        expect(saved.slice(1).some(row => row.is_user)).toBe(false);
        if (type === 'normal') expect(saved.slice(1).map(row => row.mes)).toEqual([...initial.slice(1).map(row => row.mes), 'Reply']);
        else expect(saved.at(-1).mes).toBe(initial.at(-1).mes + 'Reply');
        expect((await rpc(owner, 'generation.start', start)).status).toBe(409); expect(calls).toBe(1);
    }, 15_000);
});

describe('source ordinary structured output', () => {
    const consentRoute = '/tavern-helper/browser/generation/consent/';
    const schema = { name: 'Answer', description: 'An ordinary source answer', value: { type: 'object' }, strict: false };
    const input = 'Literal source question';
    const startSchema = (jsonSchema = schema, type = 'normal') => invocation({ type, options: { jsonSchema }, input, dryRun: false }, 'sourceOrdinary');
    function configureSchema({ stream = false, description = 'Native character' } = {}) {
        const settings = configureQuietContext({ description });
        settings.oai_settings.stream_openai = stream;
        settings.extension_settings.regex = [{ id: 'schema-output-must-not-run', scriptName: 'Never clean structured output', findRegex: '/answer/g', replaceString: '{{setvar::schema_cleanup::forbidden}}{{setglobalvar::schema_cleanup::forbidden}}cleaned', placement: [2], markdownOnly: false, promptOnly: false }];
        writeSettings(directories, settings);
    }
    async function prepareConsent(owner, start, callback) {
        expect(callback).toMatchObject({ state: 'callback', kind: 'sourceConsent' });
        const body = { ...identity(owner), invocationId: start.invocationId, callbackId: callback.callbackId };
        const prepared = await request(consentRoute + 'prepare', 'POST', body);
        expect(prepared.status).toBe(200); expect(calls).toBe(0);
        return { body, proposal: prepared.body };
    }
    function trustedParent(owner, callbacks = [], proposals = []) {
        return async (operation, args, value) => {
            if (operation !== 'generation.poll' || value.state !== 'callback') return value;
            callbacks.push(value);
            if (value.kind !== 'sourceConsent') return value;
            const { body, proposal } = await prepareConsent(owner, args, value);
            proposals.push(proposal);
            // Guest callback ACKs cannot substitute for the authenticated parent.
            expect((await rpc(owner, 'generation.ack', { invocationId: args.invocationId, callbackId: value.callbackId, ok: true })).status).toBe(409);
            const authorized = await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: proposal.approvalToken, approve: true });
            expect(authorized).toMatchObject({ status: 200, body: { state: 'authorized', requestId: proposal.requestId } });
            return { state: 'pending' };
        };
    }

    test.each(['normal', 'regenerate', 'continue', 'swipe'])('nonstream %s returns source JSON without cleanup, output callbacks, transcript publication or review', async type => {
        configureSchema({ description: '{{setvar::schema_prepare::saved}}{{setglobalvar::schema_prepare::saved}}Native character' });
        const text = '{ "answer": "Aria: <think>keep</think> unfinished {{setvar::schema_result::forbidden}}{{setglobalvar::schema_result::forbidden}}" }';
        const expected = JSON.stringify(JSON.parse(text)), callbacks = [], proposals = [], dispatch = [];
        providerRoute = (_request, response) => {
            dispatch.push({ chat: readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')), settings: readSettings(directories) });
            response.json({ id: 'ordinary-schema-envelope', choices: [{ index: 0, finish_reason: 'stop', message: { content: text, reasoning_content: 'Retained provider reasoning' } }], usage: { prompt_tokens: 3, completion_tokens: 5 } });
        };
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']);
        const cleanUpMessage = jest.fn(({ getMessage }) => getMessage), processReasoning = jest.fn(), trimToEndSentence = jest.fn(value => value), removeReasoningFromString = jest.fn(value => value);
        const deactivateSendButtons = jest.fn(), activateSendButtons = jest.fn(), stops = { values: ['EPHEMERAL'], flushes: 0 };
        const browser = sourceBrowser(owner, (event, ...args) => {
            if (['generation_started', 'GENERATION_AFTER_COMMANDS'].includes(event)) expect(args).toEqual([type, { quiet_prompt: 'Schema question {{char}}' }, false]);
            if (event === 'chat_completion_prompt_ready') {
                expect(JSON.stringify(args[0].chat)).toContain('Schema question Aria');
                expect(args[0].chat.some(row => row.role === 'user' && row.content === input)).toBe(type === 'normal');
                args[0].chat.push({ role: 'system', content: 'Schema prompt listener edit' });
            }
            if (event === 'generate_after_data') {
                expect(args[0].prompt).toContainEqual({ role: 'system', content: 'Schema prompt listener edit' });
                args[0].prompt.push({ role: 'system', content: 'Schema final-data listener edit' });
            }
            if (event === 'chat_completion_settings_ready') {
                expect(args[0]).toMatchObject({ stream: false, json_schema: schema });
                expect(args[0].messages).toContainEqual({ role: 'system', content: 'Schema final-data listener edit' });
                args[0].temperature = 0.23;
                args[0].messages.push({ role: 'system', content: 'Schema settings listener edit' });
            }
        }, stops, { source: { processCommands: async () => false, takeInput: kind => kind === 'normal' ? input : '', cleanUpMessage, processReasoning, trimToEndSentence, removeReasoningFromString, deactivateSendButtons, activateSendButtons }, onReply: trustedParent(owner, callbacks, proposals) });
        await expect(browser.bridge.generateSourceOrdinary(type, { quiet_prompt: 'Schema question {{char}}', jsonSchema: structuredClone(schema) })).resolves.toBe(expected);
        expect(callbacks.some(value => value.kind === 'sourceOutput')).toBe(false);
        for (const event of ['message_sent', 'message_received', 'message_swiped', 'user_message_rendered', 'character_message_rendered', 'js_generation_before_end', 'js_generation_ended']) expect(browser.events.map(value => value.event)).not.toContain(event);
        for (const callback of [cleanUpMessage, processReasoning, trimToEndSentence, removeReasoningFromString]) expect(callback).not.toHaveBeenCalled();
        expect(deactivateSendButtons).toHaveBeenCalledTimes(1); expect(activateSendButtons).toHaveBeenCalledTimes(1); expect(stops).toEqual({ values: [], flushes: 1 });
        expect(proposals).toHaveLength(1); expect(proposals[0]).toMatchObject({ type, text: type === 'normal' ? input : '' });
        expect(dispatch[0].chat.slice(1)).toEqual(initial.slice(1)); expect(dispatch[0].chat[0].chat_metadata.variables.schema_prepare).toBe('saved');
        expect(dispatch[0].settings.extension_settings.variables.global.schema_prepare).toBe('saved');
        expect(bodies).toEqual([expect.objectContaining({ stream: false, temperature: 0.23, response_format: { type: 'json_schema', json_schema: { name: schema.name, description: schema.description, schema: schema.value, strict: false } }, messages: expect.arrayContaining(['Schema prompt listener edit', 'Schema final-data listener edit', 'Schema settings listener edit'].map(content => ({ role: 'system', content }))) })]);
        const record = await drained(proposals[0].requestId);
        expect(record).toMatchObject({ type, status: 'done', providerDispatched: true, committed: false, text: expected, usage: { promptTokens: 3, completionTokens: 5 }, snapshot: { messageIndex: null, sourceRawResult: expected } });
        expect(record.snapshot).not.toHaveProperty('sourceUiLifecycle'); expect(record.snapshot.requiresReview).not.toBe(true);
        expect(JSON.parse(journal(record))).toMatchObject({ committed: false, usage: { promptTokens: 3, completionTokens: 5 }, snapshot: { sourceRawResult: expected } });
        expect(journal(record)).not.toContain(secret); expect(journal(record)).not.toContain(proposals[0].approvalToken);
        const saved = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        expect(saved.slice(1)).toEqual(initial.slice(1));
        for (const key of ['schema_cleanup', 'schema_result']) {
            expect(saved[0].chat_metadata.variables[key]).toBeUndefined();
            expect(readSettings(directories).extension_settings.variables.global[key]).toBeUndefined();
        }
        const start = browser.calls.find(value => value.operation === 'generation.start').args, call = caller(owner);
        const result = await poll(call, start.invocationId);
        expect(result).toMatchObject({ state: 'done', result: expected, sourceQuietUnblocked: true, observation: { requestId: record.requestId, committed: false, drained: true } });
        expect(result).not.toHaveProperty('requiresReview');
        const ack = browser.calls.find(value => value.operation === 'generation.ack' && value.args.value?.args?.[0]?.json_schema).args;
        expect(await call('generation.ack', ack)).toEqual({ acknowledged: true });
        expect((await rpc(owner, 'generation.ack', { ...ack, value: { args: [{ ...ack.value.args[0], temperature: 0.99 }] } })).status).toBe(409);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result); expect(calls).toBe(1);
        browser.dispose(); clearGenerations();
        const restored = direct(owner), repeat = (operation, args) => restored.dispatch(operation, args);
        await repeat('generation.start', start);
        expect(await poll(repeat, start.invocationId)).toMatchObject({ state: 'done', result: expected, observation: { requestId: record.requestId, committed: false, drained: true } });
        expect(calls).toBe(1); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(saved);
    }, 15_000);

    test.each([
        ['invalid JSON', undefined, '{}'], ['invalid JSON', false, '{}'], ['invalid JSON', true, 'invalid JSON'],
        ['null', undefined, '{}'], ['null', true, 'null'], ['false', undefined, 'false'], ['false', true, 'false'],
    ])('nonstream extraction of %j uses returnInvalid=%s before ordinary output cleanup', async (text, returnInvalid, expected) => {
        configureSchema();
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: text } }] });
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), callbacks = [], proposals = [];
        const browser = sourceBrowser(owner, undefined, undefined, { source: { processCommands: async () => false, takeInput: () => input }, onReply: trustedParent(owner, callbacks, proposals) });
        await expect(browser.bridge.generateSourceOrdinary('normal', { jsonSchema: { ...schema, ...(returnInvalid === undefined ? {} : { returnInvalid }) } })).resolves.toBe(expected);
        expect(callbacks.some(value => value.kind === 'sourceOutput')).toBe(false);
        expect(await drained(proposals[0].requestId)).toMatchObject({ committed: false, snapshot: { messageIndex: null, sourceRawResult: expected } });
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial); expect(calls).toBe(1);
        expect(bodies[0].response_format.json_schema).not.toHaveProperty('returnInvalid');
    }, 15_000);

    test.each(['ordinary', 'quiet', 'raw', 'rawData'].flatMap(method => [false, true].map(returnInvalid => [method, returnInvalid])))('Perplexity %s schema parses captured reasoning settings and preserves raw invalid output (%s)', async (method, returnInvalid) => {
        configureSchema();
        jest.replaceProperty(PROVIDER_PROFILES.perplexity, 'baseUrl', `${base}/provider/v1`);
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: 'perplexity', perplexity_model: 'sonar-reasoning-pro', reverse_proxy: 'http://127.0.0.1:1', proxy_password: 'must-not-use-proxy' });
        Object.assign(settings.power_user, { trim_spaces: true, reasoning: { auto_parse: true, prefix: '[r.*]', suffix: '[/r?]' } });
        writeSettings(directories, settings);
        const { SECRET_KEYS, writeSecret } = await import('../dist/src/endpoints/secrets.js');
        writeSecret(directories, SECRET_KEYS.PERPLEXITY, secret);
        const text = ` \n[r.*]Private reasoning\n{{incglobalvar::perplexity_output_must_not_run}}[/r?] ${returnInvalid ? 'false' : '{ "answer": 7 }'} `;
        providerRoute = (_request, response) => {
            // Mutate only after dispatch: changes before parent consent correctly
            // invalidate its inspected settings and can fence the browser owner.
            const current = readSettings(directories);
            current.power_user.reasoning = { auto_parse: false, prefix: '<changed>', suffix: '</changed>' };
            writeSettings(directories, current);
            response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: text } }], usage: { completion_tokens: 9 } });
        };
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), callbacks = [], proposals = [];
        const browser = sourceBrowser(owner, undefined, undefined, { source: { processCommands: async () => false, takeInput: () => input }, onReply: trustedParent(owner, callbacks, proposals) });
        const jsonSchema = { ...schema, returnInvalid };
        const result = method === 'ordinary'
            ? await browser.bridge.generateSourceOrdinary('normal', { jsonSchema })
            : method === 'quiet' ? await browser.bridge.generateSourceQuiet({ quietPrompt: 'Question', jsonSchema })
                : await browser.bridge[method === 'raw' ? 'generateSourceRaw' : 'generateSourceRawData']({ prompt: 'Question', jsonSchema });
        const expected = returnInvalid ? text : '{"answer":7}';
        expect(result).toBe(expected);
        expect(calls).toBe(1); expect(authorizations).toEqual([`Bearer ${secret}`]);
        expect(bodies[0]).toMatchObject({ model: 'sonar-reasoning-pro', stream: false, response_format: { type: 'json_schema', json_schema: { schema: schema.value } } });
        expect(bodies[0].response_format.json_schema).toEqual({ schema: schema.value });
        expect(bodies[0]).not.toHaveProperty('stop');
        const outputCallbacks = callbacks.filter(value => value.kind === 'sourceOutput');
        if (method === 'quiet') expect(outputCallbacks).toEqual([expect.objectContaining({ sourceQuiet: true, schema: true, text: expected })]);
        else expect(outputCallbacks).toEqual([]);
        const record = await drained(records()[0].requestId);
        expect(record).toMatchObject({ status: 'done', committed: false, usage: { completionTokens: 9 }, snapshot: { sourceRawResult: expected } });
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        expect(readSettings(directories).extension_settings.variables?.global?.perplexity_output_must_not_run).toBeUndefined();
        expect(journal(record)).not.toContain(secret);
        const start = browser.calls.find(value => value.operation === 'generation.start').args, call = caller(owner);
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toMatchObject({ state: 'done', result: expected });
        expect(calls).toBe(1);
    }, 15_000);

    test.each(['normal', 'regenerate', 'continue', 'swipe', 'manual-continue', 'unanswered-swipe', 'system-swipe', 'indexed-swipe', 'pending-swipe'].flatMap(scenario => [true, false].map(stream => ({ scenario, stream }))))('ordinary source box $scenario stream=$stream persists source cleanup through observation-only recovery', async ({ scenario, stream }) => {
        const manual = scenario === 'manual-continue', swipeTarget = scenario.endsWith('-swipe'), type = manual ? 'continue' : swipeTarget ? 'swipe' : scenario;
        configureSchema({ stream });
        const settings = readSettings(directories);
        settings.extension_settings.regex = [{ id: 'source-cleanup-once', scriptName: 'Native output must not run after source cleanup', findRegex: '/delta/g', replaceString: 'stored', placement: [2], markdownOnly: false, promptOnly: false }];
        settings.oai_settings.show_thoughts = true;
        writeSettings(directories, settings);
        const text = '  Aria: delta   ', chunk = 'delta';
        if (type === 'continue' && !manual) writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), [initial[0], { ...initial.at(-1), extra: { title: 'Source title', append_title: true } }]);
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl');
        if (swipeTarget) writeChat(file, [...initial, { name: scenario === 'system-swipe' ? 'Narrator' : 'Reader', is_user: scenario === 'unanswered-swipe', is_system: scenario === 'system-swipe', mes: 'Saved swipe target',
            ...(['indexed-swipe', 'pending-swipe'].includes(scenario) ? { swipes: ['Saved swipe target', 'Other'], swipe_id: scenario === 'pending-swipe' ? 2 : 0 } : {}) }]);
        const original = readChat(file);
        const fullText = (manual ? input : type === 'continue' ? `${initial.at(-1).mes}\n\nSource title` : '') + text;
        const cleaned = value => value.trim().replace(/^Aria: /, '');
        const persisted = cleaned(fullText), expected = stream ? fullText : persisted, cleanupCount = 2;
        providerRoute = (_request, response) => stream ? response.type('text/event-stream').end(token(text) + terminal) : response.json({ choices: [{ index: 0, message: { content: text, reasoning_content: 'Source thinking' }, finish_reason: 'stop' }] });
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), callbacks = [], proposals = [];
        const cleanUpMessage = jest.fn(({ getMessage }) => cleaned(getMessage)), processReasoning = jest.fn(text => `Processed ${text}`);
        const browser = sourceBrowser(owner, undefined, undefined, { source: { processCommands: async () => false, takeInput: () => type === 'continue' && !manual ? '' : input, cleanUpMessage, processReasoning }, onReply: trustedParent(owner, callbacks, proposals) });
        const result = await browser.bridge.generateSourceOrdinary(type, {});
        expect(result).toBeInstanceOf(String); expect(String(result)).toBe(expected);
        expect(Object.getOwnPropertyDescriptors(result)).toMatchObject({
            messageChunk: { value: chunk, enumerable: false, configurable: false, writable: false },
            ...(stream ? { fromStream: { value: true, enumerable: false, configurable: false, writable: false } } : {}),
        });
        if (!stream) expect(result).not.toHaveProperty('fromStream');
        expect(cleanUpMessage).toHaveBeenCalledTimes(cleanupCount);
        expect(cleanUpMessage).toHaveBeenNthCalledWith(1, { getMessage: text, isImpersonate: false, isContinue: type === 'continue', displayIncompleteSentences: false });
        expect(cleanUpMessage).toHaveBeenNthCalledWith(2, { getMessage: fullText, isImpersonate: false, isContinue: type === 'continue', displayIncompleteSentences: false, ...(stream ? { stoppingStrings: [] } : {}) });
        expect(processReasoning).toHaveBeenCalledTimes(stream ? 0 : 1);
        if (!stream) {
            expect(processReasoning).toHaveBeenCalledWith('Source thinking');
            expect(processReasoning.mock.invocationCallOrder[0]).toBeGreaterThan(cleanUpMessage.mock.invocationCallOrder[0]);
            expect(processReasoning.mock.invocationCallOrder[0]).toBeLessThan(cleanUpMessage.mock.invocationCallOrder[1]);
        }
        expect(callbacks.filter(value => value.kind === 'sourceOutput')).toEqual([
            expect.objectContaining({ sourceOrdinary: true, type, text }),
            expect.objectContaining({ sourceOrdinary: true, type, text: fullText, ...(stream ? { streamFinal: true } : { reasoning: 'Source thinking' }) }),
        ]);
        for (const output of callbacks.filter(value => value.kind === 'sourceOutput')) {
            expect(output).not.toHaveProperty('swipeStream');
            if (stream) expect(output).not.toHaveProperty('reasoning');
            else expect(output).not.toHaveProperty('streamFinal');
        }
        const record = await drained(proposals[0].requestId), streamResult = { text: expected, messageChunk: chunk, ...(stream ? { fromStream: true } : {}) };
        expect(record).toMatchObject({ status: 'done', committed: true, snapshot: { sourceOrdinaryResult: streamResult } });
        expect(record.text).toBe(persisted); expect(record.text).not.toContain('stored');
        expect(JSON.parse(journal(record)).snapshot.sourceOrdinaryResult).toEqual(streamResult);
        const start = browser.calls.find(value => value.operation === 'generation.start').args;
        const terminalResult = (await rpc(owner, 'generation.poll', { invocationId: start.invocationId })).body.result;
        expect(terminalResult).toMatchObject({ state: 'done', result: expected, sourceOrdinary: { messageChunk: chunk }, requiresReview: true });
        expect((await rpc(owner, 'generation.poll', { invocationId: start.invocationId })).body.result).toEqual(terminalResult);
        expect((await rpc(owner, 'generation.start', start)).status).toBe(409);
        const saved = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        expect(saved.at(-1).mes).toBe(persisted);
        if (!stream) expect(saved.at(-1).extra.reasoning).toBe('Processed Source thinking');
        if (manual) {
            expect(proposals[0].text).toBe(input);
            expect(saved.at(-1)).toMatchObject({ is_user: true, mes: expect.stringContaining(input) });
            expect(record.snapshot.message).toMatchObject({ is_user: true });
        }
        if (swipeTarget) {
            expect(proposals[0].text).toBe('');
            const indexed = ['indexed-swipe', 'pending-swipe'].includes(scenario);
            expect(saved.slice(1, -1)).toEqual(indexed ? original.slice(1, -1) : original.slice(1));
            expect(saved.at(-1)).toMatchObject({ mes: chunk, swipe_id: scenario === 'pending-swipe' ? 2 : 0,
                swipes: scenario === 'pending-swipe' ? ['Saved swipe target', 'Other', chunk] : indexed ? [chunk, 'Other', null] : [chunk] });
            expect(bodies[0].messages.some(row => row.content === 'Greeting')).toBe(scenario !== 'system-swipe');
            expect(bodies[0].messages.some(row => row.content === 'Saved swipe target')).toBe(false);
        }
        browser.dispose(); clearGenerations();
        const restored = direct(owner), repeat = (operation, args) => restored.dispatch(operation, args);
        await repeat('generation.start', start);
        const { sourceQuietUnblocked, ...retainedTerminal } = terminalResult;
        expect(sourceQuietUnblocked).toBe(true);
        expect(await poll(repeat, start.invocationId)).toEqual(retainedTerminal);
        expect(calls).toBe(1); expect(cleanUpMessage).toHaveBeenCalledTimes(cleanupCount);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(saved);
    }, 15_000);

    test.each([false, true])('ordinary multi-choice cleanup preserves indexed alternates before final main cleanup (stream=%s)', async stream => {
        configureSchema({ stream });
        const settings = readSettings(directories);
        settings.oai_settings.n = 3;
        writeSettings(directories, settings);
        const main = '  Main source text  ', alternatives = ['  First alternate  ', '  Second alternate  '];
        const choices = [main, ...alternatives].map((content, index) => ({ index, ...(stream ? { delta: { content } } : { message: { content, reasoning_content: index === 0 ? 'Main reasoning' : 'Ignored alternate reasoning' }, finish_reason: 'stop' }) }));
        providerRoute = (_request, response) => stream ? response.type('text/event-stream').end(`data: ${JSON.stringify({ choices: [choices[0], choices[2], choices[1]] })}\n\n${terminal}`)
            : response.json({ choices: [choices[0], choices[2], choices[1]] });
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), callbacks = [], proposals = [], order = [];
        let finalized = false;
        const cleanUpMessage = jest.fn(({ getMessage, stoppingStrings }) => {
            order.push(getMessage);
            return (stoppingStrings !== undefined && getMessage === main) || finalized ? 'Final main text' : getMessage.trim();
        });
        const processReasoning = jest.fn(value => { order.push('reasoning'); finalized = true; return `Processed ${value}`; });
        const browser = sourceBrowser(owner, undefined, undefined, { source: { processCommands: async () => false, takeInput: () => input, cleanUpMessage, processReasoning }, onReply: trustedParent(owner, callbacks, proposals) });
        const result = await browser.bridge.generateSourceOrdinary('normal', {});
        expect(String(result)).toBe(stream ? main : 'Final main text'); expect(result.messageChunk).toBe(main.trim());
        expect(order).toEqual(stream ? [main, ...alternatives, main] : [...alternatives, main, 'reasoning', main]);
        const outputs = callbacks.filter(value => value.kind === 'sourceOutput');
        expect(outputs.map(({ text, swipeStream, streamFinal, reasoning }) => ({ text, swipeStream, streamFinal, reasoning }))).toEqual([
            ...(stream ? [{ text: main, swipeStream: undefined, streamFinal: undefined, reasoning: undefined }] : []),
            ...alternatives.map(text => ({ text, swipeStream: stream, streamFinal: undefined, reasoning: undefined })),
            ...(!stream ? [{ text: main, swipeStream: undefined, streamFinal: undefined, reasoning: undefined }] : []),
            { text: main, swipeStream: undefined, streamFinal: stream ? true : undefined, reasoning: stream ? undefined : 'Main reasoning' },
        ]);
        const acknowledgements = browser.calls.filter(value => value.operation === 'generation.ack' && outputs.some(output => output.callbackId === value.args.callbackId));
        expect(acknowledgements.map(value => value.args.value)).toEqual([
            ...(stream ? [main.trim()] : []), ...alternatives.map(value => value.trim()), ...(!stream ? [main.trim()] : []),
            stream ? 'Final main text' : { text: 'Final main text', reasoning: 'Processed Main reasoning' },
        ]);
        expect(cleanUpMessage).toHaveBeenCalledTimes(4); expect(processReasoning).toHaveBeenCalledTimes(stream ? 0 : 1);
        expect(bodies[0]).toMatchObject({ stream, n: 3 }); expect(calls).toBe(1);
        const record = await drained(proposals[0].requestId);
        expect(record).toMatchObject({ status: 'done', committed: true, text: 'Final main text' });
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).at(-1)).toMatchObject({ mes: 'Final main text', swipes: ['Final main text', ...alternatives.map(value => value.trim())] });
    }, 15_000);

    test.each(['cancel', 'failure'].flatMap(action => ['stream-delta', 'stream-final', 'nonstream-delta', 'nonstream-final'].map(pass => ({ action, pass }))))('ordinary cleanup $action at pass $pass never publishes a late result or replays paid work', async ({ action, pass }) => {
        const stream = pass.startsWith('stream-'), final = pass.endsWith('-final');
        configureSchema({ stream });
        if (!stream) providerRoute = (_request, response) => response.json({ choices: [{ index: 0, message: { content: 'Reply', reasoning_content: 'Plan' }, finish_reason: 'stop' }] });
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner), start = startSchema(stream ? schema : undefined);
        if (!stream) start.config.options = {};
        await call('generation.start', start);
        const consent = await drive(call, start, undefined, value => value.kind === 'sourceConsent');
        const { body, proposal } = await prepareConsent(owner, start, consent);
        expect((await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: proposal.approvalToken, approve: true })).status).toBe(200);
        let output = await drive(call, start, undefined, value => value.kind === 'sourceOutput');
        if (final) {
            await acknowledge(call, start.invocationId, output);
            output = await drive(call, start, undefined, value => value.kind === 'sourceOutput');
            expect(output.streamFinal).toBe(stream ? true : undefined);
            expect(output.reasoning).toBe(stream ? undefined : 'Plan');
            for (const value of stream ? [null, { text: 'Reply', reasoning: 'Plan' }, 1, false] : ['Reply', null, { text: 'Reply' }, { text: 'Reply', reasoning: 1 }, { text: 'Reply', reasoning: 'Plan', extra: true }]) {
                const rejected = await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: output.callbackId, ok: true, value });
                expect(rejected.status).toBe(400);
                expect(await poll(call, start.invocationId)).toEqual(output);
            }
        }
        expect(output).toMatchObject({ sourceOrdinary: true, text: 'Reply' }); expect(calls).toBe(1);
        if (action === 'cancel') {
            await call('generation.cancel', start);
            expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: output.callbackId, ok: true, value: 'Late chunk' })).status).toBe(409);
        } else await call('generation.ack', { invocationId: start.invocationId, callbackId: output.callbackId, ok: false, error: 'Source cleanup failed' });
        const result = await drive(call, start), record = await drained(proposal.requestId);
        expect(result).toMatchObject({ state: 'error', observation: { committed: false } });
        if (action === 'failure') expect(result.sourceQuietUnblocked).toBe(true);
        else expect(result).not.toHaveProperty('sourceQuietUnblocked');
        expect(result).not.toHaveProperty('result'); expect(result).not.toHaveProperty('sourceOrdinary');
        expect(record).toMatchObject({ providerDispatched: true, committed: false }); expect(record.snapshot ?? {}).not.toHaveProperty('sourceOrdinaryResult');
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result); expect(calls).toBe(1);
    }, 15_000);

    test.each(['stream', 'json_schema'])('settings cannot mutate admitted ordinary schema %s authority', async field => {
        configureSchema();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']);
        const browser = sourceBrowser(owner, (event, settings) => {
            if (event !== 'chat_completion_settings_ready') return;
            expect(settings).toMatchObject({ stream: false, json_schema: schema });
            if (field === 'stream') settings.stream = true;
            else settings.json_schema.value = { type: 'string' };
        }, undefined, { source: { processCommands: async () => false, takeInput: () => input }, onReply: trustedParent(owner) });
        await expect(browser.bridge.generateSourceOrdinary('normal', { jsonSchema: schema })).rejects.toThrow('Completion settings cannot change admitted provider or tool authority.');
        expect(calls).toBe(0); expect(records()[0]).toMatchObject({ status: 'error', committed: false, drained: true });
        expect(records()[0].providerDispatched).not.toBe(true);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    }, 15_000);

    test.each(['settings', 'consent'])('cancellation during %s fences schema dispatch, late ACK or parent approval and duplicate caller keys', async phase => {
        configureSchema();
        const { owner } = await admitted(phase === 'settings' ? ['dom', 'network', 'data', 'generation'] : ['dom', 'network', 'data', 'generation', 'send']);
        const call = caller(owner), start = startSchema();
        await call('generation.start', start);
        const pending = await drive(call, start, undefined, value => phase === 'settings' ? value.event === 'chat_completion_settings_ready' : value.kind === 'sourceConsent');
        expect(pending).toMatchObject({ state: 'callback' });
        const consent = phase === 'consent' ? await prepareConsent(owner, start, pending) : undefined;
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(pending);
        await call('generation.cancel', start);
        if (consent) expect((await request(consentRoute + 'decide', 'POST', { ...consent.body, approvalToken: consent.proposal.approvalToken, approve: true })).status).toBe(409);
        else expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: pending.callbackId, ok: true, value: eventAck(pending) })).status).toBe(409);
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'error', observation: { status: 'cancelled', committed: false, drained: true } }); expect(result).not.toHaveProperty('sourceQuietUnblocked');
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result);
        expect(await drained(result.observation.requestId)).toMatchObject({ providerDispatched: false, committed: false });
        expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test('declined trusted parent consent never dispatches or publishes a structured turn', async () => {
        configureSchema();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner), start = startSchema();
        await call('generation.start', start);
        const pending = await drive(call, start, undefined, value => value.kind === 'sourceConsent'), { body, proposal } = await prepareConsent(owner, start, pending);
        const decision = { ...body, approvalToken: proposal.approvalToken, approve: false }, denied = await request(consentRoute + 'decide', 'POST', decision);
        expect(denied).toMatchObject({ status: 200, body: { state: 'cancelled' } }); expect(await request(consentRoute + 'decide', 'POST', decision)).toEqual(denied);
        expect((await request(consentRoute + 'decide', 'POST', { ...decision, approve: true })).status).toBe(409);
        expect(await drive(call, start)).toMatchObject({ state: 'error', observation: { committed: false, drained: true } });
        expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each([
        ['missing name', { value: {} }], ['empty name', { name: '', value: {} }], ['invalid name', { name: 'Invalid name', value: {} }],
        ['long name', { name: 'x'.repeat(65), value: {} }], ['long description', { ...schema, description: 'x'.repeat(4097) }],
        ['null value', { ...schema, value: null }], ['array value', { ...schema, value: [] }], ['string value', { ...schema, value: '{}' }],
        ['strict flag', { ...schema, strict: 'false' }], ['returnInvalid flag', { ...schema, returnInvalid: 'true' }], ['unknown key', { ...schema, unsupported: true }],
    ])('rejects malformed %s schema before commands, macros, consent or admission', async (_label, jsonSchema) => {
        configureSchema({ description: '{{setvar::invalid_schema::forbidden}}{{setglobalvar::invalid_schema::forbidden}}Guide' });
        const { owner } = await admitted(), call = caller(owner), start = startSchema(jsonSchema);
        const before = fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl')), settings = fs.readFileSync(path.join(root, 'settings.json')), callbacks = [];
        await call('generation.start', start);
        expect(await drive(call, start, value => { callbacks.push(value); return eventAck(value); })).toMatchObject({ state: 'error', error: { code: 'validation' } });
        expect(callbacks).toEqual([]); expect(records()).toEqual([]); expect(calls).toBe(0);
        expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test.each([0, 1])('schema serialized value at one MiB plus %s bytes enforces the source admission bound', async excess => {
        configureSchema();
        const { owner } = await admitted(), call = caller(owner);
        const value = { description: 'x'.repeat(1_048_576 - Buffer.byteLength(JSON.stringify({ description: '' })) + excess) };
        const start = startSchema({ ...schema, value });
        await call('generation.start', start);
        const result = await drive(call, start, undefined, callback => callback.event === 'generation_started');
        if (excess) expect(result).toMatchObject({ state: 'error', error: { code: 'validation' } });
        else {
            expect(result).toMatchObject({ state: 'callback', event: 'generation_started' });
            await call('generation.cancel', start); expect((await drive(call, start)).state).toBe('error');
        }
        expect(records()).toEqual([]); expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each(['http failure', 'unsolicited SSE'])('nonstream schema %s retains a failed journal, releases controls once and never invents a completion envelope', async format => {
        configureSchema();
        providerRoute = (_request, response) => format === 'http failure' ? response.status(502).json({ error: 'Provider failed' }) : response.type('text/event-stream').end(token('{"answer":7}') + terminal);
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), proposals = [], callbacks = [], stops = { values: ['KEEP UNTIL DISPATCH'], flushes: 0 }, activateSendButtons = jest.fn();
        const browser = sourceBrowser(owner, undefined, stops, { source: { processCommands: async () => false, takeInput: () => input, activateSendButtons }, onReply: trustedParent(owner, callbacks, proposals) });
        await expect(browser.bridge.generateSourceOrdinary('normal', { jsonSchema: schema })).rejects.toThrow();
        const record = await drained(proposals[0].requestId);
        expect(record).toMatchObject({ providerDispatched: true, committed: false }); expect(record.status).not.toBe('done'); expect(record.snapshot?.sourceRawResult).toBeUndefined();
        expect(callbacks.some(value => value.kind === 'sourceOutput')).toBe(false); expect(activateSendButtons).toHaveBeenCalledTimes(1); expect(stops).toEqual({ values: [], flushes: 1 });
        const start = browser.calls.find(value => value.operation === 'generation.start').args, call = caller(owner);
        const result = await poll(call, start.invocationId); expect(result).toMatchObject({ state: 'error', sourceQuietUnblocked: true });
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result);
        expect(calls).toBe(1); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    }, 15_000);

    test('streaming schema forwards the admitted schema through the existing durable ordinary transcript lifecycle', async () => {
        configureSchema({ stream: true });
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner), start = startSchema(), callbacks = [];
        await call('generation.start', start);
        const pending = await drive(call, start, value => {
            callbacks.push(value);
            if (value.event === 'chat_completion_settings_ready') expect(value.args[0]).toMatchObject({ stream: true, json_schema: schema });
            return eventAck(value);
        }, value => value.kind === 'sourceConsent');
        const { body, proposal } = await prepareConsent(owner, start, pending);
        expect((await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: proposal.approvalToken, approve: true })).status).toBe(200);
        await acknowledgeOrdinaryStream(call, start, callbacks);
        const record = await drained(proposal.requestId);
        expect(record).toMatchObject({ status: 'done', committed: true, providerDispatched: true });
        const result = await rpc(owner, 'generation.poll', { invocationId: start.invocationId });
        expect(result).toMatchObject({ status: 200, body: { result: { state: 'done', requiresReview: true, observation: { committed: true, drained: true } } } });
        expect(result.body.result).toMatchObject({ result: 'Reply', sourceOrdinary: { messageChunk: 'Reply' }, sourceQuietUnblocked: true });
        expect(callbacks.filter(value => value.kind === 'sourceOutput')).toEqual([
            expect.objectContaining({ sourceOrdinary: true, type: 'normal', text: 'Reply' }),
            expect.objectContaining({ sourceOrdinary: true, type: 'normal', text: 'Reply', streamFinal: true }),
        ]);
        expect(bodies[0]).toMatchObject({ stream: true, response_format: { type: 'json_schema', json_schema: { name: schema.name, description: schema.description, schema: schema.value, strict: false } } });
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).slice(-2).map(row => row.mes)).toEqual([input, 'Reply']);
        expect((await rpc(owner, 'generation.start', start)).status).toBe(409); expect(calls).toBe(1);
    });
});

describe('source ordinary quietImage API', () => {
    const consentRoute = '/tavern-helper/browser/generation/consent/';
    const imageParts = messages => messages.flatMap(row => Array.isArray(row.content) ? row.content : []).filter(part => part.type === 'image_url');
    const imagePart = () => ({ type: 'image_url', image_url: { url: pngImageURL, detail: 'low' } });
    function configureImages(options = {}) {
        const settings = configureQuietContext(options);
        Object.assign(settings.oai_settings, { media_inlining: true, inline_image_quality: 'low' });
        writeSettings(directories, settings);
        return settings;
    }
    async function prepareConsent(owner, start, callback) {
        expect(callback).toMatchObject({ state: 'callback', kind: 'sourceConsent' });
        const body = { ...identity(owner), invocationId: start.invocationId, callbackId: callback.callbackId };
        const prepared = await request(consentRoute + 'prepare', 'POST', body);
        expect(prepared.status).toBe(200); expect(calls).toBe(0);
        return { body, proposal: prepared.body };
    }

    test.each(['normal', 'swipe'].flatMap(type => ['data', 'file', 'saved image', 'history gallery', 'legacy swipes'].map(format => [type, format])))('source ordinary quietImage %s %s carries validated parts through source callbacks and trusted consent exactly once', async (type, format) => {
        configureImages();
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), rows = structuredClone(initial);
        const local = path.join(directories.files, 'ordinary-image.png'), savedImage = path.join(directories.userImages, 'Aria', 'ordinary image.png');
        fs.writeFileSync(local, pngImageBytes); fs.mkdirSync(path.dirname(savedImage), { recursive: true }); fs.writeFileSync(savedImage, pngImageBytes);
        const localURL = format === 'saved image' ? 'user/images/Aria/ordinary%20image.png' : '/user/files/ordinary-image.png';
        const history = ['history gallery', 'legacy swipes'].includes(format);
        if (format === 'history gallery') rows.at(-1).extra = { media: [{ type: 'image', url: 'https://ignored.invalid/unselected.png' }, { type: 'image', url: localURL }], media_display: 'gallery', media_index: 1 };
        if (format === 'legacy swipes') rows.at(-1).extra = { image: pngImageURL, image_swipes: ['https://ignored.invalid/unselected.png', pngImageURL] };
        writeChat(file, rows);
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner);
        const start = invocation({ type, input: 'Literal source question', dryRun: false, options: { quiet_prompt: '{{setvar::ordinary_image_seen::yes}}Inspect image', ...(!history ? { quietImage: format === 'data' ? pngImageURL : localURL } : {}) } }, 'sourceOrdinary');
        const expected = history && type === 'swipe' ? [] : [imagePart()], seen = [];
        await call('generation.start', start);
        const callback = await drive(call, start, value => {
            if (value.event === 'chat_completion_prompt_ready') {
                seen.push(value.event); expect(imageParts(value.args[0].chat)).toEqual(expected);
                expect(value.args[0].chat.some(row => row.content === 'Greeting' || Array.isArray(row.content) && row.content.some(part => part.text === 'Greeting'))).toBe(type !== 'swipe');
                value.args[0].chat.push({ role: 'system', content: 'Image prompt listener edit' });
            }
            if (value.event === 'generate_after_data') {
                seen.push(value.event); expect(imageParts(value.args[0].prompt)).toEqual(expected);
                expect(value.args[0].prompt).toContainEqual({ role: 'system', content: 'Image prompt listener edit' });
                value.args[0].prompt.push({ role: 'system', content: 'Image final-data listener edit' });
            }
            if (value.event === 'chat_completion_settings_ready') {
                seen.push(value.event); expect(imageParts(value.args[0].messages)).toEqual(expected);
                expect(value.args[0].messages).toContainEqual({ role: 'system', content: 'Image final-data listener edit' });
                value.args[0].messages.push({ role: 'system', content: 'Image settings listener edit' });
            }
            return eventAck(value);
        }, value => value.kind === 'sourceConsent');
        const { body, proposal } = await prepareConsent(owner, start, callback);
        expect(seen).toEqual(['chat_completion_prompt_ready', 'generate_after_data', 'chat_completion_settings_ready']);
        expect(readChat(file)[0].chat_metadata.variables.ordinary_image_seen).toBe('yes');
        expect(readChat(file).slice(1)).toEqual(rows.slice(1));
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true, value: { approve: true, approvalToken: proposal.approvalToken } })).status).toBe(409);
        expect(calls).toBe(0);
        const decision = { ...body, approvalToken: proposal.approvalToken, approve: true };
        const authorized = await request(consentRoute + 'decide', 'POST', decision);
        expect(authorized).toMatchObject({ status: 200, body: { state: 'authorized', requestId: proposal.requestId } });
        await acknowledgeOrdinaryStream(call, start);
        const record = await drained(proposal.requestId);
        expect(record).toMatchObject({ status: 'done', committed: true, providerDispatched: true }); expect(calls).toBe(1);
        expect(imageParts(bodies[0].messages)).toEqual(expected);
        for (const content of ['Image prompt listener edit', 'Image final-data listener edit', 'Image settings listener edit']) expect(bodies[0].messages).toContainEqual({ role: 'system', content });
        const saved = readChat(file);
        if (type === 'normal') {
            expect(saved.slice(1, rows.length)).toEqual(rows.slice(1));
            expect(saved.slice(-2).map(row => row.mes)).toEqual(['Literal source question', 'Reply']);
        } else {
            expect(saved.slice(1, -1)).toEqual(rows.slice(1));
            expect(saved.at(-1)).toMatchObject({ mes: 'Reply', swipes: ['Reply'], swipe_id: 0 });
        }
        expect(fs.readFileSync(local)).toEqual(pngImageBytes); expect(fs.readFileSync(savedImage)).toEqual(pngImageBytes);
        expect(journal(record)).not.toContain(secret); expect(journal(record)).not.toContain(proposal.approvalToken);
        expect(records().map(entry => entry.requestId)).toEqual([proposal.requestId]);
    }, 15_000);

    test.each(['character', 'group'].flatMap(target => ['normal', 'swipe'].flatMap(type => ['data', 'local'].map(format => [target, type, format]))))('source ordinary quietImage dry-run %s %s %s exposes validated image parts without writes, send consent or admission', async (target, type, format) => {
        configureImages({ description: '{{setvar::dry_image_local::forbidden}}{{setglobalvar::dry_image_global::forbidden}}Native character' });
        const group = target === 'group' ? selectedGroup({ headerless: false }) : undefined;
        const file = group?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const local = path.join(directories.files, 'ordinary-dry-image.png'); fs.writeFileSync(local, pngImageBytes);
        const { owner } = await admitted(['dom', 'network', 'data', 'generation'], { selection: group?.selection ?? selection }), call = caller(owner);
        const before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json')), descriptor = group && fs.readFileSync(group.groupFile);
        const start = invocation({ type, input: '/echo must remain untouched', dryRun: true, options: { quiet_prompt: '{{setvar::dry_image_prompt::forbidden}}Inspect {{char}}', quietImage: format === 'data' ? pngImageURL : '/user/files/ordinary-dry-image.png' } }, 'sourceOrdinary'), seen = [];
        await call('generation.start', start);
        const result = await drive(call, start, value => {
            seen.push(value.event ?? value.kind);
            expect(['sourceOrdinaryCommands', 'sourceOrdinaryInput', 'sourceControls', 'sourceConsent']).not.toContain(value.kind);
            expect(value.event).not.toBe('chat_completion_settings_ready');
            if (value.event === 'chat_completion_prompt_ready') {
                expect(value.args[0].dryRun).toBe(true); expect(imageParts(value.args[0].chat)).toEqual([imagePart()]);
                expect(value.args[0].chat).toContainEqual({ role: 'system', content: [{ type: 'text', text: target === 'group' ? 'Inspect ' : 'Inspect Aria' }, imagePart()] });
                value.args[0].chat.push({ role: 'system', content: 'Dry image listener edit' });
            }
            if (value.event === 'generate_after_data') {
                expect(value.args[1]).toBe(true); expect(imageParts(value.args[0].prompt)).toEqual([imagePart()]);
                expect(value.args[0].prompt).toContainEqual({ role: 'system', content: 'Dry image listener edit' });
            }
            return eventAck(value);
        });
        expect(result).toMatchObject({ state: 'done' }); expect(result).not.toHaveProperty('observation');
        expect(seen).toContain('chat_completion_prompt_ready'); expect(seen).toContain('generate_after_data');
        expect(seen.includes('sourceGroupSelection')).toBe(target === 'group');
        expect(calls).toBe(0); expect(records()).toEqual([]); if (group) expect(group.records()).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        if (group) expect(fs.readFileSync(group.groupFile)).toEqual(descriptor);
        expect(fs.readFileSync(local)).toEqual(pngImageBytes);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result); expect(calls).toBe(0);
    }, 15_000);

    test.each([
        ['disabled remote', { media_inlining: false }, 'Question', 'https://media.invalid/not-fetched.png'],
        ['disabled object', { media_inlining: false }, 'Question', { ignored: true }],
        ['unsupported model', { chat_completion_source: 'openai', openai_model: 'gpt-3.5-turbo' }, 'Question', { ignored: true }],
        ['empty expanded prompt remote', {}, '{{setvar::ignored_image::yes}}', 'https://media.invalid/not-fetched.png'],
        ['empty expanded prompt malformed', {}, '{{setvar::ignored_image::yes}}', 'data:image/png;base64,AAAA'],
        ['empty expanded prompt object', {}, '{{setvar::ignored_image::yes}}', { ignored: true }],
        ['absent prompt object', {}, undefined, { ignored: true }],
        ['empty image', {}, 'Question', ''], ['false image', {}, 'Question', false], ['zero image', {}, 'Question', 0],
    ])('source ordinary quietImage ignores %s without decoding or fetching and still requires trusted text dispatch', async (_reason, imageSettings, quietPrompt, quietImage) => {
        const settings = configureImages();
        Object.assign(settings.oai_settings, { reverse_proxy: `${base}/provider/v1`, proxy_password: secret }, imageSettings); writeSettings(directories, settings);
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner);
        const start = invocation({ type: 'normal', input: 'Literal source question', dryRun: false, options: { ...(quietPrompt === undefined ? {} : { quiet_prompt: quietPrompt }), quietImage } }, 'sourceOrdinary');
        await call('generation.start', start);
        const callback = await drive(call, start, value => {
            if (value.event === 'chat_completion_prompt_ready') expect(imageParts(value.args[0].chat)).toEqual([]);
            if (value.event === 'chat_completion_settings_ready') expect(value.args[0].messages.every(row => typeof row.content === 'string')).toBe(true);
            return eventAck(value);
        }, value => value.kind === 'sourceConsent');
        const { body, proposal } = await prepareConsent(owner, start, callback);
        expect((await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: proposal.approvalToken, approve: true })).status).toBe(200);
        await acknowledgeOrdinaryStream(call, start);
        expect(await drained(proposal.requestId)).toMatchObject({ status: 'done', committed: true }); expect(calls).toBe(1);
        expect(bodies[0].messages.every(row => typeof row.content === 'string')).toBe(true);
        if (quietPrompt?.includes('setvar')) expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables.ignored_image).toBe('yes');
    }, 15_000);

    test.each(['normal', 'swipe', 'dry character', 'dry group'].flatMap(mode => ['remote', 'malformed', 'object'].map(format => [mode, format])))('source ordinary quietImage rejects consumed %s %s before provider, consent and native macro publication', async (mode, format) => {
        configureImages({ description: '{{setvar::forbidden_image_local::yes}}{{setglobalvar::forbidden_image_global::yes}}Native character' });
        const dryRun = mode.startsWith('dry'), group = mode === 'dry group' ? selectedGroup({ headerless: false }) : undefined;
        const file = group?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send'], { selection: group?.selection ?? selection }), call = caller(owner);
        const before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const quietImage = format === 'remote' ? 'https://media.invalid/not-fetched.png' : format === 'malformed' ? 'data:image/png;base64,AAAA' : { invalid: true };
        const start = invocation({ type: mode === 'swipe' ? 'swipe' : 'normal', input: 'Literal source question', dryRun, options: { quiet_prompt: '{{setvar::forbidden_image_prompt::yes}}Inspect image', quietImage } }, 'sourceOrdinary');
        await call('generation.start', start);
        const result = await drive(call, start, value => {
            expect(value.kind).not.toBe('sourceConsent');
            expect(['chat_completion_prompt_ready', 'chat_completion_settings_ready', 'generate_after_data']).not.toContain(value.event);
            expect(value.macroEpoch).toBe(0);
            return eventAck(value);
        });
        expect(result).toMatchObject({ state: 'error' }); expect(calls).toBe(0);
        expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        if (dryRun) { expect(result).not.toHaveProperty('observation'); expect(records()).toEqual([]); if (group) expect(group.records()).toEqual([]); }
        else expect(await drained(result.observation.requestId)).toMatchObject({ status: 'error', committed: false, providerDispatched: false });
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result); expect(calls).toBe(0);
    }, 15_000);

    test.each(['normal', 'swipe'].flatMap(type => ['denied', 'cancelled consent', 'chat_completion_prompt_ready', 'chat_completion_settings_ready'].map(phase => [type, phase])))('source ordinary quietImage %s %s fences dispatch, late ACK and late parent consent', async (type, phase) => {
        configureImages();
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), before = fs.readFileSync(file);
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner);
        const start = invocation({ type, input: 'Literal source question', dryRun: false, options: { quiet_prompt: 'Inspect image', quietImage: pngImageURL } }, 'sourceOrdinary');
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => ['denied', 'cancelled consent'].includes(phase) ? value.kind === 'sourceConsent' : value.event === phase);
        if (callback.kind === 'sourceConsent') {
            const { body, proposal } = await prepareConsent(owner, start, callback);
            if (phase === 'denied') expect(await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: proposal.approvalToken, approve: false })).toMatchObject({ status: 200, body: { state: 'cancelled' } });
            else expect(await call('generation.cancel', start)).toMatchObject({ stopped: true });
            expect((await request(consentRoute + 'decide', 'POST', { ...body, approvalToken: proposal.approvalToken, approve: true })).status).toBe(409);
        } else {
            const messages = phase === 'chat_completion_prompt_ready' ? callback.args[0].chat : callback.args[0].messages;
            expect(imageParts(messages)).toEqual([imagePart()]);
            expect(await call('generation.cancel', start)).toMatchObject({ stopped: true });
        }
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true, value: eventAck(callback) })).status).toBe(409);
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'error', observation: { committed: false } });
        expect(await drained(result.observation.requestId)).toMatchObject({ status: phase === 'denied' ? 'error' : 'cancelled', committed: false, providerDispatched: false });
        expect(calls).toBe(0); expect(fs.readFileSync(file)).toEqual(before);
    }, 15_000);
});

function configureActiveLogitBias(source = 'custom') {
    const settings = configureQuietContext();
    Object.assign(settings.oai_settings, {
        chat_completion_source: source, openai_model: 'gpt-3.5-turbo', custom_model: 'gpt-3.5-turbo',
        azure_openai_model: 'gpt-3.5-turbo', openrouter_model: 'openai/gpt-3.5-turbo',
        reverse_proxy: `${base}/provider/v1`, proxy_password: secret,
        azure_base_url: base, azure_deployment_name: 'active-bias', azure_api_version: '2025-01-01-preview',
        bias_preset_selected: 'Active bias',
        bias_presets: {
            'Inactive bias': [{ text: '[456]', value: 99 }],
            'Active bias': [
                { text: 'Hello', value: -2 }, { text: '[123]', value: -3 },
                { text: 'Hello', value: 4 }, { text: '[123]', value: 5 },
            ],
        },
    });
    writeSettings(directories, settings);
    if (source === 'openrouter') jest.replaceProperty(PROVIDER_PROFILES.openrouter, 'baseUrl', `${base}/provider/v1`);
    providerRoute = (request, response) => request.body.stream
        ? response.type('text/event-stream').end(token('Reply') + terminal)
        : response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
    return settings;
}

function selectedGroup({ headerless = true } = {}) {
    fs.writeFileSync(path.join(directories.characters, 'Bea.png'), writePng(pngImageBytes, JSON.stringify({ name: 'Bea', description: 'Muted member' })));
    const selection = { groupId: 'group', chatId: 'GroupChat' };
    const group = { name: 'Raw helper group', members: ['Aria.png', 'Bea.png'], disabled_members: ['Bea.png'], chats: [selection.chatId], chat_id: selection.chatId, generation_mode: 1 };
    const groupFile = path.join(directories.groups, `${selection.groupId}.json`);
    fs.writeFileSync(groupFile, JSON.stringify(group));
    const rows = [{ name: 'Aria', original_avatar: 'Aria.png', is_user: false, mes: 'Group greeting at index zero' }];
    if (!headerless) rows.unshift({ vendorHeader: { keep: true }, chat_metadata: { variables: { initial: 'kept' } } });
    const file = path.join(directories.groupChats, `${selection.chatId}.jsonl`);
    writeChat(file, rows);
    return { selection, group, groupFile, file, rows, records: () => records({ characterId: selection.groupId, chatId: selection.chatId, targetKind: 'group' }) };
}
function emptyActivationGroup(options) {
    const group = selectedGroup(options);
    group.group.members = ['Missing.png']; group.group.disabled_members = [];
    fs.writeFileSync(group.groupFile, JSON.stringify(group.group));
    Object.assign(group.rows.find(row => row.mes), { name: 'Missing', original_avatar: 'Missing.png' });
    writeChat(group.file, group.rows);
    return group;
}
const preparedGroupInput = (input = '') => ({ input, text: input, messageBias: '', sendDate: '2026-12-04T00:00:00.000Z' });

describe('source browser atomic group regeneration', () => {
    test.each([['success', true], ['success', false], ['decline-first', false], ['decline-later', false], ['unknown-first', false], ['cancel-first', false], ['disabled', false]])('retains the correct committed boundary: %s headerless=%s', async (mode, headerless) => {
        const group = selectedGroup({ headerless }); configureQuietContext();
        Object.assign(group.group, { activation_strategy: 1, disabled_members: mode === 'disabled' ? ['Aria.png', 'Bea.png'] : [] });
        fs.writeFileSync(group.groupFile, JSON.stringify(group.group));
        const prefix = [{ name: 'User', mes: 'Retained boundary', is_user: true }];
        const obsolete = [{ name: 'Aria', original_avatar: 'Aria.png', mes: 'Obsolete Aria', is_user: false, extra: { gen_id: 123 } }, { name: 'Bea', original_avatar: 'Bea.png', mes: 'Obsolete Bea', is_user: false, extra: { gen_id: 123 } }];
        const header = group.rows.filter(row => row.chat_metadata);
        writeChat(group.file, [...header, ...prefix, ...obsolete]);
        const settings = readSettings(directories); Object.assign(settings.oai_settings, { stream_openai: false, n: 1 }); writeSettings(directories, settings);
        providerRoute = (_request, response) => mode === 'unknown-first'
            ? response.type('text/event-stream').end(token('Partial'))
            : response.json({ choices: [{ index: 0, message: { content: `Replacement ${calls}` }, finish_reason: 'stop' }] });
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send', 'live-chat'], { selection: group.selection });
        const publications = [], proposals = []; let browser;
        browser = sourceBrowser(owner, undefined, undefined, { source: {
            peekInput: () => '', processCommands: async () => false, takeInput: () => '', shouldAutoContinue: async () => false,
            async publishOrdinaryTranscript(_id, payload, checkpoint) {
                await checkpoint(); publications.push(structuredClone(payload));
                expect(payload.messages).toEqual(readChat(group.file).slice(payload.from + 1));
            },
        }, async onReply(operation, args, reply) {
            if (operation !== 'generation.poll' || reply.state !== 'callback' || reply.kind !== 'sourceConsent') return reply;
            if (!proposals.length) expect(readChat(group.file).filter(row => row.mes)).toEqual([...prefix, ...obsolete]);
            else expect(readChat(group.file).some(row => row.mes?.startsWith('Obsolete'))).toBe(false);
            const binding = { ...identity(owner), invocationId: args.invocationId, callbackId: reply.callbackId };
            const route = '/tavern-helper/browser/generation/consent/';
            const prepared = await request(route + 'prepare', 'POST', binding); expect(prepared.status).toBe(200);
            proposals.push(prepared.body);
            if (mode === 'cancel-first') { browser.bridge.stopBoundGenerations(); return { state: 'pending' }; }
            const approve = mode !== 'decline-first' && !(mode === 'decline-later' && proposals.length === 2);
            expect((await request(route + 'decide', 'POST', { ...binding, approvalToken: prepared.body.approvalToken, approve })).status).toBe(200);
            return { state: 'pending' };
        } });
        const work = browser.bridge.regenerateSourceGroup();
        if (mode === 'success' || mode === 'disabled') await work; else await expect(work).rejects.toThrow();
        const saved = readChat(group.file).filter(row => row.mes);
        if (mode === 'success') {
            expect(saved.map(row => row.mes)).toEqual(['Retained boundary', 'Replacement 1', 'Replacement 2']);
            expect(publications.map(row => row.replacesGroupBatch)).toEqual([true, undefined]);
            expect(publications.map(row => row.from)).toEqual([0, 1]); expect(proposals).toHaveLength(2);
        } else if (mode === 'decline-later') {
            expect(saved.map(row => row.mes)).toEqual(['Retained boundary', 'Replacement 1']); expect(calls).toBe(1);
        } else {
            expect(saved).toEqual([...prefix, ...obsolete]); expect(publications).toEqual([]);
            expect(calls).toBe(mode === 'unknown-first' ? 1 : 0);
        }
        expect(JSON.stringify(bodies)).not.toContain('Obsolete');
        if (header.length) expect(readChat(group.file)[0].vendorHeader).toEqual({ keep: true });
    }, 30_000);
});


// Browser source execution is proved separately. These tests exercise the actual
// native prompt worker, authenticated provider adapter and durable journals via
// the owner-authorized resource bridge, not mocked successful generation APIs.
describe('managed browser generation backend', () => {
    test.each(['character', 'group'].flatMap(target => ['generate', 'generateRaw', 'sourceQuiet'].map(method => [target, method])))('%s %s consumes browser World Info lifecycle edits and full forced values without writing books', async (target, method) => {
        const group = target === 'group' ? selectedGroup({ headerless: false }) : undefined;
        configureQuietContext();
        const settings = readSettings(directories);
        settings.world_info_settings = { world_info: { globalSelect: ['Lifecycle'] }, world_info_depth: 4, world_info_recursive: false, world_info_budget: 100 };
        settings.power_user.persona_description_lorebook = 'Persona lifecycle';
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Aria', description: 'Native character', extensions: { world: 'Character lifecycle' } })));
        const chatFile = group?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const rows = readChat(chatFile); rows[0].chat_metadata.world_info = 'Chat lifecycle'; writeChat(chatFile, rows);
        const books = {
            Lifecycle: { entries: {
                1: { uid: 1, key: ['NEVER_MATCH'], content: 'Disk unselected', position: 0, order: 20 },
                2: { uid: 2, key: ['NEVER_MATCH'], content: 'Disk force value', position: 0, order: 10 },
            } },
            'Character lifecycle': { entries: { 3: { uid: 3, constant: true, content: 'Character selected', position: 0, order: 9 } } },
            'Chat lifecycle': { entries: { 4: { uid: 4, constant: true, content: 'Chat selected', position: 0, order: 8 } } },
            'Persona lifecycle': { entries: { 5: { uid: 5, constant: true, content: 'Persona selected', position: 0, order: 7 } } },
        };
        const savedBooks = Object.entries(books).map(([name, book]) => {
            const file = path.join(directories.worlds, `${name}.json`), bytes = JSON.stringify(book); fs.writeFileSync(file, bytes); return [file, bytes];
        });
        providerRoute = (request, response) => request.body.stream ? response.type('text/event-stream').end(token('Reply') + terminal) : response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        const { owner } = await admitted(undefined, { selection: group?.selection ?? selection });
        let scans = 0, activations = 0, timedEnd;
        const browser = sourceBrowser(owner, (event, value) => {
            if (event === 'group_member_drafted') {
                expect(value).toBe(0); expect(browser.context.characterId).toBe(value);
            }
            if (event === 'group_wrapper_finished') expect(browser.context.characterId).toBeUndefined();
            if (event === 'worldinfo_entries_loaded') {
                expect(value.globalLore.map(entry => entry.uid)).toEqual([1, 2]);
                expect(value.characterLore.map(entry => entry.uid)).toEqual(target === 'group' && method !== 'sourceQuiet' ? [] : [3]);
                expect(value.chatLore.map(entry => entry.uid)).toEqual([4]); expect(value.personaLore.map(entry => entry.uid)).toEqual([5]);
                Object.assign(value.globalLore[0], { constant: true, content: 'Loaded callback selected', cooldown: 7 });
            }
            if (event === 'worldinfo_scan_done') {
                scans++;
                expect(value.activated.entries).toBeInstanceOf(Map);
                const entry = value.sortedEntries.find(entry => entry.uid === 1);
                expect([...value.activated.entries.values()]).toContain(entry); expect(value.new.successful).toContain(entry);
                entry.content = 'Scan callback selected';
                entry.references = new Map([[entry, new Set([entry])]]);
                value.timedEffects.setTimedEffect('cooldown', entry, true);
                const metadata = value.timedEffects.getEffectMetadata('cooldown', entry);
                metadata.end += 2; timedEnd = metadata.end;
                expect(value.timedEffects.isValidEffectType('cooldown')).toBe(true);
                value.state.next = 0;
            }
            if (event === 'world_info_activated') {
                activations++;
                const entry = value.find(entry => entry.uid === 1);
                expect(entry.content).toBe('Scan callback selected'); expect(entry.references).toBeInstanceOf(Map);
                expect(entry.references.get(entry)).toBeInstanceOf(Set); expect(entry.references.get(entry).has(entry)).toBe(true);
                entry.uid = 101;
            }
        });
        await browser.eventSource.emit('worldinfo_force_activate', [{ world: 'Lifecycle', uid: 2, key: ['NEVER_MATCH'], content: 'Full forced depth value', position: 4, depth: 0, role: 2, order: 10, opaque: { kept: true } }]);
        const result = method === 'sourceQuiet' ? await browser.bridge.generateSourceQuiet('Question') : await browser.helper[method]({ user_input: 'Question', ...(method === 'generateRaw' ? { ordered_prompts: ['world_info_before', 'char_description', 'chat_history', 'user_input'] } : {}) });
        expect(result).toBe('Reply'); expect(scans).toBe(1); expect(activations).toBe(1);
        expect(browser.context.characterId).toBeUndefined();
        const text = bodies[0].messages.map(row => row.content).join('\n');
        for (const expected of ['Scan callback selected', 'Chat selected', 'Persona selected', 'Full forced depth value']) expect(text).toContain(expected);
        expect(bodies[0].messages).toContainEqual(expect.objectContaining({ role: 'assistant', content: expect.stringContaining('Full forced depth value') }));
        expect(text).not.toContain('Disk force value'); expect(text).not.toContain('Disk unselected');
        expect(readChat(chatFile)[0].chat_metadata.timedWorldInfo.cooldown['Lifecycle.1'].end).toBe(timedEnd);
        if (method !== 'sourceQuiet') {
            const observation = records(group ? { characterId: 'group', chatId: 'GroupChat', targetKind: 'group' } : selection)[0];
            expect(getGeneration(observation.requestId, session.handle, directories).snapshot.warnings.worldInfoActivated).toContain('Lifecycle:101');
        }
        for (const [file, bytes] of savedBooks) expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
        expect(readChat(chatFile).slice(1)).toEqual(rows.slice(1));
    }, 15000);

    test('World Info graph uploads cross the companion HTTP limit without oversized requests or replay', async () => {
        configureQuietContext();
        const settings = readSettings(directories); settings.world_info_settings = { world_info: { globalSelect: ['Upload'] }, world_info_recursive: false }; writeSettings(directories, settings);
        const book = path.join(directories.worlds, 'Upload.json'), stored = JSON.stringify({ entries: { 1: { uid: 1, constant: true, content: 'Before upload', position: 0, order: 1 } } });
        fs.writeFileSync(book, stored);
        const { owner } = await admitted();
        const payload = '"'.repeat(4300000);
        let loaded = 0, scanned = 0, activated = 0;
        const browser = sourceBrowser(owner, (event, value) => {
            if (event === 'worldinfo_entries_loaded') { loaded++; value.globalLore[0].content = 'Uploaded callback lore'; }
            if (event === 'worldinfo_scan_done') scanned++;
            if (event === 'world_info_activated') { activated++; value[0].opaqueUpload = payload; }
        });
        await expect(browser.helper.generate({ user_input: 'Upload question' })).resolves.toBe('Reply');
        const chunks = browser.calls.filter(call => call.operation === 'generation.ack.chunk');
        expect(chunks.length).toBeGreaterThan(1);
        expect(chunks[0].args.totalLength).toBeGreaterThan(8 * 1024 * 1024);
        for (const chunk of chunks) expect(Buffer.byteLength(JSON.stringify(chunk))).toBeLessThan(8 * 1024 * 1024);
        expect(loaded).toBe(1); expect(scanned).toBe(1); expect(activated).toBe(1); expect(calls).toBe(1);
        expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('Uploaded callback lore');
        expect(fs.readFileSync(book, 'utf8')).toBe(stored);
    }, 15000);

    test('World Info graph ACKs are atomic, exact-idempotent and recover without replay after malformed replies', async () => {
        configureQuietContext();
        const settings = readSettings(directories); settings.world_info_settings = { world_info: { globalSelect: ['Atomic'] }, world_info_recursive: false }; writeSettings(directories, settings);
        const file = path.join(directories.worlds, 'Atomic.json'); const bytes = JSON.stringify({ entries: { 1: { uid: 1, constant: true, content: 'Atomic original', position: 0, order: 1 } } }); fs.writeFileSync(file, bytes);
        const { owner } = await admitted(), call = caller(owner), start = invocation({ user_input: 'Question' });
        await call('generation.start', start);
        const loaded = await drive(call, start, undefined, value => value.kind === 'worldInfo');
        const opened = createWorldInfoGraphCodec().open(JSON.parse(loaded.graph)); opened.value.value.globalLore[0].content = 'Atomic accepted';
        const accepted = JSON.stringify(opened.reply()), malformed = JSON.parse(accepted); malformed[2].push(['not a node']);
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: loaded.callbackId, ok: true, value: JSON.stringify(malformed) })).status).toBe(422);
        expect(await poll(call, start.invocationId)).toEqual(loaded); expect(calls).toBe(0);
        const padded = accepted.padEnd(262145, ' '), chunk = { invocationId: start.invocationId, callbackId: loaded.callbackId, totalLength: padded.length };
        expect((await rpc(owner, 'generation.ack.chunk', { ...chunk, offset: 262144, json: padded.slice(262144) })).status).toBe(409);
        const first = { ...chunk, offset: 0, json: padded.slice(0, 262144) };
        expect((await rpc(owner, 'generation.ack.chunk', first)).body.result).toEqual({ nextOffset: 262144 });
        expect((await rpc(owner, 'generation.ack.chunk', first)).body.result).toEqual({ nextOffset: 262144 });
        expect((await rpc(owner, 'generation.ack.chunk', { ...first, json: 'x' + first.json.slice(1) })).status).toBe(409);
        const final = { invocationId: start.invocationId, callbackId: loaded.callbackId, ok: true, chunked: true };
        expect((await rpc(owner, 'generation.ack', final)).status).toBe(409); expect(calls).toBe(0);
        expect((await rpc(owner, 'generation.ack.chunk', { ...chunk, offset: 262144, json: padded.slice(262144) })).body.result).toEqual({ nextOffset: padded.length });
        expect((await rpc(owner, 'generation.ack', final)).status).toBe(200);
        expect((await rpc(owner, 'generation.ack', final)).status).toBe(200);
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: loaded.callbackId, ok: true, value: eventAck(loaded) })).status).toBe(409);
        const result = await drive(call, start); expect(result.state).toBe('done');
        expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('Atomic accepted'); expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
        const observer = direct(owner); await observer.dispatch('generation.start', start);
        expect(await observer.dispatch('generation.poll', { invocationId: start.invocationId })).toMatchObject({ state: 'done', result: 'Reply' }); expect(calls).toBe(1);
    }, 10000);

    test.each(['generate', 'sourceQuiet'])('%s World Info callback macro commits preserve approval and saved values through worker completion', async method => {
        configureQuietContext();
        const settings = readSettings(directories);
        settings.world_info_settings = { world_info: { globalSelect: ['Macro callback'] }, world_info_recursive: false };
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.worlds, 'Macro callback.json'), JSON.stringify({ entries: { 1: { uid: 1, constant: true, content: 'Callback-owned lore', position: 0, order: 1 } } }));
        providerRoute = (request, response) => request.body.stream ? response.type('text/event-stream').end(token('Reply') + terminal) : response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        const { owner } = await admitted(), call = caller(owner);
        const start = invocation(method === 'sourceQuiet' ? { quietPrompt: 'Question' } : { user_input: 'Question' }, method);
        await call('generation.start', start);
        let callbacks = 0;
        const result = await drive(call, start, async callback => {
            if (callback.kind === 'worldInfo') {
                callbacks++;
                const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
                for (const scope of ['chat', 'global']) {
                    const committed = await rpc(owner, 'macro.commit', { scope, expectedRevision: snapshot[scope].revision, variables: { ...snapshot[scope].variables, worldInfoCallback: callbacks }, generation: { invocationId: start.invocationId, callbackId: callback.callbackId } });
                    expect(committed.body).toMatchObject({ status: 'done', result: { requiresReview: false, variables: { worldInfoCallback: callbacks } } });
                }
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result.error).toBeUndefined();
        expect(result).toMatchObject({ state: 'done', result: 'Reply' });
        expect(callbacks).toBe(3); expect(calls).toBe(1);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables.worldInfoCallback).toBe(3);
        expect(readSettings(directories).extension_settings.variables.global.worldInfoCallback).toBe(3);
        expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('Callback-owned lore');
    }, 10000);

    test('World Info callback variable saves cannot approve changed executable message HTML', async () => {
        configureQuietContext();
        const settings = readSettings(directories);
        settings.world_info_settings = { world_info: { globalSelect: ['Review callback'] }, world_info_recursive: false };
        settings.extension_settings.variables = { global: { display: 'Approved' } };
        settings.extension_settings.regex = [{ id: 'callback-review', findRegex: '/Greeting/g', replaceString: '{{getglobalvar::display}}', trimStrings: [], placement: [2], markdownOnly: true, promptOnly: false }];
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.worlds, 'Review callback.json'), JSON.stringify({ entries: { 1: { uid: 1, constant: true, content: 'Reviewed lore', position: 0 } } }));
        const { owner, plan } = await admitted(), call = caller(owner), start = invocation({ user_input: 'Question' });
        expect(plan.chatMessages[0].html).toContain('Approved');
        await call('generation.start', start);
        const loaded = await drive(call, start, undefined, value => value.kind === 'worldInfo');
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
        const committed = await rpc(owner, 'macro.commit', { scope: 'global', expectedRevision: snapshot.global.revision, variables: { display: 'Unreviewed' }, generation: { invocationId: start.invocationId, callbackId: loaded.callbackId } });
        expect(committed.body).toMatchObject({ status: 'done', result: { requiresReview: true } });
        await eventually(() => records()[0]?.drained === true);
        expect(calls).toBe(0);
        expect(readSettings(directories).extension_settings.variables.global.display).toBe('Unreviewed');
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: loaded.callbackId, ok: true, value: eventAck(loaded) })).status).toBe(409);
    });

    test('cancelling awaited loaded World Info fences late ACKs, provider dispatch and macro publications', async () => {
        configureQuietContext();
        const settings = readSettings(directories); settings.world_info_settings = { world_info: { globalSelect: ['Cancelled'] } }; writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.worlds, 'Cancelled.json'), JSON.stringify({ entries: { 1: { uid: 1, constant: true, content: '{{incvar::forbidden}}{{incglobalvar::forbidden}}Forbidden', position: 0 } } }));
        const { owner } = await admitted(), call = caller(owner), start = invocation({ user_input: 'Question' }); await call('generation.start', start);
        const loaded = await drive(call, start, undefined, value => value.kind === 'worldInfo' && value.event === 'worldinfo_entries_loaded');
        const staged = { invocationId: start.invocationId, callbackId: loaded.callbackId, offset: 0, totalLength: 262145, json: eventAck(loaded).padEnd(262144, ' ') };
        expect((await rpc(owner, 'generation.ack.chunk', staged)).status).toBe(200);
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result; await call('generation.cancel', start);
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: loaded.callbackId, ok: true, value: eventAck(loaded) })).status).toBe(409);
        expect((await rpc(owner, 'generation.ack.chunk', { ...staged, offset: 262144, json: ' ' })).status).toBe(409);
        for (const scope of ['chat', 'global']) expect((await rpc(owner, 'macro.commit', { scope, expectedRevision: snapshot[scope].revision, variables: { forbidden: true }, generation: { invocationId: start.invocationId, callbackId: loaded.callbackId } })).body.error?.code).toBe('conflict');
        expect((await drive(call, start)).state).toBe('error'); expect(calls).toBe(0);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial); expect(readSettings(directories).extension_settings.variables?.global?.forbidden).toBeUndefined();
    });

    test('ordinary preview does not consume browser force activations before Helper generation', async () => {
        configureQuietContext();
        const settings = readSettings(directories); settings.world_info_settings = { world_info: { globalSelect: ['Preview'] }, world_info_recursive: false }; writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.worlds, 'Preview.json'), JSON.stringify({ entries: { 1: { uid: 1, key: ['NO_MATCH'], content: 'Disk preview lore', position: 0, order: 1 } } }));
        const { owner } = await admitted(), browser = sourceBrowser(owner);
        await browser.eventSource.emit('worldinfo_force_activate', [{ world: 'Preview', uid: 1, content: 'Pending through preview', position: 0, order: 1 }]);
        const preview = await request('/generations/preview', 'POST', { ...selection, input: 'Question' });
        expect(preview.status).toBe(200); expect(JSON.stringify(preview.body.providerRequest)).not.toContain('Pending through preview'); expect(calls).toBe(0);
        expect(browser.events.filter(value => value.event === 'worldinfo_entries_loaded')).toEqual([]);
        await expect(browser.helper.generate({ user_input: 'Question' })).resolves.toBe('Reply');
        expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('Pending through preview');
        await expect(browser.helper.generate({ user_input: 'Question again' })).resolves.toBe('Reply');
        expect(bodies[1].messages.map(row => row.content).join('\n')).not.toContain('Pending through preview');
    }, 15000);

    test.each(['empty', 'disabled'])('%s World Info scans retain or consume pending activation according to the source reset boundary', async mode => {
        configureQuietContext();
        const settings = readSettings(directories); settings.world_info_settings = { world_info: { globalSelect: ['Boundary'] }, world_info_recursive: false }; writeSettings(directories, settings);
        const file = path.join(directories.worlds, 'Boundary.json');
        const stored = { uid: 1, key: ['NO_MATCH'], content: 'Disk boundary lore', position: 0, order: 1, ...(mode === 'disabled' ? { disable: true } : {}) };
        fs.writeFileSync(file, JSON.stringify({ entries: mode === 'empty' ? {} : { 1: stored } }));
        const { owner } = await admitted(), browser = sourceBrowser(owner);
        await browser.eventSource.emit('worldinfo_force_activate', [{ world: 'Boundary', uid: 1, content: 'Retained pending value', position: 0, order: 1 }]);
        await expect(browser.helper.generate({ user_input: 'First scan' })).resolves.toBe('Reply');
        expect(bodies[0].messages.map(row => row.content).join('\n')).not.toContain('Retained pending value');
        expect(browser.events.filter(value => value.event === 'worldinfo_scan_done')).toHaveLength(mode === 'empty' ? 0 : 1);
        fs.writeFileSync(file, JSON.stringify({ entries: { 1: { ...stored, disable: false } } }));
        await expect(browser.helper.generate({ user_input: 'Later scan' })).resolves.toBe('Reply');
        const text = bodies[1].messages.map(row => row.content).join('\n');
        if (mode === 'empty') expect(text).toContain('Retained pending value'); else expect(text).not.toContain('Retained pending value');
    }, 15000);

    test('cancelled awaited browser loaded listeners cannot enqueue late force values and accepted pending values survive', async () => {
        configureQuietContext();
        const settings = readSettings(directories); settings.world_info_settings = { world_info: { globalSelect: ['Awaited'] }, world_info_recursive: false }; writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.worlds, 'Awaited.json'), JSON.stringify({ entries: { 1: { uid: 1, key: ['NO_MATCH'], content: 'Disk awaited', position: 0, order: 1 }, 2: { uid: 2, key: ['NO_MATCH'], content: 'Disk late', position: 0, order: 2 } } }));
        const { owner } = await admitted();
        let enter, release, wait = true;
        const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
        const browser = sourceBrowser(owner, async event => { if (event === 'worldinfo_entries_loaded' && wait) { enter(); await gate; } });
        await browser.eventSource.emit('worldinfo_force_activate', [{ world: 'Awaited', uid: 1, content: 'Previously accepted force', position: 0, order: 1 }]);
        const generating = browser.helper.generate({ generation_id: 'cancel-loaded', user_input: 'Question' });
        const rejected = expect(generating).rejects.toThrow();
        await entered; browser.helper.stopGenerationById('cancel-loaded');
        try { await expect(browser.eventSource.emit('worldinfo_force_activate', [{ world: 'Awaited', uid: 2, content: 'Forbidden late force', position: 0 }])).rejects.toThrow(/cancel/i); }
        finally { wait = false; release(); }
        await rejected;
        await eventually(() => browser.calls.some(call => call.operation === 'generation.cancel'));
        expect(calls).toBe(0);
        await expect(browser.helper.generate({ user_input: 'Recovery' })).resolves.toBe('Reply');
        expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('Previously accepted force');
        expect(bodies[0].messages.map(row => row.content).join('\n')).not.toContain('Forbidden late force');
    }, 15000);

    test.each(['sourceRawData', 'sourceRaw'].flatMap(method => [true, false].map(headerless => [method, headerless])))('group source raw %s keeps prepared prompts, captured connection and observation-only restore (headerless=%s)', async (method, headerless) => {
        const group = selectedGroup({ headerless });
        group.group.members = ['Bea.png', 'Missing.png', 'Aria.png', 'Bea.png'];
        fs.writeFileSync(group.groupFile, JSON.stringify(group.group));
        const before = fs.readFileSync(group.file, 'utf8'), descriptor = fs.readFileSync(group.groupFile, 'utf8');
        const envelope = { id: 'group-source-envelope', vendor_extra: { retained: true }, choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Provider group output', reasoning_content: 'Group reasoning' } }] };
        providerRoute = (_request, response) => response.json(envelope);
        const { owner } = await admitted(undefined, { serviceOnly: true, selection: group.selection });
        const service = direct(owner, { selection: group.selection }), call = (operation, args) => service.dispatch(operation, args);
        const messages = [{ role: 'system', content: 'Literal {{incvar::must_not_expand}}{{incglobalvar::must_not_expand}} {{group}}/{{char}}' }, { role: 'user', content: 'Prepared question' }];
        const start = invocation({ messages, stoppingStrings: ['END'], responseLength: 43 }, method), phases = [];
        await call('generation.start', start);
        const result = await drive(call, start, async callback => {
            phases.push(callback.event ?? callback.kind);
            if (callback.event === 'chat_completion_prompt_ready') {
                expect(callback.args[0]).toMatchObject({ chat: messages, dryRun: false });
                callback.args[0].chat.push({ role: 'assistant', content: 'Prepared callback {{char}}' });
            }
            if (callback.event === 'chat_completion_settings_ready') {
                expect(calls).toBe(0);
                const changed = readSettings(directories); changed.oai_settings.custom_url = `${base}/must-not-dispatch`; writeSettings(directories, changed);
                const { SECRET_KEYS, writeSecret } = await import('../dist/src/endpoints/secrets.js');
                writeSecret({ root }, SECRET_KEYS.CUSTOM, 'later-group-key');
                callback.args[0].temperature = 0.23;
            }
            if (callback.kind === 'sourceOutput') {
                expect(callback.text).toBe('Provider group output');
                expect(group.records()[0].status).not.toBe('done');
                return 'Cleaned group output';
            }
            return eventAck(callback);
        });
        const expected = method === 'sourceRawData' ? envelope : 'Cleaned group output';
        expect(result).toMatchObject({ state: 'done', result: expected, observation: { committed: false, drained: true } });
        expect(phases).toEqual(['chat_completion_prompt_ready', 'chat_completion_settings_ready', ...(method === 'sourceRaw' ? ['sourceOutput'] : [])]);
        expect(calls).toBe(1); expect(authorizations).toEqual([`Bearer ${secret}`]);
        expect(bodies[0]).toMatchObject({ messages: [...messages, { role: 'assistant', content: 'Prepared callback {{char}}' }], stream: false, max_tokens: 43, temperature: 0.23, stop: ['END'] });
        expect(JSON.stringify(bodies[0].messages)).not.toContain('Group greeting at index zero');
        const record = await drained(result.observation.requestId);
        expect(group.records()).toHaveLength(1);
        expect(record).toMatchObject({ targetKind: 'group', characterId: group.selection.groupId, chatId: group.selection.chatId, committed: false, snapshot: { groupId: group.selection.groupId, chatId: group.selection.chatId, messageIndex: null, sourceRawResult: expected } });
        expect(record.snapshot).not.toHaveProperty('characterId'); expect(journal(record)).not.toContain(secret);
        expect(fs.readFileSync(group.file, 'utf8')).toBe(before); expect(fs.readFileSync(group.groupFile, 'utf8')).toBe(descriptor);
        expect(readSettings(directories).extension_settings.variables?.global?.must_not_expand).toBeUndefined();
        service.dispose(); clearGenerations();
        const changedRows = [...group.rows, { name: 'User', is_user: true, mes: 'Edited after completion, not a new raw request' }];
        writeChat(group.file, changedRows);
        const changedDescriptor = JSON.stringify({ ...group.group, name: 'Renamed after completion', generation_mode: 0 });
        fs.writeFileSync(group.groupFile, changedDescriptor);
        const changedCard = writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Aria', description: 'Edited after completion' }));
        fs.writeFileSync(path.join(directories.characters, 'Aria.png'), changedCard);
        const restored = direct(owner, { selection: group.selection }), repeat = (operation, args) => restored.dispatch(operation, args);
        await repeat('generation.start', start);
        expect(await poll(repeat, start.invocationId)).toMatchObject({ state: 'done', result: expected, observation: { requestId: record.requestId, committed: false, drained: true } });
        expect(calls).toBe(1); expect(readChat(group.file)).toEqual(changedRows);
        expect(fs.readFileSync(group.groupFile, 'utf8')).toBe(changedDescriptor);
        expect(fs.readFileSync(path.join(directories.characters, 'Aria.png'))).toEqual(changedCard);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each([true, false])('group source raw callback local/global CAS preserves message rows and headers (headerless=%s)', async headerless => {
        const group = selectedGroup({ headerless }), descriptor = fs.readFileSync(group.groupFile, 'utf8');
        let atDispatch;
        providerRoute = (_request, response) => {
            atDispatch = { local: readChat(group.file)[0].chat_metadata.variables, global: readSettings(directories).extension_settings.variables.global };
            response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Provider group output' } }] });
        };
        const { owner } = await admitted(undefined, { selection: group.selection }), call = caller(owner);
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
        const revisions = { chat: snapshot.chat.revision, global: snapshot.global.revision };
        const start = invocation({ messages: [{ role: 'user', content: 'Callback-owned effects' }], stoppingStrings: [] }, 'sourceRaw'), saved = [], phases = [];
        await call('generation.start', start);
        const result = await drive(call, start, async callback => {
            phases.push(callback.event ?? callback.kind);
            for (const scope of ['chat', 'global']) {
                const bound = { scope, expectedRevision: revisions[scope], variables: { ...snapshot[scope].variables, group_callback: phases.length }, generation: { invocationId: start.invocationId, callbackId: callback.callbackId } };
                if (scope === 'chat') {
                    const { generation: _generation, ...unbound } = bound;
                    expect((await rpc(owner, 'macro.commit', unbound)).body.error?.code).toBe('conflict');
                }
                const requestId = crypto.randomUUID(), committed = await rpc(owner, 'macro.commit', bound, requestId);
                expect(committed.body).toMatchObject({ status: 'done', result: { variables: { group_callback: phases.length }, requiresReview: false } });
                expect((await rpc(owner, 'macro.commit', bound)).body.error?.code).toBe('conflict');
                saved.push({ bound, requestId, committed });
                revisions[scope] = committed.body.result.revision;
            }
            return callback.kind === 'sourceOutput' ? 'Cleaned group output' : eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', result: 'Cleaned group output' });
        expect(phases).toEqual(['chat_completion_prompt_ready', 'chat_completion_settings_ready', 'sourceOutput']);
        expect(atDispatch).toMatchObject({ local: { group_callback: 2 }, global: { group_callback: 2 } });
        const rows = readChat(group.file);
        expect(rows.slice(1)).toEqual(headerless ? group.rows : group.rows.slice(1));
        expect(rows[0].chat_metadata.variables).toEqual({ ...(headerless ? {} : { initial: 'kept' }), group_callback: 3 });
        if (!headerless) expect(rows[0].vendorHeader).toEqual({ keep: true });
        expect(readSettings(directories).extension_settings.variables.global.group_callback).toBe(3);
        for (const { bound, requestId, committed } of saved) {
            expect(await rpc(owner, 'macro.commit', bound, requestId)).toEqual(committed);
            expect((await rpc(owner, 'macro.commit', { ...bound, expectedRevision: revisions[bound.scope], variables: { late: true } })).body.error?.code).toBe('conflict');
        }
        expect(fs.readFileSync(group.groupFile, 'utf8')).toBe(descriptor); expect(calls).toBe(1);
    }, 10000);

    test.each(['sourceRawData', 'sourceRaw'])('group source raw %s private connection macros retain idle group identity without replay', async method => {
        const group = selectedGroup(), descriptor = fs.readFileSync(group.groupFile, 'utf8'), settings = readSettings(directories);
        Object.assign(settings.oai_settings, {
            custom_include_body: 'private_group: "{{char}}|{{group}}|{{groupNotMuted}}|{{incvar::private_group}}"\nglobal_step: "{{incglobalvar::private_group}}"',
            custom_include_headers: 'X-Private-Group: "{{char}}|{{getvar::private_group}}"',
        });
        writeSettings(directories, settings);
        let header;
        providerRoute = (request, response) => { header = request.headers['x-private-group']; response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Private group reply' } }] }); };
        const { owner } = await admitted(undefined, { serviceOnly: true, selection: group.selection }), service = direct(owner, { selection: group.selection }), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ messages: [{ role: 'user', content: 'Literal {{incvar::unexpanded}}' }], stoppingStrings: [] }, method);
        await call('generation.start', start);
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                expect(callback.macroEpoch).toBe(1);
                expect(callback.args[0]).not.toHaveProperty('private_group');
                expect(readChat(group.file)[0].chat_metadata.variables).toEqual({ private_group: 1 });
                expect(readSettings(directories).extension_settings.variables.global.private_group).toBe(1);
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result.state).toBe('done'); expect(bodies[0]).toMatchObject({ private_group: '|Aria, Bea|Aria|1', global_step: '1' }); expect(header).toBe('|1');
        expect(readChat(group.file).slice(1)).toEqual(group.rows); expect(fs.readFileSync(group.groupFile, 'utf8')).toBe(descriptor);
        service.dispose(); clearGenerations();
        const restored = direct(owner, { selection: group.selection }); await restored.dispatch('generation.start', start);
        expect((await restored.dispatch('generation.poll', { invocationId: start.invocationId })).state).toBe('done');
        expect(calls).toBe(1); expect(readChat(group.file)[0].chat_metadata.variables).toEqual({ private_group: 1 });
        expect(readSettings(directories).extension_settings.variables.global.private_group).toBe(1);
    });

    test.each(['prompt', 'output'])('group source raw stopped %s callback rejects late ACK and macro effects without replay', async phase => {
        const group = selectedGroup(), before = fs.readFileSync(group.file, 'utf8');
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Retained group output' } }] });
        const { owner } = await admitted(undefined, { selection: group.selection }), call = caller(owner);
        const start = invocation({ messages: [{ role: 'user', content: 'No late group effects' }], stoppingStrings: [] }, 'sourceRaw');
        await call('generation.start', start);
        const paused = await drive(call, start, undefined, value => phase === 'output' ? value.kind === 'sourceOutput' : value.event === 'chat_completion_prompt_ready');
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
        expect((await call('generation.cancel', start)).stopped).toBe(true);
        const record = await drained(group.records()[0].requestId);
        expect(record).toMatchObject({ status: 'cancelled', committed: false, cancelOutcome: phase === 'output' ? 'unknown' : 'cancelled' });
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: paused.callbackId, ok: true, value: phase === 'output' ? 'Late output' : eventAck(paused) })).status).toBe(409);
        for (const scope of ['chat', 'global']) expect((await rpc(owner, 'macro.commit', { scope, expectedRevision: snapshot[scope].revision, variables: { forbidden: true }, generation: { invocationId: start.invocationId, callbackId: paused.callbackId } })).body.error?.code).toBe('conflict');
        clearGenerations();
        const restored = direct(owner, { selection: group.selection }); await restored.dispatch('generation.start', start);
        expect((await restored.dispatch('generation.poll', { invocationId: start.invocationId })).state).toBe('error');
        expect(calls).toBe(phase === 'output' ? 1 : 0); expect(fs.readFileSync(group.file, 'utf8')).toBe(before);
        expect(readSettings(directories).extension_settings.variables?.global?.forbidden).toBeUndefined();
    });

    test.each(['sourceRawData', 'sourceRaw'])('group source raw %s fences a shared chat admitted through another group', async method => {
        const group = selectedGroup(), before = fs.readFileSync(group.file, 'utf8');
        fs.writeFileSync(path.join(directories.groups, 'other.json'), JSON.stringify({ ...group.group, name: 'Other attachment' }));
        const { owner } = await admitted(undefined, { selection: group.selection }), call = caller(owner);
        const active = createGeneration({ handle: session.handle, directories, clientRequestId: crypto.randomUUID(), characterId: 'other', chatId: group.selection.chatId, targetKind: 'group', type: 'normal' }).record;
        try {
            const start = invocation({ messages: [{ role: 'user', content: 'No shared admission' }], stoppingStrings: [] }, method);
            await call('generation.start', start);
            expect(await drive(call, start)).toMatchObject({ state: 'error', error: { code: 'conflict' } });
            expect(calls).toBe(0); expect(group.records()).toEqual([expect.objectContaining({ requestId: active.requestId, characterId: 'other' })]); expect(fs.readFileSync(group.file, 'utf8')).toBe(before);
        } finally { expect((await request(`/generations/${active.requestId}/cancel`, 'POST')).status).toBe(202); }
    });

    test.each([['sourceRawData', 'missing'], ['sourceRaw', 'zero']])('group source raw %s permits idle %s members without choosing a speaker', async (method, members) => {
        const group = emptyActivationGroup();
        if (members === 'zero') { group.group.members = []; fs.writeFileSync(group.groupFile, JSON.stringify(group.group)); }
        const before = fs.readFileSync(group.file, 'utf8'), descriptor = fs.readFileSync(group.groupFile, 'utf8');
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Idle raw result' } }] });
        const { owner } = await admitted(undefined, { selection: group.selection }), call = caller(owner), phases = [];
        const start = invocation({ messages: [{ role: 'user', content: 'Prepared idle request' }], stoppingStrings: [] }, method);
        await call('generation.start', start);
        const result = await drive(call, start, callback => {
            phases.push(callback.event ?? callback.kind);
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', observation: { committed: false, drained: true } });
        expect(phases).toEqual(['chat_completion_prompt_ready', 'chat_completion_settings_ready', ...(method === 'sourceRaw' ? ['sourceOutput'] : [])]);
        expect(calls).toBe(1); expect(bodies[0].messages).toEqual(start.config.messages);
        expect(fs.readFileSync(group.file, 'utf8')).toBe(before); expect(fs.readFileSync(group.groupFile, 'utf8')).toBe(descriptor);
    });

    test('group generateRaw uses the admitted HTTP bridge once, preserves idle identity, macro effects and observation-only restore', async () => {
        const group = selectedGroup();
        const settings = readSettings(directories);
        settings.power_user.custom_stopping_strings = '["{{group}}|{{char}}|{{lastMessage}}"]';
        writeSettings(directories, settings);
        const { owner, plan } = await admitted(undefined, { selection: group.selection });
        expect(plan.chatMessages[0]).toMatchObject({ index: 0, html: expect.stringContaining('Group greeting at index zero') });
        const call = caller(owner);
        const start = invocation({ generation_id: 'group-raw-once', user_input: '{{incvar::raw_input}}Question for {{group}}/{{char}}', ordered_prompts: [{ role: 'system', content: 'Group={{group}}; all={{groupNotMuted}}; char={{char}}; previous={{lastMessage}}' }, 'chat_history', 'user_input'], should_stream: true, should_return_reasoning: true }, 'generateRaw');
        await call('generation.start', start);
        let savedCallback;
        const result = await drive(call, start, async callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
                expect(snapshot.chat.variables.raw_input).toBe(1);
                expect(snapshot.context.groups).toEqual([expect.objectContaining({ id: group.selection.groupId, members: group.group.members, disabled_members: ['Bea.png'] })]);
                const binding = { invocationId: start.invocationId, callbackId: callback.callbackId };
                const args = { scope: 'chat', expectedRevision: snapshot.chat.revision, variables: { ...snapshot.chat.variables, from_callback: 'approved' }, generation: binding };
                const requestId = crypto.randomUUID();
                const committed = await rpc(owner, 'macro.commit', args, requestId);
                expect(committed.body).toMatchObject({ status: 'done', result: { requiresReview: false, variables: { raw_input: 1, from_callback: 'approved' } } });
                expect(await rpc(owner, 'macro.commit', args, requestId)).toEqual(committed);
                savedCallback = binding;
            }
            return eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', result: { content: 'Reply', reasoning: 'Plan' }, observation: { status: 'done', committed: false, drained: true } });
        expect(calls).toBe(1); expect(group.records()).toHaveLength(1);
        expect(group.records()[0]).toMatchObject({ targetKind: 'group', characterId: group.selection.groupId, chatId: group.selection.chatId, committed: false });
        const messages = JSON.stringify(bodies[0].messages);
        expect(messages).toContain('Group greeting at index zero');
        expect(messages).toContain('Group={{group}}; all={{groupNotMuted}}; char={{char}}; previous={{lastMessage}}');
        expect(messages).toContain('Question for Aria, Bea/');
        expect(bodies[0].stop).toContain('Aria, Bea||Group greeting at index zero');
        const saved = readChat(group.file);
        expect(saved.slice(1)).toEqual(group.rows);
        expect(saved[0].chat_metadata.variables).toMatchObject({ raw_input: 1, from_callback: 'approved' });
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
        expect((await rpc(owner, 'macro.commit', { scope: 'chat', expectedRevision: snapshot.chat.revision, variables: { forbidden: true }, generation: savedCallback })).body.error?.code).toBe('conflict');
        clearGenerations();
        const restored = direct(owner, { selection: group.selection });
        await restored.dispatch('generation.start', start);
        expect(await restored.dispatch('generation.poll', { invocationId: start.invocationId })).toMatchObject({ state: 'done', result: { content: 'Reply', reasoning: 'Plan' }, observation: { requestId: result.observation.requestId } });
        expect(await restored.dispatch('generation.start', start)).toMatchObject({ state: 'pending' });
        expect(await call('generation.start', start)).toMatchObject({ state: 'pending' });
        expect(calls).toBe(1); expect(readChat(group.file)).toEqual(saved);
    }, 10000);
    test.each([true, false].flatMap(headerless => [false, true].map(named => [headerless, named])))('group ordinary HTTP generation retains idle identity and restored observation (headerless=%s named=%s)', async (headerless, named) => {
        const group = selectedGroup({ headerless });
        configureQuietContext({ persona: 'Group persona' });
        const preset = configureNamedMacroPreset();
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply', reasoning_content: 'Plan' } }] });
        const { owner } = await admitted(undefined, { selection: group.selection }), call = caller(owner);
        const start = invocation({ user_input: '{{incvar::group_generate}}Question char={{char}};group={{group}}', ...(named ? { preset_name: preset } : {}) });
        await call('generation.start', start);
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'done', result: 'Reply', observation: { status: 'done', committed: false, drained: true } });
        const text = bodies[0].messages.map(row => row.content).join('\n');
        expect(text).toContain('Question char=;group=Aria, Bea'); expect(text).toContain('Group greeting at index zero');
        expect(text).not.toContain('Native character'); expect(text).not.toContain('Muted member');
        const saved = readChat(group.file);
        expect(saved.slice(1)).toEqual(group.rows.filter(row => !row.chat_metadata));
        expect(saved[0].chat_metadata.variables.group_generate).toBe(1);
        if (named) expect(saved[0].chat_metadata.variables).toMatchObject({ named_effect: 'ok', named_count: 1 });
        clearGenerations();
        const restored = direct(owner, { selection: group.selection });
        await restored.dispatch('generation.start', start);
        expect(await restored.dispatch('generation.poll', { invocationId: start.invocationId })).toMatchObject({ state: 'done', result: 'Reply', observation: { requestId: result.observation.requestId, committed: false } });
        expect(calls).toBe(1); expect(readChat(group.file)).toEqual(saved);
    }, 10000);
    test.each([true, false].flatMap(headerless => ['disabled', 'fallback', 'nonmember'].map(mode => [headerless, mode])))('group source quiet follows source single-speaker selection and wrapper option loss (headerless=%s mode=%s)', async (headerless, mode) => {
        const group = selectedGroup({ headerless });
        configureQuietContext({ description: 'Active Aria {{char}}', persona: 'Persona {{char}}' });
        fs.writeFileSync(path.join(directories.characters, 'Bea.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Bea', description: 'Disabled Bea {{char}}', extensions: { depth_prompt: { prompt: 'Bea depth {{char}}', depth: 0, role: 'assistant' } } })));
        fs.writeFileSync(path.join(directories.characters, 'Outsider.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Outsider', description: 'Forced outsider {{char}}' })));
        const speaker = mode === 'nonmember' ? 'Outsider' : mode === 'disabled' ? 'Bea' : 'Aria';
        const stored = group.rows.find(row => row.mes);
        Object.assign(stored, mode === 'disabled' ? { name: 'Bea', original_avatar: 'Bea.png' } : mode === 'fallback' ? { name: 'Missing', original_avatar: 'missing.png' } : {});
        if (mode === 'fallback') {
            group.group.disabled_members = ['Aria.png', 'Bea.png'];
            fs.writeFileSync(group.groupFile, JSON.stringify(group.group));
        }
        writeChat(group.file, group.rows);
        const settings = readSettings(directories);
        settings.power_user.custom_stopping_strings = '["{{char}}|{{group}}|{{lastMessage}}"]';
        settings.world_info_settings = { world_info: { globalSelect: ['GroupQuiet'] }, world_info_depth: 4, world_info_recursive: false };
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.worlds, 'GroupQuiet.json'), JSON.stringify({ entries: { depth: { uid: 1, key: ['QUIET_KEY'], content: 'Quiet depth lore {{char}}', position: 4, depth: 0, role: 2, order: 10 } } }));
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: `${speaker}: quiet`, reasoning_content: 'Group reasoning' } }] });
        const { owner } = await admitted(undefined, { selection: group.selection }), call = caller(owner);
        const start = invocation({ quietPrompt: '{{incvar::group_quiet}} QUIET_KEY char={{char}};group={{group}}', quietToLoud: true, skipWIAN: true, ...(mode === 'nonmember' ? { forceChId: 2 } : {}) }, 'sourceQuiet');
        const events = [];
        await call('generation.start', start);
        const result = await drive(call, start, callback => {
            events.push(callback.event ?? callback.kind);
            if (callback.event === 'group_member_drafted') expect(callback.args).toEqual([speaker === 'Outsider' ? 2 : speaker === 'Bea' ? 1 : 0]);
            if (callback.event === 'generation_started' && callback.args[1].automatic_trigger === false) {
                expect(callback.args[1]).not.toHaveProperty('quietToLoud'); expect(callback.args[1]).not.toHaveProperty('skipWIAN'); expect(callback.args[1]).not.toHaveProperty('force_name2');
            }
            if (callback.kind === 'sourceOutput') {
                expect(callback).toMatchObject({ sourceQuiet: true, sourceGroup: true, quietToLoud: false, text: `${speaker}: quiet` });
                return 'Final group quiet';
            }
            return eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', result: 'Final group quiet', observation: { status: 'done', committed: false, drained: true } });
        expect(events).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS', 'group_wrapper_started', 'group_member_drafted', 'generation_started', 'GENERATION_AFTER_COMMANDS', 'worldinfo_entries_loaded', 'worldinfo_scan_done', 'worldInfoReset', 'world_info_activated', 'chat_completion_prompt_ready', 'generate_after_data', 'chat_completion_settings_ready', 'sourceOutput', 'group_wrapper_finished']);
        const text = bodies[0].messages.map(row => row.content).join('\n');
        expect(text).toContain(`QUIET_KEY char=${speaker};group=Aria, Bea`); expect(text).toContain(`Persona ${speaker}`);
        expect(text).toContain(`Quiet depth lore ${speaker}`); expect(bodies[0].messages.some(row => row.role === 'assistant' && row.content.includes('Quiet depth lore'))).toBe(true);
        if (mode === 'disabled') { expect(text).toContain('Disabled Bea Bea'); expect(text).toContain('Bea depth Bea'); }
        if (mode === 'nonmember') expect(text).not.toContain('Forced outsider');
        expect(bodies[0].stop).toContain(`${speaker}|Aria, Bea|Group greeting at index zero`);
        const saved = readChat(group.file);
        expect(saved.slice(1)).toEqual(group.rows.filter(row => !row.chat_metadata)); expect(saved[0].chat_metadata.variables.group_quiet).toBe(1);
        expect(group.records()).toEqual([expect.objectContaining({ targetKind: 'group', characterId: 'group', type: 'quiet', committed: false })]);
        clearGenerations();
        const restored = direct(owner, { selection: group.selection });
        await restored.dispatch('generation.start', start);
        expect(await restored.dispatch('generation.poll', { invocationId: start.invocationId })).toMatchObject({ state: 'done', result: 'Final group quiet', observation: { requestId: result.observation.requestId } });
        expect(calls).toBe(1); expect(readChat(group.file)).toEqual(saved); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    }, 15000);
    test.each(['generate', 'generateRaw'].flatMap(method => ['filter', 'GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data', 'chat_completion_settings_ready'].filter(phase => method !== 'generateRaw' || phase !== 'filter').map(phase => [method, phase])).concat([['sourceQuiet', 'generate_after_data'], ['sourceQuiet', 'chat_completion_settings_ready'], ['sourceQuiet', 'sourceOutput']]))('group %s cancellation while %s is pending rejects late ACK and macro publication', async (method, phase) => {
        const group = selectedGroup({ headerless: false });
        configureQuietContext();
        const { owner } = await admitted(undefined, { selection: group.selection });
        providerRoute = (request, response) => request.body.stream ? response.type('text/event-stream').end(token('Reply', 'Plan') + terminal) : response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Quiet' } }] });
        const call = caller(owner), start = invocation(method === 'sourceQuiet' ? { quietPrompt: 'Cancelled group quiet' } : { ...(method === 'generateRaw' ? { ordered_prompts: ['chat_history', 'user_input'] } : {}), user_input: 'Cancelled group question', injects: [{ content: 'Group callback filter', filter: { __nativeGenerationFilter: crypto.randomUUID() } }] }, method);
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => phase === 'filter' ? value.kind === 'filter' : phase === 'sourceOutput' ? value.kind === phase : value.event === phase);
        const observer = direct(owner, { selection: group.selection });
        expect(await observer.dispatch('generation.start', start)).toMatchObject({ state: 'error', error: { code: 'unknown' } });
        expect(await observer.dispatch('generation.poll', { invocationId: start.invocationId })).toMatchObject({ state: 'error' });
        expect(await poll(call, start.invocationId)).toEqual(callback);
        expect(calls).toBe(phase === 'sourceOutput' ? 1 : 0);
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
        expect(await call('generation.cancel', start)).toMatchObject({ stopped: true });
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true, value: eventAck(callback) })).status).toBe(409);
        for (const scope of ['chat', 'global']) expect((await rpc(owner, 'macro.commit', { scope, expectedRevision: snapshot[scope].revision, variables: { forbidden: true }, generation: { invocationId: start.invocationId, callbackId: callback.callbackId } })).body.error?.code).toBe('conflict');
        expect(await drive(call, start)).toMatchObject({ state: 'error' });
        expect(calls).toBe(phase === 'sourceOutput' ? 1 : 0);
        if (group.records().length) expect(await drained(group.records()[0].requestId)).toMatchObject({ status: 'cancelled', committed: false, providerDispatched: phase === 'sourceOutput' });
        expect(readChat(group.file).slice(1)).toEqual(group.rows.slice(1));
        expect(readChat(group.file)[0].chat_metadata.variables).toEqual({ initial: 'kept' });
    }, 15000);
    test.each(['generate', 'generateRaw', 'sourceQuiet'].flatMap(method => ['descriptor', 'member', 'transcript', 'catalog'].map(changed => [method, changed])))('group %s cannot retain approval when %s changes during a requested callback', async (method, changed) => {
        const group = selectedGroup();
        const { owner } = await admitted(undefined, { selection: group.selection });
        const call = caller(owner), start = invocation(method === 'sourceQuiet' ? { quietPrompt: '{{setvar::must_not_save::true}}Unreviewed' } : { user_input: '{{setvar::must_not_save::true}}Unreviewed', ...(method === 'generateRaw' ? { ordered_prompts: ['chat_history', 'user_input'] } : {}) }, method);
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => value.event === (method === 'sourceQuiet' ? 'generation_started' : 'js_generation_requested'));
        if (changed === 'descriptor') fs.writeFileSync(group.groupFile, JSON.stringify({ ...group.group, disabled_members: [] }));
        else if (changed === 'member') fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Aria', description: 'Changed while callback awaited' })));
        else if (changed === 'catalog') fs.writeFileSync(path.join(directories.characters, 'New outsider.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'New outsider', description: 'New unreviewed catalog member' })));
        else { group.rows[0].mes = 'Changed while callback awaited'; writeChat(group.file, group.rows); }
        expect([200, 409]).toContain((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true, value: eventAck(callback) })).status);
        await eventually(async () => (await rpc(owner, 'macro.snapshot', {})).status === 409);
        expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
        expect(calls).toBe(0);
        expect(readChat(group.file).find(row => row.chat_metadata)?.chat_metadata.variables?.must_not_save).toBeUndefined();
        expect(group.records()).toEqual([]);
    });
    test.each([true, false].flatMap(headerless => ['', 'Actual textarea, not the quiet instruction'].flatMap(input => [false, true].flatMap(media => ['openai', 'textgenerationwebui'].map(mainApi => [headerless, input, media, mainApi])))))('source quiet empty activation commits actual textarea including empty input and preserves existing media (headerless=%s input=%j media=%s main_api=%s)', async (headerless, input, media, mainApi) => {
        const group = emptyActivationGroup({ headerless });
        const settings = readSettings(directories); settings.main_api = mainApi;
        if (mainApi !== 'openai') settings.oai_settings.custom_url = 'invalid-provider-url';
        writeSettings(directories, settings);
        if (media) {
            group.rows.find(row => row.mes).extra = { image: '/user/images/retained.png', image_swipes: [], audio: { url: '/user/files/retained.wav' }, file: { name: 'retained.txt', url: '/user/files/retained.txt' }, files: [{ name: 'retained-new.txt', url: '/user/files/retained-new.txt' }] };
            writeChat(group.file, group.rows);
        }
        const { owner } = await admitted(undefined, { selection: group.selection });
        // Prompt barrier polling is not permitted once this exact realm retires.
        const call = async (operation, args) => {
            const response = await rpc(owner, operation, args);
            expect(response).toMatchObject({ status: 200, body: { status: 'done' } });
            return response.body.result;
        };
        expect((await rpc(owner, 'macro.snapshot', {})).body.result.context.powerUser.message_token_count_enabled).toBe(false);
        const start = invocation({ quietPrompt: '{{setvar::must_not_expand::yes}}Not the textarea', quietToLoud: true }, 'sourceQuiet');
        const seen = [];
        await call('generation.start', start);
        const result = await drive(call, start, callback => {
            seen.push(callback.event ?? callback.kind);
            if (callback.kind === 'sourceInput') return preparedGroupInput(input);
            if (callback.kind === 'sourceOutput') { expect(callback).toMatchObject({ sourceNoActivation: true, text: '', reasoning: '', quietToLoud: false }); return ''; }
            return eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', result: '', requiresReview: true, observation: { committed: true, status: 'done', drained: true } });
        expect(seen).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS', 'sourceConnection', 'sourceInput', 'sourceOutput']);
        const saved = readChat(group.file);
        expect(saved[0].chat_metadata).toMatchObject({ tainted: true });
        if (!headerless) expect(saved[0].vendorHeader).toEqual({ keep: true });
        expect(saved.slice(1, -1)).toEqual(group.rows.filter(row => !row.chat_metadata));
        expect(saved.at(-1)).toEqual({ name: session.userName, is_user: true, is_system: false, send_date: '2026-12-04T00:00:00.000Z', mes: input, extra: { isSmallSys: false } });
        const record = await drained(result.observation.requestId);
        expect(record).toMatchObject({ committed: true, providerDispatched: false, snapshot: { sourceQuietUserMessage: { state: 'committed' }, requiresReview: true, sourceUiLifecycle: { performed: false, reason: 'approval-required', events: ['message_sent', 'user_message_rendered', 'group_wrapper_started', 'group_wrapper_finished'] } } });
        expect(saved[0].chat_metadata.variables?.must_not_expand).toBeUndefined();
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect((await rpc(owner, 'macro.snapshot', {})).status).toBe(409);
        expect(await rpc(owner, 'generation.start', start)).toMatchObject({ status: 409, body: { error: { details: { requiresReview: true, requestId: result.observation.requestId } } } });
        expect(await rpc(owner, 'generation.prompts.poll', {})).toMatchObject({ status: 409, body: { error: { code: 'conflict', details: { requiresReview: true } } } });
        expect((await rpc(owner, 'generation.poll', { invocationId: crypto.randomUUID() })).status).toBe(404);
        expect(calls).toBe(0); expect(readChat(group.file)).toEqual(saved);
    });
    test('source quiet live-chat permits variable writes only during the owned group render callback', async () => {
        const group = emptyActivationGroup({ headerless: true });
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'live-chat'], { selection: group.selection });
        const call = caller(owner), start = invocation({ quietPrompt: 'Not the textarea' }, 'sourceQuiet');
        await call('generation.start', start);
        const render = await drive(call, start, value => value.kind === 'sourceInput' ? preparedGroupInput('Once') : eventAck(value), value => value.kind === 'sourceUserMessage');
        const generation = { invocationId: start.invocationId, callbackId: render.callbackId };
        const snapshot = await call('macro.snapshot', {});
        for (const scope of ['chat', 'global']) {
            const edit = { scope, expectedRevision: snapshot[scope].revision, variables: { rendered: 1 }, generation };
            expect(await call('macro.commit', edit)).toMatchObject({ requiresReview: false, variables: edit.variables });
        }
        await acknowledge(call, start.invocationId, render);
        const updated = await call('macro.snapshot', {});
        expect((await rpc(owner, 'macro.commit', { scope: 'global', expectedRevision: updated.global.revision, variables: { rendered: 2 }, generation })).body).toMatchObject({ error: { code: 'conflict' } });
        expect(await drive(call, start, value => value.kind === 'sourceOutput' ? '' : eventAck(value))).toMatchObject({ state: 'done', observation: { committed: true } });
        expect(readChat(group.file)[0].chat_metadata.variables).toEqual({ rendered: 1 });
        expect(readChat(group.file).filter(row => row.mes === 'Once')).toHaveLength(1);
        expect((await call('macro.snapshot', {})).global.variables).toEqual({ rendered: 1 });
    });
    test.each([true, false])('source quiet live-chat retains only its exact committed append and permits a new explicit invocation (headerless=%s)', async headerless => {
        const group = emptyActivationGroup({ headerless });
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'live-chat'], { selection: group.selection });
        const call = caller(owner);
        for (let turn = 1; turn <= 2; turn++) {
            const start = invocation({ quietPrompt: 'Not the textarea' }, 'sourceQuiet'), seen = [];
            await call('generation.start', start);
            const result = await drive(call, start, callback => {
                seen.push(callback.event ?? callback.kind);
                if (callback.kind === 'sourceInput') return preparedGroupInput(`Approved user row ${turn}`);
                if (callback.kind === 'sourceUserMessage') {
                    expect(callback).toMatchObject({ messageIndex: turn, message: { name: session.userName, is_user: true, is_system: false, mes: `Approved user row ${turn}` }, metadata: { tainted: true } });
                    expect(readChat(group.file).at(-1)).toEqual(callback.message);
                }
                return callback.kind === 'sourceOutput' ? '' : eventAck(callback);
            });
            expect(seen).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS', 'sourceConnection', 'sourceInput', 'sourceUserMessage', 'group_wrapper_started', 'group_wrapper_finished', 'sourceOutput']);
            expect(result).toMatchObject({ state: 'done', result: '', observation: { committed: true, status: 'done', drained: true } });
            expect(result).not.toHaveProperty('requiresReview');
            const record = await drained(result.observation.requestId);
            expect(record).toMatchObject({ committed: true, providerDispatched: false, snapshot: { sourceQuietUserMessage: { state: 'committed', rendered: true }, sourceUiLifecycle: { performed: true } } });
            expect((await rpc(owner, 'macro.snapshot', {})).status).toBe(200);
            await call('generation.start', start);
            expect(await poll(call, start.invocationId)).toEqual(result);
            expect(readChat(group.file)).toHaveLength(turn + 2);
        }
        const saved = readChat(group.file);
        expect(saved.slice(1, 2)).toEqual(group.rows.filter(row => !row.chat_metadata));
        if (!headerless) expect(saved[0].vendorHeader).toEqual({ keep: true });
        const ids = group.records().map(record => record.requestId);
        clearGenerations();
        for (const id of ids) expect(getGeneration(id, session.handle, directories)).toMatchObject({ status: 'done', committed: true, snapshot: { sourceQuietUserMessage: { state: 'committed', rendered: true } } });
        expect(calls).toBe(0);
    }, 10000);
    test.each(['callback', 'cancel', 'stop', 'revoke', 'group drift', 'group drift at ACK'])('source quiet live-chat preserves its committed row when %s interrupts browser publication', async phase => {
        const group = emptyActivationGroup();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'live-chat'], { selection: group.selection });
        const call = caller(owner), start = invocation({}, 'sourceQuiet');
        await call('generation.start', start);
        const callback = await drive(call, start, value => value.kind === 'sourceInput' ? preparedGroupInput('Persist before browser rendering') : eventAck(value), value => value.kind === 'sourceUserMessage');
        const committed = readChat(group.file);
        expect(committed.at(-1).mes).toBe('Persist before browser rendering');
        if (phase === 'callback') {
            await call('generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: false, error: 'Actual source renderer failed' });
            const terminal = await drive(call, start, eventAck);
            expect(terminal).toMatchObject({ state: 'error', error: { code: 'unknown' }, observation: { committed: true } });
        } else if (phase === 'cancel') {
            expect(await call('generation.cancel', start)).toMatchObject({ stopped: true });
            expect(await drive(call, start)).toMatchObject({ state: 'error', observation: { committed: true, cancelOutcome: 'unknown' } });
        } else {
            if (phase === 'stop') stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
            else if (phase === 'revoke') {
                const inspected = await request(`/tavern-helper/browser/plan?${new URLSearchParams(group.selection)}`);
                expect(inspected.status).toBe(200);
                const plan = inspected.body;
                expect((await request('/tavern-helper/browser/grant', 'PUT', { expectedRevision: plan.grant.revision, expectedPlanDigest: plan.planDigest, selection: plan.plan.selection, confirmExecution: true, capabilities: ['dom', 'network', 'data'] })).status).toBe(200);
            }
            else {
                fs.writeFileSync(group.groupFile, JSON.stringify({ ...group.group, name: 'Externally changed group' }));
                if (phase === 'group drift') expect((await rpc(owner, 'generation.poll', { invocationId: start.invocationId })).status).toBe(409);
            }
            expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true })).status).toBe(409);
        }
        const record = await drained(group.records()[0].requestId);
        expect(record).toMatchObject({ committed: true, providerDispatched: false, snapshot: { sourceQuietUserMessage: { state: 'committed' }, sourceUiLifecycle: { performed: false } } });
        expect(record.status === 'unknown' || record.cancelOutcome === 'unknown').toBe(true);
        expect(readChat(group.file)).toEqual(committed); expect(calls).toBe(0);
    });
    test.each([0, 0.999])('source quiet keeps its first random activation through provider admission (random=%s)', async random => {
        const group = selectedGroup();
        group.rows.splice(0, group.rows.length, { name: 'User', is_user: true, mes: 'Only a user row, no previous speaker' });
        writeChat(group.file, group.rows);
        const { owner } = await admitted(undefined, { selection: group.selection }), call = caller(owner);
        jest.spyOn(Math, 'random').mockReturnValueOnce(random).mockReturnValueOnce(random).mockReturnValue(random === 0 ? 0.999 : 0);
        const speaker = random === 0 ? 'Bea' : 'Aria';
        const start = invocation({ quietPrompt: 'Speaker={{char}}' }, 'sourceQuiet');
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Quiet result' } }] });
        await call('generation.start', start);
        const result = await drive(call, start, callback => {
            if (callback.event === 'group_member_drafted') expect(callback.args).toEqual([speaker === 'Bea' ? 1 : 0]);
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', result: 'Quiet result', observation: { committed: false } });
        expect(bodies[0].messages.some(row => row.content?.includes(`Speaker=${speaker}`))).toBe(true);
        expect(calls).toBe(1);
    });
    test.each([true, false].flatMap(headerless => [undefined, '', 'undefined'].map(output => [headerless, output])))('source quiet zero-member group presents once without provider or transcript publication (headerless=%s output=%j)', async (headerless, output) => {
        const group = selectedGroup({ headerless }); group.group.members = []; group.group.disabled_members = [];
        fs.writeFileSync(group.groupFile, JSON.stringify(group.group));
        group.rows.find(row => row.mes).extra = { image: '/user/images/unavailable.png', files: 'Must not load unused assets' };
        writeChat(group.file, group.rows);
        const before = fs.readFileSync(group.file, 'utf8'), descriptor = fs.readFileSync(group.groupFile, 'utf8');
        const { owner } = await admitted(undefined, { serviceOnly: true, selection: group.selection });
        const settings = readSettings(directories); settings.main_api = 'textgenerationwebui'; settings.oai_settings.custom_url = 'invalid-provider-url'; writeSettings(directories, settings);
        const service = direct(owner, { selection: group.selection }), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ quietPrompt: '{{setvar::must_not_expand::yes}}Ignored instruction', quietImage: { ignored: true }, forceChId: 9999, trimToSentence: output === '' }, 'sourceQuiet'), seen = [];
        await call('generation.start', start);
        const result = await drive(call, start, callback => { seen.push(callback.event ?? callback.kind); return callback.kind === 'sourceEmptyGroup' ? output : eventAck(callback); });
        expect(result).toMatchObject({ state: 'done', observation: { status: 'done', committed: false, drained: true } });
        if (output === undefined) expect(result).not.toHaveProperty('result'); else expect(result.result).toBe(output);
        expect(seen).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS', 'sourceEmptyGroup']);
        const record = await drained(result.observation.requestId);
        expect(record).toMatchObject({ committed: false, providerDispatched: false, snapshot: { sourceQuietEmptyGroup: { state: 'rendered' }, sourceUiLifecycle: { performed: true, events: [] } } });
        expect(record.snapshot.sourceQuietReturnedUndefined === true).toBe(output === undefined);
        expect(calls).toBe(0); expect(fs.readFileSync(group.file, 'utf8')).toBe(before); expect(fs.readFileSync(group.groupFile, 'utf8')).toBe(descriptor);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result);
        service.dispose(); clearGenerations();
        const restored = direct(owner, { selection: group.selection }), repeat = (operation, args) => restored.dispatch(operation, args);
        await repeat('generation.start', start); expect(await poll(repeat, start.invocationId)).toEqual(result);
        expect(calls).toBe(0); expect(fs.readFileSync(group.file, 'utf8')).toBe(before);
    });
    test('source quiet zero-member rendering uncertainty is durable and cannot replay a browser callback', async () => {
        const group = selectedGroup(); group.group.members = []; group.group.disabled_members = [];
        fs.writeFileSync(group.groupFile, JSON.stringify(group.group)); const before = fs.readFileSync(group.file, 'utf8');
        const { owner } = await admitted(undefined, { serviceOnly: true, selection: group.selection });
        const service = direct(owner, { selection: group.selection }), call = (operation, args) => service.dispatch(operation, args), start = invocation({}, 'sourceQuiet');
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => value.kind === 'sourceEmptyGroup');
        expect(getGeneration(records({ characterId: 'group', chatId: 'GroupChat', targetKind: 'group' })[0].requestId, session.handle, directories).snapshot.sourceQuietEmptyGroup).toEqual({ state: 'attempted' });
        await call('generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: false, error: 'Renderer failed after an uncertain DOM append' });
        const result = await drive(call, start); expect(result).toMatchObject({ state: 'error', error: { code: 'unknown' }, observation: { status: 'unknown', committed: false, drained: true } });
        service.dispose(); clearGenerations();
        const restored = direct(owner, { selection: group.selection }), repeat = (operation, args) => restored.dispatch(operation, args);
        await repeat('generation.start', start); expect((await poll(repeat, start.invocationId)).state).toBe('error');
        expect(calls).toBe(0); expect(fs.readFileSync(group.file, 'utf8')).toBe(before);
    });

    test('source quiet empty activation preserves its receipt when a queued plan watcher sees retirement', async () => {
        const group = emptyActivationGroup();
        const setInterval = globalThis.setInterval;
        let watch, timer;
        jest.spyOn(globalThis, 'setInterval').mockImplementation((callback, delay, ...args) => {
            const interval = setInterval(callback, delay, ...args);
            if (delay === 1000) { watch = callback; timer = interval; }
            return interval;
        });
        const { owner } = await admitted(undefined, { selection: group.selection });
        expect(typeof watch).toBe('function');
        clearInterval(timer);
        const rename = fs.renameSync;
        let queued = false;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            const result = rename(source, destination);
            if (destination === group.file) { queued = true; watch(); }
            return result;
        });
        const call = async (operation, args) => {
            const response = await rpc(owner, operation, args);
            expect(response.status).toBe(200);
            return response.body.result;
        };
        const start = invocation({}, 'sourceQuiet');
        await call('generation.start', start);
        const result = await drive(call, start, callback => callback.kind === 'sourceInput' ? preparedGroupInput('') : callback.kind === 'sourceOutput' ? '' : eventAck(callback));
        expect(queued).toBe(true);
        expect(result).toMatchObject({ state: 'done', requiresReview: true, observation: { status: 'done', committed: true, drained: true } });
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect((await rpc(owner, 'generation.prompts.poll', {})).body.error.details).toEqual({ requiresReview: true });
        expect(calls).toBe(0);
        expect(readChat(group.file).filter(row => row.is_user)).toHaveLength(1);
    });

    test('source quiet empty activation preserves owned callback local/global effects without borrowing idle admission', async () => {
        const group = emptyActivationGroup();
        const settings = readSettings(directories);
        settings.power_user = { ...settings.power_user, message_token_count_enabled: true };
        writeSettings(directories, settings);
        const { owner } = await admitted(undefined, { selection: group.selection });
        const call = async (operation, args) => (await rpc(owner, operation, args)).body.result;
        const start = invocation({ quietPrompt: 'Not user input' }, 'sourceQuiet');
        await call('generation.start', start);
        const input = await drive(call, start, undefined, callback => callback.kind === 'sourceInput');
        const binding = { invocationId: start.invocationId, callbackId: input.callbackId };
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
        expect(snapshot.context.powerUser.message_token_count_enabled).toBe(true);
        for (const scope of ['chat', 'global']) {
            const args = { scope, expectedRevision: snapshot[scope].revision, variables: { from_textarea: 'source' }, generation: binding };
            expect(await rpc(owner, 'macro.commit', { ...args, variables: { forbidden: true }, generation: { ...binding, callbackId: crypto.randomUUID() } })).toMatchObject({ status: 200, body: { status: 'done', error: { code: 'conflict' } } });
            expect((await rpc(owner, 'macro.commit', args)).body).toMatchObject({ result: { requiresReview: false } });
        }
        await acknowledge(call, start.invocationId, input, { ...preparedGroupInput('raw {{bias "x"}}'), text: 'Regexed expanded user', messageBias: ' x' });
        expect(await drive(call, start, callback => callback.kind === 'sourceOutput' ? '' : eventAck(callback))).toMatchObject({ state: 'done', requiresReview: true });
        const saved = readChat(group.file);
        expect(saved[0].chat_metadata).toMatchObject({ tainted: true, variables: { from_textarea: 'source' } });
        expect(saved.at(-1)).toMatchObject({ mes: 'Regexed expanded user', extra: { bias: ' x' } });
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ from_textarea: 'source' });
        expect(calls).toBe(0);
    });

    test.each([-1, 0.5, 999])('source quiet invalid numeric forceChId %s never becomes empty-activation success', async forceChId => {
        const group = emptyActivationGroup(), { owner } = await admitted(undefined, { serviceOnly: true, selection: group.selection });
        const service = direct(owner, { selection: group.selection, withTranscriptEffects: async publish => publish() }), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ forceChId }, 'sourceQuiet'), seen = [];
        await call('generation.start', start);
        const result = await drive(call, start, callback => { seen.push(callback.kind); return eventAck(callback); });
        expect(result).toMatchObject({ state: 'error', error: { code: 'conflict', message: expect.stringContaining('dereferences') } });
        expect(await drained(result.observation.requestId)).toMatchObject({ error: { code: 'validation' }, committed: false, providerDispatched: false });
        expect(seen).toEqual(['event', 'event', 'sourceConnection', 'event']); expect(readChat(group.file)).toEqual(group.rows); expect(calls).toBe(0);
    });

    test.each(['descriptor', 'transcript'])('source quiet empty activation rejects %s drift before publication', async changed => {
        const group = emptyActivationGroup(), { owner } = await admitted(undefined, { serviceOnly: true, selection: group.selection });
        const service = direct(owner, { selection: group.selection, withTranscriptEffects: async publish => publish() }), call = (operation, args) => service.dispatch(operation, args), start = invocation({}, 'sourceQuiet');
        await call('generation.start', start);
        const output = await drive(call, start, callback => callback.kind === 'sourceInput' ? preparedGroupInput('No late write') : eventAck(callback), callback => callback.kind === 'sourceOutput');
        if (changed === 'descriptor') fs.writeFileSync(group.groupFile, JSON.stringify({ ...group.group, name: 'Changed group' }));
        else { group.rows[0].mes = 'Changed transcript'; writeChat(group.file, group.rows); }
        await acknowledge(call, start.invocationId, output, '');
        expect(await drive(call, start)).toMatchObject({ state: 'error', observation: { status: 'error', committed: false } });
        expect(readChat(group.file)).toEqual(group.rows); expect(calls).toBe(0);
    });

    test.each(['sourceInput', 'sourceOutput'])('source quiet empty activation cancellation before %s publication fences late acknowledgements', async phase => {
        const group = emptyActivationGroup(), { owner } = await admitted(undefined, { serviceOnly: true, selection: group.selection });
        const service = direct(owner, { selection: group.selection, withTranscriptEffects: async publish => publish() }), call = (operation, args) => service.dispatch(operation, args), start = invocation({}, 'sourceQuiet');
        await call('generation.start', start);
        const callback = await drive(call, start, value => value.kind === 'sourceInput' ? preparedGroupInput('Never publish') : eventAck(value), value => value.kind === phase);
        expect(await call('generation.cancel', start)).toMatchObject({ stopped: true });
        expect(await drive(call, start)).toMatchObject({ state: 'error', observation: { status: 'cancelled', committed: false, cancelOutcome: 'cancelled', drained: true } });
        await expect(acknowledge(call, start.invocationId, callback, phase === 'sourceInput' ? preparedGroupInput() : '')).rejects.toThrow();
        expect(readChat(group.file)).toEqual(group.rows); expect(calls).toBe(0);
    });

    test.each(['failure', 'cancellation'])('source quiet empty activation post-publication %s remains uncertain and observation-only after restore', async mode => {
        const group = emptyActivationGroup(), { owner } = await admitted(undefined, { serviceOnly: true, selection: group.selection });
        let service;
        const start = invocation({}, 'sourceQuiet');
        service = direct(owner, { selection: group.selection, async withTranscriptEffects(publish) {
            publish();
            if (mode === 'failure') throw Error('Publication receipt failed');
            expect(await service.dispatch('generation.cancel', start)).toMatchObject({ stopped: true });
        } });
        const call = (operation, args) => service.dispatch(operation, args);
        await call('generation.start', start);
        const result = await drive(call, start, callback => callback.kind === 'sourceInput' ? preparedGroupInput('Published once') : callback.kind === 'sourceOutput' ? '' : eventAck(callback));
        expect(result).toMatchObject({ state: 'error', requiresReview: true, observation: { committed: true, drained: true, ...(mode === 'failure' ? { status: 'unknown' } : { status: 'cancelled', cancelOutcome: 'unknown' }) } });
        const saved = readChat(group.file);
        expect(saved.at(-1).mes).toBe('Published once'); expect(calls).toBe(0);
        expect(await drained(result.observation.requestId)).toMatchObject({ providerDispatched: false, acknowledged: false });
        service.dispose(); clearGenerations();
        const restored = direct(owner, { selection: group.selection }), repeat = (operation, args) => restored.dispatch(operation, args);
        await repeat('generation.start', start);
        expect(await poll(repeat, start.invocationId)).toMatchObject({ state: 'error', requiresReview: true, observation: { committed: true } });
        expect(readChat(group.file)).toEqual(saved); expect(calls).toBe(0);
    });

    test.each(['claude', 'makersuite', 'vertexai'].flatMap(source => ['edit', 'delete', 'invalid'].map(mode => [source, mode])))('source raw honors public reasoning controls for %s %s without private restoration', async (source, mode) => {
        configureQuietContext(); const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: source, claude_model: 'claude-opus-4-7', google_model: 'gemini-2.5-flash', vertexai_model: 'gemini-2.5-flash', reverse_proxy: `${base}/provider/v1`, proxy_password: secret, reasoning_effort: 'high', verbosity: 'high', show_thoughts: true, openai_max_tokens: 4096 }); writeSettings(directories, settings);
        providerRoute = (_req, res) => res.json(source === 'claude' ? { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Reply' }], stop_reason: 'end_turn' } : { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Reply' }] }, finishReason: 'STOP' }] });
        const { owner } = await admitted(undefined, { serviceOnly: true }), saved = readSettings(directories);
        const service = direct(owner), call = (operation, args) => service.dispatch(operation, args), start = invocation({ messages: [{ role: 'user', content: 'Question' }], stoppingStrings: [] }, 'sourceRaw');
        await call('generation.start', start);
        let seen = 0;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                seen++; expect(callback.args[0]).toMatchObject({ reasoning_effort: 'high', include_reasoning: true, verbosity: 'high' });
                if (mode === 'edit') Object.assign(callback.args[0], { reasoning_effort: 'low', include_reasoning: false, verbosity: 'low' });
                if (mode === 'delete') for (const field of ['reasoning_effort', 'include_reasoning', 'verbosity']) delete callback.args[0][field];
                if (mode === 'invalid') callback.args[0].reasoning_effort = false;
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result).toMatchObject({ state: mode === 'invalid' ? 'error' : 'done', observation: { committed: false, drained: true } });
        if (mode === 'invalid') expect(getGeneration(result.observation.requestId, session.handle, directories).error).toMatchObject({ code: 'validation' });
        else if (source === 'claude') {
            if (mode === 'edit') expect(bodies[0]).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'low' } });
            else { expect(bodies[0]).not.toHaveProperty('thinking'); expect(bodies[0]).not.toHaveProperty('output_config'); }
            expect(bodies[0].thinking ?? {}).not.toHaveProperty('display');
        } else expect(bodies[0].generationConfig.thinkingConfig).toEqual({ includeThoughts: false, thinkingBudget: mode === 'delete' ? -1 : 409 });
        expect(seen).toBe(1); expect(calls).toBe(mode === 'invalid' ? 0 : 1);
        expect(readSettings(directories)).toEqual(saved); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each(['retain omission', 'edit medium', 'invalid false'])('Azure public effort gate %s with active gpt-4 and Helper o3 override', async mode => {
        configureQuietContext();
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, {
            chat_completion_source: 'azure_openai', azure_openai_model: 'gpt-4', reasoning_effort: 'high',
            azure_base_url: base, azure_deployment_name: 'helper-effort', azure_api_version: '2025-01-01-preview', proxy_password: secret,
        });
        writeSettings(directories, settings);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Azure effort reply' } }] });
        const { owner } = await admitted(), call = caller(owner), saved = readSettings(directories);
        const start = invocation({ user_input: 'Question', ordered_prompts: [{ role: 'user', content: 'Question' }], should_stream: false, custom_api: { model: 'o3' } }, 'generateRaw');
        let seen = 0;
        await call('generation.start', start);
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                seen++;
                expect(callback.args[0].model).toBe('o3');
                expect(Object.hasOwn(callback.args[0], 'reasoning_effort')).toBe(false);
                if (mode === 'edit medium') callback.args[0].reasoning_effort = 'medium';
                if (mode === 'invalid false') callback.args[0].reasoning_effort = false;
            }
            return eventAck(callback);
        });
        const invalid = mode === 'invalid false';
        expect(result).toMatchObject({ state: invalid ? 'error' : 'done', observation: { status: invalid ? 'error' : 'done', committed: false, drained: true } });
        const record = await drained(result.observation.requestId);
        expect(record).toMatchObject({ status: invalid ? 'error' : 'done', providerDispatched: !invalid, committed: false, drained: true });
        if (invalid) expect(record.error).toMatchObject({ code: 'validation' });
        else {
            expect(result.result).toBe('Azure effort reply');
            expect(record.text).toBe('Azure effort reply');
            if (mode === 'edit medium') expect(bodies[0].reasoning_effort).toBe('medium');
            else expect(bodies[0]).not.toHaveProperty('reasoning_effort');
        }
        expect(JSON.parse(journal(record))).toMatchObject({ status: record.status, providerDispatched: !invalid, committed: false, drained: true });
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(seen).toBe(1);
        expect(calls).toBe(invalid ? 0 : 1);
        expect(records()).toHaveLength(1);
        expect(readSettings(directories)).toEqual(saved);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each(['generate', 'generateRaw', 'sourceRawData', 'sourceRaw', 'sourceQuiet'].flatMap(method => ['retain', 'edit', 'delete', 'invalid'].map(mode => [method, mode])))('%s honors Claude assistant_prefill %s through the exact browser ACK', async (method, mode) => {
        configureQuietContext(); const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: 'claude', claude_model: 'claude-3-5-sonnet', reverse_proxy: `${base}/provider/v1`, proxy_password: secret, assistant_prefill: 'Prefix {{char}}   ' }); writeSettings(directories, settings);
        providerRoute = (_req, res) => res.json({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Reply' }], stop_reason: 'end_turn' });
        const { owner } = await admitted(undefined, { serviceOnly: true }), saved = readSettings(directories);
        const service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const config = method === 'sourceQuiet' ? { quietPrompt: 'Question' } : method.startsWith('sourceRaw') ? { messages: [{ role: 'user', content: 'Question' }], stoppingStrings: [] } : { user_input: 'Question', ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'user', content: 'Question' }] } : {}) };
        const start = invocation(config, method); await call('generation.start', start);
        let seen = 0;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                seen++;
                if (method.startsWith('source')) expect(callback.args[0]).not.toHaveProperty('assistant_prefill');
                else expect(callback.args[0].assistant_prefill).toBe('Prefix Aria   ');
                if (mode === 'edit') callback.args[0].assistant_prefill = 'Edited {{char}}   ';
                if (mode === 'delete') delete callback.args[0].assistant_prefill;
                if (mode === 'invalid') callback.args[0].assistant_prefill = false;
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result).toMatchObject({ state: mode === 'invalid' ? 'error' : 'done', observation: { committed: false, drained: true } });
        if (mode === 'invalid') expect(getGeneration(result.observation.requestId, session.handle, directories).error).toMatchObject({ code: 'validation' });
        else {
            const last = bodies[0].messages.at(-1);
            if (mode === 'delete' || method.startsWith('source') && mode === 'retain') expect(last.role).toBe('user');
            else expect(last).toEqual({ role: 'assistant', content: [{ type: 'text', text: mode === 'edit' ? 'Edited {{char}}' : 'Prefix Aria' }] });
            expect(bodies[0]).not.toHaveProperty('assistant_prefill');
        }
        expect(seen).toBe(1); expect(calls).toBe(mode === 'invalid' ? 0 : 1);
        expect(readSettings(directories)).toEqual(saved); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each(['generate', 'generateRaw', 'sourceRawData', 'sourceRaw', 'sourceQuiet'].flatMap(method => ['claude', 'makersuite', 'vertexai'].flatMap(source => ['disable', 'delete', 'invalid'].map(mode => [method, source, mode]))))('%s honors %s public use_sysprompt %s through the exact browser ACK', async (method, source, mode) => {
        configureQuietContext(); const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: source, claude_model: 'claude-3-5-sonnet', google_model: 'gemini-2.5-flash', vertexai_model: 'gemini-2.5-flash', reverse_proxy: `${base}/provider/v1`, proxy_password: secret, use_sysprompt: true });
        writeSettings(directories, settings);
        providerRoute = (_req, res) => res.json(source === 'claude' ? { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Reply' }], stop_reason: 'end_turn' } : { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Reply' }] }, finishReason: 'STOP' }] });
        const { owner } = await admitted(undefined, { serviceOnly: true }), saved = readSettings(directories);
        const service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const messages = [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Question' }];
        const config = method === 'sourceQuiet' ? { quietPrompt: 'Question' } : method.startsWith('sourceRaw') ? { messages, stoppingStrings: [] } : { user_input: 'Question', ...(method === 'generateRaw' ? { ordered_prompts: messages } : {}) };
        const start = invocation(config, method); await call('generation.start', start);
        let seen = 0;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                seen++; expect(callback.args[0].use_sysprompt).toBe(true);
                if (mode === 'disable') callback.args[0].use_sysprompt = false;
                if (mode === 'delete') delete callback.args[0].use_sysprompt;
                if (mode === 'invalid') callback.args[0].use_sysprompt = 'false';
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result).toMatchObject({ state: mode === 'invalid' ? 'error' : 'done', observation: { committed: false, drained: true } });
        if (mode === 'invalid') expect(getGeneration(result.observation.requestId, session.handle, directories).error).toMatchObject({ code: 'validation' });
        else {
            expect(bodies[0]).not.toHaveProperty(source === 'claude' ? 'system' : 'systemInstruction');
            expect(bodies[0]).not.toHaveProperty('use_sysprompt');
            if (method.startsWith('sourceRaw') || method === 'generateRaw') expect(JSON.stringify(bodies[0])).toContain('Rules');
        }
        expect(seen).toBe(1); expect(calls).toBe(mode === 'invalid' ? 0 : 1);
        expect(readSettings(directories)).toEqual(saved); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each(['generate', 'generateRaw', 'sourceRawData', 'sourceRaw', 'sourceQuiet'])('%s preserves null active sampling through the browser ACK and provider', async method => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { temp_openai: null, top_p_openai: null });
        writeSettings(directories, settings);
        providerRoute = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
        const { owner } = await admitted(undefined, { serviceOnly: true });
        const saved = readSettings(directories), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const config = method === 'sourceQuiet' ? { quietPrompt: 'Question' } : method.startsWith('sourceRaw') ? { messages: [{ role: 'user', content: 'Question' }], stoppingStrings: [] } : { user_input: 'Question' };
        const start = invocation(config, method);
        await call('generation.start', start);
        let seen = 0;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                seen++;
                expect(callback.args[0]).toMatchObject({ temperature: 0, top_p: 0 });
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', observation: { committed: false, drained: true } });
        expect(bodies[0]).toMatchObject({ temperature: 0, top_p: 0 });
        expect(seen).toBe(1); expect(calls).toBe(1);
        expect(readSettings(directories)).toEqual(saved);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });
    test.each(['generate', 'generateRaw', 'sourceRawData', 'sourceRaw', 'sourceQuiet'].flatMap(method => ['retain', 'disable', 'delete', 'enable', 'invalid'].map(mode => [method, mode])))('%s honors active hosted search %s through the exact browser ACK', async (method, mode) => {
        jest.replaceProperty(PROVIDER_PROFILES.openrouter, 'baseUrl', `${base}/provider/v1`);
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: 'openrouter', openrouter_model: 'test', enable_web_search: mode !== 'enable' });
        writeSettings(directories, settings);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true });
        const saved = readSettings(directories), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const config = method === 'sourceQuiet' ? { quietPrompt: 'Question' } : method.startsWith('sourceRaw') ? { messages: [{ role: 'user', content: 'Question' }], stoppingStrings: [] } : { user_input: 'Question' };
        const start = invocation(config, method);
        await call('generation.start', start);
        let seen = 0;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                seen++;
                expect(callback.args[0].enable_web_search).toBe(mode !== 'enable');
                expect(JSON.stringify(callback)).not.toContain(secret);
                if (mode === 'disable') callback.args[0].enable_web_search = false;
                if (mode === 'delete') delete callback.args[0].enable_web_search;
                if (mode === 'enable') callback.args[0].enable_web_search = true;
                if (mode === 'invalid') callback.args[0].enable_web_search = 'false';
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result).toMatchObject({ state: mode === 'invalid' ? 'error' : 'done', observation: { committed: false, drained: true } });
        if (mode === 'invalid') expect(getGeneration(result.observation.requestId, session.handle, directories).error).toMatchObject({ code: 'validation' });
        else {
            expect(bodies[0].plugins).toEqual(mode === 'retain' || mode === 'enable' ? [{ id: 'web' }] : []);
            expect(bodies[0]).not.toHaveProperty('enable_web_search');
        }
        expect(seen).toBe(1); expect(calls).toBe(mode === 'invalid' ? 0 : 1);
        expect(readSettings(directories)).toEqual(saved);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each(['openai', 'custom', 'azure_openai', 'openrouter'].flatMap(source => ['retain', 'edit', 'delete'].map(mode => [source, mode])))('source browser active logit bias for %s honors %s through its actual settings ACK without replay', async (source, mode) => {
        const settings = configureActiveLogitBias(source);
        const named = mode === 'edit', method = mode === 'delete' ? 'generateRaw' : 'generate';
        if (named) fs.writeFileSync(path.join(directories.openAI_Settings, 'Active bias prompt.json'), JSON.stringify({
            prompts: settings.oai_settings.prompt_order[0].order.map(({ identifier }) => settings.oai_settings.prompts.find(prompt => prompt.identifier === identifier) ?? { identifier, role: 'system', marker: true }),
            prompt_order: settings.oai_settings.prompt_order, temperature: 0.27,
        }));
        const { owner } = await admitted();
        const saved = readSettings(directories), chat = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        let seen = 0;
        const browser = sourceBrowser(owner, (event, payload) => {
            if (event !== 'chat_completion_settings_ready') return;
            seen++;
            expect(calls).toBe(0);
            // Source /bias uses cl100k for gpt-3.5-turbo: Hello is 9906;
            // later entries override both that text token and explicit [123].
            expect(payload.logit_bias).toEqual({ 123: 5, 9906: 4 });
            expect(JSON.stringify(payload)).not.toContain(secret);
            for (const field of ['bias_presets', 'bias_preset_selected']) expect(payload).not.toHaveProperty(field);
            if (mode === 'edit') payload.logit_bias = { 123: -7, 9906: 0 };
            if (mode === 'delete') delete payload.logit_bias;
        });
        await expect(browser.helper[method]({ user_input: 'Question', ...(named ? { preset_name: 'Active bias prompt' } : {}) })).resolves.toBe('Reply');
        const acknowledgements = browser.calls.filter(call => call.operation === 'generation.ack' && call.args.value?.args?.[0]?.model);
        expect(acknowledgements).toHaveLength(1);
        const ack = acknowledgements[0].args;
        if (mode === 'delete') {
            expect(ack.value.args[0]).not.toHaveProperty('logit_bias');
            expect(bodies[0]).not.toHaveProperty('logit_bias');
        } else {
            const expected = mode === 'edit' ? { 123: -7, 9906: 0 } : { 123: 5, 9906: 4 };
            expect(ack.value.args[0].logit_bias).toEqual(expected);
            expect(bodies[0].logit_bias).toEqual(expected);
        }
        expect((await rpc(owner, 'generation.ack', ack)).body.result).toEqual({ acknowledged: true });
        const start = browser.calls.find(call => call.operation === 'generation.start').args;
        expect((await rpc(owner, 'generation.start', start)).status).toBe(200);
        expect(await poll(caller(owner), start.invocationId)).toMatchObject({ state: 'done', result: 'Reply', observation: { committed: false, drained: true } });
        expect(seen).toBe(1); expect(calls).toBe(1); expect(records()).toHaveLength(1);
        expect(getGeneration(records()[0].requestId, session.handle, directories)).toMatchObject({ status: 'done', providerDispatched: true, committed: false, drained: true });
        expect(readSettings(directories)).toEqual(saved);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(chat);
    }, 20000);

    test.each([
        ['nonnumeric key', { Hello: 1 }], ['negative key', { '-1': 1 }], ['fractional key', { '1.5': 1 }],
        ['string value', { 123: '5' }], ['null value', { 123: null }],
        ['high value', { 123: 101 }], ['low value', { 123: -101 }],
    ])('source browser active logit bias rejects %s from its actual ACK before any dispatch', async (_label, invalid) => {
        configureActiveLogitBias();
        const { owner } = await admitted();
        const saved = readSettings(directories), chat = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        let seen = 0;
        const browser = sourceBrowser(owner, (event, payload) => {
            if (event === 'chat_completion_settings_ready') {
                seen++;
                expect(payload.logit_bias).toEqual({ 123: 5, 9906: 4 });
                payload.logit_bias = invalid;
            }
        });
        await expect(browser.helper.generate({ user_input: 'Question' })).rejects.toThrow();
        expect(seen).toBe(1); expect(calls).toBe(0); expect(bodies).toEqual([]);
        expect(records()).toHaveLength(1);
        expect(getGeneration(records()[0].requestId, session.handle, directories)).toMatchObject({ status: 'error', providerDispatched: false, committed: false, drained: true, error: { code: 'validation' } });
        const ack = browser.calls.find(call => call.operation === 'generation.ack' && call.args.value?.args?.[0]?.model).args;
        expect(ack.value.args[0].logit_bias).toEqual(invalid);
        expect((await rpc(owner, 'generation.ack', ack)).body.result).toEqual({ acknowledged: true });
        expect(calls).toBe(0);
        expect(readSettings(directories)).toEqual(saved);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(chat);
    });

    test.each([['sourceRawData', 'retain'], ['sourceRaw', 'edit'], ['sourceQuiet', 'delete']])('%s active logit bias honors %s through the source settings callback', async (method, mode) => {
        configureActiveLogitBias();
        const { owner } = await admitted(undefined, { serviceOnly: true });
        const saved = readSettings(directories), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation(method === 'sourceQuiet' ? { quietPrompt: 'Question' } : { messages: [{ role: 'user', content: 'Question' }], stoppingStrings: [] }, method);
        await call('generation.start', start);
        let seen = 0;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                seen++;
                expect(calls).toBe(0);
                expect(callback.args[0].logit_bias).toEqual({ 123: 5, 9906: 4 });
                if (mode === 'edit') callback.args[0].logit_bias = { 123: -7, 9906: 0 };
                if (mode === 'delete') delete callback.args[0].logit_bias;
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', observation: { committed: false, drained: true } });
        if (mode === 'delete') expect(bodies[0]).not.toHaveProperty('logit_bias');
        else expect(bodies[0].logit_bias).toEqual(mode === 'edit' ? { 123: -7, 9906: 0 } : { 123: 5, 9906: 4 });
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(seen).toBe(1); expect(calls).toBe(1); expect(records()).toHaveLength(1);
        expect(readSettings(directories)).toEqual(saved);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each(['openai', 'custom', 'azure_openai', 'openrouter'])('ordinary preview captures active logit bias for %s without Helper or persistence', async source => {
        configureActiveLogitBias(source);
        const saved = readSettings(directories);
        const preview = await request('/generations/preview', 'POST', { ...selection, input: 'Question' });
        expect(preview).toMatchObject({ status: 200, body: { providerRequest: { logit_bias: { 123: 5, 9906: 4 } } } });
        expect(calls).toBe(0); expect(records()).toEqual([]);
        expect(readSettings(directories)).toEqual(saved);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each([false, true])('ordinary generation snapshots active hosted search=%s without Helper or client tool authority', async enable_web_search => {
        jest.replaceProperty(PROVIDER_PROFILES.openrouter, 'baseUrl', `${base}/provider/v1`);
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: 'openrouter', openrouter_model: 'test', enable_web_search });
        writeSettings(directories, settings);
        const started = await ordinary('Question');
        expect(await drained(started.body.requestId)).toMatchObject({ status: 'done', committed: true });
        expect(bodies[0].plugins).toEqual(enable_web_search ? [{ id: 'web' }] : []);
        expect(bodies[0]).not.toHaveProperty('enable_web_search');
        expect(calls).toBe(1); expect(readSettings(directories)).toEqual(settings);
    });

    test.each([[undefined, true], [true, true], [false, false], [null, false]])('ordinary preview and generation use captured active streaming=%s', async (savedStream, expected) => {
        const settings = readSettings(directories);
        settings.oai_settings.stream_openai = savedStream;
        writeSettings(directories, settings);
        const saved = readSettings(directories);
        const preview = await request('/generations/preview', 'POST', { ...selection, input: 'Question' });
        expect(preview).toMatchObject({ status: 200, body: { providerRequest: { stream: expected } } });
        expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        providerRoute = (req, res) => req.body.stream
            ? res.type('text/event-stream').end(token('Reply') + terminal)
            : res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        const started = await ordinary('Question');
        expect(await drained(started.body.requestId)).toMatchObject({ status: 'done', committed: true });
        expect(bodies[0].stream).toBe(expected); expect(calls).toBe(1);
        expect(readSettings(directories)).toEqual(saved);
    });

    test.each([
        ...['generate', 'generateRaw'].flatMap(method => [undefined, false, true].map(stream => [method, stream, stream !== true])),
        ...['sourceRawData', 'sourceRaw', 'sourceQuiet'].flatMap(method => [false, true].map(saved => [method, undefined, saved])),
    ])('%s retains explicit stream=%s over saved active streaming=%s through the exact browser ACK', async (method, stream, savedStream) => {
        const settings = readSettings(directories); settings.oai_settings.stream_openai = savedStream; writeSettings(directories, settings);
        const { owner } = await admitted(undefined, { serviceOnly: true });
        const saved = readSettings(directories), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const config = method === 'sourceQuiet' ? { quietPrompt: 'Question' } : method.startsWith('sourceRaw') ? { messages: [{ role: 'user', content: 'Question' }], stoppingStrings: [] } : { user_input: 'Question', ...(stream === undefined ? {} : { should_stream: stream }) };
        providerRoute = (req, res) => req.body.stream
            ? res.type('text/event-stream').end(token('Reply') + terminal)
            : res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        const start = invocation(config, method); await call('generation.start', start);
        let seen = 0;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') { seen++; expect(callback.args[0].stream).toBe(stream === true); }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', observation: { committed: false, drained: true } });
        expect(bodies[0].stream).toBe(stream === true); expect(seen).toBe(1); expect(calls).toBe(1);
        expect(readSettings(directories)).toEqual(saved); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });


    test('ordinary generation preserves null active sampling without Helper overrides', async () => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { temp_openai: null, top_p_openai: null });
        writeSettings(directories, settings);
        const started = await ordinary('Question');
        expect(await drained(started.body.requestId)).toMatchObject({ status: 'done', committed: true });
        expect(bodies[0]).toMatchObject({ temperature: 0, top_p: 0 });
        expect(calls).toBe(1);
        expect(readSettings(directories)).toEqual(settings);
    });

    test.each(['generate', 'generateRaw', 'sourceRawData', 'sourceRaw', 'sourceQuiet'].flatMap(method => ['edit', 'delete', 'invalid', 'invalid-top-k'].map(mode => [method, mode])))('%s honors OpenRouter public sampling %s through the exact browser ACK', async (method, mode) => {
        jest.replaceProperty(PROVIDER_PROFILES.openrouter, 'baseUrl', `${base}/provider/v1`);
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: 'openrouter', openrouter_model: 'test', top_k_openai: '21', min_p_openai: '0.1', top_a_openai: 0.2, repetition_penalty_openai: 1.1 });
        writeSettings(directories, settings);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true });
        const admittedSettings = readSettings(directories);
        const service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const config = method === 'sourceQuiet' ? { quietPrompt: 'Question' } : method.startsWith('sourceRaw') ? { messages: [{ role: 'user', content: 'Question' }], stoppingStrings: [] } : { user_input: 'Question' };
        const start = invocation(config, method);
        await call('generation.start', start);
        let seen = 0;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                seen++;
                expect(callback.args[0]).toMatchObject({ top_k: 21, min_p: 0.1, top_a: 0.2, repetition_penalty: 1.1 });
                expect(JSON.stringify(callback)).not.toContain(secret); expect(JSON.stringify(callback)).not.toContain(`${base}/provider`);
                if (mode === 'edit') Object.assign(callback.args[0], { top_k: 7, min_p: 0.3, top_a: 0.4, repetition_penalty: 1.2 });
                if (mode === 'delete') for (const field of ['top_k', 'min_p', 'top_a', 'repetition_penalty']) delete callback.args[0][field];
                if (mode === 'invalid') callback.args[0].min_p = '0.3';
                if (mode === 'invalid-top-k') callback.args[0].top_k = '7';
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result).toMatchObject(mode.startsWith('invalid') ? { state: 'error', error: { retryable: false }, observation: { status: 'error', committed: false, drained: true } } : { state: 'done', observation: { committed: false, drained: true } });
        if (mode.startsWith('invalid')) expect(getGeneration(result.observation.requestId, session.handle, directories).error).toMatchObject({ code: 'validation' });
        if (mode === 'edit') expect(bodies[0]).toMatchObject({ top_k: 7, min_p: 0.3, top_a: 0.4, repetition_penalty: 1.2 });
        if (mode === 'delete') for (const field of ['top_k', 'min_p', 'top_a', 'repetition_penalty']) expect(bodies[0]).not.toHaveProperty(field);
        expect(seen).toBe(1); expect(calls).toBe(mode.startsWith('invalid') ? 0 : 1);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        expect(readSettings(directories)).toEqual(admittedSettings);
    });

    test.each(['generate', 'generateRaw', 'sourceRawData', 'sourceRaw', 'sourceQuiet'].flatMap(method => ['retain', 'edit', 'delete', 'invalid'].map(mode => [method, mode])))('%s honors OpenRouter public routing %s through the exact browser ACK', async (method, mode) => {
        jest.replaceProperty(PROVIDER_PROFILES.openrouter, 'baseUrl', `${base}/provider/v1`);
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, {
            chat_completion_source: 'openrouter', openrouter_model: 'test', openrouter_use_fallback: true,
            openrouter_providers: ['Saved A', 'Saved B'], openrouter_quantizations: ['fp16'],
            openrouter_allow_fallbacks: false, openrouter_middleout: 'on',
        });
        writeSettings(directories, settings);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true });
        const saved = readSettings(directories), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const config = method === 'sourceQuiet' ? { quietPrompt: 'Question' } : method.startsWith('sourceRaw') ? { messages: [{ role: 'user', content: 'Question' }], stoppingStrings: [] } : { user_input: 'Question' };
        const start = invocation(config, method);
        await call('generation.start', start);
        let seen = 0;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                seen++;
                expect(calls).toBe(0);
                expect(callback.args[0]).toMatchObject({ use_fallback: true, provider: ['Saved A', 'Saved B'], quantizations: ['fp16'], allow_fallbacks: false, middleout: 'on' });
                for (const field of ['route', 'transforms', 'openrouter_use_fallback', 'openrouter_providers', 'openrouter_quantizations', 'openrouter_allow_fallbacks', 'openrouter_middleout']) expect(callback.args[0]).not.toHaveProperty(field);
                expect(JSON.stringify(callback)).not.toContain(secret);
                expect(JSON.stringify(callback)).not.toContain(`${base}/provider`);
                if (mode === 'edit') Object.assign(callback.args[0], { use_fallback: false, provider: ['Edited B', 'Edited A'], quantizations: ['int8', 'fp32'], allow_fallbacks: true, middleout: 'off' });
                if (mode === 'delete') for (const field of ['use_fallback', 'provider', 'quantizations', 'allow_fallbacks', 'middleout']) delete callback.args[0][field];
                if (mode === 'invalid') {
                    const invalid = {
                        generate: { use_fallback: 'true' }, generateRaw: { provider: { order: ['Injected'] } },
                        sourceRawData: { quantizations: [null] }, sourceRaw: { allow_fallbacks: 'false' }, sourceQuiet: { middleout: 'enabled' },
                    };
                    Object.assign(callback.args[0], invalid[method]);
                }
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        const invalid = mode === 'invalid', status = invalid ? 'error' : 'done';
        expect(result).toMatchObject({ state: status, observation: { status, committed: false, drained: true } });
        const record = await drained(result.observation.requestId);
        expect(record).toMatchObject({ status, providerDispatched: !invalid, committed: false, drained: true });
        if (invalid) {
            expect(result).toMatchObject({ error: { retryable: false } });
            expect(record.error).toMatchObject({ code: 'validation' });
            expect(bodies).toEqual([]);
        } else {
            if (mode === 'retain') {
                expect(bodies[0].provider).toEqual({ order: ['Saved A', 'Saved B'], allow_fallbacks: false, quantizations: ['fp16'] });
                expect(bodies[0].route).toBe('fallback');
                expect(bodies[0].transforms).toEqual(['middle-out']);
            } else if (mode === 'edit') {
                expect(bodies[0].provider).toEqual({ order: ['Edited B', 'Edited A'], allow_fallbacks: true, quantizations: ['int8', 'fp32'] });
                expect(bodies[0]).not.toHaveProperty('route');
                expect(bodies[0].transforms).toEqual([]);
            } else {
                for (const field of ['provider', 'route', 'transforms']) expect(bodies[0]).not.toHaveProperty(field);
            }
            for (const field of ['use_fallback', 'quantizations', 'allow_fallbacks', 'middleout', 'openrouter_use_fallback', 'openrouter_providers', 'openrouter_quantizations', 'openrouter_allow_fallbacks', 'openrouter_middleout']) expect(bodies[0]).not.toHaveProperty(field);
        }
        expect(JSON.parse(journal(record))).toMatchObject({ status, providerDispatched: !invalid, committed: false, drained: true });
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(seen).toBe(1); expect(calls).toBe(invalid ? 0 : 1); expect(records()).toHaveLength(1);
        expect(readSettings(directories)).toEqual(saved);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each([
        ['quantizations only', { provider: [], quantizations: ['fp16'], allow_fallbacks: false, middleout: 'auto' }, { quantizations: ['fp16'] }],
        ['empty provider', { provider: [], quantizations: [], allow_fallbacks: false, middleout: 'auto' }, undefined],
        ['default fallback', { provider: ['Added'], quantizations: [], middleout: 'auto' }, { order: ['Added'], allow_fallbacks: true }],
    ])('OpenRouter public routing callback adds %s without restoring saved routing', async (_label, routing, expectedProvider) => {
        jest.replaceProperty(PROVIDER_PROFILES.openrouter, 'baseUrl', `${base}/provider/v1`);
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: 'openrouter', openrouter_model: 'test' });
        for (const field of ['openrouter_use_fallback', 'openrouter_providers', 'openrouter_quantizations', 'openrouter_allow_fallbacks', 'openrouter_middleout']) delete settings.oai_settings[field];
        writeSettings(directories, settings);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true });
        const saved = readSettings(directories), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ user_input: 'Question' }, 'generateRaw');
        await call('generation.start', start);
        let seen = 0;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                seen++;
                for (const field of ['use_fallback', 'provider', 'quantizations', 'allow_fallbacks', 'middleout']) expect(callback.args[0]).not.toHaveProperty(field);
                Object.assign(callback.args[0], routing);
            }
            return eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', observation: { status: 'done', committed: false, drained: true } });
        if (expectedProvider) expect(bodies[0].provider).toEqual(expectedProvider);
        else expect(bodies[0]).not.toHaveProperty('provider');
        for (const field of ['route', 'transforms', 'use_fallback', 'quantizations', 'allow_fallbacks', 'middleout']) expect(bodies[0]).not.toHaveProperty(field);
        const record = await drained(result.observation.requestId);
        expect(JSON.parse(journal(record))).toMatchObject({ status: 'done', providerDispatched: true, committed: false, drained: true });
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(seen).toBe(1); expect(calls).toBe(1); expect(records()).toHaveLength(1);
        expect(readSettings(directories)).toEqual(saved);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each(['provider', 'quantizations'].flatMap(field => [
        ['not an array', 'fp16'], ['blank entry', [' \t ']], ['oversized entry', ['x'.repeat(201)]], ['too many entries', Array(257).fill('fp16')],
    ].map(([label, value]) => [field, label, value])))('OpenRouter public routing rejects %s %s before dispatch', async (field, _label, value) => {
        jest.replaceProperty(PROVIDER_PROFILES.openrouter, 'baseUrl', `${base}/provider/v1`);
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: 'openrouter', openrouter_model: 'test' });
        writeSettings(directories, settings);
        const { owner } = await admitted(undefined, { serviceOnly: true });
        const saved = readSettings(directories), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ user_input: 'Question' }, 'generateRaw');
        await call('generation.start', start);
        let seen = 0;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') { seen++; callback.args[0][field] = value; }
            return eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'error', error: { retryable: false }, observation: { status: 'error', committed: false, drained: true } });
        const record = await drained(result.observation.requestId);
        expect(record.error).toMatchObject({ code: 'validation' });
        expect(JSON.parse(journal(record))).toMatchObject({ status: 'error', providerDispatched: false, committed: false, drained: true });
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(seen).toBe(1); expect(calls).toBe(0); expect(bodies).toEqual([]); expect(records()).toHaveLength(1);
        expect(readSettings(directories)).toEqual(saved);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each(['generate', 'generateRaw', 'sourceRawData', 'sourceRaw', 'sourceQuiet'].flatMap(method => [
        ['deepseek', 'deepseek-chat', 0, Number.EPSILON, true, true, 'max'],
        ['xai', 'grok-3-mini', 0.7, 0.7, false, false, 'high'],
        ['xai', 'grok-4', 0.7, 0.7, false, false, undefined],
        ['xai', 'grok-4-fast-non-reasoning', 0.7, 0.7, false, true, undefined],
        ['xai', 'grok-code-fast-1', 0.7, 0.7, false, false, undefined],
        ['xai', 'grok-3', 0.7, 0.7, true, true, undefined],
    ].map(row => [method, ...row])))('%s applies source-specific sampling through the browser ACK for %s/%s', async (method, source, model, inputTopP, topP, penalties, stop, effort) => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: source, [`${source}_model`]: model, reverse_proxy: `${base}/provider/v1`, proxy_password: secret, top_p_openai: inputTopP, freq_pen_openai: 0.2, pres_pen_openai: 0.3, reasoning_effort: 'max' });
        settings.power_user.custom_stopping_strings = '["END"]';
        writeSettings(directories, settings);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true });
        const saved = readSettings(directories), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const config = method === 'sourceQuiet' ? { quietPrompt: 'Question' } : method.startsWith('sourceRaw') ? { messages: [{ role: 'user', content: 'Question' }], stoppingStrings: ['END'] } : { user_input: 'Question' };
        const start = invocation(config, method);
        await call('generation.start', start);
        let seen = 0;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                seen++;
                expect(callback.args[0].top_p).toBe(topP);
                for (const field of ['frequency_penalty', 'presence_penalty']) expect(Object.hasOwn(callback.args[0], field)).toBe(penalties);
                if (stop) expect(callback.args[0].stop).toContain('END');
                else expect(callback.args[0]).not.toHaveProperty('stop');
                expect(callback.args[0].reasoning_effort).toBe(effort);
                callback.args[0].top_p = 0.45; delete callback.args[0].reasoning_effort;
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', observation: { committed: false, drained: true } });
        expect(bodies[0].top_p).toBe(0.45);
        for (const field of ['frequency_penalty', 'presence_penalty']) expect(Object.hasOwn(bodies[0], field)).toBe(penalties);
        expect(Object.hasOwn(bodies[0], 'stop')).toBe(stop);
        if (source === 'xai') expect(bodies[0]).not.toHaveProperty('reasoning_effort');
        expect(seen).toBe(1); expect(calls).toBe(1);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        expect(readSettings(directories)).toEqual(saved);
    });
    test.each(['generate', 'generateRaw', 'sourceRawData', 'sourceRaw', 'sourceQuiet'].flatMap(method => ['openai', 'custom', 'claude', 'makersuite', 'vertexai', 'deepseek', 'xai', 'azure_openai', 'openrouter'].map(source => [method, source])))('%s retains or deletes source seed and probability eligibility through browser ACK for %s', async (method, source) => {
        const settings = readSettings(directories), google = source === 'makersuite' || source === 'vertexai';
        Object.assign(settings.oai_settings, {
            chat_completion_source: source, seed: 17, reverse_proxy: `${base}/provider/v1`, proxy_password: secret,
            openai_model: 'gpt-4', claude_model: 'claude-sonnet-4-6', google_model: 'gemini-2.5-flash', vertexai_model: 'gemini-2.5-flash',
            deepseek_model: 'deepseek-chat', xai_model: 'grok-3', azure_openai_model: 'gpt-4', openrouter_model: 'openai/gpt-4',
            azure_base_url: base, azure_deployment_name: 'sampling', azure_api_version: '2025-01-01-preview',
        });
        settings.power_user = { ...settings.power_user, request_token_probabilities: true };
        writeSettings(directories, settings);
        if (source === 'openrouter') jest.replaceProperty(PROVIDER_PROFILES.openrouter, 'baseUrl', `${base}/provider/v1`);
        providerRoute = (_request, response) => response.json(source === 'claude'
            ? { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Reply' }], stop_reason: 'end_turn', usage: {} }
            : google ? { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Reply' }] }, finishReason: 'STOP' }] }
                : { choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true });
        const saved = readSettings(directories), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation(method === 'sourceQuiet' ? { quietPrompt: 'Question' } : method.startsWith('sourceRaw') ? { messages: [{ role: 'user', content: 'Question' }], stoppingStrings: [] } : { user_input: 'Question' }, method);
        const seedSupported = source !== 'claude' && source !== 'deepseek', probabilities = source !== 'claude' && !google;
        const remove = method === 'generateRaw' || method === 'sourceRaw';
        let seen = 0;
        await call('generation.start', start);
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                seen++;
                if (seedSupported) expect(callback.args[0].seed).toBe(17);
                else expect(callback.args[0]).not.toHaveProperty('seed');
                if (probabilities) expect(callback.args[0]).toMatchObject({ logprobs: true, top_logprobs: 5 });
                else for (const field of ['logprobs', 'top_logprobs']) expect(callback.args[0]).not.toHaveProperty(field);
                if (remove) for (const field of ['seed', 'logprobs', 'top_logprobs']) delete callback.args[0][field];
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', observation: { committed: false, drained: true } });
        const wire = google ? bodies[0].generationConfig : bodies[0];
        if (seedSupported && !remove) expect(wire.seed).toBe(17);
        else expect(wire).not.toHaveProperty('seed');
        if (probabilities && !remove) expect(wire).toMatchObject({ logprobs: true, top_logprobs: 5 });
        else for (const field of ['logprobs', 'top_logprobs']) expect(wire).not.toHaveProperty(field);
        expect(seen).toBe(1); expect(calls).toBe(1);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        expect(readSettings(directories)).toEqual(saved);
    });

    test.each(['generate', 'generateRaw', 'sourceRawData', 'sourceRaw', 'sourceQuiet'])('%s publishes private YAML macros before its public callback and never repeats them on restored observation', async method => {
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, {
            custom_include_body: 'private_route: "{{char}}/{{incvar::private_yaml}}"\nglobal_step: "{{incglobalvar::private_yaml}}"\napi_key: "private-browser-yaml-secret"',
            custom_include_headers: 'X-Private-Context: "{{char}}/{{getvar::private_yaml}}"',
        });
        writeSettings(directories, settings);
        let header;
        providerRoute = (request, response) => { header = request.headers['x-private-context']; response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] }); };
        const { owner } = await admitted(undefined, { serviceOnly: true });
        const service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const config = method === 'sourceQuiet' ? { quietPrompt: 'Question' } : method.startsWith('sourceRaw') ? { messages: [{ role: 'user', content: 'Question' }], stoppingStrings: [] } : { user_input: 'Question' };
        const start = invocation(config, method);
        await call('generation.start', start);
        let settingsSeen = false;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                settingsSeen = true; expect(callback.macroEpoch).toBe(1);
                expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables.private_yaml).toBe(1);
                expect(readSettings(directories).extension_settings.variables.global.private_yaml).toBe(1);
                expect(JSON.stringify(callback)).not.toContain('private-browser-yaml-secret'); expect(callback.args[0]).not.toHaveProperty('private_route');
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(settingsSeen).toBe(true); expect(result.state).toBe('done'); expect(calls).toBe(1);
        expect(bodies[0]).toMatchObject({ private_route: 'Aria/1', global_step: '1' }); expect(header).toBe('Aria/1');
        expect(journal(records()[0])).not.toContain('private-browser-yaml-secret');
        service.dispose(); const restored = direct(owner), observe = (operation, args) => restored.dispatch(operation, args);
        await observe('generation.start', start); expect((await drive(observe, start)).state).toBe('done');
        expect(calls).toBe(1); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables.private_yaml).toBe(1);
    });

    test.each(['sourceRawData', 'sourceQuiet'])('%s cancellation fences an awaited private YAML variable publication', async method => {
        const settings = readSettings(directories); settings.oai_settings.custom_include_body = 'private: "{{incvar::cancelled_yaml}}{{incglobalvar::cancelled_yaml}}"'; writeSettings(directories, settings);
        const { owner } = await admitted(undefined, { serviceOnly: true });
        let entered, release;
        const enteredPublication = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
        const service = direct(owner, { async withMacroEffects(publish) { entered(); await gate; publish(); } });
        const call = (operation, args) => service.dispatch(operation, args);
        const start = invocation(method === 'sourceQuiet' ? { quietPrompt: 'Question' } : { messages: [{ role: 'user', content: 'Question' }], stoppingStrings: [] }, method);
        await call('generation.start', start); const driving = drive(call, start);
        try { await enteredPublication; await call('generation.cancel', start); }
        finally { release(); }
        expect((await driving).state).toBe('error');
        expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        expect(readSettings(directories).extension_settings.variables?.global?.cancelled_yaml).toBeUndefined();
        expect(await drained(records()[0].requestId)).toMatchObject({ status: 'cancelled', committed: false });
    });

    test('source quiet HTTP generation uses native card, persona, history, early input macros, WI and extension prompts without a transcript row', async () => {
        configureQuietContext({ description: 'Native character {{getvar::quiet_input}}', persona: 'Native persona {{getvar::quiet_input}}' });
        const settings = readSettings(directories);
        settings.world_info_settings = { world_info: { globalSelect: ['Quiet'] }, world_info_depth: 2, world_info_recursive: false };
        settings.extension_settings.regex = [{ id: 'not-user-input', scriptName: 'Only user input', findRegex: '/ACTIVE_KEY/g', replaceString: 'WRONG_USER_INPUT', placement: [1], markdownOnly: false, promptOnly: false }];
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.worlds, 'Quiet.json'), JSON.stringify({ entries: {
            before: { uid: 1, key: ['ACTIVE_KEY'], content: 'Native lore {{getvar::quiet_input}}', position: 0, order: 10 },
            depth: { uid: 2, key: ['ACTIVE_KEY'], content: 'Skipped depth lore', position: 4, depth: 0, order: 20 },
        } }));
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Aria: Provider quiet. unfinished', reasoning_content: 'Provider reasoning' } }] });
        const beforeSettings = readSettings(directories).oai_settings;
        const { owner } = await admitted(), call = caller(owner);
        expect(await call('generation.prompts.register', { sequence: 1, registrationId: crypto.randomUUID(), prompts: [{ id: 'quiet-native-context', content: 'Native extension {{getvar::quiet_input}}', position: 'in_chat', depth: 0 }] })).toMatchObject({ sequence: 1 });
        const start = invocation({ quietPrompt: '{{incvar::quiet_input}} ACTIVE_KEY {{setglobalvar::quiet_global::saved}}', quietToLoud: true, skipWIAN: true, quietName: 'Ignored for OpenAI', forceChId: 91, responseLength: 47, removeReasoning: false, trimToSentence: true }, 'sourceQuiet');
        const seen = [];
        await call('generation.start', start);
        const result = await drive(call, start, async callback => {
            seen.push(callback.event ?? callback.kind);
            if (['generation_started', 'GENERATION_AFTER_COMMANDS'].includes(callback.event)) {
                expect(callback).toMatchObject({ kind: 'event', macroEpoch: 0, args: ['quiet', { force_name2: true, quiet_prompt: start.config.quietPrompt, quietToLoud: true, skipWIAN: true, force_chid: 91, quietImage: null }, false] });
                expect(callback.args[1]).not.toHaveProperty('quietName'); expect(callback.args[1]).not.toHaveProperty('jsonSchema');
                expect(records()).toEqual([]); expect(calls).toBe(0);
            }
            if (callback.kind === 'sourceControls') {
                expect(calls).toBe(0);
                expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
                await expect(call('generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true, value: true })).rejects.toThrow('Source controls acknowledgement cannot return a value.');
            }
            if (callback.event === 'chat_completion_prompt_ready') {
                const native = callback.args[0].chat.map(row => row.content).join('\n');
                for (const text of ['Native main', 'Native character 1', 'Native persona 1', 'Greeting', 'Native lore 1', 'Native extension 1', '1 ACTIVE_KEY']) expect(native).toContain(text);
                expect(native).not.toContain('Skipped depth lore'); expect(native).not.toContain('WRONG_USER_INPUT');
                expect(callback.args[0].chat.filter(row => row.role === 'user')).toEqual([]);
                expect(callback.macroEpoch).toBe(1);
                const macros = (await rpc(owner, 'macro.snapshot', {})).body.result;
                expect(macros.chat.variables.quiet_input).toBe(1); expect(macros.global.variables.quiet_global).toBe('saved');
                callback.args[0].chat.push({ role: 'system', content: 'Prompt-ready addition' });
                expect(calls).toBe(0);
            }
            if (callback.event === 'chat_completion_settings_ready') {
                expect(callback.args[0].max_tokens).toBe(47); expect(calls).toBe(0);
                expect(JSON.stringify(callback)).not.toContain(secret); expect(JSON.stringify(callback)).not.toContain(`${base}/provider`);
                callback.args[0].temperature = 0.29;
            }
            if (callback.kind === 'sourceOutput') {
                expect(callback).toMatchObject({ sourceQuiet: true, text: 'Aria: Provider quiet. unfinished', reasoning: 'Provider reasoning', quietToLoud: true, trimToSentence: true, removeReasoning: false });
                expect(callback).not.toHaveProperty('trimNames'); expect(callback).not.toHaveProperty('schema');
                expect(records()[0].status).not.toBe('done');
                return 'Final quiet.';
            }
            return eventAck(callback);
        });
        expect(seen).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS', 'sourceControls', 'worldinfo_entries_loaded', 'worldinfo_scan_done', 'worldInfoReset', 'world_info_activated', 'chat_completion_prompt_ready', 'generate_after_data', 'chat_completion_settings_ready', 'sourceOutput']);
        expect(result).toMatchObject({ state: 'done', result: 'Final quiet.', observation: { committed: false, drained: true } });
        expect(bodies).toHaveLength(1); expect(bodies[0]).toMatchObject({ stream: false, max_tokens: 47, temperature: 0.29, messages: expect.arrayContaining([{ role: 'system', content: 'Prompt-ready addition' }]) });
        expect(bodies[0]).not.toHaveProperty('n'); expect(authorizations).toEqual([`Bearer ${secret}`]);
        expect(readSettings(directories).oai_settings).toEqual(beforeSettings);
        const savedChat = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        expect(savedChat.slice(1)).toEqual(initial.slice(1)); expect(savedChat[0].chat_metadata.variables.quiet_input).toBe(1);
        const record = await drained(result.observation.requestId);
        expect(record).toMatchObject({ type: 'quiet', text: 'Final quiet.', reasoning: 'Provider reasoning', snapshot: { sourceRawResult: 'Final quiet.' }, committed: false });
        expect(journal(record)).not.toContain(secret);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result); expect(calls).toBe(1);
    }, 10000);

    test.each(['character', 'group'].flatMap(target => ['historical', 'configured'].map(source => [target, source])))('source quiet %s %s bias reaches prompt callbacks and provider once, preserving rows and durable effects', async (target, source) => {
        const group = target === 'group' ? selectedGroup({ headerless: false }) : undefined;
        configureQuietContext({ description: 'Bias field {{getvar::quiet_bias}}' });
        const settings = readSettings(directories);
        settings.power_user.user_prompt_bias = 'Configured {{getvar::quiet_order}}/{{incvar::quiet_bias}}/{{char}}';
        writeSettings(directories, settings);
        const file = group?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const before = group?.rows ?? structuredClone(initial);
        before.push({ name: 'Reader', is_user: true, is_system: false, mes: 'Stored question', extra: { bias: source === 'historical' ? 'Historical {{getvar::quiet_order}}/{{incvar::quiet_bias}}/{{char}}' : '' } });
        writeChat(file, before);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Quiet result' } }] });
        const { owner } = await admitted(undefined, { selection: group?.selection ?? selection }), call = caller(owner);
        const start = invocation({ quietPrompt: '{{setvar::quiet_order::instruction}}Quiet bias instruction', ...(group ? { forceChId: 0 } : {}) }, 'sourceQuiet');
        const expected = `${source === 'historical' ? 'Historical' : 'Configured'} instruction/1/Aria`;
        await call('generation.start', start);
        const result = await drive(call, start, async callback => {
            if (callback.event === 'chat_completion_prompt_ready') {
                expect(callback.args[0].chat).toContainEqual({ role: 'assistant', content: expected });
                expect((await rpc(owner, 'macro.snapshot', {})).body.result.chat.variables).toMatchObject({ quiet_order: 'instruction', quiet_bias: 1 });
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', result: 'Quiet result', observation: { status: 'done', committed: false, drained: true } });
        expect(bodies).toHaveLength(1); expect(bodies[0].messages).toContainEqual({ role: 'assistant', content: expected });
        expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('Bias field 1');
        const saved = readChat(file);
        expect(saved.slice(1)).toEqual(before.slice(1)); expect(saved[0].chat_metadata.variables).toMatchObject({ quiet_order: 'instruction', quiet_bias: 1 });
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result); expect(calls).toBe(1); expect(readChat(file)).toEqual(saved);
    }, 15_000);
    test('source quiet output transport waits for exact finalization, accepts empty cleanup and restores without callbacks or provider replay', async () => {
        configureQuietContext();
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Aria: raw content', reasoning_content: 'Raw reasoning' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ quietPrompt: 'Native quiet', quietToLoud: false, removeReasoning: true, trimToSentence: false }, 'sourceQuiet');
        await call('generation.start', start);
        const finalData = await drive(call, start, undefined, value => value.event === 'generate_after_data');
        const binding = { invocationId: start.invocationId, callbackId: finalData.callbackId };
        expect(service.macroCallback(binding)).toBe(getGeneration(records()[0].requestId, session.handle, directories));
        await acknowledge(call, start.invocationId, finalData);
        expect(() => service.macroCallback(binding)).toThrow();
        const output = await drive(call, start, undefined, value => value.kind === 'sourceOutput');
        expect(output).toMatchObject({ sourceQuiet: true, text: 'Aria: raw content', reasoning: 'Raw reasoning', quietToLoud: false, removeReasoning: true, trimToSentence: false });
        const record = getGeneration(records()[0].requestId, session.handle, directories);
        expect(record).toMatchObject({ workerActive: true, text: 'Aria: raw content', committed: false });
        expect(record.status).not.toBe('done'); expect(record.snapshot?.sourceRawResult).toBeUndefined();
        await expect(acknowledge(call, start.invocationId, output, {})).rejects.toThrow('must return a string');
        await acknowledge(call, start.invocationId, output, '');
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'done', result: '' }); expect(result).not.toHaveProperty('sourceQuietUnblocked');
        expect(await drained(record.requestId)).toMatchObject({ status: 'done', text: '', snapshot: { sourceRawResult: '' }, committed: false });
        service.dispose(); clearGenerations();
        const restored = direct(owner), repeat = (operation, args) => restored.dispatch(operation, args);
        await repeat('generation.start', start);
        expect(await poll(repeat, start.invocationId)).toMatchObject({ state: 'done', result: '', observation: { drained: true, committed: false } });
        expect(calls).toBe(1); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each([['{ "answer": 7 }', false, '{"answer":7}'], ['invalid JSON', false, '{}'], ['invalid JSON', true, 'invalid JSON']])('source quiet schema %s/%s still awaits outer trim/reasoning finalization', async (text, returnInvalid, extracted) => {
        configureQuietContext();
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: text, reasoning_content: 'Not regexed for schema' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ quietPrompt: 'Schema quiet', jsonSchema: { name: 'Answer', value: { type: 'object' }, strict: false, returnInvalid }, trimToSentence: true, removeReasoning: false }, 'sourceQuiet');
        await call('generation.start', start);
        const output = await drive(call, start, undefined, value => value.kind === 'sourceOutput');
        expect(output).toMatchObject({ sourceQuiet: true, schema: true, text: extracted, reasoning: '', trimToSentence: true, removeReasoning: false });
        expect(records()[0].status).not.toBe('done');
        await acknowledge(call, start.invocationId, output, extracted);
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'done', result: extracted });
        expect(bodies[0].response_format).toEqual({ type: 'json_schema', json_schema: { name: 'Answer', schema: { type: 'object' }, strict: false } });
        expect(await drained(result.observation.requestId)).toMatchObject({ text: extracted, snapshot: { sourceRawResult: extracted }, committed: false }); expect(calls).toBe(1);
    });

    test('source quiet macro callbacks save both scopes before admission and during their own running admission without losing native input effects', async () => {
        configureQuietContext();
        let atDispatch;
        providerRoute = (_request, response) => {
            atDispatch = { chat: readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables, global: readSettings(directories).extension_settings.variables.global };
            response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Quiet output' } }] });
        };
        const { owner } = await admitted(), call = caller(owner);
        const start = invocation({ quietPrompt: '{{setvar::native_quiet::saved}}{{setglobalvar::native_global::saved}}Question' }, 'sourceQuiet');
        const phases = [], epochs = [], receipts = [];
        let count = 0, firstBinding;
        await call('generation.start', start);
        const result = await drive(call, start, async callback => {
            if (callback.kind === 'worldInfo' || callback.kind === 'worldInfoReset') return eventAck(callback);
            const phase = callback.event ?? callback.kind, binding = { invocationId: start.invocationId, callbackId: callback.callbackId };
            phases.push(phase); epochs.push(callback.macroEpoch);
            if (phase === 'sourceControls') return undefined;
            const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
            if (phase === 'generation_started') {
                firstBinding = binding; expect(records()).toEqual([]);
                expect((await rpc(owner, 'macro.commit', { scope: 'global', expectedRevision: snapshot.global.revision, variables: { forbidden: true }, generation: { ...binding, callbackId: crypto.randomUUID() } })).body.error?.code).toBe('conflict');
            }
            if (phase === 'GENERATION_AFTER_COMMANDS') expect(records()).toEqual([]);
            if (phase === 'chat_completion_prompt_ready') {
                expect(snapshot.chat.variables).toMatchObject({ native_quiet: 'saved', quietCallbacks: 2 });
                expect(snapshot.global.variables).toMatchObject({ native_global: 'saved', quietCallbacks: 2 });
                expect((await rpc(owner, 'macro.commit', { scope: 'chat', expectedRevision: snapshot.chat.revision, variables: snapshot.chat.variables })).body.error?.code).toBe('conflict');
            }
            if (phase === 'chat_completion_settings_ready') expect((await rpc(owner, 'macro.commit', { scope: 'chat', expectedRevision: snapshot.chat.revision, variables: snapshot.chat.variables, generation: firstBinding })).body.error?.code).toBe('conflict');
            count++;
            for (const scope of ['chat', 'global']) {
                const args = { scope, expectedRevision: snapshot[scope].revision, variables: { ...snapshot[scope].variables, quietCallbacks: count }, generation: binding };
                const requestId = crypto.randomUUID(), committed = await rpc(owner, 'macro.commit', args, requestId);
                expect(committed.body).toMatchObject({ status: 'done', result: { requiresReview: false, variables: { quietCallbacks: count } } });
                if (['generation_started', 'generate_after_data'].includes(phase)) receipts.push({ args, requestId, committed });
            }
            return callback.kind === 'sourceOutput' ? 'Cleaned quiet output' : eventAck(callback);
        });
        expect(phases).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS', 'sourceControls', 'chat_completion_prompt_ready', 'generate_after_data', 'chat_completion_settings_ready', 'sourceOutput']);
        expect(epochs).toEqual([0, 0, 0, 1, 1, 1, 1]);
        expect(result).toMatchObject({ state: 'done', result: 'Cleaned quiet output' });
        expect(atDispatch).toEqual({ chat: { native_quiet: 'saved', quietCallbacks: 5 }, global: { native_global: 'saved', quietCallbacks: 5 } });
        const savedChat = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        expect(savedChat[0].chat_metadata.variables).toEqual({ native_quiet: 'saved', quietCallbacks: 6 });
        expect(savedChat.slice(1)).toEqual(initial.slice(1));
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ native_global: 'saved', quietCallbacks: 6 });
        for (const { args, requestId, committed } of receipts) {
            expect(await rpc(owner, 'macro.commit', args, requestId)).toEqual(committed);
            expect((await rpc(owner, 'macro.commit', { ...args, variables: { late: true } })).body.error?.code).toBe('conflict');
        }
        expect(calls).toBe(1);
    }, 10000);

    test.each(['generation_started', 'GENERATION_AFTER_COMMANDS', 'sourceControls', 'chat_completion_prompt_ready', 'generate_after_data', 'chat_completion_settings_ready', 'sourceOutput'])('source quiet cancellation at %s fences late ACK and macro saves in both scopes', async phase => {
        configureQuietContext();
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Retained quiet output' } }] });
        const { owner } = await admitted(), call = caller(owner), start = invocation({ quietPrompt: 'No late quiet effects' }, 'sourceQuiet');
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => (value.event ?? value.kind) === phase);
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result, binding = { invocationId: start.invocationId, callbackId: callback.callbackId };
        expect((await call('generation.cancel', start)).stopped).toBe(true);
        const result = await drive(call, start);
        expect(result.state).toBe('error'); expect(result).not.toHaveProperty('sourceQuietUnblocked');
        expect((await rpc(owner, 'generation.ack', { ...binding, ok: true, ...(phase === 'sourceOutput' ? { value: 'Late quiet' } : {}) })).body.error?.code).toBe('conflict');
        for (const scope of ['chat', 'global']) expect((await rpc(owner, 'macro.commit', { scope, expectedRevision: snapshot[scope].revision, variables: { forbidden: true }, generation: binding })).body.error?.code).toBe('conflict');
        if (records().length) expect(await drained(records()[0].requestId)).toMatchObject({ status: 'cancelled', committed: false, cancelOutcome: phase === 'sourceOutput' ? 'unknown' : 'cancelled', text: phase === 'sourceOutput' ? 'Retained quiet output' : '' });
        else expect(['generation_started', 'GENERATION_AFTER_COMMANDS']).toContain(phase);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        expect((await rpc(owner, 'macro.snapshot', {})).body.result.global.variables).toEqual({});
        await call('generation.start', start); expect((await poll(call, start.invocationId)).state).toBe('error'); expect(calls).toBe(phase === 'sourceOutput' ? 1 : 0);
    });

    test('source quiet native macro publication serializes before prompt-ready and advances epochs only after successful input and stopping effects', async () => {
        configureQuietContext();
        const settings = readSettings(directories); settings.power_user.custom_stopping_strings = '["{{incglobalvar::quiet_stop}}STOP"]'; writeSettings(directories, settings);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Output' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true });
        let entered, release, publications = 0;
        const publishing = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; }), metadataWrites = [];
        const service = direct(owner, { async withMacroEffects(publish, metadata) {
            if (!publications) { entered(); await gate; }
            publish(); publications++; if (metadata) metadataWrites.push(metadata);
        } });
        const call = (operation, args) => service.dispatch(operation, args), start = invocation({ quietPrompt: '{{setvar::quiet_publication::saved}}Question' }, 'sourceQuiet');
        await call('generation.start', start);
        const resultPromise = drive(call, start, callback => {
            expect(callback.macroEpoch).toBe(publications);
            if (callback.event === 'chat_completion_prompt_ready') expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables.quiet_publication).toBe('saved');
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        void resultPromise.catch(() => {});
        await publishing;
        expect(await poll(call, start.invocationId)).toEqual({ state: 'pending' }); expect(calls).toBe(0);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        release();
        expect(await resultPromise).toMatchObject({ state: 'done', result: 'Output' });
        expect(publications).toBe(2); expect(metadataWrites).toEqual([expect.objectContaining({ variables: { quiet_publication: 'saved' } })]);
        expect(readSettings(directories).extension_settings.variables.global.quiet_stop).toBe(1); expect(bodies[0].stop).toEqual(['1STOP']); expect(calls).toBe(1);
    });

    test('source quiet rejected native publication never advances epochs, emits prompt callbacks or dispatches a provider', async () => {
        configureQuietContext();
        const { owner } = await admitted(undefined, { serviceOnly: true }), publication = jest.fn(async () => { throw new Error('Quiet publication rejected'); });
        const service = direct(owner, { withMacroEffects: publication }), call = (operation, args) => service.dispatch(operation, args), start = invocation({ quietPrompt: '{{setvar::forbidden::yes}}Question' }, 'sourceQuiet');
        const seen = [];
        await call('generation.start', start);
        const result = await drive(call, start, callback => { seen.push(callback.event ?? callback.kind); expect(callback.macroEpoch).toBe(0); return eventAck(callback); });
        expect(result).toMatchObject({ state: 'error', observation: { status: 'error', drained: true } });
        expect(seen).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS', 'sourceControls', 'worldinfo_entries_loaded']); expect(publication).toHaveBeenCalledTimes(1);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result); expect(calls).toBe(0);
    });

    test('source quiet failed output remains unknown and restored observations never repeat cleanup, callbacks or provider work', async () => {
        configureQuietContext();
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Billable quiet output' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner), call = (operation, args) => service.dispatch(operation, args), start = invocation({ quietPrompt: 'Unknown finalization' }, 'sourceQuiet');
        await call('generation.start', start);
        const output = await drive(call, start, undefined, value => value.kind === 'sourceOutput');
        await call('generation.ack', { invocationId: start.invocationId, callbackId: output.callbackId, ok: false, error: 'Quiet cleanup failed' });
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'error', error: { code: 'unknown' }, observation: { status: 'unknown', committed: false, drained: true } });
        expect(await drained(result.observation.requestId)).toMatchObject({ text: 'Billable quiet output', status: 'unknown', committed: false });
        service.dispose(); clearGenerations();
        const restored = direct(owner), repeat = (operation, args) => restored.dispatch(operation, args);
        await repeat('generation.start', start); expect(await poll(repeat, start.invocationId)).toMatchObject({ state: 'error', observation: { status: 'unknown', drained: true } });
        expect(calls).toBe(1); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test('source quiet handled provider failure exposes a one-time unblock marker, never on restored observation or predispatch listener failure', async () => {
        configureQuietContext();
        providerRoute = (_request, response) => response.status(502).json({ error: 'Provider failed' });
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const stopped = invocation({ quietPrompt: 'Listener failure' }, 'sourceQuiet');
        await call('generation.start', stopped);
        const started = await drive(call, stopped, undefined, value => value.event === 'generation_started');
        await call('generation.ack', { invocationId: stopped.invocationId, callbackId: started.callbackId, ok: false, error: 'Started listener failed' });
        const early = await drive(call, stopped); expect(early.state).toBe('error'); expect(early).not.toHaveProperty('sourceQuietUnblocked'); expect(calls).toBe(0);
        const start = invocation({ quietPrompt: 'Handled provider error' }, 'sourceQuiet');
        await call('generation.start', start);
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'error', sourceQuietUnblocked: true, observation: { status: 'error', committed: false, drained: true } });
        service.dispose(); clearGenerations();
        const restored = direct(owner), repeat = (operation, args) => restored.dispatch(operation, args);
        await repeat('generation.start', start);
        const observed = await poll(repeat, start.invocationId); expect(observed.state).toBe('error'); expect(observed).not.toHaveProperty('sourceQuietUnblocked'); expect(calls).toBe(1);
    });

    test.each([{ quietPrompt: 'Wrong API', api: 'openai' }, { responseLength: 0 }, { responseLength: Number.MAX_SAFE_INTEGER + 1 }])('source quiet rejects malformed configuration before effects %#', async config => {
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner), call = (operation, args) => service.dispatch(operation, args), start = invocation(config, 'sourceQuiet');
        await call('generation.start', start);
        expect(await drive(call, start)).toMatchObject({ state: 'error' }); expect(calls).toBe(0); expect(records()).toEqual([]);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test('source quiet preadmission callbacks cannot borrow an unrelated running chat admission for local macro saves', async () => {
        configureQuietContext();
        providerRoute = (_request, response) => { response.type('text/event-stream').write(token('In progress')); };
        const { owner } = await admitted(), call = caller(owner);
        sourceBrowser(owner);
        const active = await ordinary('Keep this chat busy');
        await eventually(() => calls === 1);
        const start = invocation({ quietPrompt: 'Preadmission fence' }, 'sourceQuiet');
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => value.event === 'generation_started');
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
        expect((await rpc(owner, 'macro.commit', { scope: 'chat', expectedRevision: snapshot.chat.revision, variables: { forbidden: true }, generation: { invocationId: start.invocationId, callbackId: callback.callbackId } })).body.error?.code).toBe('conflict');
        await call('generation.cancel', start);
        expect((await request(`/generations/${active.body.requestId}/cancel`, 'POST')).status).toBe(202);
        await drained(active.body.requestId);
        expect((await drive(call, start)).state).toBe('error');
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial); expect(calls).toBe(1);
    });

    test('source quiet captures its private one-shot provider connection before an awaited settings-ready callback', async () => {
        configureQuietContext();
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Original accepted provider' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner), call = (operation, args) => service.dispatch(operation, args), start = invocation({ quietPrompt: 'Private snapshot', responseLength: 49 }, 'sourceQuiet');
        await call('generation.start', start);
        const settingsReady = await drive(call, start, undefined, value => value.event === 'chat_completion_settings_ready');
        expect(calls).toBe(0); expect(settingsReady.args[0].max_tokens).toBe(49);
        const changed = readSettings(directories); changed.oai_settings.custom_url = `${base}/must-not-dispatch`; writeSettings(directories, changed);
        const { SECRET_KEYS, writeSecret } = await import('../dist/src/endpoints/secrets.js');
        writeSecret({ root }, SECRET_KEYS.CUSTOM, 'later-private-key');
        expect(JSON.stringify(settingsReady)).not.toContain(secret); expect(JSON.stringify(settingsReady)).not.toContain('/provider/v1');
        await acknowledge(call, start.invocationId, settingsReady);
        const result = await drive(call, start, callback => callback.kind === 'sourceOutput' ? callback.text : eventAck(callback));
        expect(result).toMatchObject({ state: 'done', result: 'Original accepted provider' });
        expect(calls).toBe(1); expect(authorizations).toEqual([`Bearer ${secret}`]); expect(bodies[0]).toMatchObject({ stream: false, max_tokens: 49 });
        expect(readSettings(directories).oai_settings.openai_max_tokens).toBe(111);
        expect(journal(await drained(result.observation.requestId))).not.toContain(secret);
    });

    test.each(['character', 'group'].flatMap(target => [
        ['media', { media: [{ type: 'image', url: 'private-image.png' }] }],
        ['missing image type', { media: [{ url: 'private-image.png' }] }],
        ['image', { image: 'private-image.png' }],
        ['image_swipes', { image_swipes: ['private-image.png'] }],
        ['audio', { media: [{ type: 'audio', url: 'private-audio.wav' }] }],
    ].map(([field, extra]) => [target, field, extra])))('source quiet rejects consumed stored %s %s before native macro publication', async (target, _field, extra) => {
        configureQuietContext();
        const settings = readSettings(directories); settings.oai_settings.media_inlining = true; writeSettings(directories, settings);
        const group = target === 'group' ? selectedGroup() : undefined;
        const file = group?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const rows = group?.rows ?? structuredClone(initial);
        rows.find(row => row.mes).extra = extra;
        writeChat(file, rows);
        const before = fs.readFileSync(file, 'utf8');
        const { owner } = await admitted(undefined, { serviceOnly: true, selection: group?.selection ?? selection }), publication = jest.fn(async publish => publish());
        const service = direct(owner, { selection: group?.selection ?? selection, withMacroEffects: publication }), call = (operation, args) => service.dispatch(operation, args), start = invocation({ quietPrompt: '{{setvar::forbidden::yes}}Question' }, 'sourceQuiet');
        await call('generation.start', start);
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'error', observation: { status: 'error', committed: false, drained: true } });
        expect(publication).not.toHaveBeenCalled(); expect(calls).toBe(0);
        expect(fs.readFileSync(file, 'utf8')).toBe(before);
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(calls).toBe(0); expect(fs.readFileSync(file, 'utf8')).toBe(before);
    });
    test.each(['character', 'group'].flatMap(target => [
        ['disabled media', false, { media: [{ type: 'image', url: 'https://media.invalid/not-fetched.png' }, { type: 'audio', url: 'private.wav' }] }],
        ['disabled legacy image', false, { image: 'private.png', image_swipes: ['private.png'], video: 'private.mp4' }],
        ['unsupported video', true, { media: [{ type: 'video', url: 'private.mp4' }] }],
        ['unsupported legacy video', true, { video: 'private.mp4' }],
        ['non-media legacy audio', true, { audio: { url: 'private.wav' } }],
        ['unselected gallery image', true, { media: [{ type: 'video', url: 'private.mp4' }, { type: 'image', url: 'private.png' }], media_display: 'gallery', media_index: 0 }],
        ['missing URL', true, { media: [{ type: 'image' }, { type: 'audio', url: '' }] }],
    ].map(([reason, enabled, extra]) => [target, reason, enabled, extra])))('source quiet ignores stored %s %s and dispatches its text exactly once', async (target, _reason, enabled, extra) => {
        configureQuietContext();
        const settings = readSettings(directories); settings.oai_settings.media_inlining = enabled; writeSettings(directories, settings);
        const group = target === 'group' ? selectedGroup() : undefined, file = group?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const rows = group?.rows ?? structuredClone(initial); rows.find(row => row.mes).extra = extra; writeChat(file, rows);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Text with ignored media' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true, selection: group?.selection ?? selection });
        const service = direct(owner, { selection: group?.selection ?? selection }), call = (operation, args) => service.dispatch(operation, args), start = invocation({ quietPrompt: '{{setvar::ignored_media::yes}}Question' }, 'sourceQuiet');
        await call('generation.start', start);
        const result = await drive(call, start, callback => callback.kind === 'sourceOutput' ? callback.text : eventAck(callback));
        expect(result).toMatchObject({ state: 'done', result: 'Text with ignored media', observation: { committed: false, drained: true } });
        expect(calls).toBe(1); expect(bodies[0].messages.every(message => typeof message.content === 'string')).toBe(true);
        expect(bodies[0].messages.some(message => message.content.includes(rows.find(row => row.mes).mes))).toBe(true);
        const saved = readChat(file); expect(saved.find(row => row.mes).extra).toEqual(extra); expect(saved[0].chat_metadata.variables.ignored_media).toBe('yes');
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toEqual(result); expect(calls).toBe(1);
    });
    test.each(['character', 'group'].flatMap(target => [
        ['disabled', { media_inlining: false }, 'Question', 'https://media.invalid/not-fetched.png'],
        ['empty image', { media_inlining: true }, 'Question', ''],
        ['false image', { media_inlining: true }, 'Question', false],
        ['zero image', { media_inlining: true }, 'Question', 0],
        ['empty expanded prompt', { media_inlining: true }, '{{setvar::image_ignored::yes}}', 'https://media.invalid/not-fetched.png'],
    ].map(([reason, settings, quietPrompt, quietImage]) => [target, reason, settings, quietPrompt, quietImage])))('source quiet ignores %s image when %s and retains one text dispatch', async (target, _reason, imageSettings, quietPrompt, quietImage) => {
        configureQuietContext(); const group = target === 'group' ? selectedGroup() : undefined;
        const settings = readSettings(directories); Object.assign(settings.oai_settings, imageSettings); writeSettings(directories, settings);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Text result' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true, selection: group?.selection ?? selection });
        const service = direct(owner, { selection: group?.selection ?? selection }), call = (operation, args) => service.dispatch(operation, args), start = invocation({ quietPrompt, quietImage }, 'sourceQuiet');
        await call('generation.start', start);
        expect(await drive(call, start, callback => callback.kind === 'sourceOutput' ? callback.text : eventAck(callback))).toMatchObject({ state: 'done', result: 'Text result', observation: { status: 'done', committed: false, drained: true } });
        expect(calls).toBe(1); expect(bodies[0].messages.every(message => typeof message.content === 'string')).toBe(true);
        if (quietPrompt.includes('setvar')) expect(readChat(group?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables.image_ignored).toBe('yes');
        await call('generation.start', start); expect(await poll(call, start.invocationId)).toMatchObject({ state: 'done', result: 'Text result' }); expect(calls).toBe(1);
    });
    test.each(['character', 'group'].flatMap(target => ['url', 'malformed'].map(format => [target, format])))('source quiet rejects consumed %s quietImage (%s) before native prompt macro publication', async (target, format) => {
        configureQuietContext(); const group = target === 'group' ? selectedGroup() : undefined;
        const settings = readSettings(directories); settings.oai_settings.media_inlining = true; writeSettings(directories, settings);
        const { owner } = await admitted(undefined, { serviceOnly: true, selection: group?.selection ?? selection });
        const quietImage = format === 'malformed' ? 'data:image/png;base64,AAAA' : 'https://media.invalid/not-fetched.png';
        const publication = jest.fn(async publish => publish()), service = direct(owner, { selection: group?.selection ?? selection, withMacroEffects: publication }), call = (operation, args) => service.dispatch(operation, args), start = invocation({ quietPrompt: '{{setvar::forbidden::yes}}Ignored', quietImage }, 'sourceQuiet');
        await call('generation.start', start);
        expect(await drive(call, start)).toMatchObject({ state: 'error', observation: { committed: false, drained: true } });
        expect(publication).not.toHaveBeenCalled(); expect(calls).toBe(0);
    });
    test.each(['character', 'group'].flatMap(target => ['active', 'named', 'raw', 'raw single', 'active single', 'named single'].map(mode => [target, mode])))('Helper image arrays and singles cross the actual %s %s HTTP bridge once and restore observation only', async (target, mode) => {
        const settings = configureQuietContext(), group = target === 'group' ? selectedGroup() : undefined;
        settings.oai_settings.media_inlining = mode === 'active single' || mode === 'named single'; writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Array image preset.json'), JSON.stringify({ ...settings.oai_settings, prompts: settings.oai_settings.prompt_order[0].order.map(({ identifier }) => settings.oai_settings.prompts.find(prompt => prompt.identifier === identifier) ?? { identifier, role: 'system', marker: true }) }));
        const image = pngImageURL;
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Observed array image' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true, selection: group?.selection ?? selection }), service = direct(owner, { selection: group?.selection ?? selection }), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ user_input: 'Inspect array', image: mode.endsWith('single') ? image : [image], ...(mode.startsWith('named') ? { preset_name: 'Array image preset' } : {}) }, mode.startsWith('raw') ? 'generateRaw' : 'generate');
        await call('generation.start', start);
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') callback.args[0].messages.push({ role: 'user', content: 'After array images' });
            return eventAck(callback);
        });
        expect(result.error).toBeUndefined();
        expect(result).toMatchObject({ state: 'done', result: 'Observed array image', observation: { committed: false, drained: true } });
        expect(calls).toBe(1);
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: [{ type: 'text', text: 'Inspect array' }, { type: 'image_url', image_url: { url: image, detail: mode.endsWith('single') ? 'auto' : 'low' } }] });
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: 'After array images' });
        expect(readChat(group?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(group?.rows ?? initial);
        service.dispose(); clearGenerations();
        const restored = direct(owner, { selection: group?.selection ?? selection }); await restored.dispatch('generation.start', start);
        expect(await restored.dispatch('generation.poll', { invocationId: start.invocationId })).toMatchObject({ state: 'done', result: 'Observed array image' }); expect(calls).toBe(1);
    });
    test.each(['character', 'group'].flatMap(target => ['quiet data', 'quiet file', 'quiet saved image', 'history gallery', 'history saved image', 'legacy swipes'].map(mode => [target, mode])))('source quiet dispatches bounded %s %s image bytes once and restores observation only', async (target, mode) => {
        configureQuietContext(); const group = target === 'group' ? selectedGroup() : undefined;
        const settings = readSettings(directories); Object.assign(settings.oai_settings, { media_inlining: true, inline_image_quality: 'low' }); writeSettings(directories, settings);
        const bytes = pngImageBytes, image = pngImageURL;
        fs.writeFileSync(path.join(directories.files, 'quiet-image.png'), bytes);
        const savedImage = path.join(directories.userImages, 'Aria', 'quiet image.png');
        fs.mkdirSync(path.dirname(savedImage), { recursive: true }); fs.writeFileSync(savedImage, bytes);
        const imageUrl = mode.includes('saved image') ? 'user/images/Aria/quiet%20image.png' : '/user/files/quiet-image.png';
        const file = group?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl'), rows = group?.rows ?? structuredClone(initial);
        if (mode.startsWith('history')) rows.find(row => row.mes).extra = { media: [{ type: 'image', url: 'https://ignored.invalid/not-read.png' }, { type: 'image', url: imageUrl }], media_display: 'gallery', media_index: 1 };
        if (mode === 'legacy swipes') rows.find(row => row.mes).extra = { image: image, image_swipes: ['https://ignored.invalid/not-read.png', image] };
        writeChat(file, rows);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Observed image' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true, selection: group?.selection ?? selection }), service = direct(owner, { selection: group?.selection ?? selection }), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ quietPrompt: '{{setvar::image_seen::yes}}Inspect image', ...(mode.startsWith('quiet') ? { quietImage: mode === 'quiet data' ? image : imageUrl } : {}) }, 'sourceQuiet');
        await call('generation.start', start);
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_prompt_ready') {
                expect(callback.args[0].chat.flatMap(row => Array.isArray(row.content) ? row.content : []).filter(part => part.type === 'image_url')).toEqual([{ type: 'image_url', image_url: { url: image, detail: 'low' } }]);
            }
            if (callback.event === 'chat_completion_settings_ready') callback.args[0].messages.push({ role: 'user', content: 'Image settings callback retained' });
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', result: 'Observed image', observation: { committed: false, drained: true } });
        expect(calls).toBe(1);
        expect(bodies[0].messages.flatMap(row => Array.isArray(row.content) ? row.content : []).filter(part => part.type === 'image_url')).toEqual([{ type: 'image_url', image_url: { url: image, detail: 'low' } }]);
        expect(bodies[0].messages).toContainEqual({ role: 'user', content: 'Image settings callback retained' });
        const saved = readChat(file); expect(saved.filter(row => !row.chat_metadata)).toEqual(rows.filter(row => !row.chat_metadata)); expect(saved[0].chat_metadata.variables.image_seen).toBe('yes');
        expect(fs.readFileSync(path.join(directories.files, 'quiet-image.png'))).toEqual(bytes);
        expect(fs.readFileSync(savedImage)).toEqual(bytes);
        service.dispose(); clearGenerations();
        const restored = direct(owner, { selection: group?.selection ?? selection }); await restored.dispatch('generation.start', start);
        expect(await restored.dispatch('generation.poll', { invocationId: start.invocationId })).toMatchObject({ state: 'done', result: 'Observed image' }); expect(calls).toBe(1);
    });
    test.each(['generate', 'generateRaw', 'sourceRawData', 'sourceRaw', 'sourceQuiet'].flatMap(method => ['openai', 'azure_openai', 'openrouter'].map(source => [method, source])))('%s exposes Source o1 message roles before the exact browser ACK (%s)', async (method, source) => {
        configureQuietContext();
        if (source === 'openrouter') jest.replaceProperty(PROVIDER_PROFILES.openrouter, 'baseUrl', `${base}/provider/v1`);
        const model = source === 'openrouter' ? 'openai/o1-mini' : 'o1-mini', settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: source, openai_model: model, azure_openai_model: model, openrouter_model: model, reverse_proxy: `${base}/provider/v1`, proxy_password: secret, azure_base_url: base, azure_deployment_name: 'helper-deployment', azure_api_version: '2025-01-01-preview' });
        writeSettings(directories, settings);
        providerRoute = (_req, res) => res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true }), saved = readSettings(directories), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const messages = [{ role: 'system', content: 'Source o1 rules' }, { role: 'user', content: 'Question' }];
        const config = method === 'sourceQuiet' ? { quietPrompt: 'Question' } : method.startsWith('sourceRaw') ? { messages, stoppingStrings: [] } : { user_input: 'Question', should_stream: false, ...(method === 'generateRaw' ? { ordered_prompts: messages } : {}) };
        const start = invocation(config, method); await call('generation.start', start);
        let seen = 0;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_prompt_ready') callback.args[0].chat.push({ role: 'system', content: 'Source o1 appended' });
            if (callback.event === 'chat_completion_settings_ready') {
                seen++; expect(callback.args[0].messages.some(row => row.role === 'system')).toBe(false);
                callback.args[0].model = source === 'openrouter' ? 'openai/gpt-4' : 'gpt-4';
                callback.args[0].messages.push({ role: 'system', content: 'Late callback rules' });
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', observation: { committed: false, drained: true } });
        expect(bodies[0].messages).toContainEqual({ role: 'system', content: 'Late callback rules' });
        expect(bodies[0].messages.some(row => row.role === 'user' && (row.content === 'Source o1 rules' || row.content === 'Source o1 appended' || row.content === 'Native main'))).toBe(true);
        expect(seen).toBe(1); expect(calls).toBe(1); expect(readSettings(directories)).toEqual(saved); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each(['generate', 'generateRaw'].flatMap(method => ['openai', 'azure_openai', 'openrouter'].flatMap(source => ['active', 'override', 'late', 'callback'].map(mode => [method, source, mode]))))('%s keeps Source o1 stream decisions across browser model overrides and ACK (%s %s)', async (method, source, mode) => {
        configureQuietContext();
        if (source === 'openrouter') jest.replaceProperty(PROVIDER_PROFILES.openrouter, 'baseUrl', `${base}/provider/v1`);
        const settings = readSettings(directories), model = mode === 'late' ? 'gpt-4' : 'o1';
        Object.assign(settings.oai_settings, { chat_completion_source: source, openai_model: model, azure_openai_model: model, openrouter_model: model, reverse_proxy: `${base}/provider/v1`, proxy_password: secret, azure_base_url: base, azure_deployment_name: 'helper-deployment', azure_api_version: '2025-01-01-preview' });
        writeSettings(directories, settings);
        providerRoute = (req, res) => req.body.stream ? res.type('text/event-stream').end(token('Reply') + terminal) : res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true }), saved = readSettings(directories), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const messages = [{ role: 'user', content: 'Question' }], config = { user_input: 'Question', should_stream: true,
            ...(method === 'generateRaw' ? { ordered_prompts: messages } : {}), ...(mode === 'override' || mode === 'late' ? { custom_api: { source, model: mode === 'late' ? 'o1' : 'gpt-4' } } : {}) };
        const start = invocation(config, method); await call('generation.start', start);
        let seen = 0;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_settings_ready') {
                seen++; expect(callback.args[0].stream).toBe(mode === 'late');
                expect(callback.args[0].model).toBe(mode === 'override' ? 'gpt-4' : 'o1');
                if (mode === 'callback') callback.args[0].stream = true;
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        if (mode === 'callback') {
            expect(result).toMatchObject({ state: 'error', error: { code: 'validation', message: expect.stringContaining('Completion settings cannot change admitted provider or tool authority.') }, observation: { committed: false, drained: true } });
            expect(await call('generation.poll', { invocationId: start.invocationId })).toEqual(result);
            expect(calls).toBe(0);
        } else {
            expect(result).toMatchObject({ state: 'done', result: 'Reply', observation: { committed: false, drained: true } });
            expect(bodies[0].stream).toBe(source !== 'openai' && mode === 'late');
            expect(calls).toBe(1);
        }
        expect(seen).toBe(1); expect(readSettings(directories)).toEqual(saved); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test.each([false, true])('source quiet filters DeepSeek Vision role images before settings ACK but rejects reintroduction (%s)', async lateImage => {
        configureQuietContext(); const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: 'deepseek', deepseek_model: 'deepseek-v4-flash-vision-exp', reverse_proxy: `${base}/provider/v1`, proxy_password: secret });
        writeSettings(directories, settings);
        providerRoute = (_req, res) => res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Vision reply' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner), call = (operation, args) => service.dispatch(operation, args), start = invocation({ quietPrompt: 'Inspect image', quietImage: pngImageURL }, 'sourceQuiet');
        const admittedSettings = readSettings(directories);
        const image = { type: 'image_url', image_url: { url: pngImageURL } };
        await call('generation.start', start);
        let sawSettings = false;
        const result = await drive(call, start, callback => {
            if (callback.event === 'chat_completion_prompt_ready') callback.args[0].chat.push(
                { role: 'system', content: [{ type: 'text', text: 'System retained' }, image] },
                { role: 'assistant', content: [image] }, { role: 'system', content: [] },
                { role: 'user', content: [{ type: 'text', text: 'User retained' }, image] },
                { role: 'assistant', content: [{ type: 'text', text: 'Assistant retained' }, image] });
            if (callback.event === 'chat_completion_settings_ready') {
                sawSettings = true;
                const rows = callback.args[0].messages;
                expect(rows.filter(row => Array.isArray(row.content) && row.content.some(part => part.type === 'image_url'))).toEqual([expect.objectContaining({ role: 'user' })]);
                for (const text of ['System retained', 'Assistant retained']) expect(JSON.stringify(rows)).toContain(text);
                if (lateImage) rows.push({ role: 'assistant', content: [image] });
            }
            return callback.kind === 'sourceOutput' ? callback.text : eventAck(callback);
        });
        expect(sawSettings).toBe(true);
        expect(result).toMatchObject(lateImage ? { state: 'error', observation: { committed: false } } : { state: 'done', result: 'Vision reply', observation: { committed: false } });
        if (lateImage) expect(await drained(result.observation.requestId)).toMatchObject({ providerDispatched: false, committed: false });
        expect(calls).toBe(lateImage ? 0 : 1); expect(readSettings(directories)).toEqual(admittedSettings);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).filter(row => !row.chat_metadata)).toEqual(initial.filter(row => !row.chat_metadata));
    });

    test.each(['openai', 'claude', 'makersuite', 'vertexai', 'xai', 'azure_openai'])('source quiet carries image bytes through the actual %s request conversion', async source => {
        configureQuietContext(); const settings = readSettings(directories);
        Object.assign(settings.oai_settings, {
            chat_completion_source: source, media_inlining: true, inline_image_quality: 'low', reverse_proxy: `${base}/provider/v1`, proxy_password: secret,
            openai_model: 'gpt-4o', claude_model: 'claude-sonnet-4-6', google_model: 'gemini-2.5-flash', vertexai_model: 'gemini-2.5-flash', xai_model: 'grok-4', azure_openai_model: 'gpt-4o',
            azure_base_url: base, azure_deployment_name: 'quiet', azure_api_version: '2025-01-01-preview',
        }); writeSettings(directories, settings);
        const data = pngImageData, image = pngImageURL;
        const google = source === 'makersuite' || source === 'vertexai';
        providerRoute = (_request, response) => response.json(source === 'claude' ? { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Saw image' }], stop_reason: 'end_turn', usage: {} } : google ? { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Saw image' }] }, finishReason: 'STOP' }] } : { choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Saw image' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner), call = (operation, args) => service.dispatch(operation, args), start = invocation({ quietPrompt: 'Inspect native image', quietImage: image }, 'sourceQuiet');
        await call('generation.start', start);
        expect(await drive(call, start, callback => callback.kind === 'sourceOutput' ? callback.text : eventAck(callback))).toMatchObject({ state: 'done', result: 'Saw image' });
        expect(calls).toBe(1);
        const parts = google ? bodies[0].contents.flatMap(row => row.parts) : bodies[0].messages.flatMap(row => Array.isArray(row.content) ? row.content : []);
        expect(parts).toContainEqual(google ? { inlineData: { mimeType: 'image/png', data } } : source === 'claude' ? { type: 'image', source: { type: 'base64', media_type: 'image/png', data } } : { type: 'image_url', image_url: { url: image, detail: 'low' } });
        expect(journal(await drained(records()[0].requestId))).not.toContain(secret);
    });
    test.each(['character', 'group'])('raw single image %s cancellation fences the prepared settings callback and provider dispatch', async target => {
        configureQuietContext(); const group = target === 'group' ? selectedGroup() : undefined;
        const selected = group?.selection ?? selection;
        const { owner } = await admitted(undefined, { selection: selected }), call = caller(owner), start = invocation({ user_input: 'Cancelled single image', image: pngImageURL, ordered_prompts: ['user_input'] }, 'generateRaw');
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => value.event === 'chat_completion_settings_ready');
        expect(callback.error).toBeUndefined();
        expect(callback).toMatchObject({ state: 'callback', event: 'chat_completion_settings_ready' });
        expect(callback.args[0].messages.flatMap(row => Array.isArray(row.content) ? row.content : [])).toContainEqual({ type: 'image_url', image_url: { url: pngImageURL, detail: 'auto' } });
        expect((await request(`/generations/${(group ? group.records() : records())[0].requestId}/cancel`, 'POST')).status).toBe(202);
        expect(await drive(call, start)).toMatchObject({ state: 'error', observation: { status: 'cancelled', drained: true } });
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true, value: eventAck(callback) })).body.error?.code).toBe('conflict');
        expect(calls).toBe(0); expect(readChat(group?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(group?.rows ?? initial);
    });
    test('source quiet cancellation after image preparation cannot dispatch or accept a late image prompt acknowledgement', async () => {
        configureQuietContext(); const settings = readSettings(directories); settings.oai_settings.media_inlining = true; writeSettings(directories, settings);
        const quietImage = pngImageURL;
        const { owner } = await admitted(), call = caller(owner), start = invocation({ quietPrompt: 'Cancelled image', quietImage }, 'sourceQuiet');
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => value.event === 'chat_completion_prompt_ready');
        expect(callback.error).toBeUndefined();
        expect(callback).toMatchObject({ state: 'callback', event: 'chat_completion_prompt_ready' });
        expect((await request(`/generations/${records()[0].requestId}/cancel`, 'POST')).status).toBe(202);
        expect(await drive(call, start)).toMatchObject({ state: 'error', observation: { status: 'cancelled', drained: true } });
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true, value: eventAck(callback) })).body.error?.code).toBe('conflict');
        expect(calls).toBe(0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });
    test.each(['quietImage', 'provider', 'sourceOutput', 'group_wrapper_started', 'group_member_drafted', 'group_wrapper_finished'])('source quiet group finalizes once after %s failure and never repeats its finished callback on restore', async phase => {
        const group = selectedGroup(); configureQuietContext();
        if (phase === 'quietImage') { const settings = readSettings(directories); settings.oai_settings.media_inlining = true; writeSettings(directories, settings); }
        providerRoute = (_request, response) => phase === 'provider' ? response.status(502).json({ error: 'Provider failure' }) : response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Retained output' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true, selection: group.selection });
        const service = direct(owner, { selection: group.selection }), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ quietPrompt: 'Group error lifecycle', ...(phase === 'quietImage' ? { quietImage: 'Unsupported image' } : {}) }, 'sourceQuiet'), events = [];
        const dispatched = ['provider', 'sourceOutput', 'group_wrapper_finished'].includes(phase);
        await call('generation.start', start);
        if (!['quietImage', 'provider'].includes(phase)) {
            const failed = await drive(call, start, value => { events.push(value.event ?? value.kind); return value.kind === 'sourceOutput' ? value.text : eventAck(value); }, value => value.kind === phase || value.event === phase);
            events.push(failed.event ?? failed.kind);
            await call('generation.ack', { invocationId: start.invocationId, callbackId: failed.callbackId, ok: false, error: 'Source callback failed' });
        }
        const result = await drive(call, start, value => { events.push(value.event ?? value.kind); return value.kind === 'sourceOutput' ? value.text : eventAck(value); });
        expect(result.state).toBe('error'); expect(events.at(-1)).toBe('group_wrapper_finished');
        expect(events.filter(event => event === 'group_wrapper_finished')).toHaveLength(1);
        const record = await drained(result.observation.requestId);
        expect(record.committed).toBe(false); expect(record.providerDispatched).toBe(dispatched);
        if (phase === 'sourceOutput') expect(record).toMatchObject({ status: 'unknown', text: 'Retained output' });
        service.dispose(); clearGenerations();
        const restored = direct(owner, { selection: group.selection });
        await restored.dispatch('generation.start', start);
        expect(await restored.dispatch('generation.poll', { invocationId: start.invocationId })).toMatchObject({ state: 'error', observation: { requestId: result.observation.requestId } });
        expect(calls).toBe(dispatched ? 1 : 0);
        expect(readChat(group.file).filter(row => !row.chat_metadata)).toEqual(group.rows);
    });
    test.each(['character', 'group'].flatMap(target => ['inline', 'legacy', 'disk'].map(mode => [target, mode])))('source quiet includes %s %s text attachments in the real provider request without modifying stored rows', async (target, mode) => {
        configureQuietContext(); const group = target === 'group' ? selectedGroup() : undefined;
        const file = group?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl'), rows = group?.rows ?? structuredClone(initial), message = rows.find(row => row.mes);
        fs.writeFileSync(path.join(directories.files, 'quiet.txt'), 'Loose file for {{char}}');
        message.mes = 'Unsliced message';
        message.extra = { fileLength: 9999, ...(mode === 'legacy' ? { file: { url: '/user/files/quiet.txt' } } : { files: [mode === 'inline' ? { text: 'Current file for {{char}}', url: 'https://foreign.invalid/ignored.txt' } : { url: '/user/files/quiet.txt' }], file: { text: 'Legacy for {{char}}' } }) };
        writeChat(file, rows); const before = fs.readFileSync(file, 'utf8');
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Quiet attachment response' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true, selection: group?.selection ?? selection }), service = direct(owner, { selection: group?.selection ?? selection }), call = (operation, args) => service.dispatch(operation, args), start = invocation({ quietPrompt: 'Question' }, 'sourceQuiet');
        await call('generation.start', start);
        expect(await drive(call, start, callback => callback.kind === 'sourceOutput' ? callback.text : eventAck(callback))).toMatchObject({ state: 'done', result: 'Quiet attachment response', observation: { committed: false, drained: true } });
        const prefix = mode === 'legacy' ? 'Loose file for Aria\n\n' : `${mode === 'inline' ? 'Current' : 'Loose'} file for Aria\n\nLegacy for Aria\n\n`;
        expect(bodies[0].messages).toContainEqual(expect.objectContaining({ content: `${group ? 'Aria: ' : ''}${prefix}Unsliced message` }));
        expect(calls).toBe(1); expect(fs.readFileSync(file, 'utf8')).toBe(before); expect(fs.readFileSync(path.join(directories.files, 'quiet.txt'), 'utf8')).toBe('Loose file for {{char}}');
        await call('generation.start', start); expect((await poll(call, start.invocationId)).state).toBe('done'); expect(calls).toBe(1);
    });
    test.each(['character', 'group'].flatMap(target => ['missing', 'unsafe', 'malformed', 'binary'].map(failure => [target, failure])))('source quiet rejects %s %s file history without prompt effects or dispatch', async (target, failure) => {
        configureQuietContext(); const group = target === 'group' ? selectedGroup() : undefined;
        const file = group?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl'), rows = group?.rows ?? structuredClone(initial);
        if (failure === 'binary') fs.writeFileSync(path.join(directories.files, 'binary.txt'), Buffer.from([0xff, 0]));
        rows.find(row => row.mes).extra = { files: failure === 'malformed' ? 'invalid' : [{ url: failure === 'unsafe' ? '/user/files/../private.txt' : `/user/files/${failure}.txt` }] };
        writeChat(file, rows); const before = fs.readFileSync(file, 'utf8');
        const { owner } = await admitted(undefined, { serviceOnly: true, selection: group?.selection ?? selection }), publication = jest.fn(async publish => publish()), service = direct(owner, { selection: group?.selection ?? selection, withMacroEffects: publication }), call = (operation, args) => service.dispatch(operation, args), start = invocation({ quietPrompt: '{{setvar::forbidden::yes}}Question' }, 'sourceQuiet');
        await call('generation.start', start);
        expect(await drive(call, start)).toMatchObject({ state: 'error', observation: { status: 'error', committed: false, drained: true } });
        expect(publication).not.toHaveBeenCalled(); expect(calls).toBe(0); expect(fs.readFileSync(file, 'utf8')).toBe(before);
    });

    test.each(['character', 'group'])('source quiet accepts empty %s attachment collections without modifying transcript rows', async target => {
        configureQuietContext();
        const group = target === 'group' ? selectedGroup() : undefined;
        const file = group?.file ?? path.join(directories.chats, 'Aria', 'Chat.jsonl');
        const rows = group?.rows ?? structuredClone(initial);
        rows.find(row => row.mes).extra = { file: null, files: [], media: [], image_swipes: [] };
        rows.push({ name: 'System', is_system: true, mes: 'Ignored system assets', extra: { image: '/user/images/unavailable.png', file: { url: '/user/files/unavailable.txt' } } });
        writeChat(file, rows);
        const before = fs.readFileSync(file, 'utf8');
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Quiet with no attachments' } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true, selection: group?.selection ?? selection });
        const service = direct(owner, { selection: group?.selection ?? selection }), call = (operation, args) => service.dispatch(operation, args), start = invocation({ quietPrompt: 'Question without attachments' }, 'sourceQuiet');
        await call('generation.start', start);
        expect(await drive(call, start, callback => callback.kind === 'sourceOutput' ? callback.text : eventAck(callback))).toMatchObject({ state: 'done', result: 'Quiet with no attachments', observation: { committed: false, drained: true } });
        expect(calls).toBe(1);
        expect(bodies[0].messages).toContainEqual(expect.objectContaining({ content: `${group ? 'Aria: ' : ''}${rows.find(row => row.mes).mes}` }));
        expect(fs.readFileSync(file, 'utf8')).toBe(before);
    });

    test('source quiet rejects an invalid group selection before provider dispatch', async () => {
        const { owner } = await admitted(undefined, { serviceOnly: true });
        const group = direct(owner, { selection: { groupId: 'Group', chatId: 'GroupChat' } }), groupCall = (operation, args) => group.dispatch(operation, args), groupStart = invocation({}, 'sourceQuiet');
        await groupCall('generation.start', groupStart);
        expect(await drive(groupCall, groupStart)).toMatchObject({ state: 'error', error: { message: expect.stringContaining('Group not found') } });
        expect(calls).toBe(0);
    });

    test.each([
        [false, { reasoning_content: 'Hidden reasoning', reasoning: 'Hidden fallback' }, ''],
        [true, { reasoning_content: 'Preferred reasoning', reasoning: 'Not the source fallback' }, 'Preferred reasoning'],
        [true, { reasoning: 'Source fallback' }, 'Source fallback'],
        [true, {}, ''],
    ])('source quiet passes only source-visible custom reasoning (show_thoughts=%s, fields=%j)', async (showThoughts, fields, expected) => {
        configureQuietContext();
        const settings = readSettings(directories); settings.oai_settings.show_thoughts = showThoughts; writeSettings(directories, settings);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', reasoning: 'Not a source message field', message: { content: 'Quiet reply', ...fields } }] });
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner), call = (operation, args) => service.dispatch(operation, args), start = invocation({ quietPrompt: 'Source reasoning boundary' }, 'sourceQuiet');
        await call('generation.start', start);
        const output = await drive(call, start, undefined, value => value.kind === 'sourceOutput');
        expect(output.reasoning).toBe(expected);
        await call('generation.ack', { invocationId: start.invocationId, callbackId: output.callbackId, ok: true, value: output.text });
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'done', result: 'Quiet reply' });
        expect(await drained(result.observation.requestId)).toMatchObject({ reasoning: fields.reasoning_content ?? fields.reasoning ?? '', committed: false }); expect(calls).toBe(1);
    });

    test.each(['openai', 'custom', 'claude', 'makersuite', 'vertexai', 'deepseek', 'xai', 'azure_openai'].flatMap(source => [true, false].map(showThoughts => [source, showThoughts])))('source quiet extracts source-visible %s reasoning from the actual envelope (show_thoughts=%s)', async (source, showThoughts) => {
        configureQuietContext();
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, {
            chat_completion_source: source, show_thoughts: showThoughts, reverse_proxy: `${base}/provider/v1`, proxy_password: secret,
            openai_model: 'gpt-4', claude_model: 'claude-sonnet-4-6', google_model: 'gemini-2.5-flash', vertexai_model: 'gemini-2.5-flash',
            deepseek_model: 'deepseek-chat', xai_model: 'grok-3', azure_openai_model: 'gpt-4',
            azure_base_url: base, azure_deployment_name: 'quiet', azure_api_version: '2025-01-01-preview',
        });
        writeSettings(directories, settings);
        const google = source === 'makersuite' || source === 'vertexai';
        const envelope = source === 'claude'
            ? { type: 'message', role: 'assistant', content: [{ type: 'thinking', thinking: 'First thought' }, { type: 'text', text: 'Quiet reply' }, { type: 'thinking', thinking: 'Second thought' }], stop_reason: 'end_turn', usage: {} }
            : google ? { candidates: [{ index: 0, content: { role: 'model', parts: [{ thought: true, text: 'First thought' }, { text: 'Quiet reply' }, { thought: true, text: 'Second thought' }] }, finishReason: 'STOP' }] }
                : { choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Quiet reply', reasoning_content: 'Preferred thought', reasoning: 'Fallback thought' } }] };
        const expected = !showThoughts || source === 'openai' || source === 'azure_openai' ? '' : google || source === 'claude' ? 'First thought\n\nSecond thought' : 'Preferred thought';
        providerRoute = (_request, response) => response.json(envelope);
        const before = fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'), 'utf8');
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner), call = (operation, args) => service.dispatch(operation, args), start = invocation({ quietPrompt: 'Source family reasoning boundary' }, 'sourceQuiet');
        await call('generation.start', start);
        const output = await drive(call, start, undefined, value => value.kind === 'sourceOutput');
        expect(output).toMatchObject({ text: 'Quiet reply', reasoning: expected });
        await acknowledge(call, start.invocationId, output, output.text);
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'done', result: 'Quiet reply', observation: { committed: false, drained: true } });
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(calls).toBe(1);
        expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'), 'utf8')).toBe(before);
        expect(journal(await drained(result.observation.requestId))).not.toContain(secret);
    });

    test.each(['chat_completion_prompt_ready', 'chat_completion_settings_ready', 'sourceOutput'])('canonical HTTP cancellation drains suspended quiet %s without accepting late ACK or save', async phase => {
        configureQuietContext();
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Canonical quiet output' } }] });
        const { owner } = await admitted(), call = caller(owner), start = invocation({ quietPrompt: 'Canonical quiet cancel' }, 'sourceQuiet');
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => (value.event ?? value.kind) === phase), snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
        const record = records()[0], binding = { invocationId: start.invocationId, callbackId: callback.callbackId };
        expect((await request(`/generations/${record.requestId}/cancel`, 'POST')).status).toBe(202);
        expect(await drive(call, start)).toMatchObject({ state: 'error', observation: { status: 'cancelled', drained: true } });
        expect((await rpc(owner, 'generation.ack', { ...binding, ok: true, ...(phase === 'sourceOutput' ? { value: 'Forbidden finalization' } : {}) })).body.error?.code).toBe('conflict');
        for (const scope of ['chat', 'global']) expect((await rpc(owner, 'macro.commit', { scope, expectedRevision: snapshot[scope].revision, variables: { forbidden: true }, generation: binding })).body.error?.code).toBe('conflict');
        expect(await drained(record.requestId)).toMatchObject({ status: 'cancelled', committed: false, cancelOutcome: phase === 'sourceOutput' ? 'unknown' : 'cancelled' });
        expect(calls).toBe(phase === 'sourceOutput' ? 1 : 0); expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test('source raw data retains the actual one-shot envelope, prompt edits and observation-only restored result', async () => {
        const envelope = { id: 'real-provider-envelope', model: 'reported-model', vendor_extra: { keep: [true, 9], api_key: secret, quoted: secret }, usage: { prompt_tokens: 3, completion_tokens: 5 }, choices: [{ index: 0, finish_reason: 'stop', logprobs: { retained: true }, message: { role: 'assistant', content: 'Aria: raw response', reasoning_content: 'Plan', opaque: { exact: true } } }] };
        providerRoute = (_request, response) => response.json(envelope);
        const settings = readSettings(directories); settings.oai_settings.n = 7; settings.oai_settings.stream_openai = true; settings.power_user = { ...settings.power_user, request_token_probabilities: true }; writeSettings(directories, settings);
        const before = fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        const { owner } = await admitted(), service = direct(owner);
        const call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ messages: [{ role: 'system', content: 'Literal {{incvar::never}}' }, { role: 'user', content: 'Question', name: 'Actual caller', opaque: { kept: true } }], stoppingStrings: ['END'], responseLength: 47 }, 'sourceRawData');
        const events = [];
        await call('generation.start', start);
        const result = await drive(call, start, callback => {
            events.push(callback.event);
            if (callback.event === 'chat_completion_prompt_ready') { expect(callback.args[0].dryRun).toBe(false); callback.args[0].chat.push({ role: 'assistant', content: 'Ready callback' }); }
            if (callback.event === 'chat_completion_settings_ready') callback.args[0].temperature = 0.31;
            return eventAck(callback);
        });
        const expected = { ...envelope, vendor_extra: { keep: [true, 9], api_key: '[redacted]', quoted: '[redacted]' } };
        expect(result).toMatchObject({ state: 'done', result: expected, observation: { status: 'done', committed: false } });
        expect(events).toEqual(['chat_completion_prompt_ready', 'chat_completion_settings_ready']);
        expect(bodies).toHaveLength(1); expect(bodies[0]).toMatchObject({ messages: [...start.config.messages, { role: 'assistant', content: 'Ready callback' }], stream: false, max_tokens: 47, temperature: 0.31, stop: ['END'], logprobs: true, top_logprobs: 5 });
        expect(bodies[0]).not.toHaveProperty('n'); expect(authorizations).toEqual([`Bearer ${secret}`]);
        const record = await drained(result.observation.requestId);
        expect(record).toMatchObject({ text: 'Aria: raw response', reasoning: 'Plan', usage: { promptTokens: 3, completionTokens: 5 }, snapshot: { sourceRawResult: expected } });
        expect(journal(record)).not.toContain(secret); expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(before);
        service.dispose(); clearGenerations();
        const restored = direct(owner), repeat = (operation, args) => restored.dispatch(operation, args);
        await repeat('generation.start', start);
        expect(await poll(repeat, start.invocationId)).toMatchObject({ state: 'done', result: expected, observation: { committed: false, drained: true } });
        expect(calls).toBe(1);
    });

    test.each(['claude', 'makersuite', 'vertexai'].flatMap(source => ['sourceRawData', 'sourceRaw', 'sourceQuiet'].flatMap(method => [false, true, ...(source === 'claude' ? ['thinking-only'] : [])].map(edge => [source, method, edge]))))('source proxy %s/%s preserves response envelope and text boundaries (edge=%s)', async (source, method, edge) => {
        configureQuietContext();
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: source, reverse_proxy: `${base}/provider/v1`, proxy_password: secret, claude_model: 'claude-sonnet-4-6', google_model: 'gemini-2.5-flash', vertexai_model: 'gemini-2.5-flash' });
        writeSettings(directories, settings);
        const content = source === 'claude'
            ? edge === 'thinking-only' ? [{ type: 'thinking', thinking: 'Only hidden text' }] : [...(edge ? [{ type: 'thinking', thinking: 'Before visible text' }] : []), { type: 'text', text: 'First' }, { type: 'text', text: 'Last' }]
            : { role: 'model', parts: [{ text: 'First' }, { thought: true, text: 'Hidden' }, { text: 'Last' }] };
        const envelope = source === 'claude' ? { type: 'message', role: 'assistant', content, stop_reason: 'end_turn' }
            : { candidates: [{ index: edge ? 1 : 0, content, finishReason: 'STOP' }, ...(edge ? [{ index: 0, content: { role: 'model', parts: [{ text: 'Native primary' }] }, finishReason: 'STOP' }] : [])] };
        const text = edge === 'thinking-only' ? '' : 'First\n\nLast';
        const proxyText = source === 'claude' ? edge ? '' : 'First' : text;
        const expected = method === 'sourceRawData' ? { choices: [{ message: { content: proxyText } }], ...(source === 'claude' ? { content } : { responseContent: content }) } : text;
        providerRoute = (_request, response) => response.json(envelope);
        const before = fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation(method === 'sourceQuiet' ? { quietPrompt: 'Source projection' } : { messages: [{ role: 'user', content: 'Source projection' }], stoppingStrings: [] }, method);
        await call('generation.start', start);
        const result = await drive(call, start, callback => {
            if (callback.kind === 'sourceOutput') { expect(callback.text).toBe(text); return callback.text; }
            return eventAck(callback);
        });
        if (method === 'sourceRaw' && !text) {
            expect(result).toMatchObject({ state: 'error', observation: { status: 'unknown', committed: false, drained: true } });
            expect(await drained(result.observation.requestId)).toMatchObject({ text: '' });
        } else expect(result).toMatchObject({ state: 'done', result: expected, observation: { committed: false, drained: true } });
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(calls).toBe(1);
        expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(before);
        expect(journal(await drained(result.observation.requestId))).not.toContain(secret);
    });

    test.each(['claude', 'makersuite', 'vertexai'].flatMap(source => ['sourceRawData', 'sourceRaw', 'sourceQuiet'].flatMap(method => [false, true].map(returnInvalid => [source, method, returnInvalid]))))('source proxy schema %s/%s uses source extraction before cleanup (returnInvalid=%s)', async (source, method, returnInvalid) => {
        configureQuietContext();
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, { chat_completion_source: source, reverse_proxy: `${base}/provider/v1`, proxy_password: secret, claude_model: 'claude-sonnet-4-6', google_model: 'gemini-2.5-flash', vertexai_model: 'gemini-2.5-flash' });
        writeSettings(directories, settings);
        const envelope = source === 'claude'
            ? { type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'schema-tool', name: 'Answer', input: { answer: 7 } }], stop_reason: 'tool_use' }
            : { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '1' }, { text: '2' }] }, finishReason: 'STOP' }] };
        providerRoute = (_request, response) => response.json(envelope);
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ ...(method === 'sourceQuiet' ? { quietPrompt: 'Source schema' } : { messages: [{ role: 'user', content: 'Source schema' }], stoppingStrings: [] }), jsonSchema: { name: 'Answer', value: { type: 'object' }, returnInvalid } }, method);
        const expected = source === 'claude' ? '{"answer":7}' : returnInvalid ? '1\n\n2' : '{}';
        await call('generation.start', start);
        const result = await drive(call, start, callback => {
            if (callback.kind === 'sourceOutput') { expect(callback.schema).toBe(true); expect(callback.text).toBe(expected); return callback.text; }
            return eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', result: expected, observation: { committed: false, drained: true } });
        expect(calls).toBe(1);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test('source raw cleanup is acknowledged before terminal publication and recovered without executing it again', async () => {
        providerRoute = (_request, response) => response.json({ id: 'cleaned', choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Aria: provider text' } }] });
        const { owner } = await admitted(), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ messages: [{ role: 'user', content: 'No history' }], stoppingStrings: [], trimNames: false }, 'sourceRaw');
        await call('generation.start', start);
        const output = await drive(call, start, undefined, value => value.kind === 'sourceOutput');
        expect(output).toMatchObject({ kind: 'sourceOutput', text: 'Aria: provider text', trimNames: false });
        const record = getGeneration(records()[0].requestId, session.handle, directories);
        expect(record.status).not.toBe('done'); expect(record.text).toBe('Aria: provider text');
        await expect(call('generation.ack', { invocationId: start.invocationId, callbackId: output.callbackId, ok: true, value: { not: 'a string' } })).rejects.toThrow('must return a string');
        await acknowledge(call, start.invocationId, output, 'Cleaned actual output');
        expect(await drive(call, start)).toMatchObject({ state: 'done', result: 'Cleaned actual output' });
        expect(await drained(record.requestId)).toMatchObject({ status: 'done', text: 'Cleaned actual output', committed: false, snapshot: { sourceRawResult: 'Cleaned actual output' } });
        await acknowledge(call, start.invocationId, output, 'Cleaned actual output');
        service.dispose(); const restored = direct(owner), repeat = (operation, args) => restored.dispatch(operation, args);
        await repeat('generation.start', start); expect(await poll(repeat, start.invocationId)).toMatchObject({ state: 'done', result: 'Cleaned actual output' }); expect(calls).toBe(1);
    });

    test('source raw callback macro effects retain CAS, owner approval and observation-only receipts', async () => {
        let atDispatch;
        providerRoute = (_request, response) => {
            atDispatch = { local: readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables, global: readSettings(directories).extension_settings.variables.global };
            response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Provider output' } }] });
        };
        const { owner } = await admitted(), call = caller(owner);
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
        const start = invocation({ messages: [{ role: 'user', content: 'Callback effects' }], stoppingStrings: [] }, 'sourceRaw');
        await call('generation.start', start);
        const revisions = { chat: snapshot.chat.revision, global: snapshot.global.revision }, saved = [];
        let count = 0;
        const result = await drive(call, start, async callback => {
            expect(callback.macroEpoch).toBe(0);
            count++;
            for (const scope of ['chat', 'global']) {
                const args = { scope, expectedRevision: revisions[scope], variables: { callbackCount: count } };
                if (scope === 'chat') expect((await rpc(owner, 'macro.commit', args)).body.error?.code).toBe('conflict');
                const requestId = crypto.randomUUID(), bound = { ...args, generation: { invocationId: start.invocationId, callbackId: callback.callbackId } };
                const committed = await rpc(owner, 'macro.commit', bound, requestId);
                expect(committed.body).toMatchObject({ status: 'done', result: { variables: { callbackCount: count }, requiresReview: false } });
                expect((await rpc(owner, 'macro.commit', bound)).body.error?.code).toBe('conflict');
                revisions[scope] = committed.body.result.revision;
                saved.push({ bound, requestId, committed });
            }
            return callback.kind === 'sourceOutput' ? 'Cleaned output' : eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', result: 'Cleaned output' });
        expect(count).toBe(3); expect(calls).toBe(1);
        expect(atDispatch).toEqual({ local: { callbackCount: 2 }, global: { callbackCount: 2 } });
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual([{ chat_metadata: { variables: { callbackCount: 3 } } }, ...initial.slice(1)]);
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ callbackCount: 3 });
        for (const { bound, requestId, committed } of saved) {
            expect(await rpc(owner, 'macro.commit', bound, requestId)).toEqual(committed);
            expect((await rpc(owner, 'macro.commit', { ...bound, expectedRevision: revisions[bound.scope], variables: { late: true } })).body.error?.code).toBe('conflict');
        }
    }, 10000);

    test.each(['prompt', 'settings', 'output'])('source raw %s callback rejects forged and cancelled macro writes in both scopes', async phase => {
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Retained raw' } }] });
        const { owner } = await admitted(), call = caller(owner);
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
        const start = invocation({ messages: [{ role: 'user', content: 'No late effects' }], stoppingStrings: [] }, 'sourceRaw');
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => phase === 'output' ? value.kind === 'sourceOutput' : value.event === (phase === 'prompt' ? 'chat_completion_prompt_ready' : 'chat_completion_settings_ready'));
        for (const scope of ['chat', 'global']) {
            const args = { scope, expectedRevision: snapshot[scope].revision, variables: { forbidden: true }, generation: { invocationId: start.invocationId, callbackId: crypto.randomUUID() } };
            expect((await rpc(owner, 'macro.commit', args)).body.error?.code).toBe('conflict');
            expect((await rpc(owner, 'macro.commit', { ...args, generation: { invocationId: crypto.randomUUID(), callbackId: callback.callbackId } })).body.error?.code).toBe('not_found');
        }
        expect((await call('generation.cancel', start)).stopped).toBe(true);
        await drained(records()[0].requestId);
        for (const scope of ['chat', 'global']) {
            const args = { scope, expectedRevision: snapshot[scope].revision, variables: { forbidden: true }, generation: { invocationId: start.invocationId, callbackId: callback.callbackId } };
            expect((await rpc(owner, 'macro.commit', args)).body.error?.code).toBe('conflict');
        }
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        expect((await rpc(owner, 'macro.snapshot', {})).body.result.global.variables).toEqual({});
        expect(calls).toBe(phase === 'output' ? 1 : 0);
    });

    test('named preset ordered and double in-chat substitutions persist once and preserve later live callback state', async () => {
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl');
        writeChat(file, [{ chat_metadata: { variables: { named_template: '{{incvar::named_second}}:{{getvar::named_effect}}:{{getvar::named_requested}}' } } }, ...initial.slice(1)]);
        configureQuietContext({ description: 'prepared={{getvar::named_effect}}/{{getvar::named_second}}/{{getvar::named_requested}}' });
        const settings = readSettings(directories);
        settings.oai_settings.custom_include_body = 'named_route: "{{getvar::named_effect}}/{{getglobalvar::named_global}}"\ncallback_copy: "{{getvar::callback_local}}/{{getglobalvar::callback_global}}"';
        writeSettings(directories, settings);
        const preset_name = configureNamedMacroPreset({
            jailbreak: 'seen={{getvar::named_effect}};requested={{getvar::named_requested}};global={{getglobalvar::named_global}}',
            // Source partitions ordered content before these and then sorts by depth/order.
            inChat: [
                { identifier: 'late', injection_order: 20, content: 'SECOND_SEEN={{getvar::named_second}}' },
                { identifier: 'early', injection_order: 10, content: '{{getvar::named_template}}' },
            ],
        });
        const { owner } = await admitted(), call = caller(owner), start = invocation({ preset_name, user_input: 'Question' });
        const phases = [];
        await call('generation.start', start);
        const result = await drive(call, start, async callback => {
            const phase = callback.event ?? callback.kind;
            phases.push(phase);
            if (phase === 'js_generation_requested' || phase === 'js_generation_started') {
                const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
                const binding = { invocationId: start.invocationId, callbackId: callback.callbackId };
                const updates = phase === 'js_generation_requested'
                    ? { chat: { named_requested: 'ready' }, global: { requested_global: 'ready' } }
                    : { chat: { named_effect: 'callback', callback_local: 'new' }, global: { named_global: 'callback', callback_global: 'new' } };
                for (const scope of ['chat', 'global']) {
                    const committed = await rpc(owner, 'macro.commit', { scope, expectedRevision: snapshot[scope].revision, variables: { ...snapshot[scope].variables, ...updates[scope] }, generation: binding });
                    expect(committed.body).toMatchObject({ status: 'done', result: { requiresReview: false } });
                }
            }
            if (phase === 'lifecycle') {
                expect(callback.macroEpoch).toBe(1);
                const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
                expect(snapshot.chat.variables).toMatchObject({ named_effect: 'ok', named_count: 1, named_second: 1, named_requested: 'ready' });
                expect(snapshot.global.variables).toMatchObject({ named_global: 'initial', named_count: 1, requested_global: 'ready' });
                expect(records()).toEqual([]);
                await call('generation.start', start);
                expect(await poll(call, start.invocationId)).toEqual(callback);
                expect(await poll(call, start.invocationId)).toEqual(callback);
            }
            return eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', result: 'Reply', observation: { committed: false, drained: true } });
        expect(phases).toEqual(expect.arrayContaining(['js_generation_requested', 'lifecycle', 'js_generation_started', 'chat_completion_settings_ready']));
        expect(calls).toBe(1);
        const prompt = bodies[0].messages.map(message => message.content).join('\n');
        for (const text of ['FIRST', 'seen=ok;requested=ready;global=initial', '1:ok:ready', 'SECOND_SEEN=1', 'prepared=ok/1/ready']) expect(prompt).toContain(text);
        expect(bodies[0]).toMatchObject({ named_route: 'callback/callback', callback_copy: 'new/new' });
        expect(readChat(file).slice(1)).toEqual(initial.slice(1));
        const variables = readChat(file)[0].chat_metadata.variables, globals = readSettings(directories).extension_settings.variables.global;
        expect(variables).toMatchObject({ named_effect: 'callback', named_count: 1, named_second: 1, named_requested: 'ready', callback_local: 'new' });
        expect(globals).toMatchObject({ named_global: 'callback', named_count: 1, requested_global: 'ready', callback_global: 'new' });
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result);
        const restored = direct(owner), observe = (operation, args) => restored.dispatch(operation, args);
        await observe('generation.start', start);
        expect(await poll(observe, start.invocationId)).toMatchObject({ state: 'done', result: 'Reply' });
        expect(calls).toBe(1);
        expect(readChat(file)[0].chat_metadata.variables).toEqual(variables);
        expect(readSettings(directories).extension_settings.variables.global).toEqual(globals);
    });

    test.each(['cancel', 'owner'])('named preset %s fences suspended conversion publication without replay', async stopped => {
        const preset_name = configureNamedMacroPreset();
        const { owner } = await admitted(undefined, { serviceOnly: true });
        let entered, release, finished, publications = 0;
        const publishing = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
        const publicationFinished = new Promise(resolve => { finished = resolve; });
        const service = direct(owner, { async withMacroEffects(publish) {
            publications++;
            entered();
            await gate;
            try { publish(); } finally { finished(); }
        } });
        const call = (operation, args) => service.dispatch(operation, args), start = invocation({ preset_name });
        await call('generation.start', start);
        const requested = await drive(call, start, undefined, value => value.event === 'js_generation_requested');
        await acknowledge(call, start.invocationId, requested);
        try {
            await publishing;
            expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
            expect(records()).toEqual([]);
            if (stopped === 'cancel') expect(await call('generation.cancel', start)).toMatchObject({ stopped: true });
            else stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
        } finally { release(); }
        await publicationFinished;
        if (stopped === 'cancel') {
            const result = await drive(call, start);
            expect(result.state).toBe('error');
            await call('generation.start', start);
            expect(await poll(call, start.invocationId)).toEqual(result);
        } else await expect(call('generation.poll', { invocationId: start.invocationId })).rejects.toThrow();
        expect(publications).toBe(1);
        expect(calls).toBe(0);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        expect(readSettings(directories).extension_settings.variables?.global?.named_count).toBeUndefined();
    });

    test.each(['chat', 'global'])('named preset publication rejects newer %s variables rather than overwriting them', async scope => {
        const preset_name = configureNamedMacroPreset();
        const { owner } = await admitted(undefined, { serviceOnly: true });
        let entered, release, publications = 0;
        const publishing = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
        const service = direct(owner, { async withMacroEffects(publish) { publications++; entered(); await gate; publish(); } });
        const call = (operation, args) => service.dispatch(operation, args), start = invocation({ preset_name });
        await call('generation.start', start);
        const requested = await drive(call, start, undefined, value => value.event === 'js_generation_requested');
        await acknowledge(call, start.invocationId, requested);
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl');
        try {
            await publishing;
            if (scope === 'chat') writeChat(file, [{ chat_metadata: { variables: { newer: 'retained' } } }, ...initial.slice(1)]);
            else {
                const settings = readSettings(directories);
                settings.extension_settings.variables = { global: { newer: 'retained' } };
                writeSettings(directories, settings);
            }
        } finally { release(); }
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'error', error: { code: 'conflict', retryable: false } });
        expect(calls).toBe(0); expect(records()).toEqual([]);
        expect(readChat(file)[0].chat_metadata.variables ?? {}).toEqual(scope === 'chat' ? { newer: 'retained' } : {});
        expect(readSettings(directories).extension_settings.variables?.global ?? {}).toEqual(scope === 'global' ? { newer: 'retained' } : {});
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(publications).toBe(1);
    });

    test('named preset conversion failure preserves earlier successful source substitutions without re-evaluation', async () => {
        const preset_name = configureNamedMacroPreset({ jailbreak: '{{setvar::failed_expansion::discarded}}{{space::1048577}}' });
        const { owner } = await admitted(), call = caller(owner), start = invocation({ preset_name });
        const phases = [];
        await call('generation.start', start);
        const result = await drive(call, start, callback => { phases.push(callback.event ?? callback.kind); return eventAck(callback); });
        expect(result).toMatchObject({ state: 'error', error: { code: 'validation', retryable: false } });
        expect(phases).toEqual(['js_generation_requested']);
        expect(calls).toBe(0); expect(records()).toEqual([]);
        const variables = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables;
        expect(variables).toEqual({ named_effect: 'ok', named_count: 1 });
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ named_global: 'initial', named_count: 1 });
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables).toEqual(variables);
    });

    test.each(['complete', 'cancel', 'global drift'])('World Info callback variable replacements preserve native ordering after %s', async outcome => {
        configureQuietContext();
        const settings = readSettings(directories);
        settings.world_info_settings = { world_info: { globalSelect: ['Variables'] }, world_info_depth: 4, world_info_recursive: false, world_info_budget: 100 };
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.worlds, 'Variables.json'), JSON.stringify({ entries: {
            1: { uid: 1, constant: true, content: 'callback={{getvar::same}}/{{getglobalvar::same}} keep={{getvar::keep}}/{{getglobalvar::keep}} deleted={{getvar::drop}}/{{getglobalvar::drop}}{{setvar::same::later}}{{setglobalvar::same::later}}', position: 0, order: 1 },
        } }));
        fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(pngImageBytes, JSON.stringify({ name: 'Aria', description: 'Native character' })));
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Reply' } }] });
        const { owner } = await admitted(), call = caller(owner);
        const macros = ['same', 'keep', 'drop'].map(key => `{{setvar::${key}::native}}{{setglobalvar::${key}::native}}`).join('');
        const start = invocation({ user_input: `${macros}Question`, should_stream: false });
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => value.kind === 'worldInfo' && value.event === 'worldinfo_entries_loaded');
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
        for (const scope of ['chat', 'global']) {
            expect(snapshot[scope].variables).toMatchObject({ same: 'native', keep: 'native', drop: 'native' });
            const variables = { ...snapshot[scope].variables, same: 'callback' };
            delete variables.drop;
            expect((await rpc(owner, 'macro.commit', { scope, expectedRevision: snapshot[scope].revision, variables,
                generation: { invocationId: start.invocationId, callbackId: callback.callbackId } })).body).toMatchObject({ status: 'done', result: { requiresReview: false } });
        }
        if (outcome === 'cancel') expect((await call('generation.cancel', start)).stopped).toBe(true);
        else {
            if (outcome === 'global drift') {
                const changed = readSettings(directories);
                changed.extension_settings.variables.global.externalWinner = true;
                writeSettings(directories, changed);
            }
            await acknowledge(call, start.invocationId, callback);
        }
        let result;
        if (outcome === 'global drift') {
            await eventually(() => records()[0]?.drained === true);
            expect(await rpc(owner, 'generation.poll', { invocationId: start.invocationId })).toMatchObject({ status: 409, body: { error: { code: 'conflict' } } });
            expect(records()[0]).toMatchObject({ status: 'cancelled', committed: false, drained: true });
        } else {
            result = await drive(call, start);
            expect(result.state).toBe(outcome === 'complete' ? 'done' : 'error');
        }
        for (const variables of [readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables, readSettings(directories).extension_settings.variables.global]) {
            expect(variables).toMatchObject({ same: outcome === 'complete' ? 'later' : 'callback', keep: 'native' });
            expect(variables).not.toHaveProperty('drop');
        }
        if (outcome === 'complete') {
            expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('callback=callback/callback keep=native/native deleted=/');
            expect(result.result).toBe('Reply');
        } else expect(calls).toBe(0);
        if (outcome === 'global drift') expect(readSettings(directories).extension_settings.variables.global.externalWinner).toBe(true);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).slice(1)).toEqual(initial.slice(1));
    }, 15000);

    test.each(['generate', 'generateRaw'])('%s callback macro effects span preparation, streaming and successful completion without replay', async method => {
        const settings = readSettings(directories);
        settings.extension_settings.regex = [{ id: 'output-macros', scriptName: 'Output macro publication', findRegex: '/Reply/g', replaceString: '{{setglobalvar::native_output::saved}}Reply', placement: [2], markdownOnly: false, promptOnly: false }];
        writeSettings(directories, settings);
        // Repeated callback CAS/plan checks need real card bytes, not a multi-megabyte portrait.
        fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(pngImageBytes, JSON.stringify({ name: 'Aria', description: 'Guide' })));
        const { owner } = await admitted(), call = caller(owner);
        const start = invocation({ user_input: '{{setvar::native_input::saved}}Question', should_stream: true, injects: [{ content: 'Filtered context', filter: { __nativeGenerationFilter: crypto.randomUUID() } }], ...(method === 'generateRaw' ? { ordered_prompts: [{ role: 'user', content: '{{setvar::native_input::saved}}Raw question' }] } : {}) }, method);
        const phases = [], receipts = [];
        let activeEpoch, frameEpoch, completionEpoch, lastBinding, count = 0;
        await call('generation.start', start);
        const result = await drive(call, start, async callback => {
            const phase = callback.event ?? callback.kind;
            phases.push(phase);
            const binding = { invocationId: start.invocationId, callbackId: callback.callbackId };
            const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
            if (callback.kind === 'lifecycle') {
                expect(callback.macroEpoch).toBe(0);
                for (const scope of ['chat', 'global']) expect((await rpc(owner, 'macro.commit', { scope, expectedRevision: snapshot[scope].revision, variables: { forbidden: true }, generation: binding })).body.error?.code).toBe('conflict');
                return eventAck(callback);
            }
            if (phase === 'js_generation_requested' || phase === 'filter') expect(callback.macroEpoch).toBe(0);
            if (phase === 'js_generation_started') {
                activeEpoch = callback.macroEpoch;
                expect(activeEpoch).toBeGreaterThan(0);
                expect(snapshot.chat.variables.native_input).toBe('saved');
            }
            if (phase === 'chat_completion_settings_ready') expect(callback.macroEpoch).toBe(activeEpoch);
            if (phase === 'js_stream_token_received_fully') frameEpoch = callback.macroEpoch;
            if (/^js_(stream_token_received_incrementally|reasoning_token_received_)/.test(phase)) expect(callback.macroEpoch).toBe(frameEpoch);
            if (phase === 'js_generation_before_end' || phase === 'js_generation_ended') {
                expect(callback.macroEpoch).toBeGreaterThan(activeEpoch);
                expect(snapshot.global.variables.native_output).toBe('saved');
                expect(records()[0]).toMatchObject({ status: 'done', drained: true, committed: false });
                if (phase === 'js_generation_before_end') completionEpoch = callback.macroEpoch;
                else expect(callback.macroEpoch).toBe(completionEpoch);
            }
            if (count) {
                expect(snapshot.chat.variables.callbackCount).toBe(count);
                expect(snapshot.global.variables.callbackCount).toBe(count);
            }
            count++;
            for (const scope of ['chat', 'global']) {
                const args = { scope, expectedRevision: snapshot[scope].revision, variables: { ...snapshot[scope].variables, callbackCount: count }, generation: binding };
                if (phase === 'js_generation_requested' || phase === 'js_generation_before_end') {
                    expect((await rpc(owner, 'macro.commit', { ...args, generation: { ...binding, callbackId: crypto.randomUUID() } })).body.error?.code).toBe('conflict');
                }
                if (lastBinding && ['filter', 'chat_completion_settings_ready', 'js_generation_ended'].includes(phase)) expect((await rpc(owner, 'macro.commit', { ...args, generation: lastBinding })).body.error?.code).toBe('conflict');
                const requestId = crypto.randomUUID(), committed = await rpc(owner, 'macro.commit', args, requestId);
                expect(committed.body).toMatchObject({ status: 'done', result: { variables: { callbackCount: count }, requiresReview: false } });
                if (phase === 'js_generation_requested') {
                    expect((await rpc(owner, 'macro.commit', args)).body.error?.code).toBe('conflict');
                    receipts.push({ args, requestId, committed });
                }
            }
            if (['js_generation_requested', 'js_stream_token_received_fully', 'js_generation_ended'].includes(phase)) expect(await poll(call, start.invocationId)).toEqual(callback);
            lastBinding = binding;
            return eventAck(callback);
        });
        expect(result).toMatchObject({ state: 'done', result: 'Reply', observation: { status: 'done', drained: true, committed: false } });
        expect(phases).toEqual(expect.arrayContaining(['js_generation_requested', 'lifecycle', ...(method === 'generate' ? ['filter'] : []), 'js_generation_started', 'chat_completion_settings_ready', 'js_stream_token_received_fully', 'js_stream_token_received_incrementally', 'js_reasoning_token_received_fully', 'js_reasoning_token_received_incrementally', 'js_generation_before_end', 'js_generation_ended']));
        expect(phases.includes('filter')).toBe(method === 'generate');
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).slice(1)).toEqual(initial.slice(1));
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables).toMatchObject({ native_input: 'saved', callbackCount: count });
        expect(readSettings(directories).extension_settings.variables.global).toMatchObject({ native_output: 'saved', callbackCount: count });
        for (const { args, requestId, committed } of receipts) {
            expect(await rpc(owner, 'macro.commit', args, requestId)).toEqual(committed);
            expect((await rpc(owner, 'macro.commit', { ...args, generation: lastBinding })).body.error?.code).toBe('conflict');
        }
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(calls).toBe(1);
    }, 15000);

    test.each(['js_generation_requested', 'filter', 'GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data', 'js_stream_token_received_fully', 'js_generation_before_end'])('Helper %s callback cancellation fences macro writes in both scopes', async phase => {
        const { owner } = await admitted(), call = caller(owner);
        const start = invocation({ should_stream: true, injects: [{ content: 'Context', filter: { __nativeGenerationFilter: crypto.randomUUID() } }] });
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => (value.event ?? value.kind) === phase);
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
        const binding = { invocationId: start.invocationId, callbackId: callback.callbackId };
        expect((await call('generation.cancel', start)).stopped).toBe(true);
        const result = await drive(call, start);
        expect(result.state).toBe('error');
        for (const scope of ['chat', 'global']) expect((await rpc(owner, 'macro.commit', { scope, expectedRevision: snapshot[scope].revision, variables: { forbidden: true }, generation: binding })).body.error?.code).toBe('conflict');
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).slice(1)).toEqual(initial.slice(1));
        expect((await rpc(owner, 'macro.snapshot', {})).body.result.global.variables).not.toHaveProperty('forbidden');
        await call('generation.start', start);
        expect(calls).toBe(['js_generation_requested', 'filter', 'GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data'].includes(phase) ? 0 : 1);
    }, 15000);

    test('native publication advances callback epochs only after serialized input, metadata and output effects succeed', async () => {
        const settings = readSettings(directories);
        settings.extension_settings.regex = [{ id: 'native-epoch', scriptName: 'Native output epoch', findRegex: '/Reply/g', replaceString: '{{setglobalvar::epoch_output::saved}}Reply', placement: [2], markdownOnly: false, promptOnly: false }];
        writeSettings(directories, settings);
        const { owner } = await admitted(undefined, { serviceOnly: true });
        let entered, release, publications = 0;
        const publishing = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; }), metadataWrites = [];
        const service = direct(owner, { async withMacroEffects(publish, metadata) {
            if (!publications) { entered(); await gate; }
            publish();
            if (metadata) metadataWrites.push(metadata);
            publications++;
        } });
        const call = (operation, args) => service.dispatch(operation, args), start = invocation({ user_input: '{{setvar::epoch_input::saved}}Question', should_stream: true });
        await call('generation.start', start);
        const lifecycle = await drive(call, start, callback => { expect(callback.macroEpoch).toBe(0); return eventAck(callback); }, value => value.kind === 'lifecycle');
        expect(lifecycle.macroEpoch).toBe(0);
        await acknowledge(call, start.invocationId, lifecycle);
        const resultPromise = drive(call, start, callback => {
            expect(callback.macroEpoch).toBe(publications);
            if (callback.event === 'js_generation_started') expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables.epoch_input).toBe('saved');
            if (callback.event === 'js_generation_before_end') expect(readSettings(directories).extension_settings.variables.global.epoch_output).toBe('saved');
            return eventAck(callback);
        });
        void resultPromise.catch(() => {});
        await publishing;
        expect(await poll(call, start.invocationId)).toEqual({ state: 'pending' });
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables ?? {}).not.toHaveProperty('epoch_input');
        expect(calls).toBe(0);
        release();
        const result = await resultPromise;
        expect(result).toMatchObject({ state: 'done', result: 'Reply' });
        expect(metadataWrites).toEqual(expect.arrayContaining([expect.objectContaining({ variables: expect.objectContaining({ epoch_input: 'saved' }) })]));
        expect(publications).toBeGreaterThan(1);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).slice(1)).toEqual(initial.slice(1));
        expect(calls).toBe(1);
    });

    test('failed native macro publication retains its error without callbacks, effects or provider replay', async () => {
        const { owner } = await admitted(undefined, { serviceOnly: true }), publication = jest.fn(async () => { throw new Error('Publication rejected'); });
        const service = direct(owner, { withMacroEffects: publication }), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ user_input: '{{setvar::must_not_publish::yes}}Question' });
        await call('generation.start', start);
        const callbacks = [];
        const result = await drive(call, start, callback => { callbacks.push(callback); expect(callback.macroEpoch).toBe(0); return eventAck(callback); });
        expect(result).toMatchObject({ state: 'error', observation: { status: 'error', drained: true } });
        expect(callbacks.map(callback => callback.event ?? callback.kind)).toEqual(['js_generation_requested', 'lifecycle']);
        expect(publication).toHaveBeenCalledTimes(1);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(calls).toBe(0);
    });

    test.each([['sourceRawData', '{ "answer": 7 }', false, '{"answer":7}'], ['sourceRaw', 'invalid provider JSON', false, '{}'], ['sourceRaw', 'invalid provider JSON', true, 'invalid provider JSON'], ['sourceRawData', 'null', false, '{}'], ['sourceRawData', 'false', false, 'false'], ['sourceRawData', 'null', true, 'null']])('source schema extraction %s/%s/%s bypasses cleanup without inventing JSON', async (method, text, returnInvalid, expected) => {
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: text } }] });
        const { owner } = await admitted(), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ messages: [{ role: 'user', content: 'Schema request' }], stoppingStrings: [], jsonSchema: { name: 'Answer', value: { type: 'object' }, strict: false, returnInvalid } }, method);
        await call('generation.start', start);
        const seen = [];
        const result = await drive(call, start, callback => { seen.push(callback.kind); return eventAck(callback); });
        expect(result).toMatchObject({ state: 'done', result: expected }); expect(seen).toEqual(['event', 'event']);
        expect(bodies[0].response_format).toEqual({ type: 'json_schema', json_schema: { name: 'Answer', schema: { type: 'object' }, strict: false } });
        expect(await drained(result.observation.requestId)).toMatchObject({ text: expected, snapshot: { sourceRawResult: expected }, committed: false }); expect(calls).toBe(1);
    });

    test.each(['prompt', 'settings', 'output'])('source raw cancellation during %s drains without dispatch/replay or transcript publication', async phase => {
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Retained provider output' } }] });
        const before = fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        const { owner } = await admitted(), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ messages: [{ role: 'user', content: 'Cancellation' }], stoppingStrings: [] }, 'sourceRaw');
        await call('generation.start', start);
        const paused = await drive(call, start, undefined, value => phase === 'output' ? value.kind === 'sourceOutput' : value.event === (phase === 'prompt' ? 'chat_completion_prompt_ready' : 'chat_completion_settings_ready'));
        expect((await call('generation.cancel', start)).stopped).toBe(true);
        const record = await drained(records()[0].requestId);
        expect(record).toMatchObject({ status: 'cancelled', committed: false, cancelOutcome: phase === 'output' ? 'unknown' : 'cancelled', text: phase === 'output' ? 'Retained provider output' : '' });
        expect(calls).toBe(phase === 'output' ? 1 : 0);
        await expect(acknowledge(call, start.invocationId, paused, phase === 'output' ? 'Late output' : eventAck(paused))).rejects.toThrow();
        await call('generation.start', start); expect((await poll(call, start.invocationId)).state).toBe('error');
        expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(before);
    });

    test.each(['empty', 'failed'])('source raw %s output callback retains billable output as unknown', async failure => {
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Raw remains' } }] });
        const { owner } = await admitted(), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ messages: [{ role: 'user', content: 'Cleanup failure' }], stoppingStrings: [] }, 'sourceRaw');
        await call('generation.start', start); const output = await drive(call, start, undefined, value => value.kind === 'sourceOutput');
        await call('generation.ack', { invocationId: start.invocationId, callbackId: output.callbackId, ...(failure === 'empty' ? { ok: true, value: '' } : { ok: false, error: 'Source regex failed' }) });
        expect(await drive(call, start)).toMatchObject({ state: 'error' });
        expect(await drained(records()[0].requestId)).toMatchObject({ status: 'unknown', text: 'Raw remains', committed: false }); expect(calls).toBe(1);
    });

    test.each(['sse', 'malformed'])('source raw refuses %s responses without synthesizing envelopes', async format => {
        providerRoute = (_request, response) => format === 'sse' ? response.type('text/event-stream').end(token('Unexpected stream') + terminal) : response.json({ id: 'not a completion', choices: [{ message: { content: 'Missing terminal reason' } }] });
        const { owner } = await admitted(), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ messages: [{ role: 'user', content: 'Malformed reply' }], stoppingStrings: [] }, 'sourceRawData');
        await call('generation.start', start); expect(await drive(call, start)).toMatchObject({ state: 'error' });
        expect(await drained(records()[0].requestId)).toMatchObject({ status: 'unknown', committed: false }); expect(calls).toBe(1);
    });

    test.each([{ role: 'tool', content: 'forged' }, { role: 'assistant', content: '', tool_calls: [] }, { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://invalid/image' } }] }])('source raw rejects unauthorized input %# before provider dispatch', async message => {
        const { owner } = await admitted(), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ messages: [message], stoppingStrings: [] }, 'sourceRawData');
        await call('generation.start', start); expect(await drive(call, start)).toMatchObject({ state: 'error' }); expect(calls).toBe(0); expect(records()).toEqual([]);
    });

    test('source raw prompt ACK cannot authorize tools or switch dry-run state', async () => {
        const { owner } = await admitted(), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ messages: [{ role: 'user', content: 'Pinned authority' }], stoppingStrings: [] }, 'sourceRawData');
        await call('generation.start', start); const ready = await drive(call, start, undefined, value => value.event === 'chat_completion_prompt_ready');
        await expect(acknowledge(call, start.invocationId, ready, { args: [{ chat: [{ role: 'tool', content: 'forged' }], dryRun: false }] })).rejects.toThrow('text-only');
        await expect(acknowledge(call, start.invocationId, ready, { args: [{ chat: start.config.messages, dryRun: true }] })).rejects.toThrow('dryRun');
        await call('generation.cancel', start); await drained(records()[0].requestId); expect(calls).toBe(0);
    });

    test.each(['active', 'named', 'raw'].flatMap(mode => ['rpc', 'bootstrap'].map(transport => [mode, transport])))('%s Helper %s retains source preparation order, callback macro authority and mutable prompt additions', async (mode, transport) => {
        configureQuietContext();
        const preset = {
            prompts: [{ identifier: 'main', role: 'system', content: 'Main', system_prompt: true }, { identifier: 'worldInfoBefore', marker: true }, { identifier: 'chatHistory', marker: true }],
            prompt_order: [{ character_id: 100001, order: ['main', 'worldInfoBefore', 'chatHistory'].map(identifier => ({ identifier, enabled: true })) }],
        };
        const settings = readSettings(directories);
        Object.assign(settings.oai_settings, preset);
        settings.world_info_settings = { world_info: { globalSelect: ['Lifecycle'] }, world_info_depth: 2, world_info_min_activations: 0, world_info_recursive: false };
        writeSettings(directories, settings);
        fs.writeFileSync(path.join(directories.worlds, 'Lifecycle.json'), JSON.stringify({ entries: { 0: { uid: 0, constant: true, content: 'Command callback={{getvar::command_callback}}/{{getglobalvar::command_callback}}', position: 0, order: 100 } } }));
        if (mode === 'named') fs.writeFileSync(path.join(directories.openAI_Settings, 'Lifecycle.json'), JSON.stringify(preset));
        const { owner } = await admitted(), call = caller(owner);
        const config = { user_input: '{{setvar::lifecycle_input::ready}}Question', ...(mode === 'named' ? { preset_name: 'Lifecycle' } : mode === 'raw' ? { ordered_prompts: ['world_info_before', 'user_input'] } : {}) };
        const method = mode === 'raw' ? 'generateRaw' : 'generate';
        const order = ['js_generation_requested', 'GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data', 'js_generation_started', 'chat_completion_settings_ready', 'js_generation_before_end', 'js_generation_ended'];
        const seen = [];
        let prepared, currentBinding;
        const onEvent = async (event, args, binding) => {
            if (order.includes(event)) seen.push(event);
            if (['GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data'].includes(event)) {
                const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
                expect(snapshot.chat.variables.lifecycle_input).toBe('ready');
                for (const scope of ['chat', 'global']) {
                    const value = await rpc(owner, 'macro.commit', { scope, expectedRevision: snapshot[scope].revision, variables: { ...snapshot[scope].variables, command_callback: 'ready' }, generation: binding });
                    expect(value.body).toMatchObject({ status: 'done', result: { requiresReview: false } });
                }
            }
            if (event === 'GENERATION_AFTER_COMMANDS') { expect(args).toEqual(['normal', {}, false]); expect(calls).toBe(0); }
            if (event === 'chat_completion_prompt_ready') {
                expect(JSON.stringify(args[0].chat)).toContain('Command callback=ready/ready');
                prepared = args[0].chat = [...args[0].chat, { role: 'system', content: 'Browser prompt-ready addition' }];
            }
            if (event === 'generate_after_data') {
                expect(args[1]).toBe(false);
                if (transport === 'bootstrap') expect(args[0].prompt).toBe(prepared);
                expect(args[0].prompt).toContainEqual({ role: 'system', content: 'Browser prompt-ready addition' });
                args[0].prompt.push({ role: 'system', content: 'Browser final-data addition' });
            }
        };
        if (transport === 'bootstrap') {
            const browser = sourceBrowser(owner, (event, ...args) => onEvent(event, args, currentBinding), undefined, { source: {
                async withCallback(binding, run) { currentBinding = binding; try { await run(); } finally { currentBinding = undefined; } },
            } });
            await expect(browser.helper[method](config)).resolves.toBe('Reply');
        } else {
            const start = invocation(config, method);
            await call('generation.start', start);
            const result = await drive(call, start, async callback => {
                await onEvent(callback.event, callback.args, { invocationId: start.invocationId, callbackId: callback.callbackId });
                return eventAck(callback);
            });
            expect(result).toMatchObject({ state: 'done', result: 'Reply' });
            await call('generation.start', start);
            expect(await poll(call, start.invocationId)).toEqual(result);
        }
        expect(seen).toEqual(order);
        expect(bodies[0].messages).toEqual(expect.arrayContaining([
            { role: 'system', content: 'Browser prompt-ready addition' }, { role: 'system', content: 'Browser final-data addition' },
        ]));
        expect(calls).toBe(1);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).slice(1)).toEqual(initial.slice(1));
    }, 15000);

    test.each(['generate', 'generateRaw'].flatMap(method => ['chat_completion_prompt_ready', 'generate_after_data'].map(event => [method, event])))('Helper %s %s rejects invalid ACK mutations without advancing or replaying', async (method, event) => {
        // A direct service owns its callbacks; do not install an unpolled HTTP prompt collector.
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ user_input: 'Question', ...(method === 'generateRaw' ? { ordered_prompts: ['user_input'] } : {}) }, method);
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => value.event === event);
        const original = JSON.parse(JSON.stringify(eventAck(callback)));
        const invalidFlag = JSON.parse(JSON.stringify(original));
        if (event === 'generate_after_data') invalidFlag.args[1] = true; else invalidFlag.args[0].dryRun = true;
        await expect(acknowledge(call, start.invocationId, callback, invalidFlag)).rejects.toThrow(/dry.run|dryRun/);
        const unauthorized = JSON.parse(JSON.stringify(original));
        (event === 'generate_after_data' ? unauthorized.args[0].prompt : unauthorized.args[0].chat).push({ role: 'tool', content: 'Forged tool authority' });
        await expect(acknowledge(call, start.invocationId, callback, unauthorized)).rejects.toThrow(/without tool inputs/);
        expect(await poll(call, start.invocationId)).toEqual(callback);
        expect(calls).toBe(0);
        await acknowledge(call, start.invocationId, callback, original);
        expect(await drive(call, start)).toMatchObject({ state: 'done', result: 'Reply' });
        expect(() => service.macroCallback({ invocationId: start.invocationId, callbackId: callback.callbackId })).toThrow();
        await call('generation.start', start);
        expect(calls).toBe(1);
    });

    test.each(['chat_completion_prompt_ready', 'generate_after_data'])('Helper %s ACK preserves admitted tool history without allowing replacement', async event => {
        const settings = configureQuietContext();
        settings.oai_settings.function_calling = true;
        writeSettings(directories, settings);
        const history = [...initial, { name: 'Reader', is_user: true, mes: 'Earlier question' }, { name: 'System', is_system: true, mes: 'Tool call', extra: { tool_invocations: [{ id: 'call_history', name: 'lookup', parameters: '{}', result: 'Historical result' }] } }, { name: 'Aria', is_user: false, mes: 'Earlier answer' }];
        writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), history);
        const { owner } = await admitted(undefined, { serviceOnly: true }), service = direct(owner), call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ user_input: 'Question' });
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => value.event === event);
        const original = eventAck(callback);
        const messages = event === 'generate_after_data' ? original.args[0].prompt : original.args[0].chat;
        expect(messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'call_history', content: 'Historical result' }));
        const changed = JSON.parse(JSON.stringify(original));
        (event === 'generate_after_data' ? changed.args[0].prompt : changed.args[0].chat).push({ role: 'system', content: 'Unauthorized conversation replacement' });
        await expect(acknowledge(call, start.invocationId, callback, changed)).rejects.toThrow('cannot replace an admitted tool conversation');
        expect(await poll(call, start.invocationId)).toEqual(callback);
        expect(calls).toBe(0);
        await acknowledge(call, start.invocationId, callback, original);
        expect(await drive(call, start)).toMatchObject({ state: 'done', result: 'Reply' });
        expect(bodies[0].messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'call_history', content: 'Historical result' }));
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).slice(1)).toEqual(history.slice(1));
        expect(calls).toBe(1);
    });

    test('settings-ready ACK precedes private inclusion once, preserves authority and fences duplicate receipts', async () => {
        const { owner } = await admitted();
        const call = caller(owner);
        const start = invocation({ user_input: '{{setvar::browser_ready::new}}Question', custom_api: { source: 'custom', temperature: 0.4, custom_include_body: { temperature: 0.61 }, custom_include_headers: { 'X-Api-Key': secret } } });
        await call('generation.start', start);
        const ready = await drive(call, start, value => {
            if (value.event === 'js_generation_started') expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables.browser_ready).toBe('new');
            return eventAck(value);
        }, value => value.event === 'chat_completion_settings_ready');
        expect(ready.args[0].temperature).toBe(0.4);
        for (const field of ['url', 'custom_url', 'headers', 'key', 'custom_include_headers', 'custom_include_body']) expect(ready.args[0]).not.toHaveProperty(field);
        expect(JSON.stringify(ready)).not.toContain(secret);
        const malformed = { invocationId: start.invocationId, callbackId: ready.callbackId, ok: true, value: { args: [ready.args[0], {}] } };
        expect((await rpc(owner, 'generation.ack', malformed)).status).toBe(400);
        expect(await poll(call, start.invocationId)).toEqual(ready);
        const ack = { ...malformed, value: { args: [{ ...ready.args[0], temperature: 0.29 }] } };
        expect(await call('generation.ack', ack)).toEqual({ acknowledged: true });
        expect(await call('generation.ack', ack)).toEqual({ acknowledged: true });
        expect((await rpc(owner, 'generation.ack', { ...ack, value: { args: [{ ...ready.args[0], temperature: 0.99 }] } })).status).toBe(409);
        expect(await drive(call, start)).toMatchObject({ state: 'done', result: 'Reply' });
        expect(bodies[0].temperature).toBe(0.61);
        expect(authorizations).toEqual([`Bearer ${secret}`]);
        expect(calls).toBe(1);
    });

    test.each([['temperature', 'invalid'], ['custom_url', 'http://127.0.0.1:1/'], ['tools', [{ type: 'function', function: { name: 'unapproved' } }]]])('revalidates browser settings-ready %s mutation before provider dispatch', async (field, value) => {
        const { owner } = await admitted();
        const browser = sourceBrowser(owner, (event, settings) => { if (event === 'chat_completion_settings_ready') settings[field] = value; });
        await expect(browser.helper.generate({ user_input: 'Question' })).rejects.toThrow();
        expect(calls).toBe(0);
        expect(records()[0]).toMatchObject({ status: 'error', drained: true });
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    });

    test('source browser settings-ready mutation reaches the real HTTP body through its ACK', async () => {
        const { owner } = await admitted();
        const browser = sourceBrowser(owner, (event, settings) => { if (event === 'chat_completion_settings_ready') settings.temperature = 0.37; });
        await expect(browser.helper.generate({ user_input: 'Question' })).resolves.toBe('Reply');
        expect(bodies[0].temperature).toBe(0.37);
        const acks = browser.calls.filter(call => call.operation === 'generation.ack' && call.args.value?.args?.[0]?.temperature === 0.37);
        expect(acks).toHaveLength(1);
        expect(calls).toBe(1);
    });

    test('requires a separately approved generation capability and its data dependency', async () => {
        const fixture = await admitted(['dom', 'network', 'data']);
        const response = await rpc(fixture.owner, 'generation.start', invocation({ user_input: 'Denied' }));
        expect(response).toMatchObject({ status: 403, body: { error: { code: 'confirmation_required' } } });
        for (const operation of ['generation.prompts.register', 'generation.prompts.remove', 'generation.prompts.release', 'generation.prompts.poll', 'generation.prompts.ack']) {
            expect((await rpc(fixture.owner, operation, {})).status).toBe(403);
        }
        const dependency = await request('/tavern-helper/browser/grant', 'PUT', { expectedRevision: fixture.grant.revision, expectedPlanDigest: fixture.plan.planDigest, selection: fixture.plan.plan.selection, confirmExecution: true, capabilities: ['dom', 'network', 'generation'] });
        expect(dependency).toMatchObject({ status: 422, body: { error: { code: 'unsupported' } } });
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
    });

    test.each(['generate', 'generateRaw'])('%s distinguishes per-call none injections from registered scan-only prompts through the browser bridge', async method => {
        const { owner } = await admitted();
        const browser = sourceBrowser(owner);
        browser.helper.injectPrompts([{ id: 'registered-none', position: 'none', depth: 0, role: 'system', content: 'Registered scan-only' }]);
        await expect(browser.helper[method]({
            user_input: 'Question',
            injects: [{ position: 'none', depth: 0, role: 'system', content: 'Per-call depth injection' }],
            ...(method === 'generateRaw' ? { ordered_prompts: ['chat_history', 'user_input'] } : {}),
        })).resolves.toBe('Reply');
        expect(calls).toBe(1);
        const text = JSON.stringify(bodies[0].messages);
        expect(text).not.toContain('Registered scan-only');
        if (method === 'generateRaw') expect(text).toContain('Per-call depth injection');
        else expect(text).not.toContain('Per-call depth injection');
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    }, 20000);

    test.each(['generate', 'generateRaw'])('%s uses the saved connection, source-shaped callbacks and exact acknowledgement receipts', async method => {
        const settings = readSettings(directories);
        settings.power_user.custom_stopping_strings = '["{{incvar::provider_stop}}END✓","{{setglobalvar::provider_stop::ready}}STOP✓"]';
        writeSettings(directories, settings);
        let variablesAtDispatch, globalsAtDispatch;
        providerRoute = (_request, response) => {
            variablesAtDispatch = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))[0].chat_metadata.variables;
            globalsAtDispatch = readSettings(directories).extension_settings.variables.global;
            response.type('text/event-stream').end(token('Reply', 'Plan') + terminal);
        };
        const { owner, document } = await admitted();
        const call = caller(owner);
        const start = invocation(method === 'generate' ? { generation_id: 'source-alias', user_input: 'Question', should_stream: true, should_return_reasoning: true } : { generation_id: 'source-alias', ordered_prompts: [{ role: 'user', content: 'Raw question' }], should_stream: true, should_return_reasoning: true }, method);
        expect(await call('generation.start', start)).toMatchObject({ state: 'pending' });
        const callbacks = [];
        const result = await drive(call, start, async value => {
            callbacks.push(value);
            expect(await poll(call, start.invocationId)).toEqual(value);
            const receipt = { invocationId: start.invocationId, callbackId: value.callbackId, ok: true, ...(eventAck(value) === undefined ? {} : { value: eventAck(value) }) };
            expect(await call('generation.ack', receipt)).toEqual({ acknowledged: true });
            expect(await call('generation.ack', receipt)).toEqual({ acknowledged: true });
            expect((await rpc(owner, 'generation.ack', { ...receipt, ok: false, value: undefined, error: 'Conflicting repeated ack' })).status).toBe(409);
            return eventAck(value);
        });
        expect(result).toMatchObject({ state: 'done', result: { content: 'Reply', reasoning: 'Plan' }, observation: { status: 'done', committed: false, drained: true } });
        expect(callbacks.filter(value => value.kind === 'event' && !/^js_(reasoning|stream)_token_received_/.test(value.event)).map(value => value.event)).toEqual(['js_generation_requested', 'GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data', 'js_generation_started', 'chat_completion_settings_ready', 'js_generation_before_end', 'js_generation_ended']);
        expect(callbacks.slice(-6, -2).map(({ event, args }) => ({ event, args }))).toEqual([
            { event: 'js_stream_token_received_fully', args: ['Reply', 'source-alias'] },
            { event: 'js_stream_token_received_incrementally', args: [expect.any(String), 'source-alias'] },
            { event: 'js_reasoning_token_received_fully', args: ['Plan', 'source-alias'] },
            { event: 'js_reasoning_token_received_incrementally', args: [expect.any(String), 'source-alias'] },
        ]);
        for (const [kind, content] of [['reasoning', 'Plan'], ['stream', 'Reply']]) {
            const full = callbacks.filter(value => value.event === `js_${kind}_token_received_fully`);
            const incremental = callbacks.filter(value => value.event === `js_${kind}_token_received_incrementally`);
            expect(incremental.map(value => value.args[0]).join('')).toBe(content);
            expect(full).toHaveLength(incremental.length);
            expect(full.at(-1).args).toEqual([content, 'source-alias']);
            expect(incremental.every(value => value.args[1] === 'source-alias')).toBe(true);
        }
        expect(new Set(callbacks.map(value => value.callbackId)).size).toBe(callbacks.length);
        expect(calls).toBe(1);
        expect(bodies[0].stop).toEqual(['1END✓', 'STOP✓']);
        expect(variablesAtDispatch).toMatchObject({ provider_stop: 1 });
        expect(globalsAtDispatch).toMatchObject({ provider_stop: 'ready' });
        expect(authorizations).toEqual([`Bearer ${secret}`]);
        expect(records()).toHaveLength(1);
        expect(records()[0].clientRequestId).toMatch(/^th-browser-[a-f0-9]{64}$/);
        expect(records()[0].clientRequestId).not.toBe(start.invocationId);
        expect(records()[0].clientRequestId).not.toBe('source-alias');
        for (const value of [document, JSON.stringify(callbacks), JSON.stringify(result), journal(records()[0])]) expect(value).not.toContain(secret);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).slice(1)).toEqual(initial.slice(1));
        expect((await rpc(owner, 'macro.snapshot', {})).status).toBe(200);
        const saved = fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'));
        expect(await call('generation.start', start)).toMatchObject({ state: 'pending', observation: { status: 'done', drained: true } });
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(calls).toBe(1);
        expect(fs.readFileSync(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(saved);
    }, 20000);

    test.each(['generate', 'generateRaw'])('%s snapshots callback-added ephemeral stops for provider and stream cleanup, then flushes without replay', async method => {
        const settings = readSettings(directories); settings.power_user.custom_stopping_strings = '["PERMANENT"]'; writeSettings(directories, settings);
        const { owner } = await admitted(); const stops = { values: ['EPHEMERAL{{char}}'], flushes: 0 };
        providerRoute = (_request, response) => response.type('text/event-stream').end(token('Reply EPHEMERAL{{cha') + terminal);
        const browser = sourceBrowser(owner, (event, ...args) => {
            if (event === 'js_generation_requested') {
                stops.values.push('REQUEST');
                args[2].injects = [{ content: 'Filtered prompt', filter() { stops.values.push('FILTER'); return true; } }];
            }
            if (event === 'js_generation_started') stops.values = ['LATE CHANGE'];
        }, stops);
        await expect(browser.helper[method]({ generation_id: 'ephemeral-call', user_input: 'Question', should_stream: true })).resolves.toBe('Reply EPHEMERAL{{cha');
        expect(bodies[0].stop).toEqual(['PERMANENT', 'EPHEMERAL{{char}}', 'REQUEST', ...(method === 'generate' ? ['FILTER'] : [])]);
        expect(browser.events.find(value => value.event === 'js_generation_before_end').args[0].message).toBe('Reply');
        expect(stops).toEqual({ values: [], flushes: 1 });
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).slice(1)).toEqual(initial.slice(1));
        const start = browser.calls.find(call => call.operation === 'generation.start');
        expect((await rpc(owner, start.operation, start.args)).status).toBe(200);
        expect((await rpc(owner, 'generation.poll', { invocationId: start.args.invocationId })).body.result).toMatchObject({ state: 'done', result: 'Reply EPHEMERAL{{cha' });
        expect(calls).toBe(1); expect(records()).toHaveLength(1);
    }, 10000);

    test('stop receipts reject malformed/oversized vectors atomically and fence conflicting duplicates at exact capacity', async () => {
        const { owner } = await admitted(); const call = caller(owner), start = invocation({ user_input: 'Question' }); await call('generation.start', start);
        const binding = await drive(call, start, undefined, value => value.kind === 'lifecycle'); expect(binding).toMatchObject({ boundToStopButton: true });
        const baseAck = { invocationId: start.invocationId, callbackId: binding.callbackId, ok: true };
        for (const ephemeralStoppingStrings of [null, 'STOP', [42], Array.from({ length: 129 }, () => ''), ['🙂'.repeat(16385)]]) {
            expect((await rpc(owner, 'generation.ack', { ...baseAck, ephemeralStoppingStrings })).status).toBe(400); expect(await poll(call, start.invocationId)).toEqual(binding);
        }
        expect((await rpc(owner, 'generation.ack', { ...baseAck, value: true })).status).toBe(400);
        const ack = { ...baseAck, ephemeralStoppingStrings: ['🙂'.repeat(16384), ...Array.from({ length: 127 }, () => '')] };
        expect(await call('generation.ack', ack)).toEqual({ acknowledged: true }); expect(await call('generation.ack', ack)).toEqual({ acknowledged: true });
        expect((await rpc(owner, 'generation.ack', { ...ack, ephemeralStoppingStrings: [] })).status).toBe(409);
        await call('generation.cancel', start); await eventually(async () => (await poll(call, start.invocationId)).state === 'error'); expect(calls).toBe(0);
    });

    test('named-preset conversion failure never acquires the stop binding or clears pending ephemeral stops', async () => {
        const { owner } = await admitted(), stops = { values: ['retained'], flushes: 0 }; const browser = sourceBrowser(owner, undefined, stops);
        await expect(browser.helper.generate({ preset_name: 'Missing source preset' })).rejects.toThrow();
        expect(stops).toEqual({ values: ['retained'], flushes: 0 }); expect(records()).toEqual([]); expect(calls).toBe(0);
    });

    test('retains a saved generation macro effect but fences changed reviewed HTML before provider dispatch', async () => {
        const settings = readSettings(directories);
        settings.extension_settings.variables = { global: { display: 'Approved' } };
        settings.extension_settings.regex = [{ id: 'generation-macro-view', findRegex: '/Greeting/g', replaceString: '{{getglobalvar::display}}', trimStrings: [], placement: [2], markdownOnly: true, promptOnly: false }];
        settings.power_user.custom_stopping_strings = '["{{setglobalvar::display::Unreviewed}}STOP"]';
        writeSettings(directories, settings);
        const { owner, plan } = await admitted();
        expect(plan.chatMessages[0].html).toContain('Approved');
        const browser = sourceBrowser(owner);
        await expect(browser.helper.generate({ generation_id: 'generation-macro-review' })).rejects.toThrow();
        await eventually(() => records()[0]?.drained === true);
        expect(calls).toBe(0);
        expect(readSettings(directories).extension_settings.variables.global).toEqual({ display: 'Unreviewed' });
        expect(getGeneration(records()[0].requestId, session.handle, directories)).toMatchObject({ status: 'cancelled', providerDispatched: false, committed: false, drained: true });
        const invocationId = browser.calls.find(call => call.operation === 'generation.start').args.invocationId;
        expect((await rpc(owner, 'generation.poll', { invocationId })).status).toBe(409);
        expect((await request('/tavern-helper/browser/renew', 'POST', identity(owner))).status).toBe(409);
        expect(readBrowserExecutionOwner(session).status).not.toBe('stopped');
    });

    test('keeps the streamed Promise and durable recovery raw while completion callbacks use cleaned text', async () => {
        const settings = readSettings(directories);
        settings.extension_settings.regex = [{ id: 'stream-cleanup', scriptName: 'Clean completed text', findRegex: '/Reply/g', replaceString: 'Cleaned reply', placement: [2], markdownOnly: false, promptOnly: false }];
        writeSettings(directories, settings);
        const { owner } = await admitted();
        const call = caller(owner), start = invocation({ generation_id: 'raw-recovery', should_stream: true, should_return_reasoning: true });
        await call('generation.start', start);
        const completion = [];
        const result = await drive(call, start, value => {
            if (value.event === 'js_generation_before_end' || value.event === 'js_generation_ended') completion.push({ event: value.event, args: value.args });
            return eventAck(value);
        });
        expect(result).toMatchObject({ state: 'done', result: { content: 'Reply', reasoning: 'Plan' } });
        expect(completion).toEqual([
            { event: 'js_generation_before_end', args: [{ message: 'Cleaned reply', reasoning: 'Plan' }, 'raw-recovery'] },
            { event: 'js_generation_ended', args: ['Cleaned reply', 'raw-recovery', 'Plan'] },
        ]);
        expect(JSON.parse(journal(records()[0]))).toMatchObject({ status: 'done', text: 'Reply', reasoning: 'Plan', committed: false });
        clearGenerations();
        const restored = direct(owner);
        await restored.dispatch('generation.start', start);
        expect(await restored.dispatch('generation.poll', { invocationId: start.invocationId })).toMatchObject({ state: 'done', result: { content: 'Reply', reasoning: 'Plan' } });
        expect(calls).toBe(1);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    }, 10000);

    test('applies full requested-config mutation, deleted keys and registered request filters before normalization', async () => {
        const { owner } = await admitted();
        const call = caller(owner);
        const includedId = crypto.randomUUID(), excludedId = crypto.randomUUID();
        const start = invocation({ generation_id: 'mutable-request', user_input: 'Original input', unknown_before_listener: true, injects: [{ position: 'in_chat', content: 'Included injection', filter: { __nativeGenerationFilter: includedId } }, { position: 'in_chat', content: 'Excluded injection', filter: { __nativeGenerationFilter: excludedId } }] });
        await call('generation.start', start);
        const filters = [];
        const result = await drive(call, start, value => {
            if (value.kind === 'filter') { filters.push(value.filterId); return value.filterId === includedId; }
            if (value.event === 'js_generation_requested') {
                expect(value.args[2].injects[0].filter).toEqual({ __nativeGenerationFilter: includedId });
                const changed = { ...value.args[2], user_input: 'Mutated question' };
                delete changed.unknown_before_listener;
                return { args: [value.args[0], value.args[1], changed] };
            }
            if (value.event === 'js_generation_before_end') return { args: [{ message: 'Listener cannot rewrite provider output' }, value.args[1]] };
            return eventAck(value);
        });
        expect(result).toMatchObject({ state: 'done', result: 'Reply' });
        expect(filters).toEqual([includedId, excludedId]);
        expect(JSON.stringify(bodies[0].messages)).toContain('Mutated question');
        expect(JSON.stringify(bodies[0].messages)).toContain('Included injection');
        expect(JSON.stringify(bodies[0].messages)).not.toContain('Excluded injection');
        expect(JSON.stringify(bodies[0].messages)).not.toContain('Original input');
        expect(calls).toBe(1);
        expect(start.config.user_input).toBe('Original input');
    });

    test('rejects plain filter values and nonboolean filter acknowledgements without executing supplied code', async () => {
        const { owner } = await admitted();
        const call = caller(owner);
        for (const filter of [false, '() => true', { __nativeGenerationFilter: crypto.randomUUID(), unexpected: true }]) {
            const start = invocation({ injects: [{ position: 'in_chat', content: 'Never eval', filter }] });
            await call('generation.start', start);
            expect(await drive(call, start)).toMatchObject({ state: 'error', error: { code: 'validation', retryable: false } });
        }
        const start = invocation({ injects: [{ position: 'in_chat', content: 'Filtered', filter: { __nativeGenerationFilter: crypto.randomUUID() } }] });
        await call('generation.start', start);
        const filter = await drive(call, start, undefined, value => value.kind === 'filter');
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: filter.callbackId, ok: true, value: 'true' })).status).toBe(400);
        expect(await poll(call, start.invocationId)).toEqual(filter);
        expect(await call('generation.cancel', start)).toMatchObject({ stopped: true });
        expect(await drive(call, start)).toMatchObject({ state: 'error' });
        expect(calls).toBe(0);
    });

    test('a failed started-event acknowledgement closes its accepted journal without dispatch or callback replay', async () => {
        const { owner } = await admitted();
        const call = caller(owner);
        const start = invocation();
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => value.event === 'js_generation_started');
        const ack = { invocationId: start.invocationId, callbackId: callback.callbackId, ok: false, error: 'Source listener rejected' };
        expect(await call('generation.ack', ack)).toEqual({ acknowledged: true });
        expect(await drive(call, start)).toMatchObject({ state: 'error', error: { retryable: false }, observation: { status: 'cancelled', drained: true } });
        expect(await call('generation.ack', ack)).toEqual({ acknowledged: true });
        await call('generation.start', start);
        expect(calls).toBe(0);
        expect(JSON.parse(journal(records()[0]))).toMatchObject({ status: 'cancelled', providerDispatched: false });
    });

    test('durably tombstones an overtaking cancellation before start, including service re-observation', async () => {
        const { owner } = await admitted();
        const call = caller(owner);
        const start = invocation({ user_input: 'Must never dispatch' });
        expect(await call('generation.cancel', start)).toEqual({ stopped: true });
        expect(await call('generation.start', start)).toMatchObject({ state: 'error', error: { code: 'conflict', retryable: false } });
        expect(await call('generation.cancel', start)).toEqual({ stopped: false });
        const restored = direct(owner);
        expect(await restored.dispatch('generation.start', start)).toMatchObject({ state: 'error' });
        expect(await restored.dispatch('generation.poll', { invocationId: start.invocationId })).toMatchObject({ state: 'error' });
        expect((await rpc(owner, 'generation.start', { ...start, config: { user_input: 'Changed cancelled payload' } })).status).toBe(409);
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
        const ledger = fs.readFileSync(path.join(ownerDirectory(), 'operations', `${owner.ownerId}.json`), 'utf8');
        expect(ledger).toContain('Generation stopped before admission');
        expect(ledger).not.toContain('Must never dispatch');
    });

    test('cancel remains usable while start preparation or a requested listener is suspended', async () => {
        const { owner } = await admitted();
        const call = caller(owner);
        const start = invocation({ user_input: 'Immediate stop' });
        const pendingStart = rpc(owner, 'generation.start', start);
        const cancelled = await call('generation.cancel', start);
        expect(cancelled.stopped).toBe(true);
        expect((await pendingStart).status).toBe(200);
        expect(await drive(call, start)).toMatchObject({ state: 'error' });
        expect(calls).toBe(0);
    });

    test('duplicate starts and lost replies only observe the same callback/provider admission', async () => {
        const { owner } = await admitted();
        const call = caller(owner);
        const start = invocation({ generation_id: 'lost-reply', user_input: 'Question' });
        await call('generation.start', start); // Intentionally discard the start response.
        const callback = await drive(call, start, undefined, value => value.event === 'js_generation_requested');
        for (let index = 0; index < 3; index++) expect(await call('generation.start', start)).toMatchObject({ state: 'pending' });
        expect(await poll(call, start.invocationId)).toEqual(callback);
        expect(calls).toBe(0);
        const detachedObserver = direct(owner);
        expect(await detachedObserver.dispatch('generation.start', start)).toMatchObject({ state: 'error', error: { code: 'unknown', retryable: false } });
        await acknowledge(call, start.invocationId, callback);
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'done', result: 'Reply' });
        await call('generation.start', start);
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(calls).toBe(1);
        expect(records()).toHaveLength(1);
        clearGenerations();
        const restored = direct(owner);
        expect(await restored.dispatch('generation.start', start)).toMatchObject({ state: 'pending' });
        expect(await restored.dispatch('generation.poll', { invocationId: start.invocationId })).toMatchObject({ state: 'done', result: 'Reply', observation: { requestId: result.observation.requestId } });
        expect(calls).toBe(1);
    });

    test('stream cancellation drains a suspended callback independently and preserves the canonical unknown outcome', async () => {
        const { owner } = await admitted();
        const call = caller(owner);
        providerRoute = (_request, response) => { response.type('text/event-stream'); const timer = setTimeout(() => response.write(token('Partial')), 40); response.once('close', () => clearTimeout(timer)); };
        const start = invocation({ generation_id: 'stream-stop', should_stream: true });
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => value.event === 'js_stream_token_received_fully');
        expect(callback.args).toEqual(['Partial', 'stream-stop']);
        expect(await call('generation.cancel', start)).toMatchObject({ stopped: true, observation: { requestId: expect.any(String) } });
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'error', error: { code: 'unknown', retryable: false }, observation: { status: 'cancelled', cancelOutcome: 'unknown', drained: true } });
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true })).status).toBe(409);
        expect(await call('generation.cancel', start)).toMatchObject({ stopped: false });
        await call('generation.start', start);
        expect(calls).toBe(1);
        expect(JSON.parse(journal(records()[0]))).toMatchObject({ status: 'cancelled', cancelOutcome: 'unknown', text: 'Partial', committed: false, drained: true });
    });

    test('stop during a completed journal callback leaves the done result and journal unchanged', async () => {
        const { owner } = await admitted();
        const call = caller(owner);
        const start = invocation({ generation_id: 'done-stop', user_input: 'Question' });
        await call('generation.start', start);
        await drive(call, start, undefined, value => value.event === 'js_generation_before_end');
        expect(records()[0].status).toBe('done');
        const before = journal(records()[0]);
        expect(await call('generation.cancel', start)).toMatchObject({ stopped: true, observation: { status: 'done' } });
        expect(await drive(call, start)).toMatchObject({ state: 'error', observation: { status: 'done', cancelOutcome: null } });
        expect(journal(records()[0])).toBe(before);
        expect(calls).toBe(1);
    });

    test('retains complete long event/result chunks and compact receipts, including >8 MiB JSON control expansion', async () => {
        const { owner } = await admitted();
        sourceBrowser(owner);
        const service = direct(owner);
        const call = (operation, args) => service.dispatch(operation, args);
        const content = '\u0001'.repeat(1_500_000);
        providerRoute = (_request, response) => response.type('text/event-stream').end(Array.from({ length: 10 }, () => token(content.slice(0, 150000))).join('') + terminal);
        const start = invocation({ user_input: 'Long event ' + '😀'.repeat(140000) });
        await call('generation.start', start);
        let longEvents = 0;
        const result = await drive(call, start, async value => {
            if (value.event === 'js_generation_requested' || value.event === 'js_generation_before_end' || value.event === 'js_generation_ended') {
                expect((await call('generation.poll', { invocationId: start.invocationId })).state).toBe('chunk');
                expect(await poll(call, start.invocationId)).toEqual(value);
                longEvents++;
            }
            return eventAck(value);
        });
        expect(result).toMatchObject({ state: 'done', result: content, observation: { status: 'done' } });
        expect(Buffer.byteLength(JSON.stringify(result))).toBeGreaterThan(8 * 1024 * 1024);
        expect(longEvents).toBe(3);
        const first = await call('generation.poll', { invocationId: start.invocationId });
        expect(first).toMatchObject({ state: 'chunk', offset: 0, nextOffset: BROWSER_GENERATION_CHUNK_LENGTH });
        expect(await call('generation.poll', { invocationId: start.invocationId, offset: 0 })).toEqual(first);
        const before = journal(records()[0]);
        expect(JSON.parse(before).text).toBe(content);
        expect(await poll(call, start.invocationId)).toEqual(result);
        expect(journal(records()[0])).toBe(before);
        const ledger = fs.readFileSync(path.join(ownerDirectory(), 'operations', `${owner.ownerId}.json`), 'utf8');
        expect(Buffer.byteLength(ledger)).toBeLessThan(16384);
        expect(ledger).not.toContain('Long event');
        expect(ledger).not.toContain('\\u0001');
        expect(calls).toBe(1);
    }, 30000);

    test('preserves undefined top-level event arguments and full tool/reasoning proposal shapes', async () => {
        const { owner } = await admitted();
        const call = caller(owner);
        providerRoute = (_request, response) => response.type('text/event-stream').end(token('No reasoning') + terminal);
        const start = invocation();
        await call('generation.start', start);
        let ended;
        expect(await drive(call, start, value => { if (value.event === 'js_generation_ended') ended = value; return eventAck(value); })).toMatchObject({ state: 'done', result: 'No reasoning' });
        expect(ended.args).toEqual(['No reasoning', expect.any(String), null]);
        expect(ended.undefinedIndices).toEqual([2]);
        providerRoute = (_request, response) => response.type('text/event-stream').end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Proposal', reasoning_content: 'Plan', reasoning_signature: `signed ${secret}`, tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ query: secret }) }, thought_signature: secret }] } }] })}\n\n${terminal}`);
        const proposal = invocation({ tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { query: { type: 'string' } } } } }], should_return_reasoning: true });
        await call('generation.start', proposal);
        const result = await drive(call, proposal);
        expect(result).toMatchObject({ state: 'done', result: { content: 'Proposal', reasoning: 'Plan', reasoning_signature: 'signed [redacted]', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ query: '[redacted]' }) }, thought_signature: '[redacted]' }] } });
        expect(JSON.stringify(result)).not.toContain(secret);
        expect(journal(records()[0]) + journal(records()[1])).not.toContain(secret);
        expect(calls).toBe(2);
    });

    test('delegates model/proxy discovery unchanged and never inherits saved keys for explicit catalogs', async () => {
        const catalog = await mutateProxyPreset(session, 'relay', { expectedRevision: readProxyPresets(session).revision, name: 'Named relay', url: `${base}/provider/v1` }, 'save');
        await mutateProxyPreset(session, 'relay', { expectedRevision: catalog.revision, key: 'saved-relay-secret' }, 'setKey');
        const { owner, document } = await admitted();
        expect(document).toContain('Named relay');
        expect(document).not.toContain('saved-relay-secret');
        const call = caller(owner);
        const settings = readSettings(directories);
        expect(await call('generation.models', {})).toEqual(['a-model', 'z-model']);
        expect(authorizations).toEqual([`Bearer ${secret}`]);
        expect(await call('generation.models', { option: { apiurl: `${base}/provider/v1` } })).toEqual(['a-model', 'z-model']);
        expect(authorizations[1]).toBeUndefined();
        expect(await call('generation.models', { option: { apiurl: `${base}/provider/v1`, key: 'caller-catalog-key' } })).toEqual(['a-model', 'z-model']);
        expect(authorizations[2]).toBe('Bearer caller-catalog-key');
        expect(await rpc(owner, 'generation.models', { option: { key: 'not-sufficient' } })).toMatchObject({ status: 422, body: { error: { code: 'validation' } } });
        expect(await call('generation.proxies', {})).toEqual(['Named relay']);
        const start = invocation({ custom_api: { proxy_preset: 'Named relay' } });
        await call('generation.start', start);
        const result = await drive(call, start);
        expect(result).toMatchObject({ state: 'done', result: 'Reply' });
        expect(authorizations[3]).toBe('Bearer saved-relay-secret');
        expect(JSON.stringify(result) + journal(records()[0])).not.toContain('saved-relay-secret');
        expect(readSettings(directories)).toEqual(settings);
        expect(modelCalls).toBe(3);
    });

    test('model discovery bridges the complete sorted catalog beyond row 2000 without generation admission', async () => {
        const ids = Array.from({ length: 2001 }, (_, index) => `model-${index}`);
        modelRoute = (_request, response) => response.json({ data: [{ id: ids[0] }, ...ids.map(id => ({ id }))] });
        const { owner } = await admitted();
        const call = caller(owner);
        const expected = [...ids].sort();
        expect(await call('generation.models', {})).toEqual(expected);
        expect(await call('generation.models', { option: { apiurl: `${base}/provider/v1` } })).toEqual(expected);
        expect(authorizations).toEqual([`Bearer ${secret}`, undefined]);
        expect(modelCalls).toBe(2);
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
    });

    test.each(['lease', 'grant', 'selection', 'destruction'])('%s revocation aborts pending work without traffic or replay and keeps owner barriers', async kind => {
        const fixture = await admitted();
        const call = caller(fixture.owner);
        providerRoute = (_request, response) => { response.type('text/event-stream'); const timer = setTimeout(() => response.write(token('Partial')), 40); response.once('close', () => clearTimeout(timer)); };
        const start = invocation({ should_stream: true });
        await call('generation.start', start);
        await drive(call, start, undefined, value => value.event === 'js_stream_token_received_fully');
        const record = records()[0];
        if (kind === 'lease') {
            const now = Date.now.bind(Date);
            jest.spyOn(Date, 'now').mockImplementation(() => now() + 61000);
        } else if (kind === 'grant') {
            const revoked = await request('/tavern-helper/browser/grant', 'PUT', { expectedRevision: fixture.grant.revision, expectedPlanDigest: fixture.plan.planDigest, selection: fixture.plan.plan.selection, confirmExecution: true, capabilities: ['dom', 'network', 'data'] });
            expect(revoked.status).toBe(200);
        } else if (kind === 'selection') writeChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'), [...initial, { name: 'User', is_user: true, mes: 'Changed while generation ran' }]);
        else expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(fixture.owner), realmDestroyed: true })).status).toBe(200);
        await eventually(() => getGeneration(record.requestId, session.handle, directories).drained !== false);
        expect(getGeneration(record.requestId, session.handle, directories)).toMatchObject({ status: 'cancelled', cancelOutcome: 'unknown', providerDispatched: true, text: 'Partial', drained: true });
        expect((await rpc(fixture.owner, 'generation.poll', { invocationId: start.invocationId })).status).toBe(409);
        expect((await rpc(fixture.owner, 'generation.start', start)).status).toBe(409);
        expect(calls).toBe(1);
        if (kind !== 'destruction') expect(readBrowserExecutionOwner(session).status).not.toBe('stopped');
    });

    test('a replaced owner cannot poll or acknowledge the old invocation', async () => {
        const first = await admitted();
        const start = invocation();
        const call = caller(first.owner);
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => value.event === 'js_generation_requested');
        expect((await request('/tavern-helper/browser/stop', 'POST', { ...identity(first.owner), realmDestroyed: true })).status).toBe(200);
        const second = await admitted();
        expect(second.owner.ownerId).not.toBe(first.owner.ownerId);
        expect((await rpc(first.owner, 'generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true })).status).toBe(409);
        expect((await rpc(second.owner, 'generation.poll', { invocationId: start.invocationId })).status).toBe(404);
        expect(calls).toBe(0);
    });

    test('receipt synchronization failure preserves the done native journal and fences automatic replay', async () => {
        const { owner } = await admitted();
        const call = caller(owner);
        const start = invocation();
        await call('generation.start', start);
        const ended = await drive(call, start, undefined, value => value.event === 'js_generation_ended');
        const record = records()[0];
        const before = journal(record);
        const rename = fs.renameSync.bind(fs);
        let failed = false;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            rename(source, destination);
            if (!failed && String(destination) === path.join(ownerDirectory(), 'operations', `${owner.ownerId}.json`)) {
                const ledger = JSON.parse(fs.readFileSync(destination, 'utf8'));
                if (Object.values(ledger.requests).some(receipt => receipt.status === 'done')) { failed = true; throw Object.assign(new Error('Injected post-rename receipt failure'), { code: 'EIO' }); }
            }
        });
        await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: ended.callbackId, ok: true });
        await eventually(() => failed);
        expect(journal(record)).toBe(before);
        expect((await rpc(owner, 'generation.start', start)).status).toBe(409);
        expect(calls).toBe(1);
        expect(readBrowserExecutionOwner(session).status).toBe('unknown');
    });

    test('rejects oversized/unknown inputs, forged owner arguments and invalid chunk offsets visibly', async () => {
        const { owner } = await admitted();
        const call = caller(owner);
        const invalidValues = [
            ['generation.start', { ...invocation(), ownerId: owner.ownerId }],
            ['generation.start', { ...invocation(), invocationId: 'short' }],
            ['generation.start', { ...invocation(), config: [] }],
            ['generation.start', invocation({ user_input: 'x'.repeat(MAX_BROWSER_GENERATION_ARGUMENT_BYTES) })],
            ['generation.proxies', { url: `${base}/provider/v1` }],
        ];
        for (const [operation, args] of invalidValues) expect((await rpc(owner, operation, args)).status).toBe(400);
        const start = invocation();
        await call('generation.start', start);
        await drive(call, start, undefined, value => value.event === 'js_generation_requested');
        for (const offset of [-1, 1.5, '0', 1]) expect((await rpc(owner, 'generation.poll', { invocationId: start.invocationId, offset })).status).toBe(400);
        await call('generation.cancel', start);
        expect(calls).toBe(0);
    });

    test('bounds pending admissions and all retained invocation IDs without evicting/replaying old work', async () => {
        const { owner } = await admitted();
        const service = direct(owner);
        const active = [];
        for (let index = 0; index < MAX_BROWSER_GENERATION_ACTIVE; index++) {
            const start = invocation({ generation_id: `pending-${index}` });
            active.push(start);
            await service.dispatch('generation.start', start);
        }
        await expect(service.dispatch('generation.start', invocation())).rejects.toMatchObject({ code: 'validation' });
        for (const start of active) await service.dispatch('generation.cancel', start);
        for (const start of active) await drive((operation, args) => service.dispatch(operation, args), start);
        for (let index = active.length; index < MAX_BROWSER_GENERATION_INVOCATIONS; index++) await service.dispatch('generation.cancel', invocation());
        await expect(service.dispatch('generation.cancel', invocation())).rejects.toMatchObject({ code: 'validation' });
        expect(await service.dispatch('generation.start', active[0])).toMatchObject({ state: 'error' });
        expect(calls).toBe(0);
    });
    test('collects raw source keys per request and drains Helper writes queued by source predicates into native output', async () => {
        const { owner } = await admitted();
        const sourcePrompts = {
            sourceBefore: { value: 'Source before prompt', position: 0, depth: 0, scan: false, role: 0 },
            sourceAfter: { value: 'Source after prompt', position: 1, depth: 3, scan: true, role: 2 },
            sourceDepth: { value: 'Source depth prompt', position: 2, depth: 0, scan: true, role: 1 },
            sourceDisabled: { value: 'Source disabled prompt', position: -1, depth: 7, scan: false, role: 0 },
        };
        let registered = false;
        const browser = sourceBrowser(owner, undefined, undefined, { async collectExtensionPrompts(signal) {
            await Promise.resolve();
            if (signal.aborted) throw new Error('Source collection cancelled');
            if (!registered) {
                registered = true;
                browser.helper.injectPrompts([{ id: 'from-source-predicate', content: 'Helper queued inside source predicate', position: 'in_chat', depth: 0 }]);
            }
            return sourcePrompts;
        } });
        const collected = await collectNativeHelperExtensionPrompts(session, selection);
        for (const [key, value] of Object.entries(sourcePrompts)) expect(collected[key]).toEqual(value);
        expect(Object.values(collected).some(prompt => prompt.value === 'Helper queued inside source predicate')).toBe(true);
        const preview = await request('/generations/preview', 'POST', { ...selection, input: 'Source and Helper together' });
        expect(preview.status).toBe(200);
        expect(JSON.stringify(preview.body.messages)).toContain('Source depth prompt');
        expect(JSON.stringify(preview.body.messages)).toContain('Helper queued inside source predicate');
        expect(JSON.stringify(preview.body.messages)).not.toContain('Source disabled prompt');
        const started = await ordinary('Source provider prompt');
        expect(await drained(started.body.requestId)).toMatchObject({ status: 'done', committed: true });
        expect(calls).toBe(1);
        expect(JSON.stringify(bodies[0].messages)).toContain('Source depth prompt');
        expect(JSON.stringify(bodies[0].messages)).toContain('Helper queued inside source predicate');
        delete sourcePrompts.sourceDepth;
        expect(await collectNativeHelperExtensionPrompts(session, selection)).not.toHaveProperty('sourceDepth');
    }, 15000);

    test.each(['predicate-rejection', 'unknown-field', 'invalid-position', 'too-many', 'too-large', 'function'])('source barrier %s fails visibly before provider dispatch', async mode => {
        const { owner } = await admitted();
        const entry = { value: 'Never dispatch malformed source data', position: 2, depth: 0, scan: true, role: 0 };
        sourceBrowser(owner, undefined, undefined, { async collectExtensionPrompts() {
            if (mode === 'predicate-rejection') { await Promise.resolve(); throw new Error('Source predicate rejected'); }
            if (mode === 'too-many') return Object.fromEntries(Array.from({ length: 129 }, (_, index) => [`source-${index}`, entry]));
            if (mode === 'too-large') return Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`source-${index}`, { ...entry, value: 'x'.repeat(65536) }]));
            return { source: { ...entry, ...(mode === 'unknown-field' ? { filter: true } : mode === 'invalid-position' ? { position: 3 } : { filter() { return true; } }) } };
        } });
        const started = await ordinary('Invalid source contribution');
        expect(await drained(started.body.requestId)).toMatchObject({ status: 'error', committed: false, providerDispatched: false });
        expect(calls).toBe(0);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
    }, 15000);

    test('cancels a source barrier before late data can publish and allows a fresh collection', async () => {
        const { owner } = await admitted();
        const entered = Promise.withResolvers(), suspended = Promise.withResolvers();
        let first = true, collectionSignal;
        const browser = sourceBrowser(owner, undefined, undefined, { async collectExtensionPrompts(signal) {
            if (first) {
                first = false; collectionSignal = signal; entered.resolve(); await suspended.promise;
                if (signal.aborted) throw new Error('Stopped source predicate');
            }
            return { source: { value: 'Fresh source contribution', position: 2, depth: 0, scan: false, role: 0 } };
        } });
        const started = await ordinary('Cancelled source collection');
        await entered.promise;
        expect((await request(`/generations/${started.body.requestId}/cancel`, 'POST')).status).toBe(202);
        expect(await drained(started.body.requestId)).toMatchObject({ status: 'cancelled', providerDispatched: false, committed: false });
        await eventually(() => collectionSignal.aborted);
        const next = await ordinary('Fresh source collection');
        expect(await drained(next.body.requestId)).toMatchObject({ status: 'done', committed: true });
        expect(JSON.stringify(bodies[0].messages)).toContain('Fresh source contribution');
        const acknowledgements = browser.calls.filter(call => call.operation === 'generation.prompts.ack').length;
        suspended.resolve();
        await new Promise(resolve => setTimeout(resolve, 150));
        expect(browser.calls.filter(call => call.operation === 'generation.prompts.ack')).toHaveLength(acknowledgements);
        expect(calls).toBe(1);
    }, 15000);

    test('cancelled source barrier ignores late and conflicting acknowledgements without retaining its map', async () => {
        const { owner } = await admitted();
        const abort = new AbortController();
        const collected = collectNativeHelperExtensionPrompts(session, selection, abort.signal);
        let callback;
        await eventually(async () => { callback = (await rpc(owner, 'generation.prompts.poll', {})).body.result.callbacks[0]; return Boolean(callback); });
        abort.abort();
        expect(await collected).toEqual({});
        const ack = { callbackId: callback.callbackId, ok: true, value: { watermark: 0, extensionPrompts: { late: { value: 'Must not persist', position: 2, depth: 0, scan: false, role: 0 } } } };
        expect((await rpc(owner, 'generation.prompts.ack', ack)).body.result).toEqual({ accepted: false });
        expect((await rpc(owner, 'generation.prompts.ack', { ...ack, value: { watermark: 0 } })).body.result).toEqual({ accepted: false });
        const next = collectNativeHelperExtensionPrompts(session, selection);
        await eventually(async () => { callback = (await rpc(owner, 'generation.prompts.poll', {})).body.result.callbacks[0]; return Boolean(callback); });
        expect((await rpc(owner, 'generation.prompts.ack', { callbackId: callback.callbackId, ok: true, value: { watermark: 0 } })).body.result).toEqual({ accepted: true });
        expect(await next).toEqual({});
        expect(calls).toBe(0);
    });

    test.each(['false', 'rejection', 'nonboolean'])('async persistent filter %s cannot leak excluded Helper data or dispatch after rejection', async mode => {
        const { owner } = await admitted();
        const browser = sourceBrowser(owner, undefined, undefined, { async collectExtensionPrompts() {
            return { source: { value: 'Independent source contribution', position: 2, depth: 0, scan: false, role: 0 } };
        } });
        browser.helper.injectPrompts([{ id: 'async-conditional', content: 'Excluded async Helper prompt', filter: async () => {
            await Promise.resolve();
            if (mode === 'rejection') throw new Error('Helper predicate rejected');
            return mode === 'false' ? false : 'truthy';
        } }]);
        const started = await ordinary('Strict async filter');
        const result = await drained(started.body.requestId);
        if (mode === 'false') {
            expect(result).toMatchObject({ status: 'done', committed: true });
            expect(calls).toBe(1);
            expect(JSON.stringify(bodies[0].messages)).toContain('Independent source contribution');
            expect(JSON.stringify(bodies[0].messages)).not.toContain('Excluded async Helper prompt');
        } else {
            expect(result).toMatchObject({ status: 'error', committed: false, providerDispatched: false });
            expect(calls).toBe(0);
        }
    }, 15000);

    test('shares immediate browser registrations with ordinary HTTP previews and committed turns without replaying replaced or removed prompts', async () => {
        const { owner } = await admitted();
        const browser = sourceBrowser(owner);
        let filters = 0;
        const old = browser.helper.injectPrompts([{ id: 'browser-shared', content: 'Old browser prompt' }]);
        browser.helper.injectPrompts([{ id: 'browser-shared', content: 'Shared browser prompt', filter: async () => { filters++; return true; } }]);
        old.uninject(); old.uninject();
        browser.helper.injectPrompts([{ id: 'browser-hidden', content: 'Filtered browser prompt', filter: () => false }]);
        const preview = await request('/generations/preview', 'POST', { ...selection, input: 'Preview immediate registration' });
        expect(preview.status).toBe(200);
        expect(JSON.stringify(preview.body.messages)).toContain('Shared browser prompt');
        expect(JSON.stringify(preview.body.messages)).not.toContain('Old browser prompt');
        expect(JSON.stringify(preview.body.messages)).not.toContain('Filtered browser prompt');
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        browser.helper.uninjectPrompts(['browser-shared', 'browser-hidden']);
        expect(await collectNativeHelperExtensionPrompts(session, selection)).toEqual({});
        const registration = browser.calls.find(call => call.operation === 'generation.prompts.register');
        expect((await rpc(owner, registration.operation, registration.args)).status).toBe(200);
        expect(await collectNativeHelperExtensionPrompts(session, selection)).toEqual({});
        browser.helper.injectPrompts([{ id: 'browser-shared', content: 'Shared browser prompt', filter: async () => { filters++; return true; } }]);
        const started = await ordinary('Ordinary browser-injected turn');
        expect(await drained(started.body.requestId)).toMatchObject({ status: 'done', committed: true, acknowledged: true });
        expect(calls).toBe(1);
        expect(filters).toBe(2);
        expect(JSON.stringify(bodies[0].messages)).toContain('Shared browser prompt');
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).at(-1).mes).toBe('Reply');
    }, 15000);

    test.each([false, true])('external ordinary HTTP cancellation interrupts a browser persistent filter and preserves its owner (once=%s)', async once => {
        const { owner } = await admitted();
        const browser = sourceBrowser(owner);
        let release, entered, filters = 0;
        const enteredFilter = new Promise(resolve => { entered = resolve; });
        const suspended = new Promise(resolve => { release = resolve; });
        browser.helper.injectPrompts([{ id: 'browser-cancellable', content: 'Surviving browser injection', filter: async () => {
            if (++filters === 1) { entered(); await suspended; }
            return true;
        } }], { once });
        const started = await ordinary('Cancelled while browser filter waits');
        await enteredFilter;
        expect((await request(`/generations/${started.body.requestId}/cancel`, 'POST')).status).toBe(202);
        expect(await drained(started.body.requestId)).toMatchObject({ status: 'cancelled', cancelOutcome: 'cancelled', committed: false, acknowledged: true, providerDispatched: false });
        expect(calls).toBe(0);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        const acknowledgements = browser.calls.filter(call => call.operation === 'generation.prompts.ack').length;
        const next = await ordinary('After browser filter cancellation');
        expect(await drained(next.body.requestId)).toMatchObject({ status: 'done', committed: true });
        expect(calls).toBe(1);
        expect(filters).toBe(once ? 1 : 2);
        expect(JSON.stringify(bodies[0].messages).includes('Surviving browser injection')).toBe(!once);
        const beforeLate = browser.calls.filter(call => call.operation === 'generation.prompts.ack').length;
        expect(beforeLate).toBeGreaterThan(acknowledgements);
        release();
        await new Promise(resolve => setTimeout(resolve, 150));
        expect(browser.calls.filter(call => call.operation === 'generation.prompts.ack')).toHaveLength(beforeLate);
    }, 15000);

    test('ordinary HTTP preview disconnect cancels a suspended browser filter without consuming once registrations', async () => {
        const { owner } = await admitted();
        const browser = sourceBrowser(owner);
        let entered, release, filters = 0;
        const enteredFilter = new Promise(resolve => { entered = resolve; });
        const suspended = new Promise(resolve => { release = resolve; });
        browser.helper.injectPrompts([{ id: 'browser-preview', content: 'Preview survives disconnect', filter: async () => {
            if (++filters === 1) { entered(); await suspended; }
            return true;
        } }], { once: true });
        const controller = new AbortController();
        const preview = fetch(`${base}/api/v1/generations/preview`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...selection, input: 'Disconnected preview' }), signal: controller.signal });
        void preview.catch(() => {});
        await enteredFilter;
        controller.abort();
        await expect(preview).rejects.toThrow();
        await eventually(async () => (await rpc(owner, 'generation.prompts.poll', {})).body.result.callbacks.length === 0);
        const next = await request('/generations/preview', 'POST', { ...selection, input: 'Next preview' });
        expect(next.status).toBe(200);
        expect(JSON.stringify(next.body.messages)).toContain('Preview survives disconnect');
        expect(filters).toBe(2);
        expect(calls).toBe(0);
        expect(records()).toEqual([]);
        release();
    }, 15000);

    test.each(['GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data', 'js_generation_started', 'chat_completion_settings_ready'])('an external HTTP cancel settles a suspended browser %s listener without a late acknowledgement or replay', async eventName => {
        const { owner } = await admitted();
        let entered, release;
        const listenerEntered = new Promise(resolve => { entered = resolve; });
        const suspended = new Promise(resolve => { release = resolve; });
        const browser = sourceBrowser(owner, async event => { if (event === eventName) { entered(); await suspended; } });
        const result = browser.helper.generate({ generation_id: 'external-http-cancel', user_input: 'No dispatch from suspended source listener' });
        void result.catch(() => {});
        await listenerEntered;
        expect(records()).toHaveLength(1);
        const record = records()[0];
        expect((await request(`/generations/${record.requestId}/cancel`, 'POST')).status).toBe(202);
        await expect(result).rejects.toThrow();
        expect(await drained(record.requestId)).toMatchObject({ status: 'cancelled', providerDispatched: false, acknowledged: true });
        const beforeLate = browser.calls.filter(call => call.operation === 'generation.ack').length;
        release();
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(browser.calls.filter(call => call.operation === 'generation.ack')).toHaveLength(beforeLate);
        expect(browser.helper.stopGenerationById('external-http-cancel')).toBe(false);
        expect(browser.helper.stopAllGeneration()).toBe(true);
        const start = browser.calls.find(call => call.operation === 'generation.start');
        expect((await rpc(owner, start.operation, start.args)).status).toBe(200);
        expect(calls).toBe(0);
        expect(records()).toHaveLength(1);
    }, 15000);
    test('rejects an uncommitted collection watermark and observes duplicate prompt mutations without resurrecting removed content', async () => {
        const { owner } = await admitted();
        const registrationId = crypto.randomUUID();
        const registration = { sequence: 1, registrationId, prompts: [{ id: 'watermarked', content: 'Durably watermarked browser prompt' }] };
        const preview = request('/generations/preview', 'POST', { ...selection, input: 'Before prompt queue drains' });
        let barrier;
        await eventually(async () => {
            const observed = await rpc(owner, 'generation.prompts.poll', {});
            expect(observed.status).toBe(200);
            barrier = observed.body.result.callbacks.find(callback => callback.kind === 'barrier');
            return Boolean(barrier);
        });
        const ack = { callbackId: barrier.callbackId, ok: true, value: { watermark: 1, extensionPrompts: { rawSource: { value: 'Per-collection source watermark data', position: 2, depth: 0, scan: true, role: 0 } } } };
        expect((await rpc(owner, 'generation.prompts.ack', ack)).status).toBe(409);
        expect((await rpc(owner, 'generation.prompts.register', registration)).body.result).toEqual({ sequence: 1, registrationId });
        expect((await rpc(owner, 'generation.prompts.register', registration)).status).toBe(200);
        expect((await rpc(owner, 'generation.prompts.ack', ack)).body.result).toEqual({ accepted: true });
        const result = await preview;
        expect(result.status).toBe(200);
        expect(JSON.stringify(result.body.messages)).toContain('Durably watermarked browser prompt');
        expect(JSON.stringify(result.body.messages)).toContain('Per-collection source watermark data');
        expect((await rpc(owner, 'generation.prompts.ack', ack)).body.result).toEqual({ accepted: true });
        expect((await rpc(owner, 'generation.prompts.ack', { ...ack, value: { watermark: 0 } })).status).toBe(409);
        expect((await rpc(owner, 'generation.prompts.remove', { sequence: 3, ids: ['watermarked'] })).status).toBe(409);
        const removal = { sequence: 2, ids: ['watermarked'] };
        expect((await rpc(owner, 'generation.prompts.remove', removal)).body.result).toEqual({ sequence: 2 });
        expect((await rpc(owner, 'generation.prompts.remove', removal)).status).toBe(200);
        expect((await rpc(owner, 'generation.prompts.register', registration)).status).toBe(200);
        const collected = collectNativeHelperExtensionPrompts(session, selection);
        let callback;
        await eventually(async () => { callback = (await rpc(owner, 'generation.prompts.poll', {})).body.result.callbacks[0]; return Boolean(callback); });
        expect((await rpc(owner, 'generation.prompts.ack', { callbackId: callback.callbackId, ok: true, value: { watermark: 2 } })).status).toBe(200);
        expect(await collected).toEqual({});
        const waiting = collectNativeHelperExtensionPrompts(session, selection);
        await eventually(async () => (await rpc(owner, 'generation.prompts.poll', {})).body.result.callbacks.length === 1);
        stopTavernHelperBrowser(session, { ...identity(owner), realmDestroyed: true });
        expect(await waiting).toEqual({});
        expect((await request('/generations/preview', 'POST', { ...selection, input: 'After owner disposal' })).status).toBe(200);
        expect(calls).toBe(0);
    }, 15000);
});

describe('source browser independently consented sends', () => {
    const sendCapabilities = ['dom', 'network', 'data', 'generation', 'send'];
    function seedReply(message = 'Hello', options = {}) {
        fs.writeFileSync(path.join(directories.quickreplies, 'Sending.json'), JSON.stringify({ version: 2, name: 'Sending', disableSend: false, qrList: [{ label: 'go', message }], ...options }));
        const settings = readSettings(directories);
        settings.extension_settings.quickReplyV2 = { config: { setList: [{ set: 'Sending' }] } };
        writeSettings(directories, settings);
    }
    function ack(owner, invocationId, callback, result) {
        return rpc(owner, 'slash.ack', { invocationId, callbackId: callback.callbackId, revision: callback.revision, scopes: callback.scopes, closures: callback.closures, result });
    }
    async function next(owner, invocationId) {
        let result;
        await eventually(async () => {
            const response = await rpc(owner, 'slash.poll', { invocationId });
            expect(response.status).toBe(200);
            result = response.body.result;
            return result.state !== 'pending';
        });
        return result;
    }
    async function sourceSend(owner, command = '/run Sending.go') {
        const invocationId = crypto.randomUUID(), actions = [];
        expect((await rpc(owner, 'slash.start', { invocationId, command, commands: [] })).status).toBe(200);
        for (let count = 0; count < 8; count++) {
            const callback = await next(owner, invocationId);
            if (callback.state !== 'callback') return { invocationId, callback, actions };
            expect(callback.kind).toBe('composer'); actions.push(callback.action);
            if (callback.action === 'send') return { invocationId, callback, actions };
            const result = callback.action === 'open' ? { opened: true } : callback.action === 'substitute' ? callback.text : callback.action === 'write' ? { written: true } : '';
            expect((await ack(owner, invocationId, callback, result)).status).toBe(200);
        }
        throw new Error('Source send did not reach its callback.');
    }

    test('send is independent, off by default, and absent authority fails before draft or macro effects', async () => {
        seedReply('Hello {{incglobalvar::forbidden_source_send}}');
        const fixture = await admitted();
        expect(fixture.grant.capabilities).not.toContain('send');
        const pending = await sourceSend(fixture.owner);
        expect(pending.actions).toEqual(['open']);
        expect(pending.callback).toMatchObject({ state: 'error', error: { code: 'unsupported' } });
        expect(JSON.stringify(readSettings(directories))).not.toContain('forbidden_source_send');
        expect(calls).toBe(0); expect(records()).toEqual([]);
    });

    test.each([['dom', 'network', 'send'], ['dom', 'network', 'data', 'send']])('send grant rejects incomplete dependencies %j', async capabilities => {
        const mode = await request('/tavern-helper/runtime');
        expect((await request('/tavern-helper/runtime/mode', 'PUT', { mode: 'browser', expectedRevision: mode.body.revision })).status).toBe(200);
        const inspected = (await request(`/tavern-helper/browser/plan?${new URLSearchParams(selection)}`)).body;
        expect((await request('/tavern-helper/browser/grant', 'PUT', { selection, expectedRevision: inspected.grant.revision, expectedPlanDigest: inspected.planDigest, confirmExecution: true, capabilities })).status).toBe(422);
        expect(readBrowserExecutionOwner(session)).toBeNull(); expect(calls).toBe(0);
    });

    test('a completed QuickReply adapter grants no provider consent or billing authority', async () => {
        seedReply(); const { owner } = await admitted(sendCapabilities), pending = await sourceSend(owner);
        expect(pending.actions).toEqual(['open', 'substitute', 'write', 'send']);
        expect((await ack(owner, pending.invocationId, pending.callback, { handled: true })).status).toBe(200);
        expect((await next(owner, pending.invocationId)).state).toBe('done');
        expect(calls).toBe(0); expect(records()).toEqual([]);
    });

    test('forged sent:true acknowledgement never establishes consent, admission or billing', async () => {
        seedReply(); const { owner } = await admitted(sendCapabilities), pending = await sourceSend(owner);
        expect((await ack(owner, pending.invocationId, pending.callback, { sent: true, requestId: crypto.randomUUID() })).status).toBe(409);
        expect(calls).toBe(0); expect(records()).toEqual([]);
    });


    test('group canonical revision is checked inside its chat lock before dispatch or transcript writes', async () => {
        const fixture = selectedGroup(), providerSession = await prepareProviderSession(sourceRequest);
        const expectedTranscriptRevision = readGroupConversation(session, fixture.selection.groupId, fixture.selection.chatId).snapshot.revision;
        const input = { ...fixture.selection, type: 'normal', input: 'Pending group message', stream: true, overrides: {}, nativeContext: {}, expectedTranscriptRevision };
        const created = createGeneration({ handle: session.handle, directories, clientRequestId: crypto.randomUUID(), characterId: fixture.selection.groupId,
            chatId: fixture.selection.chatId, targetKind: 'group', type: 'normal', requestIdentity: input });
        const changed = [{ ...fixture.rows[0], mes: 'Different group transcript during admission' }];
        let worker;
        await withChatLock(fixture.file, async () => {
            worker = runGroupGeneration(sourceRequest, providerSession, created.record, input);
            await eventually(() => !created.record.drained);
            writeChat(fixture.file, changed);
        });
        await worker;
        expect(created.record).toMatchObject({ status: 'error', error: { code: 'conflict' }, providerDispatched: false, committed: false });
        expect(readChat(fixture.file)).toEqual(changed); expect(calls).toBe(0);
    });


    test.each(['normal', 'continue'])('locked canonical %s snapshot rejects mutation after admission without billing or clobbering', async type => {
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), expectedTranscriptRevision = readCharacterChatSnapshot(session, 'Aria', 'Chat').revision;
        const providerSession = await prepareProviderSession(sourceRequest);
        const input = { ...selection, type, input: type === 'normal' ? 'Pending' : '', stream: true, overrides: {}, nativeContext: {}, expectedTranscriptRevision };
        const created = createGeneration({ handle: session.handle, directories, clientRequestId: crypto.randomUUID(), ...selection, type, requestIdentity: input });
        const changed = [...initial.slice(0, -1), { ...initial.at(-1), mes: 'Different selected continuation target' }];
        let worker;
        await withChatLock(file, async () => {
            worker = runGeneration(sourceRequest, providerSession, created.record, input);
            await eventually(() => created.record.events.some(event => event.type === 'stage' && event.data.stage === 'loading'));
            writeChat(file, changed);
        });
        await worker;
        expect(created.record).toMatchObject({ status: 'error', providerDispatched: false, error: { code: 'conflict' }, committed: false });
        expect(readChat(file)).toEqual(changed); expect(calls).toBe(0);
    });

    test('valid exact-empty continuation uses the durable normal worker and preserves the selected assistant row', async () => {
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), providerSession = await prepareProviderSession(sourceRequest);
        const input = { ...selection, type: 'continue', input: '', stream: true, overrides: {}, nativeContext: {}, expectedTranscriptRevision: readCharacterChatSnapshot(session, 'Aria', 'Chat').revision };
        const created = createGeneration({ handle: session.handle, directories, clientRequestId: crypto.randomUUID(), ...selection, type: 'continue', requestIdentity: input });
        await runGeneration(sourceRequest, providerSession, created.record, input);
        expect(created.record).toMatchObject({ status: 'done', committed: true });
        const chat = readChat(file); expect(chat.filter(row => row.is_user)).toEqual([]);
        expect(chat.at(-1).mes).toContain('Greeting'); expect(chat.at(-1).mes).toContain('Reply'); expect(calls).toBe(1);
    });
});

describe('owned ordinary source-stream callback authority', () => {
    async function sourceService(allowLiveTranscript, options = {}) {
        fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(pngImageBytes, JSON.stringify({ name: 'Aria', description: 'Guide' })));
        const { owner } = await admitted(undefined, { serviceOnly: true });
        const service = direct(owner, { allowLiveTranscript, assertSend() {}, transcriptRevision: () => 'reviewed-source-transcript', async withOrdinaryTranscriptEffects(publish) { publish(); return allowLiveTranscript === true; }, ...options });
        const call = (operation, args) => service.dispatch(operation, args);
        const start = invocation({ type: 'normal', input: 'Question', dryRun: false }, 'sourceOrdinary');
        await call('generation.start', start);
        const consent = await drive(call, start, undefined, value => value.kind === 'sourceConsent');
        const binding = { invocationId: start.invocationId, callbackId: consent.callbackId };
        const prepared = await service.consent('prepare', binding);
        await service.consent('decide', { ...binding, approvalToken: prepared.approvalToken, approve: true });
        return { service, call, start };
    }

    test.each([undefined, false, true])('only explicit live-chat authority enables private stream callbacks: %s', async allowLiveTranscript => {
        const { service, call, start } = await sourceService(allowLiveTranscript), seen = [];
        const result = await drive(call, start, async callback => {
            seen.push(callback);
            if (callback.kind === 'sourceStream') {
                expect(allowLiveTranscript).toBe(true);
                const record = service.macroCallback({ invocationId: start.invocationId, callbackId: callback.callbackId });
                expect(record).toMatchObject({ workerActive: true, committed: false });
                if (callback.payload.phase === 'start') {
                    expect(callback.payload.messages.map(message => message.mes)).toEqual(['Literal source question', '...']);
                    expect(callback.payload.from).toBe(1);
                    await expect(acknowledge(call, start.invocationId, callback, 'not void')).rejects.toMatchObject({ code: 'validation' });
                }
                if (callback.payload.phase === 'finish') return { text: 'Source processed', reasoning: 'Source reasoning', reasoningDuration: 1, reasoningType: 'model', timeToFirstToken: 3, swipes: [] };
                return undefined;
            }
            return eventAck(callback);
        });
        expect(result.error).toBeUndefined();
        expect(result).toMatchObject({ state: 'done', result: 'Reply', observation: { committed: true, drained: true } });
        const callbacks = seen.filter(value => value.kind === 'sourceStream');
        expect(callbacks.map(value => value.payload.phase)).toEqual(allowLiveTranscript ? ['start', 'packet', 'packet', 'finish'] : []);
        expect(seen.filter(value => value.event === 'stream_token_received').map(value => value.args)).toEqual(allowLiveTranscript ? [] : [['Reply'], ['Reply']]);
        expect(seen.filter(value => value.kind === 'sourceOutput')).toHaveLength(allowLiveTranscript ? 1 : 2);
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).at(-1).mes).toBe(allowLiveTranscript ? 'Source processed' : 'Reply');
    });

    test('committed source transcript ACK drains through a serialized publication lease', async () => {
        let state = Promise.resolve();
        const serialize = operation => {
            const result = state.then(operation);
            state = result.then(() => undefined, () => undefined);
            return result;
        };
        const { call, start } = await sourceService(true, {
            checkPlan: () => serialize(() => undefined),
            withOrdinaryPostCommit: (_record, operation) => serialize(operation),
        });
        const transcript = await drive(call, start, value => value.kind === 'sourceStream' && value.payload.phase === 'finish'
            ? { text: 'Reply', reasoning: 'Plan', reasoningDuration: 1, timeToFirstToken: 0, swipes: [] } : eventAck(value), value => value.kind === 'sourceTranscript');
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).at(-1).mes).toBe('Reply');
        await expect(acknowledge(call, start.invocationId, transcript)).resolves.toEqual({ acknowledged: true });
        expect(await drive(call, start)).toMatchObject({ state: 'done', result: 'Reply', observation: { committed: true, drained: true } });
        expect(calls).toBe(1);
    }, 5000);

    test('source stream finish ACK strictly validates fields before accepting processed text and metadata', async () => {
        const { call, start } = await sourceService(true);
        const callback = await drive(call, start, undefined, value => value.kind === 'sourceStream' && value.payload.phase === 'finish');
        const result = { text: 'Processed', reasoning: 'Thought', reasoningDuration: 2, timeToFirstToken: 0, tokenCount: 5, swipes: [{ text: 'Alternative', extra: { reasoning: 'Alternate thought', reasoning_type: 'parsed', reasoning_duration: 2 } }] };
        for (const malformed of [undefined, 'text', { ...result, reasoningDuration: -1 }, { ...result, tokenCount: 1.5 }, { ...result, timeToFirstToken: -1 }, { ...result, reasoningType: 'unknown' }, { ...result, unexpected: true }, { ...result, swipes: [{ text: 'Alternate', unexpected: true }] }, { ...result, swipes: [{ text: 'Alternate', extra: { tool_calls: [{ id: 'forged' }] } }] }, { ...result, swipes: [{ text: 'Alternate', extra: { reasoning_duration: -1 } }] }]) {
            await expect(acknowledge(call, start.invocationId, callback, malformed)).rejects.toMatchObject({ code: 'validation' });
            expect(await poll(call, start.invocationId)).toEqual(callback);
            expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        }
        await acknowledge(call, start.invocationId, callback, result);
        await acknowledge(call, start.invocationId, callback, result);
        expect(await drive(call, start)).toMatchObject({ state: 'done', observation: { committed: true } });
        const saved = readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl')).at(-1);
        expect(saved).toMatchObject({ mes: 'Processed', extra: { reasoning: 'Thought', reasoning_duration: 2, token_count: 5, time_to_first_token: 0 }, swipes: ['Processed', 'Alternative'] });
        expect(saved.swipe_info[1].extra).toMatchObject({ reasoning: 'Alternate thought', reasoning_type: 'parsed', reasoning_duration: 2 });
    });

    test.each(['start', 'packet', 'finish'])('cancelling owned source %s rejects its late ACK and macro authority without transcript publication', async phase => {
        const { service, call, start } = await sourceService(true);
        const callback = await drive(call, start, undefined, value => value.kind === 'sourceStream' && value.payload.phase === phase);
        const binding = { invocationId: start.invocationId, callbackId: callback.callbackId };
        expect(service.macroCallback(binding)).toMatchObject({ workerActive: true });
        expect(await call('generation.cancel', start)).toMatchObject({ stopped: true });
        expect(() => service.macroCallback(binding)).toThrow();
        const late = phase === 'finish' ? { text: 'Late', reasoning: 'Late', reasoningDuration: 1, timeToFirstToken: 1, swipes: [] } : undefined;
        await expect(acknowledge(call, start.invocationId, callback, late)).rejects.toMatchObject({ code: 'conflict' });
        expect(await drive(call, start)).toMatchObject({ state: 'error' });
        expect(readChat(path.join(directories.chats, 'Aria', 'Chat.jsonl'))).toEqual(initial);
        expect(calls).toBe(phase === 'start' ? 0 : 1);
    });
});

describe('ordinary live transcript publication', () => {
    const consentRoute = '/tavern-helper/browser/generation/consent/';
    function configureOrdinary() {
        const settings = configureQuietContext();
        fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(pngImageBytes, JSON.stringify({ name: 'Aria', description: 'Native character' })));
        Object.assign(settings.oai_settings, { stream_openai: false, n: 1 });
        writeSettings(directories, settings);
        providerRoute = (_request, response) => response.json({ choices: [{ index: 0, message: { content: 'Reply', reasoning_content: 'Plan' }, finish_reason: 'stop' }] });
    }
    async function begin(owner, call, type = 'normal') {
        const start = invocation({ type, input: 'Question', dryRun: false }, 'sourceOrdinary');
        await call('generation.start', start);
        const callback = await drive(call, start, undefined, value => value.kind === 'sourceConsent');
        const binding = { ...identity(owner), invocationId: start.invocationId, callbackId: callback.callbackId };
        const prepared = await request(consentRoute + 'prepare', 'POST', binding);
        expect(prepared.status).toBe(200);
        expect((await request(consentRoute + 'decide', 'POST', { ...binding, approvalToken: prepared.body.approvalToken, approve: true })).status).toBe(200);
        return start;
    }

    test.each(['normal', 'regenerate', 'continue', 'swipe'])('verified live %s suffix permits another explicit ordinary invocation', async type => {
        configureOrdinary();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send', 'live-chat']), call = caller(owner);
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl');
        let oldBinding;
        for (let turn = 0; turn < 2; turn++) {
            const before = readChat(file), start = await begin(owner, call, turn === 0 ? 'normal' : type), seen = [];
            const result = await drive(call, start, async callback => {
                seen.push(callback.event ?? callback.kind);
                if (callback.kind === 'sourceTranscript') {
                    const saved = readChat(file), from = Math.max(0, before.length - 2);
                    expect(callback.payload).toEqual({ from, messages: saved.slice(from + 1), metadata: saved[0].chat_metadata,
                        messageIndex: saved.length - 2, type: turn === 0 ? 'normal' : type, fromStream: false });
                    const binding = { invocationId: start.invocationId, callbackId: callback.callbackId };
                    for (const value of [callback.payload, {}, 'forged receipt', null]) {
                        expect((await rpc(owner, 'generation.ack', { ...binding, ok: true, value })).status).toBe(400);
                    }
                    const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
                    expect((await rpc(owner, 'macro.commit', { scope: 'chat', expectedRevision: snapshot.chat.revision, variables: snapshot.chat.variables })).body.error?.code).toBe('conflict');
                    if (oldBinding) expect((await rpc(owner, 'macro.commit', { scope: 'global', expectedRevision: snapshot.global.revision, variables: { forbidden: true }, generation: oldBinding })).body.error?.code).toBe('conflict');
                    for (const scope of ['chat', 'global']) {
                        const committed = await rpc(owner, 'macro.commit', { scope, expectedRevision: snapshot[scope].revision,
                            variables: { ...snapshot[scope].variables, ordinaryPublication: turn + 1 }, generation: binding });
                        expect(committed).toMatchObject({ status: 200, body: { status: 'done', result: { requiresReview: false } } });
                    }
                    oldBinding = binding;
                }
                if (type === 'normal' && callback.event === 'message_received') {
                    const saved = await request('/tavern-helper/browser/requests', 'POST', { ...identity(owner), requestId: crypto.randomUUID(), type: 'save', patch: { ordinaryLifecycle: turn + 1 } });
                    expect(saved).toMatchObject({ status: 200, body: { result: { settings: { ordinaryLifecycle: turn + 1 } } } });
                    const avatar = (await rpc(owner, 'avatar-ui.snapshot', {})).body.result;
                    expect((await rpc(owner, 'avatar-ui.geometry', { id: 'zoomFor_Aria', geometry: { top: turn + 1 }, expectedRevision: avatar.revision })).body.result.movingUIState.zoomFor_Aria.top).toBe(turn + 1);
                }
                return eventAck(callback);
            });
            expect(result).toMatchObject({ state: 'done', result: type === 'continue' && turn === 1 ? 'Literal source questionReply' : 'Reply', observation: { committed: true, drained: true } });
            expect(result).not.toHaveProperty('requiresReview');
            const lifecycle = seen.slice(seen.indexOf('sourceTranscript'));
            expect(lifecycle).toEqual(['sourceTranscript', ...(turn === 0 || type === 'normal' || type === 'continue' ? ['message_sent', 'user_message_rendered'] : []), 'message_received', 'character_message_rendered', 'generation_ended']);
            expect((await rpc(owner, 'macro.snapshot', {})).status).toBe(200);
            await call('generation.start', start);
            expect(await poll(call, start.invocationId)).toEqual(result);
            const record = await drained(result.observation.requestId);
            expect(record.snapshot.requiresReview).not.toBe(true);
            expect(readChat(file)[0].chat_metadata.variables.ordinaryPublication).toBe(turn + 1);
            if (type === 'normal' && turn === 0) {
                const settings = readSettings(directories); settings.power_user.waifuMode = !settings.power_user.waifuMode; writeSettings(directories, settings);
                fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(pngImageBytes, JSON.stringify({ name: 'Aria', description: 'Changed after worker settlement' })));
                expect((await rpc(owner, 'macro.snapshot', {})).status).toBe(200);
            }
        }
        expect(calls).toBe(2);
        expect(readSettings(directories).extension_settings.variables.global.ordinaryPublication).toBe(2);
    }, 15_000);

    test('ordinary publication without live approval retires without sending transcript or lifecycle callbacks', async () => {
        configureOrdinary();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send']), call = caller(owner);
        const start = await begin(owner, call), seen = [];
        const result = await drive(async (operation, args) => {
            const response = await rpc(owner, operation, args); expect(response.status).toBe(200); return response.body.result;
        }, start, value => { seen.push(value.event ?? value.kind); return eventAck(value); });
        expect(result).toMatchObject({ state: 'done', result: 'Reply', requiresReview: true, observation: { committed: true } });
        for (const event of ['sourceTranscript', 'message_sent', 'user_message_rendered', 'message_received', 'character_message_rendered', 'generation_ended']) expect(seen).not.toContain(event);
        expect((await rpc(owner, 'generation.start', invocation({ type: 'normal', input: 'Another', dryRun: false }, 'sourceOrdinary'))).status).toBe(409);
        expect(calls).toBe(1);
    }, 15_000);

    test.each(['cancel', 'render failure', 'event failure', 'settings drift', 'catalog drift'])('committed ordinary result survives %s and fences further work', async action => {
        configureOrdinary();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send', 'live-chat']), call = caller(owner);
        const start = await begin(owner, call);
        const callback = await drive(call, start, undefined, value => action === 'event failure' ? value.event === 'message_received' : value.kind === 'sourceTranscript');
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), saved = readChat(file);
        expect(saved.at(-1).mes).toBe('Reply');
        if (action === 'cancel') expect(await call('generation.cancel', start)).toMatchObject({ stopped: true });
        else if (action.endsWith('failure')) await call('generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: false, error: 'Source browser rendering failed' });
        else {
            if (action === 'settings drift') {
                const settings = readSettings(directories); settings.power_user.waifuMode = !settings.power_user.waifuMode; writeSettings(directories, settings);
            } else fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(pngImageBytes, JSON.stringify({ name: 'Aria', description: 'Changed outside publication' })));
            expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true })).status).toBe(409);
        }
        const record = await drained(records()[0].requestId);
        expect(record).toMatchObject({ status: 'done', committed: true, snapshot: { requiresReview: true, sourceOrdinaryResult: { text: 'Reply' } } });
        const observed = await rpc(owner, 'generation.poll', { invocationId: start.invocationId });
        expect(observed).toMatchObject({ status: 200, body: { result: { state: 'done', result: 'Reply', requiresReview: true, observation: { committed: true, drained: true } } } });
        expect((await rpc(owner, 'generation.ack', { invocationId: start.invocationId, callbackId: callback.callbackId, ok: true })).status).toBe(409);
        expect((await rpc(owner, 'generation.start', start)).status).toBe(409);
        expect(readChat(file)).toEqual(saved); expect(calls).toBe(1);
        clearGenerations();
        expect(getGeneration(record.requestId, session.handle, directories)).toMatchObject({ status: 'done', committed: true, snapshot: { requiresReview: true } });
    }, 15_000);

    test.each(['settings', 'catalog', 'global variables'])('an authorized global macro save cannot absorb external %s drift during publication', async kind => {
        configureOrdinary();
        const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send', 'live-chat']), call = caller(owner);
        const start = await begin(owner, call);
        const callback = await drive(call, start, undefined, value => value.kind === 'sourceTranscript');
        const file = path.join(directories.chats, 'Aria', 'Chat.jsonl'), saved = readChat(file);
        const snapshot = (await rpc(owner, 'macro.snapshot', {})).body.result;
        if (kind === 'catalog') fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(pngImageBytes, JSON.stringify({ name: 'Aria', description: 'Outside macro publication' })));
        else {
            const settings = readSettings(directories);
            if (kind === 'settings') settings.power_user.waifuMode = !settings.power_user.waifuMode;
            else settings.extension_settings.variables = { ...settings.extension_settings.variables, global: { externalWinner: true } };
            writeSettings(directories, settings);
        }
        const response = await rpc(owner, 'macro.commit', { scope: 'global', expectedRevision: snapshot.global.revision,
            variables: { ...snapshot.global.variables, mustNotSave: true }, generation: { invocationId: start.invocationId, callbackId: callback.callbackId } });
        expect(response.body.error?.code).toBe('conflict');
        expect(readSettings(directories).extension_settings.variables?.global?.mustNotSave).toBeUndefined();
        if (kind === 'global variables') expect(readSettings(directories).extension_settings.variables.global).toEqual({ externalWinner: true });
        expect(readChat(file)).toEqual(saved);
        const record = await drained(records()[0].requestId);
        expect(record).toMatchObject({ status: 'done', committed: true, snapshot: { requiresReview: true } });
        expect((await rpc(owner, 'generation.poll', { invocationId: start.invocationId })).body.result).toMatchObject({ state: 'done', result: 'Reply', requiresReview: true });
        expect((await rpc(owner, 'generation.start', start)).status).toBe(409);
    }, 15_000);
});

test.each([true, false])('ordinary source group requires independent native consent per member and preserves partial commits (second=%s)', async secondApproval => {
    configureQuietContext();
    const group = selectedGroup();
    group.group.activation_strategy = 1; group.group.disabled_members = [];
    fs.writeFileSync(group.groupFile, JSON.stringify(group.group));
    const settings = readSettings(directories); settings.oai_settings.stream_openai = false; writeSettings(directories, settings);
    providerRoute = (_request, response) => response.json({ choices: [{ index: 0, message: { content: `Member reply ${calls}` }, finish_reason: 'stop' }] });
    const attachment = { url: '/user/files/group-notes.txt', name: 'group-notes.txt', size: 11, created: 123 };
    fs.writeFileSync(path.join(directories.files, attachment.name), 'Group notes');
    const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send', 'live-chat'], { selection: group.selection });
    const call = caller(owner), start = invocation({ type: 'regenerate', input: 'Stale input', dryRun: false }, 'sourceOrdinary');
    const seen = [], receipts = [], grants = [];
    let inputCount = 0;
    const reply = value => {
        seen.push(value.event ?? value.kind);
        if (value.kind === 'sourceGroupInput') return 'Actual group question';
        if (value.kind === 'sourceOrdinaryInput') return inputCount++ === 0 ? { input: 'Actual group question', files: [attachment] } : '';
        if (value.kind === 'sourceGroupContinue') return false;
        if (value.kind === 'sourceTranscript') { receipts.push(value.payload); return undefined; }
        return eventAck(value);
    };
    await call('generation.start', start);
    for (let index = 0; index < 2; index++) {
        const pending = await drive(call, start, reply, value => value.kind === 'sourceConsent');
        expect(pending).toMatchObject({ state: 'callback', kind: 'sourceConsent' });
        expect(calls).toBe(index);
        const binding = { ...identity(owner), invocationId: start.invocationId, callbackId: pending.callbackId };
        const prepared = await request('/tavern-helper/browser/generation/consent/prepare', 'POST', binding);
        expect(prepared.status).toBe(200);
        expect(prepared.body).toMatchObject({ type: 'normal', text: index === 0 ? 'Actual group question' : '', target: { kind: 'group', id: 'group', chatId: 'GroupChat' } });
        const decision = { ...binding, approvalToken: prepared.body.approvalToken, approve: index === 0 || secondApproval };
        const decided = await request('/tavern-helper/browser/generation/consent/decide', 'POST', decision);
        expect(decided.status).toBe(200);
        grants.push(decision);
    }
    const result = await drive(call, start, reply);
    expect(calls).toBe(secondApproval ? 2 : 1);
    expect(result).toMatchObject({ state: secondApproval ? 'done' : 'error', observation: { committed: true, drained: true } });
    const saved = readChat(group.file);
    expect(saved.filter(row => row.is_user).map(row => row.mes)).toEqual(['Actual group question']);
    expect(saved.find(row => row.is_user).extra.files).toEqual([attachment]);
    expect(bodies.every(body => body.messages.some(row => typeof row.content === 'string' && row.content.includes('Group notes')))).toBe(true);
    expect(saved.filter(row => row.mes?.startsWith('Member reply')).map(row => row.original_avatar)).toEqual(secondApproval ? ['Aria.png', 'Bea.png'] : ['Aria.png']);
    expect(receipts).toHaveLength(secondApproval ? 2 : 1);
    expect(seen.filter(value => value === 'group_member_drafted')).toHaveLength(2);
    expect(group.records()).toHaveLength(1);
    expect(getGeneration(group.records()[0].requestId, session.handle, directories).groupProgress.completed).toHaveLength(secondApproval ? 2 : 1);
    expect(grants[0].approvalToken).not.toBe(grants[1].approvalToken);
    await request('/tavern-helper/browser/generation/consent/decide', 'POST', grants[0]);
    expect(calls).toBe(secondApproval ? 2 : 1);
}, 30_000);

test.each(['connection', 'commands'])('ordinary source group final nested %s exit returns undefined live and after journal restore without losing the first commit', async boundary => {
    configureQuietContext();
    const group = selectedGroup({ headerless: false });
    Object.assign(group.group, { activation_strategy: 1, disabled_members: [] });
    fs.writeFileSync(group.groupFile, JSON.stringify(group.group));
    const settings = readSettings(directories); settings.oai_settings.stream_openai = false; writeSettings(directories, settings);
    providerRoute = (_request, response) => response.json({ choices: [{ index: 0, message: { content: 'Aria committed reply' }, finish_reason: 'stop' }] });
    const { owner } = await admitted(['dom', 'network', 'data', 'generation', 'send', 'live-chat'], { selection: group.selection });
    const call = caller(owner), start = invocation({ type: 'normal', input: 'Question', dryRun: false }, 'sourceOrdinary');
    const connections = [], drafted = [], receipts = [];
    let commands = 0, inputs = 0;
    const reply = value => {
        if (value.kind === 'sourceGroupInput') return 'Question';
        if (value.kind === 'sourceOrdinaryCommands') return ++commands === 3 && boundary === 'commands';
        if (value.kind === 'sourceConnection') { const connected = boundary !== 'connection' || connections.length < 2; connections.push(connected); return connected; }
        if (value.kind === 'sourceOrdinaryInput') { inputs++; return 'Question'; }
        if (value.kind === 'sourceGroupContinue') return false;
        if (value.kind === 'sourceTranscript') receipts.push(value.payload);
        if (value.event === 'group_member_drafted') drafted.push(value.args);
        return eventAck(value);
    };
    await call('generation.start', start);
    const pending = await drive(call, start, reply, value => value.kind === 'sourceConsent');
    const binding = { ...identity(owner), invocationId: start.invocationId, callbackId: pending.callbackId };
    const prepared = await request('/tavern-helper/browser/generation/consent/prepare', 'POST', binding);
    expect(prepared.status).toBe(200);
    expect((await request('/tavern-helper/browser/generation/consent/decide', 'POST', { ...binding, approvalToken: prepared.body.approvalToken, approve: true })).status).toBe(200);
    const result = await drive(call, start, reply);
    expect(result).toMatchObject({ state: 'done', sourceOrdinaryUndefined: true, observation: { committed: true, drained: true } });
    expect(result).not.toHaveProperty('result'); expect(result).not.toHaveProperty('sourceOrdinary');
    expect(connections).toEqual(boundary === 'connection' ? [true, true, false] : [true, true]);
    expect(commands).toBe(3); expect(inputs).toBe(1); expect(calls).toBe(1);
    expect(drafted).toEqual([[0], [1]]); expect(receipts).toHaveLength(1);
    const saved = readChat(group.file);
    expect(saved.slice(1).map(row => [row.name, row.mes])).toEqual([['Aria', 'Group greeting at index zero'], ['User', 'Question'], ['Aria', 'Aria committed reply']]);
    expect(saved[0].chat_metadata.variables.initial).toBe('kept');
    const record = await drained(result.observation.requestId);
    expect(record).toMatchObject({ status: 'done', committed: true, text: 'Aria committed reply', snapshot: { sourceGroupReturnedUndefined: true, sourceOrdinaryResult: { text: 'Aria committed reply' } }, groupProgress: { sourceSkippedMembers: ['Bea.png'], completed: [{ member: 'Aria.png', messageIndex: 3 }] } });
    clearGenerations();
    const restored = direct(owner, { selection: group.selection }), repeat = (operation, args) => restored.dispatch(operation, args);
    await repeat('generation.start', start);
    const observed = await poll(repeat, start.invocationId);
    expect(observed).toMatchObject({ state: 'done', sourceOrdinaryUndefined: true, observation: { requestId: record.requestId, committed: true, drained: true } });
    expect(observed).not.toHaveProperty('result'); expect(observed).not.toHaveProperty('sourceOrdinary');
    expect(getGeneration(record.requestId, session.handle, directories)).toMatchObject({ text: 'Aria committed reply', snapshot: { sourceGroupReturnedUndefined: true, sourceOrdinaryResult: { text: 'Aria committed reply' } } });
    expect(calls).toBe(1); expect(readChat(group.file)).toEqual(saved);
}, 15_000);
