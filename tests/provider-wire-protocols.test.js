import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { buildAnthropicBody, AnthropicWireDecoder } from '../dist/src/headless/provider-anthropic.js';
import { buildGoogleBody, GoogleWireDecoder } from '../dist/src/headless/provider-google.js';
import { providerSchema } from '../dist/src/headless/provider-wire.js';
import { providerText } from '../dist/src/headless/provider-messages.js';
import { buildProviderRequest } from '../dist/src/headless/prompt-settings.js';
import { prepareProviderSession, ProviderSseDecoder, registerProviderSettingsReady, runSessionCompletion } from '../dist/src/headless/provider.js';
import { prepareProviderMacros } from '../dist/src/headless/provider-custom-macros.js';
import { cancel, clearGenerations, createGeneration, getGenerationByClient, persistGeneration, snapshot } from '../dist/src/headless/generation-store.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { prepareProviderLogitBias } from '../dist/src/headless/prompt.js';
import { PROVIDER_PROFILES } from '../dist/src/headless/provider-connections.js';
import { checkProviderStatus, invalidateProviderStatus, readScriptProviderObservation } from '../dist/src/headless/provider-status.js';

const sse = packet => `data: ${JSON.stringify(packet)}\n\n`;
const tool = name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: { q: { type: 'string' } } } } });
const schema = { name: 'answer', value: { type: 'object', properties: { answer: { type: 'string' } } } };
const claudeReply = (content = [{ type: 'text', text: 'Reply' }], stop_reason = 'end_turn') => ({ type: 'message', role: 'assistant', content, stop_reason, usage: { input_tokens: 3, output_tokens: 4 } });
const googleReply = (parts = [{ text: 'Reply' }], finishReason = 'STOP') => ({ candidates: [{ index: 0, content: { role: 'model', parts }, finishReason }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 } });
const claudeEvents = (content = [{ type: 'text', text: 'Reply' }], reason = 'end_turn') => [
    { type: 'message_start', message: { type: 'message', role: 'assistant', content: [], stop_reason: null, usage: { input_tokens: 3 } } },
    ...content.flatMap((content_block, index) => [{ type: 'content_block_start', index, content_block }, { type: 'content_block_stop', index }]),
    { type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 4 } }, { type: 'message_stop' },
];
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMfsAAAAASUVORK5CYII=';
const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const image = (detail = 'high', mime = 'image/png', data = png) => ({ type: 'image_url', image_url: { url: `data:${mime};base64,${data}`, ...(detail === undefined ? {} : { detail }) } });
let root, server, base, request, record, calls, respond, secrets;
const credential = 'wire-private-provider-key';
beforeAll(async () => {
    setConfigFilePath(path.resolve('default/config.yaml'));
    secrets = await import('../dist/src/endpoints/secrets.js');
});
beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-provider-wire-'));
    request = { user: { directories: { root }, profile: { handle: 'wire-owner' } }, headers: { authorization: 'private-loopback-capability' } };
    record = createGeneration({ handle: 'wire-owner', clientRequestId: 'wire-case', characterId: 'a', chatId: 'c', type: 'normal', directories: { root } }).record;
    calls = [];
    const app = express(); app.use(express.json());
    app.use((req, res) => { calls.push({ url: req.url, body: req.body, headers: req.headers }); respond(req, res); });
    server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => { clearGenerations(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });
function decoder(kind, options) {
    const reduced = new ProviderSseDecoder(record, [credential]);
    const Decode = kind === 'claude' ? AnthropicWireDecoder : GoogleWireDecoder;
    return { wire: new Decode(packet => reduced.acceptPacket(packet), options), reduced };
}
async function accepted(source, options = {}) {
    const models = { claude: 'claude-3-5-sonnet', makersuite: 'gemini-2.5-flash', vertexai: 'gemini-2.5-flash', openrouter: 'google/gemini-3-pro', deepseek: 'deepseek-chat', xai: 'grok-3', azure_openai: 'gpt-4' };
    const fields = { claude: 'claude_model', makersuite: 'google_model', vertexai: 'vertexai_model', openrouter: 'openrouter_model', deepseek: 'deepseek_model', xai: 'xai_model', azure_openai: 'azure_openai_model' };
    writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: source, [fields[source]]: models[source], openai_model: 'wrong-model', reverse_proxy: base, proxy_password: credential, azure_base_url: base, azure_deployment_name: 'deployment-1', azure_api_version: '2025-01-01-preview', use_sysprompt: true, show_thoughts: true, openai_max_tokens: 200 } });
    if (source === 'azure_openai' || source === 'openrouter') secrets.writeSecret({ root }, source === 'azure_openai' ? secrets.SECRET_KEYS.AZURE_OPENAI : secrets.SECRET_KEYS.OPENROUTER, credential);
    return prepareProviderSession(request, { ...(source === 'openrouter' && !options.apiurl ? { source, apiurl: base, key: credential } : {}), ...options });
}

test.each(['retain', 'edit', 'delete', 'quantizations only', 'empty', 'default fallback', 'invalid'])('public OpenRouter routing %s uses final values without private restoration', async mode => {
    const session = await accepted('openrouter');
    const savedRouting = { openrouter_use_fallback: true, openrouter_providers: ['Google'], openrouter_quantizations: ['bf16'], openrouter_allow_fallbacks: false, openrouter_middleout: 'on' };
    Object.assign(session.settings.oai_settings, savedRouting);
    const prepared = buildProviderRequest(session, [{ role: 'user', content: 'Question' }]);
    const fields = ['use_fallback', 'provider', 'quantizations', 'allow_fallbacks', 'middleout'];
    respond = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
    const release = registerProviderSettingsReady(record, settings => {
        expect(settings).toMatchObject({ use_fallback: true, provider: ['Google'], quantizations: ['bf16'], allow_fallbacks: false, middleout: 'on' });
        if (mode === 'edit') Object.assign(settings, { use_fallback: false, provider: ['Fireworks'], quantizations: ['fp8'], allow_fallbacks: true, middleout: 'off' });
        if (mode === 'delete') for (const field of fields) delete settings[field];
        if (mode === 'quantizations only') { delete settings.provider; delete settings.use_fallback; settings.middleout = 'auto'; }
        if (mode === 'empty') { settings.provider = []; settings.quantizations = []; settings.use_fallback = false; delete settings.middleout; }
        if (mode === 'default fallback') delete settings.allow_fallbacks;
        if (mode === 'invalid') settings.provider = { order: ['Fireworks'] };
    });
    try {
        const pending = runSessionCompletion(request, { ...prepared, stream: false }, record, session);
        if (mode === 'invalid') await expect(pending).rejects.toMatchObject({ code: 'validation' });
        else await expect(pending).resolves.toMatchObject({ text: 'Reply' });
    } finally { release(); }
    expect(calls).toHaveLength(mode === 'invalid' ? 0 : 1);
    expect(session.settings.oai_settings).toMatchObject(savedRouting);
    if (mode === 'invalid') return;
    const body = calls[0].body;
    if (mode === 'delete' || mode === 'empty') expect(body).not.toHaveProperty('provider');
    else if (mode === 'quantizations only') expect(body.provider).toEqual({ quantizations: ['bf16'] });
    else expect(body.provider).toEqual({ order: [mode === 'edit' ? 'Fireworks' : 'Google'], quantizations: [mode === 'edit' ? 'fp8' : 'bf16'], allow_fallbacks: mode === 'edit' || mode === 'default fallback' });
    if (mode === 'retain' || mode === 'default fallback') expect(body.route).toBe('fallback'); else expect(body).not.toHaveProperty('route');
    if (mode === 'retain' || mode === 'default fallback') expect(body.transforms).toEqual(['middle-out']);
    else if (mode === 'edit') expect(body.transforms).toEqual([]);
    else expect(body).not.toHaveProperty('transforms');
    for (const field of fields.filter(field => field !== 'provider')) expect(body).not.toHaveProperty(field);
    for (const field of Object.keys(savedRouting)) expect(body).not.toHaveProperty(field);
});

test.each(['observed', 'unchecked', 'expired', 'settings changed', 'key changed', 'admitted snapshot', 'preview'])('active logit bias uses source OpenRouter architecture with %s catalog state', async mode => {
    const original = PROVIDER_PROFILES.openrouter.baseUrl;
    PROVIDER_PROFILES.openrouter.baseUrl = base;
    writeSettings({ root }, { main_api: 'openai', oai_settings: {
        chat_completion_source: 'openrouter', openrouter_model: 'vendor/unrecognized-model',
        bias_preset_selected: 'Active', bias_presets: { Active: [{ text: 'Hello world', value: 3 }] },
    } });
    secrets.writeSecret({ root }, secrets.SECRET_KEYS.OPENROUTER, credential);
    respond = (req, res) => res.json(req.method === 'GET'
        ? { data: [{ id: 'vendor/unrecognized-model', architecture: { tokenizer: 'Mistral' } }] }
        : { choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
    let clock;
    try {
        const target = { directories: { root } };
        if (mode !== 'unchecked') {
            const status = await checkProviderStatus(target);
            if (mode === 'expired') clock = jest.spyOn(Date, 'now').mockReturnValue(status.checkedAt + 300000);
        }
        const admitted = mode === 'admitted snapshot' ? await prepareProviderSession(request) : undefined;
        if (mode === 'settings changed') {
            const settings = readSettings({ root });
            settings.oai_settings.top_p_openai = 0.9;
            writeSettings({ root }, settings);
        }
        if (mode === 'key changed') secrets.writeSecret({ root }, secrets.SECRET_KEYS.OPENROUTER, 'replacement-key');
        if (admitted) invalidateProviderStatus(target);
        const observation = readScriptProviderObservation(target, readSettings(target.directories));
        expect(observation).toEqual(['observed', 'preview'].includes(mode) ? { onlineStatus: 'Valid', tokenizer: 'mistral' } : undefined);
        const session = admitted ?? await prepareProviderSession(request);
        const preview = { ...session, settings: readSettings({ root }) };
        const prepared = buildProviderRequest(session, [{ role: 'user', content: 'Question' }]);
        await prepareProviderLogitBias(mode === 'preview' ? preview : session, prepared, record.controller.signal);
        const exact = ['observed', 'admitted snapshot', 'preview'].includes(mode);
        expect(prepared.logit_bias).toEqual(exact ? { 22557: 3, 1526: 3 } : { 9906: 3, 1917: 3 });
        await runSessionCompletion(request, { ...prepared, stream: false }, record, session);
        expect(calls.filter(call => call.body?.messages)).toHaveLength(1);
        expect(calls.at(-1).body.logit_bias).toEqual(exact ? { 22557: 3, 1526: 3 } : { 9906: 3, 1917: 3 });
        expect(calls.filter(call => !call.body?.messages)).toHaveLength(mode === 'unchecked' ? 0 : 1);
    } finally {
        clock?.mockRestore();
        invalidateProviderStatus({ directories: { root } });
        PROVIDER_PROFILES.openrouter.baseUrl = original;
    }
});

test.each(['include', 'exclude'])('active logit bias final callback precedes private custom YAML %s', async mode => {
    const session = await accepted('custom', { source: 'custom', apiurl: base, key: credential,
        ...(mode === 'include' ? { custom_include_body: { logit_bias: { 42: -9 } } } : { custom_exclude_body: ['logit_bias'] }),
    });
    const prepared = { ...buildProviderRequest(session, [{ role: 'user', content: 'Question' }], { model: 'gpt-4' }), logit_bias: { 9906: 4 }, stream: false };
    respond = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
    const release = registerProviderSettingsReady(record, settings => {
        expect(settings.logit_bias).toEqual({ 9906: 4 });
        if (mode === 'include') delete settings.logit_bias;
        else settings.logit_bias = { 123: 7 };
    });
    try { await runSessionCompletion(request, prepared, record, session); } finally { release(); }
    expect(calls).toHaveLength(1);
    if (mode === 'include') expect(calls[0].body.logit_bias).toEqual({ 42: -9 });
    else expect(calls[0].body).not.toHaveProperty('logit_bias');
});

test.each([
    ['normal', false, 'Prefix Aria 1   '], ['regenerate', false, 'Prefix Aria 1   '],
    ['continue', false, 'Prefix Aria 1   '], ['continue', true, undefined],
    ['quiet', false, undefined], ['impersonate', false, 'Impersonating Reader 1   '],
])('Claude assistant_prefill follows Source generation type %s and continue-prefill=%s', async (type, continue_prefill, expected) => {
    const session = await accepted('claude');
    session.userName = 'Reader';
    Object.assign(session.settings.oai_settings, { continue_prefill, assistant_prefill: 'Prefix {{char}} {{incvar::prepared}}   ', assistant_impersonation: 'Impersonating {{user}} {{incvar::prepared}}   ' });
    const chat = [{ chat_metadata: {} }], effects = [];
    const assistant_prefill = await prepareProviderMacros(session, { name: 'Aria' }, chat, { type }, effect => effects.push(effect), () => false);
    expect(assistant_prefill).toBe(expected);
    if (expected) expect(effects).toEqual([expect.objectContaining({ localDirty: true, metadata: expect.objectContaining({ variables: { prepared: 1 } }) })]);
    else expect(effects).toEqual([]);
    respond = (_req, res) => res.json(claudeReply());
    await runSessionCompletion(request, { ...buildProviderRequest(session, [{ role: 'user', content: 'Question' }]), assistant_prefill, stream: false }, record, session);
    const messages = calls[0].body.messages;
    if (expected) expect(messages.at(-1)).toEqual({ role: 'assistant', content: [{ type: 'text', text: expected.trimEnd() }] });
    else expect(messages.at(-1).role).toBe('user');
    expect(chat).toEqual([{ chat_metadata: {} }]); expect(calls[0].body).not.toHaveProperty('assistant_prefill');
});

test.each(['claude', 'makersuite', 'vertexai'].flatMap(source => ['retain', 'edit', 'delete', 'invalid'].map(mode => [source, mode])))('public reasoning controls %s %s retain exact final callback authority', async (source, mode) => {
    const session = await accepted(source);
    Object.assign(session.settings.oai_settings, { claude_model: 'claude-opus-4-7', reasoning_effort: 'high', show_thoughts: true, verbosity: 'high', openai_max_tokens: 4096 });
    const prepared = buildProviderRequest(session, [{ role: 'user', content: 'Question' }]);
    respond = (_req, res) => res.json(source === 'claude' ? claudeReply() : googleReply());
    const release = registerProviderSettingsReady(record, settings => {
        expect(settings).toMatchObject({ reasoning_effort: 'high', include_reasoning: true, verbosity: 'high' });
        if (mode === 'edit') Object.assign(settings, { reasoning_effort: 'low', include_reasoning: false, verbosity: 'low' });
        if (mode === 'delete') for (const field of ['reasoning_effort', 'include_reasoning', 'verbosity']) delete settings[field];
        if (mode === 'invalid') settings.include_reasoning = 'false';
    });
    try {
        const pending = runSessionCompletion(request, { ...prepared, stream: false }, record, session);
        if (mode === 'invalid') await expect(pending).rejects.toMatchObject({ code: 'validation' });
        else await expect(pending).resolves.toMatchObject({ text: 'Reply' });
    } finally { release(); }
    expect(calls).toHaveLength(mode === 'invalid' ? 0 : 1);
    if (mode === 'invalid') return;
    const body = calls[0].body;
    if (source === 'claude') {
        if (mode === 'delete') { expect(body).not.toHaveProperty('thinking'); expect(body).not.toHaveProperty('output_config'); }
        else {
            expect(body.thinking).toEqual({ type: 'adaptive', ...(mode === 'retain' ? { display: 'summarized' } : {}) });
            expect(body.output_config.effort).toBe(mode === 'edit' ? 'low' : 'high');
        }
    } else expect(body.generationConfig.thinkingConfig).toEqual({ includeThoughts: mode === 'retain', thinkingBudget: mode === 'delete' ? -1 : mode === 'edit' ? 409 : 2048 });
});

test.each(['makersuite', 'vertexai'].flatMap(source => ['min', 'low'].flatMap(effort => [false, true].map(showThoughts => ({ source, effort, showThoughts })))))('Google $source $effort thoughts=$showThoughts respects source-specific disabled thinking', async ({ source, effort, showThoughts }) => {
    const session = await accepted(source);
    Object.assign(session.settings.oai_settings, { reasoning_effort: effort, show_thoughts: showThoughts, openai_max_tokens: 4096 });
    writeSettings({ root }, session.settings);
    const saved = fs.readFileSync(path.join(root, 'settings.json'), 'utf8');
    const prepared = buildProviderRequest(session, [{ role: 'user', content: 'Question' }]);
    respond = (_req, res) => res.json(googleReply());
    await expect(runSessionCompletion(request, { ...prepared, stream: false }, record, session)).resolves.toMatchObject({ text: 'Reply' });
    expect(calls).toHaveLength(1);
    expect(calls[0].body.generationConfig.thinkingConfig).toEqual({
        thinkingBudget: effort === 'min' ? 0 : 409,
        includeThoughts: showThoughts && !(source === 'vertexai' && effort === 'min'),
    });
    expect(session.settings.oai_settings).toMatchObject({ reasoning_effort: effort, show_thoughts: showThoughts });
    expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(saved);
});

test.each(['claude', 'makersuite', 'vertexai'].flatMap(source => ['unchanged', 'disable', 'delete', 'enable', 'invalid'].map(mode => [source, mode])))('public use_sysprompt %s %s controls system extraction without private restoration', async (source, mode) => {
    const session = await accepted(source);
    session.settings.oai_settings.use_sysprompt = mode !== 'enable';
    const prepared = buildProviderRequest(session, [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Question' }]);
    expect(prepared.use_sysprompt).toBe(mode !== 'enable');
    respond = (_req, res) => res.json(source === 'claude' ? claudeReply() : googleReply());
    let seen = 0;
    const release = registerProviderSettingsReady(record, async settings => {
        seen++; expect(settings.use_sysprompt).toBe(mode !== 'enable');
        if (mode === 'disable') settings.use_sysprompt = false;
        if (mode === 'delete') delete settings.use_sysprompt;
        if (mode === 'enable') settings.use_sysprompt = true;
        if (mode === 'invalid') settings.use_sysprompt = 'false';
    });
    try {
        const pending = runSessionCompletion(request, { ...prepared, stream: false }, record, session);
        if (mode === 'invalid') await expect(pending).rejects.toMatchObject({ code: 'validation' });
        else await expect(pending).resolves.toMatchObject({ text: 'Reply' });
    } finally { release(); }
    expect(seen).toBe(1); expect(calls).toHaveLength(mode === 'invalid' ? 0 : 1);
    if (mode !== 'invalid') {
        const body = calls[0].body, field = source === 'claude' ? 'system' : 'systemInstruction';
        if (mode === 'unchanged' || mode === 'enable') expect(JSON.stringify(body[field])).toContain('Rules');
        else { expect(body).not.toHaveProperty(field); expect(JSON.stringify(body[source === 'claude' ? 'messages' : 'contents'])).toContain('Rules'); }
        expect(body).not.toHaveProperty('use_sysprompt');
    }
    expect(prepared.use_sysprompt).toBe(mode !== 'enable');
});
test.each(['claude', 'makersuite', 'vertexai', 'openrouter'].flatMap(source => ['retain', 'disable', 'delete', 'enable', 'invalid'].map(mode => [source, mode])))('public hosted search %s %s reaches provider without restoring deleted settings', async (source, mode) => {
    const session = await accepted(source);
    session.settings.oai_settings.enable_web_search = mode !== 'enable';
    const prepared = buildProviderRequest(session, [{ role: 'user', content: 'Question' }]);
    expect(prepared.enable_web_search).toBe(mode !== 'enable');
    respond = (_req, res) => res.json(source === 'claude' ? claudeReply() : source === 'openrouter' ? { choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] } : googleReply());
    const release = registerProviderSettingsReady(record, settings => {
        expect(settings.enable_web_search).toBe(mode !== 'enable');
        if (mode === 'disable') settings.enable_web_search = false;
        if (mode === 'delete') delete settings.enable_web_search;
        if (mode === 'enable') settings.enable_web_search = true;
        if (mode === 'invalid') settings.enable_web_search = 'false';
    });
    try {
        const pending = runSessionCompletion(request, { ...prepared, stream: false }, record, session);
        if (mode === 'invalid') await expect(pending).rejects.toMatchObject({ code: 'validation' });
        else await expect(pending).resolves.toMatchObject({ text: 'Reply' });
    } finally { release(); }
    expect(calls).toHaveLength(mode === 'invalid' ? 0 : 1);
    if (mode === 'invalid') return;
    const body = calls[0].body, enabled = mode === 'retain' || mode === 'enable';
    expect(body).not.toHaveProperty('enable_web_search');
    if (source === 'openrouter') expect(body.plugins).toEqual(enabled ? [{ id: 'web' }] : []);
    else if (enabled) expect(body.tools).toEqual(source === 'claude' ? [{ type: 'web_search_20250305', name: 'web_search' }] : [{ google_search: {} }]);
    else expect(body).not.toHaveProperty('tools');
    expect(session.settings.oai_settings.enable_web_search).toBe(mode !== 'enable');
});
test.each(['openai', 'custom', 'deepseek', 'xai', 'azure_openai'])('active hosted search does not invent an unsupported %s wire control', async source => {
    const modelField = source === 'custom' ? 'custom_model' : source === 'openai' ? 'openai_model' : source === 'azure_openai' ? 'azure_openai_model' : `${source}_model`;
    writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: source, [modelField]: 'plain-model', enable_web_search: true, azure_deployment_name: 'deployment-1' } });
    const session = await prepareProviderSession(request, { source, apiurl: base, key: credential, stream: false });
    const prepared = buildProviderRequest(session, [{ role: 'user', content: 'Question' }]);
    respond = (_req, res) => res.json({ choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
    await expect(runSessionCompletion(request, prepared, record, session)).resolves.toMatchObject({ text: 'Reply' });
    expect(calls).toHaveLength(1);
    for (const field of ['enable_web_search', 'web_search', 'plugins', 'tools']) expect(calls[0].body).not.toHaveProperty(field);
});

test.each([['claude', false], ['claude', true], ['makersuite', true], ['vertexai', true]].flatMap(row => [false, true].map(incomplete => [...row, incomplete])))('hosted search transport %s stream=%s incomplete=%s retains bounded output without local tool execution or replay', async (source, stream, incomplete) => {
    const session = await accepted(source, { stream });
    session.settings.oai_settings.enable_web_search = true;
    respond = (_req, res) => {
        const text = `Grounded ${credential}`;
        if (source === 'claude') {
            const content = [
                { type: 'server_tool_use', id: 'hosted-search', name: 'web_search', input: { query: 'Question' } },
                { type: 'web_search_tool_result', tool_use_id: 'hosted-search', content: [] },
                { type: 'text', text },
            ];
            if (stream) res.type('text/event-stream').end(claudeEvents(content).slice(0, incomplete ? -1 : undefined).map(sse).join(''));
            else res.json(claudeReply(content, incomplete ? 'pause_turn' : 'end_turn'));
        } else {
            const value = googleReply([{ text }]);
            value.candidates[0].groundingMetadata = { webSearchQueries: ['Question'], groundingChunks: [{ web: { uri: 'https://example.invalid/source', title: 'Evidence' } }] };
            if (incomplete) delete value.candidates[0].finishReason;
            res.type('text/event-stream').end(sse(value));
        }
    };
    const pending = runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Question' }]), record, session);
    if (incomplete) await expect(pending).rejects.toMatchObject({ code: 'unknown' });
    else await expect(pending).resolves.toMatchObject({ text: 'Grounded [redacted]' });
    expect(record.text).toBe('Grounded [redacted]');
    expect(record.usage).toMatchObject({ promptTokens: 3, completionTokens: 4 });
    expect(record.committed).toBe(false); expect(record.toolCalls ?? []).toEqual([]); expect(calls).toHaveLength(1);
});

test('final excluded Claude model cannot authorize unsolicited hosted search through a retained public switch', async () => {
    const session = await accepted('claude', { stream: false });
    session.settings.oai_settings.enable_web_search = true;
    respond = (_req, res) => res.json(claudeReply([{ type: 'server_tool_use', id: 'unsolicited', name: 'web_search', input: { query: 'Question' } }]));
    const release = registerProviderSettingsReady(record, settings => { settings.model = 'claude-3-0-haiku'; });
    try { await expect(runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Question' }]), record, session)).rejects.toMatchObject({ code: 'unknown' }); }
    finally { release(); }
    expect(calls).toHaveLength(1); expect(calls[0].body).not.toHaveProperty('tools'); expect(record.committed).toBe(false);
});




describe('source provider body conversion', () => {
    test('keeps named schema properties while flattening Google-incompatible keywords and recursive references', () => {
        const value = { type: 'object', $defs: { item: { type: 'string', default: 'x' }, loop: { $ref: '#/$defs/loop' } }, properties: { default: { $ref: '#/$defs/item' }, additionalProperties: { type: 'number', exclusiveMinimum: 1 }, recursive: { $ref: '#/$defs/loop' } }, additionalProperties: false, const: { default: 7 } };
        expect(providerSchema(value, true)).toEqual({ type: 'object', properties: { default: { type: 'string' }, additionalProperties: { type: 'number' }, recursive: {} }, const: { default: 7 } });
        expect(value.properties.default).toEqual({ $ref: '#/$defs/item' });
        let bomb = { type: 'string' }; for (let i = 0; i < 18; i++) bomb = { anyOf: [bomb, bomb] };
        expect(() => providerSchema(bomb)).toThrow(/expansion limit/);
    });
    test.each(['claude', 'makersuite'])('transforms system, named and tool history without dropping signatures or retargeting calls (%s)', source => {
        const body = { model: source === 'claude' ? 'claude-3-5-sonnet' : 'gemini-3-pro', messages: [{ role: 'system', content: 'Rules' }, { role: 'user', name: 'Reader', content: 'Question' }, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' }, thought_signature: 'tool-sig' }] }, { role: 'tool', tool_call_id: 'c1', content: 'Found' }], tools: [tool('lookup'), tool('other')], tool_choice: { type: 'function', function: { name: 'lookup' } }, max_tokens: 200, stream: false };
        const original = structuredClone(body);
        const result = (source === 'claude' ? buildAnthropicBody : buildGoogleBody)(body, { useSystemPrompt: true });
        if (source === 'claude') {
            expect(result.system).toEqual([{ type: 'text', text: 'Rules' }]);
            expect(result.messages[1].content).toEqual([{ type: 'tool_use', id: 'c1', name: 'lookup', input: { q: 'x' } }]);
            expect(result.messages[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'c1', content: 'Found' });
            expect(result.tools.map(row => row.name)).toEqual(['lookup']); expect(result.tool_choice).toEqual({ type: 'any' });
        } else {
            expect(result.systemInstruction).toEqual({ parts: [{ text: 'Rules' }] });
            expect(result.contents[1].parts[0]).toEqual({ functionCall: { name: 'lookup', args: { q: 'x' } }, thoughtSignature: 'tool-sig' });
            expect(result.contents[2].parts[0].functionResponse).toEqual({ name: 'lookup', response: { name: 'lookup', content: 'Found' } });
            expect(result.tools[0].function_declarations.map(row => row.name)).toEqual(['lookup']); expect(result).not.toHaveProperty('toolConfig');
        }
        expect(body).toEqual(original);
    });
    test('normalizes none/required and separates Claude schema tools from native JSON output', () => {
        const body = { model: 'claude-3-5-sonnet', messages: [{ role: 'user', content: 'Q' }], tools: [tool('lookup')], max_tokens: 200 };
        expect(buildAnthropicBody({ ...body, tool_choice: 'required' }).tool_choice).toEqual({ type: 'any' });
        expect(buildGoogleBody({ ...body, tool_choice: 'none' })).not.toHaveProperty('tools');
        expect(buildGoogleBody({ ...body, tool_choice: 'required' })).not.toHaveProperty('toolConfig');
        expect(buildAnthropicBody(body, { jsonSchema: schema }).tool_choice).toEqual({ type: 'tool', name: 'answer' });
        expect(buildAnthropicBody({ ...body, model: 'claude-fable-5-1' }, { jsonSchema: schema }).output_config.format).toEqual({ type: 'json_schema', schema: schema.value });
        expect(buildGoogleBody({ ...body, model: 'gemini-2.5-flash' }, { jsonSchema: schema }).generationConfig).toMatchObject({ responseMimeType: 'application/json', responseSchema: schema.value });
    });
    test('maps source thinking budgets and modern no-sampling models', () => {
        const body = { model: 'claude-3-7-sonnet', messages: [{ role: 'user', content: 'Q' }], max_tokens: 100, temperature: 0.5, top_p: 0.9, top_k: 20, stream: false };
        expect(buildAnthropicBody(body, { reasoningEffort: 'high' })).toMatchObject({ max_tokens: 1124, thinking: { type: 'enabled', budget_tokens: 1024 } });
        expect(buildAnthropicBody(body, { reasoningEffort: 'high' })).not.toHaveProperty('temperature');
        const modern = buildGoogleBody({ ...body, model: 'gemini-3.7-flash' }, { reasoningEffort: 'min', showThoughts: true });
        expect(modern.generationConfig).toMatchObject({ thinkingConfig: { thinkingLevel: 'low', includeThoughts: true } });
        expect(modern.generationConfig).not.toHaveProperty('temperature');
    });
    test.each([buildAnthropicBody, buildGoogleBody])('rejects remote, nonimage, mismatched MIME and unknown content even beside tools (%#)', convert => {
        const invalid = [{ type: 'image_url', image_url: { url: 'https://invalid.example/image' } }, { type: 'image_url', image_url: { url: 'data:text/plain;base64,aGVsbG8=' } }, image('auto', 'image/jpeg'), image('ultra'), { type: 'image_url', image_url: { ...image().image_url, headers: {} } }, { ...image(), ignored: true }, { type: 'audio_url', audio_url: { url: image().image_url.url } }, { type: 'text', text: null }];
        for (const part of invalid) for (const role of ['system', 'user', 'assistant']) expect(() => convert({ model: 'test', messages: [{ role, content: [part], ...(role === 'assistant' ? { tool_calls: [{ id: 'c1', function: { name: 'lookup', arguments: '{}' } }] } : {}) }] }, { useSystemPrompt: true })).toThrow();
        expect(() => providerText([image()])).toThrow(/text input only/);
        expect(providerText([{ type: 'text', text: 'Before' }, { type: 'text', text: 'After' }])).toBe('BeforeAfter');
        expect(() => convert({ model: 'test', messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'lookup', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'c1', content: [image()] }] })).toThrow(/text input only/);
    });
    test.each([buildAnthropicBody, buildGoogleBody])('rejects noncanonical, oversized and excessive-pixel inline images (%#)', convert => {
        const hugeCanvas = Buffer.from(gif, 'base64'); hugeCanvas.writeUInt16LE(65_535, 6); hugeCanvas.writeUInt16LE(65_535, 8);
        const oversized = Buffer.concat([Buffer.from(png, 'base64'), Buffer.alloc(4 * 1024 * 1024)]).toString('base64');
        for (const part of [image('auto', 'image/png', `${png}=`), image('auto', 'image/png', oversized), image('auto', 'image/gif', hugeCanvas.toString('base64'))]) expect(() => convert({ model: 'test', messages: [{ role: 'user', content: [part] }] })).toThrow();
    });
    test.each([['image/png', png], ['image/gif', gif]])('Anthropic converts actual %s bytes, keeps names on text parts and preserves system/tool boundaries', (mime, data) => {
        const messages = [{ role: 'system', content: 'Rules' }, { role: 'system', name: 'example_user', content: [image('low', mime, data), { type: 'text', text: 'Before' }, { type: 'text', text: 'After' }] }, { role: 'assistant', content: [image('high', mime, data), { type: 'text', text: 'Calling' }], tool_calls: [{ id: 'c1', function: { name: 'lookup', arguments: '{}' } }] }, { role: 'tool', name: 'lookup', tool_call_id: 'c1', content: 'Found' }, { role: 'user', name: 'example_assistant', content: [{ type: 'text', text: 'Member: Existing' }, image('auto', mime, data), { type: 'text', text: 'Later' }] }];
        const original = structuredClone(messages);
        const result = buildAnthropicBody({ model: 'claude-3-5-sonnet', messages, tools: [tool('lookup')] }, { useSystemPrompt: true, userName: 'Reader', charName: 'Aria', groupNames: ['Member'] });
        const native = { type: 'image', source: { type: 'base64', media_type: mime, data } };
        expect(result.system).toEqual([{ type: 'text', text: 'Rules' }]);
        expect(result.messages).toEqual([{ role: 'user', content: [native, { type: 'text', text: 'Reader: Before' }, { type: 'text', text: 'Reader: After' }] }, { role: 'assistant', content: [{ type: 'text', text: 'Calling' }, { type: 'tool_use', id: 'c1', name: 'lookup', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'Found' }, native, { type: 'text', text: 'Member: Existing' }, native, { type: 'text', text: 'Aria: Later' }] }]);
        expect(Buffer.from(result.messages[0].content[0].source.data, 'base64')).toEqual(Buffer.from(data, 'base64'));
        expect(messages).toEqual(original);
    });
    test('Anthropic moves an assistant-only image into a new user turn without losing it', () => {
        const result = buildAnthropicBody({ model: 'claude-3-5-sonnet', messages: [{ role: 'assistant', content: [image()] }] });
        expect(result.messages).toEqual([{ role: 'assistant', content: [{ type: 'text', text: '\u200b' }] }, { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }] }]);
    });
    test.each(['gemini-3-pro', 'gemini-2.5-pro'])('Google maps detail only for supported models without reordering media or losing signatures/tools (%s)', model => {
        const media = detail => ({ inlineData: { mimeType: 'image/png', data: png }, ...(/gemini-3/.test(model) && (detail === 'low' || detail === 'high') ? { mediaResolution: { level: `media_resolution_${detail}` } } : {}) });
        const messages = [{ role: 'system', content: 'Rules' }, { role: 'system', name: 'example_user', content: [image('low'), { type: 'text', text: 'First' }] }, { role: 'user', name: 'Reader', content: [{ type: 'text', text: 'Before' }, image('high'), { type: 'text', text: 'After' }, image('auto'), { type: 'image_url', image_url: { url: image().image_url.url } }] }, { role: 'assistant', reasoning_signature: 'saved-text', content: [{ type: 'text', text: 'Thinking' }, image('auto')], tool_calls: [{ id: 'c1', function: { name: 'lookup', arguments: '{}' }, thought_signature: 'saved-tool' }] }, { role: 'tool', name: 'lookup', tool_call_id: 'c1', content: 'Found' }];
        const original = structuredClone(messages);
        const result = buildGoogleBody({ model, messages }, { useSystemPrompt: true });
        expect(result.systemInstruction).toEqual({ parts: [{ text: 'Rules' }] });
        expect(result.contents).toEqual([{ role: 'user', parts: [media('low'), { text: 'User: First' }, { text: 'Reader: Before' }, media('high'), { text: 'Reader: After' }, media('auto'), media(undefined)] }, { role: 'model', parts: [{ text: 'Thinking', thoughtSignature: 'saved-text' }, media('auto'), { functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'saved-tool' }] }, { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: { name: 'lookup', content: 'Found' } } }] }]);
        expect(Buffer.from(result.contents[0].parts[0].inlineData.data, 'base64')).toEqual(Buffer.from(png, 'base64'));
        expect(messages).toEqual(original);
    });
    test('Google derives non-PNG MIME and bytes from the validated inline image', () => {
        const result = buildGoogleBody({ model: 'gemini-3-pro', messages: [{ role: 'user', content: [image('low', 'image/gif', gif)] }] });
        expect(result.contents[0].parts).toEqual([{ inlineData: { mimeType: 'image/gif', data: gif }, mediaResolution: { level: 'media_resolution_low' } }]);
    });
    test.each([buildAnthropicBody, buildGoogleBody])('keeps existing text-array joining, names and tool-only history semantics (%#)', convert => {
        const result = convert({ model: 'test', messages: [{ role: 'system', content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] }, { role: 'user', name: 'Reader', content: [{ type: 'text', text: 'C' }, { type: 'text', text: 'D' }] }, { role: 'assistant', content: 'Previously ignored tool text', tool_calls: [{ id: 'c1', function: { name: 'lookup', arguments: '{}' } }] }], tools: [tool('lookup')] }, { useSystemPrompt: true });
        if (convert === buildAnthropicBody) {
            expect(result.system).toEqual([{ type: 'text', text: 'AB' }]);
            expect(result.messages[0].content).toEqual([{ type: 'text', text: 'Reader: CD' }]);
            expect(result.messages[1].content).toEqual([{ type: 'tool_use', id: 'c1', name: 'lookup', input: {} }]);
        } else {
            expect(result.systemInstruction).toEqual({ parts: [{ text: 'AB' }] });
            expect(result.contents[0].parts).toEqual([{ text: 'Reader: CD' }]);
            expect(result.contents[1].parts).toEqual([{ functionCall: { name: 'lookup', args: {} } }]);
        }
    });
    test('Google image-model assistant parts retain text signatures and add required image continuation signatures', () => {
        const result = buildGoogleBody({ model: 'gemini-3-pro-image', messages: [{ role: 'assistant', reasoning_signature: 'saved', content: [{ type: 'text', text: 'Before' }, image(), { type: 'text', text: 'After' }] }] });
        expect(result.contents[0].parts).toEqual([{ text: 'Before', thoughtSignature: 'saved' }, { inlineData: { mimeType: 'image/png', data: png }, mediaResolution: { level: 'media_resolution_high' }, thoughtSignature: 'skip_thought_signature_validator' }, { text: 'After', thoughtSignature: 'saved' }]);
    });
});

test.each([undefined, true])('honors explicit Google Helper reasoning over captured show_thoughts=false (include_reasoning=%s)', async includeReasoning => {
    writeSettings({ root }, { main_api: 'openai', oai_settings: {
        chat_completion_source: 'makersuite', google_model: 'gemini-2.5-flash',
        show_thoughts: false, reasoning_effort: 'high', openai_max_tokens: 200,
    } });
    const session = await prepareProviderSession(request, { source: 'makersuite', apiurl: base, key: credential, stream: false });
    const providerRequest = buildProviderRequest(session, [{ role: 'user', content: 'Question' }]);
    if (includeReasoning) providerRequest.include_reasoning = true;
    respond = (_req, res) => res.json(googleReply());
    await expect(runSessionCompletion(request, providerRequest, record, session)).resolves.toMatchObject({ text: 'Reply' });
    expect(calls).toHaveLength(1);
    expect(calls[0].body.generationConfig.thinkingConfig.includeThoughts).toBe(includeReasoning ?? false);
});

describe('provider wire terminal validation', () => {
    test.each([false, true])('retains Claude text, reasoning, signature and partial usage (stream=%s)', streaming => {
        const { wire, reduced } = decoder('claude');
        const blocks = [{ type: 'thinking', thinking: 'Plan', signature: 'signed' }, { type: 'text', text: '你好 Reply' }];
        if (streaming) { const text = claudeEvents(blocks).map(sse).join(''); for (let i = 0; i < text.length; i += 7) wire.push(text.slice(i, i + 7)); wire.push('', true); }
        else wire.oneShot(claudeReply(blocks));
        expect(reduced).toMatchObject({ completed: true, text: '你好 Reply', reasoning: 'Plan', usage: { prompt_tokens: 3, completion_tokens: 4 } });
        expect(reduced.usage).not.toHaveProperty('total_tokens'); expect(record.reasoningSignature).toBe('signed');
    });
    test('joins Claude indexed JSON fragments and treats a forced schema call as JSON text, not execution', () => {
        const { wire, reduced } = decoder('claude', { jsonSchema: schema });
        const events = claudeEvents([{ type: 'tool_use', id: 'schema', name: 'answer', input: {} }], 'tool_use');
        events.splice(2, 0, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"answer":' } }, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"ok"}' } });
        wire.push(events.map(sse).join(''), true);
        expect(reduced.text).toBe('{"answer":"ok"}'); expect(reduced.validatedToolCalls()).toEqual([]); expect(reduced.finishReason).toBe('stop');
    });
    test.each(['missing-start', 'missing-stop', 'open-block', 'sparse-block', 'duplicate-block', 'mismatched-delta', 'malformed-json', 'conflicting-reason', 'after-stop', 'oversized-signature'])('rejects malformed Claude streams (%s)', mode => {
        const { wire } = decoder('claude');
        const events = claudeEvents();
        if (mode === 'missing-start') events.shift();
        if (mode === 'missing-stop') events.pop();
        if (mode === 'open-block') events.splice(2, 1);
        if (mode === 'sparse-block') events[1].index = 1;
        if (mode === 'duplicate-block') events.splice(2, 0, events[1]);
        if (mode === 'mismatched-delta') events.splice(2, 0, { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'bad' } });
        if (mode === 'malformed-json') { events[1].content_block = { type: 'tool_use', id: 'c', name: 'lookup', input: {} }; events.splice(2, 0, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{' } }); }
        if (mode === 'conflicting-reason') events.splice(4, 0, { type: 'message_delta', delta: { stop_reason: 'max_tokens' } });
        if (mode === 'after-stop') events.push({ type: 'ping' });
        if (mode === 'oversized-signature') events[1].content_block = { type: 'thinking', thinking: 'Plan', signature: 'x'.repeat(65_537) };
        expect(() => wire.push(events.map(sse).join(''), true)).toThrow();
    });
    test('does not conflate Google function parts whose chunk-local indexes restart', () => {
        const { wire, reduced } = decoder('makersuite');
        wire.push(sse({ candidates: [{ index: 0, content: { parts: [{ functionCall: { name: 'lookup', args: { q: 'a' } }, thoughtSignature: 'sig-a' }] } }] }));
        wire.push(sse(googleReply([{ functionCall: { name: 'lookup', args: { q: 'b' } }, thoughtSignature: 'sig-b' }])));
        wire.push(sse({ usageMetadata: { totalTokenCount: 9 } }), true);
        const calls = reduced.validatedToolCalls();
        expect(calls.map(call => JSON.parse(call.function.arguments))).toEqual([{ q: 'a' }, { q: 'b' }]);
        expect(calls[0].id).not.toBe(calls[1].id); expect(calls.map(call => call.thought_signature)).toEqual(['sig-a', 'sig-b']);
        expect(reduced.finishReason).toBe('tool_calls'); expect(reduced.usage.total_tokens).toBe(9);
    });
    test.each([false, true])('ignores alternate Google candidates and preserves text thought signatures (stream=%s)', streaming => {
        const { wire, reduced } = decoder('makersuite');
        const reply = googleReply([{ text: 'Plan', thought: true }, { text: 'Answer', thoughtSignature: 'text-signature' }]);
        reply.candidates.unshift({ index: 1, content: { parts: [{ text: 'Wrong' }] }, finishReason: 'STOP' });
        if (streaming) wire.push(sse(reply), true); else wire.oneShot(reply);
        expect(reduced).toMatchObject({ text: 'Answer', reasoning: 'Plan', completed: true }); expect(record.reasoningSignature).toBe('text-signature');
    });
    test.each(['missing-reason', 'blocked', 'no-candidate', 'string-args', 'empty-name', 'duplicate-id', 'unknown-reason', 'conflicting-reason', 'after-finish', 'oversized-signature', 'malformed-sse'])('rejects malformed Google output (%s)', mode => {
        const { wire } = decoder('makersuite');
        const reply = googleReply(); let tail = '';
        if (mode === 'missing-reason') delete reply.candidates[0].finishReason;
        if (mode === 'blocked') reply.promptFeedback = { blockReason: 'SAFETY' };
        if (mode === 'no-candidate') { reply.candidates = []; delete reply.usageMetadata; }
        if (mode === 'string-args' || mode === 'empty-name') reply.candidates[0].content.parts = [{ functionCall: { name: mode === 'empty-name' ? '' : 'lookup', args: mode === 'string-args' ? '{}' : {} } }];
        if (mode === 'duplicate-id') reply.candidates[0].content.parts = [1, 2].map(() => ({ functionCall: { id: 'same', name: 'lookup', args: {} } }));
        if (mode === 'unknown-reason') reply.candidates[0].finishReason = 'OTHER';
        if (mode === 'conflicting-reason') tail = sse({ candidates: [{ index: 0, finishReason: 'MAX_TOKENS' }] });
        if (mode === 'after-finish') tail = sse(googleReply([{ text: 'Late' }]));
        if (mode === 'oversized-signature') reply.candidates[0].content.parts[0].thoughtSignature = 'x'.repeat(65_537);
        if (mode === 'malformed-sse') tail = 'data: {\n\n';
        expect(() => wire.push(sse(reply) + tail, true)).toThrow();
    });
});

describe('managed foreign-wire transport', () => {
    test.each(['claude', 'makersuite'].flatMap(source => [false, true].map(stream => [source, stream])))('captures connection/key privately and dispatches once (%s, stream=%s)', async (source, stream) => {
        const session = await accepted(source, { stream });
        const prepared = buildProviderRequest(session, [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Question' }]);
        writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_url: 'http://127.0.0.1:1', proxy_password: 'changed', claude_model: 'changed' } });
        respond = (_req, res) => stream ? res.type('text/event-stream').end(source === 'claude' ? claudeEvents().map(sse).join('') : sse(googleReply())) : res.json(source === 'claude' ? claudeReply() : googleReply());
        await expect(runSessionCompletion(request, prepared, record, session)).resolves.toMatchObject({ text: 'Reply', usage: { prompt_tokens: 3, completion_tokens: 4 } });
        expect(calls).toHaveLength(1); expect(calls[0].headers.authorization).toBeUndefined();
        expect(calls[0].headers[source === 'claude' ? 'x-api-key' : 'x-goog-api-key']).toBe(credential);
        expect(calls[0].url).not.toContain(credential); expect(JSON.stringify(session)).not.toContain(credential); expect(JSON.stringify(snapshot(record))).not.toContain(credential);
        expect(calls[0].url).toBe(source === 'claude' ? '/messages' : `/v1beta/models/gemini-2.5-flash:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`);
        expect(source === 'claude' ? calls[0].body.model : prepared.model).not.toBe('wrong-model');
    });
    test.each(['openrouter', 'deepseek', 'xai', 'azure_openai', 'vertexai'].flatMap(source => [false, true].map(stream => [source, stream])))('captures added source endpoint/auth privately and preserves bounded output (%s, stream=%s)', async (source, stream) => {
        const session = await accepted(source, { stream });
        const prepared = buildProviderRequest(session, [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Question' }]);
        writeSettings({ root }, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_url: 'http://127.0.0.1:1', proxy_password: 'changed', azure_deployment_name: 'changed', azure_api_version: '2024-01-01' } });
        respond = (_req, res) => {
            const value = source === 'vertexai' ? googleReply([{ text: 'Plan', thought: true }, { text: 'Reply', thoughtSignature: credential }]) : { choices: [{ index: 0, message: { content: 'Reply', reasoning_content: 'Plan', ...(source === 'openrouter' ? { reasoning_details: [{ type: 'reasoning.encrypted', data: credential }] } : {}) }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 4 } };
            return stream ? res.type('text/event-stream').end(sse(value) + (source === 'vertexai' ? '' : 'data: [DONE]\n\n')) : res.json(value);
        };
        const result = await runSessionCompletion(request, prepared, record, session);
        expect(result).toMatchObject({ text: 'Reply', reasoning: 'Plan', usage: { prompt_tokens: 3, completion_tokens: 4 } });
        if (source === 'openrouter' || source === 'vertexai') expect(result.reasoningSignature).toBe('[redacted]');
        expect(calls).toHaveLength(1);
        expect(calls[0].headers[source === 'azure_openai' ? 'api-key' : 'authorization']).toBe(source === 'azure_openai' ? credential : `Bearer ${credential}`);
        expect(calls[0].url).toBe(source === 'azure_openai' ? '/openai/deployments/deployment-1/chat/completions?api-version=2025-01-01-preview' : source === 'vertexai' ? `/v1/publishers/google/models/gemini-2.5-flash:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}` : '/chat/completions');
        if (source === 'azure_openai') expect(calls[0].body).not.toHaveProperty('model');
        else if (source !== 'vertexai') expect(calls[0].body.model).toBe(prepared.model);
        expect(calls[0].url).not.toContain(credential); expect(JSON.stringify(session)).not.toContain(credential); expect(JSON.stringify(snapshot(record))).not.toContain(credential);
    });
    test.each(['claude', 'makersuite', 'openrouter', 'deepseek', 'xai', 'azure_openai', 'vertexai'])('never sends a saved key to an explicit alternate endpoint (%s)', async source => {
        const session = await accepted(source, { source, apiurl: base, stream: false });
        respond = (_req, res) => res.json(source === 'claude' ? claudeReply() : source === 'makersuite' || source === 'vertexai' ? googleReply() : { choices: [{ index: 0, message: { content: 'Reply' }, finish_reason: 'stop' }] });
        await runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Q' }]), record, session);
        for (const name of ['authorization', 'x-api-key', 'x-goog-api-key', 'api-key']) expect(calls[0].headers[name]).toBeUndefined();
    });
    test.each(['claude', 'makersuite'])('retains a complete one-shot reply beyond SSE-event size without truncation (%s)', async source => {
        const session = await accepted(source, { stream: false });
        const text = 'Bounded complete reply: ' + '界'.repeat(360000) + ' END';
        respond = (_req, res) => res.json(source === 'claude' ? claudeReply([{ type: 'text', text }]) : googleReply([{ text }]));
        const result = await runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Q' }]), record, session);
        expect(result.text).toBe(text); expect(snapshot(record).text).toBe(text); expect(calls).toHaveLength(1);
    });
    test.each(['claude', 'makersuite'])('rejects unexpected JSON for an admitted streaming call instead of replaying (%s)', async source => {
        const session = await accepted(source, { stream: true });
        respond = (_req, res) => res.json(source === 'claude' ? claudeReply() : googleReply());
        await expect(runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Q' }]), record, session)).rejects.toMatchObject({ code: 'unknown' });
        expect(calls).toHaveLength(1); expect(record.committed).toBe(false);
    });
    test.each(['claude', 'makersuite'])('retains partial text and redacted usage on incomplete streams without replay (%s)', async source => {
        const session = await accepted(source, { stream: true });
        respond = (_req, res) => {
            const events = source === 'claude' ? claudeEvents([{ type: 'text', text: `Partial ${credential}` }]).slice(0, 3) : [{ candidates: [{ index: 0, content: { parts: [{ text: `Partial ${credential}` }] } }], usageMetadata: { promptTokenCount: 3 } }];
            res.type('text/event-stream').end(events.map(sse).join(''));
        };
        await expect(runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Q' }]), record, session)).rejects.toMatchObject({ code: 'unknown' });
        expect(record.text).toBe('Partial [redacted]'); expect(record.committed).toBe(false); expect(record.usage).toMatchObject({ promptTokens: 3 }); expect(calls).toHaveLength(1);
    });
    test.each(['claude', 'makersuite', 'openrouter', 'deepseek', 'xai', 'azure_openai', 'vertexai'])('redacts HTTP errors and never follows redirects (%s)', async source => {
        const session = await accepted(source);
        respond = (_req, res) => res.status(302).set('Location', '/should-not-replay').send(`${credential} private-loopback-capability`);
        await expect(runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Q' }]), record, session)).rejects.toMatchObject({ code: 'provider', message: 'HTTP 302: [redacted] [redacted]' });
        expect(calls).toHaveLength(1);
    });
    test('cancellation before dispatch preserves the admitted barrier and sends no request', async () => {
        const session = await accepted('claude'); cancel(record);
        await expect(runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Q' }]), record, session)).resolves.toMatchObject({ text: '' });
        expect(calls).toEqual([]);
    });
    test('persists and restores redacted reasoning signatures without redispatch', async () => {
        const session = await accepted('makersuite', { stream: false });
        respond = (_req, res) => res.json(googleReply([{ text: 'Reasoning', thought: true }, { text: 'Answer', thoughtSignature: credential }]));
        await expect(runSessionCompletion(request, buildProviderRequest(session, [{ role: 'user', content: 'Q' }]), record, session)).resolves.toMatchObject({ reasoningSignature: '[redacted]' });
        persistGeneration({ root }, record); clearGenerations();
        expect(getGenerationByClient('wire-case', 'wire-owner', { root }).reasoningSignature).toBe('[redacted]'); expect(calls).toHaveLength(1);
        expect(fs.readFileSync(path.join(root, 'api-v1-generations', `${record.requestId}.json`), 'utf8')).not.toContain(credential);
    });
});
