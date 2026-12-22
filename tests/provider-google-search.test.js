import { describe, expect, test } from '@jest/globals';
import { buildGoogleBody, GoogleWireDecoder } from '../dist/src/headless/provider-google.js';

const search = { enableWebSearch: true };
const request = (model = 'gemini-2.5-flash', extra = {}) => ({ model, max_tokens: 256, messages: [{ role: 'user', content: 'Question' }], ...extra });
const tool = name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: { q: { type: 'string' } } } } });
const schema = { name: 'answer', value: { type: 'object', properties: { answer: { type: 'string' } } } };
const sse = packet => `data: ${JSON.stringify(packet)}\n\n`;
const usageMetadata = { promptTokenCount: 8, candidatesTokenCount: 5, totalTokenCount: 13, toolUsePromptTokenCount: 2 };
const groundingMetadata = {
    webSearchQueries: ['Question'],
    searchEntryPoint: { renderedContent: '<div>Search suggestions, not response text</div>' },
    groundingChunks: [{ web: { uri: 'https://example.invalid/source', title: 'Source title, not response text' } }],
    groundingSupports: [{ segment: { startIndex: 0, endIndex: 20, text: 'Grounded answer [1].' }, groundingChunkIndices: [0], confidenceScores: [0.99] }],
    retrievalMetadata: { googleSearchDynamicRetrievalScore: 0.9 },
};
const reply = () => ({
    candidates: [{
        index: 0,
        content: { role: 'model', parts: [{ text: 'Grounded ' }, { text: 'answer [1].' }] },
        groundingMetadata: structuredClone(groundingMetadata),
        citationMetadata: { citationSources: [{ startIndex: 0, endIndex: 20, uri: 'https://example.invalid/source' }] },
        finishReason: 'STOP',
    }],
    usageMetadata: { ...usageMetadata },
});
function decoder() {
    const packets = [];
    return { packets, wire: new GoogleWireDecoder(packet => packets.push(packet), search) };
}
const choices = packets => packets.flatMap(packet => packet.choices ?? []);
const text = packets => choices(packets).map(choice => choice.delta.content ?? '').join('');
const finishes = packets => choices(packets).flatMap(choice => choice.finish_reason ? [choice.finish_reason] : []);
function expectUnknown(action) {
    expect(action).toThrow(expect.objectContaining({ status: 502, code: 'unknown', message: expect.stringContaining('Do not replay automatically.') }));
}
function expectGroundedOutput(packets) {
    expect(text(packets)).toBe('Grounded answer [1].');
    expect(finishes(packets)).toEqual(['stop']);
    expect(packets.filter(packet => packet.usage).at(-1).usage).toEqual({ ...usageMetadata, prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 });
    expect(choices(packets).some(choice => choice.delta.tool_calls)).toBe(false);
    expect(JSON.stringify(packets)).not.toContain('Search suggestions');
    expect(choices(packets).some(choice => choice.delta.content?.includes('Source title'))).toBe(false);
    expect(packets.flatMap(packet => packet.citations ?? [])).toEqual([{
        type: 'web_search_result_location', url: 'https://example.invalid/source', title: 'Source title, not response text',
        cited_text: 'Grounded answer [1].', start_char_index: 0, end_char_index: 20,
    }]);
}

describe('Google source hosted search body', () => {
    test.each([
        'gemini-1.5-pro', 'gemini-1.5-flash', 'gemini-2.0-flash', 'gemini-2.5-pro',
        'gemini-2.5-flash-lite', 'gemini-3.7-flash',
        'gemini-2.0-flash-lite-custom', 'gemini-robotics-er-1.5-preview-001',
        'gemini-2.0-flash-exp', 'gemini-2.0-flash-exp-image-generation',
        'gemini-2.0-flash-preview-image-generation', 'gemini-2.5-flash-image-preview',
        'gemini-2.5-flash-image', 'gemini-3-pro-image', 'gemini-3.1-flash-image',
    ])('uses google_search, including image-capable models in text mode (%s)', model => {
        const body = buildGoogleBody(request(model), search);
        expect(body.tools).toEqual([{ google_search: {} }]);
        expect(body).not.toHaveProperty('toolConfig');
        expect(body.generationConfig).not.toHaveProperty('responseModalities');
        expect(body.generationConfig).not.toHaveProperty('imageConfig');
    });

    test.each([
        'gemini-2.0-flash-lite', 'gemini-2.0-flash-lite-001',
        'gemini-2.0-flash-lite-preview-02-05', 'gemini-robotics-er-1.5-preview',
        'gemma-3-27b-it', 'models/gemma-3-12b-it',
        'learnlm-2.0-flash-experimental', 'models/learnlm-1.5-pro-experimental',
    ])('honors exact source exclusions and Gemma/LearnLM family checks (%s)', model => {
        expect(buildGoogleBody(request(model), search)).not.toHaveProperty('tools');
    });

    test.each([{}, { enableWebSearch: false }])('does not add hosted search without the enabled wire option (%j)', options => {
        expect(buildGoogleBody(request(), options)).not.toHaveProperty('tools');
    });

    test.each([undefined, 'auto', 'required', 'none'])('response schemas coexist with hosted search (tool_choice=%s)', tool_choice => {
        const body = request('gemini-2.5-flash', { tool_choice, tools: [] });
        const options = { ...search, jsonSchema: structuredClone(schema) };
        const originalBody = structuredClone(body), originalOptions = structuredClone(options);
        const result = buildGoogleBody(body, options);
        expect(result.tools).toEqual([{ google_search: {} }]);
        expect(result.generationConfig).toMatchObject({ responseMimeType: 'application/json', responseSchema: schema.value });
        expect(body).toEqual(originalBody); expect(options).toEqual(originalOptions);
    });

    test.each([undefined, 'auto', 'required', 'none', { type: 'function', function: { name: 'lookup' } }])('checks declarations before tool choice and leaves schema/function behavior intact (%j)', tool_choice => {
        const body = request('gemini-2.5-flash', { tools: [tool('lookup'), tool('other')], tool_choice });
        const original = structuredClone(body);
        const result = buildGoogleBody(body, { ...search, jsonSchema: schema });
        if (tool_choice === 'none') expect(result).not.toHaveProperty('tools');
        else expect(result.tools).toEqual([{ function_declarations: (typeof tool_choice === 'object' ? ['lookup'] : ['lookup', 'other']).map(name => ({ name, parameters: tool(name).function.parameters })) }]);
        expect(result.generationConfig).toMatchObject({ responseMimeType: 'application/json', responseSchema: schema.value });
        expect(result).not.toHaveProperty('toolConfig');
        expect(JSON.stringify(result.tools ?? [])).not.toContain('google_search');
        expect(body).toEqual(original);
    });

    test('a client function named google_search stays a declaration, not a hosted tool', () => {
        const result = buildGoogleBody(request('gemini-2.5-flash', { tools: [tool('google_search')] }), search);
        expect(result.tools).toEqual([{ function_declarations: [{ name: 'google_search', parameters: tool('google_search').function.parameters }] }]);
    });

    test('search preserves validated, bounded image input without enabling image generation', () => {
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMfsAAAAASUVORK5CYII=';
        const body = request('gemini-3-pro', { messages: [{ role: 'user', content: [{ type: 'text', text: 'Question' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${png}`, detail: 'high' } }] }] });
        const original = structuredClone(body);
        const result = buildGoogleBody(body, search);
        expect(result.tools).toEqual([{ google_search: {} }]);
        expect(result.contents).toEqual([{ role: 'user', parts: [{ text: 'Question' }, { inlineData: { mimeType: 'image/png', data: png }, mediaResolution: { level: 'media_resolution_high' } }] }]);
        expect(result.generationConfig).not.toHaveProperty('responseModalities');
        expect(body).toEqual(original);
        body.messages[0].content[1].image_url.url = 'https://example.invalid/image.png';
        expect(() => buildGoogleBody(body, search)).toThrow();
    });
});

describe('Google hosted search response decoding', () => {
    test('one-shot grounding keeps source text/usage/terminal output without rendering metadata or client calls', () => {
        const { wire, packets } = decoder();
        const value = reply(), original = structuredClone(value);
        wire.oneShot(value);
        expectGroundedOutput(packets);
        expect(value).toEqual(original);
    });

    test('fragmented SSE accepts grounding-only chunks, a separate finish and post-finish usage', () => {
        const { wire, packets } = decoder();
        const frames = [
            { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Plan', thought: true }, { text: 'Grounded ' }] } }], usageMetadata: { promptTokenCount: 8 } },
            { candidates: [{ index: 0, groundingMetadata: structuredClone(groundingMetadata) }] },
            { candidates: [{ index: 0, content: { parts: [{ text: 'answer [1].', thoughtSignature: 'grounded-signature' }] } }] },
            { candidates: [{ index: 0, groundingMetadata: structuredClone(groundingMetadata), finishReason: 'STOP' }] },
            { usageMetadata: { ...usageMetadata } },
        ];
        const stream = frames.map(sse).join('');
        for (let offset = 0; offset < stream.length; offset += 7) wire.push(stream.slice(offset, offset + 7));
        wire.push('', true);
        expectGroundedOutput(packets);
        expect(choices(packets).map(choice => choice.delta.reasoning_content ?? '').join('')).toBe('Plan');
        expect(choices(packets).filter(choice => choice.delta.reasoning_signature).map(choice => choice.delta.reasoning_signature)).toEqual(['grounded-signature']);
    });

    test.each([false, true])('grounding does not replace explicit MAX_TOKENS terminal semantics (stream=%s)', streaming => {
        const { wire, packets } = decoder();
        const value = reply(); value.candidates[0].finishReason = 'MAX_TOKENS';
        if (streaming) wire.push(sse(value), true); else wire.oneShot(value);
        expect(text(packets)).toBe('Grounded answer [1].'); expect(finishes(packets)).toEqual(['length']);
    });

    test.each([false, true])('grounding metadata and usage cannot complete an interrupted text response (stream=%s)', streaming => {
        const { wire, packets } = decoder();
        const value = reply(); delete value.candidates[0].finishReason;
        if (streaming) { wire.push(sse(value)); expectUnknown(() => wire.push('', true)); }
        else expectUnknown(() => wire.oneShot(value));
        expect(text(packets)).toBe('Grounded answer [1].'); expect(finishes(packets)).toEqual([]);
        expect(packets.find(packet => packet.usage).usage).toMatchObject({ prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 });
    });

    test('does not expose grounding metadata when hosted search was not admitted', () => {
        const packets = [];
        const wire = new GoogleWireDecoder(packet => packets.push(packet));
        wire.oneShot(reply());
        expect(packets.some(packet => packet.citations)).toBe(false);
    });

    test.each([
        { support: { segment: { startIndex: 0, endIndex: 20 }, groundingChunkIndices: [4] } },
        { support: { segment: { startIndex: 20, endIndex: 0 }, groundingChunkIndices: [0] } },
        { support: { segment: { startIndex: 0, endIndex: 1 }, groundingChunkIndices: [0] }, chunk: { web: { uri: 'javascript:alert(1)' } } },
    ])('rejects malformed Google grounding references before observation (%j)', ({ support, chunk }) => {
        const { wire } = decoder();
        const value = reply();
        value.candidates[0].groundingMetadata.groundingSupports = [support.support];
        if (chunk) value.candidates[0].groundingMetadata.groundingChunks = [chunk];
        expectUnknown(() => wire.oneShot(value));
    });

    test('grounding-only candidates and usage trailers do not supply a missing finish reason', () => {
        const { wire, packets } = decoder();
        wire.push(sse({ candidates: [{ index: 0, groundingMetadata }] }) + sse({ usageMetadata }));
        expectUnknown(() => wire.push('', true));
        expect(text(packets)).toBe(''); expect(finishes(packets)).toEqual([]);
    });

    test.each([false, true])('ignores metadata that resembles a function call instead of granting client execution (stream=%s)', streaming => {
        const { wire, packets } = decoder();
        const value = reply();
        value.candidates[0].groundingMetadata.functionCall = { name: 'run_command', args: { command: 'not executable' } };
        if (streaming) wire.push(sse(value), true); else wire.oneShot(value);
        expectGroundedOutput(packets);
        expect(JSON.stringify(packets)).not.toContain('run_command');
    });

    test.each([false, true].flatMap(streaming => ['bad-parts', 'nontext-part', 'image-output', 'unknown-finish', 'blocked-prompt', 'bad-usage'].map(mode => [streaming, mode])))('malformed grounded responses remain unknown (stream=%s, %s)', (streaming, mode) => {
        const { wire } = decoder();
        const value = reply();
        if (mode === 'bad-parts') value.candidates[0].content.parts = {};
        if (mode === 'nontext-part') value.candidates[0].content.parts = [{ text: 7 }];
        if (mode === 'image-output') value.candidates[0].content.parts = [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }];
        if (mode === 'unknown-finish') value.candidates[0].finishReason = 'GROUNDING_COMPLETE';
        if (mode === 'blocked-prompt') value.promptFeedback = { blockReason: 'SAFETY' };
        if (mode === 'bad-usage') value.usageMetadata = [];
        expectUnknown(() => streaming ? wire.push(sse(value), true) : wire.oneShot(value));
    });

    test.each(['malformed-json', 'truncated-json', 'conflicting-finish', 'output-after-finish'])('rejects malformed SSE after a grounded finish instead of silently accepting it (%s)', mode => {
        const { wire } = decoder();
        const tail = mode === 'malformed-json' ? 'data: {\n\n'
            : mode === 'truncated-json' ? 'data: {"candidates":'
                : mode === 'conflicting-finish' ? sse({ candidates: [{ index: 0, finishReason: 'MAX_TOKENS', groundingMetadata }] })
                    : sse({ candidates: [{ index: 0, content: { parts: [{ text: 'Late output' }] }, groundingMetadata }] });
        expectUnknown(() => wire.push(sse(reply()) + tail, true));
    });
});
