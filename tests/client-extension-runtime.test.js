import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import moment from 'moment/min/moment-with-locales.js';
import { parseHTML } from 'linkedom';
import jquery from 'jquery';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

function load(relative, target = ts.ScriptTarget.ES2022, require = name => { throw Error(`Unexpected test dependency: ${name}`); }) {
    const source = fs.readFileSync(new URL(relative, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target } });
    const exports = {};
    new Function('exports', 'require', outputText)(exports, require);
    return exports;
}
const { installExtensionRuntime } = load('../src/headless/extension-runtime/core.ts');
const { event_types } = load('../src/headless/extension-runtime/events.ts');
const { installExtensionCompatibility } = load('../src/headless/extension-runtime/compatibility.ts');
const { createExtensionResourceReader } = load('../src/headless/extension-runtime/resources.ts');
const { installExtensionScript } = load('../src/headless/extension-runtime/script.ts');
const { installExtensionRegex } = load('../src/headless/extension-runtime/regex.ts');
function compatibility(request = () => { throw Error('Unexpected resource request'); }, overrides = {}) {
    return installExtensionCompatibility(globalThis, { unsupported: name => { throw Error(`Unsupported: ${name}`); }, request, extensionName: 'demo', thirdParty: true, ...personaHost, ...overrides });
}
test('browser extension queries preserve disabled entries, omit storage scopes and warn only for missing state', async () => {
    const warning = jest.fn();
    const modules = installExtensionCompatibility({ toastr: { warning } }, { browserDataEnabled: true, getExtensionCatalog: () => ({
        names: ['builtin', 'third-party/Café'], enabled: { builtin: true, 'third-party/Café': false },
    }) });
    const commands = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands;
    const exists = commands['extension-installed'], state = commands['extension-state'];
    expect(state.unnamedArgumentList[0].enumProvider()).toMatchObject([{ value: 'builtin', type: 'name' }, { value: 'Café', description: 'third party extension', type: 'enum' }]);
    expect(await exists.callback({}, 'CAFE')).toBe('true');
    expect(await state.callback({}, 'third-party/cafe')).toBe('false');
    expect(await exists.callback({}, 'local/Café')).toBe('false');
    await expect(state.callback({}, [])).rejects.toThrow('Extension name must be a string');
    expect(warning).not.toHaveBeenCalled();
    expect(await state.callback({}, '<missing>')).toBe('');
    expect(warning).toHaveBeenCalledWith('Extension <missing> does not exist.', undefined, { escapeHtml: true });
});

describe('browser help and CSS variables', () => {
    function fixture(enabled = true) {
        const { window } = parseHTML('<html><body><div id="chat"></div><div class="zoomed_avatar"></div><div class="zoomed_avatar"></div></body></html>');
        const error = jest.fn(), sendSystemMessage = jest.fn(async () => '');
        const modules = installExtensionCompatibility({ document: window.document, toastr: { error }, AbortController }, {
            browserDataEnabled: enabled, sendSystemMessage, utils: { escapeHtml: text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') },
        });
        const parser = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser;
        return { parser, commands: parser.commands, error, sendSystemMessage, document: window.document, macros: modules['/scripts/macros.js'].MacrosParser };
    }
    test('only targets existing source elements and never assigns ordinary styles or selector input', () => {
        const { commands, error, document } = fixture();
        const set = commands['css-var'].callback;
        set({ varname: '--accent' }, 'red');
        set({ to: 'zoomedAvatar', varname: '--accent' }, 'blue');
        set({ to: 'gallery', varname: '--accent' }, 'orange');
        set({ to: 'constructor', varname: '--accent' }, 'orange');
        set({ to: '#chat', varname: '--accent' }, 'orange');
        set({ varname: 'color' }, 'orange');
        set({}, 'orange');
        expect(error.mock.calls.map(([message]) => message)).toEqual(['No elements found for gallery with selector "#gallery"',
            'Invalid target: constructor', 'Invalid target: #chat', 'CSS variable names must start with "--"', 'CSS variable name is required']);
        expect(document.querySelector('#chat').style.getPropertyValue('--accent')).toBe('red');
        expect(document.querySelector('#chat').style.color).toBeFalsy();
        expect([...document.querySelectorAll('.zoomed_avatar')].map(el => el.style.getPropertyValue('--accent'))).toEqual(['blue', 'blue']);
        expect(fixture(false).commands['css-var']).toBeUndefined();
    });
    test('lists live aliases and macros as inert data without running callbacks, including after a partial override', async () => {
        const { parser, commands, macros, sendSystemMessage } = fixture(), callback = jest.fn();
        parser.addCommand('primary', callback, ['alias', 'retired'], '<b>{{unsafe}}</b>');
        parser.addCommand('retired', callback);
        commands.primary.namedArgumentList.push({ name: 'key', isRequired: true, enumProvider: callback });
        macros.registerMacro('custom', callback);
        await commands.help.callback({}, ' Slash Commands ');
        await commands['?'].callback({}, '4');
        const [[slash, , first], [macro, , second]] = sendSystemMessage.mock.calls;
        expect([first, second]).toEqual(['slash_commands', 'macros']);
        expect(slash).toContain('/alias, /primary key=&lt;required&gt; &#123;&#123;unsafe&#125;&#125;');
        expect(slash).not.toContain('<b>');
        expect(macro).toContain('&#123;&#123;custom&#125;&#125;');
        expect(callback).not.toHaveBeenCalled();
        expect(fixture(false).commands.help).toBeUndefined();
    });
    test('never admits cancelled help or a clipped catalog', async () => {
        const { parser, commands, sendSystemMessage } = fixture();
        const controller = new AbortController(); controller.abort();
        await expect(commands.help.callback({ _abortController: controller }, 'hotkey')).rejects.toThrow('cancelled');
        parser.addCommand('oversized', jest.fn(), [], 'a'.repeat(262144));
        await expect(commands.help.callback({}, '1')).rejects.toThrow('limit');
        expect(sendSystemMessage).not.toHaveBeenCalled();
    });
});
describe('browser action loader retirement', () => {
    test('rejects unapproved display work and counts only live handles towards the limit', async () => {
        const options = { blocking: false, toastMode: 'none' };
        expect(() => compatibility()['/scripts/action-loader.js'].loader.show(options)).toThrow('active approved browser');
        const { loader } = compatibility(undefined, { browserDataEnabled: true, isLoaderActive: () => true })['/scripts/action-loader.js'];
        const first = loader.show(options);
        for (let i = 1; i < 16; ++i) loader.show(options);
        expect(() => loader.show(options)).toThrow('16');
        expect(await loader.hide(loader.Handle.EMPTY)).toBe(false);
        expect(loader.get(first.id)).toBe(first);
        await first.hide();
        const replacement = loader.show(options);
        expect(replacement.isActive).toBe(true);
        expect(loader.get(first.id)).toBeUndefined();
        await loader.hide();
        expect(replacement.isActive).toBe(false);
    });
    test('invalidates live handles without hide/stop callbacks and never calls a retired controller', async () => {
        let retire, active = true;
        const events = [];
        const source = compatibility(undefined, { browserDataEnabled: true, bindLoaderRetirement: fn => { retire = fn; },
            isLoaderActive: () => active, sourceGeneration: { stopGeneration: () => events.push('default') } });
        const { loader, showActionLoader, hideActionLoader } = source['/scripts/action-loader.js'];
        const opts = { blocking: false, toastMode: loader.ToastMode.NONE };
        const stale = showActionLoader({ ...opts, onStop: () => events.push('stop'), onHide: () => events.push('hide') });
        const current = loader.show(opts);
        await current.stop();
        expect(events).toEqual(['default']);
        expect(loader.active()).toEqual([stale]);
        active = false; retire();
        expect(loader.active()).toEqual([]);
        expect(stale.isActive).toBe(false);
        await stale.stop(); await stale.hide();
        expect(await hideActionLoader(stale)).toBe(false);
        expect(events).toEqual(['default']);
        expect(() => loader.show(opts)).toThrow('active approved browser');
    });
    test('closing a handle twice during an awaited callback neither recurses nor runs its other handler', async () => {
        const { loader } = compatibility(undefined, { browserDataEnabled: true, isLoaderActive: () => true })['/scripts/action-loader.js'];
        const events = [];
        const first = loader.show({ blocking: false, toastMode: 'none', onHide: async () => {
            events.push('hide'); await first.stop(); await first.hide();
        }, onStop: () => events.push('stop') });
        await loader.hide();
        expect(events).toEqual(['hide']);
        expect(first.isActive).toBe(false);
        expect(await loader.hide()).toBe(false);
    });
});

function personaSelection(catalog, extra = {}) {
    return { invocationId: 'selection-1', state: 'done', result: {
        catalog, changed: true, identityChanged: true, autoLocked: false, reason: 'explicit', requiresReview: false, ...extra,
    } };
}
const personaHost = {
    refreshPersonaMacros: async () => {},
    flushPersonaWrites: async () => {},
    holdPersonaSettings: () => () => {},
    flushPersonaMacros: async () => {},
    publishPersonaTranscript: async () => {},
};
function runtime(w = {}) {
    const diagnostics = [];
    if (w.toastr) w.toastr = { options: {}, subscribe() {}, getContainer: () => ({ length: 0 }), ...w.toastr };
    return { diagnostics, ...installExtensionRuntime(w, {
        unsupported: name => { throw new Error(name); },
        diagnostic: error => diagnostics.push(String(error)), clean: value => value,
    }, event_types, 'zh-CN') };
}

describe('source Data Bank commands', () => {
    function commands(getDataBank, extra = {}) {
        return compatibility(undefined, { browserDataEnabled: true, getDataBank, ...extra })['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands;
    }
    test('a cancelled or unapproved command cannot open the manager through an alias', () => {
        const { window } = parseHTML('<html><body><button id="manageAttachments"></button></body></html>');
        const clicked = jest.fn(); window.document.getElementById('manageAttachments').addEventListener('click', clicked);
        const host = { browserDataEnabled: true, getDataBank: () => ({}), ...personaHost, unsupported: name => { throw Error(name); } };
        const parser = '/scripts/slash-commands/SlashCommandParser.js';
        const c = installExtensionCompatibility(window, host)[parser].SlashCommandParser.commands;
        const controller = new AbortController(); controller.abort();
        expect(() => c.databank.callback({ _abortController: controller })).toThrow('cancelled');
        expect(installExtensionCompatibility(window, { ...host, browserDataEnabled: false })[parser].SlashCommandParser.commands.db).toBeUndefined();
        expect(clicked).not.toHaveBeenCalled();
        expect(c['data-bank'].callback({})).toBe(''); expect(clicked).toHaveBeenCalledTimes(1);
    });
    test('includes disabled rows and gives URL matches priority over earlier names and cached content', async () => {
        const rows = [{ name: 'b', url: 'a' }, { name: 'Other', url: 'B', text: 'stale' }];
        const chats = { getDataBankAttachments: disabled => disabled ? rows : rows.slice(0, 1), getDataBankAttachmentsForSource: source => source === 'chat' ? rows : [], getFileAttachment: async url => `bytes:${url}` };
        const c = commands(() => chats, { isSlashClosure: value => typeof value !== 'string' });
        expect(c['data-bank-list'].callback({ source: 'invalid', field: 'invalid' })).toEqual('["a","B"]');
        expect(c['db-list'].callback({ source: 'global', field: 'name' })).toEqual('[]');
        expect(await c['databank-get'].callback({ source: 'chat' }, ' b ')).toEqual('bytes:B');
        const provider = c['db-get'].unnamedArgumentList[0].enumProvider;
        const enums = provider({ namedArgumentList: [{ name: 'source', value: 'chat' }] });
        expect(enums.map(item => item.value)).toEqual(['b', 'Other']);
        expect(enums[1].description).toMatch(/\[chat\] B$/);
        expect(enums[1].description.split(' ')[0]).not.toEqual(enums[0].description.split(' ')[0]);
        expect(() => provider({ namedArgumentList: [{ name: 'source', value: {} }] })).toThrow('closures');
    });
    test('requires file authority, falls back to chat, and rejects a read after cancellation', async () => {
        const controller = new AbortController();
        let files = false;
        const chats = { getDataBankAttachments: () => [{ name: 'file', url: 'url' }], getFileAttachment: async () => { controller.abort(); return 'late'; },
            uploadFileAttachmentToServer: async (file, target) => [target, file.name, file.type, await file.text()].join(':') };
        const c = commands(write => { if (write && !files) throw Error('files approval'); return chats; });
        await expect(c['db-add'].callback({}, 'secret')).rejects.toThrow('files approval');
        files = true;
        expect(await c['data-bank-add'].callback({ name: 'Date/Time', source: 'unknown' }, '原文')).toBe('chat:Date/Time:text/plain:原文');
        await expect(c['db-get'].callback({ _abortController: controller }, 'file')).rejects.toThrow('cancelled');
    });
    test('uses chat update suggestions and rejects a replacement after deletion cancels its owner', async () => {
        const controller = new AbortController();
        const rows = [{ name: 'Other', url: 'a' }, { name: 'Notes', url: 'b' }];
        const changes = [], uploads = [];
        const chats = { getDataBankAttachments: () => rows, getDataBankAttachmentsForSource: key => key === 'chat' ? rows : [], uploadFileAttachmentToServer: file => uploads.push(file.name) };
        const c = commands(() => chats, { changeDataBank: async (action, target, row) => { changes.push([action, target, row.url]); if (action === 'unlink') controller.abort(); } });
        const url = c['db-update'].namedArgumentList.find(arg => arg.name === 'url');
        expect(url.enumProvider({ namedArgumentList: [] }).map(item => item.value)).toEqual(['a', 'b']);
        await c['databank-disable'].callback({ source: 'unknown' }, 'Notes');
        await expect(c['data-bank-update'].callback({ _abortController: controller, name: 'Other', url: 'B' }, 'late')).rejects.toThrow('cancelled');
        expect(changes).toEqual([['disable', 'chat', 'b'], ['unlink', 'chat', 'b']]);
        expect(uploads).toEqual([]);
    });
});

describe('source tokenizer command callback', () => {
    const command = overrides => compatibility(undefined, overrides)['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.tokenizer;
    test('keeps the source optional string key inventory and delegates literal Fuse lookup', async () => {
        const mutateTokenizer = jest.fn(async name => name ? 'llama3' : 'best_match');
        const selected = command({ mutateTokenizer, isTokenizerActive: () => true });
        expect(selected.unnamedArgumentList[0]).toMatchObject({ typeList: ['string'], isRequired: false });
        expect(selected.unnamedArgumentList[0].enumList.map(item => typeof item === 'string' ? item : item.value)).toEqual([
            'best_match', 'none', 'gpt2', 'llama', 'llama3', 'gemma', 'jamba', 'qwen2', 'command_r', 'command_a', 'nerd', 'nerd2', 'mistral', 'nemo', 'yi', 'claude', 'deepseek', 'api_current',
        ]);
        await expect(selected.callback({}, '')).resolves.toBe('best_match');
        await expect(selected.callback({}, undefined)).resolves.toBe('best_match');
        await expect(selected.callback({}, '  {{literal}} Llama 3  ')).resolves.toBe('llama3');
        expect(mutateTokenizer.mock.calls).toEqual([['', undefined], ['', undefined], ['  {{literal}} Llama 3  ', undefined]]);
    });
    test.each([false, true, 12, [], {}])('rejects nonscalar source value %p without settings authority', async value => {
        const mutateTokenizer = jest.fn();
        await expect(command({ mutateTokenizer, isTokenizerActive: () => true }).callback({}, value)).rejects.toThrow('string');
        expect(mutateTokenizer).not.toHaveBeenCalled();
    });
    test('requires the approved live owner even for current or missing-match reads', async () => {
        const mutateTokenizer = jest.fn();
        await expect(command({ mutateTokenizer, isTokenizerActive: () => false }).callback({}, '')).rejects.toThrow('approved managed browser');
        await expect(command({}).callback({}, '')).rejects.toThrow('approved managed browser');
        expect(mutateTokenizer).not.toHaveBeenCalled();
    });
    test('checks cancellation before dispatch and after an awaited selection', async () => {
        const mutateTokenizer = jest.fn(async () => '');
        const selected = command({ mutateTokenizer, isTokenizerActive: () => true });
        const signal = { aborted: true }, args = { _abortController: { signal } };
        await expect(selected.callback(args, 'Llama 3')).rejects.toThrow('cancelled');
        expect(mutateTokenizer).not.toHaveBeenCalled();
        signal.aborted = false;
        mutateTokenizer.mockImplementation(async () => { signal.aborted = true; return 'llama3'; });
        await expect(selected.callback(args, 'Llama 3')).rejects.toThrow('cancelled');
        expect(mutateTokenizer).toHaveBeenCalledTimes(1);
        expect(mutateTokenizer).toHaveBeenCalledWith('Llama 3', args._abortController);
    });
    test('warns on missing names without mutating frozen power-user settings or reporting changed success UI', async () => {
        const mutateTokenizer = jest.fn().mockResolvedValueOnce('llama3').mockResolvedValueOnce(''), warning = jest.fn();
        const modules = installExtensionCompatibility({ toastr: { warning } }, { unsupported: name => { throw Error(name); }, mutateTokenizer, isTokenizerActive: () => true });
        const selected = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.tokenizer;
        await expect(selected.callback({}, 'Llama 3')).resolves.toBe('llama3');
        expect(warning).not.toHaveBeenCalled();
        await expect(selected.callback({}, 'unknown')).resolves.toBe('');
        expect(warning).toHaveBeenCalledWith('Tokenizer "unknown" not found');
        expect(() => { modules['/scripts/power-user.js'].power_user.tokenizer = 12; }).toThrow();
    });
});

describe('source avatar display settings queries', () => {
    test('retains owner-bound read-only settings queries without granting arbitrary power-user writes', () => {
        let stopped = false;
        const snapshot = Object.freeze({ movingUI: true, movingUIState: Object.freeze({ zoomFor_ada: Object.freeze({ left: 10 }) }), zoomed_avatar_magnification: false });
        const power = compatibility(undefined, { getAvatarSetting(name) { if (stopped) throw Error('Owner stopped'); return snapshot[name]; } })['/scripts/power-user.js'].power_user;
        expect(power.movingUI).toBe(true); expect(power.movingUIState.zoomFor_ada.left).toBe(10); expect(power.zoomed_avatar_magnification).toBe(false);
        expect(Object.keys(power)).toEqual(expect.arrayContaining(Object.keys(snapshot)));
        expect('movingUIState' in power).toBe(true);
        const read = Object.getOwnPropertyDescriptor(power, 'movingUIState').get;
        expect(() => { power.movingUI = false; }).toThrow();
        expect(() => { power.movingUIState.zoomFor_ada.left = 99; }).toThrow();
        stopped = true;
        expect(() => read()).toThrow('Owner stopped'); expect(() => power.movingUI).toThrow('Owner stopped');
        expect(() => Object.keys(power)).toThrow('Owner stopped'); expect(() => 'movingUI' in power).toThrow('Owner stopped');
    });
    test('does not fabricate avatar settings for unapproved native or VM contexts', () => {
        const power = compatibility()['/scripts/power-user.js'].power_user;
        for (const key of ['movingUI', 'movingUIState', 'zoomed_avatar_magnification']) expect(() => power[key]).toThrow('browser avatar settings are not bound');
    });
});
describe('source QuickReply automatic handler module', () => {
    const create = settings => {
        const { AutoExecuteHandler } = compatibility()['/scripts/extensions/quick-reply/src/AutoExecuteHandler.js'];
        return new AutoExecuteHandler(settings);
    };

    test.each([
        ['handleStartup', 'executeOnStartup'], ['handleUser', 'executeOnUser'], ['handleAi', 'executeOnAi'],
        ['handleChatChanged', 'executeOnChatChange'], ['handleGroupMemberDraft', 'executeOnGroupMemberDraft'],
        ['handleNewChat', 'executeOnNewChat'], ['handleBeforeGeneration', 'executeBeforeGeneration'],
    ])('%s preserves scope order, repeated links, hidden replies and Source invocation options', async (method, flag) => {
        const calls = [], reply = name => ({ [flag]: 'truthy', isHidden: true, preventAutoExecute: true,
            execute(options) { calls.push([name, this, options]); } });
        const global = reply('global'), chat = reply('chat'), character = reply('character');
        const set = { qrList: [global, { execute() { throw Error('unselected reply executed'); } }] };
        const settings = { isEnabled: true, config: { setList: [{ set }, { set: null }, { set, isVisible: false }] },
            chatConfig: { setList: [{ set: { qrList: [chat] } }] }, charConfig: { setList: [{ set: { qrList: [character] } }] } };
        const handler = create(settings);
        expect(handler.settings).toBe(settings);
        await handler[method]();
        expect(calls).toEqual([global, global, chat, character].map((qr, index) => [['global', 'global', 'chat', 'character'][index], qr, { isAutoExecute: true }]));
        expect(handler.preventAutoExecuteStack).toEqual([]);
    });

    test('uses only the top prevention flag and keeps direct execution independent of event gating', async () => {
        const calls = [], settings = { isEnabled: true, config: { setList: [] } }, handler = create(settings);
        const ai = { executeOnAi: true, preventAutoExecute: true, execute() { calls.push(['ai', [...handler.preventAutoExecuteStack]]); } };
        settings.config.setList.push({ set: { qrList: [ai] } });
        const child = { preventAutoExecute: false, async execute() { calls.push(['child', [...handler.preventAutoExecuteStack]]); await handler.handleAi(); } };
        const outer = { preventAutoExecute: true, async execute() {
            calls.push(['outer', [...handler.preventAutoExecuteStack]]);
            await handler.handleAi();
            await handler.performAutoExecute([child]);
            await handler.handleAi();
        } };
        await handler.performAutoExecute([outer]);
        expect(calls).toEqual([['outer', [true]], ['child', [true, false]], ['ai', [true, false, true]]]);
        expect(handler.preventAutoExecuteStack).toEqual([]);
        settings.isEnabled = 0;
        expect(handler.checkExecute()).toBe(0);
        await handler.handleAi();
        expect(calls).toHaveLength(3);
        await handler.performAutoExecute([ai]);
        expect(calls[3]).toEqual(['ai', [true]]);
    });

    test('awaits replies serially, warns for synchronous and asynchronous errors, and unwinds before continuing', async () => {
        const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            let release;
            const wait = new Promise(resolve => { release = resolve; }), calls = [], handler = create({ isEnabled: true });
            const synchronous = Error('synchronous failure'), asynchronous = Error('asynchronous failure');
            const running = handler.performAutoExecute([
                { preventAutoExecute: true, async execute() { calls.push(['waiting', [...handler.preventAutoExecuteStack]]); await wait; throw asynchronous; } },
                { preventAutoExecute: false, execute() { calls.push(['throwing', [...handler.preventAutoExecuteStack]]); throw synchronous; } },
                { preventAutoExecute: true, execute() { calls.push(['after', [...handler.preventAutoExecuteStack]]); } },
            ]);
            expect(calls).toEqual([['waiting', [true]]]);
            release(); await running;
            expect(calls).toEqual([['waiting', [true]], ['throwing', [false]], ['after', [true]]]);
            expect(warning.mock.calls).toEqual([['[QR2]', asynchronous], ['[QR2]', synchronous]]);
            expect(handler.preventAutoExecuteStack).toEqual([]);
        } finally { warning.mockRestore(); }
    });

    test('captures the selected occurrence list once but retains live reply objects and caller settings', async () => {
        const calls = [], settings = { isEnabled: true, config: { setList: [] } }, handler = create(settings);
        const next = { executeOnUser: true, execute() { calls.push('old'); } };
        const first = { executeOnUser: true, execute() {
            calls.push('first'); settings.isEnabled = false; settings.config.setList = [];
            next.execute = () => calls.push('updated');
        } };
        settings.config.setList.push({ set: { qrList: [first, next] } });
        await handler.handleUser();
        await handler.handleUser();
        expect(calls).toEqual(['first', 'updated']);
        settings.isEnabled = true;
        settings.config.setList.push({ set: { qrList: [next] } });
        await handler.handleUser();
        expect(calls).toEqual(['first', 'updated', 'updated']);
    });

    test('matches WI automation IDs exactly without deduplicating linked occurrences or multiplying repeated activations', async () => {
        const calls = [], reply = automationId => ({ automationId, execute() { calls.push(automationId); } });
        const set = { qrList: [reply('lore'), reply('3'), reply(3), reply(' lore '), reply('')] };
        const settings = { isEnabled: true, config: { setList: [{ set }, { set: null }, { set }] },
            chatConfig: { setList: [{ set }] }, charConfig: { setList: [{ set }] } };
        const handler = create(settings);
        await handler.handleWIActivation([{ automationId: 'lore' }, { automationId: 'lore' }, { automationId: 3 }]);
        expect(calls).toEqual(Array.from({ length: 4 }, () => ['lore', 3]).flat());
        handler.preventAutoExecuteStack.push(true);
        await handler.handleWIActivation([{ automationId: 'lore' }]);
        expect(calls).toHaveLength(8);
    });

    test.each([undefined, null, {}, [], [{}], [{ automationId: '' }], [{ automationId: 0 }]])('ignores WI inputs without active IDs before inspecting configurations (%#)', async entries => {
        const handler = create({ isEnabled: true, get config() { throw Error('configuration was read'); } });
        await expect(handler.handleWIActivation(entries)).resolves.toBeUndefined();
        expect(handler.preventAutoExecuteStack).toEqual([]);
    });
});
describe('explicit caller-owned QuickReply lifecycle binding', () => {
    const create = (replies, context = { chat: [{ mes: '...' }, { mes: 'Answer' }] }) => {
        const { window } = parseHTML('<html><body></body></html>'), diagnostics = [];
        const { eventSource } = installExtensionRuntime(window, { diagnostic: error => diagnostics.push(error) }, event_types, 'en');
        const modules = installExtensionCompatibility(window, { unsupported: name => { throw Error(name); }, eventSource, events: event_types,
            browserDataEnabled: true, getContext: () => context, diagnostic: error => diagnostics.push(error) });
        const settings = { isEnabled: true, config: { setList: [{ set: { qrList: replies } }] } };
        const handler = new modules['/scripts/extensions/quick-reply/src/AutoExecuteHandler.js'].AutoExecuteHandler(settings);
        return { window, diagnostics, eventSource, settings, handler, context };
    };
    test('queues events behind startup, preserves first-listener ordering and binds all source triggers', async () => {
        const calls = []; let release;
        const startup = new Promise(resolve => { release = resolve; });
        const flags = ['executeOnStartup', 'executeOnUser', 'executeOnAi', 'executeOnChatChange', 'executeOnGroupMemberDraft', 'executeOnNewChat', 'executeBeforeGeneration'];
        const replies = flags.map(flag => ({ [flag]: true, async execute(options) { expect(options).toEqual({ isAutoExecute: true }); calls.push(flag); if (flag === 'executeOnStartup') await startup; } }));
        replies.push({ automationId: 'lore', execute() { calls.push('lore'); } });
        const f = create(replies); f.eventSource.on(event_types.USER_MESSAGE_RENDERED, () => calls.push('observer'));
        const binding = f.handler.bindLifecycle(); expect(f.handler.bindLifecycle()).toBe(binding);
        await Promise.resolve(); await f.eventSource.emit(event_types.USER_MESSAGE_RENDERED, 1);
        expect(calls).toEqual(['executeOnStartup', 'observer']); release(); await binding.ready;
        expect(calls).toEqual(['executeOnStartup', 'observer', 'executeOnUser']); calls.length = 0;
        await f.eventSource.emit(event_types.USER_MESSAGE_RENDERED, 1);
        await f.eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, 0);
        await f.eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, 1);
        await f.eventSource.emit(event_types.CHAT_CHANGED, 'next');
        await f.eventSource.emit(event_types.GROUP_MEMBER_DRAFTED);
        await f.eventSource.emit(event_types.CHAT_CREATED); await f.eventSource.emit(event_types.GROUP_CHAT_CREATED);
        await f.eventSource.emit(event_types.GENERATION_AFTER_COMMANDS, 'normal', {}, true);
        f.context.groupId = 'group'; await f.eventSource.emit(event_types.GENERATION_AFTER_COMMANDS, 'normal', {}, false);
        f.context.characterId = 0; await f.eventSource.emit(event_types.GENERATION_AFTER_COMMANDS, 'normal', {}, false);
        await f.eventSource.emit(event_types.WORLD_INFO_ACTIVATED, [{ automationId: 'lore' }, { automationId: 'lore' }]);
        expect(calls).toEqual(['executeOnUser', 'observer', 'executeOnAi', 'executeOnChatChange', 'executeOnGroupMemberDraft', 'executeOnNewChat', 'executeOnNewChat', 'executeBeforeGeneration', 'lore']);
        binding.dispose(); await f.eventSource.emit(event_types.CHAT_CREATED); expect(calls.at(-1)).toBe('lore');
        expect(Object.values(f.eventSource.events).flat()).toHaveLength(1);
    });
    test.each(['dispose', 'pagehide', 'freeze'])('stops queued and subsequent reply occurrences on %s without pretending to cancel completed work', async retirement => {
        const calls = []; let release;
        const wait = new Promise(resolve => { release = resolve; });
        const f = create([{ executeOnStartup: true, async execute() { calls.push('started'); await wait; calls.push('finished'); } },
            { executeOnStartup: true, execute() { calls.push('forbidden'); } }, { executeOnNewChat: true, execute() { calls.push('queued'); } }]);
        const binding = f.handler.bindLifecycle(); await Promise.resolve(); await f.eventSource.emit(event_types.CHAT_CREATED);
        if (retirement === 'dispose') binding.dispose(); else f.window.dispatchEvent(new f.window.Event(retirement));
        release(); await binding.ready; await f.eventSource.emit(event_types.CHAT_CREATED);
        expect(calls).toEqual(['started', 'finished']); expect(Object.values(f.eventSource.events).flat()).toHaveLength(0);
    });
    test('bounds the startup queue and retires all subscriptions on overflow', async () => {
        let release; const wait = new Promise(resolve => { release = resolve; });
        const f = create([{ executeOnStartup: true, execute: () => wait }]), binding = f.handler.bindLifecycle(); await Promise.resolve();
        for (let index = 0; index < 129; index++) await f.eventSource.emit(event_types.CHAT_CREATED);
        release(); await binding.ready;
        expect(f.diagnostics).toEqual([expect.objectContaining({ message: expect.stringContaining('128 queued events') })]);
        expect(Object.values(f.eventSource.events).flat()).toHaveLength(0);
    });
    test('bounds recursive source events even when replies permit automatic recursion', async () => {
        const f = create([]); let calls = 0;
        f.settings.config.setList[0].set.qrList.push({ executeOnNewChat: true, preventAutoExecute: false, async execute() { calls++; await f.eventSource.emit(event_types.CHAT_CREATED); } });
        const binding = f.handler.bindLifecycle(); await binding.ready; await f.eventSource.emit(event_types.CHAT_CREATED);
        expect(calls).toBe(32); expect(f.handler.preventAutoExecuteStack).toEqual([]);
        expect(f.diagnostics).toEqual([expect.objectContaining({ message: expect.stringContaining('32 nested events') })]);
        expect(Object.values(f.eventSource.events).flat()).toHaveLength(0);
    });
    test('bounds reply occurrences before executing an oversized automatic event', async () => {
        const execute = jest.fn(), f = create(Array.from({ length: 4097 }, () => ({ executeOnNewChat: true, execute })));
        const binding = f.handler.bindLifecycle(); await binding.ready; await f.eventSource.emit(event_types.CHAT_CREATED);
        expect(execute).not.toHaveBeenCalled();
        expect(f.diagnostics).toEqual([expect.objectContaining({ message: expect.stringContaining('4096 reply occurrences') })]);
        expect(Object.values(f.eventSource.events).flat()).toHaveLength(0);
    });
    test('shares the reply budget with events queued during startup instead of allowing an endless drain', async () => {
        let release, calls = 0; const wait = new Promise(resolve => { release = resolve; });
        const reply = { executeOnStartup: true, executeOnNewChat: true, async execute() { calls++; if (calls === 1) await wait; } };
        const f = create(Array.from({ length: 2049 }, () => reply)), binding = f.handler.bindLifecycle();
        await Promise.resolve(); await f.eventSource.emit(event_types.CHAT_CREATED); release();
        await expect(binding.ready).rejects.toThrow('4096 reply occurrences');
        expect(calls).toBe(2049); expect(Object.values(f.eventSource.events).flat()).toHaveLength(0);
    });
    test('rejects lifecycle binding without approved browser chat context', () => {
        const Handler = compatibility()['/scripts/extensions/quick-reply/src/AutoExecuteHandler.js'].AutoExecuteHandler;
        expect(() => new Handler({ isEnabled: true }).bindLifecycle()).toThrow('approved browser chat context is not bound');
    });
});
describe('source QuickReply context menus', () => {
    const fixture = (host = {}) => {
        const source = parseHTML('<html><body></body></html>');
        const window = Object.create(source.window, {
            document: { value: source.document, writable: true, configurable: true },
            parent: { value: undefined, writable: true, configurable: true },
            requestAnimationFrame: { value: undefined, writable: true, configurable: true },
            innerWidth: { value: 600, writable: true, configurable: true },
            innerHeight: { value: 400, writable: true, configurable: true },
        });
        Object.defineProperty(source.document, 'defaultView', { value: window, configurable: true });
        const modules = installExtensionCompatibility(window, { unsupported: name => { throw Error(name); }, ...host });
        const get = name => modules[`/scripts/extensions/quick-reply/src/ui/ctx/${name}.js`][name];
        return { window, ContextMenu: get('ContextMenu'), MenuItem: get('MenuItem'), MenuHeader: get('MenuHeader'), SubMenu: get('SubMenu') };
    };
    test('preserves source own-set filtering, context order, chaining and parent labels without mutating caller replies', () => {
        const { ContextMenu, MenuHeader, MenuItem } = fixture();
        class Reply { constructor(label, message, extra = {}) { Object.assign(this, { label, message, contextList: [], isHidden: false }, extra); } identity() { return this.label; } }
        const execute = jest.fn(), root = new Reply('Root', '/pass root');
        const hiddenIcon = new Reply('Own action', '/pass own', { isHidden: true, icon: 'fa-bolt' });
        const own = { name: 'Own', qrList: [root, hiddenIcon, new Reply('Visible', '/pass no'), new Reply('Hidden library', '/pass no', { isHidden: true })], execute };
        const leaf = new Reply('Leaf', '/pass %%parent%%/%%parent-2%%'), middle = new Reply('Middle', '/pass middle');
        const inner = { name: 'Inner', qrList: [leaf], execute }, outer = { name: 'Outer', qrList: [middle, new Reply('Hidden', '/pass no', { isHidden: true })], execute };
        root.contextList = [{ set: null }, { set: own }, { set: outer, isChained: true }];
        middle.contextList = [{ set: inner, isChained: true }]; leaf.contextList = [{ set: outer, isChained: true }];
        const menu = new ContextMenu(root);
        expect(menu.itemList.map(item => item.label)).toEqual(['Own', 'Own action', 'Outer', 'Middle']);
        expect(menu.itemList[0]).toBeInstanceOf(MenuHeader); expect(menu.itemList[1]).toBeInstanceOf(MenuItem);
        const action = menu.itemList[3].childList[1]; expect(action.label).toBe('Leaf'); expect(action.childList).toEqual([]);
        const stopPropagation = jest.fn(); action.callback({ stopPropagation });
        const clone = execute.mock.calls[0][0]; expect(clone).not.toBe(leaf); expect(clone).toBeInstanceOf(Reply);
        expect(clone.identity()).toBe('Leaf'); expect(clone.message).toBe('/pass root | /pass middle | /pass Middle/Root');
        expect(leaf.message).toBe('/pass %%parent%%/%%parent-2%%'); expect(stopPropagation).toHaveBeenCalledTimes(1);
    });
    test('renders literal labels and keyboard callbacks, toggles children, collapses peers and resets descendants', () => {
        const { window, ContextMenu } = fixture(), execute = jest.fn();
        const leaf = { label: '<script>literal</script>', message: 'literal message', contextList: [] };
        const nested = { name: 'Nested', qrList: [leaf], execute };
        const first = { label: 'First', message: 'one', icon: 'fa-bolt', showLabel: false, contextList: [{ set: nested }] };
        const second = { label: 'Second', message: 'two', contextList: [{ set: nested }] };
        const menu = new ContextMenu({ label: 'Root', message: '', contextList: [{ set: { name: 'Actions', qrList: [first, second], execute } }] });
        menu.show({ clientX: 50, clientY: 100 }); const a = menu.itemList[1], b = menu.itemList[2];
        expect(a.root.textContent).toContain('First');
        a.root.querySelector('button').dispatchEvent(new window.Event('mouseover', { bubbles: true })); expect(a.subMenu.isActive).toBe(false);
        a.root.querySelector('button').click(); expect(a.subMenu.isActive).toBe(true);
        a.root.querySelector('button').click(); expect(a.subMenu.isActive).toBe(false);
        a.root.querySelector('.qr--button-label').dispatchEvent(new window.Event('mouseover', { bubbles: true }));
        expect(a.subMenu.isActive).toBe(true); b.expand(); expect(a.subMenu.isActive).toBe(false); expect(b.subMenu.isActive).toBe(true);
        const item = b.childList[1], event = new window.Event('keydown', { bubbles: true, cancelable: true }); event.key = 'Enter';
        item.root.dispatchEvent(event); expect(execute).toHaveBeenCalledTimes(1); expect(window.document.querySelector('script')).toBeNull();
        expect(item.root.textContent).toContain('<script>literal</script>');
        menu.hide(); expect(b.subMenu.isActive).toBe(false); expect(window.document.querySelector('.ctx-blocker')).toBeNull();
        menu.show({ clientX: 50, clientY: 100 }); b.expand(); expect(b.subMenu.root.isConnected).toBe(true); menu.hide();
    });
    test('ignores retained hidden menu callbacks and expanders but permits an explicit reopen', () => {
        const { window, ContextMenu } = fixture(), execute = jest.fn();
        const leaf = { label: 'Leaf', message: 'text', contextList: [] };
        const action = { label: 'Action', message: 'text', contextList: [{ set: { name: 'Child', qrList: [leaf], execute } }] };
        const menu = new ContextMenu({ label: 'Root', message: '', contextList: [{ set: { name: 'Main', qrList: [action], execute } }] });
        menu.show({ clientX: 50, clientY: 100 }); const item = menu.itemList[1]; item.expand();
        const retained = item.childList[1].root, expander = item.root.querySelector('button'); menu.hide();
        retained.click(); expander.click(); item.expand();
        const key = new window.Event('keydown', { bubbles: true, cancelable: true }); key.key = 'Enter'; retained.dispatchEvent(key);
        expect(execute).not.toHaveBeenCalled(); expect(item.subMenu.isActive).toBe(false); expect(key.defaultPrevented).toBe(false);
        menu.show({ clientX: 50, clientY: 100 }); expander.click(); retained.click();
        expect(execute).toHaveBeenCalledTimes(1); menu.hide();
    });
    test.each(['pagehide', 'freeze', 'inactive', 'document', 'root', 'parent'])('retires active and cached menu objects after %s without execution or deferred placement', retirement => {
        let active = true;
        const { window, ContextMenu, MenuItem, MenuHeader, SubMenu } = fixture({ isQuickReplyUiActive: () => active });
        const document = window.document, execute = jest.fn(), frames = [];
        window.requestAnimationFrame = callback => frames.push(callback);
        const leaf = { label: 'Leaf', message: 'text', contextList: [] };
        const action = { label: 'Action', message: 'text', contextList: [{ set: { name: 'Child', qrList: [leaf], execute } }] };
        const qr = { label: 'Root', message: '', contextList: [{ set: { name: 'Main', qrList: [action], execute } }] };
        const menu = new ContextMenu(qr), cached = new ContextMenu(qr); cached.render();
        menu.show({ clientX: 50, clientY: 100 }); const item = menu.itemList[1]; item.expand();
        const retained = item.childList[1].root, expander = item.root.querySelector('button');
        if (retirement === 'inactive') active = false;
        else if (retirement === 'document') Object.defineProperty(window, 'document', { configurable: true, value: parseHTML('<html><body></body></html>').document });
        else if (retirement === 'root') document.documentElement.replaceWith(document.createElement('html'));
        else if (retirement === 'parent') Object.defineProperty(window, 'parent', { configurable: true, value: {} });
        else window.dispatchEvent(new window.Event(retirement));
        retained.click(); expander.click(); for (const frame of frames) frame();
        expect(execute).not.toHaveBeenCalled(); expect(menu.isActive).toBe(false); expect(item.subMenu.isActive).toBe(false);
        expect(document.querySelector('.ctx-menu')).toBeNull();
        for (const view of [menu, cached, new ContextMenu(qr), new MenuItem(null, true, 'Leaf', '', '', execute), new MenuHeader('Title'), new SubMenu([])]) expect(() => view.render()).toThrow('owning browser realm');
        for (const view of [menu, cached]) expect(() => view.show({ clientX: 50, clientY: 100 })).toThrow('owning browser realm');
        menu.hide(); cached.hide();
    });
    test('never mounts a menu if a caller renderer retires its owning realm synchronously', () => {
        const { window, SubMenu, ContextMenu } = fixture();
        const parent = window.document.createElement('li'); window.document.body.append(parent);
        const item = { render() { window.dispatchEvent(new window.Event('freeze')); return window.document.createElement('li'); }, collapse() {} };
        const sub = new SubMenu([item]);
        expect(() => sub.show(parent)).toThrow('owning browser realm'); expect(sub.isActive).toBe(false);
        expect(window.document.querySelector('.ctx-menu')).toBeNull();
        expect(() => new ContextMenu({ label: 'Root', message: '', contextList: [] }).show({ clientX: 0, clientY: 0 })).toThrow('owning browser realm');
    });
    test('does not activate or position a submenu whose anchor is detached', () => {
        const { window, SubMenu } = fixture(), sub = new SubMenu([]);
        sub.show(window.document.createElement('li'));
        expect(sub.isActive).toBe(false); expect(sub.root).toBeUndefined();
    });
    test.each(['outside', 'Escape', 'pagehide', 'freeze'])('dismisses all active menus on %s', retirement => {
        const { window, ContextMenu } = fixture();
        const leaf = { label: 'Leaf', message: 'text', contextList: [] }, child = { name: 'Child', qrList: [leaf], execute() {} };
        const qr = { label: 'Action', message: 'text', contextList: [{ set: child }] };
        const menu = new ContextMenu({ label: 'Root', message: '', contextList: [{ set: { name: 'Main', qrList: [qr], execute() {} } }] });
        menu.show({ clientX: 50, clientY: 100 }); menu.itemList[1].expand();
        if (retirement === 'outside') menu.root.click();
        else if (retirement === 'Escape') { const event = new window.Event('keydown', { bubbles: true }); event.key = 'Escape'; window.document.dispatchEvent(event); }
        else window.dispatchEvent(new window.Event(retirement));
        expect(menu.isActive).toBe(false); expect(menu.itemList[1].subMenu.isActive).toBe(false);
        expect(window.document.querySelector('.ctx-menu')).toBeNull();
    });
    test('fits root and submenu at viewport edges and clears stale positioning before reopening', () => {
        const { ContextMenu, MenuItem, SubMenu, window } = fixture(), leaf = new MenuItem(null, true, 'Leaf', '', '', () => {});
        const parent = window.document.createElement('li'); parent.getBoundingClientRect = () => ({ left: 560, right: 590, top: 380 }); window.document.body.append(parent);
        const sub = new SubMenu([leaf]); sub.render().getBoundingClientRect = () => ({ right: 690, width: 100, height: 80 });
        sub.show(parent); expect(sub.root.style.left).toBe('460px'); expect(sub.root.style.top).toBe('315px');
        sub.hide(); expect(sub.root.style.left).toBe(''); expect(sub.root.style.top).toBe('');
        const menu = new ContextMenu({ label: 'Root', message: '', contextList: [] });
        menu.render(); menu.menu.getBoundingClientRect = () => ({ width: 100, top: -20 }); menu.show({ clientX: 599, clientY: 1 });
        expect(menu.menu.style.left).toBe('495px'); expect(menu.menu.style.top).toBe('5px'); expect(menu.menu.style.bottom).toBe('auto'); menu.hide();
    });
    test('ignores retired animation frames after hide and reopen at another anchor', () => {
        const { SubMenu, window } = fixture(), frames = []; window.requestAnimationFrame = callback => frames.push(callback);
        const oldParent = window.document.createElement('li'), nextParent = window.document.createElement('li');
        window.document.body.append(oldParent, nextParent);
        oldParent.getBoundingClientRect = () => ({ left: 560, right: 590, top: 380 });
        nextParent.getBoundingClientRect = () => ({ left: 10, right: 30, top: 20 });
        const sub = new SubMenu([]); sub.render().getBoundingClientRect = () => ({ right: 130, width: 100, height: 80 });
        sub.show(oldParent); sub.hide(); sub.show(nextParent); frames[0]();
        expect(sub.root.style.top).toBe('20px'); expect(sub.root.style.left).toBe('30px');
        frames[1](); expect(sub.root.style.top).toBe('20px'); sub.hide(); frames[1](); expect(sub.root.style.top).toBe('');
    });
    test('rejects oversized and excessively deep trees before creating DOM', () => {
        const { ContextMenu, window } = fixture(), qr = { label: 'Reply', message: '', contextList: [] };
        expect(() => new ContextMenu({ ...qr, contextList: [{ set: { name: 'Huge', qrList: Array.from({ length: 4096 }, () => qr) } }] })).toThrow('4096 items');
        expect(() => new ContextMenu({ ...qr, contextList: Array.from({ length: 4096 }, () => ({ set: { name: 'Empty', qrList: [] } })) })).toThrow('4096 items');
        let root = qr;
        for (let index = 0; index < 33; index++) root = { ...qr, contextList: [{ set: { name: String(index), qrList: [root] } }] };
        expect(() => new ContextMenu(root)).toThrow('32 levels'); expect(window.document.querySelector('.ctx-menu')).toBeNull();
    });
});
describe('source QuickReply ButtonUi', () => {
    test('renders visible links in source order and switches the caller-owned bar to a popout', () => {
        const { window, document } = parseHTML('<html><body><form id="send_form"><textarea></textarea></form></body></html>');
        const calls = [], saved = [];
        const link = label => ({ isVisible: true, set: { render: () => { const button = document.createElement('button'); button.textContent = label; calls.push(label); return button; } } });
        const settings = { isEnabled: true, isPopout: false, isCombined: true, showPopoutButton: true,
            config: { setList: [link('global')] }, chatConfig: { setList: [link('chat')] }, charConfig: { setList: [link('character')] },
            save: () => saved.push(settings.isPopout) };
        const modules = installExtensionCompatibility(window, { unsupported: name => { throw Error(name); }, getAvatarSetting: () => false });
        const { ButtonUi } = modules['/scripts/extensions/quick-reply/src/ui/ButtonUi.js'];
        const ui = new ButtonUi(settings);
        ui.show();
        expect(document.querySelector('#send_form > #qr--bar .qr--buttons').textContent).toBe('globalchatcharacter');
        expect(calls).toEqual(['global', 'chat', 'character']);
        document.getElementById('qr--popoutTrigger').click();
        expect(settings.isPopout).toBe(true);
        expect(document.querySelector('body > #qr--popout .qr--buttons').textContent).toBe('globalchatcharacter');
        expect(saved).toEqual([true]);
        document.querySelector('.qr--close').click();
        expect(settings.isPopout).toBe(false);
        expect(document.querySelector('#qr--bar')).not.toBeNull();
        expect(saved).toEqual([true, false]);
        ui.hide();
        expect(document.querySelector('#qr--bar')).toBeNull();
        settings.isEnabled = false;
        ui.show();
        expect(document.querySelector('#qr--bar, #qr--popout')).toBeNull();
    });
    test('restores numeric and CSS popout coordinates without relying on upstream icon styles', () => {
        const { window, document } = parseHTML('<html><body><form id="send_form"></form></body></html>');
        const snapshot = { movingUI: true, movingUIState: { 'qr--popout': { top: 25, left: 30, width: '40vw', margin: 'unset' } } };
        const modules = installExtensionCompatibility(window, { unsupported: name => { throw Error(name); }, getAvatarSetting: name => snapshot[name] });
        const settings = { isEnabled: true, isPopout: true, isCombined: true, config: { setList: [] }, chatConfig: { setList: [] }, charConfig: { setList: [] }, save() {} };
        const ui = new modules['/scripts/extensions/quick-reply/src/ui/ButtonUi.js'].ButtonUi(settings); ui.show();
        const popout = document.querySelector('#qr--popout');
        expect(popout.style.top).toBe('25px'); expect(popout.style.left).toBe('30px'); expect(popout.style.width).toBe('40vw');
        expect(document.querySelector('#qr--popoutheader').textContent).toBe('Move Quick Reply');
        document.querySelector('#qr--close').click();
        expect(settings.isPopout).toBe(false); expect(document.querySelector('#qr--popout')).toBeNull();
    });
    test('clamps source resizing, emits resizeUI, saves dimensions and removes active gestures on hide', async () => {
        const { window, document } = parseHTML('<html><body></body></html>');
        window.innerWidth = 800; window.innerHeight = 600;
        const saved = [], emitted = [];
        const snapshot = { movingUI: true, movingUIState: { 'qr--popout': { top: 25, left: 30 } } };
        const modules = installExtensionCompatibility(window, {
            unsupported: name => { throw Error(name); }, getAvatarSetting: name => snapshot[name],
            saveAvatarGeometry: async (id, geometry) => saved.push([id, geometry]), eventSource: { emit: (...args) => emitted.push(args) },
        });
        const settings = { isEnabled: true, isPopout: true, isCombined: true, config: { setList: [] }, save() {} };
        const ui = new modules['/scripts/extensions/quick-reply/src/ui/ButtonUi.js'].ButtonUi(settings); ui.show();
        ui.show();
        const root = document.querySelector('#qr--popout'), header = document.querySelector('#qr--popoutheader');
        root.getBoundingClientRect = () => {
            const left = parseFloat(root.style.left), top = parseFloat(root.style.top), width = parseFloat(root.style.width) || 200, height = parseFloat(root.style.height) || 100;
            return { left, top, width, height, right: left + width, bottom: top + height };
        };
        const mouse = (target, type, x, y) => target.dispatchEvent(Object.assign(new window.Event(type, { bubbles: true }), { button: 0, clientX: x, clientY: y }));
        expect(root.style.resize).toBe('both');
        mouse(root, 'mousedown', 229, 124); root.style.width = '900px'; root.style.height = '900px';
        await new Promise(resolve => setImmediate(resolve));
        mouse(document, 'mouseup', 900, 900);
        expect(saved).toEqual([['qr--popout', { top: 25, left: 30, right: 'auto', bottom: 'auto', margin: 'unset', width: 720, height: 480 }]]);
        expect(emitted).toEqual([['resizeUI', 'qr--popout']]);
        mouse(root, 'mousedown', 749, 504); root.style.width = '10px'; root.style.height = '5px';
        await new Promise(resolve => setImmediate(resolve)); mouse(document, 'mouseup', 40, 35);
        expect(saved[1][1]).toMatchObject({ width: 50, height: 50 });
        mouse(header, 'mousedown', 40, 35); mouse(document, 'mousemove', 55, 45); mouse(document, 'mouseup', 55, 45);
        expect(saved[2]).toEqual(['qr--popout', { top: 35, left: 45, right: 'auto', bottom: 'auto', margin: 'unset' }]);
        mouse(header, 'mousedown', 55, 45); ui.hide(); mouse(document, 'mousemove', 70, 60); mouse(document, 'mouseup', 70, 60);
        mouse(header, 'mousedown', 70, 60); mouse(document, 'mousemove', 90, 80); mouse(document, 'mouseup', 90, 80);
        expect(saved).toHaveLength(3); expect(root.style.left).toBe('45px'); expect(root.style.resize).toBe('none');
    });
    test.each(['disabled', 'mobile', 'no-save'])('does not enable popout resizing when %s', mode => {
        const { window, document } = parseHTML('<html><body></body></html>');
        const save = jest.fn(async () => {});
        const modules = installExtensionCompatibility(window, {
            unsupported: name => { throw Error(name); }, getAvatarSetting: name => name === 'movingUI' ? mode !== 'disabled' : {},
            isMobile: () => mode === 'mobile', ...(mode === 'no-save' ? {} : { saveAvatarGeometry: save }),
        });
        const settings = { isEnabled: true, isPopout: true, isCombined: true, config: { setList: [] }, save() {} };
        const ui = new modules['/scripts/extensions/quick-reply/src/ui/ButtonUi.js'].ButtonUi(settings); ui.show();
        const root = document.querySelector('#qr--popout');
        expect(root.style.resize).not.toBe('both'); root.dispatchEvent(new window.Event('mousedown', { bubbles: true }));
        document.dispatchEvent(new window.Event('mouseup')); expect(save).not.toHaveBeenCalled(); ui.hide();
    });
    test('does not mount the caller-owned bar without its send form', () => {
        const { window } = parseHTML('<html><body></body></html>');
        const settings = { isEnabled: true, isPopout: false, isCombined: true, showPopoutButton: false, config: { setList: [] }, chatConfig: { setList: [] }, charConfig: { setList: [] }, save: () => {} };
        const modules = installExtensionCompatibility(window, { unsupported: name => { throw Error(name); }, getAvatarSetting: () => false });
        const { ButtonUi } = modules['/scripts/extensions/quick-reply/src/ui/ButtonUi.js'];
        expect(() => new ButtonUi(settings).show()).toThrow('caller-owned #send_form mount is unavailable');
        expect(window.document.body.children).toHaveLength(0);
    });
    test('ignores retained mode controls after refresh and hide without saving settings', () => {
        const { window, document } = parseHTML('<html><body><form id="send_form"></form></body></html>');
        const save = jest.fn(), settings = { isEnabled: true, isPopout: false, isCombined: true, showPopoutButton: true, config: { setList: [] }, save };
        const modules = installExtensionCompatibility(window, { unsupported: name => { throw Error(name); } });
        const ui = new modules['/scripts/extensions/quick-reply/src/ui/ButtonUi.js'].ButtonUi(settings);
        ui.show(); const trigger = document.querySelector('#qr--popoutTrigger'); trigger.click();
        const close = document.querySelector('#qr--close'); close.click();
        trigger.click(); expect(settings.isPopout).toBe(false); expect(save).toHaveBeenCalledTimes(2);
        ui.hide(); close.click(); expect(save).toHaveBeenCalledTimes(2); expect(document.querySelector('#qr--bar, #qr--popout')).toBeNull();
    });
    test.each(['pagehide', 'freeze', 'inactive', 'document', 'root', 'parent'])('retires buttons and active gestures at the %s ownership boundary', boundary => {
        const { window, document } = parseHTML('<html><body><form id="send_form"></form></body></html>');
        window.innerWidth = 800; window.innerHeight = 600;
        let active = true;
        const save = jest.fn(), geometry = jest.fn(async () => {}), render = jest.fn(() => document.createElement('button'));
        const settings = { isEnabled: true, isPopout: true, isCombined: true, config: { setList: [{ isVisible: true, set: { render } }] }, save };
        const modules = installExtensionCompatibility(window, { unsupported: name => { throw Error(name); }, isQuickReplyUiActive: () => active,
            getAvatarSetting: name => name === 'movingUI' ? true : {}, saveAvatarGeometry: geometry });
        const ui = new modules['/scripts/extensions/quick-reply/src/ui/ButtonUi.js'].ButtonUi(settings); ui.show();
        const root = document.querySelector('#qr--popout'), close = document.querySelector('#qr--close'), header = document.querySelector('#qr--popoutheader');
        root.getBoundingClientRect = () => ({ left: 20, top: 20, width: 200, height: 100, right: 220, bottom: 120 });
        const mouse = (target, type) => target.dispatchEvent(Object.assign(new window.Event(type, { bubbles: true }), { button: 0, clientX: 30, clientY: 30 }));
        mouse(header, 'mousedown'); const left = root.style.left;
        if (boundary === 'pagehide' || boundary === 'freeze') window.dispatchEvent(new window.Event(boundary));
        else if (boundary === 'inactive') active = false;
        else if (boundary === 'document') Object.defineProperty(document, 'defaultView', { value: {}, configurable: true });
        else if (boundary === 'root') document.documentElement.remove();
        else window.parent = {};
        mouse(document, 'mousemove'); mouse(document, 'mouseup'); close.click();
        expect(root.style.left).toBe(left); expect(save).not.toHaveBeenCalled(); expect(geometry).not.toHaveBeenCalled(); expect(settings.isPopout).toBe(true);
        for (const method of ['render', 'show', 'refresh', 'renderBar', 'renderPopout']) expect(() => ui[method]()).toThrow('owning browser realm stopped or changed');
        expect(render).toHaveBeenCalledTimes(1); expect(root.isConnected).toBe(false); ui.hide();
    });
    test('does not mount or return a catalog rendered after synchronous owner retirement', () => {
        const { window, document } = parseHTML('<html><body><form id="send_form"></form></body></html>');
        const settings = { isEnabled: true, isPopout: false, config: { setList: [{ isVisible: true, set: { render() { window.dispatchEvent(new window.Event('freeze')); return document.createElement('button'); } } }] }, save: jest.fn() };
        const modules = installExtensionCompatibility(window, { unsupported: name => { throw Error(name); } });
        const ui = new modules['/scripts/extensions/quick-reply/src/ui/ButtonUi.js'].ButtonUi(settings);
        expect(() => ui.show()).toThrow('owning browser realm stopped or changed');
        expect(document.querySelector('#qr--bar, #qr--popout')).toBeNull(); expect(settings.save).not.toHaveBeenCalled();
    });
});


describe('source Slash executor model modules', () => {
    test('counts repeated actual closure arguments, propagates labels and progress, and distinguishes breakpoint executors', () => {
        class Closure { commandCount = 2; source = 'original'; onProgress; }
        const modules = compatibility(undefined, { utils: { uuidv4: randomUUID }, isSlashClosure: value => value instanceof Closure });
        const { SlashCommandExecutor } = modules['/scripts/slash-commands/SlashCommandExecutor.js'];
        const { SlashCommandBreakPoint } = modules['/scripts/slash-commands/SlashCommandBreakPoint.js'];
        const { SlashCommandNamedArgumentAssignment } = modules['/scripts/slash-commands/SlashCommandNamedArgumentAssignment.js'];
        const { SlashCommandUnnamedArgumentAssignment } = modules['/scripts/slash-commands/SlashCommandUnnamedArgumentAssignment.js'];
        const executor = new SlashCommandExecutor(7), other = new SlashCommandExecutor(8), child = new Closure();
        const named = Object.assign(new SlashCommandNamedArgumentAssignment(), { name: 'action', value: child });
        const unnamed = Object.assign(new SlashCommandUnnamedArgumentAssignment(), { value: child });
        const impostor = { value: { commandCount: 900, source: 'not-a-closure' } };
        expect(executor.commandCount).toBe(1);
        expect(executor.source).not.toBe(other.source);
        executor.namedArgumentList.push(named, impostor); executor.unnamedArgumentList.push(unnamed, { value: 'literal' });
        expect(executor.commandCount).toBe(5);
        executor.source = null;
        expect(child.source).toBeNull(); expect(impostor.value.source).toBe('not-a-closure');
        child.source = 'child override'; executor.source = null;
        expect(child.source).toBeNull();
        const progress = jest.fn(); executor.onProgress = progress; child.onProgress(1, 2);
        expect(progress).toHaveBeenCalledWith(1, 2);
        const breakpoint = new SlashCommandBreakPoint(9);
        expect(breakpoint).toBeInstanceOf(SlashCommandExecutor);
        expect(executor).not.toBeInstanceOf(SlashCommandBreakPoint);
        breakpoint.unnamedArgumentList.push(unnamed); breakpoint.source = '';
        expect(child.source).toBe(''); expect(breakpoint.commandCount).toBe(3);
    });
});

describe('source Slash break controller module', () => {
    test('keeps the pure Source class defaults, prototype method and writable reset state', () => {
        const { SlashCommandBreakController: Controller } = compatibility()['/scripts/slash-commands/SlashCommandBreakController.js'];
        const controller = new Controller(), other = new Controller();
        expect(controller.constructor).toBe(Controller);
        expect(Object.keys(controller)).toEqual(['isBreak']);
        expect(controller.isBreak).toBe(false);
        expect(Object.hasOwn(controller, 'break')).toBe(false);
        expect(controller.break()).toBeUndefined();
        expect(controller.isBreak).toBe(true);
        expect(other.isBreak).toBe(false);
        controller.isBreak = false;
        expect(controller.isBreak).toBe(false);
        controller.break();
        expect(controller.isBreak).toBe(true);
    });
});

describe('source Slash result module', () => {
    test('exposes the original pure constructor with Source own-field order and undefined defaults', () => {
        const { SlashCommandClosureResult: Result } = compatibility()['/scripts/slash-commands/SlashCommandClosureResult.js'];
        const result = new Result();
        expect(result.constructor).toBe(Result);
        expect(Object.keys(result)).toEqual(['interrupt', 'pipe', 'isBreak', 'isAborted', 'isQuietlyAborted', 'abortReason', 'isError', 'errorMessage']);
        expect({ ...result }).toStrictEqual({ interrupt: false, pipe: undefined, isBreak: false, isAborted: false, isQuietlyAborted: false,
            abortReason: undefined, isError: false, errorMessage: undefined });
        expect(JSON.parse(JSON.stringify(result))).toEqual({ interrupt: false, isBreak: false, isAborted: false, isQuietlyAborted: false, isError: false });
    });
});

describe('source scheduling utilities', () => {
    beforeEach(() => { jest.useFakeTimers(); jest.setSystemTime(1000); });
    afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

    test('debounces the latest arguments with the creation receiver, not the invocation receiver', () => {
        const { utils } = runtime(), owner = {}, caller = {}, calls = [];
        const fn = utils.debounce.call(owner, function (...args) { calls.push([this, args, Date.now()]); return 'discarded'; }, 100);
        expect(fn.call(caller, 'first')).toBeUndefined();
        jest.advanceTimersByTime(50);
        fn.call(caller, 'last', 2);
        jest.advanceTimersByTime(99); expect(calls).toEqual([]);
        jest.advanceTimersByTime(1); expect(calls).toEqual([[owner, ['last', 2], 1150]]);
    });
    test.each(['original', 'wrapper'])('cancels a scheduled debounce by its %s function and allows scheduling again', key => {
        const { utils } = runtime(), calls = [];
        const original = value => calls.push(value), wrapper = utils.debounce(original);
        wrapper('cancelled'); utils.cancelDebounce(key === 'original' ? original : wrapper);
        utils.cancelDebounce(() => {});
        jest.advanceTimersByTime(300); expect(calls).toEqual([]);
        wrapper('new'); jest.advanceTimersByTime(299); expect(calls).toEqual([]);
        jest.advanceTimersByTime(1); expect(calls).toEqual(['new']);
    });
    test('original cancellation addresses the latest scheduled wrapper rather than all wrappers of that function', () => {
        const { utils } = runtime(), calls = [], original = value => calls.push(value);
        const first = utils.debounce(original, 10), second = utils.debounce(original, 20);
        first('first'); second('second'); utils.cancelDebounce(original);
        jest.advanceTimersByTime(20); expect(calls).toEqual(['first']);
    });
    test('shares one async promise through rescheduling and starts a fresh batch while its adopted result is pending', async () => {
        const { debounceAsync } = runtime().utils, calls = [], owner = {};
        let release;
        const blocked = new Promise(resolve => { release = resolve; });
        const fn = debounceAsync.call(owner, function (value) { calls.push([this, value]); return value === 'last' ? blocked : 'new result'; }, 20);
        const first = fn('first'); jest.advanceTimersByTime(10);
        expect(fn.call({}, 'last')).toBe(first);
        jest.advanceTimersByTime(19); expect(calls).toEqual([]);
        jest.advanceTimersByTime(1); expect(calls).toEqual([[owner, 'last']]);
        const next = fn('next'); expect(next).not.toBe(first);
        jest.advanceTimersByTime(20); await expect(next).resolves.toBe('new result');
        release('old result'); await expect(first).resolves.toBe('old result');
        expect(calls).toEqual([[owner, 'last'], [owner, 'next']]);
    });
    test('adopts async callback rejection and lets the next batch run', async () => {
        const { debounceAsync } = runtime().utils, error = Error('Callback rejected');
        let fail = true;
        const fn = debounceAsync(() => fail ? Promise.reject(error) : 'recovered', 1);
        const rejected = expect(fn()).rejects.toBe(error);
        jest.advanceTimersByTime(1); await rejected;
        fail = false;
        const recovered = fn(); jest.advanceTimersByTime(1);
        await expect(recovered).resolves.toBe('recovered');
    });
    test('keeps source synchronous-throw behavior instead of inventing an async rejection or replay', async () => {
        const { debounceAsync } = runtime().utils, error = Error('Callback threw');
        let fail = true, calls = 0;
        const fn = debounceAsync(() => { calls++; if (fail) throw error; return 'recovered'; }, 1);
        const pending = fn();
        expect(() => jest.advanceTimersByTime(1)).toThrow(error);
        expect(calls).toBe(1);
        fail = false; expect(fn()).toBe(pending);
        jest.advanceTimersByTime(1); await expect(pending).resolves.toBe('recovered');
        expect(calls).toBe(2);
    });
    test('does not register async debounce with the synchronous cancellation map', async () => {
        const { utils } = runtime(), original = value => value, fn = utils.debounceAsync(original);
        const pending = fn('retained'); utils.cancelDebounce(original); utils.cancelDebounce(fn);
        jest.advanceTimersByTime(299);
        expect(jest.getTimerCount()).toBe(1);
        jest.advanceTimersByTime(1); await expect(pending).resolves.toBe('retained');
    });
    test('throttles from the last accepted call with the creation receiver and no trailing invocation', () => {
        const { throttle } = runtime().utils, owner = {}, calls = [];
        const fn = throttle.call(owner, function (value) { calls.push([this, value, Date.now()]); return 'discarded'; });
        expect(fn.call({}, 'first')).toBeUndefined();
        jest.advanceTimersByTime(299); fn('suppressed');
        jest.advanceTimersByTime(1); fn('second');
        jest.advanceTimersByTime(1000);
        expect(calls).toEqual([[owner, 'first', 1000], [owner, 'second', 1300]]);
    });
    test('preserves source falsy-zero clock handling and commits the throttle window before a thrown callback', () => {
        const { throttle } = runtime().utils, calls = [];
        jest.setSystemTime(0);
        const fn = throttle(value => calls.push(value));
        fn('zero one'); fn('zero two'); jest.setSystemTime(1); fn('one'); fn('suppressed');
        expect(calls).toEqual(['zero one', 'zero two', 'one']);
        let attempts = 0;
        const throwing = throttle(() => { attempts++; throw Error('Throttled error'); }, 10);
        expect(throwing).toThrow('Throttled error'); expect(throwing()).toBeUndefined();
        jest.advanceTimersByTime(10); expect(throwing).toThrow('Throttled error');
        expect(attempts).toBe(2);
    });
    test.each([100, 500])('retains both debounce and deferred calls with a %i ms combined limit', limit => {
        const { debouncedThrottle } = runtime().utils, calls = [];
        const fn = debouncedThrottle(value => calls.push([value, Date.now()]), limit);
        expect(fn('value')).toBeUndefined();
        jest.advanceTimersByTime(Math.max(limit, 300));
        expect(calls).toEqual([['value', 1000 + Math.min(limit, 300)], ['value', 1000 + Math.max(limit, 300)]]);
    });
    test('reschedules both combined timers but leaves an older debounce pending after an immediate call', () => {
        const { debouncedThrottle } = runtime().utils, calls = [], caller = {};
        const fn = debouncedThrottle(function (value) { calls.push({ value, time: Date.now(), receiver: this }); }, 100);
        fn.call(caller, 'first'); jest.advanceTimersByTime(50); fn.call(caller, 'burst');
        jest.advanceTimersByTime(100); expect(calls.map(({ value, time }) => [value, time])).toEqual([['burst', 1150]]);
        jest.advanceTimersByTime(50); fn.call(caller, 'immediate');
        expect(calls[1]).toEqual({ value: 'immediate', time: 1200, receiver: caller });
        jest.advanceTimersByTime(150);
        expect(calls.map(({ value, time }) => [value, time])).toEqual([['burst', 1150], ['immediate', 1200], ['burst', 1350]]);
        expect(calls[2].receiver).toBeUndefined();
    });
    test.each([undefined, NaN, Infinity, -Infinity, 0, -1, 'invalid'])('warns and uses one for invalid Stopwatch interval %s', interval => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { Stopwatch } = runtime().utils, watch = new Stopwatch(interval);
        expect(watch.interval).toBe(1);
        expect(warn.mock.calls).toEqual([['Invalid interval for Stopwatch, setting to 1']]);
    });
    test.each([0.5, 2, '5', ' 2 ', true])('retains valid source-coercible Stopwatch interval %s without normalizing its type', async interval => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const { Stopwatch } = runtime().utils, watch = new Stopwatch(interval), calls = [];
        expect(watch.interval).toBe(interval); expect(warn).not.toHaveBeenCalled();
        await watch.tick(() => calls.push('early')); expect(calls).toEqual([]);
        jest.setSystemTime(1000 + Number(interval)); await watch.tick(() => calls.push('due'));
        expect(calls).toEqual(['due']); expect(watch.lastAction).toBe(1000 + Number(interval));
    });
    test('starts the Stopwatch clock after interval validation and its warning', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => { jest.setSystemTime(1050); });
        const { Stopwatch } = runtime().utils, watch = new Stopwatch(0);
        expect(watch.lastAction).toBe(1050);
    });
    test('updates Stopwatch only after a successful awaited action and leaves failed work eligible for a later caller', async () => {
        const { Stopwatch } = runtime().utils, watch = new Stopwatch(10), error = Error('Action failed');
        jest.advanceTimersByTime(10);
        await expect(watch.tick(() => Promise.reject(error))).rejects.toBe(error);
        expect(watch.lastAction).toBe(1000);
        let release;
        const pending = watch.tick(() => new Promise(resolve => { release = resolve; }));
        jest.advanceTimersByTime(40); expect(watch.lastAction).toBe(1000);
        release(); await pending; expect(watch.lastAction).toBe(1050);
        let called = false; await watch.tick(() => { called = true; }); expect(called).toBe(false);
    });
});

describe.each(['video', 'audio'])('source local %s metadata duration', kind => {
    function fixture({ duration = 12.375, event = 'loadedmetadata', cleanupError, sourceError } = {}) {
        const created = [], sources = [], removed = [], resets = [], playback = [], requests = [], revoked = [], attached = [];
        const callbacks = {};
        const media = {
            duration, onloadedmetadata: null, onerror: null,
            set src(value) {
                sources.push(value);
                callbacks.metadata = this.onloadedmetadata; callbacks.error = this.onerror;
                if (sourceError) throw sourceError;
                if (event === 'loadedmetadata') this.onloadedmetadata();
                if (event === 'error') this.onerror();
            },
            removeAttribute(name) {
                removed.push(name);
                this.duration = NaN;
                if (cleanupError === 'remove') throw Error('Source removal failed');
            },
            load() {
                resets.push(true);
                this.onerror?.(); this.onloadedmetadata?.();
                if (cleanupError === 'load') throw Error('Decoder reset failed');
            },
            play() { playback.push(true); throw Error('Unexpected media playback'); },
        };
        const w = {
            document: {
                createElement(tag) { created.push(tag); return media; },
                body: { append(...nodes) { attached.push(...nodes); }, appendChild(node) { attached.push(node); return node; } },
            },
            fetch(...args) { requests.push(args); throw Error('Unexpected media fetch'); },
            URL: { revokeObjectURL(url) { revoked.push(url); } },
        };
        const { utils } = runtime(w);
        return { getDuration: kind === 'video' ? utils.getVideoDurationFromDataURL : utils.getAudioDurationFromDataURL,
            media, callbacks, created, sources, removed, resets, playback, requests, revoked, attached };
    }
    function expectReleased(value, source) {
        expect(value.created).toEqual([kind]); expect(value.sources).toEqual([source]);
        expect(value.media.onloadedmetadata).toBeNull(); expect(value.media.onerror).toBeNull();
        expect(value.removed).toEqual(['src']); expect(value.resets).toEqual([true]);
        expect(value.playback).toEqual([]); expect(value.requests).toEqual([]);
        expect(value.revoked).toEqual([]); expect(value.attached).toEqual([]);
    }
    test.each([
        { label: 'fractional', duration: 12.375 }, { label: 'zero', duration: 0 },
        { label: 'NaN', duration: NaN }, { label: 'Infinity', duration: Infinity },
    ])('resolves the exact $label duration from synchronous data metadata without playback', async ({ duration }) => {
        const value = fixture({ duration }), source = `data:${kind}/mp4;base64,local`;
        await expect(value.getDuration(source)).resolves.toBe(duration);
        expectReleased(value, source);
    });
    test('accepts blob metadata without fetching or revoking the caller URL', async () => {
        const value = fixture({ duration: 2.25, event: null }), source = 'blob:https://extension.invalid/local-media';
        const result = value.getDuration(source);
        expect(value.sources).toEqual([source]); expect(value.removed).toEqual([]);
        value.callbacks.metadata();
        await expect(result).resolves.toBe(2.25);
        expectReleased(value, source);
    });
    test('rejects decoder errors with the source error and releases once without retries or playback', async () => {
        const value = fixture({ event: null }), source = `data:${kind}/mp4;base64,invalid`;
        const result = value.getDuration(source), rejected = expect(result).rejects.toEqual(new Error(`Failed to load ${kind}`));
        value.callbacks.error();
        value.callbacks.metadata(); value.callbacks.error();
        await rejected;
        expectReleased(value, source);
    });
    test('keeps the first metadata result when stale metadata and error callbacks repeat after cleanup', async () => {
        const value = fixture({ duration: 4.625, event: null }), source = `data:${kind}/mp4;base64,local`;
        const result = value.getDuration(source);
        value.callbacks.metadata();
        value.callbacks.error(); value.callbacks.metadata();
        await expect(result).resolves.toBe(4.625);
        expectReleased(value, source);
    });
    test('rejects remote and relative URLs before creating or loading media', async () => {
        const value = fixture();
        for (const source of ['https://private.invalid/media', 'http://localhost/media', '//private.invalid/media', '/api/media', 'file:///private/media', `https://private.invalid/data:${kind}/mp4`, `datax:${kind}/mp4`, 'javascript:fetch("/private")']) {
            await expect(value.getDuration(source)).rejects.toThrow(`Only local data/blob ${kind}`);
        }
        expect(value.created).toEqual([]); expect(value.sources).toEqual([]);
        expect(value.removed).toEqual([]); expect(value.resets).toEqual([]);
        expect(value.playback).toEqual([]); expect(value.requests).toEqual([]);
        expect(value.revoked).toEqual([]); expect(value.attached).toEqual([]);
    });
    test.each(['remove', 'load'])('preserves metadata and decoder errors when %s cleanup throws', async cleanupError => {
        const source = `data:${kind}/mp4;base64,local`, success = fixture({ duration: 0.125, cleanupError });
        await expect(success.getDuration(source)).resolves.toBe(0.125);
        expectReleased(success, source);
        const failure = fixture({ event: 'error', cleanupError });
        await expect(failure.getDuration(source)).rejects.toEqual(new Error(`Failed to load ${kind}`));
        expectReleased(failure, source);
    });
    test('preserves source assignment failures and releases without retries', async () => {
        const sourceError = Error('Source assignment failed'), value = fixture({ sourceError }), source = 'blob:null/local-media';
        await expect(value.getDuration(source)).rejects.toBe(sourceError);
        expectReleased(value, source);
    });
});

describe('source local image thumbnails', () => {
    test.each([
        [100, 200, null, null, 100, 200], [100, 200, 2048, 2048, 100, 200],
        [4000, 2000, 2048, 2048, 2048, 1024], [2000, 4000, 2048, 2048, 1024, 2048],
        [333, 1000, null, 512, 170, 512], [1000, 333, 512, null, 512, 170],
        // Source uses orientation, not a generic rectangle-fit algorithm.
        [600, 1000, 100, 900, 540, 900], [1, 10000, 2, 2, 0, 2],
    ])('retains source rounded dimensions for %sx%s in %sx%s', (width, height, maxWidth, maxHeight, thumbnailWidth, thumbnailHeight) => {
        expect(runtime().utils.calculateThumbnailSize(width, height, maxWidth, maxHeight)).toEqual({ thumbnailWidth, thumbnailHeight });
    });
    function fixture({ decode = true, context = true, encodeError, width = 4000, height = 2000 } = {}) {
        const loads = [], draws = [], fills = [], encodes = [];
        const ctx = { fillRect: (...args) => fills.push(args), drawImage: (...args) => draws.push(args) };
        const canvas = { getContext: () => context ? ctx : null, toDataURL(type) { if (encodeError) throw encodeError; encodes.push(type); return 'data:' + type + ';base64,converted'; } };
        const w = { Image: class {
            width = width; height = height;
            set src(value) { loads.push(value); queueMicrotask(() => decode ? this.onload() : this.onerror()); }
        }, document: { createElement: tag => { if (tag !== 'canvas') throw Error('Unexpected element'); return canvas; } } };
        return { ...runtime(w), loads, draws, fills, encodes, ctx, canvas };
    }
    test('decodes locally, fills white, smooths and encodes the resized image as JPEG', async () => {
        const value = fixture();
        expect(await value.utils.createThumbnail('data:image/png;base64,local', 2048, 2048)).toBe('data:image/jpeg;base64,converted');
        expect(value.loads).toEqual(['data:image/png;base64,local']);
        expect(value.canvas).toMatchObject({ width: 2048, height: 1024 });
        expect(value.ctx).toMatchObject({ imageSmoothingEnabled: true, imageSmoothingQuality: 'high', fillStyle: 'white' });
        expect(value.fills).toEqual([[0, 0, 2048, 1024]]);
        expect(value.draws[0].slice(1)).toEqual([0, 0, 2048, 1024]); expect(value.encodes).toEqual(['image/jpeg']);
    });
    test('supports raw base64 and explicit format without upscaling', async () => {
        const value = fixture({ width: 2, height: 3 });
        expect(await value.utils.createThumbnail('raw-base64', null, null, 'image/png')).toBe('data:image/png;base64,converted');
        expect(value.loads).toEqual(['data:image/jpeg;base64,raw-base64']);
        expect(value.canvas).toMatchObject({ width: 2, height: 3 });
    });
    test('rejects remote data-looking URLs before loading and never retries decoder or canvas failures', async () => {
        const value = fixture();
        await expect(value.utils.createThumbnail('https://private.invalid/data:image/png')).rejects.toThrow('Only local data images');
        expect(value.loads).toEqual([]);
        const invalid = fixture({ decode: false });
        await expect(invalid.utils.createThumbnail('https://private.invalid/image')).rejects.toThrow('Failed to load the image.');
        expect(invalid.loads).toEqual(['data:image/jpeg;base64,https://private.invalid/image']); expect(invalid.draws).toEqual([]);
        await expect(fixture({ context: false }).utils.createThumbnail('data:image/png;base64,local')).rejects.toThrow('Image conversion is unavailable');
        const failure = Error('Canvas encoding failed'); const broken = fixture({ encodeError: failure });
        await expect(broken.utils.createThumbnail('data:image/png;base64,local')).rejects.toBe(failure); expect(broken.draws).toHaveLength(1);
    });
});

// Same realm DOM/jQuery setup as the existing source display tests. The
// formatter is a text-escaping seam; real sanitizer integration is browser QA.
async function reasoningDisplay(chat, { autoExpand = true, showHidden = false, trimSpaces = true, locale = 'en-US', limit, mutateReasoning, source = {} } = {}) {
    const { window, document } = parseHTML('<html><body><div id="chat"></div><details class="mes_reasoning_details" id="outside-reasoning" open data-has-content="true"></details></body></html>');
    window.location = { href: 'https://display.invalid/' };
    document.implementation = { createHTMLDocument: () => parseHTML('<html><head></head><body></body></html>').document };
    window.jQuery = window.$ = jquery(window);
    window.parent = window;
    window.moment = moment;
    window.requestAnimationFrame = () => 1;
    window.cancelAnimationFrame = () => {};
    window.__extensionAvatarUrl = value => value;
    window.__extensionThumbnailUrl = (type, file) => `https://avatars.invalid/${type}/${file}`;
    if (limit !== undefined) window.__extensionChatLimit = limit;
    for (const [index, message] of chat.entries()) {
        const row = document.createElement('div'); row.className = 'mes'; row.setAttribute('mesid', String(index)); row.setAttribute('ch_name', message.name);
        const text = document.createElement('div'); text.className = 'mes_text'; text.textContent = 'Initial fallback'; row.append(text);
        document.getElementById('chat').append(row);
    }
    const requests = [], warnings = [], formats = [], events = [], renderRequests = [];
    window.toastr = { options: {}, subscribe() {}, getContainer: () => ({ length: 0 }), warning: (...args) => warnings.push(args) };
    const unsupported = feature => { throw Error(`Unsupported: ${feature}`); };
    const core = installExtensionRuntime(window, { unsupported, diagnostic: error => { throw error; }, clean: value => value }, event_types, locale);
    const settings = { mainApi: 'openai', source: 'custom', showThoughts: true, textGenType: '', trimSpaces, streamFadeIn: source.streamFadeIn ?? false,
        reasoning: { name: 'Think XML', auto_parse: source.autoParse ?? false, auto_expand: autoExpand, show_hidden: showHidden, prefix: '<think>', suffix: '</think>', separator: '\n' } };
    const emitEvent = async (...args) => {
        if (args[0] === 'TH_REQUEST_RENDER_MESSAGE') renderRequests.push(args);
        else { events.push(args); await source.emit?.(...args); }
    };
    const request = async (operation, args) => {
        requests.push([operation, args]);
        if (operation === 'reasoning.settings') return structuredClone(settings);
        if (operation === 'characters.snapshot') return { characters: [{ name: 'Ada', avatar: 'ada.png' }], characterId: 0 };
        if (operation === 'chat.snapshot') return { bound: true, chat, chatMetadata: {} };
        if (operation === 'provider.status') return 'no_connection';
        throw Error(`Unexpected native request: ${operation}`);
    };
    let script;
    const modules = installExtensionCompatibility(window, { unsupported, request, utils: core.utils, i18n: core.i18n,
        getContext: () => source.context ?? script, getChatSnapshot: () => source.snapshot?.() ?? script.getChatSnapshot(), mutateReasoning,
        getChatCompletionModel: source.model ?? (() => 'gpt-4o'), getReasoningRegexedString: source.regex ?? (text => text),
        formatReasoningMessage: (text, messageId) => script.messageFormatting(text, '', false, false, messageId, {}, true),
        applyReasoningStreamFadeIn: source.fade, events: event_types,
        eventSource: { emit: emitEvent } });
    const reasoning = modules['/scripts/reasoning.js'];
    const escaped = text => { const span = document.createElement('span'); span.textContent = text; return span.innerHTML; };
    script = installExtensionScript(window, { unsupported, request, utils: core.utils, reasoning, personas: { user_avatar: 'reader.png' },
        cleanup: { initialize: async () => {} }, getContext: () => core.i18n,
        getChatScrollSetting: name => name === 'auto_scroll_chat_to_bottom',
        eventSource: { emit: emitEvent }, events: event_types,
        browserDisplay: { initialize: async () => {}, reloadMarkdownProcessor() {}, messageFormatting: (...args) => { formats.push(args); return escaped(args[0]); } } });
    await reasoning.initialize(); await script.initialize(); requests.length = 0;
    return { window, document, script, modules, reasoning, settings, requests, warnings, formats, events, renderRequests, utils: core.utils,
        commands: modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands,
        mounted: chat.map((message, index) => ({ index, isUser: !!message.is_user })),
        rows: () => [...document.querySelectorAll('#chat > .mes')],
        details: () => [...document.querySelectorAll('#chat .mes_reasoning_details')],
    };
}

describe('source display APIs without a browser-owned chat surface', () => {
    test('fails explicitly for formatting, lookup, and refresh entry points', async () => {
        const { script } = await reasoningDisplay([]);
        expect(() => script.formatAsDisplayedMessage('text')).toThrow(/complete source chat selection and displayed-message formatting lifecycle are not bound/);
        expect(() => script.retrieveDisplayedMessage(0)).toThrow(/source-identity-validated displayed-message lookup is not bound/);
        await expect(script.refreshOneMessage(0)).rejects.toThrow(/source display lifecycle events and display receipt semantics are not bound/);
    });
});

describe('source personas.js autoSelectPersona', () => {
    test.each(['selected', 'retired', 'changed'])('group connection chooser only publishes to the original active catalog (%s)', async outcome => {
        const { window, document } = parseHTML('<html><body><div id="persona_connections_list"></div></body></html>');
        const context = { groupId: 'team', characters: [{ avatar: 'Ada.png' }], groups: [{ id: 'team', name: 'Team' }], chatMetadata: {} };
        const group = { type: 'group', id: 'team' };
        const catalog = { revision: 'before', username: 'A', selectedId: 'a.png', personas: [{ id: 'a.png' }, { id: 'b.png' }], powerUser: {
            personas: { 'a.png': 'A', 'b.png': 'B' }, persona_descriptions: {
                'a.png': { connections: [{ type: 'character', id: 'Ada.png' }, group, { type: 'group', id: 'missing' }] },
                'b.png': { connections: [group] }, 'collision.png': { connections: [{ type: 'character', id: 'team' }] },
            },
        } };
        const publish = jest.fn(), images = [], writes = [];
        window.jQuery = node => node;
        window.__extensionSetPersonaAvatar = id => images.push(id);
        const module = installExtensionCompatibility(window, { ...personaHost, sourcePersonas: true, events: event_types,
            getContext: () => context, getChatSnapshot: () => ({ chat: [{ force_avatar: 'User Avatars/b.png' }] }), eventSource: { emit: publish },
            buildAvatarList(list, entities) {
                for (const { type, id } of entities) {
                    const avatar = document.createElement('div'); avatar.className = 'avatar'; avatar.dataset.type = type; avatar.dataset.pid = id; list.append(avatar);
                }
            },
            popup: { POPUP_TYPE: { TEXT: 1 }, Popup: class {
                constructor(content) { this.content = content; }
                async show() {
                    expect(this.content.querySelector('.is_active').dataset.pid).toBe('b.png');
                    if (outcome === 'changed') context.groupId = 'other';
                    if (outcome === 'retired') window.dispatchEvent(new window.Event('pagehide'));
                    return outcome === 'selected' ? 101 : 2;
                }
            } },
            request: async (operation, args) => {
                if (operation === 'personas.read') return catalog;
                if (operation === 'personas.avatars') return ['a.png', 'b.png'];
                if (operation === 'personas.image') return 'data:image/png;base64,AA==';
                writes.push([operation, args]);
                if (operation === 'personas.select.start') return personaSelection({ ...catalog, username: 'B', selectedId: 'b.png', revision: 'after' });
                throw Error(operation);
            },
        })['/scripts/personas.js'];
        await module.initialize(); await module.startAutomaticLifecycle();
        module.updatePersonaConnectionsAvatarList();
        expect([...document.querySelectorAll('#persona_connections_list .avatar')].map(row => row.dataset.type)).toEqual(['character', 'group']);
        if (outcome === 'selected') {
            await module.showCharConnections();
            expect(module.user_avatar).toBe('b.png');
            expect(publish).toHaveBeenCalledWith(event_types.PERSONA_CHANGED, 'b.png');
        } else {
            await expect(module.showCharConnections()).rejects.toThrow('context changed');
            expect(writes).toEqual([]);
        }
        expect(images).toEqual(['a.png', 'b.png']);
    });

    test('a stale Persona layout receipt never changes the grid or repeats a write; explicit render restores account state', async () => {
        const { window, document } = parseHTML('<html><body></body></html>');
        const catalog = { revision: 'before', selectedId: '', username: 'User', personas: [], powerUser: { personas: {}, persona_descriptions: {} } };
        const view = { revision: 'before', fresh: true, avatars: [], sort: 'asc', perPage: 5, grid: false, viewRevision: 'first' };
        const writes = [], errors = [];
        window.toastr = { error: message => errors.push(message) };
        const module = installExtensionCompatibility(window, { ...personaHost, sourcePersonas: true, events: event_types,
            request: async (op, args) => {
                if (op === 'personas.read') return catalog;
                if (op === 'personas.render') return { ...view };
                if (op !== 'personas.view') throw Error(op);
                writes.push(args);
                return { ...view, grid: true, fresh: false };
            },
        })['/scripts/personas.js'];
        await module.initialize(); await module.getUserAvatars();
        const panel = document.getElementById('persona-management-button'), grid = document.getElementById('persona_grid_toggle');
        await grid.onclick();
        expect(writes).toEqual([]);
        panel.open = true;
        await Promise.all([grid.onclick(), grid.onclick()]);
        expect(errors[0]).toContain('Reload the list');
        expect(grid.getAttribute('aria-pressed')).toBe('false');
        expect(grid.disabled).toBe(true);
        await grid.onclick();
        expect(writes).toEqual([{ expectedRevision: 'before', viewRevision: 'first', grid: true }]);
        Object.assign(view, { grid: true, perPage: 25, sort: 'desc', viewRevision: 'second' });
        await module.getUserAvatars();
        expect(grid.disabled).toBe(false);
        expect(document.querySelector('#user_avatar_block.gridView')).not.toBeNull();
        expect(document.querySelector('#persona_sort_order').value).toBe('desc');
        expect(document.querySelector('#persona_pagination_container select').value).toBe('25');
    });
    test.each([true, false])('automatic Persona drawer uses committed chat metadata and only follows changed identities (switch=%s)', async switched => {
        const { window, document } = parseHTML('<html><body></body></html>');
        const avatars = ['a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'z.png'];
        const names = Object.fromEntries(avatars.map(id => [id, id[0]]));
        const catalog = { revision: 'before', username: 'a', selectedId: 'a.png', personas: avatars.map(id => ({ id, name: names[id] })),
            powerUser: { personas: names, persona_descriptions: {}, persona_auto_lock: true } };
        const context = { chatId: 'room', chatMetadata: {} }, id = switched ? 'z.png' : 'a.png';
        const events = [];
        const module = installExtensionCompatibility(window, { ...personaHost, sourcePersonas: true, events: event_types, personaAutoEnabled: true,
            getContext: () => context, getChatSnapshot: () => ({ bound: true }),
            publishPersonaTranscript: async chat => { context.chatMetadata = chat.metadata; },
            eventSource: { on() {}, emit: async event => events.push([event, document.querySelector('.selected.locked_to_chat')?.dataset.avatarId]) },
            request: async op => {
                if (op === 'personas.read') return catalog;
                if (op === 'personas.render') return { revision: 'before', fresh: true, avatars, perPage: 5, sort: 'asc', grid: false, viewRevision: 'initial' };
                if (op === 'personas.auto.inspect') return { bindingId: 'binding', inspection: { phase: 'resolve', choiceIds: [] }, catalog };
                if (op === 'personas.auto.start') return personaSelection({ ...catalog, selectedId: id, username: names[id] }, {
                    reason: 'default', autoLocked: true, identityChanged: switched, chat: { metadata: { persona: id } },
                });
                throw Error(op);
            },
        })['/scripts/personas.js'];
        await module.initialize();
        await module.getUserAvatars(true, switched ? 'a.png' : 'z.png');
        await module.startAutomaticLifecycle();
        expect(document.querySelector('#persona_pagination_container output').textContent).toBe('2 / 2');
        expect(document.getElementById('lock_user_name').getAttribute('aria-pressed')).toBe('true');
        expect(events).toEqual(switched ? [[event_types.PERSONA_CHANGED, id]] : []);
    });

    test('pages the sorted source list without reordering filenames and follows a selected Persona across pages', async () => {
        const { window, document } = parseHTML('<html><body></body></html>');
        const avatars = ['z', 'e', 'a', 'b', 'c', 'd'].map(name => name + '.png');
        const names = Object.fromEntries(avatars.map(id => [id, id[0]]));
        const catalog = { revision: 'before', username: 'a', selectedId: 'a.png', personas: avatars.map(id => ({ id, name: names[id] })),
            powerUser: { personas: names, default_persona: 'z.png', persona_descriptions: { 'z.png': { description: '<em>literal</em>', title: 'Last', connections: [{ type: 'group', id: 'team' }] } } } };
        const start = jest.fn(id => personaSelection({ ...catalog, username: 'b', selectedId: id, revision: 'next' }));
        const events = [];
        const metadata = { persona: 'z.png' };
        let finish;
        const executePersonaLock = jest.fn(() => new Promise(resolve => { finish = resolve; }));
        const module = installExtensionCompatibility(window, { ...personaHost, sourcePersonas: true, events: event_types,
            executePersonaLock, getContext: () => ({ groupId: 'team', chatMetadata: metadata }), eventSource: { emit: async (...args) => events.push(args) },
            request: async (op, args) => {
                if (op === 'personas.read') return catalog;
                if (op === 'personas.render') return { revision: args.expectedRevision, fresh: true, avatars, perPage: 5, sort: 'asc', grid: false, viewRevision: 'initial' };
                if (op === 'personas.select.start') return start(args.id);
                throw Error(op);
            },
        })['/scripts/personas.js'];
        await module.initialize();
        expect(await module.getUserAvatars(true, 'z.png')).toEqual(['z.png', 'e.png', 'a.png', 'b.png', 'c.png', 'd.png']);
        const rows = () => [...document.querySelectorAll('#user_avatar_block .avatar-container')].map(row => row.dataset.avatarId);
        expect(rows()).toEqual(['z.png']);
        expect(document.querySelector('.locked_to_chat.default_persona .ch_description').textContent.trim()).toBe('<em>literal</em>');
        expect(document.querySelector('em')).toBeNull();
        const panel = document.getElementById('persona-management-button');
        const scopeLock = document.getElementById('lock_persona_to_char');
        const hint = document.getElementById('persona_connections_info_block');
        expect(scopeLock.textContent).toBe('Group lock');
        expect(document.getElementById('lock_user_name').disabled).toBe(true);
        expect(hint.title).toContain('Chat persona: z');
        scopeLock.click();
        expect(executePersonaLock).not.toHaveBeenCalled();
        const last = document.querySelector('.avatar-container');
        expect(last.querySelector('.persona-status').textContent).toBe('Default · Chat lock · Group lock');
        last.click();
        await Promise.resolve();
        expect(start).not.toHaveBeenCalled();
        document.querySelector('[aria-label="Previous page"]').click();
        expect(rows()).toEqual(['a.png', 'b.png', 'c.png', 'd.png', 'e.png']);
        document.querySelector('[aria-label="Next page"]').click();
        expect(rows()).toEqual(['z.png']);
        panel.open = true;
        last.click();
        await Promise.resolve();
        expect(start).not.toHaveBeenCalled();
        panel.open = false;
        await module.setUserAvatar('b.png', { navigateToCurrent: true });
        expect(document.querySelector('.avatar-container.selected').dataset.avatarId).toBe('b.png');
        expect(document.querySelector('.selected .persona-status').textContent).toBe('Current');
        metadata.persona = 'b.png';
        document.getElementById('persona_search_bar').oninput();
        expect(hint.textContent).toBe('');
        delete metadata.persona;
        document.getElementById('persona_search_bar').oninput();
        expect(hint.title).toContain('Default persona: z');
        expect(hint.title).not.toContain('Chat persona:');
        panel.open = true;
        const pending = scopeLock.onclick();
        await scopeLock.onclick();
        document.getElementById('lock_persona_default').click();
        expect(executePersonaLock.mock.calls).toEqual([['character', 'toggle']]);
        finish(true);
        await pending;
        expect(scopeLock.disabled).toBe(false);
        expect(start.mock.calls).toEqual([['b.png']]);
        expect(events).toEqual([[event_types.PERSONA_CHANGED, 'b.png']]);
    });
    test('projects source Persona avatar entities and list options without granting settings writes', async () => {
        const { window } = parseHTML('<html><body><section id="list"></section></body></html>');
        window.location = { href: 'https://display.invalid/' };
        window.document.implementation = { createHTMLDocument: () => parseHTML('<html></html>').document };
        window.jQuery = jquery(window);
        const buildAvatarList = jest.fn(), request = jest.fn(async () => ({ selectedId: 'owner.png', username: 'Owner', personas: [{ id: 'owner.png', name: 'Owner' }],
            powerUser: { personas: { 'owner.png': 'Owner' }, persona_descriptions: { 'owner.png': { description: 'Description' } }, default_persona: 'owner.png' } }));
        const module = installExtensionCompatibility(window, { unsupported: name => { throw Error(name); }, request, sourcePersonas: true, buildAvatarList })['/scripts/personas.js'];
        expect(() => module.buildPersonaAvatarList('#list', ['owner.png'])).toThrow('not bound');
        await module.initialize();
        expect(module.buildPersonaAvatarList('#list', ['owner.png', 'missing.png'], { empty: false, interactable: true, highlightFavs: false })).toBeUndefined();
        const [block, entities, options] = buildAvatarList.mock.calls[0];
        expect(block[0]).toBe(window.document.getElementById('list'));
        expect(entities).toEqual([{ type: 'persona', id: 'owner.png', item: { name: 'Owner', description: 'Description', avatar: 'owner.png', fav: true } },
            { type: 'persona', id: 'missing.png', item: { name: undefined, description: '', avatar: 'missing.png', fav: false } }]);
        expect(options).toEqual({ empty: false, interactable: true, highlightFavs: false });
        expect(request).toHaveBeenCalledTimes(1);
    });
    async function fixture({ names = { 'first.png': 'Écho', 'next.png': 'echo', 'other.png': 'Other', 'echo.png': 'Avatar owner' }, selectedId = 'other.png', mode, authorized = true,
        automatic, context = { characters: [], chatMetadata: {} }, descriptions = {}, defaultPersona = null, notifications = false, autoLock = false, panelOpen = false, username = 'Initial', flush = async () => {}, hold = () => () => {} } = {}) {
        const calls = [], warnings = [], events = [], notices = [], order = [];
        const zoom = { remove: jest.fn() }, avatar = { setAttribute: jest.fn() };
        const powerUser = { personas: names, persona_descriptions: descriptions, default_persona: defaultPersona, persona_description: '',
            persona_show_notifications: notifications, persona_auto_lock: autoLock,
            persona_description_position: 0, persona_description_depth: 2, persona_description_role: 0, persona_description_lorebook: '' };
        const snapshot = { revision: 'rev-1', selectedId, username, personas: Object.entries(names).map(([id, name]) => ({ id, name: String(name) })), powerUser };
        const modules = installExtensionCompatibility({ addEventListener() {}, __extensionThumbnailUrl: (_, id) => 'avatar:' + id, document: { getElementById: () => null, querySelector: () => ({ classList: { contains: () => panelOpen } }), querySelectorAll: selector => !automatic ? [] : selector === '.zoomed_avatar[forchar]' ? [zoom] : selector.includes('is_user') ? [avatar] : [] }, toastr: {
            warning: message => warnings.push(message),
            success: (...args) => { notices.push(['success', ...args]); order.push('notice'); },
            info: (...args) => { notices.push(['info', ...args]); order.push('notice'); },
        } }, {
            unsupported: name => { throw Error(`Unsupported: ${name}`); }, sourcePersonas: authorized, events: event_types,
            ...personaHost, personaAutoEnabled: !!automatic, flushPersonaWrites: flush, holdPersonaSettings: hold,
            getContext: () => context,
            getChatSnapshot: () => ({ bound: !!context.chatId, chatMetadata: context.chatMetadata }),
            utils: { escapeHtml: value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;') },
            updateChatMetadata: metadata => { context.chatMetadata = metadata; },
            request: async (operation, args) => {
                calls.push([operation, args]);
                if (operation === 'personas.read') return { ...snapshot };
                if (operation === 'personas.auto.inspect') return { bindingId: 'binding', inspection: { phase: 'resolve', choiceIds: [] } };
                if (operation === 'personas.auto.start') {
                    order.push('ack');
                    const id = automatic.id;
                    return personaSelection({ ...snapshot, selectedId: id, username: names[id] }, {
                        reason: automatic.reason, identityChanged: id !== selectedId, autoLocked: autoLock && context.chatMetadata.persona !== id,
                        chatMetadata: autoLock ? { persona: id } : context.chatMetadata,
                    });
                }
                if (operation === 'personas.select.cancel') return { invocationId: args.invocationId, state: 'done' };
                if (operation !== 'personas.select.start') throw Error(`Unexpected operation: ${operation}`);
                if (mode === 'failed') throw Error('Selection failed');
                order.push('ack');
                return personaSelection({ ...snapshot, revision: 'rev-2', selectedId: args.id, username: String(names[args.id]) }, {
                    autoLocked: autoLock,
                    ...(autoLock ? { chatMetadata: { ...context.chatMetadata, persona: args.id } } : {}),
                    requiresReview: mode === 'requires review',
                });
            },
            eventSource: { on() {}, emit: async (...args) => { events.push(args); order.push('event'); } },
        });
        const personas = modules['/scripts/personas.js'];
        await personas.initialize();
        expect(personas.isPersonaPanelOpen()).toBe(panelOpen);
        return { avatar, zoom, personas, snapshot, calls, warnings, events, powerUser, context, notices, order };
    }
    test.each([
        ['connection', 'next.png', 'character', false, false, null, ['Temporary Persona', 'Persona Auto Selected']],
        ['panel', 'next.png', 'character', false, true, null, ['Persona Auto Selected']],
        ['auto-lock', 'next.png', 'character', true, false, null, ['Persona Auto Selected']],
        ['chat', 'next.png', 'chat', false, false, 'next.png', ['Persona Auto Selected']],
        ['already locked to destination', 'next.png', 'chat', true, false, 'next.png', ['Persona Auto Selected']],
        ['same', 'other.png', 'character', true, false, null, ['Persona Locked']],
        ['already locked', 'other.png', 'chat', true, false, 'other.png', []],
        ['same panel', 'other.png', 'default', true, true, null, []],
    ])('automatic Persona switch respects confirmed locks and only refreshes changed avatars: %s', async (_, id, reason, autoLock, panelOpen, lock, titles) => {
        const context = { name2: 'Ada', chatId: 'attached', chatMetadata: lock ? { persona: lock } : {} };
        const f = await fixture({ automatic: { id, reason }, context, autoLock, panelOpen, notifications: true,
            defaultPersona: 'other.png', names: { 'other.png': '<Default>', 'next.png': 'A & B' } });
        await f.personas.startAutomaticLifecycle();
        expect(f.notices.map(row => row[2])).toEqual(titles);
        const switched = id === 'next.png';
        expect(f.avatar.setAttribute).toHaveBeenCalledTimes(Number(switched));
        expect(f.zoom.remove).toHaveBeenCalledTimes(Number(switched));
        expect(f.events).toEqual(switched ? [[event_types.PERSONA_CHANGED, id]] : []);
        if (!switched) {
            if (titles.length) {
                expect(f.order).toEqual(['ack', 'notice']);
                expect(f.notices[0][1]).toBe('User persona <Default> is locked to Ada in this chat');
            }
            return;
        }
        expect(f.avatar.setAttribute).toHaveBeenCalledWith('src', 'avatar:next.png');
        expect(f.order).toEqual(titles.length === 2 ? ['ack', 'notice', 'event', 'notice'] : ['ack', 'event', 'notice']);
        const message = f.notices.at(-1)[1];
        expect(message).toContain('A &amp; B');
        expect(message.includes('Auto-locked')).toBe(autoLock);
        if (titles.length === 2) {
            f.notices[0][3].onclick();
            expect(f.notices.at(-1)[1]).toContain('Current Persona: A &amp; B<br />Default persona: &lt;Default&gt;');
        }
    });
    test.each([true, false])('reports only removed typed Persona connections with an open panel (notifications=%s)', async notifications => {
        const link = { type: 'group', id: 'team' }, other = { type: 'character', id: 'team' };
        const context = { groupId: 'team', name2: '<Team>', chatMetadata: {} };
        const f = await fixture({ context, panelOpen: true, notifications, username: '<User>', names: { 'other.png': 'Other', a: 'A&B', b: '<B>', c: 'Keep' },
            descriptions: { a: { connections: [link, link] }, b: { connections: [link] }, c: { connections: [other] } } });
        f.snapshot.revision = 'rev-2';
        f.powerUser.persona_descriptions = { 'other.png': { connections: [link] }, a: { connections: [] }, b: { connections: [] }, c: { connections: [other] } };
        await f.personas.applyPersonaLock('character', true, 'rev-2', () => {});
        await f.personas.applyPersonaLock('character', true, 'rev-2', () => {});
        expect(f.notices).toEqual(notifications ? [['success', 'User persona &lt;User&gt; is locked to character &lt;Team&gt;<br /><br />Unlinked existing personas: A&amp;B, &lt;B&gt;', 'Persona Locked', { escapeHtml: false }]] : []);
    });
    test('suppresses empty chat and missing connection unlock notices without suppressing a real unlock', async () => {
        const context = { chatId: 'chat', chatMetadata: {}, characters: [] };
        const f = await fixture({ notifications: true, context });
        await f.personas.applyPersonaLock('chat', false, 'rev-1', () => {});
        await f.personas.applyPersonaLock('character', false, 'rev-1', () => {});
        expect(f.notices).toEqual([]);
        context.chatMetadata.persona = 'other.png';
        await f.personas.applyPersonaLock('chat', false, 'rev-1', () => {});
        expect(f.notices).toEqual([['info', 'Persona Initial is now unlocked from this chat.', 'Persona Unlocked']]);
    });
    test('drains pending settings and macro writes before admitting explicit Persona selection', async () => {
        const pending = Promise.withResolvers();
        const f = await fixture({ flush: () => pending.promise });
        const selecting = f.personas.setUserAvatar('next.png');
        expect(f.calls).toEqual([['personas.read', {}]]);
        await expect(f.personas.setUserAvatar('first.png')).rejects.toThrow('unavailable');
        pending.resolve();
        await selecting;
        expect(f.calls).toEqual([['personas.read', {}], ['personas.select.start', { id: 'next.png', expectedRevision: 'rev-1' }]]);
        expect(f.events).toEqual([[event_types.PERSONA_CHANGED, 'next.png']]);
    });
    test.each(['Settings', 'Macro'])('does not admit or replay Persona selection after %s persistence fails', async kind => {
        const f = await fixture({ flush: async () => { throw Error(`${kind} write uncertain`); } });
        await expect(f.personas.setUserAvatar('next.png')).rejects.toThrow(`${kind} write uncertain`);
        await expect(f.personas.setUserAvatar('next.png')).rejects.toThrow('unavailable');
        expect(f.calls).toEqual([['personas.read', {}]]);
        expect(f.events).toEqual([]);
        expect(f.personas.user_avatar).toBe('other.png');
    });
    test.each([undefined, 'failed', 'requires review'])('releases deferred Persona settings only after acknowledged completion (%s)', async mode => {
        const released = [], held = [];
        const f = await fixture({ mode, hold: () => {
            held.push(true);
            return completed => released.push(completed);
        } });
        if (mode) await expect(f.personas.setUserAvatar('next.png')).rejects.toThrow(mode === 'failed' ? 'Selection failed' : 'requires new browser approval');
        else await f.personas.setUserAvatar('next.png');
        expect(held).toEqual([true]);
        expect(released).toEqual([mode === undefined]);
        expect(f.events).toEqual(mode ? [] : [[event_types.PERSONA_CHANGED, 'next.png']]);
    });
    test.each([
        { query: 'ECHO', selectedId: 'next.png', expected: 'next.png', changed: false },
        { query: 'ECHO', expected: 'first.png', changed: true, duplicate: true },
        { query: 'echo.png', expected: null, changed: false },
        { query: 'ignored', options: { personaKey: 'echo.png' }, expected: 'echo.png', changed: true },
        { query: ' echo ', expected: null, changed: false },
        { query: 'missing', expected: null, changed: false },
        { query: 'ignored', options: { personaKey: '' }, expected: 'other.png', changed: false },
        { query: '', selectedId: 'missing.png', expected: 'first.png', changed: true, duplicate: true },
    ])('uses source lookup precedence for $query / $options / $selectedId', async ({ query, selectedId, options, expected, changed, duplicate }) => {
        const f = await fixture({ selectedId });
        await expect(f.personas.autoSelectPersona(query, options)).resolves.toBe(expected !== null);
        expect(f.personas.user_avatar).toBe(expected ?? (selectedId ?? 'other.png'));
        expect(f.calls.filter(([operation]) => operation === 'personas.select.start')).toEqual(changed ? [['personas.select.start', { id: expected, expectedRevision: 'rev-1' }]] : []);
        expect(f.events).toEqual(changed ? [[event_types.PERSONA_CHANGED, expected]] : []);
        expect(f.warnings).toEqual(duplicate ? ['Multiple personas found for given conditions.'] : []);
    });
    test('keeps current name precedence ahead of an explicit avatar key', async () => {
        const f = await fixture({ names: { 'other.png': 'next.png', 'next.png': 'Next' } });
        await expect(f.personas.autoSelectPersona('ignored', { personaKey: 'next.png' })).resolves.toBe(true);
        expect(f.personas.user_avatar).toBe('other.png');
        expect(f.calls).toEqual([['personas.read', {}]]);
        expect(f.events).toEqual([]); expect(f.warnings).toEqual([]);
    });
    test('keeps empty catalogs as false and never grants selection without source authorization', async () => {
        const empty = await fixture({ names: {}, selectedId: '' });
        await expect(empty.personas.autoSelectPersona('')).resolves.toBe(false);
        expect(empty.calls).toEqual([['personas.read', {}]]);
        const denied = await fixture({ authorized: false });
        await expect(denied.personas.autoSelectPersona('Other')).rejects.toThrow('not loaded or authorized');
        expect(denied.calls).toEqual([['personas.read', {}]]);
    });
    test('does not coerce raw source names before matching or write after a source comparison failure', async () => {
        const f = await fixture({ names: { 'other.png': 17, 'next.png': 'Next' } });
        await expect(f.personas.autoSelectPersona('Next')).rejects.toThrow(TypeError);
        expect(f.calls).toEqual([['personas.read', {}]]); expect(f.events).toEqual([]);
        expect(f.powerUser.personas).toEqual({ 'other.png': 17, 'next.png': 'Next' });
        await expect(f.personas.autoSelectPersona('ignored', { personaKey: 'other.png' })).resolves.toBe(true);
    });
    test.each(['failed', 'requires review'])('never reports success or replays a %s selection', async mode => {
        const f = await fixture({ mode });
        await expect(f.personas.autoSelectPersona('Avatar owner')).rejects.toThrow(mode === 'failed' ? 'Selection failed' : 'requires new browser approval');
        await expect(f.personas.autoSelectPersona('Avatar owner')).rejects.toThrow('Reload');
        expect(f.calls).toEqual([['personas.read', {}], ['personas.select.start', { id: 'echo.png', expectedRevision: 'rev-1' }],
            ...(mode === 'requires review' ? [['personas.select.cancel', { invocationId: 'selection-1' }]] : [])]);
        expect(f.events).toEqual([]);
    });
    test.each([
        { title: 'normal name change', expected: ['Persona Changed'] },
        { title: 'same name', username: 'echo', expected: [] },
        { title: 'disabled notifications', notifications: false, expected: [] },
        { title: 'quiet selection', options: { toastPersonaNameChange: false }, expected: [] },
        { title: 'open management panel', panelOpen: true, expected: [] },
        { title: 'confirmed auto-lock', autoLock: true, expected: ['Persona Selected'] },
        { title: 'auto-lock with panel open', autoLock: true, panelOpen: true, expected: ['Persona Selected'] },
        { title: 'quiet auto-lock', autoLock: true, options: { toastPersonaNameChange: false }, expected: [] },
        { title: 'existing identical lock', autoLock: true, context: { chatMetadata: { persona: 'next.png' } }, expected: ['Persona Changed'] },
    ])('notifies after acknowledgement and before PERSONA_CHANGED: $title', async ({ expected, options, ...settings }) => {
        const f = await fixture({ notifications: true, ...settings });
        await f.personas.setUserAvatar('next.png', options);
        expect(f.notices.map(([, , title]) => title)).toEqual(expected);
        if (expected[0] === 'Persona Changed') expect(f.notices[0]).toEqual(['success', 'Your messages will now be sent as echo', 'Persona Changed']);
        if (expected[0] === 'Persona Selected') expect(f.notices[0]).toEqual(['success', 'Persona echo selected and auto-locked to current chat', 'Persona Selected']);
        expect(f.order).toEqual(['ack', ...expected.map(() => 'notice'), 'event']);
        await f.personas.setUserAvatar('next.png', options);
        expect(f.order).toEqual(['ack', ...expected.map(() => 'notice'), 'event']);
    });
    test.each([
        { title: 'different default without chat lock', defaultPersona: 'other.png', temporary: true },
        { title: 'different chat lock', context: { chatMetadata: { persona: 'other.png' } }, temporary: true },
        { title: 'current chat lock overrides different default', context: { chatMetadata: { persona: 'next.png' } }, defaultPersona: 'other.png', temporary: false },
        { title: 'quiet name change still reports temporary selection', options: { toastPersonaNameChange: false }, defaultPersona: 'other.png', temporary: true },
        { title: 'open panel suppresses temporary selection', panelOpen: true, defaultPersona: 'other.png', temporary: false },
    ])('preserves temporary-notice precedence: $title', async ({ temporary, options, ...settings }) => {
        const f = await fixture({ names: { 'other.png': 'Default <img src=x onerror=alert(1)>', 'next.png': 'Current <b>Name</b>' }, notifications: true, ...settings });
        await f.personas.setUserAvatar('next.png', options);
        const notice = f.notices.find(([kind]) => kind === 'info');
        expect(!!notice).toBe(temporary);
        if (temporary) {
            expect(notice[2]).toBe('Temporary Persona');
            expect(notice[3].preventDuplicates).toBe(true);
            notice[3].onclick();
            const detail = f.notices.at(-1);
            expect(detail).toEqual(['info', expect.stringContaining('Current Persona: Current &lt;b&gt;Name&lt;/b&gt;'), 'Temporary Persona', { escapeHtml: false }]);
            expect(detail[1]).toContain('<br /><br />Current Persona:');
            expect(detail[1]).not.toContain('<img');
            expect(detail[1]).not.toContain('<b>');
            if (settings.defaultPersona) expect(detail[1]).toContain('Default persona: Default &lt;img');
            else expect(detail[1]).toContain('Chat persona: Default &lt;img');
        }
    });
    test.each(['failed', 'requires review'])('does not show success or temporary notices after %s selection', async mode => {
        const f = await fixture({ mode, notifications: true, autoLock: true, defaultPersona: 'first.png' });
        await expect(f.personas.setUserAvatar('next.png')).rejects.toThrow();
        expect(f.notices).toEqual([]); expect(f.events).toEqual([]);
    });
    test('source Persona connection queries preserve descriptor order, raw IDs and group versus character lock matching without writes', async () => {
        const descriptions = {
            'first.png': { connections: [{ type: 'group', id: 'Ada.png' }] },
            'next.png': { connections: [{ type: 'character', id: 'Ada.png' }] },
            'other.png': { connections: [{ type: 'group', id: 'Group A' }] },
            'orphan.png': { connections: [{ type: 'character', id: 'Ada.png' }] },
            'empty.png': { connections: [{ type: 'character', id: '' }] },
            'number.png': { connections: [{ type: 'group', id: 0 }] },
        };
        const context = { characterId: 0, characters: [{ avatar: 'Ada.png' }], chatMetadata: { persona: 'other.png' } };
        const f = await fixture({ context, descriptions, defaultPersona: 'other.png' });
        const original = structuredClone(f.powerUser);
        expect(f.personas.getCurrentConnectionObj()).toEqual({ type: 'character', id: 'Ada.png' });
        const connected = f.personas.getConnectedPersonas();
        expect(connected).toEqual(['first.png', 'next.png', 'orphan.png']);
        connected.pop();
        expect(f.personas.getConnectedPersonas(null)).toEqual(['first.png', 'next.png', 'orphan.png']);
        expect(f.personas.getConnectedPersonas('')).toEqual(['empty.png']);
        expect(f.personas.getConnectedPersonas('ada.png')).toEqual([]);
        expect(f.personas.getConnectedPersonas(0)).toEqual(['number.png']);
        expect(f.personas.getConnectedPersonas('0')).toEqual([]);
        expect(f.personas.isPersonaConnectionLocked({ type: 'character', id: 'Ada.png' })).toBe(true);
        expect(f.personas.isPersonaConnectionLocked({ type: 'group', id: 'Ada.png' })).toBeFalsy();
        expect(f.personas.isPersonaLocked()).toBe(true);
        expect(f.personas.isPersonaLocked('default')).toBe(true);
        expect(f.personas.isPersonaLocked('character')).toBe(false);
        context.groupId = 'Group A';
        expect(f.personas.getCurrentConnectionObj()).toEqual({ type: 'group', id: 'Group A' });
        expect(f.personas.getConnectedPersonas()).toEqual(['other.png']);
        expect(f.personas.getConnectedPersonas('Ada.png')).toEqual(['first.png', 'next.png', 'orphan.png']);
        expect(f.personas.isPersonaConnectionLocked({ type: 'group', id: 'Group A' })).toBe(true);
        expect(f.personas.isPersonaConnectionLocked({ type: 'character', id: 'Group A' })).toBe(false);
        expect(f.personas.isPersonaLocked('character')).toBe(true);
        context.chatMetadata.persona = 'next.png';
        expect(f.personas.isPersonaLocked('chat')).toBe(false);
        expect(() => f.personas.isPersonaLocked('unknown')).toThrow('Unknown persona lock type: unknown');
        expect(f.powerUser).toEqual(original);
        expect(f.calls).toEqual([['personas.read', {}]]); expect(f.events).toEqual([]);
    });
    test('source Persona connection queries retain an empty selection and refuse unapproved settings', async () => {
        const empty = await fixture();
        expect(empty.personas.getCurrentConnectionObj()).toBeNull();
        expect(empty.personas.getConnectedPersonas()).toEqual([]);
        expect(empty.personas.isPersonaLocked('character')).toBe(false);
        const denied = await fixture({ authorized: false });
        for (const query of [() => denied.personas.getConnectedPersonas('Ada.png'), () => denied.personas.getCurrentConnectionObj(),
            () => denied.personas.isPersonaConnectionLocked({ type: 'character', id: 'Ada.png' }), () => denied.personas.isPersonaLocked('default')]) {
            expect(query).toThrow('not loaded or authorized');
        }
        expect(denied.calls).toEqual([['personas.read', {}]]); expect(denied.events).toEqual([]);
        const unloaded = installExtensionCompatibility({}, { unsupported: name => { throw Error(`Unsupported: ${name}`); } })['/scripts/personas.js'];
        expect(() => unloaded.getConnectedPersonas('Ada.png')).toThrow('not loaded or authorized');
    });
});

describe('browser source /setinput command', () => {
    function fixture() {
        const { window, document } = parseHTML('<html><body><form id="send_form"><textarea id="send_textarea">Retained draft</textarea></form></body></html>');
        window.location = { href: 'https://input.invalid/' };
        document.implementation = { createHTMLDocument: () => parseHTML('<html><head></head><body></body></html>').document };
        window.jQuery = jquery(window); window.parent = window;
        const modules = installExtensionCompatibility(window, { unsupported: name => { throw Error(`Unsupported: ${name}`); } });
        return { window, document, input: document.getElementById('send_textarea'),
            command: modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.setinput };
    }
    test.each(['New draft', 'Multiline\nsecond line', '<img src=x onerror="window.inputExecuted=true">{{setglobalvar::never::yes}}', '', null, undefined, false, 0])('sets the literal draft before the synchronous bubbling input event and returns the original %p', value => {
        const { window, document, input, command } = fixture(), observed = [];
        input.addEventListener('input', event => observed.push(['input', event.target.value, event.bubbles]));
        document.getElementById('send_form').addEventListener('input', event => observed.push(['form', event.target.value, event.bubbles]));
        expect(command.callback({}, value)).toBe(value);
        expect(input.value).toBe(value || '');
        expect(observed).toEqual([['input', value || '', true], ['form', value || '', true]]);
        expect(document.querySelector('img')).toBeNull(); expect(window.inputExecuted).toBeUndefined();
    });
    test.each(['missing', 'wrong-element', 'different-parent'])('rejects an unbound %s input without changing the retained draft', boundary => {
        const { window, document, input, command } = fixture();
        if (boundary === 'missing') input.remove();
        if (boundary === 'wrong-element') { input.remove(); const div = document.createElement('div'); div.id = 'send_textarea'; document.body.append(div); }
        if (boundary === 'different-parent') window.parent = {};
        expect(() => command.callback({}, 'Do not publish')).toThrow('actual same-realm browser message input is not loaded');
        expect(input.value).toBe('Retained draft');
    });
});

describe('source browser /chat-jump navigation', () => {
    let globals;
    beforeEach(() => { globals = Object.getOwnPropertyDescriptors(globalThis); });
    afterEach(() => {
        for (const key of Reflect.ownKeys(globalThis)) if (!Object.hasOwn(globals, key)) delete globalThis[key];
        Object.defineProperties(globalThis, globals);
    });
    async function fixture() {
        const f = await reasoningDisplay(Array.from({ length: 5 }, (_, index) => ({ name: 'Ada', mes: `Message ${index}` })));
        const chat = f.document.getElementById('chat'), scrolls = [], flashes = [], loads = [], waits = [];
        chat.scrollTop = 17;
        chat.getBoundingClientRect = () => ({ top: 20 });
        chat.scrollTo = options => { scrolls.push(options); chat.scrollTop = options.top; };
        f.rows().forEach(row => { row.getBoundingClientRect = () => ({ top: 220 }); });
        let pendingLoad;
        const sourceChat = {
            getFirstDisplayedMessageId: () => f.script.getFirstDisplayedMessageId(),
            showMoreMessages: async count => { loads.push(count); await pendingLoad?.(); },
        };
        chat.insertAdjacentHTML('beforebegin', '<div id="top-bar"></div><div id="top-settings-holder"></div><button hidden id="option_settings"></button>');
        const modules = installExtensionCompatibility(f.window, { unsupported: feature => { throw Error(feature); },
            getChatSnapshot: () => f.script.getChatSnapshot(), sourceChat,
            utils: { ...f.utils, delay: async ms => { waits.push(ms); }, flashHighlight: (row, ms) => flashes.push([row[0], ms]) } });
        return { ...f, chat, scrolls, flashes, loads, waits, sourceChat,
            setLoad: fn => { pendingLoad = fn; },
            commands: modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands };
    }
    test('panel toggles are reversible, local and cannot touch a replaced or retired document', async () => {
        const { window, document, chat, commands } = await fixture();
        const bar = document.getElementById('top-bar'), settings = document.getElementById('top-settings-holder');
        const restore = document.getElementById('option_settings');
        expect(commands.panels.callback({})).toBe('');
        expect([bar.style.display, settings.style.display, chat.style.borderRadius, restore.hidden]).toEqual(['none', 'none', '10px', false]);
        restore.click();
        expect([bar.style.display, settings.style.display, chat.style.borderRadius, restore.hidden]).toEqual(['', '', '', true]);
        expect(() => commands.panels.callback({ _abortController: { signal: { aborted: true } } })).toThrow('active source');
        expect(commands.togglepanels.callback({})).toBe('');
        const replacement = settings.cloneNode(true);
        settings.replaceWith(replacement);
        expect(() => commands.panels.callback({})).toThrow('active source');
        replacement.replaceWith(settings);
        window.dispatchEvent(new window.Event('pagehide'));
        restore.click();
        expect(bar.style.display).toBe('none');
        expect(() => commands.panels.callback({})).toThrow('active source');
    });
    test.each(['chat-jump', 'chat-scrollto', 'floor-teleport'])('scrolls the exact source row with %s and returns an empty pipe', async name => {
        const f = await fixture();
        expect(await f.commands[name].callback({}, '2')).toBe('');
        expect(f.scrolls).toEqual([{ top: 217, behavior: 'smooth' }]);
        expect(f.flashes).toEqual([[f.rows()[2], 2000]]); expect(f.loads).toEqual([]); expect(f.requests).toEqual([]);
    });
    test.each(['not-a-number', '-1', '5', 'Infinity', '-Infinity'])('warns without loading or scrolling for invalid index %s', async value => {
        const f = await fixture();
        expect(await f.commands['chat-jump'].callback({}, value)).toBe('');
        expect(f.warnings[0][0]).toContain(`Invalid message index: ${value}.`);
        expect(f.scrolls).toEqual([]); expect(f.flashes).toEqual([]); expect(f.loads).toEqual([]);
    });
    test.each(['0.5', '3'])('warns rather than falling back to another row when target %s is absent', async value => {
        const f = await fixture(); f.rows()[3].remove();
        expect(await f.commands['chat-jump'].callback({}, value)).toBe('');
        expect(f.warnings[0][0]).toContain(`Could not find element for message ${value}.`);
        expect(f.scrolls).toEqual([]); expect(f.flashes).toEqual([]);
    });
    test('loads the exact missing prefix then waits the source quick debounce before navigation', async () => {
        const f = await fixture(); f.rows().slice(0, 3).forEach(row => row.remove());
        f.setLoad(() => { const row = f.document.createElement('div'); row.className = 'mes'; row.setAttribute('mesid', '1'); row.getBoundingClientRect = () => ({ top: 120 }); f.chat.prepend(row); });
        expect(await f.commands['chat-jump'].callback({}, '1')).toBe('');
        expect(f.loads).toEqual([2]); expect(f.waits).toEqual([100]);
        expect(f.scrolls).toEqual([{ top: 117, behavior: 'smooth' }]);
    });
    test('does not invent history when no source row is displayed', async () => {
        const f = await fixture(); f.chat.replaceChildren();
        expect(await f.commands['chat-jump'].callback({}, '1')).toBe('');
        expect(f.loads).toEqual([]); expect(f.scrolls).toEqual([]); expect(f.warnings[0][0]).toContain('Could not find element');
    });
    test.each(['pagehide', 'freeze', 'parent', 'document', 'container', 'abort'])('rejects %s during history loading without scrolling stale or replacement rows', async boundary => {
        const f = await fixture(), controller = { signal: { aborted: false } };
        f.rows().slice(0, 3).forEach(row => row.remove());
        f.setLoad(() => {
            if (boundary === 'parent') f.window.parent = {};
            else if (boundary === 'document') Object.defineProperty(f.document, 'defaultView', { configurable: true, value: {} });
            else if (boundary === 'container') { const replacement = f.document.createElement('div'); replacement.id = 'chat'; f.chat.replaceWith(replacement); }
            else if (boundary === 'abort') controller.signal.aborted = true;
            else f.window.dispatchEvent(new f.window.Event(boundary));
        });
        await expect(f.commands['chat-jump'].callback({ _abortController: controller }, '1')).rejects.toThrow('same active source browser conversation');
        expect(f.loads).toEqual([2]); expect(f.scrolls).toEqual([]); expect(f.flashes).toEqual([]);
    });
    test('propagates loading failure once without navigation or automatic retry', async () => {
        const f = await fixture(); f.rows().slice(0, 3).forEach(row => row.remove()); f.setLoad(() => { throw Error('History formatting failed'); });
        await expect(f.commands['chat-jump'].callback({}, '0')).rejects.toThrow('History formatting failed');
        expect(f.loads).toEqual([3]); expect(f.waits).toEqual([]); expect(f.scrolls).toEqual([]);
    });
    test.each([
        [undefined, Number.MAX_SAFE_INTEGER], ['', Number.MAX_SAFE_INTEGER], ['not-a-number', Number.MAX_SAFE_INTEGER],
        ['0', 0], [0, Number.MAX_SAFE_INTEGER], ['2.5', 2.5], ['-2', -2], ['Infinity', Infinity],
    ])('preserves source chat-render count coercion for %p', async (number, count) => {
        const f = await fixture();
        expect(await f.commands['chat-render'].callback({}, number)).toBe('');
        expect(f.loads).toEqual([count]); expect(f.chat.scrollTop).toBe(17); expect(f.flashes).toEqual([]);
    });
    test.each(['true', '1', 'on'])('chat-render scroll=%s explicitly scrolls to the top', async scroll => {
        const f = await fixture();
        expect(await f.commands['chat-render'].callback({ scroll }, '2')).toBe('');
        expect(f.chat.scrollTop).toBe(0); expect(f.loads).toEqual([2]);
    });
    test.each(['false', '0', 'off', 'yes', ''])('chat-render scroll=%s preserves the source boolean helper false branch', async scroll => {
        const f = await fixture();
        expect(await f.commands['chat-render'].callback({ scroll }, '2')).toBe('');
        expect(f.chat.scrollTop).toBe(17); expect(f.loads).toEqual([2]);
    });
    test('does not perform a late chat-render scroll after cancellation during loading', async () => {
        const f = await fixture(), controller = { signal: { aborted: false } };
        f.setLoad(() => { controller.signal.aborted = true; });
        await expect(f.commands['chat-render'].callback({ scroll: 'true', _abortController: controller }, '2')).rejects.toThrow('same active source browser conversation');
        expect(f.chat.scrollTop).toBe(17); expect(f.loads).toEqual([2]);
    });
    test('rejects a standalone retained command instead of borrowing native display authority', async () => {
        const command = compatibility()['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands['chat-jump'];
        await expect(command.callback({}, '0')).rejects.toThrow('same active source browser conversation');
    });
});

describe('source browser flashHighlight lifetime', () => {
    function fixture() {
        const { window, document } = parseHTML('<html><head></head><body><div id="target"></div></body></html>');
        window.location = { href: 'https://flash.invalid/' }; window.parent = window;
        document.implementation = { createHTMLDocument: () => parseHTML('<html><head></head><body></body></html>').document };
        window.jQuery = jquery(window);
        const { utils } = runtime(window);
        return { window, document, utils, target: window.jQuery('#target') };
    }
    let globals;
    beforeEach(() => { globals = Object.getOwnPropertyDescriptors(globalThis); jest.useFakeTimers(); });
    afterEach(() => {
        jest.useRealTimers();
        for (const key of Reflect.ownKeys(globalThis)) if (!Object.hasOwn(globals, key)) delete globalThis[key];
        Object.defineProperties(globalThis, globals);
    });
    test('restarts the source flash cycle and clears classes and duration at the requested time', () => {
        const f = fixture();
        expect(f.utils.flashHighlight(f.target, 4500)).toBeUndefined();
        expect(f.target.hasClass('flash animated')).toBe(true); expect(f.target[0].style.getPropertyValue('--animation-duration')).toBe('2000ms');
        f.target.removeClass('flash animated'); jest.advanceTimersByTime(2000);
        expect(f.target.hasClass('flash animated')).toBe(true);
        jest.advanceTimersByTime(2500);
        expect(f.target.hasClass('flash')).toBe(false); expect(f.target[0].style.getPropertyValue('--animation-duration')).toBe('');
        expect(jest.getTimerCount()).toBe(0);
    });
    test.each(['pagehide', 'freeze', 'document', 'parent'])('cleans up timers and rejects retained calls after %s', boundary => {
        const f = fixture(); f.utils.flashHighlight(f.target);
        if (boundary === 'document') Object.defineProperty(f.document, 'defaultView', { configurable: true, value: {} });
        else if (boundary === 'parent') f.window.parent = {};
        else f.window.dispatchEvent(new f.window.Event(boundary));
        jest.advanceTimersByTime(2000);
        expect(f.target.hasClass('flash')).toBe(false); expect(jest.getTimerCount()).toBe(0);
        expect(() => f.utils.flashHighlight(f.target)).toThrow('owning browser document is not active');
    });
    test('rejects foreign/raw collections before adding classes or allocating timers', () => {
        const f = fixture(), other = fixture(), timers = jest.getTimerCount();
        expect(() => f.utils.flashHighlight(other.target)).toThrow('flashHighlight requires');
        expect(() => f.utils.flashHighlight(f.target[0])).toThrow('realm jQuery collection');
        expect(f.target.hasClass('flash')).toBe(false); expect(jest.getTimerCount()).toBe(timers);
    });
});

describe('browser source clipboard commands', () => {
    function fixture(clipboard) {
        const warnings = [], errors = [], calls = [];
        const w = { navigator: { clipboard }, toastr: { subscribe() {}, warning: message => warnings.push(message) }, console: { error: (...args) => errors.push(args) } };
        const { utils } = runtime(w);
        const modules = installExtensionCompatibility(w, { unsupported: name => { throw Error(name); }, utils,
            request: (...args) => { calls.push(args); throw Error('Clipboard must not call native resources'); } });
        const commands = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands;
        return { get: commands['clipboard-get'], set: commands['clipboard-set'], warnings, errors, calls, w };
    }
    test.each(['原文😀\nsecond line', ''])('returns browser clipboard text %j unchanged without writing', async text => {
        const reads = [], f = fixture({ readText() { reads.push(true); return Promise.resolve(text); } });
        expect(await f.get.callback()).toBe(text);
        expect(reads).toEqual([true]); expect(f.warnings).toEqual([]); expect(f.errors).toEqual([]); expect(f.calls).toEqual([]);
    });
    test('warns and returns an empty pipe when the browser has no Clipboard API', async () => {
        const f = fixture();
        expect(await f.get.callback()).toBe('');
        expect(f.warnings).toEqual(['Clipboard API not available in this context.']); expect(f.errors).toEqual([]); expect(f.calls).toEqual([]);
    });
    test.each([false, true])('reports browser read denial once without fallback or replay (synchronous=%s)', async synchronous => {
        const failure = Error('Browser denied read'), reads = [], f = fixture({ readText() {
            reads.push(true); if (synchronous) throw failure; return Promise.reject(failure);
        } });
        expect(await f.get.callback()).toBe(''); expect(reads).toEqual([true]);
        expect(f.errors).toEqual([['Error reading clipboard:', failure]]);
        expect(f.warnings).toEqual(['Failed to read clipboard text. Have you granted the permission?']); expect(f.calls).toEqual([]);
    });
    test.each(['Literal {{user}} <b>原文😀</b>\nsecond line', '', 0, false, ['one', 'two']])('converts %j with source toString and returns an empty pipe after the browser write', async text => {
        let complete; const writes = [], f = fixture({ writeText(value) { writes.push(value); return new Promise(resolve => { complete = resolve; }); } });
        const result = f.set.callback({}, text); let settled = false; result.then(() => { settled = true; });
        await Promise.resolve(); expect(settled).toBe(false); expect(writes).toEqual([text.toString()]);
        complete(); expect(await result).toBe(''); expect(f.calls).toEqual([]); expect(f.warnings).toEqual([]);
    });
    test.each([null, undefined])('rejects missing source text %p before writing', async text => {
        const writes = [], f = fixture({ writeText(value) { writes.push(value); } });
        await expect(f.set.callback({}, text)).rejects.toThrow(); expect(writes).toEqual([]); expect(f.calls).toEqual([]);
    });
    test('propagates the browser write denial without retries, read calls or success', async () => {
        const failure = Error('Browser denied write'), writes = [], f = fixture({ writeText(value) { writes.push(value); return Promise.reject(failure); } });
        await expect(f.set.callback({}, 'Do not retry')).rejects.toBe(failure);
        expect(writes).toEqual(['Do not retry']); expect(f.warnings).toEqual([]); expect(f.errors).toEqual([]); expect(f.calls).toEqual([]);
    });
    test.each([false, true])('uses the real source copy fallback and removes its field (denied=%s)', async denied => {
        const { window, document } = parseHTML('<html><body><dialog open></dialog></body></html>'), writes = [];
        window.HTMLTextAreaElement.prototype.select = function () {};
        document.execCommand = command => { writes.push([command, document.querySelector('dialog textarea')?.value]); return !denied; };
        const { utils } = runtime(window);
        const modules = installExtensionCompatibility(window, { utils, unsupported: name => { throw Error(name); } });
        const result = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands['clipboard-set'].callback({}, 'Raw 原文');
        if (denied) await expect(result).rejects.toThrow('Browser denied clipboard copying.'); else expect(await result).toBe('');
        expect(writes).toEqual([['copy', 'Raw 原文']]); expect(document.querySelector('textarea')).toBeNull();
    });
});

describe('approved browser source member definition inspector', () => {
    let globals;
    beforeEach(() => { globals = Object.getOwnPropertyDescriptors(globalThis); });
    afterEach(() => {
        for (const key of Reflect.ownKeys(globalThis)) if (!Object.hasOwn(globals, key)) delete globalThis[key];
        Object.defineProperties(globalThis, globals);
    });
    const literal = '<img src=x onerror="globalThis.cardExecuted=true"><script>globalThis.cardExecuted=true</script>{{setglobalvar::never::yes}}';
    const cards = [
        { name: 'Ada', avatar: 'ada.png', description: 'First canonical card', shallow: false, data: { creator: 'Ada creator' } },
        { name: 'Bea', avatar: 'bea.png', shallow: false, description: literal, personality: '{{user}}', scenario: '<b>scenario</b>',
            first_mes: '{{char}} hello', mes_example: '<START>\n{{char}}: literal example', system_prompt: '{{original}} system',
            post_history_instructions: 'PHI {{setvar::no::yes}}', creator: 'Card creator', character_version: '1.2',
            creator_notes: '<a href="javascript:unsafe()">notes</a>', alternate_greetings: [literal, '{{user}} alternate'],
            vendor_opaque: { retained: ['unknown', { html: literal }] }, data: { extensions: { private: { kept: true } } } },
    ];
    async function fixture({ browserContext = true, dataEnabled = true, managed = true, groupId = 'group', bound = true,
        lookup = async command => ({ pipe: command === '/member-get field=avatar "0"' ? 'ada.png' : 'bea.png' }), tokenCountError } = {}) {
        // Imported dependencies are injected into this serialized host installer;
        // the unrelated bootstrap serializer is intentionally not invoked here.
        const { installServerExtensionHost } = load('../src/headless/extension-host.ts', ts.ScriptTarget.ES2022, () => ({}));
        const { window, document } = parseHTML('<html><head></head><body><div id="extensions_settings"></div><div id="chat"><div class="mes"><button>Retained chat</button></div></div><textarea id="send_textarea">Draft</textarea></body></html>');
        Object.assign(globalThis, { window, document, parent: window });
        window.parent = window;
        window.DOMPurify = { sanitize: value => value };
        window.$ = callback => callback();
        window.__extensionModuleSources = {};
        window.__registerModule = () => {};
        const warnings = [], consoleWarnings = [], messages = [], lookups = [], diagnostics = [], publications = [], events = [];
        const persisted = new Map([['retained', '{"bytes":"unchanged"}']]);
        window.localStorage = { getItem: key => persisted.get(key) ?? null, setItem() { throw Error('Inspector must not write storage'); }, removeItem() { throw Error('Inspector must not write storage'); } };
        window.toastr = { subscribe() {}, warning: (...args) => warnings.push(args) };
        const originalConsole = console;
        window.console = { ...originalConsole, warn: (...args) => consoleWarnings.push(args) };
        let receive, ready, fail;
        const started = new Promise((resolve, reject) => { ready = resolve; fail = reject; });
        const transcript = { bound, chat: [{ name: 'Ada', mes: 'Keep transcript', extra: { vendor: true } }], chatMetadata: { retained: true } };
        window.__extensionEmbedding = {
            onMessage(callback) { receive = callback; },
            postMessage(message) {
                messages.push(message);
                if (message.type === 'ready') { ready(); return; }
                if (message.type === 'diagnostic') { diagnostics.push(message); fail(Error(message.message)); return; }
                if (message.type !== 'resource') throw Error(`Unexpected host write: ${message.type}`);
                if (message.operation === 'tokens.count') {
                    queueMicrotask(() => receive({ channel: 'peek-test', type: 'result', id: message.id, error: tokenCountError }));
                    return;
                }
                const value = message.operation === 'characters.snapshot' ? { characters: structuredClone(cards), ...(groupId ? { groupId, groupMembers: ['ada.png', 'bea.png'] } : { characterId: 0 }), chatId: 'selected-chat' }
                    : message.operation === 'chat.snapshot' ? structuredClone(transcript)
                        : message.operation === 'attachments.snapshot' ? { global: [], character: {}, disabled: [] }
                        : message.operation === 'provider.status' ? 'no_connection' : undefined;
                if (value === undefined) throw Error(`Unexpected resource operation: ${message.operation}`);
                queueMicrotask(() => receive({ channel: 'peek-test', type: 'result', id: message.id, value }));
            },
        };
        let sourceScript, sourceGeneration;
        installServerExtensionHost({ bundle: { name: 'test', extensionId: 'test/peek', namespace: 'test', version: '1', isTavernHelper: false,
            base: 'https://extension.invalid/', entries: [], modules: {}, templates: {}, css: [], html: '', libraries: {}, activate: null },
            channel: 'peek-test', settings: {}, readOnly: true, locale: 'en-US', events: event_types, hostModules: ['/script.js'],
            startupModules: ['/script.js'], presetSettingKeys: {}, promptInjectionEnabled: false, generationState: { isSendPress: false, isGroupGenerating: false },
            browserContext, dataEnabled }, installExtensionRuntime, (...args) => { sourceGeneration = args[1].sourceGeneration; return installExtensionCompatibility(...args); },
        () => ({ '/scripts/openai.js': {} }), () => ({ '/scripts/preset-manager.js': {} }),
        () => ({ '/scripts/extensions/regex/engine.js': {} }), (...args) => { sourceScript = installExtensionScript(...args); return sourceScript; }, () => ({ async initialize() {} }),
        undefined, undefined, undefined, undefined, undefined, () => managed ? {
            async executeSlashCommandsWithOptions(command, options) { lookups.push([command, options]); return lookup(command, options); }, isClosure: () => false,
        } : undefined);
        await started;
        const host = window.__extensionHost, script = host.modules['/script.js'];
        host.subscribe('/script.js', 'this_chid', value => publications.push(['this_chid', value]));
        host.subscribe('/script.js', 'name2', value => publications.push(['name2', value]));
        host.context.eventSource.on(event_types.GROUP_UPDATED, (...args) => events.push(args));
        messages.length = 0;
        return { window, document, script, sourceScript, sourceGeneration, host, context: host.context, warnings, consoleWarnings, lookups, diagnostics, publications, events, messages, persisted,
            commands: host.modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands,
            generation: (isGroupGenerating, isSendPress = false) => receive({ channel: 'peek-test', type: 'generation-state', value: { isGroupGenerating, isSendPress } }),
            region: () => document.querySelector('[aria-label="Character definition"]'),
        };
    }
    test.each([{ browserContext: false }, { dataEnabled: false }, {}])('public context cannot manufacture a group catalog without approved loaded data (%j)', async settings => {
        const f = await fixture(settings);
        expect(() => f.context.groups).toThrow('approved owning browser catalog');
        expect(f.messages).toEqual([]);
    });
    test.each([{ browserContext: false }, { dataEnabled: false }, {}])('source iframe context exports enumerate state only for approved browser data (%j)', async settings => {
        const f = await fixture(settings);
        const approved = settings.browserContext !== false && settings.dataEnabled !== false;
        for (const field of ['userAvatar', 'mainApi', 'characters', 'groups', 'characterCatalogRevision', 'characterId', 'groupId', 'chatId', 'chat', 'chatMetadata', 'name1', 'name2', 'extensionPrompts', 'onlineStatus']) {
            expect(Object.prototype.propertyIsEnumerable.call(f.context, field)).toBe(approved);
        }
        if (!approved) {
            const exported = { ...f.context };
            expect(exported).not.toHaveProperty('chat');
            expect(exported).not.toHaveProperty('groups');
            expect(exported.eventSource).toBe(f.context.eventSource);
        }
        expect(f.messages).toEqual([]);
    });
    test.each([[true, 0], [false, 'unbound']])('native source message IDs use only a bound chat snapshot (bound=%s)', async (bound, expected) => {
        const f = await fixture({ bound });
        const getLastMessageId = f.host.modules['/scripts/macros.js'].getLastMessageId;
        if (expected === 'unbound') expect(() => getLastMessageId()).toThrow('complete chat snapshot');
        else expect(getLastMessageId()).toBe(expected);
    });
    test('approved async token counts propagate real host bridge errors without estimate fallback', async () => {
        const f = await fixture({ tokenCountError: 'Offline tokenizer unavailable' });
        const { getTokenCountAsync } = f.host.modules['/scripts/tokenizers.js'];
        await expect(getTokenCountAsync('Count this text', 0)).rejects.toThrow('Offline tokenizer unavailable');
        expect(f.messages.filter(message => message.operation === 'tokens.count').map(({ args }) => args)).toEqual([{ text: 'Count this text', padding: 0 }]);
    });
    test('private source generation lookup retains selected-group order after a temporary member view and never grants unapproved data', async () => {
        const view = await fixture();
        view.sourceScript.setGroupCharacter(1);
        expect(await view.sourceGeneration.findCharacter('')).toEqual({ name: 'Ada', index: 0 });
        expect(await view.sourceGeneration.findCharacter('bEa')).toEqual({ name: 'Bea', index: 1 });
        expect(view.context).not.toHaveProperty('findCharacter');
        expect(view.host.modules['/scripts/utils.js']).not.toHaveProperty('findChar');
        expect(view.lookups).toEqual([]); expect(view.messages).toEqual([]);
        for (const settings of [{ browserContext: false }, { dataEnabled: false }]) {
            const unapproved = await fixture(settings);
            await expect(unapproved.sourceGeneration.findCharacter('Ada')).rejects.toThrow('approved browser data is not bound');
            expect(unapproved.messages).toEqual([]);
        }
    });
    test('registers source arguments and aliases, resolves through native read and displays only the correct frozen canonical card literally', async () => {
        const view = await fixture();
        const command = view.commands['member-peek'];
        expect(command.aliases).toEqual(['peek', 'memberpeek', 'peekmember']);
        expect(command.unnamedArgumentList).toHaveLength(1);
        expect(command.unnamedArgumentList[0]).toMatchObject({ description: 'member index (starts with 0) or name', typeList: ['number', 'string'], isRequired: true });
        expect(() => command.unnamedArgumentList[0].enumProvider()).toThrow('commonEnumProviders.groupMembers');
        expect(Object.keys(view.script)).not.toContain('peekGroupMember');
        const before = JSON.stringify({ cards: view.script.characters, chat: view.script.chat, metadata: view.script.chat_metadata });
        const chatNode = view.document.getElementById('chat'), row = chatNode.firstElementChild, draft = view.document.getElementById('send_textarea');
        for (const [alias, member] of [['peek', '1tail'], ['memberpeek', 'Bae'], ['peekmember', 'Bea'], ['member-peek', 'Bea']]) {
            expect(view.commands[alias]).toBe(command);
            await expect(view.commands[alias].callback({}, member)).resolves.toBe('');
            const region = view.region();
            expect(region.getAttribute('role')).toBe('region');
            expect(region.getAttribute('data-character-avatar')).toBe('bea.png');
            for (const key of ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example', 'system_prompt', 'post_history_instructions', 'creator', 'character_version', 'creator_notes']) {
                const input = region.querySelector(`textarea[name="${key}"]`);
                expect(input.value).toBe(cards[1][key]); expect(input.readOnly).toBe(true);
                expect(input.closest('label').textContent.length).toBeGreaterThan(0);
            }
            expect(region.querySelector('textarea[name="alternate_greetings[0]"]').value).toBe(literal);
            expect(region.querySelector('textarea[name="alternate_greetings[1]"]').value).toBe('{{user}} alternate');
            expect(JSON.parse(region.querySelector('details textarea[name="raw_card"]').value)).toEqual(cards[1]);
            expect(region.querySelector('img,script,a,iframe,form')).toBeNull();
            expect(view.document.querySelectorAll('[aria-label="Character definition"]')).toHaveLength(1);
            expect(view.context.characterId).toBe(1); expect(view.context.name2).toBe('Bea'); expect(view.script.this_chid).toBe(1);
        }
        expect(view.lookups).toEqual(['1tail', 'Bae', 'Bea', 'Bea'].map(member => [`/member-get field=avatar "${member}"`, { parserFlags: { 1: true } }]));
        expect(view.events).toEqual([[], [], [], []]);
        expect(view.publications).toEqual(Array.from({ length: 4 }, () => [['this_chid', 1], ['name2', 'Bea']]).flat());
        expect(view.context.groupId).toBe('group'); expect(view.context.chatId).toBe('selected-chat');
        expect(view.document.getElementById('chat')).toBe(chatNode); expect(chatNode.firstElementChild).toBe(row); expect(draft.value).toBe('Draft');
        expect(JSON.stringify({ cards: view.script.characters, chat: view.script.chat, metadata: view.script.chat_metadata })).toBe(before);
        expect(Object.isFrozen(view.script.characters[1].vendor_opaque.retained)).toBe(true);
        expect(globalThis.cardExecuted).toBeUndefined(); expect(view.messages).toEqual([]); expect(view.diagnostics).toEqual([]);
        expect([...view.persisted]).toEqual([['retained', '{"bytes":"unchanged"}']]);
    });
    test('same/new member replacement and close keep the admitted chat, draft and source ephemeral member selection intact', async () => {
        const view = await fixture(), chat = view.script.chat, metadata = view.script.chat_metadata;
        const row = view.document.querySelector('#chat .mes'), draft = view.document.getElementById('send_textarea');
        let clicks = 0; row.querySelector('button').addEventListener('click', () => clicks++);
        await view.commands.peek.callback({}, '0');
        const first = view.region();
        expect(first.querySelector('[name="name"]').value).toBe('Ada'); expect(first.querySelector('[name="creator"]').value).toBe('Ada creator');
        await view.commands.peek.callback({}, '0'); expect(first.isConnected).toBe(false);
        const second = view.region(); await view.commands.peek.callback({}, 'Bea'); expect(second.isConnected).toBe(false);
        const last = view.region(); last.querySelector('button').click();
        expect(view.region()).toBeNull(); expect(last.isConnected).toBe(false);
        expect(view.context.characterId).toBe(1); expect(view.context.name2).toBe('Bea');
        expect(view.script.chat).toBe(chat); expect(view.script.chat_metadata).toBe(metadata);
        expect(view.context.groupId).toBe('group'); expect(view.context.chatId).toBe('selected-chat');
        expect(view.document.querySelector('#chat .mes')).toBe(row); expect(draft.value).toBe('Draft');
        row.querySelector('button').click(); expect(clicks).toBe(1);
        expect(view.events).toEqual([[], [], []]); expect(view.messages).toEqual([]);
    });
    test.each(['A"B', 'A\\"B', 'A\\\\"B', 'A\\', 'A\\\\', 'A|/member-remove 0 {: {{setglobalvar::never::yes}} :}\nB', '{{user}} \\{{char}}', 'A\\path'])('source quoting round-trips literal member %p without executing a pipeline, closure or macro', async member => {
        const { executeNativeSlash, SlashCommandRegistry, SlashCommand } = load('../src/headless/slash-runtime/index.ts', ts.ScriptTarget.ES2022, name => {
            if (name === 'node:crypto') return { randomUUID };
            if (name === './debug-controller.js') return load('../src/headless/slash-runtime/debug-controller.ts');
            throw Error(`Unexpected parser dependency: ${name}`);
        });
        const registry = new SlashCommandRegistry(), seen = [];
        registry.addCommandObject(SlashCommand.fromProps({ name: 'member-get', callback: (args, value) => {
            expect(args.field).toBe('avatar'); seen.push(value); return '';
        } }));
        const view = await fixture({ lookup: (command, options) => executeNativeSlash(command, {
            ...options, registry, handleParserErrors: false, handleExecutionErrors: false,
            substitute: text => { expect(text).not.toContain('{{'); return text; },
        }) });
        await expect(view.commands.peek.callback({}, member)).resolves.toBe('');
        expect(seen).toEqual([member]);
        expect(view.consoleWarnings).toEqual([[`WARN: No group member found for argument ${member}`]]);
        expect(view.warnings).toEqual([]); expect(view.region()).toBeNull(); expect(view.publications).toEqual([]); expect(view.messages).toEqual([]);
    });
    test.each([false, true])('group generation refusal is exact and empty before native lookup (send-press=%s)', async sendPress => {
        const view = await fixture(); view.generation(true, sendPress);
        await expect(view.commands.peek.callback({}, 'Bea')).resolves.toBe('');
        expect(view.warnings).toEqual([['Cannot run /member-peek command while the group reply is generating.']]);
        expect(view.lookups).toEqual([]); expect(view.region()).toBeNull(); expect(view.events).toEqual([]); expect(view.messages).toEqual([]);
    });
    test('source peek does not mistake standalone send-press state for group generation', async () => {
        const view = await fixture(); view.generation(false, true);
        await expect(view.commands.peek.callback({}, '0')).resolves.toBe('');
        expect(view.region().getAttribute('data-character-avatar')).toBe('ada.png'); expect(view.warnings).toEqual([]);
    });
    test('outside a group warns without native lookup and no-match logs without opening or changing ephemeral selection', async () => {
        // An explicit empty group ID selects a character chat in this fixture.
        const single = await fixture({ groupId: '' });
        await expect(single.commands.peek.callback({}, '0')).resolves.toBe('');
        expect(single.warnings).toEqual([['Cannot run /member-peek command outside of a group chat.']]);
        expect(single.lookups).toEqual([]); expect(single.region()).toBeNull(); expect(single.context.characterId).toBe(0);
        const missing = await fixture({ lookup: async () => ({ pipe: 'absent-from-complete-catalog.png' }) });
        await expect(missing.commands.peek.callback({}, 'missing')).resolves.toBe('');
        expect(missing.consoleWarnings).toEqual([['WARN: No group member found for argument missing']]);
        expect(missing.region()).toBeNull(); expect(missing.context.characterId).toBeUndefined(); expect(missing.events).toEqual([]);
        expect(single.messages).toEqual([]); expect(missing.messages).toEqual([]);
    });
    test.each([{ browserContext: false }, { dataEnabled: false }, { managed: false }])('denies unapproved or unmanaged host contexts before lookup (%p)', async options => {
        const view = await fixture(options);
        expect(() => view.commands.peek.callback({}, 'Bea')).toThrow('approved managed browser definition view is not bound');
        expect(view.lookups).toEqual([]); expect(view.region()).toBeNull(); expect(view.messages).toEqual([]);
    });
    test('native-only compatibility registration remains nonfunctional without an actual browser view', () => {
        const modules = compatibility(), commands = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands;
        for (const name of ['member-peek', 'peek', 'memberpeek', 'peekmember']) expect(() => commands[name].callback({}, 'Bea')).toThrow('approved managed browser definition view is not bound');
    });
    test.each(['foreign-parent', 'unbound-chat', 'missing-chat'])('requires an actual same-realm document and complete selected-group chat (%s)', async mode => {
        const view = await fixture({ bound: mode !== 'unbound-chat' });
        if (mode === 'foreign-parent') view.window.parent = {};
        if (mode === 'missing-chat') view.document.getElementById('chat').remove();
        await expect(view.commands.peek.callback({}, 'Bea')).rejects.toThrow(mode === 'unbound-chat' ? 'selected group chat snapshot is not loaded' : 'actual same-realm browser chat document is not loaded');
        expect(view.lookups).toEqual([]); expect(view.region()).toBeNull(); expect(view.publications).toEqual([]); expect(view.messages).toEqual([]);
    });
    test.each(['generation', 'chat', 'group'])('rechecks %s identity/state after async native lookup before dispatching a definition', async changed => {
        let resolve;
        const pending = new Promise(done => { resolve = done; });
        const view = await fixture({ lookup: () => pending });
        const result = view.commands.peek.callback({}, 'Bea');
        if (changed === 'generation') view.generation(true);
        if (changed === 'chat') view.script.getCurrentChatId = () => 'other-chat';
        if (changed === 'group') view.host.modules['/script.js'] = Object.assign(Object.create(view.script), { getCurrentChatId: () => 'selected-chat' });
        if (changed === 'group') Object.defineProperty(view.host.modules['/script.js'], 'selectionGroupId', { value: 'other-group' });
        resolve({ pipe: 'bea.png' }); await expect(result).resolves.toBe('');
        expect(view.region()).toBeNull(); expect(view.publications).toEqual([]); expect(view.events).toEqual([]);
        expect(view.warnings).toEqual(changed === 'generation' ? [['Cannot run /member-peek command while the group reply is generating.']] : []);
        expect(view.messages).toEqual([]);
    });
    test.each(['generation', 'chat'])('dispatch returns an empty pipe without awaiting unshallow and rechecks %s after it settles', async changed => {
        let unshallow;
        const pending = new Promise(done => { unshallow = done; });
        const view = await fixture(), seen = [];
        view.sourceScript.unshallowCharacter = index => { seen.push(index); return pending; };
        await expect(view.commands.peek.callback({}, 'Bea')).resolves.toBe('');
        expect(seen).toEqual([1]); expect(view.region()).toBeNull();
        if (changed === 'generation') view.generation(true);
        else view.script.getCurrentChatId = () => 'other-chat';
        unshallow(); await pending; await Promise.resolve();
        expect(view.region()).toBeNull(); expect(view.publications).toEqual([]); expect(view.events).toEqual([]);
        expect(view.warnings).toEqual(changed === 'generation' ? [['Cannot run /member-peek command while the group reply is generating.']] : []);
        expect(view.messages).toEqual([]);
    });
    test('newer lookups replace stale pending opens and group_updated has no arguments without blocking the slash result', async () => {
        let finishFirst, finishEvent;
        const first = new Promise(done => { finishFirst = done; }), event = new Promise(done => { finishEvent = done; });
        const view = await fixture({ lookup: command => command.endsWith('"first"') ? first : Promise.resolve({ pipe: 'bea.png' }) });
        view.context.eventSource.on(event_types.GROUP_UPDATED, () => event);
        const stale = view.commands.peek.callback({}, 'first');
        await expect(view.commands.peek.callback({}, 'Bea')).resolves.toBe('');
        expect(view.region().getAttribute('data-character-avatar')).toBe('bea.png'); expect(view.events).toEqual([[]]);
        finishFirst({ pipe: 'ada.png' }); await expect(stale).resolves.toBe('');
        expect(view.region().getAttribute('data-character-avatar')).toBe('bea.png'); expect(view.publications).toEqual([['this_chid', 1], ['name2', 'Bea']]);
        view.region().querySelector('button').click(); finishEvent(); await event;
        expect(view.region()).toBeNull(); expect(view.context.chatId).toBe('selected-chat'); expect(view.messages).toEqual([]);
    });
});

describe('source static browser reasoning display and visibility', () => {
    // Linkedom's defaultView forwards custom assignments to the host global.
    // Restore those descriptors so each document and the later suites are isolated.
    let globals;
    beforeEach(() => { globals = Object.getOwnPropertyDescriptors(globalThis); });
    afterEach(() => {
        for (const key of Reflect.ownKeys(globalThis)) if (!Object.hasOwn(globals, key)) delete globalThis[key];
        Object.defineProperties(globalThis, globals);
    });
    test.each([true, false])('initial rows and redraw format reasoning separately with trimSpaces=%s without editing frozen source data', async trimSpaces => {
        const chat = [
            { name: 'Ada', mes: 'Answer', gen_started: '2026-01-02T03:04:05Z', extra: { reasoning: 'Stored thought', reasoning_display_text: '  <script>unsafe()</script>display  ', reasoning_type: 'manual', reasoning_duration: 4500 } },
            { name: 'Ada', mes: 'Hidden answer', gen_started: '2026-01-02T03:04:05Z', extra: { reasoning_duration: 60000, reasoning_type: 'model' } },
            { name: 'Ada', mes: 'Whitespace', extra: { reasoning: ' \n ', reasoning_type: 'parsed' } },
            { name: 'Reader', mes: 'Plain', is_user: true },
            { name: 'Ada', mes: 'Empty override', extra: { reasoning: 'Stored but not displayed', reasoning_display_text: '' } },
            { name: 'Ada', mes: 'Invalid clock', gen_started: 'not-a-date', extra: { reasoning: 'Retained', reasoning_duration: 1000, reasoning_type: 'edited' } },
        ];
        const before = JSON.stringify(chat);
        const view = await reasoningDisplay(chat, { trimSpaces });
        const { script, document, formats, mounted, requests, events, modules } = view;
        const originalRows = view.rows();
        await script.renderInitialChat(mounted);
        const details = view.details(), rows = view.rows();
        expect(rows).toEqual(originalRows);
        expect(rows.map(row => row.getAttribute('data-reasoning-state'))).toEqual(['done', 'hidden', 'done', null, 'done', 'done']);
        expect(rows.map(row => row.classList.contains('reasoning'))).toEqual([true, true, true, false, true, true]);
        expect(details.map(node => node.getAttribute('data-state'))).toEqual(['done', 'hidden', 'done', 'none', 'done', 'done']);
        expect(details.map(node => node.hasAttribute('data-has-content'))).toEqual([true, false, false, false, false, true]);
        expect(details.map(node => node.hasAttribute('open'))).toEqual([true, false, false, false, false, true]);
        expect(details.map(node => node.hidden)).toEqual([false, true, false, true, false, false]);
        expect(details[0].dataset.type).toBe('manual');
        expect(details[0].dataset.duration).toBe('4.5');
        expect(details[0].querySelector('.mes_reasoning_header_title').textContent).toBe('Thought for 5 seconds');
        expect(details[0].querySelector('.mes_reasoning_header_title').title).toBe('4.5 seconds [manual]');
        expect(details[0].querySelector('.mes_reasoning_header_title').dataset.duration).toBe('4.5');
        expect(details[1].querySelector('.mes_reasoning_header_title').textContent).toBe('Thought for a minute');
        expect(details[1].querySelector('.mes_reasoning_header_title').title).toBe('60 seconds');
        expect(details[2].querySelector('.mes_reasoning_header_title').textContent).toBe('Thought for some time');
        expect(details[2].querySelector('.mes_reasoning_header_title').title).toBe('[parsed]');
        expect(details[3].querySelector('.mes_reasoning_header_title').textContent).toBe('Thinking...');
        expect(details[3].hasAttribute('data-duration')).toBe(false);
        expect(details[5].dataset.duration).toBe('unknown');
        expect(details[5].querySelector('.mes_reasoning_header_title').title).toBe('[edited]');
        const displayed = '  <script>unsafe()</script>display  ';
        expect(details[0].querySelector('.mes_reasoning').textContent).toBe(trimSpaces ? displayed.trim() : displayed);
        expect(document.querySelector('#chat script, #chat textarea, #chat .mes_reasoning_actions')).toBeNull();
        expect(formats.filter(args => args[6] === true)).toEqual([
            [trimSpaces ? displayed.trim() : displayed, '', false, false, 0, {}, true],
            ...(!trimSpaces ? [[' \n ', '', false, false, 2, {}, true]] : []),
            ['Retained', '', false, false, 5, {}, true],
        ]);
        const beforeRedraw = details.map(node => node.outerHTML);
        await script.printMessages();
        expect(view.details().map(node => node.outerHTML)).toEqual(beforeRedraw);
        expect(originalRows.every(row => !row.isConnected)).toBe(true);
        expect(JSON.stringify(script.chat)).toBe(before);
        expect(Object.isFrozen(script.chat)).toBe(true);
        const power = modules['/scripts/power-user.js'].power_user;
        expect(() => { power.reasoning.auto_expand = false; }).toThrow();
        expect(() => { power.reasoning.show_hidden = true; }).toThrow();
        expect(() => { power.reasoning = {}; }).toThrow('write');
        expect(() => { power.trim_spaces = !trimSpaces; }).toThrow('write');
        expect(() => { script.chat[0].extra.reasoning = 'Forged'; }).toThrow();
        expect(requests).toEqual([]); expect(events).toEqual([]);
    });
    test('shows the static hidden header only when admitted settings allow it and uses the UI locale for duration', async () => {
        const { script, details, requests } = await reasoningDisplay([
            { name: 'Ada', mes: 'Answer', gen_started: '2026-01-02T03:04:05Z', extra: { reasoning_duration: 4500 } },
        ], { showHidden: true, locale: 'zh-CN' });
        const globalLocale = moment.locale();
        await script.printMessages();
        expect(details()[0].hidden).toBe(false); expect(details()[0].hasAttribute('open')).toBe(false);
        expect(details()[0].querySelector('.mes_reasoning_header_title').textContent).toBe(`Thought for ${moment.duration(4500).locale('zh-cn').humanize({ s: 50, ss: 3 })}`);
        expect(moment.locale()).toBe(globalLocale); expect(requests).toEqual([]);
    });
    test.each(['collapse', 'expand', 'toggle'])('both source %s aliases operate on actual details and never open contentless blocks', async action => {
        const { script, commands, details, warnings, document, requests } = await reasoningDisplay([
            { name: 'Ada', mes: 'First', extra: { reasoning: 'First thought' } },
            { name: 'Ada', mes: 'Whitespace', extra: { reasoning: ' \n ' } },
            { name: 'Ada', mes: 'Last', extra: { reasoning: 'Last thought' } },
        ]);
        await script.printMessages();
        expect(commands[`reasoning-${action}`]).toBe(commands[`${action}-reasoning`]);
        expect(commands[`reasoning-${action}`].unnamedArgumentList[0].typeList).toEqual(['number', 'range']);
        const open = () => details().map(node => node.hasAttribute('open'));
        for (const name of [`reasoning-${action}`, `${action}-reasoning`]) {
            commands['reasoning-collapse'].callback({}, '0-2');
            if (action !== 'expand') commands['reasoning-expand'].callback({}, '0-2');
            expect(commands[name].callback({}, '0-2')).toBe('');
            expect(open()).toEqual(action === 'expand' ? [true, false, true] : [false, false, false]);
            commands['reasoning-collapse'].callback({}, '0-2');
            if (action === 'collapse') commands['reasoning-expand'].callback({}, '0-2');
            expect(commands[name].callback({}, '')).toBe('');
            expect(open()).toEqual(action === 'collapse' ? [true, false, false] : [false, false, true]);
        }
        const blank = details()[1]; blank.setAttribute('open', '');
        expect(commands['toggle-reasoning'].callback({}, 1)).toBe('');
        expect(blank.hasAttribute('open')).toBe(false);
        expect(commands['expand-reasoning'].callback({}, 1)).toBe('');
        expect(blank.hasAttribute('open')).toBe(false);
        const click = new document.defaultView.Event('click', { bubbles: true, cancelable: true });
        blank.querySelector('summary').dispatchEvent(click); expect(click.defaultPrevented).toBe(true);
        expect(document.getElementById('outside-reasoning').hasAttribute('open')).toBe(true);
        expect(warnings).toEqual([]); expect(requests).toEqual([]);
    });
    test('uses source permissive ranges, inclusive bounds and warning precedence over DOM lookup', async () => {
        const { script, commands, details, warnings, requests } = await reasoningDisplay([0, 1, 2].map(index => ({ name: 'Ada', mes: String(index), extra: { reasoning: `Thought ${index}` } })));
        await script.printMessages();
        const collapse = commands['reasoning-collapse'].callback, expand = commands['reasoning-expand'].callback;
        for (const [value, expected] of [[0, [0]], ['1.9', [1]], ['0x2', [0]], ['0-1-trailing', [0, 1]], ['1tail-2tail', [1, 2]], ['', [2]]]) {
            collapse({}, '0-2'); expect(expand({}, value)).toBe('');
            expect(details().flatMap((node, index) => node.hasAttribute('open') ? [index] : [])).toEqual(expected);
        }
        for (const value of ['bad', '-1', '-0', '1-', '2-1', '0-3', '3']) {
            const before = details().map(node => node.hasAttribute('open'));
            expect(expand({}, value)).toBe('');
            expect(warnings.at(-1)).toEqual([`Invalid message ID or range: ${value}`]);
            expect(details().map(node => node.hasAttribute('open'))).toEqual(before);
        }
        warnings.length = 0;
        await script.clearChat();
        expect(expand({}, 'bad')).toBe('');
        expect(expand({}, '0-2')).toBe('');
        expect(warnings).toEqual([['Invalid message ID or range: bad'], ['No reasoning blocks found for the specified messages.']]);
        expect(requests).toEqual([]);
    });
    test('uses canonical last IDs rather than the last mounted row and succeeds on partially mounted valid ranges', async () => {
        const view = await reasoningDisplay([0, 1, 2].map(index => ({ name: 'Ada', mes: String(index), extra: { reasoning: `Thought ${index}` } })), { limit: 1 });
        const { script, commands, warnings, details, rows } = view;
        await script.printMessages(); expect(rows().map(row => row.getAttribute('mesid'))).toEqual(['2']);
        expect(commands['collapse-reasoning'].callback({}, '')).toBe(''); expect(details()[0].hasAttribute('open')).toBe(false);
        expect(commands['expand-reasoning'].callback({}, '0-1')).toBe('');
        expect(warnings).toEqual([['No reasoning blocks found for the specified messages.']]);
        expect(commands['expand-reasoning'].callback({}, '0-2')).toBe(''); expect(details()[0].hasAttribute('open')).toBe(true);
        expect(warnings).toHaveLength(1);
        rows()[0].remove();
        expect(commands['reasoning-toggle'].callback({}, '')).toBe(''); expect(warnings).toHaveLength(2);
    });
    test('empty transcripts warn about no blocks by default but reject explicit out-of-range IDs first', async () => {
        const { script, commands, warnings } = await reasoningDisplay([]);
        await script.printMessages();
        expect(commands['reasoning-expand'].callback({}, '')).toBe('');
        expect(commands['reasoning-expand'].callback({}, 0)).toBe('');
        expect(warnings).toEqual([['No reasoning blocks found for the specified messages.'], ['Invalid message ID or range: 0']]);
    });
    test.each(['settings', 'nested', 'unbound'])('rejects %s visibility before warning or DOM mutation without native or editor fallback', mode => {
        const { window, document } = parseHTML('<html><body><div id="chat"><div mesid="0"><details class="mes_reasoning_details" open data-has-content="true"></details></div></div></body></html>');
        window.parent = mode === 'nested' ? {} : window;
        const warnings = [], requests = [];
        window.toastr = { warning: (...args) => warnings.push(args) };
        const modules = installExtensionCompatibility(mode === 'settings' ? {} : window, { unsupported: feature => { throw Error(feature); },
            getChatSnapshot: () => ({ bound: false, chat: [] }), request: (...args) => requests.push(args) });
        const commands = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands;
        for (const name of ['reasoning-collapse', 'collapse-reasoning', 'reasoning-expand', 'expand-reasoning', 'reasoning-toggle', 'toggle-reasoning']) {
            expect(() => commands[name].callback({}, 'bad')).toThrow(mode === 'unbound' ? 'complete native chat snapshot' : 'isolated browser chat');
        }
        expect(document.querySelector('details').hasAttribute('open')).toBe(true);
        expect(warnings).toEqual([]); expect(requests).toEqual([]);
    });
    test('swipe display refresh preserves reasoning nodes and listeners, clears stale state and redraws the frozen canonical message', async () => {
        const chat = [{ name: 'Ada', mes: 'Canonical answer', gen_started: '2026-01-02T03:04:05Z', extra: { reasoning: 'Canonical thought', reasoning_duration: 4500, reasoning_type: 'manual' } }];
        const canonical = JSON.stringify(chat);
        const { script, rows, details, commands, document, requests, events } = await reasoningDisplay(chat, { autoExpand: false });
        await script.printMessages();
        const row = rows()[0], block = details()[0], content = block.querySelector('.mes_reasoning'), header = block.querySelector('.mes_reasoning_header_title');
        const text = row.querySelector('.mes_text'); let heard = 0;
        for (const node of [row, block, content, header]) node.addEventListener('consumer-event', () => heard++);
        commands['expand-reasoning'].callback({}, 0);
        expect(() => script.addOneMessage(script.chat[0], { type: 'swipe', forceId: 0, scroll: false })).toThrow(TypeError);
        expect(content.textContent).toBe('Canonical thought');
        const swipe = message => script.addOneMessage(message, { type: 'swipe', forceId: 0, scroll: false });
        expect(swipe({ name: 'Ada', mes: 'Displayed answer', extra: { reasoning: 'Displayed thought', reasoning_type: 'parsed' } })[0]).toBe(row);
        expect(details()[0]).toBe(block); expect(block.querySelector('.mes_reasoning')).toBe(content); expect(block.querySelector('.mes_reasoning_header_title')).toBe(header);
        expect(row.querySelector('.mes_text')).toBe(text); expect(text.textContent).toBe('Displayed answer');
        expect(content.textContent).toBe('Displayed thought'); expect(block.hasAttribute('open')).toBe(true);
        expect(block.dataset.type).toBe('parsed'); expect(block.dataset.duration).toBe('unknown'); expect(header.title).toBe('[parsed]');
        for (const node of [row, block, content, header]) node.dispatchEvent(new document.defaultView.Event('consumer-event'));
        expect(heard).toBe(4);
        swipe({ name: 'Ada', mes: 'Hidden swipe', gen_started: '2026-01-02T03:04:05Z', extra: { reasoning_duration: 1000, reasoning_type: 'model' } });
        expect(details()[0]).toBe(block); expect(content.textContent).toBe(''); expect(block.hidden).toBe(true);
        expect(block.hasAttribute('open')).toBe(false); expect(block.hasAttribute('data-has-content')).toBe(false);
        expect(block.dataset.state).toBe('hidden'); expect(block.dataset.duration).toBe('1'); expect(header.title).toBe('1 seconds');
        swipe({ name: 'Ada', mes: 'No reasoning swipe' });
        expect(row.classList.contains('reasoning')).toBe(false); expect(row.hasAttribute('data-reasoning-state')).toBe(false);
        expect(block.dataset.state).toBe('none'); expect(block.hidden).toBe(true); expect(block.hasAttribute('data-duration')).toBe(false);
        expect(header.hasAttribute('data-duration')).toBe(false); expect(header.title).toBe(''); expect(header.textContent).toBe('Thinking...');
        await script.printMessages();
        expect(row.isConnected).toBe(false); expect(details()[0].querySelector('.mes_reasoning').textContent).toBe('Canonical thought');
        expect(details()[0].hasAttribute('open')).toBe(false); expect(details()[0].dataset.type).toBe('manual');
        expect(JSON.stringify(script.chat)).toBe(canonical); expect(requests).toEqual([]); expect(events).toEqual([]);
    });
    test.each(['true', 'false'])('managed reasoning setter does not render new HTML or apply transient collapse=%s to old approved rows', async collapse => {
        const mutations = [];
        const view = await reasoningDisplay([{ name: 'Ada', mes: 'Approved answer', extra: { reasoning: 'Approved thought' } }], {
            mutateReasoning: async input => { mutations.push(input); return input.value; },
        });
        const { script, document, commands, requests, events, formats } = view;
        await script.printMessages();
        const before = document.getElementById('chat').innerHTML, beforeFormats = formats.length;
        const executable = '<img src=x onerror="unapproved()"><script>unapproved()</script>';
        await expect(commands['reasoning-set'].callback({ collapse }, executable)).resolves.toBe(executable);
        expect(mutations).toEqual([{ action: 'set', at: 0, value: executable }]);
        expect(document.getElementById('chat').innerHTML).toBe(before);
        expect(script.chat[0].extra.reasoning).toBe('Approved thought');
        expect(formats).toHaveLength(beforeFormats); expect(requests).toEqual([]); expect(events).toEqual([]);
    });
    test('new display rows have real reasoning without extending canonical IDs or acquiring transcript write authority', async () => {
        const { script, document, commands, warnings, requests } = await reasoningDisplay([{ name: 'Ada', mes: 'Canonical' }]);
        await script.printMessages();
        const added = script.addOneMessage({ name: 'Ada', mes: 'Display only', extra: { reasoning: 'Display-only thought' } }, { forceId: 1, scroll: false });
        expect(added[0].querySelector('.mes_reasoning').textContent).toBe('Display-only thought');
        expect(added[0].querySelector('details').hasAttribute('open')).toBe(true);
        expect(script.chat).toHaveLength(1);
        expect(commands['reasoning-collapse'].callback({}, 1)).toBe('');
        expect(warnings).toEqual([['Invalid message ID or range: 1']]);
        expect(added[0].querySelector('details').hasAttribute('open')).toBe(true);
        await expect(script.saveChatConditional()).rejects.toThrow('approved browser data access');
        expect(document.querySelector('#chat textarea')).toBeNull(); expect(requests).toEqual([]);
    });
    test.each(['initial', 'swipe', 'redraw'])('reasoning formatter failure leaves every existing row intact during %s publication', async mode => {
        const { script, document, mounted, requests } = await reasoningDisplay([{ name: 'Ada', mes: 'Canonical', extra: { reasoning: 'Thought' } }]);
        if (mode !== 'initial') await script.printMessages();
        const before = document.getElementById('chat').innerHTML;
        script.messageFormatting = (text, _name, _system, _user, _id, _options, isReasoning) => {
            if (isReasoning) throw Error('Reasoning formatter failed');
            return text;
        };
        if (mode === 'initial') await expect(script.renderInitialChat(mounted)).rejects.toThrow('Reasoning formatter failed');
        else if (mode === 'redraw') await expect(script.printMessages()).rejects.toThrow('Reasoning formatter failed');
        else expect(() => script.addOneMessage({ name: 'Ada', mes: 'Draft', extra: { reasoning: 'Draft thought' } }, { type: 'swipe', forceId: 0, scroll: false })).toThrow('Reasoning formatter failed');
        expect(document.getElementById('chat').innerHTML).toBe(before); expect(requests).toEqual([]);
    });
});

describe('source streaming ReasoningHandler', () => {
    let globals;
    const started = Date.parse('2026-01-02T03:04:05Z');
    beforeEach(() => {
        globals = Object.getOwnPropertyDescriptors(globalThis);
        jest.useFakeTimers({ now: started });
    });
    afterEach(() => {
        jest.useRealTimers();
        for (const key of Reflect.ownKeys(globalThis)) if (!Object.hasOwn(globals, key)) delete globalThis[key];
        Object.defineProperties(globalThis, globals);
    });
    async function fixture({ message = { name: 'Ada', mes: '', gen_started: new Date(started).toISOString(), extra: {} }, ...source } = {}) {
        const draft = [message];
        const view = await reasoningDisplay(structuredClone(draft), { source: { autoParse: true, snapshot: () => ({ chat: draft }), ...source } });
        await view.script.printMessages();
        const handler = new view.reasoning.ReasoningHandler(new Date(started));
        return { ...view, draft, handler, row: view.rows()[0], block: view.details()[0] };
    }
    test('exports a serialized source class and fails closed before initialization or missing model binding', async () => {
        const factory = new Function(`return (${load('../src/headless/extension-runtime/compatibility.ts', ts.ScriptTarget.ES2019).installExtensionCompatibility.toString()})`)();
        const module = factory({}, { unsupported: name => { throw Error(name); }, request: async () => ({ mainApi: 'openai' }) })['/scripts/reasoning.js'];
        expect(Object.keys(module)).toContain('ReasoningHandler');
        expect(() => new module.ReasoningHandler()).toThrow('not loaded');
        await module.initialize();
        expect(() => new module.ReasoningHandler()).toThrow('not bound');
    });
    test('printMessages requests source macro re-render for each replaced row', async () => {
        const { script, renderRequests } = await reasoningDisplay([{ name: 'Ada', mes: 'Answer' }, { name: 'Ada', mes: 'Second' }]);
        await script.printMessages();
        expect(renderRequests).toEqual([['TH_REQUEST_RENDER_MESSAGE', 0], ['TH_REQUEST_RENDER_MESSAGE', 1]]);
    });

    test.each([true, false])('splits fragmented prefix, suffix and cumulative answer while preserving canonical data (trim=%s)', async trimSpaces => {
        const { draft, handler, script, settings, reasoning, events, row } = await fixture();
        settings.trimSpaces = trimSpaces; await reasoning.initialize();
        const canonical = JSON.stringify(script.chat);
        for (const text of ['<thi', '<think>']) {
            draft[0].mes = text; await handler.process(0, true);
            expect(handler.state).toBe('none'); expect(draft[0].mes).toBe(text);
        }
        for (const text of ['<think> step', '<think> step </thi']) {
            draft[0].mes = text; await handler.process(0, true);
            expect(handler.state).toBe('thinking'); expect(draft[0].mes).toBe('');
        }
        expect(handler.reasoning).toBe(trimSpaces ? 'step </thi' : ' step </thi');
        draft[0].mes = '<think> step </think> answer '; await handler.process(0, true);
        expect(draft[0].mes).toBe(trimSpaces ? 'answer' : ' answer ');
        expect(events).toEqual([]);
        jest.setSystemTime(started + 2500);
        draft[0].mes = '<think> step </think> answer grows '; await handler.process(0, true);
        expect(handler.state).toBe('done'); expect(handler.getDuration()).toBe(2500);
        expect(draft[0].mes).toBe(trimSpaces ? 'answer grows' : ' answer grows ');
        expect(draft[0].extra).toEqual({ reasoning: trimSpaces ? 'step' : ' step ', reasoning_duration: 2500, reasoning_type: 'parsed' });
        expect(events).toEqual([[event_types.STREAM_REASONING_DONE, trimSpaces ? 'step' : ' step ', 2500, 0, 'done']]);
        expect(row.dataset.reasoningState).toBe('done');
        expect(JSON.stringify(script.chat)).toBe(canonical);
    });
    test.each(['<think>unfinished', '<think>unfinished</thi', '<think>finished</think>'])('finishes interrupted reasoning without manufacturing a closing delimiter: %s', async text => {
        const { draft, handler, events, block } = await fixture();
        draft[0].mes = text; await handler.process(0, true);
        expect(handler.state).toBe('thinking'); expect(draft[0].mes).toBe('');
        jest.setSystemTime(started + 1700); await handler.finish(0);
        const expected = text.endsWith('</think>') ? 'finished' : text.slice('<think>'.length);
        expect(handler.reasoning).toBe(expected); expect(handler.state).toBe('done');
        expect(draft[0].extra.reasoning_duration).toBe(1700);
        expect(block.querySelector('.mes_reasoning').textContent).toBe(expected);
        expect(events).toEqual([[event_types.STREAM_REASONING_DONE, expected, 1700, 0, 'done']]);
        await handler.finish(0); expect(events).toHaveLength(1);
    });
    test('leaves partial openings, leading whitespace and empty reasoning in their source states', async () => {
        const { draft, handler, events } = await fixture();
        for (const text of ['<thi', '<think>', ' <think>thought</think>answer']) {
            draft[0].mes = text; await handler.process(0, true); await handler.finish(0);
            expect(draft[0].mes).toBe(text); expect(handler.state).toBe('none');
        }
        draft[0].mes = '<think></think>answer'; await handler.process(0, true);
        expect(handler.state).toBe('thinking'); expect(draft[0].mes).toBe('answer');
        expect(draft[0].extra).toEqual({});
        jest.setSystemTime(started + 100); await handler.finish(0);
        expect(draft[0].extra).toEqual({ reasoning: '', reasoning_type: 'parsed', reasoning_duration: 100 });
        expect(events).toEqual([[event_types.STREAM_REASONING_DONE, '', 100, 0, 'done']]);
    });
    test('continues incomplete prefixes with source offset and prior duration semantics', async () => {
        const { draft, handler, block, events } = await fixture();
        const prompt = { prefixReasoning: 'prior', prefixReasoningFormatted: '<think>prior', prefixDuration: 1200, prefixIncomplete: true };
        handler.initContinue(prompt);
        expect(handler.state).toBe('none'); expect(handler.getDuration()).toBe(1200);
        draft[0].mes = ' plus</think> answer'; await handler.process(0, true, prompt);
        expect(handler.endTime).toBeNull(); expect(handler.reasoning).toBe('prior plus'); expect(draft[0].mes).toBe('answer');
        jest.setSystemTime(started + 2700);
        draft[0].mes = ' plus</think> answer grows'; await handler.process(0, true, prompt);
        expect(handler.getDuration()).toBe(2700); expect(handler.type).toBe('parsed');
        expect(draft[0].mes).toBe('answer grows'); expect(block.dataset.duration).toBe('2.7');
        expect(events[0]).toEqual([event_types.STREAM_REASONING_DONE, 'prior plus', 2700, 0, 'done']);
        const completed = new handler.constructor(new Date(started));
        completed.initContinue({ ...prompt, prefixIncomplete: false });
        await completed.finish(0); expect(completed.state).toBe('done'); expect(completed.getDuration()).toBe(1200);
        expect(events).toHaveLength(1);
        completed.initContinue({ ...prompt, prefixIncomplete: false, prefixDuration: 0 });
        expect(completed.getDuration()).toBeNull(); await completed.finish(0); expect(completed.getDuration()).toBe(2700);
    });
    test.each([false, true])('disabled auto-parse preserves its undefined return rather than ending model reasoning (hidden=%s)', async hidden => {
        const { draft, handler, events } = await fixture({ autoParse: false, model: () => hidden ? 'o1-mini' : 'gpt-4o' });
        if (!hidden) handler.reasoning = 'model thought';
        draft[0].mes = '<think>literal</think>answer'; await handler.process(0, true);
        jest.setSystemTime(started + 400); await handler.process(0, true);
        expect(handler.state).toBe('thinking'); expect(events).toEqual([]);
        expect(draft[0].mes).toBe('<think>literal</think>answer');
        await handler.finish(0); expect(handler.state).toBe(hidden ? 'hidden' : 'done'); expect(handler.getDuration()).toBe(400);
    });
    test('hidden models finish on message content, collapse their headers and retain model type', async () => {
        const { draft, handler, block, events } = await fixture({ model: () => 'o3-mini' });
        draft[0].mes = ''; await handler.process(0, false);
        expect(handler.state).toBe('thinking'); expect(handler.startTime.getTime()).toBe(started);
        jest.setSystemTime(started + 3200); draft[0].mes = 'Answer'; block.open = true;
        await handler.process(0, true);
        expect(handler.state).toBe('hidden'); expect(block.open).toBe(false); expect(block.dataset.hasContent).toBeUndefined();
        expect(block.hidden).toBe(true);
        expect(block.querySelector('.mes_edit_add_reasoning').disabled).toBe(true);
        expect(handler.messageDom.querySelector('.mes_edit_add_reasoning').title).toBe('Hidden reasoning - Add reasoning block');
        expect(draft[0].extra).toEqual({ reasoning: '', reasoning_duration: 3200, reasoning_type: 'model' });
        expect(events).toEqual([[event_types.STREAM_REASONING_DONE, '', 3200, 0, 'hidden']]);
    });
    test('compares saved reasoning before regex, trims before each ordered source regex pass and honors allowReset', async () => {
        const { utils } = runtime();
        const regex = installExtensionRegex({}, { unsupported: name => { throw Error(name); }, regexFromString: utils.regexFromString,
            request: async () => ({ enabled: true, scripts: [
                { findRegex: '/^x$/g', replaceString: 'x!', placement: [6], trimStrings: [], substituteRegex: 0 },
                { findRegex: '/x/g', replaceString: 'xx', placement: [6], trimStrings: [], substituteRegex: 0 },
                { findRegex: '/x/g', replaceString: 'wrong', placement: [2], trimStrings: [], substituteRegex: 0 },
            ], characterAllowed: [], presetAllowed: {}, apiId: 'openai', presetName: '', presetScripts: [] }) })['/scripts/extensions/regex/engine.js'];
        await regex.initialize();
        const calls = [];
        const { draft, handler } = await fixture({ regex: text => { calls.push(text); return regex.getRegexedString(text, regex.regex_placement.REASONING); } });
        expect(handler.updateReasoning(-1, 'ignored', { persist: true })).toBe(false);
        expect(handler.updateReasoning(99, 'ignored')).toBe(false); expect(calls).toEqual([]);
        expect(handler.updateReasoning(0, ' x ', { persist: true })).toBe(true);
        expect(handler.reasoning).toBe('xx!'); expect(calls).toEqual(['x']);
        expect(handler.updateReasoning(0, ' x ', { persist: true })).toBe(true);
        expect(handler.updateReasoning(0, null, { persist: true })).toBe(false);
        expect(handler.reasoning).toBe('xxxx!'); expect(draft[0].extra.reasoning).toBe('xxxx!');
        expect(handler.updateReasoning(0, '', { persist: true })).toBe(false);
        expect(handler.reasoning).toBe('xxxxxxxx!');
        expect(handler.updateReasoning(0, '', { persist: true, allowReset: true })).toBe(true);
        expect(handler.reasoning).toBe(''); expect(draft[0].extra.reasoning).toBe('');
        expect(handler.updateReasoning(0, null, { allowReset: true })).toBe(false);
    });
    test.each(['resolve', 'reject', 'cancel'])('awaits the finish event before DOM and leaves external %s flow observable', async outcome => {
        const controller = new AbortController(); let settle;
        const { draft, handler, row, events } = await fixture({ emit: () => new Promise((resolve, reject) => { settle = { resolve, reject }; }) });
        handler.reasoning = 'Thought'; await handler.process(0, false);
        handler.updateDom(0); expect(row.dataset.reasoningState).toBe('thinking');
        jest.setSystemTime(started + 800);
        const pending = handler.finish(0);
        expect(handler.state).toBe('done'); expect(draft[0].extra.reasoning_duration).toBe(800);
        expect(row.dataset.reasoningState).toBe('thinking'); expect(events).toHaveLength(1);
        if (outcome === 'reject') {
            settle.reject(Error('consumer rejected completion'));
            await expect(pending).rejects.toThrow('consumer rejected completion');
            expect(row.dataset.reasoningState).toBe('thinking');
        } else {
            if (outcome === 'cancel') controller.abort('consumer cancelled generation');
            settle.resolve(); await pending;
            expect(row.dataset.reasoningState).toBe('done');
            expect(controller.signal.aborted).toBe(outcome === 'cancel');
        }
        await handler.finish(0); expect(events).toHaveLength(1); expect(row.dataset.reasoningState).toBe('done');
    });
    test('initializes frozen saved reasoning, formats display overrides and duration, auto-expands, and resets without persisting', async () => {
        const message = { name: 'Ada', mes: 'Answer', gen_started: new Date(started).toISOString(), extra: { reasoning: 'Stored', reasoning_display_text: ' <b>display</b> ', reasoning_type: 'manual', reasoning_duration: 4500 } };
        const view = await reasoningDisplay([message], { source: { context: { getCurrentLocale: () => 'zh-cn' } } });
        await view.script.printMessages();
        const handler = new view.reasoning.ReasoningHandler(); const row = view.rows()[0];
        handler.initHandleMessage(view.window.$(row));
        const block = handler.messageReasoningDetailsDom, content = handler.messageReasoningContentDom, header = handler.messageReasoningHeaderDom;
        expect(handler.state).toBe('done'); expect(handler.reasoning).toBe('Stored'); expect(handler.type).toBe('manual');
        expect(handler.initialTime.getTime()).toBe(started); expect(handler.getDuration()).toBe(4500);
        expect(block.open).toBe(true); expect(block.dataset.type).toBe('manual'); expect(block.dataset.hasContent).toBe('true');
        expect(content.textContent).toBe('<b>display</b>'); expect(content.querySelector('b')).toBeNull();
        expect(header.textContent).toBe(`Thought for ${moment.duration(4500).locale('zh-cn').humanize({ s: 50, ss: 3 })}`);
        expect(header.title).toBe('4.5 seconds [manual]'); expect(header.dataset.duration).toBe('4.5');
        let listened = 0; content.addEventListener('consumer', () => listened++);
        row.remove(); handler.reasoningDisplayText = 'cached update'; handler.updateDom(0);
        expect(handler.messageReasoningContentDom).toBe(content); expect(content.textContent).toBe('cached update');
        content.dispatchEvent(new view.window.Event('consumer')); expect(listened).toBe(1);
        jest.setSystemTime(started + 9000); handler.initHandleMessage(row, { reset: true });
        expect(handler.state).toBe('none'); expect(handler.type).toBeNull(); expect(handler.reasoning).toBe(''); expect(handler.reasoningDisplayText).toBeNull();
        expect(handler.initialTime.getTime()).toBe(started + 9000); expect(handler.getDuration()).toBeNull();
        expect(row.classList.contains('reasoning')).toBe(false); expect(row.dataset.reasoningState).toBeUndefined();
        expect(block.dataset.state).toBe('none'); expect(block.dataset.type).toBeUndefined(); expect(block.dataset.hasContent).toBeUndefined();
        expect(header.textContent).toBe('Thinking...'); expect(header.title).toBe(''); expect(header.dataset.duration).toBeUndefined();
        expect(view.script.chat[0]).toEqual(message);
        expect(block.hidden).toBe(true);
    });
    test.each(['', ' \n ', 'visible'])('handles empty and whitespace saved display overrides with source tooltip and content rules: %j', async display => {
        const { handler, block, row } = await fixture({ message: { name: 'Ada', mes: '', extra: { reasoning: 'Stored', reasoning_display_text: display } } });
        handler.initHandleMessage(0);
        expect(handler.state).toBe('done'); expect(block.dataset.hasContent).toBe(display.trim() ? 'true' : undefined);
        expect(block.querySelector('.mes_reasoning').textContent).toBe(display.trim());
        expect(row.querySelector('.mes_edit_add_reasoning').title).toBe(display.trim() ? 'Add reasoning block' : 'Hidden reasoning - Add reasoning block');
        expect(block.querySelector('.mes_reasoning_header_title').textContent).toBe('Thought for some time');
    });
    test('uses fade-in with formatter HTML and refuses source persistence into frozen canonical extras', async () => {
        const fades = [];
        const view = await reasoningDisplay([{ name: 'Ada', mes: 'Answer', extra: { reasoning: 'Original' } }, { name: 'Ada', mes: 'No extra' }], {
            source: { streamFadeIn: true, fade: (element, html) => { fades.push([element, html]); element.innerHTML = html; } },
        });
        await view.script.printMessages(); const handler = new view.reasoning.ReasoningHandler();
        handler.initHandleMessage(0); handler.reasoningDisplayText = '<script>display</script>'; handler.updateDom(0);
        expect(fades.at(-1)).toEqual([handler.messageReasoningContentDom, '&lt;script&gt;display&lt;/script&gt;']);
        expect(handler.messageReasoningContentDom.querySelector('script')).toBeNull();
        expect(() => handler.updateReasoning(0, 'Unsafe', { persist: true })).toThrow(TypeError);
        expect(handler.initHandleMessage(1)).toBeUndefined();
        expect(view.script.chat[0].extra.reasoning).toBe('Original'); expect(view.script.chat[1].extra).toEqual({});
    });
    test('public updateReasoningUI restores saved state and permits empty transient-only extra creation', async () => {
        const view = await reasoningDisplay([
            { name: 'Ada', mes: 'Answer', gen_started: new Date(started).toISOString(), extra: { reasoning: 'Saved', reasoning_duration: 1200 } },
            { name: 'Ada', mes: 'No extra' },
        ], { source: { model: () => 'o1-mini' } });
        await view.script.printMessages();
        const row = view.rows()[0], block = view.details()[0];
        expect(view.reasoning.updateReasoningUI(row)).toBeUndefined();
        expect(row.dataset.reasoningState).toBe('done'); expect(block.hidden).toBe(false); expect(block.open).toBe(true);
        expect(block.querySelector('.mes_reasoning').textContent).toBe('Saved'); expect(block.dataset.duration).toBe('1.2');
        view.reasoning.updateReasoningUI(0, { reset: true });
        expect(row.dataset.reasoningState).toBe('thinking'); expect(block.hidden).toBe(false);
        expect(block.querySelector('.mes_reasoning').textContent).toBe(''); expect(block.dataset.duration).toBeUndefined();
        expect(block.querySelector('.mes_reasoning_header_title').textContent).toBe('Thinking...');
        expect(view.script.chat[0].extra.reasoning).toBe('Saved');
        expect(view.reasoning.updateReasoningUI(1)).toBeUndefined();
        expect(view.script.chat[1].extra).toEqual({});
    });
    test('retains source first-suffix offsets when the configured suffix also occurs inside the opening delimiter', async () => {
        const { draft, handler, settings, reasoning } = await fixture();
        settings.reasoning.prefix = '<end>prefix'; settings.reasoning.suffix = '<end>'; await reasoning.initialize();
        draft[0].mes = '<end>prefixthought<end>answer'; await handler.process(0, true);
        expect(handler.reasoning).toBe('thought'); expect(draft[0].mes).toBe('prefixthought<end>answer');
        draft[0].mes = '<end>prefixthought<end>answer grows'; await handler.process(0, true);
        expect(handler.state).toBe('done'); expect(draft[0].mes).toBe('prefixthought<end>answer grows');
    });
});


describe('upstream extension runtime semantics', () => {
    test('keeps macro storage inside the serialized installer after compilation to ES2017', () => {
        const compiled = load('../src/headless/extension-runtime/compatibility.ts', ts.ScriptTarget.ES2017).installExtensionCompatibility;
        const isolated = new Function(`return (${compiled.toString()});`)();
        const module = isolated(globalThis, { unsupported: name => { throw Error(name); } })['/scripts/macros.js'];
        module.MacrosParser.registerMacro('serialized', 'value');
        expect(module.MacrosParser.get('serialized')).toBe('value');
        expect([...module.MacrosParser]).toEqual([{ key: 'serialized', description: undefined }]);
    });
    test.each([
        ['2024-07-12T01:31:37.123Z', '2024-07-12T01:31:37.123Z'],
        [new Date('2024-07-12T01:31:37.123Z'), '2024-07-12T01:31:37.123Z'],
        ['0', '1970-01-01T00:00:00.000Z'],
        [1720747897123, '2024-07-12T01:31:37.123Z'],
        ['1720747897123', '2024-07-12T01:31:37.123Z'],
        ['2024-07-12@01h31m37s123ms', '2024-07-12T01:31:37.123Z'],
        ['2024-7-12@01h31m37s', '2024-07-12T01:31:37.000Z'],
        ['2024-7-12 @01h 31m 37s 2ms', '2024-07-12T01:31:37.002Z'],
    ])('parses source persisted timestamp %p using the serialized browser utility', (input, expected) => {
        const { utils } = runtime({ moment });
        expect(utils.timestampToMoment(input).toISOString()).toBe(expected);
        expect(utils.timestampToMoment(input)).toBe(utils.timestampToMoment(input));
        expect(utils.timestampToMoment(input).locale()).toBe('zh-cn');
    });
    test.each([undefined, null, '', 0, -1, 'not a date', Infinity, NaN])('retains invalid source timestamp %p without substituting the current clock', input => {
        expect(runtime({ moment }).utils.timestampToMoment(input).isValid()).toBe(false);
    });
    test('falls back to selected text for HTML when Readability predicts an article but parsing returns none', async () => {
        const { window } = parseHTML('<html><body><main><p>Useful article text</p><p>Second line</p></main></body></html>');
        const { utils } = runtime({
            DOMParser: window.DOMParser,
            DOMPurify: { sanitize: html => html },
            isProbablyReaderable: () => true,
            Readability: class { parse() { return null; } },
        });
        await expect(utils.extractTextFromHTML(new Blob(['<main><p>Useful article text</p><p>Second line</p></main>']), 'main p')).resolves.toBe('Useful article text\nSecond line');
    });
    test('uses Readability text when its heuristic and parser both succeed', async () => {
        const { window } = parseHTML('<html><body><main><p>Fallback text</p></main></body></html>');
        const { utils } = runtime({
            isProbablyReaderable: () => true,
            Readability: class { parse() { return { textContent: '  Article text\n\nwith details  ' }; } },
        });
        await expect(utils.getReadableText(window.document, 'main')).resolves.toBe('Article text\n\nwith details');
    });
    test('uses UI-localized instance formatting without changing the global Moment locale and parses meridiem dates', () => {
        const { utils } = runtime({ moment }), originalLocale = moment.locale();
        expect(utils.timestampToMoment('2024-07-12T01:31:37').format('LL LT')).toBe('2024年7月12日 01:31');
        expect(utils.timestampToMoment('June 19, 2023 2:20pm').format('YYYY-MM-DD HH:mm')).toBe('2023-06-19 14:20');
        expect(utils.timestampToMoment('June 19, 2023 12:20am').format('HH:mm')).toBe('00:20');
        expect(moment.locale()).toBe(originalLocale);
        expect(() => utils.timestampToMoment(1e100)).toThrow(RangeError);
        expect(() => utils.timestampToMoment(new Date(NaN))).toThrow(RangeError);
        expect(() => runtime().utils.timestampToMoment('2024-07-12')).toThrow('browser Moment library is unavailable');
    });
    test('bounds timestamp caching without mutating retained Moment references or leaking them into another realm', () => {
        const { utils } = runtime({ moment }), retained = utils.timestampToMoment(1);
        for (let index = 2; index <= 4097; index++) utils.timestampToMoment(index);
        expect(utils.timestampToMoment(1)).not.toBe(retained);
        expect(retained.valueOf()).toBe(1);
        expect(runtime({ moment }).utils.timestampToMoment(1)).not.toBe(retained);
    });
    test('creates version-four UUIDs from cryptographic bytes when opaque documents lack randomUUID', () => {
        const { utils } = runtime({ crypto: { getRandomValues(bytes) {
            for (let index = 0; index < bytes.length; index++) bytes[index] = index;
            return bytes;
        } } });
        expect(utils.uuidv4()).toBe('00010203-0405-4607-8809-0a0b0c0d0e0f');
    });
    test('retains legacy macro registration order, descriptions, callback identity and frame isolation', () => {
        const { MacrosParser: parser } = compatibility()['/scripts/macros.js'];
        const callback = () => { throw Error('Registration must not evaluate callbacks'); };
        parser.registerMacro(' first ', callback, 'First description');
        parser.registerMacro('second', 42);
        expect(parser.has('first')).toBe(true);
        expect(parser.has(' first ')).toBe(false);
        expect(parser.get('first')).toBe(callback);
        expect(parser.get('second')).toBe('42');
        parser.registerMacro('first', callback);
        expect([...parser]).toEqual([{ key: 'first', description: 'First description' }, { key: 'second', description: undefined }]);
        const env = { keep: 'value', first: 'overwritten' };
        expect(parser.populateEnv(env)).toBeUndefined();
        expect(env).toEqual({ keep: 'value', first: callback, second: '42' });
        expect([...compatibility()['/scripts/macros.js'].MacrosParser]).toEqual([]);
        parser.unregisterMacro(' first ');
        expect(parser.has('first')).toBe(false);
        parser.registerMacro('first', 'new value');
        expect([...parser]).toEqual([{ key: 'second', description: undefined }, { key: 'first', description: undefined }]);
        expect(parser.unregisterMacro('missing')).toBeUndefined();
    });
    test('normalizes legacy macro values without running functions or awaiting promises', () => {
        const { MacrosParser: parser } = compatibility()['/scripts/macros.js'];
        for (const [value, expected] of [[null, ''], [undefined, ''], [Promise.resolve('ignored'), ''], [() => 'ignored', ''], [new Date(0), '1970-01-01T00:00:00.000Z'], [{ a: 1 }, '{"a":1}'], [[1, 2], '[1,2]'], [false, 'false'], [12n, '12']]) expect(parser.sanitizeMacroValue(value)).toBe(expected);
        const circular = {}; circular.self = circular;
        expect(() => parser.sanitizeMacroValue(circular)).toThrow();
        expect(() => parser.sanitizeMacroValue(new Date(NaN))).toThrow();
        parser.registerMacro('object', { a: 1 });
        expect(parser.get('object')).toBe('{"a":1}');
        for (const env of [null, undefined, '', 5]) expect(parser.populateEnv(env)).toBeUndefined();
    });
    test('validates macro keys before changing the registry and preserves case-sensitive names', () => {
        const { MacrosParser: parser } = compatibility()['/scripts/macros.js'];
        for (const key of [null, 2, '', '  ', '{{name', 'name}}']) expect(() => parser.registerMacro(key, 'value')).toThrow('Macro key');
        for (const key of [null, 2, '', '  ']) expect(() => parser.unregisterMacro(key)).toThrow('Macro key');
        expect([...parser]).toEqual([]);
        parser.registerMacro('Name', 'upper'); parser.registerMacro('name', 'lower');
        expect(parser.get('Name')).toBe('upper'); expect(parser.get('name')).toBe('lower');
    });
    test('SillyTavern.macros.evaluateMacros delegates only when a source evaluator is bound', () => {
        const evaluateMacros = jest.fn((...args) => `evaluated:${args.join('|')}`);
        const bound = compatibility(undefined, { evaluateMacros })['/scripts/macros.js'];
        expect(bound.evaluateMacros('prompt {{x}}', { x: 'value' }, value => value.toUpperCase())).toBe('evaluated:prompt {{x}}|[object Object]|value => value.toUpperCase()');
        expect(evaluateMacros).toHaveBeenCalledWith('prompt {{x}}', { x: 'value' }, expect.any(Function));
        expect(() => compatibility()['/scripts/macros.js'].evaluateMacros('prompt')).toThrow('not bound');
    });

    test('returns no last message in the settings frame and refuses unbound chat evaluation', () => {
        const macros = compatibility()['/scripts/macros.js'];
        const filter = () => { throw Error('No message should be evaluated'); };
        expect(macros.getLastMessageId()).toBeNull();
        expect(macros.getLastMessageId({ filter })).toBeNull();
        for (const context of [{ characterId: 0 }, { groupId: 'group' }, { chat: [] }]) expect(() => compatibility(undefined, { getContext: () => context, getChatSnapshot: () => undefined })['/scripts/macros.js'].getLastMessageId()).toThrow('complete chat snapshot');
        expect(() => macros.evaluateMacros('hello')).toThrow('not bound');
        expect(() => macros.initMacros()).toThrow('builtin registry');
    });
    test('finds the last full-snapshot message with upstream swipe filtering and zero-based chat indexes', () => {
        const chat = [{ mes: 'first', is_user: true }, { mes: 'last finished', is_user: false }, { mes: 'swiping', swipes: ['old'], swipe_id: 1 }];
        const macros = compatibility(undefined, { getChatSnapshot: () => ({ chat }) })['/scripts/macros.js'];
        expect(macros.getLastMessageId()).toBe(1);
        expect(macros.getLastMessageId({ exclude_swipe_in_propress: false })).toBe(2);
        expect(macros.getLastMessageId({ filter: row => row.is_user })).toBe(0);
        expect(macros.getLastMessageId({ filter: () => false })).toBeNull();
        expect(() => macros.getLastMessageId({ filter() { throw Error('Filter failed'); } })).toThrow('Filter failed');
        expect(compatibility(undefined, { getChatSnapshot: () => ({ chat: [] }) })['/scripts/macros.js'].getLastMessageId()).toBeNull();
    });
    test.each([
        [false, false, true, 'default-user'],
        [false, true, true, 'default-user'],
        [true, false, false, 'reader'],
        [true, true, true, 'reader'],
    ])('initializes upstream account semantics from authenticated identity (%s, %s)', async (accountsEnabled, admin, expectedAdmin, handle) => {
        const calls = [];
        const module = compatibility(async (...args) => { calls.push(args); return { handle: 'reader', accountsEnabled, admin }; })['/scripts/user.js'];
        expect(() => module.isAdmin()).toThrow('not loaded');
        expect(() => module.getCurrentUserHandle()).toThrow('not loaded');
        expect(() => module.accountsEnabled).toThrow('not loaded');
        expect(Object.keys(module)).not.toContain('initialize');
        await module.initialize();
        expect(calls).toEqual([['user.identity', {}]]);
        expect(module.accountsEnabled).toBe(accountsEnabled);
        expect(module.isAdmin()).toBe(expectedAdmin);
        expect(module.getCurrentUserHandle()).toBe(handle);
        await expect(module.setUserControls(false)).rejects.toThrow('server-owned');
        expect(module.accountsEnabled).toBe(accountsEnabled);
    });
    test('does not reuse another frame identity or infer admin when identity loading fails', async () => {
        const admin = compatibility(async () => ({ handle: 'admin', accountsEnabled: true, admin: true }))['/scripts/user.js'];
        await admin.initialize();
        const failed = compatibility(async () => { throw Error('Session unavailable'); })['/scripts/user.js'];
        await expect(failed.initialize()).rejects.toThrow('Session unavailable');
        expect(() => failed.isAdmin()).toThrow('not loaded');
        expect(admin.isAdmin()).toBe(true);
    });
    test('preserves duplicate listeners, callback receiver and snapshot ordering during removal', async () => {
        const { eventSource } = runtime();
        const seen = [];
        function second() { expect(this).toBe(eventSource); seen.push('second'); }
        eventSource.on('event', second);
        eventSource.on('event', second);
        eventSource.makeFirst('event', () => { seen.push('first'); eventSource.removeListener('event', second); });
        await eventSource.emit('event');
        expect(seen).toEqual(['first', 'second', 'second']);
        seen.length = 0;
        await eventSource.emit('event');
        expect(seen).toEqual(['first', 'second']);
    });
    test('awaits listeners sequentially, reports failures and continues with once listeners', async () => {
        const { eventSource, diagnostics } = runtime();
        const seen = [];
        eventSource.on('event', async () => { await Promise.resolve(); seen.push(1); });
        eventSource.on('event', () => { throw Error('listener failed'); });
        eventSource.once('event', value => seen.push(value));
        await eventSource.emit('event', 2);
        await eventSource.emit('event', 3);
        expect(seen).toEqual([1, 2, 1]);
        expect(diagnostics).toEqual(['Error: listener failed', 'Error: listener failed']);
    });
    test('replays ready arguments only for the upstream sticky lifecycle events', async () => {
        const { eventSource } = runtime();
        await eventSource.emit(event_types.APP_READY, 'ready');
        await eventSource.emit(event_types.CHAT_CHANGED, 'chat');
        const seen = [];
        eventSource.on(event_types.APP_READY, value => seen.push(value));
        eventSource.on(event_types.CHAT_CHANGED, value => seen.push(value));
        expect(seen).toEqual(['ready']);
        expect(event_types.CHAT_CHANGED).toBe('chat_id_changed');
        expect(event_types.CHARACTER_DELETED).toBe('characterDeleted');
    });
    test('uses upstream locale casing, indexed template placeholders and first translation wins', () => {
        const { i18n } = runtime();
        expect(i18n.getCurrentLocale()).toBe('zh-cn');
        i18n.addLocaleData('en-us', { 'Hello ${0}': 'Wrong ${0}' });
        expect(i18n.t`Hello ${'Ada'}`).toBe('Hello Ada');
        i18n.addLocaleData('zh-cn', { 'Hello ${0}': '你好 ${0}' });
        i18n.addLocaleData('zh-cn', { 'Hello ${0}': 'Override ${0}' });
        expect(i18n.t`Hello ${'Ada'}`).toBe('你好 Ada');
        expect(i18n.translate('Untranslated')).toBe('Untranslated');
    });
    test('retains upstream hashes and boolean vocabulary rather than broad coercion', () => {
        const { utils } = runtime();
        expect(utils.getStringHash('hello')).toBe(4625896200565286);
        expect(utils.getStringHash(null)).toBe(0);
        expect(utils.isTrueBoolean(' ON ')).toBe(true);
        expect(utils.isTrueBoolean('yes')).toBe(false);
        expect(utils.isFalseBoolean(' OFF ')).toBe(true);
        expect(utils.escapeHtml(null)).toBe('');
        expect(utils.escapeRegex('[a].*')).toBe('\\[a\\]\\.\\*');
    });
    test('waits for conditions and retains the upstream optional timeout resolution', async () => {
        const { utils } = runtime();
        await expect(utils.waitUntilCondition(() => true, 100, 1)).resolves.toBeUndefined();
        await expect(utils.waitUntilCondition(() => false, 1, 100)).rejects.toThrow('Timed out waiting');
        await expect(utils.waitUntilCondition(() => false, 1, 100, { rejectOnTimeout: false })).resolves.toBeInstanceOf(Error);
    });
});

describe('additional upstream modules', () => {
    test('exposes Author note metadata and skips floating prompts only when no chat is bound', async () => {
        const requests = [];
        const note = compatibility((operation) => { requests.push(operation); return Promise.reject(Error('upstream Author note initialization failed')); })['/scripts/authors-note.js'];
        expect(note.NOTE_MODULE_NAME).toBe('2_floating_prompt');
        expect(note.metadata_keys).toEqual({ prompt: 'note_prompt', interval: 'note_interval', depth: 'note_depth', position: 'note_position', role: 'note_role' });
        expect(note.shouldWIAddPrompt).toBe(false);
        expect(note.setFloatingPrompt()).toBeUndefined();
        expect(note.shouldWIAddPrompt).toBe(false);
        const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            expect(() => note.initAuthorsNote()).not.toThrow();
            await expect(note.initAuthorsNote()).resolves.toBeUndefined();
            expect(requests).toEqual(['authorsNote.init']);
            expect(logged).toHaveBeenCalledWith("Author's Note initialization failed: upstream Author note initialization failed");
        } finally { logged.mockRestore(); }
        for (const context of [{ characterId: 0 }, { groupId: 'team' }]) {
            expect(() => compatibility(undefined, { getContext: () => context })['/scripts/authors-note.js'].setFloatingPrompt()).toThrow('chat-bound');
        }
    });
    describe('Author note scheduling in approved source chats', () => {
        function fixture({ interval = 1, chat = [], metadata = {}, settings = {}, group = false, injection = true, textarea } = {}) {
            const { window } = parseHTML('<html><body><output id="extension_floating_counter"></output></body></html>');
            if (textarea !== undefined) { const input = window.document.createElement('textarea'); input.id = 'extension_floating_prompt'; input.value = textarea; window.document.body.append(input); }
            let active = true;
            const unsupported = name => { throw Error(name); };
            const script = installExtensionScript(window, { utils: {}, unsupported, promptInjectionEnabled: injection, browserDataEnabled: true, isManagedBrowserActive: () => active });
            const context = { characterId: group ? undefined : 0, groupId: group ? 'team' : undefined, characters: [{ avatar: 'Aria.long.png' }], chat,
                chatMetadata: { note_interval: interval, note_prompt: 'Chat note', note_depth: 2, note_position: 0, note_role: 2, ...metadata }, setExtensionPrompt: script.setExtensionPrompt };
            const publish = jest.fn();
            const note = installExtensionCompatibility(window, { unsupported, publish, getContext: () => context, getAuthorNoteSettings: () => {
                if (!active) throw Error('Retired note owner');
                return settings;
            } })['/scripts/authors-note.js'];
            return { note, context, script, publish, window, retire: () => { active = false; } };
        }
        test.each([
            [1, [], true, '0', 0], ['1', [], false, '(disabled)', -1], [0, [true], false, '(disabled)', -1], [-1, [true], false, '(disabled)', -1],
            [2, [true, false, false], false, '1', 0], [2, [true, true, false], true, '0', 0], [3, [true], false, '2', 0], [2, [true, true, true], false, '1', 0],
        ])('interval=%p user flags=%j schedules=%s without saving metadata', async (interval, flags, enabled, counter, position) => {
            const f = fixture({ interval, chat: flags.map(is_user => ({ is_user })) });
            const before = JSON.stringify(f.context.chatMetadata);
            f.note.setFloatingPrompt();
            expect(f.note.shouldWIAddPrompt).toBe(enabled);
            expect((await f.script.collectExtensionPrompts())[f.note.NOTE_MODULE_NAME]).toEqual({ value: enabled ? 'Chat note' : '', position,
                depth: position === -1 ? 10000 : 2, scan: false, role: position === -1 ? 0 : 2 });
            expect(f.window.document.querySelector('output').textContent).toBe(counter);
            expect(f.publish).toHaveBeenLastCalledWith('/scripts/authors-note.js', 'shouldWIAddPrompt', enabled);
            expect(JSON.stringify(f.context.chatMetadata)).toBe(before);
        });
        test.each([[0, true, false, 'Character note'], [1, true, false, 'Character note\nChat note'], [2, true, false, 'Chat note\nCharacter note'],
            [1, false, false, 'Chat note'], [1, true, true, 'Chat note']])('character position=%s enabled=%s group=%s preserves composition', async (position, useChara, group, expected) => {
            const f = fixture({ group, settings: { allowWIScan: true, chara: [{ name: 'Aria', useChara: true, prompt: 'Wrong character' }, { name: 'Aria.long', prompt: 'Character note', useChara, position }] } });
            f.note.setFloatingPrompt();
            expect((await f.script.collectExtensionPrompts())[f.note.NOTE_MODULE_NAME]).toMatchObject({ value: expected, scan: true });
        });
        test('uses defaults without altering metadata, honors an empty local textarea and fences retired updates', async () => {
            const f = fixture({ metadata: { note_prompt: null, note_interval: null, note_depth: null, note_position: null, note_role: null },
                settings: { default: 'Account default', defaultInterval: 1, defaultDepth: 3, defaultPosition: 1, defaultRole: 1 } });
            f.note.setFloatingPrompt();
            expect((await f.script.collectExtensionPrompts())[f.note.NOTE_MODULE_NAME]).toEqual({ value: 'Account default', position: 1, depth: 3, scan: false, role: 1 });
            const input = f.window.document.createElement('textarea'); input.id = 'extension_floating_prompt'; input.value = ''; f.window.document.body.append(input);
            f.note.setFloatingPrompt();
            expect(f.script.extension_prompts[f.note.NOTE_MODULE_NAME].value).toBe('');
            f.context.chatMetadata.note_interval = 0; f.retire();
            expect(() => f.note.setFloatingPrompt()).toThrow('Retired');
            expect(f.note.shouldWIAddPrompt).toBe(true);
            expect(f.window.document.querySelector('output').textContent).toBe('0');
        });
        test('rejected injection never publishes scheduling success or changes the visible counter', () => {
            const denied = fixture({ injection: false });
            expect(() => denied.note.setFloatingPrompt()).toThrow('injection');
            expect(denied.note.shouldWIAddPrompt).toBe(false); expect(denied.publish).not.toHaveBeenCalled();
            const oversized = fixture({ settings: { chara: [{ name: 'Aria.long', prompt: 'x'.repeat(65_537), useChara: true }] } });
            expect(() => oversized.note.setFloatingPrompt()).toThrow('oversized');
            expect(oversized.note.shouldWIAddPrompt).toBe(false); expect(oversized.publish).not.toHaveBeenCalled();
            expect(oversized.window.document.querySelector('output').textContent).toBe('');
        });
        test('publishes false when a previously scheduled conversation is no longer selected', () => {
            const f = fixture(); f.note.setFloatingPrompt();
            f.context.characterId = undefined; f.note.setFloatingPrompt();
            expect(f.note.shouldWIAddPrompt).toBe(false);
            expect(f.publish).toHaveBeenLastCalledWith('/scripts/authors-note.js', 'shouldWIAddPrompt', false);
        });
    });
    test('shares upstream Persona position enum identity without granting power-user state or generation access', () => {
        const modules = compatibility();
        const power = modules['/scripts/power-user.js'];
        expect(power.persona_description_positions).toBe(modules['/scripts/personas.js'].persona_description_positions);
        expect(power.persona_description_positions).toEqual({ IN_PROMPT: 0, AFTER_CHAR: 1, TOP_AN: 2, BOTTOM_AN: 3, AT_DEPTH: 4, NONE: 9 });
        expect(power.send_on_enter_options).toEqual({ DISABLED: -1, AUTO: 0, ENABLED: 1 });
        expect(power.chat_styles).toEqual({ DEFAULT: 0, BUBBLES: 1, DOCUMENT: 2 });
        expect(power.MAX_CONTEXT_DEFAULT).toBe(8192); expect(power.MAX_RESPONSE_DEFAULT).toBe(2048);
        expect(() => power.power_user.persona_description).toThrow('power_user');
        expect(() => { power.power_user.persona_description = 'change'; }).toThrow('write');
    });
    test('retains upstream constant values, global symbol identity and injection/media helper behavior', () => {
        const constants = compatibility()['/scripts/constants.js'];
        expect(constants.debounce_timeout).toEqual({ quick: 100, short: 200, standard: 300, relaxed: 1000, extended: 5000 });
        expect(constants.IGNORE_SYMBOL).toBe(Symbol.for('ignore'));
        expect(constants.GENERATION_TYPE_TRIGGERS).toEqual(['normal', 'continue', 'impersonate', 'swipe', 'regenerate', 'quiet']);
        expect(constants.inject_ids.DEPTH_PROMPT_INDEX(2)).toBe('DEPTH_PROMPT_2');
        expect(constants.inject_ids.CUSTOM_WI_DEPTH_ROLE(4, 1)).toBe('customDepthWI_4_1');
        expect(constants.inject_ids.CUSTOM_WI_OUTLET('sample')).toBe('customWIOutlet_sample');
        for (const type of ['image', 'video', 'audio']) expect(constants.MEDIA_TYPE.getFromMime(`${type}/example`)).toBe(type);
        expect(constants.MEDIA_TYPE.getFromMime('application/json')).toBeNull();
        expect(constants.MEDIA_TYPE.getFromMime('IMAGE/png')).toBeNull();
        expect(constants.MEDIA_REQUEST_TYPE).toEqual({ IMAGE: 1, VIDEO: 2, AUDIO: 4 });
        expect(constants.SWIPE_SOURCE.SLASH_COMMAND).toBe('slash_command');
        expect(constants.OVERSWIPE_BEHAVIOR.PRISTINE_GREETING).toBe('pristine_greeting');
        expect(compatibility()['/scripts/constants.js'].MEDIA_SOURCE).not.toBe(constants.MEDIA_SOURCE);
    });
    test('uses upstream Bowser platform classification and caches parsed user agents per frame', async () => {
        for (const [type, expected] of [['mobile', true], ['tablet', true], ['desktop', false], [undefined, false]]) {
            let calls = 0;
            const window = { navigator: { userAgent: 'test agent' }, bowser: { parse: ua => { expect(ua).toBe('test agent'); calls++; return { platform: { type } }; } } };
            const modules = installExtensionCompatibility(window, { unsupported: name => { throw Error(name); } });
            const ross = modules['/scripts/RossAscends-mods.js'];
            const command = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands['is-mobile'];
            expect(ross.isMobile()).toBe(expected); expect(ross.isMobile()).toBe(expected);
            expect(command.callback({}, 'ignored pipe')).toBe(String(expected));
            expect(calls).toBe(1);
            await expect(ross.favsToHotswap()).rejects.toThrow('character navigation');
        }
        const failed = installExtensionCompatibility({ navigator: { userAgent: '' }, bowser: { parse: () => { throw Error('Empty UA'); } } }, {});
        const ross = failed['/scripts/RossAscends-mods.js'];
        expect(ross.getParsedUA()).toBeNull(); expect(ross.isMobile()).toBe(false);
        expect(failed['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands['is-mobile'].callback()).toBe('false');
    });
    test('formats generation duration, local filenames and ISO message timestamps as upstream does', () => {
        const ross = compatibility()['/scripts/RossAscends-mods.js'];
        expect(ross.humanizeGenTime()).toBe('0 Seconds');
        expect(ross.humanizeGenTime(90061001)).toBe('1 Days, 1 Hours, 1 Minutes, 1 Seconds');
        expect(ross.humanizeGenTime(61000)).toBe('1 Minutes, 1 Seconds');
        const date = new Date(2026, 0, 2, 3, 4, 5, 6);
        expect(ross.humanizedDateTime(date.getTime())).toBe('2026-01-02@03h04m05s006ms');
        expect(ross.getMessageTimeStamp(0)).toBe('1970-01-01T00:00:00.000Z');
        expect(() => ross.getMessageTimeStamp(NaN)).toThrow(RangeError);
    });
    test('reads Persona filenames, updates the selected live export and emits only after a successful selection', async () => {
        const calls = [], published = [], events = [];
        const catalog = { revision: 'rev-1', selectedId: 'first.png', username: 'Custom display name', personas: [{ id: 'first.png', name: 'First' }, { id: 'next.png', name: 'Next' }] };
        const module = compatibility(async (op, args) => { calls.push([op, args]); if (op === 'personas.read') return structuredClone(catalog); if (op === 'personas.avatars') return ['actual.jpg', 'unregistered.png']; if (op === 'personas.select.start' && args.id === 'next.png') return personaSelection({ ...catalog, revision: 'rev-2', selectedId: args.id, username: 'Next' }); throw Error('Selection failed'); }, {
            publish: (...args) => published.push(args), events: event_types, eventSource: { emit: async (...args) => events.push(args) },
        })['/scripts/personas.js'];
        expect(() => module.user_avatar).toThrow('not loaded');
        expect(() => module.getUserName()).toThrow('not loaded');
        expect(Object.keys(module)).not.toContain('initialize');
        expect(Object.keys(module)).not.toContain('getUserName');
        for (const id of ['next.png', '用户 #1%.png', '../outside.png', '', undefined, null]) {
            expect(module.getUserAvatar(id)).toBe(`User Avatars/${id}`);
        }
        expect(calls).toEqual([]);
        await module.initialize(); expect(module.user_avatar).toBe('first.png');
        expect(module.getUserName()).toBe('Custom display name');
        await expect(module.getUserAvatars(false)).resolves.toEqual(['actual.jpg', 'unregistered.png']);
        expect(module.user_avatar).toBe('first.png'); expect(module.getUserName()).toBe('Custom display name');
        await module.setUserAvatar('next.png', { toastPersonaNameChange: false });
        expect(module.user_avatar).toBe('next.png');
        expect(module.getUserName()).toBe('Next');
        expect(published.slice(-2)).toEqual([['/script.js', 'name1', 'Next'], ['/scripts/personas.js', 'user_avatar', 'next.png']]);
        expect(published.at(-1)).toEqual(['/scripts/personas.js', 'user_avatar', 'next.png']);
        expect(events).toEqual([[event_types.PERSONA_CHANGED, 'next.png']]);
        await module.setUserAvatar('next.png'); expect(calls.filter(([op]) => op === 'personas.select.start')).toHaveLength(1);
        await expect(module.setUserAvatar('first.png')).rejects.toThrow('Selection failed');
        expect(module.user_avatar).toBe('next.png'); expect(module.getUserName()).toBe('Next'); expect(events).toHaveLength(1);
        const failedCalls = calls.length;
        await module.getUserAvatars(false);
        await expect(module.setUserAvatar('next.png')).rejects.toThrow('Reload');
        expect(calls.filter(([op]) => op === 'personas.select.start')).toHaveLength(2);
        expect(calls).toHaveLength(failedCalls + 1);
        await expect(module.getUserAvatars()).rejects.toThrow('rendering');
        await expect(module.setUserAvatar('unknown.png')).rejects.toThrow('not found');
        await expect(module.setUserAvatar('first.png', { navigateToCurrent: true })).rejects.toThrow('Reload');
    });
    test.each([null, {}, ['../outside.png'], ['bad\\name.png'], ['\u0000.png'], ['a.png', 'a.png'], Array(513).fill('a.png'), ['a'.repeat(513)]])('rejects malformed avatar inventories without replacing Persona metadata: %j', async inventory => {
        const module = compatibility(async operation => operation === 'personas.read' ? { selectedId: 'owner.png', username: 'Owner', personas: [] } : inventory)['/scripts/personas.js'];
        await module.initialize();
        await expect(module.getUserAvatars(false)).rejects.toThrow('filename inventory');
        expect(module.user_avatar).toBe('owner.png'); expect(module.getUserName()).toBe('Owner');
    });
    test('returns empty avatar directories literally, propagates failed reads and never retries them', async () => {
        const request = jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(Error('Inventory unavailable'));
        const module = compatibility(request)['/scripts/personas.js'];
        await expect(module.getUserAvatars(false)).resolves.toEqual([]);
        await expect(module.getUserAvatars(false)).rejects.toThrow('Inventory unavailable');
        expect(request).toHaveBeenCalledTimes(2);
        expect(() => module.user_avatar).toThrow('not loaded');
    });
    test.each(['omitted', 'null', 'empty', 'false', 'zero', 'object', 'event'])('selects the inspected Persona from the bound source element with %s input', async mode => {
        const { window, document } = parseHTML('<html><body><button data-avatar-id="next.png">Next</button></body></html>');
        window.location = { href: 'https://display.invalid/' };
        document.implementation = { createHTMLDocument: () => parseHTML('<html></html>').document };
        window.jQuery = jquery(window);
        const calls = [], events = [], catalog = { revision: 'rev-1', selectedId: 'first.png', username: 'First', personas: [{ id: 'first.png', name: 'First' }, { id: 'next.png', name: 'Next' }] };
        const module = installExtensionCompatibility(window, { unsupported: name => { throw Error(name); }, events: event_types,
            ...personaHost,
            request: async (operation, args) => { calls.push([operation, args]); if (operation === 'personas.read') return structuredClone(catalog); if (operation === 'personas.select.start') return personaSelection({ ...catalog, revision: 'rev-2', selectedId: args.id, username: 'Next' }); throw Error(`Unexpected operation: ${operation}`); },
            eventSource: { emit: async (...args) => events.push(args) },
        })['/scripts/personas.js'];
        await module.initialize();
        const element = document.querySelector('button'), avatar = { omitted: undefined, null: null, empty: '', false: false, zero: 0, object: {}, event: new window.Event('click') }[mode];
        await expect(module.setUserAvatar.call(element, avatar, { navigateToCurrent: true })).rejects.toThrow('navigateToCurrent');
        expect(calls.filter(([operation]) => operation === 'personas.select.start')).toEqual([]);
        await module.setUserAvatar.call(element, avatar, { toastPersonaNameChange: false });
        expect(module.user_avatar).toBe('next.png'); expect(module.getUserName()).toBe('Next');
        expect(events).toEqual([[event_types.PERSONA_CHANGED, 'next.png']]);
        await module.setUserAvatar.call(element, avatar, { navigateToCurrent: true });
        expect(calls.filter(([operation]) => operation === 'personas.select.start')).toEqual([['personas.select.start', { id: 'next.png', expectedRevision: 'rev-1' }]]);
        expect(events).toHaveLength(1);
        element.removeAttribute('data-avatar-id');
        await expect(module.setUserAvatar.call(element, avatar)).rejects.toThrow('not found');
        element.setAttribute('data-avatar-id', 'unregistered.png');
        await expect(module.setUserAvatar.call(element, avatar)).rejects.toThrow('not found');
        expect(calls.filter(([operation]) => operation === 'personas.select.start')).toHaveLength(1);
    });
    test.each(['CHARACTER_FIRST_MESSAGE_SELECTED', 'CHARACTER_EDITED'])('acknowledges %s hooks before publishing the explicit selection transcript', async hook => {
        const { window } = parseHTML('<html><body></body></html>');
        const catalog = { revision: 'rev-1', selectedId: 'first.png', username: 'First', personas: [{ id: 'first.png', name: 'First' }, { id: 'next.png', name: 'Next' }] };
        const selected = { ...catalog, revision: 'rev-2', selectedId: 'next.png', username: 'Next' };
        const firstMessage = { input: 'Original greeting', output: 'Original greeting', character: { name: 'Ada', avatar: 'ada.png' } };
        const args = hook === 'CHARACTER_FIRST_MESSAGE_SELECTED' ? [firstMessage] : [{ detail: { id: 'ada', character: { name: 'Ada', avatar: 'ada.png', first_mes: 'Original greeting' } } }];
        const callback = { callbackId: 'callback-1', event: event_types[hook], args };
        const chat = { chat: [{ mes: 'Rewritten greeting', name: 'Ada', is_user: false }], chatMetadata: {} };
        const calls = [], order = [];
        let personas;
        personas = installExtensionCompatibility(window, {
            unsupported: name => { throw Error(name); }, events: event_types,
            refreshPersonaMacros: async () => { order.push('refresh'); },
            flushPersonaWrites: async () => { order.push('writes'); },
            holdPersonaSettings: () => { order.push('hold'); return completed => { expect(completed).toBe(true); order.push('release'); }; },
            flushPersonaMacros: async () => { order.push('flush'); },
            publishPersonaTranscript: async (...values) => {
                expect(values).toEqual([chat, false, 'character']);
                expect(personas.user_avatar).toBe('next.png');
                order.push('transcript');
            },
            request: async (operation, values) => {
                calls.push([operation, structuredClone(values)]);
                if (operation === 'personas.read') return catalog;
                if (operation === 'personas.select.start') return { invocationId: 'selection-1', state: 'pending', callback };
                if (operation === 'personas.select.ack') { order.push('ack'); return { invocationId: 'selection-1', state: 'pending' }; }
                if (operation === 'personas.select.poll') { order.push('poll'); return personaSelection(selected, { chat, greeting: { refreshed: true } }); }
                throw Error(`Unexpected operation: ${operation}`);
            },
            eventSource: { emit: async (event, value) => {
                if (event === event_types[hook]) {
                    order.push('hook');
                    expect(personas.user_avatar).toBe('first.png');
                    if (hook === 'CHARACTER_FIRST_MESSAGE_SELECTED') value.output = 'Rewritten greeting';
                    else value.detail.character.first_mes = 'Edited greeting';
                } else {
                    expect([event, value]).toEqual([event_types.PERSONA_CHANGED, 'next.png']);
                    order.push('changed');
                }
            } },
        })['/scripts/personas.js'];
        await personas.initialize();
        await personas.setUserAvatar('next.png');
        expect(order).toEqual(['writes', 'hold', 'refresh', 'hook', 'flush', 'ack', 'poll', 'transcript', 'release', 'changed']);
        expect(calls).toEqual([
            ['personas.read', {}],
            ['personas.select.start', { id: 'next.png', expectedRevision: 'rev-1' }],
            ['personas.select.ack', { invocationId: 'selection-1', callbackId: 'callback-1',
                result: hook === 'CHARACTER_FIRST_MESSAGE_SELECTED' ? { input: 'Original greeting', output: 'Rewritten greeting', character: { name: 'Ada', avatar: 'ada.png' } }
                    : { character: { name: 'Ada', avatar: 'ada.png', first_mes: 'Edited greeting' } } }],
            ['personas.select.poll', { invocationId: 'selection-1' }],
        ]);
    });
    test('refreshes only unforced source user avatars and closes character zooms before changed listeners without replacing DOM', async () => {
        const { window, document } = parseHTML('<html><body><div class="mes" is_user="true" force_avatar="false"><div class="avatar"><img src="old.png"></div><div class="mes_text"><button>Retained</button></div></div><div class="mes" is_user="true" force_avatar="true"><div class="avatar"><img src="forced.png"></div></div><div class="mes" is_user="false" force_avatar="false"><div class="avatar"><img src="character.png"></div></div><div class="mes" is_user="true"><div class="avatar"><img src="unmarked.png"></div></div><div class="zoomed_avatar" forchar="old"></div><div class="zoomed_avatar" id="other-zoom"></div></body></html>');
        const catalog = { revision: 'rev-1', selectedId: 'first.png', username: 'First', personas: [{ id: 'first.png', name: 'First' }, { id: 'next.png', name: 'Next' }] };
        const sources = () => [...document.querySelectorAll('.avatar img')].map(image => image.getAttribute('src'));
        const button = document.querySelector('button'), firstRow = document.querySelector('.mes');
        let clicks = 0, selections = 0;
        button.addEventListener('click', () => clicks++);
        window.__extensionThumbnailUrl = (type, id) => { expect(type).toBe('persona'); return `data:image/png;base64,cGVyc29uYQ==#file=${id}`; };
        const events = [];
        const personas = installExtensionCompatibility(window, { unsupported: name => { throw Error(name); }, events: event_types,
            ...personaHost,
            request: async operation => { if (operation === 'personas.read') return catalog; if (operation !== 'personas.select.start') throw Error(`Unexpected operation: ${operation}`); selections++; return personaSelection({ ...catalog, revision: 'rev-2', selectedId: 'next.png', username: 'Next' }); },
            eventSource: { emit: async (...args) => {
                expect(sources()).toEqual(['data:image/png;base64,cGVyc29uYQ==#file=next.png', 'forced.png', 'character.png', 'unmarked.png']);
                expect(document.querySelector('.zoomed_avatar[forchar]')).toBeNull();
                expect(document.getElementById('other-zoom')).not.toBeNull();
                expect(document.querySelector('.mes')).toBe(firstRow);
                expect(document.querySelector('button')).toBe(button);
                events.push(args);
            } },
        })['/scripts/personas.js'];
        await personas.initialize();
        expect(sources()).toEqual(['old.png', 'forced.png', 'character.png', 'unmarked.png']);
        await personas.setUserAvatar('next.png', { toastPersonaNameChange: false });
        button.click(); expect(clicks).toBe(1);
        expect(events).toEqual([[event_types.PERSONA_CHANGED, 'next.png']]);
        const zoom = document.createElement('div'); zoom.className = 'zoomed_avatar'; zoom.setAttribute('forchar', 'next'); document.body.append(zoom);
        await personas.setUserAvatar('next.png');
        expect(zoom.isConnected).toBe(true); expect(selections).toBe(1); expect(events).toHaveLength(1);
    });
    test.each([true, false].flatMap(autoLock => [true, false].map(locked => [autoLock, locked])))('publishes Persona lock metadata before changed listeners while retaining aliases and DOM (autoLock=%s, locked=%s)', async (autoLock, locked) => {
        const { window, document } = parseHTML('<html><body><div class="mes" is_user="true" force_avatar="false"><div class="avatar"><img></div><div class="mes_text"><button>Retained</button></div></div></body></html>');
        const first = { revision: 'rev-1', selectedId: 'first.png', username: 'First', personas: [{ id: 'first.png', name: 'First' }, { id: 'next.png', name: 'Next' }] };
        const metadata = { ...(locked ? { persona: 'first.png' } : {}), vendor: { keep: true }, variables: { count: 1 } };
        const next = { ...metadata, ...(autoLock ? { persona: 'next.png' } : {}) };
        let variables = { count: 2 }, script, retained, changed = 0, clicks = 0;
        const button = document.querySelector('button'), row = document.querySelector('.mes'); button.addEventListener('click', () => clicks++);
        window.__extensionThumbnailUrl = () => 'next-avatar';
        const modules = installExtensionCompatibility(window, { unsupported: name => { throw Error(name); }, events: event_types,
            ...personaHost,
            request: async operation => { if (operation === 'personas.read') return first; if (operation !== 'personas.select.start') throw Error(`Unexpected operation: ${operation}`); return personaSelection({ ...first, revision: 'rev-2', selectedId: 'next.png', username: 'Next' }, { chatMetadata: next, autoLocked: autoLock }); },
            updateChatMetadata: value => script.updateChatMetadata(value),
            eventSource: { emit: async () => {
                changed++;
                expect(personas.user_avatar).toBe('next.png'); expect(script.chat_metadata).toBe(retained);
                expect(retained.persona).toBe(autoLock ? 'next.png' : locked ? 'first.png' : undefined);
                expect(Object.hasOwn(retained, 'persona')).toBe(autoLock || locked);
                expect(retained.variables).toBe(variables); expect(document.querySelector('.mes')).toBe(row); expect(document.querySelector('button')).toBe(button);
            } },
        });
        const personas = modules['/scripts/personas.js'];
        script = installExtensionScript(window, { unsupported: name => { throw Error(name); }, utils: {}, personas, reasoning: {}, cleanup: { async initialize() {} },
            browserMacros: { async initialize() {}, getVariables: () => variables, replaceVariables: (_scope, value) => { variables = value; } },
            request: async operation => operation === 'characters.snapshot' ? { characters: [] } : operation === 'chat.snapshot' ? { bound: true, chat: [{ mes: 'Retained' }], chatMetadata: metadata } : 'no_connection',
        });
        await personas.initialize(); await script.initialize(); retained = script.chat_metadata;
        await personas.setUserAvatar('next.png'); expect(changed).toBe(1);
        expect(script.chat_metadata).toBe(retained); expect(script.getChatSnapshot().chatMetadata).toEqual(next);
        for (const mutate of [() => { retained.persona = 'forged'; }, () => { delete retained.persona; }, () => Object.defineProperty(retained, 'persona', { value: 'forged' }), () => { retained.vendor.keep = false; }]) expect(mutate).toThrow();
        retained.variables = { count: 3 }; expect(retained.variables).toBe(variables); expect(variables.count).toBe(3);
        button.click(); expect(clicks).toBe(1);
    });
    test.each(['failed', 'requires review'])('does not refresh source avatars or close zooms after a %s Persona selection', async mode => {
        const { window, document } = parseHTML('<html><body><div class="mes" is_user="true" force_avatar="false"><div class="avatar"><img src="old.png"></div></div><div class="zoomed_avatar" forchar="old"></div></body></html>');
        const catalog = { revision: 'rev-1', selectedId: 'first.png', username: 'First', personas: [{ id: 'first.png', name: 'First' }, { id: 'next.png', name: 'Next' }] };
        const events = []; let selections = 0;
        const personas = installExtensionCompatibility(window, { unsupported: name => { throw Error(name); }, events: event_types,
            ...personaHost,
            request: async (operation, args) => { if (operation === 'personas.read') return catalog; if (operation === 'personas.select.cancel') return { invocationId: args.invocationId, state: 'done' }; if (operation !== 'personas.select.start') throw Error(`Unexpected operation: ${operation}`); selections++; if (mode === 'failed') throw Error('Failed selection'); return personaSelection({ ...catalog, revision: 'rev-2', selectedId: 'next.png', username: 'Next' }, { requiresReview: true }); },
            eventSource: { emit: async (...args) => events.push(args) },
        })['/scripts/personas.js'];
        await personas.initialize();
        await expect(personas.setUserAvatar('next.png')).rejects.toThrow(mode === 'failed' ? 'Failed selection' : 'requires new browser approval');
        expect(document.querySelector('img').getAttribute('src')).toBe('old.png');
        expect(document.querySelector('.zoomed_avatar[forchar]')).not.toBeNull();
        expect(events).toEqual([]);
        await expect(personas.setUserAvatar('next.png')).rejects.toThrow('Reload');
        expect(selections).toBe(1);
    });
    test.each([true, false])('publishes source Persona settings before selection events without replaying mutations (multi-connections=%s)', async allowMultiConnections => {
        const calls = [], events = [];
        const first = {
            revision: 'rev-1', selectedId: 'first.png', username: 'Custom username', personas: [{ id: 'first.png', name: 'First' }, { id: 'next.png', name: 'Next' }],
            powerUser: {
                personas: { 'first.png': 'First', 'next.png': 'Next' },
                persona_descriptions: { 'first.png': { description: 'Real description', position: 1, depth: 4, role: 2, lorebook: 'Book', title: 'Title', connections: [{ type: 'character', id: 'char' }] } },
                default_persona: 'first.png', persona_description: 'Real description', persona_description_position: 1,
                persona_show_notifications: false, persona_auto_lock: false, persona_allow_multi_connections: allowMultiConnections,
                persona_description_depth: 4, persona_description_role: 2, persona_description_lorebook: 'Book', private_setting: 'secret',
            },
        };
        const next = { ...first, revision: 'rev-2', selectedId: 'next.png', username: 'Next', powerUser: { ...first.powerUser, persona_allow_multi_connections: !allowMultiConnections, persona_description: 'Next description', persona_description_position: 4, persona_description_depth: 2, persona_description_role: 0, persona_description_lorebook: '' } };
        const modules = compatibility(async (op, args) => {
            calls.push([op, args]);
            if (op === 'personas.read') return first;
            if (op === 'personas.select.start' && args.id === 'next.png') return personaSelection(next);
            throw Error('Selection failed');
        }, {
            sourcePersonas: true, events: event_types,
            eventSource: { emit: async (event, id) => events.push([event, id, personas.user_avatar, personas.getUserName(), power.persona_description, power.persona_description_position]) },
        });
        const personas = modules['/scripts/personas.js'], power = modules['/scripts/power-user.js'].power_user;
        expect(() => power.personas).toThrow('not loaded');
        expect(() => Object.keys(power)).toThrow('not loaded');
        await personas.initialize();
        const initialNames = power.personas, initialDescriptions = power.persona_descriptions;
        expect(power.personas).toBe(initialNames);
        expect(power.persona_descriptions).toBe(initialDescriptions);
        expect(Object.keys(power)).toEqual(['personas', 'persona_descriptions', 'default_persona', 'persona_show_notifications', 'persona_auto_lock', 'persona_allow_multi_connections', 'persona_description', 'persona_description_position', 'persona_description_depth', 'persona_description_role', 'persona_description_lorebook']);
        expect('personas' in power).toBe(true);
        expect(Object.getOwnPropertyDescriptor(power, 'personas').get()).toBe(initialNames);
        expect({ ...power }).toEqual({ ...first.powerUser, private_setting: undefined });
        expect(() => power.private_setting).toThrow('power_user');
        expect(power.persona_description_position).toBe(1);
        expect(power.persona_allow_multi_connections).toBe(allowMultiConnections);
        expect(() => { power.persona_allow_multi_connections = !allowMultiConnections; }).toThrow('write');
        expect(power.persona_descriptions['first.png'].position).toBe(1);
        // These are the installed persona.ts query operations: enumerate names/IDs,
        // resolve IDs or case-insensitive names, then merge raw descriptor defaults.
        expect(Object.values(power.personas).map(String)).toEqual(['First', 'Next']);
        expect(Object.keys(power.personas)).toEqual(['first.png', 'next.png']);
        expect(power.personas[personas.user_avatar] ?? null).toBe('First');
        expect(personas.user_avatar || null).toBe('first.png');
        const byName = Object.entries(power.personas).filter(([, name]) => String(name).toLowerCase() === 'first').map(([id]) => id);
        expect(byName).toEqual(['first.png']);
        expect(`./User Avatars/${byName[0]}`).toBe('./User Avatars/first.png');
        const descriptor = id => ({ description: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [], title: '', ...power.persona_descriptions[id] });
        expect(descriptor('first.png')).toEqual(first.powerUser.persona_descriptions['first.png']);
        expect(descriptor('next.png')).toEqual({ description: '', position: 0, depth: 2, role: 0, lorebook: '', connections: [], title: '' });
        expect(power.default_persona === personas.user_avatar).toBe(true);
        expect(calls).toEqual([['personas.read', {}]]);
        for (const target of [power, initialNames, initialDescriptions, initialDescriptions['first.png'], initialDescriptions['first.png'].connections, initialDescriptions['first.png'].connections[0]]) {
            expect(() => Reflect.set(target, 'injected', true)).toThrow('write');
            expect(() => Reflect.deleteProperty(target, Object.keys(target)[0])).toThrow('write');
            expect(() => Object.defineProperty(target, 'injected', { value: true })).toThrow('write');
            expect(() => Object.setPrototypeOf(target, null)).toThrow('write');
            expect(() => Object.preventExtensions(target)).toThrow('write');
        }
        expect(() => initialDescriptions['first.png'].connections.push({ type: 'group', id: 'group' })).toThrow('write');
        expect(() => { initialDescriptions['first.png'].connections[0].id = 'changed'; }).toThrow('write');
        // Even the original response object cannot mutate the published snapshot.
        first.powerUser.persona_descriptions['first.png'].description = 'Changed outside';
        expect(initialDescriptions['first.png'].description).toBe('Real description');
        await personas.setUserAvatar('next.png');
        expect(events).toEqual([[event_types.PERSONA_CHANGED, 'next.png', 'next.png', 'Next', 'Next description', 4]]);
        expect(power.persona_allow_multi_connections).toBe(!allowMultiConnections);
        expect(power.persona_description_depth).toBe(2);
        expect(power.persona_description_role).toBe(0);
        expect(power.persona_description_lorebook).toBe('');
        const selectedDescriptions = power.persona_descriptions;
        await personas.setUserAvatar('next.png');
        expect(calls).toEqual([['personas.read', {}], ['personas.select.start', { id: 'next.png', expectedRevision: 'rev-1' }]]);
        await expect(personas.setUserAvatar('first.png')).rejects.toThrow('Selection failed');
        expect(power.persona_description).toBe('Next description');
        expect(power.persona_descriptions).toBe(selectedDescriptions);
        expect(power.persona_allow_multi_connections).toBe(!allowMultiConnections);
        expect(initialDescriptions['first.png'].description).toBe('Real description');
        expect(personas.user_avatar).toBe('next.png');
        expect(events).toHaveLength(1);
        await expect(personas.setUserAvatar('first.png')).rejects.toThrow('Reload');
        expect(calls.filter(([op]) => op === 'personas.select.start')).toHaveLength(2);
    });
    test('denies Persona settings without source authorization or an available snapshot and preserves chat limits', async () => {
        const catalog = { selectedId: 'first.png', username: 'First', personas: [{ id: 'first.png', name: 'First' }], powerUser: { personas: { 'first.png': 'First' } } };
        for (const overrides of [{}, { sourcePersonas: false }, { sourcePersonas: true }]) {
            const response = overrides.sourcePersonas === true ? { ...catalog, powerUser: undefined } : catalog;
            const modules = installExtensionCompatibility({ __extensionChatLimit: 123 }, {
                unsupported: name => { throw Error(`Unsupported: ${name}`); }, request: async () => response, ...overrides,
            });
            await modules['/scripts/personas.js'].initialize();
            const power = modules['/scripts/power-user.js'].power_user;
            expect(power.chat_truncation).toBe(123);
            expect(() => power.personas).toThrow('not loaded or authorized');
            expect(() => power.persona_description).toThrow('not loaded or authorized');
            expect(() => Object.keys(power)).toThrow('not loaded or authorized');
            expect(() => Object.getOwnPropertyDescriptor(power, 'personas')).toThrow('not loaded or authorized');
            expect(() => { power.persona_description = 'change'; }).toThrow('write');
        }
    });
    test('extracts upstream provider reasoning with explicit arguments and respects the loaded thoughts switch', async () => {
        const module = compatibility(async () => ({ mainApi: 'openai', source: 'custom', showThoughts: false, textGenType: '' }))['/scripts/reasoning.js'];
        const data = { choices: [{ message: { reasoning: 'fallback', reasoning_content: 'preferred' } }] };
        expect(() => module.extractReasoningFromData(data)).toThrow('not loaded');
        for (const [source, expected] of [['deepseek', 'preferred'], ['xai', 'preferred'], ['custom', 'preferred'], ['openrouter', 'fallback'], ['openai', '']]) {
            expect(module.extractReasoningFromData(data, { mainApi: 'openai', chatCompletionSource: source, ignoreShowThoughts: true })).toBe(expected);
        }
        const explicit = source => ({ mainApi: 'openai', chatCompletionSource: source, ignoreShowThoughts: true });
        expect(module.extractReasoningFromData({ content: [{ type: 'thinking', thinking: 'first' }, { type: 'text', text: 'hidden' }, { type: 'thinking', thinking: 'second' }] }, explicit('claude'))).toBe('first\n\nsecond');
        expect(module.extractReasoningFromData({ responseContent: { parts: [{ thought: true, text: 'thought' }, { text: 'answer' }] } }, explicit('makersuite'))).toBe('thought');
        expect(module.extractReasoningFromData({ choices: [{ message: { content: [{ thinking: [{ text: '' }, { text: 'step' }] }] } }] }, explicit('mistralai'))).toBe('step');
        expect(module.extractReasoningFromData({ thinking: 'ollama thought' }, { mainApi: 'textgenerationwebui', textGenType: 'ollama' })).toBe('ollama thought');
        expect(module.extractReasoningFromData({}, explicit('custom'))).toBe('');
        await module.initialize();
        expect(module.extractReasoningFromData(data)).toBe('');
        expect(module.getMainApi()).toBe('openai');
        expect(Object.keys(module)).not.toContain('getMainApi');
        expect(module.extractReasoningFromData(data, { ignoreShowThoughts: true })).toBe('preferred');
        const enabled = compatibility(async () => ({ mainApi: 'openai', source: 'openrouter', showThoughts: true }))['/scripts/reasoning.js'];
        await enabled.initialize(); expect(enabled.extractReasoningFromData(data)).toBe('fallback');
    });
    test.each([true, false])('source reasoning parser respects auto_parse, strict template matching and trim_spaces=%s', async trimSpaces => {
        const settings = { mainApi: 'openai', source: 'custom', showThoughts: true, textGenType: '', trimSpaces,
            reasoning: { auto_parse: false, prefix: '[reason.*]', suffix: '[/reason+]' } };
        const modules = compatibility(async () => structuredClone(settings));
        const reasoning = modules['/scripts/reasoning.js'], power = modules['/scripts/power-user.js'].power_user;
        expect(() => reasoning.removeReasoningFromString('<think>hidden</think>answer')).toThrow('not loaded');
        await reasoning.initialize();
        const text = ' \n[reason.*] first\nsecond [/reason+] answer ';
        expect(reasoning.removeReasoningFromString(text)).toBe(text);
        expect(reasoning.parseReasoningFromString(text)).toEqual({ reasoning: trimSpaces ? 'first\nsecond' : ' first\nsecond ', content: trimSpaces ? 'answer' : ' answer ' });
        expect(power.reasoning).toEqual(settings.reasoning); expect(power.trim_spaces).toBe(trimSpaces);
        expect(() => { power.reasoning.auto_parse = true; }).toThrow();
        expect(() => { power.trim_spaces = !trimSpaces; }).toThrow('write');
        settings.reasoning.auto_parse = true; await reasoning.initialize();
        expect(reasoning.removeReasoningFromString(text)).toBe(trimSpaces ? 'answer' : ' answer ');
        expect(reasoning.removeReasoningFromString('<think>not selected</think>answer')).toBe('<think>not selected</think>answer');
        expect(reasoning.removeReasoningFromString('intro ' + text)).toBe('intro ' + text);
        expect(reasoning.removeReasoningFromString('[reason.*]unterminated')).toBe('[reason.*]unterminated');
        expect(reasoning.parseReasoningFromString('intro [reason.*]hidden[/reason+] answer', { strict: false })).toEqual({ reasoning: 'hidden', content: 'intro  answer' });
        expect(reasoning.parseReasoningFromString('<x>other</x> answer', {}, { prefix: '<x>', suffix: '</x>' })).toEqual({ reasoning: 'other', content: trimSpaces ? 'answer' : ' answer' });
        expect(reasoning.parseReasoningFromString('unchanged', {}, { prefix: '', suffix: 'end' })).toBeNull();
        expect(reasoning.parseReasoningFromString('[reason.*]one[/reason+][reason.*]two[/reason+]')).toEqual({ reasoning: 'one', content: '[reason.*]two[/reason+]' });
    });
    test('source reasoning signatures skip tool entries and retain first encrypted data independently of the thoughts switch', async () => {
        const module = compatibility(async () => ({ mainApi: 'openai', source: 'openrouter', showThoughts: false }))['/scripts/reasoning.js'];
        const data = { choices: [{ message: { reasoning_details: [
            { id: 'tool_call', type: 'reasoning.encrypted', data: 'tool secret' },
            { id: 'reasoning', type: 'reasoning.text', data: 'not encrypted' },
            { id: 'reasoning', type: 'reasoning.encrypted', data: '' },
            { type: 'reasoning.encrypted', data: 'first' }, { id: 'other', type: 'reasoning.encrypted', data: 'second' },
        ] } }] };
        expect(() => module.extractReasoningSignatureFromData(data)).toThrow('not loaded');
        const explicit = { mainApi: 'openai', chatCompletionSource: 'openrouter' };
        expect(module.extractReasoningSignatureFromData(data, explicit)).toBe('first');
        await module.initialize();
        expect(module.extractReasoningSignatureFromData(data)).toBe('first');
        expect(module.extractReasoningSignatureFromData(data, { mainApi: 'textgenerationwebui' })).toBeNull();
        expect(module.extractReasoningSignatureFromData(data, { chatCompletionSource: 'custom' })).toBeNull();
        for (const malformed of [null, {}, { choices: [] }, { choices: [{ message: { reasoning_details: {} } }] }]) {
            expect(module.extractReasoningSignatureFromData(malformed)).toBeNull();
        }
        const toolOnly = { choices: [{ message: { reasoning_details: data.choices[0].message.reasoning_details.slice(0, 3) } }] };
        expect(module.extractReasoningSignatureFromData(toolOnly)).toBeNull();
        for (const source of ['makersuite', 'vertexai']) {
            expect(module.extractReasoningSignatureFromData({ responseContent: { parts: [{ text: 'thought', thoughtSignature: 'direct signature' }] } }, { chatCompletionSource: source })).toBeNull();
        }
    });
    test.each([
        ['gpt-4.5-preview', true], ['gpt-4.5', true], ['o1', true], ['o1-mini', true], ['o3-mini', true],
        ['gemini-2.0-flash-thinking-exp-1219', true], ['gemini-2.0-pro-exp-02-05', true],
        ['gpt-4o', false], ['o4-mini', false], ['prefix-o1', false], ['O1', false], ['', false], [null, false],
    ])('source hidden reasoning checks selected-model prefixes without inference (%p)', async (model, expected) => {
        const getChatCompletionModel = jest.fn(() => model);
        const module = compatibility(async () => ({ mainApi: 'openai', source: 'custom' }), { getChatCompletionModel })['/scripts/reasoning.js'];
        expect(() => module.isHiddenReasoningModel()).toThrow('not loaded');
        expect(getChatCompletionModel).not.toHaveBeenCalled();
        await module.initialize(); expect(module.isHiddenReasoningModel()).toBe(expected);
    });
    test('source hidden reasoning reads the current model, denies an unbound snapshot, and bypasses model lookup outside OpenAI', async () => {
        let model = 'o1-mini';
        const settings = { mainApi: 'openai' };
        const module = compatibility(async () => ({ ...settings }), { getChatCompletionModel: () => model })['/scripts/reasoning.js'];
        await module.initialize(); expect(module.isHiddenReasoningModel()).toBe(true);
        model = 'gpt-4o'; expect(module.isHiddenReasoningModel()).toBe(false);
        const unbound = compatibility(async () => ({ ...settings }))['/scripts/reasoning.js'];
        await unbound.initialize(); expect(() => unbound.isHiddenReasoningModel()).toThrow('not bound');
        settings.mainApi = 'textgenerationwebui'; await unbound.initialize();
        expect(unbound.isHiddenReasoningModel()).toBe(false);
    });
    test.each([true, false])('source swipe reasoning parses configured delimiters but applies regex only to content with trim_spaces=%s', async trimSpaces => {
        const settings = { mainApi: 'openai', trimSpaces, reasoning: { auto_parse: true, prefix: '[reason.*]', suffix: '[/reason+]' } };
        const regex = jest.fn(text => text.replaceAll('step', 'masked'));
        const module = compatibility(async () => settings, { getReasoningRegexedString: regex })['/scripts/reasoning.js'];
        await module.initialize();
        const swipes = [' \n[reason.*] step [/reason+] step ', ' step ', '[reason.*]unterminated step', 'intro [reason.*]step[/reason+] step'];
        const infos = swipes.map(() => ({ opaque: { kept: true }, extra: { reasoning: 'stale', reasoning_signature: 'kept', token_count: 3 } }));
        const content = [trimSpaces ? 'step' : ' step ', ' step ', '[reason.*]unterminated step', 'intro [reason.*]step[/reason+] step'];
        expect(module.parseReasoningInSwipes(swipes, infos, 123)).toBeUndefined();
        expect(swipes).toEqual(content.map(text => text.replaceAll('step', 'masked')));
        expect(regex.mock.calls).toEqual(content.map(text => [text]));
        expect(infos).toEqual(content.map((_text, index) => ({ opaque: { kept: true }, extra: {
            reasoning: index ? '' : trimSpaces ? 'step' : ' step ', reasoning_duration: 123, reasoning_type: 'parsed', reasoning_signature: 'kept', token_count: 3,
        } })));
    });
    test('source swipe reasoning does not inspect invalid lists or execute regex with disabled parsing or delimiters', async () => {
        const settings = { mainApi: 'openai', trimSpaces: true, reasoning: { auto_parse: false, prefix: '<think>', suffix: '</think>' } };
        const regex = jest.fn(text => text);
        const module = compatibility(async () => structuredClone(settings), { getReasoningRegexedString: regex })['/scripts/reasoning.js'];
        const swipes = ['<think>thought</think>answer'], infos = [{ extra: { opaque: true } }];
        const original = structuredClone({ swipes, infos });
        expect(() => module.parseReasoningInSwipes(swipes, infos, null)).toThrow('not loaded');
        await module.initialize(); module.parseReasoningInSwipes(swipes, infos, null);
        settings.reasoning.auto_parse = true; await module.initialize();
        for (const [texts, metadata] of [[null, infos], [swipes, null], [swipes, []], [{ length: 1 }, infos], [[], []]]) module.parseReasoningInSwipes(texts, metadata, null);
        for (const key of ['prefix', 'suffix']) {
            const old = settings.reasoning[key]; settings.reasoning[key] = ''; await module.initialize();
            module.parseReasoningInSwipes(swipes, infos, null); settings.reasoning[key] = old;
        }
        expect({ swipes, infos }).toEqual(original); expect(regex).not.toHaveBeenCalled();
        await module.initialize(); module.parseReasoningInSwipes(swipes, infos, null);
        expect(infos[0].extra).toEqual({ opaque: true, reasoning: 'thought', reasoning_duration: null, reasoning_type: 'parsed' });
        const unbound = compatibility(async () => structuredClone(settings))['/scripts/reasoning.js']; await unbound.initialize();
        expect(() => unbound.parseReasoningInSwipes(['answer'], [{ extra: {} }], null)).toThrow('not bound');
    });
    test.each(['reasoning-get', 'get-reasoning'])('source /%s reads live message reasoning with parseInt indices and never edits it', name => {
        const chat = [{ extra: { reasoning: 'first thought' } }, { extra: { reasoning: 12 } }, { extra: { reasoning: 'last thought' } }];
        const modules = compatibility(undefined, { getContext: () => ({ chat }) });
        const callback = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands[name].callback;
        const before = structuredClone(chat);
        for (const [value, expected] of [['', 'last thought'], ['not-an-index', 'last thought'], ['0tail', 'first thought'], ['1.9', '12'], ['-1', ''], ['9000', '']]) {
            expect(callback({}, value)).toBe(expected);
        }
        expect(chat).toEqual(before);
        chat.push({ mes: 'no reasoning' }); expect(callback({}, '')).toBe('');
        chat.push({ extra: { reasoning: { opaque: true } } }); expect(callback({}, '')).toBe('[object Object]');
    });
    test.each(['reasoning-set', 'set-reasoning'])('source /%s uses Number indexing, sends only canonical managed fields and preserves frozen chat', async name => {
        const chat = Object.freeze([
            Object.freeze({ extra: Object.freeze({ reasoning: 'First', reasoning_type: 'model', reasoning_duration: 20 }) }),
            Object.freeze({ mes: 'No extra' }), Object.freeze({ extra: Object.freeze({ reasoning: 'Last' }) }),
        ]);
        const mutations = [], before = JSON.stringify(chat);
        const modules = compatibility(undefined, { getContext: () => ({ chat }), mutateReasoning: async input => { mutations.push(input); return input.value; } });
        const commands = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands;
        expect(commands['reasoning-set']).toBe(commands['set-reasoning']);
        expect(commands[name].namedArgumentList.map(argument => [argument.name, argument.typeList])).toEqual([['at', ['number']], ['collapse', ['bool']]]);
        expect(commands[name].namedArgumentList[1].enumList.map(String)).toEqual(['true', 'false']);
        for (const [at, expected] of [[undefined, 2], ['bad', 2], ['0tail', 2], ['', 0], [null, 0], ['1e0', 1], ['0x1', 1], [' 1 ', 1]]) {
            await expect(commands[name].callback({ at, collapse: 'true', _scope: 'not forwarded' }, '<script>literal()</script>')).resolves.toBe('<script>literal()</script>');
            expect(mutations.at(-1)).toEqual({ action: 'set', at: expected, value: '<script>literal()</script>' });
        }
        const admitted = mutations.length;
        for (const at of ['1.9', -1, Infinity, '9000']) await expect(commands[name].callback({ at }, 'missing')).resolves.toBe('');
        expect(mutations).toHaveLength(admitted);
        for (const [value, expected] of [[null, ''], [undefined, ''], [0, '0'], [false, 'false'], [{ opaque: true }, '[object Object]']]) {
            await expect(commands[name].callback({ at: 1 }, value)).resolves.toBe(expected);
            expect(mutations.at(-1)).toEqual({ action: 'set', at: 1, value: expected });
        }
        expect(JSON.stringify(chat)).toBe(before);
    });
    test.each(['reasoning-set', 'set-reasoning'])('source /%s has no unguarded write fallback when managed reasoning is unavailable', async name => {
        const requests = [], chat = Object.freeze([Object.freeze({ mes: 'Existing' })]);
        const modules = compatibility((...args) => { requests.push(args); }, { getContext: () => ({ chat }) });
        const callback = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands[name].callback;
        await expect(callback({ at: 0 }, 'write')).rejects.toThrow('managed reasoning mutation is not bound');
        await expect(callback({ at: 1 }, 'missing')).resolves.toBe('');
        const unbound = compatibility()['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands[name].callback;
        await expect(unbound({}, 'write')).rejects.toThrow('approved managed browser chat is not bound');
        expect(requests).toEqual([]);
    });
    test.each(['reasoning-parse', 'parse-reasoning'].flatMap(name => [true, false].map(trimSpaces => [name, trimSpaces])))('source /%s honors parsing, reasoning-only regex and trim_spaces=%s', async (name, trimSpaces) => {
        const { utils } = runtime();
        const unsupported = feature => { throw Error(`Unsupported: ${feature}`); };
        const regex = installExtensionRegex({}, { unsupported, regexFromString: utils.regexFromString, request: async () => ({ enabled: true,
            scripts: [{ findRegex: '/step/g', replaceString: 'masked', placement: [6], trimStrings: [], substituteRegex: 0 },
                { findRegex: '/masked/g', replaceString: 'wrong-placement', placement: [1], trimStrings: [], substituteRegex: 0 }],
            characterAllowed: [], presetAllowed: {}, apiId: 'openai', presetName: '', presetScripts: [],
        }) })['/scripts/extensions/regex/engine.js'];
        await regex.initialize();
        const warnings = [];
        const settings = { reasoning: { auto_parse: false, prefix: '[reason.*]', suffix: '[/reason+]' }, trimSpaces };
        const modules = installExtensionCompatibility({ toastr: { warning: (...args) => warnings.push(args) } }, { unsupported, utils,
            request: async () => structuredClone(settings), getReasoningRegexedString: value => regex.getRegexedString(value, regex.regex_placement.REASONING) });
        await modules['/scripts/reasoning.js'].initialize();
        const callback = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands[name].callback;
        const value = ' \n[reason.*] step [/reason+] answer ';
        const thought = trimSpaces ? 'step' : ' step ', content = trimSpaces ? 'answer' : ' answer ';
        expect(callback({ return: 'content' }, value)).toBe(content);
        expect(callback({ return: 'reasoning' }, value)).toBe(thought.replace('step', 'masked'));
        expect(callback({ return: 'reasoning', regex: 'false' }, value)).toBe(thought);
        expect(callback({ return: 'reasoning', regex: 'off' }, value)).toBe(thought);
        expect(callback({ return: 'content' }, value.replace('answer', 'step'))).toBe(trimSpaces ? 'step' : ' step ');
        expect(callback({ return: 'reasoning' }, 'intro ' + value)).toBe('');
        expect(callback({ return: 'reasoning', strict: 'false' }, 'intro ' + value)).toBe(thought.replace('step', 'masked'));
        expect(callback({ return: 'content', strict: 'false' }, 'intro ' + value)).toBe(trimSpaces ? 'intro  \n answer' : 'intro  \n answer ');
        expect(callback({ return: 'content' }, ' unchanged ')).toBe(' unchanged ');
        expect(callback({ return: 'reasoning' }, '[reason.*]unterminated')).toBe('');
        expect(callback({ return: 'content' }, '[reason.*]one[/reason+][reason.*]two[/reason+]')).toBe('[reason.*]two[/reason+]');
        for (const input of ['', null, undefined, 1, [], {}]) expect(callback({}, input)).toBe('');
        expect(warnings).toEqual([]);
        expect(callback({ return: 'invalid' }, value)).toBe(thought.replace('step', 'masked'));
        expect(callback({}, value)).toBe(thought.replace('step', 'masked'));
        expect(warnings).toEqual([
            ["Invalid return type 'invalid', defaulting to 'reasoning'.", 'Reasoning Parse'],
            ["Invalid return type 'undefined', defaulting to 'reasoning'.", 'Reasoning Parse'],
        ]);
    });
    test.each([{ prefix: '', suffix: 'end' }, { prefix: 'start', suffix: '' }])('source reasoning parse returns the unchanged input before other warnings when a delimiter is missing: %j', async reasoning => {
        const warnings = [];
        const modules = installExtensionCompatibility({ toastr: { warning: (...args) => warnings.push(args) } }, {
            unsupported: feature => { throw Error(feature); }, utils: runtime().utils, request: async () => ({ reasoning, trimSpaces: true }),
        });
        await modules['/scripts/reasoning.js'].initialize();
        const callback = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands['reasoning-parse'].callback;
        expect(callback({ return: 'invalid' }, ' start thought end answer ')).toBe(' start thought end answer ');
        expect(warnings).toEqual([['Both prefix and suffix must be set in the Reasoning Formatting settings.', 'Reasoning Parse']]);
    });
    test.each([true, false])('source formatter preserves whitespace and only expands template parts in order with trimSpaces=%s', async trimSpaces => {
        const expansions = [];
        const settings = { reasoning: { name: 'Custom', auto_parse: true, prefix: '{{prefix}}', suffix: '{{suffix}}', separator: '{{separator}}' }, trimSpaces };
        const modules = compatibility(async () => structuredClone(settings), { getContext: () => ({ substituteParams(value) {
            expansions.push(value);
            return { '{{prefix}}': '<think>', '{{suffix}}': '</think>', '{{separator}}': '\n\n', '{{empty}}': '' }[value] ?? value;
        } }) });
        const source = modules['/scripts/reasoning.js'];
        await source.initialize();
        expect(source.formatReasoning(' {{user}} thought ', ' {{char}} answer ')).toEqual({ formatted: '<think> {{user}} thought </think>\n\n {{char}} answer ', contentOnly: ' {{char}} answer ' });
        expect(expansions).toEqual(['{{prefix}}', '{{suffix}}', '{{separator}}']);
        expansions.length = 0;
        for (const [thought, template] of [['', null], ['thought', { prefix: '', suffix: 'end' }], ['thought', { prefix: 'start', suffix: '' }]]) {
            expect(source.formatReasoning(thought, ' literal ', template)).toEqual({ formatted: ' literal ', contentOnly: ' literal ' });
        }
        expect(expansions).toEqual([]);
        expect(source.formatReasoning('thought', '', { prefix: '[', suffix: ']' })).toEqual({ formatted: '[thought]', contentOnly: '' });
        expect(expansions).toEqual(['[', ']', '']);
        expect(source.formatReasoning('thought', '', { prefix: '[', suffix: ']', separator: '\n' }).formatted).toBe('[thought]\n');
        expect(source.formatReasoning('thought', 'answer', { prefix: '{{empty}}', suffix: ']', separator: '' }).formatted).toBe('thought]answer');
        const literal = compatibility()['/scripts/reasoning.js'];
        expect(literal.formatReasoning('thought', 'answer', { prefix: '[', suffix: ']', separator: '' })).toEqual({ formatted: '[thought]answer', contentOnly: 'answer' });
        expect(() => literal.formatReasoning('thought', 'answer', { prefix: '{{user}}', suffix: ']' })).toThrow('macro evaluation context is not bound');
    });
    test.each(['reasoning-format', 'format-reasoning'])('source /%s uses default formatting, string coercion and warning precedence without parsing or trimming', async name => {
        const warnings = [], requests = [];
        const settings = { reasoning: { name: 'Think XML', auto_parse: false, prefix: '<think>', suffix: '</think>', separator: '\n' }, trimSpaces: true };
        const script = installExtensionScript(globalThis, { utils: runtime().utils, unsupported: feature => { throw Error(feature); } });
        const modules = installExtensionCompatibility({ toastr: { warning: (...args) => warnings.push(args) } }, {
            unsupported: feature => { throw Error(feature); }, getContext: () => script,
            request: async (...args) => { requests.push(args); return structuredClone(settings); },
        });
        const source = modules['/scripts/reasoning.js'];
        await source.initialize();
        const callback = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands[name].callback;
        expect(callback({ reasoning: ' thought ' }, ' answer ')).toBe('<think> thought </think>\n answer ');
        expect(callback({ reasoning: 'thought' }, '')).toBe('<think>thought</think>\n');
        expect(callback({ reasoning: 0 }, false)).toBe('<think>0</think>\nfalse');
        expect(callback({ reasoning: false }, null)).toBe('<think>false</think>\n');
        expect(callback({ reasoning: ' ' }, undefined)).toBe('<think> </think>\n');
        expect(warnings).toEqual([]);
        for (const args of [{}, { reasoning: '' }, { reasoning: null }]) expect(callback(args, 'answer')).toBe('');
        expect(warnings).toEqual(Array(3).fill(['Reasoning argument is required.', 'Reasoning Format']));
        warnings.length = 0;
        for (const delimiter of ['prefix', 'suffix']) {
            settings.reasoning.prefix = '<think>'; settings.reasoning.suffix = '</think>';
            settings.reasoning[delimiter] = ''; await source.initialize();
            expect(callback({}, 'answer')).toBe('');
        }
        expect(warnings).toEqual(Array(2).fill(['Both prefix and suffix must be set in the Reasoning Formatting settings.', 'Reasoning Format']));
        settings.reasoning.prefix = '{{user}}'; settings.reasoning.suffix = '</think>'; await source.initialize();
        expect(() => callback({ reasoning: 'thought' }, 'answer')).toThrow('macro evaluation context is not bound');
        expect(requests).toEqual(Array(4).fill(['reasoning.settings', {}]));
    });
    test.each(['reasoning-template', 'reasoning-formatting', 'reasoning-preset'])('source /%s reads the selected template but rejects selection without a managed facade', async name => {
        const requests = [], settings = { reasoning: { name: 'Edited template', auto_parse: false, prefix: '<custom>', suffix: '</custom>', separator: '' } };
        const modules = compatibility(async (...args) => { requests.push(args); return structuredClone(settings); });
        await modules['/scripts/reasoning.js'].initialize();
        const callback = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands[name].callback;
        expect(callback({}, '')).toBe('Edited template');
        expect(callback({ quiet: 'true' }, undefined)).toBe('Edited template');
        for (const template of ['Think XML', 'Edited template', 'edited template', ' ', 'unknown']) {
            expect(() => callback({ quiet: 'true' }, template)).toThrow('managed reasoning mutation is not bound');
        }
        expect(modules['/scripts/power-user.js'].power_user.reasoning).toEqual(settings.reasoning);
        settings.reasoning.name = ''; await modules['/scripts/reasoning.js'].initialize();
        expect(callback({}, '')).toBe('');
        expect(requests).toEqual(Array(2).fill(['reasoning.settings', {}]));
    });
    test.each(['reasoning-template', 'reasoning-formatting', 'reasoning-preset'])('source /%s uses managed template selection and warns only for nonquiet misses', async name => {
        const requests = [], mutations = [], warnings = [];
        const settings = { reasoning: { name: 'Approved template', prefix: '<approved>', suffix: '</approved>' }, templates: ['Z', '{{incvar::notRun}}', 'Z'] };
        const modules = installExtensionCompatibility({ toastr: { warning: (...args) => warnings.push(args), success: () => { throw Error('Cannot render changed settings under old approval'); } } }, {
            unsupported: feature => { throw Error(`Unsupported: ${feature}`); }, utils: runtime().utils,
            request: async (...args) => { requests.push(args); return structuredClone(settings); },
            mutateReasoning: async input => { mutations.push(input); if (input.name === 'failing') throw Error('Storage failed'); return input.name === 'match' ? 'Canonical' : ''; },
        });
        await modules['/scripts/reasoning.js'].initialize();
        const command = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands[name];
        expect(command.callback({}, '')).toBe('Approved template'); expect(command.callback(undefined, undefined)).toBe('Approved template');
        expect(mutations).toEqual([]);
        for (const quiet of [undefined, 'false', 'off']) {
            await expect(command.callback({ quiet }, 'missing')).resolves.toBe('');
            expect(warnings.at(-1)).toEqual(['Reasoning template "missing" not found']);
        }
        expect(warnings).toHaveLength(3);
        for (const quiet of ['true', 'on', '1']) await expect(command.callback({ quiet }, 'missing')).resolves.toBe('');
        expect(warnings).toHaveLength(3);
        await expect(command.callback({}, 'match')).resolves.toBe('Canonical');
        expect(mutations.at(-1)).toEqual({ action: 'template', name: 'match' });
        expect(command.callback({}, '')).toBe('Approved template');
        expect(modules['/scripts/power-user.js'].power_user.reasoning).toEqual(settings.reasoning);
        await expect(command.callback({}, 'failing')).rejects.toThrow('Storage failed');
        expect(warnings).toHaveLength(3);
        const enums = command.unnamedArgumentList[0].enumProvider();
        expect(enums.map(({ value, description, type, typeIcon }) => ({ value, description, type, typeIcon }))).toEqual(settings.templates.map(value => ({ value, description: null, type: 'enum', typeIcon: '⚙️' })));
        enums[0].value = 'Consumer edit'; settings.templates[0] = 'Native edit';
        expect(command.unnamedArgumentList[0].enumProvider().map(value => value.value)).toEqual(['Z', '{{incvar::notRun}}', 'Z']);
        expect(requests).toEqual([['reasoning.settings', {}]]);
        expect(mutations.every(input => Object.keys(input).join(',') === 'action,name')).toBe(true);
    });
    test('managed member commands register every approved alias and delegate exact action/member values', async () => {
        const mutations = [];
        const modules = compatibility(undefined, { mutateGroupMember: async (action, member) => {
            mutations.push({ action, member });
            return `${action}:${member}`;
        } });
        const commands = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands;
        const registrations = [
            [['member-enable', 'enable', 'enablemember', 'memberenable'], 'enable'],
            [['member-disable', 'disable', 'disablemember', 'memberdisable'], 'disable'],
            [['member-up', 'upmember', 'memberup'], 'up'],
            [['member-down', 'downmember', 'memberdown'], 'down'],
            [['member-add', 'addmember', 'memberadd'], 'add'],
            [['member-remove', 'removemember', 'memberremove'], 'remove'],
        ];
        for (const [names, action] of registrations) {
            const command = commands[names[0]];
            expect(command.returns).toBe('string');
            expect(command.aliases).toEqual(names.slice(1));
            expect(command.unnamedArgumentList).toHaveLength(1);
            expect(command.unnamedArgumentList[0].typeList).toEqual(action === 'add' ? ['string'] : ['number', 'string']);
            expect(command.unnamedArgumentList[0].isRequired).toBe(true);
            for (const name of names) {
                expect(commands[name]).toBe(command);
                await expect(commands[name].callback({}, 'Bri')).resolves.toBe(`${action}:Bri`);
            }
        }
        expect(mutations).toEqual(registrations.flatMap(([names, action]) => names.map(() => ({ action, member: 'Bri' }))));
    });

    test.each([undefined, { groupId: 'selected-group', groups: [{ id: 'selected-group', members: ['Bri'] }] }])('managed member command cannot publish through native state or without data approval (%p)', context => {
        const requests = [];
        const modules = compatibility((...args) => { requests.push(args); }, { getContext: () => context });
        const commands = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands;
        for (const name of ['member-enable', 'enable', 'enablemember', 'memberenable', 'member-disable', 'disable', 'disablemember', 'memberdisable', 'member-up', 'upmember', 'memberup', 'member-down', 'downmember', 'memberdown', 'member-add', 'addmember', 'memberadd', 'member-remove', 'removemember', 'memberremove']) {
            expect(() => commands[name].callback({}, 'Bri')).toThrow('managed group mutation is not bound');
        }
        expect(requests).toEqual([]);
    });
    test('source member add/remove argument enums retain their source catalog and group-context metadata', () => {
        let selected;
        const modules = compatibility(undefined, { getContext: () => selected });
        const commands = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands;
        const add = commands['member-add'].unnamedArgumentList[0], remove = commands['member-remove'].unnamedArgumentList[0];
        expect(add.description).toBe('Character name - or unique character identifier (avatar key)');
        expect(remove.description).toBe('member index (starts with 0) or name');
        expect(add.enumProvider()).toEqual([]);
        selected = { groupId: 'approved', characters: [{ name: 'Aria', avatar: 'Aria.png' }], name2: '' };
        expect(add.enumProvider().map(({ value, type, typeIcon }) => ({ value, type, typeIcon }))).toEqual([{ value: 'Aria', type: 'name', typeIcon: '👤' }]);
        expect(() => remove.enumProvider()).toThrow('commonEnumProviders.groupMembers');
        selected = undefined;
        expect(add.enumProvider()).toEqual([]);
    });
    test.each(['member-add', 'addmember', 'memberadd'])('source /%s keeps a duplicate-add empty result usable without local events', async name => {
        const mutations = [], events = [];
        const modules = compatibility(undefined, {
            mutateGroupMember: async (...args) => { mutations.push(args); return ''; },
            eventSource: { emit: (...args) => events.push(args) },
        });
        const command = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands[name];
        await expect(command.callback({}, 'Aria')).resolves.toBe('');
        await expect(command.callback({}, 'Aria')).resolves.toBe('');
        expect(mutations).toEqual([['add', 'Aria'], ['add', 'Aria']]);
        expect(events).toEqual([]);
    });
    test.each([
        ['member-add', 'add', 'Canonical'], ['addmember', 'add', 'Canonical'], ['memberadd', 'add', 'Canonical'],
        ['member-remove', 'remove', ''], ['removemember', 'remove', ''], ['memberremove', 'remove', ''],
    ])('source /%s preserves the actual mutation return without inventing events or changing approved state', async (name, action, result) => {
        const selected = { groupId: 'approved', groups: [{ id: 'approved', members: ['Aria.png'], disabled_members: ['Aria.png'] }] };
        const before = structuredClone(selected), mutations = [], events = [];
        const modules = compatibility(undefined, { getContext: () => selected,
            eventSource: { emit: (...args) => { events.push(args); } },
            mutateGroupMember: async (...args) => { mutations.push(args); return result; },
        });
        const command = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands[name];
        await expect(command.callback({}, 'Literal avatar.png')).resolves.toBe(result);
        expect(mutations).toEqual([[action, 'Literal avatar.png']]);
        expect(events).toEqual([]);
        expect(selected).toEqual(before);
    });
    test.each(['member-add', 'addmember', 'memberadd', 'member-remove', 'removemember', 'memberremove'])('source /%s propagates mutation failure without fallback dispatch', async name => {
        const requests = [], mutations = [];
        const modules = compatibility((...args) => { requests.push(args); }, {
            mutateGroupMember: async (...args) => { mutations.push(args); throw Error('Publication requires fresh review'); },
        });
        await expect(modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands[name].callback({}, 'Aria')).rejects.toThrow('fresh review');
        expect(mutations).toHaveLength(1);
        expect(requests).toEqual([]);
    });
    test('source /tokens uses the approved offline bridge and returns its count as a pipeline string', async () => {
        const requests = [], modules = compatibility(async (...args) => { requests.push(args); return 8; }, { browserDataEnabled: true });
        const command = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.tokens;
        await expect(command.callback({}, 'Hello world')).resolves.toBe('8');
        await expect(command.callback({}, '')).resolves.toBe('0');
        expect(requests).toEqual([['tokens.count', { text: 'Hello world' }]]);
    });
    test('source /tokens rejects closure/list inputs and unapproved data without resource admission', async () => {
        class Closure {}
        const requests = [], modules = compatibility((...args) => { requests.push(args); }, { browserDataEnabled: true, isSlashClosure: value => value instanceof Closure });
        const command = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.tokens;
        for (const text of [[], new Closure()]) await expect(command.callback({}, text)).rejects.toThrow('cannot be a closure');
        const unapproved = compatibility((...args) => { requests.push(args); });
        await expect(unapproved['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.tokens.callback({}, 'Hello')).rejects.toThrow('approved browser data access');
        await expect(command.callback({ _abortController: { signal: { aborted: true } } }, 'Hello')).rejects.toThrow('cancelled');
        expect(requests).toEqual([]);
    });
    test.each(['tokens', 'trimtokens'].flatMap(command => ['cancel', 'data', 'failure'].map(mode => [command, mode])))('source /%s preserves %s after awaiting the offline bridge without estimate fallback', async (command, mode) => {
        let finish; const pending = new Promise(resolve => { finish = resolve; });
        let approved = true;
        const modules = installExtensionCompatibility(globalThis, {
            unsupported: name => { throw Error(`Unsupported: ${name}`); }, extensionName: 'demo', thirdParty: true, ...personaHost,
            get browserDataEnabled() { return approved; },
            readVariables: () => ({}),
            request: async () => { await pending; if (mode === 'failure') throw Error('Tokenizer failed'); return command === 'tokens' ? 8 : ' world'; },
        });
        const controller = { signal: { aborted: false } };
        const result = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands[command].callback({ limit: '1', _abortController: controller }, 'Hello world');
        if (mode === 'cancel') controller.signal.aborted = true;
        if (mode === 'data') approved = false;
        finish();
        await expect(result).rejects.toThrow(mode === 'failure' ? 'Tokenizer failed' : mode === 'data' ? 'approved browser data access' : 'cancelled');
    });
    test('source /trimtokens forwards approved limits/directions and serializes Infinity without losing it to JSON', async () => {
        const requests = [], modules = compatibility(async (...args) => { requests.push(args); return 'trimmed'; }, { browserDataEnabled: true, readVariables: () => ({}) });
        const command = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.trimtokens;
        for (const args of [{ limit: '1' }, { limit: '0.5', direction: 'start' }, { limit: 'Infinity', direction: 'end' }]) {
            await expect(command.callback(args, 'Hello world')).resolves.toBe('trimmed');
        }
        expect(requests).toEqual([
            ['tokens.trim', { text: 'Hello world', limit: 1, direction: 'end' }],
            ['tokens.trim', { text: 'Hello world', limit: 0.5, direction: 'start' }],
            ['tokens.trim', { text: 'Hello world', limit: 'Infinity', direction: 'end' }],
        ]);
        expect(JSON.parse(JSON.stringify(requests.at(-1)[1])).limit).toBe('Infinity');
    });
    test('source /trimtokens resolves chat, global and literal limits without closure-scope substitution', async () => {
        let local = { cap: '0' }; const global = { cap: '0x1' }, requests = [];
        const modules = compatibility(async (...args) => { requests.push(args); return ' world'; }, {
            browserDataEnabled: true, readVariables: scope => scope === 'chat' ? local : global,
        });
        const command = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.trimtokens;
        const args = { limit: 'cap' }; Object.defineProperty(args, '_scope', { get() { throw Error('Do not adopt closure scope'); } });
        await expect(command.callback(args, 'Hello world')).resolves.toBe('');
        local = {};
        await expect(command.callback(args, 'Hello world')).resolves.toBe(' world');
        await expect(command.callback({ limit: '2' }, 'Hello world')).resolves.toBe(' world');
        expect(requests.map(([, input]) => input.limit)).toEqual([1, 2]);
    });
    test('source /trimtokens handles empty, NaN and nonpositive limits locally without bridge admission', async () => {
        const requests = [], modules = compatibility((...args) => { requests.push(args); }, { browserDataEnabled: true, readVariables: () => ({}) });
        const command = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.trimtokens;
        for (const [args, text, expected] of [[{ limit: '1' }, '', ''], [{ limit: 'NaN' }, 'Hello', 'Hello'], [{}, 'Hello', 'Hello'], [{ limit: '0' }, 'Hello', ''], [{ limit: '-1' }, 'Hello', ''], [{ limit: '-Infinity' }, 'Hello', '']]) {
            await expect(command.callback(args, text)).resolves.toBe(expected);
        }
        expect(requests).toEqual([]);
    });
    test('source /trimtokens rejects closure/list inputs, unapproved data and cancellation before admission', async () => {
        class Closure {}
        const requests = [], modules = compatibility((...args) => { requests.push(args); }, { browserDataEnabled: true, isSlashClosure: value => value instanceof Closure });
        const command = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.trimtokens;
        for (const text of [[], new Closure()]) await expect(command.callback({ limit: '1' }, text)).rejects.toThrow(/closure|text/);
        const unapproved = compatibility((...args) => { requests.push(args); });
        await expect(unapproved['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.trimtokens.callback({ limit: '1' }, 'Hello')).rejects.toThrow('approved browser data access');
        await expect(command.callback({ limit: '1', _abortController: { signal: { aborted: true } } }, 'Hello')).rejects.toThrow('cancelled');
        expect(requests).toEqual([]);
    });
    test('estimates tokens from UTF-8 byte length with matching sync/async counts and optional padding', async () => {
        const { guesstimate, getTokenCount, getTokenCountAsync, CHARACTERS_PER_TOKEN_RATIO, BYTES_PER_TOKEN } = compatibility()['/scripts/tokenizers.js'];
        expect(CHARACTERS_PER_TOKEN_RATIO).toBe(3.35); expect(BYTES_PER_TOKEN).toBe(CHARACTERS_PER_TOKEN_RATIO);
        for (const [text, expected] of [
            ['', 0], ['a', 1], ['abc', 1], ['abcd', 2], ['abcdef', 2], ['abcdefg', 3], ['abcdefghij', 3], ['abcdefghijk', 4],
            ['你好世界', 4], ['😀😀', 3], ['éa', 1], ['éé', 2], ['a你好é😀', 4],
            ['\u007f'.repeat(4), 2], ['\u0080\u07ff', 2], ['\u0800\uffff', 2], ['\ud800\udc00', 2], ['\udbff\udfff', 2],
            ['\ud800', 1], ['\udc00', 1], ['\ud800a', 2], ['a\udc00', 2], ['\ud800\ud800', 2], ['\udc00\ud800', 2], ['\ud800😀\udc00', 3],
            [' '.repeat(67), 20], [' '.repeat(68), 21], [null, 0], [undefined, 0], [42, 0],
        ]) {
            expect(guesstimate(text)).toBe(expected);
            expect(getTokenCount(text)).toBe(expected);
            await expect(getTokenCountAsync(text)).resolves.toBe(expected);
        }
        expect(getTokenCount('abcd', 5)).toBe(7);
        await expect(getTokenCountAsync('你好世界', 5)).resolves.toBe(9);
        expect(getTokenCount('', 5)).toBe(0);
        await expect(getTokenCountAsync(null, 5)).resolves.toBe(0);
        for (const padding of [NaN, Infinity, '5', null]) {
            expect(() => getTokenCount('text', padding)).toThrow('finite number');
            await expect(getTokenCountAsync('text', padding)).rejects.toThrow('finite number');
        }
    });
    test('approved async token counts queue a complete parallel Prompt Viewer beyond the host pending limit', async () => {
        let active = 0, maximum = 0;
        const requested = [];
        const { getTokenCountAsync } = compatibility(async (operation, args) => {
            expect(operation).toBe('tokens.count');
            requested.push(args.text);
            maximum = Math.max(maximum, ++active);
            try {
                await new Promise(resolve => setTimeout(resolve, 0));
                if (args.text === '17') throw Error('Count failed');
                return Number(args.text) + 6;
            } finally { active--; }
        }, { browserDataEnabled: true })['/scripts/tokenizers.js'];
        const results = await Promise.allSettled(Array.from({ length: 40 }, (_, index) => getTokenCountAsync(String(index))));
        expect(maximum).toBe(4);
        expect(requested).toEqual(Array.from({ length: 40 }, (_, index) => String(index)));
        results.forEach((result, index) => {
            if (index === 17) expect(result).toMatchObject({ status: 'rejected', reason: new Error('Count failed') });
            else expect(result).toEqual({ status: 'fulfilled', value: index + 6 });
        });
        await expect(getTokenCountAsync('40')).resolves.toBe(46);
    });
    test('approved async token counts drain queued synchronous bridge failures without recursion or retries', async () => {
        let release, unavailable = false;
        const ready = new Promise(resolve => { release = resolve; });
        const request = jest.fn(() => {
            if (unavailable) throw Error('Owner stopped');
            return ready;
        });
        const { getTokenCountAsync } = compatibility(request, { browserDataEnabled: true })['/scripts/tokenizers.js'];
        const counts = Array.from({ length: 4096 }, () => getTokenCountAsync('x'));
        await Promise.resolve();
        unavailable = true;
        release(7);
        const results = await Promise.allSettled(counts);
        expect(results.slice(0, 4)).toEqual(Array(4).fill({ status: 'fulfilled', value: 7 }));
        for (const result of results.slice(4)) expect(result).toMatchObject({ status: 'rejected', reason: new Error('Owner stopped') });
        expect(request).toHaveBeenCalledTimes(4096);
    });
    test('approved async token counts bound queued input count and release capacity after draining', async () => {
        let release;
        const ready = new Promise(resolve => { release = resolve; });
        const { getTokenCountAsync } = compatibility(async () => { await ready; return 7; }, { browserDataEnabled: true })['/scripts/tokenizers.js'];
        const accepted = Array.from({ length: 4096 }, () => getTokenCountAsync('x'));
        await expect(getTokenCountAsync('x')).rejects.toThrow('4096 inputs or 64 MiB');
        release();
        expect(await Promise.all(accepted)).toEqual(Array(4096).fill(7));
        await expect(getTokenCountAsync('x')).resolves.toBe(7);
    });
    test('approved async token counts bound aggregate UTF-8 bytes including active requests', async () => {
        let release;
        const ready = new Promise(resolve => { release = resolve; });
        const { getTokenCountAsync } = compatibility(async () => { await ready; return 7; }, { browserDataEnabled: true })['/scripts/tokenizers.js'];
        const text = 'x'.repeat(1_048_576);
        const accepted = Array.from({ length: 64 }, () => getTokenCountAsync(text));
        await expect(getTokenCountAsync('x')).rejects.toThrow('4096 inputs or 64 MiB');
        release();
        expect(await Promise.all(accepted)).toEqual(Array(64).fill(7));
        await expect(getTokenCountAsync(text)).resolves.toBe(7);
    });
    test('approved async token counts forward text and only supplied padding while sync counts remain estimates', async () => {
        const request = jest.fn(async () => 123);
        const { getTokenCountAsync, getTokenCount, guesstimate } = compatibility(request, { browserDataEnabled: true })['/scripts/tokenizers.js'];
        await expect(getTokenCountAsync('你好😀')).resolves.toBe(123);
        await expect(getTokenCountAsync('text', undefined)).resolves.toBe(123);
        for (const padding of [0, 64, -2, 1.5]) await expect(getTokenCountAsync('text', padding)).resolves.toBe(123);
        expect(request.mock.calls).toEqual([
            ['tokens.count', { text: '你好😀' }], ['tokens.count', { text: 'text' }],
            ...[0, 64, -2, 1.5].map(padding => ['tokens.count', { text: 'text', padding }]),
        ]);
        expect(getTokenCount('text', 5)).toBe(7); expect(guesstimate('text')).toBe(2);
        expect(request).toHaveBeenCalledTimes(6);
    });
    test('approved async token counts return zero for empty or nonstring input without validating padding or requesting', async () => {
        const request = jest.fn();
        const { getTokenCountAsync } = compatibility(request, { browserDataEnabled: true })['/scripts/tokenizers.js'];
        for (const text of ['', null, undefined, 42, {}, ['text']]) await expect(getTokenCountAsync(text, NaN)).resolves.toBe(0);
        expect(request).not.toHaveBeenCalled();
    });
    test('approved async token counts reject invalid padding before requesting', async () => {
        const request = jest.fn();
        const { getTokenCountAsync } = compatibility(request, { browserDataEnabled: true })['/scripts/tokenizers.js'];
        for (const padding of [NaN, Infinity, -Infinity, '5', null]) await expect(getTokenCountAsync('text', padding)).rejects.toThrow('finite number');
        expect(request).not.toHaveBeenCalled();
    });
    test.each([NaN, Infinity, -Infinity, '123', null, undefined, { count: 123 }])('approved async token counts reject malformed result %p without estimating', async result => {
        const { getTokenCountAsync } = compatibility(async () => result, { browserDataEnabled: true })['/scripts/tokenizers.js'];
        await expect(getTokenCountAsync('text')).rejects.toThrow('Token count response must be a finite number');
    });
    test('approved async token counts enforce the UTF-8 byte bound including multibyte and lone surrogate input', async () => {
        const request = jest.fn(async () => 77);
        const { getTokenCountAsync } = compatibility(request, { browserDataEnabled: true })['/scripts/tokenizers.js'];
        const limit = 1_048_576;
        for (const text of ['a'.repeat(limit), 'é'.repeat(limit / 2), '😀'.repeat(limit / 4), '\ud800'.repeat(Math.floor(limit / 3)) + 'a']) {
            await expect(getTokenCountAsync(text)).resolves.toBe(77);
        }
        expect(request).toHaveBeenCalledTimes(4);
        request.mockClear();
        for (const text of ['a'.repeat(limit + 1), 'é'.repeat(limit / 2) + 'a', '😀'.repeat(limit / 4) + 'a', '\ud800'.repeat(Math.ceil(limit / 3))]) {
            await expect(getTokenCountAsync(text)).rejects.toThrow('1 MiB of UTF-8');
        }
        expect(request).not.toHaveBeenCalled();
    });
    test.each([undefined, false, 'true', 1])('async token counts retain UTF-8 estimates without strict data approval (%p)', async browserDataEnabled => {
        const request = jest.fn();
        const { getTokenCountAsync, getTokenCount } = compatibility(request, { browserDataEnabled })['/scripts/tokenizers.js'];
        await expect(getTokenCountAsync('你好世界', 5)).resolves.toBe(9);
        const text = 'é'.repeat(524_289);
        await expect(getTokenCountAsync(text)).resolves.toBe(getTokenCount(text));
        expect(request).not.toHaveBeenCalled();
    });
    test('Prompt collections enforce class identity, preserve defaults and record positional overrides', () => {
        const { Prompt, PromptCollection, INJECTION_POSITION } = compatibility()['/scripts/PromptManager.js'];
        const p = new Prompt({ identifier: 'main', role: 'system', content: 'Hello' });
        expect(p.injection_order).toBe(100); expect(p.injection_trigger).toEqual([]); expect(p.extension).toBe(false);
        const collection = new PromptCollection(p);
        expect(collection.get('main')).toBe(p); expect(collection.index('missing')).toBe(-1); expect(collection.has('main')).toBe(true);
        const replacement = new Prompt({ identifier: 'replacement', injection_order: 0, extension: true });
        collection.override(replacement, 0);
        expect(collection.collection).toEqual([replacement]); expect(collection.overriddenPrompts).toEqual(['replacement']);
        expect(() => collection.add({ identifier: 'fake' })).toThrow('Only Prompt instances');
        expect(INJECTION_POSITION).toEqual({ RELATIVE: 0, ABSOLUTE: 1 });
    });
    test('normalizes slash argument properties, enum identities and upstream boolean suggestions', () => {
        const modules = compatibility();
        const { SlashCommandArgument, SlashCommandNamedArgument, ARGUMENT_TYPE } = modules['/scripts/slash-commands/SlashCommandArgument.js'];
        const { SlashCommandEnumValue } = modules['/scripts/slash-commands/SlashCommandEnumValue.js'];
        const { commonEnumProviders, enumIcons, commonEnumMatchProviders } = modules['/scripts/slash-commands/SlashCommandCommonEnumsProvider.js'];
        const boolean = SlashCommandArgument.fromProps({ description: 'Enabled', typeList: ARGUMENT_TYPE.BOOLEAN });
        expect(boolean.typeList).toEqual(['bool']); expect(boolean.enumList.map(String)).toEqual(['true', 'false']);
        expect(boolean.defaultValue).toBeNull(); expect(boolean.isRequired).toBe(false);
        const choice = new SlashCommandEnumValue('one', 'First');
        const named = SlashCommandNamedArgument.fromProps({ name: 'mode', aliasList: 'm', enumList: [choice, 'two'], defaultValue: false });
        expect(named).toBeInstanceOf(SlashCommandArgument); expect(named.enumList[0]).toBe(choice); expect(named.enumList.map(String)).toEqual(['one', 'two']);
        expect(named.aliasList).toEqual(['m']); expect(named.defaultValue).toBe(false); expect(named.typeList).toEqual(['string']);
        expect(commonEnumProviders.boolean('onOffToggle')().map(String)).toEqual(['on', 'off', 'toggle']);
        expect(() => commonEnumProviders.boolean('unknown')()).toThrow('Invalid boolean');
        expect(enumIcons.getWiStatusIcon({ constant: true, disable: true })).toBe(enumIcons.constant);
        expect(commonEnumMatchProviders.folderEnum('Folder', 'folder/child')).toBe(true);
        expect(() => commonEnumProviders.characters()()).toThrow('Unsupported');
    });
    test('registers slash aliases per frame and rejects reserved names without claiming execution support', async () => {
        const modules = compatibility();
        const { SlashCommand } = modules['/scripts/slash-commands/SlashCommand.js'];
        const { SlashCommandParser } = modules['/scripts/slash-commands/SlashCommandParser.js'];
        const cmd = SlashCommand.fromProps({ name: 'demo', aliases: ['d'], callback: () => 'result' });
        SlashCommandParser.addCommandObject(cmd);
        expect(new SlashCommandParser().commands.d).toBe(cmd); expect(SlashCommandParser.commands.demo).toBe(cmd);
        expect(cmd.isThirdParty).toBe(true); expect(cmd.source).toBe('demo');
        const { registerSlashCommand } = modules['/scripts/slash-commands.js'];
        const callback = (args, value) => `${args.prefix}:${value}`;
        registerSlashCommand('legacy-demo', callback, ['legacy-alias'], '<p>Legacy registration</p>');
        const legacy = SlashCommandParser.commands['legacy-demo'];
        expect(SlashCommandParser.commands['legacy-alias']).toBe(legacy);
        expect(legacy.callback).toBe(callback); expect(legacy.helpString).toBe('<p>Legacy registration</p>');
        expect(legacy.isThirdParty).toBe(true); expect(legacy.source).toBe('demo');
        expect(() => registerSlashCommand('/bad', callback)).toThrow('Illegal Name');
        expect(() => registerSlashCommand('legacy-valid', callback, ['breakpoint-bad'])).toThrow('Illegal Name');
        expect(SlashCommandParser.commands['legacy-valid']).toBeUndefined();
        expect(compatibility()['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands['legacy-alias']).toBeUndefined();
        expect(() => SlashCommandParser.addCommandObject(SlashCommand.fromProps({ name: '#bad' }))).toThrow('Illegal Name');
        expect(() => SlashCommandParser.addCommandObject(SlashCommand.fromProps({ name: 'valid', aliases: ['parser-flag-bad'] }))).toThrow('Illegal Name');
        expect(compatibility()['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.demo).toBeUndefined();
        for (const input of ['/demo', '/popup Popup text']) {
            expect(() => new SlashCommandParser().parse(input)).toThrow('STscript execution');
            expect(() => modules['/scripts/slash-commands.js'].executeSlashCommandsWithOptions(input)).toThrow('STscript execution');
            await expect(modules['/scripts/slash-commands.js'].executeSlashCommands(input)).rejects.toThrow('STscript execution');
        }
    });
    test('decodes byte-split SSE, multiline payloads, persistent IDs and terminal data without inventing EOF events', async () => {
        const Stream = compatibility()['/scripts/sse-stream.js'].default;
        const source = ': comment\r\nid: first\r\nevent: delta\r\ndata: 你\r\ndata: 好\r\n\r\nid: ignored\0id\ndata: next\n\ndata: [DONE]\n\ndata: unfinished';
        const bytes = new TextEncoder().encode(source);
        const stream = new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(new Uint8Array([byte])); controller.close(); } });
        const reader = stream.pipeThrough(new Stream()).getReader(); const events = [];
        for (;;) { const item = await reader.read(); if (item.done) break; events.push({ type: item.value.type, data: item.value.data, id: item.value.lastEventId }); }
        expect(events).toEqual([{ type: 'delta', data: '你\n好', id: 'first' }, { type: 'message', data: 'next', id: 'first' }, { type: 'message', data: '[DONE]', id: 'first' }]);
    });
    test('loads native World Info through a named parent request and parses delimited regex with upstream validation', async () => {
        const calls = [];
        const wi = compatibility(async (...args) => { calls.push(args); return { entries: {} }; })['/scripts/world-info.js'];
        expect(await wi.loadWorldInfo('Forest')).toEqual({ entries: {} }); expect(await wi.loadWorldInfo('')).toBeUndefined();
        expect(calls).toEqual([['worldInfo.load', { name: 'Forest' }]]);
        expect(wi.parseRegexFromString('/a\\/b/i').test('A/b')).toBe(true);
        for (const regex of ['plain', '/a/b/', '/[/', '/a/gg', '//']) expect(wi.parseRegexFromString(regex)).toBeNull();
    });
});

describe('browser Persona query returns', () => {
    const fixture = async () => {
        const warning = jest.fn(), info = jest.fn(), sendSystemMessage = jest.fn(async () => '');
        const names = { 'a.png': 'Écho', 'b.png': 'ECHO', 'owner.png': 'Owner' };
        const settings = { personas: names, default_persona: 'b.png', persona_descriptions: { 'b.png': { description: '<b>Read</b>', opaque: 'hidden', connections: [{ type: 'group', id: 'team' }] } } };
        const modules = installExtensionCompatibility({ toastr: { warning }, console: { info }, AbortController }, {
            sourcePersonas: true, sendSystemMessage, utils: { escapeHtml: text => text.replaceAll('<', '&lt;') },
            request: async () => ({ selectedId: 'owner.png', username: 'Alias', powerUser: settings, personas: Object.entries(names).map(([id, name]) => ({ id, name })) }),
        });
        await modules['/scripts/personas.js'].initialize();
        const commands = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands;
        return { query: commands['persona-get'].callback, alias: commands['persona-data'].callback, info, warning, sendSystemMessage };
    };
    test('prefers registered identity, warns on ambiguous names and excludes nonpublic fields', async () => {
        const { query, alias, info, warning } = await fixture();
        expect(await query({ field: 'name' })).toBe('Owner');
        expect(await alias({ persona: 'echo', field: 'avatar' })).toBe('a.png');
        expect(warning).toHaveBeenCalledTimes(1);
        const args = { persona: 'b.png' };
        expect(await query({ ...args, field: 'default' })).toBe('true');
        expect(await query({ ...args, field: 'connections' })).toBe('[{"type":"group","id":"team"}]');
        expect(await query({ ...args, field: 'name', return: 'object' })).toBe('"ECHO"');
        expect(await query({ ...args, return: 'console' })).toBe('');
        const descriptor = JSON.parse(await query(args));
        expect(info).toHaveBeenCalledWith(descriptor); expect(descriptor).not.toHaveProperty('opaque');
        for (const field of ['opaque', 'constructor']) expect(await query({ ...args, field })).toBe('');
    });
    test('does not publish missing, invalid or cancelled results', async () => {
        const { query, sendSystemMessage } = await fixture();
        const args = { persona: 'b.png', field: 'description', return: 'chat-text' };
        expect(await query({ ...args, persona: 'unknown' })).toBe('');
        await expect(query({ ...args, return: 'CHAT-TEXT' })).rejects.toThrow('Unknown return type');
        const controller = new AbortController(); controller.abort();
        await expect(query({ ...args, _abortController: controller })).rejects.toThrow('cancelled');
        expect(sendSystemMessage).not.toHaveBeenCalled();
        await query(args);
        expect(sendSystemMessage).toHaveBeenCalledWith('&lt;b>Read&lt;/b>', expect.any(AbortSignal));
    });
});

describe('browser source variable-list data returns', () => {
    function listCommands(local, global, context = { getCurrentChatId: () => 'conversation' }) {
        return compatibility(undefined, { readVariables: scope => scope === 'chat' ? local : global, getContext: () => context })['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands;
    }
    test.each(['all', 'local', 'global', 'unknown'])('keeps both source-ordered scopes in object output for scope=%s', async scope => {
        const local = { number: 2, literal: '{{setglobalvar::never::yes}}', nested: { kept: true } }, global = { number: false, empty: null };
        const { listvar, listchatvar } = listCommands(local, global);
        const expected = JSON.stringify([
            { key: 'number', value: 2, scope: 'local' }, { key: 'literal', value: '{{setglobalvar::never::yes}}', scope: 'local' }, { key: 'nested', value: { kept: true }, scope: 'local' },
            { key: 'number', value: false, scope: 'global' }, { key: 'empty', value: null, scope: 'global' },
        ]);
        expect(await listvar.callback({ return: 'object', scope })).toBe(expected);
        expect(await listchatvar.callback({ return: 'object', scope })).toBe(expected);
        expect(local.literal).toBe('{{setglobalvar::never::yes}}');
    });
    test.each([
        ['all', '### Local variables (conversation):\nnumber: 2\n\nnested: [object Object]\n\nlist: one,two\n\n### Global variables:\nflag: false\n\nempty: null'],
        [' LOCAL ', '### Local variables (conversation):\nnumber: 2\n\nnested: [object Object]\n\nlist: one,two'],
        ['global', '### Global variables:\nflag: false\n\nempty: null'],
        ['unknown', ''],
    ])('uses source text coercion and heading selection for scope=%s', async (scope, expected) => {
        expect(await listCommands({ number: 2, nested: { kept: true }, list: ['one', 'two'] }, { flag: false, empty: null }).listvar.callback({ return: 'pipe', scope })).toBe(expected);
    });
    test('keeps empty and unselected headings without creating variable storage', async () => {
        const local = {}, global = {}, command = listCommands(local, global, {}).listvar;
        expect(await command.callback({ return: 'pipe' })).toBe('### Local variables (undefined):\nNo local variables\n\n### Global variables:\nNo global variables');
        expect(await command.callback({ return: 'none' })).toBe('');
        expect(local).toEqual({}); expect(global).toEqual({});
    });
    test('logs original typed rows from both scopes rather than scope-filtered Markdown', async () => {
        const messages = [];
        const modules = installExtensionCompatibility({ console: { info: value => messages.push(value) } }, {
            readVariables: scope => scope === 'chat' ? { local: [1, false] } : { global: { keep: true } },
            getContext: () => ({ getCurrentChatId: () => 'conversation' }),
        });
        const command = modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.listvar;
        expect(await command.callback({ return: 'console', scope: 'local' })).toBe('');
        expect(messages).toEqual([[{ key: 'local', value: [1, false], scope: 'local' }, { key: 'global', value: { keep: true }, scope: 'global' }]]);
    });
    test.each(['Object', ' object ', 'unavailable'])('rejects unsupported exact return type %s rather than fabricating a chat write', async type => {
        await expect(listCommands({}, {}).listvar.callback({ return: type })).rejects.toThrow('Unknown return type');
    });
    test('does not use fabricated variable or presentation fallbacks in an unbound realm', async () => {
        const command = compatibility()['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.listvar;
        await expect(command.callback({ return: 'object' })).rejects.toThrow('authorized browser variable snapshots');
        await expect(listCommands({}, {}).listvar.callback({})).rejects.toThrow('browser Showdown and DOMPurify');
        await expect(listCommands({}, {}).listvar.callback({ return: 'popup-text' })).rejects.toThrow('browser HTML escaper');
    });
});

describe('browser source injection-list data returns', () => {
    function command(metadata = {}, overrides = {}, w = globalThis) {
        return installExtensionCompatibility(w, { getContext: () => ({ chatMetadata: metadata }), ...overrides })['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.listinjects;
    }
    test('preserves saved injection order, strict positions and literal filters without running them', async () => {
        const script_injects = JSON.parse('{"2":{"value":"{{setglobalvar::never::yes}}","position":1,"depth":0,"filter":"/setglobalvar key=never yes","opaque":{"kept":true}},"first":{"value":"<b>text</b>","position":"0","depth":2,"scan":false,"role":2},"__proto__":{"value":"last","position":-1,"depth":3,"scan":true,"role":0}}');
        const metadata = { script_injects }, before = JSON.stringify(metadata), list = command(metadata);
        expect(await list.callback({ return: 'object' })).toBe(JSON.stringify(script_injects));
        expect(await list.callback({ return: 'pipe' })).toBe('### Script injections:\n* **2**: <code>{{setglobalvar::never::yes}}</code> (IN_CHAT, depth: 0, scan: false, role: 0)\n* **first**: <code><b>text</b></code> (unknown, depth: 2, scan: false, role: 2)\n* **__proto__**: <code>last</code> (NONE, depth: 3, scan: true, role: 0)');
        expect(await list.callback({ return: 'none' })).toBe('');
        expect(JSON.stringify(metadata)).toBe(before);
    });
    test.each([-1, 0, 1, 2, 9, '1'])('uses the source numeric position lookup for %p', async position => {
        const name = position === -1 ? 'NONE' : position === 0 ? 'IN_PROMPT' : position === 1 ? 'IN_CHAT' : position === 2 ? 'BEFORE_PROMPT' : 'unknown';
        expect(await command({ script_injects: { entry: { value: 'text', position, depth: 1, scan: null, role: null } } }).callback({ return: 'pipe' }))
            .toBe(`### Script injections:\n* **entry**: <code>text</code> (${name}, depth: 1, scan: false, role: 0)`);
    });
    test.each([{}, { script_injects: null }, { script_injects: {} }])('keeps an absent/empty saved list read-only (%p)', async metadata => {
        const before = JSON.stringify(metadata), list = command(metadata);
        expect(await list.callback({ return: 'object' })).toBe('{}');
        expect(await list.callback({ return: 'pipe' })).toBe('### Script injections:\nNo script injections for the current chat');
        expect(await list.callback({ return: 'none' })).toBe('');
        expect(JSON.stringify(metadata)).toBe(before);
    });
    test('logs the saved object with typed opaque fields instead of rendered Markdown', async () => {
        const messages = [], script_injects = { entry: { value: 'literal', position: 0, depth: 2, opaque: [1, false] } };
        expect(await command({ script_injects }, {}, { console: { info: value => messages.push(value) } }).callback({ return: 'console' })).toBe('');
        expect(messages).toEqual([script_injects]);
    });
    test.each(['Object', ' object ', '', 'unknown'])('rejects unavailable exact return type %s before any output', async type => {
        await expect(command().callback({ return: type })).rejects.toThrow('Unknown return type');
    });
    test.each([null, { value: { toString: null }, position: 1 }])('propagates malformed injection formatting before every return sink (%p)', async entry => {
        const messages = [], metadata = { script_injects: { broken: entry } }, before = JSON.stringify(metadata);
        const list = command(metadata, {}, { console: { info: value => messages.push(value) } });
        for (const type of ['pipe', 'object', 'console', 'none']) {
            await expect(list.callback({ return: type })).rejects.toThrow(/position|primitive value/);
        }
        expect(messages).toEqual([]);
        expect(JSON.stringify(metadata)).toBe(before);
    });
    test('requires the actual authorized context and presentation libraries rather than inventing a list surface', async () => {
        await expect(command({}, { getContext: undefined }).callback({ return: 'object' })).rejects.toThrow('authorized browser chat metadata');
        await expect(command().callback()).rejects.toThrow('browser Showdown and DOMPurify');
        await expect(command().callback({ return: 'popup-text' })).rejects.toThrow('browser HTML escaper');
    });
});

describe('browser /popup command', () => {
    function popupCommand(showText, overrides = {}) {
        const { utils, i18n } = runtime();
        return compatibility(undefined, {
            utils, i18n, clean: value => value,
            popup: { Popup: { show: { text: showText } } }, ...overrides,
        })['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.popup;
    }
    test.each([
        [undefined, 1, '<b>Original text</b>'],
        [undefined, 0, '<b>Original text</b>'],
        [undefined, null, '<b>Original text</b>'],
        ['false', 0, '<b>Original text</b>'],
        ['true', 1, '1'],
        ['true', 0, '0'],
        ['true', null, ''],
        [' ON ', 0, '0'],
        ['yes', 1, '<b>Original text</b>'],
    ])('returns source pipe semantics for result=%p and popup response %p', async (requestedResult, response, expected) => {
        const command = popupCommand(async () => response);
        await expect(command.callback({ result: requestedResult }, '<b>Original text</b>')).resolves.toBe(expected);
    });
    test('uses localized fallback captions when popup options are absent', async () => {
        const calls = [], { i18n } = runtime();
        i18n.addLocaleData('zh-cn', { OK: '确定', 'Popup text': '弹窗文本', 'popup text': '弹窗内容' });
        const command = popupCommand(async (...args) => { calls.push(args); return 1; }, { i18n });
        await expect(command.callback(undefined, 'Popup body')).resolves.toBe('Popup body');
        expect(calls).toEqual([[null, 'Popup body', {
            allowVerticalScrolling: true, large: false, wide: false, wider: false, transparent: false,
            okButton: '确定', cancelButton: null, tooltip: null,
        }]]);
    });
    test('sanitizes header and body through the host and forwards effective flags, captions and tooltip without changing the pipe', async () => {
        const body = '<b>Body</b><script>unsafe()</script>', header = '<i>Header</i><script>unsafe()</script>';
        const sanitized = [], calls = [];
        const safe = new Map([[body, '<b>Body</b>'], [header, '<i>Header</i>']]);
        const command = popupCommand(async (...args) => { calls.push(args); return null; }, {
            clean: value => { sanitized.push(value); return safe.get(value); },
        });
        await expect(command.callback({
            header, scroll: ' OFF ', large: ' ON ', wide: '1', wider: 'true', transparent: 'on',
            okButton: 'Continue', cancelButton: 'Back', tooltip: 'Popup detail',
        }, body)).resolves.toBe(body);
        expect(sanitized).toEqual([body, header]);
        expect(calls).toEqual([['<i>Header</i>', '<b>Body</b>', {
            allowVerticalScrolling: false, large: true, wide: true, wider: true, transparent: true,
            okButton: 'Continue', cancelButton: 'Back', tooltip: 'Popup detail',
        }]]);
    });
    test.each([
        [undefined, 'OK', null, null],
        [null, 'OK', null, null],
        [{ header: 42, okButton: false, cancelButton: 0, tooltip: {} }, 'OK', null, null],
        [{ header: '', okButton: '', cancelButton: '', tooltip: '' }, '', '', ''],
    ])('keeps absent or nonstring options separate from explicit empty captions (%p)', async (args, okButton, cancelButton, tooltip) => {
        const calls = [], sanitized = [];
        const command = popupCommand(async (...args) => { calls.push(args); return 1; }, {
            clean: value => { sanitized.push(value); return value; },
        });
        await expect(command.callback(args, '')).resolves.toBe('');
        expect(sanitized).toEqual(['']);
        expect(calls).toEqual([[null, '', {
            allowVerticalScrolling: true, large: false, wide: false, wider: false, transparent: false,
            okButton, cancelButton, tooltip,
        }]]);
    });
    test('uses source boolean vocabulary instead of truthiness for display options', async () => {
        const calls = [];
        const command = popupCommand(async (...args) => { calls.push(args); return 1; });
        await expect(command.callback({ scroll: 'yes', large: 'yes', wide: 'off', wider: '0', transparent: 'false' }, 'Body')).resolves.toBe('Body');
        expect(calls).toEqual([[null, 'Body', {
            allowVerticalScrolling: true, large: false, wide: false, wider: false, transparent: false,
            okButton: 'OK', cancelButton: null, tooltip: null,
        }]]);
    });
    test.each([
        { popup: undefined },
        { popup: { Popup: { show: {} } } },
        { clean: undefined },
        { utils: { isFalseBoolean: () => false } },
        { utils: { isTrueBoolean: () => false } },
        { i18n: {} },
    ])('rejects unavailable browser dependencies instead of returning a pipe value (%p)', async overrides => {
        const command = popupCommand(async () => { throw Error('Must not open without dependencies'); }, overrides);
        await expect(command.callback({ okButton: 'Custom' }, 'Body')).rejects.toThrow('/popup requires browser Popup, sanitizer, boolean helpers and localization.');
    });
    test('registers safely without any browser host but refuses callback execution', async () => {
        const command = installExtensionCompatibility(globalThis, {})['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands.popup;
        await expect(command.callback({}, 'Body')).rejects.toThrow('/popup requires browser Popup');
    });
    test('awaits the existing Popup boundary and propagates its failures', async () => {
        let finish, completed = false;
        const command = popupCommand(() => new Promise(resolve => { finish = resolve; }));
        const result = command.callback({ result: 'true' }, 'Body').then(value => { completed = true; return value; });
        expect(completed).toBe(false);
        finish(null);
        await expect(result).resolves.toBe('');
        const failure = Error('Popup unavailable');
        await expect(popupCommand(async () => { throw failure; }).callback({}, 'Body')).rejects.toBe(failure);
    });
    test('preserves source optional headers and safe markup until Popup insertion', () => {
        const { PopupUtils } = runtime().popup;
        for (const header of [undefined, null, '', false, 0]) {
            expect(PopupUtils.BuildTextWithHeader(header, 'Body')).toBe('Body');
            expect(PopupUtils.BuildTextWithHeader(header, undefined)).toBeUndefined();
        }
        expect(PopupUtils.BuildTextWithHeader('<em>Title</em>', '<b>Body</b>')).toBe('<h3><em>Title</em></h3>\n            <b>Body</b>');
        expect(PopupUtils.BuildTextWithHeader('Title', null)).toBe('<h3>Title</h3>\n            ');
    });
});

describe('browser /input and /prompt commands', () => {
    function inputCommand(response, overrides = {}) {
        const calls = [], closures = new WeakSet(), { utils, i18n, popup } = runtime();
        const modules = compatibility(undefined, {
            utils: { ...utils, delay: async ms => { calls.push(['delay', ms]); } }, i18n,
            clean: value => { calls.push(['clean', value]); return value; },
            popup: { ...popup, callGenericPopup: async (...args) => { calls.push(['input', ...args]); return typeof response === 'function' ? response() : response; } },
            isSlashClosure: value => closures.has(value), ...overrides,
        });
        return {
            calls, commands: modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands,
            closure(execute) { const closure = { execute }; closures.add(closure); return closure; },
        };
    }
    test.each([[null, 'cancel', ''], [false, 'cancel', ''], ['', 'success', ''], ['typed', 'success', 'typed'], [0, 'success', ''], [true, 'success', 'true']])('selects only the source handler for result %p', async (response, branch, expected) => {
        const invoked = [], fixture = inputCommand(response);
        const onSuccess = fixture.closure(async () => { invoked.push('success'); });
        const onCancel = fixture.closure(async () => { invoked.push('cancel'); });
        const args = { onSuccess, onCancel };
        Object.defineProperty(args, '_scope', { get() { throw Error('Must not adopt the caller scope'); } });
        await expect(fixture.commands.prompt.callback(args, 'Prompt')).resolves.toBe(expected);
        expect(invoked).toEqual([branch]);
        expect(fixture.calls.map(call => call[0])).toEqual(['clean', 'delay', 'input', 'delay']);
        expect(fixture.calls.filter(([kind]) => kind === 'delay')).toEqual([['delay', 1], ['delay', 1]]);
    });
    test.each([[null, 'onCancel'], [false, 'onCancel'], ['', 'onSuccess'], ['typed', 'onSuccess']])('rejects a selected arbitrary execute object for %p rather than duck typing', async (response, selected) => {
        let executed = false;
        const fixture = inputCommand(response);
        const fake = { execute: async () => { executed = true; } };
        await expect(fixture.commands.input.callback({ [selected]: fake }, '')).rejects.toThrow(`argument '${selected}' must be a closure for command /input`);
        expect(executed).toBe(false);
        const other = selected === 'onCancel' ? 'onSuccess' : 'onCancel';
        await expect(fixture.commands.input.callback({ [other]: fake }, '')).resolves.toBe(response || '');
        expect(executed).toBe(false);
    });
    test('awaits both one-millisecond delays, the Popup and nested closure without changing closure scope', async () => {
        const steps = [], pendingDelays = [];
        let finishPopup, finishClosure, popupReady, afterPopupReady, closureReady, delayCount = 0, completed = false;
        const opened = new Promise(resolve => { popupReady = resolve; });
        const afterPopup = new Promise(resolve => { afterPopupReady = resolve; });
        const nestedStarted = new Promise(resolve => { closureReady = resolve; });
        const fixture = inputCommand(() => new Promise(resolve => { steps.push('popup'); finishPopup = resolve; popupReady(); }), {
            utils: { ...runtime().utils, delay: ms => new Promise(resolve => {
                steps.push(`delay:${ms}`); pendingDelays.push(resolve); if (++delayCount === 2) afterPopupReady();
            }) },
        });
        const closure = fixture.closure(() => new Promise(resolve => { steps.push('closure'); finishClosure = resolve; closureReady(); }));
        const scope = Object.freeze({ owner: 'closure definition' }); closure.scope = scope;
        const result = fixture.commands.input.callback({ onSuccess: closure, _scope: { owner: 'caller' } }, 'Prompt').then(value => { completed = true; return value; });
        expect(steps).toEqual(['delay:1']);
        pendingDelays.shift()(); await opened;
        expect(steps).toEqual(['delay:1', 'popup']);
        finishPopup('accepted'); await afterPopup;
        expect(steps).toEqual(['delay:1', 'popup', 'delay:1']); expect(completed).toBe(false);
        pendingDelays.shift()(); await nestedStarted;
        expect(steps).toEqual(['delay:1', 'popup', 'delay:1', 'closure']); expect(completed).toBe(false);
        expect(closure.scope).toBe(scope);
        finishClosure({ pipe: 'Nested result must not replace input' });
        await expect(result).resolves.toBe('accepted'); expect(completed).toBe(true);
    });
    test.each([[null, 'onCancel'], ['', 'onSuccess']])('propagates the selected nested closure rejection for %p', async (response, selected) => {
        const failure = Error('Nested closure rejected'), fixture = inputCommand(response);
        const closure = fixture.closure(async () => { throw failure; });
        await expect(fixture.commands.input.callback({ [selected]: closure }, '')).rejects.toBe(failure);
    });
    test('sanitizes only prompt markup and retains typed defaults, localized captions and source options', async () => {
        const { i18n } = runtime(); i18n.addLocaleData('zh-cn', { Ok: '确认' });
        const fixture = inputCommand('ok', { i18n, clean: text => text.replace(/<script>.*?<\/script>/g, '') });
        await fixture.commands.input.callback({ default: '<b>initial</b>', large: ' ON ', wide: 'true', rows: '2.5', placeholder: 'Type here', tooltip: 'Hint' }, '<b>Prompt</b><script>bad()</script>');
        expect(fixture.calls.find(([kind]) => kind === 'input')).toEqual(['input', '<b>Prompt</b>', 3, '<b>initial</b>', {
            large: true, wide: true, okButton: '确认', rows: 2.5, placeholder: 'Type here', tooltip: 'Hint',
        }]);
    });
    test.each([[undefined, 4], [null, 4], [2, 4], ['bad', 4], ['', 0], ['  ', 0], ['-2', -2], ['Infinity', Infinity]])('uses source string-only rows conversion for %p', async (rows, expected) => {
        const fixture = inputCommand('');
        await fixture.commands.input.callback({ rows, default: 1, okButton: false, placeholder: 4, tooltip: {} }, null);
        expect(fixture.calls.find(([kind]) => kind === 'input')).toEqual(['input', '', 3, '', {
            large: false, wide: false, okButton: 'Ok', rows: expected, placeholder: null, tooltip: null,
        }]);
    });
    test('preserves explicit empty string options and source boolean vocabulary', async () => {
        const fixture = inputCommand('');
        await fixture.commands.input.callback({ default: '', okButton: '', placeholder: '', tooltip: '', large: 'yes', wide: 'off' }, undefined);
        expect(fixture.calls.find(([kind]) => kind === 'input')).toEqual(['input', '', 3, '', {
            large: false, wide: false, okButton: '', rows: 4, placeholder: '', tooltip: '',
        }]);
    });
    test.each([{ popup: undefined }, { popup: { callGenericPopup: () => '', POPUP_TYPE: {} } }, { clean: undefined }, { utils: {} }, { i18n: {} }])('fails explicitly when a required input dependency is unavailable (%p)', async overrides => {
        await expect(inputCommand('', overrides).commands.input.callback({}, '')).rejects.toThrow('/input requires browser Popup');
    });
    test('requires the genuine closure predicate only for the selected handler and propagates authority failures', async () => {
        const fixture = inputCommand('', { isSlashClosure: undefined });
        await expect(fixture.commands.input.callback({ onCancel: { execute() { throw Error('Unselected'); } } }, '')).resolves.toBe('');
        await expect(fixture.commands.input.callback({ onSuccess: { execute() {} } }, '')).rejects.toThrow('SlashCommandClosure predicate');
        const failure = Error('Browser approval revoked');
        await expect(inputCommand(() => { throw failure; }).commands.input.callback({}, '')).rejects.toBe(failure);
        await expect(inputCommand('', { clean: () => { throw failure; } }).commands.input.callback({}, '')).rejects.toBe(failure);
        const authority = inputCommand('', { isSlashClosure: () => { throw failure; } });
        await expect(authority.commands.input.callback({ onSuccess: {} }, '')).rejects.toBe(failure);
    });
});

describe('browser /buttons DOM interactions', () => {
    function browserCommands(overrides = {}) {
        const { window } = parseHTML('<!doctype html><html><head></head><body></body></html>');
        window.HTMLElement.prototype.showModal = function () { this.open = true; this.setAttribute('open', ''); };
        window.HTMLElement.prototype.close = function () { this.open = false; this.removeAttribute('open'); };
        const browser = runtime(window);
        const modules = installExtensionCompatibility(window, {
            unsupported: name => { throw Error(`Unsupported: ${name}`); },
            utils: { ...browser.utils, delay: async () => {} }, i18n: browser.i18n, popup: browser.popup,
            clean: value => value, readVariables: () => Object.freeze({}), ...overrides,
        });
        return { window, browser, commands: modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands };
    }
    test('builds sanitized content nodes, source result controls, safe labels, icons and tooltips and closes by a real selection', async () => {
        const sanitized = [], fixture = browserCommands({ clean: value => { sanitized.push(value); return '<b>Safe prompt</b>'; } });
        const result = fixture.commands.buttons.callback({ labels: JSON.stringify(['<b>Literal</b>', { text: 'Save', icon: 'fa-floppy-disk', tooltip: 'Save changes' }]) }, '<script>bad()</script>');
        const { document } = fixture.window, dialog = document.querySelector('dialog');
        expect(sanitized).toEqual(['<script>bad()</script>']);
        expect(dialog.querySelector('script')).toBeNull(); expect(dialog.querySelector('b').textContent).toBe('Safe prompt');
        const controls = [...dialog.querySelectorAll('.popup-content .result-control')];
        expect(controls.map(control => control.dataset.result)).toEqual(['2', '3']);
        expect(controls[0].textContent).toBe('<b>Literal</b>'); expect(controls[0].querySelector('b')).toBeNull();
        expect(controls[1].title).toBe('Save changes'); expect(controls[1].dataset.i18n).toBe('[title]Save changes');
        expect(controls[1].querySelector('i').className).toBe('fa-solid fa-floppy-disk'); expect(controls[1].querySelector('span').textContent).toBe('Save');
        expect(dialog.querySelector('.popup-controls button').textContent).toBe('Cancel');
        controls[1].click(); await expect(result).resolves.toBe('Save'); expect(document.querySelector('dialog')).toBeNull();
    });
    test('keeps actual multiple-selection toggles visible and returns Set insertion and reinsertion order on affirmative', async () => {
        const fixture = browserCommands(), result = fixture.commands.buttons.callback({ labels: '["Alpha","Beta","Gamma"]', multiple: ' ON ' }, 'Choose');
        const dialog = fixture.window.document.querySelector('dialog'), buttons = [...dialog.querySelectorAll('[data-toggle-value]')];
        expect(buttons.map(button => button.dataset.toggleValue)).toEqual(['2', '3', '4']);
        expect(buttons.every(button => button.getAttribute('aria-pressed') === 'false')).toBe(true);
        buttons[0].click(); buttons[1].click(); buttons[0].click(); buttons[0].click();
        expect(buttons[0].getAttribute('aria-pressed')).toBe('true'); expect(buttons[1].getAttribute('aria-pressed')).toBe('true');
        expect(buttons[2].getAttribute('aria-pressed')).toBe('false'); expect(buttons[0].classList.contains('toggled')).toBe(true);
        expect(buttons[0].style.backgroundColor).toBe('Highlight'); expect(buttons[0].style.color).toBe('HighlightText');
        dialog.querySelector('.popup-controls [data-result="1"]').click();
        await expect(result).resolves.toBe('["Beta","Alpha"]');
    });
    test.each([false, true])('returns source empty results on native dialog cancellation (multiple=%p)', async multiple => {
        const fixture = browserCommands(), result = fixture.commands.buttons.callback({ labels: '["Alpha"]', multiple: String(multiple) }, 'Choose');
        const dialog = fixture.window.document.querySelector('dialog');
        if (multiple) dialog.querySelector('[data-toggle-value]').click();
        // Escape fires the native dialog cancel event in a browser.
        dialog.dispatchEvent(new fixture.window.Event('cancel', { cancelable: true }));
        await expect(result).resolves.toBe(multiple ? '[]' : '');
    });
    test('single mode Cancel returns empty and multiple mode affirmative without selection returns an empty JSON array', async () => {
        const fixture = browserCommands();
        const single = fixture.commands.buttons.callback({ labels: '["Alpha"]' }, 'Choose');
        fixture.window.document.querySelector('.popup-controls [data-result="1"]').click(); await expect(single).resolves.toBe('');
        const multiple = fixture.commands.buttons.callback({ labels: '["Alpha"]', multiple: 'true' }, 'Choose');
        fixture.window.document.querySelector('.popup-controls [data-result="1"]').click(); await expect(multiple).resolves.toBe('[]');
    });
    test('negative completion discards multiple selections and source false-like multiple values remain single-choice', async () => {
        const fixture = browserCommands();
        const multiple = fixture.commands.buttons.callback({ labels: '["Alpha"]', multiple: 'true' }, 'Choose');
        fixture.window.document.querySelector('[data-toggle-value]').click();
        await fixture.browser.popup.Popup.util.popups[0].completeNegative();
        await expect(multiple).resolves.toBe('[]');
        for (const flag of [undefined, 'false', 'off', '0', 'yes']) {
            const single = fixture.commands.buttons.callback({ labels: '[" "]', multiple: flag }, 'Choose');
            expect(fixture.window.document.querySelector('[data-toggle-value]')).toBeNull();
            const control = fixture.window.document.querySelector('.result-control'); expect(control.textContent).toBe(' ');
            control.click(); await expect(single).resolves.toBe(' ');
        }
    });
    test('uses live local, then global, then literal labels without consulting the supplied initial scope', async () => {
        let local = { labels: '["Local"]' }, global = { labels: '["Global"]' }; const reads = [];
        const fixture = browserCommands({ readVariables: scope => { reads.push(scope); return Object.freeze(scope === 'chat' ? local : global); } });
        const args = { labels: 'labels' }; Object.defineProperty(args, '_scope', { get() { throw Error('Do not adopt initial scope'); } });
        for (const [localNext, globalNext, labels, expected, expectedReads] of [
            [local, global, 'labels', 'Local', ['chat']],
            [{ labels: undefined }, global, 'labels', 'Global', ['chat', 'global']],
            [{}, {}, '["Literal"]', 'Literal', ['chat', 'global']],
        ]) {
            local = localNext; global = globalNext; reads.length = 0; args.labels = labels;
            const result = fixture.commands.buttons.callback(args, 'Choose');
            const choice = fixture.window.document.querySelector('.result-control'); expect(choice.textContent).toBe(expected);
            choice.click(); await expect(result).resolves.toBe(expected); expect(reads).toEqual(expectedReads);
        }
    });
    test.each(['0x10', '1e2', '  ', '', null, false, true, 0, 'NaN'])('retains source numeric/blank local coercion and shadows a valid global for %p', async value => {
        const reads = [], fixture = browserCommands({ readVariables: scope => { reads.push(scope); return scope === 'chat' ? { labels: value } : { labels: '["Global must not win"]' }; } });
        await expect(fixture.commands.buttons.callback({ labels: 'labels' }, 'Choose')).resolves.toBe('');
        expect(reads).toEqual(['chat']); expect(fixture.window.document.querySelector('dialog')).toBeNull();
    });
    test.each([undefined, '', 'not JSON', 'null', '42', '{}', '[]', '[null]', '[0]', '[true]', '[""]', '[{"text":""}]', '[{"text":2}]', '[{}]', '["valid",false]'])('returns the source failure result for invalid labels %p without opening a Popup', async labels => {
        const fixture = browserCommands();
        await expect(fixture.commands.buttons.callback({ labels }, 'Choose')).resolves.toBe('');
        expect(fixture.window.document.querySelector('dialog')).toBeNull();
    });
    test.each([{ readVariables: undefined }, { popup: undefined }, { popup: { Popup: class {}, POPUP_TYPE: {} } }, { clean: undefined }, { utils: {} }, { i18n: {} }])('fails explicitly for unavailable required browser dependencies (%p)', async overrides => {
        const fixture = browserCommands(overrides);
        await expect(fixture.commands.buttons.callback({ labels: '["Alpha"]' }, '')).rejects.toThrow('/buttons requires');
    });
    test('does not swallow variable approval, sanitizer, constructor or Popup rejection failures', async () => {
        const failure = Error('Owner/revision authority denied');
        for (const overrides of [
            { readVariables: () => { throw failure; } },
            { clean: () => { throw failure; } },
            { popup: { POPUP_TYPE: { TEXT: 1 }, POPUP_RESULT: { AFFIRMATIVE: 1 }, Popup: class { constructor() { throw failure; } } } },
            { popup: { POPUP_TYPE: { TEXT: 1 }, POPUP_RESULT: { AFFIRMATIVE: 1 }, Popup: class { show() { return Promise.reject(failure); } } } },
        ]) {
            await expect(browserCommands(overrides).commands.buttons.callback({ labels: '["Alpha"]' }, '')).rejects.toBe(failure);
        }
    });
    test('opens actual input Popups with default text and preserves empty success versus cancellation', async () => {
        const fixture = browserCommands();
        const accepted = fixture.commands.prompt.callback({ default: 'Initial', rows: '3' }, 'Prompt');
        await Promise.resolve();
        const dialog = fixture.window.document.querySelector('dialog'), input = dialog.querySelector('textarea');
        expect(input.value).toBe('Initial'); expect(input.rows).toBe(3); input.value = '';
        dialog.querySelector('[data-result="1"]').click(); await expect(accepted).resolves.toBe('');
        const cancelled = fixture.commands.input.callback({}, 'Prompt'); await Promise.resolve();
        fixture.window.document.querySelector('dialog').dispatchEvent(new fixture.window.Event('cancel', { cancelable: true }));
        await expect(cancelled).resolves.toBe('');
    });
});

describe('source Ross send-on-enter settings', () => {
    test.each([
        [-1, 'desktop', false], [-1, 'mobile', false], [-1, 'tablet', false],
        [0, 'desktop', true], [0, 'mobile', false], [0, 'tablet', false],
        [1, 'desktop', true], [1, 'mobile', true], [1, 'tablet', true],
        [undefined, 'desktop', undefined], [2, 'desktop', undefined], ['1', 'desktop', undefined],
    ])('uses only numeric setting %p with platform %s', (setting, platform, expected) => {
        const modules = installExtensionCompatibility({ navigator: { userAgent: 'UA' }, bowser: { parse: () => ({ platform: { type: platform } }) } }, { getSendOnEnter: () => setting });
        expect(modules['/scripts/RossAscends-mods.js'].shouldSendOnEnter()).toBe(expected);
    });
    test('reads the current setting and calls the live Ross mobile predicate only for AUTO', () => {
        let setting = 0, mobile = false, mobileCalls = 0;
        const ross = compatibility(undefined, { getSendOnEnter: () => setting })['/scripts/RossAscends-mods.js'];
        ross.isMobile = () => { mobileCalls++; return mobile; };
        expect(ross.shouldSendOnEnter()).toBe(true); mobile = true; expect(ross.shouldSendOnEnter()).toBe(false);
        setting = 1; expect(ross.shouldSendOnEnter()).toBe(true); setting = -1; expect(ross.shouldSendOnEnter()).toBe(false);
        setting = undefined; expect(ross.shouldSendOnEnter()).toBeUndefined(); expect(mobileCalls).toBe(2);
    });
    test('exposes only the actual inspected setting through live read-only Proxy reflection', () => {
        let setting = 0;
        const power = compatibility(undefined, { getSendOnEnter: () => setting })['/scripts/power-user.js'].power_user;
        expect(power.send_on_enter).toBe(0); expect('send_on_enter' in power).toBe(true); expect(Object.keys(power)).toEqual(['send_on_enter']);
        const descriptor = Object.getOwnPropertyDescriptor(power, 'send_on_enter');
        expect(descriptor.enumerable).toBe(true); expect(descriptor.set).toBeUndefined(); expect(descriptor.get()).toBe(0);
        setting = -1; expect(descriptor.get()).toBe(-1); expect({ ...power }).toEqual({ send_on_enter: -1 });
        for (const mutate of [
            () => Reflect.set(power, 'send_on_enter', 1), () => Reflect.deleteProperty(power, 'send_on_enter'),
            () => Object.defineProperty(power, 'send_on_enter', { value: 1 }), () => Object.setPrototypeOf(power, null), () => Object.preventExtensions(power),
        ]) expect(mutate).toThrow('write');
        expect(power.send_on_enter).toBe(-1);
        setting = undefined; expect(power.send_on_enter).toBeUndefined(); expect('send_on_enter' in power).toBe(false);
        expect(Object.getOwnPropertyDescriptor(power, 'send_on_enter')).toBeUndefined(); expect(Object.keys(power)).toEqual([]);
    });
    test('propagates unavailable browser approval across Ross and every settings reflection route', () => {
        const failure = Error('Browser data approval unavailable');
        const modules = compatibility(undefined, { getSendOnEnter: () => { throw failure; } });
        const power = modules['/scripts/power-user.js'].power_user;
        for (const read of [
            () => modules['/scripts/RossAscends-mods.js'].shouldSendOnEnter(), () => power.send_on_enter,
            () => 'send_on_enter' in power, () => Object.keys(power), () => Object.getOwnPropertyDescriptor(power, 'send_on_enter'),
        ]) expect(read).toThrow(failure);
        const missing = compatibility();
        expect(() => missing['/scripts/RossAscends-mods.js'].shouldSendOnEnter()).toThrow('browser settings are not bound');
    });
});

describe('source read-only message edit settings', () => {
    test.each([['auto_save_msg_edits', 'autoSave'], ['click_to_edit', 'clickToEdit'], ['confirm_message_delete', 'confirmDelete'], ['trim_spaces', 'trimSpaces']])('exposes live %s through reflection but never grants settings writes', (name, key) => {
        const settings = { trimSpaces: false, autoSave: false, clickToEdit: false, confirmDelete: false };
        const power = compatibility(undefined, { getMessageEditSettings: () => settings })['/scripts/power-user.js'].power_user;
        expect(power[name]).toBe(false); expect(name in power).toBe(true);
        const descriptor = Object.getOwnPropertyDescriptor(power, name); expect(descriptor.enumerable).toBe(true); expect(descriptor.set).toBeUndefined();
        settings[key] = true; expect(descriptor.get()).toBe(true);
        expect({ ...power }).toEqual({ auto_save_msg_edits: settings.autoSave, click_to_edit: settings.clickToEdit, confirm_message_delete: settings.confirmDelete, trim_spaces: settings.trimSpaces });
        expect(() => Reflect.set(power, name, false)).toThrow('write');
        settings[key] = 'false';
        for (const read of [() => power[name], () => name in power, () => Object.keys(power), () => Object.getOwnPropertyDescriptor(power, name), descriptor.get]) expect(read).toThrow('invalid browser setting');
        expect(() => compatibility()['/scripts/power-user.js'].power_user[name]).toThrow(name === 'trim_spaces' ? 'reasoning settings are not loaded' : 'browser settings are not bound');
    });
    test('uses the refreshed editor trim preference only once and never falls back to stale reasoning settings on retirement', async () => {
        let active = true;
        const modules = compatibility(async () => ({ mainApi: 'openai', source: 'custom', showThoughts: true, trimSpaces: true }), {
            getMessageEditSettings: () => {
                if (!active) throw Error('retired');
                return { trimSpaces: false, autoSave: false, clickToEdit: false, confirmDelete: true };
            },
        });
        await modules['/scripts/reasoning.js'].initialize();
        const power = modules['/scripts/power-user.js'].power_user;
        expect(Object.keys(power).filter(key => key === 'trim_spaces')).toEqual(['trim_spaces']);
        const { get } = Object.getOwnPropertyDescriptor(power, 'trim_spaces');
        expect(get()).toBe(false);
        active = false;
        for (const read of [get, () => power.trim_spaces, () => 'trim_spaces' in power, () => Reflect.ownKeys(power)]) expect(read).toThrow('retired');
    });
});

describe('source read-only scroll preferences', () => {
    test.each(['auto_scroll_chat_to_bottom', 'waifuMode'])('exposes live typed %s through every reflection route and rejects writes', name => {
        const settings = { auto_scroll_chat_to_bottom: true, waifuMode: false };
        const power = compatibility(undefined, { getChatScrollSetting: key => settings[key] })['/scripts/power-user.js'].power_user;
        expect(power[name]).toBe(settings[name]); expect(name in power).toBe(true);
        expect(Object.keys(power)).toEqual(['auto_scroll_chat_to_bottom', 'waifuMode']);
        const descriptor = Object.getOwnPropertyDescriptor(power, name); expect(descriptor.enumerable).toBe(true); expect(descriptor.set).toBeUndefined();
        settings[name] = !settings[name]; expect(descriptor.get()).toBe(settings[name]); expect({ ...power }).toEqual(settings);
        expect(() => Reflect.set(power, name, false)).toThrow('write');
        settings[name] = 'false';
        for (const read of [() => power[name], () => name in power, () => Object.keys(power), () => Object.getOwnPropertyDescriptor(power, name)]) expect(read).toThrow('invalid browser setting');
        const unbound = compatibility()['/scripts/power-user.js'].power_user;
        expect(() => unbound[name]).toThrow('browser settings are not bound');
    });
});

describe('source read-only media display preference', () => {
    test('reads live source values through reflection without granting mutation or silently normalizing settings', () => {
        let value = 'gallery';
        const power = compatibility(undefined, { getMediaDisplaySetting: () => value })['/scripts/power-user.js'].power_user;
        const descriptor = Object.getOwnPropertyDescriptor(power, 'media_display');
        expect({ ...power }).toEqual({ media_display: 'gallery' }); expect('media_display' in power).toBe(true);
        value = 'unknown'; expect(power.media_display).toBe('unknown'); expect(descriptor.get()).toBe('unknown');
        expect(() => Reflect.set(power, 'media_display', 'list')).toThrow('write');
        value = false;
        for (const read of [() => power.media_display, () => 'media_display' in power, () => Object.keys(power), () => Object.getOwnPropertyDescriptor(power, 'media_display')]) expect(read).toThrow('invalid browser setting');
        expect(() => compatibility()['/scripts/power-user.js'].power_user.media_display).toThrow('browser settings are not bound');
    });
});

describe('source user-message token-count settings', () => {
    test('exposes the typed inspected token-count setting through live read-only Proxy reflection', () => {
        let enabled = false;
        const power = compatibility(undefined, { getMessageTokenCountEnabled: () => enabled })['/scripts/power-user.js'].power_user;
        expect(power.message_token_count_enabled).toBe(false);
        expect('message_token_count_enabled' in power).toBe(true);
        expect(Object.keys(power)).toEqual(['message_token_count_enabled']);
        const descriptor = Object.getOwnPropertyDescriptor(power, 'message_token_count_enabled');
        expect(descriptor.enumerable).toBe(true); expect(descriptor.set).toBeUndefined();
        expect(descriptor.get()).toBe(false);
        enabled = true;
        expect(descriptor.get()).toBe(true); expect({ ...power }).toEqual({ message_token_count_enabled: true });
        for (const mutate of [
            () => Reflect.set(power, 'message_token_count_enabled', false), () => Reflect.deleteProperty(power, 'message_token_count_enabled'),
            () => Object.defineProperty(power, 'message_token_count_enabled', { value: false }), () => Object.setPrototypeOf(power, null), () => Object.preventExtensions(power),
        ]) expect(mutate).toThrow('write');
        expect(power.message_token_count_enabled).toBe(true);
        expect(() => power.unapproved_setting).toThrow('Unsupported');
    });
    test.each([undefined, null, 'true', 1])('rejects invalid token-count snapshot %p across every settings reflection route', value => {
        const power = compatibility(undefined, { getMessageTokenCountEnabled: () => value })['/scripts/power-user.js'].power_user;
        for (const read of [
            () => power.message_token_count_enabled, () => 'message_token_count_enabled' in power,
            () => Object.keys(power), () => Object.getOwnPropertyDescriptor(power, 'message_token_count_enabled'),
        ]) expect(read).toThrow('invalid browser setting');
    });
    test('never substitutes a default when the approved snapshot is unavailable', () => {
        const failure = Error('Browser data approval unavailable');
        const power = compatibility(undefined, { getMessageTokenCountEnabled: () => { throw failure; } })['/scripts/power-user.js'].power_user;
        for (const read of [
            () => power.message_token_count_enabled, () => 'message_token_count_enabled' in power,
            () => Object.keys(power), () => Object.getOwnPropertyDescriptor(power, 'message_token_count_enabled'),
        ]) expect(read).toThrow(failure);
        expect(() => compatibility()['/scripts/power-user.js'].power_user.message_token_count_enabled).toThrow('browser settings are not bound');
    });
});

describe('source browser generation controls and character preference', () => {
    const cards = [
        { name: 'Écho', avatar: 'catalog.png' },
        { name: 'echo', avatar: 'preferred.png' },
        { name: 'Avatar owner', avatar: 'echo.png' },
        { name: 'echo.png', avatar: 'literal-name.png' },
    ];
    async function fixture({ browser = true, form = true, selection = { characterId: 1 }, characters = cards } = {}) {
        const { window, document } = parseHTML(`<html><body><div id="chat"><div class="mes" mesid="0"><button class="swipe_left" style="display:inline-flex">Left</button><button class="swipe_right">Right</button><button class="mes_swipe_picker">Pick</button></div></div>${form ? '<form id="send_form"><textarea id="send_textarea">Retained draft</textarea></form>' : ''}</body></html>`);
        window.parent = window;
        window.getComputedStyle = element => ({ display: element.style.display || '' });
        const requests = [], events = [], warnings = [], publications = [], listeners = new Map();
        window.toastr = { warning: (...args) => warnings.push(args) };
        const eventSource = { emit: async (type, ...args) => {
            events.push([type, ...args]);
            for (const callback of listeners.get(type) ?? []) callback(...args);
        } };
        const request = async (operation, args) => {
            requests.push([operation, args]);
            if (operation === 'characters.snapshot') return structuredClone({ characters, ...selection });
            if (operation === 'chat.snapshot') return { bound: true, chat: [{ name: 'Écho', mes: 'Retained answer', swipes: ['First', 'Retained answer'], swipe_id: 1 }], chatMetadata: {} };
            if (operation === 'provider.status') return 'no_connection';
            if (operation === 'chat.setSendButtonsEnabled') return null;
            throw Error(`Unexpected request: ${operation}`);
        };
        const script = installExtensionScript(window, { unsupported: name => { throw Error(name); }, utils: {}, request,
            cleanup: { async initialize() {} }, eventSource, events: event_types, publish: (...args) => publications.push(args),
            ...(browser ? { browserDisplay: { async initialize() {} } } : {}) });
        await script.initialize();
        requests.length = 0;
        return { window, document, script, requests, events, warnings, publications, listeners,
            row: document.querySelector('#chat > .mes'), affordances: [...document.querySelectorAll('#chat button')],
        };
    }
    test('uses the actual script controls form and restores source swipe projection without disabling the input or native RPC', async () => {
        const view = await fixture();
        view.script.showSwipeButtons();
        expect(view.row.classList.contains('swipes_visible')).toBe(true);
        await view.script.deactivateSendButtons();
        const button = view.document.querySelector('#send_form #mes_stop');
        expect(button.tagName).toBe('BUTTON'); expect(button.type).toBe('button');
        expect(button.style.display).toBe('flex'); expect(button.getAttribute('aria-label')).toBe('Stop generation');
        expect(view.document.body.dataset.generating).toBe('true');
        expect(view.document.getElementById('send_textarea').disabled).toBe(false);
        expect(view.document.getElementById('send_textarea').value).toBe('Retained draft');
        expect(view.row.classList.contains('swipes_visible')).toBe(false);
        expect(view.affordances.map(element => element.style.display)).toEqual(['none', 'none', 'none']);
        await view.script.activateSendButtons(); await view.script.activateSendButtons();
        expect(button.style.display).toBe('none'); expect(view.document.body.dataset.generating).toBeUndefined();
        expect(view.row.classList.contains('swipes_visible')).toBe(true);
        expect(view.affordances[0].style.display).toBe('inline-flex');
        expect(view.affordances[1].style.display).not.toBe('none'); expect(view.affordances[2].style.display).not.toBe('none');
        expect(view.events).toEqual([[event_types.GENERATION_ENDED, 1]]);
        expect(view.requests).toEqual([]);
    });
    test('real stop clicks abort the source controller and emit the existing cancellation flow once per click', async () => {
        const view = await fixture(), controller = new AbortController();
        let cancellations = 0;
        view.listeners.set(event_types.GENERATION_STOPPED, [() => { cancellations++; }]);
        view.script.setExternalAbortController(controller);
        await view.script.deactivateSendButtons();
        const button = view.document.getElementById('mes_stop'), icon = view.document.createElement('span');
        button.append(icon); icon.dispatchEvent(new view.window.Event('click', { bubbles: true }));
        expect(controller.signal.aborted).toBe(true); expect(controller.signal.reason).toBe('Clicked stop button');
        expect(cancellations).toBe(1);
        expect(view.events).toEqual([[event_types.GENERATION_ENDED, 1], [event_types.GENERATION_STOPPED]]);
        await view.script.activateSendButtons();
        expect(view.events).toEqual([[event_types.GENERATION_ENDED, 1], [event_types.GENERATION_STOPPED]]);
    });
    test.each(['send', 'group'])('unlock preserves independent %s generation authority and hides swipe affordances until it ends', async kind => {
        const view = await fixture();
        await view.script.deactivateSendButtons();
        view.script.updateGenerationState({ isSendPress: kind === 'send', isGroupGenerating: kind === 'group' });
        await view.script.activateSendButtons();
        expect(view.script.isGenerating()).toBe(true); expect(view.script.is_send_press).toBe(kind === 'send');
        expect(view.affordances.every(element => element.style.display === 'none')).toBe(true);
        expect(view.document.body.dataset.generating).toBeUndefined();
        view.script.updateGenerationState({ isSendPress: false, isGroupGenerating: false });
        expect(view.script.isGenerating()).toBe(false); expect(view.affordances[0].style.display).toBe('inline-flex');
    });
    test('refuses missing or detached controls rather than falling back to a native lock', async () => {
        const view = await fixture({ form: false });
        await expect(view.script.deactivateSendButtons()).rejects.toThrow('actual browser script controls form');
        await expect(view.script.activateSendButtons()).rejects.toThrow('actual browser script controls form');
        expect(view.document.body.dataset.generating).toBeUndefined(); expect(view.requests).toEqual([]);
        const detached = await fixture(); detached.document.getElementById('send_textarea').remove();
        await expect(detached.script.deactivateSendButtons()).rejects.toThrow('actual browser script controls form');
        expect(detached.document.getElementById('mes_stop')).toBeNull();
    });
    test.each(['pagehide', 'freeze'])('retired %s controls stop accepting clicks or locks', async event => {
        const view = await fixture(), controller = new AbortController();
        view.script.setExternalAbortController(controller);
        await view.script.deactivateSendButtons();
        view.window.dispatchEvent(new view.window.Event(event));
        view.document.getElementById('mes_stop').dispatchEvent(new view.window.Event('click', { bubbles: true }));
        expect(controller.signal.aborted).toBe(false); expect(view.events).toEqual([]);
        await expect(view.script.deactivateSendButtons()).rejects.toThrow('actual browser script controls form');
    });
    test('keeps the non-browser native send-control RPC unchanged', async () => {
        const view = await fixture({ browser: false, form: false });
        await view.script.deactivateSendButtons(); await view.script.activateSendButtons();
        expect(view.requests).toEqual([['chat.setSendButtonsEnabled', { enabled: false }], ['chat.setSendButtonsEnabled', { enabled: true }]]);
        expect(view.events).toEqual([]); expect(view.document.getElementById('mes_stop')).toBeNull();
    });
    test('prefers admitted ordered group members over the transient active group character and reports duplicate names', async () => {
        const view = await fixture({ selection: { groupId: 'team', groupMembers: ['preferred.png', 'catalog.png'], characterId: 0 } });
        view.script.setGroupCharacter(2);
        expect(await view.script.findCharacter('ECHO')).toEqual({ name: 'echo', index: 1 });
        expect(await view.script.findCharacter('')).toEqual({ name: 'echo', index: 1 });
        expect(view.warnings).toEqual([['Multiple characters found for given conditions.'], ['Multiple characters found for given conditions.']]);
        expect(Object.keys(view.script)).not.toContain('findCharacter');
        expect(view.requests).toEqual([]);
    });
    test('respects selected-card precedence, then literal avatar and .png suffix before catalog names', async () => {
        const selected = await fixture();
        expect(await selected.script.findCharacter('echo')).toEqual({ name: 'echo', index: 1 });
        const catalog = await fixture({ selection: {} });
        expect(await catalog.script.findCharacter('echo.png')).toEqual({ name: 'Avatar owner', index: 2 });
        expect(await catalog.script.findCharacter('echo')).toEqual({ name: 'Avatar owner', index: 2 });
        expect(await catalog.script.findCharacter('CATALOG')).toBeNull();
        expect(await catalog.script.findCharacter('missing')).toBeNull();
        const names = await fixture({ selection: {}, characters: cards.slice(0, 2) });
        expect(await names.script.findCharacter('eChO')).toEqual({ name: 'Écho', index: 0 });
        expect(names.warnings).toEqual([['Multiple characters found for given conditions.']]);
    });
    test.each([undefined, ['missing.png']])('never substitutes a catalog card for a missing preferred group snapshot: %j', async groupMembers => {
        const view = await fixture({ selection: { groupId: 'team', groupMembers, characterId: 1 } });
        await expect(view.script.findCharacter('echo')).rejects.toThrow('group member snapshot is unavailable');
    });
});

describe('fresh parent-only World Info names', () => {
    test('returns isolated names in catalog order after additions, deletions and an empty catalog', async () => {
        const signal = new AbortController().signal;
        let listing = { books: [{ name: 'Zulu', bytes: 0 }, { name: 'Forest ? # %', bytes: 42 }, { name: 'Café', bytes: 4_194_304 }], warnings: [] };
        const api = jest.fn(async () => listing);
        const read = createExtensionResourceReader(api, signal);
        const first = await read('worldInfo.names', {});
        expect(first).toEqual(['Zulu', 'Forest ? # %', 'Café']);
        first.push('Caller draft');
        const second = await read('worldInfo.names', {});
        expect(second).toEqual(['Zulu', 'Forest ? # %', 'Café']);
        expect(second).not.toBe(first);
        listing = { books: [...listing.books, { name: 'Added', bytes: 1 }], warnings: [] };
        expect(await read('worldInfo.names', {})).toEqual(['Zulu', 'Forest ? # %', 'Café', 'Added']);
        listing = { books: [{ name: 'Added', bytes: 1 }], warnings: [] };
        expect(await read('worldInfo.names', {})).toEqual(['Added']);
        listing = { books: [], warnings: [] };
        expect(await read('worldInfo.names', {})).toEqual([]);
        expect(api.mock.calls).toEqual(Array.from({ length: 5 }, () => ['/world-info', { signal }]));
    });

    test('refreshes names independently while preserving the cached World Info snapshot', async () => {
        const document = { revision: 'settings-1', settings: { world_info: { globalSelect: ['Forest'] }, world_info_depth: 2 } };
        const original = structuredClone(document);
        let listing = { books: [{ name: 'Forest', bytes: 1 }], warnings: [] };
        const api = jest.fn(async path => {
            if (path === '/world-info-settings') return document;
            if (path === '/world-info') return listing;
            throw Error(`Unexpected resource: ${path}`);
        });
        const read = createExtensionResourceReader(api);
        const snapshot = await read('worldInfo.snapshot', {});
        expect(snapshot).toEqual({ names: ['Forest'], selected: ['Forest'], settings: document.settings });
        api.mockClear();
        listing = { books: [], warnings: [] };
        expect(await read('worldInfo.names', {})).toEqual([]);
        expect(await read('worldInfo.snapshot', {})).toBe(snapshot);
        expect(snapshot.names).toEqual(['Forest']);
        expect(document).toEqual(original);
        expect(api.mock.calls).toEqual([['/world-info', { signal: undefined }]]);
    });

    test.each([
        { globalSelect: ['Deleted'] },
        { charLore: [{ name: 'Ada', extraBooks: ['Deleted'] }] },
        'Deleted',
        ['Deleted'],
    ])('ignores missing saved bindings even after the strict snapshot rejects: %#', async worldInfo => {
        const document = { revision: 'settings-1', settings: { world_info: worldInfo } };
        const original = structuredClone(document);
        const api = jest.fn(async path => {
            if (path === '/world-info-settings') return document;
            if (path === '/world-info') return { books: [{ name: 'Available', bytes: 0 }], warnings: [] };
            throw Error(`Unexpected resource: ${path}`);
        });
        const read = createExtensionResourceReader(api);
        await expect(read('worldInfo.snapshot', {})).rejects.toThrow('missing from the catalog');
        api.mockClear();
        expect(await read('worldInfo.names', {})).toEqual(['Available']);
        expect(document).toEqual(original);
        expect(api.mock.calls).toEqual([['/world-info', { signal: undefined }]]);
    });

    test.each([
        undefined, null, [], 'catalog', {},
        { books: {}, warnings: [] },
        { books: [], warnings: undefined },
        { books: [], warnings: {} },
        { books: [], warnings: ['Unreadable book'] },
        { books: [null], warnings: [] },
        { books: [[]], warnings: [] },
        ...[undefined, null, 12, '', '.', '..', '../settings', 'a/b', 'a\\b', ' name', 'name ', 'name.', 'bad\0name', 'x'.repeat(257)].map(name => ({ books: [{ name, bytes: 0 }], warnings: [] })),
        ...[undefined, null, '1', -1, 0.5, NaN, Infinity, 4_194_305].map(bytes => ({ books: [{ name: 'Forest', bytes }], warnings: [] })),
        { books: [{ name: 'Forest', bytes: 0 }, { name: 'Forest', bytes: 1 }], warnings: [] },
        { books: Array.from({ length: 513 }, (_, index) => ({ name: `Book ${index}`, bytes: 0 })), warnings: [] },
        { books: [], warnings: [], padding: 'x'.repeat(131_072) },
        { books: [], warnings: [], padding: '你'.repeat(43_691) },
    ])('rejects malformed, oversized, duplicate or warning-bearing catalogs without partial names: %#', async listing => {
        const read = createExtensionResourceReader(async () => listing);
        await expect(read('worldInfo.names', {})).rejects.toThrow(/Invalid.*World Info catalog/);
    });

    test('accepts the full book-count and serialized-byte limits without truncating', async () => {
        const books = Array.from({ length: 512 }, (_, index) => ({ name: `Book ${index}`, bytes: 0 }));
        const listing = { books, warnings: [], padding: '' };
        listing.padding = 'x'.repeat(131_072 - new TextEncoder().encode(JSON.stringify(listing)).length);
        const read = createExtensionResourceReader(async () => listing);
        expect(await read('worldInfo.names', {})).toEqual(books.map(book => book.name));
        listing.padding += 'x';
        await expect(read('worldInfo.names', {})).rejects.toThrow('oversized World Info catalog');
    });

    test.each([undefined, null, [], 'names', { name: 'Forest' }, { method: 'DELETE' }, { path: '/settings' }])('rejects nonempty or malformed arguments before dispatch: %#', async args => {
        const api = jest.fn();
        await expect(createExtensionResourceReader(api)('worldInfo.names', args)).rejects.toThrow('Invalid extension resource arguments');
        expect(api).not.toHaveBeenCalled();
    });

    test.each(['request', 'catalog'])('allows an explicit refresh after a failed %s without automatic retries', async failure => {
        let calls = 0;
        const read = createExtensionResourceReader(async () => {
            calls++;
            if (calls === 1) {
                if (failure === 'request') throw Error('Catalog unavailable');
                return { books: [], warnings: ['Unreadable book'] };
            }
            return { books: [{ name: 'Recovered', bytes: 0 }], warnings: [] };
        });
        await expect(read('worldInfo.names', {})).rejects.toThrow(failure === 'request' ? 'Catalog unavailable' : 'World Info catalog');
        expect(calls).toBe(1);
        expect(await read('worldInfo.names', {})).toEqual(['Recovered']);
        expect(calls).toBe(2);
    });

    test.each(['aborted', 'superseded'])('denies an already %s session before dispatch', async reason => {
        const controller = new AbortController();
        if (reason === 'aborted') controller.abort();
        const api = jest.fn();
        const read = createExtensionResourceReader(api, controller.signal, { isCurrent: () => reason !== 'superseded' });
        await expect(read('worldInfo.names', {})).rejects.toThrow('replaced or aborted');
        expect(api).not.toHaveBeenCalled();
    });

    test.each(['aborted', 'superseded'])('rejects a late catalog reply after the session is %s', async reason => {
        const controller = new AbortController();
        let current = true, resolve;
        const api = jest.fn(() => new Promise(done => { resolve = done; }));
        const read = createExtensionResourceReader(api, controller.signal, { isCurrent: () => current });
        const pending = read('worldInfo.names', {});
        const rejected = expect(pending).rejects.toThrow('replaced or aborted');
        if (reason === 'aborted') controller.abort();
        else current = false;
        resolve({ books: [{ name: 'Late', bytes: 0 }], warnings: [] });
        await rejected;
        await expect(read('worldInfo.names', {})).rejects.toThrow('replaced or aborted');
        expect(api).toHaveBeenCalledTimes(1);
    });
});

describe('parent-only extension resources', () => {
    const catalog = { selectedId: 'first.png', username: 'Custom display name', revision: 'rev-1', personas: [{ id: 'first.png', name: 'First', description: 'Not forwarded', unexpected: 'private' }, { id: 'next.png', name: 'Next' }] };
    test('retains Persona revisions in the parent and advances them only on checked server responses', async () => {
        const calls = []; const signal = new AbortController().signal;
        const read = createExtensionResourceReader(async (...args) => {
            calls.push(args);
            if (args[0] === '/personas') return catalog;
            return { ...catalog, selectedId: 'next.png', revision: 'rev-2' };
        }, signal, { allowPersonaSelection: true });
        const visible = await read('personas.read', {});
        expect(visible).toEqual({ selectedId: 'first.png', username: 'Custom display name', personas: [{ id: 'first.png', name: 'First' }, { id: 'next.png', name: 'Next' }] });
        expect((await read('personas.select', { id: 'next.png' })).selectedId).toBe('next.png');
        expect(calls[1]).toEqual(['/personas/next.png/select', { method: 'POST', body: JSON.stringify({ expectedRevision: 'rev-1' }), signal }]);
        await read('personas.select', { id: 'first.png' });
        expect(JSON.parse(calls[2][1].body).expectedRevision).toBe('rev-2');
    });
    test('rejects missing, invalid and oversized Persona names without authorizing selection or advancing a revision', async () => {
        for (const username of [undefined, null, {}, 1, 'x'.repeat(65_537)]) {
            let calls = 0;
            const read = createExtensionResourceReader(async () => { calls++; return { ...catalog, username }; }, undefined, { allowPersonaSelection: true });
            await expect(read('personas.read', {})).rejects.toThrow('Invalid Persona catalog');
            await expect(read('personas.select', { id: 'next.png' })).rejects.toThrow('Reload');
            expect(calls).toBe(1);
        }
        const read = createExtensionResourceReader(async () => ({ ...catalog, username: '' }));
        expect((await read('personas.read', {})).username).toBe('');
    });
    test('rejects malformed or oversized source Persona views before authorizing a native selection', async () => {
        const powerUser = {
            personas: { 'first.png': 'First', 'next.png': 'Next' }, persona_descriptions: { 'first.png': { position: 1, connections: [{ type: 'character', id: 'Ada' }] } },
            default_persona: null, persona_description: 'Current persona', persona_description_position: 0, persona_description_depth: 2, persona_description_role: 0, persona_description_lorebook: '',
        };
        const invalid = [undefined,
            { ...powerUser, personas: { 'first.png': 'Different', 'next.png': 'Next' } },
            { ...powerUser, persona_descriptions: { 'first.png': { unexpected: 3 } } },
            { ...powerUser, persona_descriptions: { 'first.png': [] } },
            { ...powerUser, persona_description_depth: '2' },
            { ...powerUser, api_key: 'must not be forwarded' },
            { ...powerUser, persona_description: 'x'.repeat(4_194_304) },
        ];
        for (const value of invalid) {
            let calls = 0;
            const read = createExtensionResourceReader(async () => { calls++; return { ...catalog, powerUser: value }; }, undefined, { allowPersonaSelection: true, sourcePersonas: true });
            await expect(read('personas.read', {})).rejects.toThrow(/Invalid source Persona|exceed 4 MiB/);
            await expect(read('personas.select', { id: 'next.png' })).rejects.toThrow('unavailable');
            expect(calls).toBe(1);
        }
    });
    test('preserves raw source Persona names and descriptor values while checking string catalog identity', async () => {
        const names = { 'first.png': 17, 'next.png': 0, 'false.png': false, 'null.png': null };
        const descriptor = { title: null, description: 42, position: 1, depth: '7', role: '2', lorebook: false, connections: [{ type: 'character', id: 4 }] };
        const powerUser = { personas: names, persona_descriptions: { 'first.png': descriptor }, default_persona: null,
            persona_description: '', persona_description_position: 0, persona_description_depth: 2, persona_description_role: 0, persona_description_lorebook: '' };
        const response = { ...catalog, personas: Object.entries(names).map(([id, name]) => ({ id, name: String(name) })), powerUser };
        const read = createExtensionResourceReader(async () => response, undefined, { sourcePersonas: true });
        const modules = compatibility(read, { sourcePersonas: true });
        await modules['/scripts/personas.js'].initialize();
        const power = modules['/scripts/power-user.js'].power_user;
        expect(power.personas).toEqual(names);
        expect(power.persona_descriptions['first.png']).toEqual(descriptor);
        expect(() => { power.personas['first.png'] = 'changed'; }).toThrow('write');
        expect(() => { power.persona_descriptions['first.png'].connections[0].id = 'changed'; }).toThrow('write');
        expect(response.powerUser).toEqual(powerUser);
    });

    test.each([false, true])('carries selected chat metadata only into a retained source realm (requiresReview=%s)', async requiresReview => {
        const powerUser = { personas: { 'first.png': 'First', 'next.png': 'Next' }, persona_descriptions: {}, default_persona: null,
            persona_description: '', persona_description_position: 0, persona_description_depth: 2, persona_description_role: 0, persona_description_lorebook: '' };
        const metadata = { persona: 'next.png', vendor: { keep: true }, variables: { count: 2 } };
        const read = createExtensionResourceReader(async path => path === '/personas' ? { ...catalog, powerUser }
            : { ...catalog, powerUser, selectedId: 'next.png', revision: 'rev-2', requiresReview, chatMetadata: metadata }, undefined,
        { allowPersonaSelection: true, sourcePersonas: true, selection: { kind: 'character', id: 'Ada', chatId: 'Chat' } });
        await read('personas.read', {});
        const result = await read('personas.select', { id: 'next.png' });
        if (requiresReview) expect(result).not.toHaveProperty('chatMetadata');
        else expect(result.chatMetadata).toEqual(metadata);
    });
    test('selects a source Persona for a card-only realm without requiring or inventing chat metadata', async () => {
        const powerUser = { personas: { 'first.png': 'First', 'next.png': 'Next' }, persona_descriptions: {}, default_persona: null,
            persona_description: '', persona_description_position: 0, persona_description_depth: 2, persona_description_role: 0, persona_description_lorebook: '' };
        const read = createExtensionResourceReader(async path => path === '/personas' ? { ...catalog, powerUser }
            : { ...catalog, powerUser, selectedId: 'next.png', revision: 'rev-2' }, undefined,
        { allowPersonaSelection: true, sourcePersonas: true, selection: { kind: 'character', id: 'Ada' } });
        await read('personas.read', {});
        const result = await read('personas.select', { id: 'next.png' });
        expect(result.selectedId).toBe('next.png');
        expect(result).not.toHaveProperty('chatMetadata');
        expect(await read('chat.snapshot', {})).toEqual({ bound: false, chat: [], chatMetadata: {} });
    });
    test.each([undefined, null, [], 'metadata', { content: 'x'.repeat(8_388_608) }])('never retries a selected-chat Persona result with invalid metadata: %#', async chatMetadata => {
        const powerUser = { personas: { 'first.png': 'First', 'next.png': 'Next' }, persona_descriptions: {}, default_persona: null,
            persona_description: '', persona_description_position: 0, persona_description_depth: 2, persona_description_role: 0, persona_description_lorebook: '' };
        let writes = 0;
        const read = createExtensionResourceReader(async path => {
            if (path === '/personas') return { ...catalog, powerUser };
            writes++; return { ...catalog, powerUser, revision: 'rev-2', selectedId: 'next.png', chatMetadata };
        }, undefined, { allowPersonaSelection: true, sourcePersonas: true, selection: { kind: 'character', id: 'Ada', chatId: 'Chat' } });
        await read('personas.read', {});
        await expect(read('personas.select', { id: 'next.png' })).rejects.toThrow(/Invalid|oversized/);
        await expect(read('personas.select', { id: 'next.png' })).rejects.toThrow('Reload'); expect(writes).toBe(1);
    });
    test('does not publish a failed Persona selection name or retry it after an invalid reply', async () => {
        const published = [], events = []; let writes = 0;
        const request = async (operation, args) => {
            if (operation === 'personas.read') return catalog;
            if (operation === 'personas.select.cancel') return { invocationId: args.invocationId, state: 'done' };
            if (operation !== 'personas.select.start') throw Error(`Unexpected operation: ${operation}`);
            writes++;
            return { invocationId: 'selection-1', state: 'done', error: { message: 'Invalid Persona catalog' } };
        };
        const module = compatibility(request, { publish: (...args) => published.push(args), events: event_types, eventSource: { emit: async (...args) => events.push(args) } })['/scripts/personas.js'];
        await module.initialize();
        const before = structuredClone(published);
        await expect(module.setUserAvatar('next.png')).rejects.toThrow('Invalid Persona catalog');
        expect(module.getUserName()).toBe('Custom display name'); expect(module.user_avatar).toBe('first.png');
        expect(published).toEqual(before); expect(events).toEqual([]);
        await expect(module.setUserAvatar('next.png')).rejects.toThrow('Reload'); expect(writes).toBe(1);
    });
    test('suppresses selection publication and retries until a refreshed greeting is approved', async () => {
        const events = []; let writes = 0;
        const powerUser = { personas: { 'first.png': 'First', 'next.png': 'Next' }, persona_descriptions: {}, default_persona: null,
            persona_description: 'First description', persona_description_position: 0, persona_description_depth: 2, persona_description_role: 0, persona_description_lorebook: '' };
        const request = async (operation, args) => {
            if (operation === 'personas.read') return { ...catalog, powerUser };
            if (operation === 'personas.select.cancel') return { invocationId: args.invocationId, state: 'done' };
            if (operation !== 'personas.select.start') throw Error(`Unexpected operation: ${operation}`);
            writes++;
            return personaSelection({ ...catalog, revision: 'rev-2', selectedId: 'next.png', username: 'Next', powerUser: { ...powerUser, persona_description: 'Next description' } }, { requiresReview: true });
        };
        const modules = compatibility(request, { sourcePersonas: true, events: event_types, eventSource: { emit: async (...args) => events.push(args) } });
        const personas = modules['/scripts/personas.js'];
        await personas.initialize();
        await expect(personas.setUserAvatar('next.png')).rejects.toThrow('selection was saved');
        expect(personas.user_avatar).toBe('first.png'); expect(personas.getUserName()).toBe('Custom display name');
        expect(modules['/scripts/power-user.js'].power_user.persona_description).toBe('First description');
        expect(events).toEqual([]);
        await expect(personas.setUserAvatar('next.png')).rejects.toThrow('Reload');
        expect(writes).toBe(1);
    });
    test('rejects uninspected/read-only/stale sessions and permanently stops failed Persona mutations without retry', async () => {
        let calls = 0;
        const api = async () => { calls++; if (calls === 1) return catalog; throw Error('Revision conflict'); };
        const read = createExtensionResourceReader(api, undefined, { allowPersonaSelection: true });
        await expect(read('personas.select', { id: 'next.png' })).rejects.toThrow('Reload'); expect(calls).toBe(0);
        await read('personas.read', {});
        await expect(read('personas.select', { id: '../next.png' })).rejects.toThrow('Invalid');
        await expect(read('personas.select', { id: 'next.png', expectedRevision: 'forged' })).rejects.toThrow('Invalid');
        await expect(read('personas.select', { id: 'uninspected.png' })).rejects.toThrow('inspected catalog');
        await expect(read('personas.select', { id: 'next.png' })).rejects.toThrow('Revision conflict');
        await expect(read('personas.select', { id: 'next.png' })).rejects.toThrow('Reload'); expect(calls).toBe(2);
        await expect(createExtensionResourceReader(api)('personas.select', { id: 'next.png' })).rejects.toThrow('read-only');
        await expect(createExtensionResourceReader(api, undefined, { allowPersonaSelection: true, isCurrent: () => false })('personas.read', {})).rejects.toThrow('replaced'); expect(calls).toBe(2);
    });
    test('blocks concurrent Persona selections and reads until the in-flight selection settles', async () => {
        let finish; let calls = 0;
        const read = createExtensionResourceReader(async () => { calls++; return calls === 1 ? catalog : new Promise(resolve => { finish = resolve; }); }, undefined, { allowPersonaSelection: true });
        await read('personas.read', {});
        const selected = read('personas.select', { id: 'next.png' });
        await expect(read('personas.select', { id: 'first.png' })).rejects.toThrow('Reload');
        await expect(read('personas.read', {})).rejects.toThrow('pending');
        finish({ ...catalog, revision: 'rev-2', selectedId: 'next.png' });
        await selected; expect(calls).toBe(2);
    });
    test.each(['personas.read', 'reasoning.settings', 'openai.settings', 'script.cleanupSettings', 'user.identity', 'personas.select', 'chat.printMessages'])('discards %s replies after abort or session replacement', async operation => {
        for (const mode of ['abort', 'replace']) {
            const controller = new AbortController(); let current = true, finish, calls = 0;
            const read = createExtensionResourceReader(async () => {
                calls++;
                if (operation === 'personas.select' && calls === 1) return catalog;
                return new Promise(resolve => { finish = resolve; });
            }, controller.signal, { allowPersonaSelection: true, isCurrent: () => current, printMessages: () => new Promise(resolve => { finish = resolve; }) });
            if (operation === 'personas.select') await read('personas.read', {});
            const pending = read(operation, operation === 'personas.select' ? { id: 'next.png' } : {});
            if (mode === 'abort') controller.abort(); else current = false;
            // Even an otherwise invalid response must be discarded before it
            // can validate, expose data or advance the retained Persona revision.
            finish(null);
            await expect(pending).rejects.toThrow('replaced or aborted');
            const before = calls;
            await expect(read(operation, {})).rejects.toThrow('replaced or aborted');
            expect(calls).toBe(before);
            if (operation === 'personas.select' && mode === 'replace') {
                current = true;
                await expect(read('personas.select', { id: 'next.png' })).rejects.toThrow('Reload');
                expect(calls).toBe(before);
            }
        }
    });
    test('only changes send controls in a bound, current extension session with an exact boolean argument', async () => {
        const controller = new AbortController(), calls = [];
        let current = true;
        const api = async () => { throw Error('No API requests are allowed'); };
        const options = { isCurrent: () => current, setSendButtonsEnabled: (...args) => calls.push(args) };
        const read = createExtensionResourceReader(api, controller.signal, options);
        await expect(createExtensionResourceReader(api)('chat.setSendButtonsEnabled', { enabled: false })).rejects.toThrow('selected conversation');
        await expect(createExtensionResourceReader(api, undefined, options)('chat.setSendButtonsEnabled', { enabled: false })).rejects.toThrow('selected conversation');
        for (const args of [null, [], {}, { enabled: 0 }, { enabled: 'true' }, { enabled: false, chatId: 'other' }, { enabled: true, path: '/generations' }]) await expect(read('chat.setSendButtonsEnabled', args)).rejects.toThrow('Invalid');
        expect(calls).toEqual([]);
        for (const enabled of [false, true]) expect(await read('chat.setSendButtonsEnabled', { enabled })).toBeNull();
        expect(calls).toEqual([[false, controller.signal], [true, controller.signal]]);
        current = false;
        await expect(read('chat.setSendButtonsEnabled', { enabled: false })).rejects.toThrow();
        current = true; controller.abort();
        await expect(read('chat.setSendButtonsEnabled', { enabled: false })).rejects.toThrow();
        expect(calls).toHaveLength(2);
        const failed = createExtensionResourceReader(api, new AbortController().signal, { setSendButtonsEnabled() { throw Error('controls unavailable'); } });
        await expect(failed('chat.setSendButtonsEnabled', { enabled: false })).rejects.toThrow('controls unavailable');
    });
    test('only redraws an explicitly bound conversation and returns completion alone', async () => {
        const signal = new AbortController().signal; const calls = [];
        const api = async () => { throw Error('No arbitrary API calls are allowed'); };
        const standalone = createExtensionResourceReader(api);
        await expect(standalone('chat.printMessages', {})).rejects.toThrow('selected conversation');
        const read = createExtensionResourceReader(api, signal, { printMessages: async bound => { calls.push(bound); return { private: 'transcript' }; } });
        for (const args of [undefined, null, [], { chatId: 'different-chat' }, { path: '/chats/other' }, { method: 'POST' }]) await expect(read('chat.printMessages', args)).rejects.toThrow('Invalid');
        expect(calls).toEqual([]);
        expect(await read('chat.printMessages', {})).toBeNull(); expect(calls).toEqual([signal]);
    });
    test('projects only reasoning parsing, formatting and static visibility fields without provider credentials or URLs', async () => {
        const calls = [];
        const read = createExtensionResourceReader(async (...args) => { calls.push(args); if (args[0] === '/presets/reasoning') return { kind: 'reasoning', presets: [{ name: 'Z', api_key: 'hidden' }, { name: 'a' }], warnings: [] }; return { typed: { main_api: 'openai', oai_settings: { chat_completion_source: 'custom', show_thoughts: true, api_key: 'hidden', custom_url: 'https://private.invalid', custom_include_headers: 'hidden' }, power_user: { secret: 'hidden', trim_spaces: false, stream_fade_in: true, reasoning: { name: 'Custom analysis', auto_parse: true, auto_expand: true, show_hidden: true, prefix: '<analysis>', suffix: '</analysis>', separator: '\n\n', api_key: 'hidden' } } } }; });
        expect(await read('reasoning.settings', {})).toEqual({ mainApi: 'openai', source: 'custom', showThoughts: true, textGenType: '', reasoning: { name: 'Custom analysis', auto_parse: true, auto_expand: true, show_hidden: true, prefix: '<analysis>', suffix: '</analysis>', separator: '\n\n' }, trimSpaces: false, streamFadeIn: true, templates: ['Z', 'a'] });
        expect(calls).toEqual([['/settings', { signal: undefined }], ['/presets/reasoning', { signal: undefined }]]);
        await expect(read('reasoning.settings', { path: '/secrets' })).rejects.toThrow('Invalid');
    });
    test('rejects malformed or oversized reasoning identifiers rather than inventing API state', async () => {
        for (const typed of [{}, { main_api: false }, { main_api: 'x'.repeat(257) }, { main_api: 'openai', oai_settings: { chat_completion_source: {} } }, { main_api: 'openai', textgenerationwebui_settings: { type: 'x'.repeat(257) } }, { main_api: 'openai', power_user: { reasoning: { name: false } } }, { main_api: 'openai', power_user: { reasoning: { name: 'x'.repeat(257) } } }]) {
            await expect(createExtensionResourceReader(async () => ({ typed }))('reasoning.settings', {})).rejects.toThrow('Invalid or oversized');
        }
        expect(await createExtensionResourceReader(async path => path === '/settings' ? { typed: { main_api: 'openai' } } : { kind: 'reasoning', presets: [], warnings: [] })('reasoning.settings', {})).toEqual({ mainApi: 'openai', source: '', showThoughts: false, textGenType: '', reasoning: { name: 'Think XML', auto_parse: false, auto_expand: false, show_hidden: false, prefix: '<think>', suffix: '</think>', separator: '\n' }, trimSpaces: true, streamFadeIn: false, templates: [] });
    });
    test.each([null, {}, { kind: 'context', presets: [], warnings: [] }, { kind: 'reasoning', presets: [], warnings: [{}] }, { kind: 'reasoning', presets: Array(513).fill({ name: 'A' }), warnings: [] }, { kind: 'reasoning', presets: [{ name: '../outside' }], warnings: [] }, { kind: 'reasoning', presets: [{ name: 'A', opaque: 'x'.repeat(4_194_304) }], warnings: [] }])('rejects incomplete or oversized reasoning catalogs instead of publishing partial suggestions (%#)', async catalog => {
        const read = createExtensionResourceReader(async path => path === '/settings' ? { typed: { main_api: 'openai' } } : catalog);
        await expect(read('reasoning.settings', {})).rejects.toThrow('reasoning template catalog');
    });
    test.each(['abort', 'replace'])('discards a delayed reasoning catalog after %s', async mode => {
        const controller = new AbortController(); let current = true, finish;
        const read = createExtensionResourceReader(async path => path === '/settings' ? { typed: { main_api: 'openai' } } : new Promise(resolve => { finish = resolve; }), controller.signal, { isCurrent: () => current });
        const pending = read('reasoning.settings', {}); await Promise.resolve(); await Promise.resolve();
        if (mode === 'abort') controller.abort(); else current = false;
        finish({ kind: 'reasoning', presets: [{ name: 'Late' }], warnings: [] });
        await expect(pending).rejects.toThrow('replaced or aborted');
    });
    test.each([{ prefix: false }, { suffix: 'x'.repeat(65_537) }, { separator: false }, { separator: 'x'.repeat(65_537) }])('rejects unusable reasoning delimiters without exposing other settings', async reasoning => {
        const read = createExtensionResourceReader(async () => ({ typed: { main_api: 'openai', power_user: { reasoning, secret: 'hidden' } } }));
        await expect(read('reasoning.settings', {})).rejects.toThrow('Invalid or oversized reasoning delimiter');
    });
    test.each([true, false, 'false', 1, 0, null, undefined])('projects active preset fields and source thought conversion (%p) without credentials or connection metadata', async thoughts => {
        const calls = []; const signal = new AbortController().signal;
        let oai = { chat_completion_source: 'custom', custom_model: 'test-model', openai_model: 'gpt-test', show_thoughts: thoughts, temp_openai: 0.42, n: 2, api_key: 'hidden', custom_url: 'https://private.invalid', custom_include_headers: 'secret', reverse_proxy: 'hidden', proxy_password: 'hidden', extensions: { future: { retained: true, token: 'hidden', custom_url: 'https://private.invalid', link: 'https://user:password@example.invalid/' } }, prompts: [{ content: 'Active main', extra: { retained: true, api_key: 'hidden' } }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: false }] }] };
        Object.assign(oai, { custom_prompt_post_processing: 'merge_tools', model_list: [{ id: 'test-model', supported_parameters: ['tools'], api_key: 'hidden', endpoint: 'https://private.invalid' }] });
        const read = createExtensionResourceReader(async (...args) => { calls.push(args); return { typed: { oai_settings: oai, username: 'not-forwarded' } }; }, signal);
        const snapshot = await read('openai.settings', {});
        expect(snapshot).toEqual({ chat_completion_source: 'custom', custom_model: 'test-model', openai_model: 'gpt-test', show_thoughts: Boolean(thoughts), temp_openai: 0.42, n: 2, custom_prompt_post_processing: 'merge_tools', model_list: [{ id: 'test-model', supported_parameters: ['tools'] }], extensions: { future: { retained: true, link: '[redacted]' } }, prompts: [{ content: 'Active main', extra: { retained: true } }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: false }] }] });
        expect(JSON.stringify(snapshot)).not.toContain('hidden');
        expect(JSON.stringify(snapshot)).not.toContain('private.invalid');
        snapshot.prompts[0].content = 'Detached edit';
        expect(oai.prompts[0].content).toBe('Active main');
        expect(calls).toEqual([['/settings', { signal }]]);
        await expect(read('openai.settings', { path: '/secrets' })).rejects.toThrow('Invalid'); expect(calls).toHaveLength(1);
        for (const invalid of [{ ...oai, custom_model: {} }, { ...oai, custom_model: 'x'.repeat(8193) }, { ...oai, chat_completion_source: false }, null]) {
            oai = invalid;
            await expect(read('openai.settings', {})).rejects.toThrow('Invalid');
        }
    });
    test.each(['', 'Selected <新>', 'x'.repeat(512)])('projects the saved preset identity without coercion (%#)', async name => {
        const read = createExtensionResourceReader(async () => ({ typed: { oai_settings: { chat_completion_source: 'custom', preset_settings_openai: name, custom_url: 'https://private.invalid' } } }));
        expect(await read('openai.settings', {})).toEqual({ chat_completion_source: 'custom', show_thoughts: false, preset_settings_openai: name });
    });
    test.each([null, false, 0, {}, 'x'.repeat(513), 'name\0suffix'])('rejects corrupt selected preset identities (%#)', async name => {
        const read = createExtensionResourceReader(async () => ({ typed: { oai_settings: { chat_completion_source: 'custom', preset_settings_openai: name } } }));
        await expect(read('openai.settings', {})).rejects.toThrow('Invalid Chat Completion preset identity');
    });
    test('projects all source tool capability metadata without nested credentials or unrelated model fields', async () => {
        const model = { id: 'known', tools: true, supports_tools: false, supported_parameters: ['tools'], features: ['openai/chat-completion.function'], supported_features: ['tools'],
            capabilities: { function_calling: true, api_key: 'hidden' }, metadata: { function_call: false, endpoint: 'https://private.invalid' },
            properties: [{ property_id: 'function_calling', value: 'true', secret: 'hidden' }, { property_id: 'secret', value: 'hidden' }], api_key: 'hidden' };
        const read = createExtensionResourceReader(async () => ({ typed: { oai_settings: { chat_completion_source: 'workers_ai', model_list: [model] } } }));
        const snapshot = await read('openai.settings', {});
        expect(snapshot.model_list).toEqual([{ id: 'known', tools: true, supports_tools: false, supported_parameters: ['tools'], features: ['openai/chat-completion.function'], supported_features: ['tools'],
            capabilities: { function_calling: true }, metadata: { function_call: false }, properties: [{ property_id: 'function_calling', value: 'true' }] }]);
        expect(JSON.stringify(snapshot)).not.toContain('hidden'); expect(JSON.stringify(snapshot)).not.toContain('private.invalid');
        snapshot.model_list[0].capabilities.function_calling = false;
        snapshot.model_list[0].properties[0].value = 'false';
        expect(model.capabilities.function_calling).toBe(true); expect(model.properties[0].value).toBe('true');
    });
    test('rejects oversized or deeply nested active preset data before handing it to source code', async () => {
        let extensions = { text: 'x'.repeat(1_048_576) };
        const read = createExtensionResourceReader(async () => ({ typed: { oai_settings: { chat_completion_source: 'custom', extensions } } }));
        await expect(read('openai.settings', {})).rejects.toThrow('exceeds 1 MiB');
        extensions = {};
        for (let index = 0; index < 65; index++) extensions = { next: extensions };
        await expect(read('openai.settings', {})).rejects.toThrow('nesting or node limit');
    });
    test('projects only numeric configured token limits and rejects corrupt limits without coercion', async () => {
        let oai = { chat_completion_source: 'custom', openai_max_context: 32768, openai_max_tokens: 1024, api_key: 'private', context_secret: 'private' };
        const read = createExtensionResourceReader(async () => ({ typed: { oai_settings: oai, max_context: 1, amount_gen: 1 } }));
        expect(await read('openai.settings', {})).toEqual({ chat_completion_source: 'custom', show_thoughts: false, openai_max_context: 32768, openai_max_tokens: 1024 });
        oai = { chat_completion_source: 'custom', openai_max_context: 1, openai_max_tokens: 0 };
        expect(await read('openai.settings', {})).toMatchObject({ openai_max_context: 1, openai_max_tokens: 0 });
        // Context minus response may be negative in upstream queries; reading
        // these settings neither validates nor dispatches a generation request.
        oai = { chat_completion_source: 'custom', openai_max_context: 1, openai_max_tokens: Number.MAX_SAFE_INTEGER };
        expect((await read('openai.settings', {})).openai_max_tokens).toBe(Number.MAX_SAFE_INTEGER);
        for (const key of ['openai_max_context', 'openai_max_tokens']) {
            for (const value of ['8192', null, {}, [], true, NaN, Infinity, -Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, ...(key === 'openai_max_context' ? [0] : [])]) {
                oai = { chat_completion_source: 'custom', [key]: value };
                await expect(read('openai.settings', {})).rejects.toThrow('Invalid Chat Completion token limit');
            }
        }
        oai = { chat_completion_source: 'custom' };
        const missing = await read('openai.settings', {});
        expect(Object.hasOwn(missing, 'openai_max_context')).toBe(false);
        expect(Object.hasOwn(missing, 'openai_max_tokens')).toBe(false);
    });
    test('projects authenticated identity alone and rejects forged or incomplete session documents', async () => {
        const calls = []; const signal = new AbortController().signal;
        const identity = { authenticated: true, handle: 'reader', accountsEnabled: true, admin: false };
        let response = { ...identity, csrfTokenUrl: '/csrf-token', token: 'private', profile: { secret: 'private' } };
        const read = createExtensionResourceReader(async (...args) => { calls.push(args); return response; }, signal);
        expect(await read('user.identity', {})).toEqual({ handle: 'reader', accountsEnabled: true, admin: false });
        expect(calls).toEqual([['/session', { signal }]]);
        await expect(read('user.identity', { admin: true })).rejects.toThrow('Invalid');
        expect(calls).toHaveLength(1);
        for (const invalid of [{ ...identity, authenticated: false }, { ...identity, admin: 'true' }, { ...identity, accountsEnabled: undefined }, { ...identity, handle: '../other' }, null]) {
            response = invalid;
            await expect(read('user.identity', {})).rejects.toThrow('Invalid authenticated identity');
        }
    });
    test('projects and caches only the cleanup switches and prompt-bias presence', async () => {
        let calls = 0;
        const signal = new AbortController().signal;
        const power = { collapse_newlines: true, trim_sentences: false, auto_fix_generated_markdown: true, allow_name1_display: true, allow_name2_display: false, trim_spaces: true, user_prompt_bias: '', api_key: 'hidden', reasoning: { prefix: 'private' }, username: 'not-bound', instruct: { enabled: true } };
        const read = createExtensionResourceReader(async (path, init) => {
            calls++; expect(path).toBe('/settings'); expect(init).toEqual({ signal });
            return { typed: { main_api: 'openai', power_user: power, oai_settings: { api_key: 'hidden', custom_url: 'https://private.invalid' } } };
        }, signal);
        const expected = { mainApi: 'openai', hasUserPromptBias: false, instruct: { enabled: true }, ...Object.fromEntries(Object.entries(power).filter(([key]) => ['collapse_newlines', 'trim_sentences', 'auto_fix_generated_markdown', 'allow_name1_display', 'allow_name2_display', 'trim_spaces'].includes(key))) };
        expect(await read('script.cleanupSettings', {})).toEqual(expected);
        expect(await read('script.cleanupSettings', {})).toEqual(expected);
        expect(calls).toBe(1);
        expect(await createExtensionResourceReader(async () => ({ typed: { main_api: 'openai' } }))('script.cleanupSettings', {})).toEqual({ mainApi: 'openai' });
    });
    test('rejects invalid cleanup arguments, scalar types and oversized UTF-8 values without retrying', async () => {
        let calls = 0;
        const read = createExtensionResourceReader(async () => { calls++; throw Error('unavailable'); });
        for (const args of [null, [], { path: '/settings' }, { method: 'GET' }]) await expect(read('script.cleanupSettings', args)).rejects.toThrow('Invalid');
        expect(calls).toBe(0);
        await expect(read('script.cleanupSettings', {})).rejects.toThrow('unavailable');
        await expect(read('script.cleanupSettings', {})).rejects.toThrow('unavailable');
        expect(calls).toBe(1);
        for (const typed of [{}, { main_api: 1 }, { main_api: 'x'.repeat(257) }, { main_api: 'openai', power_user: [] }, { main_api: 'openai', power_user: { trim_spaces: 1 } }, { main_api: 'openai', power_user: { user_prompt_bias: null } }, { main_api: 'openai', power_user: { user_prompt_bias: '你'.repeat(21846) } }]) {
            await expect(createExtensionResourceReader(async () => ({ typed }))('script.cleanupSettings', {})).rejects.toThrow(/Invalid|oversized/);
        }
        expect(await createExtensionResourceReader(async () => ({ typed: { main_api: 'openai', power_user: { user_prompt_bias: 'x'.repeat(65536) } } }))('script.cleanupSettings', {})).toEqual({ mainApi: 'openai', hasUserPromptBias: true });
    });
    test('projects only the bounded example separator and preserves missing fields without defaults', async () => {
        for (const separator of ['', '---', '{{user}}', '你'.repeat(21845) + 'x']) {
            const read = createExtensionResourceReader(async () => ({ typed: { main_api: 'openai', power_user: { context: { example_separator: separator, story_string: 'private prompt', api_key: 'hidden', unknown: { private: true } } } } }));
            expect(await read('script.cleanupSettings', {})).toEqual({ mainApi: 'openai', exampleSeparator: separator, context: { example_separator: separator } });
        }
        expect(await createExtensionResourceReader(async () => ({ typed: { main_api: 'openai', power_user: { context: {} } } }))('script.cleanupSettings', {})).toEqual({ mainApi: 'openai' });
        for (const context of [null, [], 'context', false, { example_separator: null }, { example_separator: 42 }, { example_separator: '你'.repeat(21846) }]) {
            let calls = 0;
            const read = createExtensionResourceReader(async () => { calls++; return { typed: { main_api: 'openai', power_user: { context } } }; });
            await expect(read('script.cleanupSettings', {})).rejects.toThrow(/Invalid|oversized/);
            await expect(read('script.cleanupSettings', {})).rejects.toThrow(/Invalid|oversized/);
            expect(calls).toBe(1);
        }
    });
    test.each(['kobold', 'koboldhorde', 'novel', 'textgenerationwebui'])('projects source text cleanup defaults and only bounded stopping fields for %s', async main_api => {
        const read = power_user => createExtensionResourceReader(async () => ({ typed: { main_api, power_user } }))('script.cleanupSettings', {});
        const defaults = await read({});
        expect(defaults).toMatchObject({ instruct: { enabled: false, wrap: true, macro: true, sequences_as_stop_strings: true, input_sequence: '### Instruction:', output_sequence: '### Response:' }, context: { names_as_stop_strings: true, use_stop_strings: true, chat_start: '***', example_separator: '***' } });
        expect(await read({ single_line: true, context: { names_as_stop_strings: false, use_stop_strings: false, chat_start: '', story_string: 'private', api_key: 'private' }, instruct: { enabled: true, stop_sequence: 'END', private: 'private' } })).toEqual({ ...defaults, single_line: true, exampleSeparator: '***', context: { ...defaults.context, names_as_stop_strings: false, use_stop_strings: false, chat_start: '' }, instruct: { ...defaults.instruct, enabled: true, stop_sequence: 'END' } });
        for (const power of [{ single_line: 'true' }, { context: { use_stop_strings: 1 } }, { context: { chat_start: '你'.repeat(21846) } }, { instruct: { sequences_as_stop_strings: 1 } }]) await expect(read(power)).rejects.toThrow(/Invalid|oversized/);
    });
    test('projects bounded custom stopping settings without parsing, expanding or exposing neighboring settings', async () => {
        for (const customStoppingStrings of ['', 'invalid JSON', '{}', '["STOP","{{incvar::count}}",42]', '你'.repeat(21845) + 'x']) {
            const read = createExtensionResourceReader(async () => ({ typed: { main_api: 'openai', power_user: { custom_stopping_strings: customStoppingStrings, custom_stopping_strings_macro: false, api_key: 'private' } } }));
            expect(await read('script.cleanupSettings', {})).toEqual({ mainApi: 'openai', customStoppingStrings, customStoppingStringsMacro: false });
        }
        for (const power of [{ custom_stopping_strings: null }, { custom_stopping_strings: [] }, { custom_stopping_strings: '你'.repeat(21846) }, { custom_stopping_strings_macro: 'false' }]) {
            let calls = 0;
            const read = createExtensionResourceReader(async () => { calls++; return { typed: { main_api: 'openai', power_user: power } }; });
            await expect(read('script.cleanupSettings', {})).rejects.toThrow(/Invalid|oversized/);
            await expect(read('script.cleanupSettings', {})).rejects.toThrow(/Invalid|oversized/); expect(calls).toBe(1);
        }
    });
    test('forwards only the encoded World Info GET with the bound abort signal and returns book data alone', async () => {
        const calls = []; const signal = new AbortController().signal;
        const read = createExtensionResourceReader(async (...args) => { calls.push(args); return { name: 'Forest', revision: 'private-revision', book: { entries: {} } }; }, signal);
        expect(await read('worldInfo.load', { name: 'Forest ? # %' })).toEqual({ entries: {} });
        expect(calls).toEqual([['/world-info/Forest%20%3F%20%23%20%25', { signal }]]);
    });
    test('rejects arbitrary operations, paths and extra request properties before dispatch', async () => {
        let calls = 0; const read = createExtensionResourceReader(async () => { calls++; });
        for (const name of ['', '../settings', 'a/b', 'a\\b', '..', ' name', 'bad\0name', 'x'.repeat(257)]) await expect(read('worldInfo.load', { name })).rejects.toThrow('Invalid');
        await expect(read('fetch', { name: 'Forest' })).rejects.toThrow('Unsupported');
        await expect(read('worldInfo.load', { name: 'Forest', method: 'DELETE' })).rejects.toThrow('Invalid');
        await expect(read('worldInfo.load', null)).rejects.toThrow('Invalid');
        expect(calls).toBe(0);
    });
    test('propagates errors without retries and rejects invalid or oversized book responses', async () => {
        let calls = 0;
        const read = createExtensionResourceReader(async () => { calls++; throw Error('Book not found'); });
        await expect(read('worldInfo.load', { name: 'missing' })).rejects.toThrow('Book not found'); expect(calls).toBe(1);
        await expect(createExtensionResourceReader(async () => ({}))('worldInfo.load', { name: 'bad' })).rejects.toThrow('Invalid');
        await expect(createExtensionResourceReader(async () => ({ book: { value: 'x'.repeat(4_194_304) } }))('worldInfo.load', { name: 'huge' })).rejects.toThrow('4 MiB');
    });
});
