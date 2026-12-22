import crypto from 'node:crypto';
import { Blob } from 'node:buffer';
import type { Request } from 'express';

import { ApiError, requireObject } from './contract.js';
import type { ApiErrorCode } from './contract.js';
import { validateGenerationInput } from './generation-input.js';
import { validateClientTools } from './client-tools.js';
import { canUseSourceFunctionTools, omitsRegisteredTools } from './source-function-tools.js';
import type { NativeExtensionPrompt } from './generation-input.js';
import { validateExtensionPromptInput } from './extension-prompt-input.js';
import { NATIVE_RAW_PROMPT_DEFAULT_ORDER, NATIVE_REQUEST_INJECTION_PREFIX, validatePromptOverrides, validateRawPromptInput, type NativePromptOverrides, type NativeRawPrompt, type RawPromptPlaceholder } from './raw-prompt-input.js';
import { getPreset } from './presets.js';
import { readProxyPresetNames, resolveProxyPreset } from './proxy-presets.js';
import { cancel, createGeneration, generationUrls, isTerminal, onGenerationCancellation, subscribeGenerationProgress } from './generation-store.js';
import type { GenerationRecord } from './generation-store.js';
import { listCustomModels, prepareProviderSession } from './provider.js';
import { readSourceImage } from './source-image.js';
import { sourceImageInliningSupported } from './source-media.js';
import type { ProviderCallOptions } from './provider.js';
import { runGeneration } from './runtime.js';
import type { HelperStreamCallbacks } from './runtime.js';
import type { HeadlessSession } from './session.js';
import type { NativeHelperHost } from './tavern-helper-host-types.js';
import { providerProfile } from './provider-connections.js';
import type { HelperSelection } from './tavern-helper-runtime-types.js';
import type { WorldInfoListeners } from './world-info-runtime/loaded-callback.js';
import { collectNativeScriptInjectionPrompts, finishNativeScriptInjections, NATIVE_SCRIPT_INJECTION_PREFIX } from './tavern-helper-script-injections.js';

type PromptSelection = Pick<HelperSelection, 'characterId' | 'groupId' | 'chatId'>;
type OwnedPrompt = {
    prompt: NativeExtensionPrompt;
    once: boolean;
    signal: AbortSignal;
    assertActive(): void;
    release(): void;
    filter?: (signal: AbortSignal) => boolean | Promise<boolean>;
    sourceFilter?: SourcePrompt['filter'];
};
type PromptCollector = { signal: AbortSignal; collect(signal: AbortSignal): Promise<void | Record<string, NativeExtensionPrompt>>; assertActive(): void };
export type NativePromptRegistrationHooks = { filters?: ReadonlyMap<string, (signal: AbortSignal) => boolean | Promise<boolean>>; onRelease?(id: string): void };
type OwnedInvocation = { id: string; cancelled: boolean; cancellation: AbortController; record?: GenerationRecord; stopNotified?: boolean; cancellationUnsubscribe?: () => void };

export type NativeGenerateResult = string | { content: string; reasoning?: string; reasoning_signature?: string; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string }; thought_signature?: string }> };
export type NativeGenerationApi = {
    generate(config?: unknown): Promise<NativeGenerateResult>;
    generateRaw(config?: unknown): Promise<NativeGenerateResult>;
    stopGenerationById(id: unknown): boolean;
    stopAllGeneration(): boolean;
    injectPrompts(prompts: unknown, options?: unknown): { uninject(): void };
    uninjectPrompts(ids: unknown): void;
    getModelList(customApi?: unknown): Promise<string[]>;
    getProxyPresetNames(): string[];
};
export type NativeGenerationBridge = {
    api: NativeGenerationApi;
    readonly extensionPrompts: Record<string, SourcePrompt>;
    registerPrompts(prompts: unknown, options?: unknown, hooks?: NativePromptRegistrationHooks): { uninject(): void };
    beforeCollect(collect: (signal: AbortSignal) => Promise<void | Record<string, NativeExtensionPrompt>>): () => void;
    readonly busy: boolean;
    releaseConversation(): void;
    dispose(): void;
};
export type NativeGenerationOptions = {
    callerKey?: (invocation: { generationId: string; method: 'generate' | 'generateRaw' }) => string;
    onAdmission?: (record: GenerationRecord) => void;
    worldInfoListeners?: (record: GenerationRecord, assertActive: () => void) => WorldInfoListeners;
    /** Trusted client adapters serialize and revalidate their own macro publication. */
    withMacroEffects?: (publish: () => void, metadata?: Record<string, unknown>, expectedGlobals?: unknown) => Promise<void>;
    /** Trusted adapters share and publish source named-preset substitutions before preparation. */
    withNamedPresetMacros?<T>(convert: (substituteMacros: (text: string) => string) => T): Promise<T>;
    /** Browser adapters mirror the source stop-button binding before preparation. */
    onConfigPrepared?(boundToStopButton: boolean): Promise<void>;
    onClientToolBatch?(batch: unknown): Promise<void>;
    /** Native registrations supply definitions only; execution needs a separate durable claim. */
    sourceFunctionTools?(session: HeadlessSession): Promise<{
        tools: Record<string, any>[];
        metadata: Record<string, { displayName: string; stealth: boolean }>;
        onAdmission(record: GenerationRecord): void;
        dispose(): void;
    } | undefined>;
    getEphemeralStoppingStrings?: () => readonly string[];
};
// Each sampled frame owns four source callbacks, including empty increments.
// Account using string.length: rescanning cumulative text per frame is quadratic.
export const MAX_NATIVE_STREAM_BACKLOG_CALLBACKS = 1024;
export const MAX_NATIVE_STREAM_BACKLOG_CHARACTERS = 32 * 1024 * 1024;
const STREAM_BALANCING_MARKERS = ['*', '"', '```'] as const;
const IMAGE_MIME_TYPES: Record<string, true> = { 'image/bmp': true, 'image/gif': true, 'image/jpeg': true, 'image/png': true, 'image/tiff': true, 'image/webp': true };
const blobSize = Object.getOwnPropertyDescriptor(Blob.prototype, 'size')!.get!;
const blobType = Object.getOwnPropertyDescriptor(Blob.prototype, 'type')!.get!;
const blobArrayBuffer = Blob.prototype.arrayBuffer;

function isImageObject(value: unknown): boolean {
    return value !== null && typeof value === 'object';
}

/** Source StreamingProcessor counts overlapping occurrences in each increment. */
function balanceStreamIncrement(text: string): string {
    for (const marker of STREAM_BALANCING_MARKERS) {
        let count = 0, index = -1;
        while ((index = text.indexOf(marker, index + 1)) !== -1) count++;
        if (count % 2 !== 0) text = text.trimEnd() + (marker.length > 1 ? '\n' : '') + marker;
    }
    return text;
}

const INJECTION_FIELDS = new Set(['id', 'position', 'depth', 'role', 'content', 'filter', 'should_scan']);
const INJECTION_ROLES = new Set(['system', 'user', 'assistant']);
const GENERATION_FIELDS = new Set(['generation_id', 'user_input', 'preset_name', 'should_stream', 'should_silence', 'should_return_reasoning', 'injects', 'overrides', 'max_chat_history', 'custom_api', 'image', 'tools', 'tool_choice', 'json_schema', 'client_tool_execution', 'tool_metadata']);
const RAW_GENERATION_FIELDS = new Set([...GENERATION_FIELDS, 'ordered_prompts']);
const CUSTOM_API_FIELDS: Record<string, true> = { model: true, max_tokens: true, temperature: true, frequency_penalty: true, presence_penalty: true, top_p: true, top_k: true };
const CUSTOM_CONNECTION_FIELDS: Record<string, true> = { source: true, apiurl: true, key: true, proxy_preset: true, custom_include_body: true, custom_exclude_body: true, custom_include_headers: true };
const CUSTOM_API_DEFAULTS: Record<string, number> = { temperature: 1, frequency_penalty: 0, presence_penalty: 0, top_p: 1, top_k: 0 };
const UNSUPPORTED_CUSTOM_BODY_FIELDS = new Set(['messages', 'tools', 'tool_choice', 'functions', 'function_call', 'response_format', 'json_schema', 'modalities', 'audio', 'image', 'images', 'input_audio', 'image_url', 'video_url', 'file']);
// Source toolCallCompat.ts gates both proposals and JSON schemas on this list.
const HELPER_TOOL_CALL_SOURCES = ['openai', 'claude', 'openrouter', 'makersuite', 'vertexai', 'azure_openai', 'custom', 'deepseek', 'xai'];

function jsonOption(value: unknown, field: string, budget = { nodes: 0 }, depth = 0): unknown {
    if (++budget.nodes > 50_000 || depth > 32) throw new ApiError(400, 'validation', `${field} exceeds the JSON option limits.`);
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
    if (!value || typeof value !== 'object') throw new ApiError(400, 'validation', `${field} must contain JSON data only.`);
    const prototype = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== null && Object.getPrototypeOf(prototype) !== null) throw new ApiError(400, 'validation', `${field} must contain literal JSON objects.`);
    const result: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
        if (Array.isArray(value) && key === 'length') continue;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (typeof key !== 'string' || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new ApiError(400, 'validation', `${field} must contain enumerable JSON data only.`);
        if (Array.isArray(value) && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) throw new ApiError(400, 'validation', `${field} must contain JSON array items only.`);
        Object.defineProperty(result, key, { value: jsonOption(descriptor.value, field, budget, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    if (Array.isArray(value) && Reflect.ownKeys(value).length !== value.length + 1) throw new ApiError(400, 'validation', `${field} must not contain sparse arrays.`);
    if (depth === 0 && Buffer.byteLength(JSON.stringify(result)) > 1_048_576) throw new ApiError(400, 'validation', `${field} exceeds 1 MiB.`);
    return result;
}
function stripSourceToolRenderers(value: unknown): unknown {
    if (!Array.isArray(value)) return value;
    return value.map(tool => {
        if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return tool;
        const renderer = Object.getOwnPropertyDescriptor(tool, 'toString');
        if (!renderer || !Object.hasOwn(renderer, 'value') || typeof renderer.value !== 'function') return tool;
        const detached = Object.create(Object.getPrototypeOf(tool));
        for (const key of Reflect.ownKeys(tool)) {
            if (key !== 'toString') Object.defineProperty(detached, key, Object.getOwnPropertyDescriptor(tool, key)!);
        }
        return detached;
    });
}
function validateScriptTools(value: unknown): Record<string, unknown>[] {
    if (!Array.isArray(value) || value.length > 32) throw new ApiError(400, 'validation', 'tools must contain at most 32 function definitions.');
    const tools = jsonOption(stripSourceToolRenderers(value), 'tools') as Record<string, unknown>[];
    const names = new Set<string>();
    for (const toolValue of tools) {
        const tool = requireObject(toolValue, 'tool');
        const definition = requireObject(tool.function, 'tool.function');
        if (tool.type !== 'function' || Object.keys(tool).some(key => !['type', 'function'].includes(key))
            || Object.keys(definition).some(key => !['name', 'description', 'parameters'].includes(key))
            || typeof definition.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(definition.name) || names.has(definition.name)
            || (definition.description !== undefined && typeof definition.description !== 'string')
            || (definition.parameters !== undefined && (!definition.parameters || typeof definition.parameters !== 'object' || Array.isArray(definition.parameters)))) {
            throw new ApiError(400, 'validation', 'Each tool needs a unique function name, optional description and parameter schema object.');
        }
        names.add(definition.name);
    }
    if (Buffer.byteLength(JSON.stringify(tools)) > 262_144) throw new ApiError(400, 'validation', 'tools must fit within 256 KiB.');
    return tools;
}
function validateHelperClientToolMetadata(value: unknown, tools: Record<string, unknown>[] | undefined): Record<string, { displayName: string; stealth: boolean }> | undefined {
    if (value === undefined) return undefined;
    if (!tools?.length) throw new ApiError(400, 'validation', 'tool_metadata requires a nonempty tools catalog.');
    const metadata = requireObject(jsonOption(value, 'tool_metadata'), 'tool_metadata');
    const names = new Set(tools.map(tool => (requireObject(tool.function, 'tool.function').name as string)));
    const entries = Object.entries(metadata);
    if (entries.length !== names.size || entries.some(([name]) => !names.has(name))) throw new ApiError(400, 'validation', 'tool_metadata must describe every and only the submitted function tool.');
    const result: Record<string, { displayName: string; stealth: boolean }> = Object.create(null);
    for (const [name, item] of entries) {
        const fields = requireObject(item, `tool_metadata.${name}`);
        if (Object.keys(fields).some(key => !['displayName', 'stealth'].includes(key)) || typeof fields.displayName !== 'string' || fields.displayName.length === 0 || fields.displayName.length > 200 || typeof fields.stealth !== 'boolean') {
            throw new ApiError(400, 'validation', 'Each tool_metadata entry needs a bounded displayName and boolean stealth flag.');
        }
        result[name] = { displayName: fields.displayName, stealth: fields.stealth };
    }
    return result;
}
function validateScriptToolChoice(value: unknown, tools: Record<string, unknown>[]): ProviderCallOptions['scriptToolChoice'] {
    if (typeof value === 'string') {
        if (!['auto', 'required', 'none', 'any'].includes(value)) throw new ApiError(400, 'validation', 'tool_choice is not supported.');
        return value;
    }
    const choice = requireObject(value, 'tool_choice');
    const definition = requireObject(choice.function, 'tool_choice.function');
    const name = definition.name;
    if (choice.type !== 'function' || Object.keys(choice).some(key => !['type', 'function'].includes(key))
        || Object.keys(definition).some(key => key !== 'name') || typeof name !== 'string'
        || !tools.some(tool => (tool.function as Record<string, unknown>)?.name === name)) {
        throw new ApiError(400, 'validation', 'tool_choice must name a function in tools.');
    }
    return { type: 'function', function: { name } };
}
function validateJsonSchema(value: unknown): NonNullable<ProviderCallOptions['jsonSchema']> {
    const schema = requireObject(value, 'json_schema');
    if (Object.keys(schema).some(key => !['name', 'description', 'value', 'strict'].includes(key))
        || typeof schema.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(schema.name)
        || (schema.description !== undefined && (typeof schema.description !== 'string' || schema.description.length > 4096))
        || (schema.strict !== undefined && typeof schema.strict !== 'boolean')) {
        throw new ApiError(400, 'validation', 'json_schema needs a valid name, optional description and strict flag, and a schema object value.');
    }
    const definition = jsonOption(schema.value, 'json_schema.value');
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) throw new ApiError(400, 'validation', 'json_schema.value must be a schema object.');
    return { name: schema.name, ...(schema.description !== undefined ? { description: schema.description } : {}), value: definition as Record<string, unknown>, ...(schema.strict !== undefined ? { strict: schema.strict } : {}) };
}

// Like extension_prompts, IDs share a conversation namespace. Ownership only
// controls cleanup: disabling an old owner must not remove a newer replacement.
const promptScopes = new Map<string, Map<string, OwnedPrompt>>();
const promptCollectors = new Map<string, Set<PromptCollector>>();
function scopeKey(session: HeadlessSession, selection: PromptSelection): string {
    return JSON.stringify([session.directories.root, session.handle, selection.groupId ? 'group' : 'character', selection.groupId ?? selection.characterId ?? '', selection.chatId ?? '']);
}
function removePrompt(scope: string, id: string, expected?: OwnedPrompt): void {
    const prompts = promptScopes.get(scope);
    if (!prompts || (expected && prompts.get(id) !== expected)) return;
    const entry = prompts.get(id);
    prompts.delete(id);
    entry?.release();
    if (!prompts.size) promptScopes.delete(scope);
}
function runPromptFilter(filter: OwnedPrompt['filter'], signal: AbortSignal): Promise<boolean> {
    if (!filter || signal.aborted) return Promise.resolve(!signal.aborted);
    return new Promise((resolve, reject) => {
        const onAbort = () => { signal.removeEventListener('abort', onAbort); resolve(false); };
        signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve().then(() => signal.aborted ? false : filter(signal)).then(value => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
        }, error => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
        });
    });
}

function addPromptCollector(scope: string, collector: PromptCollector) {
    const collectors = promptCollectors.get(scope) ?? new Set<PromptCollector>();
    promptCollectors.set(scope, collectors);
    collectors.add(collector);
    return () => {
        collectors.delete(collector);
        if (!collectors.size && promptCollectors.get(scope) === collectors) promptCollectors.delete(scope);
    };
}

type SourcePrompt = NativeExtensionPrompt & { filter: (() => unknown) | null };


/** Data-only injections for the existing prompt worker, including async filters. */
export async function collectNativeHelperExtensionPrompts(session: HeadlessSession, selection: PromptSelection, signal?: AbortSignal, newChat = false): Promise<Record<string, NativeExtensionPrompt>> {
    const scope = scopeKey(session, selection);
    const result: Record<string, NativeExtensionPrompt> = Object.create(null);
    for (const collector of [...(promptCollectors.get(scope) ?? [])]) {
        if (signal?.aborted) return {};
        if (collector.signal.aborted) continue;
        collector.assertActive();
        const collectionSignal = signal ? AbortSignal.any([collector.signal, signal]) : collector.signal;
        let extensionPrompts: void | Record<string, NativeExtensionPrompt> = undefined;
        const completed = await runPromptFilter(async effectiveSignal => { extensionPrompts = await collector.collect(effectiveSignal); return true; }, collectionSignal);
        if (signal?.aborted) return {};
        if (!completed || collectionSignal.aborted) continue;
        collector.assertActive();
        if (extensionPrompts !== undefined) Object.assign(result, validateExtensionPromptInput(extensionPrompts));
    }
    // A synthetic first turn has no saved metadata. Live registrations still apply.
    const injections = newChat ? [] : collectNativeScriptInjectionPrompts(session, selection);
    for (const { id, injection, filter } of injections) {
        const promptId = `${NATIVE_SCRIPT_INJECTION_PREFIX}${id}`;
        if (injection.filter) {
            if (filter) {
                const include = await runPromptFilter(filter, signal ?? new AbortController().signal);
                if (signal?.aborted) return {};
                if (!include) continue;
            } else {
                const registered = promptScopes.get(scope)?.get(promptId);
                if (!registered?.filter) unsupported('A saved script injection filter has no live native Slash closure. Re-run its owning script command before generation.');
            }
        }
        result[promptId] = { value: injection.value, position: injection.position, depth: injection.depth, scan: injection.scan, role: injection.role };
    }
    const prompts = promptScopes.get(scope);
    if (!prompts?.size) return validateExtensionPromptInput(result) as Record<string, NativeExtensionPrompt>;
    const snapshot = [...prompts];
    if (snapshot.some(([, entry]) => entry.sourceFilter !== undefined)) snapshot.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const accepted = new Map<string, OwnedPrompt>();
    for (const [id, entry] of snapshot) {
        if (signal?.aborted) return {};
        if (promptScopes.get(scope)?.get(id) !== entry) continue;
        try { entry.assertActive(); } catch { removePrompt(scope, id, entry); continue; }
        const filterSignal = signal && entry.filter ? AbortSignal.any([entry.signal, signal]) : entry.signal;
        const include = await runPromptFilter(entry.filter, filterSignal);
        if (signal?.aborted) return {};
        if (include) accepted.set(id, entry);
        else if (id.startsWith(NATIVE_SCRIPT_INJECTION_PREFIX)) delete result[id];
    }
    // A later asynchronous predicate can replace or delete an earlier match.
    for (const [id, entry] of accepted) {
        if (promptScopes.get(scope)?.get(id) !== entry) continue;
        try { entry.assertActive(); } catch { removePrompt(scope, id, entry); continue; }
        result[id] = { ...entry.prompt };
    }
    return validateExtensionPromptInput(result) as Record<string, NativeExtensionPrompt>;
}

/** A once injection expires on a real terminal lifecycle, including cancellation. */
export function finishNativeHelperPromptGeneration(session: HeadlessSession, selection: PromptSelection, resolved = true): void {
    const scope = scopeKey(session, selection);
    for (const [id, entry] of promptScopes.get(scope) ?? []) {
        if (entry.once) removePrompt(scope, id, entry);
    }
    if (resolved) finishNativeScriptInjections(session, selection);
}

function unsupported(contract: string): never {
    throw new ApiError(422, 'unsupported', `Native Tavern Helper: ${contract} No provider request was sent.`);
}
function booleanOption(config: Record<string, unknown>, field: string): boolean {
    if (config[field] !== undefined && typeof config[field] !== 'boolean') throw new ApiError(400, 'validation', `${field} must be boolean.`);
    return config[field] === true;
}
function promptInput(value: unknown, id: string): { prompt: NativeExtensionPrompt; filter?: () => boolean | Promise<boolean> } {
    const input = requireObject(value, 'injection prompt');
    if (Object.keys(input).some(key => !INJECTION_FIELDS.has(key))) unsupported('Unknown injection prompt fields are not mapped.');
    const positionTypes: Record<string, number> = { none: -1, before: 2, after: 0, chat: 1, in_chat: 1 };
    if (input.position !== undefined && (typeof input.position !== 'string' || !Object.hasOwn(positionTypes, input.position))) throw new ApiError(400, 'validation', 'Injection position must be none, before, after or chat.');
    if (input.role !== undefined && !INJECTION_ROLES.has(String(input.role))) throw new ApiError(400, 'validation', 'Injection role must be system, user or assistant.');
    if (input.filter !== undefined && typeof input.filter !== 'function') throw new ApiError(400, 'validation', 'Injection filter must be a function.');
    const prompt = {
        value: input.content ?? '', position: input.position === undefined ? 1 : positionTypes[input.position as string],
        depth: input.depth ?? 0, scan: input.should_scan ?? false,
        role: input.role === 'user' ? 1 : input.role === 'assistant' ? 2 : 0,
    };
    const validated = validateExtensionPromptInput({ [id]: prompt }) as Record<string, NativeExtensionPrompt>;
    return { prompt: validated[id], ...(input.filter ? { filter: input.filter as () => boolean | Promise<boolean> } : {}) };
}
function promptId(value: unknown): string {
    if (value == null) return crypto.randomUUID();
    if (typeof value !== 'string' || !value || value.length > 128 || /[\u0000-\u001f\u007f]/.test(value)) {
        throw new ApiError(400, 'validation', 'Injection id must be a nonempty string of at most 128 characters without control characters.');
    }
    return value;
}

const NAMED_PRESET_PLACEHOLDERS: Record<string, RawPromptPlaceholder> = {
    worldInfoBefore: 'world_info_before', personaDescription: 'persona_description', charDescription: 'char_description',
    charPersonality: 'char_personality', scenario: 'scenario', worldInfoAfter: 'world_info_after',
    dialogueExamples: 'dialogue_examples', chatHistory: 'chat_history',
};
function namedPresetPrompt(session: HeadlessSession, config: Record<string, unknown>, substituteMacros: (text: string) => string): { rawPrompt: NativeRawPrompt; injects: Array<Record<string, unknown>>; sampling: Record<string, number> } {
    const { preset: value } = getPreset(session, 'chat-completion', config.preset_name);
    const preset = requireObject(value, 'named preset');
    if (!Array.isArray(preset.prompts)) unsupported('The selected named preset has no compatible prompt list.');
    const prompts = new Map<string, Record<string, unknown>>();
    for (const value of preset.prompts) {
        const prompt = requireObject(value, 'preset prompt');
        if (typeof prompt.identifier !== 'string' || !prompt.identifier) throw new ApiError(422, 'validation', 'Named preset prompts must have identifiers.');
        if (!prompts.has(prompt.identifier)) prompts.set(prompt.identifier, prompt);
    }
    const orders = Array.isArray(preset.prompt_order) ? preset.prompt_order : [];
    const order = orders.find(value => value?.character_id === 100001)?.order ?? [];
    if (!Array.isArray(order)) unsupported('The selected named preset prompt order is not compatible.');
    const orderedPrompts: Array<RawPromptPlaceholder | { role: string; content: string }> = [];
    const inChat: Array<{ depth: number; priority: number; index: number; role: string; content: string }> = [];
    // getPreset resolves enabled once per ID, then projects every occurrence in order.
    const enabledById = new Map<string, boolean>();
    for (const [index, value] of order.entries()) {
        const orderEntry = requireObject(value, 'preset prompt order entry');
        if (typeof orderEntry.identifier !== 'string') throw new ApiError(422, 'validation', 'Named preset prompt-order entries need identifiers.');
        const prompt = prompts.get(orderEntry.identifier);
        if (!prompt) unsupported(`The selected named preset references missing prompt '${orderEntry.identifier}'.`);
        const enabled = enabledById.get(orderEntry.identifier) ?? orderEntry.enabled ?? prompt.enabled ?? true;
        if (typeof enabled !== 'boolean') throw new ApiError(422, 'validation', `Named preset prompt '${orderEntry.identifier}' has an invalid enabled state.`);
        enabledById.set(orderEntry.identifier, enabled);
        if (!enabled) continue;
        if (prompt.marker !== undefined && typeof prompt.marker !== 'boolean') throw new ApiError(422, 'validation', `Named preset prompt '${orderEntry.identifier}' has an invalid marker.`);
        if (prompt.system_prompt !== undefined && typeof prompt.system_prompt !== 'boolean') throw new ApiError(422, 'validation', `Named preset prompt '${orderEntry.identifier}' has an invalid prompt type.`);
        const normal = prompt.system_prompt === false && prompt.marker !== true;
        const placeholder = Object.hasOwn(NAMED_PRESET_PLACEHOLDERS, orderEntry.identifier) ? NAMED_PRESET_PLACEHOLDERS[orderEntry.identifier] : undefined;
        if (placeholder && !(normal && prompt.injection_position === 1)) {
            // Source placeholder projections have no content: their in-chat
            // conversion expands to empty text and is filtered, not injected.
            if (prompt.marker === true && prompt.injection_position === 1) continue;
            orderedPrompts.push(placeholder);
            continue;
        }
        // Other markers have no projected content. Never expand their stored text.
        if (prompt.marker === true) continue;
        if (!normal && prompt.system_prompt !== true) continue;
        const role = prompt.role ?? 'system';
        if (typeof role !== 'string' || !INJECTION_ROLES.has(role)) throw new ApiError(422, 'validation', `Named preset prompt '${orderEntry.identifier}' has an invalid role.`);
        const content = prompt.content ?? '';
        if (typeof content !== 'string') throw new ApiError(422, 'validation', `Named preset prompt '${orderEntry.identifier}' content must be text.`);
        if (normal && prompt.injection_position === 1) {
            const depth = prompt.injection_depth ?? 4;
            const priority = prompt.injection_order ?? 100;
            if (typeof depth !== 'number' || !Number.isInteger(depth) || depth < 0 || depth > 10_000 || typeof priority !== 'number' || !Number.isInteger(priority) || Math.abs(priority) > 10_000) throw new ApiError(422, 'validation', `Named preset injection '${orderEntry.identifier}' has an invalid depth or order.`);
            inChat.push({ depth, priority, index, role, content });
        } else {
            orderedPrompts.push({ role, content });
        }
    }
    const sampling: Record<string, number> = {};
    for (const [setting, field, minimum, maximum] of [
        ['openai_max_tokens', 'max_tokens', 1, Number.MAX_SAFE_INTEGER],
        ['temperature', 'temperature', 0, 2],
        ['frequency_penalty', 'frequency_penalty', -2, 2],
        ['presence_penalty', 'presence_penalty', -2, 2],
        ['top_p', 'top_p', 0, 1],
        ['top_k', 'top_k', 0, 100],
    ] as const) {
        const value = preset[setting];
        if (value === undefined) continue;
        let projected: number;
        try { projected = Number(value); }
        catch { throw new ApiError(422, 'validation', `Named preset setting '${setting}' must project to a finite number.`); }
        if (!Number.isFinite(projected)) throw new ApiError(422, 'validation', `Named preset setting '${setting}' must project to a finite number.`);
        if (field === 'max_tokens') {
            if (!Number.isSafeInteger(projected) || projected < 1) throw new ApiError(422, 'validation', 'Named preset max tokens must be a positive integer.');
        }
        sampling[field] = field === 'max_tokens' ? projected : Math.min(maximum, Math.max(minimum, projected));
    }
    const plan: Record<string, unknown> = {
        ordered_prompts: orderedPrompts.map(prompt => typeof prompt === 'string' ? prompt : { ...prompt, content: substituteMacros(prompt.content) })
            .filter(prompt => typeof prompt === 'string' || prompt.content.trim() !== ''),
    };
    if (config.max_chat_history !== undefined) plan.max_chat_history = config.max_chat_history;
    if (config.overrides !== undefined) plan.overrides = config.overrides;
    const injects = inChat.sort((left, right) => left.depth - right.depth || left.priority - right.priority || left.index - right.index)
        .map(({ depth, role, content }) => ({ position: 'in_chat', depth, role, content: substituteMacros(substituteMacros(content)) }))
        .filter(prompt => prompt.content.trim() !== '');
    return { rawPrompt: validateRawPromptInput(plan), injects, sampling };
}

function helperImageInliningSupported(settings: Record<string, any>, providerOptions: ProviderCallOptions, mainApi: string | undefined): boolean {
    const source = providerOptions.source ?? settings.chat_completion_source;
    const imageSettings: Record<string, any> = { ...settings, chat_completion_source: source };
    const model = providerOptions.parameters?.model;
    if (typeof model === 'string') imageSettings[source === 'azure_openai' ? 'azure_openai_model' : `${source}_model`] = model;
    return sourceImageInliningSupported(imageSettings, [], mainApi ?? 'openai');
}
function helperImageIsConsumed(helperImage: string | string[] | undefined, rawPrompt: NativeRawPrompt | undefined, settings: Record<string, any>, providerOptions: ProviderCallOptions, mainApi: string | undefined): boolean {
    if (helperImage === undefined) return false;
    const order = rawPrompt?.ordered_prompts ?? NATIVE_RAW_PROMPT_DEFAULT_ORDER;
    const includes = (placeholder: RawPromptPlaceholder) => order.some(prompt => prompt === placeholder);
    const hasInput = includes('user_input');
    const history = rawPrompt?.overrides?.chat_history;
    const hasHistory = includes('chat_history') && history?.prompts?.length !== 0;
    const imageInlining = helperImageInliningSupported(settings, providerOptions, mainApi);
    if (Array.isArray(helperImage)) return hasInput || hasHistory;
    if (rawPrompt) return hasInput || (hasHistory && imageInlining);
    return imageInlining;
}

function generationOptions(value: unknown, raw = false, sampling?: Record<string, number>): { config: Record<string, unknown>; overrides: Record<string, unknown>; providerOptions: ProviderCallOptions; maxChatHistory?: number; rawPrompt?: NativeRawPrompt; promptOverrides?: NativePromptOverrides; helperImage?: string | string[]; clientTools?: Record<string, unknown>[]; helperClientToolExecution?: boolean; helperClientToolChoice?: ProviderCallOptions['scriptToolChoice']; helperClientToolMetadata?: Record<string, { displayName: string; stealth: boolean }> } {
    const config = requireObject(value ?? {}, 'generation config');
    const allowed = raw ? RAW_GENERATION_FIELDS : GENERATION_FIELDS;
    if (Object.keys(config).some(key => !allowed.has(key))) unsupported('Unknown generation config fields are not mapped.');
    for (const field of ['should_stream', 'should_silence', 'should_return_reasoning']) booleanOption(config, field);
    if (config.generation_id !== undefined && (typeof config.generation_id !== 'string' || config.generation_id.length > 200)) throw new ApiError(400, 'validation', 'generation_id must be a string of at most 200 characters.');
    if (config.user_input !== undefined && (typeof config.user_input !== 'string' || Buffer.byteLength(config.user_input) > 1_048_576)) throw new ApiError(400, 'validation', 'user_input must be text within 1 MiB.');
    if (!raw && config.preset_name && (typeof config.preset_name !== 'string' || !config.preset_name.trim() || config.preset_name.length > 200)) throw new ApiError(400, 'validation', 'preset_name must be a nonempty string of at most 200 characters.');
    let helperImage: string | string[] | undefined;
    if (Array.isArray(config.image) && config.image.length) {
        if (config.image.length > 128 || config.image.some(image => typeof image !== 'string' || !image)
            || Buffer.byteLength(JSON.stringify(config.image)) > 6 * 1024 * 1024) throw new ApiError(400, 'validation', 'Helper image arrays require at most 128 nonempty image URLs within 6 MiB.');
        helperImage = config.image.slice();
    } else if (config.image && !Array.isArray(config.image)) {
        if (typeof config.image !== 'string') unsupported('Single image/file input requires a bounded image reference.');
        if (Buffer.byteLength(config.image) > 6 * 1024 * 1024) throw new ApiError(400, 'validation', 'Helper image references must fit within 6 MiB.');
        helperImage = config.image;
    }
    let maxChatHistory: number | undefined;
    if (config.max_chat_history !== undefined && config.max_chat_history !== 'all') {
        if (typeof config.max_chat_history !== 'number' || !Number.isSafeInteger(config.max_chat_history) || config.max_chat_history < 0 || config.max_chat_history > 10_000) throw new ApiError(400, 'validation', 'max_chat_history must be "all" or an integer in 0..10000.');
        maxChatHistory = config.max_chat_history;
    }
    let promptOverrides: NativePromptOverrides | undefined;
    if (!raw && (!config.preset_name || config.preset_name === 'in_use') && config.overrides !== undefined) {
        const fields = requireObject(config.overrides, 'overrides');
        promptOverrides = validatePromptOverrides(fields);
    }
    const scriptTools = config.tools === undefined ? undefined : validateScriptTools(config.tools);
    const helperClientToolExecution = booleanOption(config, 'client_tool_execution');
    if (helperClientToolExecution && !scriptTools?.length) throw new ApiError(400, 'validation', 'client_tool_execution requires a nonempty tools catalog.');
    const clientTools = helperClientToolExecution ? validateClientTools(scriptTools) as Record<string, unknown>[] : undefined;
    const helperClientToolMetadata = validateHelperClientToolMetadata(config.tool_metadata, scriptTools);
    if (helperClientToolMetadata && !helperClientToolExecution) throw new ApiError(400, 'validation', 'tool_metadata requires client_tool_execution.');
    const overrides: Record<string, unknown> = {};
    const providerOptions: ProviderCallOptions = { stream: config.should_stream === true, useActiveReplyCount: true, toolCallSources: HELPER_TOOL_CALL_SOURCES };
    if (scriptTools?.length) {
        providerOptions.scriptTools = scriptTools;
        if (config.tool_choice !== undefined) providerOptions.scriptToolChoice = validateScriptToolChoice(config.tool_choice, scriptTools);
    }
    if (config.json_schema !== undefined) providerOptions.jsonSchema = validateJsonSchema(config.json_schema);
    let rawPrompt: NativeRawPrompt | undefined;
    if (raw) {
        const plan: Record<string, unknown> = {};
        if (config.ordered_prompts !== undefined) plan.ordered_prompts = config.ordered_prompts;
        if (config.max_chat_history !== undefined) plan.max_chat_history = config.max_chat_history;
        if (config.overrides !== undefined) plan.overrides = config.overrides;
        rawPrompt = validateRawPromptInput(plan);
    }
    // Source named-preset conversion overrides caller sampling before validation/default removal.
    const suppliedCustom = requireObject(config.custom_api ?? {}, 'custom_api');
    const custom = sampling ? { ...suppliedCustom, ...sampling } : suppliedCustom;
    if (Object.keys(custom).length) {
        if (custom.proxy_preset !== undefined && (typeof custom.proxy_preset !== 'string' || custom.proxy_preset.length > 200)) throw new ApiError(400, 'validation', 'custom_api.proxy_preset must be a string within 200 characters.');
        if (custom.apiurl !== undefined) {
            if (typeof custom.apiurl !== 'string') throw new ApiError(400, 'validation', 'custom_api.apiurl must be a string.');
            providerOptions.apiurl = custom.apiurl;
        }
        if (custom.key !== undefined) {
            if (typeof custom.key !== 'string') throw new ApiError(400, 'validation', 'custom_api.key must be a string.');
            providerOptions.key = custom.key;
        }
        if (custom.source !== undefined) {
            if (typeof custom.source !== 'string') throw new ApiError(400, 'validation', 'custom_api.source must be a string.');
            providerProfile(custom.source);
            providerOptions.source = custom.source as ProviderCallOptions['source'];
        }
        for (const field of ['custom_include_body', 'custom_include_headers'] as const) {
            if (custom[field] === undefined) continue;
            const object = requireObject(custom[field], `custom_api.${field}`);
            const snapshot = jsonOption(object, `custom_api.${field}`) as Record<string, unknown>;
            if (field === 'custom_include_body' && Object.keys(snapshot).some(key => UNSUPPORTED_CUSTOM_BODY_FIELDS.has(key))) unsupported('Custom provider body cannot replace native messages or inject tools, schemas or media.');
            providerOptions[field] = snapshot;
        }
        if (custom.custom_exclude_body !== undefined) {
            if (!Array.isArray(custom.custom_exclude_body) || custom.custom_exclude_body.length > 1024 || custom.custom_exclude_body.some(key => typeof key !== 'string' || key.length > 1024)) throw new ApiError(400, 'validation', 'custom_api.custom_exclude_body must be an array of root property names.');
            providerOptions.custom_exclude_body = [...custom.custom_exclude_body];
        }
        for (const [key, field] of Object.entries(custom)) {
            if (Object.hasOwn(CUSTOM_CONNECTION_FIELDS, key)) continue;
            if (!Object.hasOwn(CUSTOM_API_FIELDS, key)) unsupported(`custom_api.${key} is not mapped to the native Chat Completions provider.`);
            if (field === undefined || field === 'same_as_preset') continue;
            if (key === 'model') {
                if (typeof field !== 'string' || !field.trim() || field.length > 1024) throw new ApiError(400, 'validation', 'custom_api.model must be a nonempty model ID.');
                (providerOptions.parameters ??= {}).model = field;
                continue;
            }
            if (field !== 'unset' && (typeof field !== 'number' || !Number.isFinite(field) || (key === 'max_tokens' && (!Number.isSafeInteger(field) || field < 1)))) throw new ApiError(400, 'validation', `Invalid custom_api.${key}.`);
            // Source applies literal per-call fields after active-model conversion.
            (providerOptions.parameters ??= {})[key] = field === 'unset' || field === CUSTOM_API_DEFAULTS[key] ? null : field;
        }
    }
    return { config, overrides, providerOptions, ...(maxChatHistory !== undefined ? { maxChatHistory } : {}), ...(rawPrompt ? { rawPrompt } : {}), ...(promptOverrides ? { promptOverrides } : {}), ...(helperImage ? { helperImage } : {}), ...(clientTools ? { clientTools, helperClientToolExecution: true, ...(providerOptions.scriptToolChoice !== undefined ? { helperClientToolChoice: providerOptions.scriptToolChoice } : {}) } : {}), ...(helperClientToolMetadata ? { helperClientToolMetadata } : {}) };
}
function outcomeError(invocation: OwnedInvocation): ApiError {
    const record = invocation.record;
    if (!record) return new ApiError(409, 'conflict', `Generation '${invocation.id}' stopped before admission. No request was replayed.`);
    const uncertain = record.status === 'unknown' || record.cancelOutcome === 'unknown';
    const errorCode = record.error?.code;
    const code: ApiErrorCode = uncertain ? 'unknown' : errorCode === 'validation' || errorCode === 'unsupported' || errorCode === 'provider' || errorCode === 'storage' || errorCode === 'conflict' ? errorCode : 'conflict';
    const fallback = invocation.cancelled && record.status === 'done'
        ? `Generation '${invocation.id}' stopped while a completion listener was pending; the provider result remains saved.`
        : `Generation '${invocation.id}' ${record.status}.`;
    return new ApiError(uncertain ? 502 : 409, code, `${record.error?.message ?? fallback} No automatic retry was performed; inspect the durable generation before sending again.`, {
        retryable: false,
        details: { generationId: invocation.id, requestId: record.requestId, clientRequestId: record.clientRequestId, status: record.status, seq: record.seq, cancelOutcome: record.cancelOutcome, text: record.text, reasoning: record.reasoning, committed: record.committed, drained: record.drained, ...generationUrls(record.requestId) },
    });
}

/** One lifecycle-owned bridge per executing script; dispose must run on every owner stop. */
export function createNativeGenerationApi(host: NativeHelperHost, sourceRequest: Request, substituteMacros: (text: string) => string, options: NativeGenerationOptions = {}): NativeGenerationBridge {
    const invocations = new Map<string, OwnedInvocation>();
    const ownedPrompts = new Map<OwnedPrompt, { scope: string; id: string }>();
    const ownedCollectors = new Set<() => void>();
    let ownerScope: string | undefined;
    let view: Record<string, SourcePrompt> | undefined;
    let modelQueries = 0;
    let disposed = false;
    function assertActive(): void {
        if (disposed) throw new ApiError(409, 'conflict', 'The native Tavern Helper generation owner was disposed.');
        host.assertActive();
        const currentScope = scopeKey(host.session(), host.selection());
        ownerScope ??= currentScope;
        if (currentScope !== ownerScope) throw new ApiError(409, 'conflict', 'The native Tavern Helper generation conversation changed.');
    }
    function notifyStopped(invocation: OwnedInvocation): void {
        if (disposed || invocation.stopNotified || invocations.get(invocation.id) !== invocation) return;
        try { assertActive(); } catch { return; }
        invocation.stopNotified = true;
        try {
            void host.emit('generation_stopped', [invocation.id]).catch(error => host.diagnostic(error instanceof Error ? error.message : String(error)));
        } catch (error) {
            host.diagnostic(error instanceof Error ? error.message : String(error));
        }
    }

    function cancelOwned(invocation: OwnedInvocation): boolean {
        if (invocation.cancelled) return false;
        invocation.cancelled = true;
        invocation.cancellation.abort();
        if (invocation.record && !isTerminal(invocation.record.status)) cancel(invocation.record);
        notifyStopped(invocation);
        return true;
    }
    function assertInvocation(invocation: OwnedInvocation): void {
        try { assertActive(); } catch (error) { cancelOwned(invocation); throw error; }
        if (invocation.cancelled) throw outcomeError(invocation);
    }
    async function awaitEffect<T>(invocation: OwnedInvocation, effect: () => Promise<T>): Promise<T> {
        assertInvocation(invocation);
        const signal = invocation.cancellation.signal;
        const result = await new Promise<T>((resolve, reject) => {
            const onAbort = () => { signal.removeEventListener('abort', onAbort); reject(outcomeError(invocation)); };
            signal.addEventListener('abort', onAbort, { once: true });
            let pending: Promise<T>;
            try { pending = effect(); }
            catch (error) { signal.removeEventListener('abort', onAbort); reject(error); return; }
            Promise.resolve(pending).then(value => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            }, error => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            });
        });
        assertInvocation(invocation);
        return result;
    }
    async function emit(invocation: OwnedInvocation, event: string, args: unknown[]): Promise<void> {
        await awaitEffect(invocation, () => host.emit(event, args));
    }
    function normalizeImages(invocation: OwnedInvocation, config: Record<string, unknown>): Promise<Record<string, unknown>> | undefined {
        const image = config.image, array = Array.isArray(image);
        if (!(array ? image.some(isImageObject) : isImageObject(image))) return;
        if (array && image.length > 128) throw new ApiError(400, 'validation', 'Helper image arrays require at most 128 entries.');
        let encodedBytes = array ? 2 + Math.max(0, image.length - 1) : 0;
        // Capture every entry and validate the complete encoded budget before any
        // asynchronous read. Later caller edits cannot replace the inspected files.
        const entries = (array ? image : [image]).map((value: unknown) => {
            if (typeof value === 'string' && value) { encodedBytes += Buffer.byteLength(JSON.stringify(value)); return value; }
            let size: number, type: string;
            try { size = blobSize.call(value); type = blobType.call(value); }
            catch { throw new ApiError(400, 'validation', 'Helper image files must be genuine Blob/File values.'); }
            if (!Object.hasOwn(IMAGE_MIME_TYPES, type) || size < 1 || size > 4 * 1024 * 1024) throw new ApiError(400, 'validation', 'Helper image files require a supported raster MIME type and 1 byte through 4 MiB.');
            const prefix = `data:${type};base64,`;
            encodedBytes += prefix.length + 4 * Math.ceil(size / 3) + (array ? 2 : 0);
            return { value: value as Blob, size, prefix };
        });
        if (encodedBytes > 6 * 1024 * 1024) throw new ApiError(400, 'validation', 'Helper encoded images must fit within 6 MiB.');
        const normalized = { ...config };
        return (async () => {
            const images: string[] = [];
            for (const entry of entries) {
                if (typeof entry === 'string') { images.push(entry); continue; }
                const bytes = await awaitEffect(invocation, () => blobArrayBuffer.call(entry.value));
                if (bytes.byteLength !== entry.size) throw new ApiError(400, 'validation', 'Helper image bytes changed during encoding.');
                images.push(entry.prefix + Buffer.from(bytes).toString('base64'));
            }
            normalized.image = array ? images : images[0];
            return normalized;
        })();
    }
    function normalizeOrderedPromptImages(invocation: OwnedInvocation, config: Record<string, unknown>): Promise<Record<string, unknown>> | undefined {
        const prompts = config.ordered_prompts;
        if (!Array.isArray(prompts) || !prompts.some(prompt => prompt && typeof prompt === 'object' && !Array.isArray(prompt) && (prompt as Record<string, unknown>).content && Object.hasOwn(prompt, 'image') && isImageObject((prompt as Record<string, unknown>).image))) return;
        return (async () => {
            const normalizedPrompts = prompts.slice();
            for (let index = 0; index < prompts.length; index++) {
                const prompt = prompts[index];
                if (!prompt || typeof prompt !== 'object' || Array.isArray(prompt) || !(prompt as Record<string, unknown>).content || !Object.hasOwn(prompt, 'image')) continue;
                const pending = normalizeImages(invocation, { image: (prompt as Record<string, unknown>).image });
                if (!pending) continue;
                const normalized = await pending;
                normalizedPrompts[index] = { ...(prompt as Record<string, unknown>), image: normalized.image };
            }
            return { ...config, ordered_prompts: normalizedPrompts };
        })();
    }
    function normalizeOverrideImages(invocation: OwnedInvocation, config: Record<string, unknown>): Promise<Record<string, unknown>> | undefined {
        const overrides = config.overrides;
        if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return;
        const history = (overrides as Record<string, unknown>).chat_history;
        if (!history || typeof history !== 'object' || Array.isArray(history)) return;
        const prompts = (history as Record<string, unknown>).prompts;
        if (!Array.isArray(prompts) || !prompts.some(prompt => prompt && typeof prompt === 'object' && Object.hasOwn(prompt, 'image') && isImageObject((prompt as Record<string, unknown>).image))) return;
        return (async () => {
            const normalizedPrompts = prompts.slice();
            for (let index = 0; index < prompts.length; index++) {
                const prompt = prompts[index];
                if (!prompt || typeof prompt !== 'object' || !Object.hasOwn(prompt, 'image')) continue;
                const pending = normalizeImages(invocation, { image: (prompt as Record<string, unknown>).image });
                if (!pending) continue;
                const normalized = await pending;
                normalizedPrompts[index] = { ...(prompt as Record<string, unknown>), image: normalized.image };
            }
            return { ...config, overrides: { ...(overrides as Record<string, unknown>), chat_history: { ...(history as Record<string, unknown>), prompts: normalizedPrompts } } };
        })();
    }
    async function generate(value?: unknown, raw = false): Promise<NativeGenerateResult> {
        assertActive();
        let config = requireObject(value ?? {}, 'generation config');
        if (config.generation_id !== undefined && (typeof config.generation_id !== 'string' || config.generation_id.length > 200)) throw new ApiError(400, 'validation', 'generation_id must be a string of at most 200 characters.');
        const id = typeof config.generation_id === 'string' && config.generation_id ? config.generation_id : crypto.randomUUID();
        if (invocations.has(id)) throw new ApiError(409, 'conflict', `Generation '${id}' is already running.`);
        config.generation_id = id;
        const invocation: OwnedInvocation = { id, cancelled: false, cancellation: new AbortController() };
        invocations.set(id, invocation);
        let unsubscribe: (() => void) | undefined;
        let ownedRecord: GenerationRecord | undefined;
        let eventQueue = Promise.resolve();
        let eventError: unknown;
        let queuedCallbacks = 0;
        let queuedCharacters = 0;
        let helperStream: HelperStreamCallbacks | undefined;
        let sourceTools: Awaited<ReturnType<NonNullable<NativeGenerationOptions['sourceFunctionTools']>>>;
        try {
            await emit(invocation, 'js_generation_requested', [id, raw ? 'generateRaw' : 'generate', config]);
            const normalizedImages = normalizeImages(invocation, config);
            if (normalizedImages) { config = await normalizedImages; assertInvocation(invocation); }
            const normalizedOverrideImages = normalizeOverrideImages(invocation, config);
            if (normalizedOverrideImages) { config = await normalizedOverrideImages; assertInvocation(invocation); }
            const normalizedOrderedPromptImages = normalizeOrderedPromptImages(invocation, config);
            if (normalizedOrderedPromptImages) { config = await normalizedOrderedPromptImages; assertInvocation(invocation); }
            const original = host.session();
            const namedPreset = !raw && config.preset_name && config.preset_name !== 'in_use'
                ? options.withNamedPresetMacros
                    ? await options.withNamedPresetMacros(substitute => namedPresetPrompt(original, config, substitute))
                    : namedPresetPrompt(original, config, substituteMacros)
                : undefined;
            assertInvocation(invocation);
            const { overrides, providerOptions, maxChatHistory, rawPrompt: requestedRawPrompt, promptOverrides, helperImage, ...toolOptions } = generationOptions(config, raw, namedPreset?.sampling);
            let { clientTools, helperClientToolExecution, helperClientToolChoice, helperClientToolMetadata } = toolOptions;
            // Validate only images the source prompt assembly will consume.
            // Ignored images remain source-compatible no-ops, while consumed
            // images fail before macro preparation can publish their effects.
            await options.onConfigPrepared?.(config.should_silence !== true);
            assertInvocation(invocation);
            // Request listeners may mutate config, but later async lifecycle hooks
            // must not change the already converted call's input or result shape.
            const userInput = config.user_input ?? '';
            const shouldStream = config.should_stream === true;
            const shouldReturnReasoning = config.should_return_reasoning === true;
            const rawPrompt = namedPreset?.rawPrompt ?? requestedRawPrompt;
            const presetInjects = namedPreset?.injects ?? [];
            if (config.generation_id !== id) throw new ApiError(409, 'conflict', 'generation_id changed during request preparation.');
            const selection = { ...host.selection() };
            const targetId = selection.groupId ?? selection.characterId;
            if (!targetId || !selection.chatId) throw new ApiError(409, 'conflict', 'Select a native conversation before generating.');
            const proxyName = (config.custom_api as Record<string, unknown> | undefined)?.proxy_preset;
            if (typeof proxyName === 'string' && proxyName.trim()) {
                const connection = resolveProxyPreset(original, proxyName.trim());
                if (connection) Object.assign(providerOptions, connection);
                else host.diagnostic('Proxy preset not found; retaining the explicit per-call or saved connection.');
            }
            const session = await prepareProviderSession(sourceRequest, providerOptions);
            assertInvocation(invocation);
            if (!providerOptions.scriptTools?.length && !helperClientToolExecution && options.sourceFunctionTools && canUseSourceFunctionTools(session, 'normal', 0)) {
                sourceTools = await options.sourceFunctionTools(session);
                assertInvocation(invocation);
                if (sourceTools && !omitsRegisteredTools(session)) {
                    clientTools = validateClientTools(sourceTools.tools);
                    helperClientToolExecution = true;
                    helperClientToolChoice = 'auto';
                    helperClientToolMetadata = sourceTools.metadata;
                }
            }
            const effectiveSource = session.settings.oai_settings?.chat_completion_source;
            if (helperClientToolExecution && (session.settings.main_api !== 'openai' || !HELPER_TOOL_CALL_SOURCES.includes(effectiveSource))) unsupported('client_tool_execution requires a supported Helper Chat Completion source.');
            if (!HELPER_TOOL_CALL_SOURCES.includes(effectiveSource) && (providerOptions.scriptTools?.length || providerOptions.jsonSchema)) {
                host.diagnostic(`Tool Calling options ignored for unsupported source '${effectiveSource}'.`);
            }
            if (helperImage !== undefined && helperImageIsConsumed(helperImage, rawPrompt, session.settings.oai_settings ?? {}, providerOptions, session.settings.main_api)) {
                for (const image of Array.isArray(helperImage) ? helperImage : [helperImage]) readSourceImage(session, image);
            }
            if (rawPrompt?.ordered_prompts && helperImageInliningSupported(session.settings.oai_settings ?? {}, providerOptions, session.settings.main_api)) {
                for (const prompt of rawPrompt.ordered_prompts) {
                    if (typeof prompt === 'string' || !prompt.content || prompt.image === undefined) continue;
                    for (const image of Array.isArray(prompt.image) ? prompt.image : [prompt.image]) readSourceImage(session, image);
                }
            }
            const historyOverride = rawPrompt?.overrides?.chat_history ?? promptOverrides?.chat_history;
            const historySelected = rawPrompt === undefined || (rawPrompt.ordered_prompts ?? NATIVE_RAW_PROMPT_DEFAULT_ORDER).includes('chat_history');
            if (historySelected && historyOverride?.prompts?.length && sourceImageInliningSupported(session.settings.oai_settings ?? {}, [], session.settings.main_api ?? 'openai')) {
                for (const prompt of historyOverride.prompts) if (prompt.image !== undefined) {
                    for (const image of Array.isArray(prompt.image) ? prompt.image : [prompt.image]) readSourceImage(session, image);
                }
            }
            if (session.handle !== original.handle || session.directories.root !== original.directories.root || scopeKey(original, selection) !== scopeKey(host.session(), host.selection())) throw new ApiError(409, 'conflict', 'The authenticated generation account or conversation changed before admission.');
            const extensionPrompts: Record<string, NativeExtensionPrompt> = Object.create(null);
            if (config.injects !== undefined && !Array.isArray(config.injects)) throw new ApiError(400, 'validation', 'injects must be an array.');
            const requestedInjects = (config.injects ?? []) as unknown[];
            if (requestedInjects.length + presetInjects.length > 128) throw new ApiError(400, 'validation', 'injects and named-preset in-chat prompts must contain at most 128 prompts.');
            const injectionPrefix = `${NATIVE_REQUEST_INJECTION_PREFIX}${crypto.randomUUID()}`;
            for (const [index, entry] of [...requestedInjects, ...presetInjects].entries()) {
                const key = `${injectionPrefix}-${String(index).padStart(3, '0')}`;
                const injection = promptInput(entry, key);
                // Raw source assembly inserts custom injections after World Info, without
                // registering their positions, scan flags or filters as extension prompts.
                if (rawPrompt) {
                    injection.prompt.position = 1;
                    injection.prompt.scan = false;
                }
                const include = rawPrompt || await runPromptFilter(injection.filter, invocation.cancellation.signal);
                assertInvocation(invocation);
                if (include) extensionPrompts[key] = injection.prompt;
            }
            const input = { ...validateGenerationInput({ characterId: targetId, chatId: selection.chatId, type: 'normal', input: userInput, stream: shouldStream, overrides, maxChatHistory, rawPrompt, promptOverrides, extensionPrompts, nativeContext: host.nativeContext, ...(clientTools ? { tools: clientTools } : {}) }), ...(selection.groupId ? { groupId: selection.groupId } : {}), ...(helperClientToolExecution ? { helperClientToolExecution: true, helperClientToolChoice, ...(helperClientToolMetadata ? { helperClientToolMetadata } : {}) } : {}) };
            assertInvocation(invocation);
            if (scopeKey(original, selection) !== scopeKey(host.session(), host.selection())) throw new ApiError(409, 'conflict', 'The authenticated generation account or conversation changed before admission.');
            const helperEphemeralStoppingStrings = options.getEphemeralStoppingStrings?.();
            const clientRequestId = options.callerKey?.({ generationId: id, method: raw ? 'generateRaw' : 'generate' }) ?? `th-${crypto.randomUUID()}`;
            const created = createGeneration({ handle: session.handle, clientRequestId, characterId: input.characterId, chatId: input.chatId, type: input.type, targetKind: selection.groupId ? 'group' : 'character', directories: session.directories, requestIdentity: { ...input, ...(helperImage ? { helperImage } : {}), helperMethod: raw ? 'generateRaw' : 'generate', transient: true, generationId: id, ...(helperEphemeralStoppingStrings?.length ? { helperEphemeralStoppingStrings } : {}) } });
            invocation.record = created.record;
            // An externally scoped durable caller key is observation-only once
            // admitted; it can never attach another billable worker.
            if (created.existing) {
                options.onAdmission?.(created.record);
                throw new ApiError(409, 'conflict', 'The helper caller key is already admitted; inspect its journal rather than dispatching again.', { retryable: false, details: { requestId: created.record.requestId, clientRequestId, ...generationUrls(created.record.requestId) } });
            }
            ownedRecord = created.record;
            invocation.cancellationUnsubscribe = onGenerationCancellation(created.record, () => {
                invocation.cancelled = true;
                invocation.cancellation.abort();
                notifyStopped(invocation);
            });
            try { if (sourceTools && helperClientToolExecution) sourceTools.onAdmission(created.record); options.onAdmission?.(created.record); }
            catch (error) { cancelOwned(invocation); throw error; }
            assertInvocation(invocation);
            const assertWorldInfoActive = () => {
                assertInvocation(invocation);
                if (isTerminal(created.record.status)) throw outcomeError(invocation);
            };
            let worldInfoListeners: WorldInfoListeners | undefined;
            if (options.worldInfoListeners) {
                assertWorldInfoActive();
                worldInfoListeners = options.worldInfoListeners(created.record, assertWorldInfoActive);
                assertWorldInfoActive();
            }
            if (shouldStream) {
                const fps = session.settings.power_user?.streaming_fps;
                const requestedInterval = 1000 / Number(fps === undefined ? 30 : fps);
                const interval = Number.isFinite(requestedInterval) && requestedInterval > 0 ? requestedInterval : 1;
                let lastFrameAt = 0;
                let sampledText = '', sampledReasoning = '';
                let cleanupOutput: ((text: string, final: boolean) => Promise<string>) | undefined;
                const backlogError = () => new ApiError(413, 'validation', 'Native generation streaming callback backlog exceeded its bounded budget. Inspect the retained generation; no request was replayed.', { retryable: false, details: { requestId: created.record.requestId, clientRequestId: created.record.clientRequestId, ...generationUrls(created.record.requestId) } });
                const drain = async () => {
                    await eventQueue;
                    if (eventError) throw eventError;
                };
                const enqueueFrame = (text: string, reasoning: string, final: boolean) => {
                    if (invocation.cancelled) return;
                    const delta = text.slice(sampledText.length);
                    const reasoningDelta = reasoning.slice(sampledReasoning.length);
                    sampledText = text;
                    sampledReasoning = reasoning;
                    let characters = text.length + delta.length + reasoning.length + reasoningDelta.length + id.length * 4;
                    if (queuedCallbacks + 4 > MAX_NATIVE_STREAM_BACKLOG_CALLBACKS || queuedCharacters + characters > MAX_NATIVE_STREAM_BACKLOG_CHARACTERS) {
                        eventError ??= backlogError();
                        cancelOwned(invocation);
                        return;
                    }
                    queuedCallbacks += 4;
                    queuedCharacters += characters;
                    eventQueue = eventQueue.then(async () => {
                        try {
                            assertInvocation(invocation);
                            if (!cleanupOutput) throw new ApiError(500, 'internal', 'Helper streaming cleanup was not prepared.');
                            let incremental = await cleanupOutput(delta, final);
                            if (!final) incremental = balanceStreamIncrement(incremental);
                            const extra = Math.max(0, incremental.length - delta.length);
                            if (queuedCharacters + extra > MAX_NATIVE_STREAM_BACKLOG_CHARACTERS) throw backlogError();
                            queuedCharacters += extra;
                            characters += extra;
                            await emit(invocation, 'js_stream_token_received_fully', [text, id]);
                            await emit(invocation, 'js_stream_token_received_incrementally', [incremental, id]);
                            await emit(invocation, 'js_reasoning_token_received_fully', [reasoning, id]);
                            await emit(invocation, 'js_reasoning_token_received_incrementally', [reasoningDelta, id]);
                        } finally {
                            queuedCallbacks -= 4;
                            queuedCharacters -= characters;
                        }
                    }).catch(error => {
                        if (!invocation.cancelled) {
                            eventError ??= error;
                            cancelOwned(invocation);
                        }
                    });
                };
                unsubscribe = subscribeGenerationProgress(created.record, (text, reasoning) => {
                    const now = Date.now();
                    if (now - lastFrameAt < interval) return;
                    lastFrameAt = now;
                    enqueueFrame(text, reasoning, false);
                });
                helperStream = {
                    prepare(cleanup) { cleanupOutput = cleanup; lastFrameAt = Date.now(); },
                    drain,
                    async finish(text, reasoning) { enqueueFrame(text, reasoning, true); await drain(); },
                };
            }
            const detachedRequest = { user: sourceRequest.user, session: sourceRequest.session, ip: sourceRequest.ip, headers: sourceRequest.headers } as unknown as Request;
            const completionText = await runGeneration(detachedRequest, session, created.record, {
                ...input, transient: true, helperGroupPreset: !raw, helperImage, assertActive: () => assertInvocation(invocation), helperStream, withMacroEffects: options.withMacroEffects, helperEphemeralStoppingStrings, worldInfoListeners,
                onClientToolBatch: options.onClientToolBatch ? async batch => { assertInvocation(invocation); await options.onClientToolBatch!(batch); assertInvocation(invocation); } : undefined,
                sourceLifecycleStarted: true,
                readSourceIgnoredMessages: host.readIgnoredMessages && (() => host.readIgnoredMessages!()),
                emitSourceEvent: (event, args) => emit(invocation, event, args),
                onHelperInputPrepared: () => emit(invocation, 'GENERATION_AFTER_COMMANDS', ['normal', {}, false]),
                async onPrepared() {
                    try { await emit(invocation, 'js_generation_started', [id]); }
                    catch (error) { cancelOwned(invocation); throw error; }
                },
                async onSettingsReady(settings) {
                    try { await emit(invocation, 'chat_completion_settings_ready', [settings]); }
                    catch (error) { cancelOwned(invocation); throw error; }
                },
            });
            if (eventError) throw eventError;
            assertActive();
            if (created.record.status !== 'done') throw outcomeError(invocation);
            const content = created.record.text;
            const message = completionText ?? content;
            const reasoning = created.record.reasoning;
            await emit(invocation, 'js_generation_before_end', [{ message, ...(reasoning ? { reasoning } : {}) }, id]);
            await emit(invocation, 'js_generation_ended', [message, id, reasoning || undefined]);
            const toolCalls = helperClientToolExecution ? [] : (created.record.toolCalls ?? []).map((call: any) => ({ id: call.id, type: 'function' as const, function: { name: call.name, arguments: call.arguments }, ...(call.thought_signature ? { thought_signature: call.thought_signature } : {}) }));
            if (shouldReturnReasoning || toolCalls.length) return { content, ...(reasoning ? { reasoning } : {}), ...(created.record.reasoningSignature ? { reasoning_signature: created.record.reasoningSignature } : {}), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
            return content;
        } catch (error) {
            if (eventError) throw eventError;
            if (invocation.cancelled) throw outcomeError(invocation);
            if (invocation.record && (invocation.record.status === 'unknown' || invocation.record.status === 'cancelled')) throw outcomeError(invocation);
            throw error;
        } finally {
            // A rejected started/listener/admission callback must not leave an
            // accepted journal without a worker. Existing records are not ours.
            if (ownedRecord && !isTerminal(ownedRecord.status)) cancelOwned(invocation);
            unsubscribe?.();
            invocation.cancellationUnsubscribe?.();
            sourceTools?.dispose();
            if (invocations.get(id) === invocation) invocations.delete(id);
        }
    }
    function beforeCollect(collect: (signal: AbortSignal) => Promise<void | Record<string, NativeExtensionPrompt>>): () => void {
        assertActive();
        const scope = scopeKey(host.session(), host.selection());
        const cancellation = new AbortController();
        const collector: PromptCollector = { collect, assertActive, signal: cancellation.signal };
        const unregister = addPromptCollector(scope, collector);
        const remove = () => {
            cancellation.abort();
            unregister();
            ownedCollectors.delete(remove);
        };
        ownedCollectors.add(remove);
        return remove;
    }
    function promptView() {
        assertActive();
        if (view) return view;
        const scope = ownerScope!;
        const entries = () => {
            assertActive();
            if (view !== registry) throw new ApiError(409, 'conflict', 'The extension prompt conversation changed.');
            return promptScopes.get(scope);
        };
        const read = (key: string | symbol) => {
            const prompts = entries();
            const entry = typeof key === 'string' && prompts?.get(key);
            return entry ? { ...entry.prompt, filter: ownedPrompts.has(entry) ? entry.sourceFilter ?? null : null } : undefined;
        };
        const registry: Record<string, SourcePrompt> = new Proxy<Record<string, SourcePrompt>>(Object.create(null), {
            get: (_, key) => read(key),
            has: (_, key) => typeof key === 'string' && !!entries()?.has(key),
            ownKeys: () => [...(entries()?.keys() ?? [])],
            getOwnPropertyDescriptor: (_, key) => {
                const value = read(key);
                return value && { value, enumerable: true, configurable: true, writable: true };
            },
            set: (_, key, value) => {
                entries();
                if (typeof key !== 'string' || !value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid extension prompt.');
                const { value: text, position, depth, scan, role, filter = null } = value;
                if (filter !== null && typeof filter !== 'function') throw new TypeError('Extension prompt filter must be a function.');
                if (typeof text !== 'string' || typeof position !== 'number' || typeof depth !== 'number' || typeof scan !== 'boolean' || typeof role !== 'number') throw new TypeError('Invalid extension prompt fields.');
                entries();
                const prompt = { value: text, position, depth, scan, role } as NativeExtensionPrompt;
                installPrompts(scope, [{ id: key, prompt, filter }], false);
                return true;
            },
            deleteProperty: (_, key) => { entries(); if (typeof key === 'string') removePrompt(scope, key); return true; },
            defineProperty: () => false, setPrototypeOf: () => false, preventExtensions: () => false,
        });
        view = registry;
        return registry;
    }
    function registerPrompts(value: unknown, options?: unknown, hooks?: NativePromptRegistrationHooks): { uninject(): void } {
        assertActive();
        if (!Array.isArray(value) || value.length > 128) throw new ApiError(400, 'validation', 'injectPrompts expects at most 128 prompts.');
        const settings = requireObject(options ?? {}, 'injection options');
        if (Object.keys(settings).some(key => key !== 'once')) throw new ApiError(400, 'validation', 'Unknown injection options.');
        const once = booleanOption(settings, 'once');
        const scope = ownerScope!;
        const entries = value.map(item => {
            const source = requireObject(item, 'injection prompt');
            const id = promptId(source.id);
            return { id, ...promptInput(source, id) };
        });
        return installPrompts(scope, entries, once, hooks);
    }
    function installPrompts(scope: string, values: { id: string; prompt: NativeExtensionPrompt; filter?: SourcePrompt['filter'] }[], once: boolean, hooks?: NativePromptRegistrationHooks) {
        const combined: Record<string, NativeExtensionPrompt> = Object.create(null);
        for (const [id, entry] of promptScopes.get(scope) ?? []) combined[id] = entry.prompt;
        for (const { id, prompt } of values) combined[id] = prompt;
        validateExtensionPromptInput(combined);
        if (!values.length) return { uninject: assertActive };
        const entries = values.map(({ id, prompt, filter: sourceFilter }) => {
            const cancellation = new AbortController();
            const filter = hooks?.filters?.get(id) ?? (sourceFilter ? async () => !!(await sourceFilter.call({ ...prompt, filter: sourceFilter })) : undefined);
            const entry: OwnedPrompt = { prompt, filter, sourceFilter: hooks ? undefined : sourceFilter ?? null, once, signal: cancellation.signal, assertActive, release() {
                if (cancellation.signal.aborted) return;
                cancellation.abort();
                ownedPrompts.delete(entry);
                hooks?.onRelease?.(id);
            } };
            return { id, entry };
        });
        const prompts = promptScopes.get(scope) ?? new Map<string, OwnedPrompt>();
        promptScopes.set(scope, prompts);
        for (const { id, entry } of entries) {
            prompts.get(id)?.release();
            prompts.set(id, entry);
            ownedPrompts.set(entry, { scope, id });
        }
        return { uninject() { assertActive(); for (const { id, entry } of entries) removePrompt(scope, id, entry); } };
    }
    function uninjectPrompts(value: unknown): void {
        assertActive();
        if (!Array.isArray(value) || value.length > 128) throw new ApiError(400, 'validation', 'uninjectPrompts expects at most 128 prompt IDs.');
        const ids = value.map(id => {
            if (typeof id !== 'string' || !id || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) {
                throw new ApiError(400, 'validation', 'uninjectPrompts IDs must be nonempty strings of at most 128 characters without control characters.');
            }
            return id;
        });
        const scope = scopeKey(host.session(), host.selection());
        for (const id of ids) removePrompt(scope, id);
    }
    const api: NativeGenerationApi = {
        generate,
        async generateRaw(value) {
            return generate(value, true);
        },
        stopGenerationById(value) {
            assertActive();
            if (typeof value !== 'string') throw new ApiError(400, 'validation', 'Generation ID must be a string.');
            const invocation = invocations.get(value);
            const stopped = invocation ? cancelOwned(invocation) : false;
            return stopped;
        },
        stopAllGeneration() {
            assertActive();
            for (const id of invocations.keys()) api.stopGenerationById(id);
            return true;
        },
        injectPrompts: (value, options) => registerPrompts(value, options),
        uninjectPrompts,
        async getModelList(value) {
            assertActive();
            const config = requireObject(value === undefined ? {} : value, 'getModelList options');
            const fields = Object.keys(config);
            if (fields.some(key => key !== 'apiurl' && key !== 'key')) unsupported('getModelList accepts only apiurl and key.');
            modelQueries++;
            try {
                const result = await listCustomModels(host.session(), fields.length ? config as { apiurl: string; key?: string } : undefined);
                assertActive();
                return [...new Set<string>(result.models.map((model: { id: string }) => model.id))].sort();
            } finally { modelQueries--; }
        },
        getProxyPresetNames() {
            assertActive();
            return readProxyPresetNames(host.session());
        },
    };
    function releaseConversation() {
        // Runtime calls this only at the synchronous, idle selection commit.
        if (!disposed && (invocations.size || modelQueries)) throw new ApiError(409, 'conflict', 'Generation is still active.');
        for (const remove of ownedCollectors) remove();
        for (const [entry, { scope, id }] of ownedPrompts) removePrompt(scope, id, entry);
        ownedPrompts.clear();
        view = undefined;
        ownerScope = undefined;
    }
    function dispose(): void {
        if (disposed) return;
        disposed = true;
        for (const invocation of invocations.values()) cancelOwned(invocation);
        releaseConversation();
    }
    return {
        api, registerPrompts, beforeCollect, dispose,
        get extensionPrompts() { return promptView(); },
        get busy() { return invocations.size > 0 || modelQueries > 0; },
        releaseConversation,
    };
}
