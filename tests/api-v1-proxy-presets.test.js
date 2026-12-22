import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { router } from '../dist/src/endpoints/api-v1.js';
import { readProxyPresets } from '../dist/src/headless/proxy-presets.js';
import { writeSettings } from '../dist/src/headless/session.js';
import { DEFAULT_USER, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { setConfigFilePath } from '../dist/src/util.js';
import { serverDirectory } from '../dist/src/server-directory.js';

let root, directories, server, base, priorEnabled;
const vaultKey = 'api_key_headless_proxy_presets';
const providerKey = 'independent-provider-test-key';
const proxyKey = 'private-proxy-test-key';
const metadata = { name: 'Relay', url: 'https://relay.invalid/v1' };

beforeEach(async () => {
    priorEnabled = process.env.SILLYTAVERN_API_V1_ENABLED;
    process.env.SILLYTAVERN_API_V1_ENABLED = 'true';
    setConfigFilePath(path.join(serverDirectory, 'default/config.yaml'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-proxy-presets-'));
    directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_url: 'https://saved.invalid/v1', custom_model: 'saved-model' } });
    const { writeSecret, SECRET_KEYS } = await import('../dist/src/endpoints/secrets.js');
    writeSecret(directories, SECRET_KEYS.CUSTOM, providerKey);
    const app = express();
    app.use(express.json());
    app.use((request, _response, next) => { request.user = { profile: { ...DEFAULT_USER, handle: 'proxy-test' }, directories }; next(); });
    app.use('/api/v1', router);
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
afterEach(async () => {
    if (priorEnabled === undefined) delete process.env.SILLYTAVERN_API_V1_ENABLED;
    else process.env.SILLYTAVERN_API_V1_ENABLED = priorEnabled;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
});
async function request(route = '/proxy-presets', method = 'GET', body) {
    const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const value = await response.json();
    return { status: response.status, cacheControl: response.headers.get('cache-control'), body: value };
}
async function create() {
    const before = await request();
    return request('/proxy-presets/relay', 'PUT', { expectedRevision: before.body.revision, ...metadata });
}


describe('managed native proxy presets', () => {
    test('advertises an initially empty private catalog without changing settings or the vault', async () => {
        const settings = fs.readFileSync(path.join(root, 'settings.json'), 'utf8');
        const vault = fs.readFileSync(path.join(root, 'secrets.json'), 'utf8');
        expect((await request('/capabilities')).body.resources.proxyPresets).toBe(true);
        expect(await request()).toEqual({ status: 200, cacheControl: 'no-store', body: { revision: 'absent', presets: [] } });
        expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(settings);
        expect(fs.readFileSync(path.join(root, 'secrets.json'), 'utf8')).toBe(vault);
    });

    test('persists metadata and write-only keys, clears keys on URL changes and retains unrelated credentials', async () => {
        const settings = fs.readFileSync(path.join(root, 'settings.json'), 'utf8');
        let result = await create();
        expect(result.status).toBe(200);
        expect(result.body.presets).toEqual([{ id: 'relay', ...metadata, hasKey: false }]);
        const revision = result.body.revision;
        result = await request('/proxy-presets/relay/credentials', 'PUT', { expectedRevision: revision, key: proxyKey });
        expect(result.status).toBe(200);
        expect(result.body.revision).not.toBe(revision);
        expect(result.body.presets[0]).toEqual({ id: 'relay', ...metadata, hasKey: true });
        expect(JSON.stringify(result)).not.toContain(proxyKey);
        expect((await request()).body).toEqual(result.body);
        const renamed = await request('/proxy-presets/relay', 'PUT', { expectedRevision: result.body.revision, ...metadata, name: 'Renamed' });
        expect(renamed.body.presets[0].hasKey).toBe(true);
        const moved = await request('/proxy-presets/relay', 'PUT', { expectedRevision: renamed.body.revision, name: 'Renamed', url: 'https://other.invalid/v1/' });
        expect(moved.body.presets[0]).toEqual({ id: 'relay', name: 'Renamed', url: 'https://other.invalid/v1', hasKey: false });
        const vault = JSON.parse(fs.readFileSync(path.join(root, 'secrets.json'), 'utf8'));
        expect(vault[vaultKey]).toHaveLength(1);
        expect(JSON.stringify(vault)).not.toContain(proxyKey);
        expect(JSON.stringify(vault)).toContain(providerKey);
        expect((await request('/provider-credentials')).body.customConfigured).toBe(true);
        expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')).toBe(settings);
    });

    test('deletes every obsolete proxy key and retains a revision tombstone after deleting the last preset', async () => {
        let result = await create();
        for (const key of [proxyKey, 'replacement-proxy-test-key']) {
            result = await request('/proxy-presets/relay/credentials', 'PUT', { expectedRevision: result.body.revision, key });
            expect(result.status).toBe(200);
        }
        expect(fs.readFileSync(path.join(root, 'secrets.json'), 'utf8')).not.toContain(proxyKey);
        const cleared = await request('/proxy-presets/relay/credentials', 'DELETE', { expectedRevision: result.body.revision });
        expect(cleared.body.presets[0].hasKey).toBe(false);
        expect(fs.readFileSync(path.join(root, 'secrets.json'), 'utf8')).not.toContain('replacement-proxy-test-key');
        const deleted = await request('/proxy-presets/relay', 'DELETE', { expectedRevision: cleared.body.revision });
        expect(deleted.status).toBe(200);
        expect(deleted.body.presets).toEqual([]);
        expect(deleted.body.revision).not.toBe('absent');
        expect((await request('/proxy-presets/relay', 'PUT', { expectedRevision: 'absent', ...metadata })).status).toBe(409);
        expect((await request()).body).toEqual(deleted.body);
    });

    test('rejects stale, ambiguous and malformed edits without publishing any of them', async () => {
        const created = await create();
        const expectedRevision = created.body.revision;
        const before = fs.readFileSync(path.join(root, 'secrets.json'), 'utf8');
        const edits = [
            ['/proxy-presets/relay', 'PUT', { ...metadata }, 400],
            ['/proxy-presets/relay', 'PUT', { expectedRevision: 'stale', ...metadata }, 409],
            ['/proxy-presets/relay', 'DELETE', { expectedRevision: 'stale' }, 409],
            ['/proxy-presets/relay/credentials', 'PUT', { expectedRevision: 'stale', key: proxyKey }, 409],
            ['/proxy-presets/relay/credentials', 'DELETE', { expectedRevision: 'stale' }, 409],
            ['/proxy-presets/other', 'PUT', { expectedRevision, ...metadata }, 409],
            ['/proxy-presets/relay', 'PUT', { expectedRevision, ...metadata, key: proxyKey }, 400],
            ['/proxy-presets/relay', 'PUT', { expectedRevision, ...metadata, url: 'https://account:password@host.invalid/v1' }, 400],
            ['/proxy-presets/relay', 'PUT', { expectedRevision, ...metadata, url: 'https://host.invalid/v1?key=private-value' }, 400],
            ['/proxy-presets/relay', 'PUT', { expectedRevision, ...metadata, url: 'file:///private' }, 400],
            ['/proxy-presets/relay', 'PUT', { expectedRevision, ...metadata, url: `https://host.invalid/${'界'.repeat(1000)}` }, 400],
            ['/proxy-presets/relay/credentials', 'PUT', { expectedRevision, key: 'bad\nkey' }, 400],
            ['/proxy-presets/relay/credentials', 'PUT', { expectedRevision, key: 'x'.repeat(8193) }, 400],
            ['/proxy-presets/relay/credentials', 'PUT', { expectedRevision, key: '' }, 400],
            ['/proxy-presets/missing/credentials', 'PUT', { expectedRevision, key: proxyKey }, 404],
        ];
        for (const [route, method, body, status] of edits) {
            const response = await request(route, method, body);
            expect(response.status).toBe(status);
            expect(response.cacheControl).toBe('no-store');
            expect(JSON.stringify(response)).not.toContain(proxyKey);
        }
        expect(fs.readFileSync(path.join(root, 'secrets.json'), 'utf8')).toBe(before);
    });

    test('allows only one concurrent edit of the inspected catalog revision', async () => {
        const created = await create();
        const input = { expectedRevision: created.body.revision, ...metadata };
        const results = await Promise.all([
            request('/proxy-presets/relay', 'PUT', { ...input, name: 'First candidate' }),
            request('/proxy-presets/relay', 'PUT', { ...input, name: 'Second candidate' }),
        ]);
        expect(results.map(result => result.status).sort()).toEqual([200, 409]);
        expect((await request()).body).toEqual(results.find(result => result.status === 200).body);
    });

    test('fences shared vault writes behind an unverifiable data-root owner without blocking observations', async () => {
        const created = await create();
        const before = fs.readFileSync(path.join(root, 'secrets.json'), 'utf8');
        const prior = globalThis.DATA_ROOT;
        const blocked = path.join(root, 'blocked-data-root');
        const claim = path.join(blocked, '.generation-owner.lock');
        fs.mkdirSync(claim, { recursive: true });
        fs.writeFileSync(path.join(claim, 'owner.json'), 'invalid-owner-metadata');
        globalThis.DATA_ROOT = blocked;
        try {
            const attempts = [
                ['/proxy-presets/relay/credentials', 'PUT', { expectedRevision: created.body.revision, key: proxyKey }],
                ['/provider-credentials', 'PUT', { provider: 'custom', apiKey: 'blocked-provider-test-key' }],
                ['/provider-credentials/custom', 'DELETE', undefined],
            ];
            for (const [route, method, body] of attempts) expect((await request(route, method, body)).status).toBe(409);
            expect(fs.readFileSync(path.join(root, 'secrets.json'), 'utf8')).toBe(before);
            expect((await request()).body).toEqual(created.body);
            expect((await request('/provider-credentials')).body.customConfigured).toBe(true);
        } finally {
            if (prior === undefined) delete globalThis.DATA_ROOT;
            else globalThis.DATA_ROOT = prior;
        }
    });

    test('fails closed on corrupt private state without reflecting its contents or replacing it', async () => {
        const created = await create();
        const file = path.join(root, 'secrets.json');
        const vault = JSON.parse(fs.readFileSync(file, 'utf8'));
        vault[vaultKey][0].value = `invalid-json-${proxyKey}`;
        const corrupt = JSON.stringify(vault);
        fs.writeFileSync(file, corrupt);
        const read = await request();
        expect(read.status).toBe(500);
        expect(read.cacheControl).toBe('no-store');
        expect(JSON.stringify(read)).not.toContain(proxyKey);
        const save = await request('/proxy-presets/relay', 'PUT', { expectedRevision: created.body.revision, ...metadata });
        expect(save.status).toBe(500);
        expect(fs.readFileSync(file, 'utf8')).toBe(corrupt);
    });

    test('isolates catalogs by the authenticated profile directory', async () => {
        const created = await create();
        const saved = await request('/proxy-presets/relay/credentials', 'PUT', { expectedRevision: created.body.revision, key: proxyKey });
        expect(saved.body.presets[0].hasKey).toBe(true);
        const other = path.join(root, 'other-profile');
        fs.mkdirSync(other);
        expect(readProxyPresets({ directories: { root: other } })).toEqual({ revision: 'absent', presets: [] });
        expect((await request()).body).toEqual(saved.body);
    });
});
