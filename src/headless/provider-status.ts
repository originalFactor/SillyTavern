import crypto from 'node:crypto';
import fetch from 'node-fetch';
import { ApiError } from './contract.js';
import { redactProviderText } from './redaction.js';
import { readSettings, type HeadlessSession } from './session.js';
import { PROVIDER_PROFILES, providerBase, providerHeaders, providerModelCatalog, providerProfile } from './provider-connections.js';
import { getConfigValue } from '../util.js';
import { vertexConnection, vertexHeaders, vertexSecretKey, type VertexConnection } from './provider-vertex.js';
import { openRouterArchitectureTokenizer } from './provider-logit-bias.js';
import type { SourceVisionModel } from './source-media.js';
import { captureTextStatusConnection } from './provider-text.js';

type CapturedConnection = {
    identity: string; source: string; url?: URL; error?: ApiError; key?: string | null; vertex?: VertexConnection;
    text?: { main: string; api: string; headers: Record<string, string>; secrets: string[] };
};

type Status = { onlineStatus: 'no_connection' | 'Valid'; state: 'unchecked' | 'checking' | 'valid' | 'failed'; checkedAt: number | null };
type Observation = { identity: string; value: Status; controller?: AbortController; tokenizers?: Map<string, string>; mediaModels?: SourceVisionModel[]; novelTier?: number };
const observations = new Map<string, Observation>();
const identityKey = crypto.randomBytes(32);
const freshnessMs = 300_000;
const unchecked = (): Status => ({ onlineStatus: 'no_connection', state: 'unchecked', checkedAt: null });
// Only a status check can populate observations. Keep the reader, not a credential,
// so synchronous script reads can revalidate that observation without eager config loading.
let observationReader: typeof import('../endpoints/secrets.js').readSecret | undefined;

// These observations are ephemeral and never authorize generation. Private
// fingerprints bind them to the current settings AND matching vault value.
// Neither credential values nor connection identities leave this module.
async function connection(session: HeadlessSession) {
    // Static loading would read configuration before the application sets its config path.
    const { readSecret } = await import('../endpoints/secrets.js');
    observationReader = readSecret;
    return captureConnection(readSettings(session.directories), session.directories, readSecret);
}

function captureConnection(settings: HeadlessSession['settings'], directories: HeadlessSession['directories'], readSecret: NonNullable<typeof observationReader>): CapturedConnection {
    if (settings.main_api !== 'openai') {
        try {
            const captured = captureTextStatusConnection({ settings, directories } as HeadlessSession);
            const identity = crypto.createHmac('sha256', identityKey).update(JSON.stringify([settings, ...captured.identity])).digest('hex');
            return { identity, source: String(captured.identity[1]), url: new URL(captured.url), text: { main: String(captured.identity[0]), api: String(captured.identity[1]), headers: captured.headers, secrets: captured.secrets } };
        } catch (cause) {
            return { identity: '', source: String(settings.main_api), error: cause instanceof ApiError ? cause : new ApiError(422, 'validation', 'Invalid saved text provider connection configuration.') };
        }
    }
    const oai = settings.oai_settings ?? {};
    const source = oai.chat_completion_source ?? 'openai';
    const profile = Object.hasOwn(PROVIDER_PROFILES, source) ? providerProfile(source) : undefined;
    const key = !profile ? null : profile.proxy && oai.reverse_proxy ? String(oai.proxy_password ?? '') : readSecret(directories, source === 'vertexai' ? vertexSecretKey(oai) : profile.secretKey, null);
    const identity = crypto.createHmac('sha256', identityKey).update(JSON.stringify([settings.main_api, oai, key])).digest('hex');
    let url: URL | undefined, error: ApiError | undefined, vertex: VertexConnection | undefined;
    if (settings.main_api !== 'openai' || !profile) error = new ApiError(422, 'unsupported', `Connection checks support ${Object.keys(PROVIDER_PROFILES).filter(source => source !== 'perplexity').join(', ')}.`);
    else if (source === 'perplexity') error = new ApiError(422, 'unsupported', 'Perplexity does not support source connection checks or model discovery. Save its API key and model, then explicitly start a generation. No provider request was sent.');
    else if (!key) error = new ApiError(409, 'conflict', 'Save a provider API key before checking the connection.');
    else {
        try {
            vertex = source === 'vertexai' ? vertexConnection(oai, key) : undefined;
            url = new URL(providerModelCatalog(source, vertex?.baseUrl ?? providerBase(source, oai), getConfigValue('gemini.apiVersion', 'v1beta', 'string'), oai));
        } catch (cause) { error = cause instanceof ApiError ? cause : new ApiError(422, 'validation', 'Invalid provider connection configuration.'); }
    }
    return { identity, key, url, error, source, vertex };
}

export function invalidateProviderStatus(session: HeadlessSession) {
    const previous = observations.get(session.directories.root);
    observations.delete(session.directories.root);
    previous?.controller?.abort();
}

function current(session: HeadlessSession, identity: string) {
    const entry = observations.get(session.directories.root);
    if (entry && (entry.identity !== identity || (entry.value.checkedAt !== null && Date.now() - entry.value.checkedAt >= freshnessMs))) {
        invalidateProviderStatus(session);
        return undefined;
    }
    return entry;
}

/** Metadata only, captured synchronously with admission's settings/vault pair. */
export function observedProviderTokenizer(session: Pick<HeadlessSession, 'directories' | 'settings'>, key: string | null | undefined): string | undefined {
    const oai = session.settings.oai_settings ?? {};
    if (session.settings.main_api !== 'openai' || oai.chat_completion_source !== 'openrouter') return;
    const identity = crypto.createHmac('sha256', identityKey).update(JSON.stringify([session.settings.main_api, oai, key])).digest('hex');
    const entry = current(session as HeadlessSession, identity);
    return entry?.value.state === 'valid' ? entry.tokenizers?.get(oai.openrouter_model) : undefined;
}

/** Safe model modalities only, bound to the exact admitted account/settings/vault. */
export function observedProviderMediaModels(session: Pick<HeadlessSession, 'directories' | 'settings'>, key: string | null | undefined): readonly SourceVisionModel[] {
    if (session.settings.main_api !== 'openai') return [];
    const oai = session.settings.oai_settings ?? {};
    const identity = crypto.createHmac('sha256', identityKey).update(JSON.stringify([session.settings.main_api, oai, key])).digest('hex');
    const entry = current(session as HeadlessSession, identity);
    return entry?.value.state === 'valid' ? structuredClone(entry.mediaModels ?? []) : [];
}

/** Private, explicitly observed subscription tier only; never probes or infers a plan. */
export function readObservedNovelTier(session: HeadlessSession): number | undefined {
    if (session.settings.main_api !== 'novel' || !observationReader || !observations.has(session.directories.root)) return;
    const captured = captureConnection(session.settings, session.directories, observationReader);
    const entry = current(session, captured.identity);
    return !captured.error && entry?.value.state === 'valid' ? entry.novelTier : undefined;
}

/** Synchronous, account-bound observation only. No requests, model discovery or implicit checks. */
export function readScriptProviderObservation(session: HeadlessSession, settings: HeadlessSession['settings']) {
    if (!observationReader || !observations.has(session.directories.root)) return;
    const captured = captureConnection(settings, session.directories, observationReader);
    const entry = current(session, captured.identity);
    if (!captured.error && entry?.value.state === 'valid') {
        const model = captured.text ? settings.textgenerationwebui_settings?.openrouter_model : settings.oai_settings?.openrouter_model;
        return { onlineStatus: entry.value.onlineStatus, ...(!captured.text || captured.source === 'openrouter' ? { tokenizer: entry.tokenizers?.get(model) } : {}) };
    }
}

/** Observation only: this GET path never contacts a provider. */
export async function readProviderStatus(session: HeadlessSession): Promise<Status> {
    const captured = await connection(session);
    const entry = current(session, captured.identity);
    if (captured.error) { invalidateProviderStatus(session); return unchecked(); }
    return entry ? { ...entry.value } : unchecked();
}

/** Explicit user action; one bounded status GET, no redirects or replay. */
export async function checkProviderStatus(session: HeadlessSession): Promise<Status> {
    const captured = await connection(session);
    const previous = current(session, captured.identity);
    if (previous?.controller) throw new ApiError(409, 'conflict', 'A provider connection check is already running.');
    if (captured.error) { invalidateProviderStatus(session); throw captured.error; }
    if (!observations.has(session.directories.root) && observations.size >= 128) {
        const idle = [...observations].find(([, entry]) => !entry.controller);
        if (!idle) throw new ApiError(409, 'conflict', 'Too many provider connection checks are running.');
        observations.delete(idle[0]);
    }
    const controller = new AbortController();
    const entry: Observation = { identity: captured.identity, value: { onlineStatus: 'no_connection', state: 'checking', checkedAt: null }, controller };
    observations.set(session.directories.root, entry);
    const timeout = setTimeout(() => controller.abort(), 10_000);
    timeout.unref?.();
    const stillCurrent = async () => {
        try {
            const latest = await connection(session);
            return observations.get(session.directories.root) === entry && latest.identity === captured.identity;
        } catch { return false; }
    };
    try {
        const headers = captured.text?.headers ?? (captured.vertex ? await vertexHeaders(captured.vertex, controller.signal) : providerHeaders(captured.source, captured.key));
        const secrets = captured.text?.secrets ?? [captured.key, ...Object.entries(headers).filter(([name]) => /authorization|api.?key/i.test(name)).flatMap(([, value]) => [value, value.replace(/^Bearer\s+/i, '')])];
        const response = await fetch(captured.url!.toString(), {
            method: 'GET', headers: { ...headers, Accept: 'application/json' },
            redirect: 'manual', size: 2_097_152, signal: controller.signal,
        });
        if (!response.ok) {
            let detail = '';
            try { detail = (await response.text()).slice(0, 8192); } catch { /* Bounded or interrupted error body. */ }
            throw new ApiError(502, 'provider', `Connection check returned HTTP ${response.status}: ${redactProviderText(detail, secrets) || 'Provider rejected the request.'}`, { retryable: false });
        }
        let payload: any;
        try { payload = await response.json(); } catch { throw new ApiError(502, 'provider', 'Connection check returned invalid or oversized JSON.'); }
        const models = payload?.data ?? payload?.models ?? payload?.publisherModels;
        if (captured.text) validateTextStatus(payload, captured.text.main, captured.text.api);
        else if (!payload || Object.hasOwn(payload, 'error') || !Array.isArray(models) || models.length > 2000 || models.some(row => { const id = captured.source === 'makersuite' || captured.source === 'vertexai' ? row?.name : row?.id; return typeof id !== 'string' || !id.trim() || id.length > 1024; })) throw new ApiError(502, 'provider', 'Connection check did not return a bounded model catalog.');
        if (!await stillCurrent() || observations.get(session.directories.root) !== entry) throw new ApiError(409, 'conflict', 'Provider configuration changed during the connection check. Check the current configuration explicitly.');
        if (captured.source === 'openrouter') {
            entry.tokenizers = new Map();
            for (const model of models) {
                const tokenizer = openRouterArchitectureTokenizer(model.architecture?.tokenizer, model.id);
                if (tokenizer) entry.tokenizers.set(model.id, tokenizer);
            }
        }
        // Whitelist public modality metadata; never retain the provider payload,
        // endpoint, headers, credentials, pricing or arbitrary model properties.
        entry.mediaModels = [];
        for (const model of captured.text ? [] : models) {
            const id = captured.source === 'makersuite' || captured.source === 'vertexai' ? model.name : model.id;
            if (redactProviderText(id, secrets) !== id) continue;
            const modalities = model.architecture?.input_modalities;
            if (!Array.isArray(modalities)) continue;
            const input = [...new Set<string>(modalities.filter((value: unknown): value is string => typeof value === 'string' && ['text', 'image', 'audio', 'video'].includes(value)))];
            entry.mediaModels.push({ id, architecture: { input_modalities: input } });
        }
        if (captured.text?.main === 'novel') entry.novelTier = payload.tier;
        entry.value = { onlineStatus: 'Valid', state: 'valid', checkedAt: Date.now() };
        return { ...entry.value };
    } catch (error) {
        if (!await stillCurrent()) {
            if (observations.get(session.directories.root) === entry) invalidateProviderStatus(session);
            throw new ApiError(409, 'conflict', 'Provider configuration changed during the connection check. Check the current configuration explicitly.');
        }
        entry.value = { onlineStatus: 'no_connection', state: 'failed', checkedAt: Date.now() };
        if (error instanceof ApiError) throw error;
        throw new ApiError(502, 'provider', 'Provider connection check failed or timed out.', { retryable: false });
    } finally { clearTimeout(timeout); entry.controller = undefined; }
}

function validateTextStatus(payload: unknown, main: string, api: string): void {
    const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
    const name = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 1024;
    const catalog = (value: unknown, field: string): boolean => Array.isArray(value) && value.length <= 2000 && value.every(row => object(row) && name(row[field]));
    let valid = false;
    if (object(payload) && Object.hasOwn(payload, 'error')) valid = false;
    else if (main === 'kobold') valid = object(payload) && name(payload.result) && payload.result !== 'ReadOnly' && payload.result !== 'no_connection';
    else if (main === 'koboldhorde') valid = catalog(payload, 'name');
    else if (main === 'novel') valid = object(payload) && Number.isSafeInteger(payload.tier) && Number(payload.tier) >= 0;
    else if (api === 'togetherai') valid = catalog(payload, 'name');
    else if (api === 'ollama') valid = object(payload) && catalog(payload.models, 'name');
    else if (api === 'huggingface') valid = object(payload) && name(payload.model_id);
    else if (api === 'llamacpp') valid = object(payload) && object(payload.default_generation_settings) && Number.isSafeInteger(payload.default_generation_settings.n_ctx) && Number(payload.default_generation_settings.n_ctx) > 0;
    else valid = object(payload) && catalog(payload.data, 'id');
    if (!valid) throw new ApiError(502, 'provider', 'Connection check did not return a bounded text backend status response.');
}
