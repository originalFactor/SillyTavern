import { postProcessPrompt } from './prompt-postprocessing.js';
import yaml from 'yaml';
import fetch, { Headers } from 'node-fetch';
import type { Request } from 'express';
import { z } from 'zod';
import { readCustomProviderKey } from './provider-secrets.js';
import { OPENAI_FIXED_REASONING_EFFORT, OPENAI_REASONING_EFFORT_MAP, OPENAI_REASONING_EFFORT_MODELS, OPENAI_VERBOSITY_MODELS, VERTEX_SAFETY } from '../constants.js';

import { createSession, readSettings } from './session.js';
import type { HeadlessSession } from './session.js';
import { isCredentialField, publicConfiguration, redactProviderText } from './redaction.js';
import { ApiError } from './contract.js';
import { appendToken, isTerminal, markProviderDispatched, persistGeneration, publishGenerationProgress, setToolCalls, setUsage, shouldStopGeneration } from './generation-store.js';
import type { GenerationRecord } from './generation-store.js';
import { providerBase, providerEndpoint, providerHeaders, providerModel, providerProfile } from './provider-connections.js';
import { buildAnthropicBody, AnthropicWireDecoder } from './provider-anthropic.js';
import { buildGoogleBody, GoogleWireDecoder } from './provider-google.js';
import type { ProviderWireDecoder, ProviderWireOptions } from './provider-wire.js';
import { getConfigValue } from '../util.js';
import { OPENROUTER_ROUTING_SETTINGS, buildOpenRouterBody, OpenRouterSignatures } from './provider-openrouter.js';
import { buildAzureBody, buildDeepSeekBody, buildPerplexityBody, buildXaiBody } from './provider-compatible.js';
import { vertexConnection, vertexHeaders, vertexSecretKey } from './provider-vertex.js';
import { LOGIT_BIAS_SOURCES, validLogitBias } from './provider-logit-bias.js';
import { observedProviderMediaModels, observedProviderTokenizer } from './provider-status.js';
import { generatedImageUrls } from './provider-google-images.js';
import { providerOpenAIMediaMappers, providerParts } from './provider-messages.js';
import type { SourceVisionModel } from './source-media.js';
import { prepareTextProviderSession, hasTextProviderSession, runTextCompletion } from './provider-text.js';

// Credentials are deliberately outside the serializable session, prompt and
// journal. A worker keeps the exact connection authorized at admission.
const acceptedConnections = new WeakMap<object, any>();
const MAX_PROVIDER_CITATIONS = 128;
const MAX_PROVIDER_CITATION_BYTES = 262_144;

// Trusted lifecycle callbacks are scoped to one admitted worker, never serialized.
const settingsReadyHooks = new WeakMap<object, { hook: (settings: Record<string, unknown>) => Promise<void>; validateMessages?: (value: unknown) => unknown }>();
export function registerProviderSettingsReady(record: object, hook: (settings: Record<string, unknown>) => Promise<void>, validateMessages?: (value: unknown) => unknown): () => void {
    if (settingsReadyHooks.has(record)) throw new ApiError(409, 'conflict', 'Provider settings lifecycle is already registered.');
    settingsReadyHooks.set(record, { hook, validateMessages });
    return () => { settingsReadyHooks.delete(record); };
}

const mutableCompletionSettings = z.object({
    model: z.string().trim().min(1).max(1024).optional(),
    temperature: z.number().finite().optional(),
    max_tokens: z.number().int().positive().safe().optional(),
    max_completion_tokens: z.number().int().positive().safe().optional(),
    presence_penalty: z.number().finite().optional(),
    frequency_penalty: z.number().finite().optional(),
    top_p: z.number().finite().optional(),
    top_k: z.number().finite().optional(),
    min_p: z.number().finite().optional(),
    top_a: z.number().finite().optional(),
    repetition_penalty: z.number().finite().optional(),
    logprobs: z.boolean().optional(),
    logit_bias: z.custom<Record<string, number>>(validLogitBias).optional(),
    top_logprobs: z.number().int().min(0).max(20).optional(),
    seed: z.number().int().nonnegative().safe().optional(),
    stop: z.array(z.string().max(1_048_576)).max(1024).optional(),
    reasoning_effort: z.string().max(200).optional(),
    include_reasoning: z.boolean().optional(),
    enable_web_search: z.boolean().optional(),
    request_images: z.boolean().optional(),
    request_image_resolution: z.string().max(200).optional(),
    request_image_aspect_ratio: z.string().max(200).optional(),
    use_fallback: z.boolean().optional(),
    provider: z.array(z.string().min(1).max(200).refine(value => value.trim().length > 0)).max(256).optional(),
    quantizations: z.array(z.string().min(1).max(200).refine(value => value.trim().length > 0)).max(256).optional(),
    allow_fallbacks: z.boolean().optional(),
    middleout: z.enum(['on', 'off', 'auto']).optional(),
    verbosity: z.string().max(200).optional(),
    use_sysprompt: z.boolean().optional(),
    assistant_prefill: z.string().max(1_048_576).optional(),
}).strict();
const mutableSettingsFields = Object.keys(mutableCompletionSettings.shape);

/** Only public sampling/prompt data crosses the event boundary; connection and tool authority do not. */
async function applySettingsReady(record: GenerationRecord, body: Record<string, unknown>, source: string, secrets: unknown[], jsonSchema?: ProviderCallOptions['jsonSchema']): Promise<void> {
    const lifecycle = settingsReadyHooks.get(record);
    if (!lifecycle || shouldStopGeneration(record)) return;
    const fields = [...mutableSettingsFields, 'messages', 'stream', 'n', 'tools', 'tool_choice', 'json_schema'];
    const settings: Record<string, unknown> = { chat_completion_source: source };
    for (const field of fields) if (field !== 'json_schema' && body[field] !== undefined) settings[field] = redactToolValue(publicConfiguration(body[field]), secrets);
    if (jsonSchema) settings.json_schema = redactToolValue(publicConfiguration(jsonSchema), secrets);
    const before = structuredClone(settings);
    const signal = record.controller.signal;
    let abort!: () => void;
    // Node 20 / ES2023 do not provide Promise.withResolvers.
    try {
        await Promise.race([Promise.resolve().then(() => lifecycle.hook(settings)), new Promise<never>((_resolve, reject) => {
            abort = () => reject(new ApiError(409, 'conflict', 'Generation stopped during provider settings preparation.'));
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
        })]);
    } finally { signal.removeEventListener('abort', abort); }
    if (shouldStopGeneration(record)) return;
    let encoded: string;
    try { encoded = JSON.stringify(settings); }
    catch { throw new ApiError(400, 'validation', 'Completion settings must contain bounded JSON data.'); }
    if (Buffer.byteLength(encoded) > 32 * 1024 * 1024 || Object.keys(settings).some(field => !fields.includes(field) && field !== 'chat_completion_source')) throw new ApiError(400, 'validation', 'Completion settings contain unsupported or oversized fields.');
    // The final public event cannot switch provider, stream/result lifecycle, or approved tools/schema.
    for (const field of ['chat_completion_source', 'stream', 'n', 'tools', 'tool_choice', 'json_schema']) {
        if (JSON.stringify(settings[field]) !== JSON.stringify(before[field])) throw new ApiError(400, 'validation', 'Completion settings cannot change admitted provider or tool authority.');
    }
    const changed = mutableSettingsFields.filter(field => JSON.stringify(settings[field]) !== JSON.stringify(before[field]));
    const parsed = mutableCompletionSettings.safeParse(Object.fromEntries(mutableSettingsFields.filter(field => settings[field] !== undefined).map(field => [field, settings[field]])));
    if (!parsed.success) throw new ApiError(400, 'validation', 'Completion settings contain invalid public parameters.');
    if (JSON.stringify(settings.messages) !== JSON.stringify(before.messages)) {
        // Tool calls/results remain an exact authorized conversation, not a new execution channel.
        const toolContext = Array.isArray(body.tools) && body.tools.length > 0 || Array.isArray(body.messages) && body.messages.some(message => message && typeof message === 'object' && ('tool_calls' in message || 'role' in message && message.role === 'tool'));
        if (toolContext) throw new ApiError(400, 'validation', 'Completion settings cannot replace an admitted tool conversation.');
        if (lifecycle.validateMessages) body.messages = lifecycle.validateMessages(settings.messages);
        else {
            const messages = z.array(z.object({ role: z.enum(['system', 'user', 'assistant']), content: z.string().max(1_048_576), name: z.string().max(200).optional() }).strict()).max(10000).safeParse(settings.messages);
            if (!messages.success) throw new ApiError(400, 'validation', 'Completion settings contain invalid or unauthorized messages.');
            body.messages = messages.data;
        }
    }
    for (const field of changed) {
        if (settings[field] === undefined) delete body[field];
        else body[field] = (parsed.data as Record<string, unknown>)[field];
    }
}

/** Per-invocation options stay in the admitted connection, never in a journal. */
export type ProviderCallOptions = {
    source?: 'openai' | 'custom' | 'claude' | 'makersuite' | 'openrouter' | 'deepseek' | 'xai' | 'azure_openai' | 'vertexai' | 'perplexity';
    apiurl?: string;
    key?: string;
    stream?: boolean;
    retainResponse?: boolean | 'one-shot';
    retainChoices?: boolean;
    useActiveReplyCount?: boolean;
    custom_include_body?: Record<string, unknown>;
    custom_exclude_body?: string[];
    custom_include_headers?: Record<string, unknown>;
    parameters?: Record<string, string | number | null>;
    scriptTools?: Record<string, unknown>[];
    scriptToolChoice?: string | { type: 'function'; function: { name: string } };
    jsonSchema?: { name: string; description?: string; value: Record<string, unknown>; strict?: boolean };
    /** Helper's source-defined tool/schema eligibility, checked against the captured source. */
    toolCallSources?: readonly string[];
};

type CompletionResult = {
    text: string;
    generatedImages?: string[];
    additionalTexts?: string[];
    reasoning: string;
    reasoningSignature?: string;
    usage?: Record<string, number> | null;
    toolCalls?: any[];
    protectToolResult?: (value: any) => string;
    response?: Record<string, unknown>;
};

/** Bounded model discovery; explicit connections never inherit a saved vault key. */
export async function listCustomModels(session: Pick<HeadlessSession, 'directories'>, customApi?: { apiurl: string; key?: string }) {
    if (customApi !== undefined && (!customApi || typeof customApi !== 'object' || Array.isArray(customApi)
        || Object.keys(customApi).some(key => key !== 'apiurl' && key !== 'key')
        || typeof customApi.apiurl !== 'string' || customApi.apiurl.length > 8192
        || (customApi.key !== undefined && (typeof customApi.key !== 'string' || customApi.key.length > 8192 || /[\u0000-\u001f\u007f]/.test(customApi.key))))) {
        throw new ApiError(422, 'validation', 'Model discovery requires an apiurl and an optional bounded, single-line key.');
    }
    // Capture one authorized URL/key pair synchronously, before any network await.
    const baseUrl = customApi ? customApi.apiurl : readSettings(session.directories).oai_settings?.custom_url;
    const apiKey = customApi ? customApi.key ?? '' : readCustomProviderKey(session.directories);
    if (!customApi && !apiKey) throw new ApiError(409, 'conflict', 'Save a custom provider API key before loading its model list.');
    if (typeof baseUrl !== 'string' || !baseUrl.trim()) throw new ApiError(422, 'validation', 'A custom OpenAI-compatible base URL is required.');
    let endpoint: URL;
    try { endpoint = new URL(baseUrl.trim()); } catch { throw new ApiError(422, 'validation', 'Custom provider URL must be an absolute HTTP(S) URL.'); }
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
        throw new ApiError(422, 'validation', 'Custom provider URL must use HTTP(S) without credentials, query, or fragment.');
    }
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/models`;
    const url = endpoint.toString();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    timeout.unref?.();
    try {
        const response = await fetch(url, {
            method: 'GET',
            headers: new Headers({ ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}), Accept: 'application/json' }),
            redirect: 'manual',
            signal: controller.signal,
            size: 2_097_152,
        });
        if (!response.ok) {
            let detail = '';
            try { detail = await response.text(); } catch { detail = 'Model list response exceeded its size limit.'; }
            throw new ApiError(502, 'provider', `Model list request returned HTTP ${response.status}: ${redactProviderText(detail.slice(0, 8192), [apiKey]) || 'Provider rejected the request.'}`, { retryable: false });
        }
        let payload: any;
        try { payload = await response.json(); } catch { throw new ApiError(502, 'provider', 'Custom endpoint returned an invalid or oversized model list.'); }
        const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : null;
        if (!rows) throw new ApiError(502, 'provider', 'Custom endpoint model list must contain a data array.');
        const seen = new Set<string>();
        const models: { id: string; name: string; contextWindow?: number; maxTokens?: number }[] = [];
        for (const item of rows) {
            const rawId = customApi ? String(item?.id ?? item?.name ?? '').trim() : item?.id;
            if (!item || typeof rawId !== 'string' || !rawId.trim() || rawId.length > 1024 || seen.has(rawId)) continue;
            seen.add(rawId);
            const id = redactProviderText(rawId, [apiKey]);
            const name = typeof item.name === 'string' && item.name.trim() ? item.name.slice(0, 1024) : rawId;
            const contextWindow = positiveInteger(item.contextWindow ?? item.context_window ?? item.context_length);
            const maxTokens = positiveInteger(item.maxTokens ?? item.max_tokens ?? item.max_output_tokens ?? item.max_completion_tokens);
            models.push({ id, name: redactProviderText(name, [apiKey]), ...(contextWindow ? { contextWindow } : {}), ...(maxTokens ? { maxTokens } : {}) });
        }
        return { models };
    } catch (error: any) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(502, 'provider', `Could not load custom provider models: ${redactProviderText(error?.type ?? 'connection_error', [apiKey])}`, { retryable: true });
    } finally {
        clearTimeout(timeout);
    }
}

function positiveInteger(value: any) {
    const number = typeof value === 'number' ? value : Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

export async function prepareProviderSession(request: Request, options: ProviderCallOptions = {}) {
    // Snapshot caller-owned objects before the first asynchronous boundary.
    const custom = structuredClone(options);
    if (custom.key !== undefined && (typeof custom.key !== 'string' || /[^\t\x20-\x7e\x80-\xff]/.test(custom.key))) throw new ApiError(400, 'validation', 'Per-call API key must be valid HTTP header text.');
    if (custom.stream !== undefined && typeof custom.stream !== 'boolean') throw new ApiError(400, 'validation', 'Per-call stream must be boolean.');
    if (custom.retainResponse !== undefined && typeof custom.retainResponse !== 'boolean' && custom.retainResponse !== 'one-shot') throw new ApiError(400, 'validation', 'retainResponse must be boolean or one-shot.');
    if (custom.retainChoices !== undefined && typeof custom.retainChoices !== 'boolean') throw new ApiError(400, 'validation', 'retainChoices must be boolean.');
    if (custom.useActiveReplyCount !== undefined && typeof custom.useActiveReplyCount !== 'boolean') throw new ApiError(400, 'validation', 'useActiveReplyCount must be boolean.');
    // The endpoint reads configuration during module initialization; defer it
    // until the application's config path has been initialized.
    const { readSecret } = await import('../endpoints/secrets.js');
    // No await between reading settings and the matching credential value.
    const session = createSession(request);
    if (session.settings.main_api !== 'openai') return prepareTextProviderSession(request, custom);
    const saved = session.settings.oai_settings ?? {};
    const replyCount = custom.useActiveReplyCount ? saved.n : undefined;
    if (replyCount !== undefined && (!Number.isSafeInteger(replyCount) || replyCount < 1)) throw new ApiError(400, 'validation', 'Active reply_count must be a positive safe integer. No provider request was sent.');
    const source = custom.source ?? (custom.apiurl ? 'openai' : String(saved.chat_completion_source ?? 'openai'));
    const profile = providerProfile(source);
    const toolOptionsSupported = custom.toolCallSources === undefined || custom.toolCallSources.includes(source);
    const proxy = profile.proxy && saved.reverse_proxy;
    // Never send a saved vault or proxy credential to a script-selected alternate URL.
    const key = custom.apiurl ? custom.key ?? '' : proxy ? String(saved.proxy_password ?? '') : readSecret(session.directories, source === 'vertexai' ? vertexSecretKey(saved) : profile.secretKey, null);
    const vertex = source === 'vertexai' ? vertexConnection(saved, key, custom.apiurl) : undefined;
    const baseUrl = vertex?.baseUrl ?? providerBase(source, saved, custom.apiurl);
    const url = profile.format === 'google-generate-content' ? baseUrl : providerEndpoint(source, baseUrl, '', false, undefined, saved);
    const modelCatalog = !custom.apiurl && source === saved.chat_completion_source ? observedProviderMediaModels(session, key) : [];
    const privateHeaders = vertex ? await vertexHeaders(vertex) : undefined;
    let sameEndpoint = !custom.apiurl;
    if (custom.apiurl) {
        try { sameEndpoint = baseUrl === providerBase(source, saved); }
        catch { /* An invalid inactive saved URL does not invalidate an explicit per-call URL. */ }
    }
    const connection = {
        format: profile.format, source, key, url, baseUrl,
        tokenizerModel: source === 'openrouter' && !custom.apiurl ? observedProviderTokenizer(session, key) : undefined,
        googleVersion: getConfigValue('gemini.apiVersion', 'v1beta', 'string'),
        modelCatalog,
        headers: privateHeaders,
        sourceSettings: source === 'openrouter' ? {
            enableThoughtSignatures: getConfigValue('gemini.thoughtSignatures', true, 'boolean'),
            cacheSystemPrompt: getConfigValue('claude.enableSystemPromptCache', false, 'boolean'),
            cacheDepth: getConfigValue('claude.cachingAtDepth', -1, 'number'),
            cacheTtl: getConfigValue('claude.extendedTTL', false, 'boolean') ? '1h' : '5m',
        } : undefined,
        savedCustomSettings: source === 'custom' && sameEndpoint ? {
            includeBody: saved.custom_include_body, excludeBody: saved.custom_exclude_body, includeHeaders: saved.custom_include_headers,
        } : undefined,
        customSettings: custom.source === 'custom' ? {
            includeBody: custom.custom_include_body, excludeBody: custom.custom_exclude_body, includeHeaders: custom.custom_include_headers,
        } : undefined,
        macroModel: providerModel({ ...saved, chat_completion_source: source }),
        customAuthorization: custom.apiurl && custom.key && source === 'custom' ? custom.key : undefined,
        includeBody: source === 'custom' && sameEndpoint ? saved.custom_include_body : undefined,
        excludeBody: source === 'custom' && sameEndpoint ? saved.custom_exclude_body : undefined,
        includeHeaders: source === 'custom' && sameEndpoint ? saved.custom_include_headers : undefined,
        stream: custom.stream,
        retainResponse: custom.retainResponse,
        retainChoices: custom.retainChoices,
        replyCount: replyCount > 1 && ['openai', 'azure_openai', 'custom', 'xai'].includes(source)
            && !(['openai', 'azure_openai'].includes(source) && /^o1/.test(providerModel({ ...saved, chat_completion_source: source }))) ? replyCount : undefined,
        parameters: custom.parameters,
        scriptTools: toolOptionsSupported ? custom.scriptTools : undefined,
        scriptToolChoice: toolOptionsSupported ? custom.scriptToolChoice : undefined,
        jsonSchema: toolOptionsSupported ? custom.jsonSchema : undefined,
        postProcessingType: saved.custom_prompt_post_processing,
    };
    if (custom.retainChoices && connection.replyCount > 128) throw new ApiError(400, 'validation', 'Active reply_count cannot exceed 128 when retaining choices. No provider request was sent.');
    if (custom.source === 'custom') {
        if (custom.custom_include_body !== undefined) connection.includeBody = yaml.stringify(custom.custom_include_body);
        if (custom.custom_exclude_body !== undefined) connection.excludeBody = yaml.stringify(custom.custom_exclude_body);
        if (custom.custom_include_headers !== undefined) connection.includeHeaders = yaml.stringify(custom.custom_include_headers);
    }
    session.settings.oai_settings = { ...saved, chat_completion_source: source };
    // These may contain credentials; they are private connection state, not
    // serializable prompt-worker/session data (including for per-call options).
    for (const field of ['custom_include_headers', 'custom_include_body', 'custom_exclude_body', 'proxy_password']) delete session.settings.oai_settings[field];
    acceptedConnections.set(session, connection);
    return session;
}

/** A nested source continue retains its admitted connection, but never requests alternatives. */
export function singleChoiceProviderSession(session: HeadlessSession): HeadlessSession {
    const connection = acceptedConnections.get(session);
    if (!connection?.replyCount) return session;
    const continued = { ...session };
    acceptedConnections.set(continued, { ...connection, replyCount: undefined, retainChoices: false });
    return continued;
}

/** An admitted final model may follow an empty active source-model conversion. */
export function hasProviderModelOverride(session: object): boolean {
    return typeof acceptedConnections.get(session)?.parameters?.model === 'string';
}

/** Media gates use only the identity-bound catalog captured at admission. */
export function providerMediaModels(session: object): readonly SourceVisionModel[] {
    return acceptedConnections.get(session)?.modelCatalog ?? [];
}

/** A catalog observation chooses encoding only; it never authorizes dispatch. */
export async function providerTokenizerModel(session: { settings: Record<string, any>; directories?: HeadlessSession['directories'] }): Promise<string | undefined> {
    const accepted = acceptedConnections.get(session);
    if (accepted) return accepted.tokenizerModel;
    if (!session.directories || session.settings.oai_settings?.chat_completion_source !== 'openrouter') return;
    const { readSecret, SECRET_KEYS } = await import('../endpoints/secrets.js');
    return observedProviderTokenizer({ settings: session.settings, directories: session.directories }, readSecret(session.directories, SECRET_KEYS.OPENROUTER, null));
}

/** Explicit Helper streaming overrides the captured account preference, not model gates. */
export function providerRequestStream(session: Pick<HeadlessSession, 'settings'>): boolean {
    const stream = acceptedConnections.get(session)?.stream ?? session.settings.oai_settings?.stream_openai;
    return stream === undefined || Boolean(stream);
}

/** Saved YAML expands in source order, before per-call YAML replaces it. Never serialize it. */
export function expandSavedProviderSettings(session: object, expand: (text: string, model: string | undefined) => string): void {
    const connection = acceptedConnections.get(session);
    if (!connection?.savedCustomSettings) return;
    try {
        for (const field of ['includeBody', 'excludeBody', 'includeHeaders']) {
            const saved = connection.savedCustomSettings[field];
            const value = typeof saved === 'string' && saved ? expand(saved, connection.macroModel) : saved;
            if (connection.customSettings?.[field] === undefined) connection[field] = value;
        }
    } catch {
        // Evaluator errors and diagnostics can contain private YAML or headers.
        throw new ApiError(422, 'validation', 'Saved custom provider macros could not be prepared. No provider request was sent.');
    }
}

export async function runSessionCompletion(request: any, providerRequest: any, record: any, session: any, clientTools: Record<string, any>[] = []): Promise<CompletionResult> {
    if (hasTextProviderSession(session)) return runTextCompletion(request, providerRequest, record, session, settingsReadyHooks.get(record)?.hook);
    const connection: any = acceptedConnections.get(session);
    const requestSource = String(providerRequest.chat_completion_source ?? 'openai');
    const profile = providerProfile(requestSource);
    const format = providerRequest.provider_format ?? profile.format;
    if (format !== profile.format) throw new ApiError(422, 'unsupported', 'The provider wire format does not match its configured source.');
    if (connection && (connection.format !== format || connection.source !== requestSource)) throw new ApiError(409, 'conflict', 'The accepted provider connection changed inside the generation.');
    return runChatCompletion(request, providerRequest, record, connection, session, clientTools);
}
export const runSessionChatCompletion = runSessionCompletion;

/**
 * @typedef {object} ProviderResult
 * @property {string} text Generated text
 * @property {string} reasoning Generated reasoning
 * @property {Record<string, any>|null} usage Provider usage counts
 * @property {object} [response] Actual redacted one-shot envelope, only for admitted opt-in calls
 */

/**
 * Sends the assembled Chat Completion request directly to the configured provider.
 * @param {import('express').Request} originalRequest Authenticated source request
 * @param {Record<string, any>} providerRequest Provider request body
 * @param {import('./generation-store.js').GenerationRecord} record Generation record
 * @returns {Promise<ProviderResult>} Provider result
 */
export async function runChatCompletion(originalRequest: import('express').Request, providerRequest: Record<string, any>, record: import('./generation-store.js').GenerationRecord, acceptedConnection: any = null, acceptedSession: any = null, clientTools: any[] = []): Promise<CompletionResult> {
    // Static loading would read configuration before the application sets its config path.
    const { readSecret } = await import('../endpoints/secrets.js');
    const request = structuredClone(providerRequest);
    const source = String(request.chat_completion_source ?? 'openai');
    const profile = providerProfile(source);
    if (source === 'perplexity' && ['tools', 'tool_choice', 'functions', 'function_call'].some(field => request[field] !== undefined)) throw new ApiError(422, 'unsupported', 'Perplexity tool input is not supported. No provider request was sent.');
    if (request.provider_format && request.provider_format !== profile.format) throw new ApiError(422, 'unsupported', 'The provider wire format does not match its configured source.');
    const apiKey = acceptedConnection ? acceptedConnection.key : (profile.proxy && request.reverse_proxy ? String(request.proxy_password ?? '') : readSecret(originalRequest.user.directories, source === 'vertexai' ? vertexSecretKey(request) : profile.secretKey, null));
    const vertex = !acceptedConnection && source === 'vertexai' ? vertexConnection(request, apiKey) : undefined;
    const baseUrl = acceptedConnection?.baseUrl ?? vertex?.baseUrl ?? providerBase(source, request);
    let url = acceptedConnection?.url ?? (profile.format === 'google-generate-content' ? baseUrl : providerEndpoint(source, baseUrl, '', false, undefined, request));
    let headers: Headers;
    try { headers = new Headers(acceptedConnection?.headers ?? (vertex ? await vertexHeaders(vertex, record.controller.signal) : providerHeaders(source, apiKey))); }
    catch (error) { if (error instanceof ApiError) throw error; throw new ApiError(422, 'validation', 'The provider credential could not be prepared. No provider request was sent.'); }
    // Source frontend normalization uses the admitted model, before Helper
    // parameter overrides and settings callbacks. The request is already cloned;
    // detach only filtered content arrays, retaining user arrays even when shared.
    if (typeof request.model === 'string' && request.model.toLowerCase().includes('deepseek-v4-flash-vision-exp') && Array.isArray(request.messages)) {
        let retained = 0;
        for (const message of request.messages) {
            if ((message.role === 'system' || message.role === 'assistant') && Array.isArray(message.content)) {
                if (message.content.some((part: any) => part?.type === 'image_url')) message.content = message.content.filter((part: any) => part?.type !== 'image_url');
                if (!message.content.length) continue;
            }
            request.messages[retained++] = message;
        }
        request.messages.length = retained;
    }
    if ((source === 'openai' || source === 'azure_openai') && /^o1/.test(request.model)
        || source === 'openrouter' && /^openai\/o1/.test(request.model)) {
        if (Array.isArray(request.messages)) for (const message of request.messages) if (message?.role === 'system') message.role = 'user';
    }
    let body: Record<string, any> = {
        model: request.model,
        messages: request.messages,
        temperature: request.temperature,
        max_tokens: request.max_tokens,
        max_completion_tokens: request.max_completion_tokens,
        stream: request.stream === false ? false : acceptedConnection?.stream ?? request.stream ?? true,
        n: acceptedConnection?.replyCount,
        presence_penalty: request.presence_penalty,
        frequency_penalty: request.frequency_penalty,
        top_p: request.top_p,
        logit_bias: request.logit_bias,
        stop: request.stop,
        top_k: request.top_k,
        min_p: request.min_p,
        top_a: request.top_a,
        repetition_penalty: request.repetition_penalty,
        reasoning_effort: request.reasoning_effort,
        include_reasoning: request.include_reasoning,
        enable_web_search: request.enable_web_search,
        request_images: request.request_images,
        request_image_resolution: request.request_image_resolution,
        request_image_aspect_ratio: request.request_image_aspect_ratio,
        verbosity: request.verbosity,
        use_sysprompt: request.use_sysprompt,
        assistant_prefill: request.assistant_prefill,
    };
    if (source === 'openrouter') for (const [field] of OPENROUTER_ROUTING_SETTINGS) if (request[field] !== undefined) body[field] = request[field];
    if (typeof request.logprobs === 'number' && request.logprobs > 0) {
        body.logprobs = true;
        body.top_logprobs = request.logprobs;
    }
    if (typeof request.seed === 'number' && Number.isSafeInteger(request.seed) && request.seed >= 0) body.seed = request.seed;
    if (acceptedConnection?.parameters) {
        for (const [name, value] of Object.entries(acceptedConnection.parameters)) {
            if (value === null) delete body[name];
            else body[name] = value;
        }
    }
    if (acceptedConnection?.scriptTools?.length) {
        body.messages = request.messages;
        body.tools = acceptedConnection.scriptTools;
        body.tool_choice = acceptedConnection.scriptToolChoice ?? 'auto';
        delete body.functions;
        delete body.function_call;
    }
    // Source public settings callbacks precede private backend YAML processing.
    // Native client tools remain immutable even before this public projection.
    if (clientTools.length) {
        body.messages = request.messages;
        body.tools = clientTools;
        body.tool_choice = request.tool_choice ?? 'auto';
        delete body.functions;
        delete body.function_call;
    }
    const endpoint = new URL(url);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new ApiError(422, 'validation', 'Provider URL must use HTTP(S) without embedded credentials.');
    if (source === 'custom') mergeYamlIntoHeaders(headers, acceptedConnection ? acceptedConnection.includeHeaders : request.custom_include_headers);
    // Explicit URL + key has source priority over custom Authorization headers.
    if (acceptedConnection?.customAuthorization) setAuthorization(headers, acceptedConnection.customAuthorization);
    const authorization = originalRequest.headers?.authorization;
    const secrets = [apiKey, authorization, authorization?.replace(/^Bearer\s+/i, '')];
    for (const [key, value] of headers) if (/authorization|api.?key|cookie|token|secret/i.test(key)) secrets.push(value, value.replace(/^Bearer\s+/i, ''));
    collectBodySecrets(body, secrets);
    await applySettingsReady(record, body, source, secrets, acceptedConnection?.jsonSchema);
    if (shouldStopGeneration(record)) return { text: record.text, reasoning: record.reasoning, usage: record.usage };
    if (!LOGIT_BIAS_SOURCES.has(source)) delete body.logit_bias;
    if (body.logit_bias !== undefined && !validLogitBias(body.logit_bias)) throw new ApiError(400, 'validation', 'Completion settings contain invalid logit_bias token IDs or values.');
    const publicMessages = body.messages, parameterModel = body.model;
    const reasoningEffort = body.reasoning_effort, verbosity = body.verbosity, stoppingStrings = body.stop;
    const includeReasoning = body.include_reasoning;
    const enableWebSearch = body.enable_web_search;
    const useSystemPrompt = body.use_sysprompt;
    const assistantPrefill = body.assistant_prefill;
    delete body.assistant_prefill;
    delete body.use_sysprompt;
    delete body.include_reasoning;
    delete body.enable_web_search;
    delete body.reasoning_effort;
    delete body.verbosity;
    if (source !== 'openrouter') for (const [field] of OPENROUTER_ROUTING_SETTINGS) delete body[field];
    if (source === 'custom') mergeYamlIntoObject(body, acceptedConnection ? acceptedConnection.includeBody : request.custom_include_body);
    // Backend model gates use the public model, not a model replaced by YAML.
    if (reasoningEffort && OPENAI_REASONING_EFFORT_MODELS.includes(parameterModel)) body.reasoning_effort = OPENAI_FIXED_REASONING_EFFORT[parameterModel] ?? (OPENAI_REASONING_EFFORT_MAP as Record<string, string>)[reasoningEffort] ?? reasoningEffort;
    if (reasoningEffort && source === 'custom' && /^koboldcpp\/(.+)$/.test(parameterModel)) body.reasoning_effort = reasoningEffort;
    if (verbosity && OPENAI_VERBOSITY_MODELS.test(parameterModel)) body.verbosity = verbosity;
    if (Array.isArray(stoppingStrings) && stoppingStrings.length) body.stop = stoppingStrings;
    if (acceptedConnection?.jsonSchema) {
        const { name, description, value, strict } = acceptedConnection.jsonSchema;
        body.response_format = { type: 'json_schema', json_schema: { name, ...(description !== undefined ? { description } : {}), schema: value, strict: strict ?? true } };
    }
    if (acceptedConnection?.scriptTools?.length) {
        body.messages = publicMessages;
        body.tools = acceptedConnection.scriptTools;
        body.tool_choice = acceptedConnection.scriptToolChoice ?? 'auto';
        delete body.functions;
        delete body.function_call;
    }
    // Root exclusions follow Helper tools/schema; native execution retains its approved context.
    if (source === 'custom') excludeKeysByYaml(body, acceptedConnection ? acceptedConnection.excludeBody : request.custom_exclude_body);
    if (clientTools.length) {
        body.messages = publicMessages;
        body.tools = clientTools;
        body.tool_choice = request.tool_choice ?? 'auto';
        delete body.functions;
        delete body.function_call;
    }
    collectBodySecrets(body, secrets);
    if (source !== 'perplexity' && body.messages === publicMessages && Array.isArray(body.messages)) body.messages = postProcessPrompt(body.messages, acceptedConnection ? acceptedConnection.postProcessingType : request.custom_prompt_post_processing, request);
    // Source model-specific normalization follows message postprocessing.
    if (source === 'openai' && /^o1/.test(body.model)) {
        if (body.model === 'o1' || body.model === 'o1-2024-12-17') body.stream = false;
        delete body.n;
        if (Array.isArray(body.messages)) for (const message of body.messages) if (message?.role === 'system') message.role = 'user';
    }
    const wireOptions: ProviderWireOptions = {
        jsonSchema: acceptedConnection?.jsonSchema,
        showThoughts: includeReasoning,
        enableWebSearch,
        reasoningEffort,
        useSystemPrompt,
        assistantPrefill,
        verbosity,
        userName: request.user_name ?? acceptedSession?.userName,
        charName: request.char_name,
        groupNames: request.group_names,
        sourceSettings: acceptedConnection?.sourceSettings,
        schemaViaTool: !/claude-fable-5-1/.test(body.model),
    };
    const streaming = body.stream === true;
    if (source === 'claude') {
        body = buildAnthropicBody(body, wireOptions);
        wireOptions.enableWebSearch = body.tools?.some((tool: Record<string, unknown>) => tool.type === 'web_search_20250305' && tool.name === 'web_search') === true;
    }
    if (source === 'openrouter') body = buildOpenRouterBody(body, wireOptions);
    if (source === 'deepseek') body = buildDeepSeekBody(body, wireOptions);
    if (source === 'perplexity') body = buildPerplexityBody(body, wireOptions, acceptedConnection ? acceptedConnection.postProcessingType : request.custom_prompt_post_processing);
    if (source === 'xai') body = buildXaiBody(body, wireOptions);
    if (source === 'azure_openai') body = buildAzureBody(body, wireOptions);
    if ((source === 'openai' || source === 'custom') && Array.isArray(body.messages)) {
        const mediaMappers = providerOpenAIMediaMappers(source);
        for (const message of body.messages) if (Array.isArray(message.content)) message.content = providerParts(message.content, undefined, mediaMappers);
    }
    if (profile.format === 'google-generate-content') {
        url = providerEndpoint(source, baseUrl, String(body.model ?? ''), body.stream === true, acceptedConnection?.googleVersion ?? getConfigValue('gemini.apiVersion', 'v1beta', 'string'));
        body = buildGoogleBody(body, wireOptions);
        if (source === 'vertexai') {
            body.safetySettings = VERTEX_SAFETY;
            if (body.generationConfig.thinkingConfig?.thinkingBudget === 0) body.generationConfig.thinkingConfig.includeThoughts = false;
        }
    }
    // These are source frontend controls, not OpenAI-compatible wire fields.
    delete body.request_images;
    delete body.request_image_resolution;
    delete body.request_image_aspect_ratio;
    if (acceptedConnection?.retainChoices && body.n !== undefined && (!Number.isSafeInteger(body.n) || body.n < 1 || body.n > 128)) throw new ApiError(400, 'validation', 'Retained completion n must be an integer between 1 and 128. No provider request was sent.');
    const controller = new AbortController();
    const abort = () => controller.abort();
    record.controller.signal.addEventListener('abort', abort, { once: true });
    if (record.controller.signal.aborted) controller.abort();
    const timeout = setTimeout(abort, 300_000);
    timeout.unref?.();
    try {
        if (controller.signal.aborted || isTerminal(record.status)) return { text: record.text, reasoning: record.reasoning, usage: record.usage };
        markProviderDispatched(record);
        const response = await fetch(url, {
            method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal,
            redirect: 'manual', size: 8_388_608,
        });
        if (!response.ok) {
            let detail = '';
            const detailTimeout = setTimeout(abort, 3_000);
            detailTimeout.unref?.();
            try {
                let bytes = 0;
                for await (const chunk of response.body ?? []) {
                    bytes += chunk.length;
                    detail += chunk.toString('utf8');
                    if (bytes > 8192) { detail = detail.slice(0, 8192) + ' [truncated]'; (response.body as any).destroy(); break; }
                }
            } catch { detail ||= 'Provider error details unavailable.'; } finally { clearTimeout(detailTimeout); }
            const safe = redactProviderText(detail, secrets);
            console.warn('[api-v1]', record.requestId, 'provider_error', response.status);
            throw new ApiError(502, 'provider', `HTTP ${response.status}: ${safe || 'Provider rejected the request.'}`, { retryable: false });
        }
        if (!response.body) throw new ApiError(502, 'unknown', 'Provider returned no response body; the generation outcome is unknown. Do not replay automatically.');
        const contentType = response.headers.get('content-type') ?? '';
        const stream = new ProviderSseDecoder(record, secrets, source, acceptedConnection?.retainChoices === true);
        const packet = (value: Record<string, any>) => stream.acceptPacket(value, contentType.toLowerCase().includes('text/event-stream'));
        const wire: ProviderWireDecoder | undefined = source === 'claude' ? new AnthropicWireDecoder(packet, wireOptions)
            : profile.format === 'google-generate-content' ? new GoogleWireDecoder(packet, wireOptions) : undefined;
        let retainedResponse: Record<string, unknown> | undefined;
        if (acceptedConnection?.retainResponse === true && contentType.toLowerCase().includes('text/event-stream')) {
            (response.body as NodeJS.ReadableStream & { destroy(): void }).destroy();
            throw new ApiError(502, 'unknown', 'Provider returned SSE instead of a one-shot response; the generation outcome is unknown. Do not replay automatically.');
        }
        if (!contentType.toLowerCase().includes('text/event-stream')) {
            // Body customizations may disable/remove stream. Parse the actual
            // one-shot response without a second, potentially billable request.
            if (streaming || !contentType.toLowerCase().includes('application/json')) {
                (response.body as NodeJS.ReadableStream & { destroy(): void }).destroy();
                throw new ApiError(502, 'unknown', 'Provider did not return an SSE stream; the generation outcome is unknown.');
            }
            const envelope: unknown = await response.json();
            if (shouldStopGeneration(record)) return { text: stream.text, reasoning: stream.reasoning, usage: stream.usage };
            if (wire) wire.oneShot(envelope);
            else if (acceptedConnection?.retainChoices) {
                const parsed = z.record(z.string(), z.unknown()).safeParse(envelope);
                if (!parsed.success) throw new ApiError(502, 'unknown', 'Provider returned an invalid Chat Completion response; the generation outcome is unknown.');
                stream.acceptPacket(parsed.data, false);
            } else {
                const parsed = completionSchema.safeParse(envelope);
                if (!parsed.success) throw new ApiError(502, 'unknown', 'Provider returned an invalid Chat Completion response; the generation outcome is unknown.');
                // Reuse the bounded output/usage/tool decoder for a complete reply.
                const choices = parsed.data.choices?.map(choice => ({ ...choice, message: { ...choice.message, ...(choice.message.tool_calls ? { tool_calls: choice.message.tool_calls.map((call, index) => ({ ...call, index })) } : {}) } }));
                stream.acceptPacket({ ...parsed.data, choices }, false);
            }
            if (acceptedConnection?.retainResponse && envelope && typeof envelope === 'object' && !Array.isArray(envelope)) retainedResponse = envelope as Record<string, unknown>;
        } else {
            const decoder = new TextDecoder('utf-8', { fatal: true });
            let bytes = 0;
            const responseStream = response.body as unknown as NodeJS.ReadableStream & AsyncIterable<Buffer> & { destroy(): void };
            for await (const chunk of responseStream) {
                if (isTerminal(record.status)) return { text: stream.text, reasoning: stream.reasoning, usage: stream.usage };
                bytes += chunk.length;
                if (bytes > 16_777_216) {
                    responseStream.destroy();
                    throw new ApiError(502, 'unknown', 'Provider stream exceeded its size limit; the generation outcome is unknown.');
                }
                const text = decoder.decode(chunk, { stream: true });
                if (wire) wire.push(text);
                else stream.push(text);
                if (shouldStopGeneration(record)) return { text: stream.text, reasoning: stream.reasoning, usage: stream.usage };
            }
            if (wire) wire.push(decoder.decode(), true);
            else stream.push(decoder.decode(), true);
        }
        if (shouldStopGeneration(record)) return { text: stream.text, reasoning: stream.reasoning, usage: stream.usage };
        if (!stream.completed) throw new ApiError(502, 'unknown', 'Provider stream ended without a completion marker. Partial text was not saved; the generation may have been billed.');
        const additionalTexts = stream.retainedTexts();
        const choicesResult = additionalTexts === undefined ? {} : { additionalTexts };
        const openAiStream = stream as ProviderSseDecoder;
        if (openAiStream && openAiStream.toolCalls.length && openAiStream.finishReason && openAiStream.finishReason !== 'tool_calls') {
            throw new ApiError(502, 'unknown', 'Provider did not finish its tool calls; the generation outcome is unknown.');
        }
        const toolCalls: any[] = openAiStream ? openAiStream.validatedToolCalls() : [];
        // Retain only the actual envelope, after the same terminal/tool validation
        // used by normalized callers. Never reconstruct it from the decoder.
        const responseResult = retainedResponse ? { response: redactCompletionResponse(retainedResponse, secrets) } : {};
        const signatureResult = record.reasoningSignature ? { reasoningSignature: record.reasoningSignature as string } : {};
        const imagesResult = stream.generatedImages.length ? { generatedImages: stream.generatedImages } : {};
        if (toolCalls.length) {
            const redacted = toolCalls.map((call: any) => ({
                id: redactProviderText(call.id, secrets),
                name: redactProviderText(call.function.name, secrets),
                arguments: JSON.stringify(redactToolValue(publicConfiguration(JSON.parse(call.function.arguments)), secrets)),
                ...(call.thought_signature ? { thought_signature: redactProviderText(call.thought_signature, secrets) } : {}),
            }));
            setToolCalls(record, redacted);
            if (clientTools.length) {
                const names = new Set(clientTools.map(tool => tool.function.name));
                if (toolCalls.some((call: any) => !names.has(call.function.name)) || JSON.stringify(redacted.map((call: any) => ({ id: call.id, name: call.name, arguments: call.arguments }))) !== JSON.stringify(toolCalls.map((call: any) => ({ id: call.id, name: call.function.name, arguments: JSON.stringify(JSON.parse(call.function.arguments)) })))) {
                    throw new ApiError(422, 'unsupported', 'The provider requested an unavailable tool or credential-bearing arguments. Inspect the redacted proposals.');
                }
                return { text: stream.text, reasoning: stream.reasoning, usage: stream.usage,
                    toolCalls, protectToolResult: (value: any) => redactProviderText(value, secrets), ...signatureResult, ...responseResult, ...choicesResult, ...imagesResult };
            }
            if (acceptedConnection?.scriptTools?.length) {
                const names = new Set(acceptedConnection.scriptTools.map((tool: any) => tool.function.name));
                if (toolCalls.some((call: any) => !names.has(call.function.name))) throw new ApiError(422, 'unsupported', 'The provider requested a function absent from the submitted tool definitions. Inspect the retained proposal.');
                return { text: stream.text, reasoning: stream.reasoning, usage: stream.usage, toolCalls, ...signatureResult, ...responseResult, ...choicesResult, ...imagesResult };
            }
            throw new ApiError(422, 'unsupported', 'Provider requested tool execution, but the native tool authorization lifecycle is not configured.');
        }
        return { text: stream.text, reasoning: stream.reasoning, usage: stream.usage, ...signatureResult, ...responseResult, ...choicesResult, ...imagesResult };
    } catch (error: any) {
        if (error instanceof ApiError) throw error;
        // A transport failure after dispatch cannot prove that the provider did
        // not execute the request. Never turn this into a replayable failure.
        throw new ApiError(502, 'unknown', `Provider connection failed; the generation outcome is unknown and may have been billed. ${redactProviderText(error?.type ?? 'transport_error', secrets)}`);
    } finally {
        clearTimeout(timeout);
        record.controller.signal.removeEventListener('abort', abort);
    }
}

function customEndpoint(baseUrl: unknown) {
    if (typeof baseUrl !== 'string' || !baseUrl.trim()) throw new ApiError(422, 'validation', 'A custom OpenAI-compatible base URL is required.');
    let endpoint: URL;
    try { endpoint = new URL(baseUrl.trim()); } catch { throw new ApiError(422, 'validation', 'Custom provider URL must be an absolute HTTP(S) URL.'); }
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new ApiError(422, 'validation', 'Custom provider URL must use HTTP(S) without credentials, query, or fragment.');
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/chat/completions`;
    return endpoint.toString();
}
function setAuthorization(headers: Headers, key: string | null | undefined): void {
    try {
        if (key) headers.set('Authorization', `Bearer ${key}`);
        else headers.delete('Authorization');
    } catch { throw new ApiError(422, 'validation', 'The provider credential is not valid HTTP header text. No provider request was sent.'); }
}

function collectBodySecrets(value: unknown, secrets: Array<string | null | undefined>, credential = false): void {
    if (typeof value === 'string') { if (credential && value) secrets.push(value); return; }
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) collectBodySecrets(item, secrets, credential || /authorization|api.?key|cookie|token|secret|password/i.test(key));
}

function redactToolValue(value: any, secrets: any): any {
    if (typeof value === 'string') return redactProviderText(value, secrets);
    if (Array.isArray(value)) return value.map((item: any) => redactToolValue(item, secrets));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]): any  => [redactProviderText(key, secrets), redactToolValue(item, secrets)]));
    }
    return value;
}

/** Redact the private parsed envelope in place, without copying opaque provider data. */
function redactCompletionResponse<T extends object>(response: T, secrets: Array<string | null | undefined>): T {
    const credentialField = (key: string) => isCredentialField(key) || /^(?:.*[-_])?(?:authorization|api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token|token|cookies?|set[-_]cookie|password|secret)$/i.test(key);
    const protectedValues = [...secrets];
    const pending: { value: object; credential: boolean }[] = [{ value: response, credential: false }];
    // Credential fields in the response can also be echoed under innocent keys.
    // Collect them before redacting any part of the envelope.
    while (pending.length) {
        const { value, credential } = pending.pop()!;
        const entries: [string, unknown][] = Object.entries(value);
        for (const [key, item] of entries) {
            const privateValue = credential || credentialField(key);
            if (typeof item === 'string' && privateValue && item) protectedValues.push(item, item.replace(/^Bearer\s+/i, ''));
            else if (item && typeof item === 'object') pending.push({ value: item, credential: privateValue });
        }
    }
    // Tool arguments and other opaque strings may contain JSON-escaped secrets.
    const known = [...new Set(protectedValues.filter((value): value is string => typeof value === 'string' && value.length > 0))];
    const escaped = known.map(value => JSON.stringify(value).slice(1, -1));
    const allSecrets = [...new Set([...known, ...escaped])];
    const objects: object[] = [response];
    while (objects.length) {
        const value = objects.pop()!;
        const entries: [string, unknown][] = Object.entries(value);
        for (const [key, item] of entries) {
            const safeKey = redactProviderText(key, allSecrets);
            const safeItem = credentialField(key) ? '[redacted]' : typeof item === 'string' ? redactProviderText(item, allSecrets) : item;
            if (safeKey !== key) Reflect.deleteProperty(value, key);
            Object.defineProperty(value, safeKey, { value: safeItem, enumerable: true, writable: true, configurable: true });
            if (safeItem && typeof safeItem === 'object') objects.push(safeItem);
        }
    }
    return response;
}

const completionSchema = z.object({
    error: z.union([z.string(), z.object({ message: z.string().optional() })]).optional(),
    usage: z.record(z.string(), z.unknown()).optional(),
    choices: z.array(z.object({
        index: z.number().optional(),
        finish_reason: z.string().nullable(),
        message: z.object({
            content: z.unknown().optional(), reasoning: z.unknown().optional(), reasoning_content: z.unknown().optional(),
            reasoning_signature: z.string().optional(),
            reasoning_details: z.unknown().optional(),
            function_call: z.unknown().optional(),
            tool_calls: z.array(z.object({ id: z.string(), type: z.literal('function').optional(), thought_signature: z.string().optional(), thoughtSignature: z.string().optional(), signature: z.string().optional(), function: z.object({ name: z.string(), arguments: z.string() }) })).optional(),
        }),
    })).optional(),
});

const MAX_TOOL_BYTES = 1_048_576;
type ToolSignature = { value?: string; bytes: number };
function readToolSignature(value: Record<string, unknown>): ToolSignature {
    let selected: unknown;
    let bytes = 0;
    for (const key of ['thought_signature', 'thoughtSignature', 'signature']) {
        const candidate = value[key];
        if (candidate === undefined || candidate === null) continue;
        if (typeof candidate !== 'string') throw new ApiError(502, 'unknown', 'Provider returned malformed tool signatures; the generation outcome is unknown.');
        bytes += Buffer.byteLength(candidate);
        if (selected === undefined) selected = candidate;
    }
    if (bytes > MAX_TOOL_BYTES) throw new ApiError(502, 'unknown', 'Provider tool signatures exceeded their size limit; the generation outcome is unknown.');
    return { bytes, ...(typeof selected === 'string' && selected ? { value: selected } : {}) };
}

function retainedChoiceText(value: unknown): string {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (!Array.isArray(value)) throw new ApiError(502, 'unknown', 'Provider returned malformed completion text.');
    let text = '';
    for (const part of value) {
        if (typeof part === 'string') text += part;
        else if (part && typeof part === 'object' && !Array.isArray(part) && 'text' in part && typeof part.text === 'string') text += part.text;
        else throw new ApiError(502, 'unknown', 'Provider returned malformed completion content parts.');
    }
    return text;
}

type RetainedChoice = { index: number; text: string; reasoning: string; finishReason: string | null; proposal?: string };
type RetainedChoiceState = { value: RetainedChoice; pendingText: string; pendingReasoning: string };
const retainedChoicesSchema = z.array(z.object({
    index: z.number().int().min(0).max(127).optional(),
    finish_reason: z.unknown().optional(),
    delta: z.record(z.string(), z.unknown()).nullish(),
    message: z.record(z.string(), z.unknown()).nullish(),
}).passthrough()).max(128);

/** Incremental bounded SSE decoder. A socket EOF alone is never success. */
export class ProviderSseDecoder {
    record: import('./generation-store.js').GenerationRecord;
    secrets: Array<string | null | undefined>;
    buffer: string;
    usage: Record<string, number> | null;
    text: string;
    reasoning: string;
    completed: boolean;
    done: boolean;
    finishReason: string | null;
    outputBytes: number;
    toolCalls: any[];
    toolBytes: number;
    pendingText = '';
    pendingReasoning = '';
    private readonly protectedSecrets: string[];
    private readonly routerSignatures?: OpenRouterSignatures;
    private readonly source?: string;
    private readonly retainedChoices?: Map<number, RetainedChoiceState>;
    private finishedChoices = 0;
    readonly generatedImages: string[] = [];

    /** Only a fully validated terminal response may supply transcript alternatives. */
    retainedTexts(): string[] | undefined {
        if (!this.retainChoices) return undefined;
        if (!this.completed || !this.retainedChoices?.has(0)) throw new ApiError(502, 'unknown', 'Provider did not complete its primary choice; the generation outcome is unknown.');
        const texts: string[] = [];
        for (let index = 0; index < this.retainedChoices.size; index++) {
            const state = this.retainedChoices.get(index);
            if (!state) throw new ApiError(502, 'unknown', 'Provider returned noncontiguous completion choices; the generation outcome is unknown.');
            if (index) texts.push(state.value.text);
        }
        return texts;
    }

    private publishChoice(state: RetainedChoiceState, content: string, reasoning: string, flush: boolean): void {
        const safeText = this.protectedChunk(content, state.pendingText, flush);
        const safeReasoning = this.protectedChunk(reasoning, state.pendingReasoning, flush);
        state.pendingText = safeText.pending;
        state.pendingReasoning = safeReasoning.pending;
        state.value.text += safeText.text;
        state.value.reasoning += safeReasoning.text;
        this.record.dirty = true;
    }

    private retainProposal(state: RetainedChoiceState, delta: Record<string, unknown>): void {
        const proposal = { ...(delta.tool_calls !== undefined ? { tool_calls: delta.tool_calls } : {}), ...(delta.function_call !== undefined ? { function_call: delta.function_call } : {}) };
        // These opaque proposals are observations, never inputs to tool validation
        // or execution. Redact credential fields and escaped credentials as well.
        redactCompletionResponse(proposal, this.secrets);
        const pending: object[] = [proposal];
        while (pending.length) {
            const value = pending.pop()!;
            for (const [key, item] of Object.entries(value)) {
                if (typeof item === 'string') {
                    // A rejected first fragment can still end in a secret prefix.
                    const safe = this.protectedChunk(item, '', false);
                    Reflect.set(value, key, redactProviderText(safe.text + (safe.pending ? '[redacted]' : ''), this.secrets));
                } else if (item && typeof item === 'object') pending.push(item);
            }
        }
        state.value.proposal = JSON.stringify(proposal).slice(0, MAX_TOOL_BYTES / 4);
        this.record.dirty = true;
    }

    private acceptRetainedPacket(json: Record<string, unknown>, notifyProgress: boolean): void {
        this.completed = false;
        // Preserve canonical error/usage handling without selecting an alternative.
        this.acceptPrimaryPacket({ error: json.error, usage: json.usage, choices: [] }, false);
        const parsed = retainedChoicesSchema.safeParse(json.choices === undefined ? [] : json.choices);
        if (!parsed.success) throw new ApiError(502, 'unknown', 'Provider returned malformed, excessive, or invalidly indexed completion choices.');
        const choicesByIndex = this.retainedChoices!;
        const hasAlternates = choicesByIndex.size > (choicesByIndex.has(0) ? 1 : 0);
        const seen = new Set<number>();
        for (const choice of parsed.data) {
            // Legacy compatible providers omit index for a sole primary choice.
            // Never infer an index in a multi-choice or already alternate stream.
            if (choice.index === undefined && (parsed.data.length !== 1 || hasAlternates)) throw new ApiError(502, 'unknown', 'Provider omitted an ambiguous completion choice index.');
            const index = choice.index ?? 0;
            if (seen.has(index)) throw new ApiError(502, 'unknown', 'Provider returned duplicate completion choice indices.');
            seen.add(index);
            const delta = choice.delta ?? choice.message ?? choice;
            let state = choicesByIndex.get(index);
            if (!state) {
                state = { value: { index, text: '', reasoning: '', finishReason: null }, pendingText: '', pendingReasoning: '' };
                choicesByIndex.set(index, state);
                if (index) {
                    const snapshot = this.record.snapshot ??= {};
                    const observed: RetainedChoice[] = snapshot.sourceOrdinaryChoices ??= [];
                    const position = observed.findIndex(item => item.index > index);
                    observed.splice(position < 0 ? observed.length : position, 0, state.value);
                    this.record.dirty = true;
                }
            }
            const reason = choice.finish_reason;
            const content = retainedChoiceText(delta.content ?? choice.text);
            const reasoning = retainedChoiceText(delta.reasoning_content ?? delta.reasoning ?? choice.reasoning);
            const proposal = delta.tool_calls != null && (!Array.isArray(delta.tool_calls) || delta.tool_calls.length > 0) || delta.function_call != null || reason === 'tool_calls' || reason === 'function_call';
            if (state.value.finishReason && (content || reasoning || Array.isArray(delta.images) && delta.images.length || proposal || delta.reasoning_signature !== undefined || Array.isArray(delta.reasoning_details) && delta.reasoning_details.length || reason != null)) throw new ApiError(502, 'unknown', 'Provider sent output or a completion reason after a choice finished.');
            if (index) {
                this.outputBytes += Buffer.byteLength(content) + Buffer.byteLength(reasoning);
                if (this.outputBytes > 8_388_608) throw new ApiError(502, 'unknown', 'Provider output exceeded its size limit; the generation outcome is unknown.');
                this.publishChoice(state, content, reasoning, false);
                if (proposal) {
                    if (typeof reason === 'string' && ['stop', 'length', 'content_filter', 'tool_calls', 'function_call'].includes(reason)) state.value.finishReason = reason;
                    this.retainProposal(state, delta);
                    throw new ApiError(502, 'unknown', 'Provider returned an unsupported alternate tool proposal; the generation outcome is unknown. No tools were executed.');
                }
            }
            if (reason != null && (typeof reason !== 'string' || !['stop', 'length', 'content_filter', 'tool_calls'].includes(reason))) throw new ApiError(502, 'unknown', 'Provider returned an unrecognized completion reason.');
            if (index === 0) {
                // JSON tool arrays have implicit call indices; SSE fragments do not.
                const primary = choice.message && Array.isArray(delta.tool_calls)
                    ? { ...choice, message: { ...delta, tool_calls: delta.tool_calls.map((call: unknown, callIndex: number) => ({ ...(call && typeof call === 'object' && !Array.isArray(call) ? call : {}), index: callIndex })) } } : choice;
                this.acceptPrimaryPacket({ choices: [primary] }, false);
            }
            if (typeof reason === 'string') {
                state.value.finishReason = reason;
                this.finishedChoices++;
                if (index) this.publishChoice(state, '', '', true);
            }
            if (shouldStopGeneration(this.record)) return;
        }
        this.completed = choicesByIndex.size > 0 && this.finishedChoices === choicesByIndex.size;
        if (notifyProgress) publishGenerationProgress(this.record);
    }

    private protectedChunk(value: string, pending: string, flush: boolean): { text: string; pending: string } {
        let text = pending + value;
        for (const secret of this.protectedSecrets) text = text.split(secret).join('[redacted]');
        let keep = 0;
        if (!flush) for (const secret of this.protectedSecrets) {
            for (let size = Math.min(secret.length - 1, text.length); size > keep; size--) {
                if (text.endsWith(secret.slice(0, size))) { keep = size; break; }
            }
        }
        return { text: keep ? text.slice(0, -keep) : text, pending: keep ? text.slice(-keep) : '' };
    }

    private publish(content: string, reasoning: string, flush: boolean): boolean {
        const safeText = this.protectedChunk(content, this.pendingText, flush);
        const safeReasoning = this.protectedChunk(reasoning, this.pendingReasoning, flush);
        this.pendingText = safeText.pending;
        this.pendingReasoning = safeReasoning.pending;
        this.reasoning += safeReasoning.text;
        appendToken(this.record, safeReasoning.text, true);
        if (shouldStopGeneration(this.record)) return false;
        this.text += safeText.text;
        appendToken(this.record, safeText.text);
        return true;
    }
    constructor(record: GenerationRecord, secrets: Array<string | null | undefined> = [], source?: string, private readonly retainChoices = false) {
        this.retainedChoices = retainChoices ? new Map() : undefined;
        if (source === 'openrouter') this.routerSignatures = new OpenRouterSignatures();
        this.source = source;
        this.record = record;
        this.secrets = secrets;
        this.protectedSecrets = secrets.filter((secret): secret is string => typeof secret === 'string' && secret.length > 0).sort((a, b) => b.length - a.length);
        this.buffer = '';
        this.usage = null;
        this.text = '';
        this.reasoning = '';
        this.completed = false;
        this.done = false;
        this.finishReason = null;
        this.outputBytes = 0;
        this.toolCalls = [];
        this.toolBytes = 0;
    }

    validatedToolCalls(): any[] {
        const signature = this.routerSignatures?.apply(this.toolCalls);
        if (signature) {
            const safe = redactProviderText(signature, this.secrets);
            if (this.record.reasoningSignature && this.record.reasoningSignature !== safe) throw new ApiError(502, 'unknown', 'Provider returned conflicting reasoning signatures.');
            this.record.reasoningSignature = safe; this.record.dirty = true;
        }
        const ids = new Set();
        const normalized: any[] = [];
        for (let index = 0; index < this.toolCalls.length; index++) {
            const call = this.toolCalls[index];
            let argumentsObject;
            try { argumentsObject = JSON.parse(call?.function.arguments); } catch { /* reported below */ }
            if (!call?.id || ids.has(call.id) || !call.function.name || !argumentsObject || typeof argumentsObject !== 'object' || Array.isArray(argumentsObject)) {
                throw new ApiError(502, 'unknown', 'Provider returned incomplete or invalid tool calls; the generation outcome is unknown.');
            }
            const signature = readToolSignature(call);
            ids.add(call.id);
            normalized.push({ id: call.id, type: 'function', function: { name: call.function.name, arguments: call.function.arguments }, ...(signature.value ? { thought_signature: signature.value } : {}) });
        }
        return normalized;
    }

    push(text: any, flush = false, notifyProgress = true) {
        this.buffer += text;
        const events = this.buffer.split(/\r\n\r\n|\n\n|\r\r/);
        this.buffer = events.pop() ?? '';
        if (flush && this.buffer.trim()) { events.push(this.buffer); this.buffer = ''; }
        if (this.buffer.length > 1_048_576 || events.some((event: any) => event.length > 1_048_576)) throw new ApiError(502, 'unknown', 'Provider SSE event exceeded its size limit; the generation outcome is unknown.');
        for (const event of events) {
            if (shouldStopGeneration(this.record)) return;
            const data = event.split(/\r\n|\r|\n/).filter((line: any) => line.startsWith('data:')).map((line: any) => line.slice(5).trimStart()).join('\n');
            if (!data) continue;
            if (data === '[DONE]') {
                const previousText = this.text;
                const previousReasoning = this.reasoning;
                if (this.publish('', '', true) && notifyProgress && (this.text !== previousText || this.reasoning !== previousReasoning)) publishGenerationProgress(this.record);
                if (this.retainChoices) {
                    if (this.done) throw new ApiError(502, 'unknown', 'Provider repeated its completion marker.');
                    for (const [index, state] of this.retainedChoices!) if (index) this.publishChoice(state, '', '', true);
                }
                this.completed = true;
                this.done = true;
                continue;
            }
            if (this.done) throw new ApiError(502, 'unknown', 'Provider sent data after its completion marker.');
            const json = tryParseJson(data);
            if (!json) throw new ApiError(502, 'unknown', 'Provider returned malformed SSE data; the generation outcome is unknown.');
            this.acceptPacket(json, notifyProgress);
        }
    }

    private acceptCitations(value: unknown): void {
        if (!['claude', 'makersuite', 'vertexai'].includes(this.source ?? '')) return;
        if (!Array.isArray(value) || value.length > MAX_PROVIDER_CITATIONS) throw new ApiError(502, 'unknown', 'Provider returned malformed or excessive citation metadata.');
        const retained = this.record.citations ??= [];
        const seen = new Set(retained.map(citation => JSON.stringify(citation)));
        let bytes = retained.reduce((sum, citation) => sum + Buffer.byteLength(JSON.stringify(citation)), 0);
        let changed = false;
        for (const item of value) {
            if (!item || typeof item !== 'object' || Array.isArray(item) || item.type !== 'web_search_result_location' || typeof item.url !== 'string' || Buffer.byteLength(item.url) > 4096) {
                throw new ApiError(502, 'unknown', 'Provider returned malformed citation metadata.');
            }
            let parsed: URL;
            try { parsed = new URL(item.url); } catch { throw new ApiError(502, 'unknown', 'Provider returned an invalid citation URL.'); }
            if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new ApiError(502, 'unknown', 'Provider returned an unsafe citation URL.');
            if ((item.title !== undefined && (typeof item.title !== 'string' || Buffer.byteLength(item.title) > 1024)) || (item.cited_text !== undefined && (typeof item.cited_text !== 'string' || Buffer.byteLength(item.cited_text) > 8192))) {
                throw new ApiError(502, 'unknown', 'Provider returned oversized citation text.');
            }
            const hasStart = item.start_char_index !== undefined, hasEnd = item.end_char_index !== undefined;
            if (hasStart !== hasEnd || (hasStart && (!Number.isSafeInteger(item.start_char_index) || item.start_char_index < 0 || item.start_char_index > 8_388_608 || !Number.isSafeInteger(item.end_char_index) || item.end_char_index < item.start_char_index || item.end_char_index > 8_388_608))) {
                throw new ApiError(502, 'unknown', 'Provider returned invalid citation offsets.');
            }
            const citation = {
                url: redactProviderText(parsed.href, this.secrets),
                ...(typeof item.title === 'string' ? { title: redactProviderText(item.title, this.secrets) } : {}),
                ...(typeof item.cited_text === 'string' ? { citedText: redactProviderText(item.cited_text, this.secrets) } : {}),
                ...(hasStart ? { startCharIndex: item.start_char_index, endCharIndex: item.end_char_index } : {}),
            };
            const key = JSON.stringify(citation);
            if (seen.has(key)) continue;
            bytes += Buffer.byteLength(key);
            if (retained.length >= MAX_PROVIDER_CITATIONS || bytes > MAX_PROVIDER_CITATION_BYTES) throw new ApiError(502, 'unknown', 'Provider citations exceeded their retention limit.');
            seen.add(key); retained.push(citation); changed = true;
        }
        if (changed) this.record.dirty = true;
    }

    /** Native wire codecs share output limits/redaction without JSON round trips. */
    acceptPacket(json: Record<string, any>, notifyProgress = true): void {
        if (shouldStopGeneration(this.record)) return;
        if (this.done) throw new ApiError(502, 'unknown', 'Provider sent data after its completion marker.');
        if (json.citations !== undefined) this.acceptCitations(json.citations);
        if (this.retainChoices) this.acceptRetainedPacket(json, notifyProgress);
        else this.acceptPrimaryPacket(json, notifyProgress);
    }

    private acceptPrimaryPacket(json: Record<string, any>, notifyProgress = true): void {
        if (shouldStopGeneration(this.record)) return;
        if (this.done) throw new ApiError(502, 'unknown', 'Provider sent data after its completion marker.');
        if (json.error) {
            const detail = typeof json.error === 'string' ? json.error : String(json.error.message ?? 'Provider stream error.');
            throw new ApiError(502, 'provider', `Provider stream error: ${redactProviderText(detail, this.secrets)}`);
        }
        if (json.usage && typeof json.usage === 'object' && !Array.isArray(json.usage)) {
            const next: Record<string, any> = publicUsage(json.usage) ?? {};
            const previous: Record<string, any> = this.usage ?? {};
            this.usage = { ...previous, ...next };
            for (const key of ['prompt_tokens_details', 'completion_tokens_details']) if (previous[key] || next[key]) this.usage[key] = { ...(previous[key] ?? {}), ...(next[key] ?? {}) };
            setUsage(this.record, this.usage);
        }
        const choices = json.choices;
        const choice = choices?.find?.((item: any) => item.index === 0) ?? (choices?.[0]?.index === undefined ? choices?.[0] : undefined);
        if (!choice) {
            // Source empty/usage/alternate packets may advance the next FPS tick.
            if (notifyProgress) publishGenerationProgress(this.record);
            return;
        }
        const delta = choice.delta ?? choice.message ?? choice;
        this.routerSignatures?.accept(delta.reasoning_details);
        const content = extractText(delta.content ?? choice.text);
        const reasoning = extractText(delta.reasoning_content ?? delta.reasoning ?? choice.reasoning);
        const images = delta.images === undefined ? [] : generatedImageUrls(delta.images);
        if (delta.reasoning_signature !== undefined) {
            const signature = delta.reasoning_signature;
            if (typeof signature !== 'string' || !signature || Buffer.byteLength(signature) > 65_536) throw new ApiError(502, 'unknown', 'Provider returned an invalid reasoning signature.');
            const safe = redactProviderText(signature, this.secrets);
            if (this.record.reasoningSignature && this.record.reasoningSignature !== safe || this.finishReason) throw new ApiError(502, 'unknown', 'Provider returned a conflicting or late reasoning signature.');
            this.record.reasoningSignature = safe;
            this.record.dirty = true;
        }
        if (this.finishReason && (content || reasoning || images.length || delta.tool_calls?.length || delta.function_call || delta.reasoning_details?.length)) throw new ApiError(502, 'unknown', 'Provider sent output after its completion reason; the generation outcome is unknown.');
        this.outputBytes += Buffer.byteLength(content) + Buffer.byteLength(reasoning);
        for (const image of images) this.outputBytes += Buffer.byteLength(image);
        if (this.outputBytes > 8_388_608) throw new ApiError(502, 'unknown', 'Provider output exceeded its size limit; the generation outcome is unknown.');
        if (images.length) {
            if (this.generatedImages.length + images.length > 128) throw new ApiError(502, 'unknown', 'Provider returned excessive generated images.');
            const observed: string[] = this.record.generatedImages ??= [];
            let observedBytes = observed.reduce((bytes, image) => bytes + Buffer.byteLength(image), 0);
            for (const image of images) {
                if (redactProviderText(image, this.secrets) !== image) throw new ApiError(502, 'unknown', 'Provider returned credential-bearing generated image data.');
                if (!observed.includes(image)) {
                    observedBytes += Buffer.byteLength(image);
                    if (observed.length >= 128 || observedBytes > 8_388_608) throw new ApiError(502, 'unknown', 'Generation images exceeded their retained output limit.');
                    observed.push(image);
                }
                this.generatedImages.push(image);
            }
            this.record.dirty = true;
            if (this.record.directories) persistGeneration(this.record.directories, this.record);
        }
        if (this.publish(content, reasoning, Boolean(choice.finish_reason)) && notifyProgress) publishGenerationProgress(this.record);
        if (shouldStopGeneration(this.record)) return;
        if (delta.function_call || choice.finish_reason === 'function_call') throw new ApiError(422, 'unsupported', 'Provider requested legacy function execution, but the native tool authorization lifecycle is not configured.');
        if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
            if (!Array.isArray(delta.tool_calls)) throw new ApiError(502, 'unknown', 'Provider returned malformed tool calls; the generation outcome is unknown.');
            for (const part of delta.tool_calls) {
                const invalidPart = !part || !Number.isInteger(part.index) || part.index < 0 || part.index >= 128
                    || (part.type != null && part.type !== 'function') || (part.id != null && typeof part.id !== 'string')
                    || (part.function != null && (typeof part.function !== 'object' || Array.isArray(part.function)))
                    || (part.function?.name != null && typeof part.function.name !== 'string')
                    || (part.function?.arguments != null && typeof part.function.arguments !== 'string');
                if (invalidPart) throw new ApiError(502, 'unknown', 'Provider returned malformed tool calls; the generation outcome is unknown.');
                const call = this.toolCalls[part.index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } };
                const id = part.id ?? '', name = part.function?.name ?? '', args = part.function?.arguments ?? '';
                const signature = readToolSignature(part);
                this.toolBytes += Buffer.byteLength(id) + Buffer.byteLength(name) + Buffer.byteLength(args) + signature.bytes;
                if (this.toolBytes > MAX_TOOL_BYTES) throw new ApiError(502, 'unknown', 'Provider tool calls exceeded their size limit; the generation outcome is unknown.');
                call.id += id;
                call.function.name += name;
                call.function.arguments += args;
                if (Object.hasOwn(part, 'thought_signature') || Object.hasOwn(part, 'thoughtSignature') || Object.hasOwn(part, 'signature')) call.thought_signature = signature.value;
            }
        }
        if (choice.finish_reason) {
            if (!['stop', 'length', 'content_filter', 'tool_calls'].includes(choice.finish_reason)) throw new ApiError(502, 'unknown', 'Provider returned an unrecognized completion reason.');
            if (choice.finish_reason === 'tool_calls' && !this.toolCalls.length) throw new ApiError(502, 'unknown', 'Provider returned an empty tool-call completion; the generation outcome is unknown.');
            if (this.finishReason && this.finishReason !== choice.finish_reason) throw new ApiError(502, 'unknown', 'Provider returned conflicting completion reasons; the generation outcome is unknown.');
            this.finishReason = choice.finish_reason;
            this.completed = true;
        }
    }
}

function publicUsage(usage: any) {
    // Usage is numeric metadata, never an arbitrary echo of provider fields.
    const clean: Record<string, any> = {};
    for (const [key, value] of Object.entries(usage)) {
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) clean[key] = value;
        else if (value && typeof value === 'object' && !Array.isArray(value)) clean[key] = publicUsage(value);
    }
    return clean;
}

/**
 * Extracts text from OpenAI-compatible multimodal content.
 * @param {unknown} value Content value
 * @returns {string} Text
 */
function extractText(value: unknown) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
        return value.map(part => typeof part === 'string' ? part : String(part?.text ?? '')).join('');
    }
    return '';
}

/**
 * Parses JSON without throwing.
 * @param {string} text JSON text
 * @returns {Record<string, any>|null} Parsed object
 */
function tryParseJson(text: string) {
    try {
        const value = JSON.parse(text);
        return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
        return null;
    }
}

/**
 * Merges YAML key/value settings into provider headers.
 * @param {import('node-fetch').Headers} target Headers target
 * @param {string} value YAML text
 * @returns {void}
 */
function mergeYamlIntoHeaders(target: any, value: string) {
    if (!value) return;
    try {
        const parsed = yaml.parse(value);
        const entries = Array.isArray(parsed)
            ? parsed.filter(item => item && typeof item === 'object' && !Array.isArray(item)).flatMap(Object.entries)
            : parsed && typeof parsed === 'object' ? Object.entries(parsed) : [];
        for (const [key, headerValue] of entries) target.set(key, String(headerValue));
    } catch {
        // Ignore invalid optional YAML, matching the existing provider route.
    }
}

/**
 * Merges YAML key/value settings into the provider request body.
 * @param {Record<string, any>} target Target object
 * @param {string} value YAML text
 * @returns {void}
 */
function mergeYamlIntoObject(target: Record<string, any>, value: string) {
    if (!value) return;
    try {
        const parsed = yaml.parse(value);
        if (Array.isArray(parsed)) {
            for (const item of parsed) if (item && typeof item === 'object' && !Array.isArray(item)) assignBodyFields(target, item);
        } else if (parsed && typeof parsed === 'object') {
            assignBodyFields(target, parsed);
        }
    } catch {
        // Ignore invalid optional YAML, matching the existing provider route.
    }
}

function assignBodyFields(target: Record<string, unknown>, source: Record<string, unknown>): void {
    // Define data properties instead of invoking Object.prototype.__proto__.
    for (const [key, value] of Object.entries(source)) Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Removes YAML-listed keys from a provider object.
 * @param {Record<string, any>} target Target object
 * @param {string} value YAML text
 * @returns {void}
 */
function excludeKeysByYaml(target: Record<string, any>, value: string) {
    if (!value) return;
    try {
        const parsed = yaml.parse(value);
        if (Array.isArray(parsed)) for (const key of parsed) delete target[String(key)];
    } catch {
        // Ignore invalid optional YAML, matching the existing provider route.
    }
}
