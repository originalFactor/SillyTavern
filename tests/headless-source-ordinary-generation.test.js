import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { encoding_for_model } from 'tiktoken';
import { afterEach, beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import { createSourceOrdinaryGeneration } from '../dist/src/headless/source-ordinary-generation.js';
import { createSourceQuietGeneration } from '../dist/src/headless/source-quiet-generation.js';
import { runGeneration } from '../dist/src/headless/runtime.js';
import { PROVIDER_PROFILES } from '../dist/src/headless/provider-connections.js';
import { cancel, clearGenerations, createGeneration, getGeneration } from '../dist/src/headless/generation-store.js';
import { createSession, readChat, readSettings, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { write as writePng } from '../dist/src/character-card-parser.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { SourceImageJimp as Jimp } from '../dist/src/headless/source-image-codecs.js';
import { silentWav, tinyWebm, dataUrl } from './fixtures/source-av.js';

const initial = [{ chat_metadata: {} }, { name: 'Aria', is_user: false, mes: 'Greeting' }];
const config = { type: 'normal', input: 'Question', dryRun: false };
const ordinarySchema = { name: 'ordinary_result', value: { type: 'object', properties: { answer: { type: 'string' } } } };
let root, directories, request, server, calls, bridges, records, file, bodies, providerFailure, providerText, providerEnvelope, providerSse, forceSse, onProviderRequest, imageBytes, imageUrl;
beforeAll(async () => {
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    imageBytes = await new Jimp({ width: 8, height: 4, color: 0x4b8fdfff }).getBuffer('image/png');
    imageUrl = `data:image/png;base64,${imageBytes.toString('base64')}`;
});
beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-source-ordinary-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Aria', description: 'Guide' })));
    fs.mkdirSync(path.join(directories.chats, 'Aria'), { recursive: true });
    file = path.join(directories.chats, 'Aria', 'Chat.jsonl');
    writeChat(file, initial);
    calls = 0; bridges = []; records = []; bodies = []; providerFailure = false;
    providerText = 'Reply'; providerEnvelope = undefined; providerSse = undefined; forceSse = false; onProviderRequest = undefined;
    const app = express();
    app.use(express.json({ limit: '8mb' }));
    app.post(/.*/, (req, res) => {
        calls++;
        bodies.push(req.body);
        onProviderRequest?.();
        if (providerFailure) { res.status(503).json({ error: { message: 'Unavailable' } }); return; }
        if (!req.body.stream && !forceSse) { res.json(providerEnvelope ?? { choices: [{ index: 0, message: { role: 'assistant', content: providerText }, finish_reason: 'stop' }] }); return; }
        if (providerSse !== undefined) { res.type('text/event-stream').end(providerSse); return; }
        res.type('text/event-stream').end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: providerText } }] })}\n\ndata: [DONE]\n\n`);
    });
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    request = { user: { directories, profile: { handle: 'source-ordinary-owner' } }, headers: {} };
    writeSettings(directories, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_url: `http://127.0.0.1:${server.address().port}/v1`, custom_model: 'gpt-4' } });
});
afterEach(async () => {
    for (const bridge of bridges) bridge.dispose();
    jest.restoreAllMocks();
    clearGenerations();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
});
function owner({ onEmit, selected = { characterId: 'Aria', chatId: 'Chat' }, cleanUpMessage = async text => text, ...options } = {}) {
    const events = [];
    const host = {
        session: () => createSession(request), selection: () => ({ ...selected }),
        assertActive() {}, diagnostic() {}, applyMacroLike: text => text,
        async emit(event, args) { events.push({ event, args }); await onEmit?.(event, args); },
    };
    const authorizeDispatch = jest.fn(async () => {});
    const bridge = createSourceOrdinaryGeneration(host, request, { callerKey: randomUUID(), onAdmission: record => records.push(record), authorizeDispatch, ...options,
        async cleanUpMessage(text, type, reasoning, swipeStream, streamFinal) {
            const result = await (streamFinal ? cleanUpMessage(text, type, undefined, undefined, streamFinal)
                : swipeStream !== undefined ? cleanUpMessage(text, type, undefined, swipeStream)
                    : reasoning === undefined ? cleanUpMessage(text, type) : cleanUpMessage(text, type, reasoning));
            return reasoning === undefined ? result : { text: result, reasoning };
        },
    });
    bridges.push(bridge);
    return { ...bridge, events, authorizeDispatch };
}

test.each([false, true])('source impersonate stream=%s writes only the owned composer with the user prompt and no reply lifecycle', async streaming => {
    const settings = readSettings(directories);
    Object.assign(settings.oai_settings, { stream_openai: streaming, n: 3 });
    writeSettings(directories, settings);
    providerText = 'User: *Draft';
    const before = fs.readFileSync(file, 'utf8'), inputs = [];
    const cleanUpMessage = jest.fn(async text => text.replace(/^User: /, ''));
    const processCommands = jest.fn(async () => false), takeInput = jest.fn(), transcript = jest.fn(), onSourceStream = jest.fn();
    const bridge = owner({ cleanUpMessage, processCommands, takeInput, withTranscriptEffects: transcript, onSourceStream, onImpersonateInput: async text => { inputs.push(text); } });
    const result = await bridge.generate({ type: 'impersonate', input: 'Retained draft', options: { quiet_prompt: 'Write as the user', quietToLoud: true }, dryRun: false });
    expect(String(result)).toBe(streaming ? 'User: *Draft' : '*Draft');
    expect(result.messageChunk).toBe('*Draft'); expect(result.fromStream).toBe(streaming ? true : undefined);
    expect(inputs).toEqual(streaming ? ['', '*Draft*', '*Draft'] : ['*Draft']);
    expect(bodies[0]).not.toHaveProperty('n');
    expect(readSettings(directories).oai_settings.n).toBe(3);
    expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('from the point of view of User');
    expect(bodies[0].messages.map(row => row.content).join('\n')).toContain('Write as the user');
    expect(bodies[0].messages.map(row => row.content).join('\n')).not.toContain('Retained draft');
    expect(processCommands).toHaveBeenCalledTimes(1); expect(takeInput).not.toHaveBeenCalled();
    expect(onSourceStream).not.toHaveBeenCalled(); expect(transcript).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(bridge.events.filter(row => ['message_sent', 'user_message_rendered', 'message_received', 'character_message_rendered', 'impersonate_ready', 'generation_ended'].includes(row.event))).toEqual([
        { event: 'impersonate_ready', args: [streaming ? 'User: *Draft' : '*Draft'] }, { event: 'generation_ended', args: [1] },
    ]);
    expect(bridge.authorizeDispatch).toHaveBeenCalledTimes(1);
    expect(records[0]).toMatchObject({ status: 'done', committed: false, drained: true, text: '*Draft', snapshot: { messageIndex: null, text: '*Draft' } });
});

test.each(['missing adapter', 'decline', 'cancel', 'lost input', 'ready cancellation'])('source impersonate fences %s without a transcript row or automatic replay', async mode => {
    const settings = readSettings(directories); settings.oai_settings.stream_openai = false; writeSettings(directories, settings);
    const before = fs.readFileSync(file, 'utf8'), inputs = [];
    const bridge = owner({
        onImpersonateInput: mode === 'missing adapter' ? undefined : async text => { inputs.push(text); if (mode === 'lost input') throw Error('Lost composer receipt'); },
        authorizeDispatch: async () => { if (mode === 'decline') throw Error('Declined'); if (mode === 'cancel') cancel(records[0]); },
        onEmit(event) { if (mode === 'ready cancellation' && event === 'impersonate_ready') cancel(records[0]); },
    });
    await expect(bridge.generate({ type: 'impersonate', input: '', dryRun: false })).rejects.toBeDefined();
    expect(calls).toBe(['lost input', 'ready cancellation'].includes(mode) ? 1 : 0);
    expect(inputs).toEqual(['lost input', 'ready cancellation'].includes(mode) ? ['Reply'] : []);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(bridge.events.some(row => ['message_received', 'character_message_rendered', 'generation_ended'].includes(row.event))).toBe(false);
    if (records.length) expect(records[0].committed).toBe(false);
});

test.each([false, true])('source group impersonate keeps header=%s and drafts exactly one random member including muted members', async header => {
    const group = ordinaryGroup({ header, disabled: ['Bea.png'] }), before = fs.readFileSync(group.chatFile, 'utf8');
    const settings = readSettings(directories); settings.oai_settings.n = 3; writeSettings(directories, settings);
    jest.spyOn(Math, 'random').mockReturnValue(0.75);
    const inputs = [], takeInput = jest.fn(), autoContinue = jest.fn(async () => true);
    const bridge = owner({ selected: group.selected, takeInput, shouldAutoContinue: autoContinue, onImpersonateInput: async text => { inputs.push(text); } });
    const result = await bridge.generate({ type: 'impersonate', input: '', dryRun: false });
    expect(String(result)).toBe('Reply'); expect(calls).toBe(1); expect(inputs.at(-1)).toBe('Reply');
    expect(bodies[0]).not.toHaveProperty('n');
    expect(bridge.events.filter(row => row.event === 'group_member_drafted').map(row => row.args)).toEqual([[1]]);
    expect(bridge.events.filter(row => row.event === 'generation_started').map(row => row.args[0])).toEqual(['impersonate', 'impersonate']);
    expect(takeInput).not.toHaveBeenCalled(); expect(autoContinue).not.toHaveBeenCalled();
    expect(fs.readFileSync(group.chatFile, 'utf8')).toBe(before);
    expect(records[0]).toMatchObject({ status: 'done', committed: false, drained: true, groupProgress: { members: ['Bea.png'], completed: [] } });
});

test.each([false, true])('source impersonation command interruption=%s preserves composer without transcript handoff', async interrupted => {
    const before = fs.readFileSync(file), takeInput = jest.fn(), inputs = [];
    const processCommands = jest.fn(async () => interrupted);
    const bridge = owner({ takeInput, processCommands, onImpersonateInput: async text => { inputs.push(text); } });
    const result = await bridge.generate({ type: 'impersonate', input: '/stale input', dryRun: false });
    expect(processCommands).toHaveBeenCalledTimes(1); expect(takeInput).not.toHaveBeenCalled();
    expect(fs.readFileSync(file)).toEqual(before);
    expect(calls).toBe(interrupted ? 0 : 1);
    expect(inputs.at(-1)).toBe(interrupted ? undefined : 'Reply');
    if (interrupted) { expect(result).toBeUndefined(); expect(records).toEqual([]); expect(bridge.events.map(row => row.event)).toEqual(['generation_started']); }
    else expect(String(result)).toBe('Reply');
});

test.each(['normal', 'regenerate', 'continue', 'swipe', 'impersonate'].flatMap(type => [false, true].map(dryRun => ({ type, dryRun }))))('source offline $type dryRun=$dryRun preserves pending input and assembly boundaries', async ({ type, dryRun }) => {
    const hasBackendConnection = jest.fn(async () => false), takeInput = jest.fn(async () => 'Must not consume');
    const f = owner({ hasBackendConnection, takeInput, onImpersonateInput: async () => { throw Error('Offline preview must not write input'); } });
    await expect(f.generate({ ...config, type, dryRun })).resolves.toBeUndefined();
    expect(hasBackendConnection).toHaveBeenCalledTimes(dryRun ? 0 : 1); expect(takeInput).not.toHaveBeenCalled();
    expect(f.events.some(item => item.event === 'chat_completion_prompt_ready')).toBe(dryRun);
    expect(records).toEqual([]); expect(calls).toBe(0); expect(readChat(file)).toEqual(initial); expect(f.authorizeDispatch).not.toHaveBeenCalled();
});

test.each(['dispose', 'conversation'])('source connection observation fences late %s before consuming input', async action => {
    let release, entered; const ready = new Promise(resolve => entered = resolve), pending = new Promise(resolve => release = resolve);
    const selected = { characterId: 'Aria', chatId: 'Chat' }, takeInput = jest.fn();
    const f = owner({ selected, takeInput, hasBackendConnection: () => { entered(); return pending; } });
    const result = f.generate(config); void result.catch(() => {}); await ready;
    if (action === 'dispose') f.dispose(); else selected.chatId = 'Changed';
    release(true); await expect(result).rejects.toThrow(action === 'dispose' ? 'disposed' : 'conversation changed');
    expect(takeInput).not.toHaveBeenCalled(); expect(records).toEqual([]); expect(calls).toBe(0); expect(readChat(file)).toEqual(initial);
});

test.each([null, 0, 'false', {}])('invalid source connection result rejects before input or admission (%#)', async value => {
    const takeInput = jest.fn(), f = owner({ hasBackendConnection: async () => value, takeInput });
    await expect(f.generate(config)).rejects.toThrow('must return a boolean');
    expect(takeInput).not.toHaveBeenCalled(); expect(records).toEqual([]); expect(calls).toBe(0);
});

test('final source settings cancellation prevents consent, provider and transcript publication', async () => {
    const publication = jest.fn(async publish => publish());
    const bridge = owner({
        onEmit(event) { if (event === 'chat_completion_settings_ready') cancel(records[0]); },
        withTranscriptEffects: publication,
    });
    await expect(bridge.generate(config)).rejects.toMatchObject({ code: 'conflict' });
    expect(bridge.events.map(value => value.event)).toEqual(expect.arrayContaining(['generation_started', 'GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data', 'chat_completion_settings_ready']));
    expect(bridge.authorizeDispatch).not.toHaveBeenCalled();
    expect(publication).not.toHaveBeenCalled();
    expect(calls).toBe(0);
    expect(records[0]).toMatchObject({ status: 'cancelled', providerDispatched: false, committed: false, drained: true });
    expect(readChat(file)).toEqual(initial);
});

test('unapproved source provider work fails without a provider request or transcript row', async () => {
    const authorizeDispatch = jest.fn(async () => { throw new Error('Trusted parent declined.'); });
    const bridge = owner({ authorizeDispatch });
    await expect(bridge.generate(config)).rejects.toBeDefined();
    expect(authorizeDispatch).toHaveBeenCalledTimes(1);
    expect(calls).toBe(0);
    expect(records[0]).toMatchObject({ providerDispatched: false, committed: false, drained: true });
    expect(readChat(file)).toEqual(initial);
});

test('cancellation while parent consent is pending does not dispatch after a late approval', async () => {
    let admitted;
    let approve;
    const awaitingConsent = new Promise(resolve => { admitted = resolve; });
    const consent = new Promise(resolve => { approve = resolve; });
    const bridge = owner({ authorizeDispatch: async () => { admitted(); await consent; } });
    const pending = bridge.generate(config);
    const result = expect(pending).rejects.toMatchObject({ code: 'conflict' });
    await awaitingConsent;
    cancel(records[0]);
    approve();
    await result;
    expect(calls).toBe(0);
    expect(readChat(file)).toEqual(initial);
});

test('successful ordinary work returns its exact saved suffix before source-index lifecycle events', async () => {
    let requiresReview = false;
    const bridge = owner({ withTranscriptEffects: async publish => {
        expect(readChat(file)).toEqual(initial);
        const receipt = publish(), saved = readChat(file);
        expect(receipt).toEqual({ from: 0, messages: saved.slice(1), metadata: saved[0].chat_metadata, messageIndex: 2, type: 'normal', fromStream: false });
        expect(saved.slice(-2).map(message => message.mes)).toEqual(['Question', 'Reply']);
        expect(records[0]).toMatchObject({ status: 'done', committed: true });
        requiresReview = true;
    } });
    const streamed = await bridge.generate(config);
    expect(streamed).toEqual(expect.any(String));
    expect(String(streamed)).toBe('Reply');
    expect(streamed.messageChunk).toBe('Reply');
    expect(streamed.fromStream).toBe(true);
    expect(Object.getOwnPropertyDescriptor(streamed, 'messageChunk')).toMatchObject({ enumerable: false, writable: false, configurable: false });
    expect(Object.getOwnPropertyDescriptor(streamed, 'fromStream')).toMatchObject({ enumerable: false, writable: false, configurable: false });
    expect(requiresReview).toBe(true);
    expect(bridge.authorizeDispatch).toHaveBeenCalledTimes(1);
    expect(bridge.authorizeDispatch.mock.calls[0][0]).toMatchObject({ type: 'normal', input: 'Question', record: { clientRequestId: records[0].clientRequestId } });
    expect(calls).toBe(1);
    expect(bridge.events.filter(({ event }) => ['message_sent', 'user_message_rendered', 'message_received', 'character_message_rendered', 'generation_ended'].includes(event))).toEqual([
        { event: 'message_sent', args: [1] }, { event: 'user_message_rendered', args: [1] },
        { event: 'message_received', args: [2, 'normal'] }, { event: 'character_message_rendered', args: [2, 'normal'] },
        { event: 'generation_ended', args: [3] },
    ]);
});

test('an admitted caller key is observation only, never an automatic provider replay', async () => {
    const callerKey = randomUUID();
    await owner({ callerKey }).generate(config);
    const duplicate = owner({ callerKey });
    await expect(duplicate.generate(config)).rejects.toMatchObject({ code: 'conflict' });
    expect(duplicate.authorizeDispatch).not.toHaveBeenCalled();
    expect(calls).toBe(1);
    expect(readChat(file).slice(-2).map(message => message.mes)).toEqual(['Question', 'Reply']);
});

test.each(['normal', 'regenerate', 'continue', 'swipe'].flatMap(type => [false, true].map(dryRun => ({ type, dryRun }))))('ordinary Chat Completion ignores text-only and group-only options without changing its prompt: %j', async ({ type, dryRun }) => {
    const baseline = owner(), quiet_prompt = 'Control {{char}}';
    const value = { ...config, type, input: type === 'normal' ? config.input : '', dryRun, options: { quiet_prompt } };
    await baseline.generate(value);
    const prompt = baseline.events.find(row => row.event === 'generate_after_data').args[0].prompt;
    writeChat(file, initial);
    const before = readSettings(directories), bridge = owner();
    const options = { quiet_prompt, force_name2: true, quietToLoud: true, force_chid: 999999, quietName: '{{incglobalvar::ignored_name}}', ...(dryRun ? { jsonSchema: { unsupported: '{{incglobalvar::ignored_schema}}' }, depth: 999999 } : {}) };
    await bridge.generate({ ...value, options });
    expect(bridge.events.find(row => row.event === 'generate_after_data').args[0].prompt).toEqual(prompt);
    const { quietName: _quietName, jsonSchema: _jsonSchema, depth: _depth, ...eventOptions } = options;
    expect(bridge.events.filter(row => ['generation_started', 'GENERATION_AFTER_COMMANDS'].includes(row.event)).map(row => row.args)).toEqual([[type, eventOptions, dryRun], [type, eventOptions, dryRun]]);
    expect(readSettings(directories)).toEqual(before);
    expect(JSON.stringify(readChat(file))).not.toContain('ignored_name');
    expect(JSON.stringify(bridge.events)).not.toContain('ignored_schema');
    expect(calls).toBe(dryRun ? 0 : 2);
    if (dryRun) { expect(readChat(file)).toEqual(initial); expect(records).toEqual([]); expect(bridge.authorizeDispatch).not.toHaveBeenCalled(); }
    else { expect(bodies[1].messages).toEqual(bodies[0].messages); expect(bridge.authorizeDispatch).toHaveBeenCalledTimes(1); expect(records.at(-1)).toMatchObject({ status: 'done', committed: true }); }
});

test.each([
    { ...config, input: '/echo not ordinary text' },
])('unsupported source flow fails before admission: %j', async unsupported => {
    const bridge = owner();
    await expect(bridge.generate(unsupported)).rejects.toMatchObject({ code: 'unsupported' });
    expect(records).toEqual([]);
    expect(calls).toBe(0);
    expect(readChat(file)).toEqual(initial);
});

test.each(['normal', 'regenerate', 'continue', 'swipe'].flatMap(type => [0, 1].map(depth => ({ type, depth }))))('nonstream ordinary schema returns JSON without publishing a %j reply', async ({ type, depth }) => {
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = false;
    writeSettings(directories, settings);
    providerEnvelope = { choices: [{ index: 0, message: { role: 'assistant', content: '  { "answer": "Reply" }\n', reasoning_content: 'Provider thought' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } };
    const publication = jest.fn(async publish => publish()), onUnblocked = jest.fn(() => {
        expect(records[0]).toMatchObject({ status: 'done', committed: false, drained: true });
    });
    const bridge = owner({ withTranscriptEffects: publication, onUnblocked });
    await expect(bridge.generate({ ...config, type, input: type === 'normal' ? 'Question' : '', options: { jsonSchema: ordinarySchema, depth } })).resolves.toBe('{"answer":"Reply"}');
    expect(calls).toBe(1);
    expect(bridge.authorizeDispatch).toHaveBeenCalledTimes(1);
    expect(bodies[0].stream).toBe(false);
    expect(bodies[0].response_format).toEqual({ type: 'json_schema', json_schema: { name: ordinarySchema.name, schema: ordinarySchema.value, strict: true } });
    expect(bodies[0].messages.some(row => row.role === 'user' && row.content === 'Question')).toBe(type === 'normal' && depth === 0);
    expect(JSON.stringify(bodies[0].messages).includes('Greeting')).toBe(type === 'normal' || type === 'continue' || type === 'regenerate' && depth > 0);
    expect(records[0]).toMatchObject({ status: 'done', committed: false, providerDispatched: true, text: '{"answer":"Reply"}', reasoning: 'Provider thought', usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 }, snapshot: { messageIndex: null, text: '{"answer":"Reply"}', sourceRawResult: '{"answer":"Reply"}' } });
    expect(records[0].snapshot.message).toBeUndefined();
    expect(publication).not.toHaveBeenCalled();
    expect(onUnblocked).toHaveBeenCalledTimes(1);
    expect(bridge.events.map(row => row.event)).not.toEqual(expect.arrayContaining(['message_sent']));
    expect(bridge.events.filter(row => ['message_sent', 'message_received', 'generation_ended'].includes(row.event))).toEqual([]);
    expect(readChat(file)).toEqual(initial);
});

test('ordinary schema skips output regex, macros and headless output hooks while retaining preparation effects', async () => {
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = false;
    settings.extension_settings ??= {};
    settings.extension_settings.regex = [{ id: 'schema-cleanup', findRegex: '/Reply/g', replaceString: '{{setvar::schemaCleanup::no}}{{setglobalvar::schemaCleanup::no}}CHANGED', trimStrings: [], placement: [2], markdownOnly: false, promptOnly: false }];
    writeSettings(directories, settings);
    const extension = path.join(directories.extensions, 'schema-output');
    fs.mkdirSync(extension, { recursive: true });
    fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify({ display_name: 'Schema output', runtime: 'headless', entry: 'index.mjs', hooks: { afterGeneration: 'afterGeneration' } }));
    fs.writeFileSync(path.join(extension, 'index.mjs'), 'export function afterGeneration() { return "PLUGIN OUTPUT"; }');
    const previous = process.env.SILLYTAVERN_API_V1_HEADLESSPLUGINS;
    process.env.SILLYTAVERN_API_V1_HEADLESSPLUGINS = 'true';
    providerText = ' { "answer": "{{setvar::schemaOutput::no}}{{setglobalvar::schemaOutput::no}}Reply" } ';
    const withMacroEffects = jest.fn(async publish => publish());
    const bridge = owner({ withMacroEffects, onEmit(event) {
        if (event === 'chat_completion_settings_ready') {
            expect(readChat(file)[0].chat_metadata.variables.schemaPrep).toBe('saved');
            expect(readSettings(directories).extension_settings.variables.global.schemaPrep).toBe('saved');
        }
    } });
    try {
        await expect(bridge.generate({ ...config, input: '{{setvar::schemaPrep::saved}}{{setglobalvar::schemaPrep::saved}}Question', options: { jsonSchema: ordinarySchema } })).resolves.toBe('{"answer":"{{setvar::schemaOutput::no}}{{setglobalvar::schemaOutput::no}}Reply"}');
    } finally {
        if (previous === undefined) delete process.env.SILLYTAVERN_API_V1_HEADLESSPLUGINS;
        else process.env.SILLYTAVERN_API_V1_HEADLESSPLUGINS = previous;
    }
    expect(withMacroEffects).toHaveBeenCalled();
    expect(readChat(file).slice(1)).toEqual(initial.slice(1));
    expect(readChat(file)[0].chat_metadata.variables).toEqual({ schemaPrep: 'saved' });
    expect(readSettings(directories).extension_settings.variables.global).toEqual({ schemaPrep: 'saved' });
    expect(bodies[0].messages).toContainEqual({ role: 'user', content: 'Question' });
});

test.each([
    ['false', false, 'false'], [' false ', true, ' false '], ['null', false, '{}'], [' null ', true, ' null '],
    ['0', false, '0'], [' 0 ', true, ' 0 '], ['""', false, '""'], [' "" ', true, ' "" '],
    ['invalid JSON', false, '{}'], ['invalid JSON', true, 'invalid JSON'], [' {"answer":true} ', true, '{"answer":true}'],
])('ordinary schema preserves source invalid-JSON policy for %j (returnInvalid=%s)', async (text, returnInvalid, expected) => {
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = false;
    writeSettings(directories, settings);
    providerText = text;
    await expect(owner().generate({ ...config, options: { jsonSchema: { ...ordinarySchema, returnInvalid } } })).resolves.toBe(expected);
    expect(records[0]).toMatchObject({ committed: false, snapshot: { sourceRawResult: expected } });
    expect(readChat(file)).toEqual(initial);
    expect(calls).toBe(1);
});

const perplexitySchemaCases = [
    { name: 'enabled parsing', text: ' \n<think>{{setglobalvar::schemaReasoning::no}}hidden\nthought</think> { "answer": "{{setvar::schemaOutput::no}}{{setglobalvar::schemaOutput::no}}Reply" } ', expected: '{"answer":"{{setvar::schemaOutput::no}}{{setglobalvar::schemaOutput::no}}Reply"}' },
    { name: 'disabled parsing', text: '<think>hidden</think>{"answer":true}', autoParse: false, returnInvalid: true },
    { name: 'literal multiline markers', prefix: '[.*\n{{incglobalvar::marker}}]', suffix: '($)\n\\done', text: '[.*\n{{incglobalvar::marker}}]hidden\n[.*\n{{incglobalvar::marker}}]nested($)\n\\done { "answer": true }', expected: '{"answer":true}' },
    { name: 'missing block', text: ' { "answer": true } ', expected: '{"answer":true}' },
    { name: 'incomplete block', text: '<think>unfinished {"answer":true}', returnInvalid: true },
    { name: 'nonleading block', text: 'visible<think>hidden</think>{"answer":true}', expected: '{}' },
    { name: 'only first block removed', text: '<think>first</think><think>second</think>{"answer":true}', returnInvalid: true },
    { name: 'Unicode whitespace trimmed', text: '<think>hidden</think>\u00a0{"answer":true}\ufeff', expected: '{"answer":true}' },
    { name: 'Unicode whitespace retained', text: '<think>hidden</think>\u00a0{"answer":true}\ufeff', trimSpaces: false, returnInvalid: true },
    { name: 'false preserved', text: '<think>hidden</think> false ', expected: 'false' },
    { name: 'zero returns original raw', text: '<think>hidden</think> 0 ', returnInvalid: true },
    { name: 'empty string preserved', text: '<think>hidden</think> "" ', expected: '""' },
    { name: 'null fallback', text: '<think>hidden</think> null ', expected: '{}' },
    { name: 'invalid fallback', text: '<think>hidden</think>invalid JSON', expected: '{}' },
    { name: 'invalid returns original raw', text: '<think>{{setvar::schemaReasoning::no}}</think>{{setglobalvar::schemaOutput::no}}invalid JSON', returnInvalid: true },
];
test.each(['ordinary', 'quiet'].flatMap(method => perplexitySchemaCases.map(value => ({ method, ...value }))))('Perplexity $method schema: $name', async ({ method, text, expected = text, prefix = '<think>', suffix = '</think>', autoParse = true, trimSpaces = true, returnInvalid = false }) => {
    jest.replaceProperty(PROVIDER_PROFILES.perplexity, 'baseUrl', `http://127.0.0.1:${server.address().port}`);
    const settings = readSettings(directories);
    Object.assign(settings.oai_settings, { chat_completion_source: 'perplexity', perplexity_model: 'sonar', stream_openai: false });
    settings.power_user = { ...settings.power_user, trim_spaces: trimSpaces, reasoning: { auto_parse: autoParse, prefix, suffix } };
    settings.extension_settings.regex = [{ id: 'perplexity-schema-cleanup', findRegex: '/Reply/g', replaceString: '{{setvar::schemaCleanup::no}}CHANGED', trimStrings: [], placement: [2], markdownOnly: false, promptOnly: false }];
    writeSettings(directories, settings);
    providerText = text;
    onProviderRequest = () => {
        // Completion must use admission's source/template, not newly saved settings.
        const changed = readSettings(directories);
        changed.oai_settings.chat_completion_source = 'custom';
        changed.power_user.reasoning = { auto_parse: !autoParse, prefix: 'changed', suffix: 'changed' };
        changed.power_user.trim_spaces = !trimSpaces;
        writeSettings(directories, changed);
    };
    const publication = jest.fn(async publish => publish());
    const onOutput = jest.fn(async ({ text: output }) => output), events = [];
    const bridge = method === 'ordinary' ? owner({ withTranscriptEffects: publication }) : createSourceQuietGeneration({
        session: () => createSession(request), selection: () => ({ characterId: 'Aria', chatId: 'Chat' }),
        assertActive() {}, diagnostic() {}, applyMacroLike: value => value,
        async emit(event, args) { events.push({ event, args }); },
    }, request, {
        callerKey: randomUUID(), onAdmission: record => records.push(record), onOutput,
        onUnblocked() {}, async onControlsActivated() {}, onUserMessage: publication,
        withTranscriptEffects: publication, getEphemeralStoppingStrings: () => [],
    });
    if (method === 'quiet') bridges.push(bridge);
    const jsonSchema = { ...ordinarySchema, returnInvalid };
    await expect(bridge.generate({ type: method === 'ordinary' ? 'normal' : 'quiet', input: 'Question', dryRun: false, options: { jsonSchema } })).resolves.toBe(expected);
    expect(bodies[0].response_format).toEqual({ type: 'json_schema', json_schema: { schema: ordinarySchema.value } });
    expect(calls).toBe(1);
    expect(records[0]).toMatchObject({ status: 'done', committed: false, text: expected, snapshot: { sourceRawResult: expected, messageIndex: null } });
    expect(readChat(file)).toEqual(initial);
    const variables = readSettings(directories).extension_settings.variables?.global ?? {};
    for (const key of ['marker', 'schemaReasoning', 'schemaOutput', 'schemaCleanup']) expect(variables[key]).toBeUndefined();
    expect(publication).not.toHaveBeenCalled();
    expect((bridge.events ?? events).filter(({ event }) => ['message_sent', 'message_received', 'generation_ended'].includes(event))).toEqual([]);
    if (method === 'quiet') expect(onOutput).toHaveBeenCalledWith(expect.objectContaining({ sourceQuiet: true, schema: true, text: expected, reasoning: '' }));
});

test.each(['claude', 'makersuite'])('ordinary schema extracts the source %s envelope rather than normalized text', async source => {
    const settings = readSettings(directories), base = `http://127.0.0.1:${server.address().port}`;
    settings.oai_settings = { ...settings.oai_settings, chat_completion_source: source, stream_openai: false, reverse_proxy: source === 'claude' ? `${base}/v1` : base, claude_model: 'claude-sonnet-4', google_model: 'gemini-2.5-flash' };
    writeSettings(directories, settings);
    providerEnvelope = source === 'claude'
        ? { id: 'message-schema', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Not the schema result' }, { type: 'tool_use', id: 'schema-tool', name: ordinarySchema.name, input: { answer: 'Tool input' } }], stop_reason: 'tool_use', usage: { input_tokens: 4, output_tokens: 3 } }
        : { candidates: [{ index: 1, content: { role: 'model', parts: [{ text: ' {"answer":"First candidate"} ' }] }, finishReason: 'STOP' }, { index: 0, content: { role: 'model', parts: [{ text: '{"answer":"Native candidate"}' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 7 } };
    const expected = source === 'claude' ? '{"answer":"Tool input"}' : '{"answer":"First candidate"}';
    await expect(owner().generate({ ...config, options: { jsonSchema: ordinarySchema } })).resolves.toBe(expected);
    expect(records[0]).toMatchObject({ status: 'done', committed: false, snapshot: { sourceRawResult: expected } });
    expect(readChat(file)).toEqual(initial);
    expect(calls).toBe(1);
});

test('streaming ordinary schema returns raw boxed text while preserving durable reply cleanup', async () => {
    providerText = '{"answer":"Reply"}';
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = true;
    settings.extension_settings ??= {};
    settings.extension_settings.regex = [{ id: 'stream-schema', findRegex: '/Reply/g', replaceString: 'Cleaned', trimStrings: [], placement: [2], markdownOnly: false, promptOnly: false }];
    writeSettings(directories, settings);
    const publication = jest.fn(async publish => publish()), onUnblocked = jest.fn();
    const bridge = owner({ withTranscriptEffects: publication, onUnblocked, cleanUpMessage: async text => text.replace('Reply', 'Cleaned') });
    const streamed = await bridge.generate({ ...config, options: { jsonSchema: { ...ordinarySchema, description: 'Streaming schema', strict: false } } });
    expect(streamed).toEqual(expect.any(String));
    expect(String(streamed)).toBe(providerText);
    expect(streamed.messageChunk).toBe('{"answer":"Cleaned"}');
    expect(streamed.fromStream).toBe(true);
    expect(bodies[0]).toMatchObject({ stream: true, response_format: { json_schema: { description: 'Streaming schema', strict: false } } });
    expect(readChat(file).slice(-2).map(row => row.mes)).toEqual(['Question', '{"answer":"Cleaned"}']);
    expect(records[0]).toMatchObject({ status: 'done', committed: true, snapshot: { sourceOrdinaryResult: { text: providerText, messageChunk: '{"answer":"Cleaned"}', fromStream: true } } });
    expect(records[0].snapshot).not.toHaveProperty('sourceRawResult');
    expect(publication).toHaveBeenCalledTimes(1);
    expect(onUnblocked).toHaveBeenCalledTimes(1);
    expect(bridge.events.map(row => row.event)).toEqual(expect.arrayContaining(['message_sent', 'message_received', 'generation_ended']));
});

test('effective source model gates select the nonstream schema lifecycle despite an enabled streaming preference', async () => {
    const settings = readSettings(directories);
    settings.oai_settings = { ...settings.oai_settings, chat_completion_source: 'openai', openai_model: 'o1', reverse_proxy: settings.oai_settings.custom_url, stream_openai: true };
    writeSettings(directories, settings);
    providerText = '{"answer":"Model gated"}';
    await expect(owner().generate({ ...config, options: { jsonSchema: ordinarySchema } })).resolves.toBe(providerText);
    expect(bodies[0].stream).toBe(false);
    expect(records[0].committed).toBe(false);
    expect(readChat(file)).toEqual(initial);
});

test('ordinary schema admission snapshots caller-owned schema before awaited source callbacks', async () => {
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = false;
    writeSettings(directories, settings);
    providerText = '{"answer":"Snapshot"}';
    const schema = structuredClone(ordinarySchema);
    const bridge = owner({ onEmit(event) { if (event === 'generation_started') schema.value.properties.answer.type = 'number'; } });
    await expect(bridge.generate({ ...config, options: { jsonSchema: schema } })).resolves.toBe(providerText);
    expect(bodies[0].response_format.json_schema.schema.properties.answer.type).toBe('string');
});

test.each(['stream', 'json_schema'])('ordinary schema final settings cannot change admitted %s authority', async field => {
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = false;
    writeSettings(directories, settings);
    const onUnblocked = jest.fn(), bridge = owner({ onUnblocked, onEmit(event, args) {
        if (event === 'chat_completion_settings_ready') args[0][field] = field === 'stream' ? true : { ...args[0].json_schema, name: 'replacement' };
    } });
    await expect(bridge.generate({ ...config, options: { jsonSchema: ordinarySchema } })).rejects.toMatchObject({ code: 'validation' });
    expect(calls).toBe(0);
    expect(onUnblocked).not.toHaveBeenCalled();
    expect(readChat(file)).toEqual(initial);
});

test.each(['declined', 'cancelled consent', 'provider failure', 'cancelled provider', 'unexpected SSE'])('ordinary schema preserves consent/cancellation and unblocks only dispatched failures: %s', async outcome => {
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = false;
    writeSettings(directories, settings);
    providerFailure = outcome === 'provider failure';
    forceSse = outcome === 'unexpected SSE';
    if (outcome === 'cancelled provider') onProviderRequest = () => cancel(records[0]);
    const onUnblocked = jest.fn(), publication = jest.fn(async publish => publish());
    const bridge = owner({ onUnblocked, withTranscriptEffects: publication, authorizeDispatch: async () => {
        if (outcome === 'declined') throw Error('Parent declined');
        if (outcome === 'cancelled consent') cancel(records[0]);
    } });
    await expect(bridge.generate({ ...config, input: '{{setvar::schemaPrepared::saved}}Question', options: { jsonSchema: ordinarySchema } })).rejects.toBeDefined();
    expect(calls).toBe(['provider failure', 'cancelled provider', 'unexpected SSE'].includes(outcome) ? 1 : 0);
    expect(onUnblocked).toHaveBeenCalledTimes(['provider failure', 'unexpected SSE'].includes(outcome) ? 1 : 0);
    expect(records[0]).toMatchObject({ committed: false, drained: true });
    expect(publication).not.toHaveBeenCalled();
    expect(readChat(file).slice(1)).toEqual(initial.slice(1));
    expect(readChat(file)[0].chat_metadata.variables.schemaPrepared).toBe('saved');
});

test('ordinary schema cancellation while consent is pending cannot dispatch after late approval', async () => {
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = false;
    writeSettings(directories, settings);
    let enter, approve;
    const entered = new Promise(resolve => { enter = resolve; }), consent = new Promise(resolve => { approve = resolve; });
    const onUnblocked = jest.fn(), bridge = owner({ onUnblocked, authorizeDispatch: async () => { enter(); await consent; } });
    const pending = expect(bridge.generate({ ...config, options: { jsonSchema: ordinarySchema } })).rejects.toMatchObject({ code: 'conflict' });
    await entered;
    bridge.dispose();
    approve();
    await pending;
    expect(calls).toBe(0);
    expect(onUnblocked).not.toHaveBeenCalled();
    expect(readChat(file)).toEqual(initial);
});

test.each([false, true])('ordinary schema caller keys cannot replay completed or failed work (failure=%s)', async failure => {
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = false;
    writeSettings(directories, settings);
    providerText = '{"answer":"No replay"}';
    providerFailure = failure;
    const callerKey = randomUUID(), value = { ...config, options: { jsonSchema: ordinarySchema } };
    const first = owner({ callerKey });
    if (failure) await expect(first.generate(value)).rejects.toMatchObject({ code: 'provider' });
    else await expect(first.generate(value)).resolves.toBe(providerText);
    const onUnblocked = jest.fn(), duplicate = owner({ callerKey, onUnblocked });
    await expect(duplicate.generate(value)).rejects.toMatchObject({ code: 'conflict' });
    expect(duplicate.authorizeDispatch).not.toHaveBeenCalled();
    expect(onUnblocked).not.toHaveBeenCalled();
    expect(calls).toBe(1);
    expect(readChat(file)).toEqual(initial);
});

test.each([
    {}, { ...ordinarySchema, name: '' }, { ...ordinarySchema, name: 'bad name' }, { ...ordinarySchema, name: 'x'.repeat(65) },
    { ...ordinarySchema, description: 'x'.repeat(4097) }, { ...ordinarySchema, value: [] }, { ...ordinarySchema, value: null },
    { ...ordinarySchema, strict: 'true' }, { ...ordinarySchema, returnInvalid: 1 }, { ...ordinarySchema, unknown: true },
    { ...ordinarySchema, value: { description: 'x'.repeat(1_048_576) } },
])('ordinary schema rejects invalid or oversized configuration before admission (%#)', async jsonSchema => {
    const bridge = owner();
    await expect(bridge.generate({ ...config, options: { jsonSchema } })).rejects.toMatchObject({ code: 'validation' });
    expect(records).toEqual([]);
    expect(bridge.events).toEqual([]);
    expect(calls).toBe(0);
    expect(readChat(file)).toEqual(initial);
});

test('ordinary schema accepts exact public validation bounds and false flags', async () => {
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = false;
    writeSettings(directories, settings);
    providerText = '{}';
    const value = { description: 'x'.repeat(1_048_576 - Buffer.byteLength(JSON.stringify({ description: '' }))) };
    const schema = { name: 'A_-9'.repeat(16), description: 'd'.repeat(4096), value, strict: false, returnInvalid: false };
    await expect(owner().generate({ ...config, options: { jsonSchema: schema } })).resolves.toBe('{}');
    expect(bodies[0].response_format.json_schema).toEqual({ name: schema.name, description: schema.description, schema: value, strict: false });
    expect(readChat(file)).toEqual(initial);
});

test('ordinary dry-run ignores oversized invalid schema without evaluating its macros', async () => {
    const bridge = owner(), before = fs.readFileSync(path.join(root, 'settings.json'));
    await expect(bridge.generate({ ...config, dryRun: true, options: { jsonSchema: { name: '{{incglobalvar::ignoredSchema}}', value: { description: 'x'.repeat(1_048_576) }, strict: 'invalid' } } })).resolves.toBeUndefined();
    expect(records).toEqual([]);
    expect(calls).toBe(0);
    expect(readChat(file)).toEqual(initial);
    expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(before);
});

test.each([false, true])('unexpected SSE retains bounded raw observation without source cleanup or replay (schema=%s)', async schema => {
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = false;
    writeSettings(directories, settings);
    forceSse = true;
    providerText = '  {"answer":"{{setvar::unexpectedCleanup::no}}Reply"} ';
    const onUnblocked = jest.fn(), cleanUpMessage = jest.fn(async text => text), bridge = owner({ onUnblocked, cleanUpMessage });
    const value = { ...config, ...(schema ? { options: { jsonSchema: ordinarySchema } } : {}) };
    await expect(bridge.generate(value)).rejects.toMatchObject({ code: 'unknown' });
    expect(records[0]).toMatchObject({ status: 'unknown', providerDispatched: true, committed: false, drained: true, text: providerText });
    expect(records[0].snapshot).toBeUndefined();
    expect(cleanUpMessage).not.toHaveBeenCalled();
    expect(onUnblocked).toHaveBeenCalledTimes(1);
    await expect(bridge.generate(value)).rejects.toMatchObject({ code: 'conflict' });
    expect(onUnblocked).toHaveBeenCalledTimes(1);
    expect(calls).toBe(1);
    expect(readChat(file)).toEqual(initial);
});

test.each(['normal', undefined, 'continue'].flatMap(type => [false, true].flatMap(automatic_trigger => [false, true].map(interrupted => ({ type, automatic_trigger, interrupted })))))('source ordinary commands run between hooks and interrupt before durable work: %j', async ({ type, automatic_trigger, interrupted }) => {
    let input = 'Original draft';
    const stages = [];
    const processCommands = jest.fn(async () => {
        expect(input).toBe('Started draft');
        expect(records).toEqual([]);
        stages.push('commands');
        await Promise.resolve();
        return interrupted;
    });
    const takeInput = jest.fn(async () => { stages.push('input'); return input; });
    const onControlsActivated = jest.fn(async () => {});
    const withMacroEffects = jest.fn(async publish => publish());
    const withTranscriptEffects = jest.fn(async publish => publish());
    const onUnblocked = jest.fn();
    const bridge = owner({ processCommands, takeInput, onControlsActivated, withMacroEffects, withTranscriptEffects, onUnblocked, async onEmit(event) {
        if (event === 'generation_started') { stages.push('started'); await Promise.resolve(); input = 'Started draft'; }
        if (event === 'GENERATION_AFTER_COMMANDS') { stages.push('after'); input = type === 'continue' && !automatic_trigger ? '' : '/literal {{setvar::afterCommands::saved}}'; }
    } });
    const result = await bridge.generate({ ...config, type, input: '/stale command snapshot', options: { automatic_trigger } });
    if (interrupted) expect(result).toBeUndefined();
    else expect(result).toEqual(expect.any(String));
    expect(processCommands).toHaveBeenCalledTimes(1);
    if (interrupted) {
        expect(stages).toEqual(['started', 'commands']);
        expect(onUnblocked).toHaveBeenCalledTimes(1);
        expect(input).toBe('Started draft');
        expect(bridge.events.map(row => row.event)).toEqual(['generation_started']);
        expect(takeInput).not.toHaveBeenCalled();
        expect(onControlsActivated).not.toHaveBeenCalled();
        expect(withMacroEffects).not.toHaveBeenCalled();
        expect(withTranscriptEffects).not.toHaveBeenCalled();
        expect(bridge.authorizeDispatch).not.toHaveBeenCalled();
        expect(records).toEqual([]); expect(calls).toBe(0); expect(readChat(file)).toEqual(initial);
    } else {
        expect(stages).toEqual(['started', 'commands', 'after', 'input']);
        expect(takeInput).toHaveBeenCalledTimes(1);
        expect(bridge.authorizeDispatch).toHaveBeenCalledWith(expect.objectContaining({ input, type: type ?? 'normal' }));
        expect(calls).toBe(1); expect(records[0]).toMatchObject({ status: 'done', committed: true });
        if ((type ?? 'normal') === 'normal' && !automatic_trigger) expect(readChat(file).at(-2).mes).toContain('/literal');
    }
});

test.each(['normal', undefined, 'continue'])('source ordinary %s rejects an initial slash without an adapter before after-commands', async type => {
    const input = '  /echo {{incvar::untouched}}', takeInput = jest.fn(async () => 'Must remain untouched');
    const bridge = owner({ takeInput });
    await expect(bridge.generate({ ...config, type, input })).rejects.toMatchObject({ code: 'unsupported' });
    expect(bridge.events.map(row => row.event)).toEqual(['generation_started']);
    expect(takeInput).not.toHaveBeenCalled(); expect(bridge.authorizeDispatch).not.toHaveBeenCalled();
    expect(records).toEqual([]); expect(calls).toBe(0); expect(readChat(file)).toEqual(initial);
});

test.each([undefined, null, 0, 1, 'true', {}, []])('invalid source command result rejects before after-commands or admission (%#)', async value => {
    const takeInput = jest.fn(async () => 'Must remain untouched');
    const bridge = owner({ processCommands: async () => value, takeInput });
    await expect(bridge.generate(config)).rejects.toMatchObject({ code: 'validation' });
    expect(bridge.events.map(row => row.event)).toEqual(['generation_started']);
    expect(takeInput).not.toHaveBeenCalled(); expect(bridge.authorizeDispatch).not.toHaveBeenCalled();
    expect(records).toEqual([]); expect(calls).toBe(0); expect(readChat(file)).toEqual(initial);
});

test.each([false, true].flatMap(interrupted => ['dispose', 'conversation'].map(action => ({ interrupted, action }))))('pending source commands cannot continue after ownership loss: %j', async ({ interrupted, action }) => {
    let release, started;
    const entered = new Promise(resolve => { started = resolve; });
    const selected = { characterId: 'Aria', chatId: 'Chat' }, takeInput = jest.fn(async () => 'Late draft');
    const onUnblocked = jest.fn();
    const bridge = owner({ selected, takeInput, onUnblocked, processCommands: () => { started(); return new Promise(resolve => { release = resolve; }); } });
    const result = bridge.generate(config);
    await entered;
    if (action === 'dispose') bridge.dispose(); else selected.chatId = 'Changed';
    release(interrupted);
    await expect(result).rejects.toMatchObject({ code: 'conflict' });
    expect(bridge.events.map(row => row.event)).toEqual(['generation_started']);
    expect(takeInput).not.toHaveBeenCalled(); expect(bridge.authorizeDispatch).not.toHaveBeenCalled();
    expect(onUnblocked).not.toHaveBeenCalled();
    expect(records).toEqual([]); expect(calls).toBe(0); expect(readChat(file)).toEqual(initial);
});

test.each(['regenerate', 'continue'])('durable source %s updates the prior reply without adding a user row', async type => {
    const bridge = owner();
    await bridge.generate({ ...config, type, input: '' });
    expect(calls).toBe(1);
    expect(readChat(file)).toHaveLength(2);
    expect(readChat(file)[1].mes).toBe(type === 'continue' ? 'GreetingReply' : 'Reply');
    expect(records[0]).toMatchObject({ status: 'done', committed: true });
});

test.each([false, true].flatMap(stream => [false, true].flatMap(continue_prefill => ['Draft {{char}} {{lastMessage}} {{setvar::manual_continuation::saved}}', '   '].map(input => ({ stream, continue_prefill, input })))))('manual continuation appends to its staged user row without changing its role: %j', async ({ stream, continue_prefill, input }) => {
    const settings = readSettings(directories);
    Object.assign(settings.oai_settings, { stream_openai: stream, continue_prefill });
    settings.extension_settings.regex = [
        { id: 'input-storage', findRegex: '/Draft/g', replaceString: 'Stored', placement: [1], markdownOnly: false, promptOnly: false },
        { id: 'input-prompt', findRegex: '/Stored/g', replaceString: 'Prompt', placement: [1], promptOnly: true },
        { id: 'output-storage', findRegex: '/Reply/g', replaceString: 'Output', placement: [2], markdownOnly: false, promptOnly: false },
    ];
    writeSettings(directories, settings);
    const prepared = input.trim() ? 'Prompt Aria Greeting ' : input;
    const bridge = owner({ cleanUpMessage: async text => text.replace('Reply', 'Output') });
    const result = await bridge.generate({ ...config, type: 'continue', input });
    expect(bridge.authorizeDispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'continue', input }));
    expect(calls).toBe(1);
    expect(bodies[0].messages.filter(row => row.content === prepared)).toHaveLength(1);
    expect(bodies[0].messages).toContainEqual(expect.objectContaining({ role: 'user', content: prepared }));
    const saved = readChat(file);
    expect(saved.slice(1, -1)).toEqual(initial.slice(1));
    const persistedText = `${prepared}Output`;
    expect(saved.at(-1)).toMatchObject({ name: 'User', is_user: true, mes: persistedText, swipes: [persistedText], swipe_id: 0 });
    expect(records[0]).toMatchObject({ status: 'done', committed: true, snapshot: { messageIndex: 2, message: { name: 'User', is_user: true, mes: persistedText } } });
    expect(bridge.events.filter(row => row.event === 'message_sent').map(row => row.args)).toEqual([[1]]);
    expect(String(result)).toBe(`${prepared}${stream ? 'Reply' : 'Output'}`);
    expect(result.messageChunk).toBe('Output');
    expect(result.fromStream).toBe(stream ? true : undefined);
    expect(records[0].snapshot.sourceOrdinaryResult).toEqual({ text: `${prepared}${stream ? 'Reply' : 'Output'}`, messageChunk: 'Output', ...(stream ? { fromStream: true } : {}) });
    if (input.trim()) expect(saved[0].chat_metadata.variables.manual_continuation).toBe('saved');
});

test.each(['decline', 'settings cancellation', 'provider failure', 'cleanup cancellation', 'cleanup failure'])('manual continuation %s never leaves the staged user row on disk', async action => {
    let draft = 'Manual question';
    const bridge = owner({
        takeInput: async () => { const value = draft; draft = ''; return value; },
        onEmit(event) { if (action === 'settings cancellation' && event === 'chat_completion_settings_ready') cancel(records[0]); },
        authorizeDispatch: async () => { if (action === 'decline') throw Error('Declined'); },
        cleanUpMessage: async text => {
            if (action === 'cleanup cancellation') cancel(records[0]);
            if (action === 'cleanup failure') throw Error('Cleanup failed');
            return text;
        },
    });
    providerFailure = action === 'provider failure';
    await expect(bridge.generate({ ...config, type: 'continue', input: 'Stale input' })).rejects.toBeDefined();
    expect(draft).toBe('');
    expect(calls).toBe(['decline', 'settings cancellation'].includes(action) ? 0 : 1);
    expect(records[0]).toMatchObject({ committed: false, drained: true });
    expect(readChat(file)).toEqual(initial);
});

test.each(['user', 'system'])('source continuation retains an existing %s target rather than manufacturing an assistant', async role => {
    const target = { name: 'Existing', is_user: role === 'user', is_system: role === 'system', mes: 'Target', extra: { opaque: true } };
    writeChat(file, [...initial, target]);
    const bridge = owner();
    await bridge.generate({ ...config, type: 'continue', input: '' });
    const continuationPrefix = role === 'system' ? initial.at(-1).mes : target.mes;
    expect(bodies[0].messages.some(row => row.content === target.mes)).toBe(role === 'user');
    const saved = readChat(file);
    expect(saved).toHaveLength(initial.length + 1);
    expect(saved.at(-1)).toMatchObject({ ...target, mes: `${continuationPrefix}Reply` });
    expect(records[0].snapshot.message).toMatchObject({ name: target.name, is_user: target.is_user, is_system: target.is_system, mes: `${continuationPrefix}Reply` });
});

test('manual continuation schema prepares the user input but never commits it', async () => {
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = false;
    writeSettings(directories, settings);
    providerText = '{"answer":"Value"}';
    const bridge = owner();
    await expect(bridge.generate({ ...config, type: 'continue', input: 'Schema question', options: { jsonSchema: ordinarySchema } })).resolves.toBe('{"answer":"Value"}');
    expect(bodies[0].messages).toContainEqual({ role: 'user', content: 'Schema question' });
    expect(calls).toBe(1);
    expect(records[0]).toMatchObject({ status: 'done', committed: false, snapshot: { sourceRawResult: '{"answer":"Value"}', messageIndex: null } });
    expect(readChat(file)).toEqual(initial);
});

test.each(['user', 'system'].flatMap(role => [false, true].map(stream => ({ role, stream }))))('source regenerate handles a saved non-assistant target: %j', async ({ role, stream }) => {
    const target = { name: role === 'user' ? 'Reader' : 'Narrator', is_user: role === 'user', is_system: role === 'system', mes: 'Unanswered {{char}}', opaque: { retained: true } };
    const saved = [...initial, target]; writeChat(file, saved);
    const settings = readSettings(directories); settings.oai_settings.stream_openai = stream; writeSettings(directories, settings);
    const processCommands = jest.fn(), takeInput = jest.fn(), bridge = owner({ processCommands, takeInput });
    const result = await bridge.generate({ ...config, type: 'regenerate', input: '/echo untouched textarea' });
    expect(processCommands).not.toHaveBeenCalled(); expect(takeInput).not.toHaveBeenCalled();
    expect(bridge.authorizeDispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'regenerate', input: '' }));
    expect(bodies[0].messages.some(row => row.role === 'user' && row.content === 'Unanswered Aria')).toBe(role === 'user');
    expect(JSON.stringify(bodies[0].messages)).not.toContain('/echo');
    expect(bodies[0].messages).toContainEqual({ role: 'assistant', content: 'Greeting' });
    const committed = readChat(file), messageIndex = role === 'user' ? 3 : 2;
    expect(committed.slice(1, -1)).toEqual(role === 'user' ? saved.slice(1) : initial.slice(1));
    expect(committed.at(-1)).toMatchObject({ name: 'Aria', is_user: false, mes: 'Reply', swipes: ['Reply'], swipe_id: 0 });
    expect(records[0]).toMatchObject({ status: 'done', committed: true, snapshot: { messageIndex, message: { name: 'Aria', is_user: false, mes: 'Reply' } } });
    expect(bridge.events).toContainEqual({ event: 'message_received', args: [messageIndex - 1, 'regenerate'] });
    expect(bridge.events.some(row => row.event === 'message_sent')).toBe(false);
    expect(result).toBeInstanceOf(String);
    expect(String(result)).toBe('Reply'); expect(result.messageChunk).toBe('Reply');
    if (stream) expect(result.fromStream).toBe(true);
    else expect(result).not.toHaveProperty('fromStream');
    expect(calls).toBe(1);
});

test.each(['user', 'system'])('dry source regenerate keeps the last %s row without admitting work', async role => {
    const target = { name: 'Reader', is_user: role === 'user', is_system: role === 'system', mes: 'Saved dry target' };
    const saved = [...initial, target]; writeChat(file, saved);
    const bridge = owner();
    await expect(bridge.generate({ ...config, type: 'regenerate', dryRun: true })).resolves.toBeUndefined();
    const prompt = bridge.events.find(row => row.event === 'generate_after_data').args[0].prompt;
    expect(prompt.some(row => row.role === 'user' && row.content === target.mes)).toBe(role === 'user');
    expect(prompt).toContainEqual({ role: 'assistant', content: 'Greeting' });
    expect(readChat(file)).toEqual(saved); expect(records).toEqual([]); expect(calls).toBe(0);
    expect(bridge.authorizeDispatch).not.toHaveBeenCalled();
});

test.each(['user', 'system'].flatMap(role => ['decline', 'settings cancellation', 'provider failure', 'cleanup cancellation', 'publication failure'].map(outcome => ({ role, outcome }))))('source regenerate preserves a non-assistant target after failure: %j', async ({ role, outcome }) => {
    const saved = [...initial, { name: 'Reader', is_user: role === 'user', is_system: role === 'system', mes: 'Saved unanswered target', opaque: { retained: true } }];
    writeChat(file, saved); providerFailure = outcome === 'provider failure';
    const bridge = owner({
        onEmit(event) { if (event === 'chat_completion_settings_ready' && outcome === 'settings cancellation') cancel(records[0]); },
        authorizeDispatch: async () => { if (outcome === 'decline') throw Error('Declined'); },
        cleanUpMessage: async text => { if (outcome === 'cleanup cancellation') cancel(records[0]); return text; },
        withTranscriptEffects: async publish => { if (outcome === 'publication failure') throw Error('Publication failed'); publish(); },
    });
    await expect(bridge.generate({ ...config, type: 'regenerate' })).rejects.toBeDefined();
    expect(readChat(file)).toEqual(saved);
    expect(calls).toBe(['provider failure', 'cleanup cancellation', 'publication failure'].includes(outcome) ? 1 : 0);
    expect(records[0]).toMatchObject({ committed: false, drained: true });
});

test.each(['user', 'system'])('source regenerate schema prepares a last %s target without publishing rows', async role => {
    const saved = [...initial, { name: 'Reader', is_user: role === 'user', is_system: role === 'system', mes: 'Schema unanswered target' }];
    writeChat(file, saved); providerText = '{"answer":"Value"}';
    const settings = readSettings(directories); settings.oai_settings.stream_openai = false; writeSettings(directories, settings);
    await expect(owner().generate({ ...config, type: 'regenerate', options: { jsonSchema: ordinarySchema } })).resolves.toBe('{"answer":"Value"}');
    expect(bodies[0].messages.some(row => row.role === 'user' && row.content === 'Schema unanswered target')).toBe(role === 'user');
    expect(readChat(file)).toEqual(saved); expect(calls).toBe(1);
    expect(records[0]).toMatchObject({ status: 'done', committed: false, snapshot: { messageIndex: null, sourceRawResult: '{"answer":"Value"}' } });
});

test.each(['continue', 'regenerate', 'swipe'].flatMap(type => ['user', 'system'].map(role => ({ type, role }))))('native generation still rejects a non-assistant target: %j', async ({ type, role }) => {
    const saved = [...initial, { name: 'Reader', is_user: role === 'user', is_system: role === 'system', mes: 'Native target' }];
    writeChat(file, saved);
    const session = createSession(request), { record } = createGeneration({ handle: session.handle, clientRequestId: randomUUID(), characterId: 'Aria', chatId: 'Chat', type, directories });
    await runGeneration(request, session, record, { characterId: 'Aria', chatId: 'Chat', type, input: '', stream: false, overrides: {} });
    expect(record).toMatchObject({ status: 'error', error: { code: 'conflict' }, providerDispatched: false, committed: false, drained: true });
    expect(readChat(file)).toEqual(saved); expect(calls).toBe(0);
});

test.each(['normal', 'regenerate'])('zero source depth keeps ordinary %s staging', async type => {
    const settings = readSettings(directories);
    settings.oai_settings.send_if_empty = 'Empty input fallback'; writeSettings(directories, settings);
    const processCommands = jest.fn(async () => false), takeInput = jest.fn(async () => '');
    const bridge = owner({ processCommands, takeInput });
    await bridge.generate({ ...config, type, options: { depth: 0 } });
    expect(processCommands).toHaveBeenCalledTimes(type === 'normal' ? 1 : 0);
    expect(takeInput).toHaveBeenCalledTimes(type === 'normal' ? 1 : 0);
    expect(readChat(file).slice(1).map(row => row.mes)).toEqual(type === 'normal' ? ['Greeting', 'Empty input fallback', 'Reply'] : ['Reply']);
    expect(readChat(file).filter(row => row.is_user).map(row => row.mes)).toEqual(type === 'normal' ? ['Empty input fallback'] : []);
    expect(calls).toBe(1);
});

test.each(['normal', undefined, 'regenerate', 'continue', 'swipe'].flatMap(type => [1, Number.MAX_SAFE_INTEGER].map(depth => ({ type, depth }))))('positive source depth ignores pending input and retains type-specific history: %j', async ({ type, depth }) => {
    const previous = { ...initial[1], mes: 'Selected answer', swipes: ['Original answer', 'Selected answer'], swipe_id: 1, opaque: { retained: true } };
    const saved = [initial[0], { name: 'Reader', is_user: true, mes: 'Earlier question' }, previous];
    writeChat(file, saved);
    const settings = readSettings(directories);
    const prompts = [
        { identifier: 'main', role: 'system', content: 'Frame {{lastMessage}} / {{lastGenerationType}} / input={{input}};end', system_prompt: true },
        { identifier: 'chatHistory', marker: true },
    ];
    Object.assign(settings.oai_settings, { send_if_empty: 'Fallback must not become a saved user', prompts, prompt_order: [{ character_id: 100001, order: prompts.map(({ identifier }) => ({ identifier, enabled: true })) }] });
    writeSettings(directories, settings);
    const processCommands = jest.fn(() => { throw Error('Recursive entry must not process commands'); });
    const takeInput = jest.fn(() => { throw Error('Recursive entry must not consume input'); });
    const onControlsActivated = jest.fn(async () => {});
    const bridge = owner({ processCommands, takeInput, onControlsActivated });
    await bridge.generate({ ...config, type, input: '/echo {{setvar::ignored_depth_input::bad}}Ignored textarea', options: { depth, quiet_prompt: 'Control {{char}}' } });
    expect(processCommands).not.toHaveBeenCalled(); expect(takeInput).not.toHaveBeenCalled();
    expect(onControlsActivated).toHaveBeenCalledTimes(1);
    expect(bridge.authorizeDispatch).toHaveBeenCalledWith(expect.objectContaining({ type: type ?? 'normal', input: '' }));
    expect(bridge.events.slice(0, 2).map(({ args }) => args)).toEqual([[type, { quiet_prompt: 'Control {{char}}' }, false], [type, { quiet_prompt: 'Control {{char}}' }, false]]);
    const messages = bodies[0].messages;
    expect(messages.map(({ content }) => content).join('\n')).toContain(`Frame Selected answer / ${type ?? 'normal'} / input=;end`);
    expect(JSON.stringify(messages)).not.toMatch(/Ignored textarea|ignored_depth_input/);
    expect(messages.some(row => row.role === 'assistant' && row.content === previous.mes)).toBe(type !== 'swipe');
    expect(messages.some(row => row.role === 'user' && row.content === 'Earlier question')).toBe(true);
    const result = readChat(file);
    expect(result[0]).toMatchObject(saved[0]);
    expect(result.filter(row => row.is_user)).toEqual([saved[1]]);
    if (type === 'continue') {
        expect(result).toHaveLength(saved.length);
        expect(result.at(-1)).toMatchObject({ mes: 'Selected answerReply', swipes: ['Original answer', 'Selected answerReply'], swipe_id: 1, opaque: previous.opaque });
    } else if (type === 'swipe') {
        expect(result).toHaveLength(saved.length);
        expect(result.at(-1)).toMatchObject({ mes: 'Reply', swipes: ['Original answer', 'Reply', null], swipe_id: 1, opaque: previous.opaque });
    } else {
        expect(result.slice(1, -1)).toEqual(saved.slice(1));
        expect(result.at(-1)).toMatchObject({ mes: 'Reply', is_user: false });
    }
    expect(bridge.events.some(row => row.event === 'message_sent')).toBe(false);
    expect(calls).toBe(1); expect(records[0]).toMatchObject({ type: type ?? 'normal', status: 'done', committed: true });
});

test.each(['normal', undefined, 'continue'])('positive depth %s ignores slash input without a command adapter', async type => {
    const bridge = owner();
    await bridge.generate({ ...config, type, input: '/echo {{setglobalvar::ignored_recursive_command::bad}}', options: { depth: 1 } });
    expect(readSettings(directories).extension_settings?.variables?.global?.ignored_recursive_command).toBeUndefined();
    expect(readChat(file).slice(1).map(row => row.mes)).toEqual(type === 'continue' ? ['GreetingReply'] : ['Greeting', 'Reply']);
    expect(JSON.stringify(bodies)).not.toContain('ignored_recursive_command');
    expect(calls).toBe(1);
});

test.each(['user', 'system'])('recursive regenerate accepts a last %s row without removing history', async lastRole => {
    const last = { name: lastRole === 'user' ? 'Reader' : 'Narrator', is_user: lastRole === 'user', is_system: lastRole === 'system', mes: 'Unanswered saved row', opaque: { retained: true } };
    const saved = [...initial, last]; writeChat(file, saved);
    const bridge = owner();
    await bridge.generate({ ...config, type: 'regenerate', options: { depth: 1 } });
    expect(readChat(file).slice(1, -1)).toEqual(saved.slice(1));
    expect(readChat(file).at(-1)).toMatchObject({ mes: 'Reply', is_user: false });
    expect(bridge.authorizeDispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'regenerate', input: '' }));
    expect(calls).toBe(1);
});

test.each(['denied', 'cancelled', 'provider failure', 'publication cancelled'])('recursive regenerate preserves every saved reply after %s', async outcome => {
    const saved = [initial[0], { ...initial[1], swipes: ['Greeting', 'Other'], swipe_id: 0, opaque: { keep: true } }];
    writeChat(file, saved); providerFailure = outcome === 'provider failure';
    const bridge = owner({ authorizeDispatch: async () => {
        if (outcome === 'denied') throw Error('Declined recursive work');
        if (outcome === 'cancelled') cancel(records[0]);
    }, withTranscriptEffects: async publish => {
        if (outcome === 'publication cancelled') bridge.dispose();
        publish();
    } });
    await expect(bridge.generate({ ...config, type: 'regenerate', options: { depth: 1 } })).rejects.toBeDefined();
    expect(calls).toBe(['provider failure', 'publication cancelled'].includes(outcome) ? 1 : 0);
    expect(readChat(file)).toEqual(saved);
    expect(records[0]).toMatchObject({ committed: false, drained: true });
});

test.each(['depth', 'type', 'input'])('recursive admission retains the original %s in caller identity', async field => {
    const callerKey = randomUUID(), value = { ...config, type: undefined, options: { depth: 1 } };
    await owner({ callerKey }).generate(value);
    const changed = field === 'depth' ? { ...value, options: { depth: 2 } } : { ...value, [field]: field === 'type' ? 'normal' : 'Another ignored input' };
    const duplicate = owner({ callerKey });
    await expect(duplicate.generate(changed)).rejects.toMatchObject({ code: 'conflict', message: 'clientRequestId was already used for a different generation payload.' });
    expect(duplicate.authorizeDispatch).not.toHaveBeenCalled(); expect(calls).toBe(1);
    expect(readChat(file).slice(1).map(row => row.mes)).toEqual(['Greeting', 'Reply']);
});

test('positive-depth dry-run ignores textarea macros without admitting or consuming input', async () => {
    const settings = readSettings(directories);
    const prompts = [
        { identifier: 'main', role: 'system', content: 'Recursive preview input={{input}};end', system_prompt: true },
        { identifier: 'chatHistory', marker: true },
    ];
    Object.assign(settings.oai_settings, { prompts, prompt_order: [{ character_id: 100001, order: prompts.map(({ identifier }) => ({ identifier, enabled: true })) }] });
    writeSettings(directories, settings);
    const processCommands = jest.fn(() => { throw Error('Must not execute preview commands'); });
    const takeInput = jest.fn(() => { throw Error('Must not consume preview input'); });
    const bridge = owner({ processCommands, takeInput });
    await bridge.generate({ ...config, type: 'regenerate', input: '/echo Ignored preview input', dryRun: true, options: { depth: 1 } });
    const messages = bridge.events.find(({ event }) => event === 'generate_after_data').args[0].prompt;
    expect(messages.map(({ content }) => content).join('\n')).toContain('Recursive preview input=;end');
    expect(messages.some(row => row.role === 'assistant' && row.content === 'Greeting')).toBe(true);
    expect(processCommands).not.toHaveBeenCalled(); expect(takeInput).not.toHaveBeenCalled();
    expect(bridge.authorizeDispatch).not.toHaveBeenCalled(); expect(records).toEqual([]); expect(calls).toBe(0);
    expect(readChat(file)).toEqual(initial); expect(readSettings(directories)).toEqual(settings);
});

test.each([0, 1, Number.MAX_SAFE_INTEGER].flatMap(depth => [false, true].map(cancelled => ({ depth, cancelled }))))('direct quiet ignores source depth while preserving cancellation: %j', async ({ depth, cancelled }) => {
    const events = [], onOutput = jest.fn(async ({ text }) => text);
    const bridge = createSourceQuietGeneration({
        session: () => createSession(request), selection: () => ({ characterId: 'Aria', chatId: 'Chat' }),
        assertActive() {}, diagnostic() {}, applyMacroLike: text => text,
        async emit(event, args) { events.push({ event, args }); if (cancelled && event === 'chat_completion_settings_ready') cancel(records[0]); },
    }, request, {
        callerKey: randomUUID(), onAdmission: record => records.push(record), onOutput,
        onUnblocked() {}, async onControlsActivated() {}, async onUserMessage() {}, getEphemeralStoppingStrings: () => [],
    });
    bridges.push(bridge);
    const result = bridge.generate({ type: 'quiet', input: '/echo ignored textarea', dryRun: false, options: { depth, quiet_prompt: 'Quiet {{char}}' } });
    if (cancelled) {
        await expect(result).rejects.toMatchObject({ code: 'conflict' });
        expect(onOutput).not.toHaveBeenCalled();
        expect(calls).toBe(0); expect(records[0]).toMatchObject({ status: 'cancelled', committed: false, providerDispatched: false });
    } else {
        await expect(result).resolves.toBe('Reply');
        expect(bodies[0].messages.some(row => row.role === 'assistant' && row.content === 'Greeting')).toBe(true);
        expect(JSON.stringify(bodies)).not.toContain('ignored textarea');
        expect(onOutput).toHaveBeenCalledWith(expect.objectContaining({ text: 'Reply', sourceQuiet: true }));
        expect(calls).toBe(1); expect(records[0]).toMatchObject({ type: 'quiet', status: 'done', committed: false });
    }
    expect(events.slice(0, 2).map(({ args }) => args)).toEqual([['quiet', { quiet_prompt: 'Quiet {{char}}' }, false], ['quiet', { quiet_prompt: 'Quiet {{char}}' }, false]]);
    expect(readChat(file)).toEqual(initial);
});

test.each(['wrapper', 'direct'].flatMap(method => ['replace', 'tool', 'remote image', 'cancel'].map(outcome => ({ method, outcome }))))('quiet final-data boundary awaits and validates before settings/provider/cleanup: %j', async ({ method, outcome }) => {
    const events = [], replacement = [{ role: 'user', content: 'Final listener replacement' }];
    const onOutput = jest.fn(async ({ text }) => text);
    const bridge = createSourceQuietGeneration({
        session: () => createSession(request), selection: () => ({ characterId: 'Aria', chatId: 'Chat' }),
        assertActive() {}, diagnostic() {}, applyMacroLike: text => text,
        async emit(event, args) {
            events.push(event);
            if (event === 'chat_completion_prompt_ready') args[0].chat = [{ role: 'user', content: 'Prompt-ready replacement' }];
            if (event === 'generate_after_data') {
                expect(args).toEqual([{ prompt: [{ role: 'user', content: 'Prompt-ready replacement' }] }, false]);
                await Promise.resolve();
                if (outcome === 'cancel') cancel(records[0]);
                else args[0].prompt = outcome === 'tool' ? [{ role: 'assistant', content: '', tool_calls: [{ id: 'injected', type: 'function', function: { name: 'injected', arguments: '{}' } }] }]
                    : outcome === 'remote image' ? [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.invalid/injected.png' } }] }] : replacement;
            }
            if (event === 'chat_completion_settings_ready') expect(args[0].messages).toEqual(replacement);
        },
    }, request, {
        callerKey: randomUUID(), onAdmission: record => records.push(record), onOutput,
        onUnblocked() {}, async onControlsActivated() {}, async onUserMessage() {}, getEphemeralStoppingStrings: () => [],
    });
    bridges.push(bridge);
    const result = method === 'wrapper' ? bridge.generateQuietPrompt({ quietPrompt: 'Quiet' }) : bridge.generate({ type: 'quiet', input: '', dryRun: false });
    if (outcome === 'replace') {
        await expect(result).resolves.toBe('Reply');
        expect(bodies[0].messages).toEqual(replacement);
        expect(calls).toBe(1); expect(onOutput).toHaveBeenCalledTimes(1);
    } else {
        await expect(result).rejects.toBeDefined();
        expect(calls).toBe(0); expect(onOutput).not.toHaveBeenCalled();
        expect(records[0]).toMatchObject({ committed: false, providerDispatched: false, drained: true });
        if (outcome === 'cancel') expect(records[0].status).toBe('cancelled');
    }
    expect(events).toEqual(['generation_started', 'GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data', ...(outcome === 'replace' ? ['chat_completion_settings_ready'] : [])]);
    expect(readChat(file)).toEqual(initial);
});

test('source swipe keeps its index and macro context but omits the selected reply from provider history', async () => {
    const previous = { ...initial[1], mes: 'Selected answer', swipes: ['Original answer', 'Selected answer'], swipe_id: 1,
        extra: { keep: true, reasoning: 'Old reasoning' }, swipe_info: [{ extra: { old: true } }, { retained: true }], opaque: { retained: true } };
    writeChat(file, [initial[0], { name: 'Reader', is_user: true, mes: 'Earlier question' }, previous]);
    const settings = readSettings(directories);
    const prompts = [
        { identifier: 'main', role: 'system', content: 'Macro {{lastMessage}} / {{lastGenerationType}} / {{input}}', system_prompt: true },
        { identifier: 'swipeOnly', role: 'system', content: 'Swipe-specific instruction', injection_trigger: ['swipe'] },
        { identifier: 'regenOnly', role: 'system', content: 'Regenerate-only instruction', injection_trigger: ['regenerate'] },
        { identifier: 'chatHistory', marker: true },
    ];
    Object.assign(settings.oai_settings, { prompts, prompt_order: [{ character_id: 100001, order: prompts.map(({ identifier }) => ({ identifier, enabled: true })) }] });
    writeSettings(directories, settings);
    const bridge = owner();
    await bridge.generate({ ...config, type: 'swipe', input: 'IGNORED TEXTAREA' });
    expect(bridge.authorizeDispatch.mock.calls[0][0]).toMatchObject({ type: 'swipe', input: '' });
    expect(bridge.events.find(({ event }) => event === 'generation_started').args[0]).toBe('swipe');
    expect(bodies).toHaveLength(1);
    const messages = bodies[0].messages;
    expect(messages.map(({ content }) => content).join('\n')).toContain('Macro Selected answer / swipe / ');
    expect(messages.map(({ content }) => content).join('\n')).toContain('Swipe-specific instruction');
    expect(JSON.stringify(messages)).not.toMatch(/Regenerate-only instruction|IGNORED TEXTAREA/);
    expect(messages.some(message => message.role === 'assistant' && message.content === previous.mes)).toBe(false);
    expect(messages.some(message => message.role === 'user' && message.content === 'Earlier question')).toBe(true);
    const saved = readChat(file);
    expect(saved).toHaveLength(3);
    expect(saved[2]).toMatchObject({ mes: 'Reply', swipes: ['Original answer', 'Reply', null], swipe_id: 1, opaque: previous.opaque });
    expect(saved[2].swipe_info[0]).toEqual(previous.swipe_info[0]);
    expect(saved[2].swipe_info[1]).toMatchObject({ extra: { keep: true, reasoning: '' } });
    expect(saved[2].swipe_info[1].retained).toBeUndefined();
    expect(records[0]).toMatchObject({ type: 'swipe', status: 'done', committed: true });
});

test.each(['denied', 'cancelled', 'provider failure'])('source swipe leaves every original alternative intact after %s', async outcome => {
    const saved = [initial[0], { ...initial[1], swipes: ['Greeting', 'Other'], swipe_id: 0, opaque: { keep: true } }];
    writeChat(file, saved);
    providerFailure = outcome === 'provider failure';
    const bridge = owner({ authorizeDispatch: async () => {
        if (outcome === 'denied') throw new Error('Declined');
        if (outcome === 'cancelled') cancel(records[0]);
    } });
    await expect(bridge.generate({ ...config, type: 'swipe' })).rejects.toBeDefined();
    expect(calls).toBe(outcome === 'provider failure' ? 1 : 0);
    expect(readChat(file)).toEqual(saved);
    expect(records[0]).toMatchObject({ committed: false, drained: true });
});

test.each(['user', 'assistant legacy', 'system legacy', 'assistant indexed', 'system indexed', 'pending index'].flatMap(target => [false, true].map(stream => ({ target, stream }))))('source swipe uses the raw target save rules without advancing its index: %j', async ({ target, stream }) => {
    const indexed = target.includes('indexed') || target === 'pending index', system = target.startsWith('system'), user = target === 'user';
    const last = { name: user ? 'Reader' : system ? 'Narrator' : 'Aria', is_user: user, is_system: system, mes: 'Saved target', opaque: { retained: true },
        ...(indexed ? { swipes: ['Saved target', 'Other'], swipe_id: target === 'pending index' ? 2 : 0, swipe_info: [{ extra: { old: true } }, { extra: { retained: true } }] } : {}) };
    const saved = [...initial, last]; writeChat(file, saved);
    const settings = readSettings(directories); settings.oai_settings.stream_openai = stream; writeSettings(directories, settings);
    const processCommands = jest.fn(), takeInput = jest.fn(), bridge = owner({ processCommands, takeInput });
    const result = await bridge.generate({ ...config, type: 'swipe', input: '/echo untouched textarea' });
    expect(processCommands).not.toHaveBeenCalled(); expect(takeInput).not.toHaveBeenCalled();
    expect(bridge.authorizeDispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'swipe', input: '' }));
    expect(bodies[0].messages.some(row => row.content === 'Greeting')).toBe(!system);
    expect(bodies[0].messages.some(row => row.content === 'Saved target')).toBe(false);
    const committed = readChat(file), messageIndex = indexed ? 2 : 3;
    if (indexed) {
        expect(committed.slice(1, -1)).toEqual(saved.slice(1, -1));
        expect(committed.at(-1)).toMatchObject({ ...last, mes: 'Reply', swipes: target === 'pending index' ? ['Saved target', 'Other', 'Reply'] : ['Reply', 'Other', null], swipe_id: last.swipe_id, swipe_info: expect.any(Array) });
        expect(committed.at(-1).swipe_info[1]).toEqual(last.swipe_info[1]);
    } else {
        expect(committed.slice(1, -1)).toEqual(saved.slice(1));
        expect(committed.at(-1)).toMatchObject({ name: 'Aria', is_user: false, mes: 'Reply', swipes: ['Reply'], swipe_id: 0 });
    }
    expect(records[0]).toMatchObject({ status: 'done', committed: true, snapshot: { messageIndex, message: { name: indexed ? last.name : 'Aria', is_user: false, is_system: indexed && system, mes: 'Reply' } } });
    expect(bridge.events).toContainEqual({ event: 'message_received', args: [messageIndex - 1, stream || indexed ? 'swipe' : 'normal'] });
    expect(bridge.events.some(row => row.event === 'message_sent')).toBe(false);
    expect(result).toBeInstanceOf(String);
    expect(String(result)).toBe('Reply'); expect(result.messageChunk).toBe('Reply');
    if (stream) expect(result.fromStream).toBe(true);
    else expect(result).not.toHaveProperty('fromStream');
    expect(calls).toBe(1);
});

test.each([false, true].flatMap(dryRun => [false, true].map(tools => ({ dryRun, tools }))))('source swipe filters system/tool rows before omitting history and reading files: %j', async ({ dryRun, tools }) => {
    const saved = [initial[0], { ...initial[1], extra: { files: [{ text: 'Retained attachment' }] } },
        { name: 'Reader', is_user: true, mes: 'Last eligible question', extra: { files: [tools ? { text: 'Question attachment' } : { url: '/user/files/missing.txt' }] } },
        { name: 'Narrator', is_user: false, is_system: true, mes: 'Hidden tail', extra: { files: 'Must not validate' } },
        { name: 'Aria', is_user: false, is_system: true, mes: 'Tool tail', extra: { tool_invocations: [], files: [{ url: '/user/files/missing.txt' }] } }];
    writeChat(file, saved);
    const settings = readSettings(directories); settings.oai_settings.function_calling = tools; writeSettings(directories, settings);
    const bridge = owner();
    await bridge.generate({ ...config, type: 'swipe', dryRun });
    const prompt = dryRun ? bridge.events.find(row => row.event === 'generate_after_data').args[0].prompt : bodies[0].messages;
    expect(prompt).toContainEqual({ role: 'assistant', content: 'Retained attachment\n\nGreeting' });
    expect(prompt.some(row => row.role === 'user' && row.content === 'Question attachment\n\nLast eligible question')).toBe(tools);
    expect(JSON.stringify(prompt)).not.toMatch(/Hidden tail|Tool tail|missing\.txt/);
    if (dryRun) { expect(readChat(file)).toEqual(saved); expect(records).toEqual([]); expect(calls).toBe(0); expect(bridge.authorizeDispatch).not.toHaveBeenCalled(); }
    else { expect(readChat(file).slice(1, -1)).toEqual(saved.slice(1)); expect(calls).toBe(1); }
});

test.each(['user', 'system'].flatMap(role => ['decline', 'settings cancellation', 'provider failure', 'cleanup cancellation', 'publication failure'].map(outcome => ({ role, outcome }))))('source swipe preserves all raw rows and swipe slots after failure: %j', async ({ role, outcome }) => {
    const saved = [...initial, { name: 'Reader', is_user: role === 'user', is_system: role === 'system', mes: 'Saved swipe target', swipes: ['Saved swipe target', 'Other', null], swipe_id: 0 }];
    writeChat(file, saved); providerFailure = outcome === 'provider failure';
    const bridge = owner({
        onEmit(event) { if (event === 'chat_completion_settings_ready' && outcome === 'settings cancellation') cancel(records[0]); },
        authorizeDispatch: async () => { if (outcome === 'decline') throw Error('Declined'); },
        cleanUpMessage: async text => { if (outcome === 'cleanup cancellation') cancel(records[0]); return text; },
        withTranscriptEffects: async publish => { if (outcome === 'publication failure') throw Error('Publication failed'); publish(); },
    });
    await expect(bridge.generate({ ...config, type: 'swipe' })).rejects.toBeDefined();
    expect(readChat(file)).toEqual(saved); expect(records[0]).toMatchObject({ committed: false, drained: true });
    expect(calls).toBe(['provider failure', 'cleanup cancellation', 'publication failure'].includes(outcome) ? 1 : 0);
});

test.each(['user', 'system'])('source swipe schema keeps a last %s target and all saved alternatives', async role => {
    const saved = [...initial, { name: 'Reader', is_user: role === 'user', is_system: role === 'system', mes: 'Schema swipe target', swipes: ['Schema swipe target', 'Other'], swipe_id: 0 }];
    writeChat(file, saved); providerText = '{"answer":"Value"}';
    const settings = readSettings(directories); settings.oai_settings.stream_openai = false; writeSettings(directories, settings);
    await expect(owner().generate({ ...config, type: 'swipe', options: { jsonSchema: ordinarySchema } })).resolves.toBe('{"answer":"Value"}');
    expect(JSON.stringify(bodies[0].messages)).not.toContain('Schema swipe target');
    expect(readChat(file)).toEqual(saved); expect(calls).toBe(1);
    expect(records[0]).toMatchObject({ status: 'done', committed: false, snapshot: { messageIndex: null, sourceRawResult: '{"answer":"Value"}' } });
});


test('actual prompt macro effects pass through the trusted publication wrapper before settings consent', async () => {
    const withMacroEffects = jest.fn(async publish => publish());
    const bridge = owner({ withMacroEffects, onEmit(event) {
        if (event === 'chat_completion_settings_ready') expect(readChat(file)[0].chat_metadata.variables).toMatchObject({ sourceMarker: 'updated' });
    } });
    await bridge.generate({ ...config, input: '{{setvar::sourceMarker::updated}}Question' });
    expect(withMacroEffects).toHaveBeenCalled();
    expect(records[0]).toMatchObject({ status: 'done', committed: true });
    expect(calls).toBe(1);
});

test('owner disposal before admission prevents a durable worker and provider dispatch', async () => {
    let bridge;
    bridge = owner({ onEmit(event) { if (event === 'generation_started') bridge.dispose(); } });
    await expect(bridge.generate(config)).rejects.toMatchObject({ code: 'conflict' });
    expect(records).toEqual([]);
    expect(bridge.authorizeDispatch).not.toHaveBeenCalled();
    expect(calls).toBe(0);
    expect(readChat(file)).toEqual(initial);
});

test('owner disposal from admission cancels the saved caller key before preparation', async () => {
    let bridge;
    bridge = owner({ onAdmission(record) { records.push(record); bridge.dispose(); } });
    await expect(bridge.generate(config)).rejects.toMatchObject({ code: 'conflict' });
    expect(records[0]).toMatchObject({ status: 'cancelled', providerDispatched: false, committed: false });
    expect(bridge.authorizeDispatch).not.toHaveBeenCalled();
    expect(calls).toBe(0);
    expect(readChat(file)).toEqual(initial);
});

test.each(['normal', undefined])('ordinary %s reads input after both awaited hooks and confirms the final literal', async type => {
    let input = 'Original question';
    const takeInput = jest.fn(async () => input);
    const bridge = owner({ takeInput, async onEmit(event) {
        if (event === 'generation_started') { await Promise.resolve(); input = 'Started edit'; }
        if (event === 'GENERATION_AFTER_COMMANDS') { expect(input).toBe('Started edit'); await Promise.resolve(); input = 'After-commands edit'; }
    } });
    await bridge.generate({ ...config, type, input: 'Stale request input' });
    expect(takeInput).toHaveBeenCalledTimes(1);
    expect(bridge.authorizeDispatch).toHaveBeenCalledWith(expect.objectContaining({ input: 'After-commands edit', type: 'normal' }));
    expect(readChat(file).slice(-2).map(row => row.mes)).toEqual(['After-commands edit', 'Reply']);
    expect(JSON.stringify(bodies)).not.toContain('Stale request input');
});

test('cancellation while input handoff is pending cannot admit or dispatch its late result', async () => {
    let release, started;
    const pending = new Promise(resolve => { started = resolve; });
    const bridge = owner({ takeInput: () => { started(); return new Promise(resolve => { release = resolve; }); } });
    const result = bridge.generate(config); await pending;
    bridge.dispose(); release('Late input');
    await expect(result).rejects.toMatchObject({ code: 'conflict' });
    expect(records).toEqual([]); expect(calls).toBe(0); expect(readChat(file)).toEqual(initial);
});

test.each([
    ['normal', '/echo new slash', 'unsupported'],
    ['normal', null, 'validation'], ['normal', 'x'.repeat(1_048_577), 'validation'],
])('invalid post-hook %s input fails before admission (%#)', async (type, input, code) => {
    const bridge = owner({ takeInput: async () => input });
    await expect(bridge.generate({ ...config, type })).rejects.toMatchObject({ code });
    expect(records).toEqual([]); expect(calls).toBe(0); expect(readChat(file)).toEqual(initial);
});

test.each(['regenerate', 'swipe', 'dry-run'])('%s never consumes the pending textarea', async type => {
    const takeInput = jest.fn(() => { throw Error('Must not read textarea'); });
    const processCommands = jest.fn(async () => { throw Error('Must not process commands'); });
    const bridge = owner({ takeInput, processCommands });
    await bridge.generate({ ...config, type: type === 'dry-run' ? 'normal' : type, dryRun: type === 'dry-run' });
    expect(takeInput).not.toHaveBeenCalled();
    expect(processCommands).not.toHaveBeenCalled();
});

test.each(['normal', undefined, 'continue'].flatMap(type => ['', 'Consumed automatic input'].map(input => ({ type, input }))))('automatic trigger consumes input without saving a user or send_if_empty row: %j', async ({ type, input }) => {
    const settings = createSession(request).settings;
    settings.oai_settings.send_if_empty = 'Must not send fallback'; writeSettings(directories, settings);
    const takeInput = jest.fn(async () => input), bridge = owner({ takeInput });
    await bridge.generate({ ...config, type, options: { automatic_trigger: true } });
    expect(takeInput).toHaveBeenCalledWith(type ?? 'normal');
    expect(bridge.authorizeDispatch).toHaveBeenCalledWith(expect.objectContaining({ input, type: type ?? 'normal' }));
    expect(bridge.events.slice(0, 2).map(row => row.args)).toEqual([[type, { automatic_trigger: true }, false], [type, { automatic_trigger: true }, false]]);
    expect(calls).toBe(1); expect(records[0]).toMatchObject({ status: 'done', committed: true });
    expect(JSON.stringify(bodies)).not.toContain('Consumed automatic input');
    expect(JSON.stringify(bodies).includes('Must not send fallback')).toBe(type !== 'continue');
    const saved = readChat(file);
    if (type === 'continue') expect(saved.slice(1).map(row => row.mes)).toEqual(['GreetingReply']);
    else expect(saved.slice(1).map(row => row.mes)).toEqual(['Greeting', 'Reply']);
    expect(saved.slice(1).some(row => row.is_user)).toBe(false);
});

test.each(['denied', 'cancelled', 'provider failure'])('automatic trigger preserves the transcript after %s', async outcome => {
    providerFailure = outcome === 'provider failure';
    const bridge = owner({ async authorizeDispatch() {
        if (outcome === 'denied') throw Error('Declined automatic trigger');
        if (outcome === 'cancelled') bridge.dispose();
    } });
    await expect(bridge.generate({ ...config, options: { automatic_trigger: true } })).rejects.toThrow();
    expect(calls).toBe(providerFailure ? 1 : 0); expect(readChat(file)).toEqual(initial); expect(records[0].committed).toBe(false);
});

test('automatic dry-run neither consumes the textarea nor publishes a turn', async () => {
    const takeInput = jest.fn(() => { throw Error('Must not consume dry input'); }), bridge = owner({ takeInput });
    await bridge.generate({ ...config, options: { automatic_trigger: true }, dryRun: true });
    expect(takeInput).not.toHaveBeenCalled(); expect(bridge.authorizeDispatch).not.toHaveBeenCalled();
    expect(calls).toBe(0); expect(records).toEqual([]); expect(readChat(file)).toEqual(initial);
});

test.each(['normal', 'regenerate', 'continue', 'swipe', 'quiet'])('source dry-run %s ignores textarea and preserves saved state without dispatch', async type => {
    const before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
    const onControlsActivated = jest.fn(), withMacroEffects = jest.fn(), withTranscriptEffects = jest.fn();
    const bridge = owner({ onControlsActivated, withMacroEffects, withTranscriptEffects, onEmit(event, args) {
        if (event === 'chat_completion_prompt_ready') {
            expect(args[0].dryRun).toBe(true);
            expect(args[0].chat.some(row => row.content === 'Greeting')).toBe(type !== 'swipe');
            expect(JSON.stringify(args[0])).not.toContain('Ignored input');
            args[0].chat.push({ role: 'system', content: 'Dry callback edit' });
        }
        if (event === 'generate_after_data') {
            expect(args[1]).toBe(true);
            expect(args[0].prompt.at(-1)).toEqual({ role: 'system', content: 'Dry callback edit' });
        }
    } });
    await expect(bridge.generate({ type, input: '/echo Ignored input', dryRun: true })).resolves.toBeUndefined();
    expect(bridge.events.filter(row => ['generation_started', 'GENERATION_AFTER_COMMANDS'].includes(row.event)).map(row => row.args[2])).toEqual([true, true]);
    expect(bridge.authorizeDispatch).not.toHaveBeenCalled(); expect(onControlsActivated).not.toHaveBeenCalled();
    expect(withMacroEffects).not.toHaveBeenCalled(); expect(withTranscriptEffects).not.toHaveBeenCalled();
    expect(records).toEqual([]); expect(calls).toBe(0);
    expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
});

test.each(['generation_started', 'GENERATION_AFTER_COMMANDS', 'chat_completion_prompt_ready', 'generate_after_data'])('source dry-run cancels during awaited %s without admission', async phase => {
    let bridge;
    bridge = owner({ onEmit(event) { if (event === phase) bridge.dispose(); } });
    await expect(bridge.generate({ ...config, dryRun: true })).rejects.toMatchObject({ code: 'conflict' });
    expect(records).toEqual([]); expect(calls).toBe(0);
    expect(bridge.authorizeDispatch).not.toHaveBeenCalled(); expect(readChat(file)).toEqual(initial);
});

test.each(['normal', 'quiet'])('source %s dry-run discards character macro mutations and scans without activating or persisting timed effects', async type => {
    const settings = readSettings(directories);
    settings.world_info_settings = { world_info: { globalSelect: ['Dry lore'] }, world_info_budget: 100 };
    writeSettings(directories, settings);
    fs.writeFileSync(path.join(directories.worlds, 'Dry lore.json'), JSON.stringify({ entries: { 0: { uid: 0, constant: true, content: 'Dry lore text', position: 0, order: 100, sticky: 2 } } }));
    fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Aria', description: '{{setvar::dryLocal::one}}{{setglobalvar::dryGlobal::two}}Guide' })));
    const before = fs.readFileSync(file), saved = fs.readFileSync(path.join(root, 'settings.json')), scans = [];
    const bridge = owner({ dryRunWorldInfoListeners: () => ({
        async onWorldInfoEntriesLoaded(lores) { expect(lores.globalLore).toHaveLength(1); },
        async onWorldInfoScanDone(data) { scans.push(data); expect(data.timedEffects.callbackState().isDryRun).toBe(true); },
        async onWorldInfoActivated() { throw Error('Dry-run must not activate World Info'); },
    }) });
    await bridge.generate({ ...config, type, dryRun: true });
    expect(scans.length).toBeGreaterThan(0);
    expect(JSON.stringify(bridge.events.find(row => row.event === 'generate_after_data').args[0])).toContain('Dry lore text');
    expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(saved);
    expect(records).toEqual([]); expect(calls).toBe(0);
});

test.each([{}, { automatic_trigger: true, force_name2: false, quietToLoud: true, skipWIAN: true, force_chid: 999999, quietImage: { unconsumed: true } }])('source quiet dry-run preserves supplied lifecycle flags and ignores private output options: %j', async flags => {
    const paths = [file, path.join(root, 'settings.json')], before = paths.map(file => fs.readFileSync(file));
    const takeInput = jest.fn(), processCommands = jest.fn(), onControlsActivated = jest.fn(), withMacroEffects = jest.fn(), withTranscriptEffects = jest.fn();
    const bridge = owner({ takeInput, processCommands, onControlsActivated, withMacroEffects, withTranscriptEffects });
    await expect(bridge.generate({ type: 'quiet', input: '/echo {{setvar::textarea::no}}{{setglobalvar::textarea::no}}', dryRun: true, options: {
        ...flags, quietName: '{{setvar::quietName::no}}', jsonSchema: { invalid: '{{setglobalvar::schema::no}}' }, depth: 999999,
    } })).resolves.toBeUndefined();
    expect(bridge.events.filter(row => ['generation_started', 'GENERATION_AFTER_COMMANDS'].includes(row.event)).map(row => row.args)).toEqual([['quiet', flags, true], ['quiet', flags, true]]);
    const data = bridge.events.find(row => row.event === 'generate_after_data');
    expect(data.args[1]).toBe(true); expect(JSON.stringify(data.args[0])).not.toContain('/echo');
    for (const callback of [takeInput, processCommands, onControlsActivated, withMacroEffects, withTranscriptEffects, bridge.authorizeDispatch]) expect(callback).not.toHaveBeenCalled();
    expect(paths.map(file => fs.readFileSync(file))).toEqual(before); expect(calls).toBe(0); expect(records).toEqual([]);
});

test('ordinary runtime rejects non-dry quiet before hooks, admission and send authorization', async () => {
    const takeInput = jest.fn(), processCommands = jest.fn(), bridge = owner({ takeInput, processCommands });
    await expect(bridge.generate({ ...config, type: 'quiet' })).rejects.toMatchObject({ code: 'unsupported' });
    expect(bridge.events).toEqual([]); expect(records).toEqual([]); expect(calls).toBe(0);
    expect(takeInput).not.toHaveBeenCalled(); expect(processCommands).not.toHaveBeenCalled(); expect(bridge.authorizeDispatch).not.toHaveBeenCalled();
    expect(readChat(file)).toEqual(initial);
});

test.each([
    { input: 'Default question', dryRun: false, expected: 'Default question' },
    { input: '', dryRun: false, expected: 'Send-if-empty text' },
    { input: '/echo ignored default dry-run', dryRun: true },
])('omitted source type preserves undefined lifecycle args and normal behavior: %j', async ({ input, dryRun, expected }) => {
    const settings = readSettings(directories); settings.oai_settings.send_if_empty = 'Send-if-empty text'; writeSettings(directories, settings);
    const bridge = owner();
    const result = await bridge.generate({ input, dryRun });
    if (dryRun) expect(result).toBeUndefined();
    else expect(result).toEqual(expect.any(String));
    expect(bridge.events.filter(row => ['generation_started', 'GENERATION_AFTER_COMMANDS'].includes(row.event)).map(row => row.args)).toEqual([[undefined, {}, dryRun], [undefined, {}, dryRun]]);
    if (dryRun) { expect(records).toEqual([]); expect(readChat(file)).toEqual(initial); }
    else {
        expect(records[0]).toMatchObject({ type: 'normal', status: 'done', committed: true });
        expect(readChat(file).slice(-2).map(row => row.mes)).toEqual([expected, 'Reply']);
        expect(bridge.authorizeDispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'normal', input }));
    }
    expect(calls).toBe(dryRun ? 0 : 1);
});

test.each([true, false].flatMap(dryRun => (dryRun ? ['normal', 'quiet'] : ['normal']).flatMap(type => [true, false].map(skipWIAN => ({ type, dryRun, skipWIAN })))))('ordinary source quiet_prompt and skipWIAN preserve input and publication boundaries: %j', async ({ type, dryRun, skipWIAN }) => {
    const settings = readSettings(directories);
    settings.world_info_settings = { world_info: { globalSelect: ['Ordinary'] }, world_info_budget: 100 };
    writeSettings(directories, settings);
    fs.writeFileSync(path.join(directories.worlds, 'Ordinary.json'), JSON.stringify({ entries: {
        0: { uid: 0, key: ['QUIET_KEY'], content: 'Ordinary before', position: 0, order: 100 },
        1: { uid: 1, key: ['QUIET_KEY'], content: 'Ordinary depth', position: 4, depth: 0, role: 0, order: 90 },
    } }));
    fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Aria', description: 'Quiet field {{getvar::ordinary_quiet}}' })));
    const before = fs.readFileSync(file), saved = fs.readFileSync(path.join(root, 'settings.json'));
    const bridge = owner();
    await bridge.generate({ ...config, type, dryRun, options: { quiet_prompt: '{{incvar::ordinary_quiet}} QUIET_KEY {{char}}', skipWIAN } });
    const prompt = bridge.events.find(row => row.event === 'generate_after_data').args[0].prompt;
    const text = JSON.stringify(prompt);
    expect(text).toContain('Quiet field 1'); expect(text).toContain('1 QUIET_KEY Aria'); expect(text).toContain('Ordinary before');
    expect(text.includes('Ordinary depth')).toBe(!skipWIAN);
    expect(prompt.some(row => row.role === 'user' && row.content === 'Question')).toBe(!dryRun);
    if (dryRun) {
        expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(saved);
        expect(records).toEqual([]); expect(bridge.authorizeDispatch).not.toHaveBeenCalled();
    } else {
        expect(readChat(file)[0].chat_metadata.variables.ordinary_quiet).toBe(1);
        expect(readChat(file).slice(-2).map(row => row.mes)).toEqual(['Question', 'Reply']);
        expect(bodies[0].messages).toEqual(prompt);
    }
    expect(calls).toBe(dryRun ? 0 : 1);
});

test.each(['normal', 'regenerate', 'continue', 'swipe', 'quiet', 'empty', 'disabled', 'missing', 'cancel'].flatMap(type => ['empty', 'disabled', 'missing', 'cancel'].includes(type) ? ['normal', 'quiet'].map(generationType => ({ type, generationType })) : [{ type, generationType: type }]))('source group dry-run selects first enabled existing member without drawing or writing: %j', async ({ type, generationType }) => {
    const group = { name: 'Team', members: ['Missing.png', 'Aria.png', 'Aria.png'], disabled_members: [], chats: ['Shared'], chat_id: 'Shared', activation_strategy: 1 };
    if (type === 'empty') group.members = [];
    if (type === 'disabled') group.disabled_members = ['Aria.png'];
    if (type === 'missing') group.members = ['Missing.png'];
    const groupFile = path.join(directories.groups, 'Team.json'), chatFile = path.join(directories.groupChats, 'Shared.jsonl');
    fs.writeFileSync(groupFile, JSON.stringify(group));
    writeChat(chatFile, [{ name: 'Aria', original_avatar: 'Aria.png', is_user: false, mes: 'Shared history' }]);
    const settings = readSettings(directories);
    settings.oai_settings.prompts = [{ identifier: 'main', role: 'system', content: 'Group={{group}};char={{char}};description={{description}}', system_prompt: true }, { identifier: 'chatHistory', role: 'system', marker: true }];
    settings.oai_settings.prompt_order = [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'chatHistory', enabled: true }] }];
    writeSettings(directories, settings);
    const before = [chatFile, groupFile, path.join(root, 'settings.json')].map(file => fs.readFileSync(file));
    const onDryRunGroupSelection = jest.fn(async () => { if (type === 'cancel') bridge.dispose(); });
    const bridge = owner({ selected: { groupId: 'Team', chatId: 'Shared' }, onDryRunGroupSelection });
    const pending = bridge.generate({ type: generationType, options: { quiet_prompt: 'Group quiet {{char}}/{{description}}', skipWIAN: true, force_name2: true, quietToLoud: true, quietName: 'Ignored {{incvar::ignored_name}}', force_chid: 999999, jsonSchema: { unsupported: '{{incglobalvar::ignored_schema}}' }, depth: 999999 }, input: '/echo retained', dryRun: true });
    if (type === 'cancel') await expect(pending).rejects.toMatchObject({ code: 'conflict' }); else await expect(pending).resolves.toBeUndefined();
    const inactive = ['empty', 'disabled', 'missing'].includes(type);
    expect(onDryRunGroupSelection).toHaveBeenCalledWith(inactive ? null : 0);
    const data = bridge.events.find(row => row.event === 'generate_after_data');
    if (inactive || type === 'cancel') expect(data).toBeUndefined();
    else {
        expect(JSON.stringify(data.args[0].prompt)).toContain('char=;description=Guide');
        expect(JSON.stringify(data.args[0].prompt)).toContain('Group quiet /Guide');
        expect(JSON.stringify(data.args[0].prompt)).not.toContain('/echo retained');
        expect(JSON.stringify(data.args[0].prompt).includes('Shared history')).toBe(type !== 'swipe');
    }
    expect(bridge.events.some(row => ['group_wrapper_started', 'group_member_drafted', 'world_info_activated'].includes(row.event))).toBe(false);
    expect([chatFile, groupFile, path.join(root, 'settings.json')].map(file => fs.readFileSync(file))).toEqual(before);
    expect(records).toEqual([]); expect(calls).toBe(0); expect(bridge.authorizeDispatch).not.toHaveBeenCalled();
});

test.each(['fallback', 'continue'])('ordinary %s stages user token count and Persona metadata before generation', async mode => {
    const settings = readSettings(directories), avatar = 'Reader.png';
    settings.user_avatar = avatar;
    settings.power_user = { message_token_count_enabled: true, personas: { [avatar]: 'Reader' } };
    settings.oai_settings.send_if_empty = 'Hello {{char}}';
    writeSettings(directories, settings);
    const requests = observeUserTokenRequests();
    await owner().generate({ ...config, type: mode === 'continue' ? 'continue' : 'normal', input: mode === 'continue' ? 'Hello {{char}}' : '' });
    const users = readChat(file).filter(row => row.is_user);
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ force_avatar: '/thumbnail?type=persona&file=Reader.png', extra: { token_count: 9, isSmallSys: false } });
    expect(requests).toEqual([{ text: 'Hello Aria', model: 'gpt-4', padding: undefined }]);
});

function observeUserTokenRequests() {
    const requests = [], post = Worker.prototype.postMessage;
    jest.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (message, ...args) {
        if (message.payload?.operation === 'tokenCount') requests.push(message.payload.input);
        return post.call(this, message, ...args);
    });
    return requests;
}

test.each([false, true].flatMap(enabled => [false, true].flatMap(registered => [false, true].map(experimental_macro_engine => ({ enabled, registered, experimental_macro_engine })))))('ordinary user metadata counts transformed text before bias removal and locks only registered Personas: %j', async ({ enabled, registered, experimental_macro_engine }) => {
    const avatar = 'Reader #中文%.png', settings = readSettings(directories);
    settings.user_avatar = avatar;
    settings.power_user = { experimental_macro_engine, message_token_count_enabled: enabled, personas: registered ? { [avatar]: 'Reader' } : {} };
    settings.extension_settings.regex = [{ findRegex: '/Question/g', replaceString: 'Stored', placement: [1] }, { findRegex: '/Stored/g', replaceString: 'Prompt', placement: [1], promptOnly: true }];
    writeSettings(directories, settings);
    providerEnvelope = { choices: [{ index: 0, message: { role: 'assistant', content: 'Reply' }, finish_reason: 'stop' }], usage: { prompt_tokens: 900, completion_tokens: 20, total_tokens: 920 } };
    const requests = observeUserTokenRequests();
    await owner().generate({ ...config, input: 'Question {{char}} {{bias "Chosen"}}' });
    const message = readChat(file).at(-2), tokenText = 'Stored Aria {{bias "Chosen"}}';
    expect(message).toMatchObject({ is_user: true, mes: 'Stored Aria', swipes: ['Stored Aria'], extra: { isSmallSys: false, bias: ' Chosen' } });
    if (enabled) {
        const encoder = encoding_for_model('gpt-4');
        try { expect(message.extra.token_count).toBe(encoder.encode(tokenText).length + 6); } finally { encoder.free(); }
        expect(requests).toEqual([{ text: tokenText, model: 'gpt-4', padding: undefined }]);
    } else {
        expect(message.extra).not.toHaveProperty('token_count');
        expect(requests).toEqual([]);
    }
    if (registered) expect(message.force_avatar).toBe(`/thumbnail?type=persona&file=${encodeURIComponent(avatar)}`);
    else expect(message).not.toHaveProperty('force_avatar');
    expect(bodies[0].messages).toContainEqual({ role: 'user', content: 'Prompt Aria' });
});

test('ordinary user counting retains the source zero-padding estimate setting', async () => {
    const settings = readSettings(directories);
    settings.power_user = { message_token_count_enabled: true, token_padding: 0 };
    writeSettings(directories, settings);
    await owner().generate({ ...config, input: '你好🙂 Hello world' });
    expect(readChat(file).at(-2).extra.token_count).toBe(Math.ceil(Buffer.byteLength('你好🙂 Hello world', 'utf8') / 3.35));
});

test('ordinary attachment-only user counting stores zero without counting file contents or titles', async () => {
    const settings = readSettings(directories); settings.power_user = { message_token_count_enabled: true }; writeSettings(directories, settings);
    const name = 'metadata-count.txt', text = 'Attachment contents must not count as staged user input';
    fs.writeFileSync(path.join(directories.files, name), text);
    const attachment = { url: '/users/files/' + name, name, size: Buffer.byteLength(text), created: 123 };
    const requests = observeUserTokenRequests();
    await owner({ takeInput: async () => ({ input: '', files: [attachment] }) }).generate(config);
    expect(readChat(file).at(-2)).toMatchObject({ is_user: true, mes: '', extra: { token_count: 0, files: [attachment] } });
    expect(requests).toEqual([{ text: '', model: undefined, padding: undefined }]);
    expect(JSON.stringify(bodies[0].messages)).toContain(text);
});

test('ordinary group shares staged counting and registered Persona locking without counting subsequent members', async () => {
    const group = ordinaryGroup(), settings = readSettings(directories), avatar = 'Group Reader.png';
    settings.user_avatar = avatar; settings.power_user = { message_token_count_enabled: true, personas: { [avatar]: 'Reader' } };
    writeSettings(directories, settings);
    const inputs = ['Hello {{char}}', ''], requests = observeUserTokenRequests();
    await owner({ selected: group.selected, peekGroupInput: async () => inputs[0], takeInput: async () => inputs.shift() }).generate(config);
    const users = readChat(group.chatFile).filter(row => row.is_user);
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ mes: 'Hello Aria', force_avatar: `/thumbnail?type=persona&file=${encodeURIComponent(avatar)}`, extra: { isSmallSys: false, token_count: 9 } });
    expect(requests).toEqual([{ text: 'Hello Aria', model: 'gpt-4', padding: undefined }]);
    expect(calls).toBe(2);
});

test.each(['character', 'group'].flatMap(target => ['cancel', 'dispose', 'conversation'].map(action => ({ target, action }))))('late ordinary user count fences $action for $target before macro effects, consent or transcript publication', async ({ target, action }) => {
    const group = target === 'group' ? ordinaryGroup() : undefined;
    const selected = group?.selected ?? { characterId: 'Aria', chatId: 'Chat' }, chatFile = group?.chatFile ?? file;
    const before = readChat(chatFile), settings = readSettings(directories);
    settings.power_user = { message_token_count_enabled: true }; writeSettings(directories, settings);
    let tokenWorker, tokenId, release, entered;
    const counted = new Promise(resolve => { entered = resolve; });
    const post = Worker.prototype.postMessage, emit = Worker.prototype.emit;
    jest.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (message, ...args) {
        if (message.payload?.operation === 'tokenCount') { tokenWorker = this; tokenId = message.id; }
        return post.call(this, message, ...args);
    });
    jest.spyOn(Worker.prototype, 'emit').mockImplementation(function (event, ...args) {
        if (this === tokenWorker && event === 'message' && args[0].id === tokenId && Object.hasOwn(args[0], 'result')) {
            release = () => emit.call(this, event, ...args);
            entered();
            return true;
        }
        return emit.call(this, event, ...args);
    });
    const publication = jest.fn(async publish => publish());
    const text = '{{setvar::uncounted::local}}{{setglobalvar::uncounted::global}}Hello {{char}}';
    const bridge = owner({ selected, peekGroupInput: async () => text, takeInput: async () => text, withTranscriptEffects: publication });
    const pending = expect(bridge.generate({ ...config, input: text })).rejects.toBeDefined();
    await counted;
    if (action === 'cancel') cancel(records[0]);
    if (action === 'dispose') bridge.dispose();
    if (action === 'conversation') selected.chatId = 'Other';
    release();
    await pending;
    expect(readChat(chatFile)).toEqual(before);
    expect(readSettings(directories).extension_settings.variables?.global?.uncounted).toBeUndefined();
    expect(bridge.authorizeDispatch).not.toHaveBeenCalled();
    expect(publication).not.toHaveBeenCalled();
    expect(calls).toBe(0);
    expect(records[0]).toMatchObject({ status: 'cancelled', committed: false, providerDispatched: false, drained: true });
    expect(bridge.events.filter(row => ['message_sent', 'message_received', 'generation_ended'].includes(row.event))).toEqual([]);
});

test.each([false, true])('ordinary source bias precedes input regex and fields while saving only cleaned user text (engine=%s)', async experimental_macro_engine => {
    const settings = readSettings(directories);
    settings.power_user = { experimental_macro_engine, user_prompt_bias: 'Unused fallback' };
    settings.extension_settings ??= {};
    settings.extension_settings.regex = [{ findRegex: '/Question/g', replaceString: 'Stored', placement: [1] }, { findRegex: '/Stored/g', replaceString: 'Prompt', placement: [1], promptOnly: true }];
    writeSettings(directories, settings);
    fs.writeFileSync(path.join(directories.characters, 'Aria.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Aria', description: 'Field sees {{getvar::stage}}' })));
    const input = 'Question {{bias "{{getvar::stage}} {{char}}"}} {{setvar::stage::input}}';
    await owner().generate({ ...config, input, options: { quiet_prompt: '{{setvar::stage::quiet}}Instruction' } });
    const saved = readChat(file);
    expect(saved.at(-2)).toMatchObject({ is_user: true, is_system: false, mes: 'Stored', swipes: ['Stored'], extra: { bias: ' quiet Aria', isSmallSys: false } });
    expect(saved[0].chat_metadata.variables.stage).toBe('input');
    expect(bodies[0].messages).toContainEqual({ role: 'user', content: 'Prompt' });
    expect(bodies[0].messages).toContainEqual({ role: 'assistant', content: ' quiet Aria' });
    expect(JSON.stringify(bodies[0].messages)).toContain('Field sees input');
    expect(JSON.stringify(bodies[0].messages)).not.toContain('Unused fallback');
    expect(records[0]).toMatchObject({ status: 'done', committed: true });
});

test.each([false, true])('bias-only source input saves a hidden generic system row without evaluating other input macros (engine=%s)', async experimental_macro_engine => {
    const settings = readSettings(directories); settings.power_user = { experimental_macro_engine, message_token_count_enabled: true, personas: { 'Reader.png': 'Reader' } }; settings.user_avatar = 'Reader.png'; writeSettings(directories, settings);
    const requests = observeUserTokenRequests();
    await owner().generate({ ...config, input: '{{bias "Chosen Aria"}}{{incvar::must_not_run}}' });
    const saved = readChat(file);
    expect(saved.slice(1).some(row => row.is_user)).toBe(false);
    expect(saved.at(-2)).toMatchObject({ name: 'SillyTavern System', force_avatar: 'img/five.png', is_user: false, is_system: true, mes: ' ', extra: { type: 'generic', swipeable: false, bias: ' Chosen Aria' } });
    expect(saved[0].chat_metadata.variables?.must_not_run).toBeUndefined();
    expect(saved.at(-2).extra).not.toHaveProperty('token_count');
    expect(requests).toEqual([]);
    expect(bodies[0].messages.at(-1)).toEqual({ role: 'assistant', content: ' Chosen Aria' });
    expect(bodies[0].messages.some(row => row.role === 'user' || row.content === ' ')).toBe(false);
});

test.each([false, true])('nested bias macros retain source removeMacros classification and a third input expansion (engine=%s)', async experimental_macro_engine => {
    const settings = readSettings(directories); settings.power_user = { experimental_macro_engine }; writeSettings(directories, settings);
    await owner().generate({ ...config, input: '{{bias "{{incvar::bias_seen}} {{char}}"}}' });
    const saved = readChat(file);
    expect(saved.at(-2)).toMatchObject({ is_user: true, is_system: false, mes: '', extra: { bias: ' 1 Aria' } });
    expect(saved[0].chat_metadata.variables.bias_seen).toBe(3);
    expect(bodies[0].messages.at(-1)).toEqual({ role: 'assistant', content: ' 2 Aria' });
});

test.each([
    ['user', { is_user: true, mes: 'Old question', extra: { bias: 'Historic {{char}}' } }, 'normal', '', 'Historic Aria'],
    ['system', { is_system: true, mes: 'Hidden', extra: { bias: 'Historic {{char}}' } }, 'regenerate', '', 'Historic Aria'],
    ['narrator', { mes: 'Story', extra: { type: 'narrator', bias: 'Historic {{char}}' } }, 'swipe', '', 'Historic Aria'],
    ['nearest empty bias', { is_user: true, mes: 'New question' }, 'normal', '', 'Fallback Aria'],
    ['nonempty literal', { is_user: true, mes: 'Old question', extra: { bias: 'Obsolete' } }, 'normal', 'Question', 'Fallback Aria'],
    ['malformed template', { is_user: true, mes: 'Old question' }, 'normal', '{{bias "broken}', 'Fallback Aria'],
])('ordinary source selects %s bias before staging (%s)', async (_label, row, type, input, expected) => {
    const settings = readSettings(directories); settings.power_user = { user_prompt_bias: 'Fallback {{char}}' }; writeSettings(directories, settings);
    writeChat(file, [initial[0], { is_user: true, mes: 'Older', extra: { bias: 'Obsolete' } }, row, initial[1]]);
    await owner().generate({ ...config, type, input });
    expect(bodies[0].messages.at(-1)).toEqual({ role: 'assistant', content: expected });
    expect(readChat(file).at(-1).mes).toBe('Reply');
});

test.each(['normal', 'regenerate', 'swipe'])('source %s dry-run uses historical bias, ignores textarea bias and discards expansion effects', async type => {
    const settings = readSettings(directories); settings.power_user = { user_prompt_bias: 'Unused fallback' }; writeSettings(directories, settings);
    writeChat(file, [initial[0], { is_user: true, mes: 'Question', extra: { bias: '{{incvar::history_bias}}Historic {{char}}' } }, initial[1]]);
    const before = fs.readFileSync(file), bridge = owner();
    await bridge.generate({ type, input: '{{bias "Ignored textarea"}}', dryRun: true });
    const prompt = bridge.events.find(row => row.event === 'generate_after_data').args[0].prompt;
    expect(prompt.at(-1)).toEqual({ role: 'assistant', content: '1Historic Aria' });
    expect(JSON.stringify(prompt)).not.toContain('Ignored textarea');
    expect(fs.readFileSync(file)).toEqual(before); expect(calls).toBe(0); expect(records).toEqual([]);
});

test.each(['normal', 'continue'])('automatic source %s resolves bias without staging an input row', async type => {
    const settings = readSettings(directories); settings.power_user = { user_prompt_bias: '{{incvar::fallback_seen}}Fallback' }; writeSettings(directories, settings);
    await owner().generate({ ...config, type, input: '{{bias "{{incvar::bias_seen}}Chosen"}}', options: { automatic_trigger: true } });
    const saved = readChat(file);
    expect(saved.slice(1).some(row => row.is_user || row.is_system)).toBe(false);
    expect(saved[0].chat_metadata.variables?.fallback_seen).toBeUndefined();
    if (type === 'normal') {
        expect(bodies[0].messages.at(-1)).toEqual({ role: 'assistant', content: ' 2Chosen' });
        expect(saved[0].chat_metadata.variables.bias_seen).toBe(2);
    } else {
        expect(JSON.stringify(bodies[0].messages)).not.toContain('Chosen');
        expect(saved[0].chat_metadata.variables?.bias_seen).toBeUndefined();
    }
});

test('source empty fallback text does not supply message bias and whitespace bias suppresses the configured prefix', async () => {
    const settings = readSettings(directories); settings.power_user = { user_prompt_bias: 'Configured prefix' }; settings.oai_settings.send_if_empty = 'Fallback {{bias "Not selected"}}'; writeSettings(directories, settings);
    await owner().generate({ ...config, input: '' });
    expect(readChat(file).at(-2).extra.bias).toBeUndefined();
    expect(bodies[0].messages.at(-1)).toEqual({ role: 'assistant', content: 'Configured prefix' });
    await owner().generate({ ...config, input: '{{bias " "}}' });
    expect(readChat(file).at(-2)).toMatchObject({ is_system: true, mes: ' ', extra: { bias: '  ' } });
    expect(JSON.stringify(bodies[1].messages)).not.toContain('Configured prefix');
});

test.each(['denied', 'cancelled', 'provider failure'])('source bias-only %s retains preparation effects without committing a hidden row', async outcome => {
    const bridge = owner({ authorizeDispatch: async () => {
        if (outcome === 'denied') throw Error('Parent declined');
        if (outcome === 'cancelled') cancel(records[0]);
    } });
    providerFailure = outcome === 'provider failure';
    await expect(bridge.generate({ ...config, input: '{{bias "Chosen"}}', options: { quiet_prompt: '{{incvar::prepared}}Instruction' } })).rejects.toBeDefined();
    const saved = readChat(file);
    expect(saved.slice(1)).toEqual(initial.slice(1)); expect(saved[0].chat_metadata.variables.prepared).toBe(1);
    expect(calls).toBe(outcome === 'provider failure' ? 1 : 0); expect(records[0].committed).toBe(false);
});

function configureImages(overrides = {}) {
    const settings = readSettings(directories);
    Object.assign(settings.oai_settings, { media_inlining: true, inline_image_quality: 'low' }, overrides);
    writeSettings(directories, settings);
}

function imageParts(messages) {
    return messages.flatMap(row => Array.isArray(row.content) ? row.content : []).filter(part => part.type === 'image_url');
}

test.each(['normal', 'regenerate', 'continue', 'swipe'].flatMap(type => [false, true].flatMap(dryRun => ['data', 'file', 'saved image'].map(mode => ({ type, dryRun, mode })))))('ordinary source image control prompt uses actual source packing: %j', async ({ type, dryRun, mode }) => {
    configureImages();
    fs.writeFileSync(path.join(directories.files, 'control.png'), imageBytes);
    fs.mkdirSync(path.join(directories.userImages, 'Aria'), { recursive: true });
    fs.writeFileSync(path.join(directories.userImages, 'Aria', 'control image.png'), imageBytes);
    const quietImage = mode === 'data' ? imageUrl : mode === 'file' ? '/user/files/control.png' : 'user/images/Aria/control%20image.png';
    const before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
    const withMacroEffects = jest.fn(async publish => publish()), withTranscriptEffects = jest.fn(async publish => publish()), onControlsActivated = jest.fn();
    const bridge = owner({ withMacroEffects, withTranscriptEffects, onControlsActivated });
    const streamed = await bridge.generate({ type, input: type === 'normal' ? 'Question' : '', dryRun, options: { quiet_prompt: '{{setvar::imagePrepared::yes}}Inspect {{char}}', quietImage } });
    if (dryRun) expect(streamed).toBeUndefined();
    else expect(streamed).toEqual(expect.any(String));
    const prompt = bridge.events.find(row => row.event === 'generate_after_data').args[0].prompt;
    const part = { type: 'image_url', image_url: { url: imageUrl, detail: 'low' } };
    expect(imageParts(prompt)).toEqual([part]);
    expect(prompt).toContainEqual({ role: 'system', content: [{ type: 'text', text: 'Inspect Aria' }, part] });
    expect(imageParts(bridge.events.find(row => row.event === 'chat_completion_prompt_ready').args[0].chat)).toEqual([part]);
    expect(prompt.some(row => row.role === 'user' && row.content === 'Question')).toBe(type === 'normal' && !dryRun);
    expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    if (dryRun) {
        expect(fs.readFileSync(file)).toEqual(before);
        expect(records).toEqual([]); expect(calls).toBe(0);
        expect(bridge.authorizeDispatch).not.toHaveBeenCalled(); expect(onControlsActivated).not.toHaveBeenCalled();
        expect(withMacroEffects).not.toHaveBeenCalled(); expect(withTranscriptEffects).not.toHaveBeenCalled();
    } else {
        expect(calls).toBe(1); expect(bodies[0].messages).toEqual(prompt);
        expect(bridge.authorizeDispatch).toHaveBeenCalledTimes(1); expect(withTranscriptEffects).toHaveBeenCalledTimes(1);
        const saved = readChat(file);
        expect(saved[0].chat_metadata.variables.imagePrepared).toBe('yes');
        expect(saved.at(-1).mes).toBe(type === 'continue' ? 'GreetingReply' : 'Reply');
        if (type === 'swipe') expect(saved.slice(1, -1)).toEqual(initial.slice(1));
        else expect(saved).toHaveLength(type === 'normal' ? 4 : 2);
        expect(JSON.stringify(saved)).not.toContain(imageUrl);
        expect(records[0]).toMatchObject({ status: 'done', committed: true, drained: true });
    }
});

test.each([false, true].flatMap(dryRun => ['modern data', 'modern file', 'modern gallery', 'legacy image', 'legacy swipes'].map(mode => ({ dryRun, mode }))))('ordinary source includes stored image history without rewriting attachments: %j', async ({ dryRun, mode }) => {
    configureImages();
    fs.writeFileSync(path.join(directories.files, 'history.png'), imageBytes);
    fs.mkdirSync(path.join(directories.userImages, 'Aria'), { recursive: true });
    fs.writeFileSync(path.join(directories.userImages, 'Aria', 'history.png'), imageBytes);
    const url = mode === 'modern data' ? imageUrl : mode === 'modern file' ? '/user/files/history.png' : '/user/images/Aria/history.png';
    const extra = mode === 'legacy image' ? { image: url, opaque: { keep: true } }
        : mode === 'legacy swipes' ? { image: url, image_swipes: ['https://ignored.invalid/unselected.png', url] }
            : mode === 'modern gallery' ? { media: [{ type: 'image', url: 'https://ignored.invalid/unselected.png' }, { type: 'image', url }], media_display: 'gallery', media_index: 1 }
                : { media: [{ type: 'image', url }] };
    writeChat(file, [initial[0], { ...initial[1], extra }]);
    const before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
    const bridge = owner();
    await bridge.generate({ ...config, dryRun });
    const prompt = bridge.events.find(row => row.event === 'generate_after_data').args[0].prompt;
    expect(imageParts(prompt)).toEqual([{ type: 'image_url', image_url: { url: imageUrl, detail: 'low' } }]);
    expect(prompt).toContainEqual(expect.objectContaining({ role: 'assistant', content: expect.arrayContaining([{ type: 'text', text: 'Greeting' }]) }));
    expect(readChat(file)[1].extra).toEqual(extra);
    expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    if (dryRun) { expect(fs.readFileSync(file)).toEqual(before); expect(records).toEqual([]); expect(calls).toBe(0); expect(bridge.authorizeDispatch).not.toHaveBeenCalled(); }
    else { expect(calls).toBe(1); expect(bodies[0].messages).toEqual(prompt); expect(records[0].committed).toBe(true); }
});

test.each([false, true].flatMap(dryRun => [
    ['disabled remote', { media_inlining: false }, 'Instruction', 'https://ignored.invalid/image.png'],
    ['disabled malformed', { media_inlining: false }, 'Instruction', 'data:image/png;base64,AAAA'],
    ['disabled object', { media_inlining: false }, 'Instruction', { ignored: true }],
    ['unsupported model', { chat_completion_source: 'openai', openai_model: 'gpt-3.5-turbo' }, 'Instruction', { ignored: true }],
    ['empty prompt', {}, '', 'data:image/png;base64,AAAA'],
    ['empty expanded prompt', {}, '{{setvar::ignoredImage::yes}}', { ignored: true }],
    ['missing prompt', {}, undefined, 'https://ignored.invalid/image.png'],
    ...[null, false, 0, ''].map(value => ['falsy image', {}, 'Instruction', value]),
].map(([reason, settings, quiet_prompt, quietImage]) => ({ dryRun, reason, settings, quiet_prompt, quietImage }))))('ordinary source ignores unconsumed invalid images: %j', async ({ dryRun, settings, quiet_prompt, quietImage }) => {
    configureImages({ reverse_proxy: `http://127.0.0.1:${server.address().port}/v1`, proxy_password: 'fixture-proxy-key', ...settings });
    const before = fs.readFileSync(file), saved = fs.readFileSync(path.join(root, 'settings.json'));
    const bridge = owner();
    const streamed = await bridge.generate({ ...config, dryRun, options: { quiet_prompt, quietImage } });
    if (dryRun) expect(streamed).toBeUndefined();
    else expect(streamed).toEqual(expect.any(String));
    const prompt = bridge.events.find(row => row.event === 'generate_after_data').args[0].prompt;
    expect(prompt.every(row => typeof row.content === 'string')).toBe(true);
    expect(imageParts(prompt)).toEqual([]);
    expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(saved);
    if (dryRun) { expect(fs.readFileSync(file)).toEqual(before); expect(records).toEqual([]); expect(calls).toBe(0); expect(bridge.authorizeDispatch).not.toHaveBeenCalled(); }
    else { expect(calls).toBe(1); expect(bodies[0].messages).toEqual(prompt); expect(records[0].committed).toBe(true); }
});

test.each([false, true].flatMap(dryRun => ['quiet image', 'stored image'].flatMap(location => [
    ['malformed', 'data:image/png;base64,AAAA'], ['remote', 'https://media.invalid/not-fetched.png'], ['object', { invalid: true }],
].map(([format, image]) => ({ dryRun, location, format, image })))))('ordinary source rejects consumed invalid images before publishing preparation effects: %j', async ({ dryRun, location, image }) => {
    configureImages();
    if (location === 'stored image') writeChat(file, [initial[0], { ...initial[1], extra: { media: [{ type: 'image', url: image }] } }]);
    const before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
    const withMacroEffects = jest.fn(async publish => publish()), withTranscriptEffects = jest.fn(async publish => publish());
    const bridge = owner({ withMacroEffects, withTranscriptEffects });
    await expect(bridge.generate({ ...config, dryRun, options: { quiet_prompt: '{{setvar::forbiddenImage::yes}}{{setglobalvar::forbiddenImage::yes}}Inspect', ...(location === 'quiet image' ? { quietImage: image } : {}) } })).rejects.toBeDefined();
    expect(withMacroEffects).not.toHaveBeenCalled(); expect(withTranscriptEffects).not.toHaveBeenCalled();
    expect(bridge.authorizeDispatch).not.toHaveBeenCalled(); expect(calls).toBe(0);
    expect(bridge.events.some(row => ['chat_completion_prompt_ready', 'generate_after_data', 'chat_completion_settings_ready'].includes(row.event))).toBe(false);
    expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    if (dryRun) expect(records).toEqual([]);
    else expect(records[0]).toMatchObject({ status: 'error', providerDispatched: false, committed: false, drained: true });
});

test.each(['declined', 'cancelled', 'late approval'])('ordinary image %s never publishes image, provider work or transcript', async outcome => {
    configureImages();
    let ready, approve;
    const awaitingConsent = new Promise(resolve => { ready = resolve; }), consent = new Promise(resolve => { approve = resolve; });
    const withTranscriptEffects = jest.fn(async publish => publish());
    const authorizeDispatch = jest.fn(async () => {
        if (outcome === 'declined') throw Error('Trusted parent declined image generation');
        if (outcome === 'cancelled') { cancel(records[0]); return; }
        ready(); await consent;
    });
    const before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
    const bridge = owner({ authorizeDispatch, withTranscriptEffects });
    const result = expect(bridge.generate({ ...config, options: { quiet_prompt: 'Inspect {{char}}', quietImage: imageUrl } })).rejects.toBeDefined();
    if (outcome === 'late approval') { await awaitingConsent; bridge.dispose(); approve(); }
    await result;
    expect(authorizeDispatch).toHaveBeenCalledTimes(1);
    expect(imageParts(bridge.events.find(row => row.event === 'generate_after_data').args[0].prompt)).toEqual([{ type: 'image_url', image_url: { url: imageUrl, detail: 'low' } }]);
    expect(calls).toBe(0); expect(bodies).toEqual([]); expect(withTranscriptEffects).not.toHaveBeenCalled();
    expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    expect(records[0]).toMatchObject({ providerDispatched: false, committed: false, drained: true });
    expect(bridge.events.some(row => ['message_sent', 'message_received', 'character_message_rendered'].includes(row.event))).toBe(false);
});

test.each([false, true].flatMap(dryRun => ['audio', 'video'].map(type => ({ dryRun, type }))))('ordinary source rejects consumed non-local media before macro publication: %j', async ({ dryRun, type }) => {
    configureImages(type === 'video' ? { chat_completion_source: 'makersuite', google_model: 'gemini-2.5-flash' } : {});
    writeChat(file, [initial[0], { ...initial[1], extra: { media: [{ type, url: 'https://media.invalid/not-fetched' }] } }]);
    const before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
    const withMacroEffects = jest.fn(async publish => publish()), withTranscriptEffects = jest.fn(async publish => publish());
    const bridge = owner({ withMacroEffects, withTranscriptEffects });
    await expect(bridge.generate({ ...config, dryRun, options: { quiet_prompt: '{{setvar::forbiddenMedia::yes}}Instruction' } })).rejects.toMatchObject({ code: 'validation' });
    expect(withMacroEffects).not.toHaveBeenCalled(); expect(withTranscriptEffects).not.toHaveBeenCalled();
    expect(bridge.authorizeDispatch).not.toHaveBeenCalled(); expect(calls).toBe(0);
    expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    if (dryRun) expect(records).toEqual([]);
    else expect(records[0]).toMatchObject({ status: 'error', providerDispatched: false, committed: false, drained: true });
});

test.each(['ordinary', 'quiet'].flatMap(mode => [false, true].flatMap(grouped => ['audio', 'video'].map(kind => ({ mode, grouped, kind })))))('source account-local $kind reaches $mode group=$grouped dispatch without changing stored attachments', async ({ mode, grouped, kind }) => {
    configureImages({ stream_openai: false, ...(kind === 'video' ? { chat_completion_source: 'makersuite', google_model: 'gemini-2.5-flash', reverse_proxy: `http://127.0.0.1:${server.address().port}` } : {}) });
    if (kind === 'video') providerEnvelope = generatedGoogleEnvelope([{ text: 'Reply' }]);
    const group = grouped ? ordinaryGroup({ members: ['Aria.png'] }) : undefined;
    const target = group?.chatFile ?? file, selected = group?.selected ?? { characterId: 'Aria', chatId: 'Chat' };
    const mediaName = kind === 'audio' ? 'voice.wav' : 'clip.webm', mediaBytes = kind === 'audio' ? silentWav() : tinyWebm;
    fs.writeFileSync(path.join(directories.files, mediaName), mediaBytes);
    const chat = readChat(target);
    chat[1].extra = { media: [{ type: kind === 'audio' ? 'video' : 'audio', url: 'https://ignored.invalid/unselected' }, { type: kind, url: `/user/files/${mediaName}` }], media_display: 'gallery', media_index: 1 };
    writeChat(target, chat);
    if (mode === 'ordinary') await owner({ selected }).generate({ ...config, input: '' });
    else {
        const host = { session: () => createSession(request), selection: () => selected, assertActive() {}, diagnostic() {}, applyMacroLike: text => text, async emit() {} };
        const bridge = createSourceQuietGeneration(host, request, { callerKey: randomUUID(), onAdmission: record => records.push(record), onOutput: async value => value.text, onUnblocked() {}, async onControlsActivated() {}, async onUserMessage() {}, getEphemeralStoppingStrings: () => [] });
        bridges.push(bridge);
        expect(await bridge.generateQuietPrompt({ quietPrompt: 'Listen' })).toBe('Reply');
    }
    if (kind === 'audio') {
        const parts = bodies[0].messages.flatMap(row => Array.isArray(row.content) ? row.content : []);
        expect(parts).toContainEqual({ type: 'input_audio', input_audio: { format: 'wav', data: mediaBytes.toString('base64') } });
    } else {
        const parts = bodies[0].contents.flatMap(row => row.parts);
        expect(parts).toContainEqual({ inlineData: { mimeType: 'video/webm', data: mediaBytes.toString('base64') } });
    }
    expect(fs.readFileSync(path.join(directories.files, mediaName))).toEqual(mediaBytes);
    expect(readChat(target)[1].extra).toEqual(chat[1].extra);
    expect(records[0]).toMatchObject({ status: 'done', providerDispatched: true, drained: true });
});

test('source local audio cancellation at consent does not dispatch or commit', async () => {
    configureImages();
    writeChat(file, [initial[0], { ...initial[1], extra: { media: [{ type: 'audio', url: dataUrl('audio/wav', silentWav()) }] } }]);
    const before = fs.readFileSync(file);
    const bridge = owner({ authorizeDispatch: async () => { cancel(records[0]); } });
    await expect(bridge.generate({ ...config, input: '' })).rejects.toBeDefined();
    expect(calls).toBe(0); expect(fs.readFileSync(file)).toEqual(before);
    expect(records[0]).toMatchObject({ providerDispatched: false, committed: false, drained: true });
});

test.each([false, true].flatMap(dryRun => [
    ['disabled', { media_inlining: false }, { media: [{ type: 'audio', url: 'https://ignored.invalid/audio' }, { type: 'image', url: { ignored: true } }] }],
    ['unselected', {}, { media: [{ type: 'video', url: 'https://ignored.invalid/video' }, { type: 'audio', url: 'https://ignored.invalid/audio' }], media_display: 'gallery', media_index: 0 }],
    ['unsupported video', {}, { video: 'https://ignored.invalid/video' }],
].map(([reason, settings, extra]) => ({ dryRun, reason, settings, extra }))))('ordinary source ignores unsupported or unselected stored media: %j', async ({ dryRun, settings, extra }) => {
    configureImages(settings);
    writeChat(file, [initial[0], { ...initial[1], extra }]);
    const before = fs.readFileSync(file), saved = fs.readFileSync(path.join(root, 'settings.json'));
    const bridge = owner();
    await bridge.generate({ ...config, dryRun });
    const prompt = bridge.events.find(row => row.event === 'generate_after_data').args[0].prompt;
    expect(imageParts(prompt)).toEqual([]);
    expect(readChat(file)[1].extra).toEqual(extra); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(saved);
    if (dryRun) { expect(fs.readFileSync(file)).toEqual(before); expect(records).toEqual([]); expect(calls).toBe(0); }
    else { expect(calls).toBe(1); expect(bodies[0].messages).toEqual(prompt); }
});

test.each(['chat_completion_prompt_ready', 'generate_after_data', 'chat_completion_settings_ready'].flatMap(phase => [
    ['remote', { type: 'image_url', image_url: { url: 'https://media.invalid/not-fetched.png' } }],
    ['malformed', { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
    ['audio', { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } }],
].map(([format, part]) => ({ phase, format, part }))))('ordinary source fences callback-injected consumed media before dispatch: %j', async ({ phase, part }) => {
    configureImages();
    const before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
    const withTranscriptEffects = jest.fn(async publish => publish());
    const bridge = owner({ withTranscriptEffects, onEmit(event, args) {
        if (event !== phase) return;
        const messages = event === 'chat_completion_prompt_ready' ? args[0].chat : event === 'generate_after_data' ? args[0].prompt : args[0].messages;
        messages.push({ role: 'user', content: [part] });
    } });
    await expect(bridge.generate({ ...config, options: { quiet_prompt: 'Inspect', quietImage: imageUrl } })).rejects.toBeDefined();
    expect(calls).toBe(0); expect(withTranscriptEffects).not.toHaveBeenCalled();
    expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    expect(records[0]).toMatchObject({ status: 'error', providerDispatched: false, committed: false, drained: true });
});

test.each([2 * 1024 * 1024 + 1, 6 * 1024 * 1024])('ordinary source bounds ignored unknown image configuration at six MiB (%i)', async length => {
    const quietImage = { ignored: 'x'.repeat(length) };
    const before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
    const bridge = owner();
    const pending = bridge.generate({ ...config, dryRun: true, options: { quietImage } });
    if (length < 6 * 1024 * 1024) {
        await expect(pending).resolves.toBeUndefined();
        expect(imageParts(bridge.events.find(row => row.event === 'generate_after_data').args[0].prompt)).toEqual([]);
    } else {
        await expect(pending).rejects.toMatchObject({ status: 413, code: 'validation' });
        expect(bridge.events).toEqual([]);
    }
    expect(records).toEqual([]); expect(calls).toBe(0); expect(bridge.authorizeDispatch).not.toHaveBeenCalled();
    expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
});

test('ordinary source retains validated images after final public settings edits', async () => {
    configureImages();
    const bridge = owner({ onEmit(event, args) {
        if (event === 'chat_completion_settings_ready') args[0].messages.push({ role: 'user', content: [{ type: 'text', text: 'Final image instruction' }, { type: 'image_url', image_url: { url: imageUrl, detail: 'high' } }] });
    } });
    await bridge.generate({ ...config, options: { quiet_prompt: 'Control', quietImage: imageUrl } });
    expect(calls).toBe(1);
    expect(imageParts(bodies[0].messages)).toEqual([{ type: 'image_url', image_url: { url: imageUrl, detail: 'low' } }, { type: 'image_url', image_url: { url: imageUrl, detail: 'high' } }]);
    expect(bodies[0].messages).toContainEqual({ role: 'user', content: [{ type: 'text', text: 'Final image instruction' }, { type: 'image_url', image_url: { url: imageUrl, detail: 'high' } }] });
    expect(records[0]).toMatchObject({ status: 'done', committed: true });
    expect(JSON.stringify(readChat(file))).not.toContain(imageUrl);
});

test.each(['normal', 'regenerate', 'continue', 'swipe', 'quiet', 'empty'])('ordinary group image dry-run preserves account state without admission: %s', async type => {
    configureImages();
    const group = { name: 'Team', members: type === 'empty' ? [] : ['Aria.png'], disabled_members: [], chats: ['Shared'], chat_id: 'Shared', activation_strategy: 1 };
    const groupFile = path.join(directories.groups, 'Team.json'), chatFile = path.join(directories.groupChats, 'Shared.jsonl');
    fs.writeFileSync(groupFile, JSON.stringify(group));
    writeChat(chatFile, [{ name: 'Aria', original_avatar: 'Aria.png', is_user: false, mes: 'Shared history' }]);
    const paths = [file, chatFile, groupFile, path.join(root, 'settings.json')], before = paths.map(file => fs.readFileSync(file));
    const onControlsActivated = jest.fn(), withMacroEffects = jest.fn(), withTranscriptEffects = jest.fn(), takeInput = jest.fn();
    const bridge = owner({ selected: { groupId: 'Team', chatId: 'Shared' }, onControlsActivated, withMacroEffects, withTranscriptEffects, takeInput });
    await expect(bridge.generate({ type: type === 'empty' ? 'normal' : type, input: '/echo ignored', dryRun: true, options: { quiet_prompt: '{{setvar::groupImage::yes}}{{setglobalvar::groupImage::yes}}Inspect group', quietImage: type === 'empty' ? { ignored: true } : imageUrl } })).resolves.toBeUndefined();
    const data = bridge.events.find(row => row.event === 'generate_after_data');
    if (type === 'empty') expect(data).toBeUndefined();
    else expect(imageParts(data.args[0].prompt)).toEqual([{ type: 'image_url', image_url: { url: imageUrl, detail: 'low' } }]);
    expect(paths.map(file => fs.readFileSync(file))).toEqual(before);
    expect(records).toEqual([]); expect(calls).toBe(0);
    expect(bridge.authorizeDispatch).not.toHaveBeenCalled(); expect(onControlsActivated).not.toHaveBeenCalled();
    expect(withMacroEffects).not.toHaveBeenCalled(); expect(withTranscriptEffects).not.toHaveBeenCalled(); expect(takeInput).not.toHaveBeenCalled();
});

test.each(['normal', 'regenerate', 'continue', 'swipe'].flatMap(type => [0, 1].map(depth => ({ type, depth }))))('ordinary streamed $type at depth $depth returns raw text and an independently injected cleanup chunk', async ({ type, depth }) => {
    providerText = ' \n<think>Provider thought</think>Reply\t ';
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = true;
    settings.power_user = { ...settings.power_user, trim_spaces: true, reasoning: { auto_parse: true, prefix: '<think>', suffix: '</think>' } };
    settings.extension_settings.regex = [{ id: 'raw-vs-saved', findRegex: '/Reply/g', replaceString: 'Cleaned', trimStrings: [], placement: [2], markdownOnly: false, promptOnly: false }];
    writeSettings(directories, settings);
    const cleanUpMessage = jest.fn(async (text, kind, reasoning, swipeStream, streamFinal) => {
        expect(text).toBe(`${streamFinal && type === 'continue' ? 'Greeting' : ''}${providerText}`);
        expect(reasoning).toBeUndefined();
        expect(swipeStream).toBeUndefined();
        expect(kind).toBe(type);
        expect(records[0].committed).toBe(false);
        expect(records[0].snapshot).toBeUndefined();
        return `${streamFinal ? 'Host-final' : 'Host-cleaned'} ${kind}`;
    });
    const onUnblocked = jest.fn();
    const bridge = owner({ cleanUpMessage, onUnblocked });
    const result = await bridge.generate({ ...config, type, input: type === 'normal' ? 'Question' : '', options: { depth } });
    const expected = `${type === 'continue' ? 'Greeting' : ''}${providerText}`;
    expect(result).toEqual(expect.any(String));
    expect(result.valueOf()).toBe(expected);
    expect(result.messageChunk).toBe(`Host-cleaned ${type}`);
    expect(result.fromStream).toBe(true);
    expect(JSON.stringify(result)).toBe(JSON.stringify(expected));
    expect(cleanUpMessage.mock.calls).toEqual([[providerText, type], [expected, type, undefined, undefined, true]]);
    expect(onUnblocked).toHaveBeenCalledTimes(1);
    expect(records[0]).toMatchObject({ status: 'done', committed: true, snapshot: { sourceOrdinaryResult: { text: expected, messageChunk: `Host-cleaned ${type}` } } });
    expect(records[0].snapshot).not.toHaveProperty('sourceRawResult');
    const persisted = JSON.parse(fs.readFileSync(path.join(root, 'api-v1-generations', `${records[0].requestId}.json`), 'utf8'));
    expect(persisted.snapshot.sourceOrdinaryResult).toEqual({ text: expected, messageChunk: `Host-cleaned ${type}`, fromStream: true });
    expect(readChat(file).at(-1).mes).toBe(`Host-final ${type}`);
    expect(records[0].text).toBe(`Host-final ${type}`);
});

test.each(['lifecycle', 'prompt regex', 'reasoning', 'empty reasoning', 'final prompt'])('continue returns raw prepared history and replaces its full canonical text with final source cleanup: %s', async phase => {
    const originalPrefix = phase === 'empty reasoning' ? '' : '  Original {{char}}\n';
    const expectedPrefix = phase === 'lifecycle' ? 'Changed before provider' : phase === 'prompt regex' ? '  Prompt-only Aria\n' : phase === 'empty reasoning' ? '' : '  Original Aria\n';
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = true;
    settings.power_user = { ...settings.power_user, reasoning: { add_to_prompts: true, max_additions: 2, prefix: '<think>', suffix: '</think>', separator: '\n' } };
    settings.extension_settings ??= {};
    settings.extension_settings.regex = phase === 'prompt regex' ? [{ id: 'continuation-prompt', findRegex: '/Original/g', replaceString: 'Prompt-only', placement: [2], promptOnly: true }] : [];
    writeSettings(directories, settings);
    writeChat(file, [initial[0], { ...initial[1], mes: originalPrefix, extra: { api: 'custom', model: 'gpt-4', reasoning: 'Existing thought' } }]);
    const cleanUpMessage = jest.fn(async (text, _type, _reasoning, _swipeStream, streamFinal) => `${streamFinal ? 'Final' : 'Delta'}:${text}`);
    const bridge = owner({ cleanUpMessage, onEmit(event, args) {
        if (phase === 'lifecycle' && event === 'generation_started') writeChat(file, [initial[0], { ...initial[1], mes: 'Changed before provider' }]);
        if (phase === 'final prompt' && event === 'chat_completion_prompt_ready') args[0].chat.at(-1).content = 'Changed final prompt';
    } });
    const result = await bridge.generate({ ...config, type: 'continue', input: '' });
    expect(String(result)).toBe(`${expectedPrefix}Reply`);
    expect(result.messageChunk).toBe('Delta:Reply');
    expect(cleanUpMessage.mock.calls).toEqual([['Reply', 'continue'], [`${expectedPrefix}Reply`, 'continue', undefined, undefined, true]]);
    expect(records[0].snapshot.sourceOrdinaryResult).toEqual({ text: `${expectedPrefix}Reply`, messageChunk: 'Delta:Reply', fromStream: true });
    expect(readChat(file).at(-1).mes).toBe(`Final:${expectedPrefix}Reply`);
    if (phase === 'prompt regex') expect(JSON.stringify(bodies[0].messages)).toContain('Prompt-only Aria');
    if (phase === 'reasoning' || phase === 'empty reasoning') expect(JSON.stringify(bodies[0].messages)).toContain('Existing thought');
    if (phase === 'final prompt') expect(bodies[0].messages.at(-1).content).toBe('Changed final prompt');
});

test.each([false, undefined])('ordinary effective nonstream with preference %j returns a source box without fromStream', async stream => {
    const settings = readSettings(directories);
    if (stream === undefined) {
        Object.assign(settings.oai_settings, { chat_completion_source: 'openai', openai_model: 'o1', reverse_proxy: settings.oai_settings.custom_url });
        delete settings.oai_settings.stream_openai;
    } else settings.oai_settings.stream_openai = stream;
    writeSettings(directories, settings);
    const cleanUpMessage = jest.fn(async text => text), onUnblocked = jest.fn();
    const result = await owner({ cleanUpMessage, onUnblocked }).generate(config);
    expect(result).toBeInstanceOf(String);
    expect(String(result)).toBe('Reply');
    expect(result.messageChunk).toBe('Reply');
    expect(result).not.toHaveProperty('fromStream');
    expect(bodies[0].stream).toBe(false);
    expect(records[0]).toMatchObject({ status: 'done', committed: true });
    expect(records[0].snapshot.sourceOrdinaryResult).toEqual({ text: 'Reply', messageChunk: 'Reply' });
    expect(records[0].snapshot).not.toHaveProperty('sourceRawResult');
    expect(cleanUpMessage).toHaveBeenCalledTimes(2);
    expect(onUnblocked).toHaveBeenCalledTimes(1);
    expect(readChat(file).slice(-2).map(row => row.mes)).toEqual(['Question', 'Reply']);
});

test.each([false, true].flatMap(showThoughts => [
    { fields: { reasoning_content: 'Content reasoning', reasoning: 'Other reasoning' }, expected: 'Content reasoning' },
    { fields: { reasoning: 'Fallback reasoning' }, expected: 'Fallback reasoning' },
    { fields: {}, expected: '' },
].flatMap(value => ['custom', 'openai'].map(source => ({ ...value, showThoughts, source })))))('ordinary nonstream captures source reasoning before the final cleanup: %j', async ({ fields, expected, showThoughts, source }) => {
    const settings = readSettings(directories);
    Object.assign(settings.oai_settings, { stream_openai: false, show_thoughts: showThoughts });
    if (source === 'openai') Object.assign(settings.oai_settings, { chat_completion_source: source, openai_model: 'gpt-4o', reverse_proxy: settings.oai_settings.custom_url });
    writeSettings(directories, settings);
    providerEnvelope = { choices: [{ index: 0, message: { role: 'assistant', content: 'Reply', ...fields }, finish_reason: 'stop' }] };
    onProviderRequest = () => { const changed = readSettings(directories); changed.oai_settings.show_thoughts = !showThoughts; writeSettings(directories, changed); };
    const reasoning = showThoughts && source !== 'openai' ? expected : '';
    const cleanUpMessage = jest.fn(async (text, _type, thought) => thought === undefined ? 'Cleaned delta' : `${text} after ${thought}`);
    const result = await owner({ cleanUpMessage }).generate(config);
    expect(String(result)).toBe(`Reply after ${reasoning}`);
    expect(result.messageChunk).toBe('Cleaned delta');
    expect(result).not.toHaveProperty('fromStream');
    expect(cleanUpMessage.mock.calls).toEqual([['Reply', 'normal'], ['Reply', 'normal', reasoning]]);
    expect(records[0].snapshot.sourceOrdinaryResult).toEqual({ text: `Reply after ${reasoning}`, messageChunk: 'Cleaned delta' });
    expect(calls).toBe(1);
});

test.each(['cancel', 'dispose', 'conversation', 'error'].flatMap(outcome => [false, true].flatMap(stream => [1, 2].map(pass => ({ outcome, stream, pass })))))('awaited source cleanup fences $outcome at pass $pass stream=$stream before publication', async ({ outcome, stream, pass }) => {
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = stream;
    settings.extension_settings.regex = [{ id: 'late-output-effects', findRegex: '/Reply/g', replaceString: '{{setvar::streamOutput::bad}}{{setglobalvar::streamOutput::bad}}Cleaned', trimStrings: [], placement: [2], markdownOnly: false, promptOnly: false }];
    writeSettings(directories, settings);
    let entered, release;
    const awaitingCleanup = new Promise(resolve => { entered = resolve; });
    const cleanup = new Promise(resolve => { release = resolve; });
    const selected = { characterId: 'Aria', chatId: 'Chat' };
    const publication = jest.fn(async publish => publish()), onUnblocked = jest.fn();
    let cleanups = 0;
    const cleanUpMessage = jest.fn(async () => {
        if (++cleanups < pass) return 'First cleaned delta';
        entered();
        await cleanup;
        if (outcome === 'error') throw Error('Source cleanup rejected');
        return 'Late cleanup';
    });
    const bridge = owner({ selected, cleanUpMessage, withTranscriptEffects: publication, onUnblocked });
    const pending = bridge.generate({ ...config, input: '{{setvar::streamPreparation::saved}}Question' });
    const result = expect(pending).rejects.toBeDefined();
    await awaitingCleanup;
    expect(records[0]).toMatchObject({ committed: false, text: 'Reply' });
    if (stream && pass === 2) expect(cleanUpMessage.mock.calls[1]).toEqual(['Reply', 'normal', undefined, undefined, true]);
    expect(readChat(file)[0].chat_metadata.variables).toEqual({ streamPreparation: 'saved' });
    expect(readChat(file).slice(1)).toEqual(initial.slice(1));
    if (outcome === 'cancel') cancel(records[0]);
    if (outcome === 'dispose') bridge.dispose();
    if (outcome === 'conversation') selected.chatId = 'Other';
    release();
    await result;
    expect(cleanUpMessage).toHaveBeenCalledTimes(pass);
    expect(records[0]).toMatchObject({ committed: false, providerDispatched: true, drained: true, text: 'Reply' });
    expect(records[0].status).toBe(outcome === 'error' ? 'unknown' : 'cancelled');
    expect(records[0].snapshot).toBeUndefined();
    const serialized = fs.readFileSync(path.join(root, 'api-v1-generations', `${records[0].requestId}.json`), 'utf8');
    expect(JSON.parse(serialized).text).toBe('Reply');
    expect(serialized).not.toContain('sourceOrdinaryResult');
    expect(serialized).not.toContain('sourceRawResult');
    expect(publication).not.toHaveBeenCalled();
    expect(onUnblocked).toHaveBeenCalledTimes(outcome === 'error' ? 1 : 0);
    expect(readChat(file)[0].chat_metadata.variables).toEqual({ streamPreparation: 'saved' });
    expect(readSettings(directories).extension_settings.variables?.global?.streamOutput).toBeUndefined();
    expect(readChat(file).slice(1)).toEqual(initial.slice(1));
    expect(bridge.events.filter(row => ['message_sent', 'message_received', 'generation_ended'].includes(row.event))).toEqual([]);
});

test('provider failure never invokes source stream cleanup or publishes a successful snapshot', async () => {
    providerFailure = true;
    const cleanUpMessage = jest.fn(async text => text);
    await expect(owner({ cleanUpMessage }).generate(config)).rejects.toBeDefined();
    expect(cleanUpMessage).not.toHaveBeenCalled();
    expect(records[0].snapshot).toBeUndefined();
    expect(readChat(file)).toEqual(initial);
});

test.each(['  false\n', 'not JSON'])('streaming schema keeps %j as raw boxed text instead of schema extraction', async text => {
    providerText = text;
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = true;
    writeSettings(directories, settings);
    const cleanUpMessage = jest.fn(async raw => `Source chunk: ${raw}`);
    const result = await owner({ cleanUpMessage }).generate({ ...config, options: { jsonSchema: ordinarySchema } });
    expect(result).toEqual(expect.any(String));
    expect(String(result)).toBe(text);
    expect(result.messageChunk).toBe(`Source chunk: ${text}`);
    expect(records[0]).toMatchObject({ status: 'done', committed: true, snapshot: { sourceOrdinaryResult: { text, messageChunk: `Source chunk: ${text}` } } });
    expect(cleanUpMessage.mock.calls).toEqual([[text, 'normal'], [text, 'normal', undefined, undefined, true]]);
    expect(records[0].snapshot).not.toHaveProperty('sourceRawResult');
});

test.each(['cancel', 'error'])('successful cleanup cannot expose a boxed result when transcript publication ends in %s', async outcome => {
    const cleanUpMessage = jest.fn(async text => `Chunk:${text}`), onUnblocked = jest.fn();
    const bridge = owner({ cleanUpMessage, onUnblocked, async withTranscriptEffects(publish) {
        expect(cleanUpMessage).toHaveBeenCalledTimes(2);
        expect(records[0].snapshot).toBeUndefined();
        if (outcome === 'error') throw Error('Transcript boundary rejected publication');
        cancel(records[0]);
        publish();
    } });
    await expect(bridge.generate(config)).rejects.toBeDefined();
    expect(records[0]).toMatchObject({ committed: false, drained: true });
    expect(records[0].snapshot).toBeUndefined();
    const serialized = fs.readFileSync(path.join(root, 'api-v1-generations', `${records[0].requestId}.json`), 'utf8');
    expect(serialized).not.toContain('sourceOrdinaryResult');
    expect(serialized).not.toContain('sourceRawResult');
    expect(onUnblocked).toHaveBeenCalledTimes(outcome === 'error' ? 1 : 0);
    expect(readChat(file)).toEqual(initial);
});

test.each(['normal', 'continue', 'quiet', 'dry-normal', 'dry-quiet'].flatMap(method => ['legacy', 'gallery', 'mixed'].map(kind => ({ method, kind }))))('source attachment titles retain ordering after prompt regex and before World Info: $method/$kind', async ({ method, kind }) => {
    const settings = readSettings(directories);
    Object.assign(settings.oai_settings, { stream_openai: true, media_inlining: false });
    settings.extension_settings ??= {};
    settings.extension_settings.regex = [
        { id: 'title-history', findRegex: '/Greeting/g', replaceString: 'Prompt history', placement: [2], promptOnly: true },
        { id: 'title-bypass', findRegex: '/TITLE_KEY/g', replaceString: 'MUST_NOT_REPLACE', placement: [2], promptOnly: true },
    ];
    settings.world_info_settings = { world_info: { globalSelect: ['Title lore'] }, world_info_budget: 100 };
    writeSettings(directories, settings);
    fs.writeFileSync(path.join(directories.worlds, 'Title lore.json'), JSON.stringify({ entries: { 0: { uid: 0, key: ['TITLE_KEY'], content: 'Title activated lore', position: 0, order: 100 } } }));
    const media = (title, append_title = true) => ({ type: 'image', url: 'https://must-not-fetch.invalid/image.png', title, append_title });
    const extra = kind === 'legacy' ? { append_title: true, title: 'Legacy TITLE_KEY' }
        : kind === 'gallery' ? { media_display: 'gallery', media_index: 1, media: [media('Shared TITLE_KEY'), media('Shared TITLE_KEY'), media('Hidden title', false), media('')] }
            : { append_title: true, title: 'Legacy title', media: [media('Inline TITLE_KEY\nnext line'), media('Hidden title', false), media(''), media('Last title')] };
    const suffix = kind === 'legacy' ? 'Legacy TITLE_KEY' : kind === 'gallery' ? 'Shared TITLE_KEY\n\nShared TITLE_KEY' : 'Legacy title\n\nInline TITLE_KEY\nnext line\n\nLast title';
    const history = [initial[0], { ...initial[1], extra }];
    writeChat(file, history);
    const before = fs.readFileSync(file), beforeSettings = fs.readFileSync(path.join(root, 'settings.json'));
    const events = [], dryRun = method.startsWith('dry-'), type = method.replace('dry-', '');
    const host = {
        session: () => createSession(request), selection: () => ({ characterId: 'Aria', chatId: 'Chat' }),
        assertActive() {}, diagnostic() {}, applyMacroLike: value => value,
        async emit(event, args) { events.push({ event, args }); },
    };
    const bridge = method === 'quiet' ? createSourceQuietGeneration(host, request, {
        callerKey: randomUUID(), onAdmission: record => records.push(record), onOutput: async value => value.text,
        onUnblocked() {}, async onControlsActivated() {}, async onUserMessage() {}, getEphemeralStoppingStrings: () => [],
    }) : owner({ onEmit: host.emit });
    if (method === 'quiet') bridges.push(bridge);
    const result = await bridge.generate({ ...config, type, dryRun, input: type === 'continue' ? '' : config.input });
    const prompt = events.find(value => value.event === 'generate_after_data').args[0].prompt;
    expect(prompt).toContainEqual({ role: 'assistant', content: `Prompt history\n\n${suffix}` });
    expect(JSON.stringify(prompt)).toContain('Title activated lore');
    expect(JSON.stringify(prompt)).not.toContain('MUST_NOT_REPLACE');
    expect(JSON.stringify(prompt)).not.toContain('Hidden title');
    expect(calls).toBe(dryRun ? 0 : 1);
    if (dryRun) {
        expect(result).toBeUndefined(); expect(records).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(beforeSettings);
    } else {
        expect(bodies[0].messages).toEqual(prompt);
        expect(readChat(file)[1].extra).toMatchObject(extra);
        if (type === 'continue') {
            const expected = `Prompt history\n\n${suffix}Reply`;
            expect(String(result)).toBe(expected); expect(result.messageChunk).toBe('Reply');
            expect(readChat(file)[1].mes).toBe(expected);
            expect(records[0].snapshot.sourceOrdinaryResult.text).toBe(expected);
        } else expect(readChat(file)[1].mes).toBe('Greeting');
    }
});

test.each([
    { name: 'generation', type: 'normal', dryRun: false },
    { name: 'continuation', type: 'continue', dryRun: false },
    { name: 'dry-run preview', type: 'normal', dryRun: true },
].flatMap(method => ['modern', 'legacy', 'mixed'].map(kind => ({ ...method, kind }))))('ordinary source preparation expands owned files before message titles and returns the prepared continuation prefix: $name/$kind', async ({ type, dryRun, kind }) => {
    const settings = readSettings(directories);
    settings.oai_settings.stream_openai = true;
    settings.extension_settings ??= {};
    settings.extension_settings.regex = [
        { id: 'file-history', findRegex: '/Greeting/g', replaceString: 'Prompt history', placement: [2], promptOnly: true },
        { id: 'file-literal', findRegex: '/FILE_KEY/g', replaceString: 'MUST_NOT_REPLACE_FILE', placement: [2], promptOnly: true },
    ];
    settings.world_info_settings = { world_info: { globalSelect: ['File lore'] }, world_info_budget: 100 };
    writeSettings(directories, settings);
    fs.writeFileSync(path.join(directories.worlds, 'File lore.json'), JSON.stringify({ entries: { 0: { uid: 0, key: ['FILE_KEY'], content: 'File activated lore', position: 0, order: 100 } } }));
    fs.writeFileSync(path.join(directories.files, 'story.txt'), 'Extracted FILE_KEY {{char}}');
    const extra = { ...(kind === 'legacy' ? {} : { files: [{ url: '/user/files/story.txt' }] }),
        ...(kind === 'modern' ? {} : { file: { text: 'Legacy FILE_KEY {{user}}' } }), append_title: true, title: 'Message title' };
    const prefix = kind === 'modern' ? 'Extracted FILE_KEY {{char}}\n\n' : kind === 'legacy' ? 'Legacy FILE_KEY {{user}}\n\n' : 'Extracted FILE_KEY {{char}}\n\nLegacy FILE_KEY {{user}}\n\n';
    const promptPrefix = kind === 'modern' ? 'Extracted FILE_KEY Aria\n\n' : kind === 'legacy' ? 'Legacy FILE_KEY User\n\n' : 'Extracted FILE_KEY Aria\n\nLegacy FILE_KEY User\n\n';
    writeChat(file, [initial[0], { ...initial[1], extra }]);
    const before = fs.readFileSync(file), settingsBefore = fs.readFileSync(path.join(root, 'settings.json'));
    const bridge = owner();
    const result = await bridge.generate({ ...config, type, input: type === 'continue' ? '' : config.input, dryRun });
    const prompt = bridge.events.find(value => value.event === 'generate_after_data').args[0].prompt;
    // Prompt Manager expands macros later; continue_mag retains pre-manager text.
    expect(prompt).toContainEqual({ role: 'assistant', content: `${promptPrefix}Prompt history\n\nMessage title` });
    expect(JSON.stringify(prompt)).toContain('File activated lore');
    expect(JSON.stringify(prompt)).not.toContain('MUST_NOT_REPLACE_FILE');
    expect(calls).toBe(dryRun ? 0 : 1);
    if (dryRun) {
        expect(result).toBeUndefined();
        expect(records).toEqual([]);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settingsBefore);
    } else if (type === 'continue') {
        expect(String(result)).toBe(`${prefix}Prompt history\n\nMessage titleReply`);
        expect(result.messageChunk).toBe('Reply');
        expect(readChat(file)[1].mes).toBe(`${prefix}Prompt history\n\nMessage titleReply`);
        expect(readChat(file)[1].extra).toMatchObject(extra);
    }
});

test.each([
    { url: '/user/files/../private.txt' },
    { url: 'https://must-not-fetch.invalid/private.txt' },
    { url: '/user/files/missing.txt' },
    { text: 'invalid\u0000binary' },
])('ordinary source attachment failure prevents consent and dispatch: %j', async attachment => {
    writeChat(file, [initial[0], { ...initial[1], extra: { files: [attachment] } }]);
    const before = fs.readFileSync(file), bridge = owner();
    await expect(bridge.generate(config)).rejects.toBeDefined();
    expect(bridge.authorizeDispatch).not.toHaveBeenCalled();
    expect(calls).toBe(0);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(records[0]).toMatchObject({ providerDispatched: false, committed: false });
});

test.each(['regenerate', 'swipe'])('ordinary source %s does not read attachments on the omitted reply', async type => {
    writeChat(file, [initial[0], { ...initial[1], extra: { files: [{ url: '/user/files/missing.txt' }] } }]);
    await owner().generate({ ...config, type });
    expect(calls).toBe(1);
    expect(JSON.stringify(bodies[0].messages)).not.toContain('Greeting');
});

test.each(['normal', 'regenerate', 'swipe'].flatMap(type => [false, true].map(stream => ({ type, stream }))))('ordinary multi-choice $type stream=$stream cleans and commits every alternative once', async ({ type, stream }) => {
    const settings = readSettings(directories);
    Object.assign(settings.oai_settings, { n: 3, stream_openai: stream, show_thoughts: true });
    writeSettings(directories, settings);
    if (type === 'swipe') writeChat(file, [initial[0], { ...initial[1], swipes: ['Greeting', 'Kept'], swipe_id: 0, extra: { opaque: { kept: true }, token_count: 88, reasoning: 'Old thought' }, swipe_info: [{ extra: { opaque: { kept: true } } }, { extra: { keepAlternative: true } }] }]);
    providerEnvelope = { choices: ['Reply', 'Alt one', 'Alt two'].map((text, index) => ({ index, finish_reason: 'stop', message: { content: text, reasoning_content: 'Not an alternate thought' } })) };
    const packet = choices => `data: ${JSON.stringify({ choices })}\n\n`;
    providerSse = packet([{ index: 2, delta: { content: 'Alt two' } }, { index: 0, delta: { content: 'Reply' } }])
        + packet([{ index: 1, delta: { content: 'Alt one' } }])
        + packet([0, 1, 2].map(index => ({ index, delta: {}, finish_reason: 'stop' }))) + 'data: [DONE]\n\n';
    const cleanUpMessage = jest.fn(async text => text.replace('Alt', 'Clean'));
    let publications = 0;
    const bridge = owner({ cleanUpMessage, withTranscriptEffects: async publish => { expect(records[0].committed).toBe(false); publications++; publish(); } });
    const input = { ...config, type, input: type === 'normal' ? 'Question' : '' };
    const result = await bridge.generate(input);
    expect(bodies[0]).toMatchObject({ stream, n: 3 });
    expect(String(result)).toBe('Reply'); expect(result.messageChunk).toBe('Reply');
    expect(result.fromStream).toBe(stream ? true : undefined);
    expect(cleanUpMessage.mock.calls).toEqual(stream
        ? [['Reply', type], ['Alt one', type, undefined, true], ['Alt two', type, undefined, true], ['Reply', type, undefined, undefined, true]]
        : [['Alt one', type, undefined, false], ['Alt two', type, undefined, false], ['Reply', type], ['Reply', type, 'Not an alternate thought']]);
    const last = readChat(file).at(-1);
    expect(last.mes).toBe('Reply'); expect(last.swipe_id).toBe(0);
    expect(last.swipes).toEqual(type === 'swipe' ? ['Reply', 'Kept', null, 'Clean one', 'Clean two'] : ['Reply', 'Clean one', 'Clean two']);
    const alternateExtra = { ...(type === 'swipe' ? { opaque: { kept: true } } : {}), ...(!stream ? { api: 'custom', model: 'gpt-4' } : {}) };
    expect(last.swipe_info.slice(-2).map(info => info.extra)).toEqual([alternateExtra, alternateExtra]);
    expect(publications).toBe(1);
    const persisted = JSON.parse(fs.readFileSync(path.join(root, 'api-v1-generations', `${records[0].requestId}.json`), 'utf8'));
    expect(persisted.snapshot.sourceSwipes).toEqual({ swipes: last.swipes, swipe_info: last.swipe_info, swipe_id: 0 });
    await expect(bridge.generate(input)).rejects.toMatchObject({ code: 'conflict' });
    expect(calls).toBe(1); expect(publications).toBe(1); expect(cleanUpMessage).toHaveBeenCalledTimes(4);
});

test.each([false, true].flatMap(stream => ['cancel', 'dispose', 'conversation'].map(action => ({ stream, action }))))('ordinary alternate cleanup fences $action stream=$stream before any reply publication', async ({ stream, action }) => {
    const settings = readSettings(directories); Object.assign(settings.oai_settings, { n: 2, stream_openai: stream }); writeSettings(directories, settings);
    providerEnvelope = { choices: ['Reply', 'Alternate'].map((content, index) => ({ index, message: { content }, finish_reason: 'stop' })) };
    providerSse = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Reply' } }, { index: 1, delta: { content: 'Alternate' } }] })}\n\ndata: [DONE]\n\n`;
    let release, entered;
    const blocked = new Promise(resolve => { release = resolve; });
    const pendingCleanup = new Promise(resolve => { entered = resolve; });
    const cleanUpMessage = jest.fn(async text => { if (text === 'Alternate') { entered(); await blocked; } return text; });
    const selected = { characterId: 'Aria', chatId: 'Chat' };
    const publication = jest.fn(async publish => publish());
    const bridge = owner({ selected, cleanUpMessage, withTranscriptEffects: publication });
    const result = bridge.generate(config); const rejected = expect(result).rejects.toMatchObject({ code: 'unknown' });
    await pendingCleanup;
    if (action === 'cancel') cancel(records[0]); else if (action === 'dispose') bridge.dispose(); else selected.chatId = 'Changed';
    release(); await rejected;
    expect(records[0]).toMatchObject({ status: 'cancelled', committed: false });
    expect(cleanUpMessage.mock.calls).toEqual(stream ? [['Reply', 'normal'], ['Alternate', 'normal', undefined, true]] : [['Alternate', 'normal', undefined, false]]);
    expect(publication).not.toHaveBeenCalled(); expect(readChat(file)).toEqual(initial); expect(calls).toBe(1);
    const persisted = JSON.parse(fs.readFileSync(path.join(root, 'api-v1-generations', `${records[0].requestId}.json`), 'utf8'));
    expect(persisted.snapshot.sourceOrdinaryChoices).toEqual(expect.arrayContaining([expect.objectContaining({ index: 1, text: 'Alternate' })]));
});

test.each([['parsed', true, '<think> Thought </think>Body', 'Parsed body', 'Thought'], ['unmatched', true, 'Body', 'Parsed body', ''], ['disabled', false, '<think>Thought</think>Body', '<think>Thought</think>Body', undefined]])('ordinary alternate %s reasoning follows source content-placement semantics', async (_label, autoParse, content, text, thought) => {
    const settings = readSettings(directories);
    Object.assign(settings.oai_settings, { n: 2, stream_openai: false });
    settings.power_user = { trim_spaces: true, reasoning: { auto_parse: autoParse, prefix: '<think>', suffix: '</think>' } };
    settings.extension_settings.regex = [{ id: 'alternate-reasoning', findRegex: '/Body|Thought/g', replaceString: 'Parsed body', trimStrings: [], placement: [6] }];
    writeSettings(directories, settings);
    providerEnvelope = { choices: ['Reply', content].map((content, index) => ({ index, message: { content }, finish_reason: 'stop' })) };
    await owner().generate(config);
    const last = readChat(file).at(-1);
    expect(last.swipes).toEqual(['Reply', text]);
    if (thought === undefined) expect(last.swipe_info[1].extra).not.toHaveProperty('reasoning');
    else expect(last.swipe_info[1].extra).toMatchObject({ reasoning: thought, reasoning_type: 'parsed', reasoning_duration: null });
});

test('ordinary incomplete alternate preserves bounded partial choices without committing or replaying', async () => {
    const settings = readSettings(directories); Object.assign(settings.oai_settings, { n: 2, stream_openai: true }); writeSettings(directories, settings);
    providerSse = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Reply' }, finish_reason: 'stop' }, { index: 1, delta: { content: 'Partial alternate' } }] })}\n\n`;
    const cleanUpMessage = jest.fn(async text => text), bridge = owner({ cleanUpMessage });
    await expect(bridge.generate(config)).rejects.toMatchObject({ code: 'unknown' });
    expect(records[0]).toMatchObject({ status: 'unknown', committed: false, text: 'Reply' });
    expect(cleanUpMessage).not.toHaveBeenCalled(); expect(readChat(file)).toEqual(initial);
    const persisted = JSON.parse(fs.readFileSync(path.join(root, 'api-v1-generations', `${records[0].requestId}.json`), 'utf8'));
    expect(persisted.snapshot.sourceOrdinaryChoices).toEqual(expect.arrayContaining([expect.objectContaining({ index: 1, text: 'Partial alternate' })]));
    await expect(bridge.generate(config)).rejects.toMatchObject({ code: 'conflict' }); expect(calls).toBe(1);
});

test.each(['normal', 'continue', 'impersonate'])('ordinary %s applies the retained-choice bound only when multiple choices are admitted', async type => {
    const settings = readSettings(directories); settings.oai_settings.n = 129; writeSettings(directories, settings);
    const pending = owner({ onImpersonateInput: async () => {} }).generate({ ...config, type, input: '' });
    if (type === 'normal') { await expect(pending).rejects.toMatchObject({ code: 'validation' }); expect(records).toEqual([]); expect(calls).toBe(0); }
    else {
        await expect(pending).resolves.toBeInstanceOf(String);
        expect(bodies[0]).not.toHaveProperty('n');
        expect(readChat(file).at(-1).mes).toBe(type === 'continue' ? 'GreetingReply' : 'Greeting');
        expect(readSettings(directories).oai_settings.n).toBe(129);
        expect(calls).toBe(1);
    }
});

test.each([false, true])('ordinary source streaming=%s emits cumulative packet events before cleanup only for actual streams', async stream => {
    const settings = readSettings(directories); settings.oai_settings.stream_openai = stream; writeSettings(directories, settings);
    providerSse = ['A', 'B', ''].map(content => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`).join('') + 'data: [DONE]\n\n';
    const packets = [], order = [];
    const bridge = owner({ cleanUpMessage: async text => { order.push('cleanup'); return text; }, onEmit: async (event, args) => {
        if (event !== 'stream_token_received') return;
        await Promise.resolve(); packets.push(args); order.push('token');
        expect(readChat(file)).toEqual(initial); expect(records[0].committed).toBe(false);
    } });
    const result = await bridge.generate(config);
    expect(String(result)).toBe(stream ? 'AB' : 'Reply');
    expect(packets).toEqual(stream ? [['A'], ['AB'], ['AB']] : []);
    expect(order).toEqual(stream ? ['token', 'token', 'token', 'cleanup', 'cleanup'] : ['cleanup', 'cleanup']);
    expect(readChat(file).at(-1).mes).toBe(stream ? 'AB' : 'Reply'); expect(calls).toBe(1);
});

test.each(['cancel', 'failure'])('ordinary source stream listener %s prevents cleanup and transcript publication', async action => {
    const cleanUpMessage = jest.fn(async text => text);
    const bridge = owner({ cleanUpMessage, onEmit: async event => {
        if (event !== 'stream_token_received') return;
        await Promise.resolve();
        if (action === 'cancel') cancel(records[0]);
        else throw new Error('Source stream listener failed');
    } });
    await expect(bridge.generate(config)).rejects.toMatchObject({ code: 'unknown' });
    expect(records[0]).toMatchObject({ committed: false, drained: true, providerDispatched: true, text: 'Reply' });
    expect(records[0]).toMatchObject(action === 'cancel' ? { status: 'cancelled', cancelOutcome: 'unknown' } : { status: 'unknown' });
    expect(cleanUpMessage).not.toHaveBeenCalled(); expect(readChat(file)).toEqual(initial);
    await expect(bridge.generate(config)).rejects.toMatchObject({ code: 'conflict' }); expect(calls).toBe(1);
});

test('owned source stream starts after consent with only processed staged suffix and drains captured packets before final formatting', async () => {
    const history = [initial[0], ...Array.from({ length: 24 }, (_, index) => ({ ...initial[1], mes: `History ${index}` }))];
    writeChat(file, history);
    const settings = readSettings(directories);
    Object.assign(settings.oai_settings, { n: 2, stream_openai: true });
    settings.extension_settings.regex = [{ id: 'no-double-source-regex', findRegex: '/Source/g', replaceString: 'DOUBLE', placement: [2, 6] }];
    writeSettings(directories, settings);
    const packet = choices => `data: ${JSON.stringify({ choices })}\n\n`;
    providerSse = packet([{ index: 0, delta: { content: '', reasoning_content: 'Plan' } }, { index: 1, delta: { content: 'Alt' } }])
        + packet([{ index: 0, delta: { content: 'Raw', reasoning_content: ' more' } }, { index: 1, delta: { content: ' raw' } }])
        + packet([{ index: 0, delta: {} }]) + 'data: [DONE]\n\n';
    const phases = [], packets = [], cleanUpMessage = jest.fn(async text => `Chunk:${text}`);
    let start;
    const bridge = owner({ cleanUpMessage, onSourceStream: async payload => {
        phases.push(payload.phase);
        expect(records[0].committed).toBe(false);
        expect(readChat(file)).toEqual(history);
        if (payload.phase === 'start') {
            expect(bridge.authorizeDispatch).toHaveBeenCalledTimes(1); expect(calls).toBe(0);
            start = payload;
            expect(payload).toMatchObject({ type: 'normal', from: 24, continuationPrefix: '', promptReasoning: { prefixReasoning: '', prefixIncomplete: false } });
            expect(payload.messages.map(message => message.mes)).toEqual(['Aria Question', '...']);
            expect(payload.messages[1]).toMatchObject({ extra: { api: 'custom', model: 'gpt-4', reasoning: '', reasoning_duration: null, reasoning_signature: null }, swipes: ['...'], swipe_id: 0 });
            expect(payload.timeStarted).toBeLessThanOrEqual(payload.createdAt);
        } else if (payload.phase === 'packet') {
            await Promise.resolve(); packets.push(payload);
        } else {
            expect(packets.map(value => [value.text, value.reasoning, value.swipes])).toEqual([
                ['', 'Plan', ['Alt']], ['Raw', 'Plan more', ['Alt raw']], ['Raw', 'Plan more', ['Alt raw']],
            ]);
            expect(cleanUpMessage.mock.calls).toEqual([['Raw', 'normal']]);
            return { text: 'Source final', reasoning: 'Source thought', reasoningDuration: 2.5, reasoningType: 'model', tokenCount: 17, timeToFirstToken: 4, swipes: [{ text: 'Source alternate', extra: { reasoning: 'Parsed alternate', reasoning_duration: 2.5, reasoning_type: 'parsed', opaque: { kept: true } } }] };
        }
    } });
    const result = await bridge.generate({ ...config, input: '{{char}} Question' });
    expect(String(result)).toBe('Raw'); expect(result.messageChunk).toBe('Chunk:Raw'); expect(result.fromStream).toBe(true);
    expect(phases).toEqual(['start', 'packet', 'packet', 'packet', 'finish']);
    expect(bridge.events.filter(value => ['stream_token_received', 'message_received', 'character_message_rendered'].includes(value.event))).toEqual([]);
    const message = readChat(file).at(-1);
    expect(message).toMatchObject({ mes: 'Source final', gen_started: new Date(start.timeStarted).toISOString(), extra: { api: 'custom', model: 'gpt-4', reasoning: 'Source thought', reasoning_duration: 2.5, reasoning_type: 'model', token_count: 17, time_to_first_token: 4 }, swipes: ['Source final', 'Source alternate'], swipe_id: 0 });
    expect(message.swipe_info[0].extra).toEqual(message.extra);
    expect(message.swipe_info[1].extra).toMatchObject({ api: 'custom', model: 'gpt-4', reasoning: 'Parsed alternate', reasoning_duration: 2.5, reasoning_type: 'parsed', opaque: { kept: true } });
    expect(records[0].snapshot.message).toEqual(message);
    expect(cleanUpMessage).toHaveBeenCalledTimes(1); expect(calls).toBe(1);
});

test.each([true, false].flatMap(eligible => [true, false].map(incomplete => ({ eligible, incomplete }))))('source stream continuation carries actual prompt-origin filtered reasoning state: %j', async ({ eligible, incomplete }) => {
    const settings = readSettings(directories);
    settings.power_user = { reasoning: { prefix: '<r>', suffix: '</r>', separator: '|', add_to_prompts: true, auto_parse: true } };
    settings.extension_settings.regex = [
        { id: 'prompt-reasoning-state', findRegex: '/Saved/g', replaceString: 'Prompt', placement: [6], promptOnly: true },
        { id: 'prompt-continuation-state', findRegex: '/Body/g', replaceString: 'Prompt body', placement: [2], promptOnly: true },
    ];
    writeSettings(directories, settings);
    const previous = { ...initial[1], mes: incomplete ? '' : 'Body', extra: { api: 'custom', model: eligible ? 'gpt-4' : 'other-model', reasoning: 'Saved thought', reasoning_duration: 3, opaque: { preserved: true } }, swipes: [incomplete ? '' : 'Body', 'Unselected'], swipe_id: 0, swipe_info: [{ extra: { prior: true } }, { extra: { unselected: true } }] };
    writeChat(file, [initial[0], previous]);
    const prefix = incomplete ? '' : 'Prompt body';
    let start;
    const bridge = owner({ onSourceStream: async payload => {
        if (payload.phase === 'start') {
            start = payload;
            expect(payload.messages).toHaveLength(1);
            expect(payload.messages[0].mes).toBe(`${prefix}...`);
            expect(payload.promptReasoning).toEqual(eligible
                ? { prefixReasoning: 'Prompt thought', prefixReasoningFormatted: incomplete ? '<r>Prompt thought' : '<r>Prompt thought</r>|', prefixDuration: 3, prefixIncomplete: incomplete }
                : { prefixReasoning: '', prefixReasoningFormatted: '', prefixDuration: null, prefixIncomplete: false });
        }
        if (payload.phase === 'finish') return { text: `${start.continuationPrefix}Final`, reasoning: eligible ? 'Prompt thoughtNew' : 'New', reasoningDuration: 5, reasoningType: 'model', timeToFirstToken: 0, swipes: [] };
    } });
    const result = await bridge.generate({ ...config, type: 'continue', input: '' });
    expect(String(result)).toBe(`${prefix}Reply`);
    const saved = readChat(file).at(-1);
    expect(saved).toMatchObject({ mes: `${prefix}Final`, extra: { api: 'custom', model: 'gpt-4', reasoning: eligible ? 'Prompt thoughtNew' : 'New', reasoning_duration: 5, reasoning_type: 'model', opaque: { preserved: true } }, swipes: [`${prefix}Final`, 'Unselected'] });
    expect(saved.swipe_info[0].extra).toEqual(saved.extra); expect(saved.swipe_info[1]).toEqual(previous.swipe_info[1]);
});

test.each(['start', 'packet', 'finish'])('source stream cancellation after awaited %s callback cannot publish or format a late result', async phase => {
    const publication = jest.fn(async publish => publish()), cleanUpMessage = jest.fn(async text => text), seen = [];
    const bridge = owner({ cleanUpMessage, withTranscriptEffects: publication, onSourceStream: async payload => {
        seen.push(payload.phase);
        await Promise.resolve();
        if (payload.phase === phase) cancel(records[0]);
        if (payload.phase === 'finish') return { text: 'Do not publish', reasoning: 'Do not publish', reasoningDuration: 9, timeToFirstToken: 1, swipes: [] };
    } });
    await expect(bridge.generate(config)).rejects.toBeDefined();
    expect(seen).toEqual(phase === 'start' ? ['start'] : phase === 'packet' ? ['start', 'packet'] : ['start', 'packet', 'finish']);
    expect(records[0]).toMatchObject({ status: 'cancelled', committed: false, drained: true, text: phase === 'start' ? '' : 'Reply' });
    expect(publication).not.toHaveBeenCalled(); expect(readChat(file)).toEqual(initial);
    expect(cleanUpMessage).toHaveBeenCalledTimes(phase === 'finish' ? 1 : 0); expect(calls).toBe(phase === 'start' ? 0 : 1);
});

test.each(['packet', 'finish'])('source stream %s failure retains raw provider journal, drains work and never commits or replays', async phase => {
    const seen = [], cleanUpMessage = jest.fn(async text => text), bridge = owner({ cleanUpMessage, onSourceStream: async payload => {
        seen.push(payload.phase);
        if (payload.phase === phase) throw new Error('Owned source callback rejected');
    } });
    await expect(bridge.generate(config)).rejects.toMatchObject({ code: 'unknown' });
    expect(seen).toEqual(phase === 'packet' ? ['start', 'packet'] : ['start', 'packet', 'finish']);
    expect(records[0]).toMatchObject({ status: 'unknown', committed: false, drained: true, text: 'Reply' });
    expect(JSON.parse(fs.readFileSync(path.join(root, 'api-v1-generations', `${records[0].requestId}.json`), 'utf8')).text).toBe('Reply');
    expect(readChat(file)).toEqual(initial);
    await expect(bridge.generate(config)).rejects.toMatchObject({ code: 'conflict' }); expect(calls).toBe(1);
});

test('nonstream ordinary generation never starts an injected source-stream callback', async () => {
    const settings = readSettings(directories); settings.oai_settings.stream_openai = false; writeSettings(directories, settings);
    const onSourceStream = jest.fn(), bridge = owner({ onSourceStream });
    await bridge.generate(config);
    expect(onSourceStream).not.toHaveBeenCalled(); expect(readChat(file).at(-1).mes).toBe('Reply');
});

test.each([0, 1])('live source swipe selected=%s retains source slot/origin quirks while final metadata and signature replace only the selected swipe', async selected => {
    const old = { ...initial[1], send_date: '2020-01-01T00:00:00.000Z', gen_started: '2020-01-01T00:00:00.000Z', gen_finished: '2020-01-01T00:00:01.000Z', swipes: ['Greeting'], swipe_id: selected,
        extra: { api: 'old-api', model: 'old-model', reasoning: 'Old thought', reasoning_duration: 9, reasoning_signature: 'old-signature', token_count: 88, opaque: { kept: true } }, swipe_info: [{ extra: { unselected: true } }] };
    writeChat(file, [initial[0], old]);
    providerSse = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Reply', reasoning_content: 'Raw thought', reasoning_signature: 'provider-signature' } }] })}\n\ndata: [DONE]\n\n`;
    let start;
    const bridge = owner({ onSourceStream: async payload => {
        if (payload.phase === 'start') {
            start = payload;
            expect(payload).toMatchObject({ type: 'swipe', from: 0 });
            expect(payload.messages).toHaveLength(1);
            expect(payload.messages[0]).toMatchObject({ mes: '...', swipe_id: selected, swipes: selected ? ['Greeting', '...'] : ['...', null], extra: { api: selected ? 'custom' : 'old-api', model: selected ? 'gpt-4' : 'old-model', reasoning: selected ? '' : 'Old thought', reasoning_duration: selected ? null : 9, opaque: { kept: true } } });
        }
        if (payload.phase === 'finish') {
            expect(payload.reasoningSignature).toBe('provider-signature');
            return { text: 'Source saved', reasoning: 'Source full thought', reasoningDuration: 2, reasoningType: 'parsed', tokenCount: 7, timeToFirstToken: 1, swipes: [] };
        }
    } });
    const result = await bridge.generate({ ...config, type: 'swipe', input: '' });
    expect(String(result)).toBe('Reply');
    const saved = readChat(file).at(-1);
    expect(saved).toMatchObject({ mes: 'Source saved', gen_started: new Date(start.timeStarted).toISOString(), swipe_id: selected, swipes: selected ? ['Greeting', 'Source saved'] : ['Source saved', null], extra: { api: selected ? 'custom' : 'old-api', model: selected ? 'gpt-4' : 'old-model', reasoning: 'Source full thought', reasoning_duration: 2, reasoning_type: 'parsed', reasoning_signature: 'provider-signature', token_count: 7, opaque: { kept: true } } });
    expect(saved.swipe_info[selected].extra).toEqual(saved.extra);
    if (selected) expect(saved.swipe_info[0]).toEqual(old.swipe_info[0]);
    expect(calls).toBe(1);
});

test.each(['normal', 'regenerate', 'continue', 'swipe'])('ordinary %s receipt starts before staging and retains the saved JSON suffix', async type => {
    const history = [{ chat_metadata: { variables: { kept: 'yes' } }, vendorHeader: { retained: true } },
        ...Array.from({ length: 4 }, (_, index) => ({ ...initial[1], mes: `History ${index}`,
            ...(index === 3 ? { swipes: ['History 3', null], swipe_id: 0, extra: { opaque: { kept: true } } } : {}) }))];
    writeChat(file, history);
    let receipt;
    const bridge = owner({ withTranscriptEffects: async publish => { receipt = publish(); } });
    await bridge.generate({ ...config, type, input: type === 'normal' || type === 'continue' ? 'Question' : '' });
    const saved = readChat(file);
    expect(receipt).toEqual({ from: 3, messages: saved.slice(4), metadata: saved[0].chat_metadata,
        messageIndex: saved.length - 2, type, fromStream: false });
    expect(saved.slice(1, 4)).toEqual(history.slice(1, 4));
    expect(saved[0].vendorHeader).toEqual(history[0].vendorHeader);
    if (type === 'swipe') expect(receipt.messages[0].swipes).toEqual(['Reply', null, null]);
});

test.each(['publication', 'message_received'])('ordinary committed result survives a failed postcommit %s with review required', async phase => {
    const bridge = owner({
        async withTranscriptEffects(publish) { publish(); if (phase === 'publication') throw Error('Browser receipt failed'); },
        onEmit(event) { if (event === phase) throw Error('Source renderer failed'); },
    });
    const result = await bridge.generate(config);
    expect(String(result)).toBe('Reply');
    expect(records[0]).toMatchObject({ status: 'done', committed: true, drained: true, snapshot: { requiresReview: true, sourceOrdinaryResult: { text: 'Reply' } } });
    expect(readChat(file).slice(-2).map(row => row.mes)).toEqual(['Question', 'Reply']);
    expect(bridge.events.some(value => value.event === 'generation_ended')).toBe(false);
    expect(calls).toBe(1);
});

function ordinaryGroup({ members = ['Aria.png', 'Bea.png'], strategy = 1, disabled = [], header = true } = {}) {
    fs.writeFileSync(path.join(directories.characters, 'Bea.png'), writePng(fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png')), JSON.stringify({ name: 'Bea', description: 'Second guide' })));
    const groupFile = path.join(directories.groups, 'Team.json');
    const chatFile = path.join(directories.groupChats, 'Shared.jsonl');
    fs.writeFileSync(groupFile, JSON.stringify({ name: 'Team', members, disabled_members: disabled, chats: ['Shared'], chat_id: 'Shared', activation_strategy: strategy }));
    writeChat(chatFile, [...(header ? [{ chat_metadata: { retained: 'metadata' } }] : []), { name: 'Aria', original_avatar: 'Aria.png', is_user: false, mes: 'Group greeting' }]);
    return { groupFile, chatFile, selected: { groupId: 'Team', chatId: 'Shared' } };
}

test.each(['extensions', 'legacy', 'null', 'missing'])('source natural group activation reads %s talkativeness without replacing zero with the default', async format => {
    const group = ordinaryGroup({ strategy: 0 });
    const image = fs.readFileSync(path.join(serverDirectory, 'default/content/default_Seraphina.png'));
    for (const [name, talkativeness] of [['Aria', 0], ['Bea', 1]]) {
        const extensions = format === 'missing' && name === 'Aria' ? {} : { talkativeness: format === 'null' && name === 'Aria' ? null : talkativeness };
        const card = format === 'legacy' ? { name, talkativeness }
            : { spec: 'chara_card_v2', spec_version: '2.0', name, talkativeness: 1 - talkativeness, data: { name, extensions } };
        fs.writeFileSync(path.join(directories.characters, `${name}.png`), writePng(image, JSON.stringify(card)));
    }
    jest.spyOn(Math, 'random').mockReturnValue(format === 'missing' ? 0.75 : 0.25);
    const bridge = owner({ selected: group.selected, peekGroupInput: async () => 'Hello everyone', takeInput: async () => 'Hello everyone' });
    expect(String(await bridge.generate({ ...config, input: 'Hello everyone' }))).toBe('Reply');
    expect(calls).toBe(1); expect(bridge.authorizeDispatch).toHaveBeenCalledTimes(1);
    expect(bridge.events.filter(row => row.event === 'group_member_drafted').map(row => row.args)).toEqual([[1]]);
    expect(readChat(group.chatFile).slice(1).map(row => [row.name, row.mes])).toEqual([['Aria', 'Group greeting'], ['User', 'Hello everyone'], ['Bea', 'Reply']]);
    expect(records[0]).toMatchObject({ status: 'done', committed: true, providerCallCount: 1, groupProgress: { sourceSelectedMembers: ['Bea.png'], completed: [{ member: 'Bea.png', messageIndex: 3 }] } });
});

test.each(['direct', 'wrapper'].flatMap(method => [0, 1].map(disconnectAt => ({ method, disconnectAt }))))('source quiet $method offline stage $disconnectAt skips provider and input', async ({ method, disconnectAt }) => {
    const group = ordinaryGroup(), before = readChat(group.chatFile); let observations = 0;
    const host = { session: () => createSession(request), selection: () => group.selected, assertActive() {}, diagnostic() {}, applyMacroLike: text => text, async emit() {} };
    const prepareGroupUserInput = jest.fn(), onOutput = jest.fn();
    const bridge = createSourceQuietGeneration(host, request, { callerKey: randomUUID(), onAdmission: record => records.push(record), hasBackendConnection: async () => ++observations <= disconnectAt,
        prepareGroupUserInput, onOutput, onUnblocked() {}, async onControlsActivated() {}, async onUserMessage() {}, getEphemeralStoppingStrings: () => [] });
    bridges.push(bridge);
    await expect(method === 'direct' ? bridge.generate({ type: 'quiet', input: '', dryRun: false }) : bridge.generateQuietPrompt({})).resolves.toBeUndefined();
    expect(observations).toBe(disconnectAt + 1); expect(onOutput).not.toHaveBeenCalled(); expect(prepareGroupUserInput).not.toHaveBeenCalled();
    expect(calls).toBe(0); expect(readChat(group.chatFile)).toEqual(before);
    expect(records).toHaveLength(disconnectAt); if (disconnectAt) expect(records[0]).toMatchObject({ status: 'done', committed: false, providerDispatched: false, drained: true });
});

test.each([0, 1, 2])('source group offline observation at stage %s retains only completed member replies', async disconnectAt => {
    const group = ordinaryGroup(), before = readChat(group.chatFile); let observations = 0;
    const connectionObservations = [];
    const takeInput = jest.fn(async () => 'Group input');
    const f = owner({ selected: group.selected, takeInput, hasBackendConnection: async () => { const connected = ++observations <= disconnectAt; connectionObservations.push(connected); return connected; } });
    await expect(f.generate(config)).resolves.toBeUndefined();
    expect(observations).toBe(disconnectAt === 0 ? 1 : 3);
    expect(takeInput).toHaveBeenCalledTimes(Math.max(0, disconnectAt - 1));
    expect(calls).toBe(Math.max(0, disconnectAt - 1));
    const after = readChat(group.chatFile);
    if (disconnectAt < 2) expect(after).toEqual(before);
    else {
        expect(connectionObservations).toEqual([true, true, false]);
        expect(after.slice(1).map(row => [row.name, row.mes])).toEqual([['Aria', 'Group greeting'], ['User', 'Group input'], ['Aria', 'Reply']]);
        expect(after[0].chat_metadata.retained).toBe('metadata');
        expect(f.authorizeDispatch).toHaveBeenCalledTimes(1);
        expect(records[0]).toMatchObject({ status: 'done', committed: true, text: 'Reply', snapshot: { sourceGroupReturnedUndefined: true, sourceOrdinaryResult: { text: 'Reply' } }, groupProgress: { sourceSkippedMembers: ['Bea.png'], completed: [{ member: 'Aria.png', messageIndex: 3 }] } });
        clearGenerations();
        expect(getGeneration(records[0].requestId, 'source-ordinary-owner', directories)).toMatchObject({ status: 'done', committed: true, text: 'Reply', snapshot: { sourceGroupReturnedUndefined: true, sourceOrdinaryResult: { text: 'Reply' } } });
    }
});

test.each(['normal', undefined, 'regenerate'])('source ordinary group %s drafts in source order and asks fresh consent for every member', async type => {
    const group = ordinaryGroup();
    const input = ['Group question', ''];
    const takeInput = jest.fn(async () => input.shift());
    const processCommands = jest.fn(async () => false);
    const bridge = owner({ selected: group.selected, peekGroupInput: async () => 'Group question', takeInput, processCommands });
    const result = await bridge.generate({ ...config, type, options: { automatic_trigger: true, skipWIAN: true, quietToLoud: true, force_name2: true } });
    expect(String(result)).toBe('Reply');
    expect(calls).toBe(2);
    expect(bridge.authorizeDispatch.mock.calls.map(([value]) => [value.type, value.input])).toEqual([['normal', 'Group question'], ['normal', '']]);
    expect(takeInput.mock.calls).toEqual([['normal'], ['normal']]);
    expect(processCommands).toHaveBeenCalledTimes(type === 'regenerate' ? 2 : 3);
    const saved = readChat(group.chatFile);
    expect(saved.slice(1).map(row => [row.name, row.mes])).toEqual([['Aria', 'Group greeting'], ['User', 'Group question'], ['Aria', 'Reply'], ['Bea', 'Reply']]);
    expect(saved.slice(-2).map(row => row.original_avatar)).toEqual(['Aria.png', 'Bea.png']);
    expect(saved.at(-1).extra.gen_id).toBe(saved.at(-2).extra.gen_id);
    expect(saved[0].chat_metadata).toMatchObject({ retained: 'metadata', tainted: true });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ status: 'done', committed: true, providerCallCount: 2, drained: true, groupProgress: { members: ['Aria.png', 'Bea.png'], completed: [{ member: 'Aria.png', messageIndex: 3 }, { member: 'Bea.png', messageIndex: 4 }] } });
    expect(bridge.events.filter(row => row.event === 'group_member_drafted').map(row => row.args)).toEqual([[0], [1]]);
    const nested = bridge.events.filter(row => row.event === 'generation_started').slice(1);
    expect(nested.map(row => row.args)).toEqual([['normal', { automatic_trigger: false }, false], ['normal', { automatic_trigger: false }, false]]);
    expect(bridge.events.at(-1)).toEqual({ event: 'group_wrapper_finished', args: [{ selected_group: 'Team', type: type ?? null }] });
});

test.each(['denied', 'cancelled', 'provider failure', 'descriptor drift', 'row drift'])('source ordinary group retains first committed member after second %s without replay', async failure => {
    const group = ordinaryGroup({ header: false });
    let grants = 0;
    const bridge = owner({ selected: group.selected, async authorizeDispatch() {
        if (++grants !== 2) return;
        if (failure === 'denied') throw Error('Declined second member');
        if (failure === 'cancelled') bridge.dispose();
        if (failure === 'provider failure') providerFailure = true;
        if (failure === 'descriptor drift') { const descriptor = JSON.parse(fs.readFileSync(group.groupFile)); descriptor.name = 'Changed'; fs.writeFileSync(group.groupFile, JSON.stringify(descriptor)); }
        if (failure === 'row drift') { const rows = readChat(group.chatFile); rows.at(-1).mes = 'External edit'; writeChat(group.chatFile, rows); }
    } });
    await expect(bridge.generate({ ...config, input: '' })).rejects.toThrow();
    const saved = readChat(group.chatFile);
    expect(saved.filter(row => row.original_avatar === 'Aria.png').at(-1).mes).toBe(failure === 'row drift' ? 'External edit' : 'Reply');
    expect(saved.some(row => row.original_avatar === 'Bea.png')).toBe(false);
    expect(records[0]).toMatchObject({ committed: true, drained: true, groupProgress: { completed: [{ member: 'Aria.png', messageIndex: 2 }] } });
    expect(calls).toBe(failure === 'provider failure' ? 2 : 1);
    if (failure === 'cancelled') expect(bridge.events.filter(row => row.event === 'group_wrapper_finished')).toHaveLength(1);
    await expect(bridge.generate({ ...config, input: '' })).rejects.toThrow();
    expect(calls).toBe(failure === 'provider failure' ? 2 : 1);
});

test.each(['continue', 'swipe'])('source ordinary group %s selects historical speaker without restaging input', async type => {
    const group = ordinaryGroup();
    const bridge = owner({ selected: group.selected, peekGroupInput: async () => 'Pending', takeInput: async () => '' });
    await bridge.generate({ ...config, type });
    expect(calls).toBe(1);
    const saved = readChat(group.chatFile);
    expect(saved.at(-1).original_avatar).toBe('Aria.png');
    expect(saved.at(-1).mes).toBe(type === 'continue' ? 'Group greetingReply' : 'Reply');
    expect(saved.some(row => row.is_user)).toBe(false);
});

test('source ordinary group auto-continue repeats consent and updates one selected swipe before next member', async () => {
    const group = ordinaryGroup();
    let turns = 0;
    const settings = readSettings(directories); settings.oai_settings.n = 3; writeSettings(directories, settings);
    const bridge = owner({ selected: group.selected, shouldAutoContinue: async () => ++turns === 1 });
    await bridge.generate({ ...config, input: '' });
    expect(calls).toBe(3);
    expect(bridge.authorizeDispatch.mock.calls.map(([value]) => value.type)).toEqual(['normal', 'continue', 'normal']);
    const saved = readChat(group.chatFile);
    expect(bodies.map(body => body.n)).toEqual([3, undefined, 3]);
    expect(saved.slice(-2).map(row => row.mes)).toEqual(['ReplyReply', 'Reply']);
    expect(saved.slice(-2).map(row => row.original_avatar)).toEqual(['Aria.png', 'Bea.png']);
    expect(records[0].groupProgress.completed).toHaveLength(2);
});

test.each([false, true])('source ordinary group stream=%s skips auto-continue for an empty first chunk and still drafts the next member', async streaming => {
    const group = ordinaryGroup();
    const settings = readSettings(directories); settings.oai_settings.stream_openai = streaming; writeSettings(directories, settings);
    const shouldAutoContinue = jest.fn(async chunk => {
        if (!chunk) throw Error('An empty first chunk must not enter auto-continuation');
        return false;
    });
    const bridge = owner({ selected: group.selected, cleanUpMessage: async text => calls === 1 ? '' : text, shouldAutoContinue });
    expect(String(await bridge.generate({ ...config, input: '' }))).toBe('Reply');
    expect(calls).toBe(2);
    expect(shouldAutoContinue.mock.calls).toEqual([['Reply']]);
    expect(bridge.authorizeDispatch.mock.calls.map(([value]) => value.type)).toEqual(['normal', 'normal']);
    expect(readChat(group.chatFile).slice(-2).map(row => [row.original_avatar, row.mes])).toEqual([['Aria.png', ''], ['Bea.png', 'Reply']]);
    expect(records[0]).toMatchObject({ status: 'done', committed: true, providerCallCount: 2, groupProgress: { completed: [{ member: 'Aria.png', messageIndex: 2 }, { member: 'Bea.png', messageIndex: 3 }] } });
});

test.each([false, true])('source ordinary group stream=%s checks an empty continuation chunk after a nonempty first chunk', async streaming => {
    const group = ordinaryGroup();
    const settings = readSettings(directories); settings.oai_settings.stream_openai = streaming; writeSettings(directories, settings);
    const shouldAutoContinue = jest.fn(async () => calls === 1);
    const bridge = owner({ selected: group.selected, cleanUpMessage: async (text, type) => type === 'continue' && text === 'Reply' ? '' : text, shouldAutoContinue });
    expect(String(await bridge.generate({ ...config, input: '' }))).toBe('Reply');
    expect(calls).toBe(3);
    expect(shouldAutoContinue.mock.calls).toEqual([['Reply'], [''], ['Reply']]);
    expect(bridge.authorizeDispatch.mock.calls.map(([value]) => value.type)).toEqual(['normal', 'continue', 'normal']);
    expect(readChat(group.chatFile).slice(-2).map(row => [row.original_avatar, row.mes])).toEqual([['Aria.png', 'ReplyReply'], ['Bea.png', 'Reply']]);
    expect(records[0]).toMatchObject({ status: 'done', committed: true, providerCallCount: 3, groupProgress: { completed: [{ member: 'Aria.png', messageIndex: 2 }, { member: 'Bea.png', messageIndex: 3 }] } });
});

test.each(['first', 'last'])('source ordinary group interrupted %s nested command keeps commits but returns the final nested result', async interruptedMember => {
    const group = ordinaryGroup();
    let commands = 0;
    const unblocked = [], interruptAt = interruptedMember === 'first' ? 2 : 3;
    const bridge = owner({ selected: group.selected, processCommands: async () => ++commands === interruptAt, onUnblocked() { unblocked.push(commands); } });
    const result = await bridge.generate({ ...config, input: '' });
    if (interruptedMember === 'last') expect(result).toBeUndefined(); else expect(String(result)).toBe('Reply');
    expect(unblocked[0]).toBe(interruptAt);
    expect(calls).toBe(1); expect(bridge.authorizeDispatch).toHaveBeenCalledTimes(1);
    const completed = interruptedMember === 'first' ? 'Bea' : 'Aria', skipped = interruptedMember === 'first' ? 'Aria' : 'Bea';
    expect(readChat(group.chatFile).slice(1).map(row => [row.name, row.mes])).toEqual([['Aria', 'Group greeting'], [completed, 'Reply']]);
    expect(records[0]).toMatchObject({ status: 'done', committed: true, text: 'Reply', groupProgress: { sourceSelectedMembers: ['Aria.png', 'Bea.png'], sourceSkippedMembers: [`${skipped}.png`], members: [`${completed}.png`], completed: [{ member: `${completed}.png`, messageIndex: 2 }] } });
    expect(records[0].snapshot.sourceGroupReturnedUndefined === true).toBe(interruptedMember === 'last');
    clearGenerations();
    expect(getGeneration(records[0].requestId, 'source-ordinary-owner', directories)).toMatchObject({ status: 'done', committed: true, text: 'Reply', snapshot: { sourceOrdinaryResult: { text: 'Reply' }, ...(interruptedMember === 'last' ? { sourceGroupReturnedUndefined: true } : {}) } });
});

test.each(['forced', 'disabled forced', 'nonmember forced', 'invalid forced', 'schema', 'empty', 'no activation'])('source ordinary group handles %s without substituting native selection or fake persistence', async kind => {
    const group = ordinaryGroup(kind === 'empty' ? { members: [] } : kind === 'no activation' ? { strategy: 2 } : kind === 'disabled forced' ? { disabled: ['Bea.png'] } : kind === 'nonmember forced' ? { members: ['Aria.png'] } : {});
    const before = fs.readFileSync(group.chatFile);
    const empty = jest.fn(async () => undefined);
    const user = jest.fn(async () => ({ input: 'Pending', text: 'Processed pending', messageBias: '', sendDate: 'Today' }));
    const bridge = owner({ selected: group.selected, onEmptyGroup: empty, prepareGroupUserInput: user, withGroupUserEffects: async publish => publish() });
    const options = kind === 'invalid forced' ? { force_chid: 999 } : kind.includes('forced') ? { force_chid: 1 } : kind === 'schema' ? { jsonSchema: ordinarySchema } : {};
    if (kind === 'schema') { providerText = '{"answer":"Value"}'; const settings = readSettings(directories); settings.oai_settings.stream_openai = false; writeSettings(directories, settings); }
    const pending = bridge.generate({ ...config, options });
    if (kind === 'invalid forced') { await expect(pending).rejects.toMatchObject({ code: 'validation' }); expect(calls).toBe(0); expect(records).toEqual([]); return; }
    const result = await pending;
    if (kind === 'schema') { expect(result).toBe('{"answer":"Value"}'); expect(calls).toBe(2); expect(fs.readFileSync(group.chatFile)).toEqual(before); expect(records[0].committed).toBe(false); }
    else if (kind === 'empty') { expect(result).toBeUndefined(); expect(calls).toBe(0); expect(empty).toHaveBeenCalledTimes(1); expect(fs.readFileSync(group.chatFile)).toEqual(before); }
    else if (kind === 'no activation') { expect(result).toBe(''); expect(calls).toBe(0); expect(readChat(group.chatFile).at(-1)).toMatchObject({ is_user: true, mes: 'Processed pending' }); }
    else { expect(calls).toBe(1); expect(readChat(group.chatFile).at(-1)).toMatchObject({ name: 'Bea', original_avatar: 'Bea.png' }); }
});

test.each(['normal', 'continue'].flatMap(type => ['success', 'cancel', 'decline', 'provider-error'].map(outcome => ({ type, outcome }))))('pending text attachment and user row are atomic with ordinary completion: %j', async ({ type, outcome }) => {
    const text = 'Attached 原文\n', name = 'source-notes.txt';
    fs.writeFileSync(path.join(directories.files, name), text);
    const attachment = { url: '/users/files/' + name, name, size: Buffer.byteLength(text), created: 123 };
    const settings = readSettings(directories); settings.oai_settings.send_if_empty = 'Fallback must not replace a pending file'; writeSettings(directories, settings);
    const input = type === 'normal' ? '' : 'Continue user text';
    const takeInput = jest.fn(async () => ({ input, files: [attachment] }));
    providerFailure = outcome === 'provider-error';
    const authorizeDispatch = jest.fn(async () => { if (outcome === 'decline') throw Error('Declined attachment generation'); });
    const bridge = owner({ takeInput, authorizeDispatch, onEmit(event) { if (event === 'chat_completion_settings_ready' && outcome === 'cancel') cancel(records[0]); } });
    const pending = bridge.generate({ ...config, type, input: 'Stale input' });
    if (outcome === 'success') {
        await pending;
        const saved = readChat(file), user = saved.find(row => row.extra?.files?.[0]?.url === attachment.url);
        expect(user).toMatchObject({ is_user: true, extra: { files: [attachment] } });
        expect(user.mes).toBe(type === 'continue' ? text + '\n\n' + input + 'Reply' : '');
        expect(bodies[0].messages.some(row => typeof row.content === 'string' && row.content.includes(text))).toBe(true);
        // Source moves the continue target before applying the independent history-tail replacement.
        expect(bodies[0].messages.filter(row => row.role === 'user' && row.content === 'Fallback must not replace a pending file')).toHaveLength(type === 'continue' ? 1 : 0);
        expect(records[0]).toMatchObject({ status: 'done', committed: true });
    } else {
        await expect(pending).rejects.toBeDefined();
        expect(readChat(file)).toEqual(initial);
        expect(records[0].committed).toBe(false);
    }
    expect(takeInput).toHaveBeenCalledTimes(1);
    expect(calls).toBe(outcome === 'success' || outcome === 'provider-error' ? 1 : 0);
    expect(fs.readFileSync(path.join(directories.files, name), 'utf8')).toBe(text);
});

test('automatic source input rejects pending attachment receipts before admission or dispatch', async () => {
    const attachment = { url: '/user/files/automatic.txt', name: 'automatic.txt', size: 1, created: 123 };
    const bridge = owner({ takeInput: async () => ({ input: 'Automatic input', files: [attachment] }) });
    await expect(bridge.generate({ ...config, options: { automatic_trigger: true } })).rejects.toMatchObject({ code: 'validation' });
    expect(records).toEqual([]); expect(calls).toBe(0); expect(readChat(file)).toEqual(initial);
});

function configureGeneratedGoogleImages(stream = false) {
    const settings = readSettings(directories);
    Object.assign(settings.oai_settings, {
        chat_completion_source: 'makersuite', google_model: 'gemini-3-pro-image', reverse_proxy: `http://127.0.0.1:${server.address().port}`,
        stream_openai: stream, request_images: true, request_image_resolution: '2K', request_image_aspect_ratio: '16:9', media_inlining: true,
    });
    writeSettings(directories, settings);
}

function generatedGoogleEnvelope(parts, finished = true) {
    return { candidates: [{ index: 0, content: { role: 'model', parts }, ...(finished ? { finishReason: 'STOP' } : {}) }] };
}

test.each([false, true].flatMap(group => [false, true].map(stream => ({ group, stream }))))('ordinary Gemini image-only publication stores source API media and consumes it on the next turn: %j', async ({ group, stream }) => {
    const selected = group ? ordinaryGroup({ members: ['Aria.png'] }) : undefined;
    const target = selected?.chatFile ?? file;
    configureGeneratedGoogleImages(stream);
    const image = { inlineData: { mimeType: 'image/png', data: imageBytes.toString('base64') } };
    providerEnvelope = generatedGoogleEnvelope([{ thought: true, inlineData: { mimeType: 'image/png', data: 'hidden' } }, image]);
    providerSse = `data: ${JSON.stringify(providerEnvelope)}\n\n`; forceSse = stream;
    const bridge = owner({ ...(selected ? { selected: selected.selected } : {}) });
    expect(String(await bridge.generate(config))).toBe('');
    const stored = readChat(target).at(-1);
    expect(stored).toMatchObject({ name: 'Aria', mes: '', extra: { inline_image: true, media: [{ type: 'image', source: 'api' }] } });
    expect(stored.extra.media).toHaveLength(1);
    const url = stored.extra.media[0].url;
    const parts = url.split('/').map(decodeURIComponent);
    expect(fs.readFileSync(path.join(directories.userImages, ...parts.slice(3)))).toEqual(imageBytes);
    expect(records[0]).toMatchObject({ status: 'done', committed: true, generatedImages: [imageUrl] });
    if (!group) expect(records[0].snapshot.message.extra).toMatchObject({ inline_image: true, media: stored.extra.media });
    providerEnvelope = generatedGoogleEnvelope([{ text: 'Saw your image' }]);
    providerSse = `data: ${JSON.stringify(providerEnvelope)}\n\n`;
    const next = owner({ ...(selected ? { selected: selected.selected } : {}) });
    expect(String(await next.generate({ ...config, input: 'Describe the image' }))).toBe('Saw your image');
    expect(bodies[1].contents.flatMap(row => row.parts).filter(part => part.inlineData)).toContainEqual(expect.objectContaining(image));
});

test.each(['text', 'image', 'mixed'])('source quiet Gemini %s keeps the Helper string boundary and durable image observations without transcript media', async mode => {
    configureGeneratedGoogleImages();
    const image = { inlineData: { mimeType: 'image/png', data: imageBytes.toString('base64') } };
    const visible = mode === 'text' ? [{ text: 'Before' }, { text: 'After' }] : mode === 'image' ? [image] : [{ text: 'Before' }, image, { text: 'After' }];
    providerEnvelope = generatedGoogleEnvelope([{ thought: true, ...image }, ...visible]);
    const bridge = createSourceQuietGeneration({
        session: () => createSession(request), selection: () => ({ characterId: 'Aria', chatId: 'Chat' }),
        assertActive() {}, diagnostic() {}, applyMacroLike: value => value, async emit() {},
    }, request, {
        callerKey: randomUUID(), onAdmission: record => records.push(record), onOutput: async ({ text }) => text,
        onUnblocked() {}, async onControlsActivated() {}, async onUserMessage() {}, getEphemeralStoppingStrings: () => [],
    });
    bridges.push(bridge);
    await expect(bridge.generate({ type: 'quiet', input: 'Draw', dryRun: false })).resolves.toBe(mode === 'image' ? '' : mode === 'mixed' ? 'Before\n\n\n\nAfter' : 'Before\n\nAfter');
    expect(records[0]).toMatchObject({ status: 'done', committed: false });
    expect(records[0].generatedImages ?? []).toEqual(mode === 'text' ? [] : [imageUrl]);
    expect(readChat(file)).toEqual(initial); expect(fs.readdirSync(directories.userImages)).toEqual([]);
});

test.each(['cancelled', 'interrupted'])('ordinary Gemini %s output preserves journal image observations but never commits image attachments', async outcome => {
    configureGeneratedGoogleImages(outcome === 'interrupted');
    const image = { inlineData: { mimeType: 'image/png', data: imageBytes.toString('base64') } };
    providerEnvelope = generatedGoogleEnvelope([{ text: 'Partial' }, image], outcome !== 'interrupted');
    providerSse = `data: ${JSON.stringify(providerEnvelope)}\n\n`; forceSse = outcome === 'interrupted';
    const bridge = owner({ withTranscriptEffects: async publish => { if (outcome === 'cancelled') cancel(records[0]); publish(); } });
    await expect(bridge.generate(config)).rejects.toMatchObject({ code: 'unknown' });
    expect(records[0]).toMatchObject({ committed: false, generatedImages: [imageUrl] });
    expect(readChat(file)).toEqual(initial); expect(fs.readdirSync(directories.userImages)).toEqual([]);
    expect(calls).toBe(1);
});

function configureSourceText() {
    writeSettings(directories, {
        main_api: 'kobold', api_server: `http://127.0.0.1:${server.address().port}`,
        max_context: 4096, amount_gen: 20, kai_settings: { temp: 0.4, streaming_kobold: false },
        power_user: { tokenizer: 0, token_padding: 0, context: { story_string: '{{description}}', chat_start: 'CHAT', names_as_stop_strings: true } },
    });
    providerEnvelope = { results: [{ text: 'Reply' }] };
}

 test.each(['openai', 'kobold'].flatMap(api => [false, true].map(grouped => ({ api, grouped }))))('ordinary empty $api group=$grouped uses only its own backend fallback', async ({ api, grouped }) => {
    if (api === 'kobold') configureSourceText();
    const settings = readSettings(directories);
    settings.oai_settings = { ...settings.oai_settings, send_if_empty: 'Chat-only fallback' };
    writeSettings(directories, settings);
    const group = grouped ? ordinaryGroup({ members: ['Aria.png'] }) : undefined;
    const target = group?.chatFile ?? file;
    const bridge = owner({ selected: group?.selected ?? { characterId: 'Aria', chatId: 'Chat' }, takeInput: async () => '' });
    await bridge.generate({ type: 'normal', input: '', dryRun: false });
    expect(readChat(target).filter(row => row.is_user).map(row => row.mes)).toEqual(api === 'openai' ? ['Chat-only fallback'] : []);
    expect(JSON.stringify(bodies)).toContain(api === 'openai' ? 'Chat-only fallback' : grouped ? 'Group greeting' : 'Greeting');
    if (api !== 'openai') expect(JSON.stringify(bodies)).not.toContain('Chat-only fallback');
    expect(calls).toBe(1); expect(records[0]).toMatchObject({ status: 'done', committed: true, drained: true });
 });

 test.each(['normal', 'continue', 'quiet', 'preview'].flatMap(type => [false, true].map(grouped => ({ type, grouped }))))('source text $type group=$grouped keeps media captions and ignores quietImage without reading binary history', async ({ type, grouped }) => {
    configureSourceText();
    const group = grouped ? ordinaryGroup({ members: ['Aria.png'] }) : undefined;
    const selected = group?.selected ?? { characterId: 'Aria', chatId: 'Chat' }, target = group?.chatFile ?? file;
    const saved = readChat(target);
    saved.at(-1).extra = { ...saved.at(-1).extra, media: ['image', 'video', 'audio'].map(type => ({ type, url: 'https://must-not-fetch.invalid/' + type, title: type + ' caption', append_title: true })) };
    writeChat(target, saved);
    if (type === 'quiet') {
        const host = { session: () => createSession(request), selection: () => selected, assertActive() {}, diagnostic() {}, applyMacroLike: text => text, emit: async () => {} };
        const bridge = createSourceQuietGeneration(host, request, { callerKey: randomUUID(), onAdmission: record => records.push(record), onOutput: async value => value.text, onUnblocked() {}, async onControlsActivated() {}, async onUserMessage() {}, getEphemeralStoppingStrings: () => [] });
        bridges.push(bridge); await bridge.generateQuietPrompt({ quietPrompt: 'Quiet instruction', quietImage: { invalid: 'ignored by text source' } });
    } else await owner({ selected }).generate({ type: type === 'preview' ? 'normal' : type, input: type === 'normal' ? 'Question' : '', dryRun: type === 'preview', options: { quiet_prompt: 'Text control', quietImage: { invalid: 'ignored by text source' } } });
    if (type === 'preview') { expect(bodies).toEqual([]); expect(records).toEqual([]); expect(readChat(target)).toEqual(saved); return; }
    expect(bodies).toHaveLength(1);
    for (const type of ['image', 'video', 'audio']) expect(bodies[0].prompt).toContain(type + ' caption');
    expect(bodies[0].prompt).not.toContain('must-not-fetch.invalid');
    expect(bodies[0].prompt).not.toContain('ignored by text source');
    expect(readChat(target).find(row => row.extra?.media)?.extra.media).toEqual(saved.at(-1).extra.media);
    expect(records[0]).toMatchObject({ status: 'done', committed: type !== 'quiet', drained: true });
 });

test.each(['normal', 'regenerate', 'continue', 'swipe', 'quiet'].flatMap(type => [false, true].map(grouped => ({ type, grouped }))))('source text $type group=$grouped reaches the saved provider with real string assembly and source events', async ({ type, grouped }) => {
    configureSourceText();
    const group = grouped ? ordinaryGroup({ members: ['Aria.png'] }) : undefined;
    const selected = group?.selected ?? { characterId: 'Aria', chatId: 'Chat' };
    const target = group?.chatFile ?? file, before = fs.readFileSync(target, 'utf8'), events = [];
    const onEmit = async (event, args) => {
        events.push(event);
        if (event === 'generate_before_combine_prompts') args[0].combinedPrompt = 'Combined source string';
        if (event === 'generate_after_combine_prompts') args[0].prompt += ' after-combine';
        if (event === 'generate_after_data') args[0].prompt += ' after-data';
    };
    let result;
    if (type === 'quiet') {
        const host = { session: () => createSession(request), selection: () => selected, assertActive() {}, diagnostic() {}, applyMacroLike: text => text, emit: onEmit };
        const bridge = createSourceQuietGeneration(host, request, { callerKey: randomUUID(), onAdmission: record => records.push(record), onOutput: async value => value.text, onUnblocked() {}, async onControlsActivated() {}, async onUserMessage() {}, getEphemeralStoppingStrings: () => [] });
        bridges.push(bridge);
        result = await bridge.generateQuietPrompt({ quietPrompt: 'Quiet instruction' });
    } else {
        const bridge = owner({ selected, onEmit });
        result = await bridge.generate({ type, input: type === 'normal' ? 'Question' : '', dryRun: false });
        expect(bridge.authorizeDispatch).toHaveBeenCalledTimes(1);
    }
    expect(String(result)).toContain('Reply');
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ prompt: 'Combined source string after-combine after-data', temperature: 0.4, max_length: 20, max_context_length: 4096 });
    expect(bodies[0]).not.toHaveProperty('messages');
    expect(events).toContain('generate_before_combine_prompts');
    expect(events.indexOf('generate_after_combine_prompts')).toBeGreaterThan(events.indexOf('generate_before_combine_prompts'));
    expect(events.indexOf('generate_after_data')).toBeGreaterThan(events.indexOf('generate_after_combine_prompts'));
    expect(events).not.toContain('chat_completion_settings_ready');
    expect(events).not.toContain('chat_completion_prompt_ready');
    expect(records[0]).toMatchObject({ status: 'done', providerDispatched: true, committed: type !== 'quiet', drained: true });
    if (type === 'quiet') expect(fs.readFileSync(target, 'utf8')).toBe(before);
    else expect(readChat(target).at(-1).mes).toContain('Reply');
});

test.each([false, true])('source text dry-run group=%s assembles and emits string hooks without dispatch, journals or transcript writes', async grouped => {
    configureSourceText();
    const group = grouped ? ordinaryGroup({ members: ['Aria.png'] }) : undefined;
    const target = group?.chatFile ?? file, before = fs.readFileSync(target, 'utf8');
    const bridge = owner({ selected: group?.selected ?? { characterId: 'Aria', chatId: 'Chat' } });
    await bridge.generate({ ...config, dryRun: true });
    expect(calls).toBe(0); expect(records).toEqual([]);
    expect(bridge.events.filter(row => row.event === 'generate_after_combine_prompts').map(row => row.args[0])).toEqual([expect.objectContaining({ prompt: expect.any(String), dryRun: true })]);
    expect(bridge.events.some(row => ['chat_completion_prompt_ready', 'chat_completion_settings_ready'].includes(row.event))).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe(before);
});

test.each([false, true])('source text stream startup retains consent without chat-only events group=%s', async grouped => {
    configureSourceText();
    const settings = readSettings(directories); settings.kai_settings.streaming_kobold = true; writeSettings(directories, settings);
    providerSse = 'data: {"token":"Reply"}\n\ndata: {"token":"","finish_reason":"length"}\n\n'; forceSse = true;
    const group = grouped ? ordinaryGroup({ members: ['Aria.png'] }) : undefined;
    const target = group?.chatFile ?? file, frames = [];
    const bridge = owner({ selected: group?.selected ?? { characterId: 'Aria', chatId: 'Chat' }, onSourceStream: async frame => {
        frames.push(frame);
        if (frame.phase === 'finish') return { text: frame.text, reasoning: '', reasoningDuration: null, timeToFirstToken: null, swipes: [] };
    } });
    await bridge.generate(config);
    expect(bridge.authorizeDispatch).toHaveBeenCalledTimes(1);
    expect(frames[0]).toMatchObject({ phase: 'start', type: 'normal' });
    expect(frames.some(frame => frame.phase === 'packet' && frame.text === 'Reply')).toBe(true);
    expect(bridge.events.some(row => ['chat_completion_prompt_ready', 'chat_completion_settings_ready'].includes(row.event))).toBe(false);
    expect(calls).toBe(1); expect(readChat(target).at(-1).mes).toBe('Reply');
    expect(records[0]).toMatchObject({ status: 'done', committed: true, drained: true });
});

test.each(['decline', 'cancel'])('source text dispatch consent %s cannot publish or send', async outcome => {
    configureSourceText(); const before = fs.readFileSync(file);
    const bridge = owner({ authorizeDispatch: async () => { if (outcome === 'cancel') cancel(records[0]); else throw Error('Declined text dispatch'); } });
    await expect(bridge.generate(config)).rejects.toBeDefined();
    expect(calls).toBe(0); expect(fs.readFileSync(file)).toEqual(before);
    expect(records[0]).toMatchObject({ committed: false, providerDispatched: false });
});

test('source text cancellation after awaited combine listeners cannot dispatch or publish a reply', async () => {
    configureSourceText();
    const before = fs.readFileSync(file, 'utf8');
    const bridge = owner({ async onEmit(event) { if (event === 'generate_before_combine_prompts') { await Promise.resolve(); cancel(records[0]); } } });
    await expect(bridge.generate(config)).rejects.toBeDefined();
    expect(calls).toBe(0); expect(records[0]).toMatchObject({ committed: false, providerDispatched: false });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
});
