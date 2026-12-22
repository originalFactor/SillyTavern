import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { SETTINGS_FILE, USER_DIRECTORY_TEMPLATE } from '../dist/src/constants.js';
import { acquireGenerationOwner } from '../dist/src/headless/generation-owner.js';
import { readNativeQuickReplySettings, writeNativeQuickReplySettings } from '../dist/src/headless/tavern-helper-quick-replies.js';

const roots = [];
const originalDataRoot = globalThis.DATA_ROOT;
const MiB = 1024 * 1024;
const link = (set, isVisible = true, extra = {}) => ({ set, isVisible, ...extra });
const defaults = (setList = []) => ({
    isEnabled: false, isCombined: false, isPopout: false, showPopoutButton: true,
    config: { setList }, characterConfigs: {},
});
function fixture(stored = { extension_settings: { quickReplyV2: defaults() } }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-qr-settings-'));
    roots.push(root);
    const directories = Object.fromEntries(Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, relative]) => [key, path.join(root, relative)]));
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    const file = path.join(root, SETTINGS_FILE);
    if (stored !== null) fs.writeFileSync(file, JSON.stringify(stored));
    const session = { handle: 'qr-settings-test', directories, settings: structuredClone(stored ?? {}), extensionSettings: structuredClone(stored?.extension_settings ?? {}), userName: 'User', characterAvatar: '' };
    const f = {
        root, file, directories, session,
        read: () => readNativeQuickReplySettings(session),
        save: (document = f.read()) => writeNativeQuickReplySettings(session, { revision: document.revision, settings: document.settings }),
        stored: () => JSON.parse(fs.readFileSync(file, 'utf8')),
        write: value => fs.writeFileSync(file, JSON.stringify(value)),
        add(name = 'Target') {
            const target = path.join(directories.quickreplies, `${crypto.randomUUID()}.json`);
            fs.writeFileSync(target, JSON.stringify({ version: 2, name, qrList: [{ label: 'never execute', message: '/setglobalvar forbidden yes', executeOnStartup: true, executeOnUser: true }] }));
            return target;
        },
    };
    f.add();
    return f;
}
function tree(root) {
    const entries = [];
    function visit(directory) {
        for (const name of fs.readdirSync(directory).sort()) {
            const file = path.join(directory, name), stat = fs.lstatSync(file);
            const relative = path.relative(root, file);
            if (stat.isSymbolicLink()) entries.push([relative, 'link', fs.readlinkSync(file)]);
            else if (stat.isDirectory()) { entries.push([relative, 'directory']); visit(file); }
            else entries.push([relative, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')]);
        }
    }
    visit(root);
    return entries;
}
function expectError(operation, status, code) {
    try { operation(); throw new Error('Expected operation to fail'); }
    catch (error) { expect(error).toMatchObject({ status, code }); }
}
function symlink(target, destination, type = 'file') {
    try { fs.symlinkSync(target, destination, type); return true; }
    catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return false; throw error; }
}
beforeEach(() => { delete globalThis.DATA_ROOT; });
afterEach(() => {
    jest.restoreAllMocks();
    if (originalDataRoot === undefined) delete globalThis.DATA_ROOT;
    else globalThis.DATA_ROOT = originalDataRoot;
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('inert account Quick Reply settings documents', () => {
    test.each([
        ['missing file', null, defaults([link('Default')])],
        ['no extension', { provider: 'private' }, defaults([link('Default')])],
        ['legacy selected preset', { extension_settings: { quickReply: { selectedPreset: 'Target', name: 'ignored', quickReplyEnabled: true } } }, { ...defaults([link('Target')]), isEnabled: true }],
        ['legacy name', { extension_settings: { quickReply: { name: 'Target' } } }, defaults([link('Target')])],
        ['legacy default', { extension_settings: { quickReply: {} } }, defaults([link('Default')])],
        ['V2 defaults', { extension_settings: { quickReplyV2: {} } }, defaults()],
        ['V2 precedence', { extension_settings: { quickReplyV2: { config: { setList: [ { set: 'Target' } ] } }, quickReply: { selectedPreset: 'ignored', quickReplyEnabled: true } } }, defaults([link('Target')])],
    ])('%s projects typed source defaults without account writes', (_name, stored, expected) => {
        const f = fixture(stored), before = tree(f.root), cached = structuredClone(f.session);
        const document = f.read();
        expect(document.settings).toEqual(expected);
        expect(document.revision).toMatch(/^[a-f0-9]{64}$/);
        expect(document.warnings).toEqual(expected.config.setList.some(item => item.set === 'Default') ? [expect.stringContaining('Default')] : []);
        expect(tree(f.root)).toEqual(before);
        expect(f.session).toEqual(cached);
    });

    test('unknown linked sets survive reads with explicit warnings and cannot be saved until resolved', () => {
        const f = fixture({ extension_settings: { quickReplyV2: { ...defaults([link('Missing', false), link('Target'), link('Missing')]), characterConfigs: { 'card.png': { setList: [link('Character', false)] } } } } });
        const before = tree(f.root), document = f.read();
        expect(document.settings.config.setList).toEqual([link('Missing', false), link('Target'), link('Missing')]);
        expect(document.settings.characterConfigs['card.png'].setList).toEqual([link('Character', false)]);
        expect(document.warnings).toEqual([expect.stringContaining('Missing'), expect.stringContaining('Character')]);
        expectError(() => f.save(document), 422, 'validation');
        expect(tree(f.root)).toEqual(before);
        f.add('Missing'); f.add('Character');
        expect(f.read().revision).toBe(document.revision);
        expect(f.save(document).warnings).toEqual([]);
    });

    test('duplicates retain order, visibility and per-occurrence opaque identities across reorder', () => {
        const first = link('Target', false, { private: { occurrence: 1 } });
        const second = link('Target', true, { private: { occurrence: 2 } });
        const f = fixture({ extension_settings: { quickReplyV2: {
            ...defaults(), private: ['V2'], config: { private: ['global'], setList: [first, link('Other', false, { private: ['other'] }), second] },
            characterConfigs: { 'card.png': { private: ['character'], setList: [link('Other', false, { private: ['character-link'] }), link('Target')] }, 'empty.png': { setList: [], private: 'source drops empty configs' } },
        } } });
        f.add('Other');
        const draft = f.read();
        expect(JSON.stringify(draft)).not.toContain('private');
        draft.settings.config.setList = [link('Target'), link('Target', false), link('Other')];
        draft.settings.characterConfigs['card.png'].setList = [link('Target', false), link('Other')];
        const saved = f.save(draft), raw = f.stored().extension_settings.quickReplyV2;
        expect(raw.config).toEqual({ private: ['global'], setList: [ { ...first, isVisible: true }, { ...second, isVisible: false }, link('Other', true, { private: ['other'] }) ] });
        expect(raw.characterConfigs).toEqual({ 'card.png': { private: ['character'], setList: [link('Target', false), link('Other', true, { private: ['character-link'] })] } });
        expect(raw.private).toEqual(['V2']);
        expect(saved.settings.characterConfigs).not.toHaveProperty('empty.png');
        expect(saved).toEqual(f.read());
    });

    test('rebase preserves latest provider, vault, automation approvals, opaque settings and all nonaccount files', () => {
        const stored = {
            main_api: 'openai', oai_settings: { custom_api_key: 'private-before', opaque: ['before'] }, opaque: { keep: true },
            extension_settings: { quickReplyV2: defaults([link('Target')]), quickReply: { name: 'legacy', opaque: true }, tavern_helper: { variables: { keep: true }, quickReplyAutomation: { approved: false } }, other: { private: true } },
        };
        const f = fixture(stored), draft = f.read();
        const chat = path.join(f.directories.chats, 'account-unrelated.jsonl');
        const vault = path.join(f.root, 'secrets.json');
        fs.writeFileSync(chat, '{"chat_metadata":{"quickReply":{"setList":[{"set":"Chat"}]}}}\n');
        fs.writeFileSync(vault, '{"private":"vault-secret"}');
        const latest = structuredClone(stored);
        latest.oai_settings = { custom_api_key: 'private-latest', opaque: ['latest'] };
        latest.extension_settings.tavern_helper.variables.latest = true;
        latest.extension_settings.other.latest = ['preserved'];
        latest.unrelatedNew = { vendor: true };
        f.write(latest);
        f.session.settings.liveOnly = 'not a disk settings input';
        f.session.extensionSettings.liveOnly = { keep: true };
        const before = tree(f.root).filter(([name]) => name !== SETTINGS_FILE);
        expect(f.read().revision).toBe(draft.revision);
        draft.settings.isEnabled = true; draft.settings.isCombined = true; draft.settings.isPopout = true; draft.settings.showPopoutButton = false;
        const saved = f.save(draft);
        expect(f.stored()).toEqual({ ...latest, extension_settings: { ...latest.extension_settings, quickReplyV2: draft.settings } });
        expect(tree(f.root).filter(([name]) => name !== SETTINGS_FILE)).toEqual(before);
        expect(f.session.settings.liveOnly).toBe('not a disk settings input');
        expect(f.session.extensionSettings.liveOnly).toEqual({ keep: true });
        expect(f.session.settings.extension_settings.quickReplyV2).toEqual(draft.settings);
        expect(f.session.extensionSettings.quickReplyV2).toEqual(draft.settings);
        expect(JSON.stringify(saved)).not.toMatch(/private-latest|vault-secret|quickReplyAutomation/);
    });

    test.each(['typed', 'opaque', 'legacy'])('rejects stale %s QR revisions without overwriting newer data', kind => {
        const f = fixture(kind === 'legacy' ? { extension_settings: { quickReply: { name: 'Target' } } } : undefined), draft = f.read();
        const latest = f.stored();
        if (kind === 'typed') latest.extension_settings.quickReplyV2.isEnabled = true;
        if (kind === 'opaque') latest.extension_settings.quickReplyV2.vendor = ['changed'];
        if (kind === 'legacy') latest.extension_settings.quickReply.selectedPreset = 'Target';
        f.write(latest);
        const before = tree(f.root);
        expectError(() => f.save(draft), 409, 'conflict');
        expect(tree(f.root)).toEqual(before);
    });

    test('explicitly saving a legacy account migrates only V2 and preserves the legacy source', () => {
        const legacy = { selectedPreset: 'Target', quickReplyEnabled: true, opaque: { keep: true } };
        const f = fixture({ extension_settings: { quickReply: legacy, other: 'keep' } });
        const saved = f.save();
        expect(saved.settings).toEqual({ ...defaults([link('Target')]), isEnabled: true });
        expect(f.stored()).toEqual({ extension_settings: { quickReply: legacy, other: 'keep', quickReplyV2: saved.settings } });
    });

    test('avatar keys resembling object prototype properties remain ordinary own data', () => {
        const f = fixture(), draft = f.read();
        draft.settings.characterConfigs = JSON.parse('{"__proto__":{"setList":[{"set":"Target","isVisible":false}]},"constructor":{"setList":[{"set":"Target","isVisible":true}]}}');
        const saved = f.save(draft);
        expect(Object.keys(saved.settings.characterConfigs)).toEqual(['__proto__', 'constructor']);
        expect(saved.settings.characterConfigs.__proto__.setList).toEqual([link('Target', false)]);
        expect({}.setList).toBeUndefined();
        expect(saved).toEqual(f.read());
    });
});

describe('strict bounded Quick Reply account settings', () => {
    test.each([
        ['missing switch', draft => { delete draft.settings.isEnabled; }],
        ['coerced switch', draft => { draft.settings.isCombined = 'false'; }],
        ['null switch', draft => { draft.settings.isPopout = null; }],
        ['unknown setting', draft => { draft.settings.automationApproval = true; }],
        ['missing config', draft => { delete draft.settings.config; }],
        ['null config', draft => { draft.settings.config = null; }],
        ['unknown config field', draft => { draft.settings.config.opaque = true; }],
        ['nonarray links', draft => { draft.settings.config.setList = {}; }],
        ['nonobject link', draft => { draft.settings.config.setList = [null]; }],
        ['missing visibility', draft => { draft.settings.config.setList = [{ set: 'Target' }]; }],
        ['coerced visibility', draft => { draft.settings.config.setList = [link('Target', 1)]; }],
        ['opaque link injection', draft => { draft.settings.config.setList = [link('Target', true, { vendor: 'injected' })]; }],
        ['empty set name', draft => { draft.settings.config.setList = [link('')]; }],
        ['NUL set name', draft => { draft.settings.config.setList = [link('a\0b')]; }],
        ['nonobject characters', draft => { draft.settings.characterConfigs = []; }],
        ['empty avatar', draft => { draft.settings.characterConfigs = { '': { setList: [] } }; }],
        ['avatar slash', draft => { draft.settings.characterConfigs = { 'card/avatar.png': { setList: [] } }; }],
        ['avatar backslash', draft => { draft.settings.characterConfigs = { 'card\\avatar.png': { setList: [] } }; }],
        ['avatar parent', draft => { draft.settings.characterConfigs = { '..': { setList: [] } }; }],
        ['avatar NUL', draft => { draft.settings.characterConfigs = { 'a\0b': { setList: [] } }; }],
        ['uppercase revision', draft => { draft.revision = 'A'.repeat(64); }],
        ['short revision', draft => { draft.revision = 'abc'; }],
        ['extra body field', draft => { draft.authorize = true; }],
    ])('rejects %s without writes', (_name, mutate) => {
        const f = fixture(), { revision, settings } = f.read();
        const draft = { revision, settings };
        mutate(draft);
        const before = tree(f.root);
        expectError(() => writeNativeQuickReplySettings(f.session, draft), 400, 'validation');
        expect(tree(f.root)).toEqual(before);
    });

    test.each([
        ['4097 aggregate links', settings => { settings.config.setList = Array.from({ length: 4096 }, () => link('Target')); settings.characterConfigs['card.png'] = { setList: [link('Target')] }; }],
        ['1025 character configs', settings => { settings.characterConfigs = Object.fromEntries(Array.from({ length: 1025 }, (_, index) => [`${index}.png`, { setList: [] }])); }],
        ['257 character set name', settings => { settings.config.setList = [link('x'.repeat(257))]; }],
        ['513 character avatar', settings => { settings.characterConfigs['x'.repeat(513)] = { setList: [] }; }],
    ])('rejects %s on both read and save', (_name, mutate) => {
        const f = fixture(), draft = f.read();
        mutate(draft.settings);
        const before = tree(f.root);
        expectError(() => f.save(draft), 413, 'validation');
        expect(tree(f.root)).toEqual(before);
        f.write({ extension_settings: { quickReplyV2: draft.settings } });
        expectError(() => f.read(), 413, 'validation');
    });

    test('accepts aggregate link, character config, set name and avatar key boundaries', () => {
        const f = fixture(), setName = 's'.repeat(256), avatar = 'a'.repeat(512);
        f.add(setName);
        const draft = f.read();
        draft.settings.config.setList = Array.from({ length: 3072 }, (_, index) => link(setName, index % 2 === 0));
        draft.settings.characterConfigs = Object.fromEntries(Array.from({ length: 1024 }, (_, index) => [index === 0 ? avatar : `${index}.png`, { setList: [link('Target', false)] }]));
        const saved = f.save(draft);
        expect(saved.settings).toEqual(draft.settings);
        expect(saved).toEqual(f.read());
    });

    test.each([
        ['settings array', []],
        ['bad extensions', { extension_settings: [] }],
        ['bad V2', { extension_settings: { quickReplyV2: 'corrupt' } }],
        ['bad V2 switch', { extension_settings: { quickReplyV2: { isEnabled: 1 } } }],
        ['bad V2 config', { extension_settings: { quickReplyV2: { config: null } } }],
        ['bad V2 visibility', { extension_settings: { quickReplyV2: { config: { setList: [link('Target', 'false')] } } } }],
        ['bad character configs', { extension_settings: { quickReplyV2: { characterConfigs: null } } }],
        ['bad legacy', { extension_settings: { quickReply: [] } }],
        ['bad legacy enabled', { extension_settings: { quickReply: { quickReplyEnabled: 'true' } } }],
        ['bad legacy selected', { extension_settings: { quickReply: { selectedPreset: 17 } } }],
    ])('rejects corrupt %s rather than falling back', (_name, stored) => {
        const f = fixture(), draft = f.read();
        f.write(stored);
        const before = tree(f.root);
        expectError(() => f.read(), 422, 'storage');
        expectError(() => f.save(draft), 422, 'storage');
        expect(tree(f.root)).toEqual(before);
    });

    test.each([
        ['invalid UTF-8', Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d])],
        ['truncated JSON', Buffer.from('{"extension_settings":')],
    ])('rejects %s in settings and catalogs', (_name, bytes) => {
        const f = fixture(), draft = f.read();
        fs.writeFileSync(f.file, bytes);
        expectError(() => f.read(), 422, 'storage');
        expectError(() => f.save(draft), 422, 'storage');
        f.write({ extension_settings: { quickReplyV2: defaults() } });
        fs.writeFileSync(path.join(f.directories.quickreplies, 'corrupt.json'), bytes);
        expectError(() => f.read(), 422, 'storage');
        expectError(() => f.save(draft), 422, 'storage');
    });

    test('bounds both existing settings bytes and serialized publication size', () => {
        const f = fixture(), draft = f.read();
        const prefix = '{"opaque":"', suffix = '","extension_settings":{"quickReplyV2":{}}}';
        fs.writeFileSync(f.file, `${prefix}${'x'.repeat(16 * MiB - prefix.length - suffix.length)}${suffix}`);
        const bounded = f.read();
        expectError(() => f.save(bounded), 413, 'validation');
        fs.appendFileSync(f.file, ' ');
        expectError(() => f.read(), 413, 'validation');
        expectError(() => f.save(draft), 413, 'validation');
    });

    test.each(['settings', 'catalog file', 'catalog directory'])('rejects symlinked %s without touching its target', target => {
        const f = fixture(), draft = f.read(), outside = fs.mkdtempSync(path.join(os.tmpdir(), 'native-qr-outside-'));
        roots.push(outside);
        const destination = target === 'settings' ? f.file : target === 'catalog directory' ? f.directories.quickreplies : path.join(f.directories.quickreplies, 'linked.json');
        const source = target === 'catalog directory' ? outside : path.join(outside, 'target.json');
        if (target !== 'catalog directory') fs.writeFileSync(source, '{}');
        if (fs.existsSync(destination)) fs.rmSync(destination, { recursive: true });
        if (!symlink(source, destination, target === 'catalog directory' ? 'junction' : 'file')) return;
        const before = tree(outside);
        expectError(() => f.read(), 422, 'storage');
        expectError(() => f.save(draft), 422, 'storage');
        expect(tree(outside)).toEqual(before);
    });
});

describe('atomic fsync-fenced account settings publication', () => {
    test('missing account and missing catalog stay absent on GET, and an explicit empty save publishes settings only', () => {
        const f = fixture(null);
        fs.rmSync(f.directories.quickreplies, { recursive: true });
        const before = tree(f.root), draft = f.read();
        expect(tree(f.root)).toEqual(before);
        draft.settings.config.setList = [];
        expect(f.save(draft).settings).toEqual(defaults());
        expect(fs.existsSync(f.directories.quickreplies)).toBe(false);
        expect(f.stored()).toEqual({ extension_settings: { quickReplyV2: defaults() } });
    });

    test('renames a fully synchronized private regular file, leaving no temporary names', () => {
        const f = fixture(), draft = f.read(), original = fs.readFileSync(f.file);
        draft.settings.config.setList = [link('Target', false)];
        const realFsync = fs.fsyncSync, realRename = fs.renameSync, synchronized = new Set();
        let published = false;
        jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
            const stat = fs.fstatSync(fd, { bigint: true });
            if (stat.isFile()) synchronized.add(`${stat.dev}:${stat.ino}`);
            return realFsync(fd);
        });
        jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
            if (destination === f.file) {
                expect(fs.readFileSync(f.file)).toEqual(original);
                const stat = fs.lstatSync(source, { bigint: true });
                expect(stat.isFile()).toBe(true); expect(stat.isSymbolicLink()).toBe(false);
                expect(synchronized.has(`${stat.dev}:${stat.ino}`)).toBe(true);
                expect(JSON.parse(fs.readFileSync(source, 'utf8')).extension_settings.quickReplyV2).toEqual(draft.settings);
                if (process.platform !== 'win32') expect(Number(stat.mode & 0o777n)).toBe(0o600);
                published = true;
            }
            return realRename(source, destination);
        });
        expect(f.save(draft).settings).toEqual(draft.settings);
        expect(published).toBe(true);
        expect(fs.readdirSync(f.root).filter(name => name.endsWith('.tmp'))).toEqual([]);
    });

    test('failed preparation keeps original bytes and removes the private temporary', () => {
        const f = fixture(), draft = f.read(), before = tree(f.root);
        const realFsync = fs.fsyncSync;
        jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
            if (fs.fstatSync(fd).isFile()) throw new Error('injected fsync failure');
            return realFsync(fd);
        });
        expect(() => f.save(draft)).toThrow('injected fsync failure');
        expect(tree(f.root)).toEqual(before);
    });

    test('a settings replacement during file synchronization is not overwritten', () => {
        const f = fixture(), draft = f.read(), realFsync = fs.fsyncSync;
        const latest = { extension_settings: { quickReplyV2: { ...defaults(), isEnabled: true } }, newer: true };
        let replaced = false;
        jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
            const result = realFsync(fd);
            if (!replaced && fs.fstatSync(fd).isFile()) { replaced = true; f.write(latest); }
            return result;
        });
        expectError(() => f.save(draft), 409, 'conflict');
        expect(f.stored()).toEqual(latest);
        expect(fs.readdirSync(f.root).filter(name => name.endsWith('.tmp'))).toEqual([]);
    });

    test('rechecks generation ownership after preparation before renaming settings', () => {
        const f = fixture(), draft = f.read(), original = fs.readFileSync(f.file);
        const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'native-qr-owner-'));
        roots.push(dataRoot); globalThis.DATA_ROOT = dataRoot;
        acquireGenerationOwner(dataRoot);
        const owner = path.join(dataRoot, '.generation-owner.lock', 'owner.json'), realFsync = fs.fsyncSync;
        let changed = false;
        jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
            const result = realFsync(fd);
            if (!changed && fs.fstatSync(fd).isFile()) {
                changed = true;
                const claim = JSON.parse(fs.readFileSync(owner, 'utf8'));
                fs.writeFileSync(owner, JSON.stringify({ ...claim, nonce: 'different-owner' }));
            }
            return result;
        });
        expectError(() => f.save(draft), 409, 'conflict');
        expect(fs.readFileSync(f.file)).toEqual(original);
    });
});
