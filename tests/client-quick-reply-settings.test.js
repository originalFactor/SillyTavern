import fs from 'node:fs';
import ts from 'typescript';
import { describe, expect, jest, test } from '@jest/globals';

function clientModule(name) {
    const source = fs.readFileSync(new URL('../client/lib/' + name, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const exports = {};
    new Function('exports', 'require', outputText)(exports, name => {
        if (!name.startsWith('./')) throw Error(`Unexpected dependency ${name}`);
        return clientModule(name.slice(2) + '.ts');
    });
    return exports;
}
const { parseQuickReplySettings, assertQuickReplySettingsDocument, loadQuickReplySettings, saveQuickReplySettings, QUICK_REPLY_SETTINGS_PATH } = clientModule('tavern-helper-quick-reply-settings.ts');
const settings = () => ({ isEnabled: false, isCombined: false, isPopout: false, showPopoutButton: true, config: { setList: [{ set: 'Same', isVisible: false }, { set: 'Same', isVisible: true }] }, characterConfigs: { 'Ada.png': { setList: [{ set: 'Character', isVisible: true }] } } });
const snapshot = () => ({ revision: 'a'.repeat(64), settings: settings(), warnings: ['Unknown set: Same'] });

describe('account QuickReply settings client boundaries', () => {
    test('parses duplicate link order, hidden buttons and literal avatar keys without normalization', () => {
        const input = settings();
        Object.defineProperty(input.characterConfigs, '__proto__', { value: { setList: [] }, enumerable: true });
        expect(parseQuickReplySettings(JSON.stringify(input))).toEqual(input);
        expect(assertQuickReplySettingsDocument(snapshot())).toEqual(snapshot());
    });
    test.each([
        value => { value.isEnabled = 'false'; },
        value => { value.config.setList[0].isVisible = null; },
        value => { value.characterConfigs['../outside'] = { setList: [] }; },
        value => { value.config.setList[0].set = ''; },
        value => { value.config.setList[0].set = 'a\0b'; },
        value => { value.config.setList[0].set = 'x'.repeat(257); },
        value => { value.config.setList = Array.from({ length: 4096 }, () => ({ set: 'Same', isVisible: true })); },
        value => { value.characterConfigs = Object.fromEntries(Array.from({ length: 1025 }, (_, index) => [String(index), { setList: [] }])); },
        value => { value.provider = { key: 'must not save' }; },
    ])('rejects invalid or oversized edits before making a write %#', async change => {
        const value = settings(); change(value); const api = jest.fn();
        expect(() => parseQuickReplySettings(JSON.stringify(value))).toThrow();
        await expect(saveQuickReplySettings(api, snapshot(), value)).rejects.toThrow();
        expect(api).not.toHaveBeenCalled();
    });
    test('binds save to the loaded revision and sends only account configuration', async () => {
        const api = jest.fn(async () => snapshot()), input = snapshot(), signal = new AbortController().signal;
        await loadQuickReplySettings(api, signal);
        await saveQuickReplySettings(api, input, input.settings, signal);
        expect(api.mock.calls).toEqual([[QUICK_REPLY_SETTINGS_PATH, { signal }], [QUICK_REPLY_SETTINGS_PATH, { method: 'PUT', body: JSON.stringify({ revision: input.revision, settings: input.settings }), signal }]]);
    });
    test('does not retry a conflict or lost write response, and does not accept an invalid new revision', async () => {
        for (const error of [Error('Conflict'), Error('Response lost')]) {
            const api = jest.fn(async () => { throw error; });
            await expect(saveQuickReplySettings(api, snapshot(), settings())).rejects.toBe(error);
            expect(api).toHaveBeenCalledTimes(1);
        }
        await expect(saveQuickReplySettings(async () => ({ ...snapshot(), revision: '' }), snapshot(), settings())).rejects.toThrow();
    });
});
