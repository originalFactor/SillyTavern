import { describe, expect, test } from '@jest/globals';
import { SourceChatIgnoreState } from '../dist/src/headless/source-chat-ignore.js';
import { detachBoundedJson } from '../dist/src/headless/contract.js';

const ignore = Symbol.for('ignore');
const active = () => {};
const messages = () => [{ name: 'Aria', mes: 'First', extra: { opaque: true } }, { name: 'Reader', is_user: true, mes: 'Second' }];

describe('native transient ignored messages', () => {
    test('shares the symbol across detached script drafts but never serializes it', () => {
        const state = new SourceChatIgnoreState(), stored = messages(), first = structuredClone(stored), second = structuredClone(stored);
        const bindFirst = state.bind(first, active), bindSecond = state.bind(second, active);
        bindFirst(); bindSecond();
        first[0].extra[ignore] = 'yes';
        expect(second[0].extra[ignore]).toBe('yes');
        expect(state.collect(stored)).toEqual([0]);
        expect(detachBoundedJson(first, 4096, 'Chat', true, undefined, ignore)).toEqual(stored);
        expect(JSON.parse(JSON.stringify(first))).toEqual(stored);
        second[0].extra[ignore] = false;
        expect(first[0].extra[ignore]).toBe(false);
        expect(state.collect(stored)).toEqual([]);
        first[0].extra[ignore] = 1;
        delete first[0].extra[ignore];
        expect(second[0].extra[ignore]).toBeUndefined();
        expect(state.collect(stored)).toEqual([]);
    });

    test('accepts a newly supplied extra, and discards replaced rows, replaced extras and retired bindings', () => {
        const state = new SourceChatIgnoreState(), stored = messages(), draft = structuredClone(stored);
        const bind = state.bind(draft, active); bind();
        draft[1].extra = { [ignore]: true }; bind();
        expect(state.collect(stored)).toEqual([1]);
        draft[1].extra = {}; bind();
        expect(state.collect(stored)).toEqual([]);
        draft[0].extra[ignore] = true;
        expect(state.collect([...stored, { mes: 'Appended' }])).toEqual([0]);
        expect(state.collect([{ ...stored[0], mes: 'Replacement' }, stored[1]])).toEqual([]);
        draft[0].extra[ignore] = true;
        state.clear();
        expect(() => { draft[0].extra[ignore] = true; }).toThrow(/retired chat/);
        expect(state.collect(stored)).toEqual([]);
    });

    test('does not execute an ignore getter during JSON detachment or accept unrelated symbols', () => {
        let reads = 0;
        const value = { extra: {} };
        Object.defineProperty(value.extra, ignore, { get() { reads++; throw Error('must not run'); } });
        expect(detachBoundedJson(value, 4096, 'Chat', true, undefined, ignore)).toEqual({ extra: {} });
        expect(reads).toBe(0);
        value.extra[Symbol('foreign')] = 'not JSON';
        expect(() => detachBoundedJson(value, 4096, 'Chat', true, undefined, ignore)).toThrow(/plain JSON/);
        expect(() => detachBoundedJson([ignore], 4096, 'Chat', true, undefined, ignore)).toThrow(/plain JSON/);
    });
});
