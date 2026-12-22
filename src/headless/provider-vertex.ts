import crypto from 'node:crypto';
import fetch from 'node-fetch';
import { ApiError } from './contract.js';
import { providerBase } from './provider-connections.js';

type ServiceAccount = { project_id: string; client_email: string; private_key: string };
export type VertexConnection = { baseUrl: string; kind: 'api-key' | 'bearer' | 'service-account'; credential: string; account?: ServiceAccount };
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const failure = () => new ApiError(502, 'provider', 'Vertex service-account authentication failed. No generation request was sent.', { retryable: false });

export function vertexSecretKey(settings: Record<string, any>): string {
    return settings.vertexai_auth_mode === 'full' && !settings.reverse_proxy ? 'vertexai_service_account_json' : 'api_key_vertexai';
}
function segment(value: unknown, name: string, pattern: RegExp): string {
    if (typeof value !== 'string' || !pattern.test(value)) throw new ApiError(422, 'validation', `Invalid Vertex ${name}.`);
    return value;
}
export function vertexServiceAccount(value: string): ServiceAccount {
    if (value.length > 65_536) throw new ApiError(422, 'validation', 'Vertex service account exceeds 65536 characters.');
    let parsed: any;
    try { parsed = JSON.parse(value); } catch { throw new ApiError(422, 'validation', 'Vertex service account must be valid JSON.'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.private_key !== 'string' || parsed.private_key.length > 16_384 || !parsed.private_key.includes('-----BEGIN PRIVATE KEY-----') || typeof parsed.client_email !== 'string' || parsed.client_email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(parsed.client_email)) throw new ApiError(422, 'validation', 'Vertex service account requires a private key, client email and project ID.');
    const project_id = segment(parsed.project_id, 'project ID', /^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,127}$/);
    try { if (crypto.createPrivateKey(parsed.private_key).asymmetricKeyType !== 'rsa') throw new Error(); }
    catch { throw new ApiError(422, 'validation', 'Vertex service account requires a valid RSA private key.'); }
    return { project_id, client_email: parsed.client_email, private_key: parsed.private_key };
}

/** Synchronous captured identity; observation never exchanges tokens or contacts Google. */
export function vertexConnection(settings: Record<string, any>, credential: string | null | undefined, explicitBase?: string): VertexConnection {
    const base = providerBase('vertexai', settings, explicitBase);
    if (explicitBase || settings.reverse_proxy) return { baseUrl: `${base}/v1/publishers/google`, kind: 'bearer', credential: credential ?? '' };
    const mode = settings.vertexai_auth_mode || 'express';
    if (mode !== 'express' && mode !== 'full') throw new ApiError(422, 'validation', 'Vertex authentication mode must be express or full.');
    if (!credential) throw new ApiError(409, 'conflict', 'Save the selected Vertex credential before generating.');
    const region = segment(settings.vertexai_region || 'us-central1', 'region', /^[a-z][a-z0-9-]{0,62}$/);
    const host = region === 'global' ? 'https://aiplatform.googleapis.com' : `https://${region}-aiplatform.googleapis.com`;
    const account = mode === 'full' ? vertexServiceAccount(credential) : undefined;
    const project = account?.project_id || settings.vertexai_express_project_id;
    if (project) segment(project, 'project ID', /^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,127}$/);
    const baseUrl = project
        ? `${mode === 'express' ? 'https://aiplatform.googleapis.com' : host}/v1/projects/${project}/locations/${region}/publishers/google`
        : `${host}/v1/publishers/google`;
    return { baseUrl, kind: account ? 'service-account' : 'api-key', credential, ...(account ? { account } : {}) };
}

/** One bounded OAuth exchange per captured connection; no redirects, refresh or replay. */
export async function vertexHeaders(connection: VertexConnection, signal?: AbortSignal, transport: typeof fetch = fetch): Promise<Record<string, string>> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (connection.kind !== 'service-account') {
        if (connection.credential) headers[connection.kind === 'api-key' ? 'x-goog-api-key' : 'Authorization'] = connection.kind === 'api-key' ? connection.credential : `Bearer ${connection.credential}`;
        return headers;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timeout = setTimeout(abort, 10_000); timeout.unref?.();
    try {
        if (controller.signal.aborted) throw failure();
        const account = connection.account!;
        const now = Math.floor(Date.now() / 1000);
        const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
        const input = `${encoded({ alg: 'RS256', typ: 'JWT' })}.${encoded({ iss: account.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: tokenEndpoint, iat: now, exp: now + 3600 })}`;
        const key = crypto.createPrivateKey(account.private_key);
        if (key.asymmetricKeyType !== 'rsa') throw failure();
        const assertion = `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
        const response = await transport(tokenEndpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }), redirect: 'manual', size: 65_536, signal: controller.signal });
        if (!response.ok) { (response.body as NodeJS.ReadableStream & { destroy(): void } | null)?.destroy(); throw failure(); }
        const value: any = await response.json();
        if (!value || value.error || typeof value.access_token !== 'string' || !/^[\x21-\x7e]{1,16384}$/.test(value.access_token) || value.token_type !== undefined && value.token_type !== 'Bearer' || value.expires_in !== undefined && (!Number.isFinite(value.expires_in) || value.expires_in <= 0)) throw failure();
        headers.Authorization = `Bearer ${value.access_token}`;
        return headers;
    } catch { throw failure(); }
    finally { clearTimeout(timeout); signal?.removeEventListener('abort', abort); }
}
