import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { createChat, readCharacterSync, readSettings, resolveChatPath, writeChat, writeSettings } from '../dist/src/headless/session.js';
import { saveCharacter } from '../dist/src/headless/character-management.js';
import { ApiError } from '../dist/src/headless/contract.js';
import { getWorldBook, saveWorldBook } from '../dist/src/headless/world-info-management.js';
import { createBrowserWorldbookService } from '../dist/src/headless/tavern-helper-browser-worldbook.js';
import { admitBrowserExecution, readBrowserExecutionGrant, saveBrowserExecutionGrant, stopBrowserExecution } from '../dist/src/headless/tavern-helper-browser-owner.js';
import { clearGenerations, createGeneration, fail } from '../dist/src/headless/generation-store.js';

let root, session, selection, owner, identity, controller, service, previousDataRoot;
const bookFile = name => path.join(session.directories.worlds, `${name}.json`);
const settingsFile = () => path.join(root, 'settings.json');
function newService(overrides = {}) {
    return createBrowserWorldbookService({ session, identity, selection: { ...selection }, selectionNow: () => selection,
        signal: controller.signal, assertActive() {}, async beforeCommit() {}, ...overrides });
}
function admit(capabilities = ['dom', 'data']) {
    const plan = { bundleDigest: crypto.createHash('sha256').update('bindings').digest('hex'), bridgeVersion: 'browser-v11', selection, scripts: [] };
    const grant = saveBrowserExecutionGrant(session, { expectedRevision: readBrowserExecutionGrant(session).revision, confirmExecution: true, capabilities, plan });
    owner = admitBrowserExecution(session, { admissionId: crypto.randomUUID(), expectedGrantRevision: grant.revision, plan }).owner;
    identity = { ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision };
    service = newService();
}
function stop() { stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true }); }
function settings(change) { const value = readSettings(session.directories); change(value); writeSettings(session.directories, value); }
const inspect = async scope => (await service.dispatch('worldbooks.bindings.inspect', { scope }, crypto.randomUUID())).result;
const mutate = (args, requestId = crypto.randomUUID()) => service.dispatch('worldbooks.bindings.mutate', args, requestId);
async function character(card = {}) {
    stop();
    await saveCharacter(session, { characterId: 'Ada', card: { spec: 'chara_card_v3', spec_version: '3.0', opaqueCard: { keep: true }, data: { name: 'Ada', description: '', extensions: { opaque: { keep: true } }, ...card } } });
    selection = { characterId: 'Ada' }; admit();
}
async function chat({ group = false, headerless = false } = {}) {
    if (!group) {
        await character(); stop();
        createChat(session, 'Ada', 'chat-one', 'Hello', 'Ada');
        selection = { characterId: 'Ada', chatId: 'chat-one' };
    } else {
        stop(); selection = { groupId: 'Group', chatId: 'shared-chat' };
        fs.writeFileSync(path.join(session.directories.groups, 'Group.json'), JSON.stringify({ name: 'Group', members: [], chats: ['shared-chat'], chat_id: 'shared-chat', opaque: { keep: true } }));
    }
    const file = group ? path.join(session.directories.groupChats, 'shared-chat.jsonl') : resolveChatPath(session, 'Ada', 'chat-one');
    const rows = [{ name: 'Ada', is_user: false, mes: 'Keep message', opaque: { preserve: true } }];
    if (!headerless) rows.unshift({ chat_metadata: { opaque: { keep: true } }, vendorHeader: true });
    const raw = '\ufeff' + rows.map(row => JSON.stringify(row)).join('\r\n') + '\r\n\r\n';
    fs.writeFileSync(file, raw); admit();
    return { file, rows, raw };
}
beforeEach(() => {
    previousDataRoot = globalThis.DATA_ROOT; delete globalThis.DATA_ROOT;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-worldbook-bindings-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { username: 'Reader', extension_settings: {}, opaque: { settings: true }, world_info_settings: { world_info_budget: 37, world_info_budget_cap: 812, world_info_overflow_alert: true, vendor: { keep: true }, world_info: { globalSelect: [], charLore: [] } } });
    session = { handle: 'native-worldbook-bindings', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
    for (const name of ['One', 'Two', 'Three']) saveWorldBook(session, name, { expectedRevision: null, book: { entries: {} } });
    selection = {}; controller = new AbortController(); admit();
});
afterEach(() => {
    controller.abort(); jest.restoreAllMocks(); clearGenerations();
    if (previousDataRoot === undefined) delete globalThis.DATA_ROOT; else globalThis.DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
});

describe('modern browser Worldbook binding plans', () => {
    test('global replacement preserves opaque settings, budgets and duplicate character rows without requiring a target', async () => {
        const rows = [{ name: 'Ada', extraBooks: ['Two'], vendor: 1 }, { name: 'Ada', extraBooks: ['Three'], vendor: 2 }];
        settings(value => { value.world_info_settings.world_info.charLore = rows; });
        const before = readSettings(session.directories), snapshot = await inspect('global');
        expect(snapshot).toEqual({ scope: 'global', revision: expect.any(String), value: [] });
        expect((await mutate({ scope: 'global', method: 'bind', expectedRevision: snapshot.revision, value: ['One'] })).result).toEqual({ fresh: true, requiresReview: true });
        const after = readSettings(session.directories);
        expect(after).toEqual({ ...before, world_info_settings: { ...before.world_info_settings, world_info: { ...before.world_info_settings.world_info, globalSelect: ['One'] } } });
        await expect(inspect('global')).rejects.toMatchObject({ code: 'conflict' });
    });
    test('primary and additional publication preserves the raw card schema and first matching duplicate-row semantics', async () => {
        await character({ extensions: { world: 'One', opaque: { keep: true } }, character_book: { entries: [{ content: 'Embedded' }] } });
        settings(value => { value.world_info_settings.world_info.charLore = [{ name: 'Ada', extraBooks: ['One'], vendor: 1 }, { name: 'Ada', extraBooks: ['Three'], vendor: 2 }]; });
        const snapshot = await inspect('character');
        expect(snapshot.value).toEqual({ primary: 'One', additional: ['One'] });
        expect((await mutate({ scope: 'character', method: 'bind', expectedRevision: snapshot.revision, value: { primary: 'Two', additional: ['Two'] } })).result).toEqual({ fresh: true, requiresReview: true });
        const saved = readCharacterSync(session, 'Ada').raw;
        expect(saved).toMatchObject({ spec: 'chara_card_v3', spec_version: '3.0', opaqueCard: { keep: true }, data: { extensions: { world: 'Two', opaque: { keep: true } }, character_book: { entries: [{ content: 'Embedded' }] } } });
        expect(readSettings(session.directories).world_info_settings.world_info.charLore).toEqual([{ name: 'Ada', extraBooks: ['Two'], vendor: 1 }, { name: 'Ada', extraBooks: ['Three'], vendor: 2 }]);
    });
    test('unlinking primary removes an embedded book only if a primary existed and removes only the first additional row', async () => {
        await character({ extensions: { world: 'One' }, character_book: { entries: [] } });
        settings(value => { value.world_info_settings.world_info.charLore = [{ name: 'Ada', extraBooks: ['One'] }, { name: 'Ada', extraBooks: ['Two'], opaque: true }]; });
        const snapshot = await inspect('character');
        expect((await mutate({ scope: 'character', method: 'bind', expectedRevision: snapshot.revision, value: { primary: null, additional: [] } })).result).toEqual({ fresh: true, requiresReview: true });
        expect(readCharacterSync(session, 'Ada').raw.data).not.toHaveProperty('character_book');
        expect(readCharacterSync(session, 'Ada').raw.data.extensions).not.toHaveProperty('world');
        expect(readSettings(session.directories).world_info_settings.world_info.charLore).toEqual([{ name: 'Ada', extraBooks: ['Two'], opaque: true }]);
    });
    test('an empty first additional row is still removed without touching a later duplicate', async () => {
        await character();
        settings(value => { value.world_info_settings.world_info.charLore = [{ name: 'Ada', extraBooks: [], vendor: 'first' }, { name: 'Ada', extraBooks: ['Two'], vendor: 'second' }]; });
        const snapshot = await inspect('character');
        expect(snapshot.value.additional).toEqual([]);
        expect((await mutate({ scope: 'character', method: 'bind', expectedRevision: snapshot.revision, value: { additional: [] } })).result).toEqual({ fresh: true, requiresReview: true });
        expect(readSettings(session.directories).world_info_settings.world_info.charLore).toEqual([{ name: 'Ada', extraBooks: ['Two'], vendor: 'second' }]);
    });
    test.each(['missing', 'corrupt'])('inspection rejects %s saved global selections without erasing settings', async kind => {
        settings(value => { value.world_info_settings.world_info.globalSelect = ['Bad']; });
        if (kind === 'corrupt') fs.writeFileSync(bookFile('Bad'), '{');
        const before = fs.readFileSync(settingsFile());
        await expect(inspect('global')).rejects.toMatchObject({ code: kind === 'missing' ? 'not_found' : 'storage' });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('a dangling chat binding cannot be rebound to another missing book', async () => {
        const fixture = await chat();
        writeChat(fixture.file, [{ chat_metadata: { world_info: 'Missing' } }, fixture.rows.at(-1)]);
        const before = fs.readFileSync(fixture.file), snapshot = await inspect('chat');
        expect(await mutate({ scope: 'chat', method: 'bind', expectedRevision: snapshot.revision, value: 'Also missing' })).toMatchObject({ error: { code: 'not_found' } });
        expect(fs.readFileSync(fixture.file)).toEqual(before);
    });
    test('corrupt referenced chat books do not become getOrCreate fallbacks', async () => {
        const fixture = await chat();
        writeChat(fixture.file, [{ chat_metadata: { world_info: 'Bad' } }, fixture.rows.at(-1)]);
        fs.writeFileSync(bookFile('Bad'), '{');
        const before = fs.readFileSync(fixture.file);
        await expect(inspect('chat')).rejects.toMatchObject({ code: 'storage' });
        expect(fs.readFileSync(fixture.file)).toEqual(before);
    });
    test('source-plan loss between book and binding publication retains the book and reports unknown', async () => {
        const fixture = await chat(), snapshot = await inspect('chat'), before = fs.readFileSync(fixture.file);
        service = newService({ async beforeCommit() { if (fs.existsSync(bookFile('Interrupted'))) throw new ApiError(409, 'conflict', 'Source changed after the first publication'); } });
        const args = { scope: 'chat', method: 'getOrCreate', expectedRevision: snapshot.revision, name: 'Interrupted' };
        expect(await mutate(args, 'between-writes')).toMatchObject({ error: { code: 'unknown' } });
        expect(getWorldBook(session, 'Interrupted').book).toEqual({ entries: {} });
        expect(fs.readFileSync(fixture.file)).toEqual(before);
        service = newService(); expect(await mutate(args, 'between-writes')).toMatchObject({ dispatchAuthorized: false, error: { code: 'unknown' } });
    });
    test('an unresolved generation on a shared group chat prevents book creation', async () => {
        const fixture = await chat({ group: true, headerless: true }), snapshot = await inspect('chat'), before = fs.readFileSync(fixture.file);
        const { record } = createGeneration({ handle: session.handle, clientRequestId: crypto.randomUUID(), characterId: 'OtherGroup', chatId: selection.chatId, type: 'normal', directories: session.directories, targetKind: 'group' });
        fail(record, 'unknown', 'Unresolved group publication');
        expect(await mutate({ scope: 'chat', method: 'getOrCreate', expectedRevision: snapshot.revision, name: 'Blocked' })).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.existsSync(bookFile('Blocked'))).toBe(false);
        expect(fs.readFileSync(fixture.file)).toEqual(before);
    });
    test('opaque card changes invalidate a binding revision even when primary and additional stay unchanged', async () => {
        await character(); const snapshot = await inspect('character'), current = readCharacterSync(session, 'Ada');
        current.raw.opaqueCard.external = true;
        await saveCharacter(session, { characterId: 'Ada', card: current.raw, expectedRevision: current.revision, create: false });
        const file = path.join(session.directories.characters, 'Ada.png'), before = fs.readFileSync(file);
        expect(await mutate({ scope: 'character', method: 'bind', expectedRevision: snapshot.revision, value: {} })).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(file)).toEqual(before);
    });
    test('partial character no-op preserves unbound embedded data and keeps the realm usable', async () => {
        await character({ character_book: { opaque: true } });
        const snapshot = await inspect('character'), before = fs.readFileSync(path.join(session.directories.characters, 'Ada.png'));
        expect((await mutate({ scope: 'character', method: 'bind', expectedRevision: snapshot.revision, value: { primary: null } })).result).toEqual({ fresh: true, requiresReview: false });
        expect((await inspect('character')).value).toEqual({ primary: null, additional: [] });
        expect(fs.readFileSync(path.join(session.directories.characters, 'Ada.png'))).toEqual(before);
        expect(readCharacterSync(session, 'Ada').raw.data.character_book).toEqual({ opaque: true });
    });
    test.each(['global', 'character', 'chat'])('%s no-op binding has no writes and leaves synchronous consumers usable', async scope => {
        if (scope === 'character') await character();
        if (scope === 'chat') await chat();
        const snapshot = await inspect(scope), before = fs.readFileSync(settingsFile());
        expect((await mutate({ scope, method: 'bind', expectedRevision: snapshot.revision, value: snapshot.value })).result).toEqual({ fresh: true, requiresReview: false });
        expect((await inspect(scope)).revision).toBe(snapshot.revision);
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each([false, true])('chat binding preserves exact message bytes and opaque headers for group=%s', async group => {
        const fixture = await chat({ group, headerless: group }), snapshot = await inspect('chat');
        expect(snapshot.value).toBeNull();
        expect(fs.readFileSync(fixture.file, 'utf8')).toBe(fixture.raw);
        expect((await mutate({ scope: 'chat', method: 'bind', expectedRevision: snapshot.revision, value: 'One' })).result).toEqual({ fresh: true, requiresReview: true });
        const raw = fs.readFileSync(fixture.file, 'utf8');
        expect(raw).toContain(JSON.stringify(fixture.rows.at(-1)) + '\r\n\r\n');
        const rows = raw.replace(/^\ufeff/, '').split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
        expect(rows[0]).toEqual(group ? { chat_metadata: { world_info: 'One' } } : { ...fixture.rows[0], chat_metadata: { ...fixture.rows[0].chat_metadata, world_info: 'One' } });
    });
    test('clearing a headerless group is a no-op and does not fabricate metadata', async () => {
        const fixture = await chat({ group: true, headerless: true }), snapshot = await inspect('chat');
        expect((await mutate({ scope: 'chat', method: 'bind', expectedRevision: snapshot.revision, value: null })).result).toEqual({ fresh: true, requiresReview: false });
        expect(fs.readFileSync(fixture.file, 'utf8')).toBe(fixture.raw);
    });
    test.each([false, true])('getOrCreate publishes an empty native book and binding with explicit=%s', async explicit => {
        const fixture = await chat(), snapshot = await inspect('chat'), name = explicit ? 'Explicit Name' : 'Chat_Book_chat_one';
        expect((await mutate({ scope: 'chat', method: 'getOrCreate', expectedRevision: snapshot.revision, ...(explicit ? { name } : {}) })).result).toEqual({ fresh: true, requiresReview: true, value: name });
        expect(getWorldBook(session, name).book).toEqual({ entries: {} });
        expect(JSON.parse(fs.readFileSync(fixture.file, 'utf8').replace(/^\ufeff/, '').split('\n')[0]).chat_metadata.world_info).toBe(name);
        service = newService(); const next = await inspect('chat'), before = fs.readFileSync(fixture.file);
        expect((await mutate({ scope: 'chat', method: 'getOrCreate', expectedRevision: next.revision, name: 'Ignored existing binding' })).result).toEqual({ fresh: true, requiresReview: false, value: name });
        expect((await inspect('chat')).value).toBe(name); expect(fs.readFileSync(fixture.file)).toEqual(before);
    });
    test.each(['create', 'replace', 'clear'])('a missing referenced chat book retains its bytes on read and supports explicit %s', async method => {
        const fixture = await chat();
        writeChat(fixture.file, [{ chat_metadata: { world_info: 'Missing' } }, fixture.rows.at(-1)]);
        const before = fs.readFileSync(fixture.file), snapshot = await inspect('chat');
        expect(snapshot.value).toBe('Missing'); expect(fs.readFileSync(fixture.file)).toEqual(before);
        const args = method === 'create' ? { method: 'getOrCreate', name: 'Recovered' } : { method: 'bind', value: method === 'replace' ? 'One' : null };
        expect((await mutate({ scope: 'chat', expectedRevision: snapshot.revision, ...args })).result).toEqual({ fresh: true, requiresReview: true, ...(method === 'create' ? { value: 'Recovered' } : {}) });
        const rows = fs.readFileSync(fixture.file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(rows.slice(1)).toEqual([fixture.rows.at(-1)]);
        expect(rows[0].chat_metadata).toEqual(method === 'clear' ? {} : { world_info: method === 'create' ? 'Recovered' : 'One' });
        if (method === 'create') expect(getWorldBook(session, 'Recovered').book).toEqual({ entries: {} });
    });
    test('two-write creation preflights binding size before saving any book', async () => {
        const fixture = await chat(), header = JSON.stringify({ chat_metadata: {} }), message = JSON.stringify({ mes: '' });
        fs.writeFileSync(fixture.file, header + '\n' + message.replace('""', '"' + 'x'.repeat(8 * 1024 * 1024 - header.length - message.length - 1) + '"'));
        const snapshot = await inspect('chat');
        expect(await mutate({ scope: 'chat', method: 'getOrCreate', expectedRevision: snapshot.revision, name: 'Must not exist' })).toMatchObject({ error: { code: 'validation' } });
        expect(fs.existsSync(bookFile('Must not exist'))).toBe(false);
    });
    test('an explicit existing name conflicts without changing its book or chat', async () => {
        const fixture = await chat(), snapshot = await inspect('chat'), before = fs.readFileSync(fixture.file), book = fs.readFileSync(bookFile('One'));
        expect(await mutate({ scope: 'chat', method: 'getOrCreate', expectedRevision: snapshot.revision, name: 'One' })).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(fixture.file)).toEqual(before); expect(fs.readFileSync(bookFile('One'))).toEqual(book);
    });
    test.each(['missing', 'corrupt', 'unsafe'])('rejects a %s newly selected book before any card/settings publication', async kind => {
        await character(); const snapshot = await inspect('character'), before = fs.readFileSync(settingsFile()), card = fs.readFileSync(path.join(session.directories.characters, 'Ada.png'));
        if (kind === 'corrupt') fs.writeFileSync(bookFile('Bad'), '{');
        if (kind === 'unsafe') fs.mkdirSync(bookFile('Bad'));
        expect(await mutate({ scope: 'character', method: 'bind', expectedRevision: snapshot.revision, value: { primary: 'One', additional: ['Bad'] } })).toMatchObject({ error: { code: kind === 'missing' ? 'not_found' : 'storage' } });
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(fs.readFileSync(path.join(session.directories.characters, 'Ada.png'))).toEqual(card);
    });
    test.each(['global', 'character', 'chat'])('requires data authority for %s inspection and mutation', async scope => {
        stop(); admit(['dom']); const before = fs.readFileSync(settingsFile());
        await expect(inspect(scope)).rejects.toMatchObject({ code: 'confirmation_required' });
        await expect(mutate({ scope, method: 'bind', expectedRevision: 'unknown', value: scope === 'global' ? [] : scope === 'character' ? {} : null })).rejects.toMatchObject({ code: 'confirmation_required' });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(['character', 'chat'])('requires explicit selection for %s and never infers a group member', async scope => {
        await expect(inspect(scope)).rejects.toMatchObject({ code: 'conflict' });
        await chat({ group: true });
        await expect(inspect('character')).rejects.toMatchObject({ code: 'conflict' });
    });
    test.each(['settings', 'book', 'selection', 'abort', 'source'])('rechecks whole %s state after the plan await', async kind => {
        const snapshot = await inspect('global'), before = fs.readFileSync(settingsFile());
        service = newService({ async beforeCommit() {
            if (kind === 'settings') settings(value => { value.opaque.settings = 'external'; });
            if (kind === 'book') fs.appendFileSync(bookFile('One'), '\n');
            if (kind === 'selection') selection = { presetName: 'Changed' };
            if (kind === 'abort') controller.abort();
            if (kind === 'source') throw new ApiError(409, 'conflict', 'Reviewed source changed');
        } });
        expect(await mutate({ scope: 'global', method: 'bind', expectedRevision: snapshot.revision, value: ['One'] })).toMatchObject({ error: { code: 'conflict' } });
        expect(readSettings(session.directories).world_info_settings.world_info.globalSelect).toEqual([]);
        if (kind !== 'settings') expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('stale whole settings bytes conflict even when the binding value is unchanged', async () => {
        const snapshot = await inspect('global'); settings(value => { value.opaque.extra = true; });
        const before = fs.readFileSync(settingsFile());
        expect(await mutate({ scope: 'global', method: 'bind', expectedRevision: snapshot.revision, value: [] })).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(['owner', 'source'])('rechecks %s loss after the native character-read await', async kind => {
        await character(); const snapshot = await inspect('character'), cardFile = path.join(session.directories.characters, 'Ada.png'), before = fs.readFileSync(cardFile), read = fs.readFileSync;
        let changed = false;
        jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
            const result = read(file, ...args);
            if (!changed && file === cardFile) { changed = true; if (kind === 'owner') stop(); }
            return result;
        });
        if (kind === 'source') service = newService({ async beforeCommit() { if (changed) throw new ApiError(409, 'conflict', 'Source changed during native await'); } });
        const pending = mutate({ scope: 'character', method: 'bind', expectedRevision: snapshot.revision, value: { primary: 'One' } });
        if (kind === 'owner') await expect(pending).rejects.toMatchObject({ code: 'unknown' });
        else expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(changed).toBe(true); expect(fs.readFileSync(cardFile)).toEqual(before);
    });
    test('shared group transcript admission rejects another group active generation', async () => {
        const fixture = await chat({ group: true, headerless: true }), before = fs.readFileSync(fixture.file);
        const { record: generation } = createGeneration({ handle: session.handle, clientRequestId: crypto.randomUUID(), characterId: 'OtherGroup', chatId: selection.chatId, type: 'normal', directories: session.directories, targetKind: 'group' });
        try {
            const snapshot = await inspect('chat');
            expect(snapshot.value).toBeNull();
            expect(await mutate({ scope: 'chat', method: 'bind', expectedRevision: snapshot.revision, value: 'One' })).toMatchObject({ error: { code: 'conflict' } });
        }
        finally { fail(generation, 'validation', 'Fixture cleanup'); }
        expect(fs.readFileSync(fixture.file)).toEqual(before);
    });
    test('an existing valid getOrCreate is read-only even while a shared group generation is active', async () => {
        const fixture = await chat({ group: true });
        writeChat(fixture.file, [{ ...fixture.rows[0], chat_metadata: { ...fixture.rows[0].chat_metadata, world_info: 'One' } }, fixture.rows.at(-1)]);
        const { record } = createGeneration({ handle: session.handle, clientRequestId: crypto.randomUUID(), characterId: 'OtherGroup', chatId: selection.chatId, type: 'normal', directories: session.directories, targetKind: 'group' });
        try {
            const snapshot = await inspect('chat'), before = fs.readFileSync(fixture.file);
            expect((await mutate({ scope: 'chat', method: 'getOrCreate', expectedRevision: snapshot.revision })).result).toEqual({ fresh: true, requiresReview: false, value: 'One' });
            expect((await inspect('chat')).value).toBe('One');
            expect(fs.readFileSync(fixture.file)).toEqual(before);
        } finally { fail(record, 'validation', 'Fixture cleanup'); }
    });
    test('group descriptor changes fence a prepared headerless chat binding', async () => {
        const fixture = await chat({ group: true, headerless: true }), snapshot = await inspect('chat'), before = fs.readFileSync(fixture.file);
        service = newService({ async beforeCommit() { fs.appendFileSync(path.join(session.directories.groups, 'Group.json'), '\n'); } });
        expect(await mutate({ scope: 'chat', method: 'bind', expectedRevision: snapshot.revision, value: 'One' })).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(fixture.file)).toEqual(before);
    });
    test('book saved before binding failure is retained as unknown and is never automatically replayed', async () => {
        const fixture = await chat(), snapshot = await inspect('chat'), before = fs.readFileSync(fixture.file), rename = fs.renameSync;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, target) => { if (target === fixture.file) throw new Error('Binding publication failed'); return rename(source, target); });
        const args = { scope: 'chat', method: 'getOrCreate', expectedRevision: snapshot.revision, name: 'Retained' };
        expect(await mutate(args, 'partial')).toMatchObject({ error: { code: 'unknown' } });
        expect(getWorldBook(session, 'Retained').book).toEqual({ entries: {} }); expect(fs.readFileSync(fixture.file)).toEqual(before);
        service = newService(); expect(await mutate(args, 'partial')).toMatchObject({ dispatchAuthorized: false, error: { code: 'unknown' } });
        expect(fs.readFileSync(fixture.file)).toEqual(before);
    });
    test('settings published before card failure remain inspectable and the receipt is permanently unknown', async () => {
        await character(); const snapshot = await inspect('character'), cardFile = path.join(session.directories.characters, 'Ada.png'), before = fs.readFileSync(cardFile), rename = fs.renameSync;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, target) => { if (target === cardFile) throw new Error('Card publication failed'); return rename(source, target); });
        const args = { scope: 'character', method: 'bind', expectedRevision: snapshot.revision, value: { primary: 'One', additional: ['Two'] } };
        expect(await mutate(args, 'partial-card')).toMatchObject({ error: { code: 'unknown' } });
        expect(readSettings(session.directories).world_info_settings.world_info.charLore).toEqual([{ name: 'Ada', extraBooks: ['Two'] }]);
        expect(fs.readFileSync(cardFile)).toEqual(before);
        service = newService(); expect(await mutate(args, 'partial-card')).toMatchObject({ dispatchAuthorized: false, error: { code: 'unknown' } });
    });
    test('completed successful duplicate is an observation with no fresh value and no publication', async () => {
        const snapshot = await inspect('global'), args = { scope: 'global', method: 'bind', expectedRevision: snapshot.revision, value: ['One'] };
        expect((await mutate(args, 'once')).result).toEqual({ fresh: true, requiresReview: true });
        const before = fs.readFileSync(settingsFile()); service = newService();
        expect((await mutate(args, 'once')).result).toEqual({ fresh: false, requiresReview: true });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each([
        { scope: 'global', method: 'bind', expectedRevision: 'x', value: [], name: 'extra' },
        { scope: 'character', method: 'bind', expectedRevision: 'x', value: { primary: 1 } },
        { scope: 'chat', method: 'bind', expectedRevision: 'x', value: 'One', target: 'other' },
        { scope: 'chat', method: 'getOrCreate', expectedRevision: 'x', value: null },
    ])('rejects non-contract fields before mutation: %j', async args => {
        const before = fs.readFileSync(settingsFile());
        expect(await mutate(args)).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
});
