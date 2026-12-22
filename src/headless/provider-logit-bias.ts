import { ApiError } from './contract.js';

export type LogitBiasInput = { model: string; entries: Array<{ text: string; value: number }> };
export const LOGIT_BIAS_SOURCES = new Set(['openai', 'custom', 'azure_openai', 'openrouter']);

/** Only source-recognized architecture names select a model-file tokenizer. */
export function openRouterArchitectureTokenizer(architecture: unknown, model: string): string | undefined {
    switch (architecture) {
        case 'Llama2': return 'llama';
        case 'Llama3': return 'llama3';
        case 'Mistral': return 'mistral';
        case 'Yi': return 'yi';
        case 'Gemini': return 'gemma';
        case 'Qwen': return 'qwen2';
        case 'Cohere': return model.includes('command-a') ? 'command-a' : 'command-r';
        default: return undefined;
    }
}

/** Source also uses the saved Chat Completion name for Text Completion's fallback. */
export function openRouterNameTokenizer(model: string): string | undefined {
    if (model.includes('gpt-4o')) return 'gpt-4o';
    if (model.includes('gpt-4')) return 'gpt-4';
    if (model.includes('gpt-3.5-turbo')) return 'gpt-3.5-turbo';
    if (model.includes('claude')) return 'claude';
    if (model.includes('GPT-NeoXT')) return 'gpt2';
    if (model.includes('jamba')) return 'jamba';
    if (model.includes('deepseek')) return 'deepseek';
    return undefined;
}

/** Source frontend name fallback when no inspected architecture is available. */
export function tokenizerModel(oai: Record<string, any>): string {
    switch (oai.chat_completion_source ?? 'openai') {
        case 'openai': return String(oai.openai_model ?? '');
        case 'custom': return String(oai.custom_model ?? '');
        case 'azure_openai': return String(oai.azure_openai_model || 'gpt-3.5-turbo');
        case 'deepseek': return 'deepseek';
        case 'claude': return 'claude';
        case 'makersuite':
        case 'vertexai': return 'gemma';
        case 'ai21': return 'jamba';
        case 'cohere': return String(oai.cohere_model ?? '').includes('command-a') ? 'command-a' : 'command-r';
        case 'mistralai': return /nemo|pixtral/.test(String(oai.mistralai_model ?? '')) ? 'nemo' : 'mistral';
        case 'perplexity': {
            const model = String(oai.perplexity_model ?? '');
            if (/sonar-reasoning|r1-1776/.test(model)) return 'deepseek';
            if (/llama-3|llama3/.test(model)) return 'llama3';
            if (model.includes('llama')) return 'llama';
            if (/mistral|mixtral/.test(model)) return 'mistral';
            return 'gpt-3.5-turbo';
        }
        case 'groq': {
            const model = String(oai.groq_model ?? '');
            if (model.includes('qwen')) return 'qwen2';
            if (/llama-3|llama3/.test(model)) return 'llama3';
            if (/mistral|mixtral/.test(model)) return 'mistral';
            if (model.includes('gemma')) return 'gemma';
            return 'gpt-3.5-turbo';
        }
        case 'electronhub': {
            const model = String(oai.electronhub_model ?? '');
            if (/gpt-4o|gpt-5|gpt-6-astra|gpt-4\.1|gpt-4\.5/.test(model)) return 'gpt-4o';
            if (model.includes('gpt-4')) return 'gpt-4';
            if (model.includes('gpt-3.5-turbo')) return 'gpt-3.5-turbo';
            if (model.includes('claude')) return 'claude';
            if (model.includes('jamba')) return 'jamba';
            if (/deepseek|sonar-reasoning|r1/.test(model)) return 'deepseek';
            if (model.includes('qwen')) return 'qwen2';
            if (model.includes('gemma')) return 'gemma';
            if (model.includes('mistral')) return 'mistral';
            if (model.includes('yi')) return 'yi';
            if (/llama3|llama-3/.test(model) || model.startsWith('l3')) return 'llama3';
            if (model.includes('llama')) return 'llama';
            if (model.includes('command-a')) return 'command-a';
            if (model.includes('command-r')) return 'command-r';
            if (model.includes('nemo')) return 'nemo';
            return 'gpt-3.5-turbo';
        }
        case 'chutes': {
            const model = String(oai.chutes_model ?? '').toLowerCase();
            if (/deepseek|mai-ds/.test(model)) return 'deepseek';
            if (/qwen|qwq|tongyi|kimi/.test(model)) return 'qwen2';
            if (/llama|longcat|hermes/.test(model)) return 'llama3';
            if (model.includes('gemma')) return 'gemma';
            if (model.includes('nemo')) return 'nemo';
            if (model.includes('mistral')) return 'mistral';
            if (model.includes('gpt-oss')) return 'gpt-4o';
            return 'gpt-3.5-turbo';
        }
        case 'workers_ai': {
            const model = String(oai.workers_ai_model ?? '').toLowerCase();
            if (model.includes('deepseek')) return 'deepseek';
            if (/qwen|qwq|kimi/.test(model)) return 'qwen2';
            if (/llama-3|llama-4/.test(model)) return 'llama3';
            if (model.includes('llama')) return 'llama';
            if (model.includes('gemma')) return 'gemma';
            if (model.includes('mistral')) return 'mistral';
            if (model.includes('phi')) return 'gpt-3.5-turbo';
            if (model.includes('gpt-oss')) return 'gpt-4o';
            return 'gpt-3.5-turbo';
        }
        case 'openrouter': return openRouterNameTokenizer(String(oai.openrouter_model ?? '')) ?? 'gpt-3.5-turbo';
        default: return 'gpt-3.5-turbo';
    }
}

/** Capture only the selected data; neither settings nor provider secrets enter the tokenizer. */
export function activeLogitBiasInput(session: { settings: Record<string, any> }, request: Record<string, any>): LogitBiasInput | undefined {
    const oai = session.settings.oai_settings ?? {};
    const source = String(oai.chat_completion_source ?? 'openai');
    if (!LOGIT_BIAS_SOURCES.has(source)) return;
    const model = String(request.model ?? '');
    const gptSource = source !== 'custom';
    const reasoning = source === 'openrouter' ? /^openai\/(o1|o3|o4)/.test(model) : /^(o1|o3|o4)/.test(model);
    if (gptSource && (reasoning || model.includes('gpt') && model.includes('vision') || /gpt-5/.test(model) && !/gpt-5-chat-latest/.test(model))) return;
    const selected = oai.bias_preset_selected;
    if (!selected || !oai.bias_presets || !Object.hasOwn(oai.bias_presets, selected)) return;
    const saved = oai.bias_presets[selected];
    if (!Array.isArray(saved) || !saved.length) return;
    if (saved.length > 1024) throw new ApiError(422, 'validation', 'Active logit bias preset exceeds 1024 entries.');
    const entries: LogitBiasInput['entries'] = [];
    let bytes = 0;
    for (const entry of saved) {
        if (!entry || !entry.text) continue;
        if (typeof entry.text !== 'string' || typeof entry.value !== 'number' || !Number.isFinite(entry.value) || entry.value < -100 || entry.value > 100) throw new ApiError(422, 'validation', 'Active logit bias entries require text and a finite value from -100 to 100.');
        bytes += Buffer.byteLength(entry.text);
        if (bytes > 1_048_576) throw new ApiError(422, 'validation', 'Active logit bias text exceeds 1 MiB.');
        entries.push({ text: entry.text, value: entry.value });
    }
    return entries.length ? { model: tokenizerModel(oai), entries } : undefined;
}

/** Public callbacks carry numeric token IDs, not text or execution authority. */
export function validLogitBias(value: unknown): value is Record<string, number> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const entries = Object.entries(value);
    return entries.length <= 65536 && entries.every(([key, bias]) => /^(0|[1-9]\d{0,9})$/.test(key) && Number(key) <= 0xffffffff && typeof bias === 'number' && Number.isFinite(bias) && bias >= -100 && bias <= 100);
}
