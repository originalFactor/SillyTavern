import fs from 'node:fs';
import path from 'node:path';
import fetch, { Headers } from 'node-fetch';
import { setTimeout as delay } from 'node:timers/promises';
import type { Request } from 'express';
import { z } from 'zod';
import type { ProviderCallOptions } from './provider.js';
import { createSession } from './session.js';
import type { HeadlessSession } from './session.js';
import { ApiError } from './contract.js';
import { appendToken, markProviderDispatched, persistGeneration, publishGenerationProgress, setUsage, shouldStopGeneration } from './generation-store.js';
import type { GenerationRecord } from './generation-store.js';
import { publicConfiguration, redactProviderText } from './redaction.js';
import { getConfigValue } from '../util.js';
import { FEATHERLESS_HEADERS, FEATHERLESS_KEYS, INFERMATICAI_KEYS, OLLAMA_KEYS, OPENAI_KEYS, OPENROUTER_HEADERS, OPENROUTER_KEYS, TOGETHERAI_KEYS, VLLM_KEYS } from '../constants.js';
import { buildTextProviderRequest, textProviderModel } from './provider-text-settings.js';
import { novelWireBody } from './provider-text-novel.js';
import { sourceTextTokenizer } from './source-text-tokenizer.js';
import { encodeSourceText } from './tokenizer-runtime.js';
import { readObservedNovelTier } from './provider-status.js';
export { textProviderModel } from './provider-text-settings.js';

type PublicObject = Record<string, unknown>;
type TextConnection = {
    main: string; api: string; base: string; headers: Record<string, string>; secrets: string[];
    options: ProviderCallOptions; settings: HeadlessSession['settings'];
};
const connections = new WeakMap<object, TextConnection>();
const supported = ['kobold', 'koboldhorde', 'novel', 'textgenerationwebui'];
const textTypes = ['ooba', 'mancer', 'vllm', 'aphrodite', 'tabby', 'koboldcpp', 'togetherai', 'llamacpp', 'ollama', 'infermaticai', 'dreamgen', 'openrouter', 'featherless', 'huggingface', 'generic'];
const fixedBases: Record<string, string> = { mancer: 'https://neuro.mancer.tech', togetherai: 'https://api.together.xyz', infermaticai: 'https://api.totalgpt.ai', dreamgen: 'https://dreamgen.com', openrouter: 'https://openrouter.ai/api', featherless: 'https://api.featherless.ai/v1' };
const objectSchema = z.record(z.string(), z.unknown());
const secretSchema = z.record(z.string(), z.array(z.object({ active: z.boolean().optional(), value: z.string() }).passthrough()));
const packetSchema = z.object({
    token: z.string().optional(), content: z.string().optional(), response: z.string().optional(), output: z.string().optional(),
    finish_reason: z.string().nullable().optional(), stop: z.boolean().optional(), done: z.boolean().optional(), error: z.unknown().optional(),
    choices: z.array(z.object({ index: z.number().int().nonnegative().optional(), text: z.string().optional(), message: z.object({ content: z.string().optional() }).passthrough().optional(), delta: z.object({ content: z.string().optional() }).passthrough().optional(), finish_reason: z.string().nullable().optional() }).passthrough()).max(128).optional(),
    results: z.array(z.object({ text: z.string() }).passthrough()).max(128).optional(),
    usage: objectSchema.optional(), prompt_eval_count: z.number().int().nonnegative().optional(), eval_count: z.number().int().nonnegative().optional(),
    timings: z.object({ prompt_n: z.number().int().nonnegative().optional(), predicted_n: z.number().int().nonnegative().optional() }).passthrough().optional(),
}).passthrough();
const unknownOutcome = (message: string) => new ApiError(502, 'unknown', `${message}; the generation outcome is unknown. Do not replay automatically.`);

function baseUrl(value: unknown): string {
    if (typeof value !== 'string' || !value.trim()) throw new ApiError(422, 'validation', 'Save a text backend server URL before generating.');
    let url: URL;
    try { url = new URL(value.trim()); } catch { throw new ApiError(422, 'validation', 'Text backend server must be an absolute HTTP(S) URL.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new ApiError(422, 'validation', 'Text backend server must use HTTP(S) without credentials, query, or fragment.');
    return url.toString().replace(/\/+$/, '');
}
function protect(value: unknown, secrets: string[]): unknown {
    if (typeof value === 'string') return redactProviderText(value, secrets);
    if (Array.isArray(value)) return value.map(item => protect(item, secrets));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !/url|server|header|proxy/i.test(key)).map(([key, item]) => [redactProviderText(key, secrets), protect(publicConfiguration({ [key]: item })[key], secrets)]));
    return value;
}
function admitted(session: object): TextConnection {
    const connection = connections.get(session);
    if (!connection) throw new ApiError(409, 'conflict', 'No admitted saved text provider connection.');
    return connection;
}

function captureTextConnection(session: HeadlessSession): TextConnection {
    const settings = structuredClone(session.settings);
    const main = String(settings.main_api);
    if (!supported.includes(main)) throw new ApiError(422, 'unsupported', 'Only saved text backend main_api connections are supported.');
    const api = main === 'textgenerationwebui' ? String(settings.textgenerationwebui_settings?.type ?? 'ooba') : main;
    if (main === 'textgenerationwebui' && !textTypes.includes(api)) throw new ApiError(422, 'unsupported', 'Unsupported saved Text Completion API type.');
    const vaultPath = path.join(session.directories.root, 'secrets.json');
    let key = '';
    if (fs.existsSync(vaultPath)) {
        const parsed = secretSchema.safeParse(JSON.parse(fs.readFileSync(vaultPath, 'utf8')));
        if (!parsed.success) throw new ApiError(422, 'storage', 'Saved provider vault is invalid.');
        const secretName = `api_key_${main === 'koboldhorde' ? 'horde' : main === 'novel' ? 'novel' : api}`;
        key = parsed.data[secretName]?.find(entry => entry.active)?.value ?? '';
    }
    let base = main === 'koboldhorde' ? 'https://aihorde.net/api/v2' : main === 'novel' ? /kayra|erato/.test(textProviderModel(settings)) ? 'https://text.novelai.net' : 'https://api.novelai.net'
        : main === 'kobold' ? baseUrl(settings.kai_settings?.api_server ?? settings.api_server)
            : baseUrl(fixedBases[api] ?? settings.textgenerationwebui_settings?.server_urls?.[api] ?? settings.api_server_textgenerationwebui);
    if (main === 'textgenerationwebui') base = base.replace(/\/v1$/i, '');
    if (main === 'novel' && !key) throw new ApiError(409, 'conflict', 'Save a NovelAI access token before generating.');
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (main === 'koboldhorde') { headers.apikey = key || '0000000000'; headers['Client-Agent'] = 'SillyTavern:Native: https://sillytavern.app'; }
    else if (key) {
        headers.Authorization = `Bearer ${key}`;
        if (api === 'mancer' || api === 'aphrodite') headers['X-API-KEY'] = key;
        if (api === 'tabby') headers['x-api-key'] = key;
    }
    if (api === 'openrouter') Object.assign(headers, OPENROUTER_HEADERS);
    if (api === 'featherless') Object.assign(headers, FEATHERLESS_HEADERS);
    const overrides = getConfigValue('requestOverrides', []) as Array<{ hosts?: string[]; headers?: Record<string, string> }>;
    const configuredHeaders = main === 'novel' || main === 'koboldhorde' ? {} : overrides.find(item => item.hosts?.includes(new URL(base).host))?.headers ?? {};
    Object.assign(headers, configuredHeaders);
    try { new Headers(headers); } catch { throw new ApiError(422, 'validation', 'Saved text provider headers are invalid.'); }
    const secrets = [key, base, new URL(base).host, ...Object.values(configuredHeaders), ...Object.entries(headers).filter(([name]) => /authorization|key|secret|token|password/i.test(name)).map(([, value]) => value)].filter(Boolean);
    return { main, api, base, headers, secrets, options: {}, settings };
}

/** Private host observation only. Never send this object to a worker or journal. */
export function captureTextStatusConnection(session: HeadlessSession): { identity: unknown[]; url: string; headers: Record<string, string>; secrets: string[] } {
    const connection = connections.get(session) ?? captureTextConnection(session);
    const { main, api, base, headers, secrets, settings } = connection;
    const suffix = api === 'dreamgen' ? '/api/openai/v1/models' : api === 'mancer' ? '/oai/v1/models' : api === 'tabby' ? '/v1/model/list' : api === 'togetherai' ? '/api/models?&info' : api === 'ollama' ? '/api/tags' : api === 'huggingface' ? '/info' : api === 'llamacpp' ? '/props' : '/v1/models';
    const url = main === 'novel' ? 'https://image.novelai.net/user/subscription' : base + (main === 'kobold' ? '/v1/model' : main === 'koboldhorde' ? '/status/models?type=text' : suffix);
    return { identity: [main, api, base, headers, textProviderModel(settings), secrets], url, headers: { ...headers }, secrets: [...secrets, url, new URL(url).host] };
}

async function textTokenSettings(body: PublicObject, connection: TextConnection, stopped: () => boolean, signal: AbortSignal): Promise<void> {
    const settings = connection.settings.textgenerationwebui_settings ?? {};
    const encode = async (text: string): Promise<number[]> => {
        const family = sourceTextTokenizer(connection.settings);
        const result = family === 'api' ? (await remoteTextEncoding(connection, text, signal)).ids : (await encodeSourceText(family, text, true)).ids;
        if (stopped()) throw new ApiError(409, 'conflict', 'Text token conversion was cancelled.');
        if (!result) throw new ApiError(502, 'provider', 'Source tokenizer omitted token IDs needed for sampling.');
        return result;
    };
    const bans: number[] = [];
    const strings: string[] = [];
    if (settings.send_banned_tokens) for (const text of new Set<string>(`${settings.banned_tokens ?? ''}\n${settings.global_banned_tokens ?? ''}`.split('\n').filter(Boolean))) {
        if (text.startsWith('[') && text.endsWith(']')) bans.push(...z.array(z.number().int().nonnegative()).parse(JSON.parse(text)));
        else if (text.startsWith('"') && text.endsWith('"')) strings.push(text.slice(1, -1));
        else bans.push(...await encode(text));
    }
    if (bans.length || strings.length) {
        body.custom_token_bans ??= ['aphrodite', 'mancer'].includes(connection.api) ? [...new Set(bans)] : [...new Set(bans)].join(',');
        body.banned_strings ??= strings;
    }
    if (Array.isArray(settings.logit_bias) && settings.logit_bias.length && body.logit_bias === undefined) {
        const entries = z.array(z.object({ text: z.string(), value: z.number().finite() })).max(1024).parse(settings.logit_bias);
        const bias: Record<string, number> = {};
        for (const entry of entries) {
            const text = entry.text.trim(); if (!text) continue;
            const ids = text.startsWith('[') && text.endsWith(']') ? z.array(z.number().int().nonnegative()).parse(JSON.parse(text)) : await encode(text.startsWith('{') && text.endsWith('}') ? text.slice(1, -1) : ' ' + text);
            if (stopped()) throw new ApiError(409, 'conflict', 'Text token conversion was cancelled.');
            for (const id of ids) bias[String(id)] = entry.value;
        }
        body.logit_bias = bias;
    }
    if (['llamacpp', 'ollama'].includes(connection.api)) {
        const entries: Array<[number, number | false]> = body.logit_bias && !Array.isArray(body.logit_bias) ? Object.entries(z.record(z.string(), z.number().finite()).parse(body.logit_bias)).map(([key, value]) => [Number(key), value]) : [];
        entries.push(...bans.map((id): [number, false] => [id, false]));
        if (entries.length) body.logit_bias = entries;
    }
}

/** Capture settings, active vault credential and configured headers before any await. */
export async function prepareTextProviderSession(request: Request, options: ProviderCallOptions = {}): Promise<HeadlessSession> {
    const custom = structuredClone(options);
    for (const field of ['source', 'apiurl', 'key', 'custom_include_body', 'custom_exclude_body', 'custom_include_headers', 'scriptTools', 'scriptToolChoice'] as const) {
        if (custom[field] !== undefined) throw new ApiError(422, 'unsupported', 'Text generation uses only the saved connection and does not support per-call connections, tools, or custom headers.');
    }
    for (const field of ['stream', 'retainChoices', 'useActiveReplyCount'] as const) if (custom[field] !== undefined && typeof custom[field] !== 'boolean') throw new ApiError(422, 'validation', 'Text provider boolean options are invalid.');
    if (custom.retainResponse !== undefined && custom.retainResponse !== true && custom.retainResponse !== false && custom.retainResponse !== 'one-shot') throw new ApiError(422, 'validation', 'retainResponse must be boolean or one-shot.');
    const session = createSession(request);
    const { main, api, base, headers, secrets, settings } = captureTextConnection(session);
    // Only the explicit status observation can establish this transient entitlement.
    delete settings._novelTier;
    if (main === 'novel') {
        const tier = readObservedNovelTier(session);
        if (typeof tier === 'number' && Number.isFinite(tier)) settings._novelTier = tier;
    }
    if (custom.jsonSchema && !(main === 'textgenerationwebui' && ['tabby', 'llamacpp', 'aphrodite'].includes(api))) throw new ApiError(422, 'unsupported', 'The saved text backend does not support a per-call JSON schema.');
    if (main === 'koboldhorde' && custom.stream === true) throw new ApiError(422, 'unsupported', 'Horde text generation does not support streaming.');
    if (main === 'koboldhorde' && settings.kai_settings?.preset_settings === 'gui') throw new ApiError(422, 'unsupported', 'Horde does not support the GUI Settings preset.');
    if (custom.useActiveReplyCount) {
        const count = main === 'textgenerationwebui' ? settings.textgenerationwebui_settings?.n ?? 1 : 1;
        if (!Number.isSafeInteger(count) || count < 1 || count > 128) throw new ApiError(422, 'validation', 'Active text reply count must be between 1 and 128.');
        if (count > 1 && !['vllm', 'infermaticai', 'aphrodite', 'mancer', 'tabby', 'llamacpp'].includes(api)) throw new ApiError(422, 'unsupported', 'The saved text backend does not support multiple replies.');
    }
    // Strip connections even from inactive saved backends before exposing the session.
    session.settings = protect(settings, secrets) as HeadlessSession['settings'];
    session.extensionSettings = session.settings.extension_settings ?? {};
    const connection = { main, api, base, headers, secrets, options: custom, settings: structuredClone(session.settings) };
    connections.set(session, connection);
    if (main === 'koboldhorde') {
        const horde = connection.settings.horde_settings ?? {};
        if (!Array.isArray(horde.models) || !horde.models.length) throw new ApiError(422, 'validation', 'Select at least one saved Horde text model.');
        if (horde.auto_adjust_response_length !== false || horde.auto_adjust_context_length === true) {
            const signal = AbortSignal.timeout(10_000);
            const observe = async (suffix: string) => {
                try {
                    const response = await fetch(base + suffix, { headers, signal, redirect: 'manual', size: 2_097_152 });
                    if (!response.ok) throw new ApiError(502, 'provider', `Horde capacity returned HTTP ${response.status}.`, { retryable: false });
                    return await response.json();
                } catch (error: unknown) { if (error instanceof ApiError) throw error; throw new ApiError(502, 'provider', 'Horde capacity observation failed.', { retryable: false }); }
            };
            const models = z.array(z.object({ name: z.string(), cluster: z.string().optional() })).parse(await observe('/status/models?type=text'));
            const workers = z.array(z.object({ models: z.array(z.string()), cluster: z.string().optional(), trusted: z.boolean(), max_length: z.number().int().positive(), max_context_length: z.number().int().positive() })).parse(await observe('/workers?type=text'));
            for (const worker of workers) if ((!horde.trusted_workers_only || worker.trusted) && models.some(model => horde.models.includes(model.name) && model.cluster === worker.cluster && worker.models.includes(model.name))) {
                if (horde.auto_adjust_response_length !== false) connection.settings.amount_gen = Math.min(Number(connection.settings.amount_gen ?? 80), worker.max_length);
                if (horde.auto_adjust_context_length === true) connection.settings.max_context = Math.min(Number(connection.settings.max_context ?? 2048), worker.max_context_length);
            }
            session.settings.amount_gen = connection.settings.amount_gen;
            session.settings.max_context = connection.settings.max_context;
        }
    }
    return session;
}
export function hasTextProviderSession(session: object): boolean { return connections.has(session); }

export function textProviderRequest(session: HeadlessSession, prompt: string, overrides: PublicObject = {}, type = 'normal'): PublicObject {
    const connection = connections.get(session);
    if (!connection) return buildTextProviderRequest(publicConfiguration(session.settings), prompt, overrides, type);
    const body = buildTextProviderRequest(connection.settings, prompt, { ...connection.options.parameters, ...overrides }, type);
    if (connection.options.stream !== undefined) body.stream = connection.options.stream;
    if (connection.main === 'koboldhorde' && body.stream === true) throw new ApiError(422, 'unsupported', 'Horde does not support streaming.');
    if (connection.main === 'novel' && typeof body.model === 'string' && /kayra|erato/.test(body.model) !== /kayra|erato/.test(textProviderModel(connection.settings))) throw new ApiError(422, 'unsupported', 'A model override cannot change the admitted NovelAI host.');
    if (connection.options.retainResponse === true && body.stream === true) throw new ApiError(422, 'unsupported', 'Retaining a raw response requires a non-streaming text call.');
    if (connection.options.useActiveReplyCount && type !== 'continue' && type !== 'impersonate' && type !== 'quiet') body.n = connection.settings.textgenerationwebui_settings?.n ?? 1;
    if (connection.options.jsonSchema) {
        body[connection.api === 'aphrodite' ? 'guided_json' : 'json_schema'] = connection.options.jsonSchema.value;
        if (connection.api !== 'tabby') { delete body.grammar; delete body.grammar_string; delete body.guided_grammar; }
    }
    const content = { ...(typeof body.prompt === 'string' ? { prompt: body.prompt } : {}), ...(typeof body.input === 'string' ? { input: body.input } : {}) };
    const publicBody = { ...body }; delete publicBody.prompt; delete publicBody.input;
    return { ...protect(publicBody, connection.secrets) as PublicObject, ...content };
}

function wireBody(body: PublicObject, connection: TextConnection): PublicObject {
    const clean = { ...body };
    delete clean.main_api; delete clean.api_type; delete clean.stream;
    if (connection.main === 'novel') return novelWireBody(clean);
    if (connection.main === 'koboldhorde') {
        const prompt = clean.prompt; delete clean.prompt;
        return { prompt, params: { ...clean, n: 1, frmtadsnsp: false, frmtrmblln: false, frmtrmspch: false, frmttriminc: false }, models: connection.settings.horde_settings?.models ?? [], trusted_workers: connection.settings.horde_settings?.trusted_workers_only === true };
    }
    if (connection.main === 'kobold') return clean;
    clean.stream = body.stream === true;
    if (connection.api === 'ollama') return { model: clean.model, prompt: clean.prompt, stream: clean.stream, keep_alive: getConfigValue('ollama.keepAlive', -1, 'number'), raw: true, options: pick(clean, OLLAMA_KEYS) };
    const allow = connection.api === 'generic' ? OPENAI_KEYS : connection.api === 'togetherai' ? TOGETHERAI_KEYS : connection.api === 'infermaticai' ? INFERMATICAI_KEYS : connection.api === 'featherless' ? FEATHERLESS_KEYS : connection.api === 'vllm' ? VLLM_KEYS : connection.api === 'openrouter' ? OPENROUTER_KEYS : null;
    if (allow) return pick(clean, allow);
    return clean;
}
function pick(body: PublicObject, keys: readonly string[]): PublicObject { return Object.fromEntries(Object.entries(body).filter(([key]) => keys.includes(key))); }
function endpoint(connection: TextConnection, stream: boolean): string {
    if (connection.main === 'novel') return `${connection.base}/ai/generate${stream ? '-stream' : ''}`;
    if (connection.main === 'kobold') return `${connection.base}/${stream ? 'extra/generate/stream' : 'v1/generate'}`;
    if (connection.main === 'koboldhorde') return `${connection.base}/generate/text/async`;
    return connection.base + (connection.api === 'llamacpp' ? '/completion' : connection.api === 'ollama' ? '/api/generate' : connection.api === 'mancer' ? '/oai/v1/completions' : connection.api === 'dreamgen' ? '/api/openai/v1/completions' : connection.api === 'openrouter' ? '/v1/chat/completions' : '/v1/completions');
}

/** A bounded, redacting source decoder. EOF is never a provider completion marker. */
class TextWire {
    text = ''; usage: Record<string, number> | null = null; completed = false;
    private pending = ''; private outputBytes = 0;
    private choices = new Map<number, string>(); private finished = new Set<number>();
    private withheld = new Map<number, string>();
    constructor(private readonly record: GenerationRecord, private readonly connection: TextConnection, private readonly count: number) {}
    private append(index: number, value: string, final = false) {
        const raw = (this.withheld.get(index) ?? '') + value;
        // Retain any suffix that could be the prefix of a private value, including
        // HTTP Authorization. Secrets split across network packets never escape.
        let keep = 0;
        if (!final) for (const secret of [...this.connection.secrets, 'Bearer ']) for (let size = Math.min(raw.length, secret.length); size > keep; size--) if (raw.endsWith(secret.slice(0, size))) { keep = size; break; }
        const visible = raw.slice(0, raw.length - keep);
        this.withheld.set(index, keep ? raw.slice(-keep) : '');
        const safe = redactProviderText(visible, this.connection.secrets);
        this.outputBytes += Buffer.byteLength(safe);
        if (this.outputBytes > 8_388_608) throw unknownOutcome('Text output exceeded its size limit');
        this.choices.set(index, (this.choices.get(index) ?? '') + safe);
        if (index === 0) { this.text += safe; appendToken(this.record, safe); }
        else if (this.connection.options.retainChoices) {
            const snapshot = this.record.snapshot ??= {};
            const observed: { index: number; text: string; reasoning: string; finishReason: string | null }[] = snapshot.sourceOrdinaryChoices ??= [];
            let choice = observed.find(item => item.index === index);
            if (!choice) {
                choice = { index, text: '', reasoning: '', finishReason: null };
                const position = observed.findIndex(item => item.index > index);
                observed.splice(position < 0 ? observed.length : position, 0, choice);
            }
            choice.text = this.choices.get(index)!;
            this.record.dirty = true;
        }
    }
    packet(value: unknown, oneShot = false) {
        const parsed = packetSchema.safeParse(value);
        if (!parsed.success || parsed.data.error !== undefined) throw unknownOutcome('Text provider returned an invalid response');
        const packet = parsed.data;
        if (this.completed) {
            if (packet.usage && (!packet.choices || packet.choices.length === 0)) { setUsage(this.record, packet.usage); this.usage = this.record.usage ?? null; return; }
            throw unknownOutcome('Text provider sent data after its terminal marker');
        }
        if (packet.usage) { setUsage(this.record, packet.usage); this.usage = this.record.usage ?? null; }
        if (packet.prompt_eval_count !== undefined || packet.eval_count !== undefined || packet.timings) {
            setUsage(this.record, { prompt_tokens: packet.prompt_eval_count ?? packet.timings?.prompt_n, completion_tokens: packet.eval_count ?? packet.timings?.predicted_n });
            this.usage = this.record.usage ?? null;
        }
        let valid = false;
        const { main, api } = this.connection;
        if (main === 'novel' && (oneShot ? typeof packet.output !== 'string' : typeof packet.token !== 'string') || main === 'kobold' && oneShot && !packet.results?.length || main === 'textgenerationwebui' && api === 'ollama' && typeof packet.response !== 'string' || main === 'textgenerationwebui' && api === 'llamacpp' && typeof packet.content !== 'string' || main === 'textgenerationwebui' && !['ollama', 'llamacpp'].includes(api) && !packet.choices && !packet.usage) throw unknownOutcome('Text provider returned the wrong source response envelope');
        if (packet.choices) {
            for (const [position, choice] of packet.choices.entries()) {
                const index = choice.index ?? position;
                if (index >= this.count || this.finished.has(index)) throw unknownOutcome('Text provider returned an invalid choice index or a completed choice');
                const text = choice.text ?? choice.delta?.content ?? choice.message?.content;
                if (text !== undefined) { valid = true; this.append(index, text); }
                if (choice.finish_reason !== undefined && choice.finish_reason !== null) { valid = true; this.append(index, '', true); this.finished.add(index); }
            }
            if (oneShot) for (let index = 0; index < this.count; index++) { if (!this.choices.has(index)) throw unknownOutcome('Text provider omitted a requested choice'); this.append(index, '', true); this.finished.add(index); }
            if (this.finished.size === this.count) this.completed = true;
        } else {
            const text = packet.token ?? packet.content ?? packet.response ?? packet.output ?? packet.results?.[0]?.text;
            if (text !== undefined) { valid = true; this.append(0, text); }
            if (oneShot && text === undefined) throw unknownOutcome('Text provider returned no completion text');
            const terminal = main === 'kobold' ? typeof packet.finish_reason === 'string' : main === 'textgenerationwebui' && (api === 'ollama' ? packet.done === true : api === 'llamacpp' ? packet.stop === true : false);
            if (oneShot || terminal) { valid = true; this.append(0, '', true); this.completed = true; }
        }
        if (oneShot && !valid) throw unknownOutcome('Text provider returned no completion text');
        if (!oneShot) publishGenerationProgress(this.record);
    }
    push(chunk: string, final = false) {
        this.pending += chunk;
        if (Buffer.byteLength(this.pending) > 1_048_576) throw unknownOutcome('Text provider stream frame exceeded its size limit');
        if (this.connection.api === 'ollama') {
            let end: number;
            while ((end = this.pending.indexOf('\n')) >= 0) { const line = this.pending.slice(0, end).trim(); this.pending = this.pending.slice(end + 1); if (shouldStopGeneration(this.record)) return; if (line) this.packet(this.json(line)); }
            if (final && this.pending.trim()) { this.packet(this.json(this.pending.trim())); this.pending = ''; }
            return;
        }
        let match: RegExpExecArray | null;
        while ((match = /\r?\n\r?\n/.exec(this.pending))) {
            const frame = this.pending.slice(0, match.index); this.pending = this.pending.slice(match.index + match[0].length);
            const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
            if (!data) continue;
            if (shouldStopGeneration(this.record)) return;
            if (data === '[DONE]') {
                if (this.connection.main !== 'textgenerationwebui' || ['llamacpp', 'ollama'].includes(this.connection.api)) throw unknownOutcome('Text provider sent an unsupported completion sentinel');
                if (!this.completed) {
                    for (let index = 0; index < this.count; index++) { if (!this.choices.has(index)) throw unknownOutcome('Text stream omitted a requested choice'); this.append(index, '', true); }
                    this.completed = true;
                    publishGenerationProgress(this.record);
                }
            } else this.packet(this.json(data));
        }
        if (final && this.pending.trim()) throw unknownOutcome('Text provider stream ended in a partial event');
    }
    private json(text: string): unknown { try { return JSON.parse(text); } catch { throw unknownOutcome('Text provider stream contains invalid JSON'); } }
    flushPartial() { for (const [index, text] of this.withheld) if (text) { this.withheld.set(index, ''); this.append(index, '[redacted]', true); } }
    additionalTexts(): string[] | undefined { return this.count > 1 && this.connection.options.retainChoices ? Array.from({ length: this.count - 1 }, (_, index) => this.choices.get(index + 1) ?? '') : undefined; }
}

async function novelTokens(body: PublicObject, connection: TextConnection, stopped: () => boolean): Promise<void> {
    const s = connection.settings.nai_settings ?? {};
    const model = String(body.model);
    const tokenizer = model.includes('erato') ? 'llama3' : model.includes('kayra') ? 'nerdstash_v2' : model.includes('clio') ? 'nerdstash' : '';
    if (!tokenizer) return;
    const encode = async (text: string) => { const result = await encodeSourceText(tokenizer, text, true); if (stopped()) throw new ApiError(409, 'conflict', 'Generation was cancelled before text dispatch.'); return result.ids; };
    if (Array.isArray(body.stop) && body.stop.every(item => typeof item === 'string')) {
        const stops = [...body.stop];
        if (model.includes('erato')) for (const stop of body.stop) if (stop.startsWith('\n')) for (const prefix of ['.', '!', '?', '*', '"', '_', '...', '."', '?"', '!"', '.*', ')']) stops.push(prefix + stop);
        body.stop_sequences = [];
        for (const text of stops.slice(0, 1024)) (body.stop_sequences as number[][]).push(await encode(text));
        delete body.stop;
    }
    const bans: number[][] = [];
    for (const text of String(s.banned_tokens ?? '').split('\n').map(line => line.trim()).filter(Boolean)) {
        if (text.startsWith('[') && text.endsWith(']')) {
            let ids: unknown; try { ids = JSON.parse(text); } catch { throw new ApiError(422, 'validation', 'Saved NovelAI token ban contains invalid IDs.'); }
            if (!Array.isArray(ids) || !ids.every(Number.isInteger)) throw new ApiError(422, 'validation', 'Saved NovelAI token ban contains invalid IDs.');
            bans.push(ids);
        } else if (text.startsWith('{') && text.endsWith('}')) bans.push(await encode(text.slice(1, -1)));
        else for (const variant of [text, ' ' + text, text[0].toUpperCase() + text.slice(1), ' ' + text[0].toUpperCase() + text.slice(1), text[0].toLowerCase() + text.slice(1), ' ' + text[0].toLowerCase() + text.slice(1), text.toUpperCase(), ' ' + text.toUpperCase()]) bans.push(await encode(variant));
    }
    if (bans.length) body.bad_words_ids = bans;
    if (Array.isArray(s.logit_bias) && s.logit_bias.length) {
        const bias = z.array(z.object({ text: z.string(), value: z.number().finite() })).parse(s.logit_bias);
        const result: PublicObject[] = [];
        for (const entry of bias) {
            const text = entry.text.trim();
            if (!text) continue;
            const sequence = text.startsWith('[') && text.endsWith(']') ? z.array(z.number().int()).parse(JSON.parse(text)) : await encode(text.startsWith('{') && text.endsWith('}') ? text.slice(1, -1) : ' ' + text);
            result.push({ sequence, bias: entry.value, ensure_sequence_finish: false, generate_once: false });
        }
        body.logit_bias_exp = result;
    }
}

function validateTextBody(body: PublicObject, connection: TextConnection): void {
    if (body.main_api !== connection.main || connection.main === 'textgenerationwebui' && body.api_type !== connection.api) throw new ApiError(409, 'conflict', 'The admitted text backend cannot change inside generation.');
    const prompt = connection.main === 'novel' ? body.input : body.prompt;
    if (typeof prompt !== 'string' || Buffer.byteLength(JSON.stringify(body)) > 33_554_432) throw new ApiError(422, 'validation', 'Text provider data requires a text prompt and at most 32 MiB aggregate data.');
    const inspect = (value: unknown): void => {
        if (Array.isArray(value)) { for (const item of value) inspect(item); return; }
        if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) {
            if (/url|server|header|authorization|password|secret|proxy/i.test(key) || /^(api_?key|key|token|access_token)$/i.test(key) || ['__proto__', 'constructor', 'prototype', 'messages'].includes(key)) throw new ApiError(422, 'validation', 'Text provider data may not change connections or contain credentials.');
            inspect(item);
        }
    };
    inspect(body);
    if (body.stream !== undefined && typeof body.stream !== 'boolean') throw new ApiError(422, 'validation', 'Text stream must be boolean.');
    if (connection.main === 'novel' && typeof body.model === 'string' && /kayra|erato/.test(body.model) !== /kayra|erato/.test(textProviderModel(connection.settings))) throw new ApiError(422, 'unsupported', 'A NovelAI model cannot change the admitted host.');
}

export async function runTextCompletion(_request: Request, providerRequest: PublicObject, record: GenerationRecord, session: HeadlessSession, onSettingsReady?: (body: PublicObject) => Promise<void>): Promise<{ text: string; reasoning: ''; usage: Record<string, number> | null; response?: PublicObject; additionalTexts?: string[] }> {
    const connection = admitted(session);
    validateTextBody(providerRequest, connection);
    const body = structuredClone(providerRequest);
    if (onSettingsReady) {
        if (shouldStopGeneration(record) || record.controller.signal.aborted) return { text: '', reasoning: '', usage: null };
        let removeAbort = () => {};
        // ES2023 target lacks Promise.withResolvers; this executor binds an abort event.
        const aborted = new Promise<void>(resolve => { const listener = () => resolve(); record.controller.signal.addEventListener('abort', listener, { once: true }); removeAbort = () => record.controller.signal.removeEventListener('abort', listener); });
        try { await Promise.race([onSettingsReady(body), aborted]); } finally { removeAbort(); }
        if (shouldStopGeneration(record) || record.controller.signal.aborted) return { text: '', reasoning: '', usage: null };
    }
    validateTextBody(body, connection);
    const stream = body.stream === true;
    if (connection.main === 'koboldhorde' && stream || connection.options.retainResponse === true && stream) throw new ApiError(422, 'unsupported', 'The requested text response mode is unsupported.');
    const count = typeof body.n === 'number' ? body.n : 1;
    if (!Number.isSafeInteger(count) || count < 1 || count > 128) throw new ApiError(422, 'validation', 'Text reply count must be between 1 and 128.');
    if (body.n !== undefined && typeof body.n !== 'number') throw new ApiError(422, 'validation', 'Text reply count must be numeric.');
    if (count > 1 && (connection.main !== 'textgenerationwebui' || !['vllm', 'infermaticai', 'aphrodite', 'mancer', 'tabby', 'llamacpp'].includes(connection.api))) throw new ApiError(422, 'unsupported', 'The saved text backend does not support multiple replies.');
    const wire = new TextWire(record, connection, count);
    const result = () => ({ text: wire.text, reasoning: '' as const, usage: wire.usage, ...(wire.additionalTexts() ? { additionalTexts: wire.additionalTexts() } : {}) });
    const controller = new AbortController();
    const abort = () => controller.abort();
    record.controller.signal.addEventListener('abort', abort, { once: true });
    if (record.controller.signal.aborted) abort();
    const timeout = setTimeout(abort, connection.main === 'koboldhorde' ? 1_200_000 : 300_000); timeout.unref?.();
    const stopped = () => shouldStopGeneration(record) || record.controller.signal.aborted;
    const read = async (url: string, method: 'GET' | 'POST', payload?: PublicObject) => {
        if (controller.signal.aborted) throw unknownOutcome('Text provider request was interrupted');
        const response = await fetch(url, { method, headers: connection.headers, ...(payload ? { body: JSON.stringify(payload) } : {}), signal: controller.signal, redirect: 'manual', size: 8_388_608 });
        if (stopped()) { abort(); return null; }
        if (!response.ok) {
            let detail = ''; try { detail = await response.text(); } catch { detail = 'Provider details unavailable or oversized.'; }
            if (stopped()) return null;
            throw new ApiError(502, 'provider', `HTTP ${response.status}: ${redactProviderText(detail.slice(0, 8192), connection.secrets)}`, { retryable: false });
        }
        return response;
    };
    try {
        if (stopped()) return result();
        if (connection.main === 'novel') { await novelTokens(body, connection, stopped); if (stopped()) return result(); }
        if (connection.main === 'textgenerationwebui') { await textTokenSettings(body, connection, stopped, controller.signal); if (stopped()) return result(); }
        const payload = wireBody(body, connection);
        if (stopped()) return result();
        markProviderDispatched(record);
        let response = await read(endpoint(connection, stream), 'POST', payload);
        if (!response || stopped()) return result();
        if (connection.main === 'koboldhorde') {
            const submission = z.object({ id: z.string().min(1).max(256).regex(/^[a-zA-Z0-9-]+$/) }).safeParse(await response.json());
            if (stopped()) return result();
            if (!submission.success) throw unknownOutcome('Horde did not return a valid submitted job ID');
            const url = `${connection.base}/generate/text/status/${encodeURIComponent(submission.data.id)}`;
            for (;;) {
                response = await read(url, 'GET');
                if (!response || stopped()) return result();
                const status = z.object({ done: z.boolean(), faulted: z.boolean().optional(), is_possible: z.boolean().optional(), generations: z.array(z.object({ text: z.string() }).passthrough()).max(128).optional() }).passthrough().safeParse(await response.json());
                if (stopped()) return result();
                if (!status.success || status.data.faulted || status.data.is_possible === false) throw unknownOutcome('Horde returned an invalid or faulted job state');
                if (status.data.done) {
                    if (!status.data.generations?.length) throw unknownOutcome('Horde completed the job without text');
                    wire.packet({ results: status.data.generations }, true);
                    return { ...result(), ...(connection.options.retainResponse ? { response: protect(status.data, connection.secrets) as PublicObject } : {}) };
                }
                await delay(2500, undefined, { signal: controller.signal });
                if (stopped()) return result();
            }
        }
        const contentType = response.headers.get('content-type') ?? '';
        if (!stream) {
            if (!contentType.includes('application/json')) { abort(); throw unknownOutcome('Text provider did not return JSON'); }
            const envelope: unknown = await response.json();
            if (stopped()) return result();
            wire.packet(envelope, true);
            return { ...result(), ...(connection.options.retainResponse ? { response: protect(objectSchema.parse(envelope), connection.secrets) as PublicObject } : {}) };
        }
        if (!response.body || !(connection.api === 'ollama' ? /json/.test(contentType) : /text\/event-stream/i.test(contentType))) { abort(); throw unknownOutcome('Text provider did not return its streaming wire format'); }
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let bytes = 0;
        const responseStream = response.body as unknown as AsyncIterable<Buffer>;
        for await (const chunk of responseStream) {
            if (stopped()) { abort(); return result(); }
            bytes += chunk.length;
            if (bytes > 16_777_216) { abort(); throw unknownOutcome('Text provider stream exceeded its size limit'); }
            wire.push(decoder.decode(chunk, { stream: true }));
        }
        if (stopped()) return result();
        wire.push(decoder.decode(), true);
        if (!wire.completed) throw unknownOutcome('Text provider stream ended without a completion marker');
        return result();
    } catch (error: unknown) {
        wire.flushPartial();
        if (stopped()) return result();
        if (error instanceof ApiError) throw error;
        throw unknownOutcome('Text provider connection or response failed');
    } finally {
        wire.flushPartial();
        clearTimeout(timeout); record.controller.signal.removeEventListener('abort', abort);
        if (record.dirty && record.directories) persistGeneration(record.directories, record);
    }
}

/** Source remote tokenizer: one bounded observation of the admitted backend. */
async function remoteTextEncoding(connection: TextConnection, text: string, signal?: AbortSignal): Promise<{ count: number; ids?: number[] }> {
    if (typeof text !== 'string' || Buffer.byteLength(text) > 1_048_576) throw new ApiError(422, 'validation', 'Text token counting requires at most 1 MiB of text.');
    const model = textProviderModel(connection.settings);
    let suffix: string;
    let body: PublicObject;
    if (connection.main === 'kobold') { suffix = '/extra/tokencount'; body = { prompt: text }; }
    else if (connection.main !== 'textgenerationwebui') throw new ApiError(422, 'unsupported', 'This saved backend has no source remote tokenizer.');
    else if (connection.api === 'ooba') { suffix = '/v1/internal/encode'; body = { text }; }
    else if (connection.api === 'tabby') { suffix = '/v1/token/encode'; body = { text, add_bos_token: false, encode_special_tokens: false }; }
    else if (connection.api === 'koboldcpp') { suffix = '/api/extra/tokencount'; body = { prompt: text, special: false }; }
    else if (connection.api === 'llamacpp') { suffix = '/tokenize'; body = { model, content: text }; }
    else if (connection.api === 'vllm' || connection.api === 'aphrodite') { suffix = connection.api === 'vllm' ? '/tokenize' : '/v1/tokenize'; body = { model, prompt: text }; }
    else throw new ApiError(422, 'unsupported', 'This saved text backend does not support source remote token counting.');
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timeout = setTimeout(abort, 10_000); timeout.unref?.();
    try {
        if (controller.signal.aborted) throw new ApiError(409, 'conflict', 'Text token counting was cancelled.');
        const response = await fetch(connection.base + suffix, { method: 'POST', headers: connection.headers, body: JSON.stringify(body), signal: controller.signal, redirect: 'manual', size: 2_097_152 });
        if (signal?.aborted) { abort(); throw new ApiError(409, 'conflict', 'Text token counting was cancelled.'); }
        if (!response.ok) throw new ApiError(502, 'provider', `Text tokenizer returned HTTP ${response.status}.`, { retryable: false });
        const payload = z.object({ length: z.number().int().nonnegative().optional(), count: z.number().int().nonnegative().optional(), value: z.number().int().nonnegative().optional(), tokens: z.array(z.number().int().nonnegative()).max(65536).optional(), ids: z.array(z.number().int().nonnegative()).max(65536).optional() }).safeParse(await response.json());
        if (signal?.aborted) throw new ApiError(409, 'conflict', 'Text token counting was cancelled.');
        if (!payload.success) throw new ApiError(502, 'provider', 'Text tokenizer returned an invalid count.');
        const count = payload.data.length ?? payload.data.count ?? payload.data.value ?? payload.data.tokens?.length;
        if (count === undefined || !Number.isSafeInteger(count)) throw new ApiError(502, 'provider', 'Text tokenizer omitted a valid count.');
        return { count, ids: payload.data.tokens ?? payload.data.ids };
    } catch (error: unknown) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(502, 'provider', 'Text tokenizer connection or response failed.', { retryable: false });
    } finally { clearTimeout(timeout); signal?.removeEventListener('abort', abort); }
}

export async function countTextProviderTokens(session: HeadlessSession, text: string, signal?: AbortSignal): Promise<number> {
    return (await remoteTextEncoding(admitted(session), text, signal)).count;
}
