import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { parseHTML } from 'linkedom';
import { afterEach, beforeAll, beforeEach, expect, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { DEFAULT_USER, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { write as writeCard } from '../dist/src/character-card-parser.js';
import { assertClientToolsProfile, claimClientToolBatch, claimClientToolCall, clientToolCatalogDigest, clientToolRecursionLimit, declineClientToolBatch, formatToolInvocationMessage, submitClientToolCallResult, submitClientToolResults, validateClientTools, runCompletionWithClientTools } from '../dist/src/headless/client-tools.js';
import { beginGeneration, cancel, clearGenerations, createGeneration, endGeneration, getGeneration, snapshot } from '../dist/src/headless/generation-store.js';
import { prepareProviderSession } from '../dist/src/headless/provider.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { serverDirectory } from '../dist/src/server-directory.js';

let root, server, session, request, record, packet, running;
let packets;
let directories;
let repeatTools;
let multipleToolCalls;
const tools = [{ type: 'function', function: { name: 'lookup', description: 'Look up a record', parameters: { type: 'object' } } }];

test('client tool eligibility rejects provider formats that cannot receive OpenAI tool definitions', () => {
    for (const source of ['claude', 'makersuite', 'vertexai', 'perplexity']) {
        expect(() => assertClientToolsProfile({ settings: { main_api: 'openai', oai_settings: { chat_completion_source: source, function_calling: true } } }, { type: 'normal', tools })).toThrow('supported OpenAI-compatible Chat Completion provider');
    }
    expect(() => assertClientToolsProfile({ settings: { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', function_calling: true } } }, { type: 'normal', tools })).not.toThrow();
});

test('source tool recursion setting accepts 1..50 and falls back safely', () => {
    expect(clientToolRecursionLimit({ oai_settings: { tool_call_recurse_limit: 1 } })).toBe(1);
    expect(clientToolRecursionLimit({ oai_settings: { tool_call_recurse_limit: 50 } })).toBe(50);
    expect(clientToolRecursionLimit({ oai_settings: { tool_call_recurse_limit: 0 } })).toBe(5);
    expect(clientToolRecursionLimit({ oai_settings: { tool_call_recurse_limit: 51 } })).toBe(5);
    expect(clientToolRecursionLimit({ oai_settings: { tool_call_recurse_limit: '5' } })).toBe(5);
});
const frame = value => `data: ${JSON.stringify(value)}\n\n`;
beforeAll(() => setConfigFilePath(path.join(serverDirectory, 'default/config.yaml')));
beforeEach(async () => {
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-client-tools-'));
    directories = { ...Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)])), root };
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    const png = fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png'));
    fs.writeFileSync(path.join(directories.characters, 'role.png'), writeCard(png, JSON.stringify({ name: 'Role', description: 'A guide', first_mes: 'Hello' }), { preserveSpec: true }));
    fs.mkdirSync(path.join(directories.chats, 'role'));
    fs.writeFileSync(path.join(directories.chats, 'role/chat.jsonl'), JSON.stringify({ chat_metadata: {} }) + '\n');
    packets = [];
    repeatTools = false;
    multipleToolCalls = false;
    const app = express();
    app.use(express.json());
    app.post('/v1/chat/completions', (req, res) => {
        packets.push(req.body);
        const toolReply = packets.length === 1 || repeatTools;
        const calls = [{ index: 0, id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"query":"hello"}' } },
            ...(multipleToolCalls ? [{ index: 1, id: 'call-2', type: 'function', function: { name: 'lookup', arguments: '{"query":"world"}' } }] : [])];
        const delta = toolReply ? { tool_calls: calls } : { content: 'Found the answer.' };
        res.type('text/event-stream').end(frame({ choices: [{ delta }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }) + frame({ choices: [{ delta: {}, finish_reason: toolReply ? 'tool_calls' : 'stop' }] }) + 'data: [DONE]\n\n');
    });
    app.use((req, _res, next) => { req.user = { profile: { ...DEFAULT_USER, handle: 'owner' }, directories }; next(); });
    app.use('/api/v1', router);
    server = await new Promise(done => { const value = app.listen(0, '127.0.0.1', () => done(value)); });
    const url = `http://127.0.0.1:${server.address().port}/v1`;
    writeSettings(directories, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_url: url,
        custom_model: 'gpt-4', openai_max_context: 4096, openai_max_tokens: 100, function_calling: true } });
    request = { user: { directories, profile: { ...DEFAULT_USER, handle: 'owner' } }, headers: {} };
    session = await prepareProviderSession(request);
    packet = { chat_completion_source: 'custom', custom_url: url, model: 'gpt-4', max_tokens: 100, messages: [{ role: 'user', content: 'Question' }] };
    record = createGeneration({ handle: 'owner', clientRequestId: 'caller', characterId: 'role', chatId: 'chat', type: 'normal', directories: { root } }).record;
    beginGeneration(record);
    running = null;
});
afterEach(async () => {
    if (running) { cancel(record); await running.catch(() => {}); }
    endGeneration(record);
    clearGenerations();
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.SILLYTAVERN_API_V1_ENABLED;
});
async function startBatch() {
    running = runCompletionWithClientTools(request, packet, record, session, tools);
    running.catch(() => {});
    for (let i = 0; i < 200 && !record.toolBatches?.length; i++) await new Promise(done => setTimeout(done, 10));
    expect(record.toolBatches).toHaveLength(1);
    return record.toolBatches[0];
}
test('waits for an exact claim and ordered results before a single follow-up, with duplicate receipts idempotent', async () => {
    const settings = readSettings(directories);
    settings.oai_settings.custom_include_body = JSON.stringify({ messages: [{ role: 'user', content: 'Wrong context' }], tools: [{ type: 'function', function: { name: 'wrong' } }], functions: [{ name: 'legacy' }], reasoning_effort: 'vendor', verbosity: 'vendor', stop: ['CUSTOM'] });
    settings.oai_settings.custom_exclude_body = JSON.stringify(['messages', 'tools', 'tool_choice']);
    writeSettings(directories, settings);
    session = await prepareProviderSession(request);
    Object.assign(packet, { model: 'gpt-5', reasoning_effort: 'low', verbosity: 'high', stop: ['END'] });
    const batch = await startBatch();
    expect(batch.status).toBe('awaiting_approval');
    expect(batch.catalogRevision).toBe(clientToolCatalogDigest(tools));
    expect(packets).toHaveLength(1);
    expect(packets[0].tools).toEqual(tools);
    expect(packets[0].messages).toEqual(packet.messages);
    expect(packets[0].tool_choice).toBe('auto');
    expect(packets[0].functions).toBeUndefined();
    expect(() => claimClientToolBatch(record, batch.id, { expectedRevision: 'stale', executionId: 'exec' })).toThrow('proposal changed');
    const input = { expectedRevision: batch.revision, executionId: 'exec', catalogRevision: batch.catalogRevision };
    expect(() => claimClientToolBatch(record, batch.id, { ...input, catalogRevision: undefined })).toThrow('catalogRevision');
    expect(() => claimClientToolBatch(record, batch.id, { ...input, catalogRevision: 'not-a-digest' })).toThrow('catalogRevision');
    expect(() => claimClientToolBatch(record, batch.id, { ...input, catalogRevision: '0'.repeat(64) })).toThrow('catalog changed');
    expect(batch.status).toBe('awaiting_approval');
    expect(() => submitClientToolResults(record, batch.id, { ...input, results: [] })).toThrow();
    expect(claimClientToolBatch(record, batch.id, input)).toMatchObject({ idempotent: false, batchAuthorized: true, dispatchAuthorized: false });
    expect(claimClientToolBatch(record, batch.id, input)).toMatchObject({ idempotent: true, batchAuthorized: true, dispatchAuthorized: false });
    expect(() => claimClientToolBatch(record, batch.id, { ...input, executionId: 'another' })).toThrow('already claimed');
    expect(() => submitClientToolResults(record, batch.id, { ...input, results: [{ id: 'call-1', attemptId: 'attempt-1', result: 'Found', isError: false }] })).toThrow('individual durable attempt');
    expect(() => submitClientToolCallResult(record, batch.id, { ...input, callId: 'call-1', attemptId: 'attempt-1', result: 'Found', isError: false })).toThrow('no matching durable call attempt');
    expect(claimClientToolCall(record, batch.id, { ...input, callId: 'call-1', attemptId: 'attempt-1' }).dispatchAuthorized).toBe(true);
    expect(claimClientToolCall(record, batch.id, { ...input, callId: 'call-1', attemptId: 'attempt-1' })).toMatchObject({ idempotent: true, dispatchAuthorized: false });
    expect(() => claimClientToolCall(record, batch.id, { ...input, callId: 'call-1', attemptId: 'attempt-2' })).toThrow('already has a durable attempt');
    expect(submitClientToolCallResult(record, batch.id, { ...input, callId: 'call-1', attemptId: 'attempt-1', result: 'Found', isError: false }).idempotent).toBe(false);
    expect(submitClientToolCallResult(record, batch.id, { ...input, callId: 'call-1', attemptId: 'attempt-1', result: 'Found', isError: false }).idempotent).toBe(true);
    expect(submitClientToolResults(record, batch.id, { ...input, results: [{ id: 'call-1', attemptId: 'attempt-1', result: 'Found', isError: false }] }).idempotent).toBe(true);
    const completed = await running;
    expect(completed.text).toBe('Found the answer.');
    expect(completed.toolRows[0].extra.tool_invocations[0]).toMatchObject({ id: 'call-1', name: 'lookup', result: 'Found', error: false });
    expect(packets).toHaveLength(2);
    for (const body of packets) expect(body).toMatchObject({ reasoning_effort: 'low', verbosity: 'high', stop: ['END'] });
    expect(record.usage).toEqual({ promptTokens: 20, completionTokens: 4, totalTokens: 24 });
    expect(record.usageByCall).toHaveLength(2);
    expect(packets[1].messages.slice(-2)).toEqual([
        { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"query":"hello"}' } }] },
        { role: 'tool', tool_call_id: 'call-1', content: 'Found' },
    ]);
    expect(() => submitClientToolCallResult(record, batch.id, { ...input, callId: 'call-1', attemptId: 'attempt-1', result: 'Changed', isError: false })).toThrow('different result');
});
test('requires a durable attempt and receipt for every call before continuing', async () => {
    multipleToolCalls = true;
    const batch = await startBatch();
    const input = { expectedRevision: batch.revision, executionId: 'multi-exec', catalogRevision: batch.catalogRevision };
    claimClientToolBatch(record, batch.id, input);
    expect(claimClientToolCall(record, batch.id, { ...input, callId: 'call-1', attemptId: 'attempt-one' })).toMatchObject({ dispatchAuthorized: true });
    expect(() => claimClientToolCall(record, batch.id, { ...input, callId: 'call-2', attemptId: 'attempt-one' })).toThrow('different tool call');
    expect(claimClientToolCall(record, batch.id, { ...input, callId: 'call-2', attemptId: 'attempt-two' })).toMatchObject({ dispatchAuthorized: true });
    const first = { ...input, callId: 'call-1', attemptId: 'attempt-one', result: 'First', isError: false };
    expect(submitClientToolCallResult(record, batch.id, first)).toMatchObject({ batchCompleted: false, batch: { status: 'executing' } });
    expect(() => submitClientToolResults(record, batch.id, { ...input, results: [
        { id: 'call-1', result: 'First', isError: false }, { id: 'call-2', result: 'Second', isError: false },
    ] })).toThrow('attemptId');
    expect(submitClientToolCallResult(record, batch.id, first).idempotent).toBe(true);
    const second = { ...input, callId: 'call-2', attemptId: 'attempt-two', result: 'Second', isError: false };
    expect(submitClientToolCallResult(record, batch.id, second)).toMatchObject({ batchCompleted: true, batch: { status: 'completed' } });
    expect(() => submitClientToolCallResult(record, batch.id, { ...second, result: 'Changed' })).toThrow('different result');
    const completed = await running;
    expect(completed.toolRows[0].extra.tool_invocations).toMatchObject([
        { id: 'call-1', result: 'First' }, { id: 'call-2', result: 'Second' },
    ]);
    expect(packets).toHaveLength(2);
});
test('declining an unclaimed proposal stops continuation and repeated decline is idempotent', async () => {
    const batch = await startBatch();
    const input = { expectedRevision: batch.revision };
    expect(declineClientToolBatch(record, batch.id, input).idempotent).toBe(false);
    expect(declineClientToolBatch(record, batch.id, input).idempotent).toBe(true);
    await expect(running).rejects.toMatchObject({ code: 'confirmation_required' });
    expect(packets).toHaveLength(1);
});
test('cancellation retains an execution claim and prevents continuation or fresh claims', async () => {
    const batch = await startBatch();
    const input = { expectedRevision: batch.revision, executionId: 'exec', catalogRevision: batch.catalogRevision };
    claimClientToolBatch(record, batch.id, input);
    claimClientToolCall(record, batch.id, { ...input, callId: 'call-1', attemptId: 'attempt-1' });
    cancel(record);
    await expect(running).rejects.toMatchObject({ code: 'unknown' });
    expect(snapshot(record).toolBatches[0]).toMatchObject({ status: 'executing', executionId: 'exec' });
    expect(() => submitClientToolCallResult(record, batch.id, { ...input, callId: 'call-1', attemptId: 'attempt-1', result: 'Found', isError: false })).toThrow('no live generation worker');
    expect(packets).toHaveLength(1);
    endGeneration(record);
    clearGenerations();
    const restored = getGeneration(record.requestId, 'owner', { root });
    expect(snapshot(restored).toolBatches[0].executionId).toBe('exec');
    expect(() => claimClientToolBatch(restored, batch.id, { ...input, executionId: 'new-exec' })).toThrow('no live generation worker');
});
test('cancellation releases a suspended tool callback without a provider follow-up', async () => {
    let entered;
    const ready = new Promise(resolve => { entered = resolve; });
    running = runCompletionWithClientTools(request, packet, record, session, tools, undefined, async () => {
        entered();
        await new Promise(() => {});
    });
    const outcome = expect(running).rejects.toMatchObject({ code: 'unknown' });
    await ready;
    cancel(record);
    await outcome;
    expect(packets).toHaveLength(1);
    expect(record.toolBatches[0].status).toBe('awaiting_approval');
});

test('saved invocation details parse JSON, group names and keep untrusted text inert without changing metadata', () => {
    const attack = '</code></pre><img src=x onerror=alert(1)>&';
    const calls = [
        { name: 'lookup', displayName: attack, parameters: '{"query":"hello"}', result: JSON.stringify({ found: attack }), displayMessage: 'Progress only' },
        { name: 'lookup', displayName: attack, parameters: 'not JSON', result: 'false' },
        { name: '__proto__', parameters: 'null', result: '0' },
    ];
    const before = structuredClone(calls);
    const { document } = parseHTML(formatToolInvocationMessage(calls));
    expect(document.querySelector('details').hasAttribute('open')).toBe(false);
    expect(document.querySelector('summary').textContent).toBe(`Tool calls: ${attack} (2), __proto__`);
    expect(document.querySelector('code.language-json').textContent).toBe(JSON.stringify([
        { ...calls[0], parameters: { query: 'hello' }, result: { found: attack } },
        { ...calls[1], result: false },
        { ...calls[2], parameters: null, result: 0 },
    ], null, 2));
    expect(document.querySelector('img,script')).toBeNull();
    expect(calls).toEqual(before);
    expect(formatToolInvocationMessage([])).toBe('');
});

test.each([false, true])('presentation metadata keeps invocation protocol history (stealth=%s)', async stealth => {
    running = runCompletionWithClientTools(request, packet, record, session, tools, { lookup: { displayName: 'Record lookup', stealth } }, async batch => {
        const input = { expectedRevision: batch.revision, executionId: 'presentation', catalogRevision: batch.catalogRevision, callId: 'call-1', attemptId: 'presentation-attempt' };
        claimClientToolBatch(record, batch.id, input);
        claimClientToolCall(record, batch.id, input);
        const receipt = { ...input, result: 'Found', isError: false, displayMessage: 'Looking up hello' };
        expect(() => submitClientToolCallResult(record, batch.id, { ...receipt, displayMessage: '😀'.repeat(1025) })).toThrow('display message');
        submitClientToolCallResult(record, batch.id, receipt);
        expect(submitClientToolCallResult(record, batch.id, receipt).idempotent).toBe(true);
        expect(() => submitClientToolCallResult(record, batch.id, { ...receipt, displayMessage: 'Changed' })).toThrow('different result');
    });
    const completed = await running;
    expect(completed.toolRows).toEqual([expect.objectContaining({ mes: stealth ? '' : expect.stringContaining('<summary>Tool calls: Record lookup</summary>'), extra: expect.objectContaining({ tool_invocations: [expect.objectContaining({ name: 'lookup', displayName: 'Record lookup', result: 'Found' })] }) })]);
    expect(packets[1].messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'call-1', content: 'Found' });
});
test('catalog bounds and duplicate function identities are rejected', () => {
    expect(validateClientTools(tools)).toEqual(tools);
    expect(() => validateClientTools([...tools, ...tools])).toThrow('unique function');
    expect(() => validateClientTools([{ type: 'function', function: { name: 'invalid name', parameters: {} } }])).toThrow();
    expect(clientToolCatalogDigest(tools)).toBe(crypto.createHash('sha256').update(JSON.stringify(tools)).digest('hex'));
    const keyOrder = [{ 10: 'ten', 2: 'two', 1: 'one', a: 'last', 0: 'zero' }];
    expect(clientToolCatalogDigest(keyOrder)).toBe(crypto.createHash('sha256').update(JSON.stringify(keyOrder)).digest('hex'));
    expect(() => validateClientTools([{ type: 'function', function: { name: 'huge', parameters: { type: 'x'.repeat(262_145) } } }])).toThrow('256 KiB');
});
test('restoring an in-flight claimed journal yields an inspectable unknown outcome without execution authority', async () => {
    const batch = await startBatch();
    const input = { expectedRevision: batch.revision, executionId: 'exec', catalogRevision: batch.catalogRevision };
    claimClientToolBatch(record, batch.id, input);
    claimClientToolCall(record, batch.id, { ...input, callId: 'call-1', attemptId: 'attempt-1' });
    const journal = path.join(root, 'api-v1-generations', `${record.requestId}.json`);
    const interruptedBytes = fs.readFileSync(journal);
    cancel(record);
    await running.catch(() => {});
    endGeneration(record);
    clearGenerations();
    fs.writeFileSync(journal, interruptedBytes);
    const restored = getGeneration(record.requestId, 'owner', { root });
    expect(snapshot(restored)).toMatchObject({ status: 'unknown', drained: true, acknowledged: false,
        toolBatches: [{ status: 'executing', executionId: 'exec', calls: [{ attemptId: 'attempt-1', status: 'executing' }] }] });
    expect(claimClientToolBatch(restored, batch.id, input).dispatchAuthorized).toBe(false);
    expect(claimClientToolCall(restored, batch.id, { ...input, callId: 'call-1', attemptId: 'attempt-1' }).dispatchAuthorized).toBe(false);
    expect(() => submitClientToolCallResult(restored, batch.id, { ...input, callId: 'call-1', attemptId: 'attempt-1', result: 'Found', isError: false }))
        .toThrow('no live generation worker');
    expect(packets).toHaveLength(1);
});

test('the configured source recursion limit bounds repeated tool calls', async () => {
    session.settings.oai_settings.tool_call_recurse_limit = 1;
    repeatTools = true;
    await startBatch();
    const batch = record.toolBatches[0];
    const input = { expectedRevision: batch.revision, executionId: 'exec-limit-one', catalogRevision: batch.catalogRevision };
    claimClientToolBatch(record, batch.id, input);
    claimClientToolCall(record, batch.id, { ...input, callId: 'call-1', attemptId: 'attempt-limit-one' });
    submitClientToolCallResult(record, batch.id, { ...input, callId: 'call-1', attemptId: 'attempt-limit-one', result: 'Found', isError: false });
    await expect(running).rejects.toThrow('recursion limit');
    expect(record.toolBatches).toHaveLength(1);
    expect(packets).toHaveLength(2);
});
test('the source recursion limit bounds tool execution and subsequent provider calls', async () => {
    repeatTools = true;
    let batch = await startBatch();
    for (let index = 0; index < 5; index++) {
        const input = { expectedRevision: batch.revision, executionId: `exec-${index}`, catalogRevision: batch.catalogRevision };
        claimClientToolBatch(record, batch.id, input);
        claimClientToolCall(record, batch.id, { ...input, callId: 'call-1', attemptId: `attempt-${index}` });
        submitClientToolCallResult(record, batch.id, { ...input, callId: 'call-1', attemptId: `attempt-${index}`, result: 'Found', isError: false });
        if (index < 4) {
            for (let attempt = 0; attempt < 200 && record.toolBatches.length < index + 2; attempt++) await new Promise(done => setTimeout(done, 10));
            batch = record.toolBatches[index + 1];
            expect(batch).toBeDefined();
        }
    }
    await expect(running).rejects.toThrow('recursion limit');
    expect(record.toolBatches).toHaveLength(5);
    expect(packets).toHaveLength(6);
});
test('the public generation entry commits ordered ST invocation history and a reply after explicit receipts', async () => {
    cancel(record);
    endGeneration(record);
    const settings = readSettings(directories);
    settings.oai_settings.custom_include_body = 'routing: "{{char}}/{{incvar::private_yaml_calls}}/{{incglobalvar::private_yaml_calls}}"';
    writeSettings(directories, settings);
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    async function api(route, input, expected = 200) {
        const response = await fetch(base + route, input === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
        const body = await response.json();
        expect({ status: response.status, error: body.error ?? null }).toEqual({ status: expected, error: null });
        return body;
    }
    const input = { characterId: 'role', chatId: 'chat', clientRequestId: 'api-caller', type: 'normal', input: 'Question', tools };
    const preview = await api('/generations/preview', input);
    expect(preview.providerRequest.tools).toEqual(tools);
    expect(packets).toHaveLength(0);
    expect(readSettings(directories).extension_settings?.variables?.global?.private_yaml_calls).toBeUndefined();
    const accepted = await api('/generations', input, 202);
    let state;
    for (let i = 0; i < 200; i++) {
        state = await api(`/generations/${accepted.requestId}`);
        if (state.toolBatches?.length) break;
        await new Promise(done => setTimeout(done, 10));
    }
    expect(state.toolBatches).toHaveLength(1);
    const batch = state.toolBatches[0];
    expect(batch.catalogRevision).toBe(clientToolCatalogDigest(tools));
    expect((await api('/generations', input, 202)).idempotent).toBe(true);
    const action = { expectedRevision: batch.revision, executionId: 'api-execution', catalogRevision: batch.catalogRevision };
    const route = `/generations/${accepted.requestId}/tool-batches/${batch.id}`;
    const mismatch = await fetch(base + `${route}/claim`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...action, catalogRevision: '0'.repeat(64) }) });
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toMatchObject({ error: { code: 'conflict' } });
    expect(await api(`${route}/claim`, action)).toMatchObject({ batchAuthorized: true, dispatchAuthorized: false });
    const callRoute = `${route}/calls`;
    const callInput = { ...action, callId: 'call-1', attemptId: 'api-attempt' };
    expect(await api(`${callRoute}/attempt`, callInput)).toMatchObject({ idempotent: false, dispatchAuthorized: true });
    expect(await api(`${callRoute}/attempt`, callInput)).toMatchObject({ idempotent: true, dispatchAuthorized: false });
    const resultInput = { ...callInput, result: 'Found record', isError: false };
    expect(await api(`${callRoute}/result`, resultInput)).toMatchObject({ batchCompleted: true, batch: { status: 'completed' } });
    expect(await api(`${callRoute}/result`, resultInput)).toMatchObject({ idempotent: true });
    for (let i = 0; i < 200; i++) {
        state = await api(`/generations/${accepted.requestId}`);
        if (state.drained) break;
        await new Promise(done => setTimeout(done, 10));
    }
    expect(state).toMatchObject({ status: 'done', committed: true, drained: true });
    const rows = fs.readFileSync(path.join(directories.chats, 'role/chat.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    expect(rows[1]).toMatchObject({ is_user: true, mes: 'Question' });
    expect(rows[2]).toMatchObject({ is_system: true, extra: { tool_invocations: [{ id: 'call-1', result: 'Found record' }] } });
    expect(rows[3]).toMatchObject({ is_user: false, mes: 'Found the answer.' });
    const nextPreview = await api('/generations/preview', { characterId: 'role', chatId: 'chat', type: 'normal', input: 'Next' });
    expect(nextPreview.messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'tool', tool_call_id: 'call-1', content: 'Found record' }),
        expect.objectContaining({ role: 'assistant', content: 'Found the answer.' }),
    ]));
    expect(packets).toHaveLength(2);
    expect(packets.map(body => body.routing)).toEqual(['Role/1/1', 'Role/1/1']);
    expect(rows[0].chat_metadata.variables.private_yaml_calls).toBe(1);
    expect(readSettings(directories).extension_settings.variables.global.private_yaml_calls).toBe(1);
});
