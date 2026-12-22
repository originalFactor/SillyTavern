import path from 'node:path';
import { beforeAll, describe, expect, test } from '@jest/globals';
import { buildAzureBody, buildDeepSeekBody, buildXaiBody } from '../dist/src/headless/provider-compatible.js';
import { buildOpenRouterBody, OpenRouterSignatures } from '../dist/src/headless/provider-openrouter.js';
import { providerBase, providerEndpoint, providerModelCatalog } from '../dist/src/headless/provider-connections.js';
import { setConfigFilePath } from '../dist/src/util.js';

beforeAll(() => setConfigFilePath(path.resolve('default/config.yaml')));
const schema = { name: 'answer', value: { type: 'object', properties: { answer: { type: 'string' } } } };
const question = () => ({ model: 'model', messages: [{ role: 'user', content: 'Question' }], max_tokens: 200, stream: false, top_k: 50 });
const call = { id: 'call_lookup', type: 'function', function: { name: 'lookup', arguments: '{}' } };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMfsAAAAASUVORK5CYII=';
const image = (detail = 'high') => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${png}`, detail } });

describe('source-compatible provider requests', () => {
    test.each([buildAzureBody, buildXaiBody, buildOpenRouterBody])('preserves native JSON-schema references and definitions (%#)', build => {
        const jsonSchema = { name: 'answer', value: { $defs: { answer: { type: 'string', default: 'kept' } }, type: 'object', properties: { answer: { $ref: '#/$defs/answer' } } } };
        expect(build(question(), { jsonSchema }).response_format.json_schema.schema).toEqual(jsonSchema.value);
    });
    test('DeepSeek removes empty required only from outgoing tools and preserves reasoning on tool history', () => {
        const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', required: [] } } }];
        const body = { ...question(), tools, messages: [{ role: 'system', content: 'Rules' }, { role: 'assistant', content: null, tool_calls: [call], reasoning_content: 'Saved reasoning' }, { role: 'tool', tool_call_id: call.id, content: 'Found' }, { role: 'assistant', content: 'Prefill' }] };
        const result = buildDeepSeekBody(body, { showThoughts: true, reasoningEffort: 'high' });
        expect(result.tools[0].function.parameters).not.toHaveProperty('required');
        expect(tools[0].function.parameters.required).toEqual([]);
        expect(result.messages.find(row => row.tool_calls)).toMatchObject({ reasoning_content: 'Saved reasoning', tool_calls: [call] });
        expect(result.messages.at(-1)).not.toHaveProperty('prefix');
        expect(result.thinking).toEqual({ type: 'enabled' }); expect(result.reasoning_effort).toBe('high'); expect(result).not.toHaveProperty('top_k');
        expect(buildDeepSeekBody({ ...question(), messages: [{ role: 'assistant', content: '', tool_calls: [call] }] }).messages[0].reasoning_content).toBe('');
    });
    test('DeepSeek adds assistant prefix only without active/history tools and turns schema into a user instruction', () => {
        expect(buildDeepSeekBody({ ...question(), messages: [{ role: 'assistant', content: 'Prefill' }] }).messages.at(-1)).toMatchObject({ prefix: true });
        const result = buildDeepSeekBody(question(), { jsonSchema: schema, reasoningEffort: 'high' });
        expect(result.response_format).toEqual({ type: 'json_object' });
        expect(result.messages.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining('JSON schema for the response:') });
        expect(result.messages.at(-1).content).toContain('"answer"'); expect(result).not.toHaveProperty('reasoning_effort');
    });
    test.each(['high', 'medium', 'min'])('xAI maps %s effort, preserves user names and avoids duplicate/group assistant prefixes', effort => {
        const result = buildXaiBody({ ...question(), messages: [{ role: 'user', name: 'Reader', content: 'Q' }, { role: 'system', name: 'example_user', content: 'Example' }, { role: 'assistant', name: 'Other', content: 'Aria: Existing' }, { role: 'assistant', name: 'Other', content: 'Member: Group' }] }, { userName: 'Reader', charName: 'Aria', groupNames: ['Member'], reasoningEffort: effort, jsonSchema: schema });
        expect(result.reasoning_effort).toBe(effort === 'high' ? 'high' : 'low');
        expect(result.messages.map(row => row.content)).toEqual(['Q', 'Reader: Example', 'Aria: Existing', 'Member: Group']);
        expect(result.messages[0].name).toBe('Reader'); expect(result.messages[1]).not.toHaveProperty('name');
        expect(result.response_format.json_schema.schema).toEqual(schema.value); expect(result).not.toHaveProperty('top_k');
    });
    test.each([['o3', 'min', 'minimal'], ['o3', undefined, undefined], ['gpt-5.3-chat-latest', 'high', 'medium'], ['gpt-5.3-chat-latest', undefined, 'medium'], ['gpt-4', 'high', undefined], ['gpt-4', undefined, undefined]])('Azure uses deployment rather than body model and gates effort for %s (effort=%s)', (model, reasoningEffort, expected) => {
        const result = buildAzureBody({ ...question(), model, tools: [{ type: 'function', function: { name: 'lookup' } }], top_logprobs: 5 }, { jsonSchema: schema, reasoningEffort });
        expect(result).not.toHaveProperty('model'); expect(result).not.toHaveProperty('top_k'); expect(result.reasoning_effort).toBe(expected);
        expect(result.response_format.json_schema.schema).toEqual(schema.value); expect(result.top_logprobs).toBe(5); expect(result.tools[0].function.name).toBe('lookup');
    });
    test.each([buildXaiBody, buildAzureBody, buildOpenRouterBody])('retains validated inline image bytes, MIME, detail and native tool boundaries (%#)', build => {
        const messages = [{ role: 'system', content: [image('low'), { type: 'text', text: 'Rules' }] }, { role: 'user', name: 'Reader', content: [{ type: 'text', text: 'Before' }, image(), { type: 'text', text: 'After' }] }, { role: 'assistant', content: null, tool_calls: [structuredClone(call)] }, { role: 'tool', tool_call_id: call.id, content: 'Found' }];
        const expected = structuredClone(messages);
        const result = build({ ...question(), messages });
        expect(result.messages).toEqual(expected);
        expect(Buffer.from(result.messages[1].content[1].image_url.url.split(',')[1], 'base64')).toEqual(Buffer.from(png, 'base64'));
    });
    test('xAI prefixes only text parts, preserves user names and skips group/duplicate prefixes beside images', () => {
        const result = buildXaiBody({ ...question(), messages: [{ role: 'user', name: 'Reader', content: [image(), { type: 'text', text: 'Q' }] }, { role: 'system', name: 'example_user', content: [image(), { type: 'text', text: 'Example' }] }, { role: 'assistant', name: 'Other', content: [{ type: 'text', text: 'First' }, image(), { type: 'text', text: 'Aria: Existing' }, { type: 'text', text: 'Member: Group' }] }, { role: 'tool', name: 'lookup', tool_call_id: call.id, content: 'Found' }] }, { userName: 'Reader', charName: 'Aria', groupNames: ['Member'] });
        expect(result.messages[0]).toMatchObject({ name: 'Reader', content: [image(), { type: 'text', text: 'Q' }] });
        expect(result.messages[1].content).toEqual([image(), { type: 'text', text: 'Reader: Example' }]);
        expect(result.messages[2].content).toEqual([{ type: 'text', text: 'Aria: First' }, image(), { type: 'text', text: 'Aria: Existing' }, { type: 'text', text: 'Member: Group' }]);
        expect(result.messages[1]).not.toHaveProperty('name'); expect(result.messages[2]).not.toHaveProperty('name');
        expect(result.messages[3]).toEqual({ role: 'tool', tool_call_id: call.id, content: 'Found' });
    });
    test('DeepSeek retains user images only for the source vision experiment, including tool history', () => {
        const messages = [{ role: 'system', content: 'Rules' }, { role: 'user', content: [{ type: 'text', text: 'Before' }, image('auto'), { type: 'text', text: 'After' }] }, { role: 'assistant', content: null, tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: 'Found' }];
        const result = buildDeepSeekBody({ ...question(), model: 'DeepSeek-V4-Flash-Vision-Exp', messages: structuredClone(messages) });
        expect(result.messages[1]).toEqual(messages[1]);
        expect(result.messages[2]).toMatchObject({ tool_calls: [call], reasoning_content: '' }); expect(result.messages[3]).toEqual(messages[3]);
        expect(() => buildDeepSeekBody({ ...question(), model: 'deepseek-v4-flash', messages: [messages[1]] })).toThrow(/text input only/);
        for (const role of ['system', 'assistant', 'tool']) expect(() => buildDeepSeekBody({ ...question(), model: 'deepseek-v4-flash-vision-exp', messages: [{ role, content: [image()] }] })).toThrow(/only in user messages/);
    });
    test.each([buildXaiBody, buildAzureBody, buildOpenRouterBody, body => buildDeepSeekBody({ ...body, model: 'deepseek-v4-flash-vision-exp' })])('rejects remote, nonimage, mismatched MIME and unknown image shapes before dispatch (%#)', build => {
        const invalid = [{ type: 'image_url', image_url: { url: 'https://example.invalid/image' } }, { type: 'image_url', image_url: { url: 'data:text/plain;base64,aGVsbG8=' } }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${png}` } }, { type: 'image_url', image_url: { url: `data:image/png;base64,${png}`, detail: 'ultra' } }, { ...image(), fetch: true }, { type: 'input_image', image_url: image().image_url }, { type: 'image_url', image_url: { ...image().image_url, headers: {} } }, { type: 'text', text: 7 }];
        for (const part of invalid) expect(() => build({ ...question(), messages: [{ role: 'user', content: [part] }] })).toThrow();
    });
    test('OpenRouter preserves routing, fallback, sampling, schema and source encrypted continuation metadata', () => {
        const result = buildOpenRouterBody({ ...question(), provider: ['Google'], quantizations: ['bf16'], allow_fallbacks: false, use_fallback: true, middleout: 'on', min_p: 0.1, top_a: 0.2, repetition_penalty: 1.1, model: 'google/gemini-3-pro', messages: [{ role: 'assistant', content: null, reasoning_signature: 'whole-signature', tool_calls: [{ ...call, thought_signature: 'tool-signature' }] }] }, { showThoughts: true, reasoningEffort: 'high', verbosity: 'low', jsonSchema: schema });
        expect(result).toMatchObject({ min_p: 0.1, top_a: 0.2, repetition_penalty: 1.1, route: 'fallback', transforms: ['middle-out'], provider: { order: ['Google'], quantizations: ['bf16'], allow_fallbacks: false }, reasoning: { exclude: false, effort: 'high' }, verbosity: 'low' });
        expect(result.messages[0].reasoning_details).toEqual([{ index: 0, id: 'signature-0', type: 'reasoning.encrypted', data: 'whole-signature', format: 'google-gemini-v1' }, { index: 1, id: call.id, type: 'reasoning.encrypted', data: 'tool-signature', format: 'google-gemini-v1' }]);
        expect(result.messages[0]).not.toHaveProperty('reasoning_signature'); expect(result.messages[0].tool_calls[0]).not.toHaveProperty('thought_signature');
        expect(result.response_format.json_schema.schema).toEqual(schema.value); expect(result.safety_settings.length).toBeGreaterThan(0);
    });
    test('OpenRouter cache marks system and depth breakpoints but not trailing assistant prefill', () => {
        const result = buildOpenRouterBody({ ...question(), model: 'anthropic/claude-sonnet-4', messages: [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Old' }, { role: 'assistant', content: 'Answer' }, { role: 'user', content: 'New' }, { role: 'assistant', content: 'Prefill' }] }, { sourceSettings: { cacheSystemPrompt: true, cacheDepth: 0, cacheTtl: '1h' } });
        for (const index of [0, 1, 3]) expect(result.messages[index].content[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
        expect(result.messages.at(-1).content).toBe('Prefill');
        expect(buildOpenRouterBody({ ...question(), middleout: 'off' }).transforms).toEqual([]);
        expect(buildOpenRouterBody(question()).transforms).toBeUndefined();
    });
    test('OpenRouter cache markers and encrypted continuation preserve neighboring native image parts', () => {
        const result = buildOpenRouterBody({ ...question(), model: 'anthropic/claude-sonnet-4', messages: [{ role: 'system', content: [{ type: 'text', text: 'Rules' }, image('low')] }, { role: 'assistant', reasoning_signature: 'saved', content: [{ type: 'text', text: 'Calling' }, image('auto')], tool_calls: [{ ...structuredClone(call), thought_signature: 'tool-sig' }] }, { role: 'tool', tool_call_id: call.id, content: 'Found' }, { role: 'user', content: [image('high'), { type: 'text', text: 'After' }] }] }, { sourceSettings: { cacheSystemPrompt: true, cacheDepth: 0 } });
        const control = { type: 'ephemeral' };
        expect(result.messages[0].content).toEqual([{ type: 'text', text: 'Rules' }, { ...image('low'), cache_control: control }]);
        expect(result.messages[1].content).toEqual([{ type: 'text', text: 'Calling' }, { ...image('auto'), cache_control: control }]);
        expect(result.messages[1].reasoning_details).toEqual([{ index: 0, id: 'signature-0', type: 'reasoning.encrypted', data: 'saved', format: 'anthropic-claude-v1' }, { index: 1, id: call.id, type: 'reasoning.encrypted', data: 'tool-sig', format: 'anthropic-claude-v1' }]);
        expect(result.messages[1].tool_calls).toEqual([call]);
        expect(result.messages[2]).toEqual({ role: 'tool', tool_call_id: call.id, content: 'Found' });
        expect(result.messages[3].content).toEqual([image('high'), { type: 'text', text: 'After', cache_control: control }]);
    });
    test.each([{ provider: 'Google' }, { quantizations: [null] }, { provider: ['Google'], allow_fallbacks: 'false' }, { use_fallback: 'true' }, { middleout: 'invalid' }])('rejects malformed OpenRouter settings before dispatch (%j)', routing => expect(() => buildOpenRouterBody({ ...question(), ...routing })).toThrow(/Invalid OpenRouter/));
    test.each(['min_p', 'top_a', 'repetition_penalty'].flatMap(field => [NaN, Infinity, '0.1', null].map(value => [field, value])))('rejects malformed OpenRouter public sampling %s=%s', (field, value) => expect(() => buildOpenRouterBody({ ...question(), [field]: value })).toThrow(/Invalid OpenRouter/));
    test('reassembles encrypted details by index and associates tool IDs instead of treating them as execution grants', () => {
        const signatures = new OpenRouterSignatures();
        signatures.accept([{ index: 1, type: 'reasoning.encrypted', id: call.id, data: 'tool-' }, { index: 0, type: 'reasoning.encrypted', data: 'whole-' }]);
        signatures.accept([{ index: 0, type: 'reasoning.encrypted', data: 'signature' }, { index: 1, type: 'reasoning.encrypted', data: 'signature' }]);
        const calls = [structuredClone(call)]; expect(signatures.apply(calls)).toBe('whole-signature'); expect(calls[0].thought_signature).toBe('tool-signature');
        const complete = new OpenRouterSignatures(); complete.accept([{ type: 'reasoning.encrypted', data: 'whole' }, { type: 'reasoning.encrypted', id: call.id, data: 'tool' }]);
        const completeCalls = [structuredClone(call)]; expect(complete.apply(completeCalls)).toBe('whole'); expect(completeCalls[0].thought_signature).toBe('tool');
    });
    test.each(['not-array', 'index', 'id-conflict', 'oversized', 'alias-conflict'])('rejects malformed encrypted details (%s)', mode => {
        const signatures = new OpenRouterSignatures();
        expect(() => {
            if (mode === 'not-array') return signatures.accept({});
            if (mode === 'index') return signatures.accept([{ type: 'reasoning.encrypted', index: -1, data: 'x' }]);
            if (mode === 'oversized') return signatures.accept([{ type: 'reasoning.encrypted', data: 'x'.repeat(65_537) }]);
            signatures.accept([{ type: 'reasoning.encrypted', id: call.id, data: 'x' }]);
            if (mode === 'id-conflict') signatures.accept([{ type: 'reasoning.encrypted', id: 'call_other', data: 'y' }]);
            else signatures.apply([{ ...call, signature: 'different' }]);
        }).toThrow(/OpenRouter/);
    });
    test('constructs Azure deployment/version, DeepSeek beta catalog and Google publisher endpoints without credential query parameters', () => {
        const settings = { azure_deployment_name: 'deployment-1', azure_api_version: '2025-01-01-preview' };
        expect(providerEndpoint('azure_openai', 'https://azure.example/ignored/path', '', false, undefined, settings)).toBe('https://azure.example/openai/deployments/deployment-1/chat/completions?api-version=2025-01-01-preview');
        expect(providerModelCatalog('azure_openai', 'https://azure.example', undefined, settings)).toBe('https://azure.example/openai/models?api-version=2025-01-01-preview');
        expect(providerModelCatalog('deepseek', 'https://api.deepseek.com/beta')).toBe('https://api.deepseek.com/models');
        expect(providerEndpoint('vertexai', 'https://vertex.example/v1/publishers/google', 'gemini-model', true)).toBe('https://vertex.example/v1/publishers/google/models/gemini-model:streamGenerateContent?alt=sse');
    });
    test.each([{ azure_deployment_name: '../escape' }, { azure_deployment_name: 'valid', azure_api_version: '2025?key=secret' }])('rejects invalid Azure deployment/version (%j)', settings => expect(() => providerEndpoint('azure_openai', 'https://azure.example', '', false, undefined, settings)).toThrow(/Azure/));
    test.each(['https://user:secret@example.test', 'https://example.test?key=secret', 'file:///data'])('rejects secret-bearing or non-HTTP base URLs (%s)', base => expect(() => providerBase('xai', {}, base)).toThrow(/HTTP/));
});
