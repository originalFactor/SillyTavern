import fs from 'node:fs';
import ts from 'typescript';
import { parseHTML } from 'linkedom';
import { describe, expect, jest, test } from '@jest/globals';

function load(relative) {
    const source = fs.readFileSync(new URL(relative, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const exports = {};
    new Function('exports', outputText)(exports);
    return exports;
}
const { installExtensionCompatibility } = load('../src/headless/extension-runtime/compatibility.ts');
const { installExtensionScript } = load('../src/headless/extension-runtime/script.ts');
const { installExtensionRuntime } = load('../src/headless/extension-runtime/core.ts');

// Use the real source script tag facade, including its root-document retirement
// checks and immutable admitted snapshot; no broker command callback is involved.
async function fixture({ mode = 'manual', data = true, initialize = true, enums = true, display = true,
    selection = { characterId: 0 }, map, importPreview = null, importResult = 'false',
    characters = [{ name: 'Ada', avatar: 'ada.png' }, { name: 'Empty', avatar: 'empty.png' }] } = {}) {
    const { window, document } = parseHTML('<html><body><div id="chat"></div></body></html>');
    window.parent = window;
    const createElement = document.createElement.bind(document);
    document.createElement = (...args) => {
        const element = createElement(...args);
        if (args[0] === 'dialog') {
            element.showModal = () => { element.open = true; element.setAttribute('open', ''); };
            element.close = () => { element.open = false; element.removeAttribute('open'); };
        }
        return element;
    };
    const warnings = [], requests = [];
    const mutateTag = jest.fn(async () => 'false');
    const previewTagImport = jest.fn(async () => importPreview), importTags = jest.fn(async () => importResult);
    let importActive = true;
    window.toastr = { options: {}, subscribe() {}, warning: (...args) => warnings.push(args), success: jest.fn(), error: jest.fn() };
    const core = installExtensionRuntime(window, { unsupported: name => { throw Error(name); }, clean: value => value, diagnostic: error => { throw error; } }, {}, 'en-US');
    const unsupported = name => { throw Error(name); };
    const tags = {};
    const snapshot = {
        tags: [{ id: 'z', name: 'Zed', sort_order: 0 }, { id: 'c', name: 'Café', sort_order: 1 },
            { id: 'other-c', name: 'CAFE', sort_order: 2 }, { id: 'comma', name: 'A,B', sort_order: 3 }, { id: 'ss', name: 'ss' }],
        tagMap: map ?? { 'ada.png': ['comma', 'c', 'unknown', 'c', 'z'], team: ['z'], collision: ['z'] },
        tagSortMode: mode, connectionProfiles: [],
    };
    const groups = [{ id: 'team', name: 'Téam', chats: ['shared'], members: ['ada.png'] }, { id: 'unassigned', name: 'No map', members: [] },
        { id: 'collision', name: 'Ada', members: [] }];
    const request = async operation => {
        requests.push(operation);
        if (operation === 'characters.snapshot') return structuredClone({ characters, ...selection });
        if (operation === 'chat.snapshot') return { bound: true, chat: [], chatMetadata: {} };
        if (operation === 'provider.status') return 'no_connection';
        if (operation === 'enums.snapshot') return structuredClone(snapshot);
        if (operation === 'groups.snapshot') return structuredClone(groups);
        throw Error(`Unexpected native request: ${operation}`);
    };
    let script;
    let substitute = value => value === '{{char}}' ? 'Ada' : value == null ? '' : String(value);
    let findCharacter = (name, options) => script.findCharacterSync(name, options);
    const context = { get characters() { return script.characters; }, get characterId() { return script.this_chid; },
        get groupId() { return script.selectionGroupId; }, substituteParams: value => substitute(value) };
    const deleteCharacter = jest.fn(async (_index, _character, _deleteChats, confirm) => String(await confirm()));
    const duplicateCharacter = jest.fn(async avatar => avatar.replace('.png', '_1.png'));
    const createSlashCharacter = jest.fn(async (prepare, select) => ({ fields: await prepare(), select }));
    const openSourceChat = jest.fn(async () => {});
    const modules = installExtensionCompatibility(window, { unsupported, utils: core.utils, request, tags, browserDataEnabled: data, mutateTag,
        sourceGroups: data, openSourceChat, deleteCharacter, duplicateCharacter,
        createSlashCharacter,
        previewTagImport, importTags, popup: core.popup, isTagImportActive: () => importActive,
        getContext: () => context, findCharacter: (name, options) => findCharacter(name, options), extensionName: 'root-source', thirdParty: false });
    Object.assign(tags, modules['/scripts/tags.js']);
    script = installExtensionScript(window, { unsupported, request, tags, browserDataEnabled: data, utils: {},
        cleanup: { async initialize() {} }, ...(display ? { browserDisplay: { async initialize() {} } } : {}) });
    if (initialize) await script.initialize();
    if (enums) await modules['/scripts/slash-commands/SlashCommandCommonEnumsProvider.js'].initialize();
    requests.length = 0;
    return { window, document, snapshot, requests, warnings, script, modules, tags, mutateTag, previewTagImport, importTags, popup: core.popup,
        openSourceChat, deleteCharacter, duplicateCharacter, createSlashCharacter,
        retireImport() { importActive = false; },
        setSubstitute(value) { substitute = value; },
        setFindCharacter(value) { findCharacter = value; },
        commands: modules['/scripts/slash-commands/SlashCommandParser.js'].SlashCommandParser.commands };
}

describe('browser chat navigation', () => {
    test('prefers the current card to a group with the same name, falls back to accent-insensitive groups and skips misses', async () => {
        const { commands, openSourceChat } = await fixture();
        expect(await commands.go.callback({}, 'aDa')).toBe('Ada');
        expect(await commands.char.callback({}, 'empty.png')).toBe('Empty');
        expect(await commands.go.callback({}, 'TEAM')).toBe('Téam');
        expect(await commands.go.callback({}, 'Missing')).toBe('');
        await expect(commands.go.callback({ _abortController: { signal: { aborted: true } } }, 'Ada')).rejects.toThrow('cancelled');
        expect(openSourceChat.mock.calls.map(([target]) => target)).toEqual([{ index: 0 }, { index: 1 }, { groupId: 'team' }]);
    });
    test('uses only assigned tag names with exact, prefix and substring priority and ignores deleted avatars and groups', async () => {
        const { commands, openSourceChat } = await fixture({ map: { 'ada.png': ['c'], 'empty.png': ['other-c'], 'gone.png': ['other-c'], team: ['z'] } });
        const run = name => commands.random.callback({}, name);
        expect(await run('CAFE')).toBe('Empty');
        expect(await run('caf')).toBe('Ada');
        expect(await run('AfÉ')).toBe('Ada');
        expect(await run('Zed')).toBe('');
        expect(await run('A,B')).toBe('');
        expect(openSourceChat.mock.calls.map(([target]) => target)).toEqual([{ index: 1 }, { index: 0 }, { index: 0 }]);
        const only = await fixture({ characters: [{ name: 'One', avatar: 'one.png' }] });
        expect(await only.commands.random.callback({})).toBe('One');
    });
    test('only opens an attached group conversation in the owning frame', async () => {
        const { modules, openSourceChat, window } = await fixture();
        const { openGroupChat } = modules['/scripts/group-chats.js'];
        await openGroupChat('team', 'unattached');
        await openGroupChat('team', 'shared');
        window.dispatchEvent(new window.Event('pagehide'));
        await expect(openGroupChat('team', 'shared')).rejects.toThrow('not active');
        expect(openSourceChat.mock.calls).toEqual([[{ groupId: 'team' }, 'shared']]);
    });
    test('does not register target-changing commands without browser data approval', async () => {
        const { commands } = await fixture({ data: false });
        for (const key of ['go', 'char', 'random']) expect(commands[key]).toBeUndefined();
    });
});

describe('browser character writes', () => {
    test('avatar=prompt requires file approval even if resize is disabled', async () => {
        const f = await fixture();
        await expect(f.commands['char-create'].callback({ name: 'New', select: 'false', avatar: 'PROMPT', avatarPromptResize: 'false' })).rejects.toThrow('account files approval');
    });
    test('card forms route selection, reject closures, and skip no-op updates', async () => {
        const f = await fixture();
        const create = f.commands['char-create'].callback, update = f.commands['char-update'].callback;
        for (const select of [undefined, 'true', 'false']) {
            await create({ name: 'New', ...(select ? { select } : {}) });
            expect(f.createSlashCharacter).toHaveBeenLastCalledWith(expect.any(Function), select !== 'false');
        }
        await expect(create({ name: 'New', select: {} })).rejects.toThrow('text');
        await expect(update({ char: 'Ada', description: {} })).rejects.toThrow('text');
        expect(await create({ name: '  ', select: 'false' })).toBe('');
        expect(await update({ char: 'Missing', description: 'no' })).toBe('');
        expect(await update({ avatarPromptResize: 'true', talkativeness: 'invalid' })).toBe('ada.png');
    });
    test('missing targets never publish changes and duplication selects only on request', async () => {
        const f = await fixture({ selection: {} });
        expect(await f.commands['char-delete'].callback({})).toBe('false');
        expect(await f.commands['char-delete'].callback({ char: 'Missing', silent: 'true' })).toBe('false');
        await expect(f.commands['char-delete'].callback({ deleteChats: ['true'] })).rejects.toThrow('text');
        expect(await f.commands.dupe.callback({ char: 'Missing', select: 'true' })).toBe('');
        expect(f.deleteCharacter).not.toHaveBeenCalled(); expect(f.duplicateCharacter).not.toHaveBeenCalled();
        expect(await f.commands.dupe.callback({ char: 'Ada' })).toBe('ada_1.png');
        expect(f.duplicateCharacter).toHaveBeenLastCalledWith('ada.png', false);
        expect(await f.commands.dupe.callback({ char: 'Ada', select: 'true' })).toBe('ada_1.png');
        expect(f.duplicateCharacter).toHaveBeenLastCalledWith('ada.png', true);
        const blocked = await fixture({ data: false });
        expect(blocked.commands['char-delete']).toBeUndefined(); expect(blocked.commands.dupe).toBeUndefined();
    });
    test('confirmation renders the literal name and defaults to preserving chats', async () => {
        const name = '<img src=x onerror=bad()>';
        const f = await fixture({ characters: [{ name, avatar: 'ada.png' }] });
        const result = f.commands['char-delete'].callback({});
        const dialog = f.popup.Popup.util.popups.at(-1);
        expect(dialog.dlg.textContent).toContain(name);
        expect(dialog.dlg.querySelector('img')).toBeNull();
        expect(f.deleteCharacter.mock.calls[0][2]).toBe(false);
        await dialog.completeNegative();
        expect(await result).toBe('false');
    });
});

describe('browser character query returns', () => {
    const characters = [
        { avatar: 'first.png', name: 'Écho', creatorcomment: 'Legacy notes' },
        { avatar: 'second.png', name: 'Echo', chat: 'selected', data: { chat: 'stale', tags: ['A', 'B'], extensions: { talkativeness: 0, fav: true }, extra: { nested: true } } },
        { avatar: 'echo.png', name: 'Other' },
    ];
    test('filters assigned tags before current, avatar and name priority and respects quiet', async () => {
        const { commands, warnings, requests } = await fixture({ characters, selection: { groupId: 'team', groupMembers: ['second.png', 'first.png'] },
            map: { 'first.png': ['c', 'z'], 'second.png': ['z'], 'echo.png': ['other-c'] } });
        const find = commands['char-find'].callback;
        expect(find({}, 'echo')).toBe('second.png');
        expect(warnings).toHaveLength(1);
        expect(find({ quiet: 'on' }, 'echo')).toBe('second.png');
        expect(warnings).toHaveLength(1);
        expect(commands.findchar.callback({ preferCurrent: 'off' }, 'echo')).toBe('echo.png');
        expect(find({ tag: ['Zed', 'Café'] }, 'Echo')).toBe('first.png');
        expect(find({ tag: ['Café'] }, 'echo.png')).toBe('');
        expect(find({ tag: ['café'] }, '')).toBe('');
        expect(find({ tag: ['CAFE'] }, '')).toBe('echo.png');
        expect(find({ tag: ['A'] }, 'second.png')).toBe('');
        expect(requests).toEqual([]);
        expect(() => find({ tag: ['Zed', {}] }, '')).toThrow(/array of strings/);
        expect(() => find({ quiet: [] }, '')).toThrow(/quiet/);
        expect((await fixture({ data: false })).commands.findchar).toBeUndefined();
    });
    test('resolves explicit duplicates in member order while the implicit query follows the active speaker', async () => {
        const { commands, warnings, requests, script } = await fixture({ characters, selection: { groupId: 'team', groupMembers: ['second.png', 'first.png'] } });
        const query = commands['char-get'].callback, alias = commands['char-data'].callback;
        expect(await query()).toBe('');
        script.setGroupCharacter(0);
        expect(await query({ field: 'creator_notes' })).toBe('Legacy notes');
        expect(await alias({ char: 'echo', field: 'avatar' })).toBe('second.png');
        expect(await query({ char: 'echo.png', field: 'name' })).toBe('Other');
        script.setGroupCharacter(undefined);
        expect(await alias({ char: 'missing' })).toBe('');
        expect(warnings).toEqual([['No character selected and no char argument provided'], ['Multiple characters found for given conditions.'], ['Character "missing" not found']]);
        expect(requests).toEqual([]);
    });
    test('keeps active chat, typed fields and literal tags separate from the full projection', async () => {
        const { commands } = await fixture({ characters, selection: { characterId: 1 } });
        const query = commands['char-get'].callback;
        const result = JSON.parse(await query());
        expect(result).toMatchObject({ avatar: 'second.png', chat: 'selected', tags: ['A', 'B'], talkativeness: 0, fav: true });
        expect(result).not.toHaveProperty('extra');
        expect(await query({ field: 'chat' })).toBe('selected');
        expect(await query({ field: 'tags', return: 'object' })).toBe('"A, B"');
        expect(await query({ field: 'extra', return: 'object' })).toBe('{"nested":true}');
        expect(await query({ field: 'extra' })).toBe('[object Object]');
        expect(await query({ field: 'talkativeness' })).toBe('0');
        expect(await query({ field: 'fav' })).toBe('true');
        for (const field of ['missing', 'constructor', 'toString']) expect(await query({ field, return: 'chat-html' })).toBe('');
        expect((await fixture({ data: false })).commands['char-get']).toBeUndefined();
    });
});

describe('source tag module name lookup', () => {
    test.each([
        ['selected character', undefined, {}, 'ada.png'],
        ['empty selected character', '', {}, 'ada.png'],
        ['case-insensitive character', 'ADA', {}, 'ada.png'],
        ['exact avatar', 'ada.png', {}, 'ada.png'],
        ['avatar suffix', 'ada', {}, 'ada.png'],
        ['accent-insensitive group', 'TEAM', {}, 'team'],
        ['character before same-name group', 'Ada', {}, 'ada.png'],
        ['selected group', undefined, { selection: { groupId: 'team', groupMembers: ['ada.png'], characterId: 0 } }, 'team'],
        ['known character without mapping', 'Empty', {}, 'empty.png'],
        ['unmapped group', 'No map', {}, null],
        ['missing literal macro name', '{{char}}', {}, null],
        ['untrimmed name', ' Ada', {}, null],
        ['avatar case mismatch', 'ADA.PNG', {}, null],
        ['no selected entity', undefined, { selection: {} }, null],
    ])('resolves %s without macros, native requests or settings writes', async (_label, name, options, expected) => {
        const view = await fixture(options), before = JSON.stringify(view.snapshot);
        view.setSubstitute(() => { throw Error('Direct source names must stay literal'); });
        expect(view.tags.searchCharByName(name)).toBe(expected);
        expect(view.warnings).toEqual(expected === null ? [[`Character ${name} not found.`]] : []);
        expect(JSON.stringify(view.snapshot)).toBe(before);
        expect(view.requests).toEqual([]);
    });
    test('uses source selected-character preference and duplicate diagnostics without suppressing findChar warnings', async () => {
        const view = await fixture({ characters: [{ name: 'Twin', avatar: 'a.png' }, { name: 'Twin', avatar: 'b.png' }], selection: { characterId: 1 } });
        expect(view.tags.searchCharByName('Twin')).toBe('b.png');
        expect(view.warnings).toEqual([]);
        const unselected = await fixture({ characters: [{ name: 'Twin', avatar: 'a.png' }, { name: 'Twin', avatar: 'b.png' }], selection: {} });
        expect(unselected.tags.searchCharByName('Twin', { suppressLogging: true })).toBe('a.png');
        expect(unselected.warnings).toEqual([['Multiple characters found for given conditions.']]);
    });
    test('suppresses only the missing-name warning and returns null rather than an empty key', async () => {
        const view = await fixture();
        expect(view.tags.searchCharByName('missing', { suppressLogging: true })).toBeNull();
        expect(view.tags.searchCharByName('missing', { suppressLogging: false })).toBeNull();
        expect(view.tags.searchCharByName('missing')).toBeNull();
        expect(view.warnings).toEqual([['Character missing not found.'], ['Character missing not found.']]);
        expect(view.requests).toEqual([]);
    });
    test.each([
        ['denied', { data: false }], ['unloaded', { initialize: false }],
        ['no display', { display: false }], ['unloaded enums', { enums: false }],
    ])('rejects %s before reading caller options', async (_label, options) => {
        const view = await fixture(options), getter = jest.fn(() => true);
        expect(() => view.tags.searchCharByName('missing', { get suppressLogging() { return getter(); } })).toThrow(/approved browser|authorized enum/);
        expect(getter).not.toHaveBeenCalled();
        expect(view.warnings).toEqual([]);
    });
    test.each(['pagehide', 'freeze', 'child', 'document'])('rejects %s retirement before reading caller options', async kind => {
        const view = await fixture(), getter = jest.fn(() => true);
        if (kind === 'child') view.window.parent = {};
        else if (kind === 'document') Object.defineProperty(view.document, 'defaultView', { configurable: true, value: {} });
        else view.window.dispatchEvent(new view.window.Event(kind));
        expect(() => view.tags.searchCharByName('missing', { get suppressLogging() { return getter(); } })).toThrow(/realm is retired/);
        expect(getter).not.toHaveBeenCalled();
    });
    test.each(['options', 'lookup', 'warning'])('rechecks retirement during %s without returning stale data', async kind => {
        const view = await fixture(), retire = () => view.window.dispatchEvent(new view.window.Event('pagehide'));
        const options = kind === 'options' ? { get suppressLogging() { retire(); return false; } } : {};
        if (kind === 'lookup') view.setFindCharacter(() => { retire(); return { index: 0 }; });
        if (kind === 'warning') view.window.toastr.warning = retire;
        expect(() => view.tags.searchCharByName('missing', options)).toThrow(/realm is retired/);
        expect(view.requests).toEqual([]);
        expect(view.warnings).toEqual([]);
    });
});

describe('source browser read-only tag commands', () => {
    test.each([
        ['manual', 'Zed, Café, Café, A,B'],
        ['alphabetical', 'A,B, Café, Café, Zed'],
        ['by_entries', 'A,B, Café, Café, Zed'],
    ])('lists literal commas, duplicate assignments and source %s ordering locally', async (mode, expected) => {
        const view = await fixture({ mode });
        const list = view.commands['tag-list'];
        expect(list.callback({ name: 'ada.png' })).toBe(expected);
        expect(list.callback({ name: 'Ada' })).toBe(expected);
        expect(list.callback({})).toBe(expected);
        expect(list.namedArgumentList[0].defaultValue).toBe('{{char}}');
        expect(list.returns).toBe('Comma-separated list of all assigned tags');
        expect(view.requests).toEqual([]);
        expect(view.snapshot.tagMap['ada.png']).toEqual(['comma', 'c', 'unknown', 'c', 'z']);
    });
    test('does not reinterpret parser-expanded literal macro text, while enum queries still expand once', async () => {
        const view = await fixture({ characters: [{ name: '{{char}}', avatar: 'literal.png' }], map: { 'literal.png': ['z'] } });
        const expand = jest.fn(() => { throw Error('Callbacks must not expand source arguments again'); });
        view.setSubstitute(expand);
        expect(view.commands['tag-list'].callback({ name: '{{char}}' })).toBe('Zed');
        expect(view.commands['tag-exists'].callback({ name: '{{char}}' }, 'Zed')).toBe('true');
        expect(expand).not.toHaveBeenCalled();
        const ordinary = await fixture();
        expect(ordinary.commands['tag-list'].callback({ name: '{{char}}' })).toBe('');
        const enumExpand = jest.fn(() => 'Ada');
        ordinary.setSubstitute(enumExpand);
        const provider = ordinary.modules['/scripts/slash-commands/SlashCommandCommonEnumsProvider.js'].commonEnumProviders.tagsForChar('existing');
        expect(provider({ namedArgumentList: [{ name: 'name', value: '{{char}}' }] }, {}).map(tag => tag.value)).toEqual(['Zed', 'Café', 'A,B']);
        expect(enumExpand).toHaveBeenCalledTimes(1);
        expect(enumExpand).toHaveBeenCalledWith('{{char}}');
        expect(view.requests).toEqual([]);
        expect(ordinary.requests).toEqual([]);
    });
    test('matches accent/case exactly, keeps leading spaces and commas literal, and uses the first matching tag', async () => {
        const view = await fixture();
        const exists = view.commands['tag-exists'];
        expect(exists.callback({ name: 'ADA' }, 'CAFE')).toBe('true');
        expect(exists.callback({ name: 'ada.png' }, 'A,B')).toBe('true');
        expect(exists.callback({}, ' Café')).toBe('false');
        expect(exists.callback({}, 'ß')).toBe('false');
        expect(exists.callback({}, '')).toBe('false');
        expect(exists.namedArgumentList[0].defaultValue).toBe('{{char}}');
        expect(exists.unnamedArgumentList[0].isRequired).toBe(true);
        const secondOnly = await fixture({ map: { 'ada.png': ['other-c'] } });
        expect(secondOnly.commands['tag-exists'].callback({}, 'café')).toBe('false');
        expect(secondOnly.commands['tag-list'].callback({})).toBe('CAFE');
        expect(view.requests).toEqual([]);
    });
    test('prefers explicit characters to same-name groups, resolves accented groups, and falls back to selected group', async () => {
        const view = await fixture({ selection: { groupId: 'team', groupMembers: ['ada.png'], characterId: 0 } });
        expect(view.commands['tag-list'].callback({ name: 'Ada' })).toBe('Zed, Café, Café, A,B');
        expect(view.commands['tag-list'].callback({ name: 'TEAM' })).toBe('Zed');
        expect(view.commands['tag-list'].callback({})).toBe('Zed');
        expect(view.commands['tag-exists'].callback({}, 'zed')).toBe('true');
        expect(view.requests).toEqual([]);
    });
    test('leaves absent character/group assignment maps untouched and returns source missing-entity strings', async () => {
        const view = await fixture();
        for (const name of ['Empty', 'No map', 'missing']) {
            expect(view.commands['tag-list'].callback({ name })).toBe('');
            expect(view.commands['tag-exists'].callback({ name }, 'Zed')).toBe('false');
        }
        expect(Object.hasOwn(view.snapshot.tagMap, 'empty.png')).toBe(false);
        expect(Object.hasOwn(view.snapshot.tagMap, 'unassigned')).toBe(false);
        expect(view.modules['/scripts/slash-commands/SlashCommandCommonEnumsProvider.js'].commonEnumProviders.tagsForChar('existing')({ namedArgumentList: [{ name: 'name', value: 'Empty' }] }, {}).map(tag => tag.value)).toEqual([]);
        expect(view.commands['tag-list'].callback({ name: 'Ada' })).toBe('Zed, Café, Café, A,B');
        expect(view.requests).toEqual([]);
    });
    test.each([
        ['denied data', { data: false }], ['unloaded tag data', { initialize: false }],
        ['missing source facade', { display: false }], ['unloaded enums', { enums: false }],
    ])('rejects %s before touching caller getters', async (_label, options) => {
        const view = await fixture(options);
        const getter = jest.fn(() => { throw Error('Caller getter must not run'); });
        const args = Object.defineProperty({}, 'name', { get: getter });
        for (const command of ['tag-list', 'tag-exists']) expect(() => view.commands[command].callback(args, 'Zed')).toThrow(/approved browser|authorized enum/);
        expect(getter).not.toHaveBeenCalled();
        expect(view.requests).toEqual([]);
    });
    test.each(['pagehide', 'freeze', 'child', 'document'])('rejects %s ownership loss before caller getters, including false/empty branches', async kind => {
        const view = await fixture();
        if (kind === 'child') view.window.parent = {};
        else if (kind === 'document') Object.defineProperty(view.document, 'defaultView', { configurable: true, value: {} });
        else view.window.dispatchEvent(new view.window.Event(kind));
        const getter = jest.fn(() => 'missing');
        const args = Object.defineProperty({}, 'name', { get: getter });
        for (const command of ['tag-list', 'tag-exists']) expect(() => view.commands[command].callback(args, '')).toThrow(/realm is retired/);
        expect(getter).not.toHaveBeenCalled();
        expect(view.requests).toEqual([]);
    });
    test.each(['getter', 'lookup'])('rechecks ownership after %s user code without continuing source reads', async kind => {
        const view = await fixture();
        const retire = () => view.window.dispatchEvent(new view.window.Event('pagehide'));
        let args = { name: 'Ada' };
        const coercion = jest.fn(() => 'Ada');
        if (kind === 'getter') args = Object.defineProperty({}, 'name', { get() { retire(); return { toString: coercion }; } });
        if (kind === 'lookup') view.setFindCharacter(() => { retire(); return { index: 0 }; });
        expect(() => view.commands['tag-exists'].callback(args, 'Zed')).toThrow(/realm is retired/);
        expect(coercion).not.toHaveBeenCalled();
        expect(view.requests).toEqual([]);
    });
    test.each(['array', 'closure', 'object'])('rejects %s names and tag values without string coercion or native requests', async kind => {
        const view = await fixture();
        const coercion = jest.fn(() => 'Ada');
        const value = kind === 'array' ? ['Ada'] : kind === 'closure' ? { execute() {} } : {};
        Object.defineProperty(value, 'toString', { value: coercion });
        for (const command of ['tag-list', 'tag-exists']) {
            expect(() => view.commands[command].callback({ name: value }, 'Zed')).toThrow('name must be a string');
        }
        coercion.mockReturnValue('Zed');
        expect(() => view.commands['tag-exists'].callback({ name: 'Ada' }, value)).toThrow('Tag name must be a string');
        expect(coercion).not.toHaveBeenCalled();
        expect(view.requests).toEqual([]);
    });
});

describe('source browser managed tag mutation callbacks', () => {
    test.each(['add', 'remove'])('routes /tag-%s without second macro expansion', async action => {
        const view = await fixture();
        const expand = jest.fn(() => { throw Error('No second expansion'); });
        view.setSubstitute(expand);
        const before = structuredClone(view.snapshot);
        await expect(view.commands[`tag-${action}`].callback({ name: '{{char}}' }, '{{tag}}')).resolves.toBe('false');
        expect(view.mutateTag).toHaveBeenCalledWith(action, '{{char}}', '{{tag}}');
        expect(expand).not.toHaveBeenCalled();
        expect(view.snapshot).toEqual(before);
        expect(view.requests).toEqual([]);
    });
    test.each([{ data: false }, { initialize: false }, { enums: false }, { display: false }])('denies unavailable owner/data before caller getters %#', async options => {
        const view = await fixture(options), getter = jest.fn(() => 'Ada');
        const args = Object.defineProperty({}, 'name', { get: getter });
        for (const action of ['add', 'remove']) expect(() => view.commands[`tag-${action}`].callback(args, 'Zed')).toThrow();
        expect(getter).not.toHaveBeenCalled();
        expect(view.mutateTag).not.toHaveBeenCalled();
    });
    test.each(['pagehide', 'freeze', 'child', 'document', 'getter'])('rejects %s retirement without coercion or mutation', async kind => {
        const view = await fixture(), coercion = jest.fn(() => 'Ada');
        const retire = () => view.window.dispatchEvent(new view.window.Event('pagehide'));
        if (kind === 'child') view.window.parent = {};
        else if (kind === 'document') Object.defineProperty(view.document, 'defaultView', { configurable: true, value: {} });
        else if (kind !== 'getter') retire();
        const getter = jest.fn(() => { if (kind === 'getter') retire(); return { toString: coercion }; });
        const args = Object.defineProperty({}, 'name', { get: getter });
        for (const action of ['add', 'remove']) expect(() => view.commands[`tag-${action}`].callback(args, '')).toThrow(/retired/);
        if (kind !== 'getter') expect(getter).not.toHaveBeenCalled();
        expect(coercion).not.toHaveBeenCalled();
        expect(view.mutateTag).not.toHaveBeenCalled();
    });
    test.each([{}, [], { execute() {} }, null, 0])('rejects nonstring names/tags %p', async value => {
        const view = await fixture();
        for (const action of ['add', 'remove']) {
            expect(() => view.commands[`tag-${action}`].callback({ name: value }, 'Zed')).toThrow('name must be a string');
            expect(() => view.commands[`tag-${action}`].callback({}, value)).toThrow('Tag name must be a string');
        }
        expect(view.mutateTag).not.toHaveBeenCalled();
    });
});

describe('source browser tag import callback and real Popup', () => {
    const preview = (mode = 'ask') => ({ revision: 'b'.repeat(64), characterName: '<Ada>', mode, candidates: [
        { kind: 'existing', name: 'Known' }, { kind: 'new', name: '<img src=x onerror=bad()>' }, { kind: 'new', name: 'Duplicate' }, { kind: 'folder', name: 'Folder' },
    ] });
    const open = async view => {
        const pending = view.commands['tag-import'].callback({ name: '{{char}}', mode: 'ask' });
        await Promise.resolve();
        const instance = view.popup.Popup.util.popups.at(-1);
        expect(instance).toBeDefined();
        return { pending, instance };
    };
    test.each([1, 2, 3, 4])('Popup action %s honors deselections, grouped names, and Remember my choice', async result => {
        const data = preview(), view = await fixture({ importPreview: data });
        view.setSubstitute(() => { throw Error('Do not expand source arguments twice'); });
        const { pending, instance } = await open(view);
        expect(instance.dlg.querySelectorAll('fieldset')).toHaveLength(3);
        expect([...instance.dlg.querySelectorAll('legend')].map(item => item.textContent)).toEqual(['Existing tags', 'New tags', 'Folder tags']);
        expect(instance.dlg.querySelector('img')).toBeNull();
        expect(instance.dlg.textContent).toContain('<img src=x onerror=bad()>');
        const checkboxes = [...instance.dlg.querySelectorAll('[data-tag-import-index]')];
        expect(checkboxes.every(checkbox => checkbox.checked)).toBe(true);
        checkboxes[2].checked = false;
        const remember = instance.dlg.querySelector('#import_remember_option'); expect(remember.checked).toBe(false); remember.checked = true;
        // Exercise the approved runtime's custom result-control button handler.
        instance.dlg.querySelector(`button[data-result="${result}"]`).click();
        await expect(pending).resolves.toBe('false');
        expect(view.previewTagImport).toHaveBeenCalledWith('{{char}}', 'ask');
        expect(view.importTags).toHaveBeenCalledWith('{{char}}', 'ask', data.revision, {
            action: result === 1 ? 'selected' : result === 2 ? 'none' : result === 3 ? 'all' : 'existing',
            selected: result === 2 ? [] : result === 4 ? [0, 3] : [0, 1, 3], remember: true,
        });
        expect(instance.dlg.isConnected).toBe(false);
    });
    test.each([0, null])('cancel %s ignores Remember and never commits', async result => {
        const view = await fixture({ importPreview: preview() }), { pending, instance } = await open(view);
        instance.dlg.querySelector('#import_remember_option').checked = true;
        await instance.complete(result); await expect(pending).resolves.toBe('false');
        expect(view.importTags).not.toHaveBeenCalled(); expect(view.window.toastr.error).not.toHaveBeenCalled();
    });
    test.each(['all', 'existing', 'none'])('saved %s derives the automatic decision without a popup', async mode => {
        const data = preview(mode), view = await fixture({ importPreview: data });
        await expect(view.commands['tag-import'].callback({})).resolves.toBe('false');
        expect(view.popup.Popup.util.popups).toEqual([]);
        expect(view.importTags).toHaveBeenCalledWith(undefined, undefined, data.revision, { action: mode, selected: mode === 'all' ? [0, 1, 2, 3] : mode === 'existing' ? [0, 3] : [], remember: false });
    });
    test.each([null, { ...preview(), candidates: [] }])('missing/empty preview does not open a popup or commit %#', async importPreview => {
        const view = await fixture({ importPreview });
        await expect(view.commands['tag-import'].callback({})).resolves.toBe('false');
        expect(view.popup.Popup.util.popups).toEqual([]); expect(view.importTags).not.toHaveBeenCalled();
    });
    test.each([{ data: false }, { initialize: false }, { display: false }])('denied root fails before caller getters %#', async options => {
        const view = await fixture(options), getter = jest.fn(() => 'Ada'), args = Object.defineProperty({}, 'name', { get: getter });
        await expect(view.commands['tag-import'].callback(args)).rejects.toThrow();
        expect(getter).not.toHaveBeenCalled(); expect(view.previewTagImport).not.toHaveBeenCalled();
    });
    test('expired popup cannot commit and remember-only retirement cannot toast or continue', async () => {
        const view = await fixture({ importPreview: preview() }), { pending, instance } = await open(view);
        view.window.dispatchEvent(new view.window.Event('pagehide'));
        await instance.complete(1); await expect(pending).rejects.toThrow('retired'); expect(view.importTags).not.toHaveBeenCalled();
        const other = await fixture({ importPreview: preview('all') });
        other.importTags.mockImplementationOnce(async () => { other.retireImport(); return 'false'; });
        await expect(other.commands['tag-import'].callback({})).rejects.toThrow('retired after publication');
        expect(other.window.toastr.success).not.toHaveBeenCalled(); expect(other.window.toastr.error).not.toHaveBeenCalled();
    });
});
