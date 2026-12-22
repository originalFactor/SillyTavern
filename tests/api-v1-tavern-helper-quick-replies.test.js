import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { SETTINGS_FILE, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { editNativeQuickReplySet, listNativeQuickReplies, listNativeQuickReplySets, readNativeQuickReplyProperties, readNativeQuickReplyStartup, resolveNativeQuickReply, resolveNativeQuickReplyByIndex } from '../dist/src/headless/tavern-helper-quick-replies.js';

const roots = [];
afterEach(() => {
    jest.restoreAllMocks();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const config = (...names) => ({ setList: names.map(set => ({ set, isVisible: false })) });
const set = (name, replies = [['go', '/echo ok']], extra = {}) => ({
    version: 2, name, disableSend: false,
    qrList: replies.map(([label, message]) => ({ label, message, isHidden: true })), ...extra,
});
function fixture(extensionSettings) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-quick-reply-'));
    roots.push(root);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    const settingsFile = path.join(root, SETTINGS_FILE);
    const session = { handle: 'quick-reply-test', directories, settings: {}, extensionSettings: {}, userName: 'User', characterAvatar: '' };
    let currentSession = session, selection = {}, active = true;
    const host = {
        session: () => currentSession,
        selection: () => selection,
        assertActive() { if (!active) throw new Error('owner lost'); },
        emit: jest.fn(async () => {}), diagnostic: jest.fn(), applyMacroLike: jest.fn(text => text),
    };
    const f = {
        root, directories, session, host, settingsFile,
        settings(value = {}) { fs.writeFileSync(settingsFile, JSON.stringify(value)); },
        add(name, value = set(name)) { const file = path.join(directories.quickreplies, `${name}.json`); fs.writeFileSync(file, JSON.stringify(value)); return file; },
        select(value) { selection = value; },
        switchSession(value) { currentSession = value; },
        loseOwner() { active = false; },
        card(id = 'character') {
            fs.copyFileSync(path.join(process.cwd(), 'default/content/default_Seraphina.png'), path.join(directories.characters, `${id}.png`));
            return path.join(directories.characters, `${id}.png`);
        },
        chat(metadata = {}, headerless = false) {
            const directory = path.join(directories.chats, 'character'); fs.mkdirSync(directory, { recursive: true });
            const file = path.join(directory, 'chat.jsonl');
            fs.writeFileSync(file, `${headerless ? '' : JSON.stringify({ chat_metadata: metadata }) + '\n'}${JSON.stringify({ mes: 'kept opaque message', is_user: true })}\n`);
            return file;
        },
        group(metadata = {}, headerless = false) {
            fs.writeFileSync(path.join(directories.groups, 'group.json'), JSON.stringify({ name: 'Group', members: [], chats: ['group-chat'], chat_id: 'group-chat' }));
            const file = path.join(directories.groupChats, 'group-chat.jsonl');
            fs.writeFileSync(file, `${headerless ? '' : JSON.stringify({ chat_metadata: metadata }) + '\n'}${JSON.stringify({ mes: 'kept group message', is_user: true })}\n`);
            return file;
        },
    };
    if (extensionSettings !== undefined) f.settings({ extension_settings: extensionSettings });
    return f;
}
function trySymlink(target, link, type) {
    try { fs.symlinkSync(target, link, type); return true; }
    catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return false; throw error; }
}

describe('native named Quick Reply source resolution', () => {
    test('uses global, chat, then character links in order, preserving first set and reply duplicates', async () => {
        const f = fixture({ quickReplyV2: { isEnabled: false, config: config('missing', 'Global', 'Later'), characterConfigs: { 'character.png': config('Character') } } });
        f.add('00-first', set('Global', [['go', '/echo first global'], ['go', '/echo duplicate reply']]));
        f.add('99-duplicate', set('Global', [['go', '/echo duplicate set']]));
        f.add('Later', set('Later', [['go', '/echo later global']]));
        f.add('Chat', set('Chat', [['go', '/echo chat'], ['chat-only', '/echo chat beats character']]));
        f.add('Character', set('Character', [['go', '/echo character'], ['chat-only', '/echo character loses'], ['character-only', '/echo character only']]));
        f.card(); f.chat({ quickReply: config('Chat') }); f.select({ characterId: 'character', chatId: 'chat' });
        expect(await resolveNativeQuickReply(f.host, 'go')).toEqual({ setName: 'Global', label: 'go', message: '/echo first global', disableSend: false });
        expect((await resolveNativeQuickReply(f.host, 'chat-only')).message).toBe('/echo chat beats character');
        expect((await resolveNativeQuickReply(f.host, 'character-only')).message).toBe('/echo character only');
        expect(f.host.emit).not.toHaveBeenCalled(); expect(f.host.diagnostic).not.toHaveBeenCalled(); expect(f.host.applyMacroLike).not.toHaveBeenCalled();
    });

    test.each(['character', 'group', 'headerless group'])('indexed Quick Reply counts repeated hidden global/chat links without character-card reads (%s)', async target => {
        const f = fixture({ quickReplyV2: { isEnabled: false, config: config('A', 'missing', 'A'), characterConfigs: { 'character.png': config('Character') } } });
        f.add('A', set('A', [['go', '/pass first'], ['go', '/pass second']]));
        f.add('B', set('B', [['go', '/pass chat']]));
        f.add('Character');
        if (target === 'character') { f.chat({ quickReply: config('B', 'A') }); f.select({ characterId: 'character', chatId: 'chat' }); }
        else { f.group({ quickReply: config('B', 'A') }, target === 'headerless group'); f.select({ groupId: 'group', chatId: 'group-chat', characterId: 'unreadable' }); }
        const messages = ['/pass first', '/pass second', '/pass first', '/pass second', ...(target === 'headerless group' ? [] : ['/pass chat', '/pass first', '/pass second'])];
        for (let index = 0; index < messages.length; index++) expect(await resolveNativeQuickReplyByIndex(f.host, index)).toMatchObject({ message: messages[index], injectInput: false });
        for (const index of [-1, 0.5, NaN, Infinity, messages.length, Number.MAX_SAFE_INTEGER]) expect(await resolveNativeQuickReplyByIndex(f.host, index)).toBeUndefined();
        expect(fs.readdirSync(f.directories.characters)).toEqual([]);
        expect(f.host.emit).not.toHaveBeenCalled(); expect(f.host.applyMacroLike).not.toHaveBeenCalled();
    });

    test.each([false, true])('indexed Quick Reply retains current and legacy input injection (%s)', async legacy => {
        const f = fixture({ quickReplyV2: { config: config('A') } });
        f.add('A', legacy ? { name: 'A', AutoInputInject: true, placeBeforeInputEnabled: true, quickReplySlots: [{ label: 'go', mes: '/pass original' }] } : set('A', undefined, { injectInput: true, placeBeforeInput: true }));
        expect(await resolveNativeQuickReplyByIndex(f.host, 0)).toMatchObject({ injectInput: true, placeBeforeInput: true });
    });

    test.each(['owner', 'selection', 'account', 'failed-save'])('indexed Quick Reply rejects %s changes before stored code is returned', async kind => {
        const f = fixture(); f.add('Default');
        f.host.flushSettings = async () => {
            if (kind === 'owner') f.loseOwner();
            if (kind === 'selection') f.select({ chatId: 'changed' });
            if (kind === 'account') f.switchSession({ ...f.session, handle: 'other' });
            if (kind === 'failed-save') throw Error('save failed');
        };
        await expect(resolveNativeQuickReplyByIndex(f.host, 0)).rejects.toThrow();
    });

    test('Quick Reply import searches global and chat links without inspecting cards or activating character links', async () => {
        const f = fixture({ quickReplyV2: { config: config('Global'), characterConfigs: { 'character.png': config('Character') } } });
        f.add('Global', set('Global', [['shared', '/let f {: /pass global :}']]));
        f.add('Chat', set('Chat', [['shared', '/let f {: /pass chat :}'], ['chat-only', '/let f {: /pass local :}']]));
        f.add('Character', set('Character', [['character-only', '/let f {: /pass explicit :}']], { disableSend: true }));
        const chat = f.chat({ quickReply: config('Chat') });
        f.select({ characterId: 'character', chatId: 'chat' });
        const before = fs.readFileSync(chat);
        expect((await resolveNativeQuickReply(f.host, 'shared', 'import')).setName).toBe('Global');
        expect((await resolveNativeQuickReply(f.host, 'chat-only', 'import')).setName).toBe('Chat');
        await expect(resolveNativeQuickReply(f.host, 'character-only', 'import')).rejects.toThrow(/No Quick Reply found/);
        expect((await resolveNativeQuickReply(f.host, 'Character.character-only', 'import')).disableSend).toBe(true);
        expect(fs.readdirSync(f.directories.characters)).toEqual([]);
        expect(fs.readFileSync(chat)).toEqual(before);
    });

    test('Quick Reply all-set and label catalogs preserve source filename, duplicate and legacy order without reading unrelated state', async () => {
        const f = fixture();
        const files = [
            f.add('01-first', set('Z', [['same', '/setglobalvar key=forbidden yes'], ['same', '{{setglobalvar::forbidden::yes}}'], ['', '']])),
            f.add('02-next', set('A')),
            f.add('03-duplicate', set('Z', [['must-not-replace', '/echo later'] ])),
            f.add('04-legacy', { name: 'Old', quickReplySlots: [{ label: null, mes: '' }, { label: 'legacy', mes: '/echo legacy' }, { label: 'legacy', mes: '/echo duplicate' }] }),
        ];
        fs.writeFileSync(path.join(f.directories.quickreplies, 'ignored.JSON'), 'not JSON');
        fs.writeFileSync(f.settingsFile, 'unrelated corrupt settings');
        f.select({ characterId: 'unreadable-card', chatId: 'missing-chat' });
        const before = files.map(file => [file, fs.readFileSync(file)]);
        expect(await listNativeQuickReplySets(f.host, '')).toEqual(['Z', 'A', 'Z', 'Old']);
        expect(await listNativeQuickReplySets(f.host, 'all')).toEqual(['Z', 'A', 'Z', 'Old']);
        expect(await listNativeQuickReplySets(f.host, 'GLOBAL')).toEqual(['Z', 'A', 'Z', 'Old']);
        expect(await listNativeQuickReplies(f.host, 'Z')).toEqual(['same', 'same', '']);
        expect(await listNativeQuickReplies(f.host, 'Old')).toEqual(['', 'legacy', 'legacy']);
        expect(await listNativeQuickReplies(f.host, 'z')).toBeUndefined();
        expect(await listNativeQuickReplies(f.host, '../outside')).toBeUndefined();
        for (const [file, bytes] of before) expect(fs.readFileSync(file)).toEqual(bytes);
        expect(f.host.applyMacroLike).not.toHaveBeenCalled(); expect(f.host.emit).not.toHaveBeenCalled();
        expect(fs.readFileSync(f.settingsFile, 'utf8')).toBe('unrelated corrupt settings');
        await expect(listNativeQuickReplySets(f.host, 'global')).rejects.toMatchObject({ status: 422 });
    });

    test('Quick Reply properties use source defaults and known fields while resolving context links across the whole library', async () => {
        const f = fixture();
        const file = f.add('first', set('Props', [], { qrList: [{ id: 7, icon: 'fa-star', label: 'hidden', message: '/setglobalvar forbidden yes', isHidden: true, executeOnStartup: true, title: null, automationId: 'event', contextList: [{ set: 'Later', isChained: true, opaque: 'private' }, { set: 'Missing' }, { set: 'Props', isChained: null }], opaque: 'not serialized', onExecute: 'not a hook' }] }));
        f.add('later', set('Later')); f.add('zduplicate', set('Props', [['hidden', '/pass duplicate set']]));
        fs.writeFileSync(f.settingsFile, 'unrelated corrupt settings');
        f.select({ characterId: 'missing', chatId: 'missing' });
        const before = fs.readFileSync(file);
        const properties = JSON.parse(JSON.stringify(await readNativeQuickReplyProperties(f.host, 'Props', 'hidden')));
        expect(properties).toEqual({ id: 7, icon: 'fa-star', showLabel: false, label: 'hidden', title: null, message: '/setglobalvar forbidden yes', contextList: [{ set: 'Later', isChained: true }, { isChained: false }, { set: 'Props', isChained: null }], preventAutoExecute: true, isHidden: true, executeOnStartup: true, executeOnUser: false, executeOnAi: false, executeOnChatChange: false, executeOnGroupMemberDraft: false, executeOnNewChat: false, executeBeforeGeneration: false, automationId: 'event' });
        expect(await readNativeQuickReplyProperties(f.host, 'Props', 7)).toEqual(await readNativeQuickReplyProperties(f.host, 'Props', 'hidden'));
        expect(fs.readFileSync(file).equals(before)).toBe(true);
        expect(f.host.emit).not.toHaveBeenCalled(); expect(f.host.applyMacroLike).not.toHaveBeenCalled();
    });

    test('Quick Reply properties keep first label and ID duplicates, missing IDs and source number-versus-label coercion', async () => {
        const f = fixture();
        f.add('P', set('P', [], { qrList: [{ id: '7', label: 'same', message: 'first' }, { id: 7, label: 'same', message: 'second' }, { id: 0, label: 'zero', message: 'zero' }, { label: '1.5', message: 'fractional label' }, { label: 'Infinity', message: 'infinite label' }, { label: 'no-id' }] }));
        expect((await readNativeQuickReplyProperties(f.host, 'P', 7)).message).toBe('first');
        expect((await readNativeQuickReplyProperties(f.host, 'P', 'same')).message).toBe('first');
        expect((await readNativeQuickReplyProperties(f.host, 'P', 0)).message).toBe('zero');
        expect((await readNativeQuickReplyProperties(f.host, 'P', 1.5)).message).toBe('fractional label');
        expect((await readNativeQuickReplyProperties(f.host, 'P', Infinity)).message).toBe('infinite label');
        const noId = JSON.parse(JSON.stringify(await readNativeQuickReplyProperties(f.host, 'P', 'no-id')));
        expect(noId).not.toHaveProperty('id'); expect(noId).not.toHaveProperty('icon'); expect(noId.contextList).toEqual([]);
        for (const target of ['missing', NaN, 9]) expect(await readNativeQuickReplyProperties(f.host, 'P', target)).toBeUndefined();
        expect(await readNativeQuickReplyProperties(f.host, 'p', 'same')).toBeUndefined();
    });

    test('Quick Reply property reads migrate legacy slot IDs, automation and context links only in memory', async () => {
        const f = fixture(); f.add('Other');
        const file = f.add('Old', { name: 'Old', quickReplySlots: [{ label: 'go', mes: '/send must not run', hidden: true, title: 'Legacy title', autoExecute_appStartup: true, autoExecute_userMessage: true, autoExecute_botMessage: true, autoExecute_chatLoad: true, autoExecute_groupMemberDraft: true, autoExecute_newChat: true, autoExecute_beforeGeneration: true, automationId: 'legacy', contextMenu: [{ preset: 'Other', chain: true }, { preset: 'Missing' }] }, { label: null, mes: null }] });
        const bytes = fs.readFileSync(file), properties = JSON.parse(JSON.stringify(await readNativeQuickReplyProperties(f.host, 'Old', 1)));
        expect(properties).toEqual({ id: 1, showLabel: false, label: 'go', title: 'Legacy title', message: '/send must not run', contextList: [{ set: 'Other', isChained: true }, {}], preventAutoExecute: true, isHidden: true, executeOnStartup: true, executeOnUser: true, executeOnAi: true, executeOnChatChange: true, executeOnGroupMemberDraft: true, executeOnNewChat: true, executeBeforeGeneration: true, automationId: 'legacy' });
        expect(await readNativeQuickReplyProperties(f.host, 'Old', 2)).toMatchObject({ id: 2, label: '', message: '', contextList: [] });
        expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    });

    test.each(['owner', 'selection', 'account', 'failed-save'])('Quick Reply property reads reject %s changes at the save barrier before returning stored code', async kind => {
        const f = fixture(); f.add('P');
        f.host.flushSettings = async () => {
            if (kind === 'owner') f.loseOwner();
            if (kind === 'selection') f.select({ chatId: 'changed' });
            if (kind === 'account') f.switchSession({ ...f.session, handle: 'different' });
            if (kind === 'failed-save') throw Error('save failed');
        };
        await expect(readNativeQuickReplyProperties(f.host, 'P', 'go')).rejects.toThrow();
        expect(f.host.emit).not.toHaveBeenCalled();
    });

    test.each([false, [null], [{ set: 1 }]])('Quick Reply property reads reject malformed context links %j without writes', async contextList => {
        const f = fixture(); const file = f.add('P', set('P', [], { qrList: [{ label: 'go', message: '', contextList }] }));
        const bytes = fs.readFileSync(file);
        await expect(readNativeQuickReplyProperties(f.host, 'P', 'go')).rejects.toMatchObject({ status: 422, code: 'storage' });
        expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    });

    test.each(['character', 'group', 'headerless group'])('Quick Reply configured catalogs preserve links and omit character scope for %s', async kind => {
        const f = fixture({ quickReplyV2: { config: config('Z', 'missing', 'A', 'Z'), characterConfigs: { 'character.png': config('Character') } } });
        f.add('Z'); f.add('A'); f.add('Character');
        const metadata = { quickReply: config('A', 'missing', 'Z', 'A') };
        let chat;
        if (kind === 'character') { chat = f.chat(metadata); f.select({ characterId: 'character', chatId: 'chat' }); }
        else { chat = f.group(metadata, kind === 'headerless group'); f.select({ groupId: 'group', chatId: 'group-chat', characterId: 'missing' }); }
        const before = fs.readFileSync(chat);
        expect(await listNativeQuickReplySets(f.host, 'global')).toEqual(['Z', 'A', 'Z']);
        expect(await listNativeQuickReplySets(f.host, 'chat')).toEqual(kind === 'headerless group' ? [] : ['A', 'Z', 'A']);
        expect(fs.readdirSync(f.directories.characters)).toEqual([]);
        expect(fs.readFileSync(chat)).toEqual(before);
    });

    test('Quick Reply absent libraries and chats return empty catalogs without creating state', async () => {
        const f = fixture(); fs.rmdirSync(f.directories.quickreplies);
        expect(await listNativeQuickReplySets(f.host, 'all')).toEqual([]);
        expect(await listNativeQuickReplySets(f.host, 'global')).toEqual([]);
        expect(await listNativeQuickReplySets(f.host, 'chat')).toEqual([]);
        expect(await listNativeQuickReplies(f.host, 'missing')).toBeUndefined();
        expect(fs.existsSync(f.directories.quickreplies)).toBe(false);
        expect(fs.existsSync(f.settingsFile)).toBe(false);
    });

    test('exact active labels containing dots override qualification; fallback splits only the first dot', async () => {
        const f = fixture({ quickReplyV2: { config: config('Active') } });
        f.add('Active', set('Active', [['Other.a.b', '/echo active dotted label'], [' go ', '/echo spaces']]));
        f.add('Other', set('Other', [['a.b', '/echo fallback'], ['only.deep', '/echo rest of label'], ['', '/echo empty label']]));
        expect((await resolveNativeQuickReply(f.host, 'Other.a.b')).message).toBe('/echo active dotted label');
        expect((await resolveNativeQuickReply(f.host, 'Other.only.deep')).label).toBe('only.deep');
        expect((await resolveNativeQuickReply(f.host, 'Other')).label).toBe('');
        expect((await resolveNativeQuickReply(f.host, 'Other.')).label).toBe('');
        expect((await resolveNativeQuickReply(f.host, ' go ')).message).toBe('/echo spaces');
        await expect(resolveNativeQuickReply(f.host, 'other.only.deep')).rejects.toThrow('No Quick Reply found for "other.only.deep".');
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toThrow('No Quick Reply found for "go".');
        await expect(resolveNativeQuickReply(f.host, 'Other.Only.deep')).rejects.toThrow(/No Quick Reply found/);
        await expect(resolveNativeQuickReply(f.host, '../outside.go')).rejects.toThrow(/No Quick Reply found/);
    });

    test('invisible, hidden and globally disabled replies are explicitly invocable, and messages stay opaque', async () => {
        const f = fixture({ quickReplyV2: { isEnabled: false, config: config('Active') } });
        const message = '  /echo {{arg::value}}\n| /echo kept  ';
        const file = f.add('Active', set('Active', [['go', message]], { disableSend: true, injectInput: true, placeBeforeInput: true }));
        const before = fs.readFileSync(file), settings = fs.readFileSync(f.settingsFile);
        expect(await resolveNativeQuickReply(f.host, 'go')).toEqual({ setName: 'Active', label: 'go', message, disableSend: true });
        expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(f.settingsFile)).toEqual(settings);
    });

    test('falls back to Default without creating missing optional state or inspecting provider settings', async () => {
        const f = fixture(); f.add('Default');
        Object.defineProperty(f.session, 'settings', { get() { throw new Error('unrelated session settings must not be inspected'); } });
        expect((await resolveNativeQuickReply(f.host, 'go')).setName).toBe('Default');
        expect(fs.existsSync(f.settingsFile)).toBe(false);
        f.settings({ oai_settings: false, headless_oai_settings_deleted: 'opaque invalid provider metadata', extension_settings: { unrelated: 12 } });
        expect((await resolveNativeQuickReply(f.host, 'go')).setName).toBe('Default');
        fs.rmSync(f.directories.quickreplies, { recursive: true });
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toThrow(/No Quick Reply found/);
        expect(fs.existsSync(f.directories.quickreplies)).toBe(false);
    });

    test('reads the configured reply only after previously queued Helper saves have settled', async () => {
        const f = fixture({ quickReplyV2: { config: config('Old') } });
        const files = [f.add('Old'), f.add('New')].map(file => [file, fs.readFileSync(file)]);
        let release;
        const barrier = new Promise(resolve => { release = resolve; });
        f.host.flushSettings = async () => {
            await barrier;
            f.settings({ extension_settings: { quickReplyV2: { config: config('New') } } });
        };
        const pending = resolveNativeQuickReply(f.host, 'go');
        release();
        expect((await pending).setName).toBe('New');
        for (const [file, bytes] of files) expect(fs.readFileSync(file)).toEqual(bytes);
    });

    test('a failed queued save prevents QuickReply lookup instead of executing stale persisted config', async () => {
        const f = fixture({ quickReplyV2: { config: config('Old') } });
        const files = [f.add('Old'), f.settingsFile].map(file => [file, fs.readFileSync(file)]);
        f.host.flushSettings = async () => { throw new Error('Prior settings publication failed.'); };
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toThrow('Prior settings publication failed.');
        for (const [file, bytes] of files) expect(fs.readFileSync(file)).toEqual(bytes);
    });

    test.each([
        [{ selectedPreset: 'Selected', name: 'Ignored' }, 'Selected'],
        [{ name: 'Named' }, 'Named'],
        [{}, 'Default'],
    ])('migrates legacy settings %j in memory', async (legacy, expected) => {
        const f = fixture({ quickReply: legacy });
        f.add(expected); const before = fs.readFileSync(f.settingsFile);
        expect((await resolveNativeQuickReply(f.host, 'go')).setName).toBe(expected);
        expect(fs.readFileSync(f.settingsFile)).toEqual(before);
    });

    test('converts legacy slots and defaults in memory without changing opaque source bytes', async () => {
        const f = fixture({ quickReply: { selectedPreset: 'Legacy', quickReplyEnabled: false } });
        const file = path.join(f.directories.quickreplies, 'legacy.json');
        const bytes = Buffer.from(' {"name":"Legacy","quickActionEnabled":true,"AutoInputInject":true,"unknown":{"keep":"exact"},"quickReplySlots":[{"label":"go","mes":"/echo legacy  ","hidden":true},{"label":null,"mes":null}]}\n');
        fs.writeFileSync(file, bytes); const settings = fs.readFileSync(f.settingsFile);
        expect(await resolveNativeQuickReply(f.host, 'go')).toEqual({ setName: 'Legacy', label: 'go', message: '/echo legacy  ', disableSend: true });
        expect((await resolveNativeQuickReply(f.host, 'Legacy.')).message).toBe('');
        expect(fs.readFileSync(file)).toEqual(bytes); expect(fs.readFileSync(f.settingsFile)).toEqual(settings);
        expect(fs.readdirSync(f.directories.quickreplies)).toEqual(['legacy.json']);
    });

    test('groups use attached group-chat metadata and never character config or a selected speaker card', async () => {
        const f = fixture({ quickReplyV2: { config: config(), characterConfigs: { 'missing.png': config('Character') } } });
        f.add('Chat', set('Chat', [['go', '/echo group']])); f.add('Character', set('Character', [['char', '/echo must not activate']]));
        f.group({ quickReply: config('Chat') }); f.select({ groupId: 'group', chatId: 'group-chat', characterId: 'missing' });
        expect((await resolveNativeQuickReply(f.host, 'go')).message).toBe('/echo group');
        await expect(resolveNativeQuickReply(f.host, 'char')).rejects.toThrow(/No Quick Reply found/);
        f.select({ groupId: 'group', chatId: 'unattached', characterId: 'missing' });
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 404 });
    });

    test.each(['character', 'group'])('headerless %s history remains headerless and byte-identical', async kind => {
        const f = fixture(); f.add('Default');
        let file;
        if (kind === 'character') { f.card(); file = f.chat({}, true); f.select({ characterId: 'character', chatId: 'chat' }); }
        else { file = f.group({}, true); f.select({ groupId: 'group', chatId: 'group-chat' }); }
        const before = fs.readFileSync(file);
        expect((await resolveNativeQuickReply(f.host, 'go')).setName).toBe('Default');
        expect(fs.readFileSync(file)).toEqual(before);
    });
});

describe('native Quick Reply startup review snapshots', () => {
    test('keeps hidden duplicate labels, links and cross-scope occurrences in source order', async () => {
        const f = fixture({ quickReplyV2: { isEnabled: true, config: config('A', 'missing', 'A'), characterConfigs: { 'character.png': config('B', 'A') } } });
        f.add('A', set('A', [], { qrList: [
            { label: 'same', message: '/incglobalvar first', executeOnStartup: true, isHidden: true },
            { label: 'ignored', message: '/incglobalvar never', executeOnUser: true },
            { label: 'same', message: '/incglobalvar second  ', executeOnStartup: true, preventAutoExecute: false },
        ] }));
        f.add('B', set('B', [], { qrList: [{ label: 'same', message: '/incglobalvar third', executeOnStartup: true, preventAutoExecute: null }] }));
        const card = f.card(), chat = f.chat({ quickReply: config('missing', 'B', 'A') });
        f.select({ characterId: 'character', chatId: 'chat' });
        f.host.flushSettings = jest.fn(() => { throw Error('review must not flush writes'); });
        const files = [f.settingsFile, card, chat, ...fs.readdirSync(f.directories.quickreplies).map(name => path.join(f.directories.quickreplies, name))];
        const before = files.map(file => [file, fs.readFileSync(file)]);
        const plan = await readNativeQuickReplyStartup(f.host);
        const a = (scope, linkIndex) => [
            { setName: 'A', label: 'same', message: '/incglobalvar first', disableSend: false, scope, linkIndex, replyIndex: 0, preventAutoExecute: true },
            { setName: 'A', label: 'same', message: '/incglobalvar second  ', disableSend: false, scope, linkIndex, replyIndex: 2, preventAutoExecute: false },
        ];
        const b = (scope, linkIndex) => ({ setName: 'B', label: 'same', message: '/incglobalvar third', disableSend: false, scope, linkIndex, replyIndex: 0, preventAutoExecute: false });
        expect(plan).toEqual({ enabled: true, revision: expect.stringMatching(/^[a-f0-9]{64}$/), replies: [...a('global', 0), ...a('global', 2), b('chat', 1), ...a('chat', 2), b('character', 0), ...a('character', 1)], events: {
            user: [['global', 0], ['global', 2], ['chat', 2], ['character', 1]].map(([scope, linkIndex]) => ({ setName: 'A', label: 'ignored', message: '/incglobalvar never', disableSend: false, scope, linkIndex, replyIndex: 1, preventAutoExecute: true })),
            ai: [], chatChanged: [], groupMemberDraft: [], newChat: [], beforeGeneration: [], worldInfo: [],
        } });
        plan.replies[0].message = 'caller mutation';
        const next = await readNativeQuickReplyStartup(f.host);
        expect(next.replies[0].message).toBe('/incglobalvar first');
        expect(next.revision).toBe(plan.revision);
        for (const [file, bytes] of before) expect(fs.readFileSync(file)).toEqual(bytes);
        expect(f.host.flushSettings).not.toHaveBeenCalled();
        expect(f.host.emit).not.toHaveBeenCalled(); expect(f.host.applyMacroLike).not.toHaveBeenCalled(); expect(f.host.diagnostic).not.toHaveBeenCalled();
    });

    test.each([
        [undefined, false],
        [{ quickReplyV2: { config: config('Default') } }, false],
        [{ quickReplyV2: { isEnabled: null, config: config('Default') } }, false],
        [{ quickReplyV2: { isEnabled: true, config: config('Default') } }, true],
        [{ quickReply: { quickReplyEnabled: true } }, true],
        [{ quickReply: { quickReplyEnabled: null } }, false],
        [{ quickReply: {} }, false],
    ])('captures effective enabled state without dropping disabled review plans %#', async (settings, enabled) => {
        const f = fixture(settings);
        f.add('Default', set('Default', [], { qrList: [{ message: '', executeOnStartup: true }, { executeOnStartup: null }, { executeOnStartup: false }, {}] }));
        expect(await readNativeQuickReplyStartup(f.host)).toMatchObject({ enabled, replies: [{ setName: 'Default', label: '', message: '', preventAutoExecute: true, replyIndex: 0 }] });
    });

    test('keeps legacy prevention defaults before and after set publication without activating ignored V2 fields', async () => {
        const f = fixture({ quickReply: { selectedPreset: 'Old', quickReplyEnabled: true } });
        const file = f.add('Old', { name: 'Old', quickActionEnabled: true, quickReplySlots: [
            { label: null, mes: null, autoExecute_appStartup: true, hidden: true, preventAutoExecute: false },
            { label: 'other-trigger', mes: '/send never', autoExecute_userMessage: true, preventAutoExecute: false, showLabel: true, icon: 'ignored' },
            { autoExecute_appStartup: null },
        ] });
        const bytes = fs.readFileSync(file);
        expect(await readNativeQuickReplyStartup(f.host)).toMatchObject({ enabled: true, replies: [{ setName: 'Old', label: '', message: '', disableSend: true, scope: 'global', linkIndex: 0, replyIndex: 0, preventAutoExecute: true }] });
        expect((await readNativeQuickReplyStartup(f.host)).events.user).toEqual([{ setName: 'Old', label: 'other-trigger', message: '/send never', disableSend: true, scope: 'global', linkIndex: 0, replyIndex: 1, preventAutoExecute: true }]);
        expect(fs.readFileSync(file)).toEqual(bytes);
        const properties = await readNativeQuickReplyProperties(f.host, 'Old', 'other-trigger');
        const before = await readNativeQuickReplyStartup(f.host);
        await editNativeQuickReplySet(f.host, { action: 'update', name: 'Old', disableSend: true });
        const after = await readNativeQuickReplyStartup(f.host);
        expect(after.events.user).toEqual(before.events.user);
        expect(await readNativeQuickReplyProperties(f.host, 'Old', 'other-trigger')).toEqual(properties);
        expect(await readNativeQuickReplyProperties(f.host, 'Old', 'other-trigger')).toMatchObject({ icon: undefined, showLabel: false, preventAutoExecute: true });
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).quickReplySlots).toEqual(JSON.parse(bytes).quickReplySlots);
    });

    test('binds revisions to account, canonical selection, enabled state and exact occurrences, not provider data', async () => {
        const f = fixture({ quickReplyV2: { isEnabled: true, config: config('A') } });
        const source = set('A', [], { qrList: [{ label: 'go', message: '/pass exact ', executeOnStartup: true }] });
        f.add('A', source);
        const first = await readNativeQuickReplyStartup(f.host);
        f.settings({ oai_settings: { api_key: 'not part of review', malformed: [] }, extension_settings: { quickReplyV2: { config: config('A'), isEnabled: true } } });
        expect((await readNativeQuickReplyStartup(f.host)).revision).toBe(first.revision);
        f.select({ presetName: 'other' });
        const selected = await readNativeQuickReplyStartup(f.host); expect(selected.revision).not.toBe(first.revision);
        f.switchSession({ ...f.session, handle: 'other-account' });
        const account = await readNativeQuickReplyStartup(f.host); expect(account.revision).not.toBe(selected.revision);
        f.settings({ extension_settings: { quickReplyV2: { isEnabled: false, config: config('A') } } });
        const disabled = await readNativeQuickReplyStartup(f.host); expect(disabled.revision).not.toBe(account.revision);
        f.add('A', { ...source, qrList: [{ ...source.qrList[0], message: '/pass exact' }] });
        const changed = await readNativeQuickReplyStartup(f.host); expect(changed.revision).not.toBe(disabled.revision);
        f.add('A', { ...source, qrList: [{ ...source.qrList[0], message: '/pass exact', preventAutoExecute: false }] });
        expect((await readNativeQuickReplyStartup(f.host)).revision).not.toBe(changed.revision);
    });

    test.each([false, true])('retains every non-startup flag and exact WI IDs through duplicate scopes (legacy=%s)', async legacy => {
        const triggers = ['user', 'ai', 'chatChanged', 'groupMemberDraft', 'newChat', 'beforeGeneration', 'worldInfo'];
        const fields = legacy
            ? ['autoExecute_userMessage', 'autoExecute_botMessage', 'autoExecute_chatLoad', 'autoExecute_groupMemberDraft', 'autoExecute_newChat', 'autoExecute_beforeGeneration']
            : ['executeOnUser', 'executeOnAi', 'executeOnChatChange', 'executeOnGroupMemberDraft', 'executeOnNewChat', 'executeBeforeGeneration'];
        const f = fixture({ quickReplyV2: { isEnabled: true, config: config('missing', 'A', 'A'), characterConfigs: { 'character.png': config('A', 'A') } } });
        const entries = fields.map((field, index) => ({ [field]: index === 0 ? 'truthy source flag' : true, [legacy ? 'mes' : 'message']: `/pass ${index}  `, preventAutoExecute: false }));
        entries.push({ automationId: '  Exact:漢  ', [legacy ? 'mes' : 'message']: '/pass wi', preventAutoExecute: false });
        entries.push({ automationId: '', [legacy ? 'mes' : 'message']: '/pass never' });
        // Migration copies only the legacy fields; modern sets likewise ignore legacy-only flags.
        entries.push(legacy ? { executeOnStartup: true, executeOnUser: true, mes: '/pass ignored modern flags' } : { autoExecute_appStartup: true, autoExecute_userMessage: true, message: '/pass ignored legacy flags' });
        const file = f.add('A', legacy ? { name: 'A', quickReplySlots: entries } : set('A', [], { qrList: entries }));
        f.card(); const chat = f.chat({ quickReply: config('A', 'missing', 'A') }); f.select({ characterId: 'character', chatId: 'chat' });
        const before = [file, chat, f.settingsFile].map(file => [file, fs.readFileSync(file)]);
        const plan = await readNativeQuickReplyStartup(f.host);
        expect(plan.replies).toEqual([]);
        for (let index = 0; index < triggers.length; index++) {
            expect(plan.events[triggers[index]]).toEqual([['global', 1], ['global', 2], ['chat', 0], ['chat', 2], ['character', 0], ['character', 1]].map(([scope, linkIndex]) => ({
                setName: 'A', label: '', message: index === 6 ? '/pass wi' : `/pass ${index}  `, disableSend: false,
                scope, linkIndex, replyIndex: index, preventAutoExecute: legacy,
                ...(index === 6 ? { automationId: '  Exact:漢  ' } : {}),
            })));
        }
        for (const [file, bytes] of before) expect(fs.readFileSync(file)).toEqual(bytes);
        expect(f.host.emit).not.toHaveBeenCalled(); expect(f.host.applyMacroLike).not.toHaveBeenCalled();
    });

    test.each([false, true])('world-info planning accepts all truthy string IDs and rejects truthy nonstrings (legacy=%s)', async legacy => {
        const f = fixture({ quickReplyV2: { config: config('A') } });
        const save = ids => f.add('A', legacy ? { name: 'A', quickReplySlots: ids.map(automationId => ({ automationId })) } : set('A', [], { qrList: ids.map(automationId => ({ automationId })) }));
        save([undefined, null, false, 0, '', ' ', 'same', 'same', 'Same']);
        const plan = await readNativeQuickReplyStartup(f.host);
        expect(plan.events.worldInfo.map(reply => [reply.replyIndex, reply.automationId])).toEqual([[5, ' '], [6, 'same'], [7, 'same'], [8, 'Same']]);
        for (const invalid of [true, 1, [], {}]) {
            save([invalid]);
            await expect(readNativeQuickReplyStartup(f.host)).rejects.toMatchObject({ status: 422 });
        }
    });

    test('event code, flags, IDs and repeated link order all invalidate startup-only approvals', async () => {
        const f = fixture({ quickReplyV2: { isEnabled: true, config: config('A', 'B', 'A') } });
        const source = set('A', [], { qrList: [{ message: '/pass startup', executeOnStartup: true }, { message: '/pass event ', executeOnUser: true, automationId: 'one' }] });
        f.add('A', source); f.add('B', set('B', [], { qrList: [{ message: '/pass other', executeOnAi: true }] }));
        let previous = await readNativeQuickReplyStartup(f.host);
        const startup = previous.replies;
        for (const change of [
            () => { source.qrList[1].message = '/pass event'; },
            () => { source.qrList[1].executeOnAi = true; },
            () => { source.qrList[1].executeOnUser = 'still truthy'; },
            () => { source.qrList[1].automationId = 'One'; },
            () => { source.qrList[1].preventAutoExecute = false; },
            () => { f.settings({ extension_settings: { quickReplyV2: { isEnabled: true, config: config('B', 'A', 'A') } } }); },
        ]) {
            change(); f.add('A', source);
            const next = await readNativeQuickReplyStartup(f.host);
            expect(next.revision).not.toBe(previous.revision);
            if (next.replies[0].linkIndex === 0) expect(next.replies).toEqual(startup);
            previous = next;
        }
    });

    test.each(['owner', 'account', 'selection'])('event-only reviews reject %s changes across the character await', async kind => {
        const f = fixture({ quickReplyV2: { config: config('A') } });
        f.add('A', set('A', [], { qrList: [{ message: '/pass event', executeOnUser: true }] }));
        f.card(); f.select({ characterId: 'character' });
        const pending = readNativeQuickReplyStartup(f.host);
        if (kind === 'owner') f.loseOwner();
        if (kind === 'account') f.switchSession({ ...f.session, handle: 'other' });
        if (kind === 'selection') f.select({ characterId: 'character', presetName: 'other' });
        await expect(pending).rejects.toThrow();
    });

    test('bounds aggregate occurrences across startup and all events, not just each bucket', async () => {
        const f = fixture({ quickReplyV2: { config: config(...Array(512).fill('A')) } });
        const entry = { message: '/pass all', executeOnStartup: true, executeOnUser: true, executeOnAi: true, executeOnChatChange: true, executeOnGroupMemberDraft: true, executeOnNewChat: true, executeBeforeGeneration: true, automationId: 'wi' };
        f.add('A', set('A', [], { qrList: [entry] }));
        const plan = await readNativeQuickReplyStartup(f.host);
        expect(plan.replies).toHaveLength(512);
        for (const bucket of Object.values(plan.events)) expect(bucket).toHaveLength(512);
        f.settings({ extension_settings: { quickReplyV2: { config: config(...Array(513).fill('A')) } } });
        await expect(readNativeQuickReplyStartup(f.host)).rejects.toMatchObject({ status: 413 });
    });

    test('bounds combined UTF-8 event bytes even when each individual bucket is within its limit', async () => {
        const f = fixture({ quickReplyV2: { config: config(...Array(47).fill('A')) } });
        f.add('A', set('A', [], { qrList: [{ message: '漢'.repeat(30000), executeOnUser: true, automationId: 'wi' }] }));
        await expect(readNativeQuickReplyStartup(f.host)).rejects.toMatchObject({ status: 413 });
    });

    test('bounds repeated expansions at 4096 occurrences without deduplicating or truncating', async () => {
        const f = fixture({ quickReplyV2: { config: config(...Array(4096).fill('A')) } });
        f.add('A', set('A', [], { qrList: [{ message: '/pass x', executeOnStartup: true }] }));
        const plan = await readNativeQuickReplyStartup(f.host);
        expect(plan.replies).toHaveLength(4096);
        expect(plan.replies[4095]).toMatchObject({ linkIndex: 4095, message: '/pass x' });
        f.settings({ extension_settings: { quickReplyV2: { config: config(...Array(4097).fill('A')) } } });
        await expect(readNativeQuickReplyStartup(f.host)).rejects.toMatchObject({ status: 413 });
    });

    test('bounds repeated UTF-8 occurrence bytes even when the stored set itself is small', async () => {
        const f = fixture({ quickReplyV2: { config: config(...Array(94).fill('A')) } });
        f.add('A', set('A', [], { qrList: [{ message: '漢'.repeat(30000), executeOnStartup: true }] }));
        await expect(readNativeQuickReplyStartup(f.host)).rejects.toMatchObject({ status: 413 });
    });

    test('missing storage is inert and groups never activate a speaker character config', async () => {
        const empty = fixture(); fs.rmdirSync(empty.directories.quickreplies);
        expect(await readNativeQuickReplyStartup(empty.host)).toMatchObject({ enabled: false, replies: [] });
        expect(fs.existsSync(empty.settingsFile)).toBe(false); expect(fs.existsSync(empty.directories.quickreplies)).toBe(false);
        const f = fixture({ quickReplyV2: { isEnabled: true, config: config('missing'), characterConfigs: { 'missing.png': config('A') } } });
        f.add('A', set('A', [], { qrList: [{ message: '/pass group', executeOnStartup: true }] }));
        f.group({ quickReply: config('A') }); f.select({ groupId: 'group', chatId: 'group-chat', characterId: 'missing' });
        expect(await readNativeQuickReplyStartup(f.host)).toMatchObject({ enabled: true, replies: [{ scope: 'chat', message: '/pass group' }] });
        expect(fs.readdirSync(f.directories.characters)).toEqual([]);
    });
});

describe('strict Quick Reply snapshots and resource bounds', () => {
    test.each([
        '{broken', Buffer.from([0xff]), '[]',
        JSON.stringify({ extension_settings: [] }),
        JSON.stringify({ extension_settings: { quickReplyV2: false } }),
        JSON.stringify({ extension_settings: { quickReplyV2: {} } }),
        JSON.stringify({ extension_settings: { quickReplyV2: { config: { setList: false } } } }),
        JSON.stringify({ extension_settings: { quickReplyV2: { config: { setList: [{ set: 12 }] } } } }),
        JSON.stringify({ extension_settings: { quickReplyV2: { config: {}, characterConfigs: { other: [] } } } }),
        JSON.stringify({ extension_settings: { quickReply: { selectedPreset: 12 } } }),
    ])('rejects corrupt configured settings %# rather than falling back', async bytes => {
        const f = fixture(); f.add('Default'); fs.writeFileSync(f.settingsFile, bytes);
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 422 });
        expect(fs.readFileSync(f.settingsFile)).toEqual(Buffer.from(bytes));
    });

    test.each([
        '{broken', Buffer.from([0xc3, 0x28]), 'null',
        JSON.stringify({ name: 'Bad', version: 2, qrList: {} }),
        JSON.stringify({ name: 'Bad', quickReplySlots: false }),
        JSON.stringify(set('Bad', [['go', 42]])),
        JSON.stringify(set('Bad', [['go', '/echo ok']], { disableSend: 'false' })),
    ])('rejects corrupt set %# even when a different active set matches', async bytes => {
        const f = fixture(); f.add('Default'); fs.writeFileSync(path.join(f.directories.quickreplies, 'bad.json'), bytes);
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 422 });
    });

    test.each(['{bad\n', `${JSON.stringify({ chat_metadata: [] })}\n`, `${JSON.stringify({ chat_metadata: { quickReply: { setList: 'bad' } } })}\n`, Buffer.from([0xff])])('rejects corrupt selected chat %#', async bytes => {
        const f = fixture(); f.add('Default'); f.card(); const file = f.chat(); fs.writeFileSync(file, bytes); f.select({ characterId: 'character', chatId: 'chat' });
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 422 });
    });

    test('ignores missing source-filtered links and non-JSON entries but not missing selected history', async () => {
        const f = fixture({ quickReplyV2: { config: config('Missing', 'Default') } }); f.add('Default');
        fs.writeFileSync(path.join(f.directories.quickreplies, 'opaque.txt'), '{bad');
        fs.writeFileSync(path.join(f.directories.quickreplies, 'uppercase.JSON'), '{bad');
        expect((await resolveNativeQuickReply(f.host, 'go')).setName).toBe('Default');
        f.card(); f.select({ characterId: 'character', chatId: 'missing' });
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 404 });
    });

    test.each(['settings', 'set', 'chat'])('fails closed on unreadable %s snapshots', async kind => {
        const f = fixture(); const setFile = f.add('Default'); f.settings({});
        let target = kind === 'settings' ? f.settingsFile : setFile;
        if (kind === 'chat') { f.card(); target = f.chat(); f.select({ characterId: 'character', chatId: 'chat' }); }
        const open = fs.openSync;
        jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
            if (file === target) throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
            return open(file, ...args);
        });
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 422 });
    });

    test.each(['set', 'settings', 'library', 'card', 'chat', 'group'])('rejects symlinked %s storage where supported', async kind => {
        const f = fixture(); const setFile = f.add('Default'); f.settings({});
        let target = kind === 'settings' ? f.settingsFile : setFile, type = 'file';
        if (kind === 'library') { target = f.directories.quickreplies; type = process.platform === 'win32' ? 'junction' : 'dir'; }
        if (kind === 'card') { target = f.card(); f.select({ characterId: 'character' }); }
        if (kind === 'chat') { f.card(); target = f.chat(); f.select({ characterId: 'character', chatId: 'chat' }); }
        if (kind === 'group') { f.group(); target = path.join(f.directories.groups, 'group.json'); f.select({ groupId: 'group', chatId: 'group-chat' }); }
        const outside = path.join(f.root, `outside-${kind}`); fs.renameSync(target, outside);
        if (!trySymlink(outside, target, type)) { fs.renameSync(outside, target); return; }
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 422 });
    });

    test('rejects a library outside its account and JSON-named directories', async () => {
        const f = fixture(), other = fixture(); f.add('Default'); other.add('Default');
        f.directories.quickreplies = other.directories.quickreplies;
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 422 });
        f.directories.quickreplies = path.join(f.root, USER_DIRECTORY_TEMPLATE.quickreplies);
        fs.mkdirSync(path.join(f.directories.quickreplies, 'directory.json'));
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 422 });
    });

    test('rejects file mutation during a no-follow read', async () => {
        const f = fixture(), file = f.add('Default'), originalRead = fs.readSync;
        let changed = false;
        jest.spyOn(fs, 'readSync').mockImplementation((fd, ...args) => {
            const count = originalRead(fd, ...args);
            if (!changed) { changed = true; fs.appendFileSync(file, ' '); }
            return count;
        });
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 409 });
    });

    test('rejects an inventory changed while reading its regular files', async () => {
        const f = fixture(); f.add('Default'); const originalRead = fs.readSync;
        let changed = false;
        jest.spyOn(fs, 'readSync').mockImplementation((fd, ...args) => {
            const count = originalRead(fd, ...args);
            if (!changed) { changed = true; f.add('late', set('Late')); fs.utimesSync(f.directories.quickreplies, 0, 0); }
            return count;
        });
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 409 });
    });

    test('does not hide a set that disappears after it was inventoried', async () => {
        const f = fixture(), file = f.add('Default'), originalOpen = fs.openSync;
        jest.spyOn(fs, 'openSync').mockImplementation((name, ...args) => {
            if (name === file) throw Object.assign(new Error('disappeared'), { code: 'ENOENT' });
            return originalOpen(name, ...args);
        });
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 422 });
    });

    test('enforces the 1 MiB file bound before parsing', async () => {
        const f = fixture(); f.add('Default'); fs.writeFileSync(path.join(f.directories.quickreplies, 'huge.json'), Buffer.alloc(1024 * 1024 + 1, 32));
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 413 });
    });

    test('enforces the 8 MiB aggregate bound across otherwise valid individual files', async () => {
        const f = fixture();
        for (let index = 0; index < 9; index++) {
            const value = set(index === 0 ? 'Default' : `Set${index}`, [['go', '/echo ok']], { padding: '' });
            value.padding = 'x'.repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(value)));
            f.add(`set-${index}`, value);
            if (index === 7) expect((await resolveNativeQuickReply(f.host, 'go')).setName).toBe('Default');
        }
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 413 });
    });

    test('allows exactly 512 JSON files but rejects the 513th', async () => {
        const f = fixture();
        for (let index = 0; index < 512; index++) f.add(String(index).padStart(3, '0'), set(index === 0 ? 'Default' : `Set${index}`));
        expect((await resolveNativeQuickReply(f.host, 'go')).setName).toBe('Default');
        f.add('overflow');
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 413 });
    });

    test.each([false, true])('enforces the 4096 reply boundary for legacy=%s', async legacy => {
        const f = fixture();
        const entries = Array.from({ length: 4096 }, (_, index) => legacy ? { label: index === 0 ? 'go' : String(index), mes: '/echo ok' } : { label: index === 0 ? 'go' : String(index), message: '/echo ok' });
        const value = legacy ? { name: 'Default', quickReplySlots: entries } : { name: 'Default', version: 2, qrList: entries };
        f.add('Default', value); expect((await resolveNativeQuickReply(f.host, 'go')).message).toBe('/echo ok');
        entries.push(entries[0]); f.add('Default', value);
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 413 });
    });

    test.each([false, true])('measures the 65536 message limit in UTF-16 code units for legacy=%s', async legacy => {
        const f = fixture(), message = '😀'.repeat(32768);
        const value = legacy ? { name: 'Default', quickReplySlots: [{ label: 'go', mes: message }] } : set('Default', [['go', message]]);
        f.add('Default', value); expect((await resolveNativeQuickReply(f.host, 'go')).message).toBe(message);
        if (legacy) value.quickReplySlots[0].mes += 'x'; else value.qrList[0].message += 'x';
        f.add('Default', value);
        await expect(resolveNativeQuickReply(f.host, 'go')).rejects.toMatchObject({ status: 413 });
    });
});

describe('Quick Reply ownership across awaited card reads', () => {
    test.each(['owner', 'account', 'handle', 'root', 'library', 'character-directory', 'character', 'chat', 'group', 'preset'])('rejects a changed %s after the await', async kind => {
        const f = fixture(); f.add('Default'); f.card(); f.select({ characterId: 'character' });
        const pending = resolveNativeQuickReply(f.host, 'go');
        if (kind === 'owner') f.loseOwner();
        else if (kind === 'account') { const other = fixture(); f.switchSession(other.session); }
        else if (kind === 'handle') f.session.handle = 'other';
        else if (kind === 'root') f.directories.root = path.join(f.root, 'other');
        else if (kind === 'library') f.directories.quickreplies = path.join(f.root, 'other');
        else if (kind === 'character-directory') f.directories.characters = path.join(f.root, 'other');
        else f.select({ characterId: 'character', [kind === 'character' ? 'characterId' : kind === 'chat' ? 'chatId' : kind === 'group' ? 'groupId' : 'presetName']: 'changed' });
        await expect(pending).rejects.toThrow(kind === 'owner' ? /owner lost/ : /context changed/);
    });

    test.each(['handle', 'directory'])('rechecks the authenticated request %s even if host.session stays captured', async kind => {
        const f = fixture(); f.add('Default'); f.card(); f.select({ characterId: 'character' });
        f.host.request = { user: { profile: { handle: f.session.handle }, directories: { ...f.directories } } };
        const pending = resolveNativeQuickReply(f.host, 'go');
        if (kind === 'handle') f.host.request.user.profile.handle = 'other';
        else f.host.request.user.directories.root = path.join(f.root, 'other');
        await expect(pending).rejects.toMatchObject({ status: 409 });
    });

    test('rechecks ownership when the awaited card read rejects', async () => {
        const f = fixture(); f.add('Default'); const card = f.card(); f.select({ characterId: 'character' });
        fs.writeFileSync(card, 'not a PNG card');
        const pending = resolveNativeQuickReply(f.host, 'go'); f.loseOwner();
        await expect(pending).rejects.toThrow(/owner lost/);
    });

    test('rejects a card replaced across the awaited read without changing any account bytes', async () => {
        const f = fixture(); const file = f.add('Default'), card = f.card(), before = fs.readFileSync(file); f.select({ characterId: 'character' });
        const pending = resolveNativeQuickReply(f.host, 'go'); fs.appendFileSync(card, 'changed');
        await expect(pending).rejects.toMatchObject({ status: 409 });
        expect(fs.readFileSync(file)).toEqual(before); expect(fs.existsSync(f.settingsFile)).toBe(false);
    });
});
