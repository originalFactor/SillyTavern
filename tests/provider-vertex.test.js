import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import fetch from 'node-fetch';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { vertexConnection, vertexHeaders, vertexSecretKey, vertexServiceAccount } from '../dist/src/headless/provider-vertex.js';
import { setConfigFilePath } from '../dist/src/util.js';

let server, base, respond, requests = [], publicKey, account;
beforeAll(async () => {
    setConfigFilePath(path.resolve('default/config.yaml'));
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }); publicKey = keys.publicKey;
    account = { project_id: 'test-project', client_email: 'service@test-project.iam.gserviceaccount.com', private_key: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }) };
    const app = express(); app.use(express.urlencoded({ extended: false }));
    app.use((req, res) => { requests.push({ method: req.method, url: req.url, body: req.body }); respond(req, res); });
    server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); }); base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
const transport = (url, options) => { expect(url).toBe('https://oauth2.googleapis.com/token'); return fetch(base + '/token', options); };
const full = () => vertexConnection({ vertexai_auth_mode: 'full', vertexai_region: 'global' }, JSON.stringify(account));

describe('Vertex captured authentication', () => {
    test('Express keys stay in headers and project/global/regional URLs select the native publisher', async () => {
        const regional = vertexConnection({}, 'private-key');
        expect(regional.baseUrl).toBe('https://us-central1-aiplatform.googleapis.com/v1/publishers/google');
        expect(await vertexHeaders(regional)).toEqual({ 'Content-Type': 'application/json', 'x-goog-api-key': 'private-key' });
        expect(vertexConnection({ vertexai_express_project_id: 'project-1', vertexai_region: 'europe-west1' }, 'key').baseUrl).toBe('https://aiplatform.googleapis.com/v1/projects/project-1/locations/europe-west1/publishers/google');
        expect(vertexConnection({ vertexai_region: 'global' }, 'key').baseUrl).toBe('https://aiplatform.googleapis.com/v1/publishers/google');
    });
    test('explicit/proxy URLs use only their captured bearer credential without parsing or exchanging a service account', async () => {
        const connection = vertexConnection({ vertexai_auth_mode: 'full', reverse_proxy: base }, 'proxy-key');
        expect(connection.kind).toBe('bearer'); expect(await vertexHeaders(connection)).toMatchObject({ Authorization: 'Bearer proxy-key' });
        expect(await vertexHeaders(vertexConnection({ vertexai_auth_mode: 'full' }, '', base))).not.toHaveProperty('Authorization');
        expect(vertexSecretKey({ vertexai_auth_mode: 'full' })).toBe('vertexai_service_account_json');
        expect(vertexSecretKey({ vertexai_auth_mode: 'full', reverse_proxy: base })).toBe('api_key_vertexai');
    });
    test('signs a verifiable one-hour RS256 JWT and exchanges it once at the fixed OAuth audience', async () => {
        requests = []; respond = (_req, res) => res.json({ access_token: 'private-access-token', token_type: 'Bearer', expires_in: 3600 });
        const connection = full(); expect(requests).toEqual([]);
        expect(connection.baseUrl).toBe('https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/publishers/google');
        const headers = await vertexHeaders(connection, undefined, transport);
        expect(headers.Authorization).toBe('Bearer private-access-token'); expect(requests).toHaveLength(1);
        const request = requests[0]; expect(request.method).toBe('POST'); expect(request.url).toBe('/token');
        expect(request.body.grant_type).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
        const [head, payload, signature] = request.body.assertion.split('.');
        expect(JSON.parse(Buffer.from(head, 'base64url'))).toEqual({ alg: 'RS256', typ: 'JWT' });
        const claims = JSON.parse(Buffer.from(payload, 'base64url'));
        expect(claims).toMatchObject({ iss: account.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: 'https://oauth2.googleapis.com/token' });
        expect(claims.exp - claims.iat).toBe(3600); expect(Math.abs(claims.iat - Math.floor(Date.now() / 1000))).toBeLessThan(5);
        expect(crypto.verify('RSA-SHA256', Buffer.from(`${head}.${payload}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    });
    test.each(['redirect', 'invalid-json', 'missing-token', 'invalid-token', 'wrong-type', 'expired', 'oversized'])('rejects %s OAuth responses without replay or secret-bearing errors', async mode => {
        requests = []; respond = (_req, res) => {
            if (mode === 'redirect') return res.status(302).set('Location', '/leak').end('private-access-token');
            if (mode === 'invalid-json') return res.end('{ private-access-token');
            if (mode === 'oversized') return res.json({ access_token: 'x'.repeat(65_537) });
            res.json({ access_token: mode === 'missing-token' ? undefined : mode === 'invalid-token' ? 'not\nvalid' : 'private-access-token', token_type: mode === 'wrong-type' ? 'Basic' : 'Bearer', expires_in: mode === 'expired' ? 0 : 3600 });
        };
        await expect(vertexHeaders(full(), undefined, transport)).rejects.toMatchObject({ status: 502, code: 'provider', message: 'Vertex service-account authentication failed. No generation request was sent.' });
        expect(requests).toHaveLength(1);
    });
    test('an already cancelled authentication sends no OAuth request', async () => {
        requests = []; const controller = new AbortController(); controller.abort();
        await expect(vertexHeaders(full(), controller.signal, transport)).rejects.toMatchObject({ code: 'provider' }); expect(requests).toEqual([]);
    });
    test('cancelling an in-flight OAuth exchange aborts its only request without leaking the signing material', async () => {
        requests = []; const controller = new AbortController(); let reached;
        const hit = new Promise(resolve => { reached = resolve; }); respond = () => reached();
        const pending = vertexHeaders(full(), controller.signal, transport); await hit; controller.abort();
        await expect(pending).rejects.toMatchObject({ code: 'provider', message: 'Vertex service-account authentication failed. No generation request was sent.' }); expect(requests).toHaveLength(1);
    });
    test.each([{ vertexai_region: '../escape' }, { vertexai_auth_mode: 'unknown' }, { vertexai_express_project_id: 'project?key=secret' }])('rejects invalid captured configuration (%j)', settings => expect(() => vertexConnection(settings, 'private-key')).toThrow(/Vertex/));
    test.each(['{', '{}', 'x'.repeat(65_537), JSON.stringify({ project_id: 'project', client_email: 'bad', private_key: 'secret' }), JSON.stringify({ project_id: 'project', client_email: 'a@b', private_key: '-----BEGIN PRIVATE KEY-----bad' })])('rejects malformed or oversized service account (%#)', value => expect(() => vertexServiceAccount(value)).toThrow(/Vertex/));
});
