import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { write as writeCard } from '../dist/src/character-card-parser.js';
import { createChat, readSettings, resolveChatPath, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { ApiError } from '../dist/src/headless/contract.js';
import { createBrowserChatService } from '../dist/src/headless/tavern-helper-browser-chat.js';
import {
    admitBrowserExecution, admitBrowserExecutionOperation, readBrowserExecutionGrant,
    saveBrowserExecutionGrant, stopBrowserExecution,
} from '../dist/src/headless/tavern-helper-browser-owner.js';
import { clearGenerations, createGeneration, fail } from '../dist/src/headless/generation-store.js';

let root, session, selection, identity, owner, controller, service, previousDataRoot;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const file = () => selection.groupId ? path.join(session.directories.groupChats, `${selection.chatId}.jsonl`) : resolveChatPath(session, selection.characterId, selection.chatId);
const rows = () => fs.readFileSync(file(), 'utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
function newService(overrides = {}) {
    return createBrowserChatService({ session, identity, selection: { ...selection }, selectionNow: () => selection, signal: controller.signal,
        assertActive() {}, async beforeCommit() {}, ...overrides });
}
function approvedOwner(capabilities = ['dom', 'data']) {
    const plan = { bundleDigest: sha('native browser chat'), bridgeVersion: 'browser-v9', selection, scripts: [] };
    const grant = saveBrowserExecutionGrant(session, { expectedRevision: readBrowserExecutionGrant(session).revision, confirmExecution: true, capabilities, plan });
    owner = admitBrowserExecution(session, { admissionId: crypto.randomUUID(), expectedGrantRevision: grant.revision, plan }).owner;
    identity = { ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision };
}
function stopOwner() {
    stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
}
function groupFixture(headerless = true) {
    stopOwner();
    selection = { groupId: 'group-a', chatId: 'shared' };
    for (const id of ['group-a', 'group-b']) fs.writeFileSync(path.join(session.directories.groups, `${id}.json`), JSON.stringify({ id, name: id, members: ['card.png'], disabled_members: [], chats: ['shared'], chat_id: 'shared' }));
    const messages = [
        { name: 'Group member', is_user: false, mes: 'Group first', original_avatar: 'card.png', opaque: { group: true } },
        { name: 'Reader', is_user: true, mes: 'Group second', opaque: { user: true } },
    ];
    writeChat(file(), headerless ? messages : [{ chat_metadata: { retained: true }, vendorHeader: { group: true } }, ...messages]);
    approvedOwner(); service = newService();
    return messages;
}
function ledgerFile() {
    const account = sha(JSON.stringify([path.resolve(root), session.handle]));
    return path.join(root, 'api-v1-tavern-helper-browser', account, 'operations', `${owner.ownerId}.json`);
}
function deferred() {
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    return { promise, release };
}

beforeEach(() => {
    previousDataRoot = globalThis.DATA_ROOT;
    delete globalThis.DATA_ROOT;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-chat-native-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { username: 'Reader', user_avatar: 'reader.png', extension_settings: {} });
    session = { handle: 'native-browser-chat', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
    const png = fs.readFileSync(path.join(process.cwd(), 'default/content/companion-user.png'));
    fs.writeFileSync(path.join(directories.characters, 'card.png'), writeCard(png, JSON.stringify({ name: 'Bot', description: '' })));
    createChat(session, 'card', 'room', 'Greeting', 'Bot');
    selection = { characterId: 'card', chatId: 'room' };
    writeChat(file(), [
        { chat_metadata: { retained: true }, vendorHeader: { untouched: true } },
        { name: 'Bot', is_user: false, mes: 'First', swipes: ['First', 'Alternate'], swipe_id: 0,
            variables: [{ count: 1 }, { count: 2 }], swipe_info: [{ vendor: 'first' }, { vendor: 'alternate' }], extra: { vendor: 'first' }, opaque: { retained: true } },
        { name: 'Reader', is_user: true, mes: 'Second', opaque: { reader: true } },
        { name: 'Bot', is_user: false, mes: 'Third', opaque: { third: true } },
    ]);
    approvedOwner();
    controller = new AbortController();
    service = newService();
});
afterEach(() => {
    controller.abort();
    jest.restoreAllMocks(); clearGenerations();
    if (previousDataRoot === undefined) delete globalThis.DATA_ROOT; else globalThis.DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
});

describe('owner-bound native browser modern chat writes', () => {
    test('save replaces ordered raw messages and metadata without normalizing opaque source fields', async () => {
        const before = rows();
        const messages = [
            { ...before[3], mes: '{{user}} stays literal', extra: { media: [{ url: '/opaque/image.png', vendor: true }] } },
            { ...before[1], mes: 'Not the selected swipe', swipe_id: 1, variables: [{ nested: ['a', null, 3] }], vendor: { preserved: true } },
            { mes: 'Minimal raw row', extension: { role: 'opaque', swipes: [null, { arbitrary: true }] } },
        ];
        const metadata = { replacement: true, variables: { saved: ['raw', 1] } };
        expect((await service.dispatch('chat.save', { messages, metadata }, 'save')).result).toEqual({ fresh: true, requiresReview: true });
        expect(rows()).toEqual([{ ...before[0], chat_metadata: metadata }, ...messages]);
        const reopened = newService();
        expect((await reopened.dispatch('chat.save', { messages, metadata }, 'reread-saved')).result).toEqual({ fresh: true, requiresReview: false });
        await expect(service.dispatch('chat.save', { messages, metadata }, 'retired-save')).rejects.toMatchObject({ code: 'conflict' });
    });

    test('save accepts an empty replacement and retains only the opaque metadata header', async () => {
        const header = rows()[0];
        expect((await service.dispatch('chat.save', { messages: [], metadata: {} }, 'empty-save')).result).toEqual({ fresh: true, requiresReview: true });
        expect(rows()).toEqual([{ ...header, chat_metadata: {} }]);
    });

    test('equal raw snapshots preserve original bytes and mtime despite object key order', async () => {
        const original = rows(), reverse = value => Object.fromEntries(Object.entries(value).reverse());
        fs.writeFileSync(file(), '\ufeff\n' + original.map(row => JSON.stringify(row)).join('\r\n\n') + '\r\n');
        const before = fs.readFileSync(file()), stamp = fs.statSync(file(), { bigint: true });
        const args = JSON.parse(JSON.stringify({ messages: original.slice(1).map(reverse), metadata: reverse(original[0].chat_metadata) }));
        expect((await service.dispatch('chat.save', args, 'equal-save')).result).toEqual({ fresh: true, requiresReview: false });
        expect(fs.readFileSync(file())).toEqual(before); expect(fs.statSync(file(), { bigint: true }).mtimeNs).toBe(stamp.mtimeNs);
        expect((await service.dispatch('chat.save', args, 'equal-save-again')).result).toEqual({ fresh: true, requiresReview: false });
    });

    test.each([
        [true, {}, false, false], [true, { created: true }, true, false], [false, {}, true, false],
        [true, {}, false, true], [true, { created: true }, true, true], [false, {}, true, true],
    ])('group save with headerless=%s metadata=%j retains header=%s (empty=%s)', async (headerless, metadata, hasHeader, empty) => {
        const messages = groupFixture(headerless), before = rows();
        const replacement = empty ? [] : [{ ...messages[1], mes: 'Replaced group chat' }];
        expect((await service.dispatch('chat.save', { messages: replacement, metadata }, 'group-save')).result).toEqual({ fresh: true, requiresReview: true });
        const header = headerless ? { chat_metadata: metadata } : { ...before[0], chat_metadata: metadata };
        expect(rows()).toEqual(hasHeader ? [header, ...replacement] : replacement);
        expect((await newService().dispatch('chat.save', { messages: replacement, metadata }, 'reread-group-save')).result).toEqual({ fresh: true, requiresReview: false });
    });

    test('save cannot bypass the existing 7 MiB chat variable document limit', async () => {
        const before = fs.readFileSync(file());
        expect(await service.dispatch('chat.save', { messages: [], metadata: { variables: { value: 'x'.repeat(7 * 1024 * 1024) } } }, 'large-variables')).toMatchObject({ error: { code: 'validation' } });
        expect(fs.readFileSync(file())).toEqual(before);
    });

    test('set merges duplicate and negative ids while retaining current swipe and opaque fields', async () => {
        const before = rows();
        const receipt = await service.dispatch('chat.set', { messages: [
            { message_id: -3, name: 'Renamed' }, { message_id: 0, message: 'Edited', data: { changed: true } },
            { message_id: 999, message: 'Not inserted' },
        ], options: { refresh: 'none' } }, 'set');
        const expected = structuredClone(before);
        Object.assign(expected[1], { name: 'Renamed', mes: 'Edited' });
        expected[1].swipes[0] = 'Edited'; expected[1].variables[0] = { changed: true };
        expect(receipt.result).toEqual({ fresh: true, requiresReview: true });
        expect(rows()).toEqual(expected);
        await expect(service.dispatch('chat.delete', { messageIds: [0] }, 'retired')).rejects.toMatchObject({ code: 'conflict' });
    });

    test('set selects modern swipe arrays and preserves header, sibling and vendor fields', async () => {
        const before = rows();
        const receipt = await service.dispatch('chat.set', { messages: [{ message_id: 0, swipe_id: 1, swipes: ['New first', 'New second'], swipes_data: [{ first: true }, { second: true }], swipes_info: [{ a: 1 }, { b: 2 }] }] }, 'swipes');
        const expected = structuredClone(before);
        Object.assign(expected[1], { mes: 'New second', swipe_id: 1, swipes: ['New first', 'New second'], variables: [{ first: true }, { second: true }], swipe_info: [{ a: 1 }, { b: 2 }], extra: { b: 2 } });
        expect(receipt.result).toEqual({ fresh: true, requiresReview: true }); expect(rows()).toEqual(expected);
    });

    test('set with extra alone is a no-op and extra cannot intercept a swipe selection', async () => {
        const initial = rows(), before = fs.readFileSync(file());
        expect((await service.dispatch('chat.set', { messages: [{ message_id: 0, extra: { ignored: true } }] }, 'extra-only')).result).toEqual({ fresh: true, requiresReview: false });
        expect(fs.readFileSync(file())).toEqual(before);
        expect((await service.dispatch('chat.set', { messages: [{ message_id: 0, swipe_id: 1, extra: { ignored: true } }] }, 'extra-swipe')).result).toEqual({ fresh: true, requiresReview: true });
        initial[1] = { ...initial[1], swipe_id: 1, mes: 'Alternate', extra: { vendor: 'alternate' } };
        expect(rows()).toEqual(initial);
    });

    test('set preserves numeric-keyed legacy variables belonging to the other swipe', async () => {
        const initial = rows();
        initial[1].variables = { 0: { count: 1 }, 1: { count: 2 } };
        writeChat(file(), initial);
        expect((await service.dispatch('chat.set', { messages: [{ message_id: 0, data: { changed: true } }] }, 'legacy-variables')).result).toEqual({ fresh: true, requiresReview: true });
        initial[1].variables = [{ changed: true }, { count: 2 }];
        expect(rows()).toEqual(initial);
    });

    test.each([
        [{ insert_at: 0, insert_before: 'end' }, 0],
        [{ insert_at: -1 }, 2],
        [{ insert_before: -100 }, 0],
        [{ insert_before: 100 }, 3],
        [{ insert_at: 'end', insert_before: 0 }, 3],
    ])('create obeys insertion precedence and clamping: %j', async (options, index) => {
        const before = rows();
        const receipt = await service.dispatch('chat.create', { messages: [{ role: 'assistant', message: '{{user}} stays literal', data: { local: true }, extra: { vendor: 'created' } }], options }, 'create');
        before.splice(index + 1, 0, { name: 'Bot', is_user: false, is_system: false, mes: '{{user}} stays literal', variables: [{ local: true }], extra: { vendor: 'created' } });
        expect(receipt.result).toEqual({ fresh: true, requiresReview: true }); expect(rows()).toEqual(before);
    });

    test('delete normalizes negative ids, deduplicates targets, and ignores invalid ranges', async () => {
        const before = rows();
        expect((await service.dispatch('chat.delete', { messageIds: [-1, -1, 0, -100, 100], options: { refresh: 'all' } }, 'delete')).result).toEqual({ fresh: true, requiresReview: true });
        expect(rows()).toEqual([before[0], before[2]]);
    });

    test.each([
        [-100, 1, 100, [1, 2, 0]], [-3, -2, 3, [1, 2, 0]],
        [0, -100, 2, [0, 1, 2]], [2, 0, 0, [0, 1, 2]],
    ])('rotate clamps [%s,%s,%s] using native half-open boundaries', async (begin, middle, end, order) => {
        const before = rows();
        const receipt = await service.dispatch('chat.rotate', { begin, middle, end }, 'rotate');
        expect(receipt.result).toEqual({ fresh: true, requiresReview: order[0] !== 0 });
        expect(rows()).toEqual([before[0], ...order.map(index => before[index + 1])]);
    });

    test.each([
        ['chat.set', { messages: [] }], ['chat.set', { messages: [{ message_id: 99, message: 'ignored' }] }],
        ['chat.create', { messages: [] }], ['chat.delete', { messageIds: [99] }], ['chat.rotate', { begin: 0, middle: 0, end: 3 }],
    ])('returns a fresh no-publication receipt for %s without changing disk bytes', async (operation, args) => {
        const before = fs.readFileSync(file()), stat = fs.statSync(file(), { bigint: true });
        expect((await service.dispatch(operation, args, 'noop')).result).toEqual({ fresh: true, requiresReview: false });
        expect(fs.readFileSync(file())).toEqual(before);
        expect(fs.statSync(file(), { bigint: true }).mtimeNs).toBe(stat.mtimeNs);
        expect((await service.dispatch('chat.delete', { messageIds: [100] }, 'still-active')).result).toEqual({ fresh: true, requiresReview: false });
    });

    test.each([true, false])('group writes preserve headerless=%s and opaque rows', async headerless => {
        const messages = groupFixture(headerless), before = rows();
        const receipt = await service.dispatch('chat.create', { messages: [{ role: 'user', message: 'New group row' }], options: { insert_before: 1 } }, 'group-create');
        const expected = [...messages]; expected.splice(1, 0, { name: 'Reader', is_user: true, is_system: false, mes: 'New group row' });
        if (!headerless) expected.unshift(before[0]);
        expect(receipt.result).toEqual({ fresh: true, requiresReview: true }); expect(rows()).toEqual(expected);
    });

    test('shared group admission blocks edits even when another group owns its generation', async () => {
        groupFixture(); const before = fs.readFileSync(file());
        const generation = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'group-pending', characterId: 'group-b', chatId: 'shared', type: 'normal', targetKind: 'group' }).record;
        expect(await service.dispatch('chat.delete', { messageIds: [0] }, 'active-group')).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(file())).toEqual(before); fail(generation, 'validation', 'Fixture completed.');
    });

    test('group selection drift across the same shared transcript cannot authorize publication', async () => {
        groupFixture(); const before = fs.readFileSync(file());
        service = newService({ async beforeCommit() { selection = { ...selection, groupId: 'group-b' }; } });
        expect(await service.dispatch('chat.set', { messages: [{ message_id: 0, message: 'Wrong group' }] }, 'group-drift')).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(path.join(session.directories.groupChats, 'shared.jsonl'))).toEqual(before);
    });

    test('checks source plan only after async character preparation and saves nothing on drift', async () => {
        const before = fs.readFileSync(file()); let reviewed = true, checked = false;
        service = newService({ async beforeCommit() { checked = true; if (!reviewed) throw new ApiError(409, 'conflict', 'Reviewed source changed after character lookup.'); } });
        const pending = service.dispatch('chat.create', { messages: [{ role: 'assistant', message: 'Never save' }] }, 'source-after-await');
        reviewed = false;
        expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(checked).toBe(true); expect(fs.readFileSync(file())).toEqual(before);
    });

    test.each(['chat.set', 'chat.save'].flatMap(operation => ['raw-bytes', 'group-descriptor', 'owner', 'abort', 'generation'].map(kind => [operation, kind])))('rechecks %s %s after preparation and before synchronous commit', async (operation, kind) => {
        if (kind === 'group-descriptor') groupFixture();
        const target = file(), before = fs.readFileSync(target); let generation;
        service = newService({ async beforeCommit() {
            if (kind === 'raw-bytes') fs.writeFileSync(target, '\n' + before.toString('utf8'));
            if (kind === 'group-descriptor') {
                const groupFile = path.join(session.directories.groups, 'group-a.json');
                const group = JSON.parse(fs.readFileSync(groupFile, 'utf8')); group.name = 'Changed'; fs.writeFileSync(groupFile, JSON.stringify(group));
            }
            if (kind === 'owner') stopOwner();
            if (kind === 'abort') controller.abort();
            if (kind === 'generation') generation = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'after-prepare', characterId: 'card', chatId: 'room', type: 'normal' }).record;
        } });
        const args = operation === 'chat.save' ? { messages: [{ mes: 'Never save' }], metadata: {} } : { messages: [{ message_id: 0, message: 'Never save' }] };
        const pending = service.dispatch(operation, args, `fence-${kind}`);
        if (kind === 'owner') await expect(pending).rejects.toMatchObject({ code: 'unknown' });
        else expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(target)).toEqual(kind === 'raw-bytes' ? Buffer.from('\n' + before.toString('utf8')) : before);
        if (generation) fail(generation, 'validation', 'Fixture completed.');
    });

    test('raw revision catches byte-only transcript changes during create character await', async () => {
        const target = file(), before = fs.readFileSync(target);
        const pending = service.dispatch('chat.create', { messages: [{ role: 'assistant', message: 'Never save' }] }, 'transcript-after-await');
        fs.writeFileSync(target, before.toString('utf8') + '\n');
        expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(target, 'utf8')).toBe(before.toString('utf8') + '\n');
    });

    test.each(['chat.create', 'chat.save'])('pending and completed duplicate caller ids never replay %s', async operation => {
        const entered = deferred(), release = deferred(), args = operation === 'chat.save' ? { messages: [{ mes: 'Exactly once' }], metadata: {} } : { messages: [{ role: 'assistant', message: 'Exactly once' }] };
        let preparations = 0;
        service = newService({ async beforeCommit() { preparations++; entered.release(); await release.promise; } });
        const pending = service.dispatch(operation, args, 'one-caller'); await entered.promise;
        expect(await service.dispatch(operation, args, 'one-caller')).toMatchObject({ dispatchAuthorized: false, status: 'pending' });
        const different = operation === 'chat.save' ? { messages: [], metadata: {} } : { messages: [{ role: 'user', message: 'Different' }] };
        await expect(service.dispatch(operation, different, 'one-caller')).rejects.toMatchObject({ code: 'conflict' });
        release.release(); expect((await pending).result).toEqual({ fresh: true, requiresReview: true });
        const after = fs.readFileSync(file()), stat = fs.statSync(file(), { bigint: true });
        service = newService();
        expect((await service.dispatch(operation, args, 'one-caller')).result).toEqual({ fresh: false, requiresReview: true });
        expect(preparations).toBe(1); expect(fs.readFileSync(file())).toEqual(after); expect(fs.statSync(file(), { bigint: true }).mtimeNs).toBe(stat.mtimeNs);
    });

    test.each(['chat.delete', 'chat.save'])('unknown durable %s receipt is observed without preparation or replay', async operation => {
        const args = operation === 'chat.save' ? { messages: [], metadata: {} } : { messageIds: [0] }, before = fs.readFileSync(file());
        admitBrowserExecutionOperation(session, identity, { requestId: 'unknown-key', operation, args });
        const ledger = JSON.parse(fs.readFileSync(ledgerFile(), 'utf8'));
        const [request] = Object.values(ledger.requests);
        expect(request).toMatchObject({ operation, status: 'pending' });
        request.status = 'unknown'; fs.writeFileSync(ledgerFile(), JSON.stringify(ledger));
        const beforeCommit = jest.fn(); service = newService({ beforeCommit });
        expect(await service.dispatch(operation, args, 'unknown-key')).toEqual({ dispatchAuthorized: false, status: 'unknown' });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(fs.readFileSync(file())).toEqual(before);
    });

    test.each(['stopped', 'expired', 'data', 'selection'])('rejects %s authorization before any publication', async kind => {
        const target = file(), before = fs.readFileSync(target);
        if (kind === 'stopped') stopOwner();
        if (kind === 'expired') jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
        if (kind === 'data') { stopOwner(); approvedOwner(['dom']); service = newService(); }
        if (kind === 'selection') { stopOwner(); selection = {}; approvedOwner(); service = newService(); }
        if (kind === 'selection') expect(await service.dispatch('chat.delete', { messageIds: [0] }, kind)).toMatchObject({ error: { code: 'conflict' } });
        else await expect(service.dispatch('chat.delete', { messageIds: [0] }, kind)).rejects.toMatchObject({ code: kind === 'data' ? 'confirmation_required' : 'conflict' });
        expect(fs.readFileSync(target)).toEqual(before);
    });

    test('failed character preparation stores an ordinary no-write error permanently', async () => {
        const target = file(), before = fs.readFileSync(target), args = { messages: [{ role: 'assistant', message: 'Missing character' }] };
        fs.unlinkSync(path.join(session.directories.characters, 'card.png'));
        const result = await service.dispatch('chat.create', args, 'failed-preparation');
        expect(result).toMatchObject({ status: 'done', error: { code: 'not_found' } }); expect(fs.readFileSync(target)).toEqual(before);
        service = newService(); expect(await service.dispatch('chat.create', args, 'failed-preparation')).toMatchObject({ dispatchAuthorized: false, status: 'done', error: result.error });
    });

    test('rejects an oversized prepared publication without changing the transcript', async () => {
        const original = rows(); original[1].mes = 'x'.repeat(5 * 1024 * 1024); writeChat(file(), original);
        const before = fs.readFileSync(file()), stamp = fs.statSync(file(), { bigint: true });
        const result = await service.dispatch('chat.create', { messages: [{ role: 'user', message: 'y'.repeat(4 * 1024 * 1024) }] }, 'too-large');
        expect(result).toMatchObject({ error: { code: 'validation' } });
        expect(fs.readFileSync(file()).equals(before)).toBe(true);
        expect(fs.statSync(file(), { bigint: true }).mtimeNs).toBe(stamp.mtimeNs);
    });

    test.each(['chat.delete', 'chat.save'])('uncertain %s publication after atomic replacement cannot authorize replay', async operation => {
        const target = file(), before = rows(), rename = fs.renameSync, args = operation === 'chat.save' ? { messages: before.slice(2), metadata: before[0].chat_metadata } : { messageIds: [0] };
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            const result = rename(source, destination);
            if (destination === target) throw Object.assign(new Error('Post-rename failure'), { code: 'EIO' });
            return result;
        });
        const result = await service.dispatch(operation, args, 'uncertain-publication');
        expect(result).toMatchObject({ status: 'done', error: { code: 'unknown' } }); expect(rows()).toEqual([before[0], ...before.slice(2)]);
        const after = fs.readFileSync(target); service = newService();
        expect(await service.dispatch(operation, args, 'uncertain-publication')).toMatchObject({ dispatchAuthorized: false, error: { code: 'unknown' } });
        expect(fs.readFileSync(target)).toEqual(after);
    });

    test.each(['chat.delete', 'chat.save'])('terminal receipt failure after %s publication remains unknown', async operation => {
        const target = file(), before = rows(), journal = ledgerFile(), rename = fs.renameSync, args = operation === 'chat.save' ? { messages: before.slice(2), metadata: before[0].chat_metadata } : { messageIds: [0] };
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === journal && rows().length !== before.length) throw Object.assign(new Error('Receipt failure'), { code: 'EIO' });
            return rename(source, destination);
        });
        await expect(service.dispatch(operation, args, 'receipt-failed')).rejects.toMatchObject({ code: 'unknown' });
        expect(rows()).toEqual([before[0], ...before.slice(2)]); const after = fs.readFileSync(target);
        service = newService(); await expect(service.dispatch(operation, args, 'receipt-failed')).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(target)).toEqual(after);
    });

    test('durable admission failure cannot start preparation or any chat effects', async () => {
        const before = fs.readFileSync(file()), rename = fs.renameSync, journal = ledgerFile(), beforeCommit = jest.fn();
        service = newService({ beforeCommit });
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === journal) throw Object.assign(new Error('Admission failure'), { code: 'EIO' });
            return rename(source, destination);
        });
        await expect(service.dispatch('chat.delete', { messageIds: [0] }, 'admission-failed')).rejects.toMatchObject({ code: 'storage' });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(fs.readFileSync(file())).toEqual(before);
    });

    test.each(['chat.set', 'chat.save'].flatMap(operation => ['cycle', 'depth', 'non-json', 'oversized'].map(kind => [operation, kind])))('rejects %s %s JSON before admission or preparation', async (operation, kind) => {
        let data = {};
        if (kind === 'cycle') data.self = data;
        if (kind === 'depth') for (let index = 0; index < 100; index++) data = { nested: data };
        if (kind === 'non-json') data.value = new Date(0);
        if (kind === 'oversized') data.value = 'x'.repeat(8 * 1024 * 1024 + 1);
        const before = fs.readFileSync(file()), beforeCommit = jest.fn(); service = newService({ beforeCommit });
        const args = operation === 'chat.save' ? { messages: [{ mes: 'Raw', opaque: data }], metadata: {} } : { messages: [{ message_id: 0, data }] };
        await expect(service.dispatch(operation, args, 'bad-json')).rejects.toMatchObject({ code: 'validation' });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(fs.readFileSync(file())).toEqual(before);
    });

    test.each([
        ['chat.save', { messages: [], metadata: [] }], ['chat.save', { messages: [], metadata: null }],
        ...[null, [], 'text', 1, false, new Date(0)].map(variables => ['chat.save', { messages: [], metadata: { variables } }]),
        ['chat.save', { messages: [], metadata: {}, force: true }], ['chat.save', { messages: [], metadata: {}, path: 'other' }],
        ['chat.save', { messages: [], metadata: {}, name: 'other' }], ['chat.save', { messages: [] }],
        ['chat.save', { messages: {}, metadata: {} }], ['chat.save', { messages: Array.from({ length: 10_001 }, () => ({ mes: '' })), metadata: {} }],
        ...[null, [], 'text', {}, { mes: 7 }, { mes: '', name: null }, { mes: '', is_user: 1 }, { mes: '', is_system: 'false' },
            { chat_metadata: {} }, { mes: '', chat_metadata: {} }].map(message => ['chat.save', { messages: [message], metadata: {} }]),
        ['chat.set', { messages: [{ message_id: 0, mes: 'not a modern field' }] }],
        ['chat.set', { messages: [{ message_id: 0, swipe_id: 1.5 }] }],
        ['chat.create', { messages: [{ role: 'invalid', message: 'invalid' }] }],
        ['chat.create', { messages: [{ role: 'user', message: 'invalid' }], options: { insert_at: 1.5 } }],
        ['chat.delete', { messageIds: ['0'] }], ['chat.rotate', { begin: 0, middle: 1, end: 3, options: { refresh: 'render' } }],
    ])('rejects malformed %s arguments without writes', async (operation, args) => {
        const before = fs.readFileSync(file());
        expect(await service.dispatch(operation, args, 'invalid')).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        expect(fs.readFileSync(file())).toEqual(before);
    });
});

describe('owner-bound native browser deprecated single-message writes', () => {
    test.each(['current', 0])('preserves no-swipes raw shape for swipe %s', async swipe_id => {
        const before = rows(), expected = structuredClone(before);
        expected[2].mes = 'Reader/Bot'; expected[2].variables = [{ edited: true }];
        const receipt = await service.dispatch('chat.set-legacy', { fieldValues: { message: '{{user}}/{{char}}', data: { edited: true }, ignored: { mes: 'never persist' } }, messageId: -2, options: { swipe_id } }, 'no-swipes');
        expect(receipt.result).toEqual({ fresh: true, requiresReview: true }); expect(rows()).toEqual(expected);
    });

    test('explicit zero without swipes leaves a different current index and mes intact for refresh none', async () => {
        const expected = rows(); expected[2].swipe_id = 1; writeChat(file(), expected); expected[2].variables = [{ edited: true }];
        expect((await service.dispatch('chat.set-legacy', { fieldValues: { message: 'Not visible', data: { edited: true } }, messageId: 1, options: { swipe_id: 0, refresh: 'none' } }, 'zero-hidden')).result).toEqual({ fresh: true, requiresReview: true });
        expect(rows()).toEqual(expected);
    });

    test('an existing identical target still saves and retires even with refresh none', async () => {
        const expected = rows();
        expect((await service.dispatch('chat.set-legacy', { fieldValues: 'First', messageId: 0, options: { refresh: 'none' } }, 'identical')).result).toEqual({ fresh: true, requiresReview: true }); expect(rows()).toEqual(expected);
        await expect(service.dispatch('chat.set-legacy', { fieldValues: 'Second call', messageId: 0 }, 'retired-identical')).rejects.toMatchObject({ code: 'conflict' });
    });

    test('raw header and unrelated JSONL bytes survive a legacy macro edit', async () => {
        const before = rows(), header = '  ' + JSON.stringify(before[0]) + '  \r\n', sibling = '\t' + JSON.stringify(before[2]) + '\r\n';
        fs.writeFileSync(file(), '\ufeff' + header + JSON.stringify(before[1]) + '\r\n\r\n' + sibling + JSON.stringify(before[3]) + '\n');
        await service.dispatch('chat.set-legacy', { fieldValues: '{{user}}', messageId: 0 }, 'raw-bytes');
        const expected = { ...before[1], mes: 'Reader', swipes: ['Reader', 'Alternate'] };
        expect(fs.readFileSync(file(), 'utf8')).toBe('\ufeff' + header + JSON.stringify(expected) + '\r\n\r\n' + sibling + JSON.stringify(before[3]) + '\n');
    });

    test.each(['none', 'display_current', 'display_and_render_current', 'all'])('keeps opaque swipe metadata and source display selection for refresh %s', async refresh => {
        const before = rows(); before[1].mes = 'Visible text independent from swipe'; before[1].extra.reasoning = 'Reasoning stays'; writeChat(file(), before);
        const expected = structuredClone(before);
        expected[1].swipes = ['First', 'Alternate', '', 'Reader']; expected[1].variables = [{ count: 1 }, { count: 2 }, {}, { third: true }];
        if (refresh !== 'none') { expected[1].swipe_id = 3; expected[1].mes = 'Reader'; }
        const receipt = await service.dispatch('chat.set-legacy', { fieldValues: { message: '{{user}}', data: { third: true } }, messageId: 0, options: { swipe_id: 3, refresh } }, 'expanded');
        expect(receipt.result).toEqual({ fresh: true, requiresReview: true }); expect(rows()).toEqual(expected);
        await expect(service.dispatch('chat.set-legacy', { fieldValues: 'Cannot continue', messageId: 0 }, 'retired')).rejects.toMatchObject({ code: 'conflict' });
    });

    test('current swipe edits do not normalize extra, reasoning, sibling variables or swipe_info', async () => {
        const expected = rows(); expected[1].swipe_id = 1; expected[1].mes = 'Alternate'; expected[1].extra.reasoning = 'Keep reasoning'; writeChat(file(), expected);
        expected[1].mes = 'New'; expected[1].swipes[1] = 'New';
        expect((await service.dispatch('chat.set-legacy', { fieldValues: 'New', messageId: 0, options: { refresh: 'none' } }, 'current')).result).toEqual({ fresh: true, requiresReview: true });
        expect(rows()).toEqual(expected);
    });

    test.each([0, 1, 3])('data-only fallback chooses existing target swipe or mes before expansion for swipe %s', async swipe_id => {
        const initial = rows(); initial[1].swipes[1] = '{{user}} alternate'; initial[1].mes = '{{char}} fallback'; writeChat(file(), initial);
        const expectedText = swipe_id === 0 ? 'First' : swipe_id === 1 ? 'Reader alternate' : 'Bot fallback';
        await service.dispatch('chat.set-legacy', { fieldValues: { data: { only: true } }, messageId: 0, options: { swipe_id } }, 'data-fallback');
        expect(rows()[1]).toEqual({ ...initial[1], mes: expectedText, swipe_id,
            swipes: swipe_id === 3 ? ['First', '{{user}} alternate', '', expectedText] : initial[1].swipes.map((value, index) => index === swipe_id ? expectedText : value),
            variables: swipe_id === 3 ? [{ count: 1 }, { count: 2 }, {}, { only: true }] : initial[1].variables.map((value, index) => index === swipe_id ? { only: true } : value) });
    });

    test.each(['none', 'display_current'])('new swipes on a no-swipes row use source blanks/variables for refresh %s', async refresh => {
        const expected = rows();
        Object.assign(expected[3], { swipes: ['Third', '', 'Third'], variables: [{}, {}, {}], swipe_id: refresh === 'none' ? 0 : 2 });
        await service.dispatch('chat.set-legacy', { fieldValues: {}, messageId: -1, options: { swipe_id: 2, refresh } }, 'new-swipes');
        expect(rows()).toEqual(expected);
    });

    test('full source macros expand once without regex and publish local effects with the row in one write', async () => {
        const settings = readSettings(session.directories);
        settings.oai_settings = { api_key: 'opaque-provider', vendor: { keep: true } };
        settings.extension_settings.regex = [{ id: 'forbidden-edit', scriptName: 'not used', findRegex: 'Reader', replaceString: 'WRONG', placement: [1, 2], runOnEdit: true, disabled: false }];
        settings.extension_settings.variables = { global: { retained: 'yes' } }; writeSettings(session.directories, settings);
        const target = file(), rename = fs.renameSync; let transcriptWrites = 0;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => { if (destination === target) transcriptWrites++; return rename(source, destination); });
        await service.dispatch('chat.set-legacy', { fieldValues: '{{setvar::local::saved}}{{setglobalvar::global::saved}}{{getvar::local}}/{{getglobalvar::global}}/{{user}}/{{char}}', messageId: 1 }, 'macros');
        expect(rows()[2].mes).toBe('saved/saved/Reader/Bot'); expect(rows()[2]).not.toHaveProperty('swipes');
        expect(rows()[0]).toEqual({ chat_metadata: { retained: true, variables: { local: 'saved' } }, vendorHeader: { untouched: true } });
        expect(readSettings(session.directories)).toMatchObject({ oai_settings: settings.oai_settings, extension_settings: { variables: { global: { retained: 'yes', global: 'saved' } }, regex: settings.extension_settings.regex } });
        expect(transcriptWrites).toBe(1);
    });

    test.each([false, true])('group macro context preserves headerless rows unless local effects require metadata (%s)', async local => {
        const initial = groupFixture();
        await service.dispatch('chat.set-legacy', { fieldValues: (local ? '{{setvar::groupLocal::yes}}' : '') + '{{user}}/{{char}}/{{group}}', messageId: 0 }, 'group-macros');
        const expected = [{ ...initial[0], mes: 'Reader//Bot' }, initial[1]];
        if (local) expected.unshift({ chat_metadata: { variables: { groupLocal: 'yes' } } });
        expect(rows()).toEqual(expected);
    });

    test('missing message is a no-publication no-op without macro effects or character lookup', async () => {
        const target = file(), before = fs.readFileSync(target), settings = fs.readFileSync(path.join(root, 'settings.json'));
        fs.unlinkSync(path.join(session.directories.characters, 'card.png'));
        const args = { fieldValues: '{{setvar::never::yes}}{{setglobalvar::never::yes}}', messageId: 999 };
        expect((await service.dispatch('chat.set-legacy', args, 'missing')).result).toEqual({ fresh: true, requiresReview: false });
        expect(fs.readFileSync(target)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect((await service.dispatch('chat.delete', { messageIds: [999] }, 'still-running')).result).toEqual({ fresh: true, requiresReview: false });
    });

    test.each(['raw-bytes', 'group-descriptor', 'owner', 'abort', 'generation', 'selection', 'Persona name', 'Persona avatar', 'globals', 'source-plan'])('fences legacy publication against late %s changes after native macro preparation', async kind => {
        if (kind === 'group-descriptor') groupFixture();
        const target = file(), before = fs.readFileSync(target); let generation, expectedSettings;
        service = newService({ async beforeCommit() {
            if (kind === 'raw-bytes') fs.appendFileSync(target, '\n');
            if (kind === 'group-descriptor') { const groupFile = path.join(session.directories.groups, 'group-a.json'); const group = JSON.parse(fs.readFileSync(groupFile, 'utf8')); group.name = 'Changed'; fs.writeFileSync(groupFile, JSON.stringify(group)); }
            if (kind === 'owner') stopOwner();
            if (kind === 'abort') controller.abort();
            if (kind === 'generation') generation = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'legacy-race', characterId: 'card', chatId: 'room', type: 'normal' }).record;
            if (kind === 'selection') selection = { ...selection, chatId: 'other' };
            const settings = readSettings(session.directories);
            if (kind === 'Persona name') settings.username = 'Changed';
            if (kind === 'Persona avatar') settings.user_avatar = 'changed.png';
            if (kind === 'globals') settings.extension_settings.variables = { global: { newer: 'keep' } };
            writeSettings(session.directories, settings); expectedSettings = fs.readFileSync(path.join(root, 'settings.json'));
            if (kind === 'source-plan') throw new ApiError(409, 'conflict', 'Reviewed source changed after macro preparation.');
        } });
        const pending = service.dispatch('chat.set-legacy', { fieldValues: '{{setvar::never::yes}}{{setglobalvar::never::yes}}edited', messageId: 0 }, `late-${kind}`);
        if (kind === 'owner') await expect(pending).rejects.toMatchObject({ code: 'unknown' }); else expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(target)).toEqual(kind === 'raw-bytes' ? Buffer.concat([before, Buffer.from('\n')]) : before);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(expectedSettings);
        if (generation) fail(generation, 'validation', 'Fixture completed.');
    });

    test.each(['transcript', 'group', 'selection', 'Persona', 'owner', 'generation'])('preparation remains effect-free when %s changes during character await', async kind => {
        if (kind === 'group') groupFixture();
        const target = file(), before = fs.readFileSync(target); let generation;
        const pending = service.dispatch('chat.set-legacy', { fieldValues: '{{setvar::never::yes}}{{setglobalvar::never::yes}}edited', messageId: 0 }, `await-${kind}`);
        if (kind === 'transcript') fs.appendFileSync(target, '\n');
        if (kind === 'group') { const groupFile = path.join(session.directories.groups, 'group-a.json'); const group = JSON.parse(fs.readFileSync(groupFile, 'utf8')); group.name = 'Changed'; fs.writeFileSync(groupFile, JSON.stringify(group)); }
        if (kind === 'selection') selection = { ...selection, chatId: 'other' };
        if (kind === 'Persona') { const settings = readSettings(session.directories); settings.username = 'Changed'; writeSettings(session.directories, settings); }
        if (kind === 'owner') stopOwner();
        if (kind === 'generation') generation = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'legacy-await', characterId: 'card', chatId: 'room', type: 'normal' }).record;
        const expectedSettings = fs.readFileSync(path.join(root, 'settings.json'));
        if (kind === 'owner') await expect(pending).rejects.toMatchObject({ code: 'unknown' }); else expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(target)).toEqual(kind === 'transcript' ? Buffer.concat([before, Buffer.from('\n')]) : before);
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(expectedSettings);
        if (generation) fail(generation, 'validation', 'Fixture completed.');
    });

    test.each(['swipe', 'output', 'metadata'])('rejects oversized %s before publishing any variables', async kind => {
        const initial = rows();
        if (kind !== 'swipe') { initial[3].opaque.padding = 'x'.repeat(7.5 * 1024 * 1024); writeChat(file(), initial); }
        const target = file(), before = fs.readFileSync(target), settings = fs.readFileSync(path.join(root, 'settings.json'));
        const message = '{{setglobalvar::never::yes}}' + (kind === 'output' ? 'y'.repeat(0.75 * 1024 * 1024) : kind === 'metadata' ? '{{setvar::never::' + 'y'.repeat(0.75 * 1024 * 1024) + '}}' : '{{setvar::never::yes}}edited');
        const receipt = await service.dispatch('chat.set-legacy', { fieldValues: message, messageId: 0, options: { swipe_id: kind === 'swipe' ? Number.MAX_SAFE_INTEGER : 'current' } }, `oversize-${kind}`);
        expect(receipt).toMatchObject({ error: { code: 'validation' } }); expect(fs.readFileSync(target)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test('pending and completed duplicates cannot replay variable increments', async () => {
        const entered = deferred(), release = deferred(), args = { fieldValues: '{{incvar::once}}{{incglobalvar::once}}edited', messageId: 0 };
        service = newService({ async beforeCommit() { entered.release(); await release.promise; } });
        const pending = service.dispatch('chat.set-legacy', args, 'once'); await entered.promise;
        expect(await service.dispatch('chat.set-legacy', args, 'once')).toMatchObject({ dispatchAuthorized: false, status: 'pending' });
        release.release(); expect((await pending).result).toEqual({ fresh: true, requiresReview: true });
        const after = fs.readFileSync(file()), settings = fs.readFileSync(path.join(root, 'settings.json')); service = newService();
        expect((await service.dispatch('chat.set-legacy', args, 'once')).result).toEqual({ fresh: false, requiresReview: true });
        expect(fs.readFileSync(file())).toEqual(after); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        expect(rows()[0].chat_metadata.variables.once).toBe(1); expect(readSettings(session.directories).extension_settings.variables.global.once).toBe(1);
    });

    test.each(['global', 'transcript', 'receipt'])('uncertain %s write never authorizes macro replay', async kind => {
        const target = file(), journal = ledgerFile(), settingsFile = path.join(root, 'settings.json'), rename = fs.renameSync;
        const args = { fieldValues: '{{incvar::once}}{{incglobalvar::once}}edited', messageId: 0 }; let fired = false;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (!fired && kind === 'receipt' && destination === journal && rows()[1].mes !== 'First') { fired = true; throw Object.assign(new Error('Receipt failure'), { code: 'EIO' }); }
            const result = rename(source, destination);
            if (!fired && destination === (kind === 'global' ? settingsFile : kind === 'transcript' ? target : '')) { fired = true; throw Object.assign(new Error('Post-commit failure'), { code: 'EIO' }); }
            return result;
        });
        const pending = service.dispatch('chat.set-legacy', args, 'uncertain');
        if (kind === 'receipt') await expect(pending).rejects.toMatchObject({ code: 'unknown' }); else expect(await pending).toMatchObject({ error: { code: 'unknown' } });
        const after = fs.readFileSync(target), settings = fs.readFileSync(settingsFile); service = newService();
        if (kind === 'receipt') await expect(service.dispatch('chat.set-legacy', args, 'uncertain')).rejects.toMatchObject({ code: 'conflict' });
        else expect(await service.dispatch('chat.set-legacy', args, 'uncertain')).toMatchObject({ dispatchAuthorized: false, error: { code: 'unknown' } });
        expect(fs.readFileSync(target)).toEqual(after); expect(fs.readFileSync(settingsFile)).toEqual(settings);
    });

    test('source-plan approval is checked after character and macro worker awaits', async () => {
        const before = fs.readFileSync(file()), settings = fs.readFileSync(path.join(root, 'settings.json')); let approved = true, checked = false;
        service = newService({ async beforeCommit() { checked = true; if (!approved) throw new ApiError(409, 'conflict', 'Reviewed source changed while native preparation awaited.'); } });
        const pending = service.dispatch('chat.set-legacy', { fieldValues: '{{setvar::never::yes}}{{setglobalvar::never::yes}}edited', messageId: 0 }, 'source-plan-after-await'); approved = false;
        expect(await pending).toMatchObject({ error: { code: 'conflict' } }); expect(checked).toBe(true);
        expect(fs.readFileSync(file())).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test('unrelated late provider and opaque settings survive global macro publication', async () => {
        service = newService({ async beforeCommit() { const settings = readSettings(session.directories); settings.oai_settings.custom_url = 'https://late-provider.invalid'; settings.opaque_vendor = { retained: true }; writeSettings(session.directories, settings); } });
        expect((await service.dispatch('chat.set-legacy', { fieldValues: '{{setglobalvar::saved::yes}}edited', messageId: 0 }, 'merge-settings')).result).toEqual({ fresh: true, requiresReview: true });
        expect(readSettings(session.directories)).toMatchObject({ oai_settings: { custom_url: 'https://late-provider.invalid' }, opaque_vendor: { retained: true }, extension_settings: { variables: { global: { saved: 'yes' } } } });
    });

    test('an already unknown legacy receipt never starts macro preparation', async () => {
        const args = { fieldValues: '{{incglobalvar::never}}edited', messageId: 0 }, before = fs.readFileSync(file()), settings = fs.readFileSync(path.join(root, 'settings.json'));
        admitBrowserExecutionOperation(session, identity, { requestId: 'legacy-unknown', operation: 'chat.set-legacy', args });
        const ledger = JSON.parse(fs.readFileSync(ledgerFile(), 'utf8')); Object.values(ledger.requests)[0].status = 'unknown'; fs.writeFileSync(ledgerFile(), JSON.stringify(ledger));
        const beforeCommit = jest.fn(); service = newService({ beforeCommit });
        expect(await service.dispatch('chat.set-legacy', args, 'legacy-unknown')).toEqual({ dispatchAuthorized: false, status: 'unknown' });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(fs.readFileSync(file())).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test.each(['owner', 'data', 'selection', 'missing-chat'])('denies missing %s authority before legacy macro effects', async kind => {
        const target = file(), before = fs.readFileSync(target), settings = fs.readFileSync(path.join(root, 'settings.json'));
        stopOwner();
        if (kind !== 'owner') { if (kind === 'selection') selection = {}; if (kind === 'missing-chat') selection = { characterId: 'card', chatId: 'missing' }; approvedOwner(kind === 'data' ? ['dom'] : ['dom', 'data']); service = newService(); }
        const pending = service.dispatch('chat.set-legacy', { fieldValues: '{{setvar::never::yes}}{{setglobalvar::never::yes}}edited', messageId: 0 }, 'unauthorized');
        if (kind === 'owner' || kind === 'data') await expect(pending).rejects.toMatchObject({ code: kind === 'data' ? 'confirmation_required' : 'conflict' });
        else expect(await pending).toMatchObject({ error: { code: kind === 'selection' ? 'conflict' : 'not_found' } });
        expect(fs.readFileSync(target)).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test.each(['cycle', 'depth', 'non-json', 'oversized'])('unknown source-ignored fields still require bounded %s JSON', async kind => {
        let ignored = {}; if (kind === 'cycle') ignored.self = ignored; if (kind === 'depth') for (let index = 0; index < 100; index++) ignored = { nested: ignored }; if (kind === 'non-json') ignored.value = new Date(0); if (kind === 'oversized') ignored.value = 'x'.repeat(8 * 1024 * 1024 + 1);
        const before = fs.readFileSync(file()), settings = fs.readFileSync(path.join(root, 'settings.json')), beforeCommit = jest.fn(); service = newService({ beforeCommit });
        await expect(service.dispatch('chat.set-legacy', { fieldValues: { message: '{{setglobalvar::never::yes}}edited', ignored }, messageId: 0 }, 'unbounded-unknown')).rejects.toMatchObject({ code: 'validation' });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(fs.readFileSync(file())).toEqual(before); expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
    });

    test.each([
        { fieldValues: {}, messageId: 0, extra: true }, { fieldValues: [], messageId: 0 }, { fieldValues: { message: 1 }, messageId: 0 },
        { fieldValues: { data: [] }, messageId: 0 }, { fieldValues: '', messageId: 1.5 },
        { fieldValues: '', messageId: 0, options: { swipe_id: -1 } }, { fieldValues: '', messageId: 0, options: { swipe_id: 1.5 } },
        { fieldValues: '', messageId: 0, options: { refresh: 'affected' } }, { fieldValues: '', messageId: 0, options: { refresh: 'display' } },
    ])('strictly validates legacy envelopes without publication: %j', async args => {
        const before = fs.readFileSync(file()); expect(await service.dispatch('chat.set-legacy', args, 'invalid')).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } }); expect(fs.readFileSync(file())).toEqual(before);
    });
});

describe('owner-bound source raw chat imports', () => {
    const content = () => [
        { chat_metadata: { retained: true }, vendorHeader: { opaque: true } },
        { name: 'Opaque speaker', mes: '{{user}} {{random::a::b}} remains literal', swipes: ['one', 'two'], swipe_id: 1, extra: { retained: ['value'] } },
        { vendorRow: { unrecognized: true } },
    ].map(row => JSON.stringify(row)).join('\n');
    const args = (name = 'archive.jsonl') => ({ name, content: content() });
    const target = (name = 'archive') => resolveChatPath(session, 'card', name);

    test('creates an opaque normalized transcript with data-only consent and never selects or replaces it', async () => {
        stopOwner(); approvedOwner(['data']); service = newService();
        const selected = { ...selection }, before = fs.readFileSync(file());
        expect((await service.dispatch('chat.import', args('archive.JSONL'), 'raw-import')).result).toEqual({ fresh: true, requiresReview: true });
        expect(fs.readFileSync(target(), 'utf8')).toBe(content());
        expect(selection).toEqual(selected); expect(fs.readFileSync(file())).toEqual(before);
        await expect(service.dispatch('chat.delete', { messageIds: [0] }, 'after-import')).rejects.toMatchObject({ code: 'conflict' });
        service = newService();
        expect(await service.dispatch('chat.import', args('room'), 'collision')).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(file())).toEqual(before);
    });

    test.each(['missing-card', 'group', 'no-selection', 'no-data'])('requires explicit selected character and data approval: %s', async kind => {
        const before = fs.readFileSync(file());
        if (kind === 'missing-card') fs.unlinkSync(path.join(session.directories.characters, 'card.png'));
        if (kind === 'group') groupFixture();
        if (kind === 'no-selection') {
            stopOwner(); selection = {}; approvedOwner(); service = newService();
        }
        if (kind === 'no-data') { stopOwner(); approvedOwner(['dom']); service = newService(); }
        const pending = service.dispatch('chat.import', args(), kind);
        if (kind === 'no-data') await expect(pending).rejects.toMatchObject({ code: 'confirmation_required' });
        else expect(await pending).toMatchObject({ error: { code: kind === 'missing-card' ? 'not_found' : 'conflict' } });
        expect(fs.existsSync(target())).toBe(false);
        expect(fs.readFileSync(resolveChatPath(session, 'card', 'room'))).toEqual(before);
    });

    test.each([
        {}, { name: 'archive' }, { name: 'archive', content: {} }, { name: 7, content: '' },
        { name: 'archive', content: '', options: {} }, { name: 'archive', content: '', characterId: 'card' },
    ])('strictly validates the two-string wire envelope: %j', async input => {
        const beforeCommit = jest.fn(); service = newService({ beforeCommit });
        expect(await service.dispatch('chat.import', input, 'invalid-wire')).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(fs.existsSync(target())).toBe(false);
    });

    test.each(['', '../escape', 'dir/name', 'dir\\name', 'CON', 'archive.', 'archive ', ' space', '..jsonl'])('rejects unsafe create-only name %j', async name => {
        expect(await service.dispatch('chat.import', args(name), 'bad-name')).toMatchObject({ error: { code: 'validation' } });
        expect(fs.existsSync(target())).toBe(false);
    });

    test.each([
        '', '{"mes":"headerless"}', '{"chat_metadata":[]}', '{"chat_metadata":{},"mes":"bad header"}',
        '{"chat_metadata":{}}\n[]', '{"chat_metadata":{}}\n{', '{"chat_metadata":{}}\n\n{"mes":"blank"}',
        '{"chat_metadata":{}}\r{"mes":"bare CR"}', '{"chat_metadata":{}}\n{"chat_metadata":{}}',
        '{"chat_metadata":{}}\n{"mes":"\ud800"}',
    ])('rejects malformed or ambiguous JSONL without publishing: %j', async input => {
        expect(await service.dispatch('chat.import', { name: 'archive', content: input }, 'bad-jsonl')).toMatchObject({ error: { code: 'validation' } });
        expect(fs.existsSync(target())).toBe(false);
    });

    test('bounds row count and accepts exactly 10000 opaque rows with CRLF', async () => {
        const rows = Array(10_000).fill('{"mes":"{{user}}"}');
        const valid = '{"chat_metadata":{}}\r\n' + rows.join('\r\n') + '\r\n';
        expect((await service.dispatch('chat.import', { name: 'archive', content: valid }, 'row-limit')).result).toEqual({ fresh: true, requiresReview: true });
        expect(fs.readFileSync(target(), 'utf8')).toBe('{"chat_metadata":{}}\n' + rows.join('\n'));
        service = newService();
        expect(await service.dispatch('chat.import', { name: 'overflow', content: valid + '{"mes":"one too many"}' }, 'row-overflow')).toMatchObject({ error: { code: 'validation' } });
        expect(fs.existsSync(target('overflow'))).toBe(false);
    });

    test('rejects oversized UTF-8 before admission without an import effect', async () => {
        await expect(service.dispatch('chat.import', { name: 'archive', content: '雪'.repeat(3 * 1024 * 1024) }, 'byte-limit')).rejects.toMatchObject({ code: 'validation' });
        expect(fs.existsSync(target())).toBe(false);
    });

    test('prepares after durable admission but creates no directory before the whole-plan await', async () => {
        const freshCard = path.join(session.directories.characters, 'fresh.png');
        fs.copyFileSync(path.join(session.directories.characters, 'card.png'), freshCard);
        stopOwner(); selection = { characterId: 'fresh' }; approvedOwner();
        const directory = path.join(session.directories.chats, 'fresh'), entered = deferred(), release = deferred();
        service = newService({ async beforeCommit() {
            expect(fs.existsSync(directory)).toBe(false);
            entered.release(); await release.promise;
            throw new ApiError(409, 'conflict', 'Reviewed source changed after character preparation.');
        } });
        const pending = service.dispatch('chat.import', args(), 'effect-free');
        const ledger = JSON.parse(fs.readFileSync(ledgerFile(), 'utf8'));
        expect(Object.values(ledger.requests)).toEqual([expect.objectContaining({ operation: 'chat.import', status: 'pending' })]);
        expect(fs.existsSync(directory)).toBe(false);
        await entered.promise; expect(fs.existsSync(directory)).toBe(false); release.release();
        expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.existsSync(directory)).toBe(false);
    });

    test.each(['source', 'abort'])('rechecks %s invalidation during the character-read await before any import effects', async kind => {
        let reviewed = true;
        const beforeCommit = jest.fn(async () => { if (!reviewed) throw new ApiError(409, 'conflict', 'Reviewed source changed during character lookup.'); });
        service = newService({ beforeCommit });
        const pending = service.dispatch('chat.import', args(), `character-await-${kind}`);
        if (kind === 'source') reviewed = false; else controller.abort();
        expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.existsSync(target())).toBe(false);
        if (kind === 'source') expect(beforeCommit).toHaveBeenCalledTimes(1);
        else expect(beforeCommit).not.toHaveBeenCalled();
    });

    test.each(['character-await', 'plan-await'])('fences card revision changes across %s', async phase => {
        const cardFile = path.join(session.directories.characters, 'card.png');
        const change = () => fs.appendFileSync(cardFile, ' ');
        if (phase === 'plan-await') service = newService({ async beforeCommit() { change(); } });
        const pending = service.dispatch('chat.import', args(), `card-drift-${phase}`);
        if (phase === 'character-await') change();
        expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.existsSync(target())).toBe(false);
    });

    test.each(['source', 'abort', 'selection', 'generation', 'target', 'directory'])('fences %s changes at the whole-plan await', async kind => {
        let generation;
        const foreign = 'Foreign transcript bytes', directory = path.dirname(target());
        service = newService({ async beforeCommit() {
            if (kind === 'source') throw new ApiError(409, 'conflict', 'Reviewed source changed.');
            if (kind === 'abort') controller.abort();
            if (kind === 'selection') selection = { ...selection, chatId: 'other' };
            if (kind === 'generation') generation = createGeneration({ handle: session.handle, directories: session.directories, clientRequestId: 'raw-import-busy', characterId: 'card', chatId: 'archive', type: 'normal' }).record;
            if (kind === 'target') fs.writeFileSync(target(), foreign);
            if (kind === 'directory') {
                fs.renameSync(directory, `${directory}-original`);
                const outside = path.join(root, 'outside-chats'); fs.mkdirSync(outside);
                fs.symlinkSync(outside, directory, 'junction');
            }
        } });
        expect(await service.dispatch('chat.import', args(), `fence-${kind}`)).toMatchObject({ error: { code: kind === 'directory' ? 'storage' : 'conflict' } });
        if (kind === 'target') expect(fs.readFileSync(target(), 'utf8')).toBe(foreign);
        else expect(fs.existsSync(target())).toBe(false);
        if (generation) fail(generation, 'validation', 'Fixture completed.');
    });

    test('durable pending and completed duplicates cannot prepare or publish twice', async () => {
        const entered = deferred(), release = deferred(), beforeCommit = jest.fn(async () => { entered.release(); await release.promise; });
        service = newService({ beforeCommit });
        const pending = service.dispatch('chat.import', args(), 'one-import'); await entered.promise;
        expect(await service.dispatch('chat.import', args(), 'one-import')).toMatchObject({ dispatchAuthorized: false, status: 'pending' });
        await expect(service.dispatch('chat.import', args('different'), 'one-import')).rejects.toMatchObject({ code: 'conflict' });
        release.release(); expect((await pending).result).toEqual({ fresh: true, requiresReview: true });
        const after = fs.readFileSync(target()), stamp = fs.statSync(target(), { bigint: true }); service = newService();
        expect((await service.dispatch('chat.import', args(), 'one-import')).result).toEqual({ fresh: false, requiresReview: true });
        expect(beforeCommit).toHaveBeenCalledTimes(1); expect(fs.readFileSync(target())).toEqual(after);
        expect(fs.statSync(target(), { bigint: true }).mtimeNs).toBe(stamp.mtimeNs);
    });

    test('unknown durable imports are observed without preparation or replay', async () => {
        admitBrowserExecutionOperation(session, identity, { requestId: 'unknown-import', operation: 'chat.import', args: args() });
        const ledger = JSON.parse(fs.readFileSync(ledgerFile(), 'utf8'));
        Object.values(ledger.requests)[0].status = 'unknown'; fs.writeFileSync(ledgerFile(), JSON.stringify(ledger));
        const beforeCommit = jest.fn(); service = newService({ beforeCommit });
        expect(await service.dispatch('chat.import', args(), 'unknown-import')).toEqual({ dispatchAuthorized: false, status: 'unknown' });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(fs.existsSync(target())).toBe(false);
    });

    test('uncertain exclusive publication remains unknown and never replays', async () => {
        const open = fs.openSync.bind(fs);
        jest.spyOn(fs, 'openSync').mockImplementation((name, flags, mode) => {
            if (name === target() && flags === 'wx') {
                const descriptor = open(name, flags, mode); fs.writeFileSync(descriptor, 'Competing writer'); fs.closeSync(descriptor);
                throw Object.assign(new Error('Uncertain exclusive publication'), { code: 'EIO' });
            }
            return open(name, flags, mode);
        });
        expect(await service.dispatch('chat.import', args(), 'uncertain-import')).toMatchObject({ error: { code: 'unknown' } });
        expect(fs.readFileSync(target(), 'utf8')).toBe('Competing writer'); service = newService();
        expect(await service.dispatch('chat.import', args(), 'uncertain-import')).toMatchObject({ dispatchAuthorized: false, error: { code: 'unknown' } });
        expect(fs.readFileSync(target(), 'utf8')).toBe('Competing writer');
    });

    test('failed terminal receipts after import cannot authorize continuation or replay', async () => {
        const rename = fs.renameSync, journal = ledgerFile();
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === journal && fs.existsSync(target())) throw Object.assign(new Error('Receipt failure'), { code: 'EIO' });
            return rename(source, destination);
        });
        await expect(service.dispatch('chat.import', args(), 'receipt-import')).rejects.toMatchObject({ code: 'unknown' });
        expect(fs.readFileSync(target(), 'utf8')).toBe(content()); service = newService();
        await expect(service.dispatch('chat.import', args(), 'receipt-import')).rejects.toMatchObject({ code: 'conflict' });
        expect(fs.readFileSync(target(), 'utf8')).toBe(content());
    });

    test('durable admission failure cannot read the character or prepare an import', async () => {
        const read = fs.readFileSync, rename = fs.renameSync, cardReads = jest.fn(), beforeCommit = jest.fn(), journal = ledgerFile();
        service = newService({ beforeCommit });
        jest.spyOn(fs, 'readFileSync').mockImplementation((name, ...options) => { if (name === path.join(session.directories.characters, 'card.png')) cardReads(); return read(name, ...options); });
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === journal) throw Object.assign(new Error('Admission failure'), { code: 'EIO' });
            return rename(source, destination);
        });
        await expect(service.dispatch('chat.import', args(), 'admission-import')).rejects.toMatchObject({ code: 'storage' });
        expect(cardReads).not.toHaveBeenCalled(); expect(beforeCommit).not.toHaveBeenCalled(); expect(fs.existsSync(target())).toBe(false);
    });
});
