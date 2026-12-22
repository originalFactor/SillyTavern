import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import sanitize from 'sanitize-filename';
import Handlebars from 'handlebars';
import { parseHTML } from 'linkedom';
import jquery from 'jquery';
import moment from 'moment/min/moment-with-locales.js';
import { describe, expect, jest, test } from '@jest/globals';

function installer(file, name) {
    const source = fs.readFileSync(new URL(`../src/headless/extension-runtime/${file}.ts`, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 } });
    const exports = {}; new Function('exports', outputText)(exports);
    return new Function(`return (${exports[name].toString()});`)();
}
const installCore = installer('core', 'installExtensionRuntime');
const installScript = installer('script', 'installExtensionScript');
const installMedia = installer('media', 'installExtensionMedia');
const installBrowserChat = installer('../tavern-helper-browser-chat-bootstrap', 'installBrowserChat');
const unsupported = name => { throw Error(`Unsupported: ${name}`); };
function runtime(overrides = {}, window = {}) {
    window.moment ??= moment;
    const core = installCore(window, { unsupported, diagnostic: overrides.diagnostic ?? (() => {}), clean: value => value }, { GENERATION_STOPPED: 'generation_stopped', MORE_MESSAGES_LOADED: 'more_messages_loaded' }, 'en-US');
    return { ...core, script: installScript(window, { utils: core.utils, popup: core.popup, eventSource: core.eventSource, events: core.events, unsupported, ...overrides }) };
}

async function swipeRuntime(chat, chatMetadata = { tainted: true }, overrides = {}, selection = { characters: [{ name: 'Ada', avatar: 'ada.png' }], characterId: 0 }, attachmentCatalog = { global: [], character: {}, disabled: [] }, enums = { tags: [], tagMap: {}, connectionProfiles: [] }) {
    const { window } = parseHTML('<html><body class="hideAllSwipeButtons"><div class="mes outside swipes_visible last_swipe"></div><div id="chat">' + chat.map((_message, index) => `<div class="mes swipes_visible last_swipe" mesid="${index}"><div class="mes_text">Original ${index}</div><span class="swipes-counter">Source counter</span><span class="mes_swipe_picker" style="display:none"></span></div>`).join('') + '</div></body></html>');
    window.location = { href: 'https://display.invalid/' };
    window.document.implementation = { createHTMLDocument: () => parseHTML('<html><head></head><body></body></html>').document };
    window.jQuery = window.$ = jquery(window);
    const frames = new Map(); let frameId = 0;
    window.requestAnimationFrame = jest.fn(callback => { frames.set(++frameId, callback); return frameId; });
    window.cancelAnimationFrame = jest.fn(id => frames.delete(id));
    window.parent = window;
    window.__extensionThumbnailUrl = (type, file) => `https://avatars.invalid/${type}/${file}`;
    window.__extensionAvatarUrl = url => url;
    const request = jest.fn(async operation => {
        if (operation === 'characters.snapshot') return selection;
        if (operation === 'chat.snapshot') return { bound: true, chat, chatMetadata };
        if (operation === 'provider.status') return 'no_connection';
        if (operation === 'attachments.snapshot') return attachmentCatalog;
        if (operation === 'enums.snapshot') return enums;
        throw Error(`Unexpected native request: ${operation}`);
    });
    const browserDisplay = { initialize: async () => {}, messageFormatting: text => text, reloadMarkdownProcessor() {} };
    const tags = Object.fromEntries(['applyCharacterTagsToMessageDivs', 'getTagsList', 'sortTags', 'compareTagsForSort', 'getTagKeyForEntity', 'getTagKeyForEntityElement'].map(name => [name, () => unsupported(`${name} (approved browser data access is not bound)`)]));
    const { script, eventSource, popup } = runtime({ request, tags, personas: { user_avatar: 'reader.png' }, cleanup: { initialize: async () => {} }, browserDisplay, getChatScrollSetting: name => name === 'auto_scroll_chat_to_bottom', ...overrides }, window);
    await script.initialize();
    request.mockClear();
    return { script, tags, window, request, eventSource, popup, frames, flushFrames() { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(callback => callback()); }, rows: [...window.document.querySelectorAll('#chat > .mes')] };
}

async function mediaScrollRuntime(html = '<img>', overrides = {}) {
    const display = await swipeRuntime([{ name: 'Ada', mes: html }], {}, overrides);
    const { window } = display, chat = window.document.getElementById('chat'), timers = new Map();
    chat.innerHTML = `<div class="mes"><div class="mes_block">${html}</div></div>`;
    Object.defineProperty(chat, 'scrollHeight', { value: 789 }); chat.scrollTop = 17;
    let nextTimer = 0;
    window.setTimeout = (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; };
    window.clearTimeout = id => timers.delete(id);
    return { ...display, chat, timers, runDelay(delay) {
        for (const [id, timer] of [...timers]) if (timer.delay === delay) { timers.delete(id); timer.callback(); }
    } };
}

describe('source single-character catalog refresh', () => {
    async function fixture({ group = false, selected = true, onRead, catalogRefresh, sanitize = text => text.replace(/<[^>]*>/g, ''), overrides = {} } = {}) {
        let active = true;
        const initial = [{ name: 'Ada', avatar: 'ada.png', chat: 'stored-default', description: 'Old', data: { extensions: { vendor: { keep: true } } } }, { name: 'Other', avatar: 'other.png', description: 'Sibling' }];
        const replacement = { name: '<b>Fresh Ada</b>', avatar: 'ada.png', chat: 123, description: 'New', data: { extensions: { vendor: { keep: 'new' } } } };
        const scopedScripts = [{ id: 'fresh-rule', findRegex: '/old/g', replaceString: 'new', placement: [2] }];
        const replaceScopedScripts = jest.fn(), updateCharacter = jest.fn(), publish = jest.fn();
        const request = jest.fn(async (operation, args) => {
            if (operation === 'characters.snapshot') return { characters: initial, ...(group ? { groupId: 'team', groupMembers: ['ada.png'] } : selected ? { characterId: 0 } : {}), chatId: 'Selected' };
            if (operation === 'chat.snapshot') return { bound: true, chat: [], chatMetadata: {} };
            if (operation === 'provider.status') return 'no_connection';
            if (operation === 'enums.snapshot') return { tags: [], tagMap: {} };
            if (operation === 'characters.refresh') return catalogRefresh ? catalogRefresh(args, { initial, replacement, scopedScripts }) : { characters: initial, ...(group ? { groupId: 'team', groupMembers: ['ada.png'] } : selected ? { characterId: 0 } : {}), chatId: 'Selected', ...(!group && selected ? { scopedScripts } : {}) };
            if (operation !== 'characters.refreshOne') throw Error(`Unexpected operation ${operation}`);
            return onRead ? onRead(args, replacement) : { character: replacement, ...(!group && selected ? { scopedScripts } : {}) };
        });
        const view = await swipeRuntime([], {}, {
            browserDataEnabled: true, request, publish, isManagedBrowserActive: () => active,
            editRegex: { replaceScopedScripts }, browserDisplay: { initialize: async () => {}, messageFormatting: text => text, updateCharacter }, ...overrides,
        }, { characters: initial });
        view.window.DOMPurify = { isSupported: true, sanitize };
        request.mockClear(); publish.mockClear();
        return { ...view, request, publish, initial, replacement, scopedScripts, replaceScopedScripts, updateCharacter, retire() { active = false; } };
    }
    test('navigation ignores invalid and current slots; stale receipts never signal a switch', async () => {
        const f = await fixture();
        try {
            for (const id of [0, '0', '01', ' 1', {}, [], -1, 2, 1.5]) await f.script.selectCharacterById(id);
            expect(f.request).not.toHaveBeenCalled();
            f.request.mockResolvedValueOnce({ avatar: 'other.png', selectRevision: 'old', requiresReview: true, fresh: false });
            await expect(f.script.selectCharacterById('1')).rejects.toThrow('not confirmed');
            expect(f.script.this_chid).toBe(0);
            f.retire();
            await expect(f.script.selectCharacterById(1)).rejects.toThrow('not active');
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('chat renaming uses only the approved owning module and retains the selected chat until handoff', async () => {
        const renameChat = jest.fn().mockResolvedValue(undefined), f = await fixture({ overrides: { renameChat } });
        try {
            await expect(f.script.renameChat('Other', 'Literal {{user}} | /pass text')).resolves.toBeUndefined();
            expect(renameChat.mock.calls).toEqual([['Other', 'Literal {{user}} | /pass text']]);
            expect(f.script.getCurrentChatId()).toBe('Selected');
            f.retire();
            await expect(f.script.renameChat('Other', 'Next')).rejects.toThrow('not active');
            expect(renameChat).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('a named chat switch rejects a mismatched receipt', async () => {
        const f = await fixture();
        try {
            await expect(f.script.openCharacterChat('')).rejects.toThrow('chat ID');
            f.request.mockResolvedValueOnce({ avatar: 'ada.png', chatId: 'Wrong', selectRevision: 'new', requiresReview: true, fresh: true });
            await expect(f.script.openCharacterChat('Different')).rejects.toThrow('not confirmed');
            expect(f.request.mock.calls).toEqual([['chats.select', { index: 0, avatar: 'ada.png', chatId: 'Different' }]]);
            expect(f.script.getCurrentChatId()).toBe('Selected');
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('refreshes a reordered and expanded catalog without retargeting the selected avatar or chat', async () => {
        const f = await fixture({ catalogRefresh: (_args, { initial, replacement, scopedScripts }) => ({
            characters: [initial[1], replacement, { name: 'New', avatar: 'new.png', data: { first_mes: 'Hello' } }],
            characterId: 1, chatId: 'Selected', scopedScripts,
        }) });
        try {
            const before = f.script.characters, oldAda = before[0];
            await expect(f.script.getCharacters()).resolves.toBeUndefined();
            expect(f.script.characters).not.toBe(before);
            expect(before[0]).toBe(oldAda);
            expect(before.map(character => character.avatar)).toEqual(['ada.png', 'other.png']);
            expect(f.script.characters.map(character => character.avatar)).toEqual(['other.png', 'ada.png', 'new.png']);
            expect(f.script.characters[1]).toMatchObject({ name: 'Fresh Ada', chat: '123' });
            expect(f.script.this_chid).toBe(1);
            expect(f.script.getCurrentChatId()).toBe('Selected');
            expect(f.replaceScopedScripts).toHaveBeenCalledWith(f.scopedScripts);
            expect(f.updateCharacter).toHaveBeenCalledWith('ada.png', 'Fresh Ada');
            expect(f.publish).toHaveBeenCalledWith('/script.js', 'name2', 'Fresh Ada');
            expect(f.request.mock.calls).toEqual([['characters.refresh', {}]]);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('refreshes group members without changing the owning group or speaker', async () => {
        const f = await fixture({ group: true, catalogRefresh: (_args, { initial }) => ({
            characters: initial, groupId: 'team', groupMembers: ['other.png', 'ada.png'], chatId: 'Selected',
        }) });
        try {
            await f.script.getCharacters();
            expect(f.script.selectionGroupId).toBe('team');
            expect(f.script.this_chid).toBeUndefined();
            expect(f.script.name2).toBe('');
            expect(f.replaceScopedScripts).not.toHaveBeenCalled();
            expect(f.publish).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('does not publish a delayed full catalog after its browser owner retires', async () => {
        let finish;
        const f = await fixture({ catalogRefresh: () => new Promise(resolve => { finish = resolve; }) });
        const before = f.script.characters, old = before[0];
        const pending = f.script.getCharacters();
        await Promise.resolve();
        f.retire();
        finish({ characters: [{ ...old, name: 'Late' }, before[1]], characterId: 0, chatId: 'Selected', scopedScripts: f.scopedScripts });
        await expect(pending).rejects.toThrow(/not active/);
        expect(f.script.characters).toBe(before);
        expect(f.script.characters[0]).toBe(old);
        expect(f.replaceScopedScripts).not.toHaveBeenCalled();
        expect(f.updateCharacter).not.toHaveBeenCalled();
        expect(f.publish).not.toHaveBeenCalled();
        f.window.dispatchEvent(new f.window.Event('pagehide'));
    });
    test('replaces one private slot with a sanitized immutable card while retaining array identity, siblings and source chat conversion', async () => {
        const f = await fixture(), { script, window } = f;
        try {
            const retained = script.characters, old = retained[0], sibling = retained[1];
            expect(Object.isFrozen(retained)).toBe(true);
            expect(await script.getOneCharacter('ada.png')).toBeUndefined();
            expect(script.characters).toBe(retained); expect(script.characters[1]).toBe(sibling); expect(script.this_chid).toBe(0);
            expect(retained[0]).toMatchObject({ name: 'Fresh Ada', chat: '123', description: 'New', data: { extensions: { vendor: { keep: 'new' } } } });
            expect(old.description).toBe('Old'); expect(f.initial[0]).toBe(old); expect(script.getCurrentChatId()).toBe('Selected');
            expect(() => { retained[0] = old; }).toThrow(TypeError);
            expect(() => { retained[0].data.extensions.vendor.keep = false; }).toThrow(TypeError);
            expect(f.replaceScopedScripts).toHaveBeenCalledWith(f.scopedScripts);
            expect(f.updateCharacter).toHaveBeenCalledWith('ada.png', 'Fresh Ada');
            expect(f.publish).toHaveBeenCalledWith('/script.js', 'name2', 'Fresh Ada');
            expect(f.request.mock.calls).toEqual([['characters.refreshOne', { avatar: 'ada.png' }]]);
            expect(window.document.querySelectorAll('#chat .mes')).toHaveLength(0);
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each(['group', 'unselected'])('refreshes %s catalog data without selecting a speaker or changing regex grants', async mode => {
        const f = await fixture({ group: mode === 'group', selected: false });
        try {
            await f.script.getOneCharacter('ada.png');
            expect(f.script.characters[0].description).toBe('New'); expect(f.script.this_chid).toBeUndefined();
            expect(f.script.name2).toBe(mode === 'group' ? '' : 'SillyTavern System');
            expect(f.replaceScopedScripts).not.toHaveBeenCalled(); expect(f.publish).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('rejects duplicate or unsafe avatars in a complete catalog receipt without replacing the current view', async () => {
        const f = await fixture({ catalogRefresh: (_args, { initial }) => ({
            characters: [initial[0], { ...initial[1], avatar: '../bad.png' }], characterId: 0, chatId: 'Selected', scopedScripts: [],
        }) });
        const before = f.script.characters;
        await expect(f.script.getCharacters()).rejects.toThrow(/Invalid character/);
        expect(f.script.characters).toBe(before);
        expect(f.replaceScopedScripts).not.toHaveBeenCalled();
        expect(f.updateCharacter).not.toHaveBeenCalled();
        f.window.dispatchEvent(new f.window.Event('pagehide'));
    });
    test.each(['pagehide', 'freeze', 'inactive', 'parent', 'root', 'document'])('discards a delayed card and queued refresh after %s without publishing or replaying', async mode => {
        let resolve;
        const f = await fixture({ onRead: () => new Promise(done => { resolve = done; }) });
        const rows = f.script.characters, old = rows[0];
        const pending = f.script.getOneCharacter('ada.png'), queued = f.script.getOneCharacter('ada.png');
        const failure = expect(pending).rejects.toThrow(/not active|replaced/), queuedFailure = expect(queued).rejects.toThrow(/not active|replaced/);
        await Promise.resolve();
        if (mode === 'inactive') f.retire();
        else if (mode === 'parent') f.window.parent = {};
        else if (mode === 'root') f.window.document.documentElement.replaceWith(f.window.document.createElement('html'));
        else if (mode === 'document') Object.defineProperty(f.window.document, 'defaultView', { value: {}, configurable: true });
        else f.window.dispatchEvent(new f.window.Event(mode));
        resolve({ character: f.replacement, scopedScripts: [] });
        await Promise.all([failure, queuedFailure]);
        expect(rows[0]).toBe(old); expect(f.replaceScopedScripts).not.toHaveBeenCalled(); expect(f.updateCharacter).not.toHaveBeenCalled(); expect(f.publish).not.toHaveBeenCalled();
        expect(f.request).toHaveBeenCalledTimes(1);
        f.window.dispatchEvent(new f.window.Event('pagehide'));
    });
    test('serializes reads, preserves earlier snapshots and permits a later explicit read after failure without retry', async () => {
        const pending = [];
        const f = await fixture({ onRead: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) });
        try {
            const first = f.script.getOneCharacter('ada.png'), second = f.script.getOneCharacter('ada.png');
            const failure = expect(first).rejects.toThrow('Read failed');
            await Promise.resolve(); expect(pending).toHaveLength(1);
            pending[0].reject(Error('Read failed')); await failure;
            await Promise.resolve(); expect(pending).toHaveLength(2);
            pending[1].resolve({ character: f.replacement, scopedScripts: [] }); await second;
            const acknowledged = f.script.characters[0];
            const third = f.script.getOneCharacter('ada.png'); await Promise.resolve();
            pending[2].resolve({ character: { ...f.replacement, description: 'Third' }, scopedScripts: [] }); await third;
            expect(acknowledged.description).toBe('New'); expect(f.script.characters[0].description).toBe('Third');
            expect(f.request).toHaveBeenCalledTimes(3);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('rejects invalid or unknown avatars and malformed receipts without replacing a cached card', async () => {
        const f = await fixture({ onRead: () => ({ character: { avatar: 'wrong.png', name: 'Wrong' }, scopedScripts: [] }) });
        try {
            const old = f.script.characters[0];
            for (const avatar of [undefined, null, {}, '', '../ada.png', 'ada.png/child', 'Ada', ' '.repeat(261)]) await expect(f.script.getOneCharacter(avatar)).rejects.toThrow('avatar filename');
            await expect(f.script.getOneCharacter('missing.png')).rejects.toThrow('not in'); expect(f.request).not.toHaveBeenCalled();
            await expect(f.script.getOneCharacter('ada.png')).rejects.toThrow('Invalid source');
            expect(f.script.characters[0]).toBe(old); expect(f.replaceScopedScripts).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('rechecks owner after a caller sanitizer hook before publishing the refreshed card', async () => {
        let f;
        f = await fixture({ sanitize: text => { f.window.dispatchEvent(new f.window.Event('freeze')); return text; } });
        const old = f.script.characters[0];
        await expect(f.script.getOneCharacter('ada.png')).rejects.toThrow('not active');
        expect(f.script.characters[0]).toBe(old); expect(f.replaceScopedScripts).not.toHaveBeenCalled(); expect(f.updateCharacter).not.toHaveBeenCalled();
    });
});

describe('source message editor', () => {
    async function fixture(overrides = {}, group = false, rows = [{ name: 'Ada', mes: '  Raw {{user}}  ', swipe_id: 0, swipes: ['  Raw {{user}}  ', 'Alternative'], swipe_info: [{ opaque: true }, { keep: true }], extra: { vendor: '保留' } }, { name: 'Owner', mes: 'Sibling', is_user: true, extra: { opaque: true } }]) {
        const order = [], diagnostic = jest.fn(), getRegexedString = jest.fn(text => text);
        let adapter;
        const f = await swipeRuntime(rows, { tainted: false, vendor: '保留' }, {
            browserDataEnabled: true, diagnostic,
            getMessageEditSettings: () => ({ trimSpaces: true, autoSave: false }),
            editRegex: { getRegexedString, regex_placement: { USER_INPUT: 1, AI_OUTPUT: 2, SLASH_COMMAND: 3, REASONING: 6 } },
            browserMacros: { initialize: async () => {}, flush: async () => {}, getVariables: () => ({}), substituteParams: value => String(value ?? '').replace(/\{\{user\}\}/g, 'Owner') },
            events: { MESSAGE_EDITED: 'message_edited', MESSAGE_UPDATED: 'message_updated', MESSAGE_REASONING_EDITED: 'message_reasoning_edited', MESSAGE_REASONING_DELETED: 'message_reasoning_deleted' },
            prepareRawChat: (...args) => adapter.prepareRawChat(...args),
            ...overrides,
        }, group ? { characters: [], groupId: 'team', chatId: 'selected' } : { characters: [{ name: 'Ada', avatar: 'ada.png' }], characterId: 0, chatId: 'selected' });
        f.window.Handlebars = Handlebars;
        adapter = installBrowserChat(f.window, { enabled: true, request: f.request });
        f.request.mockImplementation(async operation => { if (operation === 'chat.save') { order.push('save'); return { fresh: true, requiresReview: false }; } throw Error(`Unexpected operation ${operation}`); });
        await f.script.printMessages();
        const settle = () => new Promise(resolve => setTimeout(resolve, 0));
        const open = async (id = 0) => {
            await f.script.messageEdit(id);
            const input = f.window.document.getElementById('curEditTextarea');
            Object.defineProperty(input, 'offsetWidth', { get: () => input.isConnected && input.style.display !== 'none' ? 100 : 0 });
            input.getClientRects = () => [];
            return input;
        };
        const click = selector => f.window.document.querySelector(selector).dispatchEvent(new f.window.Event('click'));
        return { ...f, diagnostic, getRegexedString, order, settle, open, click };
    }
    const reasoningRows = (extra = {}) => [
        { name: 'Ada', mes: '  Visible {{user}}  ', swipe_id: 0, swipes: ['  Visible {{user}}  ', 'Alternative'], swipe_info: [{ extra: { reasoning: 'Stored alternative', opaque: true } }, { keep: true }], opaque: { nested: ['保留', null] }, extra: { vendor: { opaque: true }, reasoning: '  Raw {{user}}  ', reasoning_type: 'model', reasoning_duration: 1234, reasoning_display_text: 'Display-only reasoning', ...extra } },
        { name: 'Owner', mes: 'Sibling', is_user: true, extra: { opaque: true } },
    ];
    const openReasoning = async (f, id = 0) => {
        f.click(`#chat > .mes[mesid="${id}"] .mes_reasoning_edit`); await f.settle();
        return f.window.document.querySelector(`#chat > .mes[mesid="${id}"] .reasoning_edit_textarea`);
    };
    const escapeEditor = (f, properties = {}) => {
        const event = new f.window.Event('keydown', { bubbles: true, cancelable: true });
        if (properties.prevented) event.preventDefault();
        Object.assign(event, { key: 'Escape', isComposing: false, ...properties });
        (f.window.document.querySelector('#curEditTextarea, .reasoning_edit_textarea') ?? f.window.document).dispatchEvent(event);
    };
    test('source reasoning collapse preserves active raw drafts without saving or emitting', async () => {
        const f = await fixture({}, false, [...reasoningRows(), { name: 'Ada', mes: 'Other', extra: { reasoning: 'Other reasoning' } }]);
        const before = f.script.chat, emit = jest.spyOn(f.eventSource, 'emit');
        try {
            const main = await f.open(), draft = f.window.document.querySelector('.reasoning_edit_textarea');
            main.value = 'Unsaved main {{user}}'; draft.value = 'Unsaved reasoning {{user}}';
            const details = draft.closest('details'), sibling = f.window.document.querySelector('.mes[mesid="2"] details'); sibling.setAttribute('open', '');
            const headers = jest.fn(); f.window.jQuery(details).find('.mes_reasoning_header').on('click', headers);
            const button = sibling.querySelector('.mes_reasoning_close_all');
            const click = new f.window.Event('click', { bubbles: true, cancelable: true }); button.dispatchEvent(click);
            expect(click.defaultPrevented).toBe(true); expect(headers).toHaveBeenCalledTimes(1);
            expect(f.window.document.getElementById('curEditTextarea')).toBe(main); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBe(draft);
            expect(main.value).toBe('Unsaved main {{user}}'); expect(draft.value).toBe('Unsaved reasoning {{user}}');
            expect(f.script.chat).toBe(before); expect(f.getRegexedString).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled(); expect(emit).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['text', 'reasoning'])('clicking source %s uses the existing edit control without saving or running edit hooks', async mode => {
        const f = await fixture({ getMessageEditSettings: () => ({ trimSpaces: true, autoSave: false, clickToEdit: true }) }, false, reasoningRows());
        try {
            f.window.getSelection = () => ({ toString: () => '' });
            const edit = jest.fn(); f.window.jQuery('#chat > .mes[mesid="0"] .mes_edit').on('click', edit);
            const target = f.window.document.querySelector(`#chat > .mes[mesid="0"] .mes_${mode === 'text' ? 'text' : 'reasoning'}`);
            const child = f.window.document.createElement('span'); child.textContent = 'Nested source text'; target.append(child);
            child.dispatchEvent(new f.window.Event('click', { bubbles: true })); await f.settle();
            expect(f.window.document.getElementById('curEditTextarea').value).toBe('Visible {{user}}');
            expect(f.window.document.querySelector('.reasoning_edit_textarea').value).toBe('  Raw {{user}}  ');
            expect(edit).toHaveBeenCalledTimes(1); expect(f.request).not.toHaveBeenCalled(); expect(f.getRegexedString).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['disabled', 'selection', 'editor', 'foreign-editor', 'pagehide', 'freeze', 'inactive', 'parent', 'foreign-row', 'no-data'])('source click editing ignores %s without committing or changing drafts', async mode => {
        let active = true;
        const f = await fixture({ getMessageEditSettings: () => ({ trimSpaces: true, autoSave: false, clickToEdit: mode !== 'disabled' }), isManagedBrowserActive: () => active, ...(mode === 'no-data' ? { browserDataEnabled: false } : {}) });
        try {
            f.window.getSelection = () => ({ toString: () => mode === 'selection' ? 'selected text' : '' });
            let existing;
            if (mode === 'editor') existing = await f.open(1);
            if (mode === 'foreign-editor') { existing = f.window.document.createElement('textarea'); existing.className = 'edit_textarea'; f.window.document.body.append(existing); }
            if (existing) existing.value = 'Preserve {{incglobalvar::never}}';
            const target = f.window.document.querySelector('#chat > .mes[mesid="0"] .mes_text');
            if (mode === 'inactive') active = false;
            if (mode === 'parent') f.window.parent = {};
            if (mode === 'foreign-row') { const container = f.window.document.createElement('div'); f.window.document.body.append(container); container.append(target.closest('.mes')); }
            if (mode === 'pagehide' || mode === 'freeze') f.window.dispatchEvent(new f.window.Event(mode));
            target.dispatchEvent(new f.window.Event('click', { bubbles: true })); await f.settle();
            expect(f.window.document.querySelector('#chat > .mes[mesid="0"] .edit_textarea')).toBeNull();
            if (existing) expect(existing.value).toBe('Preserve {{incglobalvar::never}}');
            expect(f.request).not.toHaveBeenCalled(); expect(f.getRegexedString).not.toHaveBeenCalled();
            if (mode === 'inactive') expect(f.diagnostic).toHaveBeenCalledTimes(1); else expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.parent = f.window; f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['cancel', 'confirm', 'keep tools', 'stale'])('source deletion mode handles %s without replaying confirmation', async mode => {
        const truncateMessages = jest.fn(async (_from, _count, saved) => saved('b'.repeat(64)));
        const f = await fixture({ truncateMessages, liveChatEnabled: true, events: { MESSAGE_DELETED: 'deleted' } }, false, [
            { name: 'Ada', mes: 'First' }, { name: 'Tool', mes: 'Tool call', is_system: true, extra: { tool_invocations: [] } }, { name: 'Ada', mes: 'Answer' }, { name: 'User', is_user: true, mes: 'Next' },
        ]);
        const document = f.window.document, events = [];
        try {
            const form = document.createElement('form'); form.id = 'send_form'; document.body.append(form);
            f.eventSource.on('deleted', count => events.push([count, f.script.chat.length]));
            f.script.openDeleteMode(mode !== 'keep tools');
            document.querySelector('#chat > .mes[mesid="2"] .del_checkbox').click();
            const from = mode === 'keep tools' ? 2 : 1;
            expect([...document.querySelectorAll('#chat > .mes.selected')].map(row => row.getAttribute('mesid'))).toEqual(from === 2 ? ['2', '3'] : ['1', '2', '3']);
            if (mode === 'stale') document.querySelector('#chat > .mes').remove();
            const button = document.getElementById('dialogue_del_mes_' + (mode === 'cancel' ? 'cancel' : 'ok'));
            button.click(); button.click(); await f.settle();
            expect(document.querySelector('.del_checkbox')).toBeNull(); expect(form.style.display).not.toBe('none');
            if (mode === 'cancel' || mode === 'stale') {
                expect(truncateMessages).not.toHaveBeenCalled(); expect(events).toEqual([]); expect(f.script.chat).toHaveLength(4);
            } else {
                expect(truncateMessages).toHaveBeenCalledTimes(1); expect(truncateMessages).toHaveBeenCalledWith(from, 4, expect.any(Function));
                expect(events).toEqual([[from, from]]); expect(document.querySelectorAll('#chat > .mes')).toHaveLength(from);
                expect(f.script.chat_metadata.tainted).toBe(true);
            }
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['loaded', 'offscreen', 'replaced', 'cancelled'])('live Slash deletion keeps the next mounted row intact (%s)', async mode => {
        const f = await fixture({ liveChatEnabled: true }), before = f.script.chat, document = f.window.document;
        try {
            const next = document.querySelector('#chat > .mes[mesid="1"]');
            if (mode === 'offscreen') document.querySelector('#chat > .mes').remove();
            let active = true;
            const commit = await f.script.prepareSlashDeletion([0], 2, undefined, () => { if (!active) throw Error('cancelled'); });
            expect(f.script.chat).toBe(before);
            if (mode === 'replaced') next.replaceWith(next.cloneNode(true));
            if (mode === 'cancelled') active = false;
            const pending = commit('a'.repeat(64));
            if (mode === 'replaced' || mode === 'cancelled') {
                await expect(pending).rejects.toThrow(/changed|cancelled/); expect(f.script.chat).toBe(before);
            } else {
                await pending;
                expect(f.script.chat[0]).toBe(before[1]); expect(Object.isFrozen(f.script.chat)).toBe(true);
                expect(document.querySelector('#chat > .mes[mesid="0"]')).toBe(next);
                expect(next.querySelector('.mesIDDisplay').textContent).toBe('#0');
            }
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['mounted', 'offscreen', 'replaced', 'aborted'])('live sender change settles edit hooks around redraw (%s)', async mode => {
        const f = await fixture({ liveChatEnabled: true }), before = f.script.chat, controller = new AbortController();
        try {
            const row = () => f.window.document.querySelector('#chat > .mes[mesid="0"]');
            if (mode === 'offscreen') row().remove();
            const events = [];
            f.eventSource.on('message_edited', async id => {
                await Promise.resolve();
                events.push(['edited', id, f.script.chat[id].name, row()?.getAttribute('ch_name')]);
                if (mode === 'aborted') controller.abort();
            });
            f.eventSource.on('message_updated', id => events.push(['updated', id, row()?.getAttribute('ch_name')]));
            const commit = f.script.prepareSlashSender(0, controller.signal);
            if (mode === 'replaced') row().replaceWith(row().cloneNode(true));
            const pending = commit({ field: 'name', value: 'Guest' }, 'a'.repeat(64));
            if (mode === 'replaced' || mode === 'aborted') {
                await expect(pending).rejects.toThrow('Finish editing');
                expect(events).toHaveLength(mode === 'aborted' ? 1 : 0);
                expect(row().getAttribute('ch_name')).toBe('Ada');
            } else {
                await pending;
                expect(events).toEqual([['edited', 0, 'Guest', mode === 'mounted' ? 'Ada' : undefined], ['updated', 0, mode === 'mounted' ? 'Guest' : undefined]]);
                expect(f.script.chat[0]).toEqual({ ...before[0], name: 'Guest' });
                expect(Object.isFrozen(f.script.chat[0])).toBe(true); expect(f.script.chat[1]).toBe(before[1]);
            }
            expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['collapse', 'expand', 'empty', 'replaced', 'main'])('live reasoning setter preserves drafts until verified redraw (%s)', async mode => {
        const f = await fixture({ liveChatEnabled: true }, false, reasoningRows({ reasoning_display_text: undefined }));
        const before = f.script.chat;
        try {
            const value = mode === 'empty' ? '' : 'New thought';
            if (mode === 'main') {
                await f.open();
                expect(() => f.script.prepareSlashReasoning(0, value)).toThrow('Finish');
                expect(f.script.chat).toBe(before);
                return;
            }
            const draft = await openReasoning(f); draft.value = 'Discard draft';
            const commit = f.script.prepareSlashReasoning(0, value, mode === 'collapse');
            expect(draft.isConnected).toBe(true);
            if (mode === 'replaced') {
                const row = draft.closest('.mes'); row.replaceWith(row.cloneNode(true));
                expect(() => commit('a'.repeat(64))).toThrow(/replaced|Finish/);
                expect(f.script.chat).toBe(before);
                return;
            }
            commit('a'.repeat(64));
            expect(draft.isConnected).toBe(false);
            expect(f.script.chat[0]).toEqual({ ...before[0], extra: { ...before[0].extra, reasoning: value, reasoning_type: 'manual' } });
            expect(f.script.chat[1]).toBe(before[1]);
            expect(f.window.document.querySelector('.mes_reasoning_details').hasAttribute('open')).toBe(mode === 'expand');
            expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['message', 'reasoning', 'all', undefined, 'unknown'])('source closeMessageEditor mode %p cancels only its owned drafts without evaluating them', async mode => {
        const f = await fixture({}, false, reasoningRows()), before = f.script.chat;
        try {
            const main = await f.open(), reasoning = f.window.document.querySelector('.reasoning_edit_textarea');
            main.value = 'Unsaved main'; reasoning.value = '{{incglobalvar::never}}';
            expect(f.script.closeMessageEditor(mode)).toBeUndefined(); await f.settle();
            expect(f.window.document.getElementById('curEditTextarea')).toBe(mode === 'reasoning' || mode === 'unknown' ? main : null);
            expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBe(mode === 'unknown' ? reasoning : null);
            expect(f.script.chat).toBe(before); expect(f.getRegexedString).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['message', 'reasoning', 'all', undefined])('source closing %p handles standalone reasoning without a main editor', async mode => {
        const f = await fixture({}, false, reasoningRows()), before = f.script.chat;
        try {
            const input = await openReasoning(f); input.value = 'Unsaved'; f.script.closeMessageEditor(mode); await f.settle();
            expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBe(mode === 'message' ? input : null);
            expect(f.script.chat).toBe(before); expect(f.request).not.toHaveBeenCalled(); expect(f.getRegexedString).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([false, true])('Escape cancels unsaved drafts and focuses the script composer main=%s', async mainEditor => {
        const f = await fixture({}, false, reasoningRows()), before = f.script.chat;
        const composer = f.window.document.createElement('textarea'); composer.id = 'send_textarea'; composer.focus = jest.fn(); f.window.document.body.append(composer);
        try {
            if (mainEditor) (await f.open()).value = 'Unsaved main'; else await openReasoning(f);
            f.window.document.querySelector('.reasoning_edit_textarea').value = '{{incglobalvar::never}}';
            escapeEditor(f); await f.settle();
            expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull(); expect(f.window.document.getElementById('curEditTextarea')).toBeNull();
            expect(composer.focus).toHaveBeenCalledTimes(1); expect(f.script.chat).toBe(before); expect(f.getRegexedString).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['composition', 'other-key'])('Escape ignores %s without losing either raw draft', async ignored => {
        const f = await fixture({}, false, reasoningRows());
        try {
            const main = await f.open(), reasoning = f.window.document.querySelector('.reasoning_edit_textarea'); main.value = 'Main'; reasoning.value = 'Reasoning';
            escapeEditor(f, ignored === 'composition' ? { isComposing: true } : { key: 'Enter' }); await f.settle();
            expect(f.window.document.getElementById('curEditTextarea')).toBe(main); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBe(reasoning);
            expect(main.value).toBe('Main'); expect(reasoning.value).toBe('Reasoning'); expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['ordinary', 'prevented', 'popup'])('Escape with automatic saving triggers the current Save once (%s)', async mode => {
        const f = await fixture({ getMessageEditSettings: () => ({ trimSpaces: true, autoSave: true }) }, false, reasoningRows());
        const popup = jest.spyOn(f.popup.Popup.util, 'isPopupOpen').mockReturnValue(mode === 'popup');
        const composer = f.window.document.createElement('textarea'); composer.id = 'send_textarea'; composer.focus = jest.fn(() => f.order.push('focus')); f.window.document.body.append(composer);
        f.eventSource.on('message_edited', () => f.order.push('edited')); f.eventSource.on('message_updated', () => f.order.push('updated')); f.eventSource.on('message_reasoning_edited', () => f.order.push('reasoning'));
        try {
            const main = await f.open(), reasoning = f.window.document.querySelector('.reasoning_edit_textarea'); main.value = 'Main {{user}}'; reasoning.value = '  Reason {{user}}  ';
            const save = jest.fn(); f.window.jQuery(main.closest('.mes')).find('.mes_edit_done').on('click', save);
            escapeEditor(f, { prevented: mode === 'prevented' }); escapeEditor(f); await f.settle();
            expect(save).toHaveBeenCalledTimes(1); expect(composer.focus).toHaveBeenCalledTimes(1);
            expect(f.script.chat[0].mes).toBe('Main Owner'); expect(f.script.chat[0].extra.reasoning).toBe('  Reason Owner  ');
            expect(f.order).toEqual(['edited', 'focus', 'updated', 'save', 'reasoning']); expect(f.request).toHaveBeenCalledTimes(1);
            expect(f.window.document.getElementById('curEditTextarea')).toBeNull(); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { popup.mockRestore(); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('Escape on standalone automatic reasoning keeps raw applied changes and its one pending save without macros', async () => {
        const substituteParams = jest.fn(value => value), f = await fixture({ getMessageEditSettings: () => ({ trimSpaces: true, autoSave: true }), browserMacros: { initialize: async () => {}, flush: async () => {}, getVariables: () => ({}), substituteParams } }, false, reasoningRows());
        const setTimeout = f.window.setTimeout, clearTimeout = f.window.clearTimeout, timers = new Map(); let next = 0;
        f.window.setTimeout = (callback, delay, ...args) => delay === 1000 ? (timers.set(++next, callback), next) : setTimeout(callback, delay, ...args);
        f.window.clearTimeout = id => timers.has(id) ? timers.delete(id) : clearTimeout(id);
        try {
            const input = await openReasoning(f); input.value = '  Raw {{user}} auto  '; input.dispatchEvent(new f.window.Event('input'));
            escapeEditor(f); await f.settle(); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull(); expect(timers.size).toBe(1); expect(substituteParams).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
            for (const callback of timers.values()) callback(); timers.clear(); await f.settle();
            expect(f.request).toHaveBeenCalledTimes(1); expect(f.request.mock.calls[0][1].messages[0].extra.reasoning).toBe('  Raw {{user}} auto  '); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); f.window.setTimeout = setTimeout; f.window.clearTimeout = clearTimeout; }
    });
    test('standalone reasoning Escape never clicks a stray message Save or creates a current text editor', async () => {
        const f = await fixture({ getMessageEditSettings: () => ({ trimSpaces: true, autoSave: true }) }, false, reasoningRows());
        const composer = f.window.document.createElement('textarea'); composer.id = 'send_textarea'; composer.focus = jest.fn(); f.window.document.body.append(composer);
        const stray = f.window.document.createElement('button'); stray.className = 'mes_edit_done'; const save = jest.fn(); stray.addEventListener('click', save); f.window.document.querySelector('#chat > .mes[mesid="1"]').append(stray);
        try {
            const input = await openReasoning(f); input.value = 'Discard unapplied draft'; escapeEditor(f); await f.settle();
            expect(save).not.toHaveBeenCalled(); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull(); expect(f.window.document.getElementById('curEditTextarea')).toBeNull();
            expect(composer.focus).toHaveBeenCalledTimes(1); expect(f.script.chat[0].extra.reasoning).toBe('  Raw {{user}}  '); expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([false, true])('Escape handles text-only editors through their actual controls autoSave=%s', async autoSave => {
        const f = await fixture({ getMessageEditSettings: () => ({ trimSpaces: true, autoSave }) });
        try {
            const main = await f.open(); main.value = 'Changed {{user}}';
            const save = jest.fn(); f.window.jQuery(main.closest('.mes')).find('.mes_edit_done').on('click', save);
            escapeEditor(f); await f.settle();
            expect(f.window.document.getElementById('curEditTextarea')).toBeNull(); expect(f.script.chat[0].mes).toBe(autoSave ? 'Changed Owner' : '  Raw {{user}}  ');
            expect(save).toHaveBeenCalledTimes(autoSave ? 1 : 0); expect(f.request).toHaveBeenCalledTimes(autoSave ? 1 : 0); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['sentinel', 'selected', 'no-swipes', 'empty'])('Escape clicks the visible actual Stop then only the pending last swipe-left (%s)', async mode => {
        const rows = mode === 'empty' ? [] : [{ name: 'Ada', mes: 'First', swipe_id: 1, swipes: ['First'] }, { name: 'Ada', mes: 'Last', ...(mode === 'no-swipes' ? {} : { swipe_id: mode === 'sentinel' ? '1' : 0, swipes: ['Last'] }) }];
        const f = await fixture({ events: { GENERATION_STOPPED: 'generation_stopped', GENERATION_ENDED: 'generation_ended' } }, false, rows);
        const form = f.window.document.createElement('form'); form.id = 'send_form';
        const composer = f.window.document.createElement('textarea'); composer.id = 'send_textarea'; composer.focus = jest.fn();
        const stop = f.window.document.createElement('button'); stop.id = 'mes_stop'; stop.className = 'mes_stop'; stop.style.display = 'flex'; form.append(composer, stop); f.window.document.body.append(form);
        Object.defineProperty(stop, 'offsetWidth', { get: () => stop.style.display === 'none' ? 0 : 100 });
        stop.getClientRects = () => [];
        const order = [], clicks = jest.fn(() => order.push('click'));
        f.window.jQuery(stop).on('click', clicks); f.eventSource.on('generation_ended', length => order.push(['ended', length])); f.eventSource.on('generation_stopped', () => order.push('stopped'));
        const signal = f.script.resetAbortController();
        const left = jest.fn(() => order.push('left')), other = jest.fn();
        for (const row of f.window.document.querySelectorAll('#chat > .mes')) {
            const control = f.window.document.createElement('button'); control.className = 'swipe_left'; row.append(control); control.addEventListener('click', row.classList.contains('last_mes') ? left : other);
        }
        const foreign = f.window.document.createElement('button'); foreign.className = 'swipe_left'; f.window.document.querySelector('.mes.outside').classList.add('last_mes'); f.window.document.querySelector('.mes.outside').append(foreign); foreign.addEventListener('click', other);
        try {
            escapeEditor(f); await f.settle(); escapeEditor(f); await f.settle();
            expect(signal.aborted).toBe(true); expect(signal.reason).toBe('Clicked stop button'); expect(clicks).toHaveBeenCalledTimes(1);
            expect(left).toHaveBeenCalledTimes(mode === 'sentinel' ? 1 : 0); expect(other).not.toHaveBeenCalled(); expect(composer.focus).not.toHaveBeenCalled();
            expect(order).toEqual(['click', ['ended', rows.length], 'stopped', ...(mode === 'sentinel' ? ['left'] : [])]);
            await f.script.activateSendButtons(); expect(order.filter(item => Array.isArray(item))).toEqual([['ended', rows.length]]);
            expect(f.window.document.getElementById('mes_stop')).toBe(stop); expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['composition', 'hidden', 'missing', 'outside-form', 'pagehide', 'freeze', 'inactive', 'parent', 'document', 'root', 'text-editor', 'hidden-text-editor', 'reasoning-editor'])('Escape cannot stop through %s', async boundary => {
        let active = true;
        const f = await fixture({ isManagedBrowserActive: () => active }, false, reasoningRows());
        const form = f.window.document.createElement('form'); form.id = 'send_form';
        const stop = f.window.document.createElement('button'); stop.id = 'mes_stop'; stop.className = 'mes_stop'; stop.style.display = boundary === 'hidden' ? 'none' : 'flex'; form.append(stop); f.window.document.body.append(form);
        stop.getClientRects = () => [];
        Object.defineProperty(stop, 'offsetWidth', { get: () => stop.style.display === 'none' ? 0 : 100 });
        const clicks = jest.fn(); f.window.jQuery(stop).on('click', clicks); const signal = f.script.resetAbortController();
        if (boundary === 'text-editor' || boundary === 'hidden-text-editor') {
            const input = await f.open();
            if (boundary === 'hidden-text-editor') { f.script.closeMessageEditor('reasoning'); input.style.display = 'none'; }
        } else if (boundary === 'reasoning-editor') await openReasoning(f);
        if (boundary === 'inactive') active = false;
        else if (boundary === 'parent') f.window.parent = {};
        else if (boundary === 'document') Object.defineProperty(f.window.document, 'defaultView', { value: {}, configurable: true });
        else if (boundary === 'root') f.window.document.documentElement.replaceWith(f.window.document.createElement('html'));
        else if (boundary === 'missing') stop.remove();
        else if (boundary === 'outside-form') f.window.document.body.append(stop);
        else if (boundary === 'pagehide' || boundary === 'freeze') f.window.dispatchEvent(new f.window.Event(boundary));
        escapeEditor(f, { isComposing: boundary === 'composition' }); await f.settle();
        expect(clicks).not.toHaveBeenCalled(); expect(signal.aborted).toBe(false); expect(f.request).not.toHaveBeenCalled();
        if (boundary === 'missing') expect(f.window.document.getElementById('mes_stop')).toBeNull();
        f.window.dispatchEvent(new f.window.Event('pagehide'));
    });
    test.each(['pagehide', 'freeze', 'inactive', 'parent', 'root'])('Escape does not click swipe-left after synchronous Stop retirement through %s', async boundary => {
        let active = true;
        const f = await fixture({ isManagedBrowserActive: () => active }, false, [{ name: 'Ada', mes: 'Pending', swipe_id: 1, swipes: ['Saved'] }]);
        const form = f.window.document.createElement('form'); form.id = 'send_form';
        const stop = f.window.document.createElement('button'); stop.id = 'mes_stop'; stop.className = 'mes_stop'; stop.style.display = 'flex'; form.append(stop); f.window.document.body.append(form);
        Object.defineProperty(stop, 'offsetWidth', { value: 100 });
        const left = f.window.document.createElement('button'); left.className = 'swipe_left'; f.window.document.querySelector('#chat > .last_mes').append(left); const swipe = jest.fn(); left.addEventListener('click', swipe);
        f.window.jQuery(stop).on('click', () => {
            if (boundary === 'inactive') active = false;
            else if (boundary === 'parent') f.window.parent = {};
            else if (boundary === 'root') f.window.document.documentElement.replaceWith(f.window.document.createElement('html'));
            else f.window.dispatchEvent(new f.window.Event(boundary));
        });
        escapeEditor(f); await f.settle();
        expect(swipe).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled(); f.window.dispatchEvent(new f.window.Event('pagehide'));
    });
    test.each(['pagehide', 'freeze', 'inactive', 'parent', 'document', 'root'])('Escape save does not replay or refocus after awaited completion retires through %s', async boundary => {
        let active = true, finish, entered;
        const f = await fixture({ isManagedBrowserActive: () => active, getMessageEditSettings: () => ({ trimSpaces: true, autoSave: true }) }, false, reasoningRows());
        const started = new Promise(resolve => { entered = resolve; }); f.request.mockImplementation(() => { entered(); return new Promise(resolve => { finish = resolve; }); });
        const composer = f.window.document.createElement('textarea'); composer.id = 'send_textarea'; composer.focus = jest.fn(); f.window.document.body.append(composer);
        const main = await f.open(); main.value = 'Saved once'; escapeEditor(f); await started;
        expect(composer.focus).toHaveBeenCalledTimes(1);
        if (boundary === 'inactive') active = false;
        else if (boundary === 'parent') f.window.parent = {};
        else if (boundary === 'document') Object.defineProperty(f.window.document, 'defaultView', { value: {}, configurable: true });
        else if (boundary === 'root') f.window.document.documentElement.replaceWith(f.window.document.createElement('html'));
        else f.window.dispatchEvent(new f.window.Event(boundary));
        finish({ fresh: true, requiresReview: false }); await f.settle(); escapeEditor(f); await f.settle();
        expect(composer.focus).toHaveBeenCalledTimes(1); expect(f.request).toHaveBeenCalledTimes(1);
        f.window.dispatchEvent(new f.window.Event('pagehide'));
    });
    test.each(['pagehide', 'freeze', 'detach', 'renumber', 'inactive', 'generation', 'snapshot'])('closing and Escape cannot dismiss a stale %s reasoning owner', async boundary => {
        const active = { value: true }, f = await fixture({ isManagedBrowserActive: () => active.value }, false, reasoningRows());
        try {
            const input = await openReasoning(f), row = input.closest('.mes'); input.value = 'Copyable raw';
            if (boundary === 'detach') row.remove(); else if (boundary === 'renumber') row.setAttribute('mesid', '1'); else if (boundary === 'inactive') active.value = false;
            else if (boundary === 'generation') f.script.updateGenerationState({ isSendPress: true, isGroupGenerating: false }); else if (boundary === 'snapshot') f.script.updateChatMetadata({ changed: true }); else f.window.dispatchEvent(new f.window.Event(boundary));
            f.script.closeMessageEditor(); escapeEditor(f); await f.settle();
            expect(row.querySelector('.reasoning_edit_textarea')).toBe(input); expect(input.value).toBe('Copyable raw'); expect(f.request).not.toHaveBeenCalled(); expect(f.getRegexedString).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('pending then failed automatic Escape save keeps both drafts copyable and never replays', async () => {
        const f = await fixture({ getMessageEditSettings: () => ({ trimSpaces: true, autoSave: true }) }, false, reasoningRows()); let reject, entered;
        const started = new Promise(resolve => { entered = resolve; }); f.request.mockImplementation(() => { entered(); return new Promise((_resolve, fail) => { reject = fail; }); });
        try {
            const main = await f.open(), reasoning = f.window.document.querySelector('.reasoning_edit_textarea'); main.value = 'Copy main'; reasoning.value = 'Copy reasoning'; escapeEditor(f); await started;
            f.script.closeMessageEditor(); escapeEditor(f); await f.settle(); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBe(reasoning);
            reject(Error('unknown; do not replay')); await f.settle(); f.script.closeMessageEditor(); escapeEditor(f); await f.settle();
            expect(f.window.document.getElementById('curEditTextarea')).toBe(main); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBe(reasoning); expect(main.disabled).toBe(false); expect(reasoning.disabled).toBe(false);
            expect(f.request).toHaveBeenCalledTimes(1); expect(f.diagnostic).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['model', 'edited', '', undefined])('standalone reasoning saves raw spaces after macros then REASONING regex with old type=%p', async oldType => {
        const transforms = [], substituteParams = jest.fn(value => { transforms.push('macros'); return String(value ?? '').replace(/\{\{user\}\}/g, 'Owner'); });
        const getRegexedString = jest.fn((value, placement) => { transforms.push('regex'); return placement === 6 ? value.replace('Owner', 'Regex Owner') : value; });
        const f = await fixture({ browserMacros: { initialize: async () => {}, flush: async () => {}, getVariables: () => ({}), substituteParams }, editRegex: { getRegexedString, regex_placement: { USER_INPUT: 1, AI_OUTPUT: 2, SLASH_COMMAND: 3, REASONING: 6 } } }, false, reasoningRows({ reasoning_type: oldType })), before = f.script.chat, metadata = f.script.chat_metadata;
        const edited = jest.fn(), updated = jest.fn(); f.eventSource.on('message_edited', edited); f.eventSource.on('message_updated', updated);
        f.eventSource.on('message_reasoning_edited', id => {
            expect(id).toBe(0); f.order.push('reasoning-edited');
            expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull();
            expect(f.window.document.querySelector('.mes_reasoning').textContent).toBe('Display-only reasoning');
        });
        try {
            const input = await openReasoning(f); expect(input.value).toBe(before[0].extra.reasoning);
            input.value = '  Changed {{user}}  '; f.click('.mes_reasoning_edit_done'); await f.settle();
            const expected = { ...before[0], extra: { ...before[0].extra, reasoning: '  Changed Regex Owner  ', reasoning_type: oldType ? 'edited' : 'manual' } };
            expect(transforms).toEqual(['macros', 'regex']); expect(substituteParams).toHaveBeenCalledWith('  Changed {{user}}  ');
            expect(getRegexedString).toHaveBeenCalledWith('  Changed Owner  ', 6, { isEdit: true });
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: [expected, before[1]], metadata: { tainted: false, vendor: '保留' } }]]);
            expect(f.script.chat).toEqual([expected, before[1]]); expect(f.script.chat[1]).toBe(before[1]);
            expect(f.script.chat_metadata).toBe(metadata); expect(f.script.chat_metadata.tainted).toBe(false);
            expect(f.order).toEqual(['save', 'reasoning-edited']); expect(edited).not.toHaveBeenCalled(); expect(updated).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('reasoning equality is checked after macros but before edit regex and does not save or emit', async () => {
        const f = await fixture({}, false, reasoningRows({ reasoning: '  Owner  ' })), before = f.script.chat, edited = jest.fn();
        f.getRegexedString.mockImplementation(value => `${value} changed by regex`); f.eventSource.on('message_reasoning_edited', edited);
        try {
            const input = await openReasoning(f); input.value = '  {{user}}  '; f.click('.mes_reasoning_edit_done'); await f.settle();
            expect(f.script.chat).toBe(before); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull();
            expect(f.getRegexedString).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled(); expect(edited).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('reasoning cancel discards raw text without macro evaluation, regex, persistence or reasoning events', async () => {
        const substituteParams = jest.fn(value => value), f = await fixture({ browserMacros: { initialize: async () => {}, flush: async () => {}, getVariables: () => ({}), substituteParams } }, false, reasoningRows()), before = f.script.chat;
        const edited = jest.fn(); f.eventSource.on('message_reasoning_edited', edited);
        try {
            const input = await openReasoning(f); input.value = '{{incglobalvar::never}}'; f.click('.mes_reasoning_edit_cancel'); await f.settle();
            expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull(); expect(f.script.chat).toBe(before);
            expect(substituteParams).not.toHaveBeenCalled(); expect(f.getRegexedString).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled(); expect(edited).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([0, 1])('reasoning deletion awaits the source confirmation and preserves opaque fields confirm=%s', async decision => {
        const f = await fixture({}, false, reasoningRows()), before = f.script.chat, metadata = f.script.chat_metadata;
        let confirm, entered, finish;
        const confirmation = new Promise(resolve => { confirm = resolve; }), started = new Promise(resolve => { entered = resolve; });
        const popup = jest.spyOn(f.popup.Popup.show, 'confirm').mockReturnValue(confirmation);
        const deleted = jest.fn(id => { expect(id).toBe(0); f.order.push('reasoning-deleted'); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull(); });
        f.eventSource.on('message_reasoning_deleted', deleted);
        f.request.mockImplementation(() => { f.order.push('save'); entered(); return new Promise(resolve => { finish = resolve; }); });
        try {
            const input = await openReasoning(f); input.value = 'Keep until confirmed'; f.click('.mes_reasoning_delete'); f.click('.mes_reasoning_delete'); await f.settle();
            expect(popup).toHaveBeenCalledTimes(1); expect(popup).toHaveBeenCalledWith('Remove Reasoning', 'Are you sure you want to clear the reasoning?<br />Visible message contents will stay intact.');
            expect(f.request).not.toHaveBeenCalled(); expect(f.script.chat).toBe(before); confirm(decision);
            if (decision) {
                await started; expect(deleted).not.toHaveBeenCalled(); expect(f.window.document.querySelector('.mes_reasoning').textContent).toBe('Display-only reasoning');
                const { reasoning_type: _type, reasoning_duration: _duration, ...extra } = before[0].extra;
                const expected = { ...before[0], extra: { ...extra, reasoning: '' } };
                expect(f.request.mock.calls).toEqual([['chat.save', { messages: [expected, before[1]], metadata: { tainted: false, vendor: '保留' } }]]);
                finish({ fresh: true, requiresReview: false }); await f.settle();
                expect(f.script.chat).toEqual([expected, before[1]]); expect(f.order).toEqual(['save', 'reasoning-deleted']);
                expect(f.window.document.querySelector('.mes_reasoning').textContent).toBe('Display-only reasoning');
            } else {
                await f.settle(); expect(f.script.chat).toBe(before); expect(f.request).not.toHaveBeenCalled(); expect(deleted).not.toHaveBeenCalled();
                expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBe(input); expect(input.value).toBe('Keep until confirmed'); expect(input.disabled).toBe(false);
            }
            expect(f.script.chat_metadata).toBe(metadata); expect(f.getRegexedString).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { confirm(0); finish?.({ fresh: true, requiresReview: false }); popup.mockRestore(); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([{}, { reasoning_duration: 1234 }])('main edit can add absent or hidden reasoning through an unchanged conditional save %p', async extra => {
        const rows = [{ name: 'Ada', mes: 'Visible', extra: { vendor: '保留', ...extra } }], f = await fixture({}, false, rows), before = f.script.chat;
        const edited = jest.fn(); f.eventSource.on('message_reasoning_edited', edited);
        let finish, entered; const started = new Promise(resolve => { entered = resolve; });
        f.request.mockImplementation(() => { entered(); return new Promise(resolve => { finish = resolve; }); });
        try {
            const main = await f.open(); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull();
            expect(f.window.document.querySelector('.mes_edit_buttons .mes_edit_add_reasoning')).not.toBeNull();
            f.click('.mes_edit_buttons .mes_edit_add_reasoning'); await started;
            const input = f.window.document.querySelector('.reasoning_edit_textarea'), details = input.closest('.mes_reasoning_details');
            expect(input.value).toBe(''); expect(details.hidden).toBe(false); expect(details.hasAttribute('open')).toBe(true);
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: before, metadata: { tainted: false, vendor: '保留' } }]]);
            finish({ fresh: true, requiresReview: false }); await f.settle();
            expect(f.script.chat).toBe(before); expect(f.window.document.getElementById('curEditTextarea')).toBe(main); expect(input.disabled).toBe(false);
            f.click('.mes_edit_cancel'); await f.settle(); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull();
            expect(f.request).toHaveBeenCalledTimes(1); expect(f.getRegexedString).not.toHaveBeenCalled(); expect(edited).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { finish?.({ fresh: true, requiresReview: false }); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['model', ''])('reasoning auto-save applies raw regex without macros and cancel retains applied values old type=%p', async oldType => {
        const substituteParams = jest.fn(value => value), f = await fixture({ getMessageEditSettings: () => ({ trimSpaces: true, autoSave: true }), browserMacros: { initialize: async () => {}, flush: async () => {}, getVariables: () => ({}), substituteParams } }, false, reasoningRows({ reasoning_type: oldType })), before = f.script.chat, timers = new Map(); let next = 0;
        const setTimeout = f.window.setTimeout, clearTimeout = f.window.clearTimeout;
        f.window.setTimeout = (callback, delay, ...args) => delay === 1000 ? (timers.set(++next, { callback, delay }), next) : setTimeout(callback, delay, ...args);
        f.window.clearTimeout = id => timers.has(id) ? timers.delete(id) : clearTimeout(id);
        const edited = jest.fn(); f.eventSource.on('message_reasoning_edited', edited);
        f.getRegexedString.mockImplementation(value => value.replace('Last', 'Regex Last'));
        try {
            const input = await openReasoning(f); input.value = ' First '; input.dispatchEvent(new f.window.Event('input'));
            expect(f.script.chat[0].extra.reasoning_type).toBe(oldType ? 'edited' : 'manual');
            input.value = '  Last {{user}}  '; input.dispatchEvent(new f.window.Event('input'));
            expect(f.script.chat[0].extra.reasoning).toBe('  Regex Last {{user}}  ');
            expect(f.getRegexedString.mock.calls).toEqual([[' First ', 6, { isEdit: true }], ['  Last {{user}}  ', 6, { isEdit: true }]]);
            expect(substituteParams).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled(); expect(timers.size).toBe(1);
            f.click('.mes_reasoning_edit_cancel'); await f.settle(); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull();
            for (const timer of [...timers.values()]) timer.callback(); await f.settle();
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: [{ ...before[0], extra: { ...before[0].extra, reasoning: '  Regex Last {{user}}  ', reasoning_type: 'edited' } }, before[1]], metadata: { tainted: false, vendor: '保留' } }]]);
            expect(edited).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); f.window.setTimeout = setTimeout; f.window.clearTimeout = clearTimeout; }
    });
    test.each(['.mes_edit_done', '.mes_reasoning_edit_done'])('either Save serializes both same-row drafts once and emits reasoning only after unchanged receipt via %s', async save => {
        const f = await fixture({}, false, reasoningRows()), before = f.script.chat;
        let finish, entered; const started = new Promise(resolve => { entered = resolve; });
        f.request.mockImplementation(() => { f.order.push('save'); entered(); return new Promise(resolve => { finish = resolve; }); });
        f.eventSource.on('message_edited', id => { expect(id).toBe(0); f.order.push('edited'); f.script.chat[0].extra.hook = 'retained'; });
        f.eventSource.on('message_updated', id => { expect(id).toBe(0); f.order.push('updated'); });
        f.eventSource.on('message_reasoning_edited', id => { expect(id).toBe(0); f.order.push('reasoning-edited'); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull(); });
        try {
            const main = await f.open(), reasoning = f.window.document.querySelector('.reasoning_edit_textarea');
            expect(reasoning.value).toBe(before[0].extra.reasoning); main.value = '  Main {{user}}  '; reasoning.value = '  Reason {{user}}  ';
            f.click(save); await started; f.click(save); await f.settle();
            expect(f.request).toHaveBeenCalledTimes(1); expect(f.order).toEqual(['edited', 'updated', 'save']);
            expect(f.window.document.querySelector('.mes_reasoning').textContent).toBe('Display-only reasoning');
            const expected = { ...before[0], mes: 'Main Owner', swipes: ['Main Owner', 'Alternative'], extra: { ...before[0].extra, reasoning: '  Reason Owner  ', reasoning_type: 'edited', bias: null, hook: 'retained' } };
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: [expected, before[1]], metadata: { tainted: true, vendor: '保留' } }]]);
            finish({ fresh: true, requiresReview: false }); await f.settle();
            expect(f.order).toEqual(['edited', 'updated', 'save', 'reasoning-edited']); expect(f.script.chat).toEqual([expected, before[1]]);
            expect(f.window.document.getElementById('curEditTextarea')).toBeNull(); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { finish?.({ fresh: true, requiresReview: false }); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['main', 'reasoning'])('same-row %s Cancel respects ownership of the other draft', async cancel => {
        const f = await fixture({}, false, reasoningRows()), before = f.script.chat, edited = jest.fn(); f.eventSource.on('message_reasoning_edited', edited);
        try {
            const main = await f.open(), reasoning = f.window.document.querySelector('.reasoning_edit_textarea'); main.value = 'Main draft'; reasoning.value = '{{incglobalvar::never}}';
            f.click(cancel === 'main' ? '.mes_edit_cancel' : '.mes_reasoning_edit_cancel'); await f.settle();
            expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull(); expect(f.script.chat).toBe(before); expect(f.getRegexedString).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
            if (cancel === 'reasoning') {
                expect(f.window.document.getElementById('curEditTextarea')).toBe(main); expect(main.value).toBe('Main draft'); f.click('.mes_edit_done'); await f.settle();
                expect(f.request).toHaveBeenCalledTimes(1); expect(f.script.chat[0].extra.reasoning).toBe(before[0].extra.reasoning);
            } else expect(f.window.document.getElementById('curEditTextarea')).toBeNull();
            expect(edited).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['unknown', 'published', 'unverified'])('reasoning %s save restores the snapshot, retains raw draft and never redraws, emits or replays', async receipt => {
        const f = await fixture({}, false, reasoningRows({ reasoning_display_text: undefined })), before = f.script.chat, edited = jest.fn(); f.eventSource.on('message_reasoning_edited', edited);
        if (receipt === 'unknown') f.request.mockRejectedValueOnce(Error('unknown; inspect without replay'));
        else f.request.mockResolvedValueOnce(receipt === 'published' ? { fresh: true, requiresReview: true } : undefined);
        try {
            const input = await openReasoning(f), originalDisplay = f.window.document.querySelector('.mes_reasoning').textContent; input.value = '  Copy {{user}} {{incglobalvar::once}}  ';
            f.click('.mes_reasoning_edit_done'); await f.settle();
            expect(f.script.chat).toBe(before); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBe(input); expect(input.value).toBe('  Copy {{user}} {{incglobalvar::once}}  '); expect(input.disabled).toBe(false);
            expect(f.window.document.querySelector('.mes_reasoning').textContent).toBe(originalDisplay); expect(f.window.document.querySelector('.mes_reasoning_edit_done').disabled).toBe(true);
            f.click('.mes_reasoning_edit_done'); input.dispatchEvent(new f.window.Event('input')); await f.settle();
            expect(f.request).toHaveBeenCalledTimes(1); expect(f.diagnostic).toHaveBeenCalledTimes(1); expect(edited).not.toHaveBeenCalled();
            await expect(f.script.saveChatConditional()).rejects.toThrow(); expect(f.request).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['pagehide', 'freeze', 'detach', 'renumber', 'container', 'document', 'parent', 'inactive', 'generation', 'snapshot'].flatMap(boundary => ['confirmation', 'macro-flush'].map(stage => [boundary, stage])))('fences reasoning owner change %s during awaited %s', async (boundary, stage) => {
        let release, entered, block = false;
        const active = { value: true }, gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
        const f = await fixture({ isManagedBrowserActive: () => active.value, browserMacros: { initialize: async () => {}, getVariables: () => ({}), substituteParams: value => value ?? '', flush: async () => { if (block) { entered(); await gate; } } } }, false, reasoningRows()), before = f.script.chat;
        const popup = jest.spyOn(f.popup.Popup.show, 'confirm').mockImplementation(async () => { entered(); return await gate; });
        const edited = jest.fn(), deleted = jest.fn(); f.eventSource.on('message_reasoning_edited', edited); f.eventSource.on('message_reasoning_deleted', deleted);
        try {
            const input = await openReasoning(f), row = input.closest('.mes'), done = row.querySelector('.mes_reasoning_edit_done'); input.value = 'Copy fenced raw draft';
            if (stage === 'confirmation') f.click('.mes_reasoning_delete');
            else { block = true; f.click('.mes_reasoning_edit_done'); }
            await started;
            if (boundary === 'detach') row.remove();
            else if (boundary === 'renumber') row.setAttribute('mesid', '1');
            else if (boundary === 'container') { const replacement = f.window.document.createElement('div'); replacement.id = 'chat'; f.window.document.getElementById('chat').replaceWith(replacement); replacement.append(row); }
            else if (boundary === 'document') Object.defineProperty(f.window.document, 'defaultView', { value: {} });
            else if (boundary === 'parent') f.window.parent = {};
            else if (boundary === 'inactive') active.value = false;
            else if (boundary === 'generation') f.script.updateGenerationState({ isSendPress: true, isGroupGenerating: false });
            else if (boundary === 'snapshot') f.script.updateChatMetadata({ changed: true });
            else f.window.dispatchEvent(new f.window.Event(boundary));
            release(1); await f.settle();
            expect(f.request).not.toHaveBeenCalled(); expect(f.script.chat).toBe(before); expect(input.value).toBe('Copy fenced raw draft'); expect(edited).not.toHaveBeenCalled(); expect(deleted).not.toHaveBeenCalled(); expect(f.diagnostic).toHaveBeenCalledTimes(1);
            done.dispatchEvent(new f.window.Event('click')); await f.settle(); expect(f.request).not.toHaveBeenCalled();
        } finally { release(0); popup.mockRestore(); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('another row cannot replace an active reasoning draft and becomes editable only after cancel', async () => {
        const rows = reasoningRows(); rows[1].extra.reasoning = 'Sibling reasoning'; const f = await fixture({}, false, rows), before = f.script.chat;
        try {
            const input = await openReasoning(f); input.value = 'Keep first draft';
            await expect(f.script.messageEdit(1)).rejects.toThrow(/reasoning|finish|cancel/i);
            f.click('#chat > .mes[mesid="1"] .mes_reasoning_edit'); await f.settle();
            expect(f.window.document.querySelectorAll('.reasoning_edit_textarea')).toHaveLength(1); expect(input.value).toBe('Keep first draft'); expect(f.script.chat).toBe(before); expect(f.request).not.toHaveBeenCalled();
            f.click('#chat > .mes[mesid="0"] .mes_reasoning_edit_cancel'); await f.settle();
            const next = await f.open(1); expect(next.closest('.mes').getAttribute('mesid')).toBe('1'); expect(f.window.document.querySelector('.reasoning_edit_textarea').value).toBe('Sibling reasoning'); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['down', 'copy', 'delete'])('structural %s rejects rather than discarding an active reasoning draft', async action => {
        const f = await fixture({}, false, reasoningRows()), before = f.script.chat;
        try {
            const main = await f.open(), reasoning = f.window.document.querySelector('.reasoning_edit_textarea'); main.value = 'Main retained'; reasoning.value = 'Reasoning retained';
            f.click(`.mes_edit_${action}`); await f.settle();
            expect(f.request).not.toHaveBeenCalled(); expect(f.script.chat).toBe(before); expect(f.window.document.getElementById('curEditTextarea')).toBe(main);
            expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBe(reasoning); expect(main.value).toBe('Main retained'); expect(reasoning.value).toBe('Reasoning retained');
            await expect(f.script.deleteMessage(0)).rejects.toThrow(/reasoning|finish|cancel/i); await expect(f.script.deleteSwipe(1, 0)).rejects.toThrow(/reasoning|finish|cancel/i); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('main and reasoning auto-input share one trailing one-second save without expanding reasoning macros', async () => {
        const f = await fixture({ getMessageEditSettings: () => ({ trimSpaces: true, autoSave: true }) }, false, reasoningRows()), before = f.script.chat, timers = new Map(); let next = 0;
        const setTimeout = f.window.setTimeout, clearTimeout = f.window.clearTimeout;
        f.window.setTimeout = (callback, delay, ...args) => delay === 1000 ? (timers.set(++next, callback), next) : setTimeout(callback, delay, ...args);
        f.window.clearTimeout = id => timers.has(id) ? timers.delete(id) : clearTimeout(id);
        const edited = jest.fn(), reasoningEdited = jest.fn(); f.eventSource.on('message_edited', edited); f.eventSource.on('message_reasoning_edited', reasoningEdited);
        try {
            const main = await f.open(), reasoning = f.window.document.querySelector('.reasoning_edit_textarea');
            main.value = '  Main {{user}}  '; main.dispatchEvent(new f.window.Event('input'));
            reasoning.value = '  Reason {{user}}  '; reasoning.dispatchEvent(new f.window.Event('input'));
            expect(timers.size).toBe(1); expect(f.request).not.toHaveBeenCalled();
            expect(f.script.chat[0].mes).toBe('Main Owner'); expect(f.script.chat[0].extra.reasoning).toBe('  Reason {{user}}  ');
            f.click('.mes_edit_cancel'); await f.settle();
            expect(f.window.document.getElementById('curEditTextarea')).toBeNull(); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull();
            for (const callback of [...timers.values()]) callback(); await f.settle();
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: [{ ...before[0], mes: 'Main Owner', swipes: ['Main Owner', 'Alternative'], extra: { ...before[0].extra, bias: null, reasoning: '  Reason {{user}}  ', reasoning_type: 'edited' } }, before[1]], metadata: { tainted: true, vendor: '保留' } }]]);
            expect(edited).not.toHaveBeenCalled(); expect(reasoningEdited).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); f.window.setTimeout = setTimeout; f.window.clearTimeout = clearTimeout; }
    });
    test('standalone reasoning redraw and event await an unchanged save receipt', async () => {
        const f = await fixture({}, false, reasoningRows({ reasoning_display_text: undefined }));
        let finish, entered; const started = new Promise(resolve => { entered = resolve; });
        f.request.mockImplementation(() => { f.order.push('save'); entered(); return new Promise(resolve => { finish = resolve; }); });
        const edited = jest.fn(id => { expect(id).toBe(0); f.order.push('reasoning-edited'); expect(f.window.document.querySelector('.mes_reasoning').textContent).toBe('Saved reasoning'); });
        f.eventSource.on('message_reasoning_edited', edited);
        try {
            const input = await openReasoning(f), originalDisplay = f.window.document.querySelector('.mes_reasoning').textContent; input.value = 'Saved reasoning';
            f.click('.mes_reasoning_edit_done'); await started;
            expect(edited).not.toHaveBeenCalled(); expect(f.window.document.querySelector('.mes_reasoning').textContent).toBe(originalDisplay);
            f.click('.mes_reasoning_edit_done'); await f.settle(); expect(f.request).toHaveBeenCalledTimes(1);
            finish({ fresh: true, requiresReview: false }); await f.settle();
            expect(f.order).toEqual(['save', 'reasoning-edited']); expect(edited).toHaveBeenCalledTimes(1); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { finish?.({ fresh: true, requiresReview: false }); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['unknown', 'published'])('combined %s save preserves both copyable raw drafts without a reasoning event or replay', async receipt => {
        const f = await fixture({}, false, reasoningRows()), before = f.script.chat, edited = jest.fn(); f.eventSource.on('message_reasoning_edited', edited);
        if (receipt === 'unknown') f.request.mockRejectedValueOnce(Error('unknown; inspect without replay'));
        else f.request.mockResolvedValueOnce({ fresh: true, requiresReview: true });
        try {
            const main = await f.open(), reasoning = f.window.document.querySelector('.reasoning_edit_textarea'); main.value = '  Copy main {{user}}  '; reasoning.value = '  Copy reasoning {{user}}  ';
            f.click('.mes_reasoning_edit_done'); await f.settle();
            expect(f.script.chat).toBe(before); expect(f.window.document.getElementById('curEditTextarea')).toBe(main); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBe(reasoning);
            expect(main.value).toBe('  Copy main {{user}}  '); expect(reasoning.value).toBe('  Copy reasoning {{user}}  '); expect(main.disabled).toBe(false); expect(reasoning.disabled).toBe(false);
            expect(f.window.document.querySelector('.mes_edit_done').disabled).toBe(true); expect(f.window.document.querySelector('.mes_reasoning_edit_done').disabled).toBe(true);
            f.click('.mes_edit_done'); f.click('.mes_reasoning_edit_done'); f.click('.mes_edit_cancel'); await f.settle();
            expect(f.request).toHaveBeenCalledTimes(1); expect(edited).not.toHaveBeenCalled(); expect(f.diagnostic).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['delete', 'add'].flatMap(action => ['unknown', 'published', 'unverified'].map(receipt => [action, receipt])))('reasoning %s with %s receipt cannot redraw, emit or replay', async (action, receipt) => {
        const rows = action === 'delete' ? reasoningRows() : [{ name: 'Ada', mes: 'Visible', extra: { vendor: true, reasoning_duration: 1234 } }];
        const f = await fixture({}, false, rows), before = f.script.chat, edited = jest.fn(), deleted = jest.fn();
        const popup = jest.spyOn(f.popup.Popup.show, 'confirm').mockResolvedValue(1);
        f.eventSource.on('message_reasoning_edited', edited); f.eventSource.on('message_reasoning_deleted', deleted);
        if (receipt === 'unknown') f.request.mockRejectedValueOnce(Error('unknown; inspect without replay'));
        else f.request.mockResolvedValueOnce(receipt === 'published' ? { fresh: true, requiresReview: true } : undefined);
        try {
            if (action === 'add') await f.open(); else await openReasoning(f);
            const details = f.window.document.querySelector('.mes_reasoning_details'), originalDisplay = details.querySelector('.mes_reasoning').textContent;
            f.click(action === 'delete' ? '.mes_reasoning_delete' : '.mes_edit_buttons .mes_edit_add_reasoning'); await f.settle();
            expect(f.script.chat).toBe(before); expect(details.querySelector('.mes_reasoning').textContent).toBe(originalDisplay);
            const input = f.window.document.querySelector('.reasoning_edit_textarea'); expect(input).not.toBeNull(); expect(input.disabled).toBe(false);
            f.click(action === 'delete' ? '.mes_reasoning_delete' : '.mes_edit_buttons .mes_edit_add_reasoning'); f.click('.mes_reasoning_edit_done'); await f.settle();
            expect(f.request).toHaveBeenCalledTimes(1); expect(edited).not.toHaveBeenCalled(); expect(deleted).not.toHaveBeenCalled(); expect(f.diagnostic).toHaveBeenCalledTimes(1);
        } finally { popup.mockRestore(); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('uncertain reasoning auto-save restores the original snapshot and leaves the raw draft copyable without replay', async () => {
        const f = await fixture({ getMessageEditSettings: () => ({ trimSpaces: true, autoSave: true }) }, false, reasoningRows()), before = f.script.chat;
        const setTimeout = f.window.setTimeout, clearTimeout = f.window.clearTimeout, timers = new Map(); let next = 0;
        f.window.setTimeout = (callback, delay, ...args) => delay === 1000 ? (timers.set(++next, callback), next) : setTimeout(callback, delay, ...args);
        f.window.clearTimeout = id => timers.has(id) ? timers.delete(id) : clearTimeout(id);
        const edited = jest.fn(); f.eventSource.on('message_reasoning_edited', edited); f.request.mockRejectedValueOnce(Error('unknown; inspect without replay'));
        try {
            const input = await openReasoning(f); input.value = '  Copy raw {{user}}  '; input.dispatchEvent(new f.window.Event('input'));
            expect(f.script.chat[0].extra.reasoning).toBe(input.value);
            for (const callback of [...timers.values()]) callback(); timers.clear(); await f.settle();
            expect(f.script.chat).toBe(before); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBe(input); expect(input.value).toBe('  Copy raw {{user}}  '); expect(input.disabled).toBe(false);
            expect(f.window.document.querySelector('.mes_reasoning_edit_done').disabled).toBe(true);
            input.value = 'Copy newer draft'; input.dispatchEvent(new f.window.Event('input')); f.click('.mes_reasoning_edit_done'); await f.settle();
            for (const callback of [...timers.values()]) callback(); await f.settle();
            expect(f.script.chat).toBe(before); expect(f.request).toHaveBeenCalledTimes(1); expect(edited).not.toHaveBeenCalled(); expect(f.diagnostic).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); f.window.setTimeout = setTimeout; f.window.clearTimeout = clearTimeout; }
    });
    test('data approval is required for reasoning mutation on rendered rows', async () => {
        const f = await fixture({ browserDataEnabled: false }, false, reasoningRows()), before = f.script.chat;
        try {
            for (const control of f.window.document.querySelectorAll('#chat .mes_reasoning_edit, #chat .mes_reasoning_delete, #chat .mes_edit_add_reasoning')) control.dispatchEvent(new f.window.Event('click'));
            await f.settle(); expect(f.window.document.querySelector('.reasoning_edit_textarea')).toBeNull(); expect(f.script.chat).toBe(before); expect(f.request).not.toHaveBeenCalled();
            expect(Object.isFrozen(f.script.chat)).toBe(true);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([[false, false], [true, false], [false, true], [true, true]])('awaits target-only source edit and rendered update before group=%s initial=%s save', async (group, initial) => {
        const f = await fixture({}, group), source = f.script.chat;
        let release, entered;
        const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
        try {
            if (initial) await f.script.renderInitialChat([{ index: 0, isUser: false }, { index: 1, isUser: true }]);
            f.window.document.querySelector('.mes_edit').dispatchEvent(new f.window.Event('click')); await f.settle();
            const input = f.window.document.getElementById('curEditTextarea');
            expect(input.value).toBe('Raw {{user}}'); input.value = '  Edited {{user}}  ';
            f.eventSource.on('message_edited', async id => {
                expect(id).toBe(0); expect(Object.isFrozen(f.script.chat)).toBe(true); expect(f.script.chat[1]).toBe(source[1]);
                expect(Object.isFrozen(f.script.chat[0])).toBe(false); expect(f.script.chat[0].mes).toBe('Edited Owner');
                f.order.push('edited'); f.script.chat[0].mes += ' [hook]'; f.script.chat[0].extra.hook = 'once'; entered(); await gate;
            });
            f.eventSource.on('message_updated', id => {
                f.order.push('updated'); expect(id).toBe(0); expect(Object.isFrozen(f.script.chat[0])).toBe(true);
                expect(f.window.document.querySelector('#chat .mes_text').textContent).toBe('Edited Owner [hook]');
            });
            f.click('.mes_edit_done'); f.click('.mes_edit_done'); await started;
            expect(f.request).not.toHaveBeenCalled(); expect(f.script.chat_metadata.tainted).toBe(true);
            await expect(f.script.saveChatConditional()).rejects.toThrow('unfinished source message edit hook');
            await expect(f.script.clearChat()).rejects.toThrow('unfinished source message edit hook');
            release(); await f.settle();
            expect(f.order).toEqual(['edited', 'updated', 'save']);
            expect(f.getRegexedString).toHaveBeenCalledWith('  Edited {{user}}  ', 2, { characterOverride: 'Ada', isEdit: true });
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: [{ ...source[0], mes: 'Edited Owner [hook]', swipes: ['Edited Owner', 'Alternative'], extra: { vendor: '保留', bias: null, hook: 'once' } }, source[1]], metadata: { tainted: true, vendor: '保留' } }]]);
            expect(f.window.document.getElementById('curEditTextarea')).toBeNull(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { release(); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([true, false])('cancel restores raw display without processing or saving trim=%s', async trimSpaces => {
        const f = await fixture({ getMessageEditSettings: () => ({ trimSpaces, autoSave: false }) }), source = f.script.chat, updated = jest.fn();
        f.eventSource.on('message_updated', updated);
        try {
            const input = await f.open(); expect(input.value).toBe(trimSpaces ? 'Raw {{user}}' : '  Raw {{user}}  ');
            input.value = 'Discard {{incglobalvar::mustNotRun}}'; f.click('.mes_edit_cancel'); await f.settle();
            expect(f.window.document.getElementById('curEditTextarea')).toBeNull(); expect(f.script.chat).toBe(source);
            expect(f.window.document.querySelector('#chat .mes_text').textContent).toBe('  Raw {{user}}  ');
            expect(updated.mock.calls).toEqual([[0]]); expect(f.getRegexedString).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([[{ is_user: true }, 1, 'Ada'], [{ extra: { type: 'narrator' } }, 3, undefined], [{}, 2, 'Ada']])('uses source edit placement and bias for %p', async (fields, placement, characterOverride) => {
        const f = await fixture({}, false, [{ name: 'Ada', mes: 'Before', ...fields }]);
        try {
            const input = await f.open(); input.value = '  {{bias "choose"}} Text {{user}} {{leftover}}  '; f.click('.mes_edit_done'); await f.settle();
            const row = f.request.mock.calls[0][1].messages[0];
            expect(row.mes).toBe('Text Owner'); expect(row.extra.bias).toBe(placement === 2 ? null : ' choose');
            expect(f.getRegexedString).toHaveBeenCalledWith(input.value, placement, { characterOverride, isEdit: true });
            expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['clear', 'pagehide', 'freeze', 'detach', 'renumber', 'document', 'parent', 'inactive', 'generation'])('does not publish a late source hook after %s', async boundary => {
        const active = { value: true }, f = await fixture({ isManagedBrowserActive: () => active.value }), original = f.script.chat;
        let release, entered;
        const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
        f.eventSource.on('message_edited', async () => { entered(); await gate; });
        try {
            const input = await f.open(); input.value = 'Edited'; const row = input.closest('.mes'); f.click('.mes_edit_done'); await started;
            if (boundary === 'clear') {
                // clear is blocked while a hook owns its mutable target; retirement still cancels it.
                await expect(f.script.clearChat()).rejects.toThrow('unfinished source message edit hook'); f.window.dispatchEvent(new f.window.Event('pagehide'));
            } else if (boundary === 'detach') row.remove();
            else if (boundary === 'renumber') row.setAttribute('mesid', '1');
            else if (boundary === 'document') Object.defineProperty(f.window.document, 'defaultView', { value: {} });
            else if (boundary === 'parent') f.window.parent = {};
            else if (boundary === 'inactive') active.value = false;
            else if (boundary === 'generation') f.script.updateGenerationState({ isSendPress: true, isGroupGenerating: false });
            else f.window.dispatchEvent(new f.window.Event(boundary));
            release(); await f.settle(); expect(f.request).not.toHaveBeenCalled(); expect(f.script.chat).toBe(original); expect(f.diagnostic).toHaveBeenCalledTimes(1);
        } finally { release(); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['conflict', 'unknown; inspect without replay'])('preserves a failed draft and never resubmits %s', async reason => {
        const f = await fixture(), original = f.script.chat;
        f.request.mockRejectedValueOnce(Error(reason));
        try {
            const input = await f.open(); input.value = 'Unsaved draft'; f.click('.mes_edit_done'); await f.settle(); f.click('.mes_edit_done'); await f.settle();
            expect(f.request).toHaveBeenCalledTimes(1); expect(f.diagnostic).toHaveBeenCalledTimes(1); expect(f.script.chat).toBe(original);
            expect(f.window.document.getElementById('curEditTextarea').value).toBe('Unsaved draft'); expect(input.disabled).toBe(false);
            expect(f.window.document.querySelector('.mes_edit_done').disabled).toBe(true);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('auto-save processes input without edit hooks and coalesces through the source debounce', async () => {
        const f = await fixture({ getMessageEditSettings: () => ({ trimSpaces: false, autoSave: true }) }), timers = new Map(); let next = 0;
        const setTimeout = f.window.setTimeout, clearTimeout = f.window.clearTimeout;
        f.window.setTimeout = (callback, delay, ...args) => delay === 1000 ? (timers.set(++next, { callback, delay }), next) : setTimeout(callback, delay, ...args);
        f.window.clearTimeout = id => timers.has(id) ? timers.delete(id) : clearTimeout(id);
        const edited = jest.fn(); f.eventSource.on('message_edited', edited);
        try {
            const input = await f.open(); input.value = ' First '; input.dispatchEvent(new f.window.Event('input')); input.value = ' Last {{user}} '; input.dispatchEvent(new f.window.Event('input'));
            expect(f.request).not.toHaveBeenCalled(); expect(f.script.chat[0].mes).toBe(' Last Owner '); expect(Object.isFrozen(f.script.chat[0])).toBe(true);
            expect([...timers.values()].filter(timer => timer.delay === 1000)).toHaveLength(1);
            f.click('.mes_edit_cancel'); await f.settle();
            for (const timer of [...timers.values()]) if (timer.delay === 1000) timer.callback(); await f.settle();
            expect(f.request).toHaveBeenCalledTimes(1); expect(f.request.mock.calls[0][1].messages[0].mes).toBe(' Last Owner '); expect(edited).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); f.window.setTimeout = setTimeout; f.window.clearTimeout = clearTimeout; }
    });
    test('awaits MESSAGE_UPDATED and fences its late completion after retirement', async () => {
        const f = await fixture(); let release, entered;
        const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
        f.eventSource.on('message_updated', async () => { entered(); await gate; });
        try {
            const input = await f.open(); input.value = 'Edited'; f.click('.mes_edit_done'); await started;
            expect(f.request).not.toHaveBeenCalled(); await expect(f.script.saveChatConditional()).rejects.toThrow('unfinished source message edit hook');
            f.window.dispatchEvent(new f.window.Event('pagehide')); release(); await f.settle();
            expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).toHaveBeenCalledTimes(1);
        } finally { release(); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('rechecks the mounted editor after an awaited macro flush before saving', async () => {
        let release, entered, block = false;
        const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
        const f = await fixture({ browserMacros: { initialize: async () => {}, getVariables: () => ({}), substituteParams: value => value ?? '', flush: async () => { if (block) { entered(); await gate; } } } });
        try {
            const input = await f.open(); input.value = 'Edited'; block = true; f.click('.mes_edit_done'); await started;
            input.closest('.mes')?.remove(); f.window.document.querySelector('#chat > .mes')?.remove();
            release(); await f.settle(); expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).toHaveBeenCalledTimes(1);
        } finally { release(); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('finishes the current draft before opening another row after an unchanged receipt', async () => {
        const f = await fixture();
        try {
            const input = await f.open(); input.value = 'First edit'; await f.script.messageEdit(1);
            expect(f.request).toHaveBeenCalledTimes(1); expect(f.request.mock.calls[0][1].messages[0].mes).toBe('First edit');
            expect(f.window.document.getElementById('curEditTextarea').closest('.mes').getAttribute('mesid')).toBe('1');
            expect(f.window.document.getElementById('curEditTextarea').value).toBe('Sibling'); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('does not discard an open editor through redraw', async () => {
        const f = await fixture();
        try {
            const input = await f.open(); input.value = 'Retained draft';
            await expect(f.script.printMessages()).rejects.toThrow('source message editor is active');
            expect(f.window.document.getElementById('curEditTextarea')).toBe(input); expect(f.request).not.toHaveBeenCalled();
            f.click('.mes_edit_cancel'); await f.settle(); await expect(f.script.printMessages()).resolves.toBeUndefined();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([[false, 0, 1], [false, 1, -1], [true, 0, 1], [true, 1, -1]])('moves stored rows without applying the draft group=%s id=%s offset=%s', async (group, id, offset) => {
        const f = await fixture({}, group), before = f.script.chat, metadata = f.script.chat_metadata, edited = jest.fn(), updated = jest.fn();
        f.eventSource.on('message_edited', edited); f.eventSource.on('message_updated', updated);
        try {
            const input = await f.open(id), row = input.closest('.mes'), other = row[offset === 1 ? 'nextElementSibling' : 'previousElementSibling'];
            input.value = '  Draft {{incglobalvar::never}} {{user}}  ';
            f.click(offset === 1 ? '.mes_edit_down' : '.mes_edit_up'); await f.settle();
            const expected = [before[1], before[0]];
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: expected, metadata: { tainted: false, vendor: '保留' } }]]);
            expect(f.script.chat).toEqual(expected); expect(f.script.chat[1 - id]).toBe(before[id]); expect(Object.isFrozen(f.script.chat)).toBe(true);
            expect(f.script.chat_metadata).toBe(metadata); expect(f.script.chat_metadata.tainted).toBe(false);
            expect([...f.window.document.querySelectorAll('#chat > .mes')]).toEqual(id === 0 ? [other, row] : [row, other]);
            expect(row.getAttribute('mesid')).toBe(String(1 - id)); expect(row.querySelector('.mesIDDisplay').textContent).toBe(`#${1 - id}`);
            expect(row.classList.contains('last_mes')).toBe(id === 0); expect(other.classList.contains('last_mes')).toBe(id === 1);
            expect(f.window.document.getElementById('curEditTextarea')).toBe(input); expect(input.value).toBe('  Draft {{incglobalvar::never}} {{user}}  '); expect(input.disabled).toBe(false);
            expect(f.window.document.querySelector('.mes_edit_up').disabled).toBe(id === 1); expect(f.window.document.querySelector('.mes_edit_down').disabled).toBe(id === 0);
            expect(f.getRegexedString).not.toHaveBeenCalled(); expect(edited).not.toHaveBeenCalled(); expect(updated).not.toHaveBeenCalled();
            f.click('.mes_edit_cancel'); await f.settle(); expect(updated.mock.calls).toEqual([[1 - id]]);
            expect(f.request).toHaveBeenCalledTimes(1); expect(f.script.chat).toEqual(expected);
            other.querySelector('.mes_edit').dispatchEvent(new f.window.Event('click')); await f.settle();
            expect(f.window.document.getElementById('curEditTextarea').closest('.mes')).toBe(other); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('completion after an unchanged move edits the new index without losing the stored swap', async () => {
        const f = await fixture(), before = f.script.chat, edited = jest.fn(); f.eventSource.on('message_edited', edited);
        try {
            const input = await f.open(); input.value = 'Moved {{user}}'; f.click('.mes_edit_down'); await f.settle();
            f.click('.mes_edit_done'); await f.settle();
            expect(edited.mock.calls).toEqual([[1]]); expect(f.request.mock.calls.map(call => call[0])).toEqual(['chat.save', 'chat.save']);
            expect(f.request.mock.calls[1][1].messages).toEqual([before[1], { ...before[0], mes: 'Moved Owner', swipes: ['Moved Owner', 'Alternative'], extra: { vendor: '保留', bias: null } }]);
            expect(f.request.mock.calls[1][1].metadata).toEqual({ tainted: true, vendor: '保留' }); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('a conflicting move restores both rows without replaying', async () => {
        const f = await fixture(), before = f.script.chat; f.request.mockRejectedValueOnce(Error('conflict'));
        try {
            const input = await f.open(1), row = input.closest('.mes'); input.value = 'Conflict draft';
            f.click('.mes_edit_up'); await f.settle(); f.click('.mes_edit_up'); await f.settle();
            expect(f.script.chat).toBe(before); expect([...f.window.document.querySelectorAll('#chat > .mes')].map(el => el.getAttribute('mesid'))).toEqual(['0', '1']);
            expect(row.classList.contains('last_mes')).toBe(true); expect(row.querySelector('.mesIDDisplay').textContent).toBe('#1');
            expect(input.value).toBe('Conflict draft'); expect(input.disabled).toBe(false); expect(f.request).toHaveBeenCalledTimes(1); expect(f.diagnostic).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('moves an already auto-saved edit without dropping its staged canonical snapshot', async () => {
        const f = await fixture({ getMessageEditSettings: () => ({ trimSpaces: true, autoSave: true }) });
        try {
            const input = await f.open(); input.value = '  Autosaved {{user}}  '; input.dispatchEvent(new f.window.Event('input'));
            const edited = f.script.chat[0], sibling = f.script.chat[1];
            expect(edited.mes).toBe('Autosaved Owner'); expect(f.script.chat_metadata.tainted).toBe(true);
            f.click('.mes_edit_down'); await f.settle();
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: [sibling, edited], metadata: { tainted: true, vendor: '保留' } }]]);
            expect(f.request).toHaveBeenCalledTimes(1); expect(f.script.chat.map(message => message.mes)).toEqual(['Sibling', 'Autosaved Owner']);
            expect(f.script.chat_metadata.tainted).toBe(true); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('a pending move is single-flight and retains the draft after an unknown receipt', async () => {
        const f = await fixture(), before = f.script.chat; let reject, entered;
        const started = new Promise(resolve => { entered = resolve; });
        f.request.mockImplementation(() => { entered(); return new Promise((_resolve, fail) => { reject = fail; }); });
        try {
            const input = await f.open(), row = input.closest('.mes'); input.value = 'Copy this failed draft';
            f.click('.mes_edit_down'); await started;
            expect(input.disabled).toBe(true); expect([...f.window.document.querySelectorAll('.mes_edit_buttons button')].every(button => button.disabled)).toBe(true);
            f.click('.mes_edit_up'); f.click('.mes_edit_down'); f.click('.mes_edit_done'); f.click('.mes_edit_cancel'); await f.settle();
            expect(f.request).toHaveBeenCalledTimes(1); reject(Error('unknown; inspect without replay')); await f.settle();
            expect(f.script.chat).toBe(before); expect(row.getAttribute('mesid')).toBe('0'); expect(row).toBe(f.window.document.querySelector('#chat > .mes'));
            expect(row.querySelector('.mesIDDisplay').textContent).toBe('#0'); expect(row.classList.contains('last_mes')).toBe(false);
            expect(input.value).toBe('Copy this failed draft'); expect(input.disabled).toBe(false);
            expect([...f.window.document.querySelectorAll('.mes_edit_buttons button')].every(button => button.disabled)).toBe(true);
            f.click('.mes_edit_down'); f.click('.mes_edit_done'); await f.settle(); expect(f.request).toHaveBeenCalledTimes(1); expect(f.diagnostic).toHaveBeenCalledTimes(1);
        } finally { reject?.(Error('closed')); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['pagehide', 'freeze', 'target-detach', 'target-renumber', 'row-detach', 'document', 'parent', 'inactive', 'generation'])('fences a move during macro flush after %s', async boundary => {
        let release, entered, block = false;
        const active = { value: true }, gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
        const f = await fixture({ isManagedBrowserActive: () => active.value, browserMacros: { initialize: async () => {}, getVariables: () => ({}), substituteParams: value => value ?? '', flush: async () => { if (block) { entered(); await gate; } } } });
        const before = f.script.chat;
        try {
            const input = await f.open(), row = input.closest('.mes'), other = row.nextElementSibling, moveDown = row.querySelector('.mes_edit_down'); input.value = 'Preserved draft'; block = true;
            f.click('.mes_edit_down'); await started;
            if (boundary === 'target-detach') other.remove();
            else if (boundary === 'target-renumber') other.setAttribute('mesid', '99');
            else if (boundary === 'row-detach') row.remove();
            else if (boundary === 'document') Object.defineProperty(f.window.document, 'defaultView', { value: {} });
            else if (boundary === 'parent') f.window.parent = {};
            else if (boundary === 'inactive') active.value = false;
            else if (boundary === 'generation') f.script.updateGenerationState({ isSendPress: true, isGroupGenerating: false });
            else f.window.dispatchEvent(new f.window.Event(boundary));
            release(); await f.settle(); expect(f.request).not.toHaveBeenCalled(); expect(f.script.chat).toBe(before); expect(f.diagnostic).toHaveBeenCalledTimes(1);
            expect(input.value).toBe('Preserved draft');
            moveDown.dispatchEvent(new f.window.Event('click')); await f.settle(); expect(f.request).not.toHaveBeenCalled();
        } finally { release(); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['first', 'last', 'missing', 'nonadjacent'])('does not save an unavailable adjacent move at %s', async boundary => {
        const f = await fixture();
        try {
            const input = await f.open(boundary === 'last' ? 1 : 0), row = input.closest('.mes');
            if (boundary === 'missing') row.nextElementSibling.remove();
            if (boundary === 'nonadjacent') row.after(f.window.document.createElement('div'));
            f.click(boundary === 'first' ? '.mes_edit_up' : '.mes_edit_down'); await f.settle();
            expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled(); expect(f.window.document.getElementById('curEditTextarea')).toBe(input);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([[false, true], [true, false]])('copies the raw draft and opaque swipe fields group=%s trim=%s', async (group, trimSpaces) => {
        const popup = { POPUP_TYPE: { CONFIRM: 2 }, callGenericPopup: jest.fn(async () => 1) };
        const f = await fixture({ popup, getMessageEditSettings: () => ({ trimSpaces, autoSave: false }) }, group), before = f.script.chat;
        try {
            const input = await f.open(); input.value = '  Draft {{user}}  ';
            f.click('.mes_edit_copy'); f.click('.mes_edit_copy'); await f.settle();
            const copy = f.script.chat[1];
            expect(copy).toEqual({ ...before[0], mes: trimSpaces ? 'Draft {{user}}' : input.value, send_date: expect.any(Number) });
            expect(copy).not.toBe(before[0]); expect(copy.swipes).not.toBe(before[0].swipes);
            expect(f.script.chat[0]).toBe(before[0]); expect(f.script.chat[2]).toBe(before[1]);
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: [before[0], copy, before[1]], metadata: { tainted: false, vendor: '保留' } }]]);
            expect([...f.window.document.querySelectorAll('#chat > .mes')].map(row => row.getAttribute('mesid'))).toEqual(['0', '1', '2']);
            expect(f.window.document.querySelector('#chat > .mes.last_mes').getAttribute('mesid')).toBe('2');
            expect(f.window.document.getElementById('curEditTextarea')).toBe(input); expect(input.disabled).toBe(false);
            expect(f.getRegexedString).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('cancelled copy keeps the editor and stored chat unchanged', async () => {
        const f = await fixture({ popup: { POPUP_TYPE: { CONFIRM: 2 }, callGenericPopup: async () => 0 } }), before = f.script.chat;
        try {
            const input = await f.open(); input.value = 'Keep draft'; f.click('.mes_edit_copy'); await f.settle();
            expect(f.script.chat).toBe(before); expect(f.request).not.toHaveBeenCalled(); expect(input.value).toBe('Keep draft');
            expect(f.window.document.querySelector('.mes_edit_copy').disabled).toBe(false); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('unknown copy restores rows and retains the draft without replay', async () => {
        const f = await fixture({ popup: { POPUP_TYPE: { CONFIRM: 2 }, callGenericPopup: async () => 1 } }), before = f.script.chat;
        f.request.mockRejectedValueOnce(Error('unknown'));
        try {
            const input = await f.open(); input.value = 'Keep failed draft'; f.click('.mes_edit_copy'); await f.settle();
            f.click('.mes_edit_copy'); await f.settle();
            expect(f.script.chat).toBe(before); expect(f.request).toHaveBeenCalledTimes(1); expect(f.diagnostic).toHaveBeenCalledTimes(1);
            expect(input.value).toBe('Keep failed draft'); expect(input.disabled).toBe(false);
            expect([...f.window.document.querySelectorAll('#chat > .mes')].map(row => row.getAttribute('mesid'))).toEqual(['0', '1']);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('copy confirmation cannot publish after retirement', async () => {
        let release; const confirmation = new Promise(resolve => { release = resolve; });
        const f = await fixture({ popup: { POPUP_TYPE: { CONFIRM: 2 }, callGenericPopup: () => confirmation } }), before = f.script.chat;
        try {
            await f.open(); f.click('.mes_edit_copy'); f.window.dispatchEvent(new f.window.Event('pagehide')); release(1); await f.settle();
            expect(f.script.chat).toBe(before); expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).toHaveBeenCalledTimes(1);
        } finally { release(0); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([false, true])('deletes an assistant and its preceding tool rows without applying the draft group=%s', async group => {
        const popup = { POPUP_TYPE: { CONFIRM: 2 }, POPUP_RESULT: { AFFIRMATIVE: 1 }, callGenericPopup: jest.fn(async () => 1) };
        const rows = [{ name: 'Owner', mes: 'Keep', is_user: true }, { name: 'Tool', mes: 'Call', is_system: true, extra: { tool_invocations: [] } }, { name: 'Ada', mes: 'Reply' }, { name: 'Owner', mes: 'Tail', is_user: true }];
        const f = await fixture({ popup, events: { MESSAGE_DELETED: 'deleted' } }, group, rows), before = f.script.chat;
        f.eventSource.on('deleted', async length => {
            f.order.push(`deleted:${length}`); expect(f.script.chat).toEqual([before[0], before[3]]);
            expect([...f.window.document.querySelectorAll('#chat > .mes')].map(row => row.getAttribute('mesid'))).toEqual(['0', '1']);
            await expect(f.script.saveChatConditional()).rejects.toThrow('unfinished source message edit hook');
        });
        try {
            const input = await f.open(2); input.value = '{{incglobalvar::never}}'; f.click('.mes_edit_delete'); f.click('.mes_edit_delete'); await f.settle();
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: [before[0], before[3]], metadata: { tainted: true, vendor: '保留' } }]]);
            expect(f.order).toEqual(['deleted:2', 'save']); expect(f.window.document.getElementById('curEditTextarea')).toBeNull();
            expect(f.getRegexedString).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([0, 1])('deletes the selected final swipe and loads its neighbor selected=%s', async swipeId => {
        const popup = { POPUP_TYPE: { CONFIRM: 2 }, POPUP_RESULT: { AFFIRMATIVE: 1 }, callGenericPopup: jest.fn(async () => 1) };
        const rows = [{ name: 'Ada', mes: ['First', 'Second'][swipeId], swipe_id: swipeId, swipes: ['First', 'Second'], swipe_info: [{ send_date: 10, extra: { reasoning: 'A' } }, { send_date: 20, extra: { reasoning: 'B' } }], extra: { stale: true }, opaque: 'keep' }];
        const f = await fixture({ popup, events: { MESSAGE_SWIPE_DELETED: 'swipe-deleted', MESSAGE_SWIPED: 'swiped' } }, false, rows);
        f.eventSource.on('swipe-deleted', async value => { expect(value).toEqual({ messageId: 0, swipeId, newSwipeId: 0 }); f.order.push('deleted'); });
        f.eventSource.on('swiped', id => { expect(id).toBe(0); f.order.push('swiped'); });
        try {
            const input = await f.open(); input.value = 'Discarded draft'; f.click('.mes_edit_delete'); await f.settle();
            const expected = { ...rows[0], swipe_id: 0, swipes: [rows[0].swipes[1 - swipeId]], swipe_info: [rows[0].swipe_info[1 - swipeId]], mes: rows[0].swipes[1 - swipeId], send_date: rows[0].swipe_info[1 - swipeId].send_date, extra: rows[0].swipe_info[1 - swipeId].extra };
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: [expected], metadata: { tainted: true, vendor: '保留' } }]]);
            expect(f.order).toEqual(['deleted', 'swiped', 'save']); expect(f.window.document.querySelector('.mes_text').textContent).toBe(expected.mes);
            expect(f.window.document.getElementById('curEditTextarea')).toBeNull(); expect(f.diagnostic).not.toHaveBeenCalled();
            expect(popup.callGenericPopup.mock.calls[0][3]).toMatchObject({ okButton: 'Delete Swipe', customButtons: ['Delete Message'] });
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([false, true])('whole-message deletion bypasses the swipe branch when confirmDelete=%s', async confirmDelete => {
        const popup = { POPUP_TYPE: { CONFIRM: 2 }, POPUP_RESULT: { AFFIRMATIVE: 1 }, callGenericPopup: jest.fn(async () => 1001) };
        const f = await fixture({ popup, getMessageEditSettings: () => ({ trimSpaces: true, autoSave: false, confirmDelete }), events: { MESSAGE_DELETED: 'deleted' } }, false, [{ name: 'Ada', mes: 'First', swipe_id: 0, swipes: ['First', 'Second'] }]);
        try {
            await f.open(); f.click('.mes_edit_delete'); await f.settle();
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: [], metadata: { tainted: true, vendor: '保留' } }]]);
            expect(popup.callGenericPopup).toHaveBeenCalledTimes(confirmDelete ? 1 : 0); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('cancelled deletion leaves the draft untouched', async () => {
        const f = await fixture({ popup: { POPUP_TYPE: { CONFIRM: 2 }, callGenericPopup: async () => 0 } }), before = f.script.chat;
        try {
            const input = await f.open(); input.value = 'Keep'; f.click('.mes_edit_delete'); await f.settle();
            expect(f.script.chat).toBe(before); expect(f.request).not.toHaveBeenCalled(); expect(input.value).toBe('Keep'); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['unknown', 'retired'])('failed deletion restores rows and never replays after %s', async failure => {
        const f = await fixture({ popup: { POPUP_TYPE: { CONFIRM: 2 }, callGenericPopup: async () => 1 }, events: { MESSAGE_DELETED: 'deleted' } }), before = f.script.chat;
        if (failure === 'unknown') f.request.mockRejectedValueOnce(Error('unknown'));
        else f.eventSource.on('deleted', async () => { f.window.dispatchEvent(new f.window.Event('pagehide')); });
        try {
            const input = await f.open(); input.value = 'Retained draft'; f.click('.mes_edit_delete'); await f.settle();
            expect(f.script.chat).toBe(before); expect(f.request).toHaveBeenCalledTimes(failure === 'unknown' ? 1 : 0); expect(f.diagnostic).toHaveBeenCalledTimes(1);
            expect(input.value).toBe('Retained draft');
            if (failure !== 'retired') {
                expect([...f.window.document.querySelectorAll('#chat > .mes')].map(row => row.getAttribute('mesid'))).toEqual(['0', '1']);
                f.click('.mes_edit_delete'); await f.settle(); expect(f.diagnostic).toHaveBeenCalledTimes(1);
            }
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('unknown swipe deletion restores the original row, alternatives and draft', async () => {
        const f = await fixture({ popup: { POPUP_TYPE: { CONFIRM: 2 }, POPUP_RESULT: { AFFIRMATIVE: 1 }, callGenericPopup: async () => 1 }, events: { MESSAGE_SWIPE_DELETED: 'deleted', MESSAGE_SWIPED: 'swiped' } }, false, [{ name: 'Ada', mes: 'First', swipe_id: 0, swipes: ['First', 'Second'], extra: { opaque: true } }]), before = f.script.chat;
        f.request.mockRejectedValueOnce(Error('unknown'));
        try {
            const input = await f.open(), row = input.closest('.mes'); input.value = 'Preserved draft';
            f.click('.mes_edit_delete'); await f.settle();
            expect(f.script.chat).toBe(before); expect(f.window.document.querySelector('#chat > .mes')).toBe(row);
            expect(f.window.document.getElementById('curEditTextarea')).toBe(input); expect(input.value).toBe('Preserved draft');
            expect(f.request).toHaveBeenCalledTimes(1); expect(f.diagnostic).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('a source listener rejection is diagnosed without aborting the awaited deletion', async () => {
        const f = await fixture({ popup: { POPUP_TYPE: { CONFIRM: 2 }, callGenericPopup: async () => 1 }, events: { MESSAGE_DELETED: 'deleted' } });
        f.eventSource.on('deleted', async () => { throw Error('listener failed'); });
        try {
            await f.open(); f.click('.mes_edit_delete'); await f.settle();
            expect(f.request).toHaveBeenCalledTimes(1); expect(f.script.chat.map(row => row.mes)).toEqual(['Sibling']); expect(f.diagnostic).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('source slash-command click skips confirmation and deletes the entire final multi-swipe row', async () => {
        const popup = { POPUP_TYPE: { CONFIRM: 2 }, callGenericPopup: jest.fn() };
        const f = await fixture({ popup, events: { MESSAGE_DELETED: 'deleted' } }, false, [{ name: 'Ada', mes: 'First', swipe_id: 0, swipes: ['First', 'Second'] }]);
        try {
            await f.open(); f.window.jQuery(f.window.document.querySelector('.mes_edit_delete')).trigger('click', [{ fromSlashCommand: true }]); await f.settle();
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: [], metadata: { tainted: true, vendor: '保留' } }]]);
            expect(popup.callGenericPopup).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([false, true])('exported deletion can retain preceding tool rows without opening an editor group=%s', async group => {
        const rows = [{ name: 'Tool', mes: 'Call', is_system: true, extra: { tool_invocations: [] } }, { name: 'Ada', mes: 'Reply' }, { name: 'Owner', mes: 'Tail', is_user: true }];
        const f = await fixture({ events: { MESSAGE_DELETED: 'deleted' } }, group, rows);
        try {
            await f.script.deleteMessage(1, undefined, false, false);
            expect(f.script.chat.map(row => row.mes)).toEqual(['Call', 'Tail']);
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: [rows[0], rows[2]], metadata: { tainted: true, vendor: '保留' } }]]);
            expect(f.window.document.getElementById('curEditTextarea')).toBeNull(); expect(f.getRegexedString).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    const pickerRows = () => [{ name: 'Ada', mes: 'Live {{user}}', swipe_id: 0, swipes: ['Stored {{user}}', 'Alternative {{user}}'], send_date: 10, gen_started: 11, gen_finished: 12, swipe_info: [{ extra: { stale: true } }, { send_date: 20, gen_started: 21, gen_finished: 22, extra: { reasoning: 'Thought', opaque: '保留', token_count: 7 } }], extra: { current: true }, opaque: { keep: true } }];
    const showPicker = async f => {
        f.window.HTMLElement.prototype.showModal = function () { this.open = true; };
        f.window.HTMLElement.prototype.close = function () { this.open = false; };
        f.window.document.querySelector('.swipes-counter').dispatchEvent(new f.window.Event('click', { bubbles: true })); await f.settle();
        return f.popup.Popup.util.popups.at(-1);
    };
    test.each([false, true])('source picker queries stay read-only and separate historical inspection from jumping group=%s', async group => {
        const rows = [...pickerRows(), { name: 'Owner', mes: 'User', is_user: true, swipes: ['A', 'B'] }, { ...pickerRows()[0], extra: { isSmallSys: true } }, { ...pickerRows()[0], extra: { swipeable: false } }, ...pickerRows()];
        const f = await fixture({}, group, rows), before = f.script.chat, picker = f.script.swipePickerModule;
        try {
            expect(picker.canOpenSwipePickerForMessage(0)).toBe(true); expect(picker.canJumpToSwipeForMessage(0)).toBe(false);
            expect(picker.canOpenSwipePickerForMessage(4)).toBe(true); expect(picker.canJumpToSwipeForMessage(4)).toBe(true);
            for (const id of [-1, 1, 2, 3, 5, NaN, 0.5]) { expect(picker.canOpenSwipePickerForMessage(id)).toBe(false); expect(picker.canJumpToSwipeForMessage(id)).toBe(false); }
            f.script.updateGenerationState({ isSendPress: true, isGroupGenerating: false });
            expect(picker.canOpenSwipePickerForMessage(4)).toBe(true); expect(picker.canJumpToSwipeForMessage(4)).toBe(false);
            f.script.updateGenerationState({ isSendPress: false, isGroupGenerating: false });
            await f.open(0); expect(picker.canJumpToSwipeForMessage(4)).toBe(false);
            f.script.closeMessageEditor(); await f.settle(); expect(picker.canJumpToSwipeForMessage(4)).toBe(true);
            expect(f.script.chat).toBe(before); expect(f.script.chat[0].swipes[0]).toBe('Stored {{user}}'); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['no-data', 'inactive', 'pagehide'])('source picker entry points cannot revive %s owners', async boundary => {
        const active = { value: true }, f = await fixture({ browserDataEnabled: boundary !== 'no-data', isManagedBrowserActive: () => active.value }, false, pickerRows()), picker = f.script.swipePickerModule;
        try {
            if (boundary === 'inactive') active.value = false; else if (boundary === 'pagehide') f.window.dispatchEvent(new f.window.Event('pagehide'));
            expect(picker.canOpenSwipePickerForMessage(0)).toBe(false); expect(picker.canJumpToSwipeForMessage(0)).toBe(false);
            expect(() => picker.initSwipePicker()).toThrow('not active'); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('repeated source picker initialization opens only one dialog and does not duplicate save listeners', async () => {
        const f = await fixture({}, false, pickerRows());
        try {
            f.script.swipePickerModule.initSwipePicker(); f.script.swipePickerModule.initSwipePicker();
            const popup = await showPicker(f); expect(f.popup.Popup.util.popups).toEqual([popup]);
            popup.dlg.querySelector('#swipe-picker-swipe-id').value = '2'; await popup.completeAffirmative(); await f.settle();
            expect(f.request).toHaveBeenCalledTimes(1); expect(f.script.chat[0].swipe_id).toBe(1); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['touchend', 'touchmove', 'touchcancel', 'pagehide', 'freeze', 'reinitialize', 'snapshot', 'detach', 'generation'])('mobile swipe hold cannot open after %s', async boundary => {
        const f = await fixture({ getIsMobile: () => true }, false, pickerRows()), timers = new Map(), original = f.window.setTimeout, clear = f.window.clearTimeout;
        f.window.setTimeout = (callback, delay, ...args) => delay === 500 ? (timers.set(1, callback), 1) : original(callback, delay, ...args);
        f.window.clearTimeout = id => timers.has(id) ? timers.delete(id) : clear(id);
        try {
            const control = f.window.document.querySelector('.swipes-counter');
            control.dispatchEvent(new f.window.Event('click', { bubbles: true })); await f.settle(); expect(f.popup.Popup.util.popups).toHaveLength(0);
            control.dispatchEvent(new f.window.Event('touchstart', { bubbles: true, cancelable: true })); expect(timers.size).toBe(1);
            if (boundary === 'pagehide' || boundary === 'freeze') f.window.dispatchEvent(new f.window.Event(boundary));
            else if (boundary === 'reinitialize') f.script.swipePickerModule.initSwipePicker();
            else if (boundary === 'snapshot') f.script.updateChatMetadata({ changed: true });
            else if (boundary === 'detach') control.closest('.mes').remove();
            else if (boundary === 'generation') f.script.updateGenerationState({ isSendPress: true, isGroupGenerating: false });
            else control.dispatchEvent(new f.window.Event(boundary, { bubbles: true }));
            for (const callback of timers.values()) callback(); timers.clear(); await f.settle();
            expect(f.popup.Popup.util.popups).toHaveLength(0); expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); f.window.setTimeout = original; f.window.clearTimeout = clear; }
    });
    test('mobile counter hold opens once, suppresses its synthetic click and retains keyboard access', async () => {
        const f = await fixture({ getIsMobile: () => true }, false, pickerRows()), timers = new Map(), original = f.window.setTimeout, clear = f.window.clearTimeout;
        f.window.setTimeout = (callback, delay, ...args) => delay === 500 ? (timers.set(1, callback), 1) : original(callback, delay, ...args);
        f.window.clearTimeout = id => timers.has(id) ? timers.delete(id) : clear(id);
        f.window.HTMLElement.prototype.showModal = function () { this.open = true; }; f.window.HTMLElement.prototype.close = function () { this.open = false; };
        try {
            f.script.swipePickerModule.initSwipePicker(); f.script.swipePickerModule.initSwipePicker();
            const control = f.window.document.querySelector('.swipes-counter'), start = new f.window.Event('touchstart', { bubbles: true, cancelable: true });
            control.dispatchEvent(start); expect(timers.size).toBe(1); timers.get(1)(); timers.clear(); await f.settle();
            expect(start.defaultPrevented).toBe(true); expect(f.popup.Popup.util.popups).toHaveLength(1);
            control.dispatchEvent(new f.window.Event('touchend', { bubbles: true }));
            const click = new f.window.Event('click', { bubbles: true, cancelable: true }); control.dispatchEvent(click); expect(click.defaultPrevented).toBe(true);
            await f.popup.Popup.util.popups[0].completeCancelled(); await f.settle();
            const keyboard = new f.window.Event('keydown', { bubbles: true, cancelable: true }); Object.assign(keyboard, { key: ' ' }); control.dispatchEvent(keyboard); await f.settle();
            expect(f.popup.Popup.util.popups).toHaveLength(1); await f.popup.Popup.util.popups[0].completeCancelled(); await f.settle();
            expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); f.window.setTimeout = original; f.window.clearTimeout = clear; }
    });
    test.each([false, true])('swipe history jumps with outgoing metadata and no generation or taint group=%s', async group => {
        const rows = pickerRows(), f = await fixture({ events: { MESSAGE_SWIPED: 'swiped' } }, group, rows);
        f.eventSource.on('swiped', id => { expect(id).toBe(0); expect(f.window.document.querySelector('.mes_text').textContent).toBe('Alternative {{user}}'); expect(() => f.script.updateChatMetadata({ changed: true })).toThrow('unfinished source message edit hook'); f.order.push('swiped'); });
        try {
            const popup = await showPicker(f);
            expect(popup.dlg.textContent).toContain('Branch creation'); expect(popup.dlg.querySelector('pre').textContent).toBe('Stored {{user}}');
            popup.dlg.querySelector('#swipe-picker-swipe-id').value = '2'; await popup.completeAffirmative(); await f.settle();
            const saved = f.request.mock.calls[0][1];
            expect(saved.messages[0]).toEqual({ ...rows[0], mes: 'Alternative {{user}}', swipe_id: 1, send_date: 20, gen_started: 21, gen_finished: 22, extra: rows[0].swipe_info[1].extra, swipe_info: [{ ...rows[0].swipe_info[0], send_date: 10, gen_started: 11, gen_finished: 12, extra: { current: true } }, rows[0].swipe_info[1]] });
            expect(saved.messages[0].swipes[0]).toBe('Stored {{user}}'); expect(saved.metadata).toEqual({ tainted: false, vendor: '保留' }); expect(f.order).toEqual(['swiped', 'save']); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['pristine', 'tainted', 'historical'])('swipe history projects %s current text and metadata without writing on cancel', async mode => {
        const copyText = jest.fn(async () => {}), rows = pickerRows(); rows[0].extra.token_count = 19;
        if (mode === 'historical') rows.push({ name: 'Owner', mes: 'Later', is_user: true });
        const f = await fixture({ utils: { ...runtime().utils, copyText } }, false, rows);
        if (mode === 'tainted') f.script.updateChatMetadata({ tainted: true });
        const before = f.script.chat, expected = mode === 'pristine' ? 'Stored {{user}}' : 'Live {{user}}';
        try {
            const popup = await showPicker(f), current = popup.dlg.querySelector('.swipe-picker-item[data-swipe-id="0"]');
            expect(current.querySelector('pre').textContent).toBe(expected); expect(current.querySelector('small').textContent).toContain('19 tokens');
            [...current.querySelectorAll('button')].find(button => button.textContent === 'Copy').click(); await f.settle();
            expect(copyText).toHaveBeenCalledWith(expected); await popup.completeCancelled(); await f.settle();
            expect(f.script.chat).toBe(before); expect(f.script.chat[0].swipes[0]).toBe('Stored {{user}}'); expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([
        ['2025-03-07@12h34m56s123ms', '2025-03-07T12:34:56.123Z'],
        ['2025-03-07 @12h 34m 56s 123ms', '2025-03-07T12:34:56.123Z'],
        ['March 7, 2025 12:34pm', '2025-03-07T12:34:00'],
        ['2025-03-07T12:34:56Z', '2025-03-07T12:34:56Z'],
        ['1741350896000', 1741350896000],
    ])('swipe history renders legacy timestamp %s using source date parsing', async (timestamp, expected) => {
        const rows = pickerRows(); rows[0].swipe_info[1].send_date = timestamp;
        const f = await fixture({}, false, rows);
        try {
            const popup = await showPicker(f), stats = popup.dlg.querySelector('.swipe-picker-item[data-swipe-id="1"] small').textContent;
            expect(stats).toContain(moment(expected).locale('en-US').format('lll')); expect(stats).not.toContain('Invalid date');
            await popup.completeCancelled(); expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('swipe history repairs a malformed stored alternative only when selection is saved', async () => {
        const rows = pickerRows(); rows[0].swipes[1] = null; rows[0].swipe_info[1] = null;
        const f = await fixture({ events: { MESSAGE_SWIPED: 'swiped' } }, false, rows), before = f.script.chat;
        try {
            const popup = await showPicker(f); expect(popup.dlg.querySelector('.swipe-picker-item[data-swipe-id="1"] pre').textContent).toBe('');
            expect(f.script.chat).toBe(before); expect(f.request).not.toHaveBeenCalled();
            popup.dlg.querySelector('#swipe-picker-swipe-id').value = '2'; await popup.completeAffirmative(); await f.settle();
            expect(f.request.mock.calls[0][1].messages[0]).toMatchObject({ mes: '', swipes: ['Stored {{user}}', ''], swipe_id: 1, send_date: 10, extra: {} });
            expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['cancel', 'same', 'invalid'])('swipe history %s never saves or emits', async mode => {
        const f = await fixture({}, false, pickerRows()), before = f.script.chat;
        try {
            const popup = await showPicker(f);
            if (mode === 'cancel') await popup.completeCancelled();
            else { if (mode === 'invalid') popup.dlg.querySelector('#swipe-picker-swipe-id').value = '3'; await popup.completeAffirmative(); }
            await f.settle(); expect(f.script.chat).toBe(before); expect(f.request).not.toHaveBeenCalled();
            if (mode === 'invalid') { expect(popup.dlg.open).toBe(true); await popup.completeCancelled(); }
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('historical swipe history cannot jump or delete its current alternative', async () => {
        const f = await fixture({}, false, [...pickerRows(), { name: 'Owner', mes: 'Next', is_user: true }]);
        try { const popup = await showPicker(f); expect(popup.dlg.querySelector('#swipe-picker-swipe-id')).toBeNull(); expect(popup.dlg.querySelector('button[data-result="1"]')).toBeNull(); expect([...popup.dlg.querySelectorAll('button')].filter(button => button.textContent === 'Delete').map(button => button.disabled)).toEqual([true, false]); await popup.completeCancelled(); expect(f.request).not.toHaveBeenCalled(); }
        finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['pagehide', 'generation', 'detach', 'renumber', 'snapshot'])('swipe history fences %s while awaiting token metadata', async boundary => {
        let release; const getTokenCountAsync = jest.fn(() => new Promise(resolve => { release = resolve; }));
        const f = await fixture({ getContext: () => ({ getTokenCountAsync }) }, false, pickerRows());
        try {
            const pending = showPicker(f); await f.settle();
            if (boundary === 'pagehide') f.window.dispatchEvent(new f.window.Event('pagehide'));
            if (boundary === 'generation') f.script.updateGenerationState({ isSendPress: true, isGroupGenerating: false });
            if (boundary === 'detach') f.window.document.querySelector('#chat > .mes').remove();
            if (boundary === 'renumber') f.window.document.querySelector('#chat > .mes').setAttribute('mesid', '1');
            if (boundary === 'snapshot') f.script.updateChatMetadata({ changed: true });
            release(5); await pending; await f.settle(); expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).toHaveBeenCalled(); expect(f.window.document.querySelector('dialog')).toBeNull();
        } finally { release?.(5); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('swipe history restores raw alternatives and refuses replay after unknown persistence', async () => {
        const f = await fixture({ events: { MESSAGE_SWIPED: 'swiped' } }, false, pickerRows()), before = f.script.chat;
        try {
            f.request.mockRejectedValueOnce(Error('unknown')); const popup = await showPicker(f); popup.dlg.querySelector('#swipe-picker-swipe-id').value = '2'; await popup.completeAffirmative(); await f.settle();
            expect(f.script.chat).toBe(before); expect(f.window.document.querySelector('.mes_text').textContent).toBe('Live {{user}}'); expect(f.diagnostic).toHaveBeenCalled();
            await expect(f.script.saveChatConditional()).rejects.toThrow('do not replay'); expect(f.request).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('swipe history copies literal text and confirmed deletion uses managed save', async () => {
        const copyText = jest.fn(async () => {}), rows = pickerRows(); let f;
        f = await fixture({ utils: { ...runtime().utils, copyText }, getMessageEditSettings: () => ({ trimSpaces: true, autoSave: false, confirmDelete: false }), events: { MESSAGE_SWIPE_DELETED: 'deleted' } }, false, rows);
        try {
            const popup = await showPicker(f), buttons = [...popup.dlg.querySelectorAll('.swipe-picker-item[data-swipe-id="1"] button')];
            buttons.find(button => button.textContent === 'Copy').click(); await f.settle(); expect(copyText).toHaveBeenCalledWith('Alternative {{user}}'); expect(f.request).not.toHaveBeenCalled();
            buttons.find(button => button.textContent === 'Delete').click(); await f.settle(); await f.settle();
            expect(f.script.chat[0].swipes).toEqual(['Stored {{user}}']); expect(f.script.chat[0].mes).toBe('Live {{user}}'); expect(f.request.mock.calls[0][1].metadata.tainted).toBe(true); expect(f.request).toHaveBeenCalledTimes(1); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['generation', 'detach'])('swipe jump fences %s after an awaited source hook', async boundary => {
        let entered, release; const ready = new Promise(resolve => { entered = resolve; }), hook = new Promise(resolve => { release = resolve; });
        const f = await fixture({ events: { MESSAGE_SWIPED: 'swiped' } }, false, pickerRows());
        f.eventSource.on('swiped', async () => { entered(); await hook; });
        try {
            const popup = await showPicker(f); popup.dlg.querySelector('#swipe-picker-swipe-id').value = '2'; await popup.completeAffirmative(); await ready;
            if (boundary === 'generation') f.script.updateGenerationState({ isSendPress: true, isGroupGenerating: false });
            if (boundary === 'detach') f.window.document.querySelector('#chat > .mes').remove();
            release(); await f.settle(); expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).toHaveBeenCalled();
        } finally { release?.(); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('swipe jump synchronizes outgoing live text outside pristine greetings', async () => {
        const rows = [{ name: 'Owner', is_user: true, mes: 'Prompt' }, ...pickerRows()], f = await fixture({ events: { MESSAGE_SWIPED: 'swiped' } }, false, rows);
        try {
            f.window.HTMLElement.prototype.showModal = function () { this.open = true; }; f.window.HTMLElement.prototype.close = function () { this.open = false; };
            f.window.document.querySelector('.mes[mesid="1"] .swipes-counter').dispatchEvent(new f.window.Event('click', { bubbles: true })); await f.settle();
            const popup = f.popup.Popup.util.popups.at(-1); popup.dlg.querySelector('#swipe-picker-swipe-id').value = '2'; await popup.completeAffirmative(); await f.settle();
            expect(f.request.mock.calls[0][1].messages[1].swipes).toEqual(['Live {{user}}', 'Alternative {{user}}']); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([[0, 1, 0], [2, 1, 1], [1, 1, 1], [2, 2, 1], [null, 0, 0]])('exported swipe deletion selects correctly deleted=%s current=%s new=%s', async (deleted, current, next) => {
        const rows = [{ name: 'Ada', mes: ['A', 'B', 'C'][current], swipe_id: current, swipes: ['A', 'B', 'C'], swipe_info: [{ extra: { reasoning: 'a' } }, { extra: { reasoning: 'b' } }, { extra: { reasoning: 'c' } }], extra: { original: true } }];
        const f = await fixture({ events: { MESSAGE_SWIPE_DELETED: 'deleted', MESSAGE_SWIPED: 'swiped' } }, false, rows);
        const actual = deleted ?? current, selected = actual === current;
        f.eventSource.on('deleted', event => { expect(event).toEqual({ messageId: 0, swipeId: actual, newSwipeId: next }); f.order.push('deleted'); });
        f.eventSource.on('swiped', () => f.order.push('swiped'));
        try {
            expect(await f.script.deleteSwipe(deleted)).toBe(next);
            const remaining = rows[0].swipes.filter((_value, index) => index !== actual);
            expect(f.script.chat[0].mes).toBe(selected ? remaining[next] : rows[0].mes);
            expect(f.script.chat[0].extra).toEqual(selected ? rows[0].swipe_info[rows[0].swipes.indexOf(remaining[next])].extra : rows[0].extra);
            expect(f.script.chat[0].swipe_id).toBe(next); expect(f.script.chat[0].swipes).toEqual(remaining);
            expect(f.order).toEqual(selected ? ['deleted', 'swiped', 'save'] : ['deleted', 'save']);
            expect(f.diagnostic).not.toHaveBeenCalled(); expect(f.request).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('exported swipe deletion works for an unmounted message and awaits token recount', async () => {
        const getTokenCountAsync = jest.fn(async () => 7);
        const rows = [{ name: 'Ada', mes: 'A', swipe_id: 0, swipes: ['A', 'B'], swipe_info: [{ extra: {} }, { extra: { reasoning: 'R' } }] }];
        const f = await fixture({ getMessageTokenCountEnabled: () => true, getContext: () => ({ getTokenCountAsync }), events: { MESSAGE_SWIPE_DELETED: 'deleted', MESSAGE_SWIPED: 'swiped' } }, false, rows);
        try {
            f.window.document.querySelector('#chat > .mes').remove();
            expect(await f.script.deleteSwipe()).toBe(0);
            expect(getTokenCountAsync).toHaveBeenCalledWith('RB', 0); expect(f.script.chat[0].extra.token_count).toBe(7);
            expect(f.request).toHaveBeenCalledTimes(1); expect(f.window.document.querySelector('#chat > .mes')).toBeNull();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('exported deletion restores state and refuses replay after an uncertain save', async () => {
        const f = await fixture(), before = f.script.chat;
        f.request.mockRejectedValueOnce(Error('unknown'));
        try {
            await expect(f.script.deleteMessage(0)).rejects.toThrow('unknown'); expect(f.script.chat).toBe(before);
            await expect(f.script.deleteMessage(0)).rejects.toThrow('do not replay'); expect(f.request).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([-1, 0.5, 4, 'bad'])('exported swipe deletion rejects invalid indices without saving %p', async index => {
        const f = await fixture();
        try { expect(await f.script.deleteSwipe(index, 0)).toBeUndefined(); expect(f.request).not.toHaveBeenCalled(); }
        finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('exported message deletion confirms once and cancellation preserves the open draft', async () => {
        let release;
        const popup = { POPUP_TYPE: { CONFIRM: 2 }, callGenericPopup: jest.fn(() => new Promise(resolve => { release = resolve; })) };
        const f = await fixture({ popup }), before = f.script.chat;
        try {
            const input = await f.open(); input.value = 'Unsaved';
            const pending = f.script.deleteMessage(0, undefined, true);
            await f.script.deleteMessage(0, undefined, true); release(0); await pending;
            expect(popup.callGenericPopup).toHaveBeenCalledTimes(1); expect(f.script.chat).toBe(before);
            expect(input.value).toBe('Unsaved'); expect(input.disabled).toBe(false); expect(f.request).not.toHaveBeenCalled();
        } finally { release?.(0); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('exported deletion validates explicit swipes and ignores unmounted whole-message targets', async () => {
        const f = await fixture(), before = f.script.chat;
        try {
            for (const index of [-1, 0.5, 10]) await expect(f.script.deleteMessage(0, index)).rejects.toThrow();
            f.window.document.querySelector('#chat > .mes').remove(); await f.script.deleteMessage(0);
            expect(f.script.chat).toBe(before); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('deleting the final remaining swipe never removes the message', async () => {
        const f = await fixture({}, false, [{ name: 'Ada', mes: 'Only', swipe_id: 0, swipes: ['Only'] }]), before = f.script.chat;
        try {
            await f.script.deleteMessage(0, 0); expect(await f.script.deleteSwipe()).toBeUndefined();
            expect(f.script.chat).toBe(before); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([null, {}, [], true, '', '00', 'bad', -1, 0.5])('exported deletion never coerces an invalid message identity %p into another row', async id => {
        const f = await fixture(), before = f.script.chat;
        try {
            await expect(f.script.deleteMessage(id)).rejects.toThrow('Invalid message ID');
            expect(await f.script.deleteSwipe(0, id)).toBeUndefined(); expect(f.script.chat).toBe(before); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('deleting a non-current swipe preserves the live editor draft and can subsequently save it', async () => {
        const f = await fixture(), before = f.script.chat;
        try {
            const input = await f.open(); input.value = 'Unsaved literal';
            expect(await f.script.deleteSwipe(1, 0)).toBe(0);
            expect(f.window.document.getElementById('curEditTextarea')).toBe(input); expect(input.value).toBe('Unsaved literal'); expect(input.disabled).toBe(false);
            expect(f.script.chat[0].mes).toBe(before[0].mes); expect(f.script.chat[0].extra).toEqual(before[0].extra);
            f.click('.mes_edit_done'); await f.settle();
            expect(f.script.chat[0].mes).toBe('Unsaved literal'); expect(f.request).toHaveBeenCalledTimes(2); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['copy', 'delete'])('source %s renumbers media callbacks without duplicating gallery controls', async action => {
        const append = jest.fn((_message, element) => { const button = element[0].ownerDocument.createElement('button'); button.className = 'gallery-proof'; element[0].querySelector('.mes_media_wrapper').append(button); });
        const rows = [{ name: 'Ada', mes: 'First' }, { name: 'Ada', mes: 'Media', extra: { media: [{ type: 'image', url: '/user/images/owned.png' }] } }];
        const f = await fixture({ browserMedia: () => ({ appendMediaToMessage: append, dispose() {} }), popup: { POPUP_TYPE: { CONFIRM: 2 }, callGenericPopup: async () => 1 } }, false, rows);
        try {
            if (action === 'copy') { await f.open(); f.click('.mes_edit_copy'); await f.settle(); } else await f.script.deleteMessage(0);
            const row = f.window.document.querySelector('#chat > .mes:last-child');
            expect(row.querySelectorAll('.gallery-proof')).toHaveLength(1); expect(row.getAttribute('mesid')).toBe(action === 'copy' ? '2' : '0');
            expect(f.diagnostic).not.toHaveBeenCalled(); expect(f.script.chat.at(-1).extra).toEqual(rows[1].extra);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([-1, 0.5, Infinity, '00', '0"] .outside', {}, null])('invalid source row %p cannot open or dispatch', async id => {
        const f = await fixture();
        try { await f.script.messageEdit(id); expect(f.window.document.getElementById('curEditTextarea')).toBeNull(); expect(f.request).not.toHaveBeenCalled(); }
        finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('data approval and editor bindings remain mandatory', async () => {
        const f = await fixture({ browserDataEnabled: false });
        try { expect(f.window.document.querySelector('.mes_edit')).toBeNull(); await expect(f.script.messageEdit(0)).rejects.toThrow('approved browser data'); expect(f.request).not.toHaveBeenCalled(); }
        finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
});

describe('source message file embedding', () => {
    const uploaded = { url: '/user/files/notes.txt', name: 'notes.txt', size: 7, created: 123 };
    const uploadedMedia = { url: '/user/images/chat/photo.png', type: 'image', title: 'photo.png', source: 'upload' };
    async function fixture(overrides = {}, group = false) {
        const diagnostic = jest.fn(), attachments = {}, order = [];
        let adapter;
        const upload = jest.fn(async () => { order.push('upload'); return { files: [uploaded], media: [uploadedMedia] }; });
        const append = jest.fn(async message => { order.push('display'); return message; });
        const f = await swipeRuntime([{ name: 'Ada', mes: 'Literal {{user}}', extra: { files: [{ name: 'old.txt', url: '/user/files/old.txt', size: 3 }], vendor: '保留' }, opaque: { keep: true } }, { name: 'Reader', mes: 'Sibling' }], { tainted: false }, {
            diagnostic, browserDataEnabled: true, filesEnabled: true, liveChatEnabled: true, fileAttachments: attachments,
            events: { MESSAGE_FILE_EMBEDDED: 'message_file_embedded' }, uploadMessageAttachments: upload,
            browserMedia: () => ({ appendMediaToMessage: append, dispose() {} }),
            prepareRawChat: (...args) => adapter.prepareRawChat(...args), ...overrides,
        }, group ? { characters: [], groupId: 'team', chatId: 'selected' } : { characters: [{ name: 'Ada', avatar: 'ada.png' }], characterId: 0, chatId: 'selected' });
        adapter = installBrowserChat(f.window, { enabled: true, request: f.request });
        f.request.mockImplementation(async operation => {
            if (operation === 'chat.save') { order.push('save'); return { fresh: true, requiresReview: false }; }
            throw Error(`Unexpected operation ${operation}`);
        });
        await f.script.printMessages(); append.mockClear(); order.length = 0;
        const choose = () => {
            f.window.document.querySelector('#chat > .mes .mes_embed').click();
            const input = f.window.document.getElementById('embed_file_input');
            Object.defineProperty(input, 'files', { value: [new File(['Notes'], 'notes.txt', { type: 'text/plain' })] });
            input.dispatchEvent(new f.window.Event('change'));
            return input;
        };
        const settled = async () => {
            for (let index = 0; index < 100 && f.window.document.getElementById('embed_file_input'); index++) await new Promise(resolve => setTimeout(resolve, 0));
            expect(f.window.document.getElementById('embed_file_input')).toBeNull();
        };
        return { ...f, diagnostic, attachments, upload, append, order, choose, settled };
    }
    test.each([[false, false], [true, false], [false, true], [true, true]])('awaits the target-only mutable hook before display and group=%s initial=%s snapshot save', async (group, initial) => {
        const f = await fixture({}, group), original = f.script.chat, metadata = f.script.chat_metadata;
        if (initial) {
            await f.script.renderInitialChat([{ index: 0, isUser: false }, { index: 1, isUser: false }]);
            f.append.mockClear(); f.order.length = 0;
        }
        let release, entered;
        const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
        f.eventSource.on('message_file_embedded', async id => {
            expect(id).toBe(0); expect(Object.isFrozen(f.script.chat)).toBe(true); expect(Object.isFrozen(f.script.chat[1])).toBe(true);
            expect(f.script.chat[0].extra.files).toEqual([...original[0].extra.files, uploaded]);
            expect(f.script.chat[0].extra.media).toEqual([uploadedMedia]);
            expect(f.script.chat[0].extra).toMatchObject({ media_index: 0, inline_image: true });
            f.script.chat[0].extra.hook = '保存'; f.order.push('hook'); entered(); await gate;
        });
        try {
            const input = f.choose(); await started;
            input.dispatchEvent(new f.window.Event('change'));
            expect(f.upload).toHaveBeenCalledTimes(1); expect(f.request).not.toHaveBeenCalled(); expect(f.append).not.toHaveBeenCalled();
            await expect(f.script.saveMetadata()).rejects.toThrow('unfinished source attachment hook');
            release(); await f.settled();
            expect(f.order.slice(0, 4)).toEqual(['upload', 'hook', 'display', 'save']);
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: [{ ...original[0], extra: { ...original[0].extra, files: [...original[0].extra.files, uploaded], media: [uploadedMedia], media_index: 0, inline_image: true, hook: '保存' } }, original[1]], metadata }]]);
            expect(f.script.chat).toBe(original); expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { release(); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['upload', 'save'])('does not retry a failed %s and restores the original snapshot', async boundary => {
        const f = await fixture(), original = f.script.chat;
        if (boundary === 'upload') f.upload.mockRejectedValueOnce(Error('Uncertain upload'));
        else f.request.mockRejectedValueOnce(Error('Conflicting transcript'));
        try {
            f.choose(); await f.settled();
            expect(f.script.chat).toBe(original); expect(f.upload).toHaveBeenCalledTimes(1);
            expect(f.request).toHaveBeenCalledTimes(boundary === 'save' ? 1 : 0);
            expect(f.diagnostic).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['clear', 'pagehide', 'freeze'])('cancels a pending upload on %s without a late hook, display or save', async boundary => {
        const f = await fixture(); let release;
        f.upload.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const hook = jest.fn(); f.eventSource.on('message_file_embedded', hook);
        try {
            f.choose(); const signal = f.upload.mock.calls[0][2];
            if (boundary === 'clear') await f.script.clearChat(); else f.window.dispatchEvent(new f.window.Event(boundary));
            expect(signal.aborted).toBe(true); release({ files: [uploaded], media: [uploadedMedia] }); await new Promise(resolve => setTimeout(resolve, 0));
            expect(hook).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled(); expect(f.append).not.toHaveBeenCalled();
            expect(f.window.document.getElementById('embed_file_input')).toBeNull();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('chooser cancellation submits nothing and a detached row cannot publish its late upload', async () => {
        const f = await fixture(); let release;
        try {
            f.window.document.querySelector('.mes_embed').click();
            f.window.document.getElementById('embed_file_input').dispatchEvent(new f.window.Event('cancel'));
            expect(f.upload).not.toHaveBeenCalled();
            f.upload.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
            f.choose(); f.window.document.querySelector('#chat > .mes').remove(); release({ files: [uploaded], media: [uploadedMedia] }); await f.settled();
            expect(f.request).not.toHaveBeenCalled(); expect(f.diagnostic).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('populateFileAttachment appends caller-owned data without saving and rejects immutable rows before upload', async () => {
        const f = await fixture(), input = f.window.document.createElement('input'); input.id = 'file_form_input';
        Object.defineProperty(input, 'files', { value: [new File(['Notes'], 'notes.txt')] }); f.window.document.body.append(input);
        try {
            await expect(f.attachments.populateFileAttachment(f.script.chat[0])).rejects.toThrow('mutable message');
            expect(f.upload).not.toHaveBeenCalled();
            const candidate = { name: 'Reader', mes: 'Own', extra: { vendor: true } };
            await f.attachments.populateFileAttachment(candidate);
            expect(candidate.extra).toEqual({ vendor: true, files: [uploaded], media: [uploadedMedia], media_index: 0, inline_image: true }); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['filesEnabled', 'liveChatEnabled'])('omits the embed control without %s approval', async permission => {
        const f = await fixture({ [permission]: false });
        try { expect(f.window.document.querySelector('.mes_embed')).toBeNull(); expect(f.upload).not.toHaveBeenCalled(); }
        finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
});

describe('standalone source tool invocation rows', () => {
    const calls = () => [
        { id: 'one', name: 'tool', displayName: '<img src=x onerror=alert(1)>', parameters: '{"value":"{{setvar::must_not_run::1}}"}', result: '[1,{"literal":"</code><script>alert(1)</script>"}]', error: false, opaque: { keep: ['原文', null] } },
        { id: 'two', name: '__proto__', parameters: 'not JSON <b>literal</b>', result: 'null', error: true },
        { id: 'three', name: 'tool', displayName: '<img src=x onerror=alert(1)>', parameters: 'true', result: '42' },
        { id: 'four', name: '__proto__', parameters: '[]', result: '"text"' },
    ];
    async function fixture(overrides = {}, group = false, empty = false) {
        let adapter, active = true;
        const order = [], diagnostic = jest.fn(), publish = jest.fn();
        const metadata = { tainted: false, opaque: { keep: ['原文', null] } };
        const captureToolInvocations = jest.fn(input => adapter.captureToolInvocations(input));
        const toolInvocationMetadata = jest.fn(() => ({ api: 'custom', model: 'tool-model' }));
        const originalRows = empty ? [] : [{ name: 'Ada', mes: 'Original {{user}}', extra: { vendor: '保留' }, opaque: { swipes: ['raw', null] } }, { name: 'Reader', mes: 'Sibling', is_user: true }];
        const characters = [{ name: 'Ada', avatar: 'ada.png' }];
        const f = await swipeRuntime(originalRows, metadata, {
            diagnostic, publish, browserDataEnabled: true, isManagedBrowserActive: () => active,
            events: { TOOL_CALLS_PERFORMED: 'tool_calls_performed', TOOL_CALLS_RENDERED: 'tool_calls_rendered' },
            captureToolInvocations, toolInvocationMetadata, prepareRawChat: (...args) => adapter.prepareRawChat(...args), ...overrides,
        }, group ? { characters, groupId: 'team', groupMembers: ['ada.png'], chatId: 'Selected' } : { characters, characterId: 0, chatId: 'Selected' });
        adapter = installBrowserChat(f.window, { enabled: true, request: f.request });
        f.window.hljs = { highlightElement() {} };
        f.request.mockImplementation(async operation => {
            if (operation === 'chat.save') { order.push('save'); return { fresh: true, requiresReview: false }; }
            throw Error(`Unexpected native request: ${operation}`);
        });
        await f.script.printMessages(); order.length = 0; publish.mockClear();
        const addOneMessage = f.script.addOneMessage;
        const display = jest.spyOn(f.script, 'addOneMessage').mockImplementation((...args) => { order.push('display'); return addOneMessage(...args); });
        return { ...f, order, diagnostic, publish, captureToolInvocations, toolInvocationMetadata, metadata, originalRows, display, retire() { active = false; } };
    }
    test.each([false, true])('saves the exact literal system row in source event order for group=%s, retaining hook edits and opaque data', async group => {
        const f = await fixture({}, group), original = f.script.chat, metadata = f.script.chat_metadata, input = calls();
        let performedCalls, renderedCalls;
        f.eventSource.on('tool_calls_performed', async invocations => {
            performedCalls = invocations; f.order.push('performed');
            expect(f.script.chat).not.toBe(original); expect(Object.isFrozen(f.script.chat)).toBe(true);
            expect(Object.isFrozen(f.script.getChatSnapshot())).toBe(true);
            expect(f.script.chat.slice(0, -1)).toEqual(original); expect(f.script.chat[0]).toBe(original[0]);
            expect(Object.isFrozen(f.script.chat[0].opaque.swipes)).toBe(true);
            expect(f.window.document.querySelectorAll('#chat > .mes')).toHaveLength(original.length);
            expect(f.script.chat.at(-1).extra.tool_invocations).toBe(invocations);
            expect(Object.isFrozen(invocations[0])).toBe(false);
            invocations[0].performed = '保存'; invocations[0].opaque.keep.push('hook');
            f.script.chat.at(-1).extra.performedHook = true;
        });
        f.eventSource.on('tool_calls_rendered', async invocations => {
            renderedCalls = invocations; f.order.push('rendered');
            expect(f.window.document.querySelectorAll('#chat > .mes')).toHaveLength(original.length + 1);
            expect(f.window.document.querySelector('#chat > .mes:last-child').classList.contains('toolCall')).toBe(true);
            expect(Object.isFrozen(f.script.chat.at(-1))).toBe(false);
            invocations[0].rendered = true; f.script.chat.at(-1).opaque = { retained: 'rendered hook' };
        });
        try {
            await f.script.saveFunctionToolInvocations(input);
            expect(f.order).toEqual(['performed', 'display', 'rendered', 'save']);
            expect(performedCalls).toBe(renderedCalls); expect(performedCalls).not.toBe(input);
            expect(input).toEqual(calls()); expect(f.script.chat[0]).toBe(original[0]); expect(f.script.chat[1]).toBe(original[1]);
            expect(f.script.chat_metadata).toBe(metadata);
            const row = f.script.chat.at(-1), details = f.window.document.createElement('div'); details.innerHTML = row.mes;
            expect(row).toMatchObject({ name: f.script.systemUserName, force_avatar: f.script.system_avatar, is_system: true, is_user: false, opaque: { retained: 'rendered hook' },
                extra: { isSmallSys: true, api: 'custom', model: 'tool-model', performedHook: true } });
            expect(row.extra.tool_invocations[0]).toMatchObject({ performed: '保存', rendered: true, opaque: { keep: ['原文', null, 'hook'] } });
            expect(details.querySelector('summary').textContent).toBe('Tool calls: <img src=x onerror=alert(1)> (2), __proto__ (2)');
            expect(details.querySelector('script, img, b')).toBeNull();
            const expectedDisplay = calls().map(invocation => {
                const data = { ...invocation };
                for (const key of ['parameters', 'result']) { try { data[key] = JSON.parse(data[key]); } catch {} }
                return data;
            });
            expect(details.querySelector('pre > code.language-json').textContent).toBe(JSON.stringify(expectedDisplay, null, 2));
            expect(f.window.document.querySelector('#chat > .mes:last-child .mes_text summary').textContent).toBe(details.querySelector('summary').textContent);
            expect(Object.isFrozen(row)).toBe(true); expect(Object.isFrozen(row.extra.tool_invocations[0].opaque.keep)).toBe(true);
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: [...original, row], metadata }]]);
            expect(f.captureToolInvocations).toHaveBeenCalledTimes(1); expect(f.toolInvocationMetadata).toHaveBeenCalledTimes(1);
            expect(f.diagnostic).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('appends and saves in a genuinely empty bound chat', async () => {
        const f = await fixture({}, false, true);
        try {
            await f.script.saveFunctionToolInvocations(calls());
            expect(f.script.chat).toHaveLength(1); expect(f.window.document.querySelector('#chat > .mes').getAttribute('mesid')).toBe('0');
            expect(f.request.mock.calls[0][1].messages[0].extra.tool_invocations).toEqual(calls());
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['tool_calls_performed', 'tool_calls_rendered'])('blocks nested operations throughout the deferred %s hook', async event => {
        const f = await fixture(); let release, enter;
        const gate = new Promise(resolve => { release = resolve; }), entered = new Promise(resolve => { enter = resolve; });
        f.eventSource.on(event, async () => { enter(); await gate; });
        try {
            const pending = f.script.saveFunctionToolInvocations(calls()); await entered;
            await expect(f.script.saveFunctionToolInvocations(calls())).rejects.toThrow('unfinished source tool invocation');
            for (const method of ['saveChat', 'saveChatConditional', 'saveMetadata', 'messageEdit', 'clearChat', 'printMessages']) {
                await expect(f.script[method](0)).rejects.toThrow('unfinished source tool invocation');
            }
            expect(() => f.script.saveChatDebounced()).toThrow('unfinished source tool invocation');
            expect(() => f.script.updateChatMetadata({ drift: true })).toThrow('unfinished source tool invocation');
            expect(f.request).not.toHaveBeenCalled();
            release(); await pending; expect(f.request).toHaveBeenCalledTimes(1);
        } finally { release(); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    const driftBoundaries = ['pagehide', 'freeze', 'root', 'chat', 'tail', 'renumber', 'generation', 'generation-cycle', 'snapshot', 'inactive', 'parent'];
    test.each(['tool_calls_performed', 'tool_calls_rendered'].flatMap(event => driftBoundaries.map(boundary => [event, boundary])))('stops after deferred %s on %s drift, without a later event or save', async (event, boundary) => {
        const f = await fixture({}, true), original = f.script.chat, originalTail = f.window.document.querySelector('#chat > .mes:last-child');
        let release, enter, retained;
        const gate = new Promise(resolve => { release = resolve; }), entered = new Promise(resolve => { enter = resolve; });
        const performed = jest.fn(), rendered = jest.fn();
        f.eventSource.on('tool_calls_performed', performed); f.eventSource.on('tool_calls_rendered', rendered);
        f.eventSource.on(event, async () => { retained = f.script.chat.at(-1); enter(); await gate; });
        try {
            const pending = f.script.saveFunctionToolInvocations(calls()), rejected = expect(pending).rejects.toThrow(/stopped|replaced|active/); await entered;
            const document = f.window.document, chat = document.getElementById('chat');
            if (boundary === 'pagehide' || boundary === 'freeze') f.window.dispatchEvent(new f.window.Event(boundary));
            else if (boundary === 'root') document.documentElement.replaceWith(document.createElement('html'));
            else if (boundary === 'chat') chat.replaceWith(document.createElement('div'));
            else if (boundary === 'tail') chat.lastElementChild.remove();
            else if (boundary === 'renumber') chat.lastElementChild.setAttribute('mesid', '999');
            else if (boundary === 'snapshot') f.script.setGroupCharacter(0);
            else if (boundary === 'generation' || boundary === 'generation-cycle') {
                f.script.updateGenerationState({ isSendPress: true, isGroupGenerating: false });
                if (boundary === 'generation-cycle') f.script.updateGenerationState({ isSendPress: false, isGroupGenerating: false });
            } else if (boundary === 'inactive') f.retire();
            else f.window.parent = {};
            if (boundary === 'pagehide' || boundary === 'freeze') expect(f.script.chat).toBe(original);
            release(); await rejected;
            expect(f.script.chat).toBe(original); expect(Object.isFrozen(retained)).toBe(true);
            expect(f.request).not.toHaveBeenCalled(); expect(performed).toHaveBeenCalledTimes(1);
            expect(rendered).toHaveBeenCalledTimes(event === 'tool_calls_rendered' ? 1 : 0);
            expect(f.display).toHaveBeenCalledTimes(event === 'tool_calls_rendered' ? 1 : 0);
            if (['pagehide', 'freeze', 'generation', 'generation-cycle', 'snapshot', 'inactive'].includes(boundary)) {
                expect(document.querySelectorAll('#chat > .mes')).toHaveLength(original.length);
                expect(originalTail.classList.contains('last_mes')).toBe(true);
            }
            await expect(f.script.saveChatConditional()).rejects.toThrow(/active|replay/);
        } finally { release(); f.window.parent = f.window; f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['save', 'render'])('never replays a failed %s and restores the old canonical projection while retiring the realm', async boundary => {
        const f = await fixture(), original = f.script.chat, performed = jest.fn(), rendered = jest.fn();
        f.eventSource.on('tool_calls_performed', performed); f.eventSource.on('tool_calls_rendered', rendered);
        if (boundary === 'save') f.request.mockRejectedValueOnce(Error('Uncertain admitted save; inspect actual bytes'));
        else f.window.hljs.highlightElement = () => { throw Error('Highlighter failed'); };
        try {
            await expect(f.script.saveFunctionToolInvocations(calls())).rejects.toThrow(boundary === 'save' ? 'Uncertain admitted save' : 'Highlighter failed');
            expect(f.script.chat).toBe(original); expect(f.window.document.querySelectorAll('#chat > .mes')).toHaveLength(original.length);
            expect(f.window.document.querySelector('#chat > .mes:last-child').classList.contains('last_mes')).toBe(true);
            await expect(f.script.saveFunctionToolInvocations(calls())).rejects.toThrow('not active');
            await expect(f.script.saveChatConditional()).rejects.toThrow('not active');
            expect(performed).toHaveBeenCalledTimes(1); expect(rendered).toHaveBeenCalledTimes(boundary === 'save' ? 1 : 0);
            expect(f.request).toHaveBeenCalledTimes(boundary === 'save' ? 1 : 0);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('rechecks the mounted owner after the persistence macro flush before admitting a save', async () => {
        let release, enter, block = false;
        const gate = new Promise(resolve => { release = resolve; }), entered = new Promise(resolve => { enter = resolve; });
        const substituteParams = jest.fn(value => value ?? ''), f = await fixture({ browserMacros: {
            initialize: async () => {}, getVariables: () => ({}), substituteParams,
            flush: async () => { if (block) { enter(); await gate; } },
        } });
        const original = f.script.chat;
        try {
            substituteParams.mockClear(); block = true;
            const pending = f.script.saveFunctionToolInvocations(calls()), rejected = expect(pending).rejects.toThrow('stopped or replaced'); await entered;
            f.window.document.getElementById('chat').replaceWith(f.window.document.createElement('div'));
            release(); await rejected;
            expect(f.request).not.toHaveBeenCalled(); expect(f.script.chat).toBe(original);
            expect(substituteParams).not.toHaveBeenCalled();
        } finally { release(); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('returns before owner checks for nonarrays and empty arrays, but denies nonempty unapproved calls', async () => {
        const { script } = runtime();
        const foreign = new Proxy({}, { get() { throw Error('Must not inspect nonarray'); } });
        for (const input of [undefined, null, {}, foreign, 'text', []]) await expect(script.saveFunctionToolInvocations(input)).resolves.toBeUndefined();
        await expect(script.saveFunctionToolInvocations(calls())).rejects.toThrow('approved browser display');
        const f = await fixture();
        try {
            f.window.dispatchEvent(new f.window.Event('freeze'));
            await expect(f.script.saveFunctionToolInvocations([])).resolves.toBeUndefined();
            await expect(f.script.saveFunctionToolInvocations(null)).resolves.toBeUndefined();
            expect(f.captureToolInvocations).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
});

describe('explicit source saveChat', () => {
    const selection = () => ({ characters: [{ name: 'Ada', avatar: 'ada.png', chat: 'Selected' }], characterId: 0, chatId: 'Selected' });
    const messages = () => [
        { name: 'Ada', mes: '{{setvar::must_not_run::1}}', is_user: false, is_system: false, swipes: ['literal', 'other'], swipe_id: 1, opaque: { retained: ['原文', null] } },
        { name: 'Reader', mes: '<b>Literal raw text</b>', is_user: true, extra: { arbitrary: true } },
        { name: 'Ada', mes: 'Last' },
    ];
    async function fixture(overrides = {}, selected = selection()) {
        let chatAdapter, metadataSave;
        const context = {};
        const f = await swipeRuntime(messages(), { tainted: false, opaque: { keep: true } }, {
            browserDataEnabled: true, prepareRawChat: (...args) => chatAdapter.prepareRawChat(...args), getContext: () => context,
            bindMetadataSave: (schedule, cancel) => { metadataSave = { schedule, cancel }; }, ...overrides,
        }, selected);
        chatAdapter = installBrowserChat(f.window, { enabled: true, request: f.request });
        context.saveMetadata = f.script.saveMetadata;
        f.request.mockImplementation(async operation => {
            if (operation === 'chat.save') return { fresh: true, requiresReview: false };
            throw Error(`Unexpected native request: ${operation}`);
        });
        return { ...f, metadataSave, context };
    }
    test('ignore is shared across realms, editable without row replacement, and absent from raw saves', async () => {
        const f = await fixture(), symbol = Symbol.for('ignore'), rows = f.script.chat;
        try {
            expect(rows[0].extra).toBeUndefined();
            rows[0].extra ??= {};
            const frame = vm.createContext({ row: rows[0] });
            vm.runInContext("row.extra[Symbol.for('ignore')] = true", frame);
            expect(rows[0].extra[symbol]).toBe(true);
            expect(f.script.collectIgnoredMessages()).toEqual([0]);
            rows[1].extra[symbol] = true;
            rows[0].extra[symbol] = false;
            expect(f.script.collectIgnoredMessages()).toEqual([1]);
            delete rows[1].extra[symbol];
            expect(Object.hasOwn(rows[1].extra, symbol)).toBe(false);
            expect(f.script.collectIgnoredMessages()).toEqual([]);
            rows[1].extra[symbol] = true;
            expect(() => { rows[1].extra.arbitrary = false; }).toThrow(TypeError);
            expect(() => { rows[1].extra.persistent = true; }).toThrow(TypeError);
            expect(() => { delete rows[1].extra.arbitrary; }).toThrow(TypeError);
            expect(() => { rows[0].mes = 'Changed'; }).toThrow(TypeError);
            expect(() => { rows[0].opaque.retained.push('Changed'); }).toThrow(TypeError);
            await f.script.printMessages();
            expect(f.script.chat).toBe(rows);
            expect(f.script.chat[0]).toBe(rows[0]);
            expect(f.script.collectIgnoredMessages()).toEqual([1]);
            expect(JSON.stringify(rows)).toBe(JSON.stringify(messages()));
            await f.script.saveChatConditional();
            const saved = f.request.mock.calls[0][1].messages;
            expect(saved[1].extra).toEqual({ arbitrary: true });
            expect(Reflect.ownKeys(saved[1].extra)).toEqual(['arbitrary']);
            expect(JSON.stringify(saved)).not.toContain('ignore');
            expect(f.script.collectIgnoredMessages()).toEqual([1]);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('dispatches a default no-op save with literal full raw rows without source mutations or event replay', async () => {
        const f = await fixture(), before = JSON.stringify(f.script.getChatSnapshot());
        const chat = f.script.chat, metadata = f.script.chat_metadata, emit = jest.spyOn(f.eventSource, 'emit');
        try {
            await expect(f.script.saveChat()).resolves.toBeUndefined();
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: messages(), metadata }]]);
            expect(f.script.chat).toBe(chat); expect(f.script.chat_metadata).toBe(metadata);
            expect(JSON.stringify(f.script.getChatSnapshot())).toBe(before);
            expect(Object.isFrozen(chat[0].opaque.retained)).toBe(true); expect(emit).not.toHaveBeenCalled();
            await expect(f.script.saveChatConditional()).resolves.toBeUndefined();
            await expect(f.script.saveMetadata()).resolves.toBeUndefined();
            expect(f.request).toHaveBeenCalledTimes(3);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['character', 'group'])('conditional and metadata saves submit the complete selected %s snapshot, ignoring arguments', async kind => {
        const selected = kind === 'group' ? { characters: [], groupId: 'team', chatId: 'Selected' } : selection();
        const f = await fixture({}, selected), emit = jest.spyOn(f.eventSource, 'emit');
        const unsafe = new Proxy({}, { get() { throw Error('Must not inspect arguments'); }, ownKeys() { throw Error('Must not inspect arguments'); } });
        try {
            await f.script.saveChatConditional(unsafe); await f.script.saveMetadata(unsafe);
            expect(f.request.mock.calls).toEqual(Array(2).fill(['chat.save', { messages: messages(), metadata: { tainted: false, opaque: { keep: true } } }]));
            expect(emit).not.toHaveBeenCalled(); expect(f.script.chat).toEqual(messages());
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('serializes overlapping conditional saves and waits for variables before every submission', async () => {
        let release;
        const gate = { then(resolve) { release = resolve; } }, flush = jest.fn().mockReturnValueOnce(gate);
        const f = await fixture({ browserMacros: { initialize: async () => {}, flush, getVariables: () => ({ persisted: true }) } });
        try {
            const first = f.script.saveChatConditional(); await Promise.resolve();
            const second = f.script.saveMetadata(), third = f.script.saveChatConditional();
            expect(f.request).not.toHaveBeenCalled(); release();
            await Promise.all([first, second, third]);
            expect(flush).toHaveBeenCalledTimes(3); expect(f.request).toHaveBeenCalledTimes(3);
            for (const [, args] of f.request.mock.calls) expect(args).toEqual({ messages: messages(), metadata: { tainted: false, opaque: { keep: true }, variables: { persisted: true } } });
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('a waiting conditional save times out without submitting or cancelling the active save', async () => {
        jest.useFakeTimers(); let release;
        const gate = { then(resolve) { release = resolve; } }, flush = jest.fn().mockReturnValueOnce(gate);
        const f = await fixture({ browserMacros: { initialize: async () => {}, flush, getVariables: () => ({}) } });
        try {
            const active = f.script.saveChatConditional(); await Promise.resolve();
            const waiting = expect(f.script.saveMetadata()).rejects.toThrow('Timed out waiting');
            await jest.advanceTimersByTimeAsync(1000); await waiting;
            expect(f.request).not.toHaveBeenCalled(); expect(flush).toHaveBeenCalledTimes(1);
            release(); await active; expect(f.request).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); jest.useRealTimers(); }
    });
    test('a failed active conditional save rejects queued saves without replay', async () => {
        let reject;
        const gate = { then(_resolve, fail) { reject = fail; } };
        const f = await fixture({ browserMacros: { initialize: async () => {}, flush: () => gate } });
        try {
            const first = f.script.saveChatConditional(); await Promise.resolve();
            const second = f.script.saveMetadata();
            const results = Promise.allSettled([first, second]); reject(Error('Uncertain flush'));
            expect((await results).map(result => [result.status, result.reason.message])).toEqual([['rejected', 'Uncertain flush'], ['rejected', 'Uncertain flush']]);
            expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['character', 'group'])('a published %s conditional snapshot retires both active and queued callers without replay', async kind => {
        const selected = kind === 'group' ? { characters: [], groupId: 'team', chatId: 'Selected' } : selection();
        const f = await fixture({ liveChatEnabled: true, browserMacros: { initialize: async () => {}, flush: async () => {}, getVariables: () => ({}) } }, selected);
        f.script.updateChatMetadata({ pending: { literal: '{{user}}' } });
        f.request.mockResolvedValueOnce({ fresh: true, requiresReview: true });
        try {
            const results = await Promise.allSettled([f.script.saveChatConditional(), f.script.saveMetadata()]);
            for (const result of results) { expect(result.status).toBe('rejected'); expect(result.reason.message).toMatch(/approval|active|review/); }
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: messages(), metadata: { pending: { literal: '{{user}}' } } }]]);
            await expect(f.script.saveChatConditional()).rejects.toThrow(/approval|active|review/);
            expect(f.request).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['chat', 'metadata'])('debounces trailing %s saves and captures the latest complete snapshot only when the timer fires', async kind => {
        jest.useFakeTimers();
        const f = await fixture({ browserMacros: { initialize: async () => {}, flush: async () => {}, getVariables: () => ({}) } });
        try {
            const schedule = kind === 'chat' ? f.script.saveChatDebounced : f.metadataSave.schedule;
            expect(schedule()).toBeUndefined(); await jest.advanceTimersByTimeAsync(500);
            f.script.updateChatMetadata({ latest: 'literal {{user}}' });
            expect(schedule()).toBeUndefined(); await jest.advanceTimersByTimeAsync(999);
            expect(f.request).not.toHaveBeenCalled(); await jest.advanceTimersByTimeAsync(1);
            expect(f.request.mock.calls).toEqual([['chat.save', { messages: messages(), metadata: { latest: 'literal {{user}}' } }]]);
            expect(jest.getTimerCount()).toBe(0);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); jest.useRealTimers(); }
    });
    test.each(['cancelDebouncedChatSave', 'saveChatConditional', 'saveMetadata'])('%s cancels a pending timer without cancelling admitted saves', async method => {
        jest.useFakeTimers(); const f = await fixture();
        try {
            f.script.saveChatDebounced(); await f.script[method](); await jest.advanceTimersByTimeAsync(2000);
            expect(f.request).toHaveBeenCalledTimes(method === 'cancelDebouncedChatSave' ? 0 : 1);
            expect(jest.getTimerCount()).toBe(0);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); jest.useRealTimers(); }
    });
    test.each(['pagehide', 'freeze', 'character'].flatMap(boundary => ['chat', 'metadata'].map(kind => [boundary, kind])))('does not save a timer owned by a retired or changed %s conversation (%s)', async (boundary, kind) => {
        jest.useFakeTimers(); const f = await fixture({}, { ...selection(), characterId: undefined, groupId: 'team' });
        try {
            (kind === 'chat' ? f.script.saveChatDebounced : f.metadataSave.schedule)();
            if (boundary === 'character') f.script.setGroupCharacter(0);
            else f.window.dispatchEvent(new f.window.Event(boundary));
            await jest.advanceTimersByTimeAsync(2000);
            expect(f.request).not.toHaveBeenCalled(); expect(jest.getTimerCount()).toBe(0);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); jest.useRealTimers(); }
    });
    test.each(['chat', 'metadata'])('reports a failed delayed %s save exactly once without retry or an unhandled rejection', async kind => {
        jest.useFakeTimers(); const diagnostic = jest.fn(), f = await fixture({ diagnostic });
        const error = Error('Unknown native save; inspect without replay'); f.request.mockRejectedValueOnce(error);
        try {
            (kind === 'chat' ? f.script.saveChatDebounced : f.metadataSave.schedule)(); await jest.advanceTimersByTimeAsync(1000);
            expect(diagnostic.mock.calls).toEqual([[error]]); expect(f.request).toHaveBeenCalledTimes(1);
            await jest.advanceTimersByTimeAsync(5000); expect(f.request).toHaveBeenCalledTimes(1); expect(jest.getTimerCount()).toBe(0);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); jest.useRealTimers(); }
    });
    test('unbound delayed saving rejects synchronously before timers while cancellation is harmless', () => {
        const { script } = runtime(); expect(script.cancelDebouncedChatSave()).toBeUndefined();
        expect(() => script.saveChatDebounced()).toThrow('approved browser data access');
    });
    test('keeps chat and metadata timer cancellation independent and clears both on source clearChat', async () => {
        jest.useFakeTimers(); const f = await fixture();
        try {
            f.script.saveChatDebounced(); f.metadataSave.schedule(); f.metadataSave.cancel();
            await jest.advanceTimersByTimeAsync(1000); expect(f.request).toHaveBeenCalledTimes(1);
            f.script.saveChatDebounced(); f.metadataSave.schedule(); f.script.cancelDebouncedChatSave();
            await jest.advanceTimersByTimeAsync(1000); expect(f.request).toHaveBeenCalledTimes(2);
            f.script.saveChatDebounced(); f.metadataSave.schedule(); await f.script.clearChat();
            await jest.advanceTimersByTimeAsync(2000); expect(f.request).toHaveBeenCalledTimes(2);
            expect(f.script.chat).toEqual(messages()); expect(f.window.document.getElementById('chat').children).toHaveLength(0);
            expect(jest.getTimerCount()).toBe(0);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); jest.useRealTimers(); }
    });
    test('an explicit metadata save does not cancel the independent extensions metadata debounce', async () => {
        jest.useFakeTimers(); const f = await fixture();
        try {
            f.metadataSave.schedule(); await f.script.saveMetadata(); expect(f.request).toHaveBeenCalledTimes(1);
            await jest.advanceTimersByTimeAsync(1000); expect(f.request).toHaveBeenCalledTimes(2);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); jest.useRealTimers(); }
    });
    test.each(['sync', 'async'])('metadata debounce resolves the current context callback at firing time and diagnoses %s failure', async kind => {
        jest.useFakeTimers(); const diagnostic = jest.fn(), f = await fixture({ diagnostic });
        const error = Error('Inspected source callback failed'), original = jest.fn();
        f.context.saveMetadata = original;
        try {
            f.metadataSave.schedule();
            const replacement = jest.fn(() => { if (kind === 'sync') throw error; return Promise.reject(error); });
            f.context.saveMetadata = replacement; await jest.advanceTimersByTimeAsync(1000);
            expect(original).not.toHaveBeenCalled(); expect(replacement).toHaveBeenCalledTimes(1);
            expect(replacement.mock.contexts[0]).toBe(f.context); expect(diagnostic.mock.calls).toEqual([[error]]);
            expect(f.request).not.toHaveBeenCalled(); expect(jest.getTimerCount()).toBe(0);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); jest.useRealTimers(); }
    });
    test.each(['document', 'parent'].flatMap(boundary => ['chat', 'metadata'].map(kind => [boundary, kind])))('rejects %s drift before delayed %s callbacks or transport', async (boundary, kind) => {
        jest.useFakeTimers(); const diagnostic = jest.fn(), f = await fixture({ diagnostic });
        const callback = jest.fn(); f.context.saveMetadata = callback;
        try {
            (kind === 'chat' ? f.script.saveChatDebounced : f.metadataSave.schedule)();
            if (boundary === 'parent') f.window.parent = {}; else Object.defineProperty(f.window.document, 'defaultView', { value: {}, configurable: true });
            await jest.advanceTimersByTimeAsync(1000);
            expect(callback).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
            expect(diagnostic).toHaveBeenCalledTimes(1); expect(diagnostic.mock.calls[0][0].message).toContain('owning browser conversation is not active');
            expect(jest.getTimerCount()).toBe(0);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); jest.useRealTimers(); }
    });
    test('metadata timer cancellation cannot cancel an already admitted save', async () => {
        jest.useFakeTimers(); const f = await fixture(); let release, completed = false;
        f.request.mockReturnValueOnce({ then(resolve) { release = resolve; } });
        const save = f.context.saveMetadata; f.context.saveMetadata = async () => { await save(); completed = true; };
        try {
            f.metadataSave.schedule(); await jest.advanceTimersByTimeAsync(1000);
            expect(f.request).toHaveBeenCalledTimes(1); expect(completed).toBe(false);
            f.metadataSave.cancel(); release({ fresh: true, requiresReview: false });
            await jest.advanceTimersByTimeAsync(0); expect(completed).toBe(true); expect(f.request).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); jest.useRealTimers(); }
    });
    test('metadata debounce rejects unbound scheduling without inspecting context or creating timers', async () => {
        jest.useFakeTimers(); const getContext = jest.fn(() => { throw Error('Must not inspect context'); });
        const f = await fixture({ browserDataEnabled: false, getContext }), initialTimers = jest.getTimerCount();
        try {
            expect(() => f.metadataSave.schedule()).toThrow('saveMetadataDebounced'); f.metadataSave.cancel();
            expect(getContext).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled(); expect(jest.getTimerCount()).toBe(initialTimers);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); jest.useRealTimers(); }
    });
    test.each([['1', 2], [null, 1], [false, 1], [0.5, 1], [-1, 3], ['not a number', 3], [3, 3]])('uses inclusive source Number range %p and shallow metadata merge', async (mesId, count) => {
        const f = await fixture();
        try {
            await f.script.saveChat({ mesId, chatName: 'Selected', force: false, withMetadata: { opaque: { replacement: true }, newKey: 'literal' } });
            expect(f.request).toHaveBeenCalledWith('chat.save', { messages: messages().slice(0, count), metadata: { tainted: false, opaque: { replacement: true }, newKey: 'literal' } });
            expect(f.script.chat_metadata).toEqual({ tainted: false, opaque: { keep: true } });
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('supports four positional arguments and explicit empty chatData precedence', async () => {
        const f = await fixture();
        try {
            await f.script.saveChat('Selected', { positional: true }, '0', false);
            expect(f.request.mock.calls[0]).toEqual(['chat.save', { messages: messages().slice(0, 1), metadata: { tainted: false, opaque: { keep: true }, positional: true } }]);
            const mesId = { valueOf() { throw Error('chatData must take precedence'); } };
            await f.script.saveChat({ chatData: [], mesId });
            expect(f.request.mock.calls[1]).toEqual(['chat.save', { messages: [], metadata: { tainted: false, opaque: { keep: true } } }]);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('a synthesized empty variable facade cannot turn a default save into a metadata change', async () => {
        const f = await fixture({ browserMacros: { initialize: async () => {}, flush: async () => {}, getVariables: () => ({}) } });
        try {
            await f.script.saveChat();
            expect(f.request).toHaveBeenCalledWith('chat.save', { messages: messages(), metadata: { tainted: false, opaque: { keep: true } } });
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('accepts plain options and raw JSON from a source child realm', async () => {
        const f = await fixture();
        const options = vm.runInNewContext('({chatData:[{mes:"child literal {{user}}",opaque:{kept:true}}],withMetadata:{child:{saved:true}}})');
        try {
            await f.script.saveChat(options);
            expect(f.request).toHaveBeenCalledWith('chat.save', { messages: [{ mes: 'child literal {{user}}', opaque: { kept: true } }], metadata: { tainted: false, opaque: { keep: true }, child: { saved: true } } });
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('captures caller data before await and serializes current variables after macro flush', async () => {
        let release, enter, variables = { pending: 'before' };
        const entered = new Promise(resolve => { enter = resolve; }), flushed = new Promise(resolve => { release = resolve; });
        const f = await fixture({ browserMacros: { initialize: async () => {}, flush: () => { enter(); return flushed; }, getVariables: () => variables } });
        const data = [{ name: 'Literal', mes: '{{macro}}', extra: { keep: true } }], metadata = { nested: { captured: true } };
        try {
            const pending = f.script.saveChat({ chatData: data, withMetadata: metadata });
            await entered; expect(f.request).not.toHaveBeenCalled();
            data[0].mes = 'Mutated'; data[0].extra.keep = false; metadata.nested.captured = false;
            variables = { pending: 'after', committed: true }; release();
            await expect(pending).resolves.toBeUndefined();
            expect(f.request).toHaveBeenCalledWith('chat.save', { messages: [{ name: 'Literal', mes: '{{macro}}', extra: { keep: true } }], metadata: { tainted: false, opaque: { keep: true }, variables: { pending: 'after', committed: true }, nested: { captured: true } } });
            expect(f.script.chat).toEqual(messages()); expect(f.script.chat_metadata.nested).toBeUndefined();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([
        null, [], { unknown: true }, { chatName: 'Other' }, { chatName: 1 }, { force: true }, { force: 'false' },
        { withMetadata: null }, { withMetadata: [] }, { withMetadata: 'text' }, { withMetadata: new Date() },
        { chatData: null }, { chatData: {} }, { chatData: [null] }, { chatData: [[]] },
        { chatData: [{ mes: 1 }] }, { chatData: [{ name: false, mes: 'text' }] },
        { chatData: [{ mes: 'text', is_user: 1 }] }, { chatData: [{ mes: 'text', is_system: 'false' }] },
        { chatData: [{ mes: 'text', chat_metadata: {} }] }, { chatData: [{ mes: 'text', opaque: Infinity }] },
    ].map(options => [options]))('rejects invalid options or raw JSON %p before macros and requests', async options => {
        const flush = jest.fn(), f = await fixture({ browserMacros: { initialize: async () => {}, flush } });
        try {
            await expect(f.script.saveChat(options)).rejects.toThrow();
            expect(flush).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([
        { characters: [] },
        { characters: [{ name: 'Ada', avatar: 'ada.png' }], characterId: 0 },
        { characters: [{ name: 'Ada', avatar: 'ada.png' }], characterId: 0, groupId: 'group', chatId: 'Selected' },
    ])('rejects unselected or group conversations before inspecting options %p', async selected => {
        const flush = jest.fn(), f = await fixture({ browserMacros: { initialize: async () => {}, flush } }, selected);
        try {
            await expect(f.script.saveChat(new Proxy({}, { ownKeys() { throw Error('Must not inspect options'); } }))).rejects.toThrow(/selected character chat|group chat/);
            expect(flush).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('does not inspect inputs without browser data approval', async () => {
        const f = await fixture({ browserDataEnabled: false });
        try {
            await expect(f.script.saveChat(new Proxy({}, { ownKeys() { throw Error('Must not inspect'); } }))).rejects.toThrow('approved browser data');
            expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('propagates a failed macro flush without admitting a save', async () => {
        const f = await fixture({ browserMacros: { initialize: async () => {}, flush: async () => { throw Error('Macro publication failed'); } } });
        try { await expect(f.script.saveChat()).rejects.toThrow('Macro publication failed'); expect(f.request).not.toHaveBeenCalled(); }
        finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['snapshot', 'pagehide', 'freeze', 'document', 'parent'].flatMap(boundary => ['saveChat', 'saveChatConditional', 'saveMetadata'].map(method => [boundary, method])))('does not submit an obsolete capture after %s drift during %s flush', async (boundary, method) => {
        let release, enter;
        const entered = new Promise(resolve => { enter = resolve; }), flushed = new Promise(resolve => { release = resolve; });
        const f = await fixture({ browserMacros: { initialize: async () => {}, flush: () => { enter(); return flushed; } } });
        try {
            const pending = f.script[method](); await entered;
            if (boundary === 'snapshot') f.script.updateChatMetadata({ changed: true });
            else if (boundary === 'document') Object.defineProperty(f.window.document, 'defaultView', { value: {}, configurable: true });
            else if (boundary === 'parent') f.window.parent = {};
            else f.window.dispatchEvent(new f.window.Event(boundary));
            release(); await expect(pending).rejects.toThrow(/snapshot was replaced|conversation is not active/);
            expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([
        { fresh: false, requiresReview: false }, { fresh: true }, { fresh: true, requiresReview: 'false' },
        { status: 'pending' }, { status: 'done', error: { message: 'Unknown save outcome' } },
    ])('rejects duplicate, unknown, or invalid receipts %p', async receipt => {
        const f = await fixture(); f.request.mockResolvedValueOnce(receipt);
        try { await expect(f.script.saveChat()).rejects.toThrow(); expect(f.request).toHaveBeenCalledTimes(1); expect(f.script.chat).toEqual(messages()); }
        finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('propagates native request failure once without changing source data', async () => {
        const f = await fixture(), before = JSON.stringify(f.script.getChatSnapshot()); f.request.mockRejectedValueOnce(Error('unknown; do not replay'));
        try {
            await expect(f.script.saveChat()).rejects.toThrow('unknown; do not replay');
            expect(f.request).toHaveBeenCalledTimes(1); expect(JSON.stringify(f.script.getChatSnapshot())).toBe(before);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('requires review after publication without updating the source snapshot or retrying', async () => {
        const f = await fixture(), before = JSON.stringify(f.script.getChatSnapshot());
        f.request.mockResolvedValueOnce({ fresh: true, requiresReview: true });
        try {
            await expect(f.script.saveChat({ chatData: [{ name: 'Ada', mes: 'Replacement' }] })).rejects.toThrow(/approval|active|review/);
            expect(f.request).toHaveBeenCalledTimes(1); expect(JSON.stringify(f.script.getChatSnapshot())).toBe(before);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
});

describe('source device downloads', () => {
    function downloads(enabled = true) {
        const events = new EventTarget(), anchor = { href: '', download: '', click: jest.fn() };
        const window = { parent: {}, Blob: jest.fn(function (parts, options) { return new Blob(parts, options); }),
            URL: { createObjectURL: jest.fn(() => 'blob:owned-download'), revokeObjectURL: jest.fn() },
            addEventListener: events.addEventListener.bind(events) };
        window.document = { defaultView: window, createElement: jest.fn(() => anchor) };
        const { utils } = installCore(window, { unsupported, clean: value => value, diagnostic: () => {}, downloadsEnabled: enabled }, {}, 'en');
        return { window, anchor, utils, retire: type => events.dispatchEvent(new Event(type)) };
    }
    test.each(['', '原文😀\n', new Uint8Array([0, 255, 128]), new Blob(['Blob content\n'])])('preserves source BlobPart bytes and filename/MIME for %p', async content => {
        const f = downloads();
        expect(f.utils.download(content, '原文 file.bin', 'application/octet-stream')).toBeUndefined();
        const blob = f.window.URL.createObjectURL.mock.calls[0][0];
        expect(Buffer.from(await blob.arrayBuffer())).toEqual(Buffer.from(await new Blob([content]).arrayBuffer()));
        expect(blob.type).toBe('application/octet-stream');
        expect(f.anchor.download).toBe('原文 file.bin');
        expect(f.anchor.click).toHaveBeenCalledTimes(1);
        expect(f.window.URL.revokeObjectURL).toHaveBeenCalledWith('blob:owned-download');
    });
    test('does not inspect or allocate content without independent downloads approval', () => {
        const f = downloads(false), toString = jest.fn(() => { throw Error('Content must not be inspected'); });
        expect(() => f.utils.download({ toString }, 'file.txt', 'text/plain')).toThrow('explicit downloads approval');
        expect(toString).not.toHaveBeenCalled(); expect(f.window.Blob).not.toHaveBeenCalled();
        expect(f.window.document.createElement).not.toHaveBeenCalled();
    });
    test.each(['pagehide', 'freeze', 'document', 'parent'])('rejects retained utility calls after %s without another click or URL', reason => {
        const f = downloads();
        if (reason === 'document') f.window.document = { defaultView: f.window };
        else if (reason === 'parent') f.window.parent = {};
        else f.retire(reason);
        expect(() => f.utils.download('text', 'file.txt', 'text/plain')).toThrow('stopped or replaced');
        expect(f.window.URL.createObjectURL).not.toHaveBeenCalled(); expect(f.anchor.click).not.toHaveBeenCalled();
    });
    test('does not click or retain an object URL when content coercion retires the realm', () => {
        const f = downloads();
        expect(() => f.utils.download({ toString() { f.retire('freeze'); return 'text'; } }, 'file.txt', 'text/plain')).toThrow('stopped or replaced');
        expect(f.window.URL.createObjectURL).not.toHaveBeenCalled(); expect(f.anchor.click).not.toHaveBeenCalled();
    });
    test('revokes its URL after a failed click without retry or false success', () => {
        const f = downloads(); f.anchor.click.mockImplementation(() => { throw Error('Browser denied download'); });
        expect(() => f.utils.download('text', 'file.txt', 'text/plain')).toThrow('Browser denied download');
        expect(f.anchor.click).toHaveBeenCalledTimes(1);
        expect(f.window.URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    });
});

describe('source Prompt Manager browser context', () => {
    test.each(['pagehide', 'freeze', 'document', 'parent'])('retires retained collection ownership after %s', async reason => {
        const f = await swipeRuntime([], {}, {}, { characters: [], groupId: 'group', groupMembers: ['alpha.png', 'missing.png', 'beta.png'], chatId: 'shared' });
        try {
            const read = f.script.getPromptManagerContext, owner = read();
            expect(owner.groupMembers).toEqual(['alpha.png', 'missing.png', 'beta.png']);
            expect(read()).toBe(owner); expect(Object.isFrozen(owner.groupMembers)).toBe(true);
            expect(Object.keys(f.script)).not.toContain('getPromptManagerContext');
            if (reason === 'document') Object.defineProperty(f.window.document, 'defaultView', { value: {}, configurable: true });
            else if (reason === 'parent') f.window.parent = {};
            else f.window.dispatchEvent(new f.window.Event(reason));
            expect(() => read()).toThrow('owning browser conversation is not active');
            expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
});

describe('source Data Bank attachment catalogs', () => {
    test.each([true, false])('deletes only the selected descriptor and notifies after unlink and byte removal (confirm=%s)', async confirm => {
        const row = { url: '/users/files/orig.txt', name: 'Original' }, catalog = { global: [row], character: {}, disabled: [] };
        const fileAttachments = { deleteFileFromServer: jest.fn(async () => { expect(fileAttachments.getDataBankAttachments()).toEqual([]); }) };
        const f = await swipeRuntime([], {}, { browserDataEnabled: true, filesEnabled: true, fileAttachments, uploadDataBankAttachment: jest.fn(), isManagedBrowserActive: () => true }, undefined, catalog);
        try {
            const notify = jest.fn(() => expect(fileAttachments.deleteFileFromServer).toHaveBeenCalledWith(row.url, !confirm));
            const prompt = jest.spyOn(f.popup, 'callGenericPopup').mockResolvedValueOnce(0).mockResolvedValueOnce(1);
            await expect(fileAttachments.deleteAttachment({ ...row, name: 'Stale' }, 'global', notify)).rejects.toThrow('existing');
            if (confirm) await fileAttachments.deleteAttachment(row, 'global', notify);
            expect(f.request).not.toHaveBeenCalled(); expect(notify).not.toHaveBeenCalled();
            f.request.mockResolvedValueOnce({ revision: 'rev', catalog }).mockResolvedValueOnce({ url: row.url, catalog: { ...catalog, global: [] } });
            await fileAttachments.deleteAttachment(row, 'global', notify, confirm);
            expect(prompt).toHaveBeenCalledTimes(confirm ? 2 : 0);
            expect(f.request).toHaveBeenLastCalledWith('attachments.change', { target: 'global', expectedRevision: 'rev', url: row.url, action: 'unlink' });
            expect(fileAttachments.deleteFileFromServer).toHaveBeenCalledTimes(1); expect(notify).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([true, false])('stopped or read-only owners cannot confirm a deletion (files=%s)', async filesEnabled => {
        const row = { url: '/user/files/a.txt', name: 'A' }, notify = jest.fn(), fileAttachments = { deleteFileFromServer: jest.fn() };
        let active = true;
        const f = await swipeRuntime([], {}, { browserDataEnabled: true, filesEnabled, fileAttachments, uploadDataBankAttachment: jest.fn(), isManagedBrowserActive: () => active }, undefined, { global: [row], character: {}, disabled: [] });
        try {
            const prompt = jest.spyOn(f.popup, 'callGenericPopup').mockImplementation(async () => { active = false; return 1; });
            await expect(fileAttachments.deleteAttachment(row, 'global', notify)).rejects.toThrow(filesEnabled ? /active|stopped|replaced/ : /files approval/);
            expect(prompt).toHaveBeenCalledTimes(filesEnabled ? 1 : 0);
            expect(f.request).not.toHaveBeenCalled(); expect(fileAttachments.deleteFileFromServer).not.toHaveBeenCalled(); expect(notify).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['global', 'chat', 'character'])('uploads and links %s through its inspected revision and refreshes retained source readers', async target => {
        const fileAttachments = {}, attachment = { url: '/user/files/bank.txt', size: 6, name: 'Notes.txt', created: 123 };
        const uploadDataBankAttachment = jest.fn(async () => attachment), publish = jest.fn();
        const f = await swipeRuntime([{ name: 'Ada', mes: 'Keep' }], { opaque: true }, { browserDataEnabled: true, filesEnabled: true, fileAttachments, uploadDataBankAttachment, publish, browserMacros: { initialize: async () => {} }, isManagedBrowserActive: () => true });
        try {
            const reader = fileAttachments.getDataBankAttachments, metadata = f.script.chat_metadata, chat = f.script.chat;
            f.request.mockImplementation(async operation => operation === 'attachments.inspect' ? { revision: 'inspected' } : { url: attachment.url, catalog: { global: target === 'global' ? [attachment] : [], disabled: [], character: target === 'character' ? { 'ada.png': [attachment] } : {} }, chatMetadata: target === 'chat' ? { opaque: true, attachments: [attachment] } : { opaque: 'unrelated' } });
            await expect(fileAttachments.uploadFileAttachmentToServer({ name: 'Notes.txt' }, target)).resolves.toBe(attachment.url);
            expect(reader()).toEqual([attachment]);
            expect(f.script.chat).toBe(chat); expect(f.script.chat_metadata).toBe(metadata);
            expect(metadata.opaque).toBe(true);
            if (target === 'chat') expect(metadata.attachments).toEqual([attachment]);
            expect(f.request).toHaveBeenNthCalledWith(1, 'attachments.inspect', { target, ...(target === 'character' ? { avatar: 'ada.png' } : {}) });
            expect(f.request).toHaveBeenNthCalledWith(2, 'attachments.link', { target, ...(target === 'character' ? { avatar: 'ada.png' } : {}), expectedRevision: 'inspected', attachment });
            expect(uploadDataBankAttachment).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('cancelling a Slash upload stops conversion and never submits the link', async () => {
        const command = new AbortController(), fileAttachments = {};
        const uploadDataBankAttachment = jest.fn(async (_file, signal) => {
            command.abort();
            expect(signal.aborted).toBe(true);
            return { url: '/user/files/bank.txt', size: 6, name: 'Notes.txt', created: 123 };
        });
        const f = await swipeRuntime([], {}, { browserDataEnabled: true, filesEnabled: true, fileAttachments, uploadDataBankAttachment });
        try {
            f.request.mockResolvedValue({ revision: 'inspected' });
            const controller = { signal: command.signal, addEventListener: command.signal.addEventListener.bind(command.signal), removeEventListener: command.signal.removeEventListener.bind(command.signal) };
            await expect(fileAttachments.uploadFileAttachmentToServer({ name: 'Notes.txt' }, 'chat', controller)).rejects.toThrow('cancelled');
            expect(f.request).toHaveBeenCalledTimes(1);
            expect(fileAttachments.getDataBankAttachments()).toEqual([]);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('refuses a changed descriptor and stops a cancelled unlink before deleting stored bytes', async () => {
        const row = { name: 'Original', url: '/users/files/original.txt' };
        const fileAttachments = { deleteFileFromServer: jest.fn() };
        let change;
        const command = new AbortController();
        const f = await swipeRuntime([], {}, { browserDataEnabled: true, filesEnabled: true, fileAttachments, uploadDataBankAttachment: jest.fn(), setDataBankChange: fn => { change = fn; } });
        try {
            f.request.mockResolvedValueOnce({ revision: 'changed', catalog: { global: [{ ...row, name: 'New' }] } });
            await expect(change('unlink', 'global', row)).rejects.toThrow('selection changed');
            f.request.mockResolvedValueOnce({ revision: 'current', catalog: { global: [row] } }).mockImplementationOnce(async () => { command.abort(); return { url: row.url, catalog: { global: [], disabled: [], character: {} } }; });
            const controller = { signal: command.signal, addEventListener: command.signal.addEventListener.bind(command.signal), removeEventListener: command.signal.removeEventListener.bind(command.signal) };
            await expect(change('unlink', 'global', row, controller)).rejects.toThrow('cancelled');
            expect(fileAttachments.deleteFileFromServer).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['pagehide', 'freeze', 'owner'])('does not link a pending upload after %s retires its owner', async reason => {
        let release, active = true;
        const fileAttachments = {}, uploadDataBankAttachment = jest.fn(() => new Promise(resolve => { release = resolve; }));
        const f = await swipeRuntime([], {}, { browserDataEnabled: true, filesEnabled: true, fileAttachments, uploadDataBankAttachment, isManagedBrowserActive: () => active });
        try {
            f.request.mockResolvedValue({ revision: 'inspected' });
            const pending = fileAttachments.uploadFileAttachmentToServer({ name: 'Notes.txt' }, 'global');
            while (!release) await Promise.resolve();
            if (reason === 'owner') active = false; else f.window.dispatchEvent(new f.window.Event(reason));
            release({ url: '/user/files/bank.txt', size: 6, name: 'Notes.txt', created: 123 });
            await expect(pending).rejects.toThrow(/not active|stopped or replaced/);
            expect(f.request).toHaveBeenCalledTimes(1);
            expect(uploadDataBankAttachment.mock.calls[0][1].aborted).toBe(reason !== 'owner');
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('never retries an uncertain link and leaves its local catalog unchanged', async () => {
        const fileAttachments = {}, attachment = { url: '/user/files/bank.txt', size: 6, name: 'Notes.txt', created: 123 };
        const uploadDataBankAttachment = jest.fn(async () => attachment);
        const f = await swipeRuntime([], {}, { browserDataEnabled: true, filesEnabled: true, fileAttachments, uploadDataBankAttachment });
        try {
            f.request.mockImplementation(async operation => { if (operation === 'attachments.inspect') return { revision: 'inspected' }; throw Error('unknown link outcome'); });
            await expect(fileAttachments.uploadFileAttachmentToServer({ name: 'Notes.txt' }, 'global')).rejects.toThrow('unknown link outcome');
            expect(uploadDataBankAttachment).toHaveBeenCalledTimes(1); expect(f.request).toHaveBeenCalledTimes(2);
            expect(fileAttachments.getDataBankAttachments()).toEqual([]);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('queries metadata in source order with strict URL filtering and no file reads or writes', async () => {
        const shared = { name: 'Shared', url: 'same', opaque: { retained: true } }, disabled = { name: 'Disabled', url: 'disabled' };
        const catalog = { global: [shared, disabled, null, { name: 'Uppercase', url: 'DISABLED' }], character: { 'ada.png': [shared, { name: 'Character' }] }, disabled: ['disabled', null] };
        const metadata = { attachments: [{ name: 'Chat', url: 'chat' }, disabled] }, before = JSON.stringify([catalog, metadata]);
        const fileAttachments = {}, { window, request, script } = await swipeRuntime([], metadata, { browserDataEnabled: true, fileAttachments }, undefined, catalog);
        try {
            const all = fileAttachments.getDataBankAttachments();
            expect(all.map(entry => entry?.name)).toEqual(['Shared', undefined, 'Uppercase', 'Chat', 'Shared', 'Character']);
            expect(all[0]).toBe(all[4]); expect(Object.isFrozen(all[0].opaque)).toBe(true);
            expect(() => { all[0].name = 'Must not save'; }).toThrow();
            all.pop(); expect(fileAttachments.getDataBankAttachments()).toHaveLength(6);
            expect(fileAttachments.getDataBankAttachments(true)).toHaveLength(8);
            expect(fileAttachments.getDataBankAttachmentsForSource('global')).toEqual(catalog.global);
            expect(fileAttachments.getDataBankAttachmentsForSource('chat', false)).toEqual([metadata.attachments[0]]);
            expect(fileAttachments.getDataBankAttachmentsForSource('character')).toEqual(catalog.character['ada.png']);
            for (const source of ['GLOBAL', '', undefined, null, 'constructor']) expect(fileAttachments.getDataBankAttachmentsForSource(source)).toEqual([]);
            await script.printMessages(); expect(fileAttachments.getDataBankAttachments()).toHaveLength(6);
            expect(request).not.toHaveBeenCalled(); expect(JSON.stringify([catalog, metadata])).toBe(before);
            window.dispatchEvent(new window.Event('freeze'));
            expect(() => fileAttachments.getDataBankAttachments()).toThrow('owning browser document is not active');
            expect(() => fileAttachments.getDataBankAttachmentsForSource('global')).toThrow('owning browser document is not active');
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('follows temporary group speakers and current metadata without inferring a member or saving containers', async () => {
        const catalog = { global: [], character: { 'ada.png': [{ name: 'Ada' }], 'bee.png': [{ name: 'Bee' }] }, disabled: [] };
        const fileAttachments = {}, metadata = {}, selection = { characters: [{ name: 'Ada', avatar: 'ada.png' }, { name: 'Bee', avatar: 'bee.png' }], groupId: 'group', groupMembers: ['ada.png', 'bee.png'] };
        const { window, request, script } = await swipeRuntime([], metadata, { browserDataEnabled: true, fileAttachments, browserMacros: { initialize: async () => {} } }, selection, catalog);
        try {
            expect(fileAttachments.getDataBankAttachments()).toEqual([]); expect(metadata).toEqual({});
            script.setGroupCharacter(0); expect(fileAttachments.getDataBankAttachmentsForSource('character')).toEqual([{ name: 'Ada' }]);
            script.setGroupCharacter(1); expect(fileAttachments.getDataBankAttachments()).toEqual([{ name: 'Bee' }]);
            script.updateChatMetadata({ attachments: [{ name: 'New chat' }] });
            expect(fileAttachments.getDataBankAttachments().map(entry => entry.name)).toEqual(['New chat', 'Bee']);
            script.setGroupCharacter(undefined); expect(fileAttachments.getDataBankAttachments()).toEqual([{ name: 'New chat' }]);
            expect(request).not.toHaveBeenCalled();
            window.dispatchEvent(new window.Event('pagehide'));
            expect(() => fileAttachments.getDataBankAttachmentsForSource('chat')).toThrow('owning browser document is not active');
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
});

describe('source message visibility helpers', () => {
    const messages = () => [{ name: 'Ada', mes: 'One' }, { name: 'Bee', mes: 'Two' }, { name: ' Ada ', mes: 'Three' }, { name: 'Ada', mes: 'Four' }];
    test.each([
        [[0, 3, false], [0, 1, 2, 3], true], [[-20, 20, true], [0, 1, 2, 3], false],
        [[2, 0, false], [2], true], [[0, 3, false, 'Ada'], [0, 3], true], [[0, 3, true, ' Ada '], [2], false],
        [['01', 3, false], [2, 3], true], [[null, 2, false], [1, 2], true], [['0', '3', 1], [0, 1, 2, 3], false],
    ])('selects source range %p without thawing canonical rows', async (args, ids, hidden) => {
        const fileAttachments = {}, setMessageVisibility = jest.fn(async () => '');
        const f = await swipeRuntime(messages(), {}, { browserDataEnabled: true, fileAttachments, setMessageVisibility }), before = JSON.stringify(f.script.chat);
        try {
            await expect(fileAttachments.hideChatMessageRange(...args)).resolves.toBeUndefined();
            expect(setMessageVisibility).toHaveBeenCalledTimes(1); expect(setMessageVisibility).toHaveBeenCalledWith(ids, hidden);
            expect(JSON.stringify(f.script.chat)).toBe(before); expect(Object.isFrozen(f.script.chat[0])).toBe(true); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([[NaN, 3, false], [3, 1, false], [0.5, 3, false], [0, 3, false, 'ada'], [20, 30, true], ['2', '10', false]].map(args => [args]))('keeps unmatched source range %p local without an admission', async args => {
        const fileAttachments = {}, setMessageVisibility = jest.fn(), f = await swipeRuntime(messages(), {}, { browserDataEnabled: true, fileAttachments, setMessageVisibility });
        try { await expect(fileAttachments.hideChatMessageRange(...args)).resolves.toBeUndefined(); expect(setMessageVisibility).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled(); }
        finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('legacy helpers ignore the DOM argument and preserve source hide/unhide booleans', async () => {
        const fileAttachments = {}, setMessageVisibility = jest.fn(async () => ''), f = await swipeRuntime(messages(), {}, { browserDataEnabled: true, fileAttachments, setMessageVisibility });
        try {
            const ignored = new Proxy({}, { get() { throw Error('Unused source DOM argument must not be read'); } });
            await fileAttachments.hideChatMessage(1, ignored); await fileAttachments.unhideChatMessage(2, ignored);
            expect(setMessageVisibility.mock.calls).toEqual([[[1], true], [[2], false]]);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['pagehide', 'freeze', 'document', 'parent'])('rejects pending and retained helpers after %s without display publication', async reason => {
        let release;
        const fileAttachments = {}, setMessageVisibility = jest.fn(() => new Promise(resolve => { release = resolve; })), f = await swipeRuntime(messages(), {}, { browserDataEnabled: true, fileAttachments, setMessageVisibility });
        try {
            const pending = fileAttachments.hideChatMessage(0);
            if (reason === 'document') Object.defineProperty(f.window.document, 'defaultView', { value: {}, configurable: true });
            else if (reason === 'parent') f.window.parent = {};
            else f.window.dispatchEvent(new f.window.Event(reason));
            release(''); await expect(pending).rejects.toThrow('owning browser conversation is not active');
            await expect(fileAttachments.unhideChatMessage(0)).rejects.toThrow('owning browser conversation is not active'); expect(setMessageVisibility).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('propagates an uncertain mutation once without modifying the captured DOM', async () => {
        const fileAttachments = {}, setMessageVisibility = jest.fn(async () => { throw Error('unknown; do not replay'); }), f = await swipeRuntime(messages(), {}, { browserDataEnabled: true, fileAttachments, setMessageVisibility });
        try {
            const before = f.window.document.getElementById('chat').innerHTML;
            await expect(fileAttachments.hideChatMessageRange(0, 2, false)).rejects.toThrow('unknown');
            expect(f.window.document.getElementById('chat').innerHTML).toBe(before); expect(setMessageVisibility).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('live visibility updates matching mounted buttons twice without replacing message bodies or stale snapshots', async () => {
        const fileAttachments = {}, diagnostic = jest.fn();
        const setMessageVisibility = jest.fn(async (_ids, _hidden, saved) => saved('b'.repeat(64)));
        const f = await swipeRuntime(messages(), {}, { liveChatEnabled: true, browserDataEnabled: true, fileAttachments, setMessageVisibility, diagnostic });
        try {
            await f.script.printMessages();
            const row = f.window.document.querySelector('#chat > .mes'), text = row.querySelector('.mes_text'), original = f.script.chat;
            await fileAttachments.hideChatMessageRange(0, 3, false, 'Ada');
            expect(f.script.chat.map(row => row.is_system)).toEqual([true, undefined, undefined, true]);
            expect(f.script.chat[1]).toBe(original[1]); expect(original[0].is_system).toBeUndefined();
            for (const [action, hidden] of [['unhide', false], ['hide', true]]) {
                const button = row.querySelector('.mes_' + action);
                expect(button.hidden).toBe(false); button.dispatchEvent(new f.window.Event('click'));
                await new Promise(resolve => setTimeout(resolve, 0));
                expect(f.script.chat[0].is_system).toBe(hidden); expect(row.getAttribute('is_system')).toBe(String(hidden));
                expect(row.querySelector('.mes_text')).toBe(text); expect(button.hidden).toBe(true); expect(button.disabled).toBe(false);
            }
            expect(diagnostic).not.toHaveBeenCalled(); expect(setMessageVisibility).toHaveBeenCalledTimes(3);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([[false, false], [true, false], [false, true], [true, true]])('message controls hide=%s initial=%s submit one selected row without optimistic changes', async (hidden, initial) => {
        let release;
        const fileAttachments = {}, diagnostic = jest.fn(), setMessageVisibility = jest.fn(() => new Promise(resolve => { release = resolve; }));
        const f = await swipeRuntime([{ name: 'Ada', mes: 'Literal {{user}}', is_system: hidden }, { name: 'Bee', mes: 'Opaque sibling', extra: { vendor: '保持' } }], {}, {
            browserDataEnabled: true, fileAttachments, setMessageVisibility, diagnostic,
        });
        try {
            await f.script.printMessages();
            if (initial) await f.script.renderInitialChat([{ index: 0, isUser: false }, { index: 1, isUser: false }]);
            const row = f.window.document.querySelector('#chat > .mes'), hide = row.querySelector('.mes_hide'), unhide = row.querySelector('.mes_unhide');
            expect(hide.hidden).toBe(hidden); expect(unhide.hidden).toBe(!hidden);
            const before = row.querySelector('.mes_text').innerHTML, source = JSON.stringify(f.script.chat), button = hidden ? unhide : hide;
            button.dispatchEvent(new f.window.Event('click')); button.dispatchEvent(new f.window.Event('click'));
            expect(setMessageVisibility.mock.calls).toEqual([[[0], !hidden]]);
            expect(hide.disabled).toBe(true); expect(unhide.disabled).toBe(true);
            expect(row.getAttribute('is_system')).toBe(String(hidden)); expect(JSON.stringify(f.script.chat)).toBe(source);
            release(''); await new Promise(resolve => setTimeout(resolve, 0));
            expect(row.querySelector('.mes_text').innerHTML).toBe(before); expect(row.getAttribute('is_system')).toBe(String(hidden));
            expect(hide.disabled).toBe(false); expect(unhide.disabled).toBe(false); expect(JSON.stringify(f.script.chat)).toBe(source);
            expect(diagnostic).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['conflict', 'unknown; do not replay'])('message controls diagnose %s once and do not resubmit on another click', async error => {
        const fileAttachments = {}, diagnostic = jest.fn(), setMessageVisibility = jest.fn(async () => { throw Error(error); });
        const f = await swipeRuntime(messages(), {}, { browserDataEnabled: true, fileAttachments, setMessageVisibility, diagnostic });
        try {
            await f.script.printMessages(); const row = f.window.document.querySelector('#chat > .mes'), button = row.querySelector('.mes_hide');
            button.dispatchEvent(new f.window.Event('click')); await new Promise(resolve => setTimeout(resolve, 0));
            button.dispatchEvent(new f.window.Event('click')); await new Promise(resolve => setTimeout(resolve, 0));
            expect(setMessageVisibility).toHaveBeenCalledTimes(1); expect(diagnostic).toHaveBeenCalledTimes(1); expect(diagnostic.mock.calls[0][0].message).toBe(error);
            expect(row.getAttribute('is_system')).toBe('false'); expect(f.script.chat[0]).not.toHaveProperty('is_system');
            expect(button.disabled).toBe(true); expect(row.querySelector('.mes_text').textContent).toBe('One');
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['detach', 'index', 'clear', 'pagehide', 'freeze', 'document', 'parent', 'owner'])('message controls reject a retired %s row before mutation', async reason => {
        let active = true;
        const fileAttachments = {}, diagnostic = jest.fn(), setMessageVisibility = jest.fn(async () => '');
        const f = await swipeRuntime(messages(), {}, { browserDataEnabled: true, fileAttachments, setMessageVisibility, diagnostic, isManagedBrowserActive: () => active });
        try {
            await f.script.printMessages(); const row = f.window.document.querySelector('#chat > .mes'), button = row.querySelector('.mes_hide');
            if (reason === 'detach') row.remove();
            else if (reason === 'index') row.setAttribute('mesid', '1');
            else if (reason === 'clear') f.script.clearChat();
            else if (reason === 'document') Object.defineProperty(f.window.document, 'defaultView', { value: {}, configurable: true });
            else if (reason === 'parent') f.window.parent = {};
            else if (reason === 'owner') active = false;
            else f.window.dispatchEvent(new f.window.Event(reason));
            button.dispatchEvent(new f.window.Event('click')); await new Promise(resolve => setTimeout(resolve, 0));
            expect(setMessageVisibility).not.toHaveBeenCalled(); expect(diagnostic).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['detach', 'pagehide', 'freeze'])('message controls do not republish or unlock a %s row after a pending receipt', async reason => {
        let release;
        const fileAttachments = {}, diagnostic = jest.fn(), setMessageVisibility = jest.fn(() => new Promise(resolve => { release = resolve; }));
        const f = await swipeRuntime(messages(), {}, { browserDataEnabled: true, fileAttachments, setMessageVisibility, diagnostic });
        try {
            await f.script.printMessages(); const row = f.window.document.querySelector('#chat > .mes'), button = row.querySelector('.mes_hide');
            button.dispatchEvent(new f.window.Event('click'));
            if (reason === 'detach') row.remove(); else f.window.dispatchEvent(new f.window.Event(reason));
            release(''); await new Promise(resolve => setTimeout(resolve, 0));
            expect(setMessageVisibility).toHaveBeenCalledTimes(1); expect(button.disabled).toBe(true); expect(row.getAttribute('is_system')).toBe('false');
            expect(f.script.chat[0]).not.toHaveProperty('is_system'); expect(diagnostic).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([{ browserDataEnabled: false }, { setMessageVisibility: undefined }])('message controls are absent without their approved binding %p', async denied => {
        const f = await swipeRuntime(messages(), {}, { browserDataEnabled: true, fileAttachments: {}, setMessageVisibility: jest.fn(), ...denied });
        try { await f.script.printMessages(); expect(f.window.document.querySelector('.mes_hide, .mes_unhide')).toBeNull(); }
        finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
});

describe('source reasoning collapse control', () => {
    const messages = () => [
        { name: 'Ada', mes: 'Open', extra: { reasoning: 'First reasoning' } },
        { name: 'Ada', mes: 'Empty', extra: { reasoning_duration: 1000 } },
        { name: 'Ada', mes: 'Closed', extra: { reasoning: 'Closed reasoning' } },
        { name: 'Ada', mes: 'Open too', extra: { reasoning: 'Last reasoning' } },
    ];
    const settings = { reasoning: { show_hidden: true, auto_expand: true } };
    test.each(['initial', 'append', 'redraw', 'retained', 'retained-clone', 'showMore'])('binds source collapse after %s and clicks only remaining open headers', async mode => {
        const f = await swipeRuntime(messages(), {}, { reasoning: { getDisplaySettings: () => settings } });
        const { window, script, request } = f, document = window.document, chat = document.getElementById('chat');
        try {
            if (mode === 'initial') {
                for (const row of f.rows) row.setAttribute('ch_name', 'Ada');
                await script.renderInitialChat(f.rows.map((row, index) => ({ index, isUser: false })));
            } else if (mode === 'append') {
                chat.replaceChildren(); script.chat.forEach((message, forceId) => script.addOneMessage(message, { forceId, scroll: false }));
            } else {
                if (mode === 'showMore') window.__extensionChatLimit = 2;
                await script.printMessages();
                if (mode === 'redraw') await script.printMessages();
                if (mode === 'showMore') await script.showMoreMessages(2);
                if (mode === 'retained' || mode === 'retained-clone') {
                    if (mode === 'retained-clone') chat.querySelector('details').remove();
                    script.updateMessageBlock(0, script.chat[0]);
                }
            }
            const details = [...chat.querySelectorAll('.mes_reasoning_details')], before = script.chat;
            details[1].setAttribute('open', ''); details[2].removeAttribute('open');
            const observed = [], native = jest.fn(), bubbled = [];
            details.forEach((detail, index) => {
                const header = detail.querySelector('.mes_reasoning_header');
                window.jQuery(header).on('click', () => observed.push([index, details[1].hasAttribute('open')]));
                header.addEventListener('click', native);
            });
            document.addEventListener('click', event => bubbled.push(event.target.className));
            const emit = jest.spyOn(f.eventSource, 'emit'), emitAndWait = jest.spyOn(f.eventSource, 'emitAndWait');
            const button = details[0].querySelector('.mes_reasoning_close_all');
            expect(button.getAttribute('aria-label')).toBe('Collapse all reasoning blocks'); expect(button.type).toBe('button');
            const event = new window.Event('click', { bubbles: true, cancelable: true }); button.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(true); expect(observed).toEqual([[0, false], [3, false]]); expect(native).toHaveBeenCalledTimes(2);
            expect(bubbled).toEqual(['mes_reasoning_summary mes_reasoning_header', 'mes_reasoning_summary mes_reasoning_header']);
            expect(details[1].hasAttribute('open')).toBe(false); expect(details[2].hasAttribute('open')).toBe(false);
            // Linkedom has no native summary/details activation. Do not fake a
            // toggle: the real browser check owns the open -> closed assertion.
            expect(details[0].hasAttribute('open')).toBe(true); expect(details[3].hasAttribute('open')).toBe(true);
            expect(script.chat).toBe(before); expect(request).not.toHaveBeenCalled(); expect(emit).not.toHaveBeenCalled(); expect(emitAndWait).not.toHaveBeenCalled();
        } finally { delete window.__extensionChatLimit; window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each(['pagehide', 'freeze', 'inactive', 'parent', 'document', 'root', 'container', 'detached', 'detached-button', 'replaced', 'redraw'])('fences stale collapse controls after %s without native requests or header clicks', async boundary => {
        let active = true;
        const f = await swipeRuntime(messages(), {}, { reasoning: { getDisplaySettings: () => settings }, isManagedBrowserActive: () => active });
        const { window, script, request } = f, document = window.document;
        try {
            await script.printMessages();
            const chat = document.getElementById('chat'), row = chat.querySelector('.mes'), details = row.querySelector('details'), button = details.querySelector('.mes_reasoning_close_all');
            const empty = chat.querySelector('.mes[mesid="1"] details'); empty.setAttribute('open', '');
            const header = jest.fn(); window.jQuery(document).on('click', '.mes_reasoning_header', header);
            if (boundary === 'inactive') active = false;
            else if (boundary === 'parent') window.parent = {};
            else if (boundary === 'document') Object.defineProperty(document, 'defaultView', { value: {} });
            else if (boundary === 'root') document.documentElement.replaceWith(document.createElement('html'));
            else if (boundary === 'container') { const next = document.createElement('div'); next.id = 'chat'; chat.replaceWith(next); next.append(row, empty.closest('.mes')); }
            else if (boundary === 'detached') row.remove();
            else if (boundary === 'detached-button') button.remove();
            else if (boundary === 'replaced') details.replaceWith(details.cloneNode(true));
            else if (boundary === 'redraw') await script.printMessages();
            else window.dispatchEvent(new window.Event(boundary));
            const event = new window.Event('click', { bubbles: true, cancelable: true }); button.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(true); expect(empty.hasAttribute('open')).toBe(true); expect(header).not.toHaveBeenCalled(); expect(request).not.toHaveBeenCalled();
        } finally { window.parent = window; window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('stops collapse when a header listener retires the owning realm', async () => {
        const f = await swipeRuntime(messages(), {}, { reasoning: { getDisplaySettings: () => settings } });
        try {
            await f.script.printMessages();
            const details = [...f.window.document.querySelectorAll('#chat details')], later = jest.fn();
            f.window.jQuery(details[0]).find('.mes_reasoning_header').on('click', event => { event.preventDefault(); f.window.dispatchEvent(new f.window.Event('freeze')); });
            f.window.jQuery(details[3]).find('.mes_reasoning_header').on('click', later);
            details[0].querySelector('.mes_reasoning_close_all').click();
            expect(later).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
});

describe('isolated extension utility and script interfaces', () => {
    async function sourceMediaRuntime(message, overrides = {}) {
        let navigation;
        const fixture = await swipeRuntime([message], {}, {
            browserDataEnabled: true, filesEnabled: true, liveChatEnabled: true,
            isManagedBrowserActive: () => true, navigateMedia: jest.fn(),
            browserMedia: () => ({ dispose() {}, appendMediaToMessage(_message, _target, _behavior, adapter) { navigation = adapter; } }),
            ...overrides,
        });
        await fixture.script.printMessages();
        return { ...fixture, navigation, row: fixture.window.document.querySelector('#chat > .mes') };
    }
    async function delayedMediaRuntime(messages, overrides = {}) {
        const timers = new Map(); let nextTimer = 0;
        const fixture = await swipeRuntime(messages, {}, {
            getMediaDisplaySetting: () => 'list',
            browserMedia: (window, host) => installMedia({
                document: window.document, HTMLElement: window.HTMLElement, MutationObserver: window.MutationObserver, console: window.console,
                setTimeout(callback) { const id = ++nextTimer; timers.set(id, callback); return id; },
                clearTimeout(id) { timers.delete(id); },
            }, host),
            ...overrides,
        });
        return { ...fixture, async publishMedia() {
            for (let step = 0; step < 8; step++) await Promise.resolve();
            const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(callback => callback());
            for (let step = 0; step < 8; step++) await Promise.resolve();
        } };
    }
    test('keeps initial attachment loads and file viewing owned by the mounted row', async () => {
        const popups = [], message = { name: 'Ada', mes: 'Canonical', extra: {
            image: 'https://media.invalid/initial.png', file: { name: '原文.txt', size: 12, text: '<b>Literal 原文</b>' },
        } };
        const f = await delayedMediaRuntime([message], { popup: { POPUP_TYPE: { TEXT: 1 }, Popup: class {
            constructor(content) { popups.push(content); }
            async show() {}
            async completeCancelled() {}
        } } });
        try {
            const row = f.rows[0], before = JSON.stringify(f.script.chat);
            row.setAttribute('ch_name', 'Ada');
            await f.script.renderInitialChat([{ index: 0, isUser: false }]);
            await f.publishMedia();
            expect(f.window.document.querySelector('#chat > .mes')).toBe(row);
            expect(row.querySelector('.mes_img').getAttribute('src')).toBe('https://media.invalid/initial.png');
            f.window.hljs = { highlightElement() {} };
            row.querySelector('.mes_file_open').dispatchEvent(new f.window.Event('click'));
            await Promise.resolve();
            expect(popups).toHaveLength(1);
            expect(popups[0].querySelector('code').textContent).toBe('<b>Literal 原文</b>');
            expect(popups[0].querySelector('b')).toBeNull();
            expect(JSON.stringify(f.script.chat)).toBe(before); expect(f.request).not.toHaveBeenCalled();
            row.remove(); await f.publishMedia();
            expect(row.querySelector('.mes_img').hasAttribute('src')).toBe(false);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('does not start initial attachment reads when macro publication fails', async () => {
        const f = await delayedMediaRuntime([{ name: 'Ada', mes: 'Canonical', extra: { image: '/user/images/initial.png' } }], {
            browserMacros: { initialize: async () => {}, flush: async () => { throw Error('Macro publication failed'); } },
        });
        try {
            f.rows[0].setAttribute('ch_name', 'Ada'); const before = f.rows[0].outerHTML;
            await expect(f.script.renderInitialChat([{ index: 0, isUser: false }])).rejects.toThrow('Macro publication failed');
            await f.publishMedia();
            expect(f.rows[0].outerHTML).toBe(before); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['macro failure', 'clear', 'dispose', 'container replacement'])('does not start paged attachment reads before macro publication or after %s', async boundary => {
        let enter, release, reject;
        const entered = new Promise(resolve => { enter = resolve; });
        const flushed = new Promise((resolve, fail) => { release = resolve; reject = fail; });
        const f = await delayedMediaRuntime([
            { name: 'Ada', mes: 'Unpublished', extra: { image: '/user/images/paged.png' } },
            { name: 'Ada', mes: 'Existing page' },
        ], { browserMacros: { initialize: async () => {}, flush: () => { enter(); return flushed; } } });
        try {
            const chat = f.window.document.getElementById('chat');
            chat.replaceChildren(f.rows[1]);
            const before = chat.innerHTML, canonical = JSON.stringify(f.script.chat);
            const pending = f.script.showMoreMessages(1).then(() => null, error => error);
            await entered; await f.publishMedia();
            expect(f.request).not.toHaveBeenCalled();
            if (boundary === 'clear') await f.script.clearChat();
            else if (boundary === 'dispose') f.window.dispatchEvent(new f.window.Event('pagehide'));
            else if (boundary === 'container replacement') {
                const replacement = f.window.document.createElement('div'); replacement.id = 'chat'; replacement.textContent = 'Replacement page'; chat.replaceWith(replacement);
            }
            if (boundary === 'macro failure') reject(Error('Paged macro publication failed')); else release();
            expect(await pending).toBeInstanceOf(Error);
            await f.publishMedia();
            expect(f.request).not.toHaveBeenCalled();
            expect(JSON.stringify(f.script.chat)).toBe(canonical);
            if (boundary === 'macro failure' || boundary === 'dispose') expect(chat.innerHTML).toBe(before);
            if (boundary === 'clear') expect(chat.childNodes).toHaveLength(0);
            if (boundary === 'container replacement') expect(f.window.document.getElementById('chat').textContent).toBe('Replacement page');
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('keeps paged attachment loads and file controls owned by the newly mounted row', async () => {
        const popups = [], f = await delayedMediaRuntime([
            { name: 'Ada', mes: 'Earlier page', extra: { image: 'https://media.invalid/paged.png', file: { name: 'Earlier.txt', text: '<b>Literal earlier file</b>', size: 25 } } },
            { name: 'Ada', mes: 'Existing page' },
        ], { popup: { POPUP_TYPE: { TEXT: 1 }, Popup: class {
            constructor(content) { popups.push(content); }
            async show() {}
            async completeCancelled() {}
        } } });
        try {
            const chat = f.window.document.getElementById('chat'); chat.replaceChildren(f.rows[1]);
            const canonical = JSON.stringify(f.script.chat);
            await f.script.showMoreMessages(1); await f.publishMedia();
            const row = chat.querySelector('.mes[mesid="0"]');
            expect(row.querySelector('.mes_img').getAttribute('src')).toBe('https://media.invalid/paged.png');
            expect(chat.querySelector('.mes[mesid="1"]')).toBe(f.rows[1]);
            f.window.hljs = { highlightElement() {} };
            row.querySelector('.mes_file_open').click(); await Promise.resolve();
            expect(popups[0].querySelector('code').textContent).toBe('<b>Literal earlier file</b>');
            expect(popups[0].querySelector('b')).toBeNull();
            expect(JSON.stringify(f.script.chat)).toBe(canonical); expect(f.request).not.toHaveBeenCalled();
            row.remove(); await f.publishMedia();
            expect(row.querySelector('.mes_img').hasAttribute('src')).toBe(false);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });

    test.each(['append', 'swipe'].flatMap(mode => [true, false].map(scroll => [mode, scroll])))('compensates delayed attachment height only when %s scroll=%s', async (mode, scroll) => {
        const f = await delayedMediaRuntime([{ name: 'Ada', mes: 'First' }, { name: 'Ada', mes: 'Second' }]);
        try {
            await f.script.printMessages();
            const chat = f.window.document.getElementById('chat');
            Object.defineProperty(chat, 'scrollHeight', { get: () => chat.querySelector('.mes_img') ? 180 : 100 });
            chat.scrollTop = 17;
            f.script.addOneMessage({ name: 'Ada', mes: 'Delayed attachment', extra: { image: 'https://media.invalid/delayed.png' } }, {
                ...(mode === 'swipe' ? { type: 'swipe', forceId: 1 } : {}), insertAfter: 1, scroll, showSwipes: false,
            });
            expect(chat.scrollTop).toBe(17);
            await f.publishMedia();
            expect(chat.querySelector('.mes_img').getAttribute('src')).toBe('https://media.invalid/delayed.png');
            expect(chat.scrollTop).toBe(scroll ? 97 : 17);
            expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['initial', 'append', 'swipe', 'redraw'])('renders source file metadata after %s with a read-only canonical snapshot and no file read', async mode => {
        const message = { name: 'Ada', mes: 'Canonical', extra: { file: { name: '<b>原文.txt</b>', size: 1024 } } };
        const before = JSON.stringify(message), { script, window, rows, request } = await swipeRuntime([message], {}, { browserMedia: installMedia });
        try {
            let row;
            if (mode === 'initial') { rows[0].setAttribute('ch_name', 'Ada'); await script.renderInitialChat([{ index: 0, isUser: false }]); row = rows[0]; }
            else if (mode === 'append') row = script.addOneMessage(message, { scroll: false })[0];
            else if (mode === 'swipe') { await script.printMessages(); row = script.addOneMessage({ name: 'Ada', mes: 'Replacement', extra: { files: [{ name: '<b>原文.txt</b>', size: 1024 }] } }, { type: 'swipe', forceId: 0, scroll: false })[0]; }
            else { await script.printMessages(); row = window.document.querySelector('#chat > .mes'); }
            expect(row.querySelector('.mes_file_name').textContent).toBe('<b>原文.txt</b>');
            expect(row.querySelector('.mes_file_name b')).toBeNull(); expect(row.querySelector('.mes_file_size').textContent).toBe('1.0 KiB');
            expect(row.querySelector('.mes_media_wrapper').children).toHaveLength(0);
            expect(JSON.stringify(script.chat[0])).toBe(before); expect(request).not.toHaveBeenCalled();
            if (mode === 'swipe') {
                script.addOneMessage({ name: 'Ada', mes: 'No attachments' }, { type: 'swipe', forceId: 0, scroll: false });
                expect(row.querySelector('.mes_file_wrapper').children).toHaveLength(0);
            }
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('binds gallery persistence only to canonical rows and supplies source event arguments without thawing snapshots', async () => {
        let adapter;
        const candidate = { name: 'Ada', mes: 'Canonical', extra: { media: [{ type: 'image', url: 'https://media.invalid/one.png' }], media_display: 'gallery', media_index: 0 } };
        const navigateMedia = jest.fn(async () => '0'), setMediaDisplay = jest.fn(async (_messageId, display) => display);
        const f = await swipeRuntime([candidate], {}, { navigateMedia, setMediaDisplay, events: { IMAGE_SWIPED: 'image_swiped' }, browserMedia: (_window, host) => ({ dispose() {}, appendMediaToMessage(message, target, behavior, navigation) { adapter = navigation; } }) });
        try {
            await f.script.printMessages();
            const row = f.window.document.querySelector('#chat > .mes'), hook = jest.fn(({ message, element, direction }) => {
                expect(element).toBeInstanceOf(f.window.jQuery); expect(element[0]).toBe(row); expect(direction).toBe('left'); message.extra.callback = '原文';
            });
            f.eventSource.on('image_swiped', hook);
            const message = JSON.parse(JSON.stringify(f.script.chat[0]));
            expect(adapter).toBeDefined(); await adapter.emit(message, row, 'left'); await adapter.save(message, row, 'left');
            expect(navigateMedia).toHaveBeenCalledWith(0, expect.objectContaining({ extra: expect.objectContaining({ callback: '原文' }) }), 'left');
            expect(f.script.chat[0].extra).not.toHaveProperty('callback'); expect(Object.isFrozen(f.script.chat[0])).toBe(true);
            await adapter.display(row, 'list'); expect(setMediaDisplay).toHaveBeenCalledWith(0, 'list');
            expect(f.script.chat[0].extra.media_display).toBe('gallery'); expect(hook).toHaveBeenCalledTimes(1);
            f.script.addOneMessage({ ...message, mes: 'Caller-owned template' }, { scroll: false }); expect(adapter).toBeUndefined();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([
        ['a listener failure was reported', false],
        ['the owner retired during the listener', true],
    ])('keeps a confirmed file deletion after %s and fences later redraw', async (_boundary, retire) => {
        const message = { name: 'Ada', mes: 'Canonical', extra: { files: [{ name: 'remove-me.txt', url: '/user/files/remove-me.txt' }], opaque: { keep: true } } };
        let navigation, fixture;
        const order = [], publish = jest.fn((...args) => { order.push('publish'); }),
            removeMessageFile = jest.fn(async (_messageId, _fileIndex, onContinued) => {
                const result = { remaining: 0, deleted: true, url: '/user/files/remove-me.txt' };
                await onContinued(result);
                return result;
            }),
            emitFileAttachmentDeleted = jest.fn(async () => {
                order.push('event');
                if (retire) fixture.window.dispatchEvent(new fixture.window.Event('pagehide'));
                return false;
            });
        fixture = await swipeRuntime([message], {}, {
            liveChatEnabled: true,
            browserDataEnabled: true,
            navigateMedia: jest.fn(),
            removeMessageFile,
            emitFileAttachmentDeleted,
            isManagedBrowserActive: () => true,
            publish,
            browserMedia: () => ({ dispose() {}, appendMediaToMessage(_message, _element, _scrollBehavior, adapter) { navigation = adapter; } }),
        });
        try {
            await fixture.script.printMessages();
            publish.mockClear();
            order.length = 0;
            const candidate = { ...fixture.script.chat[0], extra: { ...fixture.script.chat[0].extra, files: [...fixture.script.chat[0].extra.files] } };
            const redraw = jest.fn(() => order.push('redraw'));
            const removal = navigation.removeFile(candidate, 0, () => true, redraw);
            if (retire) await expect(removal).rejects.toThrow('source gallery owner was replaced');
            else await expect(removal).resolves.toEqual({ remaining: 0, deleted: true, url: '/user/files/remove-me.txt' });
            expect(removeMessageFile).toHaveBeenCalledTimes(1);
            expect(emitFileAttachmentDeleted).toHaveBeenCalledTimes(1);
            expect(publish).toHaveBeenCalledWith('/script.js', 'chat', expect.arrayContaining([expect.objectContaining({ extra: expect.objectContaining({ files: [] }) })]));
            expect(candidate.extra.files).toEqual([]);
            expect(redraw).toHaveBeenCalledTimes(retire ? 0 : 1);
            expect(order).toEqual(retire ? ['publish', 'event'] : ['publish', 'event', 'redraw']);
        } finally { fixture.window.dispatchEvent(new fixture.window.Event('pagehide')); }
    });

    test('stages one media unlink before sequential file events and saves despite helper failure', async () => {
        const first = 'https://media.invalid/first.png', selected = 'https://media.invalid/selected.mp4', last = 'https://media.invalid/last.wav';
        const message = { name: 'Ada', mes: 'Canonical', extra: { media: [{ url: first }, { url: selected }, { url: last }], media_index: 1, inline_image: false, title: 'Title', append_title: 'Suffix', opaque: { keep: true } } };
        let active, fixture;
        const order = [], publish = jest.fn((file, key) => { if (file === '/script.js' && key === 'chat') order.push('stage'); });
        const fileAttachments = { deleteMediaFromServer: jest.fn(async (url, silent) => {
            order.push(`file:${url}`);
            expect(silent).toBe(true);
            expect(active?.()).toBe(true);
            await fixture.eventSource.emit('media_deleted', url);
            return false;
        }) };
        const unlinkMessageMedia = jest.fn(async (messageId, mediaIndex, all, onReceipt) => {
            order.push('save');
            expect([messageId, mediaIndex, all]).toEqual([0, 1, false]);
            const receipt = { remaining: 2 };
            await onReceipt(receipt);
            return receipt;
        });
        fixture = await sourceMediaRuntime(message, {
            fileAttachments, unlinkMessageMedia, publish, events: { MEDIA_ATTACHMENT_DELETED: 'media_deleted' },
            withMediaDeletion: async (_url, isCurrent, remove) => {
                expect(isCurrent()).toBe(true);
                active = isCurrent;
                try { return await remove(); }
                finally { active = undefined; }
            },
        });
        try {
            fixture.eventSource.on('media_deleted', url => {
                order.push(`event:${url}`);
                const staged = fixture.script.chat[0];
                expect(Object.isFrozen(staged.extra.media)).toBe(true);
                expect(staged.extra.media.map(item => item.url)).toEqual([first, last]);
                expect(staged.extra.media[0]).not.toHaveProperty('type');
                expect(staged.extra.media_index).toBe(0);
            });
            publish.mockClear(); order.length = 0;
            const isCurrent = () => fixture.row.parentElement === fixture.window.document.getElementById('chat')
                && fixture.window.document.querySelector('#chat > .mes[mesid="0"]') === fixture.row;
            const onContinued = jest.fn(async (candidate, receipt) => {
                order.push('continued');
                expect(candidate).toBe(fixture.script.chat[0]);
                expect(receipt).toEqual({ remaining: 2 });
            });
            const receipt = await fixture.navigation.unlinkMedia(1, false, true, isCurrent, onContinued);
            expect(receipt).toEqual({ remaining: 2});
            expect(fileAttachments.deleteMediaFromServer.mock.calls.map(([url]) => url)).toEqual([selected]);
            expect(unlinkMessageMedia).toHaveBeenCalledWith(0, 1, false, expect.any(Function));
            expect(order).toEqual(['stage', `file:${selected}`, `event:${selected}`, 'save', 'continued']);
            expect(fixture.script.chat[0].extra).toMatchObject({ inline_image: false, title: 'Title', append_title: 'Suffix', opaque: { keep: true } });
        } finally { fixture.window.dispatchEvent(new fixture.window.Event('pagehide')); }
    });

    test('deletes all media URLs selected-first and clears only source media metadata', async () => {
        const first = 'https://media.invalid/first.png', selected = 'https://media.invalid/selected.mp4', last = 'https://media.invalid/last.wav';
        const message = { name: 'Ada', mes: 'Canonical', extra: { media: [{ url: first }, { url: selected }, { url: last }], media_index: 1, inline_image: false, title: 'Title', append_title: 'Suffix', opaque: { keep: true } } };
        let active, fixture;
        const order = [], publish = jest.fn((file, key) => { if (file === '/script.js' && key === 'chat') order.push('stage'); });
        const fileAttachments = { deleteMediaFromServer: jest.fn(async (url, silent) => {
            order.push(`file:${url}`);
            expect(silent).toBe(true);
            expect(active?.()).toBe(true);
            await fixture.eventSource.emit('media_deleted', url);
            return false;
        }) };
        const unlinkMessageMedia = jest.fn(async (_messageId, _mediaIndex, _all, onReceipt) => {
            order.push('save');
            const receipt = { remaining: 0 };
            await onReceipt(receipt);
            return receipt;
        });
        fixture = await sourceMediaRuntime(message, {
            fileAttachments, unlinkMessageMedia, publish, events: { MEDIA_ATTACHMENT_DELETED: 'media_deleted' },
            withMediaDeletion: async (_url, isCurrent, remove) => {
                active = isCurrent;
                try { return await remove(); }
                finally { active = undefined; }
            },
        });
        try {
            fixture.eventSource.on('media_deleted', url => {
                order.push(`event:${url}`);
                const staged = fixture.script.chat[0];
                expect(staged.extra).not.toHaveProperty('media');
                expect(staged.extra).not.toHaveProperty('inline_image');
                expect(staged.extra).not.toHaveProperty('title');
                expect(staged.extra).not.toHaveProperty('append_title');
                expect(staged.extra.media_index).toBe(0);
                expect(staged.extra.opaque).toBe(message.extra.opaque);
            });
            publish.mockClear(); order.length = 0;
            const isCurrent = () => fixture.row.parentElement === fixture.window.document.getElementById('chat')
                && fixture.window.document.querySelector('#chat > .mes[mesid="0"]') === fixture.row;
            const onContinued = jest.fn(async (candidate, receipt) => {
                order.push('continued');
                expect(candidate.extra).not.toHaveProperty('media');
                expect(receipt).toEqual({ remaining: 0 });
            });
            await expect(fixture.navigation.unlinkMedia(1, true, true, isCurrent, onContinued)).resolves.toEqual({ remaining: 0 });
            expect(fileAttachments.deleteMediaFromServer.mock.calls.map(([url]) => url)).toEqual([selected, first, last]);
            expect(order).toEqual(['stage', `file:${selected}`, `event:${selected}`, `file:${first}`, `event:${first}`, `file:${last}`, `event:${last}`, 'save', 'continued']);
        } finally { fixture.window.dispatchEvent(new fixture.window.Event('pagehide')); }
    });

    test('normalizes legacy source media without deleting legacy files', async () => {
        const first = 'https://media.invalid/first.png', selected = 'https://media.invalid/selected.png';
        const opaque = { keep: true }, legacyFile = { name: 'keep.txt', url: '/user/files/keep.txt' };
        const message = { name: 'Ada', mes: 'Canonical', extra: { image_swipes: [first, selected], media_index: 1, file: legacyFile, opaque } };
        const unlinkMessageMedia = jest.fn(async (_messageId, _mediaIndex, _all, onReceipt) => {
            const receipt = { remaining: 1 };
            await onReceipt(receipt);
            return receipt;
        });
        const fileAttachments = { deleteMediaFromServer: jest.fn() };
        const fixture = await sourceMediaRuntime(message, { unlinkMessageMedia, fileAttachments });
        try {
            const isCurrent = () => fixture.row.parentElement === fixture.window.document.getElementById('chat')
                && fixture.window.document.querySelector('#chat > .mes[mesid="0"]') === fixture.row;
            const continued = jest.fn();
            await expect(fixture.navigation.unlinkMedia(1, false, false, isCurrent, continued)).resolves.toEqual({ remaining: 1 });
            expect(continued).toHaveBeenCalledWith(expect.objectContaining({ extra: expect.objectContaining({
                media: [{ type: 'image', url: first }], media_display: 'gallery', files: [legacyFile], opaque,
            }) }), { remaining: 1 });
            expect(fileAttachments.deleteMediaFromServer).not.toHaveBeenCalled();
            expect(message.extra).toHaveProperty('image_swipes', [first, selected]);
            expect(message.extra).toHaveProperty('file', legacyFile);
            expect(fixture.script.chat[0]).toBe(continued.mock.calls[0][0]);
        } finally { fixture.window.dispatchEvent(new fixture.window.Event('pagehide')); }
    });

    test.each([false, true])('uses source clamp semantics when removing the sole selected media item with all=%s', async all => {
        const message = { name: 'Ada', mes: 'Canonical', extra: { media: [{ type: 'image', url: 'https://media.invalid/only.png' }], media_index: 0, title: 'Keep', opaque: { keep: true } } };
        const unlinkMessageMedia = jest.fn(async (_messageId, _mediaIndex, _all, onReceipt) => {
            const receipt = { remaining: 0 };
            await onReceipt(receipt);
            return receipt;
        });
        const fileAttachments = { deleteMediaFromServer: jest.fn() };
        const fixture = await sourceMediaRuntime(message, { unlinkMessageMedia, fileAttachments });
        try {
            const isCurrent = () => fixture.row.parentElement === fixture.window.document.getElementById('chat')
                && fixture.window.document.querySelector('#chat > .mes[mesid="0"]') === fixture.row;
            const continued = jest.fn();
            await expect(fixture.navigation.unlinkMedia(0, all, false, isCurrent, continued)).resolves.toEqual({ remaining: 0 });
            const candidate = continued.mock.calls[0][0];
            expect(candidate.extra.media_index).toBe(-1);
            if (all) {
                expect(candidate.extra).not.toHaveProperty('media');
                expect(candidate.extra).not.toHaveProperty('title');
            } else {
                expect(candidate.extra.media).toEqual([]);
                expect(candidate.extra.title).toBe('Keep');
            }
            expect(candidate.extra.opaque).toBe(message.extra.opaque);
            expect(fileAttachments.deleteMediaFromServer).not.toHaveBeenCalled();
        } finally { fixture.window.dispatchEvent(new fixture.window.Event('pagehide')); }
    });

    test.each(['row replacement', 'owner retirement'])('suppresses pending media file events and metadata saves after %s', async boundary => {
        const url = 'https://media.invalid/selected.png';
        const message = { name: 'Ada', mes: 'Canonical', extra: { media: [{ url }] } };
        let active, release, fixture, managed = true;
        const pending = new Promise(resolve => { release = resolve; });
        const unlinkMessageMedia = jest.fn();
        const events = [];
        const fileAttachments = { deleteMediaFromServer: jest.fn(async (_url, _silent) => {
            await pending;
            if (active?.()) {
                events.push('event');
                await fixture.eventSource.emit('media_deleted', url);
            }
            return false;
        }) };
        fixture = await sourceMediaRuntime(message, {
            isManagedBrowserActive: () => managed,
            fileAttachments, unlinkMessageMedia, events: { MEDIA_ATTACHMENT_DELETED: 'media_deleted' },
            withMediaDeletion: async (_url, isCurrent, remove) => {
                active = isCurrent;
                try { return await remove(); }
                finally { active = undefined; }
            },
        });
        try {
            fixture.eventSource.on('media_deleted', () => events.push('listener'));
            const isCurrent = () => fixture.row.parentElement === fixture.window.document.getElementById('chat')
                && fixture.window.document.querySelector('#chat > .mes[mesid="0"]') === fixture.row;
            const continued = jest.fn();
            const removal = fixture.navigation.unlinkMedia(0, false, true, isCurrent, continued);
            if (boundary === 'row replacement') fixture.row.remove();
            else managed = false;
            release();
            await expect(removal).rejects.toThrow();
            expect(events).toEqual([]);
            expect(fileAttachments.deleteMediaFromServer).toHaveBeenCalledTimes(1);
            expect(unlinkMessageMedia).not.toHaveBeenCalled();
            expect(continued).not.toHaveBeenCalled();
        } finally { fixture.window.dispatchEvent(new fixture.window.Event('pagehide')); }
    });
    test.each(['pagehide', 'freeze', 'redraw', 'remove', 'chat', 'index'])('rejects retained gallery publication after %s during a source callback', async boundary => {
        let adapter, resume;
        const navigateMedia = jest.fn(), setMediaDisplay = jest.fn();
        const f = await swipeRuntime([{ name: 'Ada', mes: 'Canonical', extra: { media: [{ type: 'image', url: 'https://media.invalid/one.png' }], media_display: 'gallery' } }], {}, {
            navigateMedia, setMediaDisplay, events: { IMAGE_SWIPED: 'image_swiped' }, browserMedia: () => ({ dispose() {}, appendMediaToMessage(_message, _target, _behavior, navigation) { adapter = navigation; } }),
        });
        try {
            await f.script.printMessages(); const navigation = adapter, row = f.window.document.querySelector('#chat > .mes');
            f.eventSource.on('image_swiped', () => new Promise(resolve => { resume = resolve; }));
            const candidate = JSON.parse(JSON.stringify(f.script.chat[0])), pending = navigation.emit(candidate, row, 'right');
            if (boundary === 'pagehide' || boundary === 'freeze') f.window.dispatchEvent(new f.window.Event(boundary));
            else if (boundary === 'redraw') await f.script.printMessages();
            else if (boundary === 'remove') row.remove();
            else if (boundary === 'index') row.setAttribute('mesid', '1');
            else { const chat = f.window.document.createElement('div'); chat.id = 'chat'; f.window.document.getElementById('chat').replaceWith(chat); }
            resume(); await expect(pending).rejects.toThrow('gallery owner was replaced');
            await expect(navigation.save(candidate, row, 'right')).rejects.toThrow('gallery owner was replaced'); expect(navigateMedia).not.toHaveBeenCalled();
            await expect(navigation.display(row, 'list')).rejects.toThrow('gallery owner was replaced'); expect(setMediaDisplay).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('coalesces pending account images and discards queued reads when the source chat is cleared', async () => {
        const { script, window, request } = await swipeRuntime([], {}, { browserMedia: installMedia, getMediaDisplaySetting: () => 'list' });
        let complete;
        request.mockImplementation((_operation, { url }) => new Promise(resolve => { complete = () => resolve({ url, dataUrl: 'data:image/png;base64,AAAA' }); }));
        try {
            const row = script.addOneMessage({ name: 'Ada', mes: 'Media', extra: { media_display: 'list', media: [
                { type: 'image', url: '/user/images/first.png' }, { type: 'image', url: '/user/images/first.png' }, { type: 'image', url: '/user/images/second.png' },
            ] } }, { scroll: false, showSwipes: false })[0];
            script.addOneMessage({ name: 'Ada', mes: 'Same image on another row', extra: { media: [{ type: 'image', url: '/user/images/first.png' }] } }, { scroll: false, showSwipes: false });
            for (let index = 0; index < 12; index++) await Promise.resolve();
            expect(request).toHaveBeenCalledTimes(1); expect(request).toHaveBeenCalledWith('media.read', { url: '/user/images/first.png' });
            await script.clearChat(); complete();
            for (let index = 0; index < 24; index++) await Promise.resolve();
            expect(request).toHaveBeenCalledTimes(1); expect(window.document.getElementById('chat').children).toHaveLength(0);
            expect(row.querySelectorAll('.mes_img')).toHaveLength(0);
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('reads file text only on demand and fences a queued native read after redraw', async () => {
        let readFile, finish;
        const browserMedia = (window, host) => { readFile = host.readFile; return installMedia(window, host); };
        const { script, window, request } = await swipeRuntime([], {}, { browserMedia });
        try {
            request.mockImplementation(async (operation, { url }) => {
                expect(operation).toBe('files.readText');
                if (url.endsWith('pending.txt')) return new Promise(resolve => { finish = () => resolve({ url, text: 'late', byteLength: 4 }); });
                return { url, text: '<b>原文</b>\u0000', byteLength: 14 };
            });
            expect(await readFile('/user/files/read.txt')).toBe('<b>原文</b>\u0000');
            const pending = readFile('/user/files/pending.txt');
            for (let index = 0; index < 8; index++) await Promise.resolve();
            const queued = readFile('/user/files/queued.txt');
            await script.clearChat(); finish();
            await expect(pending).rejects.toThrow('replaced'); await expect(queued).rejects.toThrow('replaced');
            expect(request).toHaveBeenCalledTimes(2);
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('bounds browser-owned file reads and decodes streamed UTF-8 without account credentials or redirects', async () => {
        let readFile;
        const browserMedia = (window, host) => { readFile = host.readFile; return installMedia(window, host); };
        const { window, request } = await swipeRuntime([], {}, { browserMedia });
        window.TextDecoder = TextDecoder;
        const responses = [new Response(new ReadableStream({ start(controller) {
            const bytes = new TextEncoder().encode('\ufeff原文\u0000<b>literal</b>');
            controller.enqueue(bytes.subarray(0, 4)); controller.enqueue(bytes.subarray(4)); controller.close();
        } })), new Response(new Uint8Array(8 * 1024 * 1024)), new Response(new Uint8Array(8 * 1024 * 1024 + 1)), new Response('private', { status: 403 })];
        window.fetch = jest.fn(async () => responses.shift());
        try {
            expect(await readFile('blob:https://extension.invalid/text')).toBe('原文\u0000<b>literal</b>');
            expect((await readFile('data:text/plain;base64,AA==')).length).toBe(8 * 1024 * 1024);
            await expect(readFile('https://approved.invalid/large')).rejects.toThrow('8 MiB');
            await expect(readFile('https://approved.invalid/denied')).rejects.toThrow('HTTP 403');
            await expect(readFile('file:///settings.json')).rejects.toThrow('no approved');
            expect(window.fetch).toHaveBeenNthCalledWith(1, 'blob:https://extension.invalid/text', { method: 'GET', cache: 'force-cache', credentials: 'omit', redirect: 'error' });
            expect(window.fetch).toHaveBeenCalledTimes(4); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('keeps the source file module callable across redraw and reports failed downloads without fake text', async () => {
        const fileAttachments = {}, error = jest.fn();
        const { script, window, request } = await swipeRuntime([], {}, { browserDataEnabled: true, fileAttachments });
        const previousToastr = window.toastr; window.toastr = { error };
        const log = jest.spyOn(window.console, 'error').mockImplementation(() => {});
        const getFileAttachment = fileAttachments.getFileAttachment;
        request.mockImplementation(async (_operation, { url }) => {
            if (url.endsWith('missing.txt')) throw Error('File not found');
            return { url, text: url.endsWith('empty.txt') ? '' : '<b>原文</b>\u0000', byteLength: 14 };
        });
        try {
            expect(await getFileAttachment('/user/files/read.txt')).toBe('<b>原文</b>\u0000');
            expect(await getFileAttachment('/user/files/empty.txt')).toBe('');
            for (const path of ['/users/files/read.txt', 'users/files/read.txt']) {
                expect(await getFileAttachment(path)).toBe('<b>原文</b>\u0000');
                expect(request).toHaveBeenLastCalledWith('files.readText', { url: path.replace('users/files/', 'user/files/') });
            }
            await script.printMessages();
            expect(fileAttachments.getFileAttachment).toBe(getFileAttachment);
            expect(await getFileAttachment('/user/files/read.txt')).toBe('<b>原文</b>\u0000');
            expect(await getFileAttachment('/user/files/missing.txt')).toBeUndefined();
            expect(error).toHaveBeenCalledWith(expect.objectContaining({ message: 'File not found' }), 'Could not download file');
            expect(await getFileAttachment('file:///settings.json')).toBeUndefined();
            expect(error).toHaveBeenCalledTimes(2); expect(request).toHaveBeenCalledTimes(6);
            expect(script.chat).toEqual([]);
        } finally { window.toastr = previousToastr; log.mockRestore(); window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each(['redraw', 'dispose'])('discards a source file module read after %s without a late toast or queued dispatch', async mode => {
        const fileAttachments = {}, error = jest.fn(); let finish;
        const { script, window, request } = await swipeRuntime([], {}, { browserDataEnabled: true, fileAttachments });
        const previousToastr = window.toastr; window.toastr = { error };
        const log = jest.spyOn(window.console, 'error').mockImplementation(() => {});
        request.mockImplementation((_operation, { url }) => new Promise(resolve => { finish = () => resolve({ url, text: 'late', byteLength: 4 }); }));
        try {
            const pending = fileAttachments.getFileAttachment('/user/files/pending.txt');
            for (let index = 0; index < 8; index++) await Promise.resolve();
            const queued = fileAttachments.getFileAttachment('/user/files/queued.txt');
            if (mode === 'redraw') await script.printMessages(); else window.dispatchEvent(new window.Event('pagehide'));
            finish();
            expect(await pending).toBeUndefined(); expect(await queued).toBeUndefined();
            expect(error).not.toHaveBeenCalled(); expect(log).not.toHaveBeenCalled(); expect(request).toHaveBeenCalledTimes(1);
        } finally { window.toastr = previousToastr; log.mockRestore(); if (mode === 'redraw') window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('does not bind the source file module without browser data approval', async () => {
        const blocked = jest.fn(() => { throw Error('Data approval required'); }), fileAttachments = { getFileAttachment: blocked };
        const { window, request } = await swipeRuntime([], {}, { browserDataEnabled: false, fileAttachments });
        try {
            expect(() => fileAttachments.getFileAttachment('/user/files/private.txt')).toThrow('Data approval required');
            expect(fileAttachments.getFileAttachment).toBe(blocked); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('inspects only the current source input and rejects retired realms before touching the document', async () => {
        const fileAttachments = {}, { window, request, script } = await swipeRuntime([], {}, { browserDataEnabled: true, fileAttachments });
        let lookup;
        try {
            const hasPending = fileAttachments.hasPendingFileAttachment;
            expect(hasPending()).toBe(false);
            const wrong = window.document.createElement('div'); wrong.id = 'file_form_input';
            Object.defineProperty(wrong, 'files', { get() { throw Error('Do not inspect a non-input attachment'); } });
            window.document.body.append(wrong); expect(hasPending()).toBe(false); expect(request).not.toHaveBeenCalled();
            wrong.remove(); await script.printMessages(); request.mockClear(); expect(hasPending()).toBe(false);
            expect(request).not.toHaveBeenCalled();
            window.dispatchEvent(new window.Event('pagehide'));
            lookup = jest.spyOn(window.document, 'getElementById').mockImplementation(() => { throw Error('Retired document'); });
            expect(() => hasPending()).toThrow('owning browser document is not active');
            expect(lookup).not.toHaveBeenCalled();
        } finally { lookup?.mockRestore(); window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('assembles source attachment text in file order with truthy inline precedence and UTF-16 prefix length', async () => {
        const fileAttachments = {}, { window, request, script } = await swipeRuntime([], {}, { browserDataEnabled: true, fileAttachments });
        const message = { extra: { fileLength: 999, opaque: { retained: true }, files: [
            { text: '<b>原文😀</b>', url: '/user/files/unused.txt' }, { text: '', url: '/user/files/empty.txt' },
            { url: '/user/files/read.txt' }, { text: 'last' }, { url: '/user/files/read.txt' },
        ] } };
        const merged = '<b>原文😀</b>\n\nremote\n\nlast\n\nremote\n\n';
        request.mockImplementation(async (_operation, { url }) => ({ url, text: url.endsWith('empty.txt') ? '' : 'remote', byteLength: 6 }));
        try {
            expect(await fileAttachments.appendFileContent(message, 'Body {{user}}')).toBe(merged + 'Body {{user}}');
            expect(message.extra.fileLength).toBe(merged.length); expect(message.extra.opaque).toEqual({ retained: true });
            expect(request.mock.calls.map(([, args]) => args.url)).toEqual(['/user/files/empty.txt', '/user/files/read.txt', '/user/files/read.txt']);
            expect(script.chat).toEqual([]);
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each([0, 8, '3', null, false, -1, undefined])('retains source stale fileLength cleanup for %p without files or I/O', async fileLength => {
        const fileAttachments = {}, { window, request } = await swipeRuntime([], {}, { browserDataEnabled: true, fileAttachments });
        try {
            const message = { extra: { fileLength, files: [] } };
            expect(await fileAttachments.appendFileContent(message, 'Body')).toBe('Body');
            if (fileLength >= 0) expect(Object.hasOwn(message.extra, 'fileLength')).toBe(false);
            else expect(message.extra.fileLength).toBe(fileLength);
            for (const input of [null, undefined, {}, { extra: null }, { extra: 'opaque' }]) expect(await fileAttachments.appendFileContent(input, 'Body')).toBe('Body');
            expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('retains the source blank prefix for failed and empty attachments and refuses frozen metadata', async () => {
        const fileAttachments = {}, { window, request } = await swipeRuntime([], {}, { browserDataEnabled: true, fileAttachments });
        const error = jest.fn(), previousToastr = window.toastr; window.toastr = { error };
        const log = jest.spyOn(window.console, 'error').mockImplementation(() => {});
        request.mockImplementation(async (_operation, { url }) => { if (url.endsWith('missing.txt')) throw Error('Missing'); return { url, text: '', byteLength: 0 }; });
        try {
            const message = { extra: { files: [{ url: '/user/files/missing.txt' }, { url: '/user/files/empty.txt' }] } };
            expect(await fileAttachments.appendFileContent(message, 'Body')).toBe('\n\nBody'); expect(message.extra.fileLength).toBe(2);
            expect(error).toHaveBeenCalledTimes(1);
            const frozen = { extra: Object.freeze({ files: [{ text: 'inline' }] }) };
            await expect(fileAttachments.appendFileContent(frozen, 'Body')).rejects.toThrow();
            expect(Object.hasOwn(frozen.extra, 'fileLength')).toBe(false); expect(request).toHaveBeenCalledTimes(2);
        } finally { window.toastr = previousToastr; log.mockRestore(); window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each(['redraw', 'dispose'])('rejects retired %s file assembly without a late prefix write or next-file read', async mode => {
        let finish;
        const fileAttachments = {}, { window, request, script } = await swipeRuntime([], {}, { browserDataEnabled: true, fileAttachments });
        request.mockImplementation((_operation, { url }) => new Promise(resolve => { finish = () => resolve({ url, text: 'late', byteLength: 4 }); }));
        try {
            const message = { extra: { fileLength: 19, files: [{ url: '/user/files/pending.txt' }, { url: '/user/files/never.txt' }] } };
            const pending = fileAttachments.appendFileContent(message, 'Body');
            for (let index = 0; index < 8; index++) await Promise.resolve();
            if (mode === 'redraw') await script.printMessages(); else window.dispatchEvent(new window.Event('pagehide'));
            finish(); await expect(pending).rejects.toThrow('replaced');
            expect(Object.hasOwn(message.extra, 'fileLength')).toBe(false); expect(request).toHaveBeenCalledTimes(1);
            if (mode === 'redraw') expect(await fileAttachments.appendFileContent({ extra: { files: [{ text: 'fresh' }] } }, 'Body')).toBe('fresh\n\nBody');
        } finally { if (mode === 'redraw') window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('renders detached source group blocks with literal names, alias membership, favorite truthiness and inline tag identity', async () => {
        const enums = { tags: [{ id: 'visible', name: '<b>{{char}}</b>', color: 'red', color2: '#fff', title: 'Literal <title>', class: 'source-custom' }, { id: 'hidden', name: 'Not displayed', is_hidden_on_character_card: true }, { id: 'icon', name: 'Icon', icon: 'fa-star', title: 'Icon title' }], tagMap: { team: ['visible', 'hidden', 'missing', 'visible', 'icon'] } };
        const f = await swipeRuntime([], {}, { browserDataEnabled: true }, undefined, undefined, enums);
        try {
            const group = { id: 'team', name: '<img onerror=bad()>', members: ['Ada', 'missing.png', 'ada.png', 'Ada'], fav: 'false' };
            const block = f.script.getGroupBlock(group);
            expect(block[0].parentElement).toBeNull(); expect(block.attr('data-grid')).toBe('team'); expect(block.data('id')).toBe('team');
            expect(block.find('.ch_name').text()).toBe(group.name); expect(block.find('.ch_name').attr('title')).toBe(`[Group] ${group.name}`);
            expect(block.find('.ch_name img')).toHaveLength(0); expect(block.find('.group_select_counter').text()).toBe('3 characters');
            expect(block.find('.group_select_block_list').text()).toBe('Ada, Ada, Ada'); expect(block.hasClass('is_fav')).toBe(true);
            expect(block.find('.ch_fav').val()).toBe('false'); expect(block.find('.group_fav_icon')[0].style.display).toBe('none');
            expect(block.find('.avatar img')).toHaveLength(1);
            expect(block.find('.tag').toArray().map(node => node.id)).toEqual(['visible', 'icon']);
            expect(block.find('#visible .tag_name').text()).toBe('<b>{{char}}</b>'); expect(block.find('#visible b')).toHaveLength(0);
            expect(block.find('#visible').attr('title')).toBe('Literal <title>'); expect(block.find('#visible').hasClass('source-custom')).toBe(true);
            expect(block.find('#icon .tag_name').hasClass('fa-star')).toBe(true); expect(block.find('#icon .tag_name').attr('title')).toBe('Icon Icon title');
            expect(block.find('.tag_remove').toArray().every(node => node.style.display === 'none')).toBe(true);
            block.find('.ch_name').text('Consumer mutation');
            expect(f.script.getGroupBlock({ ...group, members: ['Ada'], fav: false }).find('.group_select_counter').text()).toBe('1 character');
            expect(f.script.getGroupBlock(group).find('.ch_name').text()).toBe(group.name);
            expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['click', 'keydown'])('expands source group tags through %s, retaining mandatory tags and owner-local expansion memory', async eventType => {
        const tags = Array.from({ length: 52 }, (_, index) => ({ id: `tag-${index}`, name: `Tag ${String(index).padStart(2, '0')}`, ...(index === 50 ? { folder_type: 'CLOSED' } : index === 51 ? { filter_state: 'SELECTED' } : {}) }));
        const f = await swipeRuntime([], {}, { browserDataEnabled: true }, undefined, undefined, { tags, tagMap: { team: tags.map(tag => tag.id) } });
        try {
            const group = { id: 'team', name: 'Team', members: [] }, block = f.script.getGroupBlock(group);
            expect(block.find('.tag')).toHaveLength(51); expect(block.find('#tag-50')).toHaveLength(1); expect(block.find('#tag-51')).toHaveLength(1);
            const expander = block.find('.placeholder-expander'); expect(expander.attr('title')).toBe('2 tags not displayed.\n\nClick to expand remaining tags.');
            expander.trigger(f.window.jQuery.Event(eventType, { key: 'Enter' }));
            expect(block.find('.tag')).toHaveLength(52); expect(block.find('.placeholder-expander')).toHaveLength(0);
            expect(f.script.getGroupBlock(group).find('.tag')).toHaveLength(52);
            expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('refuses source group block expansion and retained rendering after owner retirement', async () => {
        let active = true;
        const tags = Array.from({ length: 51 }, (_, index) => ({ id: `tag-${index}`, name: `Tag ${index}` }));
        const f = await swipeRuntime([], {}, { browserDataEnabled: true, isManagedBrowserActive: () => active }, undefined, undefined, { tags, tagMap: { team: tags.map(tag => tag.id) } });
        try {
            const group = { id: 'team', name: 'Team', members: [] }, block = f.script.getGroupBlock(group), before = block.html();
            active = false;
            expect(() => block.find('.placeholder-expander').trigger('click')).toThrow('not active'); expect(block.html()).toBe(before);
            const inspected = jest.fn(); expect(() => f.script.getGroupBlock({ get members() { inspected(); return []; } })).toThrow('not active');
            expect(inspected).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('rejects retirement during group label coercion instead of returning a detached authorized block', async () => {
        let active = true;
        const f = await swipeRuntime([], {}, { browserDataEnabled: true, isManagedBrowserActive: () => active });
        try {
            const name = { toString() { active = false; return 'Retired'; } };
            expect(() => f.script.getGroupBlock({ id: 'team', name, members: ['ada.png'] })).toThrow('not active');
            expect(f.window.document.querySelectorAll('body > .group_select')).toHaveLength(0); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('renders source avatar list identities, literal labels, favorites and append/custom-template options', async () => {
        const { script, window, request } = await swipeRuntime([], {}, { browserDataEnabled: true });
        try {
            const block = window.jQuery(window.document.createElement('section')).appendTo(window.document.body);
            const character = { name: '<b>Literal</b>', avatar: 'ada.png', fav: true };
            const persona = { name: 'Owner', avatar: 'reader.png', fav: false };
            expect(script.buildAvatarList(block, [script.characterToEntity(character, 0), { type: 'persona', id: 'reader.png', item: persona }], { interactable: true })).toBeUndefined();
            const rows = [...block.children()];
            expect(rows.map(row => [row.dataset.type, row.dataset.chid, row.dataset.pid])).toEqual([['character', '0', undefined], ['persona', undefined, 'reader.png']]);
            expect(rows[0].classList.contains('is_fav')).toBe(true); expect(rows[0].classList.contains('character_select')).toBe(true);
            expect(rows[1].classList.contains('interactable')).toBe(true); expect(rows[1].classList.contains('character_select')).toBe(false);
            expect(rows[0].querySelector('img').getAttribute('alt')).toBe('<b>Literal</b>'); expect(rows[0].querySelector('b')).toBeNull();
            expect(rows[1].title).toBe('[Persona] Owner\nFile: reader.png');
            expect(rows[1].querySelector('img').src).toBe('https://avatars.invalid/persona/reader.png');
            const template = window.document.createElement('div'); template.id = 'custom-avatar'; template.innerHTML = '<div class="avatar custom"><img><input class="ch_fav" value="retained"></div>'; window.document.body.append(template);
            script.buildAvatarList(block, [script.characterToEntity(character, 'literal-id')], { templateId: 'custom-avatar', empty: false, highlightFavs: false });
            expect(block.children()).toHaveLength(3); expect(block.children().last().hasClass('custom')).toBe(true);
            expect(block.children().last().hasClass('is_fav')).toBe(false); expect(block.children().last().find('.ch_fav').val()).toBe('retained');
            script.buildAvatarList(block, [script.characterToEntity(character, 'favorite')], { templateId: 'custom-avatar' });
            expect(block.children().hasClass('is_fav')).toBe(true); expect(block.find('.ch_fav').val()).toBe('true');
            expect(window.jQuery(template).find('.ch_fav').val()).toBe('retained');
            script.buildAvatarList(block, []); expect(block.children()).toHaveLength(0); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each([
        ['name', 'asc', null, ['a', 'team', 'z']],
        ['name', 'desc', null, ['z', 'team', 'a']],
        ['create_date', 'asc', null, ['a', 'team', 'z']],
        ['create_date', 'desc', null, ['z', 'team', 'a']],
        ['rank', 'asc', null, ['team', 'z', 'a']],
        ['rank', 'desc', null, ['a', 'z', 'team']],
        ['flag', 'asc', 'boolean', ['a', 'z', 'team']],
        ['rank', 'random', null, ['z', 'a', 'team']],
    ])('renders source favorite shortcuts sorted by %s/%s/%s without changing catalogs', async (field, order, rule, expected) => {
        const characters = [{ name: 'Zed', avatar: 'z.png', fav: 'false', rank: 2, flag: false, create_date: '2026-03-01T00:00:00Z' }, { name: 'Ada', avatar: 'a.png', fav: 'true', rank: 3, flag: 'yes', create_date: '2026-01-01T00:00:00Z' }, { name: 'Ignored', avatar: 'ignored.png', fav: false }];
        const groups = [{ id: 'team', name: 'Team', fav: true, rank: 1, flag: true, members: ['a.png'], create_date: '2026-02-01T00:00:00Z' }];
        const before = JSON.stringify({ characters, groups });
        const f = await swipeRuntime([], {}, { browserDataEnabled: true, getEntitySortSettings: () => ({ field, order, rule }), getSourceGroups: () => groups }, { characters });
        const random = jest.spyOn(Math, 'random').mockReturnValue(0.999);
        try {
            await expect(f.script.favsToHotswap()).resolves.toBeUndefined();
            const nodes = [...f.window.document.querySelectorAll('#right-nav-panel .hotswap > .avatar')];
            expect(nodes.map(node => node.dataset.grid ?? f.script.characters[Number(node.dataset.chid)].avatar.replace('.png', ''))).toEqual(expected);
            expect(nodes.every(node => node.classList.contains('interactable') && !node.classList.contains('is_fav'))).toBe(true);
            expect(JSON.stringify({ characters, groups })).toBe(before); expect(f.request).not.toHaveBeenCalled();
            expect(Object.keys(f.script)).not.toContain('favsToHotswap');
        } finally { random.mockRestore(); f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('caps source favorites at 25 before loading pixels and keeps an old list when a new projection fails', async () => {
        const characters = Array.from({ length: 27 }, (_, index) => ({ name: String(index).padStart(2, '0'), avatar: `${index}.png`, fav: true }));
        const f = await swipeRuntime([], {}, { browserDataEnabled: true, getEntitySortSettings: () => ({ field: 'name', order: 'asc', rule: null }), getSourceGroups: () => [] }, { characters });
        try {
            const thumbnail = jest.fn((_type, file) => file); f.window.__extensionThumbnailUrl = thumbnail;
            await f.script.favsToHotswap();
            const container = f.window.document.querySelector('.hotswap'), first = container.firstElementChild;
            expect(container.children).toHaveLength(25); expect(thumbnail.mock.calls.map(([, file]) => file)).toEqual(characters.slice(0, 25).map(item => item.avatar));
            f.window.__extensionThumbnailUrl = () => { throw Error('Pixel denied'); };
            await expect(f.script.favsToHotswap()).rejects.toThrow('Pixel denied');
            expect(container.firstElementChild).toBe(first);
            f.window.dispatchEvent(new f.window.Event('pagehide'));
            await expect(f.script.favsToHotswap()).rejects.toThrow('not active');
            expect(container.firstElementChild).toBe(first);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('sanitizes the source empty-favorites hint and never reads pixels or dispatches navigation', async () => {
        const f = await swipeRuntime([], {}, { browserDataEnabled: true, getEntitySortSettings: () => ({ field: 'name', order: 'asc', rule: null }), getSourceGroups: () => [] });
        try {
            const nav = f.window.document.createElement('nav'); nav.id = 'right-nav-panel'; nav.innerHTML = '<div class="hotswap" no_favs="&lt;b&gt;No favorites&lt;/b&gt;&lt;script&gt;bad&lt;/script&gt;"></div>'; f.window.document.body.append(nav);
            const sanitize = jest.fn(() => '<b>No favorites</b>'); f.window.DOMPurify = { sanitize };
            f.window.__extensionThumbnailUrl = jest.fn();
            await f.script.favsToHotswap();
            expect(sanitize).toHaveBeenCalledWith('<b>No favorites</b><script>bad</script>');
            expect(nav.querySelector('b').textContent).toBe('No favorites'); expect(nav.querySelector('script')).toBeNull();
            expect(f.window.__extensionThumbnailUrl).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['character', 'group'])('hands source favorite %s clicks to owned navigation once and ignores retirement', async type => {
        const diagnostic = jest.fn(), groups = [{ id: 'team', name: 'Team', fav: true, members: ['b.png'] }];
        const f = await swipeRuntime([], {}, { browserDataEnabled: true, diagnostic, getEntitySortSettings: () => ({ field: 'name', order: 'asc', rule: null }), getSourceGroups: () => groups }, { characters: [{ name: 'Ada', avatar: 'ada.png' }, { name: 'Bee', avatar: 'b.png', fav: true }], characterId: 0, chatId: 'Selected' });
        let finish;
        try {
            await f.script.favsToHotswap(); await f.script.favsToHotswap();
            f.request.mockImplementation(() => new Promise(resolve => { finish = () => resolve({ fresh: true, requiresReview: true, selectRevision: 'next', ...(type === 'character' ? { avatar: 'b.png' } : { groupId: 'team', chatId: 'group-chat' }) }); }));
            const target = f.window.document.querySelector(`.hotswap .${type === 'group' ? 'group' : 'character'}_select img`);
            target.dispatchEvent(new f.window.Event('click', { bubbles: true })); target.dispatchEvent(new f.window.Event('click', { bubbles: true }));
            expect(f.request.mock.calls).toEqual([['chats.select', type === 'character' ? { index: 1, avatar: 'b.png' } : { groupId: 'team' }]]);
            finish(); for (let index = 0; index < 8; index++) await Promise.resolve();
            expect(diagnostic).not.toHaveBeenCalled();
            f.window.dispatchEvent(new f.window.Event('pagehide'));
            target.dispatchEvent(new f.window.Event('click', { bubbles: true })); for (let index = 0; index < 8; index++) await Promise.resolve();
            expect(f.request).toHaveBeenCalledTimes(1); expect(diagnostic).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['no-data', 'inactive', 'retired-during-sort'])('does not publish source favorite shortcuts after %s', async mode => {
        let active = true;
        const f = await swipeRuntime([], {}, { browserDataEnabled: mode !== 'no-data', isManagedBrowserActive: () => active, getEntitySortSettings: () => { if (mode === 'retired-during-sort') active = false; return { field: 'name', order: 'asc', rule: null }; }, getSourceGroups: () => [] }, { characters: [{ name: 'Ada', avatar: 'ada.png', fav: true }] });
        try {
            if (mode === 'inactive') active = false;
            const pixels = jest.fn(); f.window.__extensionThumbnailUrl = pixels;
            await expect(f.script.favsToHotswap()).rejects.toThrow('not active');
            expect(f.window.document.getElementById('right-nav-panel')).toBeNull();
            expect(pixels).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([0, 1, 2, 3, 4, 5])('renders the source first four known group members and missing marker for %s members', async count => {
        const characters = Array.from({ length: 5 }, (_, index) => ({ name: `Member ${index}`, avatar: `member-${index}.png` }));
        const { script, window } = await swipeRuntime([], {}, { browserDataEnabled: true }, { characters: [...characters, { name: 'No avatar', avatar: 'none' }], groupId: 'group' });
        try {
            const block = window.jQuery(window.document.createElement('section'));
            script.buildAvatarList(block, [script.groupToEntity({ id: 'group', name: '<Group>', members: ['missing.png', 'none', ...characters.slice(0, count).map(row => row.avatar)] })], { interactable: true });
            const avatar = block.children().first(), used = Math.min(count, 4);
            expect(avatar.attr('data-grid')).toBe('group'); expect(avatar.attr('data-chid')).toBeUndefined();
            expect(avatar.hasClass('group_select')).toBe(true); expect(avatar.attr('title')).toBe('[Group] <Group>');
            expect(avatar.hasClass(used ? `collage_${used}` : 'missing-avatar')).toBe(true);
            expect(avatar.find('img').toArray().map(image => image.src)).toEqual(characters.slice(0, used).map(row => `https://avatars.invalid/avatar/${row.avatar}`));
            const direct = script.getGroupAvatar({ name: '<Group>', members: ['missing.png', 'none', ...characters.slice(0, count).map(row => row.avatar)] });
            expect(direct).toHaveLength(1); expect(direct.hasClass(used ? `collage_${used}` : 'missing-avatar')).toBe(true);
            expect(direct.find('img').toArray().map(image => image.src)).toEqual(characters.slice(0, used).map(row => `https://avatars.invalid/avatar/${row.avatar}`));
            expect(direct.attr('data-grid')).toBeUndefined(); expect(direct.hasClass('group_select')).toBe(false);
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each(['pixels', 'unadmitted', 'unadmitted-relative', 'unadmitted-character', 'retire', 'no-data'])('preserves approved avatar list publication boundaries for %s', async mode => {
        const { script, window } = await swipeRuntime([], {}, { browserDataEnabled: mode !== 'no-data' });
        try {
            const node = window.document.createElement('section'); node.innerHTML = '<button>Retained</button>';
            const block = window.jQuery(node), before = block.children()[0];
            if (mode === 'pixels') {
                const url = 'data:image/png;base64,cGl4ZWxz';
                script.buildAvatarList(block, [script.groupToEntity({ id: 'group', name: '<Literal>', avatar_url: url })]);
                expect(block.find('img').attr('src')).toBe(url); expect(block.children().attr('title')).toBe('[Group] <Literal>');
                expect(block.find('literal')).toHaveLength(0); return;
            }
            const group = mode === 'unadmitted' || mode === 'unadmitted-relative';
            if (mode === 'unadmitted-character') window.__extensionThumbnailUrl = () => { throw Error('Pixels not admitted'); };
            const item = group ? { name: 'Group', avatar_url: mode === 'unadmitted' ? '/user/images/not-admitted.png' : 'user-not-admitted.png' }
                : { avatar: 'ada.png', name: mode === 'retire' ? { toString() { window.dispatchEvent(new window.Event('pagehide')); return 'Late'; } } : 'Denied' };
            expect(() => script.buildAvatarList(block, [{ type: group ? 'group' : 'character', id: 0, item }])).toThrow(/not admitted|not active/);
            expect(block.children()[0]).toBe(before); expect(block.children()).toHaveLength(1);
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each([undefined, null, false, 0, ''])('returns one source default group avatar for %s without publishing a list', async group => {
        const { script, window, request } = await swipeRuntime([], {}, { browserDataEnabled: true });
        try {
            const avatar = script.getGroupAvatar(group);
            expect(Object.keys(script)).not.toContain('getGroupAvatar');
            expect(avatar).toHaveLength(1); expect(avatar.attr('class')).toBe('avatar'); expect(avatar.attr('title')).toBeUndefined();
            expect(avatar.find('img').attr('src')).toBe(script.default_avatar);
            expect(window.document.querySelectorAll('body > .avatar')).toHaveLength(0); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('keeps source direct group image labels literal, clones independent collages and rejects unadmitted or retired rendering', async () => {
        const { script, window, request } = await swipeRuntime([], {}, { browserDataEnabled: true });
        try {
            const url = 'data:image/png;base64,cGl4ZWxz', name = '<img src=x onerror=alert(1)>';
            const avatar = script.getGroupAvatar({ name, avatar_url: url });
            expect(avatar).toHaveLength(1); expect(avatar.attr('title')).toBe(`[Group] ${name}`);
            expect(avatar.find('img')).toHaveLength(1); expect(avatar.find('img').attr('src')).toBe(url);
            const group = { name: 'Repeated member', members: ['ada.png', 'ada.png'] };
            const first = script.getGroupAvatar(group), second = script.getGroupAvatar(group);
            expect(first.hasClass('collage_2')).toBe(true); expect(first.find('img')).toHaveLength(2);
            first.find('img').attr('src', 'locally changed');
            expect(second.find('img').first().attr('src')).toBe('https://avatars.invalid/avatar/ada.png');
            for (const avatar_url of ['/user/images/not-admitted.png', 'user-not-admitted.png']) expect(() => script.getGroupAvatar({ avatar_url })).toThrow('not admitted');
            window.__extensionThumbnailUrl = () => { throw Error('Pixels not admitted'); };
            expect(() => script.getGroupAvatar(group)).toThrow('not admitted');
            window.dispatchEvent(new window.Event('pagehide'));
            expect(() => script.getGroupAvatar(null)).toThrow('not active'); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('preserves source character and group entity aliases without loading or authorizing account data', () => {
        const request = jest.fn(), { script } = runtime({ request });
        const character = { name: 'Local', avatar: 'not-admitted.png' }, group = { id: 'local-group', members: ['not-admitted.png'] };
        for (const id of [0, '0', undefined, null]) {
            const entity = script.characterToEntity(character, id);
            expect(entity).toEqual({ item: character, id, type: 'character' });
            expect(entity.item).toBe(character);
        }
        const entity = script.groupToEntity(group);
        expect(entity).toEqual({ item: group, id: 'local-group', type: 'group' });
        entity.item.members.push('local-only.png');
        expect(group.members).toEqual(['not-admitted.png', 'local-only.png']);
        expect(request).not.toHaveBeenCalled();
    });
    test('clones source tag entities with cycles and structured values while isolating later consumer edits', () => {
        const request = jest.fn(), { script } = runtime({ request });
        const tag = { id: 'local-tag', name: 'Local', extra: { retained: undefined, date: new Date(17), values: new Map([['key', { count: 1 }]]) } };
        tag.self = tag;
        const first = script.tagToEntity(tag), second = script.tagToEntity(tag);
        expect(first).toMatchObject({ id: 'local-tag', type: 'tag', entities: [] });
        expect(first.item).not.toBe(tag); expect(first.item.self).toBe(first.item);
        expect(Object.hasOwn(first.item.extra, 'retained')).toBe(true);
        expect(first.item.extra.date.getTime()).toBe(17);
        first.item.extra.values.get('key').count = 2; first.entities.push('local-only');
        expect(tag.extra.values.get('key').count).toBe(1);
        expect(second.item.extra.values.get('key').count).toBe(1); expect(second.entities).toEqual([]);
        expect(() => script.tagToEntity({ id: 'uncloneable', callback() {} })).toThrow();
        expect(() => script.groupToEntity(null)).toThrow(); expect(() => script.tagToEntity(null)).toThrow();
        expect(request).not.toHaveBeenCalled();
    });
    test('formats source character avatar paths literally without catalog, image reads or URL normalization', () => {
        const request = jest.fn(), { script } = runtime({ request });
        for (const [value, expected] of [[undefined, 'characters/undefined'], [null, 'characters/null'], ['', 'characters/'], ['none', 'characters/none'], ['A B/原文.png?x#y', 'characters/A B/原文.png?x#y'], ['/user/files/a.png', 'characters//user/files/a.png']]) expect(script.formatCharacterAvatar(value)).toBe(expected);
        expect(() => script.getCharacterAvatar(0)).toThrow('native catalog snapshot is not loaded');
        expect(() => script.getCharacterSource()).toThrow('native catalog snapshot is not loaded');
        expect(request).not.toHaveBeenCalled();
    });
    test('reads source avatar filenames by catalog index without defaulting to the current character or authorizing pixels', async () => {
        const characters = [{ name: 'Ada', avatar: 'A B.png' }, { name: 'None', avatar: 'none' }, { name: 'Empty', avatar: '' }, { name: 'Missing' }];
        const { script, request, window } = await swipeRuntime([], {}, {}, { characters, characterId: 0 });
        try {
            expect(script.getCharacterAvatar(0)).toBe('characters/A B.png'); expect(script.getCharacterAvatar('0')).toBe('characters/A B.png');
            for (const value of [undefined, null, -1, 1, 2, 3, 99, 'Ada', 'A B.png']) expect(script.getCharacterAvatar(value)).toBe(script.default_avatar);
            expect(Object.isFrozen(script.characters)).toBe(true); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each([
        [{ chub: { full_path: 'author/card' }, pygmalion_id: 'later' }, 'https://chub.ai/characters/author/card'],
        [{ chub: { full_path: '' }, pygmalion_id: 'pyg', github_repo: 'later' }, 'https://pygmalion.chat/pyg'],
        [{ github_repo: 'owner/repo', source_url: 'later' }, 'https://github.com/owner/repo'],
        [{ source_url: '  unnormalized://原文  ', risuai: { source: ['risurealm:later'] } }, '  unnormalized://原文  '],
        [{ source_url: { opaque: true } }, { opaque: true }],
        [{ risuai: { source: ['risurealm:first:ignored', 'risurealm:second'] }, perchance_data: { slug: 'later' } }, 'https://realm.risuai.net/character/first'],
        [{ risuai: { source: ['risurealm:'] } }, 'https://realm.risuai.net/character/'],
        [{ risuai: { source: [false, 'risurealm:later'] }, perchance_data: { slug: 'a b?c&d' } }, 'https://perchance.org/ai-character-chat?data=a b?c&d'],
        [{ risuai: { source: 'risurealm:not-an-array' } }, ''], [{}, ''],
    ])('uses source character-origin precedence for %j without visiting or rewriting the value', async (extensions, expected) => {
        const characters = [{ name: 'Ada', avatar: 'ada.png', data: { extensions } }, { name: 'Other', avatar: 'other.png' }];
        const { script, request, window } = await swipeRuntime([], {}, {}, { characters, characterId: 0 });
        try {
            expect(script.getCharacterSource()).toEqual(expected); expect(script.getCharacterSource('0')).toEqual(expected);
            for (const id of [null, -1, 1, 99, 'Ada', 'ada.png']) expect(script.getCharacterSource(id)).toBe('');
            expect(script.characters[0].data.extensions).toEqual(extensions); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('keeps source origin default selection live across group speaker scopes without fetching a card', async () => {
        const { script, request, window } = await swipeRuntime([], {}, {}, { characters: [{ name: 'Ada', avatar: 'ada.png', data: { extensions: { github_repo: 'owner/ada' } } }], groupId: 'group', groupMembers: ['ada.png'] });
        try {
            expect(script.getCharacterSource()).toBe(''); script.setGroupCharacter(0);
            expect(script.getCharacterSource()).toBe('https://github.com/owner/ada');
            script.setGroupCharacter(undefined); expect(script.getCharacterSource()).toBe(''); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('reads admitted character chat details without refreshing, changing selection or granting image reads', async () => {
        const getSourceGroups = jest.fn(() => { throw Error('Character details must not read groups'); });
        const { script, request, window } = await swipeRuntime([], {}, { browserDataEnabled: true, getSourceGroups }, { characters: [{ name: 'Ada', avatar: 'ada.png', chat: 'last-opened' }], characterId: 0, chatId: 'admitted' });
        try {
            window.__extensionThumbnailUrl = jest.fn((type, file) => `projected:${type}:${file}`);
            expect(script.getCurrentChatDetails()).toEqual({ sessionName: 'admitted', group: null, characterName: 'Ada', avatarImgURL: 'projected:avatar:ada.png' });
            expect(window.__extensionThumbnailUrl.mock.calls).toEqual([['avatar', 'ada.png']]);
            expect(script.characters[0].chat).toBe('last-opened'); expect(getSourceGroups).not.toHaveBeenCalled(); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('uses group details over a temporary speaker and retains the approved group object without loading its avatar', async () => {
        const group = Object.freeze({ id: 'team', name: 'Team', chat_id: 'last-opened', avatar_url: 'unrequested://group-avatar', members: Object.freeze(['ada.png']) });
        const getSourceGroups = jest.fn(() => [group]);
        const { script, request, window } = await swipeRuntime([], {}, { browserDataEnabled: true, getSourceGroups }, { characters: [{ name: 'Ada', avatar: 'ada.png' }], groupId: 'team', groupMembers: ['ada.png'], chatId: 'admitted' });
        try {
            window.__extensionThumbnailUrl = jest.fn(() => { throw Error('Group details must not load character pixels'); });
            script.setGroupCharacter(0);
            const details = script.getCurrentChatDetails();
            expect(details).toEqual({ sessionName: 'admitted', group, characterName: 'Team', avatarImgURL: 'unrequested://group-avatar' }); expect(details.group).toBe(group);
            details.characterName = 'Local edit'; expect(script.getCurrentChatDetails().characterName).toBe('Team');
            expect(group.chat_id).toBe('last-opened'); expect(script.this_chid).toBe(0); expect(window.__extensionThumbnailUrl).not.toHaveBeenCalled(); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each([
        [{ characters: [] }, { sessionName: '', group: null, characterName: '', avatarImgURL: '' }],
        [{ characters: [{ name: 'Ada', avatar: 'ada.png', chat: 'descriptor' }], characterId: 0 }, { sessionName: 'descriptor', group: null, characterName: 'Ada', avatarImgURL: 'https://avatars.invalid/avatar/ada.png' }],
        [{ characters: [], groupId: 'missing', chatId: 'admitted' }, { sessionName: 'admitted', group: undefined, characterName: undefined, avatarImgURL: undefined }],
    ])('preserves empty and unavailable source chat detail fields for %j', async (selection, expected) => {
        const { script, request, window } = await swipeRuntime([], {}, { browserDataEnabled: true, getSourceGroups: () => [] }, selection);
        try { expect(script.getCurrentChatDetails()).toEqual(expected); expect(request).not.toHaveBeenCalled(); }
        finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each(['pagehide', 'freeze', 'inactive', 'document', 'no-data'])('rejects a %s chat details owner before reading group data or projecting avatars', async boundary => {
        let active = true;
        const getSourceGroups = jest.fn(), { script, request, window } = await swipeRuntime([], {}, { browserDataEnabled: boundary !== 'no-data', getSourceGroups, isManagedBrowserActive: () => active }, { characters: [], groupId: 'team', chatId: 'admitted' });
        const project = window.__extensionThumbnailUrl = jest.fn();
        try {
            if (boundary === 'inactive') active = false;
            else if (boundary === 'document') Object.defineProperty(window.document, 'defaultView', { value: {}, configurable: true });
            else if (boundary !== 'no-data') window.dispatchEvent(new window.Event(boundary));
            expect(() => script.getCurrentChatDetails()).toThrow('approved owning browser'); expect(getSourceGroups).not.toHaveBeenCalled(); expect(project).not.toHaveBeenCalled(); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('migrates legacy media in source order, selects before URL-only deduplication and exposes live nonserialized single values', () => {
        const { script } = runtime(), first = { name: 'existing' }, legacy = { name: 'legacy' };
        const original = { type: 'audio', url: 'same' }, message = { extra: { files: [first], file: legacy, media: [original], image_swipes: ['same', '', null, 5, 'selected', 'selected'], image: 'selected', video: 'selected' } };
        expect(script.ensureMessageMediaIsArray(message)).toBeUndefined();
        expect(message.extra.files).toEqual([first, legacy]); expect(message.extra.file).toBe(first);
        expect(message.extra.media).toEqual([original, { type: 'image', url: 'selected' }, { type: 'video', url: 'selected' }]);
        expect(message.extra.media_display).toBe('gallery'); expect(message.extra.media_index).toBe(2);
        expect(message.extra.image).toBe('selected'); expect(message.extra.video).toBe('selected');
        expect(Object.keys(message.extra)).toEqual(['files', 'media', 'media_display', 'media_index']);
        expect(JSON.parse(JSON.stringify(message.extra))).toEqual({ files: [first, legacy], media: message.extra.media, media_display: 'gallery', media_index: 2 });
        for (const name of ['file', 'image', 'video']) {
            const descriptor = Object.getOwnPropertyDescriptor(message.extra, name);
            expect(descriptor.enumerable).toBe(false); expect(descriptor.configurable).toBe(false);
            expect(() => Object.defineProperty(message.extra, name, { value: 'replacement' })).toThrow(TypeError);
        }
        const before = JSON.stringify(message); message.extra.image = 'ignored'; expect(JSON.stringify(message)).toBe(before);
        const extra = message.extra; script.ensureMessageMediaIsArray(message); expect(message.extra).toBe(extra); expect(JSON.stringify(message)).toBe(before);
        extra.files = [legacy]; extra.media = [{ type: 'video', url: 'new video' }, { type: 'image', url: 'new image' }];
        expect(extra.file).toBe(legacy); expect(extra.image).toBe('new image'); expect(extra.video).toBe('new video');
    });
    test('preserves source property descriptors and refuses normalization of frozen canonical extra instead of inventing mutable copies', async () => {
        const { script } = runtime(); const getter = () => 'existing';
        const extra = {}; Object.defineProperty(extra, 'image', { get: getter, enumerable: true });
        script.ensureMessageMediaIsArray({ extra }); expect(Object.getOwnPropertyDescriptor(extra, 'image').get).toBe(getter);
        const canonical = { name: 'Ada', mes: 'Canonical', extra: { image: 'legacy.png' } };
        const bound = await swipeRuntime([canonical]);
        expect(() => bound.script.ensureMessageMediaIsArray(bound.script.chat[0])).toThrow(TypeError);
        expect(bound.script.chat[0]).toBe(canonical); expect(JSON.stringify(canonical)).toContain('legacy.png'); expect(bound.request).not.toHaveBeenCalled();
    });
    test.each([undefined, null, {}, { extra: null }, { extra: 'invalid' }])('retains source no-extra normalization for %p', message => {
        expect(runtime().script.ensureMessageMediaIsArray(message)).toBeUndefined();
    });
    test('normalizes empty legacy media and ignores array holes while preserving explicit undefined entries', () => {
        const { script } = runtime(), message = { extra: { image: '', video: false, file: null, image_swipes: [] } };
        script.ensureMessageMediaIsArray(message); expect(message.extra.media).toEqual([]); expect(message.extra.files).toEqual([]);
        expect(message.extra.image).toBeUndefined(); expect(message.extra.video).toBeUndefined(); expect(message.extra.file).toBeUndefined();
        message.extra.files = [, 'file']; message.extra.media = [, { type: 'image', url: 'image' }];
        expect(message.extra.file).toBe('file'); expect(message.extra.image).toBe('image');
        message.extra.files = [undefined, 'file']; expect(message.extra.file).toBeUndefined();
    });
    test.each([['list', 'gallery', 'list'], ['gallery', 'list', 'gallery'], ['unknown', 'gallery', 'list'], ['', 'gallery', 'gallery'], [undefined, '', 'list'], [null, 'unknown', 'list']])('uses source media display %j with inspected preference %j', (value, preference, expected) => {
        const request = jest.fn(), { script } = runtime({ request, getMediaDisplaySetting: () => preference });
        expect(script.getMediaDisplay({ extra: { media_display: value } })).toBe(expected); expect(request).not.toHaveBeenCalled();
        expect(() => runtime().script.getMediaDisplay()).toThrow('browser settings are not bound');
        expect(runtime().script.getMediaDisplay({ extra: { media_display: 'gallery' } })).toBe('gallery');
    });
    test.each([[undefined, 0], [-1, 0], [2, 0], [NaN, 0], ['invalid', 0], [1, 1], ['1', '1'], [0.5, 0.5], [null, null], ['', ''], [false, false]])('preserves source media-index coercion %p', (value, expected) => {
        const { script } = runtime(); expect(script.getMediaIndex({ extra: { media: [{}, {}], media_index: value } })).toBe(expected);
        expect(script.getMediaIndex()).toBe(0); expect(script.getMediaIndex({ extra: { media: {} } })).toBe(0);
    });
    test('normalizes literal substituteParams inputs and the extended/positional signatures without running callbacks or native macros', () => {
        const { script } = runtime({ request() { throw Error('Unexpected native request'); } });
        const unsafe = new Proxy({}, { get() { throw Error('Literal substitution must not read native macro options'); } });
        const callback = () => { throw Error('No macro replacement must run'); };
        for (const [value, expected] of [[undefined, ''], [null, ''], [false, ''], [0, ''], [NaN, ''], ['', ''], [true, 'true'], [12, '12'], [12n, '12'], [Infinity, 'Infinity'], [['a', 'b'], 'a,b'], ['  Literal\r\n原文  ', '  Literal\r\n原文  '], [{ toString: () => 'custom' }, 'custom']]) {
            expect(script.substituteParams(value, unsafe)).toBe(expected);
            expect(script.substituteParams(value, 'User', 'Character', unsafe)).toBe(expected);
            expect(script.substituteParamsExtended(value, unsafe, callback)).toBe(expected);
        }
        expect(script.substituteParams('<div>literal HTML</div>', { dynamicMacros: unsafe, postProcessFn: callback })).toBe('<div>literal HTML</div>');
        for (const value of ['{{user}}', '{{unknown}}', '{{', '\\{{escaped}}', '<USER>', '<bot>', '<Char>', '<CHARIFNOTGROUP>', '<gRoUp>', { toString: () => '{{var::private}}' }]) {
            expect(() => script.substituteParams(value, { name1Override: 'Explicit', dynamicMacros: unsafe })).toThrow('macro evaluation context is not bound');
            expect(() => script.substituteParamsExtended(value, unsafe, callback)).toThrow('macro evaluation context is not bound');
        }
        const invalid = { toString() { throw Error('String conversion failed'); } };
        expect(() => script.substituteParams(invalid)).toThrow('String conversion failed');
    });
    test('constructs source raw Chat Completion prompts synchronously in prefill, original-message and system macro order', () => {
        const substituteParams = jest.fn(value => `${value}/${substituteParams.mock.calls.length}`);
        const { script } = runtime({ browserMacros: { substituteParams }, request() { throw Error('Prompt construction must not dispatch or save'); } });
        const first = { role: 'user', name: 'Explicit user', content: '  question  ', extra: { retained: true } };
        const second = { role: 'assistant', content: 'reply' }, messages = [first, second];
        const result = script.createRawPrompt(messages, 'openai', true, false, ' system ', 'prefill');
        expect(result).toBe(messages); expect(result[1]).toBe(first); expect(result[2]).toBe(second);
        expect(result).toEqual([
            { role: 'system', content: 'system /4' },
            { role: 'user', name: 'Explicit user', content: '  question  /2', extra: { retained: true } },
            { role: 'assistant', content: 'reply/3' },
            { role: 'assistant', content: 'prefill/1' },
        ]);
        expect(substituteParams.mock.calls).toEqual([['prefill'], ['  question  '], ['reply'], [' system ']]);
    });
    test.each([true, false, undefined])('keeps raw string trimming separate from message content and ignores CC Instruct controls (%s)', instruct => {
        const { script } = runtime();
        expect(script.createRawPrompt('  question \r\n ', 'openai', instruct, true, '  system  ', '  prefill  ')).toEqual([
            { role: 'system', content: 'system' }, { role: 'user', content: 'question' }, { role: 'assistant', content: '  prefill  ' },
        ]);
        expect(script.createRawPrompt(' \r\n ', 'openai', instruct, false)).toEqual([{ role: 'user', content: '' }]);
        const messages = [{ role: 'user', content: '  question \r\n ' }, { role: 'system' }];
        expect(script.createRawPrompt(messages, 'openai', instruct, false)).toBe(messages);
        expect(messages).toEqual([{ role: 'user', content: '  question \r\n ' }, { role: 'system', content: '' }]);
    });
    test('checks empty raw arrays before evaluating prefill and retains a truthy system input that expands to empty', () => {
        const substituteParams = jest.fn(() => '');
        const { script } = runtime({ browserMacros: { substituteParams } });
        for (const system of [undefined, null, '', false, 0]) expect(() => script.createRawPrompt([], 'openai', false, false, system, 'prefill')).toThrow('No messages provided');
        expect(substituteParams).not.toHaveBeenCalled();
        const messages = [];
        expect(script.createRawPrompt(messages, 'openai', false, false, 'system', 'prefill')).toBe(messages);
        expect(messages).toEqual([{ role: 'system', content: '' }]);
        expect(substituteParams.mock.calls).toEqual([['prefill'], ['system']]);
    });
    test('propagates source raw construction failures without undoing earlier array mutations or evaluating later macros', () => {
        const substituteParams = jest.fn(value => { if (value === 'fail') throw Error('Macro failure'); return `expanded:${value}`; });
        const { script } = runtime({ browserMacros: { substituteParams } });
        const messages = [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'fail' }];
        expect(() => script.createRawPrompt(messages, 'openai', false, false, 'system', 'prefill')).toThrow('Macro failure');
        expect(messages).toEqual([{ role: 'user', content: 'expanded:first' }, { role: 'assistant', content: 'fail' }]);
        expect(substituteParams.mock.calls).toEqual([['prefill'], ['first'], ['fail']]);
    });
    test('rejects unbound raw macros and non-Chat-Completion APIs without admitting generation or inspecting unsupported prompt input', () => {
        const { script } = runtime({ request() { throw Error('No provider or persistence authority'); } });
        const unsafe = new Proxy({}, { get() { throw Error('Unsupported input must not be read'); } });
        for (const api of [undefined, null, 'textgenerationwebui', 'novel', 'custom', 'OPENAI']) expect(() => script.createRawPrompt(unsafe, api, false, false, unsafe, unsafe)).toThrow('only Chat Completion');
        expect(() => script.createRawPrompt('{{user}}', 'openai')).toThrow('macro evaluation context is not bound');
        expect(() => script.createRawPrompt('literal', 'openai', false, false, '{{char}}')).toThrow('macro evaluation context is not bound');
        expect(() => script.createRawPrompt('literal', 'openai', false, false, '', '{{incvar::x}}')).toThrow('macro evaluation context is not bound');
    });
    test('extracts source Handlebars bias helpers including multiple matches, builtins, empty values and parse failures', () => {
        const { script } = runtime({}, { Handlebars });
        for (const [message, expected] of [
            [undefined, ''], [null, ''], [false, ''], [0, ''], ['', ''], ['plain text', ''],
            ['{{bias "first"}} text {{bias "second"}}', ' first second'],
            ['{{bias "a & <b>"}}', ' a & <b>'], ['{{bias ""}}', ' '],
            ['{{bias missing}}', ' '], ['{{#bias "block"}}ignored{{/bias}}', ' block'],
            ['{{#if true}}{{bias "yes"}}{{else}}{{bias "no"}}{{/if}}', ' yes'],
            ['{{bias "before"}}{{unknown "error"}}', ''], ['{{bias "unterminated}}', ''],
            [42, ''], [{ arbitrary: true }, ''],
        ]) expect(script.extractMessageBias(message)).toBe(expected);
        expect(runtime({}, { Handlebars }).script.extractMessageBias('{{bias "isolated"}}')).toBe(' isolated');
        expect(script.extractMessageBias('{{bias "later"}}')).toBe(' later');
    });
    test('removes complete multiline macros without expanding them or consuming incomplete syntax', () => {
        const { script } = runtime();
        expect(script.removeMacros('  {{setvar::x::a\nb}}first {{user}} last {{open  ')).toBe('first  last {{open');
        expect(script.removeMacros(null)).toBe('');
    });
    test('returns source bias suppression for continue/impersonate and refuses unbound historical or configured bias', () => {
        const { script } = runtime();
        const unsafe = new Proxy({}, { get() { throw Error('Suppressed bias must not inspect input'); } });
        for (const type of ['continue', 'impersonate', new String('continue')]) expect(script.getBiasStrings(unsafe, type)).toEqual({ messageBias: '', promptBias: '', isUserPromptBias: false });
        for (const type of [undefined, 'normal', 'swipe', 'quiet', 'CONTINUE']) expect(() => script.getBiasStrings('{{bias "explicit"}}', type)).toThrow('prompt-bias settings and macro context are not bound');
    });
    test.each([
        ['user history', '', 'normal', [{ is_user: true, extra: { bias: 'Historic' } }, { mes: 'Reply' }], 'Fallback', '', 'Historic', false],
        ['system history', '', 'quiet', [{ is_system: true, extra: { bias: 'System' } }], 'Fallback', '', 'System', false],
        ['narrator history', '', 'normal', [{ extra: { type: 'narrator', bias: 'Narrated' } }], 'Fallback', '', 'Narrated', false],
        ['nearest row clears older bias', '', 'normal', [{ is_user: true, extra: { bias: 'Old' } }, { is_user: true }], 'Fallback', '', 'Fallback', true],
        ['swipe skips only the last row', '', 'swipe', [{ is_user: true, extra: { bias: 'Previous' } }, { is_system: true, extra: { bias: 'Last' } }], 'Fallback', '', 'Previous', false],
        ['normal retains the last row', '', 'normal', [{ is_user: true, extra: { bias: 'Previous' } }, { is_system: true, extra: { bias: 'Last' } }], 'Fallback', '', 'Last', false],
        ['nonempty input skips history', 'Question', 'normal', [{ is_user: true, extra: { bias: 'Old' } }], 'Fallback', '', 'Fallback', true],
        ['explicit helpers win', '{{bias "Selected"}}{{bias "Second"}}', 'normal', [], 'Fallback', ' Selected Second', ' Selected Second', false],
        ['malformed input falls back', '{{bias "broken}', 'normal', [], 'Fallback', '', 'Fallback', true],
        ['whitespace helpers suppress fallback', '{{bias " "}}', 'normal', [], 'Fallback', '  ', '  ', false],
        ['configured identity precedes expansion', '{{bias "same"}}', 'normal', [], ' same', ' same', ' same', true],
        ['absent configuration is not an empty configured bias', '', undefined, [], undefined, '', '', false],
        ['empty configured bias retains its identity', '', 'normal', [], '', '', '', true],
    ])('resolves source browser bias from %s before both ordered substitutions', async (_label, input, type, chat, userPromptBias, messageBias, promptBias, isUserPromptBias) => {
        const substituteParams = jest.fn(value => `[${value}]`);
        const { script } = runtime({
            cleanup: { initialize: async () => {} },
            browserMacros: { initialize: async () => {}, getUserPromptBias: () => userPromptBias, substituteParams },
            request: async operation => operation === 'characters.snapshot' ? { characters: [] } : operation === 'chat.snapshot' ? { bound: true, chat, chatMetadata: {} } : 'no_connection',
        }, { Handlebars });
        await script.initialize();
        expect(script.getBiasStrings(input, type)).toEqual({ messageBias: `[${messageBias}]`, promptBias: `[${promptBias}]`, isUserPromptBias });
        expect(substituteParams.mock.calls).toEqual([[messageBias], [promptBias]]);
        expect(script.chat).toEqual(chat);
    });
    test('keeps a source controller even while idle, repeatedly stops locally and permits an external controller or null', async () => {
        const { script, eventSource, events } = runtime({ request() { throw Error('No native cancellation is authorized'); } });
        const foreign = runtime(), observed = [], foreignListener = jest.fn();
        foreign.eventSource.on(foreign.events.GENERATION_STOPPED, foreignListener);
        eventSource.on(events.GENERATION_STOPPED, (...args) => observed.push(args));
        expect(script.stopGeneration()).toBe(true);
        expect(script.stopGeneration()).toBe(true);
        const controller = new AbortController(); script.setExternalAbortController(controller);
        expect(script.stopGeneration()).toBe(true);
        expect(controller.signal.aborted).toBe(true); expect(controller.signal.reason).toBe('Clicked stop button');
        script.setExternalAbortController(null);
        expect(script.stopGeneration()).toBe(false); await Promise.resolve();
        expect(observed).toEqual([[], [], [], []]); expect(foreignListener).not.toHaveBeenCalled();
    });
    test('hides a visible source stop control and emits ended with the complete raw chat length only once before stopped', async () => {
        const { script, window, eventSource, request } = await swipeRuntime([{ mes: 'first' }, { mes: 'second' }], {}, { events: { GENERATION_STOPPED: 'generation_stopped', GENERATION_ENDED: 'generation_ended' } });
        const button = window.document.createElement('button'); button.id = 'mes_stop'; button.style.display = 'flex'; window.document.body.append(button);
        window.getComputedStyle = element => ({ display: element.style.display });
        const observed = [];
        eventSource.on('generation_ended', (...args) => observed.push(['ended', ...args]));
        eventSource.on('generation_stopped', (...args) => observed.push(['stopped', ...args]));
        expect(script.stopGeneration()).toBe(true); await Promise.resolve();
        expect(button.style.display).toBe('none');
        expect(script.stopGeneration()).toBe(true); await Promise.resolve();
        expect(observed).toEqual([['ended', 2], ['stopped'], ['stopped']]);
        script.setExternalAbortController(null); button.style.display = 'flex';
        expect(script.stopGeneration()).toBe(false); await Promise.resolve();
        expect(button.style.display).toBe('flex'); expect(observed.at(-1)).toEqual(['stopped']); expect(request).not.toHaveBeenCalled();
    });
    test('acknowledges a managed terminal event without emitting another when send controls unlock', async () => {
        const { script, window, eventSource } = await swipeRuntime([{ mes: 'first' }], {}, { events: { GENERATION_ENDED: 'generation_ended' } });
        const form = window.document.createElement('form'); form.id = 'send_form';
        const input = window.document.createElement('textarea'); input.id = 'send_textarea'; form.append(input); window.document.body.append(form);
        window.getComputedStyle = element => ({ display: element.style.display });
        const ended = jest.fn(); eventSource.on('generation_ended', ended);
        await script.deactivateSendButtons();
        await eventSource.emit('generation_ended', 1);
        script.acknowledgeSourceGenerationEnd();
        await script.activateSendButtons();
        expect(ended.mock.calls).toEqual([[1]]);
        expect(window.document.getElementById('mes_stop').style.display).toBe('none');
        expect(window.document.body.dataset.generating).toBeUndefined();
        await script.deactivateSendButtons(); await script.activateSendButtons();
        expect(ended.mock.calls).toEqual([[1], [1]]);
    });
    test('allows only the source undefined-ID unshallow branch without manufacturing a character catalog', async () => {
        const { script } = runtime({ request() { throw Error('Unexpected catalog request'); } });
        await expect(script.unshallowCharacter()).resolves.toBeUndefined();
        for (const id of [null, 0, '0', '', 'missing']) await expect(script.unshallowCharacter(id)).rejects.toThrow('complete upstream character catalog is not bound');
    });
    test('selects the source character for null history indexes and returns source-sorted briefs without metadata', async () => {
        const readHistory = jest.fn(async () => [
            { file_name: 'Ada - 2025-01-01.jsonl', file_id: 'old', file_size: '1 KiB', chat_items: 1, mes: 'oldest', last_mes: '2025-01-01' },
            { file_name: 'Ada - 2025-02-02.jsonl', file_id: 'new', file_size: '2 KiB', chat_items: 2, mes: 'newest', last_mes: '2025-02-02' },
        ]);
        const { script } = await swipeRuntime([], {}, {
            browserDataEnabled: true,
            browserHistory: { getPastCharacterChats: readHistory },
        });

        const expected = [
            { file_name: 'Ada - 2025-02-02.jsonl', file_id: 'new', file_size: '2 KiB', chat_items: 2, mes: 'newest', last_mes: '2025-02-02' },
            { file_name: 'Ada - 2025-01-01.jsonl', file_id: 'old', file_size: '1 KiB', chat_items: 1, mes: 'oldest', last_mes: '2025-01-01' },
        ];
        for (const index of [undefined, null, 0, '0', 0n, Object(0)]) await expect(script.getPastCharacterChats(index)).resolves.toEqual(expected);
        expect(readHistory).toHaveBeenCalledTimes(6);
        expect(readHistory.mock.calls).toEqual(Array.from({ length: 6 }, () => ['ada']));
        for (const index of [-1, 1, NaN, 'missing']) await expect(script.getPastCharacterChats(index)).resolves.toEqual([]);
        expect(readHistory).toHaveBeenCalledTimes(6);
    });
    test('refreshes the native character catalog without retargeting the selected avatar or chat', async () => {
        const initial = { characters: [{ name: 'Ada', avatar: 'ada.png' }, { name: 'Other', avatar: 'other.png' }], characterId: 0, chatId: 'Selected' };
        const { script, request } = await swipeRuntime([], {}, {}, initial);
        const before = script.characters;
        request.mockResolvedValueOnce({ characters: [{ name: 'Other', avatar: 'other.png' }, { name: 'Fresh Ada', avatar: 'ada.png' }], characterId: 1, chatId: 'Selected' });
        await expect(script.getCharacters()).resolves.toBeUndefined();
        expect(script.characters).not.toBe(before);
        expect(script.characters.map(character => character.name)).toEqual(['Other', 'Fresh Ada']);
        expect(script.this_chid).toBe(1);
        expect(script.name2).toBe('Fresh Ada');
        expect(script.getCurrentChatId()).toBe('Selected');
        expect(request.mock.calls).toEqual([['characters.refresh', {}]]);
    });
    test('rejects a native catalog refresh that retargets the selected avatar without replacing the snapshot', async () => {
        const { script, request } = await swipeRuntime([], {}, {}, { characters: [{ name: 'Ada', avatar: 'ada.png' }], characterId: 0, chatId: 'Selected' });
        const before = script.characters;
        request.mockResolvedValueOnce({ characters: [{ name: 'Other', avatar: 'other.png' }], characterId: 0, chatId: 'Selected' });
        await expect(script.getCharacters()).rejects.toThrow('changed the selected character');
        expect(script.characters).toBe(before);
    });
    test('reads native character history by source catalog index and returns descending summaries', async () => {
        const { script, request } = await swipeRuntime([], {}, {}, {
            characters: [{ name: 'Other', avatar: 'other.png' }, { name: 'Ada', avatar: 'ada.png' }], characterId: 1,
        });
        const summaries = [
            { file_name: 'Ada - 2025-01-01.jsonl', file_id: 'old' },
            { file_name: 'Ada - 2025-02-02.jsonl', file_id: 'new' },
        ];
        request.mockResolvedValue(summaries);
        await expect(script.getPastCharacterChats()).resolves.toEqual([summaries[1], summaries[0]]);
        await expect(script.getPastCharacterChats('0')).resolves.toEqual([summaries[1], summaries[0]]);
        expect(request.mock.calls).toEqual([
            ['history.character.brief', { characterId: 'ada' }],
            ['history.character.brief', { characterId: 'other' }],
        ]);
        request.mockClear();
        for (const index of [-1, 2, NaN, 'missing']) await expect(script.getPastCharacterChats(index)).resolves.toEqual([]);
        expect(request).not.toHaveBeenCalled();
        const group = await swipeRuntime([], {}, {}, { characters: [{ name: 'Ada', avatar: 'ada.png' }], groupId: 'club' });
        await expect(group.script.getPastCharacterChats()).resolves.toEqual([]);
        expect(group.request).not.toHaveBeenCalled();
    });
    test('imports guarded native entry points but fails before inspecting inputs, queuing debounced saves or making requests', async () => {
        jest.useFakeTimers();
        try {
            const { script } = runtime({ request() { throw Error('Unexpected native request'); } });
            const unsafe = new Proxy({}, { get() { throw Error('Guarded input must not be read'); } });
            const synchronous = ['saveCharacterDebounced', 'getThumbnailUrl', 'getCharacterCardFields', 'getCharacterCardFieldsLazy', 'messageFormatting', 'addOneMessage', 'addCopyToCodeBlocks', 'setExtensionPrompt', 'reloadMarkdownProcessor', 'showSwipeButtons', 'setGenerationProgress', 'setUserName', 'scrollChatToBottom', 'scrollOnMediaLoad'];
            synchronous.push('getCurrentChatDetails');
            const asynchronous = ['clearChat', 'reloadCurrentChat', 'deleteCharacter', 'getOneCharacter', 'printCharacters', 'selectCharacterById'];
            for (const name of synchronous) expect(() => script[name](unsafe)).toThrow(name);
            for (const name of asynchronous) {
                let result; expect(() => { result = script[name](unsafe); }).not.toThrow();
                expect(result).toBeInstanceOf(Promise); await expect(result).rejects.toThrow(name);
            }
            await expect(script.getCharacters()).rejects.toThrow('characters (native catalog snapshot is not loaded)');
            expect(jest.getTimerCount()).toBe(0);
        } finally { jest.useRealTimers(); }
    });
    test('renders canonical initial bodies and display overrides without mutating transcript rows or adding swipe actions', async () => {
        const chat = [
            { name: 'Ada', mes: 'Stored text', is_user: false, extra: { display_text: '<strong>Display override</strong>', isSmallSys: true, token_count: 123 }, swipes: ['First', 'Selected'], swipe_id: 1 },
            { name: '<b>User</b>', mes: '<em>User body</em>', is_user: true, force_avatar: 'data:image/png;base64,c2VsZWN0ZWQ=' },
        ];
        const canonical = JSON.stringify(chat);
        const { script, rows, window } = await swipeRuntime(chat);
        rows[0].setAttribute('ch_name', 'Ada'); rows[1].setAttribute('ch_name', '<b>User</b>');
        await script.renderInitialChat([{ index: 0, isUser: false }, { index: 1, isUser: true }]);
        expect(rows[0].querySelector('.mes_text strong').textContent).toBe('Display override');
        expect(rows[1].querySelector('.mes_text em').textContent).toBe('User body');
        expect(rows[0].getAttribute('swipeid')).toBe('1');
        expect(rows[0].querySelector('.swipes-counter').textContent).toBe('2\u200b/\u200b2');
        expect(rows[1].querySelector('.swipes-counter').textContent).toBe('');
        expect(rows.map(row => row.querySelector('.avatar img').getAttribute('src'))).toEqual(['https://avatars.invalid/avatar/ada.png', 'data:image/png;base64,c2VsZWN0ZWQ=']);
        expect(rows.map(row => row.querySelector('.ch_name .name_text').textContent)).toEqual(['Ada', '<b>User</b>']);
        expect(rows[1].querySelector('.name_text b')).toBeNull();
        expect(rows.map(row => row.querySelector('.mesIDDisplay').textContent)).toEqual(['#0', '#1']);
        expect(rows.map(row => row.querySelector('.tokenCounterDisplay').textContent)).toEqual(['123t', '']);
        expect(rows.map(row => row.getAttribute('force_avatar'))).toEqual(['false', 'true']);
        expect(rows.every(row => row.querySelector(':scope > .mes_block > .mes_text'))).toBe(true);
        expect(rows[0].classList.contains('smallSysMes')).toBe(true);
        expect(rows.map(row => row.classList.contains('last_mes'))).toEqual([false, true]);
        expect(window.document.querySelector('#chat .swipe_left, #chat .swipe_right, #chat .mes_swipe_picker')).toBeNull();
        expect(JSON.stringify(script.chat)).toBe(canonical);
    });
    test.each(['initial', 'append', 'redraw', 'swipe', 'update', 'show-more'])('retains source participant selectors and avatar metadata order after %s without saving', async mode => {
        const message = { name: '<Literal participant>', mes: 'Text', send_date: '2024-07-12T01:31:35.000Z', gen_started: '2024-07-12T01:31:35.000Z', gen_finished: '2024-07-12T01:31:37.000Z', extra: { token_count: 123 } };
        const messages = mode === 'show-more' ? [message, { ...message }] : [message], canonical = JSON.stringify(messages);
        const f = await swipeRuntime(messages);
        if (mode === 'initial') { f.rows[0].setAttribute('ch_name', message.name); await f.script.renderInitialChat([{ index: 0, isUser: false }]); }
        else if (mode === 'append') { f.rows[0].remove(); f.script.addOneMessage(message, { scroll: false }); }
        else if (mode === 'show-more') { f.rows[1].setAttribute('ch_name', message.name); f.rows[0].remove(); await f.script.renderInitialChat([{ index: 1, isUser: false }]); await f.script.showMoreMessages(1); }
        else { await f.script.printMessages(); if (mode === 'swipe') f.script.addOneMessage({ ...message }, { type: 'swipe', forceId: 0, scroll: false }); else if (mode === 'update') f.script.updateMessageElement(message, { messageId: 0, messageElement: f.window.$('#chat > .mes[mesid="0"]') }); }
        const row = f.window.document.querySelector('#chat > .mes');
        const header = row.querySelector('.mes_block > .ch_name.flex-container.justifySpaceBetween');
        const baseline = header.querySelector(':scope > .flex-container.flex1.alignitemscenter > .flex-container.alignItemsBaseline');
        expect(Array.from(baseline.children, child => child.className)).toEqual(['name_text', 'mes_ghost fa-solid fa-ghost', 'timestamp']);
        expect(baseline.querySelector('.name_text').textContent).toBe(message.name);
        expect(header.querySelector(':scope > .mes_buttons')).not.toBeNull();
        expect(Array.from(row.querySelector('.mesAvatarWrapper').children, child => child.className)).toEqual(['avatar', 'mesIDDisplay', 'mes_timer', 'tokenCounterDisplay']);
        expect(row.querySelector('.tokenCounterDisplay').textContent).toBe('123t');
        expect(row.querySelector('.mes_timer').textContent).toBe('2.0s');
        expect(JSON.stringify(f.script.chat)).toBe(canonical); expect(f.request).not.toHaveBeenCalled();
        f.window.dispatchEvent(new f.window.Event('pagehide'));
    });
    test.each(['initial', 'append', 'redraw', 'swipe', 'update', 'show-more'])('renders source model icons beside timestamps and reasoning after %s without changing transcript metadata', async mode => {
        const message = { name: 'Ada', mes: 'Text', extra: { api: 'custom', model: '<literal model>', reasoning: 'Reasoning' } }, canonical = JSON.stringify(message);
        const messages = mode === 'show-more' ? [message, { ...message }] : [message];
        const f = await swipeRuntime(messages, {}, { getTimestampModelIconEnabled: () => true });
        f.window.__extensionModelIcons = { custom: fs.readFileSync(new URL('../default/content/source-model-icons/custom.svg', import.meta.url), 'utf8'), openai: fs.readFileSync(new URL('../default/content/source-model-icons/openai.svg', import.meta.url), 'utf8') };
        if (mode === 'initial') { f.rows[0].setAttribute('ch_name', 'Ada'); await f.script.renderInitialChat([{ index: 0, isUser: false }]); }
        else if (mode === 'append') { f.rows[0].remove(); f.script.addOneMessage(message, { scroll: false }); }
        else if (mode === 'show-more') { f.rows[1].setAttribute('ch_name', 'Ada'); f.rows[0].remove(); await f.script.renderInitialChat([{ index: 1, isUser: false }]); await f.script.showMoreMessages(1); }
        else { await f.script.printMessages(); if (mode === 'swipe') f.script.addOneMessage({ ...message }, { type: 'swipe', forceId: 0, scroll: false }); else if (mode === 'update') f.script.updateMessageElement(message, { messageId: 0, messageElement: f.window.$('#chat > .mes[mesid="0"]') }); }
        const row = f.window.document.querySelector('#chat > .mes');
        const assertIcons = api => {
            const timestamp = row.querySelector('.timestamp-icon'), thinking = row.querySelector('.thinking-icon');
            expect(timestamp.localName).toBe('svg'); expect(thinking.localName).toBe('svg');
            expect(timestamp.previousElementSibling).toBe(row.querySelector('.timestamp')); expect(thinking.nextElementSibling).toBe(row.querySelector('.mes_reasoning_header_title'));
            expect(timestamp.getAttribute('title')).toBe(`${api} - <literal model>`); expect(thinking.getAttribute('title')).toBe(`${api} - <literal model>`);
            expect(row.querySelectorAll('.timestamp-icon, .thinking-icon')).toHaveLength(2);
        };
        assertIcons('custom');
        f.script.updateMessageElement({ ...message, extra: { ...message.extra, api: 'openai' } }, { messageId: 0, messageElement: f.window.$(row) }); assertIcons('openai');
        expect(JSON.stringify(message)).toBe(canonical); expect(JSON.stringify(f.script.chat)).toBe(JSON.stringify(messages));
        const image = f.script.createModelIcon('custom', '<literal model>');
        expect(image.localName).toBe('img'); expect(image.title).toBe('custom - <literal model>'); expect(decodeURIComponent(image.src.split(',')[1])).toBe(f.window.__extensionModelIcons.custom);
        for (const api of ['../settings', '__proto__', 'https://external.invalid/icon']) expect(f.script.createModelIcon(api).getAttribute('src')).toBeNull();
    });
    test.each([false, true])('does not insert model artwork with disabled preference or missing API (enabled=%s)', async enabled => {
        const f = await swipeRuntime([{ name: 'Ada', mes: 'Text', extra: enabled ? {} : { api: 'custom' } }], {}, { getTimestampModelIconEnabled: () => enabled });
        f.window.__extensionModelIcons = { custom: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>' };
        await f.script.printMessages(); expect(f.window.document.querySelector('.timestamp-icon, .thinking-icon')).toBeNull();
    });
    test.each(['initial', 'append', 'redraw', 'swipe', 'show-more'])('applies source participant tag order and normalization after %s', async mode => {
        const message = { name: 'Ada', mes: 'Canonical participant', force_avatar: 'https://avatars.invalid/thumbnail?file=ada.png' }, canonical = JSON.stringify(message);
        const enums = { tags: [{ id: 'accent', name: 'Old duplicate' }, { id: 'accent', name: '  Café_au Lait!  ' }, { id: 'comma', name: 'A,B' }, { id: 'empty', name: '' }, { id: 'symbols', name: '中文' }],
            tagMap: { 'ada.png': ['accent', 'missing', 'comma', 'accent', 'empty', 'symbols'] } };
        const messages = mode === 'show-more' ? [message, { ...message }] : [message];
        const f = await swipeRuntime(messages, {}, { browserDataEnabled: true }, undefined, undefined, enums);
        if (mode === 'initial') { f.rows[0].setAttribute('ch_name', 'Ada'); await f.script.renderInitialChat([{ index: 0, isUser: false }]); }
        else if (mode === 'append') { f.rows[0].remove(); f.script.addOneMessage(message, { scroll: false }); }
        else if (mode === 'show-more') {
            f.rows[1].setAttribute('ch_name', 'Ada'); f.rows[0].remove();
            await f.script.renderInitialChat([{ index: 1, isUser: false }]); await f.script.showMoreMessages(1);
        } else { await f.script.printMessages(); if (mode === 'swipe') f.script.addOneMessage({ ...message }, { type: 'swipe', forceId: 0, scroll: false }); }
        const row = f.window.document.querySelector('#chat > .mes');
        expect(row.getAttribute('data-char-tags')).toBe('  Café_au Lait!  ,A B,  Café_au Lait!  ,中文');
        expect(row.hasAttribute('data-char-tag-cafe-au-lait')).toBe(true);
        expect(row.hasAttribute('data-char-tag-ab')).toBe(true);
        expect(Array.from(row.attributes).filter(attribute => attribute.name.startsWith('data-char-tag-')).map(attribute => attribute.name).sort())
            .toEqual(['data-char-tag-ab', 'data-char-tag-cafe-au-lait']);
        expect(JSON.stringify(message)).toBe(canonical); expect(JSON.stringify(f.script.chat)).toBe(JSON.stringify(messages));
    });
    test.each([
        ['data:image/png;base64,cGl4ZWxz#file=ada.png', true],
        ['https://avatars.invalid/thumbnail?file=ada.png', true],
        ['https://avatars.invalid/thumbnail?file=other.png', false],
        ['https://avatars.invalid/thumbnail#file=ada.png', false],
        ['data:image/png;base64,cGl4ZWxz#file=%', false],
        ['data:image/png;base64,cGl4ZWxz', false],
    ])('tags the displayed avatar identity %s without inferring the speaker name', async (avatar, tagged) => {
        const f = await swipeRuntime([{ name: 'Unrelated name', mes: 'Retained row', force_avatar: avatar }], {}, { browserDataEnabled: true }, undefined, undefined,
            { tags: [{ id: 'id', name: 'Selected' }], tagMap: { 'ada.png': ['id'] } });
        await f.script.printMessages();
        const row = f.window.document.querySelector('#chat > .mes');
        expect(row.getAttribute('data-char-tags')).toBe(tagged ? 'Selected' : null);
        row.setAttribute('data-char-tag-stale', ''); row.setAttribute('data-other', 'retained');
        f.script.addOneMessage({ name: 'Ada', mes: 'Untagged replacement', force_avatar: 'data:image/png;base64,cGl4ZWxz' }, { type: 'swipe', forceId: 0, scroll: false });
        expect(row.hasAttribute('data-char-tags')).toBe(false); expect(row.hasAttribute('data-char-tag-stale')).toBe(false);
        expect(row.hasAttribute('data-char-tag-selected')).toBe(false); expect(row.getAttribute('data-other')).toBe('retained');
    });
    test('does not request or render account tags without browser data approval', async () => {
        const f = await swipeRuntime([{ name: 'Ada', mes: 'No data', force_avatar: 'https://avatars.invalid/?file=ada.png' }], {}, {}, undefined, undefined,
            { tags: [{ id: 'private', name: 'Not authorized' }], tagMap: { 'ada.png': ['private'] } });
        await f.script.printMessages();
        expect(f.window.document.querySelector('#chat > .mes').hasAttribute('data-char-tags')).toBe(false);
        expect(f.request.mock.calls.some(([operation]) => operation === 'enums.snapshot')).toBe(false);
    });
    test.each([undefined, {}, { mesIds: [] }, { mesIds: 0 }, { mesIds: 1 }, { mesIds: [0, 2] }])('projects only source-selected direct rows for tags.js options %p', async options => {
        const message = { name: 'Ada', mes: 'Tag module selection', force_avatar: 'https://avatars.invalid/?file=ada.png' };
        const f = await swipeRuntime([message, message, message], {}, { browserDataEnabled: true }, undefined, undefined, { tags: [{ id: 'tag', name: 'Selected' }], tagMap: { 'ada.png': ['tag'] } });
        await f.script.printMessages();
        const rows = [...f.window.document.querySelectorAll('#chat > .mes')];
        const nested = f.window.document.createElement('div'); nested.className = 'mes'; nested.setAttribute('mesid', '1'); nested.setAttribute('data-char-tags', 'Nested preserved'); rows[0].append(nested);
        for (const row of rows) { row.setAttribute('data-char-tags', 'Stale'); row.setAttribute('data-char-tag-stale', ''); }
        expect(f.tags.applyCharacterTagsToMessageDivs(options)).toBeUndefined();
        const selected = options?.mesIds === 1 ? [1] : Array.isArray(options?.mesIds) && options.mesIds.length ? options.mesIds : [0, 1, 2];
        rows.forEach((row, index) => {
            expect(row.getAttribute('data-char-tags')).toBe(selected.includes(index) ? 'Selected' : 'Stale');
            expect(row.hasAttribute('data-char-tag-stale')).toBe(!selected.includes(index));
        });
        expect(nested.getAttribute('data-char-tags')).toBe('Nested preserved'); expect(f.request).not.toHaveBeenCalled();
    });
    test('contains source selector failures but rejects missing browser approval and retired tag realms', async () => {
        const f = await swipeRuntime([], {}, { browserDataEnabled: true });
        const error = jest.spyOn(f.window.console, 'error').mockImplementation(() => {});
        try {
            expect(f.tags.applyCharacterTagsToMessageDivs({ mesIds: '"[' })).toBeUndefined();
            expect(error).toHaveBeenCalledWith('Error applying character tags to message divs:', expect.any(Error));
            expect(() => f.tags.applyCharacterTagsToMessageDivs(null)).toThrow(TypeError);
            f.window.dispatchEvent(new f.window.Event('pagehide'));
            const read = jest.fn(() => []), options = { get mesIds() { return read(); } };
            expect(() => f.tags.applyCharacterTagsToMessageDivs(options)).toThrow('realm is retired'); expect(read).not.toHaveBeenCalled();
            const denied = await swipeRuntime([]);
            expect(() => denied.tags.applyCharacterTagsToMessageDivs()).toThrow('approved browser data access is not bound');
        } finally { error.mockRestore(); }
    });
    test.each(['freeze', 'document', 'parent'])('rejects a retained tags export after %s before reading options or touching rows', async reason => {
        const f = await swipeRuntime([], {}, { browserDataEnabled: true });
        if (reason === 'document') Object.defineProperty(f.window.document, 'defaultView', { value: {}, configurable: true });
        else if (reason === 'parent') f.window.parent = {};
        else f.window.dispatchEvent(new f.window.Event(reason));
        const read = jest.fn(() => []);
        expect(() => f.tags.applyCharacterTagsToMessageDivs({ get mesIds() { return read(); } })).toThrow('realm is retired');
        expect(read).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
    });
    test('does not project after a selector coercion retires its document', async () => {
        const f = await swipeRuntime([], {}, { browserDataEnabled: true });
        const error = jest.spyOn(f.window.console, 'error').mockImplementation(() => {});
        try {
            expect(() => f.tags.applyCharacterTagsToMessageDivs({ mesIds: [{ toString() { f.window.dispatchEvent(new f.window.Event('freeze')); return '0'; } }] })).toThrow('realm is retired');
            expect(error).not.toHaveBeenCalled();
            expect(f.request).not.toHaveBeenCalled();
        } finally { error.mockRestore(); }
    });
    test.each(['manual', 'alphabetical', 'by_entries', undefined])('looks up first source tag definitions and sorts a detached list in %p mode', async tagSortMode => {
        const enums = { tags: [{ id: 'z', name: 'Zulu', sort_order: 0 }, { id: 'a', name: 'alpha', sort_order: 2 }, { id: 'z', name: 'Duplicate ignored', sort_order: -1 }, { id: 'b', name: 'Beta' }], tagMap: { 'ada.png': ['b', 'missing', 'z', 'a', 'z'], constructor: ['a'] }, tagSortMode };
        const canonical = JSON.stringify(enums);
        const f = await swipeRuntime([], {}, { browserDataEnabled: true }, undefined, undefined, enums);
        const names = values => values.map(tag => tag.name);
        expect(names(f.tags.getTagsList('ada.png', false))).toEqual(['Beta', 'Zulu', 'alpha', 'Zulu']);
        expect(names(f.tags.getTagsList('ada.png'))).toEqual(tagSortMode === 'alphabetical' || tagSortMode === 'by_entries' ? ['alpha', 'Beta', 'Zulu', 'Zulu'] : ['Zulu', 'Zulu', 'alpha', 'Beta']);
        expect(f.tags.getTagsList('ada.png', false)[1]).toBe(f.tags.getTagsList('ada.png', false)[3]);
        expect(() => { f.tags.getTagsList('ada.png')[0].name = 'Not persisted'; }).toThrow(TypeError);
        const input = [enums.tags[0], enums.tags[1], enums.tags[3]], counts = new Map([['z', 3], ['a', 1], ['b', 5]]);
        expect(names(f.tags.sortTags(input, counts))).toEqual(tagSortMode === 'by_entries' ? ['Beta', 'Zulu', 'alpha'] : tagSortMode === 'alphabetical' ? ['alpha', 'Beta', 'Zulu'] : ['Zulu', 'alpha', 'Beta']);
        expect(names(input)).toEqual(['Zulu', 'alpha', 'Beta']);
        expect(f.tags.sortTags(input)).not.toBe(input);
        expect(names(f.tags.getTagsList('constructor'))).toEqual(['alpha']);
        for (const key of [null, undefined, 'missing', '__proto__', 'toString']) expect(f.tags.getTagsList(key)).toEqual([]);
        expect(JSON.stringify(enums)).toBe(canonical); expect(f.request).not.toHaveBeenCalled();
    });
    test('resolves admitted tag entities with source object/id precedence and no mapping writes', async () => {
        const selection = { characters: [{ name: 'Ada', avatar: 'ada.png' }, { name: 'Empty', avatar: 'empty.png' }, { name: 'Numeric', avatar: '2.png' }], characterId: 0 };
        const enums = { tags: [], tagMap: { team: [], '2.png': [], constructor: [] } }, canonical = JSON.stringify(enums);
        const f = await swipeRuntime([], {}, { browserDataEnabled: true }, selection, undefined, enums);
        for (const value of [0, '0', f.script.characters[0], 'ada.png', { id: 'ada.png' }]) expect(f.tags.getTagKeyForEntity(value)).toBe('ada.png');
        for (const value of [1, '1', 'empty.png', f.script.characters[1]]) expect(f.tags.getTagKeyForEntity(value)).toBe('empty.png');
        expect(f.tags.getTagsList('empty.png')).toEqual([]);
        expect(f.tags.getTagKeyForEntity({ id: 0 })).toBeUndefined();
        expect(f.tags.getTagKeyForEntity({ id: 0, toString: () => '0' })).toBe('ada.png');
        expect(f.tags.getTagKeyForEntity('2.png')).toBe('2.png');
        expect(f.tags.getTagKeyForEntity({ id: 'team' })).toBe('team');
        expect(f.tags.getTagKeyForEntity('constructor')).toBe('constructor');
        for (const value of [null, undefined, '', 'Ada', 'ADA.PNG', '1tail', 'missing', '__proto__', 'toString', { avatar: 'ada.png' }]) expect(f.tags.getTagKeyForEntity(value)).toBeUndefined();
        expect(JSON.stringify(enums)).toBe(canonical); expect(f.request).not.toHaveBeenCalled();
    });
    test('resolves nearest source tag ancestor with group precedence, zero ids and detached/root termination', async () => {
        const f = await swipeRuntime([], {}, { browserDataEnabled: true }, undefined, undefined, { tags: [], tagMap: { team: [] } });
        const { document, jQuery: $ } = f.window;
        const parent = document.createElement('section');
        parent.innerHTML = '<div data-chid="0"><span id="tag-child"></span><span data-grid="team" data-chid="0" id="tag-group"><b></b></span><span data-grid="missing"><i id="tag-missing"></i></span></div>';
        document.body.append(parent);
        expect(f.tags.getTagKeyForEntityElement('#tag-child')).toBe('ada.png');
        expect(f.tags.getTagKeyForEntityElement($('#tag-group b'))).toBe('team');
        expect(f.tags.getTagKeyForEntityElement('#tag-missing')).toBeUndefined();
        expect(f.tags.getTagKeyForEntityElement('#not-present')).toBeUndefined();
        const detached = document.createElement('div'); detached.setAttribute('data-chid', '0');
        expect(f.tags.getTagKeyForEntityElement($(detached))).toBeUndefined();
        document.documentElement.setAttribute('data-chid', '0');
        expect(f.tags.getTagKeyForEntityElement($('html'))).toBe('ada.png');
        expect(f.tags.getTagKeyForEntityElement($(document))).toBeUndefined();
        expect(f.request).not.toHaveBeenCalled();
    });
    test.each(['pagehide', 'freeze', 'document', 'parent'])('rejects retained entity and ancestor lookups after %s without reading arguments', async reason => {
        const f = await swipeRuntime([], {}, { browserDataEnabled: true });
        if (reason === 'document') Object.defineProperty(f.window.document, 'defaultView', { value: {}, configurable: true });
        else if (reason === 'parent') f.window.parent = {};
        else f.window.dispatchEvent(new f.window.Event(reason));
        const read = jest.fn(() => { throw Error('Retired lookup must not read arguments'); });
        expect(() => f.tags.getTagKeyForEntity({ get id() { return read(); } })).toThrow('realm is retired');
        expect(() => f.tags.getTagKeyForEntityElement({ get length() { return read(); } })).toThrow('realm is retired');
        expect(read).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
    });
    test('rejects entity lookups without data approval and during coercion/ancestor retirement', async () => {
        const denied = await swipeRuntime([]);
        for (const name of ['getTagKeyForEntity', 'getTagKeyForEntityElement']) expect(() => denied.tags[name]()).toThrow('approved browser data access is not bound');
        const f = await swipeRuntime([], {}, { browserDataEnabled: true });
        expect(() => f.tags.getTagKeyForEntity({ toString() { f.window.dispatchEvent(new f.window.Event('freeze')); return '0'; } })).toThrow('realm is retired');
        const ancestor = await swipeRuntime([], {}, { browserDataEnabled: true });
        expect(() => ancestor.tags.getTagKeyForEntityElement({ length: 1, parent: () => ({ length: 1 }), attr() { ancestor.window.dispatchEvent(new ancestor.window.Event('freeze')); return '0'; } })).toThrow('realm is retired');
        expect(f.request).not.toHaveBeenCalled(); expect(ancestor.request).not.toHaveBeenCalled();
    });
    test.each(['pagehide', 'freeze', 'document', 'parent'])('rejects retained tag queries after %s before reading caller values', async reason => {
        const f = await swipeRuntime([], {}, { browserDataEnabled: true });
        if (reason === 'document') Object.defineProperty(f.window.document, 'defaultView', { value: {}, configurable: true });
        else if (reason === 'parent') f.window.parent = {};
        else f.window.dispatchEvent(new f.window.Event(reason));
        const read = jest.fn(() => { throw Error('Caller values must not be read'); });
        expect(() => f.tags.getTagsList({ toString: read })).toThrow('realm is retired');
        expect(() => f.tags.sortTags({ slice: read })).toThrow('realm is retired');
        expect(() => f.tags.compareTagsForSort({ get name() { return read(); } }, {})).toThrow('realm is retired');
        expect(read).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
    });
    test('rejects tag queries without data approval and after key/sort coercion retires their owner', async () => {
        const denied = await swipeRuntime([]);
        for (const name of ['getTagsList', 'sortTags', 'compareTagsForSort']) expect(() => denied.tags[name]()).toThrow('approved browser data access is not bound');
        const key = await swipeRuntime([], {}, { browserDataEnabled: true });
        expect(() => key.tags.getTagsList({ toString() { key.window.dispatchEvent(new key.window.Event('freeze')); return 'ada.png'; } })).toThrow('realm is retired');
        const sort = await swipeRuntime([], {}, { browserDataEnabled: true });
        expect(() => sort.tags.sortTags([{ name: 'B' }, { get name() { sort.window.dispatchEvent(new sort.window.Event('freeze')); return 'A'; } }])).toThrow('realm is retired');
        expect(key.request).not.toHaveBeenCalled(); expect(sort.request).not.toHaveBeenCalled();
    });
    test.each(['initial', 'append', 'redraw'])('formats source message bias separately after %s without changing canonical text', async mode => {
        const message = { name: 'Ada', mes: 'Raw body', extra: { display_text: '<em>Visible body</em>', bias: '<strong>Source bias</strong>' } };
        const canonical = JSON.stringify(message), { script, rows, window, request } = await swipeRuntime([message]);
        const format = jest.fn(text => text ?? ''); script.messageFormatting = format;
        if (mode === 'initial') { rows[0].setAttribute('ch_name', 'Ada'); await script.renderInitialChat([{ index: 0, isUser: false }]); }
        else if (mode === 'append') script.addOneMessage(message, { scroll: false });
        else await script.printMessages();
        const row = window.document.querySelector('#chat > .mes:last-child');
        expect(row.querySelector('.mes_text em').textContent).toBe('Visible body');
        expect(row.querySelector('.mes_bias strong').textContent).toBe('Source bias');
        expect(format.mock.calls).toEqual([['<em>Visible body</em>', 'Ada', false, false, 0, {}], ['<strong>Source bias</strong>', '', false, false, -1, {}, false]]);
        expect(JSON.stringify(script.chat[0])).toBe(canonical); expect(request).not.toHaveBeenCalled();
    });
    test.each([['', 'Retained bias'], [undefined, ''], [null, ''], ['<em>New bias</em>', 'New bias']])('preserves source swipe bias behavior for %j', async (bias, expected) => {
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        script.messageFormatting = text => text ?? '';
        const row = script.addOneMessage({ name: 'Ada', mes: 'First', extra: { bias: '<strong>Retained bias</strong>' } }, { forceId: 4, scroll: false })[0];
        script.addOneMessage({ name: 'Ada', mes: 'Replacement', extra: { bias } }, { type: 'swipe', forceId: 4, scroll: false });
        expect(row.querySelector('.mes_bias').textContent).toBe(expected);
        expect(row.querySelector('.mes_text').textContent).toBe('Replacement');
        expect(window.document.querySelectorAll('.mes_bias')).toHaveLength(1);
        expect(script.chat[0].mes).toBe('Canonical'); expect(request).not.toHaveBeenCalled();
    });
    test('keeps all displayed rows when later bias formatting fails before publication', async () => {
        const { script, rows, window } = await swipeRuntime([{ name: 'Ada', mes: 'First', extra: { bias: '' } }, { name: 'Ada', mes: 'Second', extra: { bias: 'Fail' } }]);
        rows.forEach(row => row.setAttribute('ch_name', 'Ada'));
        script.messageFormatting = text => { if (text === 'Fail') throw Error('Bias failed'); return text; };
        const before = window.document.body.innerHTML;
        await expect(script.renderInitialChat([{ index: 0, isUser: false }, { index: 1, isUser: false }])).rejects.toThrow('Bias failed');
        await expect(script.printMessages()).rejects.toThrow('Bias failed');
        expect(() => script.addOneMessage({ name: 'Ada', mes: 'Draft', extra: { bias: 'Fail' } }, { type: 'swipe', forceId: 0 })).toThrow('Bias failed');
        expect(window.document.body.innerHTML).toBe(before);
    });
    test.each(['initial', 'append', 'swipe', 'redraw'])('replaces failed %s avatar decoding without fetching a fallback or changing transcript', async mode => {
        const message = { name: 'Ada', mes: 'Canonical' }, { script, window, rows, request } = await swipeRuntime([message]);
        let row;
        if (mode === 'initial') { rows[0].setAttribute('ch_name', 'Ada'); await script.renderInitialChat([{ index: 0, isUser: false }]); row = rows[0]; }
        else if (mode === 'append') row = script.addOneMessage(message, { scroll: false })[0];
        else if (mode === 'swipe') { await script.printMessages(); row = script.addOneMessage({ ...message }, { type: 'swipe', forceId: 0, scroll: false })[0]; }
        else { await script.printMessages(); row = window.document.querySelector('#chat > .mes'); }
        row.querySelector('.avatar img').dispatchEvent(new window.Event('error'));
        expect(row.querySelector('.avatar img')).toBeNull();
        expect(row.querySelector('.missing-avatar[role="img"]').getAttribute('aria-label')).toBe('Missing avatar');
        expect(row.querySelector('.mes_text').textContent).toBe('Canonical');
        expect(script.chat).toEqual([message]); expect(request).not.toHaveBeenCalled();
    });
    test.each(['disposed', 'outer'])('ignores avatar errors after the owning realm becomes %s', async state => {
        const { script, window } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        const row = script.addOneMessage({ name: 'Ada', mes: 'Draft' }, { scroll: false })[0], before = row.innerHTML;
        if (state === 'disposed') window.dispatchEvent(new window.Event('pagehide')); else window.parent = {};
        row.querySelector('.avatar img').dispatchEvent(new window.Event('error'));
        expect(row.innerHTML).toBe(before);
    });
    test('renders localized source timestamps and generation timing before initial publication and on redraw without saving messages', async () => {
        const chat = [{ name: 'Ada', mes: 'Body', title: '<b>Literal title</b>', send_date: '2024-07-12T01:31:37.123', gen_started: '2024-07-12T01:31:35.000', gen_finished: '2024-07-12T01:31:37.500', extra: { api: 'custom', model: '<img src=x>', bookmark_link: 'Bookmark', token_count: 10, reasoning_duration: 1000, time_to_first_token: 500 } }];
        const canonical = JSON.stringify(chat), { script, rows, window, request } = await swipeRuntime(chat);
        rows[0].setAttribute('ch_name', 'Ada');
        await script.renderInitialChat([{ index: 0, isUser: false }]);
        const read = row => ({ timestamp: row.getAttribute('timestamp'), text: row.querySelector('.timestamp').textContent, model: row.querySelector('.timestamp').title, timer: row.querySelector('.mes_timer').textContent, detail: row.querySelector('.mes_timer').title, title: row.title, bookmark: row.getAttribute('bookmark_link') });
        const expected = { timestamp: 'July 12, 2024 1:31 AM', text: 'July 12, 2024 1:31 AM', model: 'custom - <img src=x>', timer: '2.5s', detail: 'Generation queued: 01:31:35 12 Jul 2024\nReply received: 01:31:37 12 Jul 2024\nTime to generate: 2.5 seconds\nTime to first token: 0.5 seconds\nTime to think: 1 seconds\nToken rate: 4.000 t/s', title: '<b>Literal title</b>', bookmark: 'Bookmark' };
        expect(read(rows[0])).toEqual(expected);
        expect(rows[0].querySelector('.timestamp img, .timestamp script')).toBeNull();
        await script.printMessages();
        expect(read(window.document.querySelector('#chat > .mes'))).toEqual(expected);
        expect(JSON.stringify(script.chat)).toBe(canonical);
        expect(request).not.toHaveBeenCalled();
    });
    test.each([
        ['missing', undefined, undefined, '', null],
        ['invalid', 'not a date', 'also invalid', '', null],
        ['negative', '2024-07-12T01:31:37', '2024-07-12T01:31:35', '', null],
        ['zero', '2024-07-12T01:31:35', '2024-07-12T01:31:35', '0.0s', 'Token rate: Infinity t/s'],
    ])('preserves source %s generation timing semantics and suppresses absent or invalid message dates', async (_label, gen_started, gen_finished, value, rate) => {
        const { script, window } = await swipeRuntime([{ name: 'Ada', mes: 'Body', send_date: 'invalid', gen_started, gen_finished, extra: { token_count: 5 } }]);
        await script.printMessages();
        const row = window.document.querySelector('#chat > .mes'), timer = row.querySelector('.mes_timer');
        expect(row.getAttribute('timestamp')).toBe('');
        expect(row.querySelector('.timestamp').textContent).toBe('');
        expect(timer.textContent).toBe(value);
        if (rate) expect(timer.title).toContain(rate);
        else expect(timer.getAttribute('title')).toBeNull();
    });
    test('keeps the old page when a later timestamp cannot be represented as an ISO date', async () => {
        const { script, window, rows } = await swipeRuntime([{ name: 'Ada', mes: 'First', send_date: '2024-07-12T01:31:37' }, { name: 'Ada', mes: 'Second', send_date: 1e100 }]);
        rows.forEach(row => row.setAttribute('ch_name', 'Ada'));
        const before = window.document.body.innerHTML;
        await expect(script.renderInitialChat([{ index: 0, isUser: false }, { index: 1, isUser: false }])).rejects.toThrow(RangeError);
        expect(window.document.body.innerHTML).toBe(before);
        await expect(script.printMessages()).rejects.toThrow(RangeError);
        expect(window.document.body.innerHTML).toBe(before);
    });
    test('keeps every initial message and counter intact when a later formatter or highlighter fails', async () => {
        const { script, rows, window } = await swipeRuntime([{ name: 'Ada', mes: 'First' }, { name: 'Ada', mes: 'Second' }]);
        rows.forEach(row => row.setAttribute('ch_name', 'Ada'));
        const before = window.document.body.innerHTML;
        script.messageFormatting = text => { if (text === 'Second') throw Error('Formatter failed'); return '<strong>Prepared first</strong>'; };
        await expect(script.renderInitialChat([{ index: 0, isUser: false }, { index: 1, isUser: false }])).rejects.toThrow('Formatter failed');
        expect(window.document.body.innerHTML).toBe(before);
        script.messageFormatting = () => '<pre><code>Source code</code></pre>';
        window.hljs = { highlightElement() { throw Error('Highlighter failed'); } };
        await expect(script.renderInitialChat([{ index: 0, isUser: false }])).rejects.toThrow('Highlighter failed');
        expect(window.document.body.innerHTML).toBe(before);
    });
    test('preserves initial and redrawn participant nodes when an admitted avatar is unavailable', async () => {
        const { script, rows, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'First' }, { name: 'User', is_user: true, mes: 'Second' }]);
        rows.forEach((row, index) => row.setAttribute('ch_name', index ? 'User' : 'Ada'));
        const before = window.document.body.innerHTML;
        window.__extensionThumbnailUrl = (type, file) => { if (type === 'persona') throw Error('Avatar no longer admitted'); return `https://avatars.invalid/${type}/${file}`; };
        await expect(script.renderInitialChat([{ index: 0, isUser: false }, { index: 1, isUser: true }])).rejects.toThrow('Avatar no longer admitted');
        expect(window.document.body.innerHTML).toBe(before);
        await expect(script.printMessages()).rejects.toThrow('Avatar no longer admitted');
        expect(window.document.body.innerHTML).toBe(before);
        expect(request).not.toHaveBeenCalled();
    });
    test('adds a synchronous realm jQuery text display without native writes, events or transcript mutation', async () => {
        const chat = [{ name: 'Ada', mes: 'Canonical' }], metadata = { tainted: true, nested: { keep: 'native' } };
        const { script, window, request, eventSource, flushFrames } = await swipeRuntime(chat, metadata);
        const emitted = jest.spyOn(eventSource, 'emit'), before = JSON.stringify(script.getChatSnapshot());
        const draft = { name: '<b>Reader</b>', mes: 'Draft text', is_user: true, title: 'Literal title', send_date: '2024-07-12T01:31:37', extra: { display_text: '<em>Visible draft</em>', type: 'narrator', token_count: 12, bookmark_link: 'Bookmark' } };
        const chatElement = window.document.getElementById('chat');
        Object.defineProperty(chatElement, 'scrollHeight', { value: 456 }); chatElement.scrollTop = 17;
        const added = script.addOneMessage(draft);
        expect(added).toBeInstanceOf(window.jQuery);
        expect(added.jquery).toBe(window.jQuery.fn.jquery);
        expect(added.then).toBeUndefined();
        expect(added[0].parentElement).toBe(chatElement);
        expect(added[0].querySelector('.mes_text em').textContent).toBe('Visible draft');
        expect(added[0].querySelector('.name_text').textContent).toBe('<b>Reader</b>');
        expect(added[0].querySelector('.name_text b')).toBeNull();
        expect(added[0].querySelector('.avatar img').getAttribute('src')).toBe('https://avatars.invalid/persona/reader.png');
        expect(['mesid', 'ch_name', 'is_user', 'is_system', 'force_avatar', 'type', 'bookmark_link', 'timestamp'].map(name => added.attr(name))).toEqual(['0', '<b>Reader</b>', 'true', 'false', 'false', 'narrator', 'Bookmark', 'July 12, 2024 1:31 AM']);
        expect(added.find('.tokenCounterDisplay').text()).toBe('12t');
        expect(added.attr('title')).toBe('Literal title');
        expect(chatElement.scrollTop).toBe(17); flushFrames(); expect(chatElement.scrollTop).toBe(456);
        expect(JSON.stringify(script.getChatSnapshot())).toBe(before);
        expect(script.chat).toBe(chat); expect(script.chat_metadata).toBe(metadata);
        expect(Object.isFrozen(script.chat)).toBe(true); expect(Object.isFrozen(script.chat[0])).toBe(true); expect(Object.isFrozen(metadata.nested)).toBe(true);
        expect(() => { script.chat[0].mes = 'Covert write'; }).toThrow(TypeError);
        await expect(script.saveChat()).rejects.toThrow('approved browser data access');
        expect(emitted).not.toHaveBeenCalled(); expect(request).not.toHaveBeenCalled();
        await script.printMessages();
        expect(chatElement.querySelectorAll('.mes').length).toBe(1);
        expect(chatElement.querySelector('.mes_text').textContent).toBe('Canonical');
        expect(request).not.toHaveBeenCalled();
    });
    test('publishes an approved group user row to source bindings without manufacturing DOM or events', async () => {
        const publish = jest.fn(), history = [{ name: 'Missing', mes: 'Reviewed history' }];
        const { script, window, eventSource, request } = await swipeRuntime(history, { keep: 'native' }, { liveChatEnabled: true, publish }, { characters: [], groupId: 'group', chatId: 'shared' });
        const message = { name: 'User', mes: '<strong>Approved new row</strong>', is_user: true, is_system: false, extra: { isSmallSys: false } }, metadata = { keep: 'native', tainted: true };
        const emitted = jest.spyOn(eventSource, 'emit'); publish.mockClear();
        script.appendGroupUserMessage({ messageIndex: 1, message, metadata });
        expect(script.chat).toEqual([...history, message]); expect(script.chat_metadata).toBe(metadata);
        expect(Object.isFrozen(script.chat)).toBe(true);
        expect(publish).toHaveBeenCalledWith('/script.js', 'chat', script.chat);
        expect(window.document.querySelectorAll('#chat > .mes')).toHaveLength(1);
        script.addOneMessage(script.chat[1], { forceId: 1 });
        expect(window.document.querySelector('#chat > .mes[mesid="1"] strong').textContent).toBe('Approved new row');
        expect(emitted).not.toHaveBeenCalled(); expect(request).not.toHaveBeenCalled();
        expect(() => script.appendGroupUserMessage({ messageIndex: 1, message, metadata })).toThrow('does not extend');
    });
    test('cannot publish a group user row through the source adapter without separate live-chat approval', async () => {
        const { script } = await swipeRuntime([], {}, {}, { characters: [], groupId: 'group', chatId: 'shared' });
        expect(() => script.appendGroupUserMessage({ messageIndex: 0, message: { name: 'User', mes: 'Unapproved', is_user: true, is_system: false }, metadata: {} })).toThrow('explicit live-chat approval');
        expect(script.chat).toEqual([]);
    });
    test('renders an empty-group system row in live chat without writes, textarea changes or fabricated lifecycle events', async () => {
        const history = [{ name: 'Ada', mes: 'Reviewed history' }], publish = jest.fn();
        const { script, window, request, eventSource } = await swipeRuntime(history, { tainted: false, opaque: 'Retained' }, { publish }, { characters: [{ name: 'Ada', avatar: 'ada.png' }], groupId: 'empty' });
        const emitted = jest.spyOn(eventSource, 'emit'); publish.mockClear();
        const input = window.document.createElement('textarea'); input.id = 'send_textarea'; input.value = 'Keep draft'; window.document.body.append(input);
        script.appendEmptyGroupMessage('2026-12-04T00:00:00.000Z');
        expect(script.chat).toEqual([...history, { name: 'SillyTavern System', force_avatar: 'img/five.png', is_user: false, is_system: true, send_date: '2026-12-04T00:00:00.000Z', mes: 'No one hears you. <b>Hint&#58;</b> add more members to the group!', extra: { swipeable: false, type: 'empty', isSmallSys: true } }]);
        expect(script.chat_metadata).toMatchObject({ tainted: true, opaque: 'Retained' });
        const row = window.document.querySelector('#chat > .mes[mesid="1"]');
        expect(row.querySelector('.mes_text b').textContent).toBe('Hint:'); expect(row.querySelector('.name_text').textContent).toBe('SillyTavern System');
        expect(row.getAttribute('is_system')).toBe('true'); expect(input.value).toBe('Keep draft');
        expect(publish).toHaveBeenCalledWith('/script.js', 'chat', script.chat); expect(history).toEqual([{ name: 'Ada', mes: 'Reviewed history' }]);
        expect(emitted).not.toHaveBeenCalled();
        await script.printMessages(); expect(window.document.querySelectorAll('#chat > .mes')).toHaveLength(2);
        expect(request).not.toHaveBeenCalled();
        expect(emitted.mock.calls).toEqual([['TH_REQUEST_RENDER_MESSAGE', 0], ['TH_REQUEST_RENDER_MESSAGE', 1]]);
        expect(() => { script.chat.at(-1).mes = 'Covert write'; }).toThrow(TypeError);
    });
    test.each([
        ['canonical identity', 'canonical', {}, '0', ['Original 0', 'Original 1', 'Original 2', 'Stored first']],
        ['transient defaults to last index', 'draft', {}, '2', ['Original 0', 'Original 1', 'Original 2', 'Draft']],
        ['force ID wins both insert IDs', 'draft', { forceId: 8, insertBefore: 2, insertAfter: 0 }, '8', ['Original 0', 'Draft', 'Original 1', 'Original 2']],
        ['before ID wins while after controls order', 'draft', { insertBefore: 2, insertAfter: 0 }, '1', ['Original 0', 'Draft', 'Original 1', 'Original 2']],
        ['before zero assigns negative ID', 'draft', { insertBefore: 0 }, '-1', ['Draft', 'Original 0', 'Original 1', 'Original 2']],
        ['after zero assigns next ID', 'draft', { insertAfter: 0 }, '1', ['Original 0', 'Draft', 'Original 1', 'Original 2']],
        ['negative after falls through to before placement', 'draft', { insertAfter: -2, insertBefore: 1 }, '0', ['Original 0', 'Draft', 'Original 1', 'Original 2']],
        ['negative before still controls ID', 'draft', { insertBefore: -2, insertAfter: 1 }, '-3', ['Original 0', 'Original 1', 'Draft', 'Original 2']],
        ['negative insert appends', 'draft', { insertAfter: -2 }, '-1', ['Original 0', 'Original 1', 'Original 2', 'Draft']],
        ['non-number IDs do not select insertion', 'draft', { forceId: '9', insertBefore: '1', insertAfter: '0' }, '2', ['Original 0', 'Original 1', 'Original 2', 'Draft']],
    ])('preserves source addOneMessage %s', async (_label, input, options, id, texts) => {
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Stored first' }, { name: 'Ada', mes: 'Stored second' }, { name: 'Ada', mes: 'Stored third' }]);
        const added = script.addOneMessage(input === 'canonical' ? script.chat[0] : { name: 'Ada', mes: 'Draft' }, { ...options, scroll: false, showSwipes: false });
        expect(added.attr('mesid')).toBe(id);
        expect([...window.document.querySelectorAll('#chat .mes_text')].map(node => node.textContent)).toEqual(texts);
        const mounted = [...window.document.querySelectorAll('#chat .mes')];
        expect(mounted.filter(row => row.classList.contains('last_mes'))).toEqual([mounted.at(-1)]);
        expect(window.document.querySelector('.outside').classList.contains('last_mes')).toBe(false);
        expect(request).not.toHaveBeenCalled();
    });
    test.each([{ insertBefore: 9 }, { insertAfter: 9 }, { insertAfter: 9, insertBefore: 0 }, { forceId: 0, insertAfter: 9 }])('returns a detached source row when the preferred insert target is absent: %j', async options => {
        const { script, window, rows, request } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        const added = script.addOneMessage({ name: 'Ada', mes: 'Detached' }, { ...options, showSwipes: false });
        expect(added.length).toBe(1); expect(added[0].isConnected).toBe(false);
        expect(added[0].classList.contains('last_mes')).toBe(false);
        expect(added.find('.mes_text').text()).toBe('Detached');
        expect([...window.document.querySelectorAll('#chat .mes')]).toEqual(rows);
        expect(rows[0].classList.contains('last_mes')).toBe(true);
        expect(request).not.toHaveBeenCalled();
    });
    test('uses index minus one for an empty canonical chat and keeps its collection frozen', async () => {
        const { script } = await swipeRuntime([]);
        expect(script.addOneMessage({ name: 'Ada', mes: 'Display only' }, { scroll: false }).attr('mesid')).toBe('-1');
        expect(script.chat).toEqual([]); expect(Object.isFrozen(script.chat)).toBe(true);
    });
    test.each([
        ['default', {}, true], ['disabled', { scroll: false }, false], ['after zero', { insertAfter: 0 }, true],
        ['before zero', { insertBefore: 0 }, true], ['after one', { insertAfter: 1 }, false],
        ['before one', { insertBefore: 1 }, false], ['negative append', { insertBefore: -1 }, false],
        ['truthy non-number append', { insertAfter: '0' }, false],
    ])('preserves source %s scroll gating and showSwipes opt-out', async (_label, options, scrolls) => {
        const { script, window, frames, rows } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }, { name: 'Ada', mes: 'Last' }]);
        script.addOneMessage({ name: 'Ada', mes: 'Draft' }, { ...options, showSwipes: false });
        expect(frames.size > 0).toBe(scrolls);
        expect(rows.every(row => !row.classList.contains('fade'))).toBe(true);
        expect(window.document.body.classList.contains('hideAllSwipeButtons')).toBe(true);
        script.addOneMessage({ name: 'Ada', mes: 'Another' }, { scroll: false });
        expect(window.document.body.classList.contains('hideAllSwipeButtons')).toBe(false);
        expect(rows.every(row => row.classList.contains('fade'))).toBe(true);
    });
    test('coalesces successive default scrolls into the last animation frame', async () => {
        const { script, window, frames, flushFrames } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        const chat = window.document.getElementById('chat'); Object.defineProperty(chat, 'scrollHeight', { value: 789 });
        script.addOneMessage({ name: 'Ada', mes: 'First' }); script.addOneMessage({ name: 'Ada', mes: 'Second' });
        expect(frames.size).toBe(1); expect(window.cancelAnimationFrame).toHaveBeenCalledWith(1);
        flushFrames(); expect(chat.scrollTop).toBe(789);
    });
    test('shares source scrolling between direct calls, appends and redraws and cancels animation frame zero', async () => {
        const { script, window, frames, flushFrames, request } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        const chat = window.document.getElementById('chat'); Object.defineProperty(chat, 'scrollHeight', { value: 789 }); chat.scrollTop = 17;
        window.requestAnimationFrame.mockImplementation(callback => { frames.set(0, callback); return 0; });
        script.scrollChatToBottom({ waitForFrame: true });
        script.addOneMessage({ name: 'Ada', mes: 'Display only' });
        expect(window.cancelAnimationFrame).toHaveBeenCalledWith(0); expect(frames.size).toBe(1); expect(chat.scrollTop).toBe(17);
        script.scrollChatToBottom(); expect(chat.scrollTop).toBe(789); expect(frames.size).toBe(0);
        chat.scrollTop = 19; await script.printMessages(); expect(chat.scrollTop).toBe(19);
        flushFrames(); expect(chat.scrollTop).toBe(789); expect(request).not.toHaveBeenCalled(); expect(script.chat).toHaveLength(1);
    });
    test('preserves the scroll position when source auto scrolling is disabled for every display entry point', async () => {
        const { script, window, frames, request } = await swipeRuntime([{ name: 'Ada', mes: 'Keep' }], {}, {
            getChatScrollSetting: () => false,
        });
        const chat = window.document.getElementById('chat'); Object.defineProperty(chat, 'scrollHeight', { value: 789 }); chat.scrollTop = 17;
        script.scrollChatToBottom(); script.scrollChatToBottom({ waitForFrame: true });
        script.addOneMessage({ name: 'Ada', mes: 'Display only' }); await script.printMessages();
        expect(chat.scrollTop).toBe(17); expect(frames.size).toBe(0); expect(request).not.toHaveBeenCalled();
    });
    test('falls back to the bottom for an empty waifu display and fences pending scrolls after replacement or disposal', async () => {
        const { script, window, frames, flushFrames } = await swipeRuntime([], {}, {
            getChatScrollSetting: () => true,
        });
        const chat = window.document.getElementById('chat'); Object.defineProperty(chat, 'scrollHeight', { value: 500 }); chat.scrollTop = 17;
        script.scrollChatToBottom(); expect(chat.scrollTop).toBe(500);
        chat.scrollTop = 19; script.scrollChatToBottom({ waitForFrame: true });
        chat.replaceWith(window.document.createElement('div')); flushFrames(); expect(chat.scrollTop).toBe(19);
        window.document.body.append(chat); script.scrollChatToBottom({ waitForFrame: true });
        window.dispatchEvent(new window.Event('pagehide')); expect(frames.size).toBe(0);
        expect(() => script.scrollChatToBottom()).toThrow('scrollChatToBottom'); expect(chat.scrollTop).toBe(19);
    });
    test('rejects direct source scrolling outside a bound isolated chat and ignores a pending frame moved into an outer realm', async () => {
        const { script, window, request, flushFrames } = await swipeRuntime([{ name: 'Ada', mes: 'Keep' }]);
        const chat = window.document.getElementById('chat'); Object.defineProperty(chat, 'scrollHeight', { value: 500 }); chat.scrollTop = 17;
        script.scrollChatToBottom({ waitForFrame: true }); window.parent = {};
        flushFrames(); expect(chat.scrollTop).toBe(17);
        expect(() => script.scrollChatToBottom()).toThrow('scrollChatToBottom'); expect(request).not.toHaveBeenCalled();
        expect(() => runtime().script.scrollChatToBottom()).toThrow('standalone native scrolling is not bound');
    });
    test('counts complete media immediately and excludes avatars and images outside message blocks from media scrolling', async () => {
        const { script, window, chat, frames, flushFrames, request, timers } = await mediaScrollRuntime('<img><img>');
        chat.prepend(window.document.createElement('img'));
        for (const image of chat.querySelectorAll('.mes_block img')) Object.defineProperty(image, 'complete', { value: true });
        script.scrollOnMediaLoad(); expect(chat.scrollTop).toBe(17); expect(frames.size).toBe(1);
        flushFrames(); expect(chat.scrollTop).toBe(789); expect(timers.size).toBe(0); expect(request).not.toHaveBeenCalled();
    });
    test('waits for source load/error events from all pending media before scrolling and removes completed listeners', async () => {
        const { script, window, chat, frames, flushFrames, timers, request } = await mediaScrollRuntime('<img><img>');
        const [first, second] = chat.querySelectorAll('img');
        script.scrollOnMediaLoad(); first.dispatchEvent(new window.Event('load'));
        expect(frames.size).toBe(0); expect(chat.scrollTop).toBe(17);
        second.dispatchEvent(new window.Event('error')); expect(frames.size).toBe(1);
        flushFrames(); expect(chat.scrollTop).toBe(789); expect(timers.size).toBe(0);
        chat.scrollTop = 19; first.dispatchEvent(new window.Event('load')); second.dispatchEvent(new window.Event('error'));
        expect(frames.size).toBe(0); expect(chat.scrollTop).toBe(19); expect(request).not.toHaveBeenCalled();
    });
    test('retains source event counting when one image emits both load and error before another image loads', async () => {
        const { script, window, chat, frames, flushFrames } = await mediaScrollRuntime('<img><img>');
        const first = chat.querySelector('img'); script.scrollOnMediaLoad();
        first.dispatchEvent(new window.Event('load')); expect(frames.size).toBe(0);
        first.dispatchEvent(new window.Event('error')); expect(frames.size).toBe(1);
        flushFrames(); expect(chat.scrollTop).toBe(789);
    });
    test.each([[1000, 789], [1001, 17]])('applies the inclusive source media scroll deadline at %i ms', async (elapsed, expected) => {
        const { script, window, chat, frames, flushFrames, timers } = await mediaScrollRuntime();
        const now = jest.spyOn(Date, 'now').mockReturnValue(100);
        try {
            script.scrollOnMediaLoad(); now.mockReturnValue(100 + elapsed);
            chat.querySelector('img').dispatchEvent(new window.Event('error')); flushFrames();
            expect(chat.scrollTop).toBe(expected); expect(frames.size).toBe(0); expect(timers.size).toBe(0);
        } finally { now.mockRestore(); }
    });
    test('cleans expired media listeners and does not scroll for an empty or disabled media display', async () => {
        const expired = await mediaScrollRuntime(); expired.script.scrollOnMediaLoad(); expired.runDelay(1001);
        expired.chat.querySelector('img').dispatchEvent(new expired.window.Event('load'));
        expect(expired.frames.size).toBe(0); expect(expired.chat.scrollTop).toBe(17);
        const empty = await mediaScrollRuntime('No media'); empty.script.scrollOnMediaLoad();
        expect(empty.frames.size).toBe(0); expect(empty.timers.size).toBe(0); expect(empty.chat.scrollTop).toBe(17);
        const disabled = await mediaScrollRuntime('<img>', { getChatScrollSetting: () => false });
        disabled.script.scrollOnMediaLoad(); disabled.chat.querySelector('img').dispatchEvent(new disabled.window.Event('load'));
        expect(disabled.frames.size).toBe(0); expect(disabled.chat.scrollTop).toBe(17); expect(disabled.timers.size).toBe(0);
    });
    test.each(['pagehide', 'freeze', 'replacement', 'outer realm'])('fences source media events after %s', async change => {
        const { script, window, chat, frames, flushFrames, timers } = await mediaScrollRuntime();
        script.scrollOnMediaLoad();
        if (change === 'replacement') { const next = window.document.createElement('div'); next.id = 'chat'; chat.replaceWith(next); }
        else if (change === 'outer realm') window.parent = {};
        else window.dispatchEvent(new window.Event(change));
        chat.querySelector('img').dispatchEvent(new window.Event('load')); flushFrames();
        expect(chat.scrollTop).toBe(17); expect(frames.size).toBe(0); expect(timers.size).toBe(0);
        if (change !== 'replacement') expect(() => script.scrollOnMediaLoad()).toThrow('scrollOnMediaLoad');
    });
    test('starts source media watching 200 ms after redraw and cancels a later redraw delay on disposal', async () => {
        const { script, window, chat, frames, flushFrames, timers, runDelay, request } = await mediaScrollRuntime();
        await script.printMessages(); flushFrames(); chat.scrollTop = 19;
        const image = chat.querySelector('.mes_block img'); image.dispatchEvent(new window.Event('load'));
        expect(frames.size).toBe(0); expect(chat.scrollTop).toBe(19);
        runDelay(200); image.dispatchEvent(new window.Event('error'));
        expect(chat.scrollTop).toBe(19); flushFrames(); expect(chat.scrollTop).toBe(789); expect(timers.size).toBe(0);
        await script.printMessages(); flushFrames(); chat.scrollTop = 23;
        window.dispatchEvent(new window.Event('pagehide')); runDelay(200);
        chat.querySelector('.mes_block img').dispatchEvent(new window.Event('load')); flushFrames();
        expect(chat.scrollTop).toBe(23); expect(timers.size).toBe(0); expect(request).not.toHaveBeenCalled();
    });
    test('does not start a delayed media scan against a replaced chat', async () => {
        const { script, window, chat, flushFrames, timers, runDelay } = await mediaScrollRuntime();
        await script.printMessages(); flushFrames(); chat.scrollTop = 19;
        const next = window.document.createElement('div'); next.id = 'chat'; next.innerHTML = '<div class="mes_block"><img></div>'; next.scrollTop = 23;
        chat.replaceWith(next); runDelay(200);
        next.querySelector('img').dispatchEvent(new window.Event('load')); flushFrames();
        expect(chat.scrollTop).toBe(19); expect(next.scrollTop).toBe(23); expect(timers.size).toBe(0);
    });
    test('updates a detached source template without insertion, swipe defaults, scrolling or canonical writes', async () => {
        const { script, window, request, frames } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        try {
            const before = window.document.body.innerHTML, canonical = JSON.stringify(script.chat);
            const row = script.updateMessageElement(script.chat[0]);
            expect(row).toBeInstanceOf(window.jQuery); expect(row[0].isConnected).toBe(false);
            expect(row.attr('mesid')).toBe('0'); expect(row.find('.mes_text').text()).toBe('Canonical');
            expect(row.hasClass('last_mes')).toBe(false); expect(window.document.body.innerHTML).toBe(before);
            expect(JSON.stringify(script.chat)).toBe(canonical); expect(frames.size).toBe(0); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('direct source updates retain supplied row identity, listeners and last marker without selecting a swipe', async () => {
        const { script, window, request, frames } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        try {
            const row = script.updateMessageElement(script.chat[0]); row.addClass('last_mes').appendTo(window.document.getElementById('chat'));
            const text = row.find('.mes_text')[0], child = window.document.createElement('button'), listener = jest.fn();
            row.find('.mes_block').append(child); child.addEventListener('click', listener);
            const draft = { name: 'New participant', mes: '<strong>Updated</strong>', extra: { bias: 'Bias' } }, before = JSON.stringify(draft);
            expect(script.updateMessageElement(draft, { messageId: 9, messageElement: row })).toBe(row);
            expect(row.find('.mes_text')[0]).toBe(text); expect(text.querySelector('strong').textContent).toBe('Updated');
            expect(row.find('.name_text').text()).toBe('New participant'); expect(row.attr('mesid')).toBe('9');
            expect(row.hasClass('last_mes')).toBe(true); expect(row.find('.mes_bias').text()).toBe('Bias');
            child.dispatchEvent(new window.Event('click')); expect(listener).toHaveBeenCalledTimes(1);
            expect(JSON.stringify(draft)).toBe(before); expect(script.chat[0].mes).toBe('Canonical');
            expect(frames.size).toBe(0); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each(['format', 'highlight', 'avatar'])('keeps a supplied direct-update row unchanged on %s failure', async failure => {
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        try {
            const row = script.updateMessageElement(script.chat[0]), before = row[0].outerHTML;
            if (failure === 'format') script.messageFormatting = () => { throw Error('Refused'); };
            if (failure === 'highlight') { script.messageFormatting = () => '<pre><code>code</code></pre>'; window.hljs = { highlightElement() { throw Error('Refused'); } }; }
            if (failure === 'avatar') window.__extensionAvatarUrl = () => { throw Error('Refused'); };
            expect(() => script.updateMessageElement({ name: 'Draft', mes: 'Draft', force_avatar: 'owned.png' }, { messageElement: row })).toThrow('Refused');
            expect(row[0].outerHTML).toBe(before); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('direct updates honor empty selections and reject foreign rows and retired realms before reading input', async () => {
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        const unsafe = new Proxy({}, { get() { throw Error('Unexpected input read'); } });
        try {
            const empty = window.$();
            expect(script.updateMessageElement(script.chat[0], { messageElement: empty })).toBe(empty); expect(empty.length).toBe(0);
            const foreign = parseHTML('<html><body><div></div></body></html>').document.querySelector('div');
            expect(() => script.updateMessageElement(unsafe, { messageElement: window.$(foreign) })).toThrow('owning browser document');
            window.dispatchEvent(new window.Event('pagehide'));
            expect(() => script.updateMessageElement(unsafe)).toThrow('isolated browser chat context');
            expect(() => script.addOneMessage(unsafe)).toThrow('isolated browser chat context');
            expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
        expect(() => runtime().script.updateMessageElement(unsafe)).toThrow('upstream chat DOM');
    });
    test('direct updates forward media scroll behavior and replace stale attachments on an existing row', async () => {
        const seen = [], { script, window } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }], {}, { browserMedia: (_window, host) => {
            const media = installMedia(_window, host);
            return { ...media, appendMediaToMessage: (message, target, scrollBehavior) => { seen.push(scrollBehavior); return media.appendMediaToMessage(message, target, scrollBehavior); } };
        } });
        try {
            const row = script.updateMessageElement({ name: 'Ada', mes: 'File', extra: { files: [{ name: 'document.txt', size: 12 }] } }, { adjustMediaScroll: 'keep' });
            expect(row.find('.mes_file_name').text()).toBe('document.txt'); expect(seen).toEqual(['keep']);
            script.updateMessageElement({ name: 'Ada', mes: 'No file' }, { messageElement: row });
            expect(row.find('.mes_file_wrapper').children().length).toBe(0); expect(seen).toEqual(['keep', 'none']);
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each([undefined, '', '<strong>Display override</strong>'])('redraws source message blocks with nullish display selection %s and canonical reasoning', async displayText => {
        const { script, window, request, frames, eventSource } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical', extra: { reasoning: 'Stored reasoning' } }]);
        try {
            const row = script.updateMessageElement(script.chat[0]).appendTo(window.document.getElementById('chat'));
            const root = row[0], text = row.find('.mes_text')[0], listener = jest.fn(), rendered = jest.fn();
            root.addEventListener('probe', listener); eventSource.on('character_message_rendered', rendered);
            const input = { name: 'Projection', mes: '<em>Raw projection</em>', extra: { display_text: displayText, reasoning: 'Must not replace canonical reasoning' } }, before = JSON.stringify(input);
            expect(script.updateMessageBlock(0, input)).toBeUndefined();
            expect(row[0]).toBe(root); expect(row.find('.mes_text')[0]).toBe(text);
            expect(text.innerHTML).toBe(displayText ?? '<em>Raw projection</em>');
            expect(row.find('.mes_reasoning').text()).toBe('Stored reasoning'); expect(row.find('.name_text').text()).toBe('Ada');
            root.dispatchEvent(new window.Event('probe')); expect(listener).toHaveBeenCalledTimes(1);
            expect(script.chat[0].mes).toBe('Canonical'); expect(JSON.stringify(input)).toBe(before);
            expect(rendered).not.toHaveBeenCalled(); expect(request).not.toHaveBeenCalled(); expect(frames.size).toBe(0);
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('source block refresh can retain text while refreshing reasoning and replacing or clearing attachments', async () => {
        const seen = [], { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical', extra: { reasoning: 'Canonical thought' } }], {}, { browserMedia: (_window, host) => {
            const media = installMedia(_window, host);
            return { ...media, appendMediaToMessage: (message, target, scroll) => { seen.push(scroll); return media.appendMediaToMessage(message, target, scroll); } };
        } });
        try {
            window.document.getElementById('chat').replaceChildren();
            const row = script.updateMessageElement(script.chat[0]).appendTo(window.document.getElementById('chat')), text = row.find('.mes_text')[0];
            seen.length = 0;
            text.innerHTML = '<em>Retained extension text</em>'; row.find('.mes_reasoning').text('Stale thought');
            const input = { name: 'Projection', mes: 'Unused', extra: { files: [{ name: 'block.txt', size: 12 }] } };
            expect(script.updateMessageBlock(0, input, { rerenderMessage: false })).toBeUndefined();
            expect(text.innerHTML).toBe('<em>Retained extension text</em>'); expect(row.find('.mes_reasoning').text()).toBe('Canonical thought');
            expect(row.find('.mes_file_name').text()).toBe('block.txt'); expect(seen).toEqual(['adjust']);
            script.updateMessageBlock(0, { name: 'Ada', mes: 'Cleared' });
            expect(row.find('.mes_file_wrapper').children().length).toBe(0); expect(seen).toEqual(['adjust', 'adjust']);
            expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each(['format', 'highlight', 'media'])('retains mounted source block on preparation %s failure', async failure => {
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        try {
            const row = script.updateMessageElement(script.chat[0]).appendTo(window.document.getElementById('chat')), before = row[0].outerHTML;
            const input = { name: 'Projection', mes: 'New body' };
            if (failure === 'format') script.messageFormatting = () => { throw Error('Refused'); };
            if (failure === 'highlight') { script.messageFormatting = () => '<pre><code>source</code></pre>'; window.hljs = { highlightElement() { throw Error('Refused'); } }; }
            if (failure === 'media') input.extra = { image: 'unbound.png' };
            expect(() => script.updateMessageBlock(0, input)).toThrow(failure === 'media' ? 'media' : 'Refused');
            expect(row[0].outerHTML).toBe(before); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each(['pagehide', 'freeze', 'outer realm', 'missing jquery'])('fences source block input after %s', async change => {
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        const unsafe = new Proxy({}, { get() { throw Error('Unexpected input read'); } });
        try {
            if (change === 'outer realm') window.parent = {};
            else if (change === 'missing jquery') window.jQuery = undefined;
            else window.dispatchEvent(new window.Event(change));
            expect(() => script.updateMessageBlock(0, unsafe)).toThrow('updateMessageBlock'); expect(request).not.toHaveBeenCalled();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('missing source block never reads input, and native source block redraw is explicitly unsupported', async () => {
        const { script, window, request } = await swipeRuntime([]);
        const unsafe = new Proxy({}, { get() { throw Error('Unexpected input read'); } });
        try { expect(script.updateMessageBlock(999, unsafe)).toBeUndefined(); expect(request).not.toHaveBeenCalled(); }
        finally { window.dispatchEvent(new window.Event('pagehide')); }
        expect(() => runtime().script.updateMessageBlock(0, unsafe)).toThrow('upstream chat DOM');
    });
    test('hidden-message and read-only checkpoint indicators track row projection without navigation or stale links', async () => {
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        try {
            const row = script.updateMessageElement(script.chat[0]);
            expect(row.find('.mes_ghost')[0].hidden).toBe(true); expect(row.find('.mes_bookmark')[0].hidden).toBe(true);
            script.updateMessageElement({ name: 'Ada', mes: 'Hidden', is_system: true, extra: { bookmark_link: '<b>Literal checkpoint</b>' } }, { messageElement: row });
            const ghost = row.find('.mes_ghost')[0], flag = row.find('.mes_bookmark')[0];
            expect(ghost.hidden).toBe(false); expect(ghost.title).toBe('This message is invisible for the AI');
            expect(flag.hidden).toBe(false); expect(flag.title).toBe('Checkpoint\n<b>Literal checkpoint</b>'); expect(flag.querySelector('b')).toBeNull();
            expect(flag.getAttribute('role')).toBe('img'); flag.click(); expect(request).not.toHaveBeenCalled();
            script.updateMessageElement({ name: 'Ada', mes: 'Visible' }, { messageElement: row });
            expect(ghost.hidden).toBe(true); expect(flag.hidden).toBe(true); expect(flag.title).toBe(''); expect(row.attr('bookmark_link')).toBeUndefined();
        } finally { window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each(['character', 'group'].flatMap(kind => ['print', 'initial'].map(render => [kind, render])))('mounted %s checkpoint navigates once through the reviewed chat bridge after %s rendering', async (kind, render) => {
        let finish;
        const pending = new Promise(resolve => { finish = resolve; }), diagnostic = jest.fn();
        const selection = { characters: [{ name: 'Ada', avatar: 'ada.png' }], ...(kind === 'group' ? { groupId: 'team' } : { characterId: 0 }), chatId: 'current' };
        const f = await swipeRuntime([{ name: 'Ada', mes: 'Saved', extra: { bookmark_link: 'Literal checkpoint' } }], {}, { browserDataEnabled: true, isManagedBrowserActive: () => true, diagnostic }, selection);
        try {
            if (render === 'initial') {
                f.window.document.getElementById('chat').innerHTML = '<div class="mes" mesid="0" ch_name="Ada"><div class="mes_text">Saved</div></div>';
                await f.script.renderInitialChat([{ index: 0, isUser: false }]);
            } else await f.script.printMessages();
            f.request.mockImplementation(() => pending);
            const flag = f.window.document.querySelector('#chat .mes_bookmark');
            expect(flag.getAttribute('role')).toBe('button'); expect(flag.getAttribute('tabindex')).toBe('0');
            flag.click(); flag.click();
            expect(f.request.mock.calls).toEqual([['chats.select', { ...(kind === 'group' ? { groupId: 'team' } : { index: 0, avatar: 'ada.png' }), chatId: 'Literal checkpoint' }]]);
            expect(flag.getAttribute('aria-disabled')).toBe('true');
            finish({ fresh: true, requiresReview: true, selectRevision: 'new', chatId: 'Literal checkpoint', ...(kind === 'group' ? { groupId: 'team' } : { avatar: 'ada.png' }) });
            await new Promise(resolve => setImmediate(resolve));
            expect(diagnostic).not.toHaveBeenCalled(); flag.click(); expect(f.request).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['pagehide', 'inactive', 'detached', 'renumbered', 'changed link', 'shift'])('checkpoint controls do not navigate a %s message', async change => {
        let active = true;
        const diagnostic = jest.fn(), f = await swipeRuntime([{ name: 'Ada', mes: 'Saved', extra: { bookmark_link: 'Checkpoint' } }], {}, { browserDataEnabled: true, isManagedBrowserActive: () => active, diagnostic });
        try {
            await f.script.printMessages();
            const row = f.window.document.querySelector('#chat > .mes'), flag = row.querySelector('.mes_bookmark');
            if (change === 'pagehide') f.window.dispatchEvent(new f.window.Event('pagehide'));
            if (change === 'inactive') active = false;
            if (change === 'detached') row.remove();
            if (change === 'renumbered') row.setAttribute('mesid', '1');
            if (change === 'changed link') row.setAttribute('bookmark_link', 'Not the saved checkpoint');
            const event = new f.window.Event('click'); if (change === 'shift') event.shiftKey = true;
            flag.dispatchEvent(event); await new Promise(resolve => setImmediate(resolve));
            expect(f.request).not.toHaveBeenCalled();
            if (change !== 'shift') expect(diagnostic).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('checkpoint keyboard activation uses the current canonical row, while projection-only rows stay inert', async () => {
        const f = await swipeRuntime([{ name: 'Ada', mes: 'Saved', extra: { bookmark_link: 'Checkpoint' } }], {}, { browserDataEnabled: true, isManagedBrowserActive: () => true });
        try {
            await f.script.printMessages();
            const flag = f.window.document.querySelector('#chat .mes_bookmark');
            f.request.mockResolvedValue({ fresh: true, requiresReview: true, avatar: 'ada.png', selectRevision: 'new', chatId: 'Checkpoint' });
            const event = new f.window.Event('keydown'); event.key = 'Enter'; flag.dispatchEvent(event);
            await new Promise(resolve => setImmediate(resolve));
            expect(f.request).toHaveBeenCalledTimes(1);
            const projected = f.script.updateMessageElement({ name: 'Guest', mes: 'Projection', extra: { bookmark_link: 'Unreviewed' } }, { messageId: 0 });
            projected.appendTo(f.window.document.getElementById('chat')); projected.find('.mes_bookmark')[0].click();
            expect(projected.find('.mes_bookmark')[0].getAttribute('role')).toBe('img'); expect(f.request).toHaveBeenCalledTimes(1);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['character', 'group'].flatMap(kind => ['print', 'initial'].map(render => [kind, render])))('mounted %s branch button dispatches once after %s rendering', async (kind, render) => {
        const diagnostic = jest.fn(), branchChat = jest.fn(() => new Promise(() => {}));
        const selection = { characters: [{ name: 'Ada', avatar: 'ada.png' }], ...(kind === 'group' ? { groupId: 'team' } : { characterId: 0 }), chatId: 'current' };
        const f = await swipeRuntime([{ name: 'Ada', mes: 'Saved' }], {}, { browserDataEnabled: true, isManagedBrowserActive: () => true, branchChat, diagnostic }, selection);
        try {
            if (render === 'initial') {
                f.window.document.getElementById('chat').innerHTML = '<div class="mes" mesid="0" ch_name="Ada"><div class="mes_text">Saved</div></div>';
                await f.script.renderInitialChat([{ index: 0, isUser: false }]);
            } else await f.script.printMessages();
            const branch = f.window.document.querySelector('#chat .mes_create_branch');
            expect(branch.hidden).toBe(false); branch.click(); branch.click();
            expect(branchChat.mock.calls).toEqual([[0]]); expect(branch.disabled).toBe(true);
            const projected = f.script.updateMessageElement({ name: 'Guest', mes: 'Projection' }, { messageId: 0 });
            projected.appendTo(f.window.document.getElementById('chat'));
            const projectedButton = projected.find('.mes_create_branch')[0];
            expect(projectedButton.hidden).toBe(true); projectedButton.click();
            expect(branchChat).toHaveBeenCalledTimes(1); expect(diagnostic).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['pagehide', 'freeze', 'inactive', 'detached', 'renumbered', 'failure'])('branch buttons reject %s without replaying', async change => {
        let active = true;
        const diagnostic = jest.fn(), branchChat = jest.fn(async () => { throw Error('Unknown branch publication'); });
        const f = await swipeRuntime([{ name: 'Ada', mes: 'Saved' }], {}, { browserDataEnabled: true, isManagedBrowserActive: () => active, branchChat, diagnostic }, { characters: [{ name: 'Ada', avatar: 'ada.png' }], characterId: 0, chatId: 'current' });
        try {
            await f.script.printMessages();
            const row = f.window.document.querySelector('#chat > .mes'), branch = row.querySelector('.mes_create_branch');
            if (change === 'pagehide' || change === 'freeze') f.window.dispatchEvent(new f.window.Event(change));
            if (change === 'inactive') active = false;
            if (change === 'detached') row.remove();
            if (change === 'renumbered') row.setAttribute('mesid', '1');
            branch.click(); await new Promise(resolve => setImmediate(resolve));
            expect(branchChat).toHaveBeenCalledTimes(change === 'failure' ? 1 : 0);
            expect(diagnostic).toHaveBeenCalledTimes(1);
            if (change === 'failure') { branch.click(); expect(branchChat).toHaveBeenCalledTimes(1); }
            expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([false, true])('branch creation is unavailable for temporary display with data approval=%s', async data => {
        const branchChat = jest.fn(), f = await swipeRuntime([{ name: 'Assistant', mes: 'Temporary' }], {}, { browserDataEnabled: data, branchChat }, { characters: [], temporary: true });
        try {
            await f.script.printMessages();
            const branch = f.window.document.querySelector('#chat .mes_create_branch');
            if (data) { expect(branch.hidden).toBe(true); branch.click(); } else expect(branch).toBeNull();
            expect(branchChat).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['character', 'group'].flatMap(kind => ['button', 'shift'].map(control => [kind, control])))('mounted %s checkpoint %s prompts once, cancels and publishes an empty confirmed suggestion', async (kind, control) => {
        let answer;
        const callGenericPopup = jest.fn(() => new Promise(resolve => { answer = resolve; })), createCheckpoint = jest.fn(() => new Promise(() => {}));
        const getPastCharacterChats = jest.fn(async () => [{ file_name: 'current - Checkpoint #1.jsonl' }]);
        const diagnostic = jest.fn(), f = await swipeRuntime([{ name: 'Ada', mes: 'Saved', extra: { bookmark_link: 'Old child' } }], {}, {
            browserDataEnabled: true, isManagedBrowserActive: () => true, createCheckpoint, diagnostic,
            popup: { POPUP_TYPE: { INPUT: 3 }, callGenericPopup }, browserHistory: { getPastCharacterChats },
            getSourceGroups: () => [{ id: 'team', chats: ['current', 'current - Checkpoint #1'] }],
        }, { characters: [{ name: 'Ada', avatar: 'ada.png' }], ...(kind === 'group' ? { groupId: 'team' } : { characterId: 0 }), chatId: 'current' });
        try {
            await f.script.printMessages();
            const button = f.window.document.querySelector('.mes_create_bookmark'), flag = f.window.document.querySelector('.mes_bookmark');
            const click = () => { if (control === 'button') button.click(); else { const event = new f.window.Event('click'); event.shiftKey = true; flag.dispatchEvent(event); } };
            click(); click(); await new Promise(resolve => setImmediate(resolve));
            expect(callGenericPopup).toHaveBeenCalledTimes(1);
            expect(callGenericPopup.mock.calls[0][0].textContent).toContain('currently existing checkpoint will be unlinked');
            expect(callGenericPopup.mock.calls[0].slice(1, 3)).toEqual([3, 'current - Checkpoint #2']);
            answer(kind === 'group' ? false : null); await new Promise(resolve => setImmediate(resolve));
            expect(createCheckpoint).not.toHaveBeenCalled(); expect(button.disabled).toBe(false);
            click(); await new Promise(resolve => setImmediate(resolve)); answer(''); await new Promise(resolve => setImmediate(resolve));
            expect(createCheckpoint.mock.calls).toEqual([[0, 'current - Checkpoint #2']]);
            click(); expect(callGenericPopup).toHaveBeenCalledTimes(2); expect(button.disabled).toBe(true);
            expect(f.script.chat[0].extra.bookmark_link).toBe('Old child'); expect(f.request).not.toHaveBeenCalled(); expect(diagnostic).not.toHaveBeenCalled();
            expect(getPastCharacterChats).toHaveBeenCalledTimes(kind === 'group' ? 0 : 2);
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each(['retired', 'detached', 'renumbered', 'redrawn', 'clear', 'pagehide', 'failure', 'literal'])('checkpoint confirmation fences %s and never replays an uncertain write', async change => {
        let active = true, answer;
        const diagnostic = jest.fn(), createCheckpoint = jest.fn(async () => { if (change === 'failure') throw Error('Unknown publication'); });
        const callGenericPopup = jest.fn(() => new Promise(resolve => { answer = resolve; }));
        const f = await swipeRuntime([{ name: 'Ada', mes: 'Saved' }], {}, {
            browserDataEnabled: true, isManagedBrowserActive: () => active, createCheckpoint, diagnostic,
            browserHistory: { getPastCharacterChats: async () => [] }, popup: { POPUP_TYPE: { INPUT: 3 }, callGenericPopup },
        }, { characters: [{ name: 'Ada', avatar: 'ada.png' }], characterId: 0, chatId: 'current' });
        try {
            await f.script.printMessages();
            const row = f.window.document.querySelector('#chat > .mes'), button = row.querySelector('.mes_create_bookmark');
            button.click(); await new Promise(resolve => setImmediate(resolve));
            expect(callGenericPopup.mock.calls[0][0].textContent).not.toContain('currently existing');
            if (change === 'retired') active = false;
            if (change === 'detached') row.remove();
            if (change === 'renumbered') row.setAttribute('mesid', '1');
            if (change === 'redrawn') await f.script.printMessages();
            if (change === 'clear') f.script.clearChat();
            if (change === 'pagehide') f.window.dispatchEvent(new f.window.Event('pagehide'));
            const name = 'Literal {{user}} | /setglobalvar key=controlled changed';
            answer(name); await new Promise(resolve => setImmediate(resolve));
            expect(createCheckpoint.mock.calls).toEqual(['literal', 'failure'].includes(change) ? [[0, name]] : []);
            expect(diagnostic).toHaveBeenCalledTimes(change === 'literal' ? 0 : 1);
            if (change === 'failure') { button.click(); expect(callGenericPopup).toHaveBeenCalledTimes(1); }
            expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test.each([false, true])('checkpoint controls exclude projections and temporary chats with data=%s', async data => {
        const createCheckpoint = jest.fn(), f = await swipeRuntime([{ name: 'Assistant', mes: 'Temporary' }], {}, { browserDataEnabled: data, createCheckpoint }, { characters: [], temporary: true });
        try {
            await f.script.printMessages();
            const button = f.window.document.querySelector('.mes_create_bookmark');
            if (data) { expect(button.hidden).toBe(true); button.click(); } else expect(button).toBeNull();
            const projected = f.script.updateMessageElement({ name: 'Guest', mes: 'Projection' }, { messageId: 0 });
            projected.appendTo(f.window.document.getElementById('chat'));
            const projectedButton = projected.find('.mes_create_bookmark')[0];
            if (data) { expect(projectedButton.hidden).toBe(true); projectedButton.click(); } else expect(projectedButton).toBeUndefined();
            expect(createCheckpoint).not.toHaveBeenCalled(); expect(f.request).not.toHaveBeenCalled();
        } finally { f.window.dispatchEvent(new f.window.Event('pagehide')); }
    });
    test('updates a swipe in place while preserving root and unrelated child listeners and caller-owned defaults', async () => {
        const { script, window, rows, request } = await swipeRuntime([{ name: 'Ada', mes: 'First' }, { name: 'Ada', mes: 'Last' }]);
        await script.printMessages();
        const root = window.document.querySelector('#chat .mes'), text = root.querySelector('.mes_text'), avatar = root.querySelector('.avatar img');
        const custom = window.document.createElement('button'); custom.textContent = 'Extension child'; root.querySelector('.mes_block').append(custom);
        const rootListener = jest.fn(), childListener = jest.fn();
        window.$(root).on('consumer-event', rootListener); custom.addEventListener('click', childListener);
        const before = JSON.stringify(script.getChatSnapshot());
        const draft = { name: 'Reader', is_user: true, mes: '<strong>Continued user text</strong>', force_avatar: 'owned.png', extra: { type: 'continued' } };
        const changed = script.addOneMessage(draft, { type: 'swipe', forceId: 0, scroll: false, showSwipes: false });
        expect(changed).toBeInstanceOf(window.jQuery); expect(changed[0]).toBe(root);
        expect(root.querySelector('.mes_text')).toBe(text); expect(root.querySelector('.avatar img')).toBe(avatar);
        expect(text.querySelector('strong').textContent).toBe('Continued user text');
        expect(avatar.getAttribute('src')).toBe('owned.png'); expect(root.getAttribute('ch_name')).toBe('Reader');
        expect(root.getAttribute('swipeid')).toBe('0'); expect(root.getAttribute('is_user')).toBe('true');
        expect(root.getAttribute('type')).toBe('continued'); expect(root.querySelector('.name_text').textContent).toBe('Reader');
        expect(root.querySelector('.swipes-counter').textContent).toBe('1\u200b/\u200b1');
        expect(root.contains(custom)).toBe(true); expect(custom.textContent).toBe('Extension child');
        changed.trigger('consumer-event'); custom.dispatchEvent(new window.Event('click'));
        expect(rootListener).toHaveBeenCalledTimes(1); expect(childListener).toHaveBeenCalledTimes(1);
        expect(draft.swipe_id).toBe(0); expect(draft.swipes).toEqual([draft.mes]);
        expect([...window.document.querySelectorAll('#chat .mes')].map(row => row.classList.contains('last_mes'))).toEqual([false, true]);
        expect(JSON.stringify(script.getChatSnapshot())).toBe(before); expect(request).not.toHaveBeenCalled();
        expect(rows.every(row => !row.isConnected)).toBe(true);
    });
    test('keeps explicit swipe selections and returns empty realm jQuery for a missing swipe target', async () => {
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        const draft = { name: 'Ada', mes: 'Selected', swipe_id: 1, swipes: ['First', 'Selected'] }, swipes = draft.swipes;
        const updated = script.addOneMessage(draft, { type: 'swipe', scroll: false });
        expect(updated.find('.swipes-counter').text()).toBe('2\u200b/\u200b2'); expect(draft.swipes).toBe(swipes);
        const missing = { name: 'Ada', mes: 'Missing' };
        const result = script.addOneMessage(missing, { type: 'swipe', forceId: 55, scroll: false });
        expect(result).toBeInstanceOf(window.jQuery); expect(result.length).toBe(0);
        expect(missing.swipe_id).toBe(0); expect(missing.swipes).toEqual(['Missing']);
        expect(window.document.querySelector('#chat .mes_text').textContent).toBe('Selected');
        expect(request).not.toHaveBeenCalled();
    });
    test('does not thaw or copy frozen canonical input to pretend source swipe writes succeeded', async () => {
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Missing defaults' }, { name: 'Ada', mes: 'Ready', swipe_id: 0, swipes: ['Ready'] }]);
        const before = window.document.body.innerHTML, canonical = JSON.stringify(script.chat);
        expect(() => script.addOneMessage(script.chat[0], { type: 'swipe', scroll: false })).toThrow(TypeError);
        expect(window.document.body.innerHTML).toBe(before); expect(JSON.stringify(script.chat)).toBe(canonical);
        const selected = script.addOneMessage(script.chat[1], { type: 'swipe', scroll: false });
        expect(selected.attr('mesid')).toBe('1'); expect(selected.find('.mes_text').text()).toBe('Ready');
        expect(JSON.stringify(script.chat)).toBe(canonical); expect(request).not.toHaveBeenCalled();
    });
    test.each(['append', 'swipe'])('keeps existing DOM unchanged when %s formatting, highlighting or avatar resolution fails', async type => {
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        const before = window.document.body.innerHTML, options = { type, scroll: false };
        script.messageFormatting = () => { throw Error('Format failed'); };
        expect(() => script.addOneMessage({ name: 'Ada', mes: 'Draft' }, options)).toThrow('Format failed');
        expect(window.document.body.innerHTML).toBe(before);
        script.messageFormatting = () => '<pre><code>Draft</code></pre>';
        window.hljs = { highlightElement() { throw Error('Highlight failed'); } };
        expect(() => script.addOneMessage({ name: 'Ada', mes: 'Draft' }, options)).toThrow('Highlight failed');
        expect(window.document.body.innerHTML).toBe(before);
        window.__extensionAvatarUrl = () => { throw Error('Avatar refused'); };
        expect(() => script.addOneMessage({ name: 'Ada', mes: 'Draft', force_avatar: 'refused.png' }, options)).toThrow('Avatar refused');
        expect(window.document.body.innerHTML).toBe(before); expect(request).not.toHaveBeenCalled();
    });
    test.each([{ media: [{ type: 'image', url: 'image.png' }] }, { media: [{ type: 'audio', url: 'audio.mp3' }] }, { files: [{ name: 'file.txt' }] }, { image: 'image.png' }, { video: 'video.mp4' }, { file: { name: 'file.txt' } }, { image_swipes: ['image.png'] }])('refuses unbound source media before changing caller swipe defaults or DOM: %j', async extra => {
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        const draft = { name: 'Ada', mes: 'Draft', extra }, before = window.document.body.innerHTML;
        for (const type of [undefined, 'swipe']) expect(() => script.addOneMessage(draft, { type })).toThrow('source media and file UI lifecycle is not bound');
        expect(draft.swipes).toBeUndefined(); expect(draft.swipe_id).toBeUndefined();
        expect(window.document.body.innerHTML).toBe(before); expect(request).not.toHaveBeenCalled();
    });
    test('refuses an existing source media swipe rather than leaving stale attachments behind', async () => {
        const { script, window, rows } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        const wrapper = window.document.createElement('div'); wrapper.className = 'mes_media_wrapper'; wrapper.append(window.document.createElement('video')); rows[0].append(wrapper);
        const before = window.document.body.innerHTML;
        expect(() => script.addOneMessage({ name: 'Ada', mes: 'Replacement' }, { type: 'swipe' })).toThrow('source media and file UI lifecycle is not bound');
        expect(window.document.body.innerHTML).toBe(before);
    });
    test('rejects addOneMessage outside the initialized owning browser realm without reading message input', async () => {
        const unsafe = new Proxy({}, { get() { throw Error('Unbound input read'); } });
        const { script, window } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }]);
        const before = window.document.body.innerHTML;
        expect(() => runtime({ browserDisplay: {} }, window).script.addOneMessage(unsafe)).toThrow('isolated browser chat context is not loaded');
        window.parent = {};
        expect(() => script.addOneMessage(unsafe)).toThrow('isolated browser chat context is not loaded');
        expect(window.document.body.innerHTML).toBe(before);
        expect(() => runtime().script.addOneMessage(unsafe)).toThrow('upstream chat DOM');
    });
    test.each([
        ['selected character', { characters: [{ avatar: 'selected.png' }], characterId: 0 }, {}, 'https://avatars.invalid/avatar/selected.png'],
        ['no character', { characters: [] }, {}, 'stock:img/five.png'],
        ['system message with no character', { characters: [] }, { is_system: true }, 'stock:img/five.png'],
        ['none selected card', { characters: [{ avatar: 'none' }], characterId: 0 }, {}, 'stock:img/ai4.png'],
        ['missing selected card', { characters: [], characterId: 3 }, {}, 'stock:img/ai4.png'],
        ['native Persona with no character', { characters: [] }, { is_user: true }, 'https://avatars.invalid/persona/reader.png'],
        ['forced participant', { characters: [] }, { force_avatar: 'owned.png' }, 'stock:owned.png'],
        ['forced Persona', { characters: [] }, { is_user: true, force_avatar: 'owned.png' }, 'stock:owned.png'],
    ])('uses source avatar precedence for %s without changing public symbols', async (_label, selection, fields, expected) => {
        const { script, window, request } = await swipeRuntime([], {}, {}, selection);
        window.__extensionAvatarUrl = source => `stock:${source}`;
        const added = script.addOneMessage({ name: 'Participant', mes: 'Text', ...fields }, { scroll: false });
        expect(added.find('.avatar img').attr('src')).toBe(expected);
        expect(script.default_avatar).toBe('img/ai4.png'); expect(script.system_avatar).toBe('img/five.png');
        expect(request).not.toHaveBeenCalled();
    });
    test.each(['img/five.png', '/img/five.png', 'characters/A%20B.png', '/thumbnail?type=avatar&file=A%20B.png'])('retains the original source identity when %s becomes admitted inline pixels', async source => {
        const { script, window, request } = await swipeRuntime([], {}, {}, { characters: [] });
        const image = 'data:image/png;base64,cGl4ZWxz==';
        window.__extensionAvatarUrl = () => image;
        const added = script.addOneMessage({ name: 'Forced participant', mes: 'Text', force_avatar: source }, { scroll: false });
        expect(added.find('.avatar img').attr('src')).toBe(image + '#file=' + source.substring(source.lastIndexOf('=') + 1));
        expect(request).not.toHaveBeenCalled();
    });
    test('redraws only the admitted source window with canonical formatting, real row indexes and read-only swipe state', async () => {
        const chat = [
            { name: 'Ada', mes: 'Older row' },
            { name: 'User', mes: 'Stored user text', is_user: true, extra: { display_text: '<em>User display override</em>' } },
            { name: 'Ada', mes: '<pre><code>42</code></pre>', is_system: true, extra: { uses_system_ui: true, isSmallSys: true, token_count: 0 }, swipe_id: 1, swipes: ['First', 'Selected'] },
        ];
        const canonical = JSON.stringify(chat);
        const { script, window, rows, request } = await swipeRuntime(chat);
        window.__extensionChatLimit = 2;
        const calls = [];
        script.messageFormatting = (...args) => { calls.push(args); return args[0]; };
        window.hljs = { highlightElement(code) { code.classList.add('hljs'); } };
        await expect(script.printMessages('ignored upstream argument')).resolves.toBeUndefined();
        const mounted = [...window.document.querySelectorAll('#chat > .mes')];
        expect(mounted.map(row => row.getAttribute('mesid'))).toEqual(['1', '2']);
        expect(calls).toEqual([
            ['<em>User display override</em>', 'User', false, true, 1, {}],
            [undefined, '', false, false, -1, {}, false],
            ['<pre><code>42</code></pre>', 'Ada', true, false, 2, { MESSAGE_ALLOW_SYSTEM_UI: true }],
            [undefined, '', false, false, -1, {}, false],
        ]);
        expect(mounted[0].querySelector('.mes_text em').textContent).toBe('User display override');
        expect(mounted[1].querySelector('.mes_text code.hljs').textContent).toBe('42');
        expect(mounted[1].getAttribute('swipeid')).toBe('1');
        expect(mounted[1].getAttribute('is_system')).toBe('true');
        expect(mounted[1].querySelector('.swipes-counter').textContent).toBe('2\u200b/\u200b2');
        expect(mounted.map(row => row.querySelector('.avatar img').getAttribute('src'))).toEqual(['https://avatars.invalid/persona/reader.png', 'https://avatars.invalid/avatar/ada.png']);
        expect(mounted.map(row => row.querySelector('.name_text').textContent)).toEqual(['User', 'Ada']);
        expect(mounted.map(row => row.querySelector('.mesIDDisplay').textContent)).toEqual(['#1', '#2']);
        expect(mounted.map(row => row.querySelector('.tokenCounterDisplay').textContent)).toEqual(['', '']);
        expect(mounted[1].classList.contains('smallSysMes')).toBe(true);
        expect(mounted.map(row => row.classList.contains('last_mes'))).toEqual([false, true]);
        expect(window.document.querySelector('#chat .fade')).toBeNull();
        expect(rows.every(row => !row.isConnected)).toBe(true);
        expect(window.document.querySelector('.outside').className).toBe('mes outside swipes_visible last_swipe');
        expect(JSON.stringify(script.chat)).toBe(canonical);
        expect(request).not.toHaveBeenCalled();
    });
    test.each(['formatter', 'highlighter', 'macro commit'])('keeps the entire prior browser page when redraw fails in the %s', async failure => {
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'First' }, { name: 'Ada', mes: 'Second' }], {}, {
            browserMacros: { initialize: async () => {}, flush: async () => { if (failure === 'macro commit') throw Error('Failed macro commit'); } },
        });
        const before = window.document.body.innerHTML;
        script.messageFormatting = text => {
            if (failure === 'formatter' && text === 'Second') throw Error('Failed formatter');
            return '<pre><code>' + text + '</code></pre>';
        };
        window.hljs = { highlightElement(code) { if (failure === 'highlighter' && code.textContent === 'Second') throw Error('Failed highlighter'); code.classList.add('hljs'); } };
        await expect(script.printMessages()).rejects.toThrow('Failed ' + failure);
        expect(window.document.body.innerHTML).toBe(before);
        expect(request).not.toHaveBeenCalled();
    });
    test('rejects overlapping redraws and container replacement while macro effects are committing', async () => {
        let finish;
        const committed = new Promise(resolve => { finish = resolve; });
        const { script, window } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }], {}, {
            browserMacros: { initialize: async () => {}, flush: () => committed },
        });
        const chat = window.document.getElementById('chat');
        const before = chat.innerHTML;
        const pending = script.printMessages();
        expect(chat.innerHTML).toBe(before);
        await expect(script.printMessages()).rejects.toThrow('already in progress');
        const replacement = window.document.createElement('div');
        replacement.id = 'chat'; replacement.textContent = 'Newer view';
        chat.replaceWith(replacement);
        finish();
        await expect(pending).rejects.toThrow('container changed');
        expect(replacement.textContent).toBe('Newer view');
        expect(chat.innerHTML).toBe(before);
    });
    test.each(['character', 'group', 'cancel', 'single', 'append'])('manual publication reloads only indexed rows (%s)', async mode => {
        const events = { CHAT_CHANGED: 'chat_id_changed', CHAT_LOADED: 'chatLoaded', MESSAGE_RECEIVED: 'message_received', CHARACTER_MESSAGE_RENDERED: 'character_message_rendered' };
        const selection = { chatId: 'Story', characters: [{ name: 'Ada', avatar: 'ada.png' }], ...(mode === 'group' ? { groupId: 'team' } : { characterId: 0 }) };
        const history = mode === 'single' ? [] : [{ name: 'Ada', mes: 'Old' }];
        const { script, request, eventSource, window } = await swipeRuntime(history, {}, {
            events, browserDataEnabled: true, liveChatEnabled: true, isManagedBrowserActive: () => true,
        }, selection);
        const log = [];
        let cancelled = false;
        eventSource.on(events.CHAT_CHANGED, async id => {
            log.push([id, window.document.querySelector('#chat .mes_text').textContent, script.chat_metadata.tainted]);
            await Promise.resolve();
            cancelled = mode === 'cancel';
        });
        eventSource.on(events.MESSAGE_RECEIVED, (...args) => log.push(['received', ...args]));
        eventSource.on(events.CHARACTER_MESSAGE_RENDERED, (...args) => log.push(['rendered', ...args]));
        eventSource.on(events.CHAT_LOADED, ({ detail }) => log.push([detail.id, detail.character.name]));
        const render = script.stageManualMessage(mode === 'append' ? 1 : 0, { previousLength: history.length, redraw: mode !== 'append',
            message: { name: 'Writer', mes: 'Added', is_user: true, extra: {} }, revision: 'a'.repeat(64) });
        expect(log).toEqual([]);
        const pending = render(() => { if (cancelled) throw Error('Stopped during chat change'); });
        if (mode === 'cancel') await expect(pending).rejects.toThrow('Stopped during chat change');
        else await pending;
        expect(log).toEqual(mode === 'append' ? [] : [['Story', 'Added', true],
            ...(mode === 'single' ? [['received', 0, 'first_message'], ['rendered', 0, 'first_message']] : []),
            ...(['character', 'single'].includes(mode) ? [[0, 'Ada']] : [])]);
        expect(script.chat.map(row => row.mes)).toEqual(mode === 'single' ? ['Added'] : mode === 'append' ? ['Old', 'Added'] : ['Added', 'Old']);
        expect(request).not.toHaveBeenCalled();
    });
    test.each(['character', 'group'])('chat reload presents the saved %s transcript before awaiting chat change', async kind => {
        const events = { CHAT_CHANGED: 'chat_id_changed', CHAT_LOADED: 'chatLoaded', MESSAGE_RECEIVED: 'message_received', CHARACTER_MESSAGE_RENDERED: 'character_message_rendered' };
        const selection = { chatId: 'Story', characters: [{ name: 'Ada', avatar: 'ada.png' }], ...(kind === 'group' ? { groupId: 'team' } : { characterId: 0 }) };
        const { script, request, eventSource, window } = await swipeRuntime([{ name: 'Ada', mes: 'Old' }], {}, {
            events, browserDataEnabled: true, isManagedBrowserActive: () => true, promptInjectionEnabled: true,
        }, selection);
        const log = [], previousRow = script.chat[0], symbol = Symbol.for('ignore');
        previousRow.extra ??= {};
        previousRow.extra[symbol] = true;
        expect(script.collectIgnoredMessages()).toEqual([0]);
        eventSource.on(events.CHAT_CHANGED, async id => {
            expect(script.collectIgnoredMessages()).toEqual([]);
            log.push([id, script.chat[0].mes, window.document.querySelector('#chat .mes_text').textContent, script.chat_metadata.opaque]);
            await expect(script.reloadCurrentChat()).rejects.toThrow('already in progress');
            log.push('changed');
        });
        eventSource.on(events.MESSAGE_RECEIVED, async (...args) => { await Promise.resolve(); log.push(['received', ...args]); });
        eventSource.on(events.CHARACTER_MESSAGE_RENDERED, async (...args) => { await Promise.resolve(); log.push(['rendered', ...args]); });
        eventSource.on(events.CHAT_LOADED, ({ detail }) => log.push([detail.id, detail.character.name]));
        script.setExtensionPrompt('old', 'Temporary', 1, 0);
        request.mockResolvedValueOnce({ bound: true, chat: [{ name: 'Ada', mes: 'Saved' }], chatMetadata: { opaque: 42 } });
        await script.reloadCurrentChat();
        expect(log).toEqual([['Story', 'Saved', 'Saved', 42], 'changed', ...(kind === 'group' ? [] : [['received', 0, 'first_message'], ['rendered', 0, 'first_message'], [0, 'Ada']])]);
        expect(Object.isFrozen(script.chat[0])).toBe(true);
        expect(previousRow.extra[symbol]).toBeUndefined();
        expect(() => { previousRow.extra[symbol] = true; }).toThrow('reloaded conversation');
        expect(script.extension_prompts.old).toBeUndefined();
        expect(request.mock.calls).toEqual([['chat.snapshot', {}]]);
    });
    test.each(['stale', 'empty', 'retired', 'cancel', 'clear'])('chat reload rejects %s without replacing newer display state', async mode => {
        let active = true;
        const f = await swipeRuntime([{ name: 'Ada', mes: 'Old' }], {}, { browserDataEnabled: true, isManagedBrowserActive: () => active }, { characters: [{ name: 'Ada' }], characterId: 0, chatId: 'Story' });
        const controller = new AbortController(), transcript = f.script.chat, emit = jest.spyOn(f.eventSource, 'emit');
        f.request.mockImplementationOnce(async () => {
            if (mode === 'stale') throw Error('Approval expired');
            if (mode === 'retired') active = false;
            if (mode === 'cancel') controller.abort(Error('Stopped'));
            if (mode === 'clear') await f.script.clearChat();
            return { bound: true, chat: mode === 'empty' ? [] : [{ name: 'Ada', mes: 'Obsolete' }], chatMetadata: {} };
        });
        await expect(f.script.reloadSlashChat(controller.signal)).rejects.toThrow({ stale: 'Approval expired', retired: 'idle approved', cancel: 'Stopped', empty: 'fresh chat', clear: 'cleared' }[mode]);
        expect(f.script.chat).toBe(transcript);
        expect(f.window.document.querySelector('#chat .mes_text')?.textContent).toBe(mode === 'clear' ? undefined : 'Original 0');
        expect(emit).not.toHaveBeenCalled();
    });
    test('redraws an empty source snapshot without retaining stale message DOM', async () => {
        const { script, window, request } = await swipeRuntime([]);
        const chat = window.document.getElementById('chat');
        chat.innerHTML = '<div class="mes" mesid="0">Stale row</div>';
        await script.printMessages();
        expect(chat.innerHTML).toBe('');
        expect(request).not.toHaveBeenCalled();
    });
    test('clears browser display and replaces the live extension prompt registry without changing the canonical chat', async () => {
        const publish = jest.fn();
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }], {}, { promptInjectionEnabled: true, publish });
        script.setExtensionPrompt('clear-proof', 'Temporary injection', 1, 0);
        const oldPrompts = script.extension_prompts;
        const canonical = JSON.stringify(script.chat);
        const chat = window.document.getElementById('chat');
        chat.append(window.document.createElement('aside'));
        const zoom = window.document.createElement('div');
        zoom.className = 'zoomed_avatar'; zoom.setAttribute('forchar', 'ada');
        const unrelated = window.document.createElement('div'); unrelated.className = 'zoomed_avatar';
        window.document.body.append(zoom, unrelated);
        publish.mockClear();
        await expect(script.clearChat()).resolves.toBeUndefined();
        expect(chat.childNodes.length).toBe(0);
        expect(zoom.isConnected).toBe(false);
        expect(unrelated.isConnected).toBe(true);
        expect(window.document.querySelector('.outside')).not.toBeNull();
        expect(JSON.stringify(script.chat)).toBe(canonical);
        expect(script.extension_prompts).not.toBe(oldPrompts);
        expect(oldPrompts['clear-proof'].value).toBe('Temporary injection');
        expect(await script.collectExtensionPrompts()).toEqual({});
        expect(publish).toHaveBeenCalledWith('/script.js', 'extension_prompts', script.extension_prompts);
        script.setExtensionPrompt('after-clear', 'New injection', 1, 0);
        expect((await script.collectExtensionPrompts())['after-clear'].value).toBe('New injection');
        await script.printMessages();
        expect(chat.querySelector('.mes[mesid="0"] .mes_text').textContent).toBe('Canonical');
        expect(request).not.toHaveBeenCalled();
    });
    test('rejects destructive chat clearing before any browser display or prompt changes', async () => {
        const publish = jest.fn();
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Keep' }], {}, { promptInjectionEnabled: true, publish });
        script.setExtensionPrompt('keep', 'Keep injection', 1, 0);
        const prompts = script.extension_prompts;
        const before = window.document.body.innerHTML;
        publish.mockClear();
        await expect(script.clearChat({ clearData: true })).rejects.toThrow('mutable chat state');
        expect(window.document.body.innerHTML).toBe(before);
        expect(script.extension_prompts).toBe(prompts);
        expect((await script.collectExtensionPrompts()).keep.value).toBe('Keep injection');
        expect(script.chat[0].mes).toBe('Keep');
        expect(publish).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
    });
    test('does not resurrect cleared messages when a pending redraw finishes its macro commit', async () => {
        let finish;
        const committed = new Promise(resolve => { finish = resolve; });
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Canonical' }], {}, {
            browserMacros: { initialize: async () => {}, flush: () => committed },
        });
        const pending = script.printMessages();
        await script.clearChat({ clearData: false });
        finish();
        await expect(pending).rejects.toThrow('cleared during printMessages');
        expect(window.document.getElementById('chat').childNodes.length).toBe(0);
        expect(script.chat[0].mes).toBe('Canonical');
        await script.printMessages();
        expect(window.document.querySelector('#chat .mes_text').textContent).toBe('Canonical');
        expect(request).not.toHaveBeenCalled();
    });
    test('shows source swipe DOM only in an initialized isolated browser realm without native requests or snapshot mutation', async () => {
        const chat = [{ mes: 'Greeting', swipes: ['Greeting', 'Old greeting'], swipe_id: 0 }, { mes: 'Reply', swipes: ['Other', 'Reply', 'Next'], swipe_id: 1 }];
        const canonical = JSON.stringify(chat);
        const { script, window, rows, request } = await swipeRuntime(chat);
        expect(script.showSwipeButtons()).toBeUndefined();
        expect(window.document.body.classList.contains('hideAllSwipeButtons')).toBe(false);
        expect(rows.map(row => [...row.classList])).toEqual([['mes', 'fade'], ['mes', 'swipes_visible', 'fade']]);
        expect(rows.map(row => row.querySelector('.mes_swipe_picker').style.display)).toEqual(['', '']);
        expect(rows[1].querySelector('.swipes-counter').textContent).toBe('Source counter');
        expect(rows[1].querySelector('.mes_text').textContent).toBe('Original 1');
        expect(window.document.querySelector('.outside').className).toBe('mes outside swipes_visible last_swipe');
        expect(JSON.stringify(script.chat)).toBe(canonical);
        expect(Object.isFrozen(script.chat[1].swipes)).toBe(true);
        expect(request).not.toHaveBeenCalled();
        const unloaded = runtime({ browserDisplay: {} }, window).script;
        expect(() => unloaded.showSwipeButtons()).toThrow('isolated browser chat context is not loaded');
        window.parent = { get document() { throw Error('Outer client DOM must not be read'); } };
        expect(() => script.showSwipeButtons()).toThrow('isolated browser chat context is not loaded');
        expect(() => runtime({}, { get document() { throw Error('Server must not read DOM'); } }).script.showSwipeButtons()).toThrow('upstream swipe DOM is not bound');
    });
    test.each([
        ['last reply swipe', { swipes: ['a', 'b'], swipe_id: 1 }, { tainted: true }, true, true, true],
        ['middle reply swipe', { swipes: ['a', 'b', 'c'], swipe_id: 1 }, { tainted: true }, true, false, true],
        ['pristine greeting', { swipes: ['a'], swipe_id: 0 }, {}, true, false, false],
        ['tainted single reply', { swipes: ['a'], swipe_id: 0 }, { tainted: true }, false, true, false],
        ['system loop', { swipes: ['a', 'b'], swipe_id: 1, is_system: true }, { tainted: true }, true, false, true],
        ['explicit loop', { swipes: ['a', 'b'], swipe_id: 1, extra: { overswipe_behavior: 'loop' } }, {}, true, false, true],
        ['explicit edit generate', { swipes: ['a', 'b'], swipe_id: 0, extra: { overswipe_behavior: 'edit_generate' } }, {}, true, true, true],
        ['user message', { swipes: ['a', 'b'], swipe_id: 1, is_user: true }, {}, false, false, false],
        ['small system message', { swipes: ['a', 'b'], swipe_id: 1, extra: { isSmallSys: true } }, {}, false, false, false],
        ['non-swipeable message', { swipes: ['a', 'b'], swipe_id: 1, extra: { swipeable: false } }, {}, false, false, false],
    ])('matches source idle swipe display for %s', async (_name, message, metadata, visible, last, picker) => {
        const { script, rows, request } = await swipeRuntime([{ mes: 'Reply', ...message }], metadata);
        script.showSwipeButtons();
        expect(rows[0].classList.contains('swipes_visible')).toBe(visible);
        expect(rows[0].classList.contains('last_swipe')).toBe(last);
        expect(rows[0].classList.contains('fade')).toBe(true);
        expect(rows[0].querySelector('.mes_swipe_picker').style.display !== 'none').toBe(picker);
        expect(request).not.toHaveBeenCalled();
    });
    test('keeps swipe display hidden during either generation state without unlocking native controls and returns false for empty chat', async () => {
        const { script, window, request } = await swipeRuntime([{ mes: 'Reply', swipes: ['a', 'b'], swipe_id: 1 }]);
        for (const state of [{ isSendPress: true, isGroupGenerating: false }, { isSendPress: false, isGroupGenerating: true }]) {
            script.updateGenerationState(state);
            expect(script.showSwipeButtons()).toBeUndefined();
            expect(window.document.body.classList.contains('hideAllSwipeButtons')).toBe(true);
            expect(script.isGenerating()).toBe(true);
        }
        script.updateGenerationState({ isSendPress: false, isGroupGenerating: false });
        script.showSwipeButtons();
        expect(window.document.body.classList.contains('hideAllSwipeButtons')).toBe(false);
        expect(request).not.toHaveBeenCalled();
        const empty = await swipeRuntime([]);
        expect(empty.script.showSwipeButtons()).toBe(false);
        expect(empty.window.document.body.classList.contains('hideAllSwipeButtons')).toBe(true);
        expect(empty.request).not.toHaveBeenCalled();
    });
    test.each(['initial', 'append', 'swipe', 'redraw'])('copies highlighted body and reasoning code after %s publication without labels or canonical-message lookup', async mode => {
        const copied = [], info = jest.fn(), errors = [];
        const message = { name: 'Ada', mes: '<pre><code>const value = &quot;原文&quot;;\n</code></pre>', extra: { reasoning: '<pre><code>  Thought\n</code></pre>' } };
        const { script, window, rows, request } = await swipeRuntime([message], {}, { diagnostic: error => errors.push(error), utils: { ...runtime().utils, copyText: async text => { copied.push(text); } } });
        window.hljs = { highlightElement(code) { code.classList.add('hljs'); } };
        window.toastr = { info };
        try {
            let row;
            if (mode === 'initial') {
                rows[0].setAttribute('ch_name', 'Ada');
                await script.renderInitialChat([{ index: 0, isUser: false }]); row = rows[0];
            } else if (mode === 'append') row = script.addOneMessage(message, { forceId: 99, scroll: false })[0];
            else if (mode === 'swipe') row = script.addOneMessage({ ...message, extra: { ...message.extra } }, { type: 'swipe', forceId: 0, scroll: false })[0];
            else { await script.printMessages(); row = window.document.querySelector('#chat > .mes'); }
            const body = row.querySelector('.mes_text code'), reasoning = row.querySelector('.mes_reasoning code');
            expect(body.classList.contains('hljs')).toBe(true); expect(reasoning.classList.contains('hljs')).toBe(true);
            body.querySelector('.code-copy').dispatchEvent(new window.Event('pointerup', { bubbles: true }));
            reasoning.querySelector('.code-copy').dispatchEvent(new window.Event('pointerup', { bubbles: true }));
            await Promise.resolve(); await Promise.resolve();
            expect(copied).toEqual(['const value = "原文";\n', '  Thought\n']);
            expect(info.mock.calls).toEqual(Array(2).fill(['Copied!', '', { timeOut: 2000 }]));
            script.addCopyToCodeBlocks(window.$(row));
            body.querySelector('.code-copy:last-child').dispatchEvent(new window.Event('pointerup', { bubbles: true }));
            await Promise.resolve(); await Promise.resolve();
            expect(copied).toEqual(['const value = "原文";\n', '  Thought\n', 'const value = "原文";\n']);
            expect(body.textContent).toBe('const value = "原文";\n');
            let propagated = 0; row.addEventListener('click', () => propagated++);
            body.querySelector('.code-copy').dispatchEvent(new window.Event('click', { bubbles: true }));
            reasoning.querySelector('.code-copy').dispatchEvent(new window.Event('click', { bubbles: true }));
            expect(propagated).toBe(0);
            expect(errors).toEqual([]); expect(request).not.toHaveBeenCalled();
            window.dispatchEvent(new window.Event('pagehide'));
            body.querySelector('.code-copy').dispatchEvent(new window.Event('pointerup', { bubbles: true }));
            expect(copied).toHaveLength(3);
        } finally { delete window.toastr; window.dispatchEvent(new window.Event('pagehide')); }
    });
    test.each(['denied', 'disposed'])('does not report copied code after %s and supports source code outside canonical rows', async outcome => {
        const errors = [], info = jest.fn(); let finish;
        const copyText = jest.fn(() => outcome === 'denied' ? Promise.reject(Error('Copy denied')) : new Promise(resolve => { finish = resolve; }));
        const { script, window, request } = await swipeRuntime([], {}, { diagnostic: error => errors.push(error), utils: { ...runtime().utils, copyText } });
        window.hljs = { highlightElement() {} }; window.toastr = { info };
        try {
            const block = window.document.createElement('div'); block.innerHTML = '<pre><code>Standalone\n</code></pre>'; window.document.body.append(block);
            script.addCopyToCodeBlocks(block);
            block.querySelector('.code-copy').dispatchEvent(new window.Event('pointerup', { bubbles: true }));
            if (outcome === 'disposed') { window.dispatchEvent(new window.Event('pagehide')); finish(); }
            await Promise.resolve(); await Promise.resolve();
            expect(copyText).toHaveBeenCalledWith('Standalone\n'); expect(info).not.toHaveBeenCalled();
            expect(errors.map(error => error.message)).toEqual(outcome === 'denied' ? ['Copy denied'] : []);
            expect(request).not.toHaveBeenCalled();
        } finally { delete window.toastr; window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('copies canonical raw message and reasoning rather than display projections without writing or toggling details', async () => {
        const copied = [], toasts = [], errors = [];
        const display = await swipeRuntime([{ name: 'Ada', mes: 'Raw {{user}} <b>body</b>', extra: { display_text: 'Rendered body', reasoning: ' Raw reasoning ', reasoning_display_text: 'Rendered thought' } }], {}, { diagnostic: error => errors.push(error), utils: { ...runtime().utils, copyText: async text => { copied.push(text); } } });
        const { script, window, request } = display;
        window.toastr = { info: (...args) => toasts.push(args) };
        try {
            await script.printMessages();
            const body = window.document.querySelector('#chat .mes_copy'), reasoning = window.document.querySelector('#chat .mes_reasoning_copy');
            body.dispatchEvent(new window.Event('pointerup', { bubbles: true }));
            reasoning.dispatchEvent(new window.Event('pointerup', { bubbles: true }));
            await Promise.resolve(); await Promise.resolve();
            expect(copied).toEqual(['Raw {{user}} <b>body</b>', ' Raw reasoning ']);
            expect(toasts).toEqual(Array(2).fill(['Copied!', '', { timeOut: 2000 }]));
            expect(reasoning.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }))).toBe(false);
            expect(reasoning.closest('details').hasAttribute('open')).toBe(false);
            expect(errors).toEqual([]); expect(request).not.toHaveBeenCalled();
            window.dispatchEvent(new window.Event('pagehide'));
            body.dispatchEvent(new window.Event('pointerup', { bubbles: true }));
            expect(copied).toHaveLength(2);
        } finally { delete window.toastr; window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('does not copy empty reasoning, unrelated or invalid rows and reports browser denial without a copied toast', async () => {
        const errors = [], writeText = jest.fn().mockRejectedValue(Error('Clipboard denied')), info = jest.fn();
        const display = await swipeRuntime([{ name: 'Ada', mes: 'Raw' }], {}, { diagnostic: error => errors.push(error), utils: { ...runtime().utils, copyText: writeText } });
        const { script, window } = display;
        window.toastr = { info };
        try {
            await script.printMessages();
            const body = window.document.querySelector('#chat .mes_copy'), reasoning = window.document.querySelector('#chat .mes_reasoning_copy');
            reasoning.dispatchEvent(new window.Event('pointerup', { bubbles: true }));
            expect(writeText).not.toHaveBeenCalled();
            body.dispatchEvent(new window.Event('pointerup', { bubbles: true }));
            await Promise.resolve(); await Promise.resolve();
            expect(errors.map(error => error.message)).toEqual(['Clipboard denied']); expect(info).not.toHaveBeenCalled();
            body.closest('.mes').removeAttribute('mesid'); body.dispatchEvent(new window.Event('pointerup', { bubbles: true }));
            body.closest('.mes').setAttribute('mesid', '999'); body.dispatchEvent(new window.Event('pointerup', { bubbles: true }));
            window.document.body.append(body); body.dispatchEvent(new window.Event('pointerup', { bubbles: true }));
            expect(writeText).toHaveBeenCalledTimes(1);
        } finally { delete window.toastr; window.dispatchEvent(new window.Event('pagehide')); }
    });
    test('uses the source clipboard API result directly and never retries denial through execCommand', async () => {
        const failure = Error('Permission denied'), writeText = jest.fn().mockRejectedValue(failure), execCommand = jest.fn();
        const { utils } = runtime({}, { navigator: { clipboard: { writeText } }, document: { execCommand } });
        await expect(utils.copyText('Raw Unicode 原文')).rejects.toBe(failure);
        expect(writeText).toHaveBeenCalledWith('Raw Unicode 原文'); expect(execCommand).not.toHaveBeenCalled();
    });
    test.each([false, true])('uses the active source dialog for clipboard fallback and always removes the temporary field (failure=%s)', fails => {
        const { window } = parseHTML('<html><body><dialog open></dialog></body></html>'), observed = [];
        window.document.execCommand = command => {
            observed.push([command, window.document.querySelector('dialog textarea')?.value]);
            if (fails) throw Error('Copy failed');
            return true;
        };
        window.HTMLTextAreaElement.prototype.select = function () {};
        const { utils } = runtime({}, window);
        if (fails) expect(() => utils.copyText('Raw 原文')).toThrow('Copy failed');
        else expect(utils.copyText('Raw 原文')).toBeUndefined();
        expect(observed).toEqual([['copy', 'Raw 原文']]); expect(window.document.querySelector('textarea')).toBeNull();
    });
    test.each([25, 100, -10, 125, '50', 0, false, undefined, null, NaN, ''])('applies source progress %s only to the bound composer without generation or transcript effects', async progress => {
        const { script, window, request } = await swipeRuntime([{ name: 'Ada', mes: 'Keep' }]);
        const form = window.document.createElement('form'); form.id = 'send_form';
        const input = window.document.createElement('textarea'); input.id = 'send_textarea'; input.value = 'Keep draft';
        input.style.background = 'red'; input.style.transition = '1s linear'; form.append(input); window.document.body.append(form);
        expect(script.setGenerationProgress(progress)).toBeUndefined();
        expect(input.style.background).toBe(progress ? `linear-gradient(90deg, #008000d6 ${progress}%, transparent ${progress}%)` : '');
        expect(input.style.transition).toBe(progress ? '0.25s ease-in-out' : '');
        expect(input.value).toBe('Keep draft'); expect(script.isGenerating()).toBe(false);
        expect(script.chat[0].mes).toBe('Keep'); expect(request).not.toHaveBeenCalled();
        expect(window.document.querySelector('#mes_stop')).toBeNull();
        window.parent = {};
        expect(() => script.setGenerationProgress(75)).toThrow('setGenerationProgress');
        window.parent = window;
        form.remove(); window.document.body.append(input);
        expect(() => script.setGenerationProgress(75)).toThrow('source send controls are not bound');
        form.append(input); window.document.body.append(form);
        window.dispatchEvent(new window.Event('pagehide'));
        expect(() => script.setGenerationProgress(75)).toThrow('source send controls are not bound');
    });
    test('bridges native send button controls without returning host data or accepting target arguments', async () => {
        const calls = [];
        const { script } = runtime({ request: async (...args) => { calls.push(args); return { private: 'native state' }; } });
        await expect(script.deactivateSendButtons('other-chat')).resolves.toBeUndefined();
        await expect(script.activateSendButtons('other-chat')).resolves.toBeUndefined();
        expect(calls).toEqual([['chat.setSendButtonsEnabled', { enabled: false }], ['chat.setSendButtonsEnabled', { enabled: true }]]);
        const failed = runtime({ request: async () => { throw Error('controls unavailable'); } }).script;
        for (const name of ['activateSendButtons', 'deactivateSendButtons']) await expect(failed[name]()).rejects.toThrow('controls unavailable');
    });
    test('imports chat save entry points but rejects unbound persistence asynchronously without RPC or inspecting supplied snapshots', async () => {
        const { script } = runtime({ request: () => { throw Error('Unexpected resource request'); } });
        const unsafe = new Proxy({}, { get() { throw Error('Chat options must not be read'); } });
        for (const name of ['saveChatConditional', 'saveMetadata']) {
            let result;
            expect(() => { result = script[name](unsafe); }).not.toThrow();
            expect(result).toBeInstanceOf(Promise);
            await expect(result).rejects.toThrow('approved browser data access and transcript persistence lifecycle are not bound');
        }
        // A no-selection frame also has no authority to claim a successful save.
        await expect(script.saveChatConditional()).rejects.toThrow('saveChatConditional');
        await expect(script.saveMetadata()).rejects.toThrow('saveChatConditional');
        await expect(script.saveChat()).rejects.toThrow('saveChat');
    });
    test('requests a scoped native redraw and waits for completion without leaking its result', async () => {
        const calls = []; let finish;
        const { script } = runtime({ request: (operation, args) => { calls.push([operation, args]); return new Promise(resolve => { finish = resolve; }); } });
        let completed = false;
        const pending = script.printMessages('ignored upstream argument').then(value => { completed = true; return value; });
        expect(completed).toBe(false); expect(calls).toEqual([['chat.printMessages', {}]]);
        finish({ private: 'must not become a result' }); await expect(pending).resolves.toBeUndefined();
        const failed = runtime({ request: async () => { throw Error('no selected conversation'); } }).script;
        await expect(failed.printMessages()).rejects.toThrow('no selected conversation');
    });
    test('forwards card preprocessing and example parsing arguments without losing legacy values', () => {
        const calls = [];
        const result = {};
        const { script } = runtime({ cleanup: Object.fromEntries(['baseChatReplace', 'parseMesExamples'].map(name => [name, (...args) => { calls.push([name, args]); return result; }])) });
        expect(script.baseChatReplace(null, '', 'Character')).toBe(result);
        expect(script.parseMesExamples('<START>', false)).toBe(result);
        expect(calls).toEqual([['baseChatReplace', [null, '', 'Character']], ['parseMesExamples', ['<START>', false]]]);
    });
    test('matches filename sanitization for reserved names, controls, UTF-8 boundaries and scalar conversion', async () => {
        const { utils } = runtime();
        const values = [undefined, null, false, 0, 42, 12n, {}, ['a', 'b'], '.', '..', '...', 'CON', 'prn.txt', 'AUX .txt', 'nul.', 'COM0', 'LPT9.txt', 'com¹.txt', 'lpt²', 'COM³', 'normal.txt', 'a/b\\c:d?e*f|g<h>i"j', 'a\x00b\x7fc\x80d\x9fe', 'foo. . ', 'a'.repeat(254) + '.é', 'a'.repeat(252) + '😀', '你'.repeat(86), '😀'.repeat(65), '\ud800', '\udfff', 'a'.repeat(253) + '\ud800', 'a'.repeat(251) + '😀x', { toString: () => 'custom?.txt' }];
        // Fixed-seed mixtures catch interaction between filtering and UTF-8 truncation.
        const alphabet = ['a', '.', ' ', '/', '?', '\x01', '\x85', '你', '😀', '\ud800', '\udfff', 'C', 'O', 'N', '¹'];
        let seed = 421;
        for (let sample = 0; sample < 512; sample++) {
            let value = '';
            for (let i = 0; i < 280; i++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; value += alphabet[seed % alphabet.length]; }
            values.push(value);
        }
        for (const value of values) {
            const result = await utils.getSanitizedFilename(value);
            expect(result).toBe(sanitize(String(value)));
            expect(Buffer.byteLength(result)).toBeLessThanOrEqual(255);
        }
        for (const value of ['', [], { toString: () => '' }]) await expect(utils.getSanitizedFilename(value)).rejects.toThrow('filename');
        await expect(utils.getSanitizedFilename({ toString() { throw Error('conversion failed'); } })).rejects.toThrow('conversion failed');
    });
    test('extracts explicit avatar names without guessing a selected native character', () => {
        const { utils } = runtime();
        for (const [avatar, expected] of [['Ada.png', 'Ada'], ['Ada.card.png', 'Ada.card'], ['folder/Ada.png', 'folder/Ada'], ['folder.x/Ada', 'folder.x/Ada'], ['.png', ''], ['Ada.', 'Ada.'], ['', '']]) expect(utils.getCharaFilename(0, { manualAvatarKey: avatar })).toBe(expected);
        for (const id of [null, 0, '0', 'missing']) expect(() => utils.getCharaFilename(id)).toThrow('not bound');
        expect(() => utils.getCharaFilename(null, { manualAvatarKey: 5 })).toThrow(TypeError);
    });
    test('reports unavailable downloads and icon inventories before touching DOM or network', async () => {
        const { utils } = runtime();
        expect(() => utils.download('text', 'file.txt', 'text/plain')).toThrow('sandbox downloads');
        await expect(utils.showFontAwesomePicker()).rejects.toThrow('default icon inventory');
        for (const value of [false, ['fa-user'], [[]], [['bad class']], [['fa-user', 1]], Array(2), [Array(2)], Array(4097).fill(['fa-user']), [Array(33).fill('fa-user')], [['fa-' + 'a'.repeat(128)]]]) await expect(utils.showFontAwesomePicker(value)).rejects.toThrow('Invalid or oversized');
    });
    test('reexports identical utility functions and retains upstream overlapping/empty occurrence behavior', () => {
        const { utils, script } = runtime();
        expect(script.isOdd).toBe(utils.isOdd);
        expect(script.countOccurrences).toBe(utils.countOccurrences);
        for (const [text, part, count] of [['aaaa', 'aa', 3], ['abc', '', 3], ['', '', 0], ['😀😀', '😀', 2], ['Hello, world!', 'l', 3], ['abc', 'abcd', 0]]) expect(script.countOccurrences(text, part)).toBe(count);
        for (const value of [-3, 0, 2, 3, 1.5, NaN, Infinity, '3']) expect(script.isOdd(value)).toBe(value % 2 !== 0);
    });
    test('exposes source constants and case-sensitive prompt role resolution without chat defaults', () => {
        const { script } = runtime();
        expect(script.MAX_INJECTION_DEPTH).toBe(10000);
        expect(script.DEFAULT_SAVE_EDIT_TIMEOUT).toBe(1000); expect(script.DEFAULT_PRINT_TIMEOUT).toBe(100);
        expect(script.extension_prompt_types).toEqual({ NONE: -1, IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 });
        expect(script.extension_prompt_roles).toEqual({ SYSTEM: 0, USER: 1, ASSISTANT: 2 });
        expect(script.system_message_types).toMatchObject({ ASSISTANT_MESSAGE: 'assistant_message', NARRATOR: 'narrator', COMMENT: 'comment' });
        expect(script.default_avatar).toBe('img/ai4.png'); expect(script.default_user_avatar).toBe('img/user-default.png');
        for (const [value, role] of [[0, 0], [1, 1], [2, 2], ['system', 0], ['user', 1], ['assistant', 2], ['USER', 0], ['1', 0], [3, 0], [null, 0], [undefined, 0], [{ toString: () => 'user' }, 0]]) expect(script.getExtensionPromptRoleByName(value)).toBe(role);
        expect(Object.keys(script.extension_prompts)).toEqual([]);
        for (const key of ['characters', 'this_chid', 'name2']) expect(() => script[key]).toThrow('snapshot is not loaded');
        for (const key of ['chat', 'chat_metadata']) expect(() => script[key]).toThrow('snapshot is not loaded');
        expect(runtime().script.extension_prompt_roles).not.toBe(script.extension_prompt_roles);
    });
    test('reads live state through the shared adapters without eagerly accessing unloaded state', () => {
        let avatar = 'first.png', username = 'Custom user', api = 'openai', loaded = false;
        const { script } = runtime({
            personas: { get user_avatar() { if (!loaded) throw Error('not loaded'); return avatar; }, getUserName() { if (!loaded) throw Error('not loaded'); return username; } },
            reasoning: { getMainApi() { if (!loaded) throw Error('not loaded'); return api; } },
        });
        expect(Object.keys(script)).toContain('user_avatar');
        expect(() => script.user_avatar).toThrow('not loaded');
        expect(() => script.main_api).toThrow('not loaded');
        expect(() => script.name1).toThrow('not loaded');
        loaded = true;
        expect(script.user_avatar).toBe('first.png'); expect(script.main_api).toBe('openai');
        expect(script.name1).toBe('Custom user');
        avatar = 'next.png'; username = 'Next user'; api = 'custom';
        expect(script.user_avatar).toBe('next.png'); expect(script.main_api).toBe('custom');
        expect(script.name1).toBe('Next user');
        for (const name of ['user_avatar', 'main_api', 'name1', 'name2']) expect(Object.getOwnPropertyDescriptor(script, name)).toMatchObject({ enumerable: true, set: undefined });
    });
    test('matches the upstream no-selection chat ID and rejects unbound future selections', () => {
        const context = {};
        const { script } = runtime({ getContext: () => context });
        expect(script.getCurrentChatId()).toBeUndefined();
        context.characterId = 0;
        expect(() => script.getCurrentChatId()).toThrow('selection is not bound');
        context.characterId = undefined; context.groupId = 'group';
        expect(() => script.getCurrentChatId()).toThrow('selection is not bound');
        context.groupId = null;
        expect(script.getCurrentChatId()).toBeUndefined();
    });
    test('reads configured Chat Completion limits and preserves the deprecated prompt-budget alias', () => {
        const settings = { openai_max_context: 8192, openai_max_tokens: 1024 };
        const { script } = runtime({ reasoning: { getMainApi: () => 'openai' }, openai: { oai_settings: settings } });
        expect(script.getMaxContextTokens()).toBe(8192);
        expect(script.getMaxResponseTokens()).toBe(1024);
        expect(script.getMaxContextSize).toBe(script.getMaxPromptTokens);
        for (const value of [undefined, null, 0, -1, NaN, -Infinity, '512', false, {}, new Number(512)]) expect(script.getMaxPromptTokens(value)).toBe(7168);
        for (const [value, expected] of [[512, 7680], [0.5, 8191.5], [8192, 0], [9000, -808], [Infinity, -Infinity]]) expect(script.getMaxPromptTokens(value)).toBe(expected);
        settings.openai_max_tokens = 0;
        expect(script.getMaxPromptTokens()).toBe(8192);
        settings.openai_max_tokens = 9000;
        expect(script.getMaxPromptTokens()).toBe(-808);
    });
    test('fails on unloaded, unsupported or unavailable token limits without manufacturing defaults', () => {
        const unloaded = runtime({ reasoning: { getMainApi() { throw Error('not loaded'); } } }).script;
        expect(() => unloaded.getMaxContextSize()).toThrow('not loaded');
        const unavailable = runtime({ reasoning: { getMainApi: () => 'openai' }, openai: { oai_settings: { openai_max_context: 8192 } } }).script;
        expect(unavailable.getMaxContextTokens()).toBe(8192);
        expect(unavailable.getMaxPromptTokens(512)).toBe(7680);
        expect(() => unavailable.getMaxResponseTokens()).toThrow('unavailable');
        expect(() => unavailable.getMaxContextSize()).toThrow('unavailable');
        for (const api of ['kobold', 'koboldhorde', 'novel', 'textgenerationwebui']) {
            const { script } = runtime({ reasoning: { getMainApi: () => api }, openai: { get oai_settings() { throw Error('must not access OpenAI settings'); } } });
            for (const key of ['getMaxContextTokens', 'getMaxResponseTokens', 'getMaxPromptTokens', 'getMaxContextSize']) expect(() => script[key]()).toThrow('snapshot is not bound');
        }
        for (const api of ['unknown', '']) {
            const { script } = runtime({ reasoning: { getMainApi: () => api }, openai: { get oai_settings() { throw Error('must not access OpenAI settings'); } } });
            expect(script.getMaxContextTokens()).toBe(1487); expect(script.getMaxResponseTokens()).toBe(0);
            expect(script.getMaxContextSize()).toBe(1487); expect(script.getMaxPromptTokens(2000)).toBe(-513);
        }
    });
    test('memoizes lazy fields only after success and preserves descriptors and object identity', () => {
        const { script } = runtime();
        let calls = 0, failures = 0;
        const value = ['greeting'];
        const resolvers = Object.fromEntries([['first', () => { calls++; return value; }], ['retry', () => { if (++failures === 1) throw Error('try again'); return undefined; }], ['__proto__', () => 'ordinary field']]);
        const fields = script.createLazyFields(resolvers);
        expect(calls).toBe(0);
        expect(Object.keys(fields)).toEqual(['first', 'retry', '__proto__']);
        expect(fields.first).toBe(value); expect(fields.first).toBe(value); expect(calls).toBe(1);
        expect(() => fields.retry).toThrow('try again'); expect(fields.retry).toBeUndefined(); expect(fields.retry).toBeUndefined(); expect(failures).toBe(2);
        expect(Object.getPrototypeOf(fields)).toBe(Object.prototype); expect(fields.__proto__).toBe('ordinary field');
        expect(Object.getOwnPropertyDescriptor(fields, 'first')).toMatchObject({ enumerable: true, configurable: true, set: undefined });
        Object.defineProperty(fields, 'first', { value: 'replacement' }); expect(fields.first).toBe('replacement');
    });
});


test('generation exports publish live native state without granting mutation, emitting lifecycle events or changing UI locks', () => {
    const published = [], requests = [];
    const { script, eventSource, events } = runtime({ publish: (...args) => published.push(args), request: (...args) => requests.push(args) });
    const stopped = jest.fn(); eventSource.on(events.GENERATION_STOPPED, stopped);
    expect(script.is_send_press).toBe(false); expect(script.isGenerating()).toBe(false);
    expect(Object.keys(script)).not.toContain('updateGenerationState');
    expect(Object.keys(script)).not.toContain('getGroupGenerationState');
    expect(script.getGroupGenerationState()).toBe(false);
    script.updateGenerationState({ isSendPress: true, isGroupGenerating: false });
    expect(script.is_send_press).toBe(true); expect(script.isGenerating()).toBe(true);
    expect(published.slice(-2)).toEqual([['/script.js', 'is_send_press', true], ['/scripts/group-chats.js', 'is_group_generating', false]]);
    expect(script.getGroupGenerationState()).toBe(false);
    script.updateGenerationState({ isSendPress: false, isGroupGenerating: true });
    expect(script.is_send_press).toBe(false); expect(script.isGenerating()).toBe(true);
    expect(script.getGroupGenerationState()).toBe(true);
    expect(published.at(-1)).toEqual(['/scripts/group-chats.js', 'is_group_generating', true]);
    for (const value of [null, {}, true, { isSendPress: 1, isGroupGenerating: false }]) expect(() => script.updateGenerationState(value)).toThrow('Invalid native generation state');
    expect(script.isGenerating()).toBe(true);
    script.updateGenerationState({ isSendPress: false, isGroupGenerating: false });
    expect(script.isGenerating()).toBe(false); expect(stopped).not.toHaveBeenCalled(); expect(requests).toEqual([]);
    expect(script.getGroupGenerationState()).toBe(false);
    expect(published.at(-1)).toEqual(['/scripts/group-chats.js', 'is_group_generating', false]);
});

describe('source browser history paging', () => {
    const messages = count => Array.from({ length: count }, (_, index) => ({ name: 'Ada', mes: `History ${index}` }));
    const messageRows = chat => [...chat.querySelectorAll(':scope > .mes')];
    const isolateTimers = window => {
        let nextId = 0;
        const timers = new Map();
        window.setTimeout = (callback, delay) => { const id = ++nextId; timers.set(id, { callback, delay }); return id; };
        window.clearTimeout = id => timers.delete(id);
        return timers;
    };

    test('returns the non-NaN numeric minimum, including empty and missing-attribute cases', async () => {
        const f = await swipeRuntime(messages(1));
        const chat = f.window.document.getElementById('chat');
        chat.replaceChildren();
        for (const value of ['8', 'not-an-id', null]) {
            const row = f.window.document.createElement('div');
            row.className = 'mes';
            if (value !== null) row.setAttribute('mesid', value);
            chat.append(row);
        }
        expect(f.script.getFirstDisplayedMessageId()).toBe(0);
        const negative = f.window.document.createElement('div');
        negative.className = 'mes'; negative.setAttribute('mesid', '-3.5'); chat.append(negative);
        expect(f.script.getFirstDisplayedMessageId()).toBe(-3.5);
        chat.replaceChildren();
        const invalid = f.window.document.createElement('div');
        invalid.className = 'mes'; invalid.setAttribute('mesid', 'NaN'); chat.append(invalid);
        expect(f.script.getFirstDisplayedMessageId()).toBe(Infinity);
        chat.replaceChildren();
        expect(f.script.getFirstDisplayedMessageId()).toBe(Infinity);
    });

    test('prepends canonical pages in order, uses the configured default, removes the marker at zero and preserves existing row listeners', async () => {
        const f = await swipeRuntime(messages(6));
        isolateTimers(f.window);
        f.window.__extensionChatLimit = 2;
        const canonical = JSON.stringify(f.script.chat);
        await f.script.printMessages();
        const chat = f.window.document.getElementById('chat');
        const marker = chat.querySelector('#show_more_messages');
        const retained = chat.querySelector('.mes[mesid="4"]');
        let clicks = 0;
        retained.addEventListener('click', () => clicks++);
        expect(marker).not.toBeNull();
        expect(messageRows(chat).map(row => row.getAttribute('mesid'))).toEqual(['4', '5']);

        await f.script.showMoreMessages();
        expect(messageRows(chat).map(row => row.getAttribute('mesid'))).toEqual(['2', '3', '4', '5']);
        expect(chat.querySelector('#show_more_messages')).toBe(marker);
        expect(chat.querySelector('.mes[mesid="4"]')).toBe(retained);
        await f.script.showMoreMessages();
        expect(messageRows(chat).map(row => row.getAttribute('mesid'))).toEqual(['0', '1', '2', '3', '4', '5']);
        expect(chat.querySelector('#show_more_messages')).toBeNull();
        retained.click();
        expect(clicks).toBe(1);
        expect(JSON.stringify(f.script.chat)).toBe(canonical);
        expect(f.request).not.toHaveBeenCalled();
    });

    test('falls back to the canonical end, preserves fractional source IDs and emits for an empty page', async () => {
        const f = await swipeRuntime(messages(5));
        const chat = f.window.document.getElementById('chat');
        chat.replaceChildren();
        await f.script.showMoreMessages(2);
        expect(messageRows(chat).map(row => row.getAttribute('mesid'))).toEqual(['3', '4']);

        chat.replaceChildren();
        const fractional = f.window.document.createElement('div');
        fractional.className = 'mes'; fractional.setAttribute('mesid', '4.5'); chat.append(fractional);
        await f.script.showMoreMessages(1);
        expect(messageRows(chat).map(row => row.getAttribute('mesid'))).toEqual(['3.5', '4.5']);

        const empty = await swipeRuntime([]);
        const emptyChat = empty.window.document.getElementById('chat');
        const marker = empty.window.document.createElement('button');
        marker.id = 'show_more_messages'; emptyChat.append(marker);
        const loaded = jest.fn(); empty.eventSource.on('more_messages_loaded', loaded);
        await empty.script.showMoreMessages();
        expect(messageRows(emptyChat)).toHaveLength(0);
        expect(emptyChat.querySelector('#show_more_messages')).toBeNull();
        expect(loaded).toHaveBeenCalledTimes(1);
    });

    test('awaits the loaded event after publishing and keeps a page when the event hook rejects', async () => {
        const f = await swipeRuntime(messages(3));
        const chat = f.window.document.getElementById('chat');
        chat.replaceChildren();
        const observed = [];
        f.eventSource.on('more_messages_loaded', () => observed.push(messageRows(chat).map(row => row.getAttribute('mesid'))));
        await f.script.showMoreMessages(1);
        expect(observed).toEqual([['2']]);

        const failure = Error('loaded hook failed');
        const emit = jest.fn(async () => { throw failure; });
        f.eventSource.emit = emit;
        await expect(f.script.showMoreMessages(1)).rejects.toBe(failure);
        expect(emit).toHaveBeenCalledTimes(1);
        expect(messageRows(chat).map(row => row.getAttribute('mesid'))).toEqual(['1', '2']);
    });

    test('adjusts scroll only for a fully visible marker, independently of auto-scroll-to-bottom', async () => {
        const f = await swipeRuntime(messages(5), {}, { getChatScrollSetting: () => false });
        isolateTimers(f.window);
        f.window.__extensionChatLimit = 2;
        Object.defineProperty(f.window, 'innerWidth', { configurable: true, value: 100 });
        Object.defineProperty(f.window, 'innerHeight', { configurable: true, value: 100 });
        const chat = f.window.document.getElementById('chat');
        Object.defineProperty(chat, 'scrollHeight', { configurable: true, get: () => 100 + messageRows(chat).length * 20 });
        await f.script.printMessages();
        chat.scrollTop = 11;
        const marker = chat.querySelector('#show_more_messages');
        marker.getBoundingClientRect = () => ({ top: 5, right: 50, bottom: 25, left: 5, width: 45, height: 20, x: 5, y: 5, toJSON() {} });
        await f.script.showMoreMessages(1);
        expect(chat.scrollTop).toBe(20);
        marker.getBoundingClientRect = () => ({ top: -1, right: 50, bottom: 25, left: 5, width: 45, height: 26, x: 5, y: -1, toJSON() {} });
        await f.script.showMoreMessages(1);
        expect(chat.scrollTop).toBe(20);
        expect(chat.scrollTop).not.toBe(chat.scrollHeight);
    });

    test.each(['formatter', 'media', 'macro flush'])('leaves prior rows untouched when paging fails during %s', async failure => {
        const options = failure === 'macro flush'
            ? { browserMacros: { initialize: async () => {}, flush: async () => { throw Error('macro flush failed'); } } }
            : failure === 'media'
                ? { browserMedia: () => ({ dispose() {}, appendMediaToMessage() { throw Error('media render failed'); } }) }
                : {};
        const data = messages(3);
        if (failure === 'media') data[1].extra = { image: 'https://media.invalid/image.png' };
        const f = await swipeRuntime(data, {}, options);
        const chat = f.window.document.getElementById('chat');
        const retained = f.window.document.createElement('div');
        retained.className = 'mes'; retained.setAttribute('mesid', '2'); retained.innerHTML = '<div class="mes_text">Existing page</div>';
        chat.replaceChildren(retained);
        const before = chat.innerHTML;
        if (failure === 'formatter') f.script.messageFormatting = text => { if (text === 'History 1') throw Error('formatter failed'); return text; };
        await expect(f.script.showMoreMessages(1)).rejects.toThrow(failure === 'formatter' ? 'formatter failed' : failure === 'media' ? 'media render failed' : 'macro flush failed');
        expect(chat.innerHTML).toBe(before);
        expect(chat.querySelector('.mes[mesid="2"]')).toBe(retained);
        expect(f.request).not.toHaveBeenCalled();
    });

    test('adds a clickable marker to a truncated initial mount and removes it after the click loads history', async () => {
        const f = await swipeRuntime(messages(4));
        const chat = f.window.document.getElementById('chat');
        const mounted = f.rows.slice(2);
        for (const row of mounted) row.setAttribute('ch_name', 'Ada');
        chat.replaceChildren(...mounted);
        await f.script.renderInitialChat([{ index: 2, isUser: false }, { index: 3, isUser: false }]);
        const marker = chat.querySelector('#show_more_messages');
        expect(marker?.tagName).toBe('BUTTON');
        expect(marker.textContent).toBe('Show more messages');
        f.window.__extensionChatLimit = 2;
        const loaded = new Promise(resolve => f.eventSource.once('more_messages_loaded', resolve));
        marker.click();
        await loaded;
        expect(messageRows(chat).map(row => row.getAttribute('mesid'))).toEqual(['0', '1', '2', '3']);
        expect(chat.querySelector('#show_more_messages')).toBeNull();
        expect(f.request).not.toHaveBeenCalled();
    });

    test('reports a failed marker click through the available diagnostic without changing the page', async () => {
        let failFlush = false;
        const diagnostic = jest.fn();
        const f = await swipeRuntime(messages(3), {}, {
            diagnostic,
            browserMacros: { initialize: async () => {}, flush: async () => { if (failFlush) throw Error('marker flush failed'); } },
        });
        isolateTimers(f.window);
        f.window.__extensionChatLimit = 1;
        await f.script.printMessages();
        const chat = f.window.document.getElementById('chat');
        const before = chat.innerHTML;
        failFlush = true;
        const reported = new Promise(resolve => diagnostic.mockImplementation(resolve));
        chat.querySelector('#show_more_messages').click();
        await reported;
        expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({ message: 'marker flush failed' }));
        expect(chat.innerHTML).toBe(before);
    });

    test.each(['clear', 'dispose', 'container replacement'])('ignores a retained Show More click after %s', async boundary => {
        const f = await swipeRuntime(messages(3));
        isolateTimers(f.window);
        f.window.__extensionChatLimit = 1;
        await f.script.printMessages();
        const chat = f.window.document.getElementById('chat');
        const stale = chat.querySelector('#show_more_messages');
        if (boundary === 'clear') await f.script.clearChat();
        else if (boundary === 'dispose') f.window.dispatchEvent(new f.window.Event('pagehide'));
        else {
            const replacement = f.window.document.createElement('div'); replacement.id = 'chat'; replacement.textContent = 'New page'; chat.replaceWith(replacement);
        }
        stale.click();
        await Promise.resolve();
        expect(f.request).not.toHaveBeenCalled();
        if (boundary === 'clear') expect(chat.childNodes).toHaveLength(0);
        if (boundary === 'container replacement') expect(f.window.document.getElementById('chat').textContent).toBe('New page');
    });

    test.each(['clear', 'dispose', 'container replacement'])('fences a page waiting for macro flush after %s', async boundary => {
        let release;
        const flushed = new Promise(resolve => { release = resolve; });
        const f = await swipeRuntime(messages(3), {}, { browserMacros: { initialize: async () => {}, flush: () => flushed } });
        const chat = f.window.document.getElementById('chat');
        chat.replaceChildren();
        const pending = f.script.showMoreMessages(1);
        if (boundary === 'clear') await f.script.clearChat();
        else if (boundary === 'dispose') f.window.dispatchEvent(new f.window.Event('pagehide'));
        else {
            const replacement = f.window.document.createElement('div'); replacement.id = 'chat'; replacement.textContent = 'New page'; chat.replaceWith(replacement);
        }
        release();
        await expect(pending).rejects.toThrow(/changed|cleared/);
        if (boundary === 'clear') expect(chat.childNodes).toHaveLength(0);
        if (boundary === 'container replacement') expect(f.window.document.getElementById('chat').textContent).toBe('New page');
        expect(f.request).not.toHaveBeenCalled();
    });

    test('rejects competing page and redraw operations while a macro flush is pending', async () => {
        let release;
        const flushed = new Promise(resolve => { release = resolve; });
        const f = await swipeRuntime(messages(3), {}, { browserMacros: { initialize: async () => {}, flush: () => flushed } });
        const chat = f.window.document.getElementById('chat');
        chat.replaceChildren();
        const pending = f.script.showMoreMessages(1);
        await expect(f.script.showMoreMessages(1)).rejects.toThrow('already in progress');
        await expect(f.script.printMessages()).rejects.toThrow('already in progress');
        release();
        await expect(pending).resolves.toBeUndefined();
        expect(messageRows(chat).map(row => row.getAttribute('mesid'))).toEqual(['2']);
    });

    test('standalone history helpers reject without native requests', async () => {
        const request = jest.fn();
        const script = runtime({ request }).script;
        expect(() => script.getFirstDisplayedMessageId()).toThrow('isolated browser chat context is not loaded');
        await expect(script.showMoreMessages()).rejects.toThrow('isolated browser chat context is not loaded');
        expect(request).not.toHaveBeenCalled();
    });
});
