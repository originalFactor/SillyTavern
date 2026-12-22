import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import realFetch, { Headers } from 'node-fetch';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { setConfigFilePath } from '../dist/src/util.js';
import { serverDirectory } from '../dist/src/server-directory.js';
import { cancel, clearGenerations, createGeneration, snapshot, subscribeGenerationProgress } from '../dist/src/headless/generation-store.js';
import { buildTextProviderRequest, textProviderModel } from '../dist/src/headless/provider-text-settings.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';

let root, server, base, route, requests, record, adapter;
let sourceTokenizerModel, readBrowserMacroContext, checkProviderStatus, invalidateProviderStatus, readScriptProviderObservation, readSettings;
const secret = 'private-text-vault-key-12345';
// Fixed hosted origins remain fixed in production. The test transport forwards
// their actual wire path/body/headers to a real loopback HTTP server.
await jest.unstable_mockModule('node-fetch', () => ({
    Headers,
    default: (url, options) => {
        const target = new URL(url);
        const destination = target.hostname === '127.0.0.1' ? String(url) : base + target.pathname + target.search;
        return realFetch(destination, options);
    },
}));
beforeAll(async () => {
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    adapter = await import('../dist/src/headless/provider-text.js');
    ({ sourceTokenizerModel } = await import('../dist/src/headless/tavern-helper-context.js'));
    ({ readBrowserMacroContext } = await import('../dist/src/headless/tavern-helper-browser-macro-context.js'));
    ({ checkProviderStatus, invalidateProviderStatus, readScriptProviderObservation } = await import('../dist/src/headless/provider-status.js'));
    ({ readSettings } = await import('../dist/src/headless/session.js'));
});
beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-text-provider-'));
    requests = [];
    record = createGeneration({ handle: 'text-provider-test', clientRequestId: 'test', characterId: 'a', chatId: 'c', type: 'normal' }).record;
    const app = express();
    app.use(express.json());
    app.use((req, res) => { requests.push({ path: req.path, method: req.method, body: req.body, headers: req.headers }); route(req, res); });
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => {
    clearGenerations();
    invalidateProviderStatus({ directories: { root } });
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
});
const request = () => ({ user: { directories: { root }, profile: { handle: 'text-provider-test' } }, headers: { authorization: 'native-capability-private' } });
function save(main = 'textgenerationwebui', api = 'ooba', extra = {}) {
    const settings = { main_api: main, amount_gen: 90, max_context: 2048,
        kai_settings: { api_server: base + '/api', preset_settings: 'Default', temp: 0.65, seed: 7 },
        nai_settings: { model_novel: 'kayra-v1', temperature: 1.1 },
        horde_settings: { models: ['model-a'], trusted_workers_only: true, auto_adjust_response_length: false, auto_adjust_context_length: false },
        textgenerationwebui_settings: { type: api, temp: 0.65, seed: 7, server_urls: { [api]: base }, custom_model: 'model-a', vllm_model: 'model-a', ollama_model: 'model-a', generic_model: 'model-a', tabby_model: 'model-a', n: 1 }, ...extra };
    fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify(settings));
    fs.writeFileSync(path.join(root, 'secrets.json'), JSON.stringify(Object.fromEntries(['novel', 'horde', api].map(name => ['api_key_' + name, [{ active: true, value: secret }]]))));
    return settings;
}
async function complete(options = {}, overrides = {}, type = 'normal', hook) {
    const session = await adapter.prepareTextProviderSession(request(), options);
    const body = adapter.textProviderRequest(session, 'Full text prompt', overrides, type);
    return { session, body, result: await adapter.runTextCompletion(request(), body, record, session, hook) };
}
const event = value => `data: ${JSON.stringify(value)}\n\n`;

// The fixed OpenRouter URL is forwarded by this file's existing loopback transport.
describe('source Text Completion OpenRouter model selection', () => {
    test.each([
        ['Llama2', 'vendor/model', 'llama'], ['Llama3', 'vendor/model', 'llama3'],
        ['Mistral', 'vendor/model', 'mistral'], ['Yi', 'vendor/model', 'yi'],
        ['Gemini', 'vendor/model', 'gemma'], ['Qwen', 'vendor/model', 'qwen2'],
        ['Cohere', 'cohere/command-a', 'command-a'], ['Cohere', 'cohere/command-r', 'command-r'],
        ['unknown', 'vendor/model', 'claude'],
    ])('uses observed %s architecture of %s in native and browser snapshot consumers', async (architecture, model, expected) => {
        const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([name, value]) => [name, path.join(root, value)]));
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        directories.root = root;
        save('textgenerationwebui', 'openrouter', {
            oai_settings: { chat_completion_source: 'custom', custom_model: 'saved-custom', openrouter_model: 'anthropic/claude-3' },
            textgenerationwebui_settings: { type: 'openrouter', openrouter_model: model },
        });
        const settings = readSettings({ root });
        const session = { directories, settings };
        route = (_req, res) => res.json({ data: [{ id: model, architecture: { tokenizer: architecture }, private: secret }] });
        expect(sourceTokenizerModel(session, settings)).toBe('claude');
        expect(requests).toEqual([]);
        expect((await checkProviderStatus(session)).state).toBe('valid');
        expect(sourceTokenizerModel(session, settings)).toBe(expected);
        expect((await readBrowserMacroContext(session, {})).tokenizerModel).toBe(expected);
        expect(readScriptProviderObservation({ ...session, directories: { ...directories, root: root + '-other' } }, settings)).toBeUndefined();
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({ method: 'GET', path: '/api/v1/models' });
        expect(JSON.stringify(await readBrowserMacroContext(session, {}))).not.toContain(secret);
    });

    test.each(['expired', 'key', 'settings', 'failed', 'invalidated'])('drops observed architecture on %s without an implicit request', async mode => {
        save('textgenerationwebui', 'openrouter', {
            oai_settings: { chat_completion_source: 'custom', custom_model: 'saved-custom', openrouter_model: 'openai/gpt-4o' },
            textgenerationwebui_settings: { type: 'openrouter', openrouter_model: 'vendor/model' },
        });
        const settings = readSettings({ root });
        const session = { directories: { root }, settings };
        route = (_req, res) => res.json({ data: [{ id: 'vendor/model', architecture: { tokenizer: 'Mistral' } }] });
        const status = await checkProviderStatus(session);
        expect(sourceTokenizerModel(session, settings)).toBe('mistral');
        let clock;
        try {
            if (mode === 'expired') clock = jest.spyOn(Date, 'now').mockReturnValue(status.checkedAt + 300_000);
            if (mode === 'key') fs.writeFileSync(path.join(root, 'secrets.json'), JSON.stringify({ api_key_openrouter: [{ active: true, value: 'rotated-key' }] }));
            if (mode === 'settings') settings.textgenerationwebui_settings.openrouter_model = 'vendor/changed';
            if (mode === 'invalidated') invalidateProviderStatus(session);
            if (mode === 'failed') {
                route = (_req, res) => res.status(500).end(secret);
                await expect(checkProviderStatus(session)).rejects.toMatchObject({ code: 'provider' });
            }
            const count = requests.length;
            expect(sourceTokenizerModel(session, settings)).toBe('gpt-4o');
            expect(readScriptProviderObservation(session, settings)).toBeUndefined();
            expect(requests).toHaveLength(count);
        } finally { clock?.mockRestore(); }
    });

    test.each([
        ['openai', 'gpt-4.1', 'gpt-4.1'], ['azure_openai', '', 'gpt-3.5-turbo'],
        ['deepseek', 'deepseek-chat', 'deepseek'], ['custom', 'saved-custom', 'mistral'],
        ['cohere', 'command-a', 'mistral'],
    ])('preserves source %s priority before or after the text catalog', async (source, model, expected) => {
        save('textgenerationwebui', 'openrouter', {
            oai_settings: { chat_completion_source: source, [source + '_model']: model, openrouter_model: 'vendor/unknown' },
            textgenerationwebui_settings: { type: 'openrouter', openrouter_model: 'vendor/model' },
        });
        const settings = readSettings({ root });
        const session = { directories: { root }, settings };
        route = (_req, res) => res.json({ data: [{ id: 'vendor/model', architecture: { tokenizer: 'Mistral' } }] });
        await checkProviderStatus(session);
        expect(sourceTokenizerModel(session, settings)).toBe(expected);
        invalidateProviderStatus(session);
        expect(sourceTokenizerModel(session, settings)).toBe(source === 'custom' ? model : source === 'cohere' ? 'command-a' : expected);
        expect(requests).toHaveLength(1);
    });
});

describe('saved text backend loopback wires', () => {
    test.each(['ooba', 'vllm', 'aphrodite', 'tabby', 'koboldcpp', 'generic', 'mancer', 'togetherai', 'infermaticai', 'dreamgen', 'openrouter', 'featherless', 'huggingface'])('sends a full text completion prompt using saved %s sampling', async api => {
        save('textgenerationwebui', api);
        route = (_req, res) => res.json({ choices: [{ text: 'reply' }], usage: { prompt_tokens: 11, completion_tokens: 2 } });
        const { session, body, result } = await complete({}, { maxTokens: 37, topP: 0.8 });
        expect(result).toMatchObject({ text: 'reply', reasoning: '', usage: { promptTokens: 11, completionTokens: 2 } });
        expect(requests[0].body).toMatchObject({ prompt: 'Full text prompt', max_tokens: 37, top_p: 0.8, temperature: 0.65 });
        expect(requests[0].body).not.toHaveProperty('messages');
        expect(requests[0].body).not.toHaveProperty('maxTokens');
        expect(JSON.stringify({ session, body, result })).not.toContain(secret);
        expect(JSON.stringify({ session, body, result })).not.toContain(base);
        expect(requests).toHaveLength(1);
    });
    test('previews without a connection and preserves caller prompt verbatim', () => {
        const prompt = 'User mentions localhost and Bearer abc plus https://example.invalid';
        const body = adapter.textProviderRequest({ settings: { main_api: 'kobold' } }, prompt);
        expect(body.prompt).toBe(prompt);
        expect(requests).toEqual([]);
    });
    test('races a hung lifecycle hook against cancellation without dispatch', async () => {
        save();
        const pending = complete({}, {}, 'normal', () => new Promise(() => {}));
        setTimeout(() => cancel(record), 10);
        await pending;
        expect(requests).toEqual([]);
    });
    test('rejects final event connection fields and missing prompt before dispatch', async () => {
        save();
        const session = await adapter.prepareTextProviderSession(request());
        for (const mutation of [{ main_api: 'openai' }, { api_type: 'generic' }, { api_server: base }, { Authorization: secret }, { prompt: null }]) {
            const body = { ...adapter.textProviderRequest(session, 'text'), ...mutation };
            await expect(adapter.runTextCompletion(request(), body, record, session)).rejects.toBeDefined();
        }
        expect(requests).toEqual([]);
    });
    test('maps Kobold strict body and results without leaking connection', async () => {
        save('kobold');
        route = (_req, res) => res.json({ results: [{ text: 'kobold reply' }] });
        const { result } = await complete({}, { stop: ['User:'], maxTokens: 42 });
        expect(requests[0]).toMatchObject({ path: '/api/v1/generate', body: { prompt: 'Full text prompt', max_length: 42, max_context_length: 2048, temperature: 0.65, sampler_seed: 7, stop_sequence: ['User:'], use_memory: false } });
        expect(requests[0].body).not.toHaveProperty('main_api');
        expect(result.text).toBe('kobold reply');
    });
    test('maps NovelAI parameters, model defaults and actual one-shot envelope', async () => {
        save('novel');
        route = (_req, res) => res.json({ output: 'novel reply', metadata: secret });
        const { result } = await complete({ retainResponse: true }, { maxTokens: 51 });
        expect(requests[0]).toMatchObject({ path: '/ai/generate', headers: { authorization: `Bearer ${secret}` }, body: { input: 'Full text prompt', model: 'kayra-v1', parameters: { max_length: 51, temperature: 1.1, use_string: true, return_full_text: false } } });
        expect(requests[0].body.parameters.bad_words_ids).toContainEqual([49356]);
        expect(result).toMatchObject({ text: 'novel reply', response: { output: 'novel reply', metadata: '[redacted]' } });
    });
    test('uses Ollama raw text options rather than chat messages', async () => {
        save('textgenerationwebui', 'ollama');
        route = (_req, res) => res.json({ response: 'ollama reply', done: true, prompt_eval_count: 9, eval_count: 3 });
        const { result } = await complete({}, { maxTokens: 31 });
        expect(requests[0]).toMatchObject({ path: '/api/generate', body: { model: 'model-a', raw: true, stream: false, prompt: 'Full text prompt', options: { num_predict: 31, num_ctx: 2048, seed: 7 } } });
        expect(result.usage).toMatchObject({ promptTokens: 9, completionTokens: 3 });
    });
    test('uses llama.cpp content response and n_predict sampler alias', async () => {
        save('textgenerationwebui', 'llamacpp');
        route = (_req, res) => res.json({ content: 'llama reply', stop: true, timings: { prompt_n: 7, predicted_n: 2 } });
        const { result } = await complete({}, { maxTokens: 29 });
        expect(requests[0]).toMatchObject({ path: '/completion', body: { n_predict: 29, cache_prompt: true, repeat_penalty: 1.2 } });
        expect(result.text).toBe('llama reply');
    });
    test('submits Horde exactly once and polls only its submitted ID', async () => {
        save('koboldhorde');
        let polls = 0;
        route = (req, res) => {
            if (req.method === 'POST') return res.json({ id: 'job-1' });
            polls++;
            res.json(polls === 1 ? { done: false } : { done: true, generations: [{ text: 'horde reply' }] });
        };
        const { result } = await complete();
        expect(result.text).toBe('horde reply');
        expect(requests.filter(item => item.method === 'POST')).toHaveLength(1);
        expect(requests.map(item => item.path)).toEqual(['/api/v2/generate/text/async', '/api/v2/generate/text/status/job-1', '/api/v2/generate/text/status/job-1']);
        expect(requests[0].body).toMatchObject({ prompt: 'Full text prompt', models: ['model-a'], trusted_workers: true, params: { n: 1, max_length: 90, frmtadsnsp: false } });
    });
});

describe('text terminal safety and admitted authority', () => {
    test.each([
        ['kobold', 'ooba', event({ token: 'part' }) + event({ token: '', finish_reason: 'length' })],
        ['textgenerationwebui', 'ooba', event({ choices: [{ text: 'part' }] }) + 'data: [DONE]\n\n'],
        ['textgenerationwebui', 'llamacpp', event({ content: 'part', stop: true })],
        ['textgenerationwebui', 'ollama', JSON.stringify({ response: 'part', done: false }) + '\n' + JSON.stringify({ response: '', done: true }) + '\n'],
    ])('accepts actual terminal markers for %s/%s', async (main, api, wire) => {
        save(main, api);
        route = (_req, res) => res.type(api === 'ollama' ? 'application/x-ndjson' : 'text/event-stream').end(wire);
        const progress = [];
        const unsubscribe = subscribeGenerationProgress(record, text => progress.push(text));
        const { result } = await complete({ stream: true });
        unsubscribe();
        expect(progress).toContain('part');
        expect(result.text).toBe('part');
        expect(record.text).toBe('part');
    });
    test.each(['kobold', 'novel', 'textgenerationwebui'])('keeps partial journal and rejects bare EOF for %s', async main => {
        save(main);
        route = (_req, res) => res.type('text/event-stream').end(event(main === 'textgenerationwebui' ? { choices: [{ text: 'partial' }] } : { token: 'partial' }));
        await expect(complete({ stream: true })).rejects.toMatchObject({ code: 'unknown' });
        expect(record.text).toBe('partial');
        expect(snapshot(record).text).toBe('partial');
        expect(requests).toHaveLength(1);
    });
    test.each([302, 429, 500])('does not redirect or retry HTTP %s and redacts provider details', async status => {
        save();
        route = (_req, res) => res.status(status).set('Location', base + '/must-not-run').send(`${secret} ${base} Bearer private-http-token`);
        let error;
        try { await complete(); } catch (value) { error = value; }
        expect(error).toMatchObject({ code: 'provider' });
        expect(error.message).not.toContain(secret);
        expect(error.message).not.toContain(base);
        expect(error.message).not.toContain('private-http-token');
        expect(requests).toHaveLength(1);
    });
    test('redacts secrets split between SSE events before they enter journal', async () => {
        save();
        const progress = [];
        const unsubscribe = subscribeGenerationProgress(record, text => progress.push(text));
        route = (_req, res) => res.type('text/event-stream').end(event({ choices: [{ text: secret.slice(0, 12) }] }) + event({ choices: [{ text: secret.slice(12) + ' reply' }] }) + 'data: [DONE]\n\n');
        const { result } = await complete({ stream: true });
        unsubscribe();
        expect(progress).toContain('[redacted] reply');
        expect(progress.join('')).not.toContain(secret);
        expect(result.text).toBe('[redacted] reply');
        expect(JSON.stringify(snapshot(record))).not.toContain(secret);
    });
    test('publishes redacted alternate text before primary output and terminal completion', async () => {
        save('textgenerationwebui', 'vllm');
        route = (_req, res) => res.type('text/event-stream').end(
            event({ choices: [{ index: 1, text: secret.slice(0, 12) }] })
            + event({ choices: [{ index: 1, text: secret.slice(12) + ' alternate' }, { index: 0, text: 'primary' }] })
            + event({ choices: [{ index: 0, finish_reason: 'stop' }, { index: 1, finish_reason: 'stop' }] }));
        const progress = [];
        const unsubscribe = subscribeGenerationProgress(record, text => progress.push({ text, alternates: record.snapshot?.sourceOrdinaryChoices?.map(choice => choice.text) }));
        const { result } = await complete({ retainChoices: true, stream: true }, { n: 2 });
        unsubscribe();
        expect(progress).toContainEqual({ text: '', alternates: [''] });
        expect(progress).toContainEqual({ text: 'primary', alternates: ['[redacted] alternate'] });
        expect(JSON.stringify(progress)).not.toContain(secret);
        expect(result).toMatchObject({ text: 'primary', additionalTexts: ['[redacted] alternate'] });
    });
    test.each([['kobold', 'ooba'], ['textgenerationwebui', 'ollama']])('progress cancellation ignores remaining frames in one chunk for %s/%s', async (main, api) => {
        save(main, api);
        route = (_req, res) => res.type(api === 'ollama' ? 'application/x-ndjson' : 'text/event-stream').end(api === 'ollama'
            ? JSON.stringify({ response: 'partial', done: false }) + '\n' + JSON.stringify({ response: ' must not appear', done: true }) + '\n'
            : event({ token: 'partial' }) + event({ token: ' must not appear', finish_reason: 'stop' }));
        const unsubscribe = subscribeGenerationProgress(record, () => cancel(record));
        const { result } = await complete({ stream: true });
        unsubscribe();
        expect(result.text).toBe('partial');
        expect(record.text).toBe('partial');
        expect(requests).toHaveLength(1);
    });
    test('settings and vault changes after admission cannot retarget the connection or sampling', async () => {
        save();
        const pending = adapter.prepareTextProviderSession(request());
        save('textgenerationwebui', 'generic');
        fs.writeFileSync(path.join(root, 'secrets.json'), JSON.stringify({ api_key_ooba: [{ active: true, value: 'other-key' }] }));
        const session = await pending;
        session.settings.textgenerationwebui_settings.temp = 0.01;
        route = (_req, res) => res.json({ choices: [{ text: 'reply' }] });
        await adapter.runTextCompletion(request(), adapter.textProviderRequest(session, 'text'), record, session);
        expect(requests[0]).toMatchObject({ headers: { authorization: `Bearer ${secret}` }, body: { temperature: 0.65 } });
    });
    test('cancellation in awaited settings lifecycle prevents dispatch', async () => {
        save();
        await complete({}, {}, 'normal', async () => { await Promise.resolve(); cancel(record); });
        expect(requests).toEqual([]);
        expect(record.providerDispatched).not.toBe(true);
    });
    test('stream cancellation preserves only already-observed partial text', async () => {
        save();
        route = (_req, res) => { res.type('text/event-stream').write(event({ choices: [{ text: 'partial' }] })); setTimeout(() => cancel(record), 20); };
        const { result } = await complete({ stream: true });
        expect(result.text).toBe('partial');
        expect(record.text).toBe('partial');
        expect(requests).toHaveLength(1);
    });
    test('rejects invalid one-shot and truncated JSON without inventing success', async () => {
        save();
        route = (_req, res) => res.type('application/json').end('{"choices":');
        await expect(complete()).rejects.toMatchObject({ code: 'unknown' });
        expect(requests).toHaveLength(1);
    });
    test.each([{ source: 'openai' }, { apiurl: 'https://different.invalid' }, { jsonSchema: { name: 'x', value: {} } }, { scriptTools: [] }])('rejects unsupported text request semantics before dispatch (%j)', async options => {
        save();
        await expect(complete(options)).rejects.toMatchObject({ code: 'unsupported' });
        expect(requests).toEqual([]);
    });
    test('retains actual secondary replies only under explicit source count and retain opt-in', async () => {
        save('textgenerationwebui', 'vllm', { textgenerationwebui_settings: { type: 'vllm', vllm_model: 'model-a', server_urls: { vllm: base }, n: 2 } });
        route = (_req, res) => res.json({ choices: [{ index: 0, text: 'first' }, { index: 1, text: 'second' }] });
        const { result } = await complete({ useActiveReplyCount: true, retainChoices: true });
        expect(result).toMatchObject({ text: 'first', additionalTexts: ['second'] });
        expect(requests[0].body.n).toBe(2);
    });
    test.each([
        ['kobold', 'ooba', '/api/extra/tokencount', { prompt: 'count me' }],
        ['textgenerationwebui', 'ooba', '/v1/internal/encode', { text: 'count me' }],
        ['textgenerationwebui', 'tabby', '/v1/token/encode', { text: 'count me', add_bos_token: false, encode_special_tokens: false }],
        ['textgenerationwebui', 'koboldcpp', '/api/extra/tokencount', { prompt: 'count me', special: false }],
        ['textgenerationwebui', 'llamacpp', '/tokenize', { model: '', content: 'count me' }],
        ['textgenerationwebui', 'vllm', '/tokenize', { model: 'model-a', prompt: 'count me' }],
        ['textgenerationwebui', 'aphrodite', '/v1/tokenize', { model: '', prompt: 'count me' }],
    ])('counts admitted source tokenizer %s/%s without generation', async (main, api, endpoint, body) => {
        save(main, api);
        route = (_req, res) => res.json({ value: 7 });
        const session = await adapter.prepareTextProviderSession(request());
        await expect(adapter.countTextProviderTokens(session, 'count me')).resolves.toBe(7);
        expect(requests[0]).toMatchObject({ path: endpoint, body });
        expect(record.providerDispatched).not.toBe(true);
    });
    test('exposes pure model lookup and maps public sampling aliases', () => {
        expect(textProviderModel({ main_api: 'textgenerationwebui', textgenerationwebui_settings: { type: 'huggingface' } })).toBe('tgi');
        const body = buildTextProviderRequest({ main_api: 'kobold', kai_settings: {} }, 'text', { maxTokens: 22, repetitionPenalty: 1.3, topK: 12, topP: 0.9, stop: ['stop'] });
        expect(body).toMatchObject({ max_length: 22, rep_pen: 1.3, top_k: 12, top_p: 0.9, stop_sequence: ['stop'] });
        expect(body).not.toHaveProperty('maxTokens');
    });
});

test('honors explicitly observed Novel tier in saved and per-call token limits', () => {
    const settings = { main_api: 'novel', amount_gen: 240, nai_settings: { model_novel: 'kayra-v1' }, _novelTier: 3 };
    expect(buildTextProviderRequest(settings, 'text').max_length).toBe(240);
    expect(buildTextProviderRequest(settings, 'text', { maxTokens: 260 }).max_length).toBe(250);
    delete settings._novelTier;
    expect(buildTextProviderRequest(settings, 'text', { maxTokens: 240 }).max_length).toBe(150);
});
