import fs from 'node:fs';
import ts from 'typescript';
import { describe, expect, test } from '@jest/globals';
import { SlashCommandParserError, SlashCommandExecutionError } from '../dist/src/headless/slash-runtime/index.js';

const source = fs.readFileSync(new URL('../src/headless/extension-runtime/compatibility.ts', import.meta.url), 'utf8');
const implementation = {};
new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(implementation);
const install = new Function(`return (${implementation.installExtensionCompatibility.toString()});`)();
const modules = install(globalThis, { unsupported: name => { throw Error(name); } });

describe.each([
    ['native', { SlashCommandParserError, SlashCommandExecutionError }],
    ['serialized browser', { ...modules['/scripts/slash-commands/SlashCommandParserError.js'], ...modules['/scripts/slash-commands/SlashCommandExecutionError.js'] }],
])('%s source Slash exceptions', (_name, types) => {
    test('preserves parser constructor order, Error identity and writable source fields', () => {
        const error = new types.SlashCommandParserError('parser detail', '/missing x', 9);
        expect(error).toBeInstanceOf(Error);
        expect(error.constructor).toBe(types.SlashCommandParserError);
        expect(error).not.toBeInstanceOf(types.SlashCommandExecutionError);
        expect(error).toMatchObject({ name: 'Error', message: 'parser detail', text: '/missing x', index: 9, line: 0, column: 9, hint: '0:  /missing x\n            ^^^^^' });
        expect(error).not.toHaveProperty('cause');
        error.text = 'first\nsecond';
        error.index = 7;
        expect(error).toMatchObject({ line: 1, column: 1, hint: '0:  first\n1:  second\n    ^^^^^' });
        expect(Object.getOwnPropertyDescriptor(types.SlashCommandParserError.prototype, 'hint')).toMatchObject({ enumerable: false, configurable: true, set: undefined });
    });

    test.each([Error('cause detail'), 'plain cause', null, undefined])('keeps execution message independent of its cause %p and derives index from mutable start', cause => {
        const error = new types.SlashCommandExecutionError(cause, 'display detail', 'var', 1, 12, 'var missing', '/var missing');
        expect(error).toBeInstanceOf(Error);
        expect(error.constructor).toBe(types.SlashCommandExecutionError);
        expect(error).not.toBeInstanceOf(types.SlashCommandParserError);
        expect(error.cause).toBe(cause);
        expect(error).toMatchObject({ name: 'Error', message: 'display detail', commandName: 'var', start: 1, end: 12, commandText: 'var missing', text: '/var missing', index: 1, line: 0, column: 1, hint: '0:  /var missing\n    ^^^^^' });
        expect(Object.getOwnPropertyDescriptor(error, 'cause')).toMatchObject({ enumerable: false, writable: true, configurable: true });
        error.text = 'first\nsecond';
        error.start = 8;
        error.end = 10;
        error.commandName = 'changed';
        error.commandText = 'co';
        expect(error).toMatchObject({ commandName: 'changed', end: 10, commandText: 'co', index: 8, line: 1, column: 2, hint: '0:  first\n1:  second\n     ^^^^^' });
        expect(Object.hasOwn(error, 'index')).toBe(false);
    });

    test.each([
        ['execution EOF', 'execution', '/var missing', 1, 0, 1, '0:  /var missing\n    ^^^^^'],
        ['execution before newline', 'execution', '/var missing |\n/pass never', 1, 0, 1, '0:  /var missing \n    ^^^^^'],
        ['three preceding boundaries', 'execution', '/pass 0 |\n/pass 1 |\n/pass 2 |\n/var missing', 31, 3, 1, '1:  /pass 1 |\n2:  /pass 2 |\n3:  /var missing\n    ^^^^^'],
        ['parser EOF', 'parser', '/missing x', 9, 0, 9, '0:  /missing x\n            ^^^^^'],
        ['parser before newline', 'parser', '/missing x\n/pass never', 9, 0, 9, '0:  /missing \n            ^^^^^'],
        ['number alignment and tabs', 'execution', `${Array.from({ length: 10 }, (_, index) => `/pass ${index} |`).join('\n')}\n\t/var "missing\tkey"`, 102, 10, 2, ' 8:  /pass 8 |\n 9:  /pass 9 |\n10:      /var "missing    key"\n            ^^^^^'],
    ])('matches source live hint getters for %s', (_label, type, text, index, line, column, hint) => {
        const error = type === 'parser'
            ? new types.SlashCommandParserError('detail', text, index)
            : new types.SlashCommandExecutionError(null, 'detail', 'var', index, text.length, text.slice(index), text);
        expect(error.line).toBe(line);
        expect(error.column).toBe(column);
        expect(error.hint).toBe(hint);
    });

    test.each(['parser', 'execution'])('keeps %s source text complete while limiting the forward hint scan to 10000 characters', type => {
        const text = `/var "${'x'.repeat(20000)}"`;
        const error = type === 'parser'
            ? new types.SlashCommandParserError('detail', text, 1)
            : new types.SlashCommandExecutionError(null, 'detail', 'var', 1, text.length, text.slice(1), text);
        expect(error.text).toBe(text);
        expect(error.hint).toBe(`0:  ${text.slice(0, 10000)}\n    ^^^^^`);
    });
});
