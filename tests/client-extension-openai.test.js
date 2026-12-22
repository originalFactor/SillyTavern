import fs from 'node:fs';
import ts from 'typescript';
import { JSDOM } from 'jsdom';
import jquery from 'jquery';
import { describe, expect, jest, test } from '@jest/globals';

const source = fs.readFileSync(new URL('../src/headless/extension-runtime/openai.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 } });
const exports = {}; new Function('exports', outputText)(exports);
// Exercise the actual serialization boundary, without compiler helper closures.
const install = new Function(`return (${exports.installExtensionOpenAI.toString()});`)();
const packing = fs.readFileSync(new URL('../src/headless/prompt-messages.ts', import.meta.url), 'utf8');
const packed = {};
new Function('exports', ts.transpileModule(packing, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 } }).outputText)(packed);
const restore = new Function(`return (${packed.restorePromptMessages.toString()});`)();
const compatibilitySource = fs.readFileSync(new URL('../src/headless/extension-runtime/compatibility.ts', import.meta.url), 'utf8');
const compatibilityOutput = ts.transpileModule(compatibilitySource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 } });
const compatibilityExports = {}; new Function('exports', compatibilityOutput.outputText)(compatibilityExports);
const installCompatibility = new Function(`return (${compatibilityExports.installExtensionCompatibility.toString()});`)();
const estimate = value => Math.ceil(new TextEncoder().encode(value).length / 3.35);
const presetMapping = {};
new Function('exports', ts.transpileModule(fs.readFileSync(new URL('../src/headless/preset-mapping.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 } }).outputText)(presetMapping);
function runtime(request = async () => ({ chat_completion_source: 'custom', custom_model: 'test-model', show_thoughts: true }), getImageSizeFromDataURL = async () => { throw Error('Only local data/blob images are available in the extension host.'); }, createThumbnail = async () => { throw Error('Unexpected thumbnail conversion'); }, media = {}) {
    const unsupported = name => { throw Error(`Unsupported: ${name}`); };
    const modules = installCompatibility(globalThis, { unsupported });
    return install(media.frame ?? globalThis, {
        unsupported, request, countText: text => modules['/scripts/tokenizers.js'].getTokenCount(text),
        popup: media.popup, renderTemplateAsync: media.renderTemplateAsync, t: strings => strings[0],
        isDataURL: value => typeof value === 'string' && value.startsWith('data:'),
        getImageSizeFromDataURL, createThumbnail,
        getBase64Async: media.getBase64Async ?? (async () => { throw Error('Unexpected blob conversion'); }),
        getVideoDurationFromDataURL: media.getVideoDurationFromDataURL ?? (async () => { throw Error('Unexpected video decoding'); }),
        getAudioDurationFromDataURL: media.getAudioDurationFromDataURL ?? (async () => { throw Error('Unexpected audio decoding'); }),
        getPromptClasses: () => modules['/scripts/PromptManager.js'],
        getPromptContext: media.getPromptContext, substituteParams: media.substituteParams,
        promptDisplay: media.promptDisplay, diagnostic: media.diagnostic, presetSettingControls: media.presetSettingControls,
    }, restore)['/scripts/openai.js'];
}
const state = () => ({ reasoning: '', images: [], signature: null, toolSignatures: {} });
const mediaCases = [
    ['image', 'Image', 'addImage', 'data:image/png;base64,local'],
    ['video', 'Video', 'addVideo', 'data:video/mp4;base64,local'],
    ['audio', 'Audio', 'addAudio', 'data:audio/wav;base64,local'],
];
const deferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};

function savedDomRuntime(snapshot, markup = '') {
    const dom = new JSDOM(`<body><div id="top-settings-holder"></div>${markup}</body>`, { url: 'https://extension.invalid/' });
    const { window } = dom, $ = jquery(window), timers = new Map(), requests = [];
    window.jQuery = window.$ = $;
    let nextTimer = 0;
    window.setTimeout = (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; };
    window.clearTimeout = jest.fn(id => timers.delete(id));
    const owner = { characters: [{}], characterId: 0 };
    const display = { active: true, main_api: 'openai', busy: false, canPreview: true, preview: jest.fn(async () => {}) };
    const getPromptContext = jest.fn(() => owner), substituteParams = jest.fn(() => { throw Error('Saved display must not evaluate macros'); }), diagnostic = jest.fn();
    const module = runtime(async operation => { requests.push(operation); return snapshot; }, undefined, undefined, {
        frame: window, getPromptContext, substituteParams, diagnostic, promptDisplay: () => display,
        presetSettingControls: presetMapping.PRESET_SETTING_CONTROLS,
    });
    return { dom, window, $, module, display, getPromptContext, substituteParams, diagnostic, requests, timers,
        runNext() {
            const [id, timer] = timers.entries().next().value;
            timers.delete(id); timer.callback();
        },
    };
}

const promptSnapshot = (name = 'Original') => ({
    prompts: [{ identifier: 'main', name, content: '{{incglobalvar::never}}' }, { identifier: 'other', name: 'Other', content: '{{user}}' }],
    prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'other', enabled: false }] }],
    extensions: {},
});

describe('upstream OpenAI extension interfaces', () => {
    test('preserves sparse and empty prompt groups, detached media, squashed messages and conversation boundaries', () => {
        let owner = { chatId: 'one', characterId: 1 };
        const module = runtime(undefined, undefined, undefined, { getPromptContext: () => owner });
        const { promptManager, Message, MessageCollection } = module;
        expect(promptManager.messages).toBeNull();
        const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,image' } };
        const rows = [{ role: 'user', content: [image] }];
        const layout = { identifier: 'root', collection: [null, { identifier: 'main', collection: [
            { identifier: 'main', role: 'system', content: '', index: -1, tokens: 0 },
        ] }, { identifier: 'chatHistory', collection: [{ identifier: 'chatHistory-1', index: 0, tokens: 85 }] }] };
        module.applyPromptMessages(layout, rows);
        const root = promptManager.messages;
        expect(root).toBeInstanceOf(MessageCollection);
        expect(0 in root.getCollection()).toBe(false);
        expect(root.getItemByIdentifier('main').getChat()).toEqual([]);
        expect(root.flatten()[0]).toMatchObject({ identifier: 'main', content: '' });
        expect(root.getTokens()).toBe(85);
        image.image_url.url = 'changed';
        expect(root.flatten()[1].content[0].image_url.url).toBe('data:image/png;base64,image');
        module.applyPromptMessages({ identifier: 'root', collection: [{ identifier: 'main', index: 0, tokens: 0 }] }, [{ role: 'system', content: 'one\ntwo' }]);
        expect(promptManager.messages.getItemByIdentifier('main')).toBeInstanceOf(Message);
        expect(promptManager.messages.getChat()).toEqual([{ role: 'system', content: 'one\ntwo' }]);
        owner = { ...owner, chatId: 'two' };
        expect(promptManager.messages).toBeNull();
    });
    test('preserves the latest real application promise identity and rejection independently of settings reads', async () => {
        const module = runtime();
        const initial = module.getPresetApplicationPromise();
        expect(module.getPresetApplicationPromise()).toBe(initial);
        await expect(initial).resolves.toBeUndefined();
        const first = deferred(); module.observePresetApplication(first.promise);
        const retained = module.getPresetApplicationPromise();
        const second = deferred(); module.observePresetApplication(second.promise);
        expect(retained).toBe(first.promise);
        expect(module.getPresetApplicationPromise()).toBe(second.promise);
        const failure = Error('Actual selection failed');
        const rejection = expect(second.promise).rejects.toBe(failure);
        second.reject(failure); await rejection;
        first.resolve(); await expect(retained).resolves.toBeUndefined();
        expect(module.getPresetApplicationPromise()).toBe(second.promise);
    });
    test('uses explicit model settings or a read-only initialized snapshot, never exposing connection settings', async () => {
        const module = runtime();
        expect(() => module.getChatCompletionModel()).toThrow('not loaded');
        expect(() => module.oai_settings.chat_completion_source).toThrow('not loaded');
        expect(module.getChatCompletionModel({ chat_completion_source: 'openrouter', openrouter_model: 'OR_Website' })).toBeNull();
        expect(module.getChatCompletionModel({ chat_completion_source: 'makersuite', google_model: 'gemini-test' })).toBe('gemini-test');
        expect(module.getChatCompletionModel({ chat_completion_source: '__proto__' })).toBe('');
        expect(module.getChatCompletionModel({ chat_completion_source: 'unknown' })).toBe('');
        for (const value of Object.values(module.chat_completion_sources)) {
            const field = value === 'makersuite' ? 'google_model' : `${value}_model`;
            expect(module.getChatCompletionModel({ chat_completion_source: value, [field]: `${value}-model` })).toBe(`${value}-model`);
        }
        expect(Object.keys(module)).not.toContain('initialize');
        await module.initialize();
        expect(module.getChatCompletionModel()).toBe('test-model');
        expect(module.getToolCallingSettings().custom_model).toBe('test-model');
        expect(() => { module.getToolCallingSettings().custom_model = 'changed'; }).toThrow(TypeError);
        expect(module.oai_settings.custom_model).toBe('test-model');
        expect(module.oai_settings.show_thoughts).toBe(true);
        for (const key of ['custom_url', 'api_key', 'proxy_password', 'custom_include_headers']) expect(() => module.oai_settings[key]).toThrow('Unsupported');
        expect(() => { module.oai_settings.custom_model = 'changed'; }).toThrow('write');
        expect(() => Object.defineProperty(module.oai_settings, 'custom_model', { value: 'changed' })).toThrow('define');
        expect(() => { delete module.oai_settings.custom_model; }).toThrow('delete');
        expect(() => Object.setPrototypeOf(module.oai_settings, {})).toThrow('prototype');
        expect(module.getChatCompletionModel()).toBe('test-model');
        const failed = runtime(async () => { throw Error('Unavailable'); });
        await expect(failed.initialize()).rejects.toThrow('Unavailable');
        expect(() => failed.getChatCompletionModel()).toThrow('not loaded');
    });
    test('exposes in-use sampling aliases, read-only prompts and isolated local extension drafts', async () => {
        const snapshot = { chat_completion_source: 'custom', temp_openai: 0.42, n: 2, stream_openai: true, request_image_resolution: '2K', request_image_aspect_ratio: '16:9',
            prompts: [{ identifier: 'main', content: 'Active main', extra: { retained: true } }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: false }] }],
            extensions: { tavern_helper: { variables: { current: 'active' } } },
        };
        const calls = [], module = runtime(async operation => { calls.push(operation); return snapshot; });
        await module.initialize();
        expect(module.oai_settings.temp_openai).toBe(0.42);
        expect(module.oai_settings.n).toBe(2);
        expect(module.oai_settings.stream_openai).toBe(true);
        expect(module.oai_settings.request_image_resolution).toBe('2K');
        expect(module.oai_settings.request_image_aspect_ratio).toBe('16:9');
        expect(() => { module.oai_settings.request_image_resolution = '4K'; }).toThrow('write');
        module.applySavedPresetState({ ...snapshot, request_image_resolution: '', request_image_aspect_ratio: '' });
        expect(module.oai_settings.request_image_resolution).toBe('');
        expect(module.oai_settings.request_image_aspect_ratio).toBe('');
        expect(module.oai_settings.prompts[0].content).toBe('Active main');
        expect(module.oai_settings.prompt_order[0].order[0].enabled).toBe(false);
        expect(module.oai_settings.extensions.tavern_helper.variables.current).toBe('active');
        expect(() => { module.oai_settings.prompts[0].content = 'Unmanaged'; }).toThrow(TypeError);
        expect(() => module.oai_settings.prompts.push({ content: 'Unmanaged' })).toThrow(TypeError);
        expect(() => { module.oai_settings.prompt_order[0].order[0].enabled = true; }).toThrow(TypeError);
        module.oai_settings.extensions.tavern_helper = { variables: { current: 'Local draft' } };
        module.oai_settings.extensions.tavern_helper.variables.current = 'Edited draft';
        expect(module.oai_settings.extensions.tavern_helper.variables.current).toBe('Edited draft');
        expect(snapshot.extensions.tavern_helper.variables.current).toBe('active');
        expect(() => { module.oai_settings.extensions = {}; }).toThrow('write');
        expect(calls).toEqual(['openai.settings']);
        const detached = JSON.parse(JSON.stringify({ prompts: module.oai_settings.prompts }));
        detached.prompts[0].content = 'Local updater';
        expect(module.oai_settings.prompts[0].content).toBe('Active main');
    });
    test('updates only saved prompt order on the live proxy without losing drafts or mutating captured rows', async () => {
        const owner = {}, display = { active: true, main_api: 'textgenerationwebui', canPreview: false };
        const module = runtime(async () => ({ prompts: [{ identifier: 'main' }], extensions: {},
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        }), undefined, undefined, { getPromptContext: () => owner, promptDisplay: () => display });
        await module.initialize();
        const proxy = module.oai_settings, original = proxy.prompt_order, prompts = proxy.prompts;
        proxy.extensions.local = 17;
        module.applyPromptOrder([{ character_id: 100001, order: [{ identifier: 'main', enabled: false }] }]);
        expect(module.promptManager.isPromptDisabledForActiveCharacter('main')).toBe(true);
        expect(original[0].order[0].enabled).toBe(true);
        expect(proxy.extensions.local).toBe(17);
        expect(proxy.prompts).toBe(prompts);
        expect(() => { proxy.prompt_order[0].order[0].enabled = true; }).toThrow(TypeError);
        display.active = false;
        expect(() => module.applyPromptOrder([])).toThrow('no longer active');
        expect(proxy.prompt_order[0].order[0].enabled).toBe(false);
    });

    test('keeps captured public settings proxies live across saved preset identity changes without granting writes', async () => {
        const module = runtime(async () => ({ chat_completion_source: 'custom', preset_settings_openai: 'Original', temp_openai: 0.42, extensions: { draft: 'old' } }));
        const settings = module.oai_settings;
        expect(() => settings.preset_settings_openai).toThrow('not loaded');
        await module.initialize();
        expect(settings.preset_settings_openai).toBe('Original');
        const spread = { ...settings };
        settings.extensions.draft = 'unsaved';
        module.applySavedPresetState({ chat_completion_source: 'custom', preset_settings_openai: 'Selected <新>', temp_openai: 0.63, extensions: { draft: 'saved' } });
        expect(module.oai_settings).toBe(settings);
        expect(settings.preset_settings_openai).toBe('Selected <新>');
        expect(settings.temp_openai).toBe(0.63);
        expect(settings.extensions.draft).toBe('saved');
        expect(spread.preset_settings_openai).toBe('Original');
        expect(() => { settings.preset_settings_openai = 'Unmanaged'; }).toThrow('write');
        expect(() => { delete settings.preset_settings_openai; }).toThrow('delete');
    });
    test.each(['jQuery', '$'])('projects only ordered native operations with real %s values, checkbox state and source counters', async jqueryName => {
        const fields = ['temp', 'freq_pen', 'pres_pen', 'top_p', 'top_k', 'top_a', 'min_p', 'repetition_penalty'];
        const markup = fields.map(field => `<input id="${field}_openai" value="old"><input id="${field}_counter_openai" value="old">`).join('')
            + '<input type="checkbox" id="stream_toggle"><input id="seed_openai" value="unchanged"><input id="custom_api_url_text" value="private"><input id="NULL_SELECTOR" value="untouched">';
        const f = savedDomRuntime({}, markup);
        try {
            f.window[jqueryName === 'jQuery' ? '$' : 'jQuery'] = undefined;
            await f.module.initialize();
            const events = [];
            f.$('input').on('input', function (_event, data) {
                events.push([this.id, this.type === 'checkbox' ? this.checked : f.$(this).val(), data,
                    f.$(`#${this.id.replace('_openai', '_counter_openai')}`).val()]);
            });
            const controls = [
                { key: 'top_a', value: 0.25 }, { key: 'stream_openai', value: true },
                { key: 'temperature', value: 0.6 }, { key: 'frequency_penalty', value: -0.1 },
                { key: 'presence_penalty', value: 1 }, { key: 'top_p', value: 0.85 },
                { key: 'top_k', value: 12.4 }, { key: 'min_p', value: 0.03 },
                { key: 'repetition_penalty', value: 1.15 }, { key: 'temperature', value: 0.72 },
                { key: 'stream_openai', value: false },
            ];
            f.module.applySavedPresetState({ temp_openai: 99, seed: 73, stream_openai: true, extensions: {} }, controls);
            expect(events).toEqual([
                ['top_a_openai', '0.25', { source: 'preset' }, '0.25'],
                ['stream_toggle', true, { source: 'preset' }, 'on'],
                ['temp_openai', '0.6', { source: 'preset' }, '0.60'],
                ['freq_pen_openai', '-0.1', { source: 'preset' }, '-0.10'],
                ['pres_pen_openai', '1', { source: 'preset' }, '1.00'],
                ['top_p_openai', '0.85', { source: 'preset' }, '0.85'],
                ['top_k_openai', '12.4', { source: 'preset' }, '12'],
                ['min_p_openai', '0.03', { source: 'preset' }, '0.03'],
                ['repetition_penalty_openai', '1.15', { source: 'preset' }, '1.15'],
                ['temp_openai', '0.72', { source: 'preset' }, '0.72'],
                ['stream_toggle', false, { source: 'preset' }, 'on'],
            ]);
            expect(f.$('#seed_openai').val()).toBe('unchanged');
            expect(f.$('#stream_toggle').prop('checked')).toBe(false);
            expect(f.module.oai_settings.temp_openai).toBe(99);
            events.length = 0;
            f.module.applySavedPresetState({ temp_openai: 45, stream_openai: true });
            f.module.applySavedPresetState({ temp_openai: 46 }, []);
            f.module.applySavedPresetState({}, [{ key: 'n', value: 7 }]);
            expect(events).toEqual([]);
            expect(f.$('#temp_openai').val()).toBe('0.72');
            expect(f.$('#custom_api_url_text').val()).toBe('private');
            expect(f.$('#NULL_SELECTOR').val()).toBe('untouched');
            expect(f.window.document.getElementById('n_openai')).toBeNull();
            expect(f.requests).toEqual(['openai.settings']);
            expect(f.getPromptContext).not.toHaveBeenCalled();
        } finally { f.dom.window.close(); }
    });
    test.each([
        ['connection', [{ key: 'custom_url', value: 'private' }]], ['extensions', [{ key: 'extensions', value: {} }]],
        ['empty selector', [{ key: 'prompts', value: [] }]], ['undefined value', [{ key: 'seed', value: undefined }]],
        ['selector as key', [{ key: '#seed_openai', value: 7 }]], ['inherited key', [{ key: 'toString', value: 7 }]],
        ['null operation', [null]], ['not an array', 'not an operation list'],
    ])('rejects an invalid operation plan atomically before changing saved state or the mounted UI (%s)', async (_name, invalid) => {
        const f = savedDomRuntime({ ...promptSnapshot(), temp_openai: 0.1, extensions: { saved: true } }, '<input id="temp_openai" value="old"><input id="custom_api_url_text" value="private"><input id="NULL_SELECTOR" value="untouched">');
        try {
            await f.module.initialize(); f.module.promptManager.render(false); f.runNext();
            f.module.oai_settings.extensions.unsaved = 'keep draft';
            const original = f.module.oai_settings.prompts, panel = f.window.document.getElementById('completion_prompt_manager'), before = panel.innerHTML;
            f.module.promptManager.renderDebounced(false);
            const timer = [...f.timers.keys()][0], inputs = jest.fn();
            f.$('input').on('input', inputs);
            const operations = Array.isArray(invalid) ? [{ key: 'temperature', value: 0.9 }, ...invalid] : invalid;
            expect(() => f.module.applySavedPresetState({ ...promptSnapshot('Rejected'), temp_openai: 0.9 }, operations)).toThrow('Invalid saved preset control operations');
            expect(f.module.oai_settings.prompts).toBe(original); expect(f.module.oai_settings.temp_openai).toBe(0.1);
            expect(f.module.oai_settings.extensions).toEqual({ saved: true, unsaved: 'keep draft' });
            expect(panel.innerHTML).toBe(before); expect(f.$('#temp_openai').val()).toBe('old');
            expect(f.$('#custom_api_url_text').val()).toBe('private'); expect(f.$('#NULL_SELECTOR').val()).toBe('untouched');
            expect(inputs).not.toHaveBeenCalled(); expect(f.timers.has(timer)).toBe(true);
        } finally { f.dom.window.close(); }
    });
    test.each([['minimal frame', {}], ['globalThis', globalThis]])('applies saved state without a DOM or jQuery in %s', async (_name, frame) => {
        const module = runtime(async () => ({ temp_openai: 0.1 }), undefined, undefined, { frame, presetSettingControls: presetMapping.PRESET_SETTING_CONTROLS });
        await module.initialize();
        module.applySavedPresetState({ temp_openai: 0.8, extensions: { saved: true } }, [{ key: 'temperature', value: 0.8 }]);
        expect(module.oai_settings.temp_openai).toBe(0.8); expect(module.oai_settings.extensions).toEqual({ saved: true });
    });
    test('refreshes only a mounted owned Prompt Manager from saved names, order and enables without macro or preview authority', async () => {
        const f = savedDomRuntime(promptSnapshot());
        try {
            await f.module.initialize();
            f.module.promptManager.render(false); f.runNext();
            const panel = f.window.document.getElementById('completion_prompt_manager');
            panel.open = false; panel.scrollTop = 13; panel.querySelector('ol').scrollTop = 57;
            f.module.promptManager.renderDebounced();
            const obsolete = [...f.timers.values()][0].callback;
            expect([...f.timers.values()][0].delay).toBe(1000);
            f.getPromptContext.mockImplementation(() => { throw Error('Macro owner retired'); });
            const ownerCalls = f.getPromptContext.mock.calls.length;
            const saved = promptSnapshot('<Saved name>');
            saved.prompt_order = [{ character_id: 100001, order: [
                { identifier: 'other', enabled: true }, { identifier: 'missing', enabled: true }, { identifier: 'main', enabled: false },
            ] }];
            f.module.applySavedPresetState(saved);
            expect(f.window.document.getElementById('completion_prompt_manager')).toBe(panel);
            expect(panel.open).toBe(false); expect(panel.scrollTop).toBe(13); expect(panel.querySelector('ol').scrollTop).toBe(57);
            expect([...panel.querySelectorAll('li')].map(row => [row.dataset.pmIdentifier, row.querySelector('span').textContent, row.querySelector('small').textContent,
                row.classList.contains('completion_prompt_manager_prompt_disabled')])).toEqual([
                ['other', 'Other', 'Enabled', false], ['main', '<Saved name>', 'Disabled', true],
            ]);
            expect(panel.querySelector('ol').previousSibling.textContent).toBe('Saved order · Read only');
            expect(panel.querySelector('input, textarea, button')).toBeNull();
            expect(f.timers.size).toBe(0);
            obsolete();
            expect(panel.querySelectorAll('li')[1].textContent).toBe('<Saved name>Disabled');
            expect(f.getPromptContext.mock.calls.length).toBe(ownerCalls);
            expect(f.display.preview).not.toHaveBeenCalled();
            expect(f.substituteParams).not.toHaveBeenCalled();
            expect(f.diagnostic).not.toHaveBeenCalled();
            expect(f.requests).toEqual(['openai.settings']);
        } finally { f.dom.window.close(); }
    });
    test('invalidates an in-flight explicit dry run so its completion cannot replace newer saved display', async () => {
        const f = savedDomRuntime(promptSnapshot()), pending = deferred();
        try {
            await f.module.initialize();
            f.module.promptManager.render(false); f.runNext();
            f.display.preview.mockImplementation(() => pending.promise);
            f.module.promptManager.render(); f.runNext();
            expect(f.display.preview).toHaveBeenCalledTimes(1);
            f.module.applySavedPresetState(promptSnapshot('Saved during preview'));
            f.getPromptContext.mockImplementation(() => { throw Error('Old preview cannot reacquire owner'); });
            pending.resolve(); await pending.promise; await Promise.resolve();
            const panel = f.window.document.getElementById('completion_prompt_manager');
            expect(panel.querySelector('.completion_prompt_manager_prompt_name').textContent).toBe('Saved during preview');
            expect(panel.querySelector('ol').previousSibling.textContent).toBe('Saved order · Read only');
            expect(f.display.preview).toHaveBeenCalledTimes(1);
            expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.dom.window.close(); }
    });
    test.each(['unmounted', 'foreign', 'detached', 'replaced holder', 'other API'])('does not create or refresh an unowned or unavailable saved panel (%s)', async situation => {
        const f = savedDomRuntime(promptSnapshot());
        try {
            await f.module.initialize();
            let panel;
            if (!['unmounted', 'foreign'].includes(situation)) {
                f.module.promptManager.render(false); f.runNext();
                panel = f.window.document.getElementById('completion_prompt_manager');
            }
            if (situation === 'foreign') {
                panel = f.window.document.createElement('details'); panel.id = 'completion_prompt_manager'; panel.textContent = 'Foreign editor';
                f.window.document.getElementById('top-settings-holder').append(panel);
            } else if (situation === 'detached') panel.remove();
            else if (situation === 'replaced holder') {
                const replacement = f.window.document.createElement('div'); replacement.id = 'top-settings-holder';
                f.window.document.getElementById('top-settings-holder').replaceWith(replacement);
            } else if (situation === 'other API') f.display.main_api = 'textgenerationwebui';
            const before = panel?.innerHTML, ownerCalls = f.getPromptContext.mock.calls.length;
            f.module.applySavedPresetState(promptSnapshot('Must not replace'));
            if (panel) expect(panel.innerHTML).toBe(before);
            else expect(f.window.document.getElementById('completion_prompt_manager')).toBeNull();
            expect(f.getPromptContext.mock.calls.length).toBe(ownerCalls);
            expect(f.display.preview).not.toHaveBeenCalled();
            expect(f.timers.size).toBe(0);
        } finally { f.dom.window.close(); }
    });
    test.each(['pagehide', 'freeze', 'inactive'])('fences saved DOM input and queued rendering after %s without extending the old owner', async exit => {
        const f = savedDomRuntime(promptSnapshot(), '<input id="temp_openai" value="old"><input id="temp_counter_openai" value="old">');
        try {
            await f.module.initialize(); f.module.promptManager.render(false); f.runNext();
            const panel = f.window.document.getElementById('completion_prompt_manager'), before = panel.innerHTML;
            f.module.promptManager.renderDebounced();
            const obsolete = [...f.timers.values()][0].callback, inputs = jest.fn();
            f.$('#temp_openai').on('input', inputs);
            if (exit === 'inactive') f.display.active = false;
            else f.window.dispatchEvent(new f.window.Event(exit));
            f.getPromptContext.mockImplementation(() => { throw Error('Exited owner'); });
            f.module.applySavedPresetState({ ...promptSnapshot('Saved safely'), temp_openai: 0.7 }, [{ key: 'temperature', value: 0.7 }]);
            obsolete();
            expect(f.module.oai_settings.temp_openai).toBe(0.7);
            expect(panel.innerHTML).toBe(before);
            expect(f.$('#temp_openai').val()).toBe('old'); expect(f.$('#temp_counter_openai').val()).toBe('old');
            expect(inputs).not.toHaveBeenCalled(); expect(f.display.preview).not.toHaveBeenCalled();
            expect(f.timers.size).toBe(0); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.dom.window.close(); }
    });
    test('stops subsequent native control events when an earlier input retires the realm', async () => {
        const f = savedDomRuntime({}, '<input id="temp_openai"><input id="seed_openai" value="old">');
        try {
            await f.module.initialize();
            const events = [];
            f.$('input').on('input', function () { events.push(this.id); f.window.dispatchEvent(new f.window.Event('pagehide')); });
            f.module.applySavedPresetState({}, [{ key: 'temperature', value: 0.2 }, { key: 'seed', value: 12 }]);
            expect(events).toEqual(['temp_openai']); expect(f.$('#seed_openai').val()).toBe('old');
        } finally { f.dom.window.close(); }
    });
    test.each([undefined, ' QUIET ', 'continue', false, 0])('prepares detached source prompt classes with enabled order and generation triggers (%p)', async generationType => {
        const owner = {}, calls = [];
        const module = runtime(async () => ({
            prompts: [
                { identifier: 'main', content: 'Never expand disabled main' },
                { identifier: 'first', role: 'system', content: '{{user}}' },
                { identifier: 'quiet', content: 'Quiet only', injection_trigger: ['quiet'] },
                { identifier: 'empty', content: '' }, { identifier: 'disabled', content: 'Never expand disabled' },
            ],
            prompt_order: [
                { character_id: 100000, order: [{ identifier: 'disabled', enabled: true }] },
                { character_id: '100001', order: ['first', 'main', 'missing', 'quiet', 'empty', 'disabled'].map(identifier => ({ identifier, enabled: !['main', 'disabled'].includes(identifier) })) },
            ],
        }), undefined, undefined, { getPromptContext: () => owner, substituteParams: text => { calls.push(text); return text.replace('{{user}}', 'Reader'); } });
        await module.initialize();
        const collection = module.promptManager.getPromptCollection(generationType);
        const quiet = generationType === ' QUIET ';
        expect(collection.collection.map(prompt => [prompt.identifier, prompt.content])).toEqual([['first', 'Reader'], ['main', ''], ...(quiet ? [['quiet', 'Quiet only']] : []), ['empty', '']]);
        expect(calls).toEqual(['{{user}}', ...(quiet ? ['Quiet only'] : [])]);
        expect(collection.index('main')).toBe(1); expect(collection.has('missing')).toBe(false);
        const replacement = collection.get('first');
        expect(replacement).toMatchObject({ role: 'system', extension: false, injection_order: 100, injection_trigger: [] });
        replacement.content = 'Detached'; collection.override(replacement, 1);
        expect(collection.get('main')).toBeUndefined(); expect(collection.overriddenPrompts).toEqual(['first']);
        if (quiet) collection.get('quiet').injection_trigger.push('continue');
        expect(module.promptManager.getPromptCollection(generationType).get('first').content).toBe('Reader');
        expect(module.oai_settings.prompts[0].content).toBe('Never expand disabled main');
        expect(module.oai_settings.prompts[2].injection_trigger).toEqual(['quiet']);
        expect(() => collection.add({ identifier: 'not-a-source-prompt' })).toThrow('Only Prompt');
    });
    test.each([false, true])('retains an empty main when its source trigger does not match (enabled=%s)', async enabled => {
        const owner = {}, module = runtime(async () => ({ prompts: [{ identifier: 'main', content: 'Continue main', injection_trigger: ['continue'] }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled }] }] }), undefined, undefined,
            { getPromptContext: () => owner, substituteParams: () => { throw Error('Disabled or non-triggering main must not expand'); } });
        await module.initialize();
        expect(module.promptManager.getPromptCollection('normal').get('main').content).toBe('');
    });
    test('prepares group macros with every avatar basename, without filtering missing or disabled speakers', async () => {
        const owner = { groupMembers: ['alpha.png', 'missing.png', 'beta.png'] }, calls = [];
        const module = runtime(async () => ({ prompts: [{ identifier: 'main', content: '{{group}}' }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }] }), undefined, undefined,
            { getPromptContext: () => owner, substituteParams: (text, options) => { calls.push([text, options]); return options.groupOverride; } });
        await module.initialize();
        expect(module.promptManager.getPromptCollection().get('main').content).toBe('alpha, missing, beta');
        expect(calls).toEqual([['{{group}}', { groupOverride: 'alpha, missing, beta' }]]);
        expect(owner.groupMembers).toEqual(['alpha.png', 'missing.png', 'beta.png']);
    });
    test('rejects unapproved, uninitialized and retired collection calls before coercing caller values', async () => {
        const input = { toString: () => { throw Error('Must not coerce unowned input'); } };
        const unapproved = runtime(); await unapproved.initialize();
        expect(() => unapproved.promptManager.getPromptCollection(input)).toThrow('approved browser macro context');
        const owner = {}, module = runtime(async () => ({}), undefined, undefined, { getPromptContext: () => owner });
        expect(() => module.promptManager.getPromptCollection(input)).toThrow('snapshot is not loaded');
        const retired = runtime(async () => ({}), undefined, undefined, { getPromptContext: () => { throw Error('Retired browser owner'); } });
        await retired.initialize(); expect(() => retired.promptManager.getPromptCollection(input)).toThrow('Retired browser owner');
    });
    test.each(['coercion', 'macro'])('rejects source conversation replacement during %s instead of returning another owner’s collection', async stage => {
        let owner = {};
        const module = runtime(async () => ({ prompts: [{ identifier: 'main', content: 'Owned main' }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }] }), undefined, undefined,
            { getPromptContext: () => owner, substituteParams: text => { owner = {}; return text; } });
        await module.initialize();
        const type = stage === 'coercion' ? { toString: () => { owner = {}; return 'normal'; } } : 'normal';
        expect(() => module.promptManager.getPromptCollection(type)).toThrow('conversation changed');
    });
    test('propagates failed macro preparation without returning a partial collection or caching it', async () => {
        const owner = {}; let fail = true;
        const module = runtime(async () => ({ prompts: [{ identifier: 'main', content: 'Owned main' }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }] }), undefined, undefined,
            { getPromptContext: () => owner, substituteParams: text => { if (fail) throw Error('Macro write requires inspection'); return text; } });
        await module.initialize();
        expect(() => module.promptManager.getPromptCollection()).toThrow('Macro write requires inspection');
        fail = false; expect(module.promptManager.getPromptCollection().get('main').content).toBe('Owned main');
    });
    test('queries source prompt identity, stored ordering and strict enables without evaluating macros or writing settings', async () => {
        const owner = { groupMembers: ['alpha.png', 'missing.png', '', 'extensionless'] };
        const module = runtime(async () => ({ prompts: [
            { identifier: 'main', content: '{{incglobalvar::never}}' }, { identifier: 'disabled', content: 'Disabled' }, { identifier: 'truthy', content: 'Truthy' },
        ], prompt_order: [
            { character_id: 100001, order: [{ identifier: 'disabled', enabled: false }, { identifier: 'missing', enabled: true }, { identifier: 'main', enabled: true }, { identifier: 'main', enabled: true }, { identifier: 'truthy', enabled: 1 }] },
            { character_id: '42', order: [{ identifier: 'main', enabled: false }] },
        ] }), undefined, undefined, { getPromptContext: () => owner, substituteParams: () => { throw Error('Queries must not expand macros'); } });
        await module.initialize();
        const manager = module.promptManager, main = manager.getPromptById('main');
        expect(main).toBe(module.oai_settings.prompts[0]);
        expect(main.content).toBe('{{incglobalvar::never}}');
        expect(manager.getPromptById('MAIN')).toBeNull(); expect(manager.getPromptIndexById('main')).toBe(0); expect(manager.getPromptIndexById('missing')).toBe(-1);
        const order = manager.getPromptOrderForCharacter({ id: '100001' });
        expect(order).toBe(module.oai_settings.prompt_order[0].order);
        expect(manager.getPromptOrderEntry({ id: 100001 }, 'main')).toBe(order[2]);
        expect(manager.getPromptOrderEntry({ id: 100001 }, 'unknown')).toBeNull();
        expect(manager.getPromptOrderForCharacter(null)).toEqual([]); expect(manager.getPromptOrderForCharacter({ id: 'unknown' })).toEqual([]);
        expect(manager.getPromptsForCharacter({ id: 100001 }).map(prompt => prompt.identifier)).toEqual(['disabled', 'main', 'main', 'truthy']);
        const enabled = manager.getPromptsForCharacter({ id: 100001 }, true);
        expect(enabled).toEqual([main, main]); expect(enabled[0]).toBe(enabled[1]);
        enabled.pop(); expect(manager.getPromptsForCharacter({ id: 100001 }, true)).toHaveLength(2);
        expect(manager.getPromptsForCharacter({ id: 100001 }, 1).map(prompt => prompt.identifier)).toEqual(['disabled', 'main', 'main', 'truthy']);
        expect(manager.getPromptsForCharacter({ id: 42 }, true)).toEqual([]);
        expect(manager.isPromptDisabledForActiveCharacter('disabled')).toBe(true); expect(manager.isPromptDisabledForActiveCharacter('main')).toBe(false);
        expect(manager.isPromptDisabledForActiveCharacter('unknown')).toBe(false); expect(manager.isPromptDisabledForActiveCharacter('truthy')).toBe(false);
        expect(() => { main.content = 'Unsaved'; }).toThrow(TypeError); expect(() => { order[2].enabled = false; }).toThrow(TypeError);
        const members = manager.getActiveGroupCharacters(); expect(members).toEqual(['alpha', 'missing', '', '']);
        members.pop(); expect(manager.getActiveGroupCharacters()).toEqual(['alpha', 'missing', '', '']);
    });
    test('fences retained prompt queries before caller getters and after ownership-changing ID coercion', async () => {
        let owner = {}, active = true;
        const module = runtime(async () => ({ prompts: [{ identifier: 'main' }], prompt_order: [{ character_id: 100001, order: [] }] }), undefined, undefined,
            { getPromptContext: () => { if (!active) throw Error('Retired query owner'); return owner; } });
        await module.initialize();
        const manager = module.promptManager;
        const character = { get id() { owner = {}; return 100001; } };
        expect(() => manager.getPromptOrderForCharacter(character)).toThrow('conversation changed');
        expect(() => manager.getPromptOrderEntry(character, 'main')).toThrow('conversation changed');
        expect(() => manager.getPromptsForCharacter(character, true)).toThrow('conversation changed');
        active = false;
        const unowned = { get id() { throw Error('Unowned getter was accessed'); } };
        for (const call of [() => manager.getPromptById('main'), () => manager.getPromptIndexById('main'), () => manager.getPromptOrderForCharacter(unowned),
            () => manager.getPromptOrderEntry(unowned, 'main'), () => manager.getPromptsForCharacter(unowned), () => manager.isPromptDisabledForActiveCharacter('main'), () => manager.getActiveGroupCharacters()]) expect(call).toThrow('Retired query owner');
        const unapproved = runtime(); await unapproved.initialize();
        expect(() => unapproved.promptManager.getPromptOrderForCharacter(unowned)).toThrow('approved browser macro context');
    });
    test.each([undefined, null, false, 0, '', 'Original'])('prepares caller prompts directly with source original options (%p)', original => {
        const owner = { groupMembers: ['alpha.png', 'missing.png'] }, calls = [];
        const module = runtime(undefined, undefined, undefined, { getPromptContext: () => owner, substituteParams: (text, options) => { calls.push([text, options]); return 'Prepared'; } });
        const input = { identifier: 'caller', role: 'assistant', content: '{{original}}', enabled: false, injection_trigger: ['continue'] };
        // Direct preparation does not need a loaded active-preset snapshot.
        const prepared = module.promptManager.preparePrompt(input, original);
        expect(prepared).toMatchObject({ identifier: 'caller', role: 'assistant', content: 'Prepared', extension: false, injection_order: 100 });
        expect(prepared.constructor.name).toBe('Prompt'); expect(prepared.injection_trigger).toBe(input.injection_trigger);
        expect(calls).toEqual([['{{original}}', { ...(typeof original === 'string' ? { original } : {}), groupOverride: 'alpha, missing' }]]);
        prepared.content = 'Local'; expect(input.content).toBe('{{original}}');
    });
    test('does not coerce original or run empty-content macros and retains the nongroup options signature', () => {
        const owner = {}, calls = [], original = { toString() { throw Error('Original was coerced'); } };
        const module = runtime(undefined, undefined, undefined, { getPromptContext: () => owner, substituteParams: (...args) => { calls.push(args); return 'Prepared'; } });
        for (const content of [undefined, null, '', 0, false]) expect(module.promptManager.preparePrompt({ content }, original).content).toBe('');
        expect(calls).toEqual([]);
        expect(module.promptManager.preparePrompt({ content: 'Text' }, original).content).toBe('Prepared');
        expect(module.promptManager.preparePrompt({ content: 'Text' }, '').content).toBe('Prepared');
        expect(calls).toEqual([['Text'], ['Text', { original: '' }]]);
    });
    test.each(['constructor', 'content', 'macro'])('rejects direct preparation when caller %s replaces its owner', stage => {
        let owner = {};
        const module = runtime(undefined, undefined, undefined, { getPromptContext: () => owner, substituteParams: text => { if (stage === 'macro') owner = {}; return text; } });
        let reads = 0;
        const input = { get content() { if (++reads === (stage === 'constructor' ? 1 : 2) && stage !== 'macro') owner = {}; return 'Owned text'; } };
        expect(() => module.promptManager.preparePrompt(input)).toThrow('conversation changed');
        expect(() => runtime().promptManager.preparePrompt(new Proxy({}, { get() { throw Error('Unowned input was touched'); } }))).toThrow('approved browser macro context');
    });
    test('shares read-only numeric token limits without guessing missing settings', async () => {
        const module = runtime(async () => ({ chat_completion_source: 'custom', openai_max_context: 32768, openai_max_tokens: 1024 }));
        expect(() => module.oai_settings.openai_max_context).toThrow('not loaded');
        await module.initialize();
        expect(module.oai_settings.openai_max_context).toBe(32768);
        expect(module.oai_settings.openai_max_tokens).toBe(1024);
        for (const key of ['openai_max_context', 'openai_max_tokens']) {
            expect(() => { module.oai_settings[key] = 1; }).toThrow('write');
            expect(() => Object.defineProperty(module.oai_settings, key, { value: 1 })).toThrow('define');
            expect(() => { delete module.oai_settings[key]; }).toThrow('delete');
        }
        const missing = runtime(); await missing.initialize();
        expect(missing.oai_settings.openai_max_context).toBeUndefined();
        expect(missing.oai_settings.openai_max_tokens).toBeUndefined();
    });
    test('creates text messages with approximate tokens, preserves names, content arrays and tool metadata', async () => {
        const { Message, MessageCollection } = runtime();
        const message = await Message.createAsync('', 'Hello', 'first');
        expect(message.role).toBe('system');
        expect(message.tokens).toBe(estimate(JSON.stringify({ role: 'system', content: 'Hello' })));
        await message.setName('Ada');
        expect(message.tokens).toBe(estimate(JSON.stringify({ role: 'system', content: 'Hello', name: 'Ada' })));
        expect(message.ensureContentIsArray()).toEqual([{ type: 'text', text: 'Hello' }]);
        const array = message.content; expect(message.ensureContentIsArray()).toBe(array);
        expect((await Message.createAsync('assistant', '', 'empty')).getTokens()).toBe(0);
        const tool = await Message.fromPromptAsync({ role: 'tool', content: 'result', identifier: 'call-1' });
        tool.signature = 'signature';
        const assistant = await Message.createAsync('assistant', '', 'proposal');
        await assistant.setToolCalls([{ id: 'call-1', name: 'lookup', parameters: '{"q":"x"}', signature: 'signed', reasoning: 'reason' }], true, true);
        expect(assistant.tool_calls).toEqual([{ id: 'call-1', type: 'function', function: { arguments: '{"q":"x"}', name: 'lookup' }, signature: 'signed' }]);
        const chat = new MessageCollection('tools', assistant, tool).getChat();
        expect(chat[0]).toMatchObject({ role: 'assistant', content: '', reasoning: 'reason', tool_calls: assistant.tool_calls });
        expect(chat[1]).toEqual({ role: 'tool', content: 'result', tool_call_id: 'call-1', signature: 'signature' });
        await assistant.setToolCalls([], false);
        expect(assistant.reasoning).toBeNull();
        expect(assistant.tool_calls).toEqual([]);
    });
    test('estimates serialized Unicode messages with the actual tokenizer fallback, including JSON surrogate escaping', async () => {
        const { Message } = runtime();
        const message = await Message.createAsync('user', '你好世界😀é', 'unicode');
        expect(message.getTokens()).toBe(14);
        await message.setName('é😀');
        expect(message.getTokens()).toBe(19);
        const loneSurrogates = await Message.createAsync('user', '\ud800😀\udc00', 'surrogates');
        expect(loneSurrogates.getTokens()).toBe(14);
    });
    test('preserves collection identity, shallow chat projections and explicit recursive flattening', async () => {
        const { Message, MessageCollection } = runtime();
        const message = await Message.createAsync('user', 'Hello', 'user');
        const nested = new MessageCollection('nested', message);
        const collection = new MessageCollection('root', nested);
        expect(collection.getChat()).toEqual([]);
        expect(collection.flatten()).toEqual([message]);
        expect(collection.getItemByIdentifier('nested')).toBe(nested);
        expect(collection.hasItemWithIdentifier('user')).toBe(false);
        expect(collection.getTokens()).toBe(message.getTokens());
        expect(collection.getCollection()).toBe(collection.collection);
        expect(() => new MessageCollection('invalid', { role: 'user', content: 'Hello' })).toThrow('Only Message');
        const foreign = new (runtime().Message)('user', 'Hello', 'foreign');
        expect(() => new MessageCollection('invalid', foreign)).toThrow('Only Message');
    });
    test('tracks local budgets, reservations, positional collections, insertion, removal and original error names', async () => {
        const { ChatCompletion, Message, MessageCollection, IdentifierNotFoundError } = runtime();
        const completion = new ChatCompletion(); completion.setTokenBudget(100, 10);
        completion.reserveBudget(3); expect(completion.tokenBudget).toBe(87);
        const first = await Message.createAsync('user', 'first', 'first');
        const collection = new MessageCollection('history', first);
        expect(completion.add(collection, 2)).toBe(completion);
        expect(completion.has('history')).toBe(true);
        expect(completion.findMessageIndex('history')).toBe(2);
        expect(completion.tokenBudget).toBe(87 - first.tokens);
        const second = await Message.createAsync('assistant', 'second', 'second');
        completion.insertAtStart(second, 'history');
        expect(completion.getChat().map(message => message.content)).toEqual(['second', 'first']);
        completion.removeLastFrom('history');
        expect(completion.getTotalTokenCount()).toBe(second.tokens);
        expect(completion.tokenBudget).toBe(87 - second.tokens);
        completion.reserveBudget(collection); completion.freeBudget(collection);
        expect(completion.tokenBudget).toBe(87 - second.tokens);
        expect(completion.canAffordAll([first, second])).toBe(true);
        expect(() => completion.findMessageIndex('missing')).toThrow(IdentifierNotFoundError);
        expect(() => completion.insert({}, 'history')).toThrow('instance of Message');
        expect(() => completion.add(first)).toThrow('instance of MessageCollection');
        completion.setTokenBudget(0, 0);
        expect(() => completion.add(new MessageCollection('too-much', first))).toThrow('Token budged exceeded');
        try { completion.checkTokenBudget(first, 'first'); } catch (error) { expect(error.name).toBe('TokenBudgetExceeded'); }
        const overrides = ['main']; completion.setOverriddenPrompts(overrides); expect(completion.getOverriddenPrompts()).toBe(overrides);
        completion.enableLogging(); expect(completion.loggingEnabled).toBe(true); completion.disableLogging(); expect(completion.loggingEnabled).toBe(false);
    });
    test('squashes eligible system messages while preserving reserved boundaries, names and upstream budget behavior', async () => {
        const { ChatCompletion, Message, MessageCollection } = runtime();
        const completion = new ChatCompletion(); completion.setTokenBudget(1000, 10);
        const messages = [];
        for (const [identifier, content] of [['a', 'first'], ['b', 'second'], ['empty', ''], ['newChat', 'boundary'], ['c', 'after'], ['d', 'named']]) messages.push(await Message.createAsync('system', content, identifier));
        await messages[5].setName('named');
        completion.add(new MessageCollection('history', new MessageCollection('nested', ...messages)));
        const budget = completion.tokenBudget;
        await completion.squashSystemMessages();
        expect(completion.getChat().map(message => message.content)).toEqual(['first\nsecond', 'boundary', 'after', 'named']);
        expect(messages[0].tokens).toBe(estimate(JSON.stringify({ role: 'system', content: 'first\nsecond' })));
        expect(completion.tokenBudget).toBe(budget);
    });
    test('TokenHandler invokes supplied counters and keeps upstream count bookkeeping', async () => {
        const { TokenHandler } = runtime(); const calls = [];
        const handler = new TokenHandler(async (...args) => { calls.push(args); return 5; });
        expect(await handler.countAsync({ content: 'x' }, true, 'prompt')).toBe(5);
        expect(calls).toEqual([[{ content: 'x' }, true]]);
        handler.uncount(2, 'prompt'); expect(handler.getTotal()).toBe(3);
        expect(handler.getTokensForIdentifier('missing')).toBe(0);
        const counts = { custom: 8 }; handler.setCounts(counts); expect(handler.getCounts()).toBe(counts);
        handler.resetCounts(); expect(counts).toEqual({ custom: 0 });
        await handler.countAsync({ content: 'unclassified' });
        expect(Number.isNaN(handler.getCounts().undefined)).toBe(true); expect(handler.getTotal()).toBe(0);
    });
    test('extracts stream text and accumulates reasoning with provider-specific precedence and explicit switches', async () => {
        const module = runtime(); const current = state();
        expect(() => module.getStreamingReply({ choices: [] }, current)).toThrow('not loaded');
        await module.initialize();
        expect(module.getStreamingReply({ choices: [{ delta: { content: 'text', reasoning: 'fallback', reasoning_content: 'preferred' } }] }, current)).toBe('text');
        expect(current.reasoning).toBe('preferred');
        expect(module.getStreamingReply({ choices: [{ delta: { content: 'hidden', reasoning_content: 'ignored' } }] }, current, { overrideShowThoughts: false })).toBe('hidden');
        expect(current.reasoning).toBe('preferred');
        const explicit = runtime();
        expect(explicit.getStreamingReply({ delta: { thinking: 'thought', text: 'Claude text' } }, current, { chatCompletionSource: 'claude', overrideShowThoughts: true })).toBe('Claude text');
        expect(current.reasoning).toBe('preferredthought');
        expect(explicit.getStreamingReply({ delta: { message: { tool_plan: 'plan' } } }, current, { chatCompletionSource: 'cohere', overrideShowThoughts: false })).toBe('plan');
        expect(explicit.getStreamingReply({ choices: [{ delta: { content: [{ text: 'a', thinking: [{ text: 'mistral thought' }] }, { text: 'b' }] } }] }, current, { chatCompletionSource: 'mistralai', overrideShowThoughts: true })).toBe('ab');
        expect(current.reasoning).toBe('preferredthoughtmistral thought');
    });
    test('retains streaming inline data and thought signatures as data without fetching remote media or executing tools', () => {
        const module = runtime(); const current = state();
        const openrouter = { choices: [{ delta: { images: [{ type: 'image_url', image_url: { url: 'https://private.invalid' } }, { type: 'image_url', image_url: { url: 'data:image/png;base64,YQ==' } }], reasoning: 'router thought', reasoning_content: 'unused', content: 'reply', reasoning_details: [{ type: 'reasoning.encrypted', id: 'call_1', data: 'tool-signature' }, { type: 'reasoning.encrypted', id: 'thinking-1', data: 'signature' }] } }] };
        expect(module.getStreamingReply(openrouter, current, { chatCompletionSource: 'openrouter', overrideShowThoughts: true })).toBe('reply');
        expect(current).toEqual({ reasoning: 'router thought', images: ['data:image/png;base64,YQ=='], signature: 'signature', toolSignatures: { call_1: 'tool-signature', 'thinking-1': 'signature' } });
        const gemini = { candidates: [{ content: { parts: [{ thought: true, text: 'Gemini thought' }, { text: 'first', thoughtSignature: 'gemini-signature' }, { text: 'second' }, { inlineData: { mimeType: 'image/png', data: 'Yg==' } }] } }] };
        expect(module.getStreamingReply(gemini, current, { chatCompletionSource: 'makersuite', overrideShowThoughts: true })).toBe('first');
        expect(current.reasoning).toBe('router thoughtGemini thought');
        expect(current.images).toEqual(['data:image/png;base64,YQ==', 'data:image/png;base64,Yg==']);
        expect(current.signature).toBe('gemini-signature');
    });
    test.each([
        [512, 512, 'auto', 85], [513, 512, 'auto', 765],
        [512, 513, 'auto', 765], [512, 512, 'high', 765],
        [2, 3, 'high', 1105], [333, 1000, 'high', 1785],
        [1000, 1, 'high', 510085], [2, 3, undefined, 1105],
    ])('image cost preserves source scaling for %sx%s quality=%s', async (width, height, quality, expected) => {
        const calls = [];
        const module = runtime(undefined, async image => { calls.push(image); return { width, height }; });
        const message = await module.Message.createAsync('user', 'unchanged', 'image');
        const tokens = message.tokens;
        expect(await message.getImageTokenCost('data:image/png;base64,local', quality)).toBe(expected);
        expect(calls).toEqual(['data:image/png;base64,local']);
        expect(message.content).toBe('unchanged'); expect(message.tokens).toBe(tokens);
    });
    test('low quality skips image decoding, while auto uses the mutable source base cost only for small images', async () => {
        const calls = [];
        const { Message } = runtime(undefined, async image => { calls.push(image); return { width: 512, height: 512 }; });
        Message.tokensPerImage = 123;
        const message = new Message('user', '', 'image');
        expect(await message.getImageTokenCost(null, 'low')).toBe(123);
        expect(calls).toEqual([]);
        expect(await message.getImageTokenCost('small', 'auto')).toBe(123);
        expect(await message.getImageTokenCost('small', 'high')).toBe(765);
        expect(calls).toEqual(['small', 'small']);
    });
    test('image decoding failure propagates without mutating messages or dispatching requests', async () => {
        const failure = Error('Image decode failed'); let requests = 0;
        const { Message } = runtime(async () => { requests++; }, async () => { throw failure; });
        const message = await Message.createAsync('user', 'unchanged', 'image');
        const tokens = message.tokens;
        await expect(message.getImageTokenCost('data:image/png;base64,broken', 'auto')).rejects.toBe(failure);
        await expect(runtime().Message.prototype.getImageTokenCost('https://private.invalid', 'high')).rejects.toThrow('Only local data/blob images');
        expect(message.content).toBe('unchanged'); expect(message.tokens).toBe(tokens);
        expect(requests).toBe(0);
    });
    test.each(['openrouter', 'makersuite', 'mistralai', 'vertexai'])('compresses only above the source encoded-length threshold for %s', async source => {
        const calls = [];
        const module = runtime(async () => ({ chat_completion_source: source }), undefined, async (...args) => { calls.push(args); return 'compressed'; });
        await module.initialize();
        const message = await module.Message.createAsync('user', 'unchanged', 'image'); const tokens = message.tokens;
        const prefix = 'data:image/png;base64,';
        const below = prefix.padEnd(2796202, 'a'), above = below + 'a';
        expect(await message.compressImage(below)).toBe(below); expect(calls).toEqual([]);
        expect(await message.compressImage(above)).toBe('compressed'); expect(calls).toEqual([[above, 2048, 2048]]);
        expect(message.content).toBe('unchanged'); expect(message.tokens).toBe(tokens);
    });
    test.each(['openai', 'custom', 'claude', 'unknown'])('does not decode even large safe MIME payloads for %s', async source => {
        const calls = [];
        const module = runtime(async () => ({ chat_completion_source: source }), undefined, async (...args) => { calls.push(args); });
        await module.initialize(); const message = new module.Message('user', '', 'image');
        for (const type of ['image/jpeg', 'image/png', 'image/webp']) {
            const image = `data:${type};base64,`.padEnd(2796203, 'a');
            expect(await message.compressImage(image)).toBe(image);
        }
        expect(calls).toEqual([]);
    });
    test.each(['data:image/svg+xml,%3Csvg%3E', 'data:image/gif;base64,R0lG', 'data:image/PNG;base64,AA==', 'raw-base64'])('converts unsafe source MIME %s without a size limit', async image => {
        const calls = [];
        const module = runtime(undefined, undefined, async (...args) => { calls.push(args); return 'jpeg'; });
        await module.initialize();
        expect(await new module.Message('user', '', 'image').compressImage(image)).toBe('jpeg');
        expect(calls).toEqual([[image, null, null]]);
    });
    test('requires the initialized source snapshot and propagates compression failure without requests or message mutation', async () => {
        const failure = Error('Invalid local image'), calls = []; let requests = 0;
        const module = runtime(async () => { requests++; return { chat_completion_source: 'custom' }; }, undefined, async (...args) => { calls.push(args); throw failure; });
        const message = await module.Message.createAsync('user', 'unchanged', 'image'); const tokens = message.tokens;
        await expect(message.compressImage('data:image/png;base64,AA==')).rejects.toThrow('not loaded');
        expect(requests).toBe(0); await module.initialize(); expect(requests).toBe(1);
        await expect(message.compressImage('data:image/gif;base64,broken')).rejects.toBe(failure);
        await expect(message.compressImage(null)).rejects.toBeInstanceOf(TypeError);
        expect(calls).toEqual([['data:image/gif;base64,broken', null, null]]);
        expect(message.content).toBe('unchanged'); expect(message.tokens).toBe(tokens); expect(requests).toBe(1);
    });
    test.each(['text', 'empty text', 'array', 'non-text'])('adds local media after preserved %s content without fetching', async contentType => {
        const fetches = [], errors = [], decoded = [];
        const module = runtime(undefined, async image => { decoded.push(image); return { width: 512, height: 512 }; }, undefined, {
            frame: { fetch: (...args) => { fetches.push(args); throw Error('Unexpected fetch'); }, console: { error: (...args) => errors.push(args) } },
            getVideoDurationFromDataURL: async video => { decoded.push(video); return 1.25; },
            getAudioDurationFromDataURL: async audio => { decoded.push(audio); return 2.01; },
        });
        await module.initialize();
        const part = { type: 'text', text: 'prior' };
        const content = contentType === 'text' ? 'prior' : contentType === 'empty text' ? '' : contentType === 'array' ? [part] : null;
        const message = await module.Message.createAsync('user', content, 'media');
        const tokens = message.tokens;
        for (const [, , method, data] of mediaCases) await message[method](data);
        const preserved = contentType === 'non-text' ? [] : [{ type: 'text', text: contentType === 'empty text' ? '' : 'prior' }];
        expect(message.content).toEqual([...preserved,
            { type: 'image_url', image_url: { url: mediaCases[0][3], detail: 'auto' } },
            { type: 'video_url', video_url: { url: mediaCases[1][3], detail: 'auto' } },
            { type: 'audio_url', audio_url: { url: mediaCases[2][3] } },
        ]);
        if (contentType === 'array') { expect(message.content).toBe(content); expect(message.content[0]).toBe(part); }
        expect(message.tokens).toBe(tokens + 85 + 263 * 2 + 32 * 3);
        expect(decoded).toEqual(mediaCases.map(row => row[3]));
        expect(fetches).toEqual([]); expect(errors).toEqual([]);
    });
    test.each(['low', 'high', '', undefined, null])('uses source inline quality %s and its auto default for images and videos', async quality => {
        const decoded = [];
        const module = runtime(async () => ({ chat_completion_source: 'custom', inline_image_quality: quality }), async image => { decoded.push(image); return { width: 512, height: 512 }; }, undefined, {
            getVideoDurationFromDataURL: async () => 0,
        });
        await module.initialize();
        const message = new module.Message('user', [], 'quality');
        await message.addImage(mediaCases[0][3]); await message.addVideo(mediaCases[1][3]);
        expect(message.content).toEqual([
            { type: 'image_url', image_url: { url: mediaCases[0][3], detail: quality || 'auto' } },
            { type: 'video_url', video_url: { url: mediaCases[1][3], detail: quality || 'auto' } },
        ]);
        expect(message.tokens).toBe(quality === 'high' ? 765 : 85);
        expect(decoded).toEqual(quality === 'low' ? [] : [mediaCases[0][3]]);
    });
    test.each(mediaCases)('loads remote %s through frame fetch and blob conversion before appending', async (kind, _label, method, data) => {
        const events = [], errors = [], blob = { kind };
        const remote = `https://media.invalid/${kind}`;
        const module = runtime(undefined, async image => { events.push(['count', image]); return { width: 512, height: 512 }; }, async image => { events.push(['compress', image]); return data; }, {
            frame: {
                fetch: async (...args) => { events.push(['fetch', ...args]); return { ok: true, blob: async () => { events.push(['blob']); return blob; } }; },
                console: { error: (...args) => errors.push(args) },
            },
            getBase64Async: async value => { expect(value).toBe(blob); events.push(['base64']); return kind === 'image' ? 'data:image/gif;base64,raw' : data; },
            getVideoDurationFromDataURL: async video => { events.push(['count', video]); return 1; },
            getAudioDurationFromDataURL: async audio => { events.push(['count', audio]); return 1; },
        });
        await module.initialize();
        const message = new module.Message('user', 'caption', 'remote');
        await message[method](remote);
        expect(events).toEqual([
            ['fetch', remote, { method: 'GET', cache: 'force-cache' }], ['blob'], ['base64'],
            ...(kind === 'image' ? [['compress', 'data:image/gif;base64,raw']] : []), ['count', data],
        ]);
        expect(message.content).toEqual([{ type: 'text', text: 'caption' }, {
            type: `${kind}_url`, [`${kind}_url`]: { url: data, ...(kind === 'audio' ? {} : { detail: 'auto' }) },
        }]);
        expect(message.tokens).toBe(kind === 'image' ? 85 : kind === 'video' ? 263 : 32);
        expect(errors).toEqual([]);
    });
    test.each(mediaCases.flatMap(([kind, label, method, data]) => ['denied', 'fetch-throw', 'fetch-reject', 'non-ok', 'blob', 'base64'].map(stage => [kind, stage, label, method, data])))('skips %s on %s load failure without retrying', async (kind, stage, label, method, _data) => {
        const failure = Error(stage === 'denied' ? 'Network access is disabled' : `${stage} failed`);
        const calls = [], errors = [];
        const module = runtime(undefined, undefined, undefined, {
            frame: {
                fetch: (...args) => {
                    calls.push(['fetch', ...args]);
                    if (stage === 'fetch-throw') throw failure;
                    if (stage === 'denied' || stage === 'fetch-reject') return Promise.reject(failure);
                    return Promise.resolve({ ok: stage !== 'non-ok', blob: async () => { calls.push(['blob']); if (stage === 'blob') throw failure; return 'blob'; } });
                },
                console: { error: (...args) => errors.push(args) },
            },
            getBase64Async: async blob => { calls.push(['base64', blob]); throw failure; },
        });
        // Loading fails before settings or compression are needed.
        const message = await module.Message.createAsync('user', 'caption', 'failed');
        const tokens = message.tokens;
        await expect(message[method](`https://media.invalid/${kind}`)).resolves.toBeUndefined();
        expect(message.content).toEqual([{ type: 'text', text: 'caption' }]); expect(message.tokens).toBe(tokens);
        expect(calls).toEqual([
            ['fetch', `https://media.invalid/${kind}`, { method: 'GET', cache: 'force-cache' }],
            ...(['blob', 'base64'].includes(stage) ? [['blob']] : []),
            ...(stage === 'base64' ? [['base64', 'blob']] : []),
        ]);
        expect(errors).toHaveLength(1); expect(errors[0][0]).toBe(`${label} adding skipped`);
        if (stage === 'non-ok') expect(errors[0][1].message).toBe(`Failed to fetch ${kind}`);
        else expect(errors[0][1]).toBe(failure);
    });
    test.each(mediaCases)('appends %s before counting and accumulates tokens only after count completion', async (kind, _label, method, data) => {
        const pending = deferred(), entered = deferred();
        const count = () => { entered.resolve(); return pending.promise; };
        const module = runtime(undefined, count, undefined, { getVideoDurationFromDataURL: count, getAudioDurationFromDataURL: count });
        await module.initialize();
        const message = new module.Message('user', 'caption', 'timing'); message.tokens = 11;
        const operation = message[method](data);
        await entered.promise;
        expect(message.content).toEqual([{ type: 'text', text: 'caption' }, {
            type: `${kind}_url`, [`${kind}_url`]: { url: data, ...(kind === 'audio' ? {} : { detail: 'auto' }) },
        }]);
        expect(message.tokens).toBe(11);
        // A concurrent consumer update must not be overwritten by the awaited count.
        message.tokens += 7;
        pending.resolve(kind === 'image' ? { width: 512, height: 512 } : 1.01);
        await operation;
        expect(message.tokens).toBe(18 + (kind === 'image' ? 85 : kind === 'video' ? 263 * 2 : 32 * 2));
    });
    test.each(mediaCases)('retains appended %s and logs source fallback when counting fails', async (kind, _label, method, data) => {
        const failure = Error('Metadata unavailable'), errors = [];
        const count = async () => { throw failure; };
        const module = runtime(undefined, count, undefined, {
            frame: { console: { error: (...args) => errors.push(args) } },
            getVideoDurationFromDataURL: count, getAudioDurationFromDataURL: count,
        });
        await module.initialize(); module.Message.tokensPerImage = 137;
        const content = [{ type: 'text', text: 'prior' }];
        const message = new module.Message('user', content, 'fallback'); message.tokens = 9;
        await expect(message[method](data)).resolves.toBeUndefined();
        expect(message.content).toBe(content);
        expect(message.content).toEqual([{ type: 'text', text: 'prior' }, {
            type: `${kind}_url`, [`${kind}_url`]: { url: data, ...(kind === 'audio' ? {} : { detail: 'auto' }) },
        }]);
        expect(message.tokens).toBe(9 + (kind === 'image' ? 137 : kind === 'video' ? 263 * 40 : 32 * 300));
        expect(errors).toEqual([[`Failed to get ${kind} token cost`, failure]]);
    });
    test('waits for image compression before appending and propagates compression failure', async () => {
        const pending = deferred(), entered = deferred(), errors = [], counts = [];
        const module = runtime(undefined, async image => { counts.push(image); return { width: 512, height: 512 }; }, () => { entered.resolve(); return pending.promise; }, {
            frame: { console: { error: (...args) => errors.push(args) } },
        });
        await module.initialize();
        const message = new module.Message('user', 'caption', 'compression'); message.tokens = 7;
        const operation = message.addImage('data:image/gif;base64,raw');
        const rejected = expect(operation).rejects;
        await entered.promise;
        expect(message.content).toEqual([{ type: 'text', text: 'caption' }]); expect(message.tokens).toBe(7);
        const failure = Error('Compression failed'); pending.reject(failure);
        await rejected.toBe(failure);
        expect(message.content).toEqual([{ type: 'text', text: 'caption' }]); expect(message.tokens).toBe(7);
        expect(counts).toEqual([]); expect(errors).toEqual([]);
    });
    test('converts text before remote loading and appends only after blob conversion resolves', async () => {
        const response = deferred(), base64 = deferred(), converting = deferred();
        const calls = [], errors = [], blob = {};
        const module = runtime(undefined, undefined, undefined, {
            frame: { fetch: (...args) => { calls.push(args); return response.promise; }, console: { error: (...args) => errors.push(args) } },
            getBase64Async: value => { expect(value).toBe(blob); converting.resolve(); return base64.promise; },
            getAudioDurationFromDataURL: async () => 0,
        });
        const message = new module.Message('user', 'caption', 'loading'); message.tokens = 7;
        const operation = message.addAudio('https://media.invalid/audio');
        expect(message.content).toEqual([{ type: 'text', text: 'caption' }]); expect(message.tokens).toBe(7);
        response.resolve({ ok: true, blob: async () => blob }); await converting.promise;
        expect(message.content).toEqual([{ type: 'text', text: 'caption' }]); expect(message.tokens).toBe(7);
        base64.resolve(mediaCases[2][3]); await operation;
        expect(message.content).toEqual([{ type: 'text', text: 'caption' }, { type: 'audio_url', audio_url: { url: mediaCases[2][3] } }]);
        expect(message.tokens).toBe(7); expect(errors).toEqual([]);
        expect(calls).toEqual([['https://media.invalid/audio', { method: 'GET', cache: 'force-cache' }]]);
    });
    test('requires settings for image and video append but not audio and uses refreshed snapshots', async () => {
        let snapshot = { chat_completion_source: 'custom', inline_image_quality: 'low' };
        const requests = [], errors = [], decoded = [];
        const module = runtime(async (...args) => { requests.push(args); return snapshot; }, async image => { decoded.push(image); return { width: 512, height: 512 }; }, undefined, {
            frame: { console: { error: (...args) => errors.push(args) } },
            getVideoDurationFromDataURL: async () => 0, getAudioDurationFromDataURL: async () => 0,
        });
        for (const [, , method, data] of mediaCases.slice(0, 2)) {
            const message = new module.Message('user', 'caption', method); message.tokens = 3;
            await expect(message[method](data)).rejects.toThrow('not loaded');
            expect(message.content).toEqual([{ type: 'text', text: 'caption' }]); expect(message.tokens).toBe(3);
        }
        const audio = new module.Message('user', null, 'audio');
        await audio.addAudio(mediaCases[2][3]);
        expect(audio.content).toEqual([{ type: 'audio_url', audio_url: { url: mediaCases[2][3] } }]);
        expect(requests).toEqual([]);
        await module.initialize(); module.Message.tokensPerImage = 123;
        const message = new module.Message('user', [], 'snapshots');
        await message.addImage(mediaCases[0][3]); await message.addVideo(mediaCases[1][3]);
        expect(message.tokens).toBe(123); expect(decoded).toEqual([]);
        snapshot = { chat_completion_source: 'custom', inline_image_quality: 'high' };
        // A host snapshot change is not visible until explicit initialization.
        await message.addImage(mediaCases[0][3]); expect(message.tokens).toBe(246);
        await module.initialize(); await message.addImage(mediaCases[0][3]); await message.addVideo(mediaCases[1][3]);
        expect(message.tokens).toBe(246 + 765);
        expect(message.content.map(part => part[part.type].detail)).toEqual(['low', 'low', 'low', 'high', 'high']);
        expect(decoded).toEqual([mediaCases[0][3]]);
        expect(requests).toEqual([['openai.settings', {}], ['openai.settings', {}]]); expect(errors).toEqual([]);
    });
    test.each([
        [{ error: 'literal failure' }, true, 'OK', 'literal failure'],
        [{ error: { message: 'message', code: 'code', type: 'type' } }, true, 'OK', 'message'],
        [{ error: { code: 'code', type: 'type' } }, true, 'OK', 'code'],
        [{ error: { type: 'type' } }, true, 'OK', 'type'],
        [{ detail: { error: 'detail error' } }, true, 'OK', 'detail error'],
        [{ detail: { error: { message: 'nested' } } }, true, 'OK', 'nested'],
        [{ error: {} }, false, 'Unavailable', 'Unavailable'],
        [{ error: {} }, true, 'OK', 'Unknown error'],
        [{ detail: 'detail' }, false, '', 'Unknown error'],
        [{ message: 'top message', detail: { error: 'ignored' } }, true, 'OK', 'top message'],
        [{ error: 'first', message: 'second', detail: { error: 'third' } }, true, 'OK', 'first'],
    ])('reports source error precedence for %j without consuming the response', (data, ok, statusText, expected) => {
        const calls = [], module = runtime(undefined, undefined, undefined, { frame: { toastr: { error: (...args) => calls.push(args) }, fetch() { throw Error('Unexpected fetch'); } } });
        const response = { ok, statusText, text() { throw Error('Response must remain unread'); } };
        expect(module.tryParseStreamingError(response, JSON.stringify(data))).toBeUndefined();
        expect(calls).toEqual([[expected, 'Chat Completion API']]);
    });
    test('preserves source moderation ordering, raw text and missing metadata defaults', () => {
        const calls = [], module = runtime(undefined, undefined, undefined, { frame: { toastr: { info: (...args) => calls.push(['info', ...args]), error: (...args) => calls.push(['error', ...args]) } } });
        for (const metadata of [{ reasons: ['one', 'two'], flagged_input: '<b>原文</b>' }, undefined]) {
            module.tryParseStreamingError({ ok: true }, JSON.stringify({ error: { message: 'requires moderation', metadata } }));
        }
        expect(calls).toEqual([
            ['info', '<b>原文</b>', 'Reasons: one, two', { timeOut: 10000 }], ['error', 'requires moderation', 'Chat Completion API'],
            ['info', '(N/A)', 'Reasons: (N/A)', { timeOut: 10000 }], ['error', 'requires moderation', 'Chat Completion API'],
        ]);
    });
    test('renders quota once asynchronously before other diagnostics and quiet suppresses every UI path', async () => {
        const calls = [], module = runtime(undefined, undefined, undefined, {
            frame: { toastr: { info: () => calls.push('info'), error: () => calls.push('error') } },
            renderTemplateAsync: name => { calls.push(['template', name]); return Promise.resolve('<h3>quota credits</h3>'); },
            popup: { Popup: { show: { text: (...args) => { calls.push(['popup', ...args]); return Promise.resolve(); } } } },
        });
        const error = { quota_error: true, error: { message: 'requires moderation' }, message: 'not shown' };
        expect(module.tryParseStreamingError({ ok: false }, JSON.stringify(error))).toBeUndefined();
        expect(calls).toEqual([['template', 'quotaError']]); await Promise.resolve();
        expect(calls).toEqual([['template', 'quotaError'], ['popup', 'Quota Error', '<h3>quota credits</h3>']]); calls.length = 0;
        for (const value of [error, { error: { message: 'requires moderation' } }, { detail: { error: 'detail' } }, { message: 'message' }]) module.tryParseStreamingError({}, JSON.stringify(value), { quiet: true });
        await Promise.resolve(); expect(calls).toEqual([]);
    });
    test('ignores absent, malformed and non-error chunks and keeps diagnostic failures non-throwing', () => {
        const calls = [], module = runtime(undefined, undefined, undefined, { frame: { toastr: { error: value => calls.push(value) } } });
        for (const data of ['', '[DONE]', '{broken', 'null', 'false', '0', '[]', '{"choices":[{"delta":{"content":"text"}}]}']) expect(module.tryParseStreamingError({}, data)).toBeUndefined();
        expect(calls).toEqual([]);
        const broken = runtime(undefined, undefined, undefined, { frame: { toastr: { error() { throw Error('UI failed'); } } } });
        expect(broken.tryParseStreamingError({ ok: true }, '{"error":"failure"}')).toBeUndefined();
        // Match source: an invalid moderation message aborts diagnostics, not the caller.
        expect(module.tryParseStreamingError({ ok: true }, '{"error":{"message":123}}')).toBeUndefined(); expect(calls).toEqual([]);
    });
    test('does not expose dispatch, live prompts, proxy secrets or provider settings writes', async () => {
        const module = runtime();
        for (const name of ['isImageInliningSupported', 'isVideoInliningSupported', 'isAudioInliningSupported']) expect(module[name]()).toBe(false);
        for (const name of ['prepareOpenAIMessages', 'sendOpenAIRequest']) await expect(module[name]()).rejects.toThrow('Unsupported');
        for (const name of ['setOpenAIMessages', 'setOpenAIMessageExamples', 'setupChatCompletionPromptManager', 'loadOpenAISettings']) expect(() => module[name]()).toThrow('Unsupported');
        expect(() => module.promptManager.render()).toThrow('promptManager.render');
        expect(() => module.proxies.find).toThrow('private');
        expect(module.getPromptPosition(2)).toBe('start'); expect(module.getPromptPosition(0)).toBe('end'); expect(module.getPromptPosition(1)).toBe(false);
        expect([0, 1, 2, 9].map(module.getPromptRole)).toEqual(['system', 'user', 'assistant', 'system']);
    });
});
