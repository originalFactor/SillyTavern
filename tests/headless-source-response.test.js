import fs from 'node:fs';
import vm from 'node:vm';
import { extractSourceQuietReasoning, sourceCompletionJson, sourceCompletionResponse, sourceCompletionText } from '../dist/src/headless/source-response.js';

const authority = fs.readFileSync(new URL('../compat-source/upstream/scripts/reasoning.js', import.meta.url), 'utf8');
const extract = authority.match(/export function extractReasoningFromData\(data, \{[\s\S]*?\n\}(?=\r?\n)/)[0].replace('export ', '');
const sources = ['openai', 'azure_openai', 'custom', 'deepseek', 'xai', 'openrouter', 'claude', 'makersuite', 'vertexai'];
const chat_completion_sources = Object.fromEntries(sources.map(source => [source.toUpperCase(), source]));
function sourceReasoning(response, source, showThoughts) {
    const google = source === 'makersuite' || source === 'vertexai';
    const data = google ? { responseContent: response.candidates?.[0]?.content } : response;
    return vm.runInNewContext(`${extract}\nextractReasoningFromData(data)`, { data, main_api: 'openai', oai_settings: { show_thoughts: showThoughts, chat_completion_source: source }, chat_completion_sources });
}

const envelopes = [
    ['both message fields', { choices: [{ message: { reasoning_content: 'Content thought', reasoning: 'Other thought' } }] }],
    ['empty primary reasoning', { choices: [{ message: { reasoning_content: '', reasoning: 'Other thought' } }] }],
    ['empty alternate reasoning', { choices: [{ message: { reasoning_content: 'Content thought', reasoning: '' } }] }],
    ['null primary reasoning', { choices: [{ message: { reasoning_content: null, reasoning: 'Other thought' } }] }],
    ['only alternate reasoning', { choices: [{ message: { reasoning: 'Other thought' } }] }],
    ['no message reasoning', { choices: [{ reasoning: 'Choice is not a message', message: { content: 'Answer' } }] }],
    ['Claude thinking blocks', { content: [{ type: 'thinking', thinking: 'First' }, { type: 'text', text: 'Answer' }, { type: 'thinking', thinking: '' }, { type: 'thinking', thinking: 'Last' }] }],
    ['Google thought parts', { candidates: [{ content: { parts: [{ thought: true, text: 'First' }, { text: 'Answer' }, { thought: false, text: 'Not thought' }, { thought: true, text: '' }, { thought: true, text: 'Last' }] } }] }],
];

describe('source-visible quiet reasoning over retained native envelopes', () => {
    test.each(sources.flatMap(source => envelopes.map(([name, response]) => [source, name, response])))('%s / %s preserves actual upstream visibility, block separators and nullish precedence', (source, _name, response) => {
        const before = JSON.stringify(response);
        for (const showThoughts of [true, false]) {
            expect(extractSourceQuietReasoning(response, source, showThoughts)).toBe(sourceReasoning(response, source, showThoughts));
        }
        expect(JSON.stringify(response)).toBe(before);
    });
    test.each(['custom', 'deepseek', 'xai', 'openrouter'])('%s rejects consumed non-text reasoning without replayable failure', source => {
        const response = { choices: [{ message: { reasoning_content: { bad: true }, reasoning: ['bad'] } }] };
        expect(() => extractSourceQuietReasoning(response, source, true)).toThrow(expect.objectContaining({ status: 502, code: 'unknown' }));
        expect(extractSourceQuietReasoning(response, source, false)).toBe('');
    });
    test.each(['deepseek', 'xai'])('%s does not consume the unsupported alternate field', source => {
        const response = { choices: [{ message: { reasoning: { not: 'a string' } } }] };
        expect(extractSourceQuietReasoning(response, source, true)).toBe('');
    });
    test('Google follows the source first candidate, even when the native primary is elsewhere', () => {
        const response = { candidates: [{ index: 1, content: { parts: [{ thought: true, text: 'Other candidate' }] } }, { index: 0, content: { parts: [{ thought: true, text: 'Primary candidate' }] } }] };
        expect(extractSourceQuietReasoning(response, 'makersuite', true)).toBe(sourceReasoning(response, 'makersuite', true));
    });
});

describe('source proxy response and visible text boundaries', () => {
    test.each(['makersuite', 'vertexai'])('%s wraps first candidate and preserves source blank separators without mutating native output', source => {
        const content = { parts: [{ text: 'First' }, { thought: true, text: 'Hidden' }, { text: '' }, { text: 'Last' }] };
        const response = { candidates: [{ index: 1, content, finishReason: 'STOP' }, { index: 0, content: { parts: [{ text: 'Native primary' }] } }], usageMetadata: { totalTokenCount: 3 } };
        const before = JSON.stringify(response), text = sourceCompletionText(response, source, 'Native primary');
        expect(text).toBe('First\n\n\n\nLast');
        expect(sourceCompletionResponse(response, source, text)).toEqual({ choices: [{ message: { content: text } }], responseContent: content });
        expect(JSON.stringify(response)).toBe(before);
    });
    test.each([
        [[{ type: 'text', text: 'First' }, { type: 'text', text: 'Last' }], 'First'],
        [[{ type: 'thinking', thinking: 'Hidden' }, { type: 'text', text: 'First' }, { type: 'text', text: 'Last' }], ''],
    ])('Claude raw data exposes first block but message extraction uses every text block: %j', (content, proxyText) => {
        const response = { content, stop_reason: 'end_turn' };
        const text = sourceCompletionText(response, 'claude', 'FirstLast');
        expect(text).toBe('First\n\nLast');
        expect(sourceCompletionResponse(response, 'claude', text)).toEqual({ choices: [{ message: { content: proxyText } }], content });
    });
    test.each(['openai', 'custom', 'azure_openai', 'openrouter', 'deepseek', 'xai'])('%s retains its actual compatible envelope by identity', source => {
        const response = { id: 'retained', choices: [{ message: { content: 'Native text' } }], opaque: { kept: true } };
        expect(sourceCompletionText(response, source, 'Native text')).toBe('Native text');
        expect(sourceCompletionResponse(response, source, 'Native text')).toBe(response);
    });
    test.each([
        { candidates: [] },
        { candidates: [{ content: { parts: [{ thought: true, text: 'Hidden only' }] } }] },
        { candidates: [{ content: { parts: [{ text: { malformed: true } }] } }] },
        { candidates: [{ content: { parts: [null] } }] },
        { candidates: [{ index: 1, content: { parts: [{ text: 'Unterminated source candidate' }] } }, { index: 0, content: { parts: [{ text: 'Validated native primary' }] }, finishReason: 'STOP' }] },
        { candidates: [{ index: 1, content: { parts: [{ functionCall: { name: 'Unadmitted', args: {} } }, { text: 'Visible' }] }, finishReason: 'STOP' }] },
    ])('Google fails source extraction without turning malformed or thought-only output into success: %j', response => {
        expect(() => sourceCompletionText(response, 'makersuite', 'Retained native output')).toThrow(expect.objectContaining({ status: 502, code: 'unknown' }));
    });
    test.each([false, true])('schema uses source Google separators instead of concatenated wire text (returnInvalid=%s)', returnInvalid => {
        const response = { candidates: [{ content: { parts: [{ text: '1' }, { text: '2' }] } }] };
        expect(sourceCompletionJson(response, 'makersuite', '12', returnInvalid)).toBe(returnInvalid ? '1\n\n2' : '{}');
    });
    test.each([false, true])('Claude schema reads tool input rather than plain JSON text (returnInvalid=%s)', returnInvalid => {
        expect(sourceCompletionJson({ content: [{ type: 'text', text: '{"wrong":true}' }] }, 'claude', '{"wrong":true}', returnInvalid)).toBe('{}');
        expect(sourceCompletionJson({ content: [{ type: 'tool_use', input: { answer: 7 } }] }, 'claude', '{"answer":7}', returnInvalid)).toBe('{"answer":7}');
    });
});

describe('Perplexity source schema reasoning removal', () => {
    const enabled = { reasoning: { auto_parse: true, prefix: '<think>', suffix: '</think>' }, trim_spaces: true };
    const literal = { reasoning: { auto_parse: true, prefix: '[.*\n{{incglobalvar::marker}}]', suffix: '($)\n\\done' }, trim_spaces: true };
    test.each([
        ['leading multiline block', ' \t\n<think>first\nsecond<think>nested</think> { "answer": true } ', enabled, '{"answer":true}', '{"answer":true}'],
        ['literal multiline markers', `\n${literal.reasoning.prefix}hidden\n${literal.reasoning.prefix}again${literal.reasoning.suffix} { "answer": true }`, literal, '{"answer":true}', '{"answer":true}'],
        ['first block only', '<think>first</think><think>second</think>{"answer":true}', enabled, '{}', '<think>first</think><think>second</think>{"answer":true}'],
        ['first closing delimiter only', '<think>first</think>second</think>{"answer":true}', enabled, '{}', '<think>first</think>second</think>{"answer":true}'],
        ['missing opening marker', '{"answer":true}', enabled, '{"answer":true}', '{"answer":true}'],
        ['incomplete block', '<think>unfinished {"answer":true}', enabled, '{}', '<think>unfinished {"answer":true}'],
        ['nonleading block', 'visible<think>hidden</think>{"answer":true}', enabled, '{}', 'visible<think>hidden</think>{"answer":true}'],
        ['whitespace in opening marker', ' \n [think]hidden[/think] {"answer":true}', { reasoning: { auto_parse: true, prefix: ' [think]', suffix: '[/think]' } }, '{"answer":true}', '{"answer":true}'],
        ['auto parsing disabled', '<think>hidden</think>{"answer":true}', { ...enabled, reasoning: { ...enabled.reasoning, auto_parse: false } }, '{}', '<think>hidden</think>{"answer":true}'],
        ['missing settings', '<think>hidden</think>{"answer":true}', undefined, '{}', '<think>hidden</think>{"answer":true}'],
        ['empty prefix', '<think>hidden</think>{"answer":true}', { reasoning: { auto_parse: true, prefix: '', suffix: '</think>' } }, '{}', '<think>hidden</think>{"answer":true}'],
        ['missing suffix', '<think>hidden</think>{"answer":true}', { reasoning: { auto_parse: true, prefix: '<think>' } }, '{}', '<think>hidden</think>{"answer":true}'],
        ['trim enabled', '<think>hidden</think>\u00a0{"answer":true}\ufeff', enabled, '{"answer":true}', '{"answer":true}'],
        ['trim disabled', '<think>hidden</think>\u00a0{"answer":true}\ufeff', { ...enabled, trim_spaces: false }, '{}', '<think>hidden</think>\u00a0{"answer":true}\ufeff'],
        ['no block does not trim', '\u00a0{"answer":true}\ufeff', enabled, '{}', '\u00a0{"answer":true}\ufeff'],
        ['false', '<think>hidden</think> false ', enabled, 'false', '<think>hidden</think> false '],
        ['zero', '<think>hidden</think> 0 ', enabled, '0', '<think>hidden</think> 0 '],
        ['empty string', '<think>hidden</think> "" ', enabled, '""', '<think>hidden</think> "" '],
        ['null', '<think>hidden</think> null ', enabled, '{}', '<think>hidden</think> null '],
        ['invalid JSON', '<think>{{setglobalvar::reasoning::no}}</think>{{setvar::answer::no}}not JSON', enabled, '{}', '<think>{{setglobalvar::reasoning::no}}</think>{{setvar::answer::no}}not JSON'],
        ['macros stay literal', '<think>hidden</think>{"answer":"{{setvar::answer::no}}"}', enabled, '{"answer":"{{setvar::answer::no}}"}', '{"answer":"{{setvar::answer::no}}"}'],
    ])('%s preserves source parsing and original raw invalid output', (_name, text, powerUser, expected, invalidExpected) => {
        const response = { choices: [{ message: { content: text } }] }, before = JSON.stringify(response);
        expect(sourceCompletionJson(response, 'perplexity', text, false, powerUser)).toBe(expected);
        expect(sourceCompletionJson(response, 'perplexity', text, true, powerUser)).toBe(invalidExpected);
        expect(JSON.stringify(response)).toBe(before);
    });
    test.each(['openai', 'custom', 'openrouter', 'deepseek', 'xai', 'azure_openai'])('%s does not consume the Perplexity reasoning template', source => {
        const text = '<think>hidden</think>{"answer":true}';
        expect(sourceCompletionJson({}, source, text, false, enabled)).toBe('{}');
        expect(sourceCompletionJson({}, source, text, true, enabled)).toBe(text);
    });
});
