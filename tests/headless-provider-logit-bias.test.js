import { describe, expect, test } from '@jest/globals';
import { activeLogitBiasInput, openRouterArchitectureTokenizer, tokenizerModel, validLogitBias } from '../dist/src/headless/provider-logit-bias.js';
import { prepareProviderLogitBias } from '../dist/src/headless/prompt.js';

const session = (entries, source = 'custom', model = 'gpt-4') => ({ settings: { main_api: 'openai', oai_settings: {
    chat_completion_source: source, custom_model: model, bias_preset_selected: 'Active', bias_presets: { Active: entries },
} } });

describe('active logit bias resource and source-selection boundaries', () => {
    test.each([
        ['gemma', [4521, 2134]], ['llama3', [9906, 1917]], ['command-a', [28339, 3845]],
    ])('largest offline %s family encodes through the real bounded prompt worker', async (model, ids) => {
        const request = { model };
        await prepareProviderLogitBias(session([{ text: 'Hello world', value: 7 }], 'custom', model), request);
        expect(request.logit_bias).toEqual(Object.fromEntries(ids.map(id => [id, 7])));
    }, 15000);

    test.each([
        ['Llama2', 'vendor/model', 'llama'], ['Llama3', 'vendor/model', 'llama3'],
        ['Mistral', 'vendor/model', 'mistral'], ['Yi', 'vendor/model', 'yi'],
        ['Gemini', 'vendor/model', 'gemma'], ['Qwen', 'vendor/model', 'qwen2'],
        ['Cohere', 'cohere/command-a-2025', 'command-a'], ['Cohere', 'cohere/command-r', 'command-r'],
        ['Unrecognized', 'vendor/llama', undefined], [undefined, 'vendor/model', undefined],
    ])('source architecture %s selects only its recognized encoder', (architecture, model, expected) => {
        expect(openRouterArchitectureTokenizer(architecture, model)).toBe(expected);
    });

    test.each([
        ['claude', {}, 'claude'], ['deepseek', {}, 'deepseek'],
        ['makersuite', {}, 'gemma'], ['vertexai', {}, 'gemma'], ['ai21', {}, 'jamba'],
        ['cohere', { cohere_model: 'command-a-2025' }, 'command-a'],
        ['cohere', { cohere_model: 'command-r' }, 'command-r'],
        ['mistralai', { mistralai_model: 'pixtral-12b' }, 'nemo'],
        ['mistralai', { mistralai_model: 'mistral-small' }, 'mistral'],
        ['perplexity', { perplexity_model: 'sonar-reasoning' }, 'deepseek'],
        ['perplexity', { perplexity_model: 'llama-3-70b' }, 'llama3'],
        ['perplexity', { perplexity_model: 'llama-2' }, 'llama'],
        ['perplexity', { perplexity_model: 'mixtral' }, 'mistral'],
        ['groq', { groq_model: 'qwen-qwq' }, 'qwen2'],
        ['groq', { groq_model: 'llama3' }, 'llama3'],
        ['groq', { groq_model: 'gemma-2' }, 'gemma'],
        ['electronhub', { electronhub_model: 'vendor/gpt-5' }, 'gpt-4o'],
        ['electronhub', { electronhub_model: 'vendor/llama-3' }, 'llama3'],
        ['electronhub', { electronhub_model: 'vendor/command-a' }, 'command-a'],
        ['chutes', { chutes_model: 'Vendor/KIMI' }, 'qwen2'],
        ['chutes', { chutes_model: 'Vendor/Longcat' }, 'llama3'],
        ['workers_ai', { workers_ai_model: '@cf/llama-4' }, 'llama3'],
        ['workers_ai', { workers_ai_model: '@cf/gpt-oss' }, 'gpt-4o'],
        ['workers_ai', { workers_ai_model: '@cf/phi' }, 'gpt-3.5-turbo'],
        ['openrouter', { openrouter_model: 'vendor/llama3' }, 'gpt-3.5-turbo'],
        ['custom', { custom_model: 'vendor/llama3' }, 'vendor/llama3'],
        ['groq', { groq_model: 'LLAMA3' }, 'gpt-3.5-turbo'],
        ['unknown', {}, 'gpt-3.5-turbo'],
    ])('source %s tokenizer fallback retains provider-specific and case-sensitive ordering (%j)', (source, settings, expected) => {
        expect(tokenizerModel({ chat_completion_source: source, ...settings })).toBe(expected);
    });

    test('accepts exact saved-input limits and rejects aggregate overflow before worker admission', () => {
        expect(activeLogitBiasInput(session(Array(1024).fill({ text: '[1]', value: 7 })), { model: 'gpt-4' }).entries).toHaveLength(1024);
        expect(() => activeLogitBiasInput(session(Array(1025).fill({ text: '[1]', value: 7 })), { model: 'gpt-4' })).toThrow(/1024 entries/);
        expect(activeLogitBiasInput(session([{ text: 'é'.repeat(524288), value: 7 }]), { model: 'gpt-4' }).entries[0].text).toBe('é'.repeat(524288));
        expect(() => activeLogitBiasInput(session([{ text: 'é'.repeat(524289), value: 7 }]), { model: 'gpt-4' })).toThrow(/1 MiB/);
        expect(() => activeLogitBiasInput(session([{ text: 'a'.repeat(524288), value: 7 }, { text: 'b'.repeat(524289), value: 7 }]), { model: 'gpt-4' })).toThrow(/1 MiB/);
    });

    test.each([NaN, Infinity, -Infinity, '7', null, 101, -101])('invalid saved value %s never produces a partial preset', value => {
        expect(() => activeLogitBiasInput(session([{ text: '[1]', value: 7 }, { text: 'Hello', value }]), { model: 'gpt-4' })).toThrow(/finite value/);
    });

    test.each(['01', '-0', '-1', '1e2', '1.0', '1.5', ' 1', '4294967296', 'Hello'])('public callback key %s is not a canonical token ID', key => {
        expect(validLogitBias({ [key]: 7 })).toBe(false);
    });

    test('public maps accept exact ID/value/cardinality boundaries, not overflow', () => {
        expect(validLogitBias({ 0: -100, 4294967295: 100 })).toBe(true);
        const map = Object.fromEntries(Array.from({ length: 65536 }, (_, id) => [id, 7]));
        expect(validLogitBias(map)).toBe(true);
        map[65536] = 7;
        expect(validLogitBias(map)).toBe(false);
    });
});
