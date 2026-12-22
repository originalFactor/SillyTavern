import fs from 'node:fs';
import ts from 'typescript';
import { describe, expect, jest, test } from '@jest/globals';
import { AbstractEventTarget, SlashCommandAbortController, SlashCommandAbortSignal } from '../dist/src/headless/slash-runtime/index.js';

const source = fs.readFileSync(new URL('../src/headless/extension-runtime/compatibility.ts', import.meta.url), 'utf8');
const implementation = {};
new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(implementation);
const install = new Function(`return (${implementation.installExtensionCompatibility.toString()});`)();
const modules = install(globalThis, { unsupported: name => { throw Error(name); } });

describe.each([
    ['native', { AbstractEventTarget, SlashCommandAbortController, SlashCommandAbortSignal }],
    ['serialized browser', { ...modules['/scripts/slash-commands/AbstractEventTarget.js'], ...modules['/scripts/slash-commands/SlashCommandAbortController.js'] }],
])('%s source Slash events', (_name, types) => {
    test('updates its own source signal before synchronous listeners, including repeated abort and resume after abort', () => {
        const controller = new types.SlashCommandAbortController(), other = new types.SlashCommandAbortController(), seen = [];
        expect(controller).toBeInstanceOf(types.AbstractEventTarget);
        expect(controller.signal).toBeInstanceOf(types.SlashCommandAbortSignal);
        expect(controller.signal).not.toBe(other.signal);
        expect(controller.signal).toEqual({ isQuiet: false, paused: false, aborted: false, reason: null });
        const signal = controller.signal;
        for (const type of ['abort', 'pause', 'continue']) controller.addEventListener(type, event => seen.push({ type: event.type, target: event.target, ...signal }));
        controller.pause('wait'); controller.abort('quiet', true); controller.continue(); controller.abort('again');
        expect(controller.signal).toBe(signal);
        expect(other.signal.reason).toBeNull();
        expect(seen).toEqual([
            { type: 'pause', target: null, isQuiet: false, paused: true, aborted: false, reason: 'wait' },
            { type: 'abort', target: null, isQuiet: true, paused: true, aborted: true, reason: 'quiet' },
            { type: 'continue', target: null, isQuiet: true, paused: false, aborted: true, reason: 'No reason.' },
            { type: 'abort', target: null, isQuiet: false, paused: false, aborted: true, reason: 'again' },
        ]);
    });
    test('keeps duplicates, ignores once and capture, removes only the first match and always returns true', () => {
        const target = new types.AbstractEventTarget(), receivers = [];
        const listener = jest.fn(function (event) { receivers.push(this); event.preventDefault(); });
        target.addEventListener('probe', listener, { once: true, capture: true });
        target.addEventListener('probe', listener, false);
        const first = new Event('probe', { cancelable: true });
        expect(target.dispatchEvent(first)).toBe(true); expect(first.defaultPrevented).toBe(true);
        expect(target.dispatchEvent(new Event('probe', { cancelable: true }))).toBe(true);
        expect(listener).toHaveBeenCalledTimes(4);
        expect(receivers).toEqual([undefined, undefined, undefined, undefined]);
        target.removeEventListener('probe', listener, false);
        target.dispatchEvent(new Event('probe')); expect(listener).toHaveBeenCalledTimes(5);
        target.removeEventListener('probe', listener, true);
        target.removeEventListener('probe', listener);
        expect(target.dispatchEvent(new Event('probe'))).toBe(true); expect(listener).toHaveBeenCalledTimes(5);
    });
    test('propagates listener exceptions synchronously after the signal change and stops later listeners', () => {
        const controller = new types.SlashCommandAbortController(), later = jest.fn(), failure = Error('source listener failed');
        controller.addEventListener('pause', () => { throw failure; }); controller.addEventListener('pause', later);
        expect(() => controller.pause('already paused')).toThrow(failure);
        expect(controller.signal).toMatchObject({ paused: true, reason: 'already paused' });
        expect(later).not.toHaveBeenCalled();
    });
    test('visits the live listener array when a preceding callback removes another listener', () => {
        const target = new types.AbstractEventTarget(), seen = [];
        const removed = () => seen.push('removed');
        target.addEventListener('probe', () => { seen.push('first'); target.removeEventListener('probe', removed); });
        target.addEventListener('probe', removed); target.addEventListener('probe', () => seen.push('last'));
        target.dispatchEvent(new Event('probe')); expect(seen).toEqual(['first', 'last']);
    });
    test('defers listeners appended during dispatch until a later dispatch', () => {
        const target = new types.AbstractEventTarget(), seen = [];
        const appended = () => seen.push('appended');
        target.addEventListener('probe', () => { seen.push('first'); target.addEventListener('probe', appended); });
        target.addEventListener('probe', () => seen.push('second'));
        target.dispatchEvent(new Event('probe')); expect(seen).toEqual(['first', 'second']);
        target.dispatchEvent(new Event('probe')); expect(seen).toEqual(['first', 'second', 'first', 'second', 'appended']);
    });
});
