import fs from 'node:fs';
import ts from 'typescript';
import { describe, expect, test } from '@jest/globals';

function load(file, name) {
    const source = fs.readFileSync(new URL(`../src/headless/extension-runtime/${file}.ts`, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 } });
    const exports = {}; new Function('exports', outputText)(exports);
    return new Function(`return (${exports[name].toString()});`)();
}
const reader = load('resources', 'createExtensionResourceReader');
const install = load('script', 'installExtensionScript');
const clone = value => JSON.parse(JSON.stringify(value));
const cards = ['other', 'ada'].map(id => ({ id, avatar: `${id}.png`, name: id, revision: `${id}-1`, data: { name: id, description: `${id} description`, first_mes: 'Hello', extensions: { vendor: { keep: true } } }, raw: { spec: 'chara_card_v3', spec_version: '3.0', opaque: { keep: true }, data: { name: id, first_mes: 'Hello', extensions: { vendor: { keep: true } } } } }));
const listing = cards.map(({ id, avatar, name, revision }) => ({ id, avatar, name, revision }));
function native(options = {}, transform = (_path, value) => value) {
    const calls = [];
    const read = reader(async (path, init) => {
        calls.push([path, init]);
        if (path === '/provider-status') return { onlineStatus: 'no_connection', state: 'unchecked', checkedAt: null };
        if (path.includes('/snapshot')) return { characterId: options.selection?.id, groupId: options.selection?.id, chatId: options.selection?.chatId, revision: 'a'.repeat(64), headerPresent: true, messages: [], chatMetadata: {} };
        if (path === '/groups/team') return transform(path, { id: 'team', revision: 'b'.repeat(64), group: { id: 'team', members: ['other.png', 'ada.png'], chats: ['shared'], chat_id: 'shared' } }, calls.length);
        if (path === '/characters/ada/chats/history-brief') return transform(path, [{ file_id: 'chat-1', file_name: 'Ada - 2025-01-01.jsonl' }], calls.length);
        const value = path === '/characters' ? listing : cards.find(card => path === `/characters/${card.id}`);
        if (!value) throw Error('Unexpected path');
        return transform(path, clone(value), calls.length);
    }, options.signal, options);
    return { read, calls };
}
function script(read) {
    const calls = [];
    const module = install({}, {
        utils: {}, cleanup: { async initialize() { calls.push('cleanup'); } },
        unsupported(name) { throw Error(name); },
        request: async (...args) => { calls.push(args); return await read(...args); },
    });
    return { module, calls };
}

describe('native extension character catalog and parent-owned selection', () => {
    test('loads the complete catalog in native order and maps selection to its array index, never the native slug', async () => {
        const selection = { kind: 'character', id: 'ada', chatId: 'chosen chat' };
        const { read, calls } = native({ selection });
        selection.id = 'other'; selection.chatId = 'retargeted';
        const snapshot = await read('characters.snapshot', {});
        expect(snapshot).toMatchObject({ characterId: 1, chatId: 'chosen chat' });
        expect(snapshot).not.toHaveProperty('groupId');
        expect(snapshot.characters.map(row => row.avatar)).toEqual(['other.png', 'ada.png']);
        expect(snapshot.characters[0]).not.toHaveProperty('chat');
        expect(snapshot.characters[1]).toMatchObject({ name: 'ada', chat: 'chosen chat', first_mes: 'Hello', shallow: false, opaque: { keep: true }, data: cards[1].raw.data });
        expect(snapshot.characters[1]).not.toHaveProperty('revision');
        expect(await read('characters.snapshot', {})).toBe(snapshot);
        expect(calls.map(([path]) => path)).toEqual(['/characters', '/characters/other', '/characters/ada', '/characters']);
        expect(calls.every(([, init]) => init.method === undefined)).toBe(true);
    });
    test('refreshes and atomically replaces the full catalog while preserving selected avatar and fresh scopes', async () => {
        const selection = { kind: 'character', id: 'ada', chatId: 'chosen chat' };
        let refreshed = false;
        const fixture = native({ selection }, (path, value) => {
            if (refreshed && path === '/characters') return [...value].reverse().map(row => row.id === 'ada' ? { ...row, name: 'Fresh Ada', revision: 'ada-2' } : row);
            if (refreshed && path === '/characters/ada') return { ...value, name: 'Fresh Ada', revision: 'ada-2', data: { ...value.data, description: 'Updated' } };
            return value;
        });
        const first = await fixture.read('characters.snapshot', {});
        refreshed = true;
        const next = await fixture.read('characters.refresh', {});
        expect(next).toMatchObject({ characterId: 0, chatId: 'chosen chat', scopedScripts: [] });
        expect(next.characters.map(row => row.avatar)).toEqual(['ada.png', 'other.png']);
        expect(next.characters[0]).toMatchObject({ name: 'Fresh Ada', description: 'Updated' });
        expect(first.characters.map(row => row.avatar)).toEqual(['other.png', 'ada.png']);
        expect(await fixture.read('characters.snapshot', {})).toMatchObject({ characterId: 0, characters: next.characters });
        expect(fixture.calls.map(([path]) => path)).toEqual([
            '/characters', '/characters/other', '/characters/ada', '/characters',
            '/characters', '/characters/ada', '/characters/other', '/characters',
        ]);
    });
    test('rejects a full refresh if its selected character disappears and keeps the prior cached snapshot', async () => {
        const selection = { kind: 'character', id: 'ada', chatId: 'chosen chat' };
        let refreshed = false;
        const fixture = native({ selection }, (path, value) => refreshed && path === '/characters' ? value.filter(row => row.id !== 'ada') : value);
        const before = await fixture.read('characters.snapshot', {});
        refreshed = true;
        await expect(fixture.read('characters.refresh', {})).rejects.toThrow(/Selected character is missing/);
        expect(await fixture.read('characters.snapshot', {})).toBe(before);
    });
    test('reads bounded source-format character history briefs through the native resource operation', async () => {
        const fixture = native({ selection: { kind: 'character', id: 'ada', chatId: 'chosen chat' } }, (path, value) => path === '/characters/ada/chats/history-brief' ? [{ file_id: 'chat-1', file_name: 'Ada - 2025-01-01.jsonl' }] : value);
        const result = await fixture.read('history.character.brief', { characterId: 'ada' });
        expect(result).toEqual([{ file_id: 'chat-1', file_name: 'Ada - 2025-01-01.jsonl' }]);
        expect(fixture.calls.at(-1)[0]).toBe('/characters/ada/chats/history-brief');
        await expect(fixture.read('history.character.brief', { characterId: '../outside' })).rejects.toThrow('Invalid extension history arguments');
        await expect(fixture.read('history.character.brief', { characterId: 'ada', extra: true })).rejects.toThrow('Invalid extension history arguments');
    });
    test('keeps the selected character and avatar with no conversation or inferred card chat', async () => {
        const selection = { kind: 'character', id: 'ada' };
        const fixture = native({ selection }, (path, value) => path === '/characters/ada' ? { ...value, raw: { ...value.raw, chat: 'stored-default' } } : value);
        selection.id = 'other'; selection.chatId = 'retargeted';
        const snapshot = await fixture.read('characters.snapshot', {});
        expect(snapshot.characterId).toBe(1);
        for (const key of ['chatId', 'groupId', 'groupMembers']) expect(snapshot).not.toHaveProperty(key);
        expect(snapshot.characters[1]).not.toHaveProperty('chat');
        const { module } = script(fixture.read);
        await module.initialize();
        expect(module.this_chid).toBe(1);
        expect(module.name2).toBe('ada');
        expect(module.getCharacterAvatar(module.this_chid)).toBe('characters/ada.png');
        expect(module.getCurrentChatId()).toBeUndefined();
        expect(module.selectionGroupId).toBeUndefined();
        expect(module.chat).toEqual([]);
        expect(module.chat_metadata).toEqual({});
        expect(fixture.calls.map(([path]) => path)).toEqual(['/characters', '/characters/other', '/characters/ada', '/characters', '/provider-status']);
    });
    test.each([undefined, { kind: 'group', id: 'team', chatId: 'shared' }])('retains a real directory without inventing a selected character for %j', async selection => {
        const { read } = native({ selection });
        const result = await read('characters.snapshot', {});
        expect(result).not.toHaveProperty('characterId');
        expect(result.characters).toHaveLength(2);
        if (selection) expect(result).toMatchObject({ groupId: 'team', chatId: 'shared', groupMembers: ['other.png', 'ada.png'] });
        else expect(Object.keys(result)).toEqual(['characters']);
    });
    test('preserves duplicate and missing source group members without inventing a selected character', async () => {
        const members = ['ada.png', 'missing.png', 'ada.png', 'other.png'];
        const { read } = native({ selection: { kind: 'group', id: 'team', chatId: 'shared' } }, (path, value) => {
            if (path === '/groups/team') value.group.members = [...members];
            return value;
        });
        const result = await read('characters.snapshot', {});
        expect(result.groupMembers).toEqual(members);
        expect(result).not.toHaveProperty('characterId');
        expect(result.characters.map(row => row.avatar)).toEqual(['other.png', 'ada.png']);
    });
    test.each([
        ['wrong identity', value => { value.id = 'other'; }],
        ['invalid revision', value => { value.revision = 'not-a-revision'; }],
        ['unsafe member', value => { value.group.members = ['../unsafe.png']; }],
        ['too many members', value => { value.group.members = Array(33).fill('ada.png'); }],
        ['unattached chat', value => { value.group.chats = ['different']; }],
        ['oversized descriptor', value => { value.group.opaque = 'x'.repeat(528385); }],
    ])('rejects %s before publishing a selected-group catalog', async (_name, mutate) => {
        const { read } = native({ selection: { kind: 'group', id: 'team', chatId: 'shared' } }, (path, value) => {
            if (path === '/groups/team') mutate(value);
            return value;
        });
        await expect(read('characters.snapshot', {})).rejects.toThrow(/Invalid|oversized|attached/);
    });
    test.each(['revision', 'members', 'chats'])('rejects a changed group %s instead of publishing a mixed catalog', async field => {
        let reads = 0;
        const { read } = native({ selection: { kind: 'group', id: 'team', chatId: 'shared' } }, (path, value) => {
            if (path === '/groups/team' && ++reads === 2) {
                if (field === 'revision') value.revision = 'c'.repeat(64);
                if (field === 'members') value.group.members.reverse();
                if (field === 'chats') value.group.chats.push('new-chat');
            }
            return value;
        });
        await expect(read('characters.snapshot', {})).rejects.toThrow(/changed/i);
    });
    test('links lazy exports, freezes nested snapshots and preserves no-fetch unshallow semantics', async () => {
        const { read } = native({ selection: { kind: 'character', id: 'ada', chatId: 'chosen' } });
        const { module, calls } = script(read);
        for (const key of ['characters', 'this_chid']) expect(() => module[key]).toThrow('snapshot is not loaded');
        expect(Object.keys(module)).not.toContain('initialize');
        expect(Object.keys(module)).not.toContain('selectionGroupId');
        await Promise.all([module.initialize(), module.initialize()]);
        expect(calls).toEqual(['cleanup', ['characters.snapshot', {}], ['chat.snapshot', {}], ['provider.status', {}]]);
        expect(module.this_chid).toBe(1); expect(module.getCurrentChatId()).toBe('chosen');
        expect(module.name2).toBe('ada');
        expect(module.selectionGroupId).toBeUndefined();
        expect(Object.isFrozen(module.characters)).toBe(true);
        expect(() => module.characters.push({})).toThrow(TypeError);
        expect(() => { module.characters[1].data.extensions.vendor.keep = false; }).toThrow(TypeError);
        for (const id of [undefined, 0, '1', null, 'missing', -1]) await expect(module.unshallowCharacter(id)).resolves.toBeUndefined();
        expect(calls).toHaveLength(4);
        await expect(module.saveChatConditional()).rejects.toThrow('transcript persistence lifecycle');
        await expect(module.getCharacters()).resolves.toBeUndefined();
        expect(calls).toContainEqual(['characters.refresh', {}]);
    });
    test('preserves group and empty-directory/no-selection results without placeholders', async () => {
        const grouped = script(native({ selection: { kind: 'group', id: 'team', chatId: 'shared' } }).read).module;
        await grouped.initialize();
        expect(grouped.name2).toBe('');
        expect(grouped.this_chid).toBeUndefined(); expect(grouped.selectionGroupId).toBe('team'); expect(grouped.getCurrentChatId()).toBe('shared');
        const empty = script(reader(async path => path === '/provider-status' ? { onlineStatus: 'no_connection', state: 'unchecked', checkedAt: null } : [])).module;
        await empty.initialize(); expect(empty.characters).toEqual([]); expect(empty.this_chid).toBeUndefined(); expect(empty.getCurrentChatId()).toBeUndefined();
        expect(empty.name2).toBe('SillyTavern System');
    });
    test('retains the exact first selected card name without normalization or a descriptor-name fallback', async () => {
        const exactName = '  名称 😀  ';
        const fixture = native({ selection: { kind: 'character', id: 'other', chatId: 'chosen' } }, (path, value) => path === '/characters' ? value.map(row => row.id === 'other' ? { ...row, name: exactName } : row) : value.id === 'other' ? { ...value, name: exactName } : value);
        const { module } = script(fixture.read);
        await module.initialize();
        expect(module.this_chid).toBe(0); expect(module.name2).toBe(exactName);
        expect(() => { module.name2 = 'Retargeted'; }).toThrow(TypeError);
        expect(() => { module.characters[0].name = 'Renamed'; }).toThrow(TypeError);
        expect(module.name2).toBe(exactName);
    });
    test('validates exact empty arguments and parent selection before making any requests', async () => {
        const { read, calls } = native();
        for (const args of [undefined, null, [], 0, { characterId: 'other' }, { chatId: 'other' }, { path: '/settings' }]) await expect(read('characters.snapshot', args)).rejects.toThrow('Invalid');
        expect(calls).toHaveLength(0);
        for (const selection of [{ kind: 'wrong', id: 'ada', chatId: 'chosen' }, { kind: 'character', id: '../ada', chatId: 'chosen' }, { kind: 'character', id: 'ada', chatId: '' }, { kind: 'group', id: 'team' }, { kind: 'group', id: 'team', chatId: 'a/b' }]) {
            const fixture = native({ selection }); await expect(fixture.read('characters.snapshot', {})).rejects.toThrow('Invalid native'); expect(fixture.calls).toHaveLength(0);
        }
    });
    test('rejects missing selections, corrupt inventories and oversized catalogs instead of partial data', async () => {
        await expect(native({ selection: { kind: 'character', id: 'missing', chatId: 'chosen' } }).read('characters.snapshot', {})).rejects.toThrow('missing');
        for (const value of [null, {}, Array(513).fill(listing[0]), [listing[0], listing[0]], [{ ...listing[0], revision: undefined }], [{ ...listing[0], avatar: '../other.png' }], [{ ...listing[0], name: 'x'.repeat(1_048_576) }]]) {
            const { read, calls } = native({}, () => value);
            await expect(read('characters.snapshot', {})).rejects.toThrow(/Invalid|oversized/);
            expect(calls).toHaveLength(1);
        }
    });
    test('rejects corrupt/mismatched cards and detects changes in the final directory reread', async () => {
        for (const patch of [{ revision: 'new' }, { id: 'wrong' }, { avatar: 'wrong.png' }, { name: 'wrong' }, { raw: [] }, { data: null }, { raw: { tooBig: 'x'.repeat(4_194_304) } }]) {
            const { read } = native({}, (path, value) => path === '/characters/other' ? { ...value, ...patch } : value);
            await expect(read('characters.snapshot', {})).rejects.toThrow(/Invalid|changed/);
        }
        for (const update of [value => value.reverse(), value => value.slice(1), value => value.map(row => ({ ...row, revision: 'changed' }))]) {
            const { read } = native({}, (path, value, count) => path === '/characters' && count > 1 ? update(value) : value);
            await expect(read('characters.snapshot', {})).rejects.toThrow('catalog changed');
        }
    });
    test('enforces the aggregate 16 MiB limit without exposing a partial snapshot', async () => {
        const largeCards = Array.from({ length: 5 }, (_, index) => ({ ...clone(cards[0]), id: `c${index}`, avatar: `c${index}.png`, raw: { payload: 'x'.repeat(3_500_000) } }));
        const read = reader(async path => path === '/characters' ? largeCards.map(({ id, avatar, name, revision }) => ({ id, avatar, name, revision })) : largeCards.find(card => path === `/characters/${card.id}`));
        await expect(read('characters.snapshot', {})).rejects.toThrow('16 MiB');
    });
    test.each(['abort', 'replace'])('discards delayed responses on session %s and never silently retries failed initialization', async mode => {
        const controller = new AbortController(); let current = true, finish, requests = 0;
        const read = reader(async () => { requests++; return await new Promise(resolve => { finish = resolve; }); }, controller.signal, { isCurrent: () => current });
        const { module, calls } = script(read);
        const pending = module.initialize(); await Promise.resolve();
        if (mode === 'abort') controller.abort(); else current = false;
        finish(null); await expect(pending).rejects.toThrow('replaced or aborted');
        current = true;
        await expect(module.initialize()).rejects.toThrow('replaced or aborted');
        expect(requests).toBe(1); expect(calls).toHaveLength(2);
        expect(() => module.characters).toThrow('not loaded');
    });
});

describe('parent-owned single character refresh', () => {
    const selection = { kind: 'character', id: 'ada', chatId: 'chosen' };
    const regex = { id: 'selected-script', scriptName: 'Scoped', findRegex: 'old', replaceString: 'new', placement: [2], trimStrings: ['trim'], disabled: false, opaque: 'never exposed' };
    function fixture(options = {}) {
        let currentCards = clone(cards), transform = (_path, value) => value;
        const calls = [];
        const read = reader(async (path, init) => {
            calls.push([path, init]);
            const value = path === '/characters' ? currentCards.map(({ id, avatar, name, revision }) => ({ id, avatar, name, revision }))
                : path === '/regex-settings' ? { revision: 'regex-1', settings: { enabled: true, scripts: [], characterAllowed: [], presetAllowed: {} } }
                    : path === '/settings' ? { typed: { main_api: 'none' } }
                        : currentCards.find(card => path === `/characters/${card.id}`);
            if (!value) throw Error('Missing character');
            return await transform(path, clone(value));
        }, options.signal, { selection, ...options });
        return {
            read, calls,
            revise(id, patch = {}) {
                currentCards = currentCards.map(card => card.id === id ? { ...card, revision: `${card.revision}-next`, ...patch } : card);
            },
            transform(callback) { transform = callback; },
        };
    }
    function freeze(value) {
        if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
        return value;
    }
    test('refreshing a sibling does not approve a replaced card for navigation', async () => {
        const f = fixture();
        await f.read('characters.snapshot', {});
        const old = f.read.characterAt(0).revision;
        f.revise('other');
        f.revise('ada');
        await f.read('characters.refreshOne', { avatar: 'ada.png' });
        expect(f.read.characterAt(0).revision).toBe(old);
        await f.read('characters.refreshOne', { avatar: 'other.png' });
        expect(f.read.characterAt(0).revision).toBe(old + '-next');
    });
    test('replaces only the revised row, preserving frozen old snapshots, opaque fields, native index and chat binding', async () => {
        const f = fixture();
        const old = freeze(await f.read('characters.snapshot', {}));
        f.revise('ada', { name: 'Updated', raw: { ...clone(cards[1].raw), chat: 'untrusted default', opaque: { revised: true }, data: { extensions: { regex_scripts: [regex], vendor: { revised: true } } } } });
        const result = await f.read('characters.refreshOne', { avatar: 'ada.png' });
        expect(result.character).toMatchObject({ name: 'Updated', avatar: 'ada.png', chat: 'chosen', shallow: false, opaque: { revised: true }, data: { extensions: { vendor: { revised: true } } } });
        expect(result.character).not.toHaveProperty('revision');
        expect(result.scopedScripts).toEqual([{ ...Object.fromEntries(Object.entries(regex).filter(([key]) => key !== 'opaque')) }]);
        const next = await f.read('characters.snapshot', {});
        expect(next).not.toBe(old); expect(next.characters).not.toBe(old.characters);
        expect(next).toMatchObject({ characterId: 1, chatId: 'chosen' });
        expect(next.characters[0]).toBe(old.characters[0]); expect(next.characters[1]).toBe(result.character);
        expect(old.characters[1]).toMatchObject({ name: 'ada', opaque: { keep: true } });
        expect(f.calls.slice(4).map(([path]) => path)).toEqual(['/characters', '/characters/ada', '/characters']);
        expect(f.calls.every(([, init]) => init.method === undefined)).toBe(true);
    });
    test('keeps no-chat selection and exposes scopedScripts only for the native selected character', async () => {
        const f = fixture({ selection: { kind: 'character', id: 'ada' } });
        await f.read('characters.snapshot', {});
        f.revise('ada', { raw: { ...clone(cards[1].raw), chat: 'stored-default' } });
        const selected = await f.read('characters.refreshOne', { avatar: 'ada.png' });
        expect(selected.character).not.toHaveProperty('chat'); expect(selected.scopedScripts).toEqual([]);
        const other = await f.read('characters.refreshOne', { avatar: 'other.png' });
        expect(other).not.toHaveProperty('scopedScripts');
        const unselected = fixture({ selection: undefined });
        await unselected.read('characters.snapshot', {});
        expect(await unselected.read('characters.refreshOne', { avatar: 'ada.png' })).not.toHaveProperty('scopedScripts');
    });
    test('rejects invalid arguments without API access and unknown initial avatars without target access', async () => {
        const f = fixture();
        for (const args of [undefined, null, [], {}, { avatar: 1 }, { avatar: 'ada' }, { avatar: '../ada.png' }, { avatar: ' ada.png' }, { avatar: '.png' }, { avatar: 'x'.repeat(241) + '.png' }, { avatar: '名'.repeat(81) + '.png' }, { avatar: 'ada.png', extra: true }]) {
            await expect(f.read('characters.refreshOne', args)).rejects.toThrow('Invalid');
        }
        expect(f.calls).toHaveLength(0);
        await expect(f.read('characters.refreshOne', { avatar: 'missing.png' })).rejects.toThrow('not loaded');
        expect(f.calls).toHaveLength(0);
        await f.read('characters.snapshot', {});
        const count = f.calls.length;
        await expect(f.read('characters.refreshOne', { avatar: 'missing.png' })).rejects.toThrow('Unknown');
        expect(f.calls).toHaveLength(count);
    });
    test.each(['revision', 'reorder', 'remove', 'add', 'corrupt'])('rejects a %s catalog race without replacing the cached snapshot', async race => {
        const f = fixture();
        const old = await f.read('characters.snapshot', {});
        f.revise('ada'); let reads = 0;
        f.transform((path, value) => {
            if (path === '/characters' && ++reads === 2) {
                if (race === 'revision') value[0].revision = 'changed-again';
                if (race === 'reorder') value.reverse();
                if (race === 'remove') value.pop();
                if (race === 'add') value.push({ id: 'new', avatar: 'new.png', name: 'new', revision: '1' });
                if (race === 'corrupt') value[0].revision = '';
            }
            return value;
        });
        await expect(f.read('characters.refreshOne', { avatar: 'ada.png' })).rejects.toThrow(/catalog|revision/);
        expect(await f.read('characters.snapshot', {})).toBe(old);
    });
    test.each(['reverse', 'remove', 'add'])('rejects initial catalog %s without accessing any target', async change => {
        const f = fixture(); await f.read('characters.snapshot', {}); const count = f.calls.length;
        f.transform((path, value) => {
            if (path === '/characters') {
                if (change === 'reverse') value.reverse();
                if (change === 'remove') value.pop();
                if (change === 'add') value.push({ id: 'new', avatar: 'new.png', name: 'new', revision: '1' });
            }
            return value;
        });
        await expect(f.read('characters.refreshOne', { avatar: 'ada.png' })).rejects.toThrow('membership or order');
        expect(f.calls.slice(count).map(([path]) => path)).toEqual(['/characters']);
    });
    test.each([{ revision: 'mismatch' }, { avatar: 'other.png' }, { id: 'other' }, { name: 'mismatch' }, { raw: [] }, { data: null }, { raw: { payload: 'x'.repeat(4_194_304) } }])('rejects invalid refreshed card case %# atomically and permits a fresh later read', async patch => {
        const f = fixture(); const old = await f.read('characters.snapshot', {});
        f.revise('ada');
        f.transform((path, value) => path === '/characters/ada' ? { ...value, ...patch } : value);
        await expect(f.read('characters.refreshOne', { avatar: 'ada.png' })).rejects.toThrow(/Invalid|revision/);
        expect(await f.read('characters.snapshot', {})).toBe(old);
        f.transform((_path, value) => value);
        const result = await f.read('characters.refreshOne', { avatar: 'ada.png' });
        expect((await f.read('characters.snapshot', {})).characters[1]).toBe(result.character);
        expect(f.calls.filter(([path]) => path === '/characters/ada')).toHaveLength(3);
    });
    test.each([{ placement: [4] }, { trimStrings: [1] }, { disabled: 'false' }, { substituteRegex: '1' }, { minDepth: 1.5 }, { findRegex: 1 }, { scriptName: 1 }, { replaceString: 'x'.repeat(1_048_576) }])('vets selected scoped script case %# before committing without a previous regex read', async patch => {
        const f = fixture(); const old = await f.read('characters.snapshot', {});
        f.revise('ada', { raw: { data: { extensions: { regex_scripts: [{ ...regex, ...patch }] } } } });
        await expect(f.read('characters.refreshOne', { avatar: 'ada.png' })).rejects.toThrow(/regex/);
        expect(await f.read('characters.snapshot', {})).toBe(old);
    });
    test('preserves a native group binding and rejects changes around a single-card read', async () => {
        let change = false, groupReads = 0;
        const f = native({ selection: { kind: 'group', id: 'team', chatId: 'shared' } }, (path, value) => {
            if (path === '/groups/team' && change && ++groupReads === 2) value.group.members.reverse();
            return value;
        });
        await f.read('characters.snapshot', {});
        const result = await f.read('characters.refreshOne', { avatar: 'ada.png' });
        expect(result).not.toHaveProperty('scopedScripts');
        const old = await f.read('characters.snapshot', {});
        expect(old).toMatchObject({ groupId: 'team', chatId: 'shared', groupMembers: ['other.png', 'ada.png'] });
        change = true;
        await expect(f.read('characters.refreshOne', { avatar: 'ada.png' })).rejects.toThrow('Selected group changed');
        expect(await f.read('characters.snapshot', {})).toBe(old);
    });
    test('invalidates cached regex reads without mutating previously returned snapshots or granting scope', async () => {
        const f = fixture(); const old = freeze(await f.read('regex.snapshot', {}));
        f.revise('ada', { raw: { data: { extensions: { regex_scripts: [regex] } } } });
        await f.read('characters.refreshOne', { avatar: 'ada.png' });
        const next = await f.read('regex.snapshot', {});
        expect(next).not.toBe(old); expect(old.scopedScripts).toEqual([]);
        expect(next.scopedScripts).toEqual([{ ...Object.fromEntries(Object.entries(regex).filter(([key]) => key !== 'opaque')) }]);
        expect(next.characterAllowed).toEqual([]);
        expect(f.calls.filter(([path]) => path === '/regex-settings')).toHaveLength(4);
    });
    test('rejects replacement aggregate size without changing the last complete snapshot', async () => {
        const largeCards = Array.from({ length: 5 }, (_, index) => ({ ...clone(cards[0]), id: `c${index}`, avatar: `c${index}.png`, raw: { payload: 'x'.repeat(3_300_000) } }));
        const read = reader(async path => clone(path === '/characters' ? largeCards.map(({ id, avatar, name, revision }) => ({ id, avatar, name, revision })) : largeCards.find(card => path === `/characters/${card.id}`)));
        const old = await read('characters.snapshot', {});
        largeCards[0].raw.payload = 'x'.repeat(3_900_000); largeCards[0].revision = 'next';
        await expect(read('characters.refreshOne', { avatar: 'c0.png' })).rejects.toThrow('16 MiB');
        expect(await read('characters.snapshot', {})).toBe(old);
    });
    test.each(['abort', 'replace'])('discards a delayed refreshed card after session %s without publishing it', async mode => {
        const controller = new AbortController(); let current = true, finish, started;
        const ready = new Promise(resolve => { started = resolve; });
        const f = fixture({ signal: controller.signal, isCurrent: () => current });
        const old = await f.read('characters.snapshot', {}); f.revise('ada', { name: 'Delayed' });
        f.transform(async (path, value) => {
            if (path !== '/characters/ada') return value;
            started(); return await new Promise(resolve => { finish = () => resolve(value); });
        });
        const pending = f.read('characters.refreshOne', { avatar: 'ada.png' }); await ready;
        if (mode === 'abort') controller.abort(); else current = false;
        finish(); await expect(pending).rejects.toThrow('replaced or aborted');
        expect(old.characters[1].name).toBe('ada');
        if (mode === 'replace') { current = true; expect(await f.read('characters.snapshot', {})).toBe(old); }
        expect(f.calls.slice(4).map(([path]) => path)).toEqual(['/characters', '/characters/ada']);
    });
    test('serializes simultaneous refreshes and retains both successfully replaced rows', async () => {
        const f = fixture(); const old = await f.read('characters.snapshot', {});
        f.revise('ada', { name: 'Ada next' }); f.revise('other', { name: 'Other next' });
        let finish, started; const ready = new Promise(resolve => { started = resolve; });
        f.transform(async (path, value) => {
            if (path === '/characters/ada') { started(); return await new Promise(resolve => { finish = () => resolve(value); }); }
            return value;
        });
        const first = f.read('characters.refreshOne', { avatar: 'ada.png' });
        const second = f.read('characters.refreshOne', { avatar: 'other.png' });
        await ready;
        expect(f.calls.slice(4).map(([path]) => path)).toEqual(['/characters', '/characters/ada']);
        finish(); const [ada, other] = await Promise.all([first, second]);
        const next = await f.read('characters.snapshot', {});
        expect(next.characters).toEqual([other.character, ada.character]);
        expect(next.characters.map(row => row.name)).toEqual(['Other next', 'Ada next']);
        expect(old.characters.map(row => row.name)).toEqual(['other', 'ada']);
        expect(f.calls.slice(4).map(([path]) => path)).toEqual(['/characters', '/characters/ada', '/characters', '/characters', '/characters/other', '/characters']);
    });
});

describe('parent-scoped complete transcript snapshots', () => {
    const selection = { kind: 'character', id: 'Ada space', chatId: 'First chat' };
    const response = () => ({ characterId: selection.id, chatId: selection.chatId, revision: 'a'.repeat(64), headerPresent: true, chatMetadata: { variables: { keep: 'yes' }, vendor: { nested: true } }, messages: [{ name: 'Ada', mes: '{{user}} literal', extra: { reasoning: 'raw', future: true } }] });
    test('encodes only the parent-selected target and keeps metadata/messages from the same cached read', async () => {
        const calls = [], controller = new AbortController();
        const read = reader(async (...args) => { calls.push(args); return response(); }, controller.signal, { selection });
        const result = await read('chat.snapshot', {});
        expect(result).toEqual({ bound: true, chat: response().messages, chatMetadata: response().chatMetadata });
        expect(calls).toEqual([['/chats/First%20chat/snapshot?characterId=Ada%20space', { signal: controller.signal }]]);
        expect(await read('chat.snapshot', {})).toBe(result); expect(calls).toHaveLength(1);
    });
    test('uses the authorized group snapshot path and accepts explicitly headerless history', async () => {
        const calls = [];
        const read = reader(async path => { calls.push(path); return { ...response(), characterId: undefined, groupId: 'team', headerPresent: false }; }, undefined, { selection: { kind: 'group', id: 'team', chatId: selection.chatId } });
        expect((await read('chat.snapshot', {})).chat).toEqual(response().messages);
        expect(calls).toEqual(['/groups/team/chats/First%20chat/snapshot']);
    });
    test('reports genuine no-selection initial state without attempting a native chat read', async () => {
        const read = reader(async () => { throw Error('A settings frame cannot choose a chat'); });
        expect(await read('chat.snapshot', {})).toEqual({ bound: false, chat: [], chatMetadata: {} });
    });
    test('reports an unbound empty transcript for a selected card without choosing its default chat', async () => {
        let calls = 0;
        const read = reader(async () => { calls++; throw Error('No conversation was selected'); }, undefined, { selection: { kind: 'character', id: 'ada' } });
        expect(await read('chat.snapshot', {})).toEqual({ bound: false, chat: [], chatMetadata: {} });
        expect(calls).toBe(0);
    });
    test.each([{ kind: 'group', id: 'team' }, { kind: 'character', id: 'ada', chatId: '' }, { kind: 'character', id: '../ada' }])('does not turn invalid parent selection %j into no-chat state', async selection => {
        let calls = 0;
        const read = reader(async () => { calls++; }, undefined, { selection });
        await expect(read('chat.snapshot', {})).rejects.toThrow('Invalid native conversation selection');
        expect(calls).toBe(0);
    });
    test('does not let the frame supply target IDs, paths, methods or arbitrary request data', async () => {
        let calls = 0;
        const read = reader(async () => { calls++; return response(); }, undefined, { selection });
        for (const args of [null, [], 'x', { characterId: 'other' }, { chatId: 'other' }, { path: '/settings' }, { method: 'POST' }]) await expect(read('chat.snapshot', args)).rejects.toThrow('Invalid');
        expect(calls).toBe(0);
    });
    test('rejects mismatched, incomplete and oversized responses without empty fallbacks or retries', async () => {
        for (const patch of [{ chatId: 'other' }, { characterId: 'other' }, { revision: '' }, { revision: 'x'.repeat(64) }, { headerPresent: false }, { headerPresent: undefined }, { messages: null }, { messages: [null] }, { messages: [{ chat_metadata: {} }] }, { chatMetadata: [] }, { messages: Array(10001).fill({ mes: 'x' }) }, { chatMetadata: { huge: 'x'.repeat(8_392_704) } }]) {
            let calls = 0;
            const read = reader(async () => { calls++; return { ...response(), ...patch }; }, undefined, { selection });
            await expect(read('chat.snapshot', {})).rejects.toThrow('complete chat snapshot');
            await expect(read('chat.snapshot', {})).rejects.toThrow('complete chat snapshot');
            expect(calls).toBe(1);
        }
        const read = reader(async () => { throw Error('Corrupt transcript'); }, undefined, { selection });
        await expect(read('chat.snapshot', {})).rejects.toThrow('Corrupt transcript');
    });
    test('freezes shared message and metadata graphs and does not publish partial character initialization if transcript loading fails', async () => {
        const { module } = script(async operation => operation === 'characters.snapshot' ? { characters: clone(cards) } : operation === 'provider.status' ? 'no_connection' : { bound: true, chat: response().messages, chatMetadata: response().chatMetadata });
        await module.initialize();
        expect(module.chat).toEqual(response().messages); expect(module.chat_metadata).toEqual(response().chatMetadata);
        expect(() => { module.chat_metadata.variables.keep = 'changed'; }).toThrow(TypeError);
        expect(() => { module.chat[0].mes = 'changed'; }).toThrow(TypeError);
        const failed = script(async operation => { if (operation === 'characters.snapshot') return { characters: clone(cards) }; throw Error('Chat read failed'); }).module;
        await expect(failed.initialize()).rejects.toThrow('Chat read failed');
        expect(() => failed.characters).toThrow('not loaded'); expect(() => failed.chat_metadata).toThrow('not loaded');
    });
    test.each(['abort', 'replace'])('discards a delayed complete transcript after session %s', async mode => {
        const controller = new AbortController(); let finish, current = true;
        const read = reader(async () => await new Promise(resolve => { finish = resolve; }), controller.signal, { selection, isCurrent: () => current });
        const pending = read('chat.snapshot', {});
        if (mode === 'abort') controller.abort(); else current = false;
        finish(response()); await expect(pending).rejects.toThrow('replaced or aborted');
    });
});
