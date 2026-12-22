import fs from 'node:fs';
import ts from 'typescript';
import { describe, expect, test } from '@jest/globals';

function load(file) {
    const source = fs.readFileSync(new URL(`../src/headless/extension-runtime/${file}.ts`, import.meta.url), 'utf8');
    const exports = {};
    new Function('exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(exports);
    return exports;
}
const { createExtensionResourceReader } = load('resources');
const { installExtensionCompatibility } = load('compatibility');
const { installExtensionScript } = load('script');
const enumFile = '/scripts/slash-commands/SlashCommandCommonEnumsProvider.js';
const project = values => values.map(({ value, description, type, typeIcon }) => ({ value, description, type, typeIcon }));
const suggestions = values => values.map(value => ({ value, description: null, type: 'command', typeIcon: '🏷️' }));
const executor = value => ({ namedArgumentList: value === undefined ? [] : [{ name: 'name', value }] });
const defaults = () => ({ tags: [{ id: 'z', name: 'Last' }, { id: 'a', name: '{{incvar::notRun}}' }, { id: 'duplicate', name: 'First duplicate' }, { id: 'duplicate', name: 'Second duplicate' }], tag_map: { 'b.png': ['a', 'duplicate', 'missing'], team: ['z'], orphan: ['duplicate'] }, extension_settings: { connectionManager: { profiles: [{ name: 'Z', api_key: 'private', url: 'https://private.invalid' }, { name: 'A' }, { name: 'A' }] } } });
async function fixture({ settings = defaults(), groupId, characterId = 1, groupMembers = ['b.png', 'a.png'], macro = value => value === '{{char}}' ? 'Twin' : value || '' } = {}) {
    const calls = [], warnings = [], macros = [];
    const snapshot = { characters: [{ name: 'Twin', avatar: 'a.png' }, { name: 'Twin', avatar: 'b.png' }], characterId, ...(groupId ? { groupId, groupMembers } : {}) };
    const read = createExtensionResourceReader(async (path, init) => {
        calls.push([path, init]);
        if (path === '/settings') return { typed: structuredClone(settings) };
        if (path === '/groups') return [{ id: 'team', revision: 'a'.repeat(64), group: { name: 'Téam', members: groupMembers } }];
        throw Error('Unexpected API read: ' + path);
    });
    const unsupported = name => { throw Error(name); };
    const script = installExtensionScript({ toastr: { warning: value => warnings.push(value) } }, {
        unsupported, utils: {}, cleanup: { async initialize() {} },
        request: operation => operation === 'characters.snapshot' ? snapshot : operation === 'chat.snapshot' ? { bound: false, chat: [], chatMetadata: {} } : 'no_connection',
    });
    await script.initialize();
    const context = { get characters() { return script.characters; }, get characterId() { return script.this_chid; }, get groupId() { return script.selectionGroupId; }, substituteParams: value => { macros.push(value); return macro(value); } };
    const host = { unsupported, request: read, getContext: () => context, findCharacter: name => script.findCharacterSync(name), isSlashClosure: value => value?.closure === true };
    const module = installExtensionCompatibility({}, host)[enumFile];
    return { module, providers: module.commonEnumProviders, read, settings, calls, warnings, macros, snapshot, script, host };
}

describe('source tag and connection profile common enums', () => {
    test('projects only required fields and preserves source order, duplicate names/ids and orphan assignments', async () => {
        const f = await fixture();
        expect(() => f.providers.tags()()).toThrow('authorized enum settings');
        expect(() => f.providers.connectionProfiles({ includeNone: true })()).toThrow('authorized enum settings');
        await f.module.initialize();
        expect(project(f.providers.tags()())).toEqual(suggestions(['Last', '{{incvar::notRun}}', 'First duplicate', 'Second duplicate']));
        expect(project(f.providers.tags('assigned')())).toEqual(suggestions(['Last', '{{incvar::notRun}}', 'First duplicate', 'Second duplicate']));
        expect(f.providers.tags('invalid')()).toEqual([]);
        expect(project(f.providers.connectionProfiles({ includeNone: true })())).toEqual([{ value: '<None>', description: null, type: 'enum', typeIcon: '◊' }, ...['Z', 'A', 'A'].map(value => ({ value, description: null, type: 'name', typeIcon: '🖥️' }))]);
        expect(await f.read('enums.snapshot', {})).toEqual({ tags: f.settings.tags, tagMap: f.settings.tag_map, tagSortMode: 'manual', connectionProfiles: [{ name: 'Z' }, { name: 'A' }, { name: 'A' }] });
        expect(JSON.stringify(await f.read('enums.snapshot', {}))).not.toContain('private');
        expect(f.calls.map(([path]) => path)).toEqual(['/groups', '/settings']);
        expect(f.calls.every(([, init]) => init.method === undefined)).toBe(true);
        expect(f.macros).toEqual([]);
        f.providers.tags()()[0].value = 'consumer mutation';
        expect(f.providers.tags()()[0].value).toBe('Last');
    });
    test('uses current character preference before the catalog, expands only query macros, and resolves exact avatars and group names', async () => {
        const f = await fixture(); await f.module.initialize();
        const existing = f.providers.tagsForChar('existing');
        for (const name of [undefined, 'Twin', '{{char}}', 'b.png', 'b']) expect(project(existing(executor(name)))).toEqual(suggestions(['{{incvar::notRun}}', 'First duplicate']));
        expect(project(existing(executor('a.png')))).toEqual([]);
        expect(project(existing(executor('TEAM')))).toEqual(suggestions(['Last']));
        expect(project(existing(executor('missing')))).toEqual([]);
        expect(project(f.providers.tagsForChar('not-existing')(executor('Twin')))).toEqual(suggestions(['Last', 'Second duplicate']));
        expect(project(f.providers.tagsForChar()(executor('missing')))).toEqual(suggestions(f.settings.tags.map(tag => tag.name)));
        expect(f.providers.tagsForChar('invalid')(executor('Twin'))).toEqual([]);
        expect(f.macros).not.toContain('{{incvar::notRun}}');
        expect(f.warnings).toEqual([]);
        expect(await f.script.findCharacter('Twin')).toEqual({ name: 'Twin', index: 1 });
        expect(f.calls.map(([path]) => path)).toEqual(['/groups', '/settings']);
    });
    test('uses current group when unnamed but prefers ordered members for explicit names, and rejects missing members', async () => {
        const f = await fixture({ groupId: 'team' }); await f.module.initialize();
        expect(project(f.providers.tagsForChar('existing')(executor()))).toEqual(suggestions(['Last']));
        expect(project(f.providers.tagsForChar('existing')(executor('Twin')))).toEqual(suggestions(['{{incvar::notRun}}', 'First duplicate']));
        expect(f.warnings).toEqual(['Multiple characters found for given conditions.']);
        const broken = await fixture({ groupId: 'team', groupMembers: ['missing.png', 'b.png'] }); await broken.module.initialize();
        expect(() => broken.providers.tagsForChar('existing')(executor('Twin'))).toThrow('group member snapshot is unavailable');
    });
    test('uses source object id precedence without persisting newly initialized tag maps', async () => {
        const f = await fixture();
        // Loaded character snapshot is immutable; construct another admission for a card's opaque id.
        const snapshot = { characters: [{ name: 'Opaque', avatar: 'opaque.png', id: 'team' }], characterId: 0 };
        f.host.getContext = () => ({ ...snapshot, substituteParams: () => '' });
        const module = installExtensionCompatibility({}, f.host)[enumFile]; await module.initialize();
        expect(project(module.commonEnumProviders.tagsForChar('existing')(executor()))).toEqual(suggestions(['Last']));
        f.host.getContext = () => ({ characters: [{ name: 'New', avatar: 'new.png' }], characterId: 0, substituteParams: () => '' });
        expect(module.commonEnumProviders.tagsForChar('existing')(executor())).toEqual([]);
        expect(f.settings.tag_map).not.toHaveProperty('new.png');
    });
    test('rejects closures before expansion and fails visibly when lookup or macro authorization is absent', async () => {
        const f = await fixture(); await f.module.initialize();
        expect(() => f.providers.tagsForChar()(executor({ closure: true }))).toThrow("Argument 'name' does not support closures");
        expect(f.macros).toEqual([]);
        f.host.findCharacter = undefined;
        expect(() => f.providers.tagsForChar()(executor('Twin'))).toThrow('source macro and character lookup');
    });
    test('keeps authorized settings admission-local and refreshes only through a fresh reader', async () => {
        const f = await fixture(); await f.module.initialize();
        f.settings.tags = [{ id: 'new', name: 'New' }];
        await f.module.initialize(); expect(f.providers.tags()()[0].value).toBe('Last');
        const next = await fixture({ settings: f.settings }); await next.module.initialize();
        expect(project(next.providers.tags()())).toEqual(suggestions(['New']));
    });
});

describe('parent-only bounded enum settings reads', () => {
    test('uses the six source default tags only when definitions are absent, not for an explicit empty array', async () => {
        const read = createExtensionResourceReader(async () => ({ typed: {} }));
        const value = await read('enums.snapshot', {});
        expect(value).toEqual({ tags: ['Plain Text', 'OpenAI', 'W++', 'Boostyle', 'PList', 'AliChat'].map(name => ({ id: expect.stringMatching(/^[a-f0-9-]{36}$/), name })), tagMap: {}, tagSortMode: 'manual', connectionProfiles: [] });
        expect(await read('enums.snapshot', {})).toBe(value);
        expect(await createExtensionResourceReader(async () => ({ typed: { tags: [] } }))('enums.snapshot', {})).toEqual({ tags: [], tagMap: {}, tagSortMode: 'manual', connectionProfiles: [] });
    });
    test.each(['manual', 'alphabetical', 'by_entries', 'unknown', undefined])('projects only finite source sort orders and the supported ordering mode %p', async mode => {
        const settings = { tags: [{ id: 'a', name: 'A', sort_order: -2.5, color: 'red', color2: '#fff', title: 'Literal <tag>', class: 'custom', icon: 'fa-star', folder_type: 'OPEN', filter_state: 'SELECTED', is_hidden_on_character_card: false, action: 'private-action' }, { id: 'b', name: 'B' }], power_user: { tag_sort_mode: mode, private: 'private-setting' } };
        const value = await createExtensionResourceReader(async () => ({ typed: settings }))('enums.snapshot', {});
        expect(value.tags).toEqual([{ id: 'a', name: 'A', sort_order: -2.5, color: 'red', color2: '#fff', title: 'Literal <tag>', class: 'custom', icon: 'fa-star', folder_type: 'OPEN', filter_state: 'SELECTED', is_hidden_on_character_card: false }, { id: 'b', name: 'B' }]);
        expect(value.tagSortMode).toBe(mode === 'alphabetical' || mode === 'by_entries' ? mode : 'manual');
        expect(JSON.stringify(value)).not.toContain('private');
    });
    test.each([
        null, { tags: null }, { tags: Array(4097).fill({ id: 'a', name: 'A' }) }, { tags: [{ id: '', name: 'A' }] }, { tags: [{ id: 'a', name: 1 }] },
        { tags: [{ id: 'a', name: 'x'.repeat(65_537) }] }, { tag_map: [] }, { tag_map: { 'a.png': null } }, { tag_map: { 'a.png': [1] } },
        { tag_map: { 'a.png': Array(4097).fill('a') } }, { tag_map: Object.fromEntries(Array.from({ length: 10001 }, (_, index) => [String(index), []])) },
        { extension_settings: { connectionManager: null } }, { extension_settings: { connectionManager: { profiles: {} } } },
        { extension_settings: { connectionManager: { profiles: [{ name: 1 }] } } }, { extension_settings: { connectionManager: { profiles: Array(513).fill({ name: 'A' }) } } },
        { tags: [{ id: 'a', name: 'A', opaque: 'x'.repeat(4_194_304) }] },
        ...['1', null, NaN, Infinity, {}].map(sort_order => ({ tags: [{ id: 'a', name: 'A', sort_order }] })),
        ...['color', 'color2', 'title', 'icon', 'class', 'folder_type', 'filter_state'].map(key => ({ tags: [{ id: 'a', name: 'A', [key]: {} }] })),
        { tags: [{ id: 'a', name: 'A', is_hidden_on_character_card: 'true' }] },
    ])('rejects corrupt and oversized inventories without dropping entries, and caches failure (%#)', async settings => {
        let calls = 0;
        const read = createExtensionResourceReader(async () => { calls++; return { typed: settings }; });
        await expect(read('enums.snapshot', {})).rejects.toThrow(/Invalid|oversized/);
        await expect(read('enums.snapshot', {})).rejects.toThrow(/Invalid|oversized/);
        expect(calls).toBe(1);
    });
    test('rejects retargeting and discards responses after abort or replacement', async () => {
        let calls = 0;
        const read = createExtensionResourceReader(async () => { calls++; return { typed: {} }; });
        for (const args of [undefined, null, [], 1, { path: '/settings' }, { profile: 'A' }]) await expect(read('enums.snapshot', args)).rejects.toThrow('Invalid extension resource arguments');
        expect(calls).toBe(0);
        for (const action of ['abort', 'replace']) {
            const abort = new AbortController(); let current = true, finish;
            const scoped = createExtensionResourceReader(() => new Promise(resolve => { finish = resolve; }), abort.signal, { isCurrent: () => current });
            const pending = scoped('enums.snapshot', {});
            if (action === 'abort') abort.abort(); else current = false;
            finish({ typed: defaults() });
            await expect(pending).rejects.toThrow('replaced or aborted');
        }
    });
});
