import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { readSettings, writeSettings } from '../dist/src/headless/session.js';
import { invalidateProviderStatus, readProviderStatus, readScriptProviderObservation, observedProviderMediaModels, readObservedNovelTier } from '../dist/src/headless/provider-status.js';
import { readBrowserMacroContext } from '../dist/src/headless/tavern-helper-browser-macro-context.js';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { setConfigFilePath } from '../dist/src/util.js';

let root, directories, apiServer, provider, apiBase, providerBase, respond, previousEnabled;
let calls = [];
let writeSecret, deleteSecret, SECRET_KEYS;
const key = 'private-status-test-key';
beforeAll(async () => {
    previousEnabled = process.env.SILLYTAVERN_API_V1_ENABLED;
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    setConfigFilePath(path.resolve('default/config.yaml'));
    ({ writeSecret, deleteSecret, SECRET_KEYS } = await import('../dist/src/endpoints/secrets.js'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-provider-status-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([name, value]) => [name, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    const remote = express();
    remote.use((req, res) => { calls.push({ method: req.method, url: req.url, authorization: req.headers.authorization }); respond(req, res); });
    provider = await new Promise(resolve => { const listening = remote.listen(0, '127.0.0.1', () => resolve(listening)); });
    providerBase = `http://127.0.0.1:${provider.address().port}/v1`;
    const app = express(); app.use(express.json({ strict: false }));
    app.use((req, _res, next) => { req.user = { directories, profile: { handle: 'status-owner' } }; next(); });
    app.use('/api/v1', router);
    apiServer = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    apiBase = `http://127.0.0.1:${apiServer.address().port}/api/v1`;
});
beforeEach(() => {
    invalidateProviderStatus({ directories }); calls = [];
    respond = (_req, res) => res.json({ data: [{ id: 'model' }] });
    writeSettings(directories, { main_api: 'openai', username: 'User', oai_settings: { chat_completion_source: 'custom', custom_url: providerBase, custom_model: 'model' } });
    writeSecret(directories, SECRET_KEYS.CUSTOM, key);
    deleteSecret(directories, SECRET_KEYS.OOBA);
});
afterAll(async () => {
    invalidateProviderStatus({ directories });
    for (const server of [apiServer, provider]) if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (previousEnabled === undefined) delete process.env.SILLYTAVERN_API_V1_ENABLED; else process.env.SILLYTAVERN_API_V1_ENABLED = previousEnabled;
});
async function request(route = '/provider-status', method = 'GET', body) {
    const response = await fetch(apiBase + route, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, value: await response.json(), cache: response.headers.get('cache-control') };
}
const check = () => request('/provider-status/check', 'POST', {});
const change = patch => writeSettings(directories, { ...readSettings(directories), ...patch });

describe('observed provider connection status', () => {
    test('media catalog observations expose only declared modalities and expire with their exact connection identity', async () => {
        respond = (_req, res) => res.json({ data: [{ id: 'model', architecture: { input_modalities: ['text', 'audio', 'video', 'image', key], tokenizer: key }, endpoint: key, headers: { authorization: key } }] });
        expect((await check()).status).toBe(200);
        const session = { directories, settings: readSettings(directories) };
        const models = observedProviderMediaModels(session, key);
        expect(models).toEqual([{ id: 'model', architecture: { input_modalities: ['text', 'audio', 'video', 'image'] } }]);
        models[0].architecture.input_modalities.length = 0;
        expect(observedProviderMediaModels(session, key)[0].architecture.input_modalities).toContain('audio');
        expect(observedProviderMediaModels({ directories: { ...directories, root: `${root}-other` }, settings: session.settings }, key)).toEqual([]);
        const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_000);
        try { expect(observedProviderMediaModels(session, key)).toEqual([]); } finally { clock.mockRestore(); }
        expect(calls).toHaveLength(1);
    });
    test('media catalog disappears when settings or vault key no longer match, without an implicit request', async () => {
        respond = (_req, res) => res.json({ data: [{ id: 'model', architecture: { input_modalities: ['audio'] } }] });
        expect((await check()).status).toBe(200);
        const settings = readSettings(directories);
        expect(observedProviderMediaModels({ directories, settings }, key)).not.toEqual([]);
        expect(observedProviderMediaModels({ directories, settings: { ...settings, oai_settings: { ...settings.oai_settings, custom_model: 'different' } } }, key)).toEqual([]);
        expect((await check()).status).toBe(200);
        expect(observedProviderMediaModels({ directories, settings }, 'changed-key')).toEqual([]);
        expect(calls).toHaveLength(2);
    });
    test.each(['claude', 'makersuite', 'openrouter', 'deepseek', 'xai', 'azure_openai', 'vertexai', 'perplexity'])('keeps %s vault presence write-only and deletes every source key', async source => {
        await request(`/provider-credentials/${source}`, 'DELETE');
        const flag = source === 'azure_openai' ? 'azureOpenaiConfigured' : `${source}Configured`;
        expect((await request('/provider-credentials')).value[flag]).toBe(false);
        for (const apiKey of ['source-key-one', 'source-key-two']) expect((await request('/provider-credentials', 'PUT', { provider: source, apiKey })).status).toBe(200);
        const state = await request('/provider-credentials'); expect(state.value[flag]).toBe(true); expect(JSON.stringify(state.value)).not.toContain('source-key');
        expect((await request(`/provider-credentials/${source}`, 'DELETE')).status).toBe(200);
        expect((await request('/provider-credentials')).value[flag]).toBe(false);
        expect(calls).toEqual([]);
    });
    test('rejects Perplexity status checks before network instead of claiming a model catalog', async () => {
        change({ oai_settings: { chat_completion_source: 'perplexity', perplexity_model: 'sonar-pro', reverse_proxy: providerBase, proxy_password: 'never-use-proxy-key' } });
        writeSecret(directories, SECRET_KEYS.PERPLEXITY, key);
        expect((await request()).value).toMatchObject({ state: 'unchecked', onlineStatus: 'no_connection' });
        const result = await check();
        expect(result.status).toBe(422); expect(result.value.error.code).toBe('unsupported');
        expect(result.value.error.message).toContain('Perplexity does not support source connection checks');
        expect(JSON.stringify(result.value)).not.toContain(key);
        expect(calls).toEqual([]);
    });
    test.each(['claude', 'makersuite'])('checks %s catalogs using its private reverse-proxy key and native auth header', async source => {
        const proxyKey = 'private-source-proxy-key'; let headers;
        change({ oai_settings: { chat_completion_source: source, reverse_proxy: providerBase, proxy_password: proxyKey } });
        respond = (req, res) => { headers = req.headers; res.json(source === 'claude' ? { data: [{ id: 'claude-model' }] } : { models: [{ name: 'models/gemini-model' }] }); };
        expect((await check()).value.state).toBe('valid');
        expect(headers.authorization).toBeUndefined(); expect(headers[source === 'claude' ? 'x-api-key' : 'x-goog-api-key']).toBe(proxyKey);
        expect(calls.map(call => call.url)).toEqual([source === 'claude' ? '/v1/models' : '/v1/v1beta/models']);
        expect(JSON.stringify((await request()).value)).not.toContain(proxyKey);
    });
    test.each(['deepseek', 'xai', 'azure_openai', 'vertexai'])('checks added source %s with one non-billable catalog GET and no credential in its URL', async source => {
        let headers;
        const proxyKey = 'added-source-private-key';
        change({ oai_settings: { chat_completion_source: source, reverse_proxy: providerBase, proxy_password: proxyKey, azure_base_url: providerBase, azure_deployment_name: 'deployment-1', azure_api_version: '2025-01-01-preview' } });
        if (source === 'azure_openai') writeSecret(directories, SECRET_KEYS.AZURE_OPENAI, proxyKey);
        respond = (req, res) => { headers = req.headers; res.json(source === 'vertexai' ? { publisherModels: [{ name: 'publishers/google/models/gemini-2.5-flash' }] } : { data: [{ id: 'model' }] }); };
        expect((await check()).value.state).toBe('valid');
        expect(headers[source === 'azure_openai' ? 'api-key' : 'authorization']).toBe(source === 'azure_openai' ? proxyKey : `Bearer ${proxyKey}`);
        const url = source === 'azure_openai' ? '/openai/models?api-version=2025-01-01-preview' : source === 'vertexai' ? '/v1/v1/publishers/google/models' : '/v1/models';
        expect(calls).toHaveLength(1); expect(calls[0]).toMatchObject({ method: 'GET', url }); expect(JSON.stringify(calls)).not.toContain(`key=${proxyKey}`);
        expect((await request()).value.state).toBe('valid'); expect(calls).toHaveLength(1);
    });
    test('Vertex service-account writes stay private, reads never authenticate and deleting Vertex clears both credential kinds', async () => {
        await request('/provider-credentials/vertexai', 'DELETE');
        const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        const apiKey = JSON.stringify({ project_id: 'status-project', client_email: 'service@status-project.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
        expect((await request('/provider-credentials', 'PUT', { provider: 'vertexai-service-account', apiKey })).status).toBe(200);
        expect((await request('/provider-credentials', 'PUT', { provider: 'vertexai', apiKey: 'express-key' })).status).toBe(200);
        change({ oai_settings: { chat_completion_source: 'vertexai', vertexai_auth_mode: 'full', vertexai_region: 'global' } });
        expect((await request()).value.state).toBe('unchecked'); expect(calls).toEqual([]);
        const presence = (await request('/provider-credentials')).value;
        expect(presence).toMatchObject({ vertexaiConfigured: true, vertexaiServiceAccountConfigured: true }); expect(JSON.stringify(presence)).not.toContain('PRIVATE KEY');
        expect((await request('/provider-credentials/vertexai-service-account', 'DELETE')).status).toBe(200);
        expect((await request('/provider-credentials')).value).toMatchObject({ vertexaiConfigured: true, vertexaiServiceAccountConfigured: false });
        expect((await request('/provider-credentials', 'PUT', { provider: 'vertexai-service-account', apiKey })).status).toBe(200);
        for (const [provider, value] of [['vertexai', 'x'.repeat(4097)], ['vertexai-service-account', 'x'.repeat(65_537)]]) expect((await request('/provider-credentials', 'PUT', { provider, apiKey: value })).status).toBe(400);
        for (const invalid of ['{', '{}', JSON.stringify({ project_id: 'project', client_email: 'a@b', private_key: '-----BEGIN PRIVATE KEY-----bad' })]) expect((await request('/provider-credentials', 'PUT', { provider: 'vertexai-service-account', apiKey: invalid })).status).toBe(422);
        expect((await request('/provider-credentials')).value.vertexaiServiceAccountConfigured).toBe(true);
        expect((await request('/provider-credentials/vertexai', 'DELETE')).status).toBe(200);
        expect((await request('/provider-credentials')).value).toMatchObject({ vertexaiConfigured: false, vertexaiServiceAccountConfigured: false }); expect(calls).toEqual([]);
    });
    test('advertises the contract and GET never infers success or dispatches from settings, keys or unrelated model discovery', async () => {
        expect((await request('/capabilities')).value.resources.providerStatus).toBe(true);
        expect(await request()).toMatchObject({ status: 200, cache: 'no-store', value: { onlineStatus: 'no_connection', state: 'unchecked', checkedAt: null } });
        expect(calls).toHaveLength(0);
        expect((await request('/provider-models', 'POST', {})).status).toBe(200);
        expect((await request()).value.state).toBe('unchecked'); expect(calls).toHaveLength(1);
    });
    test('model discovery returns the complete bounded catalog without marking the connection checked', async () => {
        const ids = Array.from({ length: 2001 }, (_, index) => `model-${index}`);
        respond = (_req, res) => res.json({ data: [{ id: ids[0] }, ...ids.map(id => ({ id }))] });
        const result = await request('/provider-models', 'POST', {});
        expect(result.status).toBe(200);
        expect(result.cache).toBe('no-store');
        expect(result.value.models.map(model => model.id)).toEqual(ids);
        expect((await request()).value.state).toBe('unchecked');
        expect(calls).toEqual([{ method: 'GET', url: '/v1/models', authorization: `Bearer ${key}` }]);
    });
    test('model discovery rejects caller URLs before sending any saved credential to either endpoint', async () => {
        const attackerCalls = [];
        const app = express();
        app.use((req, res) => { attackerCalls.push({ url: req.url, authorization: req.headers.authorization }); res.json({ data: [] }); });
        const attacker = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        const attackerBase = `http://127.0.0.1:${attacker.address().port}/v1`;
        try {
            expect((await request('/provider-models', 'POST', { baseUrl: attackerBase })).status).toBe(400);
            expect(calls).toEqual([]);
            expect(attackerCalls).toEqual([]);
            expect((await request('/provider-models', 'POST', {})).status).toBe(200);
            expect(calls).toEqual([{ method: 'GET', url: '/v1/models', authorization: `Bearer ${key}` }]);
            expect(attackerCalls).toEqual([]);
        } finally {
            attacker.closeAllConnections();
            await new Promise(resolve => attacker.close(resolve));
        }
    });
    test('checks only the saved endpoint with the matching key and publishes a bounded, ephemeral result', async () => {
        const settings = fs.readFileSync(path.join(directories.root, 'settings.json'));
        const result = await check();
        expect(result).toMatchObject({ status: 200, cache: 'no-store', value: { onlineStatus: 'Valid', state: 'valid' } });
        expect(Number.isSafeInteger(result.value.checkedAt)).toBe(true);
        expect(Object.keys(result.value).sort()).toEqual(['checkedAt', 'onlineStatus', 'state']);
        expect(JSON.stringify(result.value)).not.toContain(key); expect(JSON.stringify(result.value)).not.toContain(providerBase);
        expect(calls).toEqual([{ method: 'GET', url: '/v1/models', authorization: `Bearer ${key}` }]);
        expect((await request()).value).toEqual(result.value);
        expect(calls).toHaveLength(1); expect(fs.readFileSync(path.join(directories.root, 'settings.json'))).toEqual(settings);
        invalidateProviderStatus({ directories }); expect((await request()).value.state).toBe('unchecked');
    });
    test('does not share a successful observation with another authenticated user directory', async () => {
        expect((await check()).status).toBe(200);
        const other = { ...directories, root: path.join(root, 'other-user') }; fs.mkdirSync(other.root);
        writeSettings(other, readSettings(directories)); writeSecret(other, SECRET_KEYS.CUSTOM, key);
        expect(readScriptProviderObservation({ directories: other }, readSettings(other))).toBeUndefined();
        expect(readScriptProviderObservation({ directories }, readSettings(directories))).toEqual({ onlineStatus: 'Valid' });
        expect(await readProviderStatus({ directories: other })).toMatchObject({ state: 'unchecked', onlineStatus: 'no_connection' });
        expect((await request()).value.state).toBe('valid'); expect(calls).toHaveLength(1);
    });
    test('credential deletion clears success and never performs an implicit recheck', async () => {
        expect((await check()).status).toBe(200);
        expect((await request('/provider-credentials/custom', 'DELETE')).status).toBe(200);
        expect((await request()).value.state).toBe('unchecked'); expect((await check()).status).toBe(409); expect(calls).toHaveLength(1);
    });
    test('rejects argument injection and unsupported or invalid configured connections before network access', async () => {
        for (const input of [null, [], { url: providerBase }, { baseUrl: providerBase }, { provider: 'openai' }, { headers: { Authorization: key } }]) expect((await request('/provider-status/check', 'POST', input)).status).toBe(400);
        for (const value of ['file:///etc/passwd', 'https://user:pass@example.test', 'https://example.test?q=secret', 'https://example.test#fragment', 'invalid']) {
            change({ oai_settings: { chat_completion_source: 'custom', custom_url: value } });
            expect((await check()).status).toBe(422); expect((await request()).value.onlineStatus).toBe('no_connection');
        }
        change({ oai_settings: { chat_completion_source: 'cohere' } }); expect((await check()).status).toBe(422);
        change({ main_api: 'textgenerationwebui' }); expect((await check()).status).toBe(422);
        change({ main_api: 'openai', oai_settings: { chat_completion_source: 'openai' } });
        expect((await check()).status).toBe(409); expect(calls).toHaveLength(0);
    });
    test('does not follow redirects, retries or provider error bodies containing credentials', async () => {
        respond = (_req, res) => res.status(302).set('Location', '/leaked').send(`rejected ${key}`);
        const result = await check();
        expect(result).toMatchObject({ status: 502, cache: 'no-store' });
        expect(result.value.error.message).toContain('302'); expect(JSON.stringify(result.value)).not.toContain(key);
        expect(calls).toHaveLength(1);
        expect((await request()).value).toMatchObject({ onlineStatus: 'no_connection', state: 'failed' });
        expect(calls).toHaveLength(1);
    });
    test.each(['invalid-json', 'provider-error', 'invalid-catalog', 'too-many-models', 'oversized', 'interrupted'])('fails closed for %s responses', async mode => {
        respond = (_req, res) => {
            if (mode === 'invalid-json') return res.end('{');
            if (mode === 'provider-error') return res.json({ data: [], error: key });
            if (mode === 'invalid-catalog') return res.json({ data: [{ id: '' }] });
            if (mode === 'too-many-models') return res.json({ data: Array(2001).fill({ id: 'model' }) });
            if (mode === 'oversized') return res.json({ data: [], extra: 'x'.repeat(2_097_153) });
            res.socket.destroy();
        };
        const result = await check(); expect(result.status).toBe(502); expect(JSON.stringify(result.value)).not.toContain(key);
        expect((await request()).value).toMatchObject({ onlineStatus: 'no_connection', state: 'failed' }); expect(calls).toHaveLength(1);
    });
    test('expires a successful observation after five minutes without an automatic check', async () => {
        const result = await check();
        const clock = jest.spyOn(Date, 'now').mockReturnValue(result.value.checkedAt + 300_000);
        try { expect((await request()).value).toMatchObject({ state: 'unchecked', onlineStatus: 'no_connection' }); }
        finally { clock.mockRestore(); }
        expect(calls).toHaveLength(1);
    });
    test.each(['model', 'url', 'key'])('invalidates success when the configured %s changes', async field => {
        expect((await check()).status).toBe(200);
        if (field === 'key') writeSecret(directories, SECRET_KEYS.CUSTOM, 'replacement-key');
        else change({ oai_settings: { ...readSettings(directories).oai_settings, [field === 'url' ? 'custom_url' : 'custom_model']: 'changed' } });
        expect((await request()).value).toMatchObject({ state: 'unchecked', onlineStatus: 'no_connection' }); expect(calls).toHaveLength(1);
    });
    test.each(['settings', 'credentials'])('rejects concurrent checks and prevents late success after %s change', async mode => {
        let release, reached; const hit = new Promise(resolve => { reached = resolve; });
        respond = (_req, res) => { release = () => res.json({ data: [] }); reached(); };
        const pending = check(); await hit;
        expect((await request()).value.state).toBe('checking');
        expect((await check()).status).toBe(409);
        if (mode === 'settings') change({ oai_settings: { chat_completion_source: 'custom', custom_url: providerBase, custom_model: 'new-model' } });
        else expect((await request('/provider-credentials', 'PUT', { provider: 'custom', apiKey: 'new-key' })).status).toBe(200);
        release(); expect((await pending).status).toBe(409);
        expect((await request()).value.state).toBe('unchecked'); expect(calls).toHaveLength(1);
    });
    test('a discarded check cannot overwrite a newer successful observation', async () => {
        let release, reached; const hit = new Promise(resolve => { reached = resolve; });
        respond = (_req, res) => { release = () => res.json({ data: [] }); reached(); };
        const old = check(); await hit;
        change({ oai_settings: { ...readSettings(directories).oai_settings, custom_model: 'changed' } });
        expect((await request()).value.state).toBe('unchecked');
        respond = (_req, res) => res.json({ data: [] });
        const fresh = await check(); expect(fresh.status).toBe(200); expect(fresh.value.state).toBe('valid');
        release(); expect((await old).status).toBe(409);
        expect((await request()).value).toEqual(fresh.value); expect(calls).toHaveLength(2);
    });
    test('times out an explicit stalled check without replay or retaining success', async () => {
        respond = () => {};
        expect((await check()).status).toBe(502);
        expect((await request()).value.state).toBe('failed'); expect(calls).toHaveLength(1);
    }, 15_000);
});

function configureTextStatus(api = 'ooba', main = 'textgenerationwebui') {
    writeSettings(directories, {
        main_api: main, username: 'User', api_server: providerBase,
        kai_settings: { api_server: providerBase },
        textgenerationwebui_settings: { type: api, server_urls: { [api]: providerBase }, model: 'local-model' },
    });
}

describe('explicit text backend status observations', () => {
    test.each([
        ['kobold', 'kobold', '/v1/v1/model', { result: 'Local Kobold model' }],
        ['textgenerationwebui', 'ooba', '/v1/models', { data: [{ id: 'local-model' }] }],
        ['textgenerationwebui', 'vllm', '/v1/models', { data: [{ id: 'local-model' }] }],
        ['textgenerationwebui', 'aphrodite', '/v1/models', { data: [{ id: 'local-model' }] }],
        ['textgenerationwebui', 'koboldcpp', '/v1/models', { data: [{ id: 'local-model' }] }],
        ['textgenerationwebui', 'generic', '/v1/models', { data: [] }],
        ['textgenerationwebui', 'tabby', '/v1/model/list', { data: [{ id: 'local-model' }] }],
        ['textgenerationwebui', 'ollama', '/api/tags', { models: [{ name: 'local-model' }] }],
        ['textgenerationwebui', 'huggingface', '/info', { model_id: 'local-model' }],
        ['textgenerationwebui', 'llamacpp', '/props', { default_generation_settings: { n_ctx: 4096 } }],
    ])('%s/%s performs exactly one saved status GET at %s and shares only its observation with Generate', async (main, api, url, envelope) => {
        configureTextStatus(api, main);
        respond = (_req, res) => res.json({ ...envelope, architecture: { input_modalities: ['image'] }, private: key });
        expect((await request()).value).toEqual({ onlineStatus: 'no_connection', state: 'unchecked', checkedAt: null });
        expect(readScriptProviderObservation({ directories }, readSettings(directories))).toBeUndefined(); expect(calls).toEqual([]);
        const result = await check();
        expect(result).toMatchObject({ status: 200, value: { onlineStatus: 'Valid', state: 'valid' } });
        expect(calls).toEqual([{ method: 'GET', url, authorization: undefined }]);
        expect((await request()).value).toEqual(result.value);
        const settings = readSettings(directories);
        expect(readScriptProviderObservation({ directories }, settings)).toEqual({ onlineStatus: 'Valid' });
        expect(observedProviderMediaModels({ directories, settings }, key)).toEqual([]);
        expect(JSON.stringify(result.value)).not.toContain(key); expect(JSON.stringify(result.value)).not.toContain(providerBase);
        expect(calls).toHaveLength(1);
    });

    test('uses the saved text vault key without requiring a local credential and never follows redirects', async () => {
        configureTextStatus(); writeSecret(directories, SECRET_KEYS.OOBA, key);
        respond = (_req, res) => res.status(302).set('Location', '/credential-leak').send(key);
        const result = await check();
        expect(result.status).toBe(502); expect(JSON.stringify(result.value)).not.toContain(key);
        expect(calls).toEqual([{ method: 'GET', url: '/v1/models', authorization: `Bearer ${key}` }]);
        expect((await request()).value).toMatchObject({ state: 'failed', onlineStatus: 'no_connection' });
        expect(readScriptProviderObservation({ directories }, readSettings(directories))).toBeUndefined(); expect(calls).toHaveLength(1);
    });

    test.each(['model', 'url', 'sampling', 'main', 'key'])('invalidates a text observation on complete settings/vault identity drift: %s', async field => {
        configureTextStatus(); writeSecret(directories, SECRET_KEYS.OOBA, key);
        expect((await check()).status).toBe(200);
        const settings = readSettings(directories);
        if (field === 'key') writeSecret(directories, SECRET_KEYS.OOBA, 'rotated-text-key');
        else {
            if (field === 'model') settings.textgenerationwebui_settings.model = 'new-model';
            if (field === 'url') settings.textgenerationwebui_settings.server_urls.ooba = `${providerBase}/changed`;
            if (field === 'sampling') settings.textgenerationwebui_settings.temperature = 0.5;
            if (field === 'main') settings.main_api = 'kobold';
            writeSettings(directories, settings);
        }
        expect(readScriptProviderObservation({ directories }, readSettings(directories))).toBeUndefined();
        expect((await request()).value).toMatchObject({ state: 'unchecked', onlineStatus: 'no_connection' }); expect(calls).toHaveLength(1);
    });

    test.each(['settings', 'key'])('rejects concurrent text status checks and late success after %s drift', async mode => {
        configureTextStatus(); writeSecret(directories, SECRET_KEYS.OOBA, key);
        let release, reached; const hit = new Promise(resolve => { reached = resolve; });
        respond = (_req, res) => { release = () => res.json({ data: [{ id: 'local-model' }] }); reached(); };
        const pending = check(); await hit;
        expect((await request()).value.state).toBe('checking'); expect((await check()).status).toBe(409);
        if (mode === 'key') writeSecret(directories, SECRET_KEYS.OOBA, 'new-key');
        else { const settings = readSettings(directories); settings.textgenerationwebui_settings.model = 'changed'; writeSettings(directories, settings); }
        release(); expect((await pending).status).toBe(409);
        expect((await request()).value.state).toBe('unchecked'); expect(calls).toHaveLength(1);
    });

    test.each([
        ['kobold', 'kobold', { result: 'ReadOnly' }], ['kobold', 'kobold', { result: '' }],
        ['textgenerationwebui', 'ooba', { data: [{ id: '' }] }],
        ['textgenerationwebui', 'tabby', { data: [{ name: 'wrong-field' }] }],
        ['textgenerationwebui', 'ollama', { models: [{ id: 'wrong-field' }] }],
        ['textgenerationwebui', 'huggingface', {}],
        ['textgenerationwebui', 'llamacpp', { default_generation_settings: { n_ctx: -1 } }],
    ])('fails closed for malformed %s/%s status payload %j', async (main, api, envelope) => {
        configureTextStatus(api, main); respond = (_req, res) => res.json(envelope);
        expect((await check()).status).toBe(502);
        expect((await request()).value).toMatchObject({ state: 'failed', onlineStatus: 'no_connection' });
        expect(readScriptProviderObservation({ directories }, readSettings(directories))).toBeUndefined(); expect(calls).toHaveLength(1);
    });

    test.each(['invalid-json', 'error', 'oversized', 'interrupted', 'too-many-models'])('replaces prior text success with failure on %s without replay', async mode => {
        configureTextStatus(); expect((await check()).status).toBe(200);
        respond = (_req, res) => {
            if (mode === 'invalid-json') return res.end('{');
            if (mode === 'error') return res.json({ data: [], error: key });
            if (mode === 'oversized') return res.json({ data: [], private: 'x'.repeat(2_097_153) });
            if (mode === 'too-many-models') return res.json({ data: Array(2001).fill({ id: 'model' }) });
            res.socket.destroy();
        };
        const result = await check(); expect(result.status).toBe(502); expect(JSON.stringify(result.value)).not.toContain(key);
        expect((await request()).value).toMatchObject({ state: 'failed', onlineStatus: 'no_connection' });
        expect(readScriptProviderObservation({ directories }, readSettings(directories))).toBeUndefined(); expect(calls).toHaveLength(2);
    });

    test('expires text success without probing and keeps it isolated to the authenticated directory', async () => {
        configureTextStatus(); const checked = await check();
        expect(readScriptProviderObservation({ directories: { ...directories, root: `${root}-other` } }, readSettings(directories))).toBeUndefined();
        const clock = jest.spyOn(Date, 'now').mockReturnValue(checked.value.checkedAt + 300_000);
        try {
            expect(readScriptProviderObservation({ directories }, readSettings(directories))).toBeUndefined();
            expect((await request()).value).toMatchObject({ state: 'unchecked', onlineStatus: 'no_connection' });
        } finally { clock.mockRestore(); }
        expect(calls).toHaveLength(1);
    });

    test('bounds a stalled text check and never reuses the prior successful status', async () => {
        configureTextStatus(); expect((await check()).status).toBe(200); respond = () => {};
        const original = globalThis.setTimeout;
        const timer = jest.spyOn(globalThis, 'setTimeout').mockImplementation((callback, ms, ...args) => original(callback, ms === 10_000 ? 25 : ms, ...args));
        try { expect((await check()).status).toBe(502); } finally { timer.mockRestore(); }
        expect((await request()).value).toMatchObject({ state: 'failed', onlineStatus: 'no_connection' });
        expect(readScriptProviderObservation({ directories }, readSettings(directories))).toBeUndefined(); expect(calls).toHaveLength(2);
    });

    test.each(['file:///invalid', 'https://user:pass@example.test', 'https://example.test?key=private', 'https://example.test#fragment', 'not-a-url'])('rejects invalid saved text endpoint %s before any status request', async url => {
        configureTextStatus(); const settings = readSettings(directories); settings.textgenerationwebui_settings.server_urls.ooba = url; writeSettings(directories, settings);
        expect((await check()).status).toBe(422);
        expect((await request()).value).toMatchObject({ state: 'unchecked', onlineStatus: 'no_connection' }); expect(calls).toEqual([]);
    });
});

describe('private explicitly observed Novel subscription tier', () => {
    test.each(['expiry', 'key', 'settings', 'failure'])('retains only numeric tier 1 and invalidates it after %s without probing', async drift => {
        writeSettings(directories, { main_api: 'novel', max_context: 16384, amount_gen: 200, nai_settings: { model_novel: 'kayra-v1' } });
        writeSecret(directories, SECRET_KEYS.NOVEL, key);
        const session = () => ({ directories, settings: readSettings(directories) });
        const browserBudget = () => readBrowserMacroContext({ ...session(), userName: 'Reader', extensionSettings: {} }, {});
        expect(readObservedNovelTier(session())).toBeUndefined(); expect((await browserBudget()).maxContext).toBe(8192); expect(calls).toEqual([]);
        respond = (_req, res) => res.json({ tier: 1, active: true, trainingStepsLeft: 123, private: key });
        const original = URL.prototype.toString;
        const local = jest.spyOn(URL.prototype, 'toString').mockImplementation(function () {
            return this.hostname === 'image.novelai.net' && this.pathname === '/user/subscription' ? `${providerBase}/subscription` : original.call(this);
        });
        let clock;
        try {
            const result = await check(); expect(result.status).toBe(200);
            expect(readObservedNovelTier(session())).toBe(1);
            expect(await browserBudget()).toMatchObject({ maxContext: 4096, maxResponse: 200 });
            expect(Object.keys(result.value).sort()).toEqual(['checkedAt', 'onlineStatus', 'state']);
            expect(JSON.stringify(result.value)).not.toContain(key);
            expect(readScriptProviderObservation(session(), session().settings)).toEqual({ onlineStatus: 'Valid' });
            expect(readObservedNovelTier({ ...session(), directories: { ...directories, root: `${root}-other` } })).toBeUndefined();
            if (drift === 'expiry') clock = jest.spyOn(Date, 'now').mockReturnValue(result.value.checkedAt + 300_000);
            if (drift === 'key') writeSecret(directories, SECRET_KEYS.NOVEL, 'rotated-novel-key');
            if (drift === 'settings') { const settings = readSettings(directories); settings.nai_settings.temperature = 0.7; writeSettings(directories, settings); }
            if (drift === 'failure') { respond = (_req, res) => res.json({ tier: '1', private: key }); expect((await check()).status).toBe(502); }
            expect(readObservedNovelTier(session())).toBeUndefined();
            expect((await browserBudget()).maxContext).toBe(8192);
            expect((await request()).value.state).toBe(drift === 'failure' ? 'failed' : 'unchecked');
            expect(calls).toHaveLength(drift === 'failure' ? 2 : 1);
            expect(calls[0]).toEqual({ method: 'GET', url: '/v1/subscription', authorization: `Bearer ${key}` });
            const saved = readSettings(directories); expect(saved).not.toHaveProperty('_novelTier'); expect(saved.nai_settings).not.toHaveProperty('tier');
        } finally { clock?.mockRestore(); local.mockRestore(); }
    });
});
