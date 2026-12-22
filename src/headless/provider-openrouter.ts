import { GEMINI_SAFETY } from '../constants.js';
import { ApiError } from './contract.js';
import { providerParts, providerOpenAIMediaMappers } from './provider-messages.js';
import type { ProviderWireOptions } from './provider-wire.js';

export const OPENROUTER_ROUTING_SETTINGS = [['use_fallback', 'openrouter_use_fallback'], ['provider', 'openrouter_providers'], ['quantizations', 'openrouter_quantizations'], ['allow_fallbacks', 'openrouter_allow_fallbacks'], ['middleout', 'openrouter_middleout']] as const;
export function buildOpenRouterBody(body: Record<string, any>, options: ProviderWireOptions = {}): Record<string, any> {
    const settings = options.sourceSettings ?? {};
    const { provider, quantizations, allow_fallbacks, use_fallback, middleout } = body;
    for (const [field] of OPENROUTER_ROUTING_SETTINGS) delete body[field];
    if (use_fallback !== undefined && typeof use_fallback !== 'boolean') throw new ApiError(422, 'validation', 'Invalid OpenRouter use_fallback.');
    if (allow_fallbacks !== undefined && typeof allow_fallbacks !== 'boolean') throw new ApiError(422, 'validation', 'Invalid OpenRouter allow_fallbacks.');
    if (middleout !== undefined && !['on', 'off', 'auto'].includes(middleout)) throw new ApiError(422, 'validation', 'Invalid OpenRouter middleout.');
    for (const message of body.messages ?? []) {
        const parts = providerParts(message.content, undefined, providerOpenAIMediaMappers('openrouter'));
        if (Array.isArray(message.content)) message.content = parts;
        const details: Record<string, any>[] = [];
        const format = /google\/gemini/.test(body.model) ? 'google-gemini-v1' : /anthropic\/claude/.test(body.model) ? 'anthropic-claude-v1' : /openai\/gpt/.test(body.model) ? 'openai-responses-v1' : /x-ai\/grok/.test(body.model) ? 'xai-responses-v1' : 'unknown';
        const add = (data: unknown, id?: string) => { if (typeof data === 'string' && data) details.push({ index: details.length, id: id || `signature-${details.length}`, type: 'reasoning.encrypted', data, format }); };
        if (settings.enableThoughtSignatures !== false) add(message.reasoning_signature ?? message.signature);
        delete message.reasoning_signature; delete message.signature;
        for (const call of message.tool_calls ?? []) {
            add(call.thought_signature ?? call.thoughtSignature ?? call.signature, call.id);
            delete call.thought_signature; delete call.thoughtSignature; delete call.signature;
        }
        if (details.length) message.reasoning_details = details;
    }
    body.transforms = middleout === 'on' ? ['middle-out'] : middleout === 'off' ? [] : undefined;
    body.plugins = options.enableWebSearch ? [{ id: 'web' }] : [];
    body.reasoning = { exclude: !options.showThoughts, ...(options.reasoningEffort ? { effort: options.reasoningEffort } : {}) };
    delete body.reasoning_effort;
    for (const field of ['min_p', 'top_a', 'repetition_penalty']) if (body[field] !== undefined) {
        if (typeof body[field] !== 'number' || !Number.isFinite(body[field])) throw new ApiError(422, 'validation', `Invalid OpenRouter ${field}.`);
    }
    for (const [value, field] of [[provider, 'order'], [quantizations, 'quantizations']] as const) {
        if (value === undefined) continue;
        if (!Array.isArray(value) || value.length > 256 || value.some(item => typeof item !== 'string' || !item.trim() || item.length > 200)) throw new ApiError(422, 'validation', `Invalid OpenRouter ${field}.`);
        if (value.length) {
            (body.provider ??= {})[field] = value;
            if (field === 'order') body.provider.allow_fallbacks = allow_fallbacks ?? true;
        }
    }
    if (use_fallback) body.route = 'fallback';
    if (options.verbosity) body.verbosity = options.verbosity;
    if (options.jsonSchema) body.response_format = { type: 'json_schema', json_schema: { name: options.jsonSchema.name, strict: options.jsonSchema.strict ?? true, schema: options.jsonSchema.value } };
    if (/google\/gemini/.test(body.model)) body.safety_settings = GEMINI_SAFETY;
    if (/^anthropic\/claude/.test(body.model)) {
        const mark = (message: Record<string, any>, ttl?: string) => {
            const control = { type: 'ephemeral', ...(ttl ? { ttl } : {}) };
            if (typeof message.content === 'string') message.content = [{ type: 'text', text: message.content, cache_control: control }];
            else if (message.content?.length) message.content.at(-1).cache_control = control;
        };
        const system = body.messages.find((message: any) => message.role === 'system');
        if (settings.cacheSystemPrompt && system && !system.cache_control && !(Array.isArray(system.content) && system.content.some((part: any) => part.cache_control))) mark(system, settings.cacheTtl);
        const cachingAtDepth = settings.cacheDepth ?? -1;
        let passedPrefill = false, depth = 0, previousRole = '';
        if (cachingAtDepth >= 0) for (let index = body.messages.length - 1; index >= 0; index--) {
            const message = body.messages[index];
            if (!passedPrefill && message.role === 'assistant') continue;
            passedPrefill = true;
            if (message.role === 'system') continue;
            if (message.role !== previousRole) {
                if (depth === cachingAtDepth || depth === cachingAtDepth + 2) mark(message, settings.cacheTtl);
                if (depth === cachingAtDepth + 2) break;
                depth++; previousRole = message.role;
            }
        }
    }
    return body;
}

/** Indexed encrypted OpenRouter details are opaque continuation data, not authorization. */
export class OpenRouterSignatures {
    private details = new Map<number, { id: string; data: string }>();
    private bytes = 0;
    accept(value: unknown): void {
        if (value === undefined) return;
        if (!Array.isArray(value) || value.length > 256) throw new ApiError(502, 'unknown', 'OpenRouter returned malformed reasoning details.');
        for (const [position, detail] of value.entries()) {
            if (detail?.type !== 'reasoning.encrypted') continue;
            const index = detail.index ?? position;
            if (!Number.isInteger(index) || index < 0 || index >= 256 || typeof detail.data !== 'string' || detail.id !== undefined && typeof detail.id !== 'string') throw new ApiError(502, 'unknown', 'OpenRouter returned malformed encrypted reasoning.');
            this.bytes += Buffer.byteLength(detail.data) + Buffer.byteLength(detail.id ?? '');
            if (this.bytes > 1_048_576) throw new ApiError(502, 'unknown', 'OpenRouter reasoning signatures exceeded their limit.');
            const previous = this.details.get(index);
            if (previous && previous.id && detail.id && previous.id !== detail.id) throw new ApiError(502, 'unknown', 'OpenRouter returned conflicting reasoning identities.');
            const data = (previous?.data ?? '') + detail.data;
            if (Buffer.byteLength(data) > 65_536) throw new ApiError(502, 'unknown', 'OpenRouter reasoning signature exceeded its limit.');
            this.details.set(index, { id: previous?.id || detail.id || '', data });
        }
    }
    apply(calls: Record<string, any>[]): string | undefined {
        let signature: string | undefined;
        for (const detail of this.details.values()) {
            if (/^(tool_|call_)/.test(detail.id)) {
                const call = calls.find(call => call?.id === detail.id);
                if (call && detail.data) {
                    const existing = call.thought_signature ?? call.thoughtSignature ?? call.signature;
                    if (existing && existing !== detail.data) throw new ApiError(502, 'unknown', 'OpenRouter returned conflicting tool signatures.');
                    call.thought_signature = detail.data;
                }
            } else if (!signature && detail.data) signature = detail.data;
        }
        return signature;
    }
}
