import fs from 'node:fs';
import path from 'node:path';
import { ApiError } from './contract.js';
import { serverDirectory } from '../server-directory.js';
import { applyProviderModelControls } from './provider-model-controls.js';
import { hasProviderModelOverride, providerRequestStream } from './provider.js';
import { OPENROUTER_ROUTING_SETTINGS } from './provider-openrouter.js';
import { classifyExtension } from './virtual-dom.js';
import { packageRestartPending } from './package-management.js';
import { providerModel, providerProfile } from './provider-connections.js';

/**
 * Builds a provider request from saved settings only.
 * @param {import('./session.js').HeadlessSession} session Headless session
 * @param {Array<{role: string, content: string}>} messages Chat Completion messages
 * @returns {Record<string, any>} Provider request
 */
export function buildProviderRequest(session: import('./session.js').HeadlessSession, messages: any, overrides: Record<string, any> = {}) {
    if (session.settings.main_api !== 'openai') throw new ApiError(422, 'unsupported', 'This generation path requires a Chat Completion API connection.');
    const oai = session.settings.oai_settings ?? {};
    const source = String(oai.chat_completion_source ?? 'openai');
    providerProfile(source);
    const model = overrides.model ?? providerModel(oai);
    if (!model && !hasProviderModelOverride(session)) {
        throw new ApiError(422, 'validation', 'No Chat Completion model is configured.');
    }
    const request: Record<string, any> = {
        chat_completion_source: source,
        model: String(model ?? ''),
        messages,
        temperature: overrides.temperature ?? Number(oai.temp_openai === undefined ? 1 : oai.temp_openai),
        max_tokens: overrides.maxTokens ?? Number(oai.openai_max_tokens ?? session.settings.amount_gen ?? 300),
        frequency_penalty: overrides.frequencyPenalty ?? Number(oai.freq_pen_openai ?? 0),
        presence_penalty: overrides.presencePenalty ?? Number(oai.pres_pen_openai ?? 0),
        top_p: overrides.topP ?? Number(oai.top_p_openai === undefined ? 1 : oai.top_p_openai),
        enable_web_search: Boolean(oai.enable_web_search),
        request_images: Boolean(oai.request_images),
        request_image_resolution: String(oai.request_image_resolution),
        request_image_aspect_ratio: String(oai.request_image_aspect_ratio),
        stream: providerRequestStream(session),
    };
    if (['claude', 'makersuite', 'vertexai'].includes(source)) request.use_sysprompt = oai.use_sysprompt === true;
    // Source adds active top-k only in these provider branches. Helper per-call
    // parameters are applied later and retain their separate override semantics.
    if (['claude', 'makersuite', 'vertexai', 'openrouter', 'perplexity'].includes(source)
        && !/claude-(fable|opus-5|sonnet-5)/.test(request.model) && oai.top_k_openai !== undefined) {
        const topK = Number(oai.top_k_openai);
        if (!Number.isFinite(topK)) throw new ApiError(422, 'validation', `Invalid ${source} top_k.`);
        request.top_k = topK;
    }
    if (source === 'openrouter') {
        for (const [field, setting] of OPENROUTER_ROUTING_SETTINGS) if (oai[setting] !== undefined) request[field] = oai[setting];
        for (const [field, setting] of [['min_p', 'min_p_openai'], ['top_a', 'top_a_openai'], ['repetition_penalty', 'repetition_penalty_openai']]) {
            if (oai[setting] === undefined) continue;
            const value = Number(oai[setting]);
            if (!Number.isFinite(value)) throw new ApiError(422, 'validation', `Invalid OpenRouter ${field}.`);
            request[field] = value;
        }
    }
    if (typeof oai.custom_prompt_post_processing === 'string' && oai.custom_prompt_post_processing) request.custom_prompt_post_processing = oai.custom_prompt_post_processing;
    const openAiLikeSource = ['openai', 'azure_openai', 'openrouter'].includes(source);
    if (session.settings.power_user?.request_token_probabilities
        && source !== 'claude' && source !== 'makersuite' && source !== 'vertexai' && source !== 'perplexity') request.logprobs = 5;
    const seed = oai.seed;
    if (source !== 'claude' && source !== 'deepseek' && source !== 'perplexity' && typeof seed === 'number' && Number.isSafeInteger(seed) && seed >= 0) request.seed = seed;
    applyProviderModelControls(request, oai);
    if (source === 'azure_openai' && /^gpt-[34]/.test(request.model)) delete request.reasoning_effort;
    if (source === 'deepseek') request.top_p = request.top_p || Number.EPSILON;
    if (source === 'xai') {
        const mini = request.model.includes('grok-3-mini');
        if (mini || request.model.includes('grok-4') || request.model.includes('grok-code')) {
            delete request.frequency_penalty;
            delete request.presence_penalty;
        }
        if (!mini) delete request.reasoning_effort;
    }
    const reasoningModel = openAiLikeSource && (source === 'openrouter'
        ? /^openai\/(o1|o3|o4)/.test(request.model)
        : /^(o1|o3|o4)/.test(request.model));
    if (openAiLikeSource && (request.model === 'o1' || request.model === 'o1-2024-12-17')) request.stream = false;
    if (openAiLikeSource) {
        if (reasoningModel || /gpt-5|gpt-6-astra/.test(request.model)) {
            request.max_completion_tokens = request.max_tokens;
            delete request.max_tokens;
        }
        if (reasoningModel || /gpt-5/.test(request.model) && !/gpt-5-chat-latest/.test(request.model)) {
            delete request.frequency_penalty;
            delete request.presence_penalty;
            if (reasoningModel || !/gpt-5\.(1|2|3|4)/.test(request.model) || /chat-latest/.test(request.model) || request.reasoning_effort) {
                delete request.temperature;
                delete request.top_p;
            }
        }
        if (/gpt-6-astra/.test(request.model)) {
            delete request.temperature;
            delete request.top_p;
        }
    }
    if (reasoningModel || openAiLikeSource && (
        /gpt-4\.5|gpt-5|gpt-6-astra/.test(request.model)
        || request.model.includes('gpt') && request.model.includes('vision')
    )) {
        delete request.logprobs;
        delete request.top_logprobs;
    }
    if (reasoningModel && source !== 'openai' || openAiLikeSource && /gpt-5/.test(request.model)) {
        delete request.stop;
    }
    // The source also removes unsupported Claude sampling through compatible proxies.
    if (/claude-(fable|opus-5|sonnet-5)/.test(request.model)) {
        delete request.temperature;
        delete request.top_p;
        delete request.frequency_penalty;
        delete request.presence_penalty;
        if (source !== 'claude') delete request.reasoning_effort;
    }
    if (Array.isArray(overrides.stop)) applyProviderStoppingStrings(request, overrides.stop);
    return request;
}

/** Apply the same source/model stop rules to explicit and Helper-derived values. */
export function applyProviderStoppingStrings(request: Record<string, any>, stoppingStrings: readonly string[]) {
    const source = request.chat_completion_source;
    const openAiLikeSource = source === 'openai' || source === 'azure_openai' || source === 'openrouter';
    const reasoningModel = source === 'openrouter'
        ? /^openai\/(o1|o3|o4)/.test(request.model)
        : openAiLikeSource && /^(o1|o3|o4)/.test(request.model);
    const unsupported = source === 'perplexity' || reasoningModel || openAiLikeSource && (
        /gpt-5/.test(request.model) && !/gpt-5-chat-latest/.test(request.model)
        || request.model.includes('gpt') && request.model.includes('vision')
    ) || source === 'xai' && (
        request.model.includes('grok-3-mini')
        || (request.model.includes('grok-4') || request.model.includes('grok-code')) && !request.model.includes('grok-4-fast-non-reasoning')
    );
    const google = source === 'makersuite' || source === 'vertexai';
    if (unsupported || !stoppingStrings.length) {
        delete request.stop;
        return;
    }
    const limit = source === 'claude' ? stoppingStrings.length : google ? 5 : 4;
    const stops: string[] = [];
    for (let index = 0; index < stoppingStrings.length && index < limit; index++) {
        const stop = String(stoppingStrings[index]);
        if (google && (stop.length < 1 || stop.length > 16)) continue;
        stops.push(stop);
    }
    if (stops.length) request.stop = stops;
    else delete request.stop;
}

/** Installed names in source discovery order. Do not parse unrelated manifests for a lookup. */
export function* extensionDirectories(session: import('./session.js').HeadlessSession) {
    const roots = [
        { type: 'system', directory: path.join(serverDirectory, 'compat-source/upstream', 'scripts', 'extensions') },
        { type: 'local', directory: session.directories.extensions },
        { type: 'global', directory: path.join(serverDirectory, 'compat-source/upstream', 'scripts', 'extensions', 'third-party') },
    ];
    for (const root of roots) {
        if (!root.directory || !fs.existsSync(root.directory)) continue;
        const entries = fs.readdirSync(root.directory, { withFileTypes: true })
            .filter(entry => entry.isDirectory() && entry.name !== 'third-party');
        for (const entry of entries) {
            const directory = path.join(root.directory, entry.name);
            const manifestPath = path.join(directory, 'manifest.json');
            if (!fs.existsSync(manifestPath)) continue;
            const id = root.type === 'system' ? entry.name : root.type + '/' + entry.name;
            yield { id, directory, manifestPath, type: root.type, name: entry.name };
        }
    }
}

/**
 * Reads and classifies extension manifests for API v1 clients.
 * @param {import('./session.js').HeadlessSession} session Headless session
 * @returns {Array<Record<string, any>>} Extensions
 */
export function listExtensions(session: import('./session.js').HeadlessSession): Array<Record<string, any>> {
    const extensions: Array<Record<string, any>> = [];
    for (const { id, directory, manifestPath, type, name } of extensionDirectories(session)) {
        try {
            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            const compatibility = classifyExtension(manifest);
            const disabled = packageRestartPending(directory) || (Array.isArray(session.extensionSettings.disabledExtensions)
                && session.extensionSettings.disabledExtensions.includes(id.replace(/^local\//, 'third-party/').replace(/^global\//, 'third-party/')));
            extensions.push({
                id,
                displayName: String(manifest.display_name ?? name),
                version: String(manifest.version ?? ''),
                type,
                runtime: ['headless', 'server-plugin', 'virtual-dom', 'webview', 'legacy'].includes(manifest.runtime) ? manifest.runtime : 'legacy',
                compatibilityStatus: compatibility.status,
                compatibilityDiagnostic: compatibility.diagnostic,
                enabled: !disabled,
                entry: typeof manifest.entry === 'string' ? manifest.entry : null,
                ui: typeof manifest.ui === 'string' ? manifest.ui : null,
                capabilities: Array.isArray(manifest.capabilities) ? manifest.capabilities : [],
                hooks: manifest.hooks && typeof manifest.hooks === 'object' ? Object.keys(manifest.hooks) : [],
                uiUrl: `/api/v1/extensions/${encodeURIComponent(id)}/ui`,
                settingsNamespace: typeof manifest.settings_namespace === 'string' ? manifest.settings_namespace : name,
                browserUiDeclared: Boolean(manifest.js || manifest.ui || manifest.entry && !['headless', 'server-plugin'].includes(manifest.runtime)),
            });
        } catch (error) {
            console.warn('[api-v1] Ignoring invalid extension manifest:', manifestPath, error instanceof Error ? error.message : error);
        }
    }
    return extensions;
}
