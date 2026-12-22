import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { buildProviderRequest } from '../dist/src/headless/prompt-settings.js';
import { listCustomModels, prepareProviderSession, ProviderSseDecoder, registerProviderSettingsReady, runChatCompletion, runSessionChatCompletion, runSessionCompletion } from '../dist/src/headless/provider.js';
import { cancel, clearGenerations, createGeneration, getGeneration, persistGeneration, snapshot, subscribeGenerationProgress } from '../dist/src/headless/generation-store.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { publicConfiguration } from '../dist/src/headless/redaction.js';
import { getConfigValue, setConfigFilePath } from '../dist/src/util.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { nativeSlashPromptPostProcessing } from '../dist/src/headless/slash-prompt-post-processing.js';
import { PROVIDER_PROFILES, providerBase, providerEndpoint, providerModelCatalog } from '../dist/src/headless/provider-connections.js';

let root, server, base, record, calls, forwarded, modelCalls, modelRoute;
const secret = 'private-provider-credential-123';
const capability = 'private-loopback-capability-456';
let route;
let SECRET_KEYS, writeSecret;
beforeEach(async () => {
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    ({ SECRET_KEYS, writeSecret } = await import('../dist/src/endpoints/secrets.js'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-provider-contract-'));
    calls = 0;
    forwarded = 0;
    modelCalls = 0;
    writeSecret({ root }, SECRET_KEYS.CUSTOM, secret);
    record = createGeneration({ handle: 'provider-test', clientRequestId: 'test', characterId: 'a', chatId: 'c', type: 'normal' }).record;
    const app = express();
    app.use(express.json());
    app.post(['/v1/chat/completions', '/alternate/chat/completions', /^\/openai\/deployments\/[^/]+\/chat\/completions$/], (req, res) => { calls++; route(req, res); });
    app.get('/v1/models', (req, res) => { modelCalls++; modelRoute(req, res); });
    app.get('/alternate/models', (req, res) => { modelCalls++; modelRoute(req, res); });
    app.get('/model-redirect', (_req, res) => { forwarded++; res.json({ data: [] }); });
    app.post('/redirect', (_req, res) => { forwarded++; res.send('must not dispatch'); });
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    base = `http://127.0.0.1:${server.address().port}/v1`;
});
afterEach(async () => {
    jest.restoreAllMocks();
    clearGenerations();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
});
const request = () => runChatCompletion({ user: { directories: { root } }, headers: { authorization: capability } }, { chat_completion_source: 'custom', custom_url: base, model: 'test', messages: [{ role: 'user', content: 'Hello' }] }, record);
const token = content => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;

describe('source prompt postprocessing', () => {
    test.each(['', undefined, 'unknown', 'claude', 'merge', 'merge_tools', 'semi', 'semi_tools', 'strict', 'strict_tools', 'single'])('formats the private provider messages for %s', async mode => {
        const messages = [
            { role: 'system', content: 'Intro' },
            { role: 'system', name: 'example_user', content: 'Q' },
            { role: 'system', name: 'example_assistant', content: 'Reply' },
            { role: 'assistant', content: 'Tail' },
            { role: 'system', content: 'Late' },
            { role: 'assistant', content: 'Answer' },
            { role: 'user', name: 'Zoe', content: 'Query' },
        ];
        const original = structuredClone(messages);
        let body;
        route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Formatted reply') + 'data: [DONE]\n\n'); };
        await expect(runChatCompletion({ user: { directories: { root } }, headers: {} }, {
            chat_completion_source: 'custom', custom_url: base, model: 'test', messages,
            custom_prompt_post_processing: mode, user_name: 'User', char_name: 'Aria',
        }, record)).resolves.toMatchObject({ text: 'Formatted reply' });
        const merged = [
            { role: 'system', content: 'Intro\n\nUser: Q\n\nAria: Reply' },
            { role: 'assistant', content: 'Tail' },
            { role: mode?.startsWith('semi') || mode?.startsWith('strict') ? 'user' : 'system', content: 'Late' },
            { role: 'assistant', content: 'Answer' },
            { role: 'user', content: 'Zoe: Query' },
        ];
        if (mode?.startsWith('strict')) merged.splice(1, 0, { role: 'user', content: getConfigValue('promptPlaceholder', "Let's get started.") });
        const expected = mode === 'single'
            ? [{ role: 'user', content: 'Intro\n\nUser: Q\n\nAria: Reply\n\nAria: Tail\n\nLate\n\nAria: Answer\n\nUser: Zoe: Query' }]
            : !mode || mode === 'unknown' ? original : merged;
        expect(body.messages).toEqual(expected);
        expect(messages).toEqual(original);
        expect(calls).toBe(1);
    });

    test.each(['claude', 'merge', 'merge_tools', 'semi', 'semi_tools', 'strict', 'strict_tools', 'single'])('retains tool rows only in the source tools modes (%s)', async mode => {
        const invocation = { id: 'tool-one', type: 'function', function: { name: 'lookup', arguments: '{}' } };
        const messages = [
            { role: 'assistant', content: null, tool_calls: [invocation] },
            { role: 'tool', content: 'First', tool_call_id: 'tool-one' },
            { role: 'tool', content: 'Second', tool_call_id: 'tool-two' },
            { role: 'assistant', content: 'Done' },
        ];
        let body;
        route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Tool reply') + 'data: [DONE]\n\n'); };
        await runChatCompletion({ user: { directories: { root } }, headers: {} }, {
            chat_completion_source: 'custom', custom_url: base, model: 'test', messages,
            custom_prompt_post_processing: mode, user_name: 'User', char_name: 'Aria',
        }, record);
        const expected = mode.endsWith('_tools')
            ? [{ role: 'assistant', content: '', tool_calls: [invocation] }, messages[1], messages[2], messages[3]]
            : [{ role: 'assistant', content: '' }, { role: 'user', content: 'First\n\nSecond' }, messages[3]];
        if (mode.startsWith('strict')) expected.unshift({ role: 'user', content: getConfigValue('promptPlaceholder', "Let's get started.") });
        expect(body.messages).toEqual(mode === 'single' ? [{ role: 'user', content: 'Aria: \n\nUser: First\n\nUser: Second\n\nAria: Done' }] : expected);
        expect(messages[0]).toEqual({ role: 'assistant', content: null, tool_calls: [invocation] });
    });

    test.each([
        ['merge', [], 'placeholder'],
        ['semi', [], 'placeholder'],
        ['strict', [], 'placeholder'],
        ['single', [], 'placeholder'],
        ['strict', [{ role: 'system', content: 'Only system' }], 'system'],
        ['strict', [{ role: 'assistant', content: 'Only assistant' }], 'assistant'],
        ['strict', [{ role: 'user', content: 'Only user' }], 'user'],
    ])('applies configured placeholders at the source boundary (%s, %s)', async (mode, messages, kind) => {
        let body;
        route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Reply') + 'data: [DONE]\n\n'); };
        await runChatCompletion({ user: { directories: { root } }, headers: {} }, {
            chat_completion_source: 'custom', custom_url: base, model: 'test', messages, custom_prompt_post_processing: mode,
        }, record);
        const filler = { role: 'user', content: getConfigValue('promptPlaceholder', "Let's get started.") };
        expect(body.messages).toEqual(kind === 'placeholder' ? [filler] : kind === 'system' ? [...messages, filler] : kind === 'assistant' ? [filler, ...messages] : messages);
    });

    test('preserves known group speaker prefixes without relabeling them', async () => {
        let body;
        route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Reply') + 'data: [DONE]\n\n'); };
        await runChatCompletion({ user: { directories: { root } }, headers: {} }, {
            chat_completion_source: 'custom', custom_url: base, model: 'test', custom_prompt_post_processing: 'single',
            user_name: 'User', char_name: 'Aria', group_names: ['Other'],
            messages: [{ role: 'system', name: 'example_assistant', content: 'Other: Example' }, { role: 'assistant', content: 'Other: Answer' }],
        }, record);
        expect(body.messages).toEqual([{ role: 'user', content: 'Other: Example\n\nOther: Answer' }]);
    });

    test('round-trips opaque source media blocks while merging neighboring text', async () => {
        const image = { type: 'image_url', image_url: { url: 'https://example.invalid/image.png', detail: 'low' } };
        const messages = [{ role: 'user', content: [{ type: 'text', text: 'Before' }, image, { type: 'text', text: 'After' }] }, { role: 'user', content: 'Next' }];
        let body;
        route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Reply') + 'data: [DONE]\n\n'); };
        await runChatCompletion({ user: { directories: { root } }, headers: {} }, {
            chat_completion_source: 'custom', custom_url: base, model: 'test', messages, custom_prompt_post_processing: 'merge',
        }, record);
        expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Before' }, image, { type: 'text', text: 'After\n\nNext' }] }]);
        expect(messages[0].content).toEqual([{ type: 'text', text: 'Before' }, image, { type: 'text', text: 'After' }]);
    });

    test('formats awaited settings-ready replacement messages before dispatch', async () => {
        const release = registerProviderSettingsReady(record, async settings => {
            await Promise.resolve();
            settings.messages = [{ role: 'assistant', content: 'Replacement' }];
        });
        let body;
        route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Reply') + 'data: [DONE]\n\n'); };
        try {
            await runChatCompletion({ user: { directories: { root } }, headers: {} }, {
                chat_completion_source: 'custom', custom_url: base, model: 'test', messages: [{ role: 'user', content: 'Original' }], custom_prompt_post_processing: 'strict',
            }, record);
        } finally { release(); }
        expect(body.messages).toEqual([{ role: 'user', content: getConfigValue('promptPlaceholder', "Let's get started.") }, { role: 'assistant', content: 'Replacement' }]);
    });

    test('does not format or dispatch after cancellation in an awaited settings-ready hook', async () => {
        const release = registerProviderSettingsReady(record, async () => { await Promise.resolve(); cancel(record); });
        try {
            await expect(runChatCompletion({ user: { directories: { root } }, headers: {} }, {
                chat_completion_source: 'custom', custom_url: base, model: 'test', messages: [{ role: 'assistant', content: 'Never sent' }], custom_prompt_post_processing: 'strict',
            }, record)).rejects.toMatchObject({ status: 409, code: 'conflict' });
        } finally { release(); }
        expect(calls).toBe(0);
        expect(record.status).toBe('cancelled');
    });

    test('keeps a custom YAML message replacement after source formatting', async () => {
        let body;
        route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Reply') + 'data: [DONE]\n\n'); };
        await runChatCompletion({ user: { directories: { root } }, headers: {} }, {
            chat_completion_source: 'custom', custom_url: base, model: 'test', messages: [{ role: 'user', content: 'Original' }],
            custom_prompt_post_processing: 'strict', custom_include_body: 'messages:\n  - role: assistant\n    content: YAML replacement\n',
        }, record);
        expect(body.messages).toEqual([{ role: 'assistant', content: 'YAML replacement' }]);
    });

    test.each(['strict', undefined])('retains the admitted active format even after settings and request edits (%s)', async activeMode => {
        const settings = { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_url: base, custom_model: 'test', custom_prompt_post_processing: activeMode } };
        writeSettings({ root }, settings);
        const sourceRequest = { user: { directories: { root, openAI_Settings: path.join(root, 'OpenAI Settings') }, profile: { handle: 'provider-test' } }, headers: {} };
        const session = await prepareProviderSession(sourceRequest);
        await expect(nativeSlashPromptPostProcessing({ session: () => session, selection: () => ({}), assertActive() {}, diagnostic() {}, async emit() {}, applyMacroLike: text => text }, ' SINGLE ')).resolves.toBe('single');
        const providerRequest = { ...buildProviderRequest(session, [{ role: 'assistant', content: 'Admitted' }]), custom_prompt_post_processing: 'single', char_name: 'Aria' };
        let body;
        route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Reply') + 'data: [DONE]\n\n'); };
        await runSessionChatCompletion(sourceRequest, providerRequest, record, session);
        expect(body.messages).toEqual(activeMode ? [{ role: 'user', content: getConfigValue('promptPlaceholder', "Let's get started.") }, { role: 'assistant', content: 'Admitted' }] : [{ role: 'assistant', content: 'Admitted' }]);
        const freshSession = await prepareProviderSession(sourceRequest);
        const freshRecord = createGeneration({ handle: 'provider-test', clientRequestId: 'fresh-format', characterId: 'a', chatId: 'fresh-chat', type: 'normal' }).record;
        await runSessionChatCompletion(sourceRequest, { ...buildProviderRequest(freshSession, [{ role: 'assistant', content: 'Fresh' }]), char_name: 'Aria' }, freshRecord, freshSession);
        expect(body.messages).toEqual([{ role: 'user', content: 'Aria: Fresh' }]);
    });

    test('converts admitted OpenAI o1 roles before strict postprocessing without inserting a redundant placeholder', async () => {
        writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'openai', openai_model: 'o1', custom_prompt_post_processing: 'strict' } });
        const sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
        const session = await prepareProviderSession(sourceRequest, { apiurl: base, key: 'o1-test-key' });
        let body;
        route = (req, res) => { body = req.body; res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] }); };
        await runSessionChatCompletion(sourceRequest, buildProviderRequest(session, [{ role: 'system', content: 'System' }, { role: 'assistant', content: 'Answer' }]), record, session);
        expect(body.messages).toEqual([{ role: 'user', content: 'System' }, { role: 'assistant', content: 'Answer' }]);
        expect(body.stream).toBe(false);
        expect(body).not.toHaveProperty('n');
    });
});

test.each(['openai', 'azure_openai', 'openrouter', 'custom'].flatMap(source => ['o1', 'o1-2024-12-17', 'o1-mini', 'openai/o1', 'O1'].map(model => [source, model])))('preserves exact source o1 stream eligibility for %s/%s through admitted dispatch', async (source, model) => {
    writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: source, openai_model: model, azure_openai_model: model, openrouter_model: model, custom_model: model,
        custom_url: base, azure_deployment_name: 'source-deployment', azure_api_version: '2025-01-01-preview' } });
    const sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
    const session = await prepareProviderSession(sourceRequest, { source, apiurl: base, key: secret });
    const request = buildProviderRequest(session, [{ role: 'user', content: 'Question' }]);
    const streaming = source === 'custom' || !['o1', 'o1-2024-12-17'].includes(model);
    expect(request.stream).toBe(streaming);
    let body;
    route = (req, res) => { body = req.body; req.body.stream ? res.type('text/event-stream').end(token('Reply') + 'data: [DONE]\n\n') : res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] }); };
    await expect(runSessionChatCompletion(sourceRequest, request, record, session)).resolves.toMatchObject({ text: 'Reply' });
    expect(body.stream).toBe(streaming); expect(calls).toBe(1);
});

test.each([undefined, false, true])('defaults omitted JSON schema strictness without replacing explicit %s', async strict => {
    writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_url: base, custom_model: 'test' } });
    const sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
    const value = { type: 'object', properties: { answer: { type: 'string' } } };
    const session = await prepareProviderSession(sourceRequest, { jsonSchema: { name: 'answer', value, ...(strict === undefined ? {} : { strict }) } });
    let body;
    route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Schema reply') + 'data: [DONE]\n\n'); };
    await expect(runSessionChatCompletion(sourceRequest, buildProviderRequest(session, []), record, session)).resolves.toMatchObject({ text: 'Schema reply' });
    expect(body.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'answer', schema: value, strict: strict ?? true } });
    expect(calls).toBe(1);
});

test.each([
    ['canonical', 'deepseek', 'deepseek-v4-flash-vision-exp', undefined, true, true],
    ['case insensitive', 'deepseek', 'DEEPSEEK-V4-FLASH-VISION-EXP', undefined, true, true],
    ['custom proxy', 'custom', 'deepseek-v4-flash-vision-exp', undefined, true, true],
    ['late text model', 'deepseek', 'deepseek-v4-flash-vision-exp', 'deepseek-chat', true, false],
    ['late vision model', 'deepseek', 'deepseek-chat', 'deepseek-v4-flash-vision-exp', false, false],
    ['plain model', 'deepseek', 'deepseek-chat', undefined, false, false],
])('normalizes Source DeepSeek Vision message roles before public settings and model overrides (%s)', async (_label, source, model, override, filtered, succeeds) => {
    const { SourceImageJimp: Jimp } = await import('../dist/src/headless/source-image-codecs.js');
    const image = { type: 'image_url', image_url: { url: `data:image/png;base64,${(await new Jimp({ width: 8, height: 4, color: 0x4b8fdfff }).getBuffer('image/png')).toString('base64')}` } };
    const shared = [{ type: 'text', text: 'Retained text' }, image];
    const messages = [
        { role: 'system', name: 'system_mixed', content: shared },
        { role: 'system', name: 'system_image', content: [image] }, { role: 'system', name: 'system_empty', content: [] },
        { role: 'user', name: 'user_image', content: shared },
        { role: 'assistant', name: 'assistant_mixed', content: shared },
        { role: 'assistant', name: 'assistant_image', content: [image] }, { role: 'assistant', name: 'assistant_empty', content: [] },
        { role: 'assistant', name: 'assistant_text', content: 'Plain assistant' }, { role: 'user', content: 'Last user' },
    ];
    const original = structuredClone(messages), sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
    writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: source, deepseek_model: model, custom_model: model } });
    const session = await prepareProviderSession(sourceRequest, { source, apiurl: base, key: secret, ...(override ? { parameters: { model: override } } : {}) });
    let observed, body;
    const release = registerProviderSettingsReady(record, async settings => { observed = structuredClone(settings); });
    route = (req, res) => { body = req.body; res.json({ choices: [{ index: 0, message: { content: 'Vision reply' }, finish_reason: 'stop' }] }); };
    try {
        const running = runSessionCompletion(sourceRequest, { ...buildProviderRequest(session, messages), stream: false }, record, session);
        if (succeeds) await expect(running).resolves.toMatchObject({ text: 'Vision reply' });
        else await expect(running).rejects.toMatchObject({ code: 'unsupported' });
    } finally { release(); }
    expect(observed.model).toBe(override ?? model);
    expect(observed.messages.find(row => row.name === 'user_image').content).toEqual(shared);
    if (filtered) {
        expect(observed.messages.map(row => row.name)).toEqual(['system_mixed', 'user_image', 'assistant_mixed', 'assistant_text', undefined]);
        for (const role of ['system', 'assistant']) expect(observed.messages.find(row => row.name === `${role}_mixed`).content).toEqual([{ type: 'text', text: 'Retained text' }]);
    } else expect(observed.messages).toEqual(original);
    expect(calls).toBe(succeeds ? 1 : 0);
    if (succeeds) expect(JSON.stringify(body.messages)).toContain(image.image_url.url);
    expect(messages).toEqual(original); expect(messages[0].content).toBe(messages[3].content);
});

test.each(['openai', 'azure_openai', 'openrouter', 'custom'].flatMap(source => ['early', 'late', 'plain', 'o3'].map(mode => [source, mode])))('normalizes Source o1 message roles before public model overrides (%s %s)', async (source, mode) => {
    const prefix = source === 'openrouter' ? 'openai/' : '';
    const model = prefix + (mode === 'early' ? 'o1-mini' : mode === 'o3' ? 'o3' : 'gpt-4');
    const finalModel = prefix + (mode === 'late' ? 'o1-mini' : 'gpt-4');
    const messages = [{ role: 'system', content: 'First rules' }, { role: 'user', content: 'Question' }, { role: 'system', content: 'Last rules' }, { role: 'assistant', content: 'Answer' }];
    const original = structuredClone(messages), sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
    writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: source, openai_model: model, azure_openai_model: model, openrouter_model: model, custom_model: model, azure_deployment_name: 'test', azure_api_version: '2025-01-01-preview' } });
    const session = await prepareProviderSession(sourceRequest, { source, apiurl: base, key: secret, parameters: { model: finalModel } });
    let observed, body;
    const release = registerProviderSettingsReady(record, async settings => { observed = structuredClone(settings); });
    route = (req, res) => { body = req.body; res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] }); };
    try { await expect(runSessionCompletion(sourceRequest, { ...buildProviderRequest(session, messages), stream: false }, record, session)).resolves.toMatchObject({ text: 'Reply' }); }
    finally { release(); }
    const converted = mode === 'early' && source !== 'custom';
    const expected = original.map(message => ({ ...message, role: converted && message.role === 'system' ? 'user' : message.role }));
    expect(observed).toMatchObject({ model: finalModel, messages: expected });
    expect(body.messages).toEqual(source === 'openai' && mode === 'late' ? original.map(message => ({ ...message, role: message.role === 'system' ? 'user' : message.role })) : expected);
    expect(messages).toEqual(original); expect(calls).toBe(1);
});

test.each([0, 37, -1])('forwards only valid active seeds to provider bodies (%s)', async seed => {
    const session = { settings: { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_model: 'test', seed } } };
    const providerRequest = { ...buildProviderRequest(session, []), custom_url: base };
    let body;
    route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Seed') + 'data: [DONE]\n\n'); };
    await expect(runChatCompletion({ user: { directories: { root } }, headers: {} }, providerRequest, record)).resolves.toMatchObject({ text: 'Seed' });
    if (seed >= 0) expect(body.seed).toBe(seed);
    else expect(body).not.toHaveProperty('seed');
});

test.each([
    ['null', null, {}, 0, 0],
    ['zero', 0, {}, 0, 0],
    ['empty string', '', {}, 0, 0],
    ['false', false, {}, 0, 0],
    ['absent', undefined, {}, 1, 1],
    ['numeric string', '0.42', {}, 0.42, 0.42],
    ['explicit overrides', null, { temperature: 0.7, topP: 0.6 }, 0.7, 0.6],
])('preserves source active sampling coercion on the wire (%s)', async (_label, saved, overrides, temperature, topP) => {
    const session = { settings: { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_model: 'test', temp_openai: saved, top_p_openai: saved } } };
    const original = structuredClone(session);
    let body;
    route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Sampling reply') + 'data: [DONE]\n\n'); };
    await expect(runChatCompletion({ user: { directories: { root } }, headers: {} }, { ...buildProviderRequest(session, [], overrides), custom_url: base }, record)).resolves.toMatchObject({ text: 'Sampling reply' });
    expect(body).toMatchObject({ temperature, top_p: topP });
    expect(calls).toBe(1);
    expect(session).toEqual(original);
});

test.each([
    ['openai', 'openai_model', 'gpt-4', false],
    ['custom', 'custom_model', 'test', false],
    ['deepseek', 'deepseek_model', 'deepseek-chat', false],
    ['xai', 'xai_model', 'grok-3', false],
    ['azure_openai', 'azure_openai_model', 'gpt-4', false],
    ['claude', 'claude_model', 'claude-sonnet-4-6', true],
    ['makersuite', 'google_model', 'gemini-2.5-flash', true],
    ['vertexai', 'vertexai_model', 'gemini-2.5-flash', true],
    ['openrouter', 'openrouter_model', 'google/gemini-3-pro', true],
    ['perplexity', 'perplexity_model', 'sonar-pro', true],
    ['claude', 'claude_model', 'claude-fable-5-1', false],
    ['claude', 'claude_model', 'claude-opus-5', false],
    ['openrouter', 'openrouter_model', 'anthropic/claude-sonnet-5', false],
    ['custom', 'custom_model', 'anthropic/claude-opus-5', false],
].flatMap(row => ['21', '0', undefined, 'NaN'].map(value => [...row, value])))('projects source active top-k for %s/%s/%s (supported=%s, saved=%s)', (source, modelField, model, supported, value) => {
    const session = { settings: { main_api: 'openai', oai_settings: { chat_completion_source: source, [modelField]: model, top_k_openai: value } } };
    const original = structuredClone(session);
    if (supported && value === 'NaN') expect(() => buildProviderRequest(session, [])).toThrow(/Invalid .* top_k/);
    else {
        const request = buildProviderRequest(session, []);
        if (supported && value !== undefined) expect(request.top_k).toBe(Number(value));
        else expect(request).not.toHaveProperty('top_k');
    }
    expect(session).toEqual(original);
});

test.each([
    ['openai', 'openai_model', 'gpt-4', true, true],
    ['custom', 'custom_model', 'gpt-4', true, true],
    ['claude', 'claude_model', 'claude-sonnet-4-6', false, false],
    ['makersuite', 'google_model', 'gemini-2.5-flash', true, false],
    ['vertexai', 'vertexai_model', 'gemini-2.5-flash', true, false],
    ['deepseek', 'deepseek_model', 'deepseek-chat', false, true],
    ['xai', 'xai_model', 'grok-3', true, true],
    ['azure_openai', 'azure_openai_model', 'gpt-4', true, true],
    ['openrouter', 'openrouter_model', 'openai/gpt-4', true, true],
    ['perplexity', 'perplexity_model', 'sonar-pro', false, false],
    ['azure_openai', 'azure_openai_model', 'gpt-4.5-preview', true, false],
    ['openrouter', 'openrouter_model', 'openai/gpt-4.5-preview', true, false],
    ['azure_openai', 'azure_openai_model', 'gpt-4-vision-preview', true, false],
    ['openrouter', 'openrouter_model', 'openai/gpt-4-vision-preview', true, false],
    ['openrouter', 'openrouter_model', 'openai/o3', true, false],
    ['openrouter', 'openrouter_model', 'o3', true, true],
].flatMap(row => [0, 37, -1].map(seed => [...row, seed])))('captures source seed and probability eligibility for %s/%s/%s (seed supported=%s probabilities=%s seed=%s)', (source, modelField, model, seedSupported, probabilities, seed) => {
    const request = buildProviderRequest({ settings: {
        main_api: 'openai', power_user: { request_token_probabilities: true },
        oai_settings: { chat_completion_source: source, [modelField]: model, seed },
    } }, [{ role: 'user', content: 'Question' }]);
    if (seedSupported && seed >= 0) expect(request.seed).toBe(seed);
    else expect(request).not.toHaveProperty('seed');
    if (probabilities) expect(request.logprobs).toBe(5);
    else expect(request).not.toHaveProperty('logprobs');
});
test.each([
    ['gpt-5-chat-latest', true],
    ['gpt-5.4', false],
    ['gpt-5.4', true],
    ['gpt-5.5', false],
    ['gpt-5.1-chat-latest', false],
    ['gpt-5.2-chat-latest', false],
    ['gpt-5.3-chat-latest', false],
    ['gpt-5.4-chat-latest', false],
].flatMap(row => ['openai', 'azure_openai', 'openrouter'].map(source => [source, ...row])))('retains source GPT-5 sampling eligibility for %s/%s (effort=%s)', (source, model, hasEffort) => {
    const request = buildProviderRequest({ settings: {
        main_api: 'openai',
        oai_settings: {
            chat_completion_source: source, openai_model: model, azure_openai_model: model, openrouter_model: `openai/${model}`,
            temp_openai: 0.7, top_p_openai: 0.8, freq_pen_openai: 0.2, pres_pen_openai: 0.3,
            ...(hasEffort ? { reasoning_effort: 'high' } : {}),
        },
    } }, []);
    const retainsSampling = model === 'gpt-5-chat-latest';
    expect(request.temperature !== undefined).toBe(retainsSampling || model === 'gpt-5.4' && !hasEffort);
    expect(request.top_p !== undefined).toBe(retainsSampling || model === 'gpt-5.4' && !hasEffort);
    expect(request.frequency_penalty !== undefined).toBe(retainsSampling);
    expect(request.presence_penalty !== undefined).toBe(retainsSampling);
});

test.each([
    ['claude', 'claude_model', 'claude-opus-5', 'auto', true, 'auto'],
    ['claude', 'claude_model', 'claude-opus-5', 'min', true, 'min'],
    ['makersuite', 'google_model', 'gemini-3-pro', 'max', false, 'max'],
    ['vertexai', 'vertexai_model', 'gemini-3-pro', 'auto', false, 'auto'],
    ['deepseek', 'deepseek_model', 'deepseek-chat', 'min', true, 'low'],
    ['deepseek', 'deepseek_model', 'deepseek-chat', 'medium', true, 'high'],
    ['deepseek', 'deepseek_model', 'deepseek-chat', 'max', true, 'max'],
    ['deepseek', 'deepseek_model', 'deepseek-chat', 'auto', true, undefined],
    ['perplexity', 'perplexity_model', 'sonar-reasoning-pro', 'min', true, 'low'],
    ['perplexity', 'perplexity_model', 'sonar-reasoning-pro', 'max', false, 'high'],
    ['perplexity', 'perplexity_model', 'sonar-pro', 'auto', true, undefined],
    ['openrouter', 'openrouter_model', 'unknown', 'min', false, 'none'],
    ['openrouter', 'openrouter_model', 'unknown', 'min', true, 'low'],
    ['azure_openai', 'azure_openai_model', 'gpt-3.5-turbo', 'high', true, undefined],
    ['azure_openai', 'azure_openai_model', 'gpt-4', 'high', true, undefined],
    ['azure_openai', 'azure_openai_model', 'gpt-4o', 'high', true, undefined],
    ['azure_openai', 'azure_openai_model', 'gpt-4.1', 'high', true, undefined],
    ['azure_openai', 'azure_openai_model', 'gpt-5', 'high', true, 'high'],
    ['azure_openai', 'azure_openai_model', 'o3', 'high', true, 'high'],
    ['azure_openai', 'azure_openai_model', 'vendor/gpt-4', 'high', true, 'high'],
    ['azure_openai', 'azure_openai_model', 'gpt-5.4', 'min', true, 'none'],
    ['azure_openai', 'azure_openai_model', 'gpt-5.6', 'max', true, 'xhigh'],
    ['openai', 'openai_model', 'gpt-5', 'min', true, 'min'],
    ['custom', 'custom_model', 'unknown', 'high', true, 'high'],
    ['custom', 'custom_model', 'koboldcpp/local', 'max', true, 'xhigh'],
    ['xai', 'xai_model', 'grok-3-mini', 'max', true, 'high'],
    ['xai', 'xai_model', 'grok-4', 'max', true, undefined],
])('projects Source public reasoning for %s/%s (%s, visible=%s)', (source, field, model, effort, visible, expected) => {
    const request = buildProviderRequest({ settings: { main_api: 'openai', oai_settings: { chat_completion_source: source, [field]: model, reasoning_effort: effort, verbosity: 'high', show_thoughts: visible } } }, []);
    expect(request.reasoning_effort).toBe(expected); expect(request.verbosity).toBe('high'); expect(request.include_reasoning).toBe(visible);
});

test.each(['o3', 'gpt-5.3-chat-latest'].flatMap(model => ['retain', 'edit', 'invalid'].map(mode => [model, mode])))('Azure public effort gate ordinary provider callback %s/%s after model override', async (model, mode) => {
    const sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
    writeSettings({ root }, { main_api: 'openai', oai_settings: {
        chat_completion_source: 'azure_openai', azure_openai_model: 'gpt-4',
        azure_deployment_name: 'test', azure_api_version: '2025-01-01-preview', reasoning_effort: 'high',
    } });
    const original = readSettings({ root });
    const session = await prepareProviderSession(sourceRequest, { source: 'azure_openai', apiurl: base, key: secret, parameters: { model } });
    let seen = 0, body;
    const release = registerProviderSettingsReady(record, async settings => {
        seen++;
        expect(settings.model).toBe(model);
        expect(settings).not.toHaveProperty('reasoning_effort');
        if (mode === 'edit') settings.reasoning_effort = 'medium';
        if (mode === 'invalid') settings.reasoning_effort = false;
    });
    route = (req, res) => { body = req.body; res.json({ choices: [{ index: 0, message: { content: 'Azure reply' }, finish_reason: 'stop' }] }); };
    try {
        const running = runSessionCompletion(sourceRequest, { ...buildProviderRequest(session, [{ role: 'user', content: 'Question' }]), stream: false }, record, session);
        if (mode === 'invalid') await expect(running).rejects.toMatchObject({ code: 'validation' });
        else await expect(running).resolves.toMatchObject({ text: 'Azure reply' });
    } finally { release(); }
    expect(seen).toBe(1);
    expect(calls).toBe(mode === 'invalid' ? 0 : 1);
    if (mode !== 'invalid') {
        const expected = model === 'gpt-5.3-chat-latest' ? 'medium' : mode === 'edit' ? 'medium' : undefined;
        if (expected === undefined) expect(body).not.toHaveProperty('reasoning_effort');
        else expect(body.reasoning_effort).toBe(expected);
    }
    expect(readSettings({ root })).toEqual(original);
});

test.each([
    ['openai', 'o3', 'min', 'high', 'low', undefined],
    ['openai', 'gpt-5', 'min', 'high', 'minimal', 'high'],
    ['openai', 'gpt-5.4', 'min', 'low', 'none', 'low'],
    ['openai', 'gpt-5.5', 'min', 'medium', 'none', 'medium'],
    ['openai', 'gpt-5.6', 'max', 'high', 'xhigh', 'high'],
    ['openai', 'gpt-6-astra', 'max', 'low', 'max', 'low'],
    ['openai', 'gpt-5', 'max', 'auto', 'high', undefined],
    ['openai', 'gpt-5.3-chat-latest', 'low', 'high', 'medium', 'high'],
    ['openai', 'gpt-5', 'auto', 'auto', undefined, undefined],
    ['openai', 'unknown', 'high', 'high', undefined, undefined],
    ['custom', 'gpt-5', 'min', 'medium', 'low', 'medium'],
    ['custom', 'gpt-5.6', 'max', 'high', 'high', 'high'],
    ['custom', 'koboldcpp/local', 'min', 'high', 'minimal', undefined],
    ['custom', 'koboldcpp/local', 'max', 'auto', 'xhigh', undefined],
    ['custom', 'koboldcpp/', 'high', 'auto', undefined, undefined],
    ['custom', 'unknown', 'high', 'low', undefined, undefined],
    ['custom', 'gpt-5', undefined, undefined, undefined, undefined],
])('maps active reasoning and verbosity into one real request: %s %s %s %s', async (source, model, reasoning, verbosity, expectedReasoning, expectedVerbosity) => {
    writeSettings({ root }, { main_api: 'openai', oai_settings: {
        chat_completion_source: source, custom_model: model, openai_model: model, custom_url: base,
        reasoning_effort: reasoning, verbosity,
    } });
    const original = readSettings({ root });
    const sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
    const session = await prepareProviderSession(sourceRequest, { source, apiurl: base });
    let body;
    route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Reasoned reply') + 'data: [DONE]\n\n'); };
    const providerRequest = buildProviderRequest(session, [{ role: 'user', content: 'Question' }]);
    await expect(runSessionChatCompletion(sourceRequest, providerRequest, record, session)).resolves.toMatchObject({ text: 'Reasoned reply' });
    expect(body.model).toBe(model);
    if (expectedReasoning === undefined) expect(body).not.toHaveProperty('reasoning_effort');
    else expect(body.reasoning_effort).toBe(expectedReasoning);
    if (expectedVerbosity === undefined) expect(body).not.toHaveProperty('verbosity');
    else expect(body.verbosity).toBe(expectedVerbosity);
    expect(calls).toBe(1);
    expect(readSettings({ root })).toEqual(original);
});

test.each([
    ['gpt-5', 'min', 'medium', ['END'], false, undefined, 'low', 'medium', ['END']],
    ['gpt-5', 'auto', 'auto', [], false, undefined, 'vendor', 'vendor', ['CUSTOM']],
    ['unknown', 'high', 'high', ['END'], false, undefined, 'vendor', 'vendor', ['END']],
    ['koboldcpp/local', 'max', 'high', ['END'], false, undefined, 'xhigh', 'vendor', ['END']],
    ['gpt-5', 'min', 'high', undefined, false, undefined, 'low', 'high', ['CUSTOM']],
    ['gpt-5', 'min', 'medium', ['END'], true, undefined, undefined, undefined, undefined],
    ['gpt-5', 'min', 'medium', ['END'], false, 'unknown', 'low', 'medium', ['END']],
    ['unknown', 'high', 'high', [], false, 'gpt-5', 'vendor', 'vendor', ['CUSTOM']],
])('applies source custom control precedence (%#: %s %s %s)', async (model, reasoning, verbosity, stop, exclude, includedModel, expectedReasoning, expectedVerbosity, expectedStop) => {
    writeSettings({ root }, { main_api: 'openai', oai_settings: {
        chat_completion_source: 'custom', custom_model: model, custom_url: base,
        reasoning_effort: reasoning, verbosity,
        custom_include_body: JSON.stringify({ reasoning_effort: 'vendor', verbosity: 'vendor', stop: ['CUSTOM'], ...(includedModel ? { model: includedModel } : {}) }),
        ...(exclude ? { custom_exclude_body: '[reasoning_effort, verbosity, stop]' } : {}),
    } });
    const original = readSettings({ root });
    const sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
    const session = await prepareProviderSession(sourceRequest);
    const providerRequest = buildProviderRequest(session, [{ role: 'user', content: 'Question' }], { stop });
    const before = structuredClone(providerRequest);
    let body;
    route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Controlled reply') + 'data: [DONE]\n\n'); };
    await expect(runSessionChatCompletion(sourceRequest, providerRequest, record, session)).resolves.toMatchObject({ text: 'Controlled reply' });
    expect(body.model).toBe(includedModel ?? model);
    for (const [field, expected] of Object.entries({ reasoning_effort: expectedReasoning, verbosity: expectedVerbosity, stop: expectedStop })) {
        if (expected === undefined) expect(body).not.toHaveProperty(field);
        else expect(body[field]).toEqual(expected);
    }
    expect(providerRequest).toEqual(before);
    expect(readSettings({ root })).toEqual(original);
    expect(calls).toBe(1);
});

describe('OpenRouter public sampling lifecycle', () => {
    const admittedSampling = { top_k: 21, min_p: 0.1, top_a: 0.2, repetition_penalty: 1.1 };
    const changedSampling = { top_k: 7, min_p: 0.3, top_a: 0.4, repetition_penalty: 1.2 };
    const savedSampling = { top_k_openai: '21', min_p_openai: '0.1', top_a_openai: '0.2', repetition_penalty_openai: '1.1' };
    async function admitted() {
        writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'openrouter', openrouter_model: 'test', ...savedSampling } });
        const sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: { authorization: capability } };
        const session = await prepareProviderSession(sourceRequest, { source: 'openrouter', apiurl: base, key: secret });
        return { sourceRequest, session };
    }
    test.each(['retain', 'edit', 'delete'])('honors %s after admission without reloading saved sampling or exposing credentials', async mode => {
        const { sourceRequest, session } = await admitted();
        const newer = readSettings({ root });
        Object.assign(newer.oai_settings, { top_k_openai: 99, min_p_openai: 0.9, top_a_openai: 0.8, repetition_penalty_openai: 1.9 });
        writeSettings({ root }, newer);
        let seen = 0, body;
        const release = registerProviderSettingsReady(record, async settings => {
            seen++;
            expect(settings).toMatchObject(admittedSampling);
            expect(JSON.stringify(settings)).not.toContain(secret);
            expect(JSON.stringify(settings)).not.toContain(capability);
            expect(JSON.stringify(settings)).not.toContain(base);
            await Promise.resolve();
            if (mode === 'edit') Object.assign(settings, changedSampling);
            if (mode === 'delete') for (const field of Object.keys(admittedSampling)) delete settings[field];
        });
        route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Sampling reply') + 'data: [DONE]\n\n'); };
        try {
            await expect(runSessionChatCompletion(sourceRequest, buildProviderRequest(session, [{ role: 'user', content: 'Question' }]), record, session)).resolves.toMatchObject({ text: 'Sampling reply' });
        } finally { release(); }
        if (mode === 'delete') for (const field of Object.keys(admittedSampling)) expect(body).not.toHaveProperty(field);
        else expect(body).toMatchObject(mode === 'edit' ? changedSampling : admittedSampling);
        expect(seen).toBe(1); expect(calls).toBe(1);
        expect(readSettings({ root })).toEqual(newer);
    });
    test.each(Object.keys(admittedSampling).flatMap(field => ['0.2', null, Infinity].map(value => [field, value])))('rejects callback %s=%s before dispatch', async (field, value) => {
        const { sourceRequest, session } = await admitted();
        const release = registerProviderSettingsReady(record, settings => { settings[field] = value; });
        try {
            await expect(runSessionChatCompletion(sourceRequest, buildProviderRequest(session, []), record, session)).rejects.toMatchObject({ code: 'validation' });
        } finally { release(); }
        expect(calls).toBe(0);
    });
    test.each(Object.keys(savedSampling))('rejects malformed saved %s before public callbacks or dispatch', async field => {
        const { session } = await admitted();
        session.settings.oai_settings[field] = 'NaN';
        expect(() => buildProviderRequest(session, [])).toThrow(/Invalid (OpenRouter|openrouter)/);
        expect(calls).toBe(0);
    });
});

test.each([
    ['deepseek', 'deepseek-chat', 0, Number.EPSILON, true, true, 'max'],
    ['deepseek', 'deepseek-chat', 0.7, 0.7, true, true, 'max'],
    ['xai', 'grok-3-mini', 0.7, 0.7, false, false, 'high'],
    ['xai', 'grok-4', 0.7, 0.7, false, false, undefined],
    ['xai', 'grok-4-fast-non-reasoning', 0.7, 0.7, false, true, undefined],
    ['xai', 'grok-code-fast-1', 0.7, 0.7, false, false, undefined],
    ['xai', 'grok-3', 0.7, 0.7, true, true, undefined],
].flatMap(row => [false, true].map(edit => [...row, edit])))('publishes source-specific sampling for %s/%s (input=%s, expected=%s, penalties=%s, stop=%s, effort=%s, edit=%s)', async (source, model, inputTopP, topP, penalties, stop, effort, edit) => {
    writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: source, [`${source}_model`]: model, top_p_openai: inputTopP, freq_pen_openai: 0.2, pres_pen_openai: 0.3, reasoning_effort: 'max' } });
    const sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
    const session = await prepareProviderSession(sourceRequest, { source, apiurl: base });
    const saved = readSettings({ root }), outgoing = buildProviderRequest(session, [{ role: 'user', content: 'Question' }], { stop: ['END'] });
    const release = registerProviderSettingsReady(record, async settings => {
        expect(settings.top_p).toBe(topP);
        for (const field of ['frequency_penalty', 'presence_penalty']) expect(Object.hasOwn(settings, field)).toBe(penalties);
        expect(Object.hasOwn(settings, 'stop')).toBe(stop);
        expect(settings.reasoning_effort).toBe(effort);
        await Promise.resolve();
        if (edit) { settings.top_p = 0.45; delete settings.reasoning_effort; }
    });
    let body;
    route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Reply') + 'data: [DONE]\n\n'); };
    try { await expect(runSessionCompletion(sourceRequest, outgoing, record, session)).resolves.toMatchObject({ text: 'Reply' }); }
    finally { release(); }
    expect(body.top_p).toBe(edit ? 0.45 : topP);
    for (const field of ['frequency_penalty', 'presence_penalty']) expect(Object.hasOwn(body, field)).toBe(penalties);
    expect(Object.hasOwn(body, 'stop')).toBe(stop);
    if (source === 'xai') expect(body.reasoning_effort).toBe(edit ? undefined : effort);
    expect(calls).toBe(1); expect(readSettings({ root })).toEqual(saved);
});

test.each([['min', 'low'], ['max', 'high'], ['low', 'low'], ['auto', undefined]])('dispatches source-specific sampling with Grok mini effort %s as %s', async (effort, expected) => {
    writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'xai', xai_model: 'grok-3-mini', reasoning_effort: effort } });
    const sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
    const session = await prepareProviderSession(sourceRequest, { source: 'xai', apiurl: base });
    let body;
    route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Reply') + 'data: [DONE]\n\n'); };
    const outgoing = buildProviderRequest(session, [{ role: 'user', content: 'Question' }]);
    expect(outgoing.reasoning_effort).toBe(expected);
    await expect(runSessionCompletion(sourceRequest, outgoing, record, session)).resolves.toMatchObject({ text: 'Reply' });
    expect(body.reasoning_effort).toBe(expected); expect(calls).toBe(1);
});

test.each([
    ['openai', 'gpt-4', 'auto', 'max_tokens', ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'stop']],
    ['openai', 'gpt-4-vision-preview', 'auto', 'max_tokens', ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty']],
    ['openai', 'o1', 'auto', 'max_completion_tokens', []],
    ['openai', 'o3', 'low', 'max_completion_tokens', []],
    ['openai', 'o4-mini', 'auto', 'max_completion_tokens', []],
    ['openai', 'gpt-5', 'auto', 'max_completion_tokens', []],
    ['openai', 'gpt-5.4', 'auto', 'max_completion_tokens', ['temperature', 'top_p']],
    ['openai', 'gpt-5.4', 'low', 'max_completion_tokens', []],
    ['openai', 'gpt-5.3-chat-latest', 'auto', 'max_completion_tokens', []],
    ['openai', 'gpt-5-chat-latest', 'auto', 'max_completion_tokens', ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'stop']],
    ['openai', 'gpt-6-astra', 'max', 'max_completion_tokens', ['frequency_penalty', 'presence_penalty', 'stop']],
    ['custom', 'gpt-5', 'low', 'max_tokens', ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'stop']],
    ['custom', 'o1', 'auto', 'max_tokens', ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'stop']],
    ['custom', 'anthropic/claude-fable-5', 'high', 'max_tokens', ['stop']],
])('applies source model sampling to actual %s %s requests (effort=%s)', async (source, model, effort, tokenField, retained) => {
    writeSettings({ root }, { main_api: 'openai', oai_settings: {
        chat_completion_source: source, openai_model: model, custom_model: model, custom_url: base,
        reasoning_effort: effort, openai_max_tokens: 27, temp_openai: 0.6, top_p_openai: 0.8, freq_pen_openai: 0.2, pres_pen_openai: 0.3,
    } });
    const sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
    const session = await prepareProviderSession(sourceRequest, { source, apiurl: base });
    const messages = [{ role: 'system', content: 'Instruction' }, { role: 'user', content: 'Question' }];
    const before = structuredClone(messages), saved = readSettings({ root });
    const providerRequest = buildProviderRequest(session, messages, { stop: ['END'] });
    let body;
    route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Compatible reply') + 'data: [DONE]\n\n'); };
    await expect(runSessionChatCompletion(sourceRequest, providerRequest, record, session)).resolves.toMatchObject({ text: 'Compatible reply' });
    expect(body[tokenField]).toBe(27);
    expect(body).not.toHaveProperty(tokenField === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens');
    for (const [field, value] of Object.entries({ temperature: 0.6, top_p: 0.8, frequency_penalty: 0.2, presence_penalty: 0.3, stop: ['END'] })) {
        if (retained.includes(field)) expect(body[field]).toEqual(value);
        else expect(body).not.toHaveProperty(field);
    }
    expect(body.messages).toEqual(source === 'openai' && model === 'o1' ? [{ role: 'user', content: 'Instruction' }, before[1]] : before);
    expect(messages).toEqual(before);
    expect(providerRequest.messages).toEqual(before);
    expect(readSettings({ root })).toEqual(saved);
    expect(calls).toBe(1);
});
test.each([
    ['deepseek', 'deepseek_model', 'deepseek-chat', false, false],
    ['deepseek', 'deepseek_model', 'deepseek-chat', true, true],
    ['openrouter', 'openrouter_model', 'openai/o3', false, false],
    ['openrouter', 'openrouter_model', 'openai/o3', true, true],
])('uses explicit Helper reasoning over captured display setting for %s (explicit=%s)', async (source, modelField, model, explicit, expected) => {
    writeSettings({ root }, { main_api: 'openai', oai_settings: {
        chat_completion_source: source, [modelField]: model, show_thoughts: false, reasoning_effort: 'high',
    } });
    const sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
    const session = await prepareProviderSession(sourceRequest, { source, apiurl: base, key: secret, stream: false });
    const providerRequest = buildProviderRequest(session, [{ role: 'user', content: 'Question' }]);
    if (explicit) providerRequest.include_reasoning = true;
    let body;
    route = (req, res) => {
        body = req.body;
        res.json({ choices: [{ index: 0, message: { content: 'Reasoned reply' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    };
    await expect(runSessionChatCompletion(sourceRequest, providerRequest, record, session)).resolves.toMatchObject({ text: 'Reasoned reply' });
    if (source === 'deepseek') expect(body.thinking).toEqual({ type: expected ? 'enabled' : 'disabled' });
    else expect(body.reasoning.exclude).toBe(!expected);
    expect(calls).toBe(1);
});

test.each([
    ['azure_openai', 'azure_openai_model', 'o3', true],
    ['openrouter', 'openrouter_model', 'openai/o3', true],
    ['azure_openai', 'azure_openai_model', 'gpt-5.4', true],
    ['openrouter', 'openrouter_model', 'openai/gpt-5.4', true],
    ['azure_openai', 'azure_openai_model', 'gpt-4', false],
    ['openrouter', 'openrouter_model', 'o3', false],
    ['custom', 'custom_model', 'o3', false],
])('applies only the active source model controls to %s/%s', (source, modelField, model, normalized) => {
    const request = buildProviderRequest({ settings: {
        main_api: 'openai', power_user: { request_token_probabilities: true }, oai_settings: {
            chat_completion_source: source, [modelField]: model, openai_max_tokens: 37,
            temp_openai: 0.6, top_p_openai: 0.8, freq_pen_openai: 0.2, pres_pen_openai: 0.3,
        },
    } }, [{ role: 'user', content: 'Question' }], { stop: ['END'] });
    expect(request.model).toBe(model);
    if (normalized) {
        expect(request.max_completion_tokens).toBe(37);
        expect(request).not.toHaveProperty('max_tokens');
        expect(request).not.toHaveProperty('logprobs');
        expect(request).not.toHaveProperty('stop');
        if (/(?:^|\/)(o1|o3|o4)/.test(model)) {
            for (const field of ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty']) expect(request).not.toHaveProperty(field);
        } else {
            expect(request).not.toHaveProperty('frequency_penalty');
            expect(request).not.toHaveProperty('presence_penalty');
        }
    } else {
        expect(request.max_tokens).toBe(37);
        expect(request).not.toHaveProperty('max_completion_tokens');
        expect(request.logprobs).toBe(5);
        expect(request.stop).toEqual(['END']);
    }
});

test.each([
    ['claude', 'claude-3-7-sonnet', ['A', 'B', 'C', 'D', 'E'], ['A', 'B', 'C', 'D', 'E']],
    ['makersuite', 'gemini-2.5-flash', ['A', 'B', 'C', 'D', 'E'], ['A', 'B', 'C', 'D', 'E']],
    ['makersuite', 'gemini-2.5-flash', ['A', 'X'.repeat(17), 'B', 'C', 'D'], ['A', 'B', 'C', 'D']],
    ['makersuite', 'gemini-2.5-flash', ['', 'A', 'B', 'C', 'D', 'E'], ['A', 'B', 'C', 'D']],
    ['makersuite', 'gemini-2.5-flash', [''], undefined],
    ['custom', 'model', ['A', 'B', 'C', 'D', 'E'], ['A', 'B', 'C', 'D']],
    ['openai', 'o3', ['END'], undefined],
])('applies source stop limits to %s/%s', (source, model, stoppingStrings, expected) => {
    const modelField = { claude: 'claude_model', makersuite: 'google_model', custom: 'custom_model', openai: 'openai_model' }[source];
    const request = buildProviderRequest({ settings: {
        main_api: 'openai', oai_settings: { chat_completion_source: source, [modelField]: model },
    } }, [{ role: 'user', content: 'Question' }], { stop: stoppingStrings });
    if (expected === undefined) expect(request).not.toHaveProperty('stop');
    else expect(request.stop).toEqual(expected);
});

test.each([
    ['custom', 2, true, 2, 'test'], ['openai', 3, true, 3, 'test'], ['custom', 2, false, undefined, 'test'],
    ['custom', 1, true, undefined, 'test'], ['custom', undefined, true, undefined, 'test'],
    ['openai', 2, true, undefined, 'o1'], ['openai', 2, true, undefined, 'o1-mini'],
    ['openai', 2, true, undefined, 'o1-2024-12-17'], ['openai', 2, true, 2, 'o3'],
    ['azure_openai', 2, true, undefined, 'o1'], ['azure_openai', 2, true, undefined, 'o1-mini'],
    ['azure_openai', 2, true, undefined, 'o1-2024-12-17'], ['azure_openai', 2, true, 2, 'o3'],
    ['custom', 2, true, 2, 'o1'], ['openai', 2, true, undefined, 'test', 'o1'],
    ['openai', 2, true, undefined, 'o1', 'test'],
    ['xai', 2, true, 2, 'test'], ['azure_openai', 2, true, 2, 'test'],
    ['openrouter', 2, true, undefined, 'test'], ['deepseek', 2, true, undefined, 'test'],
    ['perplexity', 2, true, undefined, 'test'],
])('captures active reply count with source/model rules (%#: %s, n=%s, enabled=%s, expected=%s, model=%s)', async (source, n, enabled, expected, model, perCallModel = undefined) => {
    writeSettings({ root }, { main_api: 'openai', oai_settings: {
        chat_completion_source: source, custom_model: model, openai_model: model, [PROVIDER_PROFILES[source].modelField]: model,
        custom_url: base, azure_deployment_name: 'choice-count', n,
    } });
    const sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
    const session = await prepareProviderSession(sourceRequest, { source, apiurl: base, useActiveReplyCount: enabled,
        ...(perCallModel === undefined ? {} : { parameters: { model: perCallModel } }),
    });
    const changed = readSettings({ root });
    changed.oai_settings.n = 7;
    writeSettings({ root }, changed);
    let body;
    let observed;
    registerProviderSettingsReady(record, async settings => { observed = settings; });
    route = (req, res) => {
        body = req.body;
        if (body.stream) res.type('text/event-stream').end(token('Primary') + 'data: [DONE]\n\n');
        else res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Primary' } }] });
    };
    await expect(runSessionChatCompletion(sourceRequest, buildProviderRequest(session, []), record, session)).resolves.toMatchObject({ text: 'Primary' });
    if (source === 'azure_openai') expect(body).not.toHaveProperty('model');
    else expect(body.model).toBe(perCallModel ?? model);
    expect(body.stream).toBe(!(['openai', 'azure_openai'].includes(source) && (['o1', 'o1-2024-12-17'].includes(model) || ['o1', 'o1-2024-12-17'].includes(perCallModel))));
    if (expected === undefined) expect(body).not.toHaveProperty('n');
    else expect(body.n).toBe(expected);
    if (!['openai', 'azure_openai', 'custom', 'xai'].includes(source)) expect(observed).not.toHaveProperty('n');
    if (source === 'azure_openai' && expected === undefined) expect(observed).not.toHaveProperty('n');
    const reasoningModel = ['openai', 'azure_openai'].includes(source) && /^(o1|o3|o4)/.test(model);
    expect(body[reasoningModel ? 'max_completion_tokens' : 'max_tokens']).toBe(300);
    expect(body).not.toHaveProperty(reasoningModel ? 'max_tokens' : 'max_completion_tokens');
    if (reasoningModel) expect(body).not.toHaveProperty('temperature');
    else expect(body.temperature).toBe(1);
    expect(readSettings({ root })).toEqual(changed);
    expect(calls).toBe(1);
});

test.each([
    ['openai', 'gpt-4', true, true], ['openai', 'gpt-4', false, false], ['openai', 'gpt-4', undefined, false],
    ['openai', 'gpt-4.5-preview', true, false], ['openai', 'gpt-4-vision-preview', true, false],
    ['openai', 'o1', true, false], ['openai', 'o3', true, false], ['openai', 'o4-mini', true, false],
    ['openai', 'gpt-5.4', true, false], ['openai', 'gpt-5-chat-latest', true, false], ['openai', 'gpt-6-astra', true, false],
    ['custom', 'gpt-4.5-preview', true, true], ['custom', 'gpt-4-vision-preview', true, true],
    ['custom', 'o1', true, true], ['custom', 'gpt-5', true, true], ['custom', 'local-model', false, false],
])('requests token probabilities with captured source/model rules: %s/%s/%s', async (source, model, enabled, expected) => {
    writeSettings({ root }, { main_api: 'openai', power_user: { request_token_probabilities: enabled }, oai_settings: { chat_completion_source: source, openai_model: model, custom_model: model, custom_url: base } });
    const sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
    const session = await prepareProviderSession(sourceRequest, { source, apiurl: base, stream: false });
    const changed = readSettings({ root }); changed.power_user.request_token_probabilities = !enabled; writeSettings({ root }, changed);
    let body;
    route = (req, res) => { body = req.body; res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Probability reply' }, logprobs: { content: [{ token: 'Probability', logprob: -0.2 }] } }] }); };
    await expect(runSessionCompletion(sourceRequest, buildProviderRequest(session, [{ role: 'user', content: 'Question' }]), record, session)).resolves.toMatchObject({ text: 'Probability reply' });
    if (expected) expect(body).toMatchObject({ logprobs: true, top_logprobs: 5 });
    else { expect(body).not.toHaveProperty('logprobs'); expect(body).not.toHaveProperty('top_logprobs'); }
    expect(readSettings({ root })).toEqual(changed); expect(calls).toBe(1);
});

test.each([
    ['default', undefined, undefined, undefined, { logprobs: true, top_logprobs: 5 }],
    ['include', 'logprobs: false\ntop_logprobs: 2', undefined, undefined, { logprobs: false, top_logprobs: 2 }],
    ['exclude', undefined, '[logprobs, top_logprobs]', undefined, {}],
    ['settings-ready', 'top_logprobs: 2', undefined, { logprobs: true, top_logprobs: 3 }, { logprobs: true, top_logprobs: 2 }],
])('applies token probabilities %s override ordering without changing saved settings', async (_mode, include, exclude, patch, expected) => {
    writeSettings({ root }, { main_api: 'openai', power_user: { request_token_probabilities: true }, oai_settings: { chat_completion_source: 'custom', custom_model: 'local-model', custom_url: base, custom_include_body: include, custom_exclude_body: exclude } });
    const sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
    const session = await prepareProviderSession(sourceRequest, { stream: false });
    const saved = readSettings({ root });
    const release = patch ? registerProviderSettingsReady(record, async settings => { expect(settings.top_logprobs).toBe(5); Object.assign(settings, patch); }) : () => {};
    let body;
    route = (req, res) => { body = req.body; res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Override reply' } }] }); };
    try { await runSessionCompletion(sourceRequest, buildProviderRequest(session, []), record, session); } finally { release(); }
    expect(Object.fromEntries(Object.entries(body).filter(([key]) => ['logprobs', 'top_logprobs'].includes(key)))).toEqual(expected);
    expect(readSettings({ root })).toEqual(saved); expect(calls).toBe(1);
});

test.each([{ logprobs: 5 }, { top_logprobs: -1 }, { top_logprobs: 21 }, { top_logprobs: 1.5 }])('rejects invalid token probabilities callback %# before dispatch', async patch => {
    const release = registerProviderSettingsReady(record, async settings => Object.assign(settings, patch));
    try { await expect(request()).rejects.toMatchObject({ code: 'validation' }); } finally { release(); }
    expect(calls).toBe(0);
});

describe('captured active streaming', () => {
    test.each([undefined, true, false, null, 0, ''].flatMap(saved => [undefined, false, true].map(explicit => [saved, explicit])))('uses saved=%s and explicit=%s once without saving either conversion', async (saved, explicit) => {
        writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_model: 'local-model', custom_url: base, stream_openai: saved } });
        const sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: {} };
        const session = await prepareProviderSession(sourceRequest, explicit === undefined ? {} : { stream: explicit });
        const expected = explicit ?? (saved === undefined || Boolean(saved));
        const changed = readSettings({ root }); changed.oai_settings.stream_openai = !expected; writeSettings({ root }, changed);
        let body, seen = 0;
        const release = registerProviderSettingsReady(record, async settings => { seen++; expect(settings.stream).toBe(expected); });
        route = (req, res) => {
            body = req.body;
            if (body.stream) res.type('text/event-stream').end(token('Captured streaming reply') + 'data: [DONE]\n\n');
            else res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Captured streaming reply' } }] });
        };
        try { await expect(runSessionCompletion(sourceRequest, buildProviderRequest(session, [{ role: 'user', content: 'Question' }]), record, session)).resolves.toMatchObject({ text: 'Captured streaming reply' }); }
        finally { release(); }
        expect(body.stream).toBe(expected); expect(seen).toBe(1); expect(calls).toBe(1);
        expect(readSettings({ root })).toEqual(changed);
    });
});

describe('retained one-shot responses', () => {
    let sourceRequest, session;
    beforeEach(async () => {
        writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_model: 'test', custom_url: base } });
        sourceRequest = { user: { directories: { root }, profile: { handle: 'owner' } }, headers: { authorization: capability } };
        session = await prepareProviderSession(sourceRequest, { stream: false, retainResponse: true });
    });
    const complete = () => runSessionCompletion(sourceRequest, { chat_completion_source: 'custom', model: 'test', messages: [] }, record, session);

    test('returns the actual envelope with opaque fields after normalized completion validation', async () => {
        const envelope = {
            id: 'chatcmpl-real-provider-id', object: 'chat.completion', created: 1730000000, model: 'actual-provider-model',
            vendor: { opaque: [null, true, { trace: 'preserved' }] },
            choices: [
                { index: 1, finish_reason: 'length', logprobs: { content: [] }, vendor_choice: 19, message: { role: 'assistant', content: 'Alternate', refusal: null } },
                { index: 0, finish_reason: 'stop', logprobs: null, vendor_choice: { preserved: true }, message: { role: 'assistant', content: 'Actual answer', reasoning_content: 'Actual reasoning', vendor_message: ['opaque'] } },
            ],
            usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7, completion_tokens_details: { reasoning_tokens: 2 }, vendor_usage: { region: 'local' } },
        };
        let body;
        route = (req, res) => { body = req.body; res.json(envelope); };
        const result = await complete();
        expect(result.response).toEqual(envelope);
        expect(result).toMatchObject({ text: 'Actual answer', reasoning: 'Actual reasoning', usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7, completion_tokens_details: { reasoning_tokens: 2 } } });
        expect(JSON.stringify(result.usage)).not.toContain('local');
        expect(body.stream).toBe(false);
        expect(body).not.toHaveProperty('retainResponse');
        expect(snapshot(record)).not.toHaveProperty('response');
        expect(calls).toBe(1);
    });

    test.each([undefined, false])('does not expose envelopes without the private opt-in (%s)', async retainResponse => {
        session = await prepareProviderSession(sourceRequest, { stream: false, ...(retainResponse === undefined ? {} : { retainResponse }) });
        route = (_req, res) => res.json({ id: 'private-envelope', choices: [{ message: { content: 'Normalized' }, finish_reason: 'stop' }] });
        const result = await runSessionCompletion(sourceRequest, { chat_completion_source: 'custom', model: 'test', messages: [], retainResponse: true }, record, session);
        expect(result).toEqual({ text: 'Normalized', reasoning: '', usage: null });
        expect(calls).toBe(1);
    });

    test('snapshots opt-in and credentials without serializing private connection options', async () => {
        const options = { stream: false, retainResponse: true };
        const preparation = prepareProviderSession(sourceRequest, options);
        options.retainResponse = false;
        session = await preparation;
        writeSecret({ root }, SECRET_KEYS.CUSTOM, 'replacement-key');
        writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_url: 'https://changed.invalid/v1' } });
        let authorization;
        route = (req, res) => { authorization = req.headers.authorization; res.json({ id: 'captured', choices: [{ message: { content: secret }, finish_reason: 'stop' }] }); };
        const result = await complete();
        expect(result.response).toMatchObject({ id: 'captured', choices: [{ message: { content: '[redacted]' } }] });
        expect(authorization).toBe(`Bearer ${secret}`);
        expect(JSON.stringify(session)).not.toContain(secret);
        expect(JSON.stringify(session)).not.toContain('retainResponse');
        expect(calls).toBe(1);
    });

    test('redacts credential fields and known values recursively, including keys and escaped strings', async () => {
        const headerKey = 'private-header-value';
        const bodyKey = 'private-body-value';
        const quotedKey = 'quoted"key\\private';
        writeSecret({ root }, SECRET_KEYS.CUSTOM, quotedKey);
        session = await prepareProviderSession(sourceRequest, {
            source: 'custom', stream: false, retainResponse: true,
            custom_include_headers: { 'X-Api-Key': headerKey, Cookie: 'session=private-cookie-value' },
            custom_include_body: { vendor: { password: bodyKey } },
        });
        const responseSecret = 'response-only-credential';
        const opaque = { echoed: [quotedKey, capability, headerKey, bodyKey, 'session=private-cookie-value', responseSecret], [quotedKey]: 'opaque value', json: JSON.stringify({ value: quotedKey }) };
        route = (_req, res) => res.json({
            id: 'safe-id', model: 'safe-model',
            headers: { 'Set-Cookie': 'private-response-cookie', 'X-Auth-Token': responseSecret, 'X-Trace': 'safe-trace' },
            credential: { api_key: 'response-api-key', nested: [{ password: 'response-password', authorization: { bearer: 'response-bearer' } }] },
            opaque,
            choices: [{ finish_reason: 'stop', message: { content: 'Safe answer', private: { refresh_token: 'response-refresh-token' } }, extra: { token: 'response-token' } }],
            usage: { total_tokens: 2, vendor: { secret: 'usage-secret' } },
        });
        const result = await complete();
        expect(result.response).toMatchObject({ id: 'safe-id', model: 'safe-model', headers: { 'Set-Cookie': '[redacted]', 'X-Auth-Token': '[redacted]', 'X-Trace': 'safe-trace' }, opaque: { echoed: Array(6).fill('[redacted]'), '[redacted]': 'opaque value', json: '{"value":"[redacted]"}' }, usage: { total_tokens: 2, vendor: { secret: '[redacted]' } } });
        const encoded = JSON.stringify(result.response);
        for (const value of [quotedKey, capability, headerKey, bodyKey, responseSecret, 'private-cookie-value', 'private-response-cookie', 'response-api-key', 'response-password', 'response-bearer', 'response-refresh-token', 'response-token', 'usage-secret']) expect(encoded).not.toContain(value);
        expect(result.text).toBe('Safe answer');
        expect(JSON.stringify(session)).not.toContain(headerKey);
        expect(JSON.stringify(snapshot(record))).not.toContain(bodyKey);
        expect(calls).toBe(1);
    });

    test.each([false, true])('conditional one-shot retention preserves streaming=%s without reconstructing envelopes or leaking credentials', async streaming => {
        session = await prepareProviderSession(sourceRequest, { stream: streaming, retainResponse: 'one-shot' });
        const envelope = { id: 'actual-nonstream-envelope', choices: [{ index: 0, message: { role: 'assistant', content: `Safe ${secret}` }, finish_reason: 'stop' }] };
        let body;
        route = (req, res) => {
            body = req.body;
            if (streaming) res.type('text/event-stream').end(token(`Safe ${secret}`) + 'data: [DONE]\n\n');
            else res.json(envelope);
        };
        const result = await complete();
        expect(result.text).toBe('Safe [redacted]');
        if (streaming) expect(result).not.toHaveProperty('response');
        else expect(result.response).toEqual({ ...envelope, choices: [{ ...envelope.choices[0], message: { role: 'assistant', content: 'Safe [redacted]' } }] });
        expect(body.stream).toBe(streaming); expect(body).not.toHaveProperty('retainResponse');
        expect(snapshot(record)).not.toHaveProperty('response'); expect(calls).toBe(1);
    });

    test.each(['stream', 'true', null, 1, {}])('rejects invalid envelope retention mode %j before dispatch', async retainResponse => {
        await expect(prepareProviderSession(sourceRequest, { retainResponse })).rejects.toMatchObject({ code: 'validation' });
        expect(calls).toBe(0);
    });

    test('rejects an actual SSE response without decoding or replaying it', async () => {
        route = (_req, res) => res.type('text/event-stream').end(token('Not an envelope') + 'data: [DONE]\n\n');
        await expect(complete()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(record.text).toBe('');
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });

    test.each([
        ['invalid JSON', '{"choices":'],
        ['missing terminal marker', { choices: [{ message: { content: 'Partial' }, finish_reason: null }] }],
        ['missing primary choice', { choices: [{ index: 1, message: { content: 'Alternate' }, finish_reason: 'stop' }] }],
        ['unknown terminal reason', { choices: [{ message: { content: 'Partial' }, finish_reason: 'unexpected' }] }],
        ['malformed tools', { choices: [{ message: { tool_calls: [{ id: 'call', function: { name: 'lookup', arguments: '{' } }] }, finish_reason: 'tool_calls' }] }],
        ['unfinished tools', { choices: [{ message: { tool_calls: [{ id: 'call', function: { name: 'lookup', arguments: '{}' } }] }, finish_reason: 'stop' }] }],
    ])('rejects %s before returning an envelope', async (_label, payload) => {
        route = (_req, res) => typeof payload === 'string' ? res.type('application/json').end(payload) : res.json(payload);
        await expect(complete()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });

    test('returns the original authorized tool envelope without decoder-injected fields', async () => {
        session = await prepareProviderSession(sourceRequest, { stream: false, retainResponse: true, scriptTools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] });
        const envelope = { id: 'real-tool-envelope', choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'call', type: 'function', signature: 'original-signature', vendor: true, function: { name: 'lookup', arguments: '{}', vendor: 'opaque' } }] } }] };
        route = (_req, res) => res.json(envelope);
        const result = await complete();
        expect(result.response).toEqual(envelope);
        expect(result.toolCalls).toEqual([{ id: 'call', type: 'function', thought_signature: 'original-signature', function: { name: 'lookup', arguments: '{}' } }]);
        expect(calls).toBe(1);
    });

    test('does not bypass unsupported tool authorization to return the envelope', async () => {
        route = (_req, res) => res.json({ choices: [{ message: { tool_calls: [{ id: 'call', function: { name: 'lookup', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
        await expect(complete()).rejects.toMatchObject({ code: 'unsupported', retryable: false });
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });

    test('bounds the complete envelope even when oversized data is opaque to the decoder', async () => {
        route = (_req, res) => res.json({ opaque: 'x'.repeat(8_388_608), choices: [{ message: { content: 'Small answer' }, finish_reason: 'stop' }] });
        await expect(complete()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(record.text).toBe('');
        expect(calls).toBe(1);
    });

    test('keeps an interrupted one-shot response unknown and never replays it', async () => {
        route = (_req, res) => { res.type('application/json').write('{"choices":['); setImmediate(() => res.destroy()); };
        await expect(complete()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(record.text).toBe('');
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });

    test('cancels an in-flight one-shot body without returning an envelope or replaying', async () => {
        let entered;
        const started = new Promise(resolve => { entered = resolve; });
        route = (_req, res) => { res.type('application/json').write('{"choices":['); entered(); };
        const outcome = expect(complete()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        await started;
        cancel(record);
        await outcome;
        expect(record.cancelRequested).toBe(true);
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });

    test('does not dispatch or fabricate a response after accepted cancellation', async () => {
        cancel(record);
        const result = await complete();
        expect(result).not.toHaveProperty('response');
        expect(record.providerDispatched).toBe(false);
        expect(calls).toBe(0);
    });

    test('does not return a retained envelope when a normalized token callback cancels', async () => {
        record.workerActive = true;
        record.subscribers.add({ writableEnded: false, write() { cancel(record); return true; }, end() { this.writableEnded = true; } });
        route = (_req, res) => res.json({ id: 'must-not-escape', choices: [{ message: { content: 'Cancellation point' }, finish_reason: 'stop' }] });
        const result = await complete();
        expect(record.cancelRequested).toBe(true);
        expect(result).not.toHaveProperty('response');
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });
});

describe('retained ordinary completion choices', () => {
    let sourceRequest;
    const frame = choices => `data: ${JSON.stringify({ choices })}\n\n`;
    const choice = (index, content = '', finish_reason = null, reasoning = '') => ({ index, delta: { content, reasoning_content: reasoning }, finish_reason });
    const complete = async (options = {}) => {
        const session = await prepareProviderSession(sourceRequest, { retainChoices: true, ...options });
        return runSessionCompletion(sourceRequest, { chat_completion_source: 'custom', model: 'test', messages: [], retainChoices: true }, record, session);
    };
    beforeEach(() => {
        writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_model: 'test', custom_url: base, n: 3 } });
        sourceRequest = { user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: { authorization: capability } };
    });

    test('keeps interleaved and out-of-order SSE alternatives independent of the primary and usage', async () => {
        route = (_req, res) => res.type('text/event-stream').end(
            frame([choice(2, 'Two', null, 'Second thought'), choice(0, 'Main', 'stop', 'Main thought')])
            + frame([choice(1, 'One', null, 'First thought')])
            + frame([choice(2, ' after', 'length'), choice(1, ' after', 'content_filter')])
            + 'data: {"choices":[],"usage":{"completion_tokens":9}}\n\ndata: [DONE]\n\n',
        );
        await expect(complete()).resolves.toMatchObject({ text: 'Main', reasoning: 'Main thought', additionalTexts: ['One after', 'Two after'], usage: { completion_tokens: 9 } });
        expect(record.text).toBe('Main');
        expect(record.reasoning).toBe('Main thought');
        expect(record.snapshot.sourceOrdinaryChoices).toEqual([
            { index: 1, text: 'One after', reasoning: 'First thought', finishReason: 'content_filter' },
            { index: 2, text: 'Two after', reasoning: 'Second thought', finishReason: 'length' },
        ]);
        expect(calls).toBe(1);
    });

    test('orders one-shot alternatives by index without importing their reasoning signatures', async () => {
        const rows = [
            { index: 2, finish_reason: 'length', message: { content: 'Two', reasoning_content: secret, reasoning_signature: 'alternate-signature' } },
            { index: 0, finish_reason: 'stop', message: { content: 'Main', reasoning: 'Primary thought', reasoning_signature: 'primary-signature' } },
            { index: 1, finish_reason: 'content_filter', message: { content: ['One', { type: 'text', text: ' multimodal' }] } },
        ];
        route = (_req, res) => res.json({ choices: rows });
        await expect(complete({ stream: false })).resolves.toMatchObject({ text: 'Main', reasoning: 'Primary thought', reasoningSignature: 'primary-signature', additionalTexts: ['One multimodal', 'Two'] });
        expect(record.snapshot.sourceOrdinaryChoices[1].reasoning).toBe('[redacted]');
        expect(record.reasoningSignature).toBe('primary-signature');
        expect(calls).toBe(1);
    });

    test('captures the private opt-in without exposing it to settings, the session, or the wire', async () => {
        const options = { retainChoices: true, useActiveReplyCount: true };
        const pending = prepareProviderSession(sourceRequest, options);
        options.retainChoices = false;
        const session = await pending;
        registerProviderSettingsReady(record, async settings => { expect(settings).not.toHaveProperty('retainChoices'); });
        route = (req, res) => {
            expect(req.body.n).toBe(3);
            expect(req.body).not.toHaveProperty('retainChoices');
            res.type('text/event-stream').end(frame([choice(1, 'Alternate', 'stop'), choice(0, 'Main', 'stop')]));
        };
        await expect(runSessionCompletion(sourceRequest, buildProviderRequest(session, []), record, session)).resolves.toMatchObject({ additionalTexts: ['Alternate'] });
        expect(JSON.stringify(session)).not.toContain('retainChoices');
        expect(calls).toBe(1);
    });

    test('redacts split alternate text and reasoning independently before synchronous snapshots and recovery', () => {
        clearGenerations();
        record = createGeneration({ handle: 'provider-test', clientRequestId: 'alternate-recovery', characterId: 'a', chatId: 'c', type: 'normal', directories: { root } }).record;
        const decoder = new ProviderSseDecoder(record, [secret, capability], 'custom', true);
        const firstSecret = secret.slice(0, 15), lastSecret = secret.slice(15);
        const firstCapability = capability.slice(0, 14), lastCapability = capability.slice(14);
        decoder.push(frame([choice(1, `One ${firstSecret}`, null, firstCapability), choice(2, firstCapability, null, firstSecret)]));
        expect(record.snapshot.sourceOrdinaryChoices).toEqual([
            { index: 1, text: 'One ', reasoning: '', finishReason: null },
            { index: 2, text: '', reasoning: '', finishReason: null },
        ]);
        expect(record.dirty).toBe(true);
        persistGeneration({ root }, record);
        decoder.push(frame([choice(2, lastCapability, 'length', lastSecret)]));
        decoder.push(frame([choice(0, 'Main', 'stop'), choice(1, lastSecret, 'stop', lastCapability)]));
        expect(decoder.retainedTexts()).toEqual(['One [redacted]', '[redacted]']);
        expect(record.snapshot.sourceOrdinaryChoices.map(item => item.reasoning)).toEqual(['[redacted]', '[redacted]']);
        persistGeneration({ root }, record);
        const id = record.requestId;
        clearGenerations();
        const restored = snapshot(getGeneration(id, 'provider-test', { root }));
        expect(restored.snapshot.sourceOrdinaryChoices).toEqual(record.snapshot.sourceOrdinaryChoices);
        for (const value of [secret, capability, firstSecret, firstCapability]) expect(JSON.stringify(restored)).not.toContain(value);
    });

    test('flushes pending alternate suffixes at each terminal reason or the global marker', () => {
        const decoder = new ProviderSseDecoder(record, [secret], 'custom', true);
        decoder.push(frame([choice(0, 'Main', 'stop'), choice(1, 'private'), choice(2, 'private')]));
        expect(record.snapshot.sourceOrdinaryChoices.map(item => item.text)).toEqual(['', '']);
        decoder.push(frame([choice(1, '', 'stop')]));
        expect(record.snapshot.sourceOrdinaryChoices.map(item => item.text)).toEqual(['private', '']);
        decoder.push('data: [DONE]\n\n');
        expect(decoder.retainedTexts()).toEqual(['private', 'private']);
    });

    test.each([0, 1])('rejects EOF while observed choice %s is incomplete even if the other choice finished', async incomplete => {
        route = (_req, res) => res.type('text/event-stream').end(frame([choice(0, 'Main', incomplete === 0 ? null : 'stop'), choice(1, 'Alternate', incomplete === 1 ? null : 'length')]));
        await expect(complete()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });

    test.each([0, 1].flatMap(index => [false, 0, '', 'unexpected', {}, []].map(reason => [index, reason])))('rejects malformed or unknown choice %s finish reason %j', async (index, reason) => {
        route = (_req, res) => res.type('text/event-stream').end(frame([choice(0, 'Main'), choice(1, 'Alternate')]) + frame([choice(index, '', reason)]) + 'data: [DONE]\n\n');
        await expect(complete()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });

    test.each([0, 1].flatMap(index => ['conflicting', 'repeated', 'text', 'reasoning', 'signature', 'after-done'].map(mode => [index, mode])))('rejects choice %s %s output or finish markers after terminal completion', async (index, mode) => {
        const late = mode === 'conflicting' ? choice(index, '', 'length') : mode === 'repeated' ? choice(index, '', 'stop')
            : mode === 'reasoning' ? choice(index, '', null, 'Late thought') : mode === 'signature' ? { index, delta: { reasoning_signature: 'late' } } : choice(index, 'Late text');
        route = (_req, res) => res.type('text/event-stream').end(frame([choice(0, 'Main', 'stop'), choice(1, 'Alternate', 'stop')]) + (mode === 'after-done' ? 'data: [DONE]\n\n' : '') + frame([late]));
        await expect(complete()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(record.text).toBe('Main');
        expect(record.snapshot.sourceOrdinaryChoices[0].text).toBe('Alternate');
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });

    test.each([true, false])('admits all 128 contiguous choices without reordering the primary (stream=%s)', async stream => {
        const choices = Array.from({ length: 128 }, (_, index) => choice(index, `Choice ${index}`, 'stop')).reverse();
        route = (_req, res) => stream ? res.type('text/event-stream').end(frame(choices)) : res.json({ choices: choices.map(({ delta, ...item }) => ({ ...item, message: delta })) });
        await expect(complete({ stream })).resolves.toMatchObject({ text: 'Choice 0', additionalTexts: Array.from({ length: 127 }, (_, index) => `Choice ${index + 1}`) });
        expect(calls).toBe(1);
    });

    test.each([true, false])('accepts a sole unindexed primary without creating alternate snapshots (stream=%s)', async stream => {
        route = (_req, res) => stream ? res.type('text/event-stream').end(frame([choice(undefined, 'Main')]) + frame([choice(undefined, '', 'stop')]))
            : res.json({ choices: [{ message: { content: 'Main' }, finish_reason: 'stop' }] });
        await expect(complete({ stream })).resolves.toMatchObject({ text: 'Main', additionalTexts: [] });
        expect(record.snapshot).toBeUndefined();
        expect(calls).toBe(1);
    });

    test('accepts a sole unindexed primary terminal after indexed primary output', async () => {
        route = (_req, res) => res.type('text/event-stream').end(frame([choice(0, 'Main')]) + frame([choice(undefined, '', 'stop')]));
        await expect(complete()).resolves.toMatchObject({ text: 'Main', additionalTexts: [] });
        expect(record.snapshot).toBeUndefined();
        expect(calls).toBe(1);
    });

    test('accepts explicitly indexed alternatives after an unindexed primary', async () => {
        route = (_req, res) => res.type('text/event-stream').end(frame([choice(undefined, 'Main', 'stop')]) + frame([choice(1, 'Alternate', 'stop')]));
        await expect(complete()).resolves.toMatchObject({ text: 'Main', additionalTexts: ['Alternate'] });
        expect(calls).toBe(1);
    });

    test.each([0, 1])('rejects an unindexed terminal after observing alternate %s', async primaryFirst => {
        const observed = primaryFirst ? [choice(0, 'Main'), choice(1, 'Alternate')] : [choice(1, 'Alternate')];
        route = (_req, res) => res.type('text/event-stream').end(frame(observed) + frame([choice(undefined, '', 'stop')]) + 'data: [DONE]\n\n');
        await expect(complete()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });

    test.each([true, false].flatMap(stream => [[0, 128], [0, -1], [0, 1.5], [0, '1'], [0, null], [null], [0, undefined], [undefined, 1], [undefined, undefined], [0, 0], [0, 2], [1], []].map(indices => [stream, indices])))('rejects invalid, duplicate, missing, or noncontiguous indices (stream=%s indices=%j)', async (stream, indices) => {
        const choices = indices.map(index => choice(index, 'Partial', 'stop'));
        route = (_req, res) => stream ? res.type('text/event-stream').end(frame(choices) + 'data: [DONE]\n\n') : res.json({ choices: choices.map(({ delta, ...item }) => ({ ...item, message: delta })) });
        await expect(complete({ stream })).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });

    test('rejects excessive choice arrays and an aggregate UTF-8 output overflow', () => {
        const excessive = new ProviderSseDecoder(record, [], 'custom', true);
        expect(() => excessive.acceptPacket({ choices: Array.from({ length: 129 }, (_, index) => choice(index, 'x', 'stop')) })).toThrow(expect.objectContaining({ code: 'unknown' }));
        const decoder = new ProviderSseDecoder(record, [], 'custom', true);
        decoder.acceptPacket({ choices: [choice(0, 'x'.repeat(4_194_304)), choice(1, 'é'.repeat(2_097_152))] });
        expect(() => decoder.acceptPacket({ choices: [choice(1, 'x', 'stop')] })).toThrow(expect.objectContaining({ code: 'unknown' }));
        expect(record.committed).toBe(false);
    });

    test.each(['active', 'parameters', 'yaml'])('rejects an admitted n above 128 before dispatch (%s)', async mode => {
        if (mode === 'active') {
            const saved = readSettings({ root }); saved.oai_settings.n = 129; writeSettings({ root }, saved);
            await expect(complete({ useActiveReplyCount: true })).rejects.toMatchObject({ code: 'validation' });
        } else await expect(complete(mode === 'parameters' ? { parameters: { n: 129 } } : { source: 'custom', custom_include_body: { n: 129 } })).rejects.toMatchObject({ code: 'validation' });
        expect(calls).toBe(0);
    });

    test.each([true, false].flatMap(stream => ['tool_calls', 'function_call'].map(kind => [stream, kind])))('retains redacted unsupported alternate proposals without canonical tools (stream=%s kind=%s)', async (stream, kind) => {
        const proposal = { name: 'unavailable', arguments: JSON.stringify({ value: secret, echoed: capability, password: 'alternate-password' }) };
        const delta = { content: 'Observed alternative', reasoning_content: `Thought ${secret}`, [kind]: kind === 'tool_calls' ? [{ index: 0, id: 'alternate-call', function: proposal }] : proposal };
        const alternate = { index: 1, delta, finish_reason: kind };
        route = (_req, res) => stream ? res.type('text/event-stream').end(frame([choice(0, 'Main', 'stop'), alternate]) + 'data: [DONE]\n\n')
            : res.json({ choices: [{ index: 0, message: { content: 'Main' }, finish_reason: 'stop' }, { index: 1, message: delta, finish_reason: kind }] });
        await expect(complete({ stream })).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(record.snapshot.sourceOrdinaryChoices[0]).toMatchObject({ index: 1, text: 'Observed alternative', reasoning: 'Thought [redacted]', finishReason: kind, proposal: expect.stringContaining('unavailable') });
        for (const value of [secret, capability, 'alternate-password']) expect(JSON.stringify(snapshot(record))).not.toContain(value);
        expect(snapshot(record).toolCalls).toEqual([]);
        expect(record.text).toBe('Main');
        expect(record.committed).toBe(false);
        expect(modelCalls).toBe(0);
        expect(calls).toBe(1);
    });

    test('bounds an alternate proposal and withholds a secret prefix from a rejected fragment', () => {
        const decoder = new ProviderSseDecoder(record, [secret], 'custom', true);
        const prefix = secret.slice(0, 15);
        expect(() => decoder.acceptPacket({ choices: [{ index: 1, delta: { function_call: { name: 'unavailable', arguments: `{"value":"${prefix}`, padding: 'é'.repeat(1_048_576) } } }] })).toThrow(expect.objectContaining({ code: 'unknown' }));
        const observed = record.snapshot.sourceOrdinaryChoices[0].proposal;
        expect(Buffer.byteLength(observed)).toBeLessThanOrEqual(1_048_576);
        expect(observed).not.toContain(prefix);
        expect(record.committed).toBe(false);
    });

    test.each([null, {}, 'choices', [{ index: 0, delta: { content: {} }, finish_reason: 'stop' }], [{ index: 1, delta: { reasoning_content: 7 }, finish_reason: 'stop' }], [{ index: 1, delta: { content: [{ text: false }] }, finish_reason: 'stop' }]].map(choices => [choices]))('rejects malformed retained choices or content %j after a primary finish', async choices => {
        route = (_req, res) => res.type('text/event-stream').end(frame([choice(0, 'Main', 'stop')]) + frame(choices) + 'data: [DONE]\n\n');
        await expect(complete()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });

    test.each([true, false])('does not mistake empty alternate tool arrays for tool proposals (stream=%s)', async stream => {
        const alternate = { index: 1, finish_reason: 'stop', message: { content: 'Alternate', tool_calls: [] } };
        route = (_req, res) => stream ? res.type('text/event-stream').end(frame([choice(0, 'Main', 'stop'), { ...alternate, delta: alternate.message }]))
            : res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Main' } }, alternate] });
        await expect(complete({ stream })).resolves.toMatchObject({ text: 'Main', additionalTexts: ['Alternate'] });
        expect(calls).toBe(1);
    });

    test.each([true, false].flatMap(stream => [undefined, false].map(retainChoices => [stream, retainChoices])))('keeps Helper-style opt-out alternative tool proposals ignored (stream=%s retain=%s)', async (stream, retainChoices) => {
        const alternate = { index: 129, finish_reason: 'tool_calls', message: { content: 'Ignored', tool_calls: [{ id: 'untrusted', function: { name: 'unavailable', arguments: '{}' } }] } };
        route = (_req, res) => stream ? res.type('text/event-stream').end(frame([choice(0, 'Main', 'stop'), { ...alternate, delta: alternate.message }]) + 'data: [DONE]\n\n')
            : res.json({ choices: [{ index: 0, finish_reason: 'stop', message: { content: 'Main' } }, alternate] });
        await expect(complete({ stream, retainChoices })).resolves.toEqual({ text: 'Main', reasoning: '', usage: null });
        expect(record.snapshot?.sourceOrdinaryChoices).toBeUndefined();
        expect(snapshot(record).toolCalls).toEqual([]);
        expect(modelCalls).toBe(0);
        expect(calls).toBe(1);
    });
});

describe('non-replaying bounded provider dispatch', () => {
    test('loads bounded model IDs through the saved custom credential', async () => {
        writeSettings({ root }, { oai_settings: { custom_url: base } });
        let authorization;
        modelRoute = (req, res) => {
            authorization = req.headers.authorization;
            res.json({ data: [{ id: 'model-a', name: 'Model A', owned_by: 'provider' }, { id: 'model-a' }, { id: 'model-b', context_length: 32000, max_output_tokens: 4096 }, { id: secret, name: `Exposed ${secret}` }, { name: 'invalid' }] });
        };
        const result = await listCustomModels({ directories: { root } });
        expect(result).toEqual({ models: [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'model-b', contextWindow: 32000, maxTokens: 4096 }, { id: '[redacted]', name: 'Exposed [redacted]' }] });
        expect(authorization).toBe(`Bearer ${secret}`);
        expect(JSON.stringify(result)).not.toContain(secret);
        expect(modelCalls).toBe(1);
    });
    test.each([false, true])('preserves complete model catalogs past 2000 rows with explicit connection %s', async explicit => {
        writeSettings({ root }, { oai_settings: { custom_url: base } });
        const ids = Array.from({ length: 2001 }, (_, index) => `model-${index}`);
        const data = ids.map(id => ({ id }));
        data.splice(1999, 0, null, {}, { id: ids[0] });
        data.at(-1).context_length = 32768;
        let authorization;
        modelRoute = (req, res) => { authorization = req.headers.authorization; res.json({ data }); };
        const result = await listCustomModels({ directories: { root } }, explicit ? { apiurl: base } : undefined);
        expect(result.models.map(model => model.id)).toEqual(ids);
        expect(result.models.at(-1)).toEqual({ id: 'model-2000', name: 'model-2000', contextWindow: 32768 });
        expect(authorization).toBe(explicit ? undefined : `Bearer ${secret}`);
        expect(modelCalls).toBe(1);
        expect(calls).toBe(0);
    });
    test.each([false, true])('rejects an oversized model catalog instead of publishing a partial list with explicit connection %s', async explicit => {
        writeSettings({ root }, { oai_settings: { custom_url: base } });
        modelRoute = (_req, res) => res.json({ data: [{ id: 'otherwise-valid-model' }], padding: 'x'.repeat(2_097_152) });
        await expect(listCustomModels({ directories: { root } }, explicit ? { apiurl: base } : undefined))
            .rejects.toMatchObject({ status: 502, code: 'provider', message: expect.stringContaining('oversized model list') });
        expect(modelCalls).toBe(1);
        expect(calls).toBe(0);
    });
    test.each([undefined, 'catalog-read-key'])('isolates an explicit model URL and optional key from saved credentials: %s', async key => {
        writeSettings({ root }, { oai_settings: { custom_url: base } });
        const saved = readSettings({ root });
        let authorization;
        modelRoute = (req, res) => {
            authorization = req.headers.authorization;
            res.json({ data: [{ name: ' named-model ' }, { id: ' id-model ' }, { id: 7 }] });
        };
        const options = { apiurl: new URL('/alternate', base).toString(), ...(key ? { key } : {}) };
        const session = { directories: { root } };
        const accepted = listCustomModels(session, options);
        options.apiurl = 'http://127.0.0.1:1/not-used';
        options.key = 'changed-after-capture';
        const result = await accepted;
        expect(result.models.map(model => model.id)).toEqual(['named-model', 'id-model', '7']);
        expect(authorization).toBe(key ? `Bearer ${key}` : undefined);
        expect(JSON.stringify(result)).not.toContain(secret);
        expect(JSON.stringify(session)).not.toContain(secret);
        expect(readSettings({ root })).toEqual(saved);
        expect(modelCalls).toBe(1);
        expect(calls).toBe(0);
    });
    test.each([undefined, 'catalog-read-key'])('does not follow redirects while fetching saved or explicit models: %s', async key => {
        writeSettings({ root }, { oai_settings: { custom_url: base } });
        modelRoute = (_req, res) => res.redirect(307, '/model-redirect');
        await expect(listCustomModels({ directories: { root } }, key ? { apiurl: base, key } : undefined)).rejects.toMatchObject({ code: 'provider' });
        expect(modelCalls).toBe(1);
        expect(forwarded).toBe(0);
    });
    test.each(['https://user:pass@example.test/v1', 'not-a-url', 'ftp://example.test', 'https://example.test?token=private', 'https://example.test#private', ''])('rejects invalid saved model list URLs before dispatch: %s', async custom_url => {
        writeSettings({ root }, { oai_settings: { custom_url } });
        await expect(listCustomModels({ directories: { root }, settings: { oai_settings: { custom_url: base } } })).rejects.toMatchObject({ code: 'validation' });
        expect(modelCalls).toBe(0);
    });
    test('requires a saved custom model endpoint rather than a stale session URL', async () => {
        writeSettings({ root }, { oai_settings: {} });
        await expect(listCustomModels({ directories: { root }, settings: { oai_settings: { custom_url: base } } })).rejects.toMatchObject({ code: 'validation' });
        expect(modelCalls).toBe(0);
    });
    test('model reads capture the latest saved URL and key together while pending reads retain their accepted pair', async () => {
        writeSettings({ root }, { oai_settings: { custom_url: base } });
        const session = { directories: { root }, settings: { oai_settings: { custom_url: 'https://stale.invalid/v1' } } };
        let entered, release;
        const started = new Promise(resolve => { entered = resolve; });
        const pending = new Promise(resolve => { release = resolve; });
        const requests = [];
        modelRoute = (req, res) => {
            requests.push({ url: req.url, authorization: req.headers.authorization });
            if (req.url === '/v1/models') {
                entered();
                void pending.then(() => res.json({ data: [{ id: `old-${secret}` }] }));
            } else res.json({ data: [{ id: 'new-model' }] });
        };
        const accepted = listCustomModels(session);
        await started;
        const nextKey = 'new-model-catalog-key';
        const nextUrl = new URL('/alternate', base).toString();
        writeSettings({ root }, { oai_settings: { custom_url: nextUrl } });
        writeSecret({ root }, SECRET_KEYS.CUSTOM, nextKey);
        try {
            await expect(listCustomModels(session)).resolves.toEqual({ models: [{ id: 'new-model', name: 'new-model' }] });
        } finally { release(); }
        await expect(accepted).resolves.toEqual({ models: [{ id: 'old-[redacted]', name: 'old-[redacted]' }] });
        expect(requests).toEqual([
            { url: '/v1/models', authorization: `Bearer ${secret}` },
            { url: '/alternate/models', authorization: `Bearer ${nextKey}` },
        ]);
        expect(JSON.stringify(session)).not.toContain(secret);
        expect(JSON.stringify(session)).not.toContain(nextKey);
    });
    test('accepted workers keep the captured key even if provider settings and credentials later change', async () => {
        writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_model: 'old-model', custom_url: base } });
        const sourceRequest = { user: { directories: { root }, profile: { handle: 'owner' } }, headers: {} };
        const session = await prepareProviderSession(sourceRequest);
        const newerKey = 'new-provider-credential-never-send-to-old-endpoint';
        writeSecret({ root }, SECRET_KEYS.CUSTOM, newerKey);
        writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_model: 'new-model', custom_url: 'https://new.invalid/v1' } });
        let authorization;
        route = (req, res) => { authorization = req.headers.authorization; res.type('text/event-stream').end(token('Old connection') + 'data: [DONE]\n\n'); };
        const result = await runSessionChatCompletion(sourceRequest, { chat_completion_source: 'custom', custom_url: session.settings.oai_settings.custom_url, model: session.settings.oai_settings.custom_model, messages: [] }, record, session);
        expect(result.text).toBe('Old connection');
        expect(authorization).toBe(`Bearer ${secret}`);
        expect(authorization).not.toContain(newerKey);
        expect(JSON.stringify(session)).not.toContain(secret);
        expect(JSON.stringify(session)).not.toContain(newerKey);
        expect(calls).toBe(1);
    });
    test('rejects a clean EOF with partial tokens as unknown rather than successful text', async () => {
        route = (_req, res) => { res.type('text/event-stream'); res.end(token('Partial reply')); };
        await expect(request()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(record.text).toBe('Partial reply');
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });
    test('reports HTTP status and safe detail, without reflecting credentials or replaying Retry-After', async () => {
        route = (_req, res) => res.status(503).set('Retry-After', '0').send(`Quota unavailable ${secret} ${capability} Authorization: Bearer another-secret`);
        let failure;
        try { await request(); } catch (error) { failure = error; }
        expect(failure).toMatchObject({ code: 'provider', retryable: false });
        expect(failure.message).toContain('HTTP 503');
        expect(failure.message).toContain('Quota unavailable');
        expect(failure.message).not.toContain(secret);
        expect(failure.message).not.toContain(capability);
        expect(failure.message).not.toContain('another-secret');
        expect(calls).toBe(1);
    });
    test('never follows 307 redirects that could replay a billable POST or leak its key', async () => {
        route = (_req, res) => res.redirect(307, '/redirect');
        await expect(request()).rejects.toMatchObject({ code: 'provider' });
        expect(calls).toBe(1);
        expect(forwarded).toBe(0);
    });
    test('accepts complete streams and retains only numeric usage metadata', async () => {
        route = (_req, res) => { res.type('text/event-stream'); res.end(token('Complete') + 'data: {"choices":[{"index":0,"finish_reason":"stop","delta":{}}],"usage":{"total_tokens":4,"credential":"not public","completion_tokens_details":{"reasoning_tokens":1}}}\n\n'); };
        const result = await request();
        expect(result.text).toBe('Complete');
        expect(result.usage).toEqual({ total_tokens: 4, completion_tokens_details: { reasoning_tokens: 1 } });
        expect(record.usage).toEqual({ totalTokens: 4, reasoningTokens: 1 });
        expect(calls).toBe(1);
    });

    test('publishes one cumulative private snapshot after a combined text and reasoning frame', async () => {
        const progress = [];
        const publicEvents = [];
        record.subscribers.add({ writableEnded: false, write(value) { publicEvents.push(value); return true; }, end() {} });
        const unsubscribe = subscribeGenerationProgress(record, (text, reasoning) => progress.push({ text, reasoning }));
        route = (_req, res) => res.type('text/event-stream').end(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'Combined reasoning', content: 'Combined text' } }] })}\n\n`
            + 'data: [DONE]\n\n',
        );
        try {
            await expect(request()).resolves.toMatchObject({ text: 'Combined text', reasoning: 'Combined reasoning' });
        } finally {
            unsubscribe();
        }
        expect(progress).toEqual([{ text: 'Combined text', reasoning: 'Combined reasoning' }]);
        expect(publicEvents.map(value => value.match(/event: ([^\n]+)/)?.[1])).toEqual(['reasoning', 'token']);
        expect(record.events.map(event => event.type)).toEqual(['accepted', 'reasoning', 'token']);
        expect(snapshot(record)).toMatchObject({ text: 'Combined text', reasoning: 'Combined reasoning', seq: 3 });
    });

    test('publishes a changed redactor tail only after the final flush', async () => {
        const progress = [];
        const unsubscribe = subscribeGenerationProgress(record, (text, reasoning) => progress.push({ text, reasoning }));
        const unmatchedCredentialPrefix = secret.slice(0, 6);
        route = (_req, res) => res.type('text/event-stream').end(token(unmatchedCredentialPrefix) + 'data: [DONE]\n\n');
        try {
            await expect(request()).resolves.toMatchObject({ text: unmatchedCredentialPrefix, reasoning: '' });
        } finally {
            unsubscribe();
        }
        expect(progress).toEqual([
            { text: '', reasoning: '' },
            { text: unmatchedCredentialPrefix, reasoning: '' },
        ]);
        expect(JSON.stringify(progress)).not.toContain(secret);
        expect(record.events.map(event => event.type)).toEqual(['accepted', 'token']);
    });

    test.each([true, false])('isolates choice zero from alternate text, tools and completion reasons (stream=%s)', async stream => {
        const alternate = { id: 'ignored-call', type: 'function', function: { name: 'ignored_tool', arguments: '{}' } };
        let body;
        route = (req, res) => {
            body = req.body;
            if (!stream) {
                res.json({ choices: [
                    { index: 1, finish_reason: 'tool_calls', message: { content: 'Ignored reply', reasoning: 'Ignored reasoning', tool_calls: [alternate] } },
                    { index: 0, finish_reason: 'stop', message: { content: 'Primary reply', reasoning_content: 'Primary reasoning' } },
                ], usage: { total_tokens: 9 } });
                return;
            }
            const packet = choices => `data: ${JSON.stringify({ choices })}\n\n`;
            res.type('text/event-stream').end(
                packet([{ index: 1, delta: { content: 'Ignored reply', reasoning_content: 'Ignored reasoning', tool_calls: [{ ...alternate, index: 0 }] } }])
                + packet([{ index: 0, delta: { content: 'Primary reply', reasoning_content: 'Primary reasoning' } }])
                + packet([{ index: 0, delta: {}, finish_reason: 'stop' }])
                + `data: ${JSON.stringify({ choices: [{ index: 1, delta: { content: 'Ignored ending' }, finish_reason: 'length' }], usage: { total_tokens: 9 } })}\n\n`
                + `data: ${JSON.stringify({ choices: [], usage: { total_tokens: 9 } })}\n\n`
                + 'data: [DONE]\n\n',
            );
        };
        const progress = [];
        const unsubscribe = subscribeGenerationProgress(record, (text, reasoning) => progress.push({ text, reasoning }));
        const result = await runChatCompletion({ user: { directories: { root } }, headers: {} }, {
            chat_completion_source: 'custom', custom_url: base, model: 'test', messages: [],
            custom_include_body: `n: 2\nstream: ${stream}`,
        }, record);
        unsubscribe();
        expect(body).toMatchObject({ n: 2, stream });
        expect(result).toMatchObject({ text: 'Primary reply', reasoning: 'Primary reasoning', usage: { total_tokens: 9 } });
        expect(record.text).toBe('Primary reply');
        expect(record.reasoning).toBe('Primary reasoning');
        expect(record.toolCalls ?? []).toEqual([]);
        expect(record.usage).toEqual({ totalTokens: 9 });
        expect(progress).toEqual(stream ? [
            { text: '', reasoning: '' },
            { text: 'Primary reply', reasoning: 'Primary reasoning' },
            { text: 'Primary reply', reasoning: 'Primary reasoning' },
            { text: 'Primary reply', reasoning: 'Primary reasoning' },
            { text: 'Primary reply', reasoning: 'Primary reasoning' },
        ] : []);
        expect(calls).toBe(1);
    });

    test.each([0, undefined])('retains compatible primary replies with choice index %s', async index => {
        route = (_req, res) => res.type('text/event-stream').end(`data: ${JSON.stringify({ choices: [{ ...(index === undefined ? {} : { index }), delta: { content: 'Compatible reply' }, finish_reason: 'stop' }] })}\n\n`);
        await expect(request()).resolves.toMatchObject({ text: 'Compatible reply' });
        expect(calls).toBe(1);
    });
    test('dispatches custom OpenAI-compatible requests to the configured base URL with the custom credential', async () => {
        let url, authorization;
        route = (req, res) => { url = req.url; authorization = req.headers.authorization; res.type('text/event-stream').end(token('Custom endpoint') + 'data: [DONE]\n\n'); };
        const result = await request();
        expect(result.text).toBe('Custom endpoint');
        expect(url).toBe('/v1/chat/completions');
        expect(authorization).toBe(`Bearer ${secret}`);
        expect(calls).toBe(1);
    });
    test('applies custom YAML maps and arrays before excluding root keys only', async () => {
        let body;
        route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Customized') + 'data: [DONE]\n\n'); };
        await runChatCompletion({ user: { directories: { root } }, headers: {} }, {
            chat_completion_source: 'custom', custom_url: base, model: 'original', messages: [], max_tokens: 200,
            custom_include_body: '- model: customized\n  temperature: 0.37\n  vendor: {keep: true, remove: false}\n- top_k: 19\n  max_tokens: 99\n',
            custom_exclude_body: '- max_tokens\n- temperature\n- vendor.remove\n',
        }, record);
        expect(body).toMatchObject({ model: 'customized', stream: true, top_k: 19, vendor: { keep: true, remove: false } });
        expect(body).not.toHaveProperty('max_tokens');
        expect(body).not.toHaveProperty('temperature');
        expect(body).not.toHaveProperty('custom_include_body');
        expect(calls).toBe(1);
    });
    test('ignores invalid optional YAML without losing the ordinary request', async () => {
        let body;
        route = (req, res) => { body = req.body; res.type('text/event-stream').end(token('Normal') + 'data: [DONE]\n\n'); };
        await runChatCompletion({ user: { directories: { root } }, headers: {} }, {
            chat_completion_source: 'custom', custom_url: base, model: 'original', messages: [],
            custom_include_body: '[invalid:', custom_exclude_body: '[invalid:', custom_include_headers: '[invalid:',
        }, record);
        expect(body).toMatchObject({ model: 'original', stream: true, messages: [] });
        expect(calls).toBe(1);
    });
    test('keeps admitted custom body and header settings private and immune to later changes', async () => {
        const headerKey = 'private-custom-header-key';
        const bodyKey = 'private-custom-body-key';
        const saved = { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_model: 'test', custom_url: base, custom_include_body: `vendor: {api_key: ${bodyKey}, mode: accepted}`, custom_exclude_body: '[temperature]', custom_include_headers: `X-Api-Key: ${headerKey}` } };
        writeSettings({ root }, saved);
        const sourceRequest = { user: { directories: { root }, profile: { handle: 'owner' } }, headers: { authorization: capability } };
        const session = await prepareProviderSession(sourceRequest);
        writeSettings({ root }, { ...saved, oai_settings: { ...saved.oai_settings, custom_include_body: 'vendor: {mode: changed}', custom_include_headers: 'X-Api-Key: changed' } });
        let received;
        route = (req, res) => { received = { body: req.body, header: req.headers['x-api-key'] }; res.status(400).send(`${secret} ${headerKey} ${bodyKey} ${capability}`); };
        await expect(runSessionChatCompletion(sourceRequest, { chat_completion_source: 'custom', model: 'test', messages: [], temperature: 0.8, custom_include_body: 'vendor: {mode: tampered}', custom_include_headers: 'X-Api-Key: tampered' }, record, session)).rejects.toMatchObject({ code: 'provider', message: 'HTTP 400: [redacted] [redacted] [redacted] [redacted]' });
        expect(received).toEqual({ body: expect.objectContaining({ vendor: { api_key: bodyKey, mode: 'accepted' } }), header: headerKey });
        expect(received.body).not.toHaveProperty('temperature');
        expect(JSON.stringify(session)).not.toContain(headerKey);
        expect(JSON.stringify(session)).not.toContain(bodyKey);
        expect(JSON.stringify(snapshot(record))).not.toContain(headerKey);
        expect(JSON.stringify(snapshot(record))).not.toContain(bodyKey);
        expect(calls).toBe(1);
    });
    test('snapshots per-call options before awaiting and does not forward saved credentials to another endpoint', async () => {
        writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_model: 'test', custom_url: base, custom_include_headers: `Authorization: Bearer ${secret}`, custom_include_body: `api_key: ${secret}` } });
        const originalSettings = readSettings({ root });
        const sourceRequest = { user: { directories: { root }, profile: { handle: 'owner' } }, headers: {} };
        const options = { source: 'custom', apiurl: new URL('/alternate', base).toString(), key: 'per-call-key', stream: false, custom_include_body: { vendor: { mode: 'accepted' } }, custom_exclude_body: ['temperature'], custom_include_headers: { 'X-Api-Key': 'per-call-header', Authorization: 'Bearer overridden' } };
        const preparation = prepareProviderSession(sourceRequest, options);
        options.key = 'changed-key'; options.stream = true; options.custom_include_body.vendor.mode = 'changed'; options.custom_exclude_body.length = 0; options.custom_include_headers['X-Api-Key'] = 'changed-header';
        const session = await preparation;
        let received;
        route = (req, res) => { received = { url: req.url, authorization: req.headers.authorization, header: req.headers['x-api-key'], body: req.body }; res.type('text/event-stream').end(token('Accepted') + 'data: [DONE]\n\n'); };
        const result = await runSessionChatCompletion(sourceRequest, { chat_completion_source: 'custom', model: 'test', messages: [], temperature: 0.4 }, record, session);
        expect(result.text).toBe('Accepted');
        expect(received).toMatchObject({ url: '/alternate/chat/completions', authorization: 'Bearer per-call-key', header: 'per-call-header', body: { stream: false, vendor: { mode: 'accepted' } } });
        expect(received.body).not.toHaveProperty('temperature');
        expect(JSON.stringify(received)).not.toContain(secret);
        expect(JSON.stringify(session)).not.toContain('per-call-key');
        expect(JSON.stringify(session)).not.toContain('per-call-header');
        expect(readSettings({ root })).toEqual(originalSettings);
        expect(calls).toBe(1);
    });
    test('apiurl without a key never reuses the saved vault or saved Authorization header', async () => {
        writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_model: 'test', custom_url: base, custom_include_headers: `Authorization: Bearer ${secret}` } });
        const sourceRequest = { user: { directories: { root }, profile: { handle: 'owner' } }, headers: {} };
        const session = await prepareProviderSession(sourceRequest, { source: 'custom', apiurl: new URL('/alternate', base).toString() });
        let authorization;
        route = (req, res) => { authorization = req.headers.authorization; res.type('text/event-stream').end(token('Anonymous') + 'data: [DONE]\n\n'); };
        await runSessionChatCompletion(sourceRequest, { chat_completion_source: 'custom', model: 'test', messages: [] }, record, session);
        expect(authorization).toBeUndefined();
        expect(calls).toBe(1);
    });
    test.each([{ custom_include_body: 'stream: false' }, { custom_exclude_body: '[stream]' }])('reads a real one-shot response when custom body disables streaming: %j', async customization => {
        let body;
        route = (req, res) => { body = req.body; res.json({ choices: [{ index: 0, message: { content: 'One-shot', reasoning_content: 'Thought' }, finish_reason: 'stop' }], usage: { completion_tokens: 3 } }); };
        const result = await runChatCompletion({ user: { directories: { root } }, headers: {} }, { chat_completion_source: 'custom', custom_url: base, model: 'test', messages: [], ...customization }, record);
        expect(body.stream).not.toBe(true);
        expect(result).toMatchObject({ text: 'One-shot', reasoning: 'Thought', usage: { completion_tokens: 3 } });
        expect(record.usage.completionTokens).toBe(3);
        expect(calls).toBe(1);
    });
    test('custom body fields never bypass a cancellation already accepted before dispatch', async () => {
        cancel(record);
        route = (_req, res) => res.type('text/event-stream').end(token('Must not run') + 'data: [DONE]\n\n');
        await runChatCompletion({ user: { directories: { root } }, headers: {} }, { chat_completion_source: 'custom', custom_url: base, messages: [], custom_include_body: 'model: customized', custom_exclude_body: '[temperature]' }, record);
        expect(calls).toBe(0);
        expect(record.providerDispatched).toBe(false);
    });
    test('rejects invalid custom URLs before dispatch', async () => {
        await expect(runChatCompletion(
            { user: { directories: { root } }, headers: {} },
            { chat_completion_source: 'custom', custom_url: 'https://user:pass@example.invalid/v1', model: 'test', messages: [] },
            record,
        )).rejects.toMatchObject({ code: 'validation' });
        expect(calls).toBe(0);
        expect(record.providerDispatched).toBe(false);
    });
    test('does not expose an invalid vault credential through HTTP-header validation errors', async () => {
        const invalidKey = 'invalid-header\ncredential-must-never-be-echoed';
        writeSecret({ root }, SECRET_KEYS.CUSTOM, invalidKey);
        let failure;
        try { await request(); } catch (error) { failure = error; }
        expect(failure).toMatchObject({ code: 'validation' });
        expect(String(failure)).not.toContain('credential-must-never-be-echoed');
        expect(calls).toBe(0);
        expect(record.providerDispatched).toBe(false);
    });
    test('returns each completion independently while retaining the combined stream', async () => {
        route = (_req, res) => res.type('text/event-stream').end(token(calls === 1 ? 'First' : 'Second') + 'data: [DONE]\n\n');
        expect((await request()).text).toBe('First');
        expect((await request()).text).toBe('Second');
        expect(record.text).toBe('FirstSecond');
        expect(calls).toBe(2);
    });
    test('records group usage per real provider call, including interrupted and unreported usage', async () => {
        record = createGeneration({ handle: 'provider-test', clientRequestId: 'group', characterId: 'g', chatId: 'c', type: 'normal', targetKind: 'group', directories: { root } }).record;
        route = (_req, res) => {
            const usage = calls === 1 ? { prompt_tokens: 4, completion_tokens: 2 } : calls === 3 ? { total_tokens: 9 } : null;
            const usageEvent = usage ? `data: ${JSON.stringify({ choices: [], usage })}\n\n` : '';
            res.type('text/event-stream').end(token(`Reply ${calls}`) + usageEvent + (calls === 3 ? '' : 'data: [DONE]\n\n'));
        };
        expect((await request()).text).toBe('Reply 1');
        expect((await request()).text).toBe('Reply 2');
        await expect(request()).rejects.toMatchObject({ code: 'unknown' });
        persistGeneration({ root }, record);
        const requestId = record.requestId;
        clearGenerations();
        const restored = getGeneration(requestId, 'provider-test', { root });
        expect(snapshot(restored).usageByCall).toEqual([{ promptTokens: 4, completionTokens: 2 }, null, { totalTokens: 9 }]);
        expect(restored.providerCallCount).toBe(3);
        expect(restored.status).toBe('unknown');
        expect(calls).toBe(3);
    });
    test('does not dispatch a group provider request if its journal cannot be synchronized', async () => {
        record = createGeneration({ handle: 'provider-test', clientRequestId: 'group', characterId: 'g', chatId: 'c', type: 'normal', targetKind: 'group', directories: { root } }).record;
        const journal = path.join(root, 'api-v1-generations');
        fs.rmSync(journal, { recursive: true });
        fs.writeFileSync(journal, 'unavailable');
        route = (_req, res) => res.type('text/event-stream').end(token('Unexpected') + 'data: [DONE]\n\n');
        await expect(request()).rejects.toMatchObject({ code: 'storage' });
        expect(calls).toBe(0);
    });
    test('returns an explicitly completed empty result without borrowing an earlier reply', async () => {
        record.text = 'Earlier reply';
        route = (_req, res) => res.type('text/event-stream').end('data: [DONE]\n\n');
        await expect(request()).resolves.toMatchObject({ text: '', reasoning: '' });
        expect(record.text).toBe('Earlier reply');
        expect(calls).toBe(1);
    });
    test('keeps later reasoning separate and retains partial output on interruption', async () => {
        const reasoning = value => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: value } }] })}\n\n`;
        route = (_req, res) => res.type('text/event-stream').end(reasoning('First thought') + token('First') + 'data: [DONE]\n\n');
        const first = await request();
        expect(first.reasoning).toBe('First thought');
        route = (_req, res) => res.type('text/event-stream').end(reasoning('Second thought') + token('Partial'));
        await expect(request()).rejects.toMatchObject({ code: 'unknown' });
        expect(record.text).toBe('FirstPartial');
        expect(record.reasoning).toBe('First thoughtSecond thought');
        expect(calls).toBe(2);
    });
    test('reported usage survives an interrupted stream without inventing absent zero counts', async () => {
        route = (_req, res) => { res.type('text/event-stream'); res.end(token('Partial') + 'data: {"choices":[],"usage":{"prompt_tokens":5,"prompt_tokens_details":{"cached_tokens":0}}}\n\ndata: {"choices":[],"usage":{"completion_tokens":2,"completion_tokens_details":{"reasoning_tokens":1}}}\n\n'); };
        await expect(request()).rejects.toMatchObject({ code: 'unknown' });
        expect(record.usage).toEqual({ promptTokens: 5, completionTokens: 2, cachedTokens: 0, reasoningTokens: 1 });
        expect(record.usage.totalTokens).toBeUndefined(); expect(calls).toBe(1);
    });
    test('does not misinterpret an HTTP 200 JSON error as successful SSE', async () => {
        route = (_req, res) => res.json({ error: { message: 'not SSE' } });
        await expect(request()).rejects.toMatchObject({ code: 'unknown' });
    });
    test('rejects malformed SSE and explicit stream errors rather than committing a partial reply', async () => {
        route = (_req, res) => { res.type('text/event-stream'); res.end(token('Partial') + `data: {"error":{"message":"Exhausted ${secret}"}}\n\n`); };
        await expect(request()).rejects.toMatchObject({ code: 'provider', message: 'Provider stream error: Exhausted [redacted]' });
        expect(record.committed).toBe(false);
    });
    test('aborts on oversized events without waiting for a potentially unbounded response', async () => {
        route = (_req, res) => { res.type('text/event-stream'); res.end('data: ' + 'x'.repeat(1_048_577)); };
        await expect(request()).rejects.toMatchObject({ code: 'unknown' });
    });
    test('retains partial text and usage when a streamed tool call is unsupported', async () => {
        route = (_req, res) => {
            res.type('text/event-stream');
            res.end('data: {"choices":[{"index":0,"delta":{"content":"Before tool"}}],"usage":{"prompt_tokens":4}}\n\ndata: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"untrusted","arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n');
        };
        await expect(request()).rejects.toMatchObject({ code: 'unsupported', retryable: false });
        expect(record.text).toBe('Before tool');
        expect(record.usage.promptTokens).toBe(4);
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });
    test('retains text and reasoning that share a streamed tool-call frame', async () => {
        route = (_req, res) => {
            res.type('text/event-stream');
            res.end('data: {"choices":[{"index":0,"delta":{"content":"Same frame","reasoning_content":"Thinking","tool_calls":[{"index":0,"id":"call_1","function":{"name":"untrusted","arguments":"{}"}}]}}],"usage":{"prompt_tokens":4}}\n\ndata: [DONE]\n\n');
        };
        await expect(request()).rejects.toMatchObject({ code: 'unsupported', retryable: false });
        expect(record.text).toBe('Same frame');
        expect(record.reasoning).toBe('Thinking');
        expect(record.usage.promptTokens).toBe(4);
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });
    test('unsupported tool calls fail visibly without executing anything', async () => {
        route = (_req, res) => { res.type('text/event-stream'); res.end('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"untrusted","arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n'); };
        await expect(request()).rejects.toMatchObject({ code: 'unsupported' });
    });
    test('reads interleaved tool-call fragments and final usage before reporting unsupported execution', async () => {
        const frame = delta => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`;
        route = (_req, res) => res.type('text/event-stream').end(
            frame({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'look', arguments: '{"q":' } }, { index: 1, id: 'call_2', type: 'function', function: { name: 'read', arguments: '{}' } }] })
            + frame({ tool_calls: [{ index: 0, function: { name: 'up', arguments: '"x"}' } }] })
            + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n'
            + 'data: {"choices":[],"usage":{"completion_tokens":7}}\n\ndata: [DONE]\n\n',
        );
        await expect(request()).rejects.toMatchObject({ code: 'unsupported', retryable: false });
        expect(record.usage.completionTokens).toBe(7);
        expect(record.committed).toBe(false);
        expect(calls).toBe(1);
    });
    test.each([true, false])('normalizes bounded tool signature aliases without executing tools (stream=%s)', async streamed => {
        const aliases = ['thought_signature', 'thoughtSignature', 'signature'];
        route = (req, res) => {
            const alias = aliases[calls - 1];
            const call = { index: 0, id: `call_${calls}`, type: 'function', function: { name: 'lookup', arguments: '{}' }, [alias]: secret };
            if (streamed) res.type('text/event-stream').end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
            else res.json({ choices: [{ index: 0, message: { content: null, tool_calls: [{ ...call, index: undefined }] }, finish_reason: 'tool_calls' }] });
        };
        for (const alias of aliases) {
            const providerRequest = { chat_completion_source: 'custom', custom_url: base, model: 'test', messages: [], ...(streamed ? {} : { custom_include_body: 'stream: false' }) };
            const result = await runChatCompletion({ user: { directories: { root } }, headers: {} }, providerRequest, record, null, null, [{ function: { name: 'lookup' } }]);
            expect(result.toolCalls[0]).toMatchObject({ id: `call_${calls}`, thought_signature: secret });
            expect(result.toolCalls[0]).not.toHaveProperty(alias === 'thought_signature' ? 'thoughtSignature' : 'signature');
            expect(snapshot(record).toolCalls[0]).toMatchObject({ thought_signature: '[redacted]' });
            expect(JSON.stringify(snapshot(record))).not.toContain(secret);
        }
        expect(calls).toBe(3);
    });

    test('rejects malformed and oversized signatures as unknown in stream and one-shot responses', async () => {
        for (const streamed of [true, false]) for (const signature of [7, 'x'.repeat(1_048_577)]) {
            route = (_req, res) => streamed
                ? res.type('text/event-stream').end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'bad', function: { name: 'lookup', arguments: '{}' }, signature }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`)
                : res.json({ choices: [{ index: 0, message: { content: null, tool_calls: [{ id: 'bad', function: { name: 'lookup', arguments: '{}' }, signature }] }, finish_reason: 'tool_calls' }] });
            const providerRequest = { chat_completion_source: 'custom', custom_url: base, model: 'test', messages: [], ...(streamed ? {} : { custom_include_body: 'stream: false' }) };
            await expect(runChatCompletion({ user: { directories: { root } }, headers: {} }, providerRequest, record)).rejects.toMatchObject({ code: 'unknown', retryable: false });
        }
        expect(calls).toBe(4);
    });

    test('retains a redacted tool proposal across journal recovery', async () => {
        record = createGeneration({ handle: 'provider-test', clientRequestId: 'tool-proposal', characterId: 'a', chatId: 'tool-chat', type: 'normal', directories: { root } }).record;
        const argumentsJson = JSON.stringify({ query: 'stars', api_key: secret, nested: { password: 'private-password' }, echoed: capability });
        route = (_req, res) => res.type('text/event-stream').end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: argumentsJson } }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
        await expect(request()).rejects.toMatchObject({ code: 'unsupported' });
        const requestId = record.requestId;
        clearGenerations();
        const restored = snapshot(getGeneration(requestId, 'provider-test', { root }));
        expect(restored.toolCalls).toHaveLength(1);
        expect(restored.toolCalls[0]).toMatchObject({ id: 'call_1', name: 'lookup' });
        expect(restored.toolCalls[0].arguments).toContain('stars');
        expect(JSON.stringify(restored)).not.toContain(secret);
        expect(JSON.stringify(restored)).not.toContain(capability);
        expect(JSON.stringify(restored)).not.toContain('private-password');
        expect(calls).toBe(1);
    });
    test('redacts credentials containing JSON escape characters before saving tool proposals', async () => {
        const unusualSecret = 'quoted"key\\private';
        writeSecret({ root }, SECRET_KEYS.CUSTOM, unusualSecret);
        const argumentsJson = JSON.stringify({ nested: [{ value: unusualSecret }], [unusualSecret]: 'value' });
        route = (_req, res) => res.type('text/event-stream').end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: argumentsJson } }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
        await expect(request()).rejects.toMatchObject({ code: 'unsupported' });
        const saved = snapshot(record).toolCalls[0].arguments;
        expect(saved).not.toContain('private');
        expect(JSON.parse(saved).nested[0].value).toBe('[redacted]');
        expect(JSON.parse(saved)['[redacted]']).toBe('value');
    });
    test('interrupted and malformed tool calls remain unknown without dispatching again', async () => {
        route = (_req, res) => res.type('text/event-stream').end('data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"lookup","arguments":"{"}}]}}]}\n\n');
        await expect(request()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(calls).toBe(1);
        route = (_req, res) => res.type('text/event-stream').end('data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"lookup","arguments":"{"}}]}}]}\n\ndata: [DONE]\n\n');
        await expect(request()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(calls).toBe(2);
    });
    test.each(['length', 'content_filter', 'stop'])('does not accept tool calls with %s finish reason', async finishReason => {
        const event = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: '{}' } }] }, finish_reason: finishReason }] };
        route = (_req, res) => res.type('text/event-stream').end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
        await expect(request()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(snapshot(record).toolCalls).toEqual([]);
        expect(calls).toBe(1);
    });
    test('conflicting finish reasons leave the outcome unknown', async () => {
        route = (_req, res) => res.type('text/event-stream').end(token('Partial') + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}\n\n');
        await expect(request()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(record.text).toBe('Partial');
        expect(calls).toBe(1);
    });
    test('rejects tool fragments arriving after a completion reason', async () => {
        route = (_req, res) => res.type('text/event-stream').end(token('Partial') + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"lookup","arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n');
        await expect(request()).rejects.toMatchObject({ code: 'unknown', retryable: false });
        expect(record.text).toBe('Partial');
        expect(snapshot(record).toolCalls).toEqual([]);
        expect(calls).toBe(1);
    });
    test('cancellation during a token callback stops subsequent tool frames in the same chunk', () => {
        record.workerActive = true;
        record.subscribers.add({ writableEnded: false, write() { cancel(record); }, end() { this.writableEnded = true; } });
        const decoder = new ProviderSseDecoder(record);
        const event = JSON.stringify({ choices: [{ index: 0, delta: { content: 'Partial', tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: '{}' } }] } }] });
        decoder.push(`data: ${event}\n\ndata: [DONE]\n\n`);
        expect(record.cancelRequested).toBe(true);
        expect(decoder.toolCalls).toEqual([]);
        expect(snapshot(record).toolCalls).toEqual([]);
    });
});

describe('SSE and public settings boundaries', () => {
    test('assembles interleaved tool calls without executing them', () => {
        const decoder = new ProviderSseDecoder(record);
        const event = delta => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`;
        decoder.push(event({ tool_calls: [{ index: 1, id: 'second', function: { name: 'read', arguments: '{}' } }, { index: 0, id: 'first', function: { name: 'look', arguments: '{"q":' } }] }));
        decoder.push(event({ tool_calls: [{ index: 0, function: { name: 'up', arguments: '"x"}' } }] }));
        decoder.push('data: [DONE]\n\n');
        expect(decoder.validatedToolCalls()).toEqual([
            { id: 'first', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } },
            { id: 'second', type: 'function', function: { name: 'read', arguments: '{}' } },
        ]);
        expect(record.committed).toBe(false);
    });
    test('preserves Unicode split between network chunks and fragmented CRLF frames', () => {
        const decoder = new ProviderSseDecoder(record);
        for (const char of token('文字🙂').replaceAll('\n', '\r\n') + 'data: [DONE]\r\n\r\n') decoder.push(char);
        decoder.push('', true);
        expect(record.text).toBe('文字🙂');
        expect(decoder.completed).toBe(true);
    });
    test('redacts vault, custom-header and custom-body credentials split across streamed token boundaries', () => {
        const values = [secret, 'header-credential-private', 'body-credential-private'];
        const decoder = new ProviderSseDecoder(record, values);
        const emitted = [];
        record.subscribers.add({ writableEnded: false, write(value) { emitted.push(value); return true; }, end() {} });
        for (const value of values) {
            const middle = Math.floor(value.length / 2);
            decoder.push(token(value.slice(0, middle)));
            decoder.push(token(value.slice(middle) + '|'));
        }
        decoder.push('data: [DONE]\n\n');
        expect(decoder.text).toBe('[redacted]|[redacted]|[redacted]|');
        expect(record.text).toBe(decoder.text);
        for (const value of values) expect(JSON.stringify(emitted)).not.toContain(value);
    });
    test('preserves ordinary configuration while hiding custom headers and nested credentials', () => {
        const stored = { oai_settings: { custom_include_headers: 'Authorization: Bearer value', custom_model: 'model', openai_max_tokens: 100 }, extension_settings: { plugin: { apiKey: 'hidden', proxy_password: 'hidden' } } };
        const result = publicConfiguration(stored);
        expect(result.oai_settings.custom_model).toBe('model');
        expect(result.oai_settings.openai_max_tokens).toBe(100);
        expect(JSON.stringify(result)).not.toContain('hidden');
        expect(result.oai_settings.custom_include_headers).toBe('[redacted]');
        expect(stored.extension_settings.plugin.apiKey).toBe('hidden');
    });
});

describe('native Perplexity connection', () => {
    const sourceRequest = () => ({ user: { directories: { root }, profile: { handle: 'provider-test' } }, headers: { authorization: capability } });
    function saved() {
        writeSecret({ root }, SECRET_KEYS.PERPLEXITY, secret);
        writeSettings({ root }, { main_api: 'openai', power_user: { request_token_probabilities: true }, oai_settings: {
            chat_completion_source: 'perplexity', perplexity_model: 'sonar-reasoning-pro', openai_model: 'must-not-use-openai-model',
            reverse_proxy: `${base}/must-not-use-proxy`, proxy_password: 'must-not-use-proxy-key',
            custom_include_headers: 'Authorization: must-not-use-custom-key', custom_include_body: 'model: must-not-use-custom-model',
            temp_openai: 0.7, top_p_openai: 0.8, top_k_openai: '21', freq_pen_openai: '0.4', pres_pen_openai: '-0.2', openai_max_tokens: 240,
            reasoning_effort: 'min', show_thoughts: true, seed: 37, n: 3, custom_prompt_post_processing: '', stream_openai: true,
        } });
    }
    test.each([false, true])('uses the saved source/model/key snapshot and exact schema in one request (stream=%s)', async stream => {
        saved();
        expect(providerBase('perplexity', readSettings({ root }).oai_settings)).toBe('https://api.perplexity.ai');
        expect(providerEndpoint('perplexity', 'https://api.perplexity.ai', '', stream)).toBe('https://api.perplexity.ai/chat/completions');
        expect(() => providerModelCatalog('perplexity', base)).toThrow(/does not support source connection checks/);
        jest.replaceProperty(PROVIDER_PROFILES.perplexity, 'baseUrl', base);
        const request = sourceRequest(), value = { $defs: { answer: { type: 'string' } }, type: 'object', properties: { answer: { $ref: '#/$defs/answer' } } };
        const session = await prepareProviderSession(request, { stream, useActiveReplyCount: true, retainResponse: 'one-shot', jsonSchema: { name: 'ignored-name', description: 'ignored-description', strict: true, value } });
        writeSecret({ root }, SECRET_KEYS.PERPLEXITY, 'new-vault-key');
        writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_model: 'new-model', custom_url: `${base}/wrong` } });
        const messages = [{ role: 'system', content: 'Intro' }, { role: 'system', name: 'example_user', content: 'Example' }, { role: 'assistant', content: 'Answer' }, { role: 'system', content: 'Late' }, { role: 'user', name: 'Zoe', content: [{ type: 'text', text: 'First' }, { type: 'text', text: 'Second' }] }];
        const original = structuredClone(messages);
        let body, headers;
        route = (req, res) => {
            body = req.body; headers = req.headers;
            const envelope = { choices: [{ index: 0, message: { content: `Reply ${secret}`, reasoning_content: 'Plan' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 4 } };
            return stream ? res.type('text/event-stream').end(`data: ${JSON.stringify(envelope)}\n\ndata: [DONE]\n\n`) : res.json(envelope);
        };
        const providerRequest = { ...buildProviderRequest(session, messages, { stop: ['UNSUPPORTED'] }), user_name: 'User', char_name: 'Aria' };
        expect(providerRequest).not.toHaveProperty('stop');
        const result = await runSessionCompletion(request, providerRequest, record, session);
        expect(result).toMatchObject({ text: 'Reply [redacted]', reasoning: 'Plan', usage: { prompt_tokens: 3, completion_tokens: 4 } });
        if (!stream) expect(result.response.choices[0].message.content).toBe('Reply [redacted]');
        expect(body).toEqual({ model: 'sonar-reasoning-pro', messages: [
            { role: 'system', content: 'Intro\n\nUser: Example' },
            { role: 'user', content: getConfigValue('promptPlaceholder', "Let's get started.") },
            { role: 'assistant', content: 'Answer' }, { role: 'user', content: 'Late\n\nZoe: First\n\nSecond' },
        ], temperature: 0.7, max_tokens: 240, stream, presence_penalty: -0.2, frequency_penalty: 0.4, top_p: 0.8, top_k: 21, seed: 37,
        reasoning_effort: 'low', response_format: { type: 'json_schema', json_schema: { schema: value } } });
        expect(headers.authorization).toBe(`Bearer ${secret}`);
        expect(JSON.stringify({ session, body, result })).not.toContain(secret);
        expect(messages).toEqual(original); expect(calls).toBe(1); expect(forwarded).toBe(0);
    });
    test.each([undefined, 'explicit-only-key'])('trusted alternate URLs never inherit saved or reverse-proxy keys (%s)', async key => {
        saved();
        const request = sourceRequest();
        const session = await prepareProviderSession(request, { source: 'perplexity', apiurl: base, ...(key ? { key } : {}), stream: false });
        let authorization;
        route = (req, res) => { authorization = req.headers.authorization; res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] }); };
        await expect(runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Hello' }]), record, session)).resolves.toMatchObject({ text: 'Reply' });
        expect(authorization).toBe(key ? `Bearer ${key}` : undefined); expect(calls).toBe(1);
    });
    test.each([
        ['image', [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }], {}],
        ['audio', [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'AA==', format: 'wav' } }] }], {}],
        ['malformed text', [{ role: 'user', content: [{ type: 'text', text: 'Hello', extra: true }] }], {}],
        ['tool history', [{ role: 'assistant', content: '', tool_calls: [{ id: 'one', type: 'function', function: { name: 'lookup', arguments: '{}' } }] }], {}],
        ['tool result', [{ role: 'tool', content: 'Result', tool_call_id: 'one' }], {}],
        ['tool definition', [{ role: 'user', content: 'Hello' }], { scriptTools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] }],
    ])('rejects unsupported %s before strict conversion can erase it', async (_label, messages, options) => {
        saved(); const request = sourceRequest();
        const session = await prepareProviderSession(request, { source: 'perplexity', apiurl: base, stream: false, ...options });
        await expect(runSessionCompletion(request, { ...buildProviderRequest(session, messages), custom_prompt_post_processing: 'single' }, record, session)).rejects.toMatchObject({ status: 422 });
        expect(calls).toBe(0);
    });
    test('does not acquire a vault key saved after native admission captured no key', async () => {
        writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'perplexity', perplexity_model: 'sonar-pro' } });
        jest.replaceProperty(PROVIDER_PROFILES.perplexity, 'baseUrl', base);
        const request = sourceRequest(), session = await prepareProviderSession(request, { stream: false });
        writeSecret({ root }, SECRET_KEYS.PERPLEXITY, secret);
        let authorization;
        route = (req, res) => { authorization = req.headers.authorization; res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] }); };
        await expect(runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Hello' }]), record, session)).resolves.toMatchObject({ text: 'Reply' });
        expect(authorization).toBeUndefined(); expect(calls).toBe(1);
    });
    test('does not dispatch after an awaited Perplexity settings callback cancels', async () => {
        saved(); const request = sourceRequest();
        const session = await prepareProviderSession(request, { source: 'perplexity', apiurl: base, stream: false });
        const release = registerProviderSettingsReady(record, async () => { await Promise.resolve(); cancel(record); });
        try { await expect(runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Hello' }]), record, session)).rejects.toMatchObject({ status: 409, code: 'conflict' }); }
        finally { release(); }
        expect(calls).toBe(0); expect(record.status).toBe('cancelled');
    });
    test.each(['retain', 'edit', 'delete'])('honors final public Perplexity sampling and reasoning without restoring unsupported controls (%s)', async mode => {
        saved(); const request = sourceRequest();
        const session = await prepareProviderSession(request, { source: 'perplexity', apiurl: base, stream: false });
        const release = registerProviderSettingsReady(record, async settings => {
            settings.stop = ['MUST-NOT-SEND'];
            if (mode === 'edit') Object.assign(settings, { top_k: 7, presence_penalty: 0.2, frequency_penalty: 0.6, reasoning_effort: 'medium' });
            if (mode === 'delete') for (const field of ['top_k', 'presence_penalty', 'frequency_penalty', 'reasoning_effort']) delete settings[field];
        });
        let body;
        route = (req, res) => { body = req.body; res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] }); };
        try { await expect(runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Hello' }]), record, session)).resolves.toMatchObject({ text: 'Reply' }); }
        finally { release(); }
        if (mode === 'delete') for (const field of ['top_k', 'presence_penalty', 'frequency_penalty', 'reasoning_effort']) expect(body).not.toHaveProperty(field);
        else expect(body).toMatchObject(mode === 'edit' ? { top_k: 7, presence_penalty: 0.2, frequency_penalty: 0.6, reasoning_effort: 'medium' } : { top_k: 21, presence_penalty: -0.2, frequency_penalty: 0.4, reasoning_effort: 'low' });
        for (const field of ['stop', 'logit_bias', 'logprobs', 'top_logprobs', 'include_reasoning', 'enable_web_search', 'n']) expect(body).not.toHaveProperty(field);
        expect(calls).toBe(1);
    });
    test.each(['tools', 'tool_choice', 'functions', 'function_call'])('rejects direct unsupported Perplexity %s before dispatch', async field => {
        saved(); const request = sourceRequest();
        const session = await prepareProviderSession(request, { source: 'perplexity', apiurl: base });
        await expect(runSessionCompletion(request, { ...buildProviderRequest(session, [{ role: 'user', content: 'Hello' }]), [field]: [] }, record, session)).rejects.toMatchObject({ status: 422, code: 'unsupported' });
        expect(calls).toBe(0);
    });
    test.each(['redirect', 'incomplete'])('does not replay or follow a Perplexity %s response', async mode => {
        saved(); const request = sourceRequest();
        const session = await prepareProviderSession(request, { source: 'perplexity', apiurl: base, key: secret });
        route = (_req, res) => mode === 'redirect'
            ? res.status(307).set('Location', '/redirect').send(`Rejected ${secret}`)
            : res.type('text/event-stream').end(token('Partial'));
        const error = await runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Hello' }]), record, session).catch(error => error);
        expect(error).toMatchObject({ status: 502, code: mode === 'redirect' ? 'provider' : 'unknown' });
        expect(error.message).not.toContain(secret); expect(calls).toBe(1); expect(forwarded).toBe(0);
    });
});
