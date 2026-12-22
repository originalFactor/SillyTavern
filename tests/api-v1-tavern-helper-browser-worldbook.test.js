import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import _ from 'lodash';
import { USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { writeSettings, readSettings } from '../dist/src/headless/session.js';
import { ApiError } from '../dist/src/headless/contract.js';
import { getWorldBook, saveWorldBook } from '../dist/src/headless/world-info-management.js';
import { createBrowserWorldbookService } from '../dist/src/headless/tavern-helper-browser-worldbook.js';
import { readTavernHelperWorldbookSnapshot, prepareTavernHelperWorldbookMutation, readTavernHelperLorebookSettings, prepareTavernHelperLorebookSettingsMutation, createNativeResourceApi } from '../dist/src/headless/tavern-helper-resource-api.js';
import {
    admitBrowserExecution, admitBrowserExecutionOperation, readBrowserExecutionGrant,
    saveBrowserExecutionGrant, stopBrowserExecution,
} from '../dist/src/headless/tavern-helper-browser-owner.js';

let root, session, selection, identity, owner, controller, service, previousDataRoot;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const file = (name = 'Book') => path.join(session.directories.worlds, `${name}.json`);
const journal = () => path.join(root, 'api-v1-tavern-helper-browser', sha(JSON.stringify([path.resolve(root), session.handle])), 'operations', `${owner.ownerId}.json`);
function newService(overrides = {}) {
    return createBrowserWorldbookService({ session, identity, selection: { ...selection }, selectionNow: () => selection,
        signal: controller.signal, assertActive() {}, async beforeCommit() {}, ...overrides });
}
function approvedOwner(capabilities = ['dom', 'data']) {
    const plan = { bundleDigest: sha('browser Worldbooks'), bridgeVersion: 'browser-v10', selection, scripts: [] };
    const grant = saveBrowserExecutionGrant(session, { expectedRevision: readBrowserExecutionGrant(session).revision, confirmExecution: true, capabilities, plan });
    owner = admitBrowserExecution(session, { admissionId: crypto.randomUUID(), expectedGrantRevision: grant.revision, plan }).owner;
    identity = { ownerId: owner.ownerId, executionId: owner.executionId, grantRevision: owner.grantRevision };
}
const stopOwner = () => stopBrowserExecution(session, { ownerId: owner.ownerId, executionId: owner.executionId, realmDestroyed: true });
const seed = (book = { entries: { 1: { uid: 1, content: 'Original', key: [], displayIndex: 0 } } }) => saveWorldBook(session, 'Book', { expectedRevision: null, book }).revision;
const mutate = (method, expectedRevision, entries = [], requestId = method) => service.dispatch('worldbooks.mutate', { method, name: 'Book', expectedRevision, ...(method === 'delete' ? {} : { entries }) }, requestId);
function deferred() {
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    return { promise, release };
}
beforeEach(() => {
    previousDataRoot = globalThis.DATA_ROOT; delete globalThis.DATA_ROOT;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-worldbook-native-'));
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, value]) => [key, path.join(root, value)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    writeSettings(directories, { username: 'Reader', extension_settings: {}, opaque: { preserve: ['all', 'settings'] } });
    session = { handle: 'native-browser-worldbook', directories, settings: {}, extensionSettings: {}, userName: 'Reader', characterAvatar: '' };
    selection = {}; controller = new AbortController(); approvedOwner(); service = newService();
});
afterEach(() => {
    controller.abort(); jest.restoreAllMocks();
    if (previousDataRoot === undefined) delete globalThis.DATA_ROOT; else globalThis.DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
});

describe('account-scoped modern browser Worldbook CRUD', () => {
    test('inspect distinguishes missing from corrupt and unsafe books and preserves native ordering and regex parsing', async () => {
        expect((await service.dispatch('worldbooks.inspect', { name: 'Missing' }, 'missing')).result).toEqual({ name: 'Missing', revision: null, entries: [] });
        const revision = seed({ entries: {
            1: { uid: 1, displayIndex: 8, content: 'Last', key: ['/foo/gi', '/invalid/[', 'plain'], keysecondary: ['/bar/m'] },
            3: { uid: 3, displayIndex: 2, content: 'First', extra: { regexLooking: '/literal/g', tag: { source: 'opaque', flags: 'g' } }, matchPersonaDescription: true },
            2: { uid: 2, displayIndex: 2, content: 'Tie', key: [] },
        } });
        const result = (await service.dispatch('worldbooks.inspect', { name: 'Book' }, 'inspect')).result;
        expect(result.revision).toBe(revision); expect(result.entries.map(entry => entry.uid)).toEqual([2, 3, 1]);
        expect(result.entries[2].strategy.keys).toEqual([{ source: 'foo', flags: 'gi' }, '/invalid/[', 'plain']);
        expect(result.entries[2].strategy.keys_secondary.keys).toEqual([{ source: 'bar', flags: 'm' }]);
        expect(result.entries[1]).toMatchObject({ matchPersonaDescription: true, extra: { regexLooking: '/literal/g', tag: { source: 'opaque', flags: 'g' } } });
        expect(readTavernHelperWorldbookSnapshot(session, 'Book').entries[2].strategy.keys[0]).toBeInstanceOf(RegExp);
        fs.writeFileSync(file('Corrupt'), '{');
        await expect(service.dispatch('worldbooks.inspect', { name: 'Corrupt' }, 'corrupt')).rejects.toMatchObject({ code: 'storage' });
        fs.mkdirSync(file('Directory'));
        await expect(service.dispatch('worldbooks.inspect', { name: 'Directory' }, 'directory')).rejects.toMatchObject({ code: 'storage' });
    });

    test.each(['create', 'upsert', 'replace'])('%s publishes complete normalized entries atomically and retains implicit fields and opaque extra', async method => {
        const revision = method === 'replace' ? seed() : null;
        const settingsFile = path.join(root, 'settings.json'), settings = fs.readFileSync(settingsFile), rename = fs.renameSync;
        const seen = [];
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === file()) seen.push(JSON.parse(fs.readFileSync(source, 'utf8')));
            return rename(source, destination);
        });
        const result = await mutate(method, revision, [
            { uid: 7, name: 'Full', strategy: { type: 'selective', keys: ['/word/gi'], keys_secondary: { logic: 'and_all', keys: ['secondary'] }, scan_depth: 3 },
                position: { type: 'outlet', role: 'assistant', depth: 2, order: 9 }, recursion: { prevent_incoming: true, delay_until: 2 }, effect: { sticky: 3 },
                content: 'Complete', probability: 77, group: 'group', triggers: ['normal'], matchPersonaDescription: true,
                characterFilter: { names: ['Ada'] }, extra: { nested: { untouched: '/opaque/g' }, wireLooking: { source: 'not-a-regex', flags: 'i' } } },
            { uid: 7, content: 'Duplicate uid resolved' }, {},
        ]);
        expect(result.result).toEqual({ fresh: true, requiresReview: true, ...(method === 'replace' ? {} : { value: true }) });
        expect(seen).toHaveLength(1); expect(Object.values(seen[0].entries).map(entry => entry.content)).toEqual(expect.arrayContaining(['Complete', 'Duplicate uid resolved', '']));
        const entries = readTavernHelperWorldbookSnapshot(session, 'Book').entries;
        expect(entries.map(entry => entry.uid).slice(0, 2)).toEqual([7, 8]);
        expect(entries[0]).toMatchObject({ name: 'Full', content: 'Complete', probability: 77, group: 'group', matchPersonaDescription: true,
            characterFilter: { isExclude: false, names: ['Ada'], tags: [] }, extra: { nested: { untouched: '/opaque/g' }, wireLooking: { source: 'not-a-regex', flags: 'i' } },
            position: { type: 'outlet', role: 'assistant', depth: 2, order: 9 }, effect: { sticky: 3, cooldown: null, delay: null } });
        expect(entries[1]).toMatchObject({ enabled: true, strategy: { type: 'constant', keys: [], scan_depth: 'same_as_global' }, position: { type: 'at_depth', role: 'system', depth: 4, order: 100 }, probability: 100 });
        expect(fs.readFileSync(settingsFile)).toEqual(settings);
        await expect(service.dispatch('worldbooks.inspect', { name: 'Book' }, 'old-realm')).rejects.toMatchObject({ code: 'conflict' });
    });

    test('upsert of an existing book returns false but still publishes and retires', async () => {
        const revision = seed(); expect((await mutate('upsert', revision, [])).result).toEqual({ fresh: true, requiresReview: true, value: false });
        expect(getWorldBook(session, 'Book').book).toEqual({ entries: {} });
    });
    test('delete removes only the book and leaves unrelated settings and chat bytes intact', async () => {
        const revision = seed(), chat = path.join(session.directories.groupChats, 'other.jsonl'), settingsFile = path.join(root, 'settings.json');
        fs.writeFileSync(chat, '{"chat_metadata":{"vendor":true},"opaque":true}\n{"mes":"Untouched","extra":{"opaque":true}}\n');
        const beforeChat = fs.readFileSync(chat), beforeSettings = fs.readFileSync(settingsFile);
        expect((await mutate('delete', revision)).result).toEqual({ fresh: true, requiresReview: true, value: true });
        expect(fs.existsSync(file())).toBe(false); expect(fs.readFileSync(chat)).toEqual(beforeChat); expect(fs.readFileSync(settingsFile)).toEqual(beforeSettings);
    });
    test.each(['create-existing', 'delete-missing'])('%s is a revision-checked fresh no-publication no-op that leaves the realm usable', async kind => {
        const revision = kind === 'create-existing' ? seed() : null, before = revision ? fs.readFileSync(file()) : null;
        const result = await mutate(kind === 'create-existing' ? 'create' : 'delete', revision);
        expect(result.result).toEqual({ fresh: true, requiresReview: false, value: false });
        expect((await service.dispatch('worldbooks.inspect', { name: 'Book' }, 'still-usable')).result.revision).toBe(revision);
        if (before) expect(fs.readFileSync(file())).toEqual(before); else expect(fs.existsSync(file())).toBe(false);
    });

    test.each(['create', 'upsert', 'replace', 'replace-legacy', 'delete'])('%s requires an exact expected revision even for a no-op', async method => {
        const revision = seed(), before = fs.readFileSync(file());
        expect(await mutate(method, null)).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(fs.readFileSync(file())).toEqual(before); service = newService();
        expect(await mutate(method, 'stale', [], 'stale')).toMatchObject({ error: { code: 'conflict' } });
        service = newService();
        const args = { method, name: 'Book', ...(method === 'delete' ? {} : { entries: [] }) };
        expect(await service.dispatch('worldbooks.mutate', args, 'missing-revision')).toMatchObject({ error: { code: 'validation' } });
        expect(getWorldBook(session, 'Book').revision).toBe(revision);
    });
    test.each(['replace', 'replace-legacy'])('%s missing fails without creating an empty book', async method => {
        expect(await mutate(method, null)).toMatchObject({ error: { code: 'not_found' } }); expect(fs.existsSync(file())).toBe(false);
    });
    test('updater-style external drift between inspect and mutate never overwrites the newer book', async () => {
        const revision = seed(); await service.dispatch('worldbooks.inspect', { name: 'Book' }, 'read');
        saveWorldBook(session, 'Book', { expectedRevision: revision, book: { entries: { 2: { uid: 2, content: 'External edit' } } } });
        const before = fs.readFileSync(file()); expect(await mutate('replace', revision, [{ content: 'Stale updater' }])).toMatchObject({ error: { code: 'conflict' } }); expect(fs.readFileSync(file())).toEqual(before);
    });

    test.each(['replace', 'replace-legacy'].flatMap(method => ['revision', 'owner', 'scope', 'abort', 'plan'].map(kind => [method, kind])))('%s rechecks %s after the whole-plan await and never publishes on drift', async (method, kind) => {
        const revision = seed(), before = fs.readFileSync(file());
        service = newService({ async beforeCommit() {
            if (kind === 'revision') fs.appendFileSync(file(), '\n');
            if (kind === 'owner') stopOwner();
            if (kind === 'scope') selection = { presetName: 'Changed' };
            if (kind === 'abort') controller.abort();
            if (kind === 'plan') throw new ApiError(409, 'conflict', 'Reviewed plan changed.');
        } });
        const pending = mutate(method, revision, [{ content: 'Never save' }]);
        if (kind === 'owner') await expect(pending).rejects.toMatchObject({ code: 'unknown' });
        else expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(file())).toEqual(kind === 'revision' ? Buffer.concat([before, Buffer.from('\n')]) : before);
    });
    test('native preparation is effect-free and creation publishes the complete book in one save', () => {
        const before = fs.readdirSync(session.directories.worlds), prepared = prepareTavernHelperWorldbookMutation(session, 'create', 'Book', null, [{ uid: 4, content: 'Full first publication' }]);
        expect(fs.readdirSync(session.directories.worlds)).toEqual(before); prepared.assertCurrent(); expect(fs.existsSync(file())).toBe(false);
        prepared.publish(); expect(getWorldBook(session, 'Book').book.entries[4].content).toBe('Full first publication');
    });
    test.each(['create', 'replace-legacy'])('%s pending and completed duplicates are observations only and changed fingerprints conflict', async method => {
        const revision = method === 'replace-legacy' ? seed() : null, before = revision ? fs.readFileSync(file()) : null;
        const entered = deferred(), release = deferred(), args = { method, name: 'Book', expectedRevision: revision, entries: [{ content: 'Once' }] };
        service = newService({ async beforeCommit() { entered.release(); await release.promise; } });
        const pending = service.dispatch('worldbooks.mutate', args, 'once'); await entered.promise;
        expect(await service.dispatch('worldbooks.mutate', args, 'once')).toMatchObject({ dispatchAuthorized: false, status: 'pending' });
        // The observation retires this realm; only the original in-flight request may otherwise have committed.
        release.release(); expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        if (before) expect(fs.readFileSync(file())).toEqual(before); else expect(fs.existsSync(file())).toBe(false);
        service = newService(); await expect(service.dispatch('worldbooks.mutate', { ...args, entries: [] }, 'once')).rejects.toMatchObject({ code: 'conflict' });
        service = newService(); expect(await service.dispatch('worldbooks.mutate', args, 'once')).toMatchObject({ dispatchAuthorized: false, error: { code: 'conflict' } });
    });
    test.each(['create', 'replace-legacy'])('%s completed successful receipts never return fresh data or replay publication', async method => {
        const revision = method === 'replace-legacy' ? seed() : null;
        const args = { method, name: 'Book', expectedRevision: revision, entries: [{ content: 'Once' }] };
        expect((await service.dispatch('worldbooks.mutate', args, 'once')).result).toEqual({ fresh: true, requiresReview: true, ...(method === 'create' ? { value: true } : {}) });
        const before = fs.readFileSync(file()), stamp = fs.statSync(file(), { bigint: true }).mtimeNs; service = newService();
        expect((await service.dispatch('worldbooks.mutate', args, 'once')).result).toEqual({ fresh: false, requiresReview: true });
        expect(fs.readFileSync(file())).toEqual(before); expect(fs.statSync(file(), { bigint: true }).mtimeNs).toBe(stamp);
    });
    test('unknown retained receipt never runs preparation or replays', async () => {
        const args = { method: 'create', name: 'Book', expectedRevision: null, entries: [] };
        admitBrowserExecutionOperation(session, identity, { requestId: 'unknown', operation: 'worldbooks.mutate', args });
        const ledger = JSON.parse(fs.readFileSync(journal(), 'utf8')); Object.values(ledger.requests)[0].status = 'unknown'; fs.writeFileSync(journal(), JSON.stringify(ledger));
        const beforeCommit = jest.fn(); service = newService({ beforeCommit });
        expect(await service.dispatch('worldbooks.mutate', args, 'unknown')).toEqual({ dispatchAuthorized: false, status: 'unknown' });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(fs.existsSync(file())).toBe(false);
    });

    test.each(['preexisting', 'after-await'])('reference-protected delete rejects %s bindings without unlinking or changing references', async kind => {
        const revision = seed(), before = fs.readFileSync(file());
        const bind = () => { const settings = readSettings(session.directories); settings.world_info_settings = { world_info: { globalSelect: ['Book'], charLore: [] } }; writeSettings(session.directories, settings); };
        if (kind === 'preexisting') bind(); else service = newService({ async beforeCommit() { bind(); } });
        expect(await mutate('delete', revision)).toMatchObject({ error: { code: 'conflict' } }); expect(fs.readFileSync(file())).toEqual(before);
        expect(readSettings(session.directories).world_info_settings.world_info.globalSelect).toEqual(['Book']);
    });
    test.each(['corrupt', 'oversized', 'unsafe', 'catalog'])('rejects %s storage without treating it as missing or replacing it', async kind => {
        if (kind === 'corrupt') fs.writeFileSync(file(), '{');
        if (kind === 'oversized') fs.writeFileSync(file(), ' '.repeat(4_194_305));
        if (kind === 'unsafe') fs.mkdirSync(file());
        if (kind === 'catalog') for (let index = 0; index < 513; index++) fs.writeFileSync(file(`Book-${index}`), '{"entries":{}}');
        expect(await mutate('create', null, [])).toMatchObject({ error: { code: kind === 'catalog' ? 'validation' : 'storage' } });
        if (kind === 'catalog') expect(fs.existsSync(file())).toBe(false);
    });
    test('a known final linked-delete preflight rejection remains a no-publication conflict, not unknown', async () => {
        const revision = seed(), before = fs.readFileSync(file()), readdir = fs.readdirSync;
        let inventories = 0;
        jest.spyOn(fs, 'readdirSync').mockImplementation((directory, ...args) => {
            if (directory === session.directories.characters && ++inventories === 3) throw new ApiError(409, 'conflict', 'Book acquired a binding before unlink.');
            return readdir(directory, ...args);
        });
        expect(await mutate('delete', revision)).toMatchObject({ status: 'done', error: { code: 'conflict' } });
        expect(fs.readFileSync(file())).toEqual(before);
    });
    test('retains source-safe negative and large UIDs without coercion', async () => {
        expect((await mutate('create', null, [{ uid: -1, content: 'Negative' }, { uid: Number.MAX_SAFE_INTEGER, content: 'Large' }])).result).toEqual({ fresh: true, requiresReview: true, value: true });
        expect(readTavernHelperWorldbookSnapshot(session, 'Book').entries.map(entry => entry.uid)).toEqual([-1, Number.MAX_SAFE_INTEGER]);
    });
    test.each([
        { uid: NaN }, { uid: Infinity }, { uid: 1.5 }, { uid: Number.MAX_SAFE_INTEGER + 1 }, { uid: '__proto__' },
        { strategy: { keys: [{}] } }, { strategy: { keys: 'not-an-array' } }, { position: [] }, { content: false }, { characterFilter: { names: 'bad' } },
    ])('rejects malformed source entries before native UID collision and conversion: %j', async entry => {
        expect(await mutate('create', null, [entry])).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } }); expect(fs.existsSync(file())).toBe(false);
    });
    test('enforces final normalized 4MiB size and the 20000 entry bound without any empty publication', async () => {
        expect(await mutate('create', null, [{ content: 'x'.repeat(4_194_304) }])).toMatchObject({ error: { code: 'validation' } }); expect(fs.existsSync(file())).toBe(false);
        service = newService(); expect(await mutate('create', null, Array.from({ length: 20001 }, () => ({})), 'too-many')).toMatchObject({ error: { code: 'validation' } }); expect(fs.existsSync(file())).toBe(false);
    });
    test.each([
        { method: 'create', name: 'Book', expectedRevision: null },
        { method: 'upsert', name: 'Book', expectedRevision: null },
        { method: 'replace', name: 'Book', expectedRevision: null },
        { method: 'replace-legacy', name: 'Book', expectedRevision: null },
        { method: 'replace-legacy', name: 'Book', entries: [] },
        { method: 'delete', name: 'Book', expectedRevision: null, entries: [] },
        { method: 'create', name: 'Book', expectedRevision: null, entries: [], render: 'immediate' },
    ])('requires exact method-specific wire fields: %j', async args => {
        expect(await service.dispatch('worldbooks.mutate', args, 'wire-fields')).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        expect(fs.existsSync(file())).toBe(false);
    });
    test.each(['inspect', 'mutate'])('%s requires explicit data approval without requiring selected chat', async operation => {
        stopOwner(); approvedOwner(['dom']); service = newService();
        await expect(service.dispatch(`worldbooks.${operation}`, operation === 'inspect' ? { name: 'Book' } : { method: 'create', name: 'Book', expectedRevision: null, entries: [] }, 'denied')).rejects.toMatchObject({ code: 'confirmation_required' }); expect(fs.existsSync(file())).toBe(false);
    });
    test('publication failure after atomic rename is unknown, retained permanently and never replayed', async () => {
        const rename = fs.renameSync;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => { const result = rename(source, destination); if (destination === file()) throw Object.assign(new Error('After publication'), { code: 'EIO' }); return result; });
        expect(await mutate('create', null, [{ content: 'Saved' }])).toMatchObject({ error: { code: 'unknown' } });
        expect(Object.values(getWorldBook(session, 'Book').book.entries).map(entry => entry.content)).toEqual(['Saved']);
        const before = fs.readFileSync(file()); service = newService(); expect(await mutate('create', null, [{ content: 'Saved' }])).toMatchObject({ dispatchAuthorized: false, error: { code: 'unknown' } }); expect(fs.readFileSync(file())).toEqual(before);
    });
    test('post-unlink failure is unknown and cannot replay deletion', async () => {
        const revision = seed(), unlink = fs.unlinkSync;
        jest.spyOn(fs, 'unlinkSync').mockImplementation(target => { const result = unlink(target); if (target === file()) throw Object.assign(new Error('After unlink'), { code: 'EIO' }); return result; });
        expect(await mutate('delete', revision)).toMatchObject({ error: { code: 'unknown' } }); expect(fs.existsSync(file())).toBe(false);
        service = newService(); expect(await mutate('delete', revision)).toMatchObject({ dispatchAuthorized: false, error: { code: 'unknown' } });
    });
    test('receipt failure after publication fences the owner and never authorizes replay', async () => {
        const rename = fs.renameSync, target = journal();
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => { if (destination === target && fs.existsSync(file())) throw Object.assign(new Error('Receipt persistence failed'), { code: 'EIO' }); return rename(source, destination); });
        await expect(mutate('create', null, [{ content: 'Saved before receipt' }])).rejects.toMatchObject({ code: 'unknown' });
        const before = fs.readFileSync(file()); service = newService(); await expect(mutate('create', null, [{ content: 'Saved before receipt' }])).rejects.toMatchObject({ code: 'conflict' }); expect(fs.readFileSync(file())).toEqual(before);
    });
    test('admission failure starts neither preparation nor publication', async () => {
        const rename = fs.renameSync, target = journal(), beforeCommit = jest.fn(); service = newService({ beforeCommit });
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => { if (destination === target) throw Object.assign(new Error('Admission persistence failed'), { code: 'EIO' }); return rename(source, destination); });
        await expect(mutate('create', null, [])).rejects.toMatchObject({ code: 'storage' }); expect(beforeCommit).not.toHaveBeenCalled(); expect(fs.existsSync(file())).toBe(false);
    });
});

describe('account-scoped raw native browser Worldbook imports', () => {
    const raw = entries => JSON.stringify({ entries, name: 'Not the filename', originalData: { ignored: true }, extensions: { discarded: true } });
    const args = (content, expectedRevision = null) => ({ method: 'import-raw', name: 'Book', expectedRevision, content });
    const importRaw = (content, revision = null, requestId = 'raw') => service.dispatch('worldbooks.mutate', args(content, revision), requestId);

    test.each([false, true])('publishes entries-only raw native bytes without helper projection when replacing=%s', async replacing => {
        const revision = replacing ? seed({ entries: { old: { uid: 'not-a-helper-uid', content: 'Old' } }, oldMetadata: true }) : null;
        expect((await service.dispatch('worldbooks.inspect', { name: 'Book', format: 'revision' }, 'revision')).result).toEqual({ name: 'Book', revision });
        const entries = { '007': { uid: 'opaque-uid', content: '{{setglobalvar::never::yes}} literal', key: ['/raw/g'], vendorRaw: { nested: [true, 42] }, position: 'unprojected' } };
        const settings = fs.readFileSync(path.join(root, 'settings.json'));
        expect((await importRaw(raw(entries), revision)).result).toEqual({ fresh: true, requiresReview: true });
        expect(getWorldBook(session, 'Book').book).toEqual({ entries });
        expect(fs.readFileSync(path.join(root, 'settings.json'))).toEqual(settings);
        await expect(service.dispatch('worldbooks.inspect', { name: 'Book', format: 'revision' }, 'retired')).rejects.toMatchObject({ code: 'conflict' });
    });

    test('raw preparation is effect-free and fences full existing bytes and catalog before publication', () => {
        const revision = seed(), before = fs.readFileSync(file());
        const prepared = prepareTavernHelperWorldbookMutation(session, 'import-raw', 'Book', revision, raw({ 9: { content: 'Raw', vendorRaw: true } }));
        expect(prepared.value).toBeUndefined(); expect(fs.readFileSync(file())).toEqual(before);
        saveWorldBook(session, 'Other', { expectedRevision: null, book: { entries: {} } });
        expect(() => prepared.assertCurrent()).toThrow('catalog changed');
        expect(fs.readFileSync(file())).toEqual(before);
    });

    test.each(['{', 'null', '[]', '{}', '{"entries":[]}', '{"entries":{"0":null}}', '{"entries":{"0":{"content":9}}}', '{"entries":{"0":{"content":"x","keysecondary":[4]}}}'])('invalid raw document never overwrites or creates: %s', async content => {
        const revision = seed(), before = fs.readFileSync(file());
        expect(await importRaw(content, revision)).toMatchObject({ error: { code: 'validation' } });
        expect(fs.readFileSync(file())).toEqual(before);
        service = newService();
        expect(await service.dispatch('worldbooks.mutate', { ...args(content), name: 'Missing' }, 'new-invalid')).toMatchObject({ error: { code: 'validation' } });
        expect(fs.existsSync(file('Missing'))).toBe(false);
    });

    test.each(['document', 'utf8', 'entries', 'native-bytes'])('bounds raw %s without empty publication', async kind => {
        const content = kind === 'document' ? raw({}) + ' '.repeat(4_194_304)
            : kind === 'utf8' ? JSON.stringify({ entries: {}, ignored: '界'.repeat(1_398_102) })
                : kind === 'entries' ? raw(Object.fromEntries(Array.from({ length: 20001 }, (_, uid) => [uid, { content: '' }])))
                    : '{"entries":{"0":{"content":"' + 'x'.repeat(4_193_304) + '","opaque":[' + Array(100).fill('1e20').join(',') + ']}}}';
        expect(await importRaw(content)).toMatchObject({ error: { code: 'validation' } });
        expect(fs.existsSync(file())).toBe(false);
    });

    test('requires exact raw method fields and data grant before admission', async () => {
        const content = raw({});
        for (const input of [{ ...args(content), entries: [] }, { method: 'import-raw', name: 'Book', content }, args({ entries: {} })]) {
            expect(await service.dispatch('worldbooks.mutate', input, crypto.randomUUID())).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        }
        stopOwner(); approvedOwner(['dom']); service = newService();
        await expect(importRaw(content)).rejects.toMatchObject({ code: 'confirmation_required' });
        expect(fs.existsSync(file())).toBe(false);
    });

    test.each(['revision', 'catalog', 'owner', 'scope', 'abort', 'plan'])('raw import rejects %s drift at final whole-plan guard', async kind => {
        const revision = seed(), before = fs.readFileSync(file());
        service = newService({ async beforeCommit() {
            if (kind === 'revision') fs.appendFileSync(file(), '\n');
            if (kind === 'catalog') saveWorldBook(session, 'Other', { expectedRevision: null, book: { entries: {} } });
            if (kind === 'owner') stopOwner();
            if (kind === 'scope') selection = { presetName: 'Changed' };
            if (kind === 'abort') controller.abort();
            if (kind === 'plan') throw new ApiError(409, 'conflict', 'Reviewed source changed.');
        } });
        const pending = importRaw(raw({ 1: { content: 'Never publish' } }), revision);
        if (kind === 'owner') await expect(pending).rejects.toMatchObject({ code: 'unknown' });
        else expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(file())).toEqual(kind === 'revision' ? Buffer.concat([before, Buffer.from('\n')]) : before);
    });

    test('stale raw revision and unsafe existing native storage cannot be overwritten', async () => {
        const revision = seed(), before = fs.readFileSync(file());
        expect(await importRaw(raw({}), null)).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(file())).toEqual(before);
        service = newService(); fs.writeFileSync(file(), '{');
        expect(await importRaw(raw({}), revision, 'corrupt')).toMatchObject({ error: { code: 'storage' } });
        expect(fs.readFileSync(file(), 'utf8')).toBe('{');
    });

    test('pending raw duplicate retires without publication and changed fingerprints conflict', async () => {
        const entered = deferred(), release = deferred(), input = args(raw({ 0: { content: 'Once' } }));
        service = newService({ async beforeCommit() { entered.release(); await release.promise; } });
        const pending = service.dispatch('worldbooks.mutate', input, 'once'); await entered.promise;
        expect(await service.dispatch('worldbooks.mutate', input, 'once')).toMatchObject({ dispatchAuthorized: false, status: 'pending' });
        release.release(); expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.existsSync(file())).toBe(false);
        service = newService();
        await expect(service.dispatch('worldbooks.mutate', { ...input, content: raw({}) }, 'once')).rejects.toMatchObject({ code: 'conflict' });
    });

    test('completed raw receipts are observations only and never replay publication', async () => {
        const content = raw({ 0: { content: 'Once', vendorRaw: true } });
        expect((await importRaw(content)).result).toEqual({ fresh: true, requiresReview: true });
        const before = fs.readFileSync(file()), stamp = fs.statSync(file(), { bigint: true }).mtimeNs;
        service = newService();
        expect((await importRaw(content)).result).toEqual({ fresh: false, requiresReview: true });
        expect(fs.readFileSync(file())).toEqual(before); expect(fs.statSync(file(), { bigint: true }).mtimeNs).toBe(stamp);
    });

    test('unknown retained raw receipt never prepares or publishes', async () => {
        const input = args(raw({}));
        admitBrowserExecutionOperation(session, identity, { requestId: 'unknown', operation: 'worldbooks.mutate', args: input });
        const ledger = JSON.parse(fs.readFileSync(journal(), 'utf8')); Object.values(ledger.requests)[0].status = 'unknown'; fs.writeFileSync(journal(), JSON.stringify(ledger));
        const beforeCommit = jest.fn(); service = newService({ beforeCommit });
        expect(await service.dispatch('worldbooks.mutate', input, 'unknown')).toEqual({ dispatchAuthorized: false, status: 'unknown' });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(fs.existsSync(file())).toBe(false);
    });

    test.each(['publication', 'receipt'])('raw %s failure is permanently uncertain and never replayed', async kind => {
        const content = raw({ 0: { content: 'Saved', vendorRaw: true } }), rename = fs.renameSync, target = journal();
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (kind === 'receipt' && destination === target && fs.existsSync(file())) throw Object.assign(new Error('Receipt persistence failed'), { code: 'EIO' });
            const result = rename(source, destination);
            if (kind === 'publication' && destination === file()) throw Object.assign(new Error('After publication'), { code: 'EIO' });
            return result;
        });
        const pending = importRaw(content);
        if (kind === 'receipt') await expect(pending).rejects.toMatchObject({ code: 'unknown' });
        else expect(await pending).toMatchObject({ error: { code: 'unknown' } });
        expect(getWorldBook(session, 'Book').book).toEqual({ entries: { 0: { content: 'Saved', vendorRaw: true } } });
        const before = fs.readFileSync(file()); service = newService();
        if (kind === 'receipt') await expect(importRaw(content)).rejects.toMatchObject({ code: 'conflict' });
        else expect(await importRaw(content)).toMatchObject({ dispatchAuthorized: false, error: { code: 'unknown' } });
        expect(fs.readFileSync(file())).toEqual(before);
    });
});

describe('account-scoped legacy browser Lorebook entries', () => {
    test('legacy inspection uses UID enumeration, raw keyword strings and sparse source fields without changing modern reads', async () => {
        expect((await service.dispatch('worldbooks.inspect', { name: 'Missing', format: 'legacy' }, 'missing-legacy')).result).toEqual({ name: 'Missing', revision: null, entries: [] });
        const revision = seed({ entries: {
            9: { uid: 9, displayIndex: 0, content: 'Display first', key: ['/foo/gi', '/invalid/[', 'plain'], keysecondary: ['/bar/m'] },
            2: { uid: 2, displayIndex: 8, content: 'UID first', key: [], keysecondary: [] },
            7: { content: 'Sparse' },
        } });
        const native = readTavernHelperWorldbookSnapshot(session, 'Book', 'legacy');
        const wire = (await service.dispatch('worldbooks.inspect', { name: 'Book', format: 'legacy' }, 'legacy')).result;
        expect(wire).toEqual(native); expect(wire.revision).toBe(revision);
        expect(wire.entries.map(entry => entry.uid)).toEqual([2, undefined, 9]);
        expect(wire.entries[2]).toMatchObject({ display_index: 0, keys: ['/foo/gi', '/invalid/[', 'plain'], filters: ['/bar/m'] });
        expect(native.entries[2].key).toBe(native.entries[2].keys); expect(native.entries[2].filter).toBe(native.entries[2].filters);
        native.entries[2].key.push('Detached');
        expect(readTavernHelperWorldbookSnapshot(session, 'Book', 'legacy').entries[2].keys).toEqual(['/foo/gi', '/invalid/[', 'plain']);
        expect(wire.entries[1]).toMatchObject({ content: 'Sparse', enabled: true, type: 'selective', position: 'at_depth_as_system', depth: null, scan_depth: 'same_as_global', sticky: null });
        for (const field of ['uid', 'display_index', 'comment', 'keys', 'filters', 'order', 'probability', 'logic', 'group', 'delay_until_recursion']) expect(wire.entries[1][field]).toBeUndefined();
        const modern = (await service.dispatch('worldbooks.inspect', { name: 'Book' }, 'modern')).result;
        expect(modern.entries.map(entry => entry.uid)).toEqual([9, 2, 0]);
        expect(modern.entries[0].strategy.keys[0]).toEqual({ source: 'foo', flags: 'gi' });
        expect((await service.dispatch('worldbooks.inspect', { name: 'Book', format: 'modern' }, 'bad-format')).error.code).toBe('validation');
    });

    test('native legacy preparation reuses source defaults, quadratic UID wrapping and global display maxima without mutating input', () => {
        const revision = seed(), before = fs.readFileSync(file());
        const random = jest.spyOn(_, 'random').mockReturnValue(999_999);
        const entries = [
            { uid: 999_999, content: 'First auto', keys: ['/raw/gi'], filters: ['secondary'], key: ['ignored'], filter: ['ignored'] },
            { display_index: 80, type: 'constant', position: 'after_author_note', depth: null, delay_until_recursion: true, ignored: true },
            { uid: 999_999, content: 'Second auto', sticky: -3, cooldown: null, delay: null },
            { content: 'Third auto', position: 'at_depth_as_user', depth: 2, logic: 'and_all', enabled: false,
                scan_depth: 3, case_sensitive: true, match_whole_words: false, use_group_scoring: 'same_as_global', automation_id: 'auto',
                exclude_recursion: true, prevent_recursion: true, delay_until_recursion: 2, group: 'group', group_prioritized: true, group_weight: 42, probability: 70 },
        ];
        const original = structuredClone(entries), prepared = prepareTavernHelperWorldbookMutation(session, 'replace-legacy', 'Book', revision, entries);
        expect(prepared.changed).toBe(true); expect(prepared.value).toBeUndefined();
        expect(fs.readFileSync(file())).toEqual(before); prepared.assertCurrent(); prepared.publish(); expect(entries).toEqual(original);
        const raw = getWorldBook(session, 'Book').book.entries;
        expect(Object.values(raw).map(entry => [entry.uid, entry.displayIndex])).toEqual([[0, 80], [4, 82], [13, 83], [999_999, 81]]);
        expect(random.mock.calls).toEqual([[0, 999_999], [0, 999_999]]);
        expect(raw[999_999]).toMatchObject({ key: ['/raw/gi'], keysecondary: ['secondary'], selective: true, constant: false, vectorized: false, addMemo: true, order: 100, probability: 100, useProbability: true, position: 0, role: 0, depth: 4, matchPersonaDescription: false });
        expect(raw[0]).toMatchObject({ content: '', constant: true, vectorized: false, selective: true, position: 3, role: null, depth: 4, delayUntilRecursion: true });
        expect(raw[0]).not.toHaveProperty('ignored');
        expect(raw[4]).toMatchObject({ sticky: -3, cooldown: 0, delay: 0 });
        expect(raw[13]).toMatchObject({ position: 4, role: 1, depth: 2, selectiveLogic: 3, disable: true, scanDepth: 3, caseSensitive: true, matchWholeWords: false,
            useGroupScoring: null, automationId: 'auto', excludeRecursion: true, preventRecursion: true, delayUntilRecursion: 2, group: 'group', groupOverride: true, groupWeight: 42, probability: 70 });
    });

    test('legacy snapshot replacement drops opaque native fields and ignores bounded unknown fields and deprecated aliases', async () => {
        const revision = seed({ opaque: { book: true }, entries: { 7: { uid: 7, content: 'Keep', key: ['primary'], keysecondary: ['secondary'], displayIndex: 9,
            extra: { retainedOnlyUntilLegacyRewrite: true }, matchPersonaDescription: true, characterFilter: { names: ['Ada'] } } } });
        const [entry] = (await service.dispatch('worldbooks.inspect', { name: 'Book', format: 'legacy' }, 'projection')).result.entries;
        const result = await mutate('replace-legacy', revision, [{ ...JSON.parse(JSON.stringify(entry)), key: ['ignored'], filter: ['ignored'], extra: { ignored: true },
            matchPersonaDescription: true, ignored: { nested: [null, true, 'bounded'] } }, { uid: 8, key: ['deprecated only'], filter: ['deprecated only'] }]);
        expect(result.result).toEqual({ fresh: true, requiresReview: true });
        const book = getWorldBook(session, 'Book').book;
        expect(book).not.toHaveProperty('opaque');
        expect(book.entries[7]).toMatchObject({ key: ['primary'], keysecondary: ['secondary'], matchPersonaDescription: false, selective: true, addMemo: true, useProbability: true });
        for (const field of ['extra', 'characterFilter', 'ignored']) expect(book.entries[7]).not.toHaveProperty(field);
        expect(book.entries[8]).toMatchObject({ key: [], keysecondary: [] });
        await expect(service.dispatch('worldbooks.inspect', { name: 'Book', format: 'legacy' }, 'retired')).rejects.toMatchObject({ code: 'conflict' });
    });

    test.each(['populated', 'empty'])('empty legacy replacement of a %s book still publishes once and retires', async kind => {
        const revision = kind === 'empty' ? seed({ entries: {} }) : seed(), rename = fs.renameSync, publications = [];
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === file()) publications.push(JSON.parse(fs.readFileSync(source, 'utf8')));
            return rename(source, destination);
        });
        expect((await mutate('replace-legacy', revision, [])).result).toEqual({ fresh: true, requiresReview: true });
        expect(publications).toEqual([{ entries: {} }]); expect(getWorldBook(session, 'Book').book).toEqual({ entries: {} });
        await expect(service.dispatch('worldbooks.inspect', { name: 'Book' }, 'after-empty')).rejects.toMatchObject({ code: 'conflict' });
    });

    test('legacy replacement preserves safe negative and large UIDs and fractional display indexes', async () => {
        const revision = seed();
        expect((await mutate('replace-legacy', revision, [{ uid: -1, display_index: -2.5 }, { uid: Number.MAX_SAFE_INTEGER, display_index: 4.5 }, { uid: 3 }])).result).toEqual({ fresh: true, requiresReview: true });
        const raw = getWorldBook(session, 'Book').book.entries;
        expect(raw[-1]).toMatchObject({ uid: -1, displayIndex: -2.5 });
        expect(raw[Number.MAX_SAFE_INTEGER]).toMatchObject({ uid: Number.MAX_SAFE_INTEGER, displayIndex: 4.5 });
        expect(raw[3].displayIndex).toBe(5.5);
    });

    test.each([
        { uid: NaN }, { uid: Infinity }, { uid: 1.5 }, { uid: Number.MAX_SAFE_INTEGER + 1 }, { uid: '__proto__' },
        { display_index: Infinity }, { display_index: null }, { content: false }, { comment: 1 }, { enabled: 1 },
        { type: 'invalid' }, { position: 'outlet' }, { logic: 'invalid' }, { keys: [{}] }, { filters: 'bad' },
        { key: [false] }, { filter: null }, { keys: Array(1) }, { depth: 'bad' }, { order: NaN }, { probability: false },
        { scan_depth: null }, { case_sensitive: null }, { match_whole_words: 1 }, { use_group_scoring: 'bad' }, { automation_id: false },
        { exclude_recursion: null }, { prevent_recursion: 1 }, { delay_until_recursion: 'bad' }, { group: [] },
        { group_prioritized: 'bad' }, { group_weight: Infinity }, { sticky: false }, { cooldown: 'bad' }, { delay: [] },
    ])('legacy rejects malformed known fields before conversion and UID allocation: %j', async entry => {
        const revision = seed(), before = fs.readFileSync(file());
        expect(await mutate('replace-legacy', revision, [entry])).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        expect(fs.readFileSync(file())).toEqual(before);
    });

    test.each([undefined, null, {}, [null], Array(1)].map(entries => [entries]))('legacy requires a dense array of partial objects: %j', async entries => {
        const revision = seed(), before = fs.readFileSync(file());
        expect(await service.dispatch('worldbooks.mutate', { method: 'replace-legacy', name: 'Book', expectedRevision: revision, entries }, 'malformed-array')).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        expect(fs.readFileSync(file())).toEqual(before);
    });

    test.each(['native-bytes', 'entry-count', 'unknown-bytes', 'unknown-depth', 'unknown-function'])('legacy enforces %s limits before publication', async kind => {
        const revision = seed(), before = fs.readFileSync(file());
        let entries = [{}];
        if (kind === 'native-bytes') entries = [{ content: 'x'.repeat(4_194_304) }];
        if (kind === 'entry-count') entries = Array.from({ length: 20001 }, () => ({}));
        if (kind === 'unknown-bytes') entries = [{ ignored: 'x'.repeat(8 * 1024 * 1024) }];
        if (kind === 'unknown-depth') { let nested = null; for (let index = 0; index < 98; index++) nested = { nested }; entries = [{ ignored: nested }]; }
        if (kind === 'unknown-function') entries = [{ ignored() {} }];
        const pending = mutate('replace-legacy', revision, entries);
        if (kind.startsWith('unknown-')) await expect(pending).rejects.toMatchObject({ code: 'validation' });
        else expect(await pending).toMatchObject({ error: { code: 'validation' } });
        expect(fs.readFileSync(file())).toEqual(before);
    });
});

describe('source Lorebook settings shared native preparation and browser bridge', () => {
    const settingsFile = () => path.join(session.directories.root, 'settings.json');
    const inspect = async () => (await service.dispatch('worldbooks.settings.inspect', {}, 'settings-read')).result;
    const change = (expectedRevision, patch, requestId = 'settings-change') => service.dispatch('worldbooks.settings.mutate', { expectedRevision, patch }, requestId);
    function seedSettings() {
        seed();
        for (const name of ['Extra', 'Hidden']) saveWorldBook(session, name, { expectedRevision: null, book: { entries: {} } });
        const settings = readSettings(session.directories);
        settings.oai_settings = { chat_completion_source: 'custom', custom_url: 'https://provider.invalid', custom_model: 'preserved' };
        settings.world_info_settings = {
            world_info_depth: 2, world_info_budget: 25, world_info_budget_cap: 512, world_info_min_activations: 3,
            world_info_min_activations_depth_max: 4, world_info_max_recursion_steps: 5, world_info_character_strategy: 2,
            world_info_include_names: true, world_info_recursive: true, world_info_case_sensitive: false,
            world_info_match_whole_words: true, world_info_use_group_scoring: false, world_info_overflow_alert: true,
            opaque_world: { preserve: ['source', 'fields'] },
            world_info: { globalSelect: ['Book'], charLore: [
                { name: 'Ada', extraBooks: ['Book'], opaque: 1 }, { name: 'Ada', extraBooks: ['Hidden'], opaque: 2 },
            ], opaque_bindings: { nested: true } },
        };
        writeSettings(session.directories, settings);
    }
    beforeEach(seedSettings);

    test('full native and browser reads retain stored budget values, are detached, and create no receipt', async () => {
        const before = fs.readFileSync(journal());
        const native = readTavernHelperLorebookSettings(session), result = await inspect();
        expect(result).toEqual({ revision: expect.any(String), value: {
            selected_global_lorebooks: ['Book'], scan_depth: 2, context_percentage: 25, budget_cap: 512,
            min_activations: 3, max_depth: 4, max_recursion_steps: 5, insertion_strategy: 'global_first',
            include_names: true, recursive: true, case_sensitive: false, match_whole_words: true, use_group_scoring: false, overflow_alert: true,
        } });
        expect(result.value).toEqual(native);
        expect((await service.dispatch('worldbooks.bindings.inspect', { scope: 'global' }, 'binding-read')).result.revision).toBe(result.revision);
        native.selected_global_lorebooks.push('Extra'); result.value.selected_global_lorebooks.length = 0;
        expect(readTavernHelperLorebookSettings(session).selected_global_lorebooks).toEqual(['Book']);
        expect(fs.readFileSync(journal())).toEqual(before);
    });
    test('native setter and preparation share getter-once filtering and cancellation before validation or publication', () => {
        const api = createNativeResourceApi({ session: () => session, selection: () => selection, assertActive() {}, diagnostic() {} });
        let reads = 0;
        const patch = { get scan_depth() { reads++; return 8; }, ignored: { opaque: true }, recursive: undefined };
        const before = fs.readFileSync(settingsFile());
        const prepared = prepareTavernHelperLorebookSettingsMutation(session, patch, () => {});
        expect(reads).toBe(1); expect(prepared.changed).toBe(true); expect(fs.readFileSync(settingsFile())).toEqual(before);
        prepared.assertCurrent(); prepared.publish(); expect(reads).toBe(1);
        expect(readTavernHelperLorebookSettings(session).scan_depth).toBe(8);
        api.setLorebookSettings({ scan_depth: 9 }); expect(api.getLorebookSettings().scan_depth).toBe(9);
        const saved = fs.readFileSync(settingsFile()), order = [];
        expect(() => prepareTavernHelperLorebookSettingsMutation(session, {
            get budget_cap() { order.push('getter'); return 600; },
        }, () => { order.push('guard'); throw new ApiError(409, 'conflict', 'Stopped'); })).toThrow('Stopped');
        expect(order).toEqual(['getter', 'guard']); expect(fs.readFileSync(settingsFile())).toEqual(saved);
    });
    test('scalar and global selections publish once, preserve duplicate charLore, opaque and provider settings, and retire', async () => {
        const { revision } = await inspect(), before = readSettings(session.directories), rename = fs.renameSync, published = [];
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === settingsFile()) published.push(JSON.parse(fs.readFileSync(source, 'utf8')));
            return rename(source, destination);
        });
        expect((await change(revision, { scan_depth: 11, context_percentage: 26.5, budget_cap: 513.5, overflow_alert: false, insertion_strategy: 'character_first', recursive: false, selected_global_lorebooks: ['Extra'], ignored: { nested: true } })).result).toEqual({ fresh: true, requiresReview: true });
        expect(published).toHaveLength(1);
        const after = readSettings(session.directories);
        expect(after).toEqual({ ...before, world_info_settings: { ...before.world_info_settings,
            world_info_depth: 11, world_info_budget: 26.5, world_info_budget_cap: 513.5, world_info_overflow_alert: false, world_info_character_strategy: 1, world_info_recursive: false,
            world_info: { ...before.world_info_settings.world_info, globalSelect: ['Extra'] },
        } });
        await expect(inspect()).rejects.toMatchObject({ code: 'conflict' });
    });
    test.each([{}, { unknown: { bounded: ['json'] } }, { scan_depth: 2, recursive: true, context_percentage: 25, budget_cap: 512, overflow_alert: true }])('empty, unknown or scalar-unchanged patch is a fresh no-op: %j', async patch => {
        const { revision } = await inspect(), before = fs.readFileSync(settingsFile()), stamp = fs.statSync(settingsFile(), { bigint: true }).mtimeNs;
        const native = prepareTavernHelperLorebookSettingsMutation(session, { ...patch, include_names: undefined }, () => {});
        expect(native.changed).toBe(false); native.assertCurrent(); native.publish();
        expect((await change(revision, patch)).result).toEqual({ fresh: true, requiresReview: false });
        expect((await inspect()).revision).toBe(revision);
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(fs.statSync(settingsFile(), { bigint: true }).mtimeNs).toBe(stamp);
    });
    test('equal-content selected arrays still publish and require review, unlike modern binding deep no-ops', async () => {
        const { revision } = await inspect();
        expect((await change(revision, { selected_global_lorebooks: ['Book'] })).result).toEqual({ fresh: true, requiresReview: true });
        await expect(inspect()).rejects.toMatchObject({ code: 'conflict' });
    });
    test.each([
        { context_percentage: 26.5 }, { budget_cap: 513.5 }, { overflow_alert: false },
        { context_percentage: 0, budget_cap: 0 }, { context_percentage: Number.MAX_SAFE_INTEGER, budget_cap: Number.MAX_SAFE_INTEGER },
    ])('changed budget patch %j prepares without writes, publishes once and retires the owner', async budget => {
        const { revision } = await inspect(), before = readSettings(session.directories), bytes = fs.readFileSync(settingsFile()), patch = { scan_depth: 8, selected_global_lorebooks: ['Extra'], ...budget };
        const prepared = prepareTavernHelperLorebookSettingsMutation(session, patch, () => {});
        expect(prepared.changed).toBe(true); expect(fs.readFileSync(settingsFile())).toEqual(bytes);
        expect((await change(revision, patch)).result).toEqual({ fresh: true, requiresReview: true });
        const expected = { ...before, world_info_settings: { ...before.world_info_settings, world_info_depth: 8, world_info: { ...before.world_info_settings.world_info, globalSelect: ['Extra'] } } };
        for (const [key, field] of [['context_percentage', 'world_info_budget'], ['budget_cap', 'world_info_budget_cap'], ['overflow_alert', 'world_info_overflow_alert']]) {
            if (Object.hasOwn(budget, key)) expected.world_info_settings[field] = budget[key];
        }
        expect(readSettings(session.directories)).toEqual(expected);
        expect(readTavernHelperLorebookSettings(session)).toMatchObject(budget);
        await expect(inspect()).rejects.toMatchObject({ code: 'conflict' });
    });
    test.each([
        { scan_depth: NaN }, { scan_depth: Infinity }, { scan_depth: -1 }, { scan_depth: 1.5 }, { scan_depth: 1001 },
        { min_activations: 20001 }, { max_depth: 1001 }, { max_recursion_steps: 2001 }, { budget_cap: '512' }, { context_percentage: null },
        { recursive: 1 }, { include_names: null }, { overflow_alert: 'true' }, { insertion_strategy: 'global' },
        ...['context_percentage', 'budget_cap'].flatMap(field => [-1, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, -Infinity, null, true].map(value => ({ [field]: value }))),
        { selected_global_lorebooks: 'Book' }, { selected_global_lorebooks: ['Book', 'Book'] }, { selected_global_lorebooks: Array(513).fill('Book') },
    ])('invalid known fields never enter mutation admission: %j', async patch => {
        const { revision } = await inspect(), before = fs.readFileSync(settingsFile()), receipt = fs.readFileSync(journal());
        expect(await change(revision, { scan_depth: 8, context_percentage: 30.5, budget_cap: 600.5, overflow_alert: false, ...patch })).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(fs.readFileSync(journal())).toEqual(receipt);
    });
    test.each(['missing', 'unsafe-name', 'corrupt', 'directory', 'oversized'])('selected %s book rejects without partial scalar publication', async kind => {
        const { revision } = await inspect(), before = fs.readFileSync(settingsFile());
        let name = 'New';
        if (kind === 'unsafe-name') name = '../Book';
        if (kind === 'corrupt') fs.writeFileSync(file(name), '{');
        if (kind === 'directory') fs.mkdirSync(file(name));
        if (kind === 'oversized') fs.writeFileSync(file(name), ' '.repeat(4_194_305));
        expect(await change(revision, { scan_depth: 8, context_percentage: 30.5, budget_cap: 600.5, overflow_alert: false, selected_global_lorebooks: [name] })).toMatchObject({ error: { code: kind === 'missing' ? 'not_found' : kind === 'unsafe-name' ? 'validation' : 'storage' } });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('bounded unknown JSON is ignored but non-JSON and oversized unknown payloads cannot bypass admission', async () => {
        const { revision } = await inspect(), before = fs.readFileSync(settingsFile());
        for (const ignored of [Infinity, 'x'.repeat(8 * 1024 * 1024 + 1)]) {
            await expect(change(revision, { ignored }, 'invalid-unknown')).rejects.toMatchObject({ code: 'validation' });
        }
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('complete resulting settings obey the native 1MiB bound without stripping opaque fields', async () => {
        const settings = readSettings(session.directories); settings.world_info_settings.opaque_large = 'x'.repeat(1_048_576); writeSettings(session.directories, settings);
        const { revision } = await inspect(), before = fs.readFileSync(settingsFile());
        expect(await change(revision, { scan_depth: 8 })).toMatchObject({ error: { code: 'validation' } });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each(['settings', 'old-global', 'duplicate-charLore', 'new-selection', 'owner', 'selection', 'abort', 'plan'])('rechecks %s drift after admission and before publication', async kind => {
        const { revision } = await inspect();
        service = newService({ async beforeCommit() {
            if (kind === 'settings') fs.appendFileSync(settingsFile(), '\n');
            if (kind === 'old-global') fs.appendFileSync(file(), '\n');
            if (kind === 'duplicate-charLore') fs.appendFileSync(file('Hidden'), '\n');
            if (kind === 'new-selection') fs.appendFileSync(file('Extra'), '\n');
            if (kind === 'owner') stopOwner();
            if (kind === 'selection') selection = { presetName: 'Changed' };
            if (kind === 'abort') controller.abort();
            if (kind === 'plan') throw new ApiError(409, 'conflict', 'Reviewed plan changed.');
        } });
        const before = fs.readFileSync(settingsFile()), pending = change(revision, { scan_depth: 8, context_percentage: 30.5, budget_cap: 600.5, overflow_alert: false, selected_global_lorebooks: ['Extra'] });
        if (kind === 'owner') await expect(pending).rejects.toMatchObject({ code: 'unknown' });
        else expect(await pending).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(settingsFile())).toEqual(kind === 'settings' ? Buffer.concat([before, Buffer.from('\n')]) : before);
    });
    test.each(['settings', 'old-global', 'duplicate-charLore'])('inspection fences %s drift through its final whole-plan guard without receipts', async kind => {
        let calls = 0;
        service = newService({ async beforeCommit() {
            if (++calls !== 2) return;
            fs.appendFileSync(kind === 'settings' ? settingsFile() : file(kind === 'old-global' ? 'Book' : 'Hidden'), '\n');
        } });
        const before = fs.readFileSync(journal());
        await expect(inspect()).rejects.toMatchObject({ code: 'conflict' }); expect(fs.readFileSync(journal())).toEqual(before);
    });
    test('stale whole-file revision rejects even an empty patch after unrelated provider drift', async () => {
        const { revision } = await inspect(), settings = readSettings(session.directories); settings.oai_settings.custom_model = 'external'; writeSettings(session.directories, settings);
        const before = fs.readFileSync(settingsFile()); expect(await change(revision, {})).toMatchObject({ error: { code: 'conflict' } }); expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('pending duplicate retires the realm, cancels original publication, and a changed fingerprint cannot replay', async () => {
        const { revision } = await inspect(), before = fs.readFileSync(settingsFile()), entered = deferred(), release = deferred(), patch = { context_percentage: 26.5, budget_cap: 0, overflow_alert: false };
        service = newService({ async beforeCommit() { entered.release(); await release.promise; } });
        const pending = change(revision, patch, 'once'); await entered.promise;
        expect(await change(revision, patch, 'once')).toMatchObject({ dispatchAuthorized: false, status: 'pending' });
        release.release(); expect(await pending).toMatchObject({ error: { code: 'conflict' } }); expect(fs.readFileSync(settingsFile())).toEqual(before);
        service = newService(); await expect(change(revision, {}, 'once')).rejects.toMatchObject({ code: 'conflict' });
    });
    test.each([{}, { scan_depth: 8 }, { context_percentage: 26.5, budget_cap: 0, overflow_alert: false }])('completed receipt is observation-only and retires even a replayed no-op: %j', async patch => {
        const { revision } = await inspect();
        expect((await change(revision, patch, 'once')).result).toEqual({ fresh: true, requiresReview: Object.keys(patch).length > 0 });
        const before = fs.readFileSync(settingsFile()), stamp = fs.statSync(settingsFile(), { bigint: true }).mtimeNs; service = newService();
        expect((await change(revision, patch, 'once')).result).toEqual({ fresh: false, requiresReview: Object.keys(patch).length > 0 });
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(fs.statSync(settingsFile(), { bigint: true }).mtimeNs).toBe(stamp);
        await expect(inspect()).rejects.toMatchObject({ code: 'conflict' });
    });
    test('lost receipt after settings publication fences the owner and never authorizes replay', async () => {
        const { revision } = await inspect(), rename = fs.renameSync, target = journal();
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === target && readTavernHelperLorebookSettings(session).scan_depth === 8) throw Object.assign(new Error('Receipt lost'), { code: 'EIO' });
            return rename(source, destination);
        });
        await expect(change(revision, { scan_depth: 8 }, 'once')).rejects.toMatchObject({ code: 'unknown' });
        expect(readTavernHelperLorebookSettings(session).scan_depth).toBe(8);
        const before = fs.readFileSync(settingsFile()); service = newService();
        await expect(change(revision, { scan_depth: 8 }, 'once')).rejects.toMatchObject({ code: 'conflict' }); expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('a final awaited plan guard rechecks newly selected books immediately before settings publication', async () => {
        const { revision } = await inspect(), before = fs.readFileSync(settingsFile());
        let guards = 0;
        service = newService({ async beforeCommit() { if (++guards === 2) fs.appendFileSync(file('Extra'), '\n'); } });
        expect(await change(revision, { scan_depth: 8, selected_global_lorebooks: ['Extra'] })).toMatchObject({ error: { code: 'conflict' } });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test('settings publication retires a live-chat realm too', async () => {
        stopOwner(); selection = { characterId: 'Ada', chatId: 'Chat' }; approvedOwner(); service = newService();
        const { revision } = await inspect();
        expect((await change(revision, { scan_depth: 8 })).result).toEqual({ fresh: true, requiresReview: true });
        await expect(inspect()).rejects.toMatchObject({ code: 'conflict' });
    });
    test('unknown retained settings receipt is observation-only and never starts preparation', async () => {
        const { revision } = await inspect(), args = { expectedRevision: revision, patch: { scan_depth: 8 } };
        admitBrowserExecutionOperation(session, identity, { requestId: 'unknown-settings', operation: 'worldbooks.settings.mutate', args });
        const ledger = JSON.parse(fs.readFileSync(journal(), 'utf8'));
        Object.values(ledger.requests)[0].status = 'unknown'; fs.writeFileSync(journal(), JSON.stringify(ledger));
        const beforeCommit = jest.fn(), before = fs.readFileSync(settingsFile()); service = newService({ beforeCommit });
        expect(await service.dispatch('worldbooks.settings.mutate', args, 'unknown-settings')).toEqual({ dispatchAuthorized: false, status: 'unknown' });
        expect(beforeCommit).not.toHaveBeenCalled(); expect(fs.readFileSync(settingsFile())).toEqual(before);
        await expect(inspect()).rejects.toMatchObject({ code: 'conflict' });
    });
    test('post-rename settings failure is retained as unknown, not a replayable validation failure', async () => {
        const { revision } = await inspect(), rename = fs.renameSync;
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            const result = rename(source, destination);
            if (destination === settingsFile()) throw Object.assign(new Error('After settings publication'), { code: 'EIO' });
            return result;
        });
        expect(await change(revision, { scan_depth: 8 }, 'once')).toMatchObject({ error: { code: 'unknown' } });
        expect(readTavernHelperLorebookSettings(session).scan_depth).toBe(8);
        const before = fs.readFileSync(settingsFile()); service = newService();
        expect(await change(revision, { scan_depth: 8 }, 'once')).toMatchObject({ dispatchAuthorized: false, error: { code: 'unknown' } });
        expect(fs.readFileSync(settingsFile())).toEqual(before);
    });
    test.each([
        ['worldbooks.settings.inspect', { scope: 'global' }],
        ['worldbooks.settings.mutate', { patch: {} }],
        ['worldbooks.settings.mutate', { expectedRevision: 'revision' }],
        ['worldbooks.settings.mutate', { expectedRevision: null, patch: {} }],
        ['worldbooks.settings.mutate', { expectedRevision: 'revision', patch: [], value: {} }],
    ])('%s requires exact settings wire arguments: %j', async (operation, args) => {
        const before = fs.readFileSync(settingsFile()), receipt = fs.readFileSync(journal());
        expect(await service.dispatch(operation, args, 'invalid-wire')).toMatchObject({ dispatchAuthorized: false, error: { code: 'validation' } });
        expect(fs.readFileSync(settingsFile())).toEqual(before); expect(fs.readFileSync(journal())).toEqual(receipt);
    });
    test.each(['inspect', 'mutate'])('settings %s requires data approval without a selected chat', async operation => {
        stopOwner(); approvedOwner(['dom']); service = newService();
        await expect(service.dispatch(`worldbooks.settings.${operation}`, operation === 'inspect' ? {} : { expectedRevision: 'unapproved', patch: {} }, 'denied')).rejects.toMatchObject({ code: 'confirmation_required' });
    });
});
