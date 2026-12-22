import { ApiError } from './contract.js';
import { OPENROUTER_HEADERS } from '../constants.js';

type Profile = { format: 'chat-completions' | 'anthropic-messages' | 'google-generate-content'; modelField: string; secretKey: string; baseUrl: string; proxy?: boolean };
export const PROVIDER_PROFILES: Readonly<Record<string, Profile>> = {
    openai: { format: 'chat-completions', modelField: 'openai_model', secretKey: 'api_key_openai', baseUrl: 'https://api.openai.com/v1', proxy: true },
    custom: { format: 'chat-completions', modelField: 'custom_model', secretKey: 'api_key_custom', baseUrl: '' },
    claude: { format: 'anthropic-messages', modelField: 'claude_model', secretKey: 'api_key_claude', baseUrl: 'https://api.anthropic.com/v1', proxy: true },
    makersuite: { format: 'google-generate-content', modelField: 'google_model', secretKey: 'api_key_makersuite', baseUrl: 'https://generativelanguage.googleapis.com', proxy: true },
    openrouter: { format: 'chat-completions', modelField: 'openrouter_model', secretKey: 'api_key_openrouter', baseUrl: 'https://openrouter.ai/api/v1' },
    deepseek: { format: 'chat-completions', modelField: 'deepseek_model', secretKey: 'api_key_deepseek', baseUrl: 'https://api.deepseek.com/beta', proxy: true },
    xai: { format: 'chat-completions', modelField: 'xai_model', secretKey: 'api_key_xai', baseUrl: 'https://api.x.ai/v1', proxy: true },
    azure_openai: { format: 'chat-completions', modelField: 'azure_openai_model', secretKey: 'api_key_azure_openai', baseUrl: '' },
    vertexai: { format: 'google-generate-content', modelField: 'vertexai_model', secretKey: 'api_key_vertexai', baseUrl: 'https://us-central1-aiplatform.googleapis.com', proxy: true },
    perplexity: { format: 'chat-completions', modelField: 'perplexity_model', secretKey: 'api_key_perplexity', baseUrl: 'https://api.perplexity.ai' },
};

export function providerProfile(source: string): Profile {
    if (!Object.hasOwn(PROVIDER_PROFILES, source)) throw new ApiError(422, 'unsupported', `Supported Chat Completion sources are ${Object.keys(PROVIDER_PROFILES).join(', ')}.`);
    return PROVIDER_PROFILES[source];
}
export function providerModel(settings: Record<string, any>): string {
    const source = settings.chat_completion_source ?? 'openai';
    const field = Object.hasOwn(PROVIDER_PROFILES, source) ? PROVIDER_PROFILES[source].modelField : 'openai_model';
    return String(settings[field] ?? '');
}
export function providerBase(source: string, settings: Record<string, any>, explicit?: string): string {
    const profile = providerProfile(source);
    const base = explicit ?? (source === 'custom' ? settings.custom_url : source === 'azure_openai' ? settings.azure_base_url : profile.proxy && settings.reverse_proxy || profile.baseUrl);
    if (typeof base !== 'string' || !base.trim()) throw new ApiError(422, 'validation', 'A provider base URL is required.');
    let url: URL;
    try { url = new URL(base.trim()); } catch { throw new ApiError(422, 'validation', 'Provider base URL must be an absolute HTTP(S) URL.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new ApiError(422, 'validation', 'Provider base URL must use HTTP(S) without credentials, query or fragment.');
    url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString().replace(/\/$/, '');
}
export function providerEndpoint(source: string, base: string, model: string, stream: boolean, googleVersion = 'v1beta', settings: Record<string, any> = {}): string {
    if (source === 'claude') return `${base}/messages`;
    if (source === 'azure_openai') {
        const url = new URL(`/openai/deployments/${azureDeployment(settings)}/chat/completions`, base);
        url.searchParams.set('api-version', azureVersion(settings)); return url.toString();
    }
    if (source === 'makersuite' || source === 'vertexai') {
        if (!model || model.length > 1024 || !/^[a-zA-Z0-9._-]+$/.test(model)) throw new ApiError(422, 'validation', 'Google model ID must be a nonempty model name without a path.');
        return `${base}${source === 'makersuite' ? '/' + validatedGoogleVersion(googleVersion) : ''}/models/${encodeURIComponent(model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
    }
    return `${base}/chat/completions`;
}
function azureDeployment(settings: Record<string, any>): string {
    if (typeof settings.azure_deployment_name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(settings.azure_deployment_name)) throw new ApiError(422, 'validation', 'A valid Azure deployment name is required.');
    return encodeURIComponent(settings.azure_deployment_name);
}
function azureVersion(settings: Record<string, any>): string {
    const version = settings.azure_api_version ?? '2024-02-15-preview';
    if (typeof version !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:-preview)?$/.test(version)) throw new ApiError(422, 'validation', 'A valid Azure API version is required.');
    return version;
}
function validatedGoogleVersion(version: string): string {
    if (!/^v\d+(?:alpha|beta)?$/.test(version)) throw new ApiError(422, 'validation', 'Google API version is invalid.');
    return version;
}
export function providerModelCatalog(source: string, base: string, googleVersion = 'v1beta', settings: Record<string, any> = {}): string {
    if (source === 'perplexity') throw new ApiError(422, 'unsupported', 'Perplexity does not support source connection checks or model discovery. Save its API key and model, then explicitly start a generation. No provider request was sent.');
    if (source === 'azure_openai') { azureDeployment(settings); const url = new URL('/openai/models', base); url.searchParams.set('api-version', azureVersion(settings)); return url.toString(); }
    if (source === 'vertexai') return `${base.replace(/\/projects\/[^/]+\/locations\/[^/]+(?=\/publishers\/google$)/, '')}/models`;
    if (source === 'deepseek') base = base.replace(/\/beta$/, '');
    return `${base}${source === 'makersuite' ? '/' + validatedGoogleVersion(googleVersion) : ''}/models`;
}
export function providerHeaders(source: string, key: string | null | undefined): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (source === 'claude') { headers['anthropic-version'] = '2023-06-01'; if (key) headers['x-api-key'] = key; }
    else if (source === 'makersuite') { if (key) headers['x-goog-api-key'] = key; }
    else if (source === 'azure_openai') { if (key) headers['api-key'] = key; }
    else if (key) headers.Authorization = `Bearer ${key}`;
    if (source === 'openrouter') Object.assign(headers, OPENROUTER_HEADERS);
    return headers;
}
