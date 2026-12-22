import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { SETTINGS_FILE, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { acquireGenerationOwner } from '../dist/src/headless/generation-owner.js';
import { editNativeQuickReply, editNativeQuickReplySet, readNativeQuickReplyProperties } from '../dist/src/headless/tavern-helper-quick-replies.js';

const roots = [];
const originalDataRoot = globalThis.DATA_ROOT;
const MiB = 1024 * 1024;
const sourceSet = (overrides = {}) => ({ version: 2, name: 'Target', qrList: [{ id: 1, label: 'go', message: '/send never execute' }], ...overrides });
const request = (action = 'create', properties = {}, target = 'go', setName = 'Target') => ({ action, properties, target, setName });
const defaults = {
    label: '', showLabel: false, title: '', message: '', contextList: [], preventAutoExecute: true,
    isHidden: false, executeOnStartup: false, executeOnUser: false, executeOnAi: false,
    executeOnChatChange: false, executeOnGroupMemberDraft: false, executeOnNewChat: false,
    executeBeforeGeneration: false, automationId: '',
};
function fixture(value = sourceSet()) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-qr-edit-'));
    roots.push(root);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, relative]) => [key, path.join(root, relative)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    const settingsFile = path.join(root, SETTINGS_FILE);
    fs.writeFileSync(settingsFile, ' {"extension_settings":{"private":{"keep":true}},"provider":"private"}\n');
    const session = { handle: 'qr-edit-test', directories, settings: { opaque: 'cache' }, extensionSettings: { private: true } };
    let currentSession = session, selection = { characterId: 'card', chatId: 'room', presetName: 'Preset' }, active = true;
    const host = {
        session: () => currentSession, selection: () => ({ ...selection }),
        request: { user: { profile: { handle: session.handle }, directories: { ...directories } } },
        assertActive() { if (!active) throw new Error('Quick Reply owner cancelled'); },
        emit: jest.fn(async () => { throw new Error('Must not execute Quick Reply events'); }),
        applyMacroLike: jest.fn(() => { throw new Error('Must not evaluate Quick Reply content'); }),
        diagnostic: jest.fn(), publishNativeEffect: jest.fn(publish => publish()),
    };
    const f = {
        root, directories, settingsFile, session, host,
        add(file, value) {
            const filename = path.join(directories.quickreplies, `${file}.json`);
            fs.writeFileSync(filename, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
            return filename;
        },
        read: () => JSON.parse(fs.readFileSync(f.file, 'utf8')),
        select(value) { selection = value; },
        switchSession(value) { currentSession = value; },
        loseOwner() { active = false; },
    };
    f.file = f.add('00-physical-name', value);
    return f;
}
function tree(root) {
    const entries = [];
    function visit(directory) {
        for (const name of fs.readdirSync(directory).sort()) {
            const file = path.join(directory, name), stat = fs.lstatSync(file), relative = path.relative(root, file);
            if (stat.isSymbolicLink()) entries.push([relative, `link:${fs.readlinkSync(file)}`]);
            else if (stat.isDirectory()) { entries.push([relative, 'directory']); visit(file); }
            else entries.push([relative, fs.readFileSync(file)]);
        }
    }
    visit(root);
    return entries;
}
function expectTree(root, expected) {
    const actual = tree(root);
    expect(actual.map(([name]) => name)).toEqual(expected.map(([name]) => name));
    for (let index = 0; index < expected.length; index++) {
        const value = actual[index][1], before = expected[index][1];
        if (Buffer.isBuffer(before)) expect(Buffer.isBuffer(value) && value.equals(before)).toBe(true);
        else expect(value).toBe(before);
    }
}
function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}
function symlink(target, destination, type = 'file') {
    try { fs.symlinkSync(target, destination, type); return true; }
    catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return false; throw error; }
}
function exactSetBytes(bytes, name = 'Target') {
    const value = sourceSet({ name, qrList: [], padding: '' });
    value.padding = 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify(value)));
    return value;
}
beforeEach(() => { delete globalThis.DATA_ROOT; });
afterEach(() => {
    jest.restoreAllMocks();
    if (originalDataRoot === undefined) delete globalThis.DATA_ROOT;
    else globalThis.DATA_ROOT = originalDataRoot;
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

// These suites deliberately test storage directly: no server, provider, workers or execution hooks.
describe('source-compatible inert native Quick Reply edits', () => {
    test('create uses source defaults and +2 IDs, accepts duplicate labels, and writes the inspected physical file only', async () => {
        const f = fixture(sourceSet({ qrList: [], opaque: { set: true } }));
        const second = f.add('99-duplicate-name', sourceSet({ qrList: [{ id: 99, label: 'other', message: 'opaque' }] }));
        const bytes = fs.readFileSync(second);
        for (let index = 0; index < 3; index++) {
            expect(await editNativeQuickReply(f.host, request('create', { label: 'same' }))).toBeUndefined();
        }
        expect(f.read().qrList).toEqual([2, 4, 6].map(id => ({ ...defaults, icon: '', label: 'same', id })));
        expect(f.read()).toMatchObject({ idIndex: 6, opaque: { set: true }, disableSend: false, placeBeforeInput: false, injectInput: false, color: 'transparent', onlyBorderColor: false });
        expect(fs.readFileSync(second).equals(bytes)).toBe(true);
        expect(fs.existsSync(path.join(f.directories.quickreplies, 'Target.json'))).toBe(false);
        expect(f.host.emit).not.toHaveBeenCalled(); expect(f.host.applyMacroLike).not.toHaveBeenCalled();
        expect(f.host.diagnostic).not.toHaveBeenCalled();
        if (process.platform !== 'win32') expect(fs.statSync(f.file).mode & 0o777).toBe(0o600);
    });

    test('context edits append duplicates, remove only the first and clear without resetting reply fields or touching other sets', async () => {
        const original = { id: 1, label: 'go', message: '/send no execution', isHidden: true, executeOnStartup: true, automationId: 'retained', contextList: [] };
        const f = fixture(sourceSet({ qrList: [original, { id: 1, label: 'go', message: 'duplicate untouched' }] }));
        const other = f.add('Other', sourceSet({ name: 'Other', qrList: [] })), otherBytes = fs.readFileSync(other);
        const edit = (action, contextSetName = 'Other', isChained = false) => ({ action, setName: 'Target', target: 1, contextSetName, isChained });
        await editNativeQuickReply(f.host, edit('context-add', 'Other', true));
        await editNativeQuickReply(f.host, edit('context-add'));
        expect(f.read().qrList[0]).toMatchObject({ ...original, contextList: [{ set: 'Other', isChained: true }, { set: 'Other', isChained: false }] });
        expect(f.read().qrList[1]).toEqual({ id: 1, label: 'go', message: 'duplicate untouched' });
        await editNativeQuickReply(f.host, edit('context-delete'));
        expect(f.read().qrList[0].contextList).toEqual([{ set: 'Other', isChained: false }]);
        await editNativeQuickReply(f.host, edit('context-clear'));
        expect(f.read().qrList[0]).toMatchObject(original);
        expect(fs.readFileSync(other).equals(otherBytes)).toBe(true);
        expect(f.host.emit).not.toHaveBeenCalled(); expect(f.host.applyMacroLike).not.toHaveBeenCalled();
    });

    test.each(['context-delete', 'context-clear'])('%s no-op keeps exact bytes and never migrates an untouched legacy set', async action => {
        const f = fixture({ name: 'Target', quickReplySlots: [{ label: 'go', mes: '', contextMenu: [] }], opaque: 'keep' });
        f.add('Other', sourceSet({ name: 'Other', qrList: [] }));
        const before = tree(f.root);
        expect(await editNativeQuickReply(f.host, { action, setName: 'Target', target: 1, contextSetName: 'Other' })).toBeUndefined();
        expectTree(f.root, before); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
    });

    test('context deletion preserves source dangling-set failure order while clear can remove dangling links', async () => {
        const contexts = [{ set: 'Missing', isChained: true, opaque: 'keep' }, { set: 'Other', isChained: false }];
        const f = fixture(sourceSet({ qrList: [{ id: 1, label: 'go', message: '', contextList: contexts }] }));
        f.add('Other', sourceSet({ name: 'Other', qrList: [] }));
        const before = tree(f.root);
        expect(await editNativeQuickReply(f.host, { action: 'context-delete', setName: 'Target', target: 'go', contextSetName: 'Other' })).toContain("reading 'name'");
        expectTree(f.root, before);
        expect(await editNativeQuickReply(f.host, { action: 'context-delete', setName: 'Target', target: 'go', contextSetName: 'Missing' })).toBe('No quick reply set with name "Missing" found.');
        expectTree(f.root, before);
        const reordered = f.read(); reordered.qrList[0].contextList.reverse(); fs.writeFileSync(f.file, JSON.stringify(reordered));
        expect(await editNativeQuickReply(f.host, { action: 'context-delete', setName: 'Target', target: 'go', contextSetName: 'Other' })).toBeUndefined();
        expect(f.read().qrList[0].contextList).toEqual([contexts[0]]);
        await editNativeQuickReply(f.host, { action: 'context-clear', setName: 'Target', target: 'go' });
        expect(f.read().qrList[0].contextList).toEqual([]);
    });

    test.each(['context-add', 'context-delete', 'context-clear'])('%s rejects lost ownership at publication without changes', async action => {
        const f = fixture(sourceSet({ qrList: [{ id: 1, label: 'go', message: '', contextList: [{ set: 'Target', isChained: false }] }] }));
        const before = tree(f.root);
        f.host.publishNativeEffect = publish => { f.loseOwner(); publish(); };
        await expect(editNativeQuickReply(f.host, { action, setName: 'Target', target: 1, contextSetName: 'Target' })).rejects.toThrow('Quick Reply owner cancelled');
        expectTree(f.root, before);
    });

    test('legacy context addition persists migration only once and keeps source chaining plus opaque links', async () => {
        const f = fixture({ name: 'Target', quickReplySlots: [{ label: 'go', mes: '', contextMenu: [{ preset: 'Target', chain: true, opaque: 'keep' }] }] });
        await editNativeQuickReply(f.host, { action: 'context-add', setName: 'Target', target: 1, contextSetName: 'Target' });
        expect(f.read()).toMatchObject({ version: 2, qrList: [{ id: 1, label: 'go', contextList: [{ set: 'Target', isChained: true, opaque: 'keep' }, { set: 'Target', isChained: false }] }] });
    });

    test('context addition enforces final serialized set size without touching the original', async () => {
        const value = sourceSet({ qrList: [{ id: 1, label: 'go', message: '', contextList: [] }], padding: '' });
        value.padding = 'x'.repeat(MiB - Buffer.byteLength(JSON.stringify(value)));
        const f = fixture(value), before = fs.readFileSync(f.file);
        await expect(editNativeQuickReply(f.host, { action: 'context-add', setName: 'Target', target: 1, contextSetName: 'Target' })).rejects.toMatchObject({ status: 413 });
        expect(fs.readFileSync(f.file).equals(before)).toBe(true);
    });

    test('set create, update and delete retain inspected paths, source reset rules and untouched settings', async () => {
        const f = fixture(sourceSet({ idIndex: 9, qrList: [{ id: 7, label: 'go', message: '/send no execution' }], opaque: { keep: true } }));
        const settings = fs.readFileSync(f.settingsFile), other = f.add('Other', sourceSet({ name: 'Other' })), otherBytes = fs.readFileSync(other);
        await editNativeQuickReplySet(f.host, { action: 'create', name: 'Target', disableSend: true, injectInput: true });
        expect(f.read()).toMatchObject({ version: 2, name: 'Target', idIndex: 0, qrList: [], disableSend: true, placeBeforeInput: false, injectInput: true, opaque: { keep: true } });
        expect(fs.existsSync(path.join(f.directories.quickreplies, 'Target.json'))).toBe(false);
        await editNativeQuickReply(f.host, request('create', { label: 'go', message: '/pass kept' }));
        await editNativeQuickReplySet(f.host, { action: 'update', name: 'Target', placeBeforeInput: true });
        expect(f.read()).toMatchObject({ disableSend: false, injectInput: false, placeBeforeInput: true, idIndex: 2, qrList: [{ id: 2, label: 'go', message: '/pass kept' }] });
        await editNativeQuickReplySet(f.host, { action: 'delete', name: 'Target' });
        expect(fs.existsSync(f.file)).toBe(false);
        expect(await editNativeQuickReplySet(f.host, { action: 'delete', name: 'Target' })).toBe('No quick reply set with name "Target" found.');
        expect(fs.readFileSync(other).equals(otherBytes)).toBe(true); expect(fs.readFileSync(f.settingsFile).equals(settings)).toBe(true);
        expect(f.host.emit).not.toHaveBeenCalled(); expect(f.host.applyMacroLike).not.toHaveBeenCalled();
    });

    test('new set names use source filename sanitization but collisions never replace a different set', async () => {
        const f = fixture();
        await editNativeQuickReplySet(f.host, { action: 'create', name: 'nested/name' });
        const file = path.join(f.directories.quickreplies, 'nestedname.json');
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ name: 'nested/name', qrList: [], idIndex: 0 });
        const before = tree(f.root);
        await expect(editNativeQuickReplySet(f.host, { action: 'create', name: 'nestedname' })).rejects.toMatchObject({ status: 409 });
        await expect(editNativeQuickReplySet(f.host, { action: 'create', name: '' })).rejects.toMatchObject({ status: 400 });
        await expect(editNativeQuickReplySet(f.host, { action: 'create', name: 'a'.repeat(300) })).rejects.toMatchObject({ status: 400 });
        expectTree(f.root, before);
    });

    test.each(['create', 'update', 'delete'])('set %s rejects owner or catalog changes during flush and publication', async action => {
        for (const phase of ['flush', 'publish']) {
            const f = fixture(), before = tree(f.root);
            if (phase === 'flush') f.host.flushSettings = async () => { f.loseOwner(); };
            else f.host.publishNativeEffect = publish => { f.loseOwner(); publish(); };
            await expect(editNativeQuickReplySet(f.host, { action, name: 'Target' })).rejects.toThrow('Quick Reply owner cancelled');
            expectTree(f.root, before);
        }
        const f = fixture();
        const other = f.add('Other', sourceSet({ name: 'Other' }));
        f.host.publishNativeEffect = publish => { fs.writeFileSync(other, JSON.stringify(sourceSet({ name: 'Other', changed: true }))); publish(); };
        const before = fs.readFileSync(f.file);
        await expect(editNativeQuickReplySet(f.host, { action, name: 'Target' })).rejects.toMatchObject({ status: 409 });
        expect(fs.readFileSync(f.file).equals(before)).toBe(true);
    });

    test('set creation obeys inventory and aggregate bounds while delete errors never become success', async () => {
        const full = fixture();
        for (let index = 1; index < 512; index++) full.add(`set-${index}`, sourceSet({ name: `Set ${index}`, qrList: [] }));
        const fullTree = tree(full.root);
        await expect(editNativeQuickReplySet(full.host, { action: 'create', name: 'overflow' })).rejects.toMatchObject({ status: 413 });
        expectTree(full.root, fullTree);
        const aggregate = fixture(exactSetBytes(MiB));
        for (let index = 1; index < 8; index++) aggregate.add(`large-${index}`, exactSetBytes(MiB, `Large ${index}`));
        await expect(editNativeQuickReplySet(aggregate.host, { action: 'create', name: 'overflow' })).rejects.toMatchObject({ status: 413 });
        const f = fixture(), bytes = fs.readFileSync(f.file), unlink = fs.unlinkSync;
        jest.spyOn(fs, 'unlinkSync').mockImplementation(file => { if (file === f.file) throw Error('delete failed'); return unlink(file); });
        await expect(editNativeQuickReplySet(f.host, { action: 'delete', name: 'Target' })).rejects.toThrow('delete failed');
        expect(fs.readFileSync(f.file).equals(bytes)).toBe(true);
    });

    test('set management consumes the first duplicate physical set only', async () => {
        const f = fixture(sourceSet({ opaque: 'first' }));
        const other = f.add('99-duplicate', sourceSet({ opaque: 'second', qrList: [{ id: 7, label: 'go', message: '/pass second' }] })), before = fs.readFileSync(other);
        await editNativeQuickReplySet(f.host, { action: 'create', name: 'Target' });
        expect(f.read()).toMatchObject({ opaque: 'first', qrList: [] });
        await editNativeQuickReplySet(f.host, { action: 'update', name: 'Target', injectInput: true });
        expect(f.read().injectInput).toBe(true); expect(fs.readFileSync(other).equals(before)).toBe(true);
        await editNativeQuickReplySet(f.host, { action: 'delete', name: 'Target' });
        expect(fs.existsSync(f.file)).toBe(false); expect(fs.readFileSync(other).equals(before)).toBe(true);
        expect((await readNativeQuickReplyProperties(f.host, 'Target', 'go')).message).toBe('/pass second');
    });

    test('post-delete directory synchronization failure remains an error without retrying the visible deletion', async () => {
        const f = fixture(), failure = Error('post-delete sync failed'); let deletions = 0, failures = 0;
        const unlink = fs.unlinkSync;
        jest.spyOn(fs, 'unlinkSync').mockImplementation(file => { const value = unlink(file); if (file === f.file) deletions++; return value; });
        if (process.platform === 'win32') {
            const lstat = fs.lstatSync;
            jest.spyOn(fs, 'lstatSync').mockImplementation((file, options) => { if (deletions && file === f.directories.quickreplies && options === undefined) { failures++; throw failure; } return lstat(file, options); });
        } else {
            const fsync = fs.fsyncSync;
            jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => { if (deletions && fs.fstatSync(fd).isDirectory()) { failures++; throw failure; } return fsync(fd); });
        }
        await expect(editNativeQuickReplySet(f.host, { action: 'delete', name: 'Target' })).rejects.toBe(failure);
        expect(deletions).toBe(1); expect(failures).toBe(1); expect(fs.existsSync(f.file)).toBe(false);
        expect(f.host.publishNativeEffect).toHaveBeenCalledTimes(1);
    });

    test.each([
        ['reply maximum', { idIndex: 2, qrList: [{ id: 13, label: '', message: '' }, { id: 13, label: '', message: '' }] }, 15],
        ['counter maximum', { idIndex: 40, qrList: [{ id: 2, label: '', message: '' }] }, 42],
        ['string coercion', { idIndex: '7', qrList: [{ id: '12', label: '', message: '' }] }, 14],
        ['missing IDs serialize NaN as null', { qrList: [{ label: '', message: '' }] }, null],
        ['nonnumeric IDs serialize NaN as null', { idIndex: 'bad', qrList: [] }, null],
    ])('allocator preserves %s exactly', async (_name, overrides, expected) => {
        const f = fixture(sourceSet(overrides));
        await editNativeQuickReply(f.host, request());
        expect(f.read().idIndex).toBe(expected); expect(f.read().qrList.at(-1).id).toBe(expected);
        expect(f.read().qrList.slice(0, -1)).toEqual(overrides.qrList);
    });

    test('update whitelists every source field, retains context and opaque data, and never rewrites an untouched reply', async () => {
        const contextList = [{ set: 'missing', isChained: true, opaque: { keep: ['exact'] } }, { set: 'Target', isChained: false }];
        const original = { id: '7', label: 'go', message: '/setglobalvar forbidden yes | /run nested', preventAutoExecute: false, contextList, private: { untouched: true } };
        const untouched = { id: 8, label: 'other', message: '', opaque: { keep: true } };
        const f = fixture(sourceSet({ qrList: [original, untouched], private: ['set'] }));
        const properties = {
            icon: 'fa-test', showLabel: true, newLabel: 'renamed', title: 'Tooltip', message: '/send new {{macro}}  ',
            isHidden: true, executeOnStartup: true, executeOnUser: true, executeOnAi: true,
            executeOnChatChange: true, executeOnGroupMemberDraft: true, executeOnNewChat: true,
            executeBeforeGeneration: true, automationId: 'automation', label: 'ignored',
            id: 'injected', contextList: 'injected', preventAutoExecute: true, qrList: 'injected', onExecute: 'injected',
        };
        expect(await editNativeQuickReply(f.host, request('update', properties, 7))).toBeUndefined();
        const { newLabel, label, id, contextList: ignoredContext, preventAutoExecute, qrList, onExecute, ...accepted } = properties;
        expect(f.read().qrList).toEqual([{ ...defaults, ...original, ...accepted, label: newLabel }, untouched]);
        expect(f.read().private).toEqual(['set']);
        const projected = await readNativeQuickReplyProperties(f.host, 'Target', 7);
        expect(projected.label).toBe('renamed'); expect(projected.private).toBeUndefined();
        expect(f.host.emit).not.toHaveBeenCalled(); expect(f.host.applyMacroLike).not.toHaveBeenCalled();
    });

    test('nullish update values preserve fields while explicit empty strings and false values apply', async () => {
        const original = { ...defaults, id: 1, icon: 'icon', label: 'go', title: 'keep', message: 'keep', showLabel: true, isHidden: true, executeOnAi: true, automationId: 'old' };
        const f = fixture(sourceSet({ qrList: [original] }));
        await editNativeQuickReply(f.host, request('update', { icon: null, title: undefined, message: null, newLabel: undefined }));
        expect(f.read().qrList[0]).toEqual(original);
        await editNativeQuickReply(f.host, request('update', { icon: '', title: '', message: '', newLabel: '', showLabel: false, isHidden: false, executeOnAi: false, automationId: '' }));
        expect(f.read().qrList[0]).toEqual({ ...original, icon: '', title: '', message: '', label: '', showLabel: false, isHidden: false, executeOnAi: false, automationId: '' });
    });

    test.each(['update', 'delete'])('%s resolves numeric IDs and string labels separately, changing only the first duplicate', async action => {
        const entries = [
            { id: '7', label: 'duplicate', message: 'first' }, { id: 7, label: 'duplicate', message: 'second' },
            { id: 9, label: '7', message: 'numeric label' }, { id: 10, label: '1.5', message: 'fraction label' },
        ];
        const f = fixture(sourceSet({ qrList: entries }));
        await editNativeQuickReply(f.host, request(action, { title: 'edited' }, 7));
        expect(f.read().qrList).toEqual(action === 'delete' ? entries.slice(1) : [{ ...defaults, ...entries[0], title: 'edited' }, ...entries.slice(1)]);
        await editNativeQuickReply(f.host, request(action, { title: 'string' }, '7'));
        const numericLabel = f.read().qrList.find(reply => reply.id === 9);
        expect(numericLabel).toEqual(action === 'delete' ? undefined : { ...defaults, ...entries[2], title: 'string' });
        await editNativeQuickReply(f.host, request(action, { title: 'fraction' }, 1.5));
        expect(f.read().qrList.find(reply => reply.id === 10)?.title).toBe(action === 'delete' ? undefined : 'fraction');
    });

    test('delete by duplicate label removes the first reply and keeps the counter and remaining reply opaque fields', async () => {
        const entries = [{ id: 1, label: 'go', message: 'first' }, { id: 2, label: 'go', message: 'second', opaque: ['keep'] }];
        const f = fixture(sourceSet({ idIndex: 99, qrList: entries }));
        await editNativeQuickReply(f.host, request('delete'));
        expect(f.read().qrList).toEqual([entries[1]]); expect(f.read().idIndex).toBe(99);
    });

    test.each([
        ['create', 'Missing', 'go', 'No quick reply set with named "Missing" found.'],
        ['update', 'Missing', 'go', 'No quick reply with label "go" in set "Missing" found.'],
        ['delete', 'Target', 'absent', 'No quick reply with label "absent" in set "Target" found.'],
        ['update', 'Target', 999, 'No quick reply with label "999" in set "Target" found.'],
        ['create', '../Target', '', 'No quick reply set with named "../Target" found.'],
    ])('%s missing %s/%s returns the exact source diagnostic without any write', async (action, setName, target, diagnostic) => {
        const f = fixture(), before = tree(f.root), cache = structuredClone(f.session);
        expect(await editNativeQuickReply(f.host, request(action, {}, target, setName))).toBe(diagnostic);
        expectTree(f.root, before); expect(f.session).toEqual(cache); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
    });

    test('absent library is not created for a missing set', async () => {
        const f = fixture(); fs.rmSync(f.directories.quickreplies, { recursive: true }); const before = tree(f.root);
        expect(await editNativeQuickReply(f.host, request())).toBe('No quick reply set with named "Target" found.');
        expectTree(f.root, before);
    });

    test('legacy migration maps all automation fields, IDs, contexts and set switches while preserving opaque fields', async () => {
        const slot = {
            id: 99, label: 'go', title: 'legacy title', mes: '/send must not run', hidden: true,
            preventAutoExecute: false, showLabel: true, icon: 'legacy ignored icon',
            autoExecute_appStartup: true, autoExecute_userMessage: true, autoExecute_botMessage: true,
            autoExecute_chatLoad: true, autoExecute_groupMemberDraft: true, autoExecute_newChat: true,
            autoExecute_beforeGeneration: true, automationId: 'legacy', opaque: { keep: true },
            contextMenu: [{ preset: 'Missing', chain: true, opaque: 'context' }],
        };
        const value = { name: 'Target', quickActionEnabled: true, placeBeforeInputEnabled: true, AutoInputInject: true, private: 'legacy set', quickReplySlots: [slot, { label: null, mes: null }] };
        const f = fixture(value), cache = structuredClone(f.session);
        await editNativeQuickReply(f.host, request('update', { newLabel: 'renamed' }, 1));
        const actual = f.read();
        expect(actual).toMatchObject({ version: 2, disableSend: true, placeBeforeInput: true, injectInput: true, idIndex: 0, private: 'legacy set', quickReplySlots: value.quickReplySlots });
        expect(actual.qrList[0]).toEqual({
            ...defaults, ...slot, id: 1, label: 'renamed', title: slot.title, message: slot.mes, isHidden: true,
            icon: undefined, showLabel: false, preventAutoExecute: true,
            executeOnStartup: true, executeOnUser: true, executeOnAi: true, executeOnChatChange: true,
            executeOnGroupMemberDraft: true, executeOnNewChat: true, executeBeforeGeneration: true,
            automationId: 'legacy', contextList: [{ ...slot.contextMenu[0], set: 'Missing', isChained: true }],
        });
        expect(actual.qrList[1]).toEqual({ ...defaults, id: 2, mes: null });
        expect(f.session).toEqual(cache);
        await editNativeQuickReply(f.host, request()); expect(f.read().qrList.at(-1).id).toBe(4);
    });

    test('successful edits leave every other file and settings/private/vault/chat bytes and live settings objects unchanged', async () => {
        const f = fixture(), cache = structuredClone(f.session);
        const other = f.add('other-physical', ' {"version":2,"name":"Other","qrList":[],"private":[1,2]}\n');
        const vault = path.join(f.root, 'secrets.json'), chat = path.join(f.directories.groupChats, 'room.jsonl');
        fs.writeFileSync(vault, '{ "api_key": "never inspect or rewrite" }\n'); fs.writeFileSync(chat, '{"chat_metadata":{"opaque":true}}\n{"mes":"unchanged"}\n');
        const files = [other, f.settingsFile, vault, chat], bytes = files.map(file => fs.readFileSync(file));
        for (const action of ['create', 'update', 'delete']) await editNativeQuickReply(f.host, request(action, { label: 'new', title: 'edited' }));
        for (let index = 0; index < files.length; index++) expect(fs.readFileSync(files[index]).equals(bytes[index])).toBe(true);
        expect(f.session).toEqual(cache);
    });
});

describe('bounded strict native Quick Reply storage', () => {
    test.each([
        ['JSON', '{'], ['UTF-8', Buffer.from([0xff])], ['document', '[]'],
        ['list', JSON.stringify(sourceSet({ qrList: false }))],
        ['message type', JSON.stringify(sourceSet({ qrList: [{ label: 'go', message: 1 }] }))],
        ['context list', JSON.stringify(sourceSet({ qrList: [{ label: 'go', message: '', contextList: false }] }))],
    ])('rejects invalid %s without writes', async (_kind, bytes) => {
        const f = fixture(); fs.writeFileSync(f.file, bytes); const before = tree(f.root);
        await expect(editNativeQuickReply(f.host, request('update'))).rejects.toMatchObject({ status: 422, code: 'storage' });
        expectTree(f.root, before);
    });

    test('message and reply bounds accept the exact limits, and reject overflow without publication', async () => {
        const f = fixture(sourceSet({ qrList: [] }));
        await editNativeQuickReply(f.host, request('create', { label: 'go', message: '😀'.repeat(32768) }));
        expect(f.read().qrList[0].message.length).toBe(65536);
        let before = tree(f.root);
        await expect(editNativeQuickReply(f.host, request('update', { message: 'x'.repeat(65537) }))).rejects.toMatchObject({ status: 413 }); expectTree(f.root, before);
        const replies = Array.from({ length: 4095 }, (_, index) => ({ id: index, label: '', message: '' }));
        fs.writeFileSync(f.file, JSON.stringify(sourceSet({ qrList: replies })));
        await editNativeQuickReply(f.host, request()); expect(f.read().qrList).toHaveLength(4096);
        before = tree(f.root); const publications = f.host.publishNativeEffect.mock.calls.length;
        await expect(editNativeQuickReply(f.host, request())).rejects.toMatchObject({ status: 413 });
        expectTree(f.root, before); expect(f.host.publishNativeEffect).toHaveBeenCalledTimes(publications);
    });

    test.each(['message', 'replies', 'set bytes', 'library bytes', 'file count'])('rejects stored %s overflow before any publication', async kind => {
        const f = fixture();
        if (kind === 'message') f.add('invalid', sourceSet({ qrList: [{ label: '', message: 'x'.repeat(65537) }] }));
        if (kind === 'replies') f.add('invalid', sourceSet({ qrList: Array.from({ length: 4097 }, () => ({ label: '', message: '' })) }));
        if (kind === 'set bytes') fs.writeFileSync(f.file, Buffer.alloc(MiB + 1, 0x20));
        if (kind === 'library bytes') for (let index = 0; index < 8; index++) f.add(`large-${index}`, exactSetBytes(MiB, `Large-${index}`));
        if (kind === 'file count') for (let index = 0; index < 512; index++) f.add(`set-${index}`, sourceSet({ name: `Set-${index}`, qrList: [] }));
        const before = tree(f.root);
        await expect(editNativeQuickReply(f.host, request())).rejects.toMatchObject({ status: 413 });
        expectTree(f.root, before); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
    });

    test.each(['set', 'library'])('enforces final serialized %s bytes, including defaults, while accepting the exact boundary', async kind => {
        const f = fixture(exactSetBytes(kind === 'set' ? MiB : MiB - 128));
        if (kind === 'library') for (let index = 0; index < 7; index++) f.add(`large-${index}`, exactSetBytes(MiB, `Large-${index}`));
        const before = tree(f.root);
        await expect(editNativeQuickReply(f.host, request())).rejects.toMatchObject({ status: 413 });
        expectTree(f.root, before); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
        // Measure the actual source-shaped output once on a small set, then pad input
        // so the exact successful publication is 1 MiB (and the complete library 8 MiB).
        const small = fixture(exactSetBytes(1024));
        await editNativeQuickReply(small.host, request());
        const overhead = fs.statSync(small.file).size - 1024;
        fs.writeFileSync(f.file, JSON.stringify(exactSetBytes(MiB - overhead)));
        expect(await editNativeQuickReply(f.host, request())).toBeUndefined();
        expect(fs.statSync(f.file).size).toBe(MiB);
    });

    test.each(['directory set', 'symlink set', 'dangling set', 'symlink library', 'outside library', 'symlink root'])('unsafe %s is not followed or repaired', async kind => {
        const f = fixture(), outside = fixture();
        if (kind === 'directory set' || kind === 'symlink set' || kind === 'dangling set') {
            fs.unlinkSync(f.file);
            if (kind === 'directory set') fs.mkdirSync(f.file);
            else if (!symlink(kind === 'symlink set' ? outside.file : path.join(outside.root, 'missing'), f.file)) return;
        }
        if (kind === 'symlink library') {
            fs.rmSync(f.directories.quickreplies, { recursive: true });
            if (!symlink(outside.directories.quickreplies, f.directories.quickreplies, process.platform === 'win32' ? 'junction' : 'dir')) return;
        }
        if (kind === 'outside library') f.directories.quickreplies = outside.directories.quickreplies;
        if (kind === 'symlink root') {
            const alias = path.join(outside.root, 'root-alias');
            if (!symlink(f.root, alias, process.platform === 'win32' ? 'junction' : 'dir')) return;
            f.directories.root = alias;
        }
        const before = tree(f.root), external = tree(outside.root);
        await expect(editNativeQuickReply(f.host, request())).rejects.toMatchObject({ status: 422, code: 'storage' });
        expectTree(f.root, before); expectTree(outside.root, external); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
    });
});

const contextLosses = [
    ['owner/cancellation', f => f.loseOwner()],
    ['account', f => f.switchSession({ ...f.session, handle: 'changed' })],
    ['session directory', f => { f.session.directories = { ...f.directories, root: path.join(f.root, 'different') }; }],
    ['request user', f => { delete f.host.request.user; }],
    ['request account', f => { f.host.request.user.profile.handle = 'changed'; }],
    ['request directory', f => { f.host.request.user.directories.quickreplies = path.join(f.root, 'different'); }],
    ['character', f => f.select({ characterId: 'changed', chatId: 'room', presetName: 'Preset' })],
    ['group', f => f.select({ characterId: 'card', groupId: 'changed', chatId: 'room', presetName: 'Preset' })],
    ['chat', f => f.select({ characterId: 'card', chatId: 'changed', presetName: 'Preset' })],
    ['preset', f => f.select({ characterId: 'card', chatId: 'room', presetName: 'changed' })],
    ['root identity', f => { const moved = `${f.root}-old`; roots.push(moved); fs.renameSync(f.root, moved); fs.mkdirSync(f.root); }],
    ['library identity', f => { fs.renameSync(f.directories.quickreplies, `${f.directories.quickreplies}-old`); fs.mkdirSync(f.directories.quickreplies); f.add('new', sourceSet()); }],
];
const libraryLosses = [
    ['selected file modified', f => fs.writeFileSync(f.file, JSON.stringify(sourceSet({ private: 'concurrent' })))],
    ['selected file replaced', f => { fs.unlinkSync(f.file); f.add('00-physical-name', sourceSet({ private: 'replacement' })); }],
    ['selected file removed', f => fs.unlinkSync(f.file)],
    ['unselected file modified', f => f.add('other', sourceSet({ name: 'Other', private: 'late writer' }))],
    ['catalog added', f => f.add('new', sourceSet({ name: 'New' }))],
    ['catalog removed', f => fs.unlinkSync(path.join(f.directories.quickreplies, 'other.json'))],
];
describe('queued save ordering and strict publication fences', () => {
    test('drains prior settings saves exactly once before publishing without overwriting their output', async () => {
        const f = fixture(), gate = deferred(), original = fs.readFileSync(f.file);
        f.host.flushSettings = jest.fn(async () => { await gate.promise; fs.writeFileSync(f.settingsFile, '{"queued":"preserved"}\n'); });
        const pending = editNativeQuickReply(f.host, request());
        expect(fs.readFileSync(f.file).equals(original)).toBe(true); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
        gate.resolve(); expect(await pending).toBeUndefined();
        expect(f.host.flushSettings).toHaveBeenCalledTimes(1); expect(fs.readFileSync(f.settingsFile, 'utf8')).toBe('{"queued":"preserved"}\n');
    });

    test('propagates a failed queued save without publishing or retrying', async () => {
        const f = fixture(), before = tree(f.root), failure = new Error('queued save failed');
        f.host.flushSettings = jest.fn(async () => { throw failure; });
        await expect(editNativeQuickReply(f.host, request())).rejects.toBe(failure);
        expectTree(f.root, before); expect(f.host.flushSettings).toHaveBeenCalledTimes(1); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
    });

    test.each([...contextLosses, ...libraryLosses])('%s drift while draining saves cannot publish', async (_kind, lose) => {
        const f = fixture(), gate = deferred(); f.add('other', sourceSet({ name: 'Other' }));
        f.host.flushSettings = jest.fn(() => gate.promise);
        const pending = editNativeQuickReply(f.host, request()); lose(f); const expected = tree(f.root); gate.resolve();
        await expect(pending).rejects.toThrow(); expectTree(f.root, expected);
        expect(f.host.flushSettings).toHaveBeenCalledTimes(1); expect(f.host.publishNativeEffect).not.toHaveBeenCalled();
    });

    test.each([...contextLosses, ...libraryLosses])('%s drift inside the publication callback is fenced before writes', async (_kind, lose) => {
        const f = fixture(); f.add('other', sourceSet({ name: 'Other' })); let expected;
        f.host.publishNativeEffect = jest.fn(publish => { lose(f); expected = tree(f.root); publish(); });
        await expect(editNativeQuickReply(f.host, request())).rejects.toThrow(); expectTree(f.root, expected);
        expect(f.host.publishNativeEffect).toHaveBeenCalledTimes(1);
    });

    test('an absent library appearing while saves drain conflicts instead of becoming a new write target', async () => {
        const f = fixture(), gate = deferred(); fs.rmSync(f.directories.quickreplies, { recursive: true });
        f.host.flushSettings = () => gate.promise; const pending = editNativeQuickReply(f.host, request());
        fs.mkdirSync(f.directories.quickreplies); f.add('new', sourceSet()); const before = tree(f.root); gate.resolve();
        await expect(pending).rejects.toMatchObject({ status: 409 }); expectTree(f.root, before);
    });

    test('publication-time symlinks cannot redirect the selected file into another account', async () => {
        const f = fixture(), outside = fixture(), probe = path.join(f.root, 'probe');
        if (!symlink(outside.file, probe)) return; fs.unlinkSync(probe);
        const external = tree(outside.root); let expected;
        f.host.publishNativeEffect = jest.fn(publish => { fs.unlinkSync(f.file); fs.symlinkSync(outside.file, f.file); expected = tree(f.root); publish(); });
        await expect(editNativeQuickReply(f.host, request())).rejects.toMatchObject({ status: 409 });
        expectTree(f.root, expected); expectTree(outside.root, external);
    });

    test('generation process ownership is checked at publication independently of the live host', async () => {
        const f = fixture(); globalThis.DATA_ROOT = f.root; acquireGenerationOwner(f.root);
        const claim = path.join(f.root, '.generation-owner.lock', 'owner.json');
        f.host.publishNativeEffect = jest.fn(publish => {
            const owner = JSON.parse(fs.readFileSync(claim, 'utf8')); fs.writeFileSync(claim, JSON.stringify({ ...owner, nonce: 'replaced' })); publish();
        });
        const before = fs.readFileSync(f.file);
        await expect(editNativeQuickReply(f.host, request())).rejects.toMatchObject({ status: 409, code: 'conflict' });
        expect(fs.readFileSync(f.file).equals(before)).toBe(true);
    });

    test('a managed hook cannot claim success without publication or retain the callback for later replay', async () => {
        const f = fixture(), before = tree(f.root); let captured;
        f.host.publishNativeEffect = jest.fn(publish => { captured = publish; });
        await expect(editNativeQuickReply(f.host, request())).rejects.toMatchObject({ status: 409 });
        expect(() => captured()).toThrow(); expectTree(f.root, before);
    });

    test('late changes to an unselected file during temporary-file fsync are fenced before atomic rename', async () => {
        const f = fixture(), original = fs.readFileSync(f.file);
        const other = f.add('other', sourceSet({ name: 'Other' }));
        const concurrent = JSON.stringify(sourceSet({ name: 'Other', private: 'late writer' }));
        const fsync = fs.fsyncSync;
        let injected = false;
        jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
            if (!injected && fs.fstatSync(fd).isFile()) { injected = true; fs.writeFileSync(other, concurrent); }
            return fsync(fd);
        });
        const rename = jest.spyOn(fs, 'renameSync');
        await expect(editNativeQuickReply(f.host, request())).rejects.toMatchObject({ status: 409 });
        expect(injected).toBe(true); expect(rename).not.toHaveBeenCalled();
        expect(fs.readFileSync(f.file).equals(original)).toBe(true); expect(fs.readFileSync(other, 'utf8')).toBe(concurrent);
        expect(fs.readdirSync(f.directories.quickreplies).sort()).toEqual(['00-physical-name.json', 'other.json']);
    });

    test.each(['write', 'rename', 'file fsync', 'directory fsync'])('%s failure rejects without retry, false success, or in-memory legacy migration', async kind => {
        const f = fixture({ name: 'Target', quickReplySlots: [{ label: 'go', mes: 'legacy' }] });
        const before = fs.readFileSync(f.file), cache = structuredClone(f.session), failure = new Error(`${kind} failed`);
        let attempts = 0;
        if (kind === 'write') {
            jest.spyOn(fs, 'writeSync').mockImplementation(() => { attempts++; throw failure; });
        } else if (kind === 'rename') {
            jest.spyOn(fs, 'renameSync').mockImplementation(() => { attempts++; throw failure; });
        } else if (kind === 'file fsync') {
            const original = fs.fsyncSync;
            jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => { if (fs.fstatSync(fd).isFile()) { attempts++; throw failure; } return original(fd); });
        } else if (process.platform === 'win32') {
            const original = fs.lstatSync;
            jest.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
                if (file === f.directories.quickreplies && options === undefined) { attempts++; throw failure; }
                return original(file, options);
            });
        } else {
            const original = fs.fsyncSync;
            jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => { if (fs.fstatSync(fd).isDirectory()) { attempts++; throw failure; } return original(fd); });
        }
        await expect(editNativeQuickReply(f.host, request('update', { title: 'not committed' }))).rejects.toBe(failure);
        expect(attempts).toBe(1); expect(fs.readFileSync(f.file).equals(before)).toBe(true); expect(f.session).toEqual(cache);
        expect(f.host.publishNativeEffect).toHaveBeenCalledTimes(1);
    });

    test('post-rename directory synchronization failure reports uncertainty and does not replay the already-visible write', async () => {
        const f = fixture(), failure = new Error('post-rename directory fsync failed'); let renames = 0, syncFailures = 0;
        const rename = fs.renameSync;
        jest.spyOn(fs, 'renameSync').mockImplementation((...args) => { const result = rename(...args); renames++; return result; });
        if (process.platform === 'win32') {
            const lstat = fs.lstatSync;
            jest.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
                if (renames && file === f.directories.quickreplies && options === undefined) { syncFailures++; throw failure; }
                return lstat(file, options);
            });
        } else {
            const fsync = fs.fsyncSync;
            jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
                if (renames && fs.fstatSync(fd).isDirectory()) { syncFailures++; throw failure; }
                return fsync(fd);
            });
        }
        await expect(editNativeQuickReply(f.host, request('create', { label: 'visible once' }))).rejects.toBe(failure);
        expect(renames).toBe(1); expect(syncFailures).toBe(1);
        expect(f.read().qrList.filter(reply => reply.label === 'visible once')).toHaveLength(1);
        expect(f.host.publishNativeEffect).toHaveBeenCalledTimes(1);
    });
});
