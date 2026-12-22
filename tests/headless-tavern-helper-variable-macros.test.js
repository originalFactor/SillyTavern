import { describe, expect, test } from '@jest/globals';
import { applyNativeVariableMacros } from '../dist/src/headless/tavern-helper-variable-macros.js';

const format = (text, variables, context = {}) => applyNativeVariableMacros(text, context, () => 1, option => variables[option.type]);

describe('source variable macro formatting', () => {
    test.each(['message', 'chat', 'character', 'preset', 'global'])('reads %s paths and omits nested $ fields without changing variables', scope => {
        const value = { tree: { word: 'alpha', nested: { keep: 2, $private: 3 }, list: [{ keep: true, $private: 4 }], $private: 5 }, 'a&b': 'escaped' };
        const before = structuredClone(value);
        const input = `{{get_${scope}_variable::tree}}|{{get_${scope}_variable::a&amp;b}}|{{get_${scope}_variable::missing}}`;
        expect(format(input, { [scope]: value })).toBe('{"word":"alpha","nested":{"keep":2},"list":[{"keep":true}]}|escaped|null');
        expect(value).toEqual(before);
    });

    test('preserves source YAML quoting, multiline indentation and adjacent format macros', () => {
        const variables = { global: { item: { word: 'alpha', count: 2 }, line: 'one\ntwo', first: 'A', second: 'B\nC' } };
        expect(format('P: {{format_global_variable::item}}', variables)).toBe('P: word: alpha\n   count: 2');
        expect(format('Q: {{format_global_variable_quoted::item}}', variables)).toBe('Q: word: "alpha"\n   count: 2');
        expect(format('L: {{format_global_variable::line}}', variables)).toBe('L: one\n   two');
        expect(format('{{format_global_variable::first}}|{{format_global_variable::second}}', variables)).toBe('A|B\n  C');
    });

    test.each(['message', 'chat', 'character', 'preset', 'global'])('formats quoted string values for the %s scope', scope => {
        const value = { item: { word: 'alpha' } };
        expect(format(`Value: {{format_${scope}_variable_quoted::item}}`, { [scope]: value })).toBe('Value: word: "alpha"');
        expect(value).toEqual({ item: { word: 'alpha' } });
    });

    test('uses the message context or latest row with variable data rather than latest non-system row', () => {
        const rows = [{ value: 'selected swipe' }, { value: 'system variables' }, {}];
        const render = context => applyNativeVariableMacros('{{get_message_variable::value}}', context, () => 1, option => rows[option.message_id]);
        expect(render({})).toBe('system variables');
        expect(render({ message_id: 0 })).toBe('selected swipe');
        expect(render({ message_id: 2 })).toBe('null');
    });

    test('retains source scope-case behavior and leaves ordinary text untouched without a variable reader', () => {
        expect(applyNativeVariableMacros('ordinary text', {}, () => -1)).toBe('ordinary text');
        expect(format('{{GET_GLOBAL_VARIABLE::item}}', { global: { item: 'not selected' } })).toBe('null');
        expect(() => applyNativeVariableMacros('{{get_global_variable::item}}', {}, () => -1)).toThrow('bound variable owner');
    });

    test('rejects oversized expansion and excessive same-line nesting without truncation or stack overflow', () => {
        expect(() => format('{{get_global_variable::item}}'.repeat(9), { global: { item: 'x'.repeat(1024 * 1024) } })).toThrow('no output was truncated');
        expect(() => format('{{format_global_variable::item}}'.repeat(4097), { global: { item: 'x' } })).toThrow('nesting exceeds');
    });
});
