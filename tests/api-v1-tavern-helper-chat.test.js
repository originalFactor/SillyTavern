import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { createChat, readSettings, resolveChatPath, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { addNativeChatSwipe, createNativeChatApi, cutNativeSlashMessages, deleteNativeChatMessagesByName, deleteNativeChatSwipe, getNativeSlashMessages, projectNativeBrowserMessageMediaUnlink, publishNativeBrowserMessageFileRemoval, publishNativeBrowserMessageMediaUnlink, renameNativeChatMessageSender, sendNativeSlashMessage, setNativeChatMessageHidden, setNativeChatMessageRole, swipeNativeChatMessage } from '../dist/src/headless/tavern-helper-chat-api.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { saveGroup } from '../dist/src/headless/group-management.js';
import { createGeneration, fail } from '../dist/src/headless/generation-store.js';
import { NativeHelperFunctionTools } from '../dist/src/headless/tavern-helper-native-tools.js';

let root;
let session;
let selection;
let host;
let api;
let emitted;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-tavern-helper-chat-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    session = { handle: 'chat-adapter', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
    writeSettings(directories, { username: 'Reader', main_api: 'openai', extension_settings: {} });
    createChat(session, 'card', 'room', 'hello', 'Bot', { metadata: { preserve: true } });
    writeChat(resolveChatPath(session, 'card', 'room'), [
        { chat_metadata: { preserve: true }, vendor: { untouched: true } },
        {
            name: 'Reader', is_user: true, is_system: false, mes: 'alt', extra: { current: true },
            swipes: ['hello', 'alt'], variables: [{ first: true }, { second: true }], swipe_id: 1,
            swipe_info: [{ first: true }, { current: true }], opaque: { keep: true },
        },
        { name: 'Bot', is_user: false, is_system: true, mes: 'hidden response', extra: { type: 'narrator' } },
    ]);
    selection = { characterId: 'card', chatId: 'room' };
    emitted = [];
    host = {
        session: () => session,
        selection: () => ({ ...selection }),
        assertActive: () => undefined,
        emit: async (event, args) => { emitted.push([event, args]); },
        diagnostic: () => undefined,
        applyMacroLike: text => text,
    };
    api = createNativeChatApi(host);
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function rows() {
    return fs.readFileSync(resolveChatPath(session, 'card', 'room'), 'utf8').trim().split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
}

describe('native Tavern Helper chat adapter', () => {
    function toolContext() {
        const manager = new NativeHelperFunctionTools();
        let dispose;
        const owner = { assertActive: () => host.assertActive(), own: cleanup => { dispose = cleanup; } };
        return { manager: manager.bind(owner, host).ToolManager, dispose: () => dispose() };
    }
    const invocation = () => ({ id: 'call-1', name: 'lookup', displayName: '<img src=x onerror=alert(1)>', parameters: '{"key":"{{incvar::never}}"}', result: '{"value":7}', error: false, opaque: { keep: true } });

    test.each(['character', 'headered group', 'headerless group'])('saves standalone tool calls in %s without fabricated rendered events or execution', async target => {
        let file = resolveChatPath(session, 'card', 'room');
        const before = rows();
        if (target !== 'character') {
            saveGroup(session, { groupId: 'club', group: { name: 'Club', members: [], chats: ['shared'], chat_id: 'shared' } });
            selection = { groupId: 'club', chatId: 'shared' };
            file = path.join(session.directories.groupChats, 'shared.jsonl');
            writeChat(file, target === 'headerless group' ? before.slice(1) : before);
        }
        writeSettings(session.directories, { ...readSettings(session.directories), oai_settings: { chat_completion_source: 'custom', custom_model: 'saved-model' } });
        const calls = [invocation()];
        host.emit = async (event, [records]) => {
            emitted.push(event);
            expect(fs.readFileSync(file, 'utf8')).not.toContain('tool_invocations');
            expect(records).not.toBe(calls);
            records[0].result = 'Hook result'; records[0].opaque.keep = 'hook';
        };
        await expect(toolContext().manager.saveFunctionToolInvocations(calls)).resolves.toBeUndefined();
        const saved = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(saved.slice(0, -1)).toEqual(target === 'headerless group' ? before.slice(1) : before);
        expect(saved.at(-1)).toMatchObject({ name: 'SillyTavern System', force_avatar: 'img/five.png', is_user: false, is_system: true,
            extra: { isSmallSys: true, api: 'custom', model: 'saved-model', tool_invocations: [{ ...calls[0], result: 'Hook result', opaque: { keep: 'hook' } }] } });
        expect(saved.at(-1).mes).toContain('&lt;img src=x onerror=alert(1)&gt;');
        expect(saved.at(-1).mes).toContain('"value": 7');
        expect(saved.at(-1).mes).not.toContain('Hook result');
        expect(calls[0]).toEqual(invocation());
        expect(emitted).toEqual(['tool_calls_performed']);
        expect(saved[0].chat_metadata?.variables).toBeUndefined();
    });

    test.each(['owner', 'selection', 'Persona', 'transcript', 'generation', 'hook error', 'invalid hook data'])('standalone tool persistence rejects %s changes without overwriting newer rows', async change => {
        const context = toolContext(), file = resolveChatPath(session, 'card', 'room');
        let entered, release, record;
        const started = new Promise(resolve => { entered = resolve; });
        const gate = new Promise(resolve => { release = resolve; });
        host.emit = async (_event, [records]) => { entered(); await gate; if (change === 'hook error') throw Error('hook failed'); if (change === 'invalid hook data') records[0].result = {}; };
        const pending = context.manager.saveFunctionToolInvocations([invocation()]);
        await started;
        if (change === 'owner') context.dispose();
        if (change === 'selection') selection.chatId = 'newer';
        if (change === 'transcript') fs.appendFileSync(file, '\n' + JSON.stringify({ name: 'New', mes: 'Newer row' }));
        if (change === 'Persona') writeSettings(session.directories, { ...readSettings(session.directories), username: 'Changed Persona' });
        if (change === 'generation') ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'tool-save-fence', characterId: 'card', chatId: 'room', type: 'normal' }));
        const expected = fs.readFileSync(file);
        release();
        try { await expect(pending).rejects.toThrow(); expect(fs.readFileSync(file)).toEqual(expected); }
        finally { if (record) fail(record, 'test_cleanup', 'Test finished before dispatch.'); }
    });

    test.each([['invalid name', [{ name: '', parameters: '{}', result: '' }]], ['invalid result', [{ name: 'lookup', parameters: '{}', result: {} }]],
        ['too many calls', Array.from({ length: 129 }, invocation)], ['oversized', [{ name: 'lookup', parameters: '{}', result: 'x'.repeat(8 * 1024 * 1024) }]]])('rejects %s without hooks or transcript writes', async (_label, input) => {
        const before = rows();
        await expect(toolContext().manager.saveFunctionToolInvocations(input)).rejects.toThrow();
        expect(rows()).toEqual(before); expect(emitted).toEqual([]);
    });

    test('empty input stays a no-op after disposal, while nonempty input needs an authenticated chat', async () => {
        const context = toolContext(); context.dispose();
        await expect(context.manager.saveFunctionToolInvocations([])).resolves.toBeUndefined();
        await expect(context.manager.saveFunctionToolInvocations(null)).resolves.toBeUndefined();
        await expect(context.manager.saveFunctionToolInvocations([invocation()])).rejects.toThrow();
        const unbound = new NativeHelperFunctionTools().bind({ assertActive() {}, own() {} }).ToolManager;
        await expect(unbound.saveFunctionToolInvocations([invocation()])).rejects.toThrow('authenticated chat');
        expect(emitted).toEqual([]);
    });

    test.each([false, true])('VM tool errors retain their identity through direct calls and failed invocation persistence (reset=%s)', async reset => {
        const tools = new NativeHelperFunctionTools();
        if (reset) tools.clear();
        const manager = tools.bind({ assertActive: () => host.assertActive(), own() {} }, host).ToolManager;
        const realm = runInNewContext(`({
            visible: new TypeError('VM lookup failed'), hidden: new Error('Hidden VM failure'),
            action() { throw this.visible; }
        })`);
        const register = (name, action, stealth = false) => manager.registerFunctionTool({ name, description: name, parameters: { type: 'object' }, action, formatMessage: () => '', stealth });
        register('broken', realm.action.bind(realm));
        register('hidden', () => { throw realm.hidden; }, true);
        register('not_error', () => { throw { name: 'TypeError', message: 'Not a genuine Error' }; });
        const before = rows();
        await expect(manager.invokeFunctionTool('broken', '{}')).resolves.toBe(realm.visible);
        expect(realm.visible.cause).toBe('broken');
        expect(realm.visible.message).toBe('VM lookup failed');
        const unknown = await manager.invokeFunctionTool('not_error', '{}');
        expect(unknown).toBeInstanceOf(Error);
        expect(unknown.message).toBe('Unknown error occurred while invoking the tool.');
        expect(unknown.cause).toBe('not_error');
        const result = await manager.invokeFunctionTools([[{ id: 'failed', signature: 'signed', function: { name: 'broken', arguments: '{}' } },
            { id: 'stealth', function: { name: 'hidden', arguments: '{}' } }]], { reasoningText: 'Plan' });
        expect(result.errors[0]).toBe(realm.visible);
        expect(result.errors[1]).toBe(realm.hidden);
        expect(realm.hidden.cause).toBe('hidden');
        expect(result.stealthCalls).toEqual(['hidden']);
        expect(result.invocations).toEqual([{ id: 'failed', displayName: 'broken', name: 'broken', parameters: '{}', result: 'TypeError: VM lookup failed', error: true, signature: 'signed', reasoning: 'Plan' }]);
        expect(rows()).toEqual(before);
        expect(emitted).toEqual([]);
        await expect(manager.saveFunctionToolInvocations(result.invocations)).resolves.toBeUndefined();
        expect(rows().at(-1)).toMatchObject({ is_system: true, extra: { tool_invocations: result.invocations } });
        expect(rows().at(-1).mes).toContain('TypeError: VM lookup failed');
        expect(JSON.stringify(rows().at(-1))).not.toContain('Hidden VM failure');
        expect(JSON.stringify(rows().at(-1))).not.toContain('"stack"');
        expect(emitted).toEqual([['tool_calls_performed', [result.invocations]]]);
    });

    test('message file removal commits one raw attachment row and deletes only its account file', () => {
        const chatFile = resolveChatPath(session, 'card', 'room');
        const message = { ...rows()[1], mes: 'body stays', swipes: ['body stays', 'alternate'], swipe_id: 1,
            extra: { opaque: { keep: true }, files: [
                { name: 'first.txt', url: '/user/files/first.txt', opaque: 'first' },
                { name: 'second.txt', url: '/user/files/second.txt', opaque: 'second' },
            ] } };
        const sibling = { ...rows()[2], vendorSibling: { bytes: 'untouched' } };
        const prefix = '\ufeff' + JSON.stringify(rows()[0]).replace(':', ' : ') + '\r\n \t\r\n';
        const middle = JSON.stringify(message).replace(':', ' : ') + '\r\n \t\r\n';
        const suffix = JSON.stringify(sibling) + '\r\n';
        fs.writeFileSync(chatFile, prefix + middle + suffix);
        fs.writeFileSync(path.join(session.directories.files, 'first.txt'), 'first bytes');
        fs.writeFileSync(path.join(session.directories.files, 'second.txt'), 'second bytes');

        const result = publishNativeBrowserMessageFileRemoval(host, 0, 1, () => {});
        const expected = structuredClone(message);
        expected.extra.files.splice(1, 1);
        expect(result).toEqual({ messageId: 0, message: expected, result: { remaining: 1, deleted: true, url: '/user/files/second.txt' } });
        expect(fs.readFileSync(chatFile, 'utf8')).toBe(prefix + JSON.stringify(expected) + '\r\n \t\r\n' + suffix);
        expect(fs.readFileSync(path.join(session.directories.files, 'first.txt'), 'utf8')).toBe('first bytes');
        expect(fs.existsSync(path.join(session.directories.files, 'second.txt'))).toBe(false);
        expect(rows()[1]).toMatchObject({ mes: 'body stays', swipes: ['body stays', 'alternate'], swipe_id: 1, extra: { opaque: { keep: true } } });
    });

    test('message file removal migrates and deletes the source legacy extra.file entry', () => {
        const chatFile = resolveChatPath(session, 'card', 'room');
        const message = { ...rows()[1], extra: { opaque: 'retained', file: { name: 'legacy.txt', url: '/user/files/legacy.txt' } } };
        const current = rows(); current[1] = message; writeChat(chatFile, current);
        fs.writeFileSync(path.join(session.directories.files, 'legacy.txt'), 'legacy bytes');

        expect(publishNativeBrowserMessageFileRemoval(host, 0, 0, () => {}).result).toEqual({ remaining: 0, deleted: true, url: '/user/files/legacy.txt' });
        expect(rows()[1]).toMatchObject({ mes: message.mes, swipes: message.swipes, swipe_id: message.swipe_id, extra: { opaque: 'retained', files: [] } });
        expect(rows()[1].extra).not.toHaveProperty('file');
        expect(fs.existsSync(path.join(session.directories.files, 'legacy.txt'))).toBe(false);
    });
    test('retains the committed metadata change when the post-publication checkpoint fails', () => {
        const chatFile = resolveChatPath(session, 'card', 'room');
        const message = { ...rows()[1], extra: { files: [{ name: 'asset.txt', url: '/user/files/asset.txt' }] } };
        const current = rows(); current[1] = message; writeChat(chatFile, current);
        const file = path.join(session.directories.files, 'asset.txt');
        fs.writeFileSync(file, 'asset bytes');
        const checkpoints = [];
        expect(() => publishNativeBrowserMessageFileRemoval(host, 0, 0, () => {}, intent => {
            checkpoints.push(structuredClone(intent));
            if (intent.metadataPublished === true) throw new Error('injected durable checkpoint failure');
        })).toThrow('injected durable checkpoint failure');
        expect(checkpoints).toEqual([
            { kind: 'messages.file.delete', url: '/user/files/asset.txt', messageId: 0, fileIndex: 0, remaining: 0, metadataPublished: null, deletionConfirmed: false },
            { kind: 'messages.file.delete', url: '/user/files/asset.txt', messageId: 0, fileIndex: 0, remaining: 0, metadataPublished: true, deletionConfirmed: null },
        ]);
        expect(rows()[1].extra.files).toEqual([]);
        expect(fs.readFileSync(file, 'utf8')).toBe('asset bytes');
    });

    test.each([
        ['out-of-range index', 4, '/user/files/first.txt'],
        ['foreign URL', 0, 'https://remote.invalid/file.txt'],
    ])('message file removal rejects %s before changing chat or files', (_label, fileIndex, url) => {
        const chatFile = resolveChatPath(session, 'card', 'room');
        const current = rows(); current[1].extra = { files: [{ name: 'first.txt', url }] }; writeChat(chatFile, current);
        fs.writeFileSync(path.join(session.directories.files, 'first.txt'), 'first bytes');
        const before = fs.readFileSync(chatFile);
        expect(() => publishNativeBrowserMessageFileRemoval(host, 0, fileIndex, () => {})).toThrow();
        expect(fs.readFileSync(chatFile)).toEqual(before);
        expect(fs.readFileSync(path.join(session.directories.files, 'first.txt'), 'utf8')).toBe('first bytes');
    });

    test.each([['selected index', 1, 1, 0], ['nonselected index', 0, 2, 2]])('unlinks one media item with source %s semantics and preserves raw siblings', (_label, removedIndex, selectedIndex, expectedIndex) => {
        const chatFile = resolveChatPath(session, 'card', 'room');
        const message = { ...rows()[1], mes: 'kept body', swipes: ['kept body', 'alternate'], swipe_id: 1,
            extra: { opaque: { keep: true }, media: [{ type: 'image', url: 'first' }, { type: 'video', url: 'second' }, { type: 'image', url: 'third' }], media_index: selectedIndex } };
        const sibling = { ...rows()[2], vendorSibling: { bytes: 'unchanged' } };
        const prefix = '\ufeff' + JSON.stringify(rows()[0]).replace(':', ' : ') + '\r\n \t\r\n';
        const suffix = JSON.stringify(sibling) + '\r\n';
        fs.writeFileSync(chatFile, prefix + JSON.stringify(message).replace(':', ' : ') + '\r\n \t\r\n' + suffix);

        const expected = structuredClone(message);
        expected.extra.media.splice(removedIndex, 1);
        if (selectedIndex === removedIndex) expected.extra.media_index = expectedIndex;
        const result = publishNativeBrowserMessageMediaUnlink(host, 0, removedIndex, false);
        expect(result).toEqual({ messageId: 0, message: expected, result: { remaining: 2 } });
        expect(fs.readFileSync(chatFile, 'utf8')).toBe(prefix + JSON.stringify(expected) + '\r\n \t\r\n' + suffix);
        expect(emitted).toEqual([]);
    });

    test('uses the source clamp result -1 when unlinking the sole selected media item', () => {
        const message = { ...rows()[1], extra: { media: [{ type: 'image', url: '/user/files/kept.txt' }], media_index: 0, opaque: 'retained' } };
        const current = rows(); current[1] = message; writeChat(resolveChatPath(session, 'card', 'room'), current);
        const result = publishNativeBrowserMessageMediaUnlink(host, 0, 0, false);
        expect(result.result).toEqual({ remaining: 0 });
        expect(result.message.extra).toEqual({ media: [], media_index: -1, opaque: 'retained' });
        expect(rows()[1].extra).toEqual(result.message.extra);
    });

    test('delete-all removes source display fields but retains media_index, opaque fields, swipes and JSONL bytes', () => {
        const chatFile = resolveChatPath(session, 'card', 'room');
        const message = { ...rows()[1], mes: 'swipe body', swipes: ['swipe body', 'other'], swipe_id: 1,
            extra: { media: [{ type: 'image', url: 'one' }, { type: 'video', url: 'two' }], media_index: 0, inline_image: false, title: 'title', append_title: true, media_display: 'gallery', opaque: { vendor: 'preserve' } } };
        const sibling = { ...rows()[2], opaqueSibling: 'same bytes' };
        const prefix = '\ufeff' + JSON.stringify(rows()[0]).replace(':', ' : ') + '\r\n\t \r\n';
        const suffix = JSON.stringify(sibling) + '\r\n';
        fs.writeFileSync(chatFile, prefix + JSON.stringify(message).replace(':', ' : ') + '\r\n\t \r\n' + suffix);
        const expected = structuredClone(message);
        delete expected.extra.media;
        delete expected.extra.inline_image;
        delete expected.extra.title;
        delete expected.extra.append_title;
        expected.extra.media_index = 0;

        expect(publishNativeBrowserMessageMediaUnlink(host, 0, 0, true)).toEqual({ messageId: 0, message: expected, result: { remaining: 0 } });
        expect(fs.readFileSync(chatFile, 'utf8')).toBe(prefix + JSON.stringify(expected) + '\r\n\t \r\n' + suffix);
        expect(rows()[1]).toMatchObject({ mes: 'swipe body', swipes: ['swipe body', 'other'], swipe_id: 1, extra: { media_index: 0, media_display: 'gallery', opaque: { vendor: 'preserve' } } });
    });

    test('converts legacy media before applying the source-selected index without touching files', () => {
        const message = { ...rows()[1], swipes: ['legacy body', 'alternate'], swipe_id: 1,
            extra: { image_swipes: ['/user/files/legacy-a.png', 'https://foreign.invalid/legacy-b.png'], image: 'https://foreign.invalid/legacy-b.png', video: 'outside-account.mp4', file: { name: 'legacy.txt', url: '/user/files/legacy.txt' }, opaque: { keep: true } } };
        const current = rows(); current[1] = message; writeChat(resolveChatPath(session, 'card', 'room'), current);
        const file = path.join(session.directories.files, 'legacy.txt');
        fs.writeFileSync(file, 'physical payload is untouched');

        const result = publishNativeBrowserMessageMediaUnlink(host, 0, 1, false);
        expect(result.message.extra).toEqual({ files: [{ name: 'legacy.txt', url: '/user/files/legacy.txt' }], media: [
            { type: 'image', url: '/user/files/legacy-a.png' }, { type: 'video', url: 'outside-account.mp4' },
        ], media_display: 'gallery', media_index: 0, opaque: { keep: true } });
        expect(result.result).toEqual({ remaining: 2 });
        expect(fs.readFileSync(file, 'utf8')).toBe('physical payload is untouched');
        expect(emitted).toEqual([]);
    });

    test('pure projection does not mutate the message, extra object or media array', () => {
        const message = { mes: 'body', extra: { media: [{ url: 'one' }, { url: 'two' }], media_index: 1, opaque: { keep: true } } };
        const extra = message.extra, media = extra.media;
        const projected = projectNativeBrowserMessageMediaUnlink(message, 1, false);
        expect(message.extra).toBe(extra);
        expect(extra.media).toBe(media);
        expect(projected.message).not.toBe(message);
        expect(projected.message.extra).not.toBe(extra);
        expect(projected.message.extra.media).not.toBe(media);
        expect(projected.message.extra.media_index).toBe(0);
    });

    test.each([[-1, false], [0, 'false'], [Number.MAX_SAFE_INTEGER + 1, false]])('rejects invalid media unlink index %s or all=%s before publication', (mediaIndex, all) => {
        const message = { ...rows()[1], extra: { media: [{ url: 'url' }], media_index: 0 } };
        const current = rows(); current[1] = message; writeChat(resolveChatPath(session, 'card', 'room'), current);
        const before = fs.readFileSync(resolveChatPath(session, 'card', 'room'));
        expect(() => publishNativeBrowserMessageMediaUnlink(host, 0, mediaIndex, all)).toThrow();
        expect(fs.readFileSync(resolveChatPath(session, 'card', 'room'))).toEqual(before);
    });

    test('preserves a headerless shared-group transcript and fences generation and retarget changes', () => {
        for (const groupId of ['club', 'other-club']) saveGroup(session, { groupId, group: { name: groupId, members: ['card.png'], chat_id: 'shared', chats: ['shared'] } });
        selection = { groupId: 'club', chatId: 'shared' };
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const message = { ...rows()[1], extra: { media: [{ url: 'one' }, { url: 'two' }], media_index: 1, opaque: 'kept' } };
        const sibling = { ...rows()[2], opaqueSibling: true };
        const beforeText = '\ufeff' + JSON.stringify(message).replace(':', ' : ') + '\r\n \t\r\n' + JSON.stringify(sibling) + '\r\n';
        fs.writeFileSync(file, beforeText);
        const before = fs.readFileSync(file);
        const { record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'media-unlink-active-group', targetKind: 'group', characterId: 'club', chatId: 'shared', type: 'normal' });
        try {
            expect(() => publishNativeBrowserMessageMediaUnlink(host, 0, 1, false)).toThrow(/active|generation|running|progress/i);
            expect(fs.readFileSync(file)).toEqual(before);
        } finally { fail(record, 'validation', 'Media unlink generation fence fixture finished.'); }

        const retargeted = { ...host, publishNativeEffect(publish) { selection.groupId = 'other-club'; publish(); } };
        expect(() => publishNativeBrowserMessageMediaUnlink(retargeted, 0, 1, false)).toThrow(/selection changed/i);
        expect(fs.readFileSync(file)).toEqual(before);
        selection.groupId = 'club';
        const expected = structuredClone(message);
        expected.extra.media.splice(1, 1);
        expected.extra.media_index = 0;
        publishNativeBrowserMessageMediaUnlink(host, 0, 1, false);
        expect(fs.readFileSync(file, 'utf8')).toBe('\ufeff' + JSON.stringify(expected) + '\r\n \t\r\n' + JSON.stringify(sibling) + '\r\n');
        expect(JSON.parse(fs.readFileSync(file, 'utf8').split('\r\n')[0].replace(/^\ufeff/, ''))).not.toHaveProperty('chat_metadata');
    });
    test('never unlinks an existing media payload or accesses a foreign URL', () => {
        const message = { ...rows()[1], extra: { media: [{ type: 'image', url: '/user/files/actual.png' }, { type: 'image', url: 'https://foreign.invalid/actual.png' }], media_index: 0 } };
        const current = rows(); current[1] = message; writeChat(resolveChatPath(session, 'card', 'room'), current);
        const payload = path.join(session.directories.files, 'actual.png');
        fs.writeFileSync(payload, 'payload must stay');

        const result = publishNativeBrowserMessageMediaUnlink(host, 0, 0, false);
        expect(result.message.extra.media).toEqual([{ type: 'image', url: 'https://foreign.invalid/actual.png' }]);
        expect(fs.readFileSync(payload, 'utf8')).toBe('payload must stay');
        expect(emitted).toEqual([]);
    });

    test('reports an unconfirmed committed unlink when a chat generation starts after publication', () => {
        const message = { ...rows()[1], extra: { media: [{ url: 'one' }, { url: 'two' }], media_index: 0 } };
        const current = rows(); current[1] = message; writeChat(resolveChatPath(session, 'card', 'room'), current);
        let record;
        const generationStartingAfterWrite = {
            ...host,
            publishNativeEffect(publish) {
                publish();
                record = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'media-unlink-post-write-generation', targetKind: 'character', characterId: 'card', chatId: 'room', type: 'normal' }).record;
            },
        };
        try {
            expect(() => publishNativeBrowserMessageMediaUnlink(generationStartingAfterWrite, 0, 0, false)).toThrow(/active|generation|running|progress/i);
            expect(rows()[1].extra).toEqual({ media: [{ url: 'two' }], media_index: 0 });
            expect(emitted).toEqual([]);
        } finally {
            if (record) fail(record, 'validation', 'Media unlink post-write generation fixture finished.');
        }
    });

    test('reports a post-publication intent checkpoint failure after retaining the metadata row', () => {
        const message = { ...rows()[1], extra: { media: [{ url: 'one' }, { url: 'two' }], media_index: 0, opaque: 'kept' } };
        const current = rows(); current[1] = message; writeChat(resolveChatPath(session, 'card', 'room'), current);
        const checkpoints = [];
        expect(() => publishNativeBrowserMessageMediaUnlink(host, 0, 0, false, intent => {
            checkpoints.push(structuredClone(intent));
            if (intent.metadataPublished === true) throw new Error('injected durable checkpoint failure');
        })).toThrow('injected durable checkpoint failure');
        expect(checkpoints).toEqual([
            { kind: 'messages.media.unlink', messageId: 0, mediaIndex: 0, all: false, remaining: 1, metadataPublished: null },
            { kind: 'messages.media.unlink', messageId: 0, mediaIndex: 0, all: false, remaining: 1, metadataPublished: true },
        ]);
        expect(rows()[1].extra).toEqual({ media: [{ url: 'two' }], media_index: 0, opaque: 'kept' });
        expect(emitted).toEqual([]);
    });
    test('projects roles, hidden state, and swipe alternatives without counting metadata', async () => {
        const messages = await api.getChatMessages('0-1', { include_swipes: true });
        expect(messages).toHaveLength(2);
        expect(messages[0]).toMatchObject({ message_id: 0, role: 'user', swipe_id: 1, swipes: ['hello', 'alt'] });
        expect(messages[0].swipes_data).toEqual([{ first: true }, { second: true }]);
        expect(messages[1]).toMatchObject({ message_id: 1, role: 'system', is_hidden: true });
        expect(await api.getChatMessages('0-1', { role: 'user' })).toHaveLength(1);
        expect(await api.getChatMessages('0-1', { hide_state: 'unhidden' })).toHaveLength(1);
        expect(await api.getLastMessageId()).toBe(1);
    });

    test('reads numeric-keyed swipe variables without writing and preserves sibling data on update', async () => {
        const file = resolveChatPath(session, 'card', 'room');
        const initial = rows();
        initial[1].variables = { 0: { first: true }, 1: { second: true } };
        writeChat(file, initial);
        const before = fs.readFileSync(file);
        expect(api.getChatMessages(0)[0]).toMatchObject({ data: { second: true }, swipes_data: [{ first: true }, { second: true }] });
        expect(api.getChatMessages(0, { include_swipes: true })[0].swipes_data).toEqual([{ first: true }, { second: true }]);
        expect(fs.readFileSync(file)).toEqual(before);
        await api.setChatMessages([{ message_id: 0, data: { changed: true } }]);
        expect(rows()[1]).toEqual({ ...initial[1], variables: [{ first: true }, { changed: true }] });
    });

    test('batch extra edits preserve numeric-keyed legacy swipe info siblings', async () => {
        const initial = rows();
        initial[1].swipe_info = { 0: { first: true }, 1: { second: true } };
        writeChat(resolveChatPath(session, 'card', 'room'), initial);

        await api.setChatMessages([{ message_id: 0, message: 'edited', extra: { updated: true } }]);

        expect(rows()[1]).toMatchObject({
            mes: 'edited',
            swipes: ['hello', 'edited'],
            extra: { updated: true },
            swipe_info: { 0: { first: true }, 1: { updated: true } },
        });
    });

    test('projects numeric-keyed swipe_info without mutation and resolves Helper last IDs through its macro', () => {
        const file = resolveChatPath(session, 'card', 'room'), initial = rows();
        initial[1].swipe_info = { 1: { extra: { source: 'saved' } }, 2: { ignored: true } };
        writeChat(file, initial);
        const before = fs.readFileSync(file);
        expect(api.getChatMessages(0)[0].extra).toEqual({ extra: { source: 'saved' } });
        const swiped = api.getChatMessages(0, { include_swipes: true })[0];
        expect(swiped.swipes_info).toEqual([{}, { extra: { source: 'saved' } }]);
        swiped.swipes_info[1].extra.source = 'changed';
        expect(api.getChatMessages(0)[0].extra.extra.source).toBe('saved');
        expect(fs.readFileSync(file)).toEqual(before);

        const expansions = [];
        const macroApi = createNativeChatApi(host, text => { expansions.push(text); return '07'; });
        expect(macroApi.getLastMessageId({ filter: () => false })).toBe(7);
        expect(expansions).toEqual(['{{lastMessageId}}']);
    });


    test('updates only selected extra while preserving the swipe_info array representation', async () => {
        const initial = rows();
        initial[1].swipes = ['first', 'selected'];
        initial[1].swipe_id = 1;
        initial[1].swipe_info = [{ sibling: 'first' }, { before: true }];
        initial[1].extra = { before: true };
        writeChat(resolveChatPath(session, 'card', 'room'), initial);

        await api.setChatMessages([{ message_id: 0, message: 'selected', extra: { after: true } }]);

        expect(rows()[1].swipe_info).toEqual([{ sibling: 'first' }, { after: true }]);
        expect(api.getChatMessages(0, { include_swipes: true })[0].swipes_info).toEqual([{ sibling: 'first' }, { after: true }]);
    });

    test('extra alone leaves a message unchanged and does not override swipe selection', async () => {
        const initial = rows();
        await api.setChatMessages([{ message_id: 0, extra: { ignored: true } }]);
        expect(rows()).toEqual(initial);
        await api.setChatMessages([{ message_id: 0, swipe_id: 0, extra: { ignored: true } }]);
        expect(rows()[1]).toEqual({ ...initial[1], swipe_id: 0, mes: 'hello', extra: { first: true } });
        await api.setChatMessages([{ message_id: 0, message: 'Edited', extra: { applied: true } }]);
        expect(rows()[1]).toMatchObject({ mes: 'Edited', extra: { applied: true }, swipe_info: [{ applied: true }, { current: true }] });
    });

    test('uses source field presence when undefined message data fields accompany swipe fields', async () => {
        const initial = rows();
        await api.setChatMessages([{ message_id: 0, message: undefined, swipe_id: 0, swipes: ['source first', 'source second'] }]);
        expect(rows()).toEqual(initial);
        await api.setChatMessages([{ message_id: 0, data: undefined, swipe_id: 0, swipes: ['source first', 'source second'] }]);
        expect(rows()).toEqual(initial);
    });
    test('initializes every source swipe metadata slot when current fields create missing arrays', async () => {
        const initial = rows();
        initial[1].swipes = ['first', 'second', 'third'];
        delete initial[1].variables;
        delete initial[1].swipe_info;
        initial[1].swipe_id = 0;
        writeChat(resolveChatPath(session, 'card', 'room'), initial);
        await api.setChatMessages([{ message_id: 0, data: { selected: true }, extra: { selected: true } }]);
        expect(rows()[1]).toMatchObject({
            variables: [{ selected: true }, {}, {}],
            swipe_info: [{ selected: true }, {}, {}],
            extra: { selected: true },
        });
    });
    test('uses a numeric-string source swipe id for current-message updates', async () => {
        const initial = rows();
        initial[1].swipe_id = '1';
        writeChat(resolveChatPath(session, 'card', 'room'), initial);
        await api.setChatMessages([{ message_id: 0, message: 'edited selected swipe' }]);
        expect(rows()[1]).toMatchObject({ mes: 'edited selected swipe', swipe_id: '1', swipes: ['hello', 'edited selected swipe'] });
    });
    test.each(['01', -1, false, '3000000'])('rejects invalid or oversized current swipe %j before a batch variable edit', async swipe_id => {
        const initial = rows();
        initial[1].swipe_id = swipe_id;
        writeChat(resolveChatPath(session, 'card', 'room'), initial);
        await expect(api.setChatMessages([{ message_id: 0, data: { wrong: true } }])).rejects.toThrow(/swipe index|8 MiB/);
        expect(rows()).toEqual(initial);
    });

    test.each(['character', 'group'])('retains source missing flags and nullish swipe values in %s observations', targetKind => {
        const messages = [
            { mes: 'missing flags' },
            { name: null, is_system: null, mes: null, swipes: [null, '', false, 0, { opaque: 'text' }], variables: [null, false, 0, '', { raw: ['value'] }], swipe_info: [null, false, 0, '', { extra: 'entry' }], swipe_id: '4' },
            { name: 'Legacy user', is_system: false, is_user: 'legacy', mes: 'visible' },
            { name: 'Narrator', is_system: true, is_user: 'legacy', mes: 'narrator', extra: { type: 'narrator' } },
            { name: 'Empty', is_system: false, mes: 'outside swipe', swipes: [], swipe_id: 3 },
            { name: 'Fallback', is_system: false, mes: false, swipes: null, variables: null, swipe_info: null, extra: ['legacy'] },
        ];
        let file = resolveChatPath(session, 'card', 'room');
        if (targetKind === 'group') {
            saveGroup(session, { groupId: 'club', group: { name: 'Club', members: ['card.png'], chat_id: 'shared', chats: ['shared'] } });
            selection = { groupId: 'club', chatId: 'shared' };
            file = path.join(session.directories.groupChats, 'shared.jsonl');
        }
        writeChat(file, [{ chat_metadata: {} }, ...messages]);
        const before = fs.readFileSync(file);
        const projected = api.getChatMessages('0-5');
        expect(projected[0]).toEqual({ message_id: 0, name: undefined, role: 'assistant', is_hidden: undefined, message: 'missing flags', data: {}, extra: {}, swipe_id: 0, swipes: ['missing flags'], swipes_data: [{}] });
        expect(projected[1]).toEqual({ message_id: 1, name: null, role: 'assistant', is_hidden: null, message: '', data: { raw: ['value'] }, extra: { extra: 'entry' }, swipe_id: '4', swipes: ['', '', false, 0, { opaque: 'text' }], swipes_data: [{}, false, 0, '', { raw: ['value'] }] });
        expect(projected[2].role).toBe('user');
        expect(projected[3].role).toBe('unknown');
        expect(projected[4]).toMatchObject({ message: 'outside swipe', data: undefined, extra: undefined, swipe_id: 3, swipes: [], swipes_data: [] });
        expect(projected[5]).toMatchObject({ message: false, swipes: [false], data: {}, extra: ['legacy'] });
        expect(api.getChatMessages('0-5', { hide_state: 'hidden' }).map(row => row.message_id)).toEqual([3]);
        expect(api.getChatMessages('0-5', { hide_state: 'unhidden' }).map(row => row.message_id)).toEqual([2, 4, 5]);
        expect(api.getChatMessages('0-5', { hide_state: null }).map(row => row.message_id)).toEqual([2, 4, 5]);
        expect(api.getChatMessages('0-5', { role: null })).toEqual([]);
        const swiped = api.getChatMessages(1, { include_swipes: 'truthy' })[0];
        expect(swiped).toEqual({ message_id: 1, name: null, role: 'assistant', is_hidden: null, swipe_id: '4', swipes: ['', '', false, 0, { opaque: 'text' }], swipes_data: [{}, false, 0, '', { raw: ['value'] }], swipes_info: [{}, false, 0, '', { extra: 'entry' }] });
        projected[1].data.raw.push('detached');
        expect(projected[1].swipes_data[4]).toEqual({ raw: ['value'] });
        swiped.swipes[4].opaque = 'changed';
        expect(api.getChatMessages(1)[0].swipes[4]).toEqual({ opaque: 'text' });
        for (const range of [null, undefined]) expect(() => api.getChatMessages(range)).toThrow(TypeError);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test.each([false, true])('observes attached group messages without a selected speaker or writes; header=%s', headerPresent => {
        saveGroup(session, { groupId: 'club', group: { name: 'Club', members: ['card.png'], chat_id: 'shared', chats: ['shared'] } });
        selection = { groupId: 'club', chatId: 'shared' };
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const original = rows();
        writeChat(file, headerPresent ? original : original.slice(1));
        const before = fs.readFileSync(file);
        expect(api.getChatMessages('0-1', { include_swipes: true })).toMatchObject([
            { message_id: 0, role: 'user', swipe_id: 1, swipes: ['hello', 'alt'], swipes_data: [{ first: true }, { second: true }] },
            { message_id: 1, role: 'system', is_hidden: true, swipes: ['hidden response'] },
        ]);
        expect(api.getChatMessages(-1, { hide_state: 'hidden' })).toMatchObject([{ message_id: 1, message: 'hidden response' }]);
        expect(api.getChatMessages('0-1', { role: 'user' })).toMatchObject([{ message_id: 0, message: 'alt' }]);
        expect(api.getLastMessageId()).toBe(1);
        expect(api.getLastMessageId({ filter: message => message.is_user })).toBe(1);
        expect(getNativeSlashMessages(host, '0-1', true, true, undefined)).toBe('Reader: alt\n\nBot: hidden response');
        expect(getNativeSlashMessages(host, '0-1', false, false, undefined)).toBe('alt');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test.each(['character', 'group'])('allows read-only message observations during an active %s generation', targetKind => {
        let file = resolveChatPath(session, 'card', 'room');
        if (targetKind === 'group') {
            saveGroup(session, { groupId: 'club', group: { name: 'Club', members: ['card.png'], chat_id: 'shared', chats: ['shared'] } });
            selection = { groupId: 'club', chatId: 'shared' };
            file = path.join(session.directories.groupChats, 'shared.jsonl');
            writeChat(file, rows());
        }
        const { record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: `active-observation-${targetKind}`, targetKind, characterId: selection.groupId ?? selection.characterId, chatId: selection.chatId, type: 'normal' });
        const before = fs.readFileSync(file);
        try {
            expect(api.getChatMessages('0-1')).toMatchObject([{ message_id: 0, message: 'alt' }, { message_id: 1, message: 'hidden response' }]);
            expect(api.getLastMessageId()).toBe(1);
            expect(getNativeSlashMessages(host, '0', false, false, undefined)).toBe('alt');
            expect(fs.readFileSync(file)).toEqual(before);
            expect(emitted).toEqual([]);
        } finally {
            fail(record, 'validation', 'Observation fixture finished without dispatch.');
        }
    });

    test('retains headerless character message zero in observation without adding a header', () => {
        const file = resolveChatPath(session, 'card', 'room');
        writeChat(file, rows().slice(1));
        const before = fs.readFileSync(file);
        expect(api.getChatMessages('0-1')).toMatchObject([{ message_id: 0, message: 'alt' }, { message_id: 1, message: 'hidden response' }]);
        expect(api.getLastMessageId()).toBe(1);
        expect(getNativeSlashMessages(host, '0', false, false, undefined)).toBe('alt');
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('rejects a group retarget during range expansion even when both groups share the chat', () => {
        for (const groupId of ['club', 'other-club']) saveGroup(session, { groupId, group: { name: groupId, members: ['card.png'], chat_id: 'shared', chats: ['shared'] } });
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        writeChat(file, rows());
        selection = { groupId: 'club', chatId: 'shared' };
        const before = fs.readFileSync(file);
        const guarded = createNativeChatApi(host, () => { selection.groupId = 'other-club'; return '0'; });
        expect(() => guarded.getChatMessages('{{lastMessageId}}')).toThrow('selection changed');
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('rechecks the complete selection after resolving the source last-message macro', () => {
        const guarded = createNativeChatApi(host, () => { selection = {}; return '7'; });
        expect(() => guarded.getLastMessageId()).toThrow('selection changed');
    });


    test.each(['unattached', 'corrupt'])('rejects unsafe group observations without changing %s state', failure => {
        saveGroup(session, { groupId: 'club', group: { name: 'Club', members: ['card.png'], chat_id: 'shared', chats: ['shared'] } });
        selection = { groupId: 'club', chatId: failure === 'unattached' ? 'orphan' : 'shared' };
        const file = path.join(session.directories.groupChats, `${selection.chatId}.jsonl`);
        fs.writeFileSync(file, failure === 'corrupt' ? '{invalid JSONL' : JSON.stringify({ name: 'Orphan', mes: 'not attached' }));
        const before = fs.readFileSync(file);
        for (const read of [() => api.getChatMessages(0), () => api.getLastMessageId(), () => getNativeSlashMessages(host, '0', false, false, undefined)]) expect(read).toThrow();
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test('createChatMessages emits source events after a full chat refresh', async () => {
        await saveCharacter(session, { characterId: 'card', card: { spec: 'chara_card_v2', data: { name: 'Bot' } } });
        const order = [];
        host.reloadCurrentChat = async ({ publish }) => {
            order.push('reload:start');
            publish();
            order.push('reload:complete');
        };
        host.emit = async (event, args) => { order.push([event, args]); };

        await api.createChatMessages([
            { role: 'assistant', message: 'created reply' },
            { role: 'user', message: 'created input' },
        ], { refresh: 'all' });

        expect(rows().slice(-2).map(row => row.mes)).toEqual(['created reply', 'created input']);
        expect(order).toEqual([
            'reload:start',
            'reload:complete',
            ['message_received', [2, 'extension']],
            ['message_sent', [3, 'extension']],
        ]);
    });
    test.each([false, true])('mutates attached group messages with source indexes and preserves opaque state (header=%s)', async headerPresent => {
        saveGroup(session, { groupId: 'club', group: { name: 'Club', members: ['missing.png'], chats: ['shared'], chat_id: 'shared' } });
        selection = { groupId: 'club', chatId: 'shared' };
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const initial = rows();
        writeChat(file, headerPresent ? initial : initial.slice(1));
        const read = () => fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        const messages = () => read().slice(headerPresent ? 1 : 0);
        await api.setChatMessages([{ message_id: 0, message: '{{user}} stays literal', data: { changed: true } }]);
        expect(messages()[0]).toMatchObject({ mes: '{{user}} stays literal', swipes: ['hello', '{{user}} stays literal'], variables: [{ first: true }, { changed: true }], opaque: { keep: true } });
        await api.setChatMessage({ message: 'single edit' }, 0, { swipe_id: 0, refresh: 'none' });
        expect(messages()[0]).toMatchObject({ mes: '{{user}} stays literal', swipe_id: 1, swipes: ['single edit', '{{user}} stays literal'] });
        await api.createChatMessages([{ role: 'assistant', message: 'No inferred speaker' }, { role: 'user', message: 'New user' }], { insert_at: 1 });
        expect(messages().map(row => row.mes)).toEqual(['{{user}} stays literal', 'No inferred speaker', 'New user', 'hidden response']);
        expect(messages()[1].name).toBe('');
        expect(messages()[2].name).toBe('Reader');
        expect(emitted).toEqual([['message_received', [1, 'extension']], ['message_sent', [2, 'extension']]]);
        await api.rotateChatMessages(0, 1, 3);
        expect(messages().map(row => row.mes)).toEqual(['No inferred speaker', 'New user', '{{user}} stays literal', 'hidden response']);
        await api.deleteChatMessages([0, -1, 0, 999]);
        expect(messages().map(row => row.mes)).toEqual(['New user', '{{user}} stays literal']);
        expect(messages()[1].opaque).toEqual({ keep: true });
        if (headerPresent) expect(read()[0]).toEqual(initial[0]);
        else expect(read()[0]).not.toHaveProperty('chat_metadata');
    });

    test.each([false, true])('publishes group single-message macro variables and its swipe in one transcript write (header=%s)', async headerPresent => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Do not select me', description: 'not the idle character' } });
        saveGroup(session, { groupId: 'club', group: { name: 'Club', members: ['card.png'], chats: ['shared'], chat_id: 'shared' } });
        selection = { groupId: 'club', chatId: 'shared' };
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const initial = rows();
        writeChat(file, headerPresent ? initial : initial.slice(1));
        await api.setChatMessage({ message: '{{setvar::edited::kept}}{{user}}/{{char}}/{{group}}' }, 0);
        const updated = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(updated[0].chat_metadata.variables.edited).toBe('kept');
        expect(updated[1]).toMatchObject({ mes: 'Reader//Do not select me', swipes: ['hello', 'Reader//Do not select me'], opaque: { keep: true } });
        expect(updated[2]).toEqual(initial[2]);
        if (headerPresent) expect(updated[0].vendor).toEqual(initial[0].vendor);
        expect(emitted).toEqual([]);
    });

    test.each(['transcript', 'group', 'selection', 'owner', 'generation'])('fences group message macro publication after %s changes', async change => {
        const group = { name: 'Club', members: ['missing.png'], chats: ['shared'], chat_id: 'shared' };
        const current = saveGroup(session, { groupId: 'club', group });
        saveGroup(session, { groupId: 'elsewhere', group });
        selection = { groupId: 'club', chatId: 'shared' };
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        writeChat(file, rows().slice(1));
        const pending = api.setChatMessage({ message: '{{setvar::must_not_publish::yes}}wrong' }, 0);
        let record;
        if (change === 'transcript') fs.appendFileSync(file, `${JSON.stringify({ name: 'Newer', mes: 'Kept newer row' })}\n`);
        else if (change === 'group') saveGroup(session, { groupId: 'club', group: { ...group, name: 'Updated Club' }, create: false, expectedRevision: current.revision });
        else if (change === 'selection') selection.groupId = 'elsewhere';
        else if (change === 'owner') host.assertActive = () => { throw Error('owner lost'); };
        else ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'shared-group-edit-fence', targetKind: 'group', characterId: 'elsewhere', chatId: 'shared', type: 'normal' }));
        const expected = fs.readFileSync(file);
        try {
            await expect(pending).rejects.toThrow();
            expect(fs.readFileSync(file)).toEqual(expected);
            expect(emitted).toEqual([]);
        } finally { if (record) fail(record, 'test_cleanup', 'Test finished before dispatch.'); }
    });

    test.each([false, true])('persists group Slash role, hidden, swipe, sender and sequential cuts without losing message zero (header=%s)', async headerPresent => {
        saveGroup(session, { groupId: 'club', group: { name: 'Club', members: ['missing.png'], chats: ['shared'], chat_id: 'shared' } });
        selection = { groupId: 'club', chatId: 'shared' };
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const initial = rows();
        writeChat(file, headerPresent ? initial : initial.slice(1));
        expect(await setNativeChatMessageHidden(host, '0', true, '')).toBe('');
        expect(await setNativeChatMessageHidden(host, '1', false, '')).toBe('');
        expect(await setNativeChatMessageRole(host, 1, 'assistant')).toBe('assistant');
        expect(await renameNativeChatMessageSender(host, 1, 'Speaker')).toBe('Speaker');
        expect(await addNativeChatSwipe(host, 'Alternative', 'on')).toBe('1');
        expect(api.getChatMessages(1, { include_swipes: true })[0]).toMatchObject({ name: 'Speaker', swipe_id: 1, swipes: ['hidden response', 'Alternative'] });
        expect(api.getChatMessages(1)[0].message).toBe('Alternative');
        expect(await deleteNativeChatSwipe(host, '2')).toBe('0');
        expect(await cutNativeSlashMessages(host, '0-1')).toBe('alt\nhidden response\n');
        const updated = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(updated).toHaveLength(1);
        expect(updated[0].chat_metadata.tainted).toBe(true);
        if (headerPresent) expect(updated[0].vendor).toEqual(initial[0].vendor);
        expect(emitted.filter(([event]) => event === 'message_deleted')).toEqual([['message_deleted', [1]], ['message_deleted', [0]]]);
    });

    test.each([false, true])('sends a group user message with idle group macro context and keeps preceding rows (header=%s)', async headerPresent => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Member', description: 'not current' } });
        saveGroup(session, { groupId: 'club', group: { name: 'Club', members: ['card.png'], chats: ['shared'], chat_id: 'shared' } });
        selection = { groupId: 'club', chatId: 'shared' };
        const file = path.join(session.directories.groupChats, 'shared.jsonl');
        const initial = rows();
        writeChat(file, headerPresent ? initial : initial.slice(1));
        const message = await sendNativeSlashMessage(host, 'user', '{{setvar::sent::yes}}{{user}}/{{char}}/{{group}}', {}, text => text);
        expect(message).toMatchObject({ name: 'Reader', mes: 'Reader//Member', is_user: true });
        const updated = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(updated[0].chat_metadata).toMatchObject({ variables: { sent: 'yes' }, tainted: true });
        expect(updated.slice(1, 3)).toEqual(initial.slice(1));
        expect(updated[3]).toEqual(message);
        expect(emitted).toEqual([['message_sent', [2]]]);
    });

    test.each(['card.png', 'echo'])('deletes every exact resolved sender and retains opaque rows: %s', async input => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Écho', description: '' } });
        const initial = rows();
        initial.push({ name: 'Écho', is_user: false, mes: 'First target', opaque: { keep: true } }, { name: 'Écho', is_user: true, is_system: true, mes: 'Second target' }, { name: 'écho', mes: 'Case-sensitive stored name' });
        writeChat(resolveChatPath(session, 'card', 'room'), initial);
        const before = rows();
        expect(await deleteNativeChatMessagesByName(host, input)).toBe('');
        expect(rows()).toEqual(before.filter((row, index) => index === 0 || row.name !== 'Écho'));
        expect(emitted).toEqual([]);
    });

    test('uses a literal unmatched name without trimming and does not rewrite a no-match transcript', async () => {
        const file = resolveChatPath(session, 'card', 'room');
        const before = fs.readFileSync(file);
        expect(await deleteNativeChatMessagesByName(host, ' Bot ')).toBeUndefined();
        expect(await deleteNativeChatMessagesByName(host, '')).toBeUndefined();
        expect(fs.readFileSync(file)).toEqual(before);
        const initial = rows();
        expect(await deleteNativeChatMessagesByName(host, 'Bot')).toBe('');
        expect(rows()).toEqual(initial.slice(0, 2));
    });

    test.each(['transcript', 'selection', 'owner', 'generation'])('fences sender deletion when %s changes during name lookup', async change => {
        const file = resolveChatPath(session, 'card', 'room');
        const pending = deleteNativeChatMessagesByName(host, 'Bot');
        let record;
        if (change === 'transcript') {
            const newer = rows();
            newer[2].opaque = { newer: true };
            writeChat(file, newer);
        } else if (change === 'selection') selection.chatId = 'another-room';
        else if (change === 'owner') host.assertActive = () => { throw Error('owner lost'); };
        else ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'sender-deletion-fence', characterId: 'card', chatId: 'room', type: 'normal' }));
        const before = fs.readFileSync(file);
        try {
            await expect(pending).rejects.toThrow();
            expect(fs.readFileSync(file)).toEqual(before);
            expect(emitted).toEqual([]);
        } finally {
            if (record) fail(record, 'validation', 'Fixture finished without provider dispatch.');
        }
    });

    test.each([false, true])('adds a manual swipe with source metadata and optional selection: %s', async select => {
        const initial = rows();
        initial[2] = { ...initial[2], is_system: false, mes: 'First reply', extra: { original: true } };
        writeChat(resolveChatPath(session, 'card', 'room'), initial);
        const text = 'Alternative {{bias "quiet"}} {{bias "careful"}}';
        expect(await addNativeChatSwipe(host, text, select ? 'true' : 'false')).toBe('1');
        const saved = rows(), info = saved[2].swipe_info[1];
        expect(saved.slice(0, 2)).toEqual(initial.slice(0, 2));
        expect(info).toEqual({ send_date: expect.any(String), gen_started: null, gen_finished: null, extra: { bias: ' quiet careful', gen_id: expect.any(Number), api: 'manual', model: 'slash command' } });
        expect(info.send_date).toBe(new Date(info.extra.gen_id).toISOString());
        expect(saved[2]).toMatchObject({ swipes: ['First reply', text], swipe_id: select ? 1 : 0, mes: select ? text : 'First reply', extra: select ? info.extra : initial[2].extra });
        expect(emitted).toEqual(select ? [['message_swiped', [1]]] : []);
    });

    test.each([['1', 1, 0], ['2', 1, 1], ['3', 1, 1], ['', 2, 1], ['not-a-number', 1, 1]])('deletes source swipe %s from current %s and selects %s', async (input, current, next) => {
        const initial = rows(), swipes = ['First', 'Middle', 'Last'];
        const info = swipes.map((_, id) => ({ send_date: `date-${id}`, gen_started: `start-${id}`, gen_finished: `end-${id}`, extra: { preserved: id } }));
        initial[2] = { ...initial[2], is_system: false, mes: swipes[current], swipes, swipe_id: current, swipe_info: info, variables: swipes.map((_, id) => ({ id })), ...info[current], opaque: { keep: true } };
        writeChat(resolveChatPath(session, 'card', 'room'), initial);
        const removed = input && !Number.isNaN(Number(input)) ? Number(input) - 1 : current;
        expect(await deleteNativeChatSwipe(host, input)).toBe(String(next));
        const saved = rows(), remaining = swipes.filter((_, id) => id !== removed);
        expect(saved[0]).toEqual({ ...initial[0], chat_metadata: { ...initial[0].chat_metadata, tainted: true } });
        expect(saved[1]).toEqual(initial[1]);
        expect(saved[2]).toEqual({ ...initial[2], ...(removed === current ? info[swipes.indexOf(remaining[next])] : {}), mes: remaining[next], swipes: remaining, swipe_id: next, swipe_info: info.filter((_, id) => id !== removed), variables: initial[2].variables.filter((_, id) => id !== removed) });
        expect(emitted).toEqual([['message_swipe_deleted', [{ messageId: 1, swipeId: removed, newSwipeId: next }]], ...(removed === current ? [['message_swiped', [1]]] : [])]);
    });

    test('manual swipe edits keep sparse legacy maps aligned before listeners read the saved branch', async () => {
        const initial = rows(), file = resolveChatPath(session, 'card', 'room');
        const last = { send_date: 'last', extra: { reasoning: 'kept' } };
        initial[2] = { mes: 'First', swipes: ['First', 'Middle', 'Last'], swipe_id: 0,
            variables: { 0: { removed: true }, 2: { value: 'last' }, vendor: 'keep' },
            swipe_info: { 0: { extra: { removed: true } }, 2: last, vendor: 'keep' } };
        writeChat(file, initial);
        const observed = [];
        host.emit = async event => { observed.push([event, rows()[2]]); };
        expect(await deleteNativeChatSwipe(host, '1')).toBe('0');
        const middle = rows()[2];
        expect(middle.variables).toEqual({ 1: { value: 'last' }, vendor: 'keep' });
        expect(middle.swipe_info).toEqual({ 1: last, vendor: 'keep' });
        expect(middle).toMatchObject({ mes: 'Middle', extra: {} });
        expect(observed).toEqual([['message_swipe_deleted', middle], ['message_swiped', middle]]);
        await swipeNativeChatMessage(host, 'right');
        expect(rows()[2]).toMatchObject({ mes: 'Last', ...last });
        expect(await addNativeChatSwipe(host, 'New', true)).toBe('2');
        const added = rows()[2];
        expect(added.variables).toEqual({ 1: { value: 'last' }, 2: {}, vendor: 'keep' });
        expect(added.swipe_info).toEqual({ 1: last, 2: expect.objectContaining({ extra: added.extra }), vendor: 'keep' });
        expect(added.extra.api).toBe('manual');
        expect(await deleteNativeChatSwipe(host, '1')).toBe('1');
        expect(rows()[2].variables).toEqual({ 0: { value: 'last' }, 1: {}, vendor: 'keep' });
        expect(rows()[2].swipe_info).toEqual({ 0: last, 1: added.swipe_info[2], vendor: 'keep' });
        expect(observed.map(([event]) => event)).toEqual(['message_swipe_deleted', 'message_swiped', 'message_swiped', 'message_swiped', 'message_swipe_deleted']);
    });

    test('appending to a short metadata array selects the new branch rather than an earlier empty slot', async () => {
        const initial = rows();
        initial[2] = { mes: 'First', swipes: ['First', 'Middle'], swipe_id: 0, swipe_info: [{ extra: { keep: true } }] };
        writeChat(resolveChatPath(session, 'card', 'room'), initial);
        expect(await addNativeChatSwipe(host, 'New', true)).toBe('2');
        const added = rows()[2];
        expect(added.swipe_info).toEqual([initial[2].swipe_info[0], null, expect.objectContaining({ extra: added.extra })]);
        expect(added.extra.api).toBe('manual');
    });

    test('does not write for rejected additions, invalid deletion indices or the final swipe', async () => {
        const file = resolveChatPath(session, 'card', 'room');
        let before = fs.readFileSync(file);
        expect(await addNativeChatSwipe(host, 'Hidden reply', false)).toBe('');
        expect(await deleteNativeChatSwipe(host, '')).toBe('undefined');
        expect(fs.readFileSync(file)).toEqual(before);
        const initial = rows(); initial[2] = { ...initial[2], is_system: false, is_user: true, swipe_id: 0, swipes: ['One', 'Two'] };
        writeChat(file, initial); before = fs.readFileSync(file);
        expect(await addNativeChatSwipe(host, 'User reply', false)).toBe('');
        expect(await addNativeChatSwipe(host, '', false)).toBe('');
        for (const input of ['0', '-1', '1.5', '3', 'Infinity']) expect(await deleteNativeChatSwipe(host, input)).toBe('undefined');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test.each([undefined, null, false, -1, 2, '01', '1.0', '9007199254740993'])('does not redirect default swipe deletion from invalid selection %j', async swipe_id => {
        const file = resolveChatPath(session, 'card', 'room'), initial = rows();
        initial[2] = { mes: 'Two', swipes: ['One', 'Two'], swipe_id };
        writeChat(file, initial);
        const before = fs.readFileSync(file);
        expect(await deleteNativeChatSwipe(host, '')).toBe('undefined');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test('navigates and deletes canonical string swipe selections without redirecting to the first slot', async () => {
        const file = resolveChatPath(session, 'card', 'room'), initial = rows();
        initial[2] = { mes: 'One', swipes: ['One', 'Two', 'Three'], swipe_id: '0', swipe_info: { 1: { extra: { id: 2 } } } };
        writeChat(file, initial);
        await swipeNativeChatMessage(host, 'right');
        const navigated = rows();
        expect(navigated[2]).toMatchObject({ swipe_id: 1, mes: 'Two', extra: { id: 2 } });
        navigated[2].swipe_id = '1';
        writeChat(file, navigated);
        expect(await deleteNativeChatSwipe(host, '')).toBe('1');
        expect(rows()[2]).toMatchObject({ swipe_id: 1, mes: 'Three', swipes: ['One', 'Three'] });
        expect(emitted).toEqual([['message_swiped', [1]], ['message_swipe_deleted', [{ messageId: 1, swipeId: 1, newSwipeId: 1 }]], ['message_swiped', [1]]]);
    });

    test('navigates saved swipes while saving ad-hoc branch data and restoring the selected metadata', async () => {
        const file = resolveChatPath(session, 'card', 'room'), initial = rows();
        const info = [
            { send_date: 'old-first', gen_started: 'old-start', gen_finished: 'old-end', extra: { stored: 0 }, opaque_info: { keep: true } },
            { send_date: 'second', gen_started: 'second-start', gen_finished: 'second-end', extra: { reasoning: 'Second reasoning', media: ['second-media'] } },
        ];
        initial[2] = { name: 'Bot', is_user: false, mes: 'Edited first', send_date: 'edited-date', gen_started: 'edited-start', gen_finished: 'edited-end', extra: { reasoning: 'Edited reasoning', keep: true }, swipe_id: 0, swipes: ['First', 'Second'], swipe_info: info, variables: [{ value: 'first' }, { value: 'second' }], opaque: { keep: true } };
        writeChat(file, initial);
        expect(await swipeNativeChatMessage(host, 'right')).toBe('');
        const saved = rows();
        expect(saved.slice(0, 2)).toEqual(initial.slice(0, 2));
        expect(saved[2]).toEqual({ ...initial[2], ...info[1], mes: 'Second', swipe_id: 1, swipes: ['Edited first', 'Second'], swipe_info: [{ ...info[0], send_date: 'edited-date', gen_started: 'edited-start', gen_finished: 'edited-end', extra: initial[2].extra }, info[1]] });
        expect(emitted).toEqual([['message_swiped', [1]]]);
        await swipeNativeChatMessage(host, 'left');
        expect(rows()[2]).toMatchObject({ mes: 'Edited first', swipe_id: 0, send_date: 'edited-date', gen_started: 'edited-start', gen_finished: 'edited-end', extra: { reasoning: 'Edited reasoning', keep: true } });
    });

    test('bounds missing swipe metadata before copying timing into every alternative', async () => {
        const file = resolveChatPath(session, 'card', 'room'), initial = rows();
        initial[2] = { mes: 'First', swipe_id: 0, send_date: 'x'.repeat(8192), swipes: Array(1024).fill('First') };
        writeChat(file, initial);
        const before = fs.readFileSync(file);
        await expect(swipeNativeChatMessage(host, 'right')).rejects.toMatchObject({ status: 413 });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test('loops pristine greeting branches without replacing their raw templates or tainting the chat', async () => {
        const file = resolveChatPath(session, 'card', 'room');
        const initial = [{ chat_metadata: { keep: true } }, { name: 'Bot', mes: 'Expanded second greeting', swipe_id: 1, swipes: ['First {{char}}', 'Second {{char}}'], swipe_info: [{ extra: { first: true } }, { extra: { old: true } }], extra: { latest: true } }];
        writeChat(file, initial);
        await swipeNativeChatMessage(host, 'right');
        expect(rows()).toEqual([initial[0], { ...initial[1], swipe_id: 0, mes: 'First {{char}}', extra: { first: true }, swipe_info: [initial[1].swipe_info[0], { extra: { latest: true } }] }]);
        await swipeNativeChatMessage(host, 'left');
        expect(rows()[1]).toMatchObject({ mes: 'Second {{char}}', swipe_id: 1, swipes: initial[1].swipes, extra: { latest: true } });
    });

    test.each([
        ['loop', false, false, 0], ['pristine_greeting', false, false, 0], ['none', false, false, 1],
        [undefined, true, false, 0], [undefined, false, true, 0],
    ])('retains source right-edge behavior %s with user=%s hidden=%s', async (behavior, user, hidden, expected) => {
        const file = resolveChatPath(session, 'card', 'room'), initial = rows();
        initial[2] = { name: 'Sender', is_user: user, is_system: hidden, mes: 'Second', swipe_id: 1, swipes: ['First', 'Second'], swipe_info: [{ extra: {} }, { extra: behavior === undefined ? {} : { overswipe_behavior: behavior } }], extra: behavior === undefined ? {} : { overswipe_behavior: behavior } };
        writeChat(file, initial);
        const before = fs.readFileSync(file);
        await swipeNativeChatMessage(host, 'right');
        expect(rows()[2]).toMatchObject({ swipe_id: expected, mes: expected ? 'Second' : 'First' });
        expect(emitted).toEqual(expected ? [] : [['message_swiped', [1]]]);
        if (expected === 1) expect(fs.readFileSync(file)).toEqual(before);
    });

    test.each([undefined, 'regenerate', 'edit_generate', 'unknown'])('rejects unsupported overswipe %s before any normalization or message write', async behavior => {
        const file = resolveChatPath(session, 'card', 'room'), initial = rows();
        initial[2] = { name: 'Bot', is_user: false, is_system: false, mes: 'Edited reply', extra: behavior === undefined ? {} : { overswipe_behavior: behavior } };
        writeChat(file, initial);
        const before = fs.readFileSync(file);
        await expect(swipeNativeChatMessage(host, 'right')).rejects.toThrow(/overswipe generation/);
        expect(fs.readFileSync(file)).toEqual(before);
        expect(emitted).toEqual([]);
    });

    test.each([
        { swipe_id: -1, swipes: ['First'] }, { swipe_id: 2, swipes: ['First'] },
        { swipe_id: 0.5, swipes: ['First'] }, { swipe_id: '00', swipes: ['First'] },
        { swipe_id: 0, swipes: [] }, { swipe_id: 0, swipes: ['First', 2] },
    ])('rejects corrupt swipe selection without changing storage: %j', async invalid => {
        const file = resolveChatPath(session, 'card', 'room'), initial = rows();
        initial[2] = { name: 'Bot', is_user: false, mes: 'First', ...invalid };
        writeChat(file, initial);
        const before = fs.readFileSync(file);
        await expect(swipeNativeChatMessage(host, 'left')).rejects.toThrow(/invalid swipe data/);
        expect(fs.readFileSync(file)).toEqual(before);
    });

    test('does not overwrite a swipe listener edit or synthesize a rendered event', async () => {
        const file = resolveChatPath(session, 'card', 'room'), initial = rows();
        initial[2] = { name: 'Bot', mes: 'First', swipe_id: 0, swipes: ['First', 'Second'] };
        writeChat(file, initial);
        host.emit = async (event, args) => {
            emitted.push([event, args]);
            expect(rows()[2].mes).toBe('Second');
            const newer = rows(); newer[2].mes = 'Listener edit'; writeChat(file, newer);
        };
        await swipeNativeChatMessage(host, 'right');
        expect(rows()[2].mes).toBe('Listener edit');
        expect(emitted).toEqual([['message_swiped', [1]]]);
    });

    test.each(['add', 'delete', 'navigate'])('fences %s before its write when owner, selection, transcript or generation changes', async action => {
        for (const change of ['owner', 'selection', 'transcript', 'generation']) {
            selection = { characterId: 'card', chatId: 'room' };
            const file = resolveChatPath(session, 'card', 'room'), initial = rows();
            initial[2] = { name: 'Bot', is_user: false, is_system: false, mes: 'One', swipe_id: 0, swipes: ['One', 'Two'] };
            writeChat(file, initial);
            let calls = 0, record;
            host.assertActive = () => {
                if (++calls !== 2) return;
                if (change === 'owner') throw Error('owner lost');
                if (change === 'selection') selection.chatId = 'another-room';
                else if (change === 'transcript') { const newer = rows(); newer[2].mes = 'External update'; writeChat(file, newer); }
                else if (change === 'generation') ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: `swipe-${action}`, characterId: 'card', chatId: 'room', type: 'normal' }));
            };
            try {
                await expect(action === 'add' ? addNativeChatSwipe(host, 'Forbidden', true) : action === 'delete' ? deleteNativeChatSwipe(host, '1') : swipeNativeChatMessage(host, 'right')).rejects.toThrow();
                expect(rows()).toEqual(change === 'transcript' ? [initial[0], initial[1], { ...initial[2], mes: 'External update' }] : initial);
                expect(emitted).toEqual([]);
            } finally { if (record) fail(record, 'validation', 'Fixture finished without provider dispatch.'); }
        }
    });

    test('swipe listeners read committed data and cannot be overwritten by the completed deletion', async () => {
        const file = resolveChatPath(session, 'card', 'room'), initial = rows();
        initial[2] = { ...initial[2], is_system: false, mes: 'One', swipe_id: 0, swipes: ['One', 'Two'] };
        writeChat(file, initial);
        host.emit = async (event, args) => {
            emitted.push([event, args]);
            if (event === 'message_swipe_deleted') { expect(rows()[2].mes).toBe('Two'); const newer = rows(); newer[2].mes = 'Listener update'; writeChat(file, newer); }
        };
        expect(await deleteNativeChatSwipe(host, '1')).toBe('0');
        expect(rows()[2].mes).toBe('Listener update');
        expect(emitted.map(([event]) => event)).toEqual(['message_swipe_deleted', 'message_swiped']);
    });
    test('Helper last-message lookup ignores ST macro options and skips in-progress swipes', () => {
        let filterCalled = false;
        const filter = () => { filterCalled = true; return false; };
        expect(api.getLastMessageId({ filter })).toBe(1);
        expect(filterCalled).toBe(false);
        expect(api.getLastMessageId({ filter: message => message.is_user === true })).toBe(1);
        expect(api.getLastMessageId({ filter: message => message.is_system === true })).toBe(1);

        const chat = rows();
        chat[2].swipes = ['unfinished'];
        chat[2].swipe_id = 1;
        writeChat(resolveChatPath(session, 'card', 'room'), chat);
        expect(api.getLastMessageId()).toBe(0);
        expect(api.getLastMessageId({ filter })).toBe(0);
        expect(api.getLastMessageId({ filter, exclude_swipe_in_propress: false })).toBe(0);
        expect(filterCalled).toBe(false);
    });



    test('reads named history and source-compatible legacy filename fallback without an active character', async () => {
        await saveCharacter(session, { characterId: 'other', card: { name: 'Other', description: '' } });
        writeChat(resolveChatPath(session, 'other', 'legacy'), [{ name: 'Other', mes: 'headerless message' }]);
        writeChat(resolveChatPath(session, 'other', 'Other - prefixed'), [{ name: 'Other', mes: 'legacy filename message' }]);
        writeChat(resolveChatPath(session, 'other', 'character-name'), [{ name: 'Other', mes: 'legacy character name message' }]);
        selection = {};

        const details = await api.getChatHistoryDetail([
            { file_name: 'legacy.jsonl', ch_name: 'Other' },
            { file_name: 'character-name.jsonl', character_name: 'Other' },
            { file_name: 'Other - prefixed.jsonl' },
        ]);
        expect(details['legacy.jsonl']).toEqual([]);
        expect(details['character-name.jsonl']).toEqual([]);
        expect(details['Other - prefixed.jsonl']).toEqual([]);
    });

    test.each([false, true].flatMap(header => [0, 1, 2].map(count => [header, count])))('reads character history independently of an active group and shifts its first file row; header=%s messages=%s', async (header, count) => {
        await saveCharacter(session, { characterId: 'other', card: { name: 'Other', description: '' } });
        saveGroup(session, { groupId: 'club', group: { name: 'Club', members: ['card.png'], chat_id: 'shared', chats: ['shared'] } });
        const groupFile = path.join(session.directories.groupChats, 'shared.jsonl');
        const groupRows = [{ name: 'Member', mes: 'Group message zero', opaque: true }];
        writeChat(groupFile, groupRows);
        selection = { groupId: 'club', chatId: 'shared' };
        createChat(session, 'other', 'independent', 'Greeting', 'Other');
        const file = resolveChatPath(session, 'other', 'independent');
        const messages = Array.from({ length: count }, (_, index) => ({ name: 'Other', mes: `Message ${index}`, opaque: { index } }));
        const fileRows = header ? [{ chat_metadata: {}, opaque_header: true }, ...messages] : messages;
        fs.writeFileSync(file, `\uFEFF${fileRows.map(row => JSON.stringify(row)).join('\r\n\r\n')}\r\n`);
        const before = fs.readFileSync(file), groupBefore = fs.readFileSync(groupFile);
        const details = await api.getChatHistoryDetail([{ file_name: 'independent.jsonl', avatar_url: 'other.png' }]);
        expect(details).toEqual({ 'independent.jsonl': header ? messages : messages.slice(1) });
        if (details['independent.jsonl'][0]) details['independent.jsonl'][0].mes = 'Detached only';
        expect(await api.getChatHistoryDetail([{ file_name: 'shared' }], true)).toEqual({ shared: groupRows });
        expect(api.getChatMessages('0')[0].message).toBe('Group message zero');
        expect(selection).toEqual({ groupId: 'club', chatId: 'shared' });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(fs.readFileSync(groupFile)).toEqual(groupBefore);
    });

    test.each(['owner', 'selection'])('rejects pending history after %s loss without returning another target', async change => {
        await saveCharacter(session, { characterId: 'other', card: { name: 'Other', description: '' } });
        createChat(session, 'other', 'independent', 'Greeting', 'Other');
        const pending = api.getChatHistoryDetail([{ file_name: 'independent.jsonl', avatar_url: 'other.png' }]);
        if (change === 'owner') host.assertActive = () => { throw Error('owner lost'); };
        else selection = { groupId: 'club', chatId: 'shared' };
        await expect(pending).rejects.toThrow(/owner lost|selection changed/);
    });

    test('accepts empty and object-map history inputs like the source helper', async () => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot', description: '' } });
        await expect(api.getChatHistoryDetail()).resolves.toEqual({});
        await expect(api.getChatHistoryDetail(null)).resolves.toEqual({});

        const details = await api.getChatHistoryDetail({
            room: { file_name: 'room.jsonl', ch_name: 'current' },
            ignored: { file_name: '' },
        });
        expect(details['room.jsonl']).toEqual(rows().slice(1));
        expect(details.ignored).toBeUndefined();
    });

    test('bounds character and group history detail to 512 files and 32 MiB read per call', async () => {
        const tooMany = Array.from({ length: 513 }, (_, index) => ({ file_name: `missing-${index}` }));
        await expect(api.getChatHistoryDetail(tooMany)).rejects.toMatchObject({ status: 413, code: 'validation' });
        await expect(api.getChatHistoryDetail(tooMany, true)).rejects.toMatchObject({ status: 413, code: 'validation' });

        const entries = [];
        for (let index = 0; index < 5; index++) {
            const chatId = `large-${index}`;
            fs.writeFileSync(resolveChatPath(session, 'card', chatId), `${JSON.stringify({ mes: 'x'.repeat(7 * 1024 * 1024) })}\n`);
            entries.push({ file_name: `${chatId}.jsonl`, avatar_url: 'card.png' });
        }
        await expect(api.getChatHistoryDetail(entries)).rejects.toMatchObject({ status: 413, code: 'validation' });

        saveGroup(session, { groupId: 'large-club', group: { name: 'Large Club', members: [], chats: ['large'], chat_id: 'large' } });
        fs.writeFileSync(path.join(session.directories.groupChats, 'large.jsonl'), `${JSON.stringify({ mes: 'x'.repeat(7 * 1024 * 1024) })}\n`);
        const repeatedGroupFile = Array.from({ length: 5 }, () => ({ file_name: 'large' }));
        await expect(api.getChatHistoryDetail(repeatedGroupFile, true)).rejects.toMatchObject({ status: 413, code: 'validation' });
    });
    test('orders history detail results by descending filename', async () => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot', description: '' } });
        createChat(session, 'card', 'history-a', 'older', 'Bot');
        createChat(session, 'card', 'history-z', 'newer', 'Bot');

        const details = await api.getChatHistoryDetail([
            { file_name: 'history-a.jsonl', ch_name: 'current' },
            { file_name: 'history-z.jsonl', ch_name: 'current' },
        ]);
        expect(Object.keys(details)).toEqual(['history-z.jsonl', 'history-a.jsonl']);
    });

    test('reads attached group history with the complete metadata row and rejects unattached files', async () => {
        saveGroup(session, { groupId: 'club', group: { name: 'Club', members: ['card.png'], chats: ['shared'], chat_id: 'shared' } });
        saveGroup(session, { groupId: 'club-two', group: { name: 'Club Two', members: ['card.png'], chats: ['shared'], chat_id: 'shared' } });
        const rows = [
            { chat_metadata: { topic: 'reading' }, user_name: 'Reader', character_name: 'Club', vendor: { kept: true } },
            { name: 'Reader', is_user: true, mes: 'Group message' },
        ];
        fs.writeFileSync(path.join(session.directories.groupChats, 'shared.jsonl'), `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
        const details = await api.getChatHistoryDetail([{ file_name: 'shared' }], true);
        expect(details.shared).toEqual(rows);

        fs.writeFileSync(path.join(session.directories.groupChats, 'orphan.jsonl'), `${JSON.stringify({ chat_metadata: {} })}\n`);
        await expect(api.getChatHistoryDetail([{ file_name: 'orphan' }], true))
            .rejects.toThrow('Group chat is not attached to any group.');
    });


    test('rejects malformed transcript data while reading history details', async () => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot', description: '' } });
        fs.appendFileSync(resolveChatPath(session, 'card', 'room'), '{"mes":\n');
        await expect(api.getChatHistoryDetail([{ file_name: 'room.jsonl', ch_name: 'current' }]))
            .rejects.toMatchObject({ status: 422, code: 'storage' });
    });

    test.each(['character', 'headered group', 'headerless group'])('formatAsDisplayedMessage selects saved roles and discards display effects in %s', async target => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot' } });
        let file = resolveChatPath(session, 'card', 'room');
        const data = rows();
        data.splice(2, 0, { name: 'Bot', original_avatar: 'card.png', mes: 'reply' });
        if (target !== 'character') {
            saveGroup(session, { groupId: 'club', group: { name: 'Club', members: [], chats: ['shared'], chat_id: 'shared' } });
            selection = { groupId: 'club', chatId: 'shared' };
            file = path.join(session.directories.groupChats, 'shared.jsonl');
        }
        writeChat(file, target === 'headerless group' ? data.slice(1) : data);
        const before = fs.readFileSync(file);
        const settings = readSettings(session.directories);
        settings.extension_settings.regex = ['user', 'assistant', 'narrator'].map((role, index) => ({ placement: [index + 1], findRegex: '/raw/g',
            replaceString: `**${role}**{{incvar::displayCount}}`, markdownOnly: true, trimStrings: [], ...(index === 1 ? { maxDepth: 0 } : {}) }));
        writeSettings(session.directories, settings);
        const diagnostics = [];
        host.diagnostic = text => diagnostics.push(text);
        const format = message_id => api.formatAsDisplayedMessage('raw', { message_id });
        expect(await format('last_user')).toContain('<strong>user</strong>1');
        expect(await format('last_char')).toContain('<strong>assistant</strong>1');
        expect(await format(-2)).toContain('<strong>assistant</strong>1');
        expect(diagnostics.join(' ')).not.toMatch(/unavailable/);
        expect(await api.formatAsDisplayedMessage('raw')).toContain('<strong>narrator</strong>1');
        expect(diagnostics).toContainEqual(expect.stringMatching(/variable changes/));
        if (target !== 'character') expect(diagnostics).toContainEqual(expect.stringMatching(/unavailable/));
        expect(fs.readFileSync(file)).toEqual(before);
        expect(readSettings(session.directories)).toEqual(settings);
        expect(emitted).toEqual([]);
    });

    test('formatAsDisplayedMessage syntax-highlights rendered code blocks', async () => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot' } });
        const file = resolveChatPath(session, 'card', 'room');
        writeChat(file, [{ chat_metadata: {} }, { name: 'Bot', mes: 'reply' }]);
        const html = await api.formatAsDisplayedMessage('```json\n{"answer":42}\n```', { message_id: -1 });
        expect(html).toContain('class="hljs language-json"');
        expect(html).toContain('<span class="hljs-number">42</span>');
    });

    test('formatAsDisplayedMessage distinguishes a finished last message from a numeric offset during a swipe', async () => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot' } });
        const file = resolveChatPath(session, 'card', 'room');
        const pending = { name: 'Bot', mes: 'pending', swipes: ['old'], swipe_id: 1 };
        const system = { name: 'SillyTavern System', is_system: true, mes: 'notice' };
        writeChat(file, [{ chat_metadata: {} }, system, pending]);
        expect(await api.formatAsDisplayedMessage('**notice**')).toBe('**notice**');
        expect(await api.formatAsDisplayedMessage('**notice**', { message_id: -1 })).toBe('<p><strong>notice</strong></p>');
        await expect(api.formatAsDisplayedMessage('text', { message_id: 'last_char' })).rejects.toMatchObject({ status: 400 });
        writeChat(file, [{ chat_metadata: {} }, pending]);
        await expect(api.formatAsDisplayedMessage('text', { message_id: 0 })).rejects.toMatchObject({ status: 400 });
        await expect(api.formatAsDisplayedMessage('', { message_id: -1 })).rejects.toMatchObject({ status: 400 });
    });

    test('formatAsDisplayedMessage rejects invalid selectors, unavailable roles and superseded results', async () => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot' } });
        for (const message_id of ['last_char', 2, -3, '0', 0.5, NaN, null]) {
            await expect(api.formatAsDisplayedMessage('text', { message_id })).rejects.toMatchObject({ status: 400 });
        }
        await expect(api.formatAsDisplayedMessage('界'.repeat(350000))).rejects.toMatchObject({ status: 400 });
        const stale = api.formatAsDisplayedMessage('text');
        writeChat(resolveChatPath(session, 'card', 'room'), [{ chat_metadata: {} }]);
        await expect(stale).rejects.toMatchObject({ status: 409 });
        await expect(api.formatAsDisplayedMessage('text')).rejects.toMatchObject({ status: 400 });
    });

    test('rejects browser display and slash helpers without changing native state', async () => {
        const transcriptPath = resolveChatPath(session, 'card', 'room');
        const original = fs.readFileSync(transcriptPath, 'utf8');
        for (const operation of [
            () => api.retrieveDisplayedMessage(0),
            () => api.refreshOneMessage(0),
            () => api.triggerSlash('/echo message'),
            () => api.triggerSlashWithResult('/echo message'),
        ]) await expect(Promise.resolve().then(operation)).rejects.toMatchObject({ status: 501, code: 'unsupported' });
        expect(emitted).toEqual([]);
        expect(fs.readFileSync(transcriptPath, 'utf8')).toBe(original);
    });

    test('lists character chat history in descending filename order', async () => {
        await saveCharacter(session, { characterId: 'other', card: { name: 'Other', description: '' } });
        createChat(session, 'other', 'history-a', 'earlier', 'Other');
        createChat(session, 'other', 'history-z', 'later', 'Other');

        const brief = await api.getChatHistoryBrief('Other');
        expect(brief.map(chat => chat.file_name)).toEqual(['history-z.jsonl', 'history-a.jsonl']);
    });


    test('returns source-compatible zero when the chat has no messages or no active selection', async () => {
        writeChat(resolveChatPath(session, 'card', 'room'), [{ chat_metadata: { preserve: true } }]);
        expect(await api.getLastMessageId()).toBe(0);

        selection = {};
        expect(await api.getLastMessageId()).toBe(0);
        expect(await api.getChatMessages(0)).toEqual([]);
    });

    test('updates only the selected swipe while preserving header and opaque row fields', async () => {
        await api.setChatMessages([{ message_id: 0, message: 'edited', data: { changed: true }, extra: { changed: true }, name: 'Renamed', role: 'assistant' }]);
        const updated = rows();
        expect(updated[0]).toEqual({ chat_metadata: { preserve: true }, vendor: { untouched: true } });
        expect(updated[1]).toMatchObject({ mes: 'edited', name: 'Renamed', swipes: ['hello', 'edited'], opaque: { keep: true }, is_user: false });
        expect(updated[1].variables[1]).toEqual({ changed: true });
        expect(updated[1].swipe_info[1]).toEqual({ changed: true });
    });

    test.each([
        { name: 'short supplied text', input: { swipes: ['only'] }, swipes: ['only'], data: [{ first: true }], info: [{ first: true }], index: 0 },
        { name: 'short supplied data', input: { swipes_data: [{ replaced: true }] }, swipes: ['hello'], data: [{ replaced: true }], info: [{ first: true }], index: 0 },
        { name: 'short supplied info', input: { swipes_info: [{ replaced: true }] }, swipes: ['hello'], data: [{ first: true }], info: [{ replaced: true }], index: 0 },
        { name: 'different supplied lengths', input: { swipes: ['new'], swipes_data: [{ a: 1 }, { b: 2 }, { c: 3 }], swipe_id: 99 }, swipes: ['new', '', ''], data: [{ a: 1 }, { b: 2 }, { c: 3 }], info: [{ first: true }, { current: true }, {}], index: 2 },
        { name: 'index-only selection', input: { swipe_id: 0 }, swipes: ['hello', 'alt'], data: [{ first: true }, { second: true }], info: [{ first: true }, { current: true }], index: 0 },
    ])('replaces swipe arrays with source length and selected-index fallback: $name', async ({ input, swipes, data, info, index }) => {
        await api.setChatMessages([{ message_id: 0, ...input }]);
        expect(rows()[1]).toMatchObject({ swipes, variables: data, swipe_info: info, swipe_id: index, mes: swipes[index], extra: info[index], opaque: { keep: true } });
        expect(rows()[0]).toEqual({ chat_metadata: { preserve: true }, vendor: { untouched: true } });
    });

    test('batch swipe replacement rejects malformed stored selection unless explicitly replaced', async () => {
        const file = resolveChatPath(session, 'card', 'room'), initial = rows();
        initial[1].swipe_id = '01';
        writeChat(file, initial);
        const before = fs.readFileSync(file);
        const edit = { message_id: 0, swipes: ['first', 'second'] };
        await expect(api.setChatMessages([edit])).rejects.toMatchObject({ status: 422, code: 'storage' });
        expect(fs.readFileSync(file)).toEqual(before);
        await api.setChatMessages([{ ...edit, swipe_id: 1 }]);
        expect(rows()[1]).toMatchObject({ swipe_id: 1, mes: 'second' });
    });

    test('retains source zero-length swipe replacement rather than resurrecting old alternatives', async () => {
        await api.setChatMessages([{ message_id: 0, swipes: [] }]);
        expect(rows()[1]).toMatchObject({ swipes: [], variables: [], swipe_info: [], swipe_id: 0, opaque: { keep: true } });
        expect(rows()[1]).not.toHaveProperty('mes');
        expect(rows()[1]).not.toHaveProperty('extra');
    });

    test('expands source single-message macros without edit regex and commits local variables with the edited swipe', async () => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot', description: '' } });
        const settings = readSettings(session.directories);
        settings.username = 'Live Reader'; settings.user_avatar = 'live.png';
        settings.extension_settings.regex = [{ id: 'not-an-edit', scriptName: 'must not run', findRegex: 'Live Reader', replaceString: 'WRONG', placement: [1, 2], disabled: false }];
        writeSettings(session.directories, settings);
        await api.setChatMessage({ message: '{{setvar::localWrite::saved}}{{setglobalvar::globalWrite::saved}}{{user}}/{{char}}', data: { edited: true } }, 0);
        expect(rows()[1]).toMatchObject({ mes: 'Live Reader/Bot', swipes: ['hello', 'Live Reader/Bot'], variables: [{ first: true }, { edited: true }], opaque: { keep: true } });
        expect(rows()[0]).toEqual({ chat_metadata: { preserve: true, variables: { localWrite: 'saved' } }, vendor: { untouched: true } });
        expect(readSettings(session.directories).extension_settings.variables.global).toEqual({ globalWrite: 'saved' });
        await api.setChatMessages([{ message_id: 1, message: '{{user}}' }]);
        expect(rows()[2].mes).toBe('{{user}}');
        await api.setChatMessage({ data: { dataOnly: true } }, 1);
        expect(rows()[2]).toMatchObject({ mes: 'Live Reader', variables: [{ dataOnly: true }] });
    });

    test.each(['transcript', 'selection', 'owner', 'generation', 'Persona name', 'Persona avatar', 'global variables'])('does not publish prepared message macros or variables after a late %s change', async change => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot', description: '' } });
        const file = resolveChatPath(session, 'card', 'room');
        let record, expectedChat, expectedSettings, callbacks = 0;
        host.applyMacroLike = text => {
            callbacks++;
            if (change === 'transcript') { const newer = rows(); newer[1].mes = 'Newer row'; writeChat(file, newer); }
            if (change === 'selection') selection.chatId = 'other-room';
            if (change === 'owner') host.assertActive = () => { throw Error('owner lost'); };
            if (change === 'generation') ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'late-message-macro', characterId: 'card', chatId: 'room', type: 'normal' }));
            const settings = readSettings(session.directories);
            if (change === 'Persona name') settings.username = 'Later reader';
            if (change === 'Persona avatar') settings.user_avatar = 'later.png';
            if (change === 'global variables') settings.extension_settings.variables = { global: { newer: 'retained' } };
            writeSettings(session.directories, settings);
            expectedChat = fs.readFileSync(file); expectedSettings = fs.readFileSync(path.join(session.directories.root, 'settings.json'));
            return text;
        };
        try {
            await expect(api.setChatMessage('{{setvar::mustNotPublish::yes}}{{setglobalvar::mustNotPublish::yes}}edited', 0)).rejects.toThrow(/changed|owner lost|active|generation|running|in progress/i);
            expect(callbacks).toBe(1);
            expect(fs.readFileSync(file)).toEqual(expectedChat);
            expect(fs.readFileSync(path.join(session.directories.root, 'settings.json'))).toEqual(expectedSettings);
        } finally { if (record) fail(record, 'validation', 'Fixture finished without provider dispatch.'); }
    });

    test('uses live Persona names for new user messages without overriding explicit sender names', async () => {
        const settings = readSettings(session.directories); settings.username = 'Live reader'; settings.user_avatar = 'live.png'; writeSettings(session.directories, settings);
        await api.createChatMessages([{ role: 'user', message: 'current' }, { role: 'user', name: 'Explicit sender', message: 'explicit' }]);
        expect(rows().slice(-2).map(row => row.name)).toEqual(['Live reader', 'Explicit sender']);
        expect(session.userName).toBe('Reader');
    });

    test.each(['username', 'user_avatar'])('rejects a new message batch after the active Persona %s changes during character lookup', async field => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot', description: '' } });
        const file = resolveChatPath(session, 'card', 'room'), before = fs.readFileSync(file);
        const pending = api.createChatMessages([{ role: 'user', message: 'must not publish' }, { role: 'assistant', message: 'lookup yields' }]);
        const settings = readSettings(session.directories); settings[field] = 'Later identity'; writeSettings(session.directories, settings);
        await expect(pending).rejects.toMatchObject({ status: 409 });
        expect(fs.readFileSync(file)).toEqual(before); expect(emitted).toEqual([]);
    });

    test('writes a non-current swipe without changing the displayed swipe when refresh is none', async () => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot', description: '' } });
        await api.setChatMessage({ message: 'third', data: { third: true } }, 0, { swipe_id: 2, refresh: 'none' });
        const updated = rows()[1];
        expect(updated.swipes).toEqual(['hello', 'alt', 'third']);
        expect(updated.variables[2]).toEqual({ third: true });
        expect(updated.swipe_id).toBe(1);
        expect(updated.mes).toBe('alt');
    });

    test('legacy setChatMessage updates numeric-keyed swipe variables without coercion', async () => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot', description: '' } });
        const file = resolveChatPath(session, 'card', 'room'), initial = rows();
        initial[1].swipe_id = '1';
        initial[1].variables = { 0: { first: true }, 1: { second: true } };
        writeChat(file, initial);

        await api.setChatMessage({ message: 'edited legacy map' }, 0, { swipe_id: 'current', refresh: 'none' });
        expect(rows()[1]).toMatchObject({ swipe_id: 1, mes: 'edited legacy map', swipes: ['hello', 'edited legacy map'], variables: { 0: { first: true }, 1: { second: true } } });
        await api.setChatMessage({ data: { updated: true } }, 0, { swipe_id: 1, refresh: 'none' });
        expect(rows()[1].variables).toEqual({ 0: { first: true }, 1: { updated: true } });
        await expect(api.setChatMessage({ message: 'expanded' }, 0, { swipe_id: 2, refresh: 'none' })).rejects.toMatchObject({ status: 422, code: 'storage' });
    });

    test.each(['current', 0])('legacy native edit retains no-swipes shape with swipe %s and keeps diagnostic/macro hooks', async swipe_id => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot', description: '' } });
        const expected = rows(); let context;
        host.applyMacroLike = (text, value) => { context = value; return text + ' hook'; };
        expected[2].mes = 'Reader/Bot hook'; expected[2].variables = [{ edited: true }];
        await api.setChatMessage({ message: '{{user}}/{{char}}', data: { edited: true }, ignored: { field: 'never persist' } }, -1, { swipe_id });
        expect(rows()).toEqual(expected); expect(context).toEqual({ role: 'system', message_id: 1 });
    });

    test('legacy native refresh none preserves independent visible mes instead of resynchronizing a different swipe', async () => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot', description: '' } });
        const initial = rows(); initial[1].mes = 'Independent visible text'; writeChat(resolveChatPath(session, 'card', 'room'), initial);
        const expected = structuredClone(initial); expected[1].swipes[0] = 'Reader';
        await api.setChatMessage('{{user}}', 0, { swipe_id: 0, refresh: 'none' });
        expect(rows()).toEqual(expected);
    });

    test('native legacy unserializable data cannot publish macro globals or transcript', async () => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot', description: '' } });
        const file = resolveChatPath(session, 'card', 'room'), before = fs.readFileSync(file), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const data = {}; data.circular = data;
        await expect(api.setChatMessage({ message: '{{setglobalvar::never::yes}}edited', data }, 0)).rejects.toMatchObject({ code: 'validation' });
        expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test('native legacy macro warnings still reach the original diagnostic hook', async () => {
        await saveCharacter(session, { characterId: 'card', card: { name: 'Bot', description: '' } });
        const warnings = []; host.diagnostic = warning => warnings.push(warning);
        await api.setChatMessage('Hello {{user}} {{space::invalid}}', 0);
        expect(warnings.some(warning => typeof warning === 'string' && warning.length > 0)).toBe(true);
        expect(rows()[1].mes).toContain('Hello Reader');
    });

    test('creates and emits native messages, then deletes and rotates by transcript indices', async () => {
        await api.createChatMessages([{ role: 'user', name: 'Reader', message: 'new' }]);
        expect(emitted).toEqual([['message_sent', [2, 'extension']]]);
        await api.rotateChatMessages(0, 1, 3);
        await api.deleteChatMessages([-1]);
        const updated = rows();
        expect(updated).toHaveLength(3);
        expect(updated.slice(1).map(row => row.mes)).toEqual(['hidden response', 'new']);
    });

    test.each(['transcript', 'selection', 'owner', 'generation'])('fences a sender rename when %s changes during avatar lookup', async change => {
        const file = resolveChatPath(session, 'card', 'room');
        const pending = renameNativeChatMessageSender(host, 1, 'Renamed');
        let record;
        if (change === 'transcript') {
            const newer = rows();
            newer[1].mes = 'Newer committed text';
            writeChat(file, newer);
        } else if (change === 'selection') selection.chatId = 'another-room';
        else if (change === 'owner') host.assertActive = () => { throw Error('owner lost'); };
        else ({ record } = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'sender-rename-fence', characterId: 'card', chatId: 'room', type: 'normal' }));
        const before = fs.readFileSync(file);
        try {
            await expect(pending).rejects.toThrow();
            expect(fs.readFileSync(file)).toEqual(before);
            expect(emitted).toEqual([]);
        } finally {
            if (record) fail(record, 'validation', 'Fixture finished without provider dispatch.');
        }
    });

    test('sender listeners see committed names and their newer edits are not overwritten', async () => {
        const file = resolveChatPath(session, 'card', 'room');
        const initial = rows();
        host.emit = async (event, args) => {
            emitted.push([event, args]);
            expect(rows()[2].name).toBe('Renamed');
            if (event === 'message_edited') {
                const newer = rows();
                newer[2].extra.listener = true;
                writeChat(file, newer);
            }
        };
        expect(await renameNativeChatMessageSender(host, undefined, 'Renamed')).toBe('Renamed');
        expect(rows()).toEqual([initial[0], initial[1], { ...initial[2], name: 'Renamed', force_avatar: 'img/ai4.png', original_avatar: 'img/ai4.png', extra: { ...initial[2].extra, listener: true } }]);
        expect(emitted).toEqual([['message_edited', [1]], ['message_updated', [1]]]);
    });

    test('does not emit a later sender event after its listener changes the owner selection', async () => {
        host.emit = async (event, args) => { emitted.push([event, args]); selection.chatId = 'another-room'; };
        await expect(renameNativeChatMessageSender(host, 1, 'Renamed')).rejects.toMatchObject({ status: 409 });
        expect(rows()[2].name).toBe('Renamed');
        expect(emitted).toEqual([['message_edited', [1]]]);
    });

    test('rejects a chat without a metadata header before writing', async () => {
        writeChat(resolveChatPath(session, 'card', 'room'), [{ mes: 'headerless' }]);
        await expect(api.setChatMessages([{ message_id: 0, message: 'must not write' }])).rejects.toMatchObject({ code: 'storage' });
        expect(rows()).toEqual([{ mes: 'headerless' }]);
    });
});
