import { describe, expect, test } from '@jest/globals';
import { buildAnthropicBody, AnthropicWireDecoder } from '../dist/src/headless/provider-anthropic.js';
import { ProviderSseDecoder } from '../dist/src/headless/provider.js';
import { snapshot } from '../dist/src/headless/generation-store.js';

const body = model => ({ model, messages: [{ role: 'user', content: 'Search this' }], max_tokens: 200, stream: false });
const tool = { type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } };
const schema = { name: 'answer', value: { type: 'object', properties: { answer: { type: 'string' } } } };
const serverUse = { type: 'server_tool_use', id: 'srvtoolu_browser', name: 'web_search', input: { query: 'fixture' } };
const result = { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_browser', content: [{ type: 'web_search_result', url: 'https://example.invalid/evidence', title: 'Fixture evidence', encrypted_content: 'opaque-fixture' }] };
const citedText = { type: 'text', text: 'Evidence found.', citations: [{ type: 'web_search_result_location', url: 'https://example.invalid/evidence', title: 'Fixture evidence' }] };
const message = (content, stop_reason = 'end_turn') => ({ type: 'message', role: 'assistant', content, stop_reason, usage: { input_tokens: 3, output_tokens: 4 } });
const packet = (type, extra = {}) => ({ type, ...extra });
const start = () => packet('message_start', { message: { type: 'message', role: 'assistant', content: [], stop_reason: null, usage: { input_tokens: 3 } } });
const stop = () => [packet('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }), packet('message_stop')];
const sinkFor = () => { const packets = []; return { packets, decoder: new AnthropicWireDecoder(packet => packets.push(packet), { enableWebSearch: true }) }; };
const event = value => `data: ${JSON.stringify(value)}\n\n`;

const searchStream = () => [
    start(),
    packet('content_block_start', { index: 0, content_block: { type: 'server_tool_use', id: 'srvtoolu_browser', name: 'web_search', input: {} } }),
    packet('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"fixture"}' } }),
    packet('content_block_stop', { index: 0 }),
    packet('content_block_start', { index: 1, content_block: result }),
    packet('content_block_stop', { index: 1 }),
    packet('content_block_start', { index: 2, content_block: { type: 'text', text: 'Evidence ' } }),
    packet('content_block_delta', { index: 2, delta: { type: 'text_delta', text: 'found.' } }),
    packet('content_block_delta', { index: 2, delta: { type: 'citations_delta', citation: citedText.citations[0] } }),
    packet('content_block_stop', { index: 2 }),
    ...stop(),
];

describe('Anthropic hosted web search', () => {
    test('injects the hosted tool only for Source-supported model families and preserves normal/schema tools', () => {
        for (const model of ['claude-3-5-sonnet', 'claude-3-7-sonnet', 'claude-opus-4-7', 'claude-opus-4-8', 'claude-fable-5-1', 'claude-sonnet-5']) {
            expect(buildAnthropicBody(body(model), { enableWebSearch: true }).tools[0]).toEqual({ type: 'web_search_20250305', name: 'web_search' });
        }
        for (const model of ['claude-3-0-haiku', 'claude-3-4-sonnet', 'other']) {
            expect(buildAnthropicBody(body(model), { enableWebSearch: true })).not.toHaveProperty('tools');
        }
        const withTools = buildAnthropicBody({ ...body('claude-3-5-sonnet'), tools: [tool], tool_choice: { type: 'function', function: { name: 'lookup' } } }, { enableWebSearch: true, jsonSchema: schema });
        expect(withTools.tools.map(item => item.name)).toEqual(['web_search', 'lookup', 'answer']);
        expect(withTools.tool_choice).toEqual({ type: 'tool', name: 'answer' });
    });

    test('decodes one-shot hosted search and cited text without client tool proposals', () => {
        const { decoder, packets } = sinkFor();
        decoder.oneShot(message([serverUse, result, citedText]));
        expect(packets.filter(item => item.usage).at(-1)).toEqual({ usage: { input_tokens: 3, output_tokens: 4, prompt_tokens: 3, completion_tokens: 4 } });
        expect(packets.filter(item => item.choices?.[0]?.delta?.content).map(item => item.choices[0].delta.content).join('')).toBe('Evidence found.');
        expect(packets.flatMap(item => item.citations ?? [])).toEqual(citedText.citations);
        expect(packets.some(item => item.choices?.[0]?.delta?.tool_calls)).toBe(false);
        expect(packets.at(-1)).toEqual({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    });

    test('decodes SSE search blocks and subsequent text as hosted activity', () => {
        const { decoder, packets } = sinkFor();
        for (const item of searchStream()) decoder.push(event(item));
        decoder.push('', true);
        expect(packets.filter(item => item.choices?.[0]?.delta?.content).map(item => item.choices[0].delta.content).join('')).toBe('Evidence found.');
        expect(packets.flatMap(item => item.citations ?? [])).toEqual(citedText.citations);
        expect(packets.some(item => item.choices?.[0]?.delta?.tool_calls)).toBe(false);
        expect(packets.at(-1).choices[0].finish_reason).toBe('stop');
        expect(packets.flatMap(item => item.citations ?? [])).toEqual(citedText.citations);
    });

    test.each([false, true])('preserves a completed hosted search error as text, not a local tool or retry (stream=%s)', streaming => {
        const { decoder, packets } = sinkFor();
        const content = [serverUse, { ...result, content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } }, { type: 'text', text: 'Search unavailable.' }];
        if (streaming) {
            const frames = [start(), ...content.flatMap((content_block, index) => [packet('content_block_start', { index, content_block }), packet('content_block_stop', { index })]), ...stop()];
            decoder.push(frames.map(event).join(''), true);
        } else decoder.oneShot(message(content));
        expect(packets.flatMap(value => value.choices ?? []).map(choice => choice.delta.content ?? '').join('')).toBe('Search unavailable.');
        expect(packets.at(-1).choices[0].finish_reason).toBe('stop');
        expect(packets.some(value => value.choices?.[0]?.delta.tool_calls)).toBe(false);
    });

    test.each([false, true])('never treats hosted pause_turn as a resumable success (stream=%s)', streaming => {
        const { decoder, packets } = sinkFor();
        const content = [serverUse, result, citedText];
        const execute = () => {
            if (streaming) {
                const frames = [start(), ...content.flatMap((content_block, index) => [packet('content_block_start', { index, content_block }), packet('content_block_stop', { index })]), packet('message_delta', { delta: { stop_reason: 'pause_turn' } }), packet('message_stop')];
                decoder.push(frames.map(event).join(''), true);
            } else decoder.oneShot(message(content, 'pause_turn'));
        };
        expect(execute).toThrow(expect.objectContaining({ code: 'unknown' }));
        expect(packets.flatMap(value => value.choices ?? []).map(choice => choice.delta.content ?? '').join('')).toBe('Evidence found.');
        expect(packets.flatMap(value => value.choices ?? []).some(choice => choice.finish_reason)).toBe(false);
    });

    test.each([
        ['server search when disabled', [serverUse, result]],
        ['result with wrong search id', [serverUse, { ...result, tool_use_id: 'other' }]],
        ['malformed result entry', [serverUse, { ...result, content: [{ type: 'web_search_result', title: 'missing URL' }] }]],
        ['search without result', [serverUse]],
    ])('rejects %s rather than completing successfully', (_name, content) => {
        const decoder = new AnthropicWireDecoder(() => {}, { enableWebSearch: _name !== 'server search when disabled' });
        expect(() => decoder.oneShot(message(content))).toThrow();
    });

    test('retains redacted citation metadata in the public generation snapshot', () => {
        const record = {
            requestId: 'request-1', clientRequestId: 'client-1', characterId: 'Ada.png', chatId: 'chat-1', type: 'normal',
            status: 'running', seq: 0, text: '', reasoning: '', events: [], subscribers: new Set(), controller: new AbortController(),
            heartbeat: null, createdAt: Date.now(), error: null, cancelOutcome: null, committed: false,
        };
        const provider = new ProviderSseDecoder(record, ['private-secret'], 'claude');
        const anthropic = new AnthropicWireDecoder(packet => provider.acceptPacket(packet), { enableWebSearch: true });
        const cited = { ...citedText, citations: [{ type: 'web_search_result_location', url: 'https://example.invalid/evidence?key=private-secret', title: 'Source private-secret', cited_text: 'Quoted private-secret text', start_char_index: 0, end_char_index: 7 }] };
        anthropic.oneShot(message([serverUse, result, cited]));
        expect(snapshot(record).citations).toEqual([{
            url: 'https://example.invalid/evidence?key=[redacted]', title: 'Source [redacted]', citedText: 'Quoted [redacted] text', startCharIndex: 0, endCharIndex: 7,
        }]);
    });

    test('rejects credential-bearing citation URLs', () => {
        const provider = new ProviderSseDecoder({ status: 'running', text: '', reasoning: '' }, [], 'claude');
        expect(() => provider.acceptPacket({ citations: [{ type: 'web_search_result_location', url: 'https://user:pass@example.invalid/' }] })).toThrow(expect.objectContaining({ code: 'unknown' }));
    });

    test('ignores citation fields from other providers', () => {
        const provider = new ProviderSseDecoder({ status: 'running', text: '', reasoning: '' }, [], 'openai');
        provider.acceptPacket({ citations: [{ type: 'web_search_result_location', url: 'https://example.invalid/' }] });
        expect(provider.record.citations).toBeUndefined();
    });

    test('rejects citation payloads beyond the aggregate metadata bound', () => {
        const provider = new ProviderSseDecoder({ status: 'running', text: '', reasoning: '' }, [], 'claude');
        const citations = Array.from({ length: 33 }, (_, index) => ({ type: 'web_search_result_location', url: `https://example.invalid/${index}`, cited_text: 'x'.repeat(8192) }));
        expect(() => provider.acceptPacket({ citations })).toThrow(expect.objectContaining({ code: 'unknown' }));
    });

    test('rejects interrupted or invalid-index SSE search blocks', () => {
        const interrupted = new AnthropicWireDecoder(() => {}, { enableWebSearch: true });
        interrupted.push(event(start()));
        interrupted.push(event(packet('content_block_start', { index: 0, content_block: serverUse })));
        expect(() => interrupted.push('', true)).toThrow();
        const indexed = new AnthropicWireDecoder(() => {}, { enableWebSearch: true });
        indexed.push(event(start()));
        expect(() => indexed.push(event(packet('content_block_start', { index: 1, content_block: serverUse })))).toThrow();
    });
});
