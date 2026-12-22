import fs from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';

const implementation = {};
new Function('exports', 'require', ts.transpileModule(fs.readFileSync(new URL('../src/headless/extension-host.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(implementation, () => ({}));

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

function fixture(overrides = {}, nativeFetch) {
    const { window, document } = parseHTML('<html><body></body></html>');
    const messages = [];
    let receive, persona;
    if (nativeFetch) window.fetch = nativeFetch;
    window.__extensionEmbedding = {
        onMessage(callback) { receive = callback; },
        postMessage(message) {
            messages.push(message);
            if (message.type === 'save') receive({ channel: 'persona-settings', type: 'result', id: message.id, value: { settings: message.patch } });
        },
    };
    const installHost = runInNewContext(`(${implementation.installServerExtensionHost.toString()})`, { window, document, parent: window, setTimeout, clearTimeout });
    const captured = Error('Source script boundary captured');
    // Keep the real settings queue and bridge; do not initialize unrelated adapters or scripts.
    expect(() => installHost({ bundle: { name: 'test', extensionId: 'test/persona-settings', namespace: 'test', version: '1', isTavernHelper: false,
        base: '/', entries: [], modules: {}, templates: {}, css: [], html: '', libraries: {}, activate: null },
        channel: 'persona-settings', settings: {}, readOnly: false, locale: 'en', events: {}, hostModules: [], startupModules: [], presetSettingKeys: {},
        generationState: { isSendPress: false, isGroupGenerating: false }, promptInjectionEnabled: false, ...overrides },
    () => ({ eventSource: {}, events: {}, utils: {}, i18n: {}, popup: {} }),
    (_window, host) => { persona = host; return { '/scripts/power-user.js': {}, '/scripts/reasoning.js': {} }; },
    () => ({}), () => ({}), () => ({ '/scripts/extensions/regex/engine.js': {} }), () => { throw captured; }, () => ({}))).toThrow(captured);
    return { persona, context: window.SillyTavern.getContext(), fetch: window.fetch, messages, saves: () => messages.filter(message => message.type === 'save') };
}

test('coalesces debounced writes across a slow Persona hook and sends only the final draft after acknowledgement', async () => {
    const f = fixture(), release = f.persona.holdPersonaSettings();
    f.context.extensionSettings.test.proof = 'first hook draft';
    f.context.saveSettingsDebounced();
    await jest.advanceTimersByTimeAsync(450);
    f.context.extensionSettings.test.proof = 'final hook draft';
    f.context.saveSettingsDebounced();
    await jest.advanceTimersByTimeAsync(450);
    expect(f.saves()).toEqual([]);
    release(true);
    await jest.advanceTimersByTimeAsync(300);
    expect(f.saves().map(message => message.patch)).toEqual([{ proof: 'final hook draft' }]);
    expect(f.messages.filter(message => message.type === 'diagnostic')).toEqual([]);
});

test('a failed or uncertain Persona lifecycle leaves hook settings dirty without sending or replaying them', async () => {
    const f = fixture(), release = f.persona.holdPersonaSettings();
    f.context.extensionSettings.test.proof = 'unpublished hook draft';
    f.context.saveSettingsDebounced();
    await jest.advanceTimersByTimeAsync(450);
    release(false);
    await jest.advanceTimersByTimeAsync(1000);
    expect(f.saves()).toEqual([]);
    expect(f.context.extensionSettings.test.proof).toBe('unpublished hook draft');
    expect(f.messages.filter(message => message.type === 'dirty').at(-1)).toMatchObject({ dirty: true });
});

test('a subsequent Persona repair holds an already scheduled save without losing its pending draft', async () => {
    const f = fixture(), first = f.persona.holdPersonaSettings();
    f.context.extensionSettings.test.proof = 'retained across repair';
    f.context.saveSettingsDebounced();
    first(true);
    const second = f.persona.holdPersonaSettings();
    await jest.advanceTimersByTimeAsync(450);
    expect(f.saves()).toEqual([]);
    second(true);
    await jest.advanceTimersByTimeAsync(300);
    expect(f.saves().map(message => message.patch)).toEqual([{ proof: 'retained across repair' }]);
});

test.each([
    [true, true, false], [true, true, true], [true, false, true], [false, true, true], [true, true, undefined],
])('QuickReply display projection remains local and requires browser=%s data=%s combined=%s', async (browserContext, dataEnabled, quickReplyCombined) => {
    const f = fixture({ browserContext, dataEnabled, quickReplyCombined, readOnly: !dataEnabled });
    const projected = browserContext && dataEnabled && quickReplyCombined !== undefined;
    const settings = f.context.extensionSettings;
    expect(settings.quickReplyV2).toEqual(projected ? { isCombined: quickReplyCombined } : undefined);
    if (projected) {
        settings.quickReplyV2.isCombined = !quickReplyCombined;
        settings.quickReplyV2.realmOnly = 'not an account write';
    }
    settings.test.proof = 'owned namespace draft';
    f.context.saveSettingsDebounced();
    await jest.advanceTimersByTimeAsync(450);
    expect(f.saves().map(message => message.patch)).toEqual(dataEnabled ? [{ proof: 'owned namespace draft' }] : []);
});

test.each([undefined, false, true])('native fetch requires explicit network approval without disabling managed settings (network=%s)', async networkEnabled => {
    const nativeFetch = jest.fn(async () => new Response('controlled native response'));
    const f = fixture({ networkEnabled }, nativeFetch);
    const request = new Request('http://127.0.0.1:12345/network-proof', { credentials: 'omit' });
    const init = { headers: { 'X-Network-Proof': 'explicit-approval' } };
    if (networkEnabled) {
        const response = await f.fetch(request, init);
        expect(await response.text()).toBe('controlled native response');
        expect(nativeFetch).toHaveBeenCalledWith(request, init);
    } else {
        await expect(f.fetch(request, init)).rejects.toThrow('Use the extension host resource APIs for server access.');
        expect(nativeFetch).not.toHaveBeenCalled();
    }
    f.context.extensionSettings.test.proof = 'managed settings remain available';
    f.context.saveSettingsDebounced();
    await jest.advanceTimersByTimeAsync(450);
    expect(f.saves().map(message => message.patch)).toEqual([{ proof: 'managed settings remain available' }]);
});
