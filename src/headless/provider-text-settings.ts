import { ApiError } from './contract.js';
import { z } from 'zod';

const settingsSchema = z.object({ main_api: z.string().optional(), model_novel: z.string().optional(), model: z.string().optional(), amount_gen: z.number().optional(), max_context: z.number().optional(), kai_settings: z.record(z.string(), z.unknown()).optional(), nai_settings: z.record(z.string(), z.unknown()).optional(), textgenerationwebui_settings: z.record(z.string(), z.unknown()).optional(), horde_settings: z.object({ models: z.array(z.string()).optional() }).passthrough().optional() }).passthrough();

/** Source model identity only. Safe to import in prompt workers. */
export function textProviderModel(value: unknown): string {
    const settings = settingsSchema.parse(value);
    if (settings.main_api === 'novel') return String(settings.nai_settings?.model_novel ?? settings.model_novel ?? 'clio-v1');
    if (settings.main_api === 'koboldhorde') return String(settings.horde_settings?.models?.[0] ?? '');
    if (settings.main_api === 'kobold') return String(settings.kai_settings?.model ?? settings.model ?? '');
    const s: Record<string, unknown> = settings.textgenerationwebui_settings ?? settings;
    if (s.type === 'huggingface') return 'tgi';
    const field = s.type === 'ooba' ? 'custom_model' : `${s.type}_model`;
    const model = s[field];
    return typeof model === 'string' ? model : '';
}

const KAI_DEFAULTS = { temp: 1, rep_pen: 1, rep_pen_range: 0, rep_pen_slope: 0.9, top_p: 1, min_p: 0, top_a: 1, top_k: 0, typical: 1, tfs: 1, sampler_order: [0, 1, 2, 3, 4, 5, 6], mirostat: 0, mirostat_tau: 5, mirostat_eta: 0.1, use_default_badwordsids: false, grammar: '', seed: -1 };
const NAI_DEFAULTS = { temperature: 1.5, repetition_penalty: 2.25, repetition_penalty_range: 2048, repetition_penalty_slope: 0.09, repetition_penalty_frequency: 0, repetition_penalty_presence: 0.005, tail_free_sampling: 0.975, top_k: 10, top_p: 0.75, top_a: 0.08, typical_p: 0.975, min_p: 0, math1_temp: 1, math1_quad: 0, math1_quad_entropy_scale: 0, min_length: 1, prefix: '', order: [1, 5, 0, 2, 3, 4] };
const TEXT_DEFAULTS = { temp: 0.7, top_p: 0.5, top_k: 40, top_a: 0, tfs: 1, typical_p: 1, min_p: 0, rep_pen: 1.2, rep_pen_range: 0, rep_pen_decay: 0, rep_pen_slope: 1, freq_pen: 0, presence_pen: 0, seed: -1, temperature_last: true, add_bos_token: true, skip_special_tokens: true, include_reasoning: true, min_length: 0, num_beams: 1, length_penalty: 1, early_stopping: false, encoder_rep_pen: 1, no_repeat_ngram_size: 0, penalty_alpha: 0, do_sample: true, mirostat_mode: 0, mirostat_tau: 5, mirostat_eta: 0.1, guidance_scale: 1, negative_prompt: '', smoothing_factor: 0, smoothing_curve: 1, dry_allowed_length: 2, dry_multiplier: 0, dry_base: 1.75, dry_sequence_breakers: '["\\n", ":", "\\\"", "*"]', dry_penalty_last_n: 0, max_tokens_second: 0, epsilon_cutoff: 0, eta_cutoff: 0, skew: 0, ban_eos_token: false, ignore_eos_token: false, spaces_between_special_tokens: true, speculative_ngram: false, xtc_threshold: 0.1, xtc_probability: 0, nsigma: 0, min_keep: 0, adaptive_target: -0.01, adaptive_decay: 0.9 };

function assignMapped(body: Record<string, unknown>, settings: Record<string, unknown>, mapping: Record<string, string>) {
    for (const [wire, saved] of Object.entries(mapping)) if (settings[saved] !== undefined) body[wire] = settings[saved];
}
function sequenceBreakers(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return value.split(','); }
}

/** Public text prompt + source sampling fields, never a connection or a messages surrogate. */
export function buildTextProviderRequest(value: unknown, prompt: string, overrides: Record<string, unknown> = {}, type = 'normal'): Record<string, unknown> {
    const settings = settingsSchema.parse(value);
    if (typeof prompt !== 'string') throw new ApiError(422, 'validation', 'Text completion requires a text prompt.');
    const main = settings.main_api;
    const length = Number(settings.amount_gen ?? 80);
    const context = Number(settings.max_context ?? 2048);
    let body: Record<string, unknown>;
    if (main === 'kobold' || main === 'koboldhorde') {
        const s: Record<string, unknown> = { ...KAI_DEFAULTS, ...settings.kai_settings };
        body = { prompt, max_length: length, max_context_length: context, use_story: false, use_memory: false, use_authors_note: false, use_world_info: false };
        if (s.preset_settings !== 'gui' || main === 'koboldhorde') {
            assignMapped(body, s, { temperature: 'temp', rep_pen: 'rep_pen', rep_pen_range: 'rep_pen_range', rep_pen_slope: 'rep_pen_slope', top_p: 'top_p', min_p: 'min_p', top_a: 'top_a', top_k: 'top_k', typical: 'typical', tfs: 'tfs', sampler_order: 'sampler_order', mirostat: 'mirostat', mirostat_tau: 'mirostat_tau', mirostat_eta: 'mirostat_eta', grammar: 'grammar', use_default_badwordsids: 'use_default_badwordsids' });
            body.singleline = false;
            if (Number(s.seed) >= 0) body.sampler_seed = s.seed;
        }
        body.stream = s.streaming_kobold === true && type !== 'quiet' && main !== 'koboldhorde';
    } else if (main === 'novel') {
        const s: Record<string, unknown> = { ...NAI_DEFAULTS, ...settings.nai_settings };
        const model = textProviderModel(settings);
        const modern = /clio|kayra|erato/.test(model);
        body = { input: model.includes('erato') ? '<|startoftext|><|reserved_special_token81|>' + prompt : prompt, model, use_string: true, max_length: Math.min(length, settings._novelTier === 3 ? 250 : 150), generate_until_sentence: true, use_cache: false, return_full_text: false, stream: s.streaming_novel === true && type !== 'quiet', prefix: modern ? prompt.slice(-1500).includes('}') ? 'special_instruct' : s.prefix : 'vanilla' };
        for (const field of ['temperature', 'min_length', 'tail_free_sampling', 'repetition_penalty', 'repetition_penalty_range', 'repetition_penalty_slope', 'repetition_penalty_frequency', 'repetition_penalty_presence', 'top_a', 'top_p', 'top_k', 'min_p', 'math1_temp', 'math1_quad', 'math1_quad_entropy_scale', 'typical_p', 'mirostat_lr', 'mirostat_tau', 'phrase_rep_pen', 'order']) if (s[field] !== undefined) body[field] = s[field];
    } else if (main === 'textgenerationwebui') {
        const s: Record<string, unknown> = { ...TEXT_DEFAULTS, ...settings.textgenerationwebui_settings };
        const api = String(s.type ?? 'ooba');
        body = { prompt, model: textProviderModel(settings), api_type: api, max_new_tokens: length, max_tokens: length, truncation_length: context, stream: s.streaming === true && type !== 'quiet' };
        assignMapped(body, s, { temperature: 'temp', top_p: 'top_p', typical_p: 'typical_p', typical: 'typical_p', min_p: 'min_p', repetition_penalty: 'rep_pen', frequency_penalty: 'freq_pen', presence_penalty: 'presence_pen', top_k: 'top_k', skew: 'skew', min_tokens: 'min_length', add_bos_token: 'add_bos_token', smoothing_factor: 'smoothing_factor', smoothing_curve: 'smoothing_curve', dry_allowed_length: 'dry_allowed_length', dry_multiplier: 'dry_multiplier', dry_base: 'dry_base', dry_sequence_breakers: 'dry_sequence_breakers', dry_penalty_last_n: 'dry_penalty_last_n', max_tokens_second: 'max_tokens_second', ban_eos_token: 'ban_eos_token', skip_special_tokens: 'skip_special_tokens', include_reasoning: 'include_reasoning', top_a: 'top_a', tfs: 'tfs', mirostat_mode: 'mirostat_mode', mirostat_tau: 'mirostat_tau', mirostat_eta: 'mirostat_eta', xtc_threshold: 'xtc_threshold', xtc_probability: 'xtc_probability', nsigma: 'nsigma', top_n_sigma: 'nsigma', min_keep: 'min_keep', adaptive_target: 'adaptive_target', adaptive_decay: 'adaptive_decay' });
        if (Number(s.seed) >= 0) { body.sampler_seed = s.seed; body.seed = s.seed; }
        if (api === 'ooba') assignMapped(body, s, { min_length: 'min_length', num_beams: 'num_beams', length_penalty: 'length_penalty', early_stopping: 'early_stopping', sampler_priority: 'sampler_priority', encoder_repetition_penalty: 'encoder_rep_pen', no_repeat_ngram_size: 'no_repeat_ngram_size', penalty_alpha: 'penalty_alpha', do_sample: 'do_sample' });
        if (['ooba', 'mancer', 'aphrodite'].includes(api)) assignMapped(body, s, { epsilon_cutoff: 'epsilon_cutoff', eta_cutoff: 'eta_cutoff' });
        if (['ooba', 'aphrodite', 'tabby'].includes(api)) body.temperature_last = s.temperature_last;
        if (api === 'dreamgen') body.minimum_message_content_tokens = s.min_length;
        if (api === 'llamacpp') body.samplers = s.samplers;
        if (api === 'koboldcpp') { body.sampler_order = s.sampler_order; body.grammar = s.grammar_string || undefined; body.grammar_retain_state = Boolean(s.grammar_string && type === 'continue') || undefined; body.trim_stop = true; }
        if (s.dynatemp) {
            body.temperature = (Number(s.min_temp) + Number(s.max_temp)) / 2;
            Object.assign(body, { dynamic_temperature: true, dynatemp_low: s.min_temp, dynatemp_high: s.max_temp, dynatemp_range: (Number(s.max_temp) - Number(s.min_temp)) / 2, dynatemp_exponent: s.dynatemp_exponent });
        }
        if (['vllm', 'infermaticai', 'aphrodite'].includes(api)) Object.assign(body, { ignore_eos: s.ignore_eos_token, spaces_between_special_tokens: s.spaces_between_special_tokens });
        if (api !== 'aphrodite' && !['vllm', 'infermaticai'].includes(api)) {
            Object.assign(body, { rep_pen: s.rep_pen, rep_pen_range: s.rep_pen_range, repetition_penalty_range: s.rep_pen_range, guidance_scale: s.guidance_scale, negative_prompt: s.negative_prompt, grammar_string: s.grammar_string || undefined, repeat_penalty: s.rep_pen, repeat_last_n: s.rep_pen_range, n_predict: length, num_predict: length, num_ctx: context, mirostat: s.mirostat_mode, ignore_eos: s.ban_eos_token, rep_pen_slope: s.rep_pen_slope });
        }
        if (api === 'aphrodite') Object.assign(body, { min_tokens: s.min_length, guided_grammar: s.grammar_string || undefined, early_stopping: false, include_stop_str_in_output: false, dynatemp_min: s.dynatemp ? s.min_temp : undefined, dynatemp_max: s.dynatemp ? s.max_temp : undefined, sampler_priority: s.samplers_priorities, no_repeat_ngram_size: s.no_repeat_ngram_size });
        if (api === 'tabby') { body.repetition_decay = s.rep_pen_decay; body.speculative_ngram = s.speculative_ngram; }
        if (api === 'mancer') { body.epsilon_cutoff = Number(body.epsilon_cutoff) / 1000; body.eta_cutoff = Number(body.eta_cutoff) / 1000; body.dynatemp_mode = s.dynatemp ? 1 : 0; body.dynatemp_min = body.dynatemp_low; body.dynatemp_max = body.dynatemp_high; delete body.dynatemp_low; delete body.dynatemp_high; }
        if (['llamacpp', 'ollama', 'koboldcpp', 'mancer'].includes(api)) body.dry_sequence_breakers = sequenceBreakers(s.dry_sequence_breakers);
        if (['llamacpp', 'ollama'].includes(api)) { body.grammar = s.grammar_string; body.cache_prompt = true; }
        if (api === 'huggingface') { body.top_p = Math.min(Math.max(Number(body.top_p), 0), 0.999); body.seed ??= Math.floor(Math.random() * 2 ** 32); }
        if (api === 'openrouter') {
            const provider: Record<string, unknown> = {};
            if (Array.isArray(s.openrouter_providers) && s.openrouter_providers.length) Object.assign(provider, { order: s.openrouter_providers, allow_fallbacks: s.openrouter_allow_fallbacks ?? true });
            if (Array.isArray(s.openrouter_quantizations) && s.openrouter_quantizations.length) provider.quantizations = s.openrouter_quantizations;
            if (Object.keys(provider).length) body.provider = provider;
        }
        if (s.json_schema && Object.keys(s.json_schema).length) {
            if (!['tabby', 'llamacpp', 'aphrodite'].includes(api)) throw new ApiError(422, 'unsupported', 'The saved text backend does not support JSON schema.');
            body[api === 'aphrodite' ? 'guided_json' : 'json_schema'] = s.json_schema;
            if (api !== 'tabby') { delete body.grammar; delete body.grammar_string; delete body.guided_grammar; }
        }
        if (Array.isArray(s.stopping_strings) && s.stopping_strings.length) body.stop = body.stopping_strings = s.stopping_strings;
    } else throw new ApiError(422, 'unsupported', 'Saved main_api must be kobold, koboldhorde, novel, or textgenerationwebui.');
    const aliases: Record<string, string> = { topP: 'top_p', topK: 'top_k', minP: 'min_p', frequencyPenalty: 'frequency_penalty', presencePenalty: 'presence_penalty', repetitionPenalty: main === 'kobold' || main === 'koboldhorde' ? 'rep_pen' : 'repetition_penalty' };
    for (const [key, entry] of Object.entries(overrides)) {
        if (entry === undefined) continue;
        if (key === 'maxTokens') {
            if (typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry < 1) throw new ApiError(422, 'validation', 'maxTokens must be a positive integer.');
            if (main === 'textgenerationwebui') { body.max_tokens = body.max_new_tokens = entry; if ('n_predict' in body) body.n_predict = entry; if ('num_predict' in body) body.num_predict = entry; }
            else body.max_length = main === 'novel' ? Math.min(entry, settings._novelTier === 3 ? 250 : 150) : entry;
            continue;
        }
        if (key === 'model') { if (typeof entry !== 'string' || !entry) throw new ApiError(422, 'validation', 'Text model override must be nonempty.'); if (main === 'kobold' || main === 'koboldhorde') throw new ApiError(422, 'unsupported', 'The saved Kobold/Horde model cannot be overridden per call.'); body.model = entry; if (main === 'novel') body.input = entry.includes('erato') ? '<|startoftext|><|reserved_special_token81|>' + prompt : prompt; continue; }
        if (['__proto__', 'constructor', 'prototype', 'main_api', 'api_type', 'api_server', 'messages', 'prompt', 'input'].includes(key) || /url|server|header|key|secret|password|authorization|proxy/i.test(key)) throw new ApiError(422, 'validation', 'Text overrides may contain public sampling fields only.');
        if (key === 'stop') {
            if (!Array.isArray(entry) || !entry.every(item => typeof item === 'string')) throw new ApiError(422, 'validation', 'Text stop sequences must be strings.');
            if (main === 'kobold' || main === 'koboldhorde') body.stop_sequence = entry;
            else if (main === 'textgenerationwebui') body.stop = body.stopping_strings = entry;
            else body.stop = entry;
        } else if (main !== 'textgenerationwebui' && ['guidance_scale', 'negative_prompt'].includes(key)) { if (key === 'guidance_scale' && entry !== 1 || key === 'negative_prompt' && entry !== '') throw new ApiError(422, 'unsupported', 'This text backend does not support CFG overrides.'); }
        else if (main === 'textgenerationwebui' && ['guidance_scale', 'negative_prompt'].includes(key) && !(key in body)) { if (key === 'guidance_scale' && entry !== 1 || key === 'negative_prompt' && entry !== '') throw new ApiError(422, 'unsupported', 'The saved text backend does not support CFG overrides.'); }
        else {
            const field = main === 'novel' && key === 'frequencyPenalty' ? 'repetition_penalty_frequency' : main === 'novel' && key === 'presencePenalty' ? 'repetition_penalty_presence' : aliases[key] ?? key;
            if (!(field in body) && !['stop_sequences', 'stop_sequence', 'n', 'logit_bias', 'logit_bias_exp', 'bad_words_ids', 'json_schema', 'guided_json'].includes(field)) throw new ApiError(422, 'unsupported', 'The saved text backend does not support this sampling override.');
            body[field] = entry;
            if (key === 'repetitionPenalty' && main === 'textgenerationwebui') for (const alias of ['rep_pen', 'repeat_penalty']) if (alias in body) body[alias] = entry;
        }
    }
    // Source samplers use undefined for inactive optional fields (for example ooba's
    // grammar_string). Omit those native request fields before strict callback transport,
    // just as the provider's JSON wire body does; keep every defined value unchanged.
    for (const field in body) if (body[field] === undefined) delete body[field];
    body.main_api = main;
    return body;
}
