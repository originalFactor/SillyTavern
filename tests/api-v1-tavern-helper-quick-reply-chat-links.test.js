import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { SETTINGS_FILE, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { clearGenerations, createGeneration, fail } from '../dist/src/headless/generation-store.js';
import { updateNativeQuickReplyChatSet } from '../dist/src/headless/tavern-helper-quick-reply-chat-links.js';

const roots = [];
afterEach(() => {
    jest.restoreAllMocks();
    clearGenerations();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const edit = (action = 'on', name = 'Target', isVisible = true) => ({ action, name, isVisible });
const link = (set, isVisible = false, extra = {}) => ({ set, isVisible, ...extra });
const config = (...names) => ({ setList: names.map(name => link(name)) });
const set = name => ({ version: 2, name, disableSend: false, qrList: [{ label: 'body', message: '/setvar key=forbidden changed | /send must-not-run', isHidden: false }] });
const rows = file => fs.readFileSync(file, 'utf8').replace(/^\ufeff/, '').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
const snapshot = files => files.map(file => [file, fs.readFileSync(file)]);
function unchanged(before) { for (const [file, bytes] of before) expect(fs.readFileSync(file).equals(bytes)).toBe(true); }
function fixture({ kind = 'character', metadata = {}, headerless = false } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-qr-chat-links-'));
    roots.push(root);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    const settingsFile = path.join(root, SETTINGS_FILE);
    const settings = { username: 'Reader', user_avatar: 'reader.png', main_api: 'openai', opaque: { keep: true }, extension_settings: { quickReplyV2: { config: config('Global'), characterConfigs: { 'character.png': config('Character') } } } };
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
    const secrets = path.join(root, 'secrets.json'), provider = path.join(root, 'provider-state.json'), vault = path.join(root, 'vault.json');
    fs.writeFileSync(secrets, 'secrets must stay byte-exact\r\n');
    fs.writeFileSync(provider, '{ "provider": "opaque state" }\r\n');
    fs.writeFileSync(vault, 'opaque vault bytes\u0000\r\n');
    const card = path.join(directories.characters, 'character.png');
    fs.copyFileSync(path.join(process.cwd(), 'default/content/default_Seraphina.png'), card);
    const isGroup = kind === 'group' || kind === 'shared';
    const groupFile = path.join(directories.groups, 'group.json');
    const descriptor = { name: 'Group', members: [], chats: ['room'], chat_id: 'room', opaque: { keep: true } };
    const groupFiles = [];
    if (isGroup) {
        fs.writeFileSync(groupFile, JSON.stringify(descriptor));
        groupFiles.push(groupFile);
        if (kind === 'shared') {
            const other = path.join(directories.groups, 'other.json');
            fs.writeFileSync(other, JSON.stringify({ ...descriptor, name: 'Other' }));
            groupFiles.push(other);
        }
    }
    const chatDirectory = isGroup ? directories.groupChats : path.join(directories.chats, 'character');
    fs.mkdirSync(chatDirectory, { recursive: true });
    const file = path.join(chatDirectory, 'room.jsonl');
    const header = { vendor: { opaque: ['preserved'] }, chat_metadata: metadata };
    const messages = [{ name: 'Reader', is_user: true, mes: 'first raw row', extra: { opaque: true } }, { name: 'Bot', is_user: false, mes: 'second raw row', swipes: ['original', 'alternate'], swipe_id: 1 }];
    const rawMessages = messages.map(message => JSON.stringify(message).replace(':', ' : ')).join('\r\n \t\r\n') + '\r\n';
    fs.writeFileSync(file, '\ufeff' + (headerless ? '' : JSON.stringify(header).replace(':', ' : ') + '\r\n \t\r\n') + rawMessages);
    const session = { handle: 'qr-chat-links', directories, settings, extensionSettings: settings.extension_settings, userName: 'Reader', characterAvatar: 'reader.png' };
    let currentSession = session;
    let selection = kind === 'none' ? {} : isGroup ? { groupId: 'group', chatId: 'room', characterId: 'missing-speaker' } : { characterId: 'character', chatId: 'room' };
    let active = true;
    const host = {
        session: () => currentSession,
        selection: () => selection,
        request: { user: { profile: { handle: session.handle }, directories: { ...directories } } },
        assertActive() { if (!active) throw new Error('owner cancelled'); },
        emit: jest.fn(async () => {}), diagnostic: jest.fn(), applyMacroLike: jest.fn(text => text),
    };
    const protectedFiles = [settingsFile, secrets, provider, vault, card, ...groupFiles];
    const f = {
        root, directories, session, host, settings, settingsFile, file, groupFile, groupFiles, header, messages, rawMessages, protectedFiles,
        select(value) { selection = value; },
        selection: () => selection,
        switchSession(value) { currentSession = value; },
        loseOwner() { active = false; },
        add(name = 'Target', value = set(name)) {
            const target = path.join(directories.quickreplies, `${name}.json`);
            fs.writeFileSync(target, JSON.stringify(value, null, 2));
            protectedFiles.push(target);
            return target;
        },
    };
    f.add();
    return f;
}
function pauseAtFlush(f, nth) {
    let calls = 0, release, reject, entered;
    const waiting = new Promise(resolve => { entered = resolve; });
    const barrier = new Promise((resolve, fail) => { release = resolve; reject = fail; });
    f.host.flushSettings = () => {
        if (++calls === nth) { entered(); return barrier; }
        return Promise.resolve();
    };
    return { waiting, release: () => release(), reject: error => reject(error) };
}
function trySymlink(target, destination, type) {
    try { fs.symlinkSync(target, destination, type); return true; }
    catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return false; throw error; }
}
function admit(f, kind, unresolved = false) {
    const { record } = createGeneration({
        handle: f.session.handle, directories: f.session.directories, clientRequestId: `qr-chat-${kind}-${unresolved}`,
        characterId: kind === 'shared' ? 'other' : kind === 'group' ? 'group' : 'character', chatId: 'room',
        targetKind: kind === 'character' ? 'character' : 'group', type: 'normal',
    });
    if (unresolved) fail(record, 'unknown', 'Unknown fixture outcome.');
    return record;
}

describe('native source chat Quick Reply set links', () => {
    test.each([
        ['on', false, true], ['on', true, true], ['off', false, false], ['off', true, false], ['toggle', false, true], ['toggle', true, false],
    ])('%s applies the source transition from linked=%s to linked=%s', async (action, initiallyLinked, expected) => {
        const initial = { enabled: false, opaque: { nested: ['keep'] }, setList: initiallyLinked ? [link('Target', false, { vendor: 7 })] : [] };
        const f = fixture({ metadata: { other: { keep: true }, quickReply: initial } });
        const before = snapshot(f.protectedFiles), raw = fs.readFileSync(f.file);
        expect(await updateNativeQuickReplyChatSet(f.host, edit(action))).toBe(true);
        const header = rows(f.file)[0];
        expect(header).toEqual({ ...f.header, chat_metadata: { other: { keep: true }, quickReply: { ...initial, setList: expected ? [initiallyLinked ? initial.setList[0] : link('Target', true)] : [] } } });
        expect(fs.readFileSync(f.file, 'utf8').endsWith(f.rawMessages)).toBe(true);
        if ((action === 'on' && initiallyLinked) || (action === 'off' && !initiallyLinked)) expect(fs.readFileSync(f.file)).toEqual(raw);
        unchanged(before);
        expect(f.host.emit).not.toHaveBeenCalled();
        expect(f.host.applyMacroLike).not.toHaveBeenCalled();
    });

    test.each(['on', 'toggle'])('%s defaults visibility to true and preserves explicit false', async action => {
        const f = fixture();
        expect(await updateNativeQuickReplyChatSet(f.host, { action, name: 'Target' })).toBe(true);
        expect(rows(f.file)[0].chat_metadata.quickReply.setList).toEqual([link('Target', true)]);
        await updateNativeQuickReplyChatSet(f.host, edit('off'));
        await updateNativeQuickReplyChatSet(f.host, edit(action, 'Target', false));
        expect(rows(f.file)[0].chat_metadata.quickReply.setList).toEqual([link('Target', false)]);
    });

    test('adding an existing invisible link does not update visibility or opaque fields or reserialize a header', async () => {
        const f = fixture({ metadata: { quickReply: { setList: [link('Target', false, { opaque: ['keep'] })], vendor: 4 } } });
        const before = snapshot([f.file, ...f.protectedFiles]);
        expect(await updateNativeQuickReplyChatSet(f.host, edit('on', 'Target', true))).toBe(true);
        unchanged(before);
    });

    test.each(['off', 'toggle'])('%s removes only the first duplicate and retains dangling links, order and opaque fields', async action => {
        const a = link('Dangling', true, { opaque: 'first' }), first = link('Target', false, { duplicate: 1 });
        const middle = { set: 'Other', opaque: { nested: true } }, second = link('Target', true, { duplicate: 2 });
        const initial = { enabled: false, opaque: { keep: ['config'] }, setList: [a, first, middle, second] };
        const f = fixture({ metadata: { quickReply: initial, other: [1, 2] } });
        const before = snapshot(f.protectedFiles);
        await updateNativeQuickReplyChatSet(f.host, edit(action));
        expect(rows(f.file)[0]).toEqual({ ...f.header, chat_metadata: { other: [1, 2], quickReply: { ...initial, setList: [a, middle, second] } } });
        unchanged(before);
    });

    test.each([undefined, null, {}, { setList: null }, { setList: [] }])('removing an absent link in config %j is byte-exact and creates no metadata', async initial => {
        const f = fixture({ metadata: { quickReply: initial, opaque: true } });
        const before = snapshot([f.file, ...f.protectedFiles]);
        expect(await updateNativeQuickReplyChatSet(f.host, edit('off'))).toBe(true);
        unchanged(before);
    });

    test.each(['on', 'off', 'toggle'])('%s returns false for a missing exact target even if differently cased names exist', async action => {
        const f = fixture({ metadata: { quickReply: config('Missing') } });
        f.add('target');
        const before = snapshot([f.file, ...f.protectedFiles]);
        expect(await updateNativeQuickReplyChatSet(f.host, edit(action, 'TARGET'))).toBe(false);
        unchanged(before);
    });

    test.each([{}, { characterId: 'character' }, { groupId: 'group' }, { chatId: 'room' }])('no selected chat %j returns before target lookup or settings flush', async selection => {
        const f = fixture({ kind: 'none' });
        f.select(selection);
        fs.writeFileSync(path.join(f.directories.quickreplies, 'Target.json'), 'malformed library must not be read');
        f.host.flushSettings = jest.fn(async () => { throw new Error('must not flush a no-chat command'); });
        const before = snapshot([f.file, ...f.protectedFiles]);
        for (const action of ['on', 'off', 'toggle']) expect(await updateNativeQuickReplyChatSet(f.host, edit(action, 'Missing'))).toBe(true);
        expect(f.host.flushSettings).not.toHaveBeenCalled();
        unchanged(before);
    });

    test.each(['character', 'group', 'shared'])('headerless %s no-op preserves BOM, CRLF and indices until a binding needs a header', async kind => {
        const f = fixture({ kind, headerless: true });
        const original = fs.readFileSync(f.file), before = snapshot(f.protectedFiles);
        expect(await updateNativeQuickReplyChatSet(f.host, edit('off'))).toBe(true);
        expect(fs.readFileSync(f.file)).toEqual(original);
        expect(rows(f.file)).toEqual(f.messages);
        expect(await updateNativeQuickReplyChatSet(f.host, edit('on'))).toBe(true);
        expect(fs.readFileSync(f.file, 'utf8')).toBe('\ufeff' + JSON.stringify({ chat_metadata: { quickReply: { setList: [link('Target', true)] } } }) + '\n' + f.rawMessages);
        expect(rows(f.file).slice(1)).toEqual(f.messages);
        unchanged(before);
    });

    test.each(['group', 'shared'])('%s updates only its transcript header, leaving descriptors and speaker cards unchanged', async kind => {
        const metadata = { group: { opaque: true }, quickReply: { vendor: true, setList: [link('Dangling')] } };
        const f = fixture({ kind, metadata });
        const before = snapshot(f.protectedFiles);
        await updateNativeQuickReplyChatSet(f.host, edit('on'));
        expect(rows(f.file)[0]).toEqual({ ...f.header, chat_metadata: { ...metadata, quickReply: { vendor: true, setList: [link('Dangling'), link('Target', true)] } } });
        expect(fs.readFileSync(f.file, 'utf8').endsWith(f.rawMessages)).toBe(true);
        unchanged(before);
    });

    test.each(['group', 'shared'])('%s applies on, toggle, off and toggle without changing shared message rows', async kind => {
        const f = fixture({ kind }), before = snapshot(f.protectedFiles);
        await updateNativeQuickReplyChatSet(f.host, edit('on', 'Target', false));
        expect(rows(f.file)[0].chat_metadata.quickReply.setList).toEqual([link('Target', false)]);
        await updateNativeQuickReplyChatSet(f.host, edit('toggle'));
        expect(rows(f.file)[0].chat_metadata.quickReply.setList).toEqual([]);
        await updateNativeQuickReplyChatSet(f.host, edit('off'));
        expect(rows(f.file)[0].chat_metadata.quickReply.setList).toEqual([]);
        await updateNativeQuickReplyChatSet(f.host, edit('toggle'));
        expect(rows(f.file)[0].chat_metadata.quickReply.setList).toEqual([link('Target', true)]);
        expect(rows(f.file).slice(1)).toEqual(f.messages);
        expect(fs.readFileSync(f.file, 'utf8').endsWith(f.rawMessages)).toBe(true);
        unchanged(before);
    });

    test('queued settings finish before library validation without being overwritten by chat publication', async () => {
        const f = fixture(), barrier = pauseAtFlush(f, 1);
        const pending = updateNativeQuickReplyChatSet(f.host, edit());
        await barrier.waiting;
        expect(rows(f.file)[0].chat_metadata).toEqual({});
        fs.writeFileSync(path.join(f.directories.quickreplies, 'Target.json'), JSON.stringify(set('Renamed')));
        const saved = { ...f.settings, opaque: { queued: 'must stay' } };
        fs.writeFileSync(f.settingsFile, JSON.stringify(saved, null, 3));
        const before = snapshot([f.file, ...f.protectedFiles]);
        barrier.release();
        expect(await pending).toBe(false);
        unchanged(before);
        fs.writeFileSync(path.join(f.directories.quickreplies, 'Target.json'), JSON.stringify(set('Target')));
        const protectedBefore = snapshot(f.protectedFiles);
        expect(await updateNativeQuickReplyChatSet(f.host, edit())).toBe(true);
        unchanged(protectedBefore);
    });

    test('failed queued settings abort before validating the library or changing a transcript', async () => {
        const f = fixture();
        fs.writeFileSync(path.join(f.directories.quickreplies, 'Target.json'), 'malformed library');
        f.host.flushSettings = async () => { throw new Error('queued save failed'); };
        const before = snapshot([f.file, ...f.protectedFiles]);
        await expect(updateNativeQuickReplyChatSet(f.host, edit())).rejects.toThrow('queued save failed');
        unchanged(before);
    });

    test('the edit request is immutable while library validation is awaiting its save barrier', async () => {
        const f = fixture(), barrier = pauseAtFlush(f, 2), requested = edit('on', 'Target', false);
        const pending = updateNativeQuickReplyChatSet(f.host, requested);
        await barrier.waiting;
        Object.assign(requested, edit('off', 'Missing', true));
        barrier.release();
        expect(await pending).toBe(true);
        expect(rows(f.file)[0].chat_metadata.quickReply.setList).toEqual([link('Target', false)]);
    });
});

describe('strict selected-chat link snapshots', () => {
    test.each([false, 1, 'invalid', [], { setList: {} }, { setList: [null] }, { setList: [{ set: 4 }] }, { setList: [{ set: 'Target', isVisible: 'false' }] }])('rejects malformed Quick Reply config %j without touching persisted bytes', async quickReply => {
        const f = fixture({ metadata: { quickReply, keep: true } });
        const before = snapshot([f.file, ...f.protectedFiles]);
        await expect(updateNativeQuickReplyChatSet(f.host, edit())).rejects.toMatchObject({ status: 422, code: 'storage' });
        unchanged(before);
    });

    test.each(['malformed', 'invalid-utf8', 'invalid-metadata', 'duplicate-header', 'oversized', 'oversized-config'])('rejects %s transcript without truncation or partial publication', async kind => {
        const f = fixture();
        if (kind === 'malformed') fs.writeFileSync(f.file, '{bad json}\n');
        else if (kind === 'invalid-utf8') fs.writeFileSync(f.file, Buffer.from([0xff, 0xfe, 0x0a]));
        else if (kind === 'invalid-metadata') fs.writeFileSync(f.file, JSON.stringify({ chat_metadata: [] }) + '\n' + f.rawMessages);
        else if (kind === 'duplicate-header') fs.appendFileSync(f.file, JSON.stringify({ chat_metadata: {} }) + '\n');
        else if (kind === 'oversized') fs.writeFileSync(f.file, Buffer.alloc(8 * 1024 * 1024 + 1, 0x20));
        else fs.writeFileSync(f.file, JSON.stringify({ chat_metadata: { quickReply: { opaque: 'x'.repeat(8 * 1024 * 1024), setList: [] } } }) + '\n');
        const before = snapshot([f.file, ...f.protectedFiles]);
        await expect(updateNativeQuickReplyChatSet(f.host, edit())).rejects.toThrow();
        unchanged(before);
    });

    test.each(['character', 'group'])('rejects a symlinked %s transcript without modifying its target', async kind => {
        const f = fixture({ kind }), outside = path.join(f.root, 'outside.jsonl');
        fs.renameSync(f.file, outside);
        if (!trySymlink(outside, f.file, 'file')) { fs.renameSync(outside, f.file); return; }
        const before = snapshot([outside, ...f.protectedFiles]);
        await expect(updateNativeQuickReplyChatSet(f.host, edit())).rejects.toThrow();
        unchanged(before);
    });

    test('rejects a symlinked transcript ancestor instead of following account storage', async () => {
        const f = fixture(), original = path.dirname(f.file), outside = path.join(f.root, 'outside-chats');
        fs.renameSync(original, outside);
        if (!trySymlink(outside, original, 'junction')) { fs.renameSync(outside, original); return; }
        const before = snapshot([path.join(outside, 'room.jsonl'), ...f.protectedFiles]);
        await expect(updateNativeQuickReplyChatSet(f.host, edit())).rejects.toThrow();
        unchanged(before);
    });

    test('rejects a nonregular transcript', async () => {
        const f = fixture();
        fs.unlinkSync(f.file); fs.mkdirSync(f.file);
        const before = snapshot(f.protectedFiles);
        await expect(updateNativeQuickReplyChatSet(f.host, edit())).rejects.toThrow();
        expect(fs.statSync(f.file).isDirectory()).toBe(true);
        unchanged(before);
    });

    test.each(['malformed', 'oversized', 'symlink'])('unsafe %s Quick Reply library fails without changing transcript or credentials', async kind => {
        const f = fixture(), target = path.join(f.directories.quickreplies, 'Target.json');
        if (kind === 'malformed') fs.writeFileSync(target, '{ invalid set }');
        else if (kind === 'oversized') fs.writeFileSync(target, Buffer.alloc(1024 * 1024 + 1, 0x20));
        else {
            const outside = path.join(f.root, 'outside-set.json');
            fs.renameSync(target, outside);
            if (!trySymlink(outside, target, 'file')) { fs.renameSync(outside, target); return; }
            f.protectedFiles.push(outside);
        }
        const before = snapshot([f.file, ...f.protectedFiles]);
        await expect(updateNativeQuickReplyChatSet(f.host, edit())).rejects.toThrow();
        unchanged(before);
    });
});

const raceKinds = ['owner', 'session', 'account', 'handle', 'root', 'library', 'character-directory', 'chat-directory', 'group-directory', 'group-chat-directory', 'request-handle', 'request-directory', 'character', 'group', 'chat', 'preset', 'persona-name', 'persona-avatar', 'transcript'];
function race(f, kind) {
    if (kind === 'owner') f.loseOwner();
    else if (kind === 'session') f.switchSession({ ...f.session, handle: 'another-session' });
    else if (kind === 'account') f.switchSession(fixture().session);
    else if (kind === 'handle') f.session.handle = 'changed-handle';
    else if (kind === 'request-handle') f.host.request.user.profile.handle = 'changed-request';
    else if (kind === 'request-directory') f.host.request.user.directories.root = path.join(f.root, 'different-account');
    else if (kind === 'transcript') fs.appendFileSync(f.file, ' \r\n');
    else if (kind === 'group-revision') fs.appendFileSync(f.groupFile, ' ');
    else if (kind === 'persona-name' || kind === 'persona-avatar') fs.writeFileSync(f.settingsFile, JSON.stringify({ ...f.settings, [kind === 'persona-name' ? 'username' : 'user_avatar']: 'changed' }));
    else if (['root', 'library', 'character-directory', 'chat-directory', 'group-directory', 'group-chat-directory'].includes(kind)) {
        const key = { root: 'root', library: 'quickreplies', 'character-directory': 'characters', 'chat-directory': 'chats', 'group-directory': 'groups', 'group-chat-directory': 'groupChats' }[kind];
        f.directories[key] = path.join(f.root, `changed-${key}`);
    } else {
        const key = { character: 'characterId', group: 'groupId', chat: 'chatId', preset: 'presetName' }[kind];
        f.selection()[key] = 'changed-selection';
    }
}

describe('chat link ownership and publication fences', () => {
    test.each(['save', 'library', 'commit'].flatMap(stage => raceKinds.map(kind => [stage, kind])))('rejects %s-stage %s changes without overwriting newer state', async (stage, kind) => {
        const f = fixture();
        let before;
        if (stage === 'commit') {
            f.host.publishNativeEffect = publish => { race(f, kind); before = snapshot([f.file, ...f.protectedFiles]); publish(); };
            await expect(updateNativeQuickReplyChatSet(f.host, edit())).rejects.toThrow(kind === 'owner' ? /owner cancelled/ : /changed/i);
        } else {
            const barrier = pauseAtFlush(f, stage === 'save' ? 1 : 2);
            const pending = updateNativeQuickReplyChatSet(f.host, edit());
            await barrier.waiting;
            race(f, kind);
            before = snapshot([f.file, ...f.protectedFiles]);
            barrier.release();
            await expect(pending).rejects.toThrow(kind === 'owner' ? /owner cancelled/ : /changed/i);
        }
        unchanged(before);
    });

    test.each(['save', 'library', 'commit'].flatMap(stage => ['group', 'shared'].map(kind => [stage, kind])))('rejects %s-stage %s descriptor revisions, retaining the new descriptor and original transcript', async (stage, kind) => {
        const f = fixture({ kind });
        let before;
        if (stage === 'commit') {
            f.host.publishNativeEffect = publish => { race(f, 'group-revision'); before = snapshot([f.file, ...f.protectedFiles]); publish(); };
            await expect(updateNativeQuickReplyChatSet(f.host, edit())).rejects.toMatchObject({ status: 409 });
        } else {
            const barrier = pauseAtFlush(f, stage === 'save' ? 1 : 2), pending = updateNativeQuickReplyChatSet(f.host, edit());
            await barrier.waiting;
            race(f, 'group-revision'); before = snapshot([f.file, ...f.protectedFiles]);
            barrier.release();
            await expect(pending).rejects.toMatchObject({ status: 409 });
        }
        unchanged(before);
    });

    test.each(['save', 'library'])('rechecks owner cancellation when the %s barrier rejects', async stage => {
        const f = fixture(), barrier = pauseAtFlush(f, stage === 'save' ? 1 : 2);
        const pending = updateNativeQuickReplyChatSet(f.host, edit());
        await barrier.waiting;
        f.loseOwner();
        const before = snapshot([f.file, ...f.protectedFiles]);
        barrier.reject(new Error('barrier failed'));
        await expect(pending).rejects.toThrow('owner cancelled');
        unchanged(before);
    });

    test.each(['character', 'group', 'shared'].flatMap(kind => [false, true].flatMap(unresolved => ['initial', 'save', 'library', 'commit'].map(stage => [kind, unresolved, stage]))))('%s unresolved=%s admission at %s prevents history publication', async (kind, unresolved, stage) => {
        const f = fixture({ kind, headerless: kind !== 'character' });
        const before = snapshot([f.file, ...f.protectedFiles]);
        if (stage === 'initial') {
            admit(f, kind, unresolved);
            await expect(updateNativeQuickReplyChatSet(f.host, edit())).rejects.toThrow(/active generation|unresolved generation/i);
        } else if (stage === 'commit') {
            f.host.publishNativeEffect = publish => { admit(f, kind, unresolved); publish(); };
            await expect(updateNativeQuickReplyChatSet(f.host, edit())).rejects.toThrow(/active generation|unresolved generation/i);
        } else {
            const barrier = pauseAtFlush(f, stage === 'save' ? 1 : 2), pending = updateNativeQuickReplyChatSet(f.host, edit());
            await barrier.waiting;
            admit(f, kind, unresolved);
            barrier.release();
            await expect(pending).rejects.toThrow(/active generation|unresolved generation/i);
        }
        unchanged(before);
    });

    test('generation admission is also rechecked for an existing-link no-op and a missing set', async () => {
        for (const name of ['Target', 'Missing']) {
            clearGenerations();
            const f = fixture({ metadata: { quickReply: config('Target') } }), barrier = pauseAtFlush(f, 2);
            const before = snapshot([f.file, ...f.protectedFiles]), pending = updateNativeQuickReplyChatSet(f.host, edit('on', name));
            await barrier.waiting;
            admit(f, 'character');
            barrier.release();
            await expect(pending).rejects.toMatchObject({ status: 409 });
            unchanged(before);
        }
    });

    test('a denied publication has no metadata, composer, trigger or global persistence effects', async () => {
        const f = fixture();
        f.host.publishNativeEffect = () => { throw new Error('publication denied'); };
        const before = snapshot([f.file, ...f.protectedFiles]);
        await expect(updateNativeQuickReplyChatSet(f.host, edit())).rejects.toThrow('publication denied');
        unchanged(before);
        expect(f.host.emit).not.toHaveBeenCalled();
        expect(f.host.applyMacroLike).not.toHaveBeenCalled();
    });

    test('atomic replacement failure leaves the original transcript and no persistent partial file', async () => {
        const f = fixture(), before = snapshot([f.file, ...f.protectedFiles]);
        const directory = path.dirname(f.file), entries = fs.readdirSync(directory).sort(), rename = fs.renameSync;
        const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === f.file) throw Object.assign(new Error('chat disk full'), { code: 'ENOSPC' });
            return rename(source, destination);
        });
        await expect(updateNativeQuickReplyChatSet(f.host, edit())).rejects.toThrow('chat disk full');
        unchanged(before);
        expect(fs.readdirSync(directory).sort()).toEqual(entries);
        fault.mockRestore();
        expect(await updateNativeQuickReplyChatSet(f.host, edit())).toBe(true);
        expect(rows(f.file)[0].chat_metadata.quickReply).toEqual({ setList: [link('Target', true)] });
        unchanged(before.filter(([file]) => file !== f.file));
    });
});
