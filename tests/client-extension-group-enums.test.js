import fs from 'node:fs';
import ts from 'typescript';
import Fuse from 'fuse.js';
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
const { installExtensionCleanup } = load('cleanup');
const project = values => values.map(({ value, description, type, typeIcon }) => ({ value, description, type, typeIcon }));
const row = (id, name, members = []) => ({ id, revision: 'a'.repeat(64), group: { name, members, opaque: 'parent-only', chats: ['second-chat', 'first-chat'] } });
const enumFile = '/scripts/slash-commands/SlashCommandCommonEnumsProvider.js';
function runtime(context, getGroups) {
    const module = installExtensionCompatibility({}, { getContext: () => context, unsupported: name => { throw Error(name); }, request: (operation, args) => operation === 'enums.snapshot' ? { tags: [], tagMap: {}, connectionProfiles: [] } : getGroups(operation, args) })[enumFile];
    return { module, providers: module.commonEnumProviders };
}

describe('source character and group enum catalogs', () => {
    test('preserves complete native directory order, name collisions and distinct source entity types without exposing opaque descriptors', async () => {
        const calls = [], groups = [row('second', 'Twin', ['b.png', 'a.png', 'b.png']), row('first', '{{user}}')];
        const read = createExtensionResourceReader(async (path, init) => { calls.push([path, init]); return structuredClone(groups); });
        const context = { characters: [{ name: 'Twin', avatar: 'a.png' }, { name: '{{char}}', avatar: 'b.png' }], name2: 'Twin', groupId: 'second' };
        const { module, providers } = runtime(context, read);
        const all = providers.characters(), members = providers.groupMembers();
        expect(() => all()).toThrow('group catalog is not loaded');
        await module.initialize();
        expect(Object.keys(module)).not.toContain('initialize');
        const characters = context.characters.map(({ name: value }) => ({ value, description: null, type: 'name', typeIcon: '👤' }));
        const groupValues = groups.map(({ group: { name: value } }) => ({ value, description: null, type: 'qr', typeIcon: '🧑‍🤝‍🧑' }));
        expect(project(all())).toEqual([...characters, ...groupValues]);
        expect(project(providers.characters('character')())).toEqual(characters);
        expect(project(providers.characters('group')())).toEqual(groupValues);
        expect(providers.characters('invalid')()).toEqual([]);
        expect(project(members())).toEqual(['{{char}}', 'Twin', '{{char}}'].map((description, index) => ({ value: String(index), description, type: 'enum', typeIcon: '👤' })));
        expect(providers.groupMembers('first')()).toEqual([]);
        expect(providers.groupMembers('missing')()).toEqual([]);
        expect(providers.groupMembers(null)()).toEqual([]);
        context.groupId = 'first'; expect(members()).toEqual([]);
        context.groupId = 'second'; expect(members().map(value => value.value)).toEqual(['0', '1', '2']);
        all()[0].value = 'consumer mutation'; members()[0].description = 'consumer mutation';
        expect(all()[0].value).toBe('Twin'); expect(members()[0].description).toBe('{{char}}');
        expect(await read('groups.snapshot', {})).toEqual(groups.map(({ id, group }) => ({ id, name: group.name, members: group.members, chats: group.chats })));
        await module.initialize();
        expect(calls.map(([path]) => path)).toEqual(['/groups']);
        expect(calls[0][1].method).toBeUndefined();
        expect(context.characters.map(card => card.name)).toEqual(['Twin', '{{char}}']);
    });
    test('appends the source neutral Assistant independently of requested mode, without normalizing name2', async () => {
        const context = { characters: [{ name: 'Assistant', avatar: 'assistant.png' }], name2: 'Assistant' };
        const { module, providers } = runtime(context, async () => []); await module.initialize();
        const neutral = { value: 'Assistant', description: null, type: 'name', typeIcon: '🥸' };
        for (const mode of ['all', 'character', 'group', 'unknown']) expect(project(providers.characters(mode)()).at(-1)).toEqual(neutral);
        expect(providers.characters('character')()).toHaveLength(2);
        for (const name of ['assistant', '', 'SillyTavern System']) { context.name2 = name; expect(providers.characters('group')()).toEqual([]); }
    });
    test('fails at a missing source member instead of silently dropping it or changing later indexes', async () => {
        const { module, providers } = runtime({ characters: [{ name: 'Ada', avatar: 'ada.png' }], groupId: 'team' }, async () => [{ id: 'team', name: 'Team', members: ['ada.png', 'missing.png', 'ada.png'] }]);
        await module.initialize(); expect(() => providers.groupMembers()()).toThrow(TypeError);
    });
    test('refreshes catalog snapshots without retaining mutable enum objects and retains explicit unavailable-data failures', async () => {
        let groups = [{ id: 'team', name: 'Old', members: [] }];
        const { module, providers } = runtime({ characters: [], name2: '' }, async () => groups);
        await module.initialize(); expect(providers.characters()()[0].value).toBe('Old');
        groups = []; await module.initialize(); expect(providers.characters()()).toEqual([]);
        const denied = runtime(undefined, async () => []);
        expect(typeof denied.providers.characters()).toBe('function');
        expect(() => denied.providers.characters('character')()).toThrow('authorized character snapshot');
        await denied.module.initialize(); expect(() => denied.providers.groupMembers()()).toThrow('authorized character snapshot');
    });
});

describe('parent-only bounded group catalog reads', () => {
    test.each([null, {}, Array(513).fill(row('team', 'Team')), [row('team', 'Team'), row('team', 'Team')],
        [{ id: 'invalid', invalid: true }], [{ ...row('team', 'Team'), revision: 'not-a-revision' }],
        [row('../bad', 'Bad')], [row('team', 1)], [row('team', 'x'.repeat(65537))],
        [row('team', 'Team', ['../bad.png'])], [row('team', 'Team', ['not-a-card'])], [row('team', 'Team', Array(33).fill('ada.png'))],
        [{ ...row('team', 'Team'), opaque: 'x'.repeat(4194305) }],
        ...[
            { chats: null }, { chats: ['../escape'] }, { chats: ['duplicate', 'duplicate'] }, { chats: Array.from({ length: 257 }, (_, i) => String(i)) },
            { disabled_members: ['../escape'] }, { disabled_members: Array(10001).fill('old.png') },
            { avatar_url: {} }, { avatar_url: 'x'.repeat(524289) }, { chat_id: '../escape' },
            { allow_self_responses: 'true' }, { hideMutedSprites: 1 }, { fav: {} },
            { activation_strategy: 4 }, { generation_mode: 3 }, { auto_mode_delay: -1 }, { auto_mode_delay: Infinity },
            { generation_mode_join_prefix: [] }, { generation_mode_join_suffix: 'x'.repeat(4097) },
        ].map(fields => [{ ...row('team', 'Team'), group: { ...row('team', 'Team').group, ...fields } }]),
    ])('rejects a corrupt, duplicate or oversized inventory rather than returning a partial catalog (%#)', async catalog => {
        let calls = 0;
        const read = createExtensionResourceReader(async () => { calls++; return catalog; });
        await expect(read('groups.snapshot', {})).rejects.toThrow(/Invalid|oversized/);
        await expect(read('groups.snapshot', {})).rejects.toThrow(/Invalid|oversized/);
        expect(calls).toBe(1);
    });
    test('rejects arguments before reads and discards in-flight replies when the session is replaced or aborted', async () => {
        let calls = 0;
        const read = createExtensionResourceReader(async () => { calls++; return []; });
        for (const args of [undefined, null, [], 1, { path: '/settings' }, { groupId: 'retarget' }]) await expect(read('groups.snapshot', args)).rejects.toThrow('Invalid extension resource arguments');
        expect(calls).toBe(0);
        for (const abort of [true, false]) {
            const controller = new AbortController(); let current = true, respond;
            const read = createExtensionResourceReader(() => new Promise(resolve => { respond = resolve; }), controller.signal, { isCurrent: () => current });
            const pending = read('groups.snapshot', {});
            if (abort) controller.abort(); else current = false;
            respond([row('team', 'Team')]); await expect(pending).rejects.toThrow('replaced or aborted');
            await expect(read('groups.snapshot', {})).rejects.toThrow('replaced or aborted');
        }
    });
});

describe('authorized source group module queries', () => {
    async function fixture({ authorized = true, selected = 'second', initialize = true, history = async () => [] } = {}) {
        const events = new EventTarget();
        const window = { addEventListener: events.addEventListener.bind(events), dispatchEvent: events.dispatchEvent.bind(events), Event };
        window.Fuse = Fuse;
        window.document = { defaultView: window, documentElement: {} };
        window.parent = window;
        const groups = [row('second', '{{user}}', ['a.png', 'a.png']), row('first', 'Twin')];
        groups[1].group.chats = [];
        Object.assign(groups[0].group, { disabled_members: ['gone.png', 'a.png', 'gone.png'], chat_id: '', avatar_url: 'data:image/png;base64,AA==', fav: 'true',
            allow_self_responses: true, hideMutedSprites: false, activation_strategy: 3, generation_mode: 2, auto_mode_delay: 0,
            generation_mode_join_prefix: '{{char}}', generation_mode_join_suffix: '\n', api_key: 'private', chat_metadata: { private: true } });
        const calls = [], context = { groupId: selected, characters: [] };
        let active = true;
        const read = createExtensionResourceReader(async path => { calls.push(path); return path === '/groups' ? structuredClone(groups) : { typed: {} }; });
        const cleanup = installExtensionCleanup(window, { unsupported: name => { throw Error(name); }, request: async () => ({ collapse_newlines: false }) });
        await cleanup.initialize();
        const script = installExtensionScript(window, { unsupported: name => { throw Error(name); }, utils: {}, cleanup });
        const modules = installExtensionCompatibility(window, { sourceGroups: authorized, getContext: () => context, isSourceGroupActive: () => active,
            unsupported: name => { throw Error(name); }, request: (operation, args) => operation === 'history.brief' ? history(args) : read(operation, args), getGroupAvatar: group => group, getGroupGenerating: () => script.getGroupGenerationState(), baseChatReplace: (...args) => script.baseChatReplace(...args) });
        if (initialize) await modules[enumFile].initialize();
        return { window, groups, calls, context, read, script, modules, module: modules['/scripts/group-chats.js'], retire: () => { active = false; } };
    }
    test('exposes literal source metadata, strict ID queries, ordered fresh chat arrays and independent current selection without writes', async () => {
        const f = await fixture(), group = f.module.groups[0];
        expect(f.module.groups.map(group => group.id)).toEqual(['second', 'first']);
        expect(group).toEqual({ id: 'second', name: '{{user}}', members: ['a.png', 'a.png'], chats: ['second-chat', 'first-chat'], disabled_members: ['gone.png', 'a.png', 'gone.png'],
            chat_id: '', avatar_url: 'data:image/png;base64,AA==', fav: 'true', allow_self_responses: true, hideMutedSprites: false, activation_strategy: 3, generation_mode: 2,
            auto_mode_delay: 0, generation_mode_join_prefix: '{{char}}', generation_mode_join_suffix: '\n' });
        expect(f.module.selected_group).toBe('second');
        f.context.groupId = undefined; expect(f.module.selected_group).toBeNull();
        const chats = f.module.getGroupChatNames('second'); chats.reverse(); chats.push('local');
        expect(f.module.getGroupChatNames('second')).toEqual(['second-chat', 'first-chat']);
        for (const id of [undefined, null, '', 2, new String('second'), 'Second', ' second ']) expect(f.module.getGroupChatNames(id)).toEqual([]);
        expect(f.module.getGroupChatNames('first')).toEqual([]);
        for (const mutate of [() => { group.name = 'changed'; }, () => group.members.push('injected.png'), () => group.chats.reverse(), () => group.disabled_members.pop(), () => f.module.groups.pop()]) expect(mutate).toThrow();
        expect(f.module.groups[0]).toBe(group);
        expect(group.name).toBe('{{user}}');
        expect(group.members).toEqual(['a.png', 'a.png']);
        expect(group.chats).toEqual(['second-chat', 'first-chat']);
        expect(group.disabled_members).toEqual(['gone.png', 'a.png', 'gone.png']);
        expect(f.calls).toEqual(['/groups', '/settings']);
        expect(f.groups[0].group.name).toBe('{{user}}');
    });
    test('reads group history independently of selection without sorting or discarding missing-file slots', async () => {
        const requests = [], rows = [{ file_name: 'second-chat.jsonl', mes: 'complete source text' }, { match: false }];
        const f = await fixture({ selected: null, history: async args => { requests.push(args); return structuredClone(rows); } });
        for (const id of [undefined, null, '', 2, new String('second'), 'Second', ' second ', 'missing']) expect(await f.module.getGroupPastChats(id)).toEqual([]);
        expect(requests).toEqual([]);
        const first = await f.module.getGroupPastChats('second');
        expect(first).toEqual(rows);
        first.reverse(); first[1].mes = 'local edit';
        expect(await f.module.getGroupPastChats('second')).toEqual(rows);
        expect(requests).toEqual([{ groupId: 'second' }, { groupId: 'second' }]);
        expect(f.context.groupId).toBeNull();
        expect(f.calls).toEqual(['/groups', '/settings']);
    });
    test('rejects late group history after owner retirement and never manufactures success from a failed read', async () => {
        let resolve;
        const f = await fixture({ history: () => new Promise(done => { resolve = done; }) });
        const pending = f.module.getGroupPastChats('second');
        f.retire(); resolve([{ mes: 'late history' }]);
        await expect(pending).rejects.toThrow('approved owning browser catalog');
        const invalid = await fixture({ history: async () => ({ error: 'not a catalog' }) });
        await expect(invalid.module.getGroupPastChats('second')).rejects.toThrow('Invalid source group history response');
        const failed = await fixture({ history: async () => { throw Error('strict storage failure'); } });
        await expect(failed.module.getGroupPastChats('second')).rejects.toThrow('strict storage failure');
        const denied = await fixture({ authorized: false });
        await expect(denied.module.getGroupPastChats('second')).rejects.toThrow('approved owning browser catalog');
    });
    test('retains source member slots, duplicate object identities and strict explicit IDs while returning independent arrays', async () => {
        const f = await fixture({ initialize: false });
        const ada = { avatar: 'a.png', name: '{{user}}' }, bea = { avatar: 'b.png', name: 'Bea' }, unnamed = { avatar: 'empty.png', name: '' };
        f.context.characters = [ada, bea, unnamed];
        f.groups[0].group.members = ['b.png', 'missing.png', 'a.png', 'b.png', 'empty.png'];
        await f.modules[enumFile].initialize();
        const members = f.module.getGroupMembers();
        expect(members).toEqual([bea, undefined, ada, bea, unnamed]);
        expect(members[0]).toBe(bea); expect(members[0]).toBe(members[3]); expect(members[2]).toBe(ada);
        members.splice(0, members.length, ada);
        expect(f.module.getGroupMembers('second')).toEqual([bea, undefined, ada, bea, unnamed]);
        for (const id of [null, '', 2, new String('second'), 'Second', ' second ', 'missing', 'first']) expect(f.module.getGroupMembers(id)).toEqual([]);
        f.context.groupId = 'first'; expect(f.module.getGroupMembers()).toEqual([]);
        delete f.context.groupId; expect(f.module.getGroupMembers()).toEqual([]);
        expect(f.calls).toEqual(['/groups', '/settings']);
    });
    test('captures the default selection before searching instead of reading a changing context once per catalog row', async () => {
        const f = await fixture({ initialize: false }), ada = { avatar: 'a.png', name: 'Ada' };
        f.context.characters = [ada];
        f.groups[1].group.members = ['a.png'];
        await f.modules[enumFile].initialize();
        let reads = 0;
        Object.defineProperty(f.context, 'groupId', { get() { return reads++ === 0 ? 'first' : 'second'; } });
        expect(f.module.getGroupMembers()).toEqual([ada]);
    });
    test('keeps literal duplicate names and disabled members, filters missing and empty names, and follows the current source selection', async () => {
        const f = await fixture({ initialize: false });
        f.context.characters = [{ avatar: 'a.png', name: '{{char}}' }, { avatar: 'empty.png', name: '' }, { avatar: 'spaces.png', name: ' ' }];
        f.groups[0].group.members = ['missing.png', 'a.png', 'empty.png', 'a.png', 'spaces.png'];
        await f.modules[enumFile].initialize();
        const names = f.module.getGroupNames();
        expect(names).toEqual(['{{char}}', '{{char}}', ' ']);
        names.reverse(); names.push('local');
        expect(f.module.getGroupNames()).toEqual(['{{char}}', '{{char}}', ' ']);
        f.context.groupId = new String('second'); expect(f.module.getGroupNames()).toEqual(['{{char}}', '{{char}}', ' ']);
        expect(f.module.getGroupMembers()).toEqual([]);
        for (const selected of ['first', 'missing', '', null, undefined, false, 0]) {
            f.context.groupId = selected; expect(f.module.getGroupNames()).toEqual([]);
        }
        expect(f.calls).toEqual(['/groups', '/settings']);
    });
    test.each(['getGroupMembers', 'getGroupNames'])('rejects %s results if resolving the current context retires its owner', async query => {
        const f = await fixture();
        Object.defineProperty(f.context, 'groupId', { get() { f.retire(); return 'second'; } });
        expect(() => f.module[query]()).toThrow('approved owning browser catalog');
    });
    test('uses source parseInt member positions, not character IDs, and preserves full numeric result indexes', async () => {
        const f = await fixture({ initialize: false });
        f.context.characters = [{ avatar: 'a.png', name: 'Ada' }, { avatar: 'b.png', name: 'Bea' }];
        f.groups[0].group.members = ['b.png', 'missing.png', 'a.png', 'b.png'];
        await f.modules[enumFile].initialize();
        for (const arg of [0, ' 0 ', '0suffix', '0x0', '-0']) expect(f.module.findGroupMemberId(arg)).toBe(1);
        for (const arg of [2, '2tail', '2.9', '0x2']) expect(f.module.findGroupMemberId(arg, true)).toEqual({ id: 0, avatar: 'a.png', name: 'Ada', index: 2 });
        expect(f.module.findGroupMemberId(3, true)).toEqual({ id: 1, avatar: 'b.png', name: 'Bea', index: 3 });
        for (const arg of [undefined, null, '', '   ', 1, -1, 4, 999, 'ZZZZZZZZZZZZZZZZZZ']) expect(f.module.findGroupMemberId(arg)).toBeUndefined();
        f.context.groupId = null; expect(f.module.findGroupMemberId(0)).toBeUndefined();
    });
    test('uses actual Fuse ranking for duplicate, disabled, missing and literal member names with source full-result indexes', async () => {
        const f = await fixture({ initialize: false });
        f.context.characters = [{ avatar: 'a.png', name: 'Ada Lovelace' }, { avatar: 'b.png', name: 'Beatrice' }, { avatar: 'outsider.png', name: 'Not a member' }];
        f.groups[0].group.members = ['b.png', 'missing.png', 'a.png', 'b.png'];
        await f.modules[enumFile].initialize();
        expect(f.module.findGroupMemberId('Adaa Lovelace')).toBe(0);
        expect(f.module.findGroupMemberId(' Bea ', true)).toEqual({ id: 1, avatar: 'b.png', name: 'Beatrice', index: 1 });
        expect(f.module.findGroupMemberId('a.png', true)).toEqual({ id: 0, avatar: 'a.png', name: 'Ada Lovelace', index: 0 });
        expect(f.module.findGroupMemberId('missing.png')).toBeUndefined();
        expect(f.module.findGroupMemberId('Not a member')).toBeUndefined();
        f.context.groupId = new String('second'); expect(f.module.findGroupMemberId('Adaa Lovelace')).toBe(0);
        expect(f.calls).toEqual(['/groups', '/settings']);
    });
    test('rejects a numeric result if coercing its argument retires the approved owner', async () => {
        const f = await fixture();
        expect(() => f.module.findGroupMemberId({ toString() { f.retire(); return '0'; } })).toThrow('approved owning browser catalog');
    });
    test('fails explicitly when fuzzy lookup has no installed Fuse instead of approximating it', async () => {
        const f = await fixture(); delete f.window.Fuse;
        expect(() => f.module.findGroupMemberId('Ada')).toThrow('offline Fuse library is unavailable');
    });
    test.each([0, 1, 2, undefined])('collects mode=%s source depth notes in member order, retaining duplicate notes and the exact current disabled member', async mode => {
        const f = await fixture({ initialize: false });
        f.context.characters = [
            { avatar: 'a.png', name: 'Ada', data: { extensions: { depth_prompt: { prompt: '  Ada note\r\n ', depth: 0, role: '' } } } },
            { avatar: 'b.png', name: 'Bea', data: { extensions: { depth_prompt: { prompt: ' Bea note ', depth: null, role: null } } } },
            { avatar: 'c.png', name: 'Cee', data: { extensions: { depth_prompt: { prompt: '  \r\n ' } } } },
            { avatar: 'd.png', name: 'Dee' },
        ];
        f.groups[0].group.members = ['b.png', 'gone.png', 'a.png', 'b.png', 'c.png', 'd.png'];
        f.groups[0].group.generation_mode = mode;
        await f.modules[enumFile].initialize();
        const defaults = { text: 'Bea note', depth: 4, role: 'system' }, selected = { text: 'Ada note', depth: 0, role: '' };
        if (mode === 0) { expect(f.module.getGroupDepthPrompts('second', 0)).toEqual([]); return; }
        for (const id of [undefined, '0', 1, -1]) expect(f.module.getGroupDepthPrompts('second', id)).toEqual([defaults, defaults]);
        expect(f.module.getGroupDepthPrompts('second', 0)).toEqual([defaults, selected, defaults]);
        const result = f.module.getGroupDepthPrompts('second', 0); result[0].text = 'local'; result.reverse();
        expect(f.module.getGroupDepthPrompts('second', 0)).toEqual([defaults, selected, defaults]);
        for (const id of [undefined, null, '', 'missing', new String('second'), 0]) expect(f.module.getGroupDepthPrompts(id, 0)).toEqual([]);
    });
    test('observes current group work independently of ordinary send pressure and retains the last valid state on malformed updates', async () => {
        const f = await fixture();
        for (const [isGroupGenerating, isSendPress] of [[false, false], [false, true], [true, false], [true, true], [false, false]]) {
            f.script.updateGenerationState({ isGroupGenerating, isSendPress });
            expect(f.module.is_group_generating).toBe(isGroupGenerating);
        }
        expect(() => f.script.updateGenerationState({ isGroupGenerating: true })).toThrow('Invalid native generation state');
        expect(f.module.is_group_generating).toBe(false);
    });
    test.each(['unloaded', 'unauthorized', 'pagehide', 'freeze', 'parent', 'document', 'root', 'owner'])('rejects %s query access rather than reporting an empty catalog', async boundary => {
        const f = await fixture({ authorized: boundary !== 'unauthorized', initialize: boundary !== 'unloaded' });
        const retained = f.module.getGroupChatNames;
        if (['pagehide', 'freeze'].includes(boundary)) f.window.dispatchEvent(new f.window.Event(boundary));
        if (boundary === 'parent') f.window.parent = {};
        if (boundary === 'document') f.window.document = {};
        if (boundary === 'root') f.window.document.documentElement = {};
        if (boundary === 'owner') f.retire();
        expect(() => f.module.groups).toThrow('approved owning browser catalog');
        expect(() => f.module.selected_group).toThrow('approved owning browser catalog');
        expect(() => f.module.is_group_generating).toThrow('approved owning browser catalog');
        expect(() => retained('second')).toThrow('approved owning browser catalog');
        expect(() => f.module.getGroupMembers('second')).toThrow('approved owning browser catalog');
        expect(() => f.module.getGroupNames()).toThrow('approved owning browser catalog');
        expect(() => f.module.findGroupMemberId(0)).toThrow('approved owning browser catalog');
        expect(() => f.module.getGroupDepthPrompts()).toThrow('approved owning browser catalog');
    });
    test('keeps pure source enums available without account approval', async () => {
        const f = await fixture({ authorized: false, initialize: false });
        expect(f.module.group_activation_strategy).toEqual({ NATURAL: 0, LIST: 1, MANUAL: 2, POOLED: 3 });
        expect(f.module.group_generation_mode).toEqual({ SWAP: 0, APPEND: 1, APPEND_DISABLED: 2 });
        expect(f.module.DEFAULT_AUTO_MODE_DELAY).toBe(5);
        expect(f.calls).toEqual([]);
    });
});
